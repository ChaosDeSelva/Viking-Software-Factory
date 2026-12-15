import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "@sindri/knowledge";
import type { Intent } from "./interpret.js";
import { ensureJarlSchema } from "./schema.js";
import type {
  Grant,
  Job,
  JobEvent,
  JobLinks,
  JobPhase,
  JobStatus,
  Message,
  Need,
} from "./types.js";

/** What a restart must know about steps that were in flight. */
export interface JobState {
  /** The failing step, counted until it becomes a `problem` need. */
  failure?: {
    key: string;
    count: number;
    retryAt: string;
    error: string;
    asked: boolean;
    /** Only the operator can settle it (`NeedsOperatorError`): asked at once. */
    operator?: boolean;
  };
  /** Problems asked about so far, so each gets its own need id. */
  problems?: number;
  /** Why Jarl is approving. Used only when the record names this grant as its approver. */
  approving?: {
    kind: "spec" | "plan";
    id: string;
    grantId: string;
    reason: string;
    confidence: number;
  };
  /** Automatic retries by plan task: one each per job, whatever became of it. */
  retried?: Record<string, { attempts: number; done: boolean; executionId: string }>;
  /** Approved records whose approval already has its event. */
  approved?: { spec?: string; plan?: string };
  /** Plan whose run may exist without being linked: its start has not been seen to succeed. */
  starting?: string;
  /** A failed cancellation already has its event. */
  cancelFailed?: boolean;
  /**
   * Answers and retries Jarl tried and could not make (`answer:<questionId>`,
   * `retry:<planTaskId>`): from then on they are the operator's.
   */
  handedBack?: string[];
  /**
   * What a stop has to cancel: the job's runs, and whether a start that was on its way at the
   * stop may still bring one. Any other run was started by a person after the stop. `accepted`:
   * the runs whose cancel call succeeded; how they ended is read afterwards.
   */
  stopping?: { runs: string[]; expecting: boolean; accepted?: string[] };
  /** Runs of a stopped job whose end already has its event. */
  endedRuns?: string[];
  tasksDone?: number;
  /** Steps that succeeded once and must never be repeated (see `Action.once`). */
  landed?: string[];
}

export interface StoredJob extends Job {
  state: JobState;
  cancelPending: boolean;
}

/** A world change a message asked for, stored before it is made. */
export type Effect =
  | { type: "stop"; jobId: string }
  | {
      type: "question";
      jobId: string;
      specId: string;
      questionId: string;
      answer: string;
      decisionId: string | null;
    }
  | {
      type: "escalation";
      jobId: string;
      executionId: string;
      planTaskId: string;
      decision: "retry" | "skip" | "replan" | "abort";
      reason: string;
      decisionId: string | null;
    };

export interface StoredInput {
  jobId?: string;
  projectId?: string;
  projectPath?: string;
  /** The one open need of `jobId` that the text answers, without the model. */
  needId?: string;
}

export interface StoredMessage extends Message {
  projectId: string | null;
  state: "pending" | "done";
  input: StoredInput;
  intent: Intent | null;
  effect: Effect | null;
}

export interface JobPatch {
  status?: JobStatus;
  phase?: JobPhase;
  links?: Partial<JobLinks>;
  needs?: Need[];
  summary?: string;
  state?: JobState;
}

export interface NewEvent {
  type: string;
  text: string;
  actor: string;
  reason?: string | null;
  confidence?: number | null;
}

