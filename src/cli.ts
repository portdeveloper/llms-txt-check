#!/usr/bin/env node
import { readFile, stat } from "node:fs/promises";
import { parse } from "./parse.js";
import { lint } from "./lint.js";
import { checkSite, checkText, type SiteReport } from "./check.js";
import { checkDir } from "./dir.js";

const HELP = `llms-txt-check - validate llms.txt against the site that serves it

Usage:
  llms-txt-check <url>            Fetch <url>/llms.txt (or the .txt URL directly)
                                  and verify every listed URL actually serves content.
  llms-txt-check <dir>            Validate a local build directory offline (pre-deploy CI).
  llms-txt-check <file> --lint    Lint a local llms.txt without network checks.

Options:
  --lint                 Lint only, skip URL fetching
  --dir <path>           Validate a local built site directory offline
  --base-url <url>       Site origin/base URL when using --dir (auto-detected if omitted)
  --ignore <prefix>      Skip URLs starting with <prefix> (repeatable)
  --sample <n>           Check at most n URLs, spread across the file (default: all)
  --concurrency <n>      Parallel requests (default: 8)
  --timeout <ms>         Per-request timeout (default: 15000)
  --retries <n>          Retries on transient network/429/5xx errors (default: 1)
  --json                 Machine-readable output
  --help                 Show this help

Exit codes: 0 healthy, 1 problems found, 2 usage or fetch error.`;

interface Args {
  target?: string;
  dir?: string;
  baseUrl?: string;
  ignore: string[];
  lintOnly: boolean;
  json: boolean;
  sample?: number;
  concurrency?: number;
  timeoutMs?: number;
  retries?: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { lintOnly: false, json: false, ignore: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      console.log(HELP);
      process.exit(0);
    } else if (arg === "--lint") args.lintOnly = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--dir") args.dir = argv[++i];
    else if (arg === "--base-url") args.baseUrl = argv[++i];
    else if (arg === "--ignore") {
      const val = argv[++i];
      if (val) args.ignore.push(val);
    } else if (arg === "--sample") args.sample = Number(argv[++i]);
    else if (arg === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (arg === "--timeout") args.timeoutMs = Number(argv[++i]);
    else if (arg === "--retries") args.retries = Number(argv[++i]);
    else if (!arg.startsWith("-") && !args.target) args.target = arg;
    else {
      console.error(`Unknown argument: ${arg}\n\n${HELP}`);
      process.exit(2);
    }
  }
  return args;
}

function printReport(report: SiteReport, json: boolean): number {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`llms.txt: ${report.source}`);
    if (report.sourceProblems.length > 0) {
      for (const p of report.sourceProblems) console.log(`  ✗ ${p}`);
      return 1;
    }
    const skippedCount = report.checked.filter((r) => r.skipped).length;
    const skippedNote = skippedCount > 0 ? `, ${skippedCount} skipped` : "";
    console.log(
      `  ${report.totalLinks} links listed, ${report.checked.length} checked${skippedNote}`
    );
    for (const issue of report.lint) {
      const mark = issue.severity === "error" ? "✗" : "⚠";
      const at = issue.line ? ` (line ${issue.line})` : "";
      console.log(`  ${mark} lint/${issue.rule}${at}: ${issue.message}`);
    }
    for (const fail of report.failures) {
      console.log(`  ✗ ${fail.url} -> ${fail.problems.join("; ")}`);
    }
    if (report.failures.length === 0) {
      console.log("  ✓ all checked URLs serve content");
    }
  }
  const hasLintErrors = report.lint.some((i) => i.severity === "error");
  return report.failures.length > 0 ||
    report.sourceProblems.length > 0 ||
    hasLintErrors
    ? 1
    : 0;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.target && !args.dir) {
    console.error(HELP);
    return 2;
  }

  if (args.dir) {
    const report = await checkDir(args.dir, {
      baseUrl: args.baseUrl,
      ignore: args.ignore,
    });
    return printReport(report, args.json);
  }

  const target = args.target!;
  const isUrl = /^https?:\/\//.test(target);

  if (!isUrl && !args.lintOnly && (await isDirectory(target))) {
    const report = await checkDir(target, {
      baseUrl: args.baseUrl,
      ignore: args.ignore,
    });
    return printReport(report, args.json);
  }

  if (args.lintOnly) {
    const text = isUrl
      ? await (await fetch(target)).text()
      : await readFile(target, "utf-8");
    const doc = parse(text);
    const issues = lint(doc);
    if (args.json) {
      console.log(JSON.stringify({ lint: issues }, null, 2));
    } else {
      for (const issue of issues) {
        const at = issue.line ? ` (line ${issue.line})` : "";
        console.log(`${issue.severity} ${issue.rule}${at}: ${issue.message}`);
      }
      if (issues.length === 0) console.log("✓ no lint issues");
    }
    return issues.some((i) => i.severity === "error") ? 1 : 0;
  }

  const options = {
    sample: args.sample,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
    retries: args.retries,
    ignore: args.ignore,
  };
  const report = isUrl
    ? await checkSite(target, options)
    : await checkText(await readFile(target, "utf-8"), target, options);
  return printReport(report, args.json);
}

// Set exitCode instead of calling process.exit(), which can truncate
// large piped stdout (e.g. --json reports) before it flushes.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
);
