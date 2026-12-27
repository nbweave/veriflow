import { createHash } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { anonymousBrowserUnsafeCounterReasons, browserExclusion, browserUrlContainsSensitiveMaterial, classifyResearchRedirect, L1_CLEANUP_RESERVE_MS, L1_EXTRACTION_STAGE_BUDGETS, L1_MAX_WALL_MS, L1_PAGE_BUDGETS, L1_PAGE_TIMEOUT_MS, PlatformAnonymousBrowserObservationService, zeroCounters } from "./platform-anonymous-browser-observation.service";
import { PlatformConveyorReadonlyResearchAuthority } from "./platform-conveyor-readonly-research-authority";
import { buildRegistrationSurfaceLineage } from "./platform-candidate-execution-evidence";
import { EMAIL_VERIFICATION_NOTICE_RULES, emailVerificationNoticeShapesByRules } from "./platform-email-verification-notice";

const base = {
  id: "site-1", domain: "hydrated.example", url: "https://hydrated.example", status: "candidate", notes: null, automationAllowed: true, requiresCaptcha: false,
  adapterFactoryCandidate: { status: "BROWSER_REVIEW_REQUIRED", recommendedMode: "BROWSER_REVIEW_REQUIRED", networkHealth: "healthy" },
  anonymousEnrichments: [{ id: "http-1", observedAt: new Date("2026-08-04T00:00:00Z"), contentHash: "hash-http-1", captchaMarkers: [], blockedReason: "no_useful_evidence", sourceUrl: "https://hydrated.example", finalUrl: "https://hydrated.example", observedEntrypoints: { login: ["https://hydrated.example/login"] }, forms: [], observedTargets: [] }],
  browserObservations: []
};

