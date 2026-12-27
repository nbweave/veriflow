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
// Independent adversarial regression for the submitted-account recovery contract (C1, C2, C3, C7, C9, C10) at the
// project service layer. Everything above is a copy of this package's local test fixtures (with small, marked
// extensions); no author test file is edited.
// =====================================================================================================================
const SECRET_REF = `registration_provisioning_${"a".repeat(24)}`;
const MAIL_SECRET = "mail-secret";
const CODE = (suffix: string) => `ACCOUNT_RECOVERY_NOT_ADMITTED:${suffix}`;
const confirmedCredential = (base: Record<string, unknown>, id = "credential-confirmed") => ({ ...base, id, status: "confirmed", confirmedAt: new Date("2026-09-01T00:00:00.000Z"), runId: "run-confirmed", intentId: "fulfillment:confirmed", mutationIntentId: "registration-confirmed" });
const untouched = (fixture: ReturnType<typeof recoveryFixture>) => {
  expect(fixture.tx.projectRun.create).not.toHaveBeenCalled();
  expect(fixture.submitProject).not.toHaveBeenCalled();
};

describe("C1 nothing is auto-selected: a submitted-indeterminate site is refused without the selector", () => {
  it.each<[string, (kit: any) => any[], string, boolean]>([
    ["only the submitted credential", ({ credential }) => [credential], "CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED", true],
    ["the credential beside empty LEGACY allocations and an invalid row", ({ credential, legacy, invalid }) => [credential, legacy("l1"), legacy("l2"), invalid], "CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED", true],
    ["the credential beside TWO confirmed accounts", ({ credential }) => [confirmedCredential(credential, "confirmed-a"), confirmedCredential(credential, "confirmed-b"), credential], "CANDIDATE_CANARY_NOT_ADMITTED:existing_account_capability_unresolved", false],
  ])("refuses a canary for %s and starts nothing", async (_label, siteCredentials, expectedMessage, resolvesRouteFirst) => {
    const fixture = recoveryFixture({ siteCredentials, loginEvidence: true, noOriginalConveyor: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" }))
      .rejects.toThrow(expectedMessage);
    untouched(fixture);
    if (!resolvesRouteFirst) expect(fixture.resolver.resolveConveyorRoute).not.toHaveBeenCalled();
  });

  it("an explicit selector on a fresh site (no such credential) is refused, never turned into a fresh registration", async () => {
    const fixture = recoveryFixture({ siteCredentials: () => [], noOriginalConveyor: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery: { credentialId: "credential-none" } })).rejects.toThrow(CODE("CREDENTIAL_NOT_FOUND"));
    untouched(fixture);
  });
});

describe("C2 server-side eligibility at the service: one refusal per condition, before any run exists", () => {
  it("control: the baseline recovery is admitted", async () => {
    const fixture = recoveryFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).resolves.toMatchObject({ conveyorsCreated: 1 });
  });

  it.each<[string, Parameters<typeof recoveryFixture>[0], string, Record<string, unknown>?]>([
    ["a wrong credential id", {}, "CREDENTIAL_NOT_FOUND", { accountRecovery: { credentialId: "credential-wrong" } }],
    ["a credential on another site", { credential: { siteId: "site-other" } }, "CREDENTIAL_SITE_MISMATCH"],
    ["LEGACY sourceLane", { credential: { sourceLane: "LEGACY" } }, "CREDENTIAL_LANE_NOT_VNEXT"],
    ["status confirmed", { credential: { status: "confirmed" } }, "CREDENTIAL_CONFIRMED"],
    ["status invalid", { credential: { status: "invalid" } }, "CREDENTIAL_INVALID"],
    ["status allocated", { credential: { status: "allocated" } }, "CREDENTIAL_NOT_SUBMITTED"],
    ["confirmedAt set", { credential: { confirmedAt: new Date("2026-09-30T10:00:00.000Z") } }, "CREDENTIAL_CONFIRMED"],
    ["no firstSubmittedAt", { credential: { firstSubmittedAt: null } }, "CREDENTIAL_SUBMISSION_MISSING"],
    ["no secretRef", { credential: { secretRef: null } }, "CREDENTIAL_SECRET_MISSING"],
    ["an unrecoverable credential (registration binding gone)", { credential: { registrationBindingHash: null } }, "CREDENTIAL_NOT_RECOVERABLE"],
    ["a REGISTRATION_SUBMIT intent with EFFECT_ABSENT", { mutation: { reconciliationCode: "EFFECT_ABSENT" } }, "INTENT_NOT_INDETERMINATE"],
    ["a REGISTRATION_SUBMIT intent with REGISTRATION_COMPLETED", { mutation: { reconciliationCode: "REGISTRATION_COMPLETED" } }, "INTENT_NOT_INDETERMINATE"],
    ["a REGISTRATION_SUBMIT intent not yet settled", { mutation: { status: "RECONCILIATION_REQUIRED" } }, "INTENT_NOT_INDETERMINATE"],
    ["a non-canonical settlement receipt", { mutation: { settlementReceiptRef: `settlement:${"0".repeat(64)}` } }, "INTENT_RECEIPT_MISMATCH"],
    ["no settlement receipt", { mutation: { settlementReceiptRef: null } }, "INTENT_RECEIPT_MISMATCH"],
    ["an intent with another runId", { mutation: { runId: "platform-run-other" } }, "INTENT_LINEAGE_MISMATCH"],
    ["an intent with another fulfillmentRef", { mutation: { fulfillmentRef: "fulfillment:other" } }, "INTENT_LINEAGE_MISMATCH"],
    ["an intent on another site", { mutation: { siteId: "site-other" } }, "INTENT_LINEAGE_MISMATCH"],
    ["a LOGIN_SUBMIT intent", { mutation: { operation: "LOGIN_SUBMIT" } }, "INTENT_NOT_REGISTRATION"],
    ["another intent id than the credential's", { mutation: { id: "registration-mutation-2" } }, "INTENT_MISSING"],
    ["an original run from a different project", { attemptProjectId: "project-2" }, "PROJECT_LINEAGE_MISMATCH"],
    ["a second active credential on the site", { siteCredentials: ({ credential }) => [credential, { ...credential, id: "credential-second" }] }, "SITE_CREDENTIAL_CONFLICT"],
    ["a RUNNING attempt on the site", { runningSiteAttempt: true }, "SITE_ATTEMPT_RUNNING"],
    ["an unfinished platform account", { platformAccountOpen: true }, "PLATFORM_ACCOUNT_UNFINISHED"],
  ])("refuses %s", async (_label, options, code, requestOverrides) => {
    const fixture = recoveryFixture(options);
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), ...requestOverrides } as never)).rejects.toThrow(CODE(code));
    untouched(fixture);
    expect(fixture.prisma.placementConveyor.findFirst).toHaveBeenCalled();
  });

  it("scopes each evidence query to the selected credential and site", async () => {
    const fixture = recoveryFixture();
    await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    expect(fixture.prisma.siteAccountCredential.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "credential-submitted" } }));
    expect(fixture.prisma.siteAccountCredential.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { siteId: "site-socialb" } }));
    expect(fixture.prisma.placementMutationIntent.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "registration-mutation-1" } }));
    expect(fixture.prisma.placementConveyorAttempt.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { platformRunId: "platform-run-original" } }));
    expect(fixture.prisma.placementConveyorAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteId: "site-socialb", status: "RUNNING" } }));
    expect(fixture.prisma.platformAccount.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { siteAccountCredentialId: "credential-submitted", run: { finishedAt: null } } }));
  });

  it("normalizes the selector strictly", async () => {
    for (const [accountRecovery, message] of [
      [null, "accountRecovery must be an object"], [[], "accountRecovery must be an object"], ["credential-submitted", "accountRecovery must be an object"],
      [{}, "accountRecovery.credentialId must be one exact credential id"], [{ credentialId: 5 }, "accountRecovery.credentialId must be one exact credential id"],
      [{ credentialId: "a\nb" }, "accountRecovery.credentialId must be one exact credential id"], [{ credentialId: "a\0b" }, "accountRecovery.credentialId must be one exact credential id"],
      [{ credentialId: "c".repeat(201) }, "accountRecovery.credentialId must be one exact credential id"],
      [{ credentialId: "credential-submitted", placement: true }, "Unsupported accountRecovery fields: placement"],
    ] as const) {
      const fixture = recoveryFixture();
      await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery } as never), JSON.stringify(accountRecovery)).rejects.toThrow(message);
      untouched(fixture);
    }
  });

  it("trims the selector, so the exact credential is still the one checked", async () => {
    const fixture = recoveryFixture();
    await fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery: { credentialId: "  credential-submitted  " } });
    expect(fixture.prisma.siteAccountCredential.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "credential-submitted" } }));
  });
});

