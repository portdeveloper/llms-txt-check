import type { LlmsTxtDocument, LlmsTxtLink } from "./parse.js";
import { links, parse } from "./parse.js";
import { lint, type LintIssue } from "./lint.js";

export interface CheckOptions {
  /** Max concurrent requests. Default 8. */
  concurrency?: number;
  /** Per-request timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Check at most this many URLs, spread across the file. Default: all. */
  sample?: number;
  userAgent?: string;
  /** Bodies smaller than this (in bytes, after trim) are flagged near-empty. Default 100. */
  minBodyBytes?: number;
  /** Retries on transient errors (network/timeout, 429, 5xx). Default 1. */
  retries?: number;
  /** Base retry delay in ms. Default 1000. */
  retryDelayMs?: number;
  /** URL prefixes to skip during fetching. */
  ignore?: string[];
}

export interface UrlResult {
  url: string;
  title: string;
  line: number;
  status: number | null;
  contentType: string;
  bytes: number;
  /** Final URL after redirects when different from `url`. */
  finalUrl?: string;
  /** True when the URL was intentionally skipped (e.g. mailto:, MCP endpoint). */
  skipped?: boolean;
  /** Explanation when `skipped` is true. */
  skipReason?: string;
  /** Empty when the URL is healthy or intentionally skipped. */
  problems: string[];
}

export interface SiteReport {
  source: string;
  sourceStatus: number | null;
  sourceProblems: string[];
  doc: LlmsTxtDocument | null;
  lint: LintIssue[];
  totalLinks: number;
  checked: UrlResult[];
  failures: UrlResult[];
}

const DEFAULT_UA =
  "llms-txt-check/0.2 (+https://github.com/portdeveloper/llms-txt-check)";
const BODY_CAP = 200_000;
const MAX_RETRY_AFTER_MS = 5_000;

interface FetchResult {
  status: number | null;
  contentType: string;
  body: Uint8Array;
  /** URL after following redirects. */
  finalUrl: string;
  retryAfterMs?: number;
  error?: string;
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

async function fetchUrl(
  url: string,
  timeoutMs: number,
  userAgent: string
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": userAgent, Accept: "*/*" },
      redirect: "follow",
      signal: controller.signal,
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      body: buf.slice(0, BODY_CAP),
      finalUrl: res.url || url,
      retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
    };
  } catch (err) {
    return {
      status: null,
      contentType: "",
      body: new Uint8Array(),
      finalUrl: url,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function isTransient(res: FetchResult): boolean {
  if (res.status === null) return true;
  if (res.status === 429) return true;
  return res.status >= 500 && res.status <= 599;
}

async function fetchWithRetry(
  url: string,
  timeoutMs: number,
  userAgent: string,
  retries: number,
  retryDelayMs: number
): Promise<FetchResult> {
  let res = await fetchUrl(url, timeoutMs, userAgent);
  for (let attempt = 0; attempt < retries && isTransient(res); attempt++) {
    const delay = res.retryAfterMs ?? retryDelayMs * (attempt + 1);
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    res = await fetchUrl(url, timeoutMs, userAgent);
  }
  return res;
}

function bodyText(body: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(body);
}

function looksLikeHtmlShell(body: Uint8Array): boolean {
  const head = bodyText(body.slice(0, 256)).trimStart().toLowerCase();
  return head.startsWith("<!doctype") || head.startsWith("<html");
}

/** Non-HTTP URI schemes (mailto:, tel:, javascript:, etc.) that cannot be fetched as web docs. */
export function isNonHttpScheme(url: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) && !/^https?:\/\//i.test(url);
}

/**
 * Streamable HTTP / SSE MCP server endpoints intentionally respond with
 * 401 (auth required), 405 (POST-only), or 406 (Accept negotiation) to plain GETs.
 */
export function isMcpEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.hostname.toLowerCase().startsWith("mcp.") ||
      /\/mcp(?:\/|$)/i.test(u.pathname)
    );
  } catch {
    return false;
  }
}

/**
 * GitHub/GitLab web viewer `blob` URLs (e.g. github.com/org/repo/blob/main/README.md)
 * intentionally render an HTML page even when the path ends with `.md`.
 */
export function isCodeHostBlobUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host === "github.com" || host === "www.github.com") {
      return /^\/[^/]+\/[^/]+\/blob\//.test(u.pathname);
    }
    if (host === "gitlab.com" || host === "www.gitlab.com") {
      return /\/-\/blob\//.test(u.pathname);
    }
    return false;
  } catch {
    return false;
  }
}

function urlPathnameEndsWithMd(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".md");
  } catch {
    return url.toLowerCase().endsWith(".md");
  }
}

