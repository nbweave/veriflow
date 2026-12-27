import { lookup } from "node:dns/promises";
import { request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isPublicAddress, type HostResolver, type ResolvedAddress } from "./browser-network-policy";
import { canonicalFixturePinDecision, type CanonicalControlledFixture } from "./canonical-controlled-fixture";

const ROBOTS_USER_AGENT = "VeriFlowCrawler/1.0";
const ROBOTS_MAX_BYTES = 256_000;
const ROBOTS_MAX_REDIRECTS = 3;
const ROBOTS_MAX_RULES = 1_024;
const ROBOTS_MAX_PATTERN_LENGTH = 1_024;
const ROBOTS_MAX_WILDCARDS = 32;
const PREFLIGHT_STEP_TIMEOUT_MS = 5_000;
const ROBOTS_AVAILABILITY_TIMEOUT_MS = 1_500;
const ROBOTS_UNAVAILABLE_CACHE_MS = 60_000;

export interface BrowserExecutionPreflight {
  assertAllowed(targetUrl: string, deadlineAt: number, signal?: AbortSignal): Promise<void>;
}

export type BrowserExecutionPreflightHop = Readonly<{
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}>;

export type BrowserExecutionPreflightTransport = (input: Readonly<{
  url: URL;
  address: ResolvedAddress;
  timeoutMs: number;
  maxBytes: number;
  headers: Record<string, string>;
  signal?: AbortSignal;
}>) => Promise<BrowserExecutionPreflightHop>;

export type BrowserExecutionPreflightDependencies = Readonly<{
  resolveHost?: HostResolver;
  fetchHop?: BrowserExecutionPreflightTransport;
  now?: () => number;
  controlledFixture?: CanonicalControlledFixture;
}>;

export class BrowserExecutionPreflightError extends Error {
  constructor(
    readonly failureCode: "POLICY_REJECTED" | "ROBOTS_BLOCKED",
    message: string
  ) {
    super(message);
  }
}

export class BrowserExecutionPreflightTransientError extends Error {
  override readonly name = "BrowserExecutionPreflightTransientError";
}

export class BrowserExecutionPreflightDeadlineError extends Error {
  override readonly name = "BrowserExecutionPreflightDeadlineError";
  constructor() { super("BROWSER_EXECUTION_PREFLIGHT_DEADLINE"); }
}

export function browserExecutionPreflightDiagnosticCode(error: BrowserExecutionPreflightError) {
  const code = /^[A-Z0-9_]{1,128}$/u.test(error.message) ? error.message.toLowerCase() : null;
  return code && SAFE_BROWSER_PREFLIGHT_DIAGNOSTIC_CODES.has(code)
    ? code
    : error.failureCode.toLowerCase();
}

export function isPermanentBrowserExecutionPreflightError(error: BrowserExecutionPreflightError) {
  return error.failureCode === "ROBOTS_BLOCKED"
    || PERMANENT_BROWSER_POLICY_CODES.has(browserExecutionPreflightDiagnosticCode(error));
}

/**
 * Worker preflight remains fail-closed for unsafe network state and an
 * explicit robots denial. Missing or temporarily unavailable robots policy is
 * advisory for an already-authorized execution and cannot block the domain.
 */
export class ProductionBrowserExecutionPreflight implements BrowserExecutionPreflight {
  private readonly resolveHost: HostResolver;
  private readonly fetchHop: BrowserExecutionPreflightTransport;
  private readonly now: () => number;
  private readonly controlledFixture?: CanonicalControlledFixture;
  private readonly unavailableRobotsUntil = new Map<string, number>();

  constructor(dependencies: BrowserExecutionPreflightDependencies = {}) {
    this.resolveHost = dependencies.resolveHost ?? resolveAll;
    this.fetchHop = dependencies.fetchHop ?? fetchPinnedHop;
    this.now = dependencies.now ?? Date.now;
    this.controlledFixture = dependencies.controlledFixture;
  }

