import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { compileVNextTypedApiContract, computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";
import { parseVNextSemanticAdapter, planVNextSemanticReplay, vNextAdapterApprovalState } from "./platform-vnext-semantic-adapter";

/**
 * A stored vnext-semantic-adapter/v1 contract comes in two accepted shapes: the compiler's (explicit accountRoute and
 * executor, both inside the hash) and the legacy one written before those keys existed (hash over the body without them;
 * parse returns them as the defaults ACCOUNT_REQUIRED / SEMANTIC_BROWSER). parseVNextSemanticAdapter must be idempotent
 * on its own output for BOTH shapes, because the KNOWN replay planner (planVNextSemanticReplay) re-parses the contract the
 * fulfillment repository already parsed. Before the fix, a legacy-shaped approved adapter parsed, routed and was admitted,
 * and then its first plan failed ADAPTER_REPLAY_CONTRACT_INVALID (and the run degraded the adapter): observed on the full
 * service stack (existing-account harness, namespace elkeb7d2366, images of 39c7a58).
 */
const DOMAIN = "fixture.example.test";
const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
const ROUTES = {
  LOGIN: [action("FILL", "NON_MUTATING_CONTROL", "USERNAME", "FIELD:USERNAME"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
  PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "PLACEMENT_CONTENT", "FIELD:PLACEMENT_CONTENT"), action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT")],
};
const body = (extra: Record<string, unknown> = {}) => ({ schemaVersion: "vnext-semantic-adapter/v1", exactDomain: DOMAIN, ...extra,
  candidateRef: "adapter-candidate:semantic-adapter-test", publicEvidenceId: "public-evidence:semantic-adapter-test",
  entrypoints: { login: `https://${DOMAIN}/login`, placement: `https://${DOMAIN}/settings/profile` }, routes: ROUTES });
type StoredContract = Record<string, unknown> & { contractHash: string; candidateRef: string; publicEvidenceId: string; routes: typeof ROUTES };
const hashed = (b: Record<string, unknown>): StoredContract => ({ ...b, contractHash: `sha256:${createHash("sha256").update(stableSerialize(b)).digest("hex")}` }) as StoredContract;
const legacy = () => hashed(body());
const canonical = () => hashed(body({ accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" } }));

describe("parseVNextSemanticAdapter is idempotent on its own output", () => {
  it.each([["the legacy shape", legacy], ["the compiler shape", canonical]])("re-parses %s to the identical contract with the same hash", (_label, make) => {
    const stored = make();
    const once = parseVNextSemanticAdapter(stored);
    expect(once).not.toBeNull();
    expect(once!.contractHash).toBe(stored.contractHash);
    expect(once).toMatchObject({ accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" } });
    const twice = parseVNextSemanticAdapter(once);
    expect(twice).toEqual(once);
    // The approval binding (contractHash) stays the stored one either way.
    const approval = { revokedAt: null, contractHash: stored.contractHash, candidateRef: stored.candidateRef, publicEvidenceId: stored.publicEvidenceId, domain: DOMAIN };
    expect(vNextAdapterApprovalState(stored, approval)).toBe("approved");
    expect(vNextAdapterApprovalState(once, approval)).toBe("approved");
  });

  it("plans the KNOWN LOGIN replay from the already parsed legacy contract (the fulfillment repository's input)", () => {
    const parsed = parseVNextSemanticAdapter(legacy());
    const planned = planVNextSemanticReplay(parsed, loginFormState(), "LOGIN");
    expect(planned.source).toBe("DETERMINISTIC");
    expect(planned.plan.nodes.map((node) => node.kind === "BROWSER_ACTION" ? node.actionId : null)).toEqual(["fill-username", "fill-password", "submit-login"]);
  });

  it.each([
    ["an explicit non-default account route", { accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" } }],
    ["an explicit executor with extra members", { accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER", extra: true } }],
  ])("never lets a legacy hash cover %s", (_label, explicit) => {
    const stored = legacy();
    expect(parseVNextSemanticAdapter({ ...stored, ...explicit })).toBeNull();
  });

  it("never lets a legacy hash cover a non-default account route that the route shape would otherwise admit", () => {
    // ACCOUNTLESS is a valid route shape for a body without login/registration routes, so here ONLY the legacy-defaults
    // guard refuses an explicit ACCOUNTLESS carrying the legacy (route-less) hash.
    const accountless = { schemaVersion: "vnext-semantic-adapter/v1", exactDomain: DOMAIN, candidateRef: "adapter-candidate:semantic-adapter-test",
      publicEvidenceId: "public-evidence:semantic-adapter-test", entrypoints: { placement: `https://${DOMAIN}/settings/profile` }, routes: { PLACEMENT: ROUTES.PLACEMENT } };
    const legacyHash = hashed(accountless).contractHash;
    expect(parseVNextSemanticAdapter({ ...accountless, accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" }, contractHash: legacyHash })).toBeNull();
    // The same body hashed WITH the explicit pair is the accepted ACCOUNTLESS contract.
    expect(parseVNextSemanticAdapter(hashed({ ...accountless, accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" } }))).toMatchObject({ accountRoute: "ACCOUNTLESS" });
  });

  it("still refuses any changed route under either hash", () => {
    for (const stored of [legacy(), canonical(), parseVNextSemanticAdapter(legacy()) as unknown as StoredContract]) {
      const tampered = { ...stored, routes: { ...stored.routes, LOGIN: [...stored.routes.LOGIN.slice(0, 2), action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:OTHER")] } };
      expect(parseVNextSemanticAdapter(tampered)).toBeNull();
    }
  });
});

/**
 * Root1568 repair: a stored contract that carries ONLY ONE of accountRoute/executor used to be hashed as the legacy body
 * (without either key), so a present NON-default value was outside the hash: an executor-only TYPED_API, or an
 * accountRoute-only ACCOUNTLESS, was accepted under the hash of a body that never stated it. The legacy hash may cover
 * only the normalized defaults (ACCOUNT_REQUIRED + SEMANTIC_BROWSER); every other semantics must carry the explicit hash.
 * Each negative uses a route body that is genuinely valid for the claimed semantics, so ONLY the hash guard refuses it.
 */
const ACCOUNTLESS_BODY = { schemaVersion: "vnext-semantic-adapter/v1", exactDomain: DOMAIN, candidateRef: "adapter-candidate:semantic-adapter-test",
  publicEvidenceId: "public-evidence:semantic-adapter-test", entrypoints: { placement: `https://${DOMAIN}/settings/profile` }, routes: { PLACEMENT: ROUTES.PLACEMENT } };
const TYPED_DOMAIN = "site.test";
function typedExecutor() {
  const field = (name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") => ({ name, source: { kind: "VALUE_REF" as const, valueRef } });
  return { kind: "TYPED_API" as const, contract: compileVNextTypedApiContract({
    exactDomain: TYPED_DOMAIN, apiOrigin: "https://api.site.test", capabilityEvidenceRef: `ev:${"e".repeat(64)}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/register", encoding: "FORM_URLENCODED", fields: [field("slug", "ACCOUNT_SLUG"), field("name", "DISPLAY_NAME")], responseSecretPath: ["result", "token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/account", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL")], responseProofPath: ["result", "slug"] },
      placement: { operationId: "placement", method: "POST", path: "/place", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/list", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), { name: "offset", source: { kind: "LITERAL", value: "0" } }, { name: "limit", source: { kind: "LITERAL", value: "50" } }], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  }) };
}
const TYPED_BODY = { schemaVersion: "vnext-semantic-adapter/v1", exactDomain: TYPED_DOMAIN, candidateRef: "candidate:typed", publicEvidenceId: "evidence:typed",
  entrypoints: { register: "https://api.site.test/register", placement: "https://api.site.test/place" },
  routes: {
    REGISTRATION: [action("CLICK", "REGISTRATION_SUBMIT", null, "TYPED_API:REGISTRATION")],
    PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "TYPED_API:TARGET_URL"), action("CLICK", "PLACEMENT_WRITE", null, "TYPED_API:PLACEMENT")],
  } };

describe("parseVNextSemanticAdapter covers every non-default semantics by the hash (one-present asymmetric input)", () => {
  it("refuses an accountRoute-only ACCOUNTLESS contract carrying the legacy hash", () => {
    const stored = { ...ACCOUNTLESS_BODY, accountRoute: "ACCOUNTLESS", contractHash: hashed(ACCOUNTLESS_BODY).contractHash };
    expect(parseVNextSemanticAdapter(stored)).toBeNull();
  });

  it("refuses an executor-only TYPED_API contract carrying the legacy hash", () => {
    const stored = { ...TYPED_BODY, executor: typedExecutor(), contractHash: hashed(TYPED_BODY).contractHash };
    expect(parseVNextSemanticAdapter(stored)).toBeNull();
  });

  it("accepts the same asymmetric inputs when their hash covers the normalized explicit semantics, and re-parses them unchanged", () => {
    const accountless = parseVNextSemanticAdapter({ ...ACCOUNTLESS_BODY, accountRoute: "ACCOUNTLESS",
      contractHash: hashed({ ...ACCOUNTLESS_BODY, accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" } }).contractHash });
    expect(accountless).toMatchObject({ accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" } });
    expect(parseVNextSemanticAdapter(accountless)).toEqual(accountless);
    const typed = parseVNextSemanticAdapter({ ...TYPED_BODY, executor: typedExecutor(),
      contractHash: hashed({ ...TYPED_BODY, accountRoute: "ACCOUNT_REQUIRED", executor: typedExecutor() }).contractHash });
    expect(typed).toMatchObject({ accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "TYPED_API" } });
    expect(parseVNextSemanticAdapter(typed)).toEqual(typed);
  });

  it.each([
    ["neither key", {}],
    ["accountRoute ACCOUNT_REQUIRED only", { accountRoute: "ACCOUNT_REQUIRED" }],
    ["executor SEMANTIC_BROWSER only", { executor: { kind: "SEMANTIC_BROWSER" } }],
    ["both exact defaults", { accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" } }],
  ])("keeps the legacy hash valid for %s (normalized defaults) and parses idempotently", (_label, keys) => {
    const stored = { ...legacy(), ...keys };
    const once = parseVNextSemanticAdapter(stored);
    expect(once).toMatchObject({ accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" }, contractHash: legacy().contractHash });
    expect(parseVNextSemanticAdapter(once)).toEqual(once);
  });

  it("keeps the canonical explicit hash valid for the default semantics, with either key or both present", () => {
    for (const keys of [{}, { accountRoute: "ACCOUNT_REQUIRED" }, { executor: { kind: "SEMANTIC_BROWSER" } }]) {
      const parsed = parseVNextSemanticAdapter({ ...body(), ...keys, contractHash: canonical().contractHash });
      expect(parsed).toMatchObject({ accountRoute: "ACCOUNT_REQUIRED", contractHash: canonical().contractHash });
      expect(parseVNextSemanticAdapter(parsed)).toEqual(parsed);
    }
    expect(parseVNextSemanticAdapter(canonical())).toMatchObject({ contractHash: canonical().contractHash });
  });
});

function control(controlId: string, semanticRole: "USERNAME" | "PASSWORD" | "UNKNOWN"): StructuredPageState["controls"][number] {
  const button = semanticRole === "UNKNOWN";
  return { controlId, surfaceId: "login-form", kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: null,
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole,
    labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`, required: !button, disabled: false,
    completion: button ? "UNKNOWN" : "PRESENT", capabilities: button ? ["CLICK"] : ["FILL"], validation: [] } as StructuredPageState["controls"][number];
}

function loginFormState(): StructuredPageState {
  const evidence = { ref: `ev:${"e".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"b".repeat(64)}` as const };
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: "semantic-adapter-test-login", capturedAt: new Date().toISOString(), stage: "LOGGING_IN",
    site: { siteId: "semantic-adapter-test-site", canonicalHost: DOMAIN, location: { scheme: "https", origin: `https://${DOMAIN}`, path: "/login", pathClass: "LOGIN", queryKeys: [] } },
    page: { kind: "LOGIN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [{ surfaceId: "login-form", role: "LOGIN", formFingerprint: `sha256:${"c".repeat(64)}`, method: "POST", actionPath: "/login", active: true, blockers: [],
      readiness: { required: 2, satisfied: 2, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidence.ref] } }],
    controls: [control("username-control", "USERNAME"), control("password-control", "PASSWORD"), control("submit-control", "UNKNOWN")],
    actions: [
      { actionId: "fill-username", tool: "FILL", controlId: "username-control", navigationRef: null, navigation: null, valueRef: "USERNAME", semanticFamily: "FIELD:USERNAME", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidence.ref] },
      { actionId: "fill-password", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidence.ref] },
      { actionId: "submit-login", tool: "CLICK", controlId: "submit-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:LOGIN", derivedIntent: "LOGIN_SUBMIT", evidenceRefs: [evidence.ref] },
    ],
    blockers: [],
    progress: { businessCheckpoint: "LOGIN_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [evidence],
  } as Omit<StructuredPageState, "hashes">;
  return { ...base, hashes: computeStructuredPageStateHashes(base, null) } as StructuredPageState;
}
