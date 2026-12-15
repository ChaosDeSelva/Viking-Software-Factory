import { normalizeUntrusted } from "@sindri/director";

/**
 * The Steward reads an approval's text as written, as the agents doing the work get it. Some
 * characters still read differently to a person, a model or the tools the agents run, and only a
 * person should judge text that holds them.
 */

/** Characters Unicode says to show nothing for, and the marks of interlinear annotations. */
const IGNORABLE = /[\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB]/u;
/** Joiners and emoji selectors, and the marks pasted text carries between words. */
const IN_WORD_MARKS = new Set([..."\u200C\u200D\uFE0E\uFE0F\u00AD\uFEFF\u200E\u200F\u061C"]);
const JOINERS = new Set([..."\u200C\u200D\uFE0E\uFE0F"]);
/** A direction mark, and the punctuation that may end a word after one. */
const DIRECTION = String.raw`[\u200E\u200F\u061C]`;
const ENDING = String.raw`[.,:;!?)\]}']`;
const MARK_AT_END = new RegExp(`${DIRECTION}${ENDING}*$`);
/**
 * Ignorable characters in their proper place: one emoji selector after a symbol, a joiner between
 * two emoji, one selector after a Mongolian letter, and the filler for the missing half of an old
 * Hangul syllable. Also a direction mark before the punctuation that ends a word, as right-to-left
 * text has after a Latin name. A second one in the same place could spell text, so it stays and is found.
 */
