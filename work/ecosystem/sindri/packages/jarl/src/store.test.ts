import { openKnowledge } from "@sindri/knowledge";
import { describe, expect, it } from "vitest";
import { OTHER, PROJECT, testDb } from "./fakes.js";
import { ensureJarlSchema, JARL_PROJECT_TABLES, purgeJarlProject } from "./schema.js";
import { JarlStore } from "./store.js";

function filled() {
  const db = testDb();
  const store = new JarlStore(db, () => new Date("2026-03-01T00:00:00Z"));
  for (const projectId of [PROJECT, OTHER]) {
    const seq = store.addUserMessage({ text: "hi", source: null, projectId, input: {} });
    const job = store.createJob({ projectId, title: "t", request: "hi", sourceSeq: seq });
    store.completeMessage(seq, "Started", job.id);
    store.grant(projectId, "alice", 1000);
  }
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { db, store, count };
}

describe("JarlStore", () => {
  it("keeps events append-only", () => {
    const { db } = filled();
    expect(() => db.prepare("UPDATE jarl_events SET text = 'x'").run()).toThrow(/append-only/);
  });

  it("cascades with the project", () => {
    const { db, count } = filled();
    db.pragma("foreign_keys = ON");
    db.prepare("DELETE FROM projects WHERE id = ?").run(PROJECT);
    expect(count("jarl_jobs")).toBe(1);
    expect(count("jarl_messages")).toBe(2);
    expect(count("jarl_events")).toBe(1);
    expect(count("jarl_grants")).toBe(1);
  });

  it("purges a project without relying on foreign keys, and never reuses numbers", () => {
    const { db, store, count } = filled();
    db.pragma("foreign_keys = OFF");
    const before = store.lastSeq();
    purgeJarlProject(db, OTHER);
    for (const t of JARL_PROJECT_TABLES)
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ?`).get(OTHER)).toEqual({
        n: 0,
      });
    expect(count("jarl_jobs")).toBe(1);
    expect(store.lastSeq()).toBe(before);
    const seq = store.addUserMessage({ text: "x", source: null, projectId: PROJECT, input: {} });
    expect(seq).toBe(before + 1);
    expect(
      store.createJob({ projectId: PROJECT, title: "t", request: "x", sourceSeq: seq }).id,
    ).toBe("J-3");
  });

  it("registers the purge hook", () => {
    const { db, count } = filled();
    ensureJarlSchema(db);
    openKnowledge(db).projects.purge(PROJECT);
    expect(count("jarl_jobs")).toBe(1);
  });

  it("starts one job per message and replies once", () => {
    const { store } = filled();
    expect(() =>
      store.createJob({ projectId: PROJECT, title: "t", request: "x", sourceSeq: 1 }),
    ).toThrow(/UNIQUE/);
    const last = store.lastSeq();
    store.completeMessage(1, "again", null);
    expect(store.lastSeq()).toBe(last);
  });

  it("does not change a finished job", () => {
    const { store } = filled();
    expect(store.finish("J-1", "stopped", "Stopped.", "user")).toBe(true);
    expect(store.finish("J-1", "delivered", "Delivered.", "jarl")).toBe(false);
    expect(store.update("J-1", { phase: "run", summary: "x" })).toBe(false);
    expect(store.job("J-1")).toMatchObject({ status: "stopped", phase: "done" });
  });
});
