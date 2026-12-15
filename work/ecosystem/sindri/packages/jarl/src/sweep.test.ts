import type { FakeProvider, LlmProvider } from "@sindri/director";
import { openKnowledge, type SqliteDatabase } from "@sindri/knowledge";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  escalation,
  waiting,
  FakeWorld,
  OTHER,
  gate,
  intent,
  PROJECT,
  provider,
  question,
  ready,
  startIntent,
  testDb,
  unavailable,
} from "./fakes.js";
import { NeedsOperatorError } from "./errors.js";
import { IntentSchema } from "./interpret.js";
import { Jarl, type JarlOptions } from "./jarl.js";
import type { PlanState, RunState } from "./ports.js";
import { agrees, decisionIn, wantsRetry, wantsStop } from "./words.js";

const open: Jarl[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const j of open.splice(0)) await j.close(0);
});

interface Setup {
  db: SqliteDatabase;
  world: FakeWorld;
  llm: FakeProvider;
  jarl: Jarl;
  clock: { at: number };
  restart: (over?: Partial<JarlOptions>) => Promise<Jarl>;
}

function setup(
  script: Parameters<typeof provider> = [],
  over: Partial<JarlOptions> = {},
  grant = true,
): Setup {
  const db = testDb();
  const world = new FakeWorld();
  const llm = provider(...script);
  const clock = { at: Date.parse("2026-03-01T00:00:00Z") };
  const options: JarlOptions = {
    db,
    world,
    provider: () => llm,
    now: () => new Date(clock.at),
    ...over,
  };
  const make = (more: Partial<JarlOptions> = {}) => {
    const j = new Jarl({ ...options, ...more });
    open.push(j);
    return j;
  };
  const jarl = make();
  if (grant) jarl.grant(PROJECT, "alice");
  return {
    db,
    world,
    llm,
    jarl,
    clock,
    restart: async (more) => {
      await jarl.close(0);
      return make(more);
    },
  };
}

const ask = (jarl: Jarl, message = "Add rate limiting to greet", over = {}) =>
  jarl.message({ message, projectId: PROJECT, ...over });
const stopIntent = intent({ intent: "stop" });
const CANCELLING = "Stopped; its run is still being cancelled.";
/** A path in reply text, such as "/jarl?job=J-1". */
const PATH = /(^|\s)\/\w/;

describe("a job id the operator names", () => {
  it("is not taken for the only open job when it does not exist", async () => {
    const { jarl, world } = setup([startIntent, stopIntent]);
    await ask(jarl);
    await jarl.tick();
    const r = await ask(jarl, "stop J-9");
    expect(r.reply).toContain("I do not know a job J-9");
    expect(jarl.job("J-1").status).toBe("working");
    expect(world.count("cancelRun")).toBe(0);
  });

  it("in another job's conversation stops neither", async () => {
    const { jarl } = setup([startIntent, startIntent, stopIntent]);
    await ask(jarl);
    await ask(jarl, "Add more to greet");
    await jarl.tick();
    const r = await jarl.message({ message: "stop J-2", jobId: "J-1" });
    expect(r.reply).toContain("This conversation is about J-1");
    expect(jarl.job("J-1").status).toBe("working");
    expect(jarl.job("J-2").status).toBe("working");
  });

  it("wins over the model's pick", async () => {
    const { jarl } = setup([startIntent, startIntent, intent({ intent: "stop", jobId: "J-1" })]);
    await ask(jarl);
    await ask(jarl, "Add more to greet");
    const r = await ask(jarl, "stop J-2");
    expect(r.reply).toContain("Stopped J-2");
    expect(jarl.job("J-1").status).toBe("working");
    expect(jarl.job("J-2").status).toBe("stopped");
  });

  it("that does not exist is not answered for another job", async () => {
    const { jarl, world } = setup([startIntent, intent({ intent: "answer", answer: "per key" })]);
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await ask(jarl);
    await jarl.tick();
    const r = await ask(jarl, "For J-7: per API key");
    expect(r.reply).toContain("I do not know a job J-7");
    expect(world.count("answerQuestion")).toBe(0);
  });

  it("whose need the model gave for another job answers nothing", async () => {
    const { jarl, world } = setup([
      startIntent,
      startIntent,
      intent({ intent: "answer", answer: "per key", needId: "J-1:question:Q1" }),
    ]);
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await ask(jarl);
    await ask(jarl, "Add more to greet");
    await jarl.tick();
    const r = await ask(jarl, "J-2: per key");
    expect(r.reply).not.toContain("Recorded");
    expect(world.count("answerQuestion")).toBe(0);
  });

  it("that does not exist is not looked up as another job's status", async () => {
    const { jarl } = setup([startIntent, intent({ intent: "status" })]);
    await ask(jarl);
    const r = await ask(jarl, "how is J-9 doing");
    expect(r.reply).toContain("I do not know a job J-9");
    expect(r.job).toBeNull();
  });

  it("does not stop a finished job's neighbour, and says it is finished", async () => {
    const { jarl, world } = setup([startIntent, stopIntent]);
    await ask(jarl);
    await jarl.tick();
    world.deliver();
    await jarl.tick();
    const r = await ask(jarl, "stop J-1");
    expect(r.reply).toBe("J-1 is already delivered.");
    expect(world.count("cancelRun")).toBe(0);
  });

  it("says a finished job is finished before asking for a stop word", async () => {
    const { jarl, world } = setup([startIntent, stopIntent]);
    await ask(jarl);
    await jarl.tick();
    world.deliver();
    await jarl.tick();
    expect((await ask(jarl, "J-1 can go now")).reply).toBe("J-1 is already delivered.");
  });
});

