// Pure view logic for the Jarl page. Sindri stays authoritative; every value it sends may grow,
// so an unknown one is shown as sent and never unlocks a control.
import type { PageId } from "../lib/router.ts";
import type { Scope } from "./scope.ts";
type R = Record<string, any>;

const STATUSES: Record<string, { value: string; label: string }> = {
  working: { value: "running", label: "Working" },
  needs_you: { value: "needs_attention", label: "Needs you" },
  stopped: { value: "cancelled", label: "Stopped" },
  failed: { value: "failed", label: "Failed" },
};
export type Gates = "passed" | "failed" | "unknown";
// A run can deliver with failed gates, so only passed ones make a delivery look like a success.
const DELIVERED: Record<Gates, { value: string; label: string }> = {
  passed: { value: "delivered", label: "Delivered" },
  failed: { value: "request_changes", label: "Delivered, gates failed" },
  unknown: { value: "idle", label: "Delivered" },
};
/**
 * The gate results of the job's run, read as Sindri reads them for its summary: each task's
 * latest result; passed only when every task of the plan has a passing one.
 */
export function gatesOf(job: R, executions: R[]): Gates {
  const row = executions.find(
    (e) => e.execution?.id === job.links?.executionId,
  );
  const latest = new Map<unknown, unknown>();
  for (const g of row?.gates ?? []) latest.set(g.planTaskId, g.passed);
  const tasks: R[] = row?.plan?.tasks ?? [];
  return [...latest.values()].includes(false)
    ? "failed"
    : tasks.length > 0 && tasks.every((t) => latest.get(t.id) === true)
      ? "passed"
      : "unknown";
}
/** A job's status as a pill: `value` picks the shared colour, `label` the words. */
export const jobStatus = (status: unknown, gates: Gates = "unknown") =>
  status === "delivered"
    ? DELIVERED[gates]
    : Object.hasOwn(STATUSES, String(status))
      ? STATUSES[String(status)]!
      : { value: String(status), label: String(status) };
/** Whether Jarl may still act on the job, so it can be stopped. */
export const isOpen = (job: R | null | undefined) =>
  ["working", "needs_you"].includes(job?.status);

const PHASES: Record<string, string> = {
  draft: "Drafting the spec",
  questions: "Settling the spec's questions",
  spec_approval: "Waiting for spec approval",
  plan: "Planning",
  plan_approval: "Waiting for plan approval",
  run: "Running",
  done: "Finished",
};
export const phaseLabel = (phase: unknown) =>
  Object.hasOwn(PHASES, String(phase)) ? PHASES[String(phase)]! : String(phase);

/** Finished jobs shown at most; open ones are read on their own and always shown. */
export const RECENT_JOBS = 200;
/** The jobs reads: one Sindri project is asked for directly, several are filtered here. */
export function jobsQuery(projectIds: string[] | null) {
  const base =
    "details/jarl/jobs?" +
    (projectIds?.length === 1
      ? `projectId=${encodeURIComponent(projectIds[0]!)}&`
      : "");
  return { open: base + "open=1&limit=500", recent: base + `limit=${RECENT_JOBS}` };
}
/**
 * Open jobs and the most recent ones, each once; the open read wins. `cut` when the recent read
 * was full, so older finished jobs may be missing. Null until either read has answered.
 */
export function mergeJobs(
  open: R | null,
  recent: R | null,
): { jobs: R[]; cut: boolean } | null {
  if (!open && !recent) return null;
  const byId = new Map<string, R>();
  for (const j of [...(recent?.jobs ?? []), ...(open?.jobs ?? [])])
    byId.set(String(j.id), j);
  return {
    jobs: [...byId.values()],
    cut: (recent?.jobs?.length ?? 0) >= RECENT_JOBS,
  };
}

/** Jobs that need the operator first, then other open ones, then finished; newest change first. */
export function shownJobs(jobs: R[], included: (job: R) => boolean): R[] {
  const rank = (j: R) =>
    j.status === "needs_you" ? 0 : j.status === "working" ? 1 : 2;
  return jobs
    .filter(included)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        String(b.updatedAt).localeCompare(String(a.updatedAt)),
    );
}

