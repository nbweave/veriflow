import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import {
  ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, accountProofObservation, expectedAccountProofRef, expectedIdentityDiscoveryRef,
  intakeSubmittedAccountProof, isIdentityDiscoveryAuthority, proofDigest, readAccountProofAuthority,
} from "./platform-account-proof-authority";
import { canonicalFact, terminalOutcome } from "./placement-fulfillment-durable-internal";
import { FulfillmentReducer, type FulfillmentAccountProofScope } from "./platform-placement-fulfillment-reducer";
import type { FulfillmentWorkFact, InternalFulfillment } from "./platform-placement-fulfillment-contract";
import { isConveyorSuccessOutcome } from "./platform-conveyor-contract";
import { mutationSettlementReceiptRef, settleMutationDispatchTx } from "./platform-mutation-admission";
import { assertAccountProofSubject } from "./platform-account-proof";

// Root2365 identity-discovery mode (record 7af39db4). Synthetic values only.
const sharedSource = () => import(join(__dirname, "..", "..", "..", "..", "packages", "shared", "src", "account-identity-discovery"));

describe("strict identity-discovery authority branch beside the unchanged proof oracles", () => {
  let dir: string; let a: any; let saved: any;
  const keys = ["ACCOUNT_PROOF_AUTHORITY_FILE", "ACCOUNT_PROOF_AUTHORITY_SHA256", "ACCOUNT_PROOF_NAMESPACE", "SECRETS_DIR"];
  beforeEach(async () => {
    saved = { ...process.env }; dir = await mkdtemp(join(tmpdir(), "proof-authority-discovery-synthetic-")); process.env.SECRETS_DIR = join(dir, "private");
    a = { schema: "submitted-account-proof-authority/v1", domain: "proof.example", notBefore: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
      source: { namespace: "destination", credentialId: "dest-c", siteId: "dest-s", mailboxId: "dest-m", credentialStatus: "submitted", confirmedAt: null,
        operation: "REGISTRATION_SUBMIT", status: "SETTLED", outcome: "INDETERMINATE", attemptStatus: "TERMINAL", runId: "source-r", fulfillmentRef: "source-f", mutationIntentId: "source-i",
        firstSubmittedAt: new Date(Date.now() - 86400000).toISOString(),
        settlementReceiptRef: `reconcile:${createHash("sha256").update("source-i:INDETERMINATE").digest("hex")}`,
        provisioningRecord: { kind: "registration_provisioning_password", domain: "proof.example", siteId: "dest-s", emailAccountId: "dest-m", registrationPlanHash: "a".repeat(64),
          bindingHash: "b".repeat(64), ownerIdentity: "source-owner", leaseId: "source-l", receiptId: "source-r", loginIdentifier: "" } },
      destination: { secretDirectory: process.env.SECRETS_DIR, namespace: "destination", siteId: "dest-s", credentialId: "dest-c", mailboxId: "dest-m", projectId: "dest-p", actorId: "dest-actor" },
      identity: { email: "selected@synthetic.test", loginIdentifier: "" },
      purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE,
      discovery: { loginEvidenceId: "cmevidence0001", entrypointUrl: "https://proof.example/welcome" },
      oracle: { schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, adapterVersionId: "approved-version", origin: "https://proof.example" } };
    a.identity.loginIdentifier = a.source.provisioningRecord.loginIdentifier = registrationFieldProvisioningIdentifier(a.source.provisioningRecord.registrationPlanHash, a.source.provisioningRecord.ownerIdentity);
    await pin();
  });
  async function pin() {
    const raw = JSON.stringify(a); const file = join(dir, "authority.json"); await writeFile(file, raw, { mode: 0o600 });
    process.env.ACCOUNT_PROOF_AUTHORITY_FILE = file; process.env.ACCOUNT_PROOF_AUTHORITY_SHA256 = createHash("sha256").update(raw).digest("hex"); process.env.ACCOUNT_PROOF_NAMESPACE = "destination";
  }
  afterEach(async () => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } await rm(dir, { recursive: true, force: true }); });

  it("accepts a discovery authority that names no path or field and binds the G2 evidence/entrypoint", async () => {
    const t = await readAccountProofAuthority();
    expect(isIdentityDiscoveryAuthority(t)).toBe(true);
    expect(t.oracle).toEqual({ schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, adapterVersionId: "approved-version", origin: "https://proof.example" });
  });
  it.each([
    ["an oracle path", (x: any) => { x.oracle.path = "/settings"; }], ["an oracle field", (x: any) => { x.oracle.field = "email"; }],
    ["another purpose", (x: any) => { x.purpose = "PROOF"; }], ["no purpose", (x: any) => { delete x.purpose; }], ["no discovery binding", (x: any) => { delete x.discovery; }],
    ["an extra discovery key", (x: any) => { x.discovery.path = "/settings"; }], ["a bad evidence id", (x: any) => { x.discovery.loginEvidenceId = "Bad Id"; }],
    ["a foreign entrypoint", (x: any) => { x.discovery.entrypointUrl = "https://other.example/welcome"; }],
    ["a query entrypoint", (x: any) => { x.discovery.entrypointUrl = "https://proof.example/welcome?next=1"; }],
    ["a dotted entrypoint", (x: any) => { x.discovery.entrypointUrl = "https://proof.example/welcome.php"; }],
    ["no named operator", (x: any) => { delete x.destination.actorId; }], ["a malformed operator id", (x: any) => { x.destination.actorId = "bad actor"; }],
  ])("refuses a discovery authority with %s", async (_label, mutate) => {
    mutate(a); await pin(); await expect(readAccountProofAuthority()).rejects.toThrow("ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE");
  });
  it.each([["purpose", (x: any) => { x.purpose = ACCOUNT_IDENTITY_DISCOVERY_PURPOSE; }], ["discovery", (x: any) => { x.discovery = { loginEvidenceId: "cmevidence0001", entrypointUrl: "https://proof.example/welcome" }; }]])(
    "refuses a normal HTML proof authority carrying a %s key (no masquerade)", async (_label, mutate) => {
      delete a.purpose; delete a.discovery;
      a.oracle = { schema: "authenticated-subject-html-field/v1", field: "email", adapterVersionId: "approved-version", origin: "https://proof.example", path: "/setting/general" };
      await pin(); await expect(readAccountProofAuthority()).resolves.toMatchObject({ oracle: { field: "email" } });
      mutate(a); await pin(); await expect(readAccountProofAuthority()).rejects.toThrow("ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE");
    });
  it("builds a purpose-bound discovery scope that can never yield a proof reference, and agrees with the worker reference", async () => {
    const t = await readAccountProofAuthority(); const shared = await sharedSource();
    const o = accountProofObservation(t, "work-1", "fulfil-1", "dest-s", "dest-c", "approved-version") as any;
    expect(o).toEqual({ origin: "https://proof.example", subject: "selected@synthetic.test", loginIdentifier: t.identity.loginIdentifier, expiresAt: t.expiresAt,
      binding: proofDigest([t.destination.namespace, t.pin, "dest-s", "dest-c", "approved-version", "work-1", "fulfil-1", ACCOUNT_IDENTITY_DISCOVERY_PURPOSE]),
      schema: ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE, entrypointPath: "/welcome" });
    expect(o.binding).not.toBe(proofDigest([t.destination.namespace, t.pin, "dest-s", "dest-c", "approved-version", "work-1", "fulfil-1"]));
    expect(() => expectedAccountProofRef(o, "m-1")).toThrow("ACCOUNT_IDENTITY_DISCOVERY_IS_NOT_PROOF");
    expect(expectedIdentityDiscoveryRef(o, "m-1")).toBe(shared.identityDiscoveryReference(o, "m-1"));
    expect(() => expectedIdentityDiscoveryRef({ ...o, schema: "authenticated-subject-html-field/v1" }, "m-1")).toThrow("ACCOUNT_IDENTITY_DISCOVERY_SCOPE_INVALID");
  });
  it("Root2374 r2: the mapped intake refuses a discovery authority before any transaction or custody", async () => {
    a.source.namespace = "source"; a.source.provisioningRecord.password = "Synthetic!Password-42"; await pin();   // the mapped shape the intake would otherwise accept
    await expect(readAccountProofAuthority()).resolves.toMatchObject({ purpose: ACCOUNT_IDENTITY_DISCOVERY_PURPOSE });
    const db = { $transaction: vi.fn(async () => { throw new Error("INTAKE_TRANSACTION_REACHED"); }) };
    await expect(intakeSubmittedAccountProof(db, "dest-p", "dest-actor")).rejects.toThrow("ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE");
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});

