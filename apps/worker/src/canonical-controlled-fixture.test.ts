import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config";
import { ProductionBrowserExecutionPreflight } from "./browser-execution-preflight";
import { publicRequestFailure } from "./browser-network-policy";
import { resolveSafeProxyTarget } from "./safe-egress-proxy";
import {
  canonicalFixtureNetworkHost,
  canonicalFixturePinDecision,
  isPinnedCanonicalFixtureResolution,
  parseCanonicalControlledFixture,
} from "./canonical-controlled-fixture";

const PIN = "172.30.209.10";
const HOST = "fixture.example.test";
const ORIGIN = "https://fixture.example.test";
const FIXTURE = { origin: ORIGIN, hostname: HOST, ipv4: PIN };
const HOSTS = [HOST];

describe("canonical controlled fixture parse", () => {
  it("is unset when both envs are empty", () => {
    expect(parseCanonicalControlledFixture({}, HOSTS)).toBeUndefined();
    expect(parseCanonicalControlledFixture({ CANONICAL_CONTROLLED_FIXTURE_ORIGIN: "", CANONICAL_CONTROLLED_FIXTURE_IPV4: "" }, HOSTS)).toBeUndefined();
  });

  it("throws if only one of origin/ipv4 is set", () => {
    expect(() => parseCanonicalControlledFixture({ CANONICAL_CONTROLLED_FIXTURE_ORIGIN: ORIGIN }, HOSTS)).toThrow("CANONICAL_CONTROLLED_FIXTURE_INCOMPLETE");
    expect(() => parseCanonicalControlledFixture({ CANONICAL_CONTROLLED_FIXTURE_IPV4: PIN }, HOSTS)).toThrow("CANONICAL_CONTROLLED_FIXTURE_INCOMPLETE");
  });

  it("throws if the origin host is not in WORKER_CONTROLLED_PRIVATE_HOSTS", () => {
    expect(() => parseCanonicalControlledFixture({
      CANONICAL_CONTROLLED_FIXTURE_ORIGIN: ORIGIN,
      CANONICAL_CONTROLLED_FIXTURE_IPV4: PIN,
    }, ["other-fixture.test"])).toThrow("CANONICAL_CONTROLLED_FIXTURE_HOST_NOT_ALLOWLISTED");
  });

  it.each([
    "http://fixture.example.test",
    "https://fixture.example.test:8443",
    "https://fixture.example.test:80",
    "https://user:pass@fixture.example.test",
    "https://fixture.example.test/path",
    "https://fixture.example.test/?x=1",
    "https://fixture.example.test/#x",
    "https://172.30.209.10",
    "https://evil.fixture.example.test",
    "https://example.test",
    "https://fixture.example.test.evil.test",
  ])("rejects origin %s", (origin) => {
    expect(() => parseCanonicalControlledFixture({
      CANONICAL_CONTROLLED_FIXTURE_ORIGIN: origin,
      CANONICAL_CONTROLLED_FIXTURE_IPV4: PIN,
    }, HOSTS)).toThrow(/CANONICAL_CONTROLLED_FIXTURE_ORIGIN_INVALID|exact reserved \.test hostnames|CANONICAL_CONTROLLED_FIXTURE_HOST_NOT_ALLOWLISTED/);
  });

  it.each(["127.0.0.1", "169.254.169.254", "192.0.2.1", "100.64.0.1", "8.8.8.8", "not-an-ip", "::1"])("rejects ipv4 pin %s", (ipv4) => {
    expect(() => parseCanonicalControlledFixture({
      CANONICAL_CONTROLLED_FIXTURE_ORIGIN: ORIGIN,
      CANONICAL_CONTROLLED_FIXTURE_IPV4: ipv4,
    }, HOSTS)).toThrow("CANONICAL_CONTROLLED_FIXTURE_IPV4_INVALID");
  });

  it("accepts an exact https .test origin pinned to one RFC1918 address", () => {
    expect(parseCanonicalControlledFixture({
      CANONICAL_CONTROLLED_FIXTURE_ORIGIN: `${ORIGIN}/`,
      CANONICAL_CONTROLLED_FIXTURE_IPV4: PIN,
    }, HOSTS)).toEqual(FIXTURE);
  });
});

