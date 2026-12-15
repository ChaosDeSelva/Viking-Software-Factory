import type { Grant, GrantSummary, Job, MessageReply, Updates } from "@sindri/jarl";
import { afterEach, describe, expect, it } from "vitest";
import { CommandStore } from "../idempotency.js";
import { hasJarlGrant, jarlOf } from "../routes/jarl.js";
import { stewardOf } from "../routes/steward.js";
import { TOKEN } from "./helpers.js";
import { agreeable, count, jarlProvider, startJarlFlow } from "./jarl-helpers.js";
import { until, type MimirFlow } from "./mimir-flow.js";

let f: MimirFlow | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});
const start = async (...a: Parameters<typeof startJarlFlow>) => (f = await startJarlFlow(...a));

const send = (fl: MimirFlow, payload: Record<string, unknown>, key?: string) =>
  fl.h.call({
    method: "POST",
    url: "/v1/jarl/messages",
    payload: { projectId: fl.projectId, ...payload },
    ...(key ? { key } : {}),
  });
const grantUrl = (fl: MimirFlow) => `/v1/jarl/grants/${fl.projectId}`;

describe("jarl messages", () => {
  it("a replayed key answers the same and starts nothing twice", async () => {
    const fl = await start(agreeable());
    const first = await send(fl, { message: "Add CSV export", source: "codex" }, "msg-1");
    expect(first.statusCode).toBe(200);
    const body = first.json<MessageReply>();
    expect(body).toMatchObject({ done: true, job: { projectId: fl.projectId } });
    const again = await send(fl, { message: "Add CSV export", source: "codex" }, "msg-1");
    expect(again.headers["idempotency-replayed"]).toBe("true");
    expect(again.json()).toEqual(body);
    expect((await send(fl, { message: "Something else" }, "msg-1")).statusCode).toBe(409);
    const detail = await fl.h.call({ url: `/v1/jarl/jobs/${body.job!.id}` });
    expect(
      detail
        .json()
        .messages.filter((m: { role: string }) => m.role === "user")
        .map((m: { text: string; source: string }) => [m.text, m.source]),
    ).toEqual([["Add CSV export", "codex"]]);
    expect((await fl.h.call({ url: "/v1/jarl/jobs" })).json().jobs).toHaveLength(1);
    await until(
      async () => count(fl, "intakes"),
      (n) => n > 0,
    );
    expect(count(fl, "intakes")).toBe(1);
  });

  it.each(["left pending by a crash", "lost"])(
    "a resent message starts no second job when its ledger row was %s",
    async (how) => {
      const fl = await start(agreeable());
      const first = await send(fl, { message: "Add CSV export" }, "msg-1");
      const jobId = first.json<MessageReply>().job!.id;
      const { db } = fl.h;
      if (how === "lost") db.prepare("DELETE FROM commands").run();
      else {
        db.prepare(
          "UPDATE commands SET state = 'pending', response = NULL WHERE idempotency_key = 'msg-1'",
        ).run();
        expect((await send(fl, { message: "Add CSV export" }, "msg-1")).statusCode).toBe(409);
        // What every server start does with the requests its predecessor died in.
        new CommandStore(db, () => new Date()).clearPending();
      }
      const again = await send(fl, { message: "Add CSV export" }, "msg-1");
      expect(again.statusCode).toBe(200);
      expect(again.headers["idempotency-replayed"]).toBeUndefined();
      expect(again.json()).toMatchObject({
        messageSeq: first.json<MessageReply>().messageSeq,
        job: { id: jobId },
      });
      expect(count(fl, "jarl_jobs")).toBe(1);
    },
  );

  it("lets no client take the keys Jarl's own steps are stored under", async () => {
    const fl = await start(agreeable());
    const before = count(fl, "commands");
    for (const key of ["jarl:J-1:intake", " JARL:J-1:intake"]) {
      const res = await send(fl, { message: "Add CSV export" }, key);
      expect(res.statusCode).toBe(422);
      expect(res.json().error.message).toMatch(/reserved/);
    }
    expect(count(fl, "commands")).toBe(before);
    expect(count(fl, "jarl_jobs")).toBe(0);
  });

  it("refuses a message while too many wait, and takes it under the same key later", async () => {
    const provider = jarlProvider(agreeable());
    const complete = provider.complete.bind(provider);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    provider.complete = async (req) => {
      if (req.metadata?.purpose?.startsWith("jarl")) await held;
      return complete(req);
    };
    const fl = await start(
      agreeable(),
      {},
      { providerFactory: () => provider, jarl: { autoStart: false, messageWaitMs: 0 } },
    );
    const message = "Add CSV export";
    let n = 0;
    while (n < 100 && (await send(fl, { message }, `m-${n}`)).statusCode === 200) n++;
    const late = () => send(fl, { message }, `m-${n}`);
    const stored = count(fl, "jarl_messages");
    const refused = await late();
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toEqual({
      error: { code: "busy", message: expect.stringMatching(/waiting to be read.*send it again/) },
    });
    expect(count(fl, "jarl_messages")).toBe(stored);
    release();
    const accepted = await until(late, (res) => res.statusCode !== 503);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.headers["idempotency-replayed"]).toBeUndefined();
    expect((await late()).headers["idempotency-replayed"]).toBe("true");
  });

  it("passes the need a message answers, which needs its job", async () => {
    const fl = await start(agreeable(), {}, { jarl: { autoStart: false } });
    const { jarl } = jarlOf(fl.h.app)!;
    const first = await send(fl, { message: "Add CSV export" });
    const jobId = first.json<MessageReply>().job!.id;
    const seen: unknown[] = [];
    const message = jarl.message.bind(jarl);
    jarl.message = (input, wait) => {
      seen.push(input);
      return message(input, wait);
    };
    const needId = `${jobId}:question:Q1`;
    expect((await send(fl, { message: "Date and total", needId })).statusCode).toBe(422);
    await send(fl, { message: "Date and total", jobId, needId });
    expect(seen).toEqual([expect.objectContaining({ jobId, needId })]);
    // Need ids carry task and question ids of any length.
    const long = `${jobId}:question:${"q".repeat(1000 - jobId.length - 10)}`;
    expect(long).toHaveLength(1000);
    expect((await send(fl, { message: "Yes", jobId, needId: long })).statusCode).toBe(200);
    expect((await send(fl, { message: "Yes", jobId, needId: `${long}q` })).statusCode).toBe(422);
  });

  it("validates bodies, queries and ids", async () => {
    const fl = await start(agreeable());
    for (const bad of [
      {},
      { message: "  " },
      { message: "x".repeat(8001) },
      { message: "x", approve: true },
    ])
      expect((await send(fl, bad)).statusCode).toBe(422);
    expect((await send(fl, { message: "x", projectId: "nope" })).statusCode).toBe(404);
    expect((await send(fl, { message: "x", jobId: "J-99" })).statusCode).toBe(404);
    const status = async (url: string) => (await fl.h.call({ url })).statusCode;
    expect(await status("/v1/jarl/jobs?limit=0")).toBe(422);
    expect(await status("/v1/jarl/jobs?open=yes")).toBe(422);
    expect(await status("/v1/jarl/jobs?projectId=nope")).toBe(404);
    expect(await status("/v1/jarl/jobs/J-99")).toBe(404);
    expect(await status("/v1/jarl/updates?waitSeconds=51")).toBe(422);
    expect(await status("/v1/jarl/updates?after=-1")).toBe(422);
    expect(await status("/v1/jarl/updates?jobId=J-99")).toBe(404);
    const stop = { method: "POST", url: "/v1/jarl/jobs/J-99/stop", payload: {} } as const;
    expect((await fl.h.call(stop)).statusCode).toBe(404);
    expect((await fl.h.call({ ...stop, key: null })).statusCode).toBe(422);
    expect((await fl.h.app.inject({ url: "/v1/jarl/jobs" })).statusCode).toBe(401);
  });
});

