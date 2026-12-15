import { afterEach, describe, expect, it } from "vitest";
import {
  escalation,
  FakeWorld,
  intent,
  PROJECT,
  provider,
  question,
  ready,
  startIntent,
  testDb,
} from "./fakes.js";
import { Jarl } from "./jarl.js";

const open: Jarl[] = [];
afterEach(async () => {
  for (const j of open.splice(0)) await j.close(0);
});

function setup(message?: Record<string, unknown>) {
  const world = new FakeWorld();
  const clock = { at: Date.parse("2026-03-01T00:00:00Z") };
  const llm = provider(startIntent, ...(message ? [intent(message)] : []));
  const jarl = new Jarl({
    db: testDb(),
    world,
    provider: () => llm,
    now: () => new Date(clock.at),
  });
  open.push(jarl);
  jarl.grant(PROJECT, "alice");
  return { jarl, world, clock };
}
type Setup = ReturnType<typeof setup>;

/** Starts a job and ticks for a long time. */
async function run({ jarl, clock }: Setup) {
  await jarl.message({ message: "Add limits", projectId: PROJECT });
  for (let i = 0; i < 12; i++) {
    await jarl.tick();
    clock.at += 3_600_000;
  }
  return jarl.job("J-1");
}

describe("a step Sindri accepts without any effect is not repeated", () => {
  it("answer: asks the question, and takes the operator's answer", async () => {
    const s = setup({ intent: "answer", answer: "per key" });
    let calls = 0;
    const real = s.world.answerQuestion.bind(s.world);
    s.world.answerQuestion = () => Promise.resolve(void calls++);
    s.world.nextSpec = { questions: [question()] };
    const job = await run(s);
    expect(calls).toBe(1);
    expect(job).toMatchObject({ status: "needs_you", needs: [{ kind: "question" }] });
    expect(job.needs[0]!.text).toMatch(/still open/);
    s.world.answerQuestion = real;
    await s.jarl.message({ message: "per key" });
    await s.jarl.tick();
    expect(s.jarl.job("J-1").phase).toBe("run");
  });

  it("answer: also when every try makes a new version that still asks", async () => {
    const s = setup();
    let calls = 0;
    s.world.answerQuestion = () => {
      calls++;
      const spec = [...s.world.specs.values()][0]!;
      spec.specId = `spec_v${++spec.version}`;
      return Promise.resolve();
    };
    const spec = s.world.spec.bind(s.world);
    s.world.spec = (id) => spec(id) ?? [...s.world.specs.values()][0] ?? null;
    s.world.nextSpec = { questions: [question()] };
    expect((await run(s)).needs).toMatchObject([{ kind: "question" }]);
    expect(calls).toBe(1);
  });

  it("answer: a non-blocking question does not hold the job", async () => {
    const s = setup();
    s.world.answerQuestion = () => Promise.resolve();
    s.world.nextSpec = { questions: [question({ blocking: false })] };
    expect((await run(s)).phase).toBe("run");
  });

  it("submit: asks in the interface", async () => {
    const s = setup();
    let calls = 0;
    s.world.submitSpec = () => Promise.resolve(void calls++);
    expect((await run(s)).needs).toMatchObject([{ kind: "spec_approval", answerIn: "ui" }]);
    expect(calls).toBe(1);
  });

  it.each(["spec", "plan"] as const)(
    "%s approval: asks, whatever the decision id",
    async (kind) => {
      const s = setup();
      const real = s.world.approve.bind(s.world);
      let calls = 0;
      s.world.approve = (i) => {
        if (i.kind !== kind) return real(i);
        calls++;
        const record = kind === "spec" ? s.world.spec(i.id)! : s.world.plan(i.id)!;
        record.approval = ready("approve", 0.9, `sd_${calls}`);
        return Promise.resolve();
      };
      const job = await run(s);
      expect(calls).toBe(1);
      expect(job.needs).toMatchObject([{ kind: `${kind}_approval`, answerIn: "ui" }]);
    },
  );

  it("retry: asks", async () => {
    const s = setup();
    let calls = 0;
    s.world.resolveEscalation = () => Promise.resolve(void calls++);
    s.world.nextRun = { escalations: [escalation()] };
    expect((await run(s)).needs).toMatchObject([{ kind: "escalation" }]);
    expect(calls).toBe(1);
  });

  it.each(["createIntake", "draftSpec", "proposePlan", "startRun"] as const)(
    "%s without a record is a failing step",
    async (action) => {
      const s = setup();
      let calls = 0;
      s.world[action] = () => {
        calls++;
        return Promise.resolve("");
      };
      expect((await run(s)).needs).toMatchObject([{ kind: "problem" }]);
      expect(calls).toBe(4);
    },
  );
});

describe("a stop from chat", () => {
  it.each([
    "how is it going?",
    "don't stop it",
    "please do not under any circumstances stop it",
    "never cancel this",
    "do not, whatever happens, stop J-1",
    "I refuse to abort",
    "should I stop it?",
    "that one is done I think",
  ])("is not read into %j", async (message) => {
    const { jarl } = setup({ intent: "stop", jobId: "J-1" });
    await jarl.message({ message: "Add limits", projectId: PROJECT });
    const r = await jarl.message({ message });
    expect(jarl.job("J-1").finishedAt).toBeNull();
    expect(r.reply).toContain('"stop J-1"');
  });

  it.each([
    "stop it",
    "Please cancel that job.",
    "kill J-1",
    "abort the job",
    "stop it, it doesn't work",
    "call it off",
    "terminate it",
  ])("is taken from %j", async (message) => {
    const { jarl } = setup({ intent: "stop" });
    await jarl.message({ message: "Add limits", projectId: PROJECT });
    await jarl.message({ message });
    expect(jarl.job("J-1").status).toBe("stopped");
  });
});
