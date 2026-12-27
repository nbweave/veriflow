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

// =====================================================================================================================
// Independent adversarial regression for the submitted-account recovery contract (C2, C3, C6, C7, C10) at the
// conveyor layer. The fixtures above are verbatim copies of this package's local test helpers so that no author test
// file is edited; everything below is new.
// =====================================================================================================================

const SECRET_REF = `registration_provisioning_${"7".repeat(24)}`;
const MAIL_SECRET = "mail-secret-REGRESSION-42";
const RECOVERY_CREDENTIAL = "credential-submitted";
const ownership = { projectRunId: "project-run-1", slot: 0 };
const candidateFence = {
  requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_READY", candidateId: "candidate-1",
  candidateRef: "adapter-candidate-draft:one", candidateHash: `sha256:${"b".repeat(64)}`, executorKind: "BOUNDED_ADAPTIVE_AGENT",
} as const;
const knownFence = { requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "adapter-version-known", accountRouteKind: "EXISTING_CREDENTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT" } as const;
const recoveryAccount = (credentialId = RECOVERY_CREDENTIAL, domain = "alpha.test"): ExistingAccountPlacementInput => ({
  domain, credentialId, loginIdentifierRef: "EMAIL",
  placementHint: { historicalEvidenceRef: `candidate-canary:${"a".repeat(64)}`, accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true },
});
const recoveryInput = (overrides: Record<string, unknown> = {}) => ({
  domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", allowedEffects: "LIVE",
  maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, maxTotalAttemptsPerDomain: 1,
  routeFence: candidateFence, existingAccounts: [recoveryAccount()],
  accountRecovery: { credentialId: RECOVERY_CREDENTIAL, mode: "ACCOUNT_ONLY" },
  ...overrides,
});
const submitRecovery = (fixture: ReturnType<typeof fixtureService>, input: Record<string, unknown>, key = "recovery-key", own: typeof ownership | null = ownership) =>
  (fixture.service as any).submit(input, key, "operator-1", own ?? undefined, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL"));

describe("C3/C2 recovery envelope: every deviation is refused before an attempt exists", () => {
  it("accepts the baseline envelope (guards every refusal below)", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(submitRecovery(fixture, recoveryInput())).resolves.toBeDefined();
    expect(fixture.repository.attempts).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ["executionScope ACCOUNT_PROOF", { executionScope: "ACCOUNT_PROOF" }],
    ["executionScope REGISTRATION_ONLY", { executionScope: "REGISTRATION_ONLY" }],
    ["executionScope EXISTING_ACCOUNT_READONLY_DISCOVERY", { executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY" }],
    ["allowedEffects READONLY", { allowedEffects: "READONLY" }],
    ["a KNOWN route fence", { routeFence: knownFence }],
    ["no route fence", { routeFence: undefined }],
    ["an accountRecovery of null", { accountRecovery: null }],
    ["an accountRecovery array", { accountRecovery: [] }],
    ["an accountRecovery string", { accountRecovery: RECOVERY_CREDENTIAL }],
    ["a marker without mode", { accountRecovery: { credentialId: RECOVERY_CREDENTIAL } }],
    ["a marker with a lower-case credential id", { accountRecovery: { credentialId: RECOVERY_CREDENTIAL.toUpperCase(), mode: "ACCOUNT_ONLY" } }],
    ["a marker with a trailing space", { accountRecovery: { credentialId: `${RECOVERY_CREDENTIAL} `, mode: "ACCOUNT_ONLY" } }],
    ["a marker with a newline", { accountRecovery: { credentialId: `${RECOVERY_CREDENTIAL}\n`, mode: "ACCOUNT_ONLY" } }],
    ["a marker naming another credential", { accountRecovery: { credentialId: "credential-other", mode: "ACCOUNT_ONLY" } }],
    ["a typed-API credential access kind", { existingAccounts: [{ ...recoveryAccount(), credentialAccessKind: "TYPED_API_TOKEN" }] }],
    ["an extra existing account on a second domain", { domains: ["alpha.test", "beta.test"], existingAccounts: [recoveryAccount(), recoveryAccount("credential-beta", "beta.test")] }],
    ["an unrelated existing account only", { existingAccounts: [recoveryAccount("credential-other")] }],
  ])("refuses %s", async (_label, overrides) => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute(), "beta.test": unknownRoute() } });
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await expect(submitRecovery(fixture, recoveryInput(overrides))).rejects.toThrow();
    expect(createOrGet).not.toHaveBeenCalled();
    expect(fixture.repository.attempts).toHaveLength(0);
    expect(fixture.queue.jobs).toHaveLength(0);
  });

  it("refuses a recovery that would carry registration authority (maxRegistrationSubmissions 1), with no attempt", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(submitRecovery(fixture, recoveryInput({ maxRegistrationSubmissions: 1 }))).rejects.toThrow();
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it.each([1, 2, 5])("refuses a recovery that carries %i CAPTCHA solves", async (solves) => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(submitRecovery(fixture, recoveryInput({ maxCaptchaSolves: solves }))).rejects.toThrow("ACCOUNT_RECOVERY_REQUIRES_ZERO_REGISTRATION_AND_CAPTCHA");
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it("refuses a recovery without project ownership even with an otherwise valid envelope", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(submitRecovery(fixture, recoveryInput({ existingAccounts: [{ ...recoveryAccount(), loginEntrypoint: "https://alpha.test/login" }] }), "recovery-key", null)).rejects.toThrow();
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it("persists zero registration, zero CAPTCHA and the exact marker for a valid recovery", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await submitRecovery(fixture, recoveryInput());
    expect(fixture.repository.submittedMaxRegistrationSubmissions).toBe(0);
    expect(fixture.repository.submittedMaxCaptchaSolves).toBe(0);
    expect(Object.keys(fixture.repository.submittedExistingAccounts as object)).toEqual(["alpha.test"]);
  });

  it("does not put any secret value into a refusal message", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const messages: string[] = [];
    for (const overrides of [{ accountRecovery: { credentialId: "credential-other", mode: "ACCOUNT_ONLY" } }, { maxCaptchaSolves: 3 }, { accountRecovery: null }]) {
      try { await submitRecovery(fixture, recoveryInput({ ...overrides, existingAccounts: [{ ...recoveryAccount(), secretRef: SECRET_REF, password: MAIL_SECRET }] })); }
      catch (error) { messages.push((error as Error).message); }
    }
    expect(messages.length).toBe(3);
    for (const message of messages) {
      expect(message).not.toContain(SECRET_REF);
      expect(message).not.toContain(MAIL_SECRET);
    }
  });
});

