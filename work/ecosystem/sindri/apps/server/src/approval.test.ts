import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { ApprovalAuthority, type ApprovalScope } from "./approval.js";
import { ApiError } from "./errors.js";

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof ApiError ? e.code : String(e);
  }
  return "ok";
};

describe("ApprovalAuthority (review m3, m4)", () => {
  it("locks minting for a growing window after wrong codes instead of until restart", () => {
    let t = 0;
    const a = new ApprovalAuthority({ pairingCode: "ABCDE-FGH23", now: () => new Date(t) });
    for (let i = 0; i < 5; i++)
      expect(codeOf(() => a.mint("WRONG", "web"))).toBe("approval_pairing_failed");
    expect(codeOf(() => a.mint("ABCDE-FGH23", "web"))).toBe("approval_locked");
    t += 60_000;
    expect(codeOf(() => a.mint("ABCDE-FGH23", "web"))).toBe("ok");
    for (let i = 0; i < 5; i++) codeOf(() => a.mint("WRONG", "web"));
    t += 60_000;
    expect(codeOf(() => a.mint("ABCDE-FGH23", "web"))).toBe("approval_locked");
    t += 60_000;
    expect(codeOf(() => a.mint("ABCDE-FGH23", "web"))).toBe("ok");
  });

  it("prunes expired sessions when minting", () => {
    let t = 0;
    const a = new ApprovalAuthority({
      pairingCode: "ABCDE-FGH23",
      ttlMs: 1000,
      now: () => new Date(t),
    });
    a.mint("ABCDE-FGH23", "web");
    a.mint("ABCDE-FGH23", "cli");
    expect(a.activeSessions()).toBe(2);
    t += 2000;
    a.mint("ABCDE-FGH23", "web");
    expect(a.activeSessions()).toBe(1);
  });
});

describe("delegated approvals", () => {
  const SCOPE: ApprovalScope = { action: "spec.approve", projectId: "prj_1", subjectId: "spc_1" };
  const setup = () => {
    const clock = { t: 0 };
    const a = new ApprovalAuthority({ pairingCode: "ABCDE-FGH23", now: () => new Date(clock.t) });
    return { a, clock };
  };
  const carrying = (secret: string) =>
    ({ headers: { "x-sindri-approval": secret } }) as unknown as FastifyRequest;

  it("is good once, for its exact scope, as the grant", () => {
    const { a } = setup();
    const d = a.delegate({ ...SCOPE, grantId: "g1" });
    expect(d).toMatchObject({ principal: "jarl#g1", expiresAt: new Date(60_000).toISOString() });
    const req = carrying(d.approvalSecret);
    // Refusals do not spend it: nothing was approved with it.
    expect(codeOf(() => a.require(req))).toBe("approval_required");
    for (const wrong of [
      { ...SCOPE, action: "plan.approve" as const },
      { ...SCOPE, projectId: "prj_2" },
      { ...SCOPE, subjectId: "spc_2" },
    ])
      expect(codeOf(() => a.require(req, wrong))).toBe("approval_required");
    expect(a.require(req, SCOPE)).toBe("jarl#g1");
    expect(codeOf(() => a.require(req, SCOPE))).toBe("approval_required");
  });

  it("expires after 60 seconds", () => {
    const { a, clock } = setup();
    const inTime = a.delegate({ ...SCOPE, grantId: "g1" });
    const late = a.delegate({ ...SCOPE, grantId: "g1" });
    clock.t = 59_999;
    expect(a.require(carrying(inTime.approvalSecret), SCOPE)).toBe("jarl#g1");
    clock.t = 60_000;
    expect(codeOf(() => a.require(carrying(late.approvalSecret), SCOPE))).toBe("approval_required");
  });

  it("revokes every outstanding secret of one grant only", () => {
    const { a } = setup();
    const mine = [1, 2].map(() => a.delegate({ ...SCOPE, grantId: "g1" }));
    const other = a.delegate({ ...SCOPE, grantId: "g2" });
    a.revokeDelegations("g1");
    for (const d of mine)
      expect(codeOf(() => a.require(carrying(d.approvalSecret), SCOPE))).toBe("approval_required");
    expect(a.require(carrying(other.approvalSecret), SCOPE)).toBe("jarl#g2");
  });

  it("is not a human session, and unused secrets are dropped once expired", () => {
    const { a, clock } = setup();
    a.delegate({ ...SCOPE, grantId: "g1" });
    a.delegate({ ...SCOPE, grantId: "g1" });
    expect([a.activeSessions(), a.activeDelegations()]).toEqual([0, 2]);
    clock.t = 60_000;
    a.delegate({ ...SCOPE, grantId: "g1" });
    expect(a.activeDelegations()).toBe(1);
    clock.t = 120_000;
    expect(codeOf(() => a.require(carrying("x")))).toBe("approval_required");
    expect(a.activeDelegations()).toBe(0);
  });

  it("leaves human approvals reusable, with or without a scope", () => {
    const { a } = setup();
    const s = a.mint("ABCDE-FGH23", "web");
    const req = carrying(s.approvalSecret);
    a.revokeDelegations("g1");
    expect([a.require(req), a.require(req, SCOPE), a.require(req, SCOPE)]).toEqual(
      Array(3).fill(s.principal),
    );
    expect(a.isDelegated(s.principal)).toBe(false);
    expect(a.isDelegated("jarl#g1")).toBe(true);
  });

  it("is never minted for an unnamed grant, project or subject", () => {
    const { a } = setup();
    for (const blank of [{ grantId: "" }, { projectId: "" }, { subjectId: "" }])
      expect(() => a.delegate({ ...SCOPE, grantId: "g1", ...blank })).toThrow(/needs a grant/);
  });
});