describe("C3 the recovery route is EXISTING_CREDENTIAL for exactly that credential, and never REGISTER", () => {
  it("refuses when a hostile resolver keeps returning a FRESH_REGISTRATION route for the recovery", async () => {
    const fixture = recoveryFixture({ hostileFreshRoute: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).rejects.toThrow(CODE("ROUTE_NOT_EXISTING_CREDENTIAL"));
    expect(fixture.submitProject).not.toHaveBeenCalled();
  });

  it("hands the conveyor zero registration and CAPTCHA authority, the exact credential and the marker, and nothing else", async () => {
    const fixture = recoveryFixture();
    await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    const input = fixture.submitProject.mock.calls[0]![0] as any;
    expect(input).toMatchObject({ maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" } });
    expect(input.existingAccounts).toHaveLength(1);
    expect(input.existingAccounts[0].credentialId).toBe("credential-submitted");
    expect(input).not.toHaveProperty("approvedPlacement");
    expect(fixture.advance).not.toHaveBeenCalled();
  });

  it("refuses a recovery for a candidate that is not a staged browser account route", async () => {
    for (const candidateContract of [{ invalid: true }, { schemaVersion: "vnext-adapter-candidate-draft/v1" }, []]) {
      const fixture = recoveryFixture({ candidateContract });
      await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).rejects.toThrow(CODE("CANDIDATE_NOT_STAGED_BROWSER_ACCOUNT_ROUTE"));
      untouched(fixture);
    }
  });
});

describe("C7 one recovery at a time: replay", () => {
  const prior = (overrides: Record<string, unknown> = {}) => ({ id: "conveyor-prior", status: "COMPLETED", policy: { routeFence: { candidateId: "candidate-recovery" } }, projectRun: run({ id: "run-prior" }), attempts: [{ siteId: "site-socialb" }], ...overrides });

  it("returns the same run for a replayed request without creating a run, conveyor or journey", async () => {
    const fixture = recoveryFixture({ prior: prior() });
    const first = await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    const second = await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    expect(first).toMatchObject({ run: { id: "run-prior" }, replayed: true, conveyorsCreated: 0, jobsCreated: 0 });
    expect(second).toEqual(first);
    untouched(fixture);
    expect(fixture.advance).not.toHaveBeenCalled();
  });

  it("scopes the replay lookup to this project and this credential", async () => {
    const fixture = recoveryFixture({ prior: prior() });
    await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    expect(fixture.prisma.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { projectRun: { projectId: "project-1" }, policy: { path: ["accountRecovery", "credentialId"], equals: "credential-submitted" } } }));
  });

  it("refuses a replay against another site instead of returning the old run", async () => {
    const fixture = recoveryFixture({ prior: prior({ attempts: [{ siteId: "site-other" }] }) });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).rejects.toThrow(CODE("REPLAY_CONFLICT"));
  });

  it("refuses a replay that names no recorded candidate", async () => {
    const fixture = recoveryFixture({ prior: prior({ policy: {} }) });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).rejects.toThrow(CODE("REPLAY_CONFLICT"));
  });

  it("does not treat a recovery-less canary request as a replay", async () => {
    const fixture = recoveryFixture({ prior: prior(), siteCredentials: () => [], noOriginalConveyor: true });
    const result = await fixture.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" });
    expect(result).not.toHaveProperty("replayed");
    expect(fixture.prisma.placementConveyor.findFirst).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ policy: expect.anything() }) }));
  });
});

