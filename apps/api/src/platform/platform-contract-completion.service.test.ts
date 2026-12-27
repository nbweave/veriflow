import { describe, expect, it, vi } from "vitest";
import { PlatformContractCompletionService } from "./platform-contract-completion.service";

const contract = {
  id: "exact-1", domain: "portalfixturea.test", version: 1, adapterType: "exact", confidence: 1,
  policy: { automationAllowed: true, allowedHosts: ["portalfixturea.test"], humanGates: [] }, capabilities: ["login"], entrypoints: { login: "https://portalfixturea.test/login" }, auth: { kind: "password" },
  loginFlow: { loginUrl: "https://portalfixturea.test/login", emailTarget: { label: "Email" }, passwordTarget: { label: "Password" }, submitTarget: { role: "button", name: "Login" }, successAssertions: [{ kind: "element_visible", value: "dashboard", target: { text: "Dashboard" } }], failureSelectors: [{ cssFallback: ".error" }], captchaStopSelectors: [{ cssFallback: ".captcha" }], allowedHosts: ["portalfixturea.test"], timeoutMs: 1000 },
  flows: {}, successAssertions: { registration: [], login: [{ kind: "element_visible", value: "dashboard", target: { text: "Dashboard" } }], placement: [], publicPage: [] },
  fingerprint: { registrationKind: "unknown", placementKind: "user_profile", publicationKind: "unknown", detectedPaths: { login: "/login" }, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }
};

describe("PlatformContractCompletionService", () => {
  it("prepares one immutable non-approved read-only plan without a run, job, browser, or secret value", async () => {
    const rank = vi.fn(async () => ({ completableByDiscovery: [{ siteId: "site-1", domain: "portalfixturea.test", missingContractComponents: ["placement_surface_missing", "placement_assertion_missing", "public_verification_path_missing"] }] }));
    const tx = {
      platformContractCompletion: { upsert: vi.fn(async () => ({ id: "completion-1" })) },
      platformDiscoveryPlan: { findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }) => ({ id: "plan-1", ...data })) }
    };
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "portalfixturea.test", accountCredentials: [{ id: "credential-1", secretRef: "opaque-ref", emailAccount: { secretRef: "opaque-mail-ref" } }] })) },
      adapterPlatformBinding: { findFirst: vi.fn(async () => ({ id: "binding-1", adapterId: "adapter-1", adapterVersionId: "version-1", adapterVersion: { contract }, siteContract: null })) },
      $transaction: vi.fn(async (callback) => callback(tx))
    };
    const service = new PlatformContractCompletionService(prisma as never, { rank } as never);
    const result = await service.prepare("site-1");
    expect(result).toMatchObject({ reused: false, plan: { id: "plan-1", status: "DISCOVERY_PREPARED_NOT_APPROVED", mode: "authenticated_read_only", approvedUrls: ["https://portalfixturea.test/login"], maxWallTimeSeconds: 60, maxCostUsd: 0.01, maxRetries: 0, maxAccounts: 1 }, sideEffects: { browser: 0, http: 0, openai: 0, execution: 0 } });
    expect(tx.platformDiscoveryPlan.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ guardrails: expect.objectContaining({ readOnly: true, allowedMethods: ["GET", "HEAD"], noAi: true, noQueue: true }) }) }));
    expect(prisma).not.toHaveProperty("job");
  });

  it("does not prepare a plan for a candidate that has not passed the read-only completion gate", async () => {
    const service = new PlatformContractCompletionService({} as never, { rank: vi.fn(async () => ({ completableByDiscovery: [] })) } as never);
    await expect(service.prepare("blocked-site")).rejects.toThrow("site_is_not_completable_by_read_only_discovery");
  });
});
