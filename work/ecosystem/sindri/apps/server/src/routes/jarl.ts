import { sep } from "node:path";
import { recordRun } from "@sindri/director";
import { Jarl, JarlBusyError, type Updates } from "@sindri/jarl";
import type { Steward } from "@sindri/steward";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { ApprovalAuthority } from "../approval.js";
import { ApiError, notFound, parseBody } from "../errors.js";
import type { HubNotice } from "../execution-hub.js";
import type { Factory } from "../factory.js";
import { APPROVE_CONFIDENCE, ServerJarlWorld } from "../jarl-world.js";
import type { Services } from "../services.js";
import { realOr } from "./projects.js";

/** Jarl loop options (`BuildServerOptions.jarl`). */
export interface JarlServerOptions {
  /** Start the loop when the server is ready. Default: whenever the Steward's would start. */
  autoStart?: boolean;
  /** Periodic catch-up tick. Default 30 s. */
  tickMs?: number;
  /** Delay between an event and its tick. Default 250 ms. */
  nudgeMs?: number;
  /** How often to look for a recommendation Jarl waits for; it sends no event. Default 500 ms. */
  watchMs?: number;
  /** How long `POST /v1/jarl/messages` waits for the reply. Default 45 s. */
  messageWaitMs?: number;
  /** A recommendation still missing after this long goes to the operator. Default 15 min. */
  recommendationWaitMs?: number;
  /** Lifetime of a grant. Default 30 days. */
  grantTtlMs?: number;
  /** Open jobs per project. Default 3. */
  maxOpenJobs?: number;
  /** New jobs per project and day. Default 20. */
  maxJobsPerDay?: number;
}