  async assertAllowed(targetValue: string, deadlineAt: number, signal?: AbortSignal) {
    try {
      const target = parseTarget(targetValue);
      await this.resolvePublic(target.hostname, deadlineAt, signal);
      const robots = await this.optionalRobots(target, deadlineAt, signal);
      if (robotsTxtDisallows(robots, target, ROBOTS_USER_AGENT)) {
        throw new BrowserExecutionPreflightError("ROBOTS_BLOCKED", "ROBOTS_BLOCKED");
      }
      // Re-resolve after robots to close the obvious DNS-rebinding window.
      // BrowserPool's safe egress proxy resolves and pins once more when the
      // actual target connection is opened.
      await this.resolvePublic(target.hostname, deadlineAt, signal);
    } catch (error) {
      if (error instanceof BrowserExecutionPreflightError) throw error;
      if (error instanceof BrowserExecutionPreflightDeadlineError) throw error;
      if (signal?.aborted || this.now() >= deadlineAt) throw error;
      throw new BrowserExecutionPreflightError("POLICY_REJECTED", safeReason(error));
    }
  }

  private async optionalRobots(target: URL, deadlineAt: number, signal?: AbortSignal) {
    if ((this.unavailableRobotsUntil.get(target.origin) ?? 0) > this.now()) return "";
    try {
      const robots = await this.fetchRobots(target, deadlineAt, signal);
      if (robots === null) this.unavailableRobotsUntil.set(target.origin, this.now() + ROBOTS_UNAVAILABLE_CACHE_MS);
      return robots ?? "";
    } catch (error) {
      if (error instanceof BrowserExecutionPreflightDeadlineError || signal?.aborted || this.now() >= deadlineAt || isPermanentRobotsPolicyFailure(error)) throw error;
      this.unavailableRobotsUntil.set(target.origin, this.now() + ROBOTS_UNAVAILABLE_CACHE_MS);
      return "";
    }
  }

  private async fetchRobots(target: URL, deadlineAt: number, signal?: AbortSignal) {
    let current = new URL("/robots.txt", target.origin);
    for (let redirects = 0; redirects <= ROBOTS_MAX_REDIRECTS; redirects += 1) {
      const addresses = await this.resolvePublic(current.hostname, deadlineAt, signal);
      const timeout = this.stepTimeout(deadlineAt, ROBOTS_AVAILABILITY_TIMEOUT_MS);
      const response = await bounded(
        this.fetchHop({
          url: current,
          address: addresses[0]!,
          timeoutMs: timeout.timeoutMs,
          maxBytes: ROBOTS_MAX_BYTES,
          headers: {
            accept: "text/plain,*/*;q=0.1",
            "accept-encoding": "identity",
            "user-agent": ROBOTS_USER_AGENT
          },
          signal
        }),
        timeout.timeoutMs,
        signal,
        timeout.error,
      );
      const location = headerValue(response.headers, "location");
      if (isRedirect(response.status) && location) {
        if (redirects === ROBOTS_MAX_REDIRECTS) throw new Error("ROBOTS_REDIRECT_LIMIT_EXCEEDED");
        const next = parseTarget(new URL(location, current).toString());
        if (next.origin !== target.origin) throw new Error("ROBOTS_REDIRECT_OUTSIDE_ORIGIN");
        current = next;
        continue;
      }
      if (response.status < 200 || response.status >= 300) return null;
      const contentEncoding = headerValue(response.headers, "content-encoding")?.trim().toLowerCase();
      if (contentEncoding && contentEncoding !== "identity") throw new Error("ROBOTS_CONTENT_ENCODING_UNSUPPORTED");
      if (Buffer.byteLength(response.body, "utf8") > ROBOTS_MAX_BYTES) throw new Error("ROBOTS_RESPONSE_TOO_LARGE");
      return response.body;
    }
    throw new Error("ROBOTS_REDIRECT_LIMIT_EXCEEDED");
  }

  private async resolvePublic(hostnameValue: string, deadlineAt: number, signal?: AbortSignal) {
    const hostname = hostnameValue.toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
    const literalFamily = isIP(hostname);
    const addresses = literalFamily
      ? [{ address: hostname, family: literalFamily }]
      : await this.boundedStep(this.resolveHost(hostname), deadlineAt, signal);
    const pinDecision = canonicalFixturePinDecision(hostname, addresses, this.controlledFixture);
    if (pinDecision === "pin") {
      return [{ address: this.controlledFixture!.ipv4, family: 4 }];
    }
    if (pinDecision === "deny" || !addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
      throw new Error("BROWSER_EXECUTION_DNS_NOT_PUBLIC");
    }
    return addresses;
  }

