import { CanActivate, ExecutionContext, ForbiddenException, Injectable, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { UserRole } from "@prisma/client";
import { TokenSessionService } from "../auth/token-session.service";
import { PrismaService } from "../prisma/prisma.service";
import type { AuthenticatedRequest, AuthenticatedUser } from "./authenticated-request";
import { hasValidCsrf, readCookieAuthentication } from "../auth/auth-session-cookie";

interface JwtAccessClaims {
  sub?: unknown;
  email?: unknown;
  role?: unknown;
  jti?: unknown;
  exp?: unknown;
}

export interface AuthenticatedSessionUser extends AuthenticatedUser {
  jti: string;
  exp: number;
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly sessions: TokenSessionService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const header = request.headers.authorization;
    const bearerToken = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
    const cookieAuth = bearerToken ? null : readCookieAuthentication(request);
    const token = bearerToken ?? cookieAuth?.token;
    if (!token) throw new UnauthorizedException("Missing access token");
    if (cookieAuth && !hasValidCsrf(request, cookieAuth.csrfToken)) {
      throw new ForbiddenException({ message: "Invalid CSRF token", code: "csrf_invalid" });
    }

    let claims: JwtAccessClaims;
    try {
      claims = await this.jwtService.verifyAsync<JwtAccessClaims>(token);
    } catch {
      throw new UnauthorizedException("Invalid bearer token");
    }

    if (!isAccessClaims(claims)) throw new UnauthorizedException("Invalid bearer token");
    if (await this.sessions.isRevoked(claims.jti)) throw new UnauthorizedException("Invalid bearer token");

    let user: { id: string; email: string; role: UserRole; isActive: boolean } | null;
    try {
      user = await this.prisma.user.findUnique({
        where: { id: claims.sub },
        select: { id: true, email: true, role: true, isActive: true }
      });
    } catch {
      throw new ServiceUnavailableException({
        message: "Authentication state is temporarily unavailable",
        code: "auth_state_unavailable"
      });
    }
    if (!user?.isActive) throw new UnauthorizedException("Invalid bearer token");

    request.user = {
      sub: user.id,
      email: user.email,
      role: user.role,
      jti: claims.jti,
      exp: claims.exp
    } as AuthenticatedSessionUser;
    return true;
  }
}

function isAccessClaims(claims: JwtAccessClaims): claims is JwtAccessClaims & { sub: string; jti: string; exp: number } {
  return typeof claims.sub === "string" && claims.sub.length > 0 &&
    typeof claims.jti === "string" && claims.jti.length >= 16 &&
    typeof claims.exp === "number" && Number.isFinite(claims.exp);
}
