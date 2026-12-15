import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client.js";
import { NoticeRegion } from "../components/Layout.js";
import { entry } from "../test/fixtures.js";
import { mockApi, renderWithStore } from "../test/utils.js";
import { KnowledgeScreen } from "./KnowledgeScreen.js";

const ui = (
  <>
    <NoticeRegion />
    <KnowledgeScreen />
  </>
);

describe("KnowledgeScreen", () => {
  it("lists valid entries with sources and filters", async () => {
    const api = mockApi({ listKnowledge: [entry()] });
    renderWithStore(ui, api);
    expect(await screen.findByText("CSV uses papaparse", { selector: "p" })).toBeTruthy();
    expect(screen.getByText("README.md#L1-L3")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Search knowledge"), "csv");
    await userEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(api.listKnowledge).toHaveBeenLastCalledWith("p1", "csv");
  });

  it("shows the empty state", async () => {
    renderWithStore(ui, mockApi({ listKnowledge: [] }));
    expect(await screen.findByText(/No knowledge entries yet/)).toBeTruthy();
  });

  it("adds an entry citing an indexed passage", async () => {
    const api = mockApi({
      listKnowledge: [],
      search: [
        {
          chunkId: 7,
          documentId: "d1",
          path: "README.md",
          kind: "readme",
          text: "x",
          startLine: 1,
          endLine: 3,
          score: 0,
        },
      ],
      addKnowledge: entry(),
    });
    renderWithStore(ui, api);
    await userEvent.type(screen.getByLabelText("Claim"), "CSV uses papaparse");
    // Soft-disabled with the reason in its name until a source is added.
    const add = () => screen.getByRole("button", { name: /^Add entry/ });
    expect(add().getAttribute("aria-disabled")).toBe("true");
    expect(add().textContent).toMatch(/Add at least one source/);
    await userEvent.type(screen.getByLabelText("Cite from the project index"), "papaparse");
    await userEvent.click(screen.getByRole("button", { name: "Find" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Cite README.md lines 1 to 3" }),
    );
    await userEvent.click(add());
    expect(api.addKnowledge).toHaveBeenCalledWith("p1", {
      claim: "CSV uses papaparse",
      sourceRefs: [{ documentId: "d1", startLine: 1, endLine: 3 }],
      confidence: 0.8,
    });
  });

  it("retracts with a reason, supersedes and shows history", async () => {
    const e = entry();
    const api = mockApi({
      listKnowledge: [e],
      retractKnowledge: { ...e, validity: "retracted" },
      supersedeKnowledge: entry({ id: "k2", claim: "CSV uses papaparse 5" }),
      knowledgeHistory: [
        { ...e, validity: "superseded" },
        entry({ id: "k2", claim: "CSV uses papaparse 5" }),
      ],
    });
    renderWithStore(ui, api);
    await userEvent.click(
      await screen.findByRole("button", { name: "Retract CSV uses papaparse" }),
    );
    await userEvent.type(screen.getByLabelText("Reason for retraction"), "outdated");
    await userEvent.click(screen.getByRole("button", { name: "Confirm retraction" }));
    expect(api.retractKnowledge).toHaveBeenCalledWith("k1", "outdated");

    await userEvent.click(
      await screen.findByRole("button", { name: "Supersede CSV uses papaparse" }),
    );
    const field = screen.getByLabelText(/Corrected claim/);
    await userEvent.clear(field);
    await userEvent.type(field, "CSV uses papaparse 5");
    await userEvent.click(screen.getByRole("button", { name: "Save new version" }));
    expect(api.supersedeKnowledge).toHaveBeenCalledWith("k1", {
      claim: "CSV uses papaparse 5",
      sourceRefs: e.sourceRefs,
      confidence: 0.9,
    });

    await userEvent.click(
      await screen.findByRole("button", { name: "History CSV uses papaparse" }),
    );
    const hist = await screen.findByRole("list", { name: "History" });
    expect(within(hist).getByText("Superseded")).toBeTruthy();
  });

  it.each([
    {
      open: "Retract",
      field: "Reason for retraction",
      confirm: "Confirm retraction",
      method: "retractKnowledge" as const,
      sent: "outdated",
    },
    {
      open: "Supersede",
      field: /Corrected claim/,
      confirm: "Save new version",
      method: "supersedeKnowledge" as const,
      sent: expect.objectContaining({ claim: "outdated" }),
    },
  ])(
    "asks for the pairing code when $open is refused, and keeps what was typed",
    async ({ open, field, confirm, method, sent }) => {
      let unlocked = false;
      const api = mockApi({
        listKnowledge: [entry()],
        listDeliveries: [],
        hasApprovalSession: () => unlocked,
        unlockApprovals: () => {
          unlocked = true;
          return Promise.resolve({ principal: "local:test/web#aps_1", expiresAt: "" });
        },
        [method]: () =>
          unlocked
            ? Promise.resolve(entry())
            : Promise.reject(new ApiError(403, "approval_required", "raw server text")),
      });
      renderWithStore(ui, api);
      await userEvent.click(
        await screen.findByRole("button", { name: `${open} CSV uses papaparse` }),
      );
      const reason = /accepted with the pairing code/;
      // Other entries need no approval, so nothing is asked before the server does.
      expect(screen.queryByText(reason)).toBeNull();
      await userEvent.clear(screen.getByLabelText(field));
      await userEvent.type(screen.getByLabelText(field), "outdated");
      await userEvent.click(screen.getByRole("button", { name: confirm }));

      const ask = await screen.findByRole("region", { name: "Approval needed" });
      expect(within(ask).getByText(reason)).toBeTruthy();
      expect(screen.queryByText("raw server text")).toBeNull();
      await userEvent.type(
        within(ask).getByLabelText("Approval pairing code", { selector: "input" }),
        "ABCDE-FGH23",
      );
      await userEvent.click(within(ask).getByRole("button", { name: /Unlock approvals/ }));
      expect(api.unlockApprovals).toHaveBeenCalledWith("ABCDE-FGH23");
      expect(await screen.findByText(/Approvals unlocked/)).toBeTruthy();
      expect(screen.queryByText(reason)).toBeNull();

      expect((screen.getByLabelText(field) as HTMLInputElement).value).toBe("outdated");
      await userEvent.click(screen.getByRole("button", { name: confirm }));
      expect(api[method]).toHaveBeenCalledTimes(2);
      expect(api[method]).toHaveBeenLastCalledWith("k1", sent);
      expect(await screen.findByText(/^Entry (retracted|superseded)$/)).toBeTruthy();
    },
  );

  it("says so when a delivery has no proposals (L1)", async () => {
    const api = mockApi({
      listKnowledge: [],
      listDeliveries: [{ id: "e1", planVersion: 1, createdAt: "2026-01-01T00:00:00Z" }],
      listProposals: [],
    });
    renderWithStore(ui, api);
    await screen.findByRole("option", { name: /Plan v1/ });
    expect(screen.queryByText("No proposals for this delivery.")).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("Delivery"), "e1");
    await userEvent.click(screen.getByRole("button", { name: "Load proposals" }));
    expect(api.listProposals).toHaveBeenCalledWith("e1");
    expect(await screen.findByText("No proposals for this delivery.")).toBeTruthy();
  });
});
