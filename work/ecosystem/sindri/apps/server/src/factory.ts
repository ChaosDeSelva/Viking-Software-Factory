import { isMimirError } from "@sindri/mimir-client";
import { createProvider, type LlmProvider } from "@sindri/director";
import {
  BrokkrHarnessService,
  FakeHarnessService,
  type HarnessRequest,
  type HarnessService,
} from "@sindri/harnesses";
import { ensureDeliverySchema, ensureQualitySchema, type PermissionPolicy } from "@sindri/delivery";
import { applyMigrations } from "@sindri/knowledge";
import { openPlanner, type Planner } from "@sindri/planner";
import { gitRepoReader } from "./repo-reader.js";
import { ReviewMirror, type ReviewMirrorService } from "./review-mirror.js";
import { S6DeliveryService, type DeliveryService } from "./delivery-service.js";
import { ApiError } from "./errors.js";
import { ExecutionHub } from "./execution-hub.js";
import { brokkrHome } from "./execution-profile.js";
import { executionStatuses } from "./queries.js";
import { isLoopbackHostHeader } from "./security.js";
import { FINAL_STATUSES } from "./statuses.js";
import type { ServiceOptions, Services } from "./services.js";
import { effectiveProvider, type Settings } from "./settings.js";

/** Options for the plan, harness, execution and delivery side of the server (S7b). */
export interface FactoryOptions {
  /** A fixed HarnessService (tests). Otherwise chosen by `settings.brokkrEnabled`. */
  harnessService?: HarnessService;
  /** What Sindri does with Mimir approval requests (default: every action to the inbox). */
  permissionPolicy?: PermissionPolicy;
  /** fetch used for Mimir requests (tests). */
  mimirFetch?: typeof globalThis.fetch;
  /** Gates, review, report, PR and trace. Default: S6 (`@sindri/delivery`). */
  deliveryService?: DeliveryService;
  /** Envelope sources trusted as delivery evidence. Default: `mimir.server`. */
  trustedSources?: readonly string[];
  /** Delivery-loop warnings. */
  onWarn?: (msg: string, fields?: Record<string, unknown>) => void;
  /** Background delivery-run failures (the server logs them). */
  onRunError?: (executionId: string, err: unknown) => void;
  /** The PR review mirror (tests). Default: clones under `<dataDir>/review-mirrors`. */
  reviewMirror?: ReviewMirrorService;
  /** Startup resume retries this often while a configured Mimir is unreachable. Default 5 s. */
  resumeRetryMs?: number;
}

export type HarnessSource = "fake" | "brokkr" | "custom";

export interface Factory {
  planner: Planner;
  /** The LLM provider for planning, built from settings like the Director's. */
  provider(): LlmProvider;
  /**
   * The HarnessService in effect. `brokkrEnabled: false` (default) uses the fixture-backed
   * `FakeHarnessService`; `true` uses `BrokkrHarnessService`, which rejects `not_wired`
   * until the Brokkr SDK is wired (S4b). `contract` (a project's generated profile harness) is
   * what Brokkr then selects for every task instead of choosing by task type.
   */
  harnesses(
    repoPath?: string,
    contract?: HarnessRequest | null,
  ): { service: HarnessService; source: HarnessSource };
  /** Mimir connection, background delivery runs and the notice fan-out. */
  hub: ExecutionHub;
  delivery: DeliveryService;
  /** Factory-owned clones PR reviews run in. */
  reviewMirror: ReviewMirrorService;
  /**
   * Startup: resume every non-final execution and assess verified ones that were never
   * assessed at their current settle point. Needs a configured Mimir; never throws. While the
   * configured Mimir is unreachable it retries every `resumeRetryMs` until it answers.
   */
  resume(): Promise<void>;
  /** After a settings change: re-attach runs when the Mimir target changed (review m2). */
  settingsChanged(): Promise<void>;
  /**
   * Whether a verified execution's checks are still to come: being assessed now, or not yet
   * assessed and not failed (after a restart the resume assesses it). False for other statuses,
   * and while Mimir is not configured or blocked, since no checks can run then.
   */
  assessmentPending(executionId: string, status: string): boolean;
  /** Stops the resume retry timer. */
  close(): void;
}

/**
 * One-time backfill (S7b parked item M-A): databases written before `quality_assessments`
 * existed have assessed executions (gate rows) without a claim, so the first resume would
 * assess them again. Claims them at their last event row. Waits until the delivery tables exist.
 */