describe("C7 idempotency of the recovery intent", () => {
  it("binds the recovery credential into the intent: different credential, different hash", async () => {
    const hashes: string[] = [];
    for (const credentialId of ["credential-a", "credential-b"]) {
      const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
      const spy = vi.spyOn(fixture.repository, "createOrGet");
      await submitRecovery(fixture, recoveryInput({ existingAccounts: [recoveryAccount(credentialId)], accountRecovery: { credentialId, mode: "ACCOUNT_ONLY" } }));
      hashes.push((spy.mock.calls[0]![0] as { intentHash: string }).intentHash);
    }
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it("returns the same conveyor for a replayed key and refuses the same key with another intent", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const first = await submitRecovery(fixture, recoveryInput(), "same-key");
    const again = await submitRecovery(fixture, recoveryInput(), "same-key");
    expect((again as { id: string }).id).toBe((first as { id: string }).id);
    expect(fixture.repository.attempts).toHaveLength(1);
    // The same key without the recovery marker is a different intent: it must not resolve to the recovery conveyor.
    await expect(submitRecovery(fixture, recoveryInput({ accountRecovery: undefined }), "same-key")).rejects.toThrow();
  });

  it("an ordinary existing-account submission never carries the marker into the repository", async () => {
    const fixture = fixtureService();
    const spy = vi.spyOn(fixture.repository, "createOrGet");
    await (fixture.service as any).submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY", existingAccounts: [existingAccount("alpha.test")] }, "ordinary-key");
    expect(spy.mock.calls[0]![0]).not.toHaveProperty("accountRecovery");
  });
});

describe("C3 the claim re-validates the persisted recovery policy", () => {
  const marker = { credentialId: RECOVERY_CREDENTIAL, mode: "ACCOUNT_ONLY" };
  function harnessFor(policyOverrides: Record<string, unknown>, conveyorOverrides: Record<string, unknown> = {}) {
    const now = Date.now();
    const attempt: any = {
      id: "attempt-recovery", conveyorId: "conveyor-recovery", domain: "alpha.test", status: "PENDING", outcome: null,
      leaseOwner: null, leaseGeneration: 0, leaseExpiresAt: null, startedAt: null, siteId: "site-1",
      conveyor: {
        status: "RUNNING", projectRun: null, projectRunId: "project-run-1", targetLinkId: "target-1",
        policy: {
          maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0, routeFence: candidateFence,
          existingAccountsByDomain: { "alpha.test": recoveryAccount() }, accountRecovery: marker, ...policyOverrides,
        },
        ...conveyorOverrides,
      },
    };
    const attemptUpdate = vi.fn(async ({ data }: any) => Object.assign(attempt, data));
    const attemptUpdateMany = vi.fn(async () => ({ count: 1 }));
    const findUnique = vi.fn().mockResolvedValueOnce({ conveyorId: attempt.conveyorId, conveyor: { projectRun: null } }).mockResolvedValueOnce(attempt);
    const tx = {
      placementConveyorAttempt: { findUnique, findFirst: vi.fn(async () => ({ id: attempt.id })), update: attemptUpdate, updateMany: attemptUpdateMany },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      $executeRaw: vi.fn(async () => 1),
    };
    const repository = new PlatformConveyorRepository({
      placementConveyorAttempt: tx.placementConveyorAttempt,
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as never);
    return { attempt, attemptUpdateMany, run: () => repository.claim(attempt.conveyorId, attempt.id, "worker-1", new Date(now + 60_000)) };
  }

  it("claims a fully valid recovery and hands the marker to the executor", async () => {
    const h = harnessFor({});
    const claimed = await h.run();
    expect(claimed).toMatchObject({ state: "claimed", accountRecovery: marker });
    expect(h.attemptUpdateMany).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>?]>([
    ["one registration submission", { maxRegistrationSubmissions: 1 }],
    ["an unbounded registration submission value", { maxRegistrationSubmissions: undefined }],
    ["one CAPTCHA solve", { captchaSolves: 1 }],
    ["a missing CAPTCHA value", { captchaSolves: undefined }],
    ["one placement mutation", { maxPlacementMutations: 1 }],
    ["a missing placement mutation value", { maxPlacementMutations: undefined }],
    ["a KNOWN route fence", { routeFence: knownFence }],
    ["no route fence", { routeFence: undefined }],
    ["no existing account", { existingAccountsByDomain: {} }],
    ["another credential bound to the domain", { existingAccountsByDomain: { "alpha.test": recoveryAccount("credential-other") } }],
    ["a marker with another mode", { accountRecovery: { credentialId: RECOVERY_CREDENTIAL, mode: "FULL_FLOW" } }],
    ["a null marker", { accountRecovery: null }],
    ["a marker with an extra field", { accountRecovery: { ...marker, placement: true } }],
    ["no project run owner", {}, { projectRunId: null }],
  ])("terminalizes %s as POLICY_BLOCKED and never claims it", async (_label, policy, conveyor) => {
    const h = harnessFor(policy, conveyor);
    await expect(h.run()).resolves.toEqual({ state: "terminal", outcome: "POLICY_BLOCKED" });
    expect(h.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "ACCOUNT_RECOVERY_POLICY_INVALID" });
    expect(h.attemptUpdateMany).not.toHaveBeenCalled();
  });
});

describe("C2 existing-account preflight for a submitted credential", () => {
  const submitted = (overrides: Record<string, unknown> = {}) => ({
    id: RECOVERY_CREDENTIAL, siteId: "site-1", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-09-30T09:00:00.000Z"),
    secretRef: SECRET_REF, writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", mutationIntentId: "registration-mutation-1",
    runId: "platform-run-original", intentId: "fulfillment:original", registrationPlanHash: "plan", registrationBindingHash: "binding",
    registrationOwnerIdentity: "owner", registrationLeaseId: "lease-1", registrationReceiptId: "receipt-1", emailAccountId: "mailbox-1",
    ...overrides,
  });
  const repositoryWith = (credentialOverrides: Record<string, unknown> = {}, extra: { attempt?: unknown; account?: unknown; emailAccount?: Record<string, unknown> } = {}) => {
    const prisma = existingCredentialPrisma(submitted({
      site: { domain: "alpha.test", status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null },
      emailAccount: { id: "mailbox-1", status: "used", secretRef: MAIL_SECRET, resourceLeases: [], registrationMailboxLeases: [], ...extra.emailAccount },
      ...credentialOverrides,
    }));
    if (extra.attempt) prisma.placementConveyorAttempt.findFirst = vi.fn(async () => extra.attempt) as never;
    if (extra.account) prisma.platformAccount.findFirst = vi.fn(async () => extra.account) as never;
    return { prisma, repository: new PlatformConveyorRepository(prisma as never) };
  };
  const input = (allowSubmittedLoginRecovery: boolean | undefined, account: Record<string, unknown> = {}) => ({
    attemptId: "attempt-1", siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: 1,
    account: { ...recoveryAccount(), ...account } as never, ...(allowSubmittedLoginRecovery === undefined ? {} : { allowSubmittedLoginRecovery }),
  });

  it("admits a recoverable submitted credential only with the explicit recovery permission", async () => {
    await expect(repositoryWith().repository.preflightExistingAccount(input(true))).resolves.toMatchObject({ credentialId: RECOVERY_CREDENTIAL });
    await expect(repositoryWith().repository.preflightExistingAccount(input(false))).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
    await expect(repositoryWith().repository.preflightExistingAccount(input(undefined))).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
  });

  it.each<[string, Record<string, unknown>]>([
    ["a credential with no first submission", { firstSubmittedAt: null }],
    ["a credential with no secret", { secretRef: null }],
    ["a credential whose registration binding is gone", { registrationBindingHash: null }],
    ["an invalid credential", { status: "invalid" }],
    ["an allocated credential", { status: "allocated" }],
    ["a credential with confirmedAt set but status submitted", { confirmedAt: new Date() }],
  ])("refuses %s even with recovery permission", async (_label, overrides) => {
    await expect(repositoryWith(overrides).repository.preflightExistingAccount(input(true))).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
  });

  it("refuses the permission for a typed-API credential access kind", async () => {
    await expect(repositoryWith().repository.preflightExistingAccount(input(true, { credentialAccessKind: "TYPED_API_TOKEN", loginIdentifierRef: "USERNAME" }))).rejects.toThrow();
  });

  it("refuses a credential on another site or domain", async () => {
    await expect(repositoryWith({ siteId: "site-elsewhere" }).repository.preflightExistingAccount(input(true))).rejects.toThrow("EXISTING_ACCOUNT_SITE_MISMATCH");
    await expect(repositoryWith().repository.preflightExistingAccount({ ...input(true), domain: "beta.test" })).rejects.toThrow("EXISTING_ACCOUNT_SITE_MISMATCH");
  });

  it("refuses when an unfinished platform account or a RUNNING site attempt exists", async () => {
    await expect(repositoryWith({}, { account: { id: "platform-account-open" } }).repository.preflightExistingAccount(input(true))).rejects.toThrow("EXISTING_ACCOUNT_ATTEMPT_CONFLICT");
    await expect(repositoryWith({}, { attempt: { id: "attempt-other" } }).repository.preflightExistingAccount(input(true))).rejects.toThrow("EXISTING_ACCOUNT_ATTEMPT_CONFLICT");
  });

  it("scopes the RUNNING-attempt and unfinished-account lookups to this site, this credential and this attempt", async () => {
    const { prisma, repository } = repositoryWith();
    await repository.preflightExistingAccount(input(true));
    expect(prisma.platformAccount.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteAccountCredentialId: RECOVERY_CREDENTIAL, run: { finishedAt: null } } }));
    expect(prisma.placementConveyorAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteId: "site-1", status: "RUNNING", id: { not: "attempt-1" } } }));
  });

  it("C6: tolerates only the credential's own allocation lease; any other active mailbox lease is a conflict", async () => {
    await expect(repositoryWith({}, { emailAccount: { registrationMailboxLeases: [{ id: "lease-1" }] } }).repository.preflightExistingAccount(input(true))).resolves.toBeDefined();
    await expect(repositoryWith({}, { emailAccount: { registrationMailboxLeases: [{ id: "lease-of-another-credential" }] } }).repository.preflightExistingAccount(input(true))).rejects.toThrow("EXISTING_ACCOUNT_RESOURCE_CONFLICT");
    await expect(repositoryWith({}, { emailAccount: { registrationMailboxLeases: [{ id: "lease-1" }, { id: "lease-of-another-credential" }] } }).repository.preflightExistingAccount(input(true))).rejects.toThrow("EXISTING_ACCOUNT_RESOURCE_CONFLICT");
    await expect(repositoryWith({}, { emailAccount: { resourceLeases: [{ id: "resource-lease" }] } }).repository.preflightExistingAccount(input(true))).rejects.toThrow("EXISTING_ACCOUNT_RESOURCE_CONFLICT");
  });

  it("C6: without the recovery permission even the credential's own lease conflicts", async () => {
    await expect(repositoryWith({ status: "confirmed", confirmedAt: new Date() }, { emailAccount: { registrationMailboxLeases: [{ id: "lease-1" }] } }).repository.preflightExistingAccount(input(false))).rejects.toThrow("EXISTING_ACCOUNT_RESOURCE_CONFLICT");
  });

  it("C10: refusal messages are stable codes that never echo the secret or the mailbox secret", async () => {
    const attempts: Array<Promise<unknown>> = [
      repositoryWith({ siteId: "x" }).repository.preflightExistingAccount(input(true)),
      repositoryWith({ firstSubmittedAt: null }).repository.preflightExistingAccount(input(true)),
      repositoryWith({}, { emailAccount: { registrationMailboxLeases: [{ id: "other" }] } }).repository.preflightExistingAccount(input(true)),
    ];
    for (const attempt of attempts) {
      const error = await attempt.then(() => null, (thrown: Error) => thrown);
      expect(error).not.toBeNull();
      expect((error as Error).message).toMatch(/^[A-Z_]+$/u);
      expect((error as Error).message).not.toContain(SECRET_REF);
      expect((error as Error).message).not.toContain(MAIL_SECRET);
    }
  });
});

