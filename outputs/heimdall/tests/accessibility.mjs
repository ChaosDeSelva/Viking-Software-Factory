// Automated accessibility (axe, WCAG 2.1 A/AA) and no horizontal overflow on every page, each
// Connections tab and the docs, in light and dark, at phone, tablet and desktop widths.
import { chromium } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHeimdall } from "../apps/server/main.mjs";
import { fixture, installJarl, installWorkKinds } from "./fixture.mjs";

const dir = mkdtempSync(join(tmpdir(), "heimdall-accessibility-"));
const source = await fixture();
installWorkKinds(source);
installJarl(source);
const app = await startHeimdall({ env: {
  HEIMDALL_PORT: "0", HEIMDALL_DATA_DIR: dir, HEIMDALL_TOKEN: "test-components",
  MIMIR_URL: source.url, MIMIR_TOKEN: "fixture-token",
  SINDRI_URL: source.url, SINDRI_TOKEN: "fixture-token",
}, operatorCode: "test-operator" });
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, reducedMotion: "reduce" });
const page = await context.newPage();
const errors = [];
page.on("pageerror", error => errors.push(error.message));
page.setDefaultTimeout(10000);
// Path → the page's H1, so each check runs on the rendered page rather than a loading state.
const PAGES = [
  ["/", "Overview"],
  ["/pipeline", "Pipeline"],
  ["/crews", "Crews & agents"],
  ["/graph", "Execution graph"],
  ["/activity", "Activity"],
  ["/quality", "Quality & approvals"],
  ["/documents", "Documents"],
  ["/autonomy", "Autonomy"],
  ["/jarl", "Jarl"],
  ["/new-work", "New work"],
  ["/in-progress", "In progress"],
  ["/notifications", "Notifications"],
  ["/projects", "Projects"],
  ["/connections/services", "Connections"],
  ["/connections/access", "Connections"],
  ["/connections/display", "Connections"],
  ["/connections/audit", "Connections"],
  ["/fleet", "Fleet"],
  ["/autonomy/all", "Autonomy (all)"],
  ["/docs/glossary", "Glossary"],
  ["/docs/heimdall-screens", "Heimdall screens"],
];
const kindForm = (kind, ready) => async () => {
  await page.goto(app.url + "/new-work?project=prj_demo");
  await page.getByRole("radiogroup", { name: "Kind of work" }).getByRole("radio", { name: kind }).click();
  await page.getByRole("button", { name: ready }).waitFor();
  await page.getByText("Loading skills…").waitFor({ state: "detached" });
};
const delivery = (id, region) => async () => {
  await page.goto(app.url + `/quality?project=prj_demo&inspect=deliveries:${id}`);
  await page.getByRole("dialog").getByRole("region", { name: region }).waitFor();
};
const WORK_STATES = [
  ["New work: research", kindForm("Research", "Save and draft spec")],
  ["New work: PR review", kindForm("Review a PR", "Review pull request import")],
  ["Inspector: research document", delivery("exe_research", "Research document")],
  ["New work: plan from text", kindForm("Plan from text", "Save and draft spec")],
  ["Inspector: plan", async () => {
    await delivery("exe_plan", "Plan")();
    const plan = page.getByRole("dialog");
    await plan.getByLabel("Diagram").first().waitFor();
    // A fact-check that asked for changes says what to do next, where the plan is read.
    await plan.getByText("The fact-check asked for changes", { exact: true }).waitFor();
    await plan.getByText(/1 major · 1 minor/).first().waitFor();
    await plan.getByLabel("What to change").waitFor();
    assert.equal(await plan.getByRole("button", { name: "Re-run quality checks" }).count(), 0);
    // The way out of a fact-check that keeps asking: accept over it, with a reason.
    assert.equal(await plan.getByRole("button", { name: "Accept over the fact-check" }).count(), 1);
    assert.equal(await plan.getByRole("button", { name: "Accept plan" }).count(), 0);
    await plan.getByRole("tab", { name: /Fact-check/ }).click();
    const facts = plan.getByRole("list", { name: "Fact-check findings" });
    await facts.getByText("The Sources list skips [2]").waitFor();
    // The run's input folders are dropped from the location, and the fix reads apart.
    await facts.getByText("proposal.md:12", { exact: true }).waitFor();
    await facts.getByText("move the export to week 2.").waitFor();
  }],
  ["Documents: use an accepted plan as context", async () => {
    await page.goto(app.url + "/documents");
    const table = page.getByRole("table", { name: "Accepted documents" });
    await table.getByText("Accepted config plan").waitFor();
    // A plan with no decision is not in the library.
    assert.equal(await table.getByText("Plan for proposal").count(), 0);
    // A version a decided revision replaced shows only with the switch, and never waits.
    assert.equal(await table.getByText("Replaced config plan").count(), 0);
    await page.getByLabel("Show rejected and replaced").check();
    await table.getByText("Replaced config plan").waitFor();
    await table.getByText("Replaced by a revision").waitFor();
    await page.getByLabel("Show rejected and replaced").uncheck();
    await page.getByRole("table", { name: "Uploaded files" }).getByText("call-notes.md").waitFor();
    await table.getByRole("button", { name: "Use as context" }).click();
    await page.waitForURL(/\/new-work\?.*context=exe_accepted/);
    const picked = page.getByRole("checkbox", { name: /Accepted config plan/ });
    await picked.waitFor();
    assert.equal(await picked.isChecked(), true);
    // Uploaded files are offered too.
    await page.getByRole("checkbox", { name: /call-notes\.md/ }).waitFor();
  }],
  ["Quality: a replaced plan does not wait", async () => {
    await page.goto(app.url + "/quality?project=prj_demo");
    const docs = page.getByRole("table", { name: "Documents and reviews" });
    await docs.waitFor();
    await page.waitForTimeout(500);
    assert.equal(await docs.getByText("Replaced config plan").count(), 0);
  }],
  ["Overview: results", async () => {
    await page.goto(app.url + "/?project=prj_demo");
    const list = page.getByRole("list", { name: "Results" });
    await list.getByText("Accepted config plan").waitFor();
    assert.match(await list.innerText(), /Plan accepted/);
    assert.equal(await list.getByText("Replaced config plan").count(), 0);
  }],
  ["Inspector: plan revision", async () => {
    await page.goto(app.url + "/quality?project=prj_demo");
    const row = page.getByText('Revision of "Config plan": approve it to plan and run the revision');
    await row.waitFor();
    await page.goto(app.url + "/quality?project=prj_demo&inspect=specs:spc_revision");
    const spec = page.getByRole("dialog");
    await spec.getByText("This is a revision", { exact: true }).waitFor();
    await spec.getByRole("button", { name: "Approve, plan and start" }).waitFor();
  }],
  ["Jarl: a job with a question", async () => {
    await page.goto(app.url + "/jarl?project=prj_demo&job=J-12");
    const job = page.getByRole("group", { name: "Job J-12" });
    await job.getByLabel("Your answer").waitFor();
    await job.getByRole("log").getByText(/I need one answer/).waitFor();
    await job.getByText(/confidence 86%/).waitFor();
  }],
  ["Jarl: delivered with failed gates", async () => {
    await page.goto(app.url + "/jarl?project=prj_demo&job=J-7");
    const job = page.getByRole("group", { name: "Job J-7" });
    await job.getByText(/gates failed on 1 of 3 checked tasks/).waitFor();
    await job.getByRole("img", { name: "Status: Delivered, gates failed" }).waitFor();
    await job.getByRole("link", { name: "Gate results" }).waitFor();
  }],
  // A title without spaces wraps too.
  ["Jarl: a job with a long unbroken title", async () => {
    const long = { ...source.jarl.jobs.find((j) => j.id === "J-8"), id: "J-99", title: "Move" + "PdfRenderer".repeat(7) + "Now" };
    if (!source.jarl.jobs.some((j) => j.id === "J-99")) source.jarl.jobs.push(long);
    await page.goto(app.url + "/jarl?project=prj_demo&job=J-99");
    await page.getByRole("group", { name: "Job J-99" }).waitFor();
  }],
  // Reasoning with long backticked names wraps instead of widening the page.
  ["Jarl: a plan held with long reasoning", async () => {
    await page.goto(app.url + "/jarl?project=prj_demo&job=J-11");
    await page.getByRole("group", { name: "Job J-11" }).getByText(/deleteDraftInvoicesOlderThanNinetyDays/).waitFor();
  }],
  ["Jarl: a failed job", async () => {
    await page.goto(app.url + "/jarl?project=prj_demo&job=J-8");
    await page.getByRole("list", { name: "Job flow" }).getByText("Not reached").waitFor();
  }],
  ["Inspector: PR review", async () => {
    await delivery("exe_review", "Leak check")();
    await page.getByRole("dialog").getByText("Posting is blocked").waitFor();
  }],
];
try {
  await page.goto(app.url);
  await page.getByLabel("Access token", { exact: true }).fill("test-components");
  await page.getByRole("button", { name: "Connect to factory" }).click();
  await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor();
  const findings = [];
  for (const theme of ["Light", "Dark"]) {
    // The bottom bar's theme menu sets <html data-theme>; the choice survives page loads.
    await page.setViewportSize({ width: 1440, height: 1050 });
    await page.getByRole("contentinfo").getByRole("button", { name: /^Theme:/ }).click();
    await page.getByRole("menuitemradio", { name: theme }).click();
    await page.getByRole("contentinfo").getByRole("button", { name: `Theme: ${theme}` }).waitFor();
    for (const width of [390, 768, 1440]) {
      await page.setViewportSize({ width, height: 1050 });
      for (const [path, title] of PAGES) {
        await page.goto(app.url + path + "?project=prj_demo");
        await page.getByRole("heading", { level: 1, name: title, exact: true }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme.toLowerCase(), `${path} theme`);
        if (path.startsWith("/connections/"))
          await page.getByRole("tab", { selected: true }).waitFor();
        const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
        for (const violation of result.violations) findings.push({ theme, width, path, rule: violation.id, targets: violation.nodes.map(n => n.target) });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${path} overflow at ${width} (${theme})`);
      }
      // States reached by a click or an inspector link: the work-kind forms and delivery views.
      for (const [name, open] of WORK_STATES) {
        await open();
        const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
        for (const violation of result.violations) findings.push({ theme, width, path: name, rule: violation.id, targets: violation.nodes.map(n => n.target) });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} overflow at ${width} (${theme})`);
      }
      // The inspector is modal; leave it so the theme menu is reachable again.
      await page.goto(app.url + "/?project=prj_demo");
      await page.getByRole("heading", { level: 1, name: "Overview" }).waitFor();
    }
  }
  assert.deepEqual(findings, []);
  assert.deepEqual(errors, []);
  console.log(`PASS: automated accessibility and no overflow on ${PAGES.length} screens (every page, each Connections tab, docs) and ${WORK_STATES.length} states (research and PR review forms, inspector views and Jarl jobs), light and dark themes, 390/768/1440 widths`);
} finally {
  await browser.close();
  await app.close();
  await source.close();
  rmSync(dir, { recursive: true, force: true });
}
