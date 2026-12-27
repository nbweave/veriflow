import { ForbiddenException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { describe, expect, it, vi } from "vitest";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { authCookieNames } from "../auth/auth-session-cookie";

const SECRET = "guard-test-secret-that-is-at-least-thirty-two-characters";

describe("JwtAuthGuard", () => {
  it("checks the current database state on every request and immediately rejects a deactivated user", async () => {
    const jwt = new JwtService({ secret: SECRET, signOptions: { algorithm: "HS256" } });
    const token = await accessToken(jwt);
    const active = { value: true };
    const prisma = {
      user: {
        findUnique: vi.fn(async () => active.value
          ? { id: "user-1", email: "current@example.com", role: "admin", isActive: true }
          : { id: "user-1", email: "current@example.com", role: "admin", isActive: false })
      }
    };
    const guard = new JwtAuthGuard(jwt, prisma as never, { isRevoked: async () => false } as never);
    const first = executionContext(token);

    await expect(guard.canActivate(first.context)).resolves.toBe(true);
    expect(first.request.user).toMatchObject({ sub: "user-1", email: "current@example.com", role: "admin" });

    active.value = false;
    await expect(guard.canActivate(executionContext(token).context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(2);
  });

  it("rejects a token revoked by another API instance", async () => {
    const jwt = new JwtService({ secret: SECRET });
    const token = await accessToken(jwt);
    const guard = new JwtAuthGuard(jwt, activePrisma() as never, { isRevoked: async () => true } as never);
    await expect(guard.canActivate(executionContext(token).context)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("rejects malformed, expired, and legacy tokens without jti", async () => {
    const jwt = new JwtService({ secret: SECRET });
    const expired = await jwt.signAsync({ sub: "user-1", jti: "expired-session-id" }, { expiresIn: -1 });
    const withoutJti = await jwt.signAsync({ sub: "user-1" }, { expiresIn: 60 });
    const guard = new JwtAuthGuard(jwt, activePrisma() as never, { isRevoked: async () => false } as never);

    for (const token of ["not-a-jwt", expired, withoutJti]) {
      await expect(guard.canActivate(executionContext(token).context)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it("does not reflect bearer tokens or backend secrets in authentication errors", async () => {
    const jwt = new JwtService({ secret: SECRET });
    const guard = new JwtAuthGuard(jwt, activePrisma() as never, { isRevoked: async () => false } as never);
    const canary = "CANARY_RAW_BEARER_TOKEN";
    try {
      await guard.canActivate(executionContext(canary).context);
      throw new Error("expected malformed token to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(UnauthorizedException);
      expect(JSON.stringify((error as UnauthorizedException).getResponse())).not.toContain(canary);
    }
  });

  it("fails closed if the revocation store is unavailable", async () => {
    const jwt = new JwtService({ secret: SECRET });
    const token = await accessToken(jwt);
    const guard = new JwtAuthGuard(jwt, activePrisma() as never, {
      isRevoked: async () => { throw new ServiceUnavailableException("Authentication state is temporarily unavailable"); }
    } as never);
    await expect(guard.canActivate(executionContext(token).context)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("accepts HttpOnly cookie auth and requires double-submit CSRF on mutations", async () => {
    const jwt = new JwtService({ secret: SECRET });
    const token = await accessToken(jwt);
    const guard = new JwtAuthGuard(jwt, activePrisma() as never, { isRevoked: async () => false } as never);

    await expect(guard.canActivate(cookieExecutionContext(token, "GET").context)).resolves.toBe(true);
    await expect(guard.canActivate(cookieExecutionContext(token, "POST").context)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(guard.canActivate(cookieExecutionContext(token, "POST", "csrf-token").context)).resolves.toBe(true);
  });
});

async function accessToken(jwt: JwtService) {
  return jwt.signAsync({
    sub: "user-1",
    email: "stale@example.com",
    role: "operator",
    jti: "session-identifier-123456"
  }, { expiresIn: 60 });
}

function activePrisma() {
  return {
    user: {
      findUnique: vi.fn(async () => ({ id: "user-1", email: "current@example.com", role: "operator", isActive: true }))
    }
  };
}

function executionContext(token?: string) {
  const request = { method: "GET", headers: token === undefined ? {} : { authorization: `Bearer ${token}` } } as { method: string; headers: Record<string, string>; user?: unknown };
  return {
    request,
    context: {
      switchToHttp: () => ({ getRequest: () => request })
    } as never
  };
}

function cookieExecutionContext(token: string, method: string, csrf?: string) {
  const names = authCookieNames(false);
  const request = {
    method,
    headers: {
      cookie: `${names.session}=${token}; ${names.csrf}=csrf-token`,
      ...(csrf ? { "x-csrf-token": csrf } : {})
    },
    user: undefined
  };
  return {
    request,
    context: { switchToHttp: () => ({ getRequest: () => request }) } as never
  };
}
