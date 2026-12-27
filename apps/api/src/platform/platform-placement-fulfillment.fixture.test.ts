import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import { InMemoryBudgetLedger, type BudgetReservation } from "./platform-budget-ledger";
import { buildTargetLinkRef, InMemoryMutationAdmission, type ExecutionOperation } from "./platform-mutation-admission";
import { FakeMailBroker } from "./platform-mail-broker";
import {
  CanonicalTraceCompiler,
  DeterministicExecutor,
  ExecutionPlanner,
  PublicPlacementVerifier,
  createInMemoryPlacementFulfillmentRuntime,
  type CanonicalTraceCandidate,
  type CanonicalTraceStep,
  type FulfillmentWorkAdapter,
  type FulfillmentWorkContext,
  type FulfillmentWorkFact,
  type MaterializedPlacementIntent,
  type OrdinaryWork,
  type PageExecutionAdapter,
  type PlanExecutionResult,
} from "./platform-placement-fulfillment";

const RELEASE_SHA = "1".repeat(40);
const NOW = "2026-08-17T12:00:00.000Z";

describe("M2 production-shaped PlacementFulfillment fixture", () => {
  it("proves UNKNOWN through JIT registration, verification, clean login, placement and VERIFIED_PUBLIC", async () => {
    const site = new OwnedSiteFixture();
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent());
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    expect(await runtime.worker.drain()).toBe(6);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({
      state: "SETTLED",
      result: {
        kind: "VERIFIED_PUBLIC",
        publicUrl: "https://example.test/u/fixture",
        adapter: { state: "CANDIDATE", routability: "UNKNOWN" },
      },
    });
    expect(site.metrics).toMatchObject({
      resourcesAllocated: 1,
      mailboxPolls: 1,
      registrationSubmits: 1,
      verificationSubmits: 1,
      loginSubmits: 1,
      placementWrites: 1,
      publicVerifications: 1,
      budgetReservations: 4,
      plannerCalls: 0,
      deterministicPlans: 5,
      browserContexts: ["registration:1", "login:2", "public:3"],
    });
    expect(site.metrics.allocationCheckpoint).toBe("REGISTRATION_PREFILL_READY");
    expect(site.traceCandidate).toMatchObject({ staticReplay: "PASS", status: "CANDIDATE_NOT_ROUTABLE", routability: "UNKNOWN" });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual([
      "OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC",
    ]);
    expect(runtime.snapshot().events.map((event) => event.kind)).toEqual([
      "FULFILLMENT_ACCEPTED", "OBSERVATION_COMPLETED", "REGISTRATION_COMPLETED", "EMAIL_VERIFICATION_COMPLETED",
      "CLEAN_LOGIN_COMPLETED", "PLACEMENT_COMPLETED", "PUBLIC_VERIFICATION_COMPLETED",
    ]);
    const terminalEvent = runtime.snapshot().events.at(-1)!;
    expect(terminalEvent.payload).toMatchObject({ canonicalTrace: expect.arrayContaining([expect.objectContaining({ derivedIntent: "PLACEMENT_WRITE" })]) });
    expect(runtime.snapshot().legacyProjections).toEqual([{
      fulfillmentRef,
      receiptId: expect.stringMatching(/^receipt:/u),
      resultKind: "VERIFIED_PUBLIC",
      publicUrl: "https://example.test/u/fixture",
      evidenceId: expect.stringMatching(/^public-evidence:/u),
      projectedFromEventRef: terminalEvent.ref,
    }]);
    expect(JSON.stringify(runtime.snapshot())).not.toMatch(/fixture-password|verification-code-123456|actual-secret-cookie|session=|"passwordValue"/iu);
  });

  it("uses a fresh existing account first and performs no registration or mailbox work", async () => {
    const site = new OwnedSiteFixture({ existingAccount: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "existing:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    expect(await runtime.worker.drain()).toBe(4);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC" } });
    expect(site.metrics).toMatchObject({ resourcesAllocated: 0, mailboxPolls: 0, registrationSubmits: 0, loginSubmits: 1, placementWrites: 1 });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual(["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC"]);
  });

  it("falls through from an unusable historical credential to fresh registration", async () => {
    const site = new OwnedSiteFixture({ existingAccount: true, rejectExistingAccount: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "fallback:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    expect(await runtime.worker.drain()).toBe(7);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC" } });
    expect(site.metrics).toMatchObject({ existingLoginRejected: 1, resourcesAllocated: 1, registrationSubmits: 1, placementWrites: 1 });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual([
      "OBSERVE_CURRENT_STATE", "CLEAN_LOGIN", "REGISTER", "VERIFY_EMAIL", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC",
    ]);
  });

  it("reconciles a lost placement receipt read-only and never dispatches the write twice", async () => {
    const site = new OwnedSiteFixture({ uncertainPlacementReceipt: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "reconcile:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    expect(await runtime.worker.drain()).toBe(7);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC" } });
    expect(site.metrics.placementWrites).toBe(1);
    expect(site.metrics.reconciliations).toBe(1);
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toContain("RECONCILE");
  });

  it("reconciles an uncertain registration dispatch without a second submit", async () => {
    const site = new OwnedSiteFixture({ uncertainRegistrationReceipt: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "registration-reconcile:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    expect(await runtime.worker.drain()).toBe(7);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC" } });
    expect(site.metrics).toMatchObject({ registrationSubmits: 1, reconciliations: 1, placementWrites: 1 });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual([
      "OBSERVE_CURRENT_STATE", "REGISTER", "RECONCILE", "VERIFY_EMAIL", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC",
    ]);
  });

  it("retries a transient anonymous public read without another publication", async () => {
    const site = new OwnedSiteFixture({ transientPublicVerificationOnce: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "public-reconcile:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    expect(await runtime.worker.drain()).toBe(7);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC" } });
    expect(site.metrics).toMatchObject({ placementWrites: 1, publicTransientReads: 1, publicVerifications: 1, reconciliations: 0 });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual([
      "OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL", "CLEAN_LOGIN", "PLACE", "VERIFY_PUBLIC", "VERIFY_PUBLIC",
    ]);
  });

  it("keeps VERIFIED_PUBLIC immutable when adapter compilation fails", async () => {
    const site = new OwnedSiteFixture({ compilerFailure: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "compile-failure:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);
    await runtime.worker.drain();

    const first = await runtime.fulfillment.inspect(fulfillmentRef);
    const second = await runtime.fulfillment.inspect(fulfillmentRef);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      state: "SETTLED",
      result: { kind: "VERIFIED_PUBLIC", adapter: { state: "NOT_EMITTED", diagnosticRef: "trace-compile:fixture-failure" } },
    });
  });

  it("recovers a worker crash after possible dispatch and duplicate deliveries without another effect", async () => {
    const site = new OwnedSiteFixture({ crashAfterPlacementDispatchOnce: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "crash:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drain()).rejects.toThrow("FIXTURE_CRASH_AFTER_DISPATCH");
    expect(site.metrics.placementWrites).toBe(1);
    expect(runtime.worker.recoverClaims()).toBe(1);
    await runtime.worker.drain();
    const settled = await runtime.fulfillment.inspect(fulfillmentRef);
    expect(settled).toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC" } });

    const before = { ...site.metrics };
    for (const work of runtime.snapshot().workItems) runtime.worker.redeliver(work.ref);
    await runtime.worker.drain();
    expect(site.metrics).toEqual(before);
    expect(await runtime.fulfillment.inspect(fulfillmentRef)).toEqual(settled);
    expect(site.metrics.placementWrites).toBe(1);
    expect(runtime.snapshot().legacyProjections).toHaveLength(1);
  });

  it("recovers a crash after JIT allocation without duplicating credential or mailbox", async () => {
    const site = new OwnedSiteFixture({ crashAfterJitAllocationOnce: true });
    const runtime = createInMemoryPlacementFulfillmentRuntime({ now: () => new Date(NOW), workAdapter: site });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "jit-crash:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drain()).rejects.toThrow("FIXTURE_CRASH_AFTER_JIT_ALLOCATION");
    expect(site.metrics).toMatchObject({ resourcesAllocated: 1, registrationSubmits: 0 });
    expect(runtime.worker.recoverClaims()).toBe(1);
    await runtime.worker.drain();

    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({ state: "SETTLED", result: { kind: "VERIFIED_PUBLIC" } });
    expect(site.metrics).toMatchObject({ resourcesAllocated: 1, registrationSubmits: 1, mailboxPolls: 1, placementWrites: 1 });
  });
});

