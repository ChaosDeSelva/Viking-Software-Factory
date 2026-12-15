import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { ProjectRef } from "./ports.js";

const real = (path: string): string | null => {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
};

/** The project whose repository contains the directory; the innermost one when they nest. */
export function projectAt(path: string, projects: ProjectRef[]): ProjectRef | null {
  const dir = real(path);
  if (!dir) return null;
  let best: { project: ProjectRef; length: number } | null = null;
  for (const project of projects) {
    const repo = real(project.repoPath);
    if (!repo || (dir !== repo && !dir.startsWith(repo.endsWith(sep) ? repo : repo + sep)))
      continue;
    if (!best || repo.length > best.length) best = { project, length: repo.length };
  }
  return best?.project ?? null;
}

/** Projects whose name appears in the text as a whole word. */
export function projectsNamed(text: string, projects: ProjectRef[]): ProjectRef[] {
  return projects.filter(({ name }) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return name.trim() !== "" && new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "iu").test(text);
  });
}
