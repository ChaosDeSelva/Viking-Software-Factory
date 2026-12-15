import { PlanTaskSchema, WorkerPolicySchema, type Plan } from "@sindri/planner";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApprovalAuthority } from "../approval.js";
import { ApiError, notFound, parseBody } from "../errors.js";
import { profileHarness } from "../execution-profile.js";
import type { Factory } from "../factory.js";
import { recordOutsideRevision } from "../revision-origin.js";
import type { Services } from "../services.js";

const Propose = z.strictObject({ specId: z.string().min(1).max(200) });
/**
 * The approver is the authenticated approval principal (audit M9). A plan built from lessons with
 * flagged instructions needs `acknowledgeUntrusted: true`, as a flagged spec does.
 */
const Approve = z.strictObject({ acknowledgeUntrusted: z.boolean().optional() });
const Revise = z
  .strictObject({
    tasks: z.array(PlanTaskSchema).min(1).max(200).optional(),
    workerPolicy: WorkerPolicySchema.optional(),
  })
  .refine((patch) => patch.tasks !== undefined || patch.workerPolicy !== undefined, {
    message: "Choose a worker policy or provide revised tasks",
  });
const ListQuery = z.object({
  projectId: z.string().min(1).optional(),
  specId: z.string().min(1).optional(),
});

type IdParams = { Params: { id: string } };

const versionOf = (p: Plan) => ({
  id: p.id,
  version: p.version,
  status: p.status,
  specId: p.specId,
  specVersion: p.specVersion,
  approvedBy: p.approvedBy,
  approvedAt: p.approvedAt,
  createdAt: p.createdAt,
});

