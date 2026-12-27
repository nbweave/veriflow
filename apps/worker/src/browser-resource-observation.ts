/**
 * Root3498 M2: passive, value-free subresource outcomes and page readiness for the private browser stop bundle.
 *
 * Diagnostic only. The observer adds page event listeners (request, response, requestfinished, requestfailed, pageerror,
 * console) and removes them on detach; it never routes, aborts, continues, fulfils, navigates, evaluates or issues a request, and every
 * listener swallows its own errors, so it can never change a run's result. URLs are read in Node only to classify the
 * origin and are never kept: the block holds closed classes, booleans and bounded counts only (no URL, host, path,
 * header, status code, error text, console text or page text).
 *
 * Requests are counted from the moment the observer is attached (the start of the withPage callback, on a fresh page), by
 * resource type x origin class x outcome (status class, failure class, or still pending). A request that failed after a
 * response (Chromium aborts a non-2XX stylesheet, for example) keeps its status class as the outcome with its failure class;
 * one that failed before any response is FAILED with its failure class. consoleErrors counts every console message of type
 * "error", including the browser's own "Failed to load resource" lines. "currentDocument" counts only the
 * requests that started at or after the latest main-frame navigation request, so the login page's own assets do not hide
 * what the page at capture loaded.
 */
import type { Page } from "playwright";

export const BROWSER_RESOURCE_OBSERVATION_SCHEMA = "browser-resource-observation/v1";
export const RESOURCE_TYPES = ["document", "stylesheet", "image", "media", "font", "script", "texttrack", "xhr", "fetch", "eventsource", "websocket", "manifest", "other"] as const;
export const RESOURCE_ORIGIN_CLASSES = ["SAME_ORIGIN", "CROSS_ORIGIN", "NON_NETWORK"] as const;
export const RESOURCE_OUTCOMES = ["1XX", "2XX", "3XX", "4XX", "5XX", "OTHER_STATUS", "NO_STATUS", "FAILED", "PENDING"] as const;
export const RESOURCE_FAILURE_CLASSES = ["BLOCKED_BY_CLIENT", "BLOCKED_BY_RESPONSE", "ABORTED", "DNS", "PROXY_OR_TUNNEL", "CONNECTION", "TIMEOUT", "TLS", "GENERIC", "OTHER"] as const;
export const READY_STATES = ["LOADING", "INTERACTIVE", "COMPLETE", "OTHER"] as const;
export const FONTS_STATUSES = ["LOADING", "LOADED", "UNAVAILABLE"] as const;
export const SINCE_DCL_BUCKETS = ["NOT_REACHED", "LT_500MS", "LT_2S", "LT_5S", "LT_15S", "GE_15S", "UNAVAILABLE"] as const;
export const READINESS_STATUSES = ["READ", "READ_INVALID", "READ_FAILED", "DEADLINE", "PAGE_CLOSED", "NOT_ATTEMPTED"] as const;
export const RESOURCE_MAX_ROWS = 64;
export const RESOURCE_MAX_COUNT = 1_000_000;
const MAX_TRACKED = 5_000;
const MAX_SHEETS = 10_000;

type ResourceType = typeof RESOURCE_TYPES[number];
type OriginClass = typeof RESOURCE_ORIGIN_CLASSES[number];
type Outcome = typeof RESOURCE_OUTCOMES[number];
type FailureClass = typeof RESOURCE_FAILURE_CLASSES[number];
export type ResourceRow = Readonly<{ resourceType: ResourceType; origin: OriginClass; outcome: Outcome; failureClass: FailureClass | null; count: number }>;
export type ResourceRowSet = Readonly<{ rows: ReadonlyArray<ResourceRow>; rowsTruncated: boolean }>;
export type PageReadiness = Readonly<{
  status: typeof READINESS_STATUSES[number];
  readyState: typeof READY_STATES[number] | null; styleSheets: number | null; stylesheetLinks: number | null; stylesheetLinksSettled: number | null;
  fontsStatus: typeof FONTS_STATUSES[number] | null; titlePresent: boolean | null; sinceDomContentLoaded: typeof SINCE_DCL_BUCKETS[number] | null;
}>;
export type BrowserResourceObservation = Readonly<{
  schema: typeof BROWSER_RESOURCE_OBSERVATION_SCHEMA;
  observedFrom: "CALLBACK_START";
  requests: Readonly<{ all: ResourceRowSet; currentDocument: ResourceRowSet; untracked: number }>;
  mainFrameNavigations: number; pageErrors: number; consoleErrors: number; listenerErrors: number;
  readiness: PageReadiness;
}>;

