import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { authCookieNames, hasValidCsrf, issueAuthCookies, readCookieAuthentication } from "./auth-session-cookie";

describe("auth session cookies", () => {
  it("issues host-only HttpOnly session and separate strict CSRF cookies in production", () => {
    const cookie = vi.fn();
    issueAuthCookies({ cookie } as unknown as Response, "signed-jwt", config({ NODE_ENV: "production" }));
    const names = authCookieNames(true);

    expect(cookie).toHaveBeenCalledWith(names.session, "signed-jwt", expect.objectContaining({
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: "/",
      maxAge: 10_800_000
    }));
    expect(cookie).toHaveBeenCalledWith(names.csrf, expect.any(String), expect.objectContaining({ httpOnly: false, secure: true }));
  });

  it("accepts matching CSRF only for cookie-authenticated mutations", () => {
    const names = authCookieNames(true);
    const request = {
      method: "POST",
      headers: {
        cookie: `${names.session}=jwt; ${names.csrf}=csrf-value`,
        "x-csrf-token": "csrf-value"
      }
    } as unknown as Request;
    const auth = readCookieAuthentication(request);

    expect(auth).toEqual({ token: "jwt", csrfToken: "csrf-value" });
    expect(hasValidCsrf(request, auth?.csrfToken ?? null)).toBe(true);
    expect(hasValidCsrf({ ...request, headers: { ...request.headers, "x-csrf-token": "wrong" } } as unknown as Request, auth?.csrfToken ?? null)).toBe(false);
  });

  it("rejects duplicate session cookies", () => {
    const names = authCookieNames(false);
    const request = { method: "GET", headers: { cookie: `${names.session}=one; ${names.session}=two` } } as unknown as Request;
    expect(readCookieAuthentication(request)).toBeNull();
  });
});

function config(values: Record<string, string>) {
  return { get: (key: string, fallback?: string) => values[key] ?? fallback } as never;
}
