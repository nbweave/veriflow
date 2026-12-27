import { createHash } from "node:crypto";
import { normalizeDomain } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";

/**
 * Root1780 LOGIN_PROOF_ONLY adapter: the closed, purpose-scoped authority of ONE existing-account login proof
 * (Root1425 EXISTING_ACCOUNT_LOGIN_PROOF). Default deny: its schemaVersion is not "vnext-semantic-adapter/v1", so
 * parseVNextSemanticAdapter and every ordinary FULL_FLOW/registration/placement consumer refuses it unchanged. It has no
 * register/placement entrypoint or route and no public evidence; its provenance is one platform-observed same-site login
 * form (LoginEntrypointEvidence). Its approval is a per-credential, one-shot, expiring operator approval.
 */
export const VNEXT_LOGIN_PROOF_ADAPTER_SCHEMA = "vnext-login-proof-adapter/v1" as const;
export const VNEXT_LOGIN_PROOF_ROUTE_REASON = "VNEXT_LOGIN_PROOF_ADAPTER_READY" as const;
/** ProductionCleanLoginApproval.allowedStage of a login-proof approval. The legacy clean-login runner admits only
 * "clean_login", so it refuses these rows. */
export const VNEXT_LOGIN_PROOF_APPROVAL_STAGE = "vnext_account_login_proof" as const;
/** Rows are written by the registered VNext adapter registry writer (M1 ownership); purpose is the contract/stage. */
export const VNEXT_LOGIN_PROOF_WRITER = "vnext:adapter-registry" as const;
export const LOGIN_PROOF_FORM_EXTRACTION = "login-proof-observed-form/v1" as const;
export const LOGIN_PROOF_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60_000;
export const LOGIN_PROOF_IDENTIFIER_REFS = ["EMAIL", "USERNAME"] as const;
export type LoginProofIdentifierRef = typeof LOGIN_PROOF_IDENTIFIER_REFS[number];

export type VNextLoginProofAdapterContract = Readonly<{
  schemaVersion: typeof VNEXT_LOGIN_PROOF_ADAPTER_SCHEMA;
  purpose: "LOGIN_PROOF_ONLY";
  exactDomain: string;
  accountRoute: "ACCOUNT_REQUIRED";
  executor: Readonly<{ kind: "SEMANTIC_BROWSER" }>;
  loginIdentifierRef: LoginProofIdentifierRef;
  entrypoints: Readonly<{ login: string }>;
  loginEvidence: Readonly<{ id: string; evidenceHash: string; kind: "LOGIN_FORM_ENTRYPOINT"; extractionVersion: typeof LOGIN_PROOF_FORM_EXTRACTION; observedAt: string }>;
  contractHash: string;
}>;

const CONTRACT_KEYS = ["accountRoute", "contractHash", "entrypoints", "executor", "exactDomain", "loginEvidence", "loginIdentifierRef", "purpose", "schemaVersion"];
const EVIDENCE_KEYS = ["evidenceHash", "extractionVersion", "id", "kind", "observedAt"];

export function compileVNextLoginProofAdapter(input: {
  domain: string;
  loginIdentifierRef: LoginProofIdentifierRef;
  evidence: { id: string; evidenceHash: string; targetUrl: string; observedAt: Date };
}): VNextLoginProofAdapterContract {
  const exactDomain = normalizeDomain(input.domain);
  const login = safeLoginProofEntrypoint(input.evidence.targetUrl, exactDomain);
  if (!login || !LOGIN_PROOF_IDENTIFIER_REFS.includes(input.loginIdentifierRef) || !safeRef(input.evidence.id) || !hex64(input.evidence.evidenceHash)
    || !Number.isFinite(input.evidence.observedAt.getTime())) throw new Error("VNEXT_LOGIN_PROOF_CONTRACT_INPUT_INVALID");
  const body = {
    schemaVersion: VNEXT_LOGIN_PROOF_ADAPTER_SCHEMA, purpose: "LOGIN_PROOF_ONLY" as const, exactDomain,
    accountRoute: "ACCOUNT_REQUIRED" as const, executor: { kind: "SEMANTIC_BROWSER" as const },
    loginIdentifierRef: input.loginIdentifierRef, entrypoints: { login },
    loginEvidence: { id: input.evidence.id, evidenceHash: input.evidence.evidenceHash, kind: "LOGIN_FORM_ENTRYPOINT" as const,
      extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt: input.evidence.observedAt.toISOString() },
  };
  return Object.freeze({ ...body, contractHash: `sha256:${digest(body)}` });
}

