import { HttpException, ServiceUnavailableException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import type { AuthRedisService } from "./auth-redis.service";
import { LoginRateLimiter } from "./login-rate-limiter";

function config(values: Record<string, string> = {}) {
  return {
    get: (key: string, fallback?: string) => values[key] ?? (key === "JWT_SECRET" ? "test-secret-that-is-at-least-thirty-two-characters" : fallback)
  } as never;
}

describe("LoginRateLimiter", () => {
  it("shares blocks across instances and preserves them across an API instance restart", async () => {
    const redis = new MemoryAuthRedis();
    const values = { AUTH_LOGIN_MAX_ATTEMPTS: "3", AUTH_LOGIN_WINDOW_MS: "60000", AUTH_LOGIN_BLOCK_MS: "30000" };
    const firstInstance = new LoginRateLimiter(config(values), redis as never);
    const secondInstance = new LoginRateLimiter(config(values), redis as never);
    const key = firstInstance.key("Admin@Example.com", "203.0.113.7");

    redis.now = 1_000;
    await firstInstance.recordFailure(key);
    redis.now = 2_000;
    await secondInstance.recordFailure(key);
    redis.now = 3_000;
    await firstInstance.recordFailure(key);

    const restartedInstance = new LoginRateLimiter(config(values), redis as never);
    redis.now = 4_000;
    await expect(restartedInstance.assertAllowed(key)).rejects.toBeInstanceOf(HttpException);
    redis.now = 34_000;
    await expect(restartedInstance.assertAllowed(key)).resolves.toBeUndefined();
  });

  it("uses privacy-preserving keys instead of raw email or IP values", () => {
    const limiter = new LoginRateLimiter(config(), new MemoryAuthRedis() as never);
    const key = limiter.key("Admin@Example.com", "203.0.113.9");
    const addressKey = limiter.addressKey("203.0.113.9");

    expect(key).not.toContain("admin@example.com");
    expect(key).not.toContain("203.0.113.9");
    expect(addressKey).not.toContain("203.0.113.9");
    expect(key).toMatch(/^auth:login:v1:pair:[a-f0-9]{64}$/);
  });

  it("resets a shared email/address bucket after successful login", async () => {
    const redis = new MemoryAuthRedis();
    const limiter = new LoginRateLimiter(config({ AUTH_LOGIN_MAX_ATTEMPTS: "2" }), redis as never);
    const key = limiter.key("operator@example.com", "203.0.113.8");
    redis.now = 1_000;
    await limiter.recordFailure(key);
    await limiter.reset(key);
    redis.now = 2_000;
    await expect(limiter.assertAllowed(key)).resolves.toBeUndefined();
  });

  it("resets both pair and address buckets after a successful login", async () => {
    const redis = new MemoryAuthRedis();
    const limiter = new LoginRateLimiter(config({ AUTH_LOGIN_MAX_ATTEMPTS: "2" }), redis as never);
    const pairKey = limiter.key("operator@example.com", "203.0.113.8");
    const addressKey = limiter.addressKey("203.0.113.8");
    redis.now = 1_000;
    await limiter.recordFailure(pairKey);
    await limiter.recordFailure(addressKey);
    await limiter.resetMany([pairKey, addressKey, pairKey]);
    redis.now = 2_000;
    await expect(Promise.all([limiter.assertAllowed(pairKey), limiter.assertAllowed(addressKey)])).resolves.toEqual([undefined, undefined]);
  });

  it("fails closed without exposing identifiers when Redis is unavailable", async () => {
    const redis = { blockedTtl: async () => { throw new Error("redis://user:secret@internal"); } };
    const limiter = new LoginRateLimiter(config(), redis as never);
    const key = limiter.key("operator@example.com", "203.0.113.8");

    try {
      await limiter.assertAllowed(key);
      throw new Error("expected throttling to fail closed");
    } catch (error) {
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect(JSON.stringify((error as ServiceUnavailableException).getResponse())).not.toContain("operator@example.com");
      expect(JSON.stringify((error as ServiceUnavailableException).getResponse())).not.toContain("secret");
    }
  });

  it.each([-1, Number.NaN])("fails closed for corrupt Redis TTL state %s", async (ttl) => {
    const limiter = new LoginRateLimiter(config(), { blockedTtl: async () => ttl } as never);
    await expect(limiter.assertAllowed(limiter.addressKey("203.0.113.8"))).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

class MemoryAuthRedis implements Pick<AuthRedisService, "blockedTtl" | "recordLoginFailure" | "delete"> {
  private readonly failures = new Map<string, { count: number; expiresAt: number }>();
  private readonly blocks = new Map<string, number>();
  now = 0;

  async blockedTtl(key: string) {
    const expiresAt = this.blocks.get(key);
    if (expiresAt === undefined || expiresAt <= this.now) return -2;
    return expiresAt - this.now;
  }

  async recordLoginFailure(
    failureKey: string,
    blockedKey: string,
    maxAttempts: number,
    windowMs: number,
    blockMs: number
  ) {
    const now = this.now;
    const previous = this.failures.get(failureKey);
    const bucket = !previous || previous.expiresAt <= now ? { count: 0, expiresAt: now + windowMs } : previous;
    bucket.count += 1;
    if (bucket.count >= maxAttempts) {
      this.blocks.set(blockedKey, now + blockMs);
      this.failures.delete(failureKey);
      return blockMs;
    }
    this.failures.set(failureKey, bucket);
    return 0;
  }

  async delete(keys: string[]) {
    for (const key of keys) {
      this.failures.delete(key);
      this.blocks.delete(key);
    }
  }
}
