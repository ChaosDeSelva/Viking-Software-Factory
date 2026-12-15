// Jarl: command routes, read handlers, alerts without duplicates, and the page's pure view logic.
import test from "node:test";
import assert from "node:assert/strict";
import { commandRoute, commandTimeout } from "../apps/server/commands.mjs";
import { listedJobs } from "../apps/server/connectors.mjs";
import { jarlDetail, timeoutWords } from "../apps/server/main.mjs";
import { attentionRecords, markListedNeeds } from "../apps/server/preferences.mjs";
import { installJarl } from "./fixture.mjs";
import { send, setup, until } from "./support.mjs";
import { decisionIn, wantsRetry } from "../../../work/ecosystem/sindri/packages/jarl/dist/words.js";
import { nextStep } from "../apps/web/src/features/workflowState.ts";
import {
  actorName,
  attemptKeys,
  answerFallback,
  answerText,
  flowSteps,
  gatesOf,
  grantOn,
  jarlBlock,
  jarlCount,
  jobStatus,
  jobsQuery,
  mergeJobs,
  needAnswer,
  needTarget,
  ownerJob,
  phaseLabel,
  replyAfter,
  sendFailureTitle,
  shownJobs,
} from "../apps/web/src/features/jarlState.ts";
import { attentionItems, scopeOf, scopedNotifications } from "../apps/web/src/features/scope.ts";
import { hrefFor, parseRoute } from "../apps/web/src/lib/router.ts";

const route = (action, body = {}, id = "J-12") => commandRoute({ action, id, body });
const summary = (r) => `${r.source} ${r.method} ${r.path} approval=${r.approval} pairing=${r.pairing !== false}`;

test("Jarl commands map to Sindri; only granting carries the approval factor and needs pairing", () => {
  assert.equal(summary(route("jarl.message", { message: "Go" }, "jarl")), "sindri POST /v1/jarl/messages approval=false pairing=false");
  assert.equal(summary(route("jarl.stop")), "sindri POST /v1/jarl/jobs/J-12/stop approval=false pairing=false");
  assert.equal(summary(route("jarl.grant", {}, "prj_demo")), "sindri PUT /v1/jarl/grants/prj_demo approval=true pairing=true");
  assert.equal(summary(route("jarl.revoke", {}, "prj_demo")), "sindri DELETE /v1/jarl/grants/prj_demo approval=false pairing=false");
  for (const action of ["jarl.message", "jarl.stop", "jarl.grant", "jarl.revoke"])
    assert.throws(() => route(action, { message: "Go" }, "../escape"), /Invalid/, action);
  assert.throws(() => route("jarl.approve"), /Unsupported operator action/);
  // Jarl answers within 45 s and a stop cancels the run first: both outlast the usual 30 s.
  assert.ok(commandTimeout("jarl.message") > 45000);
  assert.ok(commandTimeout("jarl.stop") >= 120000);
});

test("Jarl bodies are rebuilt from checked fields only", () => {
  assert.deepEqual(
    route("jarl.message", { message: " Add rate limits ", projectId: "prj_demo", source: "codex", approve: true }, "jarl").body,
    { message: "Add rate limits", source: "heimdall", projectId: "prj_demo" },
  );
  assert.deepEqual(route("jarl.message", { message: "per IP", jobId: "J-12" }).body, { message: "per IP", source: "heimdall", jobId: "J-12" });
  for (const message of [undefined, "", "  ", 5, "x".repeat(8001)])
    assert.throws(() => route("jarl.message", { message }), /message is required|too long/i, String(message).slice(0, 5));
  assert.doesNotThrow(() => route("jarl.message", { message: "x".repeat(8000) }));
  assert.throws(() => route("jarl.message", { message: "m", projectId: "../x" }), /Invalid project ID/);
  assert.throws(() => route("jarl.message", { message: "m", projectId: ["prj"] }), /Invalid project ID/);
  for (const jobId of ["12", "J-", "J-1/stop", "j-1", ["J-1"], 7])
    assert.throws(() => route("jarl.message", { message: "m", jobId }), /Invalid job ID/, String(jobId));
  assert.throws(() => route("jarl.stop", {}, "12"), /Invalid job ID/);
  // An answer names the need it settles; a need belongs to a job.
  assert.deepEqual(route("jarl.message", { message: "skip", jobId: "J-12", needId: "J-12:escalation:build" }).body, { message: "skip", source: "heimdall", jobId: "J-12", needId: "J-12:escalation:build" });
  assert.throws(() => route("jarl.message", { message: "skip", needId: "J-12:escalation:build" }, "jarl"), /needs its job/);
  // Need IDs name their task and may be long; Sindri takes up to 1,000 characters.
  assert.equal(route("jarl.message", { message: "m", jobId: "J-12", needId: "n".repeat(1000) }).body.needId.length, 1000);
  for (const needId of ["", 7, ["n"], "x".repeat(1001), "a\nb"])
    assert.throws(() => route("jarl.message", { message: "m", jobId: "J-12", needId }), /Invalid need ID/, String(needId).slice(0, 5));
  // A grant or a stop takes nothing from the browser.
  for (const action of ["jarl.grant", "jarl.revoke"]) assert.deepEqual(route(action, { expiresAt: "never" }, "prj_demo").body, {});
  assert.deepEqual(route("jarl.stop", { force: true }).body, {});
});

