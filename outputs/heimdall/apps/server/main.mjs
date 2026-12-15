import { validatePreferences } from "./preferences.mjs";
import { createServer } from "node:http";
import {
  readFileSync,
  existsSync,
  statSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  chmodSync,
} from "node:fs";
import { resolve, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { Store } from "./storage.mjs";
import { Hub, localUrl, request } from "./connectors.mjs";
import { JOB_ID, commandRoute, commandTimeout, thenRequest } from "./commands.mjs";
const hash = (v) => createHash("sha256").update(v).digest("hex");
// Anything but text can never match; an empty secret is replaced at start-up.
const equals = (a, b) =>
  typeof a === "string" &&
  timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const json = (res, status, data) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
};
async function body(req, limit = 524288) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > limit)
      throw Object.assign(Error("Request too large"), { status: 413 });
  }
  const value = JSON.parse(text || "{}");
  if (!value || typeof value !== "object")
    throw Error("The request body must be a JSON object");
  return value;
}
const QUERY_ID = /^[\w-]{1,200}$/;
const QUERY_PARAMS = {
  projectId: QUERY_ID,
  type: /^[\w.-]{1,100}$/,
  status: /^[\w.-]{1,100}$/,
  limit: /^(?:[1-9]\d?|1\d\d|200)$/,
  before: /^[\w:.+-]{1,100}$/,
  open: /^1$/,
  after: /^\d{1,15}$/,
};
/** "90 seconds", "5 minutes": how long a command was waited for. */
export const timeoutWords = (ms) =>
  ms < 120000
    ? `${Math.round(ms / 1000)} seconds`
    : `${Math.round(ms / 60000)} minutes`;
/** Sindri lists up to 500 jobs; the page reads every open one. */
const JARL_JOBS_PARAMS = {
  ...QUERY_PARAMS,
  limit: /^(?:[1-9]\d{0,1}|[1-4]\d\d|500)$/,
};
/** The named parameters that are set, checked, as a query string; a malformed one is a 400. */
function checkedQuery(params, names, patterns = QUERY_PARAMS) {
  const out = new URLSearchParams();
  for (const name of names) {
    const value = params.get(name);
    if (value === null || value === "") continue;
    if (!patterns[name].test(value))
      throw Object.assign(Error(`Invalid ${name}`), { status: 400 });
    out.set(name, value);
  }
  const text = out.toString();
  return text ? "?" + text : "";
}
/** Sindri path for a steward or Feedback Graph read, or null when the path is not one. */
export function stewardDetail(path, params) {
  const query = (names) => checkedQuery(params, names);
  if (path === "/api/details/steward/status") return "/v1/steward/status";
  if (path === "/api/details/steward/decisions")
    return (
      "/v1/steward/decisions" +
      query(["projectId", "type", "status", "limit", "before"])
    );
  if (path === "/api/details/steward/notes")
    return "/v1/steward/notes" + query(["projectId"]);
  if (path === "/api/details/feedback-graph")
    return "/v1/feedback-graph/status";
  const decision = /^\/api\/details\/steward\/decisions\/([\w-]{1,200})$/.exec(
    path,
  );
  if (decision) return `/v1/steward/decisions/${decision[1]}`;
  const project = /^\/api\/details\/feedback-graph\/([\w-]{1,200})$/.exec(path);
  if (project) return `/v1/projects/${project[1]}/feedback-graph`;
  return null;
}
/** Sindri path for a Jarl read, or null when the path is not one. */
export function jarlDetail(path, params) {
  if (path === "/api/details/jarl/jobs")
    return (
      "/v1/jarl/jobs" +
      checkedQuery(params, ["projectId", "open", "limit"], JARL_JOBS_PARAMS)
    );
  if (path === "/api/details/jarl/grants") return "/v1/jarl/grants";
  // Without `waitSeconds`: the page reads again on the next snapshot instead of holding a request.
  if (path === "/api/details/jarl/updates")
    return "/v1/jarl/updates" + checkedQuery(params, ["after"]);
  const job = /^\/api\/details\/jarl\/jobs\/([\w-]{1,20})$/.exec(path);
  return job && JOB_ID.test(job[1]) ? `/v1/jarl/jobs/${job[1]}` : null;
}
/** Sindri path for a skills, project guidance, GitHub status or PR review preview read, or null. */
export function workDetail(path) {
  if (path === "/api/details/skills") return "/v1/skills";
  // Carries `localOnly`: the research form disables its Web source in local-only mode.
  if (path === "/api/details/github-status") return "/v1/github/status";
  const guidance = /^\/api\/details\/guidance\/([\w-]{1,200})$/.exec(path);
  if (guidance) return `/v1/projects/${guidance[1]}/guidance`;
  const preview = /^\/api\/details\/review-preview\/([\w-]{1,200})$/.exec(path);
  if (preview) return `/v1/executions/${preview[1]}/review/preview`;
  return null;
}
/** How long a sign-in lasts without use; using Heimdall renews it. */
const SESSION_MS = 7 * 24 * 3600000;
const sessionCookie = (name, sid) =>
  `${name}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`;

