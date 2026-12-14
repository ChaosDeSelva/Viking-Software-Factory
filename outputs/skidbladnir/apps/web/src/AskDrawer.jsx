import React from 'react';
import { sindriGuidePath } from '@factory/docs';
import screenGuides from '@factory/docs/screen-guides.json';
import { Drawer, Link, Markdown, Stack } from '@factory/ui';

// The header receives focus before Radix registers the new overlay's Escape listener.
function bindInitialEscape(link) {
  const close = link?.closest('[role="dialog"]')?.querySelector('button[aria-label="Close"]');
  if (!close) return;
  const onKey = (event) => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault();
      close.click();
    }
  };
  close.addEventListener('keydown', onKey);
  return () => close.removeEventListener('keydown', onKey);
}

export function AskDrawer({ open, onOpenChange, screenId, guideHref, docsHref, sindriHref }) {
  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title="Ask the Guide"
      description="Read about this screen or ask the local guide how to use the factory."
    >
      <Stack gap={6}>
        {screenGuides[guideHref] && <Markdown source={screenGuides[guideHref]} />}
        <Stack gap={3}>
          <a
            ref={bindInitialEscape}
            href={new URL(sindriGuidePath('skidbladnir', screenId), sindriHref).href}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-control-md items-center justify-center gap-2 rounded-md bg-accent px-4 text-sm font-semibold text-on-accent hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            Open the Guide in Sindri
          </a>
          <Link
            href={docsHref}
            onClick={() => onOpenChange(false)}
            className="text-center text-sm text-accent-fg underline underline-offset-4"
          >
            Read the full screen guide
          </Link>
        </Stack>
      </Stack>
    </Drawer>
  );
}
