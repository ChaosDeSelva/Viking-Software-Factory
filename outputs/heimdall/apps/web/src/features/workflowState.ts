import { jobOwns } from "./jarlState.ts";
import { documentDecision } from "./workKinds.ts";
// Pure view logic for specifications, plans, deliveries and projects. Sindri and Mimir stay authoritative.
type R = Record<string, any>;

/** Only the highest version of each lineage; earlier versions stay reachable through the record itself. */
export function latestVersions<T extends R>(rows: T[]): T[] {
  const newest = new Map<string, number>();
  for (const r of rows) {
    const key = r.lineageId ?? r.id;
    newest.set(key, Math.max(newest.get(key) ?? -Infinity, r.version ?? 0));
  }
  return rows.filter(
    (r) => (r.version ?? 0) === newest.get(r.lineageId ?? r.id),
  );
}

/** Open questions of a specification, blocking ones first, otherwise in the drafter's order. */
export function orderedQuestions(spec: R | null | undefined): R[] {
  const questions: R[] = spec?.body?.openQuestions ?? [];
  return [
    ...questions.filter((q) => q.blocking),
    ...questions.filter((q) => !q.blocking),
  ];
}

/** Badge text for a record, or undefined for kinds that carry no status at all. */
export function statusBadge(kind: string, row: R): string | undefined {
  // Intakes carry only the tracker's status, which manual requests lack.
  return (
    row.status ?? row.type ?? (kind === "intakes" ? "received" : undefined)
  );
}

const needs: Record<string, [string[], string]> = {
  "spec.submit": [["draft"], "Only a draft can be submitted for review"],
  "plan.submit": [["draft"], "Only a draft can be submitted for review"],
  "spec.approve": [
    ["draft", "review"],
    "Only a draft or a spec in review can be approved",
  ],
  "plan.approve": [
    ["draft", "review"],
    "Only a draft or a plan in review can be approved",
  ],
  "plan.propose": [
    ["approved"],
    "Approve the specification before proposing a plan",
  ],
  "execution.create": [["approved"], "Approve the plan before starting it"],
  "execution.export": [
    ["verified_pending_review"],
    "A local export can be requested once the run is verified and awaiting review",
  ],
};

/** Why a Sindri-routed action cannot be sent right now; an empty string when it can. */
export function actionBlock(
  action: string,
  status: unknown,
  session: { operator?: boolean; pairedSindri?: boolean },
): string {
  if (!session.operator)
    return "Unlock operator controls under Connections first.";
  if (!session.pairedSindri) return "Pair with Sindri under Connections first.";
  const rule = needs[action];
  if (rule && !rule[0].includes(String(status)))
    return `${rule[1]} (status is ${status ?? "not reported"}).`;
  return "";
}

/** The spec.revise body holding only what the person changed, or null when nothing changed. */
export function specRevision(
  spec: R,
  edits: { title: string; problem: string; goals: string },
): R | null {
  const body: R = {};
  if (edits.problem !== spec.body.problem) body.problem = edits.problem;
  if (edits.goals !== (spec.body.goals ?? []).join("\n"))
    body.goals = edits.goals.split("\n").filter(Boolean);
  const revision: R = {
    ...(edits.title !== spec.title ? { title: edits.title } : {}),
    ...(Object.keys(body).length ? { body } : {}),
  };
  return Object.keys(revision).length ? revision : null;
}

/** Adds a freshly fetched first page to the events already loaded, newest first, without dropping older pages. */
export function mergeEventPages(fresh: R[], loaded: R[]): R[] {
  const bySequence = new Map<number, R>();
  for (const e of [...loaded, ...fresh]) bySequence.set(e.cacheSequence, e);
  return [...bySequence.values()].sort(
    (a, b) => b.cacheSequence - a.cacheSequence,
  );
}

/** A repository path compared as Mimir stores it: older Sindri rows keep a typed trailing slash. */
export const repoKey = (path: unknown): string =>
  typeof path === "string" && path ? path.replace(/\/+$/, "") || "/" : "";
