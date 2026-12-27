import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";

const DEFAULT_MAX_BYTES = 800_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 8_000;

export interface SafeDiscoveryHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  url: string;
  redirects: number;
  redirectChain?: Array<{ from: string; to: string; status: number }>;
}

interface DiscoveryHopResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

type DiscoveryDnsLookup = (hostname: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>;
type DiscoveryHopTransport = (input: {
  url: URL;
  address: LookupAddress;
  timeoutMs: number;
  maxBytes: number;
  headers: Record<string, string>;
  signal?: AbortSignal;
}) => Promise<DiscoveryHopResponse>;

export interface SafeDiscoveryHttpDependencies {
  lookup?: DiscoveryDnsLookup;
  transport?: DiscoveryHopTransport;
}

/**
 * Fetches one public HTTP(S) text resource without delegating redirects to the
 * runtime. Every hop is resolved and validated again, and the validated
 * address is pinned into the socket lookup to close the DNS-rebinding gap.
 */
export async function safeDiscoveryFetchText(
  input: {
    url: string;
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    redirectAllowed?: (url: URL) => boolean;
  },
  dependencies: SafeDiscoveryHttpDependencies = {}
): Promise<SafeDiscoveryHttpResponse> {
  const timeoutMs = boundedInteger(input.timeoutMs, DEFAULT_TIMEOUT_MS, 100, 30_000);
  const maxBytes = boundedInteger(input.maxBytes, DEFAULT_MAX_BYTES, 1, 5_000_000);
  const maxRedirects = boundedInteger(input.maxRedirects, DEFAULT_MAX_REDIRECTS, 0, 10);
  const deadline = Date.now() + timeoutMs;
  const lookup = dependencies.lookup ?? dnsLookup;
  const transport = dependencies.transport ?? requestPinnedHop;
  const headers = normalizeHeaders(input.headers);
  if (!headers["user-agent"]) headers["user-agent"] = "VeriFlowDiscovery/0.1 (+https://veriflow.local)";
  if (!headers.accept) headers.accept = "text/html,text/plain;q=0.9,*/*;q=0.1";
  // Fetching an identity representation makes the byte ceiling unambiguous
  // and prevents a small compressed body from expanding after the limit.
  headers["accept-encoding"] = "identity";

  let current = parseDiscoveryHttpUrl(input.url);
  let redirects = 0;
  const redirectChain: Array<{ from: string; to: string; status: number }> = [];

  while (true) {
    throwIfDiscoveryAborted(input.signal);
    const addresses = await beforeDeadline(
      lookupPublicAddresses(current.hostname, lookup),
      deadline,
      "discovery_request_timeout",
      input.signal
    );
    throwIfDiscoveryAborted(input.signal);
    const remainingMs = remainingTime(deadline);
    const response = await beforeDeadline(
      transport({
        url: current,
        address: addresses[0],
        timeoutMs: remainingMs,
        maxBytes,
        headers,
        signal: input.signal
      }),
      deadline,
      "discovery_request_timeout",
      input.signal
    );

    const location = headerValue(response.headers, "location");
    if (!isRedirectStatus(response.status) || !location) {
      return {
        ...response,
        url: current.toString(),
        redirects,
        redirectChain
      };
    }
    if (redirects >= maxRedirects) throw new Error("discovery_redirect_limit_exceeded");

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error("discovery_redirect_location_invalid");
    }
    // Parsing here rejects non-HTTP schemes and userinfo before the next DNS
    // resolution. Public-address validation happens at the top of every hop.
    const parsedNext = parseDiscoveryHttpUrl(next.toString());
    if (input.redirectAllowed && !input.redirectAllowed(parsedNext)) {
      throw new Error("discovery_redirect_not_allowed");
    }
    redirectChain.push({ from: current.toString(), to: parsedNext.toString(), status: response.status });
    current = parsedNext;
    redirects += 1;
  }
}

