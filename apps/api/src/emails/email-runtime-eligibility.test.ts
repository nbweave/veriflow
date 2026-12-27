import { describe, expect, it, vi } from "vitest";
import {
  EMAIL_RUNTIME_PASSWORD_MAX_LENGTH,
  EMAIL_RUNTIME_PROVIDER_UNSUPPORTED,
  EMAIL_RUNTIME_SECRET_UNAVAILABLE,
  hasUsableEmailRuntimeSecret,
  resolveEmailRuntimeReadiness,
  resolveSupportedEmailRuntimeProvider
} from "./email-runtime-eligibility";

describe("email runtime eligibility", () => {
  it.each([
    [{ provider: "rambler.ru" }, "rambler.ru"],
    [{ provider: "mail.rambler.ru" }, "rambler.ru"],
    [{ provider: "OUTLOOK.COM" }, "outlook.com"],
    [{ email: "operator@hotmail.com" }, "hotmail.com"],
    [{ email: "operator@live.com", provider: " " }, "live.com"],
    [{ provider: "mail.mail.ru" }, "mail.ru"],
    [{ email: "operator@bk.ru" }, "bk.ru"],
    [{ email: "operator@list.ru" }, "list.ru"],
    [{ email: "operator@inbox.ru" }, "inbox.ru"],
    [{ provider: "gmail.com" }, "gmail.com"],
    [{ email: "operator@googlemail.com", provider: " " }, "googlemail.com"]
  ] as const)("normalizes implemented IMAP providers", (account, provider) => {
    expect(resolveSupportedEmailRuntimeProvider(account)).toBe(provider);
  });

  it("does not hide an explicitly unsupported provider behind the email domain", () => {
    expect(resolveSupportedEmailRuntimeProvider({
      email: "operator@outlook.com",
      provider: "example.net"
    })).toBeNull();
  });

  it.each(["outlook.com", "@outlook.com", "operator@"])(
    "does not treat a malformed email as a provider fallback: %s",
    (email) => {
      expect(resolveSupportedEmailRuntimeProvider({ email })).toBeNull();
    }
  );

  it("returns a usable runtime secret only after provider and registry validation", async () => {
    const readSecret = vi.fn(async () => ({ password: "mailbox-password" }));

    await expect(resolveEmailRuntimeReadiness({
      email: "operator@outlook.com",
      provider: null,
      secretRef: "email-secret"
    }, readSecret)).resolves.toEqual({
      ready: true,
      provider: "outlook.com",
      password: "mailbox-password"
    });
    expect(readSecret).toHaveBeenCalledWith("email-secret");
  });

  it("fails before reading a secret for an unsupported provider", async () => {
    const readSecret = vi.fn(async () => ({ password: "must-not-be-read" }));

    await expect(resolveEmailRuntimeReadiness({
      email: "operator@example.net",
      provider: "example.net",
      secretRef: "email-secret"
    }, readSecret)).resolves.toEqual({
      ready: false,
      code: EMAIL_RUNTIME_PROVIDER_UNSUPPORTED
    });
    expect(readSecret).not.toHaveBeenCalled();
  });

  it.each([
    ["missing ref", { provider: "rambler.ru" }, null],
    ["dangling ref", { provider: "rambler.ru", secretRef: "missing" }, null],
    ["missing password", { provider: "rambler.ru", secretRef: "secret" }, {}],
    ["blank password", { provider: "rambler.ru", secretRef: "secret" }, { password: "   " }]
  ])("fails closed with a stable code for %s", async (_label, account, material) => {
    await expect(resolveEmailRuntimeReadiness(
      account,
      vi.fn(async () => material)
    )).resolves.toEqual({
      ready: false,
      code: EMAIL_RUNTIME_SECRET_UNAVAILABLE
    });
  });

  it("rejects an anomalously long password", async () => {
    await expect(resolveEmailRuntimeReadiness(
      { provider: "rambler.ru", secretRef: "secret" },
      vi.fn(async () => ({ password: "x".repeat(EMAIL_RUNTIME_PASSWORD_MAX_LENGTH + 1) }))
    )).resolves.toEqual({
      ready: false,
      code: EMAIL_RUNTIME_SECRET_UNAVAILABLE
    });
  });

  it("does not expose registry errors or secret references", async () => {
    const result = await resolveEmailRuntimeReadiness(
      { provider: "rambler.ru", secretRef: "CANARY-SECRET-REF" },
      vi.fn(async () => {
        throw new Error("registry failed for CANARY-SECRET-REF with CANARY-PASSWORD");
      })
    );

    expect(result).toEqual({ ready: false, code: EMAIL_RUNTIME_SECRET_UNAVAILABLE });
    expect(JSON.stringify(result)).not.toContain("CANARY");
  });

  it("keeps the boolean compatibility helper on the same provider and secret contract", async () => {
    const readSecret = vi.fn(async () => ({ password: "mailbox-password" }));

    await expect(hasUsableEmailRuntimeSecret({
      email: "operator@outlook.com",
      provider: null,
      secretRef: "email-secret"
    }, readSecret)).resolves.toBe(true);
    await expect(hasUsableEmailRuntimeSecret({
      email: "operator@example.test",
      provider: "gmail.com",
      secretRef: "email-secret"
    }, readSecret)).resolves.toBe(true);
  });
});
