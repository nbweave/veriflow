import { createHmac } from "node:crypto";
import { HttpException, HttpStatus, Injectable, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AuthRedisService } from "./auth-redis.service";

@Injectable()
export class LoginRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly blockMs: number;
  private readonly keySecret: string;

  constructor(
    config: ConfigService,
    private readonly redis: AuthRedisService
  ) {
    this.maxAttempts = readPositiveInteger(config.get<string>("AUTH_LOGIN_MAX_ATTEMPTS", "5"), 5, 100);
    this.windowMs = readPositiveInteger(config.get<string>("AUTH_LOGIN_WINDOW_MS", "900000"), 900_000, 86_400_000);
    this.blockMs = readPositiveInteger(config.get<string>("AUTH_LOGIN_BLOCK_MS", "900000"), 900_000, 86_400_000);
    this.keySecret = config.get<string>("AUTH_RATE_LIMIT_KEY_SECRET")?.trim() || config.get<string>("JWT_SECRET")?.trim() || "";
    if (this.keySecret.length < 32) throw new Error("AUTH_RATE_LIMIT_KEY_SECRET or JWT_SECRET must contain at least 32 characters");
  }

  key(email: string, address?: string) {
    return this.privateKey("pair", address?.trim() || "unknown", email.toLowerCase().trim());
  }

  addressKey(address?: string) {
    return this.privateKey("address", address?.trim() || "unknown");
  }

  async assertAllowed(key: string) {
    const retryAfterMs = await this.redisCall(() => this.redis.blockedTtl(this.blockedKey(key)));
    if (!Number.isFinite(retryAfterMs) || retryAfterMs === -1 || retryAfterMs < -2) throw throttleUnavailable();
    if (retryAfterMs === -2) return;
    if (retryAfterMs <= 0) return;
    const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    throw new HttpException(
      {
        message: "Too many failed login attempts",
        retryAfterSeconds
      },
      HttpStatus.TOO_MANY_REQUESTS
    );
  }

  async recordFailure(key: string) {
    await this.redisCall(() => this.redis.recordLoginFailure(
      this.failureKey(key),
      this.blockedKey(key),
      this.maxAttempts,
      this.windowMs,
      this.blockMs
    ));
  }

  async reset(key: string) {
    await this.redisCall(() => this.redis.delete([this.failureKey(key), this.blockedKey(key)]));
  }

  async resetMany(keys: string[]) {
    await this.redisCall(() => this.redis.delete(
      [...new Set(keys)].flatMap((key) => [this.failureKey(key), this.blockedKey(key)])
    ));
  }

  private privateKey(scope: string, ...parts: string[]) {
    const digest = createHmac("sha256", this.keySecret).update([scope, ...parts].join("\0")).digest("hex");
    return `auth:login:v1:${scope}:${digest}`;
  }

  private failureKey(key: string) {
    return `${key}:failures`;
  }

  private blockedKey(key: string) {
    return `${key}:blocked`;
  }

  private async redisCall<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw throttleUnavailable();
    }
  }
}

function throttleUnavailable() {
  return new ServiceUnavailableException({
    message: "Authentication throttling is temporarily unavailable",
    code: "auth_throttle_unavailable"
  });
}

function readPositiveInteger(input: string | undefined, fallback: number, max: number) {
  const value = Number(input);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}
