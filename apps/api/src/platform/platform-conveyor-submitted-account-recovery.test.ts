import { readFileSync } from "node:fs";
import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import { ACCOUNT_RECOVERY_REAUTHORIZATION, accountRecoveryPriorUseRefusal, assertAccountRecoveryAvailableTx, assertVnextExecutionOwnerAvailable, normalizeConveyorDomains, PlatformConveyorRepository, PlatformConveyorService, type ExistingAccountPlacementInput } from "./platform-conveyor.service";
import { freezeAdapterFactoryBatch } from "./platform-adapter-factory-batch";
import { MAX_TOTAL_ATTEMPTS_PER_DOMAIN } from "./platform-placement-fulfillment-durable";
import { PlatformConveyorController } from "./platform-conveyor.controller";
import { forecastProjectRouteCost } from "./platform-provider-cost";

// ---- fixtures copied verbatim from platform-conveyor.test.ts (helpers only) ----
type FakeAttempt = ReturnType<typeof fakeAttempt>;
type FixtureOptions = {
  routes?: Record<string, Record<string, unknown>>;
  browserError?: Error;
  events?: string[];
  siteOverrides?: Record<string, Record<string, unknown>>;
  browserExecutionEnabled?: boolean;
  workerRuntimeReady?: boolean;
  scopedAuthorityId?: string;
  exactAuthorityExecutionEnabled?: boolean;
};

function fixtureService(options: FixtureOptions = {}) {
  const repository = new FakeRepository(options.events, options.siteOverrides);
  const queue = {
    jobs: [] as Array<{ conveyorId: string; attemptId: string }>,
    queued: new Set<string>(),
    addPlacementConveyorJob: vi.fn(async (conveyorId: string, attemptId: string) => {
      if (!queue.queued.has(attemptId)) {
        queue.queued.add(attemptId);
        queue.jobs.push({ conveyorId, attemptId });
      }
      return { id: attemptId };
    })
  };
  const runs = {
    createRun: vi.fn(async (input: { idempotencyKey: string }) => {
      const attemptId = input.idempotencyKey.replace("placement-conveyor:", "");
      options.events?.push(`run:${attemptId}`);
      return { id: `run-${attemptId}`, version: 0 };
    }),
    createConveyorRun: vi.fn(async (input: { attemptId: string }) => {
      options.events?.push(`run:${input.attemptId}`);
      return { id: `run-${input.attemptId}`, intentId: input.attemptId, version: 0 };
    }),
    getRun: vi.fn(async () => null),
    recordBusinessOutcome: vi.fn()
  };
  const flags = {
    assertPipelineEnabled: vi.fn(),
    enabled: vi.fn((flag: string) => flag === "BROWSER_EXECUTION_ENABLED"
      ? options.browserExecutionEnabled !== false
      : flag === "VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED"
        ? options.exactAuthorityExecutionEnabled !== false
        : true),
  };
  const resolver = {
    resolveConveyorRoute: vi.fn(async ({ domain }: { domain: string }) => {
      options.events?.push(`route:${domain}`);
      return options.routes?.[domain] ?? knownRoute();
    }),
    registrationResourceAvailable: vi.fn()
  };
  const fulfillments = {
    ensure: vi.fn(async (intentRef: string) => {
      options.events?.push(`fulfillment:${intentRef}`);
      if (options.browserError) throw options.browserError;
      return `fulfillment-${intentRef}`;
    })
  };
  const workerRuntime = {
    inspect: vi.fn(async () => options.workerRuntimeReady === false
      ? { ready: false, blockers: ["WORKER_FULFILLMENT_CONSUMER_STOPPED"] }
      : { ready: true, blockers: [] }),
    inspectExactAuthority: vi.fn(async () => options.workerRuntimeReady === false
      ? { ready: false, blockers: ["WORKER_FULFILLMENT_CONSUMER_STOPPED"] }
      : { ready: true, blockers: [] }),
  };
  const legacy = {
    workflow: { advanceWorkflow: vi.fn() },
    knownExecutor: { execute: vi.fn() },
    intelligence: { assess: vi.fn() }
  };
  const implementation = new PlatformConveyorService(
    repository as never, runs as never, queue as never, flags as never, resolver as never, fulfillments as never,
    workerRuntime as never,
    { get: (key: string) => key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_ID"
      ? options.scopedAuthorityId
      : key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_EXPIRES_AT_EPOCH_SECONDS" && options.scopedAuthorityId
        ? String(Math.floor(Date.now() / 1_000) + 1_800)
        : undefined } as never,
  );
  const service = Object.assign(implementation, {
    // Unit tests exercise the canonical core directly; production exposes
    // only submitOperatorCanary (READONLY) and submitProject (owned LIVE).
    submit: (...args: any[]) => (implementation as any).submitCanonical(...args),
  });
  return { repository, queue, runs, flags, resolver, fulfillments, workerRuntime, legacy, service };
}

