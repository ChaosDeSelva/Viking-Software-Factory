import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeResponse, LlmProvider } from "@sindri/director";
import { openKnowledge } from "@sindri/knowledge";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  escalation,
  FakeWorld,
  gate,
  intent,
  OTHER,
  PROJECT,
  provider,
  question,
  ready,
  startIntent,
  testDb,
  unavailable,
  waiting,
} from "./fakes.js";
import { Jarl, JarlBusyError, type JarlOptions } from "./jarl.js";
import { JarlStore } from "./store.js";

const open: Jarl[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const j of open.splice(0)) await j.close(0);
});

const HOUR = 3_600_000;
const never = new Promise<never>(() => {});

function setup(...script: FakeResponse[]) {
  const db = testDb();
  const world = new FakeWorld();
  const llm = provider(...script);
  const clock = { at: Date.parse("2026-03-01T00:00:00Z") };
  const make = (more: Partial<JarlOptions> = {}) => {
    const j = new Jarl({ db, world, provider: () => llm, now: () => new Date(clock.at), ...more });
    open.push(j);
    return j;
  };
  const jarl = make();
  jarl.grant(PROJECT, "alice");
  return { db, world, llm, clock, jarl, make };
}
const start = (j: Jarl, projectId = PROJECT) => j.message({ message: "Add limits", projectId });
const events = async (j: Jarl, jobId = "J-1") => (await j.updates({ jobId })).events;
const answers = (answer: string, more = {}) => intent({ intent: "answer", answer, ...more });
const called = (world: FakeWorld, action: string) =>
  world.calls.filter((c) => c.action === action).length;

