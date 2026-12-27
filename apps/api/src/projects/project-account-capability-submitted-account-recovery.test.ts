import { describe, expect, it } from "vitest";
import { mutationReconciliationReceiptRef } from "../platform/platform-mutation-admission";
import { LOGIN_PROOF_FORM_EXTRACTION, loginProofEvidenceRole } from "../platform/platform-vnext-login-proof-adapter";
import {
  domainBatchAccountAuthorityRefusal,
  isUnresolvedSubmittedBrowserCredential,
  resolveProjectAccountCapability,
  resolveSubmittedAccountRecoveryCapability,
  submittedAccountRecoveryRefusal,
  unresolvedSubmittedRegistrationCount,
  type SubmittedAccountRecoveryEvidence,
} from "./project-account-capability";

function credential(overrides: Record<string, unknown> = {}) {
  return {
    id: "credential-submitted",
    siteId: "site-1",
    status: "submitted",
    confirmedAt: null,
    firstSubmittedAt: new Date("2026-09-30T09:00:00.000Z"),
    secretRef: `registration_provisioning_${"a".repeat(24)}`,
    writerId: "platform-fulfillment-registration-resource",
    sourceLane: "VNEXT",
    mutationIntentId: "registration-mutation-1",
    runId: "platform-run-original",
    intentId: "fulfillment:original",
    registrationPlanHash: "plan",
    registrationBindingHash: "binding",
    registrationOwnerIdentity: "owner",
    registrationLeaseId: "lease-1",
    registrationReceiptId: "receipt-1",
    emailAccountId: "mailbox-1",
    emailAccount: { status: "used", secretRef: "mail-secret" },
    ...overrides,
  };
}

function emptyLegacy(id: string) {
  return {
    ...credential({ id, status: "allocated", firstSubmittedAt: null, sourceLane: "LEGACY", mutationIntentId: null, runId: null, intentId: null }),
    registrationPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null, registrationLeaseId: null, registrationReceiptId: null,
    writerId: "legacy:SiteAccountCredential", emailAccountId: null, emailAccount: null, secretRef: `legacy-${id}`,
  };
}

