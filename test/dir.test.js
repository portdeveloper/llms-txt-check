import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkDir } from "../dist/index.js";

const LONG_MD = "# Doc Page\n\n" + "Real documentation prose for offline validation. ".repeat(5);
const LONG_HTML = "<!DOCTYPE html><html><head><title>Page</title></head><body>" + "content ".repeat(30) + "</body></html>";

test("checkDir validates built static directory offline, catches missing/tiny/html-on-md, respects ignore and external skips", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "llms-dir-test-"));
  try {
    await mkdir(path.join(dir, "docs", "nested"), { recursive: true });
    await writeFile(path.join(dir, "index.html"), LONG_HTML);
    await writeFile(path.join(dir, "docs", "good.md"), LONG_MD);
    await writeFile(path.join(dir, "docs", "nested", "index.html"), LONG_HTML);
    await writeFile(path.join(dir, "docs", "clean.html"), LONG_HTML);
    await writeFile(path.join(dir, "docs", "tiny.md"), "---\nurl: /docs/tiny.md\n---\n");
    await writeFile(path.join(dir, "docs", "shell.md"), LONG_HTML);

    await writeFile(
      path.join(dir, "llms.txt"),
      [
        "# Demo Site",
        "",
        "## Docs",
        "- [Home](https://docs.example.com/): Home",
        "- [Good MD](https://docs.example.com/docs/good.md): ok",
        "- [Nested](https://docs.example.com/docs/nested/): index.html",
        "- [Clean URL](https://docs.example.com/docs/clean): .html fallback",
        "- [Missing](https://docs.example.com/docs/missing.md): 404",
        "- [Tiny](https://docs.example.com/docs/tiny.md): stub",
        "- [Shell](https://docs.example.com/docs/shell.md): html on md",
        "- [Ignored](https://docs.example.com/api/secret): ignored prefix",
        "- [External](https://github.com/org/repo): off-origin",
        "- [Mail](mailto:hi@example.com): email",
      ].join("\n") + "\n"
    );

    const report = await checkDir(dir, {
      ignore: ["https://docs.example.com/api/"],
    });

    assert.equal(report.sourceProblems.length, 0);
    assert.equal(report.totalLinks, 10);
    assert.equal(report.failures.length, 3);

    const byUrl = (u) => report.checked.find((c) => c.url === u);
    assert.deepEqual(byUrl("https://docs.example.com/").problems, []);
    assert.deepEqual(byUrl("https://docs.example.com/docs/good.md").problems, []);
    assert.deepEqual(byUrl("https://docs.example.com/docs/nested/").problems, []);
    assert.deepEqual(byUrl("https://docs.example.com/docs/clean").problems, []);
    assert.deepEqual(byUrl("https://docs.example.com/docs/missing.md").problems, ["file-not-found"]);
    assert.match(byUrl("https://docs.example.com/docs/tiny.md").problems[0], /^near-empty-body/);
    assert.deepEqual(byUrl("https://docs.example.com/docs/shell.md").problems, ["md-url-serves-html"]);
    assert.equal(byUrl("https://docs.example.com/api/secret").skipped, true);
    assert.equal(byUrl("https://docs.example.com/api/secret").skipReason, "ignored");
    assert.equal(byUrl("https://github.com/org/repo").skipped, true);
    assert.equal(byUrl("mailto:hi@example.com").skipped, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkDir handles subpath baseUrl and blocks path traversal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "llms-dir-sub-"));
  try {
    await writeFile(path.join(dir, "guide.md"), LONG_MD);
    await writeFile(
      path.join(dir, "llms.txt"),
      [
        "# Subpath Docs",
        "",
        "## Docs",
        "- [Guide](https://example.com/sub/guide.md)",
        "- [Traversal](/../../etc/passwd)",
      ].join("\n") + "\n"
    );

    const report = await checkDir(dir, { baseUrl: "https://example.com/sub" });
    assert.equal(report.failures.length, 1);
    assert.equal(report.failures[0].url, "/../../etc/passwd");
    assert.deepEqual(report.failures[0].problems, ["file-not-found"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
