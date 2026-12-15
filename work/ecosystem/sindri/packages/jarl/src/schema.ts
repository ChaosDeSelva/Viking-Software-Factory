import {
  applyMigrations,
  KNOWLEDGE_MIGRATIONS,
  registerPurgeHook,
  type SqliteDatabase,
} from "@sindri/knowledge";
import { JARL_MIGRATIONS } from "./migrations.js";

/** Jarl tables holding project rows, children first. */
export const JARL_PROJECT_TABLES = [
  "jarl_events",
  "jarl_messages",
  "jarl_grants",
  "jarl_jobs",
] as const;

/**
 * Applies the knowledge schema (the `projects` table the Jarl tables reference), then the `jarl`
 * namespace, and registers its purge hook. Rows cascade from `projects`; the hook deletes them
 * explicitly as well, so a purge never depends on the foreign-key pragma.
 */
export function ensureJarlSchema(db: SqliteDatabase): void {
  applyMigrations(db, "knowledge", KNOWLEDGE_MIGRATIONS);
  applyMigrations(db, "jarl", JARL_MIGRATIONS);
  registerPurgeHook(db, "jarl", (projectId) => purgeJarlProject(db, projectId));
}

/**
 * Deletes every Jarl row of a project (jobs, their messages and events, grants), and the messages
 * that match no project: nobody can tell whether one of those is about this project.
 */
export function purgeJarlProject(db: SqliteDatabase, projectId: string): void {
  db.prepare(
    `DELETE FROM jarl_messages
     WHERE job_id IN (SELECT id FROM jarl_jobs WHERE project_id = ?)`,
  ).run(projectId);
  db.prepare("DELETE FROM jarl_messages WHERE project_id IS NULL").run();
  for (const table of JARL_PROJECT_TABLES)
    db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
}
