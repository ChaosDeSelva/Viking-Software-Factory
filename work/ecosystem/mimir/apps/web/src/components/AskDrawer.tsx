import screenGuides from "@factory/docs/screen-guides.json";
import { screenHref, sindriGuidePath } from "@factory/docs";
import { Button, Drawer, Link, Markdown } from "@factory/ui";
import { docsHrefFor } from "../lib/docs.js";
import { SINDRI_URL } from "./apps.js";
import type { ScreenId } from "./Screen.js";

const introductions: Readonly<Record<string, string>> = screenGuides;

export function AskDrawer({
  open,
  onClose,
  screen,
}: {
  open: boolean;
  onClose: () => void;
  screen: ScreenId | undefined;
}) {
  const introduction = screen && introductions[screenHref("mimir", screen) ?? ""];
  return (
    <Drawer
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Ask the guide"
      description="Read about this screen or ask the local guide how to use the factory."
    >
      <div className="flex flex-col gap-5">
        {introduction && <Markdown source={introduction} />}
        <div className="flex flex-wrap gap-2">
          <a
            href={new URL(sindriGuidePath("mimir", screen), SINDRI_URL).href}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-control-md items-center gap-2 rounded-md bg-accent px-4 text-sm font-medium text-on-accent hover:bg-accent-hover"
          >
            Open the Guide in Sindri
          </a>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
        <p className="text-sm text-muted">
          Read the full screen guide in{" "}
          <Link href={docsHrefFor(screen)} onClick={onClose} className="font-medium text-accent-fg">
            Docs
          </Link>
          .
        </p>
      </div>
    </Drawer>
  );
}