function classify(
  link: LlmsTxtLink,
  res: FetchResult,
  minBodyBytes: number
): UrlResult {
  const problems: string[] = [];
  const trimmedBytes = bodyText(res.body).trim().length;
  let skipped: boolean | undefined;
  let skipReason: string | undefined;

  if (
    res.status !== null &&
    (res.status === 401 || res.status === 405 || res.status === 406) &&
    isMcpEndpoint(link.url)
  ) {
    skipped = true;
    skipReason = `mcp-endpoint (http-${res.status})`;
  } else if (res.status === null) {
    problems.push(`fetch-error: ${res.error}`);
  } else if (res.status !== 200) {
    problems.push(`http-${res.status}`);
  } else if (trimmedBytes === 0) {
    problems.push("zero-byte-body");
  } else if (trimmedBytes < minBodyBytes) {
    problems.push(`near-empty-body (${trimmedBytes} bytes)`);
  } else if (
    urlPathnameEndsWithMd(link.url) &&
    looksLikeHtmlShell(res.body) &&
    !isCodeHostBlobUrl(link.url)
  ) {
    problems.push("md-url-serves-html");
  }

  const result: UrlResult = {
    url: link.url,
    title: link.title,
    line: link.line,
    status: res.status,
    contentType: res.contentType,
    bytes: res.body.length,
    problems,
  };
  if (res.finalUrl && res.finalUrl !== link.url) {
    result.finalUrl = res.finalUrl;
  }
  if (skipped) {
    result.skipped = true;
    result.skipReason = skipReason;
  }
  return result;
}

async function pool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await worker(items[index] as T);
      }
    }
  );
  await Promise.all(runners);
  return results;
}

function sampleLinks(all: LlmsTxtLink[], sample?: number): LlmsTxtLink[] {
  if (!sample || sample >= all.length) return all;
  const step = all.length / sample;
  const picked: LlmsTxtLink[] = [];
  for (let i = 0; i < sample; i++) {
    picked.push(all[Math.floor(i * step)] as LlmsTxtLink);
  }
  return picked;
}

/** Resolve a user-supplied target to the llms.txt URL to fetch. */
export function resolveSource(target: string): string {
  const url = new URL(target);
  if (url.pathname.endsWith(".txt")) return url.toString();
  const base = url.pathname.replace(/\/$/, "");
  url.pathname = `${base}/llms.txt`;
  return url.toString();
}

export async function checkText(
  text: string,
  source: string,
  options: CheckOptions = {}
): Promise<SiteReport> {
  const doc = parse(text);
  const all = links(doc);
  const picked = sampleLinks(all, options.sample);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const userAgent = options.userAgent ?? DEFAULT_UA;
  const minBodyBytes = options.minBodyBytes ?? 100;
  const retries = options.retries ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 1_000;
  const ignore = options.ignore ?? [];

  const checked = await pool(picked, options.concurrency ?? 8, async (link) => {
    if (ignore.some((prefix) => link.url.startsWith(prefix))) {
      return {
        url: link.url,
        title: link.title,
        line: link.line,
        status: null,
        contentType: "",
        bytes: 0,
        skipped: true,
        skipReason: "ignored",
        problems: [],
      };
    }

    if (isNonHttpScheme(link.url)) {
      const scheme = link.url.slice(0, link.url.indexOf(":") + 1).toLowerCase();
      return {
        url: link.url,
        title: link.title,
        line: link.line,
        status: null,
        contentType: "",
        bytes: 0,
        skipped: true,
        skipReason: `non-http-scheme (${scheme})`,
        problems: [],
      };
    }

    let target = link;
    if (!/^https?:\/\//i.test(link.url)) {
      try {
        target = { ...link, url: new URL(link.url, source).toString() };
      } catch {
        // Unresolvable stays as-is and surfaces as a fetch-error.
      }
    }
    if (ignore.some((prefix) => target.url.startsWith(prefix))) {
      return {
        url: target.url,
        title: target.title,
        line: target.line,
        status: null,
        contentType: "",
        bytes: 0,
        skipped: true,
        skipReason: "ignored",
        problems: [],
      };
    }
    return classify(
      target,
      await fetchWithRetry(
        target.url,
        timeoutMs,
        userAgent,
        retries,
        retryDelayMs
      ),
      minBodyBytes
    );
  });

  return {
    source,
    sourceStatus: 200,
    sourceProblems: [],
    doc,
    lint: lint(doc, { origin: originOf(source) }),
    totalLinks: all.length,
    checked,
    failures: checked.filter((r) => r.problems.length > 0),
  };
}

export async function checkSite(
  target: string,
  options: CheckOptions = {}
): Promise<SiteReport> {
  const source = resolveSource(target);
  const res = await fetchWithRetry(
    source,
    options.timeoutMs ?? 15_000,
    options.userAgent ?? DEFAULT_UA,
    options.retries ?? 1,
    options.retryDelayMs ?? 1_000
  );

  const sourceProblems: string[] = [];
  if (res.status === null) sourceProblems.push(`fetch-error: ${res.error}`);
  else if (res.status !== 200) sourceProblems.push(`http-${res.status}`);
  else if (bodyText(res.body).trim().length === 0)
    sourceProblems.push("zero-byte-body");
  else if (looksLikeHtmlShell(res.body))
    sourceProblems.push("serves-html-not-markdown");

  if (sourceProblems.length > 0) {
    return {
      source,
      sourceStatus: res.status,
      sourceProblems,
      doc: null,
      lint: [],
      totalLinks: 0,
      checked: [],
      failures: [],
    };
  }

  // Lint against the post-redirect origin so a domain migration
  // (bun.sh -> bun.com) doesn't flag every link as off-origin.
  const report = await checkText(bodyText(res.body), res.finalUrl, options);
  report.source = source;
  report.sourceStatus = res.status;
  return report;
}

function originOf(source: string): string | undefined {
  try {
    return new URL(source).origin;
  } catch {
    return undefined;
  }
}