describe("a plain yes", () => {
  it("to a spec question answers with the recommendation shown", async () => {
    const { jarl, world } = setup([startIntent, intent({ intent: "answer", answer: "Per IP." })]);
    world.nextSpec = { questions: [question({ steward: ready("per IP", 0.4, "sd") })] };
    await ask(jarl);
    await jarl.tick();
    expect(jarl.job("J-1").needs[0]?.recommendation).toBe("per IP");
    await ask(jarl, "yes");
    const [args] = world.argsOf<{ answer: string }>("answerQuestion");
    expect(args?.answer).toMatch(/^per IP /);
  });

  it("with no recommendation asks for the answer", async () => {
    const { jarl, world } = setup([startIntent, intent({ intent: "answer", answer: "yes" })]);
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await ask(jarl);
    await jarl.tick();
    const r = await ask(jarl, "ok");
    expect(world.count("answerQuestion")).toBe(0);
    expect(r.reply).toContain("Limit per IP or per API key?");
    expect(r.reply).toMatch(/no recommendation/i);
  });

  it("with more added is the operator's own answer", async () => {
    const { jarl, world } = setup([startIntent, intent({ intent: "answer", answer: "per IP" })]);
    world.nextSpec = { questions: [question({ steward: ready("per IP", 0.4, "sd") })] };
    await ask(jarl);
    await jarl.tick();
    await ask(jarl, "yes, but per user for logged in users");
    const [args] = world.argsOf<{ answer: string }>("answerQuestion");
    expect(args?.answer).toBe("yes, but per user for logged in users");
  });

  it("thanks alone does not agree to an abort", async () => {
    const { jarl, world } = setup([startIntent, intent({ intent: "answer", answer: "abort" })]);
    await ask(jarl);
    await jarl.tick();
    world.onlyRun().escalations = [escalation({ steward: ready("abort", 0.9) })];
    await jarl.tick();
    await ask(jarl, "thanks");
    expect(world.count("resolveEscalation")).toBe(0);
  });
});

describe("words", () => {
  it("allow thanks and please only after a yes", () => {
    for (const s of ["thanks", "please", "thank you", "please thanks"])
      expect(agrees(s)).toBe(false);
    for (const s of ["ok thanks", "yes please", "yes, thank you", "sure, thanks!"])
      expect(agrees(s)).toBe(true);
    expect(decisionIn("thanks", "abort")).toBeNull();
    expect(decisionIn("please", "abort")).toBeNull();
    expect(decisionIn("ok thanks", "abort")).toBe("abort");
  });

  it("read any mark between n and t as a negation", () => {
    for (const s of ["don;t stop", 'don"t stop', "don′t stop", "don't stop", "do n't stop"])
      expect(wantsStop(s)).toBe(false);
    expect(wantsRetry("don′t retry")).toBe(false);
    expect(decisionIn("don;t retry", null)).toBeNull();
    expect(wantsStop("stop J-1")).toBe(true);
    expect(wantsStop("stop the frontend task")).toBe(true);
  });

  it("read a sentence that starts with a question word as a question", () => {
    for (const s of ["why did it stop", "how did it stop", "did it stop", "is it stop time"])
      expect(wantsStop(s)).toBe(false);
    expect(wantsRetry("did it retry")).toBe(false);
    expect(decisionIn("what if we skip", null)).toBeNull();
    expect(wantsStop("It failed. Stop it")).toBe(true);
  });
});

describe("a new request in a job's conversation", () => {
  it("starts in that job's project and stays in its history", async () => {
    const { jarl } = setup([startIntent, intent({ intent: "start", title: "tests" })]);
    await ask(jarl);
    await jarl.tick();
    const before = (await jarl.updates({ jobId: "J-1" })).cursor;
    const r = await jarl.message({ message: "Also add tests for the limiter", jobId: "J-1" });
    expect(r.reply).toContain("Started J-2 in alpha");
    expect(r.job?.id).toBe("J-2");
    const seen = (await jarl.updates({ jobId: "J-1", after: before })).messages;
    expect(seen.map((m) => m.role)).toEqual(["user", "jarl"]);
    expect(seen[0]!.text).toBe("Also add tests for the limiter");
  });
});

describe("needs", () => {
  it("whose text changes under the same id wake waiting clients", async () => {
    const { jarl, world } = setup([startIntent], {}, false);
    world.nextSpec = { approval: ready("hold", 0.9) };
    await ask(jarl);
    await jarl.tick();
    const before = jarl.job("J-1").needs[0]!;
    const c = (await jarl.updates({})).cursor;
    jarl.grant(PROJECT, "alice");
    await jarl.tick();
    const after = jarl.job("J-1").needs[0]!;
    expect(after.id).toBe(before.id);
    expect(after.text).not.toBe(before.text);
    const u = await jarl.updates({ after: c });
    expect(u.events.filter((e) => e.type === "needs_you").map((e) => e.text)).toEqual([after.text]);
  });
});

describe("a failing step", () => {
  it("keeps saying it tries again during its backoff", async () => {
    const { jarl, world, clock } = setup([startIntent]);
    world.fail.draftSpec = [new Error("boom")];
    await ask(jarl);
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe("Trying again soon: boom");
    clock.at += 1000;
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe("Trying again soon: boom");
  });

  it("does not read the world again during the backoff of a failed read", async () => {
    const { jarl, world, clock } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    world.readError = new Error("disk error");
    await jarl.tick();
    clock.at += 1000;
    await jarl.tick();
    await jarl.tick();
    const { events } = await jarl.updates({ jobId: "J-1" });
    expect(events.filter((e) => e.type === "retrying")).toHaveLength(1);
  });

  it("of a job stopped meanwhile cancels what it left behind at once", async () => {
    const { jarl, world } = setup([startIntent]);
    let fail!: (e: Error) => void;
    world.hold.startRun = new Promise<void>((_, reject) => (fail = reject));
    await ask(jarl);
    const ticking = jarl.tick();
    await expect.poll(() => world.count("startRun")).toBe(1);
    // Sindri does not show the run yet, so the stop must wait for the start to come back.
    const find = world.findRun.bind(world);
    world.findRun = () => null;
    await jarl.stop("J-1", "user");
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    world.findRun = find;
    fail(new Error("connection reset"));
    await ticking;
    expect(world.count("cancelRun")).toBe(1);
    expect(jarl.job("J-1")).toMatchObject({ status: "stopped", summary: "Stopped." });
  });
});

describe("a message read before a restart", () => {
  it("is not read by the model again", async () => {
    const { jarl, world, llm, restart } = setup([
      startIntent,
      intent({ intent: "answer", answer: "skip" }),
    ]);
    world.nextRun = {
      escalations: [
        escalation({ steward: ready("skip", 0.9) }),
        escalation({ planTaskId: "T2", steward: ready("retry", 0.9, "sd_e2") }),
      ],
    };
    // The automatic retry of T2 holds the job's lane, so the answer waits after being read.
    world.hold.resolveEscalation = new Promise(() => {});
    await ask(jarl);
    void jarl.tick();
    await expect.poll(() => world.count("resolveEscalation")).toBe(1);
    expect(jarl.job("J-1").needs).toMatchObject([{ kind: "escalation" }]);
    void ask(jarl, "skip", { jobId: "J-1" });
    await expect.poll(() => llm.calls.length).toBe(2);
    const later = provider();
    const next = await restart({ provider: () => later });
    delete world.hold.resolveEscalation;
    await next.tick();
    await next.tick();
    expect(later.calls).toHaveLength(0);
    expect(world.argsOf<{ decision: string }>("resolveEscalation").map((a) => a.decision)).toEqual([
      "retry",
      "skip",
    ]);
  });
});

