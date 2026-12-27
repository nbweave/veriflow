import { BadRequestException } from "@nestjs/common";
import { ProjectPlacementPolicy, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { reconcileProjectStatusTx, reconcileVnextProjectRunTx, resolveProjectStatusAfterWorkerError } from "./project-placement-status";
import { normalizeProjectJourneyDomain, ProjectsService } from "./projects.service";
import { forecastProjectRouteCost } from "../platform/platform-provider-cost";
import { createHash } from "node:crypto";
import { stableSerialize } from "../platform/platform-domain";
import { mutationReconciliationReceiptRef } from "../platform/platform-mutation-admission";
import { parseVNextAdapterCandidateDraft } from "../platform/platform-vnext-adapter-candidate-contract";

// ---- fixtures copied from projects-lifecycle.test.ts (helpers only; recoveryFixture extended, marked) ----
function serviceWith(
  prisma: Record<string, unknown>,
  resourceLeases: Record<string, unknown> = {},
  crowdPlacement?: Record<string, unknown>,
  placementReads: Record<string, unknown> = {
    list: vi.fn(async () => []),
    acceptedCounts: vi.fn(async () => new Map<string, number>()),
  },
  conveyorOverrides: Record<string, unknown> = {},
) {
  if (!prisma.domainJourney) prisma.domainJourney = { findMany: vi.fn(async () => []) };
  return new ProjectsService(
    prisma as never,
    { write: vi.fn(async () => undefined) } as never,
    {} as never,
    {
      getActiveResourceIds: vi.fn(async () => new Set<string>()),
      acquireJobLeasesTx: vi.fn(async () => []),
      releaseManyJobLeasesTx: vi.fn(async () => ({ count: 0 })),
      ...resourceLeases
    } as never,
    crowdPlacement as never,
    {
      submitProject: vi.fn(async (_input: unknown, key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({
        id: `conveyor-${ownership.slot}`,
        projectRunId: ownership.projectRunId,
        projectRunSlot: ownership.slot,
        status: "ADMISSION_PENDING",
      })),
      scheduleProjectRun: vi.fn(async () => 0),
      ...conveyorOverrides,
    } as never,
    placementReads as never,
    {
      resolveConveyorRoute: vi.fn(async () => ({
        route: "KNOWN",
        reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
        adapterEligibilityClass: "EXECUTABLE",
        adapterVersionId: "adapter-version-ready",
        accountRouteKind: "FRESH_REGISTRATION",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
        semanticExecutorKind: "SEMANTIC_BROWSER",
        mailboxRequired: false,
      })),
    } as never,
    { get: vi.fn((key: string) => ["VNEXT_BROWSER_EXECUTION_PREPAID", "VNEXT_TYPED_API_EXECUTION_PREPAID", "VNEXT_MAILBOX_INVENTORY_PREPAID"].includes(key) ? "true" : key === "VERIFLOW_BUILD_SHA" ? "d".repeat(40) : undefined) } as never,
  );
}

function lifecycleTx(
  project: ReturnType<typeof schedulableProject>,
  currentRun: ReturnType<typeof run>,
  createRun = vi.fn(async () => run())
) {
  return {
    placementPool: { findFirst: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 0 })) },
    $executeRaw: vi.fn(async () => 1),
    project: {
      findUnique: vi.fn(async () => project),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...project, ...data })),
      updateMany: vi.fn(async () => ({ count: 1 }))
    },
    projectRun: {
      findFirst: vi.fn(async (): Promise<ReturnType<typeof run> | null> => currentRun),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => currentRun),
      create: createRun,
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...currentRun, ...data }))
    },
    projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 0 })) },
    placementConveyor: {
      findMany: vi.fn(async (): Promise<Array<{ id: string; status?: string; policy?: unknown; _count: { attempts: number } }>> => []),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    placementConveyorAttempt: {
      findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
      findMany: vi.fn(async () => []),
    },
    placementMutationIntent: { findFirst: vi.fn(async (): Promise<{ id: string } | null> => null) },
    budgetLedgerEntry: { findMany: vi.fn(async () => []) },
    vNextCandidateCanaryAuthority: { findMany: vi.fn(async () => []) },
    crowdPlacementPlan: { count: vi.fn(async () => 0) },
    job: {
      create: vi.fn(),
      findMany: vi.fn(async (): Promise<Array<{ id: string; emailAccountId: string | null }>> => []),
      updateMany: vi.fn(async () => ({ count: 0 }))
    },
    emailAccount: {
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 0 }))
    }
  };
}

