import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { BrowserContext, Route } from "playwright";
import { canonicalFixturePinDecision } from "./canonical-controlled-fixture";

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export type ControlledPrivateHosts = ReadonlySet<string>;

const NON_PUBLIC_IPV6 = new BlockList();
const GLOBAL_UNICAST_IPV6 = new BlockList();
GLOBAL_UNICAST_IPV6.addSubnet("2000::", 3, "ipv6");
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::", 96], // IPv4-compatible encodings
  ["::ffff:0:0", 96], // IPv4-mapped encodings use the IPv4 resolver path instead
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["5f00::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8]
] as const) {
  NON_PUBLIC_IPV6.addSubnet(network, prefix, "ipv6");
}

/**
 * Installs a fail-closed request policy on every pooled browser context.
 * Browser navigation is not allowed to reach loopback, RFC1918, link-local,
 * carrier-grade NAT, documentation, multicast or otherwise reserved targets.
 */
export async function installBrowserNetworkPolicy(
  context: BrowserContext,
  resolveHost: HostResolver = resolveAll,
  controlledPrivateHosts: ControlledPrivateHosts = new Set(),
  pinnedFixture?: { hostname: string; ipv4: string }
) {
  await context.route("**/*", async (route) => {
    const decision = await publicRequestFailure(route.request().url(), resolveHost, controlledPrivateHosts, pinnedFixture);
    if (decision) {
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
}

export async function publicRequestFailure(
  urlValue: string,
  resolveHost: HostResolver = resolveAll,
  controlledPrivateHosts: ControlledPrivateHosts = new Set(),
  pinnedFixture?: { hostname: string; ipv4: string }
): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    return "browser_request_url_invalid";
  }
  if (!["http:", "https:"].includes(url.protocol)) return null;
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost")) return "browser_request_host_not_public";

  const literalFamily = isIP(hostname);
  const addresses = literalFamily ? [{ address: hostname, family: literalFamily }] : await resolveHost(hostname).catch(() => []);
  if (!addresses.length) return "browser_request_dns_unresolved";
  const pinDecision = canonicalFixturePinDecision(hostname, addresses, pinnedFixture);
  if (pinDecision !== "unrelated") {
    return pinDecision === "pin" && url.protocol === "https:" && (!url.port || url.port === "443")
      ? null
      : "browser_request_ip_not_public";
  }
  if (url.protocol === "https:" && (!url.port || url.port === "443")
    && isControlledPrivateFixtureResolution(hostname, addresses, controlledPrivateHosts)) return null;
  return addresses.every((entry) => isPublicAddress(entry.address)) ? null : "browser_request_ip_not_public";
}

/**
 * A controlled fixture exception is deliberately narrower than "non-public":
 * the exact hostname must be operator-configured, reserved under RFC 2606
 * `.test`, and resolve exclusively to RFC1918 Docker/LAN addresses. Loopback,
 * link-local/metadata and mixed public/private answers remain blocked.
 */
export function isControlledPrivateFixtureResolution(
  hostnameValue: string,
  addresses: ResolvedAddress[],
  controlledPrivateHosts: ControlledPrivateHosts
) {
  const hostname = normalizeHostname(hostnameValue);
  return hostname.endsWith(".test")
    && controlledPrivateHosts.has(hostname)
    && addresses.length > 0
    && addresses.every((entry) => isRfc1918Ipv4(entry.address));
}

export function isPublicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family !== 6) return false;

  const normalized = address.toLowerCase().split("%")[0];
  const mapped = normalized.match(/(?:^|:)ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mapped) return isPublicIpv4(mapped);
  return GLOBAL_UNICAST_IPV6.check(normalized, "ipv6") && !NON_PUBLIC_IPV6.check(normalized, "ipv6");
}

async function resolveAll(hostname: string): Promise<ResolvedAddress[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

function normalizeHostname(value: string) {
  return value.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

export function isRfc1918Ipv4(address: string) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split(".").map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

function isPublicIpv4(address: string) {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}
