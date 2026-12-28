import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { links, parse } from "./parse.js";
import { lint } from "./lint.js";
import {
  isNonHttpScheme,
  type SiteReport,
  type UrlResult,
} from "./check.js";

export interface CheckDirOptions {
  /** Site origin to map absolute URLs in llms.txt to local files (auto-detected if omitted). */
  baseUrl?: string;
  /** Path to llms.txt relative to `dir`. Default: "llms.txt". */
  llmsFile?: string;
  /** Bodies smaller than this (in bytes, after trim) are flagged near-empty. Default: 100. */
  minBodyBytes?: number;
  /** URL prefixes to skip. */
  ignore?: string[];
}

function looksLikeHtml(text: string): boolean {
  const head = text.slice(0, 256).trimStart().toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html");
}

function inferOrigin(urls: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const raw of urls) {
    if (!/^https?:\/\//i.test(raw)) continue;
    try {
      const origin = new URL(raw).origin;
      counts.set(origin, (counts.get(origin) ?? 0) + 1);
    } catch {
      // Ignore unparseable URLs
    }
  }
  let best: string | undefined;
  let bestCount = 0;
  for (const [origin, count] of counts) {
    if (count > bestCount) {
      best = origin;
      bestCount = count;
    }
  }
  return best;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function resolveLocalFile(
  rootDir: string,
  urlPath: string
): Promise<string | null> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    decoded = urlPath;
  }
  const clean = decoded.replace(/^\/+/, "");
  const rootResolved = path.resolve(rootDir);

  const candidates: string[] = [];
  if (clean === "") {
    candidates.push(path.join(rootResolved, "index.html"));
  } else if (clean.endsWith("/")) {
    candidates.push(path.join(rootResolved, clean, "index.html"));
  } else {
    candidates.push(path.join(rootResolved, clean));
    candidates.push(path.join(rootResolved, clean, "index.html"));
    if (!path.extname(clean)) {
      candidates.push(path.join(rootResolved, `${clean}.html`));
    }
  }

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (
      resolved !== rootResolved &&
      !resolved.startsWith(rootResolved + path.sep)
    ) {
      continue;
    }
    if (await isFile(resolved)) return resolved;
  }
  return null;
}

/**
 * Validate a built static site directory offline (pre-deploy CI check).
 * Reads `<dir>/llms.txt` and verifies every on-origin/relative link exists on disk,
 * is non-empty, and doesn't serve an HTML shell for a `.md` URL.
 */
export async function checkDir(
  dir: string,
  options: CheckDirOptions = {}
): Promise<SiteReport> {
  const rootDir = path.resolve(dir);
  const llmsPath = path.join(rootDir, options.llmsFile ?? "llms.txt");
  const minBodyBytes = options.minBodyBytes ?? 100;
  const ignore = options.ignore ?? [];

  let text: string;
  try {
    text = await readFile(llmsPath, "utf-8");
  } catch {
    return {
      source: llmsPath,
      sourceStatus: 404,
      sourceProblems: ["file-not-found"],
      doc: null,
      lint: [],
      totalLinks: 0,
      checked: [],
      failures: [],
    };
  }

  const sourceProblems: string[] = [];
  if (text.trim().length === 0) sourceProblems.push("zero-byte-body");
  else if (looksLikeHtml(text)) sourceProblems.push("serves-html-not-markdown");

  if (sourceProblems.length > 0) {
    return {
      source: llmsPath,
      sourceStatus: 200,
      sourceProblems,
      doc: null,
      lint: [],
      totalLinks: 0,
      checked: [],
      failures: [],
    };
  }

  const doc = parse(text);
  const all = links(doc);
  let baseOrigin: string | undefined;
  let basePathPrefix = "";
  if (options.baseUrl) {
    const u = new URL(options.baseUrl);
    baseOrigin = u.origin;
    basePathPrefix = u.pathname.replace(/\/$/, "");
  } else {
    baseOrigin = inferOrigin(all.map((l) => l.url));
  }

  const checked: UrlResult[] = [];
  for (const link of all) {
    if (ignore.some((prefix) => link.url.startsWith(prefix))) {
      checked.push({
        url: link.url,
        title: link.title,
        line: link.line,
        status: null,
        contentType: "",
        bytes: 0,
        skipped: true,
        skipReason: "ignored",
        problems: [],
      });
      continue;
    }

    if (isNonHttpScheme(link.url)) {
      const scheme = link.url.slice(0, link.url.indexOf(":") + 1).toLowerCase();
      checked.push({
        url: link.url,
        title: link.title,
        line: link.line,
        status: null,
        contentType: "",
        bytes: 0,
        skipped: true,
        skipReason: `non-http-scheme (${scheme})`,
        problems: [],
      });
      continue;
    }

    let urlPath: string;
    if (/^https?:\/\//i.test(link.url)) {
      let parsed: URL;
      try {
        parsed = new URL(link.url);
      } catch {
        checked.push({
          url: link.url,
          title: link.title,
          line: link.line,
          status: null,
          contentType: "",
          bytes: 0,
          problems: ["invalid-url"],
        });
        continue;
      }
      if (baseOrigin && parsed.origin !== baseOrigin) {
        checked.push({
          url: link.url,
          title: link.title,
          line: link.line,
          status: null,
          contentType: "",
          bytes: 0,
          skipped: true,
          skipReason: "external-url (dir mode)",
          problems: [],
        });
        continue;
      }
      urlPath = parsed.pathname;
      if (basePathPrefix && urlPath.startsWith(basePathPrefix + "/")) {
        urlPath = urlPath.slice(basePathPrefix.length);
      } else if (basePathPrefix && urlPath === basePathPrefix) {
        urlPath = "/";
      }
    } else {
      urlPath = link.url.split(/[?#]/)[0] ?? "";
    }

    const found = await resolveLocalFile(rootDir, urlPath);
    if (!found) {
      checked.push({
        url: link.url,
        title: link.title,
        line: link.line,
        status: 404,
        contentType: "",
        bytes: 0,
        problems: ["file-not-found"],
      });
      continue;
    }

    const raw = await readFile(found);
    const content = raw.toString("utf-8");
    const trimmedBytes = content.trim().length;
    const problems: string[] = [];

    if (trimmedBytes === 0) {
      problems.push("zero-byte-body");
    } else if (trimmedBytes < minBodyBytes) {
      problems.push(`near-empty-body (${trimmedBytes} bytes)`);
    } else if (urlPath.toLowerCase().endsWith(".md") && looksLikeHtml(content)) {
      problems.push("md-url-serves-html");
    }

    checked.push({
      url: link.url,
      title: link.title,
      line: link.line,
      status: 200,
      contentType: found.endsWith(".html") ? "text/html" : "text/markdown",
      bytes: raw.length,
      problems,
    });
  }

  return {
    source: llmsPath,
    sourceStatus: 200,
    sourceProblems: [],
    doc,
    lint: lint(doc, { origin: baseOrigin }),
    totalLinks: all.length,
    checked,
    failures: checked.filter((r) => r.problems.length > 0),
  };
}
