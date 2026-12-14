import { parseDocHref } from "./markdown.js";
import { docSection, screenIntroduction } from "./pages.js";
import type { ScreenRef } from "./types.js";

const topics = {
  failedTest: {
    question: "What should I do when a QA test fails?",
    href: "/docs/troubleshooting#a-qa-test-failed",
    matches: [
      /\b(fail(?:ed|s|ing|ures?)?|red)\b/i,
      /\b(qa|verification|tests?|checks?|gate)\b/i,
      /\b(qa|brokkr|verification|factory|mission|task|run|gate|unit|integration|suite|build|ci|(?:my|a|the|this) tests?)\b/i,
    ],
  },
  recovery: {
    question: "How do I recover a service that isn’t answering?",
    href: "/docs/troubleshooting#the-factory-isnt-answering",
    matches: [
      /\b(offline|unavailable|unhealthy|recover|restart|not (running|answering|responding)|isn.t (answering|running|responding)|won.t (start|load)|service.{0,8}down)\b/i,
    ],
  },
  start: {
    question: "How do I start my first local project?",
    href: "/docs/ticket-to-delivery#start-your-first-local-project",
    matches: [
      /\b(first (local )?(project|run|change)|getting started|(start|begin) (coding|implementing|working on) (a |my |this )?(ticket|change|request|task)|get (the |my )?factory (coding|started)|where (do|should) I (start|begin)|new project|(add|start|create) (a |my )?(local )?(project|repo)|bootstrap)\b/i,
    ],
  },
  waiting: {
    question: "Why is my run waiting?",
    href: "/docs/operator-guide#find-your-next-action",
    matches: [
      /\b(waiting|blocked|stuck|pending|approval|approve|dependencies|next action)\b/i,
      /\b(run|task|mission|factory|approval|approve|dependencies|qa|plan|next action)\b/i,
    ],
  },
  qa: {
    question: "Which commit did QA test?",
    href: "/docs/operator-guide#check-what-qa-tested",
    matches: [/\b(qa|tested|test results?|verification report|checked commit)\b/i],
  },
  branch: {
    question: "Where is my local branch?",
    href: "/docs/operator-guide#find-the-verified-commit-and-create-a-local-branch",
    matches: [
      /\b(branch|checkout|check out|export|patch file)\b/i,
      /\b(local|git|repo|repository|commit|checkout|patch|worktree|verified|code|pull request|factory)\b/i,
    ],
  },
} as const;

const findTopic = (question: string) => {
  if (
    /\b(which|what) (?:git )?(commit|revision|sha|tree)\b/i.test(question) &&
    topics.qa.matches.every((rule) => rule.test(question))
  ) {
    return topics.qa;
  }
  return Object.values(topics).find((topic) => topic.matches.every((rule) => rule.test(question)));
};

export function operatorSuggestions(screen: ScreenRef): string[] {
  if (screen.app === "skidbladnir") return [topics.recovery.question, topics.waiting.question];
  if (["missions", "mission-detail", "reviews"].includes(screen.screen))
    return [topics.waiting.question, topics.qa.question, topics.branch.question];
  return [topics.start.question, topics.waiting.question, topics.qa.question];
}

/** Read local operator instructions without consulting a project, service state or model provider. */
export function answerOperatorQuestion(question: string, screen: ScreenRef) {
  const topic = findTopic(question);
  const ref = topic && parseDocHref(topic.href);
  const section = ref?.anchor ? docSection(ref.slug, ref.anchor) : undefined;
  if (topic && section) {
    return {
      answer: section.blocks.join("\n\n"),
      links: [{ label: section.title, href: topic.href }],
    };
  }
  if (/\b(this (screen|page)|looking at|what is this)\b/i.test(question)) {
    const answer = screenIntroduction(screen.app, screen.screen);
    if (answer) return { answer, links: [{ label: screen.title, href: screen.href }] };
  }
  return {
    answer:
      "I couldn’t match that question to a walkthrough. Choose a guide below. To inspect a particular run, open its project in Sindri and use Ask there.",
    links: Object.values(topics).map((t) => ({ label: t.question, href: t.href })),
  };
}
