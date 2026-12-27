import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import { buildCandidateExecutionEvidenceObservation, buildRegistrationSurfaceLineage } from "./platform-candidate-execution-evidence";
import { deriveSiteIntelligence, PlatformSiteIntelligence } from "./platform-site-intelligence";
import { PlatformAnonymousEnrichmentService, type ResearchHttpFetch } from "./platform-anonymous-enrichment.service";

describe("research-first SiteIntelligence", () => {
  it("materializes a compact ready-to-execute contract without selectors or raw HTML", () => {
    const result = deriveSiteIntelligence("example.test", observation());
    expect(result).toMatchObject({
      domain: "example.test",
      reachable: true,
      registrationAvailable: true,
      registrationEntrypoint: "https://example.test/signup",
      loginEntrypoint: "https://example.test/login",
      registrationComplexity: "SIMPLE",
      captcha: "ABSENT",
      phoneRequired: false,
      paymentRequired: false,
      placementSurfaceCandidate: "https://example.test/settings/profile",
      suitability: "READY_FOR_EXECUTION",
      blocker: null
    });
    expect(JSON.stringify(result)).not.toMatch(/selector|password|rawHtml|<form|secret/iu);
  });

  it("rejects CAPTCHA but admits missing registration and unsupported auth only to adaptive exploration", () => {
    expect(deriveSiteIntelligence("example.test", observation({ captchaMarkers: ["captcha_marker"] }))).toMatchObject({ suitability: "REJECT", blocker: "CAPTCHA_UNAUTHORIZED" });
    expect(deriveSiteIntelligence("example.test", observation({ observedEntrypoints: { login: "https://example.test/login", profile: "https://example.test/settings/profile" }, forms: [] }))).toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "ADAPTIVE_DISCOVERY_REQUIRED" });
    expect(deriveSiteIntelligence("example.test", observation({ forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", fields: [{ name: "social" }] }] }))).toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "ADAPTIVE_DISCOVERY_REQUIRED" });
    expect(deriveSiteIntelligence("example.test", observation({ observedEntrypoints: { register: "https://example.test/signup", login: "https://example.test/login" }, placementSurfaces: [] }))).toMatchObject({ suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN" });
  });

  it("does not make an existing confirmed account depend on registration availability", () => {
    const registrationClosed = deriveSiteIntelligence("example.test", observation({ observedEntrypoints: { login: "https://example.test/login" }, forms: [], placementSurfaces: [] }), undefined, "EXISTING_ACCOUNT_PROOF");
    expect(registrationClosed).toMatchObject({ suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN" });

    const currentPlacement = deriveSiteIntelligence("example.test", observation({ observedEntrypoints: { login: "https://example.test/login", profile: "https://example.test/settings/profile" }, forms: [] }), undefined, "EXISTING_ACCOUNT_PROOF");
    expect(currentPlacement).toMatchObject({ suitability: "READY_FOR_EXECUTION", blocker: null });
  });

  it("keeps registration policy strict while ignoring registration-only facts for an existing account", () => {
    const captured = observation({
      observedEntrypoints: { register: "https://example.test/signup", login: "https://example.test/login" },
      forms: [
        { semanticType: "REGISTER", pageUrl: "https://example.test/signup", fields: [{ name: "social" }, { name: "phone", type: "tel" }] },
        { semanticType: "LOGIN", pageUrl: "https://example.test/login", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }] }
      ],
      placementSurfaces: []
    });

    expect(deriveSiteIntelligence("example.test", captured)).toMatchObject({ suitability: "REJECT", blocker: "PHONE_REQUIRED" });
    expect(deriveSiteIntelligence("example.test", captured, undefined, "EXISTING_ACCOUNT_PROOF")).toMatchObject({ suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN", phoneRequired: false });
  });

  it.each([
    ["CAPTCHA", { captchaMarkers: ["captcha"] }, "CAPTCHA_UNAUTHORIZED"],
    ["login phone", { forms: [{ semanticType: "LOGIN", pageUrl: "https://example.test/login", fields: [{ name: "phone", type: "tel" }] }] }, "LOGIN_PHONE_REQUIRED"],
    ["login MFA", { labels: ["Enter authenticator verification code"] }, "LOGIN_MFA_REQUIRED"],
    ["generic policy uncertainty", { policyUncertain: true }, "POLICY_UNCERTAIN"]
  ])("keeps the relevant existing-account %s blocker fail-closed", (_label, overrides, blocker) => {
    expect(deriveSiteIntelligence("example.test", observation({ ...overrides, observedEntrypoints: { login: "https://example.test/login" }, placementSurfaces: [] }), undefined, "EXISTING_ACCOUNT_PROOF")).toMatchObject({ blocker });
  });

  it("returns a precise blocker when the current login entrypoint is unavailable", () => {
    expect(deriveSiteIntelligence("example.test", observation({ observedEntrypoints: {}, forms: [], placementSurfaces: [] }), undefined, "EXISTING_ACCOUNT_PROOF"))
      .toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", blocker: "LOGIN_ENTRYPOINT_UNAVAILABLE" });
  });

  it("admits only trusted existing-account NO_USEFUL_DOM into current execution observation", () => {
    const noDom = observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "no_useful_dom", policyUncertain: false, observedEntrypoints: {}, forms: [], placementSurfaces: [] });

    expect(deriveSiteIntelligence("example.test", noDom, undefined, "EXISTING_ACCOUNT_PROOF", "https://example.test/login"))
      .toMatchObject({ suitability: "EXISTING_ACCOUNT_EXECUTION_CANDIDATE", blocker: "NO_USEFUL_DOM", loginEntrypoint: "https://example.test/login" });
    expect(deriveSiteIntelligence("example.test", noDom))
      .toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", blocker: "NO_USEFUL_DOM" });
    expect(deriveSiteIntelligence("example.test", noDom, undefined, "EXISTING_ACCOUNT_PROOF"))
      .toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", blocker: "NO_USEFUL_DOM", loginEntrypoint: null });
  });

  it.each([
    ["CAPTCHA", { captchaMarkers: ["captcha"] }, "CAPTCHA_UNAUTHORIZED"],
    ["phone", { forms: [{ semanticType: "LOGIN", pageUrl: "https://example.test/login", fields: [{ name: "phone", type: "tel" }] }] }, "LOGIN_PHONE_REQUIRED"],
    ["MFA", { labels: ["Authenticator verification code"] }, "LOGIN_MFA_REQUIRED"],
    ["unsafe redirect", { blockedReason: "UNRELATED_EXTERNAL" }, "UNRELATED_EXTERNAL"]
  ])("keeps trusted-entrypoint current %s evidence terminal", (_label, overrides, blocker) => {
    const result = deriveSiteIntelligence("example.test", observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "no_useful_dom", policyUncertain: false, observedEntrypoints: {}, forms: [], placementSurfaces: [], ...overrides }), undefined, "EXISTING_ACCOUNT_PROOF", "https://example.test/login");
    expect(result.blocker).toBe(blocker);
    expect(result.suitability).not.toBe("EXISTING_ACCOUNT_EXECUTION_CANDIDATE");
  });

  it("admits current observed login controls normally without the trusted-entrypoint exception", () => {
    const current = observation({ observedEntrypoints: { login: "https://example.test/login" }, forms: [{ semanticType: "LOGIN", pageUrl: "https://example.test/login", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }] }], placementSurfaces: [] });
    expect(deriveSiteIntelligence("example.test", current, undefined, "EXISTING_ACCOUNT_PROOF", "https://example.test/login"))
      .toMatchObject({ suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN" });
  });

  it.each([
    ["bounded profile service", 3, null],
    ["settle-limited registration", 6, "page_never_settles"],
    ["suffix-limited registration", 5, "post_dcl_extraction_timeout"]
  ])("admits a generic production-shaped %s without domain-specific rules", (_label, fieldCount, blockedReason) => {
    const fields = [{ name: "email", type: "email" }, { name: "password", type: "password" }, ...Array.from({ length: fieldCount - 2 }, (_, index) => ({ name: `optional-${index}`, type: "text" }))];
    expect(deriveSiteIntelligence("candidate.test", observation({ blockedReason, observedEntrypoints: { register: "https://candidate.test/signup" }, forms: [{ semanticType: "REGISTER", pageUrl: "https://candidate.test/signup", fields }], placementSurfaces: [] }))).toMatchObject({
      suitability: "EXECUTION_CANDIDATE",
      registrationEntrypoint: "https://candidate.test/signup",
      registrationComplexity: fieldCount <= 4 ? "SIMPLE" : "MODERATE",
      placementSurfaceCandidate: null,
      blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN"
    });
  });

  it.each([
    ["CAPTCHA", { captchaMarkers: ["captcha"] }, "CAPTCHA_UNAUTHORIZED"],
    ["phone", { forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }, { name: "phone", type: "tel" }] }] }, "PHONE_REQUIRED"],
    ["payment", { forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }, { name: "billing", type: "text" }] }] }, "PAYMENT_REQUIRED"],
    ["policy uncertainty", { policyUncertain: true }, "POLICY_UNCERTAIN"]
  ])("does not turn the hard %s blocker into an execution candidate", (_label, overrides, blocker) => {
    expect(deriveSiteIntelligence("example.test", observation({ ...overrides, observedEntrypoints: { register: "https://example.test/signup" }, placementSurfaces: [] }))).toMatchObject({ blocker });
    expect(deriveSiteIntelligence("example.test", observation({ ...overrides, observedEntrypoints: { register: "https://example.test/signup" }, placementSurfaces: [] })).suitability).not.toBe("EXECUTION_CANDIDATE");
  });

  it("does not use cross-host form fields to prove candidate auth support", () => {
    expect(deriveSiteIntelligence("example.test", observation({ observedEntrypoints: { register: "https://example.test/signup" }, forms: [{ semanticType: "REGISTER", pageUrl: "https://other.test/signup", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }] }], placementSurfaces: [] }))).toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "ADAPTIVE_DISCOVERY_REQUIRED" });
  });

  it("returns insufficient evidence instead of guessing when the site is unreachable", () => {
    expect(deriveSiteIntelligence("example.test", observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "timeout" }))).toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", blocker: "TIMEOUT", captcha: "UNKNOWN" });
    expect(deriveSiteIntelligence("example.test", observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "response_too_large", policyUncertain: false }))).toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", blocker: "RESPONSE_TOO_LARGE" });
  });

  it("reconciles fresh READY evidence through exact-entrypoint current DOM after a large homepage", async () => {
    const http = { enrich: vi.fn(async (_siteId: string, _options: Record<string, unknown>) => observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "response_too_large", policyUncertain: false, observedEntrypoints: {}, forms: [], placementSurfaces: [], sourceUrl: "https://example.test" })) };
    const browser = { research: vi.fn(async (_input: { sourceUrls: string[] }) => browserObservation()) };
    const service = qualifiedIntelligenceService(freshQualification(), http, browser);

    await expect(service.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({
      suitability: "READY_FOR_EXECUTION",
      blocker: null,
      browserFallbackUsed: true,
      qualificationEvidenceStatus: "FRESH",
      qualificationEvidenceId: "qualification-1",
      registrationEntrypoint: "https://example.test/signup"
    });
    expect(http.enrich).toHaveBeenCalledWith("site", expect.objectContaining({ preferredUrls: ["https://example.test/signup", "https://example.test/login", "https://example.test/u/member", "https://example.test/settings/profile"], requiredPolicyUrls: ["https://example.test/signup", "https://example.test/login", "https://example.test/u/member", "https://example.test/settings/profile"] }));
    expect(browser.research).toHaveBeenCalledWith(expect.objectContaining({ sourceUrls: expect.arrayContaining(["https://example.test/signup"]) }));
    expect(browser.research.mock.calls[0][0].sourceUrls[0]).toBe("https://example.test/signup");
  });

  it("revalidates only fresh permission-bound partial registration semantics at the exact current entrypoint", async () => {
    const partial = observation({
      observedEntrypoints: { register: "https://example.test/signup" }, placementSurfaces: [],
      forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", method: "POST", buttons: ["注册"], fields: [{ name: "username", type: "text" }, { name: "password", type: "password" }, { name: "password-confirm", type: "password" }] }]
    });
    const browser = { research: vi.fn(async () => browserObservation()) };
    const service = qualifiedIntelligenceService(freshQualification(), { enrich: vi.fn(async () => partial) }, browser);

    await expect(service.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({
      suitability: "READY_FOR_EXECUTION", blocker: null, browserFallbackUsed: true,
      registrationRevalidation: { attempted: true, completionReason: "COMPLETE_CURRENT_FORM" }
    });
    expect(browser.research).toHaveBeenCalledWith(expect.objectContaining({ registrationRevalidation: expect.objectContaining({ entrypoint: "https://example.test/signup", requiredSemanticFields: ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"] }) }));
  });

  it("fails safely when exact-entrypoint current DOM remains incomplete after bounded revalidation", async () => {
    const partial = observation({
      observedEntrypoints: { register: "https://example.test/signup" }, placementSurfaces: [],
      forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", method: "POST", buttons: ["Register"], fields: [{ name: "username" }, { type: "password" }, { name: "password-confirm", type: "password" }] }]
    });
    const incomplete = browserObservation({
      forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", method: "POST", buttons: ["Register"], fields: [{ name: "username" }, { type: "password" }, { name: "password-confirm", type: "password" }] }],
      registrationRevalidation: { attempted: true, entrypoint: "https://example.test/signup", observations: 2, semanticFormCandidates: [1, 1], fieldSetEvolution: [["PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"], ["PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"]], selectedOwningForm: "fixture-form", completionReason: "STABLE_INCOMPLETE", failureReason: "MISSING_EMAIL" }
    });
    const service = qualifiedIntelligenceService(freshQualification(), { enrich: vi.fn(async () => partial) }, { research: vi.fn(async () => incomplete) });

    await expect(service.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "DYNAMIC_REGISTRATION_SEMANTICS_INCOMPLETE", browserFallbackUsed: true });
  });

  it("selects the single complete owning registration form instead of mixing search and login fields", () => {
    const result = deriveSiteIntelligence("example.test", observation({
      observedEntrypoints: { register: "https://example.test/signup" }, placementSurfaces: [],
      forms: [
        { semanticType: "REGISTER", pageUrl: "https://example.test/signup", method: "GET", fields: [{ name: "search", type: "search" }], buttons: ["Search"] },
        { semanticType: "REGISTER", pageUrl: "https://example.test/signup", method: "POST", fields: [{ name: "login", type: "email" }, { name: "password", type: "password" }], buttons: ["Log in"] },
        { semanticType: "REGISTER", pageUrl: "https://example.test/signup", method: "POST", fields: [{ name: "correo", type: "email" }, { name: "username", autocomplete: "username" }, { name: "secret", type: "password" }, { name: "secret-repeat", type: "password" }], buttons: ["创建账户"] }
      ]
    }));

    expect(result).toMatchObject({ registrationComplexity: "SIMPLE", suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN" });
  });

  it("does not let stale READY evidence authorize exact-entrypoint execution", async () => {
    const http = { enrich: vi.fn(async (_siteId: string, _options: Record<string, unknown>) => observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "response_too_large", policyUncertain: false, observedEntrypoints: {}, forms: [], placementSurfaces: [], sourceUrl: "https://example.test" })) };
    const browser = { research: vi.fn(async (_input: { sourceUrls: string[] }) => browserObservation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "no_useful_evidence", observedEntrypoints: {}, forms: [], placementSurfaces: [] })) };
    const service = qualifiedIntelligenceService(freshQualification(new Date(Date.now() - 25 * 60 * 60_000)), http, browser);

    await expect(service.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", qualificationEvidenceStatus: "STALE" });
    expect(http.enrich).toHaveBeenCalledOnce();
    expect(browser.research).toHaveBeenCalledOnce();
  });

  it("keeps current robots and challenge evidence above fresh qualification", async () => {
    const qualification = freshQualification(); const browser = { research: vi.fn() };
    const robots = qualifiedIntelligenceService(qualification, { enrich: vi.fn(async () => observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "robots_blocked", policyUncertain: false, observedEntrypoints: {}, forms: [], placementSurfaces: [] })) }, browser);
    await expect(robots.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({ suitability: "HUMAN_REQUIRED", blocker: "POLICY_DRIFT", qualificationEvidenceStatus: "FRESH" });
    expect(browser.research).not.toHaveBeenCalled();

    const currentChallenge = qualifiedIntelligenceService(qualification, { enrich: vi.fn(async () => observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "response_too_large", policyUncertain: false, observedEntrypoints: {}, forms: [], placementSurfaces: [] })) }, { research: vi.fn(async () => browserObservation({ captchaMarkers: ["captcha_marker"], registrationRevalidation: { attempted: true, entrypoint: "https://example.test/signup", observations: 1, semanticFormCandidates: [1], fieldSetEvolution: [[]], selectedOwningForm: null, completionReason: "CURRENT_CHALLENGE", failureReason: "CURRENT_CHALLENGE", subreason: "CURRENT_CHALLENGE" } })) });
    await expect(currentChallenge.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({ suitability: "HUMAN_REQUIRED", blocker: "CHALLENGE_DRIFT", qualificationEvidenceStatus: "FRESH" });
  });

  it("terminalizes a changed qualified form lineage instead of selecting another current POST form", async () => {
    const changed = browserObservation({ registrationRevalidation: { attempted: true, entrypoint: "https://example.test/signup", observations: 2, semanticFormCandidates: [2, 2], fieldSetEvolution: [["EMAIL", "PASSWORD"], ["EMAIL", "PASSWORD"]], selectedOwningForm: null, completionReason: "STABLE_INCOMPLETE", failureReason: "QUALIFIED_REGISTRATION_SURFACE_CHANGED", subreason: "QUALIFIED_REGISTRATION_SURFACE_CHANGED" } });
    const service = qualifiedIntelligenceService(freshQualification(), { enrich: vi.fn(async () => observation()) }, { research: vi.fn(async () => changed) });

    await expect(service.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "REGISTRATION_SURFACE_DRIFT", qualificationEvidenceStatus: "FRESH" });
  });

  it("requires current execution observation of every qualified critical route", async () => {
    const current = browserObservation({ visitedUrls: ["https://example.test/signup", "https://example.test/u/member", "https://example.test/settings/profile"] });
    const service = qualifiedIntelligenceService(freshQualification(), { enrich: vi.fn(async () => observation()) }, { research: vi.fn(async () => current) });

    await expect(service.assess({ domain: "example.test", siteId: "site", permissionEvidenceId: "permission-1" })).resolves.toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "AUTH_CAPABILITY_DRIFT", qualificationEvidenceStatus: "FRESH" });
  });

  it("researches a CAPTCHA-capable site instead of treating the capability as a policy prohibition", async () => {
    const enrich = vi.fn(async () => observation());
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "example.test", url: "https://example.test", status: "candidate", automationAllowed: true, requiresCaptcha: true, notes: null })) } } as never, { enrich } as never, { research: vi.fn(async () => browserObservation()) } as never);
    await expect(service.assess({ domain: "example.test", siteId: "site" })).resolves.not.toMatchObject({ blocker: "CAPTCHA_UNAUTHORIZED" });
    expect(enrich).toHaveBeenCalledOnce();
  });

  it.each([
    ["disabled site", { automationAllowed: true, disabledUntil: new Date(Date.now() + 60_000) }, "SITE_DISABLED"]
  ])("blocks an existing account on %s before HTTP research", async (_label, site, blocker) => {
    const enrich = vi.fn();
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "example.test", url: "https://example.test", status: "active", requiresCaptcha: false, notes: null, ...site })) } } as never, { enrich } as never, { research: vi.fn() } as never);
    await expect(service.assess({ domain: "example.test", siteId: "site", credentialPath: "EXISTING_ACCOUNT_PROOF" })).resolves.toMatchObject({ blocker });
    expect(enrich).not.toHaveBeenCalled();
  });

  it("keeps mutation permission separate from existing-account read-only research", async () => {
    const enrich = vi.fn(async () => observation());
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "example.test", url: "https://example.test", status: "active", automationAllowed: false, requiresCaptcha: false, disabledUntil: null })) } } as never, { enrich } as never, { research: vi.fn() } as never);

    const result = await service.assess({ domain: "example.test", siteId: "site", credentialPath: "EXISTING_ACCOUNT_PROOF" });

    expect(result.blocker).not.toBe("EXECUTION_POLICY_NOT_ADMITTED");
    expect(enrich).toHaveBeenCalledOnce();
  });

  it.each([
    ["response_too_large", "https://example.test/login"],
    ["unknown_error", "https://example.test/"]
  ])("recovers the production-shaped existing-account %s observation through current login research", async (blockedReason, loginEntrypointHint) => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, blockedReason, policyUncertain: true, sourceUrl: "https://example.test", observedEntrypoints: {}, forms: [], placementSurfaces: [] });
    const browser = { research: vi.fn(async () => browserObservation({ observedEntrypoints: { login: "https://example.test/login" }, forms: [{ semanticType: "LOGIN", pageUrl: "https://example.test/login", fields: [{ type: "email" }, { type: "password" }] }], placementSurfaces: [] })) };
    const result = await intelligenceService(http, browser).assess({ domain: "example.test", siteId: "site", credentialPath: "EXISTING_ACCOUNT_PROOF", loginEntrypointHint, placementSurfaceHint: "https://example.test/settings/profile" });

    expect(result).toMatchObject({ suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN", loginEntrypoint: "https://example.test/login", browserFallbackUsed: true });
    const sourceUrls = (browser.research.mock.calls.at(0) as unknown as [{ sourceUrls: string[] }])[0].sourceUrls;
    expect(sourceUrls[0]).toBe(loginEntrypointHint);
    expect(sourceUrls).toContain("https://example.test/settings/profile");
  });

  it("does not erase relevant policy uncertainty from current browser evidence", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "unknown_error", policyUncertain: true, observedEntrypoints: {}, forms: [], placementSurfaces: [] });
    const browser = { research: vi.fn(async () => browserObservation({ policyUncertain: true, observedEntrypoints: { login: "https://example.test/login" }, forms: [{ semanticType: "LOGIN", pageUrl: "https://example.test/login", fields: [{ type: "email" }, { type: "password" }] }], placementSurfaces: [] })) };

    await expect(intelligenceService(http, browser).assess({ domain: "example.test", siteId: "site", credentialPath: "EXISTING_ACCOUNT_PROOF", loginEntrypointHint: "https://example.test/login" }))
      .resolves.toMatchObject({ suitability: "HUMAN_REQUIRED", blocker: "POLICY_UNCERTAIN" });
  });

  it("turns browser NO_USEFUL_DOM into a candidate only after conveyor credential preflight", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "response_too_large", policyUncertain: true, observedEntrypoints: {}, forms: [], placementSurfaces: [] });
    const browser = { research: vi.fn(async () => browserObservation({ httpStatus: null, pagesSucceeded: 0, blockedReason: "no_useful_dom", policyUncertain: false, observedEntrypoints: {}, forms: [], placementSurfaces: [] })) };
    const service = intelligenceService(http, browser);

    await expect(service.assess({ domain: "example.test", siteId: "site", credentialPath: "EXISTING_ACCOUNT_PROOF", loginEntrypointHint: "https://example.test/login", trustedExistingAccount: true }))
      .resolves.toMatchObject({ suitability: "EXISTING_ACCOUNT_EXECUTION_CANDIDATE", blocker: "NO_USEFUL_DOM", loginEntrypoint: "https://example.test/login" });
    await expect(service.assess({ domain: "example.test", siteId: "site", credentialPath: "EXISTING_ACCOUNT_PROOF", loginEntrypointHint: "https://example.test/login" }))
      .resolves.toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", blocker: "NO_USEFUL_DOM" });
  });

  it("keeps HTTP first and skips Playwright when HTTP evidence is sufficient", async () => {
    const browser = { research: vi.fn() };
    const service = intelligenceService(observation(), browser);
    await expect(service.assess({ domain: "example.test", siteId: "site" })).resolves.toMatchObject({ suitability: "READY_FOR_EXECUTION", browserFallbackUsed: false });
    expect(browser.research).not.toHaveBeenCalled();
  });

  it.each(["notepad-fixture-a.example", "social-fixture-b.example", "photo-fixture-a.example", "blogprodesign.com", "designertoblog.com"])(
    "passes the production pilot member %s through scoped research with global enrichment disabled",
    async (domain) => {
      const siteId = `site-${domain}`; const attemptId = `attempt-${domain}`;
      const prisma = {
        site: { findUnique: vi.fn(async () => ({ id: siteId, domain, url: `https://${domain}`, status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) },
        placementConveyorAttempt: { findUnique: vi.fn(async () => authorizedAttempt(domain, siteId, attemptId)) },
        anonymousSiteEnrichment: { create: vi.fn(async ({ data }) => ({ id: `enrichment-${domain}`, ...data })) }
      };
      const fetchText: ResearchHttpFetch = vi.fn(async (request) => ({
        status: request.url.endsWith("robots.txt") ? 404 : 200,
        headers: { "content-type": "text/html" },
        body: request.url.endsWith("robots.txt") ? "" : `<a href="/signup">Sign up</a><a href="/login">Log in</a><a href="/settings/profile">Profile</a><form action="/signup" method="post"><input type="email" name="email"><input type="password" name="password"><button>Register</button></form>`,
        url: request.url, redirects: 0, redirectChain: []
      }));
      const http = PlatformAnonymousEnrichmentService.createForTest(prisma as never, { enabled: vi.fn(() => false) } as never, new ConfigService(), fetchText);
      const browser = { research: vi.fn() };

      const result = await new PlatformSiteIntelligence(prisma as never, http as never, browser as never)
        .assess({ domain, siteId, conveyorId: "conveyor-1", conveyorAttemptId: attemptId });

      expect(result).toMatchObject({ domain, suitability: "READY_FOR_EXECUTION", blocker: null });
      expect(result.blocker).not.toBe("ANONYMOUS_ENRICHMENT_DISABLED");
      expect(browser.research).not.toHaveBeenCalled();
    }
  );

  it("reaches SiteIntelligence with a confirmed existing-account readonly-discovery policy", async () => {
    const domain = "example.test"; const siteId = "site-example"; const attemptId = "attempt-example";
    const current = authorizedAttempt(domain, siteId, attemptId, true);
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: siteId, domain, url: `https://${domain}`, status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) },
      placementConveyorAttempt: { findUnique: vi.fn(async () => current) },
      anonymousSiteEnrichment: { create: vi.fn(async ({ data }) => ({ id: "enrichment-example", ...data })) }
    };
    const fetchText: ResearchHttpFetch = vi.fn(async (request) => ({
      status: request.url.endsWith("robots.txt") ? 404 : 200,
      headers: { "content-type": "text/html" },
      body: request.url.endsWith("robots.txt") ? "" : `<a href="/login">Log in</a><form action="/login" method="post"><input type="email" name="email"><input type="password" name="password"><button>Log in</button></form>`,
      url: request.url, redirects: 0, redirectChain: []
    }));
    const http = PlatformAnonymousEnrichmentService.createForTest(prisma as never, { enabled: vi.fn(() => false) } as never, new ConfigService(), fetchText);

    const result = await new PlatformSiteIntelligence(prisma as never, http as never, { research: vi.fn() } as never)
      .assess({ domain, siteId, conveyorId: "conveyor-1", conveyorAttemptId: attemptId, credentialPath: "EXISTING_ACCOUNT_PROOF", loginEntrypointHint: `https://${domain}/login`, trustedExistingAccount: true });

    expect(result).toMatchObject({ domain, loginEntrypoint: `https://${domain}/login`, suitability: "EXECUTION_CANDIDATE" });
  });

  it("recovers a JS-rendered registration/login/placement surface with bounded browser evidence", async () => {
    const browser = { research: vi.fn(async () => browserObservation()) };
    const service = intelligenceService(observation({ observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "no_useful_evidence" }), browser);
    await expect(service.assess({ domain: "example.test", siteId: "site" })).resolves.toMatchObject({
      suitability: "READY_FOR_EXECUTION",
      browserFallbackUsed: true,
      evidenceSource: "ANONYMOUS_HTTP_BROWSER",
      registrationEntrypoint: "https://example.test/signup",
      loginEntrypoint: "https://example.test/login",
      placementSurfaceCandidate: "https://example.test/settings/profile"
    });
    expect(browser.research).toHaveBeenCalledWith(expect.objectContaining({ siteId: "site", maxPages: 4, maxBrowserSeconds: 30, maxRequests: 64 }));
  });

  it("continues read-only research across a same-site auth redirect without granting it execution authority", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "external_redirect_blocked" });
    const browser = { research: vi.fn(async () => browserObservation({ redirectChain: [{ from: "https://example.test/", to: "https://auth.example.test/signup", status: 302, classification: "SAME_SITE" }] })) };
    const result = await intelligenceService(http, browser).assess({ domain: "example.test", siteId: "site" });
    expect(result).toMatchObject({ suitability: "READY_FOR_EXECUTION", browserFallbackUsed: true, registrationEntrypoint: "https://example.test/signup", researchRedirects: [expect.objectContaining({ classification: "SAME_SITE", to: "https://auth.example.test/signup" })] });
    expect(result.registrationEntrypoint).not.toContain("auth.example.test");
  });

  it("does not weaken READY predicates after browser fallback", async () => {
    const http = observation({ observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "no_useful_evidence" });
    await expect(intelligenceService(http, { research: vi.fn(async () => browserObservation({ placementSurfaces: [], observedEntrypoints: { register: "https://example.test/signup", login: "https://example.test/login" } })) }).assess({ domain: "example.test", siteId: "site" }))
      .resolves.toMatchObject({ suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN" });
    await expect(intelligenceService(http, { research: vi.fn(async () => browserObservation({ captchaMarkers: ["captcha_marker"] })) }).assess({ domain: "example.test", siteId: "site" }))
      .resolves.toMatchObject({ suitability: "REJECT", blocker: "CAPTCHA_UNAUTHORIZED" });
    await expect(intelligenceService(http, { research: vi.fn(async () => browserObservation({ pagesSucceeded: 0, httpStatus: null, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "no_useful_evidence" })) }).assess({ domain: "example.test", siteId: "site" }))
      .resolves.toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "NO_USEFUL_EVIDENCE" });
  });

  it("retains StartupPortalA-shaped auth evidence with the exact post-DCL failed stage", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "external_redirect_blocked" });
    const browser = { research: vi.fn(async () => browserObservation({ blockedReason: "post_dcl_extraction_timeout", partialEvidence: true, partialEvidencePages: 1, failedStage: "FORMS", observedEntrypoints: { register: "https://startup-fixture-a.example/signup", login: "https://startup-fixture-a.example/login" }, forms: [], placementSurfaces: [] })) };
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "startup-fixture-a.example", url: "https://startup-fixture-a.example", status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) } } as never, { enrich: vi.fn(async () => http) } as never, browser as never);

    await expect(service.assess({ domain: "startup-fixture-a.example", siteId: "site" })).resolves.toMatchObject({
      suitability: "SAFE_TO_EXPLORE",
      blocker: "POST_DCL_EXTRACTION_TIMEOUT",
      registrationAvailable: true,
      browserPartialEvidence: true,
      browserPartialEvidencePages: 1,
      browserFailedStage: "FORMS"
    });
  });

  it("retains Cyberpinoy-shaped useful DOM while typing the settle failure", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "timeout" });
    const browser = { research: vi.fn(async () => browserObservation({ blockedReason: "page_never_settles", partialEvidence: true, partialEvidencePages: 1, failedStage: "PAGE_SETTLE", observedEntrypoints: { login: "https://community-fixture-b.example/login" }, forms: [], placementSurfaces: [] })) };
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "community-fixture-b.example", url: "https://community-fixture-b.example", status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) } } as never, { enrich: vi.fn(async () => http) } as never, browser as never);

    await expect(service.assess({ domain: "community-fixture-b.example", siteId: "site" })).resolves.toMatchObject({ suitability: "SAFE_TO_EXPLORE", blocker: "PAGE_NEVER_SETTLES", loginEntrypoint: "https://community-fixture-b.example/login", browserPartialEvidence: true, browserFailedStage: "PAGE_SETTLE" });
  });

  it("keeps a SparkTV-shaped remote 403 typed and non-ready", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "site_unreachable" });
    const browser = { research: vi.fn(async () => browserObservation({ httpStatus: 403, pagesSucceeded: 1, blockedReason: "remote_http_status:403", partialEvidence: false, failedStage: "MAIN_DOCUMENT", observedEntrypoints: {}, forms: [], placementSurfaces: [] })) };
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "media-fixture-b.example", url: "https://media-fixture-b.example", status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) } } as never, { enrich: vi.fn(async () => http) } as never, browser as never);

    await expect(service.assess({ domain: "media-fixture-b.example", siteId: "site" })).resolves.toMatchObject({ suitability: "INSUFFICIENT_EVIDENCE", blocker: "REMOTE_HTTP_STATUS:403", browserPartialEvidence: false, browserFailedStage: "MAIN_DOCUMENT" });
  });

  it("still requires every existing READY predicate when partial evidence is retained", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "timeout" });
    const complete = browserObservation({ blockedReason: "post_dcl_extraction_timeout", partialEvidence: true, failedStage: "FRAMEWORK_HINTS" });
    await expect(intelligenceService(http, { research: vi.fn(async () => complete) }).assess({ domain: "example.test", siteId: "site" }))
      .resolves.toMatchObject({ suitability: "READY_FOR_EXECUTION", blocker: null, browserPartialEvidence: true, browserFailedStage: "FRAMEWORK_HINTS" });
  });

  it("keeps proven hard blockers out of browser fallback", async () => {
    const browser = { research: vi.fn() };
    const service = intelligenceService(observation({ captchaMarkers: ["captcha_marker"] }), browser);
    await expect(service.assess({ domain: "example.test", siteId: "site" })).resolves.toMatchObject({ suitability: "REJECT", blocker: "CAPTCHA_UNAUTHORIZED", browserFallbackUsed: false });
    await expect(intelligenceService(observation({ blockedReason: "robots_blocked" }), browser).assess({ domain: "example.test", siteId: "site" })).resolves.toMatchObject({ suitability: "HUMAN_REQUIRED", blocker: "ROBOTS_BLOCKED", browserFallbackUsed: false });
    expect(browser.research).not.toHaveBeenCalled();
  });

  it("keeps StartupPortalA-shaped unrelated redirect typed and fail-closed", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "external_redirect_blocked" });
    const browser = { research: vi.fn(async () => browserObservation({ pagesSucceeded: 0, httpStatus: null, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "UNRELATED_EXTERNAL", redirectChain: [{ from: "https://startup-fixture-a.example/", to: "https://startup-fixture-b.example/", status: 301, classification: "UNRELATED_EXTERNAL" }] })) };
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "startup-fixture-a.example", url: "https://startup-fixture-a.example", status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) } } as never, { enrich: vi.fn(async () => http) } as never, browser as never);
    await expect(service.assess({ domain: "startup-fixture-a.example", siteId: "site" })).resolves.toMatchObject({ suitability: "HUMAN_REQUIRED", blocker: "UNRELATED_EXTERNAL", browserFallbackUsed: true, researchRedirects: [expect.objectContaining({ classification: "UNRELATED_EXTERNAL" })] });
  });

  it("keeps SparkTV-shaped rendered auth evidence rejected when placement is still absent", async () => {
    const http = observation({ httpStatus: null, pagesSucceeded: 0, observedEntrypoints: {}, forms: [], placementSurfaces: [], blockedReason: "site_unreachable" });
    const browser = { research: vi.fn(async () => browserObservation({ observedEntrypoints: { register: "https://media-fixture-b.example/register", login: "https://media-fixture-b.example/login" }, forms: [{ semanticType: "REGISTER", pageUrl: "https://media-fixture-b.example/register", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }] }], placementSurfaces: [] })) };
    const service = new PlatformSiteIntelligence({ site: { findUnique: vi.fn(async () => ({ domain: "media-fixture-b.example", url: "https://media-fixture-b.example", status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) } } as never, { enrich: vi.fn(async () => http) } as never, browser as never);
    await expect(service.assess({ domain: "media-fixture-b.example", siteId: "site" })).resolves.toMatchObject({ suitability: "EXECUTION_CANDIDATE", blocker: "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN", browserFallbackUsed: true });
  });
});

