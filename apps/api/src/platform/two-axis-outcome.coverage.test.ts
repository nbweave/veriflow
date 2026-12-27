import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentReducer, type InternalFulfillment } from "./platform-placement-fulfillment";
import { platformStatus, toView } from "./placement-fulfillment-durable-internal";
import { decideDomainJourney } from "./platform-domain-journey.service";

/**
 * Coverage audit (OVERNIGHT-BACKLOG P1 two-axis outcome row), pure reducer/projection level.
 * Axis 1 is the e-mail confirmation (EMAIL_VERIFICATION_COMPLETED -> accountState VERIFIED). Axis 2 is durable anonymous
 * exact-href placement (PUBLIC_VERIFICATION_COMPLETED -> result VERIFIED_PUBLIC, platform status LIVE, attempt
 * verifiedPublic). Already proven elsewhere: the A2 probe login reaches ACCOUNT_PROVEN/PLACE without VERIFIED
 * (platform-placement-fulfillment.test.ts "schedules placement after a successful missing-mail probe login without ever
 * marking the e-mail verified"), and a reconciled URL still needs public verification ("binds a public URL first
 * proven by placement reconciliation and still requires public verification"). Added here: each axis alone through
 * the projections the platform reports (platformStatus, toView, decideDomainJourney), every PLACE requested/pending
 * state, and the A2 trace carried all the way to VERIFIED_PUBLIC with the e-mail axis still distinguishable.
 * Nothing in the durable layer computes a combined register->confirm->place goal; these tests pin that neither axis is
 * inferred from the other.
 */
const PUBLIC_URL = "https://example.test/u/member";