describe("canonical fixture origin matching", () => {
  it("matches only the configured origin", () => {
    expect(canonicalFixtureNetworkHost(ORIGIN, FIXTURE)).toBe(HOST);
    expect(canonicalFixtureNetworkHost("https://evil.fixture.example.test", FIXTURE)).toBeUndefined();
    expect(canonicalFixtureNetworkHost("https://example.test", FIXTURE)).toBeUndefined();
    expect(canonicalFixtureNetworkHost("https://victim.example", FIXTURE)).toBeUndefined();
    expect(canonicalFixtureNetworkHost(ORIGIN, undefined)).toBeUndefined();
  });
});

describe("pinned DNS answers", () => {
  it("accepts only the exact IPv4 pin", () => {
    expect(isPinnedCanonicalFixtureResolution(HOST, [{ address: PIN, family: 4 }], FIXTURE)).toBe(true);
    expect(isPinnedCanonicalFixtureResolution(HOST, [{ address: "172.30.209.11", family: 4 }], FIXTURE)).toBe(false);
    expect(isPinnedCanonicalFixtureResolution(HOST, [{ address: PIN, family: 4 }, { address: "172.30.209.11", family: 4 }], FIXTURE)).toBe(false);
    expect(isPinnedCanonicalFixtureResolution("evil.fixture.example.test", [{ address: PIN, family: 4 }], FIXTURE)).toBe(false);
  });

  it("denies public and mixed answers for the fixture hostname instead of remaining unrelated", () => {
    expect(canonicalFixturePinDecision(HOST, [{ address: PIN, family: 4 }], FIXTURE)).toBe("pin");
    expect(canonicalFixturePinDecision(HOST, [{ address: "8.8.8.8", family: 4 }], FIXTURE)).toBe("deny");
    expect(canonicalFixturePinDecision(HOST, [{ address: "8.8.8.8", family: 4 }, { address: "1.1.1.1", family: 4 }], FIXTURE)).toBe("deny");
    expect(canonicalFixturePinDecision(HOST, [{ address: "2606:4700:4700::1111", family: 6 }], FIXTURE)).toBe("deny");
    expect(canonicalFixturePinDecision(HOST, [{ address: PIN, family: 4 }, { address: "8.8.8.8", family: 4 }], FIXTURE)).toBe("deny");
    expect(canonicalFixturePinDecision("example.test", [{ address: "8.8.8.8", family: 4 }], FIXTURE)).toBe("unrelated");
    expect(canonicalFixturePinDecision(HOST, [{ address: PIN, family: 4 }], undefined)).toBe("unrelated");
  });
});

describe("loadConfig canonical fixture", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("stays undefined when production envs are unset even if Crowd hosts are set", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("WORKER_CONTROLLED_PRIVATE_HOSTS", "fixture.example.test");
    expect(loadConfig().canonicalControlledFixture).toBeUndefined();
    expect(loadConfig().browserPool?.canonicalControlledFixture).toBeUndefined();
  });

  it("loads the triple opt-in together", () => {
    vi.stubEnv("WORKER_CALLBACK_TOKEN", "test-token");
    vi.stubEnv("WORKER_CONTROLLED_PRIVATE_HOSTS", "fixture.example.test");
    vi.stubEnv("CANONICAL_CONTROLLED_FIXTURE_ORIGIN", ORIGIN);
    vi.stubEnv("CANONICAL_CONTROLLED_FIXTURE_IPV4", PIN);
    expect(loadConfig().canonicalControlledFixture).toEqual(FIXTURE);
  });
});