class FakeRepository {
  readonly id = "conveyor-1";
  status = "RUNNING";
  projectRunStatus: string | null = null;
  attempts: FakeAttempt[] = [];
  submittedExistingAccounts: unknown;
  submittedGlobalAiBudgetUsd: number | undefined;
  submittedExecutionScope: string | undefined;
  preflightExistingAccountInputs: unknown[] = [];
  private idempotencyKey: string | null = null;
  private intentHash: string | null = null;

  constructor(
    private readonly events: string[] | undefined,
    private readonly siteOverrides: Record<string, Record<string, unknown>> = {}
  ) {}

  submittedAllowedEffects: unknown;
  submittedShadowManifest: unknown;
  submittedAdapterFactoryManifest: unknown;
  submittedMaxRegistrationSubmissions: unknown;
  submittedMaxCaptchaSolves: unknown;
  submittedMaxTotalAttemptsPerDomain: unknown;
  submittedRouteFence: unknown;
  submittedApprovedPlacement: unknown;

  async createOrGet(input: { domains: string[]; idempotencyKey: string; intentHash: string; executionScope: string; existingAccountsByDomain: unknown; globalAiBudgetUsd?: number; allowedEffects: unknown; shadowManifest: unknown; adapterFactoryManifest: unknown; maxRegistrationSubmissions: number; maxTotalAttemptsPerDomain?: number | null; maxCaptchaSolves: number; routeFence: unknown; approvedPlacement?: unknown }) {
    this.submittedExecutionScope = input.executionScope;
    this.submittedExistingAccounts = input.existingAccountsByDomain;
    this.submittedGlobalAiBudgetUsd = input.globalAiBudgetUsd;
    this.submittedAllowedEffects = input.allowedEffects;
    this.submittedShadowManifest = input.shadowManifest;
    this.submittedAdapterFactoryManifest = input.adapterFactoryManifest;
    this.submittedMaxRegistrationSubmissions = input.maxRegistrationSubmissions;
    this.submittedMaxCaptchaSolves = input.maxCaptchaSolves;
    this.submittedMaxTotalAttemptsPerDomain = input.maxTotalAttemptsPerDomain;
    this.submittedRouteFence = input.routeFence;
    this.submittedApprovedPlacement = input.approvedPlacement;
    if (!this.attempts.length) {
      this.idempotencyKey = input.idempotencyKey;
      this.intentHash = input.intentHash;
      this.attempts = input.domains.map((domain, inputIndex) => fakeAttempt({ id: `attempt-${inputIndex + 1}`, domain, inputIndex }));
    } else if (input.idempotencyKey !== this.idempotencyKey || input.intentHash !== this.intentHash) {
      throw new Error("intent conflict");
    }
    return this.id;
  }

  inspect() {
    return Promise.resolve({
      id: this.id,
      projectRunId: null,
      status: this.status,
      policy: { allowedEffects: this.submittedAllowedEffects === "READONLY" ? "READONLY" : "LIVE" },
      domains: this.latest(),
    });
  }
  latest() { return [...this.attempts].sort((left, right) => left.inputIndex - right.inputIndex); }

  async nextRunnable() {
    if (this.status !== "RUNNING") return null;
    const running = this.attempts.find((attempt) => attempt.status === "RUNNING");
    if (running) return running.leaseExpiresAt && running.leaseExpiresAt <= new Date() ? { id: running.id } : null;
    const pending = this.attempts.find((attempt) => attempt.status === "PENDING");
    if (pending) return { id: pending.id };
    this.status = "COMPLETED";
    return null;
  }