/** Needs no other alert or count carries already: the Jarl tab's count. */
export const jarlCount = (scope: Scope) =>
  scope.jarlJobs.reduce(
    (n, job) => n + job.needs.filter((need: R) => !need.listedAs).length,
    0,
  );

export interface FlowStep {
  id: "spec" | "plan" | "run" | "delivery";
  label: string;
  state:
    | "done"
    | "current"
    | "waiting"
    | "failed"
    | "stopped"
    | "upcoming"
    | "unreached";
  /** What happens in the step now; empty for the others. */
  text: string;
  /** The record in the inspector, once it exists. */
  inspect: string | null;
}
const PHASE_STEP = new Map<unknown, number>([
  ["draft", 0],
  ["questions", 0],
  ["spec_approval", 0],
  ["plan", 1],
  ["plan_approval", 1],
  ["run", 2],
]);
/** The spec or plan an approval need is about, read from the need's ID; else the job's links. */
export function approvalRecord(job: R, need: R): string | null {
  const key = need.kind === "spec_approval" ? "specId" : need.kind === "plan_approval" ? "planId" : null;
  if (!key) return null;
  const prefix = `${job.id}:${need.kind}:`;
  const id = String(need.id ?? "");
  // After a replan the links still name the approved plan; the need names its revision.
  return id.startsWith(prefix) && id.length > prefix.length
    ? id.slice(prefix.length)
    : (job.links?.[key] ?? null);
}
/** The job's spec or plan waiting for approval, else the one in its links. */
const current = (job: R, kind: "spec_approval" | "plan_approval") => {
  const need = (job.needs ?? []).find((n: R) => n.kind === kind);
  return need
    ? approvalRecord(job, need)
    : (job.links?.[kind === "spec_approval" ? "specId" : "planId"] ?? null);
};
/** Whether the spec or plan belongs to the job: linked to it, or awaiting its approval. */
export function jobOwns(job: R, kind: "specs" | "plans", id: unknown): boolean {
  const key = kind === "specs" ? "specId" : "planId";
  const need = kind === "specs" ? "spec_approval" : "plan_approval";
  return (
    job.links?.[key] === id ||
    (job.needs ?? []).some((n: R) => n.kind === need && approvalRecord(job, n) === id)
  );
}

/** The job's flow, with each record it produced. */
export function flowSteps(job: R): FlowStep[] {
  const { executionId } = job.links ?? {};
  const specId = current(job, "spec_approval");
  const planId = current(job, "plan_approval");
  const delivered = job.status === "delivered";
  // A finished job may no longer name the phase it ended in; its last record does.
  const at = delivered
    ? 4
    : (PHASE_STEP.get(job.phase) ?? (executionId ? 2 : planId ? 1 : 0));
  const now =
    job.status === "failed" || job.status === "stopped"
      ? job.status
      : job.status === "needs_you"
        ? "waiting"
        : "current";
  const records = [
    ["spec", "Spec", specId && "specs:" + specId],
    ["plan", "Plan", planId && "plans:" + planId],
    ["run", "Run", executionId && "execution:" + executionId],
    // A delivery is its run's result and shares its ID.
    ["delivery", "Delivery", delivered && executionId && "deliveries:" + executionId],
  ] as const;
  return records.map(([id, label, inspect], i) => ({
    id,
    label,
    state:
      i < at
        ? "done"
        : i === at
          ? now
          : isOpen(job)
            ? "upcoming"
            : "unreached",
    text: i === at && isOpen(job) ? phaseLabel(job.phase) : "",
    inspect: inspect || null,
  }));
}

export type NeedTarget = {
  label: string;
  inspect?: string;
  page?: PageId;
  href?: string;
};
/** A path inside Heimdall other than the Jarl page itself: Sindri's link for a need this build does not know. */
const safeHref = (href: unknown) =>
  typeof href === "string" &&
  /^\/[\w-]/.test(href) &&
  !/^\/(api|jarl)\b/.test(href);
