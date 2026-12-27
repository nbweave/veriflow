import { describe, expect, it, vi } from "vitest";
import { projectAccountRef } from "../projects/project-account-capability";
import { assertKnownReplayCurrentBinding, assertVNextAdapterApproval } from "./placement-fulfillment-durable-internal";
import { AdapterResolverService } from "./platform-resolver";
import { PlatformVNextAdapterRegistryService } from "./platform-vnext-adapter-registry.service";
import {
  LOGIN_PROOF_FORM_EXTRACTION, VNEXT_LOGIN_PROOF_APPROVAL_STAGE, VNEXT_LOGIN_PROOF_ROUTE_REASON, VNEXT_LOGIN_PROOF_WRITER,
  assertLoginProofPurpose, compileVNextLoginProofAdapter, loginProofApprovalHash, loginProofPolicyReference, observedLoginProofForm,
  parseVNextLoginProofAdapter, validLoginProofApproval,
} from "./platform-vnext-login-proof-adapter";
import { parseVNextSemanticAdapter, vNextAdapterApprovalState } from "./platform-vnext-semantic-adapter";

const accountProofSubject = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./platform-account-proof", async (importOriginal) => ({ ...(await importOriginal<typeof import("./platform-account-proof")>()), assertAccountProofSubject: accountProofSubject }));

const NOW = new Date();
const OBSERVED = new Date(NOW.getTime() - 23 * 60_000);
const HEX = "a".repeat(64);
const DOMAIN = "social-fixture-b.example";

function contract(overrides: Partial<Parameters<typeof compileVNextLoginProofAdapter>[0]> = {}) {
  return compileVNextLoginProofAdapter({ domain: DOMAIN, loginIdentifierRef: "USERNAME",
    evidence: { id: "evidence-1", evidenceHash: HEX, targetUrl: "https://social-fixture-b.example/welcome", observedAt: OBSERVED }, ...overrides });
}

function approvalRows(overrides: { approval?: Record<string, unknown>; adapter?: Record<string, unknown>; version?: Record<string, unknown> } = {}) {
  const c = contract();
  // A legitimately approved row that later expired keeps its own (hashed) expiry.
  // Unexpired against both the fixed NOW (pure checks) and the wall clock (the resolver reads new Date()).
  const expiresAt = (overrides.approval?.expiresAt as Date | undefined) ?? new Date(Math.max(NOW.getTime(), Date.now()) + 30 * 60_000);
  const base = { id: "approval-1", siteId: "site-1", siteAccountCredentialId: "credential-1", adapterId: "adapter-1", adapterVersionId: "version-1",
    allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, approvedByUserId: "user-1", expiresAt, policyReference: loginProofPolicyReference(c),
    oneShot: true, status: "APPROVED_NOT_STARTED", consumedAt: null, revokedAt: null, sourceLane: "VNEXT", writerId: VNEXT_LOGIN_PROOF_WRITER, runId: null };
  const approval = { ...base, approvalHash: loginProofApprovalHash({ siteId: "site-1", credentialId: "credential-1", adapterId: "adapter-1", adapterVersionId: "version-1",
    contractHash: c.contractHash, approvedByUserId: "user-1", expiresAt, policyReference: base.policyReference }), ...overrides.approval } as any;
  const adapter = { id: "adapter-1", type: "exact", status: "candidate", sourceLane: "VNEXT", writerId: VNEXT_LOGIN_PROOF_WRITER, ...overrides.adapter } as any;
  const version = { id: "version-1", adapterId: "adapter-1", contract: c, sourceLane: "VNEXT", writerId: VNEXT_LOGIN_PROOF_WRITER, ...overrides.version } as any;
  return { approval, adapter, version, contract: c };
}

const welcome = (overrides: Record<string, unknown> = {}) => ({
  id: "enrichment-1", sourceUrl: "https://social-fixture-b.example/", contentHash: HEX, observedAt: OBSERVED, blockedReason: null,
  forms: [{ pageUrl: "https://social-fixture-b.example/welcome", formIndex: 0, action: "https://social-fixture-b.example/welcome", method: "post", semanticType: "LOGIN",
    fields: [{ type: "text", name: "username" }, { type: "password", name: "password" }, { type: "checkbox", name: "remember_device", id: "remember_device" }] }],
  ...overrides,
});

