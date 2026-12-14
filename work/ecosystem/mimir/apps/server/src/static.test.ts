import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTH, makeServer, type TestServer } from "./test-helpers.js";

let dir: string;
let webRoot: string;
const servers: TestServer[] = [];
const serve = (sindriPort?: number): TestServer => {
  const s = makeServer({ webRoot, ...(sindriPort ? { sindriPort } : {}) });
  servers.push(s);
  return s;
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mimir-static-")));
  webRoot = join(dir, "dist");
  mkdirSync(join(webRoot, "assets"), { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>mimir</title>");
  writeFileSync(join(webRoot, "assets", "app.js"), "console.log(1)");
  writeFileSync(join(webRoot, "assets", "app.css"), "body{}");
  writeFileSync(join(webRoot, "logo.svg"), "<svg/>");
  writeFileSync(join(dir, "secret.txt"), "TOP-SECRET");
});
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("web app serving", () => {
  it("serves index.html at / with no-cache", async () => {
    const res = await serve().app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("<title>mimir</title>");
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("serves the configured guide origin on both direct mission links and the app entry", async () => {
    writeFileSync(
      join(webRoot, "index.html"),
      "<!doctype html><html><head></head><body></body></html>",
    );
    const { app } = serve(14310);
    for (const url of ["/missions", "/index.html"]) {
      const get = await app.inject({ method: "GET", url });
      expect(get.body).toContain('name="viking-sindri-origin" content="http://127.0.0.1:14310"');
      const head = await app.inject({ method: "HEAD", url });
      expect(head.body).toBe("");
      expect(Number(head.headers["content-length"])).toBe(Buffer.byteLength(get.body));
    }
  });

  it.each([
    ["/assets/app.js", "text/javascript"],
    ["/assets/app.css", "text/css"],
    ["/logo.svg", "image/svg+xml"],
  ])("serves %s as %s", async (url, type) => {
    const res = await serve().app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain(type);
  });

  it("refuses a path with a malformed percent-encoding instead of serving the app shell", async () => {
    const s = serve();
    // The router rejects it before auth or the static handler see it (their own decode guards
    // are a second line of defence).
    for (const headers of [{}, AUTH]) {
      for (const url of ["/%E0%A4%A", "/%", "/%FF"]) {
        const res = await s.app.inject({ method: "GET", url, headers });
        expect([url, res.statusCode]).toEqual([url, 422]);
        expect(res.body).not.toContain("<title>mimir</title>");
      }
    }
  });

  it("marks hashed assets immutable", async () => {
    const res = await serve().app.inject({ method: "GET", url: "/assets/app.js" });
    expect(res.headers["cache-control"]).toContain("immutable");
  });

  it("falls back to index.html for extensionless client routes", async () => {
    const res = await serve().app.inject({ method: "GET", url: "/missions/msn_123" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<title>mimir</title>");
  });

  it("404s a missing file that has an extension, instead of returning HTML", async () => {
    const res = await serve().app.inject({ method: "GET", url: "/assets/gone.js" });
    expect(res.statusCode).toBe(404);
  });

  it("never lists directories (serves the app shell instead)", async () => {
    const res = await serve().app.inject({ method: "GET", url: "/assets/" });
    expect(res.body).not.toContain("app.js");
    expect(res.body).toContain("<title>mimir</title>");
  });

  it("answers HEAD without a body", async () => {
    const res = await serve().app.inject({ method: "HEAD", url: "/assets/app.js" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("");
  });

  it.each(["/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/%00", "/%zz"])(
    "does not escape the web root via %s",
    async (url) => {
      const res = await serve().app.inject({ method: "GET", url });
      expect(res.body).not.toContain("TOP-SECRET");
    },
  );

  it("does not follow a symlink out of the web root", async () => {
    symlinkSync(join(dir, "secret.txt"), join(webRoot, "leak.txt"));
    const res = await serve().app.inject({ method: "GET", url: "/leak.txt" });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("TOP-SECRET");
  });

  it("leaves the API untouched: /v1 still needs a token and unknown /v1 routes 404 as JSON", async () => {
    const { app } = serve();
    expect((await app.inject({ method: "GET", url: "/v1/missions" })).statusCode).toBe(401);
    const missing = await app.inject({ method: "GET", url: "/v1/nope", headers: AUTH });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("not_found");
    expect((await app.inject({ method: "GET", url: "/v1/health" })).statusCode).toBe(200);
  });

  it("keeps the Host check on static files", async () => {
    const res = await serve().app.inject({
      method: "GET",
      url: "/",
      headers: { host: "evil.example" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("rejects non-GET methods outside the API", async () => {
    const res = await serve().app.inject({ method: "POST", url: "/" });
    expect(res.statusCode).toBe(401);
  });

  // Files are streamed, so the client has the whole (content-length) body before the server ends
  // the response. A close() right then can miss the still-busy connection, which then stays open
  // for the 72 s keep-alive timeout and hangs shutdown.
  it("over a real socket: serves the bytes intact and close() right after does not hang", async () => {
    const big = "x".repeat(256 * 1024);
    writeFileSync(join(webRoot, "assets", "big.js"), big);
    const s = serve();
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = s.app.server.address() as { port: number };
    const page = await fetch(`http://127.0.0.1:${port}/missions/x`);
    expect(await page.text()).toBe("<!doctype html><title>mimir</title>");
    const asset = await fetch(`http://127.0.0.1:${port}/assets/big.js`);
    expect(asset.headers.get("content-length")).toBe(String(big.length));
    expect(await asset.text()).toBe(big);
    await s.app.close();
    expect(s.app.server.listening).toBe(false);
  });

  it("serves nothing when no web root is configured", async () => {
    const s = makeServer();
    servers.push(s);
    expect((await s.app.inject({ method: "GET", url: "/" })).statusCode).toBe(401);
  });
});

describe("web root checks", () => {
  it("refuses a web root without index.html at boot", () => {
    const empty = join(dir, "empty");
    mkdirSync(empty);
    expect(() => makeServer({ webRoot: empty })).toThrow(/has no index.html/);
  });

  it("serves unknown file types as octet-stream and ignores the query string", async () => {
    writeFileSync(join(webRoot, "data.bin"), "\u0000\u0001");
    const { app } = serve();
    const res = await app.inject({ method: "GET", url: "/data.bin?v=3" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    const route = await app.inject({ method: "GET", url: "/missions/m?tab=tasks" });
    expect(route.body).toContain("<title>mimir</title>");
    // An API path with a query string is still never served from the web root.
    const api = await app.inject({ method: "GET", url: "/v1/nope?x=1", headers: AUTH });
    expect(api.statusCode).toBe(404);
  });
});