describe("canonical preflight pin", () => {
  const fixture = FIXTURE;
  const deadline = () => Date.now() + 60_000;

  it("keeps RFC1918 .test blocked when the fixture is not configured", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost: async () => [{ address: PIN, family: 4 }],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/register`, deadline())).rejects.toMatchObject({ message: "BROWSER_EXECUTION_DNS_NOT_PUBLIC" });
  });

  it("allows only the pinned IPv4 for the configured origin", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      controlledFixture: fixture,
      resolveHost: async () => [{ address: PIN, family: 4 }],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/register`, deadline())).resolves.toBeUndefined();
  });

  it.each([
    [[{ address: "127.0.0.1", family: 4 }]],
    [[{ address: "169.254.169.254", family: 4 }]],
    [[{ address: "192.0.2.1", family: 4 }]],
    [[{ address: "172.30.209.11", family: 4 }]],
    [[{ address: PIN, family: 4 }, { address: "172.18.0.2", family: 4 }]],
  ] as const)("rejects unpinned answers %j", async (addresses) => {
    const preflight = new ProductionBrowserExecutionPreflight({
      controlledFixture: fixture,
      resolveHost: async () => [...addresses],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/`, deadline())).rejects.toMatchObject({ message: "BROWSER_EXECUTION_DNS_NOT_PUBLIC" });
  });
});

describe("canonical policy and proxy pin", () => {
  it("allows the pinned HTTPS fixture and rejects a different RFC1918 answer", async () => {
    const pin = { hostname: HOST, ipv4: PIN };
    const hosts = new Set([HOST]);
    await expect(publicRequestFailure(`${ORIGIN}/`, async () => [{ address: PIN, family: 4 }], hosts, pin)).resolves.toBeNull();
    await expect(publicRequestFailure(`${ORIGIN}/`, async () => [{ address: "192.168.1.10", family: 4 }], hosts, pin)).resolves.toBe("browser_request_ip_not_public");
    await expect(publicRequestFailure(`http://${HOST}/`, async () => [{ address: PIN, family: 4 }], hosts, pin)).resolves.toBe("browser_request_ip_not_public");
  });

  it("does not let Crowd unpinned RFC1918 apply when a pin is configured for that host", async () => {
    const pin = { hostname: HOST, ipv4: PIN };
    const hosts = new Set([HOST]);
    await expect(publicRequestFailure(`${ORIGIN}/`, async () => [{ address: "10.1.2.3", family: 4 }], hosts, pin)).resolves.toBe("browser_request_ip_not_public");
  });

  it("keeps Crowd unpinned RFC1918 working when no canonical pin is passed", async () => {
    const hosts = new Set(["crowd-fixture.test"]);
    await expect(publicRequestFailure("https://crowd-fixture.test/", async () => [{ address: "172.20.0.9", family: 4 }], hosts)).resolves.toBeNull();
  });

  it("pins CONNECT to the configured IPv4", async () => {
    await expect(resolveSafeProxyTarget(HOST, async () => [{ address: PIN, family: 4 }], new Set([HOST]), { hostname: HOST, ipv4: PIN }))
      .resolves.toEqual({ address: PIN, family: 4 });
    await expect(resolveSafeProxyTarget(HOST, async () => [{ address: "192.168.0.5", family: 4 }], new Set([HOST]), { hostname: HOST, ipv4: PIN }))
      .rejects.toThrow(/non-public or unresolved/);
  });
});