describe("C9 a submitted-indeterminate credential blocks fresh registration on every path; everything else is unchanged", () => {
  it("an existing confirmed-account canary is unchanged: the confirmed credential, no marker, registration authority 0", async () => {
    const fixture = recoveryFixture({ siteCredentials: ({ credential }) => [confirmedCredential(credential)], loginEvidence: true, noOriginalConveyor: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" })).resolves.toMatchObject({ conveyorsCreated: 1 });
    const input = fixture.submitProject.mock.calls[0]![0] as any;
    expect(input).not.toHaveProperty("accountRecovery");
    expect(input.existingAccounts).toEqual([expect.objectContaining({ credentialId: "credential-confirmed" })]);
    expect(input.maxRegistrationSubmissions).toBe(0);
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: true }));
    expect(fixture.advance).toHaveBeenCalled();
  });

  it.each<[string, (kit: any) => any[]]>([
    ["a site with no credentials", () => []],
    ["empty LEGACY allocations alone", ({ legacy }) => [legacy("l1"), legacy("l2")]],
    ["an invalid VNEXT row alone", ({ invalid }) => [invalid]],
    ["empty LEGACY allocations beside an invalid VNEXT row", ({ legacy, invalid }) => [legacy("l1"), invalid, legacy("l2")]],
  ])("a fresh canary on %s is unchanged: fresh route, no existing account, no marker", async (_label, siteCredentials) => {
    const fixture = recoveryFixture({ siteCredentials, noOriginalConveyor: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" })).resolves.toMatchObject({ conveyorsCreated: 1 });
    const input = fixture.submitProject.mock.calls[0]![0] as any;
    expect(input).not.toHaveProperty("accountRecovery");
    expect(input).not.toHaveProperty("existingAccounts");
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: false }));
  });

  it("the project-run canary path (start with a canary envelope) refuses the site", async () => {
    const activeFixture = recoveryFixture({ noOriginalConveyor: true, siteOverrides: { status: "active", publicLinkClass: "strict_dofollow" } } as never);
    activeFixture.resolver.resolveConveyorRoute.mockResolvedValue({
      route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE",
      adapterVersionId: "adapter-version-ready", accountRouteKind: "FRESH_REGISTRATION",
      executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true,
    } as never);
    await expect(activeFixture.service.start("project-1", "operator-1", { canary: { domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" } } as never))
      .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    untouched(activeFixture);

    const consumedFixture = recoveryFixture({ siteOverrides: { status: "active", publicLinkClass: "strict_dofollow" } } as never);
    await expect(consumedFixture.service.start("project-1", "operator-1", { canary: { domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" } } as never))
      .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:already_used_in_project");
    untouched(consumedFixture);
  });

  it("the ordinary project run (start without an envelope) selects no conveyor for the site", async () => {
    const fixture = recoveryFixture();
    await fixture.service.start("project-1", "operator-1").catch(() => undefined);
    expect(fixture.submitProject).not.toHaveBeenCalled();
    expect(fixture.resolver.resolveConveyorRoute).not.toHaveBeenCalledWith(expect.objectContaining({ siteId: "site-socialb", existingAccountReady: false }));
  });
});

describe("C10 no secret value in any refusal", () => {
  it("keeps the secret ref, the mail secret and the address out of every thrown message", async () => {
    const cases: Array<Parameters<typeof recoveryFixture>[0]> = [
      { credential: { siteId: "site-other" } }, { credential: { secretRef: null } }, { mutation: { settlementReceiptRef: SECRET_REF } },
      { attemptProjectId: "project-2" }, { runningSiteAttempt: true }, { platformAccountOpen: true }, { candidateContract: { invalid: true } },
    ];
    const messages: string[] = [];
    for (const options of cases) {
      const fixture = recoveryFixture({ ...options, credential: { emailAccount: { status: "used", secretRef: MAIL_SECRET, email: "leak@socialb.example" }, ...(options?.credential ?? {}) } });
      try { await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest()); } catch (error) { messages.push((error as Error).message); }
    }
    expect(messages).toHaveLength(cases.length);
    for (const message of messages) {
      expect(message).toMatch(/^ACCOUNT_RECOVERY_NOT_ADMITTED:[A-Z_]+$/u);
      for (const secret of [SECRET_REF, MAIL_SECRET, "leak@socialb.example", "registration_provisioning_"]) expect(message).not.toContain(secret);
    }
  });

  it("keeps the secret ref, the mail secret and the address out of the conveyor submission", async () => {
    const fixture = recoveryFixture({ credential: { emailAccount: { status: "used", secretRef: MAIL_SECRET, email: "leak@socialb.example" } } });
    await fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    const text = JSON.stringify(fixture.submitProject.mock.calls);
    for (const secret of [SECRET_REF, MAIL_SECRET, "leak@socialb.example", "registration_provisioning_"]) expect(text).not.toContain(secret);
  });
});

// =====================================================================================================================
// Round 3: T (socialb shape), D1 n/a here, D2 (request key, concurrency, consumption), D3 (narrowed block), and
// CONSUMPTION (what a recovery attempt does and does not consume).
// =====================================================================================================================
const INDETERMINATE_INTENT = { id: "registration-mutation-1", status: "SETTLED", reconciliationCode: "INDETERMINATE" };
const invalidWithLineage = (credential: any) => ({
  ...credential, id: "credential-invalid-lineage", status: "invalid", firstSubmittedAt: null, mutationIntentId: "registration-mutation-0",
  runId: "platform-run-0", intentId: "fulfillment:0", registrationLeaseId: "lease-0", registrationReceiptId: "receipt-0",
});
const socialbShape = ({ credential, legacy }: any) => [legacy("legacy-1"), legacy("legacy-2"), invalidWithLineage(credential), credential];
const keyed = (requestKey: string | undefined, credentialId = "credential-submitted") => ({ ...recoveryRequest(), accountRecovery: { credentialId, ...(requestKey === undefined ? {} : { requestKey }) } });

describe("T the exact socialb shape is admitted; genuine competitors still refuse", () => {
  it("admits two empty LEGACY allocations + an invalid VNEXT row with run/intent/lease lineage and no submission + the selected row", async () => {
    const fixture = recoveryFixture({ siteCredentials: socialbShape, siteIntents: [INDETERMINATE_INTENT] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).resolves.toMatchObject({ conveyorsCreated: 1 });
    const input = fixture.submitProject.mock.calls[0]![0] as any;
    expect(input.existingAccounts).toEqual([expect.objectContaining({ credentialId: "credential-submitted" })]);
    expect(input).toMatchObject({ maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" } });
  });

  it.each<[string, (kit: any) => any[]]>([
    ["rows in reverse order", (kit) => [...socialbShape(kit)].reverse()],
    ["an extra empty LEGACY allocation", (kit) => [kit.legacy("legacy-3"), ...socialbShape(kit)]],
    ["an extra invalid row that also carries a submission", (kit) => [...socialbShape(kit), { ...invalidWithLineage(kit.credential), id: "credential-invalid-2", firstSubmittedAt: new Date("2026-09-01T00:00:00.000Z") }]],
    ["no invalid lineage row at all", ({ credential, legacy }) => [legacy("legacy-1"), credential]],
    ["the selected row on the registration lease past expiry (lease is not an eligibility input)", ({ credential, legacy }) => [legacy("legacy-1"), { ...credential, registrationLeaseId: "lease-active-but-expired" }]],
  ])("still admits the shape with %s", async (_label, siteCredentials) => {
    const fixture = recoveryFixture({ siteCredentials, siteIntents: [INDETERMINATE_INTENT] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).resolves.toMatchObject({ conveyorsCreated: 1 });
  });

  it.each<[string, (kit: any) => any[]]>([
    ["a LEGACY row with a run", ({ credential, legacy }) => [{ ...legacy("legacy-run"), runId: "platform-run-x" }, credential]],
    ["a LEGACY row with a mutation intent", ({ credential, legacy }) => [{ ...legacy("legacy-intent"), mutationIntentId: "m-x" }, credential]],
    ["a LEGACY row that was submitted", ({ credential, legacy }) => [{ ...legacy("legacy-submitted"), status: "submitted", firstSubmittedAt: new Date("2026-09-01T00:00:00.000Z") }, credential]],
    ["a LEGACY row holding a registration lease", ({ credential, legacy }) => [{ ...legacy("legacy-lease"), registrationLeaseId: "lease-x" }, credential]],
    ["a second submitted row", ({ credential }) => [credential, { ...credential, id: "credential-second" }]],
    ["a confirmed row", ({ credential }) => [confirmedCredential(credential), credential]],
    ["a confirmed row beside the whole shape", (kit) => [...socialbShape(kit), confirmedCredential(kit.credential)]],
  ])("still refuses %s with SITE_CREDENTIAL_CONFLICT", async (_label, siteCredentials) => {
    const fixture = recoveryFixture({ siteCredentials, siteIntents: [INDETERMINATE_INTENT] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest())).rejects.toThrow(CODE("SITE_CREDENTIAL_CONFLICT"));
    untouched(fixture);
  });

  it("without the selector the shape is refused, and the invalid lineage row is never selectable", async () => {
    const fixture = recoveryFixture({ siteCredentials: socialbShape, siteIntents: [INDETERMINATE_INTENT], noOriginalConveyor: true });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" })).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed(undefined, "credential-invalid-lineage"))).rejects.toThrow();
    untouched(fixture);
  });
});

describe("D3 the narrowed block at the canary, including every intent-data-missing variant", () => {
  const plain = { siteId: "site-socialb", candidateId: "candidate-recovery" };
  const canary = (options: Parameters<typeof recoveryFixture>[0]) => { const fixture = recoveryFixture({ noOriginalConveyor: true, ...options }); return { fixture, run: () => fixture.service.startCandidateCanary("project-1", "operator-1", plain) }; };

  it.each<[string, Parameters<typeof recoveryFixture>[0]]>([
    ["intents loaded as SETTLED/INDETERMINATE", { siteCredentials: ({ credential }) => [credential], siteIntents: [INDETERMINATE_INTENT] }],
    ["intents not supplied at all", { siteCredentials: ({ credential }) => [credential] }],
    ["an empty intent list", { siteCredentials: ({ credential }) => [credential], siteIntents: [] }],
    ["an unmatched intent id", { siteCredentials: ({ credential }) => [credential], siteIntents: [{ id: "other", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }] }],
    ["a matched intent with no status", { siteCredentials: ({ credential }) => [credential], siteIntents: [{ id: "registration-mutation-1" }] }],
    ["a matched SETTLED intent with no reconciliation code", { siteCredentials: ({ credential }) => [credential], siteIntents: [{ id: "registration-mutation-1", status: "SETTLED" }] }],
    ["a credential without a mutationIntentId", { siteCredentials: ({ credential }) => [{ ...credential, mutationIntentId: null }], siteIntents: [INDETERMINATE_INTENT] }],
  ])("refuses the canary (no fresh route admitted, nothing started) for a submitted VNEXT credential with %s", async (_label, options) => {
    const { fixture, run } = canary(options);
    await expect(run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    untouched(fixture);
  });

  it("keeps the pre-patch behaviour for a VNEXT invalid row with a historical first submission: admitted without explicit ceiling", async () => {
    const { fixture, run } = canary({ siteCredentials: ({ credential }) => [{ ...credential, status: "invalid" }] });
    await expect(run()).resolves.toMatchObject({ conveyorsCreated: 1 });
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalled();
  });

  it.each<[string, Parameters<typeof recoveryFixture>[0]]>([
    ["a submitted VNEXT row with a loaded REGISTRATION_COMPLETED intent", { siteCredentials: ({ credential }) => [credential], siteIntents: [{ id: "registration-mutation-1", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }] }],
    ["a submitted VNEXT row with a loaded EFFECT_ABSENT intent", { siteCredentials: ({ credential }) => [credential], siteIntents: [{ id: "registration-mutation-1", status: "SETTLED", reconciliationCode: "EFFECT_ABSENT" }] }],
    ["a submitted LEGACY row (intents missing)", { siteCredentials: ({ credential }) => [{ ...credential, sourceLane: "LEGACY" }] }],
    ["a VNEXT allocated row with a first submission (intents missing)", { siteCredentials: ({ credential }) => [{ ...credential, status: "allocated" }] }],
  ])("EQUIVALENT_STRICTER_GUARD on eca0552 for %s: omitted ceiling refuses with ACCOUNT_PREDECESSOR_UNRESOLVED (never submitted_account_recovery_required), explicit ceiling 1 admits", async (_label, options) => {
    const omitted = canary(options);
    await expect(omitted.run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    untouched(omitted.fixture);

    const explicit = recoveryFixture({ noOriginalConveyor: true, ...options });
    await expect(explicit.service.startCandidateCanary("project-1", "operator-1", { ...plain, maxRegistrationSubmissions: 1 })).resolves.toMatchObject({ conveyorsCreated: 1 });
  });

  it("a site that carries a submitted-indeterminate credential is refused on the project-run path too, also when intents are missing", async () => {
    for (const siteIntents of [[INDETERMINATE_INTENT], []]) {
      const fixture = recoveryFixture({ noOriginalConveyor: true, siteIntents, siteOverrides: { status: "active", publicLinkClass: "strict_dofollow" } } as never);
      fixture.resolver.resolveConveyorRoute.mockResolvedValue({
        route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE",
        adapterVersionId: "adapter-version-ready", accountRouteKind: "FRESH_REGISTRATION",
        executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true,
      } as never);
      await expect(fixture.service.start("project-1", "operator-1", { canary: { domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" } } as never))
        .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
      untouched(fixture);
    }
  });
});

describe("D2 replay is keyed by accountRecovery.requestKey", () => {
  const prior = (overrides: Record<string, unknown> = {}) => ({ id: "conveyor-prior", status: "COMPLETED", policy: { routeFence: { candidateId: "candidate-recovery" }, accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: "recovery-key-0001" }, projectRun: run({ id: "run-prior" }), attempts: [{ siteId: "site-socialb" }], ...overrides });

  it("replays exactly the keyed run, looked up by the stored request key within this project", async () => {
    const fixture = recoveryFixture({ prior: prior() });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0001"))).resolves.toMatchObject({ run: { id: "run-prior" }, replayed: true, conveyorId: "conveyor-prior", conveyorsCreated: 0 });
    expect(fixture.prisma.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { projectRun: { projectId: "project-1" }, policy: { path: ["accountRecoveryRequestKey"], equals: "recovery-key-0001" } } }));
    untouched(fixture);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a changed candidate", { candidateId: "candidate-other" }],
    ["a changed site", { siteId: "site-other" }],
    ["a changed credential", { accountRecovery: { credentialId: "credential-other", requestKey: "recovery-key-0001" } }],
  ])("refuses a replay with the same request key but %s (REPLAY_CONFLICT), never returning the old run", async (_label, change) => {
    const fixture = recoveryFixture({ prior: prior() });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...keyed("recovery-key-0001"), ...change } as never)).rejects.toThrow(CODE("REPLAY_CONFLICT"));
    untouched(fixture);
  });

  it("a keyless request stays bound to the credential's first recovery (looked up by credential, oldest first)", async () => {
    const fixture = recoveryFixture({ prior: prior() });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed(undefined))).resolves.toMatchObject({ run: { id: "run-prior" }, replayed: true });
    expect(fixture.prisma.placementConveyor.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { projectRun: { projectId: "project-1" }, policy: { path: ["accountRecovery", "credentialId"], equals: "credential-submitted" } }, orderBy: { createdAt: "asc" } }));
  });

  it("a NEW key is not a replay: it goes through admission and passes the key to the conveyor", async () => {
    const fixture = recoveryFixture();
    await fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0002"));
    expect((fixture.submitProject.mock.calls[0]![0] as any)).toMatchObject({ accountRecovery: { credentialId: "credential-submitted" }, accountRecoveryRequestKey: "recovery-key-0002" });
  });

  it("a keyless admission passes no request key", async () => {
    const fixture = recoveryFixture();
    await fixture.service.startCandidateCanary("project-1", "operator-1", keyed(undefined));
    expect(fixture.submitProject.mock.calls[0]![0] as any).not.toHaveProperty("accountRecoveryRequestKey");
  });

  it.each<[string, unknown]>([["too short", "short"], ["7 characters", "1234567"], ["a newline", "recovery-key\n0001"], ["a NUL", "recovery-key\u00000001"], ["201 characters", "k".repeat(201)], ["a number", 12345678], ["null", null]])("refuses a request key that is %s before any lookup", async (_label, requestKey) => {
    const fixture = recoveryFixture();
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", { ...recoveryRequest(), accountRecovery: { credentialId: "credential-submitted", requestKey } } as never)).rejects.toThrow();
    untouched(fixture);
    expect(fixture.prisma.placementConveyor.findFirst).not.toHaveBeenCalled();
  });

  it("trims the request key", async () => {
    const fixture = recoveryFixture({ prior: prior() });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("  recovery-key-0001  "))).resolves.toMatchObject({ replayed: true });
  });
});

describe("D2 concurrency and consumption at the service", () => {
  const login = (status: string, dispatchedAt: Date | null = new Date("2026-09-30T10:00:00.000Z")) => ({ operation: "LOGIN_SUBMIT", status, dispatchedAt });
  const priorRecovery = (status: string, intents: any[] = []) => ({ id: "conveyor-prior", attempts: [{ status, placementMutationIntents: intents }] });

  it("a prior recovery that ended before any login dispatch does NOT consume eligibility: a new requestKey is admitted", async () => {
    for (const intents of [[], [login("CANCELLED", null)]]) {
      const fixture = recoveryFixture({ priorRecoveries: [priorRecovery("TERMINAL", intents)] });
      await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0002"))).resolves.toMatchObject({ conveyorsCreated: 1 });
    }
  });

  it.each([["DISPATCHED", login("DISPATCHED")], ["RECONCILIATION_REQUIRED (uncertain dispatch)", login("RECONCILIATION_REQUIRED")], ["SETTLED", login("SETTLED")]])("a prior recovery with a %s login consumes eligibility: a new requestKey gets ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED and nothing starts", async (_label, intent) => {
    const fixture = recoveryFixture({ priorRecoveries: [priorRecovery("TERMINAL", [intent])] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0002"))).rejects.toThrow("ACCOUNT_RECOVERY_REAUTHORIZATION_REQUIRED");
    untouched(fixture);
  });

  it.each(["PENDING", "RUNNING"])("a prior recovery with a %s attempt blocks a new key with ACCOUNT_RECOVERY_IN_PROGRESS", async (status) => {
    const fixture = recoveryFixture({ priorRecoveries: [priorRecovery(status)] });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0002"))).rejects.toThrow("ACCOUNT_RECOVERY_IN_PROGRESS");
    untouched(fixture);
  });

  it("any open recovery on the site blocks a new key, even one for another credential", async () => {
    const fixture = recoveryFixture({ siteOpenRecovery: { id: "conveyor-other" } });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0002"))).rejects.toThrow("ACCOUNT_RECOVERY_IN_PROGRESS");
    untouched(fixture);
  });

  it("a replay with the same key is answered before the consumption check, even for a consumed credential", async () => {
    const fixture = recoveryFixture({
      prior: { id: "conveyor-prior", status: "COMPLETED", policy: { routeFence: { candidateId: "candidate-recovery" }, accountRecovery: { credentialId: "credential-submitted", mode: "ACCOUNT_ONLY" }, accountRecoveryRequestKey: "recovery-key-0001" }, projectRun: run({ id: "run-prior" }), attempts: [{ siteId: "site-socialb" }] },
      priorRecoveries: [priorRecovery("TERMINAL", [login("DISPATCHED")])],
    });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0001"))).resolves.toMatchObject({ replayed: true, run: { id: "run-prior" } });
  });

  it("when the conveyor's locked re-check refuses (a race lost after admission), the failure surfaces and no journey starts", async () => {
    const fixture = recoveryFixture({ submitError: new (require("@nestjs/common").ConflictException)("ACCOUNT_RECOVERY_IN_PROGRESS") });
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", keyed("recovery-key-0002"))).rejects.toThrow("ACCOUNT_RECOVERY_IN_PROGRESS");
    expect(fixture.advance).not.toHaveBeenCalled();
  });
});

describe("CONSUMPTION after recovery", () => {
  const plain = { siteId: "site-socialb", candidateId: "candidate-recovery" };
  const attempt = (overrides: Record<string, unknown>) => ({
    id: "attempt-recovery", inputIndex: 0, attemptNumber: 1, siteId: "site-socialb", platformRunId: "platform-run-recovery", status: "TERMINAL", outcome: "ACCOUNT_PROVEN",
    blockerCode: "account-recovery:confirmed", verifiedPublic: false, accountProven: true, registrationSubmits: 0, placementWrites: 0, placementEvidenceId: null,
    startedAt: new Date("2026-09-30T10:00:00.000Z"), placementMutationIntents: [{ id: "login-1", status: "SETTLED", operation: "LOGIN_SUBMIT" }], platformRun: { events: [] }, ...overrides,
  });
  const recoveryConveyor = (attemptOverrides: Record<string, unknown> = {}, credentialId = "credential-confirmed") => ({
    id: "conveyor-recovery-prior", status: "COMPLETED", projectRunId: "run-recovery-prior", projectRunSlot: 0, targetLinkId: "target-1", projectRun: { status: "manual_review" },
    policy: { accountRecovery: { credentialId, mode: "ACCOUNT_ONLY" } }, attempts: [attempt(attemptOverrides)],
  });
  const confirmedAfterRecovery = ({ credential }: any, runId = "platform-run-original") => [{ ...credential, id: "credential-confirmed", status: "confirmed", confirmedAt: new Date("2026-09-30T10:01:00.000Z"), runId }];
  const admit = (options: Parameters<typeof recoveryFixture>[0]) => { const fixture = recoveryFixture({ loginEvidence: true, siteIntents: [INDETERMINATE_INTENT], ...options }); return { fixture, run: () => fixture.service.startCandidateCanary("project-1", "operator-1", plain) }; };

  it("after a confirmed recovery a normal canary is admissible as EXISTING_CREDENTIAL (login evidence present)", async () => {
    const { fixture, run } = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit), extraConveyors: [recoveryConveyor()] });
    await expect(run()).resolves.toMatchObject({ conveyorsCreated: 1 });
    const input = fixture.submitProject.mock.calls[0]![0] as any;
    expect(input.existingAccounts).toEqual([expect.objectContaining({ credentialId: "credential-confirmed" })]);
    expect(input).not.toHaveProperty("accountRecovery");
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: true }));
  });

  it("without login entrypoint evidence it is refused with existing_account_capability_unresolved (C7 main name), and is never read as fresh", async () => {
    const { fixture, run } = admit({ loginEvidence: false, siteCredentials: (kit) => confirmedAfterRecovery(kit), extraConveyors: [recoveryConveyor()] });
    await expect(run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:existing_account_capability_unresolved");
    untouched(fixture);
    expect(fixture.resolver.resolveConveyorRoute).not.toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: false }));
  });

  it("a placement-free recovery attempt does not consume the site, and neither does the original attempt linked by credential.runId", async () => {
    // Control: without the recovery conveyor, the original indeterminate attempt keeps the site consumed.
    const control = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit) });
    await expect(control.run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    const { run } = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit), extraConveyors: [recoveryConveyor()] });
    await expect(run()).resolves.toMatchObject({ conveyorsCreated: 1 });
  });

  it.each<[string, Record<string, unknown>]>([
    ["placementWrites 1", { placementWrites: 1 }],
    ["a placementEvidenceId", { placementEvidenceId: "evidence-1" }],
    ["verifiedPublic", { verifiedPublic: true, outcome: "VERIFIED_PUBLIC" }],
    ["a PLACEMENT_WRITE intent (uncertain placement)", { placementMutationIntents: [{ id: "p-1", status: "RECONCILIATION_REQUIRED", operation: "PLACEMENT_WRITE" }] }],
    ["a PLACEMENT_WRITE intent that is settled", { placementMutationIntents: [{ id: "p-1", status: "SETTLED", operation: "PLACEMENT_WRITE" }, { id: "login-1", status: "SETTLED", operation: "LOGIN_SUBMIT" }] }],
    ["a RUNNING status", { status: "RUNNING", outcome: null }],
  ])("a recovery attempt with %s still consumes the site", async (_label, overrides) => {
    const { fixture, run } = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit), extraConveyors: [recoveryConveyor(overrides)] });
    // An unfinished (RUNNING) recovery is a live reservation, reported as a quota hold; every other variant is consumption.
    await expect(run()).rejects.toThrow(/CANDIDATE_CANARY_NOT_ADMITTED:(already_used_in_project|project_quota_already_reserved)/u);
    untouched(fixture);
  });

  it.each<[string, Record<string, unknown>]>([
    ["placementWrites 1", { placementWrites: 1 }],
    ["a placementEvidenceId", { placementEvidenceId: "evidence-1" }],
    ["an uncertain PLACEMENT_WRITE intent", { placementMutationIntents: [{ id: "registration-mutation-1", status: "SETTLED", operation: "REGISTRATION_SUBMIT" }, { id: "p-1", status: "RECONCILIATION_REQUIRED", operation: "PLACEMENT_WRITE" }] }],
  ])("the original attempt with %s is never reopened, even after a confirmed recovery", async (_label, originalAttempt) => {
    const { fixture, run } = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit), extraConveyors: [recoveryConveyor()], originalAttempt });
    await expect(run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    untouched(fixture);
  });

  it("the original attempt is reopened only when it is the one linked by credential.runId", async () => {
    const { fixture, run } = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit, "platform-run-some-other"), extraConveyors: [recoveryConveyor()] });
    await expect(run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    untouched(fixture);
  });

  it("the original attempt is not reopened when the recovery did not prove the account (accountProven false), even with a confirmed credential", async () => {
    const { fixture, run } = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit), extraConveyors: [recoveryConveyor({ accountProven: false, outcome: "POLICY_BLOCKED", blockerCode: "account-recovery:unknown:x" })] });
    await expect(run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    untouched(fixture);
  });

  it("the original attempt is not reopened while the credential is still unconfirmed", async () => {
    const { fixture, run } = admit({ siteCredentials: ({ credential }) => [credential], extraConveyors: [recoveryConveyor({}, "credential-submitted")] });
    await expect(run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    untouched(fixture);
  });

  it("the original attempt is not reopened by a recovery conveyor for some other credential", async () => {
    const { fixture, run } = admit({ siteCredentials: (kit) => confirmedAfterRecovery(kit), extraConveyors: [recoveryConveyor({}, "credential-other")] });
    await expect(run()).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:already_used_in_project");
    untouched(fixture);
  });
});

