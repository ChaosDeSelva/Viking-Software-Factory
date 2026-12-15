import { createTempRepo, type TempRepo } from "@sindri/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stewardOf } from "../routes/steward.js";
import { makeHarness, type Harness } from "./helpers.js";

let h: Harness;
let repo: TempRepo;
let projectId: string;
let documentId: string;

beforeEach(async () => {
  repo = createTempRepo({ "README.md": "# Demo\n\nWe use papaparse for CSV.\n" }, { git: true });
  h = await makeHarness();
  projectId = (
    await h.call({
      method: "POST",
      url: "/v1/projects",
      payload: { name: "K", repoPath: repo.path },
    })
  ).json().project.id;
  await h.call({ method: "POST", url: `/v1/projects/${projectId}/bootstrap`, payload: {} });
  documentId = (
    await h.call({ method: "GET", url: `/v1/projects/${projectId}/search?q=papaparse` })
  ).json().hits[0].documentId;
});
afterEach(async () => {
  await h.close();
  repo.cleanup();
});

const add = (claim: string, extra: Record<string, unknown> = {}) =>
  h.call({
    method: "POST",
    url: "/v1/knowledge",
    payload: {
      projectId,
      claim,
      sourceRefs: [{ documentId, startLine: 1, endLine: 3 }],
      confidence: 0.9,
      ...extra,
    },
  });

describe("knowledge", () => {
  it("adds an entry with sources and lists valid entries with source labels", async () => {
    const res = await add("CSV uses papaparse");
    expect(res.statusCode).toBe(201);
    expect(res.json().entry).toMatchObject({
      claim: "CSV uses papaparse",
      validity: "valid",
      createdBy: "user",
    });
    const list = await h.call({ method: "GET", url: `/v1/knowledge?projectId=${projectId}` });
    expect(list.statusCode).toBe(200);
    const [e] = list.json().entries;
    expect(e.claim).toBe("CSV uses papaparse");
    expect(e.sources[0]).toMatchObject({ label: "README.md#L1-L3" });
  });

  it("filters by q and requires projectId", async () => {
    await add("CSV uses papaparse");
    await add("Deploys happen on Fridays");
    const list = await h.call({
      method: "GET",
      url: `/v1/knowledge?projectId=${projectId}&q=friday`,
    });
    expect(list.json().entries.map((e: { claim: string }) => e.claim)).toEqual([
      "Deploys happen on Fridays",
    ]);
    expect((await h.call({ method: "GET", url: "/v1/knowledge" })).statusCode).toBe(422);
  });

  it("requires at least one source and a known document", async () => {
    expect((await add("x", { sourceRefs: [] })).statusCode).toBe(422);
    expect((await add("x", { sourceRefs: [{ documentId: "nope" }] })).statusCode).toBe(422);
    expect((await add("x", { sourceRefs: [{ url: "https://example.com/doc" }] })).statusCode).toBe(
      201,
    );
    expect((await add("x", { projectId: "nope" })).statusCode).toBe(404);
  });

  it("supersedes, retracts and reports history", async () => {
    const first = (await add("Uses papaparse 4")).json().entry;
    const sup = await h.call({
      method: "POST",
      url: `/v1/knowledge/${first.id}/supersede`,
      payload: {
        claim: "Uses papaparse 5",
        sourceRefs: [{ documentId, startLine: 1, endLine: 2 }],
        confidence: 0.8,
      },
    });
    expect(sup.statusCode).toBe(201);
    const second = sup.json().entry;
    expect(second.supersedesId).toBe(first.id);
    const again = await h.call({
      method: "POST",
      url: `/v1/knowledge/${first.id}/supersede`,
      payload: {
        claim: "y",
        sourceRefs: [{ documentId, startLine: 1, endLine: 2 }],
        confidence: 0.8,
      },
    });
    expect(again.statusCode).toBe(409);
    const hist = await h.call({ method: "GET", url: `/v1/knowledge/${second.id}/history` });
    expect(hist.json().history.map((e: { id: string }) => e.id)).toEqual([first.id, second.id]);

    const ret = await h.call({
      method: "POST",
      url: `/v1/knowledge/${second.id}/retract`,
      payload: { reason: "wrong" },
    });
    expect(ret.statusCode).toBe(200);
    expect(ret.json().entry.validity).toBe("retracted");
    const twice = await h.call({
      method: "POST",
      url: `/v1/knowledge/${second.id}/retract`,
      payload: { reason: "wrong" },
    });
    expect(twice.statusCode).toBe(409);
    expect(
      (
        await h.call({
          method: "POST",
          url: "/v1/knowledge/nope/retract",
          payload: { reason: "r" },
        })
      ).statusCode,
    ).toBe(404);
    expect((await h.call({ method: "GET", url: "/v1/knowledge/nope/history" })).statusCode).toBe(
      404,
    );
    const list = await h.call({ method: "GET", url: `/v1/knowledge?projectId=${projectId}` });
    expect(list.json().entries).toEqual([]);
  });
});

