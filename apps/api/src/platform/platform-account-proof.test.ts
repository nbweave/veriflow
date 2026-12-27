import { createHash } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { ACCOUNT_PROOF_WORK_KINDS, accountProofScope, assertAccountProofSubject, substantiveProofCredential } from "./platform-account-proof";

// Root1425 EXISTING_ACCOUNT_LOGIN_PROOF persisted conveyor policy. Synthetic values only.
const DOMAIN = "proof-site.example";
const CREDENTIAL_ID = "credential-proof-target";

function browserAccount(overrides: Record<string, unknown> = {}) {
  return {
    credentialId: CREDENTIAL_ID,
    credentialAccessKind: "SEMANTIC_BROWSER_LOGIN",
    loginEntrypoint: `https://${DOMAIN}/sign-in`,
    loginIdentifierRef: "EMAIL",
    placementHint: { historicalEvidenceRef: "login-evidence-hash", accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true },
    ...overrides,
  };
}

function knownExistingFence(overrides: Record<string, unknown> = {}) {
  return {
    requiredRoute: "KNOWN",
    requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
    adapterVersionId: "adapter-version-1",
    accountRouteKind: "EXISTING_CREDENTIAL",
    executorKind: "BOUNDED_ADAPTIVE_AGENT",
    ...overrides,
  };
}

function proofPolicy(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    executionScope: "ACCOUNT_PROOF",
    allowedEffects: "LIVE",
    maxRegistrationSubmissions: 0,
    maxCaptchaSolves: 0,
    captchaSolves: 0,
    maxPlacementMutations: 0,
    routeFence: knownExistingFence(),
    existingAccountsByDomain: { [DOMAIN]: browserAccount() },
    ...overrides,
  };
}

function refusal(policy: Record<string, unknown>, domain = DOMAIN) {
  try {
    accountProofScope(policy, domain);
  } catch (error) {
    return error;
  }
  return null;
}

function expectPolicyInvalid(policy: Record<string, unknown>, domain = DOMAIN) {
  const error = refusal(policy, domain);
  expect(error).toBeInstanceOf(ConflictException);
  expect((error as ConflictException).message).toBe("ACCOUNT_PROOF_POLICY_INVALID");
  expect((error as ConflictException).getStatus()).toBe(409);
}