function pageState(generation = 2): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: `observation-discovery-${generation}`, capturedAt: "2026-11-06T10:00:00.000Z",
    site: { siteId: "site-proof-1", canonicalHost: "proof.example.test", location: { scheme: "https", origin: "https://proof.example.test", path: "/login", pathClass: "LOGIN", queryKeys: [] } },
    stage: "LOGGING_IN", page: { kind: "PROFILE", frameworkHints: ["owned-fixture"], dialogs: [] },
    session: { contextGeneration: generation, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "PENDING", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "NONE", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: `ev:${"e".repeat(64)}`, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  } as any;
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}
const PAGE = { role: "LANDING", path: "/settings", status: 200, htmlUtf8: true, redirected: false, queryPresent: false, hashPresent: false, pathAcceptedByAuthority: true,
  pathContainsIdentityValue: false, credentialEntryPage: false, credentialWidgetPresent: false, pathLooksLikeIdentifier: false, eligibleField: "email",
  fields: [{ fieldName: "email", fieldNameAccepted: true, matchesProofSubject: true, matchesLoginIdentifier: false, inPasswordForm: false, proofObserverAccepts: true }] };
const BOUND = "credential-discovery-bound";
const discoveryFact = (over: Record<string, unknown> = {}): any => ({ kind: "IDENTITY_DISCOVERY_OBSERVED", pageState: pageState(), discoveryRef: `account-identity-discovery:${"c".repeat(64)}`,
  credentialRef: BOUND, mutationIntentRef: "mutation-discovery-1", freshContextGeneration: 2, outcome: "CANDIDATES", pages: [PAGE], ...over });