type FixtureOptions = Readonly<{
  existingAccount?: boolean;
  rejectExistingAccount?: boolean;
  uncertainPlacementReceipt?: boolean;
  uncertainRegistrationReceipt?: boolean;
  compilerFailure?: boolean;
  crashAfterPlacementDispatchOnce?: boolean;
  transientPublicVerificationOnce?: boolean;
  crashAfterJitAllocationOnce?: boolean;
}>;

class OwnedSiteFixture implements FulfillmentWorkAdapter {
  readonly metrics = {
    resourcesAllocated: 0, mailboxPolls: 0, registrationSubmits: 0, verificationSubmits: 0,
    loginSubmits: 0, placementWrites: 0, publicVerifications: 0, existingLoginRejected: 0,
    reconciliations: 0, publicTransientReads: 0, plannerCalls: 0, deterministicPlans: 0, actionsExecuted: 0, budgetReservations: 0,
    browserContexts: [] as string[], allocationCheckpoint: null as string | null,
  };
  traceCandidate: CanonicalTraceCandidate | null = null;
  private readonly receipts = new Map<string, FulfillmentWorkFact>();
  private readonly admission = new InMemoryMutationAdmission();
  private readonly budgets = new InMemoryBudgetLedger();
  private readonly planner = new ExecutionPlanner();
  private readonly executor = new DeterministicExecutor();
  private readonly verifier = new PublicPlacementVerifier();
  private readonly compiler = new CanonicalTraceCompiler();
  private readonly mail = new FakeMailBroker(() => "mailbox-reservation-1");
  private readonly trace: CanonicalTraceStep[] = [];
  private readonly mutationEffects = new Set<ExecutionOperation>();
  private readonly mutationRefs = new Map<ExecutionOperation, string>();
  private pendingPlacementTrace: { action: StructuredPageState["actions"][number]; state: StructuredPageState; mutationIntentRef: string } | null = null;
  private pendingWebsiteTrace: CanonicalTraceStep | null = null;
  private placementCrashInjected = false;
  private publicTransientInjected = false;
  private jitCrashInjected = false;
  private readonly resources = new Map<string, Readonly<{ credentialRef: string; mailboxLeaseRef: string }>>();
  private observationOrdinal = 0;

  constructor(private readonly options: FixtureOptions = {}) {}

  async execute(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    const existing = this.receipts.get(input.work.ref);
    if (existing) return existing;
    const fact = await this.executeOnce(input);
    this.receipts.set(input.work.ref, fact);
    return fact;
  }