describe("stopping never leaves a run going", () => {
  it("when the start failed after creating it, and the stop came during the backoff", async () => {
    const { jarl, world } = setup();
    world.hold.startRun = Promise.reject(new Error("response timed out"));
    world.hold.startRun.catch(() => {});
    await start(jarl);
    await jarl.tick();
    await jarl.stop("J-1", "user");
    expect(world.onlyRun().outcome).toBe("ended");
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("when a start in flight creates it after the stop, and then fails", async () => {
    const { jarl, world } = setup();
    const g = gate();
    const real = world.startRun.bind(world);
    let asked = 0;
    world.startRun = async (planId, key) => {
      asked++;
      await g.opened;
      await real(planId, key);
      throw new Error("response timed out");
    };
    await start(jarl);
    const tick = jarl.tick();
    await expect.poll(() => asked).toBe(1);
    const stopped = await jarl.stop("J-1", "user");
    expect(stopped.summary).toBe("Stopped; its run is still being cancelled.");
    // Nothing to find yet, but the start is still on its way: a tick must not give up on it.
    void jarl.tick();
    g.open();
    await tick;
    await jarl.tick();
    expect(world.onlyRun().outcome).toBe("ended");
    expect(jarl.job("J-1")).toMatchObject({ status: "stopped", summary: "Stopped." });
  });

  it("without ever starting one that a crash prevented", async () => {
    const { jarl, world, make } = setup();
    const real = world.startRun.bind(world);
    let asked = 0;
    world.startRun = () => {
      asked++;
      return never;
    };
    await start(jarl);
    void jarl.tick();
    await expect.poll(() => asked).toBe(1);
    await jarl.stop("J-1", "user");
    await jarl.close(0);
    world.startRun = real;
    const next = make();
    await next.tick();
    expect(world.count("startRun")).toBe(0);
    expect(next.job("J-1").summary).toBe("Stopped.");
  });

  it("and says once that cancelling fails, and when it worked", async () => {
    const { jarl, world, clock } = setup(startIntent, intent({ intent: "stop", jobId: "J-1" }));
    await start(jarl);
    await jarl.tick();
    world.fail.cancelRun = Array.from({ length: 4 }, () => new Error("Mimir down"));
    const r = await jarl.message({ message: "stop J-1" });
    expect(r.reply).toContain("still being cancelled");
    for (let i = 0; i < 3; i++) {
      clock.at += HOUR;
      await jarl.tick();
    }
    expect(jarl.job("J-1").summary).toBe("Stopped; its run is still being cancelled.");
    const types = async () => (await events(jarl)).map((e) => e.type).slice(-3);
    expect((await types()).filter((t) => t === "cancel_failed")).toHaveLength(1);
    await jarl.tick();
    await jarl.tick();
    expect(await types()).toEqual(["stopped", "cancel_failed", "run_cancelled"]);
    expect(jarl.job("J-1").summary).toBe("Stopped.");
  });

  it("cancels the newer run when the job's run was replaced", async () => {
    const { jarl, world } = setup();
    await start(jarl);
    await jarl.tick();
    const old = world.onlyRun();
    world.runs.set("exe_new", { ...old, executionId: "exe_new" });
    const run = world.run.bind(world);
    world.run = (id) => run(id === old.executionId ? "exe_new" : id);
    await jarl.stop("J-1", "user");
    expect(world.argsOf("cancelRun")).toMatchObject([{ executionId: "exe_new" }]);
  });
});

describe("a message about a known project", () => {
  const blocked = async (...script: FakeResponse[]) => {
    const s = setup(startIntent, ...script);
    s.world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await start(s.jarl);
    await s.jarl.tick();
    return s;
  };

  it.each([
    ["an implied answer", answers("use Redis"), "use Redis"],
    ["a chosen job", answers("use Redis", { jobId: "J-1" }), "use Redis"],
    ["a chosen need", answers("use Redis", { needId: "J-1:question:Q1" }), "use Redis"],
    ["an implied stop", intent({ intent: "stop" }), "stop it"],
    ["a chosen stop", intent({ intent: "stop", jobId: "J-1" }), "stop it"],
    ["a similar id", intent({ intent: "stop", jobId: "J-1" }), "stop J-12"],
  ])("does not touch another project's job: %s", async (_name, output, message) => {
    const { jarl, world } = await blocked(output);
    const r = await jarl.message({ message, projectId: OTHER });
    expect(r.job).toBeNull();
    expect(world.count("answerQuestion")).toBe(0);
    expect(jarl.job("J-1").status).toBe("needs_you");
  });

  it.each([
    ["answer", answers("use Redis", { jobId: "J-1" }), "use Redis for j-1"],
    ["stop", intent({ intent: "stop", jobId: "J-1" }), "stop J-1."],
  ])("reaches a job elsewhere when the operator names it: %s", async (_name, output, message) => {
    const { jarl } = await blocked(output);
    expect((await jarl.message({ message, projectId: OTHER })).job?.id).toBe("J-1");
  });

  it("implies the one job of its own project", async () => {
    const { jarl } = await blocked(startIntent, intent({ intent: "stop" }));
    await start(jarl, OTHER);
    expect((await jarl.message({ message: "stop it", projectId: OTHER })).job?.id).toBe("J-2");
    expect(jarl.job("J-1").status).toBe("needs_you");
  });
});

describe("a run that was replaced by a newer one", () => {
  async function replaced(...script: FakeResponse[]) {
    const s = setup(startIntent, ...script);
    s.world.nextRun = { escalations: [escalation()] };
    await start(s.jarl);
    await s.jarl.tick();
    const old = s.world.onlyRun();
    const run = s.world.run.bind(s.world);
    s.world.runs.set("exe_new", { ...old, executionId: "exe_new", escalations: [escalation()] });
    s.world.run = (id) => run(id === old.executionId ? "exe_new" : id);
    return s;
  }

  it("is followed, and spends no second automatic retry on the same plan task", async () => {
    const { jarl, world } = await replaced();
    expect(world.count("resolveEscalation")).toBe(1);
    await jarl.tick();
    expect(jarl.job("J-1").links.executionId).toBe("exe_new");
    expect(world.count("resolveEscalation")).toBe(1);
    expect(jarl.job("J-1").needs).toMatchObject([
      { kind: "escalation", id: "J-1:escalation:exe_new:T1:1" },
    ]);
  });

  it("gets the operator's decision from chat", async () => {
    const { jarl, world } = await replaced(answers("skip"));
    world.runs.get("exe_new")!.escalations = [escalation({ steward: unavailable() })];
    const r = await jarl.message({ message: "skip it" });
    expect(r.job?.id).toBe("J-1");
    expect(world.argsOf("resolveEscalation")[1]).toMatchObject({
      executionId: "exe_new",
      decision: "skip",
    });
  });
});

describe("flagged work", () => {
  it("is never answered automatically", async () => {
    const { jarl, world } = setup();
    world.nextSpec = { flagged: true, questions: [question()] };
    await start(jarl);
    await jarl.tick();
    expect(called(world, "answerQuestion")).toBe(0);
    const [n] = jarl.job("J-1").needs;
    expect(n).toMatchObject({ kind: "question", recommendation: "per IP" });
    expect(n!.text).toMatch(/suspicious instructions/);
  });

  it("is never retried automatically", async () => {
    const { jarl, world } = setup();
    world.nextPlan = { flagged: true, status: "approved" };
    world.nextRun = { escalations: [escalation()] };
    await start(jarl);
    await jarl.tick();
    expect(called(world, "resolveEscalation")).toBe(0);
    const [n] = jarl.job("J-1").needs;
    expect(n!.kind).toBe("escalation");
    expect(n!.text).toMatch(/suspicious instructions/);
  });
});

describe("who approved", () => {
  it("is the recorded approver, even when Jarl had meant to approve", async () => {
    const { jarl, world, make } = setup();
    const real = world.approve.bind(world);
    let asked = 0;
    world.approve = () => {
      asked++;
      return never;
    };
    await start(jarl);
    void jarl.tick();
    await expect.poll(() => asked).toBe(1);
    await jarl.close(0);
    world.approve = real;
    Object.assign([...world.specs.values()][0]!, { status: "approved", approvedBy: "alice" });
    const next = make();
    await next.tick();
    const approved = (await events(next)).filter((e) => e.type === "spec_approved");
    expect(approved).toMatchObject([{ actor: "user", reason: null, confidence: null }]);
  });
});

describe("a decision needs the operator's own words", () => {
  it.each([
    ["skip", "how is it going?", unavailable()],
    ["abort", "don't abort it", unavailable()],
    ["skip", "should I skip it?", unavailable()],
    ["skip", "skip it or abort", unavailable()],
    ["replan", "yes", ready("skip", 0.9)],
    ["skip", "yes, but how is it going", ready("skip", 0.9)],
    ["retry", "what happened there", unavailable()],
    ["retry", "do not retry", unavailable()],
  ])("%s is not read into %j", async (answer, message, steward) => {
    const { jarl, world } = setup(startIntent, answers(answer));
    world.nextRun = { escalations: [escalation({ steward })] };
    await start(jarl);
    await jarl.tick();
    const r = await jarl.message({ message });
    expect(called(world, "resolveEscalation")).toBe(0);
    expect(r.reply).toMatch(/retry, skip, replan or abort/);
  });

  it.each([
    ["skip", "Skip it, please", unavailable()],
    ["replan", "let's re-plan this", unavailable()],
    ["abort", "abort", unavailable()],
    ["retry", "can you try again?", unavailable()],
    ["retry", "don't skip it, retry", unavailable()],
    ["skip", "yes, go ahead", ready("skip", 0.9)],
  ])("%s is taken from %j", async (decision, message, steward) => {
    const { jarl, world } = setup(startIntent, answers(decision));
    world.nextRun = { escalations: [escalation({ steward })] };
    await start(jarl);
    await jarl.tick();
    await jarl.message({ message });
    expect(world.argsOf("resolveEscalation")).toMatchObject([{ decision, actor: "user" }]);
  });

  it("also to repeat a failing step", async () => {
    const { jarl, world, clock } = setup(startIntent, answers("try again"), answers("try again"));
    world.fail.draftSpec = Array.from({ length: 4 }, () => new Error("down"));
    await start(jarl);
    for (let i = 0; i < 4; i++) {
      await jarl.tick();
      clock.at += HOUR;
    }
    expect((await jarl.message({ message: "what is wrong?" })).reply).toContain("try again");
    expect(jarl.job("J-1").status).toBe("needs_you");
    await jarl.message({ message: "yes please" });
    expect(jarl.job("J-1").status).toBe("working");
  });
});

describe("replies", () => {
  it("never repeat what the model claims", async () => {
    const claim = "Done: I signed off the spec and the run is live.";
    const { jarl } = setup(
      startIntent,
      intent({ intent: "clarify", reply: claim }),
      intent({ intent: "clarify", reply: claim }),
      intent({ intent: "start", title: "Approved and deployed" }),
    );
    await start(jarl);
    expect((await jarl.message({ message: "please sign off the spec" })).reply).toContain(
      "Approvals and grants are made in Heimdall",
    );
    const unclear = await jarl.message({ message: "hmm" });
    expect(unclear.reply).not.toContain("live");
    expect(unclear.reply).toContain("J-1");
    const started = await jarl.message({ message: "Add a page", projectId: PROJECT });
    expect(started.reply).not.toContain("deployed");
    expect(started.job?.title).toBe("Add a page");
  });

  it("come with their message on a job's cursor, once", async () => {
    const { jarl, world, make } = setup();
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await start(jarl);
    await jarl.tick();
    const g = gate();
    const llm = provider(answers("per key"));
    const slow: LlmProvider = {
      name: "slow",
      complete: async (req) => {
        await g.opened;
        return llm.complete(req);
      },
    };
    const j = make({ provider: () => slow });
    const sent = j.message({ message: "per key" });
    const { cursor } = await j.updates({ jobId: "J-1" });
    g.open();
    await sent;
    const u = await j.updates({ jobId: "J-1", after: cursor });
    expect(u.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "per key"],
      ["jarl", expect.stringContaining("per key")],
    ]);
    expect((await j.updates({ jobId: "J-1", after: u.cursor })).messages).toEqual([]);
    const all = (await j.updates({ jobId: "J-1" })).messages.map((m) => m.seq);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(4);
  });
});

