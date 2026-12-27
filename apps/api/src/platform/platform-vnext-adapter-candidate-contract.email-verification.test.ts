import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { compileVNextTypedApiContract, EMAIL_VERIFICATION_SHAPES } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";
import {
  AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
  completeVNextCandidateRoute,
  parseVNextAdapterCandidateDraft,
  VNEXT_CANDIDATE_FLOW_NAMES,
  VNEXT_CANDIDATE_INTENTS,
  VNEXT_CANDIDATE_MISSING_CODES,
  VNEXT_CANDIDATE_TOOLS,
  VNEXT_CANDIDATE_VALUE_REFS,
  VNEXT_EMAIL_VERIFICATION_SHAPES,
} from "./platform-vnext-adapter-candidate-contract";
import { vNextSemanticActionAuthorityKey } from "./platform-vnext-semantic-adapter";

/**
 * E-mail verification on the CANDIDATE route is declared, not routed (design section 4.1; port of 891a333).
 *
 * A candidate consents to one mailbox verification through `emailVerification.shapes`, a field outside `routes`,
 * bound into `candidateHash`. The route vocabulary deliberately still cannot carry the action, and a draft without
 * the field keeps exactly the bytes and hash it had at base 6bc1b50.
 */
describe("candidate e-mail verification declaration", () => {
  it("leaves the candidate vocabulary byte-identical to base", () => {
    expect(JSON.stringify(VNEXT_CANDIDATE_INTENTS)).toBe('["NAVIGATION","NON_MUTATING_CONTROL","REGISTRATION_SUBMIT","LOGIN_SUBMIT","PLACEMENT_WRITE"]');
    expect(JSON.stringify(VNEXT_CANDIDATE_FLOW_NAMES)).toBe('["REGISTRATION","LOGIN","PLACEMENT"]');
    expect(JSON.stringify(VNEXT_CANDIDATE_TOOLS)).toBe('["NAVIGATE","FILL","CLICK","CHECK","SELECT_OPTION"]');
    expect(JSON.stringify(VNEXT_CANDIDATE_VALUE_REFS)).toBe('["EMAIL","PASSWORD","PASSWORD_CONFIRMATION","USERNAME","PROFILE_ADDRESS","WEBSITE","DISPLAY_NAME","PLACEMENT_CONTENT","EMAIL_VERIFICATION_CODE","LOGIN_IDENTIFIER"]');
    expect(JSON.stringify(VNEXT_CANDIDATE_MISSING_CODES)).toBe('["REGISTRATION_EVIDENCE_MISSING","LOGIN_EVIDENCE_MISSING","PLACEMENT_EVIDENCE_MISSING","PUBLIC_VERIFICATION_EVIDENCE_MISSING","SUCCESS_ASSERTION_MISSING","HUMAN_GATE_PRESENT"]');
    expect(AI_ADAPTER_CANDIDATE_PROMPT_VERSION).toBe("accepted-evidence-vnext-candidate-v13");
    expect(VNEXT_CANDIDATE_INTENTS).not.toContain("EMAIL_VERIFICATION_SUBMIT");
  });

  it("enumerates exactly the two product-fixed shapes, the shared list itself", () => {
    expect(VNEXT_EMAIL_VERIFICATION_SHAPES).toEqual(["MAGIC_LINK", "OTP"]);
    expect(VNEXT_EMAIL_VERIFICATION_SHAPES).toBe(EMAIL_VERIFICATION_SHAPES);
  });

  it.each([
    ["magic link", { tool: "NAVIGATE", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", valueRef: null, semanticFamily: "mailbox-magic-link-verification" }],
    ["code submit", { tool: "CLICK", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:VERIFICATION" }],
  ])("cannot key the selected %s action against anything a candidate route may contain", (_name, selected) => {
    const key = (action: { tool: string; derivedIntent: string; valueRef: string | null; semanticFamily: string }) => vNextSemanticActionAuthorityKey(action as never);
    const families = [selected.semanticFamily, "NAVIGATION:REGISTRATION", "COMMIT:REGISTRATION"];
    const reachable = new Set(VNEXT_CANDIDATE_INTENTS.flatMap((derivedIntent) => VNEXT_CANDIDATE_TOOLS.flatMap((tool) =>
      [null, ...VNEXT_CANDIDATE_VALUE_REFS].flatMap((valueRef) => families.map((semanticFamily) => key({ tool, derivedIntent, valueRef, semanticFamily }))))));
    expect(reachable.size).toBeGreaterThan(0);
    expect(reachable.has(key(selected))).toBe(false);
  });

  it("keeps a draft without the declaration at exactly its base 6bc1b50 hash", () => {
    const plain = candidate();
    expect(Object.keys(plain)).not.toContain("emailVerification");
    // Computed at base 6bc1b50, before the declaration existed.
    expect(plain.candidateHash).toBe(BASE_PLAIN_CANDIDATE_HASH);
    expect(parseVNextAdapterCandidateDraft(plain)).toEqual(plain);
    // An explicit undefined serialises as absent, so it is the same draft.
    expect(parseVNextAdapterCandidateDraft({ ...plain, emailVerification: undefined })).toMatchObject({ candidateHash: BASE_PLAIN_CANDIDATE_HASH });
  });

  it("parses a declaring draft and binds the declaration into the candidate hash", () => {
    const plain = candidate();
    const declaring = candidate({ emailVerification: { shapes: ["MAGIC_LINK"] } });
    const both = candidate({ emailVerification: { shapes: ["MAGIC_LINK", "OTP"] } });
    const otpOnly = candidate({ emailVerification: { shapes: ["OTP"] } });

    expect(parseVNextAdapterCandidateDraft(declaring)).toMatchObject({ candidateHash: declaring.candidateHash, emailVerification: { shapes: ["MAGIC_LINK"] } });
    expect(parseVNextAdapterCandidateDraft(both)).toMatchObject({ emailVerification: { shapes: ["MAGIC_LINK", "OTP"] } });
    expect(parseVNextAdapterCandidateDraft(otpOnly)).toMatchObject({ emailVerification: { shapes: ["OTP"] } });
    expect(new Set([plain.candidateHash, declaring.candidateHash, both.candidateHash, otpOnly.candidateHash]).size).toBe(4);
    // The declaration cannot be stripped, swapped or widened without the hash noticing.
    expect(parseVNextAdapterCandidateDraft({ ...declaring, emailVerification: undefined })).toBeNull();
    expect(parseVNextAdapterCandidateDraft({ ...declaring, emailVerification: { shapes: ["OTP"] } })).toBeNull();
    expect(parseVNextAdapterCandidateDraft({ ...declaring, emailVerification: { shapes: ["MAGIC_LINK", "OTP"] } })).toBeNull();
    expect(parseVNextAdapterCandidateDraft({ ...plain, emailVerification: { shapes: ["MAGIC_LINK"] } })).toBeNull();
  });

  it("lives outside routes: route completeness and route membership are unchanged", () => {
    const declaring = parseVNextAdapterCandidateDraft(candidate({ emailVerification: { shapes: ["MAGIC_LINK", "OTP"] } }))!;
    expect(declaring.routes).toEqual(baseRoutes());
    expect(completeVNextCandidateRoute("REGISTRATION", declaring.routes.REGISTRATION)).toBe(true);
    expect(Object.values(declaring.routes).flat().some((action) => (action.derivedIntent as string) === "EMAIL_VERIFICATION_SUBMIT")).toBe(false);
  });

  it.each([
    ["an empty list", { shapes: [] }],
    ["an unsorted list", { shapes: ["OTP", "MAGIC_LINK"] }],
    ["a duplicate", { shapes: ["MAGIC_LINK", "MAGIC_LINK"] }],
    ["a duplicate after a valid pair", { shapes: ["MAGIC_LINK", "OTP", "OTP"] }],
    ["an unknown shape", { shapes: ["SMS"] }],
    ["a lower-case shape", { shapes: ["magic_link"] }],
    ["a non-string shape", { shapes: [1] }],
    ["shapes that are not a list", { shapes: "MAGIC_LINK" }],
    ["a missing shapes key", {}],
    ["an extra key", { shapes: ["MAGIC_LINK"], wildcard: true }],
    ["a renamed key", { shape: ["MAGIC_LINK"] }],
    ["a bare string", "MAGIC_LINK"],
    ["a bare list", ["MAGIC_LINK"]],
    ["null", null],
    ["false", false],
  ])("refuses %s", (_label, emailVerification) => {
    expect(parseVNextAdapterCandidateDraft(candidate({ emailVerification }))).toBeNull();
  });

  it("refuses a declaration on an ACCOUNTLESS draft", () => {
    // A complete ACCOUNTLESS candidate: placement only.
    const accountless = { accountRoute: "ACCOUNTLESS", entrypoints: { placement: "https://site.test/profile" }, routes: { PLACEMENT: baseRoutes().PLACEMENT }, unresolvedStages: ["PUBLIC_VERIFICATION"] };
    expect(parseVNextAdapterCandidateDraft(candidate(accountless))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ ...accountless, emailVerification: { shapes: ["MAGIC_LINK"] } }))).toBeNull();
    // Even a DRAFT that carries a registration route filling EMAIL: no account, no consent.
    const accountlessDraft = { state: "DRAFT", accountRoute: "ACCOUNTLESS" };
    expect(parseVNextAdapterCandidateDraft(candidate(accountlessDraft))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ ...accountlessDraft, emailVerification: { shapes: ["MAGIC_LINK"] } }))).toBeNull();
  });

  it("refuses a declaration on a TYPED_API executor", () => {
    const contract = typedApiContract();
    const typed = {
      state: "DRAFT",
      executor: { kind: "TYPED_API", evidenceReferenceId: "ref-typed-api", contract },
      entrypoints: { register: `${contract.apiOrigin}${contract.operations.registration.path}` },
      routes: { REGISTRATION: baseRoutes().REGISTRATION.filter((action) => action.tool !== "NAVIGATE") },
    };
    expect(parseVNextAdapterCandidateDraft(candidate(typed))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ ...typed, emailVerification: { shapes: ["MAGIC_LINK"] } }))).toBeNull();
  });

  it("refuses a declaration where no mailbox recipient can exist", () => {
    const usernameRegistration = baseRoutes().REGISTRATION.map((action) => action.valueRef === "EMAIL" ? { ...action, valueRef: "USERNAME", semanticFamily: "FIELD:USERNAME" } : action);
    const emailNotFilled = baseRoutes().REGISTRATION.map((action) => action.valueRef === "EMAIL" ? { ...action, tool: "CLICK", valueRef: null, semanticFamily: "CLICK:EMAIL" } : action);
    const noRegistration = { routes: { LOGIN: baseRoutes().LOGIN, PLACEMENT: baseRoutes().PLACEMENT }, entrypoints: { login: "https://site.test/login", placement: "https://site.test/profile" } };
    const declared = { emailVerification: { shapes: ["MAGIC_LINK"] } };

    expect(parseVNextAdapterCandidateDraft(candidate({ routes: { ...baseRoutes(), REGISTRATION: usernameRegistration } }))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ routes: { ...baseRoutes(), REGISTRATION: usernameRegistration }, ...declared }))).toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ state: "DRAFT", routes: { ...baseRoutes(), REGISTRATION: emailNotFilled } }))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ state: "DRAFT", routes: { ...baseRoutes(), REGISTRATION: emailNotFilled }, ...declared }))).toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate(noRegistration))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ ...noRegistration, ...declared }))).toBeNull();
  });

  it("accepts the declaration on the staged registration-only candidate the repro seeds", () => {
    const staged = { planningMode: "STAGED", entrypoints: { register: "https://site.test/register" }, routes: { REGISTRATION: baseRoutes().REGISTRATION }, unresolvedStages: ["PLACEMENT", "PUBLIC_VERIFICATION"] };
    expect(parseVNextAdapterCandidateDraft(candidate(staged))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ ...staged, emailVerification: { shapes: ["MAGIC_LINK"] } }))).toMatchObject({ planningMode: "STAGED", emailVerification: { shapes: ["MAGIC_LINK"] } });
  });
});