describe("PlatformAnonymousBrowserObservationService", () => {
  it("rejects credential-bearing navigation material without exposing it", () => {
    expect(browserUrlContainsSensitiveMaterial("https://example.test/login?token=secret")).toBe(true);
    expect(browserUrlContainsSensitiveMaterial("https://example.test/activate/public-looking-value")).toBe(true);
    expect(browserUrlContainsSensitiveMaterial("https://example.test/reset_password/550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(browserUrlContainsSensitiveMaterial("https://example.test/login")).toBe(false);
  });

  it("classifies research redirects without expanding execution host authority", () => {
    expect(classifyResearchRedirect("https://example.com", "https://www.example.com/signup", 1)).toBe("SAME_SITE");
    expect(classifyResearchRedirect("https://example.com", "https://auth.example.com/login", 1)).toBe("SAME_SITE");
    expect(classifyResearchRedirect("https://acme.com", "https://auth-acme.io/login", 1)).toBe("RELATED_FIRST_PARTY_CANDIDATE");
    expect(classifyResearchRedirect("https://acme.com", "https://notacme.io/login", 1)).toBe("UNRELATED_EXTERNAL");
    expect(classifyResearchRedirect("https://example.com", "https://accounts.google.com/oauth", 1)).toBe("THIRD_PARTY_AUTH");
    expect(classifyResearchRedirect("https://example.com", "https://checkout.stripe.com/pay", 1)).toBe("PAYMENT_PROVIDER");
    expect(classifyResearchRedirect("https://startup-fixture-a.example", "https://startup-fixture-b.example/", 1)).toBe("UNRELATED_EXTERNAL");
  });

  it("has exactly three Nest runtime dependencies and uses Chromium by default", () => {
    const designTypes = Reflect.getMetadata("design:paramtypes", PlatformAnonymousBrowserObservationService) as unknown[];
    expect(designTypes).toHaveLength(3);
    const service = new PlatformAnonymousBrowserObservationService({} as never, {} as never, new ConfigService());
    expect((service as never as { browserFactory: unknown }).browserFactory).toBe(chromium);
  });

  it("makes a DB-only preview with zero browser or execution side effects", async () => {
    const prisma = { site: { findMany: vi.fn(async () => [base]) } };
    const launch = vi.fn();
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, { enabled: vi.fn() } as never, new ConfigService(), { launch } as never);
    const preview = await service.preview(5);
    expect(preview.selected).toHaveLength(1);
    expect(preview.selected[0]?.sourceUrls.every((url) => new URL(url).hostname === "hydrated.example")).toBe(true);
    expect(preview.sideEffects).toMatchObject({ browserContextsCreated: 0, fillCalls: 0, submitCalls: 0, stateChangingRequests: 0, secretStoreReads: 0, accountReads: 0, mailboxCalls: 0, proxyCalls: 0, captchaCalls: 0 });
    expect(launch).not.toHaveBeenCalled();
  });

  it("admits one exact active authorized site without requiring candidate status", async () => {
    const active = { ...base, status: "active", requiresProxy: false, disabledUntil: null, humanGateProvenance: [] };
    const launch = vi.fn(); const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => active) } } as never, { enabled: vi.fn() } as never, new ConfigService(), { launch } as never);
    await expect(service.previewExact(active.id)).resolves.toMatchObject({ siteId: active.id, domain: active.domain, reason: ["operator_selected_exact_site", "bounded_anonymous_readonly"] });
    expect(launch).not.toHaveBeenCalled();
  });

  it("admits one exact candidate for an explicit GET-only factory observation", async () => {
    const candidate = { ...base, requiresCaptcha: true, requiresProxy: false, disabledUntil: null, humanGateProvenance: [] };
    const launch = vi.fn(); const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => candidate) } } as never, { enabled: vi.fn() } as never, new ConfigService(), { launch } as never);
    await expect(service.previewExact(candidate.id)).resolves.toMatchObject({ siteId: candidate.id, domain: candidate.domain });
    expect(launch).not.toHaveBeenCalled();
  });

  it("rejects an archived exact site but admits CAPTCHA and proxy observations", async () => {
    const selected = { ...base, status: "archived", requiresCaptcha: false, requiresProxy: false, disabledUntil: null, humanGateProvenance: [] };
    const launch = vi.fn();
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => selected) } } as never, { enabled: vi.fn() } as never, new ConfigService(), { launch } as never);
    await expect(service.previewExact(selected.id)).rejects.toThrow("browser_observation_blocked:site_not_active");
    expect(launch).not.toHaveBeenCalled();
    for (const observed of [{ ...base, status: "active", requiresCaptcha: true, requiresProxy: false }, { ...base, status: "active", requiresCaptcha: false, requiresProxy: true }]) {
      const admitted = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => observed) } } as never, { enabled: vi.fn() } as never, new ConfigService(), { launch } as never);
      await expect(admitted.previewExact(observed.id)).resolves.toMatchObject({ siteId: observed.id });
    }
  });

  it("fails closed before Chromium when browser runtime is false", async () => {
    const launch = vi.fn();
    const service = PlatformAnonymousBrowserObservationService.createForTest({} as never, { enabled: vi.fn(() => false) } as never, new ConfigService(), { launch } as never);
    await expect(service.observe({ siteId: "site-1" })).rejects.toMatchObject({ code: "BROWSER_RUNTIME_DISABLED" });
    expect(launch).not.toHaveBeenCalled();
  });

  it("fails closed before Chromium when the required artifact directory is absent", async () => {
    const launch = vi.fn(); const prisma = { site: { findUnique: vi.fn() } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({}), { launch } as never);
    await expect(service.observeSelected({ siteId: "site-1" })).rejects.toThrow("browser_observation_artifact_dir_required");
    expect(launch).not.toHaveBeenCalled(); expect(prisma.site.findUnique).not.toHaveBeenCalled();
  });

  it("returns a typed transient preflight failure when public DNS is temporarily unavailable", async () => {
    const launch = vi.fn();
    const prisma = { site: { findUnique: vi.fn(async () => ({ ...base, status: "active", requiresProxy: false, disabledUntil: null, humanGateProvenance: [] })) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "observation-dns-failure", ...data })), update: vi.fn(async ({ data }) => ({ id: "observation-dns-failure", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const publicAddressLookup = vi.fn(async () => { throw new Error("temporary resolver outage"); });
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch } as never, publicAddressLookup);

    await expect(service.observeSelected({ siteId: "site-1", batchId: "batch-1", sourceUrls: ["https://hydrated.example/"] })).rejects.toThrow("browser_observation_network_preflight_failed");
    expect(launch).not.toHaveBeenCalled(); expect(prisma.browserSiteObservation.update).toHaveBeenCalled();
  });

  it("keeps general candidate research behind the read-only research authority", async () => {
    const launch = vi.fn();
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({} as never, flags as never, new ConfigService({}), { launch } as never);
    await expect(service.observe({ siteId: "site-1" })).rejects.toMatchObject({ code: "RESEARCH_FEATURE_DISABLED" });
    expect(launch).not.toHaveBeenCalled();
  });

  it("write-checks the artifact directory before Chromium and removes its probe", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-l1-artifact-test-")); const launch = vi.fn();
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({} as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: directory }), { launch } as never);
    await expect(service.observe({ siteId: "site-1" })).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]); expect(launch).not.toHaveBeenCalled(); await rm(directory, { recursive: true, force: true });
  });

  it("treats CAPTCHA, bot-wall, policy and cooldown signals as observations, not admission gates", () => {
    expect(browserExclusion({ ...base, requiresCaptcha: true })).toBeNull();
    expect(browserExclusion({ ...base, notes: "legacy registration CAPTCHA required" })).toBeNull();
    expect(browserExclusion({ ...base, notes: "AI assumption: captcha may appear" })).toBeNull();
    expect(browserExclusion({ ...base, anonymousEnrichments: [{ ...base.anonymousEnrichments[0], blockedReason: "robots_blocked" }] })).toBeNull();
    expect(browserExclusion({ ...base, browserObservations: [{ id: "browser-1", observedAt: new Date(), contentHash: "hash-browser", captchaMarkers: [], botWallMarkers: ["Checking your browser"], blockedReason: null }] })).toBeNull();
    expect(browserExclusion({ ...base, adapterFactoryCandidate: { ...base.adapterFactoryCandidate, networkHealth: "cooldown" } })).toBeNull();
    expect(browserExclusion({ ...base, anonymousEnrichments: [{ ...base.anonymousEnrichments[0], captchaMarkers: ["hCaptcha"] }] })).toBeNull();
  });

  it("has no permitted mutation primitives in L1 counters", () => {
    expect(zeroCounters()).toMatchObject({ fillCalls: 0, clickCalls: 0, submitCalls: 0, stateChangingRequests: 0, secretStoreReads: 0, accountReads: 0, mailboxCalls: 0, proxyCalls: 0, captchaCalls: 0 });
  });

  it("researches rendered DOM in one anonymous context without persistence or mutation", async () => {
    let routeHandler: ((route: any) => Promise<void>) | undefined;
    const page = fakePage(vi.fn(), vi.fn());
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async (_: string, handler: any) => { routeHandler = handler; }), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn() }, browserPageObservation: { create: vi.fn() } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const launch = vi.fn(async () => browser); const publicAddressLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService(), { launch } as never, publicAddressLookup);

    const result = await service.research({ siteId: "site-1", maxPages: 4, maxBrowserSeconds: 30, maxRequests: 32 });

    expect(result).toMatchObject({ pagesSucceeded: expect.any(Number), counters: { browserContextsCreated: 1, fillCalls: 0, clickCalls: 0, submitCalls: 0, stateChangingRequests: 0, secretStoreReads: 0, mailboxCalls: 0 } });
    expect(browser.newContext).toHaveBeenCalledWith(expect.objectContaining({ acceptDownloads: false, permissions: [] }));
    expect(publicAddressLookup).toHaveBeenCalledWith("hydrated.example");
    expect(launch).toHaveBeenCalledWith({ args: ["--host-resolver-rules=MAP hydrated.example 93.184.216.34,EXCLUDE localhost"] });
    const exact = route("GET", "https://hydrated.example/editor.js"); await routeHandler!(exact); expect(exact.continue).toHaveBeenCalled();
    const downgrade = route("GET", "http://hydrated.example/editor.js"); await routeHandler!(downgrade); expect(downgrade.abort).toHaveBeenCalled();
    const sibling = route("GET", "https://static.hydrated.example/editor.js"); await routeHandler!(sibling); expect(sibling.abort).toHaveBeenCalled();
    expect(prisma.browserSiteObservation.create).not.toHaveBeenCalled();
    expect(prisma.browserPageObservation.create).not.toHaveBeenCalled();
    expect(context.close).toHaveBeenCalled(); expect(browser.close).toHaveBeenCalled();
  });

  it("settles one exact dynamic multiform registration page and preserves current form ownership", async () => {
    const page = fakePage(vi.fn(), vi.fn(), "注册账户"); let structuralReads = 0;
    const incomplete = dynamicRegistrationSnapshot(false); const complete = dynamicRegistrationSnapshot(true);
    page.url = () => "https://hydrated.example/register";
    page.locator = vi.fn((selector: string) => {
      if (selector === "a[href]") return { evaluateAll: vi.fn(async () => ["https://hydrated.example/register"]) };
      if (selector.startsWith("form input[type=email]")) return { first: () => ({ waitFor: vi.fn(async () => undefined) }) };
      return { evaluateAll: vi.fn(async () => structuralReads++ === 0 ? incomplete : complete) };
    }) as never;
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never);

    const result = await service.research({ siteId: "site-1", sourceUrls: ["https://hydrated.example/register"], maxPages: 1, maxBrowserSeconds: 10, maxRequests: 32, registrationRevalidation: { entrypoint: "https://hydrated.example/register", requiredSemanticFields: ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"] } });

    expect(result.registrationRevalidation).toMatchObject({ attempted: true, observations: 2, semanticFormCandidates: [2, 2], completionReason: "COMPLETE_CURRENT_FORM", failureReason: null, subreason: null, staleReplacedClipAount: 1 });
    expect(result.registrationRevalidation.fieldSetEvolution).toEqual([["PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"], ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"]]);
    expect(result.registrationRevalidation.snapshots[1]).toMatchObject({ ownershipAmbiguous: false, currentChallengeState: "NONE", registrationContextConfidence: "HIGH", selectedForm: { methodClass: "POST", actionClass: "REGISTRATION", roles: ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"], rolePresence: { EMAIL: true, USERNAME: true, PASSWORD: true, PASSWORD_CONFIRMATION: true }, ownedSubmitPresent: true } });
    const forms = result.forms as Array<{ semanticType: string; method: string; fields: Array<{ name: string }> }>;
    expect(forms.find((form) => form.semanticType === "REGISTER")?.fields.map((field) => field.name)).toEqual(["correo", "username", "secret", "secret-repeat"]);
    expect(forms.find((form) => form.fields.some((field) => field.name === "q"))?.fields).toHaveLength(1);
    expect(page.locator).toHaveBeenCalledWith("html");
    expect(result.counters).toMatchObject({ fillCalls: 0, clickCalls: 0, submitCalls: 0, stateChangingRequests: 0 });
  });

  it("matches the qualified lineage before global form rank when several current POST forms exist", async () => {
    const field = (name: string, type = "text", autocomplete = "") => ({ type, name, id: name, placeholder: "", label: "", autocomplete, required: true });
    const exact = { action: "/register", method: "post", fields: [field("email", "email", "email"), field("password", "password", "new-password")], buttons: ["Register"] };
    const higherGenericRank = { action: "/signup", method: "post", fields: [field("other-email", "email", "email"), field("other-user", "text", "username"), field("other-password", "password", "new-password"), field("other-confirm", "password", "new-password")], buttons: ["Create account"] };
    const snapshot = { forms: [exact, higherGenericRank], inputs: [...exact.fields, ...higherGenericRank.fields], buttons: [...exact.buttons, ...higherGenericRank.buttons], links: ["https://hydrated.example/register"], labels: ["Register"], roles: [], frameworkHints: [], hydration: true, truncated: false };
    const qualifiedSurface = buildRegistrationSurfaceLineage({ domain: "hydrated.example", entrypoint: "https://hydrated.example/register", flowClass: "SINGLE_STAGE_ACCOUNT_FORM", methodClass: "POST", actionClass: "REGISTRATION", actionUrl: "https://hydrated.example/register", semanticFields: ["EMAIL", "PASSWORD"], ownedSubmitPresent: true, contextConfidence: "HIGH", observationMethod: "COMPOSITE_READONLY" });

    const result = await researchRegistrationSnapshot(snapshot, { entrypoint: "https://hydrated.example/register", requiredSemanticFields: ["EMAIL", "PASSWORD"], qualifiedSurface });

    expect(result.registrationRevalidation).toMatchObject({ completionReason: "COMPLETE_CURRENT_FORM", snapshots: [expect.objectContaining({ selectedForm: expect.objectContaining({ fingerprint: qualifiedSurface.fingerprint, roles: ["EMAIL", "PASSWORD"] }) })] });
  });

  it("fails closed when only an unrelated complete POST form remains after qualification", async () => {
    const field = (name: string, type = "text", autocomplete = "") => ({ type, name, id: name, placeholder: "", label: "", autocomplete, required: true });
    const changedOriginal = { action: "/register", method: "post", fields: [field("email", "email", "email"), field("password", "password", "new-password")], buttons: ["Continue"] };
    const unrelated = { action: "/signup", method: "post", fields: [field("other-email", "email", "email"), field("other-user", "text", "username"), field("other-password", "password", "new-password"), field("other-confirm", "password", "new-password")], buttons: ["Create account"] };
    const snapshot = { forms: [changedOriginal, unrelated], inputs: [...changedOriginal.fields, ...unrelated.fields], buttons: [...changedOriginal.buttons, ...unrelated.buttons], links: ["https://hydrated.example/register"], labels: ["Register"], roles: [], frameworkHints: [], hydration: true, truncated: false };
    const qualifiedSurface = buildRegistrationSurfaceLineage({ domain: "hydrated.example", entrypoint: "https://hydrated.example/register", flowClass: "SINGLE_STAGE_ACCOUNT_FORM", methodClass: "POST", actionClass: "REGISTRATION", actionUrl: "https://hydrated.example/register", semanticFields: ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"], ownedSubmitPresent: true, contextConfidence: "HIGH", observationMethod: "COMPOSITE_READONLY" });

    const result = await researchRegistrationSnapshot(snapshot, { entrypoint: "https://hydrated.example/register", requiredSemanticFields: qualifiedSurface.semanticFields, qualifiedSurface });

    expect(result.registrationRevalidation).toMatchObject({ completionReason: "STABLE_INCOMPLETE", subreason: "QUALIFIED_REGISTRATION_SURFACE_CHANGED", selectedOwningForm: expect.any(String) });
    expect(result.registrationRevalidation.snapshots.every((item) => item.selectedForm === null)).toBe(true);
  });

  it.each([
    ["missing EMAIL", registrationSnapshotWithUnlabelledControls(), "MISSING_EMAIL"],
    ["missing owned submit", registrationSnapshotWithoutSubmit(), "MISSING_OWNED_SUBMIT"],
    ["registration ownership tie", registrationSnapshotWithTie(), "REGISTRATION_FORM_OWNERSHIP_AMBIGUOUS"]
  ])("persists an exact secret-safe settlement subreason for %s", async (_name, snapshot, subreason) => {
    const result = await researchRegistrationSnapshot(snapshot);
    expect(result.registrationRevalidation).toMatchObject({ attempted: true, observations: 2, completionReason: "STABLE_INCOMPLETE", failureReason: subreason, subreason });
    expect(JSON.stringify(result.registrationRevalidation)).not.toMatch(/credential|cookie|token|secret-value|person@example/iu);
  });

  it("allows only an exact scoped conveyor research capability when global research flags are off", async () => {
    const page = fakePage(vi.fn(), vi.fn());
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const prisma = { placementConveyorAttempt: { findUnique: vi.fn(async () => authorizedAttempt()) }, site: { findUnique: vi.fn(async () => base) } };
    const authority = await new PlatformConveyorReadonlyResearchAuthority(prisma as never).authorize({ conveyorId: "conveyor-1", attemptId: "attempt-1", siteId: "site-1", domain: "hydrated.example" });
    const launch = vi.fn(async () => browser);
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED") } as never, new ConfigService(), { launch } as never);

    const result = await service.research({ siteId: "site-1", maxPages: 4, maxBrowserSeconds: 30, maxRequests: 64, researchAuthority: authority });

    expect(result.counters).toMatchObject({ fillCalls: 0, clickCalls: 0, submitCalls: 0, stateChangingRequests: 0 });
    expect(launch).toHaveBeenCalledOnce();
  });

  it("rejects forged browser research authority before Chromium", async () => {
    const launch = vi.fn();
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn() } } as never, { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED") } as never, new ConfigService(), { launch } as never);
    await expect(service.research({ siteId: "site-1", maxPages: 4, maxBrowserSeconds: 30, maxRequests: 64, researchAuthority: {} as never }))
      .rejects.toMatchObject({ code: "READONLY_RESEARCH_NOT_AUTHORIZED" });
    expect(launch).not.toHaveBeenCalled();
  });

  it("enforces the research wall budget when navigation never settles", async () => {
    const page = fakePage(vi.fn(), vi.fn()); page.goto.mockImplementation(() => new Promise(() => undefined));
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never);
    const started = Date.now();
    const result = await service.research({ siteId: "site-1", maxPages: 4, maxBrowserSeconds: 1, maxRequests: 32 });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(result).toMatchObject({ blockedReason: "main_document_timeout", failedStage: "MAIN_DOCUMENT", partialEvidence: false, partialEvidencePages: 0, pagesSucceeded: 0 });
    expect(context.close).toHaveBeenCalled(); expect(browser.close).toHaveBeenCalled();
  });

  it("retains auth links when a later post-DCL extraction stage times out", async () => {
    const page = fakePage(vi.fn(), vi.fn(), "Join StartupPortalA");
    page.locator = vi.fn((selector: string) => selector === "a[href]"
      ? { evaluateAll: vi.fn(async () => ["https://hydrated.example/signup", "https://hydrated.example/login"]) }
      : { evaluateAll: vi.fn(() => new Promise(() => undefined)) }) as never;
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never);

    const result = await service.research({ siteId: "site-1", maxPages: 1, maxBrowserSeconds: 5, maxRequests: 32 });

    expect(result).toMatchObject({
      blockedReason: "post_dcl_extraction_timeout",
      failedStage: "FORMS",
      partialEvidence: true,
      partialEvidencePages: 1,
      pagesSucceeded: 1,
      observedEntrypoints: { register: ["https://hydrated.example/signup"], login: ["https://hydrated.example/login"] }
    });
  });

  it("retains useful evidence when the post-DCL settle stage never finishes", async () => {
    const page = fakePage(vi.fn(), vi.fn()); page.waitForTimeout.mockImplementation(() => new Promise(() => undefined));
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never);

    const result = await service.research({ siteId: "site-1", maxPages: 1, maxBrowserSeconds: 5, maxRequests: 32 });

    expect(result).toMatchObject({ blockedReason: "page_never_settles", failedStage: "PAGE_SETTLE", partialEvidence: true, partialEvidencePages: 1, pagesSucceeded: 1 });
    expect(result.observedEntrypoints.login).toEqual(["https://hydrated.example/login"]);
  });

  it("types a remote main-document 403 without retrying or fabricating evidence", async () => {
    const page = fakePage(vi.fn(), vi.fn()); page.goto.mockResolvedValue({ status: () => 403 } as never);
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never);

    const result = await service.research({ siteId: "site-1", maxPages: 1, maxBrowserSeconds: 5, maxRequests: 32 });

    expect(result).toMatchObject({ blockedReason: "remote_http_status:403", failedStage: "MAIN_DOCUMENT", partialEvidence: false, partialEvidencePages: 0, pagesSucceeded: 1 });
    expect(context.newPage).toHaveBeenCalledTimes(1);
  });

  it("pins and observes the www origin selected by prior HTTP evidence", async () => {
    const aliasSite = { ...base, domain: "example.test", url: "https://example.test" };
    const page = fakePage(vi.fn(), vi.fn()); page.url = () => "https://www.example.test/login";
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const launch = vi.fn(async () => browser);
    const publicAddressLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(
      { site: { findUnique: vi.fn(async () => aliasSite) } } as never,
      flags as never,
      new ConfigService(),
      { launch } as never,
      publicAddressLookup
    );

    await service.research({ siteId: "site-1", sourceUrls: ["http://www.example.test/unsafe", "https://www.example.test/login"], maxPages: 1, maxBrowserSeconds: 5, maxRequests: 8 });

    expect(page.goto).toHaveBeenCalledWith("https://www.example.test/login", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(publicAddressLookup).toHaveBeenCalledWith("www.example.test");
    expect(launch).toHaveBeenCalledWith({ args: ["--host-resolver-rules=MAP www.example.test 93.184.216.34,EXCLUDE localhost"] });
  });

  it("keeps useful later evidence after one transient page timeout", async () => {
    const timedOut = fakePage(vi.fn(), vi.fn()); timedOut.goto.mockRejectedValue(new Error("navigation timeout"));
    const useful = fakePage(vi.fn(), vi.fn());
    const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn().mockResolvedValueOnce(timedOut).mockResolvedValueOnce(useful), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never);
    const result = await service.research({ siteId: "site-1", sourceUrls: ["https://hydrated.example/", "https://hydrated.example/login"], maxPages: 2, maxBrowserSeconds: 5, maxRequests: 32 });
    expect(result).toMatchObject({ blockedReason: null, pagesSucceeded: 1, observedEntrypoints: { login: ["https://hydrated.example/login"] } });
  });

  it("observes hydrated public controls in an empty context and blocks mutation/external routes", async () => {
    let routeHandler: ((route: any) => Promise<void>) | undefined;
    const publicAddressLookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const fill = vi.fn(); const click = vi.fn(); const page = fakePage(fill, click);
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async (_: string, handler: any) => { routeHandler = handler; }), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const pageRows = { create: vi.fn(async ({ data }) => ({ id: "page-1", ...data })), update: vi.fn(async () => undefined), updateMany: vi.fn(async () => ({ count: 1 })) };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-1", ...data })) }, browserPageObservation: pageRows };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const launch = vi.fn(async () => browser);
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch } as never, publicAddressLookup);
    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"], maxRequests: 1 });
    expect(result.initialCookieCount).toBe(0); expect(result.counters).toMatchObject({ browserContextsCreated: 1, fillCalls: 0, clickCalls: 0, submitCalls: 0, stateChangingRequests: 0 });
    expect(page.goto).toHaveBeenCalledWith("https://hydrated.example/login", expect.objectContaining({ waitUntil: "domcontentloaded", timeout: L1_PAGE_BUDGETS.navigationMs }));
    expect(page.waitForTimeout).toHaveBeenCalledWith(250); expect(page.waitForLoadState).not.toHaveBeenCalled();
    expect(fill).not.toHaveBeenCalled(); expect(click).not.toHaveBeenCalled(); expect((result.evidence as Array<{ type: string }>).some((item) => item.type === "ENTRYPOINT")).toBe(true);
    expect(pageRows.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ approvedUrl: "https://hydrated.example/login", sequence: 0, status: "extracting" }) }));
    expect(pageRows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "completed", completedStages: expect.arrayContaining(["FORMS", "INPUTS"]) }) }));
    const external = route("GET", "https://tracker.example/pixel"); await routeHandler!(external); expect(external.abort).toHaveBeenCalled();
    expect(publicAddressLookup).toHaveBeenCalledOnce(); expect(publicAddressLookup).toHaveBeenCalledWith("hydrated.example");
    expect(launch).toHaveBeenCalledWith({ args: ["--host-resolver-rules=MAP hydrated.example 93.184.216.34,EXCLUDE localhost"] });
    const sameOwner = route("GET", "https://static.hydrated.example/editor.js"); await routeHandler!(sameOwner); expect(sameOwner.abort).toHaveBeenCalled();
    const downgrade = route("GET", "http://hydrated.example/editor.js"); await routeHandler!(downgrade); expect(downgrade.abort).toHaveBeenCalled();
    const otherPort = route("GET", "https://hydrated.example:8443/editor.js"); await routeHandler!(otherPort); expect(otherPort.abort).toHaveBeenCalled();
    const mutation = route("POST", "https://hydrated.example/login"); await routeHandler!(mutation); expect(mutation.abort).toHaveBeenCalled();
    const nonRead = route("OPTIONS", "https://hydrated.example/login"); await routeHandler!(nonRead); expect(nonRead.abort).toHaveBeenCalled();
    const credentialNavigation = route("GET", "https://hydrated.example/activate?token=secret", true); await routeHandler!(credentialNavigation); expect(credentialNavigation.abort).toHaveBeenCalled();
    const credentialSubresource = route("GET", "https://user:secret@hydrated.example/pixel"); await routeHandler!(credentialSubresource); expect(credentialSubresource.abort).toHaveBeenCalled();
    const firstRead = route("GET", "https://hydrated.example/login"); await routeHandler!(firstRead); expect(firstRead.continue).toHaveBeenCalled();
    const overBudget = route("HEAD", "https://hydrated.example/login"); await routeHandler!(overBudget); expect(overBudget.abort).toHaveBeenCalled();
    expect(result.counters).toMatchObject({ stateChangingRequests: 1, blockedStateChangingRequests: 1, nonReadRequests: 1, blockedNonReadRequests: 1, getRequests: 1, externalRequests: 4 });
    expect(context.close).toHaveBeenCalled(); expect(browser.close).toHaveBeenCalled();
  });

  it("retains useful evidence when a page-originated mutation request is successfully aborted", async () => {
    let routeHandler: ((route: any) => Promise<void>) | undefined;
    const page = fakePage(vi.fn(), vi.fn()); const attemptedMutation = route("POST", "https://hydrated.example/telemetry");
    page.goto.mockImplementation(async () => { await routeHandler!(attemptedMutation); return { status: () => 200 } as never; });
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async (_: string, handler: any) => { routeHandler = handler; }), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-aborted-post", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);

    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });

    expect(attemptedMutation.abort).toHaveBeenCalledWith("blockedbyclient"); expect(attemptedMutation.continue).not.toHaveBeenCalled();
    expect(result).toMatchObject({ useful: true, counters: { stateChangingRequests: 1, blockedStateChangingRequests: 1, fillCalls: 0, typeCalls: 0, clickCalls: 0, submitCalls: 0 } }); expect(result.blockedReason).toBeFalsy();
    expect(anonymousBrowserUnsafeCounterReasons(result.counters)).toEqual([]);
  });

  it("recognizes a form-less editor with typed controls and a commit action", async () => {
    const page = fakePage(vi.fn(), vi.fn(), "Public editor", {
      forms: [],
      inputs: [
        { type: "url", name: "", id: "", placeholder: "", label: "", autocomplete: "" },
        { type: "url", name: "", id: "", placeholder: "", label: "", autocomplete: "" },
        { type: "contenteditable", name: "", id: "body", placeholder: "Write your story", label: "Write your story", autocomplete: "" },
      ],
      buttons: ["Publish"],
      labels: [],
      roles: [],
      frameworkHints: [],
      hydration: false,
    });
    page.url = () => "https://hydrated.example/";
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-formless", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);

    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/"] });

    expect(result).toMatchObject({ useful: true, aiEligible: false, blockedReason: undefined });
    const evidence = result.evidence as Array<{ type: string; value: string }>;
    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "CONTROL_TARGET", value: expect.stringContaining('"type":"url"') }),
      expect.objectContaining({ type: "CONTROL_TARGET", value: expect.stringContaining('"type":"contenteditable"') }),
      expect.objectContaining({ type: "ACTION_TARGET", value: expect.stringContaining("Publish") }),
    ]));
    const urlEvidence = evidence.filter((item) => item.type === "CONTROL_TARGET" && item.value.includes('"type":"url"')) as Array<{ type: string; value: string; evidenceHash?: string }>;
    expect(urlEvidence).toHaveLength(2); expect(new Set(urlEvidence.map((item) => item.evidenceHash)).size).toBe(2);
    expect(urlEvidence.every((item) => item.value.includes('"evidencePageUrl":"https://hydrated.example/"'))).toBe(true);
  });


  it("fails closed when a non-read request is not confirmed aborted but allows isolated response cookies", () => {
    expect(anonymousBrowserUnsafeCounterReasons({ stateChangingRequests: 1, blockedStateChangingRequests: 0 })).toContain("stateChangingRequests");
    expect(anonymousBrowserUnsafeCounterReasons({ nonReadRequests: 1, blockedNonReadRequests: 0 })).toContain("nonReadRequests");
    expect(anonymousBrowserUnsafeCounterReasons({ stateChangingRequests: 0, blockedStateChangingRequests: 1 })).toContain("stateChangingRequests");
    expect(anonymousBrowserUnsafeCounterReasons({ ...zeroCounters(), blockedStateChangingRequests: -1 })).toContain("blockedStateChangingRequests");
    expect(anonymousBrowserUnsafeCounterReasons({ ...zeroCounters(), stateChangingRequests: "1" } as never)).toContain("stateChangingRequests");
    expect(anonymousBrowserUnsafeCounterReasons({ ...zeroCounters(), finalCookieCount: 1 })).toEqual([]);
    expect(anonymousBrowserUnsafeCounterReasons({ ...zeroCounters(), finalCookieCount: undefined } as never)).toEqual([]);
  });

  it("retains a useful page when another approved URL fails to load", async () => {
    const good = fakePage(vi.fn(), vi.fn());
    const bad = fakePage(vi.fn(), vi.fn());
    bad.goto = vi.fn(async () => { throw new Error("net::ERR_BLOCKED_BY_CLIENT"); }) as never;
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn().mockResolvedValueOnce(good).mockResolvedValueOnce(bad), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-partial", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => ["BROWSER_EXECUTION_ENABLED", "ANONYMOUS_BROWSER_OBSERVATION", "AI_READONLY_ENRICHMENT"].includes(name)) };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);
    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login", "https://hydrated.example/register"] });
    expect(result.pagesSucceeded).toBe(1);
    expect(result.blockedReason).toBeUndefined();
    expect(result.useful).toBe(true);
  });

  it("fails closed when the final cookie snapshot cannot be read", async () => {
    const page = fakePage(vi.fn(), vi.fn());
    const cookies = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("browser closed"));
    const context = { cookies, tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-cookie-proof-failed", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);

    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });

    expect(result).toMatchObject({ blockedReason: "blocked_security", counters: { finalCookieCount: 0, finalCookieReadFailures: 1 } });
    expect(anonymousBrowserUnsafeCounterReasons(result.counters)).toContain("finalCookieReadFailures");
  });

  it("bounds a hung final cookie proof and fails closed", async () => {
    const page = fakePage(vi.fn(), vi.fn());
    const cookies = vi.fn().mockResolvedValueOnce([]).mockImplementationOnce(() => new Promise(() => undefined));
    const context = { cookies, tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-cookie-proof-timeout", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);
    const started = Date.now();

    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });

    expect(Date.now() - started).toBeLessThan(1_000); expect(result).toMatchObject({ blockedReason: "blocked_security", counters: { finalCookieReadFailures: 1 } });
  });

  it("keeps the general research result fail-closed when final cookie proof fails", async () => {
    const page = fakePage(vi.fn(), vi.fn());
    const context = { cookies: vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("browser closed")), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never);

    const result = await service.research({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"], maxPages: 1, maxBrowserSeconds: 5, maxRequests: 32 });

    expect(result).toMatchObject({ blockedReason: "blocked_security", counters: { finalCookieReadFailures: 1 } });
  });

  it("interrupts a slow page at its own deadline, persists it, then observes the next approved page", async () => {
      const slow = fakePage(vi.fn(), vi.fn()); slow.goto.mockImplementation(() => new Promise(() => undefined));
      const next = fakePage(vi.fn(), vi.fn());
      const rows = { create: vi.fn(async ({ data }) => ({ id: `page-${data.sequence}`, ...data })), update: vi.fn(async () => undefined), updateMany: vi.fn(async () => ({ count: 2 })) };
      const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn().mockResolvedValueOnce(slow).mockResolvedValueOnce(next), close: vi.fn(async () => undefined) };
      const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
      const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-timeout", ...data })) }, browserPageObservation: rows };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
      const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);
      const pending = service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/", "https://hydrated.example/login"] });
      const result = await pending;
      expect(context.newPage).toHaveBeenCalledTimes(2);
      expect(rows.create).toHaveBeenNthCalledWith(1, expect.objectContaining({ data: expect.objectContaining({ sequence: 0, status: "page_timeout", navigationStartedAt: expect.any(Date), pageCleanupCompletedAt: expect.any(Date) }) }));
      expect(rows.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "page-1" }, data: expect.objectContaining({ status: "completed" }) }));
      expect(result.pagesSucceeded).toBe(1);
  }, 10_000);

  it("persists fixture screenshot and trace artifacts after the writable preflight", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-l1-artifacts-")); const page = fakePage(vi.fn(), vi.fn());
    page.screenshot.mockImplementation(async (input?: { path: string }) => { if (input) await writeFile(input.path, "fixture-screenshot"); });
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async ({ path }: { path: string }) => writeFile(path, "fixture-trace")) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-artifact", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: directory }), { launch: vi.fn(async () => browser) } as never);
    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });
    await access(result.screenshotPath!); await access(result.tracePath!); await rm(directory, { recursive: true, force: true });
  });

  it("keeps page evidence and screenshots when a bounded trace flush times out", async () => {
    const directory = await mkdtemp(join(tmpdir(), "veriflow-l1-trace-timeout-"));
    try {
      const page = fakePage(vi.fn(), vi.fn()); page.screenshot.mockImplementation(async (input?: { path: string }) => { if (input) await writeFile(input.path, "fixture-screenshot"); });
      const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(() => new Promise(() => undefined)) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
      const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
      const rows = { create: vi.fn(async ({ data }) => ({ id: "page-trace", ...data })), update: vi.fn(async () => undefined), updateMany: vi.fn(async () => ({ count: 1 })) };
      const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-trace", ...data })) }, browserPageObservation: rows };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
      const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: directory }), { launch: vi.fn(async () => browser) } as never);
      const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });
      await access(result.screenshotPath!);
      expect(result).toMatchObject({ traceStatus: "flush_timeout", artifactIncomplete: true });
      expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ type: "png", fullPage: true }));
      expect(rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ typedEvidence: expect.any(Array), screenshotPath: expect.any(String) }) }));
      expect(rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ persistenceMs: expect.any(Number) }) }));
      expect(rows.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { traceDisposition: "flush_timeout" } }));
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 8_000);

  it("preserves forms and inputs when a later extraction checkpoint times out", async () => {
    const page = fakePage(vi.fn(), vi.fn());
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const rows = { create: vi.fn(async ({ data }) => ({ id: "page-partial", ...data })), update: vi.fn(async () => undefined), updateMany: vi.fn(async () => ({ count: 1 })) };
    const checkpoints = { create: vi.fn(async ({ data }) => { if (data.stage === "BUTTONS") throw new Error("page_timeout:BUTTONS"); }) };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-partial", ...data })) }, browserPageObservation: rows, browserPageEvidenceCheckpoint: checkpoints };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);

    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });

    expect(rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ typedEvidence: expect.arrayContaining([expect.objectContaining({ type: "FORM_TARGET" })]) }) }));
    expect(checkpoints.create.mock.calls.map(([input]) => input.data.stage)).toEqual(expect.arrayContaining(["PAGE_METADATA", "FORMS", "INPUTS", "BUTTONS"]));
    expect(rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "partial_timeout", partialEvidenceAvailable: true, timedOutStage: "BUTTONS" }) }));
  });

  it("keeps per-stage budgets within the 1.2 second extraction envelope", () => {
    const total = Object.values(L1_EXTRACTION_STAGE_BUDGETS).reduce((sum, value) => sum + value, 0);
    expect(total).toBeLessThanOrEqual(L1_PAGE_BUDGETS.extractionMs);
  });

  it("keeps a deterministic capped large-DOM fixture as partial typed evidence", async () => {
    const page = fakePage(vi.fn(), vi.fn(), "Large fixture login", { forms: Array.from({ length: 20 }, () => ({ action: "/login", method: "get" })), inputs: Array.from({ length: 32 }, (_, index) => ({ type: "text", name: `field-${index}`, placeholder: `Field ${index}`, label: `Field ${index}` })), truncated: true });
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const rows = { create: vi.fn(async ({ data }) => ({ id: "page-large", ...data })), update: vi.fn(async () => undefined), updateMany: vi.fn(async () => ({ count: 1 })) };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-large", ...data })) }, browserPageObservation: rows };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);

    await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });

    expect(rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ truncated: true, forms: expect.any(Array), semanticTargets: expect.any(Array) }) }));
  });

  it("takes the screenshot after core evidence and before a late optional-stage timeout", async () => {
    const page = fakePage(vi.fn(), vi.fn());
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const rows = { create: vi.fn(async ({ data }) => ({ id: "page-shot", ...data })), update: vi.fn(async () => undefined), updateMany: vi.fn(async () => ({ count: 1 })) };
    const checkpoints = { create: vi.fn(async ({ data }) => { if (data.stage === "ACCESSIBILITY_LABELS") throw new Error("page_timeout:ACCESSIBILITY_LABELS"); }) };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-shot", ...data })) }, browserPageObservation: rows, browserPageEvidenceCheckpoint: checkpoints };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);

    await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login"] });

    expect(page.screenshot).toHaveBeenCalled();
    expect(rows.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "partial_timeout", timedOutStage: "ACCESSIBILITY_LABELS", partialEvidenceAvailable: true }) }));
  });

  it("reserves cleanup time inside the hard 30-second L1 wall limit", () => {
    expect(L1_MAX_WALL_MS).toBe(30_000); expect(L1_PAGE_TIMEOUT_MS).toBe(7_000); expect(L1_CLEANUP_RESERVE_MS).toBe(2_000);
    expect(L1_PAGE_TIMEOUT_MS).toBeLessThanOrEqual(L1_MAX_WALL_MS - L1_CLEANUP_RESERVE_MS);
  });

  it("stops after the first confirmed public CAPTCHA marker without interaction", async () => {
    const page = fakePage(vi.fn(), vi.fn(), "hCaptcha required");
    const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
    const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
    const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-captcha", ...data })) } };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
    const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);
    const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/login", "https://hydrated.example/register"] });
    expect(result).toMatchObject({ blockedReason: "human_gate_captcha_marker", pagesAttempted: 1, pagesSucceeded: 1 });
    expect(context.newPage).toHaveBeenCalledTimes(1);
    expect(result.counters).toMatchObject({ fillCalls: 0, typeCalls: 0, clickCalls: 0, submitCalls: 0, stateChangingRequests: 0 });
  });
});