const Id = z.string().min(1).max(200);
const MessageBody = z.strictObject({
  message: z.string().trim().min(1).max(8000),
  jobId: Id.optional(),
  projectId: Id.optional(),
  projectPath: z.string().min(1).max(4096).optional(),
  source: z.string().trim().min(1).max(100).optional(),
  needId: z.string().min(1).max(1000).optional(),
});
const JobsQuery = z.object({
  projectId: Id.optional(),
  open: z.enum(["0", "1"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const UpdatesQuery = z.object({
  jobId: Id.optional(),
  after: z.coerce.number().int().min(0).optional(),
  waitSeconds: z.coerce.number().min(0).max(50).optional(),
});
const Empty = z.strictObject({});

/** Paths whose successful mutations may let a job move on or settle one of its needs. */
const NUDGE_PATHS = /^\/v1\/(director|specs|plans|executions|deliveries|steward)\b/;
const NUDGE_NOTICES = new Set<HubNotice["type"]>([
  "escalated",
  "status_changed",
  "awaiting_human",
  "inbox_item",
  "replan_requested",
  "quality_assessed",
  "quality_failed",
]);
/** An abandoned long poll leaves at most this much waiting behind in the package. */
const POLL_SLICE_MS = 1_000;

const built = new WeakMap<FastifyInstance, { jarl: Jarl; world: ServerJarlWorld }>();

/** The Jarl of a built server and its view of it (tests drive them). */
export function jarlOf(app: FastifyInstance) {
  return built.get(app);
}

/**
 * Whether Jarl may approve in this project right now. Reads the grant on every call and works
 * from the moment both are built, so the Steward, which is built first, can ask it lazily.
 */
export function hasJarlGrant(app: FastifyInstance, projectId: string): boolean {
  return (built.get(app)?.jarl.activeGrant(projectId) ?? null) !== null;
}

export interface JarlServer {
  jarl: Jarl;
  /** Stops the loop and ends long polls; the server calls it before the Steward stops. */
  close(): Promise<void>;
  /**
   * Before a project's data is deleted: takes no more messages for it, stops its open jobs, waits
   * for the drafts, plans and runs they are creating (so the purge finds them) and forgets their
   * message replies.
   */
  beforePurge(projectId: string): Promise<void>;
  /** After each `beforePurge`, however the deletion ended. */
  afterPurge(projectId: string): void;
}

type IdParams = { Params: { id: string } };
type ProjectParams = { Params: { projectId: string } };

/**
 * Jarl: its loop (started on ready under the Steward's rule, fed by the same events and by the
 * recommendations it waits for) and its routes. Granting needs the human approval factor;
 * revoking never does.
 */
export function jarlRoutes(
  app: FastifyInstance,
  s: Services,
  f: Factory,
  approvals: ApprovalAuthority,
  steward: Steward,
  o: JarlServerOptions & {
    authToken: string;
    now: () => Date;
    resumeOnReady?: boolean;
    fixedProvider?: boolean;
  },
): JarlServer {
  const world = new ServerJarlWorld({
    app,
    services: s,
    factory: f,
    steward,
    approvals,
    authToken: o.authToken,
    activeGrant: (projectId) => jarl.activeGrant(projectId),
    onChange: () => {
      steward.nudge();
      jarl.nudge();
    },
    now: o.now,
    ...(o.recommendationWaitMs !== undefined
      ? { recommendationWaitMs: o.recommendationWaitMs }
      : {}),
  });
  const jarl: Jarl = new Jarl({
    db: s.db,
    world,
    provider: () => f.provider(),
    now: o.now,
    approveConfidence: APPROVE_CONFIDENCE,
    ...(o.tickMs !== undefined ? { tickMs: o.tickMs } : {}),
    ...(o.nudgeMs !== undefined ? { nudgeMs: o.nudgeMs } : {}),
    ...(o.grantTtlMs !== undefined ? { grantTtlMs: o.grantTtlMs } : {}),
    ...(o.maxOpenJobs !== undefined ? { maxOpenJobs: o.maxOpenJobs } : {}),
    ...(o.maxJobsPerDay !== undefined ? { maxJobsPerDay: o.maxJobsPerDay } : {}),
    logger: { warn: (msg, fields) => app.log.warn(fields ?? {}, msg) },
    onProviderRun: (run) => {
      // As for the Steward: a call that measured nothing is not a run.
      if (run.outcome !== undefined && run.usage === null) return;
      try {
        recordRun(s.db, run, o.now().toISOString());
      } catch {
        /* the director tables are not there yet, or the message named no project */
      }
    },
  });
  built.set(app, { jarl, world });

  const unsubscribe = f.hub.subscribe((n) => {
    world.observe(n);
    if (NUDGE_NOTICES.has(n.type)) jarl.nudge();
  });
  app.addHook("onResponse", async (req, reply) => {
    const path = req.routeOptions.url ?? req.url;
    if (req.method !== "GET" && reply.statusCode < 400 && NUDGE_PATHS.test(path)) jarl.nudge();
  });
  let watch: NodeJS.Timeout | undefined;
  app.addHook("onReady", async () => {
    if (!(o.autoStart ?? (o.resumeOnReady !== false && o.fixedProvider !== true))) return;
    jarl.start();
    watch = setInterval(() => {
      try {
        if (world.settled()) jarl.nudge();
      } catch (err) {
        app.log.warn({ err }, "jarl could not look for recommendations");
      }
    }, o.watchMs ?? 500);
    watch.unref();
  });
  /** Ends each open long poll. */
  const polls = new Set<() => void>();
  let closing = false;
  const close = async () => {
    closing = true;
    if (watch) clearInterval(watch);
    unsubscribe();
    for (const end of polls) end();
    await jarl.close();
  };

  const requireProject = (id: string) => {
    if (!s.knowledge.projects.get(id)) throw notFound("project");
  };

  /** The innermost project whose repository holds the directory, as Jarl would choose it. */
  const projectIdAt = (path: string): string | undefined => {
    const dir = realOr(path);
    return s.knowledge.projects
      .list()
      .map((p) => ({ id: p.id, repo: realOr(p.repoPath) }))
      .filter(({ repo }) => dir === repo || dir.startsWith(repo.endsWith(sep) ? repo : repo + sep))
      .sort((a, b) => b.repo.length - a.repo.length)[0]?.id;
  };

  app.post("/v1/jarl/messages", async (req, reply) => {
    const b = parseBody(MessageBody, req.body);
    if (b.needId && !b.jobId)
      throw new ApiError(422, "validation_failed", "needId needs the jobId it belongs to");
    if (b.projectId) requireProject(b.projectId);
    const job = b.jobId ? jarl.job(b.jobId) : null;
    const projectId =
      job?.projectId ?? b.projectId ?? (b.projectPath ? projectIdAt(b.projectPath) : undefined);
    // A 5xx, so the ledger keeps nothing and the message can be sent again if the data stays.
    if ([projectId, b.projectId].some((id) => id !== undefined && world.purging(id)))
      throw new ApiError(
        503,
        "invalid_state",
        "This project's data is being deleted, so Jarl takes no messages for it now.",
      );
    const raw = req.headers["idempotency-key"];
    const key = Array.isArray(raw) ? raw[0] : raw;
    try {
      return await jarl.message(
        {
          message: b.message,
          ...(b.jobId ? { jobId: b.jobId } : {}),
          ...(b.projectId ? { projectId: b.projectId } : {}),
          ...(b.projectPath ? { projectPath: b.projectPath } : {}),
          ...(b.source ? { source: b.source } : {}),
          ...(b.needId ? { needId: b.needId } : {}),
          // The ledger forgets a request the process died in; the stored message does not.
          ...(key ? { key } : {}),
        },
        o.messageWaitMs,
      );
    } catch (err) {
      if (!(err instanceof JarlBusyError)) throw err;
      // A 5xx on purpose: the ledger keeps a 4xx, and the same key could never be sent again.
      return reply.code(503).send({ error: { code: err.code, message: err.message } });
    }
  });

  app.get("/v1/jarl/jobs", (req) => {
    const q = parseBody(JobsQuery, req.query);
    if (q.projectId) requireProject(q.projectId);
    return {
      jobs: jarl.jobs({
        ...(q.projectId ? { projectId: q.projectId } : {}),
        ...(q.open === "1" ? { open: true } : {}),
        ...(q.limit ? { limit: q.limit } : {}),
      }),
    };
  });

  app.get<IdParams>("/v1/jarl/jobs/:id", async (req) => {
    const job = jarl.job(req.params.id);
    const messages: Updates["messages"] = [];
    const events: Updates["events"] = [];
    // The whole history, however the package pages it.
    for (let after = 0; ;) {
      const page = await jarl.updates({ jobId: job.id, after });
      messages.push(...page.messages);
      events.push(...page.events);
      if (page.messages.length + page.events.length === 0 || page.cursor <= after) break;
      after = page.cursor;
    }
    return { job, messages, events };
  });

  app.post<IdParams>("/v1/jarl/jobs/:id/stop", async (req) => {
    parseBody(Empty, req.body);
    return { job: await jarl.stop(jarl.job(req.params.id).id, "user") };
  });

  /** Waits for news until the time is up, the client leaves or the server closes. */
  const poll = async (
    q: { jobId?: string; after?: number },
    waitMs: number,
    reply: FastifyReply,
  ): Promise<Updates> => {
    let end!: () => void;
    const ended = new Promise<null>((resolve) => (end = () => resolve(null)));
    const { raw } = reply;
    polls.add(end);
    raw.on("close", end);
    const deadline = Date.now() + waitMs;
    try {
      for (;;) {
        const left = closing ? 0 : Math.max(0, deadline - Date.now());
        const news = await Promise.race([
          jarl.updates({ ...q, waitMs: Math.min(left, POLL_SLICE_MS) }),
          ended,
        ]);
        if (news === null) return await jarl.updates({ ...q, waitMs: 0 });
        if (left === 0 || news.messages.length > 0 || news.events.length > 0) return news;
      }
    } finally {
      polls.delete(end);
      raw.off("close", end);
    }
  };

  app.get("/v1/jarl/updates", (req, reply) => {
    const q = parseBody(UpdatesQuery, req.query);
    if (q.jobId) jarl.job(q.jobId);
    return poll(
      {
        ...(q.jobId ? { jobId: q.jobId } : {}),
        ...(q.after !== undefined ? { after: q.after } : {}),
      },
      (q.waitSeconds ?? 0) * 1000,
      reply,
    );
  });

  app.get("/v1/jarl/grants", () => ({ grants: jarl.grants() }));

  app.put<ProjectParams>("/v1/jarl/grants/:projectId", (req) => {
    // Without a scope, so one of Jarl's own delegated secrets can never extend its power.
    const grantedBy = approvals.require(req);
    requireProject(req.params.projectId);
    parseBody(Empty, req.body);
    const replaced = jarl.activeGrant(req.params.projectId);
    const grant = jarl.grant(req.params.projectId, grantedBy);
    if (replaced) approvals.revokeDelegations(replaced.id);
    req.log.info({ projectId: grant.projectId, grantId: grant.id, grantedBy }, "jarl granted");
    return { grant };
  });

  app.delete<ProjectParams>("/v1/jarl/grants/:projectId", (req) => {
    requireProject(req.params.projectId);
    const grant = jarl.revoke(req.params.projectId, "user");
    // An approval already on its way holds a secret: it must stop too.
    if (grant) approvals.revokeDelegations(grant.id);
    req.log.info({ projectId: req.params.projectId, grantId: grant?.id ?? null }, "jarl revoked");
    return { grant };
  });

  return {
    jarl,
    close,
    async beforePurge(projectId) {
      world.purgeStarted(projectId);
      // A job that cannot be stopped does not keep the data: its rows go too, and the world makes
      // nothing more for it.
      const failed = new Set<string>();
      const open = () =>
        jarl.jobs({ projectId, open: true, limit: 500 }).filter((j) => !failed.has(j.id));
      // Again until nothing is open: a job may have been started just before.
      do {
        for (const { id } of open()) {
          if (jarl.job(id).finishedAt) continue;
          await jarl.stop(id, "user").catch((err: unknown) => {
            failed.add(id);
            app.log.warn({ err, jobId: id }, "jarl could not stop a job before a purge");
          });
        }
        await world.idle(projectId);
      } while (open().length > 0);
      // A reply that named no job is stored without a project; its message knows the project. A
      // message naming no project may have been answered with this project's jobs, so it goes too.
      s.db
        .prepare(
          `DELETE FROM commands WHERE url = '/v1/jarl/messages' AND idempotency_key IN
             (SELECT key FROM jarl_messages
              WHERE (project_id = ? OR project_id IS NULL) AND key IS NOT NULL)`,
        )
        .run(projectId);
    },
    afterPurge: (projectId) => world.purgeEnded(projectId),
  };
}