interface JobRow {
  id: string;
  project_id: string;
  project_name: string;
  title: string;
  request: string;
  status: JobStatus;
  phase: JobPhase;
  intake_id: string | null;
  spec_id: string | null;
  plan_id: string | null;
  execution_id: string | null;
  needs_json: string;
  summary: string;
  state_json: string;
  cancel_pending: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

interface MessageRow {
  seq: number;
  project_id: string | null;
  job_id: string | null;
  role: "user" | "jarl";
  text: string;
  source: string | null;
  state: "pending" | "done";
  input_json: string;
  intent_json: string | null;
  effect_json: string | null;
  job_seq: number | null;
  reply_to: number | null;
  created_at: string;
}

interface EventRow {
  seq: number;
  job_id: string;
  type: string;
  text: string;
  reason: string | null;
  confidence: number | null;
  actor: string;
  created_at: string;
}

interface GrantRow {
  id: string;
  project_id: string;
  granted_by: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

const LINK_COLUMNS: Record<keyof JobLinks, string> = {
  intakeId: "intake_id",
  specId: "spec_id",
  planId: "plan_id",
  executionId: "execution_id",
};

const SELECT_JOB = `SELECT j.*, p.name AS project_name
  FROM jarl_jobs j JOIN projects p ON p.id = j.project_id`;

const DAY_MS = 24 * 60 * 60 * 1000;

const toJob = (r: JobRow): StoredJob => ({
  id: r.id,
  projectId: r.project_id,
  projectName: r.project_name,
  title: r.title,
  request: r.request,
  status: r.status,
  phase: r.phase,
  links: {
    intakeId: r.intake_id,
    specId: r.spec_id,
    planId: r.plan_id,
    executionId: r.execution_id,
  },
  needs: JSON.parse(r.needs_json) as Need[],
  summary: r.summary,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  finishedAt: r.finished_at,
  state: JSON.parse(r.state_json) as JobState,
  cancelPending: r.cancel_pending === 1,
});

const toMessage = (r: MessageRow): StoredMessage => ({
  seq: r.seq,
  projectId: r.project_id,
  jobId: r.job_id,
  role: r.role,
  text: r.text,
  source: r.source,
  createdAt: r.created_at,
  ...(r.reply_to !== null ? { replyTo: r.reply_to } : {}),
  state: r.state,
  input: JSON.parse(r.input_json) as StoredInput,
  intent: r.intent_json ? (JSON.parse(r.intent_json) as Intent) : null,
  effect: r.effect_json ? (JSON.parse(r.effect_json) as Effect) : null,
});

const toEvent = (r: EventRow): JobEvent => ({
  seq: r.seq,
  jobId: r.job_id,
  type: r.type,
  text: r.text,
  reason: r.reason,
  confidence: r.confidence,
  actor: r.actor,
  createdAt: r.created_at,
});

/** The public view of a job (no internal fields). */
export function viewJob(j: StoredJob): Job {
  const out: Partial<StoredJob> = { ...j };
  delete out.state;
  delete out.cancelPending;
  return out as Job;
}

/** Persistence of jobs, messages, grants and events. Every method is one transaction. */
export class JarlStore {
  readonly #db: SqliteDatabase;
  readonly #now: () => Date;
  /** Called when a message or event was stored. */
  onAppend: () => void = () => {};

  constructor(db: SqliteDatabase, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#now = now;
    ensureJarlSchema(db);
  }

  transaction<T>(fn: () => T): T {
    return this.#db.transaction(fn)();
  }

  #iso(): string {
    return this.#now().toISOString();
  }

  #next(name: "seq" | "job"): number {
    return (
      this.#db
        .prepare("UPDATE jarl_counters SET value = value + 1 WHERE name = ? RETURNING value")
        .get(name) as { value: number }
    ).value;
  }

