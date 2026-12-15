// Browser checks for the specification, plan and delivery workflow against fixture Sindri records.
import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { startHeimdall } from "../apps/server/main.mjs";
import { fixture, installJarl, installWorkKinds } from "./fixture.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { until, wait } from "./support.mjs";
const dir = mkdtempSync(join(tmpdir(), "heimdall-workflow-"));
const source = await fixture();
const body = {
  problem: "Totals drift by a cent",
  goals: ["Exact totals"],
  acceptanceCriteria: [],
  openQuestions: [
    { id: "q-soft", text: "Which currency symbol should be shown?", blocking: false },
    {
      id: "q-hard",
      text: "Round half up or half to even?",
      blocking: true,
      recommendation: "Round half to even",
      rationale: "The ledger module already does.",
    },
  ],
};
source.workflow = {
  projects: [
    { id: "prj_demo", name: "Invoice library", repoPath: "/example/invoice" },
    { id: "sp_ledger", name: "Ledger app", repoPath: "/example/ledger" },
  ],
  specs: [
    { id: "spc_v1", projectId: "prj_demo", lineageId: "ln_a", version: 1, status: "superseded", title: "Exact invoice totals", body },
    { id: "spc_v2", projectId: "prj_demo", lineageId: "ln_a", version: 2, status: "draft", title: "Exact invoice totals", body },
    { id: "spc_ledger", projectId: "sp_ledger", lineageId: "ln_l", version: 1, status: "draft", title: "Ledger export", body: { ...body, openQuestions: [] } },
  ],
  plans: [
    {
      id: "pln_ok", projectId: "prj_demo", lineageId: "lp_a", version: 1, status: "approved", specId: "spc_v1",
      tasks: [{ id: "build", objective: "Build totals", budget: { wallClockMinutes: 10 }, maxRetries: 1, dependsOn: [], inputs: [], outputs: [], acceptanceCriteria: [] }],
    },
  ],
  intakes: [
    { id: "int_1", projectId: "prj_demo", title: "Customer request", body: "Please fix totals" },
    // An imported ticket without a description: Sindri stores an empty body.
    { id: "int_blank", projectId: "prj_demo", title: "Ticket without description", body: "" },
  ],
  deliveries: [{ id: "exe_demo", executionId: "exe_demo", projectId: "prj_demo", status: "verified_pending_review" }],
  meta: { ln_a: { untrustedInstructionDetected: true } },
  local: {
    baseSha: "base000",
    resultCommit: "abc1234def",
    patch: "diff --git a/total.js b/total.js\n+const key = 'sk-abcdefghijklmnop1234';\n",
    repoPath: "/example/invoice",
    apply: "git -C /example/invoice merge abc1234def",
    undo: "git -C /example/invoice reset --hard base000",
    followUp: { baseSha: "mid1111", patch: "diff --git a/round.js b/round.js\n+Bearer abcdefghijklmnop1234\n" },
  },
};
source.execution.execution.status = "verified_pending_review";
source.execution.plan = { id: "pln_ok", version: 1, specId: "spc_v2", tasks: [] };
source.data.tasks.push({
  ...source.data.tasks[1],
  id: "tsk_cancel",
  title: "Abandoned spike",
  status: "cancelled",
});
// Known to Mimir only, so it has no Sindri record to hold a profile.
source.data.projects.push({ id: "prj_solo", name: "Solo tools", repoPath: "/example/solo" });
const app = await startHeimdall({
  env: {
    HEIMDALL_PORT: "0",
    HEIMDALL_DATA_DIR: dir,
    HEIMDALL_TOKEN: "test-workflow",
    MIMIR_URL: source.url,
    MIMIR_TOKEN: "fixture-token",
    SINDRI_URL: source.url,
    SINDRI_TOKEN: "fixture-token",
  },
  operatorCode: "operator-test",
  // Short enough to time a submit out without slowing the run.
  commandTimeout: (action) => (action === "spec.submit" ? 500 : undefined),
});
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1440, height: 1050 },
  reducedMotion: "reduce",
});
const page = await context.newPage();
page.setDefaultTimeout(10000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const TABS = ["Overview", "Pipeline", "Crews & agents", "Execution graph", "Activity", "In progress", "Quality & approvals", "Autonomy", "Jarl"];
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Project pages are top-bar links, global pages bottom-bar links; a count may follow the label.
const nav = async (name) => {
  if (name === "New work") await page.getByRole("banner").getByRole("button", { name: "New work" }).click();
  else
    await page
      .getByRole("navigation", { name: TABS.includes(name) ? "Project pages" : "Global pages", exact: true })
      .getByRole("link", { name: new RegExp(`^${escape(name)}( \\d+)?$`) })
      .click();
  await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
};
const stage = (name) => page.getByRole("region", { name: `${name} stage, scroll for more items` });
const status = (scope, label) => scope.getByRole("img", { name: `Status: ${label}`, exact: true });
const inspector = page.getByRole("dialog").filter({ hasText: "inspector" });
// Saving a request or finishing a draft closes the drawer and lands on In progress.
const landedInProgress = async () => {
  await page.getByRole("heading", { level: 1, name: "In progress", exact: true }).waitFor();
  await inspector.waitFor({ state: "hidden" });
};
const openListed = (list, name) =>
  page.getByRole("list", { name: list, exact: true }).getByRole("button", { name }).click();
const closeInspector = async () => {
  await inspector.getByRole("button", { name: "Close", exact: true }).click();
  await inspector.waitFor({ state: "hidden" });
};
// A blocked action stays focusable (aria-disabled) and names its reason in its description.
const unavailable = async (button) => (await button.getAttribute("aria-disabled")) === "true";
const reasonOf = (button) =>
  button.evaluate((b) => document.getElementById(b.getAttribute("aria-describedby") ?? "")?.textContent ?? "");
const commandDialog = page.getByRole("dialog").filter({ hasText: "Confirm to send this to the factory" });
const send = async (reason) => {
  await commandDialog.getByLabel("Reason", { exact: true }).fill(reason);
  await commandDialog.getByRole("button", { name: "Confirm" }).click();
};
const confirmed = async () => {
  await commandDialog.waitFor({ state: "hidden" });
  // Long commands (drafting, planning) say which one finished.
  await page.getByText(/(Source confirmed the request|: done)\. Current state is shown\./).first().waitFor();
};
const access = async () => {
  await nav("Connections");
  await page.getByRole("tab", { name: "Access", exact: true }).click();
};
const pair = async () => {
  await access();
  await page.getByLabel("Sindri pairing code", { exact: true }).fill("sindri-code");
  await page.getByRole("button", { name: "Pair approval session" }).click();
  await status(page.getByRole("main"), "Paired").waitFor();
};
const readDownload = async (button) => {
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  const chunks = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  return [download.suggestedFilename(), Buffer.concat(chunks).toString("utf8")];
};
const projectRow = (name) => page.getByRole("row").filter({ hasText: name });
const openProfile = async (name) => {
  await nav("Projects");
  await projectRow(name).getByRole("button", { name: "Execution profile" }).click();
  await inspector.getByRole("heading", { name: "Execution profile" }).waitFor();
};
/** A field for code: nothing rewrites what is typed, not even a substitution the browser offers. */
const keepsTyping = async (field) => {
  const found = await field.evaluate((el) => {
    const swap = new InputEvent("beforeinput", { inputType: "insertReplacementText", data: "\u2014", bubbles: true, cancelable: true });
    const typed = new InputEvent("beforeinput", { inputType: "insertText", data: "-", bubbles: true, cancelable: true });
    return {
      autocapitalize: el.getAttribute("autocapitalize"),
      autocorrect: el.getAttribute("autocorrect"),
      spellcheck: el.getAttribute("spellcheck"),
      swapRefused: !el.dispatchEvent(swap),
      typingRefused: !el.dispatchEvent(typed),
    };
  });
  assert.deepEqual(found, { autocapitalize: "none", autocorrect: "off", spellcheck: "false", swapRefused: true, typingRefused: false }, String(field));
};
const runs = page.getByRole("region", { name: "Runs", exact: true }).first();
const review = inspector.getByRole("button", { name: "Review profile change" });
const posts = (path) =>
  source.requests.filter((r) => r.method === "POST" && r.path === path).length;
const lastPost = (path) =>
  JSON.parse(source.requests.findLast((r) => r.method === "POST" && r.path === path).body);
try {
  console.log("Pipeline lists");
  await page.goto(app.url);
  await page.getByLabel("Access token", { exact: true }).fill("test-workflow");
  await page.getByRole("button", { name: "Connect to factory" }).click();
  await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor();
  await nav("Pipeline");
  const specCard = stage("Specification").getByRole("button", { name: /Exact invoice totals/ });
  await specCard.waitFor();
  assert.equal(await specCard.count(), 1, "one card per specification lineage");
  assert.match(await specCard.innerText(), /v2 · spc_v2/);
  await status(stage("Intake"), "Received").first().waitFor();
  assert.doesNotMatch(await stage("Intake").innerText(), /unknown/i);
  await stage("Building").getByText("Abandoned spike").waitFor();
  assert.match(await stage("Delivery").innerText(), /Exact invoice totals/);

  console.log("Read-only inspector");
  await stage("Intake").getByRole("button", { name: /Customer request/ }).click();
  await status(inspector, "Received").waitFor();
  await closeInspector();
  await specCard.click();
  await inspector.getByText("v2 · spc_v2").waitFor();
  const submit = inspector.getByRole("button", { name: "Submit for review" });
  const approve = inspector.getByRole("button", { name: "Approve only" });
  assert.equal(await unavailable(submit), true);
  assert.match(await reasonOf(submit), /Unlock operator controls/);
  // The reason is the button's description (a hidden node read via aria-describedby), not text.
  await inspector.getByText("Unlock operator controls under Connections first.", { exact: true }).first().waitFor({ state: "attached" });
  const questions = inspector.locator(".question");
  await questions.first().waitFor();
  assert.equal(await questions.count(), 2);
  assert.match(await questions.nth(0).innerText(), /Blocking[\s\S]*Round half up/);
  assert.doesNotMatch(await questions.nth(0).innerText(), /Non-blocking/i);
  assert.match(await questions.nth(1).innerText(), /Non-blocking[\s\S]*currency symbol/i);
  assert.equal(await page.getByRole("button", { name: "Load clarification questions" }).count(), 0);
  await closeInspector();
  await openProfile("Invoice library");
  await inspector.getByText("No checks set: plans use the built-in checks, which assume a Node project.").first().waitFor();
  await inspector.getByText("Edit execution profile").click();
  assert.equal(await unavailable(review), true);
  assert.match(await reasonOf(review), /Unlock operator controls/);
  await closeInspector();
  await openProfile("Solo tools");
  await inspector.getByText(/A profile needs the project registered in Sindri/).waitFor();
  assert.equal(await review.count(), 0);
  await closeInspector();

  console.log("Gating");
  await access();
  await page.getByLabel("Heimdall operator code", { exact: true }).fill("operator-test");
  await page.getByRole("button", { name: "Unlock controls" }).click();
  await page.getByRole("button", { name: "Session: Operator unlocked" }).waitFor();
  await nav("Pipeline");
  await specCard.click();
  assert.equal(await unavailable(submit), true);
  assert.match(await reasonOf(submit), /Pair with Sindri/);
  await closeInspector();
  await pair();
  await nav("Pipeline");
  await specCard.click();
  await inspector.getByText("I have reviewed the flagged source instructions").waitFor();
  assert.equal(await unavailable(submit), false);
  assert.equal(await unavailable(approve), true);
  // A draft can be approved directly now; this one first needs its flagged instructions acknowledged.
  assert.match(await reasonOf(approve), /Acknowledge the flagged/);

  console.log("Answer keeps the remaining questions");
  await questions.nth(0).getByRole("button", { name: "Use recommendation" }).click();
  await questions.nth(0).getByRole("button", { name: "Review answer" }).click();
  await send("Matches the ledger");
  await confirmed();
  await inspector.getByText("v3 · spc_v2x").waitFor();
  await inspector.getByText("I have reviewed the flagged source instructions").waitFor();
  assert.equal(await questions.count(), 1);
  assert.match(await questions.nth(0).innerText(), /currency symbol/);

  console.log("Timed-out submit");
  const submitPath = "/v1/specs/spc_v2x/submit";
  let submits = 0;
  source.intercept = async (req, res) => {
    if (req.url !== submitPath) return false;
    // The first attempt outlasts Heimdall's limit, then completes at the source.
    if (++submits === 1) return (await wait(1500), false);
    res.end(JSON.stringify({ spec: source.workflow.specs.find((s) => s.id === "spc_v2x") }));
    return true;
  };
  await submit.click();
  await send("Ready for review");
  await page.getByRole("alert").filter({ hasText: /may still be running/ }).first().waitFor();
  // Resend once the first attempt has completed at the source.
  await until(() => source.workflow.specs.find((s) => s.id === "spc_v2x").status === "review", "the slow submit");
  await commandDialog.getByRole("button", { name: "Confirm" }).click();
  await confirmed();
  assert.equal(posts(submitPath), 2, "the resend was forwarded");
  const keys = source.requests.filter((r) => r.path === submitPath).map((r) => r.headers["idempotency-key"]);
  assert.equal(keys[0], keys[1], "the resend reused the idempotency key");
  source.intercept = null;

  console.log("Details survive a same-record command");
  const acknowledge = inspector.getByRole("checkbox");
  await acknowledge.waitFor();
  assert.equal(await unavailable(submit), true);
  assert.match(await reasonOf(approve), /Acknowledge the flagged/);
  await acknowledge.check();
  assert.equal(await unavailable(approve), false);

  console.log("Stale pairing");
  const approvePath = "/v1/specs/spc_v2x/approve";
  source.intercept = (req, res) => {
    if (req.url !== approvePath) return false;
    res.writeHead(403);
    res.end('{"error":{"code":"approval_required","message":"approvals need a valid approval secret"}}');
    return true;
  };
  await approve.click();
  await send("Reviewed");
  await commandDialog.getByRole("alert").filter({ hasText: /Pair again/ }).first().waitFor();
  source.intercept = null;
  await commandDialog.getByRole("button", { name: "Go back" }).click();
  await inspector.getByText("Pair with Sindri under Connections first.").first().waitFor({ state: "attached" });
  assert.equal(await unavailable(approve), true);
  assert.match(await reasonOf(approve), /Pair with Sindri/);
  await closeInspector();
  await access();
  await status(page.getByRole("main"), "Not paired").waitFor();
  source.intercept = (req, res) => {
    if (req.url !== "/v1/approval-session") return false;
    res.end(JSON.stringify({ approvalSecret: "brief-pairing", expiresAt: new Date(Date.now() + 1500).toISOString() }));
    return true;
  };
  await pair();
  await status(page.getByRole("main"), "Not paired").waitFor();
  source.intercept = null;
  await pair();
  await nav("Pipeline");
  await stage("Review").getByRole("button", { name: /Exact invoice totals/ }).click();
  await acknowledge.check();
  await approve.click();
  await send("Reviewed");
  await confirmed();
  await status(inspector, "Approved").waitFor();
  assert.equal(await unavailable(inspector.getByRole("button", { name: "Propose implementation plan" })), false);
  await closeInspector();

  console.log("Start lands on the run");
  await nav("In progress");
  await page.getByRole("button", { name: /Plan v1/ }).click();
  await inspector.getByRole("button", { name: "Start approved plan" }).click();
  await send("Go");
  await confirmed();
  await page.getByRole("heading", { level: 1, name: "Pipeline", exact: true }).waitFor();
  await inspector.waitFor({ state: "hidden" });

  console.log("Local delivery");
  await stage("Delivery").getByRole("button", { name: /Exact invoice totals/ }).click();
  await inspector.getByRole("heading", { name: "Exact invoice totals" }).waitFor();
  assert.equal(await unavailable(inspector.getByRole("button", { name: "Request local export" })), false);
  await inspector.getByRole("button", { name: "View local delivery" }).click();
  await inspector.getByText("git -C /example/invoice merge abc1234def", { exact: true }).waitFor();
  await inspector.getByText("git -C /example/invoice reset --hard base000", { exact: true }).waitFor();
  assert.deepEqual(await readDownload(inspector.getByRole("button", { name: "Download result.patch" })), [
    "result.patch",
    source.workflow.local.patch,
  ]);
  assert.deepEqual(await readDownload(inspector.getByRole("button", { name: "Download follow-up.patch" })), [
    "follow-up.patch",
    source.workflow.local.followUp.patch,
  ]);
  const delivered = await inspector.innerText();
  const followUpAt = delivered.indexOf("Follow-up only — use this if you already applied the earlier delivery");
  assert.ok(followUpAt > 0 && followUpAt < delivered.indexOf("Full patch"), "the follow-up comes first");
  assert.doesNotMatch(delivered, /Preview/);
  await closeInspector();

  console.log("Execution profile");
  await openProfile("Invoice library");
  await inspector.getByText("Edit execution profile").click();
  assert.match(await reasonOf(review), /Change the profile first/);
  await inspector.getByRole("button", { name: "Add check" }).click();
  assert.equal(await unavailable(review), true);
  await inspector.getByLabel("ID", { exact: true }).fill("test");
  await inspector.getByRole("button", { name: "Add variable" }).click();
  for (const name of ["ID", "Command", "Name", "Value", /^Working directory/, /^PATH additions/, /^Writable directories/])
    await keepsTyping(inspector.getByLabel(name, { exact: true }));
  assert.equal(await inspector.getByLabel("Label (optional)").getAttribute("spellcheck"), null, "prose keeps its spelling help");
  await inspector.getByLabel("Command", { exact: true }).fill("node \u2014test");
  await inspector.getByText(/"\u2014test" starts with a long dash, which macOS puts in place of two hyphens/).first().waitFor();
  assert.equal(await unavailable(review), true);
  await inspector.getByLabel("Command", { exact: true }).fill("make test 'two words' | tee");
  await inspector.getByText('["make","test","two words","|","tee"]').waitFor();
  await inspector.getByText(/Run directly, not through a shell/).waitFor();
  await inspector.getByLabel(/^Working directory/).fill("src/app");
  await inspector.getByLabel(/^Timeout in seconds/).fill("900");
  assert.equal(await inspector.getByLabel("Required: work does not pass").isChecked(), true);
  await inspector.getByLabel("Name", { exact: true }).fill("GIT_DIR");
  await inspector.getByLabel("Value", { exact: true }).fill("/cache/go-build");
  await inspector.getByText("Environment variable GIT_DIR cannot be set from a profile.").first().waitFor();
  assert.equal(await unavailable(review), true);
  await inspector.getByLabel("Name", { exact: true }).fill("GOCACHE");
  await inspector.getByLabel(/^PATH additions/).fill("/opt/shims\n/opt/go/bin");
  await inspector.getByLabel(/^Writable directories/).fill("/cache/go-build");
  await inspector.getByLabel("Allow network access").check();
  await inspector.getByText(/lets commands run by the agent reach the network/).waitFor();
  await inspector.getByLabel(/^Verification timeout in minutes/).fill("45");
  await review.click();
  await send("Go project checks");
  await confirmed();
  await inspector.getByText("Checks are installed as harness sindri-fixture-1a2b3c4d.").waitFor();
  const savedProfile = {
    checks: [{ id: "test", command: ["make", "test", "two words", "|", "tee"], cwd: "src/app", timeoutSeconds: 900 }],
    env: { GOCACHE: "/cache/go-build" },
    pathPrepend: ["/opt/shims", "/opt/go/bin"],
    codexSandbox: { writableRoots: ["/cache/go-build"], networkAccess: true },
    verificationTimeoutMs: 2700000,
  };
  assert.deepEqual(source.profiles.prj_demo, savedProfile);
  const put = source.requests.find((r) => r.method === "PUT");
  assert.equal(put.path, "/v1/projects/prj_demo/profile");
  assert.equal(put.headers["x-sindri-approval"], "sindri-human-secret");
  // The form now shows what Sindri stored, so there is nothing to send.
  assert.equal(await inspector.getByLabel("Command", { exact: true }).inputValue(), "make test 'two words' | tee");
  assert.match(await reasonOf(review), /Change the profile first/);
  await inspector.getByRole("button", { name: "Remove check 1" }).click();
  await review.click();
  await send("Back to the built-in checks");
  await confirmed();
  await inspector.getByText("No checks set: plans use the built-in checks, which assume a Node project.").first().waitFor();
  const { checks: _removed, ...withoutChecks } = savedProfile;
  assert.deepEqual(source.profiles.prj_demo, withoutChecks);
  await closeInspector();

  console.log("Escalations end with their run");
  source.execution.tasks = [{ planTaskId: "build", escalation: { reason: "Gate failed twice" } }];
  source.execution.execution.status = "running";
  await app.hub.refresh();
  await nav("Quality & approvals");
  const escalation = page.getByRole("button", { name: "build · Human decision needed" });
  await escalation.click();
  const retryTask = inspector.getByRole("button", { name: /^Retry\b/ });
  assert.equal(await unavailable(retryTask), false);
  source.execution.execution.status = "failed";
  await app.hub.refresh();
  await inspector.getByText(/its escalations can no longer be resolved/).first().waitFor({ state: "attached" });
  assert.equal(await unavailable(retryTask), true);
  assert.match(await reasonOf(retryTask), /status is failed/);
  await closeInspector();
  await escalation.waitFor({ state: "hidden" });
  source.execution.tasks = [];
  source.execution.execution.status = "verified_pending_review";
  await app.hub.refresh();

  console.log("Cancel a run");
  await nav("Pipeline");
  await runs.getByRole("button", { name: /Exact invoice totals/ }).click();
  const cancelRun = inspector.getByRole("button", { name: /^Cancel run\b/ });
  // A finished run has nothing to cancel; it can be removed from the lists instead.
  await inspector.getByRole("button", { name: /^Remove run\b/ }).waitFor();
  assert.equal(await cancelRun.count(), 0);
  source.execution.execution.status = "running";
  await app.hub.refresh();
  await inspector.getByText(/Cancelling stops the run for good/).waitFor();
  assert.equal(await inspector.getByRole("button", { name: /^Remove run\b/ }).count(), 0);
  assert.equal(await unavailable(cancelRun), false);
  await cancelRun.click();
  await send("Wrong plan");
  await confirmed();
  await inspector.waitFor({ state: "hidden" });
  await runs.getByText("ended without a delivery").waitFor();
  await status(runs, "Cancelled").waitFor();
  assert.match(await runs.innerText(), /0 in progress · 1 failed or cancelled/);
  const cancelPost = source.requests.find((r) => r.path === "/v1/executions/exe_demo/cancel");
  assert.deepEqual(JSON.parse(cancelPost.body), { reason: "Wrong plan" });
  await runs.getByRole("button", { name: /Exact invoice totals/ }).click();
  // Cancelled now: it restarts or is removed, and is not cancelled twice.
  await inspector.getByRole("button", { name: /^Restart run\b/ }).waitFor();
  await inspector.getByRole("button", { name: /^Remove run\b/ }).waitFor();
  assert.equal(await cancelRun.count(), 0);
  await closeInspector();

  console.log("Intake to a cancelled run");
  source.workflow.authoring = true;
  await nav("New work");
  // New work is always a blank request, even for a project with work under way; that work is on
  // In progress. With projects connected, the connect form is tucked under "Add a project".
  assert.equal(await page.getByRole("heading", { name: "Connect a project" }).count(), 0);
  const current = page.locator('ol li[aria-current="step"]');
  assert.match(await current.innerText(), /Describe the work/);
  assert.equal(await page.getByRole("heading", { name: "Plans" }).count(), 0);
  await page.getByText("Add a project", { exact: true }).waitFor();
  assert.deepEqual(
    await page.locator("ol [data-step-align]").evaluateAll((els) => els.map((e) => e.getAttribute("data-step-align"))),
    ["start", "center", "end"],
  );
  await page.getByLabel("Intake title", { exact: true }).fill("Footer totals");
  await page.getByLabel("Request", { exact: true }).fill("Show the invoice total in the footer");
  await page.getByRole("button", { name: "Save intake" }).click();
  await send("Customer asked");
  await confirmed();
  assert.deepEqual(lastPost("/v1/intakes"), {
    projectId: "prj_demo",
    title: "Footer totals",
    body: "Show the invoice total in the footer",
  });
  await landedInProgress();
  assert.match(await current.innerText(), /Review, plan, execute/);
  await openListed("Intakes", /Footer totals/);
  await inspector.getByRole("heading", { name: "Footer totals" }).waitFor();
  // The next step sits in the drawer's pinned footer, outside the scrolling body, at full width.
  const draftSpec = inspector.getByRole("button", { name: "Draft specification from intake" });
  assert.deepEqual(
    await draftSpec.evaluate((b) => {
      const footer = b.closest(".border-t");
      return {
        inScrollingBody: Boolean(b.closest(".overflow-y-auto")),
        fullWidth: Boolean(footer) && b.getBoundingClientRect().width >= footer.clientWidth - 64,
      };
    }),
    { inScrollingBody: false, fullWidth: true },
  );
  // A draft takes minutes: while it runs the drawer has closed onto In progress, which says it is
  // working instead of offering the record's next step (that would start the work twice).
  let releaseDraft;
  const draftHeld = new Promise((r) => (releaseDraft = r));
  source.intercept = async (req, res) => {
    if (req.url !== "/v1/director/draft") return false;
    await draftHeld;
    res.writeHead(503);
    res.end('{"error":{"code":"unavailable","message":"Draft provider is restarting"}}');
    return true;
  };
  await draftSpec.click();
  await send("Draft it");
  await page.getByRole("heading", { level: 1, name: "In progress", exact: true }).waitFor();
  await inspector.waitFor({ state: "hidden" });
  await page.getByText(/an agent is reading the repository/).first().waitFor();
  assert.equal(await page.getByText("Next step", { exact: true }).count(), 0);
  await nav("Pipeline");
  releaseDraft();
  await page.getByRole("button", { name: "Review failed request" }).click();
  assert.equal(await commandDialog.getByLabel("Reason", { exact: true }).inputValue(), "Draft it");
  let finishDraft;
  const retryHeld = new Promise((resolve) => { finishDraft = resolve; });
  source.intercept = async (req) => {
    if (req.url !== "/v1/director/draft") return false;
    await retryHeld;
    return false;
  };
  await commandDialog.getByRole("button", { name: "Confirm" }).click();
  await landedInProgress();
  await nav("Pipeline");
  finishDraft();
  const goToResult = page.getByRole("button", { name: "View completed work" });
  await goToResult.waitFor();
  assert.equal(new URL(page.url()).pathname, "/pipeline", "a background draft preserves navigation");
  const draftKeys = source.requests.filter((r) => r.path === "/v1/director/draft").map((r) => r.headers["idempotency-key"]);
  assert.equal(draftKeys.at(-1), draftKeys.at(-2), "reviewing a background failure preserves the original retry key");
  await goToResult.click();
  source.intercept = null;
  assert.deepEqual(lastPost("/v1/director/draft"), {
    projectId: "prj_demo",
    intakeId: "int_new01",
    request: "Show the invoice total in the footer",
  });
  await landedInProgress();
  await openListed("Specifications", /spc_new02/);
  await inspector.getByText("v1 · spc_new02").waitFor();
  assert.equal(await questions.count(), 1);
  await questions.first().getByRole("button", { name: "Use recommendation" }).click();
  assert.equal(await questions.first().getByLabel("Your answer").inputValue(), "Only the totals module");
  await questions.first().getByRole("button", { name: "Review answer" }).click();
  await send("The recommendation fits");
  await confirmed();
  assert.deepEqual(lastPost("/v1/specs/spc_new02/answer"), {
    questionId: "q-scope",
    answer: "Only the totals module",
  });
  await inspector.getByText("v2 · spc_new02x").waitFor();
  assert.equal(await questions.count(), 0);
  // One click from a draft: submit, approve and propose the plan, with the reason prefilled.
  const beforePlan = source.requests.length;
  await inspector.getByRole("button", { name: "Approve and plan" }).click();
  assert.equal(await commandDialog.getByLabel("Reason", { exact: true }).inputValue(), "Approve and plan");
  await commandDialog.getByRole("button", { name: "Confirm" }).click();
  await confirmed();
  assert.deepEqual(
    source.requests
      .slice(beforePlan)
      .filter((r) => r.method === "POST" && /spc_new02x|plans\/propose/.test(r.path))
      .map((r) => r.path),
    ["/v1/specs/spc_new02x/submit", "/v1/specs/spc_new02x/approve", "/v1/plans/propose"],
  );
  assert.deepEqual(lastPost("/v1/plans/propose"), { specId: "spc_new02x" });
  await landedInProgress();
  // In progress says what to do next and opens it.
  await page.getByText(/Plan v1 is ready/).waitFor();
  await page.getByRole("button", { name: "Open plan" }).click();
  await inspector.getByText("v1 · pln_new03").waitFor();
  // The plan's next step is approving and starting it, also from its draft.
  const beforeStart = source.requests.length;
  await inspector.getByRole("button", { name: "Approve and start" }).click();
  await send("Good plan");
  await confirmed();
  assert.deepEqual(
    source.requests
      .slice(beforeStart)
      .filter((r) => r.method === "POST" && /pln_new03|\/v1\/executions$/.test(r.path))
      .map((r) => r.path),
    ["/v1/plans/pln_new03/submit", "/v1/plans/pln_new03/approve", "/v1/executions"],
  );
  assert.deepEqual(lastPost("/v1/executions"), { planId: "pln_new03" });
  await page.getByRole("heading", { level: 1, name: "Pipeline", exact: true }).waitFor();
  await inspector.waitFor({ state: "hidden" });
  const newRun = runs.getByRole("button", { name: /Drafted: Show the invoice total/ });
  await newRun.click();
  await inspector.getByText(/Cancelling stops the run for good/).waitFor();
  await cancelRun.click();
  await send("No longer needed");
  await confirmed();
  assert.deepEqual(lastPost("/v1/executions/exe_new04/cancel"), { reason: "No longer needed" });
  await inspector.waitFor({ state: "hidden" });
  await runs.getByText("0 in progress · 2 failed or cancelled").waitFor();
  await newRun.click();
  await inspector.getByRole("button", { name: /^Remove run\b/ }).waitFor();
  assert.equal(await cancelRun.count(), 0);
  await closeInspector();

  console.log("An intake without a description is drafted from its title");
  await stage("Intake").getByRole("button", { name: /Ticket without description/ }).click();
  await inspector.getByRole("button", { name: "Draft specification from intake" }).click();
  await send("Draft from the ticket title");
  await confirmed();
  assert.deepEqual(lastPost("/v1/director/draft"), {
    projectId: "prj_demo",
    intakeId: "int_blank",
    request: "Ticket without description",
  });
  await landedInProgress();
  await openListed("Specifications", /spc_new05/);
  await inspector.getByText("v1 · spc_new05").waitFor();
  await closeInspector();

  console.log("Request changes to a delivery");
  await nav("Pipeline");
  await stage("Delivery").getByRole("button", { name: /Exact invoice totals/ }).click();
  await inspector.getByText("Request changes to this delivery").click();
  const reviewChanges = inspector.getByRole("button", { name: "Review change request" });
  assert.equal(await unavailable(reviewChanges), true);
  await inspector.getByLabel("What should change").fill("  Round per line, not per invoice  ");
  await reviewChanges.click();
  await send("Reviewer feedback");
  await confirmed();
  assert.deepEqual(lastPost("/v1/deliveries/exe_demo/rework"), {
    feedback: "Round per line, not per invoice",
  });
  await inspector.getByText("v1 · spc_new07").waitFor();
  assert.match(await inspector.innerText(), /Drafted: Round per line/);
  await closeInspector();

  console.log("Autonomy (all): steward and modes");
  const stamp = (n) => `2026-11-0${n}T10:00:00.000Z`;
  const decisionRow = (id, over) => ({
    id, projectId: "prj_demo", type: "spec.answer",
    subject: { kind: "question", id: "q-" + id, label: id },
    inputs: [], recommendation: { value: "" }, reasoning: "", confidence: 0.5, mode: "recommend",
    status: "pending", outcome: null, reversible: false, notes: [], createdAt: stamp(1), decidedAt: null,
    ...over,
  });
  source.steward = {
    running: true,
    types: [
      { type: "spec.answer", mode: "recommend", autoAllowed: true, stats: { decided: 12, accepted: 9, changed: 2, rejected: 1, rolledBack: 0, autoApplied: 0, accuracy: 0.92 } },
      { type: "spec.approve", mode: "recommend", autoAllowed: false, stats: { decided: 3, accepted: 3, changed: 0, rejected: 0, rolledBack: 0, autoApplied: 0, accuracy: null } },
      { type: "brand.new", mode: "turbo", autoAllowed: false, stats: {} },
    ],
    decisions: [
      decisionRow("dec_answer", {
        subject: { kind: "question", id: "q-hard", label: "Rounding rule" },
        recommendation: { value: "Round half to even", detail: "Matches the ledger module" },
        reasoning: "The ledger module already rounds half to even.",
        confidence: 0.87,
        inputs: [
          { kind: "lesson", ref: "fg:l1", summary: "Keep integer cents" },
          { kind: "hunch", ref: "x1", summary: "An input kind this page does not know" },
        ],
        createdAt: stamp(5),
      }),
      decisionRow("dec_approve", { type: "spec.approve", subject: { kind: "spec", id: "spc_v2", label: "Approve totals spec" }, recommendation: { value: "approve" }, createdAt: stamp(4) }),
      decisionRow("dec_fix", { type: "escalation.resolve", subject: { kind: "task", id: "build", label: "Retry the build" }, recommendation: { value: "retry" }, status: "applied", mode: "auto", reversible: true, createdAt: stamp(3) }),
      decisionRow("dec_odd", { type: "brand.new", subject: { kind: "plan", id: "p", label: "Odd one" }, status: "mystery", createdAt: stamp(2) }),
    ],
    notes: [],
  };
  source.feedbackGraph = {
    status: { configured: true, enabled: true, url: "http://127.0.0.1:8787", reachable: true, error: null },
    projects: {
      prj_demo: {
        auto: "invoice-lib",
        link: { projectKey: "invoice-lib", source: "auto" },
        lessons: [{ id: "l1", title: "Keep integer cents", rule: "Never use floats for money", appliesWhen: "Touching totals", paths: ["src/total.js"], status: "approved" }],
        error: null,
      },
    },
  };
  await nav("Autonomy (all)");
  await page.getByText("The steward is looking at new work").waitFor();
  const modes = (name) => page.getByRole("radiogroup", { name: "Mode for " + name, exact: true });
  const typeRow = (type) => page.getByRole("row").filter({ has: page.getByText(type, { exact: true }) });
  await modes("Answer specification questions").waitFor();
  assert.match(await typeRow("spec.answer").innerText(), /92%[\s\S]*9 \/ 2 \/ 1/);
  const approveAuto = modes("Approve specifications").getByRole("radio", { name: "Automatic" });
  assert.equal(await approveAuto.isDisabled(), true);
  await page.getByText("The steward never approves by itself. Jarl can, in projects where you granted it.").first().waitFor();
  // An unknown type and mode are shown as sent, and the unknown type cannot go automatic.
  await typeRow("brand.new").getByText("turbo", { exact: true }).waitFor();
  assert.equal(await modes("brand.new").getByRole("radio", { name: "Automatic" }).isDisabled(), true);
  await modes("Answer specification questions").getByRole("radio", { name: "Automatic" }).click();
  await send("Track record is good");
  await confirmed();
  const modePut = source.requests.findLast((r) => r.method === "PUT" && r.path === "/v1/steward/modes");
  assert.deepEqual(JSON.parse(modePut.body), { type: "spec.answer", mode: "auto" });
  assert.equal(modePut.headers["x-sindri-approval"], "sindri-human-secret");
  await modes("Answer specification questions").getByRole("radio", { name: "Automatic", checked: true }).waitFor();

  await page.getByRole("button", { name: "Pause steward" }).click();
  await send("Quiet period");
  await confirmed();
  await page.getByRole("button", { name: "Resume steward" }).waitFor();
  await page.getByText(/The steward is paused/).waitFor();
  assert.equal(source.steward.running, false);
  assert.equal(source.requests.findLast((r) => r.path === "/v1/steward/pause").headers["x-sindri-approval"], undefined);

  console.log("Autonomy: decision log");
  await nav("Autonomy");
  const detail = page.locator(".decision-detail");
  const decisionButton = (name) => page.getByRole("button", { name });
  await decisionButton(/Odd one/).click();
  await detail.getByText("mystery", { exact: true }).first().waitFor();
  await decisionButton(/Rounding rule/).click();
  await detail.getByText("The ledger module already rounds half to even.").waitFor();
  await detail.getByText("Keep integer cents").waitFor();
  await detail.getByText("hunch", { exact: true }).waitFor();
  assert.match(await detail.innerText(), /87%/);
  const rollback = detail.getByRole("button", { name: /^Roll back\b/ });
  assert.equal(await unavailable(rollback), true);
  assert.match(await reasonOf(rollback), /cannot be reversed/);
  const answerBox = detail.getByLabel("Answer to send");
  assert.equal(await answerBox.inputValue(), "Round half to even");
  await answerBox.fill("Round half up");
  await detail.getByRole("button", { name: "Accept with my answer" }).click();
  await send("Finance prefers half up");
  await confirmed();
  assert.deepEqual(lastPost("/v1/steward/decisions/dec_answer/accept"), { value: "Round half up" });
  assert.equal(source.requests.findLast((r) => r.path === "/v1/steward/decisions/dec_answer/accept").headers["x-sindri-approval"], undefined);
  // Accepted with an edited answer: docs label "Changed".
  await status(detail, "Changed").waitFor();
  assert.equal(await unavailable(detail.getByRole("button", { name: /^Accept/ })), true);

  await detail.getByLabel("Note on this decision").fill("Finance owns rounding");
  await detail.getByRole("button", { name: "Add note" }).click();
  await send("Context for later");
  await confirmed();
  assert.deepEqual(lastPost("/v1/steward/decisions/dec_answer/notes"), { text: "Finance owns rounding" });
  await detail.getByText("Finance owns rounding").waitFor();

  await decisionButton(/Approve totals spec/).click();
  await detail.getByText(/performs the approval itself/).waitFor();
  assert.equal(await unavailable(detail.getByRole("button", { name: "Accept and approve" })), false);
  await detail.getByRole("button", { name: "Reject" }).click();
  await send("Not ready yet");
  await confirmed();
  assert.deepEqual(lastPost("/v1/steward/decisions/dec_approve/reject"), { reason: "Not ready yet" });
  await status(detail, "Rejected").waitFor();

  await decisionButton(/Retry the build/).click();
  await detail.getByText(/Retry the build · task/).waitFor();
  assert.equal(await unavailable(rollback), false);
  // Sindri has the last word: a refused rollback is reported and nothing changes.
  source.intercept = (req, res) => {
    if (!req.url.endsWith("/rollback")) return false;
    res.writeHead(409);
    res.end('{"error":{"code":"invalid_state","message":"the retry already finished and cannot be undone"}}');
    return true;
  };
  await rollback.click();
  await send("Wrong call");
  await commandDialog.getByRole("alert").filter({ hasText: /cannot be undone/ }).first().waitFor();
  source.intercept = null;
  await commandDialog.getByRole("button", { name: "Go back" }).click();
  assert.equal(source.steward.decisions.find((d) => d.id === "dec_fix").status, "applied");
  await rollback.click();
  await send("Wrong call");
  await confirmed();
  assert.deepEqual(lastPost("/v1/steward/decisions/dec_fix/rollback"), { reason: "Wrong call" });
  await status(detail, "Rolled back").waitFor();
  assert.equal(await unavailable(rollback), true);

  const noteButton = page.getByRole("button", { name: /^Review note\b/ });
  assert.equal(await unavailable(noteButton), true);
  assert.match(await reasonOf(noteButton), /^Write the note first\.$/);
  await page.getByLabel("New note", { exact: true }).fill("Prefer small plans");
  await noteButton.click();
  await send("Guidance");
  await confirmed();
  assert.deepEqual(lastPost("/v1/steward/notes"), { projectId: null, text: "Prefer small plans" });
  await page.getByLabel("Notes").last().getByText("Prefer small plans").waitFor();

  const statusFilter = page.getByRole("combobox", { name: "Decision status" });
  await statusFilter.click();
  await page.getByRole("option", { name: "Rolled back" }).click();
  await page.getByText("1 shown", { exact: true }).waitFor();
  assert.equal(await decisionButton(/Rounding rule/).count(), 0);
  await decisionButton(/Retry the build/).waitFor();

  // The populated page, with a decision open, passes the same checks as the other pages.
  await decisionButton(/Retry the build/).click();
  await detail.getByText(/Retry the build · task/).waitFor();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1050 });
    const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    assert.deepEqual(axe.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), [], `Autonomy at ${width}`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Autonomy overflow at ${width}`);
  }
  await page.setViewportSize({ width: 1440, height: 1050 });

  console.log("Jarl: an older Sindri, then jobs, answers, stop and approval power");
  await nav("Jarl");
  await page.getByText("Update Viking Factory to use Jarl").waitFor();
  assert.equal(await page.getByRole("button", { name: "Start job" }).count(), 0);
  // The tab strip folds into a menu, or shows every tab whole, when a count appears later.
  const strip = () => page.evaluate(() => {
    const nav = document.querySelector('nav[aria-label="Project pages"]');
    const list = nav.querySelector("ul");
    // Room left after the last tab; negative when the last one is cut off.
    const spare = Math.floor(list.getBoundingClientRect().right - list.lastElementChild.getBoundingClientRect().right) - (list.scrollWidth - list.clientWidth);
    return { folded: nav.style.visibility === "hidden", spare };
  });
  const { spare } = await strip();
  assert.ok(spare >= 0, "the tabs fit at 1440 before Jarl has anything to count");
  // Narrow the window until the tabs fit with a few pixels to spare: less than a count needs.
  let width = 1440;
  for (let left = spare; left > 8 || left < 0; ) {
    width -= left - 4;
    await page.setViewportSize({ width, height: 1050 });
    await wait(100);
    left = (await strip()).spare;
  }
  const jarl = installJarl(source);
  const reviews = async () => {
    const link = page.getByRole("navigation", { name: "Project pages" }).getByRole("link", { name: /^Quality & approvals/ });
    return Number(/\d+/.exec(await link.innerText())?.[0] ?? 0);
  };
  // The page follows the snapshot; nothing is pressed. J-11's plan counts under Quality only.
  const jobLink = (name) => page.getByRole("list", { name: "Jobs", exact: true }).getByRole("link", { name });
  await jobLink(/Limit how often/).waitFor();
  assert.equal(await page.getByText("Jarl's jobs could not be read").count(), 0, "both job reads pass Heimdall's checks");
  await page.locator('nav[aria-label="Project pages"] a[href^="/jarl"]').filter({ hasText: /\d/ }).waitFor({ state: "attached" });
  await page.waitForTimeout(300);
  const after = await strip();
  assert.ok(after.folded || after.spare >= 0, `a count cut the last tab off (${after.spare} px)`);
  // Folded, the shell measures with the menu's width taken: only a new page load unfolds it.
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.reload();
  assert.match(await page.getByRole("list", { name: "Jobs", exact: true }).getByRole("link").first().innerText(), /J-12/);
  await page.getByRole("navigation", { name: "Project pages" }).getByRole("link", { name: "Jarl 1", exact: true }).waitFor();
  assert.ok((await reviews()) >= 1);

  // With no job open, every open need is at hand.
  await page.getByRole("paragraph").filter({ hasText: "recommends holding this plan" }).waitFor();
  await jobLink(/Limit how often/).click();
  await page.waitForURL(/job=J-12/);
  const jobView = page.getByRole("group", { name: "Job J-12" });
  await jobView.getByRole("log").getByText(/Customers hammer the invoice export/).waitFor();
  await jobView.getByText("The sign-in endpoint already answers 429", { exact: false }).waitFor();
  await jobView.getByText("Jarl, under your grant · confidence 86%").waitFor();
  const sendAnswer = jobView.getByRole("button", { name: "Send answer" });
  assert.equal(await unavailable(sendAnswer), true);
  assert.match(await reasonOf(sendAnswer), /Write something first/);
  await jobView.getByRole("button", { name: "Use recommendation" }).click();
  assert.match(await jobView.getByLabel("Your answer").inputValue(), /^Per hour\. Accounts export in bursts/);
  // The answer is sent bare, with the need it settles; a slow reply points to the conversation.
  jarl.late = true;
  await jobView.getByLabel("Your answer").fill("Per hour");
  await page.keyboard.press("ControlOrMeta+Enter");
  await jobView.getByRole("status").getByRole("link", { name: "J-12's conversation" }).waitFor();
  assert.deepEqual(lastPost("/v1/jarl/messages"), { message: "Per hour", source: "heimdall", jobId: "J-12", needId: "need_window" });
  jarl.late = false;
  // A Sindri older than need IDs refuses one; with a single question open the bare answer is sent.
  jarl.noNeedId = true;
  await jobView.getByLabel("Your answer").fill("Per hour");
  await page.keyboard.press("ControlOrMeta+Enter");
  await jobView.getByText(/I'm revising the spec with that/).first().waitFor();
  assert.deepEqual(lastPost("/v1/jarl/messages"), { message: "Per hour", source: "heimdall", jobId: "J-12" });
  jarl.noNeedId = false;
  assert.equal(source.requests.findLast((r) => r.path === "/v1/jarl/messages").headers["x-sindri-approval"], undefined);
  await jobView.getByText("Needs you (1)").waitFor({ state: "detached" });
  await page.getByRole("navigation", { name: "Project pages" }).getByRole("link", { name: "Jarl", exact: true }).waitFor();

  // A refused message stays in the box and says why.
  source.intercept = (req, res) => {
    if (req.url !== "/v1/jarl/messages") return false;
    res.writeHead(409);
    res.end('{"error":{"code":"invalid_state","message":"this job has finished"}}');
    return true;
  };
  await jobView.getByLabel("Message Jarl about J-12").fill("One more thing");
  await jobView.getByRole("button", { name: "Send", exact: true }).click();
  await jobView.getByRole("alert").filter({ hasText: "this job has finished" }).waitFor();
  assert.equal(await jobView.getByLabel("Message Jarl about J-12").inputValue(), "One more thing");
  source.intercept = null;

  // An approval opens in the inspector on this page; approving leaves the next step to Jarl.
  await jobLink(/Delete draft invoices/).click();
  const held = page.getByRole("group", { name: "Job J-11" });
  await held.getByRole("link", { name: "Open the plan" }).click();
  await inspector.getByText("Part of Jarl's job J-11").waitFor();
  assert.equal(await inspector.getByRole("button", { name: "Approve and start" }).count(), 0);
  await inspector.getByRole("button", { name: "Approve for Jarl" }).click();
  await send("Backups are checked");
  await confirmed();
  assert.equal(source.requests.findLast((r) => r.path === "/v1/plans/pln_j11/approve").headers["x-sindri-approval"], "sindri-human-secret");
  assert.equal(source.workflow.plans.find((p) => p.id === "pln_j11").status, "approved");
  if (await inspector.isVisible()) await closeInspector();

  await page.getByRole("button", { name: "Stop job" }).click();
  await page.getByRole("dialog", { name: "Stop Jarl's job and cancel its run" }).waitFor();
  await send("Not now");
  await confirmed();
  assert.equal(jarl.jobs.find((j) => j.id === "J-11").status, "stopped");
  await held.getByRole("list", { name: "Job flow" }).getByText("Stopped").waitFor();
  assert.equal(await page.getByRole("button", { name: "Stop job" }).count(), 0);

  // Jarl may ask back instead of starting; a late answer is picked up without a reload.
  const composer = page.getByLabel("What should Jarl do?");
  const startJob = page.getByRole("button", { name: "Start job" });
  await composer.fill("What needs me?");
  // All projects are shown, so the job needs one.
  assert.match(await reasonOf(startJob), /Choose a project first/);
  await page.getByRole("combobox", { name: "Project for the new job" }).click();
  await page.getByRole("option", { name: "Invoice library" }).click();
  await startJob.click();
  await page.getByText("Two jobs need you: J-12 and J-11.").waitFor();
  jarl.late = true;
  await composer.fill("Tidy it up");
  await startJob.click();
  await page.getByText(/still working on it/).waitFor();
  jarl.messages.push({ seq: ++jarl.seq, jobId: null, role: "jarl", text: "Which part should I tidy up?", source: null, createdAt: new Date().toISOString() });
  await page.getByText("Which part should I tidy up?").waitFor();
  jarl.late = false;
  await composer.fill("Tidy up the totals module");
  await startJob.click();
  await page.getByRole("group", { name: "Job J-13" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("job"), "J-13");
  assert.deepEqual(lastPost("/v1/jarl/messages"), { message: "Tidy up the totals module", source: "heimdall", projectId: "prj_demo" });

  await page.getByRole("button", { name: "Revoke for Invoice library" }).click();
  await send("Reviewing by hand this week");
  await confirmed();
  const revoked = source.requests.findLast((r) => r.method === "DELETE");
  assert.equal(revoked.path, "/v1/jarl/grants/prj_demo");
  assert.equal(revoked.headers["x-sindri-approval"], undefined);
  await page.getByText(/waits for you at each approval\./).first().waitFor();
  await page.getByRole("button", { name: "Turn on for Invoice library" }).click();
  await page.getByRole("dialog", { name: "Let Jarl approve specs and plans in this project" }).waitFor();
  await send("Routine work");
  await confirmed();
  assert.equal(source.requests.findLast((r) => r.method === "PUT" && r.path === "/v1/jarl/grants/prj_demo").headers["x-sindri-approval"], "sindri-human-secret");
  await page.getByRole("button", { name: "Revoke for Invoice library" }).waitFor();

  // A need Jarl raises alone reaches Notifications, and opens its job.
  jarl.jobs.find((j) => j.id === "J-13").needs = [{ id: "need_try", kind: "problem", text: "Drafting failed three times. Try again?", recommendation: "Try again", answerIn: "chat", href: "/jarl?job=J-13" }];
  await nav("Notifications");
  await page.getByRole("button", { name: /Jarl needs you: Drafting failed three times/ }).click();
  await page.getByRole("group", { name: "Job J-13" }).getByRole("button", { name: "Use recommendation" }).waitFor();

  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Jump to" }).fill("Jarl");
  await page.getByRole("option", { name: "Jarl", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Jarl", exact: true }).waitFor();
  assert.equal(await page.getByText("Start the approved plan").count(), 0, "Jarl starts an approved plan without a grant too");

  // A job started just before the operator left does not pull them back.
  let releaseStart;
  const startHeld = new Promise((r) => (releaseStart = r));
  source.intercept = async (req) => (req.url === "/v1/jarl/messages" && (await startHeld), false);
  await page.getByRole("combobox", { name: "Project for the new job" }).click();
  await page.getByRole("option", { name: "Invoice library" }).click();
  await page.getByLabel("What should Jarl do?").fill("Add an export button");
  await page.getByRole("button", { name: "Start job" }).click();
  await page.getByRole("button", { name: "Jarl is reading…" }).waitFor();
  await nav("Pipeline");
  releaseStart();
  await until(() => jarl.jobs.some((j) => j.request === "Add an export button"), "the late job");
  await page.waitForTimeout(800);
  assert.equal(new URL(page.url()).pathname, "/pipeline");
  source.intercept = null;

  // An answer given in the Needs you list keeps Jarl's reply in view after its need is settled.
  await page.goto(app.url + "/jarl?project=prj_demo");
  const listed = page.getByRole("group", { name: "Needs you for J-13" });
  await listed.getByLabel("Your answer").fill("Try again");
  await page.keyboard.press("ControlOrMeta+Enter");
  await listed.getByText(/I'm revising the spec with that/).waitFor();
  await page.waitForTimeout(800);
  assert.equal(await listed.getByText(/I'm revising the spec with that/).count(), 1, "the reply stays");

  // Text for a new job belongs to the project it was written for.
  await page.getByLabel("What should Jarl do?").fill("Delete every draft invoice");
  const projectPicker = page.getByRole("banner").getByRole("button", { name: /^Project:/ });
  await projectPicker.click();
  await page.getByRole("option", { name: /Ledger app/ }).click();
  await page.waitForURL(/project=sp_ledger/);
  assert.equal(await page.getByLabel("What should Jarl do?").inputValue(), "");

  // A link to a job opens it under its own project.
  await page.goto(app.url + "/jarl?project=sp_ledger&job=J-11");
  await page.waitForURL(/project=prj_demo/);
  await page.getByRole("group", { name: "Job J-11" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("job"), "J-11");
  assert.match(await projectPicker.innerText(), /Invoice library/);
  await nav("Jarl");
  source.jarl = null;
  await page.getByText("Update Viking Factory to use Jarl").waitFor();

  console.log("Feedback Graph");
  await openProfile("Invoice library");
  await inspector.getByRole("heading", { name: /^Feedback Graph/ }).waitFor();
  await status(inspector, "Linked automatically").waitFor();
  await inspector.getByText("invoice-lib", { exact: true }).waitFor();
  await inspector.getByText("Never use floats for money").waitFor();
  await inspector.getByText("Applies when: Touching totals").waitFor();
  const clearLink = inspector.getByRole("button", { name: /^Clear override\b/ });
  assert.equal(await unavailable(clearLink), true);
  await inspector.getByText("There is no operator override to clear.").first().waitFor({ state: "attached" });
  await keepsTyping(inspector.getByLabel("Feedback Graph project key"));
  await inspector.getByLabel("Feedback Graph project key").fill("demo-app");
  await inspector.getByRole("button", { name: "Review link override" }).click();
  await send("Different key in Feedback Graph");
  await confirmed();
  const linkPut = source.requests.findLast((r) => r.method === "PUT" && r.path === "/v1/projects/prj_demo/feedback-graph");
  assert.deepEqual(JSON.parse(linkPut.body), { projectKey: "demo-app" });
  await status(inspector, "Linked by you").waitFor();
  await inspector.getByText("demo-app", { exact: true }).waitFor();
  await clearLink.click();
  await send("Back to automatic");
  await confirmed();
  await status(inspector, "Linked automatically").waitFor();
  assert.equal(JSON.parse(source.requests.findLast((r) => r.method === "PUT" && r.path === "/v1/projects/prj_demo/feedback-graph").body).projectKey, null);
  await closeInspector();
  await nav("Connections");
  await page.getByRole("tab", { name: "Services", exact: true }).click();
  await page.getByText("Sindri reaches Feedback Graph at http://127.0.0.1:8787.").first().waitFor();
  await nav("Pipeline");

  console.log("Work kinds: badges and unknown kinds");
  const qualityTab = page
    .getByRole("navigation", { name: "Project pages", exact: true })
    .getByRole("link", { name: /^Quality & approvals/ });
  const tabCount = async () => Number((await qualityTab.innerText()).match(/\d+/)?.[0] ?? 0);
  const countBefore = await tabCount();
  installWorkKinds(source);
  // The fact-check reported no gate result: the checks have not passed.
  source.work.reports.exe_research.research.factCheck.gatePassed = null;
  // A second document, to accept.
  source.workflow.deliveries.push({ id: "exe_taxes", executionId: "exe_taxes", projectId: "prj_demo", planId: "pln_res", status: "verified_pending_review" });
  source.work.reports.exe_taxes = structuredClone(source.work.reports.exe_research);
  source.work.reports.exe_taxes.research.question = "How are taxes rounded?";
  source.work.reports.exe_taxes.research.factCheck.gatePassed = true;
  await app.hub.refresh();
  await nav("Pipeline");
  const deliveryCard = (name) => stage("Delivery").getByRole("button", { name });
  await deliveryCard(/Why do totals drift\?/).waitFor();
  assert.match(await deliveryCard(/Why do totals drift\?/).innerText(), /Research/);
  assert.match(await deliveryCard(/Add totals cache/).innerText(), /PR review/);
  assert.match(await deliveryCard(/exe_odd/).innerText(), /Kind:\s*Other/);
  assert.match(await stage("Intake").getByRole("button", { name: /Mystery intake/ }).innerText(), /Kind:\s*Other/);
  assert.match(await stage("Intake").getByRole("button", { name: /Customer request/ }).innerText(), /Kind:\s*Change/);
  // An unknown kind keeps the code-change delivery view.
  await deliveryCard(/exe_odd/).click();
  await inspector.getByRole("button", { name: "Reassess quality gates" }).waitFor();
  assert.equal(await inspector.getByRole("region", { name: "Research document" }).count(), 0);
  await closeInspector();

  console.log("Work kinds: Quality lists documents and reviews");
  await nav("Quality & approvals");
  const documents = page.getByRole("table", { name: "Documents and reviews" });
  await documents.getByRole("row", { name: /Why do totals drift\?/ }).waitFor();
  await documents.getByRole("row", { name: /Add totals cache/ }).waitFor();
  assert.equal(await documents.getByRole("row", { name: /audit/i }).count(), 0);
  await documents.getByRole("row", { name: /Why do totals drift\?/ }).getByText("Reject or ask a follow-up (checks failed)").waitFor();
  await documents.getByRole("row", { name: /How are taxes rounded\?/ }).getByText("Accept or reject", { exact: true }).waitFor();
  // The tab counts the three documents and reviews with the other decisions.
  await until(async () => (await tabCount()) === countBefore + 3, "the Quality tab count");
  await documents.getByRole("row", { name: /Why do totals drift\?/ }).click();

  console.log("Work kinds: research document");
  const researchDoc = inspector.getByRole("region", { name: "Research document" });
  await researchDoc.waitFor();
  await inspector.getByText("Contains private lessons").waitFor();
  await researchDoc.getByText("Rounding happens per line").waitFor();
  await researchDoc.getByText("Never use floats for money").waitFor();
  await inspector.getByRole("list", { name: "Fact-check findings" }).getByText("Line 4 rounds, not line 5").waitFor();
  await inspector.getByRole("region", { name: "Guidance used" }).getByText("Security review").waitFor();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.url });
  await inspector.getByRole("button", { name: "Copy as Markdown" }).click();
  await page.getByText("Copied the document without private lessons.").first().waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /Rounding happens per line \[1\]\./);
  assert.match(copied, /Floats are used for money \[1\]\./);
  assert.doesNotMatch(copied, /\[2\]|lesson-7|## Sources/);
  const acceptDoc = inspector.getByRole("button", { name: "Accept document" });
  assert.match(await reasonOf(acceptDoc), /quality checks have not passed/);
  // A re-read after the summary changed keeps the open view and what was typed in it.
  await inspector.getByText("Ask a follow-up question", { exact: true }).click();
  const followUp = inspector.getByRole("button", { name: "Review follow-up" });
  assert.match(await reasonOf(followUp), /Ask a question first/);
  await inspector.getByLabel("Follow-up question").fill("Draft follow-up");
  source.work.reports.exe_research.research.factCheck.gatePassed = true;
  source.workflow.deliveries.find((d) => d.id === "exe_research").updatedAt = new Date().toISOString();
  await app.hub.refresh();
  await until(async () => !(await unavailable(acceptDoc)), "accept to become available");
  assert.equal(await inspector.getByLabel("Follow-up question").inputValue(), "Draft follow-up");
  const axeDoc = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  assert.deepEqual(axeDoc.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), [], "research document");
  // A rejection carries the reason the dialog asks for.
  await inspector.getByRole("button", { name: "Reject document" }).click();
  assert.equal(await unavailable(commandDialog.getByRole("button", { name: "Confirm" })), true);
  await send("Wrong module");
  await confirmed();
  assert.deepEqual(lastPost("/v1/executions/exe_research/reject"), { reason: "Wrong module" });
  assert.equal(
    source.requests.findLast((r) => r.path === "/v1/executions/exe_research/reject").headers["x-sindri-approval"],
    "sindri-human-secret",
  );
  await inspector.getByRole("region", { name: "Document", exact: true }).getByText("Rejected", { exact: true }).waitFor();
  // A decided document shows its decision in the footer instead of buttons that cannot be used.
  assert.equal(await acceptDoc.count(), 0);
  await inspector.getByText("This document was already rejected.").first().waitFor();
  await inspector.getByLabel("Follow-up question").fill("What about refunds?");
  await followUp.click();
  await send("Need refunds too");
  await confirmed();
  assert.deepEqual(lastPost("/v1/executions/exe_research/follow-up"), { question: "What about refunds?" });
  await inspector.getByRole("heading", { name: "What about refunds?" }).waitFor();
  await closeInspector();
  await documents.getByRole("row", { name: /Why do totals drift\?/ }).waitFor({ state: "detached" });

  await documents.getByRole("row", { name: /How are taxes rounded\?/ }).click();
  await inspector.getByRole("button", { name: "Accept document" }).click();
  await send("Reads right");
  await confirmed();
  assert.deepEqual(lastPost("/v1/executions/exe_taxes/accept"), { reason: "Reads right" });
  await inspector.getByRole("region", { name: "Document", exact: true }).getByText("Accepted", { exact: true }).waitFor();
  await closeInspector();
  await documents.getByRole("row", { name: /How are taxes rounded\?/ }).waitFor({ state: "detached" });

  console.log("Work kinds: PR review");
  await documents.getByRole("row", { name: /Add totals cache/ }).click();
  const prLink = inspector.getByRole("link", { name: /octo\/widgets#7 · Add totals cache/ });
  await prLink.waitFor();
  assert.equal(await prLink.getAttribute("href"), "https://github.com/octo/widgets/pull/7");
  assert.equal(await prLink.getAttribute("target"), "_blank");
  await inspector.getByText("1 included · 1 excluded").waitFor();
  await inspector.getByRole("table", { name: "Included findings" }).getByText("Cache never evicts entries").waitFor();
  await inspector.getByRole("table", { name: "Excluded findings" }).getByText("Rename the helper").waitFor();
  await inspector.getByText("Posting is blocked").waitFor();
  await inspector.getByText("private_tooling").waitFor();
  const edit = inspector.getByRole("link", { name: /Edit and post in Sindri/ });
  assert.equal(await edit.getAttribute("href"), source.url + "/#/deliveries?project=prj_demo&delivery=exe_review");
  assert.equal(await inspector.getByRole("button", { name: /post/i }).count(), 0, "Heimdall never posts a review");
  const axeReview = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  assert.deepEqual(axeReview.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), [], "PR review");
  // Posted in Sindri: the next snapshot shows it here.
  const posted = "https://github.com/octo/widgets/pull/7#pullrequestreview-9";
  source.work.reports.exe_review.review.posted = { htmlUrl: posted, postedAt: new Date().toISOString() };
  source.work.previews.exe_review = { ...source.work.previews.exe_review, posted: { htmlUrl: posted }, blockers: ["already_posted"] };
  await app.hub.refresh();
  await inspector.getByRole("link", { name: /Open the posted review/ }).waitFor();
  assert.equal(await inspector.getByRole("link", { name: /Open the posted review/ }).getAttribute("href"), posted);
  await closeInspector();
  await documents.getByRole("row", { name: /Add totals cache/ }).waitFor({ state: "detached" });

  console.log("Work kinds: research form");
  await nav("New work");
  const kinds = page.getByRole("radiogroup", { name: "Kind of work" });
  await kinds.getByRole("radio", { name: "Research" }).click();
  const ask = page.getByRole("button", { name: "Save and draft spec" });
  assert.match(await reasonOf(ask), /Ask a question first/);
  const lessons = page.getByRole("checkbox", { name: "Lessons from your feedback history" });
  await page.waitForFunction(() => document.querySelector("#research-src-lessons")?.checked === true);
  assert.equal(await page.getByRole("checkbox", { name: "Project code" }).isChecked(), true);
  assert.equal(await page.getByRole("checkbox", { name: "Web" }).isChecked(), false);
  assert.equal(await page.getByRole("switch", { name: "Fact-check the document" }).getAttribute("aria-checked"), "true");
  await page.getByLabel("Question", { exact: true }).fill("Why do refunds round?");
  await page.getByRole("checkbox", { name: "Project code" }).uncheck();
  assert.equal(await unavailable(ask), false, "lessons alone are a source");
  await lessons.uncheck();
  assert.match(await reasonOf(ask), /Pick at least one source/);
  await page.getByRole("checkbox", { name: "Web" }).check();
  await page.getByRole("switch", { name: "Fact-check the document" }).click();
  await page.getByLabel("Notes (optional)").fill("Keep it short");
  await page.getByRole("checkbox", { name: /House style/ }).check();
  const axeResearch = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  assert.deepEqual(axeResearch.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), [], "research form");
  // The snapshot read after a confirmed command fails: a warning, not a command error.
  await page.route("**/api/snapshot", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"Snapshot unavailable"}' }),
    { times: 1 },
  );
  await ask.click();
  await send("Customer question");
  await confirmed();
  await page.getByText(/The request was confirmed, but the current state could not be read \(Snapshot unavailable\)/).first().waitFor();
  assert.deepEqual(lastPost("/v1/intakes"), {
    projectId: "prj_demo",
    title: "Why do refunds round?",
    body: "",
    workKind: "research",
    research: { sources: { code: false, feedbackGraph: false, web: true }, factCheck: false },
    notes: "Keep it short",
    skillIds: ["sk_style"],
  });
  await landedInProgress();
  // New work starts blank again.
  await nav("New work");
  await kinds.getByRole("radio", { name: "Research" }).click();
  assert.equal(await page.getByLabel("Question", { exact: true }).inputValue(), "", "the form clears once sent");
  // A project without a lessons link offers no lessons source, and says why.
  await page.getByRole("combobox", { name: "Project", exact: true }).click();
  await page.getByRole("option", { name: "Ledger app" }).click();
  await page.getByText("This project is not linked to a lessons source.").waitFor();
  assert.equal(await lessons.isDisabled(), true);
  assert.equal(await lessons.isChecked(), false);
  await page.getByRole("combobox", { name: "Project", exact: true }).click();
  await page.getByRole("option", { name: "Invoice library" }).click();

  console.log("Work kinds: PR review form");
  await kinds.getByRole("radio", { name: "Review a PR" }).click();
  // The project's default review skills are selected to start with.
  await page.waitForFunction(() => document.querySelector("#pr-skills-sk_sec")?.checked === true);
  const importPr = page.getByRole("button", { name: "Review pull request import" });
  assert.match(await reasonOf(importPr), /Paste a pull request URL first/);
  await keepsTyping(page.getByLabel("Pull request URL"));
  await page.getByLabel("Pull request URL").fill("https://github.com/octo/widgets/issues/7");
  await page.getByText("This is not a GitHub pull request URL.").waitFor();
  assert.match(await reasonOf(importPr), /github\.com pull request URL/);
  await page.getByLabel("Pull request URL").fill("https://github.com/octo/widgets/pull/7");
  await page.getByLabel("Notes (optional)").fill("Watch the cache");
  await importPr.click();
  await send("Review before merge");
  // Sindri cannot tell the project: the dialog closes and the form asks.
  await commandDialog.waitFor({ state: "hidden" });
  await page.getByText("Which project is this pull request for?").waitFor();
  const importFor = page.getByRole("button", { name: "Review import for this project" });
  assert.match(await reasonOf(importFor), /Choose the project first/);
  const axePr = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  assert.deepEqual(axePr.violations.map((v) => [v.id, v.nodes.map((n) => n.target)]), [], "PR review form");
  await page.getByRole("combobox", { name: "Project for this pull request" }).click();
  await page.getByRole("option", { name: "Ledger app" }).click();
  // The chosen project's default skills replace the ones the operator did not change.
  await page.waitForFunction(() => document.querySelector("#pr-skills-sk_style")?.checked === true);
  assert.equal(await page.getByRole("checkbox", { name: /Security review/ }).isChecked(), false);
  await importFor.click();
  await send("Review before merge");
  await confirmed();
  assert.deepEqual(lastPost("/v1/intakes/import"), {
    url: "https://github.com/octo/widgets/pull/7",
    workKind: "pr_review",
    projectId: "sp_ledger",
    notes: "Watch the cache",
    skillIds: ["sk_style"],
  });
  await landedInProgress();
  await nav("Pipeline");

  console.log("Project filter survives the ID change");
  const picker = page.getByRole("banner").getByRole("button", { name: /^Project:/ });
  await picker.click();
  await page.getByRole("option", { name: /Ledger app/ }).click();
  await stage("Specification").getByRole("button", { name: /Ledger export/ }).waitFor();
  assert.equal(await stage("Specification").getByRole("button").count(), 1);
  source.data.projects.push({ id: "prj_ledger", name: "ledger", repoPath: "/example/ledger" });
  await app.hub.refresh();
  // Nothing should change, so there is no condition to wait on: give the snapshot time to land.
  await wait(600);
  assert.match(await picker.innerText(), /Ledger app/);
  assert.equal(await stage("Specification").getByRole("button", { name: /Ledger export/ }).count(), 1);

  console.log("Fields for IDs, paths and addresses keep what is typed");
  for (const [screen, label] of [["Activity", "Search events"], ["Pipeline", "Search records"], ["Projects", "Search projects"], ["Fleet", "Supervisor ID"], ["Connections", "Service origin"]]) {
    await nav(screen);
    await keepsTyping(page.getByRole("main").getByLabel(label, { exact: true }).first());
  }

  console.log("New repository becomes the current project");
  await nav("New work");
  await page.getByText("Add a project", { exact: true }).click();
  await page.getByLabel("Project name", { exact: true }).fill("New local tools");
  await keepsTyping(page.getByLabel("Absolute repository path"));
  await page.getByLabel("Absolute repository path").fill("/example/new-local-tools");
  await page.getByRole("button", { name: "Review project creation" }).click();
  await send("Connect the new repository");
  await inspector.getByRole("heading", { name: "New local tools" }).waitFor();
  const added = source.workflow.projects.find((p) => p.name === "New local tools");
  assert.equal(new URL(page.url()).searchParams.get("project"), added.id);
  await closeInspector();
  await page.getByLabel("Intake title", { exact: true }).fill("First local ticket");
  await page.getByLabel("Request", { exact: true }).fill("Check the new tools.");
  await page.getByRole("button", { name: "Save intake" }).click();
  await send("Save the first ticket");
  await confirmed();
  assert.equal(lastPost("/v1/intakes").projectId, added.id);

  console.log("Session expiry");
  // The browser drops the session cookie when its lifetime ends; the next request is refused.
  await context.clearCookies();
  await page.getByRole("navigation", { name: "Project pages" }).getByRole("link", { name: "Activity" }).click();
  await page.getByText("Your session ended. Sign in again.").waitFor();
  await page.getByLabel("Access token", { exact: true }).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);

  console.log("Session loss");
  await page.getByLabel("Access token", { exact: true }).fill("test-workflow");
  await page.getByRole("button", { name: "Connect to factory" }).click();
  await page.getByRole("navigation", { name: "Project pages" }).waitFor();
  assert.equal(await page.getByText("Your session ended. Sign in again.").count(), 0);
  // Signing out elsewhere ends this page's event stream, which returns it to sign-in.
  await page.evaluate(() =>
    fetch("/api/logout", {
      method: "POST",
      headers: { "x-heimdall-request": "1", "content-type": "application/json" },
      body: "{}",
    }),
  );
  await page.getByText("Your session ended. Sign in again.").waitFor();
  await page.getByLabel("Access token", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "PASS: latest versions, received intake, cancelled tasks, gated controls with reasons, inline questions, timeout resend, retained details, stale pairing, run start, exact patch downloads, execution profile, escalations of ended runs, run cancel, intake to cancelled run, blank intake draft, delivery change request, Autonomy (all) (modes, pause) and Autonomy decision log (accept with edit, note, reject, refused and allowed rollback, global note, filters), Jarl (older Sindri, live jobs, answers, refused message, linked approval, stop, late reply, new job, revoke and turn on, notification, palette), Feedback Graph link and status, work kinds (badges, Other for unknown kinds, documents and reviews on Quality, research accept/reject/follow-up and copy without private lessons, read-only PR review with leak check and Sindri link, live posted state, research and PR review forms with validation and project_required), stable project filter, session expiry and session loss.",
  );
} finally {
  await browser.close();
  await app.close();
  await source.close();
  rmSync(dir, { recursive: true, force: true });
}