test("Jarl reads map to Sindri and only well-formed parameters pass", () => {
  const q = (s = "") => new URLSearchParams(s);
  assert.equal(jarlDetail("/api/details/jarl/jobs", q()), "/v1/jarl/jobs");
  assert.equal(jarlDetail("/api/details/jarl/jobs", q("projectId=prj_demo&open=1&limit=50&evil=1")), "/v1/jarl/jobs?projectId=prj_demo&open=1&limit=50");
  // The page reads every open job (up to Sindri's 500) and the 200 most recent.
  for (const [path, query] of Object.entries(jobsQuery(["prj_demo"]))) {
    const [where, search] = query.split("?");
    assert.ok(jarlDetail("/api/" + where, q(search)), path);
  }
  assert.throws(() => jarlDetail("/api/details/jarl/jobs", q("limit=501")), /Invalid limit/);
  assert.equal(jarlDetail("/api/details/jarl/jobs/J-12", q("x=1")), "/v1/jarl/jobs/J-12");
  assert.equal(jarlDetail("/api/details/jarl/grants", q("projectId=x")), "/v1/jarl/grants");
  // Never a wait: the browser polls on the snapshot, so a request must not hold a connection.
  assert.equal(jarlDetail("/api/details/jarl/updates", q("after=41&waitSeconds=50")), "/v1/jarl/updates?after=41");
  for (const path of ["jobs/12", "jobs/J-1/stop", "jobs/..%2Fx", "messages", "grants/prj_demo"])
    assert.equal(jarlDetail("/api/details/jarl/" + path, q()), null, path);
  for (const bad of ["projectId=../x", "open=yes", "open=0", "limit=0", "limit=999"])
    assert.throws(() => jarlDetail("/api/details/jarl/jobs", q(bad)), (e) => e.status === 400, bad);
  assert.throws(() => jarlDetail("/api/details/jarl/updates", q("after=-1")), (e) => e.status === 400);
});

test("reads pass through Heimdall's session; an older Sindri without Jarl gets a plain update message", async (t) => {
  const { source, call, signIn } = await setup(t);
  assert.equal((await call("details/jarl/jobs")).status, 401);
  await signIn();
  for (const path of ["jobs", "grants", "updates?after=1"]) {
    const old = await call("details/jarl/" + path);
    assert.equal(old.status, 404, path);
    const { code, message } = await old.json();
    assert.equal(code, "jarl_unavailable", path);
    assert.match(message, /Update Viking Factory/, path);
  }
  installJarl(source);
  const { jobs } = await (await call("details/jarl/jobs?projectId=prj_demo&open=1")).json();
  assert.ok(jobs.length && jobs.every((j) => j.projectId === "prj_demo" && ["working", "needs_you"].includes(j.status)));
  const one = await (await call("details/jarl/jobs/J-12")).json();
  assert.equal(one.job.id, "J-12");
  assert.ok(one.messages.length && one.events.length);
  // A missing job or project is not a missing feature.
  const noProject = await call("details/jarl/jobs?projectId=prj_gone");
  assert.equal(noProject.status, 404);
  assert.deepEqual(await noProject.json(), { message: "project not found" });
  const gone = await call("details/jarl/jobs/J-999");
  assert.equal(gone.status, 404);
  assert.equal((await gone.json()).code, undefined);
  assert.equal((await (await call("details/jarl/grants")).json()).grants[0].projectId, "prj_demo");
  assert.equal((await call("details/jarl/jobs?open=maybe")).status, 400);
});

test("message, stop and revoke work without pairing and never send the secret; granting needs both", async (t) => {
  const { source, call, signIn, operator, key } = await setup(t);
  installJarl(source);
  const cmd = (action, id, body = {}, k = key()) => call("commands", { action, id, reason: "Operator", body }, k);
  await signIn();
  assert.equal((await cmd("jarl.message", "jarl", { message: "Hi" })).status, 403, "a read-only session cannot talk to Jarl");
  assert.equal((await cmd("jarl.revoke", "prj_demo")).status, 403);
  await operator({ pair: false });
  const last = (method, path) => source.requests.findLast((r) => r.method === method && r.path === path);

  const refused = await cmd("jarl.grant", "prj_demo");
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, "pairing_required");
  assert.equal(last("PUT", "/v1/jarl/grants/prj_demo"), undefined, "nothing was sent");

  const said = await cmd("jarl.message", "J-12", { message: "Per IP", jobId: "J-12" });
  assert.equal(said.status, 200);
  assert.equal((await said.json()).result.job.id, "J-12");
  assert.equal(last("POST", "/v1/jarl/messages").headers["x-sindri-approval"], undefined);
  assert.equal((await cmd("jarl.revoke", "prj_demo")).status, 200);
  assert.equal(source.jarl.grants[0].grant, null);
  assert.equal((await cmd("jarl.stop", "J-12")).status, 200);
  assert.equal(source.jarl.jobs.find((j) => j.id === "J-12").status, "stopped");

  // Paired, the secret still goes with the grant alone.
  await operator();
  const granted = await cmd("jarl.grant", "prj_demo");
  assert.equal(granted.status, 200);
  assert.equal((await granted.json()).result.grant.active, true);
  assert.equal(last("PUT", "/v1/jarl/grants/prj_demo").headers["x-sindri-approval"], "sindri-human-secret");
  await cmd("jarl.message", "jarl", { message: "Status?" });
  await cmd("jarl.revoke", "prj_demo");
  for (const [m, p] of [["POST", "/v1/jarl/messages"], ["DELETE", "/v1/jarl/grants/prj_demo"], ["POST", "/v1/jarl/jobs/J-12/stop"]])
    assert.equal(last(m, p).headers["x-sindri-approval"], undefined, p);
});

