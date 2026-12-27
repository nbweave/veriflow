import { describe, expect, it } from "vitest";
import {
  domainBatchAccountAuthorityRefusal,
  projectAccountRef,
  resolveProjectAccountCapability,
  unresolvedSubmittedRegistrationCount,
} from "./project-account-capability";

/**
 * Pure registration-authority rules behind the domain-batch preview and dispatch fences. Every capability below is
 * produced by the real classifier (resolveProjectAccountCapability) from synthetic credential rows; the PostgreSQL
 * suite project-registration-ceiling.postgres.test.ts drives the same rules through the real services.
 */
const domain = "w2-unit.example.test";
const at = new Date("2026-10-01T00:00:00.000Z");

type Credential = NonNullable<Parameters<typeof resolveProjectAccountCapability>[0]["accountCredentials"]>[number];

function credential(id: string, patch: Partial<Credential> = {}): Credential {
  return {
    id, status: "allocated", confirmedAt: null, firstSubmittedAt: null, secretRef: `synthetic-account-ref:${id}`,
    writerId: "legacy:SiteAccountCredential", sourceLane: "LEGACY", mutationIntentId: null, runId: null, intentId: null,
    registrationPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null, registrationLeaseId: null,
    registrationReceiptId: null, emailAccountId: null, emailAccount: null, ...patch,
  };
}
const mailbox = { status: "used", secretRef: "synthetic-mailbox-ref" };
const confirmed = (id: string) => credential(id, { status: "confirmed", confirmedAt: at, firstSubmittedAt: at, emailAccountId: `mail-${id}`, emailAccount: mailbox });
const submitted = (id: string) => credential(id, { status: "submitted", firstSubmittedAt: at, emailAccountId: `mail-${id}`, emailAccount: mailbox });
const invalid = (id: string) => credential(id, { status: "invalid", firstSubmittedAt: at, emailAccountId: `mail-${id}`, emailAccount: mailbox });
const emptyLegacy = (id: string) => credential(id);
const cleanTypedApiPlaceholder = (id: string) => credential(id, { writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", secretRef: `fulfillment_auth_${"a".repeat(39)}${id.length % 10}` });
const login = [{ targetUrl: `https://${domain}/login`, evidenceHash: "e".repeat(64) }];
const site = (accountCredentials: Credential[], withLogin = true) => ({ domain, accountCredentials, loginEntrypointEvidence: withLogin ? login : [] });

function refusal(row: { account: string; accountRef?: string }, current: ReturnType<typeof site>, kind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION" | undefined) {
  const capability = resolveProjectAccountCapability(current);
  return domainBatchAccountAuthorityRefusal(row, current, capability, kind ?? (capability.state === "existing" ? "EXISTING_CREDENTIAL" : "FRESH_REGISTRATION"));
}

describe("unresolved submitted registration predecessors", () => {
  it("counts the actually submitted, never confirmed record of the accepted mixed shape and nothing else", () => {
    const shape = site([submitted("s1"), emptyLegacy("a1"), emptyLegacy("a2"), invalid("i1")]);
    expect(resolveProjectAccountCapability(shape).state).toBe("fresh");
    expect(unresolvedSubmittedRegistrationCount(shape)).toBe(1);
  });

  it("ignores invalid records, empty legacy allocations, clean placeholders and confirmed accounts", () => {
    expect(unresolvedSubmittedRegistrationCount(site([invalid("i1"), emptyLegacy("a1"), cleanTypedApiPlaceholder("p1")]))).toBe(0);
    expect(unresolvedSubmittedRegistrationCount(site([confirmed("c1")]))).toBe(0);
    expect(unresolvedSubmittedRegistrationCount(site([]))).toBe(0);
  });

  it("counts an allocation whose registration was submitted (firstSubmittedAt) even before status promotion", () => {
    expect(unresolvedSubmittedRegistrationCount(site([credential("a1", { firstSubmittedAt: at })]))).toBe(1);
    expect(unresolvedSubmittedRegistrationCount(site([submitted("s1"), submitted("s2")]))).toBe(2);
  });
});

describe("projectAccountRef", () => {
  it("is deterministic, distinguishes accounts and never carries the credential identifier", () => {
    expect(projectAccountRef("credential-1")).toBe(projectAccountRef("credential-1"));
    expect(projectAccountRef("credential-1")).not.toBe(projectAccountRef("credential-2"));
    expect(projectAccountRef("credential-1")).toMatch(/^account-ref:[a-f0-9]{64}$/u);
    expect(projectAccountRef("credential-1")).not.toContain("credential-1");
  });
});

describe("domain-batch dispatch account fence", () => {
  const existingRow = { account: "existing", accountRef: projectAccountRef("c1") };

  it("admits an unchanged existing account and an unchanged clean fresh row", () => {
    expect(refusal(existingRow, site([confirmed("c1"), submitted("s1")]), undefined)).toBeNull();
    expect(refusal({ account: "fresh" }, site([invalid("i1"), emptyLegacy("a1"), cleanTypedApiPlaceholder("p1")]), undefined)).toBeNull();
  });

  it("refuses an existing row whose account is gone, replaced, ambiguous or unbound", () => {
    expect(refusal(existingRow, site([invalid("c1")]), undefined)).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(refusal(existingRow, site([invalid("c1"), confirmed("c2")]), undefined)).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(refusal(existingRow, site([confirmed("c1"), confirmed("c2")]), "FRESH_REGISTRATION")).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    // A frozen existing row without its account reference cannot prove the selected account.
    expect(refusal({ account: "existing" }, site([confirmed("c1")]), undefined)).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
  });

  it("refuses a fresh row that later finds an account the operator never selected", () => {
    expect(refusal({ account: "fresh" }, site([confirmed("c1")]), undefined)).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
  });

  it("refuses a fresh registration while an unresolved submitted predecessor exists", () => {
    expect(refusal({ account: "fresh" }, site([submitted("s1"), emptyLegacy("a1"), invalid("i1")]), "FRESH_REGISTRATION")).toBe("DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
  });

  it("admits only the previewed account when its login research completes", () => {
    const researchRow = { account: "blocked", accountRef: projectAccountRef("c1") };
    expect(resolveProjectAccountCapability(site([confirmed("c1")], false)).state).toBe("blocked");
    expect(refusal(researchRow, site([confirmed("c1")]), undefined)).toBeNull();
    expect(refusal(researchRow, site([invalid("c1"), confirmed("c2")]), undefined)).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(refusal({ account: "blocked" }, site([confirmed("c1")]), undefined)).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(refusal(researchRow, site([invalid("c1")]), "FRESH_REGISTRATION")).toBe("DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
  });

  it("does not fence accountless routes, which neither use nor create an account", () => {
    expect(refusal(existingRow, site([invalid("c1"), submitted("s1")]), "ACCOUNTLESS")).toBeNull();
    expect(refusal({ account: "fresh" }, site([submitted("s1")]), "ACCOUNTLESS")).toBeNull();
  });
});

describe("registrations dispatched but not yet projected onto a credential", () => {
  type Intent = { id: string; runId: string; fulfillmentRef: string; operation: string; status: string };
  const bound = (id: string, patch: Partial<Credential> = {}) => credential(id, {
    writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", secretRef: `registration_provisioning_${id}`,
    runId: `run-${id}`, intentId: `fulfillment-${id}`, registrationPlanHash: "a".repeat(64), registrationBindingHash: "b".repeat(64),
    registrationOwnerIdentity: `owner-${id}`, registrationLeaseId: `lease-${id}`, registrationReceiptId: `receipt-${id}`,
    emailAccountId: `mail-${id}`, emailAccount: mailbox, ...patch,
  });
  const registration = (id: string, credentialId: string, status: string, operation = "REGISTRATION_SUBMIT"): Intent => ({
    id, runId: `run-${credentialId}`, fulfillmentRef: `fulfillment-${credentialId}`, operation, status,
  });
  const withIntents = (accountCredentials: Credential[], placementMutationIntents: Intent[]) => ({ ...site(accountCredentials), placementMutationIntents });

  it("counts an admitted, dispatched or reconciliation-required registration whose credential is still a bound allocation", () => {
    for (const status of ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"]) {
      const shape = withIntents([bound("b1")], [registration("m1", "b1", status)]);
      expect(resolveProjectAccountCapability(shape).state).toBe("fresh");
      expect(unresolvedSubmittedRegistrationCount(shape)).toBe(1);
      expect(refusal({ account: "fresh" }, shape, "FRESH_REGISTRATION")).toBe("DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
    }
  });

  it("does not count a bound allocation never admitted, a registration proved not dispatched or settled, or other operations", () => {
    expect(unresolvedSubmittedRegistrationCount(withIntents([bound("b1")], []))).toBe(0);
    expect(unresolvedSubmittedRegistrationCount(withIntents([bound("b1")], [registration("m1", "b1", "CANCELLED")]))).toBe(0);
    expect(unresolvedSubmittedRegistrationCount(withIntents([bound("b1")], [registration("m1", "b1", "SETTLED")]))).toBe(0);
    expect(unresolvedSubmittedRegistrationCount(withIntents([bound("b1")], [registration("m1", "b1", "DISPATCHED", "PLACEMENT_WRITE")]))).toBe(0);
    expect(refusal({ account: "fresh" }, withIntents([bound("b1")], [registration("m1", "b1", "CANCELLED")]), "FRESH_REGISTRATION")).toBeNull();
  });

  it("counts a registration once when its credential projection already records it", () => {
    const projected = bound("b1", { status: "submitted", firstSubmittedAt: at, mutationIntentId: "m1" });
    expect(unresolvedSubmittedRegistrationCount(withIntents([projected], [registration("m1", "b1", "PREPARED")]))).toBe(1);
  });

  it("treats a registration whose bound credential was invalidated or confirmed as resolved by that record", () => {
    expect(unresolvedSubmittedRegistrationCount(withIntents([bound("b1", { status: "invalid" })], [registration("m1", "b1", "DISPATCHED")]))).toBe(0);
    const confirmedBound = bound("b1", { status: "confirmed", confirmedAt: at, firstSubmittedAt: at });
    expect(unresolvedSubmittedRegistrationCount(withIntents([confirmedBound], [registration("m1", "b1", "DISPATCHED")]))).toBe(0);
  });

  it("counts an unprojected registration whose run left no credential record at all", () => {
    expect(unresolvedSubmittedRegistrationCount(withIntents([], [registration("m1", "gone", "RECONCILIATION_REQUIRED")]))).toBe(1);
  });
});

import { unresolvedSubmittedRegistrationAccountRefs } from "./project-account-capability";

describe("K4 unresolvedSubmittedRegistrationAccountRefs", () => {
  type Intent = { id: string; runId: string; fulfillmentRef: string; operation: string; status: string };
  const bound = (id: string, patch: Partial<Credential> = {}) => credential(id, {
    writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", secretRef: `registration_provisioning_${id}`,
    runId: `run-${id}`, intentId: `fulfillment-${id}`, registrationPlanHash: "a".repeat(64), registrationBindingHash: "b".repeat(64),
    registrationOwnerIdentity: `owner-${id}`, registrationLeaseId: `lease-${id}`, registrationReceiptId: `receipt-${id}`,
    emailAccountId: `mail-${id}`, emailAccount: mailbox, ...patch,
  });
  const registration = (id: string, credentialId: string, status: string, operation = "REGISTRATION_SUBMIT"): Intent => ({
    id, runId: `run-${credentialId}`, fulfillmentRef: `fulfillment-${credentialId}`, operation, status,
  });

  it("returns an empty frozen array whenever no unresolved submitted predecessor exists", () => {
    for (const shape of [
      site([]),
      site([confirmed("c1")]),
      site([invalid("i1"), emptyLegacy("a1"), cleanTypedApiPlaceholder("p1")]),
      { ...site([bound("b1")]), placementMutationIntents: [] },
      { ...site([bound("b1")]), placementMutationIntents: [registration("m1", "b1", "CANCELLED")] },
      { ...site([bound("b1")]), placementMutationIntents: [registration("m1", "b1", "SETTLED")] },
      { ...site([bound("b1")]), placementMutationIntents: [registration("m1", "b1", "DISPATCHED", "PLACEMENT_WRITE")] },
    ]) {
      const refs = unresolvedSubmittedRegistrationAccountRefs(shape);
      expect(refs).toEqual([]);
      expect(Object.isFrozen(refs)).toBe(true);
    }
  });

  it("returns deterministic sorted opaque account-refs for submitted and unprojected unsettled predecessors without exposing credential ids", () => {
    const forward = {
      ...site([submitted("cred-beta"), credential("cred-alpha", { firstSubmittedAt: at }), bound("cred-gamma"), invalid("cred-invalid"), emptyLegacy("cred-empty")]),
      placementMutationIntents: [registration("m-gamma", "cred-gamma", "RECONCILIATION_REQUIRED")],
    };
    const reversed = {
      ...site([emptyLegacy("cred-empty"), bound("cred-gamma"), invalid("cred-invalid"), credential("cred-alpha", { firstSubmittedAt: at }), submitted("cred-beta")]),
      placementMutationIntents: [registration("m-gamma", "cred-gamma", "RECONCILIATION_REQUIRED")],
    };
    const expected = [projectAccountRef("cred-alpha"), projectAccountRef("cred-beta"), projectAccountRef("cred-gamma")].sort();
    const refs = unresolvedSubmittedRegistrationAccountRefs(forward);
    expect(refs).toEqual(expected);
    expect(unresolvedSubmittedRegistrationAccountRefs(reversed)).toEqual(expected);
    expect(Object.isFrozen(refs)).toBe(true);
    for (const ref of refs) expect(ref).toMatch(/^account-ref:[a-f0-9]{64}$/u);
    for (const rawId of ["cred-alpha", "cred-beta", "cred-gamma"]) expect(JSON.stringify(refs)).not.toContain(rawId);
  });

  it("deduplicates a projected credential whose unsettled registration intent is also present", () => {
    const projected = bound("cred-dup", { status: "submitted", firstSubmittedAt: at, mutationIntentId: "m-dup" });
    const refs = unresolvedSubmittedRegistrationAccountRefs({
      ...site([projected, projected]),
      placementMutationIntents: [registration("m-dup", "cred-dup", "DISPATCHED")],
    });
    expect(refs).toEqual([projectAccountRef("cred-dup")]);
  });
});

import { VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { PlatformConveyorService } from "../platform/platform-conveyor.service";
import { ProjectsService } from "./projects.service";

// Golden SHA-256 intentHash digests computed end-to-end through ProjectsService -> PlatformConveyorService
// on baseline HEAD 81b88a3670a752fcbb2ec6c034026b432aa1d143.
const HEAD_81B88A36_PROJECTS_INTENT_HASH = {
  ORDINARY_PROJECT_START: "ba3c79c57064622e6139a81c57455e9b2994388f097edd1e95231139d83a4542",
  IMPLICIT_APPROVED_CANARY: "0c12756c0807dd061ce9307602fe1f30f7eed94844e090bf3b942fde035195f8",
  IMPLICIT_CANDIDATE_CANARY: "34b7b9227c63a2f7ffba17d2e4847a89266a8875b3de9ce4756bbfb133238c98",
} as const;

describe("K4 end-to-end ProjectsService -> PlatformConveyorService baseline HEAD 81b88a36 intentHash pins", () => {
  function makeStack(
    mode: "ordinary" | "approved-canary" | "candidate-canary",
    accountCredentials: Credential[] = [],
  ) {
    let captured: Record<string, unknown> | null = null;
    const repo = {
      createOrGet: async (input: Record<string, unknown>) => {
        captured = input;
        return "conveyor-1";
      },
      inspect: async (id: string) => ({ id, projectRunId: "run-1", projectRunSlot: 0, status: "ADMISSION_PENDING" }),
      admitPreparedProjectRun: async () => 1,
    };
    const flags = { assertPipelineEnabled: () => {}, enabled: () => true };
    const workerRuntime = {
      inspect: async () => ({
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
      }),
      inspectExactAuthority: async () => ({ ready: true, blockers: [] }),
    };
    const configMap: Record<string, string> = {
      VNEXT_BROWSER_EXECUTION_PREPAID: "true",
      VNEXT_TYPED_API_EXECUTION_PREPAID: "true",
      VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
      CAPTCHA_PROVIDER: "rucaptcha",
      RUCAPTCHA_API_KEY: "configured",
      VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.01",
      VERIFLOW_BUILD_SHA: "d".repeat(40),
    };
    const config = { get: (key: string) => configMap[key] };
    const conveyorService = new PlatformConveyorService(
      repo as never,
      {} as never,
      { addPlacementConveyorJob: async () => ({}) } as never,
      flags as never,
      {} as never,
      {} as never,
      workerRuntime as never,
      config as never,
    );
    Object.assign(conveyorService, { scheduleProjectRun: async () => 1 });

    const verifiedAt = new Date("2026-07-20T00:00:00.000Z");
    const readySite = {
      id: "site-ready",
      domain: "site-ready.test",
      url: "https://site-ready.test/",
      status: mode === "candidate-canary" ? "candidate" : "active",
      notes: null,
      supportsAnchor: true,
      supportsDescription: true,
      requiresEmail: false,
      requiresProxy: false,
      automationAllowed: true,
      permissionSource: "written-permission: k4 fixture",
      permissionEvidence: [{ id: "permission-ready" }],
      accountCredentials,
      placementMutationIntents: [],
      loginEntrypointEvidence: [],
      humanGateProvenance: [],
      anonymousEnrichments: [],
      publicLinkClass: mode === "candidate-canary" ? null : "strict_dofollow",
      publicLinkReason: "verified public fixture",
      publicLinkVerifiedAt: verifiedAt,
      publicLinkSourceJobId: "source-ready",
      executorType: "playwright",
      priority: 100,
      disabledUntil: null,
      placements: [],
      scenarios: [{ id: "scenario-ready", status: "active", lastSmokeStatus: "succeeded", lastSmokeJobId: "source-ready", lastSmokeAt: verifiedAt }],
      publicLinkSourceJob: {
        id: "source-ready",
        siteId: "site-ready",
        status: "succeeded",
        selectionReason: "active_scenario:scenario-ready",
        placement: {
          jobId: "source-ready",
          siteId: "site-ready",
          placedUrl: "https://site-ready.test/profile/test",
          status: "succeeded",
          publicLinkClass: "strict_dofollow",
          publicLinkReason: "verified public fixture",
          publicLinkVerifiedAt: verifiedAt,
        },
      },
    };
    const project = {
      id: "project-1",
      number: "PROJECT-1",
      targetUrl: "https://target.test/",
      requiredLinks: 1,
      maxBudgetUsd: 0.26,
      placementPolicy: "allow_placement_only",
      placementWorkflow: "direct",
      priority: 0,
      status: "draft",
      notes: null,
      createdAt: new Date("2026-07-21T00:00:00.000Z"),
      updatedAt: new Date("2026-07-21T00:00:00.000Z"),
      startedAt: null,
      stoppedAt: null,
      targetLinks: [{ id: "target-1", projectId: "project-1", url: "https://target.test/", anchor: null, description: null, linkFormat: "plain_url", createdAt: new Date("2026-07-21T00:00:00.000Z") }],
      stopLists: [],
      jobs: [],
    };
    const completedRun = {
      id: "run-prev",
      projectId: "project-1",
      sequence: 0,
      status: "completed",
      executionOwner: "vnext",
      executionAdmittedAt: verifiedAt,
      budgetMaxUsd: 0.26,
      startedById: null,
      startedAt: verifiedAt,
      pausedAt: null,
      stoppedAt: null,
      completedAt: verifiedAt,
      createdAt: verifiedAt,
      updatedAt: verifiedAt,
    };
    const queuedRun = { ...completedRun, id: "run-1", sequence: 1, status: "queued", completedAt: null };
    const tx: Record<string, unknown> = {
      $executeRaw: async () => 1,
      placementPool: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
      project: { findUnique: async () => project, update: async ({ data }: { data: Record<string, unknown> }) => ({ ...project, ...data }), updateMany: async () => ({ count: 1 }) },
      projectRun: {
        findFirst: async () => completedRun,
        findMany: async () => [],
        findUnique: async () => queuedRun,
        create: async () => queuedRun,
        update: async ({ data }: { data: Record<string, unknown> }) => ({ ...queuedRun, ...data }),
      },
      projectRunSelectionDecision: { createMany: async () => ({ count: 1 }) },
      placementConveyor: { findMany: async () => [], update: async () => ({}), updateMany: async () => ({ count: 0 }) },
      placementConveyorAttempt: { findFirst: async () => null, findMany: async () => [] },
      placementMutationIntent: { findFirst: async () => null },
      budgetLedgerEntry: { findMany: async () => [] },
      vNextCandidateCanaryAuthority: { findMany: async () => [] },
      crowdPlacementPlan: { count: async () => 1 },
      job: { create: async () => ({}), findMany: async () => [], updateMany: async () => ({ count: 0 }) },
      emailAccount: { update: async () => ({}), updateMany: async () => ({ count: 0 }) },
    };
    const prisma: Record<string, unknown> = {
      $transaction: async (cb: (client: Record<string, unknown>) => unknown) => cb(tx),
      project: tx.project,
      projectRun: { findMany: async () => [], findFirst: async () => null, update: (tx.projectRun as { update: unknown }).update },
      projectRunSelectionDecision: tx.projectRunSelectionDecision,
      placementConveyor: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
      placementConveyorAttempt: { findMany: async () => [] },
      budgetLedgerEntry: { findMany: async () => [] },
      vNextCandidateCanaryAuthority: { findMany: async () => [] },
      placementMutationIntent: { findFirst: async () => null },
      site: { findMany: async () => [readySite] },
      proxyEndpoint: { findMany: async () => [] },
      emailAccount: { findMany: async () => [{ id: "mail-1", status: "available", secretRef: "synthetic-mail" }] },
      crowdPlacementPlan: { count: async () => 1 },
      domainJourney: { findMany: async () => [] },
      vNextAdapterCandidateDraft: {
        findUnique: async () => ({
          id: "candidate-ready",
          siteId: readySite.id,
          status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE,
          site: { id: readySite.id, domain: readySite.domain, automationAllowed: true },
        }),
      },
    };
    const route = mode === "candidate-canary"
      ? {
          route: "UNKNOWN",
          reasonCode: "VNEXT_CANDIDATE_READY",
          adapterEligibilityClass: "PARTIAL",
          executorKind: "BOUNDED_ADAPTIVE_AGENT",
          candidateId: "candidate-ready",
          candidateRef: "adapter-candidate-draft:candidate-ready",
          candidateHash: `sha256:${"c".repeat(64)}`,
          accountRouteKind: "FRESH_REGISTRATION",
          semanticExecutorKind: "SEMANTIC_BROWSER",
          mailboxRequired: true,
        }
      : {
          route: "KNOWN",
          reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
          adapterEligibilityClass: "EXECUTABLE",
          adapterVersionId: "adapter-version-ready",
          accountRouteKind: "FRESH_REGISTRATION",
          executorKind: "BOUNDED_ADAPTIVE_AGENT",
          semanticExecutorKind: "SEMANTIC_BROWSER",
          mailboxRequired: true,
        };
    const projects = new ProjectsService(
      prisma as never,
      { write: async () => undefined } as never,
      {} as never,
      { getActiveResourceIds: async () => new Set(), acquireJobLeasesTx: async () => [], releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never,
      { listProjectPlans: async () => [] } as never,
      conveyorService as never,
      { list: async () => [], acceptedCounts: async () => new Map() } as never,
      { resolveConveyorRoute: async () => route } as never,
      config as never,
    );
    Object.assign(projects, { workerRuntime });
    return { projects, getCaptured: () => captured };
  }

  it("produces baseline HEAD 81b88a36 intentHash literal on an ordinary project start", async () => {
    const stack = makeStack("ordinary");
    await stack.projects.start("project-1", "operator-1");
    const captured = stack.getCaptured();
    expect(captured).not.toBeNull();
    expect(captured).not.toHaveProperty("acknowledgedRegistrationPredecessors");
    expect(captured!.intentHash).toBe(HEAD_81B88A36_PROJECTS_INTENT_HASH.ORDINARY_PROJECT_START);
  });

  it("produces baseline HEAD 81b88a36 intentHash literal on implicit and clean-site explicit approved canaries, and diverges only when acknowledging predecessors", async () => {
    const implicit = makeStack("approved-canary");
    await implicit.projects.start("project-1", "operator-1", {
      canary: { domain: "site-ready.test", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" },
    } as never);
    expect(implicit.getCaptured()).not.toHaveProperty("acknowledgedRegistrationPredecessors");
    expect(implicit.getCaptured()!.intentHash).toBe(HEAD_81B88A36_PROJECTS_INTENT_HASH.IMPLICIT_APPROVED_CANARY);

    const cleanExplicit = makeStack("approved-canary");
    await cleanExplicit.projects.start("project-1", "operator-1", {
      canary: { domain: "site-ready.test", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1", maxRegistrationSubmissions: 1 },
    } as never);
    expect(cleanExplicit.getCaptured()).not.toHaveProperty("acknowledgedRegistrationPredecessors");
    expect(cleanExplicit.getCaptured()!.intentHash).toBe(HEAD_81B88A36_PROJECTS_INTENT_HASH.IMPLICIT_APPROVED_CANARY);

    const acknowledged = makeStack("approved-canary", [submitted("cred-stale")]);
    await acknowledged.projects.start("project-1", "operator-1", {
      canary: { domain: "site-ready.test", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1", maxRegistrationSubmissions: 1 },
    } as never);
    expect(acknowledged.getCaptured()!.acknowledgedRegistrationPredecessors).toEqual([projectAccountRef("cred-stale")]);
    expect(acknowledged.getCaptured()!.intentHash).not.toBe(HEAD_81B88A36_PROJECTS_INTENT_HASH.IMPLICIT_APPROVED_CANARY);
  });

  it("produces baseline HEAD 81b88a36 intentHash literal on implicit and clean-site explicit candidate canaries, and diverges only when acknowledging predecessors", async () => {
    const implicit = makeStack("candidate-canary");
    await implicit.projects.startCandidateCanary("project-1", "operator-1", {
      siteId: "site-ready",
      candidateId: "candidate-ready",
      maxCaptchaSolves: 0,
    });
    expect(implicit.getCaptured()).not.toHaveProperty("acknowledgedRegistrationPredecessors");
    expect(implicit.getCaptured()!.intentHash).toBe(HEAD_81B88A36_PROJECTS_INTENT_HASH.IMPLICIT_CANDIDATE_CANARY);

    const cleanExplicit = makeStack("candidate-canary");
    await cleanExplicit.projects.startCandidateCanary("project-1", "operator-1", {
      siteId: "site-ready",
      candidateId: "candidate-ready",
      maxCaptchaSolves: 0,
      maxRegistrationSubmissions: 1,
    });
    expect(cleanExplicit.getCaptured()).not.toHaveProperty("acknowledgedRegistrationPredecessors");
    expect(cleanExplicit.getCaptured()!.intentHash).toBe(HEAD_81B88A36_PROJECTS_INTENT_HASH.IMPLICIT_CANDIDATE_CANARY);

    const acknowledged = makeStack("candidate-canary", [submitted("cred-stale")]);
    await acknowledged.projects.startCandidateCanary("project-1", "operator-1", {
      siteId: "site-ready",
      candidateId: "candidate-ready",
      maxCaptchaSolves: 0,
      maxRegistrationSubmissions: 1,
    });
    expect(acknowledged.getCaptured()!.acknowledgedRegistrationPredecessors).toEqual([projectAccountRef("cred-stale")]);
    expect(acknowledged.getCaptured()!.intentHash).not.toBe(HEAD_81B88A36_PROJECTS_INTENT_HASH.IMPLICIT_CANDIDATE_CANARY);
  });
});
