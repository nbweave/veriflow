import { ServiceUnavailableException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import type { AuthRedisService } from "./auth-redis.service";
import { revocationKey, TokenSessionService } from "./token-session.service";

describe("TokenSessionService", () => {
  it("shares revocation state across instances and sets TTL to the remaining token lifetime", async () => {
    const redis = new MemorySessionRedis();
    const firstInstance = new TokenSessionService(redis as never);
    const restartedInstance = new TokenSessionService(redis as never);
    const jti = "session-id-that-must-not-appear-in-redis";

    await firstInstance.revoke(jti, 1_060, 1_000);

    await expect(restartedInstance.isRevoked(jti)).resolves.toBe(true);
    expect(redis.lastTtlMs).toBe(60_000);
    expect(redis.lastKey).not.toContain(jti);
    expect(redis.lastKey).toMatch(/^auth:session:revoked:v1:[a-f0-9]{64}$/);

    redis.nowMs += 61_000;
    await expect(restartedInstance.isRevoked(jti)).resolves.toBe(false);
  });

  it("does not persist a revocation after the token has already expired", async () => {
    const redis = new MemorySessionRedis();
    await new TokenSessionService(redis as never).revoke("expired-session-identifier", 999, 1_000);
    expect(redis.lastKey).toBeUndefined();
  });

  it("fails closed with a generic error when shared session state is unavailable", async () => {
    const service = new TokenSessionService({
      exists: async () => { throw new Error("redis://user:CANARY_REDIS_PASSWORD@redis"); }
    } as never);

    try {
      await service.isRevoked("CANARY_SESSION_TOKEN");
      throw new Error("expected session lookup to fail closed");
    } catch (error) {
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      const response = JSON.stringify((error as ServiceUnavailableException).getResponse());
      expect(response).not.toContain("CANARY");
      expect(response).not.toContain("redis://");
    }
  });

  it("derives deterministic non-reversible revocation keys", () => {
    expect(revocationKey("same-jti")).toBe(revocationKey("same-jti"));
    expect(revocationKey("same-jti")).not.toBe(revocationKey("other-jti"));
  });
});

class MemorySessionRedis implements Pick<AuthRedisService, "setWithTtl" | "exists"> {
  private readonly values = new Map<string, number>();
  nowMs = 1_000_000;
  lastKey?: string;
  lastTtlMs?: number;

  async setWithTtl(key: string, ttlMs: number) {
    this.lastKey = key;
    this.lastTtlMs = ttlMs;
    this.values.set(key, this.nowMs + ttlMs);
  }

  async exists(key: string) {
    const expiresAt = this.values.get(key);
    if (expiresAt === undefined || expiresAt <= this.nowMs) {
      this.values.delete(key);
      return false;
    }
    return true;
  }
}
