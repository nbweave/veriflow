import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { LearningCandidatePreflight } from "./learning-candidate-preflight";
import { ipv4FromMappedIpv6, isPrivateAddress } from "./learning-candidate-preflight";

export type ReadOnlyPreflightProxyMode = "off" | "challenge_fallback";

export interface ReadOnlyPreflightProxy {
  protocol: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface BrowserProxyConfiguration {
  server: string;
  username?: string;
  password?: string;
}

const PREFLIGHT_ALLOWED_USE = /(?:^|[\s,;|])(all|automation|linkbuilding|placement|preflight|site[_ -]?intake)(?:$|[\s,;|])/i;
const PREFLIGHT_DENIED_USE = /(?:discovery|serper|captcha)[_ -]?only/i;

export function proxyAllowsReadOnlyPreflight(allowedUse: string | null | undefined, allowUnscoped = false) {
  const value = allowedUse?.trim();
  if (!value) return allowUnscoped;
  if (PREFLIGHT_DENIED_USE.test(value)) return false;
  return PREFLIGHT_ALLOWED_USE.test(value);
}

export function toBrowserProxyConfiguration(proxy: ReadOnlyPreflightProxy): BrowserProxyConfiguration | null {
  const protocol = proxy.protocol.trim().toLowerCase().replace(/:$/, "");
  if (!["http", "https", "socks5"].includes(protocol)) return null;
  const host = proxy.host.trim();
  if (!host || /[\s/@]/.test(host) || !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65_535) return null;
  return {
    server: `${protocol}://${formatProxyHost(host)}:${proxy.port}`,
    ...(proxy.username ? { username: proxy.username } : {}),
    ...(proxy.password ? { password: proxy.password } : {})
  };
}

export function normalizeReadOnlyProxySecret(input: Record<string, unknown> | null | undefined) {
  if (!input) return null;
  const username = typeof input.username === "string" && input.username.trim() ? input.username : undefined;
  const password = typeof input.password === "string" && input.password ? input.password : undefined;
  return username || password ? { username, password } : null;
}

export async function assertPublicReadOnlyProxyEndpoint(hostValue: string) {
  const host = hostValue.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || (!isIP(host) && !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host))) {
    throw new Error("Proxy endpoint hostname is invalid");
  }
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isReservedProxyAddress(address))) {
    throw new Error("Proxy endpoint must resolve only to public addresses");
  }
}

function isReservedProxyAddress(address: string) {
  const mappedIpv4 = ipv4FromMappedIpv6(address);
  if (mappedIpv4) return isReservedProxyAddress(mappedIpv4);
  if (isPrivateAddress(address)) return true;
  if (isIP(address) === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      (a === 192 && b === 88 && c === 99);
  }
  return isIP(address) === 6 && /^(?:2001:db8|2001:10|3fff:)/i.test(address);
}

export function shouldTryReadOnlyProxyFallback(probe: LearningCandidatePreflight) {
  if (probe.signals.includes("captcha")) return false;
  if (probe.status === "cooldown") return true;
  if (probe.status !== "terminal_blocked") return false;
  if ([403, 407, 429, 502, 503, 504, 521, 522, 523, 524, 525, 526, 599].includes(probe.httpStatus ?? 0)) return true;
  return false;
}

export function selectReadOnlyPreflightProxyIndex(candidateKey: string, poolSize: number, attempt = 0) {
  if (!Number.isInteger(poolSize) || poolSize <= 0) return -1;
  let hash = 2_166_136_261;
  for (let index = 0; index < candidateKey.length; index += 1) {
    hash ^= candidateKey.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return ((hash >>> 0) + Math.max(0, Math.trunc(attempt))) % poolSize;
}

export function planReadOnlyPreflightProxyAttempts(
  candidateKey: string,
  poolSize: number,
  requestedAttempts: number,
  entryUrls: string[]
) {
  const urls = [...new Set(entryUrls.map((value) => value.trim()).filter(Boolean))];
  const attemptCount = Math.min(2, Math.max(0, Math.trunc(requestedAttempts)), Math.max(0, Math.trunc(poolSize)));
  const result: Array<{ proxyIndex: number; entryUrl: string }> = [];
  for (let attempt = 0; attempt < attemptCount && urls.length > 0; attempt += 1) {
    const proxyIndex = selectReadOnlyPreflightProxyIndex(candidateKey, poolSize, attempt);
    if (proxyIndex < 0 || result.some((entry) => entry.proxyIndex === proxyIndex)) continue;
    result.push({ proxyIndex, entryUrl: urls[Math.min(attempt, urls.length - 1)] });
  }
  return result;
}

export function isBetterReadOnlyPreflight(next: LearningCandidatePreflight, current: LearningCandidatePreflight) {
  const rank = (probe: LearningCandidatePreflight) => {
    if (probe.status === "viable") return 5;
    if (probe.status === "individual_scenario_required") return 4;
    if (probe.status === "auth_wall") return 3;
    if (probe.status === "cooldown") return 2;
    return 1;
  };
  return rank(next) > rank(current) || (rank(next) === rank(current) && next.score > current.score);
}

export function classifyReadOnlyProxyFailure(error: unknown) {
  const value = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (/407|proxy.*auth|authentication/.test(value)) return "proxy_auth_failed";
  if (/timeout|timed out/.test(value)) return "proxy_timeout";
  if (/launch|browser.*closed|executable/.test(value)) return "proxy_launch_failed";
  if (/connection|socket|tunnel|proxy/.test(value)) return "proxy_connection_failed";
  return "proxy_request_failed";
}

function formatProxyHost(host: string) {
  if (host.startsWith("[") && host.endsWith("]")) return host;
  return host.includes(":") ? `[${host}]` : host;
}
