import { describe, expect, it, vi } from "vitest";
import { needsProjectLoginEvidence, observedProjectLogin, recoverProjectLoginEvidence } from "./project-login-evidence";
const now = new Date("2026-09-07T03:00:00Z");
const observation = { id: "observed-1", sourceUrl: "https://site.example/", contentHash: "a".repeat(64), observedAt: now, blockedReason: null, observedEntrypoints: { login: ["https://site.example/login"] } };
const site = { id: "s1", domain: "site.example", loginEntrypointEvidence: [], accountCredentials: [{ id: "c1", status: "confirmed", confirmedAt: now, secretRef: "account-reference", emailAccount: { status: "used", secretRef: "mail-reference" } }] };

describe("recovery of observed project login entrypoints", () => {
  it("recovers a missing login address but never substitutes another ambiguous account", () => {
    expect(needsProjectLoginEvidence(site)).toBe(true);
    expect(needsProjectLoginEvidence({ ...site, accountCredentials: [...site.accountCredentials, { ...site.accountCredentials[0]!, id: "c2" }] })).toBe(false);
    expect(needsProjectLoginEvidence({ ...site, accountCredentials: [{ ...site.accountCredentials[0]!, secretRef: null }] })).toBe(false);
    expect(needsProjectLoginEvidence({ ...site, accountCredentials: [] })).toBe(false);
  });
  it("binds a same-domain login link to an immutable source observation", () => {
    const result = observedProjectLogin(site.domain, observation, now);
    expect(result).toMatchObject({ targetUrl: "https://site.example/login", sourceUrl: "https://site.example/", normalizedPath: "/login", observedAt: now });
    expect(observedProjectLogin(site.domain, { ...observation, contentHash: "b".repeat(64) }, now)!.evidenceHash).not.toBe(result!.evidenceHash);
  });
  it("opens the observed login form page rather than its POST endpoint", () => {
    const result = observedProjectLogin(site.domain, { ...observation,
      observedEntrypoints: { login: "https://site.example/api/session" },
      forms: [{ semanticType: "LOGIN", action: "https://site.example/api/session", pageUrl: "https://site.example/sign-in" }],
    }, now);
    expect(result?.targetUrl).toBe("https://site.example/sign-in");
  });
  it.each(["http://site.example/login", "https://other.example/login", "https://user:password@site.example/login", "https://site.example/login?token=hidden", "https://site.example/login#hidden", "https://site.example:8080/login"])("rejects unbound or unsanitized entrypoint %s", (login) => {
    expect(observedProjectLogin(site.domain, { ...observation, observedEntrypoints: { login } }, now)).toBeNull();
  });
  it("rejects blocked, stale, future and unrelated source observations", () => {
    expect(observedProjectLogin(site.domain, { ...observation, blockedReason: "robots_blocked" }, now)).toBeNull();
    expect(observedProjectLogin(site.domain, { ...observation, observedAt: new Date(NaN) }, now)).toBeNull();
    expect(observedProjectLogin(site.domain, observation, new Date(now.getTime() + 25 * 3600000))).toBeNull();
    expect(observedProjectLogin(site.domain, observation, new Date(now.getTime() - 2 * 60000))).toBeNull();
    expect(observedProjectLogin(site.domain, { ...observation, sourceUrl: "https://other.example/" }, now)).toBeNull();
  });
  it("persists only sanitized entrypoint evidence and reuses its unique receipt", async () => {
    const findMany = vi.fn().mockResolvedValue([{ ...observation, observedAt: new Date() }]);
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { anonymousSiteEnrichment: { findMany }, loginEntrypointEvidence: { createMany } };
    expect(await recoverProjectLoginEvidence(prisma as never, site)).toBe(true);
    expect(createMany.mock.calls[0]![0]).toMatchObject({ skipDuplicates: true, data: [expect.objectContaining({ siteId: "s1", targetUrl: "https://site.example/login" })] });
    expect(JSON.stringify(createMany.mock.calls)).not.toMatch(/account-reference|mail-reference/);
  });
});
