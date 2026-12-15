import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./client.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const SECRET = "S".repeat(43);

function client(expiresAt = new Date(Date.now() + 3600000).toISOString()) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    return url.endsWith("/v1/approval-session")
      ? json(201, { approvalSecret: SECRET, principal: "local:me/web#aps_1", expiresAt })
      : url.includes("/plans/")
        ? json(200, { plan: { id: "pl1" } })
        : url.endsWith("/pr")
          ? json(200, { pr: {} })
          : json(200, { spec: { id: "s1" }, specs: [] });
  });
  const api = createApiClient({ baseUrl: "", getToken: () => "tok", fetch });
  const sent = () =>
    (fetch.mock.calls as unknown as [string, RequestInit][]).map(([url, init]) => ({
      url,
      approval: new Headers(init.headers).get("x-sindri-approval"),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    }));
  return { api, sent };
}

describe("approval session in the web client (audit M9)", () => {
  it("relocks the controls at the server's deadline and omits the expired approval", async () => {
    const expiry = Date.now() + 3600000;
    const { api, sent } = client(new Date(expiry).toISOString());
    await api.unlockApprovals("CODE");
    expect(api.hasApprovalSession()).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(expiry);
    try {
      expect(api.hasApprovalSession()).toBe(false);
      await api.approvePlan("p1");
      expect(sent().at(-1)?.approval).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it("unlocks with the pairing code and keeps the secret in memory only", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { api, sent } = client();
    expect(api.hasApprovalSession()).toBe(false);
    await expect(api.unlockApprovals(" ABCDE-FGH23 ")).resolves.toMatchObject({
      principal: "local:me/web#aps_1",
    });
    expect(api.hasApprovalSession()).toBe(true);
    expect(sent()[0]).toMatchObject({
      url: "/v1/approval-session",
      body: { pairingCode: "ABCDE-FGH23", channel: "web" },
    });
    for (const call of setItem.mock.calls) expect(String(call[1])).not.toContain(SECRET);
    setItem.mockRestore();
  });

  it("sends the secret only on approval routes, with no free-text approver", async () => {
    const { api, sent } = client();
    await api.unlockApprovals("ABCDE-FGH23");
    await api.listSpecs("p1");
    await api.approveSpec("s1");
    await api.approveSpec("s1", { acknowledgeUntrusted: true });
    await api.approvePlan("pl1");
    await api.requestPr("e1");
    await api.decideApproval("e1", "apr_1", "approved");
    await api.deleteProjectData("p1", "Demo", { eraseEvidence: true });
    await api.proposeKnowledge("e1");
    await api.decideProposal("e1", "kp1", "accepted");
    const [, list, spec, ack, plan, pr, decide, erase, propose, proposalDecision] = sent();
    expect(list!.approval).toBeNull();
    // Agent-action decisions and evidence erasure too (review I1).
    for (const c of [spec, ack, plan, pr, decide, erase, propose, proposalDecision])
      expect(c!.approval, c!.url).toBe(SECRET);
    expect(spec!.body).toEqual({});
    expect(ack!.body).toEqual({ acknowledgeUntrusted: true });
    expect(plan!.body).toEqual({});
  });

  it("sends the secret when saving an execution profile, not when reading it", async () => {
    const { api, sent } = client();
    await api.unlockApprovals("ABCDE-FGH23");
    const profile = { checks: [{ id: "lint", command: ["make", "lint"] }] };
    await api.getProfile("p 1");
    await api.putProfile("p 1", profile);
    const [, read, write] = sent();
    expect(read).toMatchObject({ url: "/v1/projects/p%201/profile", approval: null });
    expect(write).toEqual({ url: "/v1/projects/p%201/profile", approval: SECRET, body: profile });
  });

  it("sends the secret to retract or supersede knowledge only once unlocked", async () => {
    const { api, sent } = client();
    const entry = { claim: "c", sourceRefs: [], confidence: 1 };
    await api.retractKnowledge("k1", "wrong");
    await api.supersedeKnowledge("k1", entry);
    await api.unlockApprovals("ABCDE-FGH23");
    await api.retractKnowledge("k1", "wrong");
    await api.supersedeKnowledge("k1", entry);
    await api.knowledgeHistory("k1");
    expect(sent().map((c) => c.approval)).toEqual([null, null, null, SECRET, SECRET, null]);
  });

  it("forgets the secret when the server no longer accepts it", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/v1/approval-session")
        ? json(201, { approvalSecret: SECRET, principal: "p", expiresAt: "x" })
        : json(403, { error: { code: "approval_required", message: "expired" } }),
    );
    const api = createApiClient({ baseUrl: "", getToken: () => "tok", fetch });
    await api.unlockApprovals("ABCDE-FGH23");
    await expect(api.approveSpec("s1")).rejects.toMatchObject({ code: "approval_required" });
    expect(api.hasApprovalSession()).toBe(false);
  });

  it("keeps a renewed pairing when the previous session's refusal arrives late", async () => {
    let refuse!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      refuse = resolve;
    });
    let version = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/v1/approval-session")
        ? json(201, { approvalSecret: String(++version), principal: "p", expiresAt: "x" })
        : pending,
    );
    const api = createApiClient({ baseUrl: "", getToken: () => "tok", fetch });
    await api.unlockApprovals("ABCDE-FGH23");
    const sent = api.approveSpec("s1");
    await api.unlockApprovals("ABCDE-FGH23");
    refuse(json(403, { error: { code: "approval_required", message: "expired" } }));
    await expect(sent).rejects.toMatchObject({ code: "approval_required" });
    expect(api.hasApprovalSession()).toBe(true);
  });

  it("forgets the secret on request, as sign-out does (audit L8)", async () => {
    const { api, sent } = client();
    await api.unlockApprovals("ABCDE-FGH23");
    api.forgetApproval();
    expect(api.hasApprovalSession()).toBe(false);
    await api.approveSpec("s1");
    expect(sent()[1]!.approval).toBeNull();
  });

  it("does not send the secret when only reading a delivery's knowledge proposals", async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/v1/approval-session")
        ? json(201, { approvalSecret: SECRET, principal: "p", expiresAt: "x" })
        : json(200, { proposals: [{ id: "kp1" }] }),
    );
    const api = createApiClient({ baseUrl: "", getToken: () => "tok", fetch });
    await api.unlockApprovals("ABCDE-FGH23");
    await expect(api.listProposals("e 1")).resolves.toEqual([{ id: "kp1" }]);
    await expect(api.proposeKnowledge("e 1")).resolves.toEqual([{ id: "kp1" }]);
    const [, read, write] = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(read![0]).toBe("/v1/deliveries/e%201/proposals");
    expect(read![1].method).toBe("GET");
    // The server gates only the POST; a read must not carry the approval factor.
    expect(new Headers(read![1].headers).get("x-sindri-approval")).toBeNull();
    expect(write![1].method).toBe("POST");
    expect(new Headers(write![1].headers).get("x-sindri-approval")).toBe(SECRET);
  });
});