function intelligenceService(httpObservation: ReturnType<typeof observation>, browser: { research: ReturnType<typeof vi.fn> }) {
  return new PlatformSiteIntelligence(
    { site: { findUnique: vi.fn(async () => ({ domain: "example.test", url: "https://example.test", status: "candidate", automationAllowed: true, requiresCaptcha: false, notes: null })) } } as never,
    { enrich: vi.fn(async () => httpObservation) } as never,
    browser as never
  );
}

function qualifiedIntelligenceService(qualification: ReturnType<typeof freshQualification>, http: { enrich: ReturnType<typeof vi.fn> }, browser: { research: ReturnType<typeof vi.fn> }) {
  return new PlatformSiteIntelligence(
    { site: { findUnique: vi.fn(async () => ({ domain: "example.test", url: "https://example.test", status: "candidate", automationAllowed: true, requiresCaptcha: false, disabledUntil: null, notes: null, observations: [qualification] })) } } as never,
    http as never,
    browser as never
  );
}

function freshQualification(observedAt = new Date(Date.now() - 60_000)) {
  const registrationSurface = buildRegistrationSurfaceLineage({ domain: "example.test", entrypoint: "https://example.test/signup", flowClass: "SINGLE_STAGE_ACCOUNT_FORM", methodClass: "POST", actionClass: "REGISTRATION", actionUrl: "https://example.test/signup", semanticFields: ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"], ownedSubmitPresent: true, contextConfidence: "HIGH", observationMethod: "COMPOSITE_READONLY" });
  const route = (purpose: "REGISTRATION" | "LOGIN" | "PUBLIC_PROFILE" | "SETTINGS_EDIT", url: string) => ({ purpose, url, observedAt, robotsDecision: "ALLOWED" as const, observationMethod: "COMPOSITE_READONLY" as const });
  return { id: "qualification-1", ...buildCandidateExecutionEvidenceObservation({
    domain: "example.test", observedAt,
    permission: { id: "permission-1", evidenceType: "public-registration-reviewed", evidenceReference: "https://registry.example/nodebb", registrySource: "nodebb:active", registryDigest: "a".repeat(64) },
    registrationSurface, requiredRoutes: [route("REGISTRATION", "https://example.test/signup"), route("LOGIN", "https://example.test/login"), route("PUBLIC_PROFILE", "https://example.test/u/member"), route("SETTINGS_EDIT", "https://example.test/settings/profile")],
    loginEntrypoint: "https://example.test/login", publicProfileUrl: "https://example.test/u/member", publicWebsiteFieldObserved: true, publicIdentityObserved: true,
    capabilityFamily: "PUBLIC_COMMUNITY_PROFILE", observationMethod: "COMPOSITE_READONLY",
    policy: { automationAllowed: true, robotsDecision: "ALLOWED", explicitAutomationProhibition: false },
    challenge: { captcha: false, mfa: false, phone: false, payment: false, inviteOnly: false }
  }) };
}

function observation(overrides: Record<string, unknown> = {}) {
  return {
    httpStatus: 200,
    pagesSucceeded: 3,
    blockedReason: null,
    policyUncertain: false,
    observedEntrypoints: { register: "https://example.test/signup", login: "https://example.test/login", profile: "https://example.test/settings/profile", public: "https://example.test/u/member" },
    forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }] }],
    pageSummaries: [],
    labels: [],
    buttons: [],
    captchaMarkers: [],
    placementSurfaces: [{ href: "https://example.test/settings/profile", text: "Profile" }],
    ...overrides
  } as never;
}

