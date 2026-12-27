import { describe, expect, it, vi } from "vitest";
import { probeWordPressCapabilities } from "./wordpress-capability-probe";
import { isPublicIpAddress } from "./wordpress-http-client";

describe("WordPress capability probe", () => {
  it("uses only read-only methods and requires explicit publish capabilities", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(response(200, {}))
      .mockResolvedValueOnce(response(200, { capabilities: { edit_posts: true, publish_posts: true } }))
      .mockResolvedValueOnce(response(200, {}))
      .mockResolvedValueOnce(response(200, {}));
    const result = await probeWordPressCapabilities({
      apiBaseUrl: "https://example.com/",
      secret: { kind: "wordpress_application_password", username: "publisher", applicationPassword: "secret" }
    }, request);

    expect(result).toMatchObject({ safe: true, mutationCount: 0, auth: "yes", publishAllowed: "yes" });
    expect(request.mock.calls.map(([input]) => input.method)).toEqual(["GET", "GET", "GET", "OPTIONS"]);
    expect(request.mock.calls.every(([input]) => !input.url.includes("secret"))).toBe(true);
  });

  it("preserves a managed WordPress subdirectory", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(response(200, {}))
      .mockResolvedValueOnce(response(200, { capabilities: { edit_posts: true, publish_posts: true } }))
      .mockResolvedValueOnce(response(200, {}))
      .mockResolvedValueOnce(response(200, {}));
    await probeWordPressCapabilities({
      apiBaseUrl: "https://example.com/managed/blog/",
      secret: { kind: "wordpress_application_password", username: "publisher", applicationPassword: "secret" }
    }, request);

    expect(request.mock.calls[0][0].url).toBe("https://example.com/managed/blog/wp-json/");
  });

  it("does not infer publish permission from successful authentication alone", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(response(200, {}))
      .mockResolvedValueOnce(response(200, { capabilities: { edit_posts: true, publish_posts: false } }))
      .mockResolvedValueOnce(response(200, {}))
      .mockResolvedValueOnce(response(200, {}));
    const result = await probeWordPressCapabilities({
      apiBaseUrl: "https://example.com/",
      secret: { kind: "wordpress_application_password", username: "publisher", applicationPassword: "secret" }
    }, request);
    expect(result.publishAllowed).toBe("no");
  });
});

describe("WordPress endpoint IP policy", () => {
  it.each(["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.1.1", "::1", "fd00::1", "::ffff:7f00:1", "::ffff:127.0.0.1"])(
    "rejects non-public address %s",
    (address) => expect(isPublicIpAddress(address)).toBe(false)
  );
  it.each(["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])("accepts public address %s", (address) => {
    expect(isPublicIpAddress(address)).toBe(true);
  });
});

function response(status: number, body: unknown) {
  return { status, headers: {}, body: JSON.stringify(body) };
}