const clampCount = (value: number) => Math.min(Math.max(0, Math.trunc(value)), RESOURCE_MAX_COUNT);

export function resourceTypeClass(value: unknown): ResourceType {
  return typeof value === "string" && (RESOURCE_TYPES as readonly string[]).includes(value) ? value as ResourceType : "other";
}

export function resourceOriginClass(href: unknown, canonicalOrigin: string): OriginClass {
  try {
    const url = new URL(String(href));
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return "NON_NETWORK";
    return url.origin === canonicalOrigin ? "SAME_ORIGIN" : "CROSS_ORIGIN";
  } catch { return "NON_NETWORK"; }
}

export function resourceStatusClass(status: unknown): Outcome {
  if (!Number.isInteger(status)) return "NO_STATUS";
  const s = status as number;
  return s >= 100 && s <= 199 ? "1XX" : s <= 299 && s >= 200 ? "2XX" : s >= 300 && s <= 399 ? "3XX" : s >= 400 && s <= 499 ? "4XX" : s >= 500 && s <= 599 ? "5XX" : "OTHER_STATUS";
}

/** A fixed mapping of Chromium net error names; the error text itself is never kept. */
export function resourceFailureClass(errorText: unknown): FailureClass {
  const name = typeof errorText === "string" ? /\bERR_[A-Z0-9_]+\b/u.exec(errorText)?.[0] ?? "" : "";
  if (name === "ERR_BLOCKED_BY_CLIENT") return "BLOCKED_BY_CLIENT";
  if (["ERR_BLOCKED_BY_RESPONSE", "ERR_BLOCKED_BY_ORB", "ERR_BLOCKED_BY_CSP"].includes(name)) return "BLOCKED_BY_RESPONSE";
  if (name === "ERR_ABORTED") return "ABORTED";
  if (["ERR_NAME_NOT_RESOLVED", "ERR_NAME_RESOLUTION_FAILED"].includes(name)) return "DNS";
  if (name === "ERR_TUNNEL_CONNECTION_FAILED" || name.startsWith("ERR_PROXY_")) return "PROXY_OR_TUNNEL";
  if (["ERR_TIMED_OUT", "ERR_CONNECTION_TIMED_OUT"].includes(name)) return "TIMEOUT";
  if (["ERR_CONNECTION_REFUSED", "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_FAILED", "ERR_ADDRESS_UNREACHABLE", "ERR_EMPTY_RESPONSE", "ERR_NETWORK_CHANGED"].includes(name)) return "CONNECTION";
  if (name.startsWith("ERR_CERT_") || name.startsWith("ERR_SSL_")) return "TLS";
  if (name === "ERR_FAILED") return "GENERIC";
  return "OTHER";
}

type Entry = { resourceType: ResourceType; origin: OriginClass; epoch: number; status: unknown };

export type BrowserResourceObserver = {
  /** A value-free snapshot of the counts so far, with the given readiness. Never throws. */
  observation: (readiness: PageReadiness) => BrowserResourceObservation;
  detach: () => void;
};