export async function startHeimdall(options = {}) {
  const env = options.env ?? process.env,
    port = Number(env.HEIMDALL_PORT ?? 4320);
  const dataDir = resolve(env.HEIMDALL_DATA_DIR ?? ".heimdall");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const connectionFile = join(dataDir, "connections.json");
  const savedConnections = existsSync(connectionFile)
    ? JSON.parse(readFileSync(connectionFile, "utf8"))
    : {};
  const workerOrigin = env.SKIDBLADNIR_URL ? localUrl(env.SKIDBLADNIR_URL) : undefined;
  const connections = {};
  for (const name of ["mimir", "sindri"]) {
    const upper = name.toUpperCase();
    if (!env[upper + "_URL"]) continue;
    connections[name] = {
      url: localUrl(env[upper + "_URL"]),
      token: env[upper + "_TOKEN_FILE"]
        ? readFileSync(env[upper + "_TOKEN_FILE"], "utf8").trim()
        : env[upper + "_TOKEN"],
    };
    if (!connections[name].token)
      throw Error(`${upper}_TOKEN or ${upper}_TOKEN_FILE required`);
  }
  for (const name of ["mimir", "sindri"])
    if (Object.hasOwn(savedConnections, name)) {
      if (savedConnections[name])
        connections[name] = {
          url: localUrl(savedConnections[name].url),
          token: String(savedConnections[name].token),
        };
      else delete connections[name];
    }
  // The access token, operator code and signed-in sessions survive a restart (an update, a
  // reboot), so restarting never signs anyone out. Both files are owner-only: they are secrets.
  const authFile = join(dataDir, "auth.json"),
    sessionFile = join(dataDir, "sessions.json");
  const writePrivate = (file, value) => {
    const temporary = file + ".tmp";
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  };
  const readPrivate = (file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
  const saved = readPrivate(authFile) ?? {};
  const store = new Store(dataDir),
    clients = new Map(),
    sessions = new Map(
      Object.entries(readPrivate(sessionFile) ?? {}).filter(
        ([, s]) => s && typeof s.expires === "number" && s.expires > Date.now(),
      ),
    ),
    inFlight = new Set();
  const saveSessions = () =>
    writePrivate(sessionFile, Object.fromEntries(sessions));
  // An empty value would match an empty submission, so it counts as not set.
  const token =
      env.HEIMDALL_TOKEN ||
      (typeof saved.token === "string" && saved.token) ||
      randomBytes(24).toString("base64url"),
    operatorCode =
      options.operatorCode ||
      (typeof saved.operatorCode === "string" && saved.operatorCode) ||
      randomBytes(8).toString("hex");
  if (saved.token !== token || saved.operatorCode !== operatorCode)
    writePrivate(authFile, { token, operatorCode });
  let timer;
  let closing = false;
  const broadcast = () => {
    if (closing) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (closing) return;
      let data;
      // A throw in a timer would end the process; the next change sends a fresh snapshot.
      try {
        data = JSON.stringify(hub.snapshot());
      } catch {
        return;
      }
      for (const res of clients.keys()) {
        if (res.writableLength > 2 * 1024 * 1024) {
          res.destroy();
          clients.delete(res);
        } else res.write(`event: snapshot\ndata: ${data}\n\n`);
      }
    }, 100);
  };
  let hub = new Hub(connections, store, broadcast, workerOrigin);
  const web = resolve(
    options.webDir ??
      process.env.HEIMDALL_WEB_DIR ??
      fileURLToPath(new URL("../../dist/", import.meta.url)),
  );
  const heartbeatMs = options.heartbeatMs ?? 15000;
  let boundPort = port;
  // Separate counts: a token holder must not be able to reset the operator-code lockout.
  const attempts = {
    login: { failures: 0, lockedUntil: 0 },
    unlock: { failures: 0, lockedUntil: 0 },
  };
  const failedAttempt = (kind) => {
    if (++attempts[kind].failures >= 5)
      attempts[kind] = { failures: 0, lockedUntil: Date.now() + 60000 };
  };
  const server = createServer(async (req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader(
      "content-security-policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      const hosts = [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`];
      // Browsers share cookies between ports of one host, so each instance names its own.
      const cookieName = "heimdall_" + boundPort;
      if (!hosts.includes(req.headers.host))
        throw Object.assign(Error("Invalid host"), { status: 403 });
      if (
        req.headers.origin &&
        !hosts.some((h) => req.headers.origin === "http://" + h)
      )
        throw Object.assign(Error("Cross-origin request denied"), {
          status: 403,
        });
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;
      if (!path.startsWith("/api/")) {
        if (req.method !== "GET")
          throw Object.assign(Error("Method not allowed"), { status: 405 });
        const asset =
          path === "/" ? "index.html" : decodeURIComponent(path).slice(1);
        let file = resolve(web, asset);
        if (!file.startsWith(web + "/"))
          throw Object.assign(Error("Not found"), { status: 404 });
        // The app routes by path (/pipeline, /docs/glossary): a path without a file extension
        // that is not a file is one of its pages, so it gets the app. Missing assets stay 404.
        if (!existsSync(file) && !extname(asset))
          file = resolve(web, "index.html");
        if (!existsSync(file) || !statSync(file).isFile())
          throw Object.assign(Error("Not found"), { status: 404 });
        res.setHeader(
          "content-type",
          {
            ".html": "text/html",
            ".js": "text/javascript",
            ".css": "text/css",
            ".svg": "image/svg+xml",
          }[extname(file)] ?? "application/octet-stream",
        );
        res.end(readFileSync(file));
        return;
      }
      if (req.method === "POST" && req.headers["x-heimdall-request"] !== "1")
        throw Object.assign(Error("Missing same-origin request header"), {
          status: 403,
        });
      if (path === "/api/login" && req.method === "POST") {
        if (Date.now() < attempts.login.lockedUntil)
          throw Object.assign(
            Error("Too many attempts. Try again in one minute."),
            { status: 429 },
          );
        const b = await body(req);
        if (!equals(b.token, token)) {
          failedAttempt("login");
          throw Object.assign(Error("Invalid access token"), { status: 401 });
        }
        attempts.login.failures = 0;
        // Sessions are only ever added here, so pruning here keeps the map bounded.
        for (const [id, s] of sessions)
          if (s.expires < Date.now()) sessions.delete(id);
        const sid = randomBytes(32).toString("base64url");
        sessions.set(sid, {
          expires: Date.now() + SESSION_MS,
          operator: false,
          approvalSecret: null,
        });
        saveSessions();
        res.setHeader("set-cookie", sessionCookie(cookieName, sid));
        return json(res, 200, { ok: true });
      }
      const sid = new RegExp(`(?:^|;\\s*)${cookieName}=([^;]+)`).exec(
        req.headers.cookie ?? "",
      )?.[1];
      const session = sessions.get(sid);
      if (!session || session.expires < Date.now()) {
        if (sessions.delete(sid)) saveSessions();
        throw Object.assign(
          Error("Sign in with the access token printed in the launcher."),
          { status: 401 },
        );
      }
      if (session.approvalSecret && session.approvalExpiresAt <= Date.now()) {
        session.approvalSecret = null;
        saveSessions();
      }
      // Sliding expiry: a session in use is renewed (at most daily) and lasts a week from then.
      if (session.expires - Date.now() < SESSION_MS - 86400000) {
        session.expires = Date.now() + SESSION_MS;
        saveSessions();
        res.setHeader("set-cookie", sessionCookie(cookieName, sid));
      }
      if (path === "/api/logout" && req.method === "POST") {
        sessions.delete(sid);
        saveSessions();
        for (const [stream, owner] of clients) if (owner === sid) stream.end();
        res.setHeader(
          "set-cookie",
          `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
        );
        return json(res, 200, { ok: true });
      }
      if (path === "/api/session")
        return json(res, 200, {
          operator: session.operator,
          pairedSindri: !!session.approvalSecret,
          ...(session.approvalSecret && session.approvalExpiresAt
            ? { approvalExpiresAt: session.approvalExpiresAt }
            : {}),
        });
      if (path === "/api/unlock" && req.method === "POST") {
        if (Date.now() < attempts.unlock.lockedUntil)
          throw Object.assign(Error("Too many attempts. Try later."), {
            status: 429,
          });
        const b = await body(req);
        if (!equals(b.code, operatorCode)) {
          failedAttempt("unlock");
          throw Object.assign(Error("Incorrect operator code"), {
            status: 403,
          });
        }
        attempts.unlock.failures = 0;
        session.operator = true;
        saveSessions();
        store.audit({
          actor: "local operator",
          action: "operator.unlock",
          outcome: "confirmed",
        });
        return json(res, 200, { operator: true });
      }
      if (path === "/api/pair" && req.method === "POST") {
        if (!session.operator)
          throw Object.assign(Error("Unlock operator controls first"), {
            status: 403,
          });
        const b = await body(req);
        const r = await request(connections.sindri, "/v1/approval-session", {
          method: "POST",
          body: JSON.stringify({ pairingCode: b.code, channel: "web" }),
        });
        // Without a secret every Sindri control would be refused later, so this is no pairing.
        if (typeof r?.approvalSecret !== "string" || !r.approvalSecret)
          throw Object.assign(
            Error("Sindri did not return an approval secret"),
            {
              status: 502,
            },
          );
        session.approvalSecret = r.approvalSecret;
        const expiresAt = Date.parse(r.expiresAt);
        session.approvalExpiresAt = Number.isFinite(expiresAt) ? expiresAt : undefined;
        saveSessions();
        return json(res, 200, { paired: true, expiresAt: r.expiresAt });
      }
      if (path === "/api/config" && req.method === "GET")
        return json(res, 200, {
          connections: Object.fromEntries(
            Object.entries(connections).map(([k, c]) => [
              k,
              { url: c.url, authenticated: !!c.token },
            ]),
          ),
          preferences: store.preferences(),
        });
      if (path === "/api/preferences" && req.method === "POST") {
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || !/^[\w-]{16,100}$/.test(key))
          throw Error("Idempotency key required");
        const value = validatePreferences(await body(req));
        const fingerprint = hash("preferences:" + JSON.stringify(value));
        const prior = store.receipt(key);
        if (prior) {
          if (prior.hash !== fingerprint)
            throw Object.assign(Error("Idempotency conflict"), { status: 409 });
          return json(res, prior.status, JSON.parse(prior.json));
        }
        const next = { ...store.preferences(), ...value };
        store.savePreferences(next);
        store.audit({
          actor: "local user",
          action: "preferences.update",
          key,
          outcome: "confirmed",
        });
        const result = { preferences: next };
        store.receiptPut(key, fingerprint, 200, result);
        broadcast();
        return json(res, 200, result);
      }
      if (path === "/api/notifications/read" && req.method === "POST") {
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || !/^[\w-]{16,100}$/.test(key))
          throw Error("Idempotency key required");
        const b = await body(req);
        if (typeof b.id !== "string" || b.id.length > 500)
          throw Error("Invalid notification");
        store.markNotification(b.id);
        store.audit({
          actor: "local user",
          action: "notification.read",
          id: b.id,
          key,
          outcome: "confirmed",
        });
        broadcast();
        return json(res, 200, { ok: true });
      }
      if (path === "/api/connections" && req.method === "POST") {
        if (!session.operator)
          throw Object.assign(Error("Unlock operator controls first"), {
            status: 403,
          });
        const b = await body(req),
          key = req.headers["idempotency-key"];
        if (typeof key !== "string" || !/^[\w-]{16,100}$/.test(key))
          throw Error("Idempotency key required");
        if (!["mimir", "sindri"].includes(b.source))
          throw Error("Unknown source");
        if (!["save", "test", "disconnect"].includes(b.action))
          throw Error("Unknown connection action");
        const fingerprint = hash(JSON.stringify(b));
        const prior = store.receipt(key);
        if (prior) {
          if (prior.hash !== fingerprint)
            throw Object.assign(Error("Idempotency conflict"), { status: 409 });
          return json(res, prior.status, JSON.parse(prior.json));
        }
        const next =
          b.action === "disconnect"
            ? null
            : {
                url: localUrl(b.url),
                token:
                  typeof b.token === "string" && b.token
                    ? b.token
                    : connections[b.source]?.token,
              };
        if (next && !next.token) throw Error("A source token is required");
        if (next) {
          try {
            const answer = await request(
              next,
              b.source === "mimir" ? "/v1/snapshot" : "/v1/projects",
            );
            // Any 200 is not enough: a different local service, or the other source, would pass.
            if (
              !Array.isArray(
                answer[b.source === "mimir" ? "missions" : "projects"],
              )
            )
              throw Error("Not this source");
          } catch (e) {
            throw Object.assign(
              Error(
                "Connection test failed. Check the origin, token and source server.",
              ),
              { status: e.status ?? 502 },
            );
          }
        }
        if (b.action !== "test") {
          hub.stop();
          if (next) connections[b.source] = next;
          else delete connections[b.source];
          savedConnections[b.source] = next;
          const temporary = connectionFile + ".tmp";
          writeFileSync(temporary, JSON.stringify(savedConnections), {
            mode: 0o600,
          });
          chmodSync(temporary, 0o600);
          renameSync(temporary, connectionFile);
          store.clearSource(b.source);
          for (const sess of sessions.values()) sess.approvalSecret = null;
          saveSessions();
          hub = new Hub(connections, store, broadcast, workerOrigin);
          void hub.start();
        }
        store.audit({
          actor: "local operator",
          action: "connection." + b.action,
          source: b.source,
          key,
          outcome: "confirmed",
        });
        const result = { ok: true, source: b.source, action: b.action };
        store.receiptPut(key, fingerprint, 200, result);
        return json(res, 200, result);
      }
      const telemetry = /^\/api\/agents\/([\w-]+)\/telemetry$/.exec(path);
      if (telemetry && req.method === "GET") {
        const agent = hub.state.mimir.agents?.find(
          (a) => a.id === telemetry[1],
        );
        if (!agent?.runtimeSessionId)
          throw Object.assign(Error("Agent session is unavailable"), {
            status: 404,
          });
        const sessionId = encodeURIComponent(agent.runtimeSessionId);
        const [info, terminal] = await Promise.allSettled([
          request(connections.mimir, `/v1/sessions/${sessionId}`),
          request(
            connections.mimir,
            `/v1/sessions/${sessionId}/terminal?lines=500`,
          ),
        ]);
        return json(
          res,
          200,
          hub.clean({
            agent,
            info: info.status === "fulfilled" ? info.value : null,
            terminal: terminal.status === "fulfilled" ? terminal.value : null,
            errors: [info, terminal]
              .filter((x) => x.status === "rejected")
              .map((x) => x.reason.message),
            capturedAt: new Date().toISOString(),
          }),
        );
      }
      // Mimir's attention list (budgets at their warning fraction or used up, with spend and
      // limits), read-only: the Raise budget form shows the current numbers from it.
      if (path === "/api/attention" && req.method === "GET")
        return json(
          res,
          200,
          hub.clean(await request(connections.mimir, "/v1/attention")),
        );
      if (path === "/api/harnesses" && req.method === "GET")
        return json(
          res,
          200,
          hub.clean(await request(connections.mimir, "/v1/harnesses")),
        );
      if (path === "/api/fleet" && req.method === "GET")
        return json(
          res,
          200,
          hub.clean(await request(connections.mimir, "/v1/fleet")),
        );
      if (path === "/api/supervisors" && req.method === "GET")
        return json(
          res,
          200,
          hub.clean(await request(connections.mimir, "/v1/supervisors")),
        );
      const supervisor = /^\/api\/supervisors\/([\w-]+)$/.exec(path);
      if (supervisor && req.method === "GET")
        return json(
          res,
          200,
          hub.clean(
            await request(
              connections.mimir,
              `/v1/supervisors/${supervisor[1]}`,
            ),
          ),
        );
      if (path === "/api/snapshot") return json(res, 200, hub.snapshot());
      if (path === "/api/events") {
        const before = url.searchParams.get("before");
        if (before !== null && !/^\d{1,15}$/.test(before))
          throw Error("before must be an event sequence number");
        return json(res, 200, {
          events: store.events(Object.fromEntries(url.searchParams)),
        });
      }
      if (path === "/api/stream") {
        // Built before the headers go out, so a failure here is still an ordinary error answer.
        const first = JSON.stringify(hub.snapshot());
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        res.write(`event: snapshot\ndata: ${first}\n\n`);
        clients.set(res, sid);
        const ping = setInterval(() => {
          if (!sessions.has(sid) || session.expires < Date.now())
            return res.end();
          res.write(": heartbeat\n\n");
        }, heartbeatMs);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      const artifact = /^\/api\/artifacts\/([\w-]+)$/.exec(path);
      if (artifact && req.method === "GET")
        return json(res, 200, await hub.artifact(artifact[1]));
      // Sindri's read-only Guide. POST only because it carries a question: it changes nothing,
      // so a signed-in read session is enough (no operator unlock, no idempotency key). Sindri
      // validates the body and rate-limits; its 422/429/503 come back as they are.
      if (path === "/api/details/guide/ask" && req.method === "POST") {
        const question = JSON.stringify(await body(req));
        let answer;
        try {
          answer = await request(connections.sindri, "/v1/guide/ask", {
            method: "POST",
            body: question,
            // Sindri's rate limit is per token; every Heimdall operator shares this one, so each
            // signed-in session gets its own bucket. A one-way hash: the session ID stays here.
            headers: {
              "x-guide-client": createHash("sha256")
                .update("guide-client:" + sid)
                .digest("hex"),
            },
            timeoutMs: 120000,
          });
        } catch (e) {
          if (e.name === "TimeoutError") e.status = 504;
          e.status ??= 502;
          throw e;
        }
        return json(res, 200, hub.clean(answer));
      }
      if (path.startsWith("/api/details/") && req.method === "GET") {
        const upstream =
          stewardDetail(path, url.searchParams) ?? workDetail(path);
        if (upstream)
          return json(
            res,
            200,
            hub.clean(await request(connections.sindri, upstream)),
          );
        const jarl = jarlDetail(path, url.searchParams);
        if (jarl) {
          let answer;
          try {
            answer = await request(connections.sindri, jarl);
          } catch (e) {
            // These lists always exist where Jarl does; a missing job or project is an ordinary 404.
            if (
              e.status === 404 &&
              !jarl.startsWith("/v1/jarl/jobs/") &&
              e.message !== "project not found"
            )
              throw Object.assign(
                Error(
                  "This version of Sindri does not include Jarl. Update Viking Factory to use it.",
                ),
                { status: 404, code: "jarl_unavailable" },
              );
            throw e;
          }
          return json(res, 200, hub.clean(answer));
        }
      }
      const detail =
        /^\/api\/details\/(specs|plans|intakes|deliveries|questions|local|profile)\/([\w-]+)$/.exec(
          path,
        );
      if (detail && req.method === "GET") {
        const [, kind, id] = detail;
        const upstream =
          kind === "questions"
            ? `/v1/specs/${id}/questions`
            : kind === "local"
              ? `/v1/deliveries/${id}/local`
              : kind === "profile"
                ? `/v1/projects/${id}/profile`
                : `/v1/${kind}/${id}`;
        const raw = await request(connections.sindri, upstream);
        const cleaned = hub.clean(raw);
        // The form saves what it shows, so it must know when a value was replaced for display.
        if (kind === "profile")
          cleaned.altered = JSON.stringify(cleaned) !== JSON.stringify(raw);
        if (kind === "local") {
          // A patch has to apply byte for byte, so the display rewrite skips it. It is the
          // operator's own repository diff; only this app's source tokens are still withheld.
          const tokens = Object.values(connections)
            .map((c) => c?.token)
            .filter(Boolean);
          const exact = (shown, patch) => {
            if (typeof patch !== "string" || !shown) return;
            shown.patchExact = !tokens.some((t) => patch.includes(t));
            if (shown.patchExact) shown.patch = patch;
          };
          exact(cleaned.result, raw.result?.patch);
          exact(cleaned.result?.followUp, raw.result?.followUp?.patch);
        }
        return json(res, 200, cleaned);
      }
      if (path === "/api/commands" && req.method === "POST") {
        if (!session.operator)
          throw Object.assign(
            Error(
              "Read-only session. Unlock operator controls in Connections.",
            ),
            { status: 403 },
          );
        // An uploaded context file (an image is up to 10 MB, a third larger as base64).
        const c = await body(req, 14 * 1024 * 1024 + 65536);
        if (
          typeof c.reason !== "string" ||
          !c.reason.trim() ||
          c.reason.length > 2000
        )
          throw Object.assign(Error("An audit reason is required"), {
            status: 422,
          });
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || !/^[\w-]{16,100}$/.test(key))
          throw Object.assign(Error("An idempotency key is required"), {
            status: 422,
          });
        const fingerprint = hash(JSON.stringify(c)),
          prior = store.receipt(key);
        if (prior) {
          if (prior.hash !== fingerprint)
            throw Object.assign(
              Error("Idempotency key was used for a different command"),
              { status: 409 },
            );
          return json(res, prior.status, JSON.parse(prior.json));
        }
        const route = commandRoute(c);
        // An integrated execution approval must preserve Sindri's human approval factor.
        if (c.action === "approval.decide") {
          const approval = hub.state.mimir.approvals?.find(
            (a) => a.id === c.id,
          );
          if (!approval)
            throw Object.assign(Error("Approval unavailable; refresh first"), {
              status: 409,
            });
          const owner = hub.state.sindri.executions.find(
            (e) => e.execution.mimirMissionId === approval.missionId,
          );
          if (owner) {
            route.source = "sindri";
            route.approval = true;
            route.path = `/v1/executions/${owner.execution.id}/approvals/${c.id}`;
          } else if (
            connections.sindri &&
            hub.state.sources.sindri?.status !== "connected"
          )
            throw Object.assign(
              Error(
                "Sindri disconnected; approval ownership cannot be confirmed",
              ),
              { status: 409 },
            );
        }
        const approval = route.source === "sindri" ? session.approvalSecret : null;
        if (
          route.source === "sindri" &&
          route.pairing !== false &&
          !approval
        )
          throw Object.assign(
            Error(
              "Pair with Sindri in Connections before issuing its controls",
            ),
            { status: 403, code: "pairing_required" },
          );
        // Only final outcomes get a receipt. A resend after a timeout or source error is
        // forwarded with the same key, and the source's own idempotency answers it.
        // The browser says which type it accepts; Sindri's own record decides, so an approval
        // can never be sent without the approval factor under a mislabelled type.
        if (c.action === "steward.accept") {
          const { decision } = await request(
            connections.sindri,
            `/v1/steward/decisions/${encodeURIComponent(c.id)}`,
          );
          if (decision?.type !== c.decisionType)
            throw Object.assign(
              Error(
                "This decision is not the type shown. Refresh the Autonomy page and review it again.",
              ),
              { status: 409 },
            );
        }
        if (inFlight.has(key))
          throw Object.assign(
            Error(
              "This command is still waiting for the source. Its outcome will appear here; check the Pipeline before sending again.",
            ),
            { status: 409, retryable: true },
          );
        inFlight.add(key);
        const timeoutMs =
          options.commandTimeout?.(c.action) ??
          commandTimeout(c.action, c.body);
        // Everything after the key is taken sits inside the try, so the key is always released.
        try {
          store.audit({
            actor: "local operator",
            action: c.action,
            id: c.id,
            reason: c.reason,
            key,
            outcome: "requested",
          });
          const headers = (step = "") => ({
            "idempotency-key": key + step,
            "x-heimdall-audit": key,
            ...(route.source === "sindri" && route.approval
              ? { "x-sindri-approval": approval }
              : {}),
          });
          // A chained control's first steps (submit before approve). A step already done (a
          // resend, or submitted elsewhere) is not a failure: the control itself decides.
          for (const [i, path] of (route.before ?? []).entries()) {
            try {
              await request(connections[route.source], path, {
                method: "POST",
                headers: headers(`:before${i}`),
                body: "{}",
                timeoutMs,
              });
            } catch (e) {
              if (!(e.status === 409 && e.code === "invalid_state")) throw e;
            }
          }
          let result = await request(connections[route.source], route.path, {
            method: route.method,
            headers: headers(),
            body: JSON.stringify(route.body),
            timeoutMs,
          });
          // Then the follow-on step (propose, start, draft). The control is confirmed either
          // way; a failed follow-on is reported with it so the page can say what is left to do.
          let followUp;
          const steps = route.then ? [route.then].flat() : [];
          for (const [i, step] of steps.entries()) {
            try {
              const next = [thenRequest(step, c, result)].flat();
              for (const [j, req] of next.entries()) {
                try {
                  const more = await request(connections[route.source], req.path, {
                    method: "POST",
                    // The first step keeps its old key, so a resend continues the same request.
                    headers: headers(i === 0 && j === 0 ? ":then" : `:then${i}.${j}`),
                    body: JSON.stringify(req.body),
                    timeoutMs,
                  });
                  result = { ...result, ...more };
                } catch (e) {
                  if (!(req.doneOk && e.status === 409 && e.code === "invalid_state")) throw e;
                }
              }
            } catch (e) {
              followUp = {
                action: step,
                message: hub.clean(e.message ?? String(e)),
              };
              break;
            }
          }
          const response = hub.clean({
            confirmed: true,
            source: route.source,
            result,
            ...(followUp ? { followUp } : {}),
          });
          store.receiptPut(key, fingerprint, 200, response);
          store.audit({
            actor: "local operator",
            action: c.action,
            id: c.id,
            key,
            outcome: "source confirmed",
          });
          await hub.refresh();
          return json(res, 200, response);
        } catch (e) {
          const timedOut = e.name === "TimeoutError";
          const status = timedOut ? 504 : (e.status ?? 502);
          const unpaired =
            route.source === "sindri" &&
            e.status === 403 &&
            e.code === "approval_required";
          if (unpaired && session.approvalSecret === approval) {
            session.approvalSecret = null;
            saveSessions();
          }
          const working = e.code === "idempotency_in_progress";
          // A Sindri older than need IDs refuses the field; the page then decides how to resend.
          const needUnsupported =
            c.action === "jarl.message" &&
            c.body?.needId != null &&
            e.status === 422 &&
            JSON.stringify(e.details ?? null).includes('"needId"');
          const final = !unpaired && !working && status < 500;
          // Refusals the page explains from their details: a PR import matching no single project,
          // a document decided meanwhile, a pull request that moved since planning.
          const choose = [
            "project_required",
            "already_decided",
            "pr_changed_since_plan",
          ].includes(e.code);
          const response = {
            message: timedOut
              ? `The source did not answer within ${timeoutWords(timeoutMs)}. The work may still be running: check the Pipeline before retrying. Sending again with the same details continues this request instead of starting a second one.`
              : working
                ? "The source is still working on this request. Check the Pipeline, and send again later to collect the result."
                : unpaired
                  ? session.approvalSecret
                    ? "The previous approval pairing expired. Send the command again with the current pairing."
                    : "Sindri no longer accepts this approval pairing. Pair again under Connections, then send again."
                  : hub.clean(e.message),
            confirmed: false,
            ...(final ? {} : { retryable: true }),
            ...(unpaired ? { code: "pairing_required" } : {}),
            ...(needUnsupported ? { code: "need_id_unsupported" } : {}),
            ...(choose
              ? { code: e.code, details: hub.clean(e.details ?? null) }
              : {}),
          };
          if (final) store.receiptPut(key, fingerprint, status, response);
          store.audit({
            actor: "local operator",
            action: c.action,
            id: c.id,
            key,
            outcome: final ? "failed" : "unconfirmed; may be retried",
            status,
          });
          return json(res, status, response);
        } finally {
          inFlight.delete(key);
        }
      }
      throw Object.assign(Error("Not found"), { status: 404 });
    } catch (e) {
      // After the headers went out there is no status left to send; a second one would throw.
      if (res.headersSent) return void res.destroy();
      json(res, e.status ?? 400, {
        message: hub.clean(String(e?.message ?? e)),
        ...(["pairing_required", "jarl_unavailable"].includes(e?.code)
          ? { code: e.code }
          : {}),
        ...(e?.retryable ? { retryable: true } : {}),
      });
    }
  });
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", ok);
  });
  boundPort = server.address().port;
  void hub.start();
  return {
    url: `http://127.0.0.1:${boundPort}`,
    token,
    operatorCode,
    get hub() {
      return hub;
    },
    store,
    sessions,
    close: async () => {
      if (closing) return;
      closing = true;
      hub.stop();
      clearTimeout(timer);
      for (const r of clients.keys()) r.end();
      await new Promise((r) => server.close(r));
      store.close();
    },
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const app = await startHeimdall();
  console.log(
    `Heimdall: ${app.url}\nAccess token: ${app.token}\nOperator code: ${app.operatorCode}\nKeep this terminal open. Control+C stops Heimdall.`,
  );
  for (const sig of ["SIGINT", "SIGTERM"])
    process.on(sig, () => void app.close().then(() => process.exit(0)));
}