describe("automatic retry", () => {
  it("happens once per plan task of a job, also across a replaced run", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextRun = { escalations: [escalation()] };
    await ask(jarl);
    await jarl.tick();
    expect(world.count("resolveEscalation")).toBe(1);
    const first = world.onlyRun();
    world.runs.set("exe_9", {
      ...first,
      executionId: "exe_9",
      escalations: [escalation({ attempts: 1 })],
    });
    world.runs.set(first.executionId, world.runs.get("exe_9")!);
    await jarl.tick();
    expect(world.count("resolveEscalation")).toBe(1);
    expect(jarl.job("J-1").needs).toMatchObject([{ kind: "escalation" }]);
  });
});

describe("stopping", () => {
  it("does not claim a run someone else cancelled", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    Object.assign(world.onlyRun(), { status: "cancelled", outcome: "ended" });
    await jarl.stop("J-1", "user");
    const { events } = await jarl.updates({ jobId: "J-1" });
    expect(events.map((e) => e.type)).not.toContain("run_cancelled");
    expect(world.count("cancelRun")).toBe(0);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("while a run is being replaced cancels the replacement once it appears", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    const old = world.onlyRun();
    // Sindri cancelled the old run for a revised plan's run, whose start is on its way.
    Object.assign(old, { status: "cancelled", outcome: "running", startInFlight: true });
    await jarl.stop("J-1", "user");
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    const replacement = {
      ...old,
      executionId: "exe_9",
      status: "running",
      outcome: "running" as const,
      startInFlight: false,
    };
    world.runs.set("exe_9", replacement);
    world.runs.set(old.executionId, replacement);
    await jarl.tick();
    expect(world.argsOf<{ executionId: string }>("cancelRun").map((a) => a.executionId)).toEqual([
      "exe_9",
    ]);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
    const { events } = await jarl.updates({ jobId: "J-1" });
    expect(events.filter((e) => e.type === "run_cancelled")).toHaveLength(1);
  });
});

describe("a message with a need id", () => {
  async function asking(script: Parameters<typeof provider> = [startIntent]) {
    const s = setup(script);
    s.world.nextSpec = { questions: [question({ steward: ready("per IP", 0.4, "sd") })] };
    await ask(s.jarl);
    await s.jarl.tick();
    return s;
  }

  it("answers exactly that need without the model", async () => {
    const { jarl, world, llm } = await asking();
    const r = await jarl.message({
      message: "per API key",
      jobId: "J-1",
      needId: "J-1:question:Q1",
    });
    expect(llm.calls).toHaveLength(1);
    expect(r.reply).toContain("Recorded your answer: per API key");
    expect(world.argsOf<{ answer: string }>("answerQuestion")[0]?.answer).toBe("per API key");
  });

  it("takes a plain yes as the recommendation", async () => {
    const { jarl, world } = await asking();
    await jarl.message({ message: "yes", jobId: "J-1", needId: "J-1:question:Q1" });
    expect(world.argsOf<{ answer: string }>("answerQuestion")[0]?.answer).toMatch(/^per IP /);
  });

  it("applies nothing when the need is no longer open", async () => {
    const { jarl, world, llm } = await asking();
    const r = await jarl.message({ message: "per key", jobId: "J-1", needId: "J-1:question:Q9" });
    expect(r.reply).toContain("no longer open");
    expect(world.count("answerQuestion")).toBe(0);
    expect(llm.calls).toHaveLength(1);
  });

  it("needs its job", async () => {
    const { jarl } = await asking();
    await expect(
      jarl.message({ message: "per key", needId: "J-1:question:Q1" }),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("follows the decision words for an escalation", async () => {
    const { jarl, world, llm } = setup([startIntent]);
    world.nextRun = { escalations: [escalation({ steward: ready("skip", 0.9) })] };
    await ask(jarl);
    await jarl.tick();
    const [n] = jarl.job("J-1").needs;
    expect(n?.kind).toBe("escalation");
    const no = await jarl.message({ message: "thanks", jobId: "J-1", needId: n!.id });
    expect(no.reply).toContain("Say retry, skip, replan or abort");
    expect(world.count("resolveEscalation")).toBe(0);
    await jarl.message({ message: "abort it", jobId: "J-1", needId: n!.id });
    expect(world.argsOf<{ decision: string }>("resolveEscalation")).toMatchObject([
      { decision: "abort" },
    ]);
    expect(llm.calls).toHaveLength(1);
  });
});

describe("reply text", () => {
  it("names no paths", async () => {
    const { jarl } = setup([startIntent, intent({ intent: "status" })]);
    const r = await ask(jarl);
    expect(r.reply).not.toMatch(PATH);
    expect(r.job?.needs.every((n) => n.href.startsWith("/"))).toBe(true);
    expect((await ask(jarl, "how is it going")).reply).not.toMatch(PATH);
  });

  it("says where approvals, grants and budgets are made", async () => {
    const { jarl } = setup([startIntent, intent({ intent: "clarify" })]);
    await ask(jarl);
    const r = await ask(jarl, "raise the budget and approve the plan");
    expect(r.reply).toContain("Heimdall");
    expect(r.reply).toContain("Quality & approvals");
    expect(r.reply).not.toMatch(/limits|Jarl page/);
    expect(r.reply).not.toMatch(PATH);
  });

  it("says Jarl cannot approve when the Steward has nothing", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextSpec = { approval: unavailable("the Steward is paused") };
    await ask(jarl);
    await jarl.tick();
    expect(jarl.job("J-1").needs[0]?.text).toContain(
      "Jarl cannot approve it: the Steward is paused.",
    );
  });

  it("names no recommendation for an empty Steward answer and answers nothing", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextSpec = { questions: [question({ steward: ready("   ", 0.95) })] };
    await ask(jarl);
    await jarl.tick();
    expect(world.count("answerQuestion")).toBe(0);
    expect(jarl.job("J-1").needs).toMatchObject([{ kind: "question", recommendation: null }]);
  });
});

describe("updates", () => {
  it("after a reply start after it", async () => {
    const { jarl } = setup([startIntent, intent({ intent: "status" })]);
    await ask(jarl);
    await jarl.tick();
    const r = await ask(jarl, "how is it going");
    expect(r.done).toBe(true);
    expect(r.cursor).toBeGreaterThan(r.messageSeq);
    const u = await jarl.updates({ after: r.cursor! });
    expect(u.messages).toEqual([]);
  });

  it("after a reply still bring what landed between the message and its reply", async () => {
    const { jarl } = setup([startIntent, stopIntent]);
    await ask(jarl);
    await jarl.tick();
    const r = await ask(jarl, "stop J-1");
    const u = await jarl.updates({ after: r.cursor! });
    expect(u.events.map((e) => e.type)).toContain("stopped");
  });

  it("of a job give a message's place in it when that differs from its seq", async () => {
    const { jarl } = setup([startIntent, stopIntent]);
    await ask(jarl);
    const r = await ask(jarl, "stop J-1");
    const { messages } = await jarl.updates({ jobId: "J-1" });
    const user = messages.find((m) => m.seq === r.messageSeq)!;
    expect(user.position).toBeGreaterThan(user.seq);
    const reply = messages.find((m) => m.role === "jarl" && m.seq > r.messageSeq)!;
    expect(reply.position).toBeUndefined();
  });

  it("wait at most 50 seconds", async () => {
    const { jarl } = setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let done = false;
    void jarl.updates({ waitMs: 120_000 }).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(49_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(done).toBe(true);
  });
});

describe("a model that never answers", () => {
  it("gets a plain reply and does not hold up the project", async () => {
    const llm = provider(startIntent);
    let calls = 0;
    const hanging: LlmProvider = {
      name: "slow",
      complete: (req) => (++calls === 1 ? new Promise(() => {}) : llm.complete(req)),
    } as LlmProvider;
    const { jarl } = setup([], { provider: () => hanging, readTimeoutMs: 50 });
    const first = await ask(jarl, "Add one thing");
    expect(first.reply).toMatch(/took too long/);
    expect(first.reply).toMatch(/Nothing was changed/);
    const second = await ask(jarl);
    expect(second.reply).toContain("Started J-1");
  });
});

describe("cross-part names", () => {
  it("never offers, accepts or makes a retry that is not possible", async () => {
    const { jarl, world } = setup([startIntent, intent({ intent: "answer", answer: "retry" })]);
    world.nextRun = { escalations: [escalation({ canRetry: false })] };
    await ask(jarl);
    await jarl.tick();
    expect(world.count("resolveEscalation")).toBe(0);
    const [n] = jarl.job("J-1").needs;
    expect(n?.kind).toBe("escalation");
    expect(n!.text).toContain("Skip, replan or abort?");
    expect(n!.text).not.toMatch(/retry/i);
    const r = await ask(jarl, "retry it");
    expect(r.reply).toContain("cannot be retried");
    expect(world.count("resolveEscalation")).toBe(0);
  });

  it("asks at once when a world call needs the operator", async () => {
    const { jarl, world } = setup([startIntent]);
    world.fail.proposePlan = [new NeedsOperatorError("another plan was approved outside this job")];
    await ask(jarl);
    await jarl.tick();
    expect(world.calls.filter((c) => c.action === "proposePlan")).toHaveLength(1);
    const job = jarl.job("J-1");
    expect(job.status).toBe("needs_you");
    expect(job.needs).toMatchObject([{ kind: "problem" }]);
    expect(job.needs[0]!.text).toContain("another plan was approved outside this job");
    const { events } = await jarl.updates({ jobId: "J-1" });
    expect(events.map((e) => e.type)).not.toContain("retrying");
  });

  it("asks nothing while a run waits for a revised plan", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextRun = {
      awaitingReplan: true,
      escalations: [escalation({ steward: unavailable() })],
    };
    await ask(jarl);
    await jarl.tick();
    expect(jarl.job("J-1")).toMatchObject({
      status: "working",
      needs: [],
      summary: "Waiting for a revised plan.",
    });
  });

  it("words a budget for a task and for the whole run", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextRun = {
      escalations: [
        escalation({ budget: true, reason: "its crew's budget is used up" }),
        escalation({
          planTaskId: "run-budget",
          objective: "the whole run",
          budget: true,
          reason: "the run's budget in Mimir is used up",
        }),
      ],
    };
    await ask(jarl);
    await jarl.tick();
    expect(jarl.job("J-1").needs.map((n) => n.text)).toEqual([
      'The task "Add the limiter" reached its budget: its crew\'s budget is used up.',
      "The whole run reached its budget: the run's budget in Mimir is used up.",
    ]);
  });

  it("shows the reason of a flagged approval", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextSpec = {
      flagged: true,
      approval: ready("hold", 0.9),
    };
    await ask(jarl);
    await jarl.tick();
    const [n] = jarl.job("J-1").needs;
    expect(n?.text).toContain("because hold");
    expect(n?.text).not.toMatch(/suspicious/);
  });
});