test("an older Sindri that refuses the need's ID says so in a code the page acts on", async (t) => {
  const { source, call, operator, key } = await setup(t);
  installJarl(source);
  await operator({ pair: false });
  source.jarl.noNeedId = true;
  const body = (b) => ({ action: "jarl.message", id: "J-12", reason: "Message", body: b });
  const refused = await call("commands", body({ message: "Per hour", jobId: "J-12", needId: "need_q" }), key());
  assert.equal(refused.status, 422);
  assert.equal((await refused.json()).code, "need_id_unsupported");
  // Without it the same Sindri takes the answer, and other refusals keep their own words.
  assert.equal((await call("commands", body({ message: "Per hour", jobId: "J-12" }), key())).status, 200);
  source.intercept = (req, res) => req.url === "/v1/jarl/messages" && (send(res, 422, { error: { code: "validation_failed", message: "request validation failed", details: [{ path: ["message"] }] } }), true);
  const other = await call("commands", body({ message: "Per hour", jobId: "J-12", needId: "need_q" }), key());
  assert.equal((await other.json()).code, undefined);
});

test("an old open job is listed even when the recent read is full of newer finished ones", async (t) => {
  const { source, call, operator } = await setup(t);
  installJarl(source);
  await operator({ pair: false });
  const finished = source.jarl.jobs.find((j) => j.status === "delivered");
  const at = new Date(Date.now() + 1000).toISOString();
  for (let i = 0; i < 205; i++)
    source.jarl.jobs.unshift({ ...finished, id: "J-" + (100 + i), title: "Finished " + i, createdAt: at, updatedAt: at });
  const read = async (path) => (await call(path)).json();
  const { open, recent } = jobsQuery(["prj_demo"]);
  const [openJobs, recentJobs] = [await read(open), await read(recent)];
  assert.equal(recentJobs.jobs.length, 200);
  assert.equal(recentJobs.jobs.some((j) => j.id === "J-12"), false, "the open job is older than the newest 200");
  const merged = mergeJobs(openJobs, recentJobs);
  assert.ok(merged.jobs.some((j) => j.id === "J-12"));
  assert.equal(merged.cut, true);
});

test("a message resent while the first is on its way says so and may be sent again", async (t) => {
  const { source, call, operator, key } = await setup(t);
  installJarl(source);
  await operator({ pair: false });
  let release;
  const held = new Promise((r) => (release = r));
  let reached = 0;
  source.intercept = async (req, res) => {
    if (req.url !== "/v1/jarl/messages") return false;
    reached += 1;
    await held;
    send(res, 200, { done: true, messageSeq: 1, reply: "ok", job: null });
    return true;
  };
  const k = key();
  const body = { action: "jarl.message", id: "jarl", reason: "Message", body: { message: "Once" } };
  const first = call("commands", body, k);
  await until(() => reached, "the first message");
  const second = await call("commands", body, k);
  assert.equal(second.status, 409);
  assert.equal((await second.json()).retryable, true);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await call("commands", body, k)).status, 200, "the receipt answers the resend");
  assert.equal(reached, 1);
});

const links = (over = {}) => ({ intakeId: null, specId: null, planId: null, executionId: null, ...over });
const need = (kind, over = {}) => ({ id: "n-" + kind, kind, text: kind + "?", recommendation: null, answerIn: "ui", href: "/jarl?job=J-1", ...over });
/** A need with the ID Sindri gives it: job, kind and the record it is about. */
const about = (kind, subject, over = {}) => need(kind, { id: `J-1:${kind}:${subject}`, ...over });
const job = (over = {}) => ({
  id: "J-1", projectId: "sp_a", projectName: "A", title: "Job", request: "Do it", status: "needs_you", phase: "questions",
  links: links(), needs: [], summary: "", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", finishedAt: null, ...over,
});

test("the snapshot keeps a trimmed, well-formed list of Jarl's open jobs", () => {
  const [row] = listedJobs({ jobs: [job({ needs: [need("question")] }), null, { id: "J-2" }, { ...job(), id: "nope" }] });
  assert.equal(row.request, undefined, "the full request stays out of every snapshot");
  assert.deepEqual(row.needs.map((n) => n.id), ["n-question"]);
  assert.equal(listedJobs({ jobs: [job(), null, { id: "J-2" }] }).length, 1);
  assert.deepEqual(listedJobs({}), []);
  assert.deepEqual(listedJobs(null), []);
});

const factory = (jobs, over = {}) => ({
  sources: {},
  mimir: {
    projects: [], crews: [], agents: [],
    missions: [{ id: "m_1", projectId: "sp_a", status: "active" }],
    tasks: [{ id: "t_1", missionId: "m_1", title: "T", status: "blocked", blockedReason: "budget_exceeded" }],
    approvals: [{ id: "apr_1", missionId: "m_1", action: "net", status: "pending" }],
  },
  sindri: {
    projects: [{ id: "sp_a", name: "A", repoPath: "/r/a" }, { id: "sp_b", name: "B", repoPath: "/r/b" }],
    specs: [{ id: "spc_r", projectId: "sp_a", status: "review", version: 1 }, { id: "spc_d", projectId: "sp_a", status: "draft", version: 1 }],
    plans: [{ id: "pln_r", projectId: "sp_a", status: "review", version: 1 }],
    intakes: [], deliveries: [],
    executions: [{
      execution: { id: "exe_1", projectId: "sp_a", mimirMissionId: "m_1", status: "running" },
      tasks: [{ planTaskId: "build", mimirTaskId: "t_1", escalation: { reason: "failed twice" } }], gates: [],
    }],
    jarlJobs: jobs,
    ...over,
  },
});
const run = links({ specId: "spc_r", planId: "pln_r", executionId: "exe_1" });

