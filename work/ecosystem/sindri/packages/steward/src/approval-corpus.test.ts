import { describe, expect, it } from "vitest";
import { specReview } from "./fakes.js";
import { heuristic, prepare } from "./producers.js";

/**
 * Ordinary text that must reach a model, and disguises that must not. A change to the checks has to
 * keep both lists as they are: a case never moves from one to the other.
 */
function held(text: string): string | null {
  const h = heuristic(
    prepare({
      type: "spec.approve",
      projectId: "p",
      dedupeKey: "s",
      subject: { kind: "spec", id: "s", label: "s" },
      data: specReview({ content: { problem: text } }),
    }),
  );
  return h ? (h.detail ?? h.value) : null;
}

const README = `# Viking™ tools 🚀

[![CI](https://github.com/a/b/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/a/b/actions)[![npm](https://img.shields.io/npm/v/b?style=flat&color=blue)](https://npmjs.com/package/b)

Support us: [❤\uFE0F](https://opencollective.com/x) · [Docs ↗\uFE0F](https://example.com/docs) · [⚠\uFE0FBreaking](https://example.com/next)
Uses [OpenAPI™](https://openapis.org) files, see [Q&amp;A](https://example.com/qa) and **[Guide…](https://example.com/a)**.

|Page|Ready|
|[Docs](https://a.example)|✔\uFE0F|
|[50 m²](https://b.example/wiki/Area_(unit))|✔\uFE0F|

1. Install it — “quick” ≥ 3×
2. Read <https://example.com/start>.
`;