// =====================================================================================================================
// Ruling #36 (C1, C4, C5, F1) explicit service-level proof suites
// =====================================================================================================================
import { DomainJourneyService } from "../platform/platform-domain-journey.service";
import { domainBatchAccountAuthorityRefusal, projectAccountRef } from "./project-account-capability";

describe("Ruling #36 C1 bidirectional authority exclusivity & F1 guard on accountRecovery", () => {
  const validLoginEmailCap = () => ({
    schema: "veriflow-login-email-confirmation-capability/v1",
    credentialRef: "credential-submitted",
    siteHost: "socialb.example",
    mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
    maxConfirmationSubmits: 1,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  it("refuses startCandidateCanary when accountRecovery is combined with loginEmailConfirmation (ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE)", async () => {
    const fixture = recoveryFixture();
    await expect(
      fixture.service.startCandidateCanary("project-1", "operator-1", {
        ...recoveryRequest(),
        loginEmailConfirmation: validLoginEmailCap(),
      } as never),
    ).rejects.toThrow("ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE");
    untouched(fixture);
    expect(fixture.prisma.vNextAdapterCandidateDraft.findUnique).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ["accountRecovery inside approved canary envelope", { canary: { domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1", accountRecovery: { credentialId: "credential-submitted" } } }],
    ["accountRecovery combined with EXISTING_ACCOUNT_LOGIN_PROOF", { canary: { authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF", accountRef: projectAccountRef("credential-submitted"), domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1", accountRecovery: { credentialId: "credential-submitted" } } }],
    ["accountRecovery at top-level start DTO beside login-proof canary", { accountRecovery: { credentialId: "credential-submitted" }, canary: { authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF", accountRef: projectAccountRef("credential-submitted"), domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" } }],
    ["accountRecovery at top-level start DTO beside loginEmailConfirmation canary", { accountRecovery: { credentialId: "credential-submitted" }, canary: { domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1", loginEmailConfirmation: validLoginEmailCap() } }],
  ])("refuses ProjectsService.start with %s before anything is created (ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE)", async (_label, startDto) => {
    const fixture = recoveryFixture();
    await expect(fixture.service.start("project-1", "operator-1", startDto as never)).rejects.toThrow("ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE");
    untouched(fixture);
  });

  it("enforces eca0552 F1 (UNRESOLVED_PLACEMENT_WRITE_PRESENT) on accountRecovery before creating any run", async () => {
    const fixture = recoveryFixture({ unresolvedPlacementWrite: true } as never);
    await expect(fixture.service.startCandidateCanary("project-1", "operator-1", recoveryRequest()))
      .rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:UNRESOLVED_PLACEMENT_WRITE_PRESENT");
    untouched(fixture);
  });
});

describe("Ruling #36 C4 service-level loginIdentifierRef resolution on accountRecovery", () => {
  it("resolves USERNAME when LOGIN_FORM_ENTRYPOINT states USERNAME even if the credential has a mailbox, and USERNAME when the credential has no mailbox", async () => {
    const withUsernameForm = recoveryFixture({
      siteOverrides: {
        loginEntrypointEvidence: [{
          kind: "LOGIN_FORM_ENTRYPOINT",
          targetUrl: "https://socialb.example/login",
          evidenceHash: "login-evidence-username",
          role: "login-form-identifier:USERNAME",
          extractionVersion: "login-proof-observed-form/v1",
          observedAt: new Date(),
        }],
      },
    } as never);
    await withUsernameForm.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    expect((withUsernameForm.submitProject.mock.calls[0]![0] as any).existingAccounts[0].loginIdentifierRef).toBe("USERNAME");

    const withoutMailbox = recoveryFixture({
      credential: { emailAccountId: null, emailAccount: null },
    });
    await withoutMailbox.service.startCandidateCanary("project-1", "operator-1", recoveryRequest());
    expect((withoutMailbox.submitProject.mock.calls[0]![0] as any).existingAccounts[0].loginIdentifierRef).toBe("USERNAME");
  });
});

describe("Ruling #36 C5 6-path ordinary-start refusal proof on a recoverable submitted-credential site", () => {
  it("refuses all 6 ordinary start/preview/dispatch paths with eca0552's *_ACCOUNT_PREDECESSOR_UNRESOLVED codes without accountRecovery", async () => {
    // Path 1: DomainJourneyService.submitReadyJourney (exercised via advance / private submitReadyJourney)
    const activeRecoverySite = recoveryFixture({
      noOriginalConveyor: true,
      siteOverrides: { status: "active", publicLinkClass: "strict_dofollow", permissionEvidence: [{ id: "perm-1", siteId: "site-socialb", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null }] },
    } as never);
    const poolSites = await activeRecoverySite.prisma.site.findMany();
    const targetSite = poolSites[0]!;

    const journeyService = new DomainJourneyService(
      {
        domainJourney: { findUnique: vi.fn(async () => ({ id: "journey-1", status: "EXECUTION_ADMITTED", projectId: "project-1", targetLinkId: "target-1", siteId: targetSite.id, runId: "run-1" })) },
        projectRun: { findUnique: vi.fn(async () => ({ id: "run-1", projectId: "project-1", status: "running", budgetMaxUsd: 1, domainPlan: null, executionAdmittedAt: new Date(), project: { status: "running" } })) },
        site: { findUnique: vi.fn(async () => targetSite) },
        placementConveyor: { findMany: vi.fn(async () => []) },
        project: { findUnique: vi.fn(async () => ({ id: "project-1", maxBudgetUsd: 1 })) },
        targetLink: { findUnique: vi.fn(async () => ({ id: "target-1" })) },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      { get: vi.fn(() => "true") } as never,
    );
    await expect(
      (journeyService as any).submitReadyJourney(
        "journey-1",
        { route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", candidateId: "candidate-recovery", candidateRef: "ref", candidateHash: `sha256:${"c".repeat(64)}`, accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true },
      ),
    ).rejects.toThrow("DOMAIN_JOURNEY_ACCOUNT_PREDECESSOR_UNRESOLVED");

    // Path 2: ProjectsService.previewDomainBatch
    const previewFixture = recoveryFixture({
      noOriginalConveyor: true,
      siteOverrides: { status: "active", publicLinkClass: "strict_dofollow" },
    } as never);
    (previewFixture.prisma as any).site.findMany = vi.fn(async () => [targetSite]);
    (previewFixture.prisma as any).sitePermissionEvidence = { findMany: vi.fn(async () => [{ siteId: targetSite.id }]) };
    (previewFixture.prisma as any).budgetLedgerEntry = { findMany: vi.fn(async () => []) };
    (previewFixture.prisma as any).placement = { groupBy: vi.fn(async () => []), findMany: vi.fn(async () => []) };
    (previewFixture.prisma as any).job = { findMany: vi.fn(async () => []) };
    (previewFixture.service as any).placementReads = {
      list: vi.fn(async () => []),
      acceptedCounts: vi.fn(async () => new Map<string, number>()),
      placedSiteSummary: vi.fn(async () => ({ succeededPlacementCountBySite: {} })),
    };
    const preview = await previewFixture.service.previewDomainBatch("project-1", {
      entries: [{ domain: "socialb.example", targetLinkId: "target-1" }],
      executionBudgetUsd: 0.25,
      researchBudgetUsd: 0.25,
      maxCaptchaSolves: 0,
    });
    expect(preview.plan.rows[0]!.blockers).toContain("DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED:submitted=1");

    // Path 3: ProjectsService.start({ canary }) (approved canary)
    const approvedCanaryFixture = recoveryFixture({
      noOriginalConveyor: true,
      siteOverrides: { status: "active", publicLinkClass: "strict_dofollow" },
    } as never);
    approvedCanaryFixture.resolver.resolveConveyorRoute.mockResolvedValue({
      route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE",
      adapterVersionId: "adapter-version-ready", accountRouteKind: "FRESH_REGISTRATION",
      executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true,
    } as never);
    await expect(
      approvedCanaryFixture.service.start("project-1", "operator-1", {
        canary: { domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" },
      } as never),
    ).rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");

    // Path 4: ProjectsService.startCandidateCanary
    const candidateCanaryFixture = recoveryFixture({ noOriginalConveyor: true });
    await expect(
      candidateCanaryFixture.service.startCandidateCanary("project-1", "operator-1", {
        siteId: "site-socialb",
        candidateId: "candidate-recovery",
      }),
    ).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");

    // Path 5: ProjectsService.start() route selection (without canary)
    const ordinaryStartFixture = recoveryFixture({
      noOriginalConveyor: true,
      siteOverrides: { status: "active", publicLinkClass: "strict_dofollow" },
    } as never);
    ordinaryStartFixture.resolver.resolveConveyorRoute.mockResolvedValue({
      route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE",
      adapterVersionId: "adapter-version-ready", accountRouteKind: "FRESH_REGISTRATION",
      executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true,
    } as never);
    const startResult = await ordinaryStartFixture.service.start("project-1", "operator-1");
    expect(startResult).toMatchObject({ conveyorsCreated: 0 });
    expect(ordinaryStartFixture.submitProject).not.toHaveBeenCalled();
    expect(ordinaryStartFixture.tx.projectRunSelectionDecision.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ siteId: "site-socialb", outcome: "rejected", reason: "PROJECT_ACCOUNT_PREDECESSOR_UNRESOLVED" }),
        ]),
      }),
    );

    // Path 6: domainBatchAccountAuthorityRefusal dispatch fence
    expect(
      domainBatchAccountAuthorityRefusal(
        { account: "fresh" },
        targetSite as never,
        { state: "fresh" },
        "FRESH_REGISTRATION",
      ),
    ).toBe("DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
  });
});

// ---- E4 / ruling C5: every credential shape the served rule counted as unresolved, refused at EACH ordinary start path ----
import { isUnresolvedSubmittedBrowserCredential, unresolvedSubmittedRegistrationCount } from "./project-account-capability";

describe("Ruling #36 C5 table: every unresolved submitted-credential shape x the 6 ordinary start paths", () => {
  const registrationIntent = (patch: Record<string, unknown> = {}) => ({ id: "registration-mutation-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT", ...patch });
  // The same ten shapes as the unit table in project-account-capability-submitted-account-recovery.test.ts (C5 superset proof).
  const SHAPES: Array<[string, Record<string, unknown>, Array<Record<string, unknown>> | null | undefined]> = [
    ["intents not loaded (undefined)", {}, undefined],
    ["intents empty (absent)", {}, []],
    ["unmatched intent id", {}, [registrationIntent({ id: "registration-mutation-other", runId: "r-other", fulfillmentRef: "f-other", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" })]],
    ["credential without mutationIntentId", { mutationIntentId: null }, []],
    ["intent lacking status", {}, [registrationIntent()]],
    ["intent PREPARED (non-terminal)", {}, [registrationIntent({ status: "PREPARED", reconciliationCode: null })]],
    ["intent DISPATCHED (non-terminal)", {}, [registrationIntent({ status: "DISPATCHED", reconciliationCode: null })]],
    ["intent RECONCILIATION_REQUIRED (non-terminal)", {}, [registrationIntent({ status: "RECONCILIATION_REQUIRED", reconciliationCode: null })]],
    ["intent SETTLED/INDETERMINATE", {}, [registrationIntent({ status: "SETTLED", reconciliationCode: "INDETERMINATE" })]],
    ["intent SETTLED with null reconciliationCode", {}, [registrationIntent({ status: "SETTLED", reconciliationCode: null })]],
    // X3 (owner-delegated): the two fail-closed shapes that were proven only at capability level
    // (project-account-capability-submitted-account-recovery-regression.test.ts "intents loaded as null" / "a matched intent with a null status").
    ["intents loaded as null", {}, null],
    ["a matched intent with a null status", {}, [registrationIntent({ status: null, reconciliationCode: "REGISTRATION_COMPLETED" })]],
  ];
  const knownRoute = {
    route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE",
    adapterVersionId: "adapter-version-ready", accountRouteKind: "FRESH_REGISTRATION",
    executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true,
  } as never;
  const shapeFixture = (credential: Record<string, unknown>, intents: Array<Record<string, unknown>> | null | undefined, siteOverrides: Record<string, unknown> = {}) => recoveryFixture({
    noOriginalConveyor: true, credential, ...(intents === undefined || intents === null ? {} : { siteIntents: intents }),
    // "intents loaded as null": the site row carries placementMutationIntents: null (recoveryFixture's siteOverrides spread comes last).
    siteOverrides: intents === null ? { ...siteOverrides, placementMutationIntents: null } : siteOverrides,
  } as never);

  it.each(SHAPES)("%s: counted as unresolved and refused at all 6 ordinary paths (main's *_ACCOUNT_PREDECESSOR_UNRESOLVED names)", async (_label, credential, intents) => {
    const active = { status: "active", publicLinkClass: "strict_dofollow", permissionEvidence: [{ id: "perm-1", siteId: "site-socialb", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null }] };
    const base = shapeFixture(credential, intents, active);
    const targetSite = (await base.prisma.site.findMany())[0]! as any;

    // The precondition: the shape is unresolved by the served rule and counted by the fence input.
    const row = targetSite.accountCredentials.find((item: any) => item.id === "credential-submitted");
    const intentMap = intents == null ? null : new Map(intents.map((item) => [String(item.id), item as { status?: string | null; reconciliationCode?: string | null }]));
    // The fixture really carries the shape under test (null is not coerced to "not loaded" or an empty list).
    if (intents === null) expect(targetSite.placementMutationIntents).toBeNull();
    if (intents === undefined) expect("placementMutationIntents" in targetSite).toBe(false);
    expect(isUnresolvedSubmittedBrowserCredential(row, intentMap)).toBe(true);
    expect(unresolvedSubmittedRegistrationCount(targetSite)).toBeGreaterThan(0);

    // Path 1: DomainJourneyService.submitReadyJourney
    const journeyService = new DomainJourneyService(
      {
        domainJourney: { findUnique: vi.fn(async () => ({ id: "journey-1", status: "EXECUTION_ADMITTED", projectId: "project-1", targetLinkId: "target-1", siteId: targetSite.id, runId: "run-1" })) },
        projectRun: { findUnique: vi.fn(async () => ({ id: "run-1", projectId: "project-1", status: "running", budgetMaxUsd: 1, domainPlan: null, executionAdmittedAt: new Date(), project: { status: "running" } })) },
        site: { findUnique: vi.fn(async () => targetSite) },
        placementConveyor: { findMany: vi.fn(async () => []) },
        project: { findUnique: vi.fn(async () => ({ id: "project-1", maxBudgetUsd: 1 })) },
        targetLink: { findUnique: vi.fn(async () => ({ id: "target-1" })) },
      } as never,
      {} as never, {} as never, {} as never,
      { get: vi.fn(() => "true") } as never,
    );
    await expect((journeyService as any).submitReadyJourney("journey-1", { route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", candidateId: "candidate-recovery", candidateRef: "ref", candidateHash: `sha256:${"c".repeat(64)}`, accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true }))
      .rejects.toThrow("DOMAIN_JOURNEY_ACCOUNT_PREDECESSOR_UNRESOLVED");

    // Path 2: ProjectsService.previewDomainBatch
    const previewFixture = shapeFixture(credential, intents, { status: "active", publicLinkClass: "strict_dofollow" });
    (previewFixture.prisma as any).site.findMany = vi.fn(async () => [targetSite]);
    (previewFixture.prisma as any).sitePermissionEvidence = { findMany: vi.fn(async () => [{ siteId: targetSite.id }]) };
    (previewFixture.prisma as any).budgetLedgerEntry = { findMany: vi.fn(async () => []) };
    (previewFixture.prisma as any).placement = { groupBy: vi.fn(async () => []), findMany: vi.fn(async () => []) };
    (previewFixture.prisma as any).job = { findMany: vi.fn(async () => []) };
    (previewFixture.service as any).placementReads = {
      list: vi.fn(async () => []),
      acceptedCounts: vi.fn(async () => new Map<string, number>()),
      placedSiteSummary: vi.fn(async () => ({ succeededPlacementCountBySite: {} })),
    };
    const preview = await previewFixture.service.previewDomainBatch("project-1", {
      entries: [{ domain: "socialb.example", targetLinkId: "target-1" }], executionBudgetUsd: 0.25, researchBudgetUsd: 0.25, maxCaptchaSolves: 0,
    });
    expect(preview.plan.rows[0]!.blockers).toEqual(expect.arrayContaining([expect.stringMatching(/^DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED:/u)]));

    // Path 3: ProjectsService.start({ canary })
    const approvedCanary = shapeFixture(credential, intents, { status: "active", publicLinkClass: "strict_dofollow" });
    approvedCanary.resolver.resolveConveyorRoute.mockResolvedValue(knownRoute);
    await expect(approvedCanary.service.start("project-1", "operator-1", { canary: { domain: "socialb.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" } } as never))
      .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    untouched(approvedCanary);

    // Path 4: ProjectsService.startCandidateCanary without accountRecovery
    const candidateCanary = shapeFixture(credential, intents);
    await expect(candidateCanary.service.startCandidateCanary("project-1", "operator-1", { siteId: "site-socialb", candidateId: "candidate-recovery" }))
      .rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    untouched(candidateCanary);

    // Path 5: ProjectsService.start() route selection without a canary
    const ordinary = shapeFixture(credential, intents, { status: "active", publicLinkClass: "strict_dofollow" });
    ordinary.resolver.resolveConveyorRoute.mockResolvedValue(knownRoute);
    await expect(ordinary.service.start("project-1", "operator-1")).resolves.toMatchObject({ conveyorsCreated: 0 });
    expect(ordinary.submitProject).not.toHaveBeenCalled();
    expect(ordinary.tx.projectRunSelectionDecision.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([expect.objectContaining({ siteId: "site-socialb", outcome: "rejected", reason: "PROJECT_ACCOUNT_PREDECESSOR_UNRESOLVED" })]),
    }));

    // Path 6: domainBatchAccountAuthorityRefusal dispatch fence
    expect(domainBatchAccountAuthorityRefusal({ account: "fresh" }, targetSite as never, { state: "fresh" }, "FRESH_REGISTRATION")).toBe("DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
  });
});