describe("round 3", () => {
  it("says which message a reply answers", async () => {
    const { jarl } = setup([startIntent]);
    const r = await ask(jarl);
    const { messages } = await jarl.updates({});
    expect(messages.map((m) => m.replyTo)).toEqual([undefined, r.messageSeq]);
  });

  it("lists only the job's own project in a job's conversation", async () => {
    const { jarl } = setup([
      startIntent,
      intent({ intent: "start", title: "Beta secret work" }),
      intent({ intent: "clarify" }),
    ]);
    await ask(jarl);
    await jarl.message({ message: "Beta secret work", projectId: OTHER });
    const r = await jarl.message({ message: "hmm", jobId: "J-1" });
    expect(r.reply).toContain("J-1");
    expect(r.reply).not.toContain("Beta secret work");
  });

  it("deletes a reply without a project, and its message, when any project is purged", async () => {
    const { jarl, db } = setup([startIntent, intent({ intent: "status" })]);
    await ask(jarl);
    const r = await jarl.message({ message: "what is open?" });
    expect(r.reply).toContain("alpha");
    openKnowledge(db).projects.purge(OTHER);
    const left = db.prepare("SELECT seq FROM jarl_messages WHERE seq >= ?").all(r.messageSeq) as {
      seq: number;
    }[];
    expect(left).toEqual([]);
  });
});