/** Strict, closed parse with hash recomputation. Anything else, including an ordinary semantic adapter, is null. */
export function parseVNextLoginProofAdapter(input: unknown): VNextLoginProofAdapterContract | null {
  if (!isRecord(input) || !sameKeys(input, CONTRACT_KEYS)) return null;
  if (input.schemaVersion !== VNEXT_LOGIN_PROOF_ADAPTER_SCHEMA || input.purpose !== "LOGIN_PROOF_ONLY" || input.accountRoute !== "ACCOUNT_REQUIRED") return null;
  if (typeof input.exactDomain !== "string" || !input.exactDomain || normalizeDomain(input.exactDomain) !== input.exactDomain) return null;
  if (!isRecord(input.executor) || !sameKeys(input.executor, ["kind"]) || input.executor.kind !== "SEMANTIC_BROWSER") return null;
  if (!LOGIN_PROOF_IDENTIFIER_REFS.includes(input.loginIdentifierRef as LoginProofIdentifierRef)) return null;
  if (!isRecord(input.entrypoints) || !sameKeys(input.entrypoints, ["login"]) || typeof input.entrypoints.login !== "string"
    || safeLoginProofEntrypoint(input.entrypoints.login, input.exactDomain) !== input.entrypoints.login) return null;
  const evidence = input.loginEvidence;
  if (!isRecord(evidence) || !sameKeys(evidence, EVIDENCE_KEYS) || !safeRef(evidence.id) || !hex64(evidence.evidenceHash)
    || evidence.kind !== "LOGIN_FORM_ENTRYPOINT" || evidence.extractionVersion !== LOGIN_PROOF_FORM_EXTRACTION
    || typeof evidence.observedAt !== "string" || !Number.isFinite(Date.parse(evidence.observedAt))
    || new Date(evidence.observedAt).toISOString() !== evidence.observedAt) return null;
  const { contractHash, ...body } = input;
  if (contractHash !== `sha256:${digest(body)}`) return null;
  return input as unknown as VNextLoginProofAdapterContract;
}

export function loginProofPolicyReference(contract: Pick<VNextLoginProofAdapterContract, "contractHash">) {
  return `login-proof:${contract.contractHash}`;
}

export function loginProofApprovalHash(input: {
  siteId: string; credentialId: string; adapterId: string; adapterVersionId: string; contractHash: string;
  approvedByUserId: string; expiresAt: Date; policyReference: string;
}) {
  return digest({ schema: "vnext-login-proof-approval/v1", stage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, oneShot: true, ...input, expiresAt: input.expiresAt.toISOString() });
}

type ApprovalRow = {
  id: string; siteId: string; siteAccountCredentialId: string; adapterId: string; adapterVersionId: string; allowedStage: string;
  approvedByUserId: string; expiresAt: Date; policyReference: string; approvalHash: string; oneShot: boolean; status: string;
  consumedAt: Date | null; revokedAt: Date | null; sourceLane: string; writerId: string; runId: string | null;
};
type AdapterRow = { id: string; type: string; status: string; sourceLane: string; writerId: string };
type VersionRow = { id: string; adapterId: string; contract: unknown; sourceLane: string; writerId: string };

/** Pure validation of one login-proof approval with its own adapter/version. `phase` READY is the unconsumed approval a
 * route may resolve; CONSUMED is the approval of one claimed run. Returns the contract, or null. */
export function validLoginProofApproval(input: {
  approval: ApprovalRow; adapter: AdapterRow | null; version: VersionRow | null; siteId: string; domain: string;
  credentialId: string; now: Date; phase: "READY" | "CONSUMED"; runId?: string;
  /** Settlement records what already happened: an approval that expired after its login is not re-checked for expiry. */
  ignoreExpiry?: boolean;
}): VNextLoginProofAdapterContract | null {
  const { approval, adapter, version } = input;
  const contract = parseVNextLoginProofAdapter(version?.contract);
  if (!contract || !adapter || !version) return null;
  const stateOk = input.phase === "READY"
    ? approval.status === "APPROVED_NOT_STARTED" && approval.consumedAt === null && approval.runId === null
    : approval.status === "CONSUMED" && approval.consumedAt instanceof Date && typeof input.runId === "string" && approval.runId === input.runId;
  const expected = loginProofApprovalHash({ siteId: approval.siteId, credentialId: approval.siteAccountCredentialId, adapterId: approval.adapterId,
    adapterVersionId: approval.adapterVersionId, contractHash: contract.contractHash, approvedByUserId: approval.approvedByUserId,
    expiresAt: approval.expiresAt, policyReference: approval.policyReference });
  return stateOk && approval.allowedStage === VNEXT_LOGIN_PROOF_APPROVAL_STAGE && approval.sourceLane === "VNEXT" && approval.writerId === VNEXT_LOGIN_PROOF_WRITER
    && approval.oneShot === true && approval.revokedAt === null && (input.ignoreExpiry === true && input.phase === "CONSUMED" || approval.expiresAt.getTime() > input.now.getTime())
    && approval.siteId === input.siteId && approval.siteAccountCredentialId === input.credentialId
    && approval.adapterVersionId === version.id && approval.adapterId === adapter.id && version.adapterId === adapter.id
    && adapter.type === "exact" && adapter.status === "candidate" && adapter.sourceLane === "VNEXT" && adapter.writerId === VNEXT_LOGIN_PROOF_WRITER
    && version.sourceLane === "VNEXT" && version.writerId === VNEXT_LOGIN_PROOF_WRITER
    && contract.exactDomain === normalizeDomain(input.domain)
    && approval.policyReference === loginProofPolicyReference(contract) && approval.approvalHash === expected
    ? contract : null;
}

