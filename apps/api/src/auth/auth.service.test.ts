import { JwtService } from "@nestjs/jwt";
import { hash } from "bcryptjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as speakeasy from "speakeasy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { provisionUserTotpSecret } from "../common/secret-store";
import { AuthService } from "./auth.service";

const SECRET = "auth-service-secret-that-is-at-least-thirty-two-characters";
const ORIGINAL_SECRETS_DIR = process.env.SECRETS_DIR;

afterEach(() => {
  if (ORIGINAL_SECRETS_DIR === undefined) delete process.env.SECRETS_DIR;
  else process.env.SECRETS_DIR = ORIGINAL_SECRETS_DIR;
});

describe("AuthService sessions", () => {
  it("issues a short-lived access token with a unique jti", async () => {
    const jwt = new JwtService({ secret: SECRET, signOptions: { algorithm: "HS256", expiresIn: 900 } });
    const loginLimiter = {
      key: () => "private-pair-key",
      addressKey: () => "private-address-key",
      assertAllowed: vi.fn(async () => undefined),
      resetMany: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined)
    };
    const prisma = {
      user: {
        findUnique: vi.fn(async () => ({
          id: "user-1",
          email: "operator@example.com",
          role: "operator",
          isActive: true,
          passwordHash: await hash("correct-password", 4),
          totpEnabled: false,
          totpSecret: null,
          totpSecretRef: null
        }))
      }
    };
    const audit = { write: vi.fn(async () => undefined) };
    const service = new AuthService(prisma as never, jwt, loginLimiter as never, { revoke: vi.fn() } as never, audit as never);

    const result = await service.login("operator@example.com", "correct-password", undefined, "203.0.113.10");
    const claims = await jwt.verifyAsync<{ jti: string; iat: number; exp: number }>(result.accessToken);

    expect(claims.jti).toMatch(/^[a-f0-9-]{36}$/);
    expect(claims.exp - claims.iat).toBe(900);
    expect(result.user).toEqual({ sub: "user-1", email: "operator@example.com", role: "operator" });
    expect(result.user).not.toHaveProperty("jti");
    expect(loginLimiter.resetMany).toHaveBeenCalledWith(["private-pair-key", "private-address-key"]);
    expect(audit.write).toHaveBeenCalledWith({
      userId: "user-1",
      action: "auth.login.success",
      entity: "auth",
      metadata: { method: "password" }
    });
  });

  it("revokes the current jti until its expiration on logout", async () => {
    const revoke = vi.fn(async () => undefined);
    const service = new AuthService({} as never, {} as never, {} as never, { revoke } as never, { write: vi.fn() } as never);

    await expect(service.logout("session-identifier-123456", 2_000)).resolves.toEqual({ revoked: true });
    expect(revoke).toHaveBeenCalledWith("session-identifier-123456", 2_000);
  });

  it("audits rejected logins without credentials, identifiers, IP addresses, or Redis keys", async () => {
    const canaries = {
      email: "canary.login@example.com",
      password: "CANARY_LOGIN_PASSWORD",
      address: "203.0.113.177",
      privateKey: "CANARY_PRIVATE_REDIS_KEY"
    };
    const audit = { write: vi.fn(async () => undefined) };
    const loginLimiter = {
      key: () => canaries.privateKey,
      addressKey: () => `${canaries.privateKey}-address`,
      assertAllowed: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined)
    };
    const service = new AuthService(
      { user: { findUnique: vi.fn(async () => null) } } as never,
      {} as never,
      loginLimiter as never,
      {} as never,
      audit as never
    );

    await expect(service.login(canaries.email, canaries.password, undefined, canaries.address)).rejects.toThrow("Invalid credentials");
    const serializedAudit = JSON.stringify(audit.write.mock.calls);
    for (const canary of Object.values(canaries)) expect(serializedAudit).not.toContain(canary);
    expect(audit.write).toHaveBeenCalledWith({
      action: "auth.login.failure",
      entity: "auth",
      metadata: { reason: "credentials_rejected" }
    });
  });

  it("keeps auth success and failure behavior stable if the audit store is unavailable", async () => {
    const audit = { write: vi.fn(async () => { throw new Error("CANARY_AUDIT_DATABASE_SECRET"); }) };
    const loginLimiter = {
      key: () => "pair",
      addressKey: () => "address",
      assertAllowed: vi.fn(async () => undefined),
      recordFailure: vi.fn(async () => undefined)
    };
    const service = new AuthService(
      { user: { findUnique: vi.fn(async () => null) } } as never,
      {} as never,
      loginLimiter as never,
      {} as never,
      audit as never
    );

    await expect(service.login("operator@example.com", "wrong-password")).rejects.toThrow("Invalid credentials");
  });

  it("authenticates admin TOTP through an opaque runtime secret reference", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-auth-totp-"));
    process.env.SECRETS_DIR = directory;
    const base32 = "JBSWY3DPEHPK3PXP";
    const ref = await provisionUserTotpSecret("admin@example.com", base32);
    const service = adminAuthService({ totpSecretRef: ref, totpSecret: "CANARY_LEGACY_MUST_NOT_BE_USED" });
    const token = speakeasy.totp({ secret: base32, encoding: "base32" });

    const result = await service.login("admin@example.com", "correct-password", token);

    expect(result.user).toMatchObject({ email: "admin@example.com", role: "admin" });
    expect(JSON.stringify(result)).not.toContain(base32);
    expect(JSON.stringify(result)).not.toContain(ref);
  });

  it("keeps legacy plaintext readable only when no reference exists", async () => {
    const base32 = "JBSWY3DPEHPK3PXP";
    const service = adminAuthService({ totpSecretRef: null, totpSecret: base32 });
    const token = speakeasy.totp({ secret: base32, encoding: "base32" });

    await expect(service.login("admin@example.com", "correct-password", token)).resolves.toHaveProperty("accessToken");
  });

  it("fails closed instead of falling back to plaintext when a TOTP ref is unresolved", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-auth-totp-missing-"));
    process.env.SECRETS_DIR = directory;
    const service = adminAuthService({
      totpSecretRef: "totp_000000000000000000000000",
      totpSecret: "JBSWY3DPEHPK3PXP"
    });

    await expect(service.login("admin@example.com", "correct-password", "123456"))
      .rejects.toMatchObject({ status: 503 });
  });
});

function adminAuthService(totpFields: { totpSecretRef: string | null; totpSecret: string | null }) {
  const jwt = new JwtService({ secret: SECRET, signOptions: { algorithm: "HS256", expiresIn: 900 } });
  const loginLimiter = {
    key: () => "pair",
    addressKey: () => "address",
    assertAllowed: vi.fn(async () => undefined),
    resetMany: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => undefined)
  };
  const prisma = {
    user: {
      findUnique: vi.fn(async () => ({
        id: "admin-1",
        email: "admin@example.com",
        role: "admin",
        isActive: true,
        passwordHash: await hash("correct-password", 4),
        totpEnabled: true,
        ...totpFields
      }))
    }
  };
  return new AuthService(
    prisma as never,
    jwt,
    loginLimiter as never,
    { revoke: vi.fn() } as never,
    { write: vi.fn(async () => undefined) } as never
  );
}