function schedulingPrisma(
  tx: ReturnType<typeof lifecycleTx>,
  project: ReturnType<typeof schedulableProject>,
  projectRun: ReturnType<typeof run>
) {
  return {
    $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
    project: {
      findUnique: vi.fn(async () => project),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...project, ...data })),
    },
    projectRun: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => projectRun.executionOwner === "vnext" && projectRun.status === "paused" ? projectRun : null),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...projectRun, ...data }))
    },
    projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 0 })) },
    placementConveyor: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    placementConveyorAttempt: { findMany: vi.fn(async () => []) },
    budgetLedgerEntry: { findMany: vi.fn(async () => []) },
    vNextCandidateCanaryAuthority: { findMany: vi.fn(async () => []) },
    site: { findMany: vi.fn(async () => [site("site-ready")]) },
    proxyEndpoint: { findMany: vi.fn(async () => []) },
    emailAccount: { findMany: vi.fn(async () => []) },
    crowdPlacementPlan: { count: vi.fn(async () => 1) }
  };
}

function schedulableProject(overrides: Record<string, unknown> = {}) {
  return {
    id: "project-1",
    number: "PROJECT-1",
    targetUrl: "https://target.example/",
    requiredLinks: 1,
    maxBudgetUsd: .26,
    placementPolicy: "allow_placement_only",
    placementWorkflow: "direct",
    priority: 0,
    status: "draft",
    notes: null,
    createdAt: new Date("2026-07-21T00:00:00.000Z"),
    updatedAt: new Date("2026-07-21T00:00:00.000Z"),
    startedAt: null,
    stoppedAt: null,
    targetLinks: [{ id: "target-1", projectId: "project-1", url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url", createdAt: new Date("2026-07-21T00:00:00.000Z") }],
    stopLists: [],
    jobs: [],
    ...overrides
  };
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    projectId: "project-1",
    sequence: 1,
    status: "queued",
    executionOwner: "vnext",
    executionAdmittedAt: new Date("2026-07-21T00:00:00.000Z"),
    budgetMaxUsd: .26,
    startedById: null,
    startedAt: new Date("2026-07-21T00:00:00.000Z"),
    pausedAt: null,
    stoppedAt: null,
    completedAt: null,
    createdAt: new Date("2026-07-21T00:00:00.000Z"),
    updatedAt: new Date("2026-07-21T00:00:00.000Z"),
    ...overrides
  };
}

function site(id: string) {
  const domain = `${id}.example`;
  const verifiedAt = new Date("2026-07-20T00:00:00.000Z");
  const sourceJobId = `source-${id}`;
  return {
    id,
    domain,
    url: `https://${domain}/`,
    status: "active",
    notes: null,
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: false,
    requiresProxy: false,
    automationAllowed: true,
    permissionSource: "written-permission: lifecycle fixture",
    permissionEvidence: [{ id: `permission-${id}` }],
    accountCredentials: [],
    loginEntrypointEvidence: [],
    humanGateProvenance: [],
    anonymousEnrichments: [],
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified public lifecycle fixture",
    publicLinkVerifiedAt: verifiedAt,
    publicLinkSourceJobId: sourceJobId,
    executorType: "playwright",
    priority: 100,
    disabledUntil: null,
    placements: [],
    scenarios: [{ id: `scenario-${id}`, status: "active", lastSmokeStatus: "succeeded", lastSmokeJobId: sourceJobId, lastSmokeAt: verifiedAt }],
    publicLinkSourceJob: {
      id: sourceJobId,
      siteId: id,
      status: "succeeded",
      selectionReason: `active_scenario:scenario-${id}`,
      placement: {
        jobId: sourceJobId,
        siteId: id,
        placedUrl: `https://${domain}/profile/test`,
        status: "succeeded",
        publicLinkClass: "strict_dofollow",
        publicLinkReason: "verified public lifecycle fixture",
        publicLinkVerifiedAt: verifiedAt,
      },
    },
  };
}

function canaryStart() {
  return { canary: { domain: "site-ready.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" } };
}

function runtimeReady() {
  return {
    apiBrowserExecutionEnabled: true,
    apiRegistrationMutationEnabled: true,
    apiPlacementMutationEnabled: true,
    workerBrowserExecutionEnabled: true,
    workerRegistrationMutationEnabled: true,
    workerPlacementMutationEnabled: true,
    workerFulfillmentConsumerRunning: true,
    workerHeartbeatReady: true,
    ready: true,
    blockers: [],
  };
}

function readyCostPolicy() {
  return {
    perDomainAiBudgetUsd: .26,
    globalAiBudgetUsd: .26,
    providerCostForecast: forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "FRESH_REGISTRATION",
      mailboxRequired: false,
      requiresProxy: false,
      maxCaptchaSolves: 0,
    }, { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID" ? "true" : undefined }),
  };
}

function recoveryRequest() {
  return { siteId: "site-socialb", candidateId: "candidate-recovery", accountRecovery: { credentialId: "credential-submitted" } };
}

function recoveryFixture(options: {
  attemptProjectId?: string;
  originalPlatformRunId?: string;
  credential?: Record<string, unknown>;
  mutation?: Record<string, unknown>;
  runningSiteAttempt?: boolean;
  candidateContract?: unknown;
  prior?: unknown;
  // --- extensions for the regression file ---
  siteCredentials?: (kit: { credential: any; legacy: (id: string) => any; invalid: any }) => any[];
  platformAccountOpen?: boolean;
  hostileFreshRoute?: boolean;
  loginEvidence?: boolean;
  noOriginalConveyor?: boolean;
  siteIntents?: unknown[];
  extraConveyors?: any[];
  originalAttempt?: Record<string, unknown>;
  priorRecoveries?: any[];
  siteOpenRecovery?: unknown;
  submitError?: Error;
} = {}) {
  const project = schedulableProject({ status: "manual_review" });
  const queuedRun = run({ id: "run-recovery", status: "queued" });
  const tx = lifecycleTx(project as never, run({ id: "run-original", status: "manual_review" }), vi.fn(async () => queuedRun));
  tx.projectRun.findUnique.mockResolvedValue(queuedRun);
  tx.projectRun.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...queuedRun, ...data }));
  const credential = {
    id: "credential-submitted", siteId: "site-socialb", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-09-30T09:00:00.000Z"),
    secretRef: `registration_provisioning_${"a".repeat(24)}`, writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT",
    mutationIntentId: "registration-mutation-1", runId: "platform-run-original", intentId: "fulfillment:original",
    registrationPlanHash: "plan", registrationBindingHash: "binding", registrationOwnerIdentity: "owner", registrationLeaseId: "lease-1", registrationReceiptId: "receipt-1",
    emailAccountId: "mailbox-1", emailAccount: { status: "used", secretRef: "mail-secret" },
    ...options.credential,
  };
  const legacy = (id: string) => ({
    id, siteId: "site-socialb", status: "allocated", confirmedAt: null, firstSubmittedAt: null, secretRef: `legacy-${id}`, writerId: "legacy:SiteAccountCredential",
    sourceLane: "LEGACY", mutationIntentId: null, runId: null, intentId: null, registrationPlanHash: null, registrationBindingHash: null,
    registrationOwnerIdentity: null, registrationLeaseId: null, registrationReceiptId: null, emailAccountId: null, emailAccount: null,
  });
  const invalid = { ...credential, id: "credential-invalid", status: "invalid", mutationIntentId: "registration-mutation-0" };
  const siteCredentials = options.siteCredentials ? options.siteCredentials({ credential, legacy, invalid }) : [credential, legacy("legacy-1"), legacy("legacy-2"), invalid];
  const recoverySite = { ...site("site-socialb"), domain: "socialb.example", status: "candidate", publicLinkClass: null, url: "https://socialb.example/", accountCredentials: siteCredentials, ...(options.siteIntents ? { placementMutationIntents: options.siteIntents } : {}), ...(options.loginEvidence ? { loginEntrypointEvidence: [{ targetUrl: "https://socialb.example/login", evidenceHash: "login-evidence" }] } : {}), ...((options as any).siteOverrides ?? {}) };
  const originalConveyor = {
    id: "conveyor-original", status: "COMPLETED", projectRunId: "run-original", projectRunSlot: 0, targetLinkId: "target-1",
    projectRun: { status: "manual_review" },
    attempts: [{
      id: "attempt-original", inputIndex: 0, attemptNumber: 1, siteId: "site-socialb", platformRunId: options.originalPlatformRunId ?? "platform-run-original",
      status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "reconciliation:registration_submit:indeterminate", verifiedPublic: false, accountProven: false,
      registrationSubmits: 1, placementWrites: 0, placementEvidenceId: null, startedAt: new Date("2026-09-30T08:55:00.000Z"),
      placementMutationIntents: [{ id: "registration-mutation-1", status: "SETTLED", operation: "REGISTRATION_SUBMIT" }], platformRun: { events: [] },
      ...options.originalAttempt,
    }],
  };
  const submitProject = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => {
    if (options.submitError) throw options.submitError;
    return {
    id: "conveyor-recovery", projectRunId: ownership.projectRunId, projectRunSlot: ownership.slot, status: "ADMISSION_PENDING",
  };
  });
  const scheduleProjectRun = vi.fn(async () => 1);
  const base = schedulingPrisma(tx, project as never, queuedRun);
  const prisma = {
    ...base,
    site: { findMany: vi.fn(async () => [recoverySite]) },
    vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => ({
      id: "candidate-recovery", siteId: "site-socialb", status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE,
      site: { id: "site-socialb", domain: "socialb.example", automationAllowed: true },
      contract: options.candidateContract ?? stagedRegistrationCandidate(),
    })) },
    siteAccountCredential: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === credential.id ? credential : null),
      findMany: vi.fn(async () => siteCredentials),
    },
    placementMutationIntent: {
      findFirst: vi.fn(async () => (options as any).unresolvedPlacementWrite ? { id: "unresolved-pw-1" } : null),
      findUnique: vi.fn(async () => ({
      id: "registration-mutation-1", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE",
      settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
      siteId: "site-socialb", runId: "platform-run-original", fulfillmentRef: "fulfillment:original",
      ...options.mutation,
    })) },
    placementConveyorAttempt: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({ siteId: "site-socialb", status: "TERMINAL", conveyor: { projectRun: { projectId: options.attemptProjectId ?? "project-1" } } })),
      findFirst: vi.fn(async () => options.runningSiteAttempt ? { id: "attempt-running" } : null),
    },
    platformAccount: { findFirst: vi.fn(async () => options.platformAccountOpen ? { id: "platform-account-open" } : null) },
    placementConveyor: { ...base.placementConveyor, findMany: vi.fn(async ({ where }: any = {}) => where?.policy ? (options.priorRecoveries ?? []) : [...(options.noOriginalConveyor ? [] : [originalConveyor]), ...(options.extraConveyors ?? [])]), findFirst: vi.fn(async ({ where }: any = {}) => where?.attempts ? (options.siteOpenRecovery ?? null) : (options.prior ?? null)) },
  };
  const service = serviceWith(prisma, {}, undefined, undefined, { submitProject, scheduleProjectRun });
  const resolver = { resolveConveyorRoute: vi.fn(async (input: { existingAccountReady?: boolean }) => ({
    route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", adapterEligibilityClass: "PARTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT",
    candidateId: "candidate-recovery", candidateRef: "adapter-candidate-draft:recovery", candidateHash: `sha256:${"c".repeat(64)}`,
    accountRouteKind: input.existingAccountReady && !options.hostileFreshRoute ? "EXISTING_CREDENTIAL" : "FRESH_REGISTRATION", semanticExecutorKind: "SEMANTIC_BROWSER",
    mailboxRequired: !input.existingAccountReady,
  })) };
  const advance = vi.fn(async () => ({ status: "EXECUTION_QUEUED" }));
  Object.assign(service, {
    adapterResolver: resolver,
    journeys: { advance },
    config: { get: vi.fn((key: string) => ({ VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true", VERIFLOW_BUILD_SHA: "d".repeat(40) } as Record<string, string>)[key]) },
  });
  return { service, prisma, tx, submitProject, resolver, advance };
}

function stagedRegistrationCandidate() {
  const action = (tool: "NAVIGATE" | "FILL" | "CLICK", derivedIntent: "NAVIGATION" | "NON_MUTATING_CONTROL" | "REGISTRATION_SUBMIT", valueRef: "EMAIL" | "PASSWORD" | null, semanticFamily: string, evidenceReferenceId: string) => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1", exactDomain: "socialb.example", state: "STATIC_VALIDATED", routability: "UNKNOWN",
    certification: "NOT_ELIGIBLE", planningMode: "STAGED", accountRoute: "ACCOUNT_REQUIRED",
    source: {
      acceptedEvidenceManifestId: "manifest-recovery", manifestHash: "a".repeat(64), snapshotHash: "b".repeat(64), aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-recovery", packageHash: "d".repeat(64) }], promptVersion: "accepted-evidence-vnext-candidate-v1", attemptOrdinal: 1,
    },
    entrypoints: { register: "https://socialb.example/register" },
    routes: { REGISTRATION: [
      action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTRATION", "ref-register"),
      action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-register-email"),
      action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-register-password"),
      action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION", "ref-register-submit"),
    ] },
    unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(stableSerialize({ ...body, candidateHash })).digest("hex")}`;
  const contract = { ...body, candidateRef, candidateHash };
  if (!parseVNextAdapterCandidateDraft(contract)) throw new Error("fixture candidate must be a valid staged registration candidate");
  return contract;
}


// =====================================================================================================================


describe("ProjectsService submitted-account recovery canary (author suite adapted per C6/C7)", () => {
  it("refuses an exact candidate canary fresh route over a submitted, unconfirmed historical credential (C7 main name ACCOUNT_PREDECESSOR_UNRESOLVED)", async () => {
    const project = schedulableProject();
    const queuedRun = run({ id: "run-candidate-stale", status: "queued" });
    const tx = lifecycleTx(project, run({ status: "completed" }), vi.fn(async () => queuedRun));
    const readySite = {
      ...site("site-stale"),
      status: "candidate",
      publicLinkClass: null,
      accountCredentials: [{
        id: "credential-stale", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-07-20T00:00:00.000Z"),
        secretRef: "secret-stale", writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT",
        mutationIntentId: "mutation-stale", runId: "old-run", intentId: "old-fulfillment",
        registrationPlanHash: "plan", registrationBindingHash: "binding", registrationOwnerIdentity: "owner",
        registrationLeaseId: "lease", registrationReceiptId: "receipt", emailAccountId: "mailbox-stale",
        emailAccount: { status: "active", secretRef: "mail-secret" },
      }],
      placementMutationIntents: [{ id: "mutation-stale", status: "SETTLED", reconciliationCode: "INDETERMINATE" }],
    };
    const submitProject = vi.fn();
    const prisma = {
      ...schedulingPrisma(tx, project, queuedRun),
      site: { findMany: vi.fn(async () => [readySite]) },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => ({
        id: "candidate-stale", siteId: readySite.id, status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE,
        site: { id: readySite.id, domain: readySite.domain, automationAllowed: true },
        contract: stagedRegistrationCandidate(),
      })) },
    };
    const resolver = { resolveConveyorRoute: vi.fn(async () => ({
      route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", adapterEligibilityClass: "PARTIAL",
      executorKind: "BOUNDED_ADAPTIVE_AGENT", candidateId: "candidate-stale", candidateRef: "adapter-candidate-draft:stale",
      candidateHash: `sha256:${"e".repeat(64)}`, accountRouteKind: "FRESH_REGISTRATION", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true,
    })) };
    const service = serviceWith(prisma, {}, undefined, undefined, { submitProject });
    Object.assign(service, {
      adapterResolver: resolver,
      config: { get: vi.fn((key: string) => ({ VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true", CAPTCHA_PROVIDER: "rucaptcha", RUCAPTCHA_API_KEY: "configured", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.01", VERIFLOW_BUILD_SHA: "d".repeat(40) } as Record<string, string>)[key]) },
    });

    await expect(service.startCandidateCanary(project.id, "operator-1", { siteId: readySite.id, candidateId: "candidate-stale", maxCaptchaSolves: 1 }))
      .rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(submitProject).not.toHaveBeenCalled();
  });

  it("admits the explicit recovery as EXISTING_CREDENTIAL with an ACCOUNT_ONLY marker, no registration or CAPTCHA authority", async () => {
    const fixture = recoveryFixture();

    const result = await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());

    expect(result).toMatchObject({ conveyorsCreated: 1, run: { id: "run-recovery" } });
    expect(fixture.submitProject).toHaveBeenCalledTimes(1);
    expect(fixture.submitProject).toHaveBeenCalledWith(
      expect.objectContaining({
        domains: ["socialb.example"], executionScope: "FULL_FLOW", allowedEffects: "LIVE",
        maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, maxTotalAttemptsPerDomain: 1,
        routeFence: expect.objectContaining({ requiredRoute: "UNKNOWN", candidateId: "candidate-recovery" }),
        existingAccounts: [expect.objectContaining({
          domain: "socialb.example", credentialId: "credential-submitted", credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginIdentifierRef: "EMAIL",
          placementHint: expect.objectContaining({ historicalEvidenceRef: expect.stringMatching(/^candidate-canary:[a-f0-9]{64}$/u), allowCurrentDiscovery: true }),
        })],
        accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" },
      }),
      "project-run:run-recovery:slot:0", "operator-1", { projectRunId: "run-recovery", slot: 0 },
      expect.objectContaining({ status: "READY" }),
    );
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: true, existingCredentialAccessKind: "SEMANTIC_BROWSER_LOGIN" }));
    expect(fixture.advance).not.toHaveBeenCalled();
    expect(JSON.stringify(fixture.submitProject.mock.calls)).not.toContain("mail-secret");
    expect(JSON.stringify(fixture.submitProject.mock.calls)).not.toContain("registration_provisioning_");
  });

  it("refuses a fresh canary on the same site without the explicit selector (both consumed and unconsumed)", async () => {
    const consumed = recoveryFixture();
    await expect(consumed.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" }))
      .rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    expect(consumed.submitProject).not.toHaveBeenCalled();

    const unconsumed = recoveryFixture({ noOriginalConveyor: true });
    await expect(unconsumed.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" }))
      .rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(unconsumed.submitProject).not.toHaveBeenCalled();
  });

  it("looks past only the original indeterminate attempt, not other consumption", async () => {
    const fixture = recoveryFixture({ originalPlatformRunId: "platform-run-unrelated" });

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest()))
      .rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it.each([
    ["another project", { attemptProjectId: "project-2" }, "ACCOUNT_RECOVERY_NOT_ADMITTED:PROJECT_LINEAGE_MISMATCH"],
    ["a confirmed credential", { credential: { status: "confirmed", confirmedAt: new Date("2026-09-30T10:00:00.000Z") } }, "ACCOUNT_RECOVERY_NOT_ADMITTED:CREDENTIAL_CONFIRMED"],
    ["a credential on another site", { credential: { siteId: "site-other" } }, "ACCOUNT_RECOVERY_NOT_ADMITTED:CREDENTIAL_SITE_MISMATCH"],
    ["a determinate registration intent", { mutation: { reconciliationCode: "EFFECT_ABSENT" } }, "ACCOUNT_RECOVERY_NOT_ADMITTED:INTENT_NOT_INDETERMINATE"],
    ["a running site attempt", { runningSiteAttempt: true }, "ACCOUNT_RECOVERY_NOT_ADMITTED:SITE_ATTEMPT_RUNNING"],
    ["a candidate that is not a staged browser account route", { candidateContract: { invalid: true } }, "ACCOUNT_RECOVERY_NOT_ADMITTED:CANDIDATE_NOT_STAGED_BROWSER_ACCOUNT_ROUTE"],
  ])("refuses a recovery for %s before creating any run", async (_label, overrides, code) => {
    const fixture = recoveryFixture(overrides as never);

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).rejects.toThrow(code);
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("returns the same run on a replay of the same recovery", async () => {
    const priorRun = run({ id: "run-prior-recovery", status: "manual_review" });
    const fixture = recoveryFixture({ prior: { id: "conveyor-prior", status: "COMPLETED", policy: { routeFence: { candidateId: "candidate-recovery" } }, projectRun: priorRun, attempts: [{ siteId: "site-socialb" }] } });

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest()))
      .resolves.toMatchObject({ run: { id: "run-prior-recovery" }, conveyorsCreated: 0, replayed: true, conveyorId: "conveyor-prior" });
    expect(fixture.prisma.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { projectRun: { projectId: "project-1" }, policy: { path: ["accountRecovery", "credentialId"], equals: "credential-submitted" } },
    }));
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("refuses a replay that names another candidate", async () => {
    const fixture = recoveryFixture({ prior: { id: "conveyor-prior", status: "COMPLETED", policy: { routeFence: { candidateId: "candidate-other" } }, projectRun: run(), attempts: [{ siteId: "site-socialb" }] } });

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:REPLAY_CONFLICT");
  });

  it.each([
    ["CAPTCHA authority", { maxCaptchaSolves: 1 }, "accountRecovery requires maxCaptchaSolves 0"],
    ["an unknown selector field", { accountRecovery: { credentialId: "credential-submitted", selector: "ACCOUNT_ONLY" } }, "Unsupported accountRecovery fields: selector"],
    ["an empty credential id", { accountRecovery: { credentialId: " " } }, "accountRecovery.credentialId must be one exact credential id"],
  ])("refuses a recovery request with %s", async (_label, overrides, message) => {
    const fixture = recoveryFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), ...overrides } as never)).rejects.toThrow(message);
  });

  // Served rows (projects-lifecycle.test.ts) of the same table that the port had left out: `mode` is a known field; only its two values are accepted.
  it.each([
    ["an unknown mode", { accountRecovery: { credentialId: "credential-submitted", mode: "ACTIVATE" } }, "accountRecovery.mode must be ACCOUNT_ONLY or ACTIVATION_ONLY"],
    ["an activation without a request key", { accountRecovery: { credentialId: "credential-submitted", mode: "ACTIVATION_ONLY" } }, "accountRecovery.requestKey is required for ACTIVATION_ONLY"],
  ])("refuses a recovery request with %s (served mode rows)", async (_label, overrides, message) => {
    const fixture = recoveryFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), ...overrides } as never)).rejects.toThrow(message);
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("accepts the served request shape accountRecovery {credentialId, mode: ACCOUNT_ONLY} end to end", async () => {
    const fixture = recoveryFixture();

    const result = await fixture.service.startCandidateCanary("project-1", "operator-1", {
      ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" },
    } as never);

    expect(result).toMatchObject({ conveyorsCreated: 1, run: { id: "run-recovery" } });
    expect(fixture.submitProject).toHaveBeenCalledTimes(1);
    expect(fixture.submitProject).toHaveBeenCalledWith(
      expect.objectContaining({
        maxRegistrationSubmissions: 0, maxCaptchaSolves: 0,
        accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" },
        existingAccounts: [expect.objectContaining({ credentialId: "credential-submitted", credentialAccessKind: "SEMANTIC_BROWSER_LOGIN" })],
      }),
      "project-run:run-recovery:slot:0", "operator-1", { projectRunId: "run-recovery", slot: 0 },
      expect.anything(),
    );
  });
});

describe("ProjectsService submitted-account recovery: replay, concurrency and consumption (fix round 3)", () => {
  const priorRecovery = (status: string, intents: Array<{ operation: string; status: string; dispatchedAt: Date | null }> = []) => ({ id: "conveyor-prior", attempts: [{ status, placementMutationIntents: intents }] });

  it("replays a keyed request only for its own key and identical fields", async () => {
    const keyed = { ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey: "recovery-key-0001" } };
    const prior = { id: "conveyor-prior", status: "COMPLETED", policy: { routeFence: { candidateId: "candidate-recovery" }, accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: "recovery-key-0001" }, projectRun: run({ id: "run-prior" }), attempts: [{ siteId: "site-socialb" }] };
    const fixture = recoveryFixture({ prior });

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed)).resolves.toMatchObject({ run: { id: "run-prior" }, replayed: true });
    expect(fixture.prisma.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { projectRun: { projectId: "project-1" }, policy: { path: ["accountRecoveryRequestKey"], equals: "recovery-key-0001" } } }));
    expect(fixture.submitProject).not.toHaveBeenCalled();

    const other = recoveryFixture({ prior: { ...prior, policy: { ...prior.policy, accountRecovery: { credentialId: "credential-other", mode: "ACCOUNT_ONLY" } } } });
    await expect(other.service.startCandidateCanary("project-1", "operator-1", keyed)).rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:REPLAY_CONFLICT");
  });

  it("admits a new key after a prior recovery that ended before any login dispatch, and stores the key", async () => {
    const fixture = recoveryFixture({ priorRecoveries: [priorRecovery("TERMINAL"), priorRecovery("TERMINAL", [{ operation: "LOGIN_SUBMIT", status: "CANCELLED", dispatchedAt: null }])] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey: "recovery-key-0002" } }))
      .resolves.toMatchObject({ conveyorsCreated: 1 });
    expect(fixture.submitProject).toHaveBeenCalledWith(expect.objectContaining({ accountRecoveryRequestKey: "recovery-key-0002", accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" } }), expect.anything(), expect.anything(), expect.anything(), expect.anything());
  });

  it.each([
    ["a non-terminal recovery of the credential", { priorRecoveries: [priorRecovery("RUNNING")] }, "ACCOUNT_RECOVERY_IN_PROGRESS"],
    ["a non-terminal recovery on the site", { siteOpenRecovery: { id: "conveyor-site" } }, "ACCOUNT_RECOVERY_IN_PROGRESS"],
    ["a prior recovery that dispatched its login", { priorRecoveries: [priorRecovery("TERMINAL", [{ operation: "LOGIN_SUBMIT", status: "SETTLED", dispatchedAt: new Date() }])] }, "ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED"],
  ])("refuses a new request beside %s before creating any run", async (_label, overrides, code) => {
    const fixture = recoveryFixture(overrides as never);
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey: "recovery-key-0003" } })).rejects.toThrow(code);
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });
});

describe("ProjectsService continuation after a confirmed recovery (project consumption)", () => {
  const confirmedAt = new Date("2026-09-30T17:00:00.000Z");
  const recoveryConveyor = (attempt: Record<string, unknown> = {}) => ({
    id: "conveyor-recovery", status: "COMPLETED", projectRunId: "run-recovery-done", projectRunSlot: 0, targetLinkId: "target-1",
    policy: { accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" } }, projectRun: { status: "manual_review" },
    attempts: [{
      id: "attempt-recovery", inputIndex: 0, attemptNumber: 1, siteId: "site-socialb", platformRunId: "platform-run-recovery",
      status: "TERMINAL", outcome: "ACCOUNT_PROVEN", blockerCode: "account-recovery:confirmed", verifiedPublic: false, accountProven: true,
      registrationSubmits: 0, placementWrites: 0, placementEvidenceId: null, startedAt: new Date("2026-09-30T16:55:00.000Z"),
      placementMutationIntents: [{ id: "login-mutation-1", status: "SETTLED", operation: "LOGIN_SUBMIT" }], platformRun: { events: [] },
      ...attempt,
    }],
  });
  const continuation = (overrides: Record<string, unknown> = {}) => recoveryFixture({
    credential: { status: "confirmed", confirmedAt }, extraConveyors: [recoveryConveyor()], loginEvidence: true, ...overrides,
  });
  const normalCanary = { siteId: "site-socialb", candidateId: "candidate-recovery" };

  it("admits a normal canary on the now-confirmed credential as EXISTING_CREDENTIAL; the recovery and the recovered attempt consume nothing", async () => {
    const fixture = continuation();

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", normalCanary)).resolves.toMatchObject({ conveyorsCreated: 1 });
    const input = fixture.submitProject.mock.calls[0]![0] as Record<string, any>;
    expect(input).toMatchObject({ maxRegistrationSubmissions: 0, targetLinkId: "target-1", existingAccounts: [expect.objectContaining({ credentialId: "credential-submitted", loginEntrypoint: "https://socialb.example/login" })] });
    expect(input).not.toHaveProperty("accountRecovery");
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: true }));
  });

  it("names the unresolved existing-account capability instead of routing a fresh registration over the confirmed account (C7 main name)", async () => {
    const fixture = continuation({ loginEvidence: false });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", normalCanary)).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:existing_account_capability_unresolved");
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it.each([
    ["a recovery attempt with a placement write", { placementWrites: 1 }],
    ["a recovery attempt with placement evidence", { placementEvidenceId: "evidence-1" }],
    ["a recovery attempt with a placement intent", { placementMutationIntents: [{ id: "placement-1", status: "RECONCILIATION_REQUIRED", operation: "PLACEMENT_WRITE" }] }],
  ])("keeps the site consumed for %s", async (_label, attempt) => {
    const fixture = continuation({ extraConveyors: [recoveryConveyor(attempt)] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", normalCanary)).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
  });

  it("keeps the original attempt consumed while the recovery did not prove the account", async () => {
    const fixture = continuation({ credential: { status: "confirmed", confirmedAt }, extraConveyors: [recoveryConveyor({ accountProven: false, outcome: "POLICY_BLOCKED" })] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", normalCanary)).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
  });
});
