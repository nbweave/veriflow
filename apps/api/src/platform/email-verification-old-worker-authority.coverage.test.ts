import { ConflictException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import {
  computeStructuredPageStateHashes,
  MAILBOX_MAGIC_LINK_NAVIGATION_PATH,
  MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY,
  mailboxMagicLinkVerificationIdentity,
  parseCanonicalStructuredPageState,
  toSafeAccessibleName,
  type StructuredPageState,
} from "@veriflow/shared";
import { PlatformFulfillmentMutationAuthority } from "./platform-placement-fulfillment-durable";

/**
 * Coverage audit (OVERNIGHT-BACKLOG P0 worker + Shared row): the old-worker / new-API boundary at the worker-facing
 * admit callback, offline. PlatformFulfillmentMutationAuthority.admit refuses an EMAIL_VERIFICATION_SUBMIT that lacks a
 * well-formed artifact ref or the transient value with 409 EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED BEFORE any
 * database transaction. The only existing proof of this request-level gate is the PostgreSQL-gated suite
 * (platform-email-verification-admission.postgres.test.ts "the authority, issue and consume"), which is skipped without
 * a database; PrismaMutationAdmission's own entry check (platform-mutation-admission.test.ts) is a different layer.
 * Synthetic link and artifact only; the value never appears in an error.
 */
const ARTIFACT = "b".repeat(24);
const VALUE = "https://site.test/verify?token=synthetic-old-worker-token";
const EVIDENCE = `ev:${"e".repeat(64)}` as const;

function baseBody(): Omit<StructuredPageState, "hashes"> {
  return {
    schemaVersion: "structured-page-state/v1", observationId: "observation-verify-link", capturedAt: "2026-11-01T10:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https", origin: "https://site.test", path: "/", pathClass: "ROOT", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: EVIDENCE, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
  };
}

/** The worker's synthesized magic-link action for the issued artifact, on a fresh anchor observation. */
function magicLinkState(): StructuredPageState {
  const identity = mailboxMagicLinkVerificationIdentity(ARTIFACT);
  const base = baseBody();
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    actions: [{ actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef, navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: MAILBOX_MAGIC_LINK_NAVIGATION_PATH, pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true }, valueRef: null, semanticFamily: MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef] }],
    evidence: [...base.evidence, { ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
}

/** A login form whose submit is the one LOGIN_SUBMIT action: an operation that never carried a verification ref. */
function loginState(): StructuredPageState {
  const base = baseBody();
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base, observationId: "observation-login", stage: "LOGGING_IN",
    site: { ...base.site, location: { ...base.site.location, path: "/login", pathClass: "LOGIN" } },
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "VERIFIED" },
    controls: [{ controlId: "login-button", surfaceId: null, kind: "BUTTON", ariaRole: "button", accessibleName: toSafeAccessibleName("Log in"), ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole: "UNKNOWN", labelHash: `sha256:${"a".repeat(64)}`, required: false, disabled: false, completion: "UNKNOWN", capabilities: ["CLICK"], validation: [] }],
    actions: [{ actionId: "login-submit", tool: "CLICK", controlId: "login-button", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "login-submit", derivedIntent: "LOGIN_SUBMIT", evidenceRefs: [EVIDENCE] }],
    progress: { ...base.progress, businessCheckpoint: "NONE", registrationSubmitOutcome: "NOT_ATTEMPTED" },
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
}

const TRANSACTION_SENTINEL = "TEST_TRANSACTION_REACHED";
function authority() {
  const $transaction = vi.fn(async () => { throw new Error(TRANSACTION_SENTINEL); });
  const admit = vi.fn();
  const subject = new PlatformFulfillmentMutationAuthority({ $transaction } as never, { get: () => undefined } as never, { admit } as never);
  return { subject, $transaction, admit };
}

function verificationRequest(overrides: Record<string, unknown>) {
  const state = magicLinkState();
  return { workRef: "work_1", workerId: "worker_one", selectedActionId: state.actions[0]!.actionId, pageState: state, verificationArtifactRef: ARTIFACT, verificationValue: VALUE, ...overrides };
}

describe("old worker against the new admit callback: EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED before any transaction (coverage audit)", () => {
  it.each([
    ["a pre-artifact worker that sends neither ref nor value", { verificationArtifactRef: undefined, verificationValue: undefined }],
    ["a worker that sends the ref but not the transient value", { verificationValue: undefined }],
    ["a worker that sends the value but no ref", { verificationArtifactRef: undefined }],
    ["an upper-case ref", { verificationArtifactRef: ARTIFACT.toUpperCase() }],
    ["a 23-character ref", { verificationArtifactRef: ARTIFACT.slice(1) }],
    ["an empty value", { verificationValue: "" }],
    ["a value over 4096 characters", { verificationValue: `${VALUE}${"a".repeat(4_096)}` }],
    ["a numeric code value", { verificationValue: 482913 }],
  ])("refuses %s", async (_label, overrides) => {
    const h = authority();
    const error = await h.subject.admit(verificationRequest(overrides)).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getStatus()).toBe(409);
    expect((error as ConflictException).message).toBe("EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
    expect(h.$transaction).not.toHaveBeenCalled();
    expect(h.admit).not.toHaveBeenCalled();
    expect(JSON.stringify(error)).not.toContain("synthetic-old-worker-token");
  });

  it("is not vacuous: a complete request passes the gate and reaches the authority transaction", async () => {
    const h = authority();
    await expect(h.subject.admit(verificationRequest({}))).rejects.toThrow(TRANSACTION_SENTINEL);
    expect(h.$transaction).toHaveBeenCalled();
  });

  it("does not demand a verification ref from another operation (LOGIN_SUBMIT reaches the transaction without one)", async () => {
    const h = authority();
    const state = loginState();
    await expect(h.subject.admit({ workRef: "work_1", workerId: "worker_one", selectedActionId: "login-submit", pageState: state })).rejects.toThrow(TRANSACTION_SENTINEL);
    expect(h.$transaction).toHaveBeenCalledTimes(1);
  });
});
