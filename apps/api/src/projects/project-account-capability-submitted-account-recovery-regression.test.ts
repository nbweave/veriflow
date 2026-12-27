import { describe, expect, it } from "vitest";
import { mutationReconciliationReceiptRef, mutationSettlementReceiptRef } from "../platform/platform-mutation-admission";
import {
  domainBatchAccountAuthorityRefusal,
  isUnresolvedSubmittedBrowserCredential,
  resolveProjectAccountCapability,
  resolveSubmittedAccountRecoveryCapability,
  submittedAccountRecoveryRefusal,
  unresolvedSubmittedRegistrationCount,
  type SubmittedAccountRecoveryEvidence,
} from "./project-account-capability";

// Independent adversarial regression for the submitted-account recovery contract
// (C1, C2, C9, C10) adapted per #36 C5/C6/C7 onto main. Local fixtures only: no database, network or provider.

const SECRET_REF = `registration_provisioning_${"9".repeat(24)}`;
const MAIL_SECRET = "mail-secret-REGRESSION-7f3a";
const EMAIL = "regression.user@socialb.test";
const SUBMITTED_AT = new Date("2026-09-30T09:00:00.000Z");

function credential(overrides: Record<string, unknown> = {}) {
  return {
    id: "credential-submitted", siteId: "site-1", status: "submitted", confirmedAt: null, firstSubmittedAt: SUBMITTED_AT,
    secretRef: SECRET_REF, writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT",
    mutationIntentId: "registration-mutation-1", runId: "platform-run-original", intentId: "fulfillment:original",
    registrationPlanHash: "plan", registrationBindingHash: "binding", registrationOwnerIdentity: "owner",
    registrationLeaseId: "lease-1", registrationReceiptId: "receipt-1", registrationAuthorityPlanHash: "authority",
    emailAccountId: "mailbox-1", emailAccount: { status: "used", secretRef: MAIL_SECRET, email: EMAIL },
    ...overrides,
  };
}

function emptyLegacy(id: string) {
  return {
    ...credential({ id, status: "allocated", firstSubmittedAt: null, sourceLane: "LEGACY", mutationIntentId: null, runId: null, intentId: null }),
    registrationPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null, registrationLeaseId: null, registrationReceiptId: null,
    registrationAuthorityPlanHash: null, writerId: "legacy:SiteAccountCredential", emailAccountId: null, emailAccount: null, secretRef: `legacy-${id}`,
  };
}

const confirmed = (id: string) => credential({ id, status: "confirmed", confirmedAt: new Date("2026-09-01T00:00:00.000Z"), sourceLane: "VNEXT" });

function mutation(overrides: Record<string, unknown> = {}) {
  return {
    id: "registration-mutation-1", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE",
    settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
    siteId: "site-1", runId: "platform-run-original", fulfillmentRef: "fulfillment:original",
    ...overrides,
  };
}

function evidence(overrides: Partial<SubmittedAccountRecoveryEvidence> = {}): SubmittedAccountRecoveryEvidence {
  const selected = credential();
  return {
    projectId: "project-1", siteId: "site-1", credential: selected as never, mutation: mutation() as never,
    expectedSettlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "INDETERMINATE"),
    originalAttempt: { siteId: "site-1", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-1" } } },
    siteCredentials: [selected, emptyLegacy("legacy-1")] as never,
    runningSiteAttempt: false, unfinishedPlatformAccount: false,
    ...overrides,
  };
}

const site = (accountCredentials: unknown[]) => ({ domain: "socialb.test", accountCredentials, loginEntrypointEvidence: [{ targetUrl: "https://socialb.test/login", evidenceHash: "login-evidence" }] }) as never;