  private boundedStep<T>(promise: Promise<T>, deadlineAt: number, signal?: AbortSignal) {
    const timeout = this.stepTimeout(deadlineAt, PREFLIGHT_STEP_TIMEOUT_MS);
    return bounded(promise, timeout.timeoutMs, signal, timeout.error);
  }

  private stepTimeout(deadlineAt: number, maximumMs: number) {
    const remaining = deadlineAt - this.now();
    if (remaining <= 0) throw new BrowserExecutionPreflightDeadlineError();
    return remaining <= maximumMs
      ? { timeoutMs: remaining, error: new BrowserExecutionPreflightDeadlineError() }
      : { timeoutMs: maximumMs, error: new Error("BROWSER_EXECUTION_PREFLIGHT_TIMEOUT") };
  }
}

function isPermanentRobotsPolicyFailure(error: unknown) {
  return PERMANENT_BROWSER_POLICY_CODES.has(safeReason(error).toLowerCase());
}

async function resolveAll(hostname: string): Promise<ResolvedAddress[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

function parseTarget(input: string) {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("BROWSER_EXECUTION_TARGET_INVALID");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443") {
    throw new Error("BROWSER_EXECUTION_TARGET_INVALID");
  }
  return url;
}

function fetchPinnedHop(input: Parameters<BrowserExecutionPreflightTransport>[0]): Promise<BrowserExecutionPreflightHop> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let request: ClientRequest;
    let response: IncomingMessage | undefined;
    let absoluteTimeout: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (absoluteTimeout) clearTimeout(absoluteTimeout);
      input.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      response?.destroy();
      request?.destroy();
      reject(error);
    };
    const onAbort = () => fail(new Error("BROWSER_EXECUTION_PREFLIGHT_ABORTED"));
    const options: RequestOptions = {
      method: "GET",
      headers: input.headers,
      lookup: (_hostname, lookupOptions, callback) => {
        if (typeof lookupOptions === "object" && lookupOptions.all) {
          callback(null, [{ address: input.address.address, family: input.address.family }]);
        } else {
          callback(null, input.address.address, input.address.family);
        }
      }
    };
    const implementation = (input.url.protocol === "https:" ? httpsRequest : httpRequest) as unknown as (
      url: URL,
      options: RequestOptions,
      callback: (incoming: IncomingMessage) => void
    ) => ClientRequest;
    request = implementation(input.url, options, (incoming) => {
      response = incoming;
      const status = incoming.statusCode ?? 0;
      const location = headerValue(incoming.headers, "location");
      if (isRedirect(status) && location) {
        settled = true;
        cleanup();
        incoming.destroy();
        resolve({ status, headers: incoming.headers, body: "" });
        return;
      }
      void readBoundedBody(incoming, input.maxBytes, input.signal).then((body) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ status, headers: incoming.headers, body });
      }, fail);
    });
    input.signal?.addEventListener("abort", onAbort, { once: true });
    request.setTimeout(input.timeoutMs, () => fail(new Error("BROWSER_EXECUTION_PREFLIGHT_TIMEOUT")));
    request.once("error", (error) => fail(error));
    absoluteTimeout = setTimeout(() => fail(new Error("BROWSER_EXECUTION_PREFLIGHT_TIMEOUT")), input.timeoutMs);
    if (input.signal?.aborted) onAbort();
    else request.end();
  });
}

function readBoundedBody(stream: IncomingMessage, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const contentLength = Number(headerValue(stream.headers, "content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    stream.destroy();
    return Promise.reject(new Error("ROBOTS_RESPONSE_TOO_LARGE"));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(error);
    };
    const onAbort = () => fail(new Error("BROWSER_EXECUTION_PREFLIGHT_ABORTED"));
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += value.length;
      if (size > maxBytes) return fail(new Error("ROBOTS_RESPONSE_TOO_LARGE"));
      chunks.push(value);
    });
    stream.once("end", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, size).toString("utf8"));
    });
    stream.once("aborted", () => fail(new Error("ROBOTS_RESPONSE_ABORTED")));
    stream.once("error", (error) => fail(error));
    if (signal?.aborted) onAbort();
  });
}