  async recoverableConveyorIds() {
    if (this.status !== "RUNNING") return [];
    return this.attempts.some((attempt) => attempt.status === "PENDING" || (attempt.status === "RUNNING" && attempt.leaseExpiresAt && attempt.leaseExpiresAt <= new Date()))
      || this.attempts.length > 0 && this.attempts.every((attempt) => attempt.status === "TERMINAL")
      ? [this.id]
      : [];
  }

  async runnableProjectConveyorIds() { return []; }

  async claim(_conveyorId: string, attemptId: string, leaseOwner: string, leaseExpiresAt: Date) {
    const attempt = this.attempts.find((item) => item.id === attemptId);
    if (!attempt || this.status !== "RUNNING") return null;
    if (attempt.status === "TERMINAL") return { state: "terminal" as const, outcome: attempt.outcome };
    if (attempt.status === "RUNNING" && attempt.leaseExpiresAt && attempt.leaseExpiresAt > new Date()) return null;
    const priorStage = attempt.stage;
    const priorDetail = attempt.blockerDetail;
    attempt.status = "RUNNING";
    attempt.stage = "EXECUTING";
    attempt.startedAt ??= new Date();
    attempt.leaseOwner = leaseOwner;
    attempt.leaseGeneration += 1;
    attempt.leaseExpiresAt = leaseExpiresAt;
    const existingAccount = (this.submittedExistingAccounts as Record<string, unknown> | undefined)?.[attempt.domain] ?? null;
    return {
      state: "claimed" as const,
      ...attempt,
      stage: priorStage,
      blockerDetail: priorDetail,
      site: {
        id: `site-${attempt.inputIndex}`,
        domain: attempt.domain,
        url: `https://${attempt.domain}`,
        status: "active",
        automationAllowed: true,
        requiresCaptcha: false,
        requiresProxy: false,
        disabledUntil: null,
        permissionSource: "owned: conveyor fixture",
        humanGateProvenance: [],
        ...this.siteOverrides[attempt.domain]
      },
      permissionEvidence: { id: `evidence-${attempt.inputIndex}`, siteId: `site-${attempt.inputIndex}`, scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null },
      targetLinkId: "target-1",
      budgetMaxUsd: 1.15,
      executionScope: this.submittedExecutionScope ?? "FULL_FLOW",
      allowedEffects: this.submittedAllowedEffects === "READONLY" ? "READONLY" : "LIVE",
      existingAccount,
      routeFence: this.submittedRouteFence,
    };
  }

  async preflightExistingAccount(input: { domain: string }) {
    this.preflightExistingAccountInputs.push(input);
    this.events?.push(`preflight:${input.domain}`);
    return { credentialId: "credential-alpha", siteId: "site-0", accountLineage: "SAME_ACCOUNT_PROVEN", historicalPublicIdentityUsable: true };
  }

  async bindRun(attemptId: string, runId: string) {
    const attempt = this.attempts.find((item) => item.id === attemptId)!;
    attempt.platformRunId = runId;
    this.events?.push(`bind:${attemptId}`);
  }

  async recordRoute(attemptId: string, route: { route: string; adapterVersionId?: string; reasonCode?: string }) {
    const attempt = this.attempts.find((item) => item.id === attemptId)!;
    attempt.route = route.route;
    attempt.stage = "ROUTED";
    attempt.adapterVersionId = route.adapterVersionId ?? null;
    attempt.blockerDetail = { routeReason: route.reasonCode };
  }

  async claimCandidateCanaryAuthority() {}

  attemptState(id: string) {
    const attempt = this.attempts.find((item) => item.id === id);
    return Promise.resolve(attempt ? {
      status: attempt.status,
      outcome: attempt.outcome,
      blockerCode: attempt.blockerCode,
      conveyor: { projectRun: this.projectRunStatus ? { status: this.projectRunStatus } : null },
    } : null);
  }

  async deferForRuntimePause(id: string, blockerCode: string) {
    const attempt = this.attempts.find((item) => item.id === id)!;
    attempt.status = "PENDING";
    attempt.stage = "QUEUED";
    attempt.blockerCode = blockerCode;
    attempt.leaseOwner = null;
    attempt.leaseExpiresAt = null;
  }