/** Use-time check of the consumed login-proof approval of THIS run (claim, mutation admission, settlement). */
export async function assertLoginProofExecutionBinding(db: any, input: {
  attempt: { route: string; domain: string; adapterVersionId: string | null; blockerDetail?: unknown };
  siteId: string; runId: string; credentialId: string; now: Date; atSettlement?: boolean;
}): Promise<VNextLoginProofAdapterContract> {
  const detail = isRecord(input.attempt.blockerDetail) ? input.attempt.blockerDetail : {};
  if (input.attempt.route !== "KNOWN" || detail.routeReason !== VNEXT_LOGIN_PROOF_ROUTE_REASON || !input.attempt.adapterVersionId) {
    throw new Error("VNEXT_LOGIN_PROOF_BINDING_INVALID");
  }
  const approvals: ApprovalRow[] = await db.productionCleanLoginApproval.findMany({ where: {
    siteId: input.siteId, siteAccountCredentialId: input.credentialId, adapterVersionId: input.attempt.adapterVersionId,
    allowedStage: VNEXT_LOGIN_PROOF_APPROVAL_STAGE, runId: input.runId,
  }, take: 2 });
  if (approvals.length !== 1) throw new Error("VNEXT_LOGIN_PROOF_BINDING_INVALID");
  const approval = approvals[0]!;
  const [adapter, version] = await Promise.all([
    db.adapter.findUnique({ where: { id: approval.adapterId } }),
    db.adapterVersion.findUnique({ where: { id: approval.adapterVersionId } }),
  ]);
  const contract = validLoginProofApproval({ approval, adapter, version, siteId: input.siteId, domain: input.attempt.domain,
    credentialId: input.credentialId, now: input.now, phase: "CONSUMED", runId: input.runId, ignoreExpiry: input.atSettlement === true });
  if (!contract) throw new Error("VNEXT_LOGIN_PROOF_BINDING_INVALID");
  return contract;
}

export function isLoginProofRoute(attempt: { route: string; blockerDetail?: unknown }) {
  return attempt.route === "KNOWN" && isRecord(attempt.blockerDetail) && attempt.blockerDetail.routeReason === VNEXT_LOGIN_PROOF_ROUTE_REASON;
}

/** Purpose boundary at every execution use (claim, mutation admission, dispatch, settlement): a LOGIN_PROOF_ONLY route
 * is executable ONLY under an ACCOUNT_PROOF scope bound to the approval's credential. Ordinary routes return null. */
export async function assertLoginProofPurpose(db: any, input: {
  attempt: { route: string; domain: string; adapterVersionId: string | null; blockerDetail?: unknown };
  proof: Readonly<{ credentialRef: string }> | null; siteId: string; runId: string; now: Date; atSettlement?: boolean;
}): Promise<VNextLoginProofAdapterContract | null> {
  if (!isLoginProofRoute(input.attempt)) return null;
  if (!input.proof) throw new Error("VNEXT_LOGIN_PROOF_PURPOSE_VIOLATION");
  return assertLoginProofExecutionBinding(db, { attempt: input.attempt, siteId: input.siteId, runId: input.runId, credentialId: input.proof.credentialRef, now: input.now, atSettlement: input.atSettlement });
}

/**
 * G2 producer source: one LOGIN form of the platform's own HTTP anonymous enrichment (<= 24 h old). The entrypoint is
 * the form PAGE (for social-fixture-b.example: /welcome), never the form's submission endpoint or an AJAX target. Exactly one
 * password field and exactly one identifier field are required; the identifier kind is classified from the observed
 * field and recorded, so the contract can bind it. Ambiguity (several such pages, unclassifiable field) is null.
 */
