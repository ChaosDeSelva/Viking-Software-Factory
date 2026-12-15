import { detectInjection, type InjectionFinding } from "@sindri/director";
import type { GuidanceSnapshot } from "@sindri/knowledge";
import type { SpecBody } from "@sindri/specs";
import type { PlanTask, PlanWork } from "./schema.js";

type TaskText = Pick<PlanTask, "id" | "objective" | "inputs" | "outputs">;

/**
 * Text that reads like instructions in what a plan was built from and its agents will read: an
 * operator, a ticket, a repository or a model wrote it. Sindri's own brief wording is never
 * scanned: it talks about rules and instructions, so it would match every plan. Each entry is
 * scanned on its own, since two harmless entries can read like one instruction when joined.
 */
export function scanBriefText(plan: {
  spec: { title: string; body: SpecBody };
  tasks: readonly TaskText[];
  work?: PlanWork | undefined;
  guidance?: GuidanceSnapshot | undefined;
}): InjectionFinding[] {
  const findings: InjectionFinding[] = [];
  const scan = (source: string, ...texts: readonly (string | null | undefined)[]) => {
    for (const text of texts) if (text) findings.push(...detectInjection(text, source).findings);
  };

  const { title, body } = plan.spec;
  scan("spec:title", title);
  scan("spec:problem", body.problem);
  scan("spec:goals", ...body.goals);
  scan("spec:nonGoals", ...body.nonGoals);
  scan("spec:constraints", ...body.constraints);
  scan("spec:risks", ...body.risks);
  scan("spec:assumptions", ...body.assumptions.map((a) => a.text));
  for (const q of body.openQuestions)
    scan(`question:${q.id}`, q.text, q.recommendation, q.rationale);
  for (const a of body.acceptanceCriteria) scan(`ac:${a.id}`, a.text);

  for (const t of plan.tasks) scan(`task:${t.id}`, t.objective, ...t.inputs, ...t.outputs);

  const { research, prReview: pr, proposal, documents = [], images = [] } = plan.work ?? {};
  scan("research:question", research?.question);
  scan("research:context", research?.context?.document);
  if (pr) {
    scan("pr:title", pr.title);
    scan("pr:body", pr.body);
    scan("pr:refs", pr.author, pr.baseRef, pr.headRef);
    scan("pr:files", ...pr.files);
  }
  if (proposal) {
    scan("proposal:text", proposal.text);
    scan("proposal:context", proposal.context?.document);
    scan("proposal:projects", ...proposal.references.map((r) => r.name));
  }
  for (const d of documents) scan("document", d.title, d.document);
  for (const i of images) scan("image", i.name);

  const g = plan.guidance;
  if (g) {
    scan("guidance:project-notes", g.projectNotes);
    scan("guidance:request-notes", g.requestNotes);
    for (const s of g.skills) scan("skill", s.name, s.content);
    for (const s of g.omitted) scan("skill", s.name);
  }
  return findings;
}

const PLACES: Record<string, string> = {
  "spec:title": "the spec title",
  "spec:problem": "the spec problem",
  "spec:goals": "a spec goal",
  "spec:nonGoals": "a spec non-goal",
  "spec:constraints": "a spec constraint",
  "spec:risks": "a spec risk",
  "spec:assumptions": "a spec assumption",
  "research:question": "the research question",
  "research:context": "the research context",
  "pr:title": "the pull request title",
  "pr:body": "the pull request description",
  "pr:refs": "the pull request's author or branch names",
  "pr:files": "a pull request file name",
  "proposal:text": "the proposal",
  "proposal:context": "the proposal context",
  "proposal:projects": "a referenced project name",
  document: "a context document",
  image: "a context image name",
  "guidance:project-notes": "the project notes",
  "guidance:request-notes": "the request notes",
  skill: "a skill",
};

/** What a person is told about a finding: where the text is, never the text itself. */
export function needsPersonReason(source: string): string {
  const [kind, id] = source.split(/:(.*)/s) as [string, string | undefined];
  const where =
    PLACES[source] ??
    (kind === "task"
      ? `task ${id}`
      : kind === "ac"
        ? `acceptance criterion ${id}`
        : kind === "question"
          ? `question ${id}`
          : "the plan's text");
  return `text in ${where} reads like instructions to an agent`;
}

/** Why a plan whose spec's lineage was flagged needs a person. */
export const SPEC_FLAG_REASON =
  "text in the spec's request or sources reads like instructions to an agent";