/** Attaches the passive listeners. Never throws: a page that cannot take listeners gives an observer with zero counts. */
export function attachBrowserResourceObserver(page: Page | null | undefined, canonicalOrigin: string): BrowserResourceObserver {
  const pending = new Map<unknown, Entry>();
  const all = new Map<string, number>(); const current = new Map<string, number>();
  let epoch = 0; let untracked = 0; let navigations = 0; let pageErrors = 0; let consoleErrors = 0; let listenerErrors = 0;
  const bump = (target: Map<string, number>, key: string) => target.set(key, Math.min((target.get(key) ?? 0) + 1, RESOURCE_MAX_COUNT));
  const settle = (entry: Entry, outcome: Outcome, failure: FailureClass | null) => {
    const key = [entry.resourceType, entry.origin, outcome, failure ?? ""].join("|");
    bump(all, key); if (entry.epoch === epoch) bump(current, key);
  };
  const guard = <A extends unknown[]>(handler: (...args: A) => void) => (...args: A) => {
    try { handler(...args); } catch { listenerErrors = Math.min(listenerErrors + 1, RESOURCE_MAX_COUNT); }
  };
  const mainFrameOf = (request: any) => { try { return request.frame() === page!.mainFrame(); } catch { return false; } };
  const handlers: Array<[string, (...args: any[]) => void]> = [
    ["request", guard((request: any) => {
      // A main-frame navigation request starts a new "current document": its counts restart (late settles of older requests are excluded).
      if (request.isNavigationRequest() && mainFrameOf(request)) { epoch += 1; current.clear(); navigations = Math.min(navigations + 1, RESOURCE_MAX_COUNT); }
      if (pending.size >= MAX_TRACKED) { untracked = Math.min(untracked + 1, RESOURCE_MAX_COUNT); return; }
      pending.set(request, { resourceType: resourceTypeClass(request.resourceType()), origin: resourceOriginClass(request.url(), canonicalOrigin), epoch, status: null });
    })],
    ["response", guard((response: any) => { const entry = pending.get(response.request()); if (entry) entry.status = response.status(); })],
    ["requestfinished", guard((request: any) => {
      const entry = pending.get(request); if (!entry) return;
      pending.delete(request); settle(entry, resourceStatusClass(entry.status), null);
    })],
    ["requestfailed", guard((request: any) => {
      const entry = pending.get(request); if (!entry) return;
      pending.delete(request);
      let errorText: unknown = null; try { errorText = request.failure()?.errorText; } catch { /* class OTHER */ }
      // After a response the status class stays the outcome (with the failure class); before any response it is FAILED.
      settle(entry, Number.isInteger(entry.status) ? resourceStatusClass(entry.status) : "FAILED", resourceFailureClass(errorText));
    })],
    ["pageerror", guard(() => { pageErrors = Math.min(pageErrors + 1, RESOURCE_MAX_COUNT); })],
    ["console", guard((message: any) => { if (message.type() === "error") consoleErrors = Math.min(consoleErrors + 1, RESOURCE_MAX_COUNT); })],
  ];
  const attached: Array<[string, (...args: any[]) => void]> = [];
  for (const [event, handler] of handlers) {
    try { (page as any).on(event, handler); attached.push([event, handler]); } catch { listenerErrors = Math.min(listenerErrors + 1, RESOURCE_MAX_COUNT); }
  }
  const rowsOf = (counts: Map<string, number>, pendingOnly: (entry: Entry) => boolean): ResourceRowSet => {
    const merged = new Map(counts);
    for (const entry of pending.values()) if (pendingOnly(entry)) bump(merged, [entry.resourceType, entry.origin, "PENDING", ""].join("|"));
    const rows = [...merged.entries()].map(([key, count]) => {
      const [resourceType, origin, outcome, failure] = key.split("|");
      return Object.freeze({ resourceType: resourceType as ResourceType, origin: origin as OriginClass, outcome: outcome as Outcome, failureClass: (failure || null) as FailureClass | null, count: clampCount(count) });
    }).sort(compareRows);
    return Object.freeze({ rows: Object.freeze(rows.slice(0, RESOURCE_MAX_ROWS)), rowsTruncated: rows.length > RESOURCE_MAX_ROWS });
  };
  return {
    observation: (readiness) => {
      try {
        return Object.freeze({
          schema: BROWSER_RESOURCE_OBSERVATION_SCHEMA, observedFrom: "CALLBACK_START" as const,
          requests: Object.freeze({ all: rowsOf(all, () => true), currentDocument: rowsOf(current, (entry) => entry.epoch === epoch), untracked: clampCount(untracked) }),
          mainFrameNavigations: clampCount(navigations), pageErrors: clampCount(pageErrors), consoleErrors: clampCount(consoleErrors), listenerErrors: clampCount(listenerErrors),
          readiness,
        });
      } catch {
        const empty = Object.freeze({ rows: Object.freeze([]), rowsTruncated: true });
        return Object.freeze({ schema: BROWSER_RESOURCE_OBSERVATION_SCHEMA, observedFrom: "CALLBACK_START" as const, requests: Object.freeze({ all: empty, currentDocument: empty, untracked: 0 }),
          mainFrameNavigations: 0, pageErrors: 0, consoleErrors: 0, listenerErrors: clampCount(listenerErrors + 1), readiness });
      }
    },
    detach: () => {
      for (const [event, handler] of attached.splice(0)) { try { (page as any).off(event, handler); } catch { /* best effort */ } }
    },
  };
}