describe("jarl grants", () => {
  it("need a human approval secret; revoking needs none", async () => {
    const fl = await start(agreeable());
    const put = (headers: Record<string, string> = {}) =>
      fl.h.call({ method: "PUT", url: grantUrl(fl), payload: {}, headers });
    const summary = async () =>
      (await fl.h.call({ url: "/v1/jarl/grants" })).json<{ grants: GrantSummary[] }>().grants;

    const refused = await put();
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("approval_required");
    expect((await put({ "x-sindri-approval": "made-up" })).statusCode).toBe(403);
    expect(await summary()).toMatchObject([{ projectId: fl.projectId, grant: null }]);

    expect(hasJarlGrant(fl.h.app, fl.projectId)).toBe(false);
    const human = await fl.h.approvalHeaders();
    const ok = await put(human);
    expect(hasJarlGrant(fl.h.app, fl.projectId)).toBe(true);
    expect(ok.statusCode).toBe(200);
    const grant = ok.json<{ grant: Grant }>().grant;
    expect(grant).toMatchObject({ projectId: fl.projectId, active: true, revokedAt: null });
    expect(grant.grantedBy).toMatch(/^local:.+\/web#aps_/);
    expect((await summary())[0]!.grant).toMatchObject({ id: grant.id, active: true });

    const del = () => fl.h.call({ method: "DELETE", url: grantUrl(fl) });
    const revoked = await del();
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().grant).toMatchObject({ id: grant.id, active: false });
    expect(hasJarlGrant(fl.h.app, fl.projectId)).toBe(false);
    expect((await del()).json()).toEqual({ grant: null });
    const unknown = { method: "PUT", url: "/v1/jarl/grants/nope", payload: {} } as const;
    expect((await fl.h.call({ ...unknown, headers: human })).statusCode).toBe(404);
  });

  it("refuse a delegated secret, so Jarl cannot extend its own power", async () => {
    // The delegated secret of a real approval, caught on its way to the approve route.
    const fl = await start(agreeable(), {}, { jarl: { autoStart: false } });
    const seen: string[] = [];
    const { app } = fl.h;
    const inject = app.inject.bind(app) as (o: unknown) => unknown;
    (app as { inject: unknown }).inject = (o: { headers?: Record<string, string> }) => {
      const secret = o.headers?.["x-sindri-approval"];
      if (!secret) return inject(o);
      seen.push(secret);
      // Try it on the grant route first, then let the approval it was made for go ahead.
      return (async () => {
        const res = (await inject({
          method: "PUT",
          url: grantUrl(fl),
          payload: {},
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "idempotency-key": "steal-1",
            "x-sindri-approval": secret,
          },
        })) as { statusCode: number; json: () => { error: { code: string } } };
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe("approval_required");
        return inject(o);
      })();
    };
    const { jarl, world } = jarlOf(app)!;
    const projectId = fl.projectId;
    const grant = jarl.grant(projectId, "local:me/web#1");
    const intakeId = await world.createIntake({ projectId, title: "T", body: "CSV", key: "i" });
    const specId = await world.draftSpec({ projectId, intakeId, request: "CSV", key: "d" });
    await world.answerQuestion({
      specId,
      questionId: "Q1",
      answer: "All",
      decisionId: null,
      actor: "user",
      key: "a",
    });
    await world.submitSpec(specId, "s");
    const ready = await until(
      async () => {
        await stewardOf(app)!.tick();
        return world.spec(specId)!;
      },
      (s) => s.approval.state === "ready",
    );
    const { approval } = ready;
    const decisionId = approval.state === "ready" ? approval.recommendation.decisionId : "";
    await world.approve({ kind: "spec", id: ready.specId, decisionId, grant });
    expect(seen).toHaveLength(1);
    expect(world.spec(specId)!.status).toBe("approved");
    expect(jarl.activeGrant(projectId)!.id).toBe(grant.id);
  });
});