function pageState(input: { stage?: StructuredPageState["stage"]; contextGeneration?: number; auth?: StructuredPageState["session"]["auth"]; emailVerification?: StructuredPageState["session"]["emailVerification"]; placementPersistence?: StructuredPageState["progress"]["placementPersistence"] } = {}): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: `observation-${input.stage ?? "OBSERVING"}-${input.contextGeneration ?? 1}`, capturedAt: "2026-11-01T10:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/", pathClass: "ROOT", queryKeys: [] } },
    stage: input.stage ?? "OBSERVING", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: input.contextGeneration ?? 1, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: input.auth ?? "UNPROVEN", emailVerification: input.emailVerification ?? "PENDING" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "NONE", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: input.placementPersistence ?? "NOT_STARTED" },
    evidence: [{ ref: `ev:${"e".repeat(64)}`, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

/** A fresh registration that was submitted and now requires e-mail verification (REGISTRATION_COMPLETED, verificationRequired). */
function awaitingVerification(): InternalFulfillment {
  return {
    ref: "fulfillment:two-axis" as never, intentRef: "placement-intent:two-axis" as never, version: 5, milestone: "OBSERVED", receiptId: "receipt:two-axis", spentUsd: 0, result: null,
    accountRoute: "FRESH_REGISTRATION", latestPageState: pageState({ stage: "VERIFYING_EMAIL", contextGeneration: 2 }), accountState: "VERIFICATION_REQUIRED", placementState: "NONE",
    credentialRef: "credential-fresh", authStateRef: "fulfillment_auth_fresh", mailboxLeaseRef: "reservation-lifecycle-fresh", verificationMailMissing: false,
    pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null,
  };
}

const reducer = new FulfillmentReducer();
const cleanLogin = (generation: number) => ({ kind: "CLEAN_LOGIN_COMPLETED" as const, pageState: pageState({ stage: "LOGGING_IN", contextGeneration: generation, auth: "CLEAN_LOGIN_VERIFIED" }), accountProofRef: "account-proof-1", credentialRef: "credential-fresh", authStateRef: "fulfillment_auth_fresh", mutationIntentRef: null, freshContextGeneration: generation });
const placed = (dispatch: "CONFIRMED" | "UNCERTAIN", persistence: "PROVEN" | "UNCERTAIN") => ({ kind: "PLACEMENT_COMPLETED" as const, pageState: pageState({ stage: "PLACING", contextGeneration: 5, placementPersistence: persistence === "PROVEN" ? "PROVEN" : "UNCERTAIN" }), mutationIntentRef: "placement-mutation-1", publicUrl: PUBLIC_URL, dispatch, persistence });
const publicVerified = { kind: "PUBLIC_VERIFICATION_COMPLETED" as const, publicUrl: PUBLIC_URL, evidenceId: "public-evidence:one", verificationEvidence: {} as never, adapter: { state: "NOT_EMITTED", diagnosticRef: "fixture" } as never, traceCandidateRef: null, canonicalTrace: [] };
const runningAttempt = { verifiedPublic: false, platformRunId: "run-1", outcome: null, status: "RUNNING", blockerCode: null };
const journeyRoute = { route: "UNKNOWN" as const, reasonCode: "VNEXT_CANDIDATE_READY", adapterEligibilityClass: "UNKNOWN" as const, executorKind: "BOUNDED_ADAPTIVE_AGENT" as const, candidateId: "candidate-1" };

/** Follows the A2 missing-mail path: the VERIFY_EMAIL budget is spent, the probe login proves the account. */
function a2AccountProven() {
  const exhausted = reducer.reduce({ ...awaitingVerification(), automaticRecovery: { stage: "VERIFY_EMAIL", attempts: 6, diagnosticRef: "mail-timeout" }, recoveryAttempts: { VERIFY_EMAIL: 6 } }, {
    kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message",
  });
  expect(exhausted.next).toBe("CLEAN_LOGIN");
  return reducer.reduce(exhausted.state, cleanLogin(4));
}

describe("two-axis outcome accounting: e-mail confirmation and public placement are independent (coverage audit)", () => {
  it("e-mail confirmation alone is not placement: no result, not LIVE, not even ACCOUNT_PROVEN, and the journey stays unverified", () => {
    const confirmed = reducer.reduce(awaitingVerification(), { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: pageState({ stage: "VERIFYING_EMAIL", contextGeneration: 3, emailVerification: "VERIFIED" }), mutationIntentRef: "verification-mutation-1", artifactRef: "a".repeat(24) });
    expect(confirmed.next).toBe("CLEAN_LOGIN");
    expect(confirmed.state).toMatchObject({ accountState: "VERIFIED", milestone: "OBSERVED", placementState: "NONE", result: null, candidatePublicUrl: null });
    expect(platformStatus(confirmed.state)).toBe("ANALYZING");
    expect(toView(confirmed.state)).toMatchObject({ state: "PROCESSING" });
    expect(decideDomainJourney({ attempt: runningAttempt, route: journeyRoute }).status).not.toBe("VERIFIED_PUBLIC");
  });

  it("PLACE requested or pending is never VERIFIED_PUBLIC, and public verification is refused until the placement is persisted", () => {
    const proven = a2AccountProven();
    expect(proven.next).toBe("PLACE");
    expect(platformStatus(proven.state)).toBe("ACCOUNT_PROVEN");
    const pending = [
      ["an uncertain placement dispatch", reducer.reduce(proven.state, { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE", pageState: pageState({ stage: "PLACING", contextGeneration: 5 }), mutationIntentRef: "placement-mutation-1", credentialRef: null, mailboxLeaseRef: null, publicUrl: PUBLIC_URL })],
      ["a confirmed dispatch whose persistence is uncertain", reducer.reduce(proven.state, placed("CONFIRMED", "UNCERTAIN"))],
      ["a persisted placement still awaiting anonymous verification", reducer.reduce(proven.state, placed("CONFIRMED", "PROVEN"))],
    ] as const;
    for (const [label, outcome] of pending) {
      expect(outcome.state.result, label).toBeNull();
      expect(outcome.state.milestone, label).toBe("PLACEMENT_DISPATCHED");
      expect(platformStatus(outcome.state), label).toBe("PLACEMENT_SUBMITTED");
      expect(toView(outcome.state), label).toMatchObject({ state: "PROCESSING" });
      expect(outcome.next, label).toBe(outcome.state.placementState === "PERSISTED" ? "VERIFY_PUBLIC" : "RECONCILE");
      if (outcome.state.placementState !== "PERSISTED") expect(() => reducer.reduce(outcome.state, publicVerified), label).toThrow("PUBLIC_VERIFICATION_SCOPE_MISMATCH");
    }
    // A terminal attempt whose outcome text says VERIFIED_PUBLIC is still not a verified journey without the evidenced flag.
    expect(decideDomainJourney({ attempt: { ...runningAttempt, status: "TERMINAL", outcome: "VERIFIED_PUBLIC" }, route: journeyRoute })).toMatchObject({ status: "STOPPED", reason: "EXECUTION_TERMINAL:VERIFIED_PUBLIC" });
  });

  it("A2 reaches VERIFIED_PUBLIC on the placement axis while the e-mail axis stays unconfirmed and distinguishable from a confirmed run", () => {
    const trace: InternalFulfillment[] = [];
    const a2Proven = a2AccountProven();
    trace.push(a2Proven.state);
    // A late confirmation cannot be retro-fitted onto the proven account.
    expect(() => reducer.reduce(a2Proven.state, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: pageState({ stage: "VERIFYING_EMAIL", contextGeneration: 5, emailVerification: "VERIFIED" }), mutationIntentRef: "late", artifactRef: "a".repeat(24) })).toThrow("FULFILLMENT_FACT_OUT_OF_ORDER");
    const a2Placed = reducer.reduce(a2Proven.state, placed("CONFIRMED", "PROVEN"));
    trace.push(a2Placed.state);
    const a2Live = reducer.reduce(a2Placed.state, publicVerified);
    trace.push(a2Live.state);
    expect(a2Live.state).toMatchObject({ milestone: "VERIFIED_PUBLIC", placementState: "VERIFIED_PUBLIC", result: { kind: "VERIFIED_PUBLIC", publicUrl: PUBLIC_URL } });
    expect(platformStatus(a2Live.state)).toBe("LIVE");
    for (const state of trace) {
      expect(state.accountState).not.toBe("VERIFIED");
      expect(state.verificationMailMissing).toBe(true);
    }

    // The confirmed control run reaches the same placement result with the e-mail axis set.
    const confirmed = reducer.reduce(awaitingVerification(), { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: pageState({ stage: "VERIFYING_EMAIL", contextGeneration: 3, emailVerification: "VERIFIED" }), mutationIntentRef: "verification-mutation-1", artifactRef: "a".repeat(24) });
    const confirmedLive = reducer.reduce(reducer.reduce(reducer.reduce(confirmed.state, cleanLogin(4)).state, placed("CONFIRMED", "PROVEN")).state, publicVerified);
    expect(platformStatus(confirmedLive.state)).toBe("LIVE");
    expect(confirmedLive.state.verificationMailMissing).toBe(false);
    expect(a2Live.state.verificationMailMissing).not.toBe(confirmedLive.state.verificationMailMissing);
  });
});
