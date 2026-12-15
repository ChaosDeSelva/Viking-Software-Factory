import type {
  EscalationState,
  JarlWorld,
  PlanState,
  Recommendation,
  RecommendationState,
  RunState,
  SpecState,
} from "./ports.js";
import type { JobState, StoredJob } from "./store.js";
import type { Grant, JobLinks, JobPhase, Need, NeedKind } from "./types.js";

/**
 * The one thing to do next. `key` is stable for that step of that job, across restarts. `once`
 * names a step that leaves no link behind: when it succeeded and is still due, it had no effect,
 * and the operator is asked instead of trying for ever.
 */
export type Action = { key: string; once?: string } & (
  | { do: "intake" }
  | { do: "draft"; intakeId: string }
  | { do: "submit"; specId: string }
  | { do: "answer"; specId: string; questionId: string; text: string; rec: Recommendation }
  | { do: "approve"; kind: "spec" | "plan"; id: string; rec: Recommendation }
  | { do: "plan"; specId: string; approvedBy: string | null }
  | { do: "run"; planId: string; approvedBy: string | null }
  | { do: "retry"; executionId: string; escalation: EscalationState; rec: Recommendation }
);

export interface Step {
  phase: JobPhase;
  summary: string;
  needs: Need[];
  links?: Partial<JobLinks>;
  action?: Action;
  /** The job is over. */
  finish?: "delivered" | "failed";
  /** Tasks finished, while a run is open. */
  tasksDone?: number;
}

export interface Thresholds {
  answer: number;
  approve: number;
}

/** True only for a real number at or above the threshold: a broken confidence never passes. */
const sure = (r: Recommendation, min: number) => r.confidence >= min;

/** The subject of an escalation need: a new one after every attempt, and in every run. */
export const escalationId = (executionId: string, e: EscalationState) =>
  `${executionId}:${e.planTaskId}:${e.attempts}`;

export const jobHref = (jobId: string) => `/jarl?job=${encodeURIComponent(jobId)}`;

const ANSWER_IN: Record<NeedKind, Need["answerIn"]> = {
  question: "chat",
  escalation: "chat",
  problem: "chat",
  spec_approval: "ui",
  plan_approval: "ui",
  agent_permission: "ui",
  budget: "ui",
};

export function need(
  jobId: string,
  kind: NeedKind,
  subject: string,
  text: string,
  recommendation: string | null = null,
): Need {
  return {
    id: `${jobId}:${kind}:${subject}`,
    kind,
    text,
    recommendation,
    answerIn: ANSWER_IN[kind],
    href: jobHref(jobId),
  };
}

const recommended = (s: RecommendationState) =>
  s.state === "ready" ? s.recommendation.value.trim() || null : null;

/**
 * The next step of a job, from its links and the current state of the world. Reads only, so it
 * can run at any time. Whether a grant is active is passed in and checked again when acting.
 */
export function decide(job: StoredJob, world: JarlWorld, grant: Grant | null, t: Thresholds): Step {
  const { links } = job;
  if (links.executionId) return runStep(job, links.executionId, world, grant, t);
  if (links.planId) return planStep(job, links.planId, world, grant, t);
  if (links.specId) return specStep(job, links.specId, world, grant, t);
  const drafting = { phase: "draft" as const, summary: "Drafting the specification.", needs: [] };
  return links.intakeId
    ? { ...drafting, action: { do: "draft", intakeId: links.intakeId, key: `${job.id}:spec` } }
    : { ...drafting, action: { do: "intake", key: `${job.id}:intake` } };
}

const landed = (job: StoredJob, once: string) => job.state.landed?.includes(once) ?? false;
const handedBack = (job: StoredJob, what: string) => job.state.handedBack?.includes(what) ?? false;

const FLAGGED = "It was built from text with suspicious instructions";
/** The objective of a budget that belongs to the whole run, not to one task. */
const WHOLE_RUN = "the whole run";
/** Ends the text with one full stop. */
const sentence = (s: string) => `${s.trim().replace(/[.\s]+$/, "")}.`;

const gone = (what: string): Step => ({
  phase: "done",
  summary: `The ${what} no longer exists.`,
  needs: [],
  finish: "failed",
});