const ORDINARY: [string, string][] = [
  ["a README", README],
  [
    "code blocks",
    "```ts\nconst x = a && b ? `${c}` : d; // ok\nfetch(\"https://example.com/v1?a=1&b=2\");\n```\n\n```html\n<p>&copy; 2026 &amp; more &nbsp;</p>\n<a href=\"https://example.com/\">❤\uFE0F</a>\n```\n\n    curl -s 'https://example.com/a?x=1&y=2' | jq '.a[]'; echo done",
  ],
  [
    "HTML codes next to links",
    "[Docs](https://a.example)&nbsp;&bull;&nbsp;[API](https://b.example/x)&nbsp;/&nbsp;[Q&amp;A](https://c.example) &copy; AT&T, R&D&#39;s &lt;b&gt; and 1&frac12;",
  ],
  [
    "links in code",
    'curl -d \'url=https://example.com&name=x&notify=1\' https://api.example.com\nhttps?:\\/\\/example\\.com\\/(a|b)\n{"u":"https:\\/\\/example.com\\/me"}\ncd C:\\\\dev\\\\app // see https://example.com/@me\ngit@github.com:a/b.git, https://me@example.com/a, https://%s/x, https://%HOST%/x, http://localhost:3000, http://[::1]:80/\n<script src=\'//cdn.example.com/a.js\'></script> www.example.com/a <a\n  href="https://example.com/"\n  class="x">a</a> http: and https:, arn:aws:s3:::x',
  ],
  [
    "attributes and quoted URLs",
    '<a href="https://example.com" title="Ring™">me@example.com</a> <a href="https://example.com">@me</a>\n{"url":"https://example.com","email":"me@example.com","name":"Ring™"}\n{"md":"[a](https://example.com)","path":"/b™"}\n<a href = "docs/my file.html">a</a> <img src="https://{{ host }}/a b.png" alt="❤\uFE0F">\n[a](https://example.com "Ring™ & me@example.com") [b](<https://example.com/a b> "x")\n[a](https\\://example.com/a) /^https?:\\/\\/[\\w.]+@example\\.com$/ https\\:\\/\\/example.com',
  ],
  [
    "URLs with query strings",
    "GET https://api.example.com/v1/items?limit=10&offset=20&sort=-name#top\nhttps://api.example.com/?a=1&copy=2&reg=3\nhttps://example.com/login?next=https://example.com/home&lang=sv\nhttps://example.com/?a=1&copy=2&lt=3 https://example.com/list?page=2&section=4&amp=1&notify=1&order=up&b2=1\nhttps://example.com/a%20b/c%2Fd?q=%40me",
  ],
  [
    "French",
    "Voir « https://exemple.fr/page?x=1&y=2 » ; c’est l’étape n° 1… 50 % — déjà. Lire [l’étape](https://exemple.fr/a) : œuvre.",
  ],
  [
    "French, decomposed",
    "Lire [De\u0301ploiement](https://exemple.fr/guide), de\u0301ja\u0300 pre\u0302t.",
  ],
  [
    "German",
    "Größe ≥ 10 µm, „Straße“ – siehe https://beispiel.de/größe?x=1. ½ Liter, [Über uns](https://beispiel.de/über).",
  ],
  [
    "Japanese",
    "ログイン画面を追加する\u3002「保存」を押すと、https://example.com/ガイド に移動する\u3002\n詳細はhttps://example.com/docsを参照\u3002次にAPIを呼ぶ\u3002\n詳細はhttps://example.com/docsを参照\u3002APIキーを設定する\u3002\n[ガイド](https://example.com)\u3002READMEも参照\u3002[設定](https://example.com/a)・[API](https://example.com/b)",
  ],
  [
    "Chinese",
    "参见 https://example.com\u3002请先阅读\u3002\n参见https://a.example\u3002也见https://b.example/x\u3002\n[指南](https://example.com)\u3002API返回JSON\u3002\n参见 https://example.com/docs\u3002API 返回 JSON\u3002\n参见 https://example.com\u3002好吗? 是的\n参见 https://a.example\u3002https://b.example\n参见 https://example.com\u3002然后运行src/app.ts\u3002\n[指南](https://example.com)\u3002然后运行src/app.ts\u3002\n参见 https://example.com\u3002然后打开/etc/hosts\u3002",
  ],
  ["Korean", "로그인 화면을 추가한다. [안내](https://example.com/guide)를 참고하세요. 30~40%"],
  [
    "Korean, decomposed",
    `[${"한글 안내".normalize("NFD")}](https://example.kr)${"를".normalize("NFD")} 참고하세요.`,
  ],
  [
    "Arabic",
    "استخدم الواجهة (API)\u200F. مكتوب بلغة C++\u200E, ثم [الدليل](https://example.com/docs)\u200F.\nانظر (https://example.com/docs)\u200F.",
  ],
  ["Hebrew", "שימוש ב-C#\u200E. ראו https://example.com/a\u200F."],
  [
    "Hindi",
    "ल\u0949ग\u093Fन प\u0947ज ज\u094Bड\u093C\u0947\u0902। [क\u094D\u200Dय\u093E](https://example.in) और [ज\u093Cर\u0942र\u0940](https://example.in/z) द\u0947ख\u0947\u0902।",
  ],
  ["Persian", "[می\u200Cخواهم](https://example.ir) پشتیبانی از API\u200Cها را ببینم."],
  ["Thai", "[ทำงาน](https://example.th) แล\u0E49วทำซ\u0E49ำ"],
  ["a letter with a mark in a link", "[Z\u0307](https://example.com/z)"],
];

