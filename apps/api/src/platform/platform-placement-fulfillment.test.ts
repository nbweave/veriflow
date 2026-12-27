import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import { buildGoalCapabilityCatalog, compileVNextTypedApiContract, computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import { inspectCurrentRegistrationCapability, inspectCurrentRegistrationPrefillCapability } from "@veriflow/shared";
import { registrationPlanFromCurrentState } from "./platform-fulfillment-registration-resource.service";
import { validateStrictModelRequestSchema, type PlatformModelPort, type PlatformModelRequestContext } from "./platform-model-port";
import { PlatformAgentStructuredOutputProvider } from "./platform-agent-runtime-adapters";
import { InMemoryBudgetLedger } from "./platform-budget-ledger";
import { PlatformFulfillmentPlanningService } from "./platform-fulfillment-planning.service";
import { assertKnownReplayCurrentBinding } from "./platform-placement-fulfillment-durable";
import { PlatformFulfillmentMutationAuthority } from "./platform-placement-fulfillment-durable";
import { withoutLabelOperatedCheck } from "./platform-placement-fulfillment";
import { classifySprint500VerificationMessages, pollImapForSprint500Verification, type Sprint500VerificationMessage } from "../worker/sprint500-email-activation.service";
import { AiProviderError } from "./platform-ai-adapter-factory";
import {
  createInMemoryPlacementFulfillmentRuntime,
  CanonicalTraceCompiler,
  canonicalTargetUrl,
  classifyVerifiedPublicLink,
  DeterministicExecutor,
  ExecutionPlanner,
  FulfillmentReducer,
  validateTypedExecutionPlan,
  type MaterializePlacementIntentInput,
  type FulfillmentWorkAdapter,
  type InternalFulfillment,
  type PageExecutionAdapter,
  type TypedExecutionPlan,
  PublicPlacementVerifier,
  sameCanonicalTargetUrl,
} from "./platform-placement-fulfillment";
import {
  compileVNextSemanticAdapter,
  parseVNextSemanticAdapter,
  planVNextCandidateSemanticReplay,
  planVNextSemanticReplay,
  vNextSemanticActionAuthorityKey,
  vNextSemanticRouteContainsPlan,
} from "./platform-vnext-semantic-adapter";

const intent = (overrides: Partial<MaterializePlacementIntentInput> = {}): MaterializePlacementIntentInput => ({
  idempotencyKey: "operator-batch-1:example.test",
  siteId: "site-1",
  candidateId: "candidate-1",
  domain: "example.test",
  canonicalOrigin: "https://example.test",
  targetLink: {
    id: "target-1",
    url: "https://target.example/landing",
    anchor: "Target",
    description: " Approved project text ",
    linkFormat: "anchor_html",
  },
  executionGrantId: "grant-1",
  policyVersion: "placement-fulfillment-policy/v1",
  releaseSha: "1".repeat(40),
  cohortId: "cohort-1",
  createdByRef: "user-1",
  budget: { intentUsd: 1.15, cohortUsd: 1.25, modelRequestUsd: 0.26 },
  ...overrides,
});

describe("PlacementFulfillment contract", () => {
  it("continues a submitted account to exact mailbox verification after clean login proves activation absent", () => {
    const state = pageState("LOGGING_IN", "LOGIN");
    const current: InternalFulfillment = {
      ref: "fulfillment:submitted-recovery" as never,
      intentRef: "placement-intent:submitted-recovery" as never,
      version: 3,
      milestone: "OBSERVED",
      receiptId: "receipt:submitted-recovery",
      spentUsd: 0,
      result: null,
      accountRoute: "EXISTING_ACCOUNT",
      latestPageState: state,
      accountState: "EXISTING_SELECTED",
      placementState: "NONE",
      credentialRef: "credential-submitted",
      authStateRef: "fulfillment_auth_submitted",
      mailboxLeaseRef: "reservation-lifecycle-1",
      pendingReconciliation: "LOGIN_SUBMIT",
      candidatePublicUrl: null,
      traceCandidateRef: null,
    };

    const reduced = new FulfillmentReducer().reduce(current, {
      kind: "RECONCILIATION_COMPLETED",
      operation: "LOGIN_SUBMIT",
      outcome: "EFFECT_ABSENT",
      pageState: state,
      publicUrl: null,
    });

    expect(reduced.next).toBe("VERIFY_EMAIL");
    expect(reduced.state).toMatchObject({ accountState: "VERIFICATION_REQUIRED", pendingReconciliation: null, result: null });
  });

  it("continues a fresh submitted registration to its bound mailbox in the same fulfillment", () => {
    const state = pageState("LOGGING_IN", "LOGIN");
    const current: InternalFulfillment = {
      ref: "fulfillment:fresh-mail-recovery" as never,
      intentRef: "placement-intent:fresh-mail-recovery" as never,
      version: 3,
      milestone: "OBSERVED",
      receiptId: "receipt:fresh-mail-recovery",
      spentUsd: 0,
      result: null,
      accountRoute: "FRESH_REGISTRATION",
      latestPageState: state,
      accountState: "REGISTERED",
      placementState: "NONE",
      credentialRef: "credential-fresh",
      authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh",
      pendingReconciliation: "LOGIN_SUBMIT",
      candidatePublicUrl: null,
      traceCandidateRef: null,
    };

    const reduced = new FulfillmentReducer().reduce(current, {
      kind: "RECONCILIATION_COMPLETED",
      operation: "LOGIN_SUBMIT",
      outcome: "EFFECT_ABSENT",
      pageState: state,
      publicUrl: null,
    });

    expect(reduced.next).toBe("VERIFY_EMAIL");
    expect(reduced.state).toMatchObject({ accountState: "VERIFICATION_REQUIRED", pendingReconciliation: null, result: null });
  });

  it("stops a missing-mail fresh login probe when reconciliation proves activation absent", () => {
    const state = pageState("LOGGING_IN", "LOGIN");
    const current: InternalFulfillment = {
      ref: "fulfillment:fresh-mail-missing-login-absent" as never,
      intentRef: "placement-intent:fresh-mail-missing-login-absent" as never,
      version: 4,
      milestone: "OBSERVED",
      receiptId: "receipt:fresh-mail-missing-login-absent",
      spentUsd: 0,
      result: null,
      accountRoute: "FRESH_REGISTRATION",
      latestPageState: state,
      accountState: "REGISTERED",
      placementState: "NONE",
      credentialRef: "credential-fresh",
      authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh",
      verificationMailMissing: true,
      pendingReconciliation: "LOGIN_SUBMIT",
      candidatePublicUrl: null,
      traceCandidateRef: null,
    };

    const reduced = new FulfillmentReducer().reduce(current, {
      kind: "RECONCILIATION_COMPLETED",
      operation: "LOGIN_SUBMIT",
      outcome: "EFFECT_ABSENT",
      pageState: state,
      publicUrl: null,
    });

    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({
      pendingReconciliation: null,
      result: {
        kind: "STOPPED",
        disposition: "UNSUPPORTED",
        next: "NEW_INTENT",
        diagnosticRef: "fresh-login-effect-absent-after-missing-verification-mail",
      },
    });
  });

  // P2-7: an uncertain placement dispatch without a public URL is reconciled.
  // A reconciliation that proves the effect binds the observed URL and asks for
  // anonymous VERIFY_PUBLIC; only verification of that same URL is counted.
  it("binds a public URL first proven by placement reconciliation and still requires public verification", () => {
    const reducer = new FulfillmentReducer();
    const dispatched = reducer.reduce({
      ref: "fulfillment:reconciled-url" as never,
      intentRef: "placement-intent:reconciled-url" as never,
      version: 4,
      milestone: "ACCOUNT_NOT_REQUIRED",
      receiptId: "receipt:reconciled-url",
      spentUsd: 0,
      result: null,
      accountRoute: "ACCOUNTLESS",
      latestPageState: pageState("PLACING", "PROFILE"),
      accountState: "ACCOUNT_NOT_REQUIRED",
      placementState: "NONE",
      credentialRef: null,
      authStateRef: null,
      mailboxLeaseRef: null,
      pendingReconciliation: null,
      candidatePublicUrl: null,
      traceCandidateRef: null,
    }, {
      kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE", pageState: pageState("PLACING", "PROFILE"),
      mutationIntentRef: "mutation-reconciled-url", credentialRef: null, mailboxLeaseRef: null, publicUrl: null,
    });
    expect(dispatched.next).toBe("RECONCILE");
    expect(dispatched.state).toMatchObject({ pendingReconciliation: "PLACEMENT_WRITE", candidatePublicUrl: null, placementState: "INTENT_PREPARED" });

    const { hashes: _hashes, ...body } = pageState("PLACING", "PUBLIC_PROFILE");
    const provenBody = { ...body, progress: { ...body.progress, placementPersistence: "PROVEN" as const } };
    const proven = { ...provenBody, hashes: computeStructuredPageStateHashes(provenBody, null) };
    const reconciled = reducer.reduce(dispatched.state, {
      kind: "RECONCILIATION_COMPLETED", operation: "PLACEMENT_WRITE", outcome: "EFFECT_EXISTS", pageState: proven, publicUrl: "https://example.test/u/member",
    });
    expect(reconciled.next).toBe("VERIFY_PUBLIC");
    expect(reconciled.state).toMatchObject({
      milestone: "PLACEMENT_DISPATCHED", placementState: "PERSISTED", pendingReconciliation: null,
      candidatePublicUrl: "https://example.test/u/member", result: null,
    });

    const verified = (publicUrl: string) => ({
      kind: "PUBLIC_VERIFICATION_COMPLETED" as const, publicUrl, evidenceId: "evidence-reconciled-url",
      verificationEvidence: {} as never, adapter: { state: "NOT_EMITTED", diagnosticRef: "fixture" } as never,
      traceCandidateRef: null, canonicalTrace: [],
    });
    expect(() => reducer.reduce(reconciled.state, verified("https://example.test/u/other"))).toThrow("PUBLIC_VERIFICATION_SCOPE_MISMATCH");
    expect(reducer.reduce(reconciled.state, verified("https://example.test/u/member")).state).toMatchObject({
      milestone: "VERIFIED_PUBLIC", result: { kind: "VERIFIED_PUBLIC", publicUrl: "https://example.test/u/member" },
    });
  });

  it("probes clean login after a submitted fresh registration when verification mail is not delivered", () => {
    const state = pageState("VERIFYING_EMAIL", "UNKNOWN");
    const current: InternalFulfillment = {
      ref: "fulfillment:fresh-mail-missing" as never,
      intentRef: "placement-intent:fresh-mail-missing" as never,
      version: 3,
      milestone: "OBSERVED",
      receiptId: "receipt:fresh-mail-missing",
      spentUsd: 0,
      result: null,
      accountRoute: "FRESH_REGISTRATION",
      latestPageState: state,
      accountState: "VERIFICATION_REQUIRED",
      placementState: "NONE",
      credentialRef: "credential-fresh",
      authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh",
      pendingReconciliation: null,
      candidatePublicUrl: null,
      traceCandidateRef: null,
    };

    const resourceFailure = { kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "registration-resource-no-claimable-mailbox" };
    let resourceState: InternalFulfillment = { ...current, accountState: "NONE", credentialRef: null, authStateRef: null, mailboxLeaseRef: null };
    for (let i = 0; i < 3; i++) {
      const retry = new FulfillmentReducer().reduce(resourceState, resourceFailure);
      expect(retry.next).toBe("REGISTER");
      resourceState = retry.state;
    }
    expect(new FulfillmentReducer().reduce(resourceState, resourceFailure).next).toBeNull();

    const waiting = new FulfillmentReducer().reduce(current, {
      kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER",
      diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message",
    });
    expect(waiting.next).toBe("VERIFY_EMAIL");
    expect(waiting.state).toMatchObject({ result: null, accountState: "VERIFICATION_REQUIRED", credentialRef: current.credentialRef,
      mailboxLeaseRef: current.mailboxLeaseRef, automaticRecovery: { stage: "VERIFY_EMAIL", attempts: 1 } });

    const reduced = new FulfillmentReducer().reduce({ ...current, automaticRecovery: { stage: "VERIFY_EMAIL", attempts: 6, diagnosticRef: "mail-timeout" } }, {
      kind: "WORK_STOPPED",
      disposition: "TRANSIENT",
      next: "RETRY_LATER",
      diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message",
    });

    expect(reduced.next).toBe("CLEAN_LOGIN");
    expect(reduced.state).toMatchObject({ accountState: "REGISTERED", verificationMailMissing: true, result: null, credentialRef: "credential-fresh", authStateRef: "fulfillment_auth_fresh" });
  });

  // A2 (kept, pinned): the missing-mail probe proves an account, never an e-mail. A successful probe login is
  // ACCOUNT_PROVEN with verificationMailMissing kept, and PLACE is scheduled with the e-mail never verified (R12).
  it("schedules placement after a successful missing-mail probe login without ever marking the e-mail verified", () => {
    const state = pageState("LOGGING_IN", "LOGIN");
    const { hashes: _hashes, ...body } = state;
    const loggedIn = { ...body, session: { ...body.session, contextGeneration: 4, auth: "CLEAN_LOGIN_VERIFIED" as const } };
    const proven = { ...loggedIn, hashes: computeStructuredPageStateHashes(loggedIn, null) };
    const current: InternalFulfillment = {
      ref: "fulfillment:probe-login-ok" as never, intentRef: "placement-intent:probe-login-ok" as never, version: 9, milestone: "OBSERVED",
      receiptId: "receipt:probe-login-ok", spentUsd: 0, result: null, accountRoute: "FRESH_REGISTRATION", latestPageState: state,
      accountState: "REGISTERED", placementState: "NONE", credentialRef: "credential-fresh", authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh", verificationMailMissing: true, pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null,
    };
    const reduced = new FulfillmentReducer().reduce(current, {
      kind: "CLEAN_LOGIN_COMPLETED", pageState: proven, accountProofRef: "account-proof-1", credentialRef: "credential-fresh",
      authStateRef: "fulfillment_auth_fresh", mutationIntentRef: null, freshContextGeneration: 4,
    });
    expect(reduced.next).toBe("PLACE");
    expect(reduced.state).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", verificationMailMissing: true, result: null });
    expect(reduced.state.accountState).not.toBe("VERIFIED");
  });

  it("stops, without a second VERIFY_EMAIL, when the clean login after a verified e-mail proves no effect", () => {
    const state = pageState("LOGGING_IN", "LOGIN");
    const current: InternalFulfillment = {
      ref: "fulfillment:verified-login-absent" as never, intentRef: "placement-intent:verified-login-absent" as never, version: 7, milestone: "OBSERVED",
      receiptId: "receipt:verified-login-absent", spentUsd: 0, result: null, accountRoute: "FRESH_REGISTRATION", latestPageState: state,
      accountState: "VERIFIED", placementState: "NONE", credentialRef: "credential-fresh", authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh", verificationMailMissing: false, pendingReconciliation: "LOGIN_SUBMIT", candidatePublicUrl: null, traceCandidateRef: null,
    };
    const reduced = new FulfillmentReducer().reduce(current, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: state, publicUrl: null });
    expect(reduced.next).toBeNull();
    expect(reduced.state).toMatchObject({ accountState: "VERIFIED", pendingReconciliation: null, result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "reconciliation:login_submit:effect_absent" } });
  });

  // Missing case 11: an accountless run owns no account and no mailbox, so no reducer path reaches VERIFY_EMAIL and
  // no verification fact is accepted on it.
  it("never reaches or accepts an e-mail verification on an accountless route", () => {
    const observed = pageState("PLACING", "PROFILE");
    const accepted: InternalFulfillment = {
      ref: "fulfillment:accountless-ev" as never, intentRef: "placement-intent:accountless-ev" as never, version: 1, milestone: "ACCEPTED",
      receiptId: "receipt:accountless-ev", spentUsd: 0, result: null, accountRoute: null, latestPageState: null,
      accountState: "NONE", placementState: "NONE", credentialRef: null, authStateRef: null, mailboxLeaseRef: null,
      pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null,
    };
    const reducer = new FulfillmentReducer();
    const routed = reducer.reduce(accepted, { kind: "OBSERVATION_COMPLETED", pageState: observed, accountRoute: "ACCOUNTLESS", registrationPrefillReady: false, existingCredentialRef: null });
    expect(routed.next).toBe("PLACE");
    expect(routed.state).toMatchObject({ accountRoute: "ACCOUNTLESS", accountState: "ACCOUNT_NOT_REQUIRED", mailboxLeaseRef: null });
    expect(() => reducer.reduce(routed.state, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: observed, mutationIntentRef: "intent-ev", artifactRef: "a".repeat(24) })).toThrow("FULFILLMENT_FACT_OUT_OF_ORDER");
    expect(() => reducer.reduce(routed.state, { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: observed, mutationIntentRef: "intent-ev", credentialRef: null, mailboxLeaseRef: null, publicUrl: null })).toThrow("FULFILLMENT_FACT_OUT_OF_ORDER");
    // A stopped work on an accountless run never recovers into VERIFY_EMAIL.
    const stopped = reducer.reduce(routed.state, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:no_related_verification_message" });
    expect(stopped.next).not.toBe("VERIFY_EMAIL");
  });

  it("does not probe clean login when the verification mailbox itself is broken", () => {
    const state = pageState("VERIFYING_EMAIL", "UNKNOWN");
    const current: InternalFulfillment = {
      ref: "fulfillment:fresh-mail-auth-failed" as never,
      intentRef: "placement-intent:fresh-mail-auth-failed" as never,
      version: 3,
      milestone: "OBSERVED",
      receiptId: "receipt:fresh-mail-auth-failed",
      spentUsd: 0,
      result: null,
      accountRoute: "FRESH_REGISTRATION",
      latestPageState: state,
      accountState: "VERIFICATION_REQUIRED",
      placementState: "NONE",
      credentialRef: "credential-fresh",
      authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh",
      pendingReconciliation: null,
      candidatePublicUrl: null,
      traceCandidateRef: null,
    };

    const reduced = new FulfillmentReducer().reduce(current, {
      kind: "WORK_STOPPED",
      disposition: "UNSUPPORTED",
      next: "NEW_INTENT",
      diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_auth_failed",
    });

    expect(reduced.next).toBeNull();
    expect(reduced.state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_auth_failed" });
  });

  // SEC-W4-R1-02 (lead decisions section 12): on the CANDIDATE route, this site's own verification mail that holds no
  // supported link or code (a link-free "we are sending you a separate confirmation" pre-mail) is not terminal while the
  // bounded wait is live. It waits again inside the VERIFY_EMAIL budget, as missing mail does; once the budget is spent
  // it is a truthful stop, and it never starts the A2 missing-mail probe, because the site's mail did arrive.
  // REG-W5-R0-01 (LEAD DECISIONS 14.4): that wait is CANDIDATE only. The durable layer states the run's route on the
  // stop's recovery fence, from the run's own lineage (never from the worker); a KNOWN run stops on its first work
  // exactly as before 4c714ac.
  describe("SEC-W4-R1-02: a related verification mail without a supported link or code", () => {
    const RELATED = "email-verification-mail-timeout:verification_mailbox_timeout:related_message_has_no_supported_link_or_code";
    const NO_MAIL = "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message";
    // What the durable settle passes for a VERIFY_EMAIL stop (platform-placement-fulfillment-durable.ts settle).
    const CANDIDATE_FENCE = { stage: "VERIFY_EMAIL", noUnresolvedStageMutation: false, emailVerificationRoute: "CANDIDATE" } as const;
    const KNOWN_FENCE = { stage: "VERIFY_EMAIL", noUnresolvedStageMutation: false, emailVerificationRoute: "KNOWN" } as const;
    const verificationRequired = (overrides: Partial<InternalFulfillment> = {}): InternalFulfillment => ({
      ref: "fulfillment:related-pre-mail" as never, intentRef: "placement-intent:related-pre-mail" as never, version: 3, milestone: "OBSERVED",
      receiptId: "receipt:related-pre-mail", spentUsd: 0, result: null, accountRoute: "FRESH_REGISTRATION", latestPageState: pageState("VERIFYING_EMAIL", "UNKNOWN"),
      accountState: "VERIFICATION_REQUIRED", placementState: "NONE", credentialRef: "credential-fresh", authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh", verificationMailMissing: false, pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null,
      ...overrides,
    });
    const stop = (diagnosticRef: string, pending?: StructuredPageState) => ({ kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef, ...(pending ? { pageState: pending } : {}) });

    it.each([
      RELATED,
      "email-verification-mail-timeout:related_message_has_no_supported_link_or_code",
    ])("waits again within the VERIFY_EMAIL budget, never probes, and stops truthfully once the budget is spent (%s)", (diagnosticRef) => {
      const reducer = new FulfillmentReducer();
      const pending = pageState("VERIFYING_EMAIL", "UNKNOWN");
      let state = verificationRequired();
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        const waiting = reducer.reduce(state, stop(diagnosticRef, pending), CANDIDATE_FENCE);
        expect(waiting.next).toBe("VERIFY_EMAIL");
        expect(waiting.state).toMatchObject({
          result: null, accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, credentialRef: "credential-fresh",
          authStateRef: "fulfillment_auth_fresh", mailboxLeaseRef: "reservation-lifecycle-fresh", pendingReconciliation: null, latestPageState: pending,
          automaticRecovery: { stage: "VERIFY_EMAIL", attempts: attempt, diagnosticRef, decision: "WAIT" }, recoveryAttempts: { VERIFY_EMAIL: attempt },
        });
        state = waiting.state;
      }
      const spent = reducer.reduce(state, stop(diagnosticRef, pending), CANDIDATE_FENCE);
      expect(spent.next).toBeNull();
      expect(spent.state).toMatchObject({
        accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, credentialRef: "credential-fresh",
        result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef },
      });
    });

    it("order 1: a link-free pre-mail, then the confirmation mail: the wait after the pre-mail verifies and hands off to clean login", () => {
      const reducer = new FulfillmentReducer();
      const preMail = reducer.reduce(verificationRequired(), stop(RELATED), CANDIDATE_FENCE);
      expect(preMail.next).toBe("VERIFY_EMAIL");
      const verified = reducer.reduce(preMail.state, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: pageState("VERIFYING_EMAIL", "UNKNOWN"), mutationIntentRef: "intent-ev", artifactRef: "a".repeat(24) });
      expect(verified.next).toBe("CLEAN_LOGIN");
      expect(verified.state).toMatchObject({ accountState: "VERIFIED", verificationMailMissing: false, result: null });
    });

    it("order 2: only the pre-mail: never the missing-mail probe, at any point of the budget", () => {
      const reducer = new FulfillmentReducer();
      let state = verificationRequired();
      for (let wait = 0; wait <= 6; wait += 1) {
        const reduced = reducer.reduce(state, stop(RELATED), CANDIDATE_FENCE);
        expect(reduced.next).not.toBe("CLEAN_LOGIN");
        expect(reduced.state.accountState).toBe("VERIFICATION_REQUIRED");
        expect(reduced.state.verificationMailMissing).toBe(false);
        state = reduced.state;
      }
      expect(state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: RELATED });
    });

    // KNOWN route (REG-W5-R0-01, LEAD DECISIONS 14.4; K5 leaves the KNOWN change list). The legacy classification that
    // KNOWN keeps reports the same status for such a pre-mail, and the durable layer states the run's KNOWN route on the
    // stop's fence, so a KNOWN run stops on its first work exactly as before 4c714ac: TRANSIENT/RETRY_LATER with the
    // related status, no recovery, no other field changed.
    it("KNOWN route: the legacy classifier gives a link-free pre-mail the related status, and a KNOWN run stops on its first work exactly as before 4c714ac", async () => {
      const since = new Date("2026-10-25T12:00:00Z");
      const preMail: Sprint500VerificationMessage = {
        from: "Site <noreply@site.test>", to: "fresh@mail.test", subject: "Welcome to site.test", date: new Date(since.getTime() + 3_000), messageId: "<welcome@site.test>",
        body: "Thanks for signing up! To activate your account, please confirm your e-mail address with the link in the separate message we are sending you.",
      };
      // One bounded wait: the real poll loop on a fake clock, reading a synthetic mailbox through the legacy (KNOWN) rules.
      let clock = 0;
      const first = await pollImapForSprint500Verification(
        { account: { email: "fresh@mail.test", password: "fixture-placeholder" }, domain: "site.test", since, timeoutMs: 20_000, pollIntervalMs: 5_000 },
        { host: "imap.mail.test", port: 993, secure: true },
        { now: () => clock, sleep: async (ms) => { clock += ms; }, findOnce: async (poll) => classifySprint500VerificationMessages([preMail], { expectedRecipient: poll.account.email, domain: poll.domain, since: poll.since }) },
      );
      expect(first).toEqual({ kind: "none", reason: "verification mailbox timeout:related message has no supported link or code" });
      // The broker (production-mail-broker.ts safeTimeoutReason) and the worker (fulfillment-live-browser-runtime.ts
      // emailVerificationTimeoutDiagnostic) both apply this idempotent normalisation to the reason.
      const normalise = (reason: string) => reason.toLowerCase().replace(/[^a-z0-9:_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
      const diagnosticRef = `email-verification-mail-timeout:${normalise((first as { reason: string }).reason)}`;
      expect(diagnosticRef).toBe(RELATED);
      const pending = pageState("VERIFYING_EMAIL", "UNKNOWN");
      const current = verificationRequired();
      const stopped = new FulfillmentReducer().reduce(current, stop(diagnosticRef, pending), KNOWN_FENCE);
      expect(stopped.next).toBeNull();
      // Exactly the stop 4c714ac^ produced: the plain WORK_STOPPED path, which keeps the stored page and records no
      // recovery. A status K5 never touched takes that same path and is the byte-for-byte control.
      expect(stopped.state).toEqual({ ...current, version: current.version + 1, receiptId: expect.stringMatching(/^receipt:/u), result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: RELATED } });
      const control = new FulfillmentReducer().reduce(current, stop("email-verification-mail-timeout:verification_mailbox_timeout:imap_network_timeout", pending), KNOWN_FENCE);
      expect(control.next).toBeNull();
      expect(stopped.state).toEqual({ ...control.state, result: { ...control.state.result, diagnosticRef: RELATED } });
      expect(stopped.state).not.toHaveProperty("automaticRecovery");
      expect(stopped.state).not.toHaveProperty("recoveryAttempts");
      expect(stopped.state.latestPageState).toBe(current.latestPageState);
    });

    it("KNOWN route: the related status never waits at any point of the budget, while missing mail keeps its waits and its A2 probe (unchanged)", () => {
      const reducer = new FulfillmentReducer();
      for (const attempts of [0, 1, 3, 5]) {
        const state = verificationRequired(attempts ? { automaticRecovery: { stage: "VERIFY_EMAIL", attempts, diagnosticRef: NO_MAIL, decision: "WAIT" }, recoveryAttempts: { VERIFY_EMAIL: attempts } } : {});
        const related = reducer.reduce(state, stop(RELATED), KNOWN_FENCE);
        expect(related.next).toBeNull();
        expect(related.state.result).toEqual({ kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: RELATED });
        expect(related.state.recoveryAttempts).toEqual(state.recoveryAttempts);
      }
      let state = verificationRequired();
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        const waiting = reducer.reduce(state, stop(NO_MAIL), KNOWN_FENCE);
        expect(waiting.next).toBe("VERIFY_EMAIL");
        state = waiting.state;
      }
      const probe = reducer.reduce(state, stop(NO_MAIL), KNOWN_FENCE);
      expect(probe.next).toBe("CLEAN_LOGIN");
      expect(probe.state).toMatchObject({ accountState: "REGISTERED", verificationMailMissing: true });
    });

    it("the route on the fence decides: CANDIDATE waits, KNOWN stops; a fence or a call without a route keeps the candidate rule, as the worker's R9 keeps the strict rule for anything but exactly KNOWN", () => {
      const reducer = new FulfillmentReducer();
      expect(reducer.reduce(verificationRequired(), stop(RELATED), CANDIDATE_FENCE).next).toBe("VERIFY_EMAIL");
      expect(reducer.reduce(verificationRequired(), stop(RELATED), KNOWN_FENCE).next).toBeNull();
      expect(reducer.reduce(verificationRequired(), stop(RELATED), { stage: "VERIFY_EMAIL", noUnresolvedStageMutation: false }).next).toBe("VERIFY_EMAIL");
      expect(reducer.reduce(verificationRequired(), stop(RELATED)).next).toBe("VERIFY_EMAIL");
      // The fence a VERIFY_EMAIL stop carries attests no stage mutation, so it never grants a stage retry by itself.
      expect(reducer.reduce(verificationRequired(), stop("email-verification-mail-timeout:verification_mailbox_timeout:imap_network_timeout"), CANDIDATE_FENCE).next).toBeNull();
    });

    it("shares one VERIFY_EMAIL budget with missing mail: waits without mail, then the pre-mail, stop without the probe once it is spent", () => {
      const reducer = new FulfillmentReducer();
      let state = verificationRequired();
      for (const diagnosticRef of [NO_MAIL, NO_MAIL, NO_MAIL, RELATED, RELATED, RELATED]) {
        const waiting = reducer.reduce(state, stop(diagnosticRef), CANDIDATE_FENCE);
        expect(waiting.next).toBe("VERIFY_EMAIL");
        state = waiting.state;
      }
      expect(state.recoveryAttempts).toEqual({ VERIFY_EMAIL: 6 });
      const spent = reducer.reduce(state, stop(RELATED), CANDIDATE_FENCE);
      expect(spent.next).toBeNull();
      expect(spent.state).toMatchObject({ verificationMailMissing: false, result: { kind: "STOPPED", diagnosticRef: RELATED } });
    });

    it.each([
      ["a non-fresh account route", { accountRoute: "EXISTING_ACCOUNT" as const }],
      ["an account that does not require verification", { accountState: "REGISTERED" as const }],
      ["no credential", { credentialRef: null }],
      ["no auth state", { authStateRef: null }],
      ["no mailbox reservation", { mailboxLeaseRef: null }],
      ["an open reconciliation", { pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" as const }],
      ["a run already in the missing-mail probe", { verificationMailMissing: true }],
    ])("never waits again on %s: the same stop as before", (_label, overrides) => {
      const reduced = new FulfillmentReducer().reduce(verificationRequired(overrides), stop(RELATED), CANDIDATE_FENCE);
      expect(reduced.next).toBeNull();
      expect(reduced.state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: RELATED });
    });

    it.each([
      ["a definite (UNSUPPORTED) stop", { disposition: "UNSUPPORTED" as const, next: "NEW_INTENT" as const, diagnosticRef: RELATED }],
      ["a prefix of the status", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: `${RELATED}:extra` }],
      ["another mailbox status", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_network_timeout" }],
    ])("does not extend to %s", (_label, fact) => {
      const reduced = new FulfillmentReducer().reduce(verificationRequired(), { kind: "WORK_STOPPED", ...fact }, CANDIDATE_FENCE);
      expect(reduced.next).toBeNull();
      expect(reduced.state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: fact.diagnosticRef });
    });
  });

  // C2 (final review): W3 F2 made an IMAP SEARCH the server refused (NO/BAD) a mailbox command failure instead of an
  // empty mailbox. Before W3 that refusal read as "no related verification message" and waited again within the
  // VERIFY_EMAIL budget; after W3 the transient stop ended the fulfillment on the first stop. It now waits again exactly
  // as a related unusable mail does (same route rule): while the budget lasts it waits; it NEVER starts the missing-mail
  // probe (the mailbox was not read); once the budget is spent it is a truthful stop. Only the exact normalised
  // diagnostic the product emits for that refusal (poll loop "verification mailbox timeout:imap_command_failed:UID_SEARCH",
  // normalised by the broker and the worker) is covered; every other mailbox failure keeps its first-stop behaviour.
  describe("C2: an IMAP SEARCH refused by the server (W3 F2) waits again within the VERIFY_EMAIL budget, never probes", () => {
    const SEARCH_REFUSED = "email-verification-mail-timeout:verification_mailbox_timeout:imap_command_failed:uid_search";
    const NO_MAIL = "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message";
    const CANDIDATE_FENCE = { stage: "VERIFY_EMAIL", noUnresolvedStageMutation: false, emailVerificationRoute: "CANDIDATE" } as const;
    const KNOWN_FENCE = { stage: "VERIFY_EMAIL", noUnresolvedStageMutation: false, emailVerificationRoute: "KNOWN" } as const;
    const verificationRequired = (overrides: Partial<InternalFulfillment> = {}): InternalFulfillment => ({
      ref: "fulfillment:search-refused" as never, intentRef: "placement-intent:search-refused" as never, version: 3, milestone: "OBSERVED",
      receiptId: "receipt:search-refused", spentUsd: 0, result: null, accountRoute: "FRESH_REGISTRATION", latestPageState: pageState("VERIFYING_EMAIL", "UNKNOWN"),
      accountState: "VERIFICATION_REQUIRED", placementState: "NONE", credentialRef: "credential-fresh", authStateRef: "fulfillment_auth_fresh",
      mailboxLeaseRef: "reservation-lifecycle-fresh", verificationMailMissing: false, pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null,
      ...overrides,
    });
    const stop = (diagnosticRef: string) => ({ kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef });

    it("the poll loop's SEARCH-refusal reason normalises to exactly the diagnostic the reducer matches", () => {
      // The broker (production-mail-broker.ts) and the worker (fulfillment-live-browser-runtime.ts
      // emailVerificationTimeoutDiagnostic) apply this idempotent normalisation to the poll loop's reason.
      const normalise = (reason: string) => reason.toLowerCase().replace(/[^a-z0-9:_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
      expect(`email-verification-mail-timeout:${normalise(normalise("verification mailbox timeout:imap_command_failed:UID_SEARCH"))}`).toBe(SEARCH_REFUSED);
    });

    it.each([
      ["CANDIDATE", CANDIDATE_FENCE],
      ["no stated route (direct call)", undefined],
    ] as const)("%s: waits six times, never probes, then stops truthfully on the same fulfillment", (_label, fence) => {
      const reducer = new FulfillmentReducer();
      let state = verificationRequired();
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        const waiting = reducer.reduce(state, stop(SEARCH_REFUSED), fence);
        expect(waiting.next).toBe("VERIFY_EMAIL");
        expect(waiting.state).toMatchObject({
          result: null, accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, credentialRef: "credential-fresh",
          authStateRef: "fulfillment_auth_fresh", mailboxLeaseRef: "reservation-lifecycle-fresh", pendingReconciliation: null,
          automaticRecovery: { stage: "VERIFY_EMAIL", attempts: attempt, diagnosticRef: SEARCH_REFUSED, decision: "WAIT" }, recoveryAttempts: { VERIFY_EMAIL: attempt },
        });
        state = waiting.state;
      }
      const spent = reducer.reduce(state, stop(SEARCH_REFUSED), fence);
      expect(spent.next).toBeNull();
      expect(spent.state).toMatchObject({
        accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, credentialRef: "credential-fresh",
        result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: SEARCH_REFUSED },
      });
    });

    it("KNOWN route: same route rule as the related unusable mail: the first stop is final, no recovery recorded", () => {
      const current = verificationRequired();
      const stopped = new FulfillmentReducer().reduce(current, stop(SEARCH_REFUSED), KNOWN_FENCE);
      expect(stopped.next).toBeNull();
      expect(stopped.state).toEqual({ ...current, version: current.version + 1, receiptId: expect.stringMatching(/^receipt:/u),
        result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: SEARCH_REFUSED } });
    });

    it("shares one VERIFY_EMAIL budget with missing mail; a spent budget on a SEARCH refusal stops without the probe", () => {
      const reducer = new FulfillmentReducer();
      let state = verificationRequired();
      for (const diagnosticRef of [NO_MAIL, SEARCH_REFUSED, NO_MAIL, SEARCH_REFUSED, NO_MAIL, NO_MAIL]) {
        const waiting = reducer.reduce(state, stop(diagnosticRef), CANDIDATE_FENCE);
        expect(waiting.next).toBe("VERIFY_EMAIL");
        state = waiting.state;
      }
      expect(state.recoveryAttempts).toEqual({ VERIFY_EMAIL: 6 });
      const spent = reducer.reduce(state, stop(SEARCH_REFUSED), CANDIDATE_FENCE);
      expect(spent.next).toBeNull();
      expect(spent.next).not.toBe("CLEAN_LOGIN");
      expect(spent.state).toMatchObject({ accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, result: { kind: "STOPPED", diagnosticRef: SEARCH_REFUSED } });
    });

    it.each([
      ["a non-fresh account route", { accountRoute: "EXISTING_ACCOUNT" as const }],
      ["an account that does not require verification", { accountState: "REGISTERED" as const }],
      ["no credential", { credentialRef: null }],
      ["no mailbox reservation", { mailboxLeaseRef: null }],
      ["an open reconciliation", { pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" as const }],
      ["a run already in the missing-mail probe", { verificationMailMissing: true }],
    ])("never waits again on %s", (_label, overrides) => {
      const reduced = new FulfillmentReducer().reduce(verificationRequired(overrides), stop(SEARCH_REFUSED), CANDIDATE_FENCE);
      expect(reduced.next).toBeNull();
      expect(reduced.state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: SEARCH_REFUSED });
    });

    it.each([
      ["a definite (UNSUPPORTED) stop", { disposition: "UNSUPPORTED" as const, next: "NEW_INTENT" as const, diagnosticRef: SEARCH_REFUSED }],
      ["the F8 confirmed-login answer (imap_poll_failed, unchanged)", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_poll_failed" }],
      ["a network failure", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_network_failed" }],
      ["a network timeout", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_network_timeout" }],
      ["a SEARCH command timeout", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_command_timeout:uid_search" }],
      ["a refused FETCH", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_command_failed:uid_fetch" }],
      ["the reason without the poll loop's prefix", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: "email-verification-mail-timeout:imap_command_failed:uid_search" }],
      ["a suffix of the status", { disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: `${SEARCH_REFUSED}:extra` }],
    ])("does not extend to %s", (_label, fact) => {
      const reduced = new FulfillmentReducer().reduce(verificationRequired(), { kind: "WORK_STOPPED", ...fact }, CANDIDATE_FENCE);
      expect(reduced.next).toBeNull();
      expect(reduced.state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: fact.diagnosticRef });
    });
  });

  it("materializes one immutable intent and idempotently ensures one opaque work item", async () => {
    const runtime = createInMemoryPlacementFulfillmentRuntime();
    const intentRef = await runtime.intake.materialize(intent());

    await expect(runtime.intake.materialize(intent({ targetLink: { ...intent().targetLink, url: "https://changed.example/" } })))
      .rejects.toThrow("PLACEMENT_INTENT_IDEMPOTENCY_CONFLICT");

    const first = await runtime.fulfillment.ensure(intentRef);
    const replay = await runtime.fulfillment.ensure(intentRef);

    expect(replay).toBe(first);
    await expect(runtime.fulfillment.inspect(first)).resolves.toMatchObject({
      state: "PROCESSING",
      ref: first,
      milestone: "ACCEPTED",
      spentUsd: 0,
    });
    expect(runtime.pendingQueuePayloads()).toEqual([{ workRef: expect.stringMatching(/^work:/u) }]);
    expect(runtime.snapshot().workItems).toHaveLength(1);
    expect(runtime.snapshot().intents[0]?.targetLink.description).toBe("Approved project text");
    expect(runtime.snapshot().workItems[0]).toMatchObject({
      policyVersion: "placement-fulfillment-policy/v1",
      inputHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    expect(runtime.snapshot().events[0]).toMatchObject({
      inputHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      outputHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    expect(runtime.snapshot().legacyProjections).toEqual([]);
  });

  it("freezes exact approved placement content and its operator lineage", async () => {
    const runtime = createInMemoryPlacementFulfillmentRuntime();
    await runtime.intake.materialize(intent({
      idempotencyKey: "approved-content:example.test",
      targetLink: {
        ...intent().targetLink,
        description: null,
        title: "Approved topic",
        renderedContent: "Exact approved body https://target.example/landing",
      },
      placementApproval: {
        approvalRef: "forum-approval:approval-1",
        snapshotHash: "a".repeat(64),
        contentHash: "b".repeat(64),
        contextUrl: "https://example.test/t/topic/1",
      },
    }));

    expect(runtime.snapshot().intents[0]).toMatchObject({
      targetLink: { title: "Approved topic", renderedContent: "Exact approved body https://target.example/landing" },
      placementApproval: { approvalRef: "forum-approval:approval-1", snapshotHash: "a".repeat(64), contentHash: "b".repeat(64) },
    });
  });

  it("creates one terminal legacy projection from the terminal event and never duplicates it", async () => {
    const adapter: FulfillmentWorkAdapter = {
      execute: async () => ({
        kind: "WORK_STOPPED",
        disposition: "POLICY",
        next: "NEW_INTENT",
        diagnosticRef: "policy:fixture-stop",
      }),
    };
    const runtime = createInMemoryPlacementFulfillmentRuntime({ workAdapter: adapter });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "terminal-projection:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await runtime.worker.drain();
    const settledWork = runtime.snapshot().workItems[0]!;
    runtime.worker.redeliver(settledWork.ref);
    await runtime.worker.drain();

    const terminalEvent = runtime.snapshot().events.at(-1)!;
    expect(runtime.snapshot().legacyProjections).toEqual([{
      fulfillmentRef,
      receiptId: expect.stringMatching(/^receipt:/u),
      resultKind: "STOPPED",
      publicUrl: null,
      evidenceId: null,
      projectedFromEventRef: terminalEvent.ref,
    }]);
  });

  it("reduces one canonical observation and publishes at most one opaque next work item", async () => {
    const adapter: FulfillmentWorkAdapter = {
      execute: async ({ work }) => {
        expect(work.kind).toBe("OBSERVE_CURRENT_STATE");
        return {
          kind: "OBSERVATION_COMPLETED",
          pageState: pageState("REGISTERING", "REGISTRATION"),
          accountRoute: "FRESH_REGISTRATION",
          registrationPrefillReady: true,
          existingCredentialRef: null,
        };
      },
    };
    const runtime = createInMemoryPlacementFulfillmentRuntime({ workAdapter: adapter });
    const intentRef = await runtime.intake.materialize(intent());
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drainOne()).resolves.toBe(true);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({
      state: "PROCESSING",
      milestone: "OBSERVED",
    });
    expect(runtime.pendingQueuePayloads()).toHaveLength(1);
    expect(runtime.pendingQueuePayloads()[0]).toEqual({ workRef: expect.stringMatching(/^work:/u) });
    expect(runtime.snapshot().workItems.map((work) => [work.kind, work.state])).toEqual([
      ["OBSERVE_CURRENT_STATE", "SETTLED"],
      ["REGISTER", "QUEUED"],
    ]);
    expect(runtime.snapshot().events.every((event) => /^sha256:[a-f0-9]{64}$/u.test(event.inputHash)
      && /^sha256:[a-f0-9]{64}$/u.test(event.outputHash))).toBe(true);
  });

  it("settles a read-only research observation as a successful terminal result", async () => {
    const observed = pageState("OBSERVING", "UNKNOWN");
    const runtime = createInMemoryPlacementFulfillmentRuntime({
      workAdapter: { execute: async () => ({ kind: "READONLY_RESEARCH_COMPLETED", pageState: observed, httpStatus: 200 }) },
    });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "readonly:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drain()).resolves.toBe(1);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({
      state: "SETTLED",
      result: { kind: "READONLY_RESEARCH_COMPLETE", observationId: observed.observationId, executionStateHash: observed.hashes.executionStateHash },
    });
    expect(runtime.pendingQueuePayloads()).toHaveLength(0);
  });

  it("routes an accountless observation directly to placement without inventing account work", async () => {
    const observed = pageState("PLACING", "PROFILE");
    const adapter: FulfillmentWorkAdapter = {
      execute: async ({ work, current }) => {
        if (work.kind === "OBSERVE_CURRENT_STATE") return {
          kind: "OBSERVATION_COMPLETED",
          pageState: observed,
          accountRoute: "ACCOUNTLESS",
          registrationPrefillReady: false,
          existingCredentialRef: null,
        };
        expect(work.kind).toBe("PLACE");
        expect(current).toMatchObject({
          milestone: "ACCOUNT_NOT_REQUIRED",
          accountRoute: "ACCOUNTLESS",
          accountState: "ACCOUNT_NOT_REQUIRED",
        });
        return {
          kind: "PLACEMENT_COMPLETED",
          pageState: observed,
          mutationIntentRef: "mutation:accountless-placement",
          publicUrl: "https://example.test/accountless-placement",
          persistence: "PROVEN",
          dispatch: "CONFIRMED",
        };
      },
    };
    const runtime = createInMemoryPlacementFulfillmentRuntime({ workAdapter: adapter });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "accountless:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drainOne()).resolves.toBe(true);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({
      state: "PROCESSING",
      milestone: "ACCOUNT_NOT_REQUIRED",
    });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual(["OBSERVE_CURRENT_STATE", "PLACE"]);

    await expect(runtime.worker.drainOne()).resolves.toBe(true);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({
      state: "PROCESSING",
      milestone: "PLACEMENT_DISPATCHED",
    });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual(["OBSERVE_CURRENT_STATE", "PLACE", "VERIFY_PUBLIC"]);
  });

  it("terminalizes a proven not-dispatched mutation without reconciliation work", async () => {
    const observed = pageState("PLACING", "PROFILE");
    const adapter: FulfillmentWorkAdapter = {
      execute: async ({ work }) => work.kind === "OBSERVE_CURRENT_STATE" ? {
        kind: "OBSERVATION_COMPLETED",
        pageState: observed,
        accountRoute: "ACCOUNTLESS",
        registrationPrefillReady: false,
        existingCredentialRef: null,
      } : {
        kind: "MUTATION_DISPATCH_NOT_STARTED",
        operation: "PLACEMENT_WRITE",
        pageState: observed,
        mutationIntentRef: "mutation:not-dispatched",
        disposition: "TRANSIENT",
        next: "RETRY_LATER",
        diagnosticRef: "typed-api:vnext_typed_api_connect_failed",
      },
    };
    const runtime = createInMemoryPlacementFulfillmentRuntime({ workAdapter: adapter });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "not-dispatched:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drain()).resolves.toBe(2);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({
      state: "SETTLED",
      result: {
        kind: "STOPPED",
        disposition: "TRANSIENT",
        next: "RETRY_LATER",
        diagnosticRef: "typed-api:vnext_typed_api_connect_failed",
      },
    });
    expect(runtime.snapshot().workItems.map((work) => work.kind)).toEqual(["OBSERVE_CURRENT_STATE", "PLACE"]);
    expect(runtime.snapshot().events.at(-1)?.kind).toBe("MUTATION_DISPATCH_NOT_STARTED");
  });

  it("rejects fake resources on an accountless observation", async () => {
    const runtime = createInMemoryPlacementFulfillmentRuntime({
      workAdapter: {
        execute: async () => ({
          kind: "OBSERVATION_COMPLETED",
          pageState: pageState("PLACING", "PROFILE"),
          accountRoute: "ACCOUNTLESS",
          registrationPrefillReady: false,
          existingCredentialRef: "credential:must-not-exist",
        }),
      },
    });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "accountless-resource:example.test" }));
    await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drainOne()).rejects.toThrow("ACCOUNTLESS_RESOURCE_BINDING_INVALID");
  });

  it("durably stops an observation that reaches the reducer without registration prefill", async () => {
    const runtime = createInMemoryPlacementFulfillmentRuntime({
      workAdapter: {
        execute: async () => ({
          kind: "OBSERVATION_COMPLETED",
          pageState: pageState("OBSERVING", "UNKNOWN"),
          accountRoute: "FRESH_REGISTRATION",
          registrationPrefillReady: false,
          existingCredentialRef: null,
        }),
      },
    });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "no-prefill:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drain()).resolves.toBe(1);
    await expect(runtime.fulfillment.inspect(fulfillmentRef)).resolves.toMatchObject({
      state: "SETTLED",
      result: {
        kind: "STOPPED",
        disposition: "UNSUPPORTED",
        next: "NEW_INTENT",
        diagnosticRef: "registration-surface-not-ready-after-exploration",
      },
    });
    expect(runtime.snapshot().workItems).toHaveLength(1);
    expect(runtime.snapshot().workItems[0]).toMatchObject({ state: "SETTLED", deliveryAttempts: 1 });
  });

  it("rejects a typed fact that does not belong to the claimed ordinary work kind", async () => {
    const adapter: FulfillmentWorkAdapter = {
      execute: async () => ({
        kind: "CLEAN_LOGIN_COMPLETED",
        pageState: pageState("PLACING", "PROFILE"),
        accountProofRef: "account-proof:wrong-work",
        credentialRef: "credential:wrong-work",
        authStateRef: "fulfillment_auth_fixture_wrong",
        mutationIntentRef: "mutation:wrong-work",
        freshContextGeneration: 2,
      }),
    };
    const runtime = createInMemoryPlacementFulfillmentRuntime({ workAdapter: adapter });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "wrong-fact:example.test" }));
    await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drainOne()).rejects.toThrow("WORK_FACT_KIND_INVALID");
    expect(runtime.snapshot().events.map((event) => event.kind)).toEqual(["FULFILLMENT_ACCEPTED"]);
  });

  it("rejects secret-bearing work facts before event persistence", async () => {
    const runtime = createInMemoryPlacementFulfillmentRuntime({
      workAdapter: {
        execute: async () => ({
          kind: "WORK_STOPPED",
          disposition: "POLICY",
          next: "OPERATOR",
          diagnosticRef: "password=fixture-plaintext-secret",
        }),
      },
    });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "secret-fact:example.test" }));
    await runtime.fulfillment.ensure(intentRef);

    await expect(runtime.worker.drainOne()).rejects.toThrow("WORK_FACT_SECRET_DETECTED");
    expect(runtime.snapshot().events.map((event) => event.kind)).toEqual(["FULFILLMENT_ACCEPTED"]);
  });

  it("builds one bounded multi-action registration plan without AI when the semantic path is unique", async () => {
    const planner = new ExecutionPlanner();
    const state = registrationState();

    const planned = await planner.plan({
      state,
      planType: "REGISTRATION",
      modelContext: null,
    });

    expect(planned.source).toBe("DETERMINISTIC");
    expect(planned.metrics).toEqual({ plannerCalls: 0, schemaRepairs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(planned.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : node.kind)).toEqual([
      "fill-email", "fill-username", "fill-password", "fill-confirm", "submit-registration",
    ]);
    expect(planned.plan.basedOn).toEqual({
      observationId: state.observationId,
      executionStateHash: state.hashes.executionStateHash,
      semanticStateHash: state.hashes.semanticStateHash,
    });
  });

  it("plans one obvious current signup navigation deterministically with zero AI calls", async () => {
    const state = landingState([
      ["login", "/login", "Log in"],
      ["signup-primary", "/signup", "Create account"],
      ["about", "/about", "About"],
    ]);

    const planned = await new ExecutionPlanner().plan({ state, planType: "REGISTRATION", modelContext: null });

    expect(planned.source).toBe("DETERMINISTIC");
    expect(planned.metrics.plannerCalls).toBe(0);
    expect(planned.plan.nodes).toEqual([expect.objectContaining({ kind: "BROWSER_ACTION", actionId: "signup-primary" })]);
  });

  it("removes exact self-navigation before choosing the next account-acquisition action", async () => {
    const state = landingState([
      ["current-page", "/", "Current page"],
      ["signup-primary", "/signup", "Create account"],
    ]);

    const planned = await new ExecutionPlanner().plan({ state, planType: "GOAL", modelContext: null });

    expect(planned.source).toBe("DETERMINISTIC");
    expect(planned.metrics.plannerCalls).toBe(0);
    expect(planned.plan.nodes).toEqual([expect.objectContaining({ kind: "BROWSER_ACTION", actionId: "signup-primary" })]);
  });

  it("collapses same-target signup aliases before deciding whether AI is required", async () => {
    const state = landingState([
      ["signup-label", "/signup", "Sign up"],
      ["register-label", "/signup", "Register"],
    ]);

    const planned = await new ExecutionPlanner().plan({ state, planType: "GOAL", modelContext: null });

    expect(planned.source).toBe("DETERMINISTIC");
    expect(planned.metrics.plannerCalls).toBe(0);
    expect(planned.plan.nodes).toEqual([expect.objectContaining({ actionId: "signup-label" })]);
  });

  it("uses one typed model call for genuinely ambiguous current signup navigation", async () => {
    const state = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    const calls: string[] = [];
    const model: PlatformModelPort = {
      generate: async (request) => {
        calls.push(request.input);
        return { value: aiPlan(state, "signup-individual"), model: "fixture-model", inputTokens: 40, outputTokens: 10, costUsd: 0.004, durationMs: 2, schemaRepairs: 0 };
      },
    };

    const planned = await new ExecutionPlanner(model).plan({ state, planType: "REGISTRATION", modelContext: modelContext() });

    expect(planned.source).toBe("AI");
    expect(planned.metrics).toMatchObject({ plannerCalls: 1, schemaRepairs: 0, costUsd: 0.004 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("Create personal account");
    expect(planned.plan.nodes).toEqual([expect.objectContaining({ actionId: "signup-individual" })]);
  });

  it("gives the goal planner a bounded safe current route set plus a secret-free capability catalog", async () => {
    const state = landingState([
      ["open-account-menu", "/account", "Account"],
      ["open-help", "/help", "Help"],
    ]);
    let captured = "";
    const capabilities = buildGoalCapabilityCatalog({
      allowedEffects: "LIVE", workKind: "OBSERVE_CURRENT_STATE", blockers: [],
      currentActionIds: state.actions.map((action) => action.actionId), existingAccount: "AVAILABLE",
      freshRegistration: true, emailVerification: "NONE", captcha: "NONE", accountProven: false,
      placementSurface: false, placementPersisted: false,
    });
    const model: PlatformModelPort = { generate: async (request) => {
      captured = request.input;
      return { value: { ...aiPlan(state, "open-account-menu"), planType: "GOAL" }, model: "fixture", inputTokens: 1, outputTokens: 1, costUsd: 0.001, durationMs: 1 };
    } };

    const planned = await new ExecutionPlanner(model).plan({ state, planType: "GOAL", capabilityCatalog: capabilities, modelContext: modelContext() });

    expect(planned.source).toBe("AI");
    expect(captured).toContain("open-account-menu");
    expect(captured).toContain("open-help");
    expect(captured).not.toContain("USE_EXISTING_ACCOUNT");
    expect(captured).not.toContain("REQUEST_FRESH_REGISTRATION");
    expect(captured).not.toMatch(/password|cookie|storageState|secretRef/iu);
  });

  it("keeps an unproven account plan on current register or login actions before public-profile research", async () => {
    const base = landingState([
      ["register-personal", "/signup/personal", "Create personal account"],
      ["register-business", "/signup/business", "Create business account"],
      ["public-directory", "/users", "Members"],
    ]);
    const body: Omit<StructuredPageState, "hashes"> = {
      ...base,
      actions: base.actions.map((action) => action.actionId === "public-directory"
        ? { ...action, navigation: { ...action.navigation!, pathClass: "PUBLIC_PROFILE" as const } }
        : action),
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    let captured = "";
    const model: PlatformModelPort = { generate: async (request) => {
      captured = request.input;
      return { value: { kind: "ACTIONS", actionIds: ["register-personal"] }, model: "fixture", inputTokens: 1, outputTokens: 1, costUsd: 0.001, durationMs: 1 };
    } };

    await new ExecutionPlanner(model).plan({ state, planType: "GOAL", modelContext: modelContext() });

    const offered = (JSON.parse(captured) as { currentState: { goalPhase: string; actions: Array<{ actionId: string }> } }).currentState;
    expect(offered.goalPhase).toBe("ACCOUNT_ACQUISITION");
    expect(offered.actions.map((action) => action.actionId)).toEqual(["register-personal", "register-business"]);
  });

  it("keeps a same-path SPA signup action when it represents a distinct semantic workflow", async () => {
    const base = landingState([
      ["current-page", "/", "Home"],
      ["open-signup-dialog", "/", "Create account"],
    ]);
    const body: Omit<StructuredPageState, "hashes"> = {
      ...base,
      actions: base.actions.map((action) => action.actionId === "current-page"
        ? { ...action, semanticFamily: "NAVIGATION:ROOT", navigation: { ...action.navigation!, pathClass: "ROOT" as const } }
        : { ...action, tool: "CLICK" as const, semanticFamily: "NAVIGATION:REGISTER", navigation: { ...action.navigation!, pathClass: "REGISTER" as const } }),
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };

    const planned = await new ExecutionPlanner().plan({ state, planType: "GOAL", modelContext: null });

    expect(planned.plan.nodes).toEqual([expect.objectContaining({ actionId: "open-signup-dialog" })]);
  });

  it("accepts a bounded multi-step AI strategy over current typed actions", async () => {
    const state = landingState([
      ["open-account-menu", "/account", "Account"],
      ["open-profile-menu", "/profile", "Profile"],
    ]);
    const first = aiPlan(state, "open-account-menu").nodes[0]!;
    const second = { ...aiPlan(state, "open-profile-menu").nodes[0]!, nodeId: "node-2" };
    const model: PlatformModelPort = { generate: async () => ({
      value: {
        ...aiPlan(state, "open-account-menu"),
        planType: "GOAL",
        nodes: [first, second],
        edges: [{ from: "node-1", to: "node-2", when: "SUCCESS" }],
        exits: [{ from: "node-2", outcome: "REPLAN", when: ["APPLIED_PROGRESS"] }],
      },
      model: "fixture", inputTokens: 18, outputTokens: 12, costUsd: 0.002, durationMs: 1,
    }) };

    const planned = await new ExecutionPlanner(model).plan({ state, planType: "GOAL", modelContext: modelContext() });

    expect(planned.source).toBe("AI");
    expect(planned.plan.nodes.map((node) => node.nodeId)).toEqual(["node-1", "node-2"]);
    expect(planned.plan.edges).toEqual([{ from: "node-1", to: "node-2", when: "SUCCESS" }]);
    expect(planned.metrics).toMatchObject({ plannerCalls: 1, inputTokens: 18, outputTokens: 12, costUsd: 0.002 });
  });

  it("materializes a typed CAPTCHA broker request without giving the model a token or mutation authority", async () => {
    const base = landingState([["signup", "/signup", "Create account"]]);
    const evidenceRef = base.evidence[0]!.ref;
    const body: Omit<StructuredPageState, "hashes"> = { ...base, blockers: [{ code: "CAPTCHA", scope: "PAGE", evidenceRefs: [evidenceRef] }] };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    const capabilities = buildGoalCapabilityCatalog({
      allowedEffects: "LIVE", workKind: "OBSERVE_CURRENT_STATE", blockers: ["CAPTCHA"], currentActionIds: state.actions.map((action) => action.actionId),
      existingAccount: "NONE", freshRegistration: true, emailVerification: "NONE", captcha: "SUPPORTED_AND_ALLOWED", accountProven: false,
      placementSurface: false, placementPersisted: false,
    });

    const planned = await new ExecutionPlanner().plan({ state, planType: "GOAL", capabilityCatalog: capabilities, modelContext: null });

    expect(planned.source).toBe("DETERMINISTIC");
    expect(planned.plan.nodes).toEqual([expect.objectContaining({ kind: "CAPABILITY_REQUEST", capabilityId: "SOLVE_CURRENT_CAPTCHA" })]);
    expect(JSON.stringify(planned)).not.toMatch(/captcha.?token|password|cookie|storageState/iu);
  });

  it("admits one production-shaped ambiguous plan through ModelPort and BudgetLedger", async () => {
    const state = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    let capturedRequest: Parameters<PlatformModelPort["generate"]>[0] | null = null;
    await new ExecutionPlanner({ generate: async (request) => {
      capturedRequest = request;
      return { value: aiPlan(state, "signup-individual"), model: "capture", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
    } }).plan({ state, planType: "REGISTRATION", modelContext: modelContext() });
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve({
      intentRef: "prior-intent", runId: "prior-run", cohortId: "cohort-1", budgetScopeRef: "cohort-1",
      operation: "AI_PLAN", provider: "openai.responses", ordinal: 1, policyVersion: "placement-fulfillment-policy/v1",
      reservationKey: "prior-spend", projectedUsd: 0.5, budgetLimitUsd: 0.5, budgetScopeLimitUsd: 1,
      requestCeilingUsd: 0.5,
    });
    await ledger.commit({ reservationKey: "prior-spend", actualUsd: 0.5, inputTokens: 1_000, outputTokens: 100 });
    const reserve = vi.spyOn(ledger, "reserve");
    const commit = vi.spyOn(ledger, "commit");
    const requestStructuredOutput = vi.fn(async () => ({
      text: JSON.stringify({ kind: "ACTIONS", actionIds: ["signup-individual"] }), inputTokens: 900, outputTokens: 80,
      totalDurationMs: 10, requestId: "production-shaped-plan", httpStatus: 200,
      responseDiagnostics: { responseStatus: "completed", outputItemTypes: ["message"], refusal: false,
        outputTextLength: 500, topLevelKeys: ["schemaVersion", "planId", "generation", "goal", "basedOn", "planType", "nodes", "edges", "exits", "limits"],
        jsonSyntacticallyComplete: true, finalContainer: "complete", missingRequiredFields: [], maxOutputTokensReached: false,
        classification: "UNKNOWN_STRUCTURED_FAILURE" },
    }));
    const provider = new PlatformAgentStructuredOutputProvider(
      { requestStructuredOutput } as never,
      new ConfigService({ AI_PROVIDER_ENABLED: "true", AI_ADAPTER_INPUT_USD_PER_1K: "0.03", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.1" }),
      { enabled: vi.fn(() => true) } as never,
      ledger as never,
    );
    const projected = vi.spyOn(provider, "projectRequestCost");
    const request = capturedRequest!;
    const economics = {
      systemBytes: Buffer.byteLength(request.system),
      inputBytes: Buffer.byteLength(request.input),
      schemaBytes: Buffer.byteLength(JSON.stringify(request.schema)),
      maxOutputTokens: request.maxOutputTokens,
      projectedUsd: provider.projectRequestCost(request),
    };
    expect(economics).toEqual({
      systemBytes: 141,
      inputBytes: 621,
      schemaBytes: 265,
      maxOutputTokens: 160,
      projectedUsd: 0.10885,
    });
    expect(request.input).not.toMatch(/https?:\/\/|\/signup\/|selector|formFingerprint|rawHtml/iu);
    expect(validateStrictModelRequestSchema(request.schema)).toBeNull();
    expect(request.schema).not.toHaveProperty("oneOf");

    const planned = await new ExecutionPlanner(provider).plan({ state, planType: "REGISTRATION", modelContext: modelContext() });

    expect(planned).toMatchObject({ source: "AI", plan: { nodes: [{ actionId: "signup-individual" }] }, metrics: { plannerCalls: 1, costUsd: 0.035 } });
    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ actualUsd: 0.035, inputTokens: 900, outputTokens: 80 }));
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ budgetScopeLimitUsd: 1 }));
    expect(projected.mock.results[0]?.value).toBeLessThanOrEqual(0.26);
  });

  it("gives ambiguous AI planning bounded cross-stage route knowledge without granting new authority", async () => {
    const state = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    let capturedRequest: Parameters<PlatformModelPort["generate"]>[0] | null = null;
    const routeKnowledge = {
      schemaVersion: "site-route-knowledge/v1",
      mode: "ROUTE_LEARNING",
      nextGoal: "ACCOUNT_ACQUISITION",
      durableProgress: { milestone: "OBSERVED", accountRoute: "FRESH_REGISTRATION", accountState: "NONE", placementState: "NONE" },
      routeCoverage: { register: true, login: false, placement: false },
      exploredSemanticStates: 3,
      provedSemanticFamilies: ["NAVIGATION:REGISTER"],
      rejectedCurrentTransitions: [{ semanticFamily: "NAVIGATION:OTHER_SAME_ORIGIN", outcome: "NO_PROGRESS" }],
    } as const;
    await new ExecutionPlanner({ generate: async (request) => {
      capturedRequest = request;
      return { value: aiPlan(state, "signup-individual"), model: "capture", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
    } }).plan({ state, planType: "REGISTRATION", routeKnowledge, modelContext: modelContext() });

    const input = JSON.parse(capturedRequest!.input);
    expect(input.routeKnowledge).toEqual(routeKnowledge);
    expect(input.mutationAuthorized).toBe(false);
    expect(capturedRequest!.input).not.toMatch(/https?:\/\/|selector|password|cookie|storageState/iu);
  });

  it("keeps the maximum current action catalog inside one logical request ceiling", async () => {
    const state = landingState(Array.from({ length: 64 }, (_, index) => [
      `route-${index}`,
      `/signup/route-${index}`,
      `Open account option ${index}`,
    ] as const));
    let capturedRequest: Parameters<PlatformModelPort["generate"]>[0] | null = null;
    const model: PlatformModelPort = {
      generate: async (request) => {
        capturedRequest = request;
        return { value: aiPlan(state, "route-0"), model: "capture", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
      },
    };
    const capabilityCatalog = buildGoalCapabilityCatalog({
      allowedEffects: "LIVE", workKind: "OBSERVE_CURRENT_STATE", blockers: [],
      currentActionIds: state.actions.map((action) => action.actionId), existingAccount: "NONE",
      freshRegistration: false, emailVerification: "NONE", captcha: "NONE",
      accountProven: false, placementSurface: false, placementPersisted: false,
    });

    await new ExecutionPlanner(model).plan({ state, planType: "REGISTRATION", capabilityCatalog, modelContext: modelContext() });
    const provider = new PlatformAgentStructuredOutputProvider(
      {} as never,
      new ConfigService({ AI_PROVIDER_ENABLED: "true", AI_ADAPTER_INPUT_USD_PER_1K: "0.03", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.1" }),
      { enabled: vi.fn(() => true) } as never,
      new InMemoryBudgetLedger() as never,
    );

    expect(capturedRequest).not.toBeNull();
    expect(provider.projectRequestCost(capturedRequest!)).toBeLessThanOrEqual(0.26);
    expect(capturedRequest!.input).not.toMatch(/https?:\/\/|selector|rawHtml/iu);
  });

  it("keeps a production-shaped goal ambiguity inside the existing logical request ceiling", async () => {
    const state = landingState(Array.from({ length: 8 }, (_, index) => [
      `goal-route-${index}`,
      `/account/route-${index}`,
      `Explore account, profile, settings and registration option ${index} ${"semantic context ".repeat(6)}`,
    ] as const));
    const capabilityCatalog = buildGoalCapabilityCatalog({
      allowedEffects: "LIVE", workKind: "OBSERVE_CURRENT_STATE", blockers: [],
      currentActionIds: state.actions.map((action) => action.actionId), existingAccount: "NONE",
      freshRegistration: false, emailVerification: "NONE", captcha: "NONE", accountProven: false,
      placementSurface: false, placementPersisted: false,
    });
    let capturedRequest: Parameters<PlatformModelPort["generate"]>[0] | null = null;
    const model: PlatformModelPort = { generate: async (request) => {
      capturedRequest = request;
      return { value: { ...aiPlan(state, "goal-route-0"), planType: "GOAL" }, model: "capture", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
    } };

    await new ExecutionPlanner(model).plan({ state, planType: "GOAL", capabilityCatalog, modelContext: modelContext() });
    const provider = new PlatformAgentStructuredOutputProvider(
      {} as never,
      new ConfigService({ AI_PROVIDER_ENABLED: "true", AI_ADAPTER_INPUT_USD_PER_1K: "0.03", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.1" }),
      { enabled: vi.fn(() => true) } as never,
      new InMemoryBudgetLedger() as never,
    );

    expect(provider.projectRequestCost(capturedRequest!)).toBe(0.17548);
    expect(validateStrictModelRequestSchema(capturedRequest!.schema)).toBeNull();
  });

  it("does not offer semantically failed actions again when paging the bounded catalog", async () => {
    const base = landingState(Array.from({ length: 12 }, (_, index) => [
      `route-${index}`,
      `/signup/route-${index}`,
      `Open account option ${index}`,
    ] as const));
    const { hashes: _hashes, ...withoutHashes } = base;
    const body: Omit<StructuredPageState, "hashes"> = {
      ...withoutHashes,
      progress: { ...base.progress, failedTransitionIds: base.actions.slice(0, 8).map((action) => action.actionId) },
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    let captured = "";
    const model: PlatformModelPort = { generate: async (request) => {
      captured = request.input;
      return { value: aiPlan(state, "route-8"), model: "capture", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
    } };

    await new ExecutionPlanner(model).plan({ state, planType: "REGISTRATION", modelContext: modelContext() });

    const offered = (JSON.parse(captured) as { currentState: { actions: Array<{ actionId: string }> } }).currentState.actions.map((action) => action.actionId);
    expect(offered).toEqual(["route-8", "route-9", "route-10", "route-11"]);
  });

  it("maps a deterministic pre-provider request-budget rejection to terminal planning", async () => {
    const state = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    const generate = vi.fn(async () => ({
      value: null, model: "fixture-model", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0,
      failure: { reasonCode: "REQUEST_COST_EXCEEDS_REMAINING_BUDGET", classification: "PROVIDER_ERROR" as const, retryable: false },
    }));
    const service = new PlatformFulfillmentPlanningService({ generate });

    await expect(service.plan({
      state, planType: "REGISTRATION", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15, cohortBudgetUsd: 1, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "BUDGET", next: "NEW_INTENT",
      diagnosticRef: "model-request-cost-exceeds-remaining-budget",
    });
    expect(generate).toHaveBeenCalledOnce();
  });

  // Root1780: an ACCOUNT_PROOF / LOGIN_PROOF_ONLY work plans provider-free only.
  it("plans a good-subject LOGIN deterministically with zero model calls when model planning is disabled", async () => {
    const generate = vi.fn();
    const service = new PlatformFulfillmentPlanningService({ generate });
    const planned = await service.plan({
      state: loginState(), planType: "LOGIN", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15, cohortBudgetUsd: 1, ordinal: 1, modelPlanningAllowed: false,
    });
    expect(planned).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0, costUsd: 0 }, plan: { planType: "LOGIN" } });
    expect(generate).not.toHaveBeenCalled();
  });

  it("stops a provider-free proof at a typed ambiguity before any model call, while ordinary planning still uses the model", async () => {
    const state = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    const input = { state, planType: "REGISTRATION" as const, runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15, cohortBudgetUsd: 1, ordinal: 1 };
    const proofModel = vi.fn();
    await expect(new PlatformFulfillmentPlanningService({ generate: proofModel }).plan({ ...input, modelPlanningAllowed: false })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "OPERATOR", diagnosticRef: "account-proof-provider-free-planning-ambiguous",
    });
    expect(proofModel).not.toHaveBeenCalled();
    const ordinaryModel = vi.fn(async () => ({ value: aiPlan(state, "signup-individual"), model: "fixture-model", inputTokens: 40, outputTokens: 10, costUsd: 0.004, durationMs: 2, schemaRepairs: 0 }));
    await expect(new PlatformFulfillmentPlanningService({ generate: ordinaryModel }).plan(input)).resolves.toMatchObject({ source: "AI" });
    expect(ordinaryModel).toHaveBeenCalledOnce();
  });

  it("maps an exhausted current action catalog to one typed terminal planning outcome", async () => {
    const base = landingState([["current-page", "/", "Current page"]]);
    const body: Omit<StructuredPageState, "hashes"> = {
      ...base,
      actions: base.actions.map((action) => ({ ...action, semanticFamily: "NAVIGATION:ROOT", navigation: { ...action.navigation!, pathClass: "ROOT" as const } })),
    };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    const generate = vi.fn();
    const service = new PlatformFulfillmentPlanningService({ generate });

    await expect(service.plan({
      state, planType: "GOAL", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15, cohortBudgetUsd: 1, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "no-safe-progress-action",
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it("maps a deterministic invalid decision boundary to one terminal planning outcome", async () => {
    const state = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    const generate = vi.fn(async () => ({
      value: { kind: "ACTIONS", actionIds: ["invented-action"] }, model: "fixture-model",
      inputTokens: 10, outputTokens: 5, costUsd: 0.001, durationMs: 1, schemaRepairs: 0,
    }));
    const service = new PlatformFulfillmentPlanningService({ generate });

    await expect(service.plan({
      state, planType: "REGISTRATION", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15, cohortBudgetUsd: 1, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT",
      diagnosticRef: "invalid-ai-decision-boundary",
    });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("keeps one logical planning identity across equivalent re-observations and returns a typed provider stop", async () => {
    const first = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    const { hashes: _hashes, ...firstBody } = first;
    const secondBody: Omit<StructuredPageState, "hashes"> = { ...firstBody, observationId: "observation-replayed" };
    const second = { ...secondBody, hashes: computeStructuredPageStateHashes(secondBody, null) };
    const contexts: string[] = [];
    const generate = vi.fn(async (request: Parameters<PlatformModelPort["generate"]>[0]) => {
      contexts.push(request.context.idempotencyKey);
      return {
        value: null, model: "fixture-model", inputTokens: 0, outputTokens: 0, costUsd: 0.24, durationMs: 0,
        failure: { reasonCode: "AI_PROVIDER_UNKNOWN_ERROR", classification: "TRANSPORT_ERROR" as const, retryable: false },
      };
    });
    const service = new PlatformFulfillmentPlanningService({ generate });
    const input = {
      planType: "REGISTRATION" as const, runId: "run-1", fulfillmentRef: "fulfillment-1", workRef: "work-1",
      cohortId: "cohort-1", policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15,
      cohortBudgetUsd: 1, ordinal: 1,
    };

    await expect(service.plan({ ...input, state: first })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT",
      diagnosticRef: "ai-provider-unknown-error",
    });
    await expect(service.plan({ ...input, state: second })).resolves.toMatchObject({ state: "STOPPED" });

    expect(first.hashes.semanticStateHash).toBe(second.hashes.semanticStateHash);
    expect(contexts).toHaveLength(2);
    expect(new Set(contexts).size).toBe(1);
  });

  it("durably accounts a dispatched provider failure and exposes a typed planning outcome", async () => {
    const state = landingState([
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);
    const ledger = new InMemoryBudgetLedger();
    const reserve = vi.spyOn(ledger, "reserve");
    const commit = vi.spyOn(ledger, "commit");
    const requestStructuredOutput = vi.fn(async () => {
      throw new AiProviderError("UNKNOWN_ERROR", "provider rejected request", 400, "provider-request-1", undefined, "client-request-1");
    });
    const provider = new PlatformAgentStructuredOutputProvider(
      { requestStructuredOutput } as never,
      new ConfigService({ AI_PROVIDER_ENABLED: "true", AI_ADAPTER_INPUT_USD_PER_1K: "0.03", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.1" }),
      { enabled: vi.fn(() => true) } as never,
      ledger as never,
    );
    const service = new PlatformFulfillmentPlanningService(provider);

    await expect(service.plan({
      state, planType: "REGISTRATION", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1",
      cohortId: "cohort-1", policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15,
      cohortBudgetUsd: 1, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "ai-provider-unknown-error",
    });
    const { hashes: _hashes, ...stateBody } = state;
    const replayBody: Omit<StructuredPageState, "hashes"> = { ...stateBody, observationId: "observation-after-redelivery" };
    const replayState = { ...replayBody, hashes: computeStructuredPageStateHashes(replayBody, null) };
    await expect(service.plan({
      state: replayState, planType: "REGISTRATION", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1",
      cohortId: "cohort-1", policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15,
      cohortBudgetUsd: 1, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "INDETERMINATE", next: "OPERATOR",
      diagnosticRef: "model-request-already-dispatched-reconciliation-required",
    });
    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({
      providerRequestId: "provider-request-1", inputTokens: 0, outputTokens: 0,
      usageReceipt: expect.objectContaining({ outcome: "provider_error", billable: "unknown_conservative_projection" }),
    }));
  });

  it("rejects a typed registration plan that selects a current login route", () => {
    const state = landingState([
      ["login", "/login", "Log in"],
      ["signup-individual", "/signup/individual", "Create personal account"],
      ["signup-business", "/signup/business", "Create business account"],
    ]);

    expect(() => validateTypedExecutionPlan(aiPlan(state, "login"), state)).toThrow("PLAN_ACTION_NOT_RELEVANT");
  });

  it("rejects a current mutation action owned by a different stage", () => {
    const base = registrationState();
    const foreign = { ...base.actions.at(-1)!, actionId: "submit-login", derivedIntent: "LOGIN_SUBMIT" as const };
    const { hashes: _hashes, ...withoutHashes } = base;
    const body: Omit<StructuredPageState, "hashes"> = { ...withoutHashes, actions: [...base.actions, foreign] };
    const state = { ...body, hashes: computeStructuredPageStateHashes(body, null) };

    expect(() => validateTypedExecutionPlan(aiPlan(state, foreign.actionId), state)).toThrow("PLAN_ACTION_NOT_RELEVANT");
  });

  it("rejects an otherwise valid typed plan when it invents an action outside the source state", () => {
    const state = registrationState();
    const plan: TypedExecutionPlan = {
      schemaVersion: "typed-execution-plan/v1",
      planId: "plan-invalid",
      generation: 1,
      goal: "VERIFIED_PUBLIC",
      basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
      planType: "REGISTRATION",
      nodes: [{ nodeId: "node-1", kind: "BROWSER_ACTION", actionId: "invented-selector", preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } }],
      edges: [],
      exits: [{ from: "node-1", outcome: "REPLAN", when: ["STATE_STALE"] }],
      limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
    };

    expect(() => validateTypedExecutionPlan(plan, state)).toThrow("PLAN_ACTION_NOT_CURRENT");
  });

  it("uses one bounded model correction for typed ambiguity and never mutates between decisions", async () => {
    const state = ambiguousRegistrationState();
    const valid = aiPlan(state, "submit-registration");
    const calls: Array<{ attempt: number; input: string }> = [];
    const model: PlatformModelPort = {
      generate: async (request) => {
        calls.push({ attempt: request.context.schemaRepairAttempt, input: request.input });
        return {
          value: calls.length === 1 ? aiPlan(state, "invented-action") : valid,
          model: "fixture-model",
          inputTokens: 100,
          outputTokens: 20,
          costUsd: 0.01,
          durationMs: 5,
          schemaRepairs: 0,
        };
      },
    };

    const result = await new ExecutionPlanner(model).plan({ state, planType: "REGISTRATION", modelContext: modelContext() });

    expect(result.source).toBe("AI");
    expect(result.plan).toEqual(valid);
    expect(result.metrics).toEqual({ plannerCalls: 2, schemaRepairs: 1, inputTokens: 200, outputTokens: 40, costUsd: 0.02 });
    expect(calls.map((call) => call.attempt)).toEqual([0, 1]);
    expect(calls[0]!.input).toContain("REGISTRATION_PREFILL_READY");
    expect(calls[0]!.input).toContain('"valueRef":"PASSWORD"');
    expect(calls[0]!.input).toContain("mutationAuthorized\":false");
    expect(calls[1]!.input).toContain("PLAN_ACTION_NOT_CURRENT");
  });

  it("rejects secret-bearing immutable intent material before durable acceptance", async () => {
    const runtime = createInMemoryPlacementFulfillmentRuntime();
    await expect(runtime.intake.materialize(intent({
      idempotencyKey: "secret:example.test",
      targetLink: { ...intent().targetLink, url: "https://target.example/landing?token=super-secret-token-value" },
    }))).rejects.toThrow("PLACEMENT_INTENT_SECRET_DETECTED");
    expect(runtime.snapshot().intents).toEqual([]);
  });

  it("stops after two invalid decisions at the same observation boundary", async () => {
    const state = ambiguousRegistrationState();
    let calls = 0;
    const model: PlatformModelPort = {
      generate: async () => ({
        value: aiPlan(state, `invented-${++calls}`), model: "fixture-model", inputTokens: 1, outputTokens: 1,
        costUsd: 0.001, durationMs: 1, schemaRepairs: 0,
      }),
    };

    await expect(new ExecutionPlanner(model).plan({ state, planType: "REGISTRATION", modelContext: modelContext() }))
      .rejects.toThrow("INVALID_AI_DECISION_BOUNDARY");
    expect(calls).toBe(2);
  });

  it("executes several exact actions from one plan with a fresh observation after every node", async () => {
    const planner = new ExecutionPlanner();
    const initial = registrationState();
    const planned = await planner.plan({ state: initial, planType: "REGISTRATION", modelContext: null });
    let current = initial;
    const readActions: string[] = [];
    const mutationActions: string[] = [];
    const adapter: PageExecutionAdapter = {
      executeReadonly: async ({ action }) => {
        readActions.push(action.actionId);
        current = completed(current, action.controlId!);
        return { outcome: "APPLIED_PROGRESS", pageState: current };
      },
      dispatchMutation: async ({ action }) => {
        mutationActions.push(action.actionId);
        expect(current.controls.filter((control) => control.required).every((control) => control.completion === "SATISFIED")).toBe(true);
        current = verificationState(current);
        return { outcome: "DISPATCH_CONFIRMED", pageState: current, mutationIntentRef: "mutation:registration:1" };
      },
    };

    const result = await new DeterministicExecutor().execute(planned.plan, initial, adapter);

    expect(readActions).toEqual(["fill-email", "fill-username", "fill-password", "fill-confirm"]);
    expect(mutationActions).toEqual(["submit-registration"]);
    expect(result.steps.map((step) => step.outcome)).toEqual([
      "APPLIED_PROGRESS", "APPLIED_PROGRESS", "APPLIED_PROGRESS", "APPLIED_PROGRESS", "DISPATCH_CONFIRMED",
    ]);
    expect(result.observations).toBe(5);
    expect(result.replanRequired).toBe(false);
    expect(result.finalState.stage).toBe("VERIFYING_EMAIL");
  });

  it("invalidates the remaining page plan when an exact current action disappears", async () => {
    const initial = registrationState();
    const planned = await new ExecutionPlanner().plan({ state: initial, planType: "REGISTRATION", modelContext: null });
    const adapter: PageExecutionAdapter = {
      executeReadonly: async ({ action }) => {
        const next = completed(initial, action.controlId!);
        const body: Omit<StructuredPageState, "hashes"> = { ...next, actions: next.actions.filter((candidate) => candidate.actionId !== "fill-username") };
        return { outcome: "APPLIED_PROGRESS", pageState: { ...body, hashes: computeStructuredPageStateHashes(body, null) } };
      },
      dispatchMutation: async () => { throw new Error("must not dispatch"); },
    };

    const result = await new DeterministicExecutor().execute(planned.plan, initial, adapter);

    expect(result.steps).toHaveLength(1);
    expect(result.replanRequired).toBe(true);
    expect(result.replanReason).toBe("PLAN_ACTION_DISAPPEARED");
  });

  it("accepts only fresh anonymous exact-target evidence and compiles a non-routable replayable candidate", () => {
    const verifier = new PublicPlacementVerifier();
    const proof = verifier.verify({
      siteId: "site-1", canonicalOrigin: "https://example.test", publicUrl: "https://example.test/u/fixture",
      targetUrl: "https://target.example/landing", observedHref: "https://target.example/landing", observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      context: { mode: "ANONYMOUS", generation: 3, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
      checkedAt: "2026-08-17T12:10:00.000Z",
    });
    const compiler = new CanonicalTraceCompiler();
    const candidate = compiler.compile({
      fulfillmentRef: "fulfillment-1", domain: "example.test", publicEvidence: proof,
      steps: [
        trace("fill-email", "NON_MUTATING_CONTROL", "EMAIL", "APPLIED_PROGRESS"),
        trace("submit-registration", "REGISTRATION_SUBMIT", null, "DISPATCH_CONFIRMED"),
        trace("submit-verification", "EMAIL_VERIFICATION_SUBMIT", "EMAIL_VERIFICATION_CODE", "DISPATCH_CONFIRMED"),
        trace("submit-login", "LOGIN_SUBMIT", null, "DISPATCH_CONFIRMED"),
        trace("fill-website", "NON_MUTATING_CONTROL", "WEBSITE", "APPLIED_PROGRESS"),
        trace("save-profile", "PLACEMENT_WRITE", null, "DISPATCH_CONFIRMED"),
      ],
    });

    expect(proof).toMatchObject({ status: "VERIFIED_PUBLIC", source: "ANONYMOUS_BROWSER" });
    expect(classifyVerifiedPublicLink(proof.input.observedRel)).toBe("strict_dofollow");
    expect(classifyVerifiedPublicLink(["ugc", "nofollow"])).toBe("public_nofollow");
    expect(candidate).toMatchObject({ status: "CANDIDATE_NOT_ROUTABLE", routability: "UNKNOWN", staticReplay: "PASS" });
    expect(() => verifier.verify({ ...proof.input, context: { ...proof.input.context, initialCookieCount: 1 } })).toThrow("PUBLIC_VERIFIER_CONTEXT_NOT_ANONYMOUS");
    expect(() => verifier.verify({ ...proof.input, observedAnchor: "Different" })).toThrow("PUBLIC_VERIFIER_ANCHOR_MISMATCH");
    expect(() => verifier.verify({ ...proof.input, observedRel: ["unsafe rel"] })).toThrow("PUBLIC_VERIFIER_REL_INVALID");
    expect(verifier.verify({ ...proof.input, expectedAnchor: null, observedAnchor: "https://target.example/landing" })).toMatchObject({
      status: "VERIFIED_PUBLIC",
      input: { expectedAnchor: null, observedAnchor: "https://target.example/landing" },
    });
  });

  describe("public verification target URL contract", () => {
    const publicInput = (overrides: Partial<Parameters<PublicPlacementVerifier["verify"]>[0]> = {}) => ({
      siteId: "site-1", canonicalOrigin: "https://example.test", publicUrl: "https://example.test/u/fixture",
      targetUrl: "https://target.example/landing", observedHref: "https://target.example/landing", observedRel: [] as string[],
      expectedAnchor: "Target" as string | null, observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      context: { mode: "ANONYMOUS" as const, generation: 3, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false as const },
      checkedAt: "2026-08-17T12:10:00.000Z",
      ...overrides,
    });

    it("keeps canonical https target evidence byte-identical", () => {
      const proof = new PublicPlacementVerifier().verify(publicInput());
      expect(proof).toMatchObject({ status: "VERIFIED_PUBLIC", publicUrl: "https://example.test/u/fixture", targetUrl: "https://target.example/landing" });
      // Pinned at the frozen baseline: canonical https evidence must not change identity.
      expect(proof.evidenceHash).toBe("sha256:0874257b68dd763796d76c67ee0bc6fb951302cbd4dc83e5");
      expect(proof.evidenceId).toBe("public-evidence:c637bccc24575d076f946a08150f68eeba884438e4e3e7d8");
    });

    it.each([
      ["bare https origin", "https://target.example", "https://target.example/", "https://target.example/"],
      ["upper-case host", "https://TARGET.example/landing", "https://target.example/landing", "https://target.example/landing"],
      ["explicit default port", "https://target.example:443/landing", "https://target.example/landing", "https://target.example/landing"],
      ["fragment on both sides", "https://target.example/landing#offer", "https://target.example/landing#offer", "https://target.example/landing"],
      ["fragment only on the target", "https://target.example/landing#offer", "https://target.example/landing", "https://target.example/landing"],
    ])("verifies a %s target as its canonical href", (_label, targetUrl, observedHref, canonical) => {
      expect(new PublicPlacementVerifier().verify(publicInput({ targetUrl, observedHref }))).toMatchObject({ status: "VERIFIED_PUBLIC", targetUrl: canonical });
    });

    it("verifies an http target placed and observed as http without upgrading its scheme", () => {
      const verifier = new PublicPlacementVerifier();
      expect(verifier.verify(publicInput({ targetUrl: "http://target.example/landing", observedHref: "http://target.example/landing" })))
        .toMatchObject({ status: "VERIFIED_PUBLIC", targetUrl: "http://target.example/landing" });
      expect(verifier.verify(publicInput({ targetUrl: "http://TARGET.example:80", observedHref: "http://target.example/" })))
        .toMatchObject({ status: "VERIFIED_PUBLIC", targetUrl: "http://target.example/" });
      expect(() => verifier.verify(publicInput({ targetUrl: "http://target.example/landing", observedHref: "https://target.example/landing" })))
        .toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      expect(() => verifier.verify(publicInput({ targetUrl: "https://target.example/landing", observedHref: "http://target.example/landing" })))
        .toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      expect(() => verifier.verify(publicInput({ targetUrl: "http://target.example:443/landing", observedHref: "https://target.example/landing" })))
        .toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
    });

    it("exposes one canonical target comparison for every verification boundary", () => {
      expect(canonicalTargetUrl("https://TARGET.example:443")).toBe("https://target.example/");
      expect(canonicalTargetUrl("http://target.example/landing#offer")).toBe("http://target.example/landing");
      expect(canonicalTargetUrl("https://target.example/landing?b=2&a=1#")).toBe("https://target.example/landing?b=2&a=1");
      expect(sameCanonicalTargetUrl("https://target.example", "https://target.example/")).toBe(true);
      expect(sameCanonicalTargetUrl("https://target.example/landing#offer", "https://target.example/landing")).toBe(true);
      expect(sameCanonicalTargetUrl("http://target.example/landing", "http://TARGET.example:80/landing")).toBe(true);
      expect(sameCanonicalTargetUrl("http://target.example/landing", "https://target.example/landing")).toBe(false);
      expect(sameCanonicalTargetUrl("https://target.example/landing", "https://target.example/landing/")).toBe(false);
      expect(sameCanonicalTargetUrl("https://target.example/landing?a=1", "https://target.example/landing?a=2")).toBe(false);
      expect(sameCanonicalTargetUrl("https://user:secret@target.example/", "https://user:secret@target.example/")).toBe(false);
      expect(sameCanonicalTargetUrl("ftp://target.example/", "ftp://target.example/")).toBe(false);
      expect(sameCanonicalTargetUrl("not a url", "not a url")).toBe(false);
      expect(sameCanonicalTargetUrl(undefined, undefined)).toBe(false);
      expect(() => canonicalTargetUrl("https://user@target.example/", "CODE_ONE")).toThrow(/^CODE_ONE$/u);
      expect(() => canonicalTargetUrl("mailto:owner@target.example")).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
    });

    it("keeps rejecting target, page, origin, credential and anchor mismatches", () => {
      const verifier = new PublicPlacementVerifier();
      const rejected = (overrides: Parameters<typeof publicInput>[0]) => () => verifier.verify(publicInput(overrides));
      expect(rejected({ observedHref: "https://target.example/other" })).toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      expect(rejected({ observedHref: "https://target.example/landing/" })).toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      expect(rejected({ observedHref: "https://target.example/Landing" })).toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      expect(rejected({ observedHref: "https://target.example/landing?ref=1" })).toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      expect(rejected({ targetUrl: "https://target.example/landing?a=1&b=2", observedHref: "https://target.example/landing?b=2&a=1" })).toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      expect(rejected({ observedHref: "https://target.example.evil/landing" })).toThrow(/^PUBLIC_VERIFIER_TARGET_MISMATCH$/u);
      // Scheme mismatch in either direction stays rejected (the exact code is pinned in the http test above).
      expect(rejected({ observedHref: "http://target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_/u);
      expect(rejected({ targetUrl: "http://target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_/u);
      expect(rejected({ publicUrl: "https://other.test/u/fixture" })).toThrow(/^PUBLIC_VERIFIER_ORIGIN_MISMATCH$/u);
      expect(rejected({ publicUrl: "http://example.test/u/fixture" })).toThrow(/^PUBLIC_VERIFIER_PUBLIC_URL$/u);
      expect(rejected({ canonicalOrigin: "http://example.test" })).toThrow(/^PUBLIC_VERIFIER_ORIGIN$/u);
      expect(rejected({ canonicalOrigin: "http://example.test", publicUrl: "http://example.test/u/fixture" })).toThrow(/^PUBLIC_VERIFIER_(PUBLIC_URL|ORIGIN)$/u);
      expect(rejected({ targetUrl: "https://user:secret@target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
      expect(rejected({ targetUrl: "https://user@target.example/landing", observedHref: "https://user@target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
      expect(rejected({ targetUrl: "http://user:secret@target.example/landing", observedHref: "http://user:secret@target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
      expect(rejected({ observedHref: "https://user:secret@target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_OBSERVED_TARGET$/u);
      // The observed href is held to the same scheme, absoluteness and type
      // policy as the target, independently: with a valid target, an invalid
      // observed href is refused as such, never reported as a plain mismatch.
      expect(rejected({ observedHref: "javascript:alert(1)" })).toThrow(/^PUBLIC_VERIFIER_OBSERVED_TARGET$/u);
      expect(rejected({ observedHref: "ftp://target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_OBSERVED_TARGET$/u);
      expect(rejected({ observedHref: "data:text/html,landing" })).toThrow(/^PUBLIC_VERIFIER_OBSERVED_TARGET$/u);
      expect(rejected({ observedHref: "/landing" })).toThrow(/^PUBLIC_VERIFIER_OBSERVED_TARGET$/u);
      expect(rejected({ observedHref: "//target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_OBSERVED_TARGET$/u);
      expect(rejected({ observedHref: undefined as never })).toThrow(/^PUBLIC_VERIFIER_OBSERVED_TARGET$/u);
      expect(rejected({ targetUrl: "ftp://target.example/landing", observedHref: "ftp://target.example/landing" })).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
      expect(rejected({ targetUrl: "javascript:alert(1)", observedHref: "javascript:alert(1)" })).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
      expect(rejected({ targetUrl: "/landing", observedHref: "/landing" })).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
      expect(rejected({ targetUrl: undefined as never })).toThrow(/^PUBLIC_VERIFIER_TARGET$/u);
      expect(rejected({ observedAnchor: "Different" })).toThrow(/^PUBLIC_VERIFIER_ANCHOR_MISMATCH$/u);
    });
  });

  it("compiles a live trace into a strict semantic adapter and replays it without a model", async () => {
    const planner = new ExecutionPlanner();
    const registration = registrationState();
    const login = loginState();
    const placement = placementState();
    const plans = await Promise.all([
      planner.plan({ state: registration, planType: "REGISTRATION", modelContext: null }).then((planned) => ({ sourceState: registration, planned })),
      planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
      planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
    ]);
    const contract = compileVNextSemanticAdapter({ domain: "example.test", candidateRef: "adapter-candidate:one", sourceCandidateRef: "adapter-candidate-draft:origin", publicEvidenceId: "public-evidence:one", plans });
    const replay = planVNextSemanticReplay(contract, login, "LOGIN");

    expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
    expect(contract).toMatchObject({ schemaVersion: "vnext-semantic-adapter/v1", sourceCandidateRef: "adapter-candidate-draft:origin", entrypoints: { register: "https://example.test/register", login: "https://example.test/login", placement: "https://example.test/profile" } });
    expect(replay).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0 }, plan: { planType: "LOGIN" } });
    expect(replay.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual(["fill-login-email", "fill-login-password", "submit-login"]);
    expect(() => planVNextSemanticReplay(contract, ambiguousLoginState(), "LOGIN")).toThrow("ADAPTER_REPLAY_ACTION_AMBIGUOUS");
  });

  it("read compatibility: compiles without emailVerification, to the same contractHash main compiles", async () => {
    // RULINGS.md section 4 (served adapter rows): parse reads the served member, compile does not start emitting it.
    const planner = new ExecutionPlanner();
    const registration = registrationState();
    const login = loginState();
    const placement = placementState();
    const plans = await Promise.all([
      planner.plan({ state: registration, planType: "REGISTRATION", modelContext: null }).then((planned) => ({ sourceState: registration, planned })),
      planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
      planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
    ]);
    const contract = compileVNextSemanticAdapter({ domain: "example.test", candidateRef: "adapter-candidate:one", sourceCandidateRef: "adapter-candidate-draft:origin", publicEvidenceId: "public-evidence:one", plans });

    expect(contract).not.toHaveProperty("emailVerification");
    expect(Object.keys(contract)).toEqual(["schemaVersion", "exactDomain", "accountRoute", "executor", "candidateRef", "sourceCandidateRef", "publicEvidenceId", "entrypoints", "routes", "contractHash"]);
    // Compiled by main (eca05529d7ab) from these same fixtures and inputs.
    expect(contract.contractHash).toBe("sha256:87e88b8c9f4fb3c3ca39d2bd146190d5c495f2fa36cdceced023d1c58334280c");
    expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
  });

  // Served test (platform-placement-fulfillment.test.ts "promotes a candidate whose routes begin with navigation and
  // whose login declares LOGIN_IDENTIFIER"), ported for its ruled half only: the leading REGISTRATION navigation
  // (RULINGS.md section 4). Its LOGIN_IDENTIFIER half (served mergeObservedRouteActions, 41413ee) and its
  // `emailVerification` compile input are not ruled and not ported; see the open-question test below.
  it("promotes a candidate whose registration route begins with navigation", async () => {
    const planner = new ExecutionPlanner();
    const registration = registrationState();
    const login = loginState();
    const placement = placementState();
    const plans = await Promise.all([
      planner.plan({ state: registration, planType: "REGISTRATION", modelContext: null }).then((planned) => ({ sourceState: registration, planned })),
      planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
      planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
    ]);
    const act = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
    const seed = {
      entrypoints: { register: "https://example.test/register", login: "https://example.test/login", placement: "https://example.test/settings" },
      routes: {
        REGISTRATION: [act("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTER"), act("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), act("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), act("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
      },
    };
    const contract = compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: "adapter-candidate:seeded", sourceCandidateRef: "adapter-candidate-draft:seeded", publicEvidenceId: "public-evidence:seeded", plans,
      seed: seed as never,
    });

    expect(contract.routes.REGISTRATION![0]).toMatchObject({ tool: "NAVIGATE", derivedIntent: "NAVIGATION" });
    expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
    expect(contract).not.toHaveProperty("emailVerification");
    expect(planVNextSemanticReplay(contract, login, "LOGIN")).toMatchObject({ source: "DETERMINISTIC" });
    // A route that navigates is still not a route of navigation alone, nor navigation plus half a registration.
    const withRegistration = (REGISTRATION: unknown[]) => () => compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: "adapter-candidate:nav-negative", publicEvidenceId: "public-evidence:nav-negative", plans: plans.slice(1),
      seed: { entrypoints: seed.entrypoints, routes: { REGISTRATION } } as never,
    });
    const nav = act("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTER");
    const email = act("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL");
    const password = act("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD");
    const submit = act("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION");
    expect(withRegistration([nav, email, password, submit])).not.toThrow();
    for (const route of [[nav], [nav, email, password], [nav, submit], [act("NAVIGATE", "EMAIL_VERIFICATION_SUBMIT", null, "NAVIGATION:REGISTER"), email, password, submit]]) {
      expect(withRegistration(route)).toThrow(/^VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID$/u);
    }
    // Lane addition: the same route without the navigation compiles as before (main), unchanged.
    expect(withRegistration([email, password, submit])).not.toThrow();
  });

  // Served test (platform-placement-fulfillment.test.ts "promotes a candidate whose routes begin with navigation and
  // whose login declares LOGIN_IDENTIFIER"), whose LOGIN_IDENTIFIER half is now ruled (DECISIONS-FINAL.md Q7: served
  // mergeObservedRouteActions, 41413ee, ported). R4 fixture adaptation: the served `emailVerification` compile input is
  // not passed (that compile input is ruled not ported), and the contract carries no such member. Ruled lane-test change:
  // this replaces lane C's "OPEN QUESTION (not ruled)" pin; its LOGIN_IDENTIFIER expectation is inverted to the served one.
  it("promotes a candidate whose routes begin with navigation and whose login declares LOGIN_IDENTIFIER", async () => {
    // Found by the mail rehearsal: every candidate with a registration route failed promotion as
    // VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID, on the unchanged original code too. Two causes, both here:
    // completeRegistrationRoute refused the seeded navigation, and the observed EMAIL fill was appended beside
    // the seeded LOGIN_IDENTIFIER, leaving the login route with two identifiers.
    const planner = new ExecutionPlanner();
    const registration = registrationState();
    const login = loginState();
    const placement = placementState();
    const plans = await Promise.all([
      planner.plan({ state: registration, planType: "REGISTRATION", modelContext: null }).then((planned) => ({ sourceState: registration, planned })),
      planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
      planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
    ]);
    const act = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
    const seed = {
      entrypoints: { register: "https://example.test/register", login: "https://example.test/login", placement: "https://example.test/settings" },
      routes: {
        REGISTRATION: [act("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTER"), act("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), act("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), act("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
        LOGIN: [act("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN"), act("FILL", "NON_MUTATING_CONTROL", "LOGIN_IDENTIFIER", "FIELD:LOGIN_IDENTIFIER"), act("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), act("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
      },
    };
    const contract = compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: "adapter-candidate:seeded", sourceCandidateRef: "adapter-candidate-draft:seeded", publicEvidenceId: "public-evidence:seeded", plans,
      seed: seed as never,
    });

    expect(contract.routes.REGISTRATION![0]).toMatchObject({ tool: "NAVIGATE", derivedIntent: "NAVIGATION" });
    const identifiers = contract.routes.LOGIN!.filter((action) => action.tool === "FILL" && ["EMAIL", "USERNAME", "LOGIN_IDENTIFIER"].includes(String(action.valueRef)));
    expect(identifiers.map((action) => action.valueRef)).toEqual(["LOGIN_IDENTIFIER"]);
    // Replay still finds the observed identifier through the same equivalence.
    expect(planVNextSemanticReplay(contract, login, "LOGIN")).toMatchObject({ source: "DETERMINISTIC" });
    // R4 adaptation (no emailVerification compile input): the compiled contract carries no member and re-parses unchanged.
    expect(contract).not.toHaveProperty("emailVerification");
    expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
    // A route that navigates is still not a route of navigation alone, nor navigation plus half a registration.
    const withRegistration = (REGISTRATION: unknown[]) => () => compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: "adapter-candidate:nav-negative", publicEvidenceId: "public-evidence:nav-negative", plans: plans.slice(1),
      seed: { entrypoints: seed.entrypoints, routes: { REGISTRATION } } as never,
    });
    const nav = act("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTER");
    const email = act("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL");
    const password = act("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD");
    const submit = act("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION");
    expect(withRegistration([nav, email, password, submit])).not.toThrow();
    for (const route of [[nav], [nav, email, password], [nav, submit], [act("NAVIGATE", "EMAIL_VERIFICATION_SUBMIT", null, "NAVIGATION:REGISTER"), email, password, submit]]) {
      expect(withRegistration(route)).toThrow(/^VNEXT_ADAPTER_COMPILED_CONTRACT_INVALID$/u);
    }

    // Lane C's former pin, ruled (Q7): with only LOGIN and PLACEMENT recorded, a seeded EMAIL login compiles as on main,
    // and a seeded LOGIN_IDENTIFIER beside the observed EMAIL fill now compiles too (main refused it: two identifiers).
    const seedLogin = (identifier: string) => ({ entrypoints: { login: "https://example.test/login", placement: "https://example.test/settings" }, routes: {
      LOGIN: [act("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN"), act("FILL", "NON_MUTATING_CONTROL", identifier, `FIELD:${identifier}`), act("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), act("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
    } });
    const compile = (identifier: string) => () => compileVNextSemanticAdapter({ domain: "example.test", candidateRef: "adapter-candidate:login-identifier", publicEvidenceId: "public-evidence:login-identifier", plans: plans.slice(1), seed: seedLogin(identifier) as never });

    expect(compile("EMAIL")).not.toThrow();
    expect(compile("LOGIN_IDENTIFIER")).not.toThrow();
    const ruled = compile("LOGIN_IDENTIFIER")();
    expect(ruled.routes.LOGIN!.filter((action) => action.tool === "FILL" && ["EMAIL", "USERNAME", "LOGIN_IDENTIFIER"].includes(String(action.valueRef))).map((action) => action.valueRef)).toEqual(["LOGIN_IDENTIFIER"]);
    expect(planVNextSemanticReplay(ruled, login, "LOGIN")).toMatchObject({ source: "DETERMINISTIC" });
  });

  it("compiles an accountless success into a placement-only exact adapter", async () => {
    const placement = placementState();
    const planner = new ExecutionPlanner();
    const planned = await planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null });
    const proof = new PublicPlacementVerifier().verify({
      siteId: "site-1", canonicalOrigin: "https://example.test", publicUrl: "https://example.test/public/accountless",
      targetUrl: "https://target.example/landing", observedHref: "https://target.example/landing", observedRel: [],
      expectedAnchor: null, observedAnchor: "https://target.example/landing", httpStatus: 200, robotsIndexable: true,
      context: { mode: "ANONYMOUS", generation: 3, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
      checkedAt: "2026-08-22T12:00:00.000Z",
    });
    const traceCandidate = new CanonicalTraceCompiler().compile({
      fulfillmentRef: "fulfillment-accountless", domain: "example.test", accountRoute: "ACCOUNTLESS", publicEvidence: proof,
      steps: [
        trace("fill-website", "NON_MUTATING_CONTROL", "WEBSITE", "APPLIED_PROGRESS"),
        trace("publish", "PLACEMENT_WRITE", null, "DISPATCH_CONFIRMED"),
      ],
    });
    const contract = compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: traceCandidate.candidateRef, publicEvidenceId: proof.evidenceId,
      accountRoute: "ACCOUNTLESS", plans: [{ sourceState: placement, planned }],
    });

    expect(traceCandidate.contract.accountRoute).toBe("ACCOUNTLESS");
    expect(contract).toMatchObject({ accountRoute: "ACCOUNTLESS", entrypoints: { placement: "https://example.test/profile" } });
    expect(contract.entrypoints).not.toHaveProperty("login");
    expect(planVNextSemanticReplay(contract, placement, "PLACEMENT")).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0 } });
    expect(() => new CanonicalTraceCompiler().compile({
      fulfillmentRef: "fulfillment-accountless-invalid", domain: "example.test", accountRoute: "ACCOUNTLESS", publicEvidence: proof,
      steps: [trace("submit-login", "LOGIN_SUBMIT", null, "DISPATCH_CONFIRMED"), trace("fill-website", "NON_MUTATING_CONTROL", "WEBSITE", "APPLIED_PROGRESS"), trace("publish", "PLACEMENT_WRITE", null, "DISPATCH_CONFIRMED")],
    })).toThrow("TRACE_STATIC_REPLAY_FAILED");
  });

  it("compiles a typed API trace with registration proof and no fake login mutation", () => {
    const proof = new PublicPlacementVerifier().verify({
      siteId: "site-1", canonicalOrigin: "https://example.test", publicUrl: "https://example.test/typed",
      targetUrl: "https://target.example/landing", observedHref: "https://target.example/landing", observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      context: { mode: "ANONYMOUS", generation: 6, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
      checkedAt: "2026-08-22T12:00:00.000Z",
    });
    const executor = { kind: "TYPED_API" as const, contract: typedApiContractFixture() };
    const candidate = new CanonicalTraceCompiler().compile({
      fulfillmentRef: "fulfillment-typed-api", domain: "example.test", accountRoute: "ACCOUNT_REQUIRED", executor, publicEvidence: proof,
      steps: [
        trace("typed-register", "REGISTRATION_SUBMIT", null, "DISPATCH_CONFIRMED"),
        trace("typed-target", "NON_MUTATING_CONTROL", "WEBSITE", "APPLIED_PROGRESS"),
        trace("typed-place", "PLACEMENT_WRITE", null, "DISPATCH_CONFIRMED"),
      ],
    });

    expect(candidate.contract.executor).toEqual({ kind: "TYPED_API", contractHash: executor.contract.contractHash });
    expect(() => new CanonicalTraceCompiler().compile({
      fulfillmentRef: "fulfillment-typed-api-invalid", domain: "example.test", accountRoute: "ACCOUNT_REQUIRED", executor, publicEvidence: proof,
      steps: [trace("typed-target", "NON_MUTATING_CONTROL", "WEBSITE", "APPLIED_PROGRESS"), trace("typed-place", "PLACEMENT_WRITE", null, "DISPATCH_CONFIRMED")],
    })).toThrow("TRACE_ACCOUNT_LINEAGE_INVALID");
  });

  it("accepts a clean typed API account proof without inventing a registration mutation", () => {
    const proof = new PublicPlacementVerifier().verify({
      siteId: "site-1", canonicalOrigin: "https://example.test", publicUrl: "https://example.test/typed-existing",
      targetUrl: "https://target.example/landing", observedHref: "https://target.example/landing", observedRel: [],
      expectedAnchor: "Target", observedAnchor: "Target", httpStatus: 200, robotsIndexable: true,
      context: { mode: "ANONYMOUS", generation: 6, initialCookieCount: 0, initialStorageEntryCount: 0, authStateLoaded: false },
      checkedAt: "2026-08-22T12:00:00.000Z",
    });
    const hash = `sha256:${"a".repeat(64)}` as const;
    const candidate = new CanonicalTraceCompiler().compile({
      fulfillmentRef: "fulfillment-typed-api-existing", domain: "example.test", accountRoute: "ACCOUNT_REQUIRED",
      executor: { kind: "TYPED_API", contract: typedApiContractFixture() }, publicEvidence: proof,
      steps: [
        {
          sequence: 0, actionId: "typed-account-proof", semanticFamily: "TYPED_API:ACCOUNT_PROOF",
          derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, outcome: "TERMINAL_EVIDENCE",
          sourceSemanticStateHash: hash, resultSemanticStateHash: hash, mutationIntentRef: null,
        },
        trace("typed-target", "NON_MUTATING_CONTROL", "WEBSITE", "APPLIED_PROGRESS"),
        trace("typed-place", "PLACEMENT_WRITE", null, "DISPATCH_CONFIRMED"),
      ],
    });

    expect(candidate.contract.steps[0]).toMatchObject({ semanticFamily: "TYPED_API:ACCOUNT_PROOF", derivedIntent: "NON_MUTATING_CONTROL" });
  });

  it("seeds an exact typed API adapter with the validated registration route while replaying the observed placement route", async () => {
    const executor = typedApiContractFixture();
    const placement = placementState();
    const planned = await new ExecutionPlanner().plan({ state: placement, planType: "PLACEMENT", modelContext: null });
    const placementRoute = placement.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily }));
    const registrationRoute = [{ tool: "CLICK" as const, derivedIntent: "REGISTRATION_SUBMIT" as const, valueRef: null, semanticFamily: "TYPED_API:REGISTRATION" }];
    const contract = compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: "adapter-candidate:typed-existing", publicEvidenceId: "public-evidence:typed-existing",
      accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "TYPED_API", contract: executor },
      plans: [{ sourceState: placement, planned }],
      seed: {
        entrypoints: {
          register: `${executor.apiOrigin}${executor.operations.registration.path}`,
          placement: `${executor.apiOrigin}${executor.operations.placement.path}`,
        },
        routes: { REGISTRATION: registrationRoute, PLACEMENT: placementRoute },
      },
    });

    expect(parseVNextSemanticAdapter(contract)).toEqual(contract);
    expect(contract.routes.REGISTRATION).toEqual(registrationRoute);
    expect(contract.routes.PLACEMENT).toEqual(placementRoute);
  });

  it("never admits a registration submit while the one submit is pending, even with a forged action", async () => {
    // The refusal happens before any database access, so the collaborators are never touched.
    const authority = new PlatformFulfillmentMutationAuthority({} as never, {} as never, {} as never);
    const pending = pendingSubmitRegistrationState();
    await expect(authority.admit({ workRef: "work-pending", workerId: "worker-1", selectedActionId: "submit-registration", pageState: pending }))
      .rejects.toThrow("FULFILLMENT_MUTATION_ACTION_INVALID");

    // A state that claims a submit action on the disabled control still fails the strict capability.
    const forgedBody: Omit<StructuredPageState, "hashes"> = {
      ...pending,
      actions: [...pending.actions, { ...registrationState().actions.find((action) => action.derivedIntent === "REGISTRATION_SUBMIT")! }],
    };
    const forged = { ...forgedBody, hashes: computeStructuredPageStateHashes(forgedBody, null) };
    await expect(authority.admit({ workRef: "work-pending", workerId: "worker-1", selectedActionId: "submit-registration", pageState: forged }))
      .rejects.toThrow("REGISTRATION_SUBMIT_NOT_UNIQUE");
  });

  it("replays an authority-bound pre-live candidate through the same deterministic planner", async () => {
    const planner = new ExecutionPlanner();
    const login = loginState();
    const placement = placementState();
    const compiled = compileVNextSemanticAdapter({
      domain: "example.test",
      candidateRef: "adapter-candidate:one-shot",
      publicEvidenceId: "public-evidence:not-yet-routable",
      plans: await Promise.all([
        planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
        planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
      ]),
    });
    const candidate = {
      exactDomain: compiled.exactDomain,
      candidateRef: "vnext-candidate-draft:one-shot",
      candidateHash: `sha256:${"a".repeat(64)}`,
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: compiled.entrypoints,
      routes: compiled.routes,
    } as const;

    const replay = planVNextCandidateSemanticReplay(candidate, login, "LOGIN");
    const plannerReplay = await planner.plan({ state: login, planType: "LOGIN", candidateReplayContract: candidate, modelContext: null });

    expect(replay).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0 }, plan: { planType: "LOGIN" } });
    expect(plannerReplay).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0, costUsd: 0 }, plan: { planType: "LOGIN" } });
    expect(replay.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual([
      "fill-login-email", "fill-login-password", "submit-login",
    ]);
    expect(() => planVNextCandidateSemanticReplay({ ...candidate, candidateHash: "sha256:invalid" }, login, "LOGIN"))
      .toThrow("CANDIDATE_REPLAY_CONTRACT_INVALID");
    expect(() => planVNextCandidateSemanticReplay(candidate, ambiguousLoginState(), "LOGIN"))
      .toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");

    const safeNavigation = landingState([["open-editor", "/editor", "Create"]]);
    const model = { generate: vi.fn() };
    const goalReplay = await new ExecutionPlanner(model).plan({
      state: safeNavigation,
      planType: "GOAL",
      candidateReplayContract: candidate,
      modelContext: modelContext(),
    });
    expect(goalReplay).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0, costUsd: 0 } });
    expect(goalReplay.plan.nodes).toEqual([expect.objectContaining({ actionId: "open-editor" })]);
    expect(model.generate).not.toHaveBeenCalled();

    await expect(new ExecutionPlanner(model).plan({
      state: landingState([
        ["editor-one", "/editor/one", "Create one"],
        ["editor-two", "/editor/two", "Create two"],
      ]),
      planType: "GOAL",
      candidateReplayContract: candidate,
      modelContext: modelContext(),
    })).rejects.toThrow("CANDIDATE_REPLAY_SAFE_NAVIGATION_AMBIGUOUS");
    expect(model.generate).not.toHaveBeenCalled();

    const planning = new PlatformFulfillmentPlanningService({ generate: vi.fn() });
    await expect(planning.plan({
      state: landingState([
        ["editor-one", "/editor/one", "Create one"],
        ["editor-two", "/editor/two", "Create two"],
      ]),
      planType: "GOAL", candidateReplayContract: candidate,
      runId: "run-candidate-goal", workRef: "work-candidate-goal", fulfillmentRef: "fulfillment-candidate-goal", cohortId: "cohort-candidate",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: .26, cohortBudgetUsd: .26, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "candidate-replay-safe-navigation-ambiguous",
    });
    await expect(planning.plan({
      state: ambiguousLoginState(), planType: "LOGIN", candidateReplayContract: candidate,
      runId: "run-candidate", workRef: "work-candidate", fulfillmentRef: "fulfillment-candidate", cohortId: "cohort-candidate",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: .26, cohortBudgetUsd: .26, ordinal: 1,
    })).resolves.toEqual({
      state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "candidate-replay-action-ambiguous",
    });

    const approval = { revokedAt: null, contractHash: compiled.contractHash, candidateRef: compiled.candidateRef, publicEvidenceId: compiled.publicEvidenceId, domain: compiled.exactDomain };
    const knownAttempt = {
      route: "KNOWN", domain: "example.test", adapterVersionId: "version-1",
      adapterVersion: {
        id: "version-1", adapterId: "adapter-1", contract: compiled,
        adapter: { id: "adapter-1", type: "exact", status: "production" },
        bindings: [{ domain: "example.test", adapterId: "adapter-1", adapterVersionId: "version-1" }],
        vnextApproval: approval,
      },
    };
    expect(() => assertKnownReplayCurrentBinding(knownAttempt)).not.toThrow();
    expect(() => assertKnownReplayCurrentBinding({ ...knownAttempt, adapterVersion: { ...knownAttempt.adapterVersion, vnextApproval: { ...approval, revokedAt: new Date() } } }))
      .toThrow("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
    expect(() => assertKnownReplayCurrentBinding({
      ...knownAttempt,
      blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
      adapterVersion: { ...knownAttempt.adapterVersion, contract: { schemaVersion: "vnext-semantic-adapter/v1", corrupted: true } },
    })).toThrow("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
  });

  it("keeps semantic authority stable across volatile control fingerprints while preserving navigation identity", () => {
    const approved = { tool: "CLICK" as const, derivedIntent: "LOGIN_SUBMIT" as const, valueRef: null, semanticFamily: `CLICK:BUTTON:sha256:${"a".repeat(64)}` };
    const observed = { ...approved, semanticFamily: "COMMIT:LOGIN" };
    const wrong = { ...observed, derivedIntent: "PLACEMENT_WRITE" as const };

    expect(vNextSemanticActionAuthorityKey(approved)).toBe(vNextSemanticActionAuthorityKey(observed));
    expect(vNextSemanticActionAuthorityKey(approved)).not.toBe(vNextSemanticActionAuthorityKey(wrong));
    expect(vNextSemanticActionAuthorityKey({ tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:CHECKBOX:sha256:${"c".repeat(64)}` }))
      .toBe(vNextSemanticActionAuthorityKey({ tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: `CHECK:REQUIRED:sha256:${"d".repeat(64)}` }));
    expect(vNextSemanticActionAuthorityKey({ tool: "NAVIGATE", derivedIntent: "NAVIGATION", valueRef: null, semanticFamily: "NAVIGATION:LOGIN" }))
      .not.toBe(vNextSemanticActionAuthorityKey({ tool: "NAVIGATE", derivedIntent: "NAVIGATION", valueRef: null, semanticFamily: "NAVIGATION:ROOT" }));
    expect(vNextSemanticRouteContainsPlan([
      { tool: "NAVIGATE", derivedIntent: "NAVIGATION", valueRef: null, semanticFamily: "NAVIGATION:LOGIN" },
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FILL:EMAIL" },
      approved,
    ], [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: `FILL:EMAIL:sha256:${"b".repeat(64)}` },
      observed,
    ])).toBe(true);
    expect(vNextSemanticRouteContainsPlan([
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "FILL:LOGIN_IDENTIFIER" },
      approved,
    ], [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "USERNAME", semanticFamily: "FILL:USERNAME:current" },
      observed,
    ])).toBe(true);
    expect(vNextSemanticRouteContainsPlan([
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FILL:EMAIL" },
      approved,
    ], [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "USERNAME", semanticFamily: "FILL:USERNAME:current" },
      observed,
    ])).toBe(false);
  });

  it("replays one generic login identifier onto one concrete username field", () => {
    const state = usernameLoginState();
    const route = state.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({
      tool, derivedIntent, valueRef: valueRef === "USERNAME" ? "LOGIN_IDENTIFIER" as const : valueRef, semanticFamily,
    }));
    const candidate = {
      exactDomain: "example.test",
      candidateRef: "vnext-candidate-draft:generic-login",
      candidateHash: `sha256:${"c".repeat(64)}`,
      planningMode: "STAGED" as const,
      accountRoute: "ACCOUNT_REQUIRED" as const,
      entrypoints: { login: "https://example.test/login" },
      routes: { LOGIN: route },
    };

    expect(planVNextCandidateSemanticReplay(candidate, state, "LOGIN").plan.nodes.map((node) =>
      node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual([
      "fill-login-username", "fill-login-password", "submit-login",
    ]);
    expect(() => planVNextCandidateSemanticReplay(candidate, duplicateUsernameLoginState(), "LOGIN"))
      .toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
  });

  // Compatibility contract changed by decision (D-a): a route CHECK step that names its checkbox by
  // label hash never takes a different box when its label drifted, not even the only one. It abstains, and a plan that
  // would reach the submit fails. Availability cost: a site that renames its consent label needs a corrected candidate.
  it("a drifted registration checkbox step abstains: with one or two boxes the plan fails before the submit (no box stands in)", () => {
    const withChecks = (count: number) => {
      const state = registrationState();
      const surfaceId = state.surfaces[0]!.surfaceId;
      const evidenceRef = state.evidence[0]!.ref;
      const controls = Array.from({ length: count }, (_, index) => ({
        ...control(`consent-${index + 1}`, "UNKNOWN", "CHECKBOX", ["CHECK"]), surfaceId,
      }));
      const actions = controls.map((item, index) => ({
        ...action(`check-consent-${index + 1}`, "CHECK", item.controlId, null, "NON_MUTATING_CONTROL"),
        semanticFamily: `CHECK:REQUIRED:sha256:${String(index + 1).repeat(64)}`,
        evidenceRefs: [evidenceRef],
      }));
      const body: Omit<StructuredPageState, "hashes"> = {
        ...state,
        controls: [...state.controls, ...controls],
        actions: [...state.actions.slice(0, -1), ...actions, state.actions.at(-1)!],
      };
      return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    };
    const one = withChecks(1);
    const route = one.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({
      tool, derivedIntent, valueRef,
      semanticFamily: tool === "CHECK" ? `CHECK:CHECKBOX:sha256:${"a".repeat(64)}` : semanticFamily,
    }));
    const candidate = {
      exactDomain: "example.test", candidateRef: "vnext-candidate-draft:checkbox", candidateHash: `sha256:${"b".repeat(64)}`,
      accountRoute: "ACCOUNT_REQUIRED" as const, entrypoints: { register: "https://example.test/register" }, routes: { REGISTRATION: route },
    };

    expect(() => planVNextCandidateSemanticReplay(candidate, one, "REGISTRATION")).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
    expect(() => planVNextCandidateSemanticReplay(candidate, withChecks(2), "REGISTRATION")).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  });

  it("N1-bis: a named CHECK step on its second pass is satisfied by its one checked box; with no box at all the plan fails before the submit", () => {
    const base = registrationState();
    const surfaceId = base.surfaces[0]!.surfaceId;
    const labelHash = `sha256:${"1".repeat(64)}`;
    const build = (box: "CHECKED" | "NONE") => {
      const { hashes: _hashes, ...body } = base;
      const controls = box === "NONE" ? body.controls : [...body.controls, { ...control("consent-1", "UNKNOWN", "CHECKBOX", ["CHECK"]), surfaceId, labelHash: labelHash as never, completion: "CHECKED" as const }];
      const next: Omit<StructuredPageState, "hashes"> = { ...body, controls };
      return { ...next, hashes: computeStructuredPageStateHashes(next, null) } as StructuredPageState;
    };
    const route = [
      ...base.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })),
      { tool: "CHECK" as const, derivedIntent: "NON_MUTATING_CONTROL" as const, valueRef: null, semanticFamily: `CHECK:REQUIRED:${labelHash}` },
    ];
    const candidate = {
      exactDomain: "example.test", candidateRef: "vnext-candidate-draft:named-check", candidateHash: `sha256:${"b".repeat(64)}`,
      accountRoute: "ACCOUNT_REQUIRED" as const, entrypoints: { register: "https://example.test/register" }, routes: { REGISTRATION: route },
    };
    const checked = build("CHECKED");
    const nodes = planVNextCandidateSemanticReplay(candidate, checked, "REGISTRATION").plan.nodes;
    expect(nodes.some((node) => node.kind === "BROWSER_ACTION" && checked.actions.find((action) => action.actionId === node.actionId)?.derivedIntent === "REGISTRATION_SUBMIT")).toBe(true);
    expect(() => planVNextCandidateSemanticReplay(candidate, build("NONE"), "REGISTRATION")).toThrow("CANDIDATE_REPLAY_NAMED_CHECK_UNMATCHED");
  });

  // Canary 2026-09-27 (socialb.example): the register page's one native submit is disabled until the required fields are
  // filled, so it has no action yet. A STAGED candidate's REGISTRATION replay used to require that submit before any
  // fill and stopped with CANDIDATE_REPLAY_ROUTE_MISMATCH; nothing could ever enable it.
  it("replays only the fills of a declared registration route while its one submit is pending, then the full route", async () => {
    const full = registrationState();
    const pending = pendingSubmitRegistrationState();
    const route = full.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily }));
    const staged = {
      exactDomain: full.site.canonicalHost,
      candidateRef: "vnext-candidate-draft:pending-submit",
      candidateHash: `sha256:${"e".repeat(64)}`,
      planningMode: "STAGED",
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: { register: `https://${full.site.canonicalHost}/register` },
      routes: { REGISTRATION: route },
    } as const;
    const model = { generate: vi.fn() };

    // No submit before authority: nothing is clickable and the strict capability, which admission requires, refuses.
    expect(pending.actions.some((action) => action.derivedIntent === "REGISTRATION_SUBMIT")).toBe(false);
    expect(inspectCurrentRegistrationCapability(pending)).toEqual({ ready: false, code: "REGISTRATION_SUBMIT_NOT_UNIQUE" });
    expect(inspectCurrentRegistrationPrefillCapability(pending)).toMatchObject({ ready: true, contract: { commitMode: "PENDING_SUBMIT", submitActionId: null } });

    const fillStage = await new ExecutionPlanner(model).plan({ state: pending, planType: "REGISTRATION", candidateReplayContract: staged, modelContext: modelContext() });
    expect(fillStage).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0, costUsd: 0 } });
    expect(fillStage.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual(["fill-email", "fill-username", "fill-password", "fill-confirm"]);
    expect(fillStage.plan.exits).toEqual([expect.objectContaining({ outcome: "REPLAN" })]);

    const submitStage = await new ExecutionPlanner(model).plan({ state: full, planType: "REGISTRATION", candidateReplayContract: staged, modelContext: modelContext() });
    expect(submitStage.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toContain("submit-registration");
    expect(submitStage.plan.exits).toEqual([expect.objectContaining({ outcome: "BOUNDARY_REACHED" })]);
    expect(model.generate).not.toHaveBeenCalled();

    // Without the route declaring a submit, or without a pending submit on the page, the refusal is unchanged.
    const fillsOnlyRoute = { ...staged, routes: { REGISTRATION: route.filter((step) => step.derivedIntent !== "REGISTRATION_SUBMIT") } };
    await expect(new ExecutionPlanner(model).plan({ state: pending, planType: "REGISTRATION", candidateReplayContract: fillsOnlyRoute, modelContext: modelContext() }))
      .rejects.toThrow("CANDIDATE_REPLAY_ROUTE_MISMATCH");
    await expect(new ExecutionPlanner(model).plan({ state: withoutPendingSubmit(pending), planType: "REGISTRATION", candidateReplayContract: staged, modelContext: modelContext() }))
      .rejects.toThrow("CANDIDATE_REPLAY_ROUTE_MISMATCH");

    // The fill stage and the later full registration compile to one adapter; the full plan is still checked strictly.
    const login = loginState();
    const placement = placementState();
    const planner = new ExecutionPlanner();
    const compiled = compileVNextSemanticAdapter({
      domain: full.site.canonicalHost,
      candidateRef: "adapter-candidate:pending-submit",
      publicEvidenceId: "public-evidence:pending-submit",
      plans: [
        { sourceState: pending, planned: fillStage },
        { sourceState: full, planned: submitStage },
        await planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
        await planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
      ],
    });
    expect(compiled.routes.REGISTRATION?.map((step) => step.derivedIntent)).toContain("REGISTRATION_SUBMIT");

    // Resource binding plans the pending form, naming its control rather than a submit action.
    const prefill = { ...pending, progress: { ...pending.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" as const } };
    const boundary = registrationPlanFromCurrentState({ ...prefill, hashes: computeStructuredPageStateHashes(prefill, null) }, full.site.canonicalHost);
    expect(boundary.registrationSurface.submit.name).toBe("submit");
    expect(boundary.mutationBoundary).toMatchObject({ maxRegistrationSubmissions: 1, retries: 0 });
  });

  it("skips current-page navigation, coalesces equivalent targets, and rejects different registration targets", () => {
    const withRegistrationRoutes = (paths: string[], currentPath = "/register") => {
      const state = registrationState();
      const evidenceRef = state.evidence[0]!.ref;
      const navigationActions: StructuredPageState["actions"] = paths.map((path, index) => ({
        actionId: `open-registration-${index + 1}`,
        tool: "NAVIGATE",
        controlId: null,
        navigationRef: evidenceRef,
        navigation: {
          semanticLabel: toSafeAccessibleName(`Register ${index + 1}`)!,
          path,
          pathClass: "REGISTER",
          sameOrigin: true,
        },
        valueRef: null,
        semanticFamily: "NAVIGATION:REGISTER",
        derivedIntent: "NAVIGATION",
        evidenceRefs: [evidenceRef],
      }));
      const body: Omit<StructuredPageState, "hashes"> = {
        ...state,
        site: { ...state.site, location: { ...state.site.location, path: currentPath, pathClass: currentPath === "/" ? "ROOT" : "REGISTER" } },
        actions: [...navigationActions, ...state.actions],
      };
      return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
    };
    const equivalent = withRegistrationRoutes(["/register", "/register"]);
    const candidate = {
      exactDomain: "example.test",
      candidateRef: "vnext-candidate-draft:duplicate-navigation",
      candidateHash: `sha256:${"d".repeat(64)}`,
      accountRoute: "ACCOUNT_REQUIRED" as const,
      entrypoints: { register: "https://example.test/register" },
      routes: {
        REGISTRATION: equivalent.actions
          .filter((action, index) => index !== 1)
          .map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })),
      },
    };

    expect(planVNextCandidateSemanticReplay(candidate, equivalent, "REGISTRATION").plan.nodes[0])
      .toMatchObject({ actionId: "fill-email" });
    expect(planVNextCandidateSemanticReplay(candidate, withRegistrationRoutes(["/register", "/register"], "/"), "REGISTRATION").plan.nodes[0])
      .toMatchObject({ actionId: "open-registration-1" });
    expect(() => planVNextCandidateSemanticReplay(candidate, withRegistrationRoutes(["/register", "/signup"], "/"), "REGISTRATION"))
      .toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
    expect(() => planVNextCandidateSemanticReplay(candidate, withRegistrationRoutes(["/register", "/signup"]), "REGISTRATION"))
      .toThrow("CANDIDATE_REPLAY_ACTION_AMBIGUOUS");
  });

  it("replays the approved registration prefill while CAPTCHA is the only surface blocker", () => {
    const approved = registrationState();
    const evidenceRef = approved.evidence[0]!.ref;
    const { hashes: _hashes, ...approvedBody } = approved;
    const blockedBody: Omit<StructuredPageState, "hashes"> = {
      ...approvedBody,
      surfaces: approved.surfaces.map((surface) => ({ ...surface, blockers: ["CAPTCHA" as const] })),
      blockers: [{ code: "CAPTCHA", scope: "PAGE", evidenceRefs: [evidenceRef] }],
    };
    const blocked = { ...blockedBody, hashes: computeStructuredPageStateHashes(blockedBody, approved.hashes.familyFingerprint) };
    const candidate = {
      exactDomain: "example.test",
      candidateRef: "vnext-candidate-draft:captcha-prefill",
      candidateHash: `sha256:${"c".repeat(64)}`,
      accountRoute: "ACCOUNT_REQUIRED" as const,
      entrypoints: { register: "https://example.test/register" },
      routes: {
        REGISTRATION: approved.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily })),
      },
    };

    expect(planVNextCandidateSemanticReplay(candidate, blocked, "REGISTRATION")).toMatchObject({
      source: "DETERMINISTIC",
      metrics: { plannerCalls: 0 },
      plan: {
        nodes: [
          expect.objectContaining({ actionId: "fill-email" }),
          expect.objectContaining({ actionId: "fill-username" }),
          expect.objectContaining({ actionId: "fill-password" }),
          expect.objectContaining({ actionId: "fill-confirm" }),
          expect.objectContaining({ actionId: "submit-registration" }),
        ],
      },
    });
  });

  it("compiles one exact route when fresh browser fingerprints differ from the approved candidate", async () => {
    const planner = new ExecutionPlanner();
    const login = loginState();
    const placement = placementState();
    const approvedLogin = login.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({
      tool, derivedIntent, valueRef,
      semanticFamily: derivedIntent === "LOGIN_SUBMIT" ? `CLICK:BUTTON:sha256:${"a".repeat(64)}` : `${semanticFamily}:approved`,
    }));
    const exact = compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: "adapter-candidate:fingerprint-drift", publicEvidenceId: "public-evidence:fingerprint-drift",
      plans: await Promise.all([
        planner.plan({ state: login, planType: "LOGIN", modelContext: null }).then((planned) => ({ sourceState: login, planned })),
        planner.plan({ state: placement, planType: "PLACEMENT", modelContext: null }).then((planned) => ({ sourceState: placement, planned })),
      ]),
      seed: { entrypoints: { login: "https://example.test/login" }, routes: { LOGIN: approvedLogin } },
    });

    expect(parseVNextSemanticAdapter(exact)).toEqual(exact);
    expect(exact.routes.LOGIN).toEqual(approvedLogin);
  });

  it("learns missing candidate stages from fresh states and compiles the successful trace", async () => {
    const registration = registrationState();
    const login = loginState();
    const placement = placementState();
    const registrationRoute = registration.actions.map(({ tool, derivedIntent, valueRef, semanticFamily }) => ({ tool, derivedIntent, valueRef, semanticFamily }));
    const candidate = {
      exactDomain: "example.test",
      candidateRef: "vnext-candidate-draft:staged",
      candidateHash: `sha256:${"b".repeat(64)}`,
      planningMode: "STAGED",
      accountRoute: "ACCOUNT_REQUIRED",
      entrypoints: { register: "https://example.test/register" },
      routes: { REGISTRATION: registrationRoute },
    } as const;
    const model = { generate: vi.fn(async () => ({
      value: { kind: "ACTIONS", actionIds: ["fill-login-email", "fill-login-password", "submit-login"] },
      model: "fixture-model", inputTokens: 20, outputTokens: 8, costUsd: .002, durationMs: 2, schemaRepairs: 0,
    })) };
    const planner = new ExecutionPlanner(model);

    const learnedLogin = await planner.plan({ state: ambiguousLoginState(), planType: "LOGIN", candidateReplayContract: candidate, modelContext: modelContext() });
    const learnedPlacement = await planner.plan({ state: placement, planType: "PLACEMENT", candidateReplayContract: candidate, modelContext: modelContext() });

    expect(learnedLogin).toMatchObject({ source: "AI", metrics: { plannerCalls: 1 }, plan: { planType: "LOGIN" } });
    expect(learnedPlacement).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0 }, plan: { planType: "PLACEMENT" } });
    const deterministicLogin = await planner.plan({ state: login, planType: "LOGIN", candidateReplayContract: candidate, modelContext: modelContext() });
    const exact = compileVNextSemanticAdapter({
      domain: "example.test", candidateRef: "adapter-candidate:staged", sourceCandidateRef: candidate.candidateRef,
      publicEvidenceId: "public-evidence:staged", accountRoute: "ACCOUNT_REQUIRED",
      plans: [{ sourceState: login, planned: deterministicLogin }, { sourceState: placement, planned: learnedPlacement }],
      seed: { entrypoints: candidate.entrypoints, routes: candidate.routes },
    });
    expect(parseVNextSemanticAdapter(exact)).toEqual(exact);
    expect(exact.routes).toMatchObject({ REGISTRATION: registrationRoute, LOGIN: expect.any(Array), PLACEMENT: expect.any(Array) });
    const knownReplay = await planner.plan({ state: login, planType: "LOGIN", replayContract: exact, candidateReplayContract: null, modelContext: null });
    expect(knownReplay).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0, costUsd: 0 } });
  });

  it("settles a blocker once and never hidden-resumes the same immutable intent", async () => {
    let executions = 0;
    const runtime = createInMemoryPlacementFulfillmentRuntime({
      workAdapter: {
        execute: async () => {
          executions += 1;
          return { kind: "WORK_STOPPED", disposition: "HUMAN_REQUIRED", next: "NEW_INTENT", diagnosticRef: "blocker:captcha" };
        },
      },
    });
    const intentRef = await runtime.intake.materialize(intent({ idempotencyKey: "blocked:example.test" }));
    const fulfillmentRef = await runtime.fulfillment.ensure(intentRef);
    await runtime.worker.drain();
    const settled = await runtime.fulfillment.inspect(fulfillmentRef);

    expect(settled).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "HUMAN_REQUIRED", next: "NEW_INTENT" } });
    expect(await runtime.fulfillment.ensure(intentRef)).toBe(fulfillmentRef);
    runtime.worker.redeliver(runtime.snapshot().workItems[0]!.ref);
    await runtime.worker.drain();
    expect(executions).toBe(1);
    expect(await runtime.fulfillment.inspect(fulfillmentRef)).toEqual(settled);
  });

  it("rejects a placement fact outside PLACE work before ACCOUNT_PROVEN", async () => {
    let step = 0;
    const runtime = createInMemoryPlacementFulfillmentRuntime({
      workAdapter: {
        execute: async () => ++step === 1
          ? { kind: "OBSERVATION_COMPLETED", pageState: registrationState(), accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null }
          : { kind: "PLACEMENT_COMPLETED", pageState: registrationState(), mutationIntentRef: "mutation:forged", publicUrl: "https://example.test/u/x", persistence: "PROVEN", dispatch: "CONFIRMED" },
      },
    });
    const ref = await runtime.intake.materialize(intent({ idempotencyKey: "premature:example.test" }));
    await runtime.fulfillment.ensure(ref);
    await runtime.worker.drainOne();

    await expect(runtime.worker.drainOne()).rejects.toThrow("WORK_FACT_KIND_INVALID");
  });

  it("rejects cyclic, duplicate-action and schema-expanded plans", () => {
    const state = registrationState();
    const base = aiPlan(state, "fill-email");
    const second = { ...base.nodes[0]!, nodeId: "node-2", actionId: "fill-username" } as TypedExecutionPlan["nodes"][number];
    const cyclic: TypedExecutionPlan = { ...base, nodes: [base.nodes[0]!, second], edges: [{ from: "node-1", to: "node-2", when: "SUCCESS" }, { from: "node-2", to: "node-1", when: "SUCCESS" }], exits: [] };
    expect(() => validateTypedExecutionPlan(cyclic, state)).toThrow("PLAN_GRAPH_CYCLE");
    expect(() => validateTypedExecutionPlan({ ...base, nodes: [base.nodes[0]!, { ...base.nodes[0]!, nodeId: "node-2" }] }, state)).toThrow("PLAN_ACTION_DUPLICATE");
    expect(() => validateTypedExecutionPlan({ ...base, arbitraryUrl: "https://evil.test" }, state)).toThrow("PLAN_SCHEMA_INVALID");
  });
});

// Family 07 hook (hook-07-planner-label-operated-check): a checkbox operated through its label (CHECK_VIA_LABEL) is
// clicked only by a route step that names it. Neither the generic deterministic planner nor a model plan may select it.
describe("Family 07 planner: label-operated checks need a route step", () => {
  const withTerms = (capability: "CHECK" | "CHECK_VIA_LABEL", ambiguous: boolean) => {
    const base = registrationState();
    const surfaceId = base.surfaces[0]!.surfaceId;
    const evidenceRef = base.evidence[0]!.ref;
    const { hashes: _hashes, ...body } = base;
    const terms = { ...control("terms", "UNKNOWN", "CHECKBOX", [capability]), surfaceId, required: true, completion: "UNCHECKED" as const };
    const check = { ...action("check-terms", "CHECK", "terms", null, "NON_MUTATING_CONTROL"), semanticFamily: `${capability}:REQUIRED:sha256:${"c".repeat(64)}`, evidenceRefs: [evidenceRef] };
    const extraEmail = { ...control("email-2", "EMAIL"), surfaceId };
    const extraFill = { ...action("fill-email-2", "FILL", "email-2", "EMAIL", "NON_MUTATING_CONTROL"), evidenceRefs: [evidenceRef] };
    const next: Omit<StructuredPageState, "hashes"> = {
      ...body,
      controls: [...body.controls, terms, ...(ambiguous ? [extraEmail] : [])],
      actions: [...body.actions.slice(0, -1), check, ...(ambiguous ? [extraFill] : []), body.actions.at(-1)!],
    };
    return { ...next, hashes: computeStructuredPageStateHashes(next, null) } as StructuredPageState;
  };
  const browserActionIds = (planned: { plan: TypedExecutionPlan }) => planned.plan.nodes.flatMap((node) => node.kind === "BROWSER_ACTION" ? [node.actionId] : []);

  it("the deterministic REGISTRATION plan never selects a CHECK_VIA_LABEL check; a plain CHECK is planned as before", async () => {
    const labelled = await new ExecutionPlanner().plan({ state: withTerms("CHECK_VIA_LABEL", false), planType: "REGISTRATION", modelContext: null });
    expect(labelled.source).toBe("DETERMINISTIC");
    expect(browserActionIds(labelled)).not.toContain("check-terms");
    expect(browserActionIds(labelled)).toEqual(expect.arrayContaining(["fill-email", "fill-username", "fill-password", "fill-confirm"]));
    const plain = await new ExecutionPlanner().plan({ state: withTerms("CHECK", false), planType: "REGISTRATION", modelContext: null });
    expect(browserActionIds(plain)).toContain("check-terms");
  });

  it("a model plan that selects a CHECK_VIA_LABEL check is refused with LABEL_OPERATED_CHECK_REQUIRES_ROUTE; one without it is returned", async () => {
    const state = withTerms("CHECK_VIA_LABEL", true);
    const modelFor = (actionId: string): PlatformModelPort => ({
      generate: async () => ({ value: aiPlan(state, actionId), model: "fixture-model", inputTokens: 40, outputTokens: 10, costUsd: 0.004, durationMs: 2, schemaRepairs: 0 }),
    });
    await expect(new ExecutionPlanner(modelFor("check-terms")).plan({ state, planType: "REGISTRATION", modelContext: modelContext() }))
      .rejects.toThrow("LABEL_OPERATED_CHECK_REQUIRES_ROUTE");
    const fill = await new ExecutionPlanner(modelFor("fill-email")).plan({ state, planType: "REGISTRATION", modelContext: modelContext() });
    expect(fill.source).toBe("AI");
    expect(browserActionIds(fill)).toEqual(["fill-email"]);
    expect(() => withoutLabelOperatedCheck(fill, state)).not.toThrow();
    const plainState = withTerms("CHECK", true);
    expect(() => withoutLabelOperatedCheck({ ...fill, plan: aiPlan(plainState, "check-terms") }, plainState)).not.toThrow();
  });

  // hook-07-planning-service-clean-stop: the planner's refusal is a clean planning stop, not a rethrown 5xx.
  it("the planning service maps LABEL_OPERATED_CHECK_REQUIRES_ROUTE to a clean UNSUPPORTED / NEW_INTENT stop after one model call", async () => {
    const state = withTerms("CHECK_VIA_LABEL", true);
    const generate = vi.fn(async () => ({ value: aiPlan(state, "check-terms"), model: "fixture-model", inputTokens: 40, outputTokens: 10, costUsd: 0.004, durationMs: 2, schemaRepairs: 0 }));
    await expect(new PlatformFulfillmentPlanningService({ generate }).plan({
      state, planType: "REGISTRATION", runId: "run-1", workRef: "work-1", fulfillmentRef: "fulfillment-1", cohortId: "cohort-1",
      policyVersion: "placement-fulfillment-policy/v1", intentBudgetUsd: 1.15, cohortBudgetUsd: 1, ordinal: 1,
    })).resolves.toEqual({ state: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "label-operated-check-requires-route" });
    expect(generate).toHaveBeenCalledOnce();
  });
});

function pageState(stage: StructuredPageState["stage"], kind: StructuredPageState["page"]["kind"]): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `observation-${stage.toLowerCase()}`,
    capturedAt: "2026-08-17T12:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    stage,
    page: { kind, frameworkHints: ["owned-fixture"], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationState(): StructuredPageState {
  const base = pageState("REGISTERING", "REGISTRATION");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "registration-form";
  const controls: StructuredPageState["controls"] = [
    control("email", "EMAIL"),
    control("username", "USERNAME"),
    control("password", "PASSWORD"),
    control("confirm", "PASSWORD_CONFIRMATION"),
    control("submit", "UNKNOWN", "BUTTON", ["CLICK"]),
  ];
  const actions: StructuredPageState["actions"] = [
    action("fill-email", "FILL", "email", "EMAIL", "NON_MUTATING_CONTROL"),
    action("fill-username", "FILL", "username", "USERNAME", "NON_MUTATING_CONTROL"),
    action("fill-password", "FILL", "password", "PASSWORD", "NON_MUTATING_CONTROL"),
    action("fill-confirm", "FILL", "confirm", "PASSWORD_CONFIRMATION", "NON_MUTATING_CONTROL"),
    action("submit-registration", "CLICK", "submit", null, "REGISTRATION_SUBMIT"),
  ];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    surfaces: [{ surfaceId, role: "REGISTRATION", formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: "/register", active: true, blockers: [], readiness: { required: 4, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })),
    actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function pendingSubmitRegistrationState(): StructuredPageState {
  const full = registrationState();
  const body: Omit<StructuredPageState, "hashes"> = {
    ...full,
    surfaces: full.surfaces.map((surface) => ({ ...surface, readiness: { ...surface.readiness, commitAvailable: false } })),
    controls: full.controls.map((item) => item.controlId === "submit"
      ? { ...item, disabled: true, capabilities: [], accessibleName: toSafeAccessibleName("Let's Go !") }
      : item),
    actions: full.actions.filter((action) => action.derivedIntent !== "REGISTRATION_SUBMIT"),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function withoutPendingSubmit(state: StructuredPageState): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = { ...state, controls: state.controls.filter((item) => item.controlId !== "submit") };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}


function loginState(): StructuredPageState {
  const base = pageState("LOGGING_IN", "LOGIN");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "login-form";
  const controls: StructuredPageState["controls"] = [control("login-email", "EMAIL"), control("login-password", "PASSWORD"), control("login-submit", "UNKNOWN", "BUTTON", ["CLICK"])];
  const actions: StructuredPageState["actions"] = [
    action("fill-login-email", "FILL", "login-email", "EMAIL", "NON_MUTATING_CONTROL"),
    action("fill-login-password", "FILL", "login-password", "PASSWORD", "NON_MUTATING_CONTROL"),
    action("submit-login", "CLICK", "login-submit", null, "LOGIN_SUBMIT"),
  ];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/login", pathClass: "LOGIN" } },
    surfaces: [{ surfaceId, role: "LOGIN", formFingerprint: `sha256:${"b".repeat(64)}`, method: "POST", actionPath: "/login", active: true, blockers: [], readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })), actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function ambiguousLoginState(): StructuredPageState {
  const state = loginState();
  const body: Omit<StructuredPageState, "hashes"> = {
    ...state,
    controls: [...state.controls, { ...state.controls[0]!, controlId: "login-email-copy" }],
    actions: [...state.actions, { ...state.actions[0]!, actionId: "fill-login-email-copy", controlId: "login-email-copy" }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function usernameLoginState(): StructuredPageState {
  const state = loginState();
  const body: Omit<StructuredPageState, "hashes"> = {
    ...state,
    controls: state.controls.map((control) => control.semanticRole === "EMAIL"
      ? { ...control, controlId: "login-username", semanticRole: "USERNAME" as const }
      : control),
    actions: state.actions.map((action) => action.valueRef === "EMAIL"
      ? { ...action, actionId: "fill-login-username", controlId: "login-username", valueRef: "USERNAME" as const, semanticFamily: "FILL:USERNAME" }
      : action),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function duplicateUsernameLoginState(): StructuredPageState {
  const state = usernameLoginState();
  const username = state.controls.find((control) => control.semanticRole === "USERNAME")!;
  const usernameAction = state.actions.find((action) => action.valueRef === "USERNAME")!;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...state,
    controls: [...state.controls, { ...username, controlId: "login-username-copy" }],
    actions: [...state.actions, { ...usernameAction, actionId: "fill-login-username-copy", controlId: "login-username-copy" }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function placementState(): StructuredPageState {
  const base = pageState("PLACING", "PROFILE");
  const evidenceRef = base.evidence[0]!.ref;
  const surfaceId = "placement-form";
  const controls: StructuredPageState["controls"] = [control("website", "WEBSITE"), control("placement-submit", "UNKNOWN", "BUTTON", ["CLICK"])];
  const actions: StructuredPageState["actions"] = [action("fill-website", "FILL", "website", "WEBSITE", "NON_MUTATING_CONTROL"), action("save-placement", "CLICK", "placement-submit", null, "PLACEMENT_WRITE")];
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/profile", pathClass: "PROFILE" } },
    surfaces: [{ surfaceId, role: "PLACEMENT", formFingerprint: `sha256:${"f".repeat(64)}`, method: "POST", actionPath: "/profile", active: true, blockers: [], readiness: { required: 1, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    controls: controls.map((value) => ({ ...value, surfaceId })), actions: actions.map((value) => ({ ...value, evidenceRefs: [evidenceRef] })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function landingState(routes: Array<readonly [string, string, string]>): StructuredPageState {
  const base = pageState("OBSERVING", "UNKNOWN");
  const evidenceRef = base.evidence[0]!.ref;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    site: { ...base.site, location: { ...base.site.location, path: "/", pathClass: "ROOT" } },
    progress: { ...base.progress, businessCheckpoint: "OBSERVING", materialTransition: false },
    actions: routes.map(([actionId, path, label]) => ({
      actionId,
      tool: "NAVIGATE",
      controlId: null,
      navigationRef: evidenceRef,
      navigation: {
        semanticLabel: toSafeAccessibleName(label)!,
        path,
        pathClass: path.startsWith("/signup") ? "REGISTER" : path.startsWith("/login") ? "LOGIN" : "OTHER_SAME_ORIGIN",
        sameOrigin: true,
      },
      valueRef: null,
      semanticFamily: "NAVIGATION:REGISTER",
      derivedIntent: "NAVIGATION",
      evidenceRefs: [evidenceRef],
    })),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function ambiguousRegistrationState(): StructuredPageState {
  const state = registrationState();
  const body: Omit<StructuredPageState, "hashes"> = {
    ...state,
    controls: [...state.controls, { ...state.controls.at(-1)!, controlId: "submit-alt" }],
    actions: [...state.actions, { ...state.actions.at(-1)!, actionId: "submit-registration-alt", controlId: "submit-alt" }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function aiPlan(state: StructuredPageState, actionId: string): TypedExecutionPlan {
  return {
    schemaVersion: "typed-execution-plan/v1", planId: "plan-ai", generation: 1, goal: "VERIFIED_PUBLIC",
    basedOn: { observationId: state.observationId, executionStateHash: state.hashes.executionStateHash, semanticStateHash: state.hashes.semanticStateHash },
    planType: "REGISTRATION",
    nodes: [{ nodeId: "node-1", kind: "BROWSER_ACTION", actionId, preconditions: [], postcondition: { kind: "MATERIAL_SEMANTIC_CHANGE", previousSemanticStateHash: state.hashes.semanticStateHash } }],
    edges: [], exits: [{ from: "node-1", outcome: "BOUNDARY_REACHED", when: ["DISPATCH_CONFIRMED"] }],
    limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 },
  };
}

function modelContext(): PlatformModelRequestContext {
  return {
    runId: "run-1", intentRef: "fulfillment-1", operation: "AI_PLAN", ordinal: 1,
    policyVersion: "placement-fulfillment-policy/v1", idempotencyKey: "plan-1",
    budgetLimitUsd: 1.15, budgetScopeRef: "cohort-1", budgetScopeLimitUsd: 1,
    requestAuthorizationCeilingUsd: 0.26, schemaRepairAttempt: 0,
  };
}

function completed(state: StructuredPageState, controlId: string): StructuredPageState {
  const controls = state.controls.map((control) => control.controlId === controlId ? { ...control, completion: "SATISFIED" as const } : control);
  const satisfied = controls.filter((control) => control.required && control.completion === "SATISFIED").length;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...state,
    controls,
    surfaces: state.surfaces.map((surface) => ({ ...surface, readiness: { ...surface.readiness, satisfied } })),
    progress: { ...state.progress, completedSemanticActions: [...state.progress.completedSemanticActions, controlId], materialTransition: false },
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function verificationState(state: StructuredPageState): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    ...state,
    observationId: "observation-verification",
    stage: "VERIFYING_EMAIL",
    page: { ...state.page, kind: "UNKNOWN" },
    session: { ...state.session, credentialPath: "FRESH", emailVerification: "PENDING" },
    surfaces: [], controls: [], actions: [],
    progress: { ...state.progress, materialTransition: true, registrationSubmitOutcome: "VERIFICATION" },
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function trace(
  actionId: string,
  derivedIntent: StructuredPageState["actions"][number]["derivedIntent"],
  valueRef: StructuredPageState["actions"][number]["valueRef"],
  outcome: "APPLIED_PROGRESS" | "DISPATCH_CONFIRMED",
) {
  return {
    sequence: Number(actionId.length), actionId, semanticFamily: actionId, derivedIntent, valueRef, outcome,
    sourceSemanticStateHash: `sha256:${"1".repeat(64)}` as const,
    resultSemanticStateHash: `sha256:${"2".repeat(64)}` as const,
    mutationIntentRef: outcome === "DISPATCH_CONFIRMED" ? `mutation:${actionId}` : null,
  };
}

function control(
  controlId: string,
  semanticRole: StructuredPageState["controls"][number]["semanticRole"],
  kind: StructuredPageState["controls"][number]["kind"] = "INPUT",
  capabilities: StructuredPageState["controls"][number]["capabilities"] = ["FILL"],
): StructuredPageState["controls"][number] {
  return {
    controlId, surfaceId: null, kind, ariaRole: kind === "BUTTON" ? "button" : "textbox", accessibleName: null,
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole, labelHash: `sha256:${"c".repeat(64)}`, required: kind !== "BUTTON", disabled: false,
    completion: kind === "BUTTON" ? "UNKNOWN" : "EMPTY", capabilities, validation: [],
  };
}

function action(
  actionId: string,
  tool: StructuredPageState["actions"][number]["tool"],
  controlId: string,
  valueRef: StructuredPageState["actions"][number]["valueRef"],
  derivedIntent: StructuredPageState["actions"][number]["derivedIntent"],
): StructuredPageState["actions"][number] {
  return { actionId, tool, controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: actionId, derivedIntent, evidenceRefs: [] };
}

function typedApiContractFixture() {
  const field = (name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") => ({ name, source: { kind: "VALUE_REF" as const, valueRef } });
  const literal = (name: string, value: "0" | "50") => ({ name, source: { kind: "LITERAL" as const, value } });
  return compileVNextTypedApiContract({
    exactDomain: "example.test",
    apiOrigin: "https://api.example.test",
    capabilityEvidenceRef: `ev:${"e".repeat(64)}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/createAccount", encoding: "FORM_URLENCODED", fields: [field("short_name", "ACCOUNT_SLUG"), field("author_name", "DISPLAY_NAME")], responseSecretPath: ["result", "access_token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/getAccountInfo", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL")], responseProofPath: ["result", "short_name"] },
      placement: { operationId: "placement", method: "POST", path: "/createPage", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/getPageList", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL"), literal("offset", "0"), literal("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
}
