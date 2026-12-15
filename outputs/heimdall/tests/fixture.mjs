import { createServer } from "node:http";
/** Like Sindri's deliveries list: `workKind` and the `work` summary, built from the stored report. */
function listFields(row, report) {
  if (!report || row.work || !["research", "pr_review"].includes(report.workKind)) return row;
  const gates = (passed) => (passed.every((p) => p === true) ? true : passed.some((p) => p === false) ? false : null);
  if (report.workKind === "research") {
    const r = report.research;
    return {
      ...row,
      workKind: "research",
      work: {
        title: r.question ?? null,
        decision: r.decision?.decision ?? null,
        posted: false,
        postedUrl: null,
        verdict: null,
        prUrl: null,
        gatePassed: gates([r.gate?.passed ?? null, ...(r.factCheck ? [r.factCheck.gatePassed ?? null] : [])]),
      },
    };
  }
  const r = report.review;
  return {
    ...row,
    workKind: "pr_review",
    work: {
      title: r.pr?.title ?? null,
      decision: null,
      posted: !!r.posted,
      postedUrl: r.posted?.htmlUrl ?? null,
      verdict: r.draft?.verdict ?? null,
      prUrl: r.pr?.url ?? null,
      gatePassed: gates([r.gatePassed ?? null]),
    },
  };
}
export async function fixture() {
  const now = new Date().toISOString(),
    common = { createdAt: now, updatedAt: now, version: 1 };
  const data = {
    projects: [
      {
        ...common,
        id: "prj_demo",
        name: "Invoice library",
        repoPath: "/example/invoice",
      },
    ],
    missions: [
      {
        ...common,
        id: "msn_demo",
        projectId: "prj_demo",
        objective: "Build reliable invoice tools",
        status: "active",
      },
    ],
    crews: [
      {
        ...common,
        id: "crw_demo",
        missionId: "msn_demo",
        template: "Implementation crew",
        status: "running",
      },
    ],
    tasks: [
      {
        ...common,
        id: "tsk_demo",
        missionId: "msn_demo",
        crewId: "crw_demo",
        title: "Implement integer-cent totals",
        acceptance: "Reject negative quantities. Keep integer cents.",
        status: "running",
        attempt: 1,
        maxAttempts: 3,
        agentId: "agt_demo",
      },
      {
        ...common,
        id: "tsk_qa",
        missionId: "msn_demo",
        crewId: "crw_demo",
        title: "Review and verify totals",
        acceptance: "All regression tests pass.",
        status: "pending",
        attempt: 0,
        maxAttempts: 3,
      },
    ],
    taskDependencies: [
      { id: "dep_demo", taskId: "tsk_qa", dependsOnId: "tsk_demo" },
    ],
    agents: [
      {
        ...common,
        id: "agt_demo",
        crewId: "crw_demo",
        taskId: "tsk_demo",
        role: "implementer",
        agentKind: "codex",
        status: "running",
        runtimeSessionId: "ses_demo",
      },
    ],
    approvals: [
      {
        ...common,
        id: "apr_demo",
        missionId: "msn_demo",
        taskId: "tsk_demo",
        action: "runtime.command",
        reason: "A command requires operator approval",
        status: "pending",
      },
    ],
    worktrees: [],
    usage: {
      tokens: 12240,
      estimatedCost: 0,
      samples: 1,
      bySource: { unavailable: 1 },
    },
    cursor: "c0",
  };
  const streams = new Set(),
    requests = [];
  let disconnected = false,
    seq = 0;
  const server = createServer(async (req, res) => {
    const seen = { method: req.method, path: req.url, headers: req.headers };
    requests.push(seen);
    if (disconnected) {
      res.writeHead(503);
      res.end('{"message":"Source offline"}');
      return;
    }
    if (req.headers.authorization !== "Bearer fixture-token") {
      res.writeHead(401);
      res.end("{}");
      return;
    }
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/snapshot") {
      // Tests set `holdSnapshot` to keep Mimir's part of a refresh waiting.
      await api.holdSnapshot?.();
      return res.end(JSON.stringify(data));
    }
    if (req.url === "/v1/attention" && req.method === "GET")
      return res.end(JSON.stringify({ items: api.attention }));
    // Like Mimir: new crew limits, then tasks held only by that budget are ready again.
    const budget = /^\/v1\/crews\/([\w-]+)\/budget$/.exec(req.url);
    if (budget && req.method === "PATCH") {
      let b = "";
      for await (const chunk of req) b += chunk;
      seen.body = b;
      if (await api.intercept?.(req, res, b)) return;
      const input = JSON.parse(b);
      const current = api.budgets[budget[1]] ?? { version: 0, limitTokens: null, limitCost: null };
      if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
        res.writeHead(409);
        return res.end('{"error":{"code":"conflict","message":"budget version changed"}}');
      }
      const next = (api.budgets[budget[1]] = {
        ...current,
        ...("limitTokens" in input ? { limitTokens: input.limitTokens } : {}),
        ...("limitCost" in input ? { limitCost: input.limitCost } : {}),
        ...("onUnknown" in input ? { onUnknown: input.onUnknown } : {}),
        version: current.version + 1,
      });
      // Allowing unknown usage is what releases a budget_uncertain hold.
      const released = (t) =>
        t.blockedReason === "budget_exceeded" ||
        (t.blockedReason === "budget_uncertain" && next.onUnknown === "allow");
      for (const t of data.tasks)
        if (t.crewId === budget[1] && released(t))
          Object.assign(t, { status: "ready", blockedReason: undefined });
      return res.end(JSON.stringify({ budget: { id: "bgt_" + budget[1], crewId: budget[1], ...next }, changed: true }));
    }
    if (req.url.startsWith("/v1/events?"))
      return res.end(
        JSON.stringify({ events: [], hasMore: false, lastCursor: "c0" }),
      );
    if (req.url === "/v1/events/stream") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    // Sindri planning records are opt-in: tests assign `workflow` to serve them.
    const flow = api.workflow;
    if (req.url === "/v1/projects" && req.method === "GET")
      return res.end(
        JSON.stringify({ projects: flow?.projects ?? data.projects }),
      );
    // Uploaded context files, when the flow has any.
    if (req.url === "/v1/context-files" && req.method === "GET")
      return res.end(JSON.stringify({ files: flow?.contextFiles ?? [] }));
    const listed = /^\/v1\/(specs|plans|intakes|deliveries)\?projectId=(.+)$/.exec(
      req.url,
    );
    if (listed)
      return res.end(
        JSON.stringify({
          [listed[1]]: (flow?.[listed[1]] ?? [])
            .filter((r) => r.projectId === decodeURIComponent(listed[2]))
            .map((r) => (listed[1] === "deliveries" ? listFields(r, api.work?.reports?.[r.id]) : r)),
        }),
      );
    if (req.url.startsWith("/v1/executions?"))
      return res.end(
        JSON.stringify({
          executions: [
            ...(flow && !req.url.endsWith("=prj_demo") ? [] : [{ id: "exe_demo" }]),
            // Runs started while `workflow.authoring` is set, listed under their project.
            ...(flow?.authoring ? flow.runs ?? [] : [])
              .filter((r) => req.url.endsWith("=" + encodeURIComponent(r.projectId)))
              .map((r) => ({ id: r.view.execution.id })),
          ],
        }),
      );
    if (req.url === "/v1/executions/exe_demo")
      return res.end(JSON.stringify(api.execution));
    const tracked =
      flow?.authoring &&
      (flow.runs ?? []).find((r) => req.url === "/v1/executions/" + r.view.execution.id);
    if (tracked && req.method === "GET") return res.end(JSON.stringify(tracked.view));
    // Steward and Feedback Graph routes are opt-in: tests assign `steward` / `feedbackGraph`.
    if (
      (api.steward && req.url.startsWith("/v1/steward/")) ||
      (api.feedbackGraph && /^\/v1\/(feedback-graph\/status|projects\/[\w-]+\/feedback-graph)$/.test(req.url))
    ) {
      let b = "";
      for await (const chunk of req) b += chunk;
      seen.body = b;
      if (await api.intercept?.(req, res, b)) return;
      return autonomy(req, res, b ? JSON.parse(b) : {});
    }
    // Jarl is opt-in too (`installJarl`); without it these answer like a Sindri that has none.
    if (req.url.startsWith("/v1/jarl/")) {
      let b = "";
      for await (const chunk of req) b += chunk;
      seen.body = b;
      if (await api.intercept?.(req, res, b)) return;
      return jarl(req, res, b ? JSON.parse(b) : {});
    }
    // Work kinds are opt-in: tests assign `work` to serve skills, guidance, research and PR
    // review reports, and to answer imports and document decisions.
    const work = api.work;
    if (work && req.method === "GET") {
      if (req.url === "/v1/skills") return res.end(JSON.stringify({ skills: work.skills ?? [] }));
      if (req.url === "/v1/github/status")
        return res.end(
          JSON.stringify({ enabled: true, configured: true, ghInstalled: true, localOnly: work.localOnly ?? false }),
        );
      const guidance = /^\/v1\/projects\/([\w-]+)\/guidance$/.exec(req.url);
      if (guidance)
        return res.end(
          JSON.stringify({
            guidance: work.guidance?.[guidance[1]] ?? { projectId: guidance[1], notes: "", defaultSkillIds: [], updatedAt: null },
          }),
        );
      const preview = /^\/v1\/executions\/([\w-]+)\/review\/preview$/.exec(req.url);
      if (preview && work.previews?.[preview[1]])
        return res.end(JSON.stringify(work.previews[preview[1]]));
      const report = /^\/v1\/deliveries\/([\w-]+)$/.exec(req.url);
      // `reportHook(id, res)` may delay or fail a report read; true means it answered.
      if (report && work.reports?.[report[1]] && (await work.reportHook?.(report[1], res))) return;
      if (report && work.reports?.[report[1]])
        return res.end(JSON.stringify({ deliveryService: "fixture", report: work.reports[report[1]], prDescription: "" }));
    }
    const profile = /^\/v1\/projects\/([\w-]+)\/profile$/.exec(req.url);
    if (profile && req.method === "GET")
      return res.end(JSON.stringify({ profile: api.profiles[profile[1]] ?? {} }));
    if (profile && req.method === "PUT") {
      let b = "";
      for await (const chunk of req) b += chunk;
      seen.body = b;
      if (req.headers["x-sindri-approval"] !== "sindri-human-secret") {
        res.writeHead(403);
        return res.end(
          '{"error":{"code":"approval_required","message":"approvals need a valid approval secret"}}',
        );
      }
      const saved = (api.profiles[profile[1]] = JSON.parse(b));
      return res.end(
        JSON.stringify({
          profile: saved,
          harness: saved.checks?.length
            ? { name: "sindri-fixture-1a2b3c4d", version: "1.0.0" }
            : null,
        }),
      );
    }
    const record = /^\/v1\/(specs|plans|intakes|deliveries)\/([\w-]+)(\/local)?$/.exec(
      req.url,
    );
    if (flow && record && req.method === "GET") {
      const [, kind, id, local] = record;
      const row = flow[kind].find((r) => r.id === id);
      if (!row) {
        res.writeHead(404);
        return res.end('{"error":{"code":"not_found","message":"not found"}}');
      }
      return res.end(
        JSON.stringify(
          local
            ? { result: flow.local ?? null }
            : kind === "specs"
              ? {
                  spec: row,
                  meta: flow.meta?.[row.lineageId] ?? {},
                  lineage: flow.specs
                    .filter((r) => r.lineageId === row.lineageId)
                    .map(({ id, version, status, title }) => ({
                      id,
                      version,
                      status,
                      title,
                    })),
                }
              : kind === "deliveries"
                ? { deliveryService: "fixture", report: { executionId: id } }
                : { [kind.slice(0, -1)]: row },
        ),
      );
    }
    if (
      req.url === "/v1/executions/exe_demo/events" ||
      (flow?.authoring &&
        (flow.runs ?? []).some(
          (r) => req.url === `/v1/executions/${r.view.execution.id}/events`,
        ))
    ) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    if (req.method === "POST") {
      let b = "";
      for await (const chunk of req) b += chunk;
      seen.body = b;
      // Tests set `intercept` to answer a command themselves (slow, failing or refused).
      if (await api.intercept?.(req, res, b)) return;
      if (work) {
        const input = JSON.parse(b || "{}");
        const answer = (status, value) => {
          res.writeHead(status);
          res.end(JSON.stringify(value));
        };
        if (req.url === "/v1/intakes/import") {
          if (!input.projectId && work.importCandidates)
            return answer(422, {
              error: {
                code: "project_required",
                message: "no registered project has octo/widgets as a git remote; choose the project",
                details: { repo: "octo/widgets", candidates: work.importCandidates },
              },
            });
          const intake = {
            id: "int_pr" + String((work.imported = (work.imported ?? 0) + 1)),
            projectId: input.projectId ?? "prj_demo",
            title: "Review " + input.url,
            body: "",
            workKind: input.workKind,
          };
          flow?.intakes.push(intake);
          return answer(201, { intake });
        }
        const decide = /^\/v1\/executions\/([\w-]+)\/(accept|reject|follow-up)$/.exec(req.url);
        const report = decide && work.reports?.[decide[1]];
        if (report) {
          if (decide[2] === "follow-up") {
            const intake = {
              id: "int_follow" + decide[1],
              projectId: report.projectId ?? "prj_demo",
              title: input.question,
              body: "",
              workKind: "research",
              linkedExecutionId: decide[1],
            };
            flow?.intakes.push(intake);
            return answer(201, { intake });
          }
          if (req.headers["x-sindri-approval"] !== "sindri-human-secret")
            return answer(403, { error: { code: "approval_required", message: "approvals need a valid approval secret" } });
          const doc = report.research ?? report.proposal;
          if (doc.decision)
            return answer(409, {
              error: { code: "already_decided", message: "this document was already decided", details: { decision: doc.decision } },
            });
          doc.decision = {
            decision: decide[2] === "accept" ? "accepted" : "rejected",
            actor: "web",
            reason: input.reason ?? null,
            decidedAt: new Date().toISOString(),
          };
          return answer(200, { report });
        }
      }
      if (req.url === "/v1/approval-session") {
        if (JSON.parse(b).pairingCode !== "sindri-code") {
          res.writeHead(403);
          return res.end('{"message":"Bad pairing code"}');
        }
        return res.end(
          JSON.stringify({
            approvalSecret: "sindri-human-secret",
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          }),
        );
      }
      const act = /^\/v1\/(specs|plans)\/([\w-]+)\/(submit|approve|answer)$/.exec(
        req.url,
      );
      const target = act && flow?.[act[1]].find((r) => r.id === act[2]);
      if (target) {
        const [, kind, , verb] = act;
        const refuse = (status, code, message) => {
          res.writeHead(status);
          res.end(JSON.stringify({ error: { code, message } }));
        };
        if (verb === "submit") {
          if (target.status !== "draft")
            return refuse(409, "invalid_state", "only drafts can be submitted");
          target.status = "review";
        } else if (verb === "approve") {
          if (req.headers["x-sindri-approval"] !== "sindri-human-secret")
            return refuse(403, "approval_required", "approvals need a valid approval secret");
          if (target.status !== "review")
            return refuse(409, "invalid_state", "only records in review can be approved");
          if (
            kind === "specs" &&
            flow.meta?.[target.lineageId]?.untrustedInstructionDetected &&
            JSON.parse(b).acknowledgeUntrusted !== true
          )
            return refuse(409, "untrusted_unacknowledged", "acknowledge the flagged instructions");
          target.status = "approved";
        } else {
          // Like Sindri, an answer produces the next version of the specification.
          const revised = {
            ...target,
            id: target.id + "x",
            version: target.version + 1,
            body: {
              ...target.body,
              openQuestions: target.body.openQuestions.filter(
                (q) => q.id !== JSON.parse(b).questionId,
              ),
            },
          };
          flow.specs.push(revised);
          res.writeHead(201);
          return res.end(JSON.stringify({ spec: revised, meta: flow.meta?.[revised.lineageId] ?? {} }));
        }
        return res.end(JSON.stringify({ [kind.slice(0, -1)]: target }));
      }
      // `workflow.authoring` makes the fixture answer the authoring steps like Sindri: saving an
      // intake, drafting and answering specifications, proposing plans, starting, cancelling and
      // reworking runs. Without it these requests keep their earlier answers.
      if (flow?.authoring) {
        const input = JSON.parse(b || "{}");
        const refuse = (status, code, message) => {
          res.writeHead(status);
          res.end(JSON.stringify({ error: { code, message } }));
          return true;
        };
        const created = (value) => {
          res.writeHead(201);
          res.end(JSON.stringify(value));
          return true;
        };
        const n = () => String(++flow.authored).padStart(2, "0");
        flow.authored ??= 0;
        flow.runs ??= [];
        if (req.url === "/v1/projects") {
          const project = { ...input, id: "prj_new" + n() };
          flow.projects.push(project);
          return created({ project });
        }
        const draft = (projectId, intakeId, request) => {
          const id = "spc_new" + n();
          const spec = {
            id,
            projectId,
            ...(intakeId ? { intakeId } : {}),
            lineageId: "ln_" + id,
            version: 1,
            status: "draft",
            title: "Drafted: " + request.trim().slice(0, 40),
            body: {
              problem: request.trim(),
              goals: [],
              acceptanceCriteria: [{ id: "AC1", text: "It works", verification: "test" }],
              openQuestions: [
                {
                  id: "q-scope",
                  text: "Which modules are in scope?",
                  blocking: true,
                  recommendation: "Only the totals module",
                  rationale: "The request names totals only.",
                },
              ],
            },
          };
          flow.specs.push(spec);
          return spec;
        };
        if (req.url === "/v1/intakes") {
          if (!String(input.title ?? "").trim())
            return refuse(422, "validation_failed", "title is required");
          const intake = {
            id: "int_new" + n(),
            projectId: input.projectId,
            title: input.title,
            body: input.body,
            ...(input.workKind ? { workKind: input.workKind } : {}),
          };
          flow.intakes.push(intake);
          return created({ intake });
        }
        if (req.url === "/v1/director/draft") {
          // Sindri trims the request and refuses an empty one.
          if (!String(input.request ?? "").trim())
            return refuse(422, "validation_failed", "request: must not be empty");
          if (input.intakeId && !flow.intakes.some((i) => i.id === input.intakeId))
            return refuse(404, "not_found", "intake not found");
          return created({ spec: draft(input.projectId, input.intakeId, input.request), meta: {} });
        }
        if (req.url === "/v1/plans/propose") {
          const spec = flow.specs.find((s) => s.id === input.specId);
          if (!spec) return refuse(404, "not_found", "specification not found");
          if (spec.status !== "approved")
            return refuse(409, "invalid_state", "only an approved specification can be planned");
          const id = "pln_new" + n();
          const plan = {
            id,
            projectId: spec.projectId,
            lineageId: "lp_" + id,
            version: 1,
            status: "draft",
            specId: spec.id,
            tasks: [
              { id: "build", objective: "Build it", budget: { wallClockMinutes: 10 }, maxRetries: 1, dependsOn: [], inputs: [], outputs: [], acceptanceCriteria: ["AC1"] },
            ],
          };
          flow.plans.push(plan);
          return created({ plan, versions: [] });
        }
        const rework = /^\/v1\/deliveries\/([\w-]+)\/rework$/.exec(req.url);
        if (rework) {
          const delivery = flow.deliveries.find((d) => d.id === rework[1]);
          if (!delivery) return refuse(404, "not_found", "delivery not found");
          if (!String(input.feedback ?? "").trim())
            return refuse(422, "validation_failed", "feedback is required");
          return created({ rework: { id: "rwk_" + n() }, spec: draft(delivery.projectId, undefined, input.feedback) });
        }
        if (req.url === "/v1/executions") {
          const plan = flow.plans.find((r) => r.id === input.planId);
          if (!plan) return refuse(404, "not_found", "plan not found");
          if (plan.status !== "approved")
            return refuse(409, "invalid_state", "only an approved plan can be started");
          const view = {
            execution: { id: "exe_new" + n(), planId: plan.id, projectId: plan.projectId, status: "running" },
            plan,
            tasks: [],
            gates: [],
          };
          flow.runs.push({ projectId: plan.projectId, view });
          return created(view);
        }
        const cancel = /^\/v1\/executions\/([\w-]+)\/cancel$/.exec(req.url);
        const run = cancel && flow.runs.find((r) => r.view.execution.id === cancel[1]);
        if (run) {
          if (["verified_pending_review", "cancelled", "failed"].includes(run.view.execution.status))
            return refuse(409, "invalid_state", "the execution has finished; there is nothing to cancel");
          run.view.execution.status = "cancelled";
          return res.end(JSON.stringify(run.view));
        }
      }
      if (flow && req.url === "/v1/executions") {
        const plan = flow.plans.find((r) => r.id === JSON.parse(b).planId);
        res.writeHead(201);
        return res.end(
          JSON.stringify({
            execution: { id: "exe_started", planId: plan.id, status: "running" },
            plan,
            tasks: [],
          }),
        );
      }
      if (req.url === "/v1/executions/exe_demo/cancel") {
        const run = api.execution.execution;
        if (["verified_pending_review", "cancelled", "failed"].includes(run.status)) {
          res.writeHead(409);
          return res.end(
            JSON.stringify({
              error: {
                code: "invalid_state",
                message: `the execution has finished (${run.status}); there is nothing to cancel`,
              },
            }),
          );
        }
        run.status = "cancelled";
        return res.end(JSON.stringify(api.execution));
      }
      if (req.url === "/v1/executions/exe_demo/approvals/apr_demo") {
        if (req.headers["x-sindri-approval"] !== "sindri-human-secret") {
          res.writeHead(403);
          return res.end('{"message":"Human factor required"}');
        }
        data.approvals[0].status = JSON.parse(b).decision;
        return res.end(JSON.stringify({ approval: data.approvals[0] }));
      }
      if (req.url === "/v1/missions/msn_demo/pause")
        data.missions[0].status = "paused";
      else if (req.url === "/v1/missions/msn_demo/resume")
        data.missions[0].status = "active";
      else {
        res.writeHead(409);
        return res.end('{"message":"Source rejected this action"}');
      }
      return res.end(JSON.stringify({ mission: data.missions[0] }));
    }
    res.writeHead(404);
    res.end("{}");
  });
  // Answers like Sindri's steward and Feedback Graph routes, from `api.steward` and `api.feedbackGraph`.
  function autonomy(req, res, input) {
    const send = (status, value) => {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    };
    const refuse = (status, code, message) => send(status, { error: { code, message } });
    const approved = req.headers["x-sindri-approval"] === "sindri-human-secret";
    const url = new URL(req.url, "http://fixture");
    const fg = api.feedbackGraph;
    const fgStatus = () =>
      fg?.status ?? { configured: false, enabled: false, url: null, reachable: null, error: null };
    if (url.pathname === "/v1/feedback-graph/status") return send(200, fgStatus());
    const fgProject = /^\/v1\/projects\/([\w-]+)\/feedback-graph$/.exec(url.pathname);
    if (fgProject) {
      const entry = (fg.projects[fgProject[1]] ??= {
        auto: null,
        link: { projectKey: null, source: "none" },
        lessons: [],
        error: null,
      });
      if (req.method === "PUT") {
        const key = input.projectKey;
        entry.link =
          key === null
            ? { projectKey: entry.auto, source: entry.auto ? "auto" : "none" }
            : { projectKey: key, source: "override" };
      }
      const { auto: _auto, ...shown } = entry;
      return send(200, shown);
    }
    const st = api.steward;
    const status = () => ({ running: st.running, types: st.types, feedbackGraph: fgStatus() });
    if (url.pathname === "/v1/steward/status") return send(200, status());
    if (url.pathname === "/v1/steward/modes" && req.method === "PUT") {
      if (!approved) return refuse(403, "approval_required", "approvals need a valid approval secret");
      const row = st.types.find((t) => t.type === input.type);
      if (!row) return refuse(404, "not_found", "unknown decision type");
      if (input.mode === "auto" && !row.autoAllowed)
        return refuse(422, "validation_failed", "approvals are never automatic");
      row.mode = input.mode;
      return send(200, { types: st.types });
    }
    if (/^\/v1\/steward\/(pause|resume)$/.test(url.pathname)) {
      st.running = url.pathname.endsWith("resume");
      return send(200, status());
    }
    if (url.pathname === "/v1/steward/decisions") {
      const q = url.searchParams;
      return send(200, {
        decisions: st.decisions
          .filter(
            (d) =>
              (!q.get("projectId") || d.projectId === q.get("projectId")) &&
              (!q.get("type") || d.type === q.get("type")) &&
              (!q.get("status") || d.status === q.get("status")),
          )
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      });
    }
    if (url.pathname === "/v1/steward/notes") {
      if (req.method === "POST") {
        const note = {
          id: "note_" + (st.notes.length + 1),
          projectId: input.projectId ?? null,
          decisionId: null,
          author: "operator",
          text: input.text,
          createdAt: new Date().toISOString(),
        };
        st.notes.unshift(note);
        return send(201, { note });
      }
      const projectId = url.searchParams.get("projectId");
      return send(200, {
        notes: st.notes.filter((n) => !projectId || n.projectId === projectId || n.projectId === null),
      });
    }
    const act = /^\/v1\/steward\/decisions\/([\w-]+)(?:\/(accept|reject|rollback|notes))?$/.exec(url.pathname);
    const decision = act && st.decisions.find((d) => d.id === act[1]);
    if (!decision) return refuse(404, "not_found", "decision not found");
    const verb = act[2];
    if (!verb && req.method === "GET") return send(200, { decision });
    const now = new Date().toISOString();
    if (verb === "accept" || verb === "reject") {
      if (verb === "accept" && ["spec.approve", "plan.approve"].includes(decision.type) && !approved)
        return refuse(403, "approval_required", "approvals need a valid approval secret");
      if (decision.status !== "pending")
        return refuse(409, "invalid_state", "only a pending decision can be decided");
      decision.status =
        verb === "reject"
          ? "rejected"
          : input.value !== undefined && input.value !== decision.recommendation.value
            ? "changed"
            : "accepted";
      if (input.value !== undefined) decision.recommendation = { ...decision.recommendation, value: input.value };
      decision.decidedAt = now;
    } else if (verb === "rollback") {
      if (!decision.reversible || !["accepted", "changed", "applied"].includes(decision.status))
        return refuse(409, "invalid_state", "only an applied, reversible decision can be rolled back");
      decision.status = "rolled_back";
    } else if (verb === "notes") {
      decision.notes.push({
        id: "note_d" + (decision.notes.length + 1),
        projectId: decision.projectId,
        decisionId: decision.id,
        author: "operator",
        text: input.text,
        createdAt: now,
      });
    } else return refuse(405, "method_not_allowed", "method not allowed");
    return send(200, { decision });
  }
  // Answers like Sindri's Jarl routes, from `api.jarl`.
  function jarl(req, res, input) {
    const answer = (status, value) => {
      res.writeHead(status);
      res.end(JSON.stringify(value));
    };
    const refuse = (status, code, message) => answer(status, { error: { code, message } });
    const st = api.jarl;
    if (!st) return refuse(404, "not_found", "route not found");
    const url = new URL(req.url, "http://fixture"), q = url.searchParams;
    const at = new Date().toISOString();
    const open = (j) => ["working", "needs_you"].includes(j.status);
    const note = (jobId, type, text, actor = "jarl") =>
      st.events.push({ seq: ++st.seq, jobId, type, text, reason: null, confidence: null, actor, createdAt: at });
    const say = (jobId, role, text, source = null) => {
      const message = { seq: ++st.seq, jobId, role, text, source, createdAt: at };
      st.messages.push(message);
      return message;
    };
    if (url.pathname === "/v1/jarl/grants") return answer(200, { grants: st.grants });
    const granted = /^\/v1\/jarl\/grants\/([\w-]+)$/.exec(url.pathname);
    if (granted) {
      const row = st.grants.find((g) => g.projectId === granted[1]);
      if (!row) return refuse(404, "not_found", "project not found");
      if (req.method === "DELETE") {
        // Like Sindri, the list shows only a grant in force; the answer shows the one it ended.
        const ended = row.grant && { ...row.grant, active: false, revokedAt: at };
        row.grant = null;
        return answer(200, { grant: ended });
      }
      if (req.headers["x-sindri-approval"] !== "sindri-human-secret")
        return refuse(403, "approval_required", "approvals need a valid approval secret");
      row.grant = {
        id: "grt_" + ++st.seq, projectId: row.projectId, grantedBy: "local:ada/web#aps_7", createdAt: at,
        expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(), revokedAt: null, active: true,
      };
      return answer(200, { grant: row.grant });
    }
    if (url.pathname === "/v1/jarl/jobs" && q.get("projectId") && !st.grants.some((g) => g.projectId === q.get("projectId")))
      return refuse(404, "not_found", "project not found");
    if (url.pathname === "/v1/jarl/jobs")
      return answer(200, {
        // Newest first, cut at `limit` (Sindri's default is 50).
        jobs: st.jobs
          .filter((j) => (!q.get("projectId") || j.projectId === q.get("projectId")) && (!q.get("open") || open(j)))
          .toSorted((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .slice(0, Number(q.get("limit") ?? 50)),
      });
    if (url.pathname === "/v1/jarl/updates") {
      const after = Number(q.get("after") ?? 0), later = (x) => x.seq > after;
      return answer(200, { cursor: st.seq, jobs: [], messages: st.messages.filter(later), events: st.events.filter(later) });
    }
    if (url.pathname === "/v1/jarl/messages" && req.method === "POST") {
      // `noNeedId`: a Sindri older than need IDs, whose strict body refuses the field.
      if (st.noNeedId && input.needId !== undefined)
        return answer(422, { error: { code: "validation_failed", message: "request validation failed", details: [{ code: "unrecognized_keys", keys: ["needId"], path: [], message: "Unrecognized key: \"needId\"" }] } });
      const asked = say(input.jobId ?? null, "user", input.message, input.source);
      // `late`: interpreting outlasts the wait; the test adds the answer itself.
      if (st.late) return answer(200, { done: false, messageSeq: asked.seq, reply: "", job: null });
      let job = st.jobs.find((j) => j.id === input.jobId) ?? null;
      let reply;
      if (job) {
        // With a need ID only that need is settled; without one, as Jarl would read it, every question.
        job.needs = job.needs.filter((n) => n.answerIn !== "chat" || (input.needId !== undefined && n.id !== input.needId));
        if (!job.needs.length && open(job)) Object.assign(job, { status: "working", summary: "Revising the spec with your answer." });
        note(job.id, "question.answered", "Passed your answer on to the spec.");
        reply = "Thanks. I'm revising the spec with that.";
      } else if (input.message.endsWith("?")) reply = "Two jobs need you: J-12 and J-11.";
      else {
        job = {
          id: "J-" + (13 + st.started++), projectId: input.projectId, projectName: "Invoice library", title: input.message.slice(0, 60),
          request: input.message, status: "working", phase: "draft", links: { intakeId: null, specId: null, planId: null, executionId: null },
          needs: [], summary: "Drafting the spec.", createdAt: at, updatedAt: at, finishedAt: null,
        };
        st.jobs.unshift(job);
        asked.jobId = job.id;
        note(job.id, "job.started", "Started the job.");
        reply = `Started ${job.id}. Drafting the spec.`;
      }
      say(job?.id ?? null, "jarl", reply);
      return answer(200, { done: true, messageSeq: asked.seq, reply, job });
    }
    const one = /^\/v1\/jarl\/jobs\/(J-\d+)(\/stop)?$/.exec(url.pathname);
    const job = one && st.jobs.find((j) => j.id === one[1]);
    if (!job) return refuse(404, "not_found", "job not found");
    if (one[2]) {
      Object.assign(job, { status: "stopped", needs: [], summary: "You stopped this job.", finishedAt: at, updatedAt: at });
      note(job.id, "job.stopped", "Stopped the job.", "user");
      return answer(200, { job });
    }
    const of = (x) => x.jobId === job.id;
    return answer(200, { job, messages: st.messages.filter(of), events: st.events.filter(of) });
  }
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const api = {
    // Jarl `{ jobs, messages, events, grants, seq, started, late }` (see `installJarl`).
    jarl: null,
    // Steward state `{ running, types, decisions, notes }`; null leaves those routes unanswered.
    steward: null,
    // Feedback Graph `{ status, projects: { [projectId]: { auto, link, lessons, error } } }`.
    feedbackGraph: null,
    intercept: null,
    workflow: null,
    // `{ skills, guidance, reports, previews, importCandidates }` keyed by project or execution ID.
    work: null,
    // Execution profiles by Sindri project ID, as saved through PUT.
    profiles: {},
    // Mimir's `/v1/attention` items, and crew budgets as changed through PATCH, by crew ID.
    attention: [],
    budgets: {},
    execution: {
      execution: { id: "exe_demo", mimirMissionId: "msn_demo" },
      tasks: [],
      gates: [],
    },
    data,
    requests,
    url: `http://127.0.0.1:${server.address().port}`,
    emit() {
      const event = {
        id: "evt_" + ++seq,
        type: "task.output",
        sequence: seq,
        occurredAt: new Date().toISOString(),
        missionId: "msn_demo",
        taskId: "tsk_demo",
        payload: { text: "Running regression tests" },
      };
      for (const s of streams)
        s.write(
          `id: c${seq}\nevent: task.output\ndata: ${JSON.stringify(event)}\n\n`,
        );
      return event;
    },
    disconnect() {
      disconnected = true;
      for (const s of streams) s.end();
    },
    reconnect() {
      disconnected = false;
    },
    close: async () => {
      for (const s of streams) s.end();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
  return api;
}

/**
 * Research, PR review and unknown-kind records for `prj_demo`: plans, deliveries, an intake, and
 * the `work` routes (skills, guidance, reports, review preview, a PR import that asks for the
 * project). Adds to `source.workflow`, or starts one.
 */
export function installWorkKinds(source) {
  const flow = (source.workflow ??= {
    projects: [{ id: "prj_demo", name: "Invoice library", repoPath: "/example/invoice" }],
    specs: [],
    plans: [],
    intakes: [],
    deliveries: [],
  });
  const plan = (id, kind) => ({
    id,
    projectId: "prj_demo",
    lineageId: "lp_" + id,
    version: 1,
    status: "approved",
    title: "Plan for " + kind,
    work: { kind },
    tasks: [],
  });
  flow.plans.push(
    plan("pln_res", "research"),
    plan("pln_rev", "pr_review"),
    plan("pln_odd", "audit"),
    plan("pln_plan", "proposal"),
  );
  const delivery = (id, planId) => ({ id, executionId: id, projectId: "prj_demo", planId, status: "verified_pending_review" });
  flow.deliveries.push(
    delivery("exe_research", "pln_res"),
    delivery("exe_review", "pln_rev"),
    delivery("exe_odd", "pln_odd"),
    delivery("exe_plan", "pln_plan"),
    // An earlier version the accepted plan replaced: off the waiting list.
    {
      ...delivery("exe_replaced", "pln_plan"),
      workKind: "proposal",
      work: {
        kind: "proposal",
        title: "Replaced config plan",
        decision: null,
        replacedBy: "exe_accepted",
        gatePassed: false,
        changesRequested: true,
      },
    },
    // An accepted plan: on Documents, and offered as context on New work.
    {
      ...delivery("exe_accepted", "pln_plan"),
      workKind: "proposal",
      work: {
        kind: "proposal",
        title: "Accepted config plan",
        decision: "accepted",
        decidedAt: "2026-11-17T08:03:42.411Z",
        decidedBy: "local:jacob/web#aps_1",
        gatePassed: true,
      },
    },
  );
  flow.contextFiles = [
    { id: "cf_notes", name: "call-notes.md", kind: "markdown", mime: "text/markdown", bytes: 2048, createdAt: "2026-11-17T08:00:00Z" },
  ];
  flow.intakes.push({ id: "int_odd", projectId: "prj_demo", title: "Mystery intake", body: "", workKind: "audit" });
  // A Revise of the plan: its intake links the delivered plan, and its spec waits for approval.
  flow.plans.find((p) => p.id === "pln_plan").specId = "spc_plan";
  const spec = (id, status, title, intakeId) => ({
    id, projectId: "prj_demo", lineageId: "ls_" + id, version: 1, status, title, intakeId,
    body: { goal: title, acceptanceCriteria: [], openQuestions: [] },
  });
  flow.specs.push(
    spec("spc_plan", "approved", "Config plan", "int_plan"),
    spec("spc_revision", "draft", "Config plan, revised", "int_revision"),
  );
  flow.intakes.push({
    id: "int_revision", projectId: "prj_demo", title: "Revise: fix the findings", body: "",
    workKind: "proposal", linkedExecutionId: "exe_plan",
  });
  source.work = {
    skills: [
      { id: "sk_sec", name: "Security review", description: "Look for injection and secrets" },
      { id: "sk_style", name: "House style", description: "" },
    ],
    guidance: {
      prj_demo: { projectId: "prj_demo", notes: "", defaultSkillIds: ["sk_sec"], updatedAt: null },
      sp_ledger: { projectId: "sp_ledger", notes: "", defaultSkillIds: ["sk_style"], updatedAt: null },
    },
    reports: {
      exe_research: {
        workKind: "research",
        projectId: "prj_demo",
        guidance: {
          skills: [{ id: "sk_sec", name: "Security review", digest: "sha256:abcdef0123456789" }],
          projectNotesDigest: null,
          requestNotes: "Be brief",
          requestNotesDigest: "sha256:1234567890abcdef",
        },
        research: {
          question: "Why do totals drift?",
          sourcesAllowed: { code: true, feedbackGraph: true, web: false },
          planTaskId: "research",
          document: {
            markdown:
              "## Answer\n\nRounding happens per line [1][2].\n\n## Findings\n\nFloats are used for money [1, 2].\n\n## Open questions\n\nNone.\n\n## Sources\n\n1. src/total.ts:4\n2. lesson-7\n",
            artifactId: "art_doc",
          },
          sources: [
            { id: "1", kind: "file", ref: "src/total.ts:4" },
            { id: "2", kind: "lesson", ref: "lesson-7", title: "Never use floats for money", private: true },
          ],
          sourcesArtifactId: "art_src",
          containsPrivateSources: true,
          gate: { passed: true, failures: [] },
          factCheck: {
            planTaskId: "fact-check",
            verdict: "approve",
            findings: [{ id: "fc1", severity: "minor", message: "Line 4 rounds, not line 5", file: "src/total.ts", line: 4 }],
            reviewArtifactId: null,
            gatePassed: true,
          },
          decision: null,
        },
      },
      exe_review: {
        workKind: "pr_review",
        projectId: "prj_demo",
        review: {
          pr: { owner: "octo", repo: "widgets", number: 7, url: "https://github.com/octo/widgets/pull/7", title: "Add totals cache", baseSha: "b0", headSha: "h0" },
          verdict: "request_changes",
          summary: "The agent's summary",
          markdown: null,
          findings: [],
          draft: {
            version: 2,
            verdict: "comment",
            summary: "The cache is unbounded.",
            findings: [
              { id: "f1", severity: "major", message: "Cache never evicts entries", file: "src/cache.ts", line: 10, placement: "inline", included: true },
              { id: "f2", severity: "nit", message: "Rename the helper", placement: "general", included: false },
            ],
          },
          posted: null,
          gatePassed: true,
          gateFailures: [],
          hunksAvailable: true,
        },
      },
      exe_odd: { workKind: "audit", projectId: "prj_demo" },
      exe_plan: {
        workKind: "proposal",
        projectId: "prj_demo",
        proposal: {
          proposal: {
            markdown: [
              "# Totals export plan",
              "Three weeks, a demo every Friday.",
              "## Why",
              "Finance re-keys totals by hand [1].",
              "## Goal",
              "Export invoice totals to the ledger.",
              "```mermaid",
              "flowchart LR",
              "  App[Invoice library] --> Export[Totals export] --> Ledger[Ledger app]",
              "```",
              "## Tickets",
              "### Ticket 0 (spike): settle the format",
              "- Read the ledger's import format",
              "- Decide CSV or API",
              "### Ticket 1: export totals",
              "- [ ] Add the export command (S, Invoice library)",
              "```mermaid",
              "gantt",
              "  title Weeks",
              "  dateFormat YYYY-MM-DD",
              "  Spike :a1, 2026-11-16, 5d",
              "  Export :a2, after a1, 5d",
              "```",
              "## Sources",
              "1. src/total.ts:4",
            ].join("\n\n"),
            artifactId: "art_plan",
            taskId: "tsk_w",
          },
          engineering: {
            markdown: "## Findings by project\n\n### Invoice library\n\nTotals are computed in src/total.ts [1].\n\n## Open questions\n\nNone.\n\n## Sources\n\n1. src/total.ts:4\n",
            artifactId: "art_eng",
            taskId: "tsk_w",
          },
          sources: [{ id: "1", kind: "file", ref: "src/total.ts:4" }],
          findings: [
            {
              planTaskId: "research",
              project: null,
              slug: null,
              document: { markdown: "## Answer\n\nTotals live in src/total.ts.\n", artifactId: "art_f1", taskId: "tsk_r" },
              gate: { passed: true, failures: [] },
            },
            {
              planTaskId: "research-ledger-app",
              project: "Ledger app",
              slug: "ledger-app",
              document: { markdown: "## Answer\n\nThe ledger imports CSV.\n", artifactId: "art_f2", taskId: "tsk_r2" },
              gate: { passed: true, failures: [] },
            },
          ],
          gate: { passed: true, failures: [] },
          factCheck: {
            planTaskId: "fact-check",
            verdict: "request_changes",
            findings: [
              { id: "fc1", severity: "major", file: ".mimir/inputs/proposal/proposal.md", line: 12, message: "Week 1 does not fit the spike and the `export` step. Fix: move the export to week 2." },
              { id: "fc2", severity: "minor", message: "The Sources list skips [2]" },
            ],
            reviewArtifactId: null,
            gatePassed: false,
          },
          decision: null,
        },
      },
    },
    previews: {
      exe_review: {
        draftVersion: 2,
        leakCheck: { ok: false, rule: "private_tooling", findingId: "f1", field: "message" },
        gatesPassed: true,
        posted: null,
        canPost: false,
        blockers: ["post_blocked"],
        payload: { event: "COMMENT", body: "The cache is unbounded.", comments: [] },
      },
    },
    importCandidates: [
      { id: "prj_demo", name: "Invoice library" },
      { id: "sp_ledger", name: "Ledger app" },
    ],
  };
  return source.work;
}

/** Jarl's jobs, conversations, decisions and grants for `prj_demo`, with their specs and plans when a workflow is set. */
export function installJarl(source) {
  const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const none = { intakeId: null, specId: null, planId: null, executionId: null };
  const job = (id, over) => ({
    id, projectId: "prj_demo", projectName: "Invoice library", request: over.title, status: "working", phase: "run",
    links: none, needs: [], summary: "", createdAt: ago(300), updatedAt: ago(2), finishedAt: null, ...over,
  });
  const jobs = [
    job("J-12", {
      title: "Limit how often an account can export invoices",
      request: "Customers hammer the invoice export and it slows everyone down. Limit how often an account can run it, and say when they can try again.",
      status: "needs_you", phase: "questions", links: { ...none, intakeId: "int_j12", specId: "spc_j12" }, createdAt: ago(14), updatedAt: ago(3),
      summary: "The spec is drafted. One question needs your answer before it can be approved.",
      needs: [{
        id: "need_window", kind: "question", text: "Should the limit count exports per hour or per day?",
        recommendation: "Per hour. Accounts export in bursts at month end, and a daily limit would block them until the next morning.",
        answerIn: "chat", href: "/jarl?job=J-12",
      }],
    }),
    job("J-11", {
      title: "Delete draft invoices older than 90 days", status: "needs_you", phase: "plan_approval",
      links: { ...none, intakeId: "int_j11", specId: "spc_j11", planId: "pln_j11" }, createdAt: ago(95), updatedAt: ago(21),
      summary: "The plan is ready and waits for your approval.",
      needs: [{
        id: "need_plan", kind: "plan_approval", recommendation: null, answerIn: "ui", href: "/jarl?job=J-11",
        text: "The steward recommends holding this plan: it deletes records and has no task that checks a backup exists.",
      }],
    }),
    job("J-10", {
      title: "Show totals in the customer's currency", phase: "run", links: { ...none, intakeId: "int_j10", specId: "spc_j10", planId: "pln_j10", executionId: "exe_demo" },
      createdAt: ago(180), updatedAt: ago(1), summary: "2 of 3 tasks are done. The last one is checking the totals.",
    }),
    job("J-9", {
      title: "Round invoice totals per line", status: "delivered", phase: "done", links: { ...none, specId: "spc_j9", planId: "pln_j9", executionId: "exe_j9" },
      createdAt: ago(2900), updatedAt: ago(2700), finishedAt: ago(2700), summary: "Verified and ready: 4 files changed and every check passed.",
    }),
    job("J-7", {
      title: "Export invoice totals as CSV", status: "delivered", phase: "done", links: { ...none, specId: "spc_j7", planId: "pln_j7", executionId: "exe_j7" },
      createdAt: ago(3500), updatedAt: ago(3300), finishedAt: ago(3300),
      summary: "The run finished, but gates failed on 1 of 3 checked tasks, so review it before you use it.",
    }),
    job("J-8", {
      title: "Move the PDF renderer to a worker", status: "failed", phase: "run", links: { ...none, specId: "spc_j8", planId: "pln_j8", executionId: "exe_j8" },
      createdAt: ago(4500), updatedAt: ago(4300), finishedAt: ago(4300), summary: "The run failed: the renderer needs a library that is not installed here.",
    }),
  ];
  let seq = 0;
  const event = (jobId, minutes, type, text, reason = null, confidence = null, actor = "jarl") =>
    ({ seq: ++seq, jobId, type, text, reason, confidence, actor, createdAt: ago(minutes) });
  const message = (jobId, minutes, role, text, from = null) => ({ seq: ++seq, jobId, role, text, source: from, createdAt: ago(minutes) });
  const grant = "jarl#grt_1";
  source.jarl = {
    late: false,
    started: 0,
    jobs,
    messages: [
      message("J-12", 14, "user", jobs[0].request, "claude-code"),
      message("J-12", 14, "jarl", "Started J-12 in Invoice library. Drafting the spec."),
      message("J-12", 3, "jarl", "I need one answer: should the limit count exports per hour or per day? I'd pick per hour."),
      message("J-11", 95, "user", "Clean up draft invoices older than 90 days", "codex"),
      message("J-11", 21, "jarl", "The plan needs your approval. Open it from this page to decide."),
      message("J-10", 180, "user", "Show totals in the customer's own currency", "heimdall"),
    ],
    events: [
      event("J-12", 14, "job.started", "Started the job."),
      event("J-12", 8, "spec.drafted", "Drafted the spec."),
      event("J-12", 6, "question.answered", "Answered \"What should a blocked export return?\" with HTTP 429 and a Retry-After header.", "The sign-in endpoint already answers 429 with Retry-After, and the client handles it.", 0.86, grant),
      event("J-12", 3, "question.asked", "Asked you whether the limit is hourly or daily.", "Nothing in the repository or past decisions says how customers use the export.", 0.41),
      event("J-11", 95, "job.started", "Started the job."),
      event("J-11", 60, "spec.approved", "Approved the spec.", "The request is specific, and every criterion has a test.", 0.82, grant),
      event("J-11", 21, "plan.held", "Left the plan for you to approve.", "It deletes records and has no task that checks a backup exists. The steward's notes: `deleteDraftInvoices(olderThanDays)` runs without `--dry-run`, see `src/invoices/cleanup/deleteDraftInvoicesOlderThanNinetyDaysWithoutBackupCheck.ts`.", 0.78),
      event("J-7", 3500, "job.started", "Started the job."),
      event("J-7", 3450, "plan.approved", "Approved the plan and started the run.", "Three small tasks that only add an export command.", 0.88, grant),
      event("J-7", 3300, "job.delivered", "The run finished with failed gates.", "Gates failed on 1 of 3 checked tasks."),
      event("J-10", 180, "job.started", "Started the job."),
      event("J-10", 120, "plan.approved", "Approved the plan and started the run.", "Three small tasks, and no change to how invoices are stored.", 0.9, grant),
    ],
    grants: [
      {
        projectId: "prj_demo", projectName: "Invoice library", limits: { maxOpenJobs: 3, maxJobsPerDay: 20 }, openJobs: 3, jobsToday: 3,
        grant: { id: "grt_1", projectId: "prj_demo", grantedBy: "local:ada/web#aps_1", createdAt: ago(8000), expiresAt: new Date(Date.now() + 24 * 86400000).toISOString(), revokedAt: null, active: true },
      },
      ...(source.workflow?.projects ?? []).filter((p) => p.id !== "prj_demo").map((p) => ({
        projectId: p.id, projectName: p.name, limits: { maxOpenJobs: 3, maxJobsPerDay: 20 }, openJobs: 0, jobsToday: 0, grant: null,
      })),
    ],
  };
  source.jarl.seq = seq;
  const flow = source.workflow;
  if (flow) {
    const spec = (id, status, title, openQuestions = []) => ({
      id, projectId: "prj_demo", lineageId: "ls_" + id, version: 1, status, title, body: { problem: title, goals: [], acceptanceCriteria: [], openQuestions },
    });
    flow.specs.push(
      spec("spc_j12", "draft", jobs[0].title, [{ id: "q-window", text: jobs[0].needs[0].text, blocking: true, recommendation: jobs[0].needs[0].recommendation }]),
      spec("spc_j11", "approved", jobs[1].title),
    );
    // The delivered jobs' runs: one passed every gate, one did not.
    const run = (id, planId, title, results) => {
      flow.specs.push(spec("spc_" + planId, "approved", title));
      const plan = { id: "pln_" + planId, projectId: "prj_demo", lineageId: "lp_" + planId, version: 1, status: "approved", specId: "spc_" + planId,
        tasks: results.map(([taskId]) => ({ id: taskId, objective: taskId, budget: { wallClockMinutes: 10 }, maxRetries: 1, dependsOn: [], inputs: [], outputs: [], acceptanceCriteria: [] })) };
      flow.plans.push(plan);
      flow.runs.push({ projectId: "prj_demo", view: {
        execution: { id, planId: plan.id, projectId: "prj_demo", status: "verified_pending_review" }, plan, tasks: [],
        gates: results.map(([planTaskId, passed]) => ({ planTaskId, passed, failures: passed ? [] : ["tests: 2 of 48 failed"], evaluatedAt: ago(3300) })),
      } });
    };
    flow.authoring = true;
    flow.runs ??= [];
    run("exe_j9", "j9", "Round invoice totals per line", [["round-lines", true], ["review", true]]);
    run("exe_j7", "j7", "Export invoice totals as CSV", [["write-csv", true], ["export-command", false], ["review", true]]);
    flow.plans.push({ id: "pln_j11", projectId: "prj_demo", lineageId: "lp_j11", version: 1, status: "review", specId: "spc_j11", tasks: [
      { id: "find-drafts", objective: "Find draft invoices older than 90 days", budget: { wallClockMinutes: 15 }, maxRetries: 1, dependsOn: [], inputs: [], outputs: [], acceptanceCriteria: [] },
      { id: "delete-drafts", objective: "Delete them in batches", budget: { wallClockMinutes: 20 }, maxRetries: 1, dependsOn: ["find-drafts"], inputs: [], outputs: [], acceptanceCriteria: [] },
    ] });
  }
  return source.jarl;
}