test("a need another alert already carries is marked with it, so it is counted once", () => {
  const marked = (j, over) => markListedNeeds(factory([j], over))[0].needs.map((n) => n.listedAs);
  assert.deepEqual(marked(job({ links: run, needs: [need("spec_approval")] })), ["specs:spc_r"]);
  assert.deepEqual(marked(job({ links: run, needs: [need("plan_approval")] })), ["plans:pln_r"]);
  assert.deepEqual(marked(job({ links: run, needs: [about("agent_permission", "apr_1")] })), ["approvals:apr_1"]);
  assert.deepEqual(marked(job({ links: run, needs: [about("budget", "exe_1:build:1")] })), ["tasks:t_1"]);
  assert.deepEqual(marked(job({ links: run, needs: [about("escalation", "exe_1:build:2")] })), ["escalation:exe_1:build"]);
  // A draft is in no alert yet, and questions and problems are Jarl's own.
  assert.deepEqual(marked(job({ links: links({ specId: "spc_d" }), needs: [need("spec_approval")] })), [null]);
  assert.deepEqual(marked(job({ links: run, needs: [need("question"), need("problem"), need("brand_new")] })), [null, null, null]);
  // Another run says nothing about this one.
  assert.deepEqual(marked(job({ links: links({ executionId: "exe_other" }), needs: [about("escalation", "exe_1:build:2")] })), [null]);
  assert.deepEqual(marked(job({ links: run, needs: [about("escalation", "exe_0:build:2")] })), [null]);
});

// Two or three records of each kind, in another order than Jarl's needs.
const crowded = (needs, change = () => {}) => {
  const state = factory([job({ links: run, needs })]);
  const held = (id) => ({ id, missionId: "m_1", title: id, status: "blocked", blockedReason: "budget_exceeded" });
  state.mimir.approvals = ["apr_c", "apr_b", "apr_a"].map((id) => ({ id, missionId: "m_1", action: "net", status: "pending" }));
  state.mimir.tasks = [held("t_docs"), held("t_build"), { ...held("t_test"), status: "in_progress", blockedReason: null }];
  state.sindri.executions[0].tasks = [
    { planTaskId: "build", mimirTaskId: "t_build", escalation: null },
    { planTaskId: "test", mimirTaskId: "t_test", escalation: { reason: "failed twice" } },
    { planTaskId: "lint:ui", mimirTaskId: "t_lint", escalation: { reason: "failed" } },
    { planTaskId: "docs", mimirTaskId: "t_docs", escalation: null },
  ];
  change(state);
  state.sindri.jarlJobs = markListedNeeds(state);
  return { state, listed: state.sindri.jarlJobs[0].needs.map((n) => n.listedAs) };
};

test("needs of one kind each find their own record, whatever the order", () => {
  assert.deepEqual(
    crowded([about("agent_permission", "apr_a"), about("agent_permission", "apr_b"), about("agent_permission", "apr_c")]).listed,
    ["approvals:apr_a", "approvals:apr_b", "approvals:apr_c"],
  );
  assert.deepEqual(crowded([about("budget", "exe_1:build:1"), about("budget", "exe_1:docs:3")]).listed, ["tasks:t_build", "tasks:t_docs"]);
  // A task whose budget ran out after a failure is listed by its escalation, not by another held task.
  assert.deepEqual(crowded([about("budget", "exe_1:test:2"), about("budget", "exe_1:docs:1")]).listed, ["escalation:exe_1:test", "tasks:t_docs"]);
  assert.deepEqual(crowded([about("escalation", "exe_1:lint:ui:1"), about("escalation", "exe_1:test:2")]).listed, ["escalation:exe_1:lint:ui", "escalation:exe_1:test"]);
});

test("a need whose record is gone or unnamed is never given another one", () => {
  const permissions = [about("agent_permission", "apr_a"), about("agent_permission", "apr_b")];
  // Mimir no longer lists A; Jarl still asks about both.
  const gone = crowded(permissions, (s) => (s.mimir.approvals = s.mimir.approvals.filter((a) => a.id !== "apr_a")));
  assert.deepEqual(gone.listed, [null, "approvals:apr_b"]);
  assert.deepEqual(needTarget(permissions[0], job({ links: run }), gone.listed[0]), { label: "Open Quality & approvals", page: "quality-approvals" });
  assert.deepEqual(attentionRecords(gone.state).filter((r) => r.kind === "jarl").map((r) => r.row.id), ["J-1"], "B has its own alert already");
  // Mimir lists A as decided: the link opens A, and a decision already made is no new alert.
  const decided = crowded(permissions, (s) => (s.mimir.approvals.find((a) => a.id === "apr_a").status = "approved"));
  assert.deepEqual(decided.listed, ["approvals:apr_a", "approvals:apr_b"]);
  assert.deepEqual(attentionRecords(decided.state).filter((r) => r.kind === "jarl"), []);
  // Another mission's permission, a run-wide budget, a task not waiting on one, and IDs that name nothing.
  assert.deepEqual(crowded([permissions[0]], (s) => (s.mimir.approvals.find((a) => a.id === "apr_a").missionId = "m_2")).listed, [null]);
  assert.deepEqual(crowded([about("budget", "exe_1:run-budget:0")]).listed, [null]);
  assert.deepEqual(crowded([about("budget", "exe_1:docs:1")], (s) => (s.mimir.tasks = [])).listed, [null]);
  assert.deepEqual(crowded([about("budget", "exe_1:gone:1"), about("escalation", "exe_1:build:1")]).listed, [null, null]);
  assert.deepEqual(crowded(["agent_permission", "budget", "escalation"].map((k) => need(k))).listed, [null, null, null]);
});

