import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ConfigService } from "@nestjs/config";
import type { Request, Response } from "express";

const HOST_SESSION_COOKIE = "__Host-veriflow_session";
const HOST_CSRF_COOKIE = "__Host-veriflow_csrf";
const DEV_SESSION_COOKIE = "veriflow_session";
const DEV_CSRF_COOKIE = "veriflow_csrf";

export function issueAuthCookies(
  response: Response,
  token: string,
  config: Pick<ConfigService, "get">
) {
  const secure = authCookiesAreSecure(config);
  const names = authCookieNames(secure);
  const maxAge = accessCookieTtlMs(config);
  const csrfToken = randomBytes(32).toString("base64url");
  response.cookie(names.session, token, {
    httpOnly: true,
    secure,
    sameSite: "strict",
    path: "/",
    maxAge
  });
  response.cookie(names.csrf, csrfToken, {
    httpOnly: false,
    secure,
    sameSite: "strict",
    path: "/",
    maxAge
  });
}

export function clearAuthCookies(response: Response, config: Pick<ConfigService, "get">) {
  const secure = authCookiesAreSecure(config);
  const options = { secure, sameSite: "strict" as const, path: "/" };
  const names = authCookieNames(secure);
  response.clearCookie(names.session, { ...options, httpOnly: true });
  response.clearCookie(names.csrf, { ...options, httpOnly: false });
}

export function readCookieAuthentication(request: Request): { token: string; csrfToken: string | null } | null {
  const cookies = parseCookies(request.headers.cookie);
  for (const names of [authCookieNames(true), authCookieNames(false)]) {
    const tokens = cookies.get(names.session) ?? [];
    if (tokens.length > 1) return null;
    if (tokens.length === 1 && tokens[0]) {
      const csrf = cookies.get(names.csrf) ?? [];
      return { token: tokens[0], csrfToken: csrf.length === 1 ? csrf[0] : null };
    }
  }
  return null;
}

export function hasValidCsrf(request: Request, csrfCookie: string | null): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())) return true;
  const header = request.headers["x-csrf-token"];
  const csrfHeader = Array.isArray(header) ? null : header?.trim();
  if (!csrfCookie || !csrfHeader || csrfCookie.length > 256 || csrfHeader.length !== csrfCookie.length) return false;
  return timingSafeEqual(Buffer.from(csrfCookie), Buffer.from(csrfHeader));
}

export function authCookieNames(secure: boolean) {
  return secure
    ? { session: HOST_SESSION_COOKIE, csrf: HOST_CSRF_COOKIE }
    : { session: DEV_SESSION_COOKIE, csrf: DEV_CSRF_COOKIE };
}

function authCookiesAreSecure(config: Pick<ConfigService, "get">) {
  const explicit = config.get<string>("AUTH_COOKIE_SECURE")?.trim().toLowerCase();
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  return config.get<string>("NODE_ENV") === "production" || process.env.NODE_ENV === "production";
}

function accessCookieTtlMs(config: Pick<ConfigService, "get">) {
  const seconds = Number(config.get<string>("AUTH_ACCESS_TOKEN_TTL_SECONDS", "10800"));
  return (Number.isInteger(seconds) && seconds >= 60 && seconds <= 10_800 ? seconds : 10_800) * 1_000;
}

function parseCookies(header: string | undefined): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const part of (header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try {
      const values = result.get(name) ?? [];
      values.push(decodeURIComponent(value));
      result.set(name, values);
    } catch {
      return new Map();
    }
  }
  return result;
}
