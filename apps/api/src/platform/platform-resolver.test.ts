import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { compileVNextTypedApiContract } from "@veriflow/shared";
import { forecastProjectRouteCost } from "./platform-provider-cost";
import { parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";
import { budgetFailure } from "./platform-budget";
import { AdapterResolverService, adapterResolverWeights, classifyExactAdapterVersion, scoreFingerprint } from "./platform-resolver";
import type { InteractionFingerprint, SiteContract } from "./platform-domain";

const exact: InteractionFingerprint = { registrationKind: "email_password", placementKind: "user_profile", publicationKind: "instant", detectedPaths: { register: "/register", login: "/login" }, formSignature: ["email", "password"], authMarkers: ["login"], frameworkHints: ["nodebb"], networkHints: ["/session"] };
describe("deterministic adapter resolution primitives", () => {
  it("scores matching families higher than incompatible ones", () => {
    expect(scoreFingerprint(exact, exact, adapterResolverWeights())).toBeGreaterThan(.9);
    expect(scoreFingerprint(exact, { ...exact, registrationKind: "social_auth", placementKind: "unknown", formSignature: [], detectedPaths: {} }, adapterResolverWeights())).toBeLessThan(.5);
  });
  it("stops on an exceeded budget", () => expect(budgetFailure({ spentUsd: 1.01, browserSeconds: 1, retryCount: 0, stageRetries: 0 })).toMatchObject({ status: "human_required", failureCode: "budget_exceeded" }));

  it("classifies only contracts executable by the current deterministic seams", () => {
    expect(classifyExactAdapterVersion(binding(executableContract())).classification).toBe("EXECUTABLE");
    const publicOnly = executableContract(); publicOnly.flows = { publicVerification: publicOnly.flows.publicVerification };
    expect(classifyExactAdapterVersion(binding(publicOnly)).classification).toBe("PUBLIC_VERIFICATION_ONLY");
    const unsupported = executableContract(); unsupported.flows.placement!.actions.push({ type: "select", target: { label: "Kind" }, valueFrom: "displayName" });
    expect(classifyExactAdapterVersion(binding(unsupported))).toMatchObject({ classification: "PARTIAL", reasons: expect.arrayContaining(["unsupported_dsl_action:select"]) });
    expect(classifyExactAdapterVersion(binding({ ...executableContract(), domain: "other.test" }))).toMatchObject({ classification: "INVALID" });
  });

  it("selects KNOWN only with an executable exact version and ready deterministic handoff", async () => {
    const credential = vi.fn(); const email = vi.fn();
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => [binding(executableContract())]) }, productionFullFlowApproval: { findFirst: vi.fn(async () => ({ id: "approval", runId: "run" })) }, siteAccountCredential: { findFirst: credential }, emailAccount: { findFirst: email } };
    const service = new AdapterResolverService(prisma as never, {} as never, { get: vi.fn(() => "a".repeat(40)) } as never);

    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] })).resolves.toMatchObject({ route: "KNOWN", adapterEligibilityClass: "EXECUTABLE", executorKind: "BOUNDED_ADAPTIVE_AGENT", approvalId: "approval", runId: "run" });
    expect(credential).not.toHaveBeenCalled();
    expect(email).not.toHaveBeenCalled();
  });

  it("routes a generated VNext adapter only with an active operator approval", async () => {
    const approval = vi.fn();
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => [binding(vnextContract() as never, activeApproval())]) }, productionFullFlowApproval: { findFirst: approval } };
    const service = new AdapterResolverService(prisma as never, {} as never, { get: vi.fn(() => "a".repeat(40)) } as never);

    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] })).resolves.toMatchObject({ route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE", adapterVersionId: "version", accountRouteKind: "FRESH_REGISTRATION" });
    expect(approval).not.toHaveBeenCalled();
  });

  it("routes an approved accountless adapter with zero-registration authority", async () => {
    const contract = accountlessVnextContract();
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => [binding(contract as never, activeApproval(contract as never))]) }, productionFullFlowApproval: { findFirst: vi.fn() } };
    const service = new AdapterResolverService(prisma as never, {} as never, { get: vi.fn(() => "a".repeat(40)) } as never);

    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] }))
      .resolves.toMatchObject({ route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", accountRouteKind: "ACCOUNTLESS" });
  });

  it("routes a typed-API adapter through an existing token without requiring a browser LOGIN route", async () => {
    const contract = typedApiVnextContract();
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => [binding(contract as never, activeApproval(contract as never))]) }, productionFullFlowApproval: { findFirst: vi.fn() } };
    const service = new AdapterResolverService(prisma as never, {} as never, { get: vi.fn(() => "a".repeat(40)) } as never);

    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [], existingAccountReady: true, existingCredentialAccessKind: "TYPED_API_TOKEN" }))
      .resolves.toMatchObject({ route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", accountRouteKind: "EXISTING_CREDENTIAL", semanticExecutorKind: "TYPED_API" });
  });

  it.each([
    ["unknown action vocabulary", { tool: "EXECUTE_SCRIPT", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" }],
    ["missing login mutation", { tool: "CLICK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: "login-submit" }],
    ["missing required login fills", { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" }],
  ])("does not classify a VNext contract with %s as executable", (_label, loginAction) => {
    const valid = vnextContract();
    const { contractHash: _contractHash, ...body } = valid;
    const malformedBody = { ...body, routes: { ...body.routes, LOGIN: [loginAction] } };
    const malformed = {
      ...malformedBody,
      contractHash: `sha256:${createHash("sha256").update(canonicalJson(malformedBody)).digest("hex")}`,
    };

    expect(classifyExactAdapterVersion(binding(malformed as never))).toMatchObject({ classification: "INVALID" });
  });

  it("rejects a placement replay route without the required WEBSITE fill", () => {
    const valid = vnextContract();
    const { contractHash: _contractHash, ...body } = valid;
    const malformedBody = {
      ...body,
      routes: {
        ...body.routes,
        PLACEMENT: [{ tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" }],
      },
    };
    const malformed = {
      ...malformedBody,
      contractHash: `sha256:${createHash("sha256").update(canonicalJson(malformedBody)).digest("hex")}`,
    };

    expect(classifyExactAdapterVersion(binding(malformed as never))).toMatchObject({ classification: "INVALID" });
  });

  it("rejects a fresh-registration replay route without required credential fills", () => {
    const valid = vnextContract();
    const { contractHash: _contractHash, ...body } = valid;
    const malformedBody = {
      ...body,
      routes: {
        ...body.routes,
        REGISTRATION: [{ tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "registration-submit" }],
      },
    };
    const malformed = {
      ...malformedBody,
      contractHash: `sha256:${createHash("sha256").update(canonicalJson(malformedBody)).digest("hex")}`,
    };

    expect(classifyExactAdapterVersion(binding(malformed as never))).toMatchObject({ classification: "INVALID" });
  });

  it.each([
    ["missing", null, "VNEXT_ADAPTER_OPERATOR_APPROVAL_MISSING"],
    ["revoked", { ...activeApproval(), revokedAt: new Date() }, "VNEXT_ADAPTER_OPERATOR_APPROVAL_REVOKED"],
    ["mismatched", { ...activeApproval(), contractHash: "sha256:stale" }, "VNEXT_ADAPTER_OPERATOR_APPROVAL_MISMATCH"],
  ] as const)("routes a VNext adapter with %s operator approval to UNKNOWN", async (_label, vnextApproval, reasonCode) => {
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => [binding(vnextContract() as never, vnextApproval)]) }, productionFullFlowApproval: { findFirst: vi.fn() } };
    const service = new AdapterResolverService(prisma as never, {} as never, { get: vi.fn(() => "a".repeat(40)) } as never);

    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] })).resolves.toMatchObject({ route: "UNKNOWN", reasonCode, adapterEligibilityClass: "PARTIAL" });
  });

  it("falls back to Goal Agent when an existing-account adapter has no fresh-registration route", async () => {
    const contract = vnextContract(false);
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => [binding(contract as never, activeApproval(contract))]) }, productionFullFlowApproval: { findFirst: vi.fn() } };
    const service = new AdapterResolverService(prisma as never, {} as never, {} as never);
    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [], existingAccountReady: false })).resolves.toMatchObject({ route: "UNKNOWN", reasonCode: "VNEXT_ADAPTER_ACCOUNT_ROUTE_MISSING" });
    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [], existingAccountReady: true })).resolves.toMatchObject({ route: "KNOWN" });
  });

  it.each([
    ["partial", [binding(partialContract())], "PARTIAL"],
    ["public-verification-only", [binding(({ ...executableContract(), flows: { publicVerification: executableContract().flows.publicVerification } }))], "PUBLIC_VERIFICATION_ONLY"],
    ["uncertified candidate", [candidateBinding(executableContract())], "INVALID"],
    ["absent", [], "UNKNOWN"]
  ] as const)("routes %s to research before resource proof", async (_label, bindings, classification) => {
    const credential = vi.fn(); const email = vi.fn();
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => bindings) }, productionFullFlowApproval: { findFirst: vi.fn() }, siteAccountCredential: { findFirst: credential }, emailAccount: { findFirst: email } };
    const service = new AdapterResolverService(prisma as never, {} as never, { get: vi.fn(() => "a".repeat(40)) } as never);
    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] })).resolves.toMatchObject({ route: "UNKNOWN", adapterEligibilityClass: classification });
    expect(credential).not.toHaveBeenCalled(); expect(email).not.toHaveBeenCalled();
  });

  it.each([
    ["USERNAME only", ["USERNAME"], false, null],
    ["LOGIN_IDENTIFIER only", ["LOGIN_IDENTIFIER"], false, null],
    ["EMAIL required", ["EMAIL"], true, "PROVIDER_COST_UNKNOWN_MAILBOX"],
    ["mixed USERNAME and EMAIL without verification declaration", ["USERNAME", "EMAIL"], true, "PROVIDER_COST_UNKNOWN_MAILBOX"],
  ] as const)("derives fresh CANDIDATE mailbox cost from %s registration evidence", async (_label, identifiers, mailboxRequired, blocker) => {
    const contract = mailboxCandidateContract(identifiers);
    expect(contract).not.toHaveProperty("emailVerification");
    const service = candidateResolver(contract);
    const route = await service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] });
    expect(route).toMatchObject({ route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", candidateId: "draft-one",
      candidateRef: contract.candidateRef, candidateHash: contract.candidateHash, accountRouteKind: "FRESH_REGISTRATION", mailboxRequired });
    // Use the real quote function without any prepaid inventory or execution setting. Only mail's quote is free
    // when the validated route proves it unused; the independent browser cost blocker must remain.
    const forecast = forecastProjectRouteCost({ executorKind: route.semanticExecutorKind!, accountRouteKind: route.accountRouteKind!,
      mailboxRequired: route.mailboxRequired ?? null, requiresProxy: false, maxCaptchaSolves: 0 });
    expect(forecast.blockers).toContain("PROVIDER_COST_UNKNOWN_BROWSER");
    expect(forecast.quotes.find((quote) => quote.category === "mailbox")).toMatchObject(mailboxRequired === false
      ? { state: "FREE", basis: "not_used", blocker: null }
      : { state: "UNKNOWN", blocker });
    expect(forecast.blockers.filter((code) => code.includes("MAILBOX"))).toEqual(blocker ? [blocker] : []);
  });

  it("requires mail for a mixed CANDIDATE that also declares e-mail verification", async () => {
    const contract = mailboxCandidateContract(["USERNAME", "EMAIL"], "browser", true);
    const route = await candidateResolver(contract).resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] });
    expect(route).toMatchObject({ reasonCode: "VNEXT_CANDIDATE_READY", accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: true });
  });

  it("keeps KNOWN mixed-identifier mailbox semantics separate from CANDIDATE explicit-email commands", async () => {
    const { contractHash: _hash, ...base } = vnextContract();
    const body = { ...base, routes: { ...base.routes, REGISTRATION: [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "USERNAME", semanticFamily: "registration-username" },
      ...base.routes.REGISTRATION!,
    ] } };
    const contract = { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => [binding(contract as never, activeApproval(contract as never))]) } };
    const service = new AdapterResolverService(prisma as never, {} as never, {} as never);
    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] }))
      .resolves.toMatchObject({ route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: null });
  });

  it.each(["existing account", "accountless", "typed API"] as const)("requires no fresh mailbox for a CANDIDATE using %s", async (kind) => {
    const contract = mailboxCandidateContract(["EMAIL"], kind === "accountless" ? "accountless" : kind === "typed API" ? "typed" : "browser");
    const service = candidateResolver(contract);
    await expect(service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true,
      humanGates: [], existingAccountReady: kind === "existing account" })).resolves.toMatchObject({
        reasonCode: "VNEXT_CANDIDATE_READY", accountRouteKind: kind === "existing account" ? "EXISTING_CREDENTIAL" : kind === "accountless" ? "ACCOUNTLESS" : "FRESH_REGISTRATION",
        mailboxRequired: false,
      });
  });

  it("keeps an invalid candidate hash out of the deterministic candidate route", async () => {
    const valid = mailboxCandidateContract(["USERNAME"]);
    const service = candidateResolver({ ...valid, candidateHash: `sha256:${"f".repeat(64)}` });
    const route = await service.resolveConveyorRoute({ domain: "site.test", siteId: "site", entityId: "entity", automationAllowed: true, humanGates: [] });
    expect(route.reasonCode).toBe("NO_EXACT_ADAPTER");
    expect(route.candidateRef).toBeUndefined();
    expect(route.mailboxRequired).toBeUndefined();
  });

  it("proves generic fresh-resource readiness without allocating it", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-08-24T15:00:00.000Z"));
    const prisma = { siteAccountCredential: { findFirst: vi.fn(async () => null) }, emailAccount: { findFirst: vi.fn(async () => ({ id: "mail" })) } };
    const service = new AdapterResolverService(prisma as never, {} as never, {} as never);
    try {
      await expect(service.registrationResourceAvailable("site")).resolves.toBe(true);
      expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ siteAccounts: { none: { siteId: "site" } }, resourceLeases: { none: { status: "active", releasedAt: null, expiresAt: { gt: new Date("2026-08-24T15:00:00.000Z") } } }, registrationMailboxLeases: { none: { status: "active", expiresAt: { gt: new Date("2026-08-24T15:00:00.000Z") } } } }) }));
    } finally { vi.useRealTimers(); }
  });
});

