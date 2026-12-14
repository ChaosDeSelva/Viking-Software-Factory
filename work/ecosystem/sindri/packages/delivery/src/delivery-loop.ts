import { randomUUID } from "node:crypto";
import { ensureDeliverySchema } from "./schema.js";
import { projectDecisionLogSnapshot, SindriError, type SqliteDatabase } from "@sindri/knowledge";
import {
  isMimirError,
  type ApprovalDecision,
  type MimirClientFacade,
  type MimirEvent,
} from "@sindri/mimir-client";
import type { Escalation, Plan, PlanTask } from "@sindri/planner";

export const EXECUTION_STATUSES = [
  "pending",
  "running",
  "awaiting_human",
  "blocked",
  "replan_requested",
  "verified_pending_review",
  "cancelled",
  "failed",
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

const FINAL: readonly ExecutionStatus[] = ["verified_pending_review", "cancelled", "failed"];

/**
 * What Sindri does with a Mimir `approval.requested`. Actions in `deny` are rejected at once;
 * everything else goes to the inbox for a human. There is deliberately no auto-approve list.
 */
export interface PermissionPolicy {
  /**
   * Informational: actions the project expects to need approval. Unlisted actions go to the
   * inbox too (deny by default), so this list never changes what the loop does.
   */
  requireApproval: string[];
  deny?: string[];
}

/** Structural logger (compatible with `@sindri/director`'s `Logger`). */
export interface DeliveryLogger {
  warn(msg: string, fields?: Record<string, unknown>): void;
}

/** A human's answer to an escalated task. */
export type EscalationDecision = "retry" | "skip" | "replan" | "abort";

export interface ResolveEscalationInput {
  decision: EscalationDecision;
  actor: string;
  reason: string;
  signal?: AbortSignal;
}

export interface InboxItem {
  id: string;
  executionId: string;
  kind: "escalation" | "budget_exceeded";
  planTaskId: string | null;
  detail: unknown;
  status: "open" | "resolved";
  createdAt: string;
  resolvedAt: string | null;
}

export interface Execution {
  id: string;
  planId: string;
  planVersion: number;
  mimirMissionId: string;
  status: ExecutionStatus;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  /** 1 for the first execution of a plan version, 2 for the next, ... */
  runNumber: number;
  /** When an operator removed the run from lists (absent while it is listed). */
  removedAt?: string;
  removedReason?: string;
}

export interface ExecutionTask {
  id: string;
  executionId: string;
  planTaskId: string;
  mimirTaskId: string;
  /** Mimir task status, from `task.*` events only. */
  status: string;
  /** Failed attempts seen so far, plus retries a human granted on an escalation. */
  attempts: number;
  lastEventCursor: string | null;
  escalation: Escalation | null;
  escalationReason: string | null;
  /** Set when a human skipped the task (or it sat behind a skipped task). */
  resolution: "skipped" | "skipped_dependency" | null;
  /** Why Sindri considers the task blocked (e.g. `budget_exceeded: tokens 120/100`). */
  blockedReason: string | null;
  /** The latest Mimir session seen on this task's events (agent deep links), if any. */
  sessionId: string | null;
}

export interface ExecutionApproval {
  id: string;
  executionId: string;
  mimirApprovalId: string;
  planTaskId: string | null;
  action: string;
  reason: string | null;
  disposition: "inbox" | "auto_rejected";
  status: "pending" | "approved" | "rejected" | "expired";
  requestedAt: string;
  decidedAt: string | null;
}

export interface ArtifactRef {
  id: string;
  executionId: string;
  mimirArtifactId: string;
  planTaskId: string | null;
  kind: string;
  sha256: string;
  uri: string;
}

export interface ExecutionEventRow {
  id: string;
  /** Null for rows Sindri wrote itself (`source: "sindri"`). */
  mimirEventId: string | null;
  source: "mimir" | "sindri";
  type: string;
  payload: unknown;
  occurredAt: string;
}

export type DeliveryNotice =
  | { type: "event"; executionId: string; eventType: string; mimirEventId: string }
  | { type: "status_changed"; executionId: string; from: ExecutionStatus; to: ExecutionStatus }
  | {
      type: "awaiting_human";
      executionId: string;
      approvalId: string;
      action: string;
      planTaskId: string | null;
    }
  | {
      type: "escalated";
      executionId: string;
      planTaskId: string;
      escalation: Escalation;
      reason: string;
    }
  /** For S6: the plan needs revising before this execution can finish. */
  | { type: "replan_requested"; executionId: string; planTaskId: string; reason: string }
  | {
      type: "inbox_item";
      executionId: string;
      inboxId: string;
      kind: InboxItem["kind"];
      planTaskId: string | null;
    };

export interface RunResult {
  status: ExecutionStatus;
  /** True when the run stopped because its signal aborted, not because the execution settled. */
  interrupted: boolean;
}

export interface DeliveryLoopOptions {
  db: SqliteDatabase;
  /** Should share `db`, so event rows and the follow cursor commit in one transaction. */
  mimir: MimirClientFacade;
  permissionPolicy?: PermissionPolicy;
  now?: () => Date;
  /** Default writes warnings to `console.warn`. */
  logger?: DeliveryLogger;
  /**
   * Owner of verification failures (`task.failed` with a `verification_*` reason): S6's
   * `GateRunner.enforce`. It spends attempts from the same `execution_tasks.attempts` counter and
   * retries under the same `sindri:retry:<task>:<attempt>` keys, so runtime and verification
   * failures share one `maxRetries` budget. Without it, DeliveryLoop retries every failure.
   */
  verificationFailures?: VerificationFailureHandler;
}

/** Handles a verification failure; `retried`/`repair_task_created` mean the task goes on. */
export interface VerificationFailureHandler {
  enforce(executionId: string, planTaskId: string): Promise<{ action: string; error?: string }>;
}

const isVerificationFailure = (reason: string) => reason.startsWith("verification_");

/**
 * Mimir's `blockedReason`s for a task parked on a hard budget: exhausted, or not measurable with
 * `onUnknown: block`. Only Mimir releases such a task (to `ready`, once the budget has room); its
 * retry endpoint refuses it.
 */
const BUDGET_BLOCKS = ["budget_exceeded", "budget_uncertain"] as const;
type BudgetBlock = (typeof BUDGET_BLOCKS)[number];
const budgetBlockOf = (reason: string | null | undefined): BudgetBlock | undefined =>
  BUDGET_BLOCKS.find((b) => reason === b || reason?.startsWith(`${b}:`));
/** Mimir's `blockedReason` for a task whose agent cannot work; Mimir releases it itself. */
const AGENT_UNAVAILABLE = "agent_unavailable";

/** A `budget.exceeded` payload. */
interface BudgetUse {
  budgetId: string;
  unit: string;
  used: number;
  limit: number;
  mimirEventId: string;
}

const UNKNOWN_USAGE_RECOVERY =
  "Inspect the crew’s usage in Mimir. To start a fresh run, cancel this run and run the approved plan with an available agent that reports usage.";

/** `blocked_reason` and escalation reason of a task parked on a budget. */
function budgetReasons(block: BudgetBlock, use: BudgetUse | undefined) {
  // Unmeasured usage has no numbers; an older `budget.exceeded` would show stale ones.
  if (block === "budget_uncertain") use = undefined;
  const blockedReason = use ? `${block}: ${use.unit} ${use.used}/${use.limit}` : block;
  const what =
    block === "budget_uncertain"
      ? "Mimir cannot measure the crew's usage against its hard budget"
      : use
        ? `the crew budget is used up (${use.unit} ${use.used} of ${use.limit}, budget ${use.budgetId})`
        : "the crew budget is used up";
  const advice =
    block === "budget_uncertain"
      ? UNKNOWN_USAGE_RECOVERY
      : "Raise the crew budget in Mimir, then retry; or skip, replan or abort.";
  return {
    blockedReason,
    escalationReason: `${blockedReason}: blocked in Mimir because ${what}. ${advice}`,
  };
}

interface ExecutionRow {
  id: string;
  plan_id: string;
  plan_version: number;
  mimir_mission_id: string;
  status: ExecutionStatus;
  started_at: string | null;
  finished_at: string | null;
  plan_json: string;
  created_at: string;
  run_number: number;
  removed_at?: string | null;
  removed_reason?: string | null;
}

interface TaskRow {
  id: string;
  execution_id: string;
  plan_task_id: string;
  mimir_task_id: string;
  status: string;
  attempts: number;
  last_event_cursor: string | null;
  escalation: Escalation | null;
  escalation_reason: string | null;
  resolution: ExecutionTask["resolution"];
  blocked_reason: string | null;
  session_id: string | null;
}

interface ApprovalRow {
  id: string;
  execution_id: string;
  mimir_approval_id: string;
  plan_task_id: string | null;
  action: string;
  reason: string | null;
  disposition: "inbox" | "auto_rejected";
  status: ExecutionApproval["status"];
  requested_at: string;
  decided_at: string | null;
}

/** Side-effect decisions made before an event's rows are committed. */
interface Decision {
  retry?: { attempts: number };
  escalate?: { escalation: Escalation; reason: string };
  approval?: { disposition: "inbox" | "auto_rejected" };
}

/**
 * Executes an approved plan through Mimir and reconciles Mimir's events into Sindri's execution
 * records. Task state changes only on `task.*` events; agent text never moves state. Approval
 * requests are surfaced to the inbox (or rejected when the policy denies the action); Sindri
 * never approves on its own.
 */
export class DeliveryLoop {
  private readonly db: SqliteDatabase;
  private readonly mimir: MimirClientFacade;
  private readonly policy: PermissionPolicy;
  private readonly now: () => Date;
  private readonly listeners = new Set<(n: DeliveryNotice) => void>();
  private readonly logger: DeliveryLogger;
  private readonly verificationFailures: VerificationFailureHandler | undefined;

  constructor(options: DeliveryLoopOptions) {
    this.db = options.db;
    this.mimir = options.mimir;
    this.policy = options.permissionPolicy ?? { requireApproval: [] };
    this.verificationFailures = options.verificationFailures;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? {
      warn: (msg, fields) => console.warn(`[sindri/delivery] ${msg}`, fields ?? {}),
    };
    ensureDeliverySchema(this.db);
  }

  /** Subscribe to notices; returns an unsubscribe function. */
  on(listener: (n: DeliveryNotice) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private snapshotDecisions(
    plan: Plan,
    run: number,
    through: string,
  ): ReturnType<typeof projectDecisionLogSnapshot> {
    // A crash or lost pin response must retry the exact snapshot requested by this verifier.
    const key = [plan.projectId, plan.id, plan.version, run];
    return this.db
      .transaction(() => {
        const row = this.db
          .prepare(
            "SELECT entries_json FROM execution_decision_snapshots WHERE project_id = ? AND plan_id = ? AND plan_version = ? AND run_number = ?",
          )
          .get(...key) as { entries_json: string } | undefined;
        if (row)
          return JSON.parse(row.entries_json) as ReturnType<typeof projectDecisionLogSnapshot>;
        const entries = projectDecisionLogSnapshot(this.db, plan.projectId, through);
        this.db
          .prepare("INSERT INTO execution_decision_snapshots VALUES (?, ?, ?, ?, ?)")
          .run(...key, JSON.stringify(entries));
        return entries;
      })
      .immediate();
  }

  /**
   * Submits the plan to Mimir and records the execution. For a plan version that already has a
   * non-final execution, returns it (the Mimir submission is idempotent too). After a finished
   * execution, a new one gets the next run number and therefore a new Mimir mission; it never
   * reattaches to the old mission.
   */
  async createExecution(
    plan: Plan,
    { projectId, baseCommits }: { projectId: string; baseCommits?: readonly string[] },
  ): Promise<Execution> {
    // A revised plan is the continuation of a run that asked for a replan: nothing else reads
    // `replan_requested`, so the older run of this plan lineage ends here.
    const replanned = this.db
      .prepare(
        `SELECT id FROM executions WHERE status = 'replan_requested'
         AND NOT (plan_id = ? AND plan_version = ?)
         AND json_valid(plan_json) AND json_extract(plan_json, '$.lineageId') = ?`,
      )
      .all(plan.id, plan.version, plan.lineageId) as { id: string }[];
    for (const old of replanned)
      await this.cancelExecution(old.id, {
        actor: "sindri",
        reason: `superseded by revised plan ${plan.id} (version ${plan.version})`,
      });
    const existing = this.db
      .prepare(
        `SELECT * FROM executions WHERE plan_id = ? AND plan_version = ?
         AND status NOT IN ('verified_pending_review', 'cancelled', 'failed')
         ORDER BY created_at LIMIT 1`,
      )
      .get(plan.id, plan.version) as ExecutionRow | undefined;
    if (existing) return toExecution(existing);
    const run =
      (
        this.db
          .prepare(
            "SELECT COALESCE(MAX(run_number), 0) AS n FROM executions WHERE plan_id = ? AND plan_version = ?",
          )
          .get(plan.id, plan.version) as { n: number }
      ).n + 1;
    const submission = await this.mimir.createMissionFromPlan(plan, {
      ...(!plan.work || plan.work.kind === "change" ? { decisionLogAtVerification: true } : {}),
      projectId,
      run,
      ...(baseCommits?.length ? { baseCommits } : {}),
    });
    // Two concurrent requests both pass the check above and get the same mission (the submission
    // is idempotent); the one that arrives second adopts the execution the first recorded.
    const raced = this.db
      .prepare("SELECT * FROM executions WHERE mimir_mission_id = ?")
      .get(submission.missionId) as ExecutionRow | undefined;
    if (raced) return toExecution(raced);
    const id = `exe_${randomUUID()}`;
    const at = this.now().toISOString();
    // Token and cost budgets went to Mimir with the crews; wall-clock limits cannot be enforced there.
    const budgets = submission.unforwardedBudgets;
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO executions (id, plan_id, plan_version, mimir_mission_id, status, plan_json, created_at, run_number, project_id)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(
          id,
          plan.id,
          plan.version,
          submission.missionId,
          JSON.stringify(plan),
          at,
          run,
          plan.projectId,
        );
      this.db
        .prepare(
          "DELETE FROM execution_decision_snapshots WHERE project_id = ? AND plan_id = ? AND plan_version = ? AND run_number = ?",
        )
        .run(plan.projectId, plan.id, plan.version, run);
      const insert = this.db.prepare(
        `INSERT INTO execution_tasks (id, execution_id, plan_task_id, mimir_task_id, status)
         VALUES (?, ?, ?, ?, 'pending')`,
      );
      for (const task of plan.tasks) {
        const mimirTaskId = submission.taskIdMap[task.id];
        if (!mimirTaskId) throw new Error(`Mimir returned no task for plan task ${task.id}`);
        insert.run(`ext_${randomUUID()}`, id, task.id, mimirTaskId);
      }
      if (budgets.length > 0) {
        this.recordSindriEvent(id, "budget_not_forwarded", {
          reason: "Mimir budgets are token and cost limits; wall-clock minutes are not enforced",
          tasks: budgets,
        });
      }
    })();
    if (budgets.length > 0) {
      this.logger.warn("wall-clock budgets are not enforced by Mimir", {
        executionId: id,
        planId: plan.id,
        planVersion: plan.version,
        tasks: budgets.length,
      });
    }
    return this.get(id) as Execution;
  }

  /** Starts the mission (idempotently) and consumes its events until the execution settles. */
  async run(executionId: string, options: { signal?: AbortSignal } = {}): Promise<RunResult> {
    const row = this.row(executionId);
    if (FINAL.includes(row.status)) return { status: row.status, interrupted: false };
    if (!row.started_at) {
      this.db
        .prepare("UPDATE executions SET started_at = ? WHERE id = ?")
        .run(this.now().toISOString(), executionId);
    }
    if (row.status === "pending") this.setStatus(executionId, "running");
    if (!this.missionEnded(executionId)) await this.mimir.start(row.mimir_mission_id);
    return this.consume(executionId, options.signal);
  }

  /** Continues after a restart or a human decision, replaying from the stored cursor. */
  async resume(executionId: string, options: { signal?: AbortSignal } = {}): Promise<RunResult> {
    return this.run(executionId, options);
  }

  /**
   * Restarts a run whose mission ended (failed, cancelled, or waiting on a task Mimir can no
   * longer retry) from where it stopped: Mimir reopens the mission, completed tasks stay done
   * and the others get fresh attempts; Sindri clears their escalations, skips and attempt
   * counts and continues the run. The caller resumes the loop (`resume`).
   */
  async restart(executionId: string, input: { actor: string; reason: string }): Promise<Execution> {
    const row = this.row(executionId);
    // A run waiting on a person no longer reads Mimir's events, so it may not have seen the
    // mission end yet: Mimir's own status settles it.
    const ended =
      this.missionEnded(executionId) ||
      row.status === "cancelled" ||
      ["failed", "cancelled"].includes(
        (await this.mimir.getMission(row.mimir_mission_id)).mission.status,
      );
    const restartable =
      row.status === "failed" ||
      row.status === "cancelled" ||
      (["awaiting_human", "blocked", "replan_requested"].includes(row.status) && ended);
    if (!restartable)
      throw new SindriError(
        "invalid_state",
        row.status === "verified_pending_review"
          ? "this run finished; start the plan again to run it anew"
          : `this run is ${row.status}; only a run that stopped can be restarted`,
      );
    // Whatever Mimir recorded before the restart (failures the run stopped reading when it
    // waited on a person) is history: recorded, never acted on. Otherwise an old failure read
    // after the restart would count against the fresh attempts and escalate the task again.
    const backlog = await this.mimir.catchUp(row.mimir_mission_id);
    for (const e of backlog.events) {
      if (e.type === "mission.decision_log_requested") {
        await this.handle(executionId, JSON.parse(row.plan_json) as Plan, e, undefined);
      }
    }
    this.db.transaction(() => {
      const seen = this.db.prepare(
        "SELECT 1 FROM execution_events WHERE execution_id = ? AND mimir_event_id = ?",
      );
      const insert = this.db.prepare(
        `INSERT INTO execution_events (id, execution_id, mimir_event_id, type, payload_json, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const e of backlog.events) {
        if (seen.get(executionId, e.id)) continue;
        insert.run(
          `exv_${randomUUID()}`,
          executionId,
          e.id,
          e.type,
          JSON.stringify(e.payload),
          e.occurredAt,
        );
      }
    })();
    if (backlog.cursor) this.mimir.saveCursor(row.mimir_mission_id, backlog.cursor);
    await this.mimir.reopen(row.mimir_mission_id, `restarted by ${input.actor}: ${input.reason}`);
    const at = this.now().toISOString();
    const notices: DeliveryNotice[] = [];
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE execution_tasks SET escalation = NULL, escalation_reason = NULL,
             resolution = NULL, blocked_reason = NULL, attempts = 0
           WHERE execution_id = ? AND status != 'completed'`,
        )
        .run(executionId);
      this.db
        .prepare(
          `UPDATE execution_inbox SET status = 'resolved', resolved_at = ?
           WHERE execution_id = ? AND status = 'open'`,
        )
        .run(at, executionId);
      this.db.prepare("UPDATE executions SET finished_at = NULL WHERE id = ?").run(executionId);
      this.recordSindriEvent(executionId, "execution_restarted", {
        actor: input.actor,
        reason: input.reason,
        from: row.status,
      });
      this.setStatusIn(executionId, "running", notices);
    })();
    for (const n of notices) this.notify(n);
    return this.get(executionId) as Execution;
  }

  /**
   * Passes a human's decision to Mimir and records it locally. The caller is the human's agent
   * (UI/CLI); the loop itself never calls this.
   */
  async decideApproval(
    executionId: string,
    mimirApprovalId: string,
    decision: ApprovalDecision,
    reason?: string,
  ): Promise<void> {
    const approval = this.db
      .prepare("SELECT * FROM execution_approvals WHERE execution_id = ? AND mimir_approval_id = ?")
      .get(executionId, mimirApprovalId) as ApprovalRow | undefined;
    if (!approval)
      throw new Error(`approval ${mimirApprovalId} is not in execution ${executionId}`);
    await this.mimir.decideApproval(mimirApprovalId, decision, reason);
    this.db
      .prepare(
        "UPDATE execution_approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(decision, this.now().toISOString(), approval.id);
    if (decision === "approved" && this.pendingApprovals(executionId) === 0) {
      const status = this.row(executionId).status;
      if (status === "awaiting_human" && !this.hasEscalation(executionId, "ask")) {
        this.setStatus(executionId, "running");
      }
    }
  }

  /**
   * A human's answer to an escalated task (any escalation; `ask` ones are also in the inbox):
   * - `retry`: clears the escalation and asks Mimir for one more attempt, then continues;
   * - `skip`: marks the task (and tasks waiting on it) skipped, then continues; when nothing else
   *   is left, cancels the Mimir mission, which can no longer complete, and finishes;
   * - `replan`: turns the escalation into `replan`, emitting `replan_requested`;
   * - `abort`: cancels the Mimir mission and ends the execution `cancelled`.
   * Every decision is recorded as a Sindri `escalation_resolved` event.
   *
   * Once Mimir has failed the mission no task can run again: `retry` is refused
   * (`invalid_state`), `skip` finishes with what is verified, `replan` and `abort` work as usual.
   */
  async resolveEscalation(
    executionId: string,
    planTaskId: string,
    input: ResolveEscalationInput,
  ): Promise<RunResult> {
    const row = this.row(executionId);
    const task = this.db
      .prepare("SELECT * FROM execution_tasks WHERE execution_id = ? AND plan_task_id = ?")
      .get(executionId, planTaskId) as TaskRow | undefined;
    if (!task) throw new Error(`task ${planTaskId} is not in execution ${executionId}`);
    if (!task.escalation) throw new Error(`task ${planTaskId} is not escalated`);
    if (FINAL.includes(row.status)) throw new Error(`execution ${executionId} is ${row.status}`);
    const plan = JSON.parse(row.plan_json) as Plan;
    const { decision, actor, reason } = input;
    const at = this.now().toISOString();

    // Mimir fails the mission right after the task that exhausted its attempts, usually once the
    // loop has stopped reading on the escalation. A retry therefore looks at the unread events
    // first (without handling them: the next run does) instead of asking for a doomed attempt.
    const unread =
      decision === "retry" && !this.missionEnded(executionId)
        ? (
            await this.mimir.catchUp(
              row.mimir_mission_id,
              input.signal ? { signal: input.signal } : {},
            )
          ).events
        : [];
    const ended = this.missionEnded(executionId) || unread.some((e) => e.type === "mission.failed");
    if (decision === "retry" && ended)
      throw new SindriError(
        "invalid_state",
        "the Mimir mission has ended, so this task cannot be retried; skip it, request a replan or abort, then run the plan again",
      );
    // A task parked on its budget is not retried in Mimir: Mimir itself returns it to `ready` once
    // the operator has raised the budget there. Retry continues the run after that has happened.
    const budgetBlock = task.status === "blocked" ? budgetBlockOf(task.blocked_reason) : undefined;
    if (decision === "retry" && budgetBlock) {
      const released = unread.some((e) => {
        const to = (e.payload as { to?: unknown }).to;
        return e.taskId === task.mimir_task_id && typeof to === "string" && to !== "blocked";
      });
      if (!released)
        throw new SindriError(
          "invalid_state",
          budgetBlock === "budget_uncertain"
            ? `Mimir still holds ${planTaskId} because its usage is unknown (${task.blocked_reason}). ${UNKNOWN_USAGE_RECOVERY}`
            : `Mimir still holds ${planTaskId} on its budget (${task.blocked_reason}). Raise the crew budget in Mimir first; once Mimir returns the task to ready, retry continues the run. Or skip, replan or abort.`,
        );
    } else if (decision === "retry") {
      await this.mimir.retry(task.mimir_task_id, {
        attempt: task.attempts + 1,
        reason: `human retry by ${actor}: ${reason}`,
      });
    }
    if (decision === "abort" && !ended) {
      await this.cancelMission(row.mimir_mission_id, `aborted by ${actor}: ${reason}`);
    }

    const notices: DeliveryNotice[] = [];
    this.db.transaction(() => {
      this.recordSindriEvent(executionId, "escalation_resolved", {
        planTaskId,
        decision,
        actor,
        reason,
        previous: { escalation: task.escalation, reason: task.escalation_reason },
      });
      this.db
        .prepare(
          `UPDATE execution_inbox SET status = 'resolved', resolved_at = ?
           WHERE execution_id = ? AND plan_task_id = ? AND status = 'open'`,
        )
        .run(at, executionId, planTaskId);
      switch (decision) {
        case "retry":
          // The human's attempt number is spent: a later automatic retry (here or by the gate
          // runner) must not reuse its `sindri:retry:<task>:<attempt>` key. A budget release
          // asks Mimir for no attempt, so it spends none.
          this.db
            .prepare(
              `UPDATE execution_tasks SET escalation = NULL, escalation_reason = NULL,
                 blocked_reason = NULL, attempts = ? WHERE id = ?`,
            )
            .run(budgetBlock ? task.attempts : task.attempts + 1, task.id);
          this.setStatusIn(executionId, "running", notices);
          break;
        case "skip": {
          this.db
            .prepare(
              `UPDATE execution_tasks SET escalation = NULL, escalation_reason = NULL,
                 resolution = 'skipped' WHERE id = ?`,
            )
            .run(task.id);
          const skipped = new Set([planTaskId]);
          let grew = true;
          while (grew) {
            grew = false;
            for (const pt of plan.tasks) {
              if (skipped.has(pt.id) || !pt.dependsOn.some((d) => skipped.has(d))) continue;
              skipped.add(pt.id);
              grew = true;
              this.db
                .prepare(
                  `UPDATE execution_tasks SET resolution = 'skipped_dependency'
                   WHERE execution_id = ? AND plan_task_id = ? AND status <> 'completed'`,
                )
                .run(executionId, pt.id);
            }
          }
          this.setStatusIn(executionId, "running", notices);
          break;
        }
        case "replan":
          this.db
            .prepare(
              "UPDATE execution_tasks SET escalation = 'replan', escalation_reason = ? WHERE id = ?",
            )
            .run(`replan requested by ${actor}: ${reason}`, task.id);
          notices.push({ type: "replan_requested", executionId, planTaskId, reason });
          this.setStatusIn(executionId, "replan_requested", notices);
          break;
        case "abort":
          this.finish(executionId, "cancelled", notices);
          break;
      }
    })();
    for (const n of notices) this.notify(n);
    if (decision === "abort" || decision === "replan") {
      return { status: this.row(executionId).status, interrupted: false };
    }
    return this.resume(executionId, input.signal ? { signal: input.signal } : {});
  }

  /**
   * Stops a run for good: cancels the Mimir mission (a mission that already ended counts as
   * stopped) and ends the execution `cancelled`, recording who asked and why as a Sindri
   * `execution_cancelled` event. Open inbox items and pending approvals are closed with it. A
   * finished execution is returned unchanged.
   */
  async cancelExecution(
    executionId: string,
    { actor, reason }: { actor: string; reason: string },
  ): Promise<Execution> {
    const row = this.row(executionId);
    if (FINAL.includes(row.status)) return toExecution(row);
    if (!this.missionEnded(executionId))
      await this.cancelMission(row.mimir_mission_id, `cancelled by ${actor}: ${reason}`);
    const notices: DeliveryNotice[] = [];
    this.db.transaction(() => {
      // The run may have ended while Mimir was being asked.
      if (FINAL.includes(this.row(executionId).status)) return;
      this.recordSindriEvent(executionId, "execution_cancelled", {
        actor,
        reason,
        previousStatus: row.status,
      });
      this.finish(executionId, "cancelled", notices);
    })();
    for (const n of notices) this.notify(n);
    return this.get(executionId) as Execution;
  }

  /** Open and resolved inbox items that are not Mimir approvals (see `approvals`). */
  inbox(executionId: string): InboxItem[] {
    return (
      this.db
        .prepare("SELECT * FROM execution_inbox WHERE execution_id = ? ORDER BY rowid")
        .all(executionId) as {
        id: string;
        execution_id: string;
        kind: InboxItem["kind"];
        plan_task_id: string | null;
        detail_json: string;
        status: InboxItem["status"];
        created_at: string;
        resolved_at: string | null;
      }[]
    ).map((r) => ({
      id: r.id,
      executionId: r.execution_id,
      kind: r.kind,
      planTaskId: r.plan_task_id,
      detail: JSON.parse(r.detail_json) as unknown,
      status: r.status,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
    }));
  }

  /**
   * Hides a finished run from lists (or lists it again with `null`). Nothing else changes: its
   * tasks, events and delivery stay, so a restore brings it back as it was.
   */
  setRemoved(executionId: string, removed: { at: string; reason: string } | null): Execution {
    this.row(executionId);
    this.db
      .prepare("UPDATE executions SET removed_at = ?, removed_reason = ? WHERE id = ?")
      .run(removed?.at ?? null, removed?.reason ?? null, executionId);
    return this.get(executionId) as Execution;
  }

  get(executionId: string): Execution | undefined {
    const row = this.db.prepare("SELECT * FROM executions WHERE id = ?").get(executionId) as
      ExecutionRow | undefined;
    return row ? toExecution(row) : undefined;
  }

  tasks(executionId: string): ExecutionTask[] {
    return (
      this.db
        .prepare("SELECT * FROM execution_tasks WHERE execution_id = ? ORDER BY rowid")
        .all(executionId) as TaskRow[]
    ).map(toTask);
  }

  approvals(executionId: string): ExecutionApproval[] {
    return (
      this.db
        .prepare("SELECT * FROM execution_approvals WHERE execution_id = ? ORDER BY rowid")
        .all(executionId) as ApprovalRow[]
    ).map((r) => ({
      id: r.id,
      executionId: r.execution_id,
      mimirApprovalId: r.mimir_approval_id,
      planTaskId: r.plan_task_id,
      action: r.action,
      reason: r.reason,
      disposition: r.disposition,
      status: r.status,
      requestedAt: r.requested_at,
      decidedAt: r.decided_at,
    }));
  }

  artifacts(executionId: string): ArtifactRef[] {
    return (
      this.db
        .prepare("SELECT * FROM artifacts_refs WHERE execution_id = ? ORDER BY rowid")
        .all(executionId) as {
        id: string;
        execution_id: string;
        mimir_artifact_id: string;
        plan_task_id: string | null;
        kind: string;
        sha256: string;
        uri: string;
      }[]
    ).map((r) => ({
      id: r.id,
      executionId: r.execution_id,
      mimirArtifactId: r.mimir_artifact_id,
      planTaskId: r.plan_task_id,
      kind: r.kind,
      sha256: r.sha256,
      uri: r.uri,
    }));
  }

  events(executionId: string): ExecutionEventRow[] {
    return (
      this.db
        .prepare("SELECT * FROM execution_events WHERE execution_id = ? ORDER BY rowid")
        .all(executionId) as {
        id: string;
        mimir_event_id: string | null;
        source: "mimir" | "sindri";
        type: string;
        payload_json: string;
        occurred_at: string;
      }[]
    ).map((r) => ({
      id: r.id,
      mimirEventId: r.mimir_event_id,
      source: r.source,
      type: r.type,
      payload: JSON.parse(r.payload_json) as unknown,
      occurredAt: r.occurred_at,
    }));
  }

  // -------------------------------------------------------------------------------------------

  private async consume(executionId: string, signal?: AbortSignal): Promise<RunResult> {
    const row = this.row(executionId);
    const plan = JSON.parse(row.plan_json) as Plan;
    const missionId = row.mimir_mission_id;
    // Catch up on everything Mimir recorded since the stored cursor (for example a decision a
    // human made in Mimir while this execution was awaiting_human) before deciding whether the
    // execution is settled.
    const backlog = await this.mimir.catchUp(missionId, signal ? { signal } : {});
    for (const event of backlog.events) await this.handle(executionId, plan, event, undefined);
    if (backlog.cursor) this.mimir.saveCursor(missionId, backlog.cursor);
    const settled = await this.settle(executionId, plan);
    if (settled) return { status: settled, interrupted: false };
    if (signal?.aborted) return { status: this.row(executionId).status, interrupted: true };

    // An inner controller lets the loop end the stream once the execution settles.
    const inner = new AbortController();
    const abort = () => inner.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const stream = this.mimir.follow(missionId, { signal: inner.signal });
      for await (const event of stream) {
        await this.handle(executionId, plan, event, stream.cursor);
        const done = await this.settle(executionId, plan);
        if (done) return { status: done, interrupted: false };
        if (signal?.aborted) break;
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      inner.abort();
    }
    return { status: this.row(executionId).status, interrupted: true };
  }

  private async handle(
    executionId: string,
    plan: Plan,
    event: MimirEvent,
    cursor: string | undefined,
  ): Promise<void> {
    const row = this.row(executionId);
    const missionId = row.mimir_mission_id;
    const seen = this.db
      .prepare("SELECT 1 FROM execution_events WHERE execution_id = ? AND mimir_event_id = ?")
      .get(executionId, event.id);
    if (seen) {
      if (cursor) this.mimir.saveCursor(missionId, cursor);
      return;
    }
    const task = event.taskId ? this.taskByMimirId(executionId, event.taskId) : undefined;
    const planTask = task ? plan.tasks.find((t) => t.id === task.plan_task_id) : undefined;

    // 1. Side effects on Mimir first. Each is idempotent (deterministic keys), so a crash before
    //    the commit below replays them harmlessly.
    if (event.type === "mission.decision_log_requested") {
      const entries = this.snapshotDecisions(plan, row.run_number, event.occurredAt);
      await this.mimir.pinDecisionLog(missionId, entries);
    }
    const decision = await this.decide(event, task, planTask);

    // 2. Commit the event, the derived state and the cursor together.
    const notices: DeliveryNotice[] = [
      { type: "event", executionId, eventType: event.type, mimirEventId: event.id },
    ];
    const saved = this.db.transaction(() => {
      const inserted = this.db
        .prepare(
          `INSERT INTO execution_events (id, execution_id, mimir_event_id, type, payload_json, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(execution_id, mimir_event_id) DO NOTHING`,
        )
        .run(
          `exv_${randomUUID()}`,
          executionId,
          event.id,
          event.type,
          JSON.stringify(event.payload),
          event.occurredAt,
        );
      if (event.type === "mission.decision_log_requested") {
        this.db
          .prepare(
            "DELETE FROM execution_decision_snapshots WHERE project_id = ? AND plan_id = ? AND plan_version = ? AND run_number = ?",
          )
          .run(plan.projectId, plan.id, plan.version, row.run_number);
      }
      if (!inserted.changes) return false;
      this.apply(executionId, event, task, planTask, decision, notices);
      if (task && cursor) {
        this.db
          .prepare("UPDATE execution_tasks SET last_event_cursor = ? WHERE id = ?")
          .run(cursor, task.id);
      }
      if (cursor) this.mimir.saveCursor(missionId, cursor);
      return true;
    })();
    if (!saved) return;
    for (const n of notices) this.notify(n);
  }

  private async decide(
    event: MimirEvent,
    task: TaskRow | undefined,
    planTask: PlanTask | undefined,
  ): Promise<Decision> {
    if (
      event.type === "task.failed" &&
      task &&
      planTask &&
      this.verificationFailures &&
      isVerificationFailure(event.payload.reason)
    ) {
      // Single owner per failure class: GateRunner spends the shared attempt and retries.
      const outcome = await this.verificationFailures.enforce(task.execution_id, planTask.id);
      if (outcome.action === "retried" || outcome.action === "repair_task_created") return {};
      return {
        escalate: {
          escalation: planTask.escalation,
          reason: `verification failed; gate repair ${outcome.action}${outcome.error ? `: ${outcome.error}` : ""}`,
        },
      };
    }
    if (event.type === "task.failed" && task && planTask) {
      const attempts = task.attempts + 1;
      if (attempts <= planTask.maxRetries) {
        try {
          await this.mimir.retry(task.mimir_task_id, {
            attempt: attempts,
            reason: `sindri retry ${attempts} of ${planTask.maxRetries}: ${event.payload.reason}`,
          });
          return { retry: { attempts } };
        } catch (err) {
          if (!isMimirError(err)) throw err;
          return {
            retry: { attempts },
            escalate: {
              escalation: planTask.escalation,
              reason: `retry refused by Mimir (${err.code}): ${err.message}`,
            },
          };
        }
      }
      return {
        retry: { attempts },
        escalate: {
          escalation: planTask.escalation,
          reason: `failed after ${attempts} attempt(s): ${event.payload.reason}`,
        },
      };
    }
    if (event.type === "approval.requested") {
      const denied = this.policy.deny?.includes(event.payload.action) ?? false;
      if (denied) {
        await this.mimir.decideApproval(
          event.payload.approvalId,
          "rejected",
          `action ${event.payload.action} is denied by Sindri's permission policy`,
        );
        return { approval: { disposition: "auto_rejected" } };
      }
      return { approval: { disposition: "inbox" } };
    }
    if (event.type === "approval.decided" && event.payload.decision === "rejected" && planTask) {
      return {
        escalate: { escalation: planTask.escalation, reason: "approval rejected" },
      };
    }
    return {};
  }

  private apply(
    executionId: string,
    event: MimirEvent,
    task: TaskRow | undefined,
    planTask: PlanTask | undefined,
    decision: Decision,
    notices: DeliveryNotice[],
  ): void {
    const at = this.now().toISOString();
    // Remember the task's current session (envelope ref; never terminal text) for deep links.
    if (task && event.sessionId)
      this.db
        .prepare("UPDATE execution_tasks SET session_id = ? WHERE id = ?")
        .run(event.sessionId, task.id);
    if (task && event.type.startsWith("task.") && event.type !== "task.created") {
      const to = (event.payload as { to?: string }).to;
      if (to)
        this.db.prepare("UPDATE execution_tasks SET status = ? WHERE id = ?").run(to, task.id);
      if (to && to !== "blocked" && budgetBlockOf(task.blocked_reason))
        this.budgetReleased(executionId, task, notices);
      if (to && to !== "blocked" && task.blocked_reason?.startsWith(AGENT_UNAVAILABLE))
        this.db
          .prepare("UPDATE execution_tasks SET blocked_reason = NULL WHERE id = ?")
          .run(task.id);
    }
    if (task && decision.retry) {
      this.db
        .prepare("UPDATE execution_tasks SET attempts = ? WHERE id = ?")
        .run(decision.retry.attempts, task.id);
    }
    if (task && planTask && decision.escalate) {
      const { escalation, reason } = decision.escalate;
      this.db
        .prepare("UPDATE execution_tasks SET escalation = ?, escalation_reason = ? WHERE id = ?")
        .run(escalation, reason, task.id);
      notices.push({ type: "escalated", executionId, planTaskId: planTask.id, escalation, reason });
      if (escalation === "replan") {
        notices.push({ type: "replan_requested", executionId, planTaskId: planTask.id, reason });
      }
      if (escalation === "ask") {
        this.openInbox(executionId, "escalation", planTask.id, { reason }, notices);
      }
    }
    switch (event.type) {
      case "approval.requested": {
        const disposition = decision.approval?.disposition ?? "inbox";
        this.db
          .prepare(
            `INSERT INTO execution_approvals (id, execution_id, mimir_approval_id, plan_task_id,
               action, reason, disposition, status, requested_at, decided_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(mimir_approval_id) DO NOTHING`,
          )
          .run(
            `exa_${randomUUID()}`,
            executionId,
            event.payload.approvalId,
            planTask?.id ?? null,
            event.payload.action,
            event.payload.reason ?? null,
            disposition,
            disposition === "auto_rejected" ? "rejected" : "pending",
            event.occurredAt,
            disposition === "auto_rejected" ? at : null,
          );
        if (disposition === "inbox") {
          this.setStatusIn(executionId, "awaiting_human", notices);
          notices.push({
            type: "awaiting_human",
            executionId,
            approvalId: event.payload.approvalId,
            action: event.payload.action,
            planTaskId: planTask?.id ?? null,
          });
        }
        break;
      }
      case "approval.decided": {
        this.db
          .prepare(
            `UPDATE execution_approvals SET status = ?, decided_at = COALESCE(decided_at, ?)
             WHERE mimir_approval_id = ?`,
          )
          .run(event.payload.decision, at, event.payload.approvalId);
        break;
      }
      case "approval.expired": {
        this.db
          .prepare("UPDATE execution_approvals SET status = 'expired' WHERE mimir_approval_id = ?")
          .run(event.payload.approvalId);
        break;
      }
      case "artifact.recorded": {
        const owner = this.taskByMimirId(executionId, event.payload.taskId);
        this.db
          .prepare(
            `INSERT INTO artifacts_refs (id, execution_id, mimir_artifact_id, plan_task_id, kind, sha256, uri)
             VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(execution_id, mimir_artifact_id) DO NOTHING`,
          )
          .run(
            `arf_${randomUUID()}`,
            executionId,
            event.payload.artifactId,
            owner?.plan_task_id ?? null,
            event.payload.kind,
            event.payload.hash,
            event.payload.uri,
          );
        break;
      }
      case "mission.cancelled": {
        // A cancel Sindri itself sent after skipping/aborting arrives after the execution ended.
        if (FINAL.includes(this.row(executionId).status)) break;
        // Cancelled in Mimir: nobody can act on its approvals or inbox items any more.
        this.finish(executionId, "cancelled", notices);
        break;
      }
      // `mission.failed` is acted on in `settle`: Mimir emits it exactly when a task is escalated
      // to a human, whose skip/replan/abort must still work, so the stored event is the record.
      // Mimir parks a ready task whose crew budget is used up (`task.blocked`, reason
      // `budget_exceeded`) and reports the budget itself (`budget.exceeded`, crew-scoped, no task)
      // in either order. Each parked task becomes an `ask` escalation, whatever the plan's
      // escalation, since only a human can raise a budget; it carries the numbers once known.
      case "task.blocked": {
        // Mimir parks a task whose agent cannot work (usage limit, login) and runs it again at
        // the reset or on the crew's fallback agent: the run waits, nobody needs to decide.
        if (task && event.payload.reason === AGENT_UNAVAILABLE) {
          const until = (event.payload as { until?: string }).until;
          this.db
            .prepare("UPDATE execution_tasks SET blocked_reason = ? WHERE id = ?")
            .run(until ? `${AGENT_UNAVAILABLE}: until ${until}` : AGENT_UNAVAILABLE, task.id);
          break;
        }
        const block = budgetBlockOf(event.payload.reason);
        if (!task || !block) break;
        const crewId = event.crewId ?? null;
        const use =
          crewId && block === "budget_exceeded"
            ? this.crewBudgetUse(executionId, crewId)
            : undefined;
        this.escalateBudget(executionId, task.id, block, crewId, use, notices);
        break;
      }
      case "budget.exceeded": {
        const { unit, used, limit, budgetId } = event.payload;
        const use: BudgetUse = { budgetId, unit, used, limit, mimirEventId: event.id };
        if (task) {
          this.db
            .prepare("UPDATE execution_tasks SET status = 'blocked' WHERE id = ?")
            .run(task.id);
          this.escalateBudget(executionId, task.id, "budget_exceeded", null, use, notices);
          break;
        }
        const crewId = event.crewId ?? this.crewOfBudget(executionId, budgetId);
        if (crewId) {
          // Tasks already parked on this crew's budget learn the numbers; tasks parked later look
          // them up. A crew whose tasks are all done has nothing for a human to decide.
          for (const { id, block } of this.budgetEscalations(executionId, crewId))
            this.escalateBudget(executionId, id, block, crewId, use, notices);
          break;
        }
        // A budget Sindri cannot attribute to a crew (for example a mission budget).
        this.openInbox(
          executionId,
          "budget_exceeded",
          null,
          { budgetId, unit, used, limit, mimirEventId: event.id },
          notices,
        );
        break;
      }
      default:
        break;
    }
    if (
      this.row(executionId).status === "awaiting_human" &&
      this.pendingApprovals(executionId) === 0 &&
      !this.hasEscalation(executionId, "ask") &&
      event.type === "approval.decided"
    ) {
      this.setStatusIn(executionId, "running", notices);
    }
  }

  /**
   * Escalates a task parked on its budget (`ask`) with an open `budget_exceeded` inbox item, or
   * updates both once the budget's numbers arrive. Call inside a transaction.
   */
  private escalateBudget(
    executionId: string,
    taskRowId: string,
    block: BudgetBlock,
    crewId: string | null,
    use: BudgetUse | undefined,
    notices: DeliveryNotice[],
  ): void {
    const task = this.db.prepare("SELECT * FROM execution_tasks WHERE id = ?").get(taskRowId) as
      TaskRow | undefined;
    if (!task) return;
    const { blockedReason, escalationReason } = budgetReasons(block, use);
    this.db
      .prepare(
        `UPDATE execution_tasks SET blocked_reason = ?, escalation = 'ask', escalation_reason = ?
         WHERE id = ?`,
      )
      .run(blockedReason, escalationReason, task.id);
    if (task.escalation !== "ask" || task.escalation_reason !== escalationReason)
      notices.push({
        type: "escalated",
        executionId,
        planTaskId: task.plan_task_id,
        escalation: "ask",
        reason: escalationReason,
      });
    const open = this.db
      .prepare(
        `SELECT id, detail_json FROM execution_inbox WHERE execution_id = ? AND plan_task_id = ?
         AND kind = 'budget_exceeded' AND status = 'open' ORDER BY rowid LIMIT 1`,
      )
      .get(executionId, task.plan_task_id) as { id: string; detail_json: string } | undefined;
    const before = open ? (JSON.parse(open.detail_json) as { crewId?: string | null }) : {};
    const detail = {
      reason: block,
      crewId: crewId ?? before.crewId ?? null,
      ...(block === "budget_exceeded" ? (use ?? {}) : {}),
      escalationReason,
    };
    if (open)
      this.db
        .prepare("UPDATE execution_inbox SET detail_json = ? WHERE id = ?")
        .run(JSON.stringify(detail), open.id);
    else this.openInbox(executionId, "budget_exceeded", task.plan_task_id, detail, notices);
  }

  /**
   * Mimir released a task parked on its budget (the operator raised the budget in Mimir): its
   * budget escalation is answered, as if a human had retried it. Call inside a transaction.
   */
  private budgetReleased(executionId: string, task: TaskRow, notices: DeliveryNotice[]): void {
    this.db.prepare("UPDATE execution_tasks SET blocked_reason = NULL WHERE id = ?").run(task.id);
    if (task.escalation !== "ask" || !budgetBlockOf(task.escalation_reason)) return;
    this.recordSindriEvent(executionId, "escalation_resolved", {
      planTaskId: task.plan_task_id,
      decision: "retry",
      actor: "mimir",
      reason: "Mimir released the task: its budget has room again",
      previous: { escalation: task.escalation, reason: task.escalation_reason },
    });
    this.db
      .prepare(
        "UPDATE execution_tasks SET escalation = NULL, escalation_reason = NULL WHERE id = ?",
      )
      .run(task.id);
    this.db
      .prepare(
        `UPDATE execution_inbox SET status = 'resolved', resolved_at = ?
         WHERE execution_id = ? AND plan_task_id = ? AND kind = 'budget_exceeded' AND status = 'open'`,
      )
      .run(this.now().toISOString(), executionId, task.plan_task_id);
    if (
      this.row(executionId).status === "awaiting_human" &&
      this.pendingApprovals(executionId) === 0 &&
      this.openInboxItems(executionId) === 0 &&
      !this.hasEscalation(executionId, "ask")
    )
      this.setStatusIn(executionId, "running", notices);
  }

  /** The Mimir crew a crew budget belongs to, from the stored `crew.created` events. */
  private crewOfBudget(executionId: string, budgetId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT json_extract(payload_json, '$.crew.id') AS crew FROM execution_events
         WHERE execution_id = ? AND type = 'crew.created'
         AND json_extract(payload_json, '$.budget.id') = ?`,
      )
      .get(executionId, budgetId) as { crew: string | null } | undefined;
    return row?.crew ?? undefined;
  }

  /**
   * The latest `budget.exceeded` for the crew's budget at its current version (raised by
   * `budget.updated`), if any: one measured against an older limit is stale.
   */
  private crewBudgetUse(executionId: string, crewId: string): BudgetUse | undefined {
    const crew = this.db
      .prepare(
        `SELECT json_extract(payload_json, '$.budget.id') AS id,
           json_extract(payload_json, '$.budget.version') AS version FROM execution_events
         WHERE execution_id = ? AND type = 'crew.created' AND json_extract(payload_json, '$.crew.id') = ?`,
      )
      .get(executionId, crewId) as { id: string | null; version: number | null } | undefined;
    if (!crew?.id) return undefined;
    const updated = this.db
      .prepare(
        `SELECT json_extract(payload_json, '$.budget.version') AS version FROM execution_events
         WHERE execution_id = ? AND type = 'budget.updated' AND json_extract(payload_json, '$.budget.id') = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(executionId, crew.id) as { version: number | null } | undefined;
    const version = updated?.version ?? crew.version ?? 0;
    const row = this.db
      .prepare(
        `SELECT mimir_event_id, payload_json FROM execution_events
         WHERE execution_id = ? AND type = 'budget.exceeded' AND json_extract(payload_json, '$.budgetId') = ?
         AND COALESCE(json_extract(payload_json, '$.budgetVersion'), 0) = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(executionId, crew.id, version) as
      { mimir_event_id: string; payload_json: string } | undefined;
    if (!row) return undefined;
    const p = JSON.parse(row.payload_json) as Omit<BudgetUse, "mimirEventId">;
    return {
      budgetId: p.budgetId,
      unit: p.unit,
      used: p.used,
      limit: p.limit,
      mimirEventId: row.mimir_event_id,
    };
  }

  /** Execution task ids with an open budget escalation on the crew's budget. */
  private budgetEscalations(
    executionId: string,
    crewId: string,
  ): { id: string; block: BudgetBlock }[] {
    const rows = this.db
      .prepare(
        `SELECT t.id, t.blocked_reason FROM execution_inbox i
         JOIN execution_tasks t ON t.execution_id = i.execution_id AND t.plan_task_id = i.plan_task_id
         WHERE i.execution_id = ? AND i.kind = 'budget_exceeded' AND i.status = 'open'
         AND json_extract(i.detail_json, '$.crewId') = ? AND t.escalation = 'ask'`,
      )
      .all(executionId, crewId) as { id: string; blocked_reason: string | null }[];
    return rows.flatMap((r) => {
      const block = budgetBlockOf(r.blocked_reason);
      return block ? [{ id: r.id, block }] : [];
    });
  }

  private openInbox(
    executionId: string,
    kind: InboxItem["kind"],
    planTaskId: string | null,
    detail: unknown,
    notices: DeliveryNotice[],
  ): void {
    const inboxId = `exi_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO execution_inbox (id, execution_id, kind, plan_task_id, detail_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(
        inboxId,
        executionId,
        kind,
        planTaskId,
        JSON.stringify(detail),
        this.now().toISOString(),
      );
    this.setStatusIn(executionId, "awaiting_human", notices);
    notices.push({ type: "inbox_item", executionId, inboxId, kind, planTaskId });
  }

  private recordSindriEvent(executionId: string, type: string, payload: unknown): void {
    this.db
      .prepare(
        `INSERT INTO execution_events (id, execution_id, mimir_event_id, source, type, payload_json, occurred_at)
         VALUES (?, ?, NULL, 'sindri', ?, ?, ?)`,
      )
      .run(
        `exv_${randomUUID()}`,
        executionId,
        type,
        JSON.stringify(payload),
        this.now().toISOString(),
      );
  }

  private openInboxItems(executionId: string): number {
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM execution_inbox WHERE execution_id = ? AND status = 'open'",
        )
        .get(executionId) as { n: number }
    ).n;
  }

  /**
   * The execution's settled status, or null while work can still progress. On
   * `mission.completed` it first collects the artifacts (see `collectArtifacts`).
   */
  private async settle(executionId: string, plan: Plan): Promise<ExecutionStatus | null> {
    const row = this.row(executionId);
    if (FINAL.includes(row.status)) return row.status;
    const completed = this.db
      .prepare(
        "SELECT 1 FROM execution_events WHERE execution_id = ? AND type = 'mission.completed'",
      )
      .get(executionId);
    if (completed) {
      await this.collectArtifacts(executionId);
      this.end(executionId, "verified_pending_review");
      return "verified_pending_review";
    }
    const tasks = this.tasks(executionId);
    if (this.missionEnded(executionId)) {
      // Mimir gave up on the mission: no task will run again. While a human still has an
      // escalation to answer (or a replan is pending) the execution waits for them.
      if (row.status === "replan_requested") return row.status;
      if (tasks.some((t) => t.escalation)) {
        const waiting = this.waitingStatus(executionId, tasks);
        this.setStatus(executionId, waiting);
        return waiting;
      }
      // Everything unfinished was skipped by a human: deliver the verified part, if there is
      // one. With nothing completed there is nothing to review or export, so the run failed.
      const skipped =
        tasks.some((t) => t.resolution) &&
        tasks.some((t) => t.status === "completed") &&
        tasks.every((t) => t.status === "completed" || t.resolution);
      if (skipped) await this.collectArtifacts(executionId);
      const status: ExecutionStatus = skipped ? "verified_pending_review" : "failed";
      this.end(executionId, status);
      return status;
    }
    const byPlanId = new Map(tasks.map((t) => [t.planTaskId, t]));
    const pendingApprovalTasks = new Set(
      this.approvals(executionId)
        .filter((a) => a.status === "pending" && a.planTaskId)
        .map((a) => a.planTaskId as string),
    );
    const stuck = new Map<string, boolean>();
    const isStuck = (id: string): boolean => {
      const cached = stuck.get(id);
      if (cached !== undefined) return cached;
      stuck.set(id, false);
      const t = byPlanId.get(id);
      const pt = plan.tasks.find((p) => p.id === id);
      let result = false;
      if (!t) result = true;
      else if (t.resolution || t.escalation || t.status === "cancelled") result = true;
      else if (t.status === "blocked" && pendingApprovalTasks.has(id)) result = true;
      else if (t.status === "pending" && pt) {
        result = pt.dependsOn.some((d) => isStuck(d) || byPlanId.get(d)?.status === "cancelled");
      }
      stuck.set(id, result);
      return result;
    };
    const open = tasks.filter((t) => t.status !== "completed" && !t.resolution);
    if (open.length === 0) {
      if (!tasks.some((t) => t.resolution)) return null; // all completed: wait for mission.completed
      // Everything left was skipped by a human: Mimir can never complete this mission.
      await this.cancelMission(
        row.mimir_mission_id,
        "remaining tasks skipped by a human in Sindri",
      );
      await this.collectArtifacts(executionId);
      this.end(executionId, "verified_pending_review");
      return "verified_pending_review";
    }
    if (!open.every((t) => isStuck(t.planTaskId))) return null;
    const status = this.waitingStatus(executionId, tasks);
    this.setStatus(executionId, status);
    return status;
  }

  /** Ends the execution in one transaction, then sends its notices. Every ending goes through here
   * so each one closes what nobody can act on any more. */
  private end(executionId: string, status: ExecutionStatus): void {
    const notices: DeliveryNotice[] = [];
    this.db.transaction(() => this.finish(executionId, status, notices))();
    for (const n of notices) this.notify(n);
  }

  /** The status of an execution in which nothing can progress without a human. */
  private waitingStatus(executionId: string, tasks: ExecutionTask[]): ExecutionStatus {
    const escalations = tasks.map((t) => t.escalation).filter(Boolean);
    if (escalations.includes("replan")) return "replan_requested";
    if (
      escalations.includes("ask") ||
      this.pendingApprovals(executionId) > 0 ||
      this.openInboxItems(executionId) > 0
    )
      return "awaiting_human";
    return "blocked";
  }

  /** True once Mimir has failed the mission: nothing runs again and a cancel is unnecessary. */
  private missionEnded(executionId: string): boolean {
    // The latest word counts: a restart (`mission.resumed`) brings a failed mission back.
    const last = this.db
      .prepare(
        `SELECT type FROM execution_events WHERE execution_id = ?
           AND type IN ('mission.failed', 'mission.resumed') ORDER BY rowid DESC LIMIT 1`,
      )
      .get(executionId) as { type: string } | undefined;
    return last?.type === "mission.failed";
  }

  /**
   * Ends the execution: closes open inbox items, expires pending approvals (nobody can act on
   * them any more) and sets the final status. Call inside a transaction.
   */
  private finish(executionId: string, status: ExecutionStatus, notices: DeliveryNotice[]): void {
    const at = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE execution_inbox SET status = 'resolved', resolved_at = ?
         WHERE execution_id = ? AND status = 'open'`,
      )
      .run(at, executionId);
    this.db
      .prepare(
        `UPDATE execution_approvals SET status = 'expired'
         WHERE execution_id = ? AND status = 'pending'`,
      )
      .run(executionId);
    this.db.prepare("UPDATE executions SET finished_at = ? WHERE id = ?").run(at, executionId);
    this.setStatusIn(executionId, status, notices);
  }

  /**
   * Re-reads every recorded artifact (test outputs, diffs, manifests) from Mimir and stores the
   * hash Mimir holds for it, so the refs match what S6's gates will read.
   */
  private async collectArtifacts(executionId: string): Promise<void> {
    for (const ref of this.artifacts(executionId)) {
      const artifact = await this.mimir.getArtifact(ref.mimirArtifactId);
      this.db
        .prepare("UPDATE artifacts_refs SET sha256 = ?, uri = ?, kind = ? WHERE id = ?")
        .run(artifact.hash, artifact.uri, artifact.kind, ref.id);
    }
  }

  /**
   * Cancels a mission, treating `invalid_transition` as done: Mimir only cancels draft, active
   * and paused missions, so that answer means the mission already completed, failed or was
   * cancelled.
   */
  private async cancelMission(missionId: string, reason: string): Promise<void> {
    try {
      await this.mimir.cancel(missionId, reason);
    } catch (err) {
      if (!isMimirError(err) || err.code !== "invalid_transition") throw err;
    }
  }

  private pendingApprovals(executionId: string): number {
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) AS n FROM execution_approvals WHERE execution_id = ? AND status = 'pending'",
        )
        .get(executionId) as { n: number }
    ).n;
  }

  private hasEscalation(executionId: string, escalation: Escalation): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM execution_tasks WHERE execution_id = ? AND escalation = ?")
        .get(executionId, escalation) !== undefined
    );
  }

  private taskByMimirId(executionId: string, mimirTaskId: string): TaskRow | undefined {
    return this.db
      .prepare("SELECT * FROM execution_tasks WHERE execution_id = ? AND mimir_task_id = ?")
      .get(executionId, mimirTaskId) as TaskRow | undefined;
  }

  private row(executionId: string): ExecutionRow {
    const row = this.db.prepare("SELECT * FROM executions WHERE id = ?").get(executionId) as
      ExecutionRow | undefined;
    if (!row) throw new Error(`unknown execution ${executionId}`);
    return row;
  }

  private setStatus(executionId: string, to: ExecutionStatus): void {
    const notices: DeliveryNotice[] = [];
    this.setStatusIn(executionId, to, notices);
    for (const n of notices) this.notify(n);
  }

  private setStatusIn(executionId: string, to: ExecutionStatus, notices: DeliveryNotice[]): void {
    const from = this.row(executionId).status;
    if (from === to) return;
    this.db.prepare("UPDATE executions SET status = ? WHERE id = ?").run(to, executionId);
    notices.push({ type: "status_changed", executionId, from, to });
  }

  private notify(n: DeliveryNotice): void {
    for (const l of this.listeners) l(n);
  }
}

function toExecution(r: ExecutionRow): Execution {
  return {
    id: r.id,
    planId: r.plan_id,
    planVersion: r.plan_version,
    mimirMissionId: r.mimir_mission_id,
    status: r.status,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    createdAt: r.created_at,
    runNumber: r.run_number,
    ...(r.removed_at ? { removedAt: r.removed_at } : {}),
    ...(r.removed_at && r.removed_reason ? { removedReason: r.removed_reason } : {}),
  };
}

function toTask(r: TaskRow): ExecutionTask {
  return {
    id: r.id,
    executionId: r.execution_id,
    planTaskId: r.plan_task_id,
    mimirTaskId: r.mimir_task_id,
    status: r.status,
    attempts: r.attempts,
    lastEventCursor: r.last_event_cursor,
    escalation: r.escalation,
    escalationReason: r.escalation_reason,
    resolution: r.resolution,
    blockedReason: r.blocked_reason,
    sessionId: r.session_id ?? null,
  };
}
