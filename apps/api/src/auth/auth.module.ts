import { Global, Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { RolesGuard } from "../common/roles.guard";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { AuthRedisService } from "./auth-redis.service";
import { LoginRateLimiter } from "./login-rate-limiter";
import { TokenSessionService } from "./token-session.service";

const JWT_SECRET_MIN_LENGTH = 32;
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "development-secret-change-me",
  "change-this-jwt-secret-min-32-chars"
]);

export function requireJwtSecret(config: Pick<ConfigService, "get">) {
  const secret = config.get<string>("JWT_SECRET")?.trim();
  if (!secret) {
    throw new Error("JWT_SECRET is required");
  }
  if (secret.length < JWT_SECRET_MIN_LENGTH) {
    throw new Error(`JWT_SECRET must contain at least ${JWT_SECRET_MIN_LENGTH} characters`);
  }
  if (KNOWN_PLACEHOLDER_SECRETS.has(secret)) {
    throw new Error("JWT_SECRET must not use a documented placeholder value");
  }
  return secret;
}

export function accessTokenTtlSeconds(config: Pick<ConfigService, "get">) {
  const raw = config.get<string>("AUTH_ACCESS_TOKEN_TTL_SECONDS")?.trim();
  if (!raw) return 10_800;
  const ttl = Number(raw);
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 10_800) {
    throw new Error("AUTH_ACCESS_TOKEN_TTL_SECONDS must be an integer between 60 and 10800");
  }
  return ttl;
}

@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: requireJwtSecret(config),
        signOptions: { algorithm: "HS256", expiresIn: accessTokenTtlSeconds(config) },
        verifyOptions: { algorithms: ["HS256"] }
      })
    })
  ],
  controllers: [AuthController],
  providers: [AuthRedisService, AuthService, LoginRateLimiter, TokenSessionService, JwtAuthGuard, RolesGuard],
  exports: [AuthService, JwtModule, AuthRedisService, TokenSessionService, JwtAuthGuard, RolesGuard]
})
export class AuthModule {}