  async terminalizeWithoutRun(id: string, outcome: string, blockerCode: string) {
    const attempt = this.attempts.find((item) => item.id === id)!;
    attempt.status = "TERMINAL";
    attempt.stage = "TERMINAL";
    attempt.outcome = outcome;
    attempt.blockerCode = blockerCode;
    attempt.leaseOwner = null;
    attempt.leaseExpiresAt = null;
  }

  async stop() { this.status = "STOPPED"; }
  async resume() { if (this.attempts.some((attempt) => attempt.status !== "TERMINAL")) this.status = "RUNNING"; }
  async retryFailed() { throw new Error("not used by M1 focused tests"); }
}

function fakeAttempt(overrides: Partial<{
  id: string;
  domain: string;
  inputIndex: number;
}> = {}) {
  return {
    id: "attempt-1",
    domain: "alpha.test",
    inputIndex: 0,
    attemptNumber: 1,
    route: "UNKNOWN",
    stage: "QUEUED",
    status: "PENDING",
    outcome: null as string | null,
    blockerCode: null as string | null,
    blockerDetail: {} as Record<string, unknown>,
    platformRunId: null as string | null,
    candidateId: null as string | null,
    adapterVersionId: null as string | null,
    startedAt: null as Date | null,
    finishedAt: null as Date | null,
    leaseOwner: null as string | null,
    leaseGeneration: 0,
    leaseExpiresAt: null as Date | null,
    ...overrides
  };
}

function existingAccount(domain: string): ExistingAccountPlacementInput {
  return {
    domain,
    credentialId: `credential-${domain.split(".")[0]}`,
    loginEntrypoint: `https://${domain}/login`,
    loginIdentifierRef: "EMAIL",
    placementHint: {
      preferredEditUrl: `https://${domain}/settings/profile`,
      websiteFieldHint: "Website",
      saveControlHint: "Save",
      expectedPublicProfilePattern: "/user/{owner}",
      historicalEvidenceRef: "evidence-1",
      accountLineage: "SAME_ACCOUNT_PROVEN",
      allowCurrentDiscovery: true
    }
  };
}

function unknownRoute() {
  return { route: "UNKNOWN", reasonCode: "NO_EXACT_ADAPTER", adapterEligibilityClass: "UNKNOWN", executorKind: "BOUNDED_ADAPTIVE_AGENT" };
}