describe("Root1780 LOGIN_PROOF_ONLY contract", () => {
  it("round-trips one closed, hash-bound contract with only a login entrypoint", () => {
    const c = contract();
    expect(c).toMatchObject({ schemaVersion: "vnext-login-proof-adapter/v1", purpose: "LOGIN_PROOF_ONLY", exactDomain: DOMAIN, accountRoute: "ACCOUNT_REQUIRED",
      executor: { kind: "SEMANTIC_BROWSER" }, loginIdentifierRef: "USERNAME", entrypoints: { login: "https://social-fixture-b.example/welcome" } });
    expect(parseVNextLoginProofAdapter(JSON.parse(JSON.stringify(c)))).toEqual(c);
  });

  it("refuses tampering, extra placement/registration fields, foreign or query entrypoints", () => {
    const c = JSON.parse(JSON.stringify(contract()));
    expect(parseVNextLoginProofAdapter({ ...c, loginIdentifierRef: "EMAIL" })).toBeNull();
    expect(parseVNextLoginProofAdapter({ ...c, entrypoints: { ...c.entrypoints, placement: "https://social-fixture-b.example/post" } })).toBeNull();
    expect(parseVNextLoginProofAdapter({ ...c, routes: { PLACEMENT: [] } })).toBeNull();
    expect(parseVNextLoginProofAdapter({ ...c, publicEvidenceId: "evidence:one" })).toBeNull();
    expect(() => contract({ evidence: { id: "evidence-1", evidenceHash: HEX, targetUrl: "https://social-fixture-b.example/requests.php?f=login", observedAt: OBSERVED } })).toThrow("VNEXT_LOGIN_PROOF_CONTRACT_INPUT_INVALID");
    expect(() => contract({ evidence: { id: "evidence-1", evidenceHash: HEX, targetUrl: "https://other.test/welcome", observedAt: OBSERVED } })).toThrow("VNEXT_LOGIN_PROOF_CONTRACT_INPUT_INVALID");
  });

  it("is refused by every ordinary semantic-adapter consumer (default deny)", () => {
    const c = contract();
    expect(parseVNextSemanticAdapter(c)).toBeNull();
    expect(vNextAdapterApprovalState(c, { domain: DOMAIN, contractHash: c.contractHash, candidateRef: "x", publicEvidenceId: "y", revokedAt: null } as never)).toBe("not_vnext");
    expect(parseVNextLoginProofAdapter({ ...JSON.parse(JSON.stringify(c)), schemaVersion: "vnext-semantic-adapter/v1" })).toBeNull();
  });
});

