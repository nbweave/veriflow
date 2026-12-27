import { describe, expect, it } from "vitest";
import { buildContentSecurityPolicy } from "./proxy";

describe("web CSP", () => {
  it("allows only nonce-bearing inline scripts in production", () => {
    const policy = buildContentSecurityPolicy("dGVzdC1ub25jZQ==");

    expect(policy).toContain("script-src 'self' 'nonce-dGVzdC1ub25jZQ==' 'strict-dynamic'");
    expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).toContain("frame-ancestors 'none'");
  });

  it("permits development eval without weakening production", () => {
    expect(buildContentSecurityPolicy("bm9uY2U=", true)).toContain("'unsafe-eval'");
  });

  it("rejects a nonce that could escape the directive", () => {
    expect(() => buildContentSecurityPolicy("bad'; script-src *")).toThrow("unsupported characters");
  });
});
