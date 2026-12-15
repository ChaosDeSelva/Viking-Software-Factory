import { ProviderError, type LlmProvider, type LlmUsage } from "@sindri/director";
import { redactSecrets, SindriError, type SqliteDatabase } from "@sindri/knowledge";
import { decide, escalationId, need, type Action, type Step, type Thresholds } from "./decide.js";
import { NeedsOperatorError } from "./errors.js";
import { interpretRequest, type Intent } from "./interpret.js";
import type { JarlWorld, ProjectRef, RunState } from "./ports.js";
import { agrees, decisionIn, wantsRetry, wantsStop } from "./words.js";
import { projectAt, projectsNamed } from "./project.js";
import {
  JarlStore,
  viewJob,
  type Effect,
  type JobPatch,
  type JobState,
  type NewEvent,
  type StoredJob,
  type StoredMessage,
} from "./store.js";
import type {
  Grant,
  GrantSummary,
  Job,
  JobLinks,
  MessageInput,
  MessageReply,
  Need,
  Updates,
} from "./types.js";

/**
 * Too many messages wait to be read. Nothing was stored, so the same message, with the same key,
 * can be sent again later. A server must answer 503 and not remember the refusal.
 */
export class JarlBusyError extends Error {
  override readonly name = "JarlBusyError";
  readonly code = "busy";
  readonly statusCode = 503;
}

export interface JarlLogger {
  warn(msg: string, fields?: Record<string, unknown>): void;
}

export interface JarlOptions {
  db: SqliteDatabase;
  world: JarlWorld;
  /** The LLM provider in effect (read per call, so settings changes apply). */
  provider: () => LlmProvider;
  now?: () => Date;
  /** Periodic catch-up tick. Default 30 s. */
  tickMs?: number;
  /** Delay between a nudge and its tick (events coalesce). Default 250 ms. */
  nudgeMs?: number;
  /** How long a grant lasts. Default 30 days. */
  grantTtlMs?: number;
  /** Open jobs per project at most. Default 3. */
  maxOpenJobs?: number;
  /** New jobs per project in any 24 hours at most. Default 20. */
  maxJobsPerDay?: number;
  /** Jarl answers and retries only on recommendations at least this confident. Default 0.6. */
  answerConfidence?: number;
  /** Jarl approves only on recommendations at least this confident. Default 0.7. */
  approveConfidence?: number;
  logger?: JarlLogger;
  /** How long reading one message may take the model. Default 2 minutes. */
  readTimeoutMs?: number;
  /** Called after every provider call whose project is known (cost accounting). */
  onProviderRun?: (run: {
    projectId: string;
    purpose: string;
    model: string;
    usage: LlmUsage | null;
    outcome?: string;
  }) => void;
}

const JARL = "jarl";
const USER = "user";
const MAX_MESSAGE = 8_000;
/** The longest a call to `updates` waits for something new. */
const MAX_WAIT_MS = 50_000;
/** How long reading a message may take the model before Jarl gives up on it. */
const READ_TIMEOUT_MS = 120_000;
/** Messages waiting to be read at most: for one project (or for none), and overall. */
const MAX_WAITING = 20;
const MAX_WAITING_OVERALL = 50;
const UNMATCHED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Waits before the retries of a failing step; after the last one Jarl asks. */
const BACKOFF_MS = [5_000, 30_000, 120_000];
/** What only a person in the interface can do. */
const FOR_THE_PAGE =
  /\b(?:sign\w* (?:\w+ )?off|approv\w*|grant\w*|permi\w*|revok\w*|budget\w*|(?:job|daily|open|your) limits?)\b/i;

const STOPPED = "Stopped.";
const CANCELLING = "Stopped; its run is still being cancelled.";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const same = (a: string, b: string) => oneLine(a).toLowerCase() === oneLine(b).toLowerCase();
const errorText = (e: unknown): string =>
  clip(oneLine(redactSecrets(e instanceof Error ? e.message : String(e)).text), 300);

type Failure = NonNullable<JobState["failure"]>;
/** A reply, and the job it is about. */
interface Outcome {
  reply: string;
  jobId: string | null;
}

/**
 * Takes goals in plain language and moves each one through specification, plan and run. Approves
 * only what its grant and the rules in `decide` allow, and asks the operator the rest. Each job
 * has its own lane: its steps are serialized, and a long draft in one job never holds another.
 */
export class Jarl {
  readonly #o: JarlOptions;
  readonly #store: JarlStore;
  readonly #now: () => Date;
  readonly #thresholds: Thresholds;
  readonly #limits: { maxOpenJobs: number; maxJobsPerDay: number };
  readonly #lanes = new Map<string, Promise<unknown>>();
  readonly #advancing = new Map<string, Promise<void>>();
  readonly #reading = new Map<number, Promise<void>>();
  /** Jobs whose run is being started right now, so "no run yet" does not mean "no run". */
  readonly #startingNow = new Set<string>();
  readonly #waiters = new Set<() => void>();
  readonly #retryTimers = new Map<string, NodeJS.Timeout>();
  #timer: NodeJS.Timeout | undefined;
  #nudgeTimer: NodeJS.Timeout | undefined;
  #started = false;
  #closed = false;

  constructor(o: JarlOptions) {
    this.#o = o;
    this.#now = o.now ?? (() => new Date());
    this.#thresholds = { answer: o.answerConfidence ?? 0.6, approve: o.approveConfidence ?? 0.7 };
    this.#limits = { maxOpenJobs: o.maxOpenJobs ?? 3, maxJobsPerDay: o.maxJobsPerDay ?? 20 };
    this.#store = new JarlStore(o.db, this.#now);
    this.#store.onAppend = () => this.#wake();
  }

  // ------------------------------------------------------------------ loop