test("notifications and counts carry each open need exactly once, under its project", () => {
  const state = factory([
    job({ links: run, needs: [need("question", { text: "Per IP or per key?" }), need("spec_approval"), about("escalation", "exe_1:build:2")] }),
    job({ id: "J-2", projectId: "sp_b", needs: [need("problem")] }),
  ]);
  state.sindri.jarlJobs = markListedNeeds(state);
  const records = attentionRecords(state);
  assert.deepEqual(records.filter((r) => r.kind === "jarl").map((r) => r.id), ["jarl:J-1:n-question", "jarl:J-2:n-problem"]);
  const [asked] = records.filter((r) => r.kind === "jarl");
  assert.match(asked.title, /Jarl needs you: Per IP or per key\?/);
  assert.equal(asked.row.id, "J-1");
  assert.equal(records.filter((r) => r.id === "specs:spc_r").length, 1);
  assert.equal(records.filter((r) => r.kind === "escalation").length, 1);
  const a = scopeOf(state, "/r/a"), all = scopeOf(state, "all");
  assert.deepEqual(scopedNotifications(records, a).filter((n) => n.kind === "jarl").map((n) => n.row.id), ["J-1"]);
  assert.equal(jarlCount(a), 1);
  assert.equal(jarlCount(all), 2);
  const items = attentionItems(all, () => "run").filter((i) => i.kind === "jarl");
  assert.deepEqual(items.map((i) => [i.open.kind, i.open.row.id]), [["jarl", "J-1"], ["jarl", "J-2"]]);
  assert.equal(jarlCount(scopeOf(factory(undefined), "all")), 0);
});

test("an open need reaches the snapshot's notifications; a Jarl outage keeps the last list", async (t) => {
  const { app, source, operator } = await setup(t);
  await operator({ pair: false });
  assert.equal(app.hub.state.sources.sindri.status, "connected", "an older Sindri stays connected");
  assert.deepEqual(app.hub.state.sindri.jarlJobs, []);
  installJarl(source);
  await app.hub.refresh();
  await until(() => app.hub.snapshot().notifications.some((n) => n.kind === "jarl" && n.active), "Jarl's question");
  const before = app.hub.state.sindri.jarlJobs.length;
  assert.ok(before);
  assert.ok(source.requests.some((r) => r.path === "/v1/jarl/jobs?open=1&limit=500"), "every open job, as the page reads them");
  source.intercept = (req, res) => req.url.startsWith("/v1/jarl/") && (send(res, 500, {}), true);
  await app.hub.refresh();
  assert.equal(app.hub.state.sindri.jarlJobs.length, before);
  assert.equal(app.hub.state.sources.sindri.status, "connected");
});

test("a snapshot read while one source is still refreshing keeps each need marked", async (t) => {
  const { app, source, operator } = await setup(t);
  await operator({ pair: false });
  // J-11's plan is in review, so its need is listed under Quality.
  source.workflow ??= { projects: [{ id: "prj_demo", name: "Invoice library", repoPath: "/example/invoice" }], specs: [], plans: [], intakes: [], deliveries: [] };
  installJarl(source);
  await app.hub.refresh();
  const marked = () => app.hub.state.sindri.jarlJobs.find((j) => j.id === "J-11")?.needs[0]?.listedAs;
  assert.equal(marked(), "plans:pln_j11");
  let release;
  const held = new Promise((r) => (release = r));
  let holding = 0;
  source.holdSnapshot = async () => {
    holding += 1;
    await held;
  };
  // Mimir is held; Sindri's part lands meanwhile.
  const refreshing = app.hub.refresh();
  await until(() => holding, "Mimir's read");
  const before = app.hub.state.sindri;
  await until(() => app.hub.state.sindri !== before, "Sindri's part of the refresh");
  assert.equal(marked(), "plans:pln_j11", "between the two sources");
  release();
  await refreshing;
  assert.equal(marked(), "plans:pln_j11");
});

test("the page route and its links", () => {
  assert.equal(parseRoute("/jarl", "?job=J-12").page, "jarl");
  assert.equal(parseRoute("/jarl", "?job=J-12").params.get("job"), "J-12");
  assert.equal(hrefFor("jarl", { job: "J-12" }), "/jarl?job=J-12");
});