function robotsTxtDisallows(text: string, target: URL, userAgent: string) {
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; pattern: string }> }> = [];
  let group: { agents: string[]; rules: Array<{ allow: boolean; pattern: string }> } | undefined;
  let ruleCount = 0;
  for (const raw of text.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const line = raw.replace(/#.*/u, "").trim();
    if (line.length > ROBOTS_MAX_PATTERN_LENGTH + 32) throw new Error("ROBOTS_RULE_TOO_LARGE");
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "user-agent") {
      if (!group || group.rules.length) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      if (value) group.agents.push(value.toLowerCase());
    } else if (group && (key === "allow" || key === "disallow") && (key === "allow" || value)) {
      ruleCount += 1;
      if (ruleCount > ROBOTS_MAX_RULES || value.length > ROBOTS_MAX_PATTERN_LENGTH || (value.match(/\*/gu)?.length ?? 0) > ROBOTS_MAX_WILDCARDS) {
        throw new Error("ROBOTS_RULE_LIMIT_EXCEEDED");
      }
      group.rules.push({ allow: key === "allow", pattern: value });
    }
  }
  const normalizedAgent = userAgent.toLowerCase();
  const ranked = groups.map((candidate) => ({
    group: candidate,
    rank: Math.max(-1, ...candidate.agents.map((agent) => agent === "*" ? 0 : normalizedAgent.includes(agent) ? agent.length : -1))
  })).filter((candidate) => candidate.rank >= 0);
  if (!ranked.length) return false;
  const bestRank = Math.max(...ranked.map((candidate) => candidate.rank));
  const path = `${target.pathname}${target.search}`;
  const match = ranked.filter((candidate) => candidate.rank === bestRank)
    .flatMap((candidate) => candidate.group.rules)
    .filter((rule) => rule.pattern && robotsPatternMatches(rule.pattern, path))
    .sort((left, right) => robotsSpecificity(right.pattern) - robotsSpecificity(left.pattern) || Number(right.allow) - Number(left.allow))[0];
  return match ? !match.allow : false;
}

function robotsPatternMatches(pattern: string, path: string) {
  const anchored = pattern.endsWith("$");
  const source = (anchored ? pattern.slice(0, -1) : pattern).split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`, "u").test(path);
}

function robotsSpecificity(pattern: string) {
  return pattern.replace(/[*$]/gu, "").length;
}

function isRedirect(status: number) {
  return [301, 302, 303, 307, 308].includes(status);
}

function headerValue(headers: IncomingHttpHeaders, name: string) {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function bounded<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal, timeoutError = new Error("BROWSER_EXECUTION_PREFLIGHT_TIMEOUT")): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve(value as T);
    };
    const onAbort = () => finish(new Error("BROWSER_EXECUTION_PREFLIGHT_ABORTED"));
    const timer = setTimeout(() => finish(timeoutError), timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else promise.then((value) => finish(null, value), finish);
  });
}

function safeReason(error: unknown) {
  const message = error instanceof Error ? error.message : "BROWSER_EXECUTION_PREFLIGHT_REJECTED";
  return /^[A-Z0-9_]{1,128}$/u.test(message) ? message : "BROWSER_EXECUTION_PREFLIGHT_REJECTED";
}

const PERMANENT_BROWSER_POLICY_CODES = new Set([
  "browser_execution_dns_not_public",
  "browser_execution_target_invalid",
  "fulfillment_navigation_origin_invalid",
  "fulfillment_navigation_redirect_invalid",
  "robots_blocked",
  "robots_content_encoding_unsupported",
  "robots_redirect_limit_exceeded",
  "robots_redirect_outside_origin",
  "robots_response_too_large",
  "robots_rule_limit_exceeded",
  "robots_rule_too_large",
]);

const SAFE_BROWSER_PREFLIGHT_DIAGNOSTIC_CODES = new Set([
  ...PERMANENT_BROWSER_POLICY_CODES,
  "browser_execution_preflight_aborted",
  "browser_execution_preflight_deadline",
  "browser_execution_preflight_rejected",
  "browser_execution_preflight_timeout",
  "fulfillment_navigation_guard_failed",
  "fulfillment_navigation_hop_unresolved",
  "robots_policy_unavailable",
  "robots_response_aborted",
]);
