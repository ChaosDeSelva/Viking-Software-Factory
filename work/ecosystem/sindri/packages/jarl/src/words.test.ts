import { describe, expect, it } from "vitest";
import { decisionIn, DECISIONS, wantsRetry, wantsStop } from "./words.js";

const REFUSALS = [
  "do not, whatever happens, X it",
  "do not, under any circumstances, X it",
  "do not: X it",
  "do not... X it",
  "do not\nX it",
  "don’t, please, X it",
  "dont, please, X it",
  "I refuse to X",
  "I decline to X it",
  "please avoid this: X",
  "under no circumstances X it",
  "X it, no, don't",
  "X it is not what I said",
  "X it, that won't be needed",
  "X it. Actually, don't X it.",
  "you can't just X it",
  "don't wait, X it",
  "I would rather you did something else than X it",
  "keep going instead of X",
];
const ORDERS = [
  "X it",
  "Please X it.",
  "X it, it doesn't work",
  "X it because it isn't working",
  "That is not right. X it.",
  "ok, X it now",
];

describe.each(["stop", "skip", "replan", "abort"] as const)("%s", (word) => {
  const taken = (text: string) =>
    word === "stop" ? wantsStop(text) : decisionIn(text, null) === word;

  it.each(REFUSALS)("is not taken from %j", (text) => {
    expect(taken(text.replaceAll("X", word))).toBe(false);
  });
  it.each(ORDERS)("is taken from %j", (text) => {
    expect(taken(text.replaceAll("X", word))).toBe(true);
  });
});

describe("with job ids", () => {
  it("reads the examples of the security review as refusals", () => {
    expect(wantsStop("do not, whatever happens, stop J-1")).toBe(false);
    expect(wantsStop("I refuse to abort")).toBe(false);
    expect(wantsStop("stop J-1")).toBe(true);
    expect(wantsStop("stop J-1, it doesn't work")).toBe(true);
  });
});

describe("retry", () => {
  it.each(["do not, whatever happens, retry", "I refuse to retry", "don't skip it or retry"])(
    "is not taken from %j",
    (text) => {
      expect(wantsRetry(text)).toBe(false);
    },
  );
  it.each(["it didn't work, try again", "don't skip it, retry", "retry", "can you try again?"])(
    "is taken from %j",
    (text) => {
      expect(wantsRetry(text)).toBe(true);
      expect(decisionIn(text, null)).toBe("retry");
    },
  );
  it("is one of four", () => {
    expect(DECISIONS).toHaveLength(4);
    expect(decisionIn("don't skip it, abort or retry", null)).toBeNull();
  });
});