test("jobs needing the operator come first, then working ones, then the newest finished", () => {
  const rows = [
    job({ id: "J-1", status: "delivered", updatedAt: "2026-12-05T00:00:00Z" }),
    job({ id: "J-2", status: "working", updatedAt: "2026-12-01T00:00:00Z" }),
    job({ id: "J-3", status: "needs_you", updatedAt: "2026-12-01T00:00:00Z" }),
    job({ id: "J-4", status: "needs_you", updatedAt: "2026-12-02T00:00:00Z" }),
    job({ id: "J-5", status: "failed", updatedAt: "2026-12-06T00:00:00Z" }),
    job({ id: "J-6", status: "mystery", projectId: "sp_b", updatedAt: "2026-12-07T00:00:00Z" }),
  ];
  assert.deepEqual(shownJobs(rows, () => true).map((j) => j.id), ["J-4", "J-3", "J-2", "J-6", "J-5", "J-1"]);
  assert.deepEqual(shownJobs(rows, (j) => j.projectId === "sp_b").map((j) => j.id), ["J-6"]);
  // Open jobs are read on their own, so old open ones are never cut off by newer finished ones.
  assert.deepEqual(jobsQuery(["sp_a"]), { open: "details/jarl/jobs?projectId=sp_a&open=1&limit=500", recent: "details/jarl/jobs?projectId=sp_a&limit=200" });
  assert.deepEqual(jobsQuery(null), { open: "details/jarl/jobs?open=1&limit=500", recent: "details/jarl/jobs?limit=200" });
  assert.deepEqual(jobsQuery(["a", "b"]), jobsQuery(null));
  const old = job({ id: "J-1", status: "needs_you" }), fresh = job({ id: "J-1", status: "working" });
  const recent = Array.from({ length: 200 }, (_, i) => job({ id: "J-" + (i + 2), status: "delivered" }));
  const merged = mergeJobs({ jobs: [old] }, { jobs: recent });
  assert.equal(merged.jobs.length, 201);
  assert.equal(merged.cut, true, "a full page may hide older finished jobs");
  assert.deepEqual(mergeJobs({ jobs: [fresh] }, { jobs: [old] }), { jobs: [fresh], cut: false }, "the open read is the newer view of a job");
  assert.deepEqual(mergeJobs(null, null), null);
  assert.deepEqual(mergeJobs({ jobs: [old] }, null).jobs, [old]);
});

test("statuses and phases are named; unknown ones are shown as sent", () => {
  assert.deepEqual(jobStatus("needs_you"), { value: "needs_attention", label: "Needs you" });
  assert.equal(jobStatus("working").label, "Working");
  assert.deepEqual(jobStatus("paused_by_owl"), { value: "paused_by_owl", label: "paused_by_owl" });
  assert.equal(phaseLabel("plan_approval"), "Waiting for plan approval");
  assert.equal(phaseLabel("constructor"), "constructor");
});

test("delivered counts as a success only when the run's own gates all passed", () => {
  const run = (...passed) => [{ execution: { id: "e" }, plan: { tasks: passed.map((_, i) => ({ id: "t" + i })) }, gates: passed.map((p, i) => ({ planTaskId: "t" + i, passed: p })) }];
  const done = job({ status: "delivered", phase: "done", links: links({ executionId: "e" }), summary: "gates failed on 1 of 2 checked tasks" });
  assert.equal(gatesOf(done, run(true, true)), "passed");
  assert.equal(gatesOf(done, run(true, false)), "failed");
  // Not evaluated, no gates, or a run the snapshot does not carry: not known, so not a success.
  assert.equal(gatesOf(done, run(true, null)), "unknown");
  assert.equal(gatesOf(done, run()), "unknown");
  assert.equal(gatesOf(done, []), "unknown");
  // Every present gate passed, but one task was never checked: not a success either.
  const partial = run(true, true);
  partial[0].plan.tasks.push({ id: "t9" });
  assert.equal(gatesOf(done, partial), "unknown");
  // The latest result of a task counts.
  const rerun = run(false);
  rerun[0].gates.push({ planTaskId: "t0", passed: true });
  assert.equal(gatesOf(done, rerun), "passed");
  assert.equal(jobStatus("delivered", "passed").value, "delivered");
  assert.deepEqual(jobStatus("delivered", "failed"), { value: "request_changes", label: "Delivered, gates failed" });
  assert.deepEqual(jobStatus("delivered"), { value: "idle", label: "Delivered" });
  assert.equal(jobStatus("failed", "passed").value, "failed");
});

test("the flow shows what is done, what is happening and where each record opens", () => {
  const show = (j) => flowSteps(j).map((s) => `${s.id}:${s.state}:${s.inspect ?? "-"}`);
  assert.deepEqual(show(job({ status: "working", phase: "draft" })), ["spec:current:-", "plan:upcoming:-", "run:upcoming:-", "delivery:upcoming:-"]);
  assert.deepEqual(show(job({ phase: "plan_approval", links: links({ specId: "s", planId: "p" }) })), ["spec:done:specs:s", "plan:waiting:plans:p", "run:upcoming:-", "delivery:upcoming:-"]);
  const all = links({ specId: "s", planId: "p", executionId: "e" });
  assert.deepEqual(show(job({ status: "delivered", phase: "done", links: all })), ["spec:done:specs:s", "plan:done:plans:p", "run:done:execution:e", "delivery:done:deliveries:e"]);
  assert.deepEqual(show(job({ status: "failed", phase: "done", links: all })), ["spec:done:specs:s", "plan:done:plans:p", "run:failed:execution:e", "delivery:unreached:-"]);
  assert.deepEqual(show(job({ status: "stopped", phase: "plan", links: links({ specId: "s" }) })), ["spec:done:specs:s", "plan:stopped:-", "run:unreached:-", "delivery:unreached:-"]);
});