/** Whether two repository paths name the same repository; never true for missing paths. */
export const sameRepo = (a: unknown, b: unknown): boolean =>
  !!repoKey(a) && repoKey(a) === repoKey(b);

/** Stable across the switch from a Sindri-only project to Mimir's record of the same repository. */
export const projectKey = (p: R): string => repoKey(p.repoPath) || p.id;

/** One row per repository: Mimir's record (under Sindri's name) once it exists, Sindri's otherwise. */
export function mergeProjects(mimir: R[], sindri: R[]): R[] {
  return [
    ...mimir.map((p) => ({
      ...p,
      name:
        sindri.find((sp) => sameRepo(sp.repoPath, p.repoPath))?.name ?? p.name,
    })),
    ...sindri.filter(
      (sp) => !mimir.some((mp) => sameRepo(mp.repoPath, sp.repoPath)),
    ),
  ];
}

/** Every ID one repository is known by, so archiving survives the ID change when a run starts. */
export function projectAliases(p: R, sindri: R[]): string[] {
  return [
    ...new Set([
      p.id,
      ...sindri
        .filter((sp) => sameRepo(sp.repoPath, p.repoPath))
        .map((sp) => sp.id),
    ]),
  ];
}

/**
 * The request text a specification is drafted from when it starts from a saved intake. Sindri
 * stores an empty body for a ticket without a description and refuses an empty request.
 */
export function intakeRequest(intake: R): string {
  return intake.body?.trim() ? intake.body : intake.title;
}

/** A delivery row is an execution; its plan or specification names what was delivered. */
export function deliveryTitle(
  row: R,
  executions: R[],
  specs: R[],
): string | undefined {
  const plan = executions.find(
    (e) => e.execution?.id === (row.executionId ?? row.id),
  )?.plan;
  return (
    specs.find((spec) => spec.id === plan?.specId)?.title ??
    plan?.title ??
    // A research question or a pull request's title, from the snapshot's summary.
    (row.work?.title || undefined)
  );
}

export const recordLabel = (r: R) =>
  r.title ??
  r.objective ??
  r.name ??
  r.template ??
  r.action ??
  (r.agentKind
    ? `${r.agentKind}${r.model ? ` (${r.model})` : ""} · ${r.role}`
    : null) ??
  r.type ??
  r.id;

export const runTitle = (e: R, specs: R[]): string =>
  specs.find((spec) => spec.id === e.plan?.specId)?.title ??
  e.plan?.title ??
  "Run " + e.execution.id;

/** The specification behind the run that created a Mimir mission, when Sindri started it. */
export const missionSpecTitle = (
  mission: R,
  executions: R[],
  specs: R[],
): string | undefined =>
  specs.find(
    (spec) =>
      spec.id ===
      executions.find((e) => e.execution.mimirMissionId === mission.id)?.plan
        ?.specId,
  )?.title;

/** What In progress tells the operator to do now, and the record or page that does it. */
export interface NextStep {
  text: string;
  open?: { kind: "intakes" | "specs" | "plans"; row: R; label: string };
  page?: "pipeline" | "quality-approvals";
}

/**
 * The one next step for a project's work, furthest along first: a run that needs a person, a
 * plan to approve or start, a spec to approve or plan, a request to draft, a run to watch.
 * `specs` and `plans` are latest versions; `executions` are Sindri's execution rows.
 */
