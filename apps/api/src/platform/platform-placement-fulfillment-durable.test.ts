import { structuredPageStateEventId } from "./placement-fulfillment-durable-internal";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { expectedAccountProofRef, expectedIdentityDiscoveryRef } from "./platform-account-proof-authority";
import { assertAccountProofSubject } from "./platform-account-proof";
import { createHash, createHmac } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { computeStructuredPageStateHashes, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_RESULT_PATH, MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, mailboxMagicLinkVerificationIdentity, parseCanonicalStructuredPageState, parseFulfillmentAdvancedCaptchaAuthority, toSafeAccessibleName, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { assertFulfillmentMutationWorkScope, assertFulfillmentProxyCostLineageTx, assertVNextAdapterApproval, bindFulfillmentProxy, confirmedCandidateReplayMismatch, confirmedSemanticAdapterDrift, durableCanonicalTrace, EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS, EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS, emailVerificationFactWithProofTx, freshCredentialConfirmationLineage, fulfillmentMutationGrantOrigins, fulfillmentMutationRequestCeiling, fulfillmentWorkClaimCeiling, invalidateDegradedSemanticAdapterTx, invalidateFailedCandidateReplayTx, isRolledBackTransactionConflict, PlatformFulfillmentMutationAuthority, PlatformFulfillmentPublicVerificationAuthority, PrismaPlacementFulfillmentRepository, recordVNextReplayCandidate, recoverSubmittedLoginMailVerificationTx, releaseNeverSubmittedRegistrationResourcesTx, retryEmailVerificationTransaction, selectFulfillmentEntryCandidate, submittedLoginMailRecoveryAuthorizationValid, submittedRegistrationAuthRecoverySource } from "./platform-placement-fulfillment-durable";
import { CanonicalTraceCompiler, ExecutionPlanner, PublicPlacementVerifier, type CanonicalTraceStep, type PlacementIntentRef } from "./platform-placement-fulfillment";
import { mutationReconciliationReceiptRef, mutationSettlementReceiptRef, PrismaMutationAdmission } from "./platform-mutation-admission";
import { submittedEmailVerificationReservationEnded, submittedEmailVerificationTerminalMailboxFailure, verificationArtifactClaimEventId, verificationArtifactConsumedEventId } from "./placement-fulfillment-durable-internal";
import { canonicalFact, shouldRetrySubmittedEmailDelivery } from "./placement-fulfillment-durable-internal";
import { registrationLabelCheckPlannedTx } from "./placement-fulfillment-durable-internal";
import { planVNextCandidateSemanticReplay } from "./platform-vnext-semantic-adapter";
import { forecastProjectRouteCost } from "./platform-provider-cost";
import { stableSerialize } from "./platform-domain";
import { VNEXT_LOGIN_PROOF_APPROVAL_STAGE, VNEXT_LOGIN_PROOF_ROUTE_REASON, VNEXT_LOGIN_PROOF_WRITER, compileVNextLoginProofAdapter, loginProofApprovalHash, loginProofPolicyReference } from "./platform-vnext-login-proof-adapter";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import { mailboxVerificationArtifactId } from "@veriflow/shared";
import { clearLoginEmailConfirmationBindings, loginEmailConfirmationBinding, loginEmailConfirmationBindingCount } from "./login-email-confirmation-binding-store";
import { directedLoginEligible } from "./platform-placement-fulfillment-durable";

describe("M3 durable PlacementFulfillment", () => {
  it("resumes persisted public verification after hours of moderation without another write", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    Object.assign(accepted.payload.state, { milestone: "PLACEMENT_DISPATCHED", placementState: "PERSISTED", candidatePublicUrl: "https://site.test/public/one" });
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "VERIFY_PUBLIC";
    Object.assign(fixture.db.attempt, { placementWrites: 1, verifiedPublic: false, placementEvidenceId: null });
    fixture.db.mutationIntents.push({ id: "mutation-public-wait", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1, status: "SETTLED", reconciledAt: now });
    const first = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in first)) throw new Error("expected claim");
    await fixture.repository.settle(workRef, "worker_one", { schemaVersion: "fulfillment-worker-receipt/v1", workRef, generation: first.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(), fact: { kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-link-not-observed" } });
    const next = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(next.payload.work).toMatchObject({ kind: "VERIFY_PUBLIC", notBefore: "2026-08-17T12:01:00.000Z" });
    now = new Date("2026-08-17T14:00:00.000Z");
    // The conveyor reacquires the expired parent lease; original start time
    // and published mutation remain unchanged.
    fixture.db.attempt.leaseExpiresAt = new Date(now.getTime() + 30 * 60_000);
    const resumed = await fixture.repository.claim(next.id, "worker_two");
    expect(resumed).toMatchObject({ claim: { kind: "VERIFY_PUBLIC", claimAttempt: 1 }, current: { placementState: "PERSISTED" } });
    now = new Date("2026-08-17T14:00:10.000Z");
    await expect(fixture.repository.renewPublicVerificationClaim(next.id, "worker_two")).resolves.toHaveProperty("claimExpiresAt");
    expect(fixture.db.mutationIntents).toHaveLength(1);
    expect(fixture.db.attempt.placementWrites).toBe(1);
  });

  it("does not retry resource selection when the attempt already records a registration submit", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    fixture.db.attempt.registrationSubmits = 1;
    await fixture.repository.settle(workRef, "worker_one", { ...stoppedReceipt(workRef, 1, now), fact: {
      kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "registration-resource-no-claimable-mailbox",
    } });
    expect(fixture.queue.effects).toEqual([workRef]);
    expect(fixture.db.attempt.blockerCode).toBe("resource-retry-conflicts-with-mutation-history");
  });
  it("persists a resource wait, survives lost delivery and refuses an early claim", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const receipt = { ...stoppedReceipt(workRef, 1, now), fact: { kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "registration-resource-no-claimable-mailbox" } };
    await fixture.repository.settle(workRef, "worker_one", receipt);
    const next = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect((next.payload as any).work).toMatchObject({ kind: "OBSERVE_CURRENT_STATE", notBefore: "2026-08-17T12:00:30.000Z" });
    expect(fixture.queue.effects).toEqual([workRef]);
    await expect(fixture.repository.claim(next.id, "worker_two")).rejects.toThrow("FULFILLMENT_WORK_NOT_DUE");
    await fixture.repository.settle(workRef, "worker_one", receipt);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(2);
    now = new Date(now.getTime() + 31_000);
    await fixture.repository.recover();
    expect(fixture.queue.effects).toContain(next.id);
    const resumed = await fixture.repository.claim(next.id, "worker_two");
    expect(resumed).toMatchObject({ current: { automaticRecovery: { stage: "OBSERVE_CURRENT_STATE", attempts: 1 }, credentialRef: null } });
  });
  it("recovers a lost handoff before the conveyor lease expires", async () => {
    const fixture = harness();
    const original = fixture.db.platformRun.findMany.bind(fixture.db.platformRun);
    vi.spyOn(fixture.db.platformRun, "findMany").mockImplementation(async (query: any) => query.where.events
      ? fixture.db.events.some((event) => event.eventType === "FULFILLMENT_ACCEPTED") ? [] : [{ intentId: "attempt-1" }] as any
      : original(query));
    await fixture.repository.recover();
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_ACCEPTED")).toHaveLength(1);
    expect(fixture.queue.effects).toHaveLength(1);
    await fixture.repository.recover();
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_ACCEPTED")).toHaveLength(1);
    expect(fixture.queue.effects).toHaveLength(1);
  });

  it("settles a stopped handoff without handing out live execution", async () => {
    const fixture = harness();
    fixture.db.attempt.conveyor.status = "STOP_REQUESTED";
    const original = fixture.db.platformRun.findMany.bind(fixture.db.platformRun);
    vi.spyOn(fixture.db.platformRun, "findMany").mockImplementation(async (query: any) => query.where.events
      ? fixture.db.events.some((event) => event.eventType === "FULFILLMENT_ACCEPTED") ? [] : [{ intentId: "attempt-1" }] as any
      : original(query));
    await fixture.repository.recover();
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "operator-stop-requested" });
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toBe(false);
  });

  it("retries a rolled-back handoff without duplicating its durable receipt", async () => {
    const fixture = harness();
    vi.spyOn(fixture.db, "$transaction").mockRejectedValueOnce({ code: "P2034" });
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_ACCEPTED")).toHaveLength(1);
    expect(fixture.queue.effects).toHaveLength(1);
  });

  it("settles already handed-off ownerless LIVE work without giving it to a worker", async () => {
    const fixture = harness();
    fixture.db.attempt.conveyor.projectRunId = null;
    fixture.db.attempt.conveyor.policy.allowedEffects = "LIVE";
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);

    await expect(fixture.repository.claim(fixture.queue.effects[0]!, "worker_one"))
      .resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.attempt).toMatchObject({
      status: "TERMINAL",
      outcome: "POLICY_BLOCKED",
      blockerCode: "ownerless-live-conveyor-retired",
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toBe(false);
  });

  it("requires the immutable provider-cost quote before project-owned execution", async () => {
    const fixture = harness();
    delete fixture.db.attempt.conveyor.policy.providerCostForecast;
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);

    await expect(fixture.repository.claim(fixture.queue.effects[0]!, "worker_one"))
      .rejects.toThrow("PROJECT_PROVIDER_COST_FORECAST_REQUIRED");
  });

  it("does not invent canonical ledger spend for an explicitly prepaid execution route", async () => {
    const budgets = { reserveTx: vi.fn(async () => ({})), commitTx: vi.fn(async () => ({})) };
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.projectRunId = "project-run-1";
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);

    const claimed = await fixture.repository.claim(fixture.queue.effects[0]!, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected project claim");
    expect(budgets.reserveTx).not.toHaveBeenCalled();
    expect(budgets.commitTx).not.toHaveBeenCalled();
  });

  it("projects advanced CAPTCHA authority from the exact current worker claim", async () => {
    const fixture = harness();
    const contract = vnextSemanticContract();
    Object.assign(fixture.db.attempt, {
      route: "KNOWN",
      adapterVersionId: "version-known",
      adapterVersion: {
        id: "version-known",
        adapterId: "adapter-known",
        contract,
        adapter: { id: "adapter-known", type: "exact", status: "production" },
        bindings: [{ domain: "site.test", adapterId: "adapter-known", adapterVersionId: "version-known" }],
        vnextApproval: {
          revokedAt: null,
          domain: contract.exactDomain,
          contractHash: contract.contractHash,
          candidateRef: contract.candidateRef,
          publicEvidenceId: contract.publicEvidenceId,
        },
      },
    });
    fixture.db.attempt.conveyor.policy = { ...fixture.db.attempt.conveyor.policy, captchaSolves: 1 };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "REGISTER";

    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected project claim");
    expect(claimed.execution.advancedCaptchaAuthority).toMatchObject({
      schemaVersion: "fulfillment-advanced-captcha-authority/v1",
      authorityRef: expect.stringMatching(/^adapter-version:/u),
      runId: claimed.claim.runId,
      workRef: claimed.claim.workRef,
      fulfillmentRef: claimed.claim.fulfillmentRef,
      conveyorAttemptId: claimed.execution.conveyorAttemptId,
      workerId: "worker_one",
      claimAttempt: claimed.claim.claimAttempt,
      leaseGeneration: claimed.execution.leaseGeneration,
      maxSolves: 1,
    });
    const renewed = await fixture.repository.renewCaptchaClaim(claimed.claim.workRef, "worker_one");
    expect(renewed).toMatchObject({ advancedCaptchaAuthority: { authorityRef: "adapter-version:version-known" } });
    expect(() => parseFulfillmentAdvancedCaptchaAuthority(renewed.advancedCaptchaAuthority, {
      claim: claimed.claim,
      conveyorAttemptId: claimed.execution.conveyorAttemptId,
      leaseGeneration: claimed.execution.leaseGeneration,
      workerId: "worker_one",
      now: new Date("2026-08-17T12:00:00.000Z").getTime(),
    })).not.toThrow();
    await expect(fixture.repository.renewCaptchaClaim(claimed.claim.workRef, "worker_one"))
      .resolves.toMatchObject({ advancedCaptchaAuthority: { authorityRef: "adapter-version:version-known" } });
  });

  it("extends a current REGISTER claim for bounded resource preparation without CAPTCHA authority", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "REGISTER";
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected project claim");

    const renewed = await fixture.repository.renewRegistrationResourceClaim(claimed.claim.workRef, "worker_one");

    expect(Date.parse(renewed.claimExpiresAt)).toBeGreaterThan(Date.parse(claimed.claim.claimExpiresAt));
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED")).toBe(true);
  });

  it("reserves the proxy safe maximum but commits the configured per-use cost", async () => {
    const budgets = {
      reserveTx: vi.fn(async () => ({ status: "RESERVED" })),
      commitTx: vi.fn(async () => ({ status: "COMMITTED" })),
    };
    const fixture = harness(undefined, undefined, undefined, budgets);
    const pool = {
      id: "pool-1", provider: "provider-a", costModel: "per_request",
      perUseCostUsd: 0.0125, perUseSafeMaximumUsd: 0.02, updatedAt: new Date("2026-08-24T00:00:00.000Z"),
    };
    const endpoint = { id: "proxy-1", poolId: pool.id, secretRef: null, protocol: "http", host: "proxy.test", port: 8080 };
    fixture.db.attempt.site.requiresProxy = true;
    fixture.db.attempt.conveyor.targetLink.projectId = "project-1";
    fixture.db.attempt.conveyor.policy.providerCostForecast = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER", accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: false,
      requiresProxy: true, proxyPools: [pool], maxCaptchaSolves: 0,
    }, { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID" ? "true" : undefined });
    (fixture.db as any).proxyEndpoint = {
      findFirst: vi.fn(async () => endpoint),
      findUnique: vi.fn(async () => ({ ...endpoint, pool })),
    };
    (fixture.db as any).resourceLease = {
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(async () => ({ id: "proxy-lease-1" })),
    };

    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    await fixture.repository.claim(fixture.queue.effects[0]!, "worker_one");

    expect(budgets.reserveTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      operation: "PROXY_USE", projectedUsd: 0.02, provider: "proxy-pool:pool-1",
    }));
    expect(budgets.commitTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actualUsd: 0.0125,
      usageReceipt: expect.objectContaining({ billable: "configured_per_use_tariff" }),
    }));
  });

  it("fences one supervised handoff and resumes only anonymous verification", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const originalWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(originalWorkRef, "worker_one");
    await fixture.repository.settle(originalWorkRef, "worker_one", {
      ...stoppedReceipt(originalWorkRef, 1, now),
      fact: { kind: "WORK_STOPPED", disposition: "HUMAN_REQUIRED", next: "OPERATOR", diagnosticRef: "operator-action-required" },
    });
    const project = { id: "project-1", status: "manual_review" };
    const projectRun = { id: "project-run-1", projectId: project.id, status: "manual_review", project };
    fixture.db.attempt.conveyor.projectRun = projectRun;

    const started = await fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Complete the blocked site step");
    await expect(fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Resume the same handoff"))
      .resolves.toMatchObject({ state: "ACTIVE", entryUrl: "https://site.test/" });
    expect(started).toMatchObject({ state: "ACTIVE", mode: "ISOLATED_OPERATOR_BROWSER", resultClass: "HUMAN_ASSISTED" });
    expect(fixture.db.resourceLeases).toHaveLength(1);
    expect(fixture.db.attempt.operatorInterventions).toBe(1);

    await expect(fixture.repository.completeSupervisedBrowserHandoff("run-1", "operator-1", undefined as never, "Public result saved"))
      .rejects.toThrow("SUPERVISED_HANDOFF_URL_INVALID");
    expect(fixture.db.placementAttempts).toHaveLength(0);

    const completed = await fixture.repository.completeSupervisedBrowserHandoff("run-1", "operator-1", "https://site.test/public/result", "Public result saved");

    expect(completed).toMatchObject({ state: "VERIFYING", resultClass: "HUMAN_ASSISTED", publicUrl: "https://site.test/public/result" });
    expect(fixture.db.placementAttempts).toEqual([expect.objectContaining({ placementKind: "human_assisted", status: "PERSISTED", mutationIntentId: null })]);
    expect(fixture.db.mutationIntents).toHaveLength(0);
    expect(fixture.db.resourceLeases[0]).toMatchObject({ status: "released", reason: "vnext_supervised_browser_handoff_completed" });
    expect(fixture.db.attempt).toMatchObject({ status: "RUNNING", stage: "RECONCILING", placementWrites: 1, operatorInterventions: 1 });
    const verificationWork = fixture.db.events.find((event) => event.id === fixture.queue.effects.at(-1));
    expect(verificationWork?.payload.work).toMatchObject({ kind: "VERIFY_PUBLIC" });

    const verificationWorkRef = verificationWork.id;
    await fixture.repository.claim(verificationWorkRef, "worker_two");
    const verification = {
      siteId: "site-1", canonicalOrigin: "https://site.test", publicUrl: "https://site.test/public/result",
      targetUrl: "https://target.test/", observedHref: "https://target.test/", observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      checkedAt: now.toISOString(), context: { mode: "ANONYMOUS", generation: 2, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
    } as const;
    const fact = await new PlatformFulfillmentPublicVerificationAuthority(fixture.db as never, () => now).verify({ workRef: verificationWorkRef, workerId: "worker_two", verification });
    expect(fact).toMatchObject({ kind: "PUBLIC_VERIFICATION_COMPLETED", adapter: { state: "NOT_EMITTED", diagnosticRef: "trace-compile:operator-assisted-result" } });
    await fixture.repository.settle(verificationWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: verificationWorkRef, generation: verificationWork.payload.work.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact,
    });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "HUMAN_ASSISTED", verifiedPublic: true, operatorInterventions: 1 });
  });

  it("does not derive supervised handoff eligibility from retired candidate scope", async () => {
    const fixture = harness(undefined, undefined, undefined, undefined, "authority-selected");

    await expect(fixture.repository.startSupervisedBrowserHandoff("run-1", "operator-1", "Manual completion"))
      .rejects.toThrow("SUPERVISED_HANDOFF_RUN_NOT_ELIGIBLE");
    await expect(fixture.repository.completeSupervisedBrowserHandoff("run-1", "operator-1", "https://site.test/public/result", "Manual completion"))
      .rejects.toThrow("SUPERVISED_HANDOFF_RUN_NOT_ELIGIBLE");
    expect(fixture.db.resourceLeases).toHaveLength(0);
    expect(fixture.db.placementAttempts).toHaveLength(0);
  });

  it("invalidates every future route to a semantic adapter after site drift", async () => {
    const tx: any = {
      adapter: { update: vi.fn(async () => ({})) },
      adapterVersion: { update: vi.fn(async () => ({})) },
      placementConveyorAttempt: { findUnique: vi.fn(async () => ({ blockerDetail: { candidateRef: "adapter-candidate-draft:origin" } })) },
      vNextAdapterCandidateDraft: {
        findMany: vi.fn(async () => [{ id: "candidate-draft-1", validation: { valid: true, errors: [], evidenceItemCount: 4, correctionSourceCandidateId: "candidate-draft-0" } }]),
        update: vi.fn(async () => ({})),
      },
      $executeRaw: vi.fn(async () => 1),
      adapterFactoryCandidate: { upsert: vi.fn(async () => ({})) },
    };
    const now = new Date("2026-08-24T03:00:00.000Z");

    await invalidateDegradedSemanticAdapterTx(tx, {
      adapterId: "adapter-1", adapterVersionId: "version-1", sourceRunId: "origin-run-1", siteId: "site-1", diagnosticRef: "adapter-replay-action-missing", now,
    });

    expect(tx.adapter.update).toHaveBeenCalledWith({ where: { id: "adapter-1" }, data: { status: "degraded" } });
    expect(tx.vNextAdapterCandidateDraft.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ candidateRef: "adapter-candidate-draft:origin" }) }));
    expect(tx.vNextAdapterCandidateDraft.update).toHaveBeenCalledWith({
      where: { id: "candidate-draft-1" },
      data: {
        status: "REJECTED",
        validation: expect.objectContaining({ valid: true, evidenceItemCount: 4, correctionSourceCandidateId: "candidate-draft-0", invalidation: expect.objectContaining({ kind: "ADAPTER_REPLAY_DEGRADED" }) }),
      },
    });
    expect(tx.adapterFactoryCandidate.upsert).toHaveBeenCalledWith({ where: { siteId: "site-1" }, create: { siteId: "site-1", status: "DEGRADED" }, update: { status: "DEGRADED" } });
  });

  it("degrades an exact adapter only for a confirmed replay mismatch", () => {
    const pageState = passwordVocabularyState();
    expect(confirmedSemanticAdapterDrift({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "adapter-replay-route-mismatch", pageState })).toBe(true);
    expect(confirmedSemanticAdapterDrift({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "secret:fulfillment_secret_access_denied", pageState })).toBe(false);
    expect(confirmedSemanticAdapterDrift({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "adapter-replay-route-mismatch", pageState })).toBe(false);
    expect(confirmedSemanticAdapterDrift({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "adapter-replay-route-mismatch" })).toBe(false);
  });

  it("retires only a candidate with direct replay mismatch evidence", async () => {
    const now = new Date("2026-08-25T00:00:00.000Z");
    const tx: any = {
      vNextAdapterCandidateDraft: {
        findUnique: vi.fn(async () => ({ status: "CANARY_ELIGIBLE", validation: { valid: true, evidenceItemCount: 4 } })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      $executeRaw: vi.fn(async () => 1),
      adapterFactoryCandidate: { upsert: vi.fn(async () => ({})) },
    };
    const pageState = passwordVocabularyState();

    expect(confirmedCandidateReplayMismatch({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "candidate-replay-safe-navigation-ambiguous", pageState })).toBe(true);
    expect(confirmedCandidateReplayMismatch({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "candidate-replay-route-mismatch", pageState })).toBe(false);
    expect(confirmedCandidateReplayMismatch({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "candidate-replay-route-missing", pageState })).toBe(false);

    await expect(invalidateFailedCandidateReplayTx(tx, { candidateId: "candidate-1", siteId: "site-1", diagnosticRef: "candidate-replay-route-mismatch", now })).resolves.toBe(true);
    expect(tx.vNextAdapterCandidateDraft.updateMany).toHaveBeenCalledWith({
      where: { id: "candidate-1", status: "CANARY_ELIGIBLE" },
      data: {
        status: "REJECTED",
        validation: expect.objectContaining({ valid: true, evidenceItemCount: 4, invalidation: expect.objectContaining({ kind: "CANDIDATE_REPLAY_MISMATCH" }) }),
      },
    });
    expect(tx.adapterFactoryCandidate.upsert).toHaveBeenCalledWith({ where: { siteId: "site-1" }, create: { siteId: "site-1", status: "DEGRADED" }, update: { status: "DEGRADED" } });
  });

  it("starts a fresh bounded claim window after one-shot reconciliation reauthorization", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const first = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in first)) throw new Error("expected first claim");
    now = new Date(now.getTime() + 2 * 60 * 60_000);
    fixture.db.attempt.startedAt = now;
    fixture.db.attempt.leaseExpiresAt = new Date(now.getTime() + 60 * 60_000);
    fixture.db.attempt.leaseGeneration += 1;
    fixture.db.events.push({
      id: fixtureReauthorizationEventId(workRef), runId: "run-1", sequence: fixture.db.run.version + 1,
      eventType: "FULFILLMENT_RECONCILIATION_REAUTHORIZED", sourceLane: "VNEXT", createdAt: now,
      payload: {
        schemaVersion: "fulfillment-reconciliation-reauthorized/v1", workRef,
        reauthorizedAt: now.toISOString(), actorId: "operator-1", reason: "Recover original reconciliation", priorClaimAttempt: 1,
      },
    });
    fixture.db.run.version += 1;

    await expect(fixture.repository.claim(workRef, "worker_two")).resolves.toMatchObject({ claim: { claimAttempt: 2 } });
  });

  it("delivers and claims approved exact adapter work while process-wide browser gates are off", async () => {
    const fixture = harness(undefined, { enabled: false });
    enableKnownCaptchaRoute(fixture);

    await expect(fixture.repository.ensure("attempt-1" as PlacementIntentRef)).resolves.toMatch(/^fulfillment:/u);
    expect(fixture.queue.effects).toHaveLength(1);
    await expect(fixture.repository.claim(fixture.queue.effects[0]!, "worker_one"))
      .resolves.toMatchObject({ claim: { kind: "OBSERVE_CURRENT_STATE" } });
  });

  it("permits read-only current-state research after candidate scope expiry", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now, undefined, undefined, undefined, "authority-selected");
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      executionScope: "READONLY",
      allowedEffects: "READONLY",
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    now = new Date("2026-08-17T12:31:00.000Z");

    await expect(fixture.repository.claim(fixture.queue.effects[0]!, "worker_one"))
      .resolves.toMatchObject({ claim: { kind: "OBSERVE_CURRENT_STATE", allowedEffects: "READONLY" } });
  });

  it("reopens only the original terminalized read-only reconciliation", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const workRef = await prepareTerminalReconciliation(fixture, now);

    await expect(fixture.repository.reauthorizeReadOnlyReconciliation("run-1", "operator-1", "Resume original reconciliation"))
      .resolves.toMatchObject({ state: "REAUTHORIZED", runId: "run-1", workRef, mutationIntentId: "mutation-1" });
    expect(fixture.db.attempt).toMatchObject({ status: "RUNNING", stage: "RECONCILING", outcome: null, placementWrites: 1 });
    expect(fixture.db.mutationIntents).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED")).toHaveLength(1);
  });

  it("reauthorizes recovery independently of retired candidate scope", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await prepareTerminalReconciliation(fixture, now);
    (fixture.repository as any).config = { get: (key: string) => key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_ID"
      ? "authority-selected"
      : key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_EXPIRES_AT_EPOCH_SECONDS"
        ? String(Math.floor(now.getTime() / 1_000) + 1_800)
        : key === "VERIFLOW_BUILD_SHA" ? "d".repeat(40) : undefined };
    await expect(fixture.repository.reauthorizeReadOnlyReconciliation("run-1", "operator-1", "Resume original reconciliation"))
      .resolves.toMatchObject({ state: "REAUTHORIZED" });
  });

  it("creates one new read-only reconciliation work after an older runtime already expired the original request", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const originalWorkRef = await prepareTerminalReconciliation(fixture, now);
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    const terminalState = {
      ...accepted.payload.state,
      version: 1,
      milestone: "PLACEMENT_DISPATCHED",
      receiptId: "receipt:expired",
      pendingReconciliation: "PLACEMENT_WRITE",
      candidatePublicUrl: "https://site.test/public/one",
      result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "fulfillment-work-max-age-exceeded" },
    };
    fixture.db.events.push(
      {
        id: fixtureSettledEventId(originalWorkRef), runId: "run-1", sequence: fixture.db.run.version + 1,
        eventType: "FULFILLMENT_WORK_SETTLED", sourceLane: "VNEXT", createdAt: now,
        payload: { schemaVersion: "fulfillment-work-settlement/v1", fact: { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "fulfillment-work-max-age-exceeded" } },
      },
      {
        id: "fixture-expired-reconciliation-state", runId: "run-1", sequence: fixture.db.run.version + 2,
        eventType: "FULFILLMENT_STATE", sourceLane: "VNEXT", createdAt: now,
        payload: { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: terminalState.ref, state: terminalState },
      },
    );
    fixture.db.run.version += 2;
    Object.assign(fixture.db.run, { status: "FAILED", currentStage: "settled", finishedAt: now });

    const recovered = await fixture.repository.reauthorizeReadOnlyReconciliation("run-1", "operator-1", "Resume expired reconciliation");

    expect(recovered).toMatchObject({ state: "REAUTHORIZED", recoveredExpiredSettlement: true, mutationIntentId: "mutation-1" });
    // Root2749: the owner also answers a login confirmation disposal (no workRef); this run has none.
    if (!("workRef" in recovered)) throw new Error("expected a reauthorized reconciliation");
    expect(recovered.workRef).not.toBe(originalWorkRef);
    expect(fixture.queue.effects.at(-1)).toBe(recovered.workRef);
    expect(fixture.db.mutationIntents).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED")).toHaveLength(1);
    expect(fixture.db.events.find((event) => event.id === recovered.workRef)?.payload.work).toMatchObject({ kind: "RECONCILE", generation: 3 });
    expect(fixture.db.run).toMatchObject({ status: "PLACEMENT_SUBMITTED", currentStage: "reconcile", finishedAt: null });
  });

  it("reauthorizes only the existing anonymous verification after a persisted effect", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const request = fixture.db.events.find((event) => event.id === workRef)!;
    request.payload.work.kind = "VERIFY_PUBLIC";
    Object.assign(fixture.db.run, { status: "PLACEMENT_SUBMITTED", currentStage: "verify_public", finishedAt: null });
    Object.assign(fixture.db.attempt, {
      stage: "RECONCILING", placementWrites: 1, verifiedPublic: false, placementEvidenceId: null,
      vnextCandidateCanaryAuthority: { id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false },
    });
    fixture.db.mutationIntents.push({
      id: "mutation-1", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1,
      status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", reconciledAt: now,
    });
    fixture.db.placementAttempts.push({
      id: "placement-1", runId: "run-1", mutationIntentId: "mutation-1", sourceLane: "VNEXT",
      status: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    fixture.queue.effects.length = 0;
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Resume anonymous verification"))
      .rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_WORK_ACTIVE");
    now = new Date("2026-08-17T14:00:00.000Z");

    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Resume anonymous verification"))
      .resolves.toMatchObject({ state: "REAUTHORIZED", runId: "run-1", workRef, mutationIntentId: "mutation-1" });
    expect(fixture.queue.effects).toEqual([workRef]);
    expect(fixture.db.attempt).toMatchObject({ status: "RUNNING", stage: "RECONCILING", leaseGeneration: 2, leaseOwner: expect.stringContaining("public-verification-recovery:") });
    expect(fixture.db.mutationIntents).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").at(-1)?.payload)
      .toMatchObject({ closureKind: "VERIFY_PUBLIC", maxRecoveryClaims: 1, workRef, mutationIntentRef: "mutation-1" });
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Resume anonymous verification"))
      .rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await expect(fixture.repository.claim(workRef, "worker_two")).resolves.toMatchObject({ claim: { claimAttempt: 2 } });
    now = new Date("2026-08-17T14:02:00.000Z");
    await expect(fixture.repository.claim(workRef, "worker_three")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))?.payload.fact)
      .toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "fulfillment-work-recovery-exhausted" });
  });

  it("creates one new verification work if stale delivery wins the recovery race", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    Object.assign(accepted.payload.state, {
      milestone: "PLACEMENT_DISPATCHED", placementState: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    const request = fixture.db.events.find((event) => event.id === workRef)!;
    request.payload.work.kind = "VERIFY_PUBLIC";
    Object.assign(fixture.db.run, { status: "PLACEMENT_SUBMITTED", currentStage: "verify_public", finishedAt: null });
    Object.assign(fixture.db.attempt, {
      stage: "RECONCILING", placementWrites: 1, verifiedPublic: false, placementEvidenceId: null,
    });
    fixture.db.mutationIntents.push({
      id: "mutation-1", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1,
      status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", reconciledAt: now,
    });
    fixture.db.placementAttempts.push({
      id: "placement-1", runId: "run-1", mutationIntentId: "mutation-1", sourceLane: "VNEXT",
      status: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date("2026-08-17T14:00:00.000Z");
    await expect(fixture.repository.claim(workRef, "stale_worker")).resolves.toEqual({ state: "COMPLETED" });
    fixture.db.attempt.vnextCandidateCanaryAuthority = { id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false };
    expect(fixture.db.run).toMatchObject({ status: "FAILED", currentStage: "settled", finishedAt: now });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "fulfillment-work-max-age-exceeded" });
    fixture.db.attempt.blockerCode = "CANONICAL_BROWSER_RUNTIME_NOT_READY:API_BROWSER_EXECUTION_DISABLED";
    fixture.queue.effects.length = 0;

    const recovered = await fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Resume expired anonymous verification");

    expect(recovered).toMatchObject({ state: "REAUTHORIZED", recoveredExpiredSettlement: true, mutationIntentId: "mutation-1" });
    expect(recovered.workRef).not.toBe(workRef);
    expect(fixture.queue.effects).toEqual([recovered.workRef]);
    expect(fixture.db.events.find((event) => event.id === recovered.workRef)?.payload.work).toMatchObject({ kind: "VERIFY_PUBLIC", generation: 3 });
    expect(fixture.db.mutationIntents).toHaveLength(1);
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await expect(fixture.repository.claim(recovered.workRef, "worker_two")).resolves.toMatchObject({ claim: { claimAttempt: 1 } });
    now = new Date("2026-08-17T14:02:00.000Z");
    await expect(fixture.repository.claim(recovered.workRef, "worker_three")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(recovered.workRef))?.payload.fact)
      .toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "fulfillment-work-recovery-exhausted" });
    expect(fixture.db.mutationIntents).toHaveLength(1);
  });

  it("allows exactly one corrective read-only recovery after the first callback terminalizes", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const request = fixture.db.events.find((event) => event.id === workRef)!;
    request.payload.work.kind = "VERIFY_PUBLIC";
    const project = { id: "project-1", status: "manual_review" };
    const projectRun = { id: "project-run-1", projectId: project.id, status: "manual_review", project };
    Object.assign(fixture.db.run, { status: "PLACEMENT_SUBMITTED", currentStage: "verify_public", finishedAt: null });
    Object.assign(fixture.db.attempt, {
      stage: "RECONCILING", placementWrites: 1, verifiedPublic: false, placementEvidenceId: null,
      vnextCandidateCanaryAuthority: { id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false },
    });
    Object.assign(fixture.db.attempt.conveyor, { projectRun });
    fixture.db.mutationIntents.push({
      id: "mutation-1", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1,
      status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", reconciledAt: now,
    });
    fixture.db.placementAttempts.push({
      id: "placement-1", runId: "run-1", mutationIntentId: "mutation-1", sourceLane: "VNEXT",
      status: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    now = new Date("2026-08-17T14:00:00.000Z");
    await fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "First anonymous verification recovery");
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await fixture.repository.claim(workRef, "worker_two");
    now = new Date("2026-08-17T14:00:10.000Z");
    await expect(fixture.repository.renewPublicVerificationClaim(workRef, "worker_two"))
      .resolves.toEqual({ claimExpiresAt: "2026-08-17T14:00:55.000Z" });
    now = new Date("2026-08-17T14:02:00.000Z");
    Object.assign(fixture.db.attempt, {
      status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "public-verification-callback-failed",
      leaseOwner: null, leaseExpiresAt: null, finishedAt: now,
      vnextCandidateCanaryAuthority: { id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false },
    });
    Object.assign(fixture.db.attempt.conveyor, { status: "COMPLETED", finishedAt: now });
    fixture.queue.effects.length = 0;

    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Correct the failed callback once"))
      .resolves.toMatchObject({ state: "REAUTHORIZED", workRef, mutationIntentId: "mutation-1" });
    expect(fixture.queue.effects).toEqual([workRef]);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").map((event) => event.payload.recoveryOrdinal))
      .toEqual([1, 2]);
    expect(fixture.db.mutationIntents).toHaveLength(1);
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "A third recovery is forbidden"))
      .rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await fixture.repository.claim(workRef, "worker_three");
    now = new Date("2026-08-17T14:02:10.000Z");
    await expect(fixture.repository.renewPublicVerificationClaim(workRef, "worker_three"))
      .resolves.toEqual({ claimExpiresAt: "2026-08-17T14:02:55.000Z" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED")).toHaveLength(2);
    now = new Date("2026-08-17T14:04:00.000Z");
    fixture.queue.effects.length = 0;
    await expect((fixture.repository as any).exhaustBoundedRecoveryIfNeeded(workRef)).resolves.toBe(true);
    expect(fixture.queue.effects).toHaveLength(0);
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))?.payload.fact)
      .toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "fulfillment-work-recovery-exhausted" });
  });

  it("creates exactly one corrective verification work after a recovered claim exhausts", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const originalWorkRef = fixture.queue.effects[0]!;
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    Object.assign(accepted.payload.state, {
      milestone: "PLACEMENT_DISPATCHED", placementState: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    const request = fixture.db.events.find((event) => event.id === originalWorkRef)!;
    request.payload.work.kind = "VERIFY_PUBLIC";
    Object.assign(fixture.db.run, { status: "PLACEMENT_SUBMITTED", currentStage: "verify_public", finishedAt: null });
    Object.assign(fixture.db.attempt, {
      stage: "RECONCILING", placementWrites: 1, verifiedPublic: false, placementEvidenceId: null,
    });
    fixture.db.mutationIntents.push({
      id: "mutation-1", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1,
      status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", reconciledAt: now,
    });
    fixture.db.placementAttempts.push({
      id: "placement-1", runId: "run-1", mutationIntentId: "mutation-1", sourceLane: "VNEXT",
      status: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    await fixture.repository.claim(originalWorkRef, "worker_one");
    now = new Date("2026-08-17T14:00:00.000Z");
    await expect(fixture.repository.claim(originalWorkRef, "stale_worker")).resolves.toEqual({ state: "COMPLETED" });
    fixture.db.attempt.blockerCode = "CANONICAL_BROWSER_RUNTIME_NOT_READY:API_BROWSER_EXECUTION_DISABLED";
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };

    const first = await fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "First recovery");
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await fixture.repository.claim(first.workRef, "worker_two");
    now = new Date("2026-08-17T14:02:00.000Z");
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };
    await expect((fixture.repository as any).exhaustBoundedRecoveryIfNeeded(first.workRef)).resolves.toBe(true);

    const second = await fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Final corrective recovery");
    expect(second.workRef).not.toBe(first.workRef);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").map((event) => event.payload.recoveryOrdinal))
      .toEqual([1, 2]);
    expect(fixture.db.mutationIntents).toHaveLength(1);

    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await fixture.repository.claim(second.workRef, "worker_three");
    now = new Date("2026-08-17T14:04:00.000Z");
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };
    await expect((fixture.repository as any).exhaustBoundedRecoveryIfNeeded(second.workRef)).resolves.toBe(true);
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "A third recovery is forbidden"))
      .rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    expect(fixture.db.mutationIntents).toHaveLength(1);
  });

  it("allows one release-fenced read-only correction after three defect-consumed recoveries", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const releaseSha = "d".repeat(40);
    const fixture = harness(() => now, { enabled: true }, releaseSha);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const originalWorkRef = fixture.queue.effects[0]!;
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    Object.assign(accepted.payload.state, {
      milestone: "PLACEMENT_DISPATCHED", placementState: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    const request = fixture.db.events.find((event) => event.id === originalWorkRef)!;
    request.payload.work.kind = "VERIFY_PUBLIC";
    Object.assign(fixture.db.run, { status: "PLACEMENT_SUBMITTED", currentStage: "verify_public", finishedAt: null });
    Object.assign(fixture.db.attempt, {
      stage: "RECONCILING", placementWrites: 1, verifiedPublic: false, placementEvidenceId: null,
    });
    fixture.db.mutationIntents.push({
      id: "mutation-1", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1,
      status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", reconciledAt: now,
    });
    fixture.db.placementAttempts.push({
      id: "placement-1", runId: "run-1", mutationIntentId: "mutation-1", sourceLane: "VNEXT",
      status: "PERSISTED", candidatePublicUrl: "https://site.test/public/one",
    });
    await fixture.repository.claim(originalWorkRef, "worker_one");
    now = new Date("2026-08-17T14:00:00.000Z");
    await expect(fixture.repository.claim(originalWorkRef, "stale_worker")).resolves.toEqual({ state: "COMPLETED" });
    fixture.db.attempt.blockerCode = "CANONICAL_BROWSER_RUNTIME_NOT_READY:API_BROWSER_EXECUTION_DISABLED";
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };

    const first = await fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "First recovery");
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await fixture.repository.claim(first.workRef, "worker_two");
    now = new Date("2026-08-17T14:02:00.000Z");
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };
    await expect((fixture.repository as any).exhaustBoundedRecoveryIfNeeded(first.workRef)).resolves.toBe(true);

    const second = await fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Final corrective recovery");
    expect(second.workRef).not.toBe(first.workRef);
    now = new Date("2026-08-17T16:03:00.000Z");
    await expect((fixture.repository as any).expireWorkIfNeeded(second.workRef)).resolves.toBe(true);
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(second.workRef))?.payload.fact)
      .toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "fulfillment-work-max-age-exceeded" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED" && event.payload.workRef === second.workRef))
      .toHaveLength(0);
    fixture.queue.effects.length = 0;

    const corrected = await fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "Correct one unclaimed recovery");
    expect(corrected).toMatchObject({ state: "REAUTHORIZED", recoveredExpiredSettlement: true, mutationIntentId: "mutation-1" });
    expect(corrected.workRef).not.toBe(second.workRef);
    expect(fixture.queue.effects).toEqual([corrected.workRef]);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").map((event) => event.payload.recoveryOrdinal))
      .toEqual([1, 2, 3]);
    expect(fixture.db.mutationIntents).toHaveLength(1);
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification("run-1", "operator-1", "A fourth recovery is forbidden"))
      .rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await expect(fixture.repository.claim(corrected.workRef, "worker_three"))
      .resolves.toMatchObject({ claim: { kind: "VERIFY_PUBLIC", claimAttempt: 1 } });
    now = new Date("2026-08-17T16:05:00.000Z");
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };
    await expect((fixture.repository as any).exhaustBoundedRecoveryIfNeeded(corrected.workRef)).resolves.toBe(true);
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "Reject a mismatched release fence",
      { expectedPriorRecoveries: 3, expectedLastWorkRef: corrected.workRef, releaseSha: "e".repeat(40) },
    )).rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_CORRECTIVE_FENCE_INVALID");

    const baseSettlement = fixture.db.events.find((event) => event.id === fixtureSettledEventId(originalWorkRef))!;
    const baseDiagnostic = baseSettlement.payload.fact.diagnosticRef;
    baseSettlement.payload.fact.diagnosticRef = "corrective-public-verification-transient";
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "Reject a rewritten base lineage",
      { expectedPriorRecoveries: 3, expectedLastWorkRef: corrected.workRef, releaseSha },
    )).rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    fixture.db.events.find((event) => event.id === baseSettlement.id)!.payload.fact.diagnosticRef = baseDiagnostic;

    const intermediateRecovery = fixture.db.events.filter((event) =>
      event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED")[1]!;
    const intermediateSourceWorkRef = intermediateRecovery.payload.sourceWorkRef;
    intermediateRecovery.payload.sourceWorkRef = originalWorkRef;
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "Reject a broken recovery chain",
      { expectedPriorRecoveries: 3, expectedLastWorkRef: corrected.workRef, releaseSha },
    )).rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    fixture.db.events.find((event) => event.id === intermediateRecovery.id)!.payload.sourceWorkRef = intermediateSourceWorkRef;

    fixture.queue.effects.length = 0;
    const releaseCorrection = await fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "Release-scoped correction after fixed verification defects",
      { expectedPriorRecoveries: 3, expectedLastWorkRef: corrected.workRef, releaseSha },
    );
    expect(releaseCorrection).toMatchObject({ state: "REAUTHORIZED", recoveredExpiredSettlement: true, mutationIntentId: "mutation-1" });
    expect(releaseCorrection.workRef).not.toBe(corrected.workRef);
    expect(fixture.queue.effects).toEqual([releaseCorrection.workRef]);
    expect(fixture.db.mutationIntents).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").at(-1)?.payload)
      .toMatchObject({
        closureKind: "VERIFY_PUBLIC",
        recoveryOrdinal: 4,
        correctiveReleaseSha: releaseSha,
        expectedPreviousWorkRef: corrected.workRef,
      });
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "A stale corrective fence remains forbidden",
      { expectedPriorRecoveries: 3, expectedLastWorkRef: corrected.workRef, releaseSha },
    )).rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    await expect(fixture.repository.claim(releaseCorrection.workRef, "worker_four", "e".repeat(40)))
      .rejects.toThrow("FULFILLMENT_CORRECTIVE_WORK_RELEASE_MISMATCH");
    const releaseClaim = await fixture.repository.claim(releaseCorrection.workRef, "worker_four", releaseSha);
    expect(releaseClaim).toMatchObject({ claim: { kind: "VERIFY_PUBLIC", claimAttempt: 1 } });
    await expect(fixture.repository.claim(releaseCorrection.workRef, "worker_four", releaseSha))
      .rejects.toThrow("FULFILLMENT_CORRECTIVE_WORK_ALREADY_CLAIMED");
    if (!("claim" in releaseClaim)) throw new Error("expected release-corrective claim");
    const requestedBeforeSettlement = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").length;
    await expect(fixture.repository.settle(releaseCorrection.workRef, "worker_four", {
      schemaVersion: "fulfillment-worker-receipt/v1",
      workRef: releaseCorrection.workRef,
      generation: releaseClaim.claim.generation,
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      fact: { kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-runtime:timeout" },
    })).resolves.toMatchObject({
      state: "SETTLED",
      result: { kind: "STOPPED", diagnosticRef: "corrective-public-verification-transient" },
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(requestedBeforeSettlement);
    expect(fixture.db.mutationIntents).toHaveLength(1);
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };
    fixture.queue.effects.length = 0;
    const releaseRecovery = fixture.db.events.filter((event) =>
      event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").at(-1)!;
    const releaseSourceWorkRef = releaseRecovery.payload.sourceWorkRef;
    releaseRecovery.payload.sourceWorkRef = originalWorkRef;
    await expect(fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "Reject a broken release-scoped chain",
      { expectedPriorRecoveries: 4, expectedLastWorkRef: releaseCorrection.workRef, releaseSha },
    )).rejects.toThrow("FULFILLMENT_PUBLIC_VERIFICATION_RECOVERY_ALREADY_USED");
    fixture.db.events.find((event) => event.id === releaseRecovery.id)!.payload.sourceWorkRef = releaseSourceWorkRef;
    const nextReleaseCorrection = await fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "Resume the same persisted placement after another verifier correction",
      { expectedPriorRecoveries: 4, expectedLastWorkRef: releaseCorrection.workRef, releaseSha },
    );
    expect(nextReleaseCorrection).toMatchObject({ state: "REAUTHORIZED", recoveredExpiredSettlement: true, mutationIntentId: "mutation-1" });
    expect(fixture.queue.effects).toEqual([nextReleaseCorrection.workRef]);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").at(-1)?.payload)
      .toMatchObject({ recoveryOrdinal: 5, correctiveReleaseSha: releaseSha, expectedPreviousWorkRef: releaseCorrection.workRef });
    expect(fixture.db.mutationIntents).toHaveLength(1);

    fixture.db.attempt.vnextCandidateCanaryAuthority = null;
    const policyClaim = await fixture.repository.claim(nextReleaseCorrection.workRef, "worker_five", releaseSha);
    if (!("claim" in policyClaim)) throw new Error("expected policy-corrective claim");
    fixture.db.attempt.vnextCandidateCanaryAuthority = {
      id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false,
    };
    await expect(fixture.repository.settle(nextReleaseCorrection.workRef, "worker_five", {
      schemaVersion: "fulfillment-worker-receipt/v1",
      workRef: nextReleaseCorrection.workRef,
      generation: policyClaim.claim.generation,
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      fact: {
        kind: "WORK_STOPPED",
        disposition: "POLICY",
        next: "NONE",
        diagnosticRef: "vnext-candidate-canary-public-link-class-mismatch",
      },
    })).resolves.toMatchObject({
      state: "SETTLED",
      result: { kind: "STOPPED", diagnosticRef: "vnext-candidate-canary-public-link-class-mismatch" },
    });
    fixture.queue.effects.length = 0;
    const afterPolicyCorrection = await fixture.repository.reauthorizeReadOnlyPublicVerification(
      "run-1", "operator-1", "Resume after a fixed public-link compatibility defect",
      { expectedPriorRecoveries: 5, expectedLastWorkRef: nextReleaseCorrection.workRef, releaseSha },
    );
    expect(afterPolicyCorrection).toMatchObject({ state: "REAUTHORIZED", recoveredExpiredSettlement: true, mutationIntentId: "mutation-1" });
    expect(fixture.queue.effects).toEqual([afterPolicyCorrection.workRef]);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_RECONCILIATION_REAUTHORIZED").at(-1)?.payload)
      .toMatchObject({ recoveryOrdinal: 6, correctiveReleaseSha: releaseSha, expectedPreviousWorkRef: nextReleaseCorrection.workRef });
    expect(fixture.db.mutationIntents).toHaveLength(1);
  });


  it.each(["FULL_FLOW", "ACCOUNT_PROOF"])("creates a fresh attempt after pre-submit captcha dispatch uncertainty for legacy %s", async scope => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy.executionScope=scope;
    delete fixture.db.attempt.conveyor.policy.routeFence;
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const claim = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claim)) throw new Error("expected active claim");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, claim.claim.generation, now),
      fact: {
        kind: "WORK_STOPPED",
        disposition: "INDETERMINATE",
        next: "OPERATOR",
        diagnosticRef: "captcha:dispatch_uncertain",
      },
    })).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "captcha:dispatch_uncertain" });
    expect(fixture.db.nextAttempt).toMatchObject({
      conveyorId: fixture.db.attempt.conveyorId,
      status: "PENDING",
      stage: "QUEUED",
      attemptNumber: 2,
      domain: fixture.db.attempt.domain,
    });
  });

  // D-U7 (LEAD DECISIONS section 3, D20): our broken mailbox after a submitted registration no longer queues a second
  // registration on the site; the account there may exist.
  it("creates NO successor attempt after submitted registration hits mailbox auth failure (D-U7)", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    fixture.db.attempt.registrationSubmits = 1;
    const workRef = fixture.queue.effects[0]!;
    const claim = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claim)) throw new Error("expected active claim");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, claim.claim.generation, now),
      fact: {
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "NEW_INTENT",
        diagnosticRef: "email-verification-mail-timeout:imap_auth_failed",
      },
    })).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "email-verification-mail-timeout:imap_auth_failed" });
    expect(fixture.db.nextAttempt).toBeFalsy();
  });


  // D-U7: the missing-mail probe proving no activation is final; a successor would register a second account.
  it("creates NO successor attempt after a missing-mail login probe proves no activation (D-U7)", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    fixture.db.attempt.registrationSubmits = 1;
    const workRef = fixture.queue.effects[0]!;
    const claim = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claim)) throw new Error("expected active claim");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, claim.claim.generation, now),
      fact: {
        kind: "WORK_STOPPED",
        disposition: "UNSUPPORTED",
        next: "NEW_INTENT",
        diagnosticRef: "fresh-login-effect-absent-after-missing-verification-mail",
      },
    })).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "fresh-login-effect-absent-after-missing-verification-mail" });
    expect(fixture.db.nextAttempt).toBeFalsy();
  });

  // D-U7 (LEAD DECISIONS section 3): after a submitted registration, an e-mail verification failure never queues a
  // second registration, whatever its diagnostic; before any submit the decision is unchanged.
  it.each([
    ["mail never arrived, retries exhausted", 1, "TRANSIENT", "RETRY_LATER", "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message", false],
    ["mail never arrived, short diagnostic", 1, "TRANSIENT", "RETRY_LATER", "email-verification-mail-timeout:no_related_verification_message", false],
    ["our mailbox refused its credentials", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-mail-timeout:imap_auth_failed", false],
    ["our mailbox refused its credentials, detailed", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-mail-timeout:verification_mailbox_timeout:imap_auth_failed", false],
    ["the missing-mail probe login proved no activation", 1, "UNSUPPORTED", "NEW_INTENT", "fresh-login-effect-absent-after-missing-verification-mail", false],
    ["the reservation ended", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-mail-timeout:verification_reservation_ended", false],
    ["ambiguous mail", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-mail:ambiguous", false],
    ["rejected mail", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-mail:rejected", false],
    ["an invalid reservation", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-mail:email_verification_reservation_invalid", false],
    ["an undeclared candidate", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-admission:vnext_candidate_email_verification_not_declared", false],
    ["a binder refusal", 1, "UNSUPPORTED", "NEW_INTENT", "email-verification-admission:email_verification_artifact_reused", false],
    ["an unproven verification", 1, "INDETERMINATE", "NEW_INTENT", "reconciliation:email_verification_submit:indeterminate", false],
    // Unchanged: before any submit, an uncertain CAPTCHA dispatch still gets a fresh attempt, and nothing else does.
    ["pre-submit captcha dispatch uncertainty", 0, "INDETERMINATE", "OPERATOR", "captcha:dispatch_uncertain", true],
    ["a pre-submit e-mail diagnostic", 0, "TRANSIENT", "RETRY_LATER", "email-verification-mail-timeout:no_related_verification_message", false],
    ["captcha dispatch uncertainty after a submit", 1, "INDETERMINATE", "OPERATOR", "captcha:dispatch_uncertain", false],
  ] as const)("decides a successor attempt on an uncapped conveyor (D-U7): %s", (_label, registrationSubmits, disposition, next, diagnosticRef, expected) => {
    const attempt = { conveyor: { projectRunId: "project-run-1" }, attemptNumber: 1, registrationSubmits, placementWrites: 0, verifiedPublic: false };
    const state = { result: { kind: "STOPPED", disposition, next, diagnosticRef } };
    expect(shouldRetrySubmittedEmailDelivery(attempt, state as never)).toBe(expected);
  });

  // ---------------------------------------------------------------------------------------------------------------
  // One-attempt cap (VERIFLOW-ONE-ATTEMPT-LOCAL-IMPLEMENTATION-20260918).
  // The bounded candidate canary is authorised for ONE attempt on ONE site. On eca0552, D-U7 already forbids
  // post-submit email-verification retries (submits >= 1), while pre-submit captcha:dispatch_uncertain (submits = 0)
  // still creates a successor on an uncapped conveyor; these prove the cap stops that live retry path non-vacuously
  // and holds across all historical retry diagnostics.
  // ---------------------------------------------------------------------------------------------------------------

  const RETRY_DIAGNOSTICS = [
    { name: "pre-submit captcha dispatch uncertainty", submits: 0, disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "captcha:dispatch_uncertain" },
    { name: "submitted registration hits mailbox auth failure", submits: 1, disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:imap_auth_failed" },
    { name: "missing-mail login probe proves no activation", submits: 1, disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "fresh-login-effect-absent-after-missing-verification-mail" },
  ] as const;

  async function settleWithDiagnostic(fixture: ReturnType<typeof harness>, now: Date, spec: (typeof RETRY_DIAGNOSTICS)[number]) {
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    fixture.db.attempt.registrationSubmits = spec.submits;
    const workRef = fixture.queue.effects[0]!;
    const claim = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claim)) throw new Error("expected active claim");
    return fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, claim.claim.generation, now),
      fact: { kind: "WORK_STOPPED", disposition: spec.disposition, next: spec.next, diagnosticRef: spec.diagnosticRef },
    });
  }

  for (const spec of RETRY_DIAGNOSTICS) {
    it(`creates NO successor after ${spec.name} when the conveyor caps total attempts at one`, async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const fixture = harness(() => now);
      fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = 1;

      await expect(settleWithDiagnostic(fixture, now, spec)).resolves.toMatchObject({ state: "SETTLED" });

      expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: spec.diagnosticRef });
      expect(fixture.db.nextAttempt).toBeNull();
    });
  }

  it("still creates a successor when the cap is above the current attempt number", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = 2;

    await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.nextAttempt).toMatchObject({ status: "PENDING", attemptNumber: 2 });
  });

  it("creates no successor once the number of existing attempts has reached the cap", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = 2;
    fixture.db.attempt.attemptNumber = 2;

    await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.nextAttempt).toBeNull();
  });

  it("leaves the default behaviour untouched when no cap is recorded on the conveyor", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    expect(fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain).toBeUndefined();

    await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.nextAttempt).toMatchObject({ status: "PENDING", attemptNumber: 2 });
  });

  for (const malformed of [0, -1, 7, 1.5, "1", true, {}, [], Number.NaN] as const) {
    it(`fails closed and creates no successor when the persisted cap is malformed: ${JSON.stringify(malformed) ?? String(malformed)}`, async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const fixture = harness(() => now);
      fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = malformed;

      await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).resolves.toMatchObject({ state: "SETTLED" });

      expect(fixture.db.nextAttempt).toBeNull();
    });
  }

  it("creates no successor when a capped settlement is replayed, so a repeated terminalization cannot duplicate it", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = 1;
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    fixture.db.attempt.registrationSubmits = 0;
    const workRef = fixture.queue.effects[0]!;
    const claim = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claim)) throw new Error("expected active claim");
    const receipt = {
      ...stoppedReceipt(workRef, claim.claim.generation, now),
      fact: { kind: "WORK_STOPPED" as const, disposition: "INDETERMINATE" as const, next: "OPERATOR" as const, diagnosticRef: "captcha:dispatch_uncertain" },
    };

    await fixture.repository.settle(workRef, "worker_one", receipt);
    await fixture.repository.settle(workRef, "worker_one", receipt);
    await fixture.repository.recover();

    expect(fixture.db.nextAttempt).toBeNull();
    expect(fixture.queue.conveyorEffects).toEqual([]);
  });

  it("does not dispatch anything when the capped attempt expires through the recovery path", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = 1;

    await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).resolves.toMatchObject({ state: "SETTLED" });
    await fixture.repository.recover();

    expect(fixture.db.nextAttempt).toBeNull();
    expect(fixture.queue.conveyorEffects).toEqual([]);
  });

  it("creates no successor when the rows already on the conveyor reach the cap even though the attempt number does not", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = 2;
    // attemptNumber stays 1, so the cheap predicate check (attemptNumber >= cap) does NOT trip. Only the transactional
    // row count can stop this, which is what makes the guard the deciding check here.
    fixture.db.extraAttempts = [{ conveyorId: "cohort-1", inputIndex: 0, status: "TERMINAL" }];

    await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.attempt.attemptNumber).toBe(1);
    expect(fixture.db.nextAttempt).toBeNull();
  });

  it("counts only rows of the same input domain, so a sibling domain does not consume this domain's cap", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.policy.maxTotalAttemptsPerDomain = 2;
    fixture.db.extraAttempts = [{ conveyorId: "cohort-1", inputIndex: 1, status: "TERMINAL" }];

    await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.nextAttempt).toMatchObject({ status: "PENDING", attemptNumber: 2 });
  });

  for (const container of [null, "corrupt", 42, [] as unknown] as const) {
    it(`creates no successor when the policy container itself is unreadable: ${JSON.stringify(container) ?? String(container)}`, async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const fixture = harness(() => now);
      fixture.db.attempt.conveyor.policy = container;

      // A policy that is not an object is refused by the settlement's own policy parser, before the cap helper is ever
      // consulted. The property that matters still holds and is what this asserts: no successor row appears. The
      // helper's own unreadable-container branch is therefore defence behind that parser, not the thing stopping this.
      await expect(settleWithDiagnostic(fixture, now, RETRY_DIAGNOSTICS[0])).rejects.toThrow();

      expect(fixture.db.nextAttempt).toBeNull();
    });
  }

  it("does not require an invalid historical account for anonymous public verification", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const request = fixture.db.events.find((event) => event.id === workRef)!;
    request.payload.work.kind = "VERIFY_PUBLIC";
    fixture.db.attempt.conveyor.policy.existingAccountsByDomain = { "site.test": { credentialId: "credential-invalid" } };
    fixture.db.credentials.push({
      id: "credential-invalid", siteId: "site-1", status: "invalid", secretRef: "missing-secret-ref",
      confirmedAt: new Date("2026-08-16T12:00:00.000Z"), emailAccount: null,
    });

    const loaded = await fixture.repository.claim(workRef, "worker_one");

    expect(loaded).toMatchObject({
      claim: { kind: "VERIFY_PUBLIC" },
      execution: { existingCredentialRef: null, credential: null },
    });
  });

  it("does not reuse a submitted account through a retired authority binding", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "RECONCILE";
    fixture.db.attempt.conveyor.policy.existingAccountsByDomain = {
      "site.test": { credentialId: "credential-submitted", loginIdentifierRef: "EMAIL" },
    };
    fixture.db.credentials.push({
      id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-1",
      emailAccount: { id: "mailbox-1", email: "user@site.test", status: "used", secretRef: "mail-secret" },
      secretRef: `registration_provisioning_${"a".repeat(24)}`, status: "submitted", confirmedAt: null,
      firstSubmittedAt: new Date("2026-08-17T11:55:00.000Z"), registrationPlanHash: "plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: "lease-1", registrationReceiptId: "receipt-1",
    });
    const candidate = vnextStagedLoginCandidateContract();
    Object.assign(fixture.db.attempt, {
      route: "UNKNOWN",
      blockerDetail: { routeReason: "VNEXT_CANDIDATE_CANARY_APPROVED" },
      vnextCandidateCanaryAuthority: {
        id: "authority-login", attemptId: "attempt-1", status: "RUNNING",
        expiresAt: new Date("2026-08-17T12:30:00.000Z"), domain: "site.test", siteId: "site-1",
        releaseSha: "d".repeat(40), accountRouteKind: "EXISTING_CREDENTIAL", candidateId: "candidate-login",
        candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash,
        acceptedEvidenceManifestId: candidate.source.acceptedEvidenceManifestId,
        manifestHash: candidate.source.manifestHash, snapshotHash: candidate.source.snapshotHash,
        permissionEvidence: null,
        candidate: {
          id: "candidate-login", siteId: "site-1", status: "CANARY_ELIGIBLE", contract: candidate,
          candidateRef: candidate.candidateRef, acceptedEvidenceManifestId: candidate.source.acceptedEvidenceManifestId,
          manifestHash: candidate.source.manifestHash, snapshotHash: candidate.source.snapshotHash,
        },
      },
    });

    await expect(fixture.repository.claim(workRef, "worker_one"))
      .rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
  });

  // Claim-level wiring of directedLoginEligible: the claim's own replay and candidate contracts decide it, through the
  // real execution fence (a candidate route bound on the attempt as VNEXT_CANDIDATE_READY).
  it("sends directedLoginEligible in the CLEAN_LOGIN claim: true without a contract or with a STAGED candidate, false under a KNOWN replay or a non-STAGED candidate", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const claimCleanLogin = async (known: boolean, executionScope: "FULL_FLOW" | "ACCOUNT_PROOF" = "FULL_FLOW") => {
      const fixture = harness(() => now);
      fixture.db.attempt.conveyor.policy.executionScope = executionScope;
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "CLEAN_LOGIN";
      fixture.db.attempt.conveyor.policy.existingAccountsByDomain = {
        "site.test": { credentialId: "credential-confirmed", loginIdentifierRef: "EMAIL" },
      };
      fixture.db.credentials.push({
        id: "credential-confirmed", siteId: "site-1", emailAccountId: "mailbox-1",
        emailAccount: { id: "mailbox-1", email: "user@site.test", status: "used", secretRef: "mail-secret" },
        secretRef: "site-account-secret", status: "confirmed", confirmedAt: new Date("2026-08-17T11:00:00.000Z"),
      });
      if (known) {
        const contract = vnextSemanticContract();
        Object.assign(fixture.db.attempt, { route: "KNOWN", adapterVersionId: "version-known", adapterVersion: {
          id: "version-known", adapterId: "adapter-known", contract,
          adapter: { id: "adapter-known", type: "exact", status: "production" },
          bindings: [{ domain: "site.test", adapterId: "adapter-known", adapterVersionId: "version-known" }],
          vnextApproval: { revokedAt: null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId },
        } });
      }
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      return claimed;
    };
    const claimWithCandidate = async (staged: boolean) => {
      const fixture = harness(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "CLEAN_LOGIN";
      fixture.db.attempt.conveyor.policy.existingAccountsByDomain = { "site.test": { credentialId: "credential-confirmed", loginIdentifierRef: "EMAIL" } };
      fixture.db.credentials.push({
        id: "credential-confirmed", siteId: "site-1", emailAccountId: "mailbox-1",
        emailAccount: { id: "mailbox-1", email: "user@site.test", status: "used", secretRef: "mail-secret" },
        secretRef: "site-account-secret", status: "confirmed", confirmedAt: new Date("2026-08-17T11:00:00.000Z"),
      });
      const candidate = staged ? vnextStagedLoginCandidateContract() : vnextFreshRegistrationCandidateContract();
      Object.assign(fixture.db.attempt, { route: "UNKNOWN", blockerDetail: { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-1", candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash } });
      (fixture.db as any).vNextAdapterCandidateDraft = { findUnique: async () => ({ id: "candidate-1", siteId: "site-1", status: "CANARY_ELIGIBLE", candidateRef: candidate.candidateRef, contract: candidate }) };
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      return claimed;
    };
    await expect(claimWithCandidate(true)).resolves.toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, execution: { directedLoginEligible: true } });
    await expect(claimWithCandidate(false)).resolves.toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, execution: { directedLoginEligible: false } });
    await expect(claimCleanLogin(false)).resolves.toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, execution: { directedLoginEligible: true } });
    await expect(claimCleanLogin(true)).resolves.toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, execution: { directedLoginEligible: false } });
    await expect(claimCleanLogin(false, "ACCOUNT_PROOF")).resolves.toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, execution: { directedLoginEligible: false } });
  });

  // K7-F1: FULL_FLOW STAGED candidate canary (and contractless UNKNOWN) CLEAN_LOGIN claims carrying loginEmailConfirmation
  // keep main's ready-link flow byte-identical by setting directedLoginEligible: false.
  it("keeps directedLoginEligible false on a FULL_FLOW STAGED candidate canary or UNKNOWN CLEAN_LOGIN claim carrying loginEmailConfirmation", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const confirmationCapability = {
      schema: "veriflow-login-email-confirmation-capability/v1",
      credentialRef: "credential-confirmed",
      siteHost: "site.test",
      mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
      maxConfirmationSubmits: 1,
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    };
    const claimFullFlowCleanLogin = async (opts: { stagedCandidate: boolean; loginEmailConfirmation?: unknown }) => {
      const fixture = harness(() => now);
      fixture.db.attempt.conveyor.policy.executionScope = "FULL_FLOW";
      fixture.db.attempt.conveyor.policy.existingAccountsByDomain = {
        "site.test": { credentialId: "credential-confirmed", loginIdentifierRef: "EMAIL" },
      };
      if (opts.loginEmailConfirmation !== undefined) {
        fixture.db.attempt.conveyor.policy.loginEmailConfirmation = opts.loginEmailConfirmation;
      }
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "CLEAN_LOGIN";
      fixture.db.credentials.push({
        id: "credential-confirmed", siteId: "site-1", emailAccountId: "mailbox-1",
        emailAccount: { id: "mailbox-1", email: "user@site.test", status: "used", secretRef: "mail-secret" },
        secretRef: "site-account-secret", status: "confirmed", confirmedAt: new Date("2026-08-17T11:00:00.000Z"),
      });
      if (opts.stagedCandidate) {
        const candidate = vnextStagedLoginCandidateContract();
        Object.assign(fixture.db.attempt, {
          route: "UNKNOWN",
          blockerDetail: { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-staged", candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash },
        });
        (fixture.db as any).vNextAdapterCandidateDraft = {
          findUnique: async () => ({ id: "candidate-staged", siteId: "site-1", status: "CANARY_ELIGIBLE", candidateRef: candidate.candidateRef, contract: candidate }),
        };
      }
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected a CLEAN_LOGIN claim");
      return claimed;
    };

    // Control: identical FULL_FLOW STAGED candidate canary without loginEmailConfirmation is eligible.
    await expect(claimFullFlowCleanLogin({ stagedCandidate: true })).resolves.toMatchObject({
      claim: { kind: "CLEAN_LOGIN", allowedEffects: "LIVE" },
      execution: {
        executorKind: "SEMANTIC_BROWSER",
        accountRouteKind: "EXISTING_CREDENTIAL",
        accountProof: null,
        loginEmailConfirmation: null,
        directedLoginEligible: true,
      },
    });

    // K7-F1: FULL_FLOW STAGED candidate canary with applicable loginEmailConfirmation -> directedLoginEligible: false.
    await expect(claimFullFlowCleanLogin({ stagedCandidate: true, loginEmailConfirmation: confirmationCapability })).resolves.toMatchObject({
      claim: { kind: "CLEAN_LOGIN", allowedEffects: "LIVE" },
      execution: {
        executorKind: "SEMANTIC_BROWSER",
        accountRouteKind: "EXISTING_CREDENTIAL",
        accountProof: null,
        loginEmailConfirmation: confirmationCapability,
        directedLoginEligible: false,
      },
    });

    // Fail-closed policy check: even when the policy's loginEmailConfirmation capability is expired/inapplicable at claim time,
    // policy.loginEmailConfirmation still keeps directedLoginEligible false.
    const expiredCapability = { ...confirmationCapability, expiresAt: new Date(now.getTime() - 1).toISOString() };
    await expect(claimFullFlowCleanLogin({ stagedCandidate: true, loginEmailConfirmation: expiredCapability })).resolves.toMatchObject({
      claim: { kind: "CLEAN_LOGIN", allowedEffects: "LIVE" },
      execution: {
        accountProof: null,
        loginEmailConfirmation: null,
        directedLoginEligible: false,
      },
    });

    // Contractless UNKNOWN FULL_FLOW CLEAN_LOGIN with loginEmailConfirmation -> directedLoginEligible: false.
    await expect(claimFullFlowCleanLogin({ stagedCandidate: false, loginEmailConfirmation: confirmationCapability })).resolves.toMatchObject({
      claim: { kind: "CLEAN_LOGIN", allowedEffects: "LIVE" },
      execution: {
        accountProof: null,
        loginEmailConfirmation: confirmationCapability,
        directedLoginEligible: false,
      },
    });
  });

  it("derives a read-only auth recovery source only from the exact unresolved registration dispatch", () => {
    const mutationId = "registration-mutation-1";
    const credential = {
      id: "credential-submitted", siteId: "site-1", status: "submitted", mutationIntentId: mutationId,
      firstSubmittedAt: new Date("2026-08-17T11:55:00.000Z"),
    };
    const mutation = {
      id: mutationId, siteId: "site-1", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT",
      status: "RECONCILIATION_REQUIRED", dispatchedAt: new Date("2026-08-17T11:55:00.000Z"),
      dispatchReceiptRef: `dispatch:${createHash("sha256").update(mutationId).digest("hex")}`,
    };

    expect(submittedRegistrationAuthRecoverySource(credential, mutation)).toEqual({
      authStateRef: `fulfillment_auth_${createHash("sha256").update("fulfillment:original|site-1|credential-submitted").digest("hex").slice(0, 40)}`,
      fulfillmentRef: "fulfillment:original",
    });
    expect(submittedRegistrationAuthRecoverySource(credential, { ...mutation, dispatchReceiptRef: "dispatch:forged" })).toBeNull();
    expect(submittedRegistrationAuthRecoverySource(credential, { ...mutation, operation: "LOGIN_SUBMIT" })).toBeNull();
    expect(submittedRegistrationAuthRecoverySource({ ...credential, status: "confirmed" }, mutation)).toBeNull();
  });

  it("re-opens the exact original mailbox once after submitted-account login proves activation absent", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload;
    const page = passwordVocabularyState();
    const state = {
      ...accepted.state,
      version: 3,
      milestone: "OBSERVED",
      accountRoute: "EXISTING_ACCOUNT",
      accountState: "EXISTING_SELECTED",
      latestPageState: page,
      credentialRef: "credential-submitted",
      authStateRef: "fulfillment_auth_submitted",
      mailboxLeaseRef: null,
      pendingReconciliation: "LOGIN_SUBMIT",
    };
    const firstSubmittedAt = new Date("2026-08-17T11:50:00.000Z");
    const originalExpiresAt = new Date("2026-08-17T11:59:00.000Z");
    const receiptExpiresAt = new Date("2026-08-17T12:05:00.000Z");
    const freshnessAfter = new Date("2026-08-17T11:45:00.000Z");
    const email = "user@site.test";
    const recipientHash = createHash("sha256").update(stableSerialize({ schemaVersion: "registration-mail-recipient-v1", recipient: email })).digest("hex");
    const receiptCanonical = {
      schemaVersion: "registration-mail-reservation-v1",
      domain: "site.test",
      manifestHash: "a".repeat(64),
      authorityHash: "b".repeat(64),
      snapshotHash: "c".repeat(64),
      registrationPlanHash: "plan-hash",
      siteId: "site-1",
      mailboxBindingHash: "binding-hash",
      emailAccountId: "mailbox-1",
      recipientHash,
      executionOperationHash: "d".repeat(64),
      purposeRevision: "vnext-registration:registration-run-1",
      policyRevision: "registration-mail-reservation-v1",
      freshnessAfter,
      allowedHosts: ["site.test"],
      allowedHostsHash: "e".repeat(64),
      expiresAt: receiptExpiresAt,
    };
    const reservationReceipt = {
      id: "mail-reservation-receipt-1",
      ...receiptCanonical,
      reservationHash: createHash("sha256").update(stableSerialize(receiptCanonical)).digest("hex"),
    };
    fixture.db.credentials.push({
      id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-1",
      emailAccount: { id: "mailbox-1", email, status: "used", secretRef: "mail-secret" },
      secretRef: `registration_provisioning_${"a".repeat(24)}`, status: "submitted", confirmedAt: null,
      firstSubmittedAt, mutationIntentId: "registration-mutation-1", sourceLane: "VNEXT",
      runId: "registration-run-1", intentId: "registration-fulfillment-1",
      registrationPlanHash: "plan-hash", registrationAuthorityPlanHash: "authority-plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: "allocation-lease-1", registrationReceiptId: "allocation-receipt-1",
    });
    fixture.db.mutationIntents.push({
      id: "registration-mutation-1", runId: "registration-run-1", siteId: "site-1",
      fulfillmentRef: "registration-fulfillment-1", operation: "REGISTRATION_SUBMIT", targetLinkId: null,
      sourceLane: "VNEXT", status: "SETTLED", reconciliationCode: "INDETERMINATE",
      dispatchedAt: firstSubmittedAt,
      dispatchReceiptRef: `dispatch:${createHash("sha256").update("registration-mutation-1").digest("hex")}`,
      reconciledAt: new Date("2026-08-17T11:51:00.000Z"),
      settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
    });
    fixture.db.registrationMailboxLeases.push({
      id: "allocation-lease-1", status: "expired", siteId: "site-1", domain: "site.test",
      ownerIdentity: "owner-identity", emailAccountId: "mailbox-1", registrationPlanHash: "plan-hash",
      receipt: {
        id: "allocation-receipt-1", leaseId: "allocation-lease-1", ownerIdentity: "owner-identity",
        domain: "site.test", siteId: "site-1", emailAccountId: "mailbox-1", registrationPlanHash: "plan-hash",
      },
    });
    fixture.db.registrationMailReservations.push({
      id: "reservation-lifecycle-1", receiptId: reservationReceipt.id, status: "ACTIVE",
      brokerReservationId: "broker-reservation-1", executionOperationHash: receiptCanonical.executionOperationHash,
      expiresAt: originalExpiresAt, consumedAt: null, cancelledAt: null, expiredAt: null,
      createdAt: freshnessAfter, receipt: reservationReceipt,
    });
    const fact = {
      kind: "RECONCILIATION_COMPLETED" as const,
      operation: "LOGIN_SUBMIT" as const,
      outcome: "EFFECT_ABSENT" as const,
      pageState: page,
      publicUrl: null,
    };

    const recovered = await recoverSubmittedLoginMailVerificationTx(fixture.db as never, {
      run: fixture.db.run,
      intent: accepted.intent,
      state,
      fact,
      now,
    });

    expect(recovered).toMatchObject({
      credentialRef: "credential-submitted",
      reservationLifecycleId: "reservation-lifecycle-1",
      authorizedAt: "2026-08-17T12:00:00.000Z",
      authorizationExpiresAt: "2026-08-17T12:30:00.000Z",
    });
    expect(fixture.db.registrationMailReservations[0]).toMatchObject({ status: "ACTIVE", expiresAt: originalExpiresAt, expiredAt: null });

    const completedRegistrationReceipt = mutationSettlementReceiptRef("registration-mutation-1", "REGISTRATION_COMPLETED");
    Object.assign(fixture.db.mutationIntents[0], {
      status: "SETTLED",
      reconciliationCode: "REGISTRATION_COMPLETED",
      settlementReceiptRef: completedRegistrationReceipt,
    });
    await expect(recoverSubmittedLoginMailVerificationTx(fixture.db as never, {
      run: fixture.db.run,
      intent: accepted.intent,
      state,
      fact,
      now,
    })).resolves.toEqual(recovered);
    fixture.db.mutationIntents[0].settlementReceiptRef = `settlement:${"0".repeat(64)}`;
    await expect(recoverSubmittedLoginMailVerificationTx(fixture.db as never, {
      run: fixture.db.run,
      intent: accepted.intent,
      state,
      fact,
      now,
    })).resolves.toBeNull();
    fixture.db.mutationIntents[0].settlementReceiptRef = completedRegistrationReceipt;

    const recoveryEvent = {
      id: recovered!.eventId,
      runId: "run-1",
      eventType: "FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY",
      writerId: "platform-placement-fulfillment-durable",
      sourceLane: "VNEXT",
      payload: {
        schemaVersion: "fulfillment-submitted-login-mail-recovery/v1",
        fulfillmentRef: state.ref,
        credentialRef: recovered!.credentialRef,
        reservationLifecycleId: recovered!.reservationLifecycleId,
        authorizedAt: recovered!.authorizedAt,
        authorizationExpiresAt: recovered!.authorizationExpiresAt,
      },
    };
    expect(submittedLoginMailRecoveryAuthorizationValid(recoveryEvent, {
      runId: "run-1",
      fulfillmentRef: state.ref,
      credentialRef: recovered!.credentialRef,
      reservationLifecycleId: recovered!.reservationLifecycleId,
    }, now)).toBe(true);
    expect(submittedLoginMailRecoveryAuthorizationValid({ ...recoveryEvent, runId: "other-run" }, {
      runId: "run-1",
      fulfillmentRef: state.ref,
      credentialRef: recovered!.credentialRef,
      reservationLifecycleId: recovered!.reservationLifecycleId,
    }, now)).toBe(false);
    expect(submittedLoginMailRecoveryAuthorizationValid(recoveryEvent, {
      runId: "run-1",
      fulfillmentRef: state.ref,
      credentialRef: recovered!.credentialRef,
      reservationLifecycleId: recovered!.reservationLifecycleId,
    }, new Date("2026-08-17T12:30:00.000Z"))).toBe(false);

    fixture.db.events.push({ ...recoveryEvent, sequence: 99 });
    await expect(recoverSubmittedLoginMailVerificationTx(fixture.db as never, {
      run: fixture.db.run,
      intent: accepted.intent,
      state,
      fact,
      now,
    })).resolves.toBeNull();
  });

  it("does not let a stale queued reconciliation terminalize an already terminal attempt before reauthorization", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const workRef = await prepareTerminalReconciliation(fixture, now);
    now = new Date("2026-08-17T14:00:00.000Z");

    await expect(fixture.repository.claim(workRef, "worker_two")).rejects.toThrow("FULFILLMENT_EXECUTION_FENCE_INVALID");
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))).toBeUndefined();
    expect(fixture.db.run).toMatchObject({ status: "PLACEMENT_SUBMITTED", currentStage: "reconcile", finishedAt: null });
  });

  it("records a clean typed API account proof in the canonical trace without a registration mutation", async () => {
    const base = passwordVocabularyState();
    const body: Omit<StructuredPageState, "hashes"> = {
      ...base,
      page: { ...base.page, frameworkHints: ["TYPED_API"] },
      session: { ...base.session, mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" },
    };
    const accountProofState = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    const evidence = new PublicPlacementVerifier().verify({
      siteId: "site-1", publicUrl: "https://site.test/public", canonicalOrigin: "https://site.test",
      targetUrl: "https://target.test/", observedHref: "https://target.test/", observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      checkedAt: "2026-08-17T12:00:00.000Z",
      context: { mode: "ANONYMOUS", generation: 4, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
    });
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => []) },
      platformRunEvent: {
        findMany: vi.fn(async () => [{ payload: { fact: { kind: "CLEAN_LOGIN_COMPLETED", pageState: accountProofState } } }]),
        findFirst: vi.fn(),
      },
    };

    await expect(durableCanonicalTrace(tx as never, "run-1", evidence)).resolves.toEqual([
      expect.objectContaining({ sequence: 0, semanticFamily: "TYPED_API:ACCOUNT_PROOF", outcome: "TERMINAL_EVIDENCE", mutationIntentRef: null }),
      expect.objectContaining({ sequence: 1, semanticFamily: "PUBLIC_VERIFICATION", outcome: "TERMINAL_EVIDENCE" }),
    ]);
  });
  it("uses the registration mutation as typed API account lineage when registration occurred", async () => {
    const registrationState = registrationPrefillState("typed-registration-observation", 1, ["TYPED_API"]);
    const base = passwordVocabularyState();
    const accountProofBody: Omit<StructuredPageState, "hashes"> = {
      ...base,
      page: { ...base.page, frameworkHints: ["TYPED_API"] },
      session: { ...base.session, mode: "AUTHENTICATED_READONLY", credentialPath: "FRESH", auth: "CLEAN_LOGIN_VERIFIED" },
    };
    const accountProofState = { ...accountProofBody, hashes: computeStructuredPageStateHashes(accountProofBody, null) };
    const evidence = new PublicPlacementVerifier().verify({
      siteId: "site-1", publicUrl: "https://site.test/public", canonicalOrigin: "https://site.test",
      targetUrl: "https://target.test/", observedHref: "https://target.test/", observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      checkedAt: "2026-08-17T12:00:00.000Z",
      context: { mode: "ANONYMOUS", generation: 4, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
    });
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{ id: "registration-intent", operation: "REGISTRATION_SUBMIT", observationId: registrationState.observationId }]) },
      platformRunEvent: {
        findMany: vi.fn(async () => [{ payload: { fact: { kind: "CLEAN_LOGIN_COMPLETED", pageState: accountProofState } } }]),
        findFirst: vi.fn(async () => ({ payload: registrationState })),
      },
    };

    const trace = await durableCanonicalTrace(tx as never, "run-1", evidence);

    expect(trace).not.toContainEqual(expect.objectContaining({ semanticFamily: "TYPED_API:ACCOUNT_PROOF" }));
    expect(trace).toEqual([
      expect.objectContaining({ sequence: 0, derivedIntent: "NON_MUTATING_CONTROL", valueRef: "USERNAME", outcome: "APPLIED_PROGRESS", mutationIntentRef: null }),
      expect.objectContaining({ sequence: 1, derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", outcome: "APPLIED_PROGRESS", mutationIntentRef: null }),
      expect.objectContaining({ sequence: 2, derivedIntent: "REGISTRATION_SUBMIT", outcome: "DISPATCH_CONFIRMED", mutationIntentRef: "registration-intent" }),
      expect.objectContaining({ sequence: 3, semanticFamily: "PUBLIC_VERIFICATION", outcome: "TERMINAL_EVIDENCE" }),
    ]);
  });
  it("allocates one eligible proxy lease and returns only its opaque worker binding", async () => {
    const endpoint = { id: "proxy-1", poolId: "pool-1", secretRef: "secret://proxy", protocol: "http", host: "proxy.test", port: 8080 };
    const tx = {
      resourceLease: {
        findFirst: vi.fn(async () => null),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async () => ({ id: "lease-1" })),
      },
      proxyEndpoint: { findFirst: vi.fn(async () => endpoint) },
    };

    await expect(bindFulfillmentProxy(tx as never,
      { id: "run-1", intentId: "intent-1", cohortId: "cohort-1", policyVersion: "policy-1" },
      { id: "attempt-1", siteId: "site-1", site: { requiresProxy: true }, conveyor: { targetLink: { projectId: "project-1" } } },
      { fulfillmentRef: "fulfillment-1" as never }, new Date("2026-08-17T12:00:00.000Z"), "pool-1",
    )).resolves.toEqual({ proxyEndpointId: "proxy-1", leaseId: "lease-1", secretRef: "secret://proxy", protocol: "http", host: "proxy.test", port: 8080 });
    expect(tx.proxyEndpoint.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ poolId: "pool-1" }) }));
    expect(tx.resourceLease.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      kind: "proxy", resourceId: "proxy-1", projectId: "project-1", runId: "run-1", ownerId: "fulfillment-1", sourceLane: "VNEXT",
    }) });
  });

  it("reuses the same active proxy lease to preserve session affinity", async () => {
    const endpoint = { id: "proxy-1", secretRef: null, protocol: "socks5", host: "proxy.test", port: 1080 };
    const tx = {
      resourceLease: {
        findFirst: vi.fn(async () => ({ id: "lease-1", generation: 3, scope: "attempt-1", proxyEndpoint: endpoint })),
        update: vi.fn(async () => undefined), updateMany: vi.fn(), create: vi.fn(),
      },
      proxyEndpoint: { findFirst: vi.fn(async () => endpoint) },
    };

    await expect(bindFulfillmentProxy(tx as never, { id: "run-1" },
      { id: "attempt-1", siteId: "site-1", site: { requiresProxy: true }, conveyor: { targetLink: { projectId: "project-1" } } },
      { fulfillmentRef: "fulfillment-1" as never }, new Date("2026-08-17T12:05:00.000Z"),
    )).resolves.toMatchObject({ proxyEndpointId: "proxy-1", leaseId: "lease-1" });
    expect(tx.proxyEndpoint.findFirst).toHaveBeenCalledOnce();
    expect(tx.resourceLease.create).not.toHaveBeenCalled();
  });

  it("rejects a proxy whose pool revision changed after the immutable project quote", async () => {
    const quotedPool = { id: "pool-1", provider: "provider-a", costModel: "free", perUseCostUsd: 0, perUseSafeMaximumUsd: 0, updatedAt: "2026-08-24T00:00:00.000Z" };
    const quote = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER", accountRouteKind: "ACCOUNTLESS", mailboxRequired: false,
      requiresProxy: true, proxyPools: [quotedPool], maxCaptchaSolves: 0,
    }, { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID" ? "true" : undefined }).quotes.find((candidate) => candidate.category === "proxy")!;
    const tx = { proxyEndpoint: { findUnique: vi.fn(async () => ({ pool: { ...quotedPool, updatedAt: new Date("2026-08-24T00:00:01.000Z") } })) } };

    await expect(assertFulfillmentProxyCostLineageTx(tx as never, {
      proxyEndpointId: "proxy-1", leaseId: "lease-1", secretRef: null, protocol: "http", host: "proxy.test", port: 8080,
    }, quote)).rejects.toThrow("FULFILLMENT_PROXY_COST_LINEAGE_INVALID");
  });

  it("accepts only the exact paid proxy tariff quoted by the project", async () => {
    const quotedPool = {
      id: "pool-1",
      provider: "provider-a",
      costModel: "per_request",
      perUseCostUsd: 0.0125,
      perUseSafeMaximumUsd: 0.02,
      updatedAt: "2026-08-24T00:00:00.000Z",
    };
    const quote = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER", accountRouteKind: "ACCOUNTLESS", mailboxRequired: false,
      requiresProxy: true, proxyPools: [quotedPool], maxCaptchaSolves: 0,
    }, { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID" ? "true" : undefined }).quotes.find((candidate) => candidate.category === "proxy")!;
    const binding = { proxyEndpointId: "proxy-1", leaseId: "lease-1", secretRef: null, protocol: "http", host: "proxy.test", port: 8080 };
    const exact = { proxyEndpoint: { findUnique: vi.fn(async () => ({ pool: { ...quotedPool, updatedAt: new Date(quotedPool.updatedAt) } })) } };
    const drifted = { proxyEndpoint: { findUnique: vi.fn(async () => ({ pool: { ...quotedPool, perUseSafeMaximumUsd: 0.03, updatedAt: new Date(quotedPool.updatedAt) } })) } };

    await expect(assertFulfillmentProxyCostLineageTx(exact as never, binding, quote)).resolves.toBeUndefined();
    await expect(assertFulfillmentProxyCostLineageTx(drifted as never, binding, quote)).rejects.toThrow("FULFILLMENT_PROXY_COST_LINEAGE_INVALID");
  });

  it("fails closed when mutation operation is outside LIVE work authority", () => {
    expect(() => assertFulfillmentMutationWorkScope({ workKind: "REGISTER", allowedEffects: "READONLY", operation: "REGISTRATION_SUBMIT", conveyorStatus: "RUNNING" })).toThrow("FULFILLMENT_MUTATION_EFFECT_SCOPE_INVALID");
    expect(() => assertFulfillmentMutationWorkScope({ workKind: "REGISTER", allowedEffects: "LIVE", operation: "PLACEMENT_WRITE", conveyorStatus: "RUNNING" })).toThrow("FULFILLMENT_MUTATION_WORK_KIND_INVALID");
    expect(() => assertFulfillmentMutationWorkScope({ workKind: "PLACE", allowedEffects: "LIVE", operation: "PLACEMENT_WRITE", conveyorStatus: "STOP_REQUESTED" })).toThrow("FULFILLMENT_MUTATION_FENCE_INVALID");
    expect(() => assertFulfillmentMutationWorkScope({ workKind: "PLACE", allowedEffects: "LIVE", operation: "PLACEMENT_WRITE", conveyorStatus: "RUNNING" })).not.toThrow();
  });

  it("keeps a typed API mutation grant on the exact observed site origin", () => {
    expect(fulfillmentMutationGrantOrigins({
      site: { location: { origin: "https://example.test" } },
    } as never)).toEqual(["https://example.test"]);
  });

  it("accepts a structurally valid VNext adapter without an operator approval record", () => {
    const contract = vnextSemanticContract();
    const approval = { revokedAt: null as Date | null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId };
    expect(() => assertVNextAdapterApproval({ route: "KNOWN", contract, approval: null })).not.toThrow();
    expect(() => assertVNextAdapterApproval({ route: "KNOWN", contract, approval: { ...approval, revokedAt: new Date() } })).not.toThrow();
    expect(() => assertVNextAdapterApproval({ route: "KNOWN", contract, approval: { ...approval, contractHash: "sha256:stale" } })).not.toThrow();
    expect(() => assertVNextAdapterApproval({ route: "KNOWN", contract, approval })).not.toThrow();
    expect(() => assertVNextAdapterApproval({ route: "UNKNOWN", contract, approval: null })).not.toThrow();
  });

  it("persists a verified UNKNOWN trace as a non-routable candidate without a binding", async () => {
    const evidence = new PublicPlacementVerifier().verify({
      siteId: "site-1", publicUrl: "https://site.test/profile", canonicalOrigin: "https://site.test",
      targetUrl: "https://target.test/", observedHref: "https://target.test/", observedRel: [], expectedAnchor: "Target", observedAnchor: "Target",
      httpStatus: 200, robotsIndexable: true, checkedAt: "2026-08-19T08:00:00.000Z",
      context: { mode: "ANONYMOUS", generation: 1, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
    });
    const hash = `sha256:${"a".repeat(64)}`;
    const steps: CanonicalTraceStep[] = [
      { sequence: 0, actionId: "login", semanticFamily: "login-submit", derivedIntent: "LOGIN_SUBMIT", valueRef: null, outcome: "DISPATCH_CONFIRMED", sourceSemanticStateHash: hash, resultSemanticStateHash: hash, mutationIntentRef: "intent-login" },
      { sequence: 1, actionId: "website", semanticFamily: "website-fill", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", outcome: "APPLIED_PROGRESS", sourceSemanticStateHash: hash, resultSemanticStateHash: hash, mutationIntentRef: null },
      { sequence: 2, actionId: "placement", semanticFamily: "placement-write", derivedIntent: "PLACEMENT_WRITE", valueRef: null, outcome: "DISPATCH_CONFIRMED", sourceSemanticStateHash: hash, resultSemanticStateHash: hash, mutationIntentRef: "intent-placement" },
      { sequence: 3, actionId: "public-proof", semanticFamily: "public-verification", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, outcome: "TERMINAL_EVIDENCE", sourceSemanticStateHash: hash, resultSemanticStateHash: hash, mutationIntentRef: null },
    ];
    const candidate = new CanonicalTraceCompiler().compile({ fulfillmentRef: "fulfillment-1", domain: "site.test", publicEvidence: evidence, steps });
    const contract = vnextSemanticContract(candidate.candidateRef, evidence.evidenceId);
    const adapterCreates: any[] = []; const versionCreates: any[] = [];
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      adapter: { findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }: any) => { adapterCreates.push(data); return data; }), update: vi.fn(async () => ({})) },
      adapterVersion: { findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }: any) => { versionCreates.push(data); return data; }) },
      platformRun: { update: vi.fn(async () => ({})) },
      placementConveyorAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      placementAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      placementEvidence: { updateMany: vi.fn(async () => ({ count: 1 })) },
      vNextAdapterApproval: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
      adapterPlatformBinding: { upsert: vi.fn(async () => ({})) },
      auditEvent: { create: vi.fn(async () => ({})) },
    };

    await expect(recordVNextReplayCandidate(tx as never, { id: "run-1", intentId: "intent-1", cohortId: "cohort-1", policyVersion: "policy-1" }, "site.test", evidence.evidenceId, candidate, contract))
      .resolves.toMatchObject({ status: "canary", certification: "VERIFIED_PUBLIC_AUTO_PROMOTED", adapterVersionId: candidate.adapterVersionId });
    expect(adapterCreates).toEqual([expect.objectContaining({ type: "exact", status: "candidate", sourceLane: "VNEXT" })]);
    expect(versionCreates).toEqual([expect.objectContaining({ id: candidate.adapterVersionId, sourceLane: "VNEXT" })]);
    expect(tx.adapterPlatformBinding.upsert).toHaveBeenCalledOnce();

    const approvedTx = {
      $executeRaw: vi.fn(async () => 1),
      adapter: { findUnique: vi.fn(async () => null), create: vi.fn(async () => ({})), update: vi.fn(async () => ({})) },
      adapterVersion: { findUnique: vi.fn(async () => null), create: vi.fn(async () => ({})) },
      platformRun: { update: vi.fn(async () => ({})) },
      placementConveyorAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      placementAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      placementEvidence: { updateMany: vi.fn(async () => ({ count: 1 })) },
      vNextAdapterApproval: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
      adapterPlatformBinding: { upsert: vi.fn(async () => ({})) },
      auditEvent: { create: vi.fn(async () => ({})) },
    };
    await expect(recordVNextReplayCandidate(
      approvedTx as never,
      { id: "run-1", intentId: "intent-1", cohortId: "cohort-1", policyVersion: "policy-1" },
      "site.test",
      evidence.evidenceId,
      candidate,
      contract,
    )).resolves.toMatchObject({ status: "canary", certification: "VERIFIED_PUBLIC_AUTO_PROMOTED" });
    expect(approvedTx.vNextAdapterApproval.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      adapterVersionId: candidate.adapterVersionId,
      publicEvidenceId: evidence.evidenceId,
    }) });
    expect(approvedTx.adapterPlatformBinding.upsert).toHaveBeenCalledOnce();
  });

  it("bounds one mutation request independently from the whole intent budget", () => {
    expect(fulfillmentMutationRequestCeiling(1.15)).toBe(.26);
    expect(fulfillmentMutationRequestCeiling(.12)).toBe(.12);
  });

  it("permits one extra recovery claim only for read-only public verification", () => {
    expect(fulfillmentWorkClaimCeiling("VERIFY_PUBLIC")).toBe(3);
    expect(fulfillmentWorkClaimCeiling("RECONCILE")).toBe(3);
    expect(fulfillmentWorkClaimCeiling("PLACE")).toBe(2);
    expect(fulfillmentWorkClaimCeiling("REGISTER")).toBe(2);
  });
  it("starts placement from the last authenticated page instead of reopening registration", () => {
    const base = {
      canonicalOrigin: "https://example.test",
      existingAccount: false,
      accountLoginEntrypoint: null,
      contractLoginEntrypoint: "https://example.test/login",
      contractRegistrationEntrypoint: "https://example.test/register",
      latestPagePath: "/settings/profile",
    } as const;

    expect(selectFulfillmentEntryCandidate({ ...base, workKind: "PLACE" })).toBe("https://example.test/settings/profile");
    expect(selectFulfillmentEntryCandidate({ ...base, workKind: "REGISTER" })).toBe("https://example.test/register");
    expect(selectFulfillmentEntryCandidate({ ...base, workKind: "CLEAN_LOGIN" })).toBe("https://example.test/login");
  });
  it("marks CLEAN_LOGIN directed-login eligible only without a replay route of its own and with nothing to reconcile", () => {
    const base = { workKind: "CLEAN_LOGIN" as const, executorKind: "SEMANTIC_BROWSER", replayContract: null, candidateReplayContract: null, pendingReconciliation: null };
    expect(directedLoginEligible(base)).toBe(true);
    expect(directedLoginEligible({ ...base, candidateReplayContract: { planningMode: "STAGED" } })).toBe(true);
    expect(directedLoginEligible({ ...base, candidateReplayContract: {} })).toBe(false);          // non-STAGED candidate replay
    expect(directedLoginEligible({ ...base, replayContract: { routes: {} } })).toBe(false);      // a KNOWN replay contract
    expect(directedLoginEligible({ ...base, executorKind: "TYPED_API" })).toBe(false);
    expect(directedLoginEligible({ ...base, pendingReconciliation: "LOGIN_SUBMIT" })).toBe(false);
    for (const workKind of ["OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL", "PLACE", "VERIFY_PUBLIC", "RECONCILE"] as const) {
      expect(directedLoginEligible({ ...base, workKind })).toBe(false);
    }
  });
  it("never marks CLEAN_LOGIN directed-login eligible on a login-proof, account-proof, or login-email-confirmation run", () => {
    const base = { workKind: "CLEAN_LOGIN" as const, executorKind: "SEMANTIC_BROWSER", replayContract: null, candidateReplayContract: null, pendingReconciliation: null };
    const confirmationCapability = { schema: "veriflow-login-email-confirmation-capability/v1", credentialRef: "credential-1" };
    expect(directedLoginEligible({ ...base, loginEmailConfirmation: null })).toBe(true);
    expect(directedLoginEligible({ ...base, candidateReplayContract: { planningMode: "STAGED" }, loginEmailConfirmation: null })).toBe(true);
    expect(directedLoginEligible({ ...base, accountProof: { credentialRef: "credential-1" } })).toBe(false);
    expect(directedLoginEligible({ ...base, accountProof: true })).toBe(false);
    expect(directedLoginEligible({ ...base, loginProofRoute: true })).toBe(false);
    expect(directedLoginEligible({ ...base, loginProofRoute: { purpose: "LOGIN_PROOF_ONLY" } })).toBe(false);
    expect(directedLoginEligible({ ...base, loginEmailConfirmation: confirmationCapability })).toBe(false);
    expect(directedLoginEligible({ ...base, loginEmailConfirmation: true })).toBe(false);
    expect(directedLoginEligible({ ...base, candidateReplayContract: { planningMode: "STAGED" }, accountProof: { credentialRef: "credential-1" } })).toBe(false);
    expect(directedLoginEligible({ ...base, candidateReplayContract: { planningMode: "STAGED" }, loginProofRoute: true })).toBe(false);
    expect(directedLoginEligible({ ...base, candidateReplayContract: { planningMode: "STAGED" }, loginEmailConfirmation: confirmationCapability })).toBe(false);
  });
  // Lane 44e36b3 (isolated e2e F4/F5, 2026-09-27): a STAGED registration-only candidate declares no login entrypoint,
  // so CLEAN_LOGIN after a magic-link verification fell back to the latest page path -- the redaction placeholder the
  // worker stores instead of the token-bearing URL. The worker then opened a page the site does not have and stopped
  // with safe_route_not_found. Neither synthetic magic-link path is ever a navigation target.
  it("never selects a synthetic magic-link path as an entry, and falls back to the site root instead", () => {
    const base = {
      canonicalOrigin: "https://example.test",
      existingAccount: false,
      accountLoginEntrypoint: null,
      contractLoginEntrypoint: null,
      contractRegistrationEntrypoint: "https://example.test/register",
      contractPlacementEntrypoint: null,
    } as const;
    for (const latestPagePath of [MAILBOX_MAGIC_LINK_RESULT_PATH, MAILBOX_MAGIC_LINK_NAVIGATION_PATH]) {
      for (const workKind of ["CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC", "RECONCILE", "VERIFY_EMAIL"] as const) {
        expect(selectFulfillmentEntryCandidate({ ...base, workKind, latestPagePath })).toBe("https://example.test");
      }
    }
    // An ordinary latest path is still used, and a declared login entrypoint still wins.
    expect(selectFulfillmentEntryCandidate({ ...base, workKind: "CLEAN_LOGIN", latestPagePath: "/settings/profile" })).toBe("https://example.test/settings/profile");
    expect(selectFulfillmentEntryCandidate({ ...base, contractLoginEntrypoint: "https://example.test/login", workKind: "CLEAN_LOGIN", latestPagePath: MAILBOX_MAGIC_LINK_RESULT_PATH })).toBe("https://example.test/login");
  });
  it("keeps a confirmed fresh credential owned by the fulfillment rather than its parent conveyor intent", () => {
    expect(freshCredentialConfirmationLineage(
      { id: "run-1", intentId: "conveyor-attempt-1" },
      { ref: "fulfillment-1" },
    )).toEqual({ runId: "run-1", intentId: "fulfillment-1" });
  });
  it("converges 20 concurrent ensure calls to one fulfillment and one opaque queue effect", async () => {
    const fixture = harness();
    const refs = await Promise.all(Array.from({ length: 20 }, () => fixture.repository.ensure("attempt-1" as PlacementIntentRef)));
    expect(new Set(refs)).toEqual(new Set([refs[0]]));
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_ACCEPTED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(1);
    expect(new Set(fixture.queue.effects)).toHaveLength(1);
    expect(fixture.queue.effects[0]).toMatch(/^work_[a-f0-9]{48}$/u);
    expect(JSON.stringify({ workRef: fixture.queue.effects[0] })).not.toMatch(/secret|password|cookie|token/iu);
    await expect(fixture.repository.inspect(refs[0]!)).resolves.toMatchObject({ state: "PROCESSING", milestone: "ACCEPTED" });
  });

  it("rolls back accepted state and outbox together when the transaction cannot publish initial work", async () => {
    const fixture = harness();
    fixture.db.failCreateMany = true;
    await expect(fixture.repository.ensure("attempt-1" as PlacementIntentRef)).rejects.toThrow("fixture createMany failure");
    expect(fixture.db.events).toHaveLength(0);
    expect(fixture.db.run.version).toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  it("recovers a durable request after queue delivery failure without a second work item", async () => {
    const fixture = harness();
    fixture.queue.fail = true;
    await expect(fixture.repository.ensure("attempt-1" as PlacementIntentRef)).rejects.toThrow("fixture queue failure");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(1);
    fixture.queue.fail = false;
    await expect(fixture.repository.recover()).resolves.toBe(1);
    expect(new Set(fixture.queue.effects)).toHaveLength(1);
  });

  it("does not redeliver unsettled work while its durable claim is still active", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    fixture.queue.effects.length = 0;

    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  it("creates durable browser work independently of the legacy browser kill-switch", async () => {
    const browser = { enabled: false };
    const fixture = harness(() => new Date("2026-08-17T12:00:00.000Z"), browser);

    await expect(fixture.repository.ensure("attempt-1" as PlacementIntentRef)).resolves.toMatch(/^fulfillment:/u);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_ACCEPTED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(1);
    expect(fixture.queue.effects).toHaveLength(1);
    await expect(fixture.repository.recover()).resolves.toBe(1);

    browser.enabled = true;
    await expect(fixture.repository.ensure("attempt-1" as PlacementIntentRef)).resolves.toMatch(/^fulfillment:/u);
    expect(fixture.queue.effects).toHaveLength(1);
    expect(fixture.queue.effects[0]).toBe(fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")?.id);
  });

  it("continues durable recovery while a browser switch is disabled", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const browser = { enabled: true };
    const fixture = harness(() => now, browser);
    fixture.db.attempt.leaseExpiresAt = new Date("2026-08-17T14:00:00.000Z");
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date("2026-08-17T13:00:01.000Z");
    browser.enabled = false;

    await expect(fixture.repository.recover()).resolves.toBe(1);
    await expect(fixture.repository.claim(workRef, "worker_two")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
    expect(fixture.db.attempt.status).toBe("TERMINAL");

    browser.enabled = true;
    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "fulfillment-work-max-age-exceeded" });
  });

  it("settles an exhausted one-shot recovery after its attempt fence already terminalized", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const browser = { enabled: true };
    const fixture = harness(() => now, browser);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    for (let index = 0; index < 30; index += 1) {
      const oldWorkRef = `old-work-${index}`;
      fixture.db.events.push(
        {
          id: `old-recovery-${index}`, runId: "run-1", sequence: fixture.db.run.version + index * 2 + 1,
          eventType: "FULFILLMENT_RECONCILIATION_REAUTHORIZED", sourceLane: "VNEXT", createdAt: new Date(now.getTime() - 60_000),
          payload: { schemaVersion: "fulfillment-reconciliation-reauthorized/v1", workRef: oldWorkRef, maxRecoveryClaims: 1 },
        },
        {
          id: fixtureSettledEventId(oldWorkRef), runId: "run-1", sequence: fixture.db.run.version + index * 2 + 2,
          eventType: "FULFILLMENT_WORK_SETTLED", sourceLane: "VNEXT", createdAt: new Date(now.getTime() - 60_000),
          payload: { schemaVersion: "fulfillment-work-settlement/v1", workRef: oldWorkRef },
        },
      );
    }
    fixture.db.run.version += 60;
    fixture.db.events.push({
      id: fixtureReauthorizationEventId(workRef), runId: "run-1", sequence: fixture.db.run.version + 1,
      eventType: "FULFILLMENT_RECONCILIATION_REAUTHORIZED", sourceLane: "VNEXT", createdAt: now,
      payload: {
        schemaVersion: "fulfillment-reconciliation-reauthorized/v1", workRef,
        reauthorizedAt: now.toISOString(), actorId: "operator-1", reason: "Bound one-shot recovery",
        priorClaimAttempt: 0, maxRecoveryClaims: 1,
      },
    });
    fixture.db.run.version += 1;
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date(now.getTime() + 61_000);
    browser.enabled = false;
    Object.assign(fixture.db.attempt, {
      status: "TERMINAL", stage: "TERMINAL", outcome: "INTERNAL_ERROR",
      blockerCode: "fulfillment-attempt-max-age-exceeded", leaseOwner: null, leaseExpiresAt: null, finishedAt: now,
    });

    await expect(fixture.repository.recover()).resolves.toBe(1);
    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))?.payload.fact)
      .toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "fulfillment-work-recovery-exhausted" });
    expect(fixture.db.run).toMatchObject({ status: "FAILED", currentStage: "settled", finishedAt: now });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "fulfillment-attempt-max-age-exceeded" });
    expect(fixture.queue.effects).toHaveLength(1);
  });

  it("does not redeliver unsettled browser work after its execution fence has terminalized", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    fixture.queue.effects.length = 0;
    fixture.db.attempt.status = "TERMINAL";
    fixture.db.attempt.finishedAt = new Date("2026-08-17T12:00:00.000Z");

    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  it("durably stops a corrupted approved VNext binding before issuing a browser claim", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    fixture.db.attempt.route = "KNOWN";
    fixture.db.attempt.blockerDetail = { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" };
    fixture.db.attempt.adapterVersionId = "version-1";
    fixture.db.attempt.adapterVersion = {
      id: "version-1", adapterId: "adapter-1", contract: { schemaVersion: "vnext-semantic-adapter/v1", corrupted: true },
      adapter: { id: "adapter-1", type: "exact", status: "production" }, bindings: [], vnextApproval: null,
    };

    await expect(fixture.repository.claim(workRef, "worker_one")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(0);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "vnext-adapter-current-binding-invalid" });
  });

  it("settles STOP_REQUESTED observation work as one typed stop", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date(now.getTime() + 46_000);
    await fixture.repository.claim(workRef, "worker_two");
    fixture.db.attempt.conveyor.status = "STOP_REQUESTED";
    fixture.queue.effects.length = 0;
    now = new Date(now.getTime() + 46_000);

    await expect(fixture.repository.recover()).resolves.toBe(1);
    await expect(fixture.repository.claim(workRef, "worker_three")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))?.payload.fact)
      .toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "operator-stop-requested" });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "operator-stop-requested" });
    expect(fixture.db.attempt.conveyor.status).toBe("STOPPED");
  });

  it("settles stopped mutation work before dispatch while browser execution is disabled", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const browser = { enabled: true };
    const fixture = harness(() => now, browser);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: {
        kind: "OBSERVATION_COMPLETED",
        pageState: registrationPrefillState("registration-initial", 1, []),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: true,
        existingCredentialRef: null,
      },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(registerWorkRef, "worker_two");
    fixture.db.attempt.conveyor.status = "STOP_REQUESTED";
    browser.enabled = false;

    await expect(fixture.repository.recover()).resolves.toBe(1);

    expect(fixture.db.mutationIntents).toHaveLength(0);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "operator-stop-requested" });
    expect(fixture.db.attempt.conveyor.status).toBe("STOPPED");
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(registerWorkRef))?.payload.fact)
      .toMatchObject({ kind: "WORK_STOPPED", diagnosticRef: "operator-stop-requested" });
  });

  it("makes duplicate delivery idempotent, permits one bounded claim recovery and rejects a stale worker", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const first = await fixture.repository.claim(workRef, "worker_one");
    expect(first).toMatchObject({ claim: { claimAttempt: 1, generation: 1 } });
    await expect(fixture.repository.claim(workRef, "worker_two")).rejects.toThrow("FULFILLMENT_WORK_ALREADY_CLAIMED");

    now = new Date(now.getTime() + 61_000);
    const recovered = await fixture.repository.claim(workRef, "worker_two");
    expect(recovered).toMatchObject({ claim: { claimAttempt: 2, generation: 1 } });
    await expect(fixture.repository.settle(workRef, "worker_one", stoppedReceipt(workRef, 1, now))).rejects.toThrow("FULFILLMENT_WORK_CLAIM_STALE");
    const settled = await fixture.repository.settle(workRef, "worker_two", stoppedReceipt(workRef, 1, now));
    expect(settled).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", diagnosticRef: "fixture-complete" } });
    await expect(fixture.repository.settle(workRef, "worker_two", stoppedReceipt(workRef, 1, now))).resolves.toEqual(settled);
    await expect(fixture.repository.claim(workRef, "worker_three")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
  });

  it("renews the public verification claim before anonymous browser work begins", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const request = fixture.db.events.find((event) => event.id === workRef)!;
    request.payload.work.kind = "VERIFY_PUBLIC";
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date("2026-08-17T12:00:30.000Z");

    await expect(fixture.repository.renewPublicVerificationClaim(workRef, "worker_one"))
      .resolves.toEqual({ claimExpiresAt: "2026-08-17T12:01:15.000Z" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED")).toHaveLength(1);
  });

  it("keeps transient execution recovery bounded by the existing two-claim fence", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date(now.getTime() + 46_000);
    await fixture.repository.claim(workRef, "worker_two");
    now = new Date(now.getTime() + 46_000);
    bindCandidateAuthority(fixture);

    await expect(fixture.repository.claim(workRef, "worker_three")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(2);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "fulfillment-work-recovery-exhausted" });
  });

  it("quarantines unresolved mutation authority when crash recovery claims are exhausted", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_observe");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_observe", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    const registerClaim = await fixture.repository.claim(registerWorkRef, "worker_one");
    if (!("claim" in registerClaim)) throw new Error("expected registration claim");
    const current = registrationPrefillState("registration-current", 2, ["spa-mounted"]);
    await fixture.repository.registrationResourceContext(registerWorkRef, "worker_one", current);
    fixture.db.credentials.push({
      id: "credential-crash", siteId: "site-1", emailAccountId: null, emailAccount: null,
      secretRef: "opaque-secret-ref", status: "allocated", confirmedAt: null,
      intentId: registerClaim.claim.fulfillmentRef, runId: "run-1", registrationPlanHash: "plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: null, registrationReceiptId: null, createdAt: now,
    });
    fixture.db.mutationIntents.push({
      id: "mutation-crash-exhausted", runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1",
      targetLinkId: "target-1", fulfillmentRef: registerClaim.claim.fulfillmentRef, operation: "REGISTRATION_SUBMIT",
      observationId: current.observationId, currentEvidenceHash: current.hashes.executionStateHash,
      status: "PREPARED", sourceLane: "VNEXT", mutationGeneration: 1, createdAt: now,
      dispatchedAt: null, dispatchReceiptRef: null, budgetReservationId: "budget-crash", executionGrantId: "grant-crash",
    });
    for (const worker of ["worker_two", "worker_three", "worker_four"]) {
      now = new Date(now.getTime() + 46_000);
      await expect(fixture.repository.claim(registerWorkRef, worker)).resolves.toMatchObject({ claim: { kind: "RECONCILE" } });
    }
    now = new Date(now.getTime() + 46_000);
    bindCandidateAuthority(fixture);
    const claimsBeforeTerminal = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED").length;
    await expect(fixture.repository.claim(registerWorkRef, "worker_five")).resolves.toEqual({ state: "COMPLETED" });

    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(claimsBeforeTerminal);
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "PREPARED" });
    expect(fixture.db.resourceLeases.filter((lease) => lease.status === "active")).toHaveLength(0);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "mutation-reconciliation-recovery-exhausted" });
  });

  it("does not issue any recovery claim after the immutable first-claim work deadline", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.leaseExpiresAt = new Date("2026-08-17T14:00:00.000Z");
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date("2026-08-17T13:00:01.000Z");

    await expect(fixture.repository.claim(workRef, "worker_two")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "fulfillment-work-max-age-exceeded" });
    expect(fixture.db.attempt.conveyor.status).toBe("COMPLETED");
  });

  it("durably reconciles an expired claimed work during recovery instead of dropping it by request age", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.leaseExpiresAt = new Date("2026-08-17T14:00:00.000Z");
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date("2026-08-17T13:00:01.000Z");

    await expect(fixture.repository.recover()).resolves.toBe(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "fulfillment-work-max-age-exceeded" });
    expect(fixture.queue.effects).toEqual([workRef]);
  });

  it("pages past settled history to recover a newer expired work", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.leaseExpiresAt = new Date("2026-08-17T14:00:00.000Z");
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const history = Array.from({ length: 201 }, (_, index) => {
      const ref = `old-work-${index}`;
      const common = { runId: `old-run-${index}`, sourceLane: "VNEXT", createdAt: new Date("2026-08-16T12:00:00.000Z") };
      return [
        { ...common, id: ref, sequence: 1, eventType: "FULFILLMENT_WORK_REQUESTED", payload: {} },
        { ...common, id: fixtureSettledEventId(ref), sequence: 2, eventType: "FULFILLMENT_WORK_SETTLED", payload: {} },
      ];
    }).flat();
    fixture.db.events.unshift(...history);
    now = new Date("2026-08-17T13:00:01.000Z");

    await expect(fixture.repository.recover(1)).resolves.toBe(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "fulfillment-work-max-age-exceeded" });
  });

  it("returns a durable terminal planning outcome on redelivery before browser execution", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    const attempt = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    expect(attempt.existing).toBeNull();
    await fixture.repository.recordPlanningStop(workRef, "worker_one", attempt.context.state, "GOAL", {
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "ai-provider-unknown-error",
    });

    now = new Date(now.getTime() + 61_000);
    const recovered = await fixture.repository.claim(workRef, "worker_two");

    expect(recovered).toMatchObject({
      claim: { claimAttempt: 2 },
      planningOutcome: { state: "STOPPED", diagnosticRef: "ai-provider-unknown-error", pageState: { observationId: source.observationId } },
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_PLANNING_OUTCOME")).toHaveLength(1);
  });

  it("reconciles a prepared reservation after a crash without re-observing or redispatching", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    fixture.db.budgetEntries.push({ intentRef: prepared.context.fulfillmentRef, operation: "AI_PLAN", ordinal: 1, status: "COMMITTED" });

    now = new Date(now.getTime() + 61_000);
    const recovered = await fixture.repository.claim(workRef, "worker_two");

    expect(recovered).toMatchObject({
      claim: { claimAttempt: 2 },
      planningOutcome: {
        state: "STOPPED", disposition: "INDETERMINATE", next: "OPERATOR",
        diagnosticRef: "model-request-dispatch-reconciliation-required", pageState: { observationId: source.observationId },
      },
    });
  });

  it("recovers the exact durable plan instead of treating its committed dispatch as indeterminate", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    const plan = await new ExecutionPlanner().plan({ state: source, planType: "GOAL", modelContext: null });
    await fixture.repository.recordPlan(workRef, "worker_one", source, plan, prepared.context.planningAttemptRef);
    fixture.db.budgetEntries.push({ intentRef: prepared.context.fulfillmentRef, operation: "AI_PLAN", ordinal: 1, status: "COMMITTED" });

    now = new Date(now.getTime() + 61_000);
    const recovered = await fixture.repository.claim(workRef, "worker_two");
    const { hashes: _hashes, ...replayBody } = source;
    const reboundBody: Omit<StructuredPageState, "hashes"> = {
      ...replayBody,
      observationId: "observation-registration-navigation-rebound",
      actions: source.actions.map((action) => ({ ...action, actionId: `${action.actionId}-rebound` })),
    };
    const rebound = { ...reboundBody, hashes: computeStructuredPageStateHashes(reboundBody, null) };
    const replay = await fixture.repository.planningAttempt(workRef, "worker_two", rebound, "GOAL");

    expect(recovered).toMatchObject({ claim: { claimAttempt: 2 } });
    expect(recovered).not.toHaveProperty("planningOutcome");
    expect(replay.context.planningAttemptRef).toBe(prepared.context.planningAttemptRef);
    expect(replay.existing).toMatchObject({
      plan: { planType: "GOAL", basedOn: { observationId: rebound.observationId }, nodes: [{ actionId: "navigate-register-rebound" }] },
      planningState: { observationId: rebound.observationId },
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_PLANNING_PREPARED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "ADAPTER_RESEARCH_PLAN")).toHaveLength(1);
  });

  it("rebinds a replayed plan when only the current observation identity changed", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    const plan = await new ExecutionPlanner().plan({ state: source, planType: "GOAL", modelContext: null });
    await fixture.repository.recordPlan(workRef, "worker_one", source, plan, prepared.context.planningAttemptRef);
    const current = { ...source, observationId: "observation-registration-navigation-current" };

    const replay = await fixture.repository.planningAttempt(workRef, "worker_one", current, "GOAL");

    expect(current.hashes).toEqual(source.hashes);
    expect(replay.existing).toMatchObject({
      plan: { basedOn: { observationId: current.observationId } },
      planningState: { observationId: current.observationId },
    });
  });

  it("allocates one exact-state plan when semantic replay cannot be rebound", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    const plan = await new ExecutionPlanner().plan({ state: source, planType: "GOAL", modelContext: null });
    await fixture.repository.recordPlan(workRef, "worker_one", source, plan, prepared.context.planningAttemptRef);
    const { hashes: _hashes, ...body } = source;
    const currentBody: Omit<StructuredPageState, "hashes"> = { ...body, observationId: "observation-registration-navigation-without-evidence", evidence: [] };
    const current = { ...currentBody, hashes: computeStructuredPageStateHashes(currentBody, null) };

    const fallback = await fixture.repository.planningAttempt(workRef, "worker_one", current, "GOAL");
    const replay = await fixture.repository.planningAttempt(workRef, "worker_one", current, "GOAL");

    expect(current.hashes.semanticStateHash).toBe(source.hashes.semanticStateHash);
    expect(fallback.context).toMatchObject({ ordinal: 2 });
    expect(fallback.context.planningAttemptRef).not.toBe(prepared.context.planningAttemptRef);
    expect(fallback.existing).toBeNull();
    expect(replay.context.planningAttemptRef).toBe(fallback.context.planningAttemptRef);
  });

  it("allocates a fresh exact observation after an incompatible exact attempt", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    const plan = await new ExecutionPlanner().plan({ state: source, planType: "GOAL", modelContext: null });
    await fixture.repository.recordPlan(workRef, "worker_one", source, plan, prepared.context.planningAttemptRef);
    const { hashes: _hashes, ...body } = source;
    const firstBody: Omit<StructuredPageState, "hashes"> = { ...body, observationId: "observation-exact-first", evidence: [] };
    const first = { ...firstBody, hashes: computeStructuredPageStateHashes(firstBody, null) };
    const firstFallback = await fixture.repository.planningAttempt(workRef, "worker_one", first, "GOAL");
    await fixture.repository.recordPlanningStop(workRef, "worker_one", first, "GOAL", {
      state: "STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "planning-replay-state-incompatible",
    }, firstFallback.context.planningAttemptRef);
    const second = { ...first, observationId: "observation-exact-second" };

    const secondFallback = await fixture.repository.planningAttempt(workRef, "worker_one", second, "GOAL");

    expect(second.hashes).toEqual(first.hashes);
    expect(secondFallback.context.planningAttemptRef).not.toBe(firstFallback.context.planningAttemptRef);
    expect(secondFallback.existing).toBeNull();
  });

  it("rebinds a durable plan by unique semantic identities when current arrays reorder", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = replayBindingState(false);
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "REGISTRATION");
    const planned = {
      source: "DETERMINISTIC" as const,
      plan: {
        schemaVersion: "typed-execution-plan/v1" as const, planId: "semantic-rebind-plan", generation: 1, goal: "VERIFIED_PUBLIC" as const,
        basedOn: { observationId: source.observationId, executionStateHash: source.hashes.executionStateHash, semanticStateHash: source.hashes.semanticStateHash },
        planType: "REGISTRATION" as const,
        nodes: [{
          nodeId: "fill-email", kind: "BROWSER_ACTION" as const, actionId: "source-action-email",
          preconditions: [
            { kind: "SOURCE_STATE_MATCH" as const, executionStateHash: source.hashes.executionStateHash, semanticStateHash: source.hashes.semanticStateHash },
            { kind: "EVIDENCE_PRESENT" as const, evidenceRef: source.evidence[0]!.ref },
            { kind: "CONTROL_ACTIONABLE" as const, controlId: "source-control-email", capability: "FILL" as const },
            { kind: "SURFACE_CURRENT" as const, surfaceId: "source-surface-registration", formFingerprint: source.surfaces[0]!.formFingerprint },
          ],
          postcondition: { kind: "CONTROL_COMPLETION" as const, controlId: "source-control-email", oneOf: ["PRESENT" as const] },
        }],
        edges: [], exits: [{ from: "fill-email", outcome: "BOUNDARY_REACHED" as const, when: ["APPLIED_PROGRESS" as const] }],
        limits: { maxNodes: 16 as const, maxAiRepairs: 1 as const, maxProviderRetries: 1 as const },
      },
      metrics: { plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
    await fixture.repository.recordPlan(workRef, "worker_one", source, planned, prepared.context.planningAttemptRef);
    const reordered = replayBindingState(true);

    const replay = await fixture.repository.planningAttempt(workRef, "worker_one", reordered, "REGISTRATION");

    expect(reordered.hashes.semanticStateHash).toBe(source.hashes.semanticStateHash);
    expect(replay.existing).toMatchObject({
      plan: { nodes: [{
        actionId: "current-action-email",
        preconditions: [
          expect.objectContaining({ kind: "SOURCE_STATE_MATCH", executionStateHash: reordered.hashes.executionStateHash }),
          { kind: "EVIDENCE_PRESENT", evidenceRef: reordered.evidence.find((item) => item.digest === source.evidence[0]!.digest)!.ref },
          expect.objectContaining({ kind: "CONTROL_ACTIONABLE", controlId: "current-control-email" }),
          expect.objectContaining({ kind: "SURFACE_CURRENT", surfaceId: "current-surface-registration" }),
        ],
        postcondition: expect.objectContaining({ controlId: "current-control-email" }),
      }] },
    });
  });

  it("renews the active claim before provider planning and returns the renewed deadline", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();

    now = new Date(now.getTime() + 40_000);
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    expect(Date.parse(prepared.claimExpiresAt)).toBe(now.getTime() + 60_000);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED")).toHaveLength(1);
    const plan = await new ExecutionPlanner().plan({ state: source, planType: "GOAL", modelContext: null });
    await fixture.repository.recordPlan(workRef, "worker_one", source, plan, prepared.context.planningAttemptRef);
    now = new Date(now.getTime() + 10_000);

    await expect(fixture.repository.claim(workRef, "worker_two")).rejects.toThrow("FULFILLMENT_WORK_ALREADY_CLAIMED");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED")).toHaveLength(1);
  });

  it("keeps the same fenced parent lease alive across a fifteen-minute progressing fulfillment", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.startedAt = now;
    fixture.db.attempt.leaseExpiresAt = new Date("2026-08-17T12:04:00.000Z");
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    for (let step = 1; step <= 23; step += 1) {
      now = new Date(now.getTime() + 40_000);
      await fixture.repository.planningAttempt(
        workRef,
        "worker_one",
        registrationPrefillState(`registration-progress-${step}`, step + 1, [`step-${step}`]),
        "GOAL",
      );
    }

    expect(now).toEqual(new Date("2026-08-17T12:15:20.000Z"));
    expect(fixture.db.attempt).toMatchObject({
      status: "RUNNING",
      leaseOwner: "conveyor-owner",
      leaseGeneration: 1,
    });
    expect(fixture.db.attempt.leaseExpiresAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it("fails closed at the immutable parent-attempt maximum age", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.startedAt = new Date("2026-08-17T11:00:30.000Z");
    fixture.db.attempt.leaseExpiresAt = new Date("2026-08-17T12:04:00.000Z");
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;

    const claimed = await fixture.repository.claim(workRef, "worker_one");
    expect(claimed).toMatchObject({ claim: { claimExpiresAt: "2026-08-17T12:00:30.000Z" } });
    expect(fixture.db.attempt.leaseExpiresAt).toEqual(new Date("2026-08-17T12:00:30.000Z"));

    now = new Date("2026-08-17T12:00:30.000Z");
    await expect(fixture.repository.planningAttempt(workRef, "worker_one", registrationNavigationState(), "GOAL"))
      .rejects.toThrow("FULFILLMENT_PLANNING_CLAIM_STALE");
    expect(fixture.db.attempt.leaseExpiresAt).toEqual(new Date("2026-08-17T12:00:30.000Z"));
  });

  it("rejects renewal after the exact conveyor lease owner or generation changes", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    fixture.db.attempt.leaseOwner = "replacement-owner";
    fixture.db.attempt.leaseGeneration = 2;
    now = new Date(now.getTime() + 40_000);

    await expect(fixture.repository.planningAttempt(workRef, "worker_one", registrationNavigationState(), "GOAL"))
      .rejects.toThrow("FULFILLMENT_PLANNING_CLAIM_STALE");
    await expect(fixture.repository.settle(workRef, "worker_one", stoppedReceipt(workRef, 1, now)))
      .rejects.toThrow("FULFILLMENT_WORK_CLAIM_STALE");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED")).toHaveLength(0);
  });

  it("never renews a work claim beyond the first claim plus the declared maximum work age", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    now = new Date("2026-08-17T12:00:46.000Z");
    await fixture.repository.claim(workRef, "worker_two");
    const recoveryClaim = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED").at(-1)!.payload;
    now = new Date("2026-08-17T12:59:40.000Z");
    fixture.db.events.push({
      id: "seed-recovery-renewal", runId: "run-1", sequence: fixture.db.run.version + 1,
      eventType: "FULFILLMENT_WORK_CLAIM_RENEWED",
      payload: {
        ...recoveryClaim,
        claimExpiresAt: new Date(now.getTime() + 10_000).toISOString(),
      },
    });
    fixture.db.run.version += 1;

    const prepared = await fixture.repository.planningAttempt(workRef, "worker_two", registrationNavigationState(), "GOAL");
    expect(prepared.claimExpiresAt).toBe("2026-08-17T13:00:00.000Z");
  });

  it("does not renew planning work after the conveyor execution fence stops", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    now = new Date(now.getTime() + 40_000);
    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", source, "GOAL");
    const plan = await new ExecutionPlanner().plan({ state: source, planType: "GOAL", modelContext: null });
    const renewalsBeforeStop = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED").length;
    fixture.db.attempt.conveyor.status = "STOP_REQUESTED";

    await expect(fixture.repository.recordPlan(workRef, "worker_one", source, plan, prepared.context.planningAttemptRef))
      .rejects.toThrow("FULFILLMENT_PLANNING_FENCE_STALE");

    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED")).toHaveLength(renewalsBeforeStop);
  });

  it("does not persist a planning outcome after the worker claim becomes stale", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    now = new Date(now.getTime() + 46_000);

    await expect(fixture.repository.recordPlanningStop(workRef, "worker_one", source, "GOAL", {
      state: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "provider-timeout",
    })).rejects.toThrow("FULFILLMENT_PLANNING_CLAIM_STALE");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_PLANNING_OUTCOME")).toHaveLength(0);
  });

  it("rejects a receipt generation that does not match its durable work", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    await expect(fixture.repository.settle(workRef, "worker_one", stoppedReceipt(workRef, 2, now))).rejects.toThrow("FULFILLMENT_WORK_GENERATION_STALE");
  });

  it("durably advances the conveyor after a terminal fulfillment and does not duplicate the successor", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.addPendingAttempt("attempt-2");
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    await fixture.repository.settle(workRef, "worker_one", stoppedReceipt(workRef, 1, now));
    await fixture.repository.settle(workRef, "worker_one", stoppedReceipt(workRef, 1, now));
    await fixture.repository.recover();
    expect(fixture.queue.conveyorEffects).toEqual(["cohort-1:attempt-2"]);
  });

  it("binds a frozen shadow work item to READONLY effects without credential or mailbox access", async () => {
    const fixture = harness();
    fixture.db.attempt.conveyor.policy.allowedEffects = "READONLY";
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const claimed = await fixture.repository.claim(fixture.queue.effects[0]!, "worker_one");
    expect(claimed).toMatchObject({ claim: { allowedEffects: "READONLY", kind: "OBSERVE_CURRENT_STATE" }, execution: { credential: null } });
  });

  it("reveals and persists a safe CAPTCHA artifact before reserving provider budget", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const pageState = captchaState("captcha-artifact-first");

    const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", pageState);
    if (reveal.dispatch !== "CREATED") throw new Error("expected fresh reveal authority");
    expect(reveal).toMatchObject({ authorized: true, dispatch: "CREATED" });
    expect(reveal.hydrationBindingNonce).toMatch(/^nonce:[a-f0-9]{64}$/u);
    expect(JSON.stringify(fixture.db.events.find((event) => event.id === reveal.revealRef)?.payload)).not.toContain(reveal.hydrationBindingNonce);
    await expect(fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", pageState))
      .resolves.not.toHaveProperty("hydrationBindingNonce");
    expect(reveal).not.toHaveProperty("provider");
    expect(budgets.reserveTx).not.toHaveBeenCalled();
    await expect(fixture.repository.authorizeCaptcha(workRef, {
      workerId: "worker_one", pageState, artifactRef: "missing-artifact",
    })).rejects.toThrow("CAPTCHA_ARTIFACT_READY_REQUIRED");
    expect(budgets.reserveTx).not.toHaveBeenCalled();
    await expect(fixture.repository.settleCaptchaReveal(workRef, "worker_one", {
      workerId: "worker_one", revealRef: reveal.revealRef, outcome: "NO_ARTIFACT", provider: "capmonster",
    })).rejects.toThrow("CAPTCHA_REVEAL_SETTLEMENT_INPUT_INVALID");

    const settled = await fixture.repository.settleCaptchaReveal(workRef, "worker_one", {
      workerId: "worker_one",
      revealRef: reveal.revealRef,
      outcome: "ARTIFACT_READY",
      artifact: captchaArtifact("turnstile"),
    });
    expect(settled).toMatchObject({ settled: true, replay: false, artifactRef: expect.any(String) });
    await expect(fixture.repository.authorizeCaptcha(workRef, {
      workerId: "worker_one", pageState: captchaState("captcha-artifact-drifted", "/different-challenge"), artifactRef: settled.artifactRef,
    })).rejects.toThrow("CAPTCHA_AUTHORIZATION_ARTIFACT_MISMATCH");
    expect(budgets.reserveTx).not.toHaveBeenCalled();
    const authorization = await fixture.repository.authorizeCaptcha(workRef, {
      workerId: "worker_one", pageState, artifactRef: settled.artifactRef,
    });
    expect(authorization).toMatchObject({
      schemaVersion: "fulfillment-captcha-authorization/v6",
      artifactRef: settled.artifactRef,
      captchaKind: "turnstile",
      provider: "capmonster",
      dispatch: "CREATED",
    });
    expect(budgets.reserveTx).toHaveBeenCalledOnce();
  });

  it("keeps one reveal identity across retries and worker replacement", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const callbackToken = "captcha-reveal-replay-key";
    const fixture = harness(() => now, undefined, undefined, captchaBudgets(), undefined, {
      WORKER_CALLBACK_TOKEN: callbackToken,
      CAPMONSTER_API_KEY: "configured",
    });
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const pageState = captchaState("captcha-reveal-replay");

    const created = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", pageState);
    if (created.dispatch !== "CREATED") throw new Error("expected fresh reveal authority");
    const sameWorkerReplay = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", pageState);
    expect(sameWorkerReplay).toMatchObject({
      revealRef: created.revealRef,
      dispatch: "REPLAY",
      hydrationBindingNonce: created.hydrationBindingNonce,
    });
    const captchaBindingHash = `sha256:${"1".repeat(64)}` as const;
    const requestFingerprint = `hr_post_same_fetch_small_${"2".repeat(64)}_proof_${"3".repeat(64)}`;
    const diagnosticProjection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "fetch", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "safe", headerCount: 2,
      queryKeyCount: 0, bodyKeyCount: 1, fieldClass: "captcha", targetHash: "2".repeat(64), binding: "valid",
      formAction: "different", rejection: "AUTHORITY_MISSING",
    } as const;
    const bindInput = (workerId: string, hydrationBindingNonce: string) => {
      const attestationInput = {
        schemaVersion: "captcha-hydration-bind/v2" as const,
        workRef,
        workerId,
        revealRef: created.revealRef,
        hydrationBindingNonce,
        captchaBindingHash,
        requestFingerprint,
        diagnosticSuffix: requestFingerprint,
        diagnosticProjection,
      };
      return {
        workerId,
        revealRef: created.revealRef,
        hydrationBindingNonce,
        captchaBindingHash,
        requestFingerprint,
        diagnosticSuffix: requestFingerprint,
        diagnosticProjection,
        attestation: `sha256:${createHmac("sha256", callbackToken).update(canonicalLocaleJson(attestationInput)).digest("hex")}`,
      };
    };
    const originalBinding = await fixture.repository.bindCaptchaHydration(
      workRef,
      "worker_one",
      bindInput("worker_one", created.hydrationBindingNonce),
    );

    now = new Date(now.getTime() + 61_000);
    await fixture.repository.claim(workRef, "worker_two");
    const replacementReplay = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_two", pageState);
    expect(replacementReplay).toMatchObject({
      revealRef: created.revealRef,
      dispatch: "REPLAY",
      hydrationBindingNonce: created.hydrationBindingNonce,
    });
    if (replacementReplay.dispatch !== "REPLAY" || !replacementReplay.hydrationBindingNonce) {
      throw new Error("expected recoverable reveal nonce");
    }
    const replacementBinding = await fixture.repository.bindCaptchaHydration(
      workRef,
      "worker_two",
      bindInput("worker_two", replacementReplay.hydrationBindingNonce),
    );
    expect(replacementBinding).toMatchObject({ bindingRef: originalBinding.bindingRef, replay: true });
    await expect(fixture.repository.authorizeCaptchaHydration(workRef, "worker_two", {
      workerId: "worker_two",
      revealRef: created.revealRef,
      bindingRef: replacementBinding.bindingRef,
      captchaBindingHash,
      requestFingerprint,
      requestDigest: `sha256:${"4".repeat(64)}`,
    })).resolves.toMatchObject({ dispatch: "CREATED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED")).toHaveLength(1);
  });

  it("does not downgrade a persisted CAPTCHA artifact when its settlement response is lost", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const budgets = captchaBudgets();
    const fixture = harness(() => now, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const pageState = captchaState("captcha-artifact-response-lost");
    const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", pageState);
    const settled = await fixture.repository.settleCaptchaReveal(workRef, "worker_one", {
      revealRef: reveal.revealRef,
      outcome: "ARTIFACT_READY",
      artifact: captchaArtifact("turnstile"),
    });
    if (!settled.artifactRef) throw new Error("expected persisted CAPTCHA artifact");

    now = new Date(now.getTime() + 61_000);
    await fixture.repository.claim(workRef, "worker_two");
    const recovery = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_two", pageState);
    expect(recovery).toMatchObject({
      authorized: false,
      dispatch: "ARTIFACT_READY",
      revealRef: reveal.revealRef,
      artifactRef: settled.artifactRef,
      artifact: captchaArtifact("turnstile"),
    });
    expect(budgets.reserveTx).not.toHaveBeenCalled();
  });

  it.each([
    { state: "unresolved", settle: false },
    { state: "exhausted", settle: true },
  ])("blocks a new CAPTCHA reveal before hydration when the solver slot is $state", async ({ settle }) => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const authorization = await authorizeCaptchaFromArtifact(
      fixture,
      workRef,
      "worker_one",
      captchaState("captcha-solver-slot-1", "/captcha-1"),
      "turnstile",
    );
    if (settle) {
      await recordCaptchaTaskCreated(fixture, workRef, "worker_one", authorization, "task-1");
      await fixture.repository.settleCaptcha(workRef, "worker_one", {
        authorizationRef: authorization.authorizationRef,
        outcome: "SOLVED",
        provider: "capmonster",
        taskId: "task-1",
        actualUsd: .002,
        applied: true,
      });
    }

    const nextReveal = fixture.repository.authorizeCaptchaReveal(
      workRef,
      "worker_one",
      captchaState("captcha-solver-slot-2", "/captcha-2"),
    );
    if (settle) {
      await expect(nextReveal).resolves.toMatchObject({
        authorized: false,
        dispatch: "BUDGET_EXHAUSTED",
        revealRef: expect.any(String),
      });
    } else {
      await expect(nextReveal).resolves.toMatchObject({
        authorized: false,
        dispatch: "RECONCILIATION_REQUIRED",
      });
    }
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(1);
  });

  it("serializes concurrent CAPTCHA reveals behind the unresolved solver slot", async () => {
    const fixture = harness(undefined, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const authorization = await authorizeCaptchaFromArtifact(
      fixture,
      workRef,
      "worker_one",
      captchaState("captcha-race-slot-1", "/captcha-1"),
      "turnstile",
    );
    const executeRaw = vi.spyOn(fixture.db, "$executeRaw");

    const reveals = await Promise.all([
      fixture.repository.authorizeCaptchaReveal(
        workRef,
        "worker_one",
        captchaState("captcha-race-slot-2", "/captcha-2"),
      ),
      fixture.repository.authorizeCaptchaReveal(
        workRef,
        "worker_one",
        captchaState("captcha-race-slot-3", "/captcha-3"),
      ),
    ]);

    expect(reveals).toEqual([
      expect.objectContaining({ authorized: false, dispatch: "RECONCILIATION_REQUIRED" }),
      expect.objectContaining({ authorized: false, dispatch: "RECONCILIATION_REQUIRED" }),
    ]);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED")).toHaveLength(0);
    const lockScopes = (executeRaw.mock.calls as unknown as Array<[{ values: unknown[] }]>).map(([query]) => query.values[0]);
    expect(lockScopes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(lockScopes)).toEqual(new Set([`fulfillment-work:${authorization.fulfillmentRef}`]));
  });

  it.each([
    { state: "unresolved", settle: false },
    { state: "exhausted", settle: true },
  ])("keeps the run-wide CAPTCHA solver gate across a new recovery work when the prior slot is $state", async ({ settle }) => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const firstWorkRef = fixture.queue.effects[0]!;
    const firstClaim = await fixture.repository.claim(firstWorkRef, "worker_one");
    if (!("claim" in firstClaim)) throw new Error("expected first CAPTCHA work claim");
    const authorization = await authorizeCaptchaFromArtifact(
      fixture,
      firstWorkRef,
      "worker_one",
      captchaState("captcha-cross-work-1", "/captcha-1"),
      "turnstile",
    );
    if (settle) {
      await recordCaptchaTaskCreated(fixture, firstWorkRef, "worker_one", authorization, "task-cross-work-1");
      await fixture.repository.settleCaptcha(firstWorkRef, "worker_one", {
        authorizationRef: authorization.authorizationRef,
        outcome: "SOLVED",
        provider: "capmonster",
        taskId: "task-cross-work-1",
        actualUsd: .002,
        applied: true,
      });
    }
    await fixture.repository.settle(firstWorkRef, "worker_one", {
      ...stoppedReceipt(firstWorkRef, firstClaim.claim.generation, now),
      fact: {
        kind: "OBSERVATION_COMPLETED",
        pageState: registrationPrefillState("captcha-cross-work-next", 2, []),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: true,
        existingCredentialRef: null,
      },
    });
    const nextWorkRef = fixture.queue.effects.at(-1)!;
    expect(nextWorkRef).not.toBe(firstWorkRef);
    await fixture.repository.claim(nextWorkRef, "worker_two");
    const executeRaw = vi.spyOn(fixture.db, "$executeRaw");

    const nextReveal = fixture.repository.authorizeCaptchaReveal(
      nextWorkRef,
      "worker_two",
      captchaState("captcha-cross-work-2", "/captcha-2"),
    );
    if (settle) {
      await expect(nextReveal).resolves.toMatchObject({
        authorized: false,
        dispatch: "BUDGET_EXHAUSTED",
        revealRef: expect.any(String),
      });
    } else {
      await expect(nextReveal).resolves.toMatchObject({
        authorized: false,
        dispatch: "RECONCILIATION_REQUIRED",
        authorizationRef: authorization.authorizationRef,
      });
    }
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_AUTHORIZED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED")).toHaveLength(0);
    const lockScopes = (executeRaw.mock.calls as unknown as Array<[{ values: unknown[] }]>).map(([query]) => query.values[0]);
    expect(new Set(lockScopes)).toEqual(new Set([`fulfillment-work:${authorization.fulfillmentRef}`]));
  });

  it("correlates a settled CAPTCHA slot to its prior work before authorizing the next recovery work", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 2,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(2),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const firstWorkRef = fixture.queue.effects[0]!;
    const firstClaim = await fixture.repository.claim(firstWorkRef, "worker_one");
    if (!("claim" in firstClaim)) throw new Error("expected first CAPTCHA work claim");
    const firstAuthorization = await authorizeCaptchaFromArtifact(
      fixture,
      firstWorkRef,
      "worker_one",
      captchaState("captcha-cross-work-settled-1", "/captcha-1"),
      "turnstile",
    );
    await recordCaptchaTaskCreated(fixture, firstWorkRef, "worker_one", firstAuthorization, "task-cross-work-settled-1");
    await fixture.repository.settleCaptcha(firstWorkRef, "worker_one", {
      authorizationRef: firstAuthorization.authorizationRef,
      outcome: "SOLVED",
      provider: "capmonster",
      taskId: "task-cross-work-settled-1",
      actualUsd: .002,
      applied: true,
    });
    await fixture.repository.settle(firstWorkRef, "worker_one", {
      ...stoppedReceipt(firstWorkRef, firstClaim.claim.generation, now),
      fact: {
        kind: "OBSERVATION_COMPLETED",
        pageState: registrationPrefillState("captcha-cross-work-settled-next", 2, []),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: true,
        existingCredentialRef: null,
      },
    });
    const nextWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(nextWorkRef, "worker_two");

    await expect(authorizeCaptchaFromArtifact(
      fixture,
      nextWorkRef,
      "worker_two",
      captchaState("captcha-cross-work-settled-2", "/captcha-2"),
      "turnstile",
    )).resolves.toMatchObject({ dispatch: "CREATED", ordinal: 2, maxSolves: 2 });
  });

  it("recovers an exact prior-work TASK_NOT_CREATED checkpoint before authorizing the next recovery work", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const budgets = captchaBudgets();
    const fixture = harness(() => now, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 2,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(2),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const firstWorkRef = fixture.queue.effects[0]!;
    const firstClaim = await fixture.repository.claim(firstWorkRef, "worker_one");
    if (!("claim" in firstClaim)) throw new Error("expected first CAPTCHA work claim");
    const firstAuthorization = await authorizeCaptchaFromArtifact(
      fixture,
      firstWorkRef,
      "worker_one",
      captchaState("captcha-cross-work-not-created-1", "/captcha-1"),
      "turnstile",
    );
    await fixture.repository.recordCaptchaProgress(firstWorkRef, "worker_one", {
      authorizationRef: firstAuthorization.authorizationRef,
      provider: "capmonster",
      phase: "TASK_DISPATCH_STARTED",
      dispatchState: "AMBIGUOUS",
    });
    await fixture.repository.recordCaptchaProgress(firstWorkRef, "worker_one", {
      authorizationRef: firstAuthorization.authorizationRef,
      provider: "capmonster",
      phase: "TASK_NOT_CREATED",
      dispatchState: "NOT_DISPATCHED",
      classification: "budget_exhausted",
      retryable: false,
      errorCode: "ERROR_ZERO_BALANCE",
    });
    await fixture.repository.settle(firstWorkRef, "worker_one", {
      ...stoppedReceipt(firstWorkRef, firstClaim.claim.generation, now),
      fact: {
        kind: "OBSERVATION_COMPLETED",
        pageState: registrationPrefillState("captcha-cross-work-not-created-next", 2, []),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: true,
        existingCredentialRef: null,
      },
    });
    const nextWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(nextWorkRef, "worker_two");

    await expect(authorizeCaptchaFromArtifact(
      fixture,
      nextWorkRef,
      "worker_two",
      captchaState("captcha-cross-work-not-created-2", "/captcha-2"),
      "turnstile",
    )).resolves.toMatchObject({ dispatch: "CREATED", ordinal: 2, maxSolves: 2 });
    expect(budgets.releaseTx).toHaveBeenCalledWith(expect.anything(), {
      reservationKey: firstAuthorization.reservationKey,
      dispatchProvenAbsent: true,
    });
    expect(fixture.db.events.find((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED")?.payload)
      .toMatchObject({
        authorizationRef: firstAuthorization.authorizationRef,
        workRef: firstWorkRef,
        outcome: "NOT_DISPATCHED",
      });
  });

  it("keeps one hydration dispatch across recovery works when the first response is unresolved", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const callbackToken = "captcha-cross-work-hydration-key";
    const fixture = harness(() => now, undefined, undefined, captchaBudgets(), undefined, {
      WORKER_CALLBACK_TOKEN: callbackToken,
      RUCAPTCHA_API_KEY: "configured",
    });
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const firstWorkRef = fixture.queue.effects[0]!;
    const firstClaim = await fixture.repository.claim(firstWorkRef, "worker_one");
    if (!("claim" in firstClaim)) throw new Error("expected first CAPTCHA work claim");
    const pageState = captchaState("captcha-cross-work-hydration-1", "/captcha-1");
    const reveal = await fixture.repository.authorizeCaptchaReveal(firstWorkRef, "worker_one", pageState);
    if (reveal.dispatch !== "CREATED") throw new Error("expected initial reveal authority");
    const captchaBindingHash = `sha256:${"a".repeat(64)}` as const;
    const requestFingerprint = `hr_post_same_fetch_small_${"b".repeat(64)}_proof_${"c".repeat(64)}`;
    const diagnosticProjection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "fetch", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "safe", headerCount: 1,
      queryKeyCount: 0, bodyKeyCount: 1, fieldClass: "captcha", targetHash: "d".repeat(64), binding: "valid",
      formAction: "different", rejection: "AUTHORITY_MISSING",
    } as const;
    const attestationInput = {
      schemaVersion: "captcha-hydration-bind/v2" as const,
      workRef: firstWorkRef,
      workerId: "worker_one",
      revealRef: reveal.revealRef,
      hydrationBindingNonce: reveal.hydrationBindingNonce,
      captchaBindingHash,
      requestFingerprint,
      diagnosticSuffix: requestFingerprint,
      diagnosticProjection,
    };
    const binding = await fixture.repository.bindCaptchaHydration(firstWorkRef, "worker_one", {
      workerId: "worker_one",
      revealRef: reveal.revealRef,
      hydrationBindingNonce: reveal.hydrationBindingNonce,
      captchaBindingHash,
      requestFingerprint,
      diagnosticSuffix: requestFingerprint,
      diagnosticProjection,
      attestation: `sha256:${createHmac("sha256", callbackToken).update(canonicalLocaleJson(attestationInput)).digest("hex")}`,
    });
    const hydration = await fixture.repository.authorizeCaptchaHydration(firstWorkRef, "worker_one", {
      workerId: "worker_one",
      revealRef: reveal.revealRef,
      bindingRef: binding.bindingRef,
      captchaBindingHash,
      requestFingerprint,
      requestDigest: `sha256:${"e".repeat(64)}`,
    });
    await fixture.repository.settle(firstWorkRef, "worker_one", {
      ...stoppedReceipt(firstWorkRef, firstClaim.claim.generation, now),
      fact: {
        kind: "OBSERVATION_COMPLETED",
        pageState: registrationPrefillState("captcha-cross-work-hydration-next", 2, []),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: true,
        existingCredentialRef: null,
      },
    });
    const nextWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(nextWorkRef, "worker_two");

    await expect(fixture.repository.authorizeCaptchaReveal(
      nextWorkRef,
      "worker_two",
      captchaState("captcha-cross-work-hydration-2", "/captcha-2"),
    )).resolves.toMatchObject({
      authorized: false,
      dispatch: "RECONCILIATION_REQUIRED",
      revealRef: reveal.revealRef,
      hydrationRef: hydration.hydrationRef,
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_AUTHORIZED")).toHaveLength(0);
  });

  it("requires reconciliation for a malformed persisted CAPTCHA hydration dispatch", async () => {
    const fixture = harness(undefined, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    fixture.db.events.push({
      id: "captcha-hydration-malformed",
      runId: "run-1",
      eventType: "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED",
      sequence: 10_000,
      payload: {
        schemaVersion: "fulfillment-captcha-hydration-dispatch/v2",
        outcome: "DISPATCHED",
      },
    });

    await expect(fixture.repository.authorizeCaptchaReveal(
      workRef,
      "worker_one",
      captchaState("captcha-after-malformed-hydration"),
    )).resolves.toMatchObject({
      authorized: false,
      dispatch: "RECONCILIATION_REQUIRED",
      revealRef: "captcha-hydration-malformed",
      hydrationRef: "captcha-hydration-malformed",
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(0);
  });

  it("requires reconciliation for a persisted CAPTCHA hydration dispatch bound to another fulfillment", async () => {
    const fixture = harness(undefined, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    fixture.db.events.push({
      id: "captcha-hydration-wrong-fulfillment",
      runId: "run-1",
      eventType: "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED",
      sequence: 10_000,
      payload: {
        schemaVersion: "fulfillment-captcha-hydration-dispatch/v2",
        revealRef: "captcha-reveal-wrong-fulfillment",
        bindingRef: "captcha-binding-wrong-fulfillment",
        workRef,
        fulfillmentRef: "fulfillment-other",
        workerId: "worker_one",
        captchaBindingHash: `sha256:${"a".repeat(64)}`,
        requestFingerprint: `hr_post_same_fetch_small_${"b".repeat(64)}_proof_${"c".repeat(64)}`,
        requestDigest: `sha256:${"d".repeat(64)}`,
        outcome: "DISPATCHED",
      },
    });

    await expect(fixture.repository.authorizeCaptchaReveal(
      workRef,
      "worker_one",
      captchaState("captcha-after-wrong-fulfillment-hydration"),
    )).resolves.toMatchObject({
      authorized: false,
      dispatch: "RECONCILIATION_REQUIRED",
      hydrationRef: "captcha-hydration-wrong-fulfillment",
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(0);
  });

  it("accepts an exactly settled legacy v1 hydration and solver lifecycle before authorizing a new reveal", async () => {
    const fixture = harness(undefined, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 2,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(2),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const fulfillmentRef = fixture.db.events.find((event) => event.id === workRef)!.payload.work.fulfillmentRef;
    const authorizationRef = "captcha-authorization-legacy-hydration";
    const hydrationRef = "captcha-hydration-legacy-v1";
    const captchaBindingHash = `sha256:${"a".repeat(64)}`;
    const requestFingerprint = `hr_post_same_xhr_small_${"b".repeat(64)}_proof_${"c".repeat(64)}`;
    const requestDigest = `sha256:${"d".repeat(64)}`;
    fixture.db.events.push(
      {
        id: authorizationRef,
        runId: "run-1",
        eventType: "FULFILLMENT_CAPTCHA_AUTHORIZED",
        sequence: 10_000,
        payload: {
          schemaVersion: "fulfillment-captcha-authorization/v5",
          fulfillmentRef,
          workRef,
          workerId: "worker_one",
          captchaKind: "image_grid_click",
          captchaBindingHash,
          captchaHydrationRequestFingerprint: requestFingerprint,
          ordinal: 1,
          maxSolves: 2,
          provider: "capmonster",
          reservationKey: `captcha:${fulfillmentRef}:1`,
          safeMaximumUsd: .03,
        },
      },
      {
        id: `captcha_settled_${captchaEventDigest({ authorizationRef })}`,
        runId: "run-1",
        eventType: "FULFILLMENT_CAPTCHA_SETTLED",
        sequence: 10_003,
        payload: {
          schemaVersion: "fulfillment-captcha-settlement/v1",
          authorizationRef,
          workRef,
          fulfillmentRef,
          provider: "capmonster",
          captchaKind: "image_grid_click",
          captchaBindingHash,
          captchaHydrationRequestFingerprint: requestFingerprint,
          ordinal: 1,
          outcome: "SOLVED",
          applied: true,
          billedUsd: .002,
          billingBasis: "provider_reported",
        },
      },
      {
        id: hydrationRef,
        runId: "run-1",
        eventType: "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED",
        sequence: 10_001,
        payload: {
          schemaVersion: "fulfillment-captcha-hydration-dispatch/v1",
          authorizationRef,
          workRef,
          fulfillmentRef,
          workerId: "worker_one",
          captchaKind: "image_grid_click",
          captchaBindingHash,
          requestFingerprint,
          requestDigest,
          sessionCookie: "fresh-registration",
          outcome: "DISPATCHED",
        },
      },
      {
        id: `captcha_hydration_settled_${captchaEventDigest({ hydrationRef })}`,
        runId: "run-1",
        eventType: "FULFILLMENT_CAPTCHA_HYDRATION_SETTLED",
        sequence: 10_002,
        payload: {
          schemaVersion: "fulfillment-captcha-hydration-settlement/v1",
          hydrationRef,
          authorizationRef,
          workRef,
          fulfillmentRef,
          captchaBindingHash,
          requestFingerprint,
          requestDigest,
          sessionCookie: "fresh-registration",
          outcome: "GRID_PROVEN",
        },
      },
    );

    await expect(fixture.repository.authorizeCaptchaReveal(
      workRef,
      "worker_one",
      captchaState("captcha-after-settled-legacy-hydration", "/captcha-2"),
    )).resolves.toMatchObject({ authorized: true, dispatch: "CREATED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(1);
  });

  it.each([
    { artifactKind: "turnstile" as const, label: "token" },
    { artifactKind: "image_to_text" as const, label: "image" },
    { artifactKind: "image_grid_click" as const, label: "grid" },
    { artifactKind: "visual_click_coordinates" as const, label: "visual" },
  ])("keeps the pre-hydration trigger binding separate from the post-hydration $label artifact", async ({ artifactKind }) => {
    const budgets = captchaBudgets();
    const callbackToken = "captcha-reveal-hydration-test-key";
    const fixture = harness(undefined, undefined, undefined, budgets, undefined, {
      WORKER_CALLBACK_TOKEN: callbackToken,
      RUCAPTCHA_API_KEY: "configured",
    });
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const pageState = captchaState(`captcha-reveal-hydration-${artifactKind}`);
    const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", pageState);
    if (reveal.dispatch !== "CREATED") throw new Error("expected fresh reveal authority");
    const triggerBindingHash = `sha256:${"a".repeat(64)}` as const;
    const artifactBindingHash = `sha256:${"f".repeat(64)}` as const;
    const requestFingerprint = `hr_post_same_fetch_small_${"b".repeat(64)}_proof_${"e".repeat(64)}`;
    const requestDigest = `sha256:${"c".repeat(64)}`;
    const diagnosticProjection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "fetch", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "safe", headerCount: 3,
      queryKeyCount: 0, bodyKeyCount: 3, fieldClass: "captcha", targetHash: "b".repeat(64), binding: "valid",
      formAction: "different", rejection: "AUTHORITY_MISSING",
    } as const;
    const attestationInput = {
      schemaVersion: "captcha-hydration-bind/v3", workRef, workerId: "worker_one",
      revealRef: reveal.revealRef, hydrationBindingNonce: reveal.hydrationBindingNonce, triggerBindingHash, requestFingerprint,
      diagnosticSuffix: requestFingerprint, diagnosticProjection,
    };
    const attestation = `sha256:${createHmac("sha256", callbackToken).update(canonicalLocaleJson(attestationInput)).digest("hex")}`;

    const binding = await fixture.repository.bindCaptchaHydration(workRef, "worker_one", {
      workerId: "worker_one", revealRef: reveal.revealRef, hydrationBindingNonce: reveal.hydrationBindingNonce, triggerBindingHash, requestFingerprint,
      diagnosticSuffix: requestFingerprint, diagnosticProjection, attestation,
    });
    const hydration = await fixture.repository.authorizeCaptchaHydration(workRef, "worker_one", {
      workerId: "worker_one", revealRef: reveal.revealRef, bindingRef: binding.bindingRef,
      triggerBindingHash, requestFingerprint, requestDigest,
    });
    expect(hydration).toMatchObject({
      schemaVersion: "fulfillment-captcha-hydration-dispatch/v3",
      revealRef: reveal.revealRef,
      triggerBindingHash,
      dispatch: "CREATED",
    });
    expect(budgets.reserveTx).not.toHaveBeenCalled();
    await expect(fixture.repository.settleCaptchaReveal(workRef, "worker_one", {
      revealRef: reveal.revealRef,
      hydrationRef: hydration.hydrationRef,
      outcome: "ARTIFACT_READY",
      artifact: captchaArtifact(artifactKind, artifactBindingHash),
    })).rejects.toThrow("CAPTCHA_REVEAL_HYDRATION_NOT_SETTLED");
    await fixture.repository.settleCaptchaHydration(workRef, "worker_one", {
      hydrationRef: hydration.hydrationRef, outcome: "ARTIFACT_PROVEN",
    });
    const artifact = await fixture.repository.settleCaptchaReveal(workRef, "worker_one", {
      revealRef: reveal.revealRef,
      hydrationRef: hydration.hydrationRef,
      outcome: "ARTIFACT_READY",
      artifact: captchaArtifact(artifactKind, artifactBindingHash),
    });
    await expect(fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", pageState)).resolves.toMatchObject({
      authorized: false,
      dispatch: "ARTIFACT_READY",
      revealRef: reveal.revealRef,
      artifactRef: artifact.artifactRef,
      triggerBindingHash,
      artifact: expect.objectContaining({ artifactKind, bindingHash: artifactBindingHash }),
    });
    const solverAuthorization = await fixture.repository.authorizeCaptcha(workRef, {
      workerId: "worker_one", pageState, artifactRef: artifact.artifactRef,
    });
    expect(solverAuthorization).toMatchObject({ captchaKind: artifactKind, captchaBindingHash: artifactBindingHash });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED")).toHaveLength(1);
  });

  it("settles an unsupported revealed CAPTCHA with bounded visual diagnostics after an authorized loader proves no grid", async () => {
    const callbackToken = "captcha-no-grid-test-key";
    const fixture = harness(undefined, undefined, undefined, captchaBudgets(), undefined, {
      WORKER_CALLBACK_TOKEN: callbackToken,
      RUCAPTCHA_API_KEY: "configured",
    });
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", captchaState("captcha-no-grid"));
    if (reveal.dispatch !== "CREATED") throw new Error("expected fresh reveal authority");
    const captchaBindingHash = `sha256:${"1".repeat(64)}` as const;
    const requestFingerprint = `hr_post_same_xhr_small_${"2".repeat(64)}_proof_${"3".repeat(64)}`;
    const diagnosticProjection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "xhr", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "safe", headerCount: 3,
      queryKeyCount: 0, bodyKeyCount: 1, fieldClass: "captcha", targetHash: "2".repeat(64), binding: "valid",
      formAction: "different", rejection: "AUTHORITY_MISSING",
    } as const;
    const attestationInput = {
      schemaVersion: "captcha-hydration-bind/v2", workRef, workerId: "worker_one", revealRef: reveal.revealRef,
      hydrationBindingNonce: reveal.hydrationBindingNonce, captchaBindingHash, requestFingerprint,
      diagnosticSuffix: requestFingerprint, diagnosticProjection,
    };
    const attestation = `sha256:${createHmac("sha256", callbackToken).update(canonicalLocaleJson(attestationInput)).digest("hex")}`;
    const binding = await fixture.repository.bindCaptchaHydration(workRef, "worker_one", {
      workerId: "worker_one", revealRef: reveal.revealRef, hydrationBindingNonce: reveal.hydrationBindingNonce,
      captchaBindingHash, requestFingerprint, diagnosticSuffix: requestFingerprint, diagnosticProjection, attestation,
    });
    const hydration = await fixture.repository.authorizeCaptchaHydration(workRef, "worker_one", {
      workerId: "worker_one", revealRef: reveal.revealRef, bindingRef: binding.bindingRef, captchaBindingHash,
      requestFingerprint, requestDigest: `sha256:${"4".repeat(64)}`,
    });
    await fixture.repository.settleCaptchaHydration(workRef, "worker_one", {
      hydrationRef: hydration.hydrationRef, outcome: "NO_GRID",
    });
    const diagnosticDetails = {
      schemaVersion: "captcha-bounded-visual-rejection/v1",
      mode: "surface",
      rejection: "VISUAL_REFERENCE_UNPROVEN",
      visualProofFailure: "REGIONS_COVERED",
      realmSafe: true,
      formCount: 1,
      rawWidgetCount: 2,
      boundedWidgetCount: 2,
      outermostWidgetCount: 1,
      boundedSurfaceCount: 2,
      visualTargetCount: 1,
      visualRasterCandidateCount: 3,
      visualVectorCandidateCount: 1,
      visualFullyBoundedCount: 3,
      visualPartiallyVisibleCount: 1,
      visualChoiceCount: 3,
      visualReferenceCount: 1,
      visualMinWidthPx: 24,
      visualMaxWidthPx: 72,
      visualMinHeightPx: 24,
      visualMaxHeightPx: 72,
      instructionCount: 1,
      verifyCount: 1,
      embeddedFrameCount: 0,
      embeddedClipAount: 1,
    } as const;

    await expect(fixture.repository.settleCaptchaReveal(workRef, "worker_one", {
      revealRef: reveal.revealRef,
      hydrationRef: hydration.hydrationRef,
      outcome: "UNSUPPORTED",
      diagnosticCode: "CAPTCHA_INSTRUCTION_INCOMPLETE",
      diagnosticDetails: { ...diagnosticDetails, visualProofFailure: "UNKNOWN" },
    })).rejects.toThrow("CAPTCHA_REVEAL_DIAGNOSTIC_INVALID");

    await expect(fixture.repository.settleCaptchaReveal(workRef, "worker_one", {
      revealRef: reveal.revealRef,
      hydrationRef: hydration.hydrationRef,
      outcome: "UNSUPPORTED",
      diagnosticCode: "CAPTCHA_INSTRUCTION_INCOMPLETE",
      diagnosticDetails,
    })).resolves.toMatchObject({
      settled: true,
      outcome: "UNSUPPORTED",
      diagnosticCode: "CAPTCHA_INSTRUCTION_INCOMPLETE",
      diagnosticDetails,
    });
  });

  it("recovers an orphaned pre-provider reveal only after exact no-grid proof", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const callbackToken = "captcha-no-grid-recovery-test-key";
    const fixture = harness(() => now, undefined, undefined, captchaBudgets(), undefined, {
      WORKER_CALLBACK_TOKEN: callbackToken,
      RUCAPTCHA_API_KEY: "configured",
    });
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const state = captchaState("captcha-no-grid-recovery");
    await fixture.repository.claim(workRef, "worker_one");
    const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", state);
    if (reveal.dispatch !== "CREATED") throw new Error("expected fresh reveal authority");
    const triggerBindingHash = `sha256:${"1".repeat(64)}` as const;
    const requestFingerprint = `hr_post_same_xhr_small_${"2".repeat(64)}_proof_${"3".repeat(64)}`;
    const diagnosticProjection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "xhr", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "safe", headerCount: 3,
      queryKeyCount: 0, bodyKeyCount: 1, fieldClass: "captcha", targetHash: "2".repeat(64), binding: "valid",
      formAction: "different", rejection: "AUTHORITY_MISSING",
    } as const;
    const attestationInput = {
      schemaVersion: "captcha-hydration-bind/v2", workRef, workerId: "worker_one", revealRef: reveal.revealRef,
      hydrationBindingNonce: reveal.hydrationBindingNonce, captchaBindingHash: triggerBindingHash, requestFingerprint,
      diagnosticSuffix: requestFingerprint, diagnosticProjection,
    };
    const attestation = `sha256:${createHmac("sha256", callbackToken).update(canonicalLocaleJson(attestationInput)).digest("hex")}`;
    const binding = await fixture.repository.bindCaptchaHydration(workRef, "worker_one", {
      workerId: "worker_one", revealRef: reveal.revealRef, hydrationBindingNonce: reveal.hydrationBindingNonce,
      captchaBindingHash: triggerBindingHash, requestFingerprint, diagnosticSuffix: requestFingerprint, diagnosticProjection, attestation,
    });
    const hydration = await fixture.repository.authorizeCaptchaHydration(workRef, "worker_one", {
      workerId: "worker_one", revealRef: reveal.revealRef, bindingRef: binding.bindingRef, captchaBindingHash: triggerBindingHash,
      requestFingerprint, requestDigest: `sha256:${"4".repeat(64)}`,
    });
    await fixture.repository.settleCaptchaHydration(workRef, "worker_one", {
      hydrationRef: hydration.hydrationRef,
      outcome: "NO_GRID",
    });

    now = new Date(now.getTime() + 61_000);
    await fixture.repository.claim(workRef, "worker_two");
    const hydrationSettlement = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_CAPTCHA_HYDRATION_SETTLED");
    if (!hydrationSettlement) throw new Error("expected hydration settlement");
    const exactNoGridProof = hydrationSettlement.payload;
    hydrationSettlement.payload = { ...hydrationSettlement.payload, outcome: "RESPONSE_REJECTED" };
    await expect(fixture.repository.authorizeCaptchaReveal(workRef, "worker_two", state)).resolves.toMatchObject({
      authorized: false,
      dispatch: "RECONCILIATION_REQUIRED",
    });
    hydrationSettlement.payload = exactNoGridProof;
    await expect(fixture.repository.authorizeCaptchaReveal(workRef, "worker_two", state)).resolves.toMatchObject({
      authorized: false,
      dispatch: "NO_ARTIFACT_REPLAY",
      revealRef: reveal.revealRef,
      hydrationRef: hydration.hydrationRef,
    });
    await expect(fixture.repository.settleCaptchaReveal(workRef, "worker_two", {
      revealRef: reveal.revealRef,
      hydrationRef: hydration.hydrationRef,
      outcome: "NO_ARTIFACT",
      diagnosticCode: "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID",
    })).resolves.toMatchObject({
      settled: true,
      outcome: "NO_ARTIFACT",
      diagnosticCode: "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID",
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_AUTHORIZED")).toHaveLength(0);
  });

  it("authorizes one exact current CAPTCHA capability idempotently and exhausts the durable domain budget", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const current = captchaState("captcha-observation-1");

    const authorization = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", current, "turnstile");
    expect(authorization).toMatchObject({ authorized: true, dispatch: "CREATED", provider: "capmonster", ordinal: 1, maxSolves: 1 });
    expect(authorization.authorizationRef).toBe(`captcha_authorized_${createHash("sha256").update(canonicalJson({
      fulfillmentRef: authorization.fulfillmentRef,
      workRef,
      semanticStateHash: current.hashes.semanticStateHash,
      artifactRef: authorization.artifactRef,
    })).digest("hex").slice(0, 48)}`);
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", current, "turnstile")).resolves.toMatchObject({ authorized: true, dispatch: "REPLAY", ordinal: 1 });
    await recordCaptchaTaskCreated(fixture, workRef, "worker_one", authorization, "task-1");
    await fixture.repository.settleCaptcha(workRef, "worker_one", { authorizationRef: authorization.authorizationRef, outcome: "SOLVED", provider: "capmonster", taskId: "task-1", actualUsd: .002, applied: true });
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-observation-2", "/captcha-2"), "turnstile")).rejects.toThrow("CAPTCHA_BUDGET_EXHAUSTED");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_AUTHORIZED")).toHaveLength(1);
    expect(budgets.reserveTx).toHaveBeenCalledOnce();
    expect(budgets.commitTx).toHaveBeenCalledOnce();
  });

  it("allows one fresh authorization after a safe NOT_DISPATCHED outcome", async () => {
    const budgetRows = new Map<string, { reservationKey: string; status: string }>();
    const budgets = {
      reserveTx: vi.fn(async (_tx: unknown, input: any) => {
        const ordinalKey = `${input.intentRef}:${input.operation}:${input.provider}:${input.ordinal}`;
        const existing = budgetRows.get(ordinalKey);
        if (existing) return { status: existing.status, reservationDisposition: "REPLAY" as const };
        budgetRows.set(ordinalKey, { reservationKey: input.reservationKey, status: "RESERVED" });
        return { status: "RESERVED", reservationDisposition: "CREATED" as const };
      }),
      commitTx: vi.fn(async (_tx: unknown, input: any) => {
        const row = [...budgetRows.values()].find((candidate) => candidate.reservationKey === input.reservationKey);
        if (row) row.status = "COMMITTED";
        return { status: "COMMITTED", reservationDisposition: "REPLAY" as const };
      }),
      releaseTx: vi.fn(async (_tx: unknown, input: any) => {
        const row = [...budgetRows.values()].find((candidate) => candidate.reservationKey === input.reservationKey);
        if (row) row.status = "RELEASED";
        return { status: "RELEASED", reservationDisposition: "REPLAY" as const };
      }),
    };
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const current = captchaState("captcha-safe-correction");

    const first = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", current, "turnstile");
    await fixture.repository.settleCaptcha(workRef, "worker_one", {
      authorizationRef: first.authorizationRef, outcome: "NOT_DISPATCHED", provider: "capmonster", applied: false,
    });
    const second = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", current, "turnstile");
    expect(second).toMatchObject({ authorized: true, dispatch: "CREATED", ordinal: 1, maxSolves: 1 });
    expect(second.authorizationRef).not.toBe(first.authorizationRef);
    await fixture.repository.settleCaptcha(workRef, "worker_one", {
      authorizationRef: second.authorizationRef, outcome: "NOT_DISPATCHED", provider: "capmonster", applied: false,
    });
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", current, "turnstile"))
      .rejects.toThrow("CAPTCHA_BUDGET_EXHAUSTED");
    expect(budgets.reserveTx).toHaveBeenCalledTimes(2);
    expect((budgets.reserveTx as any).mock.calls.map((call: any[]) => call[1].ordinal)).toEqual([1, 2]);
    expect(budgets.releaseTx).toHaveBeenCalledTimes(2);
  });

  it("allows one fresh paid authorization after the site explicitly rejects the first answer", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets, undefined, { RUCAPTCHA_API_KEY: "configured" });
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 2,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(2),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const registration = registrationPrefillState("captcha-rejected-retry", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, new Date("2026-08-17T12:00:00.000Z")),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: registration, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const contract = vnextSemanticContract("candidate:captcha-rejected-retry", "evidence:captcha-rejected-retry", true);
    Object.assign(fixture.db.attempt, {
      route: "KNOWN", blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" }, adapterVersionId: "version-captcha-rejected-retry",
      adapterVersion: {
        id: "version-captcha-rejected-retry", adapterId: "adapter-captcha-rejected-retry", contract,
        adapter: { id: "adapter-captcha-rejected-retry", type: "exact", status: "production" },
        bindings: [{ domain: "site.test", adapterId: "adapter-captcha-rejected-retry", adapterVersionId: "version-captcha-rejected-retry" }],
        vnextApproval: { revokedAt: null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId },
      },
      vnextCandidateCanaryAuthority: null,
    });
    fixture.db.attempt.conveyor.policy.routeFence = {
      requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "version-captcha-rejected-retry",
      accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT",
    };
    const workRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(workRef, "worker_one");
    const current = captchaState("captcha-rejected-retry");
    const first = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", current, "image_grid_click");
    await recordCaptchaTaskCreated(fixture, workRef, "worker_one", first, "task-rejected");
    await fixture.repository.recordCaptchaProgress(workRef, "worker_one", {
      authorizationRef: first.authorizationRef,
      provider: first.provider,
      phase: "ATTEMPT_FINISHED",
      dispatchState: "CONFIRMED",
      classification: "solved",
      retryable: false,
      taskId: "task-rejected",
    });
    const verification = await fixture.repository.authorizeCaptchaVerification(workRef, "worker_one", {
      schemaVersion: "captcha-verification-authorize/v1",
      workerId: "worker_one",
      authorizationRef: first.authorizationRef,
      artifactRef: first.artifactRef,
      contractId: "secureimg-verify/v1",
      captchaBindingHash: first.captchaBindingHash,
      challengeHash: `sha256:${"d".repeat(64)}`,
      answerDigest: `hmac-sha256:${"a".repeat(64)}`,
      requestDigest: `hmac-sha256:${"b".repeat(64)}`,
      provider: first.provider,
      taskId: "task-rejected",
    });
    if (!verification.authorized) throw new Error("expected CAPTCHA verification authorization");
    await fixture.repository.settleCaptchaVerification(workRef, "worker_one", {
      schemaVersion: "captcha-verification-settle/v1",
      workerId: "worker_one",
      verificationRef: verification.verificationRef,
      outcome: "REJECTED",
    });
    await fixture.repository.settleCaptcha(workRef, "worker_one", {
      authorizationRef: first.authorizationRef,
      outcome: "REJECTED",
      provider: first.provider,
      taskId: "task-rejected",
      applied: false,
      applicationDiagnostic: {
        schemaVersion: "captcha-application/v1",
        reason: "CAPTCHA_VERIFY_RESPONSE_REJECTED",
        stage: "VERIFY_EFFECT",
        selectedCount: 2,
        completedTileClicks: 2,
        verifyAttempted: true,
        verifyCompleted: true,
      },
    });

    const second = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", current, "image_grid_click");
    expect(second).toMatchObject({ authorized: true, dispatch: "CREATED", provider: "rucaptcha", ordinal: 2, maxSolves: 2 });
    expect(second.authorizationRef).not.toBe(first.authorizationRef);
    expect(budgets.reserveTx).toHaveBeenCalledTimes(2);
    expect(budgets.commitTx).toHaveBeenCalledOnce();
    expect(budgets.releaseTx).not.toHaveBeenCalled();
  });

  it("routes an exact image-grid contract to the compatible configured provider", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets, undefined, {
      CAPMONSTER_API_KEY: "configured",
      RUCAPTCHA_API_KEY: "configured",
    });
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    const captchaBindingHash = `sha256:${"a".repeat(64)}` as const;
    const authorization = await authorizeCaptchaFromArtifact(
      fixture, workRef, "worker_one", captchaState("captcha-image-grid"), "image_grid_click", captchaBindingHash,
    );
    expect(authorization).toMatchObject({ provider: "rucaptcha", dispatch: "CREATED", captchaBindingHash });
    const event = fixture.db.events.find((candidate) => candidate.id === authorization.authorizationRef)!;
    event.payload = { ...(event.payload as object), captchaBindingHash: `sha256:${"b".repeat(64)}` };
    await expect(authorizeCaptchaFromArtifact(
      fixture, workRef, "worker_one", captchaState("captcha-image-grid"), "image_grid_click", captchaBindingHash,
    )).rejects.toThrow("CAPTCHA_AUTHORIZATION_BINDING_MISMATCH");
    expect(budgets.reserveTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      operation: "CAPTCHA_SOLVE",
      provider: "rucaptcha",
      projectedUsd: .03,
    }));
  });

  it.each([undefined, "recaptcha.net"] as const)("routes reCAPTCHA v3 Enterprise with domain %s before reserving provider cost", async (apiDomain) => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets, undefined, {
      CAPMONSTER_API_KEY: "configured",
      CAPGURU_API_KEY: "configured",
      RUCAPTCHA_API_KEY: "configured",
    });
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1, "capguru"),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    const authorization = await authorizeCaptchaFromArtifact(
      fixture,
      workRef,
      "worker_one",
      captchaState("captcha-recaptcha-v3-enterprise"),
      "recaptcha_v3",
      undefined,
      true,
      undefined,
      undefined,
      apiDomain,
    );

    const provider = apiDomain ? "rucaptcha" : "capmonster";
    expect(authorization).toMatchObject({ provider, dispatch: "CREATED" });
    expect(budgets.reserveTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      operation: "CAPTCHA_SOLVE",
      provider,
    }));
  });

  it("admits a fresh-registration session Cookie only before any registration mutation", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const budgets = captchaBudgets();
    const callbackToken = "captcha-hydration-cookie-bind-key";
    const fixture = harness(() => now, undefined, undefined, budgets, undefined, {
      CAPMONSTER_API_KEY: "configured", RUCAPTCHA_API_KEY: "configured", WORKER_CALLBACK_TOKEN: callbackToken,
    });
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1, allowedEffects: "LIVE", perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const pageState = registrationPrefillState("cookie-registration", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const workRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(workRef, "worker_one");
    const captchaBindingHash = `sha256:${"a".repeat(64)}` as const;
    const requestFingerprint = `hr_post_same_xhr_small_${"b".repeat(64)}_proof_${"e".repeat(64)}`;
    const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, "worker_one", captchaState("captcha-cookie"));
    if (reveal.dispatch !== "CREATED") throw new Error("expected fresh reveal authority");
    const contract = vnextSemanticContract("candidate:captcha-cookie", "evidence:captcha-cookie", true);
    Object.assign(fixture.db.attempt, {
      route: "KNOWN", blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" }, adapterVersionId: "version-cookie",
      adapterVersion: {
        id: "version-cookie", adapterId: "adapter-cookie", contract,
        adapter: { id: "adapter-cookie", type: "exact", status: "production" },
        bindings: [{ domain: "site.test", adapterId: "adapter-cookie", adapterVersionId: "version-cookie" }],
        vnextApproval: { revokedAt: null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId },
      },
      vnextCandidateCanaryAuthority: null,
    });
    fixture.db.attempt.conveyor.policy.routeFence = {
      requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "version-cookie",
      accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT",
    };
    const diagnosticProjection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "xhr", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "safe", headerCount: 10,
      sessionCookie: "fresh-registration", queryKeyCount: 0, bodyKeyCount: 1, fieldClass: "captcha",
      targetHash: "b".repeat(64), binding: "valid", formAction: "different", rejection: "AUTHORITY_MISSING",
    } as const;
    const attestationInput = {
      schemaVersion: "captcha-hydration-bind/v2", workRef, workerId: "worker_one",
      revealRef: reveal.revealRef, hydrationBindingNonce: reveal.hydrationBindingNonce,
      captchaBindingHash, requestFingerprint, diagnosticSuffix: requestFingerprint, diagnosticProjection,
      sessionCookie: "fresh-registration",
    };
    const attestation = `sha256:${createHmac("sha256", callbackToken).update(canonicalLocaleJson(attestationInput)).digest("hex")}`;
    fixture.db.attempt.conveyor.policy.routeFence.adapterVersionId = "stale-version";
    await expect(fixture.repository.bindCaptchaHydration(workRef, "worker_one", {
      revealRef: reveal.revealRef, hydrationBindingNonce: reveal.hydrationBindingNonce, captchaBindingHash,
      requestFingerprint, diagnosticSuffix: requestFingerprint, diagnosticProjection, sessionCookie: "fresh-registration", attestation,
    })).rejects.toThrow("CAPTCHA_HYDRATION_SESSION_COOKIE_SCOPE_INVALID");
    fixture.db.attempt.conveyor.policy.routeFence.adapterVersionId = "version-cookie";
    const binding = await fixture.repository.bindCaptchaHydration(workRef, "worker_one", {
      revealRef: reveal.revealRef, hydrationBindingNonce: reveal.hydrationBindingNonce, captchaBindingHash,
      requestFingerprint, diagnosticSuffix: requestFingerprint, diagnosticProjection, sessionCookie: "fresh-registration", attestation,
    });
    expect(binding).toMatchObject({ bound: true, replay: false });
    fixture.db.attempt.adapterVersion.adapter.status = "retired";
    await expect(fixture.repository.authorizeCaptchaHydration(workRef, "worker_one", {
      revealRef: reveal.revealRef, bindingRef: binding.bindingRef, captchaBindingHash, requestFingerprint,
      requestDigest: `sha256:${"c".repeat(64)}`, sessionCookie: "fresh-registration",
    })).rejects.toThrow("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
    fixture.db.attempt.adapterVersion.adapter.status = "production";
    await expect(fixture.repository.authorizeCaptchaHydration(workRef, "worker_one", {
      revealRef: reveal.revealRef, bindingRef: binding.bindingRef, captchaBindingHash, requestFingerprint,
      requestDigest: `sha256:${"c".repeat(64)}`,
    })).rejects.toThrow("CAPTCHA_HYDRATION_SCOPE_INVALID");
    fixture.db.attempt.registrationSubmits = 1;
    await expect(fixture.repository.authorizeCaptchaHydration(workRef, "worker_one", {
      revealRef: reveal.revealRef, bindingRef: binding.bindingRef, captchaBindingHash, requestFingerprint,
      requestDigest: `sha256:${"c".repeat(64)}`, sessionCookie: "fresh-registration",
    })).rejects.toThrow("CAPTCHA_HYDRATION_SESSION_COOKIE_MUTATION_PROGRESS");
    fixture.db.attempt.registrationSubmits = 0;
    await expect(fixture.repository.authorizeCaptchaHydration(workRef, "worker_one", {
      revealRef: reveal.revealRef, bindingRef: binding.bindingRef, captchaBindingHash, requestFingerprint,
      requestDigest: `sha256:${"c".repeat(64)}`, sessionCookie: "fresh-registration",
    })).resolves.toMatchObject({ dispatch: "CREATED", sessionCookie: "fresh-registration" });
  });

  it("canonicalizes optional CAPTCHA hydration header kinds and rejects invalid variants", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const projection = {
      schemaVersion: "captcha-hydration-request/v1", method: "post", resource: "xhr", navigation: false,
      origin: "same", frame: "main", bodySize: "small", contentType: "form", headerClass: "forbidden", headerCount: 10,
      forbiddenHeaderKinds: ["standard", "custom"], queryKeyCount: 0, bodyKeyCount: 1, fieldClass: "unknown",
      targetHash: "a".repeat(64), binding: "valid", formAction: "different", rejection: "FORBIDDEN_HEADER",
      untrustedExtra: "not-persisted",
    } as const;
    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "captcha:contract-invalid", captchaHydration: projection },
    })).resolves.toMatchObject({ state: "SETTLED" });
    const settled = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")!.payload as any;
    expect(settled.fact.captchaHydration).toMatchObject({ forbiddenHeaderKinds: ["standard", "custom"] });
    expect(settled.fact.captchaHydration.untrustedExtra).toBeUndefined();
    expect(JSON.stringify(settled.fact.captchaHydration)).not.toContain("not-persisted");

    for (const captchaHydration of [
      { ...projection, forbiddenHeaderKinds: ["custom", "standard"] },
      { ...projection, forbiddenHeaderKinds: ["standard", "standard"] },
      { ...projection, headerClass: "safe" as const, forbiddenHeaderKinds: ["standard"] },
    ]) {
      const invalidFixture = harness(() => now);
      await invalidFixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const invalidWorkRef = invalidFixture.queue.effects[0]!;
      await invalidFixture.repository.claim(invalidWorkRef, "worker_one");
      await expect(invalidFixture.repository.settle(invalidWorkRef, "worker_one", {
        ...stoppedReceipt(invalidWorkRef, 1, now),
        fact: {
          kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "captcha:contract-invalid",
          captchaHydration,
        },
      })).resolves.toMatchObject({ result: { diagnosticRef: "fulfillment-receipt-contract-invalid" } });
    }

    const legacyFixture = harness(() => now);
    await legacyFixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const legacyWorkRef = legacyFixture.queue.effects[0]!;
    await legacyFixture.repository.claim(legacyWorkRef, "worker_one");
    await expect(legacyFixture.repository.settle(legacyWorkRef, "worker_one", {
      ...stoppedReceipt(legacyWorkRef, 1, now),
      fact: {
        kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "captcha:contract-invalid",
        captchaHydration: Object.fromEntries(Object.entries(projection).filter(([key]) => key !== "forbiddenHeaderKinds" && key !== "untrustedExtra")),
      },
    })).resolves.toMatchObject({ state: "SETTLED" });
  });

  it("rejects a persisted solver kind that no longer matches its artifact", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets, undefined, {
      CAPMONSTER_API_KEY: "configured",
      RUCAPTCHA_API_KEY: "configured",
    });
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const state = captchaState("captcha-kind-bound");

    const authorization = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", state, "turnstile");
    const event = fixture.db.events.find((candidate) => candidate.id === authorization.authorizationRef)!;
    event.payload = { ...(event.payload as object), captchaKind: "image_grid_click" };
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", state, "turnstile"))
      .rejects.toThrow("CAPTCHA_AUTHORIZATION_KIND_MISMATCH");
    expect(budgets.reserveTx).toHaveBeenCalledOnce();
    expect(budgets.commitTx).not.toHaveBeenCalled();
  });

  it("does not authorize an image-grid dispatch through an incompatible provider", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets, undefined, {
      CAPMONSTER_API_KEY: "configured",
    });
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    await expect(authorizeCaptchaFromArtifact(
      fixture, workRef, "worker_one", captchaState("captcha-image-grid-unavailable"), "image_grid_click",
    )).rejects.toThrow("CAPTCHA_PROVIDER_UNAVAILABLE");
    expect(budgets.reserveTx).not.toHaveBeenCalled();
  });

  it("authorizes distinct CAPTCHA observations up to the configured durable domain budget", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 3,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(3),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    for (let ordinal = 1; ordinal <= 3; ordinal += 1) {
      const authorization = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState(`captcha-observation-${ordinal}`, `/captcha-${ordinal}`), "turnstile");
      expect(authorization).toMatchObject({ ordinal, maxSolves: 3 });
      await recordCaptchaTaskCreated(fixture, workRef, "worker_one", authorization, `task-${ordinal}`);
      await fixture.repository.settleCaptcha(workRef, "worker_one", { authorizationRef: authorization.authorizationRef, outcome: "SOLVED", provider: "capmonster", taskId: `task-${ordinal}`, actualUsd: .002, applied: true });
    }
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-observation-4", "/captcha-4"), "turnstile")).rejects.toThrow("CAPTCHA_BUDGET_EXHAUSTED");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_AUTHORIZED")).toHaveLength(3);
  });

  it("requires reconciliation instead of issuing a second CAPTCHA authority after a crash", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 3,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(3),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-before-crash", "/captcha-1"), "turnstile");
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-after-crash", "/captcha-2"), "turnstile"))
      .rejects.toThrow("CAPTCHA_RECONCILIATION_REQUIRED");
    expect(budgets.reserveTx).toHaveBeenCalledOnce();
  });

  it("reconciles a lost token CAPTCHA authorization response before worker reclaim", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const state = captchaState("captcha-authorization-response-lost");

    await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", state, "turnstile");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_AUTHORIZED")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED")).toHaveLength(0);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED")).toHaveLength(0);

    now = new Date(now.getTime() + 61_000);
    await fixture.repository.claim(workRef, "worker_two");

    await expect(fixture.repository.authorizeCaptchaReveal(workRef, "worker_two", state)).resolves.toMatchObject({
      authorized: false,
      dispatch: "RECONCILIATION_REQUIRED",
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_AUTHORIZED")).toHaveLength(1);
  });

  it("settles each project CAPTCHA authority once against the exact provider receipt", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 3,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(3),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    const first = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-project-1", "/captcha-1"), "turnstile");
    await recordCaptchaTaskCreated(fixture, workRef, "worker_one", first, "task-1");
    await fixture.repository.settleCaptcha(workRef, "worker_one", { authorizationRef: first.authorizationRef, outcome: "SOLVED", provider: "capmonster", taskId: "task-1", actualUsd: .002, applied: true });
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", { authorizationRef: first.authorizationRef, outcome: "SOLVED", provider: "capmonster", taskId: "task-1", actualUsd: .002, applied: true }))
      .resolves.toMatchObject({ replay: true });
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", { authorizationRef: first.authorizationRef, outcome: "DISPATCH_AMBIGUOUS", provider: "capmonster", applied: false }))
      .rejects.toThrow("CAPTCHA_SETTLEMENT_IDEMPOTENCY_CONFLICT");

    const second = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-project-2", "/captcha-2"), "turnstile");
    await fixture.repository.settleCaptcha(workRef, "worker_one", { authorizationRef: second.authorizationRef, outcome: "NOT_DISPATCHED", provider: "capmonster", applied: false });
    const third = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-project-3", "/captcha-3"), "turnstile");
    await fixture.repository.settleCaptcha(workRef, "worker_one", { authorizationRef: third.authorizationRef, outcome: "DISPATCH_AMBIGUOUS", provider: "capmonster", applied: false });
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-project-4", "/captcha-4"), "turnstile"))
      .rejects.toThrow("CAPTCHA_RECONCILIATION_REQUIRED");

    expect((budgets.reserveTx as any).mock.calls.map((call: any[]) => call[1]).filter((entry: any) => entry.operation === "CAPTCHA_SOLVE"))
      .toEqual([1, 2, 3].map((ordinal) => expect.objectContaining({ ordinal, projectedUsd: .03, costState: "KNOWN" })));

    expect((budgets.commitTx as any).mock.calls.map((call: any[]) => call[1]).filter((entry: any) => entry.usageReceipt?.costCategory === "captcha"))
      .toEqual([
        expect.objectContaining({ actualUsd: .002, providerRequestId: "task-1", usageReceipt: expect.objectContaining({ outcome: "SOLVED", billable: "provider_reported", units: { solves: 1 } }) }),
        expect.objectContaining({ actualUsd: .03, usageReceipt: expect.objectContaining({ outcome: "DISPATCH_AMBIGUOUS", billable: "unknown_conservative_projection", units: { solves: 1 } }) }),
      ]);
    expect(budgets.releaseTx).toHaveBeenCalledOnce();
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED")).toHaveLength(3);
  });

  it("persists exact failed-application diagnostics once without changing spend or permitting a retry", async () => {
    const budgets = captchaBudgets();
    const fixture = harness(undefined, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy, captchaSolves: 1, allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26, providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const authorization = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-application", "/captcha-application"), "turnstile");
    await recordCaptchaTaskCreated(fixture, workRef, "worker_one", authorization, "task-application");
    const applicationDiagnostic = {
      schemaVersion: "captcha-application/v1", reason: "CUSTOM_GRID_FORBIDDEN_HTTP_MUTATION", stage: "VERIFY_EFFECT",
      selectedCount: 36, completedTileClicks: 36, verifyAttempted: true, verifyCompleted: true,
      guard: { source: "APPLY", effect: "HTTP_MUTATION" },
    } as const;
    const input = { authorizationRef: authorization.authorizationRef, outcome: "DISPATCH_AMBIGUOUS", provider: "capmonster",
      taskId: "task-application", applied: false, applicationDiagnostic };
    for (const invalid of [
      { ...applicationDiagnostic, reason: "SECRET_ABCDEF12345678" },
      { ...applicationDiagnostic, selectedCount: 37 },
      { ...applicationDiagnostic, completedTileClicks: 37 },
      { ...applicationDiagnostic, verifyAttempted: false },
      { ...applicationDiagnostic, guard: { ...applicationDiagnostic.guard, url: "https://private.test" } },
      { ...applicationDiagnostic, token: "private-token" },
    ]) {
      await expect(fixture.repository.settleCaptcha(workRef, "worker_one", { ...input, applicationDiagnostic: invalid }))
        .rejects.toThrow("CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID");
    }
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", { ...input, outcome: "SOLVED", applied: true }))
      .rejects.toThrow("CAPTCHA_SETTLEMENT_INPUT_INVALID");
    expect(budgets.commitTx).not.toHaveBeenCalled();
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED")).toHaveLength(0);

    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", input)).resolves.toMatchObject({
      settled: true, replay: false, outcome: "DISPATCH_AMBIGUOUS", applied: false, applicationDiagnostic,
      billedUsd: .03, billingBasis: "unknown_conservative_projection",
    });
    const persisted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED")!;
    expect(persisted.payload).toMatchObject({ applicationDiagnostic });
    const persistedJson = JSON.stringify(persisted.payload);
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", JSON.parse(JSON.stringify(input))))
      .resolves.toMatchObject({ replay: true, applicationDiagnostic });
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", {
      ...input, applicationDiagnostic: { ...applicationDiagnostic, stage: "GUARD_RELEASE" },
    })).rejects.toThrow("CAPTCHA_SETTLEMENT_IDEMPOTENCY_CONFLICT");
    const { applicationDiagnostic: _diagnostic, ...withoutDiagnostic } = input;
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", withoutDiagnostic))
      .rejects.toThrow("CAPTCHA_SETTLEMENT_IDEMPOTENCY_CONFLICT");
    expect(JSON.stringify(persisted.payload)).toBe(persistedJson);
    expect(JSON.stringify(fixture.db.events)).not.toMatch(/private-token|private\.test|SECRET_ABCDEF/);
    expect(budgets.commitTx).toHaveBeenCalledOnce();
    expect(budgets.releaseTx).not.toHaveBeenCalled();
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-after-application", "/after"), "turnstile"))
      .rejects.toThrow("CAPTCHA_RECONCILIATION_REQUIRED");
  });

  it.each(["DISPATCH_AMBIGUOUS", "NOT_DISPATCHED"])("preserves historical %s settlement omission and replay hashes", async (outcome) => {
    const fixture = harness(undefined, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy, captchaSolves: 1, allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26, providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const authorization = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", captchaState("captcha-legacy-application", "/legacy"), "turnstile");
    const input = { authorizationRef: authorization.authorizationRef, outcome, provider: "capmonster", applied: false };
    await fixture.repository.settleCaptcha(workRef, "worker_one", input);
    const event = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED")!;
    const original = JSON.stringify(event.payload);
    expect(Object.hasOwn(event.payload as object, "applicationDiagnostic")).toBe(false);
    const replay = await fixture.repository.settleCaptcha(workRef, "worker_one", input);
    expect(replay).toMatchObject({ replay: true });
    expect(Object.hasOwn(replay, "applicationDiagnostic")).toBe(false);
    expect(JSON.stringify(event.payload)).toBe(original);
  });

  it("requires the exact current v6 provider task chain before accepting SOLVED", async () => {
    const fixture = harness(undefined, undefined, undefined, captchaBudgets());
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const authorization = await authorizeCaptchaFromArtifact(
      fixture,
      workRef,
      "worker_one",
      captchaState("captcha-v6-task-chain"),
      "turnstile",
    );
    const settlement = {
      authorizationRef: authorization.authorizationRef,
      outcome: "SOLVED",
      provider: "capmonster",
      taskId: "task-v6-chain",
      actualUsd: .002,
      applied: true,
    } as const;

    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", settlement))
      .rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
    await fixture.repository.recordCaptchaProgress(workRef, "worker_one", {
      authorizationRef: authorization.authorizationRef,
      provider: "capmonster",
      phase: "TASK_DISPATCH_STARTED",
      dispatchState: "AMBIGUOUS",
    });
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", settlement))
      .rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
    await fixture.repository.recordCaptchaProgress(workRef, "worker_one", {
      authorizationRef: authorization.authorizationRef,
      provider: "capmonster",
      phase: "TASK_CREATED",
      dispatchState: "CONFIRMED",
      taskId: "task-v6-chain",
    });
    await expect(fixture.repository.settleCaptcha(workRef, "worker_one", settlement))
      .resolves.toMatchObject({ outcome: "SOLVED", providerRequestId: "task-v6-chain" });
  });

  it.each(["artifactRef", "TASK_DISPATCH_STARTED", "TASK_CREATED"])(
    "requires reconciliation before another reveal when a prior v6 SOLVED record is missing %s",
    async (missingEvidence) => {
      const fixture = harness(undefined, undefined, undefined, captchaBudgets());
      fixture.db.attempt.conveyor.policy = {
        ...fixture.db.attempt.conveyor.policy,
        captchaSolves: 2,
        allowedEffects: "LIVE",
        perDomainAiBudgetUsd: .26,
        globalAiBudgetUsd: .26,
        providerCostForecast: readyProviderCostForecast(2),
      };
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      await fixture.repository.claim(workRef, "worker_one");
      const authorization = await authorizeCaptchaFromArtifact(
        fixture,
        workRef,
        "worker_one",
        captchaState("captcha-v6-prior-evidence-1", "/captcha-1"),
        "turnstile",
      );
      await recordCaptchaTaskCreated(fixture, workRef, "worker_one", authorization, "task-v6-prior-evidence");
      await fixture.repository.settleCaptcha(workRef, "worker_one", {
        authorizationRef: authorization.authorizationRef,
        outcome: "SOLVED",
        provider: "capmonster",
        taskId: "task-v6-prior-evidence",
        actualUsd: .002,
        applied: true,
      });
      if (missingEvidence === "artifactRef") {
        const settlement = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED")!;
        delete settlement.payload.artifactRef;
      } else {
        fixture.db.events = fixture.db.events.filter((event) =>
          !(event.eventType === "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT" && event.payload.phase === missingEvidence));
      }

      await expect(fixture.repository.authorizeCaptchaReveal(
        workRef,
        "worker_one",
        captchaState("captcha-v6-prior-evidence-2", "/captcha-2"),
      )).resolves.toMatchObject({
        authorized: false,
        dispatch: "RECONCILIATION_REQUIRED",
        authorizationRef: authorization.authorizationRef,
      });
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED")).toHaveLength(1);
    },
  );

  it.each([
    { artifactKind: "visual_click_coordinates", gridSize: "3x3" },
    { artifactKind: "image_grid_click", gridSize: "3x3" },
    { artifactKind: "image_grid_click", gridSize: "3x4" },
    { artifactKind: "image_grid_click", gridSize: "4x4" },
  ] as const)("persists idempotent $artifactKind $gridSize provider checkpoints and fails closed around task creation", async ({ artifactKind, gridSize }) => {
    const artifactsDir = await mkdtemp(join(tmpdir(), "captcha-failure-durable-"));
    onTestFinished(() => rm(artifactsDir, { recursive: true, force: true }));
    const evidenceRef = `captcha-failure-${"c".repeat(64)}/manifest.json`;
    const evidenceDir = join(artifactsDir, evidenceRef.split("/")[0]!);
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
    const task = "Click the blue square.";
    const taskTextHash = `sha256:${createHash("sha256").update(task).update("\0").digest("hex")}` as const;
    const manifest = `${JSON.stringify({
      schemaVersion: "captcha-provider-failure-evidence/v1",
      artifactKind,
      artifactBindingHash: `sha256:${"f".repeat(64)}`,
      artifactChallengeHash: `sha256:${"d".repeat(64)}`,
      ...(artifactKind === "image_grid_click" ? { grid: gridSize } : { width: 120, height: 80 }),
      task,
      taskTextHash,
      imageFile: "challenge.png",
      imageHash: `sha256:${createHash("sha256").update(image).digest("hex")}`,
      provider: "rucaptcha",
      providerRequestId: "task42",
      classification: "timeout",
      retryable: true,
      errorCode: "CAPTCHA_PROVIDER_TIMEOUT",
      dispatchState: "CONFIRMED",
    }, null, 2)}\n`;
    await mkdir(evidenceDir);
    await Promise.all([
      writeFile(join(evidenceDir, "challenge.png"), image),
      writeFile(join(evidenceDir, "manifest.json"), manifest),
    ]);
    const evidenceHash = `sha256:${createHash("sha256").update(manifest).digest("hex")}`;
    const cases = [
      {
        terminal: { phase: "TASK_CREATED", dispatchState: "CONFIRMED", taskId: "task:42" },
        finished: {
          phase: "ATTEMPT_FINISHED", dispatchState: "CONFIRMED", classification: "timeout", retryable: true,
          errorCode: "CAPTCHA_PROVIDER_TIMEOUT", taskId: "task:42",
          failureEvidenceRef: evidenceRef,
          failureEvidenceHash: evidenceHash,
        },
        conflictingTerminal: { phase: "TASK_CREATED", dispatchState: "CONFIRMED", taskId: "task:other" },
        providerRequestId: "task42",
      },
      {
        terminal: { phase: "TASK_NOT_CREATED", dispatchState: "NOT_DISPATCHED", classification: "budget_exhausted", retryable: false, errorCode: "ERROR_ZERO_BALANCE" },
        finished: { phase: "ATTEMPT_FINISHED", dispatchState: "NOT_DISPATCHED", classification: "budget_exhausted", retryable: false, errorCode: "ERROR_ZERO_BALANCE" },
        conflictingTerminal: { phase: "TASK_NOT_CREATED", dispatchState: "NOT_DISPATCHED", classification: "configuration", retryable: false, errorCode: "ERROR_KEY_DOES_NOT_EXIST" },
        providerRequestId: null,
      },
    ] as const;

    for (const [index, scenario] of cases.entries()) {
      const budgets = captchaBudgets();
      const fixture = harness(undefined, undefined, undefined, budgets, undefined, {
        PLATFORM_ARTIFACTS_DIR: artifactsDir,
        RUCAPTCHA_API_KEY: "configured",
      });
      enableKnownCaptchaRoute(fixture);
      fixture.db.attempt.conveyor.policy = {
        ...fixture.db.attempt.conveyor.policy,
        captchaSolves: 1,
        allowedEffects: "LIVE",
        perDomainAiBudgetUsd: .26,
        globalAiBudgetUsd: .26,
        providerCostForecast: readyProviderCostForecast(1, "rucaptcha"),
      };
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      await fixture.repository.claim(workRef, "worker_one");
      const state = captchaState(`captcha-provider-checkpoint-${index}`);
      const authorization = await authorizeCaptchaFromArtifact(
        fixture, workRef, "worker_one", state, artifactKind, undefined, false, taskTextHash, gridSize,
      );
      const scope = { authorizationRef: authorization.authorizationRef, provider: "rucaptcha" } as const;

      await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...scenario.terminal }))
        .rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_ORDER_INVALID");
      await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", {
        ...scope, provider: "capmonster", phase: "BROKER_STARTED", dispatchState: "NOT_DISPATCHED",
      })).rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_SCOPE_INVALID");
      const beforeTerminal = [
        { phase: "ATTEMPT_STARTED", dispatchState: "NOT_DISPATCHED" },
        { phase: "BROKER_STARTED", dispatchState: "NOT_DISPATCHED" },
        { phase: "TASK_DISPATCH_STARTED", dispatchState: "AMBIGUOUS" },
      ] as const;
      for (const checkpoint of beforeTerminal) {
        const recorded = await fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...checkpoint });
        await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...checkpoint }))
          .resolves.toMatchObject({ recorded: true, replay: true, checkpointRef: recorded.checkpointRef });
      }
      await expect(fixture.repository.settleCaptcha(workRef, "worker_one", {
        ...scope, outcome: "NOT_DISPATCHED", applied: false,
      })).rejects.toThrow("CAPTCHA_SETTLEMENT_DISPATCH_STATE_CONFLICT");

      const terminal = await fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...scenario.terminal });
      await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...scenario.terminal }))
        .resolves.toMatchObject({ recorded: true, replay: true, checkpointRef: terminal.checkpointRef });
      await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...scenario.conflictingTerminal }))
        .rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_IDEMPOTENCY_CONFLICT");
      await fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...scenario.finished });
      if (index === 0) {
        expect(fixture.db.events.find((event) => event.eventType === "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT"
          && event.payload.phase === "ATTEMPT_FINISHED")?.payload).toMatchObject({
          failureEvidenceRef: evidenceRef,
          failureEvidenceHash: evidenceHash,
        });
        await writeFile(join(evidenceDir, "manifest.json"), "{}\n");
        await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...scenario.finished }))
          .rejects.toThrow("CAPTCHA_FAILURE_EVIDENCE_INVALID");
        await writeFile(join(evidenceDir, "manifest.json"), manifest);
        for (const mutation of [
          { artifactKind: artifactKind === "image_grid_click" ? "visual_click_coordinates" : "image_grid_click" },
          ...(artifactKind === "image_grid_click" ? [{ grid: gridSize === "4x4" ? "3x3" : "4x4" }, { width: 120, height: 80 }] : [{ width: 121 }]),
        ]) {
          const changedManifest = `${JSON.stringify({ ...JSON.parse(manifest), ...mutation })}\n`;
          await writeFile(join(evidenceDir, "manifest.json"), changedManifest);
          await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", {
            ...scope, ...scenario.finished,
            failureEvidenceHash: `sha256:${createHash("sha256").update(changedManifest).digest("hex")}`,
          })).rejects.toThrow("CAPTCHA_FAILURE_EVIDENCE_INVALID");
        }
        await writeFile(join(evidenceDir, "manifest.json"), manifest);
        const physicalEvidenceDir = `${evidenceDir}-physical`;
        await rename(evidenceDir, physicalEvidenceDir);
        await symlink(physicalEvidenceDir, evidenceDir, "dir");
        await expect(fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...scenario.finished }))
          .rejects.toThrow("CAPTCHA_FAILURE_EVIDENCE_INVALID");
        await unlink(evidenceDir);
        await rename(physicalEvidenceDir, evidenceDir);
      }

      if (scenario.providerRequestId) {
        const replayed = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", state, "turnstile");
        expect(replayed).toMatchObject({ dispatch: "REPLAY" });
        expect(replayed).not.toHaveProperty("providerDispatchProof");
        await expect(fixture.repository.settleCaptcha(workRef, "worker_one", {
          ...scope, outcome: "DISPATCH_AMBIGUOUS", applied: false, taskId: "different-task",
        })).rejects.toThrow("CAPTCHA_SETTLEMENT_PROVIDER_RECEIPT_CONFLICT");
        await expect(fixture.repository.settleCaptcha(workRef, "worker_one", {
          ...scope, outcome: "DISPATCH_AMBIGUOUS", applied: false,
        })).resolves.toMatchObject({ providerRequestId: scenario.providerRequestId });
        expect(budgets.commitTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          providerRequestId: scenario.providerRequestId,
        }));
      } else {
        await expect(fixture.repository.settleCaptcha(workRef, "worker_one", {
          ...scope, outcome: "DISPATCH_AMBIGUOUS", applied: false, taskId: "::",
        })).rejects.toThrow("CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED");
        await expect(fixture.repository.settleCaptcha(workRef, "worker_one", {
          ...scope, outcome: "DISPATCH_AMBIGUOUS", applied: false,
        })).resolves.toMatchObject({ outcome: "NOT_DISPATCHED", billingBasis: "released_no_dispatch" });
        await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", state, "turnstile"))
          .resolves.toMatchObject({ dispatch: "CREATED", ordinal: 1 });
        expect(budgets.releaseTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          dispatchProvenAbsent: true,
        }));
      }
      if (scenario.providerRequestId) expect(budgets.releaseTx).not.toHaveBeenCalled();
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT")).toHaveLength(5);
    }
  });

  it("recovers a proven non-dispatch after a worker restart and issues one fresh authorization", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const budgets = captchaBudgets();
    const fixture = harness(() => now, undefined, undefined, budgets);
    fixture.db.attempt.conveyor.policy = {
      ...fixture.db.attempt.conveyor.policy,
      captchaSolves: 1,
      allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      providerCostForecast: readyProviderCostForecast(1),
    };
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const state = captchaState("captcha-before-worker-restart");
    const oldAuthorization = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_one", state, "turnstile");
    const scope = { authorizationRef: oldAuthorization.authorizationRef, provider: "capmonster" } as const;
    for (const checkpoint of [
      { phase: "ATTEMPT_STARTED", dispatchState: "NOT_DISPATCHED" },
      { phase: "BROKER_STARTED", dispatchState: "NOT_DISPATCHED" },
      { phase: "TASK_DISPATCH_STARTED", dispatchState: "AMBIGUOUS" },
      { phase: "TASK_NOT_CREATED", dispatchState: "NOT_DISPATCHED", classification: "budget_exhausted", retryable: false, errorCode: "ERROR_ZERO_BALANCE" },
    ] as const) {
      await fixture.repository.recordCaptchaProgress(workRef, "worker_one", { ...scope, ...checkpoint });
    }

    now = new Date(now.getTime() + 61_000);
    await fixture.repository.claim(workRef, "worker_two");
    await expect(authorizeCaptchaFromArtifact(fixture, workRef, "worker_two", state, "turnstile"))
      .resolves.toMatchObject({
        authorizationRef: oldAuthorization.authorizationRef,
        dispatch: "REPLAY",
        providerDispatchProof: "TASK_NOT_CREATED",
        settlementOutcome: "NOT_DISPATCHED",
      });
    expect(budgets.releaseTx).toHaveBeenCalledOnce();
    expect(budgets.releaseTx).toHaveBeenCalledWith(expect.anything(), {
      reservationKey: oldAuthorization.reservationKey,
      dispatchProvenAbsent: true,
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_CAPTCHA_SETTLED"))
      .toEqual([expect.objectContaining({ payload: expect.objectContaining({
        authorizationRef: oldAuthorization.authorizationRef,
        outcome: "NOT_DISPATCHED",
        applied: false,
        billedUsd: 0,
      }) })]);

    const freshAuthorization = await authorizeCaptchaFromArtifact(fixture, workRef, "worker_two", state, "turnstile");
    expect(freshAuthorization).toMatchObject({ dispatch: "CREATED", workerId: "worker_two", ordinal: 1 });
    expect(freshAuthorization.authorizationRef).not.toBe(oldAuthorization.authorizationRef);
    expect(budgets.reserveTx).toHaveBeenCalledTimes(2);
    expect(budgets.commitTx).not.toHaveBeenCalled();
  });

  it("persists semantic transition memory and excludes the same action after a worker restart", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const fromState = registrationNavigationState();
    const { hashes: _hashes, ...fromBody } = fromState;
    const toBody = { ...fromBody, observationId: "observation-reentered" };
    const canonicalTo = { ...toBody, hashes: computeStructuredPageStateHashes(toBody, null) } as StructuredPageState;

    await expect(fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState, actionId: fromState.actions[0]!.actionId, toState: canonicalTo, outcome: "NO_PROGRESS",
    })).resolves.toMatchObject({ recorded: true });
    const legacyTransition = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_SEMANTIC_TRANSITION")!;
    delete legacyTransition.payload.actionEquivalenceKey;
    await expect(fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState, actionId: fromState.actions[0]!.actionId, toState: canonicalTo, outcome: "NO_PROGRESS",
    })).resolves.toMatchObject({ recorded: false });

    const context = await fixture.repository.planningContext(workRef, "worker_one", fromState);
    expect(context.state.progress.failedTransitionIds).toEqual([fromState.actions[0]!.actionId]);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_SEMANTIC_TRANSITION")).toHaveLength(1);
  });

  it("carries semantic transition memory across work stages into route learning", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const state = registrationNavigationState();

    await fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState: state, actionId: state.actions[0]!.actionId, toState: state, outcome: "NO_PROGRESS",
    });
    fixture.db.events.find((event) => event.eventType === "FULFILLMENT_SEMANTIC_TRANSITION")!.payload.workRef = "previous_stage_work_ref";

    const context = await fixture.repository.planningContext(workRef, "worker_one", state);
    expect(context.state.progress.failedTransitionIds).toEqual([state.actions[0]!.actionId]);
    expect(context.routeKnowledge).toMatchObject({
      schemaVersion: "site-route-knowledge/v1",
      mode: "ROUTE_LEARNING",
      nextGoal: "ACCOUNT_ACQUISITION",
      exploredSemanticStates: 1,
      rejectedCurrentTransitions: [{ semanticFamily: state.actions[0]!.semanticFamily, outcome: "NO_PROGRESS" }],
    });
  });

  it("reuses proven semantic transitions from an earlier run on the same site", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const state = registrationNavigationState();

    await fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState: state, actionId: state.actions[0]!.actionId, toState: state, outcome: "PROGRESS",
    });
    const historical = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_SEMANTIC_TRANSITION")!;
    historical.runId = "run-prior";
    fixture.db.nextAttempt = {
      id: "attempt-prior", siteId: "site-1", platformRunId: "run-prior", status: "TERMINAL",
      createdAt: new Date("2026-08-16T12:00:00.000Z"), conveyor: { status: "COMPLETED" },
    };

    const context = await fixture.repository.planningContext(workRef, "worker_one", state);

    expect(context.routeKnowledge.provedSemanticFamilies).toContain(state.actions[0]!.semanticFamily);
    expect(context.routeKnowledge.rejectedCurrentTransitions).toEqual([]);
  });

  it("sources registration authority lineage only from an UNKNOWN fresh-registration authority", async () => {
    const fresh = harness();
    await fresh.repository.ensure("attempt-1" as PlacementIntentRef);
    const freshWorkRef = fresh.queue.effects[0]!;
    fresh.db.events.find((event) => event.id === freshWorkRef)!.payload.work.kind = "VERIFY_PUBLIC";
    await fresh.repository.claim(freshWorkRef, "worker_one");
    const candidate = vnextFreshRegistrationCandidateContract();
    const freshRegistrationPlanHash = "f".repeat(64);
    Object.assign(fresh.db.attempt, {
      route: "UNKNOWN",
      blockerDetail: { routeReason: "VNEXT_CANDIDATE_CANARY_APPROVED" },
      vnextCandidateCanaryAuthority: {
        id: "authority-fresh",
        attemptId: "attempt-1",
        status: "RUNNING",
        expiresAt: new Date("2026-08-17T12:30:00.000Z"),
        domain: "site.test",
        siteId: "site-1",
        releaseSha: "d".repeat(40),
        accountRouteKind: "FRESH_REGISTRATION",
        freshRegistrationPlanHash,
        candidateId: "candidate-fresh",
        candidateRef: candidate.candidateRef,
        candidateHash: candidate.candidateHash,
        acceptedEvidenceManifestId: candidate.source.acceptedEvidenceManifestId,
        manifestHash: candidate.source.manifestHash,
        snapshotHash: candidate.source.snapshotHash,
        permissionEvidence: null,
        candidate: {
          id: "candidate-fresh",
          siteId: "site-1",
          status: "CANARY_ELIGIBLE",
          contract: candidate,
          candidateRef: candidate.candidateRef,
          acceptedEvidenceManifestId: candidate.source.acceptedEvidenceManifestId,
          manifestHash: candidate.source.manifestHash,
          snapshotHash: candidate.source.snapshotHash,
        },
      },
    });

    await expect(fresh.repository.planningContext(freshWorkRef, "worker_one", registrationPrefillState("fresh-authority", 1, [])))
      .resolves.toMatchObject({ candidateRegistrationPlanHash: null });

    const known = harness();
    const contract = vnextSemanticContract();
    const approval = { revokedAt: null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId };
    Object.assign(known.db.attempt, {
      route: "KNOWN",
      blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
      adapterVersionId: "version-known",
      adapterVersion: {
        id: "version-known",
        adapterId: "adapter-known",
        contract,
        adapter: { id: "adapter-known", type: "exact", status: "production" },
        bindings: [{ domain: "site.test", adapterId: "adapter-known", adapterVersionId: "version-known" }],
        vnextApproval: approval,
      },
      vnextCandidateCanaryAuthority: null,
    });
    await known.repository.ensure("attempt-1" as PlacementIntentRef);
    const knownWorkRef = known.queue.effects[0]!;
    await known.repository.claim(knownWorkRef, "worker_one");

    await expect(known.repository.planningContext(knownWorkRef, "worker_one", registrationNavigationState()))
      .resolves.toMatchObject({ candidateRegistrationPlanHash: null, replayContract: { exactDomain: "site.test" } });
  });

  it("excludes current aliases that share the exact failed same-origin navigation target", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const first = registrationNavigationState();
    const body: Omit<StructuredPageState, "hashes"> = {
      ...first,
      actions: [...first.actions, { ...first.actions[0]!, actionId: "navigate-register-alias", navigation: { ...first.actions[0]!.navigation!, semanticLabel: toSafeAccessibleName("Sign up")! } }],
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };

    await fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState: state, actionId: "navigate-register", toState: state, outcome: "NO_PROGRESS",
    });

    const context = await fixture.repository.planningContext(workRef, "worker_one", state);
    expect(context.state.progress.failedTransitionIds).toEqual(["navigate-register", "navigate-register-alias"]);
  });

  it("reuses one prepared ordinal for an equivalent re-observation and allocates the next only for semantic progress", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const first = registrationNavigationState();
    const { hashes: _hashes, ...firstBody } = first;
    const replayBody: Omit<StructuredPageState, "hashes"> = { ...firstBody, observationId: "observation-replayed" };
    const replay = { ...replayBody, hashes: computeStructuredPageStateHashes(replayBody, null) };
    const progressedBody: Omit<StructuredPageState, "hashes"> = { ...firstBody, observationId: "observation-progressed", page: { ...first.page, kind: "REGISTRATION" } };
    const progressed = { ...progressedBody, hashes: computeStructuredPageStateHashes(progressedBody, null) };

    const prepared = await fixture.repository.planningAttempt(workRef, "worker_one", first, "GOAL");
    const same = await fixture.repository.planningAttempt(workRef, "worker_one", replay, "GOAL");
    const next = await fixture.repository.planningAttempt(workRef, "worker_one", progressed, "GOAL");

    expect(prepared.context.ordinal).toBe(1);
    expect(same.context).toMatchObject({ ordinal: 1, planningAttemptRef: prepared.context.planningAttemptRef });
    expect(next.context.ordinal).toBe(2);
    expect(next.context.planningAttemptRef).not.toBe(prepared.context.planningAttemptRef);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_PLANNING_PREPARED")).toHaveLength(2);
  });

  it("allocates one new logical plan after durable no-progress changes the admissible action catalog", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const single = registrationNavigationState();
    const body: Omit<StructuredPageState, "hashes"> = {
      ...single,
      actions: [...single.actions, {
        ...single.actions[0]!, actionId: "navigate-login", semanticFamily: "NAVIGATION:LOGIN",
        navigation: { ...single.actions[0]!.navigation!, semanticLabel: toSafeAccessibleName("Log in")!, path: "/login", pathClass: "LOGIN" },
      }],
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    const first = await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");

    await fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState: state,
      actionId: state.actions[0]!.actionId,
      toState: state,
      outcome: "NO_PROGRESS",
    });

    const replanned = await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");
    const plan = await new ExecutionPlanner().plan({ state: replanned.context.state, planType: "GOAL", modelContext: null });
    await fixture.repository.recordPlan(workRef, "worker_one", replanned.context.state, plan);
    const redelivered = await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");

    expect(replanned.context.state.progress.failedTransitionIds).toEqual([state.actions[0]!.actionId]);
    expect(replanned.context).toMatchObject({ ordinal: 2 });
    expect(replanned.context.planningAttemptRef).not.toBe(first.context.planningAttemptRef);
    expect(redelivered.context.planningAttemptRef).toBe(replanned.context.planningAttemptRef);
    expect(redelivered.existing).toMatchObject({ plan: { nodes: [expect.objectContaining({ actionId: "navigate-login" })] } });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_PLANNING_PREPARED")).toHaveLength(2);
  });

  it("keeps the replanning identity when an equivalent observation regenerates action ids", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const first = registrationNavigationState();
    const body: Omit<StructuredPageState, "hashes"> = {
      ...first,
      actions: [...first.actions, {
        ...first.actions[0]!, actionId: "navigate-login", semanticFamily: "NAVIGATION:LOGIN",
        navigation: { ...first.actions[0]!.navigation!, semanticLabel: toSafeAccessibleName("Log in")!, path: "/login", pathClass: "LOGIN" },
      }],
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");
    await fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState: state, actionId: "navigate-register", toState: state, outcome: "NO_PROGRESS",
    });
    const afterFailure = await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");
    const reboundBody: Omit<StructuredPageState, "hashes"> = {
      ...body,
      observationId: "observation-registration-navigation-rebound",
      actions: body.actions.map((action, index) => ({ ...action, actionId: `rebound-action-${index + 1}` })),
    };
    const rebound = { ...reboundBody, hashes: computeStructuredPageStateHashes(reboundBody, null) };
    const redelivered = await fixture.repository.planningAttempt(workRef, "worker_one", rebound, "GOAL");

    expect(rebound.hashes.semanticStateHash).toBe(state.hashes.semanticStateHash);
    expect(redelivered.context.planningAttemptRef).toBe(afterFailure.context.planningAttemptRef);
    expect(redelivered.context.ordinal).toBe(afterFailure.context.ordinal);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_PLANNING_PREPARED")).toHaveLength(2);
  });

  it("does not treat a successful checkpoint transition as failed memory", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const state = registrationNavigationState();

    await fixture.repository.recordSemanticTransition(workRef, "worker_one", {
      fromState: state, actionId: "navigate-register", toState: state, outcome: "PROGRESS",
    });

    const context = await fixture.repository.planningContext(workRef, "worker_one", state);
    expect(context.state.progress.failedTransitionIds).toEqual([]);
  });

  it("allocates a new decision only when a broker capability becomes current", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const base = passwordVocabularyState();
    const evidenceRef = base.evidence[0]!.ref;
    const body: Omit<StructuredPageState, "hashes"> = {
      ...base,
      page: { ...base.page, kind: "LOGIN" },
      surfaces: [{
        surfaceId: "login-form", role: "LOGIN", formFingerprint: `sha256:${"a".repeat(64)}`,
        method: "POST", actionPath: "/login", active: true, blockers: [],
        readiness: { required: 1, satisfied: 0, blocking: 0, commitAvailable: true },
        commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] },
      }],
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    const before = await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");
    fixture.db.attempt.conveyor.policy.existingAccountsByDomain = { "site.test": { credentialId: "credential-1" } };
    const after = await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");
    const replay = await fixture.repository.planningAttempt(workRef, "worker_one", state, "GOAL");

    expect(after.context.planningAttemptRef).not.toBe(before.context.planningAttemptRef);
    expect(replay.context.planningAttemptRef).toBe(after.context.planningAttemptRef);
    expect(after.context.ordinal).toBe(2);
  });

  it("does not advertise account brokers as current before the matching DOM surface exists", async () => {
    const fixture = harness();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    const context = await fixture.repository.planningContext(workRef, "worker_one", registrationNavigationState());

    expect(context.capabilityCatalog.capabilities.find((capability) => capability.id === "REQUEST_FRESH_REGISTRATION")?.availability).toBe("NOT_CURRENT");
    expect(context.capabilityCatalog.capabilities.find((capability) => capability.id === "USE_EXISTING_ACCOUNT")?.availability).toBe("NOT_CURRENT");
  });

  it("durably rebinds a fresh current registration state before JIT resource allocation", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(registerWorkRef, "worker_two");
    const refreshed = registrationPrefillState("registration-refreshed", 2, ["spa-mounted"]);

    expect(refreshed.hashes.semanticStateHash).not.toBe(initial.hashes.semanticStateHash);
    await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_two", refreshed)).resolves.toMatchObject({ domain: "site.test" });
    await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_two", refreshed)).resolves.toMatchObject({ domain: "site.test" });
    const persisted = fixture.db.events.filter((event) => event.eventType === "STRUCTURED_PAGE_STATE");
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.payload).toMatchObject({ observationId: "registration-refreshed", hashes: { executionStateHash: refreshed.hashes.executionStateHash } });
  });

  it("accepts a fresh registration resource context when CAPTCHA is the only current blocker", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(registerWorkRef, "worker_two");
    const clear = registrationPrefillState("registration-captcha", 2, []);
    const evidenceRef = clear.evidence[0]!.ref;
    const { hashes: _hashes, ...clearBody } = clear;
    const blockedBody: Omit<StructuredPageState, "hashes"> = {
      ...clearBody,
      surfaces: clear.surfaces.map((surface) => ({ ...surface, blockers: ["CAPTCHA"] })),
      blockers: [{ code: "CAPTCHA", scope: "PAGE", evidenceRefs: [evidenceRef] }],
    };
    const blocked = { ...blockedBody, hashes: computeStructuredPageStateHashes(blockedBody, clear.hashes.familyFingerprint) };

    await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_two", blocked))
      .resolves.toMatchObject({ domain: "site.test" });
  });

  it("releases never-submitted registration resources when CAPTCHA stops the work", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    const registerClaim = await fixture.repository.claim(registerWorkRef, "worker_two");
    if (!("claim" in registerClaim)) throw new Error("expected active registration claim");
    const fulfillmentRef = registerClaim.claim.fulfillmentRef;
    fixture.db.credentials.push(
      {
        id: "credential-prefill", siteId: "site-1", emailAccountId: "mailbox-1", secretRef: "secret-prefill",
        status: "allocated", firstSubmittedAt: null, mutationIntentId: null, intentId: fulfillmentRef, runId: "run-1", sourceLane: "VNEXT",
        registrationPlanHash: "plan-prefill", registrationLeaseId: "lease-prefill",
      },
      {
        id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-2", secretRef: "secret-submitted",
        status: "submitted", firstSubmittedAt: now, mutationIntentId: "mutation-submitted", intentId: fulfillmentRef, runId: "run-1", sourceLane: "VNEXT",
        registrationPlanHash: "plan-submitted", registrationLeaseId: "lease-submitted",
      },
    );
    fixture.db.registrationMailboxLeases.push(
      { id: "lease-prefill", status: "active", mutationIntentId: null },
      { id: "lease-submitted", status: "active", mutationIntentId: "mutation-submitted" },
    );
    fixture.db.registrationMailReservations.push(
      { id: "reservation-prefill", status: "ACTIVE", cancelledAt: null, receipt: { siteId: "site-1", emailAccountId: "mailbox-1", registrationPlanHash: "plan-prefill", purposeRevision: "vnext-registration:run-1" } },
      { id: "reservation-submitted", status: "ACTIVE", cancelledAt: null, receipt: { siteId: "site-1", emailAccountId: "mailbox-2", registrationPlanHash: "plan-submitted", purposeRevision: "vnext-registration:run-1" } },
    );

    await fixture.repository.settle(registerWorkRef, "worker_two", {
      ...stoppedReceipt(registerWorkRef, registerClaim.claim.generation, now),
      fact: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "captcha:contract_incomplete:visible_generic_marker" },
    });

    expect(fixture.db.credentials[0]).toMatchObject({ status: "invalid", lastAttemptAt: now });
    expect(fixture.db.registrationMailboxLeases[0]).toMatchObject({ status: "released", releaseReason: "captcha_unavailable", releasedAt: now });
    expect(fixture.db.registrationMailReservations[0]).toMatchObject({ status: "CANCELLED", cancelledAt: now });
    expect(fixture.db.credentials[1]).toMatchObject({ status: "submitted", mutationIntentId: "mutation-submitted" });
    expect(fixture.db.registrationMailboxLeases[1]).toMatchObject({ status: "active", mutationIntentId: "mutation-submitted" });
    expect(fixture.db.registrationMailReservations[1]).toMatchObject({ status: "ACTIVE", cancelledAt: null });
  });

  it("releases never-submitted registration resources when a pending submit stays disabled after the fills", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    const registerClaim = await fixture.repository.claim(registerWorkRef, "worker_two");
    if (!("claim" in registerClaim)) throw new Error("expected active registration claim");
    const fulfillmentRef = registerClaim.claim.fulfillmentRef;
    fixture.db.credentials.push(
      {
        id: "credential-prefill", siteId: "site-1", emailAccountId: "mailbox-1", secretRef: "secret-prefill",
        status: "allocated", firstSubmittedAt: null, mutationIntentId: null, intentId: fulfillmentRef, runId: "run-1", sourceLane: "VNEXT",
        registrationPlanHash: "plan-prefill", registrationLeaseId: "lease-prefill",
      },
      {
        id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-2", secretRef: "secret-submitted",
        status: "submitted", firstSubmittedAt: now, mutationIntentId: "mutation-submitted", intentId: fulfillmentRef, runId: "run-1", sourceLane: "VNEXT",
        registrationPlanHash: "plan-submitted", registrationLeaseId: "lease-submitted",
      },
    );
    fixture.db.registrationMailboxLeases.push(
      { id: "lease-prefill", status: "active", mutationIntentId: null },
      { id: "lease-submitted", status: "active", mutationIntentId: "mutation-submitted" },
    );
    fixture.db.registrationMailReservations.push(
      { id: "reservation-prefill", status: "ACTIVE", cancelledAt: null, receipt: { siteId: "site-1", emailAccountId: "mailbox-1", registrationPlanHash: "plan-prefill", purposeRevision: "vnext-registration:run-1" } },
      { id: "reservation-submitted", status: "ACTIVE", cancelledAt: null, receipt: { siteId: "site-1", emailAccountId: "mailbox-2", registrationPlanHash: "plan-submitted", purposeRevision: "vnext-registration:run-1" } },
    );

    await fixture.repository.settle(registerWorkRef, "worker_two", {
      ...stoppedReceipt(registerWorkRef, registerClaim.claim.generation, now),
      // The runtime's stop carries the page state it re-observed after the fills.
      fact: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration_submit_not_unique", pageState: registrationPrefillState("registration-after-fills", 2, []) },
    });

    expect(fixture.db.credentials[0]).toMatchObject({ status: "invalid", lastAttemptAt: now });
    expect(fixture.db.registrationMailboxLeases[0]).toMatchObject({ status: "released", releaseReason: "pre_submit_failure", releasedAt: now });
    expect(fixture.db.registrationMailReservations[0]).toMatchObject({ status: "CANCELLED", cancelledAt: now });
    expect(fixture.db.credentials[1]).toMatchObject({ status: "submitted", mutationIntentId: "mutation-submitted" });
    expect(fixture.db.registrationMailboxLeases[1]).toMatchObject({ status: "active", mutationIntentId: "mutation-submitted" });
    expect(fixture.db.registrationMailReservations[1]).toMatchObject({ status: "ACTIVE", cancelledAt: null });
  });

  it("releases submitted registration resources after missing-mail fresh login proves no activation", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{
        id: "mutation-submitted", status: "SETTLED", reconciliationCode: "EFFECT_EXISTS",
        dispatchedAt: new Date("2026-08-17T11:59:00.000Z"), dispatchReceiptRef: "dispatch-1",
        reconciledAt: now, settlementReceiptRef: "reconcile-1",
      }]) },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-1",
          registrationPlanHash: "plan-submitted", registrationLeaseId: "lease-submitted",
        }]),
        updateMany: vi.fn(),
      },
      registrationMailboxLease: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
      registrationMailReservationLifecycle: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
    };
    const state = {
      ref: "fulfillment-1",
      accountRoute: "FRESH_REGISTRATION",
      accountState: "REGISTERED",
      verificationMailMissing: true,
      credentialRef: "credential-submitted",
      pendingReconciliation: null,
      result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "fresh-login-effect-absent-after-missing-verification-mail" },
    };

    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, now))
      .resolves.toEqual({ credentials: 0, leases: 1, reservations: 1 });
    expect(tx.siteAccountCredential.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "credential-submitted", status: "submitted" }),
      take: 1,
    }));
    expect(tx.registrationMailboxLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ["lease-submitted"] }, status: "active" },
      data: expect.objectContaining({ status: "released", releaseReason: "registration_aborted", releasedAt: now }),
    }));
    expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "CANCELLED", cancelledAt: now },
    }));
    expect(tx.siteAccountCredential.updateMany).not.toHaveBeenCalled();
  });

  it("releases submitted registration mailbox resources when email verification times out", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{
        id: "mutation-submitted", status: "SETTLED", reconciliationCode: "EFFECT_EXISTS",
        dispatchedAt: new Date("2026-08-17T11:59:00.000Z"), dispatchReceiptRef: "dispatch-1",
        reconciledAt: now, settlementReceiptRef: "reconcile-1",
      }]) },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-1",
          registrationPlanHash: "plan-submitted", registrationLeaseId: "lease-submitted",
        }]),
        updateMany: vi.fn(),
      },
      registrationMailboxLease: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
      registrationMailReservationLifecycle: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
    };
    const state = {
      ref: "fulfillment-1",
      accountRoute: "FRESH_REGISTRATION",
      accountState: "VERIFICATION_REQUIRED",
      credentialRef: "credential-submitted",
      pendingReconciliation: null,
      result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout" },
    };

    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, now))
      .resolves.toEqual({ credentials: 0, leases: 1, reservations: 1 });
    expect(tx.siteAccountCredential.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "credential-submitted", status: "submitted" }),
      take: 1,
    }));
    expect(tx.registrationMailboxLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ["lease-submitted"] }, status: "active" },
      data: expect.objectContaining({ status: "released", releaseReason: "registration_aborted", releasedAt: now }),
    }));
    expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "CANCELLED", cancelledAt: now },
    }));
    expect(tx.siteAccountCredential.updateMany).not.toHaveBeenCalled();
  });

  // D14 (lane 96250e3): an ENDED reservation gets the submitted-account cleanup through its OWN predicate, never the
  // broken-mailbox one: lease released, reservation cancelled, credential kept, EmailAccount.status unchanged.
  it("releases only the run's own submitted mailbox resources when its reservation ended before any mail (D14)", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{
        id: "mutation-submitted", status: "SETTLED", reconciliationCode: "EFFECT_EXISTS",
        dispatchedAt: new Date("2026-08-17T11:20:00.000Z"), dispatchReceiptRef: "dispatch-1",
        reconciledAt: now, settlementReceiptRef: "reconcile-1",
      }]) },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-1",
          registrationPlanHash: "plan-submitted", registrationLeaseId: "lease-submitted",
        }]),
        updateMany: vi.fn(),
      },
      registrationMailboxLease: { updateMany: vi.fn(async () => ({ count: 1 })), count: vi.fn(async () => 0) },
      registrationMailReservationLifecycle: { updateMany: vi.fn(async () => ({ count: 1 })), count: vi.fn(async () => 0) },
      emailAccount: { updateMany: vi.fn() },
    };
    const state = {
      ref: "fulfillment-1",
      accountRoute: "FRESH_REGISTRATION",
      accountState: "VERIFICATION_REQUIRED",
      credentialRef: "credential-submitted",
      pendingReconciliation: null,
      result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended" },
    };

    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, now))
      .resolves.toEqual({ credentials: 0, leases: 1, reservations: 1 });
    expect(tx.siteAccountCredential.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "credential-submitted", runId: "run-1", status: "submitted", sourceLane: "VNEXT" }),
      take: 1,
    }));
    expect(tx.registrationMailboxLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ["lease-submitted"] }, status: "active" },
      data: expect.objectContaining({ status: "released", releaseReason: "registration_aborted", releasedAt: now }),
    }));
    expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: { in: ["RESERVING", "ACTIVE"] }, OR: [{ receipt: { siteId: "site-1", emailAccountId: "mailbox-1", registrationPlanHash: "plan-submitted", purposeRevision: "vnext-registration:run-1" } }] },
      data: { status: "CANCELLED", cancelledAt: now },
    }));
    // The external account may exist: it is neither invalidated nor its mailbox marked failed.
    expect(tx.siteAccountCredential.updateMany).not.toHaveBeenCalled();
    expect(tx.emailAccount.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["another account state", { accountState: "REGISTERED" }],
    ["another account route", { accountRoute: "EXISTING_ACCOUNT" }],
    ["no credential", { credentialRef: null }],
    ["a retryable shape of the same diagnostic", { result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended" } }],
  ] as const)("does not treat an ENDED-looking stop with %s as the ENDED cleanup (D14)", async (_label, override) => {
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{ id: "mutation-submitted", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED", dispatchedAt: new Date(), dispatchReceiptRef: "dispatch-1", reconciledAt: new Date(), settlementReceiptRef: "settled-1" }]) },
      siteAccountCredential: { findMany: vi.fn(), updateMany: vi.fn() },
      registrationMailboxLease: { updateMany: vi.fn(), count: vi.fn() },
      registrationMailReservationLifecycle: { updateMany: vi.fn(), count: vi.fn() },
      emailAccount: { updateMany: vi.fn() },
    };
    const state = {
      ref: "fulfillment-1", accountRoute: "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED", credentialRef: "credential-submitted", pendingReconciliation: null,
      result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended" },
      ...override,
    };
    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, new Date("2026-08-17T12:00:00.000Z")))
      .resolves.toEqual({ credentials: 0, leases: 0, reservations: 0 });
    expect(tx.registrationMailboxLease.updateMany).not.toHaveBeenCalled();
    expect(tx.registrationMailReservationLifecycle.updateMany).not.toHaveBeenCalled();
    expect(tx.emailAccount.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the ENDED predicate apart from the broken-mailbox predicate (D14)", () => {
    const ended = { accountRoute: "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED", credentialRef: "credential-1", result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended" } };
    expect(submittedEmailVerificationReservationEnded(ended as never)).toBe(true);
    expect(submittedEmailVerificationTerminalMailboxFailure("email-verification-mail-timeout:verification_reservation_ended")).toBe(false);
    expect(submittedEmailVerificationReservationEnded({ ...ended, result: { ...ended.result, diagnosticRef: "email-verification-mail-timeout:imap_auth_failed" } } as never)).toBe(false);
    expect(submittedEmailVerificationReservationEnded({ ...ended, result: { ...ended.result, diagnosticRef: "email-verification-mail:email_verification_reservation_invalid" } } as never)).toBe(false);
  });

  it("creates NO successor registration after the reservation ended, even with no cap (D14)", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    fixture.db.attempt.registrationSubmits = 1;
    const workRef = fixture.queue.effects[0]!;
    const claim = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claim)) throw new Error("expected active claim");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, claim.claim.generation, now),
      fact: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended" },
    })).resolves.toMatchObject({ state: "SETTLED" });

    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "email-verification-mail-timeout:verification_reservation_ended" });
    expect(fixture.db.nextAttempt).toBeFalsy();
  });

  it("marks submitted mailbox failed when detailed email verification timeout proves terminal auth", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{
        id: "mutation-submitted", status: "SETTLED", reconciliationCode: "EFFECT_EXISTS",
        dispatchedAt: new Date("2026-08-17T11:59:00.000Z"), dispatchReceiptRef: "dispatch-1",
        reconciledAt: now, settlementReceiptRef: "reconcile-1",
      }]) },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          id: "credential-submitted", siteId: "site-1", emailAccountId: "mailbox-1",
          registrationPlanHash: "plan-submitted", registrationLeaseId: "lease-submitted",
        }]),
        updateMany: vi.fn(),
      },
      emailAccount: { updateMany: vi.fn(async () => ({ count: 1 })) },
      registrationMailboxLease: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
      registrationMailReservationLifecycle: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
    };
    const state = {
      ref: "fulfillment-1",
      accountRoute: "FRESH_REGISTRATION",
      accountState: "VERIFICATION_REQUIRED",
      credentialRef: "credential-submitted",
      pendingReconciliation: null,
      result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_auth_failed" },
    };

    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, now))
      .resolves.toEqual({ credentials: 0, leases: 1, reservations: 1 });
    expect(tx.emailAccount.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: ["mailbox-1"] }, status: { not: "failed" } },
      data: expect.objectContaining({ status: "failed" }),
    }));
  });

  it("preserves crash-window registration resources after reconciliation proves the effect exists", async () => {
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{
        status: "SETTLED", reconciliationCode: "EFFECT_EXISTS", dispatchedAt: new Date("2026-08-17T11:59:00.000Z"),
        dispatchReceiptRef: "dispatch-1", reconciledAt: new Date("2026-08-17T12:00:00.000Z"), settlementReceiptRef: "reconcile-1",
      }]) },
      siteAccountCredential: { findMany: vi.fn(), updateMany: vi.fn() },
      registrationMailboxLease: { updateMany: vi.fn(), count: vi.fn() },
      registrationMailReservationLifecycle: { updateMany: vi.fn(), count: vi.fn() },
    };
    const state = {
      ref: "fulfillment-1",
      pendingReconciliation: null,
      result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "captcha-runtime-stopped" },
    };

    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, new Date("2026-08-17T12:00:00.000Z")))
      .resolves.toEqual({ credentials: 0, leases: 0, reservations: 0 });
    expect(tx.placementMutationIntent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ fulfillmentRef: "fulfillment-1", operation: "REGISTRATION_SUBMIT" }),
      take: 2,
    }));
    expect(tx.siteAccountCredential.findMany).not.toHaveBeenCalled();
    expect(tx.registrationMailboxLease.updateMany).not.toHaveBeenCalled();
    expect(tx.registrationMailReservationLifecycle.updateMany).not.toHaveBeenCalled();
  });

  it("releases never-submitted resources after canonical EFFECT_ABSENT despite stale state refs", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const mutationId = "mutation-absent";
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{
        id: mutationId, status: "SETTLED", reconciliationCode: "EFFECT_ABSENT",
        dispatchedAt: new Date("2026-08-17T11:59:00.000Z"), dispatchReceiptRef: "dispatch-1",
        reconciledAt: now, settlementReceiptRef: mutationReconciliationReceiptRef(mutationId, "EFFECT_ABSENT"),
      }]) },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          id: "credential-1", siteId: "site-1", emailAccountId: "mailbox-1",
          registrationPlanHash: "plan-1", registrationLeaseId: "lease-1",
        }]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      registrationMailboxLease: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
      registrationMailReservationLifecycle: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
    };
    const state = {
      ref: "fulfillment-1",
      pendingReconciliation: "REGISTRATION_SUBMIT",
      credentialRef: "credential-1",
      mailboxLeaseRef: "reservation-1",
      result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration:effect_absent" },
    };

    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, now))
      .resolves.toEqual({ credentials: 1, leases: 1, reservations: 1 });
    expect(tx.siteAccountCredential.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: ["credential-1"] }, firstSubmittedAt: null, mutationIntentId: null }),
      data: expect.objectContaining({ status: "invalid", lastAttemptAt: now }),
    }));
  });

  describe("e-mail verification settlement proof (D1)", () => {
    const artifactRef = "a".repeat(24);
    const now = new Date("2026-10-24T12:00:00.000Z");
    function page(observationId: string, capturedAt: string, verified: boolean): StructuredPageState {
      const { hashes: _hashes, ...base } = passwordVocabularyState();
      const body: Omit<StructuredPageState, "hashes"> = {
        ...base, observationId, capturedAt, stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
        session: { ...base.session, contextGeneration: 3, credentialPath: "FRESH", emailVerification: verified ? "VERIFIED" : "LINK_AVAILABLE" },
        surfaces: [], controls: [], actions: [],
        progress: { ...base.progress, businessCheckpoint: verified ? "EMAIL_VERIFIED" : "EMAIL_VERIFICATION_REQUIRED" },
      };
      return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    }
    const admitted = page("obs-admitted", "2026-10-24T11:59:50.000Z", false);
    const result = page("obs-result", "2026-10-24T11:59:55.000Z", true);
    function proofTx(count: number) {
      const events: Record<string, unknown> = {
        [verificationArtifactClaimEventId(artifactRef)]: { id: verificationArtifactClaimEventId(artifactRef), runId: "run-1", eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", payload: {
          schemaVersion: "fulfillment-verification-artifact-claim/v1", artifactId: artifactRef, runId: "run-1", fulfillmentRef: "fulfillment-1", workRef: "work_1",
          mutationIntentRef: "intent-ev", reservationLifecycleId: "lifecycle-1", kind: "URL", shape: "MAGIC_LINK",
        } },
        [verificationArtifactConsumedEventId("work_1", artifactRef)]: { id: verificationArtifactConsumedEventId("work_1", artifactRef), runId: "run-1", eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED", payload: {} },
      };
      return {
        platformRunEvent: {
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) => events[where.id] ?? null),
          findFirst: vi.fn(async () => ({ id: "sps-admitted", payload: admitted })),
        },
        placementMutationIntent: { findUnique: vi.fn(async () => ({ id: "intent-ev", runId: "run-1", fulfillmentRef: "fulfillment-1", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "obs-admitted", status: "PREPARED" })) },
        registrationMailReservationLifecycle: { updateMany: vi.fn(async () => ({ count })) },
      };
    }
    const completed = (pageState: StructuredPageState) => ({ kind: "EMAIL_VERIFICATION_COMPLETED" as const, pageState, mutationIntentRef: "intent-ev", artifactRef });
    /** SEC-R0-05, computed independently here: the refused page restated as still pending verification, hashes renewed. */
    function restatedPending(page: StructuredPageState): StructuredPageState {
      const { hashes, ...body } = page;
      const next: Omit<StructuredPageState, "hashes"> = { ...body, session: { ...body.session, emailVerification: "PENDING" }, progress: { ...body.progress, businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } };
      return { ...next, hashes: computeStructuredPageStateHashes(next, hashes.familyFingerprint) };
    }

    it("accepts the proven completion only through the conditional ACTIVE -> CONSUMED update of its claimed reservation", async () => {
      const tx = proofTx(1);
      await expect(emailVerificationFactWithProofTx(tx as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(result), now }))
        .resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledWith({
        where: { id: "lifecycle-1", status: "ACTIVE", consumedAt: null, cancelledAt: null },
        data: { status: "CONSUMED", consumedAt: now },
      });
    });

    it("downgrades to email-verification-effect-unproven, never throwing, when the reservation update matches no row", async () => {
      const tx = proofTx(0);
      await expect(emailVerificationFactWithProofTx(tx as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(result), now }))
        .resolves.toEqual({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: restatedPending(result), mutationIntentRef: "intent-ev", credentialRef: null, mailboxLeaseRef: null, publicUrl: null, diagnosticRef: "email-verification-effect-unproven" });
    });

    it("never touches the reservation when the effect is not proven", async () => {
      const tx = proofTx(1);
      await expect(emailVerificationFactWithProofTx(tx as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(page("obs-result", "2026-10-24T11:59:55.000Z", false)), now }))
        .resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email-verification-effect-unproven" });
      expect(tx.registrationMailReservationLifecycle.updateMany).not.toHaveBeenCalled();
    });

    // SEC-R0-05: a refused completion must not leave a stored page that claims the success the server refused. The
    // downgraded fact (and with it the fulfillment's latest page) states the verification as still pending.
    it("restates a refused completion's page as pending verification, so no stored page claims the refused success", async () => {
      const otherSession = (() => {
        const { hashes: _hashes, ...body } = result;
        const next = { ...body, session: { ...body.session, contextGeneration: body.session.contextGeneration + 1 } };
        return { ...next, hashes: computeStructuredPageStateHashes(next, null) } as StructuredPageState;
      })();
      const refusals: Array<[string, number, StructuredPageState]> = [
        ["the reservation was no longer ACTIVE (D1)", 0, result],
        ["the page is not of the admitted session", 1, otherSession],
      ];
      for (const [label, count, pageState] of refusals) {
        const fact = await emailVerificationFactWithProofTx(proofTx(count) as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(pageState), now });
        expect(fact, label).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email-verification-effect-unproven" });
        const stored = (fact as { pageState: StructuredPageState }).pageState;
        expect(stored, label).toEqual(restatedPending(pageState));
        expect(stored.session.emailVerification, label).toBe("PENDING");
        expect(stored.progress.businessCheckpoint, label).toBe("EMAIL_VERIFICATION_REQUIRED");
        // Still the same observation, with valid hashes for its new content.
        expect(stored.observationId, label).toBe(pageState.observationId);
        expect(() => parseCanonicalStructuredPageState(stored), label).not.toThrow();
        expect(stored.hashes.executionStateHash, label).not.toBe(pageState.hashes.executionStateHash);
      }
      // A reconciliation that claims the effect exists is downgraded to INDETERMINATE and restated the same way.
      const reconciled = await emailVerificationFactWithProofTx(proofTx(1) as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", now, fact: { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "EFFECT_EXISTS", pageState: result, publicUrl: null } });
      expect(reconciled).toMatchObject({ kind: "RECONCILIATION_COMPLETED", outcome: "INDETERMINATE", pageState: restatedPending(result) });
      // A refused page that claims no success is kept exactly as observed.
      const pending = page("obs-result", "2026-10-24T11:59:55.000Z", false);
      const kept = await emailVerificationFactWithProofTx(proofTx(1) as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(pending), now });
      expect(kept).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", pageState: pending });
      // A proven completion keeps its verified page.
      await expect(emailVerificationFactWithProofTx(proofTx(1) as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(result), now }))
        .resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", pageState: result });
    });

    // FBPA-R0-02: the session-continuity rule (a P2B addition to design 4.6). The result page must be a new observation
    // of the SAME browser session as the admitted one: its site, canonical host, context generation and credential path.
    // Everything else here proves the effect, so only the session differs.
    it("downgrades a verified page from another browser context generation, credential path, site or host, never touching the reservation", async () => {
      const variant = (patch: (body: Omit<StructuredPageState, "hashes">) => Omit<StructuredPageState, "hashes">) => {
        const { hashes: _hashes, ...body } = result;
        const next = patch(body);
        return { ...next, hashes: computeStructuredPageStateHashes(next, null) } as StructuredPageState;
      };
      const pages = {
        contextGeneration: variant((body) => ({ ...body, session: { ...body.session, contextGeneration: body.session.contextGeneration + 1 } })),
        credentialPath: variant((body) => ({ ...body, session: { ...body.session, credentialPath: "EXISTING_ACCOUNT" } })),
        siteId: variant((body) => ({ ...body, site: { ...body.site, siteId: "site-elsewhere" } })),
        canonicalHost: variant((body) => ({ ...body, site: { ...body.site, canonicalHost: "elsewhere.test" } })),
      };
      for (const [label, pageState] of Object.entries(pages)) {
        const tx = proofTx(1);
        await expect(emailVerificationFactWithProofTx(tx as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(pageState), now }), label)
          .resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email-verification-effect-unproven" });
        expect(tx.registrationMailReservationLifecycle.updateMany, label).not.toHaveBeenCalled();
      }
      // The same page in the admitted session is proof.
      const tx = proofTx(1);
      await expect(emailVerificationFactWithProofTx(tx as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(result), now }))
        .resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
    });

    it("downgrades only an e-mail verification reconciliation that claims the effect exists", async () => {
      const tx = proofTx(1);
      const reconcile = (operation: "EMAIL_VERIFICATION_SUBMIT" | "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS" | "EFFECT_ABSENT") =>
        emailVerificationFactWithProofTx(tx as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", now, fact: { kind: "RECONCILIATION_COMPLETED", operation, outcome, pageState: result, publicUrl: null } });
      await expect(reconcile("EMAIL_VERIFICATION_SUBMIT", "EFFECT_EXISTS")).resolves.toMatchObject({ outcome: "INDETERMINATE" });
      await expect(reconcile("EMAIL_VERIFICATION_SUBMIT", "EFFECT_ABSENT")).resolves.toMatchObject({ outcome: "EFFECT_ABSENT" });
      await expect(reconcile("LOGIN_SUBMIT", "EFFECT_EXISTS")).resolves.toMatchObject({ outcome: "EFFECT_EXISTS" });
      expect(tx.registrationMailReservationLifecycle.updateMany).not.toHaveBeenCalled();
    });

    // ESG-09 (Family 11 ACTIVATION_ONLY): an activation's lifecycle may already be EXPIRED by the sweep, which the
    // lifecycle trigger makes immutable. The ACTIVE -> CONSUMED update then matches no row; the proof is the owner record.
    describe("ESG-09: an owner-authorized activation on a swept EXPIRED lifecycle", () => {
      const marker = { credentialId: "credential-1", mode: "ACTIVATION_ONLY" as const, reservationLifecycleId: "lifecycle-1" };
      const policy = { accountRecovery: marker, accountActivationAuthorization: { id: "activation-1", releaseSha: "b".repeat(40) } };
      const record = { status: "CONSUMED", revokedAt: null, consumedByConveyorId: "conveyor-1", credentialId: "credential-1", reservationLifecycleId: "lifecycle-1", submitMutationIntentId: "intent-ev", mailWaitWorkRef: "work_1" };
      function activationTx(options: { lifecycle?: Record<string, unknown> | null; record?: Record<string, unknown> | null; policy?: unknown } = {}) {
        return {
          ...proofTx(0),
          placementConveyorAttempt: { findUnique: vi.fn(async () => ({ conveyorId: "conveyor-1", conveyor: { policy: options.policy ?? policy } })) },
          registrationMailReservationLifecycle: {
            updateMany: vi.fn(async () => ({ count: 0 })),
            findUnique: vi.fn(async () => options.lifecycle === undefined ? { status: "EXPIRED", consumedAt: null, cancelledAt: null } : options.lifecycle),
          },
          accountActivationAuthorization: { findUnique: vi.fn(async () => options.record === undefined ? record : options.record) },
        };
      }
      const NO_MARKER = Symbol("no state marker");
      const prove = (tx: ReturnType<typeof activationTx>, accountRecovery: unknown = marker) =>
        emailVerificationFactWithProofTx(tx as never, { runId: "run-1", workRef: "work_1", fulfillmentRef: "fulfillment-1", fact: completed(result), now,
          ...(accountRecovery === NO_MARKER ? {} : { accountRecovery: accountRecovery as never }) });

      it("keeps the proven fact without touching the EXPIRED row when the record is CONSUMED with this submit", async () => {
        const tx = activationTx();
        await expect(prove(tx)).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
        // main's conditional ACTIVE -> CONSUMED update is still the first and only write attempt; nothing else writes.
        expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledTimes(1);
        expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledWith({
          where: { id: "lifecycle-1", status: "ACTIVE", consumedAt: null, cancelledAt: null },
          data: { status: "CONSUMED", consumedAt: now },
        });
      });

      it.each([
        ["no state marker (every ordinary settlement)", {}, NO_MARKER],
        ["an ACCOUNT_ONLY state marker", {}, { credentialId: "credential-1", mode: "ACCOUNT_ONLY" }],
        ["a state marker naming another lifecycle", {}, { ...marker, reservationLifecycleId: "lifecycle-2" }],
        ["a lifecycle that is CANCELLED", { lifecycle: { status: "CANCELLED", consumedAt: null, cancelledAt: now } }, marker],
        ["a lifecycle that is CONSUMED", { lifecycle: { status: "CONSUMED", consumedAt: now, cancelledAt: null } }, marker],
        ["an EXPIRED lifecycle marked consumed", { lifecycle: { status: "EXPIRED", consumedAt: now, cancelledAt: null } }, marker],
        ["no record", { record: null }, marker],
        ["a REVOKED record", { record: { ...record, status: "REVOKED", revokedAt: now } }, marker],
        ["a record whose submit is another intent", { record: { ...record, submitMutationIntentId: "intent-other" } }, marker],
        ["a record whose submit was never admitted", { record: { ...record, submitMutationIntentId: null } }, marker],
        ["a record consumed by another conveyor", { record: { ...record, consumedByConveyorId: "conveyor-2" } }, marker],
        ["a record whose wait was another work", { record: { ...record, mailWaitWorkRef: "work_2" } }, marker],
        ["a policy without the activation fence", { policy: { accountRecovery: marker } }, marker],
        ["a policy whose marker is ACCOUNT_ONLY", { policy: { ...policy, accountRecovery: { credentialId: "credential-1", mode: "ACCOUNT_ONLY" } } }, marker],
      ])("downgrades to unproven with %s", async (_label, options, accountRecovery) => {
        const tx = activationTx(options as never);
        await expect(prove(tx, accountRecovery)).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email-verification-effect-unproven" });
        expect(tx.registrationMailReservationLifecycle.updateMany).toHaveBeenCalledTimes(1);
      });

      it("reads nothing beyond main's proof for an ordinary settlement (no state marker)", async () => {
        const tx = activationTx();
        await prove(tx, NO_MARKER);
        expect(tx.placementConveyorAttempt.findUnique).not.toHaveBeenCalled();
        expect(tx.registrationMailReservationLifecycle.findUnique).not.toHaveBeenCalled();
        expect(tx.accountActivationAuthorization.findUnique).not.toHaveBeenCalled();
      });

      it("an ACTIVE activation lifecycle is consumed exactly as main does (count 1), with no record read", async () => {
        const tx = { ...activationTx(), registrationMailReservationLifecycle: { updateMany: vi.fn(async () => ({ count: 1 })), findUnique: vi.fn() } };
        await expect(prove(tx as never)).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
        expect(tx.accountActivationAuthorization.findUnique).not.toHaveBeenCalled();
      });
    });
  });

  // PG-R0-01: unrelated fulfillments' Serializable transactions conflict under ordinary concurrency, and nothing above
  // the repository retries them. An e-mail verification's settle, consume, issue and resource context retry a
  // transaction PostgreSQL rolled back, so a confirmation is not lost to an abort.
  describe("e-mail verification transactions rolled back by PostgreSQL (PG-R0-01)", () => {
    const writeConflict = () => Object.assign(new Error("Transaction failed due to a write conflict or a deadlock. Please retry your transaction"), { code: "P2034", meta: {} });
    const rawSerializationFailure = (sqlState: string) => Object.assign(new Error(`Raw query failed. Code: \`${sqlState}\`.`), { code: "P2010", meta: { code: sqlState, message: "could not serialize access" } });

    it("recognises only a transaction PostgreSQL rolled back: P2034, or a raw statement's SQLSTATE 40001 or 40P01", () => {
      expect(isRolledBackTransactionConflict(writeConflict())).toBe(true);
      expect(isRolledBackTransactionConflict(rawSerializationFailure("40001"))).toBe(true);
      expect(isRolledBackTransactionConflict(rawSerializationFailure("40P01"))).toBe(true);
      // Not known to have rolled back, or an answer: a connection loss, a closed or timed-out transaction, another raw
      // failure, a unique conflict, a refusal.
      for (const error of [
        Object.assign(new Error("connection lost"), { code: "P1017" }),
        Object.assign(new Error("Transaction already closed"), { code: "P2028" }),
        rawSerializationFailure("23505"),
        Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
        new Error("EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED"),
        null, undefined, "P2034",
      ]) expect(isRolledBackTransactionConflict(error)).toBe(false);
    });

    it("runs the transaction again after a rollback, with a jittered, growing and bounded backoff", async () => {
      const sleeps: number[] = [];
      const transaction = vi.fn()
        .mockRejectedValueOnce(writeConflict())
        .mockRejectedValueOnce(rawSerializationFailure("40001"))
        .mockRejectedValueOnce(writeConflict())
        .mockResolvedValue("committed");
      await expect(retryEmailVerificationTransaction(transaction, { random: () => 0.5, sleep: async (ms) => { sleeps.push(ms); } })).resolves.toBe("committed");
      expect(transaction).toHaveBeenCalledTimes(4);
      expect(sleeps).toHaveLength(3);
      expect(sleeps[0]!).toBeLessThan(sleeps[1]!);
      expect(sleeps[1]!).toBeLessThan(sleeps[2]!);
      // The jitter spreads competing retries apart: the same attempt waits differently for different draws.
      const waits = async (draw: number) => { const seen: number[] = []; await retryEmailVerificationTransaction(vi.fn().mockRejectedValueOnce(writeConflict()).mockResolvedValue(1), { random: () => draw, sleep: async (ms) => { seen.push(ms); } }); return seen[0]!; };
      expect(await waits(0)).toBeLessThan(await waits(0.99));
    });

    // PGB-02: a count of 8 attempts (about 1.3 s) ran out once 16 or more settles overlapped, and the confirmed account
    // then ended STOPPED/INDETERMINATE. The retry is bounded by elapsed time instead, inside the worker's callback timeout.
    it("keeps retrying a rolled-back transaction past eight attempts while its elapsed-time budget lasts (PGB-02)", async () => {
      const time = retryTimeline(40);
      let failures = 0;
      const transaction = vi.fn(time.attempt(() => { failures += 1; if (failures <= 20) throw writeConflict(); return "committed"; }));
      await expect(retryEmailVerificationTransaction(transaction, { random: () => 0.5, sleep: time.sleep, clock: time.clock })).resolves.toBe("committed");
      expect(transaction).toHaveBeenCalledTimes(21);
      expect(time.elapsed()).toBeLessThan(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS);
    });

    it("gives up with PostgreSQL's own error once the next attempt could not end inside its budget, never later (PGB-02)", async () => {
      for (const attemptMs of [0, 40, 700]) {
        const time = retryTimeline(attemptMs);
        const conflict = writeConflict();
        const transaction = vi.fn(time.attempt(() => { throw conflict; }));
        await expect(retryEmailVerificationTransaction(transaction, { random: () => 0.999, sleep: time.sleep, clock: time.clock })).rejects.toBe(conflict);
        // Never past the budget: the last attempt it started was expected (from the slowest one so far) to end inside it.
        expect(time.elapsed()).toBeLessThanOrEqual(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS);
        // And not long before it: one more wait (at most 330 ms) plus one more attempt would have crossed it.
        expect(time.elapsed()).toBeGreaterThan(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - 330 - attemptMs);
        expect(transaction.mock.calls.length).toBeGreaterThan(8);
      }
    });

    it("bounds one worker callback's retrying well inside the worker's 15 s callback timeout (PGB-02)", () => {
      // About 8-10 s of retrying, which leaves the callback at least 5 s for its own work before the worker gives up.
      expect(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS).toBeGreaterThanOrEqual(8_000);
      expect(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS).toBeLessThanOrEqual(10_000);
      // The wait and consume services read the resource context on their own first: that read and the issue or consume
      // that follows it share one callback budget.
      expect(EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS).toBeGreaterThan(0);
      expect(EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS).toBeLessThan(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS / 2);
    });

    it("stops at a deadline the transactions of one callback share (PGB-02)", async () => {
      const time = retryTimeline(10);
      const conflict = writeConflict();
      const transaction = vi.fn(time.attempt(() => { throw conflict; }));
      await expect(retryEmailVerificationTransaction(transaction, { random: () => 0.5, sleep: time.sleep, clock: time.clock, deadline: time.clock() + 2_000 })).rejects.toBe(conflict);
      expect(time.elapsed()).toBeLessThanOrEqual(2_000);
      expect(time.elapsed()).toBeGreaterThan(2_000 - 330 - 10);
      // A deadline already spent still runs the transaction once: the retry bounds repetition, not the first attempt.
      const late = vi.fn(time.attempt(() => { throw conflict; }));
      await expect(retryEmailVerificationTransaction(late, { sleep: time.sleep, clock: time.clock, deadline: time.clock() - 1 })).rejects.toBe(conflict);
      expect(late).toHaveBeenCalledTimes(1);
    });

    it("never repeats a transaction that failed for any other reason", async () => {
      for (const error of [new Error("EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED"), Object.assign(new Error("connection lost"), { code: "P1017" }), Object.assign(new Error("Transaction already closed"), { code: "P2028" })]) {
        const transaction = vi.fn().mockRejectedValue(error);
        await expect(retryEmailVerificationTransaction(transaction, { sleep: async () => undefined })).rejects.toBe(error);
        expect(transaction).toHaveBeenCalledTimes(1);
      }
    });

    it("retries a VERIFY_EMAIL work's settlement that PostgreSQL rolled back, settling it exactly once; other work kinds keep their single attempt", async () => {
      for (const [kind, retried] of [["VERIFY_EMAIL", true], ["OBSERVE_CURRENT_STATE", false]] as const) {
        const now = new Date("2026-08-17T12:00:00.000Z");
        const fixture = harness(() => now);
        await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
        const workRef = fixture.queue.effects[0]!;
        fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = kind;
        const claimed = await fixture.repository.claim(workRef, "worker_one");
        if (!("claim" in claimed)) throw new Error("expected claim");
        const original = fixture.db.$transaction.bind(fixture.db);
        let calls = 0;
        vi.spyOn(fixture.db, "$transaction").mockImplementation(async (work: any) => {
          calls += 1;
          // The first settlement attempt runs to its end and is then rolled back, as PostgreSQL aborts a Serializable
          // commit: none of its writes survive, and the caller sees P2034.
          if (calls === 1) return original(async (tx: any) => { await work(tx); throw writeConflict(); });
          return original(work);
        });
        const settled = fixture.repository.settle(workRef, "worker_one", { schemaVersion: "fulfillment-worker-receipt/v1", workRef, generation: claimed.claim.generation,
          startedAt: now.toISOString(), finishedAt: now.toISOString(), fact: { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "fixture-stop" } } as never);
        if (retried) await expect(settled).resolves.toBeTruthy();
        else await expect(settled).rejects.toMatchObject({ code: "P2034" });
        expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(retried ? 1 : 0);
      }
    });
  });

  // PGB-01 and PGB-02 at the callbacks themselves. Each worker callback (admit, consume, settle) has 15 s before the
  // worker gives up, and the issue rides on the mail wait's own timeout plus the same 15 s; the retrying inside one
  // callback must stay well inside that, also when the callback runs more than one retried transaction.
  describe("e-mail verification worker callbacks under PostgreSQL contention (PGB-01, PGB-02)", () => {
    /** Drives a callback whose transactions PostgreSQL keeps rolling back on a fake clock, and reports how long it took. */
    async function onFakeClock<T>(callback: () => Promise<T>) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const started = performance.now();
        const outcome = callback().then((value) => ({ value }), (error: unknown) => ({ error }));
        await vi.runAllTimersAsync();
        return { ...(await outcome), elapsedMs: performance.now() - started };
      } finally {
        vi.useRealTimers();
      }
    }
    const verificationContext = { runId: "run-1", fulfillmentRef: "fulfillment-1", admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" };

    it("retries a VERIFY_EMAIL settlement for its whole callback budget, not eight attempts, and never past it (PGB-02)", async () => {
      const now = new Date("2026-08-17T12:00:00.000Z");
      const fixture = harness(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "VERIFY_EMAIL";
      const claimed = await fixture.repository.claim(workRef, "worker_one");
      if (!("claim" in claimed)) throw new Error("expected claim");
      let attempts = 0;
      vi.spyOn(fixture.db, "$transaction").mockImplementation(async () => { attempts += 1; throw rolledBackConflict(); });
      const settled = await onFakeClock(() => fixture.repository.settle(workRef, "worker_one", { schemaVersion: "fulfillment-worker-receipt/v1", workRef, generation: claimed.claim.generation,
        startedAt: now.toISOString(), finishedAt: now.toISOString(), fact: { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "fixture-stop" } } as never));
      expect(settled).toMatchObject({ error: { code: "P2034" } });
      expect(attempts).toBeGreaterThan(8);
      expect(settled.elapsedMs).toBeLessThanOrEqual(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS);
      expect(settled.elapsedMs).toBeGreaterThan(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - 400);
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(0);
    });

    it("keeps a consume callback (the service's context read, then the repository's re-read and marker) inside one callback budget (PGB-02)", async () => {
      // The service's own context read: rolled back throughout, it gives up inside the context's share of the budget.
      const contextOnly = vi.fn(async () => { throw rolledBackConflict(); });
      const reading = new PrismaPlacementFulfillmentRepository({ $transaction: contextOnly } as never, {} as never, {} as never);
      const context = await onFakeClock(() => reading.verificationResourceContext("work_1", "worker_one"));
      expect(context).toMatchObject({ error: { code: "P2034" } });
      expect(contextOnly.mock.calls.length).toBeGreaterThan(8);
      expect(context.elapsedMs).toBeLessThanOrEqual(EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS);
      expect(context.elapsedMs).toBeGreaterThan(EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS - 400);
      // The repository's consume: its context re-read is rolled back for 2 s, then the marker transaction throughout.
      // Both share the rest of the callback budget, so the whole callback stays inside it.
      let contextReadsUntil: number | null = null;
      let consumedContext = false;
      const consuming = vi.fn(async () => {
        if (!consumedContext) {
          contextReadsUntil ??= performance.now() + 2_000;
          if (performance.now() >= contextReadsUntil) { consumedContext = true; return verificationContext; }
        }
        throw rolledBackConflict();
      });
      const consumeRepository = new PrismaPlacementFulfillmentRepository({ $transaction: consuming } as never, {} as never, {} as never);
      const marker = await onFakeClock(() => consumeRepository.claimVerificationArtifact("work_1", "worker_one", "a".repeat(24)));
      expect(marker).toMatchObject({ error: { code: "P2034" } });
      expect(consumedContext).toBe(true);
      expect(marker.elapsedMs).toBeLessThanOrEqual(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS);
      expect(marker.elapsedMs).toBeGreaterThan(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS - 400);
      expect(context.elapsedMs + marker.elapsedMs).toBeLessThanOrEqual(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS);
    });

    it("keeps an issue (the repository's context re-read and the ISSUED event) inside the rest of the wait callback's budget (PGB-02)", async () => {
      let issuedContext = false;
      const issuing = vi.fn(async () => {
        if (!issuedContext) { issuedContext = true; return verificationContext; }
        throw rolledBackConflict();
      });
      const repository = new PrismaPlacementFulfillmentRepository({ $transaction: issuing } as never, {} as never, {} as never);
      const issued = await onFakeClock(() => repository.recordVerificationArtifactIssued("work_1", "worker_one", "a".repeat(24), "URL"));
      expect(issued).toMatchObject({ error: { code: "P2034" } });
      expect(issuing.mock.calls.length).toBeGreaterThan(9);
      expect(issued.elapsedMs).toBeLessThanOrEqual(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS);
      expect(issued.elapsedMs).toBeGreaterThan(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - EMAIL_VERIFICATION_CONTEXT_RETRY_BUDGET_MS - 400);
    });

    describe("admit through the authority", () => {
      const loaded = {
        run: { id: "run-1", siteId: "site-1", cohortId: null, version: 7 },
        attempt: { id: "attempt-1", leaseOwner: "lease-owner-1", leaseGeneration: 2, conveyor: { targetLinkId: "target-1" } },
        work: { ref: "work_1", fulfillmentRef: "fulfillment-1" },
        eventId: "sps-event-1", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" }, canonicalOrigin: "https://site.test",
      };
      /** The authority over a database whose authority-load transactions follow `loads` ("abort" = PostgreSQL rolled
       * it back), with admission stubbed: its own transaction is not the subject here. */
      function authority(loads: Array<"abort" | "load"> | "abort-always", admission: () => Promise<unknown> = async () => ({ id: "intent-ev-1", platformAccountId: null })) {
        const $transaction = vi.fn(async () => {
          const next = loads === "abort-always" ? "abort" : loads.shift();
          if (next === "load") return loaded;
          throw rolledBackConflict();
        });
        const admit = vi.fn(admission);
        const subject = new PlatformFulfillmentMutationAuthority({ $transaction } as never, { get: () => undefined } as never, { admit } as never);
        return { subject, $transaction, admit };
      }
      const artifactId = "b".repeat(24);
      const verificationRequest = () => {
        const state = magicLinkVerificationState(artifactId);
        return { workRef: "work_1", workerId: "worker_one", selectedActionId: state.actions[0]!.actionId, pageState: state, verificationArtifactRef: artifactId, verificationValue: "https://site.test/verify?token=synthetic-unit" };
      };

      it("retries an e-mail verification admit whose authority load PostgreSQL rolled back, and admits it once (PGB-01)", async () => {
        const fixture = authority(["abort", "abort", "abort", "load"]);
        await expect(fixture.subject.admit(verificationRequest())).resolves.toMatchObject({ mutationIntentRef: "intent-ev-1", operation: "EMAIL_VERIFICATION_SUBMIT" });
        expect(fixture.$transaction).toHaveBeenCalledTimes(4);
        expect(fixture.admit).toHaveBeenCalledTimes(1);
        // The binder still travels with the one admission.
        expect(fixture.admit.mock.calls[0]).toEqual([expect.objectContaining({ operation: "EMAIL_VERIFICATION_SUBMIT", verificationArtifactRef: artifactId, dispatchEvidence: expect.objectContaining({ eventId: "sps-event-1" }) }), { bindEmailVerificationTx: expect.any(Function) }]);
      });

      it("gives an e-mail verification admit's authority load the callback budget, then answers PostgreSQL's own error with nothing admitted (PGB-01, PGB-02)", async () => {
        const fixture = authority("abort-always");
        const admitted = await onFakeClock(() => fixture.subject.admit(verificationRequest()));
        expect(admitted).toMatchObject({ error: { code: "P2034" } });
        expect(fixture.$transaction.mock.calls.length).toBeGreaterThan(8);
        expect(admitted.elapsedMs).toBeLessThanOrEqual(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS);
        expect(admitted.elapsedMs).toBeGreaterThan(EMAIL_VERIFICATION_CALLBACK_RETRY_BUDGET_MS - 400);
        expect(fixture.admit).not.toHaveBeenCalled();
      });

      it("never retries the admission itself: a rolled-back admission answers its own error once (D10)", async () => {
        const conflict = rolledBackConflict();
        const fixture = authority(["load"], async () => { throw conflict; });
        await expect(fixture.subject.admit(verificationRequest())).rejects.toBe(conflict);
        expect(fixture.$transaction).toHaveBeenCalledTimes(1);
        expect(fixture.admit).toHaveBeenCalledTimes(1);
      });

      it("keeps every other operation's single authority-load attempt (pre-existing; PGB-03)", async () => {
        const fixture = authority(["abort", "load"]);
        const state = loginSubmitState();
        await expect(fixture.subject.admit({ workRef: "work_1", workerId: "worker_one", selectedActionId: "login-submit", pageState: state })).rejects.toMatchObject({ code: "P2034" });
        expect(fixture.$transaction).toHaveBeenCalledTimes(1);
        expect(fixture.admit).not.toHaveBeenCalled();
      });
    });
  });

  it("does not clean registration resources from a non-canonical EFFECT_ABSENT receipt", async () => {
    const tx = {
      placementMutationIntent: { findMany: vi.fn(async () => [{
        id: "mutation-absent", status: "SETTLED", reconciliationCode: "EFFECT_ABSENT",
        dispatchedAt: new Date("2026-08-17T11:59:00.000Z"), dispatchReceiptRef: "dispatch-1",
        reconciledAt: new Date("2026-08-17T12:00:00.000Z"), settlementReceiptRef: "corrupt-receipt",
      }]) },
      siteAccountCredential: { findMany: vi.fn(), updateMany: vi.fn() },
      registrationMailboxLease: { updateMany: vi.fn(), count: vi.fn() },
      registrationMailReservationLifecycle: { updateMany: vi.fn(), count: vi.fn() },
    };
    const state = {
      ref: "fulfillment-1",
      pendingReconciliation: null,
      credentialRef: null,
      mailboxLeaseRef: null,
      result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration-stopped" },
    };

    await expect(releaseNeverSubmittedRegistrationResourcesTx(tx as never, "run-1", state as never, new Date("2026-08-17T12:00:00.000Z")))
      .resolves.toEqual({ credentials: 0, leases: 0, reservations: 0 });
    expect(tx.siteAccountCredential.findMany).not.toHaveBeenCalled();
    expect(tx.registrationMailboxLease.updateMany).not.toHaveBeenCalled();
    expect(tx.registrationMailReservationLifecycle.updateMany).not.toHaveBeenCalled();
  });

  it("reclaims a crash-window registration only as read-only reconciliation", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    const registerClaim = await fixture.repository.claim(registerWorkRef, "worker_two");
    if (!("claim" in registerClaim)) throw new Error("expected active registration claim");
    const current = registrationPrefillState("registration-current", 2, ["spa-mounted"]);
    await fixture.repository.registrationResourceContext(registerWorkRef, "worker_two", current);
    const fulfillmentRef = registerClaim.claim.fulfillmentRef;
    fixture.db.credentials.push({
      id: "credential-crash", siteId: "site-1", emailAccountId: null, emailAccount: null,
      secretRef: "opaque-secret-ref", status: "allocated", confirmedAt: null,
      intentId: fulfillmentRef, runId: "run-1", registrationPlanHash: "plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: null, registrationReceiptId: null, createdAt: now,
    });
    fixture.db.mutationIntents.push({
      id: "mutation-crash", runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1",
      fulfillmentRef, operation: "REGISTRATION_SUBMIT", observationId: current.observationId,
      currentEvidenceHash: current.hashes.executionStateHash, status: "PREPARED", sourceLane: "VNEXT",
      mutationGeneration: 1, createdAt: now, dispatchedAt: null, dispatchReceiptRef: null,
      budgetReservationId: "budget-crash", executionGrantId: "grant-crash",
    });
    // Recovery may re-add a failed BullMQ job before the 45s durable claim
    // expires. The same process worker id must still switch to RECONCILE.
    now = new Date(now.getTime() + 15_000);

    const recovered = await fixture.repository.claim(registerWorkRef, "worker_two");
    if (!("claim" in recovered)) throw new Error("expected crash-recovery claim");
    expect(recovered).toMatchObject({
      claim: { kind: "RECONCILE", claimAttempt: 1 },
      current: {
        pendingReconciliation: "REGISTRATION_SUBMIT",
        credentialRef: "credential-crash",
        authStateRef: expect.stringMatching(/^fulfillment_auth_[a-f0-9]{40}$/u),
      },
      execution: { credential: { kind: "REGISTRATION_PROVISIONING", credentialId: "credential-crash" } },
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED" && event.id === registerWorkRef)).toHaveLength(1);

    await expect(fixture.repository.settle(registerWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1",
      workRef: registerWorkRef,
      generation: recovered.claim.generation,
      startedAt: now.toISOString(),
      finishedAt: new Date(now.getTime() + 1_000).toISOString(),
      fact: { kind: "RECONCILIATION_COMPLETED", operation: "REGISTRATION_SUBMIT", outcome: "EFFECT_ABSENT", pageState: current, publicUrl: null },
    })).resolves.toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", diagnosticRef: "reconciliation:registration_submit:effect_absent" } });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EFFECT_ABSENT" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_MUTATION_CRASH_RECOVERY")).toHaveLength(1);
  });

  it("claims the durable reconciliation after an uncertain fresh registration with its allocated credential", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    const registerClaim = await fixture.repository.claim(registerWorkRef, "worker_two");
    if (!("claim" in registerClaim)) throw new Error("expected active registration claim");
    const current = registrationPrefillState("registration-current", 2, ["spa-mounted"]);
    const fulfillmentRef = registerClaim.claim.fulfillmentRef;
    fixture.db.credentials.push({
      id: "credential-uncertain", siteId: "site-1", emailAccountId: null, emailAccount: null,
      secretRef: "opaque-secret-ref", status: "allocated", confirmedAt: null,
      firstSubmittedAt: null, mutationIntentId: null,
      intentId: fulfillmentRef, runId: "run-1", sourceLane: "VNEXT", registrationPlanHash: "plan-hash",
      registrationAuthorityPlanHash: "candidate-plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: null, registrationReceiptId: null, createdAt: now,
    });
    fixture.db.mutationIntents.push({
      id: "mutation-uncertain", runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1",
      targetLinkId: null,
      fulfillmentRef, operation: "REGISTRATION_SUBMIT", observationId: current.observationId,
      currentEvidenceHash: current.hashes.executionStateHash, status: "RECONCILIATION_REQUIRED", sourceLane: "VNEXT",
      mutationGeneration: 1, createdAt: now, dispatchedAt: now, dispatchReceiptRef: "dispatch-uncertain",
      budgetReservationId: "budget-uncertain", executionGrantId: "grant-uncertain",
    });
    await fixture.repository.settle(registerWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1",
      workRef: registerWorkRef,
      generation: registerClaim.claim.generation,
      startedAt: now.toISOString(),
      finishedAt: new Date(now.getTime() + 1_000).toISOString(),
      fact: {
        kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "REGISTRATION_SUBMIT", pageState: current,
        mutationIntentRef: "mutation-uncertain", credentialRef: "credential-uncertain",
        mailboxLeaseRef: null, publicUrl: null, authStateRef: "fulfillment_auth_uncertain",
      },
    });
    expect(fixture.db.credentials[0]).toMatchObject({
      status: "submitted",
      firstSubmittedAt: now,
      mutationIntentId: "mutation-uncertain",
    });
    const reconcileWorkRef = fixture.queue.effects.at(-1)!;

    await expect(fixture.repository.claim(reconcileWorkRef, "worker_three")).resolves.toMatchObject({
      claim: { kind: "RECONCILE" },
      current: { pendingReconciliation: "REGISTRATION_SUBMIT", credentialRef: "credential-uncertain" },
      execution: { credential: { kind: "REGISTRATION_PROVISIONING", credentialId: "credential-uncertain" } },
    });

    bindCandidateAuthority(fixture);
    fixture.db.attempt.conveyor.status = "STOP_REQUESTED";
    now = new Date(now.getTime() + 16 * 60_000);
    await expect(fixture.repository.recover()).resolves.toBe(1);
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "mutation-reconciliation-recovery-exhausted" });
  });

  it("keeps a bounded read-only reconciliation lease when mutation happens near the attempt age limit", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    const registerClaim = await fixture.repository.claim(registerWorkRef, "worker_two");
    if (!("claim" in registerClaim)) throw new Error("expected active registration claim");
    const current = registrationPrefillState("registration-current", 2, ["spa-mounted"]);
    await fixture.repository.registrationResourceContext(registerWorkRef, "worker_two", current);
    const fulfillmentRef = registerClaim.claim.fulfillmentRef;
    fixture.db.credentials.push({
      id: "credential-late-crash", siteId: "site-1", emailAccountId: null, emailAccount: null,
      secretRef: "opaque-secret-ref", status: "allocated", confirmedAt: null,
      intentId: fulfillmentRef, runId: "run-1", registrationPlanHash: "plan-hash",
      registrationBindingHash: "binding-hash", registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: null, registrationReceiptId: null, createdAt: now,
    });
    const dispatchedNearDeadline = new Date("2026-08-17T12:59:45.000Z");
    fixture.db.mutationIntents.push({
      id: "mutation-late-crash", runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1",
      fulfillmentRef, operation: "REGISTRATION_SUBMIT", observationId: current.observationId,
      currentEvidenceHash: current.hashes.executionStateHash, status: "PREPARED", sourceLane: "VNEXT",
      mutationGeneration: 1, createdAt: dispatchedNearDeadline, dispatchedAt: null, dispatchReceiptRef: null,
      budgetReservationId: "budget-late-crash", executionGrantId: "grant-late-crash",
    });
    now = new Date("2026-08-17T13:00:15.000Z");
    fixture.db.attempt.leaseOwner = "reconciliation-owner";
    fixture.db.attempt.leaseGeneration = 2;
    fixture.db.attempt.leaseExpiresAt = new Date("2026-08-17T13:01:00.000Z");
    fixture.db.attempt.stage = "RECONCILING";

    const recovered = await fixture.repository.claim(registerWorkRef, "worker_three");

    if (!("claim" in recovered)) throw new Error("expected late crash-recovery claim");
    expect(recovered).toMatchObject({ claim: { kind: "RECONCILE", claimAttempt: 2 } });
    expect(fixture.db.attempt.leaseExpiresAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it("rejects a stale registration rebind before creating durable authority", async () => {
    const observedAt = new Date("2026-08-17T12:00:00.000Z");
    const now = new Date("2026-08-17T12:02:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const initial = registrationPrefillState("registration-initial", 1, []);
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: initial, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null },
    });
    const registerWorkRef = fixture.queue.effects.at(-1)!;
    await fixture.repository.claim(registerWorkRef, "worker_two");
    const stale = registrationPrefillState("registration-stale", 2, ["spa-mounted"]);
    expect(Date.parse(stale.capturedAt)).toBe(observedAt.getTime());

    await expect(fixture.repository.registrationResourceContext(registerWorkRef, "worker_two", stale)).rejects.toThrow("REGISTRATION_PREFILL_STATE_STALE");
    expect(fixture.db.events.filter((event) => event.eventType === "STRUCTURED_PAGE_STATE")).toHaveLength(0);
  });

  it("durably settles a canonical page state containing PASSWORD vocabulary and opaque value refs", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "shadow-readonly-complete", pageState: passwordVocabularyState() },
    })).resolves.toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", diagnosticRef: "shadow-readonly-complete" } });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
  });

  it("durably records one structured state and a successful read-only terminal outcome", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const pageState = passwordVocabularyState();

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: { kind: "READONLY_RESEARCH_COMPLETED", pageState, httpStatus: 200 },
    })).resolves.toMatchObject({
      state: "SETTLED",
      result: { kind: "READONLY_RESEARCH_COMPLETE", observationId: pageState.observationId },
    });
    expect(fixture.db.events.filter((event) => event.eventType === "STRUCTURED_PAGE_STATE")).toHaveLength(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "READONLY_DISCOVERY_COMPLETE", blockerCode: null });
  });

  it("durably cancels a proven not-dispatched placement without counters or reconciliation work", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const state = passwordVocabularyState();
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: state, accountRoute: "ACCOUNTLESS", registrationPrefillReady: false, existingCredentialRef: null },
    });
    const placeWorkRef = fixture.queue.effects.at(-1)!;
    const placeClaim = await fixture.repository.claim(placeWorkRef, "worker_two");
    if (!("claim" in placeClaim)) throw new Error("expected placement claim");
    fixture.db.mutationIntents.push({
      id: "mutation-not-dispatched", runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1",
      fulfillmentRef: placeClaim.claim.fulfillmentRef, operation: "PLACEMENT_WRITE", observationId: state.observationId,
      currentEvidenceHash: state.hashes.executionStateHash, status: "PREPARED", sourceLane: "VNEXT",
      mutationGeneration: 1, createdAt: now, dispatchedAt: null, dispatchReceiptRef: null,
      budgetReservationId: "budget-not-dispatched", executionGrantId: "grant-not-dispatched",
    });
    const workCount = fixture.queue.effects.length;

    await expect(fixture.repository.settle(placeWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1",
      workRef: placeWorkRef,
      generation: placeClaim.claim.generation,
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      fact: {
        kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "PLACEMENT_WRITE", pageState: state,
        mutationIntentRef: "mutation-not-dispatched", disposition: "TRANSIENT", next: "RETRY_LATER",
        diagnosticRef: "typed-api:vnext_typed_api_connect_failed",
      },
    })).resolves.toMatchObject({
      state: "SETTLED",
      result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER" },
    });
    expect(fixture.db.mutationIntents[0]).toMatchObject({
      status: "CANCELLED", dispatchedAt: null, dispatchReceiptRef: null, reconciledAt: now,
    });
    expect(fixture.db.attempt.placementWrites ?? 0).toBe(0);
    expect(fixture.queue.effects).toHaveLength(workCount);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED" && (event.payload as any).work?.kind === "RECONCILE")).toBe(false);
  });

  it("keeps a confirmed placement mutation open until uncertain persistence is reconciled", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    const state = passwordVocabularyState();
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: state, accountRoute: "ACCOUNTLESS", registrationPrefillReady: false, existingCredentialRef: null },
    });
    const placeWorkRef = fixture.queue.effects.at(-1)!;
    const placeClaim = await fixture.repository.claim(placeWorkRef, "worker_two");
    if (!("claim" in placeClaim)) throw new Error("expected placement claim");
    fixture.db.mutationIntents.push({
      id: "mutation-confirmed-uncertain", runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1",
      fulfillmentRef: placeClaim.claim.fulfillmentRef, operation: "PLACEMENT_WRITE", observationId: state.observationId,
      currentEvidenceHash: state.hashes.executionStateHash, status: "PREPARED", sourceLane: "VNEXT",
      mutationGeneration: 1, createdAt: now, dispatchedAt: null, dispatchReceiptRef: null,
      budgetReservationId: "budget-confirmed-uncertain", executionGrantId: "grant-confirmed-uncertain",
    });

    await expect(fixture.repository.settle(placeWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1",
      workRef: placeWorkRef,
      generation: placeClaim.claim.generation,
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      fact: {
        kind: "PLACEMENT_COMPLETED", pageState: state, mutationIntentRef: "mutation-confirmed-uncertain",
        publicUrl: "https://site.test/public/one", persistence: "UNCERTAIN", dispatch: "CONFIRMED",
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });

    expect(fixture.db.mutationIntents[0]).toMatchObject({
      status: "RECONCILIATION_REQUIRED", dispatchedAt: now, reconciledAt: null, settlementReceiptRef: null,
    });
    expect(fixture.db.placementAttempts[0]).toMatchObject({
      mutationIntentId: "mutation-confirmed-uncertain", status: "RECONCILIATION_REQUIRED",
    });
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED" && (event.payload as any).work?.kind === "RECONCILE")).toBe(true);

    let reconcileWorkRef = fixture.queue.effects.at(-1)!;
    let reconcileClaim = await fixture.repository.claim(reconcileWorkRef, "worker_three");
    if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");
    for (let check = 0; check < 2; check++) {
      if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");
      await fixture.repository.settle(reconcileWorkRef, "worker_three", { schemaVersion: "fulfillment-worker-receipt/v1", workRef: reconcileWorkRef,
        generation: reconcileClaim.claim.generation, startedAt: now.toISOString(), finishedAt: now.toISOString(),
        fact: { kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "INDETERMINATE", pageState: state, publicUrl: "https://site.test/public/one" } });
      expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", settlementReceiptRef: null });
      const requested = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
      expect(requested.payload.work.kind).toBe("RECONCILE");
      now = new Date(now.getTime() + 2 * 3_600_000);
      fixture.db.attempt.leaseExpiresAt = new Date(now.getTime() + 30 * 60_000);
      reconcileWorkRef = requested.id;
      reconcileClaim = await fixture.repository.claim(reconcileWorkRef, "worker_three");
    }
    if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");
    const { hashes: _hashes, ...persistedBody } = state;
    const persistedState: StructuredPageState = {
      ...persistedBody,
      progress: { ...state.progress, placementPersistence: "PROVEN" },
      hashes: computeStructuredPageStateHashes({ ...persistedBody, progress: { ...state.progress, placementPersistence: "PROVEN" } }, null),
    };
    await expect(fixture.repository.settle(reconcileWorkRef, "worker_three", {
      schemaVersion: "fulfillment-worker-receipt/v1",
      workRef: reconcileWorkRef,
      generation: reconcileClaim.claim.generation,
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      fact: {
        kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS",
        pageState: persistedState, publicUrl: "https://site.test/public/one",
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EFFECT_EXISTS" });
    expect(fixture.db.placementAttempts[0]).toMatchObject({
      mutationIntentId: "mutation-confirmed-uncertain", status: "PERSISTED",
      candidatePublicUrl: "https://site.test/public/one", finishedAt: now,
    });
  });

  // Characterization of the existing bound-URL reconcile path, not of P2-7:
  // PLACEMENT_COMPLETED already bound the public URL and created a
  // RECONCILIATION_REQUIRED placement row, so the worker's discovery branch
  // (no bound candidate URL) never runs here. It shows that an EFFECT_EXISTS
  // reconciliation requests anonymous VERIFY_PUBLIC and counts nothing until
  // VERIFIED_PUBLIC evidence settles.
  it("requests anonymous VERIFY_PUBLIC for a reconciled placement whose public URL was bound at completion, without counting it", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const { state, placeWorkRef, placeClaim } = await placementDispatchFixture(fixture, now, "mutation-reconciled-url");
    await expect(fixture.repository.settle(placeWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: placeWorkRef, generation: placeClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "PLACEMENT_COMPLETED", pageState: state, mutationIntentRef: "mutation-reconciled-url",
        publicUrl: "https://site.test/u/member", persistence: "UNCERTAIN", dispatch: "CONFIRMED",
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });
    const reconcileRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(reconcileRequest.payload.work.kind).toBe("RECONCILE");
    const reconcileClaim = await fixture.repository.claim(reconcileRequest.id, "worker_three");
    if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");

    await expect(fixture.repository.settle(reconcileRequest.id, "worker_three", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: reconcileRequest.id, generation: reconcileClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS",
        pageState: provenPlacementState(state), publicUrl: "https://site.test/u/member",
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });

    const verifyRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(verifyRequest.payload.work.kind).toBe("VERIFY_PUBLIC");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state).toMatchObject({
      placementState: "PERSISTED", pendingReconciliation: null, candidatePublicUrl: "https://site.test/u/member", result: null,
    });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EFFECT_EXISTS" });
    expect(fixture.db.placementAttempts).toHaveLength(1);
    expect(fixture.db.placementAttempts[0]).toMatchObject({ status: "PERSISTED", candidatePublicUrl: "https://site.test/u/member" });
    expect(fixture.db.attempt).toMatchObject({ verifiedPublic: false, placementEvidenceId: null, outcome: null });
    expect(fixture.db.placementEvidenceRows).toHaveLength(0);
    await expect(fixture.repository.claim(verifyRequest.id, "worker_four")).resolves.toMatchObject({
      claim: { kind: "VERIFY_PUBLIC" }, current: { placementState: "PERSISTED", candidatePublicUrl: "https://site.test/u/member" },
    });
  });

  // P2-7 durable target. An uncertain PLACEMENT_WRITE dispatch creates no
  // placementAttempt row; persistFactProjection used to reject the
  // EFFECT_EXISTS settle with 409 PLACEMENT_RECONCILIATION_PROJECTION_INVALID
  // (with or without a dispatched URL). The reconciliation now projects the
  // PERSISTED row for exactly that uncertain write (negatives below), so this
  // is an ordinary test. The worker's DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY
  // flag is a separate, worker-owned decision.
  it.each([
    ["without a public URL", null],
    ["with a public URL", "https://site.test/u/member"],
  ])("requests anonymous VERIFY_PUBLIC for EFFECT_EXISTS reconciliation after an uncertain placement dispatch %s (P2-7: the reconciliation projects the placement row)", async (_case, dispatchedPublicUrl) => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const { state, placeWorkRef, placeClaim } = await placementDispatchFixture(fixture, now, "mutation-uncertain-dispatch");
    await expect(fixture.repository.settle(placeWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: placeWorkRef, generation: placeClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE", pageState: state, mutationIntentRef: "mutation-uncertain-dispatch",
        credentialRef: null, mailboxLeaseRef: null, publicUrl: dispatchedPublicUrl, authStateRef: null,
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciledAt: null });
    expect(fixture.db.attempt.placementWrites).toBe(1);
    expect(fixture.db.placementAttempts).toHaveLength(0);
    const reconcileRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(reconcileRequest.payload.work.kind).toBe("RECONCILE");
    const reconcileClaim = await fixture.repository.claim(reconcileRequest.id, "worker_three");
    if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");
    expect(reconcileClaim.current).toMatchObject({ pendingReconciliation: "PLACEMENT_WRITE", candidatePublicUrl: dispatchedPublicUrl });

    await expect(fixture.repository.settle(reconcileRequest.id, "worker_three", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: reconcileRequest.id, generation: reconcileClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS",
        pageState: provenPlacementState(state), publicUrl: "https://site.test/u/member",
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });
    const verifyRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(verifyRequest.payload.work.kind).toBe("VERIFY_PUBLIC");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state).toMatchObject({
      placementState: "PERSISTED", pendingReconciliation: null, candidatePublicUrl: "https://site.test/u/member", result: null,
    });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EFFECT_EXISTS" });
    expect(fixture.db.placementAttempts).toHaveLength(1);
    expect(fixture.db.placementAttempts[0]).toMatchObject({ status: "PERSISTED", candidatePublicUrl: "https://site.test/u/member" });
    expect(fixture.db.attempt).toMatchObject({ placementWrites: 1, verifiedPublic: false, placementEvidenceId: null });
    expect(fixture.db.placementEvidenceRows).toHaveLength(0);
  });

  it("projects an account-required uncertain placement with the same-run clean-login account and requests VERIFY_PUBLIC once (P2-7)", async () => {
    const { fixture, reconcile } = await uncertainPlacementReconcileFixture(null, true);
    const account = fixture.db.platformAccounts[0]!;
    await expect(reconcile({})).resolves.toMatchObject({ state: "PROCESSING" });
    expect(fixture.db.placementAttempts).toHaveLength(1);
    expect(fixture.db.placementAttempts[0]).toMatchObject({ platformAccountId: account.id, status: "PERSISTED", candidatePublicUrl: "https://site.test/u/member" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED" && event.payload.work.kind === "VERIFY_PUBLIC")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state).toMatchObject({
      accountRoute: "EXISTING_ACCOUNT", accountState: "ACCOUNT_PROVEN", placementState: "PERSISTED", result: null,
    });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EFFECT_EXISTS" });
    expect(fixture.db.attempt).toMatchObject({ placementWrites: 1, verifiedPublic: false, placementEvidenceId: null });
    expect(fixture.db.placementEvidenceRows).toHaveLength(0);
  });

  it.each(["missing", "unclean", "wrong-run"] as const)("rolls back account-required uncertain reconciliation with a %s account (P2-7)", async (variant) => {
    const { fixture, reconcile } = await uncertainPlacementReconcileFixture(null, true);
    if (variant === "missing") fixture.db.platformAccounts = [];
    if (variant === "unclean") fixture.db.platformAccounts[0].cleanLoginPassed = false;
    if (variant === "wrong-run") fixture.db.platformAccounts[0].runId = "run-other";
    const before = structuredClone({ events: fixture.db.events, mutations: fixture.db.mutationIntents, placements: fixture.db.placementAttempts,
      run: fixture.db.run, attempt: fixture.db.attempt, evidence: fixture.db.placementEvidenceRows, queue: fixture.queue.effects });
    await expect(reconcile({})).rejects.toThrow("ACCOUNT_ACCESS_REQUIRED");
    expect({ events: fixture.db.events, mutations: fixture.db.mutationIntents, placements: fixture.db.placementAttempts,
      run: fixture.db.run, attempt: fixture.db.attempt, evidence: fixture.db.placementEvidenceRows, queue: fixture.queue.effects }).toEqual(before);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED" && event.payload.work.kind === "VERIFY_PUBLIC")).toHaveLength(0);
    expect(fixture.db.placementAttempts).toHaveLength(0);
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN", reconciledAt: null });
  });

  it.each(["current", "degraded", "binding-moved", "approval-revoked"] as const)("checks KNOWN current binding before any authority-load write: %s", async (variant) => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    vi.useFakeTimers({ now });
    onTestFinished(() => { vi.useRealTimers(); });
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeWorkRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(observeWorkRef, "worker_one");
    await fixture.repository.settle(observeWorkRef, "worker_one", {
      ...stoppedReceipt(observeWorkRef, 1, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: passwordVocabularyState(), accountRoute: "EXISTING_ACCOUNT",
        registrationPrefillReady: false, existingCredentialRef: "credential-clean-login" },
    });
    const contract = vnextSemanticContract();
    Object.assign(fixture.db.attempt, { route: "KNOWN", adapterVersionId: "version-one",
      blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" }, adapterVersion: {
        id: "version-one", adapterId: "adapter-one", contract,
        adapter: { id: "adapter-one", type: "exact", status: "production" },
        bindings: [{ domain: "site.test", adapterId: "adapter-one", adapterVersionId: "version-one" }],
        vnextApproval: { revokedAt: null, domain: contract.exactDomain, contractHash: contract.contractHash,
          candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId },
      } });
    const workRef = fixture.queue.effects.at(-1)!;
    const claim = await fixture.repository.claim(workRef, "worker_login");
    if (!("claim" in claim)) throw new Error("expected current clean login work");
    // The route was executable when the worker claimed it; change only the current authority before callback.
    if (variant === "degraded") fixture.db.attempt.adapterVersion.adapter.status = "degraded";
    if (variant === "binding-moved") fixture.db.attempt.adapterVersion.bindings[0].adapterVersionId = "version-two";
    if (variant === "approval-revoked") fixture.db.attempt.adapterVersion.vnextApproval.revokedAt = now;
    const admission = vi.fn(async () => ({ id: "intent-authority-positive" }));
    // Keep the real authority transaction callback and production imports. The downstream admission is a sentinel:
    // these assertions specifically prove the earlier loadAuthority fence (the real Prisma admission is tested separately).
    const authority = new PlatformFulfillmentMutationAuthority(fixture.db as never, { get: () => undefined } as never, { admit: admission } as never);
    const before = structuredClone({ events: fixture.db.events, run: fixture.db.run, mutations: fixture.db.mutationIntents });
    const request = { workRef, workerId: "worker_login", selectedActionId: "login-submit", pageState: loginSubmitState() };
    if (variant === "current") {
      await expect(authority.admit(request)).resolves.toMatchObject({ mutationIntentRef: "intent-authority-positive", operation: "LOGIN_SUBMIT" });
      expect(admission).toHaveBeenCalledTimes(1);
      expect(fixture.db.events.filter((event) => event.eventType === "STRUCTURED_PAGE_STATE")).toHaveLength(1);
    } else {
      await expect(authority.admit(request)).rejects.toThrow("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
      expect(admission).not.toHaveBeenCalled();
      expect({ events: fixture.db.events, run: fixture.db.run, mutations: fixture.db.mutationIntents }).toEqual(before);
    }
  });

  // Worker-side interim behaviour for P2-7 (DISCOVERED_PLACEMENT_EFFECT_SETTLES_DURABLY
  // is false): a link proven only at a URL that reconciliation discovered is
  // reported INDETERMINATE with that URL. The durable settle accepts it in
  // one claim: a truthful SETTLED/INDETERMINATE receipt, a terminal stop, no
  // placement row, no VERIFY_PUBLIC and nothing counted. No 409 retry loop.
  it("settles an INDETERMINATE placement reconciliation after an uncertain dispatch without a public URL in one claim", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const { state, placeWorkRef, placeClaim } = await placementDispatchFixture(fixture, now, "mutation-uncertain-indeterminate");
    await expect(fixture.repository.settle(placeWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: placeWorkRef, generation: placeClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE", pageState: state, mutationIntentRef: "mutation-uncertain-indeterminate",
        credentialRef: null, mailboxLeaseRef: null, publicUrl: null, authStateRef: null,
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });
    const reconcileRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(reconcileRequest.payload.work.kind).toBe("RECONCILE");
    const reconcileClaim = await fixture.repository.claim(reconcileRequest.id, "worker_three");
    if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");
    expect(reconcileClaim.current).toMatchObject({ pendingReconciliation: "PLACEMENT_WRITE", candidatePublicUrl: null });
    const requestsBefore = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").length;

    const settled = await fixture.repository.settle(reconcileRequest.id, "worker_three", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: reconcileRequest.id, generation: reconcileClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "INDETERMINATE",
        pageState: provenPlacementState(state), publicUrl: "https://site.test/u/member",
      },
    });
    expect(settled.state).not.toBe("PROCESSING");
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(requestsBefore);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state).toMatchObject({
      pendingReconciliation: null, candidatePublicUrl: null,
      result: { kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef: "reconciliation:placement_write:indeterminate" },
    });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "INDETERMINATE" });
    expect(fixture.db.placementAttempts).toHaveLength(0);
    expect(fixture.db.attempt).toMatchObject({ placementWrites: 1, verifiedPublic: false, placementEvidenceId: null });
    expect(fixture.db.placementEvidenceRows).toHaveLength(0);
  });

  // P2-7 negatives: each receipt differs from the passing EFFECT_EXISTS case
  // above in one respect. None may project a placement row, request
  // VERIFY_PUBLIC or settle the reconciliation work.
  it.each([
    ["a public URL on a foreign origin", null, { publicUrl: "https://other.test/u/member" }, undefined],
    ["an http public URL on the site host", null, { publicUrl: "http://site.test/u/member" }, undefined],
    ["a public URL carrying credentials", null, { publicUrl: "https://user:pw@site.test/u/member" }, undefined],
    ["a public URL not in canonical href form", null, { publicUrl: "https://SITE.test/u/member" }, undefined],
    ["a public URL other than the one the dispatch bound", "https://site.test/u/member", { publicUrl: "https://site.test/u/other" }, undefined],
    ["a proof observed on another site", null, { pageStateSite: { siteId: "site-2" } }, undefined],
    ["a proof observed on another origin", null, { pageStateSite: { canonicalHost: "other.test", origin: "https://other.test" } }, undefined],
    ["an uncertain write bound to another target link", null, {}, (db: FakePrisma) => { db.mutationIntents[0].targetLinkId = "target-2"; }],
    ["an uncertain write recorded for another site", null, {}, (db: FakePrisma) => { db.mutationIntents[0].siteId = "site-2"; }],
    ["an uncertain write of another fulfillment", null, {}, (db: FakePrisma) => { db.mutationIntents[0].fulfillmentRef = "fulfillment-other"; }],
    ["a placement row already recorded for the run", null, {}, (db: FakePrisma) => {
      db.placementAttempts.push({ id: "placement-stray", runId: "run-1", status: "PERSISTED", sourceLane: "VNEXT", mutationIntentId: "mutation-other", candidatePublicUrl: "https://site.test/u/member" });
    }],
  ] as const)("refuses EFFECT_EXISTS after an uncertain placement dispatch for %s (P2-7)", async (_case, dispatchedPublicUrl, variation, tamper) => {
    const { fixture, state, reconcileRequest, reconcile } = await uncertainPlacementReconcileFixture(dispatchedPublicUrl);
    tamper?.(fixture.db);
    const rowsBefore = structuredClone(fixture.db.placementAttempts);
    const pageState = "pageStateSite" in variation ? provenPlacementStateOn(state, variation.pageStateSite) : provenPlacementState(state);
    const publicUrl = "publicUrl" in variation ? variation.publicUrl : "https://site.test/u/member";

    await expect(reconcile({ pageState, publicUrl })).rejects.toThrow("PLACEMENT_RECONCILIATION_PROJECTION_INVALID");

    expect(fixture.db.placementAttempts).toEqual(rowsBefore);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!.id).toBe(reconcileRequest.id);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === reconcileRequest.id)).toBe(false);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state).toMatchObject({
      placementState: "INTENT_PREPARED", pendingReconciliation: "PLACEMENT_WRITE", candidatePublicUrl: dispatchedPublicUrl, result: null,
    });
    expect(fixture.db.attempt).toMatchObject({ placementWrites: 1, verifiedPublic: false, placementEvidenceId: null });
    expect(fixture.db.placementEvidenceRows).toHaveLength(0);
  });

  it.each([
    ["without a public URL", (_state: StructuredPageState) => ({ publicUrl: null })],
    ["without proven persistence", (state: StructuredPageState) => ({ pageState: state })],
  ] as const)("keeps refusing an EFFECT_EXISTS placement reconciliation %s after an uncertain dispatch (P2-7)", async (_case, variation) => {
    const { fixture, state, reconcileRequest, reconcile } = await uncertainPlacementReconcileFixture(null);

    await expect(reconcile(variation(state))).rejects.toThrow("RECONCILIATION_PROOF_INVALID");

    expect(fixture.db.placementAttempts).toHaveLength(0);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === reconcileRequest.id)).toBe(false);
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN", reconciledAt: null });
  });

  it("refuses a stale-generation EFFECT_EXISTS reconciliation before projecting anything, then accepts the current one (P2-7)", async () => {
    const { fixture, reconcileClaim, reconcile } = await uncertainPlacementReconcileFixture(null);

    await expect(reconcile({}, reconcileClaim.claim.generation - 1)).rejects.toThrow("FULFILLMENT_WORK_GENERATION_STALE");
    await expect(reconcile({}, reconcileClaim.claim.generation + 1)).rejects.toThrow("FULFILLMENT_WORK_GENERATION_STALE");
    expect(fixture.db.placementAttempts).toHaveLength(0);
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN", reconciledAt: null });

    await expect(reconcile({})).resolves.toMatchObject({ state: "PROCESSING" });
    expect(fixture.db.placementAttempts).toEqual([expect.objectContaining({
      runId: "run-1", entityId: "target-1", mutationIntentId: "mutation-uncertain-dispatch", idempotencyKey: "vnext-placement:mutation-uncertain-dispatch",
      status: "PERSISTED", candidatePublicUrl: "https://site.test/u/member", sourceLane: "VNEXT",
    })]);
  });

  it("answers a replayed EFFECT_EXISTS reconciliation with its settlement and projects no second placement row (P2-7)", async () => {
    const { fixture, reconcile } = await uncertainPlacementReconcileFixture("https://site.test/u/member");
    const settled = await reconcile({});
    const requests = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").length;

    await expect(reconcile({})).resolves.toEqual(settled);

    expect(fixture.db.placementAttempts).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(requests);
  });

  // Without the uncertain-dispatch lineage the reconciliation keeps the
  // existing rule: it may only move an existing RECONCILIATION_REQUIRED row.
  it.each(["CONFIRMED", "UNCERTAIN"] as const)("does not project a missing placement row for an EFFECT_EXISTS reconciliation of a completed placement write with %s dispatch (P2-7)", async (dispatch) => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const { state, placeWorkRef, placeClaim } = await placementDispatchFixture(fixture, now, "mutation-completed-uncertain");
    await fixture.repository.settle(placeWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: placeWorkRef, generation: placeClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "PLACEMENT_COMPLETED", pageState: state, mutationIntentRef: "mutation-completed-uncertain",
        publicUrl: "https://site.test/u/member", persistence: "UNCERTAIN", dispatch,
      },
    });
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "PLACEMENT_COMPLETED" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state).toMatchObject({
      placementState: dispatch === "CONFIRMED" ? "DISPATCHED" : "INTENT_PREPARED", pendingReconciliation: "PLACEMENT_WRITE", candidatePublicUrl: "https://site.test/u/member",
    });
    fixture.db.placementAttempts.length = 0;
    const reconcileRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    const reconcileClaim = await fixture.repository.claim(reconcileRequest.id, "worker_three");
    if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");

    await expect(fixture.repository.settle(reconcileRequest.id, "worker_three", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: reconcileRequest.id, generation: reconcileClaim.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS",
        pageState: provenPlacementState(state), publicUrl: "https://site.test/u/member",
      },
    })).rejects.toThrow("PLACEMENT_RECONCILIATION_PROJECTION_INVALID");
    expect(fixture.db.placementAttempts).toHaveLength(0);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === reconcileRequest.id)).toBe(false);
  });

  it("verifies the projected placement only through anonymous VERIFY_PUBLIC of its exact URL (P2-7)", async () => {
    const { fixture, now, reconcile } = await uncertainPlacementReconcileFixture(null);
    await reconcile({});
    const verifyRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(verifyRequest.payload.work.kind).toBe("VERIFY_PUBLIC");
    const claimed: any = await fixture.repository.claim(verifyRequest.id, "worker_four");
    if (!("claim" in claimed)) throw new Error("expected public verification claim");
    const authority = new PlatformFulfillmentPublicVerificationAuthority(fixture.db as never, () => now);
    const verify = (publicUrl: string) => authority.verify({ workRef: verifyRequest.id, workerId: "worker_four", verification: {
      siteId: "site-1", canonicalOrigin: "https://site.test", publicUrl,
      targetUrl: claimed.execution.targetLink.url, observedHref: claimed.execution.targetLink.url, observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true, checkedAt: now.toISOString(),
      context: { mode: "ANONYMOUS", generation: 5, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
    } as never });

    await expect(verify("https://site.test/u/other")).rejects.toThrow("PUBLIC_VERIFICATION_SCOPE_MISMATCH");
    expect(fixture.db.placementEvidenceRows).toHaveLength(0);
    expect(fixture.db.attempt).toMatchObject({ verifiedPublic: false, placementEvidenceId: null });

    const fact: any = await verify("https://site.test/u/member");
    await expect(fixture.repository.settle(verifyRequest.id, "worker_four", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: verifyRequest.id, generation: claimed.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(), fact,
    })).resolves.toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC", publicUrl: "https://site.test/u/member", evidenceId: fact.evidenceId } });
    expect(fixture.db.attempt).toMatchObject({ placementWrites: 1, verifiedPublic: true, placementEvidenceId: fact.evidenceId });
    expect(fixture.db.placementAttempts).toEqual([expect.objectContaining({ status: "PERSISTED", candidatePublicUrl: "https://site.test/u/member", mutationIntentId: "mutation-uncertain-dispatch" })]);
  });

  // Crash recovery settles the same uncertain-dispatch lineage (a synthesized
  // MUTATION_DISPATCH_UNCERTAIN) together with the reconciliation receipt.
  it("projects the placement row when crash-recovery reconciliation of a placement write proves the effect (P2-7)", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    const { state, placeWorkRef } = await placementDispatchFixture(fixture, now, "mutation-place-crash");
    fixture.db.events.push({ id: "structured-page-state-place-crash", runId: "run-1", sequence: 10_000, eventType: "STRUCTURED_PAGE_STATE", sourceLane: "VNEXT", payload: state, createdAt: now });
    now = new Date(now.getTime() + 15_000);
    const recovered = await fixture.repository.claim(placeWorkRef, "worker_two");
    if (!("claim" in recovered)) throw new Error("expected crash-recovery claim");
    expect(recovered).toMatchObject({ claim: { kind: "RECONCILE" }, current: { pendingReconciliation: "PLACEMENT_WRITE", candidatePublicUrl: null } });

    await expect(fixture.repository.settle(placeWorkRef, "worker_two", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef: placeWorkRef, generation: recovered.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(),
      fact: {
        kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS",
        pageState: provenPlacementState(state), publicUrl: "https://site.test/u/member",
      },
    })).resolves.toMatchObject({ state: "PROCESSING" });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_MUTATION_CRASH_RECOVERY")).toHaveLength(1);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!.payload.work.kind).toBe("VERIFY_PUBLIC");
    expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EFFECT_EXISTS" });
    expect(fixture.db.placementAttempts).toEqual([expect.objectContaining({ status: "PERSISTED", candidatePublicUrl: "https://site.test/u/member", mutationIntentId: "mutation-place-crash" })]);
    expect(fixture.db.attempt).toMatchObject({ placementWrites: 1, verifiedPublic: false, placementEvidenceId: null });
  });

  it.each([
    ["password", { password: "correct-horse-battery-staple" }],
    ["cookie", { cookie: "session=actual-secret-cookie" }],
    ["storageState", { storageState: { cookies: [{ name: "sid", value: "actual-secret-cookie" }] } }],
    ["token", { token: "actual-secret-access-token-value" }],
  ])("terminalizes a %s-bearing receipt without persisting or redelivering the secret", async (_kind, secretPayload) => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "unsafe-worker-receipt", ...secretPayload },
    })).resolves.toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", diagnosticRef: "fulfillment-receipt-secret-detected" } });
    expect(JSON.stringify(fixture.db.events)).not.toMatch(/correct-horse|actual-secret/iu);
    fixture.queue.effects.length = 0;
    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  it("terminalizes a deterministic typed-fact rejection without duplicate browser delivery", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: { kind: "INVALID_TYPED_FACT" },
    })).resolves.toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", diagnosticRef: "fulfillment-receipt-contract-invalid" } });
    fixture.queue.effects.length = 0;
    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  it("durably settles deterministic secret access failure without duplicate browser delivery", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "secret:fulfillment_secret_access_denied" },
    })).resolves.toMatchObject({
      state: "SETTLED", result: { kind: "STOPPED", diagnosticRef: "secret:fulfillment_secret_access_denied" },
    });
    fixture.queue.effects.length = 0;
    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  it("durably settles a deterministic missing-prefill observation without recovery redelivery", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    const settled = await fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: {
        kind: "OBSERVATION_COMPLETED",
        pageState: passwordVocabularyState(),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: false,
        existingCredentialRef: null,
      },
    });

    expect(settled).toMatchObject({
      state: "SETTLED",
      result: { kind: "STOPPED", diagnosticRef: "registration-surface-not-ready-after-exploration" },
    });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")).toHaveLength(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", blockerCode: "registration-surface-not-ready-after-exploration" });
    fixture.queue.effects.length = 0;
    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  it("durably settles deterministic planner budget rejection without recovery redelivery", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");

    await expect(fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: {
        kind: "WORK_STOPPED", disposition: "BUDGET", next: "NEW_INTENT",
        diagnosticRef: "model-request-cost-exceeds-remaining-budget", pageState: passwordVocabularyState(),
      },
    })).resolves.toMatchObject({
      state: "SETTLED",
      result: { kind: "STOPPED", disposition: "BUDGET", diagnosticRef: "model-request-cost-exceeds-remaining-budget" },
    });
    fixture.queue.effects.length = 0;
    await expect(fixture.repository.recover()).resolves.toBe(0);
    expect(fixture.queue.effects).toHaveLength(0);
  });

  for (const labelOperated of [true, false]) {
    it(`a REGISTER re-claim after a REGISTRATION plan ${labelOperated ? "WITH" : "WITHOUT"} a label-operated check: ${labelOperated ? "refused, a terminal non-retry stop, no new claim" : "claimed as before"}`, async () => {
      let now = new Date("2026-08-17T12:00:00.000Z");
      const fixture = harness(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      await fixture.repository.claim(workRef, "worker_one");
      const { state, planned } = labelCheckRegistration(labelOperated);
      expect(planned.plan.nodes.some((node) => node.kind === "BROWSER_ACTION" && node.actionId === "check-terms")).toBe(true);
      await fixture.repository.planningAttempt(workRef, "worker_one", state, "REGISTRATION");
      await expect(fixture.repository.recordPlan(workRef, "worker_one", state, planned)).resolves.toMatchObject({ recorded: true });
      fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "REGISTER";
      const claimsBefore = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED").length;
      expect(claimsBefore).toBe(1);

      now = new Date(now.getTime() + 61_000);
      const reclaimed = await fixture.repository.claim(workRef, "worker_two");
      if (labelOperated) {
        expect(reclaimed).toEqual({ state: "COMPLETED" });
        expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(claimsBefore);
        expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))?.payload.fact)
          .toEqual({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration-label-check-not-reissued" });
      } else {
        expect(reclaimed).toMatchObject({ claim: { claimAttempt: 2 } });
        expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(claimsBefore + 1);
      }
    });
  }

  it("a NEW recovery REGISTER work of the same fulfillment after a label-check plan: its first claim is refused", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const { state, planned } = labelCheckRegistration(true);
    await fixture.repository.planningAttempt(workRef, "worker_one", state, "REGISTRATION");
    await fixture.repository.recordPlan(workRef, "worker_one", state, planned);
    // A recovery REGISTER work: a second work request of the same fulfillment, never claimed before.
    const request = fixture.db.events.find((event) => event.id === workRef)!;
    const recoveryRef = `${workRef}-recovery`;
    fixture.db.events.push({ ...request, id: recoveryRef, sequence: fixture.db.run.version + 1, payload: { ...request.payload, work: { ...request.payload.work, kind: "REGISTER", ref: recoveryRef } } });
    fixture.db.run.version += 1;
    now = new Date(now.getTime() + 1_000);
    const outcome = await fixture.repository.claim(recoveryRef, "worker_two").then((value) => ({ value }), (error: unknown) => ({ error: String(error) }));
    expect(outcome).toEqual({ value: { state: "COMPLETED" } });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED" && event.payload.workRef === recoveryRef)).toEqual([]);
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(recoveryRef))?.payload.fact)
      .toEqual({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration-label-check-not-reissued" });
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))).toBeUndefined();   // the original work is untouched
  });
  it("ANOTHER worker's claim while the first worker's claim is live, after a label-check plan: ALREADY_CLAIMED as before, the running work is not ended", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const { state, planned } = labelCheckRegistration(true);
    await fixture.repository.planningAttempt(workRef, "worker_one", state, "REGISTRATION");
    await fixture.repository.recordPlan(workRef, "worker_one", state, planned);
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "REGISTER";
    now = new Date(now.getTime() + 1_000);
    await expect(fixture.repository.claim(workRef, "worker_two")).rejects.toThrow("FULFILLMENT_WORK_ALREADY_CLAIMED");
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))).toBeUndefined();
  });
  it("the SAME worker re-claims a REGISTER work while its claim is still live, after a label-check plan: refused too", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const { state, planned } = labelCheckRegistration(true);
    await fixture.repository.planningAttempt(workRef, "worker_one", state, "REGISTRATION");
    await fixture.repository.recordPlan(workRef, "worker_one", state, planned);
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "REGISTER";
    now = new Date(now.getTime() + 1_000);
    await expect(fixture.repository.claim(workRef, "worker_one")).resolves.toEqual({ state: "COMPLETED" });
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))?.payload.fact)
      .toMatchObject({ diagnosticRef: "registration-label-check-not-reissued" });
  });
  it("an active PREPARED registration intent after a label-check plan: crash recovery takes the re-claim, it is not refused", async () => {
    let now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const { state, planned } = labelCheckRegistration(true);
    await fixture.repository.planningAttempt(workRef, "worker_one", state, "REGISTRATION");
    await fixture.repository.recordPlan(workRef, "worker_one", state, planned);
    const work = fixture.db.events.find((event) => event.id === workRef)!.payload.work;
    work.kind = "REGISTER";
    fixture.db.mutationIntents.push({ id: "mutation-registration-1", runId: "run-1", siteId: fixture.db.run.siteId, fulfillmentRef: work.fulfillmentRef, operation: "REGISTRATION_SUBMIT",
      sourceLane: "VNEXT", mutationGeneration: 1, status: "PREPARED", observationId: state.observationId, currentEvidenceHash: `sha256:${"e".repeat(64)}`, createdAt: now });
    now = new Date(now.getTime() + 61_000);
    const outcome = await fixture.repository.claim(workRef, "worker_two").then((value) => ({ value }), (error: unknown) => ({ error: String(error) }));
    // Crash recovery owns the claim (it inspects the intent, which this fixture does not fully evidence); the label-check
    // refusal never runs, so the work is not terminalized with it.
    expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))).toBeUndefined();
    expect(JSON.stringify(outcome)).not.toContain("registration-label-check-not-reissued");
  });
  // X2 (decision table, both lenses): the claim refusal above is gated on !crashMutation, and activeCrashRecoveryMutation
  // treats PREPARED, DISPATCHED and RECONCILIATION_REQUIRED registration intents alike. The served PREPARED case above stays
  // verbatim; these pin the other two active statuses, and the inverse boundary: a SETTLED or CANCELLED registration intent
  // is not active, so the label-check refusal still terminalizes the re-claim.
  function labelCheckReclaimWithRegistrationIntent(status: string) {
    return (async () => {
      let now = new Date("2026-08-17T12:00:00.000Z");
      const fixture = harness(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      await fixture.repository.claim(workRef, "worker_one");
      const { state, planned } = labelCheckRegistration(true);
      await fixture.repository.planningAttempt(workRef, "worker_one", state, "REGISTRATION");
      await fixture.repository.recordPlan(workRef, "worker_one", state, planned);
      const work = fixture.db.events.find((event) => event.id === workRef)!.payload.work;
      work.kind = "REGISTER";
      fixture.db.mutationIntents.push({ id: "mutation-registration-1", runId: "run-1", siteId: fixture.db.run.siteId, fulfillmentRef: work.fulfillmentRef, operation: "REGISTRATION_SUBMIT",
        sourceLane: "VNEXT", mutationGeneration: 1, status, observationId: state.observationId, currentEvidenceHash: `sha256:${"e".repeat(64)}`, createdAt: now });
      const claimsBefore = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED").length;
      now = new Date(now.getTime() + 61_000);
      const outcome = await fixture.repository.claim(workRef, "worker_two").then((value) => ({ value }), (error: unknown) => ({ error: String(error) }));
      return { fixture, workRef, outcome, claimsBefore };
    })();
  }
  for (const status of ["DISPATCHED", "RECONCILIATION_REQUIRED"] as const) {
    it(`X2: an active ${status} registration intent after a label-check plan: crash recovery takes the re-claim, it is not refused`, async () => {
      const { fixture, workRef, outcome } = await labelCheckReclaimWithRegistrationIntent(status);
      expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))).toBeUndefined();
      expect(JSON.stringify(outcome)).not.toContain("registration-label-check-not-reissued");
      // Positively: the claim reached crash recovery and failed inside its context building (buildCrashRecoveryContext is
      // the only source of this code; this fixture does not evidence the intent's page state), as for PREPARED.
      expect(outcome).toEqual({ error: "ConflictException: MUTATION_CRASH_RECOVERY_EVIDENCE_INVALID" });
    });
  }
  for (const status of ["SETTLED", "CANCELLED"] as const) {
    it(`X2 inverse: a ${status} (inactive) registration intent after a label-check plan: the re-claim is refused with registration-label-check-not-reissued`, async () => {
      const { fixture, workRef, outcome, claimsBefore } = await labelCheckReclaimWithRegistrationIntent(status);
      expect(outcome).toEqual({ value: { state: "COMPLETED" } });
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(claimsBefore);
      expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))?.payload.fact)
        .toEqual({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "registration-label-check-not-reissued" });
    });
  }

  // Boundary of the REGISTER re-claim refusal (RULINGS.md section 4 "07"): only a REGISTER work is ever refused. The
  // login (login-proof / account-proof / submitted-account recovery), e-mail verification (login e-mail confirmation,
  // activation), observation, placement and reconcile works of the same fulfillment are re-claimed exactly as before,
  // even after a REGISTRATION plan with a label-operated check was recorded.
  for (const kind of ["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN", "VERIFY_EMAIL", "PLACE", "RECONCILE", "VERIFY_PUBLIC"] as const) {
    it(`a ${kind} re-claim after a REGISTRATION plan with a label-operated check is not refused by the label-check rule`, async () => {
      let now = new Date("2026-08-17T12:00:00.000Z");
      const fixture = harness(() => now);
      await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
      const workRef = fixture.queue.effects[0]!;
      await fixture.repository.claim(workRef, "worker_one");
      const { state, planned } = labelCheckRegistration(true);
      await fixture.repository.planningAttempt(workRef, "worker_one", state, "REGISTRATION");
      await expect(fixture.repository.recordPlan(workRef, "worker_one", state, planned)).resolves.toMatchObject({ recorded: true });
      fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = kind;
      now = new Date(now.getTime() + 61_000);
      const claimsBefore = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED").length;
      await expect(fixture.repository.claim(workRef, "worker_two")).resolves.toMatchObject({ claim: { claimAttempt: 2 } });
      expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toHaveLength(claimsBefore + 1);
      expect(fixture.db.events.find((event) => event.id === fixtureSettledEventId(workRef))).toBeUndefined();
    });
  }

  // hook-07-durable-candidate-replay-named-check-unmatched: an unmatched hash-named CHECK step is negative canary evidence.
  it("retires a candidate on candidate-replay-named-check-unmatched like the other confirmed replay mismatches", () => {
    const pageState = passwordVocabularyState();
    expect(confirmedCandidateReplayMismatch({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "candidate-replay-named-check-unmatched", pageState })).toBe(true);
    expect(confirmedCandidateReplayMismatch({ kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "candidate-replay-named-check-unmatched", pageState })).toBe(false);
    expect(confirmedCandidateReplayMismatch({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "candidate-replay-named-check-unmatched" })).toBe(false);
  });

  it("registrationLabelCheckPlannedTx: only this fulfillment's REGISTRATION plans count; an unreadable plan event fails closed", async () => {
    const { state, planned } = labelCheckRegistration(true);
    const plain = labelCheckRegistration(false);
    const event = (payload: unknown) => ({ payload });
    const recorded = (sourceState: StructuredPageState, plan: unknown, fulfillmentRef?: string) => event({
      schemaVersion: "adapter-research-plan/v1", planningAttemptRef: "attempt", ordinal: 1, workRef: "work-1",
      ...(fulfillmentRef === undefined ? {} : { fulfillmentRef }), sourceState, planned: plan,
    });
    const txWith = (events: unknown[]) => ({ platformRunEvent: { findMany: vi.fn(async () => events) } }) as never;
    await expect(registrationLabelCheckPlannedTx(txWith([]), "run-1", "fulfillment-1")).resolves.toBe(false);
    await expect(registrationLabelCheckPlannedTx(txWith([recorded(state, planned, "fulfillment-1")]), "run-1", "fulfillment-1")).resolves.toBe(true);
    await expect(registrationLabelCheckPlannedTx(txWith([recorded(state, planned)]), "run-1", "fulfillment-1")).resolves.toBe(true);
    await expect(registrationLabelCheckPlannedTx(txWith([recorded(state, planned, "fulfillment-other")]), "run-1", "fulfillment-1")).resolves.toBe(false);
    await expect(registrationLabelCheckPlannedTx(txWith([recorded(plain.state, plain.planned, "fulfillment-1")]), "run-1", "fulfillment-1")).resolves.toBe(false);
    await expect(registrationLabelCheckPlannedTx(txWith([event({ schemaVersion: "adapter-research-plan/v0", fulfillmentRef: "fulfillment-1" })]), "run-1", "fulfillment-1")).resolves.toBe(true);
    await expect(registrationLabelCheckPlannedTx(txWith([event(null)]), "run-1", "fulfillment-1")).resolves.toBe(true);
  });

  it("persists a typed research plan and compiles one non-routable candidate at terminal settlement", async () => {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    await fixture.repository.claim(workRef, "worker_one");
    const source = registrationNavigationState();
    const planned = await new ExecutionPlanner().plan({ state: source, planType: "REGISTRATION", modelContext: null });

    await fixture.repository.planningAttempt(workRef, "worker_one", source, "REGISTRATION");
    await expect(fixture.repository.recordPlan(workRef, "worker_one", source, planned)).resolves.toMatchObject({ recorded: true });
    await expect(fixture.repository.recordPlan(workRef, "worker_one", source, planned)).resolves.toMatchObject({ recorded: false });
    await fixture.repository.settle(workRef, "worker_one", {
      ...stoppedReceipt(workRef, 1, now),
      fact: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "research-route-ended", pageState: source },
    });

    expect(fixture.db.events.filter((event) => event.eventType === "ADAPTER_RESEARCH_PLAN")).toHaveLength(1);
    const candidates = fixture.db.events.filter((event) => event.eventType === "ADAPTER_RESEARCH_CANDIDATE");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.payload).toMatchObject({ state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE" });
  });
});

describe("durable public verification target URL contract", () => {
  const PUBLIC_URL = "https://site.test/public/one";
  const anonymousContext = { mode: "ANONYMOUS", generation: 4, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false } as const;

  /** A persisted placement awaiting VERIFY_PUBLIC, accepted for the target
   * exactly as intake stored it. The worker sends the execution envelope's
   * target URL unchanged and the browser-resolved href of the matched link. */
  async function persistedVerifyPublic(storedTargetUrl: string) {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    fixture.db.attempt.conveyor.targetLink.url = storedTargetUrl;
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!;
    expect(accepted.payload.intent.targetLink.url).toBe(storedTargetUrl);
    Object.assign(accepted.payload.state, { milestone: "PLACEMENT_DISPATCHED", placementState: "PERSISTED", candidatePublicUrl: PUBLIC_URL });
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "VERIFY_PUBLIC";
    Object.assign(fixture.db.attempt, { placementWrites: 1, verifiedPublic: false, placementEvidenceId: null });
    fixture.db.mutationIntents.push({ id: "mutation-public-wait", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1, status: "SETTLED", reconciledAt: now });
    const claimed: any = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected claim");
    expect(claimed.execution.targetLink.url).toBe(storedTargetUrl);
    const authority = new PlatformFulfillmentPublicVerificationAuthority(fixture.db as never, () => now);
    const verify = (observedHref: string, overrides: Record<string, unknown> = {}) => authority.verify({ workRef, workerId: "worker_one", verification: {
      siteId: "site-1", canonicalOrigin: "https://site.test", publicUrl: PUBLIC_URL,
      targetUrl: claimed.execution.targetLink.url, observedHref, observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      checkedAt: now.toISOString(), context: anonymousContext,
      ...overrides,
    } as never });
    return { fixture, workRef, claimed, now, verify };
  }

  it.each([
    ["bare https origin", "https://target.test", "https://target.test/", "https://target.test/"],
    ["upper-case host", "https://TARGET.test/landing", "https://target.test/landing", "https://target.test/landing"],
    ["explicit default port", "https://target.test:443/landing", "https://target.test/landing", "https://target.test/landing"],
    ["fragment", "https://target.test/landing#offer", "https://target.test/landing#offer", "https://target.test/landing"],
    ["IDN host", "https://bücher.test/landing", "https://xn--bcher-kva.test/landing", "https://xn--bcher-kva.test/landing"],
    ["non-ASCII path and query", "https://target.test/страница?q=ü", "https://target.test/%D1%81%D1%82%D1%80%D0%B0%D0%BD%D0%B8%D1%86%D0%B0?q=%C3%BC", "https://target.test/%D1%81%D1%82%D1%80%D0%B0%D0%BD%D0%B8%D1%86%D0%B0?q=%C3%BC"],
    ["canonical https control", "https://target.test/landing", "https://target.test/landing", "https://target.test/landing"],
    ["http", "http://target.test/landing", "http://target.test/landing", "http://target.test/landing"],
    ["bare http origin", "http://target.test", "http://target.test/", "http://target.test/"],
  ])("completes VERIFY_PUBLIC for a stored %s target and records canonical evidence", async (_label, storedTargetUrl, observedHref, canonical) => {
    const { fixture, workRef, claimed, now, verify } = await persistedVerifyPublic(storedTargetUrl);

    const fact: any = await verify(observedHref);

    expect(fact).toMatchObject({ kind: "PUBLIC_VERIFICATION_COMPLETED", publicUrl: PUBLIC_URL, verificationEvidence: { targetUrl: canonical } });
    expect(fixture.db.placementEvidenceRows).toEqual([expect.objectContaining({
      id: fact.evidenceId, publicUrl: PUBLIC_URL, verificationStatus: "verified", matchedAssertions: expect.objectContaining({ targetUrl: canonical }),
    })]);
    await fixture.repository.settle(workRef, "worker_one", {
      schemaVersion: "fulfillment-worker-receipt/v1", workRef, generation: claimed.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(), fact,
    });
    expect(fixture.db.attempt).toMatchObject({ verifiedPublic: true, placementEvidenceId: fact.evidenceId });
  });

  it("keeps the scope check exact for path, query and scheme after canonical comparison", async () => {
    const cases: Array<[string, string, string]> = [
      ["https://target.test/landing", "https://target.test/other", "PUBLIC_VERIFICATION_SCOPE_MISMATCH"],
      ["https://target.test/landing", "https://target.test/landing/", "PUBLIC_VERIFICATION_SCOPE_MISMATCH"],
      ["https://target.test/landing?ref=1", "https://target.test/landing?ref=2", "PUBLIC_VERIFICATION_SCOPE_MISMATCH"],
      ["https://target.test/landing?a=1&b=2", "https://target.test/landing?b=2&a=1", "PUBLIC_VERIFICATION_SCOPE_MISMATCH"],
      ["https://target.test", "https://other.test/", "PUBLIC_VERIFICATION_SCOPE_MISMATCH"],
      ["http://target.test/landing", "https://target.test/landing", "PUBLIC_VERIFICATION_SCOPE_MISMATCH"],
      ["http://target.test", "https://target.test/", "PUBLIC_VERIFICATION_SCOPE_MISMATCH"],
    ];
    for (const [storedTargetUrl, reportedTargetUrl, code] of cases) {
      const { fixture, verify } = await persistedVerifyPublic(storedTargetUrl);
      // The worker reports a different target consistently: the verifier
      // accepts it in isolation, so only the durable scope check can refuse.
      await expect(verify(reportedTargetUrl, { targetUrl: reportedTargetUrl }), `${storedTargetUrl} vs ${reportedTargetUrl}`).rejects.toThrow(new RegExp(`^${code}$`, "u"));
      expect(fixture.db.placementEvidenceRows).toHaveLength(0);
    }
  });

  it("refuses an http report for an https stored target at the scope check, not as an unsupported scheme", async () => {
    const { fixture, verify } = await persistedVerifyPublic("https://target.test/landing");
    await expect(verify("http://target.test/landing", { targetUrl: "http://target.test/landing" })).rejects.toThrow(/^PUBLIC_VERIFICATION_SCOPE_MISMATCH$/u);
    expect(fixture.db.placementEvidenceRows).toHaveLength(0);
  });

  it("keeps rejecting wrong pages, insecure pages, credentials and anchors without recording evidence", async () => {
    const cases: Array<[string, string, Record<string, unknown>, RegExp]> = [
      ["https://target.test", "https://target.test/landing", {}, /^PUBLIC_VERIFIER_TARGET_MISMATCH$/u],
      ["https://target.test", "https://target.test/", { publicUrl: "https://site.test/public/two" }, /^PUBLIC_VERIFICATION_SCOPE_MISMATCH$/u],
      ["https://target.test", "https://target.test/", { publicUrl: "https://other.test/public/one" }, /^PUBLIC_VERIFIER_ORIGIN_MISMATCH$/u],
      ["https://target.test", "https://target.test/", { canonicalOrigin: "https://other.test", publicUrl: "https://other.test/public/one" }, /^PUBLIC_VERIFICATION_SCOPE_MISMATCH$/u],
      ["https://target.test", "https://target.test/", { publicUrl: "http://site.test/public/one" }, /^PUBLIC_VERIFIER_PUBLIC_URL$/u],
      ["https://target.test", "https://target.test/", { canonicalOrigin: "http://site.test" }, /^PUBLIC_VERIFIER_ORIGIN$/u],
      ["https://target.test", "https://user:secret@target.test/", {}, /^PUBLIC_VERIFIER_OBSERVED_TARGET$/u],
      ["https://target.test", "https://user:secret@target.test/", { targetUrl: "https://user:secret@target.test" }, /^PUBLIC_VERIFIER_TARGET$/u],
      ["http://target.test/landing", "http://user@target.test/landing", { targetUrl: "http://user@target.test/landing" }, /^PUBLIC_VERIFIER_TARGET$/u],
      ["https://target.test", "https://target.test/", { observedAnchor: "Different" }, /^PUBLIC_VERIFIER_ANCHOR_MISMATCH$/u],
      ["https://target.test/landing", "javascript:alert(1)", {}, /^PUBLIC_VERIFIER_OBSERVED_TARGET$/u],
      ["https://target.test/landing", "ftp://target.test/landing", {}, /^PUBLIC_VERIFIER_OBSERVED_TARGET$/u],
      ["https://target.test/landing", "/landing", {}, /^PUBLIC_VERIFIER_OBSERVED_TARGET$/u],
    ];
    for (const [storedTargetUrl, observedHref, overrides, code] of cases) {
      const { fixture, verify } = await persistedVerifyPublic(storedTargetUrl);
      await expect(verify(observedHref, overrides), `${storedTargetUrl} / ${observedHref} / ${JSON.stringify(overrides)}`).rejects.toThrow(code);
      expect(fixture.db.placementEvidenceRows).toHaveLength(0);
    }
  });

  it("compares a scheme-relative-path target absolutely and refuses the page-local link a base-resolving matcher would select", async () => {
    // Intake accepts "https:target.test/landing" (isValidUrl). The API boundary
    // parses targets without a base, so its canonical form is
    // https://target.test/landing. A matcher that resolves the target against
    // the public page reads https://site.test/public/target.test/landing
    // instead; that page-local link must never verify (liveness gap only).
    const pageLocal = new URL("https:target.test/landing", PUBLIC_URL).href;
    expect(pageLocal).toBe("https://site.test/public/target.test/landing");

    const refused = await persistedVerifyPublic("https:target.test/landing");
    await expect(refused.verify(pageLocal)).rejects.toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
    await expect(refused.verify(pageLocal, { targetUrl: pageLocal })).rejects.toThrow(/^PUBLIC_VERIFICATION_SCOPE_MISMATCH$/u);
    expect(refused.fixture.db.placementEvidenceRows).toHaveLength(0);

    const { fixture, verify } = await persistedVerifyPublic("https:target.test/landing");
    const fact: any = await verify("https://target.test/landing");
    expect(fact).toMatchObject({ kind: "PUBLIC_VERIFICATION_COMPLETED", verificationEvidence: { targetUrl: "https://target.test/landing" } });
    expect(fixture.db.placementEvidenceRows).toEqual([expect.objectContaining({ id: fact.evidenceId, matchedAssertions: expect.objectContaining({ targetUrl: "https://target.test/landing" }) })]);
  });

  /** Minimal durable lineage of one completed, verified, deterministic replay. */
  function verifiedReplayLineage(acceptedTargetUrl: string, evidence: ReturnType<PublicPlacementVerifier["verify"]>) {
    const contract = vnextSemanticContract();
    const base = passwordVocabularyState();
    const evidenceRef = base.evidence[0]!.ref;
    const control = (controlId: string, kind: "INPUT" | "BUTTON", semanticRole: "LOGIN_IDENTIFIER" | "PASSWORD" | "WEBSITE" | "PROFILE_SAVE" | "UNKNOWN") => ({
      ...base.controls[0]!, controlId, kind, ariaRole: kind === "INPUT" ? "textbox" as const : "button" as const, semanticRole,
      accessibleName: toSafeAccessibleName(controlId), required: kind === "INPUT", capabilities: [kind === "INPUT" ? "FILL" as const : "CLICK" as const],
    });
    const action = (actionId: string, controlId: string, tool: "FILL" | "CLICK", valueRef: "LOGIN_IDENTIFIER" | "PASSWORD" | "WEBSITE" | null, derivedIntent: "NON_MUTATING_CONTROL" | "LOGIN_SUBMIT" | "PLACEMENT_WRITE") => ({
      actionId, tool, controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: `${tool}:${derivedIntent}:${valueRef ?? "NONE"}`, derivedIntent, evidenceRefs: [evidenceRef],
    });
    const stateOf = (observationId: string, controls: StructuredPageState["controls"], actions: StructuredPageState["actions"]): StructuredPageState => {
      const body: Omit<StructuredPageState, "hashes"> = { ...base, observationId, controls, actions };
      return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    };
    const loginState = stateOf("observation-login",
      [control("login-identifier", "INPUT", "LOGIN_IDENTIFIER"), control("login-password", "INPUT", "PASSWORD"), control("login-submit", "BUTTON", "UNKNOWN")],
      [action("fill-login", "login-identifier", "FILL", "LOGIN_IDENTIFIER", "NON_MUTATING_CONTROL"), action("fill-password", "login-password", "FILL", "PASSWORD", "NON_MUTATING_CONTROL"), action("submit-login", "login-submit", "CLICK", null, "LOGIN_SUBMIT")]);
    const placementState = stateOf("observation-placement",
      [control("website", "INPUT", "WEBSITE"), control("save", "BUTTON", "PROFILE_SAVE")],
      [action("fill-website", "website", "FILL", "WEBSITE", "NON_MUTATING_CONTROL"), action("save-profile", "save", "CLICK", null, "PLACEMENT_WRITE")]);
    const mutations = [
      { id: "mutation-login", runId: "run-1", operation: "LOGIN_SUBMIT", mutationGeneration: 1, status: "SETTLED", observationId: loginState.observationId, reconciliationCode: "EFFECT_EXISTS" },
      { id: "mutation-placement", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 2, status: "SETTLED", observationId: placementState.observationId, reconciliationCode: "PLACEMENT_COMPLETED" },
    ];
    const adapterVersion = {
      id: "adapter-version-1", adapterId: "adapter-1", contract,
      adapter: { id: "adapter-1", type: "exact", status: "production" },
      bindings: [{ domain: "site.test", adapterId: "adapter-1", adapterVersionId: "adapter-version-1" }],
      vnextApproval: { revokedAt: null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId },
    };
    const run = { id: "run-1", version: 9, sourceLane: "VNEXT", status: "LIVE", currentStage: "settled", finishedAt: new Date("2026-08-17T12:40:00.000Z"),
      adapterId: "adapter-1", adapterVersionId: "adapter-version-1", intentId: "attempt-1", cohortId: "cohort-1", policyVersion: "placement-conveyor-policy-v1", siteId: "site-1" };
    const attempt = {
      id: "attempt-1", status: "TERMINAL", outcome: "VERIFIED_PUBLIC", route: "KNOWN", domain: "site.test", blockerDetail: null,
      verifiedPublic: true, placementWrites: 1, operatorInterventions: 0, placementEvidenceId: evidence.evidenceId, aiCalls: 0, leaseOwner: null, leaseExpiresAt: null,
      adapterVersionId: "adapter-version-1", adapterVersion,
      conveyor: { status: "COMPLETED", projectRunId: "project-run-1", targetLinkId: "target-1" },
    };
    const acceptedEvent = { id: "fulfillment-accepted", runId: "run-1", eventType: "FULFILLMENT_ACCEPTED", payload: {
      schemaVersion: "placement-fulfillment-durable/v1",
      intent: { siteId: "site-1", domain: "site.test", canonicalOrigin: "https://site.test", targetLink: { id: "target-1", url: acceptedTargetUrl, anchor: "Target", linkFormat: "anchor_html" } },
      state: { ref: "fulfillment-1" },
    } };
    const settlement = { payload: { workRef: "work-verify", fact: { kind: "PUBLIC_VERIFICATION_COMPLETED", publicUrl: evidence.publicUrl, evidenceId: evidence.evidenceId, verificationEvidence: evidence } } };
    const appended: any[] = [];
    const tx: any = {
      $executeRaw: vi.fn(async () => 1),
      user: { findUnique: vi.fn(async () => ({ id: "operator-1", role: "operator", isActive: true })) },
      platformRun: { findUnique: vi.fn(async () => run), update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
      placementConveyorAttempt: { findUnique: vi.fn(async () => attempt), updateMany: vi.fn(async () => ({ count: 1 })) },
      platformRunEvent: {
        findFirst: vi.fn(async ({ where }: any) => where.eventType === "FULFILLMENT_ACCEPTED" ? acceptedEvent
          : where.eventType === "STRUCTURED_PAGE_STATE" ? { payload: [loginState, placementState].find((state) => state.observationId === where.payload.equals) ?? null }
            : null),
        findMany: vi.fn(async ({ where }: any) => where.eventType === "FULFILLMENT_WORK_SETTLED" ? [settlement] : []),
        findUnique: vi.fn(async () => null),
        create: vi.fn(async ({ data }: any) => { appended.push(data); return data; }),
      },
      placementAttempt: { findMany: vi.fn(async () => [{ id: "placement-1", runId: "run-1", status: "PERSISTED", candidatePublicUrl: evidence.publicUrl, adapterVersionId: null, mutationIntentId: "mutation-placement" }]), updateMany: vi.fn(async () => ({ count: 1 })) },
      placementEvidence: { findMany: vi.fn(async () => [{ id: evidence.evidenceId, runId: "run-1", publicUrl: evidence.publicUrl, verificationStatus: "verified", verificationSource: "vnext_anonymous_browser", adapterVersionId: null }]), updateMany: vi.fn(async () => ({ count: 1 })) },
      placementMutationIntent: { findMany: vi.fn(async () => mutations) },
      budgetLedgerEntry: { count: vi.fn(async () => 0) },
      resourceLease: { count: vi.fn(async () => 0) },
      adapter: { update: vi.fn(async () => ({})) },
      adapterVersion: { update: vi.fn(async () => ({})) },
      auditEvent: { create: vi.fn(async ({ data }: any) => data) },
    };
    const repository = new PrismaPlacementFulfillmentRepository({ $transaction: async (work: (client: unknown) => Promise<unknown>) => work(tx) } as never, {} as never, {} as never, () => new Date("2026-08-17T13:00:00.000Z"));
    return { repository, appended };
  }

  function publicEvidence(targetUrl: string, observedHref: string) {
    return new PublicPlacementVerifier().verify({
      siteId: "site-1", canonicalOrigin: "https://site.test", publicUrl: PUBLIC_URL, targetUrl, observedHref, observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      checkedAt: "2026-08-17T12:30:00.000Z", context: anonymousContext,
    });
  }

  it.each([
    ["canonical https control", "https://target.test/landing", "https://target.test/landing"],
    ["bare https origin", "https://target.test", "https://target.test/"],
    ["upper-case host", "https://TARGET.test/landing", "https://target.test/landing"],
    ["explicit default port", "https://target.test:443/landing", "https://target.test/landing"],
    ["fragment", "https://target.test/landing#offer", "https://target.test/landing#offer"],
    ["IDN host", "https://bücher.test/landing", "https://xn--bcher-kva.test/landing"],
    ["non-ASCII path and query", "https://target.test/страница?q=ü", "https://target.test/%D1%81%D1%82%D1%80%D0%B0%D0%BD%D0%B8%D1%86%D0%B0?q=%C3%BC"],
    ["http", "http://target.test/landing", "http://target.test/landing"],
  ])("certifies a verified replay whose accepted target is a %s form of the evidence target", async (_label, acceptedTargetUrl, observedHref) => {
    const evidence = publicEvidence(acceptedTargetUrl, observedHref);
    const { repository, appended } = verifiedReplayLineage(acceptedTargetUrl, evidence);

    await expect(repository.reconcileVerifiedReplayCertification("run-1", "operator-1", "Repair durable replay lineage"))
      .resolves.toMatchObject({ state: "CERTIFIED", runId: "run-1", adapterVersionId: "adapter-version-1", evidenceId: evidence.evidenceId });
    expect(appended).toEqual([expect.objectContaining({ eventType: "ADAPTER_REPLAY_CERTIFIED" })]);
  });

  it("refuses replay certification when the accepted target differs from the evidence target", async () => {
    const cases: Array<[string, string]> = [
      ["https://target.test/other", "https://target.test/landing"],
      ["https://target.test/landing?ref=1", "https://target.test/landing?ref=2"],
      ["http://target.test/landing", "https://target.test/landing"],
      ["https://target.test", "https://target.test/landing"],
    ];
    for (const [acceptedTargetUrl, evidenceTargetUrl] of cases) {
      const { repository, appended } = verifiedReplayLineage(acceptedTargetUrl, publicEvidence(evidenceTargetUrl, evidenceTargetUrl));
      await expect(repository.reconcileVerifiedReplayCertification("run-1", "operator-1", "Repair durable replay lineage"), `${acceptedTargetUrl} vs ${evidenceTargetUrl}`)
        .rejects.toThrow(/^VERIFIED_REPLAY_CERTIFICATION_EVIDENCE_INVALID$/u);
      expect(appended).toHaveLength(0);
    }
  });

  // Post-fix negative control, not a baseline reproduction: at the frozen
  // baseline the https-only verifier could not produce (or, during
  // certification, re-verify) http evidence at all, so this comparison was
  // unreachable there. It pins that canonical comparison keeps the scheme and
  // never upgrades http evidence to satisfy an https accepted target.
  it("refuses replay certification of http evidence for an https accepted target", async () => {
    const { repository, appended } = verifiedReplayLineage("https://target.test/landing", publicEvidence("http://target.test/landing", "http://target.test/landing"));
    await expect(repository.reconcileVerifiedReplayCertification("run-1", "operator-1", "Repair durable replay lineage"))
      .rejects.toThrow(/^VERIFIED_REPLAY_CERTIFICATION_EVIDENCE_INVALID$/u);
    expect(appended).toHaveLength(0);
  });
});

async function placementDispatchFixture(fixture: ReturnType<typeof harness>, now: Date, mutationIntentRef: string, accountRequired = false) {
  if (accountRequired) {
    // F4: a USERNAME login needs a registration-provisioned credential, so this ordinary existing account logs in by EMAIL.
    fixture.db.attempt.conveyor.policy.existingAccountsByDomain = { "site.test": { credentialId: "credential-clean-login", loginIdentifierRef: "EMAIL" } };
    fixture.db.credentials.push({ id: "credential-clean-login", siteId: "site-1", secretRef: "synthetic-credential", status: "confirmed", confirmedAt: now,
      emailAccountId: "mailbox-clean-login", emailAccount: { id: "mailbox-clean-login", email: "user@site.test", status: "used", secretRef: "mail-secret" } });
  }
  await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
  const observeWorkRef = fixture.queue.effects[0]!;
  await fixture.repository.claim(observeWorkRef, "worker_one");
  let state = passwordVocabularyState();
  await fixture.repository.settle(observeWorkRef, "worker_one", {
    ...stoppedReceipt(observeWorkRef, 1, now),
    fact: { kind: "OBSERVATION_COMPLETED", pageState: state, accountRoute: accountRequired ? "EXISTING_ACCOUNT" : "ACCOUNTLESS",
      registrationPrefillReady: false, existingCredentialRef: accountRequired ? "credential-clean-login" : null },
  });
  if (accountRequired) {
    const loginWorkRef = fixture.queue.effects.at(-1)!;
    const loginClaim = await fixture.repository.claim(loginWorkRef, "worker_login");
    if (!("claim" in loginClaim)) throw new Error("expected clean login claim");
    const { hashes: _hashes, ...base } = state;
    const body: Omit<StructuredPageState, "hashes"> = { ...base, observationId: "observation-clean-login",
      session: { ...base.session, contextGeneration: 2, credentialPath: "EXISTING_ACCOUNT", mode: "AUTHENTICATED_READONLY", auth: "CLEAN_LOGIN_VERIFIED" } };
    state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    await fixture.repository.settle(loginWorkRef, "worker_login", {
      ...stoppedReceipt(loginWorkRef, loginClaim.claim.generation, now),
      fact: { kind: "CLEAN_LOGIN_COMPLETED", pageState: state, accountProofRef: "proof-clean-login", credentialRef: "credential-clean-login",
        authStateRef: "fulfillment_auth_clean_login", mutationIntentRef: null, freshContextGeneration: 2 },
    });
    expect(fixture.db.platformAccounts).toHaveLength(1);
    expect(fixture.db.platformAccounts[0]).toMatchObject({ runId: "run-1", cleanLoginPassed: true, siteAccountCredentialId: "credential-clean-login" });
  }
  const placeWorkRef = fixture.queue.effects.at(-1)!;
  const placeClaim = await fixture.repository.claim(placeWorkRef, "worker_two");
  if (!("claim" in placeClaim)) throw new Error("expected placement claim");
  // Admission binds every PLACEMENT_WRITE intent to the conveyor's target link (currentTargetRef).
  fixture.db.mutationIntents.push({
    id: mutationIntentRef, runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1", targetLinkId: "target-1",
    fulfillmentRef: placeClaim.claim.fulfillmentRef, operation: "PLACEMENT_WRITE", observationId: state.observationId,
    currentEvidenceHash: state.hashes.executionStateHash, status: "PREPARED", sourceLane: "VNEXT",
    mutationGeneration: 1, createdAt: now, dispatchedAt: null, dispatchReceiptRef: null,
    budgetReservationId: `budget-${mutationIntentRef}`, executionGrantId: `grant-${mutationIntentRef}`,
  });
  return { state, placeWorkRef, placeClaim };
}

function provenPlacementState(state: StructuredPageState): StructuredPageState {
  const { hashes: _hashes, ...body } = state;
  const proven = { ...body, progress: { ...state.progress, placementPersistence: "PROVEN" as const, materialTransition: true } };
  return { ...proven, hashes: computeStructuredPageStateHashes(proven, null) };
}

/** The same proven placement state, observed on another site or origin. */
function provenPlacementStateOn(state: StructuredPageState, site: Readonly<{ siteId?: string; canonicalHost?: string; origin?: string }>): StructuredPageState {
  const { hashes: _hashes, ...body } = provenPlacementState(state);
  const moved = { ...body, site: {
    ...body.site,
    ...(site.siteId ? { siteId: site.siteId } : {}),
    ...(site.canonicalHost ? { canonicalHost: site.canonicalHost } : {}),
    location: { ...body.site.location, ...(site.origin ? { origin: site.origin } : {}) },
  } };
  return { ...moved, hashes: computeStructuredPageStateHashes(moved, null) };
}

/** P2-7: a placement write whose dispatch was uncertain (no placement row), with its read-only reconciliation claimed.
 * `reconcile` settles an EFFECT_EXISTS receipt for it; a test overrides one field to vary it. */
async function uncertainPlacementReconcileFixture(dispatchedPublicUrl: string | null, accountRequired = false) {
  const now = new Date("2026-08-17T12:00:00.000Z");
  const fixture = harness(() => now);
  const mutationIntentRef = "mutation-uncertain-dispatch";
  const { state, placeWorkRef, placeClaim } = await placementDispatchFixture(fixture, now, mutationIntentRef, accountRequired);
  await fixture.repository.settle(placeWorkRef, "worker_two", {
    schemaVersion: "fulfillment-worker-receipt/v1", workRef: placeWorkRef, generation: placeClaim.claim.generation,
    startedAt: now.toISOString(), finishedAt: now.toISOString(),
    fact: {
      kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE", pageState: state, mutationIntentRef,
      credentialRef: null, mailboxLeaseRef: null, publicUrl: dispatchedPublicUrl, authStateRef: null,
    },
  });
  expect(fixture.db.mutationIntents[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN" });
  expect(fixture.db.placementAttempts).toHaveLength(0);
  const reconcileRequest = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
  expect(reconcileRequest.payload.work.kind).toBe("RECONCILE");
  const reconcileClaim = await fixture.repository.claim(reconcileRequest.id, "worker_three");
  if (!("claim" in reconcileClaim)) throw new Error("expected reconciliation claim");
  const reconcile = (overrides: Record<string, unknown>, generation = reconcileClaim.claim.generation) => fixture.repository.settle(reconcileRequest.id, "worker_three", {
    schemaVersion: "fulfillment-worker-receipt/v1", workRef: reconcileRequest.id, generation,
    startedAt: now.toISOString(), finishedAt: now.toISOString(),
    fact: {
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS",
      pageState: provenPlacementState(state), publicUrl: "https://site.test/u/member", ...overrides,
    } as never,
  });
  return { fixture, now, state, reconcileRequest, reconcileClaim, reconcile };
}

function stoppedReceipt(workRef: string, generation: number, now: Date): FulfillmentWorkerReceipt {
  return {
    schemaVersion: "fulfillment-worker-receipt/v1",
    workRef,
    generation,
    startedAt: now.toISOString(),
    finishedAt: now.toISOString(),
    fact: { kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "fixture-complete" },
  };
}

/** A transaction PostgreSQL rolled back, as Prisma reports it (P2034). */
function rolledBackConflict() {
  return Object.assign(new Error("Transaction failed due to a write conflict or a deadlock. Please retry your transaction"), { code: "P2034", meta: {} });
}

/** A clock that only waits and attempts advance: every attempt takes `attemptMs`, every wait its own length. */
function retryTimeline(attemptMs: number) {
  let now = 50_000;
  const start = now;
  return {
    clock: () => now,
    sleep: async (ms: number) => { now += ms; },
    attempt: <T>(outcome: () => T) => async () => { now += attemptMs; return outcome(); },
    elapsed: () => now - start,
  };
}

/** The worker's synthesized magic-link action for an issued artifact, on a fresh observation of the pending page. */
function magicLinkVerificationState(artifactId: string): StructuredPageState {
  const identity = mailboxMagicLinkVerificationIdentity(artifactId);
  const { hashes: _hashes, ...base } = passwordVocabularyState();
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base, observationId: "observation-verify-link", stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    site: { ...base.site, location: { ...base.site.location, path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN" } },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [],
    actions: [{ actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef, navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: MAILBOX_MAGIC_LINK_NAVIGATION_PATH, pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true }, valueRef: null, semanticFamily: MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef] }],
    progress: { ...base.progress, businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", registrationSubmitOutcome: "VERIFICATION" },
    evidence: [{ ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
}

/** A login form whose submit button is the one LOGIN_SUBMIT action: an operation other than e-mail verification. */
function loginSubmitState(): StructuredPageState {
  const { hashes: _hashes, ...base } = passwordVocabularyState();
  const evidenceRef = base.evidence[0]!.ref;
  const button = { ...base.controls[0]!, controlId: "login-button", kind: "BUTTON" as const, ariaRole: "button" as const, accessibleName: toSafeAccessibleName("Log in"), semanticRole: "UNKNOWN" as const, required: false, completion: "UNKNOWN" as const, capabilities: ["CLICK" as const] };
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base, observationId: "observation-login", stage: "LOGGING_IN",
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "VERIFIED" },
    controls: [button],
    actions: [{ actionId: "login-submit", tool: "CLICK", controlId: "login-button", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "login-submit", derivedIntent: "LOGIN_SUBMIT", evidenceRefs: [evidenceRef] }],
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
}

function passwordVocabularyState(): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const hash = `sha256:${"a".repeat(64)}` as const;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "observation-password-vocabulary",
    capturedAt: "2026-08-17T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https", origin: "https://site.test", path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    stage: "OBSERVING",
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [],
    controls: [{
      controlId: "password-control", surfaceId: null, kind: "INPUT", ariaRole: "textbox", accessibleName: toSafeAccessibleName("Password"),
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "PASSWORD", labelHash: hash, required: true, disabled: false, completion: "EMPTY", capabilities: ["FILL"], validation: [],
    }],
    actions: [{
      actionId: "fill-confirmation", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null,
      valueRef: "PASSWORD_CONFIRMATION", semanticFamily: "registration-password", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef],
    }],
    blockers: [],
    progress: { businessCheckpoint: "OBSERVING", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: hash }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationNavigationState(): StructuredPageState {
  const base = passwordVocabularyState();
  const evidenceRef = base.evidence[0]!.ref;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    observationId: "observation-registration-navigation",
    site: { ...base.site, location: { ...base.site.location, path: "/", pathClass: "ROOT" } },
    page: { ...base.page, kind: "UNKNOWN" },
    controls: [],
    actions: [{
      actionId: "navigate-register", tool: "NAVIGATE", controlId: null, navigationRef: evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Create account")!, path: "/register", pathClass: "REGISTER", sameOrigin: true },
      valueRef: null, semanticFamily: "NAVIGATION:REGISTER", derivedIntent: "NAVIGATION", evidenceRefs: [evidenceRef],
    }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationPrefillState(observationId: string, contextGeneration: number, frameworkHints: string[]): StructuredPageState {
  const base = passwordVocabularyState();
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "registration-form";
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    observationId,
    stage: "REGISTERING",
    page: { kind: "REGISTRATION", frameworkHints, dialogs: [] },
    session: { ...base.session, contextGeneration },
    surfaces: [{
      surfaceId, role: "REGISTRATION", formFingerprint: `sha256:${"b".repeat(64)}`,
      method: "POST", actionPath: "/register", active: true, blockers: [],
      readiness: { required: 2, satisfied: 0, blocking: 2, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] },
    }],
    controls: [
      { ...base.controls[0]!, controlId: "username-control", surfaceId, semanticRole: "USERNAME", accessibleName: toSafeAccessibleName("Username") },
      { ...base.controls[0]!, controlId: "password-control", surfaceId, semanticRole: "PASSWORD", accessibleName: toSafeAccessibleName("Password") },
      { ...base.controls[0]!, controlId: "submit-control", surfaceId, kind: "BUTTON", semanticRole: "UNKNOWN", required: false, capabilities: ["CLICK"] },
    ],
    actions: [
      { actionId: "fill-username", tool: "FILL", controlId: "username-control", navigationRef: null, navigation: null, valueRef: "USERNAME", semanticFamily: "FILL:USERNAME", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] },
      { actionId: "fill-password", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FILL:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] },
      { actionId: "submit-registration", tool: "CLICK", controlId: "submit-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:REGISTRATION", derivedIntent: "REGISTRATION_SUBMIT", evidenceRefs: [evidenceRef] },
    ],
    progress: { ...base.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY", materialTransition: true },
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function replayBindingState(reordered: boolean): StructuredPageState {
  const base = passwordVocabularyState();
  const emailEvidence = { ref: `ev:${"1".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"2".repeat(64)}` as const };
  const passwordEvidence = { ref: `ev:${"3".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"4".repeat(64)}` as const };
  const boundEmailEvidence = reordered ? { ...emailEvidence, ref: `ev:${"8".repeat(64)}` as const } : emailEvidence;
  const boundPasswordEvidence = reordered ? { ...passwordEvidence, ref: `ev:${"7".repeat(64)}` as const } : passwordEvidence;
  const prefix = reordered ? "current" : "source";
  const registration = {
    surfaceId: `${prefix}-surface-registration`, role: "REGISTRATION" as const, formFingerprint: `sha256:${"5".repeat(64)}` as const,
    method: "POST" as const, actionPath: "/register", active: true, blockers: [], readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true },
    commit: { kind: "NATIVE_FORM" as const, method: "POST" as const, sameOrigin: true as const, current: true as const, evidenceRefs: [boundEmailEvidence.ref] },
  };
  const secondary = {
    surfaceId: `${prefix}-surface-secondary`, role: "LOGIN" as const, formFingerprint: `sha256:${"6".repeat(64)}` as const,
    method: "POST" as const, actionPath: "/login", active: true, blockers: [], readiness: { required: 1, satisfied: 0, blocking: 0, commitAvailable: true },
    commit: { kind: "NATIVE_FORM" as const, method: "POST" as const, sameOrigin: true as const, current: true as const, evidenceRefs: [boundPasswordEvidence.ref] },
  };
  const control = (role: "EMAIL" | "PASSWORD", evidence: StructuredPageState["evidence"][number]) => ({
    controlId: `${prefix}-control-${role.toLowerCase()}`, surfaceId: registration.surfaceId, kind: "INPUT" as const, ariaRole: "textbox" as const,
    accessibleName: toSafeAccessibleName(role === "EMAIL" ? "Email" : "Password"), ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole: role, labelHash: evidence.digest, required: true, disabled: false, completion: "EMPTY" as const, capabilities: ["FILL" as const], validation: [],
  });
  const email = control("EMAIL", boundEmailEvidence);
  const password = control("PASSWORD", boundPasswordEvidence);
  const action = (role: "EMAIL" | "PASSWORD", controlId: string, evidence: StructuredPageState["evidence"][number]) => ({
    actionId: `${prefix}-action-${role.toLowerCase()}`, tool: "FILL" as const, controlId, navigationRef: null, navigation: null,
    valueRef: role, semanticFamily: `registration-${role.toLowerCase()}`, derivedIntent: "NON_MUTATING_CONTROL" as const, evidenceRefs: [evidence.ref],
  });
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base, observationId: `${prefix}-observation`, stage: "REGISTERING", surfaces: reordered ? [secondary, registration] : [registration, secondary],
    controls: reordered ? [password, email] : [email, password], actions: reordered ? [action("PASSWORD", password.controlId, boundPasswordEvidence), action("EMAIL", email.controlId, boundEmailEvidence)] : [action("EMAIL", email.controlId, boundEmailEvidence), action("PASSWORD", password.controlId, boundPasswordEvidence)],
    evidence: reordered ? [boundPasswordEvidence, boundEmailEvidence] : [boundEmailEvidence, boundPasswordEvidence],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function captchaState(observationId: string, path = "/register"): StructuredPageState {
  const base = passwordVocabularyState();
  const evidence = base.evidence[0]!;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    observationId,
    site: { ...base.site, location: { ...base.site.location, path } },
    blockers: [{ code: "CAPTCHA", scope: "PAGE", evidenceRefs: [evidence.ref] }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function harness(
  clock: () => Date = () => new Date("2026-08-17T12:00:00.000Z"),
  browser: { enabled: boolean } = { enabled: true },
  releaseSha = "d".repeat(40),
  budgets?: { reserveTx: (...args: any[]) => Promise<any>; commitTx: (...args: any[]) => Promise<any>; releaseTx?: (...args: any[]) => Promise<any> },
  scopedAuthorityId?: string,
  configValues: Record<string, string | undefined> = {},
) {
  const db = new FakePrisma();
  const workerCandidateCanaryScope = scopedAuthorityId ? {
    authorityId: scopedAuthorityId,
    expiresAtEpochSeconds: Math.floor(clock().getTime() / 1_000) + 1_800,
  } : undefined;
  const queue = {
    effects: [] as string[],
    conveyorEffects: [] as string[],
    fail: false,
    addFulfillmentWorkJob: vi.fn(async (workRef: string) => {
      if (queue.fail) throw new Error("fixture queue failure");
      if (!queue.effects.includes(workRef)) queue.effects.push(workRef);
    }),
    addPlacementConveyorJob: vi.fn(async (conveyorId: string, attemptId: string) => {
      const effect = `${conveyorId}:${attemptId}`;
      if (!queue.conveyorEffects.includes(effect)) queue.conveyorEffects.push(effect);
    }),
  };
  const repository = new PrismaPlacementFulfillmentRepository(
    db as never,
    queue as never,
    { enabled: (flag: string) => flag === "BROWSER_EXECUTION_ENABLED"
      ? browser.enabled
      : flag === "VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED" } as never,
    clock,
    { get: (key: string) => configValues[key] ?? (key === "VERIFLOW_BUILD_SHA"
      ? releaseSha
      : key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_ID"
        ? scopedAuthorityId
        : key === "VNEXT_CANDIDATE_CANARY_AUTHORITY_EXPIRES_AT_EPOCH_SECONDS" && scopedAuthorityId
          ? String(workerCandidateCanaryScope!.expiresAtEpochSeconds)
          : key === "CAPMONSTER_API_KEY"
            ? "configured"
            : undefined) } as never,
    budgets as never,
  );
  return { db, queue, repository, workerCandidateCanaryScope };
}

function enableKnownCaptchaRoute(fixture: ReturnType<typeof harness>) {
  const contract = vnextSemanticContract();
  Object.assign(fixture.db.attempt, {
    route: "KNOWN",
    blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
    adapterVersionId: "version-captcha",
    adapterVersion: {
      id: "version-captcha",
      adapterId: "adapter-captcha",
      contract,
      adapter: { id: "adapter-captcha", type: "exact", status: "production" },
      bindings: [{ domain: "site.test", adapterId: "adapter-captcha", adapterVersionId: "version-captcha" }],
      vnextApproval: {
        revokedAt: null,
        domain: contract.exactDomain,
        contractHash: contract.contractHash,
        candidateRef: contract.candidateRef,
        publicEvidenceId: contract.publicEvidenceId,
      },
    },
    vnextCandidateCanaryAuthority: null,
  });
}

function readyProviderCostForecast(maxCaptchaSolves = 0, captchaProvider: "capmonster" | "capguru" | "rucaptcha" = "capmonster") {
  return forecastProjectRouteCost({
    executorKind: "SEMANTIC_BROWSER", accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: false,
    requiresProxy: false, maxCaptchaSolves, captchaProvider: maxCaptchaSolves ? captchaProvider : null,
  }, { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID"
    ? "true"
    : key === "VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD"
      ? ".03"
      : key === (captchaProvider === "rucaptcha" ? "RUCAPTCHA_API_KEY" : captchaProvider === "capguru" ? "CAPGURU_API_KEY" : "CAPMONSTER_API_KEY")
        ? "configured"
        : undefined });
}

function captchaBudgets() {
  return {
    reserveTx: vi.fn(async () => ({ status: "RESERVED", reservationDisposition: "CREATED" })),
    commitTx: vi.fn(async () => ({ status: "COMMITTED", reservationDisposition: "REPLAY" })),
    releaseTx: vi.fn(async () => ({ status: "RELEASED", reservationDisposition: "REPLAY" })),
  };
}

type TestCaptchaArtifactKind = "turnstile" | "recaptcha_v3" | "image_grid_click" | "image_to_text" | "visual_click_coordinates";

function captchaArtifact(
  artifactKind: TestCaptchaArtifactKind,
  bindingHash: `sha256:${string}` = `sha256:${"f".repeat(64)}`,
  enterprise = false,
  taskTextHash: `sha256:${string}` = `sha256:${"e".repeat(64)}`,
  gridSize = "3x3",
  apiDomain?: "google.com" | "recaptcha.net",
) {
  const [rows, columns] = gridSize.split("x").map(Number);
  const render = artifactKind === "image_grid_click" ? "grid"
    : artifactKind === "image_to_text" ? "image"
      : artifactKind === "visual_click_coordinates" ? "coordinates"
        : "token";
  const imageCount = render === "grid" ? rows! * columns! : render === "image" || render === "coordinates" ? 1 : 0;
  return {
    schemaVersion: "captcha-challenge-artifact/v1" as const,
    artifactKind,
    ...(enterprise ? { enterprise: true as const } : {}),
    ...(apiDomain ? { apiDomain } : {}),
    bindingHash,
    snapshot: {
      schemaVersion: "captcha-challenge-snapshot/v1" as const,
      challengeHash: `sha256:${"d".repeat(64)}` as const,
      realm: "main" as const,
      render,
      imageCount,
      ...(render === "grid" ? { rows, columns, taskTextHash } : {}),
      ...(render === "coordinates" ? { width: 120, height: 80, taskTextHash } : {}),
    },
  };
}

async function authorizeCaptchaFromArtifact(
  fixture: ReturnType<typeof harness>,
  workRef: string,
  workerId: string,
  pageState: StructuredPageState,
  artifactKind: TestCaptchaArtifactKind,
  bindingHash?: `sha256:${string}`,
  enterprise = false,
  taskTextHash?: `sha256:${string}`,
  gridSize?: string,
  apiDomain?: "google.com" | "recaptcha.net",
) {
  const reveal = await fixture.repository.authorizeCaptchaReveal(workRef, workerId, pageState);
  if (reveal.dispatch === "RECONCILIATION_REQUIRED") throw new Error("CAPTCHA_RECONCILIATION_REQUIRED");
  if (reveal.dispatch === "BUDGET_EXHAUSTED") throw new Error("CAPTCHA_BUDGET_EXHAUSTED");
  const settled = reveal.dispatch === "ARTIFACT_READY"
    ? reveal
    : await fixture.repository.settleCaptchaReveal(workRef, workerId, {
      revealRef: reveal.revealRef,
      outcome: "ARTIFACT_READY",
      artifact: captchaArtifact(artifactKind, bindingHash, enterprise, taskTextHash, gridSize, apiDomain),
    });
  if (!settled.artifactRef) throw new Error("expected CAPTCHA artifact ref");
  return fixture.repository.authorizeCaptcha(workRef, { workerId, pageState, artifactRef: settled.artifactRef });
}

async function recordCaptchaTaskCreated(
  fixture: ReturnType<typeof harness>,
  workRef: string,
  workerId: string,
  authorization: { authorizationRef: string; provider: string },
  taskId: string,
) {
  await fixture.repository.recordCaptchaProgress(workRef, workerId, {
    authorizationRef: authorization.authorizationRef,
    provider: authorization.provider,
    phase: "TASK_DISPATCH_STARTED",
    dispatchState: "AMBIGUOUS",
  });
  await fixture.repository.recordCaptchaProgress(workRef, workerId, {
    authorizationRef: authorization.authorizationRef,
    provider: authorization.provider,
    phase: "TASK_CREATED",
    dispatchState: "CONFIRMED",
    taskId,
  });
}

function bindCandidateAuthority(fixture: ReturnType<typeof harness>) {
  const authority: any = {
    id: "authority-1", attemptId: "attempt-1", siteId: "site-1", targetLinkId: "target-1",
    status: "RUNNING", outcome: null, ambiguous: false, settledAt: null,
  };
  fixture.db.attempt.vnextCandidateCanaryAuthority = authority;
  fixture.db.vNextCandidateCanaryAuthority = {
    findUnique: async ({ where }: any) => where.attemptId === authority.attemptId || where.id === authority.id ? authority : null,
    updateMany: async ({ where, data }: any) => {
      const allowed = !where.id || where.id === authority.id;
      const attemptMatches = !where.attemptId || where.attemptId === authority.attemptId;
      const statusMatches = !where.status || (where.status.in ? where.status.in.includes(authority.status) : where.status === authority.status);
      if (!allowed || !attemptMatches || !statusMatches) return { count: 0 };
      Object.assign(authority, data);
      return { count: 1 };
    },
  };
  return authority;
}

async function prepareTerminalReconciliation(fixture: ReturnType<typeof harness>, now: Date) {
  await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
  const workRef = fixture.queue.effects[0]!;
  await fixture.repository.claim(workRef, "worker_one");
  const request = fixture.db.events.find((event) => event.id === workRef)!;
  request.payload.work.kind = "RECONCILE";
  Object.assign(fixture.db.run, { status: "PLACEMENT_SUBMITTED", currentStage: "reconcile", finishedAt: null });
  const project = { id: "project-1", status: "manual_review" };
  const projectRun = { id: "project-run-1", projectId: project.id, status: "manual_review", project };
  Object.assign(fixture.db.attempt, {
    status: "TERMINAL", stage: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "CANONICAL_BROWSER_RUNTIME_NOT_READY:worker",
    placementWrites: 1, verifiedPublic: false, placementEvidenceId: null, leaseOwner: null, leaseExpiresAt: null, finishedAt: now,
    vnextCandidateCanaryAuthority: { id: "authority-1", attemptId: "attempt-1", status: "FAILED", outcome: "INTERNAL_ERROR", ambiguous: false },
  });
  Object.assign(fixture.db.attempt.conveyor, { status: "COMPLETED", finishedAt: now, projectRun });
  fixture.db.mutationIntents.push({
    id: "mutation-1", runId: "run-1", operation: "PLACEMENT_WRITE", mutationGeneration: 1,
    status: "SETTLED", reconciliationCode: "PLACEMENT_COMPLETED", dispatchedAt: now,
    dispatchReceiptRef: "dispatch-1", settlementReceiptRef: "settlement-1",
  });
  fixture.db.placementAttempts.push({
    id: "placement-1", runId: "run-1", mutationIntentId: "mutation-1", sourceLane: "VNEXT",
    status: "RECONCILIATION_REQUIRED", candidatePublicUrl: "https://site.test/public/one",
  });
  return workRef;
}

function fixtureSettledEventId(workRef: string) {
  return `fulfillment_settled_${createHash("sha256").update(JSON.stringify(workRef)).digest("hex").slice(0, 48)}`;
}

function fixtureReauthorizationEventId(workRef: string) {
  return `fulfillment_reconciliation_reauthorized_${createHash("sha256").update(JSON.stringify(workRef)).digest("hex").slice(0, 48)}`;
}

function vnextSemanticContract(candidateRef = "candidate:one", publicEvidenceId = "evidence:one", includeRegistration = false) {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1",
    exactDomain: "site.test",
    accountRoute: "ACCOUNT_REQUIRED",
    executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef,
    publicEvidenceId,
    entrypoints: { ...(includeRegistration ? { register: "https://site.test/register" } : {}), login: "https://site.test/login", placement: "https://site.test/profile" },
    routes: {
      ...(includeRegistration ? { REGISTRATION: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "registration-email" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "registration-password" },
        { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "registration-submit" },
      ] as const } : {}),
      LOGIN: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" },
        { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" },
      ],
      PLACEMENT: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
        { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" },
      ],
    },
  } as const;
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

function vnextAccountlessCandidateContract() {
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1" as const,
    exactDomain: "site.test",
    state: "STATIC_VALIDATED" as const,
    routability: "UNKNOWN" as const,
    certification: "NOT_ELIGIBLE" as const,
    accountRoute: "ACCOUNTLESS" as const,
    source: {
      acceptedEvidenceManifestId: "manifest-selected",
      manifestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-selected", packageHash: "d".repeat(64) }],
      promptVersion: "accepted-evidence-vnext-candidate-v13" as const,
      attemptOrdinal: 1,
    },
    entrypoints: { placement: "https://site.test/profile" },
    routes: { PLACEMENT: [
      { tool: "FILL" as const, derivedIntent: "NON_MUTATING_CONTROL" as const, valueRef: "WEBSITE" as const, semanticFamily: "FIELD:WEBSITE", evidenceReferenceId: "ref-website" },
      { tool: "CLICK" as const, derivedIntent: "PLACEMENT_WRITE" as const, valueRef: null, semanticFamily: "COMMIT:PLACEMENT", evidenceReferenceId: "ref-placement-submit" },
    ] },
    unresolvedStages: ["PUBLIC_VERIFICATION" as const],
    proof: { accountProven: false as const, placementPersisted: false as const, publicEvidenceId: null },
    repair: { used: 0 as const, max: 1 as const },
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  return { ...body, candidateRef, candidateHash };
}

function vnextFreshRegistrationCandidateContract() {
  const action = (tool: "NAVIGATE" | "FILL" | "CLICK", derivedIntent: "NAVIGATION" | "NON_MUTATING_CONTROL" | "LOGIN_SUBMIT" | "REGISTRATION_SUBMIT" | "PLACEMENT_WRITE", valueRef: "EMAIL" | "PASSWORD" | "WEBSITE" | null, semanticFamily: string, evidenceReferenceId: string) => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1" as const,
    exactDomain: "site.test",
    state: "STATIC_VALIDATED" as const,
    routability: "UNKNOWN" as const,
    certification: "NOT_ELIGIBLE" as const,
    accountRoute: "ACCOUNT_REQUIRED" as const,
    source: {
      acceptedEvidenceManifestId: "manifest-fresh",
      manifestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-fresh", packageHash: "d".repeat(64) }],
      promptVersion: "accepted-evidence-vnext-candidate-v1" as const,
      attemptOrdinal: 1,
    },
    entrypoints: { register: "https://site.test/register", login: "https://site.test/login", placement: "https://site.test/profile" },
    routes: {
      REGISTRATION: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTRATION", "ref-register"),
        action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-register-email"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-register-password"),
        action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION", "ref-register-submit"),
      ],
      LOGIN: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN", "ref-login"),
        action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-login-email"),
        action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-login-password"),
        action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN", "ref-login-submit"),
      ],
      PLACEMENT: [
        action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:PLACEMENT", "ref-placement"),
        action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE", "ref-website"),
        action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT", "ref-placement-submit"),
      ],
    },
    unresolvedStages: ["PUBLIC_VERIFICATION" as const],
    proof: { accountProven: false as const, placementPersisted: false as const, publicEvidenceId: null },
    repair: { used: 0 as const, max: 1 as const },
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  return { ...body, candidateRef, candidateHash };
}

function vnextStagedLoginCandidateContract() {
  const original = vnextFreshRegistrationCandidateContract();
  const body = {
    schemaVersion: original.schemaVersion,
    exactDomain: original.exactDomain,
    state: original.state,
    routability: original.routability,
    certification: original.certification,
    planningMode: "STAGED" as const,
    accountRoute: original.accountRoute,
    source: original.source,
    entrypoints: { login: original.entrypoints.login },
    routes: { LOGIN: original.routes.LOGIN },
    unresolvedStages: ["PLACEMENT" as const, "PUBLIC_VERIFICATION" as const],
    proof: original.proof,
    repair: original.repair,
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  return { ...body, candidateRef, candidateHash };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function captchaEventDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 48);
}

function canonicalLocaleJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalLocaleJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value as Record<string, unknown>).sort((left, right) => left.localeCompare(right)).map((key) => `${JSON.stringify(key)}:${canonicalLocaleJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

class FakePrisma {
  events: any[] = [];
  budgetEntries: any[] = [];
  mutationIntents: any[] = [];
  placementAttempts: any[] = [];
  placementEvidenceRows: any[] = [];
  resourceLeases: any[] = [];
  credentials: any[] = [];
  platformAccounts: any[] = [];
  registrationMailboxLeases: any[] = [];
  registrationMailReservations: any[] = [];
  failCreateMany = false;
  vNextCandidateCanaryAuthority: any = { findUnique: async () => null };
  job = { findFirst: async () => null };
  user = { findUnique: async () => ({ id: "operator-1", role: "operator", isActive: true }) };
  auditEvent = { create: async ({ data }: any) => data };
  run = {
    id: "run-1", version: 0, status: "DISCOVERED", sourceLane: "VNEXT", intentId: "attempt-1", cohortId: "cohort-1",
    policyVersion: "placement-conveyor-policy-v1", siteId: "site-1", candidateId: "candidate-1", entityId: "target-1",
    budgetMaxUsd: 1, idempotencyKey: "placement-conveyor:attempt-1", finishedAt: null,
  };
  attempt: any = {
    id: "attempt-1", conveyorId: "cohort-1", platformRunId: "run-1", status: "RUNNING", leaseOwner: "conveyor-owner", leaseGeneration: 1, attemptNumber: 1,
    outcome: null, blockerCode: null, placementWrites: 0, verifiedPublic: false, placementEvidenceId: null, operatorInterventions: 0, adapterVersionId: null,
    startedAt: new Date("2026-08-17T12:00:00.000Z"),
    leaseExpiresAt: new Date("2026-08-17T13:00:00.000Z"),
    siteId: "site-1", domain: "site.test", inputIndex: 0, site: { id: "site-1", domain: "site.test" },
    conveyor: {
      id: "cohort-1", status: "RUNNING", createdByUserId: "user-1", targetLinkId: "target-1", projectRunId: "project-run-1",
      targetLink: { id: "target-1", url: "https://target.test/", anchor: "Target", linkFormat: "anchor_html" },
      policy: {
        executionScope: "FULL_FLOW", allowedEffects: "LIVE", globalAiBudgetUsd: 1, existingAccountsByDomain: {},
        providerCostForecast: readyProviderCostForecast(),
      },
    },
  };
  nextAttempt: any = null;
  /** Rows that already exist on the conveyor besides `attempt`/`nextAttempt`. Only `count` sees them, which is exactly
   *  what a test needs to drive the transactional cap guard without disturbing the settlement path. */
  extraAttempts: any[] = [];
  private serial: Promise<void> = Promise.resolve();

  platformRunEvent: any;

  constructor() {
    this.platformRunEvent = {
      findUnique: async ({ where }: any) => this.events.find((event) => event.id === where.id) ?? null,
      findFirst: async ({ where }: any) => this.filteredEvents(where).sort((a, b) => b.sequence - a.sequence)[0] ?? null,
      findMany: async ({ where, take, skip = 0 }: any) => this.filteredEvents(where).slice(skip, skip + (take ?? Infinity)),
      count: async ({ where }: any) => this.filteredEvents(where).length,
      createMany: async ({ data }: any) => {
        if (this.failCreateMany) throw new Error("fixture createMany failure");
        for (const row of data) this.insert(row);
        return { count: data.length };
      },
      create: async ({ data }: any) => { this.insert(data); return data; },
    };
  }

  platformRun = {
    findMany: async ({ where }: any) => this.run.intentId === where.intentId && this.run.sourceLane === where.sourceLane ? [structuredClone(this.run)] : [],
    findUnique: async ({ where }: any) => this.run.id === where.id ? structuredClone(this.run) : null,
    updateMany: async ({ where, data }: any) => {
      if (where.id !== this.run.id || where.version !== this.run.version) return { count: 0 };
      this.run.version += data.version?.increment ?? 0;
      if (data.currentStage) (this.run as any).currentStage = data.currentStage;
      if (data.status) this.run.status = data.status;
      if ("finishedAt" in data) this.run.finishedAt = data.finishedAt;
      return { count: 1 };
    },
  };
  placementConveyorAttempt = {
    findUnique: async ({ where }: any) => where.platformRunId === this.run.id || where.id === this.attempt.id ? this.attempt : null,
    findFirst: async ({ where }: any) => {
      const rows = [this.attempt, this.nextAttempt].filter(Boolean);
      return rows.find((attempt) => (!where.conveyorId || attempt.conveyorId === where.conveyorId) && (!where.status || attempt.status === where.status)) ?? null;
    },
    findMany: async ({ where, take }: any) => {
      const rows = [this.attempt, this.nextAttempt].filter(Boolean).filter((attempt) => {
        if (where.siteId && attempt.siteId !== where.siteId) return false;
        if (where.status && attempt.status !== where.status) return false;
        if (where.platformRunId?.not === null && !attempt.platformRunId) return false;
        if (where.NOT?.platformRunId && attempt.platformRunId === where.NOT.platformRunId) return false;
        if (where.conveyor?.status && attempt.conveyor.status !== where.conveyor.status) return false;
        return true;
      });
      return rows.slice(0, take ?? rows.length);
    },
    count: async ({ where }: any) => [this.attempt, this.nextAttempt, ...this.extraAttempts].filter(Boolean).filter((attempt: any) =>
      (!where.conveyorId || attempt.conveyorId === where.conveyorId) && (!where.status || attempt.status === where.status)
      && (where.inputIndex === undefined || attempt.inputIndex === where.inputIndex)
    ).length,
    updateMany: async ({ where, data }: any) => {
      if (where.id && where.id !== this.attempt.id || where.platformRunId && where.platformRunId !== this.attempt.platformRunId
        || where.status && where.status !== this.attempt.status || where.leaseOwner && where.leaseOwner !== this.attempt.leaseOwner
        || where.leaseGeneration !== undefined && where.leaseGeneration !== this.attempt.leaseGeneration
        || where.leaseExpiresAt instanceof Date && where.leaseExpiresAt.getTime() !== this.attempt.leaseExpiresAt?.getTime()) return { count: 0 };
      Object.assign(this.attempt, data);
      return { count: 1 };
    },
    update: async ({ data }: any) => Object.assign(this.attempt, data),
    create: async ({ data }: any) => { this.nextAttempt = { ...data, platformRunId: null, conveyor: this.attempt.conveyor }; return this.nextAttempt; },
  };
  placementConveyor = {
    findUnique: async ({ where }: any) => where.id === this.attempt.conveyor.id ? this.attempt.conveyor : null,
    update: async ({ data }: any) => Object.assign(this.attempt.conveyor, data),
  };
  projectRun = { update: async ({ data }: any) => Object.assign(this.attempt.conveyor.projectRun, data) };
  project = { update: async ({ data }: any) => Object.assign(this.attempt.conveyor.projectRun.project, data) };
  budgetLedgerEntry = {
    aggregate: async () => ({ _sum: { committedUsd: null, inputTokens: null, outputTokens: null } }),
    count: async () => 0,
    findMany: async () => [],
    findFirst: async ({ where }: any) => this.budgetEntries.find((entry) => entry.intentRef === where.intentRef
      && entry.operation === where.operation && where.ordinal.in.includes(entry.ordinal) && where.status.in.includes(entry.status)) ?? null,
    updateMany: async () => ({ count: 1 }),
    findUnique: async () => ({ status: "COMMITTED", mutationIntentId: "mutation-crash" }),
  };
  placementMutationIntent = {
    count: async ({ where }: any) => this.mutationIntents.filter((intent) =>
      (!where.runId || intent.runId === where.runId)
      && (!where.status?.in || where.status.in.includes(intent.status))).length,
    findMany: async ({ where, take }: any = { where: {} }) => this.mutationIntents.filter((intent) =>
      (!where.runId || intent.runId === where.runId)
      && (!where.fulfillmentRef || intent.fulfillmentRef === where.fulfillmentRef)
      && (!where.operation || intent.operation === where.operation)
      && (!where.sourceLane || intent.sourceLane === where.sourceLane)
      && (!where.status?.in || where.status.in.includes(intent.status))).slice(0, take ?? Infinity),
    findFirst: async ({ where }: any = { where: {} }) => this.mutationIntents.find((intent) =>
      (!where.fulfillmentRef || intent.fulfillmentRef === where.fulfillmentRef)
      && (!where.operation || intent.operation === where.operation)
      && (!where.sourceLane || intent.sourceLane === where.sourceLane)
      && (!where.status?.in || where.status.in.includes(intent.status))) ?? null,
    findUnique: async ({ where }: any) => this.mutationIntents.find((intent) => intent.id === where.id) ?? null,
    update: async ({ where, data }: any) => {
      const intent = this.mutationIntents.find((candidate) => candidate.id === where.id);
      if (intent) Object.assign(intent, data);
      return intent ?? null;
    },
  };
  platformAccount = {
    findFirst: async ({ where }: any) => this.platformAccounts.find((account) => Object.entries(where).every(([key, value]) => account[key] === value)) ?? null,
    create: async ({ data }: any) => { const account = { id: `account-${this.platformAccounts.length + 1}`, ...data }; this.platformAccounts.push(account); return account; },
    update: async ({ where, data }: any) => Object.assign(this.platformAccounts.find((account) => account.id === where.id), data),
  };
  placementAttempt = {
    count: async ({ where }: any) => this.placementAttempts.filter((attempt) => !where.runId || attempt.runId === where.runId).length,
    create: async ({ data }: any) => {
      const created = { id: `placement-${this.placementAttempts.length + 1}`, ...data };
      this.placementAttempts.push(created);
      return created;
    },
    findMany: async ({ where }: any) => this.placementAttempts.filter((attempt) => !where.runId || attempt.runId === where.runId),
    findFirst: async ({ where }: any) => this.placementAttempts.find((attempt) =>
      (!where.runId || attempt.runId === where.runId)
      && (!where.mutationIntentId || attempt.mutationIntentId === where.mutationIntentId)
      && (!where.sourceLane || attempt.sourceLane === where.sourceLane)
      && (!where.status || attempt.status === where.status)) ?? null,
    upsert: async ({ where, create }: any) => {
      const existing = this.placementAttempts.find((attempt) => attempt.idempotencyKey === where.idempotencyKey);
      if (existing) return existing;
      const created = { id: `placement-${this.placementAttempts.length + 1}`, ...create };
      this.placementAttempts.push(created);
      return created;
    },
    updateMany: async ({ where, data }: any) => {
      const matches = this.placementAttempts.filter((attempt) =>
        (!where.runId || attempt.runId === where.runId)
        && (!where.mutationIntentId || attempt.mutationIntentId === where.mutationIntentId)
        && (!where.sourceLane || attempt.sourceLane === where.sourceLane)
        && (!where.status || attempt.status === where.status));
      matches.forEach((attempt) => Object.assign(attempt, data));
      return { count: matches.length };
    },
  };
  siteAccountCredential = {
    findMany: async ({ where, take }: any) => this.credentials.filter((credential) =>
      (!where.runId || credential.runId === where.runId)
      && (!where.intentId || credential.intentId === where.intentId)
      && (!where.siteId || credential.siteId === where.siteId)
      && (!where.sourceLane || credential.sourceLane === where.sourceLane)
      && (!where.status || (typeof where.status === "string" ? credential.status === where.status : where.status.in.includes(credential.status)))
      && (!("firstSubmittedAt" in where) || credential.firstSubmittedAt === where.firstSubmittedAt)
      && (!("mutationIntentId" in where) || credential.mutationIntentId === where.mutationIntentId)).slice(0, take ?? Infinity),
    findUnique: async ({ where }: any) => this.credentials.find((credential) => credential.id === where.id) ?? null,
    updateMany: async ({ where, data }: any) => {
      const ids = where.id?.in ?? (where.id ? [where.id] : null);
      const matches = this.credentials.filter((credential) =>
        (!ids || ids.includes(credential.id))
        && (!where.runId || credential.runId === where.runId)
        && (!where.intentId || credential.intentId === where.intentId)
        && (!where.sourceLane || credential.sourceLane === where.sourceLane)
        && (!where.status || credential.status === where.status)
        && (!("firstSubmittedAt" in where) || credential.firstSubmittedAt === where.firstSubmittedAt)
        && (!("mutationIntentId" in where) || credential.mutationIntentId === where.mutationIntentId)
        && (!(where.confirmedAt && typeof where.confirmedAt === "object" && "not" in where.confirmedAt) || where.confirmedAt.not !== null || credential.confirmedAt != null)
        && (!where.OR || where.OR.some((branch: any) => branch.runId === null ? credential.runId == null
          : branch.runId?.not !== undefined ? credential.runId != null && credential.runId !== branch.runId.not : true)));
      matches.forEach((credential) => Object.assign(credential, data));
      return { count: matches.length };
    },
  };
  registrationMailReservationLifecycle = {
    findMany: async () => this.registrationMailReservations,
    findUnique: async ({ where }: any) => this.registrationMailReservations.find((reservation) => reservation.id === where.id) ?? null,
    count: async ({ where }: any) => this.registrationMailReservations.filter((reservation) =>
      (!where.status?.in || where.status.in.includes(reservation.status))
      && (!where.OR || where.OR.some((condition: any) => Object.entries(condition.receipt).every(([key, value]) => reservation.receipt[key] === value)))).length,
    updateMany: async ({ where, data }: any) => {
      const matches = this.registrationMailReservations.filter((reservation) =>
        (!where.status?.in || where.status.in.includes(reservation.status))
        && (!where.OR || where.OR.some((condition: any) => Object.entries(condition.receipt).every(([key, value]) => reservation.receipt[key] === value))));
      matches.forEach((reservation) => Object.assign(reservation, data));
      return { count: matches.length };
    },
  };
  registrationMailboxLease = {
    findUnique: async ({ where }: any) => this.registrationMailboxLeases.find((lease) => lease.id === where.id) ?? null,
    count: async ({ where }: any) => {
      const ids = where.id?.in ?? (where.id ? [where.id] : null);
      return this.registrationMailboxLeases.filter((lease) => (!ids || ids.includes(lease.id)) && (!where.status || lease.status === where.status)).length;
    },
    updateMany: async ({ where, data }: any) => {
      const ids = where.id?.in ?? (where.id ? [where.id] : null);
      const matches = this.registrationMailboxLeases.filter((lease) =>
        (!ids || ids.includes(lease.id))
        && (!where.status || lease.status === where.status)
        && (!("mutationIntentId" in where) || lease.mutationIntentId === where.mutationIntentId));
      matches.forEach((lease) => Object.assign(lease, data));
      return { count: matches.length };
    },
  };
  registrationExecutionApprovalConsumption = {
    count: async () => 0,
    findMany: async () => [],
    updateMany: async () => ({ count: 1 }),
    findUnique: async () => ({ status: "CONSUMED", mutationIntentId: "mutation-crash" }),
  };
  resourceLease = {
    findFirst: async ({ where }: any) => this.resourceLeases.find((lease) =>
      (!where.id?.not || lease.id !== where.id.not)
      && (!where.kind || lease.kind === where.kind)
      && (!where.resourceId || lease.resourceId === where.resourceId)
      && (!where.status || lease.status === where.status)
      && (!where.runId || lease.runId === where.runId)
      && (!where.scope || lease.scope === where.scope)
      && (!where.reason || lease.reason === where.reason)
      && (!where.expiresAt?.gt || lease.expiresAt > where.expiresAt.gt)) ?? null,
    findMany: async ({ where }: any) => this.resourceLeases.filter((lease) =>
      (!where.status || lease.status === where.status) && (!where.runId || lease.runId === where.runId)),
    count: async ({ where }: any = { where: {} }) => this.resourceLeases.filter((lease) =>
      (!where.id?.not || lease.id !== where.id.not)
      && (!where.status || lease.status === where.status)
      && (!where.runId || lease.runId === where.runId)).length,
    create: async ({ data }: any) => {
      const created = { id: `lease-${this.resourceLeases.length + 1}`, status: "active", ...data };
      this.resourceLeases.push(created);
      return created;
    },
    updateMany: async ({ where, data }: any) => {
      const matches = this.resourceLeases.filter((lease) =>
        (!where.id || lease.id === where.id)
        && (!where.kind || lease.kind === where.kind)
        && (!where.resourceId || lease.resourceId === where.resourceId)
        && (!where.status || lease.status === where.status)
        && (!where.ownerId || lease.ownerId === where.ownerId)
        && (where.generation === undefined || lease.generation === where.generation)
        && (!(where.expiresAt instanceof Date) || lease.expiresAt.getTime() === where.expiresAt.getTime())
        && (!where.expiresAt?.lte || lease.expiresAt <= where.expiresAt.lte));
      matches.forEach((lease) => Object.assign(lease, data));
      return { count: matches.length };
    },
  };
  placementEvidence = {
    count: async ({ where }: any = { where: {} }) => this.placementEvidenceRows.filter((row) => !where.runId || row.runId === where.runId).length,
    upsert: async ({ where, create }: any) => {
      const existing = this.placementEvidenceRows.find((row) => row.id === where.id);
      if (existing) return existing;
      this.placementEvidenceRows.push(create);
      return create;
    },
  };

  async $executeRaw() { return 1; }
  async $transaction<T>(work: (tx: this) => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const prior = this.serial;
    this.serial = prior.then(() => next);
    await prior;
    const snapshot = { mutationIntents: structuredClone(this.mutationIntents), platformAccounts: structuredClone(this.platformAccounts), credentials: structuredClone(this.credentials), events: structuredClone(this.events), run: structuredClone(this.run), attempt: structuredClone(this.attempt), resourceLeases: structuredClone(this.resourceLeases), placementAttempts: structuredClone(this.placementAttempts), placementEvidenceRows: structuredClone(this.placementEvidenceRows) };
    try { return await work(this); }
    catch (error) { this.mutationIntents = snapshot.mutationIntents; this.platformAccounts = snapshot.platformAccounts; this.credentials = snapshot.credentials; this.events = snapshot.events; Object.assign(this.run, snapshot.run); this.attempt = snapshot.attempt; this.resourceLeases = snapshot.resourceLeases; this.placementAttempts = snapshot.placementAttempts; this.placementEvidenceRows = snapshot.placementEvidenceRows; throw error; }
    finally { release(); }
  }

  addPendingAttempt(id: string) {
    this.attempt.conveyor.status = "RUNNING";
    this.attempt.conveyorId = this.attempt.conveyor.id;
    this.nextAttempt = {
      id,
      conveyorId: this.attempt.conveyor.id,
      platformRunId: null,
      inputIndex: 1,
      attemptNumber: 1,
      status: "PENDING",
      conveyor: this.attempt.conveyor,
    };
  }

  private insert(row: any) {
    if (this.events.some((event) => event.id === row.id || event.runId === row.runId && event.sequence === row.sequence)) throw Object.assign(new Error("unique"), { code: "P2002" });
    this.events.push({ ...structuredClone(row), createdAt: new Date("2026-08-17T12:00:00.000Z") });
  }
  private filteredEvents(where: any) {
    return this.events.filter((event) => {
      if (where.runId && typeof where.runId === "string" && event.runId !== where.runId) return false;
      if (where.runId?.in && !where.runId.in.includes(event.runId)) return false;
      if (where.eventType && event.eventType !== where.eventType) return false;
      if (where.sourceLane && event.sourceLane !== where.sourceLane) return false;
      if (where.run && "finishedAt" in where.run && this.run.finishedAt !== where.run.finishedAt) return false;
      const attemptStatus = where.run?.placementConveyorAttempt?.is?.status;
      if (attemptStatus && this.attempt.status !== attemptStatus) return false;
      const path = where.payload?.path;
      if (path && path.reduce((value:any,key:string)=>value?.[key],event.payload) !== where.payload.equals) return false;
      return true;
    });
  }
}

// W3: the finite mail-wait diagnostic a VERIFY_EMAIL stop carries is rebuilt from the allowlist when the fact is
// validated, persisted on the settled fact and projected onto the terminal attempt's blockerDetail, additively: the
// reducer's decision, the diagnosticRef and the blockerCode are exactly what they are without it.
describe("W3 mail-wait diagnostic on a VERIFY_EMAIL stop", () => {
  const evidence = { attempted: true, authenticated: false, mailboxRead: false };
  async function settleVerifyEmailStop(extra: Record<string, unknown>) {
    const now = new Date("2026-08-17T12:00:00.000Z");
    const fixture = harness(() => now);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "VERIFY_EMAIL";
    fixture.db.attempt.blockerDetail = { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" };
    const claimed = await fixture.repository.claim(workRef, "worker_one");
    if (!("claim" in claimed)) throw new Error("expected claim");
    await fixture.repository.settle(workRef, "worker_one", { schemaVersion: "fulfillment-worker-receipt/v1", workRef, generation: claimed.claim.generation,
      startedAt: now.toISOString(), finishedAt: now.toISOString(), fact: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:imap_auth_failed", ...extra } } as never);
    const settled = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED")!;
    return { fixture, fact: settled.payload.fact, view: settled.payload.view, attempt: fixture.db.attempt };
  }

  it("persists a valid diagnostic on the settled fact and the terminal attempt, beside the unchanged blocker", async () => {
    const mailDiagnostic = { resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence };
    const { fact, attempt } = await settleVerifyEmailStop({ mailDiagnostic });
    expect(fact).toEqual({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:imap_auth_failed", mailDiagnostic });
    expect(attempt.status).toBe("TERMINAL");
    expect(attempt.blockerCode).toBe("email-verification-mail-timeout:imap_auth_failed");
    expect(attempt.blockerDetail).toEqual({ routeReason: "VNEXT_SEMANTIC_ADAPTER_READY", mailDiagnostic });
  });

  it("rebuilds a hostile diagnostic from the allowlist: free text never reaches the durable fact or the attempt", async () => {
    const random = createHash("sha256").update(`${Date.now()}:${Math.random()}`).digest("hex");
    const canary = { address: `canary${random.slice(0, 12)}@x.io`, token: `tok${random}` };
    const { fact, attempt, fixture } = await settleVerifyEmailStop({ mailDiagnostic: { resultKind: canary.address, stage: "AUTH", reason: `AUTH_REJECTED ${canary.token}`, evidence: { attempted: true, authenticated: "yes" }, raw: canary.token } });
    const unknown = { resultKind: "UNKNOWN", stage: "AUTH", reason: "UNKNOWN", evidence: { attempted: true, authenticated: false, mailboxRead: false } };
    expect(fact.mailDiagnostic).toEqual(unknown);
    expect(attempt.blockerDetail.mailDiagnostic).toEqual(unknown);
    const json = JSON.stringify({ events: fixture.db.events, attempt });
    for (const value of [canary.address, canary.token]) expect(json).not.toContain(value);
  });

  it("an absent diagnostic leaves the fact, the decision and the attempt exactly as before", async () => {
    const without = await settleVerifyEmailStop({});
    const withOne = await settleVerifyEmailStop({ mailDiagnostic: { resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence } });
    expect(Object.keys(without.fact)).not.toContain("mailDiagnostic");
    expect(without.attempt.blockerDetail).toEqual({ routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" });
    expect(withOne.view).toEqual(without.view);
    expect(withOne.attempt.status).toBe(without.attempt.status);
    expect(withOne.attempt.blockerCode).toBe(without.attempt.blockerCode);
    expect(withOne.attempt.outcome).toBe(without.attempt.outcome);
    expect(withOne.fixture.queue.effects).toEqual(without.fixture.queue.effects);
  });

  it("drops a mail diagnostic on any fact other than a VERIFY_EMAIL stop", () => {
    const mailDiagnostic = { resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence };
    expect(canonicalFact({ kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "fixture-stop", mailDiagnostic }, "REGISTER")).toEqual({ kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "fixture-stop" });
    expect(canonicalFact({ kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "fixture-stop", mailDiagnostic }, "VERIFY_EMAIL")).toEqual({ kind: "WORK_STOPPED", disposition: "POLICY", next: "NONE", diagnosticRef: "fixture-stop", mailDiagnostic });
  });
});

// Root1425 EXISTING_ACCOUNT_LOGIN_PROOF: ONE login-only proof of ONE bound existing account whose own registration was
// submitted but never confirmed. The durable layer reads the proof scope only from the persisted conveyor policy
// (ACCOUNT_PROOF fenced to a KNOWN EXISTING_CREDENTIAL route), admits only observe/login/reconcile of that credential,
// never reuses the original run's session, and confirms the account only by a compare-and-set that leaves the original
// registration episode untouched.
describe("Root1425 EXISTING_ACCOUNT_LOGIN_PROOF durable scope", () => {
  const now = new Date("2026-08-17T12:00:00.000Z");
  const credentialRef = "credential-submitted";
  const registrationMutationRef = "registration-mutation-original";
  const loginMutationRef = "mutation-login-proof";
  const firstSubmittedAt = new Date("2026-08-17T11:50:00.000Z");

  function proofPolicy(overrides: Record<string, unknown> = {}) {
    return {
      executionScope: "ACCOUNT_PROOF", allowedEffects: "LIVE", globalAiBudgetUsd: 1,
      maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0,
      routeFence: { requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "version-captcha",
        accountRouteKind: "EXISTING_CREDENTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT" },
      existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
        loginEntrypoint: "https://site.test/login", loginIdentifierRef: "EMAIL" } },
      providerCostForecast: readyProviderCostForecast(),
      ...overrides,
    };
  }

  /** The original run's submitted, never confirmed, registration-provisioned account and its own lineage. */
  function submittedCredential() {
    return {
      id: credentialRef, siteId: "site-1", emailAccountId: "mailbox-1",
      emailAccount: { id: "mailbox-1", email: "user@site.test", status: "used", secretRef: "mail-secret" },
      secretRef: `registration_provisioning_${"a".repeat(24)}`, status: "submitted", confirmedAt: null, firstSubmittedAt,
      lastAttemptAt: firstSubmittedAt, mutationIntentId: registrationMutationRef, runId: "registration-run-1",
      intentId: "registration-fulfillment-1", cohortId: "registration-cohort-1", policyVersion: "registration-policy-1",
      writerId: "platform-mutation-admission", sourceLane: "VNEXT",
      registrationPlanHash: "a".repeat(64), registrationAuthorityPlanHash: null,
      registrationBindingHash: "b".repeat(64), registrationOwnerIdentity: "owner-identity",
      registrationLeaseId: "allocation-lease-1", registrationReceiptId: "allocation-receipt-1",
    };
  }

  function originalRegistrationMutation(status: "SETTLED" | "RECONCILIATION_REQUIRED") {
    return {
      id: registrationMutationRef, runId: "registration-run-1", siteId: "site-1", fulfillmentRef: "registration-fulfillment-1",
      operation: "REGISTRATION_SUBMIT", sourceLane: "VNEXT", status, mutationGeneration: 1,
      reconciliationCode: status === "SETTLED" ? "INDETERMINATE" : "MUTATION_DISPATCH_UNCERTAIN",
      dispatchedAt: firstSubmittedAt,
      dispatchReceiptRef: `dispatch:${createHash("sha256").update(registrationMutationRef).digest("hex")}`,
      reconciledAt: status === "SETTLED" ? new Date("2026-08-17T11:51:00.000Z") : null,
      settlementReceiptRef: status === "SETTLED" ? mutationReconciliationReceiptRef(registrationMutationRef, "INDETERMINATE") : null,
    };
  }

  /** Prisma semantics for the credential writes (equality incl. Date and null, { not }, { in }): the shared fake ignores
   * siteId and confirmedAt and cannot express { not: null }, so it could neither admit nor refuse the guarded confirm.
   * Every write is recorded with its exact where/data. */
  function strictCredentialWrites(fixture: ReturnType<typeof harness>) {
    const calls: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
    const satisfies = (row: Record<string, unknown>, where: Record<string, unknown>): boolean => Object.entries(where).every(([key, condition]) => {
      if (key === "OR" && Array.isArray(condition)) return condition.some((branch) => satisfies(row, branch as Record<string, unknown>));
      const value = row[key] ?? null;
      if (condition instanceof Date) return value instanceof Date && value.getTime() === condition.getTime();
      if (condition === null || typeof condition !== "object") return value === condition;
      const operator = condition as { not?: unknown; in?: unknown[] };
      if (Array.isArray(operator.in)) return operator.in.includes(value);
      if ("not" in operator) return operator.not === null ? value !== null : value !== operator.not;
      throw new Error(`unsupported credential filter: ${key}`);
    });
    fixture.db.siteAccountCredential.updateMany = vi.fn(async ({ where, data }: any) => {
      calls.push(structuredClone({ where, data }));
      const rows = fixture.db.credentials.filter((row) => satisfies(row, where));
      rows.forEach((row) => Object.assign(row, data));
      return { count: rows.length };
    }) as never;
    return calls;
  }

  function proofFixture(policy: Record<string, unknown> = proofPolicy(), registrationStatus: "SETTLED" | "RECONCILIATION_REQUIRED" = "SETTLED") {
    const fixture = harness(() => now);
    enableKnownCaptchaRoute(fixture);
    fixture.db.attempt.conveyor.policy = policy;
    fixture.db.credentials.push(submittedCredential());
    fixture.db.mutationIntents.push(originalRegistrationMutation(registrationStatus));
    fixture.db.attempt.adapterVersionId = "version-captcha";
    const dir=mkdtempSync(join(tmpdir(),"proof-unit-private-"));const saved={...process.env};
    const c=submittedCredential(); const identifier=registrationFieldProvisioningIdentifier(c.registrationPlanHash,c.registrationOwnerIdentity);
    const a={schema:"submitted-account-proof-authority/v1",domain:"site.test",notBefore:new Date(Date.now()-60000).toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString(),
      source:{namespace:"unit-proof",credentialId:c.id,siteId:c.siteId,mailboxId:c.emailAccountId,credentialStatus:"submitted",confirmedAt:null,operation:"REGISTRATION_SUBMIT",status:"SETTLED",outcome:"INDETERMINATE",attemptStatus:"TERMINAL",
        runId:c.runId,fulfillmentRef:c.intentId,mutationIntentId:c.mutationIntentId,firstSubmittedAt:c.firstSubmittedAt.toISOString(),settlementReceiptRef:mutationReconciliationReceiptRef(c.mutationIntentId,"INDETERMINATE"),
        provisioningRecord:{kind:"registration_provisioning_password",domain:"site.test",siteId:c.siteId,emailAccountId:c.emailAccountId,registrationPlanHash:c.registrationPlanHash,bindingHash:c.registrationBindingHash,ownerIdentity:c.registrationOwnerIdentity,leaseId:c.registrationLeaseId,receiptId:c.registrationReceiptId,loginIdentifier:identifier}},
      destination:{namespace:"unit-proof",siteId:c.siteId,credentialId:c.id,mailboxId:c.emailAccountId,secretDirectory:join(dir,"private")},identity:{email:c.emailAccount.email,loginIdentifier:identifier},oracle:{schema:"authenticated-subject-json/v1",adapterVersionId:"version-captcha",origin:"https://site.test",path:"/authenticated-subject"}};
    const raw=JSON.stringify(a);const file=join(dir,"authority.json");writeFileSync(file,raw,{mode:0o600});
    process.env.ACCOUNT_PROOF_AUTHORITY_FILE=file;process.env.ACCOUNT_PROOF_AUTHORITY_SHA256=createHash("sha256").update(raw).digest("hex");process.env.ACCOUNT_PROOF_NAMESPACE="unit-proof";process.env.SECRETS_DIR=join(dir,"private");
    onTestFinished(()=>{for(const k of ["ACCOUNT_PROOF_AUTHORITY_FILE","ACCOUNT_PROOF_AUTHORITY_SHA256","ACCOUNT_PROOF_NAMESPACE","SECRETS_DIR"]){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}rmSync(dir,{recursive:true,force:true});});
    (fixture.db.placementConveyorAttempt as any).findFirst=async({where}:any)=>[fixture.db.attempt,fixture.db.nextAttempt].filter(Boolean).find((row:any)=>(!where.siteId||row.siteId===where.siteId)&&(!where.status||row.status===where.status)&&(!where.id?.not||row.id!==where.id.not))??null;
    const oldFind=fixture.db.placementConveyorAttempt.findUnique;
    fixture.db.placementConveyorAttempt.findUnique=vi.fn(async (args:any)=>args.where.platformRunId==="registration-run-1"?{siteId:"site-1",status:"TERMINAL"}:oldFind(args)) as never;
    (fixture.db.siteAccountCredential as any).findMany=vi.fn(async({where}:any)=>fixture.db.credentials.filter((row:any)=>row.siteId===where.siteId&&row.id!==where.id.not));

    const credentialWrites = strictCredentialWrites(fixture);
    // The claim-time subject recheck (another account / unresolved registration on the site), evaluated on the rows.
    (fixture.db.siteAccountCredential as any).count = vi.fn(async ({ where }: any) => fixture.db.credentials.filter((row: any) => row.siteId === where.siteId
      && row.id !== where.id.not && row.status !== "invalid"
      && (["submitted", "confirmed"].includes(row.status) || row.confirmedAt != null || row.firstSubmittedAt != null)).length) as never;
    (fixture.db as any).placementMutationIntent.findMany = vi.fn(async ({ where, take }: any) => fixture.db.mutationIntents.filter((row: any) => row.siteId === where.siteId
      && (typeof where.operation === "string" ? row.operation === where.operation : where.operation.in.includes(row.operation)) && where.status.in.includes(row.status)).slice(0,take));
    (fixture.db as any).placementMutationIntent.count = vi.fn(async ({ where }: any) => fixture.db.mutationIntents.filter((row: any) => row.siteId === where.siteId
      && (typeof where.operation === "string" ? row.operation === where.operation : where.operation.in.includes(row.operation)) && where.status.in.includes(row.status)
      && (!where.runId?.not || row.runId !== where.runId.not)).length) as never;
    return { fixture, credentialWrites };
  }

  /** The proof's first work: observe the site, which offers exactly the bound existing account. */
  async function observeBoundAccount(fixture: ReturnType<typeof harness>, existingCredentialRef = credentialRef) {
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const observeRef = fixture.queue.effects[0]!;
    const observed = await fixture.repository.claim(observeRef, "worker_observe");
    if (!("claim" in observed)) throw new Error("expected observation claim");
    const page = passwordVocabularyState();
    const view = await fixture.repository.settle(observeRef, "worker_observe", { ...stoppedReceipt(observeRef, observed.claim.generation, now),
      fact: { kind: "OBSERVATION_COMPLETED", pageState: page, accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: false, existingCredentialRef } });
    return { observed, page, view, observeRef };
  }

  /** Observation, then the CLEAN_LOGIN claim and the LOGIN_SUBMIT intent admission records for that claim. */
  async function claimProofLogin(fixture: ReturnType<typeof harness>) {
    const { observed, page } = await observeBoundAccount(fixture);
    const loginRef = fixture.queue.effects.at(-1)!;
    const login = await fixture.repository.claim(loginRef, "worker_login");
    if (!("claim" in login)) throw new Error("expected login claim");
    // The fake's findFirst does not filter by id, so the run's own LOGIN_SUBMIT intent is listed first.
    fixture.db.mutationIntents.unshift({
      id: loginMutationRef, runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1", targetLinkId: null,
      idempotencyKey: `mutation:${createHash("sha256").update(`${login.claim.fulfillmentRef}:LOGIN_SUBMIT:1`).digest("hex")}`,
      logicalMutationOrdinal: 1, writerId: "platform-mutation-admission", contextGeneration: page.session.contextGeneration,
      fulfillmentRef: login.claim.fulfillmentRef, operation: "LOGIN_SUBMIT", observationId: page.observationId,
      currentEvidenceHash: page.hashes.executionStateHash, status: "DISPATCHED", sourceLane: "VNEXT", mutationGeneration: 1,
      createdAt: now, dispatchedAt: now, dispatchReceiptRef: `dispatch:${createHash("sha256").update(loginMutationRef).digest("hex")}`,
      budgetReservationId: `budget-${loginMutationRef}`, executionGrantId: `grant-${loginMutationRef}`,
    });
    fixture.db.run.version += 1;
    fixture.db.events.push({ id: structuredPageStateEventId(loginRef,page), runId: "run-1", eventType: "STRUCTURED_PAGE_STATE", sequence: fixture.db.run.version, payload: page });
    (fixture as any).proofBinding=login.execution.accountProof;
    return { observed, page, loginRef, login };
  }

  function cleanLoginState(page: StructuredPageState): StructuredPageState {
    const { hashes: _hashes, ...base } = page;
    const body: Omit<StructuredPageState, "hashes"> = { ...base, observationId: "observation-login-proof",
      session: { ...base.session, contextGeneration: 2, credentialPath: "EXISTING_ACCOUNT", mode: "AUTHENTICATED_READONLY", auth: "CLEAN_LOGIN_VERIFIED" } };
    return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
  }

  function settleProofLogin(fixture: ReturnType<typeof harness>, loginRef: string, generation: number, page: StructuredPageState, overrides: Record<string, unknown> = {}) {
    return fixture.repository.settle(loginRef, "worker_login", { ...stoppedReceipt(loginRef, generation, now),
      fact: { kind: "CLEAN_LOGIN_COMPLETED", pageState: cleanLoginState(page), accountProofRef: (fixture as any).proofBinding ? expectedAccountProofRef((fixture as any).proofBinding, loginMutationRef) : "proof-login-1", credentialRef,
        authStateRef: "fulfillment_auth_login_proof", mutationIntentRef: loginMutationRef, freshContextGeneration: 2, ...overrides } as never });
  }

  /** Everything a refused settlement must leave exactly as it was. */
  function durableSnapshot(fixture: ReturnType<typeof harness>) {
    return structuredClone({
      events: fixture.db.events, credentials: fixture.db.credentials, platformAccounts: fixture.db.platformAccounts,
      mutationIntents: fixture.db.mutationIntents, run: fixture.db.run, attemptStatus: fixture.db.attempt.status,
      attemptOutcome: fixture.db.attempt.outcome, queue: fixture.queue.effects,
    });
  }

  it("never creates a second business attempt for ACCOUNT_PROOF even on a dispatch-uncertain CAPTCHA diagnostic", async () => {
    const {fixture,credentialWrites}=proofFixture();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef=fixture.queue.effects[0]!;
    const claim=await fixture.repository.claim(workRef,"worker_proof_stop");
    if (!("claim" in claim)) throw new Error("expected active proof claim");
    const result=await fixture.repository.settle(workRef,"worker_proof_stop",{...stoppedReceipt(workRef,claim.claim.generation,now),fact:{kind:"WORK_STOPPED",disposition:"INDETERMINATE",next:"OPERATOR",diagnosticRef:"captcha:dispatch_uncertain"}});
    expect(result).toMatchObject({state:"SETTLED",result:{kind:"STOPPED",disposition:"INDETERMINATE"}});
    expect(fixture.db.nextAttempt).toBeNull();
    expect(credentialWrites).toEqual([]);
    expect(fixture.db.mutationIntents.filter((m:any)=>m.operation==="LOGIN_SUBMIT")).toEqual([]);
  });

  it("admits only the bound submitted account to the proof login and never hands it the original run's recovery session", async () => {
    const { fixture, credentialWrites } = proofFixture(proofPolicy(), "RECONCILIATION_REQUIRED");
    // Under the pre-proof rule this exact credential/mutation pair IS a read-only recovery source for the original session.
    expect(submittedRegistrationAuthRecoverySource(submittedCredential(), originalRegistrationMutation("RECONCILIATION_REQUIRED"))).not.toBeNull();

    // Review fix: the claim-time subject recheck now refuses a proof while the subject's own registration is still
    // unresolved (it may yet create the account), before any recovery session could be considered.
    await expect(claimProofLogin(fixture)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    expect(credentialWrites).toEqual([]);
  });

  it("admits only the bound submitted account to the proof login and hands it no recovery session (settled original)", async () => {
    const { fixture, credentialWrites } = proofFixture();
    const { observed, login } = await claimProofLogin(fixture);

    expect(observed.execution).toMatchObject({ accountRouteKind: "EXISTING_CREDENTIAL", existingCredentialRef: credentialRef, registrationRecoveryAuthState: null });
    expect(login.claim).toMatchObject({ kind: "CLEAN_LOGIN", allowedEffects: "LIVE" });
    // The reducer bound the proof's one credential at observation, so a later uncertain login reconciles against it alone.
    expect(login.current).toMatchObject({ milestone: "OBSERVED", accountRoute: "EXISTING_ACCOUNT", accountState: "EXISTING_SELECTED", credentialRef, authStateRef: null });
    expect(login.execution).toMatchObject({
      executorKind: "SEMANTIC_BROWSER", accountRouteKind: "EXISTING_CREDENTIAL", existingCredentialRef: credentialRef,
      authStateRef: null, registrationRecoveryAuthState: null,
      credential: { kind: "REGISTRATION_PROVISIONED_ACCOUNT", credentialId: credentialRef, siteId: "site-1", loginIdentifierRef: "EMAIL" },
    });
    // Admission is read-only: the credential and the original registration episode are untouched.
    expect(credentialWrites).toEqual([]);
    expect(fixture.db.credentials).toEqual([submittedCredential()]);
    expect(fixture.db.mutationIntents.find((intent) => intent.id === registrationMutationRef)).toEqual(originalRegistrationMutation("SETTLED"));
  });

  /** Root1780: the attempt runs on its consumed LOGIN_PROOF_ONLY approval (same fixture, same adapter version id the
   * authority oracle binds). The approval is CONSUMED by this run, as the conveyor claim leaves it. */
  function enableLoginProofRoute(fixture: ReturnType<typeof harness>, loginIdentifierRef: "EMAIL" | "USERNAME") {
    const contract = compileVNextLoginProofAdapter({ domain: "site.test", loginIdentifierRef,
      evidence: { id: "evidence-login-form", evidenceHash: "c".repeat(64), targetUrl: "https://site.test/login", observedAt: now } });
    const adapter = { id: "adapter-login-proof", type: "exact", status: "candidate", sourceLane: "VNEXT", writerId: VNEXT_LOGIN_PROOF_WRITER };
    const version = { id: "version-captcha", adapterId: adapter.id, contract, sourceLane: "VNEXT", writerId: VNEXT_LOGIN_PROOF_WRITER };
    Object.assign(fixture.db.attempt, { route: "KNOWN", blockerDetail: { routeReason: VNEXT_LOGIN_PROOF_ROUTE_REASON }, adapterVersionId: version.id,
      adapterVersion: { ...version, adapter: { id: adapter.id, type: "exact", status: "candidate" }, bindings: [], vnextApproval: null } });
    const expiresAt = new Date(now.getTime() + 60 * 60_000);
    const policyReference = loginProofPolicyReference(contract);
    const approval = { id: "approval-login-proof", siteId: "site-1", siteAccountCredentialId: credentialRef, adapterId: adapter.id, adapterVersionId: version.id,
      allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, approvedByUserId: "operator-1", expiresAt, policyReference, oneShot: true, status: "CONSUMED", consumedAt: now,
      revokedAt: null, sourceLane: "VNEXT", writerId: VNEXT_LOGIN_PROOF_WRITER, runId: "run-1",
      approvalHash: loginProofApprovalHash({ siteId: "site-1", credentialId: credentialRef, adapterId: adapter.id, adapterVersionId: version.id,
        contractHash: contract.contractHash, approvedByUserId: "operator-1", expiresAt, policyReference }) };
    const db = fixture.db as any;
    db.productionCleanLoginApproval = { ...db.productionCleanLoginApproval, findMany: vi.fn(async ({ where }: any) => [approval].filter((row) => row.runId === where.runId
      && row.siteId === where.siteId && row.siteAccountCredentialId === where.siteAccountCredentialId && row.adapterVersionId === where.adapterVersionId && row.allowedStage === where.allowedStage)) };
    db.adapter = { ...db.adapter, findUnique: vi.fn(async ({ where }: any) => where.id === adapter.id ? adapter : null) };
    db.adapterVersion = { ...db.adapterVersion, findUnique: vi.fn(async ({ where }: any) => where.id === version.id ? version : null) };
  }

  it("emits a USERNAME proof binding with no e-mail and no mailbox secret, and the real resolver reads only the original registration record", async () => {
    const usernamePolicy = proofPolicy({ existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
      loginEntrypoint: "https://site.test/login", loginIdentifierRef: "USERNAME" } } });
    const { fixture, credentialWrites } = proofFixture(usernamePolicy);
    enableLoginProofRoute(fixture, "USERNAME");
    const { login } = await claimProofLogin(fixture);
    const original = submittedCredential();
    const loginIdentifier = registrationFieldProvisioningIdentifier(original.registrationPlanHash, original.registrationOwnerIdentity);
    const credential = login.execution.credential as any;
    expect(credential).toEqual({
      kind: "REGISTRATION_PROVISIONED_ACCOUNT", siteId: "site-1", credentialId: credentialRef, emailAccountId: "mailbox-1", email: null,
      credentialSecretRef: original.secretRef, emailSecretRef: null, domain: "site.test", registrationPlanHash: original.registrationPlanHash,
      bindingHash: original.registrationBindingHash, ownerIdentity: original.registrationOwnerIdentity, leaseId: original.registrationLeaseId,
      receiptId: original.registrationReceiptId, loginIdentifier, loginIdentifierRef: "USERNAME",
    });
    expect(credentialWrites).toEqual([]);

    // The emitted binding, unmodified, through the real worker resolver: only registration_provisioning.json is opened.
    const dir = mkdtempSync(join(tmpdir(), "proof-username-resolver-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "registration_provisioning.json"), JSON.stringify({ [original.secretRef]: { kind: "registration_provisioning_password", domain: "site.test",
      siteId: "site-1", emailAccountId: "mailbox-1", registrationPlanHash: original.registrationPlanHash, bindingHash: original.registrationBindingHash,
      ownerIdentity: original.registrationOwnerIdentity, leaseId: original.registrationLeaseId, receiptId: original.registrationReceiptId, loginIdentifier, password: "unit-registration-password" } }));
    writeFileSync(join(dir, "emails.json"), JSON.stringify({ "mail-secret": { email: "user@site.test", password: "unit-mail-password" } }));
    const reads: string[] = [];
    const read = async (path: string, encoding: "utf8") => { reads.push(path); return (await import("node:fs/promises")).readFile(path, encoding); };
    // The worker resolver lives outside the API rootDir: load it at runtime by path so the API type-check never compiles
    // worker sources (TS6059), while this test still exercises the real resolver.
    const resolverPath = join(__dirname, "..", "..", "..", "worker", "src", "fulfillment-secret-resolver.ts");
    const { resolveFulfillmentCredential } = await import(resolverPath) as { resolveFulfillmentCredential: (binding: unknown, directory: string, read: unknown) => Promise<unknown> };
    await expect(resolveFulfillmentCredential(credential, dir, read)).resolves.toEqual({ loginIdentifier, email: null, password: "unit-registration-password" });
    expect(reads).toEqual([join(dir, "registration_provisioning.json")]);
  });

  it("loads LOGIN_SUBMIT authority for a LOGIN_PROOF_ONLY proof from its verified contract (ACCOUNT_REQUIRED) and reaches canonical admission once", async () => {
    // The authority load checks the attempt lease against the wall clock; align it with the fixture clock (Date only).
    vi.useFakeTimers({ now, toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const usernamePolicy = proofPolicy({ existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
      loginEntrypoint: "https://site.test/login", loginIdentifierRef: "USERNAME" } } });
    const { fixture } = proofFixture(usernamePolicy);
    enableLoginProofRoute(fixture, "USERNAME");
    await observeBoundAccount(fixture);
    const loginRef = fixture.queue.effects.at(-1)!;
    const login = await fixture.repository.claim(loginRef, "worker_login");
    if (!("claim" in login)) throw new Error("expected login claim");
    // Sentinel downstream admission: this control isolates loadAuthority (the real Prisma admission is the PG composition).
    const admission = vi.fn(async () => ({ id: "intent-login-proof-authority" }));
    const authority = new PlatformFulfillmentMutationAuthority(fixture.db as never, { get: () => undefined } as never, { admit: admission } as never);
    await expect(authority.admit({ workRef: loginRef, workerId: "worker_login", selectedActionId: "login-submit", pageState: loginSubmitState() }))
      .resolves.toMatchObject({ mutationIntentRef: "intent-login-proof-authority", operation: "LOGIN_SUBMIT" });
    expect(admission).toHaveBeenCalledTimes(1);
    expect((admission.mock.calls[0] as unknown[])[0]).toMatchObject({ operation: "LOGIN_SUBMIT", accountRoute: "ACCOUNT_REQUIRED" });
  });

  it("keeps the ordinary EMAIL proof binding with its mailbox reference, and refuses USERNAME on an ordinary approved route", async () => {
    const { fixture } = proofFixture();
    const { login } = await claimProofLogin(fixture);
    expect(login.execution.credential).toMatchObject({ kind: "REGISTRATION_PROVISIONED_ACCOUNT", email: "user@site.test", emailSecretRef: "mail-secret", loginIdentifierRef: "EMAIL" });

    const ordinaryUsername = proofFixture(proofPolicy({ existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
      loginEntrypoint: "https://site.test/login", loginIdentifierRef: "USERNAME" } } }));
    await expect(claimProofLogin(ordinaryUsername.fixture)).rejects.toThrow("ACCOUNT_PROOF_WORK_FORBIDDEN");
  });

  it("keeps directedLoginEligible false on every ACCOUNT_PROOF and LOGIN_PROOF_ONLY CLEAN_LOGIN claim, including with loginEmailConfirmation", async () => {
    const semanticProof = proofFixture();
    const { observed: semanticObserved, login: semanticLogin } = await claimProofLogin(semanticProof.fixture);
    expect(semanticObserved.execution.directedLoginEligible).toBe(false);
    expect(semanticLogin.execution.directedLoginEligible).toBe(false);

    const emailLoginProof = proofFixture();
    enableLoginProofRoute(emailLoginProof.fixture, "EMAIL");
    const { observed: lpObserved, login: lpLogin } = await claimProofLogin(emailLoginProof.fixture);
    expect(lpObserved.execution.directedLoginEligible).toBe(false);
    expect(lpLogin.execution.directedLoginEligible).toBe(false);

    const usernameLoginProof = proofFixture(proofPolicy({ existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
      loginEntrypoint: "https://site.test/login", loginIdentifierRef: "USERNAME" } } }));
    enableLoginProofRoute(usernameLoginProof.fixture, "USERNAME");
    const { login: usernameLogin } = await claimProofLogin(usernameLoginProof.fixture);
    expect(usernameLogin.execution.directedLoginEligible).toBe(false);

    const confirmationCapability = {
      schema: "veriflow-login-email-confirmation-capability/v1",
      credentialRef,
      siteHost: "site.test",
      mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
      maxConfirmationSubmits: 1,
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    };
    const confirmationLoginProof = proofFixture(proofPolicy({ loginEmailConfirmation: confirmationCapability }));
    enableLoginProofRoute(confirmationLoginProof.fixture, "EMAIL");
    const { login: confirmationLogin } = await claimProofLogin(confirmationLoginProof.fixture);
    expect(confirmationLogin.execution.directedLoginEligible).toBe(false);
    expect(confirmationLogin.execution.loginEmailConfirmation).toEqual(confirmationCapability);
  });

  it.each(["REGISTER", "PLACE", "VERIFY_EMAIL", "VERIFY_PUBLIC"] as const)("refuses %s work in the proof scope with ACCOUNT_PROOF_WORK_FORBIDDEN", async (kind) => {
    const { fixture, credentialWrites } = proofFixture();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = kind;
    const before = durableSnapshot(fixture);

    await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_PROOF_WORK_FORBIDDEN");

    expect(durableSnapshot(fixture)).toEqual(before);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toBe(false);
    expect(credentialWrites).toEqual([]);
  });

  it("refuses a proof claim whose execution would bind another credential than the policy's bound account", async () => {
    const { fixture } = proofFixture();
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);
    const workRef = fixture.queue.effects[0]!;
    fixture.db.events.find((event) => event.id === workRef)!.payload.work.kind = "RECONCILE";
    const accepted = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_ACCEPTED")!.payload;
    // The fulfillment state names a fresh account of its own (complete fresh lineage, no mailbox), not the bound one.
    Object.assign(accepted.state, { accountRoute: "FRESH_REGISTRATION", credentialRef: "credential-fresh" });
    fixture.db.credentials.push({ ...submittedCredential(), id: "credential-fresh", runId: "run-1", intentId: accepted.state.ref,
      mutationIntentId: null, emailAccountId: null, emailAccount: null, registrationLeaseId: null, registrationReceiptId: null,
      secretRef: `registration_provisioning_${"b".repeat(24)}` });

    await expect(fixture.repository.claim(workRef, "worker_one")).rejects.toThrow("ACCOUNT_PROOF_WORK_FORBIDDEN");
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toBe(false);
  });

  it("refuses a proof whose bound account logs in by username (the proof is an e-mail browser login only)", async () => {
    const policy = proofPolicy();
    Object.assign((policy.existingAccountsByDomain as Record<string, Record<string, unknown>>)["site.test"]!, { loginIdentifierRef: "USERNAME" });
    const { fixture } = proofFixture(policy);
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);

    await expect(fixture.repository.claim(fixture.queue.effects[0]!, "worker_one")).rejects.toThrow("ACCOUNT_PROOF_WORK_FORBIDDEN");
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toBe(false);
  });

  it("stops the proof when the site offers any account but the bound one, and never schedules a login or registration", async () => {
    const { fixture, credentialWrites } = proofFixture();

    const { view } = await observeBoundAccount(fixture, "credential-other");

    expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "account-proof-bound-existing-account-required" } });
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(1);
    expect(fixture.queue.effects).toHaveLength(1);
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "UNSUPPORTED", accountProven: false });
    expect(credentialWrites).toEqual([]);
    expect(fixture.db.credentials).toEqual([submittedCredential()]);
  });

  it("confirms the proven account only by the guarded compare-and-set, keeps its original registration lineage and places nothing", async () => {
    const { fixture, credentialWrites } = proofFixture();
    const { page, loginRef, login } = await claimProofLogin(fixture);
    const requestsBefore = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").length;
    const queueBefore = [...fixture.queue.effects];

    const view = await settleProofLogin(fixture, loginRef, login.claim.generation, page);

    const proven = cleanLoginState(page);
    expect(view).toEqual({ state: "SETTLED", ref: login.claim.fulfillmentRef, receiptId: expect.any(String), spentUsd: expect.any(Number),
      result: { kind: "ACCOUNT_PROVEN", credentialRef, accountProofRef: expectedAccountProofRef((fixture as any).proofBinding, loginMutationRef), executionStateHash: proven.hashes.executionStateHash } });
    // Exactly one credential write: the compare-and-set on the submitted, unconfirmed, dispatched row of this site,
    // changing only status/confirmedAt/lastAttemptAt.
    expect(credentialWrites).toEqual([{
      where: { id: credentialRef, siteId: "site-1", status: "submitted", confirmedAt: null, firstSubmittedAt: { not: null } },
      data: { status: "confirmed", confirmedAt: now, lastAttemptAt: now },
    }]);
    expect(fixture.db.credentials).toEqual([{ ...submittedCredential(), status: "confirmed", confirmedAt: now, lastAttemptAt: now }]);
    expect(fixture.db.credentials[0]).toMatchObject({ runId: "registration-run-1", intentId: "registration-fulfillment-1", mutationIntentId: registrationMutationRef,
      writerId: "platform-mutation-admission", cohortId: "registration-cohort-1", policyVersion: "registration-policy-1" });
    // The proving run is recorded by its PlatformAccount, bound to its own LOGIN_SUBMIT.
    expect(fixture.db.platformAccounts).toEqual([expect.objectContaining({
      runId: "run-1", siteId: "site-1", siteAccountCredentialId: credentialRef, cleanLoginPassed: true, cleanLoginCheckedAt: now,
      cleanLoginFailureReason: null, secretRef: "fulfillment_auth_login_proof", mutationIntentId: loginMutationRef, sourceLane: "VNEXT",
    })]);
    expect(fixture.db.mutationIntents.find((intent) => intent.id === loginMutationRef)).toMatchObject({ operation: "LOGIN_SUBMIT", status: "SETTLED", reconciliationCode: "CLEAN_LOGIN_COMPLETED" });
    expect(fixture.db.mutationIntents.find((intent) => intent.id === registrationMutationRef)).toEqual(originalRegistrationMutation("SETTLED"));
    // Terminal: no PLACE (or any other) work is requested or delivered.
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(requestsBefore);
    expect(fixture.queue.effects).toEqual(queueBefore);
    const settled = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === loginRef)!;
    expect(settled.payload.view.result.kind).toBe("ACCOUNT_PROVEN");
    const state = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state;
    expect(state).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", credentialRef, placementState: "NONE" });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", outcome: "ACCOUNT_PROVEN", accountProven: true, verifiedPublic: false,
      placementWrites: 0, blockerCode: null, leaseOwner: null });
    expect(fixture.db.run).toMatchObject({ status: "ACCOUNT_PROVEN", currentStage: "settled", finishedAt: now });
    expect(fixture.db.placementAttempts).toEqual([]);
  });

  it("proves the account through a reconciled uncertain login of the bound credential, again only by the guarded compare-and-set", async () => {
    const { fixture, credentialWrites } = proofFixture();
    const { page, loginRef, login } = await claimProofLogin(fixture);
    await fixture.repository.settle(loginRef, "worker_login", { ...stoppedReceipt(loginRef, login.claim.generation, now),
      fact: { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: page, mutationIntentRef: loginMutationRef,
        credentialRef: null, mailboxLeaseRef: null, publicUrl: null, authStateRef: "fulfillment_auth_login_proof" } as never });
    expect(fixture.db.mutationIntents.find((intent) => intent.id === loginMutationRef)).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
    const reconcileRef = fixture.queue.effects.at(-1)!;
    const reconcile = await fixture.repository.claim(reconcileRef, "worker_reconcile");
    if (!("claim" in reconcile)) throw new Error("expected reconciliation claim");
    // The credential bound at observation (not the uncertain fact, which named none) is what is reconciled.
    expect(reconcile).toMatchObject({ claim: { kind: "RECONCILE" }, current: { pendingReconciliation: "LOGIN_SUBMIT", credentialRef },
      execution: { existingCredentialRef: credentialRef, registrationRecoveryAuthState: null } });
    const requestsBefore = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").length;

    const view = await fixture.repository.settle(reconcileRef, "worker_reconcile", { ...stoppedReceipt(reconcileRef, reconcile.claim.generation, now),
      fact: { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS", pageState: cleanLoginState(page), publicUrl: null } as never });

    expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "INDETERMINATE" } });
    expect(credentialWrites).toEqual([]);
    expect(fixture.db.credentials).toEqual([submittedCredential()]);
    expect(fixture.db.platformAccounts).toEqual([]);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(requestsBefore);
  });

  it.each([
    ["it was confirmed meanwhile", { status: "confirmed", confirmedAt: new Date("2026-08-17T11:59:00.000Z") }],
    ["it carries a confirmation time", { confirmedAt: new Date("2026-08-17T11:59:00.000Z") }],
    ["it was never dispatched", { firstSubmittedAt: null }],
    ["it belongs to another site", { siteId: "site-2" }],
    ["it is no longer submitted", { status: "invalid" }],
  ] as const)("refuses the whole proof settlement when the guarded confirm matches no row: %s", async (_label, rowPatch) => {
    const { fixture, credentialWrites } = proofFixture();
    const { page, loginRef, login } = await claimProofLogin(fixture);
    Object.assign(fixture.db.credentials.find((row) => row.id === credentialRef)!, rowPatch);
    const before = durableSnapshot(fixture);

    await expect(settleProofLogin(fixture, loginRef, login.claim.generation, page)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_INVALID");

    expect(credentialWrites).toHaveLength(0);
    // No events, no PlatformAccount, no mutation settlement, no credential change, nothing terminal.
    expect(durableSnapshot(fixture)).toEqual(before);
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === loginRef)).toBe(false);
    expect(fixture.db.platformAccounts).toEqual([]);
    expect(fixture.db.mutationIntents.find((intent) => intent.id === loginMutationRef)).toMatchObject({ status: "DISPATCHED" });
    expect(fixture.db.attempt.status).toBe("RUNNING");
  });

  it.each([
    ["a reused session (no LOGIN_SUBMIT of this run)", { mutationIntentRef: null }],
    ["a login of another credential", { credentialRef: "credential-other" }],
  ] as const)("refuses %s as a proof and confirms nothing", async (_label, factPatch) => {
    const { fixture, credentialWrites } = proofFixture();
    // On another site, so the claim-time recheck on site-1 is not what refuses it; the settlement must.
    fixture.db.credentials.push({ ...submittedCredential(), id: "credential-other", siteId: "site-other", mutationIntentId: null });
    const { page, loginRef, login } = await claimProofLogin(fixture);
    const before = durableSnapshot(fixture);

    expect(await settleProofLogin(fixture, loginRef, login.claim.generation, page, factPatch)).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "INDETERMINATE" } });

    expect(fixture.db.credentials).toEqual(before.credentials);
    expect(fixture.db.platformAccounts).toEqual([]);
    expect(credentialWrites).toEqual([]);
  });

  it.each([
    ["a non-EXISTING_CREDENTIAL fence", { routeFence: { requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "version-captcha", accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT" } }],
    ["a candidate (UNKNOWN) fence, even one naming an existing-credential route", { routeFence: { requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_READY", candidateId: "candidate-1", candidateRef: "candidate:one", candidateHash: `sha256:${"c".repeat(64)}`, accountRouteKind: "EXISTING_CREDENTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT" } }],
    ["a registration allowance", { maxRegistrationSubmissions: 1 }],
    ["no registration ceiling", { maxRegistrationSubmissions: undefined }],
    ["READONLY effects", { allowedEffects: "READONLY" }],
    ["two bound accounts", { existingAccountsByDomain: { "site.test": { credentialId: credentialRef, loginIdentifierRef: "EMAIL" }, "other.test": { credentialId: "credential-other", loginIdentifierRef: "EMAIL" } } }],
    ["an account bound to another domain only", { existingAccountsByDomain: { "other.test": { credentialId: credentialRef, loginIdentifierRef: "EMAIL" } } }],
    ["a typed API token account", { existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "TYPED_API_TOKEN" } } }],
  ] as const)("refuses a malformed fenced ACCOUNT_PROOF policy with ACCOUNT_PROOF_POLICY_INVALID: %s", async (_label, patch) => {
    const { fixture } = proofFixture(proofPolicy(patch));
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);

    await expect(fixture.repository.claim(fixture.queue.effects[0]!, "worker_one")).rejects.toThrow("ACCOUNT_PROOF_POLICY_INVALID");
    expect(fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_CLAIMED")).toBe(false);
  });

  it("re-reads the proof scope from the persisted policy at settlement and refuses a policy that became malformed", async () => {
    const { fixture, credentialWrites } = proofFixture();
    const { page, loginRef, login } = await claimProofLogin(fixture);
    fixture.db.attempt.conveyor.policy = proofPolicy({ maxRegistrationSubmissions: 1 });
    const before = durableSnapshot(fixture);

    await expect(settleProofLogin(fixture, loginRef, login.claim.generation, page)).rejects.toThrow("ACCOUNT_PROOF_POLICY_INVALID");

    expect(durableSnapshot(fixture)).toEqual(before);
    expect(credentialWrites).toEqual([]);
  });

  it("keeps the legacy FULL_FLOW path exactly: recovery session attached, lineage rewritten to the login run, PLACE scheduled", async () => {
    // The same submitted account and unresolved original registration, under the pre-proof FULL_FLOW contract, admitted
    // through the legacy STAGED-candidate submitted-login recovery.
    const { fixture, credentialWrites } = proofFixture({
      executionScope: "FULL_FLOW", allowedEffects: "LIVE", globalAiBudgetUsd: 1, captchaSolves: 0,
      existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginIdentifierRef: "EMAIL" } },
      providerCostForecast: readyProviderCostForecast(),
    }, "RECONCILIATION_REQUIRED");
    const candidate = vnextStagedLoginCandidateContract();
    Object.assign(fixture.db.attempt, { route: "UNKNOWN", adapterVersionId: null, adapterVersion: null,
      blockerDetail: { routeReason: "VNEXT_CANDIDATE_READY", candidateId: "candidate-login", candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash } });
    Object.assign(fixture.db, { vNextAdapterCandidateDraft: { findUnique: async () => ({
      id: "candidate-login", siteId: "site-1", status: "CANARY_ELIGIBLE", candidateRef: candidate.candidateRef, contract: candidate }) } });
    const { page, loginRef, login } = await claimProofLogin(fixture);
    expect(login.current.credentialRef).toBeNull();
    expect(login.execution.registrationRecoveryAuthState).toMatchObject({ fulfillmentRef: "registration-fulfillment-1", authStateRef: expect.stringMatching(/^fulfillment_auth_[a-f0-9]{40}$/u) });
    expect(login.execution.registrationRecoveryAuthState).toEqual(submittedRegistrationAuthRecoverySource(submittedCredential(), originalRegistrationMutation("RECONCILIATION_REQUIRED")));

    const view = await settleProofLogin(fixture, loginRef, login.claim.generation, page);

    expect(view).toMatchObject({ state: "PROCESSING", milestone: "ACCOUNT_PROVEN" });
    expect(credentialWrites).toEqual([{
      // The later-login-of-an-earlier-confirmed-account check runs first and matches nothing: this row is submitted.
      where: { id: credentialRef, siteId: "site-1", status: "confirmed", confirmedAt: { not: null }, OR: [{ runId: null }, { runId: { not: "run-1" } }] },
      data: { lastAttemptAt: now },
    }, {
      where: { id: credentialRef, siteId: "site-1" },
      data: { status: "confirmed", confirmedAt: now, lastAttemptAt: now, runId: "run-1", intentId: login.claim.fulfillmentRef,
        cohortId: "cohort-1", policyVersion: "placement-conveyor-policy-v1", mutationIntentId: loginMutationRef,
        writerId: "platform-placement-fulfillment-durable", sourceLane: "VNEXT" },
    }]);
    expect(fixture.db.credentials[0]).toMatchObject({ status: "confirmed", runId: "run-1", intentId: login.claim.fulfillmentRef, mutationIntentId: loginMutationRef });
    expect(fixture.db.platformAccounts).toEqual([expect.objectContaining({ runId: "run-1", siteAccountCredentialId: credentialRef, cleanLoginPassed: true, mutationIntentId: loginMutationRef })]);
    const next = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
    expect(next.payload.work.kind).toBe("PLACE");
    expect(fixture.db.attempt).toMatchObject({ status: "RUNNING", outcome: null });
    expect(fixture.db.run.status).toBe("ACCOUNT_PROVEN");
  });

  it("keeps the prior contract for an unfenced ACCOUNT_PROOF: no submitted-account login is admitted", async () => {
    const { fixture } = proofFixture(proofPolicy({ routeFence: undefined }));
    await fixture.repository.ensure("attempt-1" as PlacementIntentRef);

    await expect(fixture.repository.claim(fixture.queue.effects[0]!, "worker_one")).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
  });

  // Root2365/Root2370 identity discovery (record 7af39db4): the REAL repository.claim/settle path (the changed durable
  // execution binding, fact mapping, persistence and mutation settlement) with this block's pinned authority file and fake
  // DB. The pinned authority is rewritten to the discovery schema on the LOGIN_PROOF_ONLY route. A discovery never proves
  // or confirms; a known bound discovery settles its own LOGIN_SUBMIT normally; an unbound or uncertain one leaves it
  // unresolved, so a later proof is held by the unchanged subject gate.
  function rewriteAuthority(mutate: (a: any) => void) {
    const file = process.env.ACCOUNT_PROOF_AUTHORITY_FILE!; const a = JSON.parse(readFileSync(file, "utf8")); mutate(a);
    const raw = JSON.stringify(a); writeFileSync(file, raw, { mode: 0o600 });
    process.env.ACCOUNT_PROOF_AUTHORITY_SHA256 = createHash("sha256").update(raw).digest("hex");
  }
  const toDiscovery = (loginEvidenceId = "evidence-login-form", entrypointUrl = "https://site.test/login", operatorId = "operator-1") => (a: any) => {
    a.oracle = { schema: "authenticated-identity-discovery/v1", adapterVersionId: a.oracle.adapterVersionId, origin: a.oracle.origin };
    a.purpose = "IDENTITY_DISCOVERY"; a.discovery = { loginEvidenceId, entrypointUrl }; a.destination.actorId = operatorId;
  };
  const toJsonProof = (a: any) => {
    a.oracle = { schema: "authenticated-subject-json/v1", adapterVersionId: a.oracle.adapterVersionId, origin: a.oracle.origin, path: "/authenticated-subject" };
    delete a.purpose; delete a.discovery;
  };
  const usernameProofPolicy = () => proofPolicy({ existingAccountsByDomain: { "site.test": { credentialId: credentialRef, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
    loginEntrypoint: "https://site.test/login", loginIdentifierRef: "USERNAME" } } });
  async function discoveryFixture(startedByUserId = "operator-1", operatorId = "operator-1") {
    const { fixture, credentialWrites } = proofFixture(usernameProofPolicy());
    enableLoginProofRoute(fixture, "USERNAME");
    (fixture.db.attempt.conveyor as any).createdByUserId = startedByUserId;   // the approval in enableLoginProofRoute is by operator-1
    rewriteAuthority(toDiscovery(undefined, undefined, operatorId));
    return { fixture, credentialWrites, ...(await claimProofLogin(fixture)) };
  }
  function discoveryState(page: StructuredPageState): StructuredPageState {
    const { hashes: _hashes, ...base } = page;
    const body: Omit<StructuredPageState, "hashes"> = { ...base, observationId: "observation-identity-discovery",
      session: { ...base.session, contextGeneration: 2, credentialPath: "EXISTING_ACCOUNT", mode: "CREDENTIAL_BOUND", auth: "PENDING" } };
    return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
  }
  const DISCOVERY_PAGE = { role: "LANDING", path: "/settings", status: 200, htmlUtf8: true, redirected: false, queryPresent: false, hashPresent: false,
    pathAcceptedByAuthority: true, pathContainsIdentityValue: false, credentialEntryPage: false, credentialWidgetPresent: false, pathLooksLikeIdentifier: false, eligibleField: "email",
    fields: [{ fieldName: "email", fieldNameAccepted: true, matchesProofSubject: true, matchesLoginIdentifier: false, inPasswordForm: false, proofObserverAccepts: true }] };
  function settleDiscovery(fixture: ReturnType<typeof harness>, loginRef: string, generation: number, page: StructuredPageState, overrides: Record<string, unknown> = {}) {
    return fixture.repository.settle(loginRef, "worker_login", { ...stoppedReceipt(loginRef, generation, now),
      fact: { kind: "IDENTITY_DISCOVERY_OBSERVED", pageState: discoveryState(page), discoveryRef: expectedIdentityDiscoveryRef((fixture as any).proofBinding, loginMutationRef),
        credentialRef, mutationIntentRef: loginMutationRef, freshContextGeneration: 2, outcome: "CANDIDATES", pages: [DISCOVERY_PAGE], ...overrides } as never });
  }
  const loginIntent = (fixture: ReturnType<typeof harness>) => fixture.db.mutationIntents.find((intent) => intent.id === loginMutationRef);
  const laterProofCheck = (fixture: ReturnType<typeof harness>) => assertAccountProofSubject(fixture.db, { credentialId: credentialRef, siteId: "site-1",
    runId: "later-proof-run", attemptId: "later-proof-attempt", currentWork: { ref: "later-proof-work", fulfillmentRef: "later-proof-fulfillment" } });
  function expectNoPromotion(fixture: ReturnType<typeof harness>, credentialWrites: unknown[], allowedPreDispatchAuthStateRef: string | null = null) {
    expect(credentialWrites).toEqual([]);
    expect(fixture.db.platformAccounts).toEqual([]);
    expect(fixture.db.credentials).toEqual([submittedCredential()]);
    expect(fixture.db.mutationIntents.find((intent) => intent.id === registrationMutationRef)).toEqual(originalRegistrationMutation("SETTLED"));
    expect(fixture.db.attempt.accountProven ?? false).toBe(false);
    const states = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").map((event) => event.payload.state);
    expect(states.some((state: any) => state.milestone === "ACCOUNT_PROVEN" || state.accountState === "ACCOUNT_PROVEN"
      || (state.authStateRef && state.authStateRef !== allowedPreDispatchAuthStateRef))).toBe(false);
  }
  function unresolvedDispatchedLogin(fixture: ReturnType<typeof harness>) {
    const intent = loginIntent(fixture)!;
    expect(intent.status).toBe("DISPATCHED");
    expect(intent.settlementReceiptRef ?? null).toBeNull();
    expect(intent.reconciliationCode ?? null).toBeNull();
  }

  it("discovery execution binds the approved LOGIN_PROOF_ONLY route and its exact G2 evidence (claim refused otherwise)", async () => {
    const { login } = await discoveryFixture();
    expect(login.execution.accountProof).toMatchObject({ schema: "authenticated-identity-discovery/v1", purpose: "IDENTITY_DISCOVERY", entrypointPath: "/login" });
    expect(login.execution.accountProof).not.toHaveProperty("path");
    const other = proofFixture(usernameProofPolicy());
    enableLoginProofRoute(other.fixture, "USERNAME");
    rewriteAuthority(toDiscovery("evidence-other-form"));
    await expect(claimProofLogin(other.fixture)).rejects.toThrow("ACCOUNT_IDENTITY_DISCOVERY_BINDING_INVALID");
    expect(other.credentialWrites).toEqual([]);
  });

  it("a known bound discovery SETTLES its own LOGIN_SUBMIT with the normal receipt, stops unproven, promotes nothing, and a later proof subject check passes", async () => {
    const { fixture, credentialWrites, page, loginRef, login } = await discoveryFixture();
    const requestsBefore = fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").length;
    const queueBefore = [...fixture.queue.effects];
    const view = await settleDiscovery(fixture, loginRef, login.claim.generation, page);
    expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef: "account-identity-discovery:candidates" } });
    expect(loginIntent(fixture)).toMatchObject({ operation: "LOGIN_SUBMIT", status: "SETTLED", reconciliationCode: "IDENTITY_DISCOVERY_OBSERVED",
      settlementReceiptRef: mutationSettlementReceiptRef(loginMutationRef, "IDENTITY_DISCOVERY_OBSERVED") });
    expect(fixture.db.attempt).toMatchObject({ status: "TERMINAL", accountProven: false, verifiedPublic: false });
    expectNoPromotion(fixture, credentialWrites);
    expect(fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(requestsBefore);
    expect(fixture.queue.effects).toEqual(queueBefore);
    const settled = fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === loginRef)!;
    expect(settled.payload.fact).toMatchObject({ kind: "IDENTITY_DISCOVERY_OBSERVED", outcome: "CANDIDATES" });
    await expect(laterProofCheck(fixture)).resolves.toMatchObject({ id: credentialRef, status: "submitted", confirmedAt: null });
  });

  it.each([
    ["another discovery reference", { discoveryRef: `account-identity-discovery:${"0".repeat(64)}` }],
    ["a stale browser context", { freshContextGeneration: 1 }],
    ["another credential", { credentialRef: "credential-other" }],
  ])("an unbound discovery fact (%s) stops WITHOUT settling any intent, promotes nothing, and holds the later proof", async (_label, overrides) => {
    const { fixture, credentialWrites, page, loginRef, login } = await discoveryFixture();
    const view = await settleDiscovery(fixture, loginRef, login.claim.generation, page, overrides);
    expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "account-identity-discovery-unbound" } });
    unresolvedDispatchedLogin(fixture);
    expectNoPromotion(fixture, credentialWrites);
    await expect(laterProofCheck(fixture)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });

  it("a discovery fact naming another mutation (the original registration) is refused by the unchanged subject fence; nothing changes", async () => {
    const { fixture, credentialWrites, page, loginRef, login } = await discoveryFixture();
    const before = durableSnapshot(fixture);
    await expect(settleDiscovery(fixture, loginRef, login.claim.generation, page, { mutationIntentRef: registrationMutationRef })).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    expect(durableSnapshot(fixture)).toEqual(before);
    unresolvedDispatchedLogin(fixture);
    expectNoPromotion(fixture, credentialWrites);
  });

  it("a G2 evidence binding changed after the claim leaves the discovery unbound and its LOGIN_SUBMIT unresolved", async () => {
    const { fixture, credentialWrites, page, loginRef, login } = await discoveryFixture();
    rewriteAuthority((a) => { a.discovery.loginEvidenceId = "evidence-other-form"; });
    const view = await settleDiscovery(fixture, loginRef, login.claim.generation, page);
    expect(view).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-identity-discovery-unbound" } });
    unresolvedDispatchedLogin(fixture);
    expectNoPromotion(fixture, credentialWrites);
    await expect(laterProofCheck(fixture)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });

  it("a proof authority refuses a discovery fact, and a discovery authority refuses a CLEAN_LOGIN_COMPLETED; neither promotes", async () => {
    const proofAuthority = await discoveryFixture();
    rewriteAuthority(toJsonProof);
    const refusedDiscovery = await settleDiscovery(proofAuthority.fixture, proofAuthority.loginRef, proofAuthority.login.claim.generation, proofAuthority.page);
    expect(refusedDiscovery).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-proof-discovery-fact-forbidden" } });
    unresolvedDispatchedLogin(proofAuthority.fixture);
    expectNoPromotion(proofAuthority.fixture, proofAuthority.credentialWrites);

    const discoveryAuthority = await discoveryFixture();
    (discoveryAuthority.fixture as any).proofBinding = null;
    const refusedLogin = await settleProofLogin(discoveryAuthority.fixture, discoveryAuthority.loginRef, discoveryAuthority.login.claim.generation, discoveryAuthority.page,
      { accountProofRef: `account-proof:${"f".repeat(64)}` });
    expect(refusedLogin).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-identity-discovery-cannot-prove" } });
    unresolvedDispatchedLogin(discoveryAuthority.fixture);
    expectNoPromotion(discoveryAuthority.fixture, discoveryAuthority.credentialWrites);
  });

  it("an uncertain discovery dispatch stays RECONCILIATION_REQUIRED (no receipt), promotes nothing, and holds the later proof", async () => {
    const { fixture, credentialWrites, page, loginRef, login } = await discoveryFixture();
    await fixture.repository.settle(loginRef, "worker_login", { ...stoppedReceipt(loginRef, login.claim.generation, now),
      fact: { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: discoveryState(page), mutationIntentRef: loginMutationRef, credentialRef,
        mailboxLeaseRef: null, authStateRef: null, publicUrl: null } as never });   // Root2374 r2: a discovery saves no session
    expect(loginIntent(fixture)).toMatchObject({ status: "RECONCILIATION_REQUIRED", settlementReceiptRef: null, reconciledAt: null });
    expectNoPromotion(fixture, credentialWrites);
    await expect(laterProofCheck(fixture)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });

  // Root2374 r2 (parent 2379): the discovery authority operator must be the run's one-shot approval operator AND its starter.
  it.each([
    ["an authority operator (who also started the run) other than the approval operator", "operator-2", "operator-2"],
    ["a run started by someone other than the authority operator", "someone-else", "operator-1"],
  ])("refuses the discovery claim for %s (ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID)", async (_label, startedBy, operator) => {
    await expect(discoveryFixture(startedBy, operator)).rejects.toThrow("ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID");
  });

  it("a run starter cleared after the claim (SetNull) leaves the discovery unbound and its LOGIN_SUBMIT unresolved", async () => {
    const { fixture, credentialWrites, page, loginRef, login } = await discoveryFixture();
    (fixture.db.attempt.conveyor as any).createdByUserId = null;   // the authority, its pin and the discovery ref are unchanged
    const view = await settleDiscovery(fixture, loginRef, login.claim.generation, page);
    expect(view).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-identity-discovery-unbound" } });
    unresolvedDispatchedLogin(fixture);
    expectNoPromotion(fixture, credentialWrites);
    await expect(laterProofCheck(fixture)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });

  it.each([
    ["is admitted once for the bound operator", "operator-1", "operator-1", 1],
    ["is refused before dispatch when the authority operator changed after the claim", "operator-2", "operator-1", 0],
    ["is refused before dispatch when the run starter was cleared after the claim", "operator-1", null, 0],
    ["is refused before dispatch when only the approval operator differs (authority and starter re-pointed after the claim)", "operator-2", "operator-2", 0],
  ] as const)("a discovery LOGIN_SUBMIT %s", async (_label, operator, starter, admitted) => {
    vi.useFakeTimers({ now, toFake: ["Date"] });   // the authority load checks the lease against the wall clock
    onTestFinished(() => { vi.useRealTimers(); });
    const { fixture } = proofFixture(usernameProofPolicy());
    enableLoginProofRoute(fixture, "USERNAME");
    (fixture.db.attempt.conveyor as any).createdByUserId = "operator-1";
    rewriteAuthority(toDiscovery());
    await observeBoundAccount(fixture);
    const loginRef = fixture.queue.effects.at(-1)!;
    const login = await fixture.repository.claim(loginRef, "worker_login");
    if (!("claim" in login)) throw new Error("expected login claim");
    if (operator !== "operator-1") rewriteAuthority((a) => { a.destination.actorId = operator; });
    (fixture.db.attempt.conveyor as any).createdByUserId = starter;
    const admission = vi.fn(async () => ({ id: "intent-discovery-login" }));
    const authority = new PlatformFulfillmentMutationAuthority(fixture.db as never, { get: () => undefined } as never, { admit: admission } as never);
    const result = authority.admit({ workRef: loginRef, workerId: "worker_login", selectedActionId: "login-submit", pageState: loginSubmitState() });
    if (admitted) await expect(result).resolves.toMatchObject({ mutationIntentRef: "intent-discovery-login", operation: "LOGIN_SUBMIT" });
    else await expect(result).rejects.toThrow("ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID");
    expect(admission).toHaveBeenCalledTimes(admitted);
  });

  it("an uncertain discovery dispatch that carries a saved session reference is stopped without its mutation reference (Root 7af: no session save)", async () => {
    const { fixture, credentialWrites, page, loginRef, login } = await discoveryFixture();
    const view = await fixture.repository.settle(loginRef, "worker_login", { ...stoppedReceipt(loginRef, login.claim.generation, now),
      fact: { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: discoveryState(page), mutationIntentRef: loginMutationRef, credentialRef,
        mailboxLeaseRef: null, authStateRef: "fulfillment_auth_pre_dispatch", publicUrl: null } as never });
    expect(view).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-identity-discovery-session-saved" } });
    unresolvedDispatchedLogin(fixture);
    expectNoPromotion(fixture, credentialWrites);
    await expect(laterProofCheck(fixture)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });

  // Root2374 r2 review (retained reviewer finding 1): the canonical LOGIN insert transaction re-checks the operator itself. The REAL
  // PrismaMutationAdmission runs behind the real authority over this fake DB plus per-test site/permission/target rows. This fixture
  // records no LOGIN plan, so a bound operator passes the operator check and stops at the NEXT existing fence.
  function loginSurfaceState(): StructuredPageState {
    const { hashes: _h, ...rest } = loginSubmitState(); const evidenceRef = rest.evidence[0]!.ref;
    const body: any = { ...rest, page: { ...rest.page, kind: "LOGIN" }, controls: rest.controls.map((c) => ({ ...c, surfaceId: "login-form" })),
      surfaces: [{ surfaceId: "login-form", role: "LOGIN", formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: "/login", active: true, blockers: [],
        readiness: { required: 1, satisfied: 1, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }] };
    return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
  }
  it.each([
    ["passes the operator check for the bound operator (then stops at the next existing fence: no recorded LOGIN plan here)", false, "VNEXT_LOGIN_PROOF_ACTION_NOT_PLANNED"],
    ["refuses when the run starter is cleared between loadAuthority and the canonical transaction", true, "ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID"],
  ] as const)("the canonical discovery LOGIN insert transaction %s", async (_label, clearBetween, code) => {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { fixture } = proofFixture(usernameProofPolicy());
    enableLoginProofRoute(fixture, "USERNAME");
    (fixture.db.attempt.conveyor as any).createdByUserId = "operator-1";
    rewriteAuthority(toDiscovery());
    await observeBoundAccount(fixture);
    const loginRef = fixture.queue.effects.at(-1)!;
    const login = await fixture.repository.claim(loginRef, "worker_login");
    if (!("claim" in login)) throw new Error("expected login claim");
    const db = fixture.db as any; const intentsBefore = fixture.db.mutationIntents.length;
    db.site = { findUnique: async () => ({ id: "site-1", domain: "site.test", url: "https://site.test", status: "active", automationAllowed: true, requiresCaptcha: false,
      requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" }) };
    const permission = { id: "permission-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: null,
      validUntil: new Date(now.getTime() + 3_600_000), createdAt: new Date(now.getTime() - 3_600_000) };
    db.sitePermissionEvidence = { findUnique: async () => permission, findFirst: async () => permission };
    db.targetLink = { ...(db.targetLink ?? {}), findUnique: async () => null };
    const canonical = new PrismaMutationAdmission(fixture.db as never, { get: () => undefined } as never, { enabled: () => true } as never, () => now);
    const between = { admit: async (input: any) => { if (clearBetween) (fixture.db.attempt.conveyor as any).createdByUserId = null; return canonical.admit(input); } };
    const authority = new PlatformFulfillmentMutationAuthority(fixture.db as never, { get: () => undefined } as never, between as never);
    await expect(authority.admit({ workRef: loginRef, workerId: "worker_login", selectedActionId: "login-submit", pageState: loginSurfaceState() })).rejects.toThrow(code);
    expect(fixture.db.mutationIntents).toHaveLength(intentsBefore);
  });

  // Root2692 login-email-confirmation/v1 (synthetic values only): the discovery login's one e-mail confirmation, end to
  // end through the real repository, authority, canonical admission and settlement over the fixture database.
  describe("Root2692 login e-mail confirmation inside the account-proof scope", () => {
    const CODE = "482913";
    const CONFIRMATION_REF = "confirmation-intent-1";
    const capability = (over: Record<string, unknown> = {}) => ({ schema: "veriflow-login-email-confirmation-capability/v1", credentialRef, siteHost: "site.test",
      mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT", maxConfirmationSubmits: 1, expiresAt: new Date(now.getTime() + 3_600_000).toISOString(), ...over });
    const mailboxRow = (over: Record<string, unknown> = {}) => ({ id: "mailbox-1", email: "user@site.test", secretRef: "mail-secret", status: "used", ...over });

    function codeState(observationId = "observation-login-code", over: Record<string, unknown> = {}): StructuredPageState {
      const evidenceRef = `ev:${"e".repeat(64)}` as const;
      const commitRef = `ev:${"c".repeat(64)}` as const;
      const ctl = (controlId: string, semanticRole: "EMAIL_VERIFICATION_CODE" | "UNKNOWN", button: boolean) => ({
        controlId, surfaceId: "verify-form", kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: toSafeAccessibleName(controlId),
        ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole,
        labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`, required: !button, disabled: false,
        completion: button ? "UNKNOWN" : "EMPTY", capabilities: button ? ["CLICK"] : ["FILL"], validation: [] });
      const body: any = {
        schemaVersion: "structured-page-state/v1", observationId, capturedAt: now.toISOString(),
        site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https", origin: "https://site.test", path: "/login/verify", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
        stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
        session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "PENDING", emailVerification: "CODE_AVAILABLE" },
        surfaces: [{ surfaceId: "verify-form", role: "VERIFICATION", formFingerprint: `sha256:${"f".repeat(64)}`, method: "POST", actionPath: "/login/verify", active: true, blockers: [],
          readiness: { required: 1, satisfied: 0, blocking: 1, commitAvailable: false }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [commitRef] } }],
        controls: [ctl("code", "EMAIL_VERIFICATION_CODE", false), ctl("verify", "UNKNOWN", true)],
        actions: [
          { actionId: "fill-code", tool: "FILL", controlId: "code", navigationRef: null, navigation: null, valueRef: "EMAIL_VERIFICATION_CODE", semanticFamily: "FILL:EMAIL_VERIFICATION_CODE", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] },
          { actionId: "submit-code", tool: "CLICK", controlId: "verify", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:VERIFICATION", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [evidenceRef, commitRef] },
        ],
        blockers: [],
        progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
        evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }, { ref: commitRef, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
        ...over,
      };
      return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
    }

    /** The discovery fixture with the capability in the persisted policy, plus the fixture-database tables the
     * confirmation reads (EmailAccount, Site, permission, intent create) and a findFirst/findMany that honour id and
     * operation (the shared fake ignores them). */
    /** `cap` null: no capability key in the policy at all. */
    async function confirmationFixture(cap: unknown = capability(), mailbox: Record<string, unknown> | null = mailboxRow()) {
      const { fixture, credentialWrites } = proofFixture({ ...usernameProofPolicy(), ...(cap === null ? {} : { loginEmailConfirmation: cap }) });
      enableLoginProofRoute(fixture, "USERNAME");
      (fixture.db.attempt.conveyor as any).createdByUserId = "operator-1";
      rewriteAuthority(toDiscovery());
      const claimed = await claimProofLogin(fixture);
      const db = fixture.db as any;
      db.emailAccount = { findUnique: vi.fn(async ({ where }: any) => mailbox && where.id === mailbox.id ? { ...mailbox } : null) };
      db.site = { findUnique: async () => ({ id: "site-1", domain: "site.test", url: "https://site.test", status: "active", automationAllowed: true, requiresCaptcha: false,
        requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" }) };
      const permission = { id: "permission-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: null,
        validUntil: new Date(now.getTime() + 3_600_000), createdAt: new Date(now.getTime() - 3_600_000) };
      db.sitePermissionEvidence = { findUnique: async () => permission, findFirst: async () => permission };
      db.targetLink = { ...(db.targetLink ?? {}), findUnique: async () => null };
      const matches = (row: any, where: any = {}) => (!where.id || row.id === where.id) && (!where.runId || row.runId === where.runId)
        && (!where.siteId || row.siteId === where.siteId) && (!where.fulfillmentRef || row.fulfillmentRef === where.fulfillmentRef)
        && (!where.operation || (typeof where.operation === "string" ? row.operation === where.operation : where.operation.in.includes(row.operation)))
        && (!where.sourceLane || row.sourceLane === where.sourceLane) && (!where.status?.in || where.status.in.includes(row.status));
      db.placementMutationIntent.findFirst = vi.fn(async ({ where }: any = { where: {} }) => fixture.db.mutationIntents.find((row) => matches(row, where)) ?? null);
      db.placementMutationIntent.findMany = vi.fn(async ({ where, take }: any = { where: {} }) => fixture.db.mutationIntents.filter((row) => matches(row, where)).slice(0, take ?? Infinity));
      db.placementMutationIntent.create = vi.fn(async ({ data }: any) => {
        const row = { ...data, id: CONFIRMATION_REF, createdAt: now, dispatchedAt: null, dispatchReceiptRef: null, settlementReceiptRef: null, budgetReservationId: `budget-${CONFIRMATION_REF}` };
        fixture.db.mutationIntents.push(row);
        return row;
      });
      const poll = vi.fn(async (_input: any): Promise<any> => ({ kind: "CODE", code: CODE, receivedAt: new Date(now.getTime() + 5_000) }));
      const service = new PlatformFulfillmentEmailVerificationService(fixture.repository, {} as never, { pollLoginEmailConfirmation: poll } as never);
      return { fixture, credentialWrites, ...claimed, poll, service };
    }

    function clock() {
      vi.useFakeTimers({ now, toFake: ["Date"] });
      onTestFinished(() => { vi.useRealTimers(); });
    }
    function authorityOf(fixture: ReturnType<typeof harness>) {
      const canonical = new PrismaMutationAdmission(fixture.db as never, { get: () => undefined } as never, { enabled: () => true } as never, () => now);
      return new PlatformFulfillmentMutationAuthority(fixture.db as never, { get: () => undefined } as never, canonical);
    }
    type Ctx = Awaited<ReturnType<typeof confirmationFixture>>;
    const waitFor = (ctx: Ctx, over: Record<string, unknown> = {}) =>
      ctx.service.waitLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", loginMutationIntentRef: loginMutationRef, timeoutMs: 60_000, ...over });
    const admitWith = (ctx: Ctx, artifactRef: string, value: string, state = codeState()) =>
      authorityOf(ctx.fixture).admit({ workRef: ctx.loginRef, workerId: "worker_login", selectedActionId: "submit-code", pageState: state, verificationArtifactRef: artifactRef, verificationValue: value });
    /** wait -> admit -> (optionally) consume, as the worker does it. */
    async function admitted(ctx: Ctx, consume = true) {
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error(`expected a code, got ${answer.reason}`);
      const admission = await admitWith(ctx, answer.artifactRef, answer.code);
      if (consume) await ctx.service.consumeLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", artifactRef: answer.artifactRef });
      return { answer, admission };
    }
    const confirmation = (fixture: ReturnType<typeof harness>) => fixture.db.mutationIntents.find((intent) => intent.id === CONFIRMATION_REF);
    const submitted = (dispatch: "CONFIRMED" | "UNCERTAIN" = "CONFIRMED", mutationIntentRef = CONFIRMATION_REF) => ({ loginEmailConfirmation: { state: "SUBMITTED", mutationIntentRef, dispatch, codeFormCleared: true } });
    const noCodeAnywhere = (fixture: ReturnType<typeof harness>) => expect(JSON.stringify([fixture.db.events, fixture.db.mutationIntents, fixture.db.credentials, fixture.db.platformAccounts])).not.toContain(CODE);

    it("delivers the capability in the claim only for the bound credential, host and time; otherwise null; the proof scope is unchanged", async () => {
      const bound = await confirmationFixture();
      expect(bound.login.execution.loginEmailConfirmation).toEqual(capability());
      expect(bound.login.execution.accountProof).toMatchObject({ schema: "authenticated-identity-discovery/v1", purpose: "IDENTITY_DISCOVERY" });
      for (const cap of [capability({ credentialRef: "credential-other" }), capability({ siteHost: "other.test" }), capability({ expiresAt: new Date(now.getTime() - 1).toISOString() }),
        { ...capability(), extra: true }, null]) {
        const other = await confirmationFixture(cap);
        expect(other.login.execution.loginEmailConfirmation).toBeNull();
        expect(other.login.execution.accountProof).toMatchObject({ purpose: "IDENTITY_DISCOVERY" });
      }
    });

    it("waits once on the credential's own mailbox from the login's creation, issues the artifact id only, and renews the claim to hold the wait", async () => {
      const ctx = await confirmationFixture();
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error("expected code");
      expect(answer).toEqual({ kind: "CODE", artifactRef: expect.stringMatching(/^[a-f0-9]{24}$/u), code: CODE });
      expect(answer.artifactRef).not.toBe(mailboxVerificationArtifactId("run-1", CODE));
      expect(ctx.poll).toHaveBeenCalledTimes(1);
      expect(ctx.poll.mock.calls[0]![0]).toEqual({ emailAccountId: "mailbox-1", recipient: "user@site.test", siteHost: "site.test", since: now, timeoutMs: 60_000 });
      const issued = ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED");
      expect(issued).toHaveLength(1);
      expect(issued[0]!.payload).toEqual({ schemaVersion: "fulfillment-login-email-confirmation-artifact/v1", purpose: "LOGIN_EMAIL_CONFIRMATION", fulfillmentRef: ctx.login.claim.fulfillmentRef,
        workRef: ctx.loginRef, artifactId: answer.artifactRef, siteId: "site-1", credentialRef, emailAccountId: "mailbox-1", loginMutationIntentRef: loginMutationRef });
      const renewal = ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED").at(-1)!;
      expect(Date.parse(renewal.payload.claimExpiresAt) - now.getTime()).toBe(180_000);
      noCodeAnywhere(ctx.fixture);
    });

    it("Root2692 integration: the lease binds and renews the claim once BEFORE the wait, never polls, and the wait replays that renewal", async () => {
      const ctx = await confirmationFixture();
      const renewals = () => ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED");
      const before = renewals().length;
      const lease = await ctx.service.leaseLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", loginMutationIntentRef: loginMutationRef });
      expect(lease).toEqual({ kind: "READY", claimExpiresAt: new Date(now.getTime() + 180_000).toISOString() });
      expect(renewals()).toHaveLength(before + 1);
      expect(ctx.poll).not.toHaveBeenCalled();
      expect(ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED")).toHaveLength(0);
      expect(await waitFor(ctx)).toMatchObject({ kind: "CODE" });
      expect(renewals()).toHaveLength(before + 1);
      expect(await ctx.service.leaseLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", loginMutationIntentRef: "mutation-other" }))
        .toEqual({ kind: "UNAVAILABLE", reason: "LOGIN_INTENT_UNBOUND" });
      noCodeAnywhere(ctx.fixture);
    });

    it("clamps the requested wait to the backend bounds and the renewed claim", async () => {
      const ctx = await confirmationFixture();
      await waitFor(ctx, { timeoutMs: 1 });
      await waitFor(ctx, { timeoutMs: 10_000_000 });
      await waitFor(ctx, { timeoutMs: "x" });
      expect(ctx.poll.mock.calls.map((call) => call[0].timeoutMs)).toEqual([5_000, 120_000, 120_000]);
    });

    it.each([
      ["no capability", null, mailboxRow(), {}, "CAPABILITY_INVALID"],
      ["an expired capability", capability({ expiresAt: new Date(now.getTime() - 1).toISOString() }), mailboxRow(), {}, "CAPABILITY_INVALID"],
      ["another credential's capability", capability({ credentialRef: "credential-other" }), mailboxRow(), {}, "CAPABILITY_INVALID"],
      ["an unknown login intent", capability(), mailboxRow(), { loginMutationIntentRef: "mutation-unknown" }, "LOGIN_INTENT_UNBOUND"],
      ["a non-login intent (the original registration)", capability(), mailboxRow(), { loginMutationIntentRef: registrationMutationRef }, "LOGIN_INTENT_UNBOUND"],
      ["a malformed intent ref", capability(), mailboxRow(), { loginMutationIntentRef: "bad ref!" }, "LOGIN_INTENT_UNBOUND"],
      ["a disabled mailbox", capability(), mailboxRow({ status: "disabled" }), {}, "MAILBOX_UNAVAILABLE"],
      ["a mailbox without a secret reference", capability(), mailboxRow({ secretRef: null }), {}, "MAILBOX_UNAVAILABLE"],
      ["a missing mailbox row", capability(), null, {}, "MAILBOX_UNAVAILABLE"],
    ] as const)("answers UNAVAILABLE for %s without polling or recording anything", async (_label, cap, mailbox, over, reason) => {
      const ctx = await confirmationFixture(cap, mailbox as never);
      const before = ctx.fixture.db.events.length;
      await expect(waitFor(ctx, over)).resolves.toEqual({ kind: "UNAVAILABLE", reason });
      expect(ctx.poll).not.toHaveBeenCalled();
      expect(ctx.fixture.db.events).toHaveLength(before);
    });

    it.each([
      ["no bound mailbox", (credential: any) => { credential.emailAccountId = null; }],
      ["a credential of another site", (credential: any) => { credential.siteId = "site-2"; }],
    ])("answers MAILBOX_UNBOUND for %s", async (_label, mutate) => {
      const ctx = await confirmationFixture();
      mutate(ctx.fixture.db.credentials.find((row) => row.id === credentialRef));
      await expect(waitFor(ctx)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAILBOX_UNBOUND" });
      expect(ctx.poll).not.toHaveBeenCalled();
    });

    it("answers LOGIN_INTENT_UNBOUND for a login intent of another attempt, fulfillment or already settled", async () => {
      for (const mutate of [(row: any) => { row.conveyorAttemptId = "attempt-other"; }, (row: any) => { row.status = "SETTLED"; }, (row: any) => { row.fulfillmentRef = "fulfillment-other"; }]) {
        const ctx = await confirmationFixture();
        mutate(loginIntent(ctx.fixture));
        await expect(waitFor(ctx)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "LOGIN_INTENT_UNBOUND" });
        expect(ctx.poll).not.toHaveBeenCalled();
      }
    });

    it("refuses a work that is not CLEAN_LOGIN (409) and polls nothing", async () => {
      const ctx = await confirmationFixture();
      const observeRef = ctx.fixture.queue.effects[0]!;
      await expect(ctx.service.waitLoginEmailConfirmation({ workRef: observeRef, workerId: "worker_observe", loginMutationIntentRef: loginMutationRef })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_WORK_KIND_INVALID");
      await expect(ctx.service.consumeLoginEmailConfirmation({ workRef: observeRef, workerId: "worker_observe", artifactRef: "a".repeat(24) })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_WORK_KIND_INVALID");
      expect(ctx.poll).not.toHaveBeenCalled();
    });

    it("refuses a stale claim (another worker) with the 409 fence and polls nothing", async () => {
      const ctx = await confirmationFixture();
      await expect(waitFor(ctx, { workerId: "worker_other" })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE");
      expect(ctx.poll).not.toHaveBeenCalled();
    });

    it.each([
      ["NO_FRESH_CODE"], ["AMBIGUOUS_CODE"], ["UNSAFE_MESSAGE"], ["MAIL_AUTH_FAILED"], ["MAIL_POLL_FAILED"],
    ] as const)("passes the backend's %s through as a 200 answer and records nothing", async (reason) => {
      const ctx = await confirmationFixture();
      ctx.poll.mockResolvedValueOnce({ kind: "UNAVAILABLE", reason });
      const before = ctx.fixture.db.events.filter((event) => event.eventType !== "FULFILLMENT_WORK_CLAIM_RENEWED").length;
      await expect(waitFor(ctx)).resolves.toEqual({ kind: "UNAVAILABLE", reason });
      expect(ctx.fixture.db.events.filter((event) => event.eventType !== "FULFILLMENT_WORK_CLAIM_RENEWED")).toHaveLength(before);
    });

    it("answers MAIL_POLL_FAILED when the backend throws, NO_FRESH_CODE for a code older than the login and UNSAFE_MESSAGE for a non-numeric one", async () => {
      const ctx = await confirmationFixture();
      ctx.poll.mockRejectedValueOnce(new Error("imap exploded with secret text"));
      await expect(waitFor(ctx)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAIL_POLL_FAILED" });
      ctx.poll.mockResolvedValueOnce({ kind: "CODE", code: CODE, receivedAt: new Date(now.getTime() - 60_000) });
      await expect(waitFor(ctx)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "NO_FRESH_CODE" });
      ctx.poll.mockResolvedValueOnce({ kind: "CODE", code: "12ab34", receivedAt: new Date(now.getTime() + 1_000) });
      await expect(waitFor(ctx)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "UNSAFE_MESSAGE" });
      expect(ctx.fixture.db.events.some((event) => event.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_ISSUED")).toBe(false);
    });

    it("admits ONE LOGIN_EMAIL_CONFIRMATION_SUBMIT inside the discovery scope with the capability, claims the artifact, and refuses a second", async () => {
      clock();
      const ctx = await confirmationFixture();
      const { answer, admission } = await admitted(ctx, false);
      expect(admission).toMatchObject({ mutationIntentRef: CONFIRMATION_REF, operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT", selectedActionId: "submit-code" });
      expect(confirmation(ctx.fixture)).toMatchObject({ operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT", mutationClass: "LOGIN_EMAIL_CONFIRMATION_SUBMIT", status: "PREPARED", fulfillmentRef: ctx.login.claim.fulfillmentRef, logicalMutationOrdinal: 1 });
      const claim = ctx.fixture.db.events.find((event) => event.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED")!;
      expect(claim.payload).toMatchObject({ artifactId: answer.artifactRef, mutationIntentRef: CONFIRMATION_REF, loginMutationIntentRef: loginMutationRef, workRef: ctx.loginRef, credentialRef, purpose: "LOGIN_EMAIL_CONFIRMATION" });
      await expect(admitWith(ctx, answer.artifactRef, answer.code, codeState("observation-login-code-2"))).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ALREADY_ADMITTED");
      await expect(waitFor(ctx)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "CAPABILITY_INVALID" });   // at most one, ever
      expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toHaveLength(1);
      noCodeAnywhere(ctx.fixture);
    });

    it("admits the worker's own observation of the code page (LOGGING_IN, e-mail state NOT_REQUIRED, code already filled)", async () => {
      clock();
      const ctx = await confirmationFixture();
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error("expected code");
      const base = codeState();
      const workerState = codeState("observation-login-code-worker", { stage: "LOGGING_IN", session: { ...base.session, emailVerification: "NOT_REQUIRED" },
        controls: base.controls.map((control) => control.controlId === "code" ? { ...control, completion: "PRESENT" } : control) });
      await expect(admitWith(ctx, answer.artifactRef, answer.code, workerState)).resolves.toMatchObject({ operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT", mutationIntentRef: CONFIRMATION_REF });
    });

    it("refuses the confirmation in the proof scope without an applicable capability (ACCOUNT_PROOF_WORK_FORBIDDEN), and admits nothing", async () => {
      clock();
      const ctx = await confirmationFixture();
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error("expected code");
      ctx.fixture.db.attempt.conveyor.policy = { ...ctx.fixture.db.attempt.conveyor.policy, loginEmailConfirmation: capability({ credentialRef: "credential-other" }) };
      await expect(admitWith(ctx, answer.artifactRef, answer.code)).rejects.toThrow("ACCOUNT_PROOF_WORK_FORBIDDEN");
      delete (ctx.fixture.db.attempt.conveyor.policy as any).loginEmailConfirmation;
      await expect(admitWith(ctx, answer.artifactRef, answer.code)).rejects.toThrow("ACCOUNT_PROOF_WORK_FORBIDDEN");
      expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toEqual([]);
    });

    it("the canonical admission transaction re-checks the capability against the proof credential (defence behind the authority)", async () => {
      clock();
      const ctx = await confirmationFixture();
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error("expected code");
      const canonical = new PrismaMutationAdmission(ctx.fixture.db as never, { get: () => undefined } as never, { enabled: () => true } as never, () => now);
      let captured: any = null;
      const capture = { admit: async (input: any) => { captured = input; return { id: "captured", platformAccountId: null }; } };
      await new PlatformFulfillmentMutationAuthority(ctx.fixture.db as never, { get: () => undefined } as never, capture as never)
        .admit({ workRef: ctx.loginRef, workerId: "worker_login", selectedActionId: "submit-code", pageState: codeState(), verificationArtifactRef: answer.artifactRef, verificationValue: answer.code });
      expect(captured).toMatchObject({ operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT", verificationArtifactRef: answer.artifactRef });
      expect(JSON.stringify(captured)).not.toContain(answer.code);
      ctx.fixture.db.attempt.conveyor.policy = { ...ctx.fixture.db.attempt.conveyor.policy, loginEmailConfirmation: capability({ expiresAt: new Date(now.getTime() - 1).toISOString() }) };
      const binder = vi.fn();
      await expect(canonical.admit(captured, { bindLoginEmailConfirmationTx: binder })).rejects.toThrow("ACCOUNT_PROOF_WORK_FORBIDDEN");
      expect(binder).not.toHaveBeenCalled();
      expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toEqual([]);
    });

    it("refuses to consume an artifact whose confirmation intent is no longer PREPARED or DISPATCHED", async () => {
      clock();
      const ctx = await confirmationFixture();
      const { answer } = await admitted(ctx, false);
      confirmation(ctx.fixture)!.status = "CANCELLED";
      await expect(ctx.service.consumeLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", artifactRef: answer.artifactRef })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ADMITTED");
    });

    it.each([
      ["a wrong value", (artifactRef: string) => [artifactRef, "000000"], "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_VALUE_MISMATCH"],
      ["a non-numeric value", (artifactRef: string) => [artifactRef, "https://site.test/verify"], "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_VALUE_MISMATCH"],
      ["an artifact never issued", () => [mailboxVerificationArtifactId("run-1", "999999"), "999999"], "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ISSUED"],
    ] as const)("refuses %s in the binder and rolls the intent back", async (_label, pick, code) => {
      clock();
      const ctx = await confirmationFixture();
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error("expected code");
      const [artifactRef, value] = pick(answer.artifactRef);
      await expect(admitWith(ctx, artifactRef, value)).rejects.toThrow(code);
      expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toEqual([]);
      expect(ctx.fixture.db.events.some((event) => event.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED")).toBe(false);
    });

    it("refuses a confirmation whose login intent is no longer PREPARED or DISPATCHED", async () => {
      clock();
      const ctx = await confirmationFixture();
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error("expected code");
      loginIntent(ctx.fixture)!.status = "SETTLED";
      await expect(admitWith(ctx, answer.artifactRef, answer.code)).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_LOGIN_INTENT_UNBOUND");
      expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toEqual([]);
    });

    it("consumes the admitted artifact once (a replay answers claimed:false) and refuses one never admitted", async () => {
      clock();
      const ctx = await confirmationFixture();
      const { answer } = await admitted(ctx, false);
      const consume = (artifactRef: string) => ctx.service.consumeLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", artifactRef });
      await expect(consume(answer.artifactRef)).resolves.toEqual({ artifactRef: answer.artifactRef, claimed: true });
      await expect(consume(answer.artifactRef)).resolves.toEqual({ artifactRef: answer.artifactRef, claimed: false });
      await expect(consume("f".repeat(24))).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ADMITTED");
      await expect(ctx.service.consumeLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_other", artifactRef: answer.artifactRef })).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE");
      expect(ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONSUMED")).toHaveLength(1);
      expect(confirmation(ctx.fixture)!.status).toBe("PREPARED");
    });

    it("SUBMITTED+CONFIRMED on the discovery fact SETTLES the confirmation (dispatch known) and the login, stops unproven, promotes nothing", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx);
      const view = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, submitted());
      expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "account-identity-discovery:candidates" } });
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "SETTLED", reconciliationCode: "IDENTITY_DISCOVERY_OBSERVED", settlementReceiptRef: mutationSettlementReceiptRef(CONFIRMATION_REF, "IDENTITY_DISCOVERY_OBSERVED") });
      expect(loginIntent(ctx.fixture)).toMatchObject({ status: "SETTLED", reconciliationCode: "IDENTITY_DISCOVERY_OBSERVED" });
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
      const settled = ctx.fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === ctx.loginRef)!;
      expect(settled.payload.fact.loginEmailConfirmation).toEqual(submitted().loginEmailConfirmation);
      noCodeAnywhere(ctx.fixture);
    });

    it("SUBMITTED+UNCERTAIN leaves the confirmation RECONCILIATION_REQUIRED (never resubmitted) while the observed login settles", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx);
      await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, submitted("UNCERTAIN"));
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "RECONCILIATION_REQUIRED", settlementReceiptRef: null, reconciledAt: null });
      expect(loginIntent(ctx.fixture)).toMatchObject({ status: "SETTLED" });
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
    });

    it("a report on an uncertain login dispatch leaves both intents RECONCILIATION_REQUIRED", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx);
      await ctx.fixture.repository.settle(ctx.loginRef, "worker_login", { ...stoppedReceipt(ctx.loginRef, ctx.login.claim.generation, now),
        fact: { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: discoveryState(ctx.page), mutationIntentRef: loginMutationRef, credentialRef,
          mailboxLeaseRef: null, authStateRef: null, publicUrl: null, ...submitted("CONFIRMED") } as never });
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN" });
      expect(loginIntent(ctx.fixture)).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
    });

    it("NOT_DISPATCHED cancels the never-dispatched confirmation and states email-code-not-dispatched", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, false);
      const view = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page,
        { loginEmailConfirmation: { state: "NOT_DISPATCHED", mutationIntentRef: CONFIRMATION_REF, reason: "PAGE_CHANGED" } });
      expect(view).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "account-identity-discovery:email-code-not-dispatched" } });
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "CANCELLED", dispatchedAt: null, dispatchReceiptRef: null, reconciliationCode: "MUTATION_DISPATCH_NOT_STARTED" });
      expect(loginIntent(ctx.fixture)).toMatchObject({ status: "SETTLED" });
    });

    it.each([
      ["REQUIRED_NO_CAPABILITY", { state: "REQUIRED_NO_CAPABILITY" }, "account-identity-discovery:email-code-required"],
      ["UNAVAILABLE", { state: "UNAVAILABLE", reason: "NO_FRESH_CODE" }, "account-identity-discovery:email-code-unavailable"],
    ] as const)("a %s report without any confirmation states its diagnostic and settles only the login", async (_label, report, diagnosticRef) => {
      const ctx = await confirmationFixture();
      const view = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, { loginEmailConfirmation: report });
      expect(view).toMatchObject({ result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef } });
      expect(loginIntent(ctx.fixture)).toMatchObject({ status: "SETTLED" });
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
    });

    it.each([
      ["no report although a confirmation was admitted", () => ({})],
      ["a report that claims no capability although one was admitted", () => ({ loginEmailConfirmation: { state: "REQUIRED_NO_CAPABILITY" } })],
      ["a report naming the login intent", () => submitted("CONFIRMED", loginMutationRef)],
      ["a report naming an unknown intent", () => submitted("CONFIRMED", "confirmation-other")],
    ])("stops login-email-confirmation-unbound on %s, keeps the login unresolved and settles the consumed confirmation RECONCILIATION_REQUIRED (Root2722)", async (_label, over) => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx);
      const view = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, over());
      expect(view).toMatchObject({ result: { kind: "STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "login-email-confirmation-unbound" } });
      expect(confirmation(ctx.fixture)!.status).toBe("RECONCILIATION_REQUIRED");
      unresolvedDispatchedLogin(ctx.fixture);
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
    });

    it("stops unbound when SUBMITTED is reported for an artifact that was never consumed", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, false);
      const view = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, submitted());
      expect(view).toMatchObject({ result: { diagnosticRef: "login-email-confirmation-unbound" } });
      // Root2722: a click the worker itself reported is never CANCELLED, even without the CONSUMED marker.
      expect(confirmation(ctx.fixture)!.status).toBe("RECONCILIATION_REQUIRED");
      unresolvedDispatchedLogin(ctx.fixture);
    });

    // Root2722 item A: an opaque reference with an in-process value binding (new login flow only).
    it("issues an unpredictable reference never derived from the code, and nothing durable holds the code or any digest of it", async () => {
      const ctx = await confirmationFixture();
      const first = await waitFor(ctx);
      const second = await waitFor(ctx);
      if (first.kind !== "CODE" || second.kind !== "CODE") throw new Error("expected codes");
      expect(first.code).toBe(CODE);
      expect(second.code).toBe(CODE);
      expect(first.artifactRef).toMatch(/^[a-f0-9]{24}$/u);
      expect(first.artifactRef).not.toBe(second.artifactRef);
      for (const ref of [first.artifactRef, second.artifactRef]) expect(ref).not.toBe(mailboxVerificationArtifactId("run-1", CODE));
      const durable = JSON.stringify([ctx.fixture.db.events, ctx.fixture.db.mutationIntents]);
      const sha = (value: string) => createHash("sha256").update(value).digest("hex");
      for (const forbidden of [CODE, sha(CODE), sha(CODE).slice(0, 24), sha(`run-1|${CODE}`).slice(0, 24), mailboxVerificationArtifactId("run-1", CODE)]) expect(durable).not.toContain(forbidden);
      expect(loginEmailConfirmationBindingCount(now.getTime())).toBeGreaterThanOrEqual(2);
    });

    it("fails closed with BINDING_MISSING when the in-process binding is gone (API restart or another instance), admitting nothing", async () => {
      clock();
      const ctx = await confirmationFixture();
      const answer = await waitFor(ctx);
      if (answer.kind !== "CODE") throw new Error("expected code");
      clearLoginEmailConfirmationBindings();
      await expect(admitWith(ctx, answer.artifactRef, answer.code)).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING");
      expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toEqual([]);
      expect(ctx.fixture.db.events.some((event) => event.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIMED")).toBe(false);
    });

    it("forgets the binding after a successful consume (single use) and on the work's terminal settlement", async () => {
      clock();
      const ctx = await confirmationFixture();
      const { answer } = await admitted(ctx, false);
      expect(loginEmailConfirmationBinding(answer.artifactRef, now.getTime())).not.toBeNull();
      await ctx.service.consumeLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", artifactRef: answer.artifactRef });
      expect(loginEmailConfirmationBinding(answer.artifactRef, now.getTime())).toBeNull();
      const other = await waitFor(ctx);   // the work's claim is still live; a second issue (never admitted) is forgotten on settlement
      if (other.kind !== "UNAVAILABLE") throw new Error("a second wait after admission answers CAPABILITY_INVALID");
      const again = await confirmationFixture();
      const issued = await waitFor(again);
      if (issued.kind !== "CODE") throw new Error("expected code");
      await settleDiscovery(again.fixture, again.loginRef, again.login.claim.generation, again.page, { loginEmailConfirmation: { state: "UNAVAILABLE", reason: "NO_FRESH_CODE" } });
      expect(loginEmailConfirmationBinding(issued.artifactRef, now.getTime())).toBeNull();
    });

    // Root2722 item B: terminal and recovery lifecycle of an admitted confirmation.
    const settleTwice = async (ctx: Ctx, over: Record<string, unknown>) => {
      const first = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, over);
      const second = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, over);
      expect(second).toEqual(first);
      return first;
    };

    it("lost admit reply: the worker reports no confirmation, the work stops unbound and the never-consumed intent is CANCELLED (idempotent)", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, false);
      const view = await settleTwice(ctx, { loginEmailConfirmation: { state: "UNAVAILABLE", reason: "CALLBACK_FAILED" } });
      expect(view).toMatchObject({ result: { kind: "STOPPED", disposition: "INDETERMINATE", next: "OPERATOR", diagnosticRef: "login-email-confirmation-unbound" } });
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "CANCELLED", dispatchedAt: null, dispatchReceiptRef: null, reconciliationCode: "MUTATION_DISPATCH_NOT_STARTED",
        settlementReceiptRef: mutationSettlementReceiptRef(CONFIRMATION_REF, "MUTATION_DISPATCH_NOT_STARTED") });
      unresolvedDispatchedLogin(ctx.fixture);
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
    });

    it("lost consume reply: the consumed (possibly clicked) intent becomes RECONCILIATION_REQUIRED, never resubmitted (idempotent)", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, true);
      await settleTwice(ctx, { loginEmailConfirmation: { state: "UNAVAILABLE", reason: "CALLBACK_FAILED" } });
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN", settlementReceiptRef: null, reconciledAt: null });
      unresolvedDispatchedLogin(ctx.fixture);
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
    });

    it("Root2966: a CALLBACK_FAILED report keeps its closed callbackFailure token in the settled fact; a malformed token is never persisted", async () => {
      clock();
      const ctx = await confirmationFixture();
      const report = { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "WAIT_HTTP_4XX" };
      await settleTwice(ctx, { loginEmailConfirmation: report });
      const settled = ctx.fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === ctx.loginRef)!;
      expect(settled.payload.fact.loginEmailConfirmation).toEqual(report);
      noCodeAnywhere(ctx.fixture);
      const bad = await confirmationFixture();
      await settleDiscovery(bad.fixture, bad.loginRef, bad.login.claim.generation, bad.page,
        { loginEmailConfirmation: { ...report, callbackFailure: "WAIT_HTTP_4XX:LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE" } }).then((value) => value, (error: unknown) => error);
      expect(JSON.stringify(bad.fixture.db.events)).not.toContain("LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE");
      expect(bad.fixture.db.events.some((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.fact?.loginEmailConfirmation)).toBe(false);
    });

    it("Root2997: a listed callbackRefusal beside an HTTP-class token is kept in the settled fact; an unlisted one is never persisted", async () => {
      clock();
      const ctx = await confirmationFixture();
      const report = { state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: "ADMIT_HTTP_4XX", callbackRefusal: "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING" };
      await settleTwice(ctx, { loginEmailConfirmation: report });
      const settled = ctx.fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === ctx.loginRef)!;
      expect(settled.payload.fact.loginEmailConfirmation).toEqual(report);
      noCodeAnywhere(ctx.fixture);
      const bad = await confirmationFixture();
      await settleDiscovery(bad.fixture, bad.loginRef, bad.login.claim.generation, bad.page,
        { loginEmailConfirmation: { ...report, callbackRefusal: "SOME_UNLISTED_REFUSAL" } }).then((value) => value, (error: unknown) => error);
      expect(JSON.stringify(bad.fixture.db.events)).not.toContain("SOME_UNLISTED_REFUSAL");
    });

    it("worker crash after the click (claim and work expiry, no receipt): terminalization settles the consumed confirmation RECONCILIATION_REQUIRED, once", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, true);
      const later = new Date(now.getTime() + 2 * 60 * 60_000);
      (ctx.fixture.repository as any).now = () => later;
      await expect(ctx.fixture.repository.claim(ctx.loginRef, "worker_login")).resolves.toEqual({ state: "COMPLETED" });
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN" });
      const settled = ctx.fixture.db.events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && event.payload.workRef === ctx.loginRef)!;
      expect(settled.payload).toMatchObject({ workerId: "system-recovery", fact: { kind: "WORK_STOPPED", disposition: "INDETERMINATE", next: "OPERATOR" } });
      const before = structuredClone(ctx.fixture.db.mutationIntents);
      await expect(ctx.fixture.repository.claim(ctx.loginRef, "worker_login")).resolves.toEqual({ state: "COMPLETED" });
      expect(ctx.fixture.db.mutationIntents).toEqual(before);
    });

    it("worker crash before the click (claim and work expiry, no consume): terminalization CANCELS the confirmation", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, false);
      (ctx.fixture.repository as any).now = () => new Date(now.getTime() + 2 * 60 * 60_000);
      await ctx.fixture.repository.claim(ctx.loginRef, "worker_login");
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "CANCELLED", reconciliationCode: "MUTATION_DISPATCH_NOT_STARTED" });
    });

    it("crash recovery: the re-claimed login reconciles read-only (no capability) and its settlement applies the rule to the confirmation, once", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, true);
      (ctx.fixture.repository as any).now = () => new Date(now.getTime() + 200_000);
      const recovered = await ctx.fixture.repository.claim(ctx.loginRef, "worker_recovery");
      if (!("claim" in recovered)) throw new Error("expected a recovery claim");
      expect(recovered.claim).toMatchObject({ kind: "RECONCILE", claimAttempt: 2 });
      expect(recovered.execution.loginEmailConfirmation).toBeNull();
      const receipt = { ...stoppedReceipt(ctx.loginRef, recovered.claim.generation, now),
        fact: { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS", pageState: discoveryState(ctx.page), publicUrl: null } as never };
      const first = await ctx.fixture.repository.settle(ctx.loginRef, "worker_recovery", receipt);
      const second = await ctx.fixture.repository.settle(ctx.loginRef, "worker_recovery", receipt);
      expect(second).toEqual(first);
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "RECONCILIATION_REQUIRED", reconciliationCode: "MUTATION_DISPATCH_UNCERTAIN" });
      // The pre-existing crash-recovery context records its deterministic auth-state reference in the state; nothing is
      // promoted or confirmed (unchanged behaviour, not part of this rule).
      expect(ctx.credentialWrites).toEqual([]);
      expect(ctx.fixture.db.platformAccounts).toEqual([]);
      expect(ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").some((event) => event.payload.state.milestone === "ACCOUNT_PROVEN")).toBe(false);
    });

    it("operator disposition: the existing reconciliation owner closes a finished run's RECONCILIATION_REQUIRED confirmation as INDETERMINATE, once", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, true);
      await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, submitted("UNCERTAIN"));
      expect(confirmation(ctx.fixture)!.status).toBe("RECONCILIATION_REQUIRED");
      const loginBefore = structuredClone(loginIntent(ctx.fixture));
      const requestsBefore = ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").length;
      const attemptBefore = { status: ctx.fixture.db.attempt.status, outcome: ctx.fixture.db.attempt.outcome };
      const disposed = await ctx.fixture.repository.reauthorizeReadOnlyReconciliation("run-1", "operator-1", "Close the indeterminate login confirmation");
      expect(disposed).toEqual({ state: "INDETERMINATE_DISPOSED", runId: "run-1", mutationIntentId: CONFIRMATION_REF, operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT" });
      expect(confirmation(ctx.fixture)).toMatchObject({ status: "SETTLED", reconciliationCode: "INDETERMINATE", settlementReceiptRef: mutationReconciliationReceiptRef(CONFIRMATION_REF, "INDETERMINATE") });
      expect(loginIntent(ctx.fixture)).toEqual(loginBefore);
      expect({ status: ctx.fixture.db.attempt.status, outcome: ctx.fixture.db.attempt.outcome }).toEqual(attemptBefore);
      expect(ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED")).toHaveLength(requestsBefore);
      const event = ctx.fixture.db.events.find((row) => row.eventType === "FULFILLMENT_LOGIN_EMAIL_CONFIRMATION_DISPOSED")!;
      expect(event.payload).toMatchObject({ mutationIntentRef: CONFIRMATION_REF, disposition: "INDETERMINATE", actorId: "operator-1" });
      expectNoPromotion(ctx.fixture, ctx.credentialWrites);
      noCodeAnywhere(ctx.fixture);
      // Once: the closed intent is no longer pending, so the call falls through to the unchanged placement recovery.
      const after = structuredClone(ctx.fixture.db.mutationIntents);
      await expect(ctx.fixture.repository.reauthorizeReadOnlyReconciliation("run-1", "operator-1", "again")).rejects.toThrow(/FULFILLMENT_RECONCILIATION_RECOVERY_/u);
      expect(ctx.fixture.db.mutationIntents).toEqual(after);
      // Never a second confirmation for this fulfillment, by any path.
      await expect(admitWith(ctx, "a".repeat(24), CODE, codeState("observation-after-disposal"))).rejects.toThrow();
      await expect(waitFor(ctx)).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_WORK_ALREADY_SETTLED");
      expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toHaveLength(1);
    });

    it("operator disposition refuses while the run is still active (the login is being reconciled)", async () => {
      clock();
      const ctx = await confirmationFixture();
      await admitted(ctx, true);
      await ctx.fixture.repository.settle(ctx.loginRef, "worker_login", { ...stoppedReceipt(ctx.loginRef, ctx.login.claim.generation, now),
        fact: { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: discoveryState(ctx.page), mutationIntentRef: loginMutationRef, credentialRef,
          mailboxLeaseRef: null, authStateRef: null, publicUrl: null, ...submitted("CONFIRMED") } as never });
      expect(confirmation(ctx.fixture)!.status).toBe("RECONCILIATION_REQUIRED");
      await expect(ctx.fixture.repository.reauthorizeReadOnlyReconciliation("run-1", "operator-1", "Too early")).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_DISPOSITION_RUN_ACTIVE");
      expect(confirmation(ctx.fixture)!.status).toBe("RECONCILIATION_REQUIRED");
    });


    it("an invalid report is today's invalid fact (fulfillment-receipt-contract-invalid), with nothing settled", async () => {
      const ctx = await confirmationFixture();
      const view = await settleDiscovery(ctx.fixture, ctx.loginRef, ctx.login.claim.generation, ctx.page, { loginEmailConfirmation: { state: "SUBMITTED", mutationIntentRef: CONFIRMATION_REF, dispatch: "CONFIRMED", codeFormCleared: true, code: CODE } });
      expect(view).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "fulfillment-receipt-contract-invalid" } });
      unresolvedDispatchedLogin(ctx.fixture);
    });

    // Root3498 C1: the same capability on an ordinary FULL_FLOW run (no account-proof scope) of the one confirmed existing
    // credential. Intake gating is the only change; claim, admission and settlement below are the unchanged generic code.
    describe("Root3498 C1: inside a FULL_FLOW run of a confirmed existing credential", () => {
      const FULL_CREDENTIAL = "credential-full-flow";
      const fullCapability = (over: Record<string, unknown> = {}) => capability({ credentialRef: FULL_CREDENTIAL, ...over });

      /** `cap` null: no capability key. The route is a KNOWN approved adapter, as an approved FULL_FLOW canary leaves it. */
      async function fullFlowFixture(cap: unknown = fullCapability(), mailbox: Record<string, unknown> | null = mailboxRow(), opts: { identifier?: "EMAIL" | "USERNAME"; provisioned?: boolean } = {}) {
        const fixture = harness(() => now);
        Object.assign(fixture.db.attempt.conveyor.policy, { maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 1,
          existingAccountsByDomain: { "site.test": { credentialId: FULL_CREDENTIAL, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginEntrypoint: "https://site.test/login", loginIdentifierRef: opts.identifier ?? "EMAIL" } },
          ...(cap === null ? {} : { loginEmailConfirmation: cap }) });
        fixture.db.credentials.push(opts.provisioned
          ? { ...submittedCredential(), id: FULL_CREDENTIAL, status: "confirmed", confirmedAt: now, emailAccount: mailbox ?? null }
          : { id: FULL_CREDENTIAL, siteId: "site-1", secretRef: "synthetic-credential", status: "confirmed", confirmedAt: now, emailAccountId: "mailbox-1", emailAccount: mailbox ?? null });
        const contract = vnextSemanticContract();
        Object.assign(fixture.db.attempt, { route: "KNOWN", adapterVersionId: "version-one", blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" }, adapterVersion: {
          id: "version-one", adapterId: "adapter-one", contract, adapter: { id: "adapter-one", type: "exact", status: "production" },
          bindings: [{ domain: "site.test", adapterId: "adapter-one", adapterVersionId: "version-one" }],
          vnextApproval: { revokedAt: null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId } } });
        const { observed, page, observeRef } = await observeBoundAccount(fixture, FULL_CREDENTIAL);
        const loginRef = fixture.queue.effects.at(-1)!;
        const login = await fixture.repository.claim(loginRef, "worker_login");
        if (!("claim" in login)) throw new Error("expected login claim");
        fixture.db.mutationIntents.unshift({
          id: loginMutationRef, runId: "run-1", conveyorAttemptId: "attempt-1", siteId: "site-1", targetLinkId: null,
          idempotencyKey: `mutation:${createHash("sha256").update(`${login.claim.fulfillmentRef}:LOGIN_SUBMIT:1`).digest("hex")}`,
          logicalMutationOrdinal: 1, writerId: "platform-mutation-admission", contextGeneration: page.session.contextGeneration,
          fulfillmentRef: login.claim.fulfillmentRef, operation: "LOGIN_SUBMIT", observationId: page.observationId,
          currentEvidenceHash: page.hashes.executionStateHash, status: "DISPATCHED", sourceLane: "VNEXT", mutationGeneration: 1,
          createdAt: now, dispatchedAt: now, dispatchReceiptRef: `dispatch:${createHash("sha256").update(loginMutationRef).digest("hex")}`,
          budgetReservationId: `budget-${loginMutationRef}`, executionGrantId: `grant-${loginMutationRef}`,
        });
        fixture.db.run.version += 1;
        fixture.db.events.push({ id: structuredPageStateEventId(loginRef, page), runId: "run-1", eventType: "STRUCTURED_PAGE_STATE", sequence: fixture.db.run.version, payload: page });
        const db = fixture.db as any;
        db.emailAccount = { findUnique: vi.fn(async ({ where }: any) => mailbox && where.id === mailbox.id ? { ...mailbox } : null) };
        db.site = { findUnique: async () => ({ id: "site-1", domain: "site.test", url: "https://site.test", status: "active", automationAllowed: true, requiresCaptcha: false,
          requiresProxy: false, disabledUntil: null, permissionSource: "synthetic" }) };
        const permission = { id: "permission-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: null,
          validUntil: new Date(now.getTime() + 3_600_000), createdAt: new Date(now.getTime() - 3_600_000) };
        db.sitePermissionEvidence = { findUnique: async () => permission, findFirst: async () => permission };
        db.targetLink = { ...(db.targetLink ?? {}), findUnique: async () => null };
        const matches = (row: any, where: any = {}) => (!where.id || row.id === where.id) && (!where.runId || row.runId === where.runId)
          && (!where.siteId || row.siteId === where.siteId) && (!where.fulfillmentRef || row.fulfillmentRef === where.fulfillmentRef)
          && (!where.operation || (typeof where.operation === "string" ? row.operation === where.operation : where.operation.in.includes(row.operation)))
          && (!where.sourceLane || row.sourceLane === where.sourceLane) && (!where.status?.in || where.status.in.includes(row.status));
        db.placementMutationIntent.findFirst = vi.fn(async ({ where }: any = { where: {} }) => fixture.db.mutationIntents.find((row) => matches(row, where)) ?? null);
        db.placementMutationIntent.findMany = vi.fn(async ({ where, take }: any = { where: {} }) => fixture.db.mutationIntents.filter((row) => matches(row, where)).slice(0, take ?? Infinity));
        db.placementMutationIntent.create = vi.fn(async ({ data }: any) => {
          const row = { ...data, id: CONFIRMATION_REF, createdAt: now, dispatchedAt: null, dispatchReceiptRef: null, settlementReceiptRef: null, budgetReservationId: `budget-${CONFIRMATION_REF}` };
          fixture.db.mutationIntents.push(row);
          return row;
        });
        const poll = vi.fn(async (_input: any): Promise<any> => ({ kind: "CODE", code: CODE, receivedAt: new Date(now.getTime() + 5_000) }));
        const service = new PlatformFulfillmentEmailVerificationService(fixture.repository, {} as never, { pollLoginEmailConfirmation: poll } as never);
        return { fixture, observed, observeRef, page, loginRef, login, poll, service, credentialWrites: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> };
      }
      const settleFullLogin = (ctx: Ctx, over: Record<string, unknown> = {}) => ctx.fixture.repository.settle(ctx.loginRef, "worker_login", { ...stoppedReceipt(ctx.loginRef, ctx.login.claim.generation, now),
        fact: { kind: "CLEAN_LOGIN_COMPLETED", pageState: cleanLoginState(ctx.page), accountProofRef: "proof-clean-login", credentialRef: FULL_CREDENTIAL,
          authStateRef: "fulfillment_auth_full_flow", mutationIntentRef: loginMutationRef, freshContextGeneration: 2, ...over } as never });

      it("delivers the capability in the claim of the FULL_FLOW login only for the bound credential, host and time; never to OBSERVE or PLACE; the login-proof scope is absent", async () => {
        clock();
        const bound = await fullFlowFixture();
        expect(bound.login.execution.loginEmailConfirmation).toEqual(fullCapability());
        expect(bound.login.execution.accountProof).toBeNull();
        expect(bound.observed.execution.loginEmailConfirmation).toBeNull();
        for (const cap of [fullCapability({ credentialRef: "credential-other" }), fullCapability({ siteHost: "other.test" }), fullCapability({ expiresAt: new Date(now.getTime() - 1).toISOString() }),
          { ...fullCapability(), extra: true }, { ...fullCapability(), maxConfirmationSubmits: 2 }, null]) {
          expect((await fullFlowFixture(cap)).login.execution.loginEmailConfirmation).toBeNull();
        }
        // After the login settles, the PLACE work's claim never carries it.
        await settleFullLogin(bound);
        const placeRef = bound.fixture.queue.effects.at(-1)!;
        const place = await bound.fixture.repository.claim(placeRef, "worker_place");
        if (!("claim" in place)) throw new Error("expected placement claim");
        expect(place.claim.kind).toBe("PLACE");
        expect(place.execution.loginEmailConfirmation).toBeNull();
      });

      // C7: the claim hands a registration-provisioned confirmed credential's registered identifier to a USERNAME run, and
      // nothing at claim refuses USERNAME outside a proof scope. (The worker's resolveFulfillmentCredential then types it:
      // checked separately, with synthetic secrets, outside this suite.)
      it("a USERNAME FULL_FLOW claim of a registration-provisioned confirmed credential carries the registered identifier and USERNAME; EMAIL stays as today", async () => {
        clock();
        const expectedIdentifier = registrationFieldProvisioningIdentifier(submittedCredential().registrationPlanHash, submittedCredential().registrationOwnerIdentity);
        const username = await fullFlowFixture(fullCapability(), mailboxRow(), { identifier: "USERNAME", provisioned: true });
        expect(username.login.execution.credential).toMatchObject({ kind: "REGISTRATION_PROVISIONED_ACCOUNT", credentialId: FULL_CREDENTIAL, siteId: "site-1",
          loginIdentifierRef: "USERNAME", loginIdentifier: expectedIdentifier, email: "user@site.test" });
        expect(username.login.execution.loginEmailConfirmation).toEqual(fullCapability());
        const email = await fullFlowFixture(fullCapability(), mailboxRow(), { identifier: "EMAIL", provisioned: true });
        expect(email.login.execution.credential).toMatchObject({ kind: "REGISTRATION_PROVISIONED_ACCOUNT", loginIdentifierRef: "EMAIL", loginIdentifier: expectedIdentifier });
      });

      // F4: fail closed. A USERNAME CLEAN_LOGIN claim of a credential with no registration-provisioned identifier source is
      // refused at claim, outside a proof scope too, instead of handing the worker a descriptor with no identifier.
      it("refuses a USERNAME CLEAN_LOGIN claim of a credential that is not registration-provisioned (409), and only that", async () => {
        clock();
        await expect(fullFlowFixture(fullCapability(), mailboxRow(), { identifier: "USERNAME" })).rejects.toThrow("EXISTING_ACCOUNT_LOGIN_IDENTIFIER_UNAVAILABLE");
        // Controls: the same credential by EMAIL, and a provisioned credential by USERNAME, claim as before.
        await expect(fullFlowFixture(fullCapability(), mailboxRow(), { identifier: "EMAIL" })).resolves.toBeDefined();
        await expect(fullFlowFixture(fullCapability(), mailboxRow(), { identifier: "USERNAME", provisioned: true })).resolves.toBeDefined();
      });

      it("admits ONE LOGIN_EMAIL_CONFIRMATION_SUBMIT for the FULL_FLOW login, claims the artifact, and refuses a second", async () => {
        clock();
        const ctx = await fullFlowFixture();
        const answer = await waitFor(ctx as never);
        if (answer.kind !== "CODE") throw new Error(`expected a code, got ${answer.reason}`);
        const admission = await admitWith(ctx as never, answer.artifactRef, answer.code);
        expect(admission).toMatchObject({ mutationIntentRef: CONFIRMATION_REF, operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT", selectedActionId: "submit-code" });
        expect(confirmation(ctx.fixture)).toMatchObject({ operation: "LOGIN_EMAIL_CONFIRMATION_SUBMIT", status: "PREPARED", fulfillmentRef: ctx.login.claim.fulfillmentRef, logicalMutationOrdinal: 1 });
        await expect(admitWith(ctx as never, answer.artifactRef, answer.code, codeState("observation-login-code-2"))).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_ALREADY_ADMITTED");
        await expect(waitFor(ctx as never)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "CAPABILITY_INVALID" });
        expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toHaveLength(1);
        noCodeAnywhere(ctx.fixture);
      });

      it("refuses the wait and the admission when the policy carries no applicable capability", async () => {
        clock();
        for (const cap of [null, fullCapability({ credentialRef: "credential-other" })]) {
          const ctx = await fullFlowFixture(cap);
          await expect(waitFor(ctx as never)).resolves.toEqual({ kind: "UNAVAILABLE", reason: "CAPABILITY_INVALID" });
          expect(ctx.poll).not.toHaveBeenCalled();
          expect(ctx.fixture.db.mutationIntents.filter((intent) => intent.operation === "LOGIN_EMAIL_CONFIRMATION_SUBMIT")).toEqual([]);
        }
      });

      it("a completed login with its one confirmation settles both intents and proceeds to PLACE", async () => {
        clock();
        const ctx = await fullFlowFixture();
        const answer = await waitFor(ctx as never);
        if (answer.kind !== "CODE") throw new Error("expected code");
        await admitWith(ctx as never, answer.artifactRef, answer.code);
        await ctx.service.consumeLoginEmailConfirmation({ workRef: ctx.loginRef, workerId: "worker_login", artifactRef: answer.artifactRef });
        const view = await settleFullLogin(ctx, submitted("CONFIRMED"));
        expect(view).toMatchObject({ state: "PROCESSING" });
        expect(confirmation(ctx.fixture)).toMatchObject({ status: "SETTLED", reconciliationCode: "CLEAN_LOGIN_COMPLETED" });
        expect(ctx.fixture.db.mutationIntents.find((intent) => intent.id === loginMutationRef)).toMatchObject({ status: "SETTLED", reconciliationCode: "CLEAN_LOGIN_COMPLETED" });
        expect(ctx.fixture.db.platformAccounts).toHaveLength(1);
        expect(ctx.fixture.db.platformAccounts[0]).toMatchObject({ runId: "run-1", cleanLoginPassed: true, siteAccountCredentialId: FULL_CREDENTIAL });
        const next = ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").at(-1)!;
        expect(next.payload.work.kind).toBe("PLACE");
        expect(ctx.fixture.db.events.filter((event) => event.eventType === "FULFILLMENT_STATE").at(-1)!.payload.state).toMatchObject({ accountState: "ACCOUNT_PROVEN", result: null });
        noCodeAnywhere(ctx.fixture);
      });
    });
  });
});

/** A registration page with one label-operated (CSS-hidden) terms checkbox, and a REGISTRATION plan that checks it. */
function labelCheckRegistration(labelOperated: boolean) {
  const base = registrationPrefillState("observation-label-check", 2, []);
  const { hashes: _hashes, ...body } = base;
  const evidenceRef = base.evidence[0]!.ref;
  const labelHash = `sha256:${"c".repeat(64)}`;
  const withBox: Omit<StructuredPageState, "hashes"> = {
    ...body,
    controls: [...body.controls, { ...body.controls[0]!, controlId: "terms-control", kind: "CHECKBOX", semanticRole: "UNKNOWN", required: false,
      completion: "UNCHECKED", labelHash: labelHash as never, accessibleName: toSafeAccessibleName("I accept the Terms"), capabilities: [labelOperated ? "CHECK_VIA_LABEL" : "CHECK"] }],
    actions: [...body.actions.slice(0, -1), { actionId: "check-terms", tool: "CHECK", controlId: "terms-control", navigationRef: null, navigation: null, valueRef: null,
      semanticFamily: `${labelOperated ? "CHECK_VIA_LABEL" : "CHECK"}:OPTIONAL:${labelHash}`, derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] }, body.actions.at(-1)!],
  };
  const state = { ...withBox, hashes: computeStructuredPageStateHashes(withBox, null) } as StructuredPageState;
  // The product's own replay planner: a route with the two fills, the exactly named CHECK and the submit.
  const route = state.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily }));
  const planned = planVNextCandidateSemanticReplay({
    exactDomain: state.site.canonicalHost, candidateRef: "vnext-candidate-draft:label", candidateHash: `sha256:${"d".repeat(64)}`,
    accountRoute: "ACCOUNT_REQUIRED", entrypoints: { register: `https://${state.site.canonicalHost}/register` }, routes: { REGISTRATION: route },
  }, state, "REGISTRATION");
  return { state, planned };
}