/** Golden persisted hashes of a notice-free registration page observed through the L1 observer, captured on the
 * interface base b151980 before any P9 product change. The page row (typed evidence, its hash, the page content hash)
 * and the observation (evidence, content hash) must keep these exact bytes, so stored rows and new notice-free rows
 * package identically and no browser schema version has to move. */
describe("notice-free browser observation stays byte-identical", () => {
  it("persists the same page evidence and observation hashes for a registration page without a notice", async () => {
    const observed = await observeGoldenRegistrationPage();
    expectObserverGolden(observed.golden);
  });
});

/** Visible body copy of the observed page is reduced to the closed notice shape set by the shared classifier, which
 * runs in the page on a handle to the blocks (here: a fake handle running it in Node), and recorded only as typed
 * evidence items of that page; a page without a notice keeps its golden bytes. */
describe("e-mail verification notices in browser observation", () => {
  const NOTICE = "After you sign up, we will email you a confirmation link to activate your account.";
  // A handle without jsonValue: the observer must never ask the page for the text itself (P9R0-F3).
  const bodyBlocksHandle = (blocks: unknown) => ({ evaluate: vi.fn(async (fn: (value: unknown, arg: unknown) => unknown, arg: unknown) => fn(blocks, arg)), dispose: vi.fn(async () => undefined) });
  const withBodyBlocks = (blocks: unknown, handle = bodyBlocksHandle(blocks)) => (page: any) => {
    page.evaluateHandle = vi.fn(async () => handle);
  };

  it("records one typed notice item per announced shape on the page and stores no page text", async () => {
    const handle = bodyBlocksHandle(["Create account", NOTICE, "Already registered? Sign in"]);
    const observed = await observeGoldenRegistrationPage(withBodyBlocks(undefined, handle));
    expect(handle.evaluate).toHaveBeenCalledWith(emailVerificationNoticeShapesByRules, EMAIL_VERIFICATION_NOTICE_RULES);
    expect(handle.dispose).toHaveBeenCalled();
    const notices = (observed.pageRow.typedEvidence as Array<{ type: string; value: string; evidenceHash: string }>).filter((item) => item.type === "EMAIL_VERIFICATION_NOTICE");
    expect(notices).toEqual([{ type: "EMAIL_VERIFICATION_NOTICE", value: "MAGIC_LINK", evidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/u) }]);
    expect(observed.pageRow.evidenceHash).toBe(sha256Json(observed.pageRow.typedEvidence));
    expect((observed.pageRow.typedEvidence as Array<{ type: string }>).filter((item) => item.type !== "EMAIL_VERIFICATION_NOTICE")).toHaveLength(observed.pageRow.typedEvidence.length - 1);
    expect(sha256Json((observed.pageRow.typedEvidence as Array<{ type: string }>).filter((item) => item.type !== "EMAIL_VERIFICATION_NOTICE"))).toBe(OBSERVER_GOLDEN.typedEvidenceDigest);
    expect(observed.pageRow.completedStages).toEqual(OBSERVER_GOLDEN.completedStages);
    expect((observed.result.evidence as Array<{ type: string; value: string }>).filter((item) => item.type === "EMAIL_VERIFICATION_NOTICE").map((item) => item.value)).toEqual(["MAGIC_LINK"]);
    const persisted = JSON.stringify([observed.rows.create.mock.calls, observed.rows.update.mock.calls, observed.prisma.browserSiteObservation.create.mock.calls, observed.result]);
    expect(persisted).not.toContain("confirmation link to activate");
    expect(persisted).not.toContain("Already registered");
  });

  it("records both shapes when the page announces a link and a code", async () => {
    const observed = await observeGoldenRegistrationPage(withBodyBlocks(["Enter the code we send to confirm your email.", "Or confirm your email with the link"]));
    expect((observed.pageRow.typedEvidence as Array<{ type: string; value: string }>).filter((item) => item.type === "EMAIL_VERIFICATION_NOTICE").map((item) => item.value)).toEqual(["MAGIC_LINK", "OTP"]);
  });

  it.each([
    ["no notice", ["Create account", "Join the community today."]],
    ["no readable body", { forms: [] }],
    ["blocks of the wrong type", [1, null, { text: NOTICE }]],
  ])("keeps the golden page and observation bytes with %s", async (_case, blocks) => {
    expect((await observeGoldenRegistrationPage(withBodyBlocks(blocks))).golden).toEqual(OBSERVER_GOLDEN);
  });

  it("keeps the golden bytes and records no notice when reading the body fails", async () => {
    const observed = await observeGoldenRegistrationPage((page: any) => {
      page.evaluateHandle = vi.fn(async () => { throw new Error(`body read failed: ${NOTICE}`); });
    });
    expect(observed.golden).toEqual(OBSERVER_GOLDEN);
    expect(JSON.stringify(observed.rows.update.mock.calls)).not.toContain("confirmation link");
  });
});