export function nextStep({
  intakes,
  specs,
  plans,
  executions,
  deliveries = [],
  removed = [],
  jarlJobs = [],
}: {
  intakes: R[];
  specs: R[];
  plans: R[];
  executions: R[];
  /** Sindri's delivery rows: a plan with one has run, even when its run is not listed. */
  deliveries?: R[];
  /** Removed runs: their plan ran, and is not to be started again from here. */
  removed?: R[];
  /** Jarl's open jobs: it plans and starts their records itself, so only approval is offered. */
  jarlJobs?: R[];
}): NextStep | null {
  const jarlOf = (kind: "specId" | "planId", id: unknown) =>
    jarlJobs.find((j) => jobOwns(j, kind === "specId" ? "specs" : "plans", id));
  const runOf = (plan: R) =>
    executions.find((e) => e.execution?.planId === plan.id) ??
    deliveries.find((d) => d.planId === plan.id) ??
    removed.find((e) => e.planId === plan.id);
  const status = (e: R) => String(e.execution?.status ?? "");
  const NEEDS_YOU = [
    "awaiting_human",
    "verified_pending_review",
    "blocked",
    "replan_requested",
  ];
  // A delivered plan or research someone decided on (or replaced) needs nobody, though its run
  // stays verified_pending_review.
  const needsYou = (e: R) =>
    NEEDS_YOU.includes(status(e)) &&
    !documentDecision(deliveries, String(e.execution?.id ?? ""));
  if (executions.some(needsYou))
    return {
      text: "A run needs you. Review it in Quality & approvals.",
      page: "quality-approvals",
    };
  const plan = plans.find((p) => ["draft", "review"].includes(p.status));
  const planJob = plan && jarlOf("planId", plan.id);
  if (plan && planJob)
    return {
      text: `Jarl's job ${planJob.id} waits for plan v${plan.version ?? 1}. Open it and choose Approve for Jarl; Jarl starts it.`,
      open: { kind: "plans", row: plan, label: "Open plan" },
    };
  if (plan)
    return {
      text: `Plan v${plan.version ?? 1} is ready. Open it and choose Approve and start.`,
      open: { kind: "plans", row: plan, label: "Open plan" },
    };
  const unstarted = plans.find(
    (p) => p.status === "approved" && !runOf(p) && !jarlOf("planId", p.id),
  );
  if (unstarted)
    return {
      text: "The plan is approved. Open it and choose Start approved plan.",
      open: { kind: "plans", row: unstarted, label: "Open plan" },
    };
  const spec = specs.find((s) => ["draft", "review"].includes(s.status));
  const specJob = spec && jarlOf("specId", spec.id);
  if (spec && specJob)
    return {
      text: `Jarl's job ${specJob.id} waits for this spec. Answer any open questions, then choose Approve for Jarl; Jarl plans it.`,
      open: { kind: "specs", row: spec, label: "Open spec" },
    };
  if (spec)
    return {
      text: "The spec is ready. Answer any open questions, then choose Approve and plan.",
      open: { kind: "specs", row: spec, label: "Open spec" },
    };
  const unplanned = specs.find(
    (s) =>
      s.status === "approved" &&
      !plans.some((p) => p.specId === s.id) &&
      !jarlOf("specId", s.id),
  );
  if (unplanned)
    return {
      text: "The spec is approved. Open it and choose Propose implementation plan.",
      open: { kind: "specs", row: unplanned, label: "Open spec" },
    };
  const undrafted = intakes.find(
    (i) => !specs.some((s) => s.intakeId === i.id),
  );
  if (undrafted)
    return {
      text: "The request is saved. Open it and choose Draft specification from intake.",
      open: { kind: "intakes", row: undrafted, label: "Open request" },
    };
  if (
    executions.some((e) =>
      ["running", "queued", "starting"].includes(status(e)),
    )
  )
    return {
      text: "A run is in progress. Watch it in Pipeline.",
      page: "pipeline",
    };
  return null;
}

/** A plan is named after its specification: "Plan v1: <spec title>". */
export function planTitle(plan: R, specs: R[]): string {
  const spec = specs.find((s) => s.id === plan.specId);
  const name = spec?.title ?? spec?.body?.title;
  return name
    ? `Plan v${plan.version ?? 1}: ${name}`
    : `Plan v${plan.version ?? 1}`;
}

/** Statuses of a run that stopped and can be restarted from where it stopped. */
const STOPPED = [
  "failed",
  "cancelled",
  "awaiting_human",
  "blocked",
  "replan_requested",
];

