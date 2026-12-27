import { describe, expect, it, vi } from "vitest";
import { classifyAgentConveyorOutcome, PlatformRunService } from "./platform-run.service";

const flags = { assertPipelineEnabled: vi.fn() };

describe("PlatformRunService", () => {
  it("keeps a pre-registration internal failure technical", () => {
    expect(classifyAgentConveyorOutcome(outcome({ reasonCode: "INTERNAL_ERROR" }))).toBe("INTERNAL_ERROR");
  });

  it("returns an existing idempotency key without creating a duplicate run", async () => {
    const existing = { id: "run-1", idempotencyKey: "same" };
    const prisma = { platformRun: { findUnique: vi.fn(async () => existing) } };
    const service = new PlatformRunService(prisma as never, flags as never);
    await expect(service.createRun({ idempotencyKey: "same" })).resolves.toBe(existing);
    expect(prisma.platformRun.findUnique).toHaveBeenCalledWith({ where: { idempotencyKey: "same" } });
  });

  it("creates the initial immutable event in the same transaction", async () => {
    const eventCreate = vi.fn(async () => undefined);
    const tx = { platformRun: { create: vi.fn(async ({ data }: any) => ({ id: "run-1", ...data })) }, platformRunEvent: { create: eventCreate } };
    const prisma = { platformRun: { findUnique: vi.fn(async () => null) }, $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) };
    const service = new PlatformRunService(prisma as never, flags as never);
    await service.createRun({ idempotencyKey: "run-1" });
    expect(eventCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ runId: "run-1", sequence: 0, eventType: "run_created" }) }));
  });

  it("owns the physical writer stamp and ignores caller-forged provenance fields", async () => {
    const runCreate = vi.fn(async ({ data }: any) => ({ id: "run-1", ...data }));
    const eventCreate = vi.fn(async () => undefined);
    const tx = { platformRun: { create: runCreate }, platformRunEvent: { create: eventCreate } };
    const prisma = { platformRun: { findUnique: vi.fn(async () => null) }, $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) };
    const service = new PlatformRunService(prisma as never, flags as never);

    await service.createRun({
      idempotencyKey: "run-owned",
      writerId: "attacker-writer",
      sourceLane: "VNEXT",
      intentId: "attacker-intent",
      cohortId: "attacker-cohort",
      policyVersion: "attacker-policy",
    } as never);

    expect(runCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      writerId: "platform-run-service",
      sourceLane: "PLATFORM_V1",
      intentId: "run-owned",
      cohortId: null,
      policyVersion: "platform-run/v1",
    }) });
    expect(eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      writerId: "platform-run-service",
      sourceLane: "PLATFORM_V1",
      intentId: "run-owned",
    }) });
    expect(JSON.stringify(runCreate.mock.calls)).not.toContain("attacker-");
  });

  it("creates conveyor runs only through the validated VNEXT source contract", async () => {
    const runCreate = vi.fn(async ({ data }: any) => ({ id: "run-1", ...data }));
    const eventCreate = vi.fn(async () => undefined);
    const tx = { platformRun: { create: runCreate }, platformRunEvent: { create: eventCreate } };
    const prisma = { platformRun: { findUnique: vi.fn(async () => null) }, $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) };
    const service = new PlatformRunService(prisma as never, flags as never);

    await service.createConveyorRun({ attemptId: "attempt-1", conveyorId: "conveyor-1", siteId: "site-1", entityId: "target-1", adapterVersionId: "adapter-version-1", budgetMaxUsd: 0.1, writerId: "attacker-writer", sourceLane: "LEGACY" } as never);

    expect(runCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      idempotencyKey: "placement-conveyor:attempt-1",
      writerId: "platform-run-service",
      sourceLane: "VNEXT",
      intentId: "attempt-1",
      cohortId: "conveyor-1",
      policyVersion: "placement-conveyor-policy-v1",
      adapterVersionId: "adapter-version-1",
    }) });
    expect(eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ writerId: "platform-run-service", sourceLane: "VNEXT" }) });
    expect(JSON.stringify(runCreate.mock.calls)).not.toContain("attacker-");
  });

  it("reserves conveyor idempotency keys and rejects invalid persisted source lanes", async () => {
    const findUnique = vi.fn(async () => null);
    const service = new PlatformRunService({ platformRun: { findUnique }, $transaction: vi.fn() } as never, flags as never);
    await expect(service.createRun({ idempotencyKey: "placement-conveyor:forged" })).rejects.toThrow("PLATFORM_RUN_SOURCE_CONTRACT_INVALID");
    expect(findUnique).not.toHaveBeenCalled();
    await expect(service.createConveyorRun({ attemptId: "contains whitespace", conveyorId: "conveyor-1", siteId: "site-1", entityId: "target-1", budgetMaxUsd: 0.1 })).rejects.toThrow("PLATFORM_RUN_SOURCE_CONTRACT_INVALID:attemptId");
    expect(findUnique).not.toHaveBeenCalled();

    const run = { id: "run-1", version: 2, status: "ADAPTER_CANDIDATE", idempotencyKey: "run-1", intentId: "run-1", cohortId: null, policyVersion: "platform-run/v1", sourceLane: "ATTACKER" };
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = { platformRun: { findUnique: vi.fn(async () => run), updateMany }, platformRunEvent: { create: vi.fn(async () => ({ id: "event-1" })) } };
    const invalidService = new PlatformRunService({ $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) } as never, flags as never);
    await expect(invalidService.appendEvent({ id: "run-1", expectedVersion: 2, stage: "agent_runtime", eventType: "AI_REPLAN" })).rejects.toThrow("PLATFORM_RUN_SOURCE_LANE_INVALID");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("rejects counter decreases before a database write", async () => {
    const service = new PlatformRunService({} as never, flags as never);
    await expect(service.recordCost({ id: "run-1", expectedVersion: 0, spentUsd: -1 })).rejects.toThrow(/only increase/);
  });

  it("records agent usage atomically with its trace event", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const eventCreate = vi.fn(async () => ({ id: "event-1" }));
    const tx = { platformRun: { findUnique: vi.fn(async () => ({ id: "run-1", version: 2, status: "ADAPTER_CANDIDATE", idempotencyKey: "run-1", intentId: "run-1", cohortId: null, policyVersion: "platform-run/v1", writerId: "attacker-writer", sourceLane: "PLATFORM_V1" })), updateMany }, platformRunEvent: { create: eventCreate } };
    const service = new PlatformRunService({ $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) } as never, flags as never);
    await service.appendEvent({ id: "run-1", expectedVersion: 2, stage: "agent_runtime", eventType: "AI_REPLAN", payload: {}, counters: { spentUsd: 0.002, llmCalls: 1, retryCount: 1 } });
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ version: { increment: 1 }, spentUsd: { increment: 0.002 }, llmCalls: { increment: 1 }, retryCount: { increment: 1 }, writerId: "platform-run-service", sourceLane: "PLATFORM_V1" }) }));
    expect(eventCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ writerId: "platform-run-service", sourceLane: "PLATFORM_V1" }) });
  });

  it("atomically terminalizes PlatformRun, BUSINESS_OUTCOME and its conveyor attempt", async () => {
    const run = { id: "run-1", version: 4, status: "DISCOVERED", adapterVersionId: null, idempotencyKey: "placement-conveyor:attempt-1", intentId: "attempt-1", cohortId: "conveyor-1", policyVersion: "placement-conveyor-policy-v1", sourceLane: "VNEXT" };
    const runUpdate = vi.fn(async () => ({ count: 1 }));
    const attemptUpdate = vi.fn(async () => ({ count: 1 }));
    const eventCreate = vi.fn(async () => ({ id: "event-5" }));
    const tx = {
      platformRun: { findUnique: vi.fn(async () => run), updateMany: runUpdate, findUniqueOrThrow: vi.fn(async () => ({ ...run, status: "HUMAN_REQUIRED", version: 5 })) },
      platformRunEvent: { findFirst: vi.fn(async () => null), create: eventCreate },
      placementEvidence: { findFirst: vi.fn(async () => null) },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      vNextCandidateCanaryAuthority: { findUnique: vi.fn(async () => null) },
      placementConveyorAttempt: { findUnique: vi.fn(async () => ({ id: "attempt-1", status: "RUNNING", leaseOwner: "worker-1", leaseGeneration: 1, leaseExpiresAt: new Date(Date.now() + 60_000), startedAt: new Date("2026-08-11T00:00:00.000Z"), blockerDetail: { routeReason: "NO_EXACT_ADAPTER", adapterEligibilityClass: "UNKNOWN", executorKind: "BOUNDED_ADAPTIVE_AGENT", intelligenceDisposition: "READY_FOR_EXECUTION", researchBlocker: null, registrationComplexity: "SIMPLE", credentialAllocated: false } })), updateMany: attemptUpdate }
    };
    const service = new PlatformRunService({ $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) } as never, flags as never);
    await service.recordBusinessOutcome({ id: "run-1", expectedVersion: 4, payload: outcome({ outcome: "NEEDS_OPERATOR", reasonCode: "REMOTE_SUBMIT_OUTCOME_UNKNOWN", registrationStatus: "SUBMITTED", credentialAllocated: true, authenticatedPlacementDiscoveryInvoked: true, placementSurfaceFound: false, placementDiscoveryBlocker: "PLACEMENT_SURFACE_NOT_FOUND", placementSemanticCandidates: ["PROFILE_URL"], aiCalls: 2, inputTokens: 20, outputTokens: 4, costUsd: .12, browser: { browserContexts: 1, navigations: 1, registrationSubmissions: 1, captchaSolves: 0, mailboxWaits: 0, loginAttempts: 0, placementWrites: 0, publicVerifications: 0 } }) });

    expect(runUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "HUMAN_REQUIRED", finishedAt: expect.any(Date) }) }));
    expect(eventCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: "BUSINESS_OUTCOME", toStatus: "HUMAN_REQUIRED" }) }));
    expect(attemptUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "TERMINAL", outcome: "HUMAN_REQUIRED", blockerCode: "REMOTE_SUBMIT_OUTCOME_UNKNOWN", aiCalls: 2, registrationSubmits: 1, blockerDetail: expect.objectContaining({ intelligenceDisposition: "READY_FOR_EXECUTION", registrationComplexity: "SIMPLE", credentialAllocated: true, authenticatedPlacementDiscoveryInvoked: true, placementSurfaceFound: false, placementDiscoveryBlocker: "PLACEMENT_SURFACE_NOT_FOUND", placementSemanticCandidates: ["PROFILE_URL"] }), finishedAt: expect.any(Date) }) }));
  });

  it("atomically creates canonical business evidence without writing legacy Job or Placement rows", async () => {
    const run = { id: "run-1", version: 7, status: "DISCOVERED", siteId: "site-1", entityId: "target-1", adapterVersionId: null, idempotencyKey: "placement-conveyor:attempt-1", intentId: "attempt-1", cohortId: "conveyor-1", policyVersion: "placement-conveyor-policy-v1", sourceLane: "VNEXT" };
    const attemptCreate = vi.fn(async () => ({ id: "placement-1" }));
    const evidenceCreate = vi.fn(async () => ({
      id: "evidence-1",
      adapterVersionId: null,
      publicLinkClass: "public_nofollow",
      publicUrl: "https://example.test/u/current",
      matchedAssertions: { classification: "public_nofollow" },
      checkedAt: new Date("2026-08-12T00:00:00.000Z"),
    }));
    const runUpdate = vi.fn(async () => ({ count: 1 }));
    const conveyorUpdate = vi.fn(async () => ({ count: 1 }));
    const legacyJobWrite = vi.fn();
    const legacyPlacementWrite = vi.fn();
    const tx = {
      platformRun: { findUnique: vi.fn(async () => run), updateMany: runUpdate, findUniqueOrThrow: vi.fn(async () => ({ ...run, status: "LIVE", version: 8 })) },
      platformRunEvent: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ id: "event-8" })) },
      platformAccount: { findFirst: vi.fn(async () => ({ id: "account-1" })) },
      placementAttempt: { findUnique: vi.fn(async () => null), create: attemptCreate },
      placementEvidence: { findFirst: vi.fn(async () => null), create: evidenceCreate },
      placementMutationIntent: { findFirst: vi.fn(async () => ({ id: "intent-1", status: "DISPATCHED", mutationGeneration: 1 })), update: vi.fn(async () => ({})) },
      vNextCandidateCanaryAuthority: { findUnique: vi.fn(async () => null) },
      job: {
        upsert: legacyJobWrite,
      },
      placement: { upsert: legacyPlacementWrite },
      placementConveyorAttempt: { findUnique: vi.fn(async () => ({ id: "conveyor-attempt-1", status: "RUNNING", leaseOwner: "worker-1", leaseGeneration: 1, leaseExpiresAt: new Date(Date.now() + 60_000), startedAt: new Date(), blockerDetail: {}, conveyor: { projectRunId: "project-run-1" } })), updateMany: conveyorUpdate }
    };
    const service = new PlatformRunService({ $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) } as never, flags as never);

    await service.recordBusinessOutcome({ id: "run-1", expectedVersion: 7, payload: outcome({ outcome: "VERIFIED_PUBLIC", reasonCode: "VERIFIED_PUBLIC", executionScope: "FULL_FLOW", registrationStatus: "ACCOUNT_CONFIRMED", cleanLoginStatus: "CLEAN_LOGIN_VERIFIED", placementStatus: "VERIFIED_PUBLIC", browser: { browserContexts: 3, navigations: 3, registrationSubmissions: 0, captchaSolves: 0, mailboxWaits: 0, loginAttempts: 1, placementWrites: 1, publicVerifications: 1 }, businessEvidence: { source: "agent_anonymous_public_verifier", status: "VERIFIED", publicUrl: "https://example.test/u/current", finalUrl: "https://example.test/u/current", httpStatus: 200, classification: "public_nofollow", canonicalUrl: "https://example.test/u/current", robotsDirectives: ["index,follow"], matchedAssertions: ["fresh_anonymous_context", "expected_public_identity", "exact_target_href", "get_head_only"], checkedAt: "2026-08-12T00:00:00.000Z" } }) });

    expect(attemptCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ idempotencyKey: "agent-business:run-1:target-1:1", status: "verified_public" }) }));
    expect(evidenceCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ placementAttemptId: "placement-1", verificationSource: "agent_anonymous_public_verifier", verificationStatus: "verified", publicLinkClass: "public_nofollow" }) }));
    expect(JSON.stringify(attemptCreate.mock.calls)).not.toContain("adapterVersionId");
    expect(JSON.stringify(evidenceCreate.mock.calls)).not.toContain("adapterVersionId");
    expect(evidenceCreate.mock.invocationCallOrder[0]).toBeLessThan(runUpdate.mock.invocationCallOrder[0]!);
    expect(runUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "LIVE", finishedAt: expect.any(Date) }) }));
    expect(conveyorUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ outcome: "VERIFIED_PUBLIC", placementEvidenceId: "evidence-1", adapterVersionId: null, verifiedPublic: true }) }));
    expect(legacyJobWrite).not.toHaveBeenCalled();
    expect(legacyPlacementWrite).not.toHaveBeenCalled();
  });
});

function outcome(overrides: Record<string, unknown> = {}) {
  return { outcome: "TERMINAL_FAILURE", boundary: "NONE", reasonCode: "RUNTIME_FAILURE", executionScope: "FULL_FLOW", executionFence: { leaseOwner: "worker-1", leaseGeneration: 1 }, model: null, aiCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, providerRetries: 0, browser: { browserContexts: 0, navigations: 0, registrationSubmissions: 0, captchaSolves: 0, mailboxWaits: 0, loginAttempts: 0, placementWrites: 0, publicVerifications: 0 }, registrationStatus: "NOT_STARTED", emailVerificationStatus: "NOT_REQUIRED", cleanLoginStatus: "NOT_STARTED", placementStatus: "NOT_STARTED", replans: 0, ...overrides } as never;
}