const OBSERVER_GOLDEN = {
  typedEvidenceDigest: "84e15b32af601224445f8582a7ce6b83047f83613a0fb13f395971293ebee623", evidenceHash: "84e15b32af601224445f8582a7ce6b83047f83613a0fb13f395971293ebee623",
  pageContentHash: "48e56b1ab5f325800b0019ecf04f41cbf2945803dd9c5518e2c3077ab71429b5", partialEvidenceCount: 9,
  contentHash: "c1f0a830636ae91ee283062574167a8275e48e29b95414a53cb355fdc7842bae", evidenceDigest: "84e15b32af601224445f8582a7ce6b83047f83613a0fb13f395971293ebee623",
  completedStages: ["PAGE_METADATA", "LINKS", "FORMS", "INPUTS", "BUTTONS", "ACCESSIBILITY_LABELS", "ASSERTION_MARKER_CANDIDATES", "FRAMEWORK_HINTS"],
};
function expectObserverGolden(actual: typeof OBSERVER_GOLDEN) { expect(actual).toEqual(OBSERVER_GOLDEN); }

async function observeGoldenRegistrationPage(adjustPage: (page: any) => void = () => undefined) {
  const field = (type: string, name: string, label: string, autocomplete: string) => ({ tag: "input", type, name, id: "", placeholder: "", label, autocomplete, required: true, cssHint: `[name="${name}"]`, formIndex: 0 });
  const fields = [field("email", "email", "Email", "email"), field("password", "password", "Password", "new-password")];
  const page: any = fakePage(vi.fn(), vi.fn(), "Create account", {
    forms: [{ formIndex: 0, action: "/register", method: "post", fields, buttons: ["Create account"] }], inputs: fields, buttons: ["Create account"],
    buttonTargets: [{ kind: "button", targetType: "button", tag: "button", type: "submit", formIndex: 0, visibleText: "Create account", runtimeActivation: "NATIVE_SUBMIT" }],
    links: ["https://hydrated.example/login"], labels: ["Email", "Password"], roles: [], frameworkHints: [], hydration: false,
  });
  page.url = () => "https://hydrated.example/register";
  adjustPage(page);
  const context = { cookies: vi.fn(async () => []), tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }, route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
  const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined), version: vi.fn(() => "fixture-chromium") };
  const rows = { create: vi.fn(async ({ data }) => ({ id: "page-golden", ...data })), update: vi.fn(async () => undefined), updateMany: vi.fn(async () => ({ count: 1 })) };
  const prisma = { site: { findUnique: vi.fn(async () => base) }, browserSiteObservation: { create: vi.fn(async ({ data }) => ({ id: "obs-golden", ...data })) }, browserPageObservation: rows };
  const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
  const service = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags as never, new ConfigService({ PLATFORM_ARTIFACTS_DIR: "/tmp/veriflow-browser-observation-test" }), { launch: vi.fn(async () => browser) } as never);
  const result = await service.observe({ siteId: "site-1", sourceUrls: ["https://hydrated.example/register"], maxPages: 1 });
  const pageRow = (rows.update.mock.calls as any[]).map((call) => call[0].data).find((data) => Array.isArray(data.typedEvidence))!;
  return {
    pageRow, result, rows, prisma,
    golden: {
      typedEvidenceDigest: sha256Json(pageRow.typedEvidence), evidenceHash: pageRow.evidenceHash, pageContentHash: pageRow.pageContentHash, partialEvidenceCount: pageRow.partialEvidenceCount,
      contentHash: String((result as { contentHash?: unknown }).contentHash), evidenceDigest: sha256Json(result.evidence), completedStages: pageRow.completedStages,
    },
  };
}
function sha256Json(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

function authorizedAttempt() {
  return {
    id: "attempt-1", conveyorId: "conveyor-1", status: "RUNNING", route: "UNKNOWN", domain: "hydrated.example", siteId: "site-1", permissionEvidenceId: "evidence-1",
    site: { id: "site-1", domain: "hydrated.example", url: "https://hydrated.example", status: "candidate", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "public-registration-reviewed: test evidence", humanGateProvenance: [] },
    permissionEvidence: { id: "evidence-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null },
    conveyor: { status: "RUNNING", concurrency: 1, targetLinkId: "target-1", policy: { schemaVersion: "placement-conveyor-policy-v1", targetLinkId: "target-1", mutationPermission: { evidenceIdsByDomain: { "hydrated.example": "evidence-1" } }, captchaSolves: 0, perDomainAiBudgetUsd: 1.15, maxRegistrationSubmissions: 2, maxPlacementMutations: 1, concurrency: 1, admission: { automationAllowed: true, structuredPermissionEvidence: true, captchaAbsent: true } } }
  };
}

function route(method: string, url: string, navigation = false) { return { request: () => ({ method: () => method, url: () => url, isNavigationRequest: () => navigation }), abort: vi.fn(), continue: vi.fn() }; }
function dynamicRegistrationSnapshot(complete: boolean) {
  const field = (name: string, type = "text", autocomplete = "") => ({ type, name, id: name, placeholder: "", label: "", autocomplete, required: true });
  const registrationFields = [field("username", "text", "username"), field("secret", "password", "new-password"), field("secret-repeat", "password", "new-password")];
  if (complete) registrationFields.unshift(field("correo", "email", "email"));
  const forms = [
    { action: "/search", method: "get", fields: [field("q", "text", "")], buttons: ["Search"] },
    { action: "/login", method: "post", fields: [field("login", "email", "email"), field("login-secret", "password", "current-password")], buttons: ["登录"] },
    { action: "/register", method: "post", fields: registrationFields, buttons: ["创建账户"] }
  ];
  return { forms, inputs: forms.flatMap((form) => form.fields), buttons: forms.flatMap((form) => form.buttons), links: ["https://hydrated.example/register"], labels: ["注册账户"], roles: [], frameworkHints: ["NodeBB"], hydration: true, truncated: false };
}
function registrationSnapshotWithoutSubmit() { const value = dynamicRegistrationSnapshot(true); return { ...value, forms: value.forms.map((form) => form.action === "/register" ? { ...form, buttons: [] } : form), buttons: value.forms.filter((form) => form.action !== "/register").flatMap((form) => form.buttons) }; }
function registrationSnapshotWithTie() { const value = dynamicRegistrationSnapshot(true); const registration = value.forms.find((form) => form.action === "/register")!; return { ...value, forms: [...value.forms, { ...registration, action: "/signup" }], buttons: [...value.buttons, ...registration.buttons] }; }
function registrationSnapshotWithUnlabelledControls() { const value = dynamicRegistrationSnapshot(false); const unknown = Array.from({ length: 3 }, () => ({ type: "text", name: "", id: "", placeholder: "", label: "", autocomplete: "", required: false })); return { ...value, forms: value.forms.map((form) => form.action === "/register" ? { ...form, fields: [...form.fields, ...unknown] } : form), inputs: [...value.inputs, ...unknown] }; }
async function researchRegistrationSnapshot(snapshot: ReturnType<typeof dynamicRegistrationSnapshot>, registrationRevalidation: { entrypoint: string; requiredSemanticFields: string[]; qualifiedSurface?: ReturnType<typeof buildRegistrationSurfaceLineage> } = { entrypoint: "https://hydrated.example/register", requiredSemanticFields: ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"] }) {
  const page = fakePage(vi.fn(), vi.fn(), "注册账户"); page.url = () => "https://hydrated.example/register";
  page.locator = vi.fn((selector: string) => selector === "a[href]" ? { evaluateAll: vi.fn(async () => ["https://hydrated.example/register"]) } : selector.startsWith("form input[type=email]") ? { first: () => ({ waitFor: vi.fn(async () => undefined) }) } : { evaluateAll: vi.fn(async () => snapshot) }) as never;
  const context = { cookies: vi.fn(async () => []), route: vi.fn(async () => undefined), newPage: vi.fn(async () => page), close: vi.fn(async () => undefined) };
  const browser = { newContext: vi.fn(async () => context), close: vi.fn(async () => undefined) };
    const flags = { enabled: vi.fn((name: string) => name === "BROWSER_EXECUTION_ENABLED" || name === "ANONYMOUS_BROWSER_OBSERVATION" || name === "AI_READONLY_ENRICHMENT") };
  return PlatformAnonymousBrowserObservationService.createForTest({ site: { findUnique: vi.fn(async () => base) } } as never, flags as never, new ConfigService(), { launch: vi.fn(async () => browser) } as never).research({ siteId: "site-1", sourceUrls: ["https://hydrated.example/register"], maxPages: 1, maxBrowserSeconds: 10, maxRequests: 32, registrationRevalidation });
}
function fakePage(fill: ReturnType<typeof vi.fn>, click: ReturnType<typeof vi.fn>, title = "Fixture login", overrides: Partial<{ forms: Array<Record<string, unknown>>; inputs: Array<Record<string, unknown>>; buttons: string[]; buttonTargets: Array<Record<string, unknown>>; links: string[]; labels: string[]; roles: string[]; frameworkHints: string[]; hydration: boolean; truncated: boolean }> = {}) {
  const items: Record<string, Array<Record<string, string>>> = {
    "form": [{ action: "/login", method: "get" }],
    "input:not([type=hidden])": [{ type: "text", name: "username", placeholder: "Username", "aria-label": "Username" }, { type: "password", name: "secret", placeholder: "Password", "aria-label": "Password" }],
    "button,[role=button]": [{ text: "Sign in" }], "label": [{ text: "Username" }, { text: "Password" }], "[role]": [{ role: "button" }], "[data-reactroot],#__next,[data-v-app]": [{ }]
  };
  const defaultButtons = items["button,[role=button]"].map(({ text }) => text);
  const structural = { forms: items.form.map(({ action, method }, formIndex) => ({ formIndex, action, method })), inputs: items["input:not([type=hidden])"].map(({ type, name, placeholder, "aria-label": label }) => ({ tag: "input", type, name, placeholder, label, formIndex: 0 })), buttons: defaultButtons, buttonTargets: defaultButtons.map((visibleText) => ({ kind: "button", targetType: "button", tag: "button", type: "submit", formIndex: 0, visibleText, runtimeActivation: "NATIVE_SUBMIT" })), links: ["/login"], labels: items.label.map(({ text }) => text), roles: items["[role]"].map(({ role }) => role), frameworkHints: [], hydration: true, truncated: false, ...overrides };
  if (overrides.buttons && !overrides.buttonTargets) structural.buttonTargets = overrides.buttons.map((visibleText) => ({ kind: "button", targetType: "button", tag: "button", type: "button", formIndex: null, visibleText, runtimeActivation: "UNPROVEN" }));
  const locator = (selector: string) => ({ count: vi.fn(async () => items[selector]?.length ?? 0), nth: (index: number) => ({ getAttribute: vi.fn(async (name: string) => items[selector]?.[index]?.[name] ?? null), innerText: vi.fn(async () => items[selector]?.[index]?.text ?? "") }), first: () => ({ getAttribute: vi.fn(async () => null) }), evaluateAll: vi.fn(async () => selector === "a[href]" ? structural.links : structural) });
  return { goto: vi.fn(async () => ({ status: () => 200 })), waitForLoadState: vi.fn(async () => undefined), waitForTimeout: vi.fn(async () => undefined), url: () => "https://hydrated.example/login", title: vi.fn(async () => title), locator, close: vi.fn(async () => undefined), fill, click, screenshot: vi.fn(async (_input?: { path: string }) => undefined) };
}