describe("a message replayed after a crash", () => {
  it("stops the job it meant, not the one open now", async () => {
    const { jarl, world, make } = setup(startIntent, intent({ intent: "stop" }), startIntent);
    await start(jarl);
    await jarl.tick();
    world.hold.cancelRun = never;
    void jarl.message({ message: "stop it" }, 1);
    await expect.poll(() => world.count("cancelRun")).toBe(1);
    await start(jarl, OTHER);
    await jarl.close(0);
    delete world.hold.cancelRun;
    const next = make();
    await next.tick();
    expect(next.job("J-1").status).toBe("stopped");
    expect(next.job("J-2").finishedAt).toBeNull();
    const { messages } = await next.updates({});
    expect(messages.at(-1)!.text).toContain("Stopped J-1");
  });
});

describe("the sender's key", () => {
  const send = (j: Jarl, key: string, wait?: number) =>
    j.message({ message: "Add limits", projectId: PROJECT, key }, wait);

  it("returns the first reply and acts once", async () => {
    const { jarl, llm } = setup();
    const [a, b] = await Promise.all([send(jarl, "k1"), send(jarl, "k1")]);
    const c = await send(jarl, "k1");
    for (const r of [b, c]) expect(r).toMatchObject({ messageSeq: a.messageSeq, reply: a.reply });
    expect(jarl.jobs()).toHaveLength(1);
    expect(llm.calls).toHaveLength(1);
    expect((await jarl.updates({})).messages).toHaveLength(2);
    expect((await send(jarl, "k2")).job?.id).toBe("J-2");
  });

  it("finds its message again after a crash", async () => {
    const { jarl, llm, make } = setup();
    const stuck = make({ provider: () => ({ name: "stuck", complete: () => never }) });
    const first = await send(stuck, "k1", 1);
    expect(first.done).toBe(false);
    await stuck.close(0);
    await jarl.close(0);
    const again = await send(make(), "k1");
    expect(again).toMatchObject({ done: true, messageSeq: first.messageSeq, job: { id: "J-1" } });
    expect(llm.calls).toHaveLength(1);
  });
});

