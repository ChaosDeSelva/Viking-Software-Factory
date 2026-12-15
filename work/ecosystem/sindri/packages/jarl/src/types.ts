export const JOB_STATUSES = ["working", "needs_you", "delivered", "stopped", "failed"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_PHASES = [
  "draft",
  "questions",
  "spec_approval",
  "plan",
  "plan_approval",
  "run",
  "done",
] as const;
export type JobPhase = (typeof JOB_PHASES)[number];

export const NEED_KINDS = [
  "question",
  "escalation",
  "spec_approval",
  "plan_approval",
  "agent_permission",
  "budget",
  "problem",
] as const;
export type NeedKind = (typeof NEED_KINDS)[number];

/** Something a job waits on the operator for. */
export interface Need {
  /** Stable for the same question, so a poll can tell a new need from a repeated one. */
  id: string;
  kind: NeedKind;
  text: string;
  recommendation: string | null;
  /** `ui` needs can never be settled by a message: approvals, permissions and budgets. */
  answerIn: "chat" | "ui";
  /** Path in the operator interface, e.g. `/jarl?job=J-12`. */
  href: string;
}

export interface JobLinks {
  intakeId: string | null;
  /** The latest version of the job's spec. */
  specId: string | null;
  planId: string | null;
  executionId: string | null;
}

export interface Job {
  /** `J-<number>`. */
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  request: string;
  status: JobStatus;
  phase: JobPhase;
  links: JobLinks;
  needs: Need[];
  /** What happened last, or the result once the job is finished. */
  summary: string;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** Append-only. `actor` is `jarl#<grantId>`, `jarl`, or `user`. */
export interface JobEvent {
  seq: number;
  jobId: string;
  type: string;
  text: string;
  /** Why Jarl did it: the Steward's reasoning, for decisions. */
  reason: string | null;
  confidence: number | null;
  actor: string;
  createdAt: string;
}

export interface Message {
  seq: number;
  jobId: string | null;
  role: "user" | "jarl";
  text: string;
  /** Which client sent it (`claude-code`, `codex`, `heimdall`), for `user` messages. */
  source: string | null;
  createdAt: string;
  /** For a `jarl` reply: the `seq` of the message it answers. */
  replyTo?: number;
  /**
   * In a job's updates only: its place in that job's conversation, when that differs from `seq`
   * (the message became the job's when it was read). Job views page by this.
   */
  position?: number;
}

export interface Grant {
  id: string;
  projectId: string;
  grantedBy: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  active: boolean;
}

export interface GrantSummary {
  projectId: string;
  projectName: string;
  grant: Grant | null;
  limits: { maxOpenJobs: number; maxJobsPerDay: number };
  openJobs: number;
  jobsToday: number;
}

export interface MessageInput {
  message: string;
  jobId?: string;
  projectId?: string;
  /** A directory inside a registered repository; used when no project is named. */
  projectPath?: string;
  source?: string;
  /** The sender's idempotency key: the same key is the same message, also after a crash. */
  key?: string;
  /**
   * One open need of `jobId` (required with it) that `message` answers. No model picks the need;
   * a decision still needs the operator's own words. A need no longer open changes nothing.
   */
  needId?: string;
}

export interface MessageReply {
  /** False when interpreting outlasts the wait; the reply then arrives as a message. */
  done: boolean;
  /** Sequence of the stored user message. */
  messageSeq: number;
  reply: string;
  job: Job | null;
  /**
   * With `done`: an `updates` cursor past the message and its reply, so they are not delivered
   * again. When something else landed between them, it stays before that instead.
   */
  cursor?: number;
}

export interface Updates {
  /** Pass back as `after`. Orders messages and events together. */
  cursor: number;
  jobs: Job[];
  messages: Message[];
  events: JobEvent[];
}