test("an interface need opens where that decision is made today, never a new path", () => {
  const j = job({ links: run });
  assert.deepEqual(needTarget(need("spec_approval"), j), { label: "Open the spec", inspect: "specs:spc_r" });
  assert.deepEqual(needTarget(need("plan_approval"), j), { label: "Open the plan", inspect: "plans:pln_r" });
  assert.deepEqual(needTarget(need("agent_permission"), j, "approvals:apr_1"), { label: "Open the permission request", inspect: "approvals:apr_1" });
  assert.deepEqual(needTarget(need("budget"), j, "tasks:t_1"), { label: "Open the blocked task", inspect: "tasks:t_1" });
  const quality = { label: "Open Quality & approvals", page: "quality-approvals" };
  assert.deepEqual(needTarget(need("agent_permission"), j), quality);
  assert.deepEqual(needTarget(need("budget"), j, "escalation:exe_1:build"), quality);
  assert.deepEqual(needTarget(need("spec_approval"), job()), quality);
  // A newer kind: Sindri's own link when it stays in Heimdall, never another origin.
  assert.deepEqual(needTarget(need("brand_new", { href: "/fleet" }), j), { label: "Open where it is decided", href: "/fleet" });
  for (const href of ["//evil.example", "https://evil.example", "/\\evil.example", "/api/logout", "/jarl?job=J-1", "javascript:alert(1)", null])
    assert.deepEqual(needTarget(need("brand_new", { href }), j), quality, String(href));
});

test("an answer is the bare text with the need it settles, so Sindri reads the decision in it", () => {
  const esc = (task) => need("escalation", { id: "J-1:escalation:" + task, answerIn: "chat", recommendation: "retry", text: `"${task}" failed after 2 attempts: tests failed. Retry, skip, replan or abort?` });
  const problem = need("problem", { id: "J-1:problem:1", answerIn: "chat", text: 'Planning failed 4 times. Say "try again" to repeat the step, or stop J-1.' });
  const q = need("question", { answerIn: "chat", text: "Per IP or per key?" });
  const two = job({ needs: [esc("build"), esc("lint"), q] });
  for (const [typed, decision] of [["skip", "skip"], ["retry", "retry"], ["yes", "retry"], ["abort", "abort"]]) {
    const sent = needAnswer(` ${typed} `, esc("build"), two);
    assert.deepEqual(sent, { message: typed, jobId: "J-1", needId: "J-1:escalation:build" });
    assert.equal(decisionIn(sent.message, "retry"), decision, typed);
  }
  const retried = needAnswer("try again", problem, job({ needs: [problem, q] }));
  assert.equal(retried.message, "try again");
  assert.equal(wantsRetry(retried.message), true);
  assert.equal(answerText(" per IP "), "per IP");
});

test("an older Sindri without need IDs gets the bare answer only when one question is open", () => {
  const q = need("question", { answerIn: "chat" }), q2 = need("question", { id: "n-2", answerIn: "chat" });
  assert.equal(answerFallback(job({ needs: [q, need("budget")] })), "resend");
  assert.equal(answerFallback(job({ needs: [q, q2] })), "conversation");
});

