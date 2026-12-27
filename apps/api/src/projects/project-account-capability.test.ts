import { describe, expect, it } from "vitest";
import { loginProofEvidenceRole, LOGIN_PROOF_FORM_EXTRACTION } from "../platform/platform-vnext-login-proof-adapter";
import { projectAccountRef, resolveLoginProofAccountCapability, resolveProjectAccountCapability } from "./project-account-capability";

function credential(overrides: Record<string, unknown> = {}) {
  return {
    id: "credential-1",
    status: "submitted",
    confirmedAt: null,
    firstSubmittedAt: new Date("2026-09-06T22:16:21.642Z"),
    secretRef: "secret-ref",
    writerId: "platform-fulfillment-registration-resource",
    sourceLane: "VNEXT",
    mutationIntentId: "mutation-1",
    runId: "old-run",
    intentId: "old-intent",
    registrationPlanHash: "plan",
    registrationBindingHash: "binding",
    registrationOwnerIdentity: "owner",
    registrationLeaseId: "lease",
    registrationReceiptId: "receipt",
    emailAccountId: "mailbox-1",
    emailAccount: { status: "available", secretRef: "mail-secret" },
    ...overrides,
  };
}

describe("resolveProjectAccountCapability", () => {
  it("keeps a site fresh when prior browser registration credentials were submitted but never confirmed", () => {
    const result = resolveProjectAccountCapability({
      domain: "blog-fixture-a.example",
      accountCredentials: [
        credential({ id: "stale-1" }),
        credential({ id: "stale-2", emailAccountId: "mailbox-2" }),
      ],
      loginEntrypointEvidence: [],
    } as never);

    expect(result).toEqual({ state: "fresh" });
  });

  it("still blocks ambiguous confirmed credentials", () => {
    const result = resolveProjectAccountCapability({
      domain: "blog-fixture-a.example",
      accountCredentials: [
        credential({ id: "confirmed-1", status: "confirmed", confirmedAt: new Date("2026-09-07T00:00:00.000Z") }),
        credential({ id: "confirmed-2", status: "confirmed", confirmedAt: new Date("2026-09-07T00:01:00.000Z") }),
      ],
      loginEntrypointEvidence: [{ targetUrl: "https://blog-fixture-a.example/sign-in", evidenceHash: "hash" }],
    } as never);

    expect(result).toEqual({ state: "blocked" });
  });
});

// Root1425 EXISTING_ACCOUNT_LOGIN_PROOF. Synthetic values only: no real site, mailbox or secret.
const PROOF_DOMAIN = "proof-site.example";
const TARGET_ID = "credential-proof-target";
const TARGET_REF = projectAccountRef(TARGET_ID);
const LOGIN_URL = `https://${PROOF_DOMAIN}/sign-in`;
const PROVISIONING_REF = "registration_provisioning_0123456789abcdef01234567";
const TYPED_PLACEHOLDER_REF = `fulfillment_auth_${"a".repeat(40)}`;

function target(overrides: Record<string, unknown> = {}) {
  return credential({ id: TARGET_ID, mutationIntentId: "mutation-target", runId: "run-original", intentId: "fulfillment-original", ...overrides });
}

function confirmedSibling(overrides: Record<string, unknown> = {}) {
  return credential({
    id: "credential-confirmed-sibling",
    status: "confirmed",
    confirmedAt: new Date("2026-09-07T00:00:00.000Z"),
    mutationIntentId: "mutation-sibling",
    runId: "run-sibling",
    intentId: "fulfillment-sibling",
    emailAccountId: "mailbox-sibling",
    emailAccount: { status: "used", secretRef: "mail-secret-sibling" },
    ...overrides,
  });
}

function emptyLegacyAllocation(overrides: Record<string, unknown> = {}) {
  return {
    id: "credential-empty-legacy",
    status: "allocated",
    confirmedAt: null,
    firstSubmittedAt: null,
    secretRef: null,
    writerId: "legacy-writer",
    sourceLane: "LEGACY",
    mutationIntentId: null,
    runId: null,
    intentId: null,
    registrationPlanHash: null,
    registrationBindingHash: null,
    registrationOwnerIdentity: null,
    registrationLeaseId: null,
    registrationReceiptId: null,
    emailAccountId: null,
    emailAccount: null,
    ...overrides,
  };
}

