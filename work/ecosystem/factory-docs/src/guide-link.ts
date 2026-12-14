import { screens } from "./screens.js";
import type { ScreenRef } from "./types.js";

type GuideSource = "mimir" | "skidbladnir";

/** A handoff carries only a catalogued screen. Repository and project IDs belong to the originating app. */
export function sindriGuidePath(app: GuideSource, screen?: string): string {
  const fallback = app === "mimir" ? "overview" : "fleet";
  const source =
    screens.find((s) => s.app === app && s.screen === screen) ??
    screens.find((s) => s.app === app && s.screen === fallback)!;
  return `/?guide=${app}.${source.screen}#/docs/${source.slug}?section=${source.anchor}`;
}

export function linkedGuideScreen(id: string | null): ScreenRef | undefined {
  return screens.find(
    (s) => (s.app === "mimir" || s.app === "skidbladnir") && s.app + "." + s.screen === id,
  );
}
