import { describe, expect, it } from "vitest";
import { createFactoryDocs } from "./factory-docs.js";
import { buildGuidePrompt } from "./guide.js";

const docs = createFactoryDocs();

describe("createFactoryDocs: glossary", () => {
  it("looks terms up case-insensitively by term, id and alias", () => {
    expect(docs.empty).toBe(false);
    for (const t of ["Escalation", "ESCALATION", " escalation "])
      expect(docs.glossary(t)?.term).toBe("Escalation");
    expect(docs.glossary("Pairing Code")?.term).toBe("Approval pairing code");
    expect(docs.glossary("approval-pairing-code")?.term).toBe("Approval pairing code");
    const e = docs.glossary("escalation")!;
    expect(Object.keys(e).sort()).toEqual(["long", "seeAlso", "short", "term"]);
    expect(e.short.length).toBeLessThanOrEqual(140);
  });

  it("resolves unambiguous multi-word raw status values, not ambiguous or empty ones", () => {
    expect(docs.glossary("not_paired")?.term).toMatch(/^Not paired \(/);
    expect(docs.glossary("not paired")?.term).toMatch(/^Not paired \(/);
    expect(docs.glossary("budget exceeded")?.term).toBe("Budget exceeded");
    expect(docs.glossary("draft")).toBeUndefined();
    expect(docs.glossary("")).toBeUndefined();
    expect(docs.glossary("no such thing at all")).toBeUndefined();
  });
});

describe("createFactoryDocs: search", () => {
  it("returns the relevant section, not the whole page", () => {
    const cases: [string, RegExp][] = [
      ["What is an escalation?", /escalation/i],
      ["Why is my task blocked by budget?", /budget/i],
    ];
    for (const [q, title] of cases) {
      const hits = docs.search(q);
      expect(hits.length, q).toBeGreaterThan(0);
      expect(hits[0]!.title, q).toMatch(title);
      expect(hits[0]!.title, q).toContain(" › ");
      expect(hits[0]!.slug, q).toMatch(/^[a-z0-9-]+#[a-z0-9-]+$/);
      for (const h of hits) expect(h.text.length).toBeLessThanOrEqual(2000);
    }
  });

  it("finds where to delete a project's data", () => {
    expect(docs.search("How do I delete project data?")[0]!.slug).toMatch(/delete/);
  });

  it("finds the companion control for the pairing code", () => {
    const [section] = docs.search("Where do I find the pairing code?");
    expect(section?.text).toContain("Copy pairing code");
  });

  it("retrieves the operator's QA checklist from the docs bundled with the Guide", () => {
    const [section] = docs.search("Check what QA tested");
    expect(section?.slug).toBe("operator-guide#check-what-qa-tested");
    expect(section?.text).toContain("commit");
  });

  it.each([
    [
      "How do I get my first local project from a folder to a working branch?",
      "ticket-to-delivery#start-your-first-local-project",
      "Execute plan",
    ],
    [
      "Why is my task waiting and should I approve something?",
      "operator-guide#find-your-next-action",
      "incoming arrows",
    ],
    [
      "My QA test failed. Where can I see what went wrong and what should I do next?",
      "troubleshooting#a-qa-test-failed",
      "Restart run even when Sindri still shows",
    ],
    [
      "Which commit did QA actually test and where are the test results?",
      "operator-guide#check-what-qa-tested",
      "sourceTree",
    ],
    [
      "The desktop says the factory isn’t answering. How do I get it running again?",
      "troubleshooting#the-factory-isnt-answering",
      "Check health",
    ],
    [
      "Where can I see the local branch without opening a pull request?",
      "operator-guide#find-the-verified-commit-and-create-a-local-branch",
      "git branch",
    ],
  ])("sends actionable local guidance for %s", (question, slug, action) => {
    const prompt = buildGuidePrompt({
      question,
      context: { app: "sindri" },
      state: { projects: [] },
      docs,
    });
    expect(prompt.user).toContain(`id="docs:${slug}" kind="docs"`);
    expect(docs.search(question).find((hit) => hit.slug === slug)?.text).toContain(action);
  });

  it("returns nothing for an empty or stop-word query, and unique slugs otherwise", () => {
    expect(docs.search("")).toEqual([]);
    expect(docs.search("what is the")).toEqual([]);
    const slugs = docs.search("escalation budget pairing").map((h) => h.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs.length).toBeLessThanOrEqual(8);
  });

  it("feeds the Guide prompt with docs and glossary blocks", () => {
    const p = buildGuidePrompt({
      question: "What is an escalation?",
      context: { app: "sindri" },
      state: { projects: [] },
      docs,
    });
    expect(p.docsAbsent).toBe(false);
    expect(p.user).toMatch(/id="docs:[a-z0-9-]+#[a-z0-9-]*escalation[a-z0-9-]*" kind="docs"/);
    expect(p.user).toContain('id="glossary:Escalation" kind="glossary"');
  });
});
