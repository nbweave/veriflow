import { describe, expect, it, vi } from "vitest";
import { PlatformLoginEvidenceExpansionService } from "./platform-login-evidence-expansion.service";

const safeSite = (overrides: Record<string, unknown> = {}) => ({
  id: "safe", domain: "safe.test", url: "https://safe.test/", notes: null,
  adapterFactoryCandidate: { policyStatus: "allowed", networkHealth: "healthy" },
  humanGateProvenance: [], browserObservations: [], anonymousEnrichments: [], loginEntrypointEvidence: [], anonymousLoginFormObservationPlans: [], ...overrides
});

describe("PlatformLoginEvidenceExpansionService", () => {
  it("recovers only an observed same-host login entrypoint and performs no external work", async () => {
    const prisma = { site: { findMany: vi.fn(async () => [safeSite({ browserObservations: [{ sourceUrl: "https://safe.test/", observedEntrypoints: { login: "/login" }, blockedReason: null }] })]) } };
    const service = new PlatformLoginEvidenceExpansionService(prisma as never, { get: vi.fn() } as never);
    const result = await service.preview();
    expect(result.recovered).toContainEqual(expect.objectContaining({ domain: "safe.test", loginUrl: "https://safe.test/login", provenance: "browser_observation" }));
    expect(result.candidates).toHaveLength(0);
    expect(result.sideEffects).toMatchObject({ browser: 0, http: 0, ai: 0, credentials: 0, queueJobs: 0, writes: 0 });
  });

  it("does not accept an external or registration-only link as a login URL", async () => {
    const prisma = { site: { findMany: vi.fn(async () => [
      safeSite({ id: "external", domain: "external.test", url: "https://external.test/", browserObservations: [{ sourceUrl: "https://external.test/", observedEntrypoints: { login: "https://sso.other.test/login", registration: "/register" }, blockedReason: null }] }),
      safeSite({ id: "registration", domain: "registration.test", url: "https://registration.test/", anonymousEnrichments: [{ sourceUrl: "https://registration.test/", observedEntrypoints: { registration: "/register" }, blockedReason: null }] })
    ]) } };
    const service = new PlatformLoginEvidenceExpansionService(prisma as never, { get: vi.fn() } as never);
    const result = await service.preview();
    expect(result.recovered).toHaveLength(0);
    expect(result.candidates.map((item) => item.domain)).toEqual(["external.test", "registration.test"]);
  });

  it("keeps a historical security failure out of the HTTP acquisition plan", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [safeSite({ anonymousLoginFormObservationPlans: [{ runs: [{ status: "BLOCKED_SECURITY", failureCategory: "blocked_security" }] }] })]) },
      httpLoginAcquisitionPlan: { findUnique: vi.fn(), create: vi.fn() }
    };
    const service = new PlatformLoginEvidenceExpansionService(prisma as never, { get: vi.fn((key: string) => key === "VERIFLOW_BUILD_SHA" ? "release-test" : undefined) } as never);
    const result = await service.prepareHttpPlan();
    expect(result.status).toBe("HTTP_ACQUISITION_NOT_PREPARED");
    expect(prisma.httpLoginAcquisitionPlan.create).not.toHaveBeenCalled();
  });

  it("persists an immutable GET/HEAD-only scope without attempting HTTP", async () => {
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "plan-1", ...data }));
    const prisma = { site: { findMany: vi.fn(async () => [safeSite()]) }, httpLoginAcquisitionPlan: { findUnique: vi.fn(async () => null), create } };
    const service = new PlatformLoginEvidenceExpansionService(prisma as never, { get: vi.fn(() => "release-test") } as never);
    const result = await service.prepareHttpPlan();
    expect(result.status).toBe("HTTP_ACQUISITION_APPROVAL_REQUIRED");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ scope: expect.objectContaining({ methods: ["GET", "HEAD"], sameHostOnly: true, approvalRequired: true, runner: "not_implemented" }) }) }));
  });
});