  private async executeOnce(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    if (input.work.kind === "OBSERVE_CURRENT_STATE") return this.observe(input);
    if (input.work.kind === "REGISTER") return this.register(input);
    if (input.work.kind === "VERIFY_EMAIL") return this.verifyEmail(input);
    if (input.work.kind === "CLEAN_LOGIN") return this.cleanLogin(input);
    if (input.work.kind === "PLACE") return this.place(input);
    if (input.work.kind === "RECONCILE") return this.reconcile(input);
    return this.verifyPublic(input);
  }

  private async observe({ work, intent }: { work: OrdinaryWork; intent: MaterializedPlacementIntent }): Promise<FulfillmentWorkFact> {
    if (this.options.existingAccount) {
      return { kind: "OBSERVATION_COMPLETED", pageState: loginState(this.nextObservation(), 1, "EXISTING_ACCOUNT"), accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: false, existingCredentialRef: "credential:existing-confirmed" };
    }
    const home = homeState(this.nextObservation());
    const planned = await this.deterministicPlan(home, "REGISTRATION");
    const result = await this.executor.execute(planned.plan, home, {
      executeReadonly: async () => ({ outcome: "APPLIED_PROGRESS", pageState: registrationState(this.nextObservation(), 1, false) }),
      dispatchMutation: async () => { throw new Error("OBSERVATION_MUTATION_FORBIDDEN"); },
    });
    this.recordPlan(result, home);
    expect(work.kind).toBe("OBSERVE_CURRENT_STATE");
    expect(intent.executionGrantId).toBe("grant-bundle-1");
    return { kind: "OBSERVATION_COMPLETED", pageState: result.finalState, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null };
  }

  private async register(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    const prefill = input.current.latestPageState;
    if (!prefill || prefill.progress.businessCheckpoint !== "REGISTRATION_PREFILL_READY") throw new Error("JIT_BEFORE_PREFILL_FORBIDDEN");
    this.metrics.browserContexts.push("registration:1");
    const runId = `run:${input.work.fulfillmentRef}`;
    let resource = this.resources.get(input.work.fulfillmentRef);
    if (!resource) {
      const mailbox = await this.mail.reserveMailbox({ runId, siteId: input.intent.siteId });
      resource = { credentialRef: "credential:fresh-1", mailboxLeaseRef: mailbox.id };
      this.resources.set(input.work.fulfillmentRef, resource);
      this.metrics.resourcesAllocated += 1;
      this.metrics.allocationCheckpoint = prefill.progress.businessCheckpoint;
    }
    if (this.options.crashAfterJitAllocationOnce && !this.jitCrashInjected) {
      this.jitCrashInjected = true;
      throw new Error("FIXTURE_CRASH_AFTER_JIT_ALLOCATION");
    }
    const bound = registrationState(this.nextObservation(), 1, false, "FRESH");
    const planned = await this.deterministicPlan(bound, "REGISTRATION");
    const adapter: PageExecutionAdapter = {
      executeReadonly: async ({ action, state }) => ({ outcome: "APPLIED_PROGRESS", pageState: completeControl(state, action.controlId!, this.nextObservation()) }),
      dispatchMutation: async ({ action, state }) => {
        assertRequiredSatisfied(state);
        const mutationIntentRef = await this.dispatch(input, "REGISTRATION_SUBMIT", action.actionId, state, this.options.uncertainRegistrationReceipt === true);
        this.metrics.registrationSubmits += 1;
        return { outcome: this.options.uncertainRegistrationReceipt ? "DISPATCH_UNCERTAIN" : "DISPATCH_CONFIRMED", pageState: emailPendingState(this.nextObservation(), 1), mutationIntentRef };
      },
    };
    const result = await this.executor.execute(planned.plan, bound, adapter);
    this.recordPlan(result, bound);
    if (this.options.uncertainRegistrationReceipt) {
      return {
        kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "REGISTRATION_SUBMIT", pageState: result.finalState,
        mutationIntentRef: lastMutation(result), credentialRef: resource.credentialRef, mailboxLeaseRef: resource.mailboxLeaseRef, publicUrl: null,
      };
    }
    return { kind: "REGISTRATION_COMPLETED", pageState: result.finalState, credentialRef: resource.credentialRef, mailboxLeaseRef: resource.mailboxLeaseRef, authStateRef: "fulfillment_auth_fixture_registration", mutationIntentRef: lastMutation(result), verificationRequired: true };
  }

  private async verifyEmail(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    if (!input.current.credentialRef || !input.current.mailboxLeaseRef) throw new Error("VERIFICATION_LINEAGE_MISSING");
    this.metrics.mailboxPolls += 1;
    const runId = `run:${input.work.fulfillmentRef}`;
    this.mail.publishVerification(runId, "https://example.test/verify/artifact");
    const artifact = await this.mail.waitForVerification({ runId, reservationId: input.current.mailboxLeaseRef, timeoutMs: 5_000 });
    if (artifact.kind === "timeout") throw new Error("VERIFICATION_ARTIFACT_TIMEOUT");
    const state = verificationState(this.nextObservation(), 1);
    const action = state.actions[0]!;
    const mutationIntentRef = await this.dispatch(input, "EMAIL_VERIFICATION_SUBMIT", action.actionId, state, false);
    this.metrics.verificationSubmits += 1;
    await this.mail.consumeVerificationArtifact({ runId, artifactId: artifact.artifactId });
    const next = emailVerifiedState(this.nextObservation(), 1);
    this.trace.push(traceStep(this.trace.length, action, "DISPATCH_CONFIRMED", state, next, mutationIntentRef));
    return { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: next, mutationIntentRef, artifactRef: `verification-artifact:${artifact.artifactId}` };
  }