function evidence(overrides: Partial<SubmittedAccountRecoveryEvidence> = {}): SubmittedAccountRecoveryEvidence {
  const selected = credential();
  return {
    projectId: "project-1",
    siteId: "site-1",
    credential: selected as never,
    mutation: {
      id: "registration-mutation-1", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE",
      settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
      siteId: "site-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original",
    },
    expectedSettlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
    originalAttempt: { siteId: "site-1", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-1" } } },
    siteCredentials: [selected, emptyLegacy("legacy-1"), emptyLegacy("legacy-2"), credential({ id: "credential-invalid", status: "invalid" })] as never,
    runningSiteAttempt: false,
    unfinishedPlatformAccount: false,
    ...overrides,
  };
}

describe("submitted-account recovery eligibility", () => {
  it("admits the exact lineage of the incident: submitted VNEXT credential, INDETERMINATE registration, same project", () => {
    expect(submittedAccountRecoveryRefusal(evidence())).toBeNull();
  });

  it.each<[string, Partial<SubmittedAccountRecoveryEvidence>, string]>([
    ["a missing credential", { credential: null }, "CREDENTIAL_NOT_FOUND"],
    ["a credential on another site", { credential: credential({ siteId: "site-2" }) as never }, "CREDENTIAL_SITE_MISMATCH"],
    ["a LEGACY credential", { credential: credential({ sourceLane: "LEGACY" }) as never }, "CREDENTIAL_LANE_NOT_VNEXT"],
    ["an invalid credential", { credential: credential({ status: "invalid" }) as never }, "CREDENTIAL_INVALID"],
    ["a confirmed credential", { credential: credential({ status: "confirmed", confirmedAt: new Date() }) as never }, "CREDENTIAL_CONFIRMED"],
    ["a confirmation timestamp", { credential: credential({ confirmedAt: new Date() }) as never }, "CREDENTIAL_CONFIRMED"],
    ["an allocated credential", { credential: credential({ status: "allocated" }) as never }, "CREDENTIAL_NOT_SUBMITTED"],
    ["no first submission", { credential: credential({ firstSubmittedAt: null }) as never }, "CREDENTIAL_SUBMISSION_MISSING"],
    ["no secret", { credential: credential({ secretRef: null }) as never }, "CREDENTIAL_SECRET_MISSING"],
    ["an incomplete provisioning lineage", { credential: credential({ registrationOwnerIdentity: null }) as never }, "CREDENTIAL_NOT_RECOVERABLE"],
    ["a disabled mailbox", { credential: credential({ emailAccount: { status: "disabled", secretRef: "mail-secret" } }) as never }, "CREDENTIAL_NOT_RECOVERABLE"],
    ["a missing intent", { mutation: null }, "INTENT_MISSING"],
    ["another intent", { mutation: { ...evidence().mutation!, id: "registration-mutation-2" } }, "INTENT_MISSING"],
    ["a login intent", { mutation: { ...evidence().mutation!, operation: "LOGIN_SUBMIT" } }, "INTENT_NOT_REGISTRATION"],
    ["an unsettled intent", { mutation: { ...evidence().mutation!, status: "RECONCILIATION_REQUIRED" } }, "INTENT_NOT_INDETERMINATE"],
    ["an intent that proved the effect", { mutation: { ...evidence().mutation!, reconciliationCode: "EFFECT_EXISTS" } }, "INTENT_NOT_INDETERMINATE"],
    ["a forged receipt", { mutation: { ...evidence().mutation!, settlementReceiptRef: `settlement:${"0".repeat(64)}` } }, "INTENT_RECEIPT_MISMATCH"],
    ["an intent on another site", { mutation: { ...evidence().mutation!, siteId: "site-2" } }, "INTENT_LINEAGE_MISMATCH"],
    ["an intent from another run", { mutation: { ...evidence().mutation!, runId: "platform-run-other" } }, "INTENT_LINEAGE_MISMATCH"],
    ["an intent from another fulfillment", { mutation: { ...evidence().mutation!, fulfillmentRef: "fulfillment:other" } }, "INTENT_LINEAGE_MISMATCH"],
    ["no original attempt", { originalAttempt: null }, "ORIGINAL_RUN_LINEAGE_MISSING"],
    ["an ownerless original attempt", { originalAttempt: { siteId: "site-1", status: "TERMINAL", conveyor: { projectRun: null } } }, "ORIGINAL_RUN_LINEAGE_MISSING"],
    ["an original attempt on another site", { originalAttempt: { siteId: "site-2", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-1" } } } }, "ORIGINAL_RUN_SITE_MISMATCH"],
    ["another project", { originalAttempt: { siteId: "site-1", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-2" } } } }, "PROJECT_LINEAGE_MISMATCH"],
    ["a still-running original attempt", { originalAttempt: { siteId: "site-1", status: "RUNNING", conveyor: { projectRun: { projectId: "project-1" } } } }, "ORIGINAL_ATTEMPT_NOT_TERMINAL"],
    ["a second active credential on the site", { siteCredentials: [credential(), credential({ id: "credential-second" })] as never }, "SITE_CREDENTIAL_CONFLICT"],
    ["a confirmed credential beside it", { siteCredentials: [credential(), credential({ id: "credential-confirmed", status: "confirmed", confirmedAt: new Date() })] as never }, "SITE_CREDENTIAL_CONFLICT"],
    ["a running site attempt", { runningSiteAttempt: true }, "SITE_ATTEMPT_RUNNING"],
    ["an unfinished platform account", { unfinishedPlatformAccount: true }, "PLATFORM_ACCOUNT_UNFINISHED"],
  ])("refuses %s", (_label, overrides, code) => {
    expect(submittedAccountRecoveryRefusal(evidence(overrides))).toBe(code);
  });
});

describe("project account capability with a submitted, unconfirmed credential", () => {
  // C6/C7: resolveProjectAccountCapability stays byte-identical to main; the opt-in recovery capability is
  // resolveSubmittedAccountRecoveryCapability, and main's unresolvedSubmittedRegistrationCount fences every ordinary path.
  const site = (accountCredentials: unknown[], loginEntrypointEvidence: unknown[] = [], reconciliationCode = "INDETERMINATE") =>
    ({ domain: "socialb.test", accountCredentials, loginEntrypointEvidence, placementMutationIntents: [{ id: "registration-mutation-1", status: "SETTLED", reconciliationCode }] }) as never;

  it("counts the submitted credential as an unresolved predecessor while empty legacy and invalid rows are ignored", () => {
    const target = site([credential(), emptyLegacy("legacy-1"), emptyLegacy("legacy-2"), credential({ id: "credential-invalid", status: "invalid" })]);
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(1);
    expect(resolveSubmittedAccountRecoveryCapability(target, "")).toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
  });

  it("offers the exact credential only to its explicit recovery", () => {
    const capability = resolveSubmittedAccountRecoveryCapability(site([credential(), emptyLegacy("legacy-1"), credential({ id: "credential-invalid", status: "invalid" })]), "credential-submitted");

    expect(capability).toMatchObject({
      state: "existing",
      account: {
        domain: "socialb.test", credentialId: "credential-submitted", credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginIdentifierRef: "EMAIL",
        placementHint: { accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true, historicalEvidenceRef: expect.stringMatching(/^candidate-canary:[a-f0-9]{64}$/u) },
      },
    });
    expect(JSON.stringify(capability)).not.toContain("registration_provisioning_");
    expect(JSON.stringify(capability)).not.toContain("mail-secret");
  });

  it("carries the site's safe login entrypoint when one was observed", () => {
    const capability = resolveSubmittedAccountRecoveryCapability(site([credential()], [{ targetUrl: "https://socialb.test/login", evidenceHash: "hash" }]), "credential-submitted");
    expect(capability).toMatchObject({ state: "existing", account: { loginEntrypoint: "https://socialb.test/login" } });
  });

  it.each([
    ["another credential id", [credential()], "credential-other"],
    ["a second submitted credential", [credential(), credential({ id: "credential-second" })], "credential-submitted"],
    ["an allocated VNEXT credential beside it", [credential(), credential({ id: "credential-allocated", status: "allocated", firstSubmittedAt: null })], "credential-submitted"],
  ])("stays blocked for %s", (_label, credentials, selected) => {
    expect(resolveSubmittedAccountRecoveryCapability(site(credentials), selected)).toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
  });

  it("keeps a confirmed account as the existing capability, unchanged", () => {
    const confirmed = credential({ id: "credential-confirmed", status: "confirmed", confirmedAt: new Date("2026-09-01T00:00:00.000Z") });
    const capability = resolveProjectAccountCapability(site([confirmed, credential()], [{ targetUrl: "https://socialb.test/login", evidenceHash: "hash" }]));
    expect(capability).toMatchObject({ state: "existing", account: { credentialId: "credential-confirmed", placementHint: { historicalEvidenceRef: "hash" } } });
  });

  it("keeps a site with no submitted credential fresh, unchanged", () => {
    expect(resolveProjectAccountCapability(site([emptyLegacy("legacy-1"), credential({ id: "credential-invalid", status: "invalid" }), credential({ id: "credential-allocated", status: "allocated", firstSubmittedAt: null })])))
      .toEqual({ state: "fresh" });
  });

  // D3: only the demonstrated hazard is counted by isUnresolvedSubmittedBrowserCredential; resolveProjectAccountCapability keeps fresh.
  it.each([
    ["a LEGACY submitted row", credential({ sourceLane: "LEGACY", writerId: "legacy:SiteAccountCredential" }), "INDETERMINATE"],
    ["a VNEXT invalid row with a historical first submission", credential({ status: "invalid" }), "INDETERMINATE"],
    ["a VNEXT allocated row with a first submission", credential({ status: "allocated" }), "INDETERMINATE"],
    ["a VNEXT submitted row whose registration completed (REGISTRATION_COMPLETED)", credential(), "REGISTRATION_COMPLETED"],
    ["a VNEXT submitted row whose registration had no effect (EFFECT_ABSENT)", credential(), "EFFECT_ABSENT"],
  ])("keeps main capability behaviour for %s: fresh", (_label, row, reconciliationCode) => {
    expect(resolveProjectAccountCapability(site([row, emptyLegacy("legacy-1"), emptyLegacy("legacy-2")], [], reconciliationCode))).toEqual({ state: "fresh" });
  });

  it.each([
    ["the intents were not loaded at all", { domain: "socialb.test", accountCredentials: [credential()], loginEntrypointEvidence: [] }],
    ["the credential's intent is not among the loaded intents", { domain: "socialb.test", accountCredentials: [credential()], loginEntrypointEvidence: [], placementMutationIntents: [] }],
    ["the credential carries no intent id", { domain: "socialb.test", accountCredentials: [credential({ mutationIntentId: null })], loginEntrypointEvidence: [], placementMutationIntents: [] }],
    ["the loaded intent lacks its status", { domain: "socialb.test", accountCredentials: [credential()], loginEntrypointEvidence: [], placementMutationIntents: [{ id: "registration-mutation-1" }] }],
  ])("fails closed when %s: unresolvedSubmittedRegistrationCount > 0 and recovery without selector blocks", (_label, row) => {
    expect(unresolvedSubmittedRegistrationCount(row as never)).toBeGreaterThan(0);
    expect(resolveSubmittedAccountRecoveryCapability(row as never, "")).toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
  });

  it.each(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"])("counts a submitted credential whose registration intent is still %s as unresolved", (status) => {
    const row = { domain: "socialb.test", accountCredentials: [credential()], loginEntrypointEvidence: [], placementMutationIntents: [{ id: "registration-mutation-1", status, reconciliationCode: null }] };
    expect(unresolvedSubmittedRegistrationCount(row as never)).toBeGreaterThan(0);
    expect(resolveSubmittedAccountRecoveryCapability(row as never, "")).toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
  });

  it.each(["REGISTRATION_COMPLETED", "EFFECT_ABSENT", "EFFECT_EXISTS"])("keeps main capability behaviour for a SETTLED %s registration intent", (reconciliationCode) => {
    expect(resolveProjectAccountCapability(site([credential()], [], reconciliationCode))).toEqual({ state: "fresh" });
  });

  it("pins the scope: empty LEGACY allocations and invalid rows alone never block", () => {
    expect(resolveProjectAccountCapability(site([emptyLegacy("legacy-1"), emptyLegacy("legacy-2"), credential({ id: "credential-invalid", status: "invalid" })]))).toEqual({ state: "fresh" });
  });

  it("recognises only a VNEXT submitted credential whose registration settled INDETERMINATE", () => {
    const indeterminate = new Map([["registration-mutation-1", { status: "SETTLED", reconciliationCode: "INDETERMINATE" }]]);
    expect(isUnresolvedSubmittedBrowserCredential(credential(), indeterminate)).toBe(true);
    expect(isUnresolvedSubmittedBrowserCredential(credential(), new Map([["registration-mutation-1", { status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }]]))).toBe(false);
    expect(isUnresolvedSubmittedBrowserCredential(credential(), new Map())).toBe(true);
    expect(isUnresolvedSubmittedBrowserCredential(credential(), null)).toBe(true);
    expect(isUnresolvedSubmittedBrowserCredential(credential({ sourceLane: "LEGACY" }), indeterminate)).toBe(false);
    expect(isUnresolvedSubmittedBrowserCredential(credential({ status: "allocated" }), indeterminate)).toBe(false);
    expect(isUnresolvedSubmittedBrowserCredential(credential({ firstSubmittedAt: null }), indeterminate)).toBe(false);
    expect(isUnresolvedSubmittedBrowserCredential(credential({ status: "invalid" }), indeterminate)).toBe(false);
    expect(isUnresolvedSubmittedBrowserCredential(credential({ status: "confirmed", confirmedAt: new Date() }), indeterminate)).toBe(false);
  });

  it("blocks a confirmed account without login evidence instead of reading it as fresh (main shape)", () => {
    const confirmed = credential({ status: "confirmed", confirmedAt: new Date("2026-09-30T16:30:00.000Z") });
    expect(resolveProjectAccountCapability(site([confirmed], []))).toEqual({ state: "blocked" });
    expect(resolveProjectAccountCapability(site([confirmed], [{ targetUrl: "https://socialb.test/login", evidenceHash: "hash" }])))
      .toMatchObject({ state: "existing", account: { credentialId: "credential-submitted", loginEntrypoint: "https://socialb.test/login" } });
  });
});

describe("C4 login identifier rule in resolveSubmittedAccountRecoveryCapability", () => {
  const now = new Date("2026-10-01T12:00:00.000Z");
  const observedAt = new Date("2026-10-01T11:00:00.000Z");
  const siteFor = (cred: unknown, loginEntrypointEvidence: unknown[]) => ({
    domain: "socialb.test",
    accountCredentials: [cred],
    loginEntrypointEvidence,
    placementMutationIntents: [{ id: "registration-mutation-1", status: "SETTLED", reconciliationCode: "INDETERMINATE" }],
  }) as never;

  it("uses EMAIL when the credential has a mailbox and login-form evidence does not state USERNAME", () => {
    const noForm = resolveSubmittedAccountRecoveryCapability(siteFor(credential(), []), "credential-submitted", now);
    expect(noForm).toMatchObject({ state: "existing", account: { loginIdentifierRef: "EMAIL" } });

    const emailForm = resolveSubmittedAccountRecoveryCapability(
      siteFor(credential(), [{ targetUrl: "https://socialb.test/login", evidenceHash: "h".repeat(64), kind: "LOGIN_FORM_ENTRYPOINT", role: loginProofEvidenceRole("EMAIL"), extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt }]),
      "credential-submitted",
      now,
    );
    expect(emailForm).toMatchObject({ state: "existing", account: { loginIdentifierRef: "EMAIL" } });
  });

  it("never produces EMAIL for a credential without a mailbox: defaults to USERNAME", () => {
    const mailboxless = credential({ emailAccountId: null, emailAccount: null });
    const noForm = resolveSubmittedAccountRecoveryCapability(siteFor(mailboxless, []), "credential-submitted", now);
    expect(noForm).toMatchObject({ state: "existing", account: { loginIdentifierRef: "USERNAME" } });

    const emailForm = resolveSubmittedAccountRecoveryCapability(
      siteFor(mailboxless, [{ targetUrl: "https://socialb.test/login", evidenceHash: "h".repeat(64), kind: "LOGIN_FORM_ENTRYPOINT", role: loginProofEvidenceRole("EMAIL"), extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt }]),
      "credential-submitted",
      now,
    );
    expect(emailForm).toMatchObject({ state: "existing", account: { loginIdentifierRef: "USERNAME" } });
  });

  it("uses USERNAME when fresh same-page LOGIN_FORM_ENTRYPOINT states USERNAME for a registration-provisioned credential", () => {
    const result = resolveSubmittedAccountRecoveryCapability(
      siteFor(credential(), [{ targetUrl: "https://socialb.test/login", evidenceHash: "h".repeat(64), kind: "LOGIN_FORM_ENTRYPOINT", role: loginProofEvidenceRole("USERNAME"), extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt }]),
      "credential-submitted",
      now,
    );
    expect(result).toMatchObject({ state: "existing", account: { loginIdentifierRef: "USERNAME", loginEntrypoint: "https://socialb.test/login" } });
  });

  it("blocks with LOGIN_IDENTIFIER_EVIDENCE_STALE when LOGIN_FORM_ENTRYPOINT states USERNAME on stale evidence", () => {
    const staleAt = new Date(now.getTime() - 48 * 3_600_000);
    const result = resolveSubmittedAccountRecoveryCapability(
      siteFor(credential(), [{ targetUrl: "https://socialb.test/login", evidenceHash: "h".repeat(64), kind: "LOGIN_FORM_ENTRYPOINT", role: loginProofEvidenceRole("USERNAME"), extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt: staleAt }]),
      "credential-submitted",
      now,
    );
    expect(result).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_EVIDENCE_STALE" });
  });

  it("blocks with LOGIN_IDENTIFIER_UNAVAILABLE when LOGIN_FORM_ENTRYPOINT states USERNAME for a non-provisioned credential or mismatched entrypoint page", () => {
    const nonProvisioned = credential({ secretRef: "opaque-secret", registrationPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null });
    const resultNonProvisioned = resolveSubmittedAccountRecoveryCapability(
      siteFor(nonProvisioned, [{ targetUrl: "https://socialb.test/login", evidenceHash: "h".repeat(64), kind: "LOGIN_FORM_ENTRYPOINT", role: loginProofEvidenceRole("USERNAME"), extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt }]),
      "credential-submitted",
      now,
    );
    expect(resultNonProvisioned).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" });

    const mismatchedPage = resolveSubmittedAccountRecoveryCapability(
      siteFor(credential(), [
        { targetUrl: "https://socialb.test/signin", evidenceHash: "a".repeat(64), kind: "LOGIN_ENTRYPOINT_LINK" },
        { targetUrl: "https://socialb.test/login", evidenceHash: "h".repeat(64), kind: "LOGIN_FORM_ENTRYPOINT", role: loginProofEvidenceRole("USERNAME"), extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt },
      ]),
      "credential-submitted",
      now,
    );
    expect(mismatchedPage).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" });
  });
});

describe("C5 superset proof: every shape counted by isUnresolvedSubmittedBrowserCredential implies unresolvedSubmittedRegistrationCount > 0", () => {
  it.each<[string, Record<string, unknown>, Array<Record<string, unknown>> | undefined]>([
    ["intents not loaded (undefined)", {}, undefined],
    ["intents empty (absent)", {}, []],
    ["unmatched intent id", {}, [{ id: "registration-mutation-other", runId: "r-other", fulfillmentRef: "f-other", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }]],
    ["credential without mutationIntentId", { mutationIntentId: null }, []],
    ["intent lacking status", {}, [{ id: "registration-mutation-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT" }]],
    ["intent PREPARED (non-terminal)", {}, [{ id: "registration-mutation-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT", status: "PREPARED", reconciliationCode: null }]],
    ["intent DISPATCHED (non-terminal)", {}, [{ id: "registration-mutation-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT", status: "DISPATCHED", reconciliationCode: null }]],
    ["intent RECONCILIATION_REQUIRED (non-terminal)", {}, [{ id: "registration-mutation-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT", status: "RECONCILIATION_REQUIRED", reconciliationCode: null }]],
    ["intent SETTLED/INDETERMINATE", {}, [{ id: "registration-mutation-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE" }]],
    ["intent SETTLED with null reconciliationCode", {}, [{ id: "registration-mutation-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: null }]],
  ])("for %s: isUnresolvedSubmittedBrowserCredential is true, unresolvedSubmittedRegistrationCount > 0, and dispatch fence refuses", (_label, credPatch, intents) => {
    const row = credential(credPatch);
    const map = intents === undefined ? null : new Map(intents.map((item) => [String(item.id), item as { status?: string | null; reconciliationCode?: string | null }]));
    expect(isUnresolvedSubmittedBrowserCredential(row, map)).toBe(true);

    const siteShape = {
      domain: "socialb.test",
      accountCredentials: [row, emptyLegacy("legacy-1"), credential({ id: "credential-invalid", status: "invalid" })],
      loginEntrypointEvidence: [],
      ...(intents === undefined ? {} : { placementMutationIntents: intents }),
    } as never;
    expect(unresolvedSubmittedRegistrationCount(siteShape)).toBeGreaterThan(0);
    const capability = resolveProjectAccountCapability(siteShape);
    expect(domainBatchAccountAuthorityRefusal({ account: "fresh" }, siteShape, capability, "FRESH_REGISTRATION"))
      .toBe("DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
  });
});