describe("jarl updates", () => {
  it("returns at once without a wait, and early when something lands", async () => {
    const fl = await start(agreeable());
    const get = async (q: string) =>
      (await fl.h.call({ url: `/v1/jarl/updates?${q}` })).json<Updates>();
    const idle = await get("after=0");
    expect(idle).toMatchObject({ messages: [], events: [] });
    const began = Date.now();
    const waiting = get(`after=${idle.cursor}&waitSeconds=30`);
    await send(fl, { message: "Add CSV export" });
    const news = await waiting;
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(news.cursor).toBeGreaterThan(idle.cursor);
    expect(news.messages.length + news.events.length).toBeGreaterThan(0);
  });

  it("tells which message each reply answers, in updates and in a job's view", async () => {
    const fl = await start(agreeable());
    const sent = (await send(fl, { message: "Add CSV export" })).json<MessageReply>();
    const jobId = sent.job!.id;
    const all = (await fl.h.call({ url: "/v1/jarl/updates?after=0" })).json<Updates>().messages;
    const asked = all.find((m) => m.role === "user")!;
    expect(all.find((m) => m.role === "jarl")).toMatchObject({ replyTo: asked.seq });
    const ofJob = (
      await fl.h.call({ url: `/v1/jarl/updates?after=0&jobId=${jobId}` })
    ).json<Updates>().messages;
    expect(ofJob.find((m) => m.role === "jarl")).toMatchObject({ replyTo: asked.seq });
    const detail = (await fl.h.call({ url: `/v1/jarl/jobs/${jobId}` })).json<{
      messages?: Updates["messages"];
    }>();
    if (detail.messages)
      expect(detail.messages.find((m) => m.role === "jarl")).toMatchObject({ replyTo: asked.seq });
  });

  it("stops looking for news once the client has left", async () => {
    const fl = await start(agreeable());
    const { jarl } = jarlOf(fl.h.app)!;
    const updates = jarl.updates.bind(jarl);
    let calls = 0;
    jarl.updates = (q) => (calls++, updates(q));
    const base = await fl.h.app.listen({ port: 0, host: "127.0.0.1" });
    const ctrl = new AbortController();
    const gone = fetch(`${base}/v1/jarl/updates?waitSeconds=50`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: ctrl.signal,
    }).catch((e: Error) => e.name);
    await until(
      async () => calls,
      (n) => n >= 2,
    );
    ctrl.abort();
    expect(await gone).toBe("AbortError");
    await new Promise((r) => setTimeout(r, 300));
    const then = calls;
    await new Promise((r) => setTimeout(r, 1500));
    expect(calls).toBe(then);
  });

  it("a waiting poll does not hold up closing the server, also after its client left", async () => {
    const fl = await start(agreeable());
    const base = await fl.h.app.listen({ port: 0, host: "127.0.0.1" });
    const ctrl = new AbortController();
    const open = (signal?: AbortSignal) =>
      fetch(`${base}/v1/jarl/updates?after=999999&waitSeconds=50`, {
        headers: { authorization: `Bearer ${TOKEN}`, connection: "close" },
        ...(signal ? { signal } : {}),
      });
    const left = open(ctrl.signal).catch((e: Error) => e.name);
    const stays = open();
    await new Promise((r) => setTimeout(r, 200));
    ctrl.abort();
    expect(await left).toBe("AbortError");
    const began = Date.now();
    await fl.h.app.close();
    expect((await stays).status).toBe(200);
    expect(Date.now() - began).toBeLessThan(15_000);
  });
});

