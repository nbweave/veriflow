import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { compileVNextTypedApiContract } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";
import { parseVNextSemanticAdapter, vNextAdapterApprovalState } from "./platform-vnext-semantic-adapter";

/**
 * Read compatibility (parity port, RULINGS.md section 4, "Served adapter rows"): the served build compiled every
 * vnext-semantic-adapter/v1 contract with an `emailVerification: { declared, proven }` member inside the hashed body.
 * parseVNextSemanticAdapter reads that member under the served validation and hashes it ONLY when the stored contract
 * carries it, so:
 * (a) every contract without it (all of main's rows) parses to exactly what main's parser returned, same contractHash;
 * (b) a served row with it parses under the hash the served algorithm computed;
 * (c) an invalid served declaration, or one the hash does not cover, is refused.
 * The compiler does not emit the field (see platform-placement-fulfillment.test.ts).
 */

// rc-fixtures:begin
const RC_DOMAIN = "fixture.example.test";
const rcAction = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
const RC_LOGIN = [rcAction("FILL", "NON_MUTATING_CONTROL", "USERNAME", "FIELD:USERNAME"), rcAction("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), rcAction("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")];
const RC_PLACEMENT = [rcAction("FILL", "NON_MUTATING_CONTROL", "PLACEMENT_CONTENT", "FIELD:PLACEMENT_CONTENT"), rcAction("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT")];
const RC_REGISTRATION = [rcAction("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), rcAction("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), rcAction("CHECK", "NON_MUTATING_CONTROL", null, "CONSENT:TERMS"), rcAction("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")];
const rcHashed = (body: Record<string, unknown>) => ({ ...body, contractHash: `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}` });
const rcBase = (extra: Record<string, unknown> = {}) => ({ schemaVersion: "vnext-semantic-adapter/v1", exactDomain: RC_DOMAIN, ...extra,
  candidateRef: "adapter-candidate:rc-read", publicEvidenceId: "public-evidence:rc-read",
  entrypoints: { login: `https://${RC_DOMAIN}/login`, placement: `https://${RC_DOMAIN}/settings/profile` }, routes: { LOGIN: RC_LOGIN, PLACEMENT: RC_PLACEMENT } });
const rcRegistering = (extra: Record<string, unknown> = {}) => ({ schemaVersion: "vnext-semantic-adapter/v1", exactDomain: RC_DOMAIN, ...extra,
  candidateRef: "adapter-candidate:rc-read-registration", sourceCandidateRef: "adapter-candidate-draft:rc-read", publicEvidenceId: "public-evidence:rc-read-registration",
  entrypoints: { register: `https://${RC_DOMAIN}/register`, login: `https://${RC_DOMAIN}/login`, placement: `https://${RC_DOMAIN}/settings/profile` },
  routes: { REGISTRATION: RC_REGISTRATION, LOGIN: RC_LOGIN, PLACEMENT: RC_PLACEMENT } });
const rcAccountless = (extra: Record<string, unknown> = {}) => ({ schemaVersion: "vnext-semantic-adapter/v1", exactDomain: RC_DOMAIN, ...extra,
  candidateRef: "adapter-candidate:rc-read-accountless", publicEvidenceId: "public-evidence:rc-read-accountless",
  entrypoints: { placement: `https://${RC_DOMAIN}/settings/profile` }, routes: { PLACEMENT: RC_PLACEMENT } });
function rcTypedExecutor() {
  const field = (name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") => ({ name, source: { kind: "VALUE_REF" as const, valueRef } });
  return { kind: "TYPED_API" as const, contract: compileVNextTypedApiContract({
    exactDomain: "site.test", apiOrigin: "https://api.site.test", capabilityEvidenceRef: `ev:${"e".repeat(64)}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/register", encoding: "FORM_URLENCODED", fields: [field("slug", "ACCOUNT_SLUG"), field("name", "DISPLAY_NAME")], responseSecretPath: ["result", "token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/account", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL")], responseProofPath: ["result", "slug"] },
      placement: { operationId: "placement", method: "POST", path: "/place", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/list", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), { name: "offset", source: { kind: "LITERAL", value: "0" } }, { name: "limit", source: { kind: "LITERAL", value: "50" } }], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  }) };
}
const rcTyped = (extra: Record<string, unknown> = {}) => ({ schemaVersion: "vnext-semantic-adapter/v1", exactDomain: "site.test", ...extra, candidateRef: "candidate:typed", publicEvidenceId: "evidence:typed",
  entrypoints: { register: "https://api.site.test/register", placement: "https://api.site.test/place" },
  routes: { REGISTRATION: [rcAction("CLICK", "REGISTRATION_SUBMIT", null, "TYPED_API:REGISTRATION")], PLACEMENT: [rcAction("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "TYPED_API:TARGET_URL"), rcAction("CLICK", "PLACEMENT_WRITE", null, "TYPED_API:PLACEMENT")] } });
const RC_EXPLICIT = { accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" } };
/** Main-shape stored contracts (no emailVerification): the shapes main's own tests store and compile. */
function rcMainShapeFixtures(): Array<[string, Record<string, unknown>]> {
  return [
    ["legacy (no accountRoute/executor)", rcHashed(rcBase())],
    ["compiler shape", rcHashed(rcBase(RC_EXPLICIT))],
    ["compiler shape with registration", rcHashed(rcRegistering(RC_EXPLICIT))],
    ["legacy with registration", rcHashed(rcRegistering())],
    ["explicit ACCOUNTLESS", rcHashed(rcAccountless({ accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" } }))],
    ["explicit TYPED_API", rcHashed(rcTyped({ accountRoute: "ACCOUNT_REQUIRED", executor: rcTypedExecutor() }))],
    ["legacy hash under explicit default keys", { ...rcHashed(rcBase()), ...RC_EXPLICIT }],
  ];
}
// rc-fixtures:end

/** Computed by running the fixture block above against main (eca05529d7ab) parseVNextSemanticAdapter: per fixture, the
 * stored contractHash main returns, and sha256 over JSON.stringify of main's whole parse result (key order included). */
const MAIN_PARSE: Record<string, { contractHash: string; resultDigest: string }> = {
  "legacy (no accountRoute/executor)": { contractHash: "sha256:e2e395118016391d4f61eafed8fcc13cf10bda6738ea9504cff230e99b3325ac", resultDigest: "0d2daf13865ed171fa2ca4ec4d15429b5c3dfa4ab8d23d70229c52e9e3df7a90" },
  "compiler shape": { contractHash: "sha256:441e431a3eca4081a65ff56033904a875b605b8e7e90f3f500cb2c670e8feb86", resultDigest: "2535175c28f7a7ddb3b5c2365fc3ac1a05804fda51c1d7c5d0f4e8b4f0fe740a" },
  "compiler shape with registration": { contractHash: "sha256:8db158813cf9dd0a212f36cb7338cf538d91a88176e1f9ed0eecee6e4b20178a", resultDigest: "dfc8181263e4081cdf6c4af1173d70b202f78fcb13793d662e5723390f02c1a4" },
  "legacy with registration": { contractHash: "sha256:74b681a47b88d5c8b3376657a1b014ad75669d7bff5959e6c2ed5cdeb8d04479", resultDigest: "86efb0be8c1a6517e0b1f83bd47252fb523aae98a275dab14dce4b4f56f39e67" },
  "explicit ACCOUNTLESS": { contractHash: "sha256:596e7c613bd57f1b83aa7241f6e44f9354967f06dcc2d00a14d2e6fb14a3c4ac", resultDigest: "6f61db56cc318e9c812eae65999a7d06cf264c862888dc1963f11133c8a2c9b5" },
  "explicit TYPED_API": { contractHash: "sha256:060e6bc0166c62d7b3303a640be316e3633ed1c580886d9f8cd2024e50e71da0", resultDigest: "e778dab6aba143560a167b5944de448baeabc487d7954925968a31cf4a968e85" },
  "legacy hash under explicit default keys": { contractHash: "sha256:e2e395118016391d4f61eafed8fcc13cf10bda6738ea9504cff230e99b3325ac", resultDigest: "0d2daf13865ed171fa2ca4ec4d15429b5c3dfa4ab8d23d70229c52e9e3df7a90" },
};

const jsonDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

describe("(a) a contract without emailVerification parses exactly as on main", () => {
  it.each(rcMainShapeFixtures())("%s: same contractHash, same parse result, no emailVerification", (label, stored) => {
    const parsed = parseVNextSemanticAdapter(stored);
    expect(parsed).not.toBeNull();
    expect(MAIN_PARSE[label]).toBeDefined();
    expect(parsed!.contractHash).toBe(stored.contractHash);
    expect(parsed!.contractHash).toBe(MAIN_PARSE[label]!.contractHash);
    expect(jsonDigest(parsed)).toBe(MAIN_PARSE[label]!.resultDigest);
    expect(parsed).not.toHaveProperty("emailVerification");
    expect(parseVNextSemanticAdapter(parsed)).toEqual(parsed);
  });

  it("refuses a main row to which a declaration was added after hashing (the hash does not cover it)", () => {
    for (const [, stored] of rcMainShapeFixtures()) {
      expect(parseVNextSemanticAdapter({ ...stored, emailVerification: { declared: [], proven: [] } })).toBeNull();
    }
    expect(parseVNextSemanticAdapter({ ...rcHashed(rcRegistering(RC_EXPLICIT)), emailVerification: { declared: ["MAGIC_LINK"], proven: ["MAGIC_LINK"] } })).toBeNull();
  });

  it("treats an explicit undefined member as absent", () => {
    const stored = rcHashed(rcRegistering(RC_EXPLICIT));
    expect(parseVNextSemanticAdapter({ ...stored, emailVerification: undefined })).toMatchObject({ contractHash: stored.contractHash });
  });
});

/** The served hashing rule, re-derived from served-reference platform-vnext-semantic-adapter.ts.txt (parse and compile):
 * sha256 hex over JSON.stringify of the body with every object's keys sorted (arrays in order), the body being
 * { schemaVersion, exactDomain, accountRoute, executor, candidateRef, sourceCandidateRef?, publicEvidenceId, entrypoints,
 * routes, emailVerification } (the compiler's explicit body), or the same without accountRoute/executor for a legacy row. */
function servedDigest(body: unknown) { return createHash("sha256").update(JSON.stringify(sortKeys(body))).digest("hex"); }
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]));
  return value;
}
type StoredRow = Record<string, unknown> & { contractHash: string; candidateRef: string; publicEvidenceId: string };
const served = (body: Record<string, unknown>): StoredRow => ({ ...body, contractHash: `sha256:${servedDigest(body)}` }) as StoredRow;

describe("(b) a served row with emailVerification parses under the served hash", () => {
  const declared = { declared: ["MAGIC_LINK", "OTP"], proven: ["MAGIC_LINK"] };

  it("matches the served hash of a compiled served contract, verified independently", () => {
    const body = { ...rcRegistering(RC_EXPLICIT), emailVerification: declared };
    const stored = served(body);
    // Independently computed (Python: sha256 over json.dumps(body, sort_keys=True, separators=(",", ":"))).
    expect(stored.contractHash).toBe(SERVED_DECLARED_HASH);
    const parsed = parseVNextSemanticAdapter(stored);
    expect(parsed).toMatchObject({ contractHash: SERVED_DECLARED_HASH, emailVerification: declared, accountRoute: "ACCOUNT_REQUIRED" });
    expect(parseVNextSemanticAdapter(parsed)).toEqual(parsed);
    const approval = { revokedAt: null, contractHash: stored.contractHash, candidateRef: stored.candidateRef, publicEvidenceId: stored.publicEvidenceId, domain: RC_DOMAIN };
    expect(vNextAdapterApprovalState(stored, approval)).toBe("approved");
    expect(vNextAdapterApprovalState(parsed, approval)).toBe("approved");
  });

  it("reads the empty declaration every served compile emitted, on every executor and account route", () => {
    const empty = { declared: [], proven: [] };
    for (const body of [rcBase(RC_EXPLICIT), rcRegistering(RC_EXPLICIT), rcAccountless({ accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" } }), rcTyped({ accountRoute: "ACCOUNT_REQUIRED", executor: rcTypedExecutor() })]) {
      const stored = served({ ...body, emailVerification: empty });
      const parsed = parseVNextSemanticAdapter(stored);
      expect(parsed).toMatchObject({ contractHash: stored.contractHash, emailVerification: empty });
      // Without the member the same row is a different contract: its stored hash covers the member.
      expect(parseVNextSemanticAdapter({ ...stored, emailVerification: undefined })).toBeNull();
      expect(parseVNextSemanticAdapter(parsed)).toEqual(parsed);
    }
  });

  it("reads a served legacy-shaped row (no accountRoute/executor) that carries the member", () => {
    const body = { ...rcRegistering(), emailVerification: declared };
    const stored = served(body);
    const parsed = parseVNextSemanticAdapter(stored);
    expect(parsed).toMatchObject({ contractHash: stored.contractHash, accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" }, emailVerification: declared });
    expect(parseVNextSemanticAdapter(parsed)).toEqual(parsed);
  });

  it("never lets a stored declaration be widened, narrowed or stripped under the stored hash", () => {
    const stored = served({ ...rcRegistering(RC_EXPLICIT), emailVerification: declared });
    expect(parseVNextSemanticAdapter({ ...stored, emailVerification: { declared: ["MAGIC_LINK", "OTP"], proven: ["MAGIC_LINK", "OTP"] } })).toBeNull();
    expect(parseVNextSemanticAdapter({ ...stored, emailVerification: { declared: ["MAGIC_LINK"], proven: ["MAGIC_LINK"] } })).toBeNull();
    expect(parseVNextSemanticAdapter({ ...stored, emailVerification: { declared: [], proven: [] } })).toBeNull();
    const { emailVerification: _stripped, ...without } = stored;
    expect(parseVNextSemanticAdapter(without)).toBeNull();
  });
});

describe("(c) an invalid served declaration is refused even when the hash covers it", () => {
  it.each([
    ["an unsorted declared list", { declared: ["OTP", "MAGIC_LINK"], proven: [] }],
    ["an unsorted proven list", { declared: ["MAGIC_LINK", "OTP"], proven: ["OTP", "MAGIC_LINK"] }],
    ["a duplicate shape", { declared: ["MAGIC_LINK", "MAGIC_LINK"], proven: [] }],
    ["an unknown shape", { declared: ["SMS"], proven: [] }],
    ["a lower-case shape", { declared: ["magic_link"], proven: [] }],
    ["proven outside declared", { declared: ["MAGIC_LINK"], proven: ["OTP"] }],
    ["a missing proven list", { declared: ["MAGIC_LINK"] }],
    ["a missing declared list", { proven: [] }],
    ["an extra key", { declared: ["MAGIC_LINK"], proven: ["MAGIC_LINK"], wildcard: true }],
    ["the candidate-draft shape", { shapes: ["MAGIC_LINK"] }],
    ["a non-list", { declared: "MAGIC_LINK", proven: [] }],
    ["null", null],
    ["a bare list", ["MAGIC_LINK"]],
    ["a string", "MAGIC_LINK"],
  ])("refuses %s", (_label, emailVerification) => {
    expect(parseVNextSemanticAdapter(served({ ...rcRegistering(RC_EXPLICIT), emailVerification }))).toBeNull();
  });

  it("refuses a non-empty declaration where no mailbox recipient exists", () => {
    const magic = { declared: ["MAGIC_LINK"], proven: [] };
    // No registration route filling EMAIL.
    expect(parseVNextSemanticAdapter(served({ ...rcBase(RC_EXPLICIT), emailVerification: magic }))).toBeNull();
    const usernameRegistration = RC_REGISTRATION.map((item) => item.valueRef === "EMAIL" ? { ...item, valueRef: "USERNAME", semanticFamily: "FIELD:USERNAME" } : item);
    expect(parseVNextSemanticAdapter(served({ ...rcRegistering(RC_EXPLICIT), routes: { ...rcRegistering().routes, REGISTRATION: usernameRegistration }, emailVerification: magic }))).toBeNull();
    // ACCOUNTLESS and TYPED_API.
    expect(parseVNextSemanticAdapter(served({ ...rcAccountless({ accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" } }), emailVerification: magic }))).toBeNull();
    expect(parseVNextSemanticAdapter(served({ ...rcTyped({ accountRoute: "ACCOUNT_REQUIRED", executor: rcTypedExecutor() }), emailVerification: magic }))).toBeNull();
    // The same rows with an empty declaration are valid (the served compile emitted it everywhere).
    expect(parseVNextSemanticAdapter(served({ ...rcBase(RC_EXPLICIT), emailVerification: { declared: [], proven: [] } }))).not.toBeNull();
  });
});

/** Served hash of `{ ...rcRegistering(RC_EXPLICIT), emailVerification: { declared: [MAGIC_LINK, OTP], proven: [MAGIC_LINK] } }`. */
const SERVED_DECLARED_HASH = "sha256:894e350748b65d751e7f1de51b6efa7d82e1c54af14f48d266312cd98bdf981d";

describe("served rows whose REGISTRATION route begins with NAVIGATE (served completeRegistrationRoute)", () => {
  const nav = rcAction("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTER");
  const withNavigation = (extra: Record<string, unknown>) => ({ ...rcRegistering(extra), routes: { ...rcRegistering().routes, REGISTRATION: [nav, ...RC_REGISTRATION] } });

  it("parses the shape the served compiler wrote (explicit body, navigation first, emailVerification), under the served hash", () => {
    for (const emailVerification of [{ declared: [], proven: [] }, { declared: ["MAGIC_LINK"], proven: ["MAGIC_LINK"] }]) {
      const stored = served({ ...withNavigation(RC_EXPLICIT), emailVerification });
      const parsed = parseVNextSemanticAdapter(stored);
      expect(parsed).toMatchObject({ contractHash: stored.contractHash, emailVerification, routes: { REGISTRATION: [nav, ...RC_REGISTRATION] } });
      expect(parseVNextSemanticAdapter(parsed)).toEqual(parsed);
    }
  });

  it("parses a navigation-first row without the member, and a legacy-shaped one, under their own hashes", () => {
    for (const body of [withNavigation(RC_EXPLICIT), withNavigation({})]) {
      const stored = served(body);
      expect(parseVNextSemanticAdapter(stored)).toMatchObject({ contractHash: stored.contractHash });
    }
  });

  it.each([
    ["navigation alone", [nav]],
    ["navigation and half a registration", [nav, ...RC_REGISTRATION.slice(0, 2)]],
    ["navigation and a submit", [nav, RC_REGISTRATION[3]!]],
    ["a magic-link navigation", [rcAction("NAVIGATE", "EMAIL_VERIFICATION_SUBMIT", null, "NAVIGATION:REGISTER"), ...RC_REGISTRATION]],
    ["a non-navigation intent on NAVIGATE", [rcAction("NAVIGATE", "NON_MUTATING_CONTROL", null, "NAVIGATION:REGISTER"), ...RC_REGISTRATION]],
  ])("still refuses a registration route of %s", (_label, REGISTRATION) => {
    expect(parseVNextSemanticAdapter(served({ ...rcRegistering(RC_EXPLICIT), routes: { ...rcRegistering().routes, REGISTRATION } }))).toBeNull();
  });
});