function binding(contract: SiteContract, vnextApproval: ReturnType<typeof activeApproval> | null = null) { return { domain: "site.test", adapterId: "adapter", adapterVersionId: "version", adapter: { type: "exact", status: "production" }, adapterVersion: { id: "version", contract, vnextApproval } }; }
function candidateBinding(contract: SiteContract) { return { ...binding(contract), adapter: { type: "exact", status: "candidate" } }; }
function activeApproval(contract = vnextContract()) { return { adapterVersionId: "version", approvedByUserId: "operator", approvedAt: new Date(), revokedAt: null as Date | null, domain: contract.exactDomain, contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId }; }
function partialContract() { const contract = executableContract(); contract.flows.placement!.actions.push({ type: "select", target: { label: "Kind" }, valueFrom: "displayName" }); return contract; }
function executableContract(): SiteContract {
  return {
    id: "exact-full-flow", domain: "site.test", version: 1, adapterType: "exact", policy: { automationAllowed: true, allowedHosts: ["site.test"], humanGates: [] },
    capabilities: ["login", "edit_profile", "verify_public_page"], entrypoints: { login: "https://site.test/login", placement: "https://site.test/profile" }, auth: { kind: "password" },
    loginFlow: { loginUrl: "https://site.test/login", emailTarget: { label: "Email" }, passwordTarget: { label: "Password" }, submitTarget: { role: "button", name: "Login" }, successAssertions: [{ kind: "url_matches", value: "/dashboard" }], failureSelectors: [{ text: "Invalid login" }], captchaStopSelectors: [{ text: "CAPTCHA" }], allowedHosts: ["site.test"] },
    flows: { placement: { actions: [{ type: "goto", url: "https://site.test/profile" }, { type: "fill", target: { label: "Website" }, valueFrom: "website" }, { type: "click", target: { role: "button", name: "Save" } }, { type: "extract", target: { testId: "candidate-url" }, saveAs: "candidatePublicUrl" }] }, publicVerification: { actions: [{ type: "goto", valueFrom: "candidatePublicUrl" }] } },
    successAssertions: { registration: [], login: [], placement: [{ kind: "element_visible", value: "Saved", target: { text: "Saved" } }], publicPage: [{ kind: "visible_text", value: "Public profile" }, { kind: "element_absent", value: "login", target: { text: "Login" } }, { kind: "element_absent", value: "dashboard", target: { text: "Dashboard" } }, { kind: "element_absent", value: "preview", target: { text: "Preview" } }, { kind: "element_absent", value: "pending", target: { text: "Pending" } }] },
    fingerprint: exact, confidence: 1
  };
}