describe("round 2", () => {
  const opsErr = (m: string) => new NeedsOperatorError(m);

  it("emits a needs_you event when only the recommendation changes", async () => {
    const { jarl, world } = setup([startIntent], {}, false);
    world.nextSpec = { questions: [question({ recommendation: "per API key", steward: waiting })] };
    await ask(jarl);
    await jarl.tick();
    const c = (await jarl.updates({})).cursor;
    [...world.specs.values()][0]!.questions[0]!.steward = ready("per IP", 0.9, "sd");
    await jarl.tick();
    const u = await jarl.updates({ after: c });
    expect(u.events.filter((e) => e.type === "needs_you")).toHaveLength(1);
  });

  it("does not take a yes for a question whose text changed", async () => {
    const { jarl, world } = setup([startIntent], {}, false);
    world.nextSpec = {
      questions: [question({ text: "Keep the existing limiter?", steward: ready("Yes", 0.5) })],
    };
    await ask(jarl);
    await jarl.tick();
    [...world.specs.values()][0]!.questions[0]!.text = "Delete the audit log table?";
    const r = await jarl.message({ message: "yes", jobId: "J-1", needId: "J-1:question:Q1" });
    expect(world.count("answerQuestion")).toBe(0);
    expect(r.reply).toContain("Delete the audit log table?");
    expect(jarl.job("J-1").needs[0]!.text).toBe("Delete the audit log table?");
  });

  it("does not take a yes for a recommendation the operator has not seen", async () => {
    const { jarl, world } = setup([startIntent], {}, false);
    world.nextSpec = { questions: [question({ recommendation: "per API key", steward: waiting })] };
    await ask(jarl);
    await jarl.tick();
    [...world.specs.values()][0]!.questions[0]!.steward = ready("per IP", 0.9, "sd");
    const r = await jarl.message({ message: "yes", jobId: "J-1", needId: "J-1:question:Q1" });
    expect(world.count("answerQuestion")).toBe(0);
    expect(r.reply).toContain("per IP");
    expect(jarl.job("J-1").needs[0]!.recommendation).toBe("per IP");
    await jarl.message({ message: "yes", jobId: "J-1", needId: "J-1:question:Q1" });
    expect(world.argsOf<{ answer: string }>("answerQuestion")[0]?.answer).toMatch(/^per IP /);
  });

  it("hands a question back when Jarl's own answer fails for good", async () => {
    const { jarl, world } = setup([startIntent, intent({ intent: "answer", answer: "per key" })]);
    world.nextSpec = { questions: [question()] };
    world.fail.answerQuestion = [opsErr("the specification is locked by a reviewer")];
    await ask(jarl);
    await jarl.tick();
    const needs = jarl.job("J-1").needs;
    expect(needs.map((n) => n.kind)).toEqual(["question"]);
    expect(world.calls.filter((c) => c.action === "answerQuestion")).toHaveLength(1);
    const r = await jarl.message({ message: "per API key", jobId: "J-1", needId: needs[0]!.id });
    expect(r.reply).toContain("Recorded your answer: per API key");
    await jarl.tick();
    expect(world.calls.filter((c) => c.action === "answerQuestion")).toHaveLength(2);
  });

  it("hands a question back after the retries of its answer run out", async () => {
    const { jarl, world, clock } = setup([startIntent]);
    world.nextSpec = { questions: [question()] };
    world.fail.answerQuestion = [1, 2, 3, 4].map((n) => new Error(`steward down ${n}`));
    await ask(jarl);
    for (let i = 0; i < 5; i++) {
      await jarl.tick();
      clock.at += 200_000;
    }
    expect(jarl.job("J-1").needs.map((n) => n.id)).toEqual(["J-1:question:Q1"]);
    expect(world.calls.filter((c) => c.action === "answerQuestion")).toHaveLength(4);
  });

  it("hands an escalation back when Jarl's retry fails for good", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextRun = { escalations: [escalation()] };
    world.fail.resolveEscalation = [opsErr('"retry" was not applied to the task')];
    await ask(jarl);
    await jarl.tick();
    const [n] = jarl.job("J-1").needs;
    expect(n?.kind).toBe("escalation");
    expect(jarl.job("J-1").needs).toHaveLength(1);
    await jarl.message({ message: "skip it", jobId: "J-1", needId: n!.id });
    expect(world.argsOf<{ decision: string }>("resolveEscalation")).toMatchObject([
      { decision: "skip" },
    ]);
  });

  it.each([
    ["Yes", "No, exempt admins", null, "ask"],
    ["No", "Yes, limit them too", null, "No"],
    ["Yes", "Yes, limit them too", null, /^Yes, limit them too /],
    ["No", "No, exempt admins", null, "ask"],
    ["yes", "Exempt admins", null, "ask"],
    ["yes", null, null, "yes"],
    ["no", null, null, "no"],
  ] as const)(
    "reads a bare %s to a yes/no question (recommended: %s)",
    async (said, rec, _x, want) => {
      const { jarl, world } = setup([startIntent], {}, false);
      world.nextSpec = {
        questions: [
          question({
            text: "Should admins be rate limited too?",
            steward: rec ? ready(rec, 0.9) : unavailable(),
          }),
        ],
      };
      await ask(jarl);
      await jarl.tick();
      const r = await jarl.message({ message: said, jobId: "J-1", needId: "J-1:question:Q1" });
      const [args] = world.argsOf<{ answer: string }>("answerQuestion");
      if (want === "ask") {
        expect(args).toBeUndefined();
        expect(r.reply).toMatch(/Do you mean/);
      } else if (typeof want === "string") expect(args?.answer).toBe(want);
      else expect(args?.answer).toMatch(want);
    },
  );

  it("lets an answer in a job's conversation mention another job", async () => {
    const { jarl, world } = setup([
      startIntent,
      startIntent,
      intent({ intent: "answer", answer: "per API key", jobId: "J-2" }),
    ]);
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await ask(jarl);
    await ask(jarl, "Add more to greet");
    await jarl.tick();
    const r = await jarl.message({
      message: "per API key, the same way J-2 does it",
      jobId: "J-1",
    });
    expect(r.reply).toContain("J-1: Recorded your answer");
    expect(world.argsOf<{ specId: string }>("answerQuestion")).toHaveLength(1);
    expect(jarl.job("J-2").needs).toHaveLength(1);
  });

  it("keeps a decision that names another job from being applied", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextRun = { escalations: [escalation({ steward: unavailable() })] };
    await ask(jarl);
    await ask(jarl, "Add more to greet");
    await jarl.tick();
    const [n] = jarl.job("J-1").needs;
    const r = await jarl.message({ message: "skip it like in J-2", jobId: "J-1", needId: n!.id });
    expect(world.count("resolveEscalation")).toBe(0);
    expect(r.reply).toContain("J-2");
  });

  it("carries on quietly when a person approved while Jarl's approval was on its way", async () => {
    const { jarl, world } = setup([startIntent]);
    const approve = world.approve.bind(world);
    world.approve = async (i) => {
      if (i.kind === "spec") {
        Object.assign(world.spec(i.id)!, { status: "approved", approvedBy: "alice" });
        throw opsErr("this spec was already approved by someone else, not by Jarl");
      }
      return approve(i);
    };
    await ask(jarl);
    await jarl.tick();
    expect(jarl.job("J-1")).toMatchObject({ status: "working", phase: "run" });
    const { events } = await jarl.updates({ jobId: "J-1" });
    expect(events.map((e) => e.type)).not.toContain("needs_you");
  });

  it("says so when the project's data was deleted while reading", async () => {
    const g = gate();
    const llm = provider(startIntent);
    const slow = {
      name: "slow",
      complete: async (req: never) => {
        await g.opened;
        return llm.complete(req);
      },
    } as unknown as LlmProvider;
    const { jarl, db } = setup([], { provider: () => slow });
    const r = jarl.message({ message: "Add one thing", projectId: PROJECT });
    await new Promise((res) => setTimeout(res, 20));
    db.prepare("DELETE FROM jarl_messages").run();
    g.open();
    expect((await r).reply).toContain("data was deleted");
  });

  it("takes need ids of up to 1000 characters", async () => {
    const { jarl } = setup([startIntent]);
    await ask(jarl);
    const long = `J-1:question:${"q".repeat(900)}`;
    const r = await jarl.message({ message: "x", jobId: "J-1", needId: long });
    expect(r.reply).toContain("no longer open");
    await expect(
      jarl.message({ message: "x", jobId: "J-1", needId: "q".repeat(1001) }),
    ).rejects.toMatchObject({ code: "validation_failed" });
    expect(IntentSchema.safeParse({ intent: "answer", needId: long }).success).toBe(true);
  });

  it("asks at once when a read needs the operator, in the operator's words", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    world.readError = opsErr("the plan was withdrawn by its author");
    await jarl.tick();
    const [n] = jarl.job("J-1").needs;
    expect(n?.text).toBe(
      'the plan was withdrawn by its author. Say "try again" once you have dealt with it, or stop the job.',
    );
  });

  it("does not repeat an unconfirmed retry once the task was attempted again", async () => {
    const { jarl, world, restart } = setup([startIntent]);
    world.nextRun = { escalations: [escalation()] };
    world.hold.resolveEscalation = new Promise(() => {});
    await ask(jarl);
    void jarl.tick();
    await expect.poll(() => world.count("resolveEscalation")).toBe(1);
    world.onlyRun().escalations = [escalation({ attempts: 1 })];
    const next = await restart();
    delete world.hold.resolveEscalation;
    await next.tick();
    // Same attempt: the unconfirmed retry is made again with its key.
    expect(world.calls.filter((c) => c.action === "resolveEscalation")).toHaveLength(2);
  });

  it("does not recommend a retry that cannot be made", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextRun = { escalations: [escalation({ canRetry: false })] };
    await ask(jarl);
    await jarl.tick();
    expect(jarl.job("J-1").needs).toMatchObject([{ kind: "escalation", recommendation: null }]);
  });

  it("answers no need of a finished job", async () => {
    const { jarl, world } = setup([startIntent]);
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await ask(jarl);
    await jarl.tick();
    await jarl.stop("J-1", "user");
    const r = await jarl.message({ message: "per key", jobId: "J-1", needId: "J-1:question:Q1" });
    expect(r.reply).toContain("no longer open");
    expect(world.count("answerQuestion")).toBe(0);
  });

  it("records each run Jarl cancelled once", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    // The cancel is accepted but the run keeps running for a while.
    const cancel = world.cancelRun.bind(world);
    world.cancelRun = async (id, reason, key) => {
      await cancel(id, reason, key);
      Object.assign(world.runs.get(id)!, { status: "cancelling", outcome: "running" });
    };
    await jarl.stop("J-1", "user");
    await jarl.tick();
    await jarl.tick();
    // Not "Stopped." while it still runs.
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    const { events } = await jarl.updates({ jobId: "J-1" });
    expect(events.filter((e) => e.type === "run_cancelled")).toHaveLength(0);
    Object.assign(world.onlyRun(), { status: "cancelled", outcome: "ended" });
    await jarl.tick();
    await jarl.tick();
    const later = (await jarl.updates({ jobId: "J-1" })).events;
    expect(later.filter((e) => e.type === "run_cancelled")).toHaveLength(1);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("accounts a read that took too long as a timeout, after 2 minutes by default", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runs: { outcome?: string }[] = [];
    const hanging = {
      name: "slow",
      complete: () => new Promise(() => {}),
    } as unknown as LlmProvider;
    const { jarl } = setup([], { provider: () => hanging, onProviderRun: (r) => runs.push(r) });
    let reply = "";
    void jarl
      .message({ message: "Add one thing", projectId: PROJECT }, 10 * 60_000)
      .then((r) => (reply = r.reply));
    await vi.advanceTimersByTimeAsync(119_000);
    expect(reply).toBe("");
    await vi.advanceTimersByTimeAsync(1_100);
    expect(reply).toMatch(/took too long/);
    expect(runs).toMatchObject([{ outcome: "timeout" }]);
  });

  /** A person chose replan on the job's run; `revised` is the revision, once there is one. */
  function replanned(world: FakeWorld, revised?: Partial<PlanState>) {
    const run = [...world.runs.values()].at(-1)!;
    run.awaitingReplan = true;
    if (!revised) return run;
    const base = [...world.plans.values()][0]!;
    const plan = { ...base, planId: "plan_rev", status: "review", approvedBy: null, ...revised };
    world.plans.set(plan.planId, plan);
    run.revisedPlanId = plan.planId;
    return run;
  }

  it("shows the revised plan's approval while a run waits for it, then starts it", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    const first = jarl.job("J-1").links.planId;
    replanned(world);
    await jarl.tick();
    expect(jarl.job("J-1")).toMatchObject({ summary: "Waiting for a revised plan.", needs: [] });
    replanned(world, {});
    await jarl.tick();
    expect(world.count("approve")).toBe(2);
    const j = jarl.job("J-1");
    expect(j.needs).toMatchObject([{ kind: "plan_approval", id: "J-1:plan_approval:plan_rev" }]);
    expect(j.links.planId).toBe("plan_rev");
    expect(first).not.toBe("plan_rev");
    // A person approved the revision: Jarl starts its run, once.
    Object.assign(world.plans.get("plan_rev")!, { status: "approved", approvedBy: "alice" });
    await jarl.tick();
    await jarl.tick();
    expect(world.argsOf<{ planId: string }>("startRun").map((x) => x.planId)).toEqual([
      first,
      "plan_rev",
    ]);
    expect(world.calls.filter((c) => c.action === "startRun")).toHaveLength(2);
    // Replanned again, with no newer revision yet.
    replanned(world);
    await jarl.tick();
    expect(jarl.job("J-1")).toMatchObject({ summary: "Waiting for a revised plan.", needs: [] });
    expect(world.count("startRun")).toBe(2);
  });

  it("does not start a second run when Sindri started the revision's run first", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    replanned(world, { status: "approved", approvedBy: "alice" });
    const theirs = await world.startRun("plan_rev", "sindri-own");
    await jarl.tick();
    expect(world.count("startRun")).toBe(2);
    expect(jarl.job("J-1").links).toMatchObject({ planId: "plan_rev", executionId: theirs });
  });

  it("keeps trying to start the revision's run when its start fails", async () => {
    const { jarl, world, clock } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    replanned(world, { status: "approved", approvedBy: "alice" });
    world.fail.startRun = [new Error("mission creation failed")];
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe("Trying again soon: mission creation failed");
    clock.at += 10_000;
    await jarl.tick();
    expect(world.count("startRun")).toBe(2);
  });

  it("starts the revision's run with the plan's run key, once across a restart", async () => {
    const { jarl, world, restart } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    replanned(world, { status: "approved", approvedBy: "alice" });
    world.hold.startRun = new Promise(() => {});
    void jarl.tick();
    await expect.poll(() => world.count("startRun")).toBe(2);
    expect(world.argsOf<{ key: string }>("startRun")[1]!.key).toBe("J-1:run:plan_rev");
    const next = await restart();
    delete world.hold.startRun;
    await next.tick();
    expect(world.count("startRun")).toBe(2);
    expect(world.argsOf<{ key: string }>("startRun").map((x) => x.key)).toEqual([
      expect.stringMatching(/^J-1:run:plan_/),
      "J-1:run:plan_rev",
    ]);
    expect(next.job("J-1").links.executionId).toBe([...world.runs.keys()].at(-1));
  });

  it("tries the revision's start again after Sindri cancelled the old run for it", async () => {
    const { jarl, world, clock } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    const old = replanned(world, { status: "approved", approvedBy: "alice" });
    old.status = "replan_requested";
    const real = world.startRun.bind(world);
    world.startRun = (planId: string, key: string) => {
      world.calls.push({ action: "startRun", args: { planId, key } });
      // Creating the revision's run cancels the old one first; then Mimir fails.
      Object.assign(old, { status: "cancelled", outcome: "running" });
      return Promise.reject(new Error("Mimir is not reachable"));
    };
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe("Trying again soon: Mimir is not reachable");
    world.startRun = real;
    clock.at += 10_000;
    await jarl.tick();
    expect(world.count("startRun")).toBe(2);
    expect(jarl.job("J-1").links.executionId).toBe([...world.runs.keys()].at(-1));
  });

  it("cancels the revision's run when stopped while it is being started", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    replanned(world, { status: "approved", approvedBy: "alice" });
    const g = gate();
    world.hold.startRun = g.opened;
    const ticking = jarl.tick();
    await expect.poll(() => world.count("startRun")).toBe(2);
    const find = world.findRun.bind(world);
    world.findRun = () => null;
    await jarl.stop("J-1", "user");
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    world.findRun = find;
    g.open();
    await ticking;
    await jarl.tick();
    expect([...world.runs.values()].filter((r) => r.outcome === "running")).toEqual([]);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("after a restart cancels a revision's run whose start a stop interrupted", async () => {
    const { jarl, world, restart } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    replanned(world, { status: "approved", approvedBy: "alice" });
    world.hold.startRun = new Promise(() => {});
    void jarl.tick();
    await expect.poll(() => world.count("startRun")).toBe(2);
    await jarl.stop("J-1", "user");
    const next = await restart();
    await next.tick();
    expect([...world.runs.values()].filter((r) => r.outcome === "running")).toEqual([]);
    expect(next.job("J-1").summary).toBe("Stopped.");
  });

  it("starts no revision's run once stopped", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    replanned(world, { status: "approved", approvedBy: "alice" });
    await jarl.stop("J-1", "user");
    await jarl.tick();
    expect(world.calls.filter((c) => c.action === "startRun")).toHaveLength(1);
  });
});

