import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  EscalationState,
  Grant,
  JarlWorld,
  PlanState,
  ProjectRef,
  RecommendationState,
  RunState,
  SpecState,
} from "@sindri/jarl";
import { redactInjections } from "@sindri/director";
import { NeedsOperatorError } from "@sindri/jarl";
import { redactSecrets, SindriError } from "@sindri/knowledge";
import type { Plan } from "@sindri/planner";
import type { Specification } from "@sindri/specs";
import type { DecisionType, Steward, StoredDecision } from "@sindri/steward";
import type { FastifyInstance } from "fastify";
import type { ApprovalAuthority, DelegatedAction } from "./approval.js";
import { ApiError } from "./errors.js";
import { asMimirUnavailable, type HubNotice } from "./execution-hub.js";
import type { GateResult } from "@sindri/delivery";
import type { Factory } from "./factory.js";
import { hashRequest } from "./idempotency.js";
import { deliveriesWork } from "./queries.js";
import { revisedOutside } from "./revision-origin.js";
import type { Services } from "./services.js";
import { DELIVERED_STATUSES, FINAL_STATUSES } from "./statuses.js";

export interface JarlWorldOptions {
  app: FastifyInstance;
  services: Services;
  factory: Factory;
  steward: Steward;
  approvals: ApprovalAuthority;
  /** Bearer token for in-process calls to the server's own routes. */
  authToken: string;
  /** The project's grant as it is now (read again immediately before every approval). */
  activeGrant: (projectId: string) => Grant | null;
  /** Called after a change made without a route, which no request hook sees. */
  onChange?: () => void;
  now: () => Date;
  /** A recommendation still missing after this long counts as unavailable. Default 15 min. */
  recommendationWaitMs?: number;
}

/** Jarl approves only on recommendations at least this confident. */
export const APPROVE_CONFIDENCE = 0.7;
/** The Steward gives up on a decision after this many failed attempts (its own default). */
const STEWARD_ATTEMPTS = 3;
const BUDGET = /^budget_(exceeded|uncertain)\b/;
/** The `planTaskId` of a budget that belongs to the whole run, not to one task. */
const RUN_BUDGET = "run-budget";
/** How `DeliveryLoop` words a person's decision; a plan's own policy escalates `replan` too. */
const REPLAN_DECIDED = /^replan requested by /;
/** How it words the end of a run that a revised plan's run replaces; captures the plan. */
const REPLACED_BY = /^superseded by revised plan (\S+) /;
/** How long a replaced run may wait for its replacement after starting that one failed. */
const REPLACEMENT_WAIT_MS = 10 * 60_000;

const latestOf = <T extends { version: number }>(versions: readonly T[]): T | undefined =>
  versions.reduce<T | undefined>((a, b) => (!a || b.version > a.version ? b : a), undefined);
const unavailable = (reason: string): RecommendationState => ({ state: "unavailable", reason });
const OTHER_PLAN =
  "Another plan for this specification was approved outside this job, and Jarl will not do the same work twice; go on with that plan and stop this job";

/** What a call to a route does, for when it fails without a message of its own. */
function stepOf(url: string): string {
  return STEPS.find(([path]) => path.test(url))?.[1] ?? "a step";
}