function cleanTypedApiPlaceholder(overrides: Record<string, unknown> = {}) {
  return {
    id: "credential-typed-placeholder",
    status: "allocated",
    confirmedAt: null,
    firstSubmittedAt: null,
    secretRef: TYPED_PLACEHOLDER_REF,
    writerId: "platform-fulfillment-registration-resource",
    sourceLane: "VNEXT",
    mutationIntentId: null,
    runId: "run-typed",
    intentId: "fulfillment-typed",
    registrationPlanHash: null,
    registrationBindingHash: null,
    registrationOwnerIdentity: null,
    registrationLeaseId: null,
    registrationReceiptId: null,
    emailAccountId: null,
    emailAccount: null,
    ...overrides,
  };
}

function proofSite(overrides: Record<string, unknown> = {}) {
  return {
    domain: PROOF_DOMAIN,
    accountCredentials: [target()],
    loginEntrypointEvidence: [{ targetUrl: LOGIN_URL, evidenceHash: "login-evidence-hash" }],
    placementMutationIntents: [],
    ...overrides,
  };
}

function proof(site: Record<string, unknown>, accountRef = TARGET_REF) {
  return resolveLoginProofAccountCapability(site as never, accountRef);
}

function blockedWith(reason: string) {
  return { state: "blocked", reason };
}

const EXPECTED_PROVEN_ACCOUNT = {
  domain: PROOF_DOMAIN,
  credentialId: TARGET_ID,
  credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
  loginEntrypoint: LOGIN_URL,
  loginIdentifierRef: "EMAIL",
  placementHint: {
    historicalEvidenceRef: "login-evidence-hash",
    accountLineage: "ACCOUNT_LINEAGE_UNKNOWN",
    allowCurrentDiscovery: true,
  },
};

