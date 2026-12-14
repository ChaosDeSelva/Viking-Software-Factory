import { describe, expect, it } from "vitest";
import { linkedGuideScreen, sindriGuidePath } from "./guide-link.js";
import { answerOperatorQuestion, operatorSuggestions } from "./operator-help.js";

const mission = linkedGuideScreen("mimir.mission-detail")!;

describe("opening the guide from another dashboard", () => {
  it.each([
    ["mimir", "mission-detail"],
    ["skidbladnir", "worker-detail"],
  ] as const)("keeps the %s screen through sign-in", (app, screen) => {
    const href = new URL(sindriGuidePath(app, screen), "http://127.0.0.1:14310/#/overview");
    expect(href.port).toBe("14310");
    const source = linkedGuideScreen(href.searchParams.get("guide"));
    expect(source?.screen).toBe(screen);
    expect(href.hash).toBe("#/docs/" + source?.slug + "?section=" + source?.anchor);
  });
  it("only accepts screen identifiers in the published catalog", () => {
    expect(linkedGuideScreen("mimir.mission-detail/another-project")).toBeUndefined();
    expect(sindriGuidePath("mimir", "unlisted-screen")).toContain("guide=mimir.overview");
  });
  it.each([
    [
      "How do I get my first local project from a folder to a working branch?",
      "Create project",
      "start-your-first-local-project",
    ],
    [
      "Why is my task waiting and should I approve something?",
      "Approvals awaiting you",
      "find-your-next-action",
    ],
    [
      "Which commit did QA actually test and where are the test results?",
      "commit",
      "check-what-qa-tested",
    ],
    [
      "The desktop says the factory isn’t answering. How do I get it running again?",
      "Check health",
      "the-factory-isnt-answering",
    ],
    [
      "Where can I see the local branch without opening a pull request?",
      "git branch",
      "find-the-verified-commit-and-create-a-local-branch",
    ],
  ])("answers %s from the actual operator section", (question, action, anchor) => {
    const answer = answerOperatorQuestion(question, mission);
    expect(answer.answer).toContain(action);
    expect(answer.links[0]?.href).toContain("#" + anchor);
    expect(answer.answer).not.toContain("{{");
  });
  it.each([
    ["How do I add a repo that's already on my Mac?", "Create project"],
    [
      "The factory says it is waiting on me. Where do I go to approve it?",
      "Approvals awaiting you",
    ],
    ["How can I tell whether QA checked the same commit I am looking at?", "commit"],
    ["I want to see my finished changes on a local branch. Where do I look?", "git branch"],
    ["The factory won't start. How can I get it running?", "Check health"],
    ["How do I tell the factory to start coding a ticket?", "Execute plan"],
    ["Can you recommend a restaurant for dinner tonight?", "couldn’t match"],
  ])("understands an operator asking %s", (question, action) => {
    expect(answerOperatorQuestion(question, mission).answer).toContain(action);
  });
  it("explains a failed QA test and keeps provenance and unrelated questions distinct", () => {
    const answer = answerOperatorQuestion(
      "My QA test failed. Where can I see what went wrong and what should I do next?",
      mission,
    );
    expect(answer.links[0]?.href).toBe("/docs/troubleshooting#a-qa-test-failed");
    for (const action of [
      "Open in Mimir",
      "exit code",
      "brokkr/runs/",
      "Mimir mission status",
      "If the mission is **Active**",
      "If the mission is **Failed** or **Cancelled**",
      "Restart run even when Sindri still shows **Needs you**",
      "What should change",
    ]) {
      expect(answer.answer).toContain(action);
    }
    for (const question of [
      "Which commit did QA test?",
      "Which commit did QA test before it failed?",
    ]) {
      expect(answerOperatorQuestion(question, mission).links[0]?.href).toBe(
        "/docs/operator-guide#check-what-qa-tested",
      );
    }
    expect(
      answerOperatorQuestion("What should I do when a QA test fails?", mission).links[0]?.href,
    ).toBe("/docs/troubleshooting#a-qa-test-failed");
    expect(answerOperatorQuestion("Why did my driving test fail?", mission).answer).toContain(
      "couldn’t match",
    );
  });
  it("offers screen context, relevant prompts and an honest fallback", () => {
    expect(answerOperatorQuestion("What is this screen?", mission).links[0]?.href).toBe(
      mission.href,
    );
    expect(
      answerOperatorQuestion("Why is QA waiting for my approval?", mission).links[0]?.href,
    ).toContain("find-your-next-action");
    expect(answerOperatorQuestion("Which office branch serves my town?", mission).answer).toContain(
      "couldn’t match",
    );
    expect(operatorSuggestions(mission)).toContain("Which commit did QA test?");
    expect(answerOperatorQuestion("How old is the moon?", mission).answer).toContain(
      "couldn’t match",
    );
  });
});