describe("project deletion", () => {
  it("removes every Jarl row of the project", async () => {
    const fl = await start(agreeable());
    await fl.h.call({
      method: "PUT",
      url: grantUrl(fl),
      payload: {},
      headers: await fl.h.approvalHeaders(),
    });
    const job = (await send(fl, { message: "Add zebra export" })).json<MessageReply>().job as Job;
    await fl.h.call({ method: "POST", url: `/v1/jarl/jobs/${job.id}/stop`, payload: {} });
    const tables = (
      fl.h.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'jarl\\_%' ESCAPE '\\'",
        )
        .all() as { name: string }[]
    ).map((t) => t.name);
    expect(tables).toEqual(
      expect.arrayContaining(["jarl_jobs", "jarl_messages", "jarl_grants", "jarl_events"]),
    );
    const res = await fl.h.call({
      method: "DELETE",
      url: `/v1/projects/${fl.projectId}/data`,
      payload: { confirm: "Reports", eraseEvidence: true },
      headers: await fl.h.approvalHeaders(),
    });
    expect(res.statusCode).toBe(200);
    for (const t of tables) {
      const rows = JSON.stringify(fl.h.db.prepare(`SELECT * FROM ${t}`).all());
      expect(rows, t).not.toContain(fl.projectId);
      expect(rows, t).not.toContain("zebra");
    }
    expect((await fl.h.call({ url: "/v1/jarl/jobs" })).json().jobs).toEqual([]);
    expect((await fl.h.call({ url: "/v1/jarl/grants" })).json().grants).toEqual([]);
  });
});
