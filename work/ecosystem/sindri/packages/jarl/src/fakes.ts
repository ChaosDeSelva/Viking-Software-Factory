import { FakeProvider, type FakeResponse } from "@sindri/director";
import {
  applyMigrations,
  KNOWLEDGE_MIGRATIONS,
  openDatabase,
  SindriError,
  type SqliteDatabase,
} from "@sindri/knowledge";
import type {
  JarlWorld,
  PlanState,
  ProjectRef,
  Recommendation,
  RecommendationState,
  RunState,
  SpecState,
} from "./ports.js";
import type { Grant } from "./types.js";

export const PROJECT = "prj_1";
export const OTHER = "prj_2";

/** A database with the knowledge schema and two projects, `alpha` and `beta`. */
export function testDb(file = ":memory:"): SqliteDatabase {
  const db = openDatabase(file);
  applyMigrations(db, "knowledge", KNOWLEDGE_MIGRATIONS);
  const insert = db.prepare(
    `INSERT INTO projects (id, name, repo_path, created_at, updated_at)
     VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  );
  insert.run(PROJECT, "alpha", "/repos/alpha");
  insert.run(OTHER, "beta", "/repos/beta");
  return db;
}

export const ready = (
  value: string,
  confidence = 0.9,
  decisionId = "sd_1",
): RecommendationState => ({
  state: "ready",
  recommendation: {
    decisionId,
    value,
    detail: null,
    reasoning: `because ${value}`,
    confidence,
  } satisfies Recommendation,
});
export const waiting: RecommendationState = { state: "waiting" };
export const unavailable = (reason = "the Steward is paused"): RecommendationState => ({
  state: "unavailable",
  reason,
});

export type Question = SpecState["questions"][number];
export const question = (over: Partial<Question> = {}): Question => ({
  id: "Q1",
  text: "Limit per IP or per API key?",
  blocking: true,
  recommendation: null,
  steward: ready("per IP", 0.9, "sd_q1"),
  ...over,
});

export const escalation = (
  over: Partial<RunState["escalations"][number]> = {},
): RunState["escalations"][number] => ({
  planTaskId: "T1",
  objective: "Add the limiter",
  reason: "tests failed",
  attempts: 1,
  budget: false,
  steward: ready("retry", 0.9, "sd_e1"),
  ...over,
});

/** A promise settled from outside, to hold a world call or a provider call open. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

type Action =
  | "createIntake"
  | "draftSpec"
  | "submitSpec"
  | "answerQuestion"
  | "proposePlan"
  | "approve"
  | "startRun"
  | "resolveEscalation"
  | "cancelRun";

/**
 * An in-memory Sindri. Mutations are idempotent per key, as the port requires; `calls` records
 * every call and `did` only the ones that changed something.
 */
export class FakeWorld implements JarlWorld {
  list: ProjectRef[] = [
    { id: PROJECT, name: "alpha", repoPath: "/repos/alpha" },
    { id: OTHER, name: "beta", repoPath: "/repos/beta" },
  ];
  calls: { action: Action; args: unknown }[] = [];
  did: { action: Action; args: unknown }[] = [];
  /** Errors to throw, one per call, before anything happens. */
  fail: Partial<Record<Action, Error[]>> = {};
  /** Holds a call open until the promise settles; its effect happens first. */
  hold: Partial<Record<Action, Promise<void>>> = {};
  /** What the next drafted spec, plan and run look like. */
  nextSpec: Partial<SpecState> = {};
  nextPlan: Partial<PlanState> = {};
  nextRun: Partial<RunState> = {};
  specs = new Map<string, SpecState>();
  plans = new Map<string, PlanState>();
  runs = new Map<string, RunState>();
  /** Thrown by every read while set. */
  readError: Error | null = null;
  /** Whether the grant is still active when the approval arrives. */
  onApprove: (grant: Grant) => void = () => {};
  readonly #runOf = new Map<string, string>();
  readonly #lineage = new Map<string, string>();
  readonly #done = new Map<string, string>();
  #n = 0;

  count(action: Action): number {
    return this.did.filter((c) => c.action === action).length;
  }
  argsOf<T = Record<string, unknown>>(action: Action): T[] {
    return this.did.filter((c) => c.action === action).map((c) => c.args as T);
  }

  /** `existing`: what the call returns without doing anything, as for an open run of a plan. */
  async #act(
    action: Action,
    key: string,
    args: unknown,
    effect: () => string,
    existing?: string,
  ): Promise<string> {
    this.calls.push({ action, args });
    const err = this.fail[action]?.shift();
    if (err) throw err;
    let result = this.#done.get(key) ?? existing;
    if (result === undefined) {
      result = effect();
      this.#done.set(key, result);
      this.did.push({ action, args });
    }
    await this.hold[action];
    return result;
  }

  projects() {
    return this.list;
  }
  createIntake(i: { projectId: string; title: string; body: string; key: string }) {
    return this.#act("createIntake", i.key, i, () => `int_${++this.#n}`);
  }
  draftSpec(i: { projectId: string; intakeId: string; request: string; key: string }) {
    return this.#act("draftSpec", i.key, i, () => {
      const specId = `spec_${++this.#n}`;
      this.specs.set(specId, {
        specId,
        version: 1,
        status: "draft",
        title: "Rate limit",
        flagged: false,
        approvedBy: null,
        questions: [],
        approval: ready("approve", 0.9, "sd_spec"),
        ...this.nextSpec,
      });
      this.#lineage.set(specId, specId);
      return specId;
    });
  }
  spec(specId: string): SpecState | null {
    if (this.readError) throw this.readError;
    const root = this.#lineage.get(specId);
    return (root && this.specs.get(root)) || null;
  }
  submitSpec(specId: string, key: string) {
    return this.#act("submitSpec", key, { specId, key }, () => {
      this.spec(specId)!.status = "review";
      return "";
    }).then(() => {});
  }
  answerQuestion(i: Parameters<JarlWorld["answerQuestion"]>[0]) {
    return this.#act("answerQuestion", i.key, i, () => {
      const s = this.spec(i.specId)!;
      if (!s.questions.some((q) => q.id === i.questionId))
        throw new SindriError("invalid_state", `question ${i.questionId} is no longer open`);
      s.questions = s.questions.filter((q) => q.id !== i.questionId);
      s.version++;
      const next = `${this.#lineage.get(i.specId)!}v${s.version}`;
      this.#lineage.set(next, this.#lineage.get(i.specId)!);
      s.specId = next;
      s.status = "draft";
      return "";
    }).then(() => {});
  }
  proposePlan(specId: string, key: string) {
    return this.#act("proposePlan", key, { specId, key }, () => {
      const planId = `plan_${++this.#n}`;
      this.plans.set(planId, {
        planId,
        specId,
        status: "draft",
        flagged: false,
        approvedBy: null,
        taskCount: 3,
        approval: ready("approve", 0.9, "sd_plan"),
        ...this.nextPlan,
      });
      return planId;
    });
  }
  plan(planId: string) {
    if (this.readError) throw this.readError;
    return this.plans.get(planId) ?? null;
  }
  approve(i: Parameters<JarlWorld["approve"]>[0]) {
    return this.#act("approve", `${i.kind}:${i.id}:${this.#n++}`, i, () => {
      this.onApprove(i.grant);
      Object.assign(i.kind === "spec" ? this.spec(i.id)! : this.plan(i.id)!, {
        status: "approved",
        approvedBy: `jarl#${i.grant.id}`,
      });
      return "";
    }).then(() => {});
  }
  /** Like Sindri: a plan that already has an open run gives that one, whatever the key. */
  startRun(planId: string, key: string) {
    const open = this.#runOf.get(planId);
    const running = open && this.runs.get(open)?.outcome === "running" ? open : undefined;
    return this.#act(
      "startRun",
      key,
      { planId, key },
      () => {
        const executionId = `exe_${++this.#n}`;
        this.runs.set(executionId, {
          executionId,
          flagged: this.plans.get(planId)?.flagged ?? false,
          status: "running",
          outcome: "running",
          tasksDone: 0,
          tasksTotal: 3,
          escalations: [],
          permissions: [],
          deliverySummary: null,
          ...this.nextRun,
        });
        this.#runOf.set(planId, executionId);
        return executionId;
      },
      running,
    );
  }
  startPending?: (planId: string) => boolean;
  findRun(planId: string) {
    return this.#runOf.get(planId) ?? null;
  }
  run(executionId: string) {
    if (this.readError) throw this.readError;
    return this.runs.get(executionId) ?? null;
  }
  resolveEscalation(i: Parameters<JarlWorld["resolveEscalation"]>[0]) {
    return this.#act("resolveEscalation", i.key, i, () => {
      const r = this.runs.get(i.executionId)!;
      r.escalations = r.escalations.filter((e) => e.planTaskId !== i.planTaskId);
      return "";
    }).then(() => {});
  }
  cancelRun(executionId: string, reason: string, key: string) {
    return this.#act("cancelRun", key, { executionId, reason, key }, () => {
      Object.assign(this.runs.get(executionId)!, { status: "cancelled", outcome: "ended" });
      return "";
    }).then(() => {});
  }

  onlyRun(): RunState {
    return [...this.runs.values()][0]!;
  }
  deliver(executionId = this.onlyRun().executionId) {
    Object.assign(this.runs.get(executionId)!, {
      status: "verified",
      outcome: "delivered",
      tasksDone: 3,
      deliverySummary: "4 files changed; every gate passed.",
    });
  }
}

export const intent = (output: Record<string, unknown>): FakeResponse => ({ output });
export const startIntent = intent({ intent: "start", title: "Rate limit greet" });

/** A provider that answers each call with the next response, or with `startIntent`. */
export const provider = (...script: FakeResponse[]) =>
  new FakeProvider((_req, i) => script[i] ?? startIntent);