export function planRoutes(
  app: FastifyInstance,
  s: Services,
  f: Factory,
  approvals: ApprovalAuthority,
) {
  const requirePlan = (id: string): Plan => {
    const plan = f.planner.get(id);
    if (!plan) throw notFound("plan");
    return plan;
  };
  const versions = (p: Plan) => f.planner.listLineage(p.lineageId).map(versionOf);
  // A project whose execution profile has checks is planned against its generated harness.
  const harnessesFor = (projectId: string) => {
    const project = s.knowledge.projects.get(projectId);
    return f.harnesses(project?.repoPath, project ? profileHarness(project) : null);
  };

  app.post("/v1/plans/propose", async (req, reply) => {
    const body = parseBody(Propose, req.body);
    const spec = s.specs.get(body.specId);
    if (!spec) throw notFound("specification");
    const { service, source } = harnessesFor(spec.projectId);
    // Preflight: the planner reports an unreachable harness service as "no resolvable harness"
    // (422); asking it for its harnesses first surfaces `not_wired` as 503 brokkr_unavailable.
    await service.listHarnesses();
    const project = s.knowledge.projects.get(spec.projectId);
    const rework = s.rework.forLineage(spec.lineageId);
    // Exporting a snapshot is only worth it for a provider that will read it.
    const provider = f.provider();
    const workspace =
      project && provider.readsWorkspace
        ? await s.planningWorkspace(
            project,
            rework?.baseCommits[0]
              ? { commit: rework.baseCommits[0], alsoStartsFrom: rework.baseCommits.slice(1) }
              : {},
          )
        : undefined;
    // A proposal's other projects are read by research tasks of their own, each in a read-only
    // snapshot of the project's default branch (else its checkout, as for planning above).
    const intake = spec.intakeId ? s.intake().get(spec.intakeId) : undefined;
    const references = [];
    for (const id of intake?.proposal?.referenceProjectIds ?? []) {
      const other = s.knowledge.projects.get(id);
      if (!other) continue;
      const readable = await s.planningWorkspace(other, {});
      const commit = /\/([0-9a-f]{40})$/.exec(readable.path)?.[1] ?? null;
      references.push({
        projectId: id,
        path: readable.path,
        commit,
        // Not the planner's label: that one calls the snapshot "the working directory", which for
        // a research task is the request's own project.
        label: commit
          ? `A read-only snapshot of its default branch at commit ${commit.slice(0, 12)}, as last fetched; it has no git history.`
          : "Its local checkout, read-only: it could not be snapshotted.",
      });
    }
    const plan = await f.planner.propose(
      { id: spec.id },
      {
        provider,
        harnesses: service,
        ...(workspace ? { workspace: workspace.path, workspaceLabel: workspace.label } : {}),
        ...(references.length ? { references } : {}),
      },
    );
    return reply.code(201).send({ plan, versions: versions(plan), harnessSource: source });
  });

  app.get<{ Querystring: { projectId?: string; specId?: string } }>("/v1/plans", (req) => {
    const q = parseBody(ListQuery, req.query);
    if (q.specId) {
      if (!s.specs.get(q.specId)) throw notFound("specification");
      return { plans: f.planner.listForSpec(q.specId) };
    }
    if (q.projectId) {
      if (!s.knowledge.projects.get(q.projectId)) throw notFound("project");
      return {
        plans: s.specs.listByProject(q.projectId).flatMap((sp) => f.planner.listForSpec(sp.id)),
      };
    }
    throw new ApiError(422, "validation_failed", "projectId or specId is required");
  });

  app.get<IdParams>("/v1/plans/:id", (req) => {
    const plan = requirePlan(req.params.id);
    return { plan, versions: versions(plan) };
  });

  app.get<IdParams>("/v1/plans/:id/versions", (req) => ({
    versions: versions(requirePlan(req.params.id)),
  }));

  app.get<IdParams>("/v1/plans/:id/dry-run", (req) => {
    const plan = requirePlan(req.params.id);
    return { dryRun: f.planner.dryRun(plan) };
  });

  app.post<IdParams>("/v1/plans/:id/submit", (req) => {
    requirePlan(req.params.id);
    return { plan: f.planner.submitForReview(req.params.id) };
  });

  app.post<IdParams>("/v1/plans/:id/approve", (req) => {
    const known = f.planner.get(req.params.id);
    const approver = approvals.require(
      req,
      known && { action: "plan.approve", projectId: known.projectId, subjectId: known.id },
    );
    const plan = requirePlan(req.params.id);
    const body = parseBody(Approve, req.body);
    // Acknowledging means a person read the flagged text, so a delegate cannot.
    if (approvals.isDelegated(approver) && f.planner.lineageFlagged(plan.lineageId))
      throw new ApiError(
        409,
        "untrusted_unacknowledged",
        "this plan was built from text with flagged instructions, so only a person can approve it: review it in the Plans screen (or `sindri approve plan`)",
      );
    if (approvals.isDelegated(approver) && plan.needsPerson)
      throw new ApiError(
        409,
        "untrusted_unacknowledged",
        `only a person can approve it: ${plan.needsPerson.reasons.join("; ")}. Review it in the Plans screen (or \`sindri approve plan\`)`,
      );
    return {
      plan: f.planner.approve(req.params.id, approver, {
        ...(body.acknowledgeUntrusted ? { acknowledgeUntrusted: true } : {}),
      }),
    };
  });

  app.post<IdParams>("/v1/plans/:id/revise", async (req, reply) => {
    const plan = requirePlan(req.params.id);
    const body = parseBody(Revise, req.body);
    const { service } = harnessesFor(plan.projectId);
    const revised = await f.planner.revise(
      plan.id,
      { tasks: body.tasks ?? plan.tasks, workerPolicy: body.workerPolicy },
      {
        harnesses: service,
        onStored: (stored) =>
          recordOutsideRevision(s.db, {
            kind: "plan",
            projectId: stored.projectId,
            lineageId: stored.lineageId,
            versionId: stored.id,
            at: stored.createdAt,
          }),
      },
    );
    return reply.code(201).send({ plan: revised, versions: versions(revised) });
  });
}