describe("closed discovery fact at the durable boundary", () => {
  it("accepts a well-formed discovery fact only for CLEAN_LOGIN work", () => {
    expect(canonicalFact(discoveryFact(), "CLEAN_LOGIN").kind).toBe("IDENTITY_DISCOVERY_OBSERVED");
    for (const kind of ["OBSERVE_CURRENT_STATE", "RECONCILE", "REGISTER", "PLACE"] as const) expect(() => canonicalFact(discoveryFact(), kind)).toThrow();
  });
  it.each([
    ["an extra key", { authStateRef: "fulfillment_auth_x" }], ["a proof-style reference", { discoveryRef: `account-proof:${"c".repeat(64)}` }],
    ["an inconsistent outcome", { outcome: "NONE" }], ["a raw value in a page", { pages: [{ ...PAGE, value: "selected@synthetic.test" }] }],
    ["a query path", { pages: [{ ...PAGE, queryPresent: true }] }], ["no mutation", { mutationIntentRef: "" }],
  ])("refuses %s", (_label, over) => {
    expect(() => canonicalFact(discoveryFact(over), "CLEAN_LOGIN")).toThrow("FULFILLMENT_IDENTITY_DISCOVERY_FACT_INVALID");
  });
});

describe("reducer: a discovery login always stops unproven", () => {
  const reducer = new FulfillmentReducer();
  const PROOF: FulfillmentAccountProofScope = Object.freeze({ credentialRef: BOUND });
  const accepted = (): InternalFulfillment => ({ ref: "fulfillment:discovery" as never, intentRef: "placement-intent:discovery" as never, version: 0, milestone: "ACCEPTED",
    receiptId: "receipt:discovery-0", spentUsd: 0, result: null, accountRoute: null, latestPageState: null, accountState: "NONE", placementState: "NONE", credentialRef: null,
    authStateRef: null, mailboxLeaseRef: null, verificationMailMissing: false, pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null });
  const observed = () => reducer.reduce(accepted(), { kind: "OBSERVATION_COMPLETED", pageState: pageState(1), accountRoute: "EXISTING_ACCOUNT", registrationPrefillReady: false, existingCredentialRef: BOUND } as FulfillmentWorkFact, undefined, PROOF).state;
  it.each([["CANDIDATES", "account-identity-discovery:candidates"], ["NONE", "account-identity-discovery:none"], ["CHALLENGE_STOP", "account-identity-discovery:challenge-stop"]] as const)(
    "%s settles STOPPED INDETERMINATE with no proof, account binding or next stage", (outcome, diagnosticRef) => {
      const pages = outcome === "CANDIDATES" ? [PAGE] : [];
      const r = reducer.reduce(observed(), discoveryFact({ outcome, pages }), undefined, PROOF);
      expect(r.next).toBeNull();
      expect(r.state.result).toEqual({ kind: "STOPPED", disposition: "INDETERMINATE", next: "NEW_INTENT", diagnosticRef });
      expect(r.state.milestone).not.toBe("ACCOUNT_PROVEN");
      expect(r.state.accountState).not.toBe("ACCOUNT_PROVEN");
      expect(r.state.authStateRef).toBeNull();
      expect(isConveyorSuccessOutcome(terminalOutcome(r.state) as any)).toBe(false);
    });
  it("refuses a discovery fact outside a proof scope, for another credential, or for a stale context", () => {
    expect(() => reducer.reduce(observed(), discoveryFact(), undefined, undefined)).toThrow("ACCOUNT_IDENTITY_DISCOVERY_SCOPE_REQUIRED");
    expect(() => reducer.reduce(observed(), discoveryFact({ credentialRef: "other" }), undefined, PROOF)).toThrow("ACCOUNT_IDENTITY_DISCOVERY_SCOPE_REQUIRED");
    expect(() => reducer.reduce(observed(), discoveryFact({ freshContextGeneration: 1 }), undefined, PROOF)).toThrow("CLEAN_LOGIN_FRESH_PROOF_REQUIRED");
  });
});