describe("resolveLoginProofAccountCapability (Root1425 EXISTING_ACCOUNT_LOGIN_PROOF)", () => {
  it("refuses any substantive unused VNEXT sibling, not just accounts that may already exist", () => {
    expect(proof(proofSite({ accountCredentials: [target(), credential({ id: "credential-never-admitted", status: "allocated", firstSubmittedAt: null, mutationIntentId: null, runId: "run-never", intentId: "fulfillment-never" })] })))
      .toEqual({ state: "blocked", reason: "LOGIN_PROOF_ACCOUNT_AMBIGUOUS" });
  });

  describe("existing", () => {
    it("admits exactly one bound recoverable submitted credential with its mailbox secretRef and a same-host https login entrypoint", () => {
      const result = proof(proofSite());

      expect(result).toEqual({ state: "existing", account: EXPECTED_PROVEN_ACCOUNT });
      expect(result.state === "existing" && projectAccountRef(result.account.credentialId)).toBe(TARGET_REF);
    });

    it("returns the same account shape the default capability returns for that account once confirmed", () => {
      const proven = proof(proofSite());
      const confirmedDefault = resolveProjectAccountCapability(proofSite({
        accountCredentials: [target({ status: "confirmed", confirmedAt: new Date("2026-09-08T00:00:00.000Z") })],
      }) as never);

      expect(confirmedDefault.state).toBe("existing");
      expect(proven).toEqual(confirmedDefault);
    });

    // Start-time capability only: the claim-time conveyor preflight (assertLoginProofSubject) still refuses any
    // unresolved REGISTRATION_SUBMIT on the site, including the target's own.
    // Review fix (start = preflight): the subject's own still-unresolved REGISTRATION_SUBMIT may yet create the account,
    // so start refuses it as ambiguous, exactly like the use-time preflight.
    it("refuses a subject whose own REGISTRATION_SUBMIT is still unresolved (by mutationIntentId or by run and fulfillment)", () => {
      const byMutation = proof(proofSite({
        placementMutationIntents: [{ id: "mutation-target", runId: "run-original", fulfillmentRef: "fulfillment-original", operation: "REGISTRATION_SUBMIT", status: "RECONCILIATION_REQUIRED" }],
      }));
      const byRunAndFulfillment = proof(proofSite({
        accountCredentials: [target({ mutationIntentId: null })],
        placementMutationIntents: [{ id: "mutation-unlinked", runId: "run-original", fulfillmentRef: "fulfillment-original", operation: "REGISTRATION_SUBMIT", status: "DISPATCHED" }],
      }));

      expect(byMutation).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
      expect(byRunAndFulfillment).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });

    it.each([
      ["reserved"],
      ["used"],
    ])("admits a mailbox in status %s", (mailboxStatus) => {
      expect(proof(proofSite({
        accountCredentials: [target({ emailAccount: { status: mailboxStatus, secretRef: "mail-secret" } })],
      }))).toEqual({ state: "existing", account: EXPECTED_PROVEN_ACCOUNT });
    });

    it("admits a registration_provisioning secretRef that carries the full original registration lineage", () => {
      expect(proof(proofSite({ accountCredentials: [target({ secretRef: PROVISIONING_REF })] })))
        .toEqual({ state: "existing", account: EXPECTED_PROVEN_ACCOUNT });
    });

    it("admits a www. login entrypoint as the same host", () => {
      const result = proof(proofSite({ loginEntrypointEvidence: [{ targetUrl: `https://www.${PROOF_DOMAIN}/sign-in`, evidenceHash: "login-evidence-hash" }] }));

      expect(result).toEqual({ state: "existing", account: { ...EXPECTED_PROVEN_ACCOUNT, loginEntrypoint: `https://www.${PROOF_DOMAIN}/sign-in` } });
    });

    it.each([
      ["a never-submitted empty legacy allocation", emptyLegacyAllocation()],
      ["a clean typed-API pre-submit placeholder", cleanTypedApiPlaceholder()],
      ["an invalid row that was once submitted and confirmed", confirmedSibling({ id: "credential-invalid", status: "invalid", firstSubmittedAt: new Date("2026-09-01T00:00:00.000Z") })],
    ])("is not made ambiguous by %s", (_label, sibling) => {
      expect(proof(proofSite({ accountCredentials: [target(), sibling] })))
        .toEqual({ state: "existing", account: EXPECTED_PROVEN_ACCOUNT });
    });

    it.each([
      ["a settled REGISTRATION_SUBMIT of another run", { id: "mutation-other", runId: "run-other", fulfillmentRef: "fulfillment-other", operation: "REGISTRATION_SUBMIT", status: "SETTLED" }],
      ["an unresolved non-registration intent of another run", { id: "mutation-login", runId: "run-other", fulfillmentRef: "fulfillment-other", operation: "LOGIN_SUBMIT", status: "DISPATCHED" }],
    ])("is not made ambiguous by %s", (_label, intent) => {
      expect(proof(proofSite({ placementMutationIntents: [intent] })))
        .toEqual({ state: "existing", account: EXPECTED_PROVEN_ACCOUNT });
    });
  });

  describe("LOGIN_PROOF_ACCOUNT_NOT_BOUND", () => {
    it("never treats a site without accounts as fresh", () => {
      expect(proof(proofSite({ accountCredentials: [] }))).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_NOT_BOUND"));
      expect(proof(proofSite({ accountCredentials: undefined }))).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_NOT_BOUND"));
    });

    it.each([
      ["the ref of another account", projectAccountRef("credential-other")],
      ["a well-formed ref that matches nothing", `account-ref:${"0".repeat(64)}`],
      ["the raw credential id instead of its opaque ref", TARGET_ID],
      ["the ref of a credential that belongs to another site", projectAccountRef("credential-on-another-site")],
    ])("refuses %s", (_label, accountRef) => {
      const site = proofSite({ accountCredentials: [target(), emptyLegacyAllocation()] });

      expect(proof(site, accountRef)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_NOT_BOUND"));
    });

    it("binds only the account the ref names, never a sibling that would otherwise qualify", () => {
      const otherSite = proofSite({ accountCredentials: [target({ id: "credential-on-another-site" })] });

      expect(proof(otherSite)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_NOT_BOUND"));
      expect(proof(otherSite, projectAccountRef("credential-on-another-site")).state).toBe("existing");
    });

    it("refuses two rows bound by the same ref (impossible for unique ids) instead of choosing one", () => {
      const site = proofSite({ accountCredentials: [target(), target({ emailAccountId: "mailbox-duplicate" })] });

      expect(proof(site)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_NOT_BOUND"));
    });

    it.each([
      ["an invalid row", target({ status: "invalid" })],
      ["an empty legacy allocation", emptyLegacyAllocation({ id: TARGET_ID })],
      ["a clean typed-API placeholder", cleanTypedApiPlaceholder({ id: TARGET_ID })],
    ])("never binds %s", (_label, bound) => {
      expect(proof(proofSite({ accountCredentials: [bound] }))).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_NOT_BOUND"));
    });
  });

  describe("LOGIN_PROOF_ACCOUNT_AMBIGUOUS", () => {
    it.each([
      ["a confirmed sibling", confirmedSibling()],
      ["a sibling whose confirmedAt is set while its status lags", confirmedSibling({ status: "submitted" })],
      ["a sibling marked confirmed without confirmedAt or firstSubmittedAt", confirmedSibling({ confirmedAt: null, firstSubmittedAt: null })],
      ["an allocated sibling whose only trace is confirmedAt", confirmedSibling({ status: "allocated", firstSubmittedAt: null })],
      ["another submitted sibling", credential({ id: "credential-submitted-sibling", runId: "run-sibling", intentId: "fulfillment-sibling", mutationIntentId: "mutation-sibling" })],
      ["a submitted sibling whose firstSubmittedAt is missing", credential({ id: "credential-submitted-sibling", firstSubmittedAt: null, runId: "run-sibling", intentId: "fulfillment-sibling", mutationIntentId: "mutation-sibling" })],
      ["a dispatched sibling (firstSubmittedAt) still marked allocated", credential({ id: "credential-dispatched-sibling", status: "allocated", runId: "run-sibling", intentId: "fulfillment-sibling", mutationIntentId: "mutation-sibling" })],
    ])("refuses when the site has %s", (_label, sibling) => {
      expect(proof(proofSite({ accountCredentials: [target(), sibling] }))).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });

    it.each([
      ["PREPARED"],
      ["DISPATCHED"],
      ["RECONCILIATION_REQUIRED"],
    ])("refuses an unprojected %s REGISTRATION_SUBMIT intent of another run", (status) => {
      const site = proofSite({
        placementMutationIntents: [{ id: "mutation-foreign", runId: "run-foreign", fulfillmentRef: "fulfillment-foreign", operation: "REGISTRATION_SUBMIT", status }],
      });

      expect(proof(site)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });

    it("refuses an admitted registration whose allocation was never projected as submitted", () => {
      const site = proofSite({
        accountCredentials: [target(), credential({ id: "credential-admitted", status: "allocated", firstSubmittedAt: null, mutationIntentId: null, runId: "run-admitted", intentId: "fulfillment-admitted" })],
        placementMutationIntents: [{ id: "mutation-admitted", runId: "run-admitted", fulfillmentRef: "fulfillment-admitted", operation: "REGISTRATION_SUBMIT", status: "DISPATCHED" }],
      });

      expect(proof(site)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });

    it("refuses a bound never-dispatched target while another account was submitted on the site", () => {
      const site = proofSite({
        accountCredentials: [
          target({ status: "allocated", firstSubmittedAt: null }),
          credential({ id: "credential-submitted-sibling", runId: "run-sibling", intentId: "fulfillment-sibling", mutationIntentId: "mutation-sibling" }),
        ],
      });

      expect(proof(site)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });

    it("refuses the proof of a confirmed sibling while an unconfirmed submitted account also exists", () => {
      const site = proofSite({ accountCredentials: [target(), confirmedSibling()] });

      expect(proof(site, projectAccountRef("credential-confirmed-sibling"))).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });
  });

  describe("LOGIN_PROOF_ACCOUNT_NOT_SUBMITTED", () => {
    it.each([
      ["a dispatched target still marked allocated", target({ status: "allocated" })],
      ["a submitted target without firstSubmittedAt", target({ firstSubmittedAt: null })],
      ["a submitted target with an undefined firstSubmittedAt", target({ firstSubmittedAt: undefined })],
      ["a submitted target whose firstSubmittedAt is not a Date", target({ firstSubmittedAt: "2026-09-06T22:16:21.642Z" })],
      ["a target without secretRef", target({ secretRef: null })],
      ["a target with an empty secretRef", target({ secretRef: "" })],
      ["a target without mailbox", target({ emailAccount: null, emailAccountId: null })],
      ["a target whose mailbox is disabled", target({ emailAccount: { status: "disabled", secretRef: "mail-secret" } })],
      ["a target whose mailbox failed", target({ emailAccount: { status: "failed", secretRef: "mail-secret" } })],
      ["a target whose mailbox has no secretRef", target({ emailAccount: { status: "available", secretRef: null } })],
      ["a registration_provisioning target without registrationPlanHash", target({ secretRef: PROVISIONING_REF, registrationPlanHash: null })],
      ["a registration_provisioning target without registrationBindingHash", target({ secretRef: PROVISIONING_REF, registrationBindingHash: null })],
      ["a registration_provisioning target without registrationOwnerIdentity", target({ secretRef: PROVISIONING_REF, registrationOwnerIdentity: null })],
    ])("refuses %s", (_label, bound) => {
      expect(proof(proofSite({ accountCredentials: [bound] }))).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_NOT_SUBMITTED"));
    });

    it.each([
      ["a confirmed target", target({ status: "confirmed", confirmedAt: new Date("2026-09-08T00:00:00.000Z") })],
      ["a submitted target whose confirmedAt is set", target({ confirmedAt: new Date("2026-09-08T00:00:00.000Z") })],
    ])("refuses %s even when a foreign unprojected registration makes the unresolved count exactly one", (_label, bound) => {
      const site = proofSite({
        accountCredentials: [bound],
        placementMutationIntents: [{ id: "mutation-foreign", runId: "run-foreign", fulfillmentRef: "fulfillment-foreign", operation: "REGISTRATION_SUBMIT", status: "PREPARED" }],
      });

      // Review fix: any unresolved REGISTRATION_SUBMIT on the site now makes the subject ambiguous first.
      expect(proof(site)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });

    // The submitted/may-exist check runs before the recoverable-submitted check, so a confirmed or never-dispatched
    // bound target is refused as AMBIGUOUS (its unresolved count is 0, or it is not an account that may exist).
    it.each([
      ["a confirmed target", target({ status: "confirmed", confirmedAt: new Date("2026-09-08T00:00:00.000Z") })],
      ["a never-dispatched allocated target", target({ status: "allocated", firstSubmittedAt: null })],
    ])("refuses %s (reported as LOGIN_PROOF_ACCOUNT_AMBIGUOUS)", (_label, bound) => {
      expect(proof(proofSite({ accountCredentials: [bound] }))).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
    });
  });

  describe("LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED", () => {
    it.each([
      ["no evidence rows", []],
      ["undefined evidence", undefined],
      ["a cross-host entrypoint", [{ targetUrl: "https://other-site.example/sign-in", evidenceHash: "h" }]],
      ["a sub-domain entrypoint", [{ targetUrl: `https://login.${PROOF_DOMAIN}/sign-in`, evidenceHash: "h" }]],
      ["a look-alike host", [{ targetUrl: `https://${PROOF_DOMAIN}.attacker.example/sign-in`, evidenceHash: "h" }]],
      ["an http entrypoint", [{ targetUrl: `http://${PROOF_DOMAIN}/sign-in`, evidenceHash: "h" }]],
      ["an entrypoint with a query", [{ targetUrl: `https://${PROOF_DOMAIN}/sign-in?next=%2Fdashboard`, evidenceHash: "h" }]],
      ["an entrypoint with a fragment", [{ targetUrl: `https://${PROOF_DOMAIN}/sign-in#form`, evidenceHash: "h" }]],
      ["an entrypoint whose path exceeds 512 characters", [{ targetUrl: `https://${PROOF_DOMAIN}/${"p".repeat(512)}`, evidenceHash: "h" }]],
      ["an unparsable entrypoint", [{ targetUrl: "not a url", evidenceHash: "h" }]],
      ["an unsafe latest row followed by a safe older row", [{ targetUrl: "https://other-site.example/sign-in", evidenceHash: "h" }, { targetUrl: LOGIN_URL, evidenceHash: "login-evidence-hash" }]],
    ])("refuses %s", (_label, loginEntrypointEvidence) => {
      expect(proof(proofSite({ loginEntrypointEvidence }))).toEqual(blockedWith("LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED"));
    });
  });

  it("returns frozen blocked results", () => {
    const result = proof(proofSite({ accountCredentials: [] }));

    expect(Object.isFrozen(result)).toBe(true);
  });

  describe("resolveProjectAccountCapability stays unchanged on the same sites", () => {
    it("keeps the proof-eligible submitted site fresh", () => {
      const site = proofSite();

      expect(proof(site).state).toBe("existing");
      expect(resolveProjectAccountCapability(site as never)).toEqual({ state: "fresh" });
    });

    it("keeps a confirmed sibling as the only default existing account while the proof is ambiguous", () => {
      const site = proofSite({ accountCredentials: [target(), confirmedSibling()] });

      expect(proof(site)).toEqual(blockedWith("LOGIN_PROOF_ACCOUNT_AMBIGUOUS"));
      const fallback = resolveProjectAccountCapability(site as never);
      expect(fallback.state).toBe("existing");
      expect(fallback.state === "existing" && fallback.account.credentialId).toBe("credential-confirmed-sibling");
    });

    it("keeps the default blocked result reasonless", () => {
      const site = proofSite({ accountCredentials: [confirmedSibling(), confirmedSibling({ id: "credential-confirmed-2" })] });
      const fallback = resolveProjectAccountCapability(site as never);

      expect(fallback).toEqual({ state: "blocked" });
      expect("reason" in fallback).toBe(false);
    });

    it("keeps a submitted-only site without login evidence fresh", () => {
      expect(resolveProjectAccountCapability(proofSite({ loginEntrypointEvidence: [] }) as never)).toEqual({ state: "fresh" });
    });
  });
});

// C7/F2 (Root3498): the login identifier kind of a confirmed existing-credential account comes from the site's own newest
// login-FORM evidence (the login-proof route's freshness rule). EMAIL, or no form evidence at all, behaves exactly as before;
// a USERNAME statement that cannot be used is reported (blocked with a reason), never quietly turned into EMAIL.
describe("resolveProjectAccountCapability login identifier from login-form evidence (C7, F2)", () => {
  const NOW = new Date("2026-11-10T12:00:00.000Z");
  const confirmed = (over: Record<string, unknown> = {}) => credential({ id: "credential-confirmed", status: "confirmed", confirmedAt: new Date("2026-11-01T00:00:00.000Z"), secretRef: PROVISIONING_REF, ...over });
  const evidence = (over: Record<string, unknown> = {}) => ({ targetUrl: `https://${PROOF_DOMAIN}/welcome`, evidenceHash: "hash-form", kind: "LOGIN_FORM_ENTRYPOINT",
    role: loginProofEvidenceRole("USERNAME"), extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt: new Date(NOW.getTime() - 3_600_000), ...over });
  const linkRow = (over: Record<string, unknown> = {}) => ({ targetUrl: `https://${PROOF_DOMAIN}/welcome`, evidenceHash: "hash-link", kind: "LOGIN_ENTRYPOINT_LINK", role: null,
    extractionVersion: "project-observed-login/v1", observedAt: new Date(NOW.getTime() - 60_000), ...over });
  const resolve = (credentials: unknown[], evidences: unknown[], domain = PROOF_DOMAIN) =>
    resolveProjectAccountCapability({ domain, accountCredentials: credentials, loginEntrypointEvidence: evidences } as never, NOW);

  it("fresh USERNAME form evidence on a registration-provisioned confirmed credential gives USERNAME (same entrypoint and evidence ref as before)", () => {
    expect(resolve([confirmed()], [evidence()])).toMatchObject({ state: "existing", account: { credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginIdentifierRef: "USERNAME",
      loginEntrypoint: `https://${PROOF_DOMAIN}/welcome`, placementHint: { historicalEvidenceRef: "hash-form" } } });
  });

  it.each([
    ["no login evidence at all", [], { state: "blocked" }],
    ["EMAIL-kind form evidence", [evidence({ role: loginProofEvidenceRole("EMAIL") })], "EMAIL"],
    ["form evidence without a recorded identifier role", [evidence({ role: null })], "EMAIL"],
    ["an unknown role", [evidence({ role: "login-form-identifier:PHONE" })], "EMAIL"],
    ["a plain login link only (no form row)", [linkRow({ evidenceHash: "hash-old", extractionVersion: undefined, kind: undefined, observedAt: undefined })], "EMAIL"],
    ["an account-access link only, even with a USERNAME-looking role", [linkRow({ kind: "ACCOUNT_ACCESS_LINK", role: loginProofEvidenceRole("USERNAME") })], "EMAIL"],
    ["rows that carry only the old fields (targetUrl, evidenceHash)", [{ targetUrl: `https://${PROOF_DOMAIN}/welcome`, evidenceHash: "hash-old" }], "EMAIL"],
    // An unsafe entrypoint (other host, query) already blocks the account before the identifier is read (no reason: as before).
    ["a cross-host entrypoint", [evidence({ targetUrl: "https://other.example/welcome" })], { state: "blocked" }],
    ["an entrypoint with a query", [evidence({ targetUrl: `https://${PROOF_DOMAIN}/welcome?next=1` })], { state: "blocked" }],
  ])("%s behaves exactly as before", (_label, evidences, expected) => {
    const result = resolve([confirmed()], evidences);
    if (typeof expected === "object") expect(result).toEqual(expected);
    else expect(result).toMatchObject({ state: "existing", account: { loginIdentifierRef: expected } });
  });

  it.each([
    ["expired (older than 24 h)", evidence({ observedAt: new Date(NOW.getTime() - 24 * 3_600_000 - 1) })],
    ["from the future", evidence({ observedAt: new Date(NOW.getTime() + 61_000) })],
    ["another extraction version", evidence({ extractionVersion: "something-else/v1" })],
    ["without observation fields", evidence({ extractionVersion: undefined, observedAt: undefined })],
  ])("USERNAME form evidence that is %s reports LOGIN_IDENTIFIER_EVIDENCE_STALE instead of choosing EMAIL", (_label, row) => {
    expect(resolve([confirmed()], [row])).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_EVIDENCE_STALE" });
  });

  it("USERNAME form evidence on a credential that is not registration-provisioned reports LOGIN_IDENTIFIER_UNAVAILABLE", () => {
    expect(resolve([confirmed({ secretRef: "plain-secret" })], [evidence()])).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" });
    expect(resolve([confirmed({ registrationPlanHash: null })], [evidence()])).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" });
    // Not fixable by refreshing the evidence, so it wins over staleness.
    expect(resolve([confirmed({ secretRef: "plain-secret" })], [evidence({ observedAt: new Date(NOW.getTime() - 48 * 3_600_000) })])).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" });
  });

  it("evidence at exactly 24 h is still fresh", () => {
    expect(resolve([confirmed()], [evidence({ observedAt: new Date(NOW.getTime() - 24 * 3_600_000) })])).toMatchObject({ account: { loginIdentifierRef: "USERNAME" } });
  });

  it("a newer link or account-access row above a fresh USERNAME form row does not hide it: the form row decides, the newest row still supplies the entrypoint", () => {
    const sameUrl = resolve([confirmed()], [linkRow(), evidence()]);
    expect(sameUrl).toMatchObject({ state: "existing", account: { loginIdentifierRef: "USERNAME", loginEntrypoint: `https://${PROOF_DOMAIN}/welcome`, placementHint: { historicalEvidenceRef: "hash-link" } } });
    expect(resolve([confirmed()], [linkRow({ kind: "ACCOUNT_ACCESS_LINK" }), evidence()])).toMatchObject({ account: { loginIdentifierRef: "USERNAME" } });
  });

  it("a newer row for a DIFFERENT page above a USERNAME form row is not certain: LOGIN_IDENTIFIER_UNAVAILABLE (fail closed)", () => {
    expect(resolve([confirmed()], [linkRow({ targetUrl: `https://${PROOF_DOMAIN}/sign-in` }), evidence()])).toEqual({ state: "blocked", reason: "LOGIN_IDENTIFIER_UNAVAILABLE" });
  });

  it("a newer link row above an EMAIL form row, or above no form row, is as before", () => {
    expect(resolve([confirmed()], [linkRow({ targetUrl: `https://${PROOF_DOMAIN}/sign-in` }), evidence({ role: loginProofEvidenceRole("EMAIL") })])).toMatchObject({ account: { loginIdentifierRef: "EMAIL" } });
    expect(resolve([confirmed()], [linkRow()])).toMatchObject({ account: { loginIdentifierRef: "EMAIL" } });
  });

  it("each site decides from its own rows", () => {
    const username = resolve([confirmed()], [evidence()]);
    const otherEmail = resolve([confirmed()], [evidence({ targetUrl: "https://second.example/login", role: loginProofEvidenceRole("EMAIL") })], "second.example");
    const otherLink = resolve([confirmed()], [{ targetUrl: "https://third.example/sign-in", evidenceHash: "hash-link" }], "third.example");
    expect(username).toMatchObject({ account: { loginIdentifierRef: "USERNAME" } });
    expect(otherEmail).toMatchObject({ account: { loginIdentifierRef: "EMAIL" } });
    expect(otherLink).toMatchObject({ account: { loginIdentifierRef: "EMAIL" } });
  });

  it("the typed API lineage keeps its own USERNAME and reads no form evidence", () => {
    const typed = confirmed({ id: "credential-typed", writerId: "platform-placement-fulfillment-durable", sourceLane: "VNEXT", firstSubmittedAt: new Date("2026-10-01T00:00:00.000Z"),
      secretRef: `fulfillment_auth_${"a".repeat(40)}`, registrationOwnerIdentity: `fulfillment_typed_api_${"b".repeat(24)}`, registrationPlanHash: "c".repeat(64),
      registrationBindingHash: "d".repeat(64), emailAccount: null, emailAccountId: null });
    // Even stale USERNAME evidence (which would block a browser credential) leaves the typed credential untouched.
    const result = resolveProjectAccountCapability({ domain: PROOF_DOMAIN, accountCredentials: [typed], loginEntrypointEvidence: [evidence({ observedAt: new Date(NOW.getTime() - 48 * 3_600_000) })] } as never, NOW);
    expect(result).toMatchObject({ state: "existing", account: { credentialAccessKind: "TYPED_API_TOKEN", loginIdentifierRef: "USERNAME" } });
  });

  it("the login-proof capability (submitted subject) keeps EMAIL even with fresh USERNAME evidence", () => {
    const result = resolveLoginProofAccountCapability({ domain: PROOF_DOMAIN, accountCredentials: [target({ secretRef: PROVISIONING_REF })], loginEntrypointEvidence: [evidence()] } as never, TARGET_REF);
    expect(result).toMatchObject({ state: "existing", account: { loginIdentifierRef: "EMAIL" } });
  });
});

// Trace (pilot site shape): the same siblings that never block the confirmed credential's FULL_FLOW capability DO matter to the
// earlier login-proof capability, which requires the subject to be the only non-invalid account on the site (empty legacy
// allocations and clean typed-API placeholders excepted).
describe("account capability beside allocated and invalid siblings (pilot site shape)", () => {
  const sibling = (over: Record<string, unknown>) => credential({ id: "sibling", status: "allocated", confirmedAt: null, firstSubmittedAt: null, secretRef: "sibling-secret", mutationIntentId: null,
    emailAccountId: "other-mailbox", ...over });
  const emptyLegacy = (id: string) => sibling({ id, sourceLane: "LEGACY", runId: null, intentId: null, registrationPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null,
    registrationLeaseId: null, registrationReceiptId: null });
  const evidence = [{ targetUrl: `https://${PROOF_DOMAIN}/welcome`, evidenceHash: "hash-link" }];

  it("a confirmed credential beside two VNEXT allocations and an invalid row is the one existing account (FULL_FLOW capability)", () => {
    const confirmedPilot = credential({ id: "pilot", status: "confirmed", confirmedAt: new Date("2026-11-01"), secretRef: PROVISIONING_REF });
    expect(resolveProjectAccountCapability({ domain: PROOF_DOMAIN, accountCredentials: [sibling({ id: "a1" }), sibling({ id: "a2", firstSubmittedAt: new Date("2026-10-01") }), sibling({ id: "i1", status: "invalid" }), confirmedPilot],
      loginEntrypointEvidence: evidence } as never)).toMatchObject({ state: "existing", account: { credentialId: "pilot" } });
  });

  it("the login-proof capability of the submitted pilot is ambiguous beside two VNEXT allocations, and exists beside empty legacy allocations", () => {
    const pilot = target({ secretRef: PROVISIONING_REF });
    const blocked = resolveLoginProofAccountCapability({ domain: PROOF_DOMAIN, accountCredentials: [pilot, sibling({ id: "a1" }), sibling({ id: "a2" }), sibling({ id: "i1", status: "invalid" })], loginEntrypointEvidence: evidence } as never, TARGET_REF);
    expect(blocked).toMatchObject({ state: "blocked", reason: "LOGIN_PROOF_ACCOUNT_AMBIGUOUS" });
    const ok = resolveLoginProofAccountCapability({ domain: PROOF_DOMAIN, accountCredentials: [pilot, emptyLegacy("l1"), emptyLegacy("l2"), sibling({ id: "i1", status: "invalid" })], loginEntrypointEvidence: evidence } as never, TARGET_REF);
    expect(ok).toMatchObject({ state: "existing" });
  });
});