function browserObservation(overrides: Record<string, unknown> = {}) {
  return observation({
    observedEntrypoints: { register: "https://example.test/signup", login: "https://example.test/login", profile: "https://example.test/settings/profile", public: "https://example.test/u/member" },
    forms: [{ semanticType: "REGISTER", pageUrl: "https://example.test/signup", method: "POST", buttons: ["Register"], fields: [{ name: "email", type: "email" }, { name: "username", type: "text" }, { name: "password", type: "password" }, { name: "password-confirm", type: "password" }] }],
    evidenceSource: "ANONYMOUS_BROWSER",
    partialEvidence: false,
    partialEvidencePages: 0,
    failedStage: null,
    durationMs: 12,
    visitedUrls: ["https://example.test/signup", "https://example.test/login", "https://example.test/u/member", "https://example.test/settings/profile"],
    redirectChain: [],
    registrationRevalidation: { attempted: true, entrypoint: "https://example.test/signup", observations: 2, semanticFormCandidates: [1, 1], fieldSetEvolution: [["PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"], ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"]], selectedOwningForm: "fixture-form", completionReason: "COMPLETE_CURRENT_FORM", failureReason: null },
    ...overrides
  });
}

function authorizedAttempt(domain: string, siteId: string, attemptId: string, readonly = false) {
  const credentialId = `credential-${domain}`;
  return {
    id: attemptId, conveyorId: "conveyor-1", status: "RUNNING", route: "UNKNOWN", domain, siteId, permissionEvidenceId: `evidence-${domain}`,
    site: { id: siteId, domain, url: `https://${domain}`, status: "candidate", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "public-registration-reviewed: pilot evidence", humanGateProvenance: [], accountCredentials: readonly ? [{ id: credentialId, status: "confirmed" }] : [] },
    permissionEvidence: { id: `evidence-${domain}`, siteId, scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null },
    conveyor: { status: "RUNNING", concurrency: 1, targetLinkId: "target-1", policy: { schemaVersion: "placement-conveyor-policy-v1", targetLinkId: "target-1", mutationPermission: { evidenceIdsByDomain: { [domain]: `evidence-${domain}` } }, captchaSolves: 0, perDomainAiBudgetUsd: 1.15, maxRegistrationSubmissions: 2, executionScope: readonly ? "EXISTING_ACCOUNT_READONLY_DISCOVERY" : "FULL_FLOW", maxPlacementMutations: readonly ? 0 : 1, concurrency: 1, admission: { automationAllowed: true, structuredPermissionEvidence: true, captchaAbsent: true }, ...(readonly ? { existingAccountsByDomain: { [domain]: { credentialId, loginEntrypoint: `https://${domain}/login`, placementHint: { historicalEvidenceRef: "confirmed-account", accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true } } } } : {}) } }
  };
}