  private async cleanLogin(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    if (this.options.rejectExistingAccount && input.current.accountState === "EXISTING_SELECTED") {
      this.metrics.existingLoginRejected += 1;
      return { kind: "EXISTING_ACCOUNT_REJECTED", pageState: registrationState(this.nextObservation(), 1, false), registrationPrefillReady: true, diagnosticRef: "existing-credential:rejected" };
    }
    this.metrics.browserContexts.push("login:2");
    const credentialRef = input.current.credentialRef ?? "credential:existing-confirmed";
    const state = loginState(this.nextObservation(), 2, input.current.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_ACCOUNT" : "FRESH");
    const planned = await this.deterministicPlan(state, "LOGIN");
    const result = await this.executor.execute(planned.plan, state, {
      executeReadonly: async ({ action, state: current }) => ({ outcome: "APPLIED_PROGRESS", pageState: completeControl(current, action.controlId!, this.nextObservation()) }),
      dispatchMutation: async ({ action, state: current }) => {
        assertRequiredSatisfied(current);
        const mutationIntentRef = await this.dispatch(input, "LOGIN_SUBMIT", action.actionId, current, false);
        this.metrics.loginSubmits += 1;
        return { outcome: "DISPATCH_CONFIRMED", pageState: authenticatedState(this.nextObservation(), 2, input.current.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_ACCOUNT" : "FRESH"), mutationIntentRef };
      },
    });
    this.recordPlan(result, state);
    return { kind: "CLEAN_LOGIN_COMPLETED", pageState: result.finalState, accountProofRef: "account-proof:fresh-clean-login-1", credentialRef, authStateRef: "fulfillment_auth_fixture_fresh", mutationIntentRef: lastMutation(result), freshContextGeneration: 2 };
  }

  private async place(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    if (input.current.accountState !== "ACCOUNT_PROVEN") throw new Error("ACCOUNT_PROVEN_REQUIRED");
    const priorMutation = this.mutationRefs.get("PLACEMENT_WRITE");
    if (priorMutation) {
      return { kind: "PLACEMENT_COMPLETED", pageState: placementState(this.nextObservation(), 2, false, input.current.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_ACCOUNT" : "FRESH"), mutationIntentRef: priorMutation, publicUrl: "https://example.test/u/fixture", persistence: "UNCERTAIN", dispatch: "UNCERTAIN" };
    }
    const start = authenticatedState(this.nextObservation(), 2, input.current.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_ACCOUNT" : "FRESH");
    const navigation = await this.deterministicPlan(start, "PLACEMENT");
    const navigated = await this.executor.execute(navigation.plan, start, {
      executeReadonly: async () => ({ outcome: "APPLIED_PROGRESS", pageState: placementState(this.nextObservation(), 2, false, input.current.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_ACCOUNT" : "FRESH") }),
      dispatchMutation: async () => { throw new Error("PLACEMENT_NAVIGATION_MUTATION_FORBIDDEN"); },
    });
    this.recordPlan(navigated, start);
    const ready = navigated.finalState;
    const planned = await this.deterministicPlan(ready, "PLACEMENT");
    const result = await this.executor.execute(planned.plan, ready, {
      executeReadonly: async ({ action, state }) => {
        const next = completeControl(state, action.controlId!, this.nextObservation());
        if (this.options.crashAfterPlacementDispatchOnce) this.pendingWebsiteTrace = traceStep(this.trace.length, action, "APPLIED_PROGRESS", state, next, null);
        return { outcome: "APPLIED_PROGRESS", pageState: next };
      },
      dispatchMutation: async ({ action, state }) => {
        assertRequiredSatisfied(state);
        const mutationIntentRef = await this.dispatch(input, "PLACEMENT_WRITE", action.actionId, state, this.options.uncertainPlacementReceipt === true);
        this.metrics.placementWrites += 1;
        const persisted = placementState(this.nextObservation(), 2, !this.options.uncertainPlacementReceipt, input.current.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_ACCOUNT" : "FRESH");
        return { outcome: this.options.uncertainPlacementReceipt ? "DISPATCH_UNCERTAIN" : "DISPATCH_CONFIRMED", pageState: persisted, mutationIntentRef };
      },
    });
    this.recordPlan(result, ready);
    return {
      kind: "PLACEMENT_COMPLETED", pageState: result.finalState, mutationIntentRef: lastMutation(result),
      publicUrl: "https://example.test/u/fixture", persistence: this.options.uncertainPlacementReceipt ? "UNCERTAIN" : "PROVEN",
      dispatch: this.options.uncertainPlacementReceipt ? "UNCERTAIN" : "CONFIRMED",
    };
  }

  private async reconcile(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    this.metrics.reconciliations += 1;
    if (input.current.pendingReconciliation === "PUBLIC_VERIFICATION") return this.verifyPublic(input);
    if (input.current.pendingReconciliation === "REGISTRATION_SUBMIT") {
      return { kind: "RECONCILIATION_COMPLETED", operation: "REGISTRATION_SUBMIT", outcome: "EFFECT_EXISTS", pageState: emailPendingState(this.nextObservation(), 1), publicUrl: null };
    }
    if (input.current.pendingReconciliation !== "PLACEMENT_WRITE") throw new Error("RECONCILIATION_SCOPE_MISMATCH");
    const persisted = placementState(this.nextObservation(), 2, true, input.current.accountRoute === "EXISTING_ACCOUNT" ? "EXISTING_ACCOUNT" : "FRESH");
    if (this.pendingWebsiteTrace && !this.trace.some((step) => step.valueRef === "WEBSITE")) this.trace.push({ ...this.pendingWebsiteTrace, sequence: this.trace.length });
    if (this.pendingPlacementTrace && !this.trace.some((step) => step.derivedIntent === "PLACEMENT_WRITE")) {
      this.trace.push(traceStep(this.trace.length, this.pendingPlacementTrace.action, "DISPATCH_CONFIRMED", this.pendingPlacementTrace.state, persisted, this.pendingPlacementTrace.mutationIntentRef));
    }
    return { kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS", pageState: persisted, publicUrl: "https://example.test/u/fixture" };
  }

  private async verifyPublic(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent; current: FulfillmentWorkContext }): Promise<FulfillmentWorkFact> {
    if (input.current.placementState !== "PERSISTED" || !input.current.candidatePublicUrl) throw new Error("PERSISTENCE_PROOF_REQUIRED");
    if (this.options.transientPublicVerificationOnce && !this.publicTransientInjected) {
      this.publicTransientInjected = true;
      this.metrics.publicTransientReads += 1;
      return { kind: "PUBLIC_VERIFICATION_TRANSIENT", diagnosticRef: "public-read:transient" };
    }
    this.metrics.browserContexts.push("public:3");
    this.metrics.publicVerifications += 1;
    const proof = this.verifier.verify({
      siteId: input.intent.siteId, canonicalOrigin: input.intent.canonicalOrigin, publicUrl: input.current.candidatePublicUrl,
      targetUrl: input.intent.targetLink.url, observedHref: input.intent.targetLink.url, observedRel: [],
      expectedAnchor: input.intent.targetLink.anchor, observedAnchor: input.intent.targetLink.anchor ?? input.intent.targetLink.url,
      httpStatus: 200, robotsIndexable: true,
      context: { mode: "ANONYMOUS", generation: 3, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
      checkedAt: "2026-08-17T12:10:00.000Z",
    });
    let adapter: Extract<FulfillmentWorkFact, { kind: "PUBLIC_VERIFICATION_COMPLETED" }>["adapter"];
    let traceCandidateRef: string | null = null;
    try {
      if (this.options.compilerFailure) throw new Error("fixture-failure");
      this.traceCandidate = this.compiler.compile({ fulfillmentRef: input.work.fulfillmentRef, domain: input.intent.domain, publicEvidence: proof, steps: this.trace });
      adapter = { state: "CANDIDATE", adapterVersionId: this.traceCandidate.adapterVersionId, routability: "UNKNOWN" };
      traceCandidateRef = this.traceCandidate.candidateRef;
    } catch {
      adapter = { state: "NOT_EMITTED", diagnosticRef: "trace-compile:fixture-failure" };
    }
    return { kind: "PUBLIC_VERIFICATION_COMPLETED", publicUrl: proof.publicUrl, evidenceId: proof.evidenceId, verificationEvidence: proof, adapter, traceCandidateRef, canonicalTrace: [...this.trace] };
  }

  private async deterministicPlan(state: StructuredPageState, planType: "REGISTRATION" | "LOGIN" | "PLACEMENT") {
    const planned = await this.planner.plan({ state, planType, modelContext: null });
    this.metrics.plannerCalls += planned.metrics.plannerCalls;
    this.metrics.deterministicPlans += 1;
    return planned;
  }

  private recordPlan(result: PlanExecutionResult, source: StructuredPageState) {
    const actions = new Map(source.actions.map((action) => [action.actionId, action]));
    for (const step of result.steps) {
      if (!step.actionId) continue;
      const action = actions.get(step.actionId);
      if (!action || !["ALREADY_SATISFIED", "APPLIED_PROGRESS", "DISPATCH_CONFIRMED"].includes(step.outcome)) continue;
      this.trace.push(traceStep(this.trace.length, action, step.outcome as CanonicalTraceStep["outcome"], step, step, step.mutationIntentRef));
      this.metrics.actionsExecuted += 1;
    }
  }

  private async dispatch(
    input: { work: OrdinaryWork; intent: MaterializedPlacementIntent },
    operation: ExecutionOperation,
    selectedActionId: string,
    state: StructuredPageState,
    uncertain: boolean,
  ) {
    if (this.mutationEffects.has(operation)) throw new Error("DUPLICATE_REMOTE_MUTATION");
    const reservation = await this.reserveBudget(input, operation);
    const targetRef = operation === "PLACEMENT_WRITE" ? buildTargetLinkRef({ ...input.intent.targetLink, description: null, linkFormat: "plain_url" }) : null;
    const runId = `run:${input.work.fulfillmentRef}`;
    const grant = {
      id: `${input.intent.executionGrantId}:${operation.toLowerCase()}`,
      fulfillmentRef: input.work.fulfillmentRef,
      runId,
      cohortId: input.intent.cohortId,
      siteId: input.intent.siteId,
      targetLinkId: operation === "PLACEMENT_WRITE" ? input.intent.targetLink.id : null,
      targetRef,
      operations: [operation] as const,
      allowedOrigins: [input.intent.canonicalOrigin],
      releaseSha: input.intent.releaseSha,
      policyVersion: input.intent.policyVersion,
      maxBudgetUsd: input.intent.budget.intentUsd,
      maxMutations: 1 as const,
      expiresAt: "2026-08-17T13:00:00.000Z",
      status: "AVAILABLE" as const,
    };
    const mutation = await this.admission.admit({
      operation, runId, fulfillmentRef: input.work.fulfillmentRef, cohortId: input.intent.cohortId,
      siteId: input.intent.siteId, targetLinkId: operation === "PLACEMENT_WRITE" ? input.intent.targetLink.id : null,
      conveyorAttemptId: `attempt:${input.work.fulfillmentRef}`, logicalMutationOrdinal: 1, selectedActionId,
      currentState: state,
      dispatchEvidence: { eventId: `event:${state.observationId}`, runId, observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, origin: state.site.location.origin, contextGeneration: state.session.contextGeneration, observedAt: state.capturedAt },
      permission: { id: "permission-1", siteId: input.intent.siteId, scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: new Date("2026-08-17T13:00:00.000Z") },
      grant, budget: reservation,
      fence: { scope: "FULFILLMENT", leaseId: `attempt:${input.work.fulfillmentRef}`, ownerId: "fixture-worker", generation: 1, policyVersion: "lease/v1" },
      expectedFenceGeneration: 1, releaseSha: input.intent.releaseSha,
      now: new Date(Date.parse(state.capturedAt) + 1_000).toISOString(),
    });
    this.mutationEffects.add(operation);
    this.mutationRefs.set(operation, mutation.id);
    if (operation === "PLACEMENT_WRITE" && uncertain) this.pendingPlacementTrace = { action: state.actions.find((candidate) => candidate.actionId === selectedActionId)!, state, mutationIntentRef: mutation.id };
    await this.admission.mark(mutation.id, uncertain ? "RECONCILIATION_REQUIRED" : "DISPATCHED");
    if (operation === "PLACEMENT_WRITE" && this.options.crashAfterPlacementDispatchOnce && !this.placementCrashInjected) {
      this.placementCrashInjected = true;
      this.pendingPlacementTrace = { action: state.actions.find((candidate) => candidate.actionId === selectedActionId)!, state, mutationIntentRef: mutation.id };
      this.metrics.placementWrites += 1;
      throw new Error("FIXTURE_CRASH_AFTER_DISPATCH");
    }
    return mutation.id;
  }

  private reserveBudget(input: { work: OrdinaryWork; intent: MaterializedPlacementIntent }, operation: ExecutionOperation): Promise<BudgetReservation> {
    this.metrics.budgetReservations += 1;
    return this.budgets.reserve({
      intentRef: input.work.fulfillmentRef, runId: `run:${input.work.fulfillmentRef}`,
      ...(input.intent.cohortId ? { cohortId: input.intent.cohortId } : {}),
      budgetScopeRef: input.intent.cohortId ?? input.work.fulfillmentRef,
      operation, provider: "owned-fixture-browser", ordinal: operationOrdinal(operation),
      policyVersion: input.intent.policyVersion, reservationKey: `budget:${input.work.fulfillmentRef}:${operation.toLowerCase()}`,
      projectedUsd: 0.001, budgetLimitUsd: input.intent.budget.intentUsd, budgetScopeLimitUsd: input.intent.budget.cohortUsd,
      requestCeilingUsd: input.intent.budget.modelRequestUsd,
    });
  }

  private nextObservation() { return `observation-${++this.observationOrdinal}`; }
}

function intent(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: "fixture:example.test", siteId: "site-1", candidateId: "candidate-1", domain: "example.test",
    canonicalOrigin: "https://example.test", targetLink: { id: "target-1", url: "https://target.example/landing", anchor: "Target", linkFormat: "anchor_html" },
    executionGrantId: "grant-bundle-1", policyVersion: "placement-fulfillment-policy/v1", releaseSha: RELEASE_SHA,
    cohortId: "cohort-1", createdByRef: "operator-1", budget: { intentUsd: 1.15, cohortUsd: 1.25, modelRequestUsd: 0.26 },
    ...overrides,
  } as never;
}

function homeState(observationId: string) {
  return state({ observationId, stage: "OBSERVING", pageKind: "UNKNOWN", path: "/", pathClass: "ROOT", contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED", checkpoint: "UNKNOWN_OBSERVED", surfaceRole: null,
    controls: [], actions: [{ id: "navigate-register", tool: "NAVIGATE", controlId: null, valueRef: null, intent: "NAVIGATION", path: "/register", pathClass: "REGISTER" }] });
}

function registrationState(observationId: string, generation: number, filled: boolean, credentialPath: "NONE" | "FRESH" = "NONE") {
  return formState({ observationId, stage: "REGISTERING", pageKind: "REGISTRATION", path: "/register", pathClass: "REGISTER", generation, mode: credentialPath === "FRESH" ? "CREDENTIAL_BOUND" : "ANONYMOUS", credentialPath, auth: "UNPROVEN", emailVerification: "NOT_REQUIRED", checkpoint: "REGISTRATION_PREFILL_READY", role: "REGISTRATION", operation: "REGISTRATION_SUBMIT", commitId: "submit-registration", fields: [
    ["email", "EMAIL", "EMAIL"], ["username", "USERNAME", "USERNAME"], ["password", "PASSWORD", "PASSWORD"], ["confirm", "PASSWORD_CONFIRMATION", "PASSWORD_CONFIRMATION"],
  ], filled, persistence: "NOT_STARTED" });
}

function loginState(observationId: string, generation: number, credentialPath: "EXISTING_ACCOUNT" | "FRESH") {
  return formState({ observationId, stage: "LOGGING_IN", pageKind: "LOGIN", path: "/login", pathClass: "LOGIN", generation, mode: "CREDENTIAL_BOUND", credentialPath, auth: "UNPROVEN", emailVerification: "VERIFIED", checkpoint: "LOGIN_READY", role: "LOGIN", operation: "LOGIN_SUBMIT", commitId: "submit-login", fields: [
    ["login-identifier", "LOGIN_IDENTIFIER", "LOGIN_IDENTIFIER"], ["login-password", "PASSWORD", "PASSWORD"],
  ], filled: false, persistence: "NOT_STARTED" });
}

function authenticatedState(observationId: string, generation: number, credentialPath: "EXISTING_ACCOUNT" | "FRESH") {
  return state({ observationId, stage: "PLACING", pageKind: "PROFILE", path: "/u/fixture", pathClass: "PUBLIC_PROFILE", contextGeneration: generation, mode: "AUTHENTICATED_READONLY", credentialPath, auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "VERIFIED", checkpoint: "ACCOUNT_PROVEN", surfaceRole: null,
    controls: [], actions: [{ id: "navigate-settings", tool: "NAVIGATE", controlId: null, valueRef: null, intent: "NAVIGATION", path: "/settings/profile", pathClass: "SETTINGS" }] });
}

function placementState(observationId: string, generation: number, persisted: boolean, credentialPath: "EXISTING_ACCOUNT" | "FRESH") {
  return formState({ observationId, stage: "PLACING", pageKind: "PROFILE", path: "/settings/profile", pathClass: "SETTINGS", generation, mode: "AUTHENTICATED_READONLY", credentialPath, auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "VERIFIED", checkpoint: persisted ? "PLACEMENT_PERSISTED" : "PLACEMENT_READY", role: "PLACEMENT", operation: "PLACEMENT_WRITE", commitId: "save-profile", fields: [["website", "WEBSITE", "WEBSITE"]], filled: persisted, persistence: persisted ? "PROVEN" : "NOT_STARTED" });
}

function emailPendingState(observationId: string, generation: number) {
  return state({ observationId, stage: "VERIFYING_EMAIL", pageKind: "UNKNOWN", path: "/verify", pathClass: "OTHER_SAME_ORIGIN", contextGeneration: generation, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "PENDING", checkpoint: "EMAIL_VERIFICATION_PENDING", surfaceRole: null, controls: [], actions: [] });
}

function verificationState(observationId: string, generation: number) {
  return formState({ observationId, stage: "VERIFYING_EMAIL", pageKind: "UNKNOWN", path: "/verify", pathClass: "OTHER_SAME_ORIGIN", generation, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "CODE_AVAILABLE", checkpoint: "EMAIL_VERIFICATION_CODE_AVAILABLE", role: "UNKNOWN", operation: "EMAIL_VERIFICATION_SUBMIT", commitId: "submit-verification", fields: [], filled: true, persistence: "NOT_STARTED" });
}

function emailVerifiedState(observationId: string, generation: number) {
  return state({ observationId, stage: "LOGGING_IN", pageKind: "LOGIN", path: "/login", pathClass: "LOGIN", contextGeneration: generation, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "VERIFIED", checkpoint: "ACCOUNT_CONFIRMED", surfaceRole: null, controls: [], actions: [] });
}

type FormArgs = Readonly<{
  observationId: string; stage: StructuredPageState["stage"]; pageKind: StructuredPageState["page"]["kind"];
  path: string; pathClass: StructuredPageState["site"]["location"]["pathClass"]; generation: number;
  mode: StructuredPageState["session"]["mode"]; credentialPath: StructuredPageState["session"]["credentialPath"];
  auth: StructuredPageState["session"]["auth"]; emailVerification: StructuredPageState["session"]["emailVerification"];
  // Root2749: a page commit action; LOGIN_EMAIL_CONFIRMATION_SUBMIT is never a page action (its action is EMAIL_VERIFICATION_SUBMIT).
  checkpoint: string; role: StructuredPageState["surfaces"][number]["role"]; operation: Exclude<ExecutionOperation, "LOGIN_EMAIL_CONFIRMATION_SUBMIT">; commitId: string;
  fields: ReadonlyArray<readonly [string, StructuredPageState["controls"][number]["semanticRole"], NonNullable<StructuredPageState["actions"][number]["valueRef"]>]>;
  filled: boolean; persistence: StructuredPageState["progress"]["placementPersistence"];
}>;

function formState(input: FormArgs) {
  const surfaceId = `${input.role.toLowerCase()}-surface`;
  const controls = input.fields.map(([id, role]) => control(id, surfaceId, role, "INPUT", ["FILL"], input.filled, true));
  controls.push(control(input.commitId, surfaceId, "UNKNOWN", "BUTTON", ["CLICK"], false, false));
  const actions = input.fields.map(([id, , valueRef]) => action(`fill-${id}`, "FILL", id, valueRef, "NON_MUTATING_CONTROL"));
  actions.push(action(input.commitId, "CLICK", input.commitId, null, input.operation));
  return state({ observationId: input.observationId, stage: input.stage, pageKind: input.pageKind, path: input.path, pathClass: input.pathClass, contextGeneration: input.generation, mode: input.mode, credentialPath: input.credentialPath, auth: input.auth, emailVerification: input.emailVerification, checkpoint: input.checkpoint, surfaceRole: input.role, controls, actions, persistence: input.persistence });
}

type StateArgs = Readonly<{
  observationId: string; stage: StructuredPageState["stage"]; pageKind: StructuredPageState["page"]["kind"];
  path: string; pathClass: StructuredPageState["site"]["location"]["pathClass"]; contextGeneration: number;
  mode: StructuredPageState["session"]["mode"]; credentialPath: StructuredPageState["session"]["credentialPath"];
  auth: StructuredPageState["session"]["auth"]; emailVerification: StructuredPageState["session"]["emailVerification"];
  checkpoint: string; surfaceRole: StructuredPageState["surfaces"][number]["role"] | null;
  controls: StructuredPageState["controls"]; actions: Array<ReturnType<typeof action> | { id: string; tool: "NAVIGATE"; controlId: null; valueRef: null; intent: "NAVIGATION"; path: string; pathClass: StructuredPageState["site"]["location"]["pathClass"] }>;
  persistence?: StructuredPageState["progress"]["placementPersistence"];
}>;

function state(input: StateArgs): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const surfaceId = input.surfaceRole ? `${input.surfaceRole.toLowerCase()}-surface` : null;
  const required = input.controls.filter((value) => value.required).length;
  const satisfied = input.controls.filter((value) => value.required && value.completion === "SATISFIED").length;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: input.observationId,
    capturedAt: new Date(Date.parse(NOW) + Number(input.observationId.split("-").at(-1) ?? 0) * 1_000).toISOString(),
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: input.path, pathClass: input.pathClass, queryKeys: [] } },
    stage: input.stage, page: { kind: input.pageKind, frameworkHints: ["owned-fixture"], dialogs: [] },
    session: { contextGeneration: input.contextGeneration, mode: input.mode, credentialPath: input.credentialPath, auth: input.auth, emailVerification: input.emailVerification },
    surfaces: input.surfaceRole ? [{ surfaceId: surfaceId!, role: input.surfaceRole, formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: input.path, active: true, blockers: [], readiness: { required, satisfied, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }] : [],
    controls: input.controls,
    actions: input.actions.map((value) => "intent" in value ? {
      actionId: value.id, tool: value.tool, controlId: null, navigationRef: evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName(value.id)!, path: value.path, pathClass: value.pathClass, sameOrigin: true },
      valueRef: null, semanticFamily: value.id, derivedIntent: value.intent, evidenceRefs: [evidenceRef],
    } : { ...value, evidenceRefs: [evidenceRef] }),
    blockers: [],
    progress: { businessCheckpoint: input.checkpoint, completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: input.emailVerification === "PENDING" ? "VERIFICATION" : "NOT_ATTEMPTED", placementPersistence: input.persistence ?? "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function control(id: string, surfaceId: string, role: StructuredPageState["controls"][number]["semanticRole"], kind: "INPUT" | "BUTTON", capabilities: StructuredPageState["controls"][number]["capabilities"], filled: boolean, required: boolean): StructuredPageState["controls"][number] {
  return { controlId: id, surfaceId, kind, ariaRole: kind === "BUTTON" ? "button" : "textbox", accessibleName: null, ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole: role, labelHash: `sha256:${"c".repeat(64)}`, required, disabled: false, completion: filled ? "SATISFIED" : kind === "BUTTON" ? "UNKNOWN" : "EMPTY", capabilities, validation: [] };
}

function action(id: string, tool: "FILL" | "CLICK", controlId: string, valueRef: StructuredPageState["actions"][number]["valueRef"], derivedIntent: StructuredPageState["actions"][number]["derivedIntent"]) {
  return { actionId: id, tool, controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: id, derivedIntent, evidenceRefs: [] } as const;
}

function completeControl(value: StructuredPageState, controlId: string, observationId: string) {
  const controls = value.controls.map((item) => item.controlId === controlId ? { ...item, completion: "SATISFIED" as const } : item);
  const satisfied = controls.filter((item) => item.required && item.completion === "SATISFIED").length;
  const body: Omit<StructuredPageState, "hashes"> = { ...value, observationId, capturedAt: new Date(Date.parse(value.capturedAt) + 1_000).toISOString(), controls, surfaces: value.surfaces.map((surface) => ({ ...surface, readiness: { ...surface.readiness, satisfied } })) };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function assertRequiredSatisfied(value: StructuredPageState) {
  if (value.controls.some((control) => control.required && control.completion !== "SATISFIED")) throw new Error("REQUIRED_CONTROLS_NOT_SATISFIED");
}

function traceStep(sequence: number, actionValue: StructuredPageState["actions"][number], outcome: CanonicalTraceStep["outcome"], source: Pick<StructuredPageState, "hashes"> | { sourceSemanticStateHash: string }, result: Pick<StructuredPageState, "hashes"> | { resultSemanticStateHash: string }, mutationIntentRef: string | null): CanonicalTraceStep {
  const sourceHash = "hashes" in source ? source.hashes.semanticStateHash : source.sourceSemanticStateHash;
  const resultHash = "hashes" in result ? result.hashes.semanticStateHash : result.resultSemanticStateHash;
  return { sequence, actionId: actionValue.actionId, semanticFamily: actionValue.semanticFamily, derivedIntent: actionValue.derivedIntent, valueRef: actionValue.valueRef, outcome, sourceSemanticStateHash: sourceHash, resultSemanticStateHash: resultHash, mutationIntentRef };
}

function lastMutation(result: PlanExecutionResult) {
  const value = result.steps.map((step) => step.mutationIntentRef).filter((ref): ref is string => Boolean(ref)).at(-1);
  if (!value) throw new Error("MUTATION_RECEIPT_MISSING");
  return value;
}

function operationOrdinal(operation: ExecutionOperation) {
  return ({ REGISTRATION_SUBMIT: 1, EMAIL_VERIFICATION_SUBMIT: 2, LOGIN_SUBMIT: 3, PLACEMENT_WRITE: 4, LOGIN_EMAIL_CONFIRMATION_SUBMIT: 5 } as const)[operation];
}