function vnextContract(withRegistration = true) {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: "site.test", candidateRef: "candidate:one", publicEvidenceId: "evidence:one",
    entrypoints: { ...(withRegistration ? { register: "https://site.test/register" } : {}), login: "https://site.test/login", placement: "https://site.test/profile" },
    routes: {
      ...(withRegistration ? { REGISTRATION: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "registration-email" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "registration-password" },
        { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "registration-submit" },
      ] } : {}),
      LOGIN: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" },
        { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" },
      ],
      PLACEMENT: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
        { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" },
      ],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}
function accountlessVnextContract() {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: "site.test", accountRoute: "ACCOUNTLESS", executor: { kind: "SEMANTIC_BROWSER" }, candidateRef: "candidate:accountless", publicEvidenceId: "evidence:accountless",
    entrypoints: { placement: "https://site.test/profile" },
    routes: { PLACEMENT: [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
      { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-write" },
    ] },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}
function typedApiVnextContract() {
  const field = (name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") => ({ name, source: { kind: "VALUE_REF" as const, valueRef } });
  const executorContract = compileVNextTypedApiContract({
    exactDomain: "site.test", apiOrigin: "https://api.site.test", capabilityEvidenceRef: `ev:${"e".repeat(64)}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/register", encoding: "FORM_URLENCODED", fields: [field("slug", "ACCOUNT_SLUG"), field("name", "DISPLAY_NAME")], responseSecretPath: ["result", "token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/account", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL")], responseProofPath: ["result", "slug"] },
      placement: { operationId: "placement", method: "POST", path: "/place", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), field("title", "PLACEMENT_TITLE"), field("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/list", encoding: "FORM_URLENCODED", fields: [field("token", "API_CREDENTIAL"), { name: "offset", source: { kind: "LITERAL", value: "0" } }, { name: "limit", source: { kind: "LITERAL", value: "50" } }], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: "site.test", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "TYPED_API", contract: executorContract }, candidateRef: "candidate:typed", publicEvidenceId: "evidence:typed",
    entrypoints: { register: "https://api.site.test/register", placement: "https://api.site.test/place" },
    routes: {
      REGISTRATION: [{ tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "TYPED_API:REGISTRATION" }],
      PLACEMENT: [{ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "TYPED_API:TARGET_URL" }, { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "TYPED_API:PLACEMENT" }],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}
function canonicalJson(value: unknown): string { return JSON.stringify(sortValue(value)); }
function sortValue(value: unknown): unknown { if (Array.isArray(value)) return value.map(sortValue); if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue((value as Record<string, unknown>)[key])])); return value; }

/** Real parseable candidate drafts; registration identifiers are the only changing evidence in the fresh cases. */
function mailboxCandidateContract(identifiers: readonly string[], kind: "browser" | "accountless" | "typed" = "browser", declareVerification = false) {
  const action = (tool: string, derivedIntent: string, valueRef: string | null) => ({
    tool, derivedIntent, valueRef, semanticFamily: `candidate:${derivedIntent}:${valueRef ?? "submit"}`, evidenceReferenceId: `ref-${valueRef ?? derivedIntent}`,
  });
  const typed = kind === "typed" ? typedApiVnextContract() : null;
  const body = {
    schemaVersion: "vnext-adapter-candidate-draft/v1", exactDomain: "site.test", state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    accountRoute: kind === "accountless" ? "ACCOUNTLESS" : "ACCOUNT_REQUIRED",
    ...(typed ? { executor: { ...typed.executor, evidenceReferenceId: "ref-api" } } : { planningMode: "STAGED" }),
    source: { acceptedEvidenceManifestId: "manifest-one", manifestHash: "a".repeat(64), snapshotHash: "b".repeat(64), aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-one", packageHash: "d".repeat(64) }], promptVersion: "accepted-evidence-vnext-candidate-v13", attemptOrdinal: 1 },
    entrypoints: typed ? { register: typed.entrypoints.register }
      : kind === "accountless" ? { placement: "https://site.test/profile" } : { register: "https://site.test/register" },
    routes: typed ? { REGISTRATION: [action("CLICK", "REGISTRATION_SUBMIT", null)] }
      : kind === "accountless" ? { PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "WEBSITE"), action("CLICK", "PLACEMENT_WRITE", null)] }
        : { REGISTRATION: [...identifiers.map((ref) => action("FILL", "NON_MUTATING_CONTROL", ref)), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD"), action("CLICK", "REGISTRATION_SUBMIT", null)] },
    ...(declareVerification ? { emailVerification: { shapes: ["MAGIC_LINK"] } } : {}),
    unresolvedStages: ["PUBLIC_VERIFICATION"], proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null }, repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  const candidateRef = `adapter-candidate-draft:${createHash("sha256").update(canonicalJson({ ...body, candidateHash })).digest("hex")}`;
  const contract = { ...body, candidateRef, candidateHash };
  expect(parseVNextAdapterCandidateDraft(contract)).not.toBeNull();
  return contract;
}

function candidateResolver(contract: ReturnType<typeof mailboxCandidateContract>) {
  const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => []) },
    vNextAdapterCandidateDraft: { findFirst: vi.fn(async () => ({ id: "draft-one", candidateRef: contract.candidateRef, contract })) } };
  return new AdapterResolverService(prisma as never, {} as never, {} as never);
}
