import type { LlmProvider } from "@sindri/director";
import { afterEach, describe, expect, it } from "vitest";
import {
  escalation,
  FakeWorld,
  intent,
  PROJECT,
  provider,
  question,
  startIntent,
  testDb,
  unavailable,
} from "./fakes.js";
import type { FakeResponse } from "@sindri/director";
import { Jarl } from "./jarl.js";

const open: Jarl[] = [];
afterEach(async () => {
  for (const j of open.splice(0)) await j.close(0);
});

function setup(...script: FakeResponse[]) {
  const db = testDb();
  const world = new FakeWorld();
  const llm = provider(...script);
  const clock = { at: Date.parse("2026-03-01T00:00:00Z") };
  const make = (more: { provider?: () => LlmProvider; onProviderRun?: () => void } = {}) => {
    const j = new Jarl({ db, world, provider: () => llm, now: () => new Date(clock.at), ...more });
    open.push(j);
    return j;
  };
  const jarl = make();
  jarl.grant(PROJECT, "alice");
  return { db, world, llm, clock, jarl, make };
}
const start = (jarl: Jarl) => jarl.message({ message: "Add limits", projectId: PROJECT });

describe("edges", () => {
  it("finds and cancels a run whose start a crash hid, after a stop", async () => {
    const { jarl, world, make } = setup();
    world.hold.startRun = new Promise(() => {});
    await start(jarl);
    void jarl.tick();
    await expect.poll(() => world.count("startRun")).toBe(1);
    await jarl.stop("J-1", "user");
    await jarl.close(0);
    delete world.hold.startRun;
    const next = make();
    await next.tick();
    expect(world.count("startRun")).toBe(1);
    expect(world.count("cancelRun")).toBe(1);
    expect(next.job("J-1").status).toBe("stopped");
  });

  it("starts nothing to cancel when stopped after a start that did nothing", async () => {
    const { jarl, world } = setup();
    world.fail.startRun = [new Error("busy")];
    await start(jarl);
    await jarl.tick();
    expect(await jarl.stop("J-1", "user")).toMatchObject({ summary: "Stopped." });
    await jarl.tick();
    expect(world.calls.filter((c) => c.action === "startRun")).toHaveLength(1);
    expect(world.count("cancelRun")).toBe(0);
  });

  it("asks when the world cannot be read for long, and recovers by itself", async () => {
    const { jarl, world, clock } = setup();
    await start(jarl);
    await jarl.tick();
    world.readError = new Error("disk error");
    for (let i = 0; i < 4; i++) {
      await jarl.tick();
      clock.at += 10 * 60_000;
    }
    expect(jarl.job("J-1").needs).toMatchObject([{ kind: "problem" }]);
    world.readError = null;
    await jarl.tick();
    expect(jarl.job("J-1")).toMatchObject({ status: "working", needs: [] });
  });

  it("says so when an answer cannot be recorded, and the question stays open", async () => {
    const { jarl, world } = setup(startIntent, intent({ intent: "answer", answer: "per key" }));
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await start(jarl);
    await jarl.tick();
    world.fail.answerQuestion = [new Error("spec changed")];
    const r = await jarl.message({ message: "per key" });
    expect(r.reply).toContain("spec changed");
    expect(jarl.job("J-1").needs).toMatchObject([{ kind: "question" }]);
  });

  it("asks for one of the four decisions on an escalation", async () => {
    const { jarl, world } = setup(startIntent, intent({ intent: "answer", answer: "maybe" }));
    world.nextRun = { escalations: [escalation({ steward: unavailable() })] };
    await start(jarl);
    await jarl.tick();
    const r = await jarl.message({ message: "hmm, maybe" });
    expect(r.reply).toMatch(/retry, skip, replan or abort/);
    expect(world.count("resolveEscalation")).toBe(0);
  });

  it("fails a job whose specification was deleted", async () => {
    const { jarl, world } = setup();
    world.nextSpec = { questions: [question({ steward: unavailable() })] };
    await start(jarl);
    await jarl.tick();
    world.specs.clear();
    await jarl.tick();
    expect(jarl.job("J-1")).toMatchObject({ status: "failed" });
  });

  it("never approves a record that is not up for approval", async () => {
    const { jarl, world } = setup();
    world.nextPlan = { status: "superseded" };
    await start(jarl);
    await jarl.tick();
    expect(jarl.job("J-1").needs).toMatchObject([{ kind: "plan_approval" }]);
    expect(world.count("approve")).toBe(1);
  });

  it("credits the operator for an approval made in the interface", async () => {
    const { jarl, world } = setup();
    jarl.revoke(PROJECT, "alice");
    await start(jarl);
    await jarl.tick();
    Object.assign([...world.specs.values()][0]!, { status: "approved", approvedBy: "alice" });
    await jarl.tick();
    const { events } = await jarl.updates({ jobId: "J-1" });
    expect(events.filter((e) => e.type === "spec_approved")).toMatchObject([
      { actor: "user", text: "The specification was approved by alice." },
    ]);
  });

  it("claims nothing about a delivery it has no summary of", async () => {
    const { jarl, world } = setup();
    await start(jarl);
    await jarl.tick();
    world.deliver();
    world.onlyRun().deliverySummary = null;
    await jarl.tick();
    const job = jarl.job("J-1");
    expect(job.status).toBe("delivered");
    expect(job.summary).toBe(
      "The run finished, but its gate results could not be read. Review it before you use it.",
    );
  });

  it("keeps a message when accounting for it throws", async () => {
    const { make } = setup();
    const jarl = make({
      onProviderRun: () => {
        throw new Error("no such project");
      },
    });
    expect((await start(jarl)).job?.id).toBe("J-1");
  });

  it("stores no secret from a message", async () => {
    const { jarl } = setup();
    const key = `AKIA${"ABCDEFGH23456789"}`;
    await jarl.message({ message: `Add limits, use ${key}`, projectId: PROJECT });
    expect(JSON.stringify(await jarl.updates({}))).not.toContain(key);
    expect(jarl.job("J-1").request).not.toContain(key);
  });
});
