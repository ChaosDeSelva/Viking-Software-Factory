/** Reading a decision from what the operator typed, without the model. */

export const DECISIONS = ["retry", "skip", "replan", "abort"] as const;
export type Decision = (typeof DECISIONS)[number];

const WORDS: Record<Decision, string> = {
  retry: "retry(?:ing)?|re-?run|try (?:it |that |this )?again|run (?:it |that |this )?again",
  skip: "skip(?:ping)?",
  replan: "re-?plan(?:ning)?",
  abort: "abort(?:ing)?",
};
const STOP =
  "stop|cancel|kill|abort|halt|terminate|quit|end (?:it|this|that|the job)|drop (?:it|this|that|the job)|call (?:it|this|that) off";
const APOSTROPHE = "['’‘ʼ`´]";
/** "n't" typed any way at all: any one character but a letter between n and t ("don;t"). */
const NT = String.raw`n[^\p{L}]t`;
/**
 * Words that may turn an instruction around: negations, refusals, conditions. Wide on purpose,
 * because asking once too often costs little and acting on a refusal cannot be undone.
 */
const AGAINST = new RegExp(
  String.raw`\b(?:no|not|never|none|nor|neither|nothing|without|cannot|(?:do|does|did|is|was|ca|wo|would|should|could|must)nt|refus\w*|declin\w*|reject\w*|avoid\w*|object\w*|prevent\w*|forbid\w*|hold off|rather|instead|against|unless|until|if|when)\b|${NT}\b`,
  "iu",
);

/** A sentence that asks: "why did it stop" is not an order to stop. */
const QUESTION = /^\W*(?:why|how|what|when|did|is)\b/i;

/** "it doesn't work" as a clause of its own: the reason for an instruction, not a refusal. */
const COMPLAINT = new RegExp(
  String.raw`(^|,|\bbecause|\bsince)\s*(?:it|this|that)(?:\s+(?:does|is|did)(?:\s+not|n${APOSTROPHE}t)|${APOSTROPHE}s\s+not)\s+work(?:ing)?(?:\s+(?:any\s?more|properly))?\s*(?=$|,)`,
  "gi",
);

/** Sentences end at a mark followed by space; "do not... stop" and a wrapped line do not end one. */
const sentences = (text: string) =>
  text
    .replace(/\.{2,}|…/g, ",")
    .split(/[.!?]+(?=\s|$)/)
    .map((s) => s.replace(/\s+/g, " ").trim());

/**
 * Whether the text gives the instruction: some sentence says one of the words, and no sentence
 * that does holds anything against it.
 */
function instructs(text: string, words: string, ignoring: RegExp[] = []): boolean {
  const word = new RegExp(String.raw`\b(?:${words})\b`, "i");
  const said = sentences(text)
    .map((s) => ignoring.reduce((rest, re) => rest.replace(re, "$1"), s.replace(COMPLAINT, "$1")))
    .filter((s) => word.test(s));
  return said.length > 0 && !said.some((s) => AGAINST.test(s) || QUESTION.test(s));
}

/** "don't skip it, retry": what is refused is another decision. */
const NOT_ANOTHER = new RegExp(
  String.raw`(^|,)\s*(?:do not|do${NT}|don?${APOSTROPHE}?t|not)\s+(?:${WORDS.skip}|${WORDS.replan}|${WORDS.abort}|stop)(?:\s+(?:it|this|that))?\s*(?=,)`,
  "giu",
);

const says = (text: string, d: Decision) =>
  instructs(text, WORDS[d], d === "retry" ? [NOT_ANOTHER] : []);

const YES = String.raw`(?:yes|yep|yeah|ok|okay|sure|agreed|fine|sounds good|do (?:it|that)|go (?:ahead|for it)|go with (?:it|that|your (?:pick|recommendation))|your (?:pick|call|recommendation))`;
/** "thanks" and "please" only after a yes: alone they agree to nothing. */
const PLAIN_YES = new RegExp(
  String.raw`^\W*${YES}\b(?:[\s,.!]*(?:${YES}|please|thanks|thank you)\b)*[\s,.!]*$`,
  "i",
);

/** Only a yes, with nothing added: "yes, but ..." is not agreement. */
export const agrees = (text: string) => PLAIN_YES.test(text);

/** The operator tells a job to stop. Asking whether to, or saying not to, does not count. */
export const wantsStop = (text: string) => !text.includes("?") && instructs(text, STOP);

export const wantsRetry = (text: string) => says(text, "retry");

/**
 * The one decision the message states, or the recommendation it plainly agrees with. Null when
 * it names none or several, or only asks about one. Asking for a retry is a request; "should I
 * skip it?" is not a decision to skip.
 */
export function decisionIn(text: string, recommendation: string | null): Decision | null {
  if (agrees(text)) return DECISIONS.find((d) => d === recommendation) ?? null;
  // Named at all, not only instructed: "abort or retry" leaves the choice open.
  const rest = text.replace(NOT_ANOTHER, "$1");
  const named = DECISIONS.filter((d) =>
    new RegExp(String.raw`\b(?:${WORDS[d]})\b`, "i").test(rest),
  );
  const [only] = named;
  if (named.length !== 1 || !only || !says(text, only)) return null;
  return only !== "retry" && text.includes("?") ? null : only;
}