describe("normal typed closure of the discovery LOGIN_SUBMIT", () => {
  function tx(status = "PREPARED", operation = "LOGIN_SUBMIT") {
    const intent: any = { id: "mutation-discovery-1", runId: "run-1", fulfillmentRef: "fulfillment:discovery", operation, status, dispatchedAt: null, dispatchReceiptRef: null, budgetReservationId: "budget-1" };
    const updates: any[] = [];
    const client: any = {
      $executeRaw: vi.fn(async () => 1),
      placementMutationIntent: { findFirst: vi.fn(async () => intent), findUnique: vi.fn(async () => intent), update: vi.fn(async ({ data }: any) => { updates.push(data); return { ...intent, ...data }; }) },
      budgetLedgerEntry: { updateMany: vi.fn(async () => ({ count: 1 })), findUnique: vi.fn() },
    };
    return { client, updates };
  }
  it("a known discovery settles its LOGIN_SUBMIT terminally with the normal receipt and an observed (not clean-login) code", async () => {
    const { client, updates } = tx();
    await settleMutationDispatchTx(client, { mutationIntentRef: "mutation-discovery-1", runId: "run-1", factKind: "IDENTITY_DISCOVERY_OBSERVED", dispatchOutcome: "CONFIRMED", now: new Date() });
    expect(updates[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "IDENTITY_DISCOVERY_OBSERVED",
      settlementReceiptRef: mutationSettlementReceiptRef("mutation-discovery-1", "IDENTITY_DISCOVERY_OBSERVED") });
  });
  it("an uncertain dispatch stays RECONCILIATION_REQUIRED (held), and the fact cannot settle another operation", async () => {
    const uncertain = tx();
    await settleMutationDispatchTx(uncertain.client, { mutationIntentRef: "mutation-discovery-1", runId: "run-1", factKind: "MUTATION_DISPATCH_UNCERTAIN", dispatchOutcome: "UNCERTAIN", now: new Date() });
    expect(uncertain.updates[0]).toMatchObject({ status: "RECONCILIATION_REQUIRED", settlementReceiptRef: null });
    const other = tx("PREPARED", "PLACEMENT_WRITE");
    await expect(settleMutationDispatchTx(other.client, { mutationIntentRef: "mutation-discovery-1", runId: "run-1", factKind: "IDENTITY_DISCOVERY_OBSERVED", dispatchOutcome: "CONFIRMED", now: new Date() }))
      .rejects.toThrow("MUTATION_SETTLEMENT_FACT_SCOPE_MISMATCH");
  });
});

describe("a later normal proof passes the unchanged subject gates only after the known discovery closure", () => {
  const subject = { id: "subject", siteId: "site", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-01-01"),
    sourceLane: "VNEXT", secretRef: "synthetic-existing", emailAccount: { status: "used", secretRef: "synthetic-mail" },
    mutationIntentId: "original", runId: "original-run", intentId: "original-fulfillment" };
  function database(rows: any[], open: any = null) {
    const filter = (where: any) => (row: any) => row.siteId === where.siteId && where.operation.in.includes(row.operation) && where.status.in.includes(row.status);
    return { siteAccountCredential: { findUnique: async () => subject, findMany: async () => [] },
      placementMutationIntent: { findMany: async ({ where, take }: any) => rows.filter(filter(where)).slice(0, take),
        findUnique: async () => ({ siteId: "site", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE",
          settlementReceiptRef: `reconcile:${createHash("sha256").update("original:INDETERMINATE").digest("hex")}`, runId: "original-run", fulfillmentRef: "original-fulfillment" }) },
      placementConveyorAttempt: { findFirst: async () => open, findUnique: async () => ({ siteId: "site", status: "TERMINAL" }) }, platformAccount: { findFirst: async () => null } };
  }
  const discoveryLogin = (status: string) => ({ id: "discovery-login", siteId: "site", runId: "discovery-run", fulfillmentRef: "discovery-fulfillment", operation: "LOGIN_SUBMIT", status });
  const proofCheck = (db: any) => assertAccountProofSubject(db, { credentialId: "subject", siteId: "site", runId: "proof-run", attemptId: "proof-attempt", currentWork: { ref: "proof-work", fulfillmentRef: "proof-fulfillment" } });
  it("SETTLED discovery login: the original submitted subject and lineage still pass", async () => {
    await expect(proofCheck(database([discoveryLogin("SETTLED")]))).resolves.toEqual(subject);
  });
  it.each(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"])("%s discovery login: the second login is held", async (status) => {
    await expect(proofCheck(database([discoveryLogin(status)]))).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });
  it("a still-running discovery attempt holds the second login", async () => {
    await expect(proofCheck(database([discoveryLogin("SETTLED")], { id: "discovery-attempt" }))).rejects.toThrow("ACCOUNT_PROOF_ATTEMPT_CONFLICT");
  });
});