export function backfillAssessmentClaims(db: Services["db"]): void {
  const has = (t: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !==
    undefined;
  if (!has("gate_evaluations") || !has("execution_events")) return;
  applyMigrations(db, "server_backfill", [
    `INSERT OR IGNORE INTO quality_assessments (execution_id, settle_seq, assessed_at)
     SELECT g.execution_id,
            COALESCE((SELECT MAX(rowid) FROM execution_events e WHERE e.execution_id = g.execution_id), 0),
            strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       FROM (SELECT DISTINCT execution_id FROM gate_evaluations) g
      WHERE NOT EXISTS (SELECT 1 FROM quality_assessments q WHERE q.execution_id = g.execution_id)`,
  ]);
}

/** An execution's settle point: its last event row. */
function settlePoint(db: Services["db"], executionId: string): number {
  return (
    (
      db
        .prepare("SELECT MAX(rowid) AS seq FROM execution_events WHERE execution_id = ?")
        .get(executionId) as { seq: number | null }
    ).seq ?? 0
  );
}

/** Whether the settle assessment of an execution at that settle point has finished. */
function assessedAt(db: Services["db"], executionId: string, seq: number): boolean {
  return (
    db
      .prepare("SELECT 1 FROM quality_assessments WHERE execution_id = ? AND settle_seq = ?")
      .get(executionId, seq) !== undefined
  );
}

export function createFactory(o: ServiceOptions & FactoryOptions, s: Services): Factory {
  const now = o.now ?? (() => new Date());
  const planner = openPlanner(s.db, {
    now,
    lessonsFor: (id, opts) => s.feedbackGraph.lessonsFor(id, opts),
  });
  // Delivery tables and their purge hooks exist from startup, so a project purge reaches them
  // even before any execution runs in this process (audit M4).
  ensureDeliverySchema(s.db);
  ensureQualitySchema(s.db);
  let providerCache: { key: string; provider: LlmProvider } | undefined;
  const build = (st: Settings): LlmProvider =>
    o.providerFactory
      ? o.providerFactory(st)
      : createProvider(
          {
            director: {
              provider: effectiveProvider(st),
              model: st.model,
              ...(st.apiKeySecret ? { apiKeySecret: st.apiKeySecret } : {}),
            },
          },
          o.secrets ? { secrets: o.secrets } : {},
        );
  // The hub hands verified executions to `delivery` (declared below) for assessment.
  const hub: ExecutionHub = new ExecutionHub({
    db: s.db,
    settings: s.settings,
    ...(o.secrets ? { secrets: o.secrets } : {}),
    ...(o.permissionPolicy ? { permissionPolicy: o.permissionPolicy } : {}),
    ...(o.mimirFetch ? { mimirFetch: o.mimirFetch } : {}),
    onRunError(executionId, err) {
      o.onRunError?.(executionId, err);
      if (tokenMissing(err)) return scheduleRetry();
      if (!(err instanceof TypeError || (isMimirError(err) && err.status >= 500))) return;
      const waiting = s.db
        .prepare(
          `SELECT 1 FROM execution_decision_snapshots d JOIN executions e
         ON d.project_id=e.project_id AND d.plan_id=e.plan_id
         AND d.plan_version=e.plan_version AND d.run_number=e.run_number WHERE e.id=?`,
        )
        .get(executionId);
      if (waiting) scheduleRetry();
    },
    ...(o.onWarn ? { logger: { warn: o.onWarn } } : {}),
    onSettled: (executionId, status) => settleAssessment(executionId, status),
    now,
  });
  /** Executions assessed right now, and those whose assessment failed since the start. */
  const assessing = new Set<string>();
  /** Whether the settings name a Mimir this server may use; without one no checks can run. */
  const mimirSet = () => {
    const base = hub.mimirBaseUrl();
    const st = s.settings.get();
    return (
      base !== null &&
      Boolean(st.mimirTokenSecret) &&
      !(st.localOnly && !isLoopbackHostHeader(new URL(base).host))
    );
  };
  /** Mimir is set, and only its token is not in the secret store (it may be added back). */
  const tokenMissing = (err: unknown) =>
    err instanceof ApiError && err.code === "mimir_unavailable" && mimirSet();
  const assessFailed = new Set<string>();
  async function settleAssessment(executionId: string, status: string): Promise<void> {
    if (status !== "verified_pending_review" || assessing.has(executionId)) return;
    const seq = settlePoint(s.db, executionId);
    if (assessedAt(s.db, executionId, seq)) return;
    // Recorded once the checks are done, so a crash halfway has the next start do them again.
    assessing.add(executionId);
    try {
      await delivery.assess(executionId);
      s.db
        .prepare(
          "INSERT OR IGNORE INTO quality_assessments (execution_id, settle_seq, assessed_at) VALUES (?, ?, ?)",
        )
        .run(executionId, seq, now().toISOString());
      assessFailed.delete(executionId);
      hub.emit({ type: "quality_assessed", executionId });
    } catch (err) {
      o.onRunError?.(executionId, err);
      // Nothing was checked yet: the checks run once the token is back.
      if (tokenMissing(err)) return scheduleRetry();
      assessFailed.add(executionId);
      hub.emit({
        type: "quality_failed",
        executionId,
        message: err instanceof Error ? err.name : "error",
      });
    } finally {
      assessing.delete(executionId);
    }
  }
  const provider = (): LlmProvider => {
    const st = s.settings.get();
    const key = JSON.stringify([st.provider, st.model, st.apiKeySecret, st.localOnly]);
    if (providerCache?.key !== key) providerCache = { key, provider: build(st) };
    return providerCache.provider;
  };
  const reviewMirror = o.reviewMirror ?? new ReviewMirror({ db: s.db, dataDir: s.dataDir, now });
  const delivery: DeliveryService =
    o.deliveryService ??
    new S6DeliveryService({
      db: s.db,
      hub,
      specs: s.specs,
      intake: () => s.intake(),
      provider,
      ...(o.trustedSources ? { trustedSources: o.trustedSources } : {}),
      repo: gitRepoReader((id) => s.knowledge.projects.get(id)?.repoPath),
      prDiff: reviewMirror,
      localOnly: () => s.settings.get().localOnly,
      now,
    });
  backfillAssessmentClaims(s.db);
  const retryMs = o.resumeRetryMs ?? 5_000;
  let retryTimer: NodeJS.Timeout | undefined;
  let closed = false;
  const scheduleRetry = () => {
    if (closed || hub.closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void resume();
    }, retryMs);
    retryTimer.unref();
  };
  /** Whether any run still has to go on or be checked. */
  const unfinished = () =>
    executionStatuses(s.db).some(
      (e) =>
        !FINAL_STATUSES.has(e.status) ||
        (e.status === "verified_pending_review" &&
          !assessedAt(s.db, e.id, settlePoint(s.db, e.id))),
    );
  /** Asked again after each wait: once closed, the database is closed too. */
  const ended = () => closed || hub.closed;
  async function resume(): Promise<void> {
    if (ended()) return;
    let conn;
    try {
      conn = await hub.connection();
    } catch (err) {
      // Not configured (or blocked by local-only): a settings change resumes. But the token may
      // be added to the secret store at any time, and nothing tells the server. A store that
      // refuses is not asked again: a locked keychain may prompt its owner each time.
      if (!ended() && tokenMissing(err) && unfinished()) scheduleRetry();
      return;
    }
    if (ended()) return;
    try {
      await conn.facade.capabilities();
    } catch {
      scheduleRetry(); // Configured but unreachable: try again later.
      return;
    }
    if (ended()) return;
    for (const e of executionStatuses(s.db)) {
      if (ended()) return;
      try {
        if (!FINAL_STATUSES.has(e.status)) await hub.ensureRunning(e.id);
        else await settleAssessment(e.id, e.status);
      } catch (err) {
        o.onRunError?.(e.id, err);
      }
    }
  }
  async function settingsChanged(): Promise<void> {
    // Without a connection before, the runs wait since the start or since Mimir was taken out.
    const waiting = !hub.connected;
    const stopped = await hub.reconfigure();
    if (waiting || stopped.length > 0 || !hub.connected) await resume();
  }
  return {
    planner,
    hub,
    delivery,
    reviewMirror,
    resume,
    settingsChanged,
    assessmentPending(executionId, status) {
      if (status !== "verified_pending_review") return false;
      if (assessing.has(executionId)) return true;
      if (assessFailed.has(executionId) || !mimirSet()) return false;
      return (
        s.db
          .prepare("SELECT 1 FROM quality_assessments WHERE execution_id = ? LIMIT 1")
          .get(executionId) === undefined
      );
    },
    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
    },
    provider,
    harnesses(repoPath, contract) {
      if (o.harnessService) return { service: o.harnessService, source: "custom" };
      if (s.settings.get().brokkrEnabled)
        return {
          service: new BrokkrHarnessService({
            cwd: repoPath ?? process.cwd(),
            homeDir: brokkrHome(),
            ...(contract ? { harnesses: [contract] } : {}),
          }),
          source: "brokkr",
        };
      // A fresh fake per request: it records every resolve call in memory.
      return { service: new FakeHarnessService(), source: "fake" };
    },
  };
}