describe("guards the first suite did not cover", () => {
  it("holds the cap for messages read in different lanes", async () => {
    const { jarl } = setup();
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        jarl.message(i % 2 ? { message: "Add to alpha" } : { message: "Add", projectId: PROJECT }),
      ),
    );
    expect(replies.filter((r) => r.job)).toHaveLength(3);
    expect(jarl.jobs({ open: true })).toHaveLength(3);
  });

  it("makes a chat decision in the job's lane, and looks the need up again there", async () => {
    const skip = answers("skip");
    const { jarl, world } = setup(startIntent, skip, skip);
    const g = gate();
    world.hold.resolveEscalation = g.opened;
    world.nextRun = {
      escalations: [escalation(), escalation({ planTaskId: "T2", steward: unavailable() })],
    };
    await start(jarl);
    const tick = jarl.tick();
    await expect.poll(() => called(world, "resolveEscalation")).toBe(1);
    const first = jarl.message({ message: "skip it" });
    const second = jarl.message({ message: "skip it", projectId: PROJECT });
    await new Promise((r) => setTimeout(r, 20));
    expect(called(world, "resolveEscalation")).toBe(1);
    g.open();
    await tick;
    const replies = [(await first).reply, (await second).reply];
    expect(called(world, "resolveEscalation")).toBe(2);
    expect(replies.filter((r) => r.includes("no longer open"))).toHaveLength(1);
  });

  it("retries a failing step by itself after its backoff", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
    const { world, make } = setup();
    const jarl = make({ now: () => new Date(), tickMs: HOUR });
    jarl.grant(PROJECT, "alice");
    world.fail.draftSpec = [new Error("down")];
    jarl.start();
    await start(jarl);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(called(world, "draftSpec")).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(called(world, "draftSpec")).toBe(2);
  });

  it("pages past 200 without a gap or a repeat", async () => {
    const { jarl, db } = setup();
    await start(jarl);
    const store = new JarlStore(db);
    for (let i = 0; i < 450; i++) store.event("J-1", { type: "x", text: String(i), actor: "jarl" });
    for (const jobId of ["J-1", undefined]) {
      const seen: number[] = [];
      for (let after = 0; ;) {
        const u = await jarl.updates({ after, ...(jobId ? { jobId } : {}) });
        if (!u.events.length && !u.messages.length) break;
        seen.push(...[...u.events, ...u.messages].map((x) => x.seq));
        after = u.cursor;
      }
      expect(seen).toHaveLength(453);
      expect(new Set(seen).size).toBe(453);
    }
  });

  it("treats a cursor from the future as the end", async () => {
    const { jarl } = setup();
    await start(jarl);
    const { cursor } = await jarl.updates({});
    const poll = jarl.updates({ after: 1_000_000, waitMs: 2_000 });
    await jarl.stop("J-1", "user");
    const u = await poll;
    expect(u.events.map((e) => e.type)).toEqual(["stopped"]);
    expect(u.cursor).toBe(cursor + 1);
  });

  it("ticks once for nudges close together", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { make } = setup();
    const jarl = make({ tickMs: HOUR });
    jarl.start();
    const tick = vi.spyOn(jarl, "tick");
    for (let i = 0; i < 3; i++) jarl.nudge();
    await vi.advanceTimersByTimeAsync(300);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("follows a new version of the plan", async () => {
    const { jarl, world } = setup();
    world.nextPlan = { approval: waiting };
    await start(jarl);
    await jarl.tick();
    const old = [...world.plans.values()][0]!;
    const plan = world.plan.bind(world);
    world.plans.set("plan_new", { ...old, planId: "plan_new", approval: ready("approve") });
    world.plan = (id) => plan(id === old.planId ? "plan_new" : id);
    await jarl.tick();
    expect(world.argsOf("approve")[1]).toMatchObject({ kind: "plan", id: "plan_new" });
    expect(world.argsOf("startRun")).toMatchObject([{ planId: "plan_new" }]);
    expect(jarl.job("J-1").links.planId).toBe("plan_new");
  });

  it("ends a wait that is not a number", async () => {
    const { jarl } = setup();
    const poll = jarl.updates({ waitMs: Number.NaN }).then(() => "ended");
    const late = new Promise((r) => setTimeout(() => r("looping"), 300));
    expect(await Promise.race([poll, late])).toBe("ended");
  });

  it("polls through indexes", () => {
    const { db } = setup();
    const store = new JarlStore(db);
    const seen: string[] = [];
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      seen.push(sql);
      return prepare(sql);
    });
    store.dueJobs();
    store.after(0, "J-1");
    store.recentMessages(9, "J-1", 5);
    store.latestGrant(PROJECT);
    vi.restoreAllMocks();
    const plans = seen
      .filter((sql) => sql.startsWith("SELECT") && !sql.includes("jarl_counters"))
      .map((sql) =>
        (
          db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...Array.from({ length: sql.split("?").length - 1 }, () => 1)) as {
            detail: string;
          }[]
        )
          .map((r) => r.detail)
          .join("; "),
      );
    expect(plans).toHaveLength(5);
    for (const plan of plans) {
      expect(plan).toMatch(/INDEX jarl_/);
      expect(plan).not.toContain("TEMP B-TREE");
    }
  });
});

