import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime } from "./fulfillment-live-browser-runtime";
import { MAIL_WAIT_REASONS, MAIL_WAIT_RESULT_KINDS, MAIL_WAIT_STAGES, toMailWaitDiagnostic } from "./mail-wait-diagnostic";

/**
 * W3, worker side: a TIMEOUT answer of the mail wait that states the finite diagnostic is carried, validated, onto the
 * WORK_STOPPED fact as `mailDiagnostic`. The stop decision and the diagnosticRef stay exactly what today's reason
 * strings make them (the reducer and the durable settle match those); an answer without a diagnostic stops exactly as
 * before. Synthetic values only; no browser opens.
 */
function priorState(): StructuredPageState {
  const body = { schemaVersion: "structured-page-state/v1" as const, observationId: "prior-observation", capturedAt: "2026-08-18T05:00:00.000Z", site: { siteId: "site-1", canonicalHost: "site.test", location: { scheme: "https" as const, origin: "https://site.test", path: "/verify", pathClass: "OTHER_SAME_ORIGIN" as const, queryKeys: [] } }, stage: "VERIFYING_EMAIL" as const, page: { kind: "UNKNOWN" as const, frameworkHints: [], dialogs: [] }, session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND" as const, credentialPath: "FRESH" as const, auth: "UNPROVEN" as const, emailVerification: "LINK_AVAILABLE" as const }, surfaces: [], controls: [], actions: [], blockers: [], progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION" as const, placementPersistence: "NOT_STARTED" as const }, evidence: [] };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) } as StructuredPageState;
}

function stopFor(answer: unknown) {
  const repository = { waitForVerification: vi.fn(async () => answer), admit: vi.fn(), consumeVerification: vi.fn() };
  const pool = { acquireContext: vi.fn() };
  const authStates = { load: vi.fn(async () => ({ fulfillmentRef: "fulfillment:123", siteId: "site-1", credentialRef: "credential-1", contextGeneration: 2, storageState: { cookies: [], origins: [] } })), save: vi.fn(), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime(pool as never, repository as never, { assertAllowed: vi.fn() } as never, undefined, authStates as never);
  const pageState = priorState();
  const loaded = {
    claim: { workRef: "work_123", fulfillmentRef: "fulfillment:123", runId: "run-1", kind: "VERIFY_EMAIL", generation: 1, claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 370_000).toISOString(), allowedEffects: "LIVE" },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: "https://site.test" },
    execution: {
      conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath: "/", accountRouteKind: null, existingCredentialRef: "credential-1",
      authStateRef: "fulfillment_auth_prior", targetLink: { id: "target-1", url: "https://target.example/", anchor: null, linkFormat: "plain_url" },
      credential: { kind: "EXISTING_ACCOUNT", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1", email: "user@example.test", credentialSecretRef: "site-account-ref", emailSecretRef: "mail-ref" },
    },
    current: { latestPageState: pageState, mailboxLeaseRef: "mailbox-1" },
  };
  return { stop: runtime.execute(loaded as never, "worker-1"), pool, pageState };
}

const read = { attempted: true, authenticated: true, mailboxRead: true };