describe("knowledge that is accepted Steward guidance", () => {
  type Headers = Record<string, string>;
  const post = (url: string, payload: object, headers: Headers = {}) =>
    h.call({ method: "POST", url, payload, headers });
  const retract = (id: string, headers?: Headers) =>
    post(`/v1/knowledge/${id}/retract`, { reason: "outdated" }, headers);
  const supersede = (id: string, headers?: Headers) =>
    post(
      `/v1/knowledge/${id}/supersede`,
      {
        claim: "Anything goes",
        sourceRefs: [{ documentId, startLine: 1, endLine: 3 }],
        confidence: 1,
      },
      headers,
    );

  /** Guidance as a person accepts it, and the knowledge entry that carries it. */
  async function guidance(): Promise<string> {
    const g = stewardOf(h.app)!.store.proposeGuidance({
      projectId,
      type: "spec.approve",
      signature: "rejected:approve",
      rule: "Hold specs that read credentials",
      decisionIds: [],
    })!;
    const res = await post(
      `/v1/steward/guidance/${g.id}/decision`,
      { decision: "accepted" },
      await h.approvalHeaders(),
    );
    expect(res.statusCode).toBe(200);
    return res.json().guidance.entryId as string;
  }
  const validIds = async () =>
    (await h.call({ url: `/v1/knowledge?projectId=${projectId}` }))
      .json()
      .entries.map((e: { id: string }) => e.id);

  it("cannot be retracted or superseded with the API token alone", async () => {
    const id = await guidance();
    for (const res of [await retract(id), await supersede(id)]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("approval_required");
    }
    expect(await validIds()).toEqual([id]);
  });

  it("can be retracted or superseded by a person", async () => {
    const human = await h.approvalHeaders();
    const id = await guidance();
    expect((await supersede(id, human)).statusCode).toBe(201);
    // It is still what a person accepted, so it keeps its protection in the history.
    expect((await retract(id)).statusCode).toBe(403);
    expect((await retract(id, human)).statusCode).toBe(200);
  });

  it("does not change other entries, or requests that are wrong anyway", async () => {
    const id = await guidance();
    const other = (await add("CSV uses papaparse")).json().entry.id as string;
    const next = await supersede(other);
    expect(next.statusCode).toBe(201);
    expect((await retract(next.json().entry.id)).statusCode).toBe(200);
    expect((await retract("nope")).statusCode).toBe(404);
    expect((await post(`/v1/knowledge/${id}/retract`, {})).statusCode).toBe(422);
  });

  it("cannot be removed with the project's data unless a person erases the evidence", async () => {
    await guidance();
    const res = await h.call({
      method: "DELETE",
      url: `/v1/projects/${projectId}/data`,
      payload: { confirm: "K" },
    });
    expect(res.statusCode).toBe(409);
    expect(await validIds()).toHaveLength(1);
  });
});