  /** Starts the periodic tick and runs one at once (catch-up after a restart). */
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#timer = setInterval(() => void this.tick(), this.#o.tickMs ?? 30_000);
    this.#timer.unref();
    void this.tick();
  }

  /** Something happened in Sindri: tick soon (nudges within `nudgeMs` coalesce). */
  nudge(): void {
    if (this.#closed || !this.#started || this.#nudgeTimer) return;
    this.#nudgeTimer = setTimeout(() => {
      this.#nudgeTimer = undefined;
      void this.tick();
    }, this.#o.nudgeMs ?? 250);
    this.#nudgeTimer.unref();
  }

  /**
   * Reads messages left over from before a restart and moves every open job as far as it goes
   * now. Settles when all of them rest, which can take as long as a draft. Never rejects.
   */
  async tick(): Promise<void> {
    if (this.#closed) return;
    try {
      this.#store.expireUnmatched(UNMATCHED_TTL_MS);
      const messages = this.#store.pendingMessages().map((seq) => this.#read(seq));
      const jobs = this.#store.dueJobs().map((id) => this.#advance(id));
      await Promise.all([...messages, ...jobs]);
    } catch (err) {
      this.#warn("jarl tick failed", err);
    }
  }

  /**
   * Stops the timers, ends long polls and waits for steps in flight, at most `waitMs` (default
   * 5 s). A step that ends later is found again by its key after the next start.
   */
  async close(waitMs = 5_000): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    if (this.#nudgeTimer) clearTimeout(this.#nudgeTimer);
    for (const t of this.#retryTimers.values()) clearTimeout(t);
    this.#retryTimers.clear();
    this.#wake();
    await within(Promise.all([...this.#lanes.values(), ...this.#reading.values()]), waitMs);
  }

  #warn(msg: string, err: unknown, fields: Record<string, unknown> = {}): void {
    this.#o.logger?.warn(msg, { ...fields, err: errorText(err) });
  }

  /** Runs `fn` after everything already queued under the same key. */
  #lane<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#lanes.get(key) ?? Promise.resolve()).then(fn);
    const settled = run.then(
      () => {},
      () => {},
    );
    this.#lanes.set(key, settled);
    void settled.then(() => {
      if (this.#lanes.get(key) === settled) this.#lanes.delete(key);
    });
    return run;
  }

  /** Moves a job as far as it goes. Calls while it moves queue one more pass. Never rejects. */
  #advance(jobId: string): Promise<void> {
    const queued = this.#advancing.get(jobId);
    if (queued) return queued;
    const run = this.#lane(jobId, async () => {
      this.#advancing.delete(jobId);
      try {
        await this.#steps(jobId);
      } catch (err) {
        if (!this.#closed) this.#warn("jarl could not advance a job", err, { jobId });
      }
    });
    this.#advancing.set(jobId, run);
    return run;
  }

  /** After a change made outside a tick: without `start()` the caller ticks. */
  #kick(jobId: string): void {
    if (this.#started && !this.#closed) void this.#advance(jobId);
  }

  // ------------------------------------------------------------------ steps

  async #steps(jobId: string): Promise<void> {
    // A step that leaves the world as it was is not repeated until the next tick.
    const done = new Set<string>();
    while (!this.#closed) {
      const job = this.#store.job(jobId);
      if (!job) return;
      if (job.finishedAt) {
        if (job.cancelPending) await this.#cancel(job);
        return;
      }
      let step: Step;
      try {
        step = this.#decide(job);
      } catch (err) {
        // Reading the world failed: the same backoff as a failing step, then ask.
        if (!this.#resting(job.state.failure, "read"))
          this.#failed(job, "read", err, err instanceof NeedsOperatorError);
        return;
      }
      const failure = job.state.failure;
      const action = step.action;
      if (failure && failure.key !== action?.key) job.state = without(job.state, "failure");
      this.#record(job, step);
      if (step.finish || !action || done.has(action.key)) return;
      if (failure?.key === action.key && this.#resting(failure, action.key)) return;
      done.add(action.key);
      try {
        await this.#act(job, action);
      } catch (err) {
        if (this.#closed) return;
        const now = this.#store.job(jobId);
        if (!now) return;
        if (action.do === "approve") {
          now.state = without(now.state, "approving");
          this.#store.update(jobId, { state: now.state });
          // The grant ended while the approval was on its way: ask, do not retry.
          if (!this.activeGrant(now.projectId)) continue;
        }
        // Stopped meanwhile: the next pass cancels whatever the failed step left behind.
        if (now.finishedAt) continue;
        const operator = err instanceof NeedsOperatorError;
        // Someone else did it meanwhile (a person approved first): nothing to ask.
        if (operator && !this.#stillNext(now, action)) continue;
        if (this.#failed(now, action.key, err, operator, handBack(action))) continue;
        return;
      }
    }
  }

  /** Whether the world still asks for this step. */
  #stillNext(job: StoredJob, action: Action): boolean {
    try {
      return this.#decide(job).action?.key === action.key;
    } catch {
      return true;
    }
  }

  #decide(job: StoredJob): Step {
    return decide(job, this.#o.world, this.activeGrant(job.projectId), this.#thresholds);
  }

  /** A failing step that waits for its next retry, or for the operator. */
  #resting(f: Failure | undefined, key: string): boolean {
    if (!f || f.key !== key) return false;
    return f.asked || Date.parse(f.retryAt) > this.#now().getTime();
  }

  #needs(job: StoredJob, step: Step): Need[] {
    const f = job.state.failure;
    return f?.asked ? [...step.needs, problem(job, f)] : step.needs;
  }

  /** Stores where the job stands; a need the operator has not seen yet becomes an event. */
  #record(job: StoredJob, step: Step): void {
    if (step.finish) {
      this.#store.transaction(() => {
        if (step.links) this.#store.update(job.id, { links: step.links });
        this.#store.finish(job.id, step.finish!, step.summary, JARL);
      });
      return;
    }
    const needs = this.#needs(job, step);
    const f = job.state.failure;
    // Until the step that failed is tried again, that is what the job is doing.
    const retrying = f && !f.asked && f.key === step.action?.key ? f : null;
    const patch: JobPatch = {
      status: needs.length ? "needs_you" : "working",
      phase: step.phase,
      needs,
      summary: needs.length
        ? `Waiting for you: ${needs[0]!.text}`
        : retrying
          ? `Trying again soon: ${retrying.error}`
          : step.summary,
      ...(step.links ? { links: step.links } : {}),
    };
    // New, or reworded under the same id: either way something the operator has not seen.
    const shown = (n: Need) => JSON.stringify([n.text, n.recommendation]);
    const known = new Map(job.needs.map((n) => [n.id, shown(n)]));
    const fresh = needs.filter((n) => known.get(n.id) !== shown(n));
    const progressed =
      step.tasksDone !== undefined && step.tasksDone !== (job.state.tasksDone ?? 0);
    if (progressed) job.state = { ...job.state, tasksDone: step.tasksDone! };
    this.#store.transaction(() => {
      const cur = this.#store.job(job.id);
      if (!cur) return;
      const next = { ...patch, state: job.state };
      if (!changed(cur, next) || !this.#store.update(job.id, next)) return;
      if (progressed)
        this.#store.event(job.id, { type: "progress", text: step.summary, actor: JARL });
      for (const n of fresh)
        this.#store.event(job.id, {
          type: "needs_you",
          text: n.text,
          reason: n.recommendation && `Recommended: ${n.recommendation}`,
          actor: JARL,
        });
    });
  }

  /**
   * `operator`: only the operator can settle it, so Jarl asks at once instead of retrying.
   * `back`: an answer or retry Jarl made on its own; when it fails for good it becomes the
   * operator's, who then sees the question itself. True when it was handed back.
   */
  #failed(job: StoredJob, key: string, err: unknown, operator = false, back?: string): boolean {
    const error = errorText(err);
    this.#warn("jarl step failed", err, { jobId: job.id, key });
    const before = job.state.failure;
    const count = operator ? BACKOFF_MS.length + 1 : (before?.key === key ? before.count : 0) + 1;
    const asked = count > BACKOFF_MS.length;
    if (asked && back) {
      this.#store.update(
        job.id,
        {
          state: {
            ...without(job.state, "failure"),
            handedBack: [...(job.state.handedBack ?? []), back],
          },
        },
        {
          type: "needs_you",
          text: `Jarl could not do this itself (${error}), so it is yours to decide.`,
          actor: JARL,
        },
      );
      return true;
    }
    const wait = BACKOFF_MS[count - 1] ?? 0;
    const failure: Failure = {
      key,
      count,
      retryAt: new Date(this.#now().getTime() + wait).toISOString(),
      error,
      asked,
      ...(operator ? { operator } : {}),
    };
    const state: JobState = {
      ...job.state,
      failure,
      ...(asked ? { problems: (job.state.problems ?? 0) + 1 } : {}),
    };
    const ask = asked ? problem({ ...job, state }, failure) : null;
    const needs = ask ? [...job.needs.filter((n) => n.kind !== "problem"), ask] : job.needs;
    this.#store.update(
      job.id,
      {
        state,
        needs,
        status: needs.length ? "needs_you" : "working",
        summary: ask ? `Waiting for you: ${ask.text}` : `Trying again soon: ${error}`,
      },
      { type: ask ? "needs_you" : "retrying", text: ask?.text ?? error, actor: JARL },
    );
    if (!asked && this.#started) {
      clearTimeout(this.#retryTimers.get(job.id));
      const timer = setTimeout(() => {
        this.#retryTimers.delete(job.id);
        this.#kick(job.id);
      }, wait);
      timer.unref();
      this.#retryTimers.set(job.id, timer);
    }
    return false;
  }

  /** Performs one action and stores what it created before anything else happens. */
  async #act(job: StoredJob, a: Action): Promise<void> {
    const w = this.#o.world;
    const { projectId } = job;
    switch (a.do) {
      case "intake": {
        const intakeId = made(
          await w.createIntake({
            projectId,
            title: job.title,
            body: job.request,
            key: a.key,
          }),
        );
        this.#landed(job.id, { intakeId });
        return;
      }
      case "draft": {
        const specId = made(
          await w.draftSpec({
            projectId,
            intakeId: a.intakeId,
            request: job.request,
            key: a.key,
          }),
        );
        this.#landed(
          job.id,
          { specId },
          {
            type: "spec_drafted",
            text: "Drafted the specification.",
            actor: JARL,
          },
        );
        return;
      }
      case "submit":
        await w.submitSpec(a.specId, a.key);
        this.#landed(
          job.id,
          {},
          {
            type: "spec_submitted",
            text: "Submitted the specification for approval.",
            actor: JARL,
          },
          once(a),
        );
        return;
      case "answer": {
        // Read again here, not only in `decide`: a revoked or expired grant decides nothing.
        const grant = this.activeGrant(projectId);
        if (!grant) return;
        const actor = principal(grant.id);
        await w.answerQuestion({
          specId: a.specId,
          questionId: a.questionId,
          answer: a.rec.value.trim(),
          decisionId: a.rec.decisionId,
          actor,
          key: a.key,
        });
        this.#landed(
          job.id,
          {},
          {
            type: "answered",
            text: `Answered "${a.text}": ${a.rec.value.trim()}`,
            reason: a.rec.reasoning,
            confidence: a.rec.confidence,
            actor,
          },
          once(a),
        );
        return;
      }
      case "approve": {
        const grant = this.activeGrant(projectId);
        if (!grant) return;
        this.#store.update(job.id, {
          state: {
            ...job.state,
            approving: {
              kind: a.kind,
              id: a.id,
              grantId: grant.id,
              reason: a.rec.reasoning,
              confidence: a.rec.confidence,
            },
          },
        });
        await w.approve({ kind: a.kind, id: a.id, decisionId: a.rec.decisionId, grant });
        const now = a.kind === "spec" ? w.spec(a.id) : w.plan(a.id);
        this.#landed(job.id, {}, undefined, once(a));
        if (now?.status === "approved") this.#credit(job.id, a.kind, a.id, now.approvedBy);
        return;
      }
      case "plan": {
        this.#credit(job.id, "spec", a.specId, a.approvedBy);
        const planId = made(await w.proposePlan(a.specId, a.key));
        this.#landed(
          job.id,
          { planId },
          {
            type: "planned",
            text: "Planned the work.",
            actor: JARL,
          },
        );
        return;
      }
      case "run": {
        this.#credit(job.id, "plan", a.planId, a.approvedBy);
        // Kept when the start fails: the run may exist all the same, and a stop must find it.
        this.#patchState(job.id, (s) => ({ ...s, starting: a.planId }));
        this.#startingNow.add(job.id);
        let executionId: string;
        try {
          executionId = made(await w.startRun(a.planId, a.key));
        } finally {
          this.#startingNow.delete(job.id);
        }
        this.#landed(
          job.id,
          { executionId },
          { type: "run_started", text: "Started the run.", actor: JARL },
          (s) => without(s, "starting"),
        );
        return;
      }
      case "retry": {
        const grant = this.activeGrant(projectId);
        if (!grant) return;
        const { planTaskId, attempts, objective } = a.escalation;
        const mark = (done: boolean) => (s: JobState) => ({
          ...s,
          retried: { ...s.retried, [planTaskId]: { attempts, done, executionId: a.executionId } },
        });
        // Spent before it is made: a crash in between must not buy a second retry.
        this.#patchState(job.id, mark(false));
        const actor = principal(grant.id);
        await w.resolveEscalation({
          executionId: a.executionId,
          planTaskId,
          decision: "retry",
          reason: a.rec.detail ?? a.rec.reasoning,
          decisionId: a.rec.decisionId,
          actor,
          key: a.key,
        });
        this.#landed(
          job.id,
          {},
          {
            type: "retried",
            text: `Retried "${objective ?? planTaskId}".`,
            reason: a.rec.reasoning,
            confidence: a.rec.confidence,
            actor,
          },
          mark(true),
        );
        return;
      }
    }
  }

  #patchState(jobId: string, fn: (s: JobState) => JobState): void {
    const job = this.#store.job(jobId);
    if (job) this.#store.update(jobId, { state: fn(job.state) });
  }

  /**
   * An action succeeded: stores its link and event together. A job stopped meanwhile keeps the
   * link (so a run that just started can be cancelled) and changes in no other way.
   */
  #landed(
    jobId: string,
    links: Partial<JobLinks>,
    event?: NewEvent,
    state: (s: JobState) => JobState = (s) => s,
  ): void {
    this.#store.transaction(() => {
      const job = this.#store.job(jobId);
      if (!job) return;
      const next = without(state(job.state), "failure");
      if (!this.#store.update(jobId, { links, state: next }, event))
        this.#store.linkFinished(jobId, links);
    });
  }

  /**
   * Records an approval once, under the approver the record names. What Jarl meant to do only
   * adds its reasons, and only when the record says that this grant approved it.
   */
  #credit(jobId: string, kind: "spec" | "plan", id: string, approvedBy: string | null): void {
    this.#store.transaction(() => {
      const job = this.#store.job(jobId);
      if (!job || job.state.approved?.[kind] === id) return;
      const ours = approvedBy?.startsWith(principal("")) ? approvedBy : null;
      const meant = job.state.approving;
      const why =
        ours && meant?.kind === kind && meant.id === id && principal(meant.grantId) === ours
          ? meant
          : null;
      const what = kind === "spec" ? "specification" : "plan";
      this.#store.event(jobId, {
        type: `${kind}_approved`,
        text: ours
          ? `Approved the ${what}.`
          : approvedBy
            ? `The ${what} was approved by ${approvedBy}.`
            : `The ${what} was approved outside Jarl.`,
        reason: why?.reason ?? null,
        confidence: why?.confidence ?? null,
        actor: ours ?? USER,
      });
      this.#store.update(jobId, {
        state: {
          ...without(job.state, "approving"),
          approved: { ...job.state.approved, [kind]: id },
        },
      });
    });
  }

  // ------------------------------------------------------------------ jobs

  /** Newest first. */
  jobs(q: { projectId?: string; open?: boolean; limit?: number } = {}): Job[] {
    return this.#store.jobs(q).map(viewJob);
  }

  job(id: string): Job {
    return viewJob(this.#job(id));
  }

  #job(id: string): StoredJob {
    const job = this.#store.job(id);
    if (!job) throw new SindriError("not_found", `job ${id} not found`);
    return job;
  }

  /**
   * Stops a job at once, whatever it is doing, and cancels its run. A cancellation that fails is
   * repeated on later ticks; the job stays stopped.
   */
  async stop(id: string, actor: string): Promise<Job> {
    const job = this.#job(id);
    if (job.finishedAt) {
      if (job.status === "stopped") return viewJob(job);
      throw new SindriError("invalid_state", `${id} is already ${job.status}`);
    }
    const mayRun = Boolean(job.links.executionId ?? job.state.starting);
    this.#store.finish(id, "stopped", mayRun ? CANCELLING : STOPPED, actor, mayRun);
    if (mayRun) await this.#cancel(this.#job(id));
    return this.job(id);
  }

  /** Cancels the run of a stopped job, if there is one. Never starts anything. */
  async #cancel(job: StoredJob): Promise<void> {
    const { id } = job;
    const w = this.#o.world;
    try {
      // The linked run, and the run of a start that may not have been linked yet (also one that
      // replaces the linked run, such as a revised plan's).
      const { starting, stopping: before } = job.state;
      const found = starting ? w.findRun(starting) : null;
      // The job's are the runs there at the stop, and the one a start on its way then brings.
      // Any other appeared later, so a person started it.
      const open = !before || before.expecting;
      if (found && !job.links.executionId) this.#store.linkFinished(id, { executionId: found });
      const ids = [job.links.executionId, found, ...(before?.runs ?? [])].filter(
        (x): x is string => !!x,
      );
      // By the run each id stands for now: a newer run takes the place of the one it replaced.
      const seen = new Map(
        ids.flatMap((x) => {
          const run = w.run(x);
          return run ? [[run.executionId, run] as const] : [];
        }),
      );
      const mine = [...seen.values()].filter(
        (run) => open || before.runs.includes(run.executionId),
      );
      const expecting =
        this.#startingNow.has(id) ||
        (open &&
          (mine.some((run) => run.startInFlight === true) ||
            // With no run there is nothing that says so, and the start may be anyone's.
            (!found && starting !== undefined && w.startPending?.(starting) === true)));
      // Stored before anything is awaited, so a later pass or a restart knows them apart.
      this.#store.stopping(id, {
        runs: [...new Set([...(before?.runs ?? []), ...mine.map((run) => run.executionId)])],
        expecting,
      });
      let running = false;
      for (const run of mine) {
        const { executionId } = run;
        let now: RunState | null = run;
        // `cancelled` and still running: it ended to make room for another run.
        if (run.outcome === "running" && run.status !== "cancelled") {
          await w.cancelRun(executionId, "Stopped by the operator.", `${id}:cancel:${executionId}`);
          this.#store.cancelAccepted(id, executionId);
          now = w.run(executionId);
        }
        if (now?.executionId !== executionId) continue;
        if (now.status !== "cancelled" && now.outcome === "running") running = true;
        else this.#ended(id, now);
      }
      // Kept pending while a run of the job still runs, or may still appear; later passes look
      // again.
      if (running || expecting) return;
      this.#store.cancelled(id, STOPPED);
    } catch (err) {
      if (this.#closed) return;
      this.#warn("jarl could not cancel a run yet", err, { jobId: id });
      this.#store.cancelFailed(id, {
        type: "cancel_failed",
        text: `The run could not be cancelled yet: ${errorText(err)}. Jarl keeps trying.`,
        actor: JARL,
      });
    }
  }

  /** Says how a run ended that Jarl tried to cancel: only what its own cancel did is Jarl's. */
  #ended(id: string, { executionId, status }: RunState): void {
    const { stopping, cancelFailed } = this.#job(id).state;
    const accepted = stopping?.accepted?.includes(executionId) ?? false;
    if (status === "cancelled") {
      if (accepted)
        this.#store.runEnded(id, executionId, {
          type: "run_cancelled",
          text: "Cancelled the run.",
          actor: JARL,
        });
    } else if (accepted || cancelFailed)
      this.#store.runEnded(id, executionId, {
        type: "run_finished",
        text: "The run had already finished, so nothing was cancelled.",
        actor: JARL,
      });
  }

  // ------------------------------------------------------------------ grants

  grants(): GrantSummary[] {
    return this.#o.world.projects().map((p) => ({
      projectId: p.id,
      projectName: p.name,
      grant: this.activeGrant(p.id),
      limits: { ...this.#limits },
      ...this.#store.usage(p.id),
    }));
  }

  /** Grants a project for `grantTtlMs`, replacing (revoking) an existing grant. */
  grant(projectId: string, grantedBy: string): Grant {
    this.#project(projectId);
    const grant = this.#store.grant(
      projectId,
      grantedBy,
      this.#o.grantTtlMs ?? 30 * 24 * 60 * 60 * 1000,
    );
    this.nudge();
    return grant;
  }

  /** Takes effect before the next approval. Null when no grant was active. */
  revoke(projectId: string, actor: string): Grant | null {
    const grant = this.#store.revoke(projectId, actor);
    this.nudge();
    return grant;
  }

  activeGrant(projectId: string): Grant | null {
    return this.#store.activeGrant(projectId);
  }

  #project(id: string): ProjectRef {
    const project = this.#o.world.projects().find((p) => p.id === id);
    if (!project) throw new SindriError("not_found", `project ${id} is not registered`);
    return project;
  }

  // ------------------------------------------------------------------ messages

  /**
   * Stores a message, then reads and carries it out. When that outlasts `waitMs`, `done` is false
   * and the reply arrives later as a message.
   */
  async message(i: MessageInput, waitMs = 45_000): Promise<MessageReply> {
    if (this.#closed) throw new SindriError("invalid_state", "Jarl is shutting down");
    const known = i.key === undefined ? undefined : this.#store.keyed(i.key);
    const seq = known ?? this.#receive(i);
    await within(this.#read(seq), waitMs);
    const reply = this.#closed ? undefined : this.#store.replyTo(seq);
    if (!this.#closed && !this.#store.message(seq))
      return {
        done: true,
        messageSeq: seq,
        reply:
          "The project's data was deleted while this message was being read, so nothing came of it.",
        job: null,
      };
    if (!reply)
      return {
        done: false,
        messageSeq: seq,
        reply: "Still reading that. The reply will follow in the updates.",
        job: null,
      };
    // A job started from another job's conversation: the reply stays there, the job is the new one.
    const jobId = this.#store.jobStartedBy(seq) ?? reply.jobId;
    return {
      done: true,
      messageSeq: seq,
      reply: reply.text,
      job: jobId ? this.job(jobId) : null,
      // Past the reply, unless something else landed after the message: then before that.
      cursor: (this.#store.firstBetween(seq, reply.seq, reply.seq) ?? reply.seq + 1) - 1,
    };
  }

  /** Checks and stores a new message. Nothing is awaited, so a key is looked up and used at once. */
  #receive(i: MessageInput): number {
    if (!i.message.trim() || i.message.length > MAX_MESSAGE)
      throw new SindriError("validation_failed", `message must be 1 to ${MAX_MESSAGE} characters`);
    if (i.needId !== undefined && (i.jobId === undefined || !i.needId || i.needId.length > 1_000))
      throw new SindriError("validation_failed", "needId needs jobId and is 1 to 1000 characters");
    const job = i.jobId === undefined ? null : this.#job(i.jobId);
    if (i.projectId !== undefined) this.#project(i.projectId);
    const at = i.projectPath ? projectAt(i.projectPath, this.#o.world.projects()) : null;
    const projectId = job?.projectId ?? i.projectId ?? at?.id ?? null;
    const { here, all } = this.#store.waiting(projectId);
    if (here >= MAX_WAITING || all >= MAX_WAITING_OVERALL)
      throw new JarlBusyError(
        `Jarl already has ${all >= MAX_WAITING_OVERALL ? `${all} messages` : `${here} messages ${projectId ? "for this project" : "without a project"}`} waiting to be read. This one was not stored; send it again in a minute.`,
      );
    return this.#store.addUserMessage({
      key: i.key,
      text: redactSecrets(i.message).text,
      source: i.source ? clip(oneLine(i.source), 80) : null,
      projectId,
      input: {
        ...(i.jobId !== undefined ? { jobId: i.jobId } : {}),
        ...(i.projectId !== undefined ? { projectId: i.projectId } : {}),
        ...(at ? { projectPath: i.projectPath! } : {}),
        ...(i.needId !== undefined ? { needId: i.needId } : {}),
      },
    });
  }

  /**
   * Reads one stored message, once. One at a time per project, and one at a time of those that
   * match none: their order is kept, and a burst never becomes a burst of provider calls.
   */
  #read(seq: number): Promise<void> {
    const running = this.#reading.get(seq);
    if (running) return running;
    const scope = this.#store.message(seq)?.projectId ?? "";
    const run = this.#lane(`message:${scope}`, async () => {
      try {
        const m = this.#store.message(seq);
        if (this.#closed || m?.state !== "pending") return;
        await this.#handle(m);
      } catch (err) {
        if (this.#closed) return;
        this.#warn("jarl could not handle a message", err, { seq });
        this.#store.completeMessage(seq, `That did not work: ${errorText(err)}`, null);
      }
    }).finally(() => this.#reading.delete(seq));
    this.#reading.set(seq, run);
    return run;
  }

  async #handle(m: StoredMessage): Promise<void> {
    // Being made when the process ended: the key makes sure it happens once.
    if (m.effect) return this.#carryOut(m, m.effect);
    if (m.input.needId) {
      // The operator picked the need: no model decides which one, and the text is the answer.
      const said = await this.#answerNeed(m, m.input.jobId!, m.input.needId, null);
      if (said && !this.#closed) this.#store.completeMessage(m.seq, said.reply, said.jobId);
      return;
    }
    let intent = m.intent;
    if (!intent) {
      intent = await this.#interpret(m);
      // Purged while it was being read: nothing may come of it.
      if (this.#closed || !intent || !this.#store.message(m.seq)) return;
      this.#store.setIntent(m.seq, intent);
    }
    const said = await this.#execute(m, intent);
    if (said && !this.#closed) this.#store.completeMessage(m.seq, said.reply, said.jobId);
  }

  async #interpret(m: StoredMessage): Promise<Intent | null> {
    const scope = m.input.jobId;
    const jobs = scope
      ? [this.#job(scope)]
      : [...this.#store.jobs({ open: true, limit: 50 }), ...this.#store.jobs({ limit: 5 })].filter(
          (j, i, all) => all.findIndex((x) => x.id === j.id) === i,
        );
    const account = (model: string, usage: LlmUsage | null, outcome?: string, i?: Intent) => {
      const projectId = this.#projectOf(m, i);
      if (!projectId) return;
      try {
        this.#o.onProviderRun?.({
          projectId,
          purpose: "jarl_interpret",
          model,
          usage,
          ...(outcome ? { outcome } : {}),
        });
      } catch (err) {
        this.#warn("jarl could not account for a provider call", err, { seq: m.seq });
      }
    };
    try {
      const res = await deadline(
        this.#o.provider().complete(
          interpretRequest({
            message: m.text,
            projects: this.#o.world.projects(),
            jobs: jobs.map((j) => ({ ...viewJob(j), needs: this.#openNeeds(j) })),
            recent: this.#store.recentMessages(m.seq, scope ?? null, 6),
          }),
        ),
        this.#o.readTimeoutMs ?? READ_TIMEOUT_MS,
      );
      if (this.#closed) return null;
      if (res.parsed === undefined)
        throw new ProviderError("invalid_output", "missing structured output", {
          usage: res.usage,
          model: res.model,
        });
      account(res.model, res.usage, undefined, res.parsed);
      return res.parsed;
    } catch (err) {
      if (this.#closed) return null;
      const pe = err instanceof ProviderError ? err : null;
      const late = err instanceof TookTooLong;
      this.#warn("jarl could not read a message", err, { seq: m.seq });
      account(pe?.model ?? "unknown", pe?.usage ?? null, late ? "timeout" : (pe?.code ?? "error"));
      this.#store.completeMessage(
        m.seq,
        late
          ? "Reading that message took too long. Nothing was changed; send it again."
          : `I could not read that message (${errorText(err)}). Nothing was changed; send it again.`,
        null,
      );
      return null;
    }
  }

  /** The project a message is about, as far as it is known. */
  #projectOf(m: StoredMessage, intent?: Intent): string | null {
    const byJob = m.input.jobId ?? intent?.jobId;
    return (byJob && this.#store.job(byJob)?.projectId) || (this.#startProject(m)?.id ?? null);
  }

  #startProject(m: StoredMessage): ProjectRef | null {
    const projects = this.#o.world.projects();
    // In a job's conversation, new work belongs to that job's project.
    const of = m.input.jobId ? this.#store.job(m.input.jobId) : undefined;
    if (of) return projects.find((p) => p.id === of.projectId) ?? null;
    if (m.input.projectId) return projects.find((p) => p.id === m.input.projectId) ?? null;
    const at = m.input.projectPath ? projectAt(m.input.projectPath, projects) : null;
    if (at) return at;
    const named = projectsNamed(m.text, projects);
    return named.length === 1 ? named[0]! : null;
  }

  /** The reply, or null when the message was completed along the way. */
  async #execute(m: StoredMessage, intent: Intent): Promise<Outcome | null> {
    const scope = m.input.jobId;
    // An answer in a job's conversation is about that job, whatever other job it mentions; a
    // decision is still checked against the ids it names (see `#effect`).
    const own = scope !== undefined && intent.intent === "answer";
    let named = own ? undefined : intent.jobId || undefined;
    // What the message leaves out is filled in from its own project only.
    // In a job's conversation, that job's project: a reply never lists other projects' jobs.
    const about = this.#startProject(m);
    const said = intent.intent === "start" || own ? [] : jobIdsIn(m.text);
    if (said.length) {
      // The operator named the job: only that one, never another the model or a guess picks.
      const known = said.filter((id) => this.#store.job(id));
      if (!known.length)
        return {
          reply: `I do not know a job ${said.join(" or ")}. ${this.#overview(about)}`,
          jobId: scope ?? null,
        };
      named = named && known.includes(named) ? named : known.length === 1 ? known[0] : undefined;
      if (!named)
        return {
          reply: `Which job do you mean, ${known.join(" or ")}? Send one message for each.`,
          jobId: scope ?? null,
        };
    }
    // An id the model made up is refused, never guessed at.
    if (named && intent.intent !== "start") {
      if (scope && named !== scope)
        return {
          reply: `This conversation is about ${scope}. Send that about ${named} on its own.`,
          jobId: null,
        };
      if (!this.#store.job(named))
        return { reply: `I do not know a job ${named}. ${this.#overview(about)}`, jobId: null };
      const elsewhere = this.#elsewhere(m, named, about);
      if (elsewhere && intent.intent !== "status") return elsewhere;
    }
    const jobId = scope ?? named;
    switch (intent.intent) {
      case "start":
        return this.#start(m, intent);
      case "status":
        return jobId
          ? { reply: describe(this.job(jobId)), jobId }
          : { reply: this.#overview(about), jobId: null };
      case "stop":
        return this.#stopFromChat(m, jobId, about);
      case "answer":
        return this.#answer(m, intent, jobId, about);
      case "clarify":
        return {
          reply: FOR_THE_PAGE.test(m.text)
            ? "I cannot approve, grant or change budgets from a message. Approvals and grants are made in Heimdall, and budgets on Quality & approvals."
            : `I am not sure what you mean. Describe the work to start, answer an open question, ask for the status, or say which job to stop. ${this.#overview(about)}`,
          jobId: scope ?? null,
        };
    }
  }

  /** Refuses a job of another project, unless the operator named it themselves. */
  #elsewhere(m: StoredMessage, jobId: string, about: ProjectRef | null): Outcome | null {
    const job = this.#store.job(jobId);
    if (!about || !job || job.projectId === about.id || names(m.text, jobId)) return null;
    return {
      reply: `${jobId} belongs to another project than this message. Name ${jobId} in your message if you mean it.`,
      jobId: null,
    };
  }

  #start(m: StoredMessage, intent: Intent): Outcome | null {
    const project = this.#startProject(m);
    if (!project)
      return {
        // No list of names: this reply is stored without a project.
        reply: this.#o.world.projects().length
          ? "Which project is this for? Name the project and send the request again."
          : "No project is registered yet. Register one in Sindri first.",
        jobId: null,
      };
    // Checked and created with nothing awaited in between, so messages read side by side in other
    // lanes cannot pass a cap; the transaction makes the reply part of the same write.
    this.#store.transaction(() => {
      const { openJobs, jobsToday } = this.#store.usage(project.id);
      const { maxOpenJobs, maxJobsPerDay } = this.#limits;
      const full =
        openJobs >= maxOpenJobs
          ? `${project.name} already has ${openJobs} open jobs, the most allowed. Stop one or wait for one to finish.`
          : jobsToday >= maxJobsPerDay
            ? `${project.name} had ${jobsToday} new jobs in the last 24 hours, the most allowed. Try again later.`
            : null;
      if (full) return this.#store.completeMessage(m.seq, full, null);
      const firstLine = oneLine(m.text.trim().split("\n")[0]!);
      const job = this.#store.createJob({
        projectId: project.id,
        title: clip(ownWords(intent.title, m.text) ?? firstLine, 120),
        // The operator's own words, all of them: the model could drop or add a requirement.
        request: m.text,
        sourceSeq: m.seq,
      });
      const approvals = this.activeGrant(project.id)
        ? ""
        : ` Jarl has no grant for ${project.name}, so approvals wait for you there.`;
      this.#store.completeMessage(
        m.seq,
        `Started ${job.id} in ${project.name}: "${job.title}". Drafting the specification.${approvals}`,
        job.id,
      );
      setImmediate(() => this.#kick(job.id));
    });
    return null;
  }

  async #stopFromChat(
    m: StoredMessage,
    jobId: string | undefined,
    about: ProjectRef | null,
  ): Promise<Outcome | null> {
    const open = this.#openJobs(about);
    const id = jobId ?? (open.length === 1 ? open[0]!.id : undefined);
    if (!id)
      return {
        reply: open.length ? `Which job should I stop? ${this.#overview(about)}` : noneOpen(about),
        jobId: null,
      };
    const job = this.#job(id);
    if (job.finishedAt) return { reply: `${id} is already ${job.status}.`, jobId: id };
    // Stopping cannot be undone, so the model's reading alone never does it.
    if (!wantsStop(m.text))
      return { reply: `Say "stop ${id}" if you want me to stop it.`, jobId: id };
    // Stored first: after a crash "stop it" must not be read again as another job.
    const effect: Effect = { type: "stop", jobId: id };
    this.#store.setEffect(m.seq, effect);
    await this.#make(m, effect);
    return null;
  }

  #openJobs(about: ProjectRef | null): StoredJob[] {
    return this.#store.jobs({ open: true, ...(about ? { projectId: about.id } : {}) });
  }

  /** What an open job waits on, from the world as it is now. */
  #openNeeds(job: StoredJob): Need[] {
    if (job.finishedAt) return [];
    try {
      return this.#needs(job, this.#decide(job));
    } catch {
      return job.needs;
    }
  }

  async #answer(
    m: StoredMessage,
    intent: Intent,
    jobId: string | undefined,
    about: ProjectRef | null,
  ): Promise<Outcome | null> {
    if (intent.needId && !jobId) {
      // A need id names its job, so it is held to the same rule as a job id.
      const of = this.#store
        .jobs({ open: true })
        .find((j) => intent.needId!.startsWith(`${j.id}:`));
      const elsewhere = of && this.#elsewhere(m, of.id, about);
      if (elsewhere) return elsewhere;
      jobId = of?.id;
    }
    const jobs = jobId ? [this.#job(jobId)] : this.#openJobs(about);
    const all = jobs.flatMap((job) => this.#openNeeds(job).map((n) => ({ job, n })));
    const list = all.map(({ job, n }) => `${job.id}: ${n.text}`).join("\n");
    let found: (typeof all)[number] | undefined;
    if (intent.needId) {
      found = all.find(({ n }) => n.id === intent.needId);
      if (!found)
        return {
          reply: list
            ? `I could not match that to an open question. Open now:\n${list}`
            : "Nothing is waiting for an answer.",
          jobId: m.input.jobId ?? null,
        };
    } else {
      const chat = all.filter(({ n }) => n.answerIn === "chat");
      if (chat.length > 1)
        return { reply: `Which one do you mean?\n${list}`, jobId: m.input.jobId ?? null };
      found = chat[0] ?? all[0];
      if (!found)
        return { reply: "Nothing is waiting for an answer.", jobId: m.input.jobId ?? null };
    }
    // No reading of a decision is no decision: "" never matches one.
    return this.#answerNeed(m, found.job.id, found.n.id, intent.answer?.trim() ?? "");
  }

  /**
   * Answers one need of a job with the message. `answer` is the model's reading, when there is
   * one: a decision counts only when the operator's own words say the same.
   */
  #answerNeed(
    m: StoredMessage,
    jobId: string,
    needId: string,
    answer: string | null,
  ): Promise<Outcome | null> {
    // In the job's lane, so it never crosses a step; the need is looked up again there.
    return this.#lane(jobId, async () => {
      const now = this.#store.job(jobId);
      const cur = now && this.#openNeeds(now).find((x) => x.id === needId);
      if (!now || !cur)
        return { reply: "That question is no longer open.", jobId: now ? jobId : null };
      if (cur.answerIn === "ui")
        return {
          reply: `${cur.kind === "budget" ? "Budgets are changed on Quality & approvals" : "That is decided in Heimdall"}, not in a message. ${cur.text}`,
          jobId,
        };
      // A yes agrees with what the operator saw: with another recommendation now, show that one.
      // A yes agrees with what the operator saw: when the question or its recommendation is
      // another one now, that is shown instead and nothing is recorded.
      const seen = now.needs.find((x) => x.id === needId);
      if (
        cur.kind !== "problem" &&
        agrees(m.text) &&
        (seen?.text !== cur.text || seen.recommendation !== cur.recommendation)
      ) {
        this.#record(now, this.#decide(now));
        return {
          reply: `That changed since you saw it, so nothing was recorded. Now: ${cur.text}${cur.recommendation ? ` Recommended: "${cur.recommendation}".` : ""}`,
          jobId,
        };
      }
      if (cur.kind === "problem") {
        if (!wantsRetry(m.text) && !agrees(m.text))
          return { reply: `Say "try again" to repeat the step, or stop ${jobId}.`, jobId };
        this.#store.transaction(() => {
          this.#store.update(
            jobId,
            {
              state: without(now.state, "failure"),
              needs: now.needs.filter((x) => x.kind !== "problem"),
              status: "working",
              summary: "Trying again.",
            },
            { type: "answered", text: "Trying again.", actor: USER },
          );
          this.#store.completeMessage(m.seq, `Trying again on ${jobId}.`, jobId);
        });
        setImmediate(() => this.#kick(jobId));
        return null;
      }
      const effect = this.#effect(now, cur, answer, m.text);
      if (typeof effect === "string") return { reply: effect, jobId };
      this.#store.setEffect(m.seq, effect);
      await this.#make(m, effect);
      return null;
    });
  }

  /** What the message does to a question or an escalation, or the reply when it does nothing. */
  #effect(job: StoredJob, n: Need, answer: string | null, message: string): Effect | string {
    const subject = n.id.slice(`${job.id}:${n.kind}:`.length);
    if (n.kind === "escalation") {
      const others = jobIdsIn(message).filter((id) => id !== job.id);
      if (others.length)
        return `That names ${others.join(" and ")}. Send the decision for ${job.id} without naming another job.`;
      const decision = decisionIn(message, n.recommendation);
      const run = this.#o.world.run(job.links.executionId!);
      const e = run?.escalations.find((x) => escalationId(run.executionId, x) === subject);
      if (decision === "retry" && e?.canRetry === false)
        return `It cannot be retried. Say skip, replan or abort. ${n.text}`;
      if (!decision || (answer !== null && !same(decision, answer)) || !run || !e)
        return `${e?.canRetry === false ? "Say skip, replan or abort, and nothing else of the three." : "Say retry, skip, replan or abort, and nothing else of the four."} ${n.text}`;
      return {
        type: "escalation",
        jobId: job.id,
        executionId: run.executionId,
        planTaskId: e.planTaskId,
        decision,
        reason: clip(message.trim(), 2_000),
        decisionId: e.steward.state === "ready" ? e.steward.recommendation.decisionId : null,
      };
    }
    const spec = this.#o.world.spec(job.links.specId!);
    const q = spec?.questions.find((x) => x.id === subject);
    if (!spec || !q) return "That question is no longer open.";
    const rec = n.recommendation;
    let agreed = agrees(message);
    const said = agreed ? "yes" : PLAIN_NO.test(message) ? "no" : null;
    const recSays = rec ? (/^\W*(yes|no)\b/i.exec(rec)?.[1]?.toLowerCase() ?? null) : null;
    if (said && (recSays || POLAR.test(q.text))) {
      // "Yes" may answer the question or agree with the recommendation. Only when both readings
      // say the same is it recorded; never the opposite of what the operator wrote.
      const agreeing = said === "yes" && recSays === "yes";
      const plain = rec === null || (said === "no" && recSays === "yes");
      if (!agreeing && !plain)
        return `Do you mean "${said}" to the question, or that you ${said === "yes" ? "accept" : "reject"} the recommendation "${rec}"? Answer in words. ${n.text}`;
      // Answered as written: the operator's yes or no is the answer to the question itself.
      if (plain) agreed = false;
    } else if (agreed && rec === null)
      return `There is no recommendation to agree with. What is your answer? ${n.text}`;
    return {
      type: "question",
      jobId: job.id,
      specId: spec.specId,
      questionId: q.id,
      // The operator's words, whole: a shortened answer could lose a condition.
      answer: agreed ? `${rec} (operator: "${message.trim()}")` : message.trim(),
      decisionId: q.steward.state === "ready" ? q.steward.recommendation.decisionId : null,
    };
  }

  #carryOut(m: StoredMessage, effect: Effect): Promise<void> {
    // A stop never waits for the step it is meant to interrupt.
    if (effect.type === "stop") return this.#make(m, effect);
    return this.#lane(effect.jobId, () => this.#make(m, effect));
  }

  /**
   * Makes the change a message asked for. Only with its effect stored and, except for a stop, in
   * the job's lane.
   */
  async #make(m: StoredMessage, effect: Effect): Promise<void> {
    const key = `${effect.jobId}:message:${m.seq}`;
    const { jobId } = effect;
    let text: string;
    if (effect.type === "stop") {
      if (!this.#job(jobId).finishedAt) await this.stop(jobId, USER);
      const job = this.#job(jobId);
      this.#store.completeMessage(
        m.seq,
        job.status !== "stopped"
          ? `${jobId} is already ${job.status}.`
          : `Stopped ${jobId}: "${job.title}".${job.cancelPending ? " Its run is still being cancelled." : ""}`,
        jobId,
      );
      return;
    }
    if (effect.type === "question") {
      const { specId, questionId, answer, decisionId } = effect;
      await this.#o.world.answerQuestion({
        specId,
        questionId,
        answer,
        decisionId,
        actor: USER,
        key,
      });
      text = `Recorded your answer: ${answer}`;
    } else {
      const { executionId, planTaskId, decision, reason, decisionId } = effect;
      await this.#o.world.resolveEscalation({
        executionId,
        planTaskId,
        decision,
        reason,
        decisionId,
        actor: USER,
        key,
      });
      text = `Recorded your decision for ${planTaskId}: ${decision}.`;
    }
    this.#store.transaction(() => {
      if (this.#store.job(jobId)) this.#store.event(jobId, { type: "answered", text, actor: USER });
      this.#store.completeMessage(m.seq, `${jobId}: ${text}`, jobId);
    });
    setImmediate(() => this.#kick(jobId));
  }

  #overview(about: ProjectRef | null): string {
    const open = this.#openJobs(about);
    if (open.length) return open.map(describe).join("\n");
    const last = this.#store.jobs({ limit: 1, ...(about ? { projectId: about.id } : {}) })[0];
    return last ? `${noneOpen(about)} Last: ${describe(last)}` : noneOpen(about);
  }

  // ------------------------------------------------------------------ updates

  #wake(): void {
    for (const wake of [...this.#waiters]) wake();
  }

  /**
   * Messages and events after a cursor, at once when there are any, else as soon as one lands or
   * when `waitMs` is over.
   */
  async updates(q: { jobId?: string; after?: number; waitMs?: number }): Promise<Updates> {
    const jobId = q.jobId ?? null;
    if (jobId) this.#job(jobId);
    const asked = Math.max(0, Math.trunc(q.after ?? 0) || 0);
    // A cursor from the future (another database) would otherwise stay silent for ever.
    const after = Math.min(asked, this.#store.lastSeq());
    const until = Date.now() + Math.min(Math.max(0, q.waitMs || 0), MAX_WAIT_MS);
    let page = this.#store.after(after, jobId);
    while (!page.messages.length && !page.events.length && !this.#closed) {
      const left = until - Date.now();
      if (left <= 0) break;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.#waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.#waiters.add(wake);
      });
      if (this.#closed) break;
      page = this.#store.after(after, jobId);
    }
    if (this.#closed) return { cursor: after, jobs: [], messages: [], events: [] };
    const ids = jobId
      ? [jobId]
      : [
          ...new Set([
            ...this.#store.jobs({ open: true, limit: 500 }).map((j) => j.id),
            ...[...page.messages, ...page.events].flatMap((x) => x.jobId ?? []),
          ]),
        ];
    return {
      cursor: page.last,
      jobs: ids.flatMap((id) => this.#store.job(id) ?? []).map(viewJob),
      messages: page.messages,
      events: page.events,
    };
  }
}

/** What becomes the operator's when this action of Jarl's own fails for good. */
const handBack = (a: Action): string | undefined =>
  a.do === "answer"
    ? `answer:${a.questionId}`
    : a.do === "retry"
      ? `retry:${a.escalation.planTaskId}`
      : undefined;

/** Remembers a step that must not be repeated, whatever the world says next. */
const once =
  (a: Action) =>
  (s: JobState): JobState =>
    a.once ? { ...s, landed: [...(s.landed ?? []), a.once] } : s;

/** A step that reports success but names no record is a failing step, not a finished one. */
function made(id: string): string {
  if (!id) throw new Error("Sindri reported success but created nothing");
  return id;
}

const principal = (grantId: string) => `${JARL}#${grantId}`;

const problem = (job: StoredJob, f: Failure): Need =>
  need(
    job.id,
    "problem",
    String(job.state.problems ?? 1),
    f.operator
      ? `${f.error.replace(/[.\s]+$/, "")}. Say "try again" once you have dealt with it, or stop the job.`
      : `A step keeps failing: ${f.error}. Say "try again", or stop the job.`,
    "try again",
  );

function without<K extends keyof JobState>(state: JobState, key: K): JobState {
  const out = { ...state };
  delete out[key];
  return out;
}

const changed = (cur: StoredJob, next: JobPatch): boolean =>
  Object.entries(next).some(([k, v]) =>
    k === "links"
      ? Object.entries(v as Partial<JobLinks>).some(
          ([l, id]) => cur.links[l as keyof JobLinks] !== id,
        )
      : JSON.stringify(cur[k as keyof StoredJob]) !== JSON.stringify(v),
  );

function describe(j: Job): string {
  return `${j.id} (${j.projectName}, "${j.title}"): ${j.status.replace("_", " ")}. ${j.summary}`;
}

const noneOpen = (about: ProjectRef | null) =>
  about ? `No job is open in ${about.name}.` : "No job is open.";

/** A bare no. */
const PLAIN_NO = /^\W*(?:no|nope|nah)\b[\s,.!]*$/i;
/** A yes/no question. */
const POLAR =
  /^\W*(?:is|are|was|were|should|shall|do|does|did|can|could|will|would|must|may|has|have|had)\b/i;

/** The job ids the text names, each once, in the order named. */
const jobIdsIn = (text: string): string[] => [
  ...new Set([...text.matchAll(/(?<![\w-])J-(\d+)(?![\w-])/gi)].map((x) => `J-${x[1]}`)),
];

/** Whether the text names this job id itself, not a longer one. */
const names = (text: string, jobId: string) =>
  new RegExp(`(?<![\\w-])${jobId}(?![\\w-])`, "i").test(text);

/**
 * The model's title when it only reuses the operator's words ("limit" for "limiting" counts).
 * Anything else could claim that something was done.
 */
function ownWords(title: string | null | undefined, message: string): string | null {
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const said = words(message);
  const own = words(title ?? "");
  const ok = own.every((w) => said.some((x) => x === w || (w.length > 2 && x.startsWith(w))));
  return own.length && ok ? oneLine(title!) : null;
}

class TookTooLong extends Error {}

/** The promise's result, or a `TookTooLong` rejection after `ms`. */
async function deadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TookTooLong(`no answer within ${ms} ms`)),
          Math.min(Math.max(0, ms || 0), 2 ** 31 - 1),
        );
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits for a promise at most `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    p.then(
      () => {},
      () => {},
    ),
    new Promise<void>((resolve) => {
      // Out of range or not a number, a timer would fire at once with a warning.
      timer = setTimeout(resolve, Math.min(Math.max(0, ms || 0), 2 ** 31 - 1));
      timer.unref();
    }),
  ]);
  if (timer) clearTimeout(timer);
}
