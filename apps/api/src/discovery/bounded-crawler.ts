import { isDiscoveryAbortError, throwIfDiscoveryAborted, type SafeDiscoveryHttpResponse } from "./safe-discovery-http";
import { normalizeDiscoveryUrl, robotsTxtDisallows } from "./discovery-filter";

export interface BoundedCrawlerResult {
  urls: string[];
  fetchedPages: number;
  errors: string[];
  cancelled: boolean;
}

export async function crawlDiscoverySeeds(input: {
  seeds: string[];
  maxDepth: number;
  maxPagesPerDomain: number;
  maxUrls: number;
  delayMs: number;
  timeoutMs: number;
  respectRobots: boolean;
}, dependencies: {
  fetchText: (url: string, timeoutMs: number, maxBytes: number, signal?: AbortSignal) => Promise<SafeDiscoveryHttpResponse>;
  isCancelled?: () => Promise<boolean>;
  sleep?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
}): Promise<BoundedCrawlerResult> {
  const maxDepth = bounded(input.maxDepth, 0, 3);
  const maxPagesPerDomain = bounded(input.maxPagesPerDomain, 1, 100);
  const maxUrls = bounded(input.maxUrls, 1, 500);
  const delayMs = bounded(input.delayMs, 0, 10_000);
  const sleep = dependencies.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const queue: Array<{ url: string; depth: number; origin: string; domain: string }> = [];
  const queued = new Set<string>();
  const pagesByDomain = new Map<string, number>();
  const robotsByOrigin = new Map<string, string | null>();
  const lastFetchByOrigin = new Map<string, number>();
  const urls: string[] = [];
  const errors: string[] = [];
  let fetchedPages = 0;

  for (const seed of input.seeds) enqueue(seed, 0, undefined);

  while (queue.length && urls.length < maxUrls) {
    if (await cancellationObserved()) return { urls, fetchedPages, errors, cancelled: true };
    const item = queue.shift()!;
    const domainPages = pagesByDomain.get(item.domain) ?? 0;
    if (domainPages >= maxPagesPerDomain) continue;

    try {
      if (input.respectRobots && await disallowedByRobots(item.url, item.origin)) continue;
      const lastFetch = lastFetchByOrigin.get(item.origin) ?? 0;
      const remainingDelay = Math.max(0, delayMs - (Date.now() - lastFetch));
      if (remainingDelay > 0) await abortableSleep(remainingDelay, sleep, dependencies.signal);
      if (await cancellationObserved()) return { urls, fetchedPages, errors, cancelled: true };

      const response = await dependencies.fetchText(item.url, input.timeoutMs, 800_000, dependencies.signal);
      lastFetchByOrigin.set(item.origin, Date.now());
      fetchedPages += 1;
      pagesByDomain.set(item.domain, domainPages + 1);
      if (response.status < 200 || response.status >= 300) continue;
      const contentType = header(response.headers, "content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) continue;
      urls.push(item.url);
      if (item.depth >= maxDepth) continue;
      for (const link of extractSameOriginLinks(response.body, response.url, item.origin)) {
        enqueue(link, item.depth + 1, item.origin);
        if (queued.size >= maxUrls * 5) break;
      }
    } catch (error) {
      if (dependencies.signal?.aborted || isDiscoveryAbortError(error)) {
        return { urls, fetchedPages, errors, cancelled: true };
      }
      errors.push(safeCrawlerError(error));
    }
  }

  return { urls, fetchedPages, errors: Array.from(new Set(errors)).slice(0, 50), cancelled: false };

  function enqueue(raw: string, depth: number, requiredOrigin: string | undefined) {
    try {
      const normalized = normalizeDiscoveryUrl(raw);
      const parsed = new URL(normalized.url);
      if (requiredOrigin && parsed.origin !== requiredOrigin) return;
      if (queued.has(normalized.url)) return;
      queued.add(normalized.url);
      queue.push({ url: normalized.url, depth, origin: parsed.origin, domain: normalized.domain });
    } catch {
      // Invalid/private URLs are excluded before any network request.
    }
  }

  async function disallowedByRobots(url: string, origin: string) {
    if (!robotsByOrigin.has(origin)) {
      try {
        const response = await dependencies.fetchText(new URL("/robots.txt", origin).toString(), input.timeoutMs, 256_000, dependencies.signal);
        // A missing robots file allows crawling; temporary/provider errors do
        // not, so a crawler never expands while policy availability is unclear.
        robotsByOrigin.set(origin, response.status === 404 || response.status === 410 ? "" : response.status >= 200 && response.status < 300 ? response.body : null);
      } catch (error) {
        if (dependencies.signal?.aborted || isDiscoveryAbortError(error)) throw error;
        robotsByOrigin.set(origin, null);
      }
    }
    const robots = robotsByOrigin.get(origin);
    return robots === null || (robots ? robotsTxtDisallows(robots, url, "VeriFlowCrawler") : false);
  }

  async function cancellationObserved() {
    if (dependencies.signal?.aborted) return true;
    return Boolean(await dependencies.isCancelled?.());
  }
}

async function abortableSleep(milliseconds: number, sleep: (milliseconds: number) => Promise<void>, signal?: AbortSignal) {
  throwIfDiscoveryAborted(signal);
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      sleep(milliseconds),
      ...(signal ? [new Promise<never>((_, reject) => {
        onAbort = () => {
          const error = new Error("discovery_run_cancelled");
          error.name = "AbortError";
          reject(error);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      })] : [])
    ]);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function extractSameOriginLinks(html: string, pageUrl: string, origin: string): string[] {
  const links: string[] = [];
  const expression = /\bhref\s*=\s*(["'])(.*?)\1/gi;
  for (const match of html.matchAll(expression)) {
    try {
      const url = new URL(match[2].replace(/&amp;/gi, "&"), pageUrl);
      if (url.origin === origin && (url.protocol === "http:" || url.protocol === "https:")) links.push(url.toString());
    } catch {
      // Ignore malformed page links.
    }
  }
  return Array.from(new Set(links));
}

function header(headers: Record<string, string | string[] | undefined>, name: string) {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function bounded(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.floor(Number(value) || 0)));
}

function safeCrawlerError(error: unknown) {
  const message = error instanceof Error ? error.message : "crawler_request_failed";
  return /^[a-z0-9_:-]{1,120}$/i.test(message) ? message : "crawler_request_failed";
}
