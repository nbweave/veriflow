import { isIP } from "node:net";
import { normalizeControlledPrivateHost } from "./browser-pool";
import { isRfc1918Ipv4, type ResolvedAddress } from "./browser-network-policy";

export type CanonicalControlledFixture = Readonly<{
  origin: string;
  hostname: string;
  ipv4: string;
}>;

export function parseCanonicalControlledFixture(
  env: NodeJS.ProcessEnv,
  allowlistedHosts: readonly string[],
): CanonicalControlledFixture | undefined {
  const originRaw = env.CANONICAL_CONTROLLED_FIXTURE_ORIGIN?.trim() ?? "";
  const ipv4Raw = env.CANONICAL_CONTROLLED_FIXTURE_IPV4?.trim() ?? "";
  if (!originRaw && !ipv4Raw) return undefined;
  if (!originRaw || !ipv4Raw) throw new Error("CANONICAL_CONTROLLED_FIXTURE_INCOMPLETE");
  const origin = parseExactHttpsTestOrigin(originRaw);
  const ipv4 = parsePinnedRfc1918Ipv4(ipv4Raw);
  if (!allowlistedHosts.includes(origin.hostname)) {
    throw new Error("CANONICAL_CONTROLLED_FIXTURE_HOST_NOT_ALLOWLISTED");
  }
  return Object.freeze({ origin: origin.origin, hostname: origin.hostname, ipv4 });
}

export function parseExactHttpsTestOrigin(value: string): { origin: string; hostname: string } {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("CANONICAL_CONTROLLED_FIXTURE_ORIGIN_INVALID");
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")
    || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error("CANONICAL_CONTROLLED_FIXTURE_ORIGIN_INVALID");
  }
  const hostname = normalizeControlledPrivateHost(url.hostname);
  return { origin: `https://${hostname}`, hostname };
}

export function parsePinnedRfc1918Ipv4(value: string): string {
  const address = value.trim();
  if (isIP(address) !== 4 || !isRfc1918Ipv4(address)) {
    throw new Error("CANONICAL_CONTROLLED_FIXTURE_IPV4_INVALID");
  }
  return address;
}

export function canonicalFixtureMatchesOrigin(originValue: string, fixture?: CanonicalControlledFixture): boolean {
  if (!fixture) return false;
  try {
    return new URL(originValue).origin === fixture.origin;
  } catch {
    return false;
  }
}

export function canonicalFixtureNetworkHost(originValue: string, fixture?: CanonicalControlledFixture): string | undefined {
  return canonicalFixtureMatchesOrigin(originValue, fixture) ? fixture!.hostname : undefined;
}

export type CanonicalFixturePin = Pick<CanonicalControlledFixture, "hostname" | "ipv4">;

/** Exclusive pin bind: fixture hostname never falls through to public-host admission. */
export type CanonicalFixturePinDecision = "pin" | "deny" | "unrelated";

export function isCanonicalFixtureHostname(
  hostnameValue: string,
  fixture?: CanonicalFixturePin,
): boolean {
  if (!fixture) return false;
  return normalizeFixtureHostname(hostnameValue) === fixture.hostname;
}

export function canonicalFixturePinDecision(
  hostnameValue: string,
  addresses: readonly ResolvedAddress[],
  fixture?: CanonicalFixturePin,
): CanonicalFixturePinDecision {
  if (!isCanonicalFixtureHostname(hostnameValue, fixture)) return "unrelated";
  return isExactCanonicalFixturePin(addresses, fixture!) ? "pin" : "deny";
}

export function isPinnedCanonicalFixtureResolution(
  hostnameValue: string,
  addresses: readonly ResolvedAddress[],
  fixture?: CanonicalFixturePin,
): boolean {
  return canonicalFixturePinDecision(hostnameValue, addresses, fixture) === "pin";
}

function normalizeFixtureHostname(hostnameValue: string) {
  return hostnameValue.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/u, "");
}

function isExactCanonicalFixturePin(addresses: readonly ResolvedAddress[], fixture: CanonicalFixturePin) {
  return addresses.length === 1
    && addresses[0]!.family === 4
    && addresses[0]!.address === fixture.ipv4;
}