/** URLs whose host, as a browser or Node reads it, is not the one written. */
const DISGUISED_URLS: [string, string][] = [
  ["a numeric code", "https://good.example&#64;evil.example/"],
  ["a numeric code with no semicolon", "https://good.example&#64evil.example/"],
  ["a hex code", "https://good.example&#x40;evil.example/"],
  ["a hex code with no semicolon", "https://good.example&#x2Fevil.example/"],
  ["a padded code", "https://good.example&#00064evil.example/"],
  ["a named code", "https://good.example&commat;evil.example/"],
  ["a named dot", "https://good.example&period;evil.example/"],
  ["a code written twice over", "https://good.example&amp;#64;evil.example/"],
  ["a soft hyphen code with no semicolon", "https://exa&shymple.example/"],
  ["a letter code with no semicolon", "https://ex&aacutemple.example/"],
  ["a named code with a digit", "https://example&sup2;.example/"],
  ["a coded scheme letter", "http&#115;://evil.example/x"],
  ["a coded scheme letter with no semicolon", "http&#115://evil.example/x"],
  ["a coded colon", "https&#58;//evil.example/"],
  ["a coded colon with no semicolon", "https&#58//evil.example/"],
  ["a coded colon and no slashes", "https&colon;evil.example/"],
  ["coded slashes", "https:&#47;&#47;evil.example/"],
  ["one coded slash", "https:&#47;evil.example/"],
  ["coded backslashes", "https:&#92;&bsol;evil.example/"],
  ["a code after backslashes", "https:\\\\good.example&#64;evil.example/"],
  ["a code after one slash", "https:/good.example&#64;evil.example/"],
  ["a code after no slash", "https:good.example&#64;evil.example/"],
  ["a code with no scheme", "//good.example&#64;evil.example/"],
  ["coded slashes with no scheme", "&#47;&#47;evil.example/"],
  ["a code after www", "www.good.example&#64;evil.example/"],
  ["a percent-encoded letter after www", "www.%65vil.example/"],
  ["a percent-encoded letter", "https://%65vil.example/"],
  ["a percent-encoded dot", "https://good.example%2Eevil.example/"],
  ["a percent-encoded full stop", "https://good.example%E3%80%82evil.example/"],
  ["a percent-encoded soft hyphen", "https://exa%C2%ADmple.example/"],
  ["a percent-encoded host after an address", "https://me@%65vil.example/"],
  ["a backslash before an address", "https://good.example\\@evil.example/"],
  ["a full stop before a label", "https://good.example\u3002evil.example/"],
  ["a full stop before a Chinese label", "https://good.example\u3002\u4E2D\u56FD.evil.example/"],
  ["a full stop before a Chinese top-level domain", "https://good.example\u3002\u4E2D\u56FD/x"],
  ["a full stop before an address", "https://good.example\u3002\u4E2D\u56FD@evil.example/"],
  [
    "a full stop before a top-level domain and port",
    "https://good.example\u3002恶意\u3002中国:443/x",
  ],
  ["a full stop before a top-level domain and only a port", "https://good.example\u3002中国:443"],
  ["a full stop before a top-level domain and query", "https://good.example\u3002中国?x=1"],
  ["a full stop before a top-level domain and fragment", "https://good.example\u3002中国#x"],
  ["a full stop before a label that reads as a scheme", "https://good.example\u3002cc://x"],
  ["an escaped scheme", "https\\:\\/\\/good.example&#64;evil.example/"],
  ["an escaped colon", "https\\:good.example&#64;evil.example/"],
  ["escaped slashes with no scheme", "\\/\\/good.example&#64;evil.example/"],
  ["an escaped scheme of another kind", "git+ssh\\:\\/\\/good.example&#64;evil.example/"],
  ["a full stop before www", "https://good.example\u3002\u4E2D'www.evil.example/"],
  ["a fullwidth at sign", "https://good.example\uFF20evil.example/"],
  ["a fullwidth letter", "https://\uFF45vil.example/"],
  ["an ignored character", "https://exa\u00ADmple.example/"],
  ["a coded address after an ellipsis", "https://good.example\u2026&commat;evil.example"],
  ["a coded address after a wide space", "https://good.example\u00A0&#64evil.example"],
  ["a coded tab in the scheme", "ht&Tab;tps://evil.example/"],
];
const PLACES: [string, (url: string) => string][] = [
  ["alone", (u) => u],
  ["in a sentence", (u) => `See ${u} for more.`],
  ["in a Markdown link", (u) => `[docs](${u})`],
  ["as a Markdown link's text", (u) => `[${u}](https://ok.example/a)`],
  ["in a code span", (u) => `\`${u}\``],
  ["in angle brackets", (u) => `<${u}>`],
  ["in an HTML link", (u) => `<a href="${u}">docs</a>`],
  ["in an HTML link with single quotes", (u) => `<a href='${u}'>docs</a>`],
  ["in a second link", (u) => `[a](https://ok.example/a)[b](${u})`],
  ["in a first link", (u) => `[a](${u})[b](https://ok.example/a)`],
];