function compareRows(a: ResourceRow, b: ResourceRow) {
  const key = (row: ResourceRow) => [RESOURCE_TYPES.indexOf(row.resourceType), RESOURCE_ORIGIN_CLASSES.indexOf(row.origin), RESOURCE_OUTCOMES.indexOf(row.outcome),
    row.failureClass === null ? -1 : RESOURCE_FAILURE_CLASSES.indexOf(row.failureClass)];
  const ka = key(a); const kb = key(b);
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
  return 0;
}

/** Raw in-page readiness read. Self-contained (serialized into the page); returns numbers, short state strings and booleans. */
export function readPageReadiness() {
  const out: { readyState: unknown; styleSheets: unknown; stylesheetLinks: unknown; stylesheetLinksSettled: unknown; fontsStatus: unknown; titlePresent: unknown; dclEnd: unknown; now: unknown } =
    { readyState: null, styleSheets: null, stylesheetLinks: null, stylesheetLinksSettled: null, fontsStatus: null, titlePresent: null, dclEnd: null, now: null };
  try { out.readyState = String(document.readyState).slice(0, 16); } catch { /* unavailable */ }
  try { out.styleSheets = document.styleSheets.length; } catch { /* unavailable */ }
  try {
    const links = Array.from(document.querySelectorAll("link")).filter((link) => /(^|\s)stylesheet(\s|$)/i.test(link.getAttribute("rel") || ""));
    out.stylesheetLinks = links.length;
    // A link's sheet object exists once its load finished, successfully or not (Chromium also gives a failed load an empty
    // sheet); null means still loading. Success or failure itself is in the stylesheet request rows.
    out.stylesheetLinksSettled = links.filter((link) => { try { return (link as HTMLLinkElement).sheet !== null; } catch { return false; } }).length;
  } catch { /* unavailable */ }
  try { out.fontsStatus = document.fonts ? String(document.fonts.status).slice(0, 16) : null; } catch { /* unavailable */ }
  try { out.titlePresent = String(document.title || "").trim().length > 0; } catch { /* unavailable */ }
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    out.dclEnd = nav ? nav.domContentLoadedEventEnd : null; out.now = performance.now();
  } catch { /* unavailable */ }
  return out;
}

/** Projects an untrusted raw read onto the closed readiness facts (anything unexpected becomes a closed class or null). */
export function pageReadinessFrom(status: PageReadiness["status"], raw: unknown): PageReadiness {
  const none = { readyState: null, styleSheets: null, stylesheetLinks: null, stylesheetLinksSettled: null, fontsStatus: null, titlePresent: null, sinceDomContentLoaded: null };
  if (status !== "READ") return Object.freeze({ status: (READINESS_STATUSES as readonly string[]).includes(status) ? status : "READ_FAILED", ...none });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Object.freeze({ status: "READ_INVALID", ...none });
  const r = raw as Record<string, unknown>;
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? Math.min(value as number, MAX_SHEETS) : null;
  const readyState = r.readyState === "loading" ? "LOADING" : r.readyState === "interactive" ? "INTERACTIVE" : r.readyState === "complete" ? "COMPLETE" : r.readyState === null ? null : "OTHER";
  const fontsStatus = r.fontsStatus === "loading" ? "LOADING" : r.fontsStatus === "loaded" ? "LOADED" : "UNAVAILABLE";
  const links = count(r.stylesheetLinks); const loaded = count(r.stylesheetLinksSettled);
  let since: typeof SINCE_DCL_BUCKETS[number] = "UNAVAILABLE";
  if (typeof r.dclEnd === "number" && Number.isFinite(r.dclEnd) && typeof r.now === "number" && Number.isFinite(r.now)) {
    const elapsed = r.now - r.dclEnd;
    since = r.dclEnd <= 0 ? "NOT_REACHED" : elapsed < 0 ? "UNAVAILABLE" : elapsed < 500 ? "LT_500MS" : elapsed < 2_000 ? "LT_2S" : elapsed < 5_000 ? "LT_5S" : elapsed < 15_000 ? "LT_15S" : "GE_15S";
  }
  return Object.freeze({ status: "READ", readyState, styleSheets: count(r.styleSheets), stylesheetLinks: links,
    stylesheetLinksSettled: links === null || loaded === null || loaded > links ? null : loaded, fontsStatus, titlePresent: typeof r.titlePresent === "boolean" ? r.titlePresent : null,
    sinceDomContentLoaded: since });
}