describe("C2 eligibility: every condition has its own refusal", () => {
  it("the baseline evidence is eligible (guards every negative below)", () => {
    expect(submittedAccountRecoveryRefusal(evidence())).toBeNull();
  });

  it.each<[string, Partial<SubmittedAccountRecoveryEvidence>, string]>([
    ["a wrong credential id (nothing found for the selected id)", { credential: null }, "CREDENTIAL_NOT_FOUND"],
    ["a credential that lives on another site", { credential: credential({ siteId: "site-elsewhere" }) as never }, "CREDENTIAL_SITE_MISMATCH"],
    ["LEGACY sourceLane", { credential: credential({ sourceLane: "LEGACY" }) as never }, "CREDENTIAL_LANE_NOT_VNEXT"],
    ["an absent sourceLane", { credential: credential({ sourceLane: undefined }) as never }, "CREDENTIAL_LANE_NOT_VNEXT"],
    ["status invalid", { credential: credential({ status: "invalid" }) as never }, "CREDENTIAL_INVALID"],
    ["status confirmed", { credential: credential({ status: "confirmed" }) as never }, "CREDENTIAL_CONFIRMED"],
    ["status allocated (with a first submission)", { credential: credential({ status: "allocated" }) as never }, "CREDENTIAL_NOT_SUBMITTED"],
    ["an unknown status", { credential: credential({ status: "weird" }) as never }, "CREDENTIAL_NOT_SUBMITTED"],
    ["confirmedAt set while status says submitted", { credential: credential({ confirmedAt: new Date() }) as never }, "CREDENTIAL_CONFIRMED"],
    ["firstSubmittedAt null", { credential: credential({ firstSubmittedAt: null }) as never }, "CREDENTIAL_SUBMISSION_MISSING"],
    ["firstSubmittedAt undefined", { credential: credential({ firstSubmittedAt: undefined }) as never }, "CREDENTIAL_SUBMISSION_MISSING"],
    ["firstSubmittedAt a string rather than a Date", { credential: credential({ firstSubmittedAt: "2026-09-30T09:00:00.000Z" }) as never }, "CREDENTIAL_SUBMISSION_MISSING"],
    ["secretRef null", { credential: credential({ secretRef: null }) as never }, "CREDENTIAL_SECRET_MISSING"],
    ["secretRef empty", { credential: credential({ secretRef: "" }) as never }, "CREDENTIAL_SECRET_MISSING"],
    ["a mailbox that is no longer usable", { credential: credential({ emailAccount: { status: "banned", secretRef: MAIL_SECRET } }) as never }, "CREDENTIAL_NOT_RECOVERABLE"],
    ["a mailbox without a secret", { credential: credential({ emailAccount: { status: "used", secretRef: null } }) as never }, "CREDENTIAL_NOT_RECOVERABLE"],
    ["a provisioning secret whose registration binding is gone", { credential: credential({ registrationBindingHash: null }) as never }, "CREDENTIAL_NOT_RECOVERABLE"],
    ["a provisioning secret whose plan hash is gone", { credential: credential({ registrationPlanHash: null }) as never }, "CREDENTIAL_NOT_RECOVERABLE"],
    ["no mutation row", { mutation: null }, "INTENT_MISSING"],
    ["a credential with no mutationIntentId", { credential: credential({ mutationIntentId: null }) as never }, "INTENT_MISSING"],
    ["a mutation row that is not the credential's intent", { mutation: mutation({ id: "registration-mutation-2" }) as never }, "INTENT_MISSING"],
    ["a LOGIN_SUBMIT intent", { mutation: mutation({ operation: "LOGIN_SUBMIT" }) as never }, "INTENT_NOT_REGISTRATION"],
    ["an EMAIL_VERIFICATION_SUBMIT intent", { mutation: mutation({ operation: "EMAIL_VERIFICATION_SUBMIT" }) as never }, "INTENT_NOT_REGISTRATION"],
    ["a PLACEMENT_WRITE intent", { mutation: mutation({ operation: "PLACEMENT_WRITE" }) as never }, "INTENT_NOT_REGISTRATION"],
    ["reconciliationCode EFFECT_ABSENT", { mutation: mutation({ reconciliationCode: "EFFECT_ABSENT" }) as never }, "INTENT_NOT_INDETERMINATE"],
    ["reconciliationCode REGISTRATION_COMPLETED", { mutation: mutation({ reconciliationCode: "REGISTRATION_COMPLETED" }) as never }, "INTENT_NOT_INDETERMINATE"],
    ["reconciliationCode EFFECT_EXISTS", { mutation: mutation({ reconciliationCode: "EFFECT_EXISTS" }) as never }, "INTENT_NOT_INDETERMINATE"],
    ["a null reconciliationCode", { mutation: mutation({ reconciliationCode: null }) as never }, "INTENT_NOT_INDETERMINATE"],
    ["status DISPATCHED", { mutation: mutation({ status: "DISPATCHED" }) as never }, "INTENT_NOT_INDETERMINATE"],
    ["status RECONCILIATION_REQUIRED", { mutation: mutation({ status: "RECONCILIATION_REQUIRED" }) as never }, "INTENT_NOT_INDETERMINATE"],
    ["a null settlement receipt", { mutation: mutation({ settlementReceiptRef: null }) as never }, "INTENT_RECEIPT_MISMATCH"],
    ["an arbitrary settlement receipt", { mutation: mutation({ settlementReceiptRef: "whatever" }) as never }, "INTENT_RECEIPT_MISMATCH"],
    ["the EFFECT_EXISTS reconciliation receipt of the same intent", { mutation: mutation({ settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-1", "EFFECT_EXISTS") }) as never }, "INTENT_RECEIPT_MISMATCH"],
    ["the REGISTRATION_COMPLETED settlement receipt of the same intent", { mutation: mutation({ settlementReceiptRef: mutationSettlementReceiptRef("registration-mutation-1", "REGISTRATION_COMPLETED") }) as never }, "INTENT_RECEIPT_MISMATCH"],
    ["the INDETERMINATE receipt of a different intent", { mutation: mutation({ settlementReceiptRef: mutationReconciliationReceiptRef("registration-mutation-9", "INDETERMINATE") }) as never }, "INTENT_RECEIPT_MISMATCH"],
    ["no expected receipt computed by the caller", { expectedSettlementReceiptRef: null }, "INTENT_RECEIPT_MISMATCH"],
    ["an intent on another site", { mutation: mutation({ siteId: "site-elsewhere" }) as never }, "INTENT_LINEAGE_MISMATCH"],
    ["an intent from another runId", { mutation: mutation({ runId: "platform-run-other" }) as never }, "INTENT_LINEAGE_MISMATCH"],
    ["an intent from another fulfillmentRef", { mutation: mutation({ fulfillmentRef: "fulfillment:other" }) as never }, "INTENT_LINEAGE_MISMATCH"],
    ["a credential with no runId", { credential: credential({ runId: null }) as never, mutation: mutation({ runId: null }) as never }, "INTENT_LINEAGE_MISMATCH"],
    ["a credential with no intentId", { credential: credential({ intentId: null }) as never, mutation: mutation({ fulfillmentRef: "" }) as never }, "INTENT_LINEAGE_MISMATCH"],
    ["no original attempt", { originalAttempt: null }, "ORIGINAL_RUN_LINEAGE_MISSING"],
    ["an original attempt that belongs to no project run", { originalAttempt: { siteId: "site-1", status: "TERMINAL", conveyor: { projectRun: null } } }, "ORIGINAL_RUN_LINEAGE_MISSING"],
    ["an original attempt with no site", { originalAttempt: { siteId: null, status: "TERMINAL", conveyor: { projectRun: { projectId: "project-1" } } } }, "ORIGINAL_RUN_SITE_MISMATCH"],
    ["an original attempt on another site", { originalAttempt: { siteId: "site-elsewhere", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-1" } } } }, "ORIGINAL_RUN_SITE_MISMATCH"],
    ["an original run from a different project", { originalAttempt: { siteId: "site-1", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-2" } } } }, "PROJECT_LINEAGE_MISMATCH"],
    ["an original attempt that is still PENDING", { originalAttempt: { siteId: "site-1", status: "PENDING", conveyor: { projectRun: { projectId: "project-1" } } } }, "ORIGINAL_ATTEMPT_NOT_TERMINAL"],
    ["an original attempt that is still RUNNING", { originalAttempt: { siteId: "site-1", status: "RUNNING", conveyor: { projectRun: { projectId: "project-1" } } } }, "ORIGINAL_ATTEMPT_NOT_TERMINAL"],
    ["a second submitted credential on the site", { siteCredentials: [credential(), credential({ id: "credential-second" })] as never }, "SITE_CREDENTIAL_CONFLICT"],
    ["a second VNEXT allocated (never submitted) credential on the site", { siteCredentials: [credential(), credential({ id: "credential-alloc", status: "allocated", firstSubmittedAt: null })] as never }, "SITE_CREDENTIAL_CONFLICT"],
    ["a confirmed credential on the site", { siteCredentials: [credential(), confirmed("credential-confirmed")] as never }, "SITE_CREDENTIAL_CONFLICT"],
    ["a non-empty LEGACY credential on the site", { siteCredentials: [credential(), { ...emptyLegacy("legacy-used"), status: "submitted", firstSubmittedAt: SUBMITTED_AT }] as never }, "SITE_CREDENTIAL_CONFLICT"],
    ["a RUNNING attempt on the site", { runningSiteAttempt: true }, "SITE_ATTEMPT_RUNNING"],
    ["an unfinished platform account for the credential", { unfinishedPlatformAccount: true }, "PLATFORM_ACCOUNT_UNFINISHED"],
  ])("refuses %s", (_label, overrides, code) => {
    expect(submittedAccountRecoveryRefusal(evidence(overrides))).toBe(code);
  });

  it("does not let empty LEGACY allocations or an invalid row beside the credential block eligibility", () => {
    const invalid = credential({ id: "credential-invalid", status: "invalid" });
    expect(submittedAccountRecoveryRefusal(evidence({ siteCredentials: [credential(), emptyLegacy("l1"), emptyLegacy("l2"), invalid] as never }))).toBeNull();
  });

  it("every refusal is a stable code drawn from one vocabulary, and each failing condition maps to a distinct code", () => {
    const cases: Array<Partial<SubmittedAccountRecoveryEvidence>> = [
      { credential: null }, { credential: credential({ siteId: "x" }) as never }, { credential: credential({ sourceLane: "LEGACY" }) as never },
      { credential: credential({ status: "invalid" }) as never }, { credential: credential({ status: "confirmed" }) as never },
      { credential: credential({ status: "allocated" }) as never }, { credential: credential({ firstSubmittedAt: null }) as never },
      { credential: credential({ secretRef: null }) as never }, { credential: credential({ registrationBindingHash: null }) as never },
      { mutation: null }, { mutation: mutation({ operation: "LOGIN_SUBMIT" }) as never }, { mutation: mutation({ reconciliationCode: "EFFECT_ABSENT" }) as never },
      { mutation: mutation({ settlementReceiptRef: "x" }) as never }, { mutation: mutation({ runId: "x" }) as never },
      { originalAttempt: null }, { originalAttempt: { siteId: "x", status: "TERMINAL", conveyor: { projectRun: { projectId: "project-1" } } } },
      { originalAttempt: { siteId: "site-1", status: "TERMINAL", conveyor: { projectRun: { projectId: "p2" } } } },
      { originalAttempt: { siteId: "site-1", status: "RUNNING", conveyor: { projectRun: { projectId: "project-1" } } } },
      { siteCredentials: [credential(), credential({ id: "second" })] as never }, { runningSiteAttempt: true }, { unfinishedPlatformAccount: true },
    ];
    const codes = cases.map((overrides) => submittedAccountRecoveryRefusal(evidence(overrides)));
    expect(codes.every((code) => typeof code === "string" && /^[A-Z_]+$/u.test(code))).toBe(true);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("reports the first failing condition deterministically when several fail at once", () => {
    const multi = evidence({ credential: credential({ status: "confirmed", secretRef: null, sourceLane: "LEGACY" }) as never, runningSiteAttempt: true, unfinishedPlatformAccount: true });
    expect(submittedAccountRecoveryRefusal(multi)).toBe("CREDENTIAL_LANE_NOT_VNEXT");
    expect(submittedAccountRecoveryRefusal(multi)).toBe(submittedAccountRecoveryRefusal(multi));
  });

  it("does not mutate its input", () => {
    const input = evidence();
    const before = JSON.stringify(input);
    submittedAccountRecoveryRefusal(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("C1 nothing is auto-selected", () => {
  it("counts a submitted-indeterminate site as unresolved without a selector, even beside empty LEGACY and invalid rows", () => {
    const target = site([credential(), emptyLegacy("l1"), credential({ id: "credential-invalid", status: "invalid" })]);
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(1);
    expect(domainBatchAccountAuthorityRefusal({ account: "fresh" }, target, resolveProjectAccountCapability(target), "FRESH_REGISTRATION"))
      .toBe("DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
  });

  it.each([
    ["an empty selector string", ""],
    ["a selector with different case", "Credential-Submitted"],
    ["a selector with trailing whitespace", "credential-submitted "],
    ["another credential's id", "credential-other"],
  ])("does not offer the credential for %s", (_label, selected) => {
    expect(resolveSubmittedAccountRecoveryCapability(site([credential()]), selected))
      .toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
  });

  it("never turns the selector into an account for a site whose only credential is invalid or an empty allocation", () => {
    // C6: opt-in recovery capability blocks (never returns existing or fresh); ordinary capability stays fresh.
    expect(resolveSubmittedAccountRecoveryCapability(site([credential({ status: "invalid" })]), "credential-submitted"))
      .toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
    expect(resolveSubmittedAccountRecoveryCapability(site([emptyLegacy("l1")]), "l1"))
      .toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
    expect(resolveProjectAccountCapability(site([credential({ status: "invalid" })]))).toEqual({ state: "fresh" });
    expect(resolveProjectAccountCapability(site([emptyLegacy("l1")]))).toEqual({ state: "fresh" });
  });

  it("never yields the recovered credential when a confirmed account already exists on the site", () => {
    // C6: opt-in recovery capability blocks when a confirmed account exists; ordinary capability keeps confirmed.
    const target = site([confirmed("credential-confirmed"), credential()]);
    expect(resolveSubmittedAccountRecoveryCapability(target, "credential-submitted"))
      .toEqual({ state: "blocked", reason: "submitted_account_recovery_required" });
    expect(resolveProjectAccountCapability(target)).toMatchObject({ state: "existing", account: { credentialId: "credential-confirmed" } });
  });
});

describe("C9 a submitted-indeterminate credential never leaves an ordinary fresh registration unfenced", () => {
  it("blocks and counts the unresolved predecessor when a submitted credential sits beside TWO confirmed accounts", () => {
    const target = site([confirmed("confirmed-a"), confirmed("confirmed-b"), credential()]);
    expect(resolveProjectAccountCapability(target)).toEqual({ state: "blocked" });
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(1);
  });

  it("D3: an allocated credential with firstSubmittedAt keeps plain blocked beside TWO confirmed accounts", () => {
    const capability = resolveProjectAccountCapability(site([confirmed("confirmed-a"), confirmed("confirmed-b"), credential({ status: "allocated" })]));
    expect(capability).toEqual({ state: "blocked" });
  });

  it("D3: an allocated VNEXT credential with firstSubmittedAt alone keeps fresh on resolveProjectAccountCapability", () => {
    expect(resolveProjectAccountCapability(site([credential({ status: "allocated" })]))).toEqual({ state: "fresh" });
  });

  it("leaves an existing confirmed account unchanged", () => {
    expect(resolveProjectAccountCapability(site([confirmed("credential-confirmed")]))).toMatchObject({ state: "existing", account: { credentialId: "credential-confirmed" } });
  });

  it("leaves a site with no credentials fresh", () => {
    expect(resolveProjectAccountCapability(site([]))).toEqual({ state: "fresh" });
    expect(resolveProjectAccountCapability({ domain: "socialb.test" } as never)).toEqual({ state: "fresh" });
  });

  it("does not block a fresh registration for empty LEGACY allocations alone", () => {
    expect(resolveProjectAccountCapability(site([emptyLegacy("l1"), emptyLegacy("l2")]))).toEqual({ state: "fresh" });
    expect(unresolvedSubmittedRegistrationCount(site([emptyLegacy("l1"), emptyLegacy("l2")]))).toBe(0);
  });

  it("does not block a fresh registration for an invalid VNEXT row alone", () => {
    expect(resolveProjectAccountCapability(site([credential({ status: "invalid" })]))).toEqual({ state: "fresh" });
    expect(resolveProjectAccountCapability(site([credential({ status: "invalid", confirmedAt: null, firstSubmittedAt: null })]))).toEqual({ state: "fresh" });
    expect(unresolvedSubmittedRegistrationCount(site([credential({ status: "invalid" })]))).toBe(0);
  });

  it("does not block a fresh registration for empty LEGACY allocations beside an invalid VNEXT row", () => {
    const target = site([emptyLegacy("l1"), credential({ status: "invalid" }), emptyLegacy("l2")]);
    expect(resolveProjectAccountCapability(target)).toEqual({ state: "fresh" });
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(0);
  });

  it("does not block a fresh registration for a never-submitted VNEXT allocation", () => {
    const target = site([credential({ status: "allocated", firstSubmittedAt: null })]);
    expect(resolveProjectAccountCapability(target)).toEqual({ state: "fresh" });
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(0);
  });
});

describe("C10 no secret value in any projection or refusal", () => {
  it("keeps secretRef, mail secret and email out of the capability projection for the selected recovery", () => {
    const capability = resolveSubmittedAccountRecoveryCapability(site([credential(), emptyLegacy("l1")]), "credential-submitted");
    expect(capability.state).toBe("existing");
    const text = JSON.stringify(capability);
    for (const secret of [SECRET_REF, "registration_provisioning_", MAIL_SECRET, EMAIL, "binding", "owner"]) expect(text).not.toContain(secret);
  });

  it("keeps every fixture secret out of every refusal code", () => {
    const overrides: Array<Partial<SubmittedAccountRecoveryEvidence>> = [
      { credential: credential({ siteId: "x" }) as never }, { credential: credential({ secretRef: null }) as never },
      { mutation: mutation({ runId: "x" }) as never }, { mutation: mutation({ settlementReceiptRef: SECRET_REF }) as never },
      { siteCredentials: [credential(), credential({ id: "second" })] as never }, { runningSiteAttempt: true },
    ];
    for (const override of overrides) {
      const code = submittedAccountRecoveryRefusal(evidence(override));
      expect(code).not.toBeNull();
      for (const secret of [SECRET_REF, MAIL_SECRET, EMAIL, "registration_provisioning_"]) expect(code).not.toContain(secret);
    }
  });

  it("does not leak the secret through the historical evidence ref of the recovery account", () => {
    const capability = resolveSubmittedAccountRecoveryCapability(site([credential()]), "credential-submitted");
    if (capability.state !== "existing") throw new Error("expected an existing capability");
    expect(capability.account.placementHint.historicalEvidenceRef).toMatch(/^candidate-canary:[a-f0-9]{64}$/u);
    expect(JSON.stringify(capability.account)).not.toContain(SECRET_REF);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Round 3. D3 + C5: main's unresolvedSubmittedRegistrationCount is a strict superset of isUnresolvedSubmittedBrowserCredential.
// ---------------------------------------------------------------------------------------------------------------------
const siteWithIntents = (accountCredentials: unknown[], placementMutationIntents: unknown) => ({
  domain: "socialb.test", accountCredentials, placementMutationIntents,
  loginEntrypointEvidence: [{ targetUrl: "https://socialb.test/login", evidenceHash: "login-evidence" }],
}) as never;
const BLOCKED = { state: "blocked", reason: "submitted_account_recovery_required" };
const indeterminate = { id: "registration-mutation-1", status: "SETTLED", reconciliationCode: "INDETERMINATE" };

describe("D3 the block applies to a VNEXT submitted credential with an INDETERMINATE or unknown registration intent", () => {
  it("counts as unresolved when the loaded intent is SETTLED/INDETERMINATE", () => {
    const target = siteWithIntents([credential()], [indeterminate]);
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(1);
    expect(resolveSubmittedAccountRecoveryCapability(target, "")).toEqual(BLOCKED);
  });

  it.each<[string, unknown]>([
    ["intents not loaded at all (undefined)", undefined],
    ["intents loaded as null", null],
    ["an empty intent list (the credential's intent is missing)", []],
    ["an intent list that holds only another site-row's intent (unmatched id)", [{ id: "registration-mutation-other", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }]],
    ["a matched intent with no status property", [{ id: "registration-mutation-1" }]],
    ["a matched intent with a null status", [{ id: "registration-mutation-1", status: null, reconciliationCode: "REGISTRATION_COMPLETED" }]],
    ["a matched SETTLED intent with no reconciliation code", [{ id: "registration-mutation-1", status: "SETTLED" }]],
    ["a matched SETTLED intent with a null reconciliation code", [{ id: "registration-mutation-1", status: "SETTLED", reconciliationCode: null }]],
  ])("fails closed (unresolvedSubmittedRegistrationCount > 0 and recovery selector-less blocked) for %s", (_label, intents) => {
    const target = siteWithIntents([credential()], intents);
    expect(unresolvedSubmittedRegistrationCount(target)).toBeGreaterThan(0);
    expect(resolveSubmittedAccountRecoveryCapability(target, "")).toEqual(BLOCKED);
  });

  it("fails closed when the credential has no mutationIntentId at all", () => {
    expect(unresolvedSubmittedRegistrationCount(siteWithIntents([credential({ mutationIntentId: null })], [indeterminate]))).toBe(1);
    expect(unresolvedSubmittedRegistrationCount(siteWithIntents([credential({ mutationIntentId: undefined })], []))).toBe(1);
    expect(resolveSubmittedAccountRecoveryCapability(siteWithIntents([credential({ mutationIntentId: null })], [indeterminate]), "")).toEqual(BLOCKED);
  });

  it.each<[string, Record<string, unknown>]>([
    ["REGISTRATION_COMPLETED", { status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }],
    ["EFFECT_ABSENT", { status: "SETTLED", reconciliationCode: "EFFECT_ABSENT" }],
    ["EFFECT_EXISTS", { status: "SETTLED", reconciliationCode: "EFFECT_EXISTS" }],
  ])("keeps main capability fresh and isUnresolvedSubmittedBrowserCredential false for a loaded SETTLED/%s intent", (_label, intent) => {
    const target = siteWithIntents([credential()], [{ id: "registration-mutation-1", ...intent }]);
    expect(resolveProjectAccountCapability(target)).toEqual({ state: "fresh" });
    expect(isUnresolvedSubmittedBrowserCredential(credential(), new Map([["registration-mutation-1", intent as never]]))).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ["DISPATCHED", { status: "DISPATCHED", reconciliationCode: null }],
    ["RECONCILIATION_REQUIRED", { status: "RECONCILIATION_REQUIRED", reconciliationCode: null }],
    ["PREPARED", { status: "PREPARED" }],
    ["DISPATCHED with a stray terminal-looking code", { status: "DISPATCHED", reconciliationCode: "REGISTRATION_COMPLETED" }],
  ])("3c: a submitted credential whose loaded intent is not yet SETTLED (%s) is unresolved and blocks fresh registration", (_label, intent) => {
    const target = siteWithIntents([credential()], [{ id: "registration-mutation-1", ...intent }]);
    expect(unresolvedSubmittedRegistrationCount(target)).toBeGreaterThan(0);
    expect(resolveSubmittedAccountRecoveryCapability(target, "")).toEqual(BLOCKED);
  });

  it("3c: a non-terminal intent blocks but is not recoverable (eligibility refuses it)", () => {
    for (const status of ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"]) {
      expect(submittedAccountRecoveryRefusal(evidence({ mutation: mutation({ status, reconciliationCode: null }) as never }))).toBe("INTENT_NOT_INDETERMINATE");
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["a submitted LEGACY row", { sourceLane: "LEGACY" }],
    ["a submitted row with no sourceLane", { sourceLane: undefined }],
    ["a VNEXT invalid row with a historical firstSubmittedAt", { status: "invalid" }],
    ["a VNEXT allocated row with firstSubmittedAt", { status: "allocated" }],
    ["a VNEXT submitted row with no firstSubmittedAt", { firstSubmittedAt: null }],
    ["a VNEXT submitted row with confirmedAt set but not confirmed status", { confirmedAt: new Date("2026-09-01T00:00:00.000Z"), status: "submitted" }],
  ])("isUnresolvedSubmittedBrowserCredential is false and resolveProjectAccountCapability carries no recovery reason for %s", (_label, overrides) => {
    const row = credential(overrides);
    expect(isUnresolvedSubmittedBrowserCredential(row, null)).toBe(false);
    const capability = resolveProjectAccountCapability(siteWithIntents([row], undefined));
    expect(capability).not.toEqual(BLOCKED);
    expect(capability).not.toHaveProperty("reason");
  });

  it("a submitted credential beside two confirmed accounts stays blocked and counted even when its intent is unknown", () => {
    const target = siteWithIntents([confirmed("confirmed-a"), confirmed("confirmed-b"), credential()], []);
    expect(resolveProjectAccountCapability(target)).toEqual({ state: "blocked" });
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(1);
  });

  it("a known non-indeterminate intent beside two confirmed accounts gives plain blocked", () => {
    const capability = resolveProjectAccountCapability(siteWithIntents([confirmed("confirmed-a"), confirmed("confirmed-b"), credential()], [{ id: "registration-mutation-1", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED" }]));
    expect(capability).toEqual({ state: "blocked" });
  });
});

describe("T the exact socialb site shape", () => {
  const invalidWithLineage = () => credential({
    id: "credential-invalid-lineage", status: "invalid", firstSubmittedAt: null, mutationIntentId: "registration-mutation-0", runId: "platform-run-0",
    intentId: "fulfillment:0", registrationLeaseId: "lease-0", registrationReceiptId: "receipt-0",
  });
  const shape = () => [emptyLegacy("legacy-1"), emptyLegacy("legacy-2"), invalidWithLineage(), credential()];

  it("capability: the shape has unresolvedSubmittedRegistrationCount 1 without a selector, and is the existing capability for exactly the selected row", () => {
    const target = siteWithIntents(shape(), [indeterminate]);
    expect(unresolvedSubmittedRegistrationCount(target)).toBe(1);
    expect(resolveSubmittedAccountRecoveryCapability(target, "")).toEqual(BLOCKED);
    expect(resolveSubmittedAccountRecoveryCapability(target, "credential-submitted"))
      .toMatchObject({ state: "existing", account: { credentialId: "credential-submitted" } });
  });

  it("capability: the invalid lineage row is never itself selectable", () => {
    expect(resolveSubmittedAccountRecoveryCapability(siteWithIntents(shape(), [indeterminate]), "credential-invalid-lineage")).toEqual(BLOCKED);
  });

  it("eligibility: the shape is admitted, also with the registration lease past its expiry (the lease is not an input here)", () => {
    expect(submittedAccountRecoveryRefusal(evidence({ siteCredentials: shape() as never }))).toBeNull();
    expect(submittedAccountRecoveryRefusal(evidence({ siteCredentials: [...shape()].reverse() as never }))).toBeNull();
  });

  it("eligibility: an invalid row is ignored however much lineage it carries", () => {
    for (const overrides of [{}, { firstSubmittedAt: SUBMITTED_AT }, { confirmedAt: new Date() }, { secretRef: null }, { sourceLane: "LEGACY" }]) {
      expect(submittedAccountRecoveryRefusal(evidence({ siteCredentials: [credential(), emptyLegacy("l1"), { ...invalidWithLineage(), ...overrides }] as never }))).toBeNull();
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["runId", { runId: "platform-run-x" }], ["intentId", { intentId: "fulfillment:x" }], ["mutationIntentId", { mutationIntentId: "m-x" }],
    ["firstSubmittedAt", { firstSubmittedAt: SUBMITTED_AT }], ["registrationPlanHash", { registrationPlanHash: "p" }],
    ["registrationAuthorityPlanHash", { registrationAuthorityPlanHash: "a" }], ["registrationBindingHash", { registrationBindingHash: "b" }],
    ["registrationOwnerIdentity", { registrationOwnerIdentity: "o" }], ["registrationLeaseId", { registrationLeaseId: "l" }],
    ["registrationReceiptId", { registrationReceiptId: "r" }], ["confirmedAt", { confirmedAt: new Date() }],
    ["status submitted", { status: "submitted" }], ["status confirmed", { status: "confirmed", confirmedAt: new Date() }], ["sourceLane VNEXT", { sourceLane: "VNEXT" }],
  ])("eligibility: a LEGACY-looking row that carries %s is a genuine competitor (SITE_CREDENTIAL_CONFLICT)", (_label, overrides) => {
    expect(submittedAccountRecoveryRefusal(evidence({ siteCredentials: [credential(), emptyLegacy("l1"), { ...emptyLegacy("legacy-busy"), ...overrides }] as never }))).toBe("SITE_CREDENTIAL_CONFLICT");
  });

  it("eligibility: a second submitted row and a confirmed row still refuse, even beside the socialb shape", () => {
    expect(submittedAccountRecoveryRefusal(evidence({ siteCredentials: [...shape(), credential({ id: "credential-second" })] as never }))).toBe("SITE_CREDENTIAL_CONFLICT");
    expect(submittedAccountRecoveryRefusal(evidence({ siteCredentials: [...shape(), confirmed("credential-confirmed")] as never }))).toBe("SITE_CREDENTIAL_CONFLICT");
  });

  it("C10: nothing secret leaks through the projection of the shape", () => {
    const text = JSON.stringify(resolveSubmittedAccountRecoveryCapability(siteWithIntents(shape(), [indeterminate]), "credential-submitted"));
    for (const secret of [SECRET_REF, MAIL_SECRET, EMAIL, "lease-0", "receipt-0"]) expect(text).not.toContain(secret);
  });
});

describe("a confirmed account without a navigable login entrypoint is never fresh", () => {
  const noEvidence = (credentials: unknown[]) => ({ domain: "socialb.test", accountCredentials: credentials, placementMutationIntents: [], loginEntrypointEvidence: [] }) as never;
  it("blocks when one confirmed account is the only credential (main shape)", () => {
    expect(resolveProjectAccountCapability(noEvidence([confirmed("credential-confirmed")]))).toEqual({ state: "blocked" });
  });
  it("keeps a confirmed account + unresolved submitted credential without login evidence blocked, never fresh or existing", () => {
    const capability = resolveProjectAccountCapability(noEvidence([confirmed("credential-confirmed"), credential()]));
    expect(capability).not.toEqual({ state: "fresh" });
    expect(capability).not.toMatchObject({ state: "existing" });
  });
  it("an unsafe login entrypoint (other host) is treated as no evidence", () => {
    const capability = resolveProjectAccountCapability({ domain: "socialb.test", accountCredentials: [confirmed("credential-confirmed")], placementMutationIntents: [], loginEntrypointEvidence: [{ targetUrl: "https://evil.test/login", evidenceHash: "h" }] } as never);
    expect(capability).toEqual({ state: "blocked" });
  });
});