describe("Root1780 G2 login-form evidence producer", () => {
  it("models the observed /welcome form page (not its submission endpoint) with its observed USERNAME identifier", () => {
    const evidence = observedLoginProofForm(DOMAIN, welcome({ forms: [{ ...welcome().forms[0], action: "https://social-fixture-b.example/requests.php" }] }), NOW);
    expect(evidence).toMatchObject({ kind: "LOGIN_FORM_ENTRYPOINT", targetUrl: "https://social-fixture-b.example/welcome", normalizedPath: "/welcome",
      role: "login-form-identifier:USERNAME", extractionVersion: LOGIN_PROOF_FORM_EXTRACTION });
    expect(evidence!.evidenceHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(observedLoginProofForm(DOMAIN, welcome({ forms: [{ ...welcome().forms[0], fields: [{ type: "email", name: "email" }, { type: "password", name: "password" }] }] }), NOW))
      .toMatchObject({ role: "login-form-identifier:EMAIL" });
  });

  it.each([
    ["a stale observation", { observedAt: new Date(NOW.getTime() - 25 * 60 * 60_000) }],
    ["a blocked observation", { blockedReason: "no_useful_evidence" }],
    ["a GET form", { forms: [{ ...welcome().forms[0], method: "get" }] }],
    ["two password fields", { forms: [{ ...welcome().forms[0], fields: [{ type: "text", name: "username" }, { type: "password", name: "password" }, { type: "password", name: "confirm" }] }] }],
    ["an unclassifiable identifier", { forms: [{ ...welcome().forms[0], fields: [{ type: "text", name: "q" }, { type: "password", name: "password" }] }] }],
    ["a foreign form page", { forms: [{ ...welcome().forms[0], pageUrl: "https://evil.test/welcome" }] }],
    ["two distinct login pages", { forms: [welcome().forms[0], { ...welcome().forms[0], pageUrl: "https://social-fixture-b.example/login" }] }],
    ["a non-LOGIN form", { forms: [{ ...welcome().forms[0], semanticType: "REGISTER" }] }],
  ])("produces nothing from %s", (_label, overrides) => {
    expect(observedLoginProofForm(DOMAIN, welcome(overrides as Record<string, unknown>), NOW)).toBeNull();
  });
});

describe("Root1780 LOGIN_PROOF_ONLY approval and purpose boundaries", () => {
  it("accepts only the exact unconsumed approval of its own credential, site, adapter and contract", () => {
    const rows = approvalRows();
    const ready = (o: Parameters<typeof approvalRows>[0] = {}, input: Partial<Parameters<typeof validLoginProofApproval>[0]> = {}) => {
      const r = approvalRows(o);
      return validLoginProofApproval({ approval: r.approval, adapter: r.adapter, version: r.version, siteId: "site-1", domain: DOMAIN, credentialId: "credential-1", now: NOW, phase: "READY", ...input });
    };
    expect(ready()).toEqual(rows.contract);
    expect(ready({}, { credentialId: "credential-2" })).toBeNull();
    expect(ready({}, { siteId: "site-2" })).toBeNull();
    expect(ready({}, { domain: "other.test" })).toBeNull();
    expect(ready({ approval: { allowedStage: "clean_login" } })).toBeNull();
    expect(ready({ approval: { revokedAt: NOW } })).toBeNull();
    expect(ready({ approval: { expiresAt: new Date(NOW.getTime() - 1) } })).toBeNull();
    expect(ready({ approval: { approvedByUserId: "user-2" } })).toBeNull();
    expect(ready({ approval: { status: "CONSUMED", consumedAt: NOW } })).toBeNull();
    expect(ready({ adapter: { status: "canary" } })).toBeNull();
    expect(ready({ adapter: { status: "production" } })).toBeNull();
    expect(ready({ version: { contract: { ...rows.contract, loginIdentifierRef: "EMAIL" } } })).toBeNull();
  });

  it("binds a consumed approval to exactly one run; only settlement may outlive its expiry", () => {
    const consumed = approvalRows({ approval: { status: "CONSUMED", consumedAt: NOW, runId: "run-1", expiresAt: new Date(NOW.getTime() - 1) } });
    const check = (input: Partial<Parameters<typeof validLoginProofApproval>[0]>) => validLoginProofApproval({ approval: consumed.approval, adapter: consumed.adapter,
      version: consumed.version, siteId: "site-1", domain: DOMAIN, credentialId: "credential-1", now: NOW, phase: "CONSUMED", runId: "run-1", ...input });
    expect(check({})).toBeNull();
    expect(check({ ignoreExpiry: true })).not.toBeNull();
    expect(check({ ignoreExpiry: true, runId: "run-2" })).toBeNull();
    expect(check({ ignoreExpiry: true, phase: "READY" })).toBeNull();
  });

  it("refuses a LOGIN_PROOF_ONLY route outside ACCOUNT_PROOF and ignores ordinary routes", async () => {
    const proofAttempt = { route: "KNOWN", domain: DOMAIN, adapterVersionId: "version-1", blockerDetail: { routeReason: VNEXT_LOGIN_PROOF_ROUTE_REASON } };
    const consumed = approvalRows({ approval: { status: "CONSUMED", consumedAt: NOW, runId: "run-1" } });
    const db = { productionCleanLoginApproval: { findMany: vi.fn(async () => [consumed.approval]) },
      adapter: { findUnique: vi.fn(async () => consumed.adapter) }, adapterVersion: { findUnique: vi.fn(async () => consumed.version) } };
    await expect(assertLoginProofPurpose(db, { attempt: proofAttempt, proof: null, siteId: "site-1", runId: "run-1", now: NOW })).rejects.toThrow("VNEXT_LOGIN_PROOF_PURPOSE_VIOLATION");
    await expect(assertLoginProofPurpose(db, { attempt: proofAttempt, proof: { credentialRef: "credential-2" }, siteId: "site-1", runId: "run-1", now: NOW })).rejects.toThrow("VNEXT_LOGIN_PROOF_BINDING_INVALID");
    await expect(assertLoginProofPurpose(db, { attempt: proofAttempt, proof: { credentialRef: "credential-1" }, siteId: "site-1", runId: "run-1", now: NOW })).resolves.toEqual(consumed.contract);
    await expect(assertLoginProofPurpose(db, { attempt: { ...proofAttempt, blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" } }, proof: null, siteId: "site-1", runId: "run-1", now: NOW })).resolves.toBeNull();
  });

  it("keeps the contract and its route reason inseparable at every current-binding check", () => {
    const c = contract();
    const attempt = (routeReason: string, adapterStatus = "candidate") => ({ route: "KNOWN", domain: DOMAIN, adapterVersionId: "version-1", blockerDetail: { routeReason },
      adapterVersion: { id: "version-1", adapterId: "adapter-1", contract: c, adapter: { id: "adapter-1", type: "exact", status: adapterStatus }, bindings: [], vnextApproval: null } });
    expect(() => assertKnownReplayCurrentBinding(attempt(VNEXT_LOGIN_PROOF_ROUTE_REASON))).not.toThrow();
    expect(() => assertKnownReplayCurrentBinding(attempt("VNEXT_SEMANTIC_ADAPTER_READY"))).toThrow("VNEXT_LOGIN_PROOF_BINDING_INVALID");
    expect(() => assertKnownReplayCurrentBinding(attempt(VNEXT_LOGIN_PROOF_ROUTE_REASON, "canary"))).toThrow("VNEXT_LOGIN_PROOF_BINDING_INVALID");
    const ordinary = attempt(VNEXT_LOGIN_PROOF_ROUTE_REASON);
    expect(() => assertKnownReplayCurrentBinding({ ...ordinary, adapterVersion: { ...ordinary.adapterVersion, contract: { schemaVersion: "vnext-semantic-adapter/v1" } } })).toThrow("VNEXT_LOGIN_PROOF_BINDING_INVALID");
    expect(() => assertVNextAdapterApproval({ route: "KNOWN", contract: c, blockerDetail: { routeReason: VNEXT_LOGIN_PROOF_ROUTE_REASON } })).not.toThrow();
    expect(() => assertVNextAdapterApproval({ route: "KNOWN", contract: c, blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" } })).toThrow("VNEXT_ADAPTER_CURRENT_BINDING_INVALID");
  });
});

describe("Root1780 resolver default deny", () => {
  function resolver(rows = [approvalRows()]) {
    const findMany = vi.fn(async () => rows.map((r) => ({ ...r.approval, adapter: r.adapter, adapterVersion: r.version })));
    const prisma = { adapterPlatformBinding: { findMany: vi.fn(async () => []) }, productionCleanLoginApproval: { findMany } };
    return { findMany, service: new AdapterResolverService(prisma as never, {} as never, { get: vi.fn(() => "") } as never) };
  }
  const input = { domain: DOMAIN, siteId: "site-1", entityId: "target-1", automationAllowed: true, humanGates: [], existingAccountReady: true, existingCredentialAccessKind: "SEMANTIC_BROWSER_LOGIN" as const };

  it("resolves a LOGIN_PROOF_ONLY route only for the explicit proof credential", async () => {
    const plain = resolver();
    await expect(plain.service.resolveConveyorRoute(input)).resolves.toMatchObject({ route: "UNKNOWN", reasonCode: "NO_EXACT_ADAPTER" });
    expect(plain.findMany).not.toHaveBeenCalled();
    const proof = resolver();
    await expect(proof.service.resolveConveyorRoute({ ...input, loginProofCredentialId: "credential-1" })).resolves.toEqual({
      route: "KNOWN", reasonCode: VNEXT_LOGIN_PROOF_ROUTE_REASON, adapterEligibilityClass: "EXECUTABLE", adapterVersionId: "version-1", executorKind: "BOUNDED_ADAPTIVE_AGENT",
      approvalId: "approval-1", accountRouteKind: "EXISTING_CREDENTIAL", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: false,
    });
    expect(proof.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ siteAccountCredentialId: "credential-1", allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, status: "APPROVED_NOT_STARTED" }) }));
  });

  it("never resolves it without a ready existing account, for a typed token, or when ambiguous/invalid", async () => {
    await expect(resolver().service.resolveConveyorRoute({ ...input, existingAccountReady: false, loginProofCredentialId: "credential-1" })).resolves.toMatchObject({ route: "UNKNOWN" });
    await expect(resolver().service.resolveConveyorRoute({ ...input, existingCredentialAccessKind: "TYPED_API_TOKEN", loginProofCredentialId: "credential-1" })).resolves.toMatchObject({ route: "UNKNOWN" });
    await expect(resolver([approvalRows(), approvalRows()]).service.resolveConveyorRoute({ ...input, loginProofCredentialId: "credential-1" })).resolves.toMatchObject({ route: "UNKNOWN" });
    await expect(resolver([approvalRows({ adapter: { status: "canary" } })]).service.resolveConveyorRoute({ ...input, loginProofCredentialId: "credential-1" })).resolves.toMatchObject({ route: "UNKNOWN" });
  });
});

describe("Root1780 registry LOGIN_PROOF_ONLY producers", () => {
  const actor = { sub: "user-1", email: "operator@example.test", role: "operator" as const };
  const credential = { id: "credential-1", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-10-20T00:00:00.000Z"),
    secretRef: `registration_provisioning_${"b".repeat(24)}`, writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", mutationIntentId: "intent-1",
    runId: "run-0", intentId: "fulfillment-0", registrationPlanHash: HEX, registrationBindingHash: HEX, registrationOwnerIdentity: "owner-1",
    registrationLeaseId: "lease-1", registrationReceiptId: "receipt-1", emailAccountId: "mailbox-1", emailAccount: { status: "used", secretRef: "mail-secret" } };
  const accountRef = projectAccountRef("credential-1");

  function harness(options: { credential?: Record<string, unknown>; evidenceRole?: string; open?: unknown[]; observations?: unknown[] } = {}) {
    const created: Record<string, any[]> = { adapter: [], adapterVersion: [], approval: [], evidence: [], audit: [] };
    const evidenceRow = { id: "evidence-1", siteId: "site-1", kind: "LOGIN_FORM_ENTRYPOINT", extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt: OBSERVED,
      targetUrl: "https://social-fixture-b.example/welcome", evidenceHash: HEX, role: options.evidenceRole ?? "login-form-identifier:USERNAME" };
    const tx: any = {
      $executeRaw: vi.fn(async () => 1),
      user: { findUnique: vi.fn(async () => ({ id: "user-1", role: "operator", isActive: true })) },
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: DOMAIN, automationAllowed: true, disabledUntil: null,
        accountCredentials: [{ ...credential, ...options.credential }], loginEntrypointEvidence: [], placementMutationIntents: [] })) },
      anonymousSiteEnrichment: { findMany: vi.fn(async () => options.observations ?? [welcome()]) },
      loginEntrypointEvidence: {
        createMany: vi.fn(async ({ data }: any) => { created.evidence.push(...data); return { count: data.length }; }),
        findUnique: vi.fn(async ({ where }: any) => where.id ? evidenceRow : created.evidence.find((row) => row.evidenceHash === where.evidenceHash) && { id: "evidence-new", ...created.evidence[0] }),
      },
      productionCleanLoginApproval: { findMany: vi.fn(async () => options.open ?? []), create: vi.fn(async ({ data }: any) => { created.approval.push(data); return { id: "approval-1", ...data }; }) },
      platformRun: { findUnique: vi.fn(async () => ({ finishedAt: null })) },
      adapter: { findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }: any) => { created.adapter.push(data); return data; }) },
      adapterVersion: { findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }: any) => { created.adapterVersion.push(data); return data; }) },
      auditEvent: { create: vi.fn(async ({ data }: any) => { created.audit.push(data); return data; }) },
    };
    const prisma = { $transaction: vi.fn(async (fn: any) => fn(tx)) };
    const service = new PlatformVNextAdapterRegistryService(prisma as never, { markWritten: vi.fn() } as never, { assertPipelineEnabled: vi.fn() } as never);
    return { service, tx, created };
  }
  const request = (overrides: Record<string, unknown> = {}) => ({ accountRef, loginEvidenceId: "evidence-1", loginIdentifierRef: "USERNAME" as const, reason: "Root1780 login proof", ...overrides });

  it("records the /welcome form evidence for the exact bound SUBMITTED subject before any proof admission", async () => {
    const h = harness();
    await expect(h.service.recordLoginProofEntrypoint("site-1", accountRef, actor)).resolves.toMatchObject({ kind: "LOGIN_FORM_ENTRYPOINT", targetUrl: "https://social-fixture-b.example/welcome", loginIdentifierRef: "USERNAME" });
    expect(accountProofSubject).toHaveBeenCalledWith(h.tx, { credentialId: "credential-1", siteId: "site-1" });
    expect(h.tx.anonymousSiteEnrichment.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ siteId: "site-1", mode: "http", blockedReason: null }) }));
    expect(h.created.audit).toEqual([expect.objectContaining({ action: "vnext_login_proof_entrypoint_recorded" })]);
  });

  it("refuses evidence production for a confirmed, unbound or form-less subject", async () => {
    await expect(harness({ credential: { status: "confirmed", confirmedAt: NOW } }).service.recordLoginProofEntrypoint("site-1", accountRef, actor)).rejects.toThrow(/LOGIN_PROOF_ACCOUNT_(AMBIGUOUS|NOT_SUBMITTED)/);
    await expect(harness().service.recordLoginProofEntrypoint("site-1", projectAccountRef("credential-9"), actor)).rejects.toThrow("LOGIN_PROOF_ACCOUNT_NOT_BOUND");
    await expect(harness({ observations: [welcome({ forms: [] })] }).service.recordLoginProofEntrypoint("site-1", accountRef, actor)).rejects.toThrow("LOGIN_PROOF_OBSERVED_LOGIN_FORM_REQUIRED");
  });

  it("approves one per-credential exact/candidate LOGIN_PROOF_ONLY adapter with no binding and a resolvable one-shot approval", async () => {
    const h = harness();
    const result = await h.service.approveLoginProof("site-1", request(), actor);
    expect(result).toMatchObject({ purpose: "LOGIN_PROOF_ONLY", loginEntrypoint: "https://social-fixture-b.example/welcome", loginIdentifierRef: "USERNAME", status: "APPROVED_NOT_STARTED" });
    expect(h.created.adapter).toEqual([expect.objectContaining({ type: "exact", status: "candidate", sourceLane: "VNEXT" })]);
    expect(parseVNextLoginProofAdapter(h.created.adapterVersion[0].contract)).not.toBeNull();
    expect(parseVNextSemanticAdapter(h.created.adapterVersion[0].contract)).toBeNull();
    const approval = h.created.approval[0];
    expect(approval).toMatchObject({ allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, siteAccountCredentialId: "credential-1", oneShot: true, status: "APPROVED_NOT_STARTED" });
    expect(h.tx).not.toHaveProperty("adapterPlatformBinding");
    expect(validLoginProofApproval({ approval: { ...approval, id: "approval-1", consumedAt: null, revokedAt: null, runId: null }, adapter: h.created.adapter[0],
      version: h.created.adapterVersion[0], siteId: "site-1", domain: DOMAIN, credentialId: "credential-1", now: new Date(), phase: "READY" })).not.toBeNull();
  });

  it("refuses an identifier kind that was not observed, a USERNAME without its provisioned source, and a second active approval", async () => {
    await expect(harness().service.approveLoginProof("site-1", request({ loginIdentifierRef: "EMAIL" }), actor)).rejects.toThrow("LOGIN_PROOF_IDENTIFIER_NOT_OBSERVED");
    await expect(harness({ credential: { secretRef: "site_account_plain" } }).service.approveLoginProof("site-1", request(), actor)).rejects.toThrow("LOGIN_PROOF_USERNAME_SOURCE_UNAVAILABLE");
    await expect(harness({ open: [{ id: "approval-0", status: "APPROVED_NOT_STARTED", runId: null }] }).service.approveLoginProof("site-1", request(), actor)).rejects.toThrow("LOGIN_PROOF_APPROVAL_ALREADY_ACTIVE");
    await expect(harness({ open: [{ id: "approval-0", status: "CONSUMED", runId: "run-1" }] }).service.approveLoginProof("site-1", request(), actor)).rejects.toThrow("LOGIN_PROOF_APPROVAL_ALREADY_ACTIVE");
  });

  it("cannot be promoted through the ordinary registry approval", async () => {
    const c = contract();
    const tx: any = {
      adapterVersion: { findFirst: vi.fn(async () => ({ id: "version-1", adapterId: "adapter-1", runId: null, contract: c, adapter: { id: "adapter-1", type: "exact", status: "candidate", sourceLane: "VNEXT" }, bindings: [], evidence: [], vnextApproval: null })) },
    };
    const prisma = { $transaction: vi.fn(async (fn: any) => fn(tx)) };
    const service = new PlatformVNextAdapterRegistryService(prisma as never, { markWritten: vi.fn() } as never, { assertPipelineEnabled: vi.fn() } as never);
    await expect(service.approve("version-1", "Try ordinary approval", actor)).rejects.toThrow("VNEXT_ADAPTER_CONTRACT_INVALID");
  });
});