function knownRoute(accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION" = "FRESH_REGISTRATION") {
  return { route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE", adapterVersionId: "adapter-version-known", accountRouteKind, executorKind: "BOUNDED_ADAPTIVE_AGENT", approvalId: "approval-known", runId: "run-known" };
}

function projectCostForecast(
  executorKind: "SEMANTIC_BROWSER" | "TYPED_API" = "SEMANTIC_BROWSER",
  accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION" = "FRESH_REGISTRATION",
) {
  return forecastProjectRouteCost({ executorKind, accountRouteKind, mailboxRequired: false, requiresProxy: false, maxCaptchaSolves: 0 }, {
    get: (key: string) => key === (executorKind === "TYPED_API" ? "VNEXT_TYPED_API_EXECUTION_PREPAID" : "VNEXT_BROWSER_EXECUTION_PREPAID") ? "true" : undefined,
  });
}

function takeJob(fixture: ReturnType<typeof fixtureService>) {
  const job = fixture.queue.jobs.shift();
  if (!job) throw new Error("missing test job");
  fixture.queue.queued.delete(job.attemptId);
  return job;
}

function jobArgs(job: { conveyorId: string; attemptId: string }) {
  return [job.conveyorId, job.attemptId] as const;
}

function expectLegacyExecutorsUnused(fixture: ReturnType<typeof fixtureService>) {
  expect(fixture.legacy.workflow.advanceWorkflow).not.toHaveBeenCalled();
  expect(fixture.legacy.knownExecutor.execute).not.toHaveBeenCalled();
  expect(fixture.legacy.intelligence.assess).not.toHaveBeenCalled();
}

function controlRepositoryHarness(options: { status: string; runningAttempts: number; retryableDomains?: string[]; pendingNeverStarted?: number; auditError?: Error; projectRunId?: string; ownerlessLive?: boolean; maxTotalAttemptsPerDomain?: number; priorAttemptsOnFirstDomain?: number }) {
  const attempts = (options.retryableDomains ?? []).map((domain, inputIndex) => ({
    id: `failed-${inputIndex + 1}`, conveyorId: "conveyor-1", siteId: `site-${inputIndex + 1}`, candidateId: null, permissionEvidenceId: null,
    domain, inputIndex, attemptNumber: 1, route: "UNKNOWN", stage: "TERMINAL", status: "TERMINAL", outcome: "INTERNAL_ERROR",
    operatorInterventions: 0,
  })).concat(Array.from({ length: Math.max(0, (options.priorAttemptsOnFirstDomain ?? 1) - 1) }, (_, index) => ({
    // Extra TERMINAL rows on inputIndex 0, attemptNumber 2..n, so a test can put one domain at its bound.
    id: `failed-prior-${index + 2}`, conveyorId: "conveyor-1", siteId: "site-1", candidateId: null, permissionEvidenceId: null,
    domain: (options.retryableDomains ?? ["alpha.test"])[0]!, inputIndex: 0, attemptNumber: index + 2, route: "UNKNOWN",
    stage: "TERMINAL", status: "TERMINAL", outcome: "INTERNAL_ERROR", operatorInterventions: 0,
  }))).concat(Array.from({ length: options.pendingNeverStarted ?? 0 }, (_, inputIndex) => ({
    id: `pending-${inputIndex + 1}`, conveyorId: "conveyor-1", siteId: `pending-site-${inputIndex + 1}`, candidateId: null, permissionEvidenceId: null,
    domain: `pending-${inputIndex + 1}.example`, inputIndex, attemptNumber: 1, route: "UNKNOWN", stage: "QUEUED", status: "PENDING", outcome: null,
    operatorInterventions: 0, startedAt: null, platformRunId: null, leaseOwner: null, leaseExpiresAt: null,
    registrationSubmits: 0, accountProven: false, placementWrites: 0, verifiedPublic: false, blockerCode: null, finishedAt: null, durationMs: 0,
  })) as any);
  const conveyor = {
    id: "conveyor-1",
    projectRunId: options.projectRunId ?? null,
    status: options.status,
    stopRequestedAt: null as Date | null,
    finishedAt: null as Date | null,
    policy: {
      allowedEffects: options.ownerlessLive ? "LIVE" : "READONLY",
      ...(options.maxTotalAttemptsPerDomain === undefined ? {} : { maxTotalAttemptsPerDomain: options.maxTotalAttemptsPerDomain }),
    },
    attempts,
  };
  const audits: any[] = [];
  const createdAttempts: any[] = [];
  const markWritten = vi.fn();
  const tx: any = {
    placementConveyor: {
      findUnique: vi.fn(async () => conveyor),
      update: vi.fn(async ({ data }: any) => Object.assign(conveyor, data)),
    },
    placementConveyorAttempt: {
      count: vi.fn(async () => options.runningAttempts),
      findMany: vi.fn(async () => conveyor.status === "STOPPED" && conveyor.projectRunId === null
        ? attempts.filter((attempt: any) => attempt.status === "PENDING" && !attempt.startedAt).map((attempt: any) => ({ id: attempt.id }))
        : []),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const ids = new Set(where.id?.in ?? []);
        const matching = attempts.filter((attempt: any) => ids.has(attempt.id) && attempt.status === "PENDING" && conveyor.status === "STOPPED" && conveyor.projectRunId === null);
        matching.forEach((attempt: any) => Object.assign(attempt, data));
        return { count: matching.length };
      }),
      createMany: vi.fn(async ({ data }: any) => { createdAttempts.push(...data); return { count: data.length }; }),
    },
    placementMutationIntent: { findMany: vi.fn(async () => []) },
    auditEvent: { create: vi.fn(async ({ data }: any) => {
      if (options.auditError) throw options.auditError;
      const event = { id: `audit-${audits.length + 1}`, ...data };
      audits.push(event);
      return event;
    }) },
  };
  const prisma: any = {
    placementConveyor: tx.placementConveyor,
    $transaction: vi.fn(async (work: (client: any) => unknown) => work(tx)),
  };
  return { repository: new PlatformConveyorRepository(prisma, { markWritten } as never), prisma, tx, conveyor, audits, createdAttempts, markWritten };
}