const keysOf = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort().join(",") : null);
const countOk = (v: unknown, max = RESOURCE_MAX_COUNT) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= max;

/** Closed validator of BrowserResourceObservation (the stop bundle keeps the block only when this accepts it). */
export function validateBrowserResourceObservation(value: unknown): boolean {
  if (keysOf(value) !== "consoleErrors,listenerErrors,mainFrameNavigations,observedFrom,pageErrors,readiness,requests,schema") return false;
  const v = value as BrowserResourceObservation;
  if (v.schema !== BROWSER_RESOURCE_OBSERVATION_SCHEMA || v.observedFrom !== "CALLBACK_START"
    || ![v.mainFrameNavigations, v.pageErrors, v.consoleErrors, v.listenerErrors].every((n) => countOk(n))) return false;
  if (keysOf(v.requests) !== "all,currentDocument,untracked" || !countOk(v.requests.untracked)) return false;
  for (const set of [v.requests.all, v.requests.currentDocument]) {
    if (keysOf(set) !== "rows,rowsTruncated" || typeof set.rowsTruncated !== "boolean" || !Array.isArray(set.rows) || set.rows.length > RESOURCE_MAX_ROWS) return false;
    let previous: ResourceRow | null = null;
    for (const row of set.rows) {
      if (keysOf(row) !== "count,failureClass,origin,outcome,resourceType" || !(RESOURCE_TYPES as readonly string[]).includes(row.resourceType)
        || !(RESOURCE_ORIGIN_CLASSES as readonly string[]).includes(row.origin) || !(RESOURCE_OUTCOMES as readonly string[]).includes(row.outcome)
        || (row.outcome === "FAILED" ? !(RESOURCE_FAILURE_CLASSES as readonly string[]).includes(row.failureClass as string)
          : row.outcome === "PENDING" || row.outcome === "NO_STATUS" ? row.failureClass !== null
          : !(row.failureClass === null || (RESOURCE_FAILURE_CLASSES as readonly string[]).includes(row.failureClass)))
        || !countOk(row.count) || row.count === 0) return false;
      if (previous && compareRows(previous, row) >= 0) return false;   // sorted, one row per key
      previous = row;
    }
  }
  const r = v.readiness;
  if (keysOf(r) !== "fontsStatus,readyState,sinceDomContentLoaded,status,styleSheets,stylesheetLinks,stylesheetLinksSettled,titlePresent"
    || !(READINESS_STATUSES as readonly string[]).includes(r.status)) return false;
  const facts = [r.readyState, r.styleSheets, r.stylesheetLinks, r.stylesheetLinksSettled, r.fontsStatus, r.titlePresent, r.sinceDomContentLoaded];
  if (r.status !== "READ") return facts.every((f) => f === null);
  const nullableCount = (n: unknown) => n === null || countOk(n, MAX_SHEETS);
  return (r.readyState === null || (READY_STATES as readonly string[]).includes(r.readyState))
    && nullableCount(r.styleSheets) && nullableCount(r.stylesheetLinks) && nullableCount(r.stylesheetLinksSettled)
    && (r.stylesheetLinksSettled === null || (r.stylesheetLinks !== null && r.stylesheetLinksSettled <= r.stylesheetLinks))
    && (FONTS_STATUSES as readonly string[]).includes(r.fontsStatus as string)
    && (r.titlePresent === null || typeof r.titlePresent === "boolean")
    && (SINCE_DCL_BUCKETS as readonly string[]).includes(r.sinceDomContentLoaded as string);
}
