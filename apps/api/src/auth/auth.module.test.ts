import { describe, expect, it } from "vitest";
import { accessTokenTtlSeconds, requireJwtSecret } from "./auth.module";

function configWith(secret: string | undefined) {
  return {
    get: (key: string) => (key === "JWT_SECRET" ? secret : undefined)
  } as never;
}

describe("auth JWT configuration", () => {
  it.each([undefined, "", "short-secret", "development-secret-change-me", "change-this-jwt-secret-min-32-chars"])(
    "fails closed for missing, weak, or predictable secret %s",
    (secret) => {
      expect(() => requireJwtSecret(configWith(secret))).toThrow(/JWT_SECRET/);
    }
  );

  it("accepts a sufficiently long non-placeholder secret", () => {
    const secret = "Yx7p4mV9qR2sK8nL5cD1fG6hJ3wB0zTQ";
    expect(requireJwtSecret(configWith(`  ${secret}  `))).toBe(secret);
  });

  it("uses a three-hour access token lifetime by default", () => {
    expect(accessTokenTtlSeconds(configWith("Yx7p4mV9qR2sK8nL5cD1fG6hJ3wB0zTQ"))).toBe(10_800);
  });

  it.each(["59", "10801", "1.5", "invalid"])("fails closed for invalid access-token TTL %s", (ttl) => {
    const config = { get: (key: string) => key === "AUTH_ACCESS_TOKEN_TTL_SECONDS" ? ttl : undefined } as never;
    expect(() => accessTokenTtlSeconds(config)).toThrow(/AUTH_ACCESS_TOKEN_TTL_SECONDS/);
  });
});