describe("many messages at once", () => {
  /** A provider that holds every call until `release`, and knows how many ran together. */
  function held() {
    const g = gate();
    const inner = provider();
    const seen = { now: 0, peak: 0, calls: 0 };
    const llm: LlmProvider = {
      name: "held",
      complete: async (req) => {
        seen.calls++;
        seen.peak = Math.max(seen.peak, ++seen.now);
        await g.opened;
        seen.now--;
        return inner.complete(req);
      },
    };
    return { llm, seen, release: g.open };
  }

  it("reads one at a time per project, however its path is written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jarl-"));
    try {
      const { make, world } = setup();
      const h = held();
      world.list[0]!.repoPath = dir;
      const jarl = make({ provider: () => h.llm });
      const sent = [
        ...Array.from({ length: 12 }, (_, i) => ({ projectPath: dir + "/".repeat(i) })),
        { projectId: PROJECT },
      ].map((where) => jarl.message({ message: "Add limits", ...where }));
      await expect.poll(() => h.seen.calls).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 20));
      expect(h.seen.calls).toBe(1);
      h.release();
      await Promise.all(sent);
      expect(h.seen).toMatchObject({ calls: 13, peak: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("shares one lane between messages that match no project", async () => {
    const { make } = setup();
    const h = held();
    const jarl = make({ provider: () => h.llm });
    const sent = Array.from({ length: 8 }, (_, i) =>
      jarl.message({ message: "hi", projectPath: `/nowhere/${i}` }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(h.seen.calls).toBe(1);
    h.release();
    await Promise.all(sent);
  });

  it("refuses more than 20 waiting per project before storing them, and frees their key", async () => {
    const { make } = setup();
    const h = held();
    const jarl = make({ provider: () => h.llm });
    const send = (key: string, projectId = PROJECT) =>
      jarl.message({ message: "Add limits", projectId, key });
    const sent = Array.from({ length: 20 }, (_, i) => send(`k${i}`));
    await expect(send("late")).rejects.toThrow(JarlBusyError);
    await expect(send("late")).rejects.toThrow(/20 messages .* waiting/);
    expect((await jarl.updates({})).messages).toHaveLength(20);
    // A message that is already stored is still found, and another project is not held up.
    const again = send("k3");
    const other = send("o1", OTHER);
    h.release();
    expect((await again).messageSeq).toBe(4);
    expect((await other).job?.id).toBeDefined();
    await Promise.all(sent);
    expect((await send("late")).done).toBe(true);
  });

  it("refuses more than 50 waiting overall", async () => {
    const { make, world, db } = setup();
    db.prepare(
      `INSERT INTO projects (id, name, repo_path, created_at, updated_at)
       VALUES ('prj_3', 'gamma', '/repos/gamma', '', '')`,
    ).run();
    world.list.push({ id: "prj_3", name: "gamma", repoPath: "/repos/gamma" });
    const h = held();
    const jarl = make({ provider: () => h.llm });
    const sent = [
      ...Array(20).fill(PROJECT),
      ...Array(20).fill(OTHER),
      ...Array(10).fill("prj_3"),
    ].map((projectId: string) => jarl.message({ message: "Add limits", projectId }));
    await expect(jarl.message({ message: "hi" })).rejects.toThrow(/50 messages/);
    h.release();
    await Promise.all(sent);
    expect((await jarl.message({ message: "hi" })).done).toBe(true);
  });
});

describe("messages that match no project", () => {
  const unmatched = (jarl: Jarl) => jarl.message({ message: "Add limits" });

  it("go when any project is purged, also while they are being read", async () => {
    const { db, jarl, make } = setup();
    await unmatched(jarl);
    await start(jarl);
    const g = gate();
    const inner = provider();
    let asked = 0;
    const slow = make({
      provider: () => ({
        name: "slow",
        complete: async (req) => {
          asked++;
          await g.opened;
          return inner.complete(req);
        },
      }),
    });
    // Names alpha, so it would start a job there once it is read.
    const reading = slow.message({ message: "Add limits to alpha" });
    await expect.poll(() => asked).toBe(1);
    openKnowledge(db).projects.purge(OTHER);
    g.open();
    const r = await reading;
    expect(r).toMatchObject({ done: true, job: null });
    expect(r.reply).toContain("data was deleted");
    const { messages } = await jarl.updates({});
    expect(messages.map((m) => m.jobId)).toEqual(["J-1", "J-1"]);
    expect(jarl.jobs()).toHaveLength(1);
  });

  it("expire after seven days; a job's messages stay", async () => {
    const { jarl, clock } = setup();
    await unmatched(jarl);
    await start(jarl);
    clock.at += 7 * 24 * HOUR - 1;
    await jarl.tick();
    expect((await jarl.updates({})).messages).toHaveLength(4);
    clock.at += 2;
    await jarl.tick();
    expect((await jarl.updates({})).messages).toHaveLength(2);
  });

  it("store no project names, nor does a message of another project", async () => {
    const { db, jarl } = setup(
      startIntent,
      startIntent,
      intent({ intent: "stop", jobId: "J-1", reply: "alpha has a job" }),
    );
    expect((await unmatched(jarl)).reply).toMatch(/Name the project/);
    await start(jarl);
    await jarl.message({ message: "stop it", projectId: OTHER });
    const rows = db
      .prepare("SELECT * FROM jarl_messages WHERE project_id IS NULL OR project_id = ?")
      .all(OTHER);
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows)).not.toMatch(/alpha/);
  });
});
