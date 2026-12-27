import { mutationReconciliationReceiptRef } from "./platform-mutation-admission";
import { readFileSync } from "node:fs";
import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import { assertVnextExecutionOwnerAvailable, normalizeConveyorDomains, PlatformConveyorRepository, PlatformConveyorService, type ExistingAccountPlacementInput, type SubmitPlacementConveyorInput } from "./platform-conveyor.service";
import { freezeAdapterFactoryBatch } from "./platform-adapter-factory-batch";
import { MAX_TOTAL_ATTEMPTS_PER_DOMAIN } from "./platform-placement-fulfillment-durable";
import { PlatformConveyorController } from "./platform-conveyor.controller";
import { forecastProjectRouteCost } from "./platform-provider-cost";

describe("canonical placement conveyor M3 fulfillment cutover", () => {
  it("has no production dependency on the three removed API-local executors", () => {
    const source = readFileSync("apps/api/src/platform/platform-conveyor.service.ts", "utf8");
    expect(source).not.toContain("PlatformAgentWorkflow");
    expect(source).not.toContain("ProductionFullFlowBridge");
    expect(source).not.toContain("PlatformSiteIntelligence");

    const moduleSource = readFileSync("apps/api/src/platform/platform.module.ts", "utf8");
    const providerStart = moduleSource.indexOf("provide: PlatformConveyorService");
    const providerEnd = moduleSource.indexOf("\n  }\n];", providerStart);
    const provider = moduleSource.slice(providerStart, providerEnd);
    expect(providerStart).toBeGreaterThan(0);
    expect(provider).toContain("PrismaPlacementFulfillmentRepository");
    expect(provider).not.toContain("PlatformAgentWorkflow");
    expect(provider).not.toContain("ProductionFullFlowBridge");
    expect(provider).not.toContain("PlatformSiteIntelligence");
  });

  it("normalizes, deduplicates and preserves first-seen domain order", () => {
    expect(normalizeConveyorDomains("WWW.Alpha.test\nbeta.test\nhttps://alpha.test/\ngamma.test")).toEqual(["alpha.test", "beta.test", "gamma.test"]);
    expect(() => normalizeConveyorDomains(["alpha.test", "https://beta.test/path", "gamma.test"])).toThrow("Invalid domain-only input");
  });

  it("forwards the authenticated actor and bounded operator reason from the controller", async () => {
    const control = vi.fn(async () => ({ id: "conveyor-1" }));
    const controller = new PlatformConveyorController({ control } as never);
    const user = { sub: "operator-1", email: "operator@example.test", role: "operator" as const };

    await controller.control("conveyor-1", { action: "STOP", reason: "Operator requested maintenance" }, user);

    expect(control).toHaveBeenCalledWith("conveyor-1", { action: "STOP", reason: "Operator requested maintenance" }, "operator-1");
    await expect(fixtureService().service.control("conveyor-1", { action: "STOP", reason: "   " }, "operator-1")).rejects.toThrow("reason must contain 1-1000 safe characters");
  });

  it("forwards exact read-only reconciliation recovery lineage", async () => {
    const recoverReadOnlyReconciliation = vi.fn(async () => ({ state: "REAUTHORIZED" }));
    const controller = new PlatformConveyorController({ recoverReadOnlyReconciliation } as never);
    const user = { sub: "operator-1", email: "operator@example.test", role: "operator" as const };

    await controller.recoverReadOnlyReconciliation("run-1", { reason: "Resume original reconciliation" }, user);

    expect(recoverReadOnlyReconciliation).toHaveBeenCalledWith("run-1", "Resume original reconciliation", "operator-1");
  });

  it("forwards exact read-only public verification recovery lineage", async () => {
    const recoverReadOnlyPublicVerification = vi.fn(async () => ({ state: "REAUTHORIZED" }));
    const controller = new PlatformConveyorController({ recoverReadOnlyPublicVerification } as never);
    const user = { sub: "operator-1", email: "operator@example.test", role: "operator" as const };

    const correctiveFence = {
      expectedPriorRecoveries: 3 as const,
      expectedLastWorkRef: "work_previous",
      releaseSha: "d".repeat(40),
    };
    await controller.recoverReadOnlyPublicVerification("run-1", { reason: "Resume anonymous verification", correctiveFence }, user);

    expect(recoverReadOnlyPublicVerification).toHaveBeenCalledWith("run-1", "Resume anonymous verification", "operator-1", correctiveFence);
  });

  it("forwards internal certification reconciliation without opening execution", async () => {
    const reconcileVerifiedReplayCertification = vi.fn(async () => ({ state: "CERTIFIED" }));
    const controller = new PlatformConveyorController({ reconcileVerifiedReplayCertification } as never);
    const user = { sub: "operator-1", email: "operator@example.test", role: "operator" as const };

    await controller.reconcileVerifiedReplayCertification("run-1", { reason: "Repair durable replay lineage" }, user);

    expect(reconcileVerifiedReplayCertification).toHaveBeenCalledWith("run-1", "Repair durable replay lineage", "operator-1");
  });

  it("commits a semantic STOP audit and marks the request context after the transaction", async () => {
    const harness = controlRepositoryHarness({ status: "RUNNING", runningAttempts: 0 });

    const result = await harness.repository.stop("conveyor-1", { actorId: "operator-1", reason: "Maintenance", selectedDomains: [] });

    expect(result).toMatchObject({ result: "APPLIED", before: { status: "RUNNING" }, after: { status: "STOPPED" }, createdAttemptIds: [] });
    expect(harness.audits).toEqual([expect.objectContaining({
      userId: "operator-1", action: "placement_conveyor_stopped", entity: "PlacementConveyor", entityId: "conveyor-1",
      metadata: expect.objectContaining({ action: "STOP", reason: "Maintenance", result: "APPLIED", before: { status: "RUNNING", stopRequestedAt: null, finishedAt: null }, after: { status: "STOPPED", stopRequestedAt: expect.any(String), finishedAt: null }, selectedDomains: [], createdAttemptIds: [] }),
    })]);
    expect(harness.markWritten).toHaveBeenCalledOnce();
  });

  it("terminalizes only never-started attempts when their parent conveyor stops", async () => {
    const harness = controlRepositoryHarness({ status: "RUNNING", runningAttempts: 0, pendingNeverStarted: 2 });

    await harness.repository.stop("conveyor-1", { actorId: "operator-1", selectedDomains: [] });

    expect(harness.conveyor.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "PARENT_CONVEYOR_STOPPED_BEFORE_START" }),
      expect.objectContaining({ status: "TERMINAL", outcome: "INTERNAL_ERROR", blockerCode: "PARENT_CONVEYOR_STOPPED_BEFORE_START" }),
    ]));
    expect(harness.audits[0]).toMatchObject({ metadata: { terminalizedAttemptCount: 2 } });
  });

  it("keeps queued successors untouched while an active attempt is settling a stop request", async () => {
    const harness = controlRepositoryHarness({ status: "RUNNING", runningAttempts: 1, pendingNeverStarted: 1 });

    await harness.repository.stop("conveyor-1", { actorId: "operator-1", selectedDomains: [] });

    expect(harness.conveyor.status).toBe("STOP_REQUESTED");
    expect(harness.conveyor.attempts[0]).toMatchObject({ status: "PENDING", outcome: null });
    expect(harness.tx.placementConveyorAttempt.findMany).not.toHaveBeenCalled();
  });

  it("recovers historical never-started attempts under stopped conveyors", async () => {
    const harness = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0, pendingNeverStarted: 2 });

    await expect(harness.repository.recoverStoppedNeverStartedAttempts()).resolves.toBe(2);
    expect(harness.conveyor.attempts.every((attempt: any) => attempt.status === "TERMINAL")).toBe(true);
    expect(harness.tx.placementConveyorAttempt.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: "PENDING",
        startedAt: null,
        platformRunId: null,
        placementMutationIntents: { none: {} },
        conveyor: { status: "STOPPED", projectRunId: null },
      }),
    }));
  });

  it("does not terminalize resumable project-owned attempts during recovery", async () => {
    const harness = controlRepositoryHarness({
      status: "STOPPED",
      runningAttempts: 0,
      pendingNeverStarted: 1,
      projectRunId: "project-run-1",
    });

    await expect(harness.repository.recoverStoppedNeverStartedAttempts()).resolves.toBe(0);
    expect(harness.conveyor.attempts[0]).toMatchObject({ status: "PENDING", outcome: null });
  });

  it("closes the STOP_REQUESTED crash window and terminalizes standalone queued successors", async () => {
    const harness = controlRepositoryHarness({ status: "STOP_REQUESTED", runningAttempts: 0, pendingNeverStarted: 1 });

    await expect(harness.repository.nextRunnable("conveyor-1")).resolves.toBeNull();
    expect(harness.conveyor).toMatchObject({ status: "STOPPED", finishedAt: expect.any(Date) });
    expect(harness.conveyor.attempts[0]).toMatchObject({
      status: "TERMINAL",
      outcome: "INTERNAL_ERROR",
      blockerCode: "PARENT_CONVEYOR_STOPPED_BEFORE_START",
    });
  });

  it("closes the STOP_REQUESTED crash window without consuming resumable project work", async () => {
    const harness = controlRepositoryHarness({
      status: "STOP_REQUESTED",
      runningAttempts: 0,
      pendingNeverStarted: 1,
      projectRunId: "project-run-1",
    });

    await expect(harness.repository.nextRunnable("conveyor-1")).resolves.toBeNull();
    expect(harness.conveyor.status).toBe("STOPPED");
    expect(harness.conveyor.attempts[0]).toMatchObject({ status: "PENDING", outcome: null });
  });

  it("audits idempotent no-op controls and does not mark a rolled-back audit", async () => {
    const noop = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0 });
    await expect(noop.repository.stop("conveyor-1", { actorId: "operator-1", selectedDomains: [] })).resolves.toMatchObject({ result: "NOOP" });
    expect(noop.audits[0]).toMatchObject({ metadata: { result: "NOOP", before: { status: "STOPPED" }, after: { status: "STOPPED" } } });
    expect(noop.markWritten).toHaveBeenCalledOnce();

    const failed = controlRepositoryHarness({ status: "RUNNING", runningAttempts: 0, auditError: new Error("audit unavailable") });
    await expect(failed.repository.stop("conveyor-1", { actorId: "operator-1", selectedDomains: [] })).rejects.toThrow("audit unavailable");
    expect(failed.markWritten).not.toHaveBeenCalled();
  });

  it("rejects raw controls for a project-owned conveyor", async () => {
    const harness = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0, projectRunId: "project-run-1" });

    await expect(harness.repository.resume("conveyor-1", { actorId: "operator-1", selectedDomains: [] }))
      .rejects.toThrow("PROJECT_OWNED_CONVEYOR_REQUIRES_PROJECT_CONTROL");
    await expect(harness.repository.retryFailed("conveyor-1", undefined, { actorId: "operator-1", selectedDomains: [] }))
      .rejects.toThrow("PROJECT_OWNED_CONVEYOR_REQUIRES_PROJECT_CONTROL");
    expect(harness.audits).toEqual([]);
  });

  it("keeps historical ownerless LIVE conveyors stopped", async () => {
    const harness = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0, retryableDomains: ["alpha.test"], ownerlessLive: true });

    await expect(harness.repository.resume("conveyor-1", { actorId: "operator-1", selectedDomains: [] }))
      .rejects.toThrow("OWNERLESS_LIVE_CONVEYOR_RETIRED");
    await expect(harness.repository.retryFailed("conveyor-1", undefined, { actorId: "operator-1", selectedDomains: [] }))
      .rejects.toThrow("OWNERLESS_LIVE_CONVEYOR_RETIRED");
    expect(harness.createdAttempts).toEqual([]);
    expect(harness.audits).toEqual([]);
  });

  it("refuses RETRY_FAILED once a recorded cap is reached for the selected domain", async () => {
    const harness = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0, retryableDomains: ["alpha.test"], maxTotalAttemptsPerDomain: 1 });

    await expect(harness.repository.retryFailed("conveyor-1", undefined, { actorId: "operator-1", selectedDomains: [] }))
      .rejects.toThrow("CONVEYOR_ATTEMPT_CAP_REACHED");
    expect(harness.createdAttempts).toEqual([]);
  });

  it("allows RETRY_FAILED while a recorded cap still has room", async () => {
    const harness = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0, retryableDomains: ["alpha.test"], maxTotalAttemptsPerDomain: 2 });

    await expect(harness.repository.retryFailed("conveyor-1", undefined, { actorId: "operator-1", selectedDomains: [] })).resolves.toMatchObject({ result: "APPLIED" });
    expect(harness.createdAttempts).toHaveLength(1);
  });

  it("does not bound RETRY_FAILED at all when the conveyor records no cap, even past the automatic default", async () => {
    // Discriminating regression guard. retryFailed had NO attempt limit before the cap was introduced, and a conveyor
    // written without the field must keep behaving exactly that way. The domain is seeded at MAX_TOTAL_ATTEMPTS_PER_DOMAIN
    // rows ON PURPOSE: with fewer rows this test would also pass if the gate wrongly fell back to the automatic default
    // instead of skipping, which is precisely the bug it exists to catch.
    const harness = controlRepositoryHarness({
      status: "STOPPED", runningAttempts: 0, retryableDomains: ["alpha.test"],
      priorAttemptsOnFirstDomain: MAX_TOTAL_ATTEMPTS_PER_DOMAIN,
    });

    await expect(harness.repository.retryFailed("conveyor-1", undefined, { actorId: "operator-1", selectedDomains: [] })).resolves.toMatchObject({ result: "APPLIED" });
    expect(harness.createdAttempts).toHaveLength(1);
    expect(harness.createdAttempts[0]).toMatchObject({ attemptNumber: MAX_TOTAL_ATTEMPTS_PER_DOMAIN + 1 });
  });

  it("refuses RETRY_FAILED at the recorded cap even when the cap equals the automatic default", async () => {
    const harness = controlRepositoryHarness({
      status: "STOPPED", runningAttempts: 0, retryableDomains: ["alpha.test"],
      priorAttemptsOnFirstDomain: MAX_TOTAL_ATTEMPTS_PER_DOMAIN, maxTotalAttemptsPerDomain: MAX_TOTAL_ATTEMPTS_PER_DOMAIN,
    });

    await expect(harness.repository.retryFailed("conveyor-1", undefined, { actorId: "operator-1", selectedDomains: [] }))
      .rejects.toThrow("CONVEYOR_ATTEMPT_CAP_REACHED");
    expect(harness.createdAttempts).toEqual([]);
  });

  it("audits RETRY_FAILED with normalized selected domains and exact created attempt IDs", async () => {
    const harness = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0, retryableDomains: ["alpha.test"] });

    const result = await harness.repository.retryFailed("conveyor-1", ["alpha.test"], { actorId: "operator-1", reason: "Retry after repair", selectedDomains: ["alpha.test"] });

    expect(result).toMatchObject({ result: "APPLIED", before: { status: "STOPPED" }, after: { status: "RUNNING" } });
    expect(result.createdAttemptIds).toHaveLength(1);
    expect(harness.createdAttempts.map((attempt) => attempt.id)).toEqual(result.createdAttemptIds);
    expect(harness.audits[0]).toMatchObject({
      action: "placement_conveyor_failed_attempts_retried",
      metadata: {
        action: "RETRY_FAILED",
        reason: "Retry after repair",
        result: "APPLIED",
        selectedDomains: ["alpha.test"],
        requestedDomains: ["alpha.test"],
        affectedDomains: ["alpha.test"],
        sourceAttemptIds: ["failed-1"],
        createdAttemptIds: result.createdAttemptIds,
      },
    });
    expect(harness.markWritten).toHaveBeenCalledOnce();
  });

  it("audits the exact affected attempts when RETRY_FAILED targets every failed domain", async () => {
    const harness = controlRepositoryHarness({ status: "STOPPED", runningAttempts: 0, retryableDomains: ["alpha.test", "beta.test"] });

    await harness.repository.retryFailed("conveyor-1", undefined, { actorId: "operator-1", selectedDomains: [] });

    expect(harness.audits[0]).toMatchObject({
      metadata: {
        requestedDomains: [],
        affectedDomains: ["alpha.test", "beta.test"],
        sourceAttemptIds: ["failed-1", "failed-2"],
        createdAttemptIds: harness.createdAttempts.map((attempt) => attempt.id),
      },
    });
  });

  it("keeps full-flow and bounded-scope intake limits", async () => {
    const fixture = fixtureService();
    await expect(fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1" }, "full-flow-one-key"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    await expect(fixtureService().service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "full-flow-three-key"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(fixture.repository.submittedGlobalAiBudgetUsd).toBe(0.26);

    const bounded = fixtureService();
    await expect(bounded.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "ACCOUNT_PROOF" }, "account-proof-key"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    await expect(fixtureService().service.submit({ domains: ["alpha.test", "beta.test", "gamma.test", "delta.test"], targetLinkId: "target-1", executionScope: "REGISTRATION_ONLY" }, "bounded-four-key"))
      .rejects.toThrow("REGISTRATION_ONLY domains must contain 1-3 unique canonical hosts");
  });

  it("creates no LIVE conveyor while canonical browser execution is disabled", async () => {
    const fixture = fixtureService({ browserExecutionEnabled: false });

    await expect(fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1" }, "disabled-live"))
      .rejects.toThrow("CANONICAL_BROWSER_EXECUTION_DISABLED");
    expect(fixture.repository.attempts).toHaveLength(0);
    expect(fixture.queue.jobs).toHaveLength(0);
  });

  it("creates no LIVE conveyor while the fulfillment worker runtime is not ready", async () => {
    const fixture = fixtureService({ workerRuntimeReady: false });

    await expect(fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1" }, "worker-disabled-live"))
      .rejects.toThrow("CANONICAL_BROWSER_RUNTIME_NOT_READY:WORKER_FULFILLMENT_CONSUMER_STOPPED");
    expect(fixture.repository.attempts).toHaveLength(0);
    expect(fixture.queue.jobs).toHaveLength(0);
  });

  it("keeps exact authorities behind their own emergency kill switch", async () => {
    const fixture = fixtureService({ browserExecutionEnabled: false, exactAuthorityExecutionEnabled: false });

    await expect(fixture.service.assertProjectLiveAdmissionReady(true))
      .rejects.toThrow("VNEXT_EXACT_AUTHORITY_EXECUTION_DISABLED");
    expect(fixture.workerRuntime.inspect).not.toHaveBeenCalled();
  });

  it("defers a queued LIVE attempt when runtime becomes unready before Bull delivery", async () => {
    const fixture = fixtureService();
    fixture.workerRuntime.inspect
      .mockResolvedValueOnce({ ready: true, blockers: [] })
      .mockResolvedValue({ ready: false, blockers: ["WORKER_FULFILLMENT_CONSUMER_STOPPED"] });
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1" }, "runtime-race-live");
    const queued = fixture.queue.jobs[0]!;

    await expect(fixture.service.processNext(queued.conveyorId, queued.attemptId)).resolves.toMatchObject({
      state: "runtime_paused",
      outcome: null,
      blockerCode: "CANONICAL_BROWSER_RUNTIME_NOT_READY:WORKER_FULFILLMENT_CONSUMER_STOPPED",
    });
    expect(fixture.repository.latest()[0]).toMatchObject({
      status: "PENDING",
      stage: "QUEUED",
      blockerCode: "CANONICAL_BROWSER_RUNTIME_NOT_READY:WORKER_FULFILLMENT_CONSUMER_STOPPED",
    });
    expect(fixture.runs.createConveyorRun).not.toHaveBeenCalled();
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it.each(["RESUME", "RETRY_FAILED"] as const)("never revives ownerless LIVE work through %s", async (action) => {
    const fixture = fixtureService({ workerRuntimeReady: false });

    await expect(fixture.service.control("conveyor-1", { action }, "operator-1"))
      .rejects.toThrow("OWNERLESS_LIVE_CONVEYOR_RETIRED");
    expect(fixture.queue.jobs).toHaveLength(0);
  });

  it("retires the standalone operator LIVE ingress in favor of project-owned start", async () => {
    const fixture = fixtureService();
    const exact = {
      domains: ["known.test"], targetLinkId: "target-1", maxRegistrationSubmissions: 0, maxCaptchaSolves: 0,
      perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26,
      routeFence: {
        requiredRoute: "KNOWN" as const, requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY" as const,
        adapterVersionId: "adapter-version-accountless", accountRouteKind: "ACCOUNTLESS" as const,
        executorKind: "BOUNDED_ADAPTIVE_AGENT" as const,
      },
    };
    await expect(fixture.service.submitOperatorCanary({ domains: ["known.test"], targetLinkId: "target-1" }, "operator-live-weak", "operator-1"))
      .rejects.toThrow("LIVE_OPERATOR_START_RETIRED_USE_PROJECTS");
    await expect(fixture.service.submitOperatorCanary(exact, "operator-live-exact", "operator-1"))
      .rejects.toThrow("LIVE_OPERATOR_START_RETIRED_USE_PROJECTS");
    expect(fixture.repository.attempts).toHaveLength(0);
    expect(fixture.queue.jobs).toHaveLength(0);
  });

  it("requires an immutable approved route fence for every project-owned LIVE conveyor", async () => {
    const fixture = fixtureService();

    await expect(fixture.service.submit(
      { domains: ["known.test"], targetLinkId: "target-1" },
      "project-live-without-fence",
      "operator-1",
      { projectRunId: "project-run-1", slot: 0 },
    )).rejects.toThrow("PROJECT_LIVE_ROUTE_FENCE_REQUIRED");
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it("freezes approved site-specific content only inside one project-owned LIVE conveyor", async () => {
    const fixture = fixtureService();
    const approvedPlacement = {
      schemaVersion: "approved-placement-materialization/v1" as const,
      domain: "known.test",
      contextUrl: "https://known.test/t/topic/1",
      title: null,
      renderedContent: "Approved content https://target.test/path",
      approvalRef: "forum-approval:approval-1",
      snapshotHash: "a".repeat(64),
      contentHash: "b".repeat(64),
    };
    await fixture.service.submit({
      domains: ["known.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW",
      existingAccounts: [existingAccount("known.test")], approvedPlacement,
      routeFence: {
        requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "adapter-version-known",
        accountRouteKind: "EXISTING_CREDENTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "approved-placement-key", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL"));

    expect(fixture.repository.submittedApprovedPlacement).toEqual(approvedPlacement);
    await expect(fixtureService().service.submit({
      domains: ["known.test"], targetLinkId: "target-1", approvedPlacement,
    }, "ownerless-approved-placement")).rejects.toThrow("APPROVED_PLACEMENT_REQUIRES_PROJECT_LIVE_FULL_FLOW");
  });

  it("accepts exactly one anonymous domain through the bounded read-only operator ingress", async () => {
    const fixture = fixtureService();

    await expect(fixture.service.submitOperatorCanary({
      domains: ["unknown.test"],
      targetLinkId: "target-1",
      allowedEffects: "READONLY",
      maxRegistrationSubmissions: 0,
      maxCaptchaSolves: 0,
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
    }, "operator-readonly-exact", "operator-1")).resolves.toMatchObject({ id: "conveyor-1" });

    expect(fixture.repository.attempts).toHaveLength(1);
    expect(fixture.repository.submittedExecutionScope).toBe("ANONYMOUS_READONLY_RESEARCH");
    expect(fixture.repository.submittedAllowedEffects).toBe("READONLY");
    expect(fixture.repository.submittedMaxRegistrationSubmissions).toBe(0);
    expect(fixture.repository.submittedMaxCaptchaSolves).toBe(0);
  });

  it("hands an anonymous UNKNOWN read-only member to the canonical fulfillment worker", async () => {
    const fixture = fixtureService({ routes: { "unknown.test": unknownRoute() } });
    await fixture.service.submitOperatorCanary({
      domains: ["unknown.test"], targetLinkId: "target-1", allowedEffects: "READONLY",
      maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26,
    }, "operator-readonly-worker", "operator-1");

    await expect(fixture.service.processNext(...jobArgs(takeJob(fixture)))).resolves.toMatchObject({ state: "fulfillment_queued" });
    expect(fixture.fulfillments.ensure).toHaveBeenCalledWith("attempt-1");
    expect(fixture.runs.createConveyorRun).toHaveBeenCalledOnce();
  });

  it("rejects credentials, route authority, and excess AI budget at the anonymous read-only ingress", async () => {
    const base = { domains: ["unknown.test"], targetLinkId: "target-1", allowedEffects: "READONLY" as const };
    await expect(fixtureService().service.submitOperatorCanary({ ...base, existingAccounts: [existingAccount("unknown.test")] }, "readonly-creds", "operator-1"))
      .rejects.toThrow("READONLY_OPERATOR_START_REQUIRES_EXACT_BOUNDED_RESEARCH_ENVELOPE");
    await expect(fixtureService().service.submitOperatorCanary({ ...base, perDomainAiBudgetUsd: .27 }, "readonly-budget", "operator-1"))
      .rejects.toThrow("READONLY_OPERATOR_START_REQUIRES_EXACT_BOUNDED_RESEARCH_ENVELOPE");
    await expect(fixtureService().service.submitOperatorCanary({ ...base, routeFence: {
      requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "adapter-version-known", accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT",
    } }, "readonly-route", "operator-1"))
      .rejects.toThrow("READONLY_OPERATOR_START_REQUIRES_EXACT_BOUNDED_RESEARCH_ENVELOPE");
  });

  it("freezes exactly one immutable read-only shadow100 manifest without credential or mutation authority", async () => {
    const fixture = fixtureService();
    const shadowCandidates = Array.from({ length: 100 }, (_, index) => ({
      siteId: `site-${index}`,
      domain: `shadow-${index}.example.test`,
      canonicalOrigin: `https://shadow-${index}.example.test`,
      exactCertifiedBinding: index < 6,
      confirmedCredentialWithLoginHint: index >= 6 && index < 24,
      legacyVerifiedPublic: index >= 24 && index < 53,
      diagnosticClass: "UNKNOWN" as const,
    }));
    await expect(fixture.service.submit({
      domains: [], targetLinkId: "target-1", allowedEffects: "READONLY", shadowCandidates,
      perDomainAiBudgetUsd: .26, globalAiBudgetUsd: 1,
    }, "shadow100-key")).resolves.toMatchObject({ id: "conveyor-1" });
    expect(fixture.repository.attempts).toHaveLength(100);
    expect(fixture.repository.submittedAllowedEffects).toBe("READONLY");
    expect(fixture.repository.submittedShadowManifest).toMatchObject({ count: 100, concurrency: 1, allowedEffects: "READONLY", manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(fixture.repository.submittedMaxRegistrationSubmissions).toBe(0);
    await expect(fixtureService().service.submit({
      domains: [], targetLinkId: "target-1", allowedEffects: "READONLY", shadowCandidates,
      existingAccounts: [existingAccount("shadow-0.example.test")],
    }, "shadow-creds-key")).rejects.toThrow("must not bind credentials");
  });

  it("persists independent intent and cohort ceilings without progress-blind aggregate reservation", async () => {
    const fixture = fixtureService();
    const domains = ["alpha.test", "beta.test", "gamma.test"];
    await expect(fixture.service.submit({ domains, targetLinkId: "target-1", perDomainAiBudgetUsd: 1.15, globalAiBudgetUsd: 1.25 }, "progress-aware-cap"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(fixture.repository.submittedGlobalAiBudgetUsd).toBe(1.25);
  });

  it("allows a bounded multi-CAPTCHA budget and rejects values above the per-domain safety cap", async () => {
    const domains = ["alpha.test", "beta.test", "gamma.test"];
    const fixture = fixtureService();

    await expect(fixture.service.submit({ domains, targetLinkId: "target-1", maxCaptchaSolves: 5 }, "captcha-five"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(fixture.repository.submittedMaxCaptchaSolves).toBe(5);
    await expect(fixtureService().service.submit({ domains, targetLinkId: "target-1", maxCaptchaSolves: 6 }, "captcha-six"))
      .rejects.toThrow("maxCaptchaSolves");
  });

  it("binds a live ten-domain intake to the exact immutable Adapter Factory manifest", async () => {
    const entries = Array.from({ length: 10 }, (_, index) => ({
      siteId: `site-${index}`, domain: `candidate-${index}.example.test`, canonicalOrigin: `https://candidate-${index}.example.test`,
      policyAdmitted: true, activeExecutionOwner: false, blockers: [], route: "FRESH_REGISTRATION" as const, family: `family-${index}`,
      score: 90 - index, currentEvidenceRef: `evidence-${index}`, currentEvidenceAt: "2026-08-17T17:30:00.000Z", confirmedCredentialId: null, historicalHints: [],
    }));
    const manifest = freezeAdapterFactoryBatch({ evidence: entries, targetLinkId: "target-1", globalAiBudgetUsd: 1, perDomainAiBudgetUsd: .78, modelRequestCeilingUsd: .26, generatedAt: "2026-08-18T02:48:00.000Z" });
    const fixture = fixtureService();
    await expect(fixture.service.submit({ domains: manifest.entries.map((entry) => entry.domain), targetLinkId: "target-1", adapterFactoryManifest: manifest }, "adapter-factory-ten"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(fixture.repository.submittedAdapterFactoryManifest).toEqual(manifest);
    expect(fixture.repository.submittedGlobalAiBudgetUsd).toBe(1);
    await expect(fixtureService().service.submit({ domains: manifest.entries.map((entry) => entry.domain), targetLinkId: "target-1", adapterFactoryManifest: manifest, globalAiBudgetUsd: 1.01 }, "adapter-budget-conflict"))
      .rejects.toThrow("conflicts with adapterFactoryManifest");
  });

  it("keeps intake idempotent and rejects an unknown execution scope before creation", async () => {
    const fixture = fixtureService();
    const input = { domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" };
    const first = await fixture.service.submit(input, "same-intake-key");
    const second = await fixture.service.submit(input, "same-intake-key");

    expect(second.id).toBe(first.id);
    expect(fixture.repository.attempts).toHaveLength(3);
    expect(fixture.queue.jobs).toHaveLength(1);
    await expect(fixtureService().service.submit({ ...input, executionScope: "UNSAFE" as never }, "invalid-scope-key"))
      .rejects.toThrow("executionScope");
  });

  it("persists a secret-free existing-account capability without making historical placement URLs authoritative", async () => {
    const fixture = fixtureService();
    const account = existingAccount("alpha.test");
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", existingAccounts: [account] }, "existing-policy-key");

    expect(fixture.repository.submittedExistingAccounts).toEqual({
      "alpha.test": expect.objectContaining({ credentialId: "credential-alpha", loginEntrypoint: "https://alpha.test/login", loginIdentifierRef: "EMAIL" })
    });
    expect(JSON.stringify(fixture.repository.submittedExistingAccounts)).not.toMatch(/password|secretRef|selector|javascript/iu);
    await expect(fixtureService().service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", existingAccounts: [{ ...account, loginEntrypoint: "https://other.test/login" }] }, "bad-host-key"))
      .rejects.toThrow("same-host HTTPS");
    await expect(fixtureService().service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", existingAccounts: [{ ...account, loginEntrypoint: "https://alpha.test/login?token=opaque" }] }, "query-key"))
      .rejects.toThrow("without query data");

    const discoveryOnly = {
      ...account,
      placementHint: {
        historicalEvidenceRef: "rank-only-evidence",
        accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const,
        allowCurrentDiscovery: true,
      },
    };
    await expect(fixtureService().service.submit({
      domains: ["alpha.test", "beta.test"],
      targetLinkId: "target-1",
      executionScope: "FULL_FLOW",
      existingAccounts: [discoveryOnly],
    }, "mixed-account-capabilities")).resolves.toMatchObject({ id: "conveyor-1" });
  });

  it("persists an explicit typed-API token binding without a fake browser login URL", async () => {
    const fixture = fixtureService();
    const account = existingAccount("alpha.test");
    const { loginEntrypoint: _browserLogin, ...shared } = account;
    await fixture.service.submit({
      domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW",
      existingAccounts: [{ ...shared, credentialAccessKind: "TYPED_API_TOKEN" }],
    }, "typed-existing-policy-key");

    expect(fixture.repository.submittedExistingAccounts).toEqual({
      "alpha.test": expect.objectContaining({ credentialId: "credential-alpha", credentialAccessKind: "TYPED_API_TOKEN" }),
    });
    expect((fixture.repository.submittedExistingAccounts as any)["alpha.test"]).not.toHaveProperty("loginEntrypoint");
    await expect(fixtureService().service.submit({
      domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW",
      existingAccounts: [{ ...account, credentialAccessKind: "TYPED_API_TOKEN" }],
    }, "typed-existing-browser-url"))
      .rejects.toThrow("must not carry a browser loginEntrypoint");
  });

  it("keeps a fresh UNKNOWN out of the LIVE fulfillment lane", async () => {
    const fixture = fixtureService({ routes: { "alpha.test": unknownRoute() } });
    await fixture.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "fresh-browser-key");
    const job = takeJob(fixture);

    const result = await fixture.service.processNext(job.conveyorId, job.attemptId);

    expect(result).toMatchObject({ state: "terminal", outcome: "UNSUPPORTED", blockerCode: "LIVE_APPROVED_EXACT_ROUTE_REQUIRED" });
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
    expect(fixture.runs.createConveyorRun).not.toHaveBeenCalled();
    expect(fixture.repository.latest()[0]).toMatchObject({ status: "TERMINAL", platformRunId: null });
    expect(fixture.repository.latest()[1]).toMatchObject({ status: "PENDING" });
    expect(fixture.queue.jobs).toHaveLength(1);
    expectLegacyExecutorsUnused(fixture);
  });

  it("preflights an exact existing credential before fulfillment binding", async () => {
    const events: string[] = [];
    const fixture = fixtureService({ events });
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY", existingAccounts: [existingAccount("alpha.test")] }, "existing-browser-key");
    const result = await fixture.service.processNext(...jobArgs(takeJob(fixture)));

    expect(result.state).toBe("fulfillment_queued");
    expect(fixture.repository.preflightExistingAccountInputs).toHaveLength(1);
    expect(fixture.fulfillments.ensure).toHaveBeenCalledWith("attempt-1");
    expect(events.indexOf("preflight:alpha.test")).toBeLessThan(events.indexOf("route:alpha.test"));
    expect(events.indexOf("route:alpha.test")).toBeLessThan(events.indexOf("run:attempt-1"));
    expect(events.indexOf("run:attempt-1")).toBeLessThan(events.indexOf("bind:attempt-1"));
    expect(events.indexOf("bind:attempt-1")).toBeLessThan(events.indexOf("fulfillment:attempt-1"));
    expect(fixture.resolver.registrationResourceAvailable).not.toHaveBeenCalled();
    expectLegacyExecutorsUnused(fixture);
  });

  it("routes KNOWN through the same PlacementFulfillment contract without incumbent execution", async () => {
    const fixture = fixtureService({ routes: { "known.test": knownRoute() } });
    await fixture.service.submit({ domains: ["known.test", "alpha.test", "beta.test"], targetLinkId: "target-1" }, "known-m2-key");
    const result = await fixture.service.processNext(...jobArgs(takeJob(fixture)));

    expect(result).toMatchObject({ state: "fulfillment_queued", fulfillmentRef: "fulfillment-attempt-1" });
    expect(fixture.fulfillments.ensure).toHaveBeenCalledWith("attempt-1");
    expect(fixture.runs.createRun).not.toHaveBeenCalled();
    expect(fixture.queue.jobs).toHaveLength(0);
    expectLegacyExecutorsUnused(fixture);
  });

  it("fails closed before a PlatformRun when a project canary route fence no longer matches", async () => {
    const fixture = fixtureService({ routes: { "known.test": unknownRoute() } });
    await fixture.service.submit({
      domains: ["known.test"],
      targetLinkId: "target-1",
      routeFence: {
        requiredRoute: "KNOWN",
        requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
        adapterVersionId: "adapter-version-known",
        accountRouteKind: "FRESH_REGISTRATION",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "known-fence-key", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast());

    const result = await fixture.service.processNext("conveyor-1", "attempt-1");

    expect(result).toMatchObject({ state: "terminal", outcome: "UNSUPPORTED", blockerCode: "CANARY_ROUTE_FENCE_MISMATCH" });
    expect(fixture.runs.createConveyorRun).not.toHaveBeenCalled();
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it.skip("admits only an exact project-owned UNKNOWN candidate authority through the existing fulfillment lane", async () => {
    const fixture = fixtureService({ routes: { "candidate.test": unknownRoute() }, scopedAuthorityId: "candidate-authority-1", browserExecutionEnabled: false });
    fixture.workerRuntime.inspect.mockResolvedValue({
      ready: false,
      blockers: [
        "API_BROWSER_EXECUTION_DISABLED",
        "API_REGISTRATION_MUTATION_DISABLED",
        "API_PLACEMENT_MUTATION_DISABLED",
        "WORKER_REGISTRATION_MUTATION_DISABLED",
        "WORKER_PLACEMENT_MUTATION_DISABLED",
      ],
    });
    await fixture.service.submit({
      domains: ["candidate.test"],
      targetLinkId: "target-1",
      maxRegistrationSubmissions: 1,
      maxCaptchaSolves: 0,
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      routeFence: {
        requiredRoute: "UNKNOWN",
        requiredReasonCode: "VNEXT_CANDIDATE_CANARY_APPROVED",
        candidateCanaryAuthorityId: "candidate-authority-1",
        candidateApprovalHash: "a".repeat(64),
        candidateId: "candidate-draft-1",
        candidateRef: "adapter-candidate-draft:one",
        candidateHash: `sha256:${"b".repeat(64)}`,
        candidateReleaseSha: "c".repeat(40),
        candidatePermissionEvidenceId: "permission-1",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "candidate-canary-key", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast());

    const result = await fixture.service.processNext("conveyor-1", "attempt-1");

    expect(result).toMatchObject({ state: "fulfillment_queued", fulfillmentRef: "fulfillment-attempt-1" });
    expect(fixture.repository.latest()[0]).toMatchObject({
      route: "UNKNOWN",
      blockerDetail: { routeReason: "VNEXT_CANDIDATE_CANARY_APPROVED" },
    });
    expect(fixture.fulfillments.ensure).toHaveBeenCalledWith("attempt-1");
  });

  it("does not let an exact KNOWN route bypass process-wide kill switches", async () => {
    const fixture = fixtureService({ routes: { "known.test": knownRoute() }, browserExecutionEnabled: false });
    fixture.workerRuntime.inspect.mockResolvedValue({
      ready: false,
      blockers: [
        "API_BROWSER_EXECUTION_DISABLED",
        "API_REGISTRATION_MUTATION_DISABLED",
        "API_PLACEMENT_MUTATION_DISABLED",
        "WORKER_REGISTRATION_MUTATION_DISABLED",
        "WORKER_PLACEMENT_MUTATION_DISABLED",
      ],
    });
    await expect(fixture.service.submit({
      domains: ["known.test"], targetLinkId: "target-1", maxRegistrationSubmissions: 1,
      routeFence: {
        requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
        adapterVersionId: "adapter-version-known", accountRouteKind: "FRESH_REGISTRATION",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "known-exact-with-global-gates-off", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast()))
      .rejects.toThrow("CANONICAL_BROWSER_EXECUTION_DISABLED");
    expect(fixture.repository.attempts).toHaveLength(0);
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it.skip("stops an already queued exact authority when its emergency kill switch is disabled", async () => {
    const fixture = fixtureService({
      routes: { "candidate.test": unknownRoute() },
      scopedAuthorityId: "candidate-authority-1",
      browserExecutionEnabled: false,
    });
    await fixture.service.submit({
      domains: ["candidate.test"],
      targetLinkId: "target-1",
      maxRegistrationSubmissions: 1,
      maxCaptchaSolves: 0,
      perDomainAiBudgetUsd: .26,
      globalAiBudgetUsd: .26,
      routeFence: {
        requiredRoute: "UNKNOWN",
        requiredReasonCode: "VNEXT_CANDIDATE_CANARY_APPROVED",
        candidateCanaryAuthorityId: "candidate-authority-1",
        candidateApprovalHash: "a".repeat(64),
        candidateId: "candidate-draft-1",
        candidateRef: "adapter-candidate-draft:one",
        candidateHash: `sha256:${"b".repeat(64)}`,
        candidateReleaseSha: "c".repeat(40),
        candidatePermissionEvidenceId: "permission-1",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "candidate-canary-kill-switch-key", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast());
    fixture.workerRuntime.inspect.mockClear();
    fixture.flags.enabled.mockImplementation((flag: string) => flag !== "VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED");

    const result = await fixture.service.processNext("conveyor-1", "attempt-1");

    expect(result).toMatchObject({
      state: "terminal",
      outcome: "INTERNAL_ERROR",
      blockerCode: "CANONICAL_BROWSER_RUNTIME_NOT_READY:VNEXT_EXACT_AUTHORITY_EXECUTION_DISABLED",
    });
    expect(fixture.workerRuntime.inspect).not.toHaveBeenCalled();
    expect(fixture.runs.createConveyorRun).not.toHaveBeenCalled();
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it.skip("rejects a project conveyor outside the exact runtime candidate authority scope", async () => {
    const fixture = fixtureService({ routes: { "candidate.test": unknownRoute() }, scopedAuthorityId: "candidate-authority-selected" });
    await expect(fixture.service.submit({
      domains: ["candidate.test"], targetLinkId: "target-1", maxRegistrationSubmissions: 1,
      routeFence: {
        requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_CANARY_APPROVED",
        candidateCanaryAuthorityId: "candidate-authority-other", candidateApprovalHash: "a".repeat(64),
        candidateId: "candidate-draft-1", candidateRef: "adapter-candidate-draft:one", candidateHash: `sha256:${"b".repeat(64)}`,
        candidateReleaseSha: "c".repeat(40), candidatePermissionEvidenceId: "permission-1", executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "candidate-scope-mismatch", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast()))
      .rejects.toThrow("CONVEYOR_EXECUTION_AUTHORITY_SCOPE_MISMATCH");
    expect(fixture.repository.attempts).toHaveLength(0);
  });

  it.skip("opens submitted-login recovery only behind the complete candidate authority fence", async () => {
    const fixture = fixtureService({ routes: { "candidate.test": unknownRoute() } });
    const account = existingAccount("candidate.test");
    const { loginEntrypoint: _unknownLogin, ...registrationOnlyAccount } = account;
    await fixture.service.submit({
      domains: ["candidate.test"], targetLinkId: "target-1", maxRegistrationSubmissions: 0,
      existingAccounts: [{ ...registrationOnlyAccount, placementHint: {
        ...registrationOnlyAccount.placementHint,
        preferredEditUrl: undefined,
        historicalEvidenceRef: `candidate-canary:${"a".repeat(64)}`,
        accountLineage: "ACCOUNT_LINEAGE_UNKNOWN",
        allowCurrentDiscovery: true,
      } }],
      routeFence: {
        requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_CANARY_APPROVED",
        candidateCanaryAuthorityId: "candidate-authority-1", candidateApprovalHash: "a".repeat(64),
        candidateId: "candidate-draft-1", candidateRef: "adapter-candidate-draft:one", candidateHash: `sha256:${"b".repeat(64)}`,
        candidateReleaseSha: "c".repeat(40), candidatePermissionEvidenceId: "permission-1", executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "candidate-login-recovery", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL"));

    await fixture.service.processNext("conveyor-1", "attempt-1");

    expect(fixture.repository.preflightExistingAccountInputs).toEqual([
      expect.objectContaining({ allowSubmittedLoginRecovery: true, account: expect.objectContaining({ credentialId: "credential-candidate" }) }),
    ]);
    expect((fixture.repository.submittedExistingAccounts as any)["candidate.test"]).not.toHaveProperty("loginEntrypoint");
  });

  it("preflights an existing credential before a KNOWN fulfillment", async () => {
    const events: string[] = [];
    const fixture = fixtureService({ events, routes: { "known.test": knownRoute() } });
    await fixture.service.submit({ domains: ["known.test"], targetLinkId: "target-1", executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY", existingAccounts: [existingAccount("known.test")] }, "known-existing-key");

    const result = await fixture.service.processNext(...jobArgs(takeJob(fixture)));

    expect(result).toMatchObject({ state: "fulfillment_queued", fulfillmentRef: "fulfillment-attempt-1" });
    expect(fixture.repository.preflightExistingAccountInputs).toHaveLength(1);
    expect(events.indexOf("preflight:known.test")).toBeLessThan(events.indexOf("route:known.test"));
    expect(fixture.fulfillments.ensure).toHaveBeenCalledWith("attempt-1");
  });

  it("preserves typed credential access when processNext re-resolves a KNOWN route", async () => {
    const typedRoute = { ...knownRoute("EXISTING_CREDENTIAL"), semanticExecutorKind: "TYPED_API" };
    const fixture = fixtureService({ routes: { "known.test": typedRoute } });
    const { loginEntrypoint: _browserOnly, ...account } = existingAccount("known.test");
    await fixture.service.submit({
      domains: ["known.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW",
      existingAccounts: [{ ...account, credentialAccessKind: "TYPED_API_TOKEN" }],
      routeFence: {
        requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "adapter-version-known",
        accountRouteKind: "EXISTING_CREDENTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT",
      },
    }, "known-typed-existing-key", "operator-1", { projectRunId: "project-run-1", slot: 0 }, projectCostForecast("TYPED_API", "EXISTING_CREDENTIAL"));

    await expect(fixture.service.processNext("conveyor-1", "attempt-1"))
      .resolves.toMatchObject({ state: "fulfillment_queued", fulfillmentRef: "fulfillment-attempt-1" });
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({
      domain: "known.test", existingAccountReady: true, existingCredentialAccessKind: "TYPED_API_TOKEN",
    }));
    expect(fixture.fulfillments.ensure).toHaveBeenCalledWith("attempt-1");
  });

  it("replays ensure idempotently after its lease expires", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "reclaim-marker-key");
    const job = takeJob(fixture);
    const first = await fixture.service.processNext(...jobArgs(job));
    const attempt = fixture.repository.latest()[0]!;
    attempt.leaseExpiresAt = new Date(Date.now() - 1);

    const reclaimed = await fixture.service.processNext(job.conveyorId, job.attemptId);

    expect(reclaimed).toMatchObject({ state: "fulfillment_queued", fulfillmentRef: first.fulfillmentRef });
    expect(fixture.fulfillments.ensure).toHaveBeenCalledTimes(2);
    expect(fixture.queue.jobs).toHaveLength(0);
    expect(attempt).toMatchObject({ status: "RUNNING" });
  });

  it("terminalizes an expired parent attempt at its immutable max age instead of issuing a new generation", async () => {
    const now = Date.now();
    const attempt = {
      id: "attempt-max-age", conveyorId: "conveyor-max-age", status: "RUNNING", outcome: null,
      leaseOwner: "owner-one", leaseGeneration: 7, leaseExpiresAt: new Date(now - 1),
      startedAt: new Date(now - 60 * 60_000 - 1), conveyor: { status: "RUNNING" },
    };
    const updateMany = vi.fn(async ({ data }: any) => {
      Object.assign(attempt, data);
      return { count: 1 };
    });
    const prisma = {
      $transaction: async (work: (tx: any) => Promise<unknown>) => work(prisma),
      placementConveyorAttempt: {
        findUnique: vi.fn(async () => attempt),
        findFirst: vi.fn(async () => null),
        updateMany,
      },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
    };
    const repository = new PlatformConveyorRepository(prisma as never);

    await expect(repository.claim("conveyor-max-age", "attempt-max-age", "owner-two", new Date(now + 4 * 60_000)))
      .resolves.toEqual({ state: "terminal", outcome: "INTERNAL_ERROR" });
    expect(attempt).toMatchObject({
      status: "TERMINAL",
      blockerCode: "fulfillment-attempt-max-age-exceeded",
      leaseOwner: null,
      leaseExpiresAt: null,
      leaseGeneration: 7,
    });
    expect(updateMany).toHaveBeenCalledTimes(1);
  });

  it("preserves an existing PLATFORM_V1 quarantine while terminalizing its expired parent attempt", async () => {
    const now = Date.now();
    const attempt = {
      id: "attempt-platform-v1", conveyorId: "conveyor-platform-v1", status: "RUNNING", outcome: null,
      leaseOwner: "owner-one", leaseGeneration: 2, leaseExpiresAt: new Date(now - 1), startedAt: new Date(now - 1_000),
      conveyor: { status: "RUNNING" },
    };
    const intentUpdate = vi.fn();
    const attemptUpdate = vi.fn(async ({ data }: any) => Object.assign(attempt, data));
    const prisma = {
      $transaction: async (work: (tx: any) => Promise<unknown>) => work(prisma),
      placementConveyorAttempt: {
        findUnique: vi.fn(async () => attempt),
        findFirst: vi.fn(async () => null),
        update: attemptUpdate,
      },
      placementMutationIntent: {
        findFirst: vi.fn(async () => ({ id: "intent-platform-v1", sourceLane: "PLATFORM_V1", status: "QUARANTINED" })),
        update: intentUpdate,
      },
    };
    const repository = new PlatformConveyorRepository(prisma as never);

    await expect(repository.claim("conveyor-platform-v1", attempt.id, "owner-two", new Date(now + 60_000)))
      .resolves.toEqual({ state: "terminal", outcome: "INTERNAL_ERROR" });
    expect(intentUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "SETTLED" }) }));
    expect(attempt).toMatchObject({ status: "TERMINAL", blockerCode: "PLACEMENT_RECONCILIATION_REQUIRED" });
  });

  it("fails closed when recovery finds a persisted existing-account conveyor with registration authority", async () => {
    const now = Date.now();
    const attempt = {
      id: "attempt-existing-overbroad", conveyorId: "conveyor-existing-overbroad", domain: "known.test", status: "PENDING", outcome: null,
      leaseOwner: null, leaseGeneration: 0, leaseExpiresAt: null, startedAt: null,
      conveyor: {
        status: "RUNNING", projectRun: null, targetLinkId: "target-1",
        policy: {
          maxRegistrationSubmissions: 1,
          existingAccountsByDomain: { "known.test": existingAccount("known.test") },
          routeFence: { requiredRoute: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL" },
        },
      },
      site: { humanGateProvenance: [] }, permissionEvidence: null,
    };
    const attemptUpdate = vi.fn(async ({ data }: any) => Object.assign(attempt, data));
    const attemptUpdateMany = vi.fn(async () => ({ count: 1 }));
    const findUnique = vi.fn()
      .mockResolvedValueOnce({ conveyorId: attempt.conveyorId, conveyor: { projectRun: null } })
      .mockResolvedValueOnce(attempt);
    const tx = {
      placementConveyorAttempt: { findUnique, findFirst: vi.fn(async () => ({ id: attempt.id })), update: attemptUpdate, updateMany: attemptUpdateMany },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
    };
    const repository = new PlatformConveyorRepository({
      placementConveyorAttempt: tx.placementConveyorAttempt,
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as never);

    await expect(repository.claim(attempt.conveyorId, attempt.id, "worker-1", new Date(now + 60_000)))
      .resolves.toEqual({ state: "terminal", outcome: "POLICY_BLOCKED" });
    expect(attempt).toMatchObject({ status: "TERMINAL", blockerCode: "REGISTRATION_AUTHORITY_INVARIANT_VIOLATION" });
    expect(attemptUpdateMany).not.toHaveBeenCalled();
  });

  it("keeps an ambiguous dispatch failure PROCESSING for reconciliation without scheduling another domain", async () => {
    const failure = Object.assign(new Error("queue unavailable"), { code: "FULFILLMENT_QUEUE_UNAVAILABLE" });
    const fixture = fixtureService({ browserError: failure });
    await fixture.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "dispatch-failure-key");

    const result = await fixture.service.processNext(...jobArgs(takeJob(fixture)));

    expect(result).toMatchObject({ state: "fulfillment_reconciliation_required", blockerCode: "FULFILLMENT_QUEUE_UNAVAILABLE" });
    expect(fixture.repository.latest()[0]).toMatchObject({
      status: "RUNNING",
      outcome: null,
    });
    expect(fixture.queue.jobs).toHaveLength(0);
    expect(fixture.runs.recordBusinessOutcome).not.toHaveBeenCalled();
  });

  it("does not acknowledge an early redelivery while the durable lease is active", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "active-lease-key");
    const first = fixture.repository.latest()[0]!;
    first.status = "RUNNING";
    first.leaseExpiresAt = new Date(Date.now() + 60_000);

    await expect(fixture.service.processNext("conveyor-1", first.id)).rejects.toThrow("CONVEYOR_ATTEMPT_LEASE_ACTIVE");
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it("does not acknowledge a pending delivery while its conveyor is stopped", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "stopped-pending-key");
    const first = fixture.repository.latest()[0]!;
    fixture.repository.status = "STOPPED";

    await expect(fixture.service.processNext("conveyor-1", first.id)).rejects.toThrow("CONVEYOR_ATTEMPT_NOT_CLAIMED");
    expect(first.status).toBe("PENDING");
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it("acknowledges a stale pending delivery after its parent project run is terminal", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1" }, "terminal-project-delivery-key");
    const first = fixture.repository.latest()[0]!;
    fixture.repository.status = "STOPPED";
    fixture.repository.projectRunStatus = "completed";

    await expect(fixture.service.processNext("conveyor-1", first.id)).resolves.toMatchObject({
      state: "not_claimed",
    });
    expect(first.status).toBe("PENDING");
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it("redelivers the first runnable attempt when enqueue was lost after commit", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "lost-enqueue-key");
    fixture.queue.jobs.length = 0;
    fixture.queue.queued.clear();

    await expect(fixture.service.recoverDeliveries()).resolves.toBe(1);
    expect(fixture.queue.jobs).toEqual([{ conveyorId: "conveyor-1", attemptId: "attempt-1" }]);
  });

  it("completes a running conveyor whose attempt terminalized before successor scheduling", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1" }, "terminal-recovery-key");
    fixture.queue.jobs.length = 0;
    const first = fixture.repository.latest()[0]!;
    first.status = "TERMINAL";
    first.outcome = "POLICY_BLOCKED";

    await expect(fixture.service.recoverDeliveries()).resolves.toBe(0);
    expect(fixture.repository.status).toBe("COMPLETED");
  });

  it("does not let a historical human-gate marker block autonomous execution", async () => {
    const fixture = fixtureService({ siteOverrides: { "alpha.test": { notes: "automation allowed", humanGateProvenance: [{ verificationLevel: "CONFIRMED", blocksObservation: true }] } } });
    await fixture.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1" }, "policy-first-key");

    await fixture.service.processNext(...jobArgs(takeJob(fixture)));

    expect(fixture.repository.latest()[0]).toMatchObject({ status: "RUNNING", outcome: null, blockerCode: null });
    expect(fixture.runs.createConveyorRun).toHaveBeenCalledTimes(1);
    expect(fixture.fulfillments.ensure).toHaveBeenCalledTimes(1);
  });

  it("serializes ownership before rejecting an active legacy Job", async () => {
    const calls: string[] = [];
    const tx = {
      $executeRaw: vi.fn(async () => { calls.push("lock"); return 1; }),
      job: { findFirst: vi.fn(async () => { calls.push("job"); return { id: "legacy-job" }; }) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => { calls.push("attempt"); return null; }) },
      resourceLease: { findFirst: vi.fn(async () => null) },
    };

    await expect(assertVnextExecutionOwnerAvailable(tx as never, "site-1", "target-1"))
      .rejects.toThrow("AMBIGUOUS_EXECUTION_OWNERSHIP");
    expect(calls[0]).toBe("lock");
    expect(tx.job.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        siteId: "site-1",
        sourceLane: { not: "VNEXT" },
        OR: [{ targetLinkId: "target-1" }, { targetLinkId: null }]
      })
    }));
  });

  it("treats an active target-less legacy Job as ambiguous site ownership", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      job: { findFirst: vi.fn(async () => ({ id: "legacy-registration-job", targetLinkId: null })) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
      resourceLease: { findFirst: vi.fn(async () => null) },
    };

    await expect(assertVnextExecutionOwnerAvailable(tx as never, "site-1", "target-1"))
      .rejects.toThrow("AMBIGUOUS_EXECUTION_OWNERSHIP");
  });

  it("rejects a second active VNext owner anywhere on the same site", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      job: { findFirst: vi.fn(async () => null) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => ({ id: "attempt-other" })) },
      resourceLease: { findFirst: vi.fn(async () => null) },
    };

    await expect(assertVnextExecutionOwnerAvailable(tx as never, "site-1", "target-1"))
      .rejects.toThrow("AMBIGUOUS_EXECUTION_OWNERSHIP");
    expect(tx.placementConveyorAttempt.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ siteId: "site-1", conveyor: { status: { in: ["RUNNING", "STOP_REQUESTED"] } } }),
    }));
  });

  it("rejects an active site lease and permits only the exact handoff lease", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      job: { findFirst: vi.fn(async () => null) },
      placementConveyorAttempt: { findFirst: vi.fn(async () => null) },
      resourceLease: { findFirst: vi.fn(async ({ where }: any) => where.id?.not === "handoff-1" ? null : { id: "handoff-1" }) },
    };

    await expect(assertVnextExecutionOwnerAvailable(tx as never, "site-1", "target-1"))
      .rejects.toThrow("AMBIGUOUS_EXECUTION_OWNERSHIP");
    await expect(assertVnextExecutionOwnerAvailable(tx as never, "site-1", "target-1", "handoff-1"))
      .resolves.toBeUndefined();
  });

  it("reports PROCESSING without leaking the opaque execution ref or run binding", async () => {
    const prisma = {
      platformRunEvent: { findMany: vi.fn(async () => [{ runId: "hidden-run-id", payload: { schemaVersion: "adapter-research-candidate/v1", candidateRef: `adapter-research:${"a".repeat(64)}`, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE", route: [{ planType: "REGISTRATION" }] } }]) },
      placementConveyor: { findUnique: vi.fn(async () => ({
      id: "conveyor-1",
      status: "RUNNING",
      concurrency: 1,
      policy: { schemaVersion: "placement-conveyor-policy-v1", targetLinkId: "target-1", executionScope: "FULL_FLOW", captchaSolves: 0, perDomainAiBudgetUsd: .1, maxRegistrationSubmissions: 1, maxPlacementMutations: 1, admission: {} },
      startedAt: new Date(),
      finishedAt: null,
      targetLink: { id: "target-1", url: "https://target.test" },
      attempts: [{
        id: "attempt-1",
        domain: "alpha.test",
        inputIndex: 0,
        attemptNumber: 1,
        route: "UNKNOWN",
        stage: "PROCESSING",
        status: "RUNNING",
        outcome: null,
        blockerCode: null,
        blockerDetail: { routeReason: "NO_EXACT_ADAPTER", browserExecutionRef: "browser_secret_opaque_ref", browserExecutionState: "QUEUED" },
        platformRunId: "hidden-run-id",
        aiCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        durationMs: 0,
        registrationSubmits: 0,
        accountProven: false,
        placementWrites: 0,
        verifiedPublic: false,
        operatorInterventions: 0,
        adapterVersionId: null,
        startedAt: new Date(),
        finishedAt: null
      }]
    })) } };
    const result = await new PlatformConveyorRepository(prisma as never).inspect("conveyor-1");
    const serialized = JSON.stringify(result);

    expect(result.domains[0]).toMatchObject({ stage: "PROCESSING", attempt: { status: "RUNNING" } });
    expect(result).toMatchObject({ summary: { adapterCandidates: 1, replayValidatedAdapterCandidates: 0 }, domains: [{ adapterCandidate: { state: "STATIC_VALIDATED", routability: "UNKNOWN" } }] });
    expect(serialized).not.toContain("browser_secret_opaque_ref");
    expect(serialized).not.toContain("hidden-run-id");
  });

  it("separates autonomous and operator-assisted verified results", async () => {
    const prisma = {
      platformRunEvent: { findMany: vi.fn(async () => []) },
      placementConveyor: { findUnique: vi.fn(async () => ({
        id: "conveyor-1",
        status: "COMPLETED",
        concurrency: 1,
        policy: {},
        startedAt: new Date(),
        finishedAt: new Date(),
        targetLink: { id: "target-1", url: "https://target.test" },
        attempts: [{
          id: "attempt-1", domain: "alpha.test", inputIndex: 0, attemptNumber: 1, route: "KNOWN", stage: "PUBLIC_VERIFICATION",
          status: "TERMINAL", outcome: "VERIFIED_PUBLIC", blockerCode: null, blockerDetail: {}, platformRunId: "run-1",
          aiCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 1, registrationSubmits: 0,
          accountProven: true, placementWrites: 1, verifiedPublic: true, operatorInterventions: 1, adapterVersionId: "adapter-1",
          startedAt: new Date(), finishedAt: new Date(),
        }],
      })) },
    };

    const result = await new PlatformConveyorRepository(prisma as never).inspect("conveyor-1");

    expect(result.summary).toMatchObject({ verifiedPublic: 1, autonomousVerifiedPublic: 0, humanAssistedVerifiedPublic: 1 });
  });

  it("preflights a confirmed exact existing account and reports lineage usability", async () => {
    const prisma = existingCredentialPrisma();
    const repository = new PlatformConveyorRepository(prisma as never);
    const result = await repository.preflightExistingAccount({
      siteId: "site-1",
      domain: "alpha.test",
      targetLinkId: "target-1",
      budgetMaxUsd: .2,
      account: {
        credentialId: "credential-1",
        loginEntrypoint: "https://alpha.test/login",
        loginIdentifierRef: "EMAIL",
        placementHint: { preferredEditUrl: "https://alpha.test/settings", historicalEvidenceRef: "evidence-1", accountLineage: "SAME_ACCOUNT_PROVEN" }
      }
    });

    expect(result).toEqual({ credentialId: "credential-1", siteId: "site-1", accountLineage: "SAME_ACCOUNT_PROVEN", historicalPublicIdentityUsable: true });
    expect(prisma.siteAccountCredential.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.platformAccount.findFirst).toHaveBeenCalledTimes(1);
  });

  it("allows one submitted credential only for candidate login reconciliation", async () => {
    const repository = new PlatformConveyorRepository(existingCredentialPrisma({
      status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-08-25T00:00:00.000Z"),
    }) as never);
    const input = {
      siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: .2,
      account: {
        credentialId: "credential-1", loginEntrypoint: "https://alpha.test/login", loginIdentifierRef: "EMAIL" as const,
        placementHint: { preferredEditUrl: "https://alpha.test/settings", historicalEvidenceRef: "evidence-1", accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const },
      },
    };

    await expect(repository.preflightExistingAccount(input)).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
    await expect(repository.preflightExistingAccount({ ...input, allowSubmittedLoginRecovery: true }))
      .resolves.toMatchObject({ credentialId: "credential-1", siteId: "site-1" });
  });

  it("allows only the submitted credential's own active registration mailbox lease during login recovery", async () => {
    const input = {
      siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: .2,
      allowSubmittedLoginRecovery: true,
      account: {
        credentialId: "credential-1", loginEntrypoint: "https://alpha.test/login", loginIdentifierRef: "EMAIL" as const,
        placementHint: { preferredEditUrl: "https://alpha.test/settings", historicalEvidenceRef: "evidence-1", accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const },
      },
    };
    const submitted = {
      status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-08-25T00:00:00.000Z"), registrationLeaseId: "registration-lease-1",
    };
    const ownLease = new PlatformConveyorRepository(existingCredentialPrisma({
      ...submitted,
      emailAccount: { id: "mail-1", status: "used", secretRef: "mail-secret", resourceLeases: [], registrationMailboxLeases: [{ id: "registration-lease-1" }] },
    }) as never);
    const foreignLease = new PlatformConveyorRepository(existingCredentialPrisma({
      ...submitted,
      emailAccount: { id: "mail-1", status: "used", secretRef: "mail-secret", resourceLeases: [], registrationMailboxLeases: [{ id: "registration-lease-2" }] },
    }) as never);

    await expect(ownLease.preflightExistingAccount(input)).resolves.toMatchObject({ credentialId: "credential-1" });
    await expect(foreignLease.preflightExistingAccount(input)).rejects.toThrow("EXISTING_ACCOUNT_RESOURCE_CONFLICT");
  });

  it("preflights a confirmed username-only existing account without inventing a mailbox dependency", async () => {
    const repository = new PlatformConveyorRepository(existingCredentialPrisma({ emailAccount: null }) as never);

    await expect(repository.preflightExistingAccount({
      siteId: "site-1",
      domain: "alpha.test",
      targetLinkId: "target-1",
      budgetMaxUsd: .2,
      account: {
        credentialId: "credential-1",
        loginEntrypoint: "https://alpha.test/login",
        loginIdentifierRef: "USERNAME",
        placementHint: { preferredEditUrl: "https://alpha.test/settings", historicalEvidenceRef: "evidence-1", accountLineage: "SAME_ACCOUNT_PROVEN" }
      }
    })).resolves.toMatchObject({ credentialId: "credential-1", siteId: "site-1" });
  });

  it("preflights a typed provider token without inventing a mailbox dependency", async () => {
    const repository = new PlatformConveyorRepository(existingCredentialPrisma({
      emailAccount: null,
      secretRef: `fulfillment_auth_${"a".repeat(40)}`,
      firstSubmittedAt: new Date(),
      writerId: "platform-placement-fulfillment-durable",
      sourceLane: "VNEXT",
      registrationPlanHash: "b".repeat(64),
      registrationBindingHash: "c".repeat(64),
      registrationOwnerIdentity: `fulfillment_typed_api_${"d".repeat(24)}`,
    }) as never);

    await expect(repository.preflightExistingAccount({
      siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: .2,
      account: {
        credentialId: "credential-1", credentialAccessKind: "TYPED_API_TOKEN", loginIdentifierRef: "EMAIL",
        placementHint: { historicalEvidenceRef: "typed-token-evidence", accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true },
      },
    })).resolves.toMatchObject({ credentialId: "credential-1", siteId: "site-1" });
  });

  it("keeps an email login fail-closed when the bound mailbox secret is absent", async () => {
    const repository = new PlatformConveyorRepository(existingCredentialPrisma({ emailAccount: null }) as never);

    await expect(repository.preflightExistingAccount({
      siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: .2,
      account: { credentialId: "credential-1", loginEntrypoint: "https://alpha.test/login", loginIdentifierRef: "EMAIL", placementHint: { preferredEditUrl: "https://alpha.test/settings", historicalEvidenceRef: "evidence-1", accountLineage: "SAME_ACCOUNT_PROVEN" } }
    })).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
  });

  it.each([
    ["credential/site mismatch", { siteId: "other-site" }, "EXISTING_ACCOUNT_SITE_MISMATCH"],
    ["disabled site", { site: { domain: "alpha.test", status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: new Date(Date.now() + 60_000) } }, "EXISTING_ACCOUNT_SITE_NOT_READY"]
  ])("keeps existing-account preflight fail-closed for %s", async (_label, override, blocker) => {
    const prisma = existingCredentialPrisma(override);
    const repository = new PlatformConveyorRepository(prisma as never);
    await expect(repository.preflightExistingAccount({
      siteId: "site-1",
      domain: "alpha.test",
      targetLinkId: "target-1",
      budgetMaxUsd: .2,
      account: { credentialId: "credential-1", loginEntrypoint: "https://alpha.test/login", loginIdentifierRef: "EMAIL", placementHint: { preferredEditUrl: "https://alpha.test/settings", historicalEvidenceRef: "evidence-1", accountLineage: "SAME_ACCOUNT_PROVEN" } }
    })).rejects.toThrow(blocker);
  });

  it("leaves a proxy-required existing account runnable for fulfillment capability binding", async () => {
    const repository = new PlatformConveyorRepository(existingCredentialPrisma({
      site: { domain: "alpha.test", status: "active", automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: null }
    }) as never);

    await expect(repository.preflightExistingAccount({
      siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: .2,
      account: { credentialId: "credential-1", loginEntrypoint: "https://alpha.test/login", loginIdentifierRef: "EMAIL", placementHint: { preferredEditUrl: "https://alpha.test/settings", historicalEvidenceRef: "evidence-1", accountLineage: "SAME_ACCOUNT_PROVEN" } }
    })).resolves.toMatchObject({ credentialId: "credential-1", siteId: "site-1" });
  });

  it("bounds recovery to conveyors that can make progress", async () => {
    const findMany = vi.fn(async () => [{ id: "conveyor-1" }]);
    const repository = new PlatformConveyorRepository({ placementConveyor: { findMany } } as never);

    await expect(repository.recoverableConveyorIds(1_000)).resolves.toEqual(["conveyor-1"]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 100,
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          expect.objectContaining({ status: "RUNNING" }),
          { status: "STOP_REQUESTED", attempts: { none: { status: "RUNNING" } } },
        ]),
      }),
    }));
  });

  it("atomically admits only the exact prepared VNext conveyor set", async () => {
    const admittedAt = new Date("2026-08-24T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(admittedAt);
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({
          id: "run-1", projectId: "project-1", status: "queued", executionOwner: "vnext", executionAdmittedAt: null,
          project: { status: "queued" },
        })),
        update: vi.fn(async () => ({})),
      },
      placementConveyor: {
        findMany: vi.fn(async () => [{ id: "conveyor-1", status: "ADMISSION_PENDING" }, { id: "conveyor-2", status: "ADMISSION_PENDING" }]),
        updateMany: vi.fn(async () => ({ count: 2 })),
      },
      project: { update: vi.fn(async () => ({})) },
      auditEvent: { create: vi.fn(async () => ({})) },
    };
    const prisma = {
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1" })) },
      $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
    };
    const repository = new PlatformConveyorRepository(prisma as never);

    await expect(repository.admitPreparedProjectRun("run-1", ["conveyor-2", "conveyor-1"], "operator-1")).resolves.toEqual({
      projectRunId: "run-1", conveyorIds: ["conveyor-1", "conveyor-2"], replayed: false, admittedAt,
    });
    expect(tx.placementConveyor.updateMany).toHaveBeenCalledWith({
      where: { projectRunId: "run-1", id: { in: ["conveyor-1", "conveyor-2"] }, status: "ADMISSION_PENDING" },
      data: { status: "RUNNING" },
    });
    expect(tx.projectRun.update).toHaveBeenCalledWith({ where: { id: "run-1" }, data: {
      status: "queued", executionAdmittedAt: admittedAt, executionReconciledAt: null,
    } });
    vi.useRealTimers();
  });

  it("rejects admission if another conveyor appeared in the project run", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: { findUnique: vi.fn(async () => ({
        id: "run-1", projectId: "project-1", status: "queued", executionOwner: "vnext", executionAdmittedAt: null,
        project: { status: "queued" },
      })) },
      placementConveyor: {
        findMany: vi.fn(async () => [{ id: "conveyor-1", status: "ADMISSION_PENDING" }, { id: "unexpected", status: "ADMISSION_PENDING" }]),
        updateMany: vi.fn(),
      },
    };
    const repository = new PlatformConveyorRepository({
      projectRun: { findUnique: vi.fn(async () => ({ projectId: "project-1" })) },
      $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
    } as never);

    await expect(repository.admitPreparedProjectRun("run-1", ["conveyor-1"], "operator-1"))
      .rejects.toThrow("PROJECT_RUN_ADMISSION_CONVEYOR_SET_CHANGED");
    expect(tx.placementConveyor.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a claim when the parent project run is paused", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      placementConveyorAttempt: {
        findUnique: vi.fn(async () => ({
          id: "attempt-1", conveyorId: "conveyor-1", status: "PENDING", outcome: null,
          conveyor: {
            status: "RUNNING", projectRunId: "run-1", policy: {},
            projectRun: {
              projectId: "project-1", status: "paused", executionOwner: "vnext", executionAdmittedAt: new Date(),
              project: { status: "paused" },
            },
          },
          site: { humanGateProvenance: [] }, permissionEvidence: null,
        })),
        findFirst: vi.fn(),
        updateMany,
      },
    };
    const repository = new PlatformConveyorRepository({
      placementConveyorAttempt: tx.placementConveyorAttempt,
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as never);

    await expect(repository.claim("conveyor-1", "attempt-1", "worker-1", new Date(Date.now() + 60_000))).resolves.toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.skip("refuses a conveyor claim outside the exact runtime candidate authority scope before leasing", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const routeFence = {
      requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_CANARY_APPROVED",
      candidateCanaryAuthorityId: "candidate-authority-other", candidateApprovalHash: "a".repeat(64),
      candidateId: "candidate-draft-1", candidateRef: "adapter-candidate-draft:one", candidateHash: `sha256:${"b".repeat(64)}`,
      candidateReleaseSha: "c".repeat(40), candidatePermissionEvidenceId: "permission-1", executorKind: "BOUNDED_ADAPTIVE_AGENT",
    };
    const attempt = {
      id: "attempt-1", conveyorId: "conveyor-1", status: "PENDING", outcome: null,
      conveyor: {
        status: "RUNNING", projectRunId: "run-1", policy: { allowedEffects: "LIVE", routeFence },
        projectRun: {
          projectId: "project-1", status: "queued", executionOwner: "vnext", executionAdmittedAt: new Date(),
          project: { status: "queued" },
        },
      },
      site: { humanGateProvenance: [] }, permissionEvidence: null,
    };
    const tx = { $executeRaw: vi.fn(async () => 1), placementConveyorAttempt: { findUnique: vi.fn(async () => attempt), findFirst: vi.fn(), updateMany } };
    const prisma = {
      placementConveyorAttempt: { findUnique: vi.fn(async () => ({ conveyorId: "conveyor-1", conveyor: { projectRun: { projectId: "project-1" } } })) },
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    };
    const repository = new PlatformConveyorRepository(
      prisma as never,
      undefined,
      new ConfigService({
        VNEXT_CANDIDATE_CANARY_AUTHORITY_ID: "candidate-authority-selected",
        VNEXT_CANDIDATE_CANARY_AUTHORITY_EXPIRES_AT_EPOCH_SECONDS: String(Math.floor(Date.now() / 1_000) + 1_800),
      }),
    );

    await expect(repository.claim("conveyor-1", "attempt-1", "worker-1", new Date(Date.now() + 60_000)))
      .rejects.toThrow("CONVEYOR_EXECUTION_AUTHORITY_SCOPE_MISMATCH");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("terminalizes queued ownerless LIVE work before acquiring an execution lease", async () => {
    const update = vi.fn(async ({ data }: any) => data);
    const attempt = {
      id: "attempt-1", conveyorId: "conveyor-1", status: "PENDING", outcome: null, startedAt: null,
      conveyor: { status: "RUNNING", projectRunId: null, projectRun: null, policy: { allowedEffects: "LIVE" } },
      site: { humanGateProvenance: [] }, permissionEvidence: null,
    };
    const tx = {
      placementConveyorAttempt: {
        findUnique: vi.fn(async () => attempt),
        findFirst: vi.fn(async () => attempt),
        update,
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      vNextCandidateCanaryAuthority: { findUnique: vi.fn(async () => null) },
    };
    const repository = new PlatformConveyorRepository({
      placementConveyorAttempt: tx.placementConveyorAttempt,
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as never);

    await expect(repository.claim("conveyor-1", "attempt-1", "worker-1", new Date(Date.now() + 60_000)))
      .resolves.toEqual({ state: "terminal", outcome: "POLICY_BLOCKED" });
    expect(update).toHaveBeenCalledWith({ where: { id: "attempt-1" }, data: expect.objectContaining({
      status: "TERMINAL", outcome: "POLICY_BLOCKED", blockerCode: "OWNERLESS_LIVE_CONVEYOR_RETIRED",
    }) });
    expect(tx.placementConveyorAttempt.updateMany).not.toHaveBeenCalled();
  });
});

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

// -------------------------------------------------------------------------------------------------------------------
// Optional total-attempt cap (VERIFLOW-ONE-ATTEMPT-LOCAL-IMPLEMENTATION-20260918).
// The field must be invisible unless asked for: an uncapped submission has to hash exactly as this build hashed before
// the field existed, or every old Idempotency-Key stops resolving. The golden value below was captured by running the
// same fixed submission on the base commit 6b8c3c0, BEFORE this change.
// -------------------------------------------------------------------------------------------------------------------
const GOLDEN_UNCAPPED_INTENT_HASH_AT_6b8c3c0 = "b1332fee378658b6908e704e5b8cc43af64fe350ee2638901674127433f2b2c2";

describe("conveyor total-attempt cap", () => {
  it("leaves the intent hash of an uncapped submission byte-identical to the pre-change build", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW" }, "golden-probe-key");
    expect((fixture.repository as any).intentHash).toBe(GOLDEN_UNCAPPED_INTENT_HASH_AT_6b8c3c0);
    expect((fixture.repository as any).submittedMaxTotalAttemptsPerDomain).toBeNull();
  });

  it("changes the intent hash when a cap is requested, so a capped and an uncapped conveyor are different intents", async () => {
    const capped = fixtureService();
    await capped.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", maxTotalAttemptsPerDomain: 1 }, "golden-probe-key");
    expect((capped.repository as any).intentHash).not.toBe(GOLDEN_UNCAPPED_INTENT_HASH_AT_6b8c3c0);
    expect((capped.repository as any).submittedMaxTotalAttemptsPerDomain).toBe(1);
  });

  it("resolves an old uncapped Idempotency-Key on replay without a cap", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW" }, "replay-key");
    await expect(fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW" }, "replay-key")).resolves.toBeDefined();
  });

  it("refuses to reuse an uncapped Idempotency-Key for a capped submission", async () => {
    const fixture = fixtureService();
    await fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW" }, "replay-key");
    await expect(fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", maxTotalAttemptsPerDomain: 1 }, "replay-key"))
      .rejects.toThrow();
  });

  for (const invalid of [0, -1, 7, 1.5]) {
    it(`rejects an out-of-range or non-integer cap: ${invalid}`, async () => {
      const fixture = fixtureService();
      await expect(fixture.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "FULL_FLOW", maxTotalAttemptsPerDomain: invalid }, "invalid-cap-key"))
        .rejects.toThrow();
    });
  }
});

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

// Root1425 EXISTING_ACCOUNT_LOGIN_PROOF: the conveyor half of ONE login-only proof of ONE bound, actually submitted
// account. Synthetic values only; nothing here reaches a site, mailbox, provider or database.
const LOGIN_PROOF_OWNERSHIP = { projectRunId: "project-run-1", slot: 0 };
const LOGIN_PROOF_FENCE = {
  requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: "adapter-version-known",
  accountRouteKind: "EXISTING_CREDENTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT",
} as const;

describe("Root1425 existing-account login proof conveyor contract", () => {
  it("admits a project-owned ACCOUNT_PROOF behind a KNOWN EXISTING_CREDENTIAL fence with registration fixed at 0", async () => {
    const fixture = fixtureService();
    await expect(fixture.service.submitProject(loginProofInput(), "login-proof-admit", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
      .resolves.toMatchObject({ id: "conveyor-1" });

    expect(fixture.repository.submittedExecutionScope).toBe("ACCOUNT_PROOF");
    expect(fixture.repository.submittedAllowedEffects).toBe("LIVE");
    expect(fixture.repository.submittedRouteFence).toEqual(LOGIN_PROOF_FENCE);
    expect(fixture.repository.submittedMaxRegistrationSubmissions).toBe(0);
    expect(fixture.repository.submittedMaxCaptchaSolves).toBe(0);
    expect(fixture.repository.submittedExistingAccounts).toEqual({
      "known.test": expect.objectContaining({ credentialId: "credential-known", credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginEntrypoint: "https://known.test/login", loginIdentifierRef: "EMAIL" }),
    });
    // Project-owned: the project run schedules it after atomic admission, never the intake itself.
    expect(fixture.queue.jobs).toHaveLength(0);

    const explicitZero = fixtureService();
    await expect(explicitZero.service.submitProject(loginProofInput({ maxRegistrationSubmissions: 0 }), "login-proof-zero", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(explicitZero.repository.submittedMaxRegistrationSubmissions).toBe(0);

    const explicitOne = fixtureService();
    await expect(explicitOne.service.submitProject(loginProofInput({ maxRegistrationSubmissions: 1 }), "login-proof-one", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
      .rejects.toThrow("maxRegistrationSubmissions must be 0..0");
    expect(explicitOne.repository.attempts).toHaveLength(0);
  });

  it.each([
    ["an UNKNOWN candidate fence with a bound account", candidateFence(), true],
    ["an UNKNOWN candidate fence without an account", candidateFence(), false],
    ["an UNKNOWN candidate fence that claims EXISTING_CREDENTIAL", { ...candidateFence(), accountRouteKind: "EXISTING_CREDENTIAL" }, true],
    ["a KNOWN FRESH_REGISTRATION fence", knownFence("FRESH_REGISTRATION"), false],
    ["a KNOWN FRESH_REGISTRATION fence with a bound account", knownFence("FRESH_REGISTRATION"), true],
    ["a KNOWN ACCOUNTLESS fence", knownFence("ACCOUNTLESS"), false],
    ["a KNOWN ACCOUNTLESS fence with a bound account", knownFence("ACCOUNTLESS"), true],
  ] as const)("refuses a project-owned ACCOUNT_PROOF behind %s", async (_label, routeFence, withAccount) => {
    const fixture = fixtureService();

    await expect(fixture.service.submitProject(
      loginProofInput({ routeFence, ...(withAccount ? {} : { existingAccounts: undefined }) }),
      "login-proof-wrong-fence", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast(),
    )).rejects.toThrow("ACCOUNT_PROOF routeFence requires a KNOWN EXISTING_CREDENTIAL route");
    expect(fixture.repository.attempts).toHaveLength(0);
    expect(fixture.repository.submittedExecutionScope).toBeUndefined();
  });

  it("keeps the one-LIVE-domain fence contract for ACCOUNT_PROOF and opens no other bounded scope to a fence", async () => {
    await expect(fixtureService().service.submit(
      { ...loginProofInput({ existingAccounts: undefined }), allowedEffects: "READONLY" },
      "login-proof-readonly-fence",
    )).rejects.toThrow("routeFence requires one LIVE FULL_FLOW domain");
    await expect(fixtureService().service.submit(
      loginProofInput({ domains: ["known.test", "alpha.test"], existingAccounts: [existingAccount("known.test")] }),
      "login-proof-two-domain-fence",
    )).rejects.toThrow("routeFence requires one LIVE FULL_FLOW domain");
    await expect(fixtureService().service.submit(
      { domains: ["known.test"], targetLinkId: "target-1", executionScope: "REGISTRATION_ONLY", routeFence: knownFence("FRESH_REGISTRATION") },
      "registration-only-fence",
    )).rejects.toThrow("routeFence requires one LIVE FULL_FLOW domain");
  });

  it("refuses a fenced ACCOUNT_PROOF unless it is project-owned LIVE work of exactly one bound browser account", async () => {
    const ownerless = fixtureService();
    await expect(ownerless.service.submit(loginProofInput(), "login-proof-ownerless"))
      .rejects.toThrow("ACCOUNT_PROOF_REQUIRES_PROJECT_EXISTING_CREDENTIAL");
    expect(ownerless.repository.attempts).toHaveLength(0);
    expect(ownerless.queue.jobs).toHaveLength(0);

    const accountless = fixtureService();
    await expect(accountless.service.submitProject(loginProofInput({ existingAccounts: undefined }), "login-proof-accountless", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
      .rejects.toThrow("ACCOUNT_PROOF_REQUIRES_PROJECT_EXISTING_CREDENTIAL");
    expect(accountless.repository.attempts).toHaveLength(0);

    const typed = fixtureService();
    const { loginEntrypoint: _browserOnly, ...typedAccount } = existingAccount("known.test");
    await expect(typed.service.submitProject(
      loginProofInput({ existingAccounts: [{ ...typedAccount, credentialAccessKind: "TYPED_API_TOKEN" }] }),
      "login-proof-typed", "operator-1", LOGIN_PROOF_OWNERSHIP, projectCostForecast("TYPED_API", "EXISTING_CREDENTIAL"),
    )).rejects.toThrow("ACCOUNT_PROOF_REQUIRES_PROJECT_EXISTING_CREDENTIAL");
    expect(typed.repository.attempts).toHaveLength(0);
  });

  it("keeps an unfenced ACCOUNT_PROOF on its prior contract", async () => {
    const browser = fixtureService();
    await expect(browser.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "ACCOUNT_PROOF", existingAccounts: [existingAccount("alpha.test")] }, "unfenced-browser-proof"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(browser.repository.submittedRouteFence).toBeNull();
    expect(browser.repository.submittedMaxRegistrationSubmissions).toBe(0);
    expect(browser.queue.jobs).toHaveLength(1);

    const typed = fixtureService();
    const { loginEntrypoint: _browserOnly, ...typedAccount } = existingAccount("alpha.test");
    await expect(typed.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "ACCOUNT_PROOF", existingAccounts: [{ ...typedAccount, credentialAccessKind: "TYPED_API_TOKEN" }] }, "unfenced-typed-proof"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(typed.repository.submittedRouteFence).toBeNull();

    const fresh = fixtureService();
    await expect(fresh.service.submit({ domains: ["alpha.test", "beta.test", "gamma.test"], targetLinkId: "target-1", executionScope: "ACCOUNT_PROOF" }, "unfenced-fresh-proof"))
      .resolves.toMatchObject({ id: "conveyor-1" });
    expect(fresh.repository.submittedRouteFence).toBeNull();
    expect(fresh.repository.submittedMaxRegistrationSubmissions).toBe(1);
  });

  it("passes submittedLoginProof to the existing-account preflight only for the fenced LIVE ACCOUNT_PROOF claim", async () => {
    const events: string[] = [];
    const fixture = fixtureService({ events, routes: { "known.test": knownRoute("EXISTING_CREDENTIAL") } });
    await fixture.service.submitProject(loginProofInput(), "login-proof-process", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());

    await expect(fixture.service.processNext("conveyor-1", "attempt-1"))
      .resolves.toMatchObject({ state: "fulfillment_queued", fulfillmentRef: "fulfillment-attempt-1" });
    expect(fixture.repository.preflightExistingAccountInputs).toEqual([{
      attemptId: "attempt-1", siteId: "site-0", domain: "known.test", targetLinkId: "target-1", budgetMaxUsd: 1.15,
      account: (fixture.repository.submittedExistingAccounts as Record<string, unknown>)["known.test"],
      allowSubmittedLoginRecovery: false, submittedLoginProof: true,
    }]);
    expect(events.indexOf("preflight:known.test")).toBeLessThan(events.indexOf("route:known.test"));
    expect(fixture.resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({
      domain: "known.test", existingAccountReady: true, existingCredentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
    }));
  });

  it("never falls back to a fresh registration when the fenced proof's route drifted away from EXISTING_CREDENTIAL", async () => {
    const fixture = fixtureService({ routes: { "known.test": knownRoute("FRESH_REGISTRATION") } });
    await fixture.service.submitProject(loginProofInput(), "login-proof-route-drift", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());

    await expect(fixture.service.processNext("conveyor-1", "attempt-1"))
      .resolves.toMatchObject({ state: "terminal", outcome: "UNSUPPORTED", blockerCode: "CANARY_ROUTE_FENCE_MISMATCH" });
    expect(fixture.runs.createConveyorRun).not.toHaveBeenCalled();
    expect(fixture.fulfillments.ensure).not.toHaveBeenCalled();
  });

  it("keeps submittedLoginProof false for FULL_FLOW existing-account and unfenced ACCOUNT_PROOF claims", async () => {
    const fullFlow = fixtureService({ routes: { "known.test": knownRoute("EXISTING_CREDENTIAL") } });
    await fullFlow.service.submitProject(loginProofInput({ executionScope: "FULL_FLOW" }), "full-flow-existing", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());
    await expect(fullFlow.service.processNext("conveyor-1", "attempt-1")).resolves.toMatchObject({ state: "fulfillment_queued" });
    expect(fullFlow.repository.preflightExistingAccountInputs).toEqual([{
      attemptId: "attempt-1", siteId: "site-0", domain: "known.test", targetLinkId: "target-1", budgetMaxUsd: 1.15,
      account: (fullFlow.repository.submittedExistingAccounts as Record<string, unknown>)["known.test"],
      allowSubmittedLoginRecovery: false, submittedLoginProof: false,
    }]);

    const unfenced = fixtureService({ routes: { "alpha.test": knownRoute("EXISTING_CREDENTIAL") } });
    await unfenced.service.submit({ domains: ["alpha.test"], targetLinkId: "target-1", executionScope: "ACCOUNT_PROOF", existingAccounts: [existingAccount("alpha.test")] }, "unfenced-proof-process");
    await unfenced.service.processNext(...jobArgs(takeJob(unfenced)));
    expect(unfenced.repository.preflightExistingAccountInputs).toEqual([{
      attemptId: "attempt-1", siteId: "site-0", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: 1.15,
      account: (unfenced.repository.submittedExistingAccounts as Record<string, unknown>)["alpha.test"],
      allowSubmittedLoginRecovery: false, submittedLoginProof: false,
    }]);
  });

  it.each([
    ["a FULL_FLOW scope", { submittedExecutionScope: "FULL_FLOW" }],
    ["READONLY effects", { submittedAllowedEffects: "READONLY" }],
    ["no route fence", { submittedRouteFence: null }],
    ["a KNOWN FRESH_REGISTRATION fence", { submittedRouteFence: knownFence("FRESH_REGISTRATION") }],
    ["a KNOWN ACCOUNTLESS fence", { submittedRouteFence: knownFence("ACCOUNTLESS") }],
    ["an UNKNOWN candidate fence", { submittedRouteFence: candidateFence() }],
    ["an UNKNOWN fence that claims EXISTING_CREDENTIAL", { submittedRouteFence: { ...candidateFence(), accountRouteKind: "EXISTING_CREDENTIAL" } }],
  ])("does not open the submitted-login proof for a persisted claim carrying %s", async (_label, persisted) => {
    const fixture = fixtureService({ routes: { "known.test": knownRoute("EXISTING_CREDENTIAL") } });
    await fixture.service.submitProject(loginProofInput(), "login-proof-persisted-drift", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());
    Object.assign(fixture.repository, persisted);

    await fixture.service.processNext("conveyor-1", "attempt-1");

    expect(fixture.repository.preflightExistingAccountInputs).toEqual([
      expect.objectContaining({ domain: "known.test", allowSubmittedLoginRecovery: false, submittedLoginProof: false }),
    ]);
  });

  it("accepts the single recoverable submitted credential whose own REGISTRATION_SUBMIT settled on the same site", async () => {
    const prisma = loginProofPrisma({
      siblings: [
        { id: "credential-invalid", siteId: "site-1", status: "invalid", confirmedAt: new Date("2026-10-01T00:00:00.000Z"), firstSubmittedAt: new Date("2026-10-01T00:00:00.000Z") },
        { id: "credential-other-site", siteId: "site-2", status: "confirmed", confirmedAt: new Date("2026-10-01T00:00:00.000Z"), firstSubmittedAt: new Date("2026-10-01T00:00:00.000Z") },
      ],
      otherIntents: [
        { id: "intent-other-site", siteId: "site-2", operation: "REGISTRATION_SUBMIT", status: "PREPARED" },
        { id: "intent-failed", siteId: "site-1", operation: "REGISTRATION_SUBMIT", status: "FAILED" },
      ],
    });

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .resolves.toMatchObject({ credentialId: "credential-1", siteId: "site-1" });
  });

  it("refuses missing original mutation without trusted intake provenance even with its own mailbox lease", async () => {
    const prisma = loginProofPrisma({ credential: {
      mutationIntentId: null, registrationLeaseId: "registration-lease-1",
      emailAccount: { id: "mail-1", status: "used", secretRef: "mail-secret", resourceLeases: [], registrationMailboxLeases: [{ id: "registration-lease-1" }] },
    } });

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
    expect(prisma.placementMutationIntent.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ["a confirmed credential", { status: "confirmed", confirmedAt: new Date("2026-10-21T00:00:00.000Z") }],
    ["an allocated credential", { status: "allocated", firstSubmittedAt: null }],
    ["a submitted credential without firstSubmittedAt", { firstSubmittedAt: null }],
    ["a submitted credential already carrying confirmedAt", { confirmedAt: new Date("2026-10-21T00:00:00.000Z") }],
    ["a submitted credential without its secret reference", { secretRef: null }],
    ["a submitted credential whose mailbox secret is absent", { emailAccount: { id: "mail-1", status: "used", secretRef: null, resourceLeases: [], registrationMailboxLeases: [] } }],
  ])("refuses %s as the login-proof subject", async (_label, credential) => {
    const prisma = loginProofPrisma({ credential });

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .rejects.toThrow("EXISTING_ACCOUNT_LOGIN_PROOF_NOT_SUBMITTED");
  });

  it("refuses a typed-API account as the login-proof subject even when its credential row looks submitted", async () => {
    const prisma = loginProofPrisma();
    const { loginEntrypoint: _browserOnly, ...typedAccount } = loginProofPreflight().account;

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight({
      account: { ...typedAccount, credentialAccessKind: "TYPED_API_TOKEN" },
    }))).rejects.toThrow("EXISTING_ACCOUNT_LOGIN_PROOF_NOT_SUBMITTED");
  });

  it.each([
    ["a submitted sibling", { status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-10-19T00:00:00.000Z") }],
    ["a confirmed sibling", { status: "confirmed", confirmedAt: new Date("2026-10-19T00:00:00.000Z"), firstSubmittedAt: new Date("2026-10-18T00:00:00.000Z") }],
    ["a sibling stamped confirmedAt", { status: "allocated", confirmedAt: new Date("2026-10-19T00:00:00.000Z"), firstSubmittedAt: null }],
    ["a dispatched, still-allocated sibling", { status: "allocated", confirmedAt: null, firstSubmittedAt: new Date("2026-10-19T00:00:00.000Z") }],
    ["a legacy submitted sibling without firstSubmittedAt", { status: "submitted", confirmedAt: null, firstSubmittedAt: null }],
    ["a legacy confirmed sibling without timestamps", { status: "confirmed", confirmedAt: null, firstSubmittedAt: null }],
  ])("refuses the proof as ambiguous when the site carries %s", async (_label, sibling) => {
    const prisma = loginProofPrisma({ siblings: [{ id: "credential-sibling", siteId: "site-1", ...sibling }] });

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });

  it.each(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"])("refuses the proof as ambiguous while a %s REGISTRATION_SUBMIT is unresolved on the site", async (status) => {
    const prisma = loginProofPrisma({ otherIntents: [{ id: "intent-unresolved", siteId: "site-1", operation: "REGISTRATION_SUBMIT", status }] });

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });

  it.each([
    ["is missing", null],
    ["belongs to another site", { id: "intent-registration-1", siteId: "site-2", operation: "REGISTRATION_SUBMIT", status: "SETTLED" }],
    ["is not a REGISTRATION_SUBMIT", { id: "intent-registration-1", siteId: "site-1", operation: "LOGIN_SUBMIT", status: "SETTLED" }],
    ["is FAILED, not SETTLED", { id: "intent-registration-1", siteId: "site-1", operation: "REGISTRATION_SUBMIT", status: "FAILED" }],
    ["is CANCELLED, not SETTLED", { id: "intent-registration-1", siteId: "site-1", operation: "REGISTRATION_SUBMIT", status: "CANCELLED" }],
  ])("refuses the proof lineage when the credential's own mutation intent %s", async (_label, ownIntent) => {
    const prisma = loginProofPrisma({ ownIntent });

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
  });

  it.each([
    ["another site's credential", { siteId: "site-2" }],
    ["a credential whose site is another host", { site: { domain: "beta.test", status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null } }],
  ])("refuses %s before any proof-subject query", async (_label, credential) => {
    const prisma = loginProofPrisma({ credential });

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .rejects.toThrow("EXISTING_ACCOUNT_SITE_MISMATCH");
    expect(prisma.siteAccountCredential.count).not.toHaveBeenCalled();
    expect(prisma.placementMutationIntent.count).not.toHaveBeenCalled();
  });

  it.each([
    ["a disabled site", { credential: { site: { domain: "alpha.test", status: "active", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: new Date(Date.now() + 60_000) } } }, "EXISTING_ACCOUNT_SITE_NOT_READY"],
    ["an automation-forbidden site", { credential: { site: { domain: "alpha.test", status: "active", automationAllowed: false, requiresCaptcha: false, requiresProxy: false, disabledUntil: null } } }, "EXISTING_ACCOUNT_SITE_NOT_READY"],
    ["an active mailbox resource lease", { credential: { emailAccount: { id: "mail-1", status: "used", secretRef: "mail-secret", resourceLeases: [{ id: "resource-lease-1" }], registrationMailboxLeases: [] } } }, "EXISTING_ACCOUNT_RESOURCE_CONFLICT"],
    ["a foreign registration mailbox lease", { credential: { registrationLeaseId: "registration-lease-1", emailAccount: { id: "mail-1", status: "used", secretRef: "mail-secret", resourceLeases: [], registrationMailboxLeases: [{ id: "registration-lease-2" }] } } }, "EXISTING_ACCOUNT_RESOURCE_CONFLICT"],
    ["an unfinished PlatformAccount run", { platformAccount: { id: "platform-account-1" } }, "ACCOUNT_PROOF_ATTEMPT_CONFLICT"],
    ["another RUNNING attempt on the site", { runningAttempt: { id: "attempt-2" } }, "ACCOUNT_PROOF_ATTEMPT_CONFLICT"],
    ["a missing target link", { targetMissing: true }, "EXISTING_ACCOUNT_TARGET_MISSING"],
  ] as const)("keeps the existing preflight conflicts for the proof subject: %s", async (_label, options, blocker) => {
    const prisma = loginProofPrisma(options as LoginProofPrismaOptions);

    await expect(new PlatformConveyorRepository(prisma as never).preflightExistingAccount(loginProofPreflight()))
      .rejects.toThrow(blocker);
  });

  it("does not widen the confirmed-account preflight without the login proof", async () => {
    const withoutProof = loginProofPrisma();
    const repository = new PlatformConveyorRepository(withoutProof as never);
    const { submittedLoginProof: _proof, ...plain } = loginProofPreflight();

    await expect(repository.preflightExistingAccount(plain)).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
    await expect(repository.preflightExistingAccount({ ...plain, submittedLoginProof: false })).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
    expect(withoutProof.siteAccountCredential.count).not.toHaveBeenCalled();
    expect(withoutProof.placementMutationIntent.count).not.toHaveBeenCalled();
    expect(withoutProof.placementMutationIntent.findUnique).not.toHaveBeenCalled();

    // Candidate submitted-login recovery keeps its own contract and runs none of the proof-subject queries.
    const recovery = loginProofPrisma({ siblings: [{ id: "credential-sibling", siteId: "site-1", status: "confirmed", confirmedAt: new Date("2026-10-19T00:00:00.000Z"), firstSubmittedAt: null }] });
    await expect(new PlatformConveyorRepository(recovery as never).preflightExistingAccount({ ...plain, allowSubmittedLoginRecovery: true }))
      .resolves.toMatchObject({ credentialId: "credential-1" });
    expect(recovery.siteAccountCredential.count).not.toHaveBeenCalled();
    expect(recovery.placementMutationIntent.count).not.toHaveBeenCalled();
  });

  // Root1780 LOGIN_PROOF_ONLY: the purpose-scoped route reason is a fence ONLY of an ACCOUNT_PROOF.
  it("admits a LOGIN_PROOF_ONLY fence only for ACCOUNT_PROOF and keeps its contract-bound USERNAME identifier", async () => {
    const fence = { ...LOGIN_PROOF_FENCE, requiredReasonCode: "VNEXT_LOGIN_PROOF_ADAPTER_READY", adapterVersionId: "vnext-login-proof-version:one" } as const;
    const fixture = fixtureService();
    await expect(fixture.service.submitProject(loginProofInput({ routeFence: fence, existingAccounts: [{ ...existingAccount("known.test"), loginIdentifierRef: "USERNAME" }] }),
      "login-proof-only-admit", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast())).resolves.toMatchObject({ id: "conveyor-1" });
    expect(fixture.repository.submittedRouteFence).toEqual(fence);
    expect(fixture.repository.submittedExistingAccounts).toEqual({ "known.test": expect.objectContaining({ loginIdentifierRef: "USERNAME" }) });

    for (const executionScope of ["FULL_FLOW", "REGISTRATION_ONLY", "EXISTING_ACCOUNT_READONLY_DISCOVERY"] as const) {
      const other = fixtureService();
      await expect(other.service.submitProject(loginProofInput({ executionScope, routeFence: fence }), `login-proof-only-${executionScope}`, "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
        .rejects.toThrow();
      expect(other.repository.attempts).toHaveLength(0);
    }
    const fullFlow = fixtureService();
    await expect(fullFlow.service.submitProject(loginProofInput({ executionScope: "FULL_FLOW", routeFence: fence }), "login-proof-only-full", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
      .rejects.toThrow("LOGIN_PROOF_ONLY routeFence requires ACCOUNT_PROOF");
  });
});

function knownFence(accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION") {
  return { ...LOGIN_PROOF_FENCE, accountRouteKind };
}

function candidateFence() {
  return {
    requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_READY", candidateId: "candidate-1",
    candidateRef: "adapter-candidate:one", candidateHash: `sha256:${"c".repeat(64)}`, executorKind: "BOUNDED_ADAPTIVE_AGENT",
  } as const;
}

function loginProofForecast() {
  return projectCostForecast("SEMANTIC_BROWSER", "EXISTING_CREDENTIAL");
}

/** The exact conveyor input ProjectsService submits for an EXISTING_ACCOUNT_LOGIN_PROOF canary (registration, CAPTCHA 0). */
function loginProofInput(overrides: Partial<Record<keyof SubmitPlacementConveyorInput, unknown>> = {}): SubmitPlacementConveyorInput {
  return {
    domains: ["known.test"], targetLinkId: "target-1", executionScope: "ACCOUNT_PROOF", allowedEffects: "LIVE", maxCaptchaSolves: 0,
    routeFence: LOGIN_PROOF_FENCE, existingAccounts: [existingAccount("known.test")],
    ...overrides,
  } as SubmitPlacementConveyorInput;
}

type LoginProofPreflightInput = Parameters<PlatformConveyorRepository["preflightExistingAccount"]>[0];

function loginProofPreflight(overrides: Partial<LoginProofPreflightInput> = {}) {
  return {
    attemptId: "attempt-1", siteId: "site-1", domain: "alpha.test", targetLinkId: "target-1", budgetMaxUsd: .2,
    allowSubmittedLoginRecovery: false, submittedLoginProof: true,
    account: {
      credentialId: "credential-1", loginEntrypoint: "https://alpha.test/login", loginIdentifierRef: "EMAIL" as const,
      placementHint: { historicalEvidenceRef: "evidence-1", accountLineage: "ACCOUNT_LINEAGE_UNKNOWN" as const, allowCurrentDiscovery: true },
    },
    ...overrides,
  } satisfies LoginProofPreflightInput;
}

type LoginProofRow = Record<string, unknown>;
type LoginProofPrismaOptions = {
  credential?: Record<string, unknown>;
  siblings?: LoginProofRow[];
  ownIntent?: LoginProofRow | null;
  otherIntents?: LoginProofRow[];
  platformAccount?: { id: string };
  runningAttempt?: { id: string };
  targetMissing?: boolean;
};

/**
 * existingCredentialPrisma for ONE actually submitted browser credential (the proof subject), plus an in-memory sibling
 * credential table and PlacementMutationIntent table that the preflight's count/findUnique queries are evaluated
 * against, so a widened or narrowed Prisma filter changes the outcome instead of being masked by a canned count.
 */
function loginProofPrisma(options: LoginProofPrismaOptions = {}) {
  const credentialFields = {
    status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-10-20T00:00:00.000Z"), secretRef: "opaque",
    mutationIntentId: "intent-registration-1", runId: "original-run", intentId: "original-fulfillment", sourceLane: "VNEXT",
    ...options.credential,
  };
  const base = existingCredentialPrisma(credentialFields);
  const self = { id: "credential-1", siteId: "site-1", ...credentialFields };
  const credentials: LoginProofRow[] = [self, ...(options.siblings ?? [])];
  const ownIntent = options.ownIntent === undefined
    ? { id: "intent-registration-1", siteId: "site-1", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE", runId: "original-run", fulfillmentRef: "original-fulfillment", settlementReceiptRef: mutationReconciliationReceiptRef("intent-registration-1", "INDETERMINATE") }
    : options.ownIntent;
  const intents: LoginProofRow[] = [...(ownIntent ? [ownIntent] : []), ...(options.otherIntents ?? [])];
  if (options.platformAccount) base.platformAccount.findFirst.mockResolvedValue(options.platformAccount as never);
  if (options.runningAttempt) base.placementConveyorAttempt.findFirst.mockResolvedValue(options.runningAttempt as never);
  if (options.targetMissing) base.targetLink.findUnique.mockResolvedValue(null as never);
  return {
    ...base,
    siteAccountCredential: {
      ...base.siteAccountCredential,
      count: vi.fn(async ({ where }: { where: LoginProofRow }) => credentials.filter((row) => matchesPrismaWhere(row, where)).length),
      findMany: vi.fn(async ({ where }: { where: LoginProofRow }) => credentials.filter((row) => matchesPrismaWhere(row, where))),
    },
    placementConveyorAttempt: { ...base.placementConveyorAttempt, findUnique: vi.fn(async () => ({ siteId: "site-1", status: "TERMINAL" })) },
    placementMutationIntent: {
      findMany: vi.fn(async ({ where, take }: { where: LoginProofRow; take?: number }) => intents.filter((row) => matchesPrismaWhere(row, where)).slice(0,take)),
      count: vi.fn(async ({ where }: { where: LoginProofRow }) => intents.filter((row) => matchesPrismaWhere(row, where)).length),
      findUnique: vi.fn(async ({ where, select }: { where: { id: string }; select: Record<string, boolean> }) => {
        const row = intents.find((intent) => intent.id === where.id);
        return row ? select ? Object.fromEntries(Object.keys(select).map((key) => [key, row[key]])) : row : null;
      }),
    },
  };
}

/** Minimal Prisma where evaluator for the operators the login-proof preflight uses; anything else fails loudly. */
function matchesPrismaWhere(row: LoginProofRow, where: LoginProofRow): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as LoginProofRow[]).some((branch) => matchesPrismaWhere(row, branch));
    if (key === "AND") return (condition as LoginProofRow[]).every((branch) => matchesPrismaWhere(row, branch));
    const value = row[key] ?? null;
    if (condition === null || typeof condition !== "object" || condition instanceof Date) return value === condition;
    return Object.entries(condition as LoginProofRow).every(([operator, operand]) => {
      if (operator === "not") return value !== (operand ?? null);
      if (operator === "in") return (operand as unknown[]).includes(value);
      throw new Error(`unsupported Prisma operator in login-proof fixture: ${operator}`);
    });
  });
}

// Root2734: the optional login e-mail confirmation capability on the existing-account login proof. Synthetic values only.
describe("Root2734 optional login e-mail confirmation capability on the ACCOUNT_PROOF conveyor", () => {
  const capability = (over: Record<string, unknown> = {}) => ({ schema: "veriflow-login-email-confirmation-capability/v1", credentialRef: "credential-known",
    siteHost: "known.test", mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT", maxConfirmationSubmits: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), ...over });

  it("absent: the createOrGet input and the intent hash carry no capability (unchanged)", async () => {
    const fixture = fixtureService();
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await fixture.service.submitProject(loginProofInput(), "login-proof-absent", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());
    const input = createOrGet.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).not.toHaveProperty("loginEmailConfirmation");
    const withCap = fixtureService();
    const createWith = vi.spyOn(withCap.repository, "createOrGet");
    const fixed = capability({ expiresAt: "2099-01-01T00:00:00.000Z" });
    await withCap.service.submitProject(loginProofInput({ loginEmailConfirmation: fixed }), "login-proof-absent", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());
    const present = createWith.mock.calls[0]![0] as Record<string, unknown>;
    expect(present.loginEmailConfirmation).toEqual(fixed);
    expect(present.intentHash).not.toBe(input.intentHash);
  });

  it.each([
    ["a malformed object", { ...capability(), extra: true }],
    ["another credential", capability({ credentialRef: "credential-other" })],
    ["another host", capability({ siteHost: "other.test" })],
    ["an expired capability", capability({ expiresAt: new Date(Date.now() - 1_000).toISOString() })],
    ["two submits", capability({ maxConfirmationSubmits: 2 })],
  ])("refuses %s before anything is created", async (_label, loginEmailConfirmation) => {
    const fixture = fixtureService();
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await expect(fixture.service.submitProject(loginProofInput({ loginEmailConfirmation }), "login-proof-bad-cap", "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
      .rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID");
    expect(createOrGet).not.toHaveBeenCalled();
  });

  it("refuses the capability outside a fenced, project-owned ACCOUNT_PROOF", async () => {
    const fixture = fixtureService();
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await expect(fixture.service.submit(loginProofInput({ loginEmailConfirmation: capability() }), "login-proof-ownerless-cap"))
      .rejects.toThrow(/LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID|ACCOUNT_PROOF_REQUIRES_PROJECT_EXISTING_CREDENTIAL|LIVE_OPERATOR_START_RETIRED/u);
    expect(createOrGet).not.toHaveBeenCalled();
  });

  /** The real repository policy writer over a minimal synthetic transaction. */
  async function persistedPolicy(loginEmailConfirmation?: unknown, scope: string = "ACCOUNT_PROOF", routeFence: unknown = LOGIN_PROOF_FENCE) {
    let created: any = null;
    const any = (value: unknown) => vi.fn(async () => value);
    const tx: any = {
      $executeRaw: any(1),
      placementConveyor: { findUnique: any(null), create: vi.fn(async ({ data }: any) => { created = data; return { id: "conveyor-root2734" }; }) },
      targetLink: { findUnique: any({ id: "target-1", url: "https://target.test/", projectId: "project-1" }) },
      projectRun: { findUnique: any({ projectId: "project-1", status: "queued", executionOwner: "vnext", executionAdmittedAt: null, domainPlan: null, project: { status: "queued" } }) },
      siteIntakeBatch: { create: any({ id: "intake-1" }) },
      site: { findMany: any([{ id: "site-1", domain: "known.test", url: "https://known.test", anonymousEnrichments: [] }]) },
      siteIntakeCandidate: { create: any({ id: "candidate-1" }) },
      job: { findFirst: any(null) },
      placementConveyorAttempt: { findFirst: any(null), createMany: any({ count: 1 }) },
      resourceLease: { findFirst: any(null) },
    };
    const prisma: any = { placementConveyor: { findUnique: any(null) }, $transaction: vi.fn(async (work: any) => work(tx)) };
    const repository = new PlatformConveyorRepository(prisma);
    await repository.createOrGet({ idempotencyKey: "key", intentHash: "hash", domains: ["known.test"], targetLinkId: "target-1", actorId: "operator-1", budgetMaxUsd: .2,
      globalAiBudgetUsd: .2, maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, executionScope: scope as never, existingAccountsByDomain: {},
      allowedEffects: "LIVE", shadowManifest: null, adapterFactoryManifest: null, projectOwnership: { projectRunId: "run-1", slot: 0 } as never, routeFence: routeFence as never,
      providerCostForecast: null, ...(loginEmailConfirmation ? { loginEmailConfirmation: loginEmailConfirmation as never } : {}) });
    return created.policy as Record<string, unknown>;
  }

  it("the same policy writer persists it verbatim, and an absent capability leaves the policy byte-identical", async () => {
    const absent = await persistedPolicy();
    expect(absent).not.toHaveProperty("loginEmailConfirmation");
    const present = await persistedPolicy(capability({ expiresAt: "2099-01-01T00:00:00.000Z" }));
    expect(present.loginEmailConfirmation).toEqual(capability({ expiresAt: "2099-01-01T00:00:00.000Z" }));
    const { loginEmailConfirmation: _cap, ...rest } = present;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(absent));
  });

  // Root3498 C1: the same strict capability on a FULL_FLOW project canary of both authority kinds. Synthetic values only.
  describe("FULL_FLOW (Root3498 C1)", () => {
    const fullFlowInput = (overrides: Partial<Record<keyof SubmitPlacementConveyorInput, unknown>> = {}) =>
      loginProofInput({ executionScope: "FULL_FLOW", routeFence: knownFence("EXISTING_CREDENTIAL"), ...overrides });
    const approved = () => fullFlowInput({ loginEmailConfirmation: capability() });
    const candidate = () => fullFlowInput({ routeFence: candidateFence(), loginEmailConfirmation: capability() });
    const submit = (fixture: ReturnType<typeof fixtureService>, input: SubmitPlacementConveyorInput, key: string) =>
      fixture.service.submitProject(input, key, "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());

    it.each([["an approved adapter fence", approved], ["a candidate fence", candidate]] as const)("accepts it on a project-owned LIVE FULL_FLOW behind %s with one bound browser account and registration fixed at 0", async (_label, input) => {
      const absent = fixtureService(); const createAbsent = vi.spyOn(absent.repository, "createOrGet");
      await submit(absent, { ...input(), loginEmailConfirmation: undefined }, "full-flow-absent");
      expect(createAbsent.mock.calls[0]![0]).not.toHaveProperty("loginEmailConfirmation");
      const fixture = fixtureService(); const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
      const cap = capability({ expiresAt: "2099-01-01T00:00:00.000Z" });
      await expect(submit(fixture, { ...input(), loginEmailConfirmation: cap }, "full-flow-cap")).resolves.toMatchObject({ id: "conveyor-1" });
      const stored = createOrGet.mock.calls[0]![0] as Record<string, unknown>;
      expect(stored).toMatchObject({ executionScope: "FULL_FLOW", allowedEffects: "LIVE", maxRegistrationSubmissions: 0, loginEmailConfirmation: cap });
      expect(stored.intentHash).not.toBe(createAbsent.mock.calls[0]![0].intentHash);
      expect(fixture.queue.jobs).toHaveLength(0);
    });

    it.each([
      ["a malformed object", () => ({ ...capability(), extra: true })],
      ["another credential", () => capability({ credentialRef: "credential-other" })],
      ["another host", () => capability({ siteHost: "other.test" })],
      ["an expired capability", () => capability({ expiresAt: new Date(Date.now() - 1_000).toISOString() })],
      ["two submits", () => capability({ maxConfirmationSubmits: 2 })],
    ])("refuses %s before anything is created", async (_label, make) => {
      for (const input of [approved(), candidate()]) {
        const fixture = fixtureService(); const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
        await expect(submit(fixture, { ...input, loginEmailConfirmation: make() }, "full-flow-bad-cap")).rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID");
        expect(createOrGet).not.toHaveBeenCalled();
      }
    });

    it.each([
      ["a KNOWN FRESH_REGISTRATION fence", { routeFence: knownFence("FRESH_REGISTRATION") }],
      ["a KNOWN ACCOUNTLESS fence", { routeFence: knownFence("ACCOUNTLESS") }],
      ["an approved fence with no bound account", { existingAccounts: undefined }],
      ["a candidate fence with no bound account", { routeFence: candidateFence(), existingAccounts: undefined }],
      ["two bound accounts", { existingAccounts: [existingAccount("known.test"), existingAccount("known.test")] }],
      ["a typed API token account", { existingAccounts: [{ ...existingAccount("known.test"), credentialAccessKind: "TYPED_API_TOKEN", loginEntrypoint: undefined }] }],
    ])("refuses it behind %s", async (_label, change) => {
      const fixture = fixtureService(); const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
      await expect(submit(fixture, fullFlowInput({ loginEmailConfirmation: capability(), ...change }), "full-flow-wrong-shape")).rejects.toThrow();
      expect(createOrGet).not.toHaveBeenCalled();
    });

    it("refuses it without project ownership, in READONLY effects and in the other scopes, and still refuses two domains", async () => {
      const ownerless = fixtureService();
      await expect(ownerless.service.submit(approved(), "full-flow-ownerless-cap")).rejects.toThrow();
      expect(ownerless.repository.attempts).toHaveLength(0);
      for (const input of [{ ...approved(), allowedEffects: "READONLY" }, { ...approved(), executionScope: "REGISTRATION_ONLY" }, { ...approved(), domains: ["known.test", "alpha.test"] }]) {
        const fixture = fixtureService(); const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
        await expect(submit(fixture, input as never, "full-flow-bad-scope")).rejects.toThrow();
        expect(createOrGet).not.toHaveBeenCalled();
      }
    });

    it("the same policy writer persists it verbatim under FULL_FLOW for both fences, and the policy is otherwise byte-identical", async () => {
      for (const fence of [knownFence("EXISTING_CREDENTIAL"), candidateFence()]) {
        const absent = await persistedPolicy(undefined, "FULL_FLOW", fence);
        const present = await persistedPolicy(capability({ expiresAt: "2099-01-01T00:00:00.000Z" }), "FULL_FLOW", fence);
        expect(present.executionScope).toBe("FULL_FLOW");
        expect(present.loginEmailConfirmation).toEqual(capability({ expiresAt: "2099-01-01T00:00:00.000Z" }));
        const { loginEmailConfirmation: _cap, ...rest } = present;
        expect(JSON.stringify(rest)).toBe(JSON.stringify(absent));
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Q3 (owner-delegated, ruled R1 exception in the stricter direction): every canary admission asks the conveyor for
// maxTotalAttemptsPerDomain 1 (projects.service.ts). The conveyor writes the cap into the policy and the intent hash ONLY when
// it is set, so the ordinary (uncapped) project submission is byte-identical to `main`. The golden hashes below were computed
// with `main`'s own code (baseline eca05529, the same fixtureService and the same fixed submissions), not with this build.
// ---------------------------------------------------------------------------------------------------------------------
const MAIN_UNCAPPED_PROJECT_INTENT_HASH = {
  ACCOUNT_PROOF: "dc340ba1f3fb1eae84d62af2e5b5444e3fede07a8c5532fc54540db494e2690e",
  APPROVED_FULL_FLOW: "a48d621af8f781cb3e7c2ded89f8b5e1b7840c6b5f97c4ac44220762fdba8d5c",
  CANDIDATE_FULL_FLOW: "cf28c04ea8943962937e42973a8c719dfe6b24b853eb6d03f5a67bf244f8d35a",
} as const;

describe("Q3 canary one-attempt cap at the conveyor: present only when requested, ordinary path byte-identical to main", () => {
  const KINDS: Array<[keyof typeof MAIN_UNCAPPED_PROJECT_INTENT_HASH, () => SubmitPlacementConveyorInput]> = [
    ["ACCOUNT_PROOF", () => loginProofInput()],
    ["APPROVED_FULL_FLOW", () => loginProofInput({ executionScope: "FULL_FLOW", routeFence: knownFence("EXISTING_CREDENTIAL") })],
    ["CANDIDATE_FULL_FLOW", () => loginProofInput({ executionScope: "FULL_FLOW", routeFence: candidateFence() })],
  ];
  const submit = async (input: SubmitPlacementConveyorInput, key: string) => {
    const fixture = fixtureService();
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await fixture.service.submitProject(input, key, "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());
    return { stored: createOrGet.mock.calls[0]![0] as Record<string, unknown>, intentHash: (fixture.repository as any).intentHash as string };
  };

  /** The real repository policy writer over a minimal synthetic transaction (same shape as the Root2734 helper). */
  async function persistedPolicy(input: Record<string, unknown>) {
    let created: any = null;
    const any = (value: unknown) => vi.fn(async () => value);
    const tx: any = {
      $executeRaw: any(1),
      placementConveyor: { findUnique: any(null), create: vi.fn(async ({ data }: any) => { created = data; return { id: "conveyor-q3" }; }) },
      targetLink: { findUnique: any({ id: "target-1", url: "https://target.test/", projectId: "project-1" }) },
      projectRun: { findUnique: any({ projectId: "project-1", status: "queued", executionOwner: "vnext", executionAdmittedAt: null, domainPlan: null, project: { status: "queued" } }) },
      siteIntakeBatch: { create: any({ id: "intake-1" }) },
      site: { findMany: any([{ id: "site-1", domain: "known.test", url: "https://known.test", anonymousEnrichments: [] }]) },
      siteIntakeCandidate: { create: any({ id: "candidate-1" }) },
      job: { findFirst: any(null) },
      placementConveyorAttempt: { findFirst: any(null), createMany: any({ count: 1 }) },
      resourceLease: { findFirst: any(null) },
    };
    const prisma: any = { placementConveyor: { findUnique: any(null) }, $transaction: vi.fn(async (work: any) => work(tx)) };
    await new PlatformConveyorRepository(prisma).createOrGet({ idempotencyKey: "key", intentHash: "hash", domains: ["known.test"], targetLinkId: "target-1", actorId: "operator-1",
      budgetMaxUsd: .2, globalAiBudgetUsd: .2, maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, executionScope: "ACCOUNT_PROOF", existingAccountsByDomain: {},
      allowedEffects: "LIVE", shadowManifest: null, adapterFactoryManifest: null, projectOwnership: { projectRunId: "run-1", slot: 0 } as never,
      routeFence: LOGIN_PROOF_FENCE as never, providerCostForecast: null, ...input } as never);
    return created.policy as Record<string, unknown>;
  }

  it.each(KINDS)("%s: the ordinary (uncapped) submission hashes exactly as main's code hashed it and hands createOrGet no cap", async (kind, build) => {
    const { stored, intentHash } = await submit(build(), `q3-ordinary-${kind}`);
    expect(intentHash).toBe(MAIN_UNCAPPED_PROJECT_INTENT_HASH[kind]);
    expect(stored.maxTotalAttemptsPerDomain).toBeNull();
  });

  it.each(KINDS)("%s: a canary submission with cap 1 reaches createOrGet with cap 1 and is a different intent from the uncapped one", async (kind, build) => {
    const { stored, intentHash } = await submit({ ...build(), maxTotalAttemptsPerDomain: 1 }, `q3-canary-${kind}`);
    expect(stored.maxTotalAttemptsPerDomain).toBe(1);
    expect(intentHash).not.toBe(MAIN_UNCAPPED_PROJECT_INTENT_HASH[kind]);
  });

  it.each(KINDS)("%s: a same-key replay that adds the cap to a conveyor started without it is refused (fails closed, no silent re-use)", async (kind, build) => {
    const fixture = fixtureService();
    await fixture.service.submitProject(build(), `q3-replay-${kind}`, "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast());
    await expect(fixture.service.submitProject({ ...build(), maxTotalAttemptsPerDomain: 1 }, `q3-replay-${kind}`, "operator-1", LOGIN_PROOF_OWNERSHIP, loginProofForecast()))
      .rejects.toThrow();
  });

  it("the stored canary policy carries maxTotalAttemptsPerDomain 1 and the ordinary policy has no such key; apart from that one key the two policies are identical", async () => {
    const ordinary = await persistedPolicy({ intentHash: "hash" });
    const canary = await persistedPolicy({ intentHash: "hash", maxTotalAttemptsPerDomain: 1 });
    expect(canary.maxTotalAttemptsPerDomain).toBe(1);
    expect(ordinary).not.toHaveProperty("maxTotalAttemptsPerDomain");
    expect(Object.keys(ordinary)).not.toContain("maxTotalAttemptsPerDomain");
    const { maxTotalAttemptsPerDomain: _cap, ...rest } = canary;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(ordinary));
  });

  it("a stored policy with null or undefined cap input writes no key (the ordinary submission passes null)", async () => {
    for (const cap of [undefined, null]) {
      expect(await persistedPolicy({ intentHash: "hash", maxTotalAttemptsPerDomain: cap })).not.toHaveProperty("maxTotalAttemptsPerDomain");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Q15 (owner-delegated): NO new refusal. Both recovery admissions (login recovery and activation) refuse while ANY attempt of ANY
// scope is PENDING or RUNNING on the site (an ACCOUNT_PROOF run is such an attempt) and once the credential is no longer a
// submitted, unconfirmed one (a proof that confirmed it). Pinned here for BOTH modes; the ACCOUNT_ONLY history rules live in
// platform-conveyor-submitted-account-recovery*.test.ts and the PostgreSQL activation suites.
// ---------------------------------------------------------------------------------------------------------------------
import { assertAccountActivationAvailableTx, assertAccountRecoveryAvailableTx } from "./platform-conveyor.service";

describe("Q15 recovery and activation admission are exclusive with a running account-proof attempt and with a proof-confirmed credential", () => {
  type Open = { id: string; siteId: string; status: string; executionScope?: string } | null;
  function admissionTx(options: { open?: Open; credential?: Record<string, unknown> | null } = {}) {
    const attemptWheres: any[] = [];
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      siteAccountCredential: { findUnique: vi.fn(async () => options.credential === undefined ? { siteId: "site-1", status: "submitted", confirmedAt: null } : options.credential) },
      placementConveyor: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
      placementConveyorAttempt: { findFirst: vi.fn(async ({ where }: any) => { attemptWheres.push(where); return options.open && where.siteId === options.open.siteId && where.status.in.includes(options.open.status) ? { id: options.open.id } : null; }) },
    };
    return Object.assign(tx, { attemptWheres });
  }
  const recoveryMarker = { credentialId: "credential-1", mode: "ACCOUNT_ONLY" } as never;
  const activationMarker = { credentialId: "credential-1", mode: "ACTIVATION_ONLY", reservationLifecycleId: "lifecycle-1" } as never;
  const admission = { requestKey: "activation-key-q15", projectId: "project-1", releaseSha: "d".repeat(40), now: new Date("2026-10-20T00:00:00.000Z") };
  const ADMISSIONS: Array<[string, (tx: any) => Promise<unknown>]> = [
    ["ACCOUNT_ONLY recovery", (tx) => assertAccountRecoveryAvailableTx(tx, recoveryMarker, "site-1")],
    ["ACTIVATION_ONLY activation", (tx) => assertAccountActivationAvailableTx(tx, activationMarker, "site-1", "alpha.test", admission as never)],
  ];

  it.each(ADMISSIONS)("%s: a RUNNING or PENDING ACCOUNT_PROOF attempt on the site refuses with ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT, and the guard is not scope-narrowed", async (_label, admit) => {
    for (const status of ["RUNNING", "PENDING"]) {
      const tx = admissionTx({ open: { id: "proof-attempt", siteId: "site-1", status, executionScope: "ACCOUNT_PROOF" } });
      await expect(admit(tx)).rejects.toThrow("ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT");
      expect(tx.attemptWheres).toEqual([{ siteId: "site-1", status: { in: ["PENDING", "RUNNING"] } }]);
    }
  });

  it.each(ADMISSIONS)("%s: an open attempt on ANOTHER site does not block (the refusal above is the site-wide open attempt)", async (_label, admit) => {
    const tx = admissionTx({ open: { id: "other-site-attempt", siteId: "site-2", status: "RUNNING" } });
    // Activation proceeds to its record match, which this fake does not provide: it must reach THAT refusal, not the attempt conflict.
    const outcome = await admit(tx).then(() => "admitted", (error: Error) => error.message);
    expect(outcome).not.toBe("ACCOUNT_RECOVERY_SITE_ATTEMPT_CONFLICT");
  });

  it.each(ADMISSIONS)("%s: a credential that a proof confirmed meanwhile is refused ACCOUNT_RECOVERY_CREDENTIAL_CHANGED before the site is read", async (_label, admit) => {
    const tx = admissionTx({ credential: { siteId: "site-1", status: "confirmed", confirmedAt: new Date("2026-10-19T00:00:00.000Z") }, open: { id: "x", siteId: "site-1", status: "RUNNING" } });
    await expect(admit(tx)).rejects.toThrow("ACCOUNT_RECOVERY_CREDENTIAL_CHANGED");
    expect(tx.placementConveyorAttempt.findFirst).not.toHaveBeenCalled();
  });
});

import { ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE } from "./platform-placement-fulfillment";
import { projectAccountRef } from "../projects/project-account-capability";

// Golden SHA-256 intentHash digests computed directly on baseline HEAD 81b88a3670a752fcbb2ec6c034026b432aa1d143
// with this file's fixtureService, LOGIN_PROOF_OWNERSHIP, and projectCostForecast("SEMANTIC_BROWSER", "FRESH_REGISTRATION").
const HEAD_81B88A36_FRESH_CONVEYOR_INTENT_HASH = {
  ORDINARY_PROJECT_KNOWN_FRESH: "2e20dbc2d60fd137407e578b424f2eadce277bcccc418152414af225ace8bbf0",
  ORDINARY_PROJECT_CANDIDATE_FRESH: "dfee489edae8e36721ec06de62d28e7ce9bcabd6f46ebc1a99503d7552256c48",
  IMPLICIT_APPROVED_CANARY: "8258742bc609007e352a4ee0d331a81eee98786c87510f046673f720f4d3d21d",
  IMPLICIT_CANDIDATE_CANARY: "cfa13e051f3b0b91f9187ec146bd268db3c6fcdf34e259c0cbce07c5ad5569f1",
} as const;

describe("K4 acknowledgedRegistrationPredecessors on fresh-registration canary conveyor policy", () => {
  const freshForecast = () => projectCostForecast("SEMANTIC_BROWSER", "FRESH_REGISTRATION");
  const freshInput = (
    routeFence: ReturnType<typeof knownFence> | ReturnType<typeof candidateFence>,
    overrides: Partial<Record<keyof SubmitPlacementConveyorInput, unknown>> = {},
  ): SubmitPlacementConveyorInput => ({
    domains: ["known.test"],
    targetLinkId: "target-1",
    executionScope: "FULL_FLOW",
    allowedEffects: "LIVE",
    maxRegistrationSubmissions: 1,
    maxCaptchaSolves: 0,
    maxTotalAttemptsPerDomain: 1,
    routeFence,
    ...overrides,
  } as SubmitPlacementConveyorInput);

  const FENCES = [
    ["approved FRESH_REGISTRATION fence", () => knownFence("FRESH_REGISTRATION")],
    ["candidate UNKNOWN fence", () => candidateFence()],
  ] as const;

  async function persistedFreshPolicy(
    routeFence: unknown,
    extra: Record<string, unknown> = {},
  ) {
    let created: any = null;
    const any = (value: unknown) => vi.fn(async () => value);
    const tx: any = {
      $executeRaw: any(1),
      placementConveyor: { findUnique: any(null), create: vi.fn(async ({ data }: any) => { created = data; return { id: "conveyor-k4" }; }) },
      targetLink: { findUnique: any({ id: "target-1", url: "https://target.test/", projectId: "project-1" }) },
      projectRun: { findUnique: any({ projectId: "project-1", status: "queued", executionOwner: "vnext", executionAdmittedAt: null, domainPlan: null, project: { status: "queued" } }) },
      siteIntakeBatch: { create: any({ id: "intake-1" }) },
      site: { findMany: any([{ id: "site-1", domain: "known.test", url: "https://known.test", anonymousEnrichments: [] }]) },
      siteIntakeCandidate: { create: any({ id: "candidate-1" }) },
      job: { findFirst: any(null) },
      placementConveyorAttempt: { findFirst: any(null), createMany: any({ count: 1 }) },
      resourceLease: { findFirst: any(null) },
    };
    const prisma: any = { placementConveyor: { findUnique: any(null) }, $transaction: vi.fn(async (work: any) => work(tx)) };
    await new PlatformConveyorRepository(prisma).createOrGet({
      idempotencyKey: "k4-key",
      intentHash: "k4-hash",
      domains: ["known.test"],
      targetLinkId: "target-1",
      actorId: "operator-1",
      budgetMaxUsd: .26,
      globalAiBudgetUsd: .26,
      maxRegistrationSubmissions: 1,
      maxTotalAttemptsPerDomain: 1,
      maxCaptchaSolves: 0,
      executionScope: "FULL_FLOW",
      existingAccountsByDomain: {},
      allowedEffects: "LIVE",
      shadowManifest: null,
      adapterFactoryManifest: null,
      projectOwnership: { projectRunId: "run-1", slot: 0 } as never,
      routeFence: routeFence as never,
      providerCostForecast: null,
      ...extra,
    } as never);
    return created.policy as Record<string, unknown>;
  }

  it.each(FENCES)("%s: omitting acknowledgedRegistrationPredecessors writes no key to createOrGet or persisted policy", async (_label, fence) => {
    const fixture = fixtureService();
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await fixture.service.submitProject(freshInput(fence()), "k4-absent", "operator-1", LOGIN_PROOF_OWNERSHIP, freshForecast());
    const stored = createOrGet.mock.calls[0]![0] as Record<string, unknown>;
    expect(stored).not.toHaveProperty("acknowledgedRegistrationPredecessors");

    const policy = await persistedFreshPolicy(fence());
    expect(policy).not.toHaveProperty("acknowledgedRegistrationPredecessors");
    expect(Object.keys(policy)).not.toContain("acknowledgedRegistrationPredecessors");
  });

  it.each([
    [
      "ordinary uncapped project fresh-registration slot (KNOWN fence)",
      () => freshInput(knownFence("FRESH_REGISTRATION"), { maxTotalAttemptsPerDomain: undefined }),
      HEAD_81B88A36_FRESH_CONVEYOR_INTENT_HASH.ORDINARY_PROJECT_KNOWN_FRESH,
    ],
    [
      "ordinary uncapped project fresh-registration slot (candidate fence)",
      () => freshInput(candidateFence(), { maxTotalAttemptsPerDomain: undefined }),
      HEAD_81B88A36_FRESH_CONVEYOR_INTENT_HASH.ORDINARY_PROJECT_CANDIDATE_FRESH,
    ],
    [
      "implicit approved fresh-registration canary (maxRegistrationSubmissions omitted)",
      () => freshInput(knownFence("FRESH_REGISTRATION"), { maxRegistrationSubmissions: undefined }),
      HEAD_81B88A36_FRESH_CONVEYOR_INTENT_HASH.IMPLICIT_APPROVED_CANARY,
    ],
    [
      "implicit candidate fresh-registration canary (maxRegistrationSubmissions omitted)",
      () => freshInput(candidateFence(), { maxRegistrationSubmissions: undefined }),
      HEAD_81B88A36_FRESH_CONVEYOR_INTENT_HASH.IMPLICIT_CANDIDATE_CANARY,
    ],
    [
      "clean-site explicit approved fresh-registration canary (no predecessors)",
      () => freshInput(knownFence("FRESH_REGISTRATION"), { maxRegistrationSubmissions: 1 }),
      HEAD_81B88A36_FRESH_CONVEYOR_INTENT_HASH.IMPLICIT_APPROVED_CANARY,
    ],
    [
      "clean-site explicit candidate fresh-registration canary (no predecessors)",
      () => freshInput(candidateFence(), { maxRegistrationSubmissions: 1 }),
      HEAD_81B88A36_FRESH_CONVEYOR_INTENT_HASH.IMPLICIT_CANDIDATE_CANARY,
    ],
  ] as const)("pins baseline HEAD 81b88a36 intentHash literal for %s", async (_label, build, expectedHash) => {
    const fixture = fixtureService();
    const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
    await fixture.service.submitProject(build(), "k4-pin-key", "operator-1", LOGIN_PROOF_OWNERSHIP, freshForecast());
    const stored = createOrGet.mock.calls[0]![0] as Record<string, unknown>;
    expect(stored).not.toHaveProperty("acknowledgedRegistrationPredecessors");
    expect((fixture.repository as any).intentHash).toBe(expectedHash);
  });

  it.each(FENCES)("%s: canonicalizes sorted deduplicated account-refs, changes intentHash, refuses mismatched replay, and leaves all other policy keys byte-identical", async (_label, fence) => {
    const refA = projectAccountRef("credential-alpha");
    const refB = projectAccountRef("credential-beta");
    const sorted = [refA, refB].sort();

    const plain = fixtureService();
    await plain.service.submitProject(freshInput(fence()), "k4-plain", "operator-1", LOGIN_PROOF_OWNERSHIP, freshForecast());
    const plainHash = (plain.repository as any).intentHash as string;

    const unsorted = fixtureService();
    const createUnsorted = vi.spyOn(unsorted.repository, "createOrGet");
    await unsorted.service.submitProject(
      freshInput(fence(), { acknowledgedRegistrationPredecessors: [sorted[1]!, sorted[0]!, sorted[1]!] }),
      "k4-unsorted",
      "operator-1",
      LOGIN_PROOF_OWNERSHIP,
      freshForecast(),
    );
    const storedUnsorted = createUnsorted.mock.calls[0]![0] as Record<string, unknown>;
    expect(storedUnsorted.acknowledgedRegistrationPredecessors).toEqual(sorted);
    const ackHash = (unsorted.repository as any).intentHash as string;
    expect(ackHash).not.toBe(plainHash);

    const canonical = fixtureService();
    await canonical.service.submitProject(
      freshInput(fence(), { acknowledgedRegistrationPredecessors: sorted }),
      "k4-canonical",
      "operator-1",
      LOGIN_PROOF_OWNERSHIP,
      freshForecast(),
    );
    expect((canonical.repository as any).intentHash).toBe(ackHash);

    // Same-key replay with a permutation succeeds; replay without the key or with another ref fails closed.
    await expect(unsorted.service.submitProject(
      freshInput(fence(), { acknowledgedRegistrationPredecessors: sorted }),
      "k4-unsorted",
      "operator-1",
      LOGIN_PROOF_OWNERSHIP,
      freshForecast(),
    )).resolves.toMatchObject({ id: "conveyor-1" });
    await expect(unsorted.service.submitProject(
      freshInput(fence()),
      "k4-unsorted",
      "operator-1",
      LOGIN_PROOF_OWNERSHIP,
      freshForecast(),
    )).rejects.toThrow("intent conflict");
    await expect(unsorted.service.submitProject(
      freshInput(fence(), { acknowledgedRegistrationPredecessors: [sorted[0]!] }),
      "k4-unsorted",
      "operator-1",
      LOGIN_PROOF_OWNERSHIP,
      freshForecast(),
    )).rejects.toThrow("intent conflict");

    const absentPolicy = await persistedFreshPolicy(fence());
    const presentPolicy = await persistedFreshPolicy(fence(), { acknowledgedRegistrationPredecessors: sorted });
    expect(presentPolicy.acknowledgedRegistrationPredecessors).toEqual(sorted);
    const { acknowledgedRegistrationPredecessors: _ack, ...rest } = presentPolicy;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(absentPolicy));
  });

  it.each([
    ["an empty array", () => []],
    ["a raw credential id", () => ["credential-alpha"]],
    ["uppercase hex", () => [`account-ref:${"A".repeat(64)}`]],
    ["a short digest", () => [`account-ref:${"a".repeat(63)}`]],
    ["more than 256 refs", () => Array.from({ length: 257 }, (_, index) => projectAccountRef(`cred-${index}`))],
  ] as const)("refuses malformed acknowledgedRegistrationPredecessors (%s) before creating anything", async (_label, make) => {
    for (const [, fence] of FENCES) {
      const fixture = fixtureService();
      const createOrGet = vi.spyOn(fixture.repository, "createOrGet");
      await expect(fixture.service.submitProject(
        freshInput(fence(), { acknowledgedRegistrationPredecessors: make() }),
        "k4-bad-shape",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        freshForecast(),
      )).rejects.toThrow("ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID");
      expect(createOrGet).not.toHaveBeenCalled();
    }
  });

  const validLoginEmailCapability = () => ({
    schema: "veriflow-login-email-confirmation-capability/v1",
    credentialRef: "credential-known",
    siteHost: "known.test",
    mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT",
    maxConfirmationSubmits: 1,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  type ForbiddenComboRow = readonly [
    label: string,
    submitShape: (fixture: ReturnType<typeof fixtureService>, acknowledged: ReadonlyArray<string> | undefined) => Promise<unknown>,
    expectedError: string,
  ];

  const withAck = (acknowledged: ReadonlyArray<string> | undefined) =>
    acknowledged === undefined ? {} : { acknowledgedRegistrationPredecessors: acknowledged };

  const FORBIDDEN_COMBINATIONS: readonly ForbiddenComboRow[] = [
    [
      "registration ceiling 0 (candidate fence)",
      (fixture, acknowledged) => fixture.service.submitProject(
        freshInput(candidateFence(), { maxRegistrationSubmissions: 0, ...withAck(acknowledged) }),
        "k4-combo-zero",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        freshForecast(),
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "a bound existing account (candidate fence)",
      (fixture, acknowledged) => fixture.service.submitProject(
        freshInput(candidateFence(), { existingAccounts: [existingAccount("known.test")], maxRegistrationSubmissions: 0, ...withAck(acknowledged) }),
        "k4-combo-existing",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        loginProofForecast(),
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "KNOWN EXISTING_CREDENTIAL fence",
      (fixture, acknowledged) => fixture.service.submitProject(
        freshInput(knownFence("EXISTING_CREDENTIAL"), { existingAccounts: [existingAccount("known.test")], maxRegistrationSubmissions: 0, ...withAck(acknowledged) }),
        "k4-combo-known-existing",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        loginProofForecast(),
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "KNOWN ACCOUNTLESS fence",
      (fixture, acknowledged) => fixture.service.submitProject(
        freshInput(knownFence("ACCOUNTLESS"), { maxRegistrationSubmissions: 0, ...withAck(acknowledged) }),
        "k4-combo-known-accountless",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        projectCostForecast("SEMANTIC_BROWSER", "ACCOUNTLESS"),
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "ACCOUNT_PROOF scope",
      (fixture, acknowledged) => fixture.service.submitProject(
        loginProofInput(withAck(acknowledged)),
        "k4-combo-account-proof",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        loginProofForecast(),
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "REGISTRATION_ONLY scope",
      (fixture, acknowledged) => fixture.service.submitProject(
        {
          domains: ["known.test"],
          targetLinkId: "target-1",
          executionScope: "REGISTRATION_ONLY",
          allowedEffects: "LIVE",
          maxRegistrationSubmissions: 1,
          maxCaptchaSolves: 0,
          ...withAck(acknowledged),
        } as SubmitPlacementConveyorInput,
        "k4-combo-reg-only",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        freshForecast(),
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "READONLY operator research envelope",
      (fixture, acknowledged) => fixture.service.submitOperatorCanary(
        {
          domains: ["known.test"],
          targetLinkId: "target-1",
          allowedEffects: "READONLY",
          executionScope: "ANONYMOUS_READONLY_RESEARCH",
          maxRegistrationSubmissions: 0,
          maxCaptchaSolves: 0,
          perDomainAiBudgetUsd: 0.26,
          globalAiBudgetUsd: 0.26,
          ...withAck(acknowledged),
        } as SubmitPlacementConveyorInput,
        "k4-combo-readonly",
        "operator-1",
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "one domain with no project ownership",
      (fixture, acknowledged) => fixture.service.submit(
        freshInput(knownFence("FRESH_REGISTRATION"), withAck(acknowledged)),
        "k4-combo-ownerless",
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "two domains (unfenced canonical submission)",
      (fixture, acknowledged) => fixture.service.submit(
        {
          domains: ["known.test", "alpha.test"],
          targetLinkId: "target-1",
          executionScope: "FULL_FLOW",
          allowedEffects: "LIVE",
          maxRegistrationSubmissions: 1,
          maxCaptchaSolves: 0,
          ...withAck(acknowledged),
        } as SubmitPlacementConveyorInput,
        "k4-combo-two-domains",
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "loginEmailConfirmation capability",
      (fixture, acknowledged) => fixture.service.submitProject(
        freshInput(candidateFence(), {
          existingAccounts: [existingAccount("known.test")],
          maxRegistrationSubmissions: 0,
          loginEmailConfirmation: validLoginEmailCapability(),
          ...withAck(acknowledged),
        }),
        "k4-combo-login-email",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        loginProofForecast(),
      ),
      "ACKNOWLEDGED_REGISTRATION_PREDECESSORS_INVALID",
    ],
    [
      "accountRecovery marker",
      (fixture, acknowledged) => fixture.service.submitProject(
        freshInput(candidateFence(), {
          accountRecovery: { credentialId: "credential-known", mode: "ACCOUNT_ONLY" },
          existingAccounts: [existingAccount("known.test")],
          maxRegistrationSubmissions: 0,
          maxCaptchaSolves: 0,
          ...withAck(acknowledged),
        }),
        "k4-combo-recovery",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        loginProofForecast(),
      ),
      ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE,
    ],
    [
      "accountRecoveryRequestKey",
      (fixture, acknowledged) => fixture.service.submitProject(
        freshInput(candidateFence(), {
          accountRecovery: { credentialId: "credential-known", mode: "ACCOUNT_ONLY" },
          accountRecoveryRequestKey: "recovery-req-1",
          existingAccounts: [existingAccount("known.test")],
          maxRegistrationSubmissions: 0,
          maxCaptchaSolves: 0,
          ...withAck(acknowledged),
        }),
        "k4-combo-recovery-key",
        "operator-1",
        LOGIN_PROOF_OWNERSHIP,
        loginProofForecast(),
      ),
      ACCOUNT_RECOVERY_AUTHORITY_EXCLUSIVE,
    ],
  ];

  it.each(FORBIDDEN_COMBINATIONS)(
    "refuses acknowledgedRegistrationPredecessors combined with %s using an otherwise-valid base submission",
    async (_label, submitShape, expectedError) => {
      // Base input without acknowledgedRegistrationPredecessors must succeed so the refusal below is attributed solely to the K4 guard.
      const base = fixtureService();
      await expect(submitShape(base, undefined)).resolves.toMatchObject({ id: "conveyor-1" });

      const guarded = fixtureService();
      const createOrGet = vi.spyOn(guarded.repository, "createOrGet");
      await expect(submitShape(guarded, [projectAccountRef("credential-alpha")])).rejects.toThrow(expectedError);
      expect(createOrGet).not.toHaveBeenCalled();
    },
  );

  it("refuses LIVE operator canary submissions carrying acknowledgedRegistrationPredecessors before canonical dispatch", async () => {
    const operatorLive = fixtureService();
    const createOrGet = vi.spyOn(operatorLive.repository, "createOrGet");
    await expect(operatorLive.service.submitOperatorCanary(
      freshInput(knownFence("FRESH_REGISTRATION"), { acknowledgedRegistrationPredecessors: [projectAccountRef("credential-alpha")] }),
      "k4-operator-live",
      "operator-1",
    )).rejects.toThrow("LIVE_OPERATOR_START_RETIRED_USE_PROJECTS");
    expect(createOrGet).not.toHaveBeenCalled();
    expect(operatorLive.repository.attempts).toHaveLength(0);
  });

  it.each([
    ["a raw credential id in policy", { acknowledgedRegistrationPredecessors: ["credential-alpha"] }],
    ["unsorted duplicate refs in policy", { acknowledgedRegistrationPredecessors: [projectAccountRef("b"), projectAccountRef("a"), projectAccountRef("b")] }],
    ["undefined registration ceiling", { maxRegistrationSubmissions: undefined, acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["zero registration ceiling", { maxRegistrationSubmissions: 0, acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["bound existing account", { existingAccountsByDomain: { "known.test": { credentialId: "credential-known" } }, acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["missing routeFence (null)", { routeFence: null, acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["KNOWN EXISTING_CREDENTIAL fence", { routeFence: knownFence("EXISTING_CREDENTIAL"), acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["KNOWN LOGIN_PROOF_ONLY fence", { routeFence: { ...knownFence("FRESH_REGISTRATION"), requiredReasonCode: "VNEXT_LOGIN_PROOF_ADAPTER_READY" }, acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["non-FULL_FLOW executionScope", { executionScope: "REGISTRATION_ONLY", acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["accountRecoveryRequestKey present", { accountRecoveryRequestKey: "recovery-req-1", acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
    ["loginEmailConfirmation present", { loginEmailConfirmation: { credentialRef: "credential-known" }, acknowledgedRegistrationPredecessors: [projectAccountRef("a")] }],
  ] as const)("blocks tampered persisted policy (%s) at repository.claim as REGISTRATION_AUTHORITY_INVARIANT_VIOLATION", async (_label, policyPatch) => {
    const update = vi.fn(async ({ data }: any) => data);
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const attempt = {
      id: "attempt-1",
      conveyorId: "conveyor-1",
      status: "PENDING",
      outcome: null,
      startedAt: null,
      conveyor: {
        status: "RUNNING",
        projectRunId: "run-1",
        projectRun: {
          projectId: "project-1",
          status: "running",
          executionOwner: "vnext",
          executionAdmittedAt: new Date(),
          project: { status: "running" },
        },
        policy: {
          allowedEffects: "LIVE",
          executionScope: "FULL_FLOW",
          maxRegistrationSubmissions: 1,
          existingAccountsByDomain: {},
          routeFence: knownFence("FRESH_REGISTRATION"),
          ...policyPatch,
        },
      },
      site: { humanGateProvenance: [] },
      permissionEvidence: null,
    };
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      placementConveyorAttempt: {
        findUnique: vi.fn(async () => attempt),
        findFirst: vi.fn(async () => attempt),
        update,
        updateMany,
      },
      placementMutationIntent: { findFirst: vi.fn(async () => null) },
      vNextCandidateCanaryAuthority: { findUnique: vi.fn(async () => null) },
    };
    const repository = new PlatformConveyorRepository({
      placementConveyorAttempt: tx.placementConveyorAttempt,
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    } as never);

    await expect(repository.claim("conveyor-1", "attempt-1", "worker-1", new Date(Date.now() + 60_000)))
      .resolves.toEqual({ state: "terminal", outcome: "POLICY_BLOCKED" });
    expect(update).toHaveBeenCalledWith({
      where: { id: "attempt-1" },
      data: expect.objectContaining({
        status: "TERMINAL",
        outcome: "POLICY_BLOCKED",
        blockerCode: "REGISTRATION_AUTHORITY_INVARIANT_VIOLATION",
      }),
    });
    expect(updateMany).not.toHaveBeenCalled();
  });
});
