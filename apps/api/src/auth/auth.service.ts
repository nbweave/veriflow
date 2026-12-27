import { randomUUID } from "node:crypto";
import { HttpException, HttpStatus, Injectable, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { compare } from "bcryptjs";
import { totp } from "speakeasy";
import { AuditService } from "../common/audit.service";
import { readUserTotpSecret } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { LoginRateLimiter } from "./login-rate-limiter";
import { TokenSessionService } from "./token-session.service";

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly loginLimiter: LoginRateLimiter,
    private readonly sessions: TokenSessionService,
    private readonly audit: AuditService
  ) {}

  async login(email: string, password: string, totpCode?: string, address?: string) {
    try {
      return await this.performLogin(email, password, totpCode, address);
    } catch (error) {
      await this.writeAuditBestEffort({
        action: "auth.login.failure",
        entity: "auth",
        metadata: { reason: loginFailureReason(error) }
      });
      throw error;
    }
  }

  private async performLogin(email: string, password: string, totpCode?: string, address?: string) {
    const rateLimitKey = this.loginLimiter.key(email, address);
    const addressRateLimitKey = this.loginLimiter.addressKey(address);
    await this.loginLimiter.assertAllowed(rateLimitKey);
    await this.loginLimiter.assertAllowed(addressRateLimitKey);
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
    if (!user || !user.isActive) return this.rejectLogin([rateLimitKey, addressRateLimitKey]);

    const validPassword = await compare(password, user.passwordHash);
    if (!validPassword) return this.rejectLogin([rateLimitKey, addressRateLimitKey]);

    if (user.role === "admin" && user.totpEnabled) {
      if (!totpCode) return this.rejectLogin([rateLimitKey, addressRateLimitKey], "TOTP code is required");
      let totpSecret: string | null;
      try {
        totpSecret = await readUserTotpSecret(user.totpSecretRef, user.totpSecret);
      } catch {
        throw new ServiceUnavailableException("Authentication dependency unavailable");
      }
      if (!totpSecret) return this.rejectLogin([rateLimitKey, addressRateLimitKey], "TOTP code is required");
      const validTotp = totp.verify({
        secret: totpSecret,
        encoding: "base32",
        token: totpCode,
        window: 1
      });
      if (!validTotp) return this.rejectLogin([rateLimitKey, addressRateLimitKey], "Invalid TOTP code");
    }

    // A successful authentication proves both the email/IP pair and the
    // source address are legitimate. Clear both counters atomically so old
    // failures cannot accumulate into a false address-wide lockout.
    await this.loginLimiter.resetMany([rateLimitKey, addressRateLimitKey]);
    const payload = { sub: user.id, email: user.email, role: user.role, jti: randomUUID() };
    const result = {
      accessToken: await this.jwt.signAsync(payload),
      user: { sub: user.id, email: user.email, role: user.role }
    };
    await this.writeAuditBestEffort({
      userId: user.id,
      action: "auth.login.success",
      entity: "auth",
      metadata: { method: user.role === "admin" && user.totpEnabled ? "password_totp" : "password" }
    });
    return result;
  }

  async logout(jti: string, expiresAtSeconds: number) {
    await this.sessions.revoke(jti, expiresAtSeconds);
    return { revoked: true };
  }

  private async rejectLogin(keys: string[], message = "Invalid credentials"): Promise<never> {
    await Promise.all(keys.map((key) => this.loginLimiter.recordFailure(key)));
    throw new UnauthorizedException(message);
  }

  private async writeAuditBestEffort(input: Parameters<AuditService["write"]>[0]) {
    try {
      await this.audit.write(input);
    } catch {
      // Authentication availability and its generic error contract must not
      // depend on a secondary audit write.
    }
  }
}

function loginFailureReason(error: unknown) {
  if (error instanceof HttpException) {
    if (error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) return "throttled";
    if (error.getStatus() === HttpStatus.SERVICE_UNAVAILABLE) return "auth_dependency_unavailable";
    if (error.getStatus() === HttpStatus.UNAUTHORIZED) return "credentials_rejected";
  }
  return "internal_failure";
}