function existingCredentialPrisma(override: Record<string, unknown> = {}) {
  const credential = {
    id: "credential-1",
    siteId: "site-1",
    status: "confirmed",
    confirmedAt: new Date(),
    secretRef: "opaque",
    site: { domain: "alpha.test", status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null },
    emailAccount: { id: "mail-1", status: "used", secretRef: "mail-secret", resourceLeases: [], registrationMailboxLeases: [] },
    ...override
  };
  return {
    siteAccountCredential: { findUnique: vi.fn(async () => credential) },
    platformAccount: { findFirst: vi.fn(async () => null) },
    placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
    targetLink: { findUnique: vi.fn(async () => ({ id: "target-1" })) }
  };
}


describe("submitted-account recovery conveyor envelope", () => {
  const ownership = { projectRunId: "project-run-1", slot: 0 };
  const candidateFence = {
    requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_READY", candidateId: "candidate-1",
    candidateRef: "adapter-candidate-draft:one", candidateHash: `sha256:${"b".repeat(64)}`, executorKind: "BOUNDED_ADAPTIVE_AGENT",
  } as const;
  const recoveryAccount = (credentialId = "credential-submitted"): ExistingAccountPlacementInput => ({
    domain: "alpha.test", credentialId, loginIdentifierRef: "EMAIL",
    placementHint: { historicalEvidenceRef: `candidate-canary:${"a".repeat(64)}`, accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true },
  });
  const recoveryInput = (overrides: Record<string, unknown> = {}) => ({
    domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", allowedEffects: "LIVE",
    maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, maxTotalAttemptsPerDomain: 1,
    routeFence: candidateFence, existingAccounts: [recoveryAccount()],
    accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" },
    ...overrides,
  });

  it("persists the visible ACCOUNT_ONLY marker bound to exactly one existing credential with no registration or CAPTCHA authority", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");

    await fixture.service.submit(recoveryInput(), "recovery-key", "operator-1", ownership, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL"));

    expect(createOrGet).toHaveBeenCalledWith(expect.objectContaining({
      accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" },
      maxRegistrationSubmissions: 0,
      maxCaptchaSolves: 0,
      existingAccountsByDomain: { "alpha.test": expect.objectContaining({ credentialId: "credential-submitted" }) },
    }));
  });

  it("keeps the intent hash of an ordinary submission unchanged when no recovery is requested", async () => {
    const withMarker = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const without = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const markerSpy = vi.spyOn(withMarker.repository, "createOrGet");
    const plainSpy = vi.spyOn(without.repository, "createOrGet");
    await withMarker.service.submit(recoveryInput(), "recovery-hash-key", "operator-1", ownership, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL"));
    await without.service.submit(recoveryInput({ accountRecovery: undefined }), "recovery-hash-key", "operator-1", ownership, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL"));

    expect(plainSpy.mock.calls[0]![0]).not.toHaveProperty("accountRecovery");
    expect(markerSpy.mock.calls[0]![0].intentHash).not.toBe(plainSpy.mock.calls[0]![0].intentHash);
  });

  it.each([
    ["a different credential", { existingAccounts: [recoveryAccount("credential-other")] }],
    ["no existing credential", { existingAccounts: undefined }],
    ["a malformed marker", { accountRecovery: { credentialId: "credential-submitted", mode: "FULL_FLOW" } }],
    ["an extra marker field", { accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY", placement: true } }],
  ])("refuses a recovery envelope with %s", async (_label, overrides) => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(fixture.service.submit(recoveryInput(overrides), "recovery-key", "operator-1", ownership, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL")))
      .rejects.toThrow("ACCOUNT_RECOVERY_ENVELOPE_INVALID");
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it("refuses a recovery envelope that carries CAPTCHA authority", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(fixture.service.submit(recoveryInput({ maxCaptchaSolves: 1 }), "recovery-key", "operator-1", ownership, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL")))
      .rejects.toThrow("ACCOUNT_RECOVERY_REQUIRES_ZERO_REGISTRATION_AND_CAPTCHA");
  });

  it("refuses a recovery envelope without project ownership", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(fixture.service.submit(recoveryInput({ routeFence: undefined, existingAccounts: [{ ...recoveryAccount(), loginEntrypoint: "https://alpha.test/login" }] }), "recovery-key"))
      .rejects.toThrow("ACCOUNT_RECOVERY_ENVELOPE_INVALID");
  });

  it("opens submitted-login preflight only for the recovery's own credential", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await fixture.service.submit(recoveryInput(), "recovery-key", "operator-1", ownership, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL"));
    const claim = fixture.repository.claim.bind(fixture.repository);
    const marker = { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" };
    fixture.repository.claim = (async (...args: Parameters<typeof claim>) => {
      const claimed = await claim(...args);
      return claimed && claimed.state === "claimed" ? { ...claimed, accountRecovery: marker } : claimed;
    }) as typeof claim;

    await fixture.service.processNext("conveyor-1", "attempt-1");

    expect(fixture.repository.preflightExistingAccountInputs).toEqual([
      expect.objectContaining({ allowSubmittedLoginRecovery: true, account: expect.objectContaining({ credentialId: "credential-submitted" }) }),
    ]);
  });

  it("keeps submitted-login preflight closed for an ordinary existing-account run", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY", existingAccounts: [existingAccount("alpha.test")] }, "ordinary-existing");
    await fixture.service.processNext(...jobArgs(takeJob(fixture)));

    expect(fixture.repository.preflightExistingAccountInputs).toEqual([expect.objectContaining({ allowSubmittedLoginRecovery: false })]);
  });

  it("terminalizes a claimed attempt whose persisted recovery marker disagrees with its credential binding", async () => {
    const now = Date.now();
    const attempt = {
      id: "attempt-recovery", conveyorId: "conveyor-recovery", domain: "alpha.test", status: "PENDING", outcome: null,
      leaseOwner: null, leaseGeneration: 0, leaseExpiresAt: null, startedAt: null,
      conveyor: {
        status: "RUNNING", projectRun: null, projectRunId: "project-run-1", targetLinkId: "target-1",
        policy: {
          maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0, routeFence: candidateFence,
          existingAccountsByDomain: { "alpha.test": recoveryAccount("credential-other") },
          accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" },
        },
      },
    };
    const attemptUpdate = vi.fn(async ({ data }: any) => Object.assign(attempt, data));
    const attemptUpdateMany = vi.fn(async () => ({ count: 1 }));
    const findUnique = vi.fn()
      .mockResolvedValueOnce({ conveyorId: attempt.conveyorId, conveyor: { projectRun: null } })
      .mockResolvedValueOnce(attempt);
    const tx = {
      placementConveyorAttempt: { findUnique, findFirst: vi.fn(async () => ({ id: attempt.id })), update: attemptUpdate, updateMany: attemptUpdateMany },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      $executeRaw: vi.fn(async () => 1),
    };
    const repository = new PlatformConveyorRepository({
      placementConveyorAttempt: tx.placementConveyorAttempt,
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as never);

    await expect(repository.claim(attempt.conveyorId, attempt.id, "worker-1", new Date(now + 60_000)))
      .resolves.toEqual({ state: "terminal", outcome: "POLICY_BLOCKED" });
    expect(attempt).toMatchObject({ status: "TERMINAL", blockerCode: "ACCOUNT_RECOVERY_POLICY_INVALID" });
    expect(attemptUpdateMany).not.toHaveBeenCalled();
  });

  describe("one recovery at a time: concurrency and consumption, not single use", () => {
    const marker = { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" as const };
    const attempt = (status: string, intents: Array<{ operation: string; status: string; dispatchedAt: Date | null }> = []) => ({ status, placementMutationIntents: intents });
    const recoveryTx = (overrides: { credential?: unknown; prior?: unknown[]; siteOpen?: unknown; open?: unknown } = {}) => ({
      $executeRaw: vi.fn(async () => 1),
      siteAccountCredential: { findUnique: vi.fn(async () => "credential" in overrides ? overrides.credential : { siteId: "site-1", status: "submitted", confirmedAt: null }) },
      placementConveyor: { findMany: vi.fn(async () => overrides.prior ?? []), findFirst: vi.fn(async () => overrides.siteOpen ?? null) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => overrides.open ?? null) },
    });

    it("takes the credential and site advisory locks before re-checking state", async () => {
      const tx = recoveryTx();
      await expect(assertAccountRecoveryAvailableTx(tx as never, marker, "site-1")).resolves.toBeUndefined();
      const keys = tx.$executeRaw.mock.calls.map((call: any[]) => call[0].values[0]);
      expect(keys).toEqual(["account-recovery:credential:credential-submitted", "account-recovery:site:site-1"]);
      expect(tx.placementConveyor.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { policy: { path: ["accountRecovery", "credentialId"], equals: "credential-submitted" } } }));
      expect(tx.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { policy: { path: ["accountRecovery", "mode"], equals: "ACCOUNT_ONLY" }, attempts: { some: { siteId: "site-1", status: { in: ["PENDING", "RUNNING"] } } } } }));
      expect(tx.placementConveyorAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteId: "site-1", status: { in: ["PENDING", "RUNNING"] } } }));
    });

    it.each([
      ["a non-terminal recovery of the same credential", { prior: [{ id: "conveyor-prior", attempts: [attempt("RUNNING")] }] }, "ACCOUNT_RECOVERY_IN_PROGRESS"],
      ["a pending recovery of the same credential", { prior: [{ id: "conveyor-prior", attempts: [attempt("PENDING")] }] }, "ACCOUNT_RECOVERY_IN_PROGRESS"],
      ["a non-terminal recovery of another credential on the same site", { siteOpen: { id: "conveyor-other" } }, "ACCOUNT_RECOVERY_IN_PROGRESS"],
      ["a finished recovery that dispatched its login", { prior: [{ id: "conveyor-prior", attempts: [attempt("TERMINAL", [{ operation: "LOGIN_SUBMIT", status: "SETTLED", dispatchedAt: new Date() }])] }] }, "ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED"],
      ["a finished recovery whose login dispatch is uncertain", { prior: [{ id: "conveyor-prior", attempts: [attempt("TERMINAL", [{ operation: "LOGIN_SUBMIT", status: "PREPARED", dispatchedAt: null }])] }] }, "ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED"],
      ["an open non-recovery attempt on the site", { open: { id: "attempt-open" } }, "ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT"],
      ["a credential confirmed meanwhile", { credential: { siteId: "site-1", status: "confirmed", confirmedAt: new Date() } }, "ACCOUNT_RECOVERY_CREDENTIAL_CHANGED"],
      ["a credential on another site", { credential: { siteId: "site-2", status: "submitted", confirmedAt: null } }, "ACCOUNT_RECOVERY_CREDENTIAL_CHANGED"],
      ["a missing credential", { credential: null }, "ACCOUNT_RECOVERY_CREDENTIAL_CHANGED"],
    ])("refuses %s", async (_label, overrides, code) => {
      await expect(assertAccountRecoveryAvailableTx(recoveryTx(overrides) as never, marker, "site-1")).rejects.toThrow(code);
    });

    it.each([
      ["a recovery that ended before any login", [{ id: "conveyor-prior", attempts: [attempt("TERMINAL")] }]],
      ["a recovery whose login never started", [{ id: "conveyor-prior", attempts: [attempt("TERMINAL", [{ operation: "LOGIN_SUBMIT", status: "CANCELLED", dispatchedAt: null }])] }]],
    ])("admits a new recovery after %s: eligibility is not consumed", async (_label, prior) => {
      await expect(assertAccountRecoveryAvailableTx(recoveryTx({ prior }) as never, marker, "site-1")).resolves.toBeUndefined();
    });

    it("keeps refusing a consumed history without an explicit reauthorization record and key", async () => {
      expect(ACCOUNT_RECOVERY_REAUTHORIZATION).toBe("EXPLICIT_ONE_TIME_RECORD");
      const prior = [{ id: "conveyor-prior", attempts: [attempt("TERMINAL", [{ operation: "LOGIN_SUBMIT", status: "SETTLED", dispatchedAt: new Date() }])] }];
      await expect(assertAccountRecoveryAvailableTx(recoveryTx({ prior }) as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    });
  });
});