/** sha256 candidate hash of `candidate()` with no overrides, computed at base 6bc1b50. */
const BASE_PLAIN_CANDIDATE_HASH = "sha256:5974d5a48454e7f2da56fb727237847c1219f50226700b46272cf3caadd6957a";

type Action = { tool: string; derivedIntent: string; valueRef: string | null; semanticFamily: string; evidenceReferenceId: string };

function baseRoutes() {
  const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string, evidenceReferenceId: string): Action => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });
  return {
    REGISTRATION: [
      action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTRATION", "ref-register"),
      action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-register-email"),
      action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-register-password"),
      action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION", "ref-register-submit"),
    ],
    LOGIN: [
      action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN", "ref-login"),
      action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-login-email"),
      action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-login-password"),
      action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN", "ref-login-submit"),
    ],
    PLACEMENT: [
      action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:PLACEMENT", "ref-placement"),
      action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE", "ref-website"),
      action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT", "ref-placement-submit"),
    ],
  };
}

function typedApiContract() {
  const field = (name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") => ({ name, source: { kind: "VALUE_REF" as const, valueRef } });
  const literal = (name: string, value: "false" | "0" | "50") => ({ name, source: { kind: "LITERAL" as const, value } });
  return compileVNextTypedApiContract({
    exactDomain: "site.test",
    apiOrigin: "https://api.site.test",
    capabilityEvidenceRef: `ev:${"e".repeat(64)}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/createAccount", encoding: "FORM_URLENCODED", fields: [field("short_name", "ACCOUNT_SLUG"), field("author_name", "DISPLAY_NAME")], responseSecretPath: ["result", "access_token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/getAccountInfo", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL")], responseProofPath: ["result", "short_name"] },
      placement: { operationId: "placement", method: "POST", path: "/createPage", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/getPageList", encoding: "FORM_URLENCODED", fields: [field("access_token", "API_CREDENTIAL"), literal("offset", "0"), literal("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
}

/** A complete fresh-registration candidate, re-hashed after any override so only the override is under test. */
function candidate(overrides: Record<string, unknown> = {}) {
  const body: Record<string, unknown> = {
    schemaVersion: "vnext-adapter-candidate-draft/v1",
    exactDomain: "site.test",
    state: "STATIC_VALIDATED",
    routability: "UNKNOWN",
    certification: "NOT_ELIGIBLE",
    accountRoute: "ACCOUNT_REQUIRED",
    executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-fresh",
      manifestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-fresh", packageHash: "d".repeat(64) }],
      promptVersion: "accepted-evidence-vnext-candidate-v1",
      attemptOrdinal: 1,
    },
    entrypoints: { register: "https://site.test/register", login: "https://site.test/login", placement: "https://site.test/profile" },
    routes: baseRoutes(),
    unresolvedStages: ["PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
    ...overrides,
  };
  const candidateHash = `sha256:${digest(body)}`;
  const candidateRef = `adapter-candidate-draft:${digest({ ...body, candidateHash })}`;
  return { ...body, candidateRef, candidateHash } as Record<string, unknown> & { candidateHash: string; candidateRef: string };
}

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