  lastSeq(): number {
    return (
      this.#db.prepare("SELECT value FROM jarl_counters WHERE name = 'seq'").get() as {
        value: number;
      }
    ).value;
  }

  // ------------------------------------------------------------------ jobs

  job(id: string): StoredJob | undefined {
    const r = this.#db.prepare(`${SELECT_JOB} WHERE j.id = ?`).get(id) as JobRow | undefined;
    return r && toJob(r);
  }

  /** Newest first. */
  jobs(q: { projectId?: string; open?: boolean; limit?: number } = {}): StoredJob[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.projectId !== undefined) {
      where.push("j.project_id = ?");
      params.push(q.projectId);
    }
    if (q.open) where.push("j.finished_at IS NULL");
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50) || 50, 1), 500);
    const rows = this.#db
      .prepare(
        `${SELECT_JOB} ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY j.number DESC LIMIT ?`,
      )
      .all(...params, limit) as JobRow[];
    return rows.map(toJob);
  }

  /** Jobs a tick must look at: the open ones, and stopped ones whose run is not cancelled yet. */
  dueJobs(): string[] {
    return (
      this.#db
        .prepare(
          "SELECT id FROM jarl_jobs WHERE finished_at IS NULL OR cancel_pending = 1 ORDER BY number",
        )
        .all() as { id: string }[]
    ).map((r) => r.id);
  }

  /** Open jobs of a project, and the ones created in the last 24 hours. */
  usage(projectId: string): { openJobs: number; jobsToday: number } {
    const since = new Date(this.#now().getTime() - DAY_MS).toISOString();
    return this.#db
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE finished_at IS NULL) AS openJobs,
                COUNT(*) FILTER (WHERE created_at >= ?) AS jobsToday
         FROM jarl_jobs WHERE project_id = ?`,
      )
      .get(since, projectId) as { openJobs: number; jobsToday: number };
  }

  createJob(i: {
    projectId: string;
    title: string;
    request: string;
    sourceSeq: number;
  }): StoredJob {
    return this.transaction(() => {
      const number = this.#next("job");
      const id = `J-${number}`;
      const at = this.#iso();
      this.#db
        .prepare(
          `INSERT INTO jarl_jobs (number, id, project_id, source_seq, title, request, status,
             phase, summary, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'working', 'draft', 'Drafting the specification.', ?, ?)`,
        )
        .run(number, id, i.projectId, i.sourceSeq, i.title, i.request, at, at);
      this.event(id, { type: "started", text: `Started: ${i.title}`, actor: "user" });
      return this.job(id)!;
    });
  }

  /** Changes an open job. False, and nothing changed, when it is finished or gone. */
  update(id: string, patch: JobPatch, event?: NewEvent): boolean {
    return this.transaction(() => {
      const sets: string[] = [];
      const params: unknown[] = [];
      const set = (column: string, value: unknown) => {
        sets.push(`${column} = ?`);
        params.push(value);
      };
      if (patch.status !== undefined) set("status", patch.status);
      if (patch.phase !== undefined) set("phase", patch.phase);
      if (patch.needs !== undefined) set("needs_json", JSON.stringify(patch.needs));
      if (patch.summary !== undefined) set("summary", patch.summary);
      if (patch.state !== undefined) set("state_json", JSON.stringify(patch.state));
      for (const [k, v] of Object.entries(patch.links ?? {}))
        set(LINK_COLUMNS[k as keyof JobLinks], v);
      set("updated_at", this.#iso());
      const res = this.#db
        .prepare(`UPDATE jarl_jobs SET ${sets.join(", ")} WHERE id = ? AND finished_at IS NULL`)
        .run(...params, id);
      if (res.changes === 0) return false;
      if (event) this.event(id, event);
      return true;
    });
  }

  /** Remembers a record that was created while the job was being stopped. Changes nothing else. */
  linkFinished(id: string, links: Partial<JobLinks>): void {
    for (const [k, v] of Object.entries(links))
      this.#db
        .prepare(
          `UPDATE jarl_jobs SET ${LINK_COLUMNS[k as keyof JobLinks]} = ?
           WHERE id = ? AND finished_at IS NOT NULL`,
        )
        .run(v, id);
  }

  finish(
    id: string,
    status: "delivered" | "stopped" | "failed",
    summary: string,
    actor: string,
    cancelPending = false,
  ): boolean {
    return this.transaction(() => {
      const at = this.#iso();
      const res = this.#db
        .prepare(
          `UPDATE jarl_jobs SET status = ?, phase = 'done', needs_json = '[]', summary = ?,
             cancel_pending = ?, updated_at = ?, finished_at = ?
           WHERE id = ? AND finished_at IS NULL`,
        )
        .run(status, summary, cancelPending ? 1 : 0, at, at, id);
      if (res.changes === 0) return false;
      this.event(id, { type: status, text: summary, actor });
      return true;
    });
  }

  /** A stopped job has no run left to cancel. The event is stored once, with the change. */
  cancelled(id: string, summary: string, event?: NewEvent): void {
    this.transaction(() => {
      const res = this.#db
        .prepare(
          `UPDATE jarl_jobs SET cancel_pending = 0, summary = ?, updated_at = ?
           WHERE id = ? AND cancel_pending = 1`,
        )
        .run(summary, this.#iso(), id);
      if (res.changes > 0 && event) this.event(id, event);
    });
  }

  /** Records what is left to cancel for a stopped job. */
  stopping(id: string, { runs, expecting }: { runs: string[]; expecting: boolean }): void {
    this.transaction(() => {
      const job = this.job(id);
      if (!job?.cancelPending) return;
      this.#db
        .prepare("UPDATE jarl_jobs SET state_json = ? WHERE id = ?")
        .run(
          JSON.stringify({ ...job.state, stopping: { ...job.state.stopping, runs, expecting } }),
          id,
        );
    });
  }

  /** Records that a run's cancel call succeeded. */
  cancelAccepted(id: string, executionId: string): void {
    this.transaction(() => {
      const job = this.job(id);
      const stopping = job?.state.stopping;
      if (!job || !stopping || stopping.accepted?.includes(executionId)) return;
      const accepted = [...(stopping.accepted ?? []), executionId];
      this.#db
        .prepare("UPDATE jarl_jobs SET state_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...job.state, stopping: { ...stopping, accepted } }), id);
    });
  }

  /** Records how a run of a stopped job ended: once per run. */
  runEnded(id: string, executionId: string, event: NewEvent): void {
    this.transaction(() => {
      const job = this.job(id);
      if (!job || job.state.endedRuns?.includes(executionId)) return;
      const state = {
        ...job.state,
        endedRuns: [...(job.state.endedRuns ?? []), executionId],
      };
      this.#db
        .prepare("UPDATE jarl_jobs SET state_json = ? WHERE id = ?")
        .run(JSON.stringify(state), id);
      this.event(id, event);
    });
  }

  /** Records that a run could not be cancelled yet: once per job, not on every try. */
  cancelFailed(id: string, event: NewEvent): void {
    this.transaction(() => {
      const job = this.job(id);
      if (!job?.cancelPending || job.state.cancelFailed) return;
      this.#db
        .prepare("UPDATE jarl_jobs SET state_json = ? WHERE id = ?")
        .run(JSON.stringify({ ...job.state, cancelFailed: true }), id);
      this.event(id, event);
    });
  }

  event(jobId: string, e: NewEvent): void {
    this.#db
      .prepare(
        `INSERT INTO jarl_events (seq, project_id, job_id, type, text, reason, confidence, actor,
           created_at)
         SELECT ?, project_id, id, ?, ?, ?, ?, ?, ? FROM jarl_jobs WHERE id = ?`,
      )
      .run(
        this.#next("seq"),
        e.type,
        e.text,
        e.reason ?? null,
        e.confidence ?? null,
        e.actor,
        this.#iso(),
        jobId,
      );
    this.onAppend();
  }

  // ------------------------------------------------------------------ messages

  addUserMessage(i: {
    text: string;
    source: string | null;
    projectId: string | null;
    input: StoredInput;
    key?: string | undefined;
  }): number {
    return this.transaction(() => {
      const seq = this.#next("seq");
      this.#db
        .prepare(
          `INSERT INTO jarl_messages (seq, project_id, job_id, role, text, source, state,
             input_json, key, job_seq, created_at)
           VALUES (?, ?, ?, 'user', ?, ?, 'pending', ?, ?, ?, ?)`,
        )
        .run(
          seq,
          i.projectId,
          i.input.jobId ?? null,
          i.text,
          i.source,
          JSON.stringify(i.input),
          i.key ?? null,
          i.input.jobId === undefined ? null : seq,
          this.#iso(),
        );
      this.onAppend();
      return seq;
    });
  }

  /** The first message or event after `after` and before `before`, other than `except`. */
  firstBetween(after: number, before: number, except: number): number | undefined {
    const r = this.#db
      .prepare(
        `SELECT MIN(seq) AS seq FROM (
           SELECT seq FROM jarl_messages WHERE seq > ? AND seq < ? AND seq <> ?
           UNION ALL SELECT seq FROM jarl_events WHERE seq > ? AND seq < ?)`,
      )
      .get(after, before, except, after, before) as { seq: number | null };
    return r.seq ?? undefined;
  }

  /** The job a message started. */
  jobStartedBy(seq: number): string | undefined {
    const r = this.#db.prepare("SELECT id FROM jarl_jobs WHERE source_seq = ?").get(seq) as
      { id: string } | undefined;
    return r?.id;
  }

  /** The message already stored under a sender's key. */
  keyed(key: string): number | undefined {
    const r = this.#db.prepare("SELECT seq FROM jarl_messages WHERE key = ?").get(key) as
      { seq: number } | undefined;
    return r?.seq;
  }

  message(seq: number): StoredMessage | undefined {
    const r = this.#db.prepare("SELECT * FROM jarl_messages WHERE seq = ?").get(seq) as
      MessageRow | undefined;
    return r && toMessage(r);
  }

  replyTo(seq: number): StoredMessage | undefined {
    const r = this.#db.prepare("SELECT * FROM jarl_messages WHERE reply_to = ?").get(seq) as
      MessageRow | undefined;
    return r && toMessage(r);
  }

  pendingMessages(): number[] {
    return (
      this.#db
        .prepare("SELECT seq FROM jarl_messages WHERE state = 'pending' ORDER BY seq")
        .all() as {
        seq: number;
      }[]
    ).map((r) => r.seq);
  }

  /** Messages not dealt with yet: of this project (null: of none), and of all. */
  waiting(projectId: string | null): { here: number; all: number } {
    return this.#db
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE project_id IS ?) AS here, COUNT(*) AS "all"
         FROM jarl_messages WHERE state = 'pending'`,
      )
      .get(projectId) as { here: number; all: number };
  }

  /** Deletes messages that match no project once they are older than `ageMs`. */
  expireUnmatched(ageMs: number): void {
    this.#db
      .prepare("DELETE FROM jarl_messages WHERE project_id IS NULL AND created_at < ?")
      .run(new Date(this.#now().getTime() - ageMs).toISOString());
  }

  /** The conversation before a message, oldest first. */
  recentMessages(before: number, jobId: string | null, limit: number): StoredMessage[] {
    const rows = this.#db
      .prepare(
        jobId === null
          ? "SELECT * FROM jarl_messages WHERE seq < ? ORDER BY seq DESC LIMIT ?"
          : `SELECT * FROM jarl_messages WHERE job_seq < ? AND job_id = ?
             ORDER BY job_seq DESC, seq DESC LIMIT ?`,
      )
      .all(...(jobId === null ? [before, limit] : [before, jobId, limit])) as MessageRow[];
    return rows.reverse().map(toMessage);
  }

  setIntent(seq: number, intent: Intent): void {
    this.#db
      .prepare("UPDATE jarl_messages SET intent_json = ? WHERE seq = ? AND state = 'pending'")
      .run(JSON.stringify(intent), seq);
  }

  setEffect(seq: number, effect: Effect): void {
    this.#db
      .prepare("UPDATE jarl_messages SET effect_json = ? WHERE seq = ? AND state = 'pending'")
      .run(JSON.stringify(effect), seq);
  }

  /** Marks a user message as dealt with and stores its one reply. Does nothing the second time. */
  completeMessage(seq: number, reply: string, jobId: string | null): void {
    this.transaction(() => {
      if (this.message(seq)?.state !== "pending") return;
      const replySeq = this.#next("seq");
      this.#db
        .prepare(
          `UPDATE jarl_messages SET state = 'done', intent_json = NULL, effect_json = NULL, job_id = COALESCE(job_id, ?),
             job_seq = COALESCE(job_seq, ?),
             project_id = COALESCE((SELECT project_id FROM jarl_jobs WHERE id = COALESCE(job_id, ?)), project_id)
           WHERE seq = ?`,
        )
        .run(jobId, replySeq, jobId, seq);
      this.#db
        .prepare(
          `INSERT INTO jarl_messages (seq, project_id, job_id, role, text, state, reply_to,
             job_seq, created_at)
           SELECT ?, project_id, job_id, 'jarl', ?, 'done', seq, ?, ? FROM jarl_messages
           WHERE seq = ?`,
        )
        .run(replySeq, reply, replySeq, this.#iso(), seq);
      this.onAppend();
    });
  }

  // ------------------------------------------------------------------ updates

  /**
   * Messages and events after a cursor in sequence order, at most `limit`. `last` is the last one
   * returned when there are more, so the next page continues there.
   */
  after(
    after: number,
    jobId: string | null,
    limit = 200,
  ): { messages: Message[]; events: JobEvent[]; last: number } {
    const of = <R>(table: string, order: string, by: string) =>
      this.#db
        .prepare(
          jobId === null
            ? `SELECT * FROM ${table} WHERE seq > ? ORDER BY seq LIMIT ?`
            : `SELECT * FROM ${table} WHERE ${order} > ? AND job_id = ? ORDER BY ${by} LIMIT ?`,
        )
        .all(...(jobId === null ? [after, limit + 1] : [after, jobId, limit + 1])) as R[];
    const messages = of<MessageRow>("jarl_messages", "job_seq", "job_seq, seq");
    const events = of<EventRow>("jarl_events", "seq", "seq");
    const at = (m: MessageRow) => (jobId === null ? m.seq : m.job_seq!);
    const seqs = [...messages.map(at), ...events.map((e) => e.seq)].sort((a, b) => a - b);
    const last = seqs.length > limit ? seqs[limit - 1]! : Math.max(after, this.lastSeq());
    return {
      messages: messages
        .filter((m) => at(m) <= last)
        .map((m) => {
          const pub = publicMessage(toMessage(m));
          // Its place in the job's conversation, when it became the job's only on reading.
          return jobId !== null && m.job_seq !== m.seq ? { ...pub, position: m.job_seq! } : pub;
        }),
      events: events.filter((e) => e.seq <= last).map(toEvent),
      last,
    };
  }

  // ------------------------------------------------------------------ grants

  #grant(r: GrantRow): Grant {
    return {
      id: r.id,
      projectId: r.project_id,
      grantedBy: r.granted_by,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      active: r.revoked_at === null && Date.parse(r.expires_at) > this.#now().getTime(),
    };
  }

  /** The project's latest grant, whatever became of it. */
  latestGrant(projectId: string): Grant | null {
    const r = this.#db
      .prepare("SELECT * FROM jarl_grants WHERE project_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(projectId) as GrantRow | undefined;
    return r ? this.#grant(r) : null;
  }

  activeGrant(projectId: string): Grant | null {
    const g = this.latestGrant(projectId);
    return g?.active ? g : null;
  }

  grant(projectId: string, grantedBy: string, ttlMs: number): Grant {
    return this.transaction(() => {
      this.#revoke(projectId, grantedBy);
      const at = this.#now();
      this.#db
        .prepare(
          `INSERT INTO jarl_grants (id, project_id, granted_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          `jg_${randomUUID()}`,
          projectId,
          grantedBy,
          at.toISOString(),
          new Date(at.getTime() + ttlMs).toISOString(),
        );
      return this.latestGrant(projectId)!;
    });
  }

  #revoke(projectId: string, actor: string): void {
    this.#db
      .prepare(
        `UPDATE jarl_grants SET revoked_at = ?, revoked_by = ?
         WHERE project_id = ? AND revoked_at IS NULL`,
      )
      .run(this.#iso(), actor, projectId);
  }

  /** The grant that was revoked, or null when none was active. */
  revoke(projectId: string, actor: string): Grant | null {
    return this.transaction(() => {
      const active = this.activeGrant(projectId);
      this.#revoke(projectId, actor);
      return active && this.latestGrant(projectId);
    });
  }
}

function publicMessage(m: StoredMessage): Message {
  return {
    seq: m.seq,
    jobId: m.jobId,
    role: m.role,
    text: m.text,
    source: m.source,
    createdAt: m.createdAt,
    ...(m.replyTo !== undefined ? { replyTo: m.replyTo } : {}),
  };
}