describe("worker: the TIMEOUT answer's mail diagnostic is carried onto the stop fact (W3)", () => {
  it("a retryable no-mail timeout keeps its diagnosticRef and decision, and carries the validated diagnostic", async () => {
    const diagnostic = { resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: read };
    const { stop, pool, pageState } = stopFor({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message", diagnostic });
    await expect(stop).resolves.toEqual({
      kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER",
      diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message", pageState, mailDiagnostic: diagnostic,
    });
    expect(pool.acquireContext).not.toHaveBeenCalled();
  });

  it("a terminal mailbox authentication failure keeps today's terminal stop and carries AUTH/AUTH_REJECTED", async () => {
    const diagnostic = { resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence: { attempted: true, authenticated: false, mailboxRead: false } };
    const { stop, pageState } = stopFor({ kind: "TIMEOUT", reason: "imap_auth_failed", diagnostic });
    await expect(stop).resolves.toEqual({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:imap_auth_failed", pageState, mailDiagnostic: diagnostic });
  });

  it("the diagnostic never decides in this stage: an AUTH diagnostic beside a retryable reason stays retryable", async () => {
    const diagnostic = { resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence: { attempted: true, authenticated: false, mailboxRead: false } };
    const { stop } = stopFor({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_poll_failed", diagnostic });
    await expect(stop).resolves.toMatchObject({ disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_poll_failed" });
  });

  it("free text in a stated diagnostic never reaches the stop fact: every non-member becomes UNKNOWN", async () => {
    const canary = { address: `canary${randomBytes(6).toString("hex")}@x.io`, token: `tok${randomBytes(16).toString("hex")}` };
    const { stop } = stopFor({ kind: "TIMEOUT", reason: "verification_mailbox_timeout:imap_poll_failed", diagnostic: { resultKind: canary.address, stage: `https://site.test/verify?token=${canary.token}`, reason: "NO_RELATED_MESSAGE ", evidence: { attempted: "true", authenticated: true }, raw: canary.token } });
    const fact = await stop;
    expect(fact).toMatchObject({ mailDiagnostic: { resultKind: "UNKNOWN", stage: "UNKNOWN", reason: "UNKNOWN", evidence: { attempted: false, authenticated: true, mailboxRead: false } } });
    expect(Object.keys((fact as { mailDiagnostic: object }).mailDiagnostic).sort()).toEqual(["evidence", "reason", "resultKind", "stage"]);
    const json = JSON.stringify(fact);
    for (const value of [canary.address, canary.token, "https://site.test/verify"]) expect(json).not.toContain(value);
  });

  it.each([
    "verification_mailbox_timeout:no_related_verification_message",
    "verification_mailbox_timeout:related_message_has_no_supported_link_or_code",
    "verification_mailbox_timeout:imap_command_timeout:login",
    "imap_tls_failed",
    "verification_message_predates_current_submit",
    undefined,
  ])("an answer without a diagnostic (reason %s) stops exactly as before, with no mailDiagnostic key", async (reason) => {
    const withDiagnostic = await stopFor({ kind: "TIMEOUT", ...(reason ? { reason } : {}), diagnostic: { resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: read } }).stop;
    const { stop, pageState } = stopFor({ kind: "TIMEOUT", ...(reason ? { reason } : {}) });
    const fact = await stop as Record<string, unknown>;
    expect(Object.keys(fact)).not.toContain("mailDiagnostic");
    expect(fact.pageState).toEqual(pageState);
    // Same decision and byte-identical diagnosticRef with or without a stated diagnostic.
    const { mailDiagnostic: _carried, pageState: _page, ...decision } = withDiagnostic as Record<string, unknown>;
    const { pageState: _samePage, ...sameDecision } = fact;
    expect(decision).toEqual(sameDecision);
  });

  it("the worker's allowlist matches the API's exactly", async () => {
    // A string specifier keeps the API source out of the worker's own compilation (rootDir), as other contract tests do.
    const specifier: string = "../../api/src/worker/mail-wait-diagnostic";
    const api = await import(specifier) as { MAIL_WAIT_RESULT_KINDS: readonly string[]; MAIL_WAIT_STAGES: readonly string[]; MAIL_WAIT_REASONS: readonly string[]; toMailWaitDiagnostic: (value: unknown) => unknown };
    expect(MAIL_WAIT_RESULT_KINDS).toEqual(api.MAIL_WAIT_RESULT_KINDS);
    expect(MAIL_WAIT_STAGES).toEqual(api.MAIL_WAIT_STAGES);
    expect(MAIL_WAIT_REASONS).toEqual(api.MAIL_WAIT_REASONS);
    for (const value of [undefined, null, 7, "x", [], { resultKind: "LINK", stage: "BIND", reason: "ARTIFACT_REJECTED", evidence: read }, { evidence: { attempted: 1 } }]) {
      expect(toMailWaitDiagnostic(value)).toEqual(api.toMailWaitDiagnostic(value));
    }
  });
});
