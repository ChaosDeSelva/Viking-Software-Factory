import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Job, MessageReply } from "@sindri/jarl";
import { openDatabase } from "@sindri/knowledge";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildServer } from "../app.js";
import { S6DeliveryService } from "../delivery-service.js";
import { jarlOf } from "../routes/jarl.js";
import { approvedPlan, approvedSpec } from "./flow.js";
import { TOKEN } from "./helpers.js";
import {
  agreeable,
  jarlProvider,
  LOOPS,
  missionGate,
  startJarlFlow,
  type Script,
} from "./jarl-helpers.js";
import { startMimirFlow, until, type MimirFlow } from "./mimir-flow.js";

let f: MimirFlow | undefined;
afterEach(async () => {
  await f?.close().catch(() => {});
  f = undefined;
});

/** A provider whose calls for one purpose wait until released. */
function holding(script: Script, held: (purpose: string) => boolean) {
  const provider = jarlProvider(script);
  const complete = provider.complete.bind(provider);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached = 0;
  provider.complete = async (req) => {
    if (held(req.metadata?.purpose ?? "")) {
      reached++;
      await gate;
    }
    return complete(req);
  };
  return { provider, release, reached: () => reached };
}

async function withGrant(fl: MimirFlow) {
  const res = await fl.h.call({
    method: "PUT",
    url: `/v1/jarl/grants/${fl.projectId}`,
    payload: {},
    headers: await fl.h.approvalHeaders(),
  });
  expect(res.statusCode).toBe(200);
}

const tell = async (fl: MimirFlow, payload: Record<string, unknown>, key?: string) => {
  const res = await fl.h.call({
    method: "POST",
    url: "/v1/jarl/messages",
    payload,
    ...(key ? { key } : {}),
  });
  expect(res.statusCode).toBe(200);
  return res.json<MessageReply>();
};

const purge = async (fl: MimirFlow) =>
  fl.h.call({
    method: "DELETE",
    url: `/v1/projects/${fl.projectId}/data`,
    payload: { confirm: "Reports", eraseEvidence: true },
    headers: await fl.h.approvalHeaders(),
  });

