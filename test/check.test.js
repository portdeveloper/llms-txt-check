import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  checkText,
  checkSite,
  isNonHttpScheme,
  isMcpEndpoint,
  isCodeHostBlobUrl,
} from "../dist/index.js";

const LONG_MD = "# Doc Page\n\n" + "Enough real markdown content for testing. ".repeat(6);
const HTML_SHELL = "<!DOCTYPE html><html><head><title>App</title></head><body>" + "x".repeat(200) + "</body></html>";

let server;
let baseUrl;
let flakyHits = 0;
let rateLimitHits = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/llms.txt") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        [
          "# Demo Docs",
          "",
          "## Docs",
          `- [Good](${baseUrl}/good.md): ok`,
          `- [Contact](mailto:hi@example.com): email`,
          `- [MCP 405](${baseUrl}/mcp): streamable http`,
          `- [MCP 406](${baseUrl}/api/mcp): accept header`,
          `- [MCP 401](${baseUrl}/docs/mcp/admin): auth required`,
          `- [Flaky](${baseUrl}/flaky.md): transient 503`,
          `- [Rate Limited](${baseUrl}/ratelimit.md): transient 429`,
        ].join("\n") + "\n"
      );
      return;
    }
    if (url === "/good.md") {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end(LONG_MD);
      return;
    }
    if (url === "/missing.md") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }
    if (url === "/html.md") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(HTML_SHELL);
      return;
    }
    if (url === "/empty.md") {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end("   ");
      return;
    }
    if (url === "/tiny.md") {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end("# hi");
      return;
    }
    if (url === "/mcp") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end('{"error":"Method Not Allowed"}');
      return;
    }
    if (url === "/api/mcp") {
      res.writeHead(406, { "content-type": "application/json" });
      res.end('{"error":"Not Acceptable"}');
      return;
    }
    if (url === "/docs/mcp/admin") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"error":"Unauthorized"}');
      return;
    }
    if (url === "/mcp/dead") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }
    if (url === "/flaky.md") {
      flakyHits++;
      if (flakyHits === 1) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("Service Unavailable");
        return;
      }
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end(LONG_MD);
      return;
    }
    if (url === "/ratelimit.md") {
      rateLimitHits++;
      if (rateLimitHits === 1) {
        res.writeHead(429, { "retry-after": "0" });
        res.end("Too Many Requests");
        return;
      }
      res.writeHead(200, { "content-type": "text/markdown" });
      res.end(LONG_MD);
      return;
    }
    if (url === "/always503.md") {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("Down");
      return;
    }
    if (url === "/old-redirect") {
      res.writeHead(302, { location: `${baseUrl}/good.md` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test("URL classification helpers", () => {
  assert.equal(isNonHttpScheme("mailto:sales@example.com"), true);
  assert.equal(isNonHttpScheme("tel:+1234567890"), true);
  assert.equal(isNonHttpScheme("https://example.com/a"), false);
  assert.equal(isNonHttpScheme("/docs/a"), false);

  assert.equal(isMcpEndpoint("https://nuxt.com/mcp"), true);
  assert.equal(isMcpEndpoint("https://nuxt.com/mcp/admin"), true);
  assert.equal(isMcpEndpoint("https://clickhouse.com/docs/mcp"), true);
  assert.equal(isMcpEndpoint("https://mcp.supabase.com/mcp"), true);
  assert.equal(isMcpEndpoint("https://mcp.clickhouse.cloud/clickstack"), true);
  assert.equal(isMcpEndpoint("https://example.com/docs/mcp-guide"), false);

  assert.equal(isCodeHostBlobUrl("https://github.com/clerk/clerk-sdk-python/blob/main/README.md"), true);
  assert.equal(isCodeHostBlobUrl("https://gitlab.com/group/proj/-/blob/main/README.md"), true);
  assert.equal(isCodeHostBlobUrl("https://raw.githubusercontent.com/org/repo/main/README.md"), false);
  assert.equal(isCodeHostBlobUrl("https://docs.example.com/guide.md"), false);
});

test("checkSite skips mailto, tolerates MCP 401/405/406, and retries transient 503/429", async () => {
  flakyHits = 0;
  rateLimitHits = 0;
  const report = await checkSite(baseUrl, { retries: 1, retryDelayMs: 10 });
  assert.equal(report.sourceProblems.length, 0);
  assert.equal(report.failures.length, 0);
  assert.equal(flakyHits, 2);
  assert.equal(rateLimitHits, 2);

  const mailto = report.checked.find((c) => c.url === "mailto:hi@example.com");
  assert.equal(mailto.skipped, true);
  assert.match(mailto.skipReason, /non-http-scheme/);

  const mcp405 = report.checked.find((c) => c.url.endsWith("/mcp"));
  assert.equal(mcp405.skipped, true);
  assert.equal(mcp405.skipReason, "mcp-endpoint (http-405)");
});

test("checkText still catches real 404s (including dead MCP 404), HTML on .md, empty, tiny, persistent 503, and records finalUrl", async () => {
  const md = [
    "# Demo",
    "",
    "## Checks",
    `- [Missing](${baseUrl}/missing.md)`,
    `- [Dead MCP](${baseUrl}/mcp/dead)`,
    `- [HTML on MD](${baseUrl}/html.md)`,
    `- [Empty](${baseUrl}/empty.md)`,
    `- [Tiny](${baseUrl}/tiny.md)`,
    `- [Always 503](${baseUrl}/always503.md)`,
    `- [Redirect](${baseUrl}/old-redirect)`,
  ].join("\n") + "\n";

  const report = await checkText(md, `${baseUrl}/llms.txt`, {
    retries: 1,
    retryDelayMs: 10,
  });

  const byUrl = (suffix) => report.checked.find((c) => c.url.endsWith(suffix));
  assert.deepEqual(byUrl("/missing.md").problems, ["http-404"]);
  assert.deepEqual(byUrl("/mcp/dead").problems, ["http-404"]);
  assert.deepEqual(byUrl("/html.md").problems, ["md-url-serves-html"]);
  assert.deepEqual(byUrl("/empty.md").problems, ["zero-byte-body"]);
  assert.match(byUrl("/tiny.md").problems[0], /^near-empty-body/);
  assert.deepEqual(byUrl("/always503.md").problems, ["http-503"]);
  assert.deepEqual(byUrl("/old-redirect").problems, []);
  assert.equal(byUrl("/old-redirect").finalUrl, `${baseUrl}/good.md`);
  assert.equal(report.failures.length, 6);
});

test("checkText skips URLs matching ignore prefixes without failing", async () => {
  const md = [
    "# Demo",
    "",
    "## Checks",
    `- [Good](${baseUrl}/good.md)`,
    `- [Missing Ignored](${baseUrl}/missing.md)`,
  ].join("\n") + "\n";

  const report = await checkText(md, `${baseUrl}/llms.txt`, {
    ignore: [`${baseUrl}/missing`],
    retries: 0,
  });
  assert.equal(report.failures.length, 0);
  const ignored = report.checked.find((c) => c.url.endsWith("/missing.md"));
  assert.equal(ignored.skipped, true);
  assert.equal(ignored.skipReason, "ignored");
});