const STEPS: [RegExp, string][] = [
  [/^\/v1\/director\/draft/, "drafting the specification"],
  [/^\/v1\/plans\/propose/, "proposing a plan"],
  [/^\/v1\/executions$/, "starting the run"],
  [/\/cancel$/, "cancelling the run"],
  [/\/escalations\//, "recording the decision on the failed task"],
  [/\/submit$/, "submitting it for review"],
  [/\/approve$/, "approving it"],
  [/^\/v1\/specs\//, "updating the specification"],
];

/** A run status in the operator's words. */
export function runStatusText(status: string): string {
  return RUN_STATUS_TEXT[status] ?? status.replace(/_/g, " ");
}

const RUN_STATUS_TEXT: Record<string, string> = {
  pending: "not started yet",
  running: "running",
  awaiting_human: "waiting for a person",
  blocked: "blocked",
  replan_requested: "waiting for a new plan",
  verified_pending_review: "finished and waiting for review",
  cancelled: "cancelled",
  failed: "failed",
};

interface Creating {
  kind: "spec" | "plan";
  /** The intake of the spec, or the spec of the plan. */
  parent: string;
  key: string;
  active: boolean;
}

/**
 * Whether nothing in an approval decision speaks against the work: neither the advice nor, once
 * somebody decided, what they decided. A person's yes to one version is no yes to the next, so
 * unsure advice still counts after they approved against it.
 */
function clearlyFor(d: StoredDecision): boolean {
  const advice = d.recommendation.value.trim();
  const advised = advice === "approve" && d.confidence >= APPROVE_CONFIDENCE;
  switch (d.status) {
    case "pending":
    case "expired":
      // Without advice the Steward never got to judge that version.
      return advice === "" || advised;
    case "accepted":
    case "changed":
    case "applied":
      return advised && d.appliedValue?.trim() === "approve";
    case "rejected":
    case "rolled_back":
      return false;
    default:
      // A status this code does not know, from a newer Steward.
      d.status satisfies never;
      return false;
  }
}

/** "a", "a and b", "a, b and c". */
const listed = (xs: string[]) =>
  xs.length < 2 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

const RETRY_REFUSED = /^retry refused by Mimir\b/;

/** Only the operator can settle it: Jarl asks at once instead of trying the step again. */
class OperatorNeeded extends NeedsOperatorError {
  readonly code = "invalid_state";
  readonly statusCode = 409;
}

/** Gate failure codes in the operator's words. */
const GATE_WORDS: Record<string, string> = {
  brokkr_verdict_incomplete: "none of its required checks ran",
  brokkr_verdict_failed: "its checks failed",
  brokkr_verdict_blocked: "its checks could not run",
  verification_report_missing: "it left no verification report",
  verification_report_invalid: "its verification report could not be read",
};

/** A task failure Mimir reported (a Brokkr verdict such as `incomplete: no required checks ran`). */
function plainFailure(text: string): string {
  if (/no required checks? (ran|applie)/i.test(text)) return "none of its required checks ran";
  if (/^incomplete\b/i.test(text)) return "its checks did not finish";
  if (/^blocked\b/i.test(text)) return "its checks could not run";
  return GATE_WORDS[text] ?? text;
}

/**
 * A failed task's reason in the operator's words: what its checks found or what Mimir reported,
 * never ids or codes. Whether it can be retried is the engine's to say.
 */
function failureReason(
  raw: string | null,
  gate: GateResult | undefined,
  reported: string | null,
): string {
  const r = raw ?? "";
  const checks =
    gate && !gate.passed && gate.failures.length
      ? [
          ...new Set(
            gate.failures.map(
              (f) => GATE_WORDS[f.reason] ?? `its checks failed (${f.reason.replace(/_/g, " ")})`,
            ),
          ),
        ].join("; ")
      : null;
  const said = reported ? plainFailure(reported) : null;
  if (RETRY_REFUSED.test(r)) return checks ?? said ?? "Mimir allows no more attempts";
  if (checks) return checks;
  if (/^verification failed\b/.test(r)) return "its checks failed";
  if (r === "approval rejected") return "an agent's request was turned down";
  const failed = /^failed after \d+ attempt\(s\): ([^]*)$/.exec(r)?.[1];
  return failed !== undefined ? plainFailure(failed) : (said ?? r);
}

/** The attempt Mimir counted in a refusal such as `... (attempt 3 of 4)`. */
const refusedAttempt = (raw: string | null) =>
  RETRY_REFUSED.test(raw ?? "") ? Number(/\(attempt (\d+) of \d+\)/.exec(raw!)?.[1]) || null : null;

/** A budget block in plain words (`budget_exceeded: tokens 120/100`, `budget_uncertain`). */
function budgetReason(blocked: string): string {
  if (/^budget_uncertain\b/.test(blocked))
    return "Mimir cannot measure its crew's usage against the budget";
  const use = /^budget_exceeded: (\w+) (\d+)\/(\d+)/.exec(blocked);
  return use
    ? `its crew used ${use[2]} of its ${use[3]} ${use[1]}`
    : "its crew's budget is used up";
}

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * Jarl's view of Sindri, over the server's services. What creates or approves something goes
 * through the server's own routes in-process, so their checks apply unchanged. A step repeated
 * after a crash finds what the first try made, not by the route's stored response: the
 * idempotency ledger forgets a request the process died in. Specs and plans are found by the
 * step that made them (`#create`), never by their intake or spec, for which anyone with the API
 * token can make others. A run is found by its plan, which alone decides what it does.
 */
export class ServerJarlWorld implements JarlWorld {
  readonly #o: JarlWorldOptions;
  readonly #inFlight = new Map<string, Promise<unknown>>();
  /** Recommendations Jarl was told to wait for, by type and dedupe key. */
  readonly #waiting = new Map<
    string,
    { type: DecisionType; key: string; since: number; reported: boolean }
  >();
  /** Verified runs whose checks were still going when Jarl last looked. */
  readonly #settling = new Set<string>();
  #approving: Promise<unknown> = Promise.resolve();
  /** The step a route is creating a record for, seen by everything it calls. */
  readonly #creating = new AsyncLocalStorage<Creating>();
  /** The latest hub `event` notice, and the failure event behind each task escalation. */
  #lastNotice: Extract<HubNotice, { type: "event" }> | undefined;
  readonly #failedBy = new Map<string, string>();
  /** Drafts, plans and runs being created, by project. */
  readonly #creatingFor = new Map<string, Set<Promise<unknown>>>();
  /** Projects whose data is being deleted, with how many deletions are at it. */
  readonly #purging = new Map<string, number>();

  constructor(o: JarlWorldOptions) {
    this.#o = o;
    this.#recordCreations();
  }

  get #s(): Services {
    return this.#o.services;
  }

  // ------------------------------------------------------------------ readers

  /** Without those being deleted, so a message read meanwhile starts nothing there. */
  projects(): ProjectRef[] {
    return this.#s.knowledge.projects
      .list()
      .filter((p) => !this.#purging.has(p.id))
      .map((p) => ({ id: p.id, name: p.name, repoPath: p.repoPath }));
  }

  #latestSpec(specId: string): Specification | undefined {
    const spec = this.#s.specs.get(specId);
    return spec && latestOf(this.#s.specs.listLineage(spec.lineageId));
  }

  #latestPlan(planId: string): Plan | undefined {
    const { planner } = this.#o.factory;
    const plan = planner.get(planId);
    return plan && latestOf(planner.listLineage(plan.lineageId));
  }

  spec(specId: string): SpecState | null {
    const spec = this.#latestSpec(specId);
    if (!spec) return null;
    const open = spec.status === "draft" || spec.status === "review";
    return {
      specId: spec.id,
      version: spec.version,
      status: spec.status,
      title: spec.title,
      flagged: this.#specFlagged(spec.id),
      approvedBy: spec.approvedBy,
      questions: spec.body.openQuestions.map((q) => ({
        id: q.id,
        text: q.text,
        blocking: q.blocking,
        recommendation: q.recommendation?.trim() || null,
        steward: open
          ? this.#recommendation("spec.answer", `${spec.lineageId}:${q.id}`)
          : unavailable(`The specification is ${spec.status}`),
      })),
      approval:
        spec.status === "review"
          ? this.#approval("spec", spec)
          : unavailable(
              spec.status === "draft"
                ? "The specification is not in review yet"
                : `The specification is ${spec.status}`,
            ),
    };
  }

  /** Lineage-wide, like the approve route's check. Unreadable provenance counts as flagged. */
  #specFlagged(specId: string): boolean {
    try {
      return this.#s.director().provenance(specId).untrustedInstructionDetected;
    } catch {
      return true;
    }
  }

  /** As the planner's own approve check. A plan that cannot be read counts as flagged. */
  #planFlagged(plan: Plan | undefined): boolean {
    try {
      return (
        !plan ||
        this.#o.factory.planner.lineageFlagged(plan.lineageId) ||
        (plan.needsPerson?.reasons.length ?? 0) > 0
      );
    } catch {
      return true;
    }
  }

  plan(planId: string): PlanState | null {
    const plan = this.#latestPlan(planId);
    if (!plan) return null;
    const open = plan.status === "draft" || plan.status === "review";
    return {
      planId: plan.id,
      specId: plan.specId,
      status: plan.status,
      flagged: this.#planFlagged(plan),
      approvedBy: plan.approvedBy,
      taskCount: plan.tasks.length,
      approval: !open
        ? unavailable(`The plan is ${plan.status}`)
        : plan.needsPerson?.reasons.length
          ? unavailable(`A person has to approve it: ${listed(plan.needsPerson.reasons)}`)
          : this.#approval("plan", plan),
    };
  }

  /**
   * The run as it is now. A run that ended, or waits for a new plan, gives way to a newer run of
   * the same plan lineage: the operator revised the plan or ran it again.
   */
  #latestExecution(executionId: string) {
    const { hub, planner } = this.#o.factory;
    const execution = hub.reader.get(executionId);
    if (!execution || !["cancelled", "failed", "replan_requested"].includes(execution.status))
      return execution;
    const lineageId = planner.get(execution.planId)?.lineageId;
    if (!lineageId) return execution;
    const newer = this.#s.db
      .prepare(
        `SELECT e.id FROM executions e JOIN plans p ON p.id = e.plan_id
         WHERE p.lineage_id = ? AND e.removed_at IS NULL
           AND e.rowid > (SELECT rowid FROM executions WHERE id = ?)
         ORDER BY e.rowid DESC LIMIT 1`,
      )
      .get(lineageId, executionId) as { id: string } | undefined;
    return newer ? hub.reader.get(newer.id) : execution;
  }

  /**
   * Whether a start of exactly this plan is being carried out; a restart forgets the ones it
   * cut off.
   */
  startPending(planId: string): boolean {
    return (
      this.#s.db
        .prepare(
          "SELECT 1 FROM commands WHERE state = 'pending' AND url = '/v1/executions' AND request_hash = ?",
        )
        .get(hashRequest("POST", "/v1/executions", { planId })) !== undefined
    );
  }

  /** Whether a start of a revision of this run's plan is being carried out right now. */
  #startInFlight(plan: Plan | null): boolean {
    return (
      plan !== null &&
      this.#o.factory.planner
        .listLineage(plan.lineageId)
        .some((p) => p.version > plan.version && this.startPending(p.id))
    );
  }

  /**
   * Whether a run ended only to make room for a revised plan's run that does not exist yet.
   * Sindri cancels the old run first and then creates the new mission in Mimir, so for that long
   * (and while the operator can still repeat a failed start) the work is not over.
   */
  #beingReplaced(execution: { id: string; status: string; finishedAt: string | null }): boolean {
    const planId = this.#supersededBy(execution);
    if (!planId) return false;
    const ended = Date.parse(execution.finishedAt ?? "");
    return this.startPending(planId) || this.#o.now().getTime() - ended < REPLACEMENT_WAIT_MS;
  }

  /**
   * The revised plan a run was cancelled for, while no run came after it: Sindri cancels the old
   * run before it creates the new mission, so a failure or a crash in between leaves this state.
   */
  #supersededBy(execution: { id: string; status: string }): string | undefined {
    if (execution.status !== "cancelled") return undefined;
    const row = this.#s.db
      .prepare(
        `SELECT json_extract(payload_json, '$.actor') AS actor,
                json_extract(payload_json, '$.reason') AS reason
         FROM execution_events
         WHERE execution_id = ? AND source = 'sindri' AND type = 'execution_cancelled'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(execution.id) as { actor: string; reason: string } | undefined;
    const planId = row?.actor === "sindri" ? REPLACED_BY.exec(row.reason)?.[1] : undefined;
    if (!planId || this.#latestExecution(execution.id)?.id !== execution.id) return undefined;
    return planId;
  }

  /**
   * Hub notices, in order: an `escalated` notice follows the notice of the event that caused it,
   * so the failure Mimir reported for that task is known (until a restart).
   */
  observe(n: HubNotice): void {
    if (n.type === "event") this.#lastNotice = n;
    else if (n.type === "escalated" && this.#lastNotice?.executionId === n.executionId) {
      if (this.#lastNotice.eventType === "task.failed")
        this.#failedBy.set(`${n.executionId}:${n.planTaskId}`, this.#lastNotice.mimirEventId);
      else this.#failedBy.delete(`${n.executionId}:${n.planTaskId}`);
    }
  }

  /** The failure Mimir reported for a task's escalation, when known. */
  #failure(executionId: string, planTaskId: string): { reason: string; attempt: number } | null {
    const eventId = this.#failedBy.get(`${executionId}:${planTaskId}`);
    if (!eventId) return null;
    const row = this.#s.db
      .prepare(
        `SELECT json_extract(payload_json, '$.reason') AS reason,
                json_extract(payload_json, '$.attempt') AS attempt
         FROM execution_events WHERE execution_id = ? AND mimir_event_id = ?`,
      )
      .get(executionId, eventId) as { reason: unknown; attempt: unknown } | undefined;
    if (!row || typeof row.reason !== "string") return null;
    return {
      reason: row.reason,
      attempt: typeof row.attempt === "number" && row.attempt > 0 ? row.attempt : 0,
    };
  }

  /** Whether a run's checks are still going on, or still to come after a restart. */
  #checking(executionId: string, status: string): boolean {
    const { hub, assessmentPending } = this.#o.factory;
    return hub.isRunning(executionId) || assessmentPending(executionId, status);
  }

  /** From here until `purgeEnded`, nothing new is made for the project. */
  purgeStarted(projectId: string): void {
    this.#purging.set(projectId, (this.#purging.get(projectId) ?? 0) + 1);
  }

  purgeEnded(projectId: string): void {
    const left = (this.#purging.get(projectId) ?? 0) - 1;
    if (left > 0) this.#purging.set(projectId, left);
    else this.#purging.delete(projectId);
  }

  purging(projectId: string): boolean {
    return this.#purging.has(projectId);
  }

  #refusePurging(projectId: string | undefined): void {
    if (projectId && this.#purging.has(projectId))
      throw new SindriError("invalid_state", "this project's data is being deleted");
  }

  /**
   * Waits for the drafts, plans and runs this project's jobs are creating, so nothing is created
   * behind a purge.
   */
  async idle(projectId: string): Promise<void> {
    for (let all; (all = this.#creatingFor.get(projectId));) await Promise.allSettled([...all]);
  }

  #track<T>(projectId: string | undefined, work: Promise<T>): Promise<T> {
    if (!projectId) return work;
    const all = this.#creatingFor.get(projectId) ?? new Set();
    this.#creatingFor.set(projectId, all);
    all.add(work);
    const done = () => {
      all.delete(work);
      if (all.size === 0 && this.#creatingFor.get(projectId) === all)
        this.#creatingFor.delete(projectId);
    };
    void work.then(done, done);
    return work;
  }

  /** The newest run of this plan or of a later version of it; a run of an older one is not. */
  findRun(planId: string): string | null {
    const plan = this.#o.factory.planner.get(planId);
    if (!plan) return null;
    const row = this.#s.db
      .prepare(
        `SELECT e.id FROM executions e JOIN plans p ON p.id = e.plan_id
         WHERE p.lineage_id = ? AND p.version >= ? ORDER BY e.rowid DESC LIMIT 1`,
      )
      .get(plan.lineageId, plan.version) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * After a person chose replan, the run waits until the revised plan's run exists: for the
   * revision, then for its approval (the operator's, as it was made outside Jarl), then for its
   * run. `revisedPlanId` names the revision once there is one.
   */
  #replan(
    execution: { id: string; status: string },
    final: boolean,
    tasks: { escalation: string | null; escalationReason: string | null }[],
    plan: Plan | null,
  ): Pick<RunState, "awaitingReplan" | "revisedPlanId"> {
    // Cancelled for a revision whose run is not there: that run is still to be started, however
    // long ago, so the job keeps it to start rather than ending with the old run.
    const superseded = final ? this.#supersededBy(execution) : undefined;
    if (superseded && this.#o.factory.planner.get(superseded))
      return { awaitingReplan: true, revisedPlanId: superseded };
    const chosen =
      !final &&
      tasks.some((t) => t.escalation === "replan" && REPLAN_DECIDED.test(t.escalationReason ?? ""));
    if (!chosen) return { awaitingReplan: false };
    const revised = plan
      ? this.#o.factory.planner
          .listLineage(plan.lineageId)
          .filter((p) => p.version > plan.version)
          .sort((a, b) => b.version - a.version)[0]
      : undefined;
    return { awaitingReplan: true, ...(revised ? { revisedPlanId: revised.id } : {}) };
  }

  run(executionId: string): RunState | null {
    const { hub, planner } = this.#o.factory;
    const execution = this.#latestExecution(executionId);
    if (!execution) return null;
    const { id, status } = execution;
    const tasks = hub.reader.tasks(id);
    const final = FINAL_STATUSES.has(status);
    const plan = planner.get(execution.planId);
    const gates = new Map(
      this.#o.factory.delivery.gateResults(id).map((g) => [g.planTaskId, g] as const),
    );
    const escalations: EscalationState[] = final
      ? []
      : tasks
          // A person asked for a new plan: the task waits for it, and nothing is left to ask.
          .filter((t) => t.escalation && !REPLAN_DECIDED.test(t.escalationReason ?? ""))
          .map((t) => {
            const failed = this.#failure(id, t.planTaskId);
            const budget =
              BUDGET.test(t.escalationReason ?? "") || BUDGET.test(t.blockedReason ?? "");
            return {
              planTaskId: t.planTaskId,
              // Its id is the task's short name; the objective is a paragraph.
              objective: t.planTaskId,
              reason: budget
                ? budgetReason(t.blockedReason ?? t.escalationReason ?? "")
                : failureReason(
                    t.escalationReason,
                    gates.get(t.planTaskId),
                    failed?.reason ?? null,
                  ),
              // Mimir's count, which the operator also sees there.
              attempts: refusedAttempt(t.escalationReason) ?? (failed?.attempt || t.attempts),
              budget,
              canRetry: !RETRY_REFUSED.test(t.escalationReason ?? ""),
              steward: this.#recommendation(
                "escalation.resolve",
                `${id}:${t.planTaskId}:${t.attempts}`,
              ),
            };
          });
    // A run-wide budget escalates no task, yet the run waits on it.
    if (
      status === "awaiting_human" &&
      hub.reader
        .inbox(id)
        .some((i) => i.status === "open" && i.kind === "budget_exceeded" && i.planTaskId === null)
    )
      escalations.push({
        planTaskId: RUN_BUDGET,
        objective: "the whole run",
        reason: "the run's budget in Mimir is used up",
        attempts: 0,
        budget: true,
        steward: unavailable("Only you can raise a budget"),
      });
    // The checks that make a delivery worth reading run right after the run settles.
    const delivered = DELIVERED_STATUSES.has(status) && !this.#checking(id, status);
    if (DELIVERED_STATUSES.has(status) && !delivered) this.#settling.add(id);
    return {
      executionId: id,
      flagged: this.#planFlagged(plan),
      status,
      outcome: delivered
        ? "delivered"
        : final && !DELIVERED_STATUSES.has(status) && !this.#beingReplaced(execution)
          ? "ended"
          : "running",
      tasksDone: tasks.filter((t) => t.status === "completed").length,
      tasksTotal: tasks.length,
      escalations,
      ...this.#replan(execution, final, tasks, plan ?? null),
      startInFlight: this.#startInFlight(plan ?? null),
      permissions: final
        ? []
        : hub.reader
            .approvals(id)
            .filter((a) => a.status === "pending")
            .map((a) => ({
              // As Heimdall knows the request.
              id: a.mimirApprovalId,
              action: a.action,
              text: a.reason ?? `An agent asks to run ${a.action}.`,
            })),
      deliverySummary: delivered ? this.#deliverySummary(id) : null,
    };
  }

  /** From stored rows only. Never claims a check passed that did not run. */
  #deliverySummary(executionId: string): string {
    const row = this.#s.db
      .prepare(
        "SELECT report_json FROM deliveries WHERE execution_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(executionId) as { report_json: string } | undefined;
    let files: number | null = null;
    try {
      const changed = row && (JSON.parse(row.report_json) as { changedFiles?: { path: string }[] });
      if (changed?.changedFiles) files = new Set(changed.changedFiles.map((f) => f.path)).size;
    } catch {
      // An unreadable report only costs the file count.
    }
    const work = deliveriesWork(this.#s.db, [executionId]).get(executionId);
    const gates = new Map(
      this.#o.factory.delivery.gateResults(executionId).map((g) => [g.planTaskId, g] as const),
    );
    const tasks = this.#o.factory.hub.reader.tasks(executionId);
    const names = (ts: { planTaskId: string }[]) => listed(ts.map((t) => t.planTaskId));
    const failed = tasks.filter((t) => gates.get(t.planTaskId)?.passed === false);
    const skipped = tasks.filter((t) => t.resolution === "skipped");
    const notRun = tasks.filter(
      (t) => t.resolution === "skipped_dependency" || (!t.resolution && t.status !== "completed"),
    );
    const unchecked = tasks.filter(
      (t) => t.status === "completed" && !t.resolution && !gates.has(t.planTaskId),
    );
    const problems = [
      ...(failed.length ? [`checks failed on ${names(failed)}`] : []),
      ...(skipped.length
        ? [`${names(skipped)} ${skipped.length === 1 ? "was" : "were"} skipped`]
        : []),
      ...(notRun.length ? [`${names(notRun)} did not run`] : []),
      ...(unchecked.length && !failed.length ? ["not every gate has been checked"] : []),
    ];
    const checks =
      work?.work.gatePassed === true && problems.length === 0
        ? "all gates passed"
        : `${listed(problems.length ? problems : ["not every gate has been checked"])}, so review it before you use it`;
    const changed =
      work?.workKind === "change" && files ? `${counted(files, "file")} changed, ` : "";
    return `The run finished: ${changed}${checks}.`;
  }

  // ------------------------------------------------------------------ recommendations

  /**
   * A recommendation Jarl may approve on. The API token alone is enough to add notes, earlier
   * decisions, lessons and knowledge, so advice that drew on them cannot replace a person.
   */
  #approval(kind: "spec" | "plan", record: Specification | Plan): RecommendationState {
    const type: DecisionType = kind === "spec" ? "spec.approve" : "plan.approve";
    if (this.#edited(kind, record.lineageId))
      return unavailable("It was edited after drafting, so it needs your approval");
    if (kind === "plan" && this.#otherApprovedPlan((record as Plan).specId, record.lineageId))
      return unavailable(OTHER_PLAN);
    const against = this.#advisedAgainst(type, kind, record);
    if (against !== null)
      return unavailable(
        `The Steward's advice on version ${against} was not a clear approval, and a later version does not change that, so it needs your approval`,
      );
    const { store } = this.#o.steward;
    const accepted = store.guidanceEntryIds(record.projectId);
    const steerable = store
      .byKey(type, record.id)
      ?.inputs.some(
        (input) =>
          ["note", "past_decision", "lesson"].includes(input.kind) ||
          (input.kind === "guidance" && !accepted.has(input.ref.replace(/^knowledge:/, ""))),
      );
    if (steerable)
      return unavailable(
        "The Steward's advice drew on notes, earlier decisions, lessons or knowledge that nobody confirmed with the pairing code, so it needs your approval",
      );
    return this.#recommendation(type, record.id);
  }

  /**
   * The earlier version, if any, whose approval the Steward or the operator decided against. An
   * answer makes a new version with new advice, and anyone with the API token can answer.
   */
  #advisedAgainst(
    type: DecisionType,
    kind: "spec" | "plan",
    record: Specification | Plan,
  ): number | null {
    const versions: { id: string; version: number }[] =
      kind === "spec"
        ? this.#s.specs.listLineage(record.lineageId)
        : this.#o.factory.planner.listLineage(record.lineageId);
    const against = versions.find((v) => {
      if (v.version >= record.version) return false;
      const d = this.#o.steward.store.byKey(type, v.id);
      return d !== undefined && !clearlyFor(d);
    });
    return against?.version ?? null;
  }

  /** Whether any version came in through the API. One that cannot be checked counts as edited. */
  #edited(kind: "spec" | "plan", lineageId: string): boolean {
    try {
      return revisedOutside(this.#s.db, kind, lineageId);
    } catch {
      return true;
    }
  }

  #recommendation(type: DecisionType, key: string): RecommendationState {
    const state = this.#stewardState(type, key);
    const id = `${type}\u0000${key}`;
    if (state.state !== "waiting") {
      this.#waiting.delete(id);
      return state;
    }
    const now = this.#o.now().getTime();
    const known = this.#waiting.get(id);
    if (!known) this.#waiting.set(id, { type, key, since: now, reported: false });
    // The Steward skips a type it cannot read and says so only in its log. Nobody should wait
    // forever for that.
    else if (this.#overdue(known.since))
      return unavailable("The Steward has not produced a recommendation in time");
    return state;
  }

  #overdue(since: number): boolean {
    return this.#o.now().getTime() - since >= (this.#o.recommendationWaitMs ?? 15 * 60_000);
  }

  #stewardState(type: DecisionType, key: string): RecommendationState {
    const { steward } = this.#o;
    const { store } = steward;
    if (store.paused()) return unavailable("The Steward is paused");
    if (store.mode(type) === "off")
      return unavailable("The Steward is turned off for this kind of decision");
    const d = store.byKey(type, key);
    if (d && d.status !== "pending")
      // A subject gets one decision ever, so no new recommendation will come.
      return unavailable(
        d.status === "rejected" || d.status === "rolled_back"
          ? "You turned down the Steward's recommendation"
          : d.status === "expired"
            ? "The Steward's recommendation expired"
            : `The Steward's recommendation was already ${d.status}`,
      );
    if (d?.recommendation.value)
      return {
        state: "ready",
        recommendation: {
          decisionId: d.id,
          value: d.recommendation.value,
          detail: d.recommendation.detail ?? null,
          reasoning: d.reasoning,
          confidence: d.confidence,
        },
      };
    if (d && d.attempts >= STEWARD_ATTEMPTS)
      return unavailable("The Steward could not produce a recommendation");
    if (!steward.running) return unavailable("The Steward is not running");
    return { state: "waiting" };
  }

  /**
   * Whether something Jarl waits for that sends no event is over: a recommendation that arrived
   * or will never come, or a verified run whose checks ended.
   */
  settled(): boolean {
    const { hub } = this.#o.factory;
    let settled = false;
    for (const id of this.#settling)
      if (!this.#checking(id, hub.reader.get(id)?.status ?? ""))
        settled = this.#settling.delete(id);
    for (const [id, w] of this.#waiting) {
      if (this.#stewardState(w.type, w.key).state !== "waiting") this.#waiting.delete(id);
      else if (!w.reported && this.#overdue(w.since)) w.reported = true;
      else continue;
      settled = true;
    }
    return settled;
  }

  // ------------------------------------------------------------------ actions

  /** An in-process call to one of the server's own routes; a refusal is rethrown as is. */
  async #call(url: string, payload: unknown): Promise<Record<string, unknown>> {
    const res = await this.#o.app.inject({
      method: "POST",
      url,
      payload: payload as Record<string, unknown>,
      headers: {
        host: "127.0.0.1",
        authorization: `Bearer ${this.#o.authToken}`,
        "idempotency-key": `jarl-${randomUUID()}`,
      },
    });
    let body: Record<string, unknown>;
    try {
      body = res.json();
    } catch {
      body = {};
    }
    if (res.statusCode >= 400) {
      const err = (body["error"] ?? {}) as { code?: string; message?: string };
      throw new ApiError(
        res.statusCode,
        (err.code ?? "internal") as ConstructorParameters<typeof ApiError>[1],
        err.message ?? `${stepOf(url)} failed inside Sindri, which gave no reason`,
      );
    }
    return body;
  }

  /** Calls with the same key while one runs share it: both would pass the "exists already" check. */
  #once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const running = this.#inFlight.get(key);
    if (running) return running as Promise<T>;
    const p = fn().finally(() => this.#inFlight.delete(key));
    this.#inFlight.set(key, p);
    return p;
  }

  /**
   * Remembers `value` under a key, or returns what an earlier call stored. Unlike a route's
   * ledger entry it is complete at once, so a crash cannot leave it half done.
   */
  #remember<T>(key: string, projectId: string, make: () => T): { value: T; fresh: boolean } {
    const { commands, db } = this.#s;
    const ledgerKey = `jarl:${key}`;
    return db.transaction(() => {
      const stored = commands.begin(ledgerKey, "JARL", projectId, null);
      if (stored) return { value: JSON.parse(stored.body) as T, fresh: false };
      const value = make();
      commands.complete(
        ledgerKey,
        { statusCode: 200, contentType: null, body: JSON.stringify(value) },
        projectId,
      );
      return { value, fresh: true };
    })();
  }

  /** What `#remember` stored under a key, if anything. */
  #recall<T>(key: string): T | undefined {
    const row = this.#s.db
      .prepare("SELECT response FROM commands WHERE idempotency_key = ? AND state = 'done'")
      .get(`jarl:${key}`) as { response: string } | undefined;
    return row && (JSON.parse(row.response) as T);
  }

  /**
   * Stores which step made a spec or plan in the transaction that inserts it, so a crash cannot
   * come between the two. The triggers belong to this connection and are not part of the schema.
   */
  #recordCreations(): void {
    const { db } = this.#s;
    db.function("jarl_creating", (kind: unknown, parent: unknown): string | null => {
      const c = this.#creating.getStore();
      return c?.active && c.kind === kind && c.parent === parent ? `jarl:${c.key}` : null;
    });
    for (const [kind, table, parent] of [
      ["spec", "specifications", "intake_id"],
      ["plan", "plans", "spec_id"],
    ])
      db.exec(`
        DROP TRIGGER IF EXISTS temp.jarl_made_${kind};
        CREATE TEMP TRIGGER jarl_made_${kind} AFTER INSERT ON main.${table}
        WHEN NEW.version = 1 AND jarl_creating('${kind}', NEW.${parent}) IS NOT NULL
        BEGIN
          INSERT OR IGNORE INTO commands (idempotency_key, request_hash, method, url, state, status_code,
            response, project_id, created_at, completed_at)
          VALUES (jarl_creating('${kind}', NEW.${parent}), '', 'JARL', NEW.project_id, 'done', 200,
            json_quote(NEW.id), NEW.project_id, NEW.created_at, NEW.created_at);
        END;`);
  }

  /** Has a route create the first version of a spec or plan, once per key. Returns its id. */
  async #create(c: Omit<Creating, "active">, url: string, payload: unknown): Promise<string> {
    const creating: Creating = { ...c, active: true };
    try {
      const body = await this.#creating.run(creating, () => this.#call(url, payload));
      return (body[c.kind] as { id: string }).id;
    } finally {
      // Timers the call set go on in its context; what they do is not this step's.
      creating.active = false;
    }
  }

  async createIntake(i: {
    projectId: string;
    title: string;
    body: string;
    key: string;
  }): Promise<string> {
    this.#refusePurging(i.projectId);
    const title = i.title.trim().slice(0, 500);
    return this.#remember(
      i.key,
      i.projectId,
      // The intake and its key commit together, so one is never there without the other.
      () => this.#s.intake().createManual({ projectId: i.projectId, title, body: i.body }).id,
    ).value;
  }

  async draftSpec(i: {
    projectId: string;
    intakeId: string;
    request: string;
    key: string;
  }): Promise<string> {
    this.#refusePurging(i.projectId);
    return this.#track(i.projectId, this.#draftSpec(i));
  }

  #draftSpec(i: { projectId: string; intakeId: string; request: string; key: string }) {
    return this.#once(i.key, async () => {
      const made = this.#recall<string>(i.key);
      if (made) return this.#latestSpec(made)?.id ?? made;
      return this.#create({ kind: "spec", parent: i.intakeId, key: i.key }, "/v1/director/draft", {
        projectId: i.projectId,
        intakeId: i.intakeId,
        request: i.request,
      });
    });
  }

  #requireSpec(specId: string): Specification {
    const spec = this.#latestSpec(specId);
    if (!spec) throw new SindriError("not_found", "specification not found");
    return spec;
  }

  #requirePlan(planId: string): Plan {
    const plan = this.#latestPlan(planId);
    if (!plan) throw new SindriError("not_found", "plan not found");
    return plan;
  }

  submitSpec(specId: string, key: string): Promise<void> {
    return this.#once(key, async () => {
      const spec = this.#requireSpec(specId);
      if (spec.status === "review" || spec.status === "approved") return;
      await this.#call(`/v1/specs/${encodeURIComponent(spec.id)}/submit`, {});
    });
  }

  answerQuestion(i: {
    specId: string;
    questionId: string;
    answer: string;
    decisionId: string | null;
    actor: string;
    key: string;
  }): Promise<void> {
    return this.#once(i.key, async () => {
      const spec = this.#requireSpec(i.specId);
      if (!spec.body.openQuestions.some((q) => q.id === i.questionId)) {
        if (this.#answered(spec.lineageId, i)) return;
        throw new OperatorNeeded(
          "this question was already answered or is gone, so the new answer was not recorded",
        );
      }
      if (
        await this.#accept("spec.answer", `${spec.lineageId}:${i.questionId}`, i.answer, {
          decisionId: i.decisionId,
          actor: i.actor,
        })
      )
        return;
      await this.#call(`/v1/specs/${encodeURIComponent(spec.id)}/answer`, {
        questionId: i.questionId,
        answer: i.answer,
        author: i.actor,
      });
    });
  }

  /** Whether a closed question was closed by exactly this answer (a repeat of a finished step). */
  #answered(lineageId: string, i: { questionId: string; answer: string; actor: string }): boolean {
    const last = this.#s.db
      .prepare(
        `SELECT answer, author FROM director_answers WHERE question_id = ?
           AND spec_id IN (SELECT id FROM specifications WHERE lineage_id = ?)
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(i.questionId, lineageId) as { answer: string; author: string } | undefined;
    return (
      last?.author === i.actor &&
      // Stored answers have secrets and instructions removed, as the Director stores them.
      last.answer === redactInjections(redactSecrets(i.answer.trim()).text)
    );
  }

  /**
   * Performs an action by accepting the Steward's decision on exactly this subject. False when
   * there is none to accept: the operator's own answer then stands by itself, while Jarl, which
   * acts only on a recommendation, is refused.
   */
  async #accept(
    type: DecisionType,
    key: string,
    value: string,
    by: { decisionId: string | null; actor: string },
  ): Promise<boolean> {
    const { steward } = this.#o;
    const d = by.decisionId ? steward.store.get(by.decisionId) : undefined;
    if (d && d.status === "pending" && d.type === type && d.dedupeKey === key) {
      await steward.accept(d.id, { value }, { actor: by.actor });
      this.#o.onChange?.();
      return true;
    }
    if (by.actor !== "user")
      throw new SindriError(
        "invalid_state",
        "the Steward's recommendation no longer applies; it changed or was decided meanwhile",
      );
    return false;
  }

  /** Whether a plan outside this lineage was approved for the same work. */
  #otherApprovedPlan(specId: string, lineageId?: string): boolean {
    return this.#o.factory.planner
      .listForSpec(specId)
      .some((p) => p.status === "approved" && p.lineageId !== lineageId);
  }

  async proposePlan(specId: string, key: string): Promise<string> {
    const projectId = this.#latestSpec(specId)?.projectId;
    this.#refusePurging(projectId);
    return this.#track(projectId, this.#proposePlan(specId, key));
  }

  #proposePlan(specId: string, key: string): Promise<string> {
    return this.#once(key, async () => {
      const spec = this.#requireSpec(specId);
      const made = this.#recall<string>(key);
      if (made) return this.#latestPlan(made)?.id ?? made;
      if (this.#otherApprovedPlan(spec.id)) throw new OperatorNeeded(OTHER_PLAN);
      return this.#create({ kind: "plan", parent: spec.id, key }, "/v1/plans/propose", {
        specId: spec.id,
      });
    });
  }

  approve(i: {
    kind: "spec" | "plan";
    id: string;
    decisionId: string;
    grant: Grant;
  }): Promise<void> {
    // One at a time: cleaning up after a failed approval revokes every live secret of its grant,
    // which must not include the one another job's approval is using.
    const run = this.#approving.then(() => this.#approve(i));
    this.#approving = run.catch(() => {});
    return run;
  }

  async #approve(i: {
    kind: "spec" | "plan";
    id: string;
    decisionId: string;
    grant: Grant;
  }): Promise<void> {
    const { approvals, steward } = this.#o;
    const spec = i.kind === "spec";
    const record = spec ? this.#requireSpec(i.id) : this.#requirePlan(i.id);
    if (record.id !== i.id)
      throw new SindriError("invalid_state", `the ${i.kind} changed; look at its latest version`);
    const ours = () => {
      const now = spec ? this.#s.specs.get(record.id) : this.#o.factory.planner.get(record.id);
      if (now?.status !== "approved") return false;
      if (now.approvedBy === `jarl#${i.grant.id}`) return true;
      throw new OperatorNeeded(`this ${i.kind} was already approved by someone else, not by Jarl`);
    };
    if (ours()) return;
    const grant = this.#o.activeGrant(record.projectId);
    if (!grant || grant.id !== i.grant.id || grant.projectId !== record.projectId)
      throw new ApiError(403, "approval_required", "Jarl's grant for this project is not active");
    const state = spec ? this.spec(record.id) : this.plan(record.id);
    if (state?.flagged !== false)
      throw new ApiError(
        409,
        "untrusted_unacknowledged",
        `this ${i.kind} was built from text with flagged instructions; only you can approve it`,
      );
    if (state.approval.state === "unavailable")
      throw new SindriError("invalid_state", state.approval.reason);
    if (
      state.approval.state !== "ready" ||
      state.approval.recommendation.decisionId !== i.decisionId ||
      state.approval.recommendation.value.trim() !== "approve"
    )
      throw new SindriError(
        "invalid_state",
        `the Steward does not recommend approving this ${i.kind} any more`,
      );
    if (!(state.approval.recommendation.confidence >= APPROVE_CONFIDENCE))
      throw new SindriError(
        "invalid_state",
        `the Steward is not confident enough about approving this ${i.kind}`,
      );
    const action: DelegatedAction = spec ? "spec.approve" : "plan.approve";
    const { approvalSecret, principal } = approvals.delegate({
      action,
      projectId: record.projectId,
      subjectId: record.id,
      grantId: grant.id,
    });
    try {
      await steward.accept(i.decisionId, {}, { actor: principal, approval: approvalSecret });
    } catch (err) {
      approvals.revokeDelegations(grant.id);
      // The approval went through and only the decision's own record was overtaken.
      if (!ours()) throw err;
    }
    this.#o.onChange?.();
  }

  async startRun(planId: string, key: string): Promise<string> {
    const projectId = this.#o.factory.planner.get(planId)?.projectId;
    this.#refusePurging(projectId);
    return this.#track(projectId, this.#startRun(planId, key));
  }

  #startRun(planId: string, key: string): Promise<string> {
    return this.#once(key, async () => {
      const plan = this.#requirePlan(planId);
      // Removed and finished runs count: starting another one is the operator's choice.
      const existing = this.#s.db
        .prepare(
          `SELECT id FROM executions WHERE plan_id = ? AND plan_version = ?
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(plan.id, plan.version) as { id: string } | undefined;
      if (existing) return existing.id;
      // A person who approved Jarl's plan as well wants it to run; Jarl alone does not decide that.
      if (
        plan.approvedBy?.startsWith("jarl#") &&
        this.#otherApprovedPlan(plan.specId, plan.lineageId)
      )
        throw new OperatorNeeded(OTHER_PLAN);
      // Someone else's start of this plan is still being handled: look again once it is done.
      if (this.startPending(plan.id))
        throw new SindriError("invalid_state", "a run of this plan is being started already");
      const body = await this.#call("/v1/executions", { planId: plan.id });
      return (body["execution"] as { id: string }).id;
    });
  }

  resolveEscalation(i: {
    executionId: string;
    planTaskId: string;
    decision: "retry" | "skip" | "replan" | "abort";
    reason: string;
    decisionId: string | null;
    actor: string;
    key: string;
  }): Promise<void> {
    return this.#once(i.key, async () => {
      const { hub, planner } = this.#o.factory;
      const execution = hub.reader.get(i.executionId);
      const task = hub.reader.tasks(i.executionId).find((t) => t.planTaskId === i.planTaskId);
      const projectId = execution && planner.get(execution.planId)?.projectId;
      if (!execution || !task || !projectId)
        throw new SindriError("not_found", "execution task not found");
      // The run records each decision with what it changes, in one transaction. So its record
      // after this key was first used, and nothing else, says whether a repeat is already done.
      const earlier = this.#recall<{ attempts: number; after: number }>(i.key);
      if (earlier && this.#resolvedSince(earlier.after, i)) return;
      if (FINAL_STATUSES.has(execution.status))
        throw new OperatorNeeded(
          `the run has finished (${runStatusText(execution.status)}), so "${i.decision}" was not applied`,
        );
      if (!task.escalation)
        throw new OperatorNeeded(
          `this task no longer waits for a decision, so "${i.decision}" was not applied`,
        );
      if (earlier && earlier.attempts !== task.attempts)
        throw new OperatorNeeded(
          `the task failed again after another attempt, so "${i.decision}" was not applied`,
        );
      const { after } =
        earlier ??
        this.#remember(i.key, projectId, () => ({
          attempts: task.attempts,
          after: this.#lastEvent(i.executionId),
        })).value;
      const accepted = await this.#accept(
        "escalation.resolve",
        `${i.executionId}:${i.planTaskId}:${task.attempts}`,
        i.decision,
        { decisionId: i.decisionId, actor: i.actor },
      );
      if (!accepted) {
        try {
          // Like the escalation route: the resolution resumes the loop, as the run's consumer.
          await hub.takeover(i.executionId, ({ loop }, signal) =>
            loop.resolveEscalation(i.executionId, i.planTaskId, {
              decision: i.decision,
              actor: i.actor,
              reason: i.reason,
              signal,
            }),
          );
        } catch (err) {
          throw asMimirUnavailable(err);
        }
        this.#o.onChange?.();
      }
      if (!this.#resolvedSince(after, i))
        throw new OperatorNeeded(`"${i.decision}" was not applied to the task`);
    });
  }

  #lastEvent(executionId: string): number {
    const row = this.#s.db
      .prepare("SELECT MAX(rowid) AS seq FROM execution_events WHERE execution_id = ?")
      .get(executionId) as { seq: number | null };
    return row.seq ?? 0;
  }

  #resolvedSince(
    after: number,
    i: { executionId: string; planTaskId: string; decision: string; actor: string },
  ): boolean {
    return (
      this.#s.db
        .prepare(
          `SELECT 1 FROM execution_events
           WHERE execution_id = ? AND rowid > ? AND source = 'sindri' AND type = 'escalation_resolved'
             AND json_extract(payload_json, '$.planTaskId') = ?
             AND json_extract(payload_json, '$.decision') = ?
             AND json_extract(payload_json, '$.actor') = ? LIMIT 1`,
        )
        .get(i.executionId, after, i.planTaskId, i.decision, i.actor) !== undefined
    );
  }

  cancelRun(executionId: string, reason: string, key: string): Promise<void> {
    return this.#once(key, async () => {
      const execution = this.#o.factory.hub.reader.get(executionId);
      if (!execution) throw new SindriError("not_found", "execution not found");
      if (this.#beingReplaced(execution))
        throw new SindriError(
          "invalid_state",
          "a new run is being started in place of this one; cancel that one once it exists",
        );
      if (FINAL_STATUSES.has(execution.status)) return;
      await this.#call(`/v1/executions/${encodeURIComponent(execution.id)}/cancel`, { reason });
      const now = this.#o.factory.hub.reader.get(execution.id)?.status;
      if (!now || !FINAL_STATUSES.has(now))
        throw new SindriError(
          "invalid_state",
          `the run was not cancelled; it is ${now ? runStatusText(now) : "gone"}`,
        );
    });
  }
}