describe("Jarl when the server stops or a project's data is deleted", () => {
  it("records nothing false when the server stops while the Steward is thinking", async () => {
    const h = holding(agreeable(), (p) => p === "steward_spec_approve");
    const fl = (f = await startJarlFlow(agreeable(), {}, { providerFactory: () => h.provider }));
    await withGrant(fl);
    const { job } = await tell(fl, {
      message: "Add CSV export to the reports page",
      projectId: fl.projectId,
    });
    await until(
      async () => h.reached(),
      (n) => n > 0,
      30_000,
    );
    const events = () =>
      fl.h.db.prepare("SELECT type, text FROM jarl_events WHERE job_id = ?").all(job!.id);
    const before = events().length;
    const closing = fl.h.app.close();
    setTimeout(h.release, 300);
    await closing;
    expect(events().slice(before)).toEqual([]);
    const row = fl.h.db
      .prepare("SELECT status, needs_json AS needs FROM jarl_jobs WHERE id = ?")
      .get(job!.id) as { status: string; needs: string };
    expect(row).toEqual({ status: "working", needs: "[]" });
  });

  it("leaves no run behind in Mimir when the data goes while Jarl starts one", async () => {
    const gate = missionGate();
    const fl = (f = await startJarlFlow(agreeable(), {}, { mimirFetch: gate.mimirFetch }));
    await withGrant(fl);
    gate.hold();
    await tell(fl, { message: "Add CSV export to the reports page", projectId: fl.projectId });
    await until(
      async () => gate.reached(),
      (n) => n > 0,
      30_000,
    );
    const deleting = purge(fl);
    await new Promise((r) => setTimeout(r, 200));
    gate.release();
    expect((await deleting).statusCode).toBe(200);
    // Whatever Mimir was asked to create, it was also asked to cancel.
    const created = await until(
      async () => fl.fake.creates.missions,
      (n) => n > 0,
    );
    expect(created).toBe(1);
    const cancels = () =>
      new Set(
        fl.fake.requests
          .filter((r) => r.method === "POST" && r.path.endsWith("/cancel"))
          .map((r) => r.path),
      ).size;
    expect(
      await until(
        async () => cancels(),
        (n) => n > 0,
        3_000,
      ).catch(() => 0),
    ).toBe(1);
    expect(fl.h.logs.join("")).not.toMatch(/FOREIGN KEY constraint failed/);
    expect(fl.h.db.prepare("SELECT id FROM jarl_jobs").all()).toEqual([]);
  });

  it("forgets the replies to a project's messages with the rest of its data", async () => {
    const script = agreeable();
    let start = true;
    script.interpret = () =>
      start
        ? { intent: "start", title: "zebra export", request: "Add zebra export" }
        : { intent: "status" };
    const fl = (f = await startJarlFlow(script));
    const { job } = await tell(
      fl,
      { message: "Add zebra export", projectPath: fl.repo.path },
      "k1",
    );
    start = false;
    const status = await tell(fl, { message: "How is it going?", projectPath: fl.repo.path }, "k2");
    expect(status.job).toBeNull();
    // A message naming no project: its reply can list this project's jobs.
    await tell(fl, { message: "How is it going?" }, "k3");
    await fl.h.call({ method: "POST", url: `/v1/jarl/jobs/${job!.id}/stop`, payload: {} });
    expect((await purge(fl)).statusCode).toBe(200);
    const left = fl.h.db
      .prepare("SELECT idempotency_key AS k FROM commands WHERE url = '/v1/jarl/messages'")
      .all();
    expect(left).toEqual([]);
  });

  it("waits for a run's checks after a restart instead of calling them missing", async () => {
    const fl = (f = await startJarlFlow(agreeable()));
    await withGrant(fl);
    const { job } = await tell(fl, {
      message: "Add CSV export to the reports page",
      projectId: fl.projectId,
    });
    const headers = { authorization: `Bearer ${TOKEN}` };
    const read = (app: typeof fl.h.app) => async () =>
      (await app.inject({ url: `/v1/jarl/jobs/${job!.id}`, headers })).json().job as Job;
    const done = await until(read(fl.h.app), (j) => j.status !== "working", 30_000);
    expect(done.summary).not.toMatch(/not every gate/);
    await fl.h.app.close();
    const db = openDatabase(`${fl.h.dir}/sindri.db`);
    // As if the server had died right after the run was verified, before its checks ran.
    const ex = done.links.executionId!;
    db.prepare("DELETE FROM quality_assessments WHERE execution_id = ?").run(ex);
    db.prepare("DELETE FROM gate_evaluations WHERE execution_id = ?").run(ex);
    db.prepare(
      "UPDATE jarl_jobs SET status = 'working', phase = 'run', finished_at = NULL WHERE id = ?",
    ).run(job!.id);
    const app = buildServer({
      db,
      authToken: TOKEN,
      dataDir: fl.h.dir,
      providerFactory: () => jarlProvider(agreeable()),
      secrets: { get: () => Promise.resolve(fl.fake.token) },
      approval: { pairingCode: "TESTC-0DE23" },
      ...LOOPS,
    });
    try {
      await app.ready();
      const again = await until(read(app), (j) => j.status !== "working", 30_000);
      expect(again.summary).not.toMatch(/not every gate/);
      expect(again.summary).toBe(done.summary);
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("Jarl across a crash in the middle of a run's checks", () => {
  it("checks the run again after a restart when the server died while checking it", async () => {
    const started: { fl?: MimirFlow } = {};
    const snapshot = join(realpathSync(mkdtempSync(join(tmpdir(), "jarl-crash-"))), "sindri.db");
    let taken = false;
    // The database as it was in the middle of the checks: what a crash there leaves behind.
    const mimirFetch: typeof globalThis.fetch = async (input, init) => {
      const db = started.fl?.h.db;
      if (!taken && db) {
        const verified = db
          .prepare("SELECT 1 FROM executions WHERE status = 'verified_pending_review'")
          .get();
        const gates = db.prepare("SELECT 1 FROM gate_evaluations").get();
        if (verified && !gates) {
          db.exec(`VACUUM INTO '${snapshot}'`);
          taken = true;
        }
      }
      return fetch(input, init);
    };
    const fl = (started.fl = f = await startJarlFlow(agreeable(), {}, { mimirFetch }));
    await withGrant(fl);
    const { job } = await tell(fl, {
      message: "Add CSV export to the reports page",
      projectId: fl.projectId,
    });
    const headers = { authorization: `Bearer ${TOKEN}` };
    const read = (app: typeof fl.h.app) => async () =>
      (await app.inject({ url: `/v1/jarl/jobs/${job!.id}`, headers })).json().job as Job;
    const done = await until(read(fl.h.app), (j) => j.status !== "working", 30_000);
    expect(taken).toBe(true);
    await fl.h.app.close();
    const db = openDatabase(snapshot);
    const app = buildServer({
      db,
      authToken: TOKEN,
      dataDir: fl.h.dir,
      providerFactory: () => jarlProvider(agreeable()),
      secrets: { get: () => Promise.resolve(fl.fake.token) },
      approval: { pairingCode: "TESTC-0DE23" },
      ...LOOPS,
    });
    try {
      await app.ready();
      const again = await until(read(app), (j) => j.status !== "working", 30_000);
      expect(again.summary).toBe(done.summary);
      expect(again.summary).not.toMatch(/not every gate/);
    } finally {
      await app.close();
      db.close();
      rmSync(dirname(snapshot), { recursive: true, force: true });
    }
  });
});

describe("Jarl when a run's checks cannot run", () => {
  it("delivers with a warning when checking the run fails", async () => {
    const assess = vi
      .spyOn(S6DeliveryService.prototype, "assess")
      .mockRejectedValue(new Error("the checks broke"));
    onTestFinished(() => assess.mockRestore());
    const fl = (f = await startJarlFlow(agreeable()));
    await withGrant(fl);
    const { job } = await tell(fl, {
      message: "Add CSV export to the reports page",
      projectId: fl.projectId,
    });
    const headers = { authorization: `Bearer ${TOKEN}` };
    const done = await until(
      async () =>
        (await fl.h.app.inject({ url: `/v1/jarl/jobs/${job!.id}`, headers })).json().job as Job,
      (j) => j.status !== "working",
      30_000,
    );
    expect(done).toMatchObject({
      status: "delivered",
      summary: expect.stringMatching(/not every gate has been checked, so review it/),
    });
  });

  it("does not leave a verified run running when Mimir is not configured after a restart", async () => {
    const fl = (f = await startJarlFlow(agreeable()));
    await withGrant(fl);
    const { job } = await tell(fl, {
      message: "Add CSV export to the reports page",
      projectId: fl.projectId,
    });
    const headers = { authorization: `Bearer ${TOKEN}` };
    const read = (app: typeof fl.h.app) => async () =>
      (await app.inject({ url: `/v1/jarl/jobs/${job!.id}`, headers })).json().job as Job;
    const done = await until(read(fl.h.app), (j) => j.status !== "working", 30_000);
    await fl.h.app.close();
    const db = openDatabase(`${fl.h.dir}/sindri.db`);
    const ex = done.links.executionId!;
    db.prepare("DELETE FROM quality_assessments WHERE execution_id = ?").run(ex);
    db.prepare("DELETE FROM gate_evaluations WHERE execution_id = ?").run(ex);
    db.prepare(
      "UPDATE jarl_jobs SET status = 'working', phase = 'run', finished_at = NULL WHERE id = ?",
    ).run(job!.id);
    // Mimir is not configured any more.
    db.prepare(
      "UPDATE server_settings SET settings_json = json_remove(settings_json, '$.mimirUrl')",
    ).run();
    const app = buildServer({
      db,
      authToken: TOKEN,
      dataDir: fl.h.dir,
      providerFactory: () => jarlProvider(agreeable()),
      secrets: { get: () => Promise.resolve(fl.fake.token) },
      approval: { pairingCode: "TESTC-0DE23" },
      ...LOOPS,
    });
    try {
      await app.ready();
      const again = await until(read(app), (j) => j.status !== "working", 20_000);
      expect(again).toMatchObject({
        status: "delivered",
        summary: expect.stringMatching(/not every gate has been checked, so review it/),
      });
    } finally {
      await app.close();
      db.close();
    }
  });
});

describe("Jarl when a project's data goes while a draft is written", () => {
  it("lets the draft finish first, so nothing fails", async () => {
    const h = holding(agreeable(), (p) => p === "draft_spec");
    const fl = (f = await startJarlFlow(agreeable(), {}, { providerFactory: () => h.provider }));
    await withGrant(fl);
    await tell(fl, { message: "Add CSV export to the reports page", projectId: fl.projectId });
    await until(
      async () => h.reached(),
      (n) => n > 0,
      30_000,
    );
    const deleting = purge(fl);
    await new Promise((r) => setTimeout(r, 200));
    h.release();
    expect((await deleting).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 500));
    const logs = fl.h.logs.join("");
    expect(logs).not.toMatch(/FOREIGN KEY constraint failed/);
    expect(logs).not.toMatch(/"statusCode":500/);
  });
});

describe("Jarl when a project's data goes while messages arrive", () => {
  /** One job is drafting, so a purge has to wait for it. */
  async function drafting(opts: Parameters<typeof startJarlFlow>[2] = {}) {
    const h = holding(agreeable(), (p) => p === "draft_spec");
    const fl = (f = await startJarlFlow(
      agreeable(),
      {},
      { providerFactory: () => h.provider, ...opts },
    ));
    await withGrant(fl);
    const { job } = await tell(fl, {
      message: "Add CSV export to the reports page",
      projectId: fl.projectId,
    });
    await until(
      async () => h.reached(),
      (n) => n > 0,
      30_000,
    );
    return { h, fl, job: job! };
  }
  const say = (fl: MimirFlow, payload: Record<string, unknown>, key?: string) =>
    fl.h.call({ method: "POST", url: "/v1/jarl/messages", payload, ...(key ? { key } : {}) });
  const rows = (fl: MimirFlow) =>
    ["jarl_jobs", "intakes", "specifications", "plans", "executions"].map(
      (table) => (fl.h.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
    );

  it("takes no message for it, and leaves nothing behind", async () => {
    const { h, fl, job } = await drafting();
    const deleting = purge(fl);
    await new Promise((r) => setTimeout(r, 200));
    const message = "Add PDF export to the reports page";
    for (const to of [
      { projectId: fl.projectId },
      { jobId: job.id },
      { projectPath: fl.repo.path },
    ]) {
      const res = await say(fl, { message, ...to });
      // A 5xx: the same message may be sent again when the deletion did not go through.
      expect(res.statusCode).toBe(503);
      expect(res.json().error.message).toBe(
        "This project's data is being deleted, so Jarl takes no messages for it now.",
      );
    }
    // Naming it only in the text starts nothing either.
    const named = await say(fl, { message: `${message} of Reports` });
    expect(named.json<MessageReply>().job).toBeNull();
    h.release();
    expect((await deleting).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(rows(fl)).toEqual([0, 0, 0, 0, 0]);
    expect(fl.fake.creates.missions).toBe(0);
    expect(fl.h.logs.join("")).not.toMatch(/FOREIGN KEY constraint failed/);
  });

  it("starts nothing for a message it was still reading", async () => {
    const script = agreeable();
    const h = holding(script, (p) => p === "draft_spec");
    const complete = h.provider.complete.bind(h.provider);
    let read = () => {};
    let readings = 0;
    h.provider.complete = async (req) => {
      if (req.metadata?.purpose === "jarl_interpret" && ++readings === 2)
        await new Promise<void>((resolve) => (read = resolve));
      return complete(req);
    };
    const fl = (f = await startJarlFlow(script, {}, { providerFactory: () => h.provider }));
    await withGrant(fl);
    await tell(fl, { message: "Add CSV export to the reports page", projectId: fl.projectId });
    await until(
      async () => h.reached(),
      (n) => n > 0,
      30_000,
    );
    const second = say(fl, { message: "Add PDF export", projectId: fl.projectId });
    await until(
      async () => readings,
      (n) => n === 2,
    );
    const deleting = purge(fl);
    await new Promise((r) => setTimeout(r, 200));
    read();
    expect((await second).json<MessageReply>().job).toBeNull();
    h.release();
    expect((await deleting).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(rows(fl)).toEqual([0, 0, 0, 0, 0]);
    expect(fl.h.logs.join("")).not.toMatch(/FOREIGN KEY constraint failed/);
  });

  it.each(["is unreachable", "is not configured", "is fine, but the job cannot be stopped"])(
    "deletes the data of a project with a running job when Mimir %s",
    async (how) => {
      const fl = (f = await startJarlFlow(agreeable(), {
        "implement-frontend": [{ kind: "approval", action: "fs.write" }],
      }));
      await withGrant(fl);
      const { job } = await tell(fl, {
        message: "Add CSV export to the reports page",
        projectId: fl.projectId,
      });
      const { jarl } = jarlOf(fl.h.app)!;
      await until(
        async () => jarl.job(job!.id),
        (j) => j.needs.some((n) => n.kind === "agent_permission"),
        30_000,
      );
      if (how === "is unreachable") await fl.fake.stop();
      else if (how === "is not configured") {
        const { settings } = (await fl.h.call({ url: "/v1/settings" })).json();
        const put = await fl.h.call({
          method: "PUT",
          url: "/v1/settings",
          payload: JSON.parse(JSON.stringify({ ...settings, mimirUrl: undefined })) as object,
        });
        expect(put.statusCode).toBe(200);
      } else vi.spyOn(jarl, "stop").mockRejectedValue(new Error("disk I/O error"));
      expect((await purge(fl)).statusCode).toBe(200);
      await jarl.tick();
      await new Promise((r) => setTimeout(r, 200));
      expect(rows(fl)).toEqual([0, 0, 0, 0, 0]);
      expect(fl.h.logs.join("")).not.toMatch(/FOREIGN KEY constraint failed/);
      if (how === "is unreachable") await fl.fake.start();
    },
  );

  it("takes messages again when the deletion failed", async () => {
    const fl = (f = await startJarlFlow(agreeable()));
    fl.h.db.exec(
      "CREATE TEMP TRIGGER keep BEFORE DELETE ON main.projects BEGIN SELECT RAISE(ABORT, 'kept'); END",
    );
    expect((await purge(fl)).statusCode).toBe(500);
    const { job } = await tell(fl, { message: "Add CSV export", projectId: fl.projectId });
    expect(job).not.toBeNull();
  });
});

describe("a run after the Mimir settings were corrected", () => {
  const restart = (
    fl: MimirFlow,
    db: MimirFlow["h"]["db"],
    get: (name: string) => string | undefined | Promise<string | undefined>,
    opts: Parameters<typeof startJarlFlow>[2] = {},
  ) =>
    buildServer({
      db,
      authToken: TOKEN,
      dataDir: fl.h.dir,
      resumeRetryMs: 50,
      providerFactory: () => jarlProvider(agreeable()),
      secrets: { get: async (name) => get(name) },
      approval: { pairingCode: "TESTC-0DE23" },
      ...LOOPS,
      ...opts,
    });
  const headers = { authorization: `Bearer ${TOKEN}` };
  const putSettings = async (
    app: MimirFlow["h"]["app"],
    patch: Record<string, unknown>,
  ): Promise<void> => {
    const { settings } = (await app.inject({ url: "/v1/settings", headers })).json();
    const res = await app.inject({
      method: "PUT",
      url: "/v1/settings",
      headers: { ...headers, "idempotency-key": `put-${JSON.stringify(patch)}` },
      payload: JSON.parse(JSON.stringify({ ...settings, ...patch })) as Record<string, unknown>,
    });
    expect(res.statusCode).toBe(200);
  };
  /** A delivered job set back to the moment before its checks, with another token secret name. */
  async function unchecked(secretName: string) {
    const fl = (f = await startJarlFlow(agreeable()));
    await withGrant(fl);
    const { job } = await tell(fl, {
      message: "Add CSV export to the reports page",
      projectId: fl.projectId,
    });
    const done = await until(
      async () => jarlOf(fl.h.app)!.jarl.job(job!.id),
      (j) => j.finishedAt !== null,
      30_000,
    );
    const { settings } = (await fl.h.call({ url: "/v1/settings" })).json();
    await fl.h.app.close();
    const db = openDatabase(`${fl.h.dir}/sindri.db`);
    const ex = done.links.executionId!;
    db.prepare("DELETE FROM quality_assessments WHERE execution_id = ?").run(ex);
    db.prepare("DELETE FROM gate_evaluations WHERE execution_id = ?").run(ex);
    db.prepare(
      "UPDATE jarl_jobs SET status = 'working', phase = 'run', finished_at = NULL WHERE id = ?",
    ).run(job!.id);
    db.prepare(
      "UPDATE server_settings SET settings_json = json_set(settings_json, '$.mimirTokenSecret', ?)",
    ).run(secretName);
    return { fl, db, id: job!.id, done, rightName: settings.mimirTokenSecret as string };
  }

  it("is checked and delivered once the secret's name is corrected", async () => {
    const { fl, db, id, done, rightName } = await unchecked("mimir.tokn");
    const app = restart(fl, db, (name) => (name === rightName ? fl.fake.token : undefined));
    try {
      await app.ready();
      await new Promise((r) => setTimeout(r, 300));
      const job = async () => jarlOf(app)!.jarl.job(id);
      expect((await job()).status).toBe("working");
      await putSettings(app, { mimirTokenSecret: rightName });
      const again = await until(job, (j) => j.finishedAt !== null, 10_000);
      expect(again).toMatchObject({ status: "delivered", summary: done.summary });
    } finally {
      await app.close();
      db.close();
    }
  });

  it("is checked and delivered once the missing secret is added", async () => {
    const { fl, db, id, done } = await unchecked("mimir.later");
    let token: string | undefined;
    const app = restart(fl, db, () => token);
    try {
      await app.ready();
      await new Promise((r) => setTimeout(r, 300));
      const job = async () => jarlOf(app)!.jarl.job(id);
      expect((await job()).status).toBe("working");
      token = fl.fake.token;
      const again = await until(job, (j) => j.finishedAt !== null, 10_000);
      expect(again).toMatchObject({ status: "delivered", summary: done.summary });
    } finally {
      await app.close();
      db.close();
    }
  });

  it("does not ask a secret store again and again that refuses", async () => {
    const { fl, db } = await unchecked("mimir.token");
    let reads = 0;
    // A locked keychain, or one whose owner said no, may ask its owner at every read.
    const app = restart(fl, db, () => {
      reads++;
      throw new Error("keychain lookup failed (exit 128)");
    });
    try {
      await app.ready();
      await until(
        async () => reads,
        (n) => n > 0,
      );
      await new Promise((r) => setTimeout(r, 300));
      const before = reads;
      await new Promise((r) => setTimeout(r, 500));
      expect(reads).toBe(before);
    } finally {
      await app.close();
      db.close();
    }
  });

  it.each(["the secret store", "Mimir"])(
    "leaves the database alone when the server closed while it waited for %s",
    async (which) => {
      const { fl, db } = await unchecked("mimir.token");
      const unhandled: unknown[] = [];
      const others = process.listeners("unhandledRejection");
      const note = (err: unknown) => void unhandled.push(err);
      process.removeAllListeners("unhandledRejection");
      process.on("unhandledRejection", note);
      onTestFinished(() => {
        process.off("unhandledRejection", note);
        for (const l of others) process.on("unhandledRejection", l);
      });
      let reached = false;
      let open = () => {};
      const held = new Promise<void>((resolve) => (open = resolve));
      const wait = () => {
        reached = true;
        return held;
      };
      const app = restart(
        fl,
        db,
        async () => {
          if (which === "Mimir") return fl.fake.token;
          await wait();
          return undefined;
        },
        {
          mimirFetch: async (input, init) => {
            await wait();
            return fetch(input, init);
          },
        },
      );
      await app.ready();
      await until(async () => reached, Boolean);
      await app.close();
      db.close();
      open();
      await new Promise((r) => setTimeout(r, 300));
      expect(unhandled).toEqual([]);
    },
  );

  it.each(["the run", "its checks"])(
    "goes on once a secret that was removed during %s is back",
    async (during) => {
      const store: { token?: string } = {};
      let removed = false;
      const remove = () => {
        if (!removed) delete store.token;
        removed = true;
      };
      // Sindri is connected and follows the run from here.
      const mimirFetch: typeof globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (during === "the run" && url.endsWith("/start")) remove();
        return fetch(input, init);
      };
      const { assess } = S6DeliveryService.prototype;
      const spy = vi.spyOn(S6DeliveryService.prototype, "assess").mockImplementation(function (
        this: S6DeliveryService,
        id,
      ) {
        if (during === "its checks") remove();
        return assess.call(this, id);
      });
      onTestFinished(() => spy.mockRestore());
      const fl = (f = await startJarlFlow(
        agreeable(),
        {},
        { resumeRetryMs: 50, mimirFetch, secrets: { get: () => Promise.resolve(store.token) } },
      ));
      store.token = fl.fake.token;
      await withGrant(fl);
      const { job } = await tell(fl, {
        message: "Add CSV export to the reports page",
        projectId: fl.projectId,
      });
      await until(
        async () =>
          fl.h.db.prepare("SELECT status FROM executions").get() as { status: string } | undefined,
        (x) => x?.status === "verified_pending_review",
        30_000,
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(removed).toBe(true);
      const now = async () => jarlOf(fl.h.app)!.jarl.job(job!.id);
      expect((await now()).status).toBe("working");
      store.token = fl.fake.token;
      const done = await until(now, (j) => j.finishedAt !== null, 10_000);
      expect(done.status).toBe("delivered");
      expect(fl.h.db.prepare("SELECT COUNT(*) AS n FROM quality_assessments").get()).toEqual({
        n: 1,
      });
    },
  );

  it("goes on when Mimir was turned off and on again, also without Jarl", async () => {
    const fl = (f = await startMimirFlow({}, {}, 40));
    const plan = await approvedPlan(fl, await approvedSpec(fl));
    const started = await fl.h.call({
      method: "POST",
      url: "/v1/executions",
      payload: { planId: plan.id },
    });
    const id = started.json().execution.id as string;
    const status = async () =>
      (await fl.h.call({ url: `/v1/executions/${id}` })).json().execution.status as string;
    await putSettings(fl.h.app, { mimirUrl: undefined });
    // Long enough for the whole run, had Sindri still been following it.
    await new Promise((r) => setTimeout(r, 3_000));
    expect(await status()).not.toMatch(/^(verified_|cancelled|failed)/);
    await putSettings(fl.h.app, { mimirUrl: fl.fake.url });
    await until(status, (x) => x === "verified_pending_review", 10_000);
  });
});

describe("Jarl and project paths", () => {
  it("finds a project registered with other letter case on a case-blind disk", async () => {
    const fl = (f = await startJarlFlow(agreeable()));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "jarl-case-")));
    const dir = join(root, "CaseRepo");
    mkdirSync(dir);
    try {
      const other = dir.replace("CaseRepo", "caserepo");
      if (realpathSync.native(other) !== dir) return; // A case-sensitive disk: nothing to show.
      const created = await fl.h.call({
        method: "POST",
        url: "/v1/projects",
        payload: { name: "Cased", repoPath: other },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().project.repoPath).toBe(dir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