describe("round 4", () => {
  const REFUSED = "Mimir is not reachable";

  /** A job whose approved revision could not be started: Sindri cancelled the old run for it. */
  async function refused(failures = 1) {
    const s = setup([startIntent]);
    const { jarl, world } = s;
    await ask(jarl);
    await jarl.tick();
    const old = world.onlyRun();
    const plan = { ...[...world.plans.values()][0]!, planId: "plan_rev", approvedBy: "alice" };
    world.plans.set("plan_rev", { ...plan, status: "approved" });
    Object.assign(old, {
      awaitingReplan: true,
      revisedPlanId: "plan_rev",
      status: "cancelled",
      outcome: "running",
    });
    world.fail.startRun = Array.from({ length: failures }, () => new Error(REFUSED));
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe(`Trying again soon: ${REFUSED}`);
    return { ...s, old };
  }
  /** A run that follows `old`, as the world shows it once it exists. */
  function follow(world: FakeWorld, old: RunState, executionId: string) {
    const run: RunState = {
      ...old,
      executionId,
      status: "running",
      outcome: "running",
      awaitingReplan: false,
      startInFlight: false,
    };
    world.runs.set(executionId, run);
    world.runs.set(old.executionId, run);
    return run;
  }
  const starts = (world: FakeWorld) => world.calls.filter((c) => c.action === "startRun").length;

  it("keeps a job whose revision never starts, and try again starts it", async () => {
    const { jarl, world, clock, old } = await refused(4);
    for (let i = 0; i < 6; i++) {
      clock.at += 130_000;
      // Ten minutes after the cancel the world calls the old run ended.
      if (i === 3) old.outcome = "ended";
      await jarl.tick();
    }
    const j = jarl.job("J-1");
    expect(j).toMatchObject({ status: "needs_you", finishedAt: null });
    expect(j.needs).toMatchObject([{ kind: "problem" }]);
    expect(j.needs[0]!.text).toContain(REFUSED);
    expect(starts(world)).toBe(5);
    await jarl.message({ message: "try again", jobId: "J-1", needId: j.needs[0]!.id });
    await jarl.tick();
    expect(world.count("startRun")).toBe(2);
    expect(jarl.job("J-1")).toMatchObject({ status: "working", needs: [] });
    expect(jarl.job("J-1").links.executionId).not.toBe(old.executionId);
  });

  it("starts the revision after a restart long after the old run was cancelled", async () => {
    const { world, clock, old, restart } = await refused();
    const next = await restart();
    clock.at += 11 * 60_000;
    old.outcome = "ended";
    await next.tick();
    expect(world.count("startRun")).toBe(2);
    expect(next.job("J-1")).toMatchObject({ status: "working", links: { planId: "plan_rev" } });
  });

  it("still fails a job whose run ended with no revision to start", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    Object.assign(world.onlyRun(), { status: "cancelled", outcome: "ended", awaitingReplan: true });
    await jarl.tick();
    expect(jarl.job("J-1")).toMatchObject({ status: "failed", summary: "The run was cancelled." });
  });

  it("leaves alone the run a person starts after the stop", async () => {
    const { jarl, world, old } = await refused();
    await jarl.stop("J-1", "user");
    expect(jarl.job("J-1").summary).toBe("Stopped.");
    follow(world, old, "exe_person");
    await jarl.tick();
    expect(world.count("cancelRun")).toBe(0);
  });

  it.each([
    ["seen while it starts", true],
    ["first seen running", false],
  ])("leaves it alone also when the stop's first cancel failed: %s", async (_name, between) => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    const old = world.onlyRun();
    world.fail.cancelRun = [new Error(REFUSED)];
    await jarl.stop("J-1", "user");
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    // The person revises the plan and starts it: that start is not the job's.
    Object.assign(old, { status: "cancelled", outcome: "running", startInFlight: true });
    if (between) await jarl.tick();
    follow(world, old, "exe_person");
    await jarl.tick();
    expect(world.count("cancelRun")).toBe(0);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("repeats a failed cancel of the job's own run", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    world.fail.cancelRun = [new Error(REFUSED)];
    await jarl.stop("J-1", "user");
    await jarl.tick();
    expect(world.count("cancelRun")).toBe(1);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("cancels the run of a start a restart interrupted, once it appears", async () => {
    const { jarl, world, old, clock, restart } = await refused();
    world.startRun = (planId: string, key: string) => {
      world.calls.push({ action: "startRun", args: { planId, key } });
      old.startInFlight = true;
      return new Promise(() => {});
    };
    clock.at += 10_000;
    void jarl.tick();
    await expect.poll(() => starts(world)).toBe(3);
    await jarl.stop("J-1", "user");
    const next = await restart();
    await next.tick();
    expect(next.job("J-1").summary).toBe(CANCELLING);
    const mine = follow(world, old, "exe_jarl");
    await next.tick();
    expect(mine).toMatchObject({ status: "cancelled", outcome: "ended" });
    expect(next.job("J-1").summary).toBe("Stopped.");
  });
});

describe("round 5", () => {
  /** A job whose first start was refused, so it has no run, and may have one all the same. */
  async function refusedFirst() {
    const s = setup([startIntent]);
    s.world.fail.startRun = [new Error("Mimir is not reachable")];
    await ask(s.jarl);
    await s.jarl.tick();
    const { planId, executionId } = s.jarl.job("J-1").links;
    expect(executionId).toBeNull();
    return { ...s, planId: planId! };
  }
  const running = (world: FakeWorld) =>
    [...world.runs.values()].filter((r) => r.outcome === "running");
  const endings = async (jarl: Jarl) =>
    (await jarl.updates({ jobId: "J-1" })).events
      .filter((e) => /^run_(cancelled|finished)$/.test(e.type))
      .map((e) => e.text);

  it("cancels the run of a person's start that was on its way at the stop", async () => {
    const { jarl, world, planId } = await refusedFirst();
    const asked: string[] = [];
    let pending = true;
    world.startPending = (id) => {
      asked.push(id);
      return pending;
    };
    await jarl.stop("J-1", "user");
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    expect(new Set(asked)).toEqual(new Set([planId]));
    await world.startRun(planId, "person");
    pending = false;
    await jarl.tick();
    expect(running(world)).toEqual([]);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
    expect(await endings(jarl)).toEqual(["Cancelled the run."]);
  });

  it("leaves alone a run of the same plan started after the stop", async () => {
    const { jarl, world, planId } = await refusedFirst();
    let pending = false;
    world.startPending = () => pending;
    await jarl.stop("J-1", "user");
    expect(jarl.job("J-1").summary).toBe("Stopped.");
    pending = true;
    await jarl.tick();
    await world.startRun(planId, "person");
    pending = false;
    await jarl.tick();
    expect(running(world)).toHaveLength(1);
    expect(jarl.job("J-1").links.executionId).toBeNull();
  });

  it("stops waiting when the start on its way comes to nothing", async () => {
    const { jarl, world, planId } = await refusedFirst();
    let pending = true;
    world.startPending = () => pending;
    await jarl.stop("J-1", "user");
    pending = false;
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe("Stopped.");
    await world.startRun(planId, "person");
    await jarl.tick();
    expect(running(world)).toHaveLength(1);
  });

  it("does not say it cancelled a run that finished first", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    // It finishes while the cancel is on its way, which then has nothing to do.
    world.cancelRun = async (id) => world.deliver(id);
    await jarl.stop("J-1", "user");
    await jarl.tick();
    expect(await endings(jarl)).toEqual([
      "The run had already finished, so nothing was cancelled.",
    ]);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it.each([
    ["cancelled", "Cancelled the run."],
    ["verified", "The run had already finished, so nothing was cancelled."],
  ])("says how a run ended that went on after the cancel: %s", async (status, text) => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    const run = world.onlyRun();
    world.cancelRun = async () => {
      run.status = "settling";
    };
    await jarl.stop("J-1", "user");
    expect(await endings(jarl)).toEqual([]);
    Object.assign(run, { status, outcome: status === "cancelled" ? "ended" : "delivered" });
    await jarl.tick();
    expect(await endings(jarl)).toEqual([text]);
  });

  it.each([
    ["cancelled", []],
    ["verified", ["The run had already finished, so nothing was cancelled."]],
  ])("claims nothing for a cancel that failed before the run was %s", async (status, texts) => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    world.fail.cancelRun = [new Error("Mimir is not reachable")];
    await jarl.stop("J-1", "user");
    const outcome = status === "cancelled" ? "ended" : "delivered";
    Object.assign(world.onlyRun(), { status, outcome });
    await jarl.tick();
    expect(await endings(jarl)).toEqual(texts);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("says nothing of a run that had finished before the stop", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    world.deliver();
    await jarl.stop("J-1", "user");
    expect(await endings(jarl)).toEqual([]);
    expect(world.count("cancelRun")).toBe(0);
  });

  it("says once how a run ended while another start is awaited", async () => {
    const { jarl, world } = setup([startIntent]);
    await ask(jarl);
    await jarl.tick();
    world.onlyRun().startInFlight = true;
    await jarl.stop("J-1", "user");
    await jarl.tick();
    await jarl.tick();
    expect(jarl.job("J-1").summary).toBe(CANCELLING);
    expect(await endings(jarl)).toEqual(["Cancelled the run."]);
  });
});
