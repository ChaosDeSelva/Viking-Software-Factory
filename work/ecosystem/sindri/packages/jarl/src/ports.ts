import type { Grant } from "./types.js";

export interface ProjectRef {
  id: string;
  name: string;
  repoPath: string;
}

/** A Steward recommendation on one of the job's subjects. */
export interface Recommendation {
  decisionId: string;
  value: string;
  detail: string | null;
  reasoning: string;
  confidence: number;
}

/** `waiting`: one is being produced. `unavailable`: the Steward is off, paused or gave up. */
export type RecommendationState =
  | { state: "ready"; recommendation: Recommendation }
  | { state: "waiting" }
  | { state: "unavailable"; reason: string };

export interface SpecState {
  /** The latest version in the lineage. */
  specId: string;
  version: number;
  status: string;
  title: string;
  /** Any version of the lineage was built from text with flagged instructions. */
  flagged: boolean;
  /** The recorded approver, once approved: who it was is never inferred. */
  approvedBy: string | null;
  questions: {
    id: string;
    text: string;
    blocking: boolean;
    recommendation: string | null;
    steward: RecommendationState;
  }[];
  approval: RecommendationState;
}

export interface PlanState {
  planId: string;
  specId: string;
  status: string;
  flagged: boolean;
  /** The recorded approver, once approved: who it was is never inferred. */
  approvedBy: string | null;
  taskCount: number;
  approval: RecommendationState;
}

export interface EscalationState {
  planTaskId: string;
  objective: string | null;
  reason: string | null;
  attempts: number;
  /** Parked on a crew budget: only the operator interface can raise it. */
  budget: boolean;
  /** False when a retry is not possible for it: never offered, accepted or made. Absent: true. */
  canRetry?: boolean;
  steward: RecommendationState;
}

export interface RunState {
  /** The current run. It differs from the id asked for when a newer run replaced that one. */
  executionId: string;
  /** Its plan was built from text with flagged instructions: no automatic retry. */
  flagged: boolean;
  status: string;
  /** `delivered` once verified; `ended` when cancelled or failed. */
  outcome: "running" | "delivered" | "ended";
  tasksDone: number;
  tasksTotal: number;
  escalations: EscalationState[];
  /** Pending agent permission requests. */
  permissions: { id: string; action: string; text: string }[];
  /** One plain sentence on the delivery, once delivered. */
  deliverySummary: string | null;
  /** A person chose replan, and the run waits for the revised plan and its run. */
  awaitingReplan?: boolean;
  /** While `awaitingReplan`: the person's revised plan, once there is one. */
  revisedPlanId?: string;
  /**
   * A stored start of the run that replaces this one is being carried out right now, so that run
   * may still appear. Not true merely because a replacement could still be started.
   */
  startInFlight?: boolean;
}

/**
 * Everything Jarl reads from and does to Sindri. Every mutation takes a `key` that is stable for
 * that step of that job: repeating a call with the same key must not do the work twice, and a
 * record created before a crash is found again rather than created again.
 */
export interface JarlWorld {
  projects(): ProjectRef[];
  createIntake(i: { projectId: string; title: string; body: string; key: string }): Promise<string>;
  /** Drafts a spec for the intake and returns its id. */
  draftSpec(i: {
    projectId: string;
    intakeId: string;
    request: string;
    key: string;
  }): Promise<string>;
  /** Null when the spec is gone. `specId` may be any version of the lineage. */
  spec(specId: string): SpecState | null;
  submitSpec(specId: string, key: string): Promise<void>;
  /** Records an answer. `decisionId` accepts the Steward's decision so its history stays true. */
  answerQuestion(i: {
    specId: string;
    questionId: string;
    answer: string;
    decisionId: string | null;
    actor: string;
    key: string;
  }): Promise<void>;
  proposePlan(specId: string, key: string): Promise<string>;
  plan(planId: string): PlanState | null;
  /**
   * Approves by accepting the Steward's `approve` decision with a delegated, single-use approval
   * for exactly this record. Throws when the grant is not active.
   */
  approve(i: {
    kind: "spec" | "plan";
    id: string;
    decisionId: string;
    grant: Grant;
  }): Promise<void>;
  startRun(planId: string, key: string): Promise<string>;
  /** The existing run of a plan, if any. Read-only: it never starts one. */
  findRun(planId: string): string | null;
  /**
   * Whether a stored start of exactly this plan is being carried out right now, by anyone, so its
   * run may still appear. A start that was refused or given up is not pending. Absent: unknown.
   */
  startPending?(planId: string): boolean;
  run(executionId: string): RunState | null;
  resolveEscalation(i: {
    executionId: string;
    planTaskId: string;
    decision: "retry" | "skip" | "replan" | "abort";
    reason: string;
    decisionId: string | null;
    actor: string;
    key: string;
  }): Promise<void>;
  cancelRun(executionId: string, reason: string, key: string): Promise<void>;
}