const IN_PLACE = new RegExp(
  // eslint-disable-next-line no-misleading-character-class -- each code point is matched on its own
  [
    String.raw`(?<=[^\p{ASCII}\p{M}\p{Cf}])[\uFE0E\uFE0F](?![\u00AD\u200C\uFE0E\uFE0F\uFEFF]|\u200D(?!\p{Extended_Pictographic}))`,
    String.raw`(?<=[0-9#*])\uFE0F(?=\u20E3)`,
    String.raw`(?<=\p{Extended_Pictographic}[\uFE0F\u{1F3FB}-\u{1F3FF}]?)\u200D(?=\p{Extended_Pictographic})`,
    String.raw`(?<=(?=\p{Script=Mongolian})\p{L})[\u180B-\u180D\u180F]`,
    String.raw`\u115F(?=[\u1161-\u11A7\uD7B0-\uD7C6])`,
    String.raw`(?<=[\u1100-\u115E\uA960-\uA97C])\u1160`,
    String.raw`(?<=[!-~])${DIRECTION}(?=${ENDING}+(?:[\s"]|$))`,
  ].join("|"),
  "gu",
);
const ASCII_WORD = /[!#-~]/;
const ALNUM = /[A-Za-z0-9]/;

/**
 * Whether the text holds an ignorable character that is out of place. The marks pasted text
 * carries between words count only in a run, which can spell text, or inside a word written in
 * ASCII, such as a host or package name, where tools drop them and people do not see them. A
 * joiner needs letters or digits on both sides, so Persian next to Latin passes; the other marks
 * need any ASCII but a quote, which ends a word. One pass over the text.
 */
export function hasHidden(text: string): boolean {
  const chars = [...text.replace(IN_PLACE, "")];
  return chars.some((c, i) => {
    if (!IGNORABLE.test(c)) return false;
    const next = chars[i + 1] ?? "";
    if (!IN_WORD_MARKS.has(c) || IN_WORD_MARKS.has(next)) return true;
    const side = JOINERS.has(c) ? ALNUM : ASCII_WORD;
    return side.test(chars[i - 1] ?? "") && side.test(next);
  });
}

/**
 * More combining marks in a row than any script stacks, which would also make NFKC slow. The
 * halfwidth voicing marks become combining marks when normalised.
 */
const LONG_MARKS = /[\p{M}\uFF9E\uFF9F]{30}/u;
const PUNCTUATION = /[^!-/:-@[-`{-~]/g;
/** Characters that read as themselves in every tool: emoji, and an ellipsis outside URLs. */
const OWN = /\p{Extended_Pictographic}|\u2026/gu;
/**
 * An HTML code in a URL that browsers read as another character. Numeric ones need no semicolon;
 * of the named ones that need none, only a soft hyphen disappears. The others stay allowed, as
 * `&copy=2` is an ordinary query.
 */
const ENTITY = /&(?:#x[0-9a-f]|#\d|[a-z][a-z0-9]*;|shy)/i;
/** Named codes for letters that need no semicolon, which would change a host name. */
const CODED_LETTER =
  /&(?:[a-z](?:grave|acute|circ|uml|tilde|cedil|slash|ring)|szlig|aelig|eth|thorn|ord[fm]|sup[123]|micro|middot)/i;
/** The named codes that can build a URL or end one. Browsers drop a tab or line break in a URL. */
const NAMED: Record<string, string> = {
  amp: "&",
  bsol: "\\",
  colon: ":",
  commat: "@",
  gt: ">",
  lt: "<",
  nbsp: " ",
  newline: "",
  num: "#",
  percnt: "%",
  period: ".",
  quest: "?",
  quot: '"',
  shy: "",
  sol: "/",
  tab: "",
};
const CODE = new RegExp(
  `&(?:amp;)*(?:#x([0-9a-f]+);?|#(\\d+);?|(${Object.keys(NAMED).join("|")});)`,
  "gi",
);
/** The text with its HTML codes read as browsers do, however many times over they are written. */
const decoded = (text: string) =>
  text.replace(CODE, (code, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()]!;
    const point = hex ? parseInt(hex, 16) : Number(dec);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : code;
  });
const QUOTE = String.raw`&(?:quot|#0*34|#x0*22);`;
/** JSON punctuation between two quotes written as entities: a field that only exists once decoded. */
const FORGED_JSON = new RegExp(`${QUOTE}\\s*[,:{}[\\]][\\s,:{}[\\]]*${QUOTE}`, "i");
/**
 * Where a URL's host starts: after `://`, after the colon of a scheme browsers read with any
 * slashes or none (Markdown may escape each of them), or after `//` or before `www.` where a link starts. The cheap test comes first, so
 * that long runs of brackets stay linear.
 */
const LINK_START = "(?<=^[(\\[<'*_`|~“‘«]*|\\]\\(|^(?:href|src|action)='?)";
const URL_START = new RegExp(
  [
    String.raw`(?<![a-z0-9+.-])(?:https?|wss?|ftp)\\?:[/\\]*`,
    String.raw`\\?:\\?/\\?/`,
    String.raw`(?<![/\\])(?=[/\\]{2,}[a-z0-9])${LINK_START}[/\\]+`,
    String.raw`(?=www\\?\.)${LINK_START}`,
  ].join("|"),
  "gi",
);
const urlStarts = (text: string) => [...text.matchAll(URL_START)];
/** A quoted link in HTML, and a Markdown link's target in angle brackets: both may hold spaces. */
const QUOTED_LINK = /\b(?:href|src|action)\s*=\s*(?:"([^"]*)"|'([^']*)')|\]\(\s*<([^<>\n]*)>/gi;
/** Characters a URL does not continue across: an ellipsis and the wide spaces. */
const URL_BREAK = /[\u2026\u00A0\u2000-\u200A\u202F\u205F\u3000]/u;
/** What may follow a URL after such a character without extending it. */
const URL_TAIL = /^(?:[^@/?#:\\]*|[:?])$/;

/**
 * The URL in a stretch of text, cut at an ellipsis or wide space when nothing after it could
 * extend the URL (a closing guillemet, a lone colon). Otherwise (`@evil.example`, `/path`)
 * everything from its start is what tools read.
 */
function urlIn(text: string): string {
  const parts = text.split(URL_BREAK);
  const at = parts.findIndex((p) => urlStarts(p).length > 0);
  if (at < 0) return text;
  if (parts.slice(at + 1).every((p) => URL_TAIL.test(decoded(p)))) return parts[at]!;
  return text.slice(text.indexOf(parts[at]!));
}

const CLOSER: Record<string, string> = { "(": ")", "[": "]", "<": ">" };
/** Where a bracketed URL ends: the bracket that closes the one before it, or -1. */
function closing(text: string, open: string): number {
  const close = CLOSER[open];
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === open) depth++;
    else if (text[i] === close && depth-- === 0) return i;
  }
  return -1;
}

/**
 * Every URL in a word. One starts after the last bracket before its `://`, so a link's text is not
 * part of it but a disguised scheme is. It ends at the matching bracket, unless what follows up to
 * a space holds a character that could make the rest an address or a path; without brackets it
 * runs on to the next bracketed URL. The stretches do not overlap, so this stays linear. `target`
 * is what a Markdown link's own brackets hold.
 */
function urlsIn(word: string): { url: string; target: string | null }[] {
  const starts: number[] = [];
  let seen = 0;
  for (const m of urlStarts(word)) {
    const before = word.slice(seen, m.index);
    const open = Math.max(...Object.keys(CLOSER).map((c) => before.lastIndexOf(c)));
    if (open >= 0 || !starts.length) starts.push(seen + open + 1);
    seen = m.index + m[0].length;
  }
  return starts.map((start, n) => {
    const text = word.slice(start, starts[n + 1]);
    const end = closing(text, word[start - 1] ?? "");
    const after = end < 0 ? "" : normalizeUntrusted(decoded(text.slice(end)));
    const cut = end >= 0 && !/^\S*[@/\\]/.test(after);
    return {
      // Right-to-left text puts a direction mark after a URL, where it cannot join anything to it.
      url: urlIn(cut ? text.slice(0, end) : text).replace(MARK_AT_END, ""),
      target: end >= 0 && word.startsWith("](", start - 2) ? text.slice(0, end) : null,
    };
  });
}

/**
 * Whether a host name runs on across an ideographic full stop, which tools read as a dot. After a
 * URL it usually ends a sentence; not before an ASCII letter or digit, nor when what follows is
 * itself written as a host: with another dot or an address, or as short as the Chinese, Japanese
 * and Korean top-level domains and followed by a port, path, query or fragment.
 */
function runsPastFullStop(authority: string, moreFollows: boolean): boolean {
  const at = authority.indexOf("\u3002");
  if (at < 0) return false;
  if (/\u3002[A-Za-z0-9]/.test(authority)) return true;
  const rest = authority.slice(at + 1);
  if (/@|\.[^.]/.test(rest)) return true;
  const last = rest.slice(rest.lastIndexOf("\u3002") + 1);
  return /^\P{ASCII}{1,3}:\d/u.test(last) || (moreFollows && /^\P{ASCII}{1,3}$/u.test(last));
}

/** The text after each URL start, up to the next one. */
const afterStarts = (text: string) =>
  urlStarts(text).map((m, i, all) => text.slice(m.index + m[0].length, all[i + 1]?.index));

/**
 * Whether a URL's host is not the one written: it holds a percent-encoded character or a coded
 * letter, runs on past a full stop, or has a backslash before an address, where tools disagree.
 */
const disguisesHost = (url: string) =>
  afterStarts(url).some((part) => {
    const authority = /^[^/?#\\]*/.exec(part)![0];
    const rest = part.slice(authority.length);
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    return (
      /%[0-9a-f]{2}/i.test(host) ||
      CODED_LETTER.test(authority) ||
      (/[a-z0-9]$/i.test(authority) && /^\\[^/?#]*@/.test(rest)) ||
      runsPastFullStop(authority, /^(?:[/\\]|[?#].)/.test(rest))
    );
  });

/** Whether tools would read the URL differently from how it is written. */
const misread = (url: string) =>
  ENTITY.test(url) || IGNORABLE.test(url) || disguisesHost(url) || normalizeUntrusted(url) !== url;

/**
 * Whether a quoted link goes on past where it seems to end. Browsers drop line breaks and tabs in
 * it, and read a space or quote before an `@` as part of a user name.
 */
function hidesInQuotes(link: string): boolean {
  const start = (text: string) => {
    const first = urlStarts(text)[0];
    // Only what the link starts with: a scheme, or the slashes before a host.
    return first && /^[a-z0-9+.-]*$/i.test(text.slice(0, first.index)) ? first : undefined;
  };
  const joined = link.trim().replace(/[\t\r\n]+/g, "");
  const read = decoded(joined);
  const first = start(read);
  if (!first) return false;
  if (/\S[\t\r\n]+\S/.test(link.trim())) return true;
  const authority = /^[^/?#\\]*/.exec(read.slice(first.index + first[0].length))![0];
  if (/\s/.test(authority)) return normalizeUntrusted(authority).includes("@");
  return joined.includes('"') && misread(joined);
}

/** Whether a quote after a URL is followed by an address that is not written as one. */
const hidesAfterQuote = (word: string) => {
  const addresses = (text: string) =>
    afterStarts(text).map((part) => {
      const [, after = ""] = /^[^"/?#\\<>]*"([^/?#\\<>]*)/.exec(part) ?? [];
      return after.split("@").length - 1;
    });
  const sum = (counts: number[]) => counts.reduce((a, b) => a + b, 0);
  return sum(addresses(normalizeUntrusted(decoded(word)))) > sum(addresses(word));
};

/**
 * Whether tools would read the text's structure differently from how it is written: characters
 * that normalise to ASCII punctuation (a fullwidth slash in a URL), marks that merge with it, a URL
 * holding an entity or a character that changes, or a URL or JSON spelled with entities.
 */
export function changesStructure(text: string): boolean {
  if (LONG_MARKS.test(text)) return true;
  for (const word of text.split(/[ \t\r\n"]+/)) {
    // A URL that only exists once its codes are read.
    if (word.includes("&") && urlStarts(decoded(word)).length > urlStarts(word).length) return true;
    if (urlsIn(word).some(({ url }) => misread(url))) return true;
  }
  // A quote usually ends a URL, but not for every tool.
  for (const word of text.split(/\s+/)) {
    if (!word.includes('"')) continue;
    if (hidesAfterQuote(word)) return true;
    if (urlsIn(word).some(({ target }) => target?.includes('"') && misread(target))) return true;
  }
  for (const [, double, single, angle] of text.matchAll(QUOTED_LINK))
    if (hidesInQuotes(double ?? single ?? angle ?? "")) return true;
  if (FORGED_JSON.test(text)) return true;
  // A space in their place keeps the marks around them apart.
  const own = text.replace(OWN, " ");
  return own.replace(PUNCTUATION, "") !== own.normalize("NFKC").replace(PUNCTUATION, "");
}