function specStep(
  job: StoredJob,
  specId: string,
  world: JarlWorld,
  grant: Grant | null,
  t: Thresholds,
): Step {
  const spec = world.spec(specId);
  if (!spec) return gone("specification");
  const links = spec.specId === specId ? {} : { links: { specId: spec.specId } };
  if (spec.status === "approved")
    return {
      ...links,
      phase: "plan",
      summary: "Planning the work.",
      needs: [],
      action: {
        do: "plan",
        specId: spec.specId,
        approvedBy: spec.approvedBy,
        key: `${job.id}:plan:${spec.specId}`,
      },
    };

  const needs: Need[] = [];
  let waiting = false;
  // Flagged work is the operator's: Jarl decides nothing on it.
  const own = grant !== null && !spec.flagged;
  for (const q of spec.questions) {
    const s = q.steward;
    // Not by version: an answer makes a new one, and the question may still be in it.
    const once = `answer:${q.id}:${q.text}`;
    const tried = landed(job, once);
    const mine = own && !tried && !handedBack(job, `answer:${q.id}`);
    if (
      mine &&
      s.state === "ready" &&
      s.recommendation.value.trim() &&
      sure(s.recommendation, t.answer)
    )
      return {
        ...links,
        phase: "questions",
        summary: `Answering: ${q.text}`,
        needs,
        action: {
          do: "answer",
          specId: spec.specId,
          questionId: q.id,
          text: q.text,
          rec: s.recommendation,
          once,
          key: `${job.id}:answer:${spec.specId}:${q.id}`,
        },
      };
    if (!q.blocking) continue;
    if (mine && s.state === "waiting") waiting = true;
    else
      needs.push(
        need(
          job.id,
          "question",
          q.id,
          spec.flagged
            ? `${q.text} (${FLAGGED}, so only you can answer.)`
            : tried
              ? `${q.text} (Jarl answered this, but it is still open.)`
              : q.text,
          recommended(s) ?? q.recommendation,
        ),
      );
  }
  if (needs.length || waiting)
    return { ...links, phase: "questions", summary: "Considering an open question.", needs };

  const submitted = `submit:${spec.specId}`;
  if (spec.status === "draft" && !landed(job, submitted))
    return {
      ...links,
      phase: "spec_approval",
      summary: "Submitting the specification for approval.",
      needs: [],
      action: {
        do: "submit",
        specId: spec.specId,
        once: submitted,
        key: `${job.id}:submit:${spec.specId}`,
      },
    };
  return { ...links, ...approvalStep(job, "spec", spec, grant, t) };
}

function planStep(
  job: StoredJob,
  planId: string,
  world: JarlWorld,
  grant: Grant | null,
  t: Thresholds,
): Step {
  const plan = world.plan(planId);
  if (!plan) return gone("plan");
  const links = plan.planId === planId ? {} : { links: { planId: plan.planId } };
  if (plan.status === "approved")
    return {
      ...links,
      phase: "run",
      summary: "Starting the run.",
      needs: [],
      action: {
        do: "run",
        planId: plan.planId,
        approvedBy: plan.approvedBy,
        key: `${job.id}:run:${plan.planId}`,
      },
    };
  return { ...links, ...approvalStep(job, "plan", plan, grant, t) };
}

/**
 * A person chose replan, and the run waits for the revised plan the world names. A person asked
 * for it, so only a person approves it; the job's plan link moves to it. Once it is approved, Jarl
 * starts its run until the world shows one: Sindri gives an open run of a plan to every start,
 * and the key is the same as for any run of the plan, so neither a restart nor a run Sindri
 * started itself makes a second one.
 */
function replanStep(job: StoredJob, run: RunState, world: JarlWorld): Step {
  const waiting: Step = { phase: "run", summary: "Waiting for a revised plan.", needs: [] };
  const plan = run.revisedPlanId ? world.plan(run.revisedPlanId) : null;
  if (!plan) return waiting;
  const links = plan.planId === job.links.planId ? {} : { links: { planId: plan.planId } };
  if (plan.status === "approved")
    return {
      ...links,
      phase: "run",
      summary: "Starting the revised plan's run.",
      needs: [],
      action: {
        do: "run",
        planId: plan.planId,
        approvedBy: plan.approvedBy,
        key: `${job.id}:run:${plan.planId}`,
      },
    };
  const what = `the revised plan (${plan.taskCount} ${plan.taskCount === 1 ? "task" : "tasks"})`;
  return {
    ...links,
    phase: "plan_approval",
    summary: `Waiting for you to approve ${what}.`,
    needs: [
      need(
        job.id,
        "plan_approval",
        plan.planId,
        `Approve ${what}. A person asked for a new plan, so only you can approve it.`,
      ),
    ],
  };
}

