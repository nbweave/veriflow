import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { readDiscoveryBody, safeDiscoveryFetchText } from "./safe-discovery-http";

const PUBLIC_ADDRESS = { address: "93.184.216.34", family: 4 as const };

describe("safe discovery HTTP", () => {
  it("rejects private and mixed DNS answers before opening a connection", async () => {
    const transport = vi.fn();
    const privateLookup = vi.fn().mockResolvedValue([{ address: "127.0.0.1", family: 4 as const }]);
    const mixedLookup = vi.fn().mockResolvedValue([
      PUBLIC_ADDRESS,
      { address: "10.0.0.8", family: 4 as const }
    ]);

    await expect(safeDiscoveryFetchText(
      { url: "https://private.example/register" },
      { lookup: privateLookup, transport }
    )).rejects.toThrow("discovery_dns_not_public");
    await expect(safeDiscoveryFetchText(
      { url: "https://mixed.example/register" },
      { lookup: mixedLookup, transport }
    )).rejects.toThrow("discovery_dns_not_public");
    expect(transport).not.toHaveBeenCalled();
  });

  it("validates a redirect destination and blocks a public-to-private hop", async () => {
    const lookup = vi.fn(async (hostname: string) => hostname === "public.example"
      ? [PUBLIC_ADDRESS]
      : [{ address: "169.254.169.254", family: 4 as const }]);
    const transport = vi.fn().mockResolvedValue({
      status: 302,
      headers: { location: "http://metadata.example/latest" },
      body: ""
    });

    await expect(safeDiscoveryFetchText(
      { url: "https://public.example/register" },
      { lookup, transport }
    )).rejects.toThrow("discovery_dns_not_public");

    expect(lookup).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[0]).toMatchObject({
      url: expect.objectContaining({ hostname: "public.example" }),
      address: PUBLIC_ADDRESS
    });
  });

  it("rejects a redirect outside a caller-defined boundary before resolving it", async () => {
    const lookup = vi.fn().mockResolvedValue([PUBLIC_ADDRESS]);
    const transport = vi.fn().mockResolvedValue({
      status: 302,
      headers: { location: "https://outside.example/thread/1" },
      body: ""
    });

    await expect(safeDiscoveryFetchText(
      {
        url: "https://forum.example/thread/1",
        redirectAllowed: (url) => url.hostname === "forum.example"
      },
      { lookup, transport }
    )).rejects.toThrow("discovery_redirect_not_allowed");

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("stops redirect loops at the configured cap", async () => {
    const lookup = vi.fn().mockResolvedValue([PUBLIC_ADDRESS]);
    const transport = vi.fn(async ({ url }: { url: URL }) => ({
      status: 302,
      headers: { location: url.pathname === "/a" ? "/b" : "/a" },
      body: ""
    }));

    await expect(safeDiscoveryFetchText(
      { url: "https://loop.example/a", maxRedirects: 2 },
      { lookup, transport }
    )).rejects.toThrow("discovery_redirect_limit_exceeded");
    expect(transport).toHaveBeenCalledTimes(3);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("enforces the response ceiling while bytes are streaming", async () => {
    const stream = Readable.from([Buffer.alloc(4, "a"), Buffer.alloc(4, "b")]);
    await expect(readDiscoveryBody(stream, 7)).rejects.toThrow("discovery_response_too_large");

    const declaredOversize = Readable.from([Buffer.from("small")]);
    await expect(readDiscoveryBody(declaredOversize, 7, "8")).rejects.toThrow("discovery_response_too_large");
  });

  it("aborts a DNS lookup that is already in flight", async () => {
    const controller = new AbortController();
    const lookup = vi.fn(() => new Promise<never>(() => undefined));
    const transport = vi.fn();
    const pending = safeDiscoveryFetchText(
      { url: "https://public.example/register", timeoutMs: 30_000, signal: controller.signal },
      { lookup, transport }
    );

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "discovery_run_cancelled" });
    expect(transport).not.toHaveBeenCalled();
  });

  it("destroys an in-flight response body when the run is cancelled", async () => {
    const controller = new AbortController();
    const stream = new Readable({ read() {} });
    const destroy = vi.spyOn(stream, "destroy");
    const pending = readDiscoveryBody(stream, 1_000, undefined, controller.signal);

    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "discovery_run_cancelled" });
    expect(destroy).toHaveBeenCalled();
  });
});
