import { VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectsService } from "./projects.service";
import { forecastProjectRouteCost } from "../platform/platform-provider-cost";
import { createHash } from "node:crypto";
import { stableSerialize } from "../platform/platform-domain";
import { mutationReconciliationReceiptRef } from "../platform/platform-mutation-admission";
import { parseVNextAdapterCandidateDraft } from "../platform/platform-vnext-adapter-candidate-contract";

/**
 * Item 11 (F1): an owner-authorized session-less activation (accountRecovery.mode ACTIVATION_ONLY) must reach the
 * conveyor as an ACTIVATION_ONLY marker naming the record's reservation lifecycle, never as an ACCOUNT_ONLY login.
 * Unit level: the conveyor (submitProject) is a double, and so is the preflight record match
 * (accountActivationAdmissionRefusal, whose real lineage match is proven on PostgreSQL in
 * account-activation-authorization.postgres.test.ts and project-account-activation-start.postgres.test.ts). Every
 * other module of the start path is real. ACCOUNT_ONLY requests use the real accountRecoveryPriorUseRefusal.
 */
const activationPreflight = vi.hoisted(() => ({ refusal: vi.fn(async (..._args: unknown[]): Promise<string | null> => null) }));
vi.mock("../platform/platform-conveyor.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("../platform/platform-conveyor.service")>();
  return { ...original, accountActivationAdmissionRefusal: activationPreflight.refusal };
});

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

const ACTIVATION_KEY = "activation-key-0001";
const LIFECYCLE = "lifecycle-expired-1";

function activationRequest(overrides: Record<string, unknown> = {}) {
  return { ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey: ACTIVATION_KEY, mode: "ACTIVATION_ONLY", ...overrides } };
}

/** recoveryFixture plus the owner's AccountActivationAuthorization record and the site row the preflight reads. */
function activationFixture(options: Parameters<typeof recoveryFixture>[0] & { record?: Record<string, unknown> | null } = {}) {
  const fixture = recoveryFixture(options);
  const record = options.record === null ? null : {
    credentialId: "credential-submitted", siteId: "site-socialb", projectId: "project-1", reservationLifecycleId: LIFECYCLE, ...options.record,
  };
  const findActivation = vi.fn(async () => record);
  Object.assign(fixture.prisma, {
    accountActivationAuthorization: { findUnique: findActivation },
    site: { ...fixture.prisma.site, findUnique: vi.fn(async () => ({ domain: "socialb.example" })) },
  });
  return { ...fixture, findActivation };
}

function submittedInput(fixture: { submitProject: { mock: { calls: unknown[][] } } }) {
  expect(fixture.submitProject.mock.calls).toHaveLength(1);
  return fixture.submitProject.mock.calls[0]![0] as Record<string, unknown>;
}

function policyLookups(fixture: { prisma: { placementConveyor: { findMany: { mock: { calls: unknown[][] } } } } }) {
  return fixture.prisma.placementConveyor.findMany.mock.calls.filter(([args]) => Boolean((args as { where?: { policy?: unknown } } | undefined)?.where?.policy));
}

