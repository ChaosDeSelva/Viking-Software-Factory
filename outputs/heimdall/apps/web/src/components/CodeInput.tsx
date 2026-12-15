// Fields for text a machine reads: commands, IDs, paths, variables and URLs. The app's web view runs
// macOS text substitution in every field, which turns `test` into `Test` and `--` into a long dash.
import { Input, Textarea } from "@factory/ui";
import type { ComponentProps } from "react";

const verbatim = {
  autoCapitalize: "none",
  autoCorrect: "off",
  autoComplete: "off",
  spellCheck: false,
} as const;

/**
 * No attribute turns off smart dashes and quotes. They arrive as a replacement of text already
 * typed, which a page can refuse; React's own onBeforeInput does not report it.
 */
const refuseReplacement = (event: Event) => {
  if ((event as InputEvent).inputType === "insertReplacementText")
    event.preventDefault();
};
const keepTyped = (field: HTMLElement | null) => {
  field?.addEventListener("beforeinput", refuseReplacement);
  return () => field?.removeEventListener("beforeinput", refuseReplacement);
};

export const CodeInput = (
  props: Omit<ComponentProps<typeof Input>, "ref">,
) => <Input {...verbatim} {...props} ref={keepTyped} />;

export const CodeTextarea = (
  props: Omit<ComponentProps<typeof Textarea>, "ref">,
) => <Textarea {...verbatim} {...props} ref={keepTyped} />;