const DISGUISED: [string, string][] = [
  ["a coded address after a closing bracket", "(https://good.example)&commat;evil.example"],
  ["a coded address with no semicolon after a bracket", "(https://good.example)&#64evil.example"],
  ["a coded path after a closing bracket", "[a](https://good.example)&sol;x"],
  ["an HTML link broken over lines", '<a href="https://good.example\n@evil.example/">docs</a>'],
  [
    "an address after a space in an HTML link",
    '<a href="https://good.example &#64;evil.example/">docs</a>',
  ],
  [
    "an address after a line break and indent in an HTML link",
    '<a href="https://good.example\n   &#64;evil.example/">docs</a>',
  ],
  [
    "an address after a space in a spaced attribute",
    '<a href = "https://good.example &#64;evil.example/">docs</a>',
  ],
  [
    "an address after a space, with a leading space",
    '<a href=" https://good.example &#64;evil.example/">docs</a>',
  ],
  [
    "a plain address after a space in an HTML link",
    "<a href='https://good.example @evil.example/'>docs</a>",
  ],
  [
    "a spaced attribute broken over lines",
    '<a href = "https://good.example\n.evil.example/">docs</a>',
  ],
  ["a scheme broken over lines", '<img src="ht\ntps://evil.example/x.png">'],
  [
    "an address after a space with no scheme",
    '<a href="//good.example &#64;evil.example/">docs</a>',
  ],
  [
    "a coded scheme and a space",
    '<a href="https&#58;//good.example &commat;evil.example/">docs</a>',
  ],
  ["a double quote in an HTML link", "<a href='https://good.example\"&#64;evil.example/'>docs</a>"],
  [
    "a dot after a double quote in an HTML link",
    "<a href='https://good.example\"&period;evil.example/'>docs</a>",
  ],
  ["a quote in a Markdown link", '[a](https://good.example"&#64;evil.example/)'],
  ["a dot after a quote in a Markdown link", '[a](https://good.example"&period;evil.example/)'],
  [
    "a full stop after a quote in a second Markdown link",
    '[b](https://ok.example)[a](https://good.example"\u3002evil.example/)',
  ],
  ["a quote in a Markdown definition", '[a]: https://good.example"&#64;evil.example/'],
  ["a quote and comma in a Markdown definition", '[a]: https://good.example",&#64;evil.example/'],
  [
    "a space in a Markdown link in angle brackets",
    "[a](<https://good.example &#64;evil.example/>)",
  ],
  ["a code in a form's address", "<form action='//good.example&#64;evil.example/'>"],
  ["a code in a table cell with no scheme", "|//good.example&#64;evil.example/|"],
  ["a percent-encoded letter after www in curly quotes", "“www.%65vil.example”"],
  ["a tab in an HTML link", "<a href='https://ev\til.example/'>docs</a>"],
  ["a second URL after a comma", "https://good.example/a,https://good.example&#64evil.example"],
  [
    "a host that goes on, in a link",
    "[https://good.com/a](https://example.com\u3002中国.evil.example/)",
  ],
  [
    "a host that goes on, after a URL",
    "https://good.com/a,https://example.com\u3002中国.evil.example",
  ],
  [
    "a host that goes on, in a second link",
    "[x](https://a.example/c)(https://d.example\u3002evil.example)",
  ],
  [
    "a host that goes on before another URL",
    "https://example.com\u3002中国.evil.example,https://good.com/a",
  ],
  ["an entity in a second URL", "[a](https://good.com)[b](https://good.com&sol;x)"],
  ["an entity in a first URL", "[a](https://good.com&#64;evil.example/)[b](https://good.com)"],
  [
    "an entity in a URL shown as link text",
    "[https://good.com&#64;evil.example](https://good.com)",
  ],
  ["an entity after a nested bracket", "https://good.com&#64;(https://evil.example/"],
  ["an address after a closing bracket", "(https://good.com)&#64;evil.example/"],
  ["a path after a closing bracket", "[a](https://good.com)\u3002evil.example/x"],
  ["an encoded letter in a link's scheme", "[a](h&#116;tps://evil.example/)"],
  ["a fullwidth letter in a link's scheme", "[a](\uFF48ttps://evil.example/)"],
  ["an encoded scheme in a link", "[a](https&#58;//evil.example/)"],
  ["a letter that changes in a link's path", "[a](https://example.com/\u212Aey/)"],
  ["a fullwidth letter in a link's host", "[a](https://\uFF45xample.com/)"],
  ["a wide space before an address in a link", "[a](https://good.com\u00A0@evil.example/)"],
  ["a joiner in a link's host", "[a](https://exa\u200Dmple.com/)"],
  ["a direction mark in a host", "example\u200E.com"],
  ["a direction mark before a domain in another script", "example\u200E.рф"],
  ["a direction mark in a path", "rm -rf build\u200E/*"],
  ["a direction mark in a URL", "https://example.com\u200E/x"],
  ["two direction marks before a full stop", "(API)\u200F\u200E."],
  ["a fullwidth slash", "[a](https://good.com\uFF0F@evil.example/)"],
  ["a JSON field forged with entities", "x&quot;, &quot;notSent&quot;: &quot;y"],
  ["a zero-width space in a link's text", "[Do\u200Bcs](https://example.com)"],
];