/** Where a need that is not answered in chat is decided today. `listedAs` is its record's own alert. */
export function needTarget(
  need: R,
  job: R,
  listedAs: string | null = null,
): NeedTarget {
  const record = approvalRecord(job, need);
  if (need.kind === "spec_approval" && record)
    return { label: "Open the spec", inspect: "specs:" + record };
  if (need.kind === "plan_approval" && record)
    return { label: "Open the plan", inspect: "plans:" + record };
  if (listedAs?.startsWith("approvals:"))
    return { label: "Open the permission request", inspect: listedAs };
  if (listedAs?.startsWith("tasks:"))
    return { label: "Open the blocked task", inspect: listedAs };
  const known = [
    "spec_approval",
    "plan_approval",
    "agent_permission",
    "budget",
  ].includes(need.kind);
  return !known && safeHref(need.href)
    ? { label: "Open where it is decided", href: need.href }
    : { label: "Open Quality & approvals", page: "quality-approvals" };
}

/**
 * The message for a need: the bare answer, never a quotation of the question. The question's own
 * words (retry, skip, stop) would read as the operator's decision.
 */
export const answerText = (answer: string) => answer.trim();
/** What a need box sends: the answer and the need it settles, so nothing guesses which one. */
export const needAnswer = (answer: string, need: R, job: R) => ({
  message: answerText(answer),
  jobId: String(job.id),
  needId: String(need.id),
});
/**
 * A Sindri older than need IDs refuses them. The bare answer still reaches the right need when it
 * is the job's only question; otherwise the operator says which in the conversation.
 */
export const answerFallback = (job: R): "resend" | "conversation" =>
  (job.needs ?? []).filter((n: R) => n.answerIn === "chat").length === 1
    ? "resend"
    : "conversation";

/**
 * The open Jarl job a spec or plan belongs to. Read from every job, archived projects included:
 * approving one by the usual path there would plan or run its work a second time.
 */
export function ownerJob(
  state: R | null | undefined,
  kind: "specs" | "plans",
  id: string,
): R | null {
  return (
    (state?.sindri?.jarlJobs ?? []).find((j: R) => jobOwns(j, kind, id)) ??
    null
  );
}

/** Why Jarl cannot be told anything, stopped or revoked now; empty when it can. No pairing needed. */
export const jarlBlock = (session: { operator?: boolean }) =>
  session.operator ? "" : "Unlock operator controls under Connections first.";

/** Whether a grant is in force. An expiry that passed since the read, or is unreadable, ends it. */
export const grantOn = (grant: R | null | undefined, now = Date.now()) =>
  grant?.active === true && Date.parse(grant.expiresAt) > now;

/** "local:ada/web#aps_…" → "ada"; "jarl#<grant>" → Jarl acting under the project's grant. */
export function actorName(actor: unknown): string {
  const text = String(actor ?? "");
  if (text === "user") return "You";
  if (text === "jarl") return "Jarl";
  if (text.startsWith("jarl#")) return "Jarl, under your grant";
  return /^local:([^/#]+)/.exec(text)?.[1] ?? text;
}

/**
 * The outcome of a message whose reply did not arrive in time, from the updates after it: the job
 * it was filed under, else Jarl's next message outside any job. Null while there is neither.
 */
export function replyAfter(
  updates: R | null | undefined,
  messageSeq: number,
): { jobId: string } | { text: string } | null {
  const messages: R[] = updates?.messages ?? [];
  const own = messages.find((m) => m.seq === messageSeq);
  if (own?.jobId) return { jobId: own.jobId };
  // `replyTo` names the message a reply answers; without it, the next reply outside a job.
  const reply = messages.find(
    (m) =>
      m.role === "jarl" &&
      m.seq > messageSeq &&
      m.jobId == null &&
      (m.replyTo == null || m.replyTo === messageSeq),
  );
  return reply ? { text: String(reply.text) } : null;
}

/** The title of a message that failed: refused, or not known to have arrived. */
export const sendFailureTitle = (failure: R) =>
  failure.retryable
    ? "Jarl may not have the message yet"
    : "Jarl did not get the message";

/**
 * Idempotency keys by request body. A body whose outcome is unknown keeps its key, so sending it
 * again is the same request; a settled one gets a new key next time.
 */
export function attemptKeys() {
  const keys = new Map<string, string>();
  return {
    key(payload: string) {
      if (!keys.has(payload)) keys.set(payload, crypto.randomUUID());
      return keys.get(payload)!;
    },
    settle(payload: string) {
      keys.delete(payload);
    },
  };
}