export function observedLoginProofForm(domain: string, observation: {
  id: string; sourceUrl: string; contentHash: string; observedAt: Date; blockedReason: string | null; forms?: unknown;
}, now = new Date()) {
  if (observation.blockedReason || !hex64(observation.contentHash) || !Number.isFinite(observation.observedAt.getTime())
    || now.getTime() - observation.observedAt.getTime() > LOGIN_PROOF_EVIDENCE_MAX_AGE_MS || observation.observedAt.getTime() > now.getTime() + 60_000) return null;
  const source = safeLoginProofEntrypoint(observation.sourceUrl, domain);
  if (!source || !Array.isArray(observation.forms)) return null;
  const found = new Map<string, LoginProofIdentifierRef>();
  for (const form of observation.forms) {
    if (!isRecord(form) || form.semanticType !== "LOGIN" || String(form.method).toLowerCase() !== "post" || typeof form.pageUrl !== "string" || !Array.isArray(form.fields)) continue;
    const target = safeLoginProofEntrypoint(form.pageUrl, domain);
    if (!target) continue;
    const fields = form.fields.filter(isRecord);
    const passwords = fields.filter((field) => String(field.type).toLowerCase() === "password");
    const identifiers = fields.filter((field) => ["text", "email"].includes(String(field.type).toLowerCase()));
    const identifier = identifiers.length === 1 ? classifyIdentifier(identifiers[0]!) : null;
    if (passwords.length !== 1 || !identifier) continue;
    if (found.has(target) && found.get(target) !== identifier) return null;
    found.set(target, identifier);
  }
  if (found.size !== 1) return null;
  const [targetUrl, loginIdentifierRef] = [...found.entries()][0]!;
  const target = new URL(targetUrl);
  const evidenceHash = createHash("sha256").update(JSON.stringify({ revision: LOGIN_PROOF_FORM_EXTRACTION, domain: normalizeDomain(domain),
    sourceId: observation.id, sourceHash: observation.contentHash, target: target.href, identifier: loginIdentifierRef })).digest("hex");
  return Object.freeze({ kind: "LOGIN_FORM_ENTRYPOINT" as const, sourceUrl: source, targetUrl: target.href,
    normalizedHost: target.hostname, normalizedPath: target.pathname, sanitizedLabel: "Observed login form",
    role: loginProofEvidenceRole(loginIdentifierRef), evidenceHash, extractionVersion: LOGIN_PROOF_FORM_EXTRACTION, observedAt: observation.observedAt });
}

/**
 * The ONE freshness/validity rule of a recorded login-form evidence row (LoginEntrypointEvidence): the platform's own
 * observed-form kind and extraction version, at most 24 h old, not from the future, and a same-site https entrypoint
 * with no query. Shared by the login-proof approval and by the project account capability's identifier decision.
 */
export function freshLoginProofFormEvidence(evidence: Readonly<{ kind: string; extractionVersion: string; observedAt: Date; targetUrl: string }>, domain: string, now = new Date()): boolean {
  return evidence.kind === "LOGIN_FORM_ENTRYPOINT" && evidence.extractionVersion === LOGIN_PROOF_FORM_EXTRACTION
    && evidence.observedAt instanceof Date && Number.isFinite(evidence.observedAt.getTime())
    && now.getTime() - evidence.observedAt.getTime() <= LOGIN_PROOF_EVIDENCE_MAX_AGE_MS && evidence.observedAt.getTime() <= now.getTime() + 60_000
    && safeLoginProofEntrypoint(evidence.targetUrl, domain) === evidence.targetUrl;
}

export function loginProofEvidenceRole(ref: LoginProofIdentifierRef) { return `login-form-identifier:${ref}`; }
export function loginProofEvidenceIdentifier(role: string | null | undefined): LoginProofIdentifierRef | null {
  const ref = typeof role === "string" && role.startsWith("login-form-identifier:") ? role.slice("login-form-identifier:".length) : "";
  return LOGIN_PROOF_IDENTIFIER_REFS.includes(ref as LoginProofIdentifierRef) ? ref as LoginProofIdentifierRef : null;
}

function classifyIdentifier(field: Record<string, unknown>): LoginProofIdentifierRef | null {
  const signals = [field.name, field.id, field.autocomplete].filter((value): value is string => typeof value === "string").map((value) => value.toLowerCase());
  const email = String(field.type).toLowerCase() === "email" || signals.some((value) => /^(e-?mail|user_?email|login_?email)$/u.test(value));
  const username = signals.some((value) => /^(user_?name|login|user|user_?login)$/u.test(value));
  return email === username ? null : email ? "EMAIL" : "USERNAME";
}

export function safeLoginProofEntrypoint(value: string, domain: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.search && !url.hash
      && normalizeDomain(url.hostname) === normalizeDomain(domain) && url.pathname.length <= 512 ? url.href : null;
  } catch { return null; }
}

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function hex64(value: unknown) { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function safeRef(value: unknown) { return typeof value === "string" && /^[A-Za-z0-9_:-]{1,200}$/u.test(value); }
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function sameKeys(value: Record<string, unknown>, keys: readonly string[]) { return Object.keys(value).sort().join("|") === [...keys].sort().join("|"); }
