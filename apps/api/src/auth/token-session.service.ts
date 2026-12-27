import { createHash } from "node:crypto";
import { Injectable, ServiceUnavailableException } from "@nestjs/common";
import { AuthRedisService } from "./auth-redis.service";

@Injectable()
export class TokenSessionService {
  constructor(private readonly redis: AuthRedisService) {}

  async revoke(jti: string, expiresAtSeconds: number, nowSeconds = Math.floor(Date.now() / 1_000)) {
    const ttlMs = Math.max(0, (expiresAtSeconds - nowSeconds) * 1_000);
    if (ttlMs === 0) return;
    try {
      await this.redis.setWithTtl(revocationKey(jti), ttlMs);
    } catch {
      throw authenticationStateUnavailable();
    }
  }

  async isRevoked(jti: string) {
    try {
      return await this.redis.exists(revocationKey(jti));
    } catch {
      throw authenticationStateUnavailable();
    }
  }
}

export function revocationKey(jti: string) {
  return `auth:session:revoked:v1:${createHash("sha256").update(jti).digest("hex")}`;
}

function authenticationStateUnavailable() {
  return new ServiceUnavailableException({
    message: "Authentication state is temporarily unavailable",
    code: "auth_state_unavailable"
  });
}