describe("exclusive fixture pin bind", () => {
  const fixture = FIXTURE;
  const pin = { hostname: HOST, ipv4: PIN };
  const hosts = new Set([HOST]);
  const deadline = () => Date.now() + 60_000;
  const publicA = [{ address: "8.8.8.8", family: 4 }] as const;
  const extraPublicA = [{ address: "8.8.8.8", family: 4 }, { address: "1.1.1.1", family: 4 }] as const;
  const publicAaaa = [{ address: "2606:4700:4700::1111", family: 6 }] as const;
  const pinPlusPublicA = [{ address: PIN, family: 4 }, { address: "8.8.8.8", family: 4 }] as const;

  it("rejects a public A answer for the fixture hostname on preflight, policy, and CONNECT", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      controlledFixture: fixture,
      resolveHost: async () => [...publicA],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/`, deadline())).rejects.toMatchObject({ message: "BROWSER_EXECUTION_DNS_NOT_PUBLIC" });
    await expect(publicRequestFailure(`${ORIGIN}/`, async () => [...publicA], hosts, pin)).resolves.toBe("browser_request_ip_not_public");
    await expect(resolveSafeProxyTarget(HOST, async () => [...publicA], hosts, pin))
      .rejects.toThrow(/non-public or unresolved/);
  });

  it("rejects extra public A records for the fixture hostname", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      controlledFixture: fixture,
      resolveHost: async () => [...extraPublicA],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/`, deadline())).rejects.toMatchObject({ message: "BROWSER_EXECUTION_DNS_NOT_PUBLIC" });
    await expect(publicRequestFailure(`${ORIGIN}/`, async () => [...extraPublicA], hosts, pin)).resolves.toBe("browser_request_ip_not_public");
    await expect(resolveSafeProxyTarget(HOST, async () => [...extraPublicA], hosts, pin))
      .rejects.toThrow(/non-public or unresolved/);
  });

  it("rejects a public AAAA-only answer for the fixture hostname", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      controlledFixture: fixture,
      resolveHost: async () => [...publicAaaa],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/`, deadline())).rejects.toMatchObject({ message: "BROWSER_EXECUTION_DNS_NOT_PUBLIC" });
    await expect(publicRequestFailure(`${ORIGIN}/`, async () => [...publicAaaa], hosts, pin)).resolves.toBe("browser_request_ip_not_public");
    await expect(resolveSafeProxyTarget(HOST, async () => [...publicAaaa], hosts, pin))
      .rejects.toThrow(/non-public or unresolved/);
  });

  it("rejects pin plus extra public A for the fixture hostname", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      controlledFixture: fixture,
      resolveHost: async () => [...pinPlusPublicA],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/`, deadline())).rejects.toMatchObject({ message: "BROWSER_EXECUTION_DNS_NOT_PUBLIC" });
    await expect(publicRequestFailure(`${ORIGIN}/`, async () => [...pinPlusPublicA], hosts, pin)).resolves.toBe("browser_request_ip_not_public");
    await expect(resolveSafeProxyTarget(HOST, async () => [...pinPlusPublicA], hosts, pin))
      .rejects.toThrow(/non-public or unresolved/);
  });

  it("still allows an unrelated public host when the fixture is configured", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      controlledFixture: fixture,
      resolveHost: async () => [...publicA],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed("https://example.test/", deadline())).resolves.toBeUndefined();
    await expect(publicRequestFailure("https://example.test/", async () => [...publicA], hosts, pin)).resolves.toBeNull();
  });

  it("keeps Crowd unpinned RFC1918 working for another allowlisted host when the pin is for the fixture hostname", async () => {
    const crowdHosts = new Set([HOST, "crowd-fixture.test"]);
    await expect(publicRequestFailure(
      "https://crowd-fixture.test/",
      async () => [{ address: "172.20.0.9", family: 4 }],
      crowdHosts,
      pin,
    )).resolves.toBeNull();
  });

  it("keeps RFC1918 fixture blocked on canonical preflight when the fixture object is omitted", async () => {
    const preflight = new ProductionBrowserExecutionPreflight({
      resolveHost: async () => [{ address: PIN, family: 4 }],
      fetchHop: async () => ({ status: 404, headers: {}, body: "" }),
    });
    await expect(preflight.assertAllowed(`${ORIGIN}/`, deadline())).rejects.toMatchObject({ message: "BROWSER_EXECUTION_DNS_NOT_PUBLIC" });
  });
});
