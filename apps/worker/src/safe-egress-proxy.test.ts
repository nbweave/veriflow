import { describe, expect, it } from "vitest";
import { Duplex } from "node:stream";
import { encodePinnedSocksConnectRequest, negotiatePinnedSocksConnection, parseSafeConnectAuthority, resolveSafeProxyTarget, resolveSafeUpstreamProxyTarget, startSafeEgressProxy } from "./safe-egress-proxy";

describe("safe egress proxy", () => {
  it("rejects metadata and private destinations before opening a tunnel", async () => {
    await expect(resolveSafeProxyTarget("metadata.example", async () => [
      { address: "169.254.169.254", family: 4 }
    ])).rejects.toThrow("non-public");
  });

  it("rejects mixed public/private DNS answers fail-closed", async () => {
    await expect(resolveSafeProxyTarget("mixed.example", async () => [
      { address: "1.1.1.1", family: 4 },
      { address: "127.0.0.1", family: 4 }
    ])).rejects.toThrow("non-public");
  });

  it("pins a fully public resolution to the exact first checked IP", async () => {
    await expect(resolveSafeProxyTarget("public.example", async () => [
      { address: "1.1.1.1", family: 4 },
      { address: "8.8.8.8", family: 4 }
    ])).resolves.toEqual({ address: "1.1.1.1", family: 4 });
  });

  it("pins an exact allowlisted .test fixture only to RFC1918 DNS", async () => {
    await expect(resolveSafeProxyTarget("crowd-fixture.test", async () => [
      { address: "172.20.0.9", family: 4 }
    ], new Set(["crowd-fixture.test"]))).resolves.toEqual({ address: "172.20.0.9", family: 4 });

    await expect(resolveSafeProxyTarget("other-fixture.test", async () => [
      { address: "172.20.0.10", family: 4 }
    ], new Set(["crowd-fixture.test"]))).rejects.toThrow("non-public");
  });

  it("never permits loopback or metadata through the fixture exception", async () => {
    const allowed = new Set(["crowd-fixture.test"]);
    await expect(resolveSafeProxyTarget("crowd-fixture.test", async () => [
      { address: "127.0.0.1", family: 4 }
    ], allowed)).rejects.toThrow("non-public");
    await expect(resolveSafeProxyTarget("crowd-fixture.test", async () => [
      { address: "169.254.169.254", family: 4 }
    ], allowed)).rejects.toThrow("non-public");
  });

  it("rejects controlled private fixtures when an upstream proxy is configured", async () => {
    await expect(startSafeEgressProxy(
      { server: "http://public-proxy.example:8080" },
      async () => [{ address: "1.1.1.1", family: 4 }],
      new Set(["crowd-fixture.test"])
    )).rejects.toThrow(/cannot be used through an upstream proxy/);
  });

  it("only permits standard HTTPS CONNECT", () => {
    expect(parseSafeConnectAuthority("public.example:443")).toEqual({ hostname: "public.example", port: 443 });
    expect(() => parseSafeConnectAuthority("public.example:8080")).toThrow("only permits HTTPS CONNECT on port 443");
  });

  it("rejects private upstream proxy DNS before a connection is opened", async () => {
    await expect(resolveSafeUpstreamProxyTarget("http://private-proxy.example:8080", async () => [
      { address: "127.0.0.1", family: 4 }
    ])).rejects.toThrow("non-public");
  });

  it("accepts the existing SOCKS broker protocols only after public proxy DNS validation", async () => {
    const resolver = async () => [{ address: "1.1.1.1", family: 4 as const }];
    await expect(resolveSafeUpstreamProxyTarget("socks4://public-proxy.example:1080", resolver)).resolves.toEqual({ address: "1.1.1.1", family: 4 });
    await expect(resolveSafeUpstreamProxyTarget("socks5://public-proxy.example:1080", resolver)).resolves.toEqual({ address: "1.1.1.1", family: 4 });
  });

  it("builds SOCKS CONNECT requests from the already policy-pinned target IP, never a hostname", () => {
    expect(encodePinnedSocksConnectRequest("socks5", "1.2.3.4", 443))
      .toEqual(Buffer.from([5, 1, 0, 1, 1, 2, 3, 4, 1, 187]));
    expect(encodePinnedSocksConnectRequest("socks4", "1.2.3.4", 443, "broker-user"))
      .toEqual(Buffer.concat([Buffer.from([4, 1, 1, 187, 1, 2, 3, 4]), Buffer.from("broker-user"), Buffer.from([0])]));
    expect(encodePinnedSocksConnectRequest("socks5", "2001:db8::1", 443).subarray(0, 4))
      .toEqual(Buffer.from([5, 1, 0, 4]));
    expect(() => encodePinnedSocksConnectRequest("socks4", "2001:db8::1", 443)).toThrow("IPv4");
    expect(() => encodePinnedSocksConnectRequest("socks5", "public.example", 443)).toThrow("pinned IP");
  });

  it("completes bounded SOCKS5 no-auth and username/password handshakes", async () => {
    const noAuth = scriptedSocket([
      Buffer.from([5, 0]),
      Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
    ]);
    await expect(negotiatePinnedSocksConnection(noAuth.socket as never, "socks5", "1.2.3.4", 443)).resolves.toBeUndefined();
    expect(noAuth.writes).toEqual([
      Buffer.from([5, 1, 0]),
      Buffer.from([5, 1, 0, 1, 1, 2, 3, 4, 1, 187])
    ]);

    const authenticated = scriptedSocket([
      Buffer.from([5, 2]),
      Buffer.from([1, 0]),
      Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
    ]);
    await expect(negotiatePinnedSocksConnection(authenticated.socket as never, "socks5", "8.8.8.8", 443, { username: "user", password: "pass" })).resolves.toBeUndefined();
    expect(authenticated.writes[1]).toEqual(Buffer.concat([Buffer.from([1, 4]), Buffer.from("user"), Buffer.from([4]), Buffer.from("pass")]));
  });

  it("completes a pinned SOCKS4 CONNECT handshake with the broker user id", async () => {
    const connected = scriptedSocket([Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0])]);

    await expect(negotiatePinnedSocksConnection(
      connected.socket as never,
      "socks4",
      "1.2.3.4",
      443,
      { username: "broker-user" },
    )).resolves.toBeUndefined();

    expect(connected.writes).toEqual([
      Buffer.concat([Buffer.from([4, 1, 1, 187, 1, 2, 3, 4]), Buffer.from("broker-user"), Buffer.from([0])]),
    ]);
  });
});

function scriptedSocket(responses: Buffer[]) {
  const writes: Buffer[] = [];
  let socket: Duplex;
  socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      writes.push(Buffer.from(chunk));
      const response = responses.shift();
      queueMicrotask(() => { if (response) socket.push(response); });
      callback();
    }
  });
  return { socket, writes };
}
