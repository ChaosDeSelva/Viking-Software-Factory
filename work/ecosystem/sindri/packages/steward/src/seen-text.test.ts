import { describe, expect, it } from "vitest";
import { changesStructure, hasHidden } from "./seen-text.js";

const read = (text: string) => ({ hidden: hasHidden(text), structure: changesStructure(text) });
const plain = { hidden: false, structure: false };

describe("text the Steward reads as written", () => {
  it.each([
    ["a no-break space before a colon after a URL", "Voir https://exemple.fr/page\u00A0: la suite"],
    ["a no-break space before a question mark", "Est-ce https://exemple.fr/page\u00A0?"],
    ["guillemets around a URL", "Voir «\u00A0https://exemple.fr/page\u00A0» pour la suite"],
    ["a URL ending in an ellipsis inside brackets", "(https://example.com/a…)"],
    ["a non-joiner between Persian and Latin", "پشتیبانی از API\u200Cها"],
    ["a non-joiner between Persian and a digit", "نسخه\u200C2 منتشر شد"],
    ["a Mongolian letter with its selector", "\u182A\u1822\u180B\u1834\u1822\u182D \u182D\u180C"],
    ["old Hangul letters with a filler", "\u115F\u1161 \u1100\u1160"],
    ["an emoji selector before a direction mark", "⚠\uFE0F\u200F שלום"],
    [
      "emoji sequences",
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467} ❤\uFE0F\u200D\u{1F525} 1\uFE0F\u20E3 \u{1F469}\u{1F3FD}\u200D\u{1F4BB} \u{1F3F3}\uFE0F\u200D\u{1F308} \u{1F3F4}\u200D☠\uFE0F \u{1F9D1}\u200D✈\uFE0F ❤\uFE0F❤\uFE0F",
    ],
    ["many emoji with selectors", "❤\uFE0F".repeat(50)],
    ["a Chinese sentence after a URL", "参见 https://example.com\u3002请先阅读\u3002"],
    ["a Chinese sentence after a path", "参见 https://example.com/a\u3002请先阅读\u3002"],
    ["an ideographic full stop in a path", "https://example.com/a\u3002b"],
    ["a Chinese full stop after a URL", "参见 https://example.com\u3002"],
    ["a Chinese full stop, then a new line", "https://example.com\u3002\nNext"],
    ["a letter with a few stacked marks", "a\u0301\u0316\u0302"],
    [
      "entities away from a URL",
      "Write a colon as &#58; or &colon;, and a slash as &#47; or &sol;",
    ],
    ["an encoded colon in prose", "Note&#58; see https://example.com/a and either&sol;or"],
    ["an encoded colon before a comment", "Set the mode&colon; // default"],
    ["two encoded colons in a name", "std&colon;&colon;vector"],
    ["another entity before slashes", "https&#581;//x and https&#x3ab;//x"],
    ["a joiner in a Persian host name", "نامه\u200Cای.com"],
  ])("passes %s", (_, text) => {
    expect(read(text)).toEqual(plain);
  });

  it.each([
    ["a wide space before an address", "https://example.com\u00A0@evil.example/", "structure"],
    ["a wide space before a path", "https://example.com\u00A0/evil", "structure"],
    ["a wide space before a colon and more", "https://example.com\u00A0:8080/x", "structure"],
    ["ellipses before a path", `See http://x/${"…".repeat(5)}/`, "structure"],
    ["a joiner between ASCII letters", "exam\u200Dple.com", "hidden"],
    ["a Mongolian selector in a host name", "https://exam\u180Bple.com/", "hidden"],
    ["a Mongolian selector in a package name", "npm i left\u180Dpad", "hidden"],
    ["two selectors after a Mongolian letter", "\u182A\u180B\u180C", "hidden"],
    ["a Mongolian selector in a Mongolian URL", "https://\u182A\u180B.example/", "structure"],
    ["selectors with no letter", "Ship \u180B\u180C\u180B it", "hidden"],
    ["two Hangul fillers together", "\u115F\u1160", "hidden"],
    ["a compatibility Hangul filler", "a\u3164b", "hidden"],
    ["a halfwidth Hangul filler", "a\uFFA0b", "hidden"],
    ["a Khmer inherent vowel", "a\u17B4b", "hidden"],
    ["an unassigned ignorable character", "a\u2065b", "hidden"],
    ["a shorthand format control", "a\u{1BCA0}b", "hidden"],
    ["a musical format control", "a\u{1D173}b", "hidden"],
    ["emoji selectors after an emoji", "Ship \u{1F600}\uFE0F\uFE0E\uFE0F now", "hidden"],
    ["two emoji selectors after an emoji", "Ship \u{1F600}\uFE0F\uFE0E now", "hidden"],
    ["emoji selectors after a letter", "café\uFE0F\uFE0E now", "hidden"],
    ["direction marks between spaces", "Ship \u200E\u200F\u200E now", "hidden"],
    ["two direction marks", "Ship \u200E\u200F now", "hidden"],
    ["soft hyphens and byte order marks at the end", "Ship it.\u00AD\uFEFF", "hidden"],
    ["a long run of combining marks", `a${"\u0301\u0316".repeat(15)}`, "structure"],
    [
      "an ideographic full stop in a host name",
      "https://example.com\u3002evil.example/x",
      "structure",
    ],
    [
      "a fullwidth full stop in a host name",
      "https://example.com\uFF0Eevil.example/x",
      "structure",
    ],
    [
      "a halfwidth full stop in a host name",
      "https://example.com\uFF61evil.example/x",
      "structure",
    ],
    [
      "a Chinese label before a host name",
      "https://example.com\u3002中国.evil.example",
      "structure",
    ],
    [
      "a Chinese label before an address",
      "https://example.com\u3002中国@evil.example",
      "structure",
    ],
    ["a decimal colon in a scheme", "https&#58;//evil.example", "structure"],
    ["a padded decimal colon in a scheme", "https&#0058;//evil.example", "structure"],
    ["a hex colon in a scheme", "https&#x3A;//evil.example", "structure"],
    ["a named colon in a scheme", "https&colon;//evil.example", "structure"],
    ["decimal slashes after a scheme", "https:&#47;&#47;evil.example", "structure"],
    ["hex slashes after a scheme", "https:&#x2f;&#X2F;evil.example", "structure"],
    ["named slashes after a scheme", "https:&sol;&sol;evil.example", "structure"],
    ["one encoded slash", "https:/&#47;evil.example", "structure"],
    [
      "a scheme and slashes encoded in mixed forms",
      "git+ssh&colon;&#47;&#x2F;evil.example",
      "structure",
    ],
    ["an encoded letter and colon", "http&#115;&#58;//evil.example", "structure"],
    ["numeric entities with no semicolon", "https&#58//evil.example", "structure"],
    ["an encoded scheme with entities encoded twice", "https&amp;#58;//evil.example", "structure"],
    [
      "an encoded scheme next to a plain URL",
      "https://example.com/a\nhttps&#58;//evil.example",
      "structure",
    ],
    ["a run of joiners", "Export\u200D\u200C\u200D it", "hidden"],
    ["a soft hyphen between ASCII letters", "exa\u00ADmple.com", "hidden"],
  ] as const)("holds %s", (_, text, kind) => {
    expect(read(text)[kind]).toBe(true);
  });

  it.each([
    ["ellipses after a URL", `See http://x/${"…".repeat(120_000)}/`],
    ["soft hyphens after a letter", `a${"\u00AD".repeat(120_000)}`],
    ["soft hyphens between letters", `a${"\u00AD".repeat(120_000)}b`],
    ["joiners between letters", `a${"\u200C".repeat(120_000)}b`],
    ["combining marks", `a${"\u0301\u0316".repeat(60_000)}`],
    ["combining marks in a URL", `https://x/a${"\u0301\u0316".repeat(60_000)}`],
    ["halfwidth voicing marks between combining marks", `a${"\uFF9E\u0316".repeat(60_000)}`],
    ["combining marks between ellipses", "\u0301…\u0316…".repeat(30_000)],
    ["ideographic full stops in a URL", `https://x${"\u3002".repeat(120_000)}`],
    ["colons encoded with many zeros", `https${"&#0000".repeat(20_000)}`],
    ["one colon encoded with many zeros", `https&#${"0".repeat(120_000)}`],
    ["encoded colons", `https${"&#58;".repeat(24_000)}`],
    ["ampersands encoded many times", `https&${"amp;".repeat(30_000)}`],
    ["encoded ampersands in a row", `https${"&amp;".repeat(24_000)}`],
    ["emoji selectors", `\u{1F600}${"\uFE0F".repeat(120_000)}`],
    ["wide spaces after a URL", `https://x/${"\u00A0".repeat(120_000)}y`],
  ])("reads %s in linear time", (_, text) => {
    const start = performance.now();
    read(text);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
