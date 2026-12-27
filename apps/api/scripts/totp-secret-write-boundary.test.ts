import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("user provisioning TOTP persistence boundary", () => {
  it.each(["seed.ts", "create-user.ts"])("stores only a TOTP ref in User writes: %s", (name) => {
    const source = readFileSync(join(process.cwd(), "apps/api/scripts", name), "utf8");

    expect(source).toContain("provisionUserTotpSecret");
    expect(source).toContain("totpSecretRef");
    expect(source.match(/totpSecret:\s*null/g)?.length).toBeGreaterThanOrEqual(2);
    expect(source).not.toMatch(/totpSecret:\s*(?:totpSecret|secret\??\.base32)/);
  });
});
