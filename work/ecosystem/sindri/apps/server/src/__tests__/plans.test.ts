import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approvedPlan, approvedSpec, startFlow, type Flow } from "./flow.js";

let f: Flow;
beforeEach(async () => {
  f = await startFlow();
});
afterEach(async () => f.close());

const propose = (specId: string) =>
  f.h.call({ method: "POST", url: "/v1/plans/propose", payload: { specId } });

describe("plans", () => {
  it("proposes a draft plan from an approved spec with harness choice and rationale", async () => {
    const specId = await approvedSpec(f);
    const res = await propose(specId);
    expect(res.statusCode).toBe(201);
    const { plan, harnessSource } = res.json();
    expect(harnessSource).toBe("fake");
    expect(plan).toMatchObject({ specId, version: 1, status: "draft", projectId: f.projectId });
    const impl = plan.tasks.find((t: { role: string }) => t.role === "implementer");
    expect(impl.harnessId).toBeTruthy();
    expect(impl.harnessLockDigest).toMatch(/^sha256:/);
    expect(impl.selectionRationale.length).toBeGreaterThan(0);
  });

  it("refuses to plan an unapproved spec (409) and an unknown spec (404)", async () => {
    const d = await f.h.call({
      method: "POST",
      url: "/v1/director/draft",
      payload: { projectId: f.projectId, request: "Add CSV export" },
    });
    const draft = await propose(d.json().spec.id);
    expect(draft.statusCode).toBe(409);
    expect(draft.json().error.code).toBe("invalid_state");
    const unknown = await propose("nope");
    expect(unknown.statusCode).toBe(404);
    const bad = await f.h.call({ method: "POST", url: "/v1/plans/propose", payload: {} });
    expect(bad.statusCode).toBe(422);
  });

  it("lists, gets, submits and approves; approving twice is 409", async () => {
    const specId = await approvedSpec(f);
    const plan = await approvedPlan(f, specId);
    // The approver is the authenticated approval principal (audit M9).
    expect(plan).toMatchObject({
      status: "approved",
      approvedBy: expect.stringMatching(/^local:.+\/web#aps_[0-9a-f]+$/),
    });
    const bySpec = await f.h.call({ url: `/v1/plans?specId=${specId}` });
    expect(bySpec.json().plans.map((p: { id: string }) => p.id)).toEqual([plan.id]);
    const byProject = await f.h.call({ url: `/v1/plans?projectId=${f.projectId}` });
    expect(byProject.json().plans).toHaveLength(1);
    const got = await f.h.call({ url: `/v1/plans/${plan.id}` });
    expect(got.json()).toMatchObject({
      plan: { id: plan.id },
      versions: [{ id: plan.id, version: 1, status: "approved" }],
    });
    const again = await f.h.call({
      method: "POST",
      url: `/v1/plans/${plan.id}/approve`,
      headers: await f.h.approvalHeaders(),
      payload: {},
    });
    expect(again.statusCode).toBe(409);
    expect((await f.h.call({ url: "/v1/plans?projectId=missing" })).statusCode).toBe(404);
    expect((await f.h.call({ url: "/v1/plans" })).statusCode).toBe(422);
  });

  it("a plan built from flagged instructions needs acknowledgeUntrusted to be approved", async () => {
    const specId = await approvedSpec(f);
    const plan = (await propose(specId)).json().plan;
    // As the planner stores it when lessons or repository text held injected instructions.
    f.h.db
      .prepare(
        "UPDATE plans SET body_json = json_set(body_json, '$.untrustedInstructionDetected', json('true'), '$.injectionFindings', json('[]')) WHERE id = ?",
      )
      .run(plan.id);
    await f.h.call({ method: "POST", url: `/v1/plans/${plan.id}/submit`, payload: {} });
    const approve = async (payload: object) =>
      f.h.call({
        method: "POST",
        url: `/v1/plans/${plan.id}/approve`,
        headers: await f.h.approvalHeaders(),
        payload,
      });
    const refused = await approve({});
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("untrusted_unacknowledged");
    const ok = await approve({ acknowledgeUntrusted: true });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().plan.status).toBe("approved");
  });

  it("refuses to run a plan whose spec was replaced after the plan was approved", async () => {
    const specId = await approvedSpec(f);
    const plan = await approvedPlan(f, specId);
    f.h.db.prepare("UPDATE specifications SET status = 'superseded' WHERE id = ?").run(specId);
    const res = await f.h.call({
      method: "POST",
      url: "/v1/executions",
      payload: { planId: plan.id },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/now superseded; propose a plan/);
  });

  it("returns the dry-run order", async () => {
    const specId = await approvedSpec(f);
    const plan = (await propose(specId)).json().plan;
    const res = await f.h.call({ url: `/v1/plans/${plan.id}/dry-run` });
    expect(res.statusCode).toBe(200);
    const { dryRun } = res.json();
    expect(dryRun.order).toHaveLength(plan.tasks.length);
    expect(dryRun.steps[0].step).toBe(1);
    expect(dryRun.order.at(-1)).toBe("qa");
  });

  it("revising creates a new draft version listed under versions", async () => {
    const specId = await approvedSpec(f);
    const plan = await approvedPlan(f, specId);
    const full = (await f.h.call({ url: `/v1/plans/${plan.id}` })).json().plan;
    const res = await f.h.call({
      method: "POST",
      url: `/v1/plans/${plan.id}/revise`,
      payload: { tasks: full.tasks },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().plan).toMatchObject({ version: 2, status: "draft" });
    const versions = (await f.h.call({ url: `/v1/plans/${plan.id}/versions` })).json().versions;
    expect(versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual(
      [
        [1, "approved"],
        [2, "draft"],
      ],
    );
  });

  it("versions the worker policy and preserves it across task-only revisions", async () => {
    const original = await approvedPlan(f, await approvedSpec(f));
    const revise = (id: string, payload: Record<string, unknown>) =>
      f.h.call({ method: "POST", url: `/v1/plans/${id}/revise`, payload });
    expect(original).not.toHaveProperty("workerPolicy");
    for (const patch of [{}, { workerPolicy: "unknown" }]) {
      expect((await revise(original.id, patch)).statusCode).toBe(422);
    }
    const pinned = await revise(original.id, { workerPolicy: "claude-only" });
    expect(pinned.statusCode).toBe(201);
    const second = pinned.json().plan;
    expect(second).toMatchObject({ status: "draft", version: 2, workerPolicy: "claude-only" });
    expect(second.tasks).toEqual(original.tasks);
    const third = (await revise(second.id, { tasks: second.tasks })).json().plan;
    expect(third.workerPolicy).toBe("claude-only");
    const fourth = (await revise(third.id, { workerPolicy: "factory-default" })).json().plan;
    expect(fourth.workerPolicy).toBe("factory-default");
    expect((await f.h.call({ url: `/v1/plans/${second.id}` })).json().plan.workerPolicy).toBe(
      "claude-only",
    );
  });

  it("returns 404 for unknown plans", async () => {
    for (const url of ["/v1/plans/x", "/v1/plans/x/dry-run", "/v1/plans/x/versions"])
      expect((await f.h.call({ url })).statusCode).toBe(404);
    const res = await f.h.call({
      method: "POST",
      url: "/v1/plans/x/approve",
      payload: {},
      headers: await f.h.approvalHeaders(),
    });
    expect(res.statusCode).toBe(404);
  });

  it("uses the installed Brokkr SDK when enabled", async () => {
    const specId = await approvedSpec(f);
    const st = (await f.h.call({ url: "/v1/settings" })).json().settings;
    await f.h.call({ method: "PUT", url: "/v1/settings", payload: { ...st, brokkrEnabled: true } });
    const res = await propose(specId);
    expect(res.statusCode).toBe(201);
  });
});
