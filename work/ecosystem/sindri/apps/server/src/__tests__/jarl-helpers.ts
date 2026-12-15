import { FakeProvider, type CompleteRequest, type FakeResponse } from "@sindri/director";
import type { TaskStep } from "@sindri/testing";
import type { BuildServerOptions } from "../app.js";
import { demoPlanResponder } from "../demo-plan-responder.js";
import { startMimirFlow, type MimirFlow } from "./mimir-flow.js";

export interface Script {
  /** What the Steward recommends, per purpose (`steward_spec_approve`): value and confidence. */
  steward: Record<string, [string, number]>;
  /** What Jarl's interpreter makes of a message. */
  interpret: (req: CompleteRequest) => Record<string, unknown>;
}

const START = {
  intent: "start",
  title: "CSV export",
  request: "Add CSV export to the reports page",
};

/** A Steward that agrees with everything, and an interpreter that starts a job. */
export const agreeable = (): Script => ({
  steward: {
    steward_spec_answer: ["reports.csv", 0.9],
    steward_spec_approve: ["approve", 0.9],
    steward_plan_approve: ["approve", 0.9],
    steward_escalation_resolve: ["retry", 0.9],
    steward_rework_suggest: ["accept", 0.9],
  },
  interpret: () => START,
});

/** The demo responders, plus scripted Steward and Jarl answers. */
export function jarlProvider(script: Script): FakeProvider {
  const demo = demoPlanResponder();
  return new FakeProvider((req, i): FakeResponse => {
    const purpose = req.metadata?.purpose ?? "";
    if (purpose.startsWith("jarl")) return { output: script.interpret(req) };
    if (!purpose.startsWith("steward_")) return demo(req, i);
    const [value, confidence] = script.steward[purpose] ?? ["", 0];
    return { output: { value, detail: "", reasoning: "Per the blocks.", confidence } };
  });
}

/** Both loops running, quick enough for a test to wait on. */
export const LOOPS: Partial<BuildServerOptions> = {
  steward: { autoStart: true, tickMs: 60_000, nudgeMs: 5 },
  jarl: { autoStart: true, tickMs: 60_000, nudgeMs: 5, watchMs: 10 },
};

export const startJarlFlow = (
  script: Script,
  scripts: Record<string, TaskStep[]> = {},
  opts: Partial<BuildServerOptions> = {},
): Promise<MimirFlow> =>
  startMimirFlow(scripts, { providerFactory: () => jarlProvider(script), ...LOOPS, ...opts });

export const count = (f: MimirFlow, table: string): number =>
  (f.h.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** A Mimir connection that can hold back, or refuse, the creation of the next mission. */
export function missionGate() {
  let open: (() => void) | undefined;
  let held: Promise<void> | undefined;
  let refuse = false;
  let reached = 0;
  const mimirFetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method === "POST" && new URL(url).pathname === "/v1/missions" && held) {
      reached++;
      await held;
      if (refuse) throw new TypeError("fetch failed");
    }
    return fetch(input, init);
  };
  return {
    mimirFetch,
    hold() {
      held = new Promise((resolve) => (open = resolve));
    },
    release(o: { refuse?: boolean } = {}) {
      refuse = o.refuse === true;
      open?.();
    },
    reached: () => reached,
  };
}

/** Revises a plan unchanged and approves the revision as the operator. */
export async function revisePlan(f: MimirFlow, planId: string): Promise<string> {
  const post = async (url: string, payload: Record<string, unknown>, headers = {}) => {
    const res = await f.h.call({ method: "POST", url, payload, headers });
    if (res.statusCode >= 400) throw new Error(res.body);
    return res.json() as { plan: { id: string } };
  };
  const { tasks } = (await f.h.call({ url: `/v1/plans/${planId}` })).json().plan;
  const { id } = (await post(`/v1/plans/${planId}/revise`, { tasks })).plan;
  await post(`/v1/plans/${id}/submit`, {});
  await post(`/v1/plans/${id}/approve`, {}, await f.h.approvalHeaders());
  return id;
}