describe("accountProofScope (Root1425 EXISTING_ACCOUNT_LOGIN_PROOF)", () => {
  it("returns the bound credentialRef for a valid fenced ACCOUNT_PROOF policy", () => {
    const scope = accountProofScope(proofPolicy(), DOMAIN);

    expect(scope).toEqual({ credentialRef: CREDENTIAL_ID });
    expect(Object.isFrozen(scope)).toBe(true);
  });

  it("accepts an account without an explicit credentialAccessKind (a browser account by default)", () => {
    const { credentialAccessKind: _kind, ...account } = browserAccount();

    expect(accountProofScope(proofPolicy({ existingAccountsByDomain: { [DOMAIN]: account } }), DOMAIN)).toEqual({ credentialRef: CREDENTIAL_ID });
  });

  describe("returns null outside a fenced ACCOUNT_PROOF", () => {
    it.each([
      ["FULL_FLOW", proofPolicy({ executionScope: "FULL_FLOW" })],
      ["REGISTRATION_ONLY", proofPolicy({ executionScope: "REGISTRATION_ONLY" })],
      ["ANONYMOUS_READONLY_RESEARCH", proofPolicy({ executionScope: "ANONYMOUS_READONLY_RESEARCH" })],
      ["EXISTING_ACCOUNT_READONLY_DISCOVERY", proofPolicy({ executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY" })],
      ["a missing executionScope", proofPolicy({ executionScope: undefined })],
      ["a lower-case account_proof scope", proofPolicy({ executionScope: "account_proof" })],
    ])("for %s even with a KNOWN EXISTING_CREDENTIAL fence and one account", (_label, policy) => {
      expect(accountProofScope(policy, DOMAIN)).toBeNull();
    });

    it("for FULL_FLOW even when its proof fields would be invalid", () => {
      expect(accountProofScope(proofPolicy({ executionScope: "FULL_FLOW", maxRegistrationSubmissions: 1, existingAccountsByDomain: {} }), DOMAIN)).toBeNull();
    });

    it.each([
      ["an absent routeFence", undefined],
      ["a null routeFence", null],
    ])("for an UNFENCED ACCOUNT_PROOF (%s), which keeps its prior contract even when every proof field is invalid", (_label, routeFence) => {
      const policy = proofPolicy({
        routeFence,
        allowedEffects: "READONLY",
        maxRegistrationSubmissions: 1,
        existingAccountsByDomain: { [DOMAIN]: browserAccount({ credentialAccessKind: "TYPED_API_TOKEN" }), "other-site.example": browserAccount({ credentialId: "credential-other" }) },
      });

      expect(accountProofScope(policy, DOMAIN)).toBeNull();
    });

    it("for an UNFENCED ACCOUNT_PROOF whose policy omits the routeFence key entirely", () => {
      const { routeFence: _fence, ...policy } = proofPolicy();

      expect("routeFence" in policy).toBe(false);
      expect(accountProofScope(policy, DOMAIN)).toBeNull();
    });
  });

  describe("refuses ACCOUNT_PROOF_POLICY_INVALID for a fenced ACCOUNT_PROOF", () => {
    it("with READONLY effects", () => {
      expectPolicyInvalid(proofPolicy({ allowedEffects: "READONLY" }));
    });

    it.each([
      ["an UNKNOWN candidate fence", { requiredRoute: "UNKNOWN", requiredReasonCode: "VNEXT_CANDIDATE_READY", candidateId: "candidate-1", candidateRef: "candidate-ref", candidateHash: "candidate-hash", executorKind: "BOUNDED_ADAPTIVE_AGENT" }],
      ["an UNKNOWN fence that names EXISTING_CREDENTIAL", knownExistingFence({ requiredRoute: "UNKNOWN" })],
      ["a fence without requiredRoute", knownExistingFence({ requiredRoute: undefined })],
      ["a KNOWN FRESH_REGISTRATION fence", knownExistingFence({ accountRouteKind: "FRESH_REGISTRATION" })],
      ["a KNOWN ACCOUNTLESS fence", knownExistingFence({ accountRouteKind: "ACCOUNTLESS" })],
      ["a KNOWN fence without accountRouteKind", knownExistingFence({ accountRouteKind: undefined })],
      ["an empty fence object", {}],
      ["a string fence", "KNOWN"],
      ["an array fence", [knownExistingFence()]],
      ["a boolean fence", true],
    ])("with %s", (_label, routeFence) => {
      expectPolicyInvalid(proofPolicy({ routeFence }));
    });

    it.each([
      ["1", 1],
      ["missing", undefined],
      ["the string '0'", "0"],
      ["null", null],
      ["false", false],
    ])("with maxRegistrationSubmissions %s", (_label, maxRegistrationSubmissions) => {
      expectPolicyInvalid(proofPolicy({ maxRegistrationSubmissions }));
    });

    it("with maxRegistrationSubmissions removed from the policy", () => {
      const { maxRegistrationSubmissions: _max, ...policy } = proofPolicy();

      expectPolicyInvalid(policy);
    });

    it.each([
      ["zero accounts", {}],
      ["a missing account map", undefined],
      ["a null account map", null],
      ["an array account map", [browserAccount()]],
      ["two accounts", { [DOMAIN]: browserAccount(), "other-site.example": browserAccount({ credentialId: "credential-other" }) }],
      ["only another domain's account", { "other-site.example": browserAccount() }],
      ["a typed-API account", { [DOMAIN]: browserAccount({ credentialAccessKind: "TYPED_API_TOKEN" }) }],
      ["an account without credentialId", { [DOMAIN]: browserAccount({ credentialId: undefined }) }],
      ["an account with an empty credentialId", { [DOMAIN]: browserAccount({ credentialId: "" }) }],
      ["an account with a numeric credentialId", { [DOMAIN]: browserAccount({ credentialId: 42 }) }],
      ["a non-object account", { [DOMAIN]: CREDENTIAL_ID }],
      ["a null account", { [DOMAIN]: null }],
    ])("with %s", (_label, existingAccountsByDomain) => {
      expectPolicyInvalid(proofPolicy({ existingAccountsByDomain }));
    });

    it("when asked for a domain other than the single bound one", () => {
      expectPolicyInvalid(proofPolicy(), "other-site.example");
    });
  });
});

describe("ACCOUNT_PROOF_WORK_KINDS", () => {
  it("is exactly observe, clean login and reconcile", () => {
    expect([...ACCOUNT_PROOF_WORK_KINDS].sort()).toEqual(["CLEAN_LOGIN", "OBSERVE_CURRENT_STATE", "RECONCILE"]);
    expect(ACCOUNT_PROOF_WORK_KINDS.size).toBe(3);
  });

  it.each([
    ["REGISTER"],
    ["VERIFY_EMAIL"],
    ["PLACE"],
    ["VERIFY_PUBLIC"],
  ])("never admits %s", (workKind) => {
    expect(ACCOUNT_PROOF_WORK_KINDS.has(workKind)).toBe(false);
  });
});


describe("proof use-time conflicts never exempt an entire current run", () => {
  const subject = { id: "subject", siteId: "site", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-01-01"),
    sourceLane: "VNEXT", secretRef: "synthetic-existing", emailAccount: { status: "used", secretRef: "synthetic-mail" },
    mutationIntentId: "original", runId: "original-run", intentId: "original-fulfillment" };
  function database(rows: any[], siblings: any[] = []) {
    const filter=(where:any)=>(row:any)=>row.siteId===where.siteId && where.operation.in.includes(row.operation)
      && where.status.in.includes(row.status) && (!where.runId?.not || row.runId!==where.runId.not);
    return { siteAccountCredential:{findUnique:async()=>subject,findMany:async()=>siblings},
      placementMutationIntent:{findMany:async({where,take}:any)=>rows.filter(filter(where)).slice(0,take),count:async({where}:any)=>rows.filter(filter(where)).length,
        findUnique:async()=>({siteId:"site",operation:"REGISTRATION_SUBMIT",status:"SETTLED",reconciliationCode:"INDETERMINATE",settlementReceiptRef:`reconcile:${createHash("sha256").update("original:INDETERMINATE").digest("hex")}`,runId:"original-run",fulfillmentRef:"original-fulfillment"})},
      placementConveyorAttempt:{findFirst:async()=>null,findUnique:async()=>({siteId:"site",status:"TERMINAL"})},platformAccount:{findFirst:async()=>null}};
  }
  it.each(["PREPARED","DISPATCHED"])("refuses another fulfillment's %s LOGIN even in the same run",async status=>{
    const db=database([{id:"other-login",siteId:"site",runId:"proof-run",fulfillmentRef:"other-fulfillment",operation:"LOGIN_SUBMIT",status}]);
    await expect(assertAccountProofSubject(db,{credentialId:"subject",siteId:"site",runId:"proof-run",attemptId:"attempt",currentWork:{ref:"proof-work",fulfillmentRef:"current-fulfillment"}})).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });
  it("ignores only genuinely clean typed placeholders, and refuses a late non-null mutation binding",async()=>{
    const clean={id:"typed-placeholder",status:"allocated",confirmedAt:null,firstSubmittedAt:null,mutationIntentId:null,emailAccountId:null,emailAccount:null,
      writerId:"platform-fulfillment-registration-resource",sourceLane:"VNEXT",secretRef:`fulfillment_auth_${"a".repeat(40)}`};
    expect(substantiveProofCredential(clean)).toBe(false);
    const siblings=[clean];const db=database([],siblings);
    await expect(assertAccountProofSubject(db,{credentialId:"subject",siteId:"site"})).resolves.toEqual(subject);
    (clean as any).mutationIntentId="already-settled-admitted-mutation";
    expect(substantiveProofCredential(clean)).toBe(true);
    await expect(assertAccountProofSubject(db,{credentialId:"subject",siteId:"site"})).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
  });
});

// Q15 (owner-delegated): NO new refusal. A recovery or activation conveyor and an account-proof run are mutually exclusive on a
// site. This pins the proof side: a RUNNING attempt of ANY scope (so a login recovery or an activation too) or an unfinished
// PlatformAccount of another run blocks the proof (ACCOUNT_PROOF_ATTEMPT_CONFLICT), and a credential a recovery already
// confirmed is no longer a proof subject. The recovery/activation side is pinned in projects-account-activation.test.ts and
// platform-conveyor-submitted-account-recovery*.test.ts.
describe("Q15: the account-proof subject check is exclusive with a running recovery or activation", () => {
  const subject = { id: "subject", siteId: "site", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-01-01"),
    sourceLane: "VNEXT", secretRef: "synthetic-existing", emailAccount: { status: "used", secretRef: "synthetic-mail" },
    mutationIntentId: "original", runId: "original-run", intentId: "original-fulfillment" };
  function database(options: { attempts?: any[]; accounts?: any[]; credential?: Record<string, unknown> } = {}) {
    const attemptQueries: any[] = [];
    const accountQueries: any[] = [];
    const db = {
      siteAccountCredential: { findUnique: async () => ({ ...subject, ...options.credential }), findMany: async () => [] },
      placementMutationIntent: { findMany: async () => [],
        findUnique: async () => ({ siteId: "site", operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE",
          settlementReceiptRef: `reconcile:${createHash("sha256").update("original:INDETERMINATE").digest("hex")}`, runId: "original-run", fulfillmentRef: "original-fulfillment" }) },
      placementConveyorAttempt: {
        findFirst: async ({ where }: any) => { attemptQueries.push(where); return (options.attempts ?? []).find((row) => row.siteId === where.siteId && row.status === where.status && (!where.id?.not || row.id !== where.id.not)) ?? null; },
        findUnique: async () => ({ siteId: "site", status: "TERMINAL" }),
      },
      platformAccount: {
        findFirst: async ({ where }: any) => { accountQueries.push(where); return (options.accounts ?? []).find((row) => row.siteId === where.siteId && row.run.finishedAt === where.run.finishedAt && (!where.runId?.not || row.runId !== where.runId.not)) ?? null; },
      },
    };
    return Object.assign(db, { attemptQueries, accountQueries });
  }
  const proofCheck = (db: any) => assertAccountProofSubject(db, { credentialId: "subject", siteId: "site", runId: "proof-run", attemptId: "proof-attempt" });
  const recoveryAttempt = (mode: "ACCOUNT_ONLY" | "ACTIVATION_ONLY") => ({ id: `recovery-attempt-${mode}`, siteId: "site", status: "RUNNING", conveyor: { policy: { accountRecovery: { credentialId: "subject", mode } } } });

  it("control: with nothing else running the subject check passes", async () => {
    await expect(proofCheck(database())).resolves.toMatchObject({ id: "subject" });
  });

  it.each(["ACCOUNT_ONLY", "ACTIVATION_ONLY"] as const)("a RUNNING %s recovery attempt on the site refuses the proof (ACCOUNT_PROOF_ATTEMPT_CONFLICT)", async (mode) => {
    const db = database({ attempts: [recoveryAttempt(mode)] });
    await expect(proofCheck(db)).rejects.toThrow("ACCOUNT_PROOF_ATTEMPT_CONFLICT");
    // The guard reads every RUNNING attempt of the site except the proof's own: it is not narrowed by scope or policy.
    expect(db.attemptQueries).toEqual([{ siteId: "site", status: "RUNNING", id: { not: "proof-attempt" } }]);
  });

  it("the proof's own RUNNING attempt does not block itself", async () => {
    await expect(proofCheck(database({ attempts: [{ id: "proof-attempt", siteId: "site", status: "RUNNING" }] }))).resolves.toMatchObject({ id: "subject" });
  });

  it("an unfinished PlatformAccount of another run (a recovery's login account) refuses the proof, the proof's own run does not", async () => {
    const recoveryAccount = { siteId: "site", runId: "recovery-run", run: { finishedAt: null } };
    const db = database({ accounts: [recoveryAccount] });
    await expect(proofCheck(db)).rejects.toThrow("ACCOUNT_PROOF_ATTEMPT_CONFLICT");
    expect(db.accountQueries).toEqual([{ siteId: "site", run: { finishedAt: null }, runId: { not: "proof-run" } }]);
    await expect(proofCheck(database({ accounts: [{ ...recoveryAccount, runId: "proof-run" }] }))).resolves.toMatchObject({ id: "subject" });
  });

  it("a credential that a recovery already confirmed is no longer a proof subject (ACCOUNT_PROOF_SUBJECT_INVALID)", async () => {
    await expect(proofCheck(database({ credential: { status: "confirmed", confirmedAt: new Date("2026-10-19T00:00:00.000Z") } }))).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_INVALID");
  });
});