describe("ProjectsService ACTIVATION_ONLY start reaches the conveyor as an activation (Item 11, F1)", () => {
  beforeEach(() => {
    activationPreflight.refusal.mockReset();
    activationPreflight.refusal.mockResolvedValue(null);
  });

  it("creates exactly one conveyor carrying the ACTIVATION_ONLY marker with the record's lifecycle and the request key; zero registration and CAPTCHA authority", async () => {
    const fixture = activationFixture();

    const result = await fixture.service.startCandidateCanary("project-1", "operator-1", activationRequest() as never);

    expect(result).toMatchObject({ conveyorsCreated: 1, run: { id: "run-recovery" } });
    const input = submittedInput(fixture);
    expect(input.accountRecovery).toEqual({ credentialId: "credential-submitted", mode: "ACTIVATION_ONLY", reservationLifecycleId: LIFECYCLE });
    expect(input.accountRecoveryRequestKey).toBe(ACTIVATION_KEY);
    expect(input).toMatchObject({
      domains: ["socialb.example"], executionScope: "FULL_FLOW", allowedEffects: "LIVE",
      maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, maxTotalAttemptsPerDomain: 1,
      routeFence: expect.objectContaining({ requiredRoute: "UNKNOWN", candidateId: "candidate-recovery" }),
      existingAccounts: [expect.objectContaining({ credentialId: "credential-submitted", credentialAccessKind: "SEMANTIC_BROWSER_LOGIN" })],
    });
    // The preflight matched exactly the owner's record: this credential, site, host, lifecycle and key on the running release.
    expect(fixture.findActivation).toHaveBeenCalledWith(expect.objectContaining({ where: { requestKey: ACTIVATION_KEY } }));
    expect(activationPreflight.refusal).toHaveBeenCalledTimes(1);
    expect(activationPreflight.refusal).toHaveBeenCalledWith(
      fixture.prisma, { credentialId: "credential-submitted", mode: "ACTIVATION_ONLY", reservationLifecycleId: LIFECYCLE }, "site-socialb", "socialb.example",
      expect.objectContaining({ requestKey: ACTIVATION_KEY, projectId: "project-1", releaseSha: "d".repeat(40) }),
    );
    // The login-recovery prior-use rule (ACCOUNT_ONLY) is not the activation's admission.
    expect(policyLookups(fixture)).toEqual([]);
    expect(fixture.advance).not.toHaveBeenCalled();
    expect(JSON.stringify(fixture.submitProject.mock.calls)).not.toContain("mail-secret");
  });

  it("returns the original run on a same-key identical replay (served shape) without re-admitting or creating anything", async () => {
    const prior = { id: "conveyor-activation", status: "RUNNING", projectRun: run({ id: "run-activation" }), attempts: [{ siteId: "site-socialb" }],
      policy: { routeFence: { candidateId: "candidate-recovery" }, accountRecovery: { credentialId: "credential-submitted", mode: "ACTIVATION_ONLY", reservationLifecycleId: LIFECYCLE },
        accountRecoveryRequestKey: ACTIVATION_KEY, accountActivationAuthorization: { id: "activation-1", releaseSha: "d".repeat(40) } } };
    const fixture = activationFixture({ prior });

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", activationRequest() as never)).resolves.toEqual({
      run: prior.projectRun, conveyorsCreated: 0, jobsCreated: 0, selected: [], rejected: [], canary: null, replayed: true, conveyorId: "conveyor-activation",
    });
    expect(fixture.prisma.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { projectRun: { projectId: "project-1" }, policy: { path: ["accountRecoveryRequestKey"], equals: ACTIVATION_KEY } } }));
    expect(fixture.findActivation).not.toHaveBeenCalled();
    expect(activationPreflight.refusal).not.toHaveBeenCalled();
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("never replays a key across modes, in both directions", async () => {
    const policy = (mode: string) => ({ routeFence: { candidateId: "candidate-recovery" }, accountRecoveryRequestKey: ACTIVATION_KEY,
      accountRecovery: mode === "ACTIVATION_ONLY" ? { credentialId: "credential-submitted", mode, reservationLifecycleId: LIFECYCLE } : { credentialId: "credential-submitted", mode } });
    const priorWith = (mode: string) => ({ id: "conveyor-prior", status: "COMPLETED", projectRun: run({ id: "run-prior" }), attempts: [{ siteId: "site-socialb" }], policy: policy(mode) });

    const activationOverLogin = activationFixture({ prior: priorWith("ACCOUNT_ONLY") });
    await expect(activationOverLogin.service.startCandidateCanary("project-1", "operator-1", activationRequest() as never)).rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:REPLAY_CONFLICT");
    expect(activationOverLogin.submitProject).not.toHaveBeenCalled();

    const loginOverActivation = activationFixture({ prior: priorWith("ACTIVATION_ONLY") });
    await expect(loginOverActivation.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey: ACTIVATION_KEY } }))
      .rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:REPLAY_CONFLICT");
    expect(loginOverActivation.submitProject).not.toHaveBeenCalled();
  });

  it.each([
    ["no record for the key", null],
    ["a record of another credential", { credentialId: "credential-other" }],
    ["a record of another site", { siteId: "site-other" }],
    ["a record of another project", { projectId: "project-2" }],
  ])("refuses ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED for %s before anything is created", async (_label, record) => {
    const fixture = activationFixture({ record: record as never });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", activationRequest() as never)).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    expect(activationPreflight.refusal).not.toHaveBeenCalled();
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("refuses with the conveyor preflight's code when the record does not match the current lineage, before anything is created", async () => {
    activationPreflight.refusal.mockResolvedValue("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    const fixture = activationFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", activationRequest() as never)).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("refuses ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED at admission when the lifecycle is missing (empty in the record), before any run", async () => {
    const fixture = activationFixture({ record: { reservationLifecycleId: "" } });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", activationRequest() as never)).rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it.each([
    ["the request key", { credentialId: "credential-submitted", requestKey: null, mode: "ACTIVATION_ONLY", reservationLifecycleId: LIFECYCLE }],
    ["the reservation lifecycle", { credentialId: "credential-submitted", requestKey: ACTIVATION_KEY, mode: "ACTIVATION_ONLY" }],
  ])("the canary admission itself refuses an ACTIVATION_ONLY selection without %s (ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED)", async (_label, accountRecovery) => {
    const fixture = activationFixture();
    const admit = (fixture.service as unknown as { assertCandidateCanaryAdmitted: (project: unknown, request: unknown) => Promise<unknown> }).assertCandidateCanaryAdmitted.bind(fixture.service);
    await expect(admit(schedulableProject({ status: "manual_review" }), { siteId: "site-socialb", candidateId: "candidate-recovery", maxCaptchaSolves: 0, accountRecovery }))
      .rejects.toThrow("ACCOUNT_ACTIVATION_AUTHORIZATION_REQUIRED");
    expect(fixture.resolver.resolveConveyorRoute).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("refuses a request-supplied reservationLifecycleId: the lifecycle comes only from the owner's record", async () => {
    const fixture = activationFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", activationRequest({ reservationLifecycleId: "lifecycle-other" }) as never))
      .rejects.toThrow("Unsupported accountRecovery fields: reservationLifecycleId");
    expect(fixture.findActivation).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it.each([
    ["a login e-mail confirmation", { loginEmailConfirmation: { mailboxId: "mailbox-1" } }],
    ["a login-proof authority kind", { authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF" }],
    ["a login-proof account reference", { accountRef: `account-ref:${"a".repeat(64)}` }],
    ["a submitted-account proof scope", { executionScope: "ACCOUNT_PROOF" }],
  ])("C1: refuses an ACTIVATION_ONLY request mixed with %s before anything is read or created", async (_label, extra) => {
    const fixture = activationFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...activationRequest(), ...extra } as never)).rejects.toThrow("ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE");
    expect(fixture.findActivation).not.toHaveBeenCalled();
    expect(fixture.prisma.placementConveyor.findFirst).not.toHaveBeenCalled();
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });
});

describe("ProjectsService ACCOUNT_ONLY recovery is unchanged by the activation port (Item 11, F1)", () => {
  beforeEach(() => {
    activationPreflight.refusal.mockReset();
    activationPreflight.refusal.mockResolvedValue(null);
  });

  it.each([
    ["keyless, mode omitted", { credentialId: "credential-submitted" }, undefined],
    ["keyed, mode omitted", { credentialId: "credential-submitted", requestKey: "recovery-key-0009" }, "recovery-key-0009"],
    ["keyed, explicit ACCOUNT_ONLY", { credentialId: "credential-submitted", requestKey: "recovery-key-0010", mode: "ACCOUNT_ONLY" }, "recovery-key-0010"],
  ])("%s: an ACCOUNT_ONLY marker with exactly {credentialId, mode}, no activation record read, the login prior-use rule applied", async (_label, accountRecovery, key) => {
    const fixture = activationFixture();

    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery } as never)).resolves.toMatchObject({ conveyorsCreated: 1 });

    const input = submittedInput(fixture);
    expect(input.accountRecovery).toEqual({ credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" });
    expect(input.accountRecoveryRequestKey).toBe(key);
    expect(input).toMatchObject({ maxRegistrationSubmissions: 0, maxCaptchaSolves: 0 });
    expect(fixture.findActivation).not.toHaveBeenCalled();
    expect(activationPreflight.refusal).not.toHaveBeenCalled();
    expect(policyLookups(fixture)).toHaveLength(1);
  });

  it("an ACCOUNT_ONLY request whose prior login dispatched still needs reauthorization (not an activation record)", async () => {
    const fixture = activationFixture({ priorRecoveries: [{ id: "conveyor-prior", attempts: [{ status: "TERMINAL", placementMutationIntents: [{ operation: "LOGIN_SUBMIT", status: "SETTLED", dispatchedAt: new Date() }] }] }] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey: "recovery-key-0011" } }))
      .rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    expect(fixture.findActivation).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Q15 (owner-delegated): NO new refusal. The exclusions between the recovery/activation lanes and the submitted-account PROOF
// custody lane already exist and are pinned here so they cannot be removed unnoticed:
//   - an account-proof INTAKE credential (writerId platform-account-proof-intake; runId, intentId and mutationIntentId all
//     null) can never be the subject of a recovery or an activation: INTENT_MISSING, before anything is created;
//   - a RUNNING attempt of ANY scope on the site (an ACCOUNT_PROOF run included) blocks both recovery modes, and an unfinished
//     PlatformAccount of the credential's own run blocks them too;
//   - a credential that a proof already confirmed is refused CREDENTIAL_CONFIRMED.
// The other direction (a proof refused while a recovery attempt is RUNNING) is pinned in platform-account-proof.test.ts.
// ---------------------------------------------------------------------------------------------------------------------
describe("Q15: recovery and activation starts stay excluded from the account-proof custody lane (no new refusal)", () => {
  beforeEach(() => {
    activationPreflight.refusal.mockReset();
    activationPreflight.refusal.mockResolvedValue(null);
  });

  // What platform-account-proof-authority.ts installs: no run, fulfillment or mutation lineage, a different writer.
  const INTAKE_CREDENTIAL = { writerId: "platform-account-proof-intake", runId: null, intentId: null, mutationIntentId: null };
  const MODES = [
    ["ACCOUNT_ONLY", () => ({ ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey: "recovery-key-q15", mode: "ACCOUNT_ONLY" } })],
    ["ACTIVATION_ONLY", () => activationRequest()],
  ] as const;

  const nothingCreated = (fixture: ReturnType<typeof activationFixture>) => {
    expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
    expect(fixture.submitProject).not.toHaveBeenCalled();
    expect(fixture.tx.projectRun.update).not.toHaveBeenCalled();
    // (The ACTIVATION_ONLY record preflight reads run before eligibility; they create nothing, so they are not asserted here.)
  };

  it.each(MODES)("%s on an account-proof intake credential is refused ACCOUNT_RECOVERY_NOT_ADMITTED:INTENT_MISSING and creates nothing", async (_mode, request) => {
    const fixture = activationFixture({ credential: INTAKE_CREDENTIAL });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", request() as never)).rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:INTENT_MISSING");
    nothingCreated(fixture);
  });

  it.each(MODES)("%s control: the same fixture with the credential's real registration lineage is admitted (so the refusal above is the lineage, not the fixture)", async (mode, request) => {
    const fixture = activationFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", request() as never)).resolves.toMatchObject({ conveyorsCreated: 1 });
    expect(submittedInput(fixture).accountRecovery).toMatchObject({ credentialId: "credential-submitted", mode });
  });

  it.each(MODES)("%s while a RUNNING attempt (any scope, so an ACCOUNT_PROOF run too) holds the site is refused SITE_ATTEMPT_RUNNING", async (_mode, request) => {
    const fixture = activationFixture({ runningSiteAttempt: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", request() as never)).rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:SITE_ATTEMPT_RUNNING");
    // The guard is NOT narrowed to recovery attempts: it reads every RUNNING attempt of the site.
    expect(fixture.prisma.placementConveyorAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteId: "site-socialb", status: "RUNNING" } }));
    nothingCreated(fixture);
  });

  it.each(MODES)("%s while the credential's own platform run is unfinished (an open account-proof or recovery account) is refused PLATFORM_ACCOUNT_UNFINISHED", async (_mode, request) => {
    const fixture = activationFixture({ platformAccountOpen: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", request() as never)).rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:PLATFORM_ACCOUNT_UNFINISHED");
    expect(fixture.prisma.platformAccount.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteAccountCredentialId: "credential-submitted", run: { finishedAt: null } } }));
    nothingCreated(fixture);
  });

  it.each(MODES)("%s on a credential that an account proof already confirmed is refused CREDENTIAL_CONFIRMED (sequential use resolves itself)", async (_mode, request) => {
    const fixture = activationFixture({ credential: { status: "confirmed", confirmedAt: new Date("2026-10-19T00:00:00.000Z") } });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", request() as never)).rejects.toThrow("ACCOUNT_RECOVERY_NOT_ADMITTED:CREDENTIAL_CONFIRMED");
    nothingCreated(fixture);
  });
});
