import { describe, expect, it, vi } from "vitest";
import { PlatformDiscoveryFactoryPilotService } from "./platform-discovery-factory-pilot.service";

const contract = { loginFlow: { loginUrl: "https://safe.test/login" } };

describe("PlatformDiscoveryFactoryPilotService", () => {
  it("ranks static candidates deterministically without a human-gate exclusion", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [
        { id: "safe", domain: "safe.test", automationAllowed: true, requiresCaptcha: false, disabledUntil: null, adapterFactoryCandidate: { policyStatus: "allowed", networkHealth: "healthy", readinessScore: 4 }, humanGateProvenance: [], browserObservations: [{ sourceUrl: "https://safe.test/login", observedEntrypoints: {}, forms: [{}], blockedReason: null, policyStatus: "allowed" }], anonymousEnrichments: [], anonymousLoginFormObservationPlans: [] },
        { id: "blocked", domain: "blocked.test", automationAllowed: true, requiresCaptcha: false, disabledUntil: null, adapterFactoryCandidate: null, humanGateProvenance: [{ state: "CAPTCHA", sourceType: "observation", reason: "verified" }], browserObservations: [], anonymousEnrichments: [], anonymousLoginFormObservationPlans: [] }
      ]) },
      adapterPlatformBinding: { findMany: vi.fn(async () => [{ domain: "safe.test", confidence: 1, adapterVersion: { id: "v1", contract } }, { domain: "blocked.test", confidence: 1, adapterVersion: { id: "v2", contract: { loginFlow: { loginUrl: "https://blocked.test/login" } } } }]) }
    };
    const service = new PlatformDiscoveryFactoryPilotService(prisma as never, { get: vi.fn() } as never);
    const result = await service.preview(10);
    expect(result.selected).toHaveLength(2);
    expect(result.selected[0]).toMatchObject({ domain: "safe.test", expectedRendererType: "likely_server_rendered", expectedCostUsd: 0.003 });
    expect(result.selected).toContainEqual(expect.objectContaining({ domain: "blocked.test" }));
    expect(result.sideEffects).toMatchObject({ browser: 0, http: 0, openai: 0, queueJobs: 0 });
  });

  it("creates no batch unless three candidates are safe", async () => {
    const service = new PlatformDiscoveryFactoryPilotService({} as never, { get: vi.fn() } as never);
    vi.spyOn(service, "preview").mockResolvedValue({ selected: [], discoveryType: "LOGIN_FORM" } as never);
    await expect(service.preparePilot()).resolves.toMatchObject({ status: "LOGIN_FORM_PILOT_BATCH_NOT_PREPARED", batch: null });
  });

  it("selects a same-host observed login entrypoint without an exact adapter", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [{
        id: "observed", domain: "observed.test", automationAllowed: true, requiresCaptcha: false, disabledUntil: null,
        adapterFactoryCandidate: { policyStatus: "allowed", networkHealth: "healthy", readinessScore: 0 }, humanGateProvenance: [],
        browserObservations: [{ sourceUrl: "https://observed.test/", observedEntrypoints: { login: "/login" }, forms: [{}], blockedReason: null, policyStatus: "allowed" }], anonymousEnrichments: [], anonymousLoginFormObservationPlans: []
      }]) },
      adapterPlatformBinding: { findMany: vi.fn(async () => []) }
    };
    const service = new PlatformDiscoveryFactoryPilotService(prisma as never, { get: vi.fn() } as never);
    const result = await service.preview();
    expect(result.selected).toHaveLength(1);
    expect(result.selected[0]).toMatchObject({ domain: "observed.test", loginUrl: "https://observed.test/login", loginUrlProvenance: "browser_observation", exactAdapterBonus: false });
  });

  it("excludes a historical login-form security block without fresh observed login evidence", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [{
        id: "history", domain: "history.test", automationAllowed: true, requiresCaptcha: false, disabledUntil: null,
        adapterFactoryCandidate: { policyStatus: "allowed", networkHealth: "healthy", readinessScore: 0 }, humanGateProvenance: [], browserObservations: [], anonymousEnrichments: [],
        anonymousLoginFormObservationPlans: [{ runs: [{ status: "BLOCKED_SECURITY", failureCategory: "blocked_security" }] }]
      }]) },
      adapterPlatformBinding: { findMany: vi.fn(async () => [{ domain: "history.test", confidence: 1, adapterVersion: { id: "v", contract: { loginFlow: { loginUrl: "https://history.test/login" } } } }]) }
    };
    const service = new PlatformDiscoveryFactoryPilotService(prisma as never, { get: vi.fn() } as never);
    const result = await service.preview();
    expect(result.selected).toHaveLength(0);
    expect(result.excluded).toContainEqual(expect.objectContaining({ domain: "history.test", reason: "previous_security_failure", provenance: "anonymous_login_form_run:BLOCKED_SECURITY" }));
  });
});
