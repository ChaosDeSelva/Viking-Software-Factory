import type { SqliteDatabase } from "@sindri/knowledge";

export type RevisedKind = "spec" | "plan";

export interface OutsideRevision {
  kind: RevisedKind;
  projectId: string;
  lineageId: string;
  /** The id of the version the revision made. */
  versionId: string;
  /** ISO timestamp. */
  at: string;
}

/**
 * Records that a version was written through a public revise route. Anyone with the bearer token
 * can call those, so nobody may approve such work on a person's behalf. Call it in the
 * transaction that stores the version. Revisions Sindri makes itself are not recorded.
 */
export function recordOutsideRevision(db: SqliteDatabase, r: OutsideRevision): void {
  db.prepare(
    `INSERT INTO outside_revisions (kind, version_id, project_id, lineage_id, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(r.kind, r.versionId, r.projectId, r.lineageId, r.at);
}

/** Whether any version of the lineage was written through a public revise route. */
export function revisedOutside(db: SqliteDatabase, kind: RevisedKind, lineageId: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM outside_revisions WHERE kind = ? AND lineage_id = ? LIMIT 1")
      .get(kind, lineageId) !== undefined
  );
}