test("a spec or plan of an open Jarl job is Jarl's, in an archived project too, and no next step offers it", () => {
  const owned = job({ projectId: "sp_old", links: links({ specId: "spc_j", planId: "pln_j" }) });
  const state = { preferences: { archivedProjects: ["sp_old"] }, sindri: { projects: [{ id: "sp_old" }], jarlJobs: [owned] } };
  assert.equal(scopeOf(state, "all").jarlJobs.length, 0, "the archived project is out of every list");
  assert.equal(ownerJob(state, "specs", "spc_j")?.id, "J-1");
  assert.equal(ownerJob(state, "plans", "pln_j")?.id, "J-1");
  assert.equal(ownerJob(state, "plans", "pln_other"), null);
  const lists = { intakes: [], executions: [], jarlJobs: [owned] };
  const spec = (status) => ({ id: "spc_j", status, projectId: "sp_old" });
  const plan = (status) => ({ id: "pln_j", status, version: 1, specId: "spc_j", projectId: "sp_old" });
  const inReview = nextStep({ ...lists, specs: [spec("review")], plans: [] });
  assert.match(inReview.text, /Jarl's job J-1/);
  assert.doesNotMatch(inReview.text, /Approve and plan/);
  assert.match(nextStep({ ...lists, specs: [spec("approved")], plans: [plan("review")] }).text, /Jarl's job J-1.*Approve for Jarl/);
  // Approved: Jarl plans or starts it itself.
  assert.equal(nextStep({ ...lists, specs: [spec("approved")], plans: [] }), null);
  assert.equal(nextStep({ ...lists, specs: [spec("approved")], plans: [plan("approved")] }), null);
  assert.match(nextStep({ ...lists, jarlJobs: [], specs: [spec("approved")], plans: [] }).text, /Propose implementation plan/);
});

test("a grant counts only while active and unexpired; actors read as people", () => {
  const now = Date.parse("2026-12-14T12:00:00Z");
  const grant = { id: "g", projectId: "sp_a", grantedBy: "local:ada/web#aps_1", createdAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-31T00:00:00Z", revokedAt: null, active: true };
  assert.equal(grantOn(grant, now), true);
  assert.equal(grantOn(null, now), false);
  assert.equal(grantOn({ ...grant, active: false }, now), false);
  // It can run out between two reads; an unreadable expiry never shows as on.
  assert.equal(grantOn({ ...grant, expiresAt: "2026-12-10T00:00:00Z" }, now), false);
  assert.equal(grantOn({ ...grant, expiresAt: "soon" }, now), false);
  assert.equal(actorName("local:ada/web#aps_1"), "ada");
  assert.equal(actorName("jarl#g"), "Jarl, under your grant");
  assert.equal(actorName("jarl"), "Jarl");
  assert.equal(actorName("user"), "You");
});

test("talking to Jarl needs the operator unlock, not pairing", () => {
  assert.match(jarlBlock({}), /Unlock operator controls/);
  assert.equal(jarlBlock({ operator: true }), "");
});

test("a late reply is found by its message: the job it started, or Jarl's answer", () => {
  const user = { seq: 40, jobId: null, role: "user", text: "Add limits" };
  assert.equal(replyAfter({ messages: [user] }, 40), null);
  assert.deepEqual(replyAfter({ messages: [{ ...user, jobId: "J-9" }] }, 40), { jobId: "J-9" });
  assert.deepEqual(replyAfter({ messages: [user, { seq: 41, jobId: "J-3", role: "jarl", text: "Other job" }, { seq: 42, jobId: null, role: "jarl", text: "Which project?" }] }, 40), { text: "Which project?" });
  assert.equal(replyAfter(null, 40), null);
});

// After a replan the job's links still name the approved plan; the need names the revision.
const replanned = () => job({
  phase: "plan_approval",
  links: links({ intakeId: "i", specId: "spc_1", planId: "pln_old", executionId: "exe_1" }),
  needs: [need("plan_approval", { id: "J-1:plan_approval:pln_new", text: "Approve the revised plan (3 tasks)." })],
});

test("after a replan the approval opens, belongs to and is counted as the revised plan", () => {
  const j = replanned();
  assert.equal(needTarget(j.needs[0], j).inspect, "plans:pln_new");
  assert.equal(flowSteps(j).find((s) => s.id === "plan").inspect, "plans:pln_new");
  const state = { sources: {}, mimir: {}, sindri: {
    plans: [{ id: "pln_old", status: "approved", projectId: "sp_a", version: 1 }, { id: "pln_new", status: "review", projectId: "sp_a", version: 2 }],
    specs: [], executions: [], deliveries: [], jarlJobs: [j] } };
  assert.equal(ownerJob(state, "plans", "pln_new")?.id, "J-1");
  assert.equal(ownerJob(state, "plans", "pln_old")?.id, "J-1");
  state.sindri.jarlJobs = markListedNeeds(state);
  assert.equal(state.sindri.jarlJobs[0].needs[0].listedAs, "plans:pln_new");
  assert.deepEqual(attentionRecords(state).map((r) => r.id), ["plans:pln_new"], "one decision, one alert");
  const next = nextStep({ intakes: [], executions: [], specs: [], plans: state.sindri.plans, jarlJobs: [j] });
  assert.match(next.text, /Jarl's job J-1 waits for plan v2/);
  // A need ID of another shape falls back to the job's links.
  const plain = job({ links: links({ specId: "spc_1" }), needs: [need("spec_approval", { id: "n-x" })] });
  assert.equal(needTarget(plain.needs[0], plain).inspect, "specs:spc_1");
});

test("a late reply is Jarl's answer to this message, not another client's", () => {
  const mine = { seq: 40, jobId: null, role: "user", text: "Add limits", source: "heimdall" };
  const theirs = { seq: 41, jobId: null, role: "user", text: "Which projects are there?", source: "claude-code" };
  const toTheirs = { seq: 42, jobId: null, role: "jarl", text: "Two projects: A and B.", replyTo: 41 };
  assert.equal(replyAfter({ messages: [mine, theirs, toTheirs] }, 40), null);
  const toMine = { seq: 43, jobId: null, role: "jarl", text: "Which project?", replyTo: 40 };
  assert.deepEqual(replyAfter({ messages: [mine, theirs, toTheirs, toMine] }, 40), { text: "Which project?" });
  // A Sindri that does not say what a reply answers: the next jobless reply, as before.
  assert.deepEqual(replyAfter({ messages: [mine, { seq: 44, jobId: null, role: "jarl", text: "Done." }] }, 40), { text: "Done." });
});

test("an unknown outcome is not called a refusal, and its resend keeps its key", () => {
  assert.equal(sendFailureTitle({ retryable: true }), "Jarl may not have the message yet");
  assert.equal(sendFailureTitle({ status: 422 }), "Jarl did not get the message");
  const keys = attemptKeys();
  const first = keys.key("answer with need"), fallback = keys.key("bare answer");
  assert.notEqual(first, fallback);
  keys.settle("answer with need");
  // The resend repeats the refused first form, then the fallback, which keeps its key.
  assert.notEqual(keys.key("answer with need"), first);
  assert.equal(keys.key("bare answer"), fallback);
  keys.settle("bare answer");
  assert.notEqual(keys.key("bare answer"), fallback);
  assert.equal(timeoutWords(90000), "90 seconds");
  assert.equal(timeoutWords(30000), "30 seconds");
  assert.equal(timeoutWords(300000), "5 minutes");
});