export async function lookupPublicAddresses(hostname: string, lookup: DiscoveryDnsLookup = dnsLookup): Promise<LookupAddress[]> {
  const host = normalizeHostname(hostname);
  const literalFamily = isIP(host);
  const addresses = literalFamily
    ? [{ address: host, family: literalFamily }]
    : await lookup(host, { all: true, verbatim: true });

  if (!addresses.length || addresses.some((entry) => !isPublicDiscoveryIpAddress(entry.address))) {
    throw new Error("discovery_dns_not_public");
  }
  return addresses;
}

export function isPublicDiscoveryIpAddress(address: string): boolean {
  const normalized = normalizeHostname(address);
  const family = isIP(normalized);
  if (family === 4) return isPublicIpv4(normalized);
  if (family !== 6) return false;

  const words = parseIpv6Words(normalized);
  if (!words) return false;
  if (words.every((word) => word === 0)) return false;
  if (words.slice(0, 7).every((word) => word === 0) && words[7] === 1) return false;
  // Currently routable global-unicast allocations live in 2000::/3. Keeping
  // the allow-list narrow also rejects IPv4-compatible/NAT64 forms that can
  // otherwise encode a private IPv4 destination.
  if ((words[0] & 0xe000) !== 0x2000) return false;
  if ((words[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 unique-local
  if ((words[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((words[0] & 0xff00) === 0xff00) return false; // multicast
  if (words[0] === 0x2001 && words[1] < 0x0200) return false; // protocol/special assignments
  if (words[0] === 0x2001 && words[1] === 0x0db8) return false; // documentation

  if (words[0] === 0x2002) {
    const sixToFourIpv4 = `${words[1] >>> 8}.${words[1] & 255}.${words[2] >>> 8}.${words[2] & 255}`;
    return isPublicIpv4(sixToFourIpv4);
  }

  const embeddedIpv4 = ipv4EmbeddedInIpv6(words);
  return embeddedIpv4 ? isPublicIpv4(embeddedIpv4) : true;
}

/** Reads a stream while enforcing the limit as bytes arrive, not afterwards. */
export function readDiscoveryBody(
  stream: Readable,
  maxBytes: number,
  contentLength?: string,
  signal?: AbortSignal
): Promise<string> {
  throwIfDiscoveryAborted(signal);
  const declaredLength = parseContentLength(contentLength);
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    stream.destroy();
    return Promise.reject(new Error("discovery_response_too_large"));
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
    const onAbort = () => fail(discoveryAbortError());
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        fail(new Error("discovery_response_too_large"));
        return;
      }
      chunks.push(buffer);
    });
    stream.once("end", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, size).toString("utf8"));
    });
    stream.once("aborted", () => fail(new Error("discovery_response_aborted")));
    stream.once("error", (error) => fail(error instanceof Error ? error : new Error("discovery_response_error")));
  });
}

function requestPinnedHop(input: {
  url: URL;
  address: LookupAddress;
  timeoutMs: number;
  maxBytes: number;
  headers: Record<string, string>;
  signal?: AbortSignal;
}): Promise<DiscoveryHopResponse> {
  throwIfDiscoveryAborted(input.signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    let request: ClientRequest;
    let response: IncomingMessage | undefined;
    let absoluteTimeout: NodeJS.Timeout | undefined;
    const clearAbsoluteTimeout = () => {
      if (absoluteTimeout) clearTimeout(absoluteTimeout);
      absoluteTimeout = undefined;
      input.signal?.removeEventListener("abort", onAbort);
    };
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      clearAbsoluteTimeout();
      response?.destroy();
      request?.destroy();
      reject(error);
    };
    const onAbort = () => finishReject(discoveryAbortError());
    const requestOptions: RequestOptions = {
      method: "GET",
      headers: input.headers,
      // Keep the URL hostname for Host/SNI while connecting only to the DNS
      // address that was validated immediately before this request.
      lookup: (_hostname, options, callback) => {
        if (typeof options === "object" && options.all) {
          callback(null, [{ address: input.address.address, family: input.address.family }]);
        } else {
          callback(null, input.address.address, input.address.family);
        }
      }
    };
    const implementation = (input.url.protocol === "https:" ? httpsRequest : httpRequest) as unknown as (
      url: URL,
      options: RequestOptions,
      callback: (response: IncomingMessage) => void
    ) => ClientRequest;

    request = implementation(input.url, requestOptions, (incomingResponse) => {
      response = incomingResponse;
      const status = incomingResponse.statusCode ?? 0;
      if (isRedirectStatus(status) && headerValue(incomingResponse.headers, "location")) {
        settled = true;
        clearAbsoluteTimeout();
        incomingResponse.destroy();
        resolve({ status, headers: incomingResponse.headers, body: "" });
        return;
      }
      void readDiscoveryBody(incomingResponse, input.maxBytes, headerValue(incomingResponse.headers, "content-length"), input.signal)
        .then((body) => {
          if (settled) return;
          settled = true;
          clearAbsoluteTimeout();
          resolve({ status, headers: incomingResponse.headers, body });
        })
        .catch(finishReject);
    });
    input.signal?.addEventListener("abort", onAbort, { once: true });
    request.setTimeout(input.timeoutMs, () => finishReject(new Error("discovery_request_timeout")));
    request.once("error", (error) => finishReject(error));
    absoluteTimeout = setTimeout(() => finishReject(new Error("discovery_request_timeout")), input.timeoutMs);
    if (input.signal?.aborted) onAbort();
    else request.end();
  });
}

function parseDiscoveryHttpUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("discovery_url_invalid");
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error("discovery_url_must_be_public_http_without_userinfo");
  }
  return url;
}

function isRedirectStatus(status: number) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function normalizeHeaders(input: Record<string, string> | undefined) {
  return Object.fromEntries(Object.entries(input ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
}

function normalizeHostname(input: string) {
  return input.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value as number)));
}

function remainingTime(deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("discovery_request_timeout");
  return remaining;
}

async function beforeDeadline<T>(promise: Promise<T>, deadline: number, errorMessage: string, signal?: AbortSignal): Promise<T> {
  throwIfDiscoveryAborted(signal);
  const remaining = remainingTime(deadline);
  let timeout: NodeJS.Timeout | undefined;
  let abortListener: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(errorMessage)), remaining);
      }),
      ...(signal ? [new Promise<never>((_, reject) => {
        abortListener = () => reject(discoveryAbortError());
        signal.addEventListener("abort", abortListener, { once: true });
        if (signal.aborted) abortListener();
      })] : [])
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    if (abortListener) signal?.removeEventListener("abort", abortListener);
  }
}

export function throwIfDiscoveryAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw discoveryAbortError();
}

export function isDiscoveryAbortError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" &&
    "name" in error && error.name === "AbortError" &&
    "message" in error && error.message === "discovery_run_cancelled"
  );
}

export function discoveryAbortError() {
  const error = new Error("discovery_run_cancelled");
  error.name = "AbortError";
  return error;
}

function parseContentLength(value: string | undefined) {
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function isPublicIpv4(address: string) {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2) || b === 88 && c === 99)) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51 && c === 100)) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function parseIpv6Words(address: string): number[] | undefined {
  const withoutZone = address.split("%")[0];
  let value = withoutZone;
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    if (lastColon < 0) return undefined;
    const ipv4 = value.slice(lastColon + 1);
    if (!isIP(ipv4)) return undefined;
    const octets = ipv4.split(".").map(Number);
    value = `${value.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || halves.length === 1 && missing !== 0 || halves.length === 2 && missing < 1) return undefined;
  const words = [...left, ...Array.from({ length: missing }, () => "0"), ...right]
    .map((word) => /^[0-9a-f]{1,4}$/i.test(word) ? Number.parseInt(word, 16) : Number.NaN);
  return words.length === 8 && words.every(Number.isInteger) ? words : undefined;
}

function ipv4EmbeddedInIpv6(words: number[]) {
  const mapped = words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff;
  const compatible = words.slice(0, 6).every((word) => word === 0);
  if (!mapped && !compatible) return undefined;
  return `${words[6] >>> 8}.${words[6] & 255}.${words[7] >>> 8}.${words[7] & 255}`;
}
