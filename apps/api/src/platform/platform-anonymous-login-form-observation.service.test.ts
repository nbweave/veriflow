import { describe, expect, it, vi } from "vitest";
import { classifyAnonymousLoginFormEvidence, normalizeLoginFormAction, PlatformAnonymousLoginFormObservationService, submitControlSignature } from "./platform-anonymous-login-form-observation.service";
import { portalfixtureaCleanLoginContract } from "./portal-clean-login-contract";

const sourceUrl = "https://portalfixturea.test/user";
const staticForm = { method: "post", action: "/user/login", fields: [{ type: "text", label: "Username" }, { type: "password", label: "Password" }], submit: { role: "button", type: "submit", label: "Log in", formIndex: 0 } };

describe("anonymous login-form evidence boundary", () => {
  it("normalizes relative and absolute same-host POST actions without retaining query values", () => {
    expect(normalizeLoginFormAction("/user/login?csrf=discard", sourceUrl, "portalfixturea.test")).toEqual({ status: "observed", host: "portalfixturea.test", path: "/user/login", queryPolicy: "query_present_not_persisted" });
    expect(classifyAnonymousLoginFormEvidence({ forms: [{ ...staticForm, action: "https://portalfixturea.test/user/login" }], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("EXACT_FORM_ACTION_ALREADY_OBSERVED");
  });

  it("keeps empty action NEEDS_REVIEW and blocks external or javascript actions", () => {
    expect(normalizeLoginFormAction("", sourceUrl, "portalfixturea.test").status).toBe("same_document_candidate");
    expect(normalizeLoginFormAction("https://external.test/login", sourceUrl, "portalfixturea.test").status).toBe("blocked_external");
    expect(normalizeLoginFormAction("javascript:submit()", sourceUrl, "portalfixturea.test").status).toBe("blocked_javascript");
    expect(classifyAnonymousLoginFormEvidence({ forms: [{ ...staticForm, action: "javascript:submit()" }], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("CLIENT_SIDE_LOGIN_MUTATION");
  });

  it("fails closed for multiple forms or submits, non-submit buttons, CAPTCHA, MFA, and missing static action", () => {
    expect(classifyAnonymousLoginFormEvidence({ forms: [staticForm, staticForm], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("MULTI_FORM_AMBIGUOUS");
    expect(classifyAnonymousLoginFormEvidence({ forms: [{ ...staticForm, submit: [staticForm.submit!, staticForm.submit!] }], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("MULTI_SUBMIT_AMBIGUOUS");
    expect(classifyAnonymousLoginFormEvidence({ forms: [{ ...staticForm, submit: { role: "button", type: "button", label: "Continue" } }], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("FORM_ACTION_MISSING");
    expect(classifyAnonymousLoginFormEvidence({ forms: [{ ...staticForm, captchaMarker: "captcha" }], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("HUMAN_REQUIRED");
    expect(classifyAnonymousLoginFormEvidence({ forms: [{ ...staticForm, mfaMarker: "mfa" }], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("HUMAN_REQUIRED");
    expect(classifyAnonymousLoginFormEvidence({ forms: [{ ...staticForm, action: null }], sourceUrl, allowedHost: "portalfixturea.test" }).classification).toBe("FORM_ACTION_MISSING");
  });

  it("uses a deterministic submit signature and never derives it from hidden data", () => {
    const signed = submitControlSignature(staticForm.submit!);
    expect(signed).toBe(submitControlSignature(staticForm.submit!));
    expect(signed).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects nested hidden-value/CSRF metadata instead of importing it as evidence", async () => {
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "portal-fixture-a.example" })) },
      adapterPlatformBinding: { findFirst: vi.fn(async () => ({ adapterId: "adapter-1", adapterVersionId: "version-1", adapterVersion: { version: 1, contract: portalfixtureaCleanLoginContract } })) },
      loginMutationEnvelope: { findMany: vi.fn(async () => []) },
      browserSiteObservation: { findMany: vi.fn(async () => [{ id: "ob-1", sourceUrl, forms: [{ ...staticForm, fields: [{ type: "hidden", csrfValue: "never-read" }] }], captchaMarkers: [], botWallMarkers: [], policyStatus: null }]) },
      anonymousSiteEnrichment: { findMany: vi.fn(async () => []) }, platformContractCompletionEvidence: { count: vi.fn(async () => 0) }, siteScenario: { count: vi.fn(async () => 0) }, siteAccountCredential: { count: vi.fn(async () => 0) }
    };
    const service = new PlatformAnonymousLoginFormObservationService(prisma as never, { get: vi.fn() } as never, { enabled: vi.fn(() => false) } as never);
    const result = await service.forensic("portal-fixture-a.example");
    expect(result.classification).toBe("FORM_ACTION_MISSING");
    expect(result.sources.secretOrAccountValueRead).toBe(false);
  });

  it("creates a new immutable plan version after a prior run without changing the old plan or safety boundaries", async () => {
    const planCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "plan-1", ...data }));
    const planUpdate = vi.fn();
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "portal-fixture-a.example" })) },
      adapterPlatformBinding: { findFirst: vi.fn(async () => ({ adapterId: "adapter-1", adapterVersionId: "version-1", adapterVersion: { version: 1, contract: portalfixtureaCleanLoginContract } })) },
      loginMutationEnvelope: { findMany: vi.fn(async () => []) },
      browserSiteObservation: { findMany: vi.fn(async () => []) }, anonymousSiteEnrichment: { findMany: vi.fn(async () => []) },
      platformContractCompletionEvidence: { count: vi.fn(async () => 0) }, siteScenario: { count: vi.fn(async () => 0) }, siteAccountCredential: { count: vi.fn(async () => 1) },
      anonymousLoginFormObservationPlan: {
        findFirst: vi.fn(async () => ({ id: "plan-old", planVersion: 1, planHash: "old-hash", _count: { runs: 1 } })),
        findUnique: vi.fn(async () => null), create: planCreate, update: planUpdate
      }
    };
    const service = new PlatformAnonymousLoginFormObservationService(prisma as never, { get: vi.fn() } as never, { enabled: vi.fn(() => false) } as never);
    const result = await service.prepare("portal-fixture-a.example");
    expect(result.plan).toMatchObject({ id: "plan-1", planVersion: 2, status: "OBSERVATION_PREPARED_NOT_APPROVED", maxWallTimeSeconds: 30, maxCostUsd: 0.003, maxRetries: 0, maxContexts: 1 });
    expect(planUpdate).not.toHaveBeenCalled();
    expect(planCreate.mock.calls[0]?.[0].data).not.toHaveProperty("version");
    expect(JSON.stringify(planCreate.mock.calls[0]?.[0])).not.toContain("opaque");
    expect(planCreate.mock.calls[0]?.[0].data).not.toHaveProperty("siteAccountCredentialId");
    expect((prisma as Record<string, unknown>).platformDiscoveryRun).toBeUndefined();
    expect((prisma as Record<string, unknown>).job).toBeUndefined();
  });
});
