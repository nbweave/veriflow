import { describe, expect, it, vi } from "vitest";
import { buildFirst10Portfolio } from "./platform-first10-portfolio";

const now = new Date("2026-08-14T00:00:00.000Z");

describe("buildFirst10Portfolio", () => {
  it("uses current evidence for READY and history only for ranking", async () => {
    const findMany = vi.fn(async () => [
      site("ready.example", { placementPattern: "SINGLE_WEBSITE_FIELD", commitMechanism: "FORM_SUBMIT_COMMIT", readyWithCurrentRuntime: true, writableWebsiteTarget: true, currentRuntimeSupport: "SUPPORTED", publicIdentityReadiness: "CURRENT_ACCOUNT_BOUND" }),
      site("historical.example", null)
    ]);
    const result = await buildFirst10Portfolio({ site: { findMany } } as never, 10, now);
    expect(result.candidates[0]).toMatchObject({ domain: "ready.example", status: "READY", currentLoginReadiness: "PROVEN_CURRENT", placementFamily: "SINGLE_WEBSITE_FIELD" });
    expect(result.candidates[1]).toMatchObject({ domain: "historical.example", status: "QUALIFICATION_REQUIRED", currentLoginReadiness: "HISTORICAL_ONLY" });
    expect(result.readyCount).toBe(1);
    expect(result.sideEffects).toEqual({ databaseWrites: 0, browserContexts: 0, networkRequests: 0, loginSubmits: 0, placementWrites: 0, aiCalls: 0 });
  });

  it("excludes unresolved execution, challenge, proxy and readonly-mutation risks", async () => {
    const candidate = site("excluded.example", { placementPattern: "REPEATED_WEBSITE_ROW", commitMechanism: "FORM_SUBMIT_COMMIT", readyWithCurrentRuntime: true, writableWebsiteTarget: true, currentRuntimeSupport: "SUPPORTED", publicIdentityReadiness: "CURRENT_ACCOUNT_BOUND" });
    candidate.automationAllowed = false; candidate.requiresCaptcha = true; candidate.requiresProxy = true; candidate.placementConveyorAttempts[0]!.placementWrites = 1;
    const result = await buildFirst10Portfolio({ site: { findMany: vi.fn(async () => [candidate]) } } as never, 10, now);
    expect(result.candidates[0]).toMatchObject({ status: "EXCLUDED" });
    expect(result.candidates[0]!.exactRemainingRisk).toEqual(expect.arrayContaining(["CURRENT_EXECUTION_AUTHORITY_MISSING", "CURRENT_CAPTCHA_REQUIRED", "CURRENT_PROXY_REQUIRED", "READONLY_EVIDENCE_CONTAINS_MUTATION"]));
  });
});

function site(domain: string, detail: Record<string, unknown> | null) {
  return {
    id: `site-${domain}`, domain, status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null,
    accountCredentials: [{ id: `credential-${domain}` }], permissionEvidence: [{ id: `permission-${domain}` }],
    platformAccounts: [{ id: `account-${domain}`, cleanLoginCheckedAt: new Date("2026-08-13T00:00:00.000Z") }],
    placements: [{ publicLinkClass: "public_nofollow", publicLinkVerifiedAt: new Date("2026-08-01T00:00:00.000Z") }],
    placementConveyorAttempts: detail ? [{ id: `attempt-${domain}`, outcome: "READONLY_DISCOVERY_COMPLETE", blockerCode: null, blockerDetail: detail, accountProven: true, placementWrites: 0, finishedAt: new Date("2026-08-13T00:00:00.000Z") }] : [],
    loginEntrypointEvidence: [{ normalizedPath: "/login", observedAt: new Date("2026-08-13T00:00:00.000Z") }]
  };
}
