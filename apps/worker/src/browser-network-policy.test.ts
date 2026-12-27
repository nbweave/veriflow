import { describe, expect, it, vi } from "vitest";
import { installBrowserNetworkPolicy, isPublicAddress, publicRequestFailure } from "./browser-network-policy";

describe("browser network policy", () => {
  it.each([
    "127.0.0.1",
    "10.0.0.5",
    "100.64.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "::1",
    "fe80::a9fe:a9fe",
    "fd00::1",
    "::ffff:169.254.169.254",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::7f00:1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::7f00:1",
    "2002:7f00:1::",
    "200::1",
    "1000::1",
    "4000::1",
    "fec0::1"
  ])("rejects non-public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])("accepts public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it("fails closed when any DNS answer is private", async () => {
    const resolver = vi.fn(async () => [
      { address: "203.0.113.1", family: 4 },
      { address: "169.254.169.254", family: 4 }
    ]);
    await expect(publicRequestFailure("https://attacker.example/latest/meta-data", resolver)).resolves.toBe("browser_request_ip_not_public");
  });

  it("allows non-network URLs and public HTTP requests", async () => {
    await expect(publicRequestFailure("data:text/plain,ok")).resolves.toBeNull();
    await expect(publicRequestFailure("https://public.example/", async () => [{ address: "1.1.1.1", family: 4 }])).resolves.toBeNull();
  });

  it("allows only an exact HTTPS .test fixture on RFC1918 addresses", async () => {
    const resolver = async () => [{ address: "172.20.0.9", family: 4 }];
    const allowed = new Set(["crowd-fixture.test"]);

    await expect(publicRequestFailure("https://crowd-fixture.test/path", resolver, allowed)).resolves.toBeNull();
    await expect(publicRequestFailure("http://crowd-fixture.test/path", resolver, allowed)).resolves.toBe("browser_request_ip_not_public");
    await expect(publicRequestFailure("https://other-fixture.test/path", resolver, allowed)).resolves.toBe("browser_request_ip_not_public");
  });

  it("keeps loopback, metadata, and mixed DNS blocked for controlled fixtures", async () => {
    const allowed = new Set(["crowd-fixture.test"]);
    await expect(publicRequestFailure("https://crowd-fixture.test/", async () => [
      { address: "127.0.0.1", family: 4 }
    ], allowed)).resolves.toBe("browser_request_ip_not_public");
    await expect(publicRequestFailure("https://crowd-fixture.test/", async () => [
      { address: "169.254.169.254", family: 4 }
    ], allowed)).resolves.toBe("browser_request_ip_not_public");
    await expect(publicRequestFailure("https://crowd-fixture.test/", async () => [
      { address: "172.20.0.9", family: 4 },
      { address: "1.1.1.1", family: 4 }
    ], allowed)).resolves.toBe("browser_request_ip_not_public");
  });

  it("installs a context-wide route that aborts private requests", async () => {
    let handler: ((route: ReturnType<typeof routeFixture>) => Promise<void>) | undefined;
    const context = {
      route: vi.fn(async (_pattern: string, callback: typeof handler) => { handler = callback; })
    };
    await installBrowserNetworkPolicy(context as never, async () => [{ address: "127.0.0.1", family: 4 }]);
    const route = routeFixture("https://private.example/");
    await handler!(route);
    expect(route.abort).toHaveBeenCalledWith("blockedbyclient");
    expect(route.continue).not.toHaveBeenCalled();
  });
});

function routeFixture(url: string) {
  return {
    request: () => ({ url: () => url }),
    abort: vi.fn(async () => undefined),
    continue: vi.fn(async () => undefined)
  };
}