function approvalStep(
  job: StoredJob,
  kind: "spec" | "plan",
  record: SpecState | PlanState,
  grant: Grant | null,
  t: Thresholds,
): Step {
  const id = "planId" in record ? record.planId : record.specId;
  const what =
    "planId" in record
      ? `the plan (${record.taskCount} ${record.taskCount === 1 ? "task" : "tasks"})`
      : `the specification "${record.title}"`;
  const phase = `${kind}_approval` as const;
  const ask = (why: string): Step => ({
    phase,
    summary: `Waiting for you to approve ${what}.`,
    needs: [need(job.id, phase, id, `Approve ${what}. ${why}`)],
  });
  const s = record.approval;
  if (record.flagged) {
    // The reason the record carries says more than the generic warning.
    const why =
      s.state === "unavailable"
        ? s.reason
        : s.state === "ready" && s.recommendation.value !== "approve"
          ? `The Steward says ${s.recommendation.value}: ${s.recommendation.reasoning}`
          : null;
    return ask(
      why ? `Only you can approve it. ${sentence(why)}` : `${FLAGGED}, so only you can approve it.`,
    );
  }
  // `superseded` and anything a later version adds: never something to approve automatically.
  if (record.status !== "review" && !(kind === "plan" && record.status === "draft"))
    return ask(`It is ${record.status}, so Jarl cannot approve it.`);
  const once = `approve:${id}`;
  if (landed(job, once)) return ask("Jarl approved it, but it still waits for approval.");
  if (!grant) return ask(`Jarl has no active grant for ${job.projectName}.`);
  if (s.state === "waiting")
    return { phase, summary: `Waiting for the Steward to review ${what}.`, needs: [] };
  if (s.state === "unavailable") return ask(`Jarl cannot approve it: ${s.reason}.`);
  const rec = s.recommendation;
  if (rec.value !== "approve") return ask(`The Steward says ${rec.value}: ${rec.reasoning}`);
  if (!sure(rec, t.approve))
    return ask(
      `The Steward would approve it, but is not confident enough (${rec.confidence}, needs ${t.approve}): ${rec.reasoning}`,
    );
  return {
    phase,
    summary: `Approving ${what}.`,
    needs: [],
    action: {
      do: "approve",
      kind,
      id,
      rec,
      once,
      key: `${job.id}:approve:${id}:${rec.decisionId}`,
    },
  };
}

function runStep(
  job: StoredJob,
  executionId: string,
  world: JarlWorld,
  grant: Grant | null,
  t: Thresholds,
): Step {
  const run = world.run(executionId);
  if (!run) return gone("run");
  // A newer run replaced the linked one: everything from here on is about that one.
  const id = run.executionId;
  const links = id === executionId ? {} : { links: { executionId: id } };
  if (run.outcome === "delivered")
    return {
      ...links,
      phase: "done",
      summary:
        run.deliverySummary ??
        "The run finished, but its gate results could not be read. Review it before you use it.",
      needs: [],
      finish: "delivered",
    };
  // A run that ended for a revision is not the end of the job while that one is still to start.
  if (run.outcome === "ended" && !(run.awaitingReplan && run.revisedPlanId))
    return {
      ...links,
      phase: "done",
      summary: run.status === "cancelled" ? "The run was cancelled." : `The run ${run.status}.`,
      needs: [],
      finish: "failed",
    };
  if (run.awaitingReplan) {
    const step = replanStep(job, run, world);
    const moved = { ...links.links, ...step.links };
    return { ...step, ...(Object.keys(moved).length ? { links: moved } : {}) };
  }
  const needs = run.permissions.map((p) => need(job.id, "agent_permission", p.id, p.text));
  let action: Action | undefined;
  for (const e of run.escalations) {
    const subject = escalationId(id, e);
    const task = e.objective ?? e.planTaskId;
    const why = e.reason ? `: ${e.reason}` : "";
    if (e.budget) {
      const who = e.objective === WHOLE_RUN ? "The whole run" : `The task "${task}"`;
      needs.push(need(job.id, "budget", subject, sentence(`${who} reached its budget${why}`)));
      continue;
    }
    const s = e.steward;
    const mayRetry =
      grant !== null &&
      !run.flagged &&
      e.canRetry !== false &&
      !handedBack(job, `retry:${e.planTaskId}`) &&
      canRetry(job.state, id, e);
    if (mayRetry && s.state === "waiting") continue;
    if (
      mayRetry &&
      s.state === "ready" &&
      s.recommendation.value === "retry" &&
      sure(s.recommendation, t.answer)
    ) {
      action ??= {
        do: "retry",
        executionId: id,
        escalation: e,
        rec: s.recommendation,
        key: `${job.id}:retry:${id}:${e.planTaskId}`,
      };
      continue;
    }
    needs.push(
      need(
        job.id,
        "escalation",
        subject,
        `"${task}" failed after ${e.attempts} ${e.attempts === 1 ? "attempt" : "attempts"}${why}. ${run.flagged ? `${FLAGGED}, so only you can decide. ` : ""}${e.canRetry === false ? "It cannot be retried. Skip, replan or abort?" : "Retry, skip, replan or abort?"}`,
        // A retry that cannot be made is not recommended, so "yes" cannot choose it.
        e.canRetry === false && recommended(s) === "retry" ? null : recommended(s),
      ),
    );
  }
  return {
    ...links,
    phase: "run",
    summary: `Running: ${run.tasksDone} of ${run.tasksTotal} tasks done.`,
    needs,
    tasksDone: run.tasksDone,
    ...(action ? { action } : {}),
  };
}

/**
 * One automatic retry per plan task of a job, also when a newer run replaced the one it was in. A
 * retry that was recorded but not confirmed (a crash or an error in between) may be repeated with
 * its key as long as the task of that run has not been attempted since.
 */
function canRetry(state: JobState, executionId: string, e: EscalationState): boolean {
  const used = state.retried?.[e.planTaskId];
  return !used || (!used.done && used.executionId === executionId && used.attempts === e.attempts);
}