/** Why a run waits or stopped, task by task, in words (empty when nothing is wrong). */
export function stopReasons(
  view: R | undefined,
): { task: string; text: string }[] {
  const out: { task: string; text: string }[] = [];
  for (const t of view?.tasks ?? []) {
    const blocked = String(t.blockedReason ?? "");
    if (blocked.startsWith("agent_unavailable")) {
      const until = /until (\S+)/.exec(blocked)?.[1];
      const at = until ? new Date(until) : null;
      out.push({
        task: t.planTaskId,
        text: `Waiting for its agent, which reported a usage limit or a login problem. It runs again${
          at && !Number.isNaN(at.getTime())
            ? ` at ${at.toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" })}`
            : " once the agent can work"
        }, or sooner on the fallback agent.`,
      });
    } else if (t.escalation) {
      out.push({
        task: t.planTaskId,
        text: `Stopped: ${t.escalationReason ?? "it needs a decision"}.`,
      });
    } else if (t.status === "failed") {
      out.push({ task: t.planTaskId, text: "Failed." });
    }
  }
  return out;
}

/** Why the run cannot be restarted now; "" when it can. */
export function restartBlock(status: unknown): string {
  return STOPPED.includes(String(status ?? ""))
    ? ""
    : status === "verified_pending_review"
      ? "This run finished. Start the plan again to run it anew."
      : "Only a run that stopped can be restarted.";
}

/**
 * The earlier run a spec or plan revises (a Revise or follow-up of a delivered document), with
 * that run's title; null for new work. Sindri links the revision's intake to the earlier run.
 */
export function revisionOf(
  record: R,
  lists: { specs: R[]; plans?: R[]; intakes: R[]; executions: R[]; deliveries?: R[] },
): { executionId: string; title: string } | null {
  const spec = record.intakeId
    ? record
    : lists.specs.find((s) => s.id === record.specId);
  const intake = lists.intakes.find((i) => i.id === spec?.intakeId);
  const executionId = intake?.linkedExecutionId;
  if (typeof executionId !== "string" || !executionId) return null;
  const earlier = lists.executions.find((e) => e.execution?.id === executionId);
  const planId =
    earlier?.execution?.planId ??
    lists.deliveries?.find((d) => d.executionId === executionId)?.planId;
  const plan = earlier?.plan ?? lists.plans?.find((p) => p.id === planId);
  const title =
    lists.specs.find((s) => s.id === plan?.specId)?.title ??
    "an earlier plan";
  return { executionId, title: String(title) };
}

/** What a draft or in-review spec or plan on the Human decisions list waits for. */
export function decisionDetail(
  kind: "Specification" | "Plan",
  record: R,
  revision: { title: string } | null,
): string {
  if (revision)
    return kind === "Plan"
      ? `Revision of "${revision.title}": approve and start it to run`
      : `Revision of "${revision.title}": approve it to plan and run the revision`;
  return record.status === "review"
    ? "Submitted for review: approve it to continue"
    : "Waiting for your approval";
}

/**
 * How the work behind an In progress record ended, when its run delivered a plan or research
 * someone decided on: intake → spec → plan → that plan's delivery. Null while undecided.
 */
export function recordOutcome(
  kind: string,
  row: R,
  lists: { specs: R[]; plans: R[]; deliveries: R[] },
): (NonNullable<ReturnType<typeof documentDecision>> & { executionId: string }) | null {
  const plansOf = (specIds: string[]) =>
    lists.plans.filter((p) => specIds.includes(p.specId));
  const plans =
    kind === "plans"
      ? [row]
      : kind === "specs"
        ? plansOf([row.id])
        : plansOf(lists.specs.filter((s) => s.intakeId === row.id).map((s) => s.id));
  for (const plan of plans) {
    const d = lists.deliveries.find((x) => x.planId === plan.id);
    const executionId = d ? String(d.executionId ?? d.id) : "";
    const outcome = d ? documentDecision(lists.deliveries, executionId) : null;
    if (outcome) return { ...outcome, executionId };
  }
  return null;
}