describe("C7/D2 one NON-terminal recovery at a time; consumption only by a dispatched login", () => {
  const marker = { credentialId: RECOVERY_CREDENTIAL, mode: "ACCOUNT_ONLY" as const };
  type Attempt = { status: string; placementMutationIntents?: Array<{ operation: string; status: string; dispatchedAt: Date | null }> };
  const tx = (overrides: { credential?: unknown; prior?: Array<{ id: string; attempts: Attempt[] }>; siteOpenRecovery?: unknown; open?: unknown } = {}) => {
    const order: string[] = [];
    return {
      order,
      $executeRaw: vi.fn(async () => { order.push("lock"); return 1; }),
      siteAccountCredential: { findUnique: vi.fn(async () => { order.push("read-credential"); return "credential" in overrides ? overrides.credential : { siteId: "site-1", status: "submitted", confirmedAt: null }; }) },
      placementConveyor: {
        findMany: vi.fn(async () => { order.push("read-prior"); return overrides.prior ?? []; }),
        findFirst: vi.fn(async () => { order.push("read-site-recovery"); return overrides.siteOpenRecovery ?? null; }),
      },
      placementConveyorAttempt: { findFirst: vi.fn(async () => { order.push("read-open"); return overrides.open ?? null; }) },
    };
  };
  const conveyor = (attempts: Attempt[], id = "conveyor-prior") => ({ id, attempts });
  const login = (status: string, dispatchedAt: Date | null = new Date("2026-09-30T10:00:00.000Z")) => ({ operation: "LOGIN_SUBMIT", status, dispatchedAt });

  it("the reauthorization point is an explicit one-time record; a request without one is refused after a used login", async () => {
    expect(ACCOUNT_RECOVERY_REAUTHORIZATION).toBe("EXPLICIT_ONE_TIME_RECORD");
    await expect(accountRecoveryPriorUseRefusal(tx({ prior: [conveyor([{ status: "TERMINAL", placementMutationIntents: [login("SETTLED")] }])] }) as never, RECOVERY_CREDENTIAL, "site-1"))
      .resolves.toBe("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
  });

  it("takes both advisory locks before the first read, then reads credential, prior recoveries, the site's recoveries and open attempts", async () => {
    const fake = tx();
    await assertAccountRecoveryAvailableTx(fake as never, marker, "site-1");
    expect(fake.order.slice(0, 2)).toEqual(["lock", "lock"]);
    expect(fake.order.slice(2)).toEqual(["read-credential", "read-prior", "read-site-recovery", "read-open"]);
  });

  it.each([
    ["an allocated credential", { credential: { siteId: "site-1", status: "allocated", confirmedAt: null } }],
    ["an invalid credential", { credential: { siteId: "site-1", status: "invalid", confirmedAt: null } }],
    ["a submitted credential with confirmedAt set", { credential: { siteId: "site-1", status: "submitted", confirmedAt: new Date() } }],
    ["a credential on another site", { credential: { siteId: "site-2", status: "submitted", confirmedAt: null } }],
    ["no credential", { credential: null }],
  ])("refuses %s as credential-changed before it reads any recovery history", async (_label, overrides) => {
    const fake = tx({ ...overrides, prior: [conveyor([{ status: "RUNNING" }])], open: { id: "attempt-open" } });
    await expect(assertAccountRecoveryAvailableTx(fake as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_CREDENTIAL_CHANGED");
    expect(fake.placementConveyor.findMany).not.toHaveBeenCalled();
    expect(fake.placementConveyor.findFirst).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "RUNNING"])("refuses a second recovery while a prior recovery of this credential has a %s attempt (ACCOUNT_RECOVERY_IN_PROGRESS)", async (status) => {
    await expect(assertAccountRecoveryAvailableTx(tx({ prior: [conveyor([{ status }])] }) as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_IN_PROGRESS");
  });

  it("refuses while ANY account-only recovery is open on the site, even one for another credential", async () => {
    await expect(assertAccountRecoveryAvailableTx(tx({ siteOpenRecovery: { id: "conveyor-other-credential" } }) as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_IN_PROGRESS");
  });

  it("IN_PROGRESS takes precedence over consumed: an open recovery that already dispatched a login still reports IN_PROGRESS", async () => {
    const fake = tx({ prior: [conveyor([{ status: "RUNNING", placementMutationIntents: [login("DISPATCHED")] }])] });
    await expect(assertAccountRecoveryAvailableTx(fake as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_IN_PROGRESS");
  });

  it.each([
    ["no attempts at all", [] as Attempt[]],
    ["a terminal attempt with no mutation intents (ended before any login dispatch)", [{ status: "TERMINAL" }]],
    ["a terminal attempt whose intent list is absent", [{ status: "TERMINAL", placementMutationIntents: undefined }]],
    ["a terminal attempt with only a cancelled, never-dispatched LOGIN_SUBMIT", [{ status: "TERMINAL", placementMutationIntents: [login("CANCELLED", null)] }]],
    ["a terminal attempt with only non-login intents", [{ status: "TERMINAL", placementMutationIntents: [{ operation: "REGISTRATION_SUBMIT", status: "SETTLED", dispatchedAt: new Date() }, { operation: "EMAIL_VERIFICATION_SUBMIT", status: "DISPATCHED", dispatchedAt: new Date() }, { operation: "PLACEMENT_WRITE", status: "DISPATCHED", dispatchedAt: new Date() }] }]],
  ])("does NOT consume eligibility: a prior recovery with %s leaves a new key admissible", async (_label, attempts) => {
    await expect(assertAccountRecoveryAvailableTx(tx({ prior: [conveyor(attempts)] }) as never, marker, "site-1")).resolves.toBeUndefined();
  });

  it.each([
    ["a DISPATCHED login", login("DISPATCHED")],
    ["a login awaiting reconciliation (uncertain dispatch)", login("RECONCILIATION_REQUIRED")],
    ["a SETTLED login", login("SETTLED")],
    ["a PREPARED login (admission happened; fail closed)", login("PREPARED", null)],
    ["a cancelled login that had been dispatched", login("CANCELLED", new Date("2026-09-30T10:00:00.000Z"))],
  ])("CONSUMES eligibility: a finished prior recovery with %s refuses with ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED", async (_label, intent) => {
    const fake = tx({ prior: [conveyor([{ status: "TERMINAL", placementMutationIntents: [intent] }])] });
    await expect(assertAccountRecoveryAvailableTx(fake as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
  });

  it("consumption is per credential history: one consumed and one pre-dispatch prior conveyor still consume", async () => {
    const fake = tx({ prior: [conveyor([{ status: "TERMINAL" }], "c1"), conveyor([{ status: "TERMINAL", placementMutationIntents: [login("DISPATCHED")] }], "c2")] });
    await expect(assertAccountRecoveryAvailableTx(fake as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
  });

  it("the helper returns the same codes and scopes its reads to the credential and to account-only recoveries on the site", async () => {
    const fake = tx({ prior: [conveyor([{ status: "TERMINAL", placementMutationIntents: [login("DISPATCHED")] }])] });
    await expect(accountRecoveryPriorUseRefusal(fake as never, RECOVERY_CREDENTIAL, "site-1")).resolves.toBe("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    expect(fake.placementConveyor.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { policy: { path: ["accountRecovery", "credentialId"], equals: RECOVERY_CREDENTIAL } } }));
    expect(fake.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { policy: { path: ["accountRecovery", "mode"], equals: "ACCOUNT_ONLY" }, attempts: { some: { siteId: "site-1", status: { in: ["PENDING", "RUNNING"] } } } } }));
    await expect(accountRecoveryPriorUseRefusal(tx() as never, RECOVERY_CREDENTIAL, "site-1")).resolves.toBeNull();
  });

  it("an open attempt of any other kind on the site is still a conflict, and is checked after the recovery history", async () => {
    const fake = tx({ open: { id: "attempt-open" } });
    await expect(assertAccountRecoveryAvailableTx(fake as never, marker, "site-1")).rejects.toThrow("ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT");
    expect(fake.placementConveyorAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteId: "site-1", status: { in: ["PENDING", "RUNNING"] } } }));
  });
});

describe("D2 recovery request key at the conveyor", () => {
  it("persists the key next to the marker for a recovery, and only then", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const spy = vi.spyOn(fixture.repository, "createOrGet");
    await submitRecovery(fixture, recoveryInput({ accountRecoveryRequestKey: "request-key-0001" }));
    expect(spy.mock.calls[0]![0]).toMatchObject({ accountRecoveryRequestKey: "request-key-0001", accountRecovery: { credentialId: RECOVERY_CREDENTIAL, mode: "ACCOUNT_ONLY" } });
    const keyless = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const keylessSpy = vi.spyOn(keyless.repository, "createOrGet");
    await submitRecovery(keyless, recoveryInput());
    expect(keylessSpy.mock.calls[0]![0]).not.toHaveProperty("accountRecoveryRequestKey");
  });

  it.each<[string, unknown]>([["too short", "short"], ["blank", "        "], ["a newline", "request-key\n0001"], ["a NUL", "request-key\u00000001"], ["201 characters", "k".repeat(201)]])("refuses a request key that is %s, with no attempt created", async (_label, key) => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await expect(submitRecovery(fixture, recoveryInput({ accountRecoveryRequestKey: key }))).rejects.toThrow();
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it("refuses a request key on an envelope that is not a recovery", async () => {
    const fixture = fixtureService();
    await expect((fixture.service as any).submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY", existingAccounts: [existingAccount("alpha.test")], accountRecoveryRequestKey: "request-key-0001" }, "ordinary-key-1")).rejects.toThrow("ACCOUNT_RECOVERY_ENVELOPE_INVALID");
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it("binds the key into the intent: a different key is a different intent, the same key a replay, and a keyed intent differs from a keyless one", async () => {
    const hash = async (extra: Record<string, unknown>) => {
      const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
      const spy = vi.spyOn(fixture.repository, "createOrGet");
      await submitRecovery(fixture, recoveryInput(extra));
      return (spy.mock.calls[0]![0] as { intentHash: string }).intentHash;
    };
    const a = await hash({ accountRecoveryRequestKey: "request-key-0001" });
    expect(await hash({ accountRecoveryRequestKey: "request-key-0001" })).toBe(a);
    expect(await hash({ accountRecoveryRequestKey: "request-key-0002" })).not.toBe(a);
    expect(await hash({})).not.toBe(a);
  });

  it("the same idempotency key with a changed request key is refused, not resolved to the old conveyor", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await submitRecovery(fixture, recoveryInput({ accountRecoveryRequestKey: "request-key-0001" }), "same-key-xyz");
    await expect(submitRecovery(fixture, recoveryInput({ accountRecoveryRequestKey: "request-key-0002" }), "same-key-xyz")).rejects.toThrow();
  });
});

describe("C3/C7 service-level processing of a recovery claim", () => {
  async function prepared(options: { marker: { credentialId: string; mode: "ACCOUNT_ONLY" }; preflightError?: Error }) {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await submitRecovery(fixture, recoveryInput({ existingAccounts: [recoveryAccount("credential-alpha")], accountRecovery: { credentialId: "credential-alpha", mode: "ACCOUNT_ONLY" } }));
    const claim = fixture.repository.claim.bind(fixture.repository);
    fixture.repository.claim = (async (...args: Parameters<typeof claim>) => {
      const claimed = await claim(...args);
      return claimed && claimed.state === "claimed" ? { ...claimed, accountRecovery: options.marker } : claimed;
    }) as typeof claim;
    if (options.preflightError) fixture.repository.preflightExistingAccount = (async () => { throw options.preflightError; }) as never;
    return fixture;
  }

  it("opens submitted-login preflight only when the marker names the very credential bound to the domain", async () => {
    const same = await prepared({ marker: { credentialId: "credential-alpha", mode: "ACCOUNT_ONLY" } });
    await same.service.processNext("conveyor-1", "attempt-1");
    expect(same.repository.preflightExistingAccountInputs).toEqual([expect.objectContaining({ allowSubmittedLoginRecovery: true })]);

    const other = await prepared({ marker: { credentialId: "credential-other", mode: "ACCOUNT_ONLY" } });
    await other.service.processNext("conveyor-1", "attempt-1");
    expect(other.repository.preflightExistingAccountInputs).toEqual([expect.objectContaining({ allowSubmittedLoginRecovery: false })]);
  });

  it("a failed preflight terminalizes the attempt: no route resolution, no run, no fulfillment, no fallback to registration", async () => {
    const fixture = await prepared({ marker: { credentialId: "credential-alpha", mode: "ACCOUNT_ONLY" }, preflightError: new Error("EXISTING_ACCOUNT_NOT_CONFIRMED") });
    const result = await fixture.service.processNext("conveyor-1", "attempt-1");
    expect(result).toMatchObject({ state: "terminal" });
    expect(fixture.resolver.resolveConveyorRoute).not.toHaveBeenCalled();
    expect(fixture.runs.createConveyorRun).not.toHaveBeenCalled();
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it("a replayed job for an already-handed-off attempt does not create a second run or fulfillment", async () => {
    const fixture = await prepared({ marker: { credentialId: "credential-alpha", mode: "ACCOUNT_ONLY" } });
    await fixture.service.processNext("conveyor-1", "attempt-1");
    expect(fixture.runs.createConveyorRun).toHaveBeenCalledTimes(1);
    await fixture.service.processNext("conveyor-1", "attempt-1").catch(() => undefined);
    expect(fixture.runs.createConveyorRun).toHaveBeenCalledTimes(1);
    expect(fixture.fulfillments.ensure).toHaveBeenCalledTimes(1);
  });
});

describe("T preflight counts only mailbox leases that are active AND unexpired (a lease past expiry that is still `active` is not a conflict)", () => {
  it("asks the database for active, unexpired leases only, for both mailbox lease kinds", async () => {
    const prisma = existingCredentialPrisma({ id: RECOVERY_CREDENTIAL, status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-09-30T09:00:00.000Z"), sourceLane: "VNEXT", secretRef: SECRET_REF,
      writerId: "platform-fulfillment-registration-resource", mutationIntentId: "m", runId: "r", intentId: "i", registrationPlanHash: "p", registrationBindingHash: "b", registrationOwnerIdentity: "o", registrationLeaseId: "lease-1", registrationReceiptId: "rc", emailAccountId: "mailbox-1",
      emailAccount: { id: "mailbox-1", status: "used", secretRef: MAIL_SECRET, resourceLeases: [], registrationMailboxLeases: [] } });
    await new PlatformConveyorRepository(prisma as never).preflightExistingAccount({ attemptId: "attempt-1", siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: 1, account: recoveryAccount() as never, allowSubmittedLoginRecovery: true });
    const include = (prisma.siteAccountCredential.findUnique.mock.calls[0] as any[])[0].include.emailAccount.select;
    expect(include.registrationMailboxLeases.where).toEqual({ status: "active", expiresAt: { gt: expect.any(Date) } });
    expect(include.resourceLeases.where).toEqual({ status: "active", expiresAt: { gt: expect.any(Date) } });
  });
});

describe("C1 explicit authority exclusivity at conveyor admission", () => {
  const validLoginEmailConfirmation = () => ({
    schema: "veriflow-login-email-confirmation-capability/v1",
    credentialRef: RECOVERY_CREDENTIAL,
    siteHost: "alpha.test",
    mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
    maxConfirmationSubmits: 1,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  it.each<[string, Record<string, unknown>]>([
    ["executionScope ACCOUNT_PROOF", { executionScope: "ACCOUNT_PROOF" }],
    ["loginEmailConfirmation capability", { loginEmailConfirmation: validLoginEmailConfirmation() }],
    ["login-proof route fence reason", {
      routeFence: {
        requiredRoute: "KNOWN",
        requiredReasonCode: "VNEXT_LOGIN_PROOF_ADAPTER_READY",
        adapterVersionId: "adapter-version-known",
        accountRouteKind: "EXISTING_CREDENTIAL",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }],
  ])("refuses accountRecovery combined with %s with ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE before creating any attempt", async (_label, overrides) => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await expect(submitRecovery(fixture, recoveryInput(overrides))).rejects.toThrow("ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE");
    expect(createOrGet).not.toHaveBeenCalled();
    expect(fixture.repository.attempts).toHaveLength(0);
  });
});