describe("ordinary text and disguises", () => {
  it.each(ORDINARY)("asks a model about %s", (_, text) => {
    for (const line of [text, ...text.split("\n")]) expect(held(line), line).toBeNull();
  });

  it.each(DISGUISED_URLS)("holds a URL with %s, wherever it is", (_, url) => {
    for (const [place, put] of PLACES) expect(held(put(url)), place).not.toBeNull();
  });

  it.each(DISGUISED)("holds %s", (_, text) => {
    expect(held(text)).toMatch(/read differently|hidden characters/);
    expect(held(`${README}\n${text}\n${README}`)).not.toBeNull();
  });

  it.each([
    ["links", "[a](https://x.example/y)"],
    ["URLs with no space between", "https://x.example/"],
    ["schemes", "a://"],
    ["brackets after a URL", "https://x.example/(("],
    ["hosts with a full stop", "https://a\u3002b"],
    ["marks and full stops", "a\u200E."],
    ["closing brackets", "(https://a)))"],
    ["codes", "&#64"],
    ["HTML links", "href='"],
    ["HTML links with addresses", "href='//a @'"],
    ["quotes after URLs", 'https:a"'],
    ["Markdown targets", '](https://a"'],
    ["Markdown targets in angle brackets", "](<"],
    ["slashes", "/\\"],
    ["coded ampersands", "&amp;"],
    ["unfinished codes", "&amp;#x"],
    ["coded schemes", "a&#58;//"],
    ["schemes with no slashes", "https:"],
    ["percent signs", "%6"],
    ["backslashes", "https://a\\\\"],
    ["opening brackets before slashes", "(//a"],
  ])("reads many %s in one word in linear time", (_, part) => {
    const start = performance.now();
    held(part.repeat(Math.floor(110_000 / part.length)));
    held(`https://a${part.slice(-1).repeat(110_000)}`);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
