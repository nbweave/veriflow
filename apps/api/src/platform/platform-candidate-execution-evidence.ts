import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";

export const CANDIDATE_EXECUTION_EVIDENCE_VERSION = "candidate-execution-evidence-v2";
export const CANDIDATE_EXECUTION_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60_000;

const METHODS = ["ANONYMOUS_HTTP_READONLY", "ANONYMOUS_BROWSER_READONLY", "COMPOSITE_READONLY"] as const;
const REQUIRED_FIELDS = ["EMAIL", "PASSWORD"] as const;
const ROUTE_PURPOSES = ["REGISTRATION", "LOGIN", "ACCOUNT_PROFILE", "PUBLIC_PROFILE", "SETTINGS_EDIT"] as const;
const REQUIRED_ROUTE_PURPOSES = ["REGISTRATION", "LOGIN", "PUBLIC_PROFILE", "SETTINGS_EDIT"] as const;
const FLOW_CLASSES = ["SINGLE_STAGE_ACCOUNT_FORM", "EMAIL_FIRST", "USERNAME_PASSWORD_FIRST", "MAGIC_LINK_EMAIL", "MULTI_STEP_GENERIC", "UNSUPPORTED"] as const;
const RUNTIME_SAFE_FLOW_CLASSES = ["SINGLE_STAGE_ACCOUNT_FORM"] as const;

export type CandidateRoutePurpose = typeof ROUTE_PURPOSES[number];
export type RegistrationFlowClass = typeof FLOW_CLASSES[number];
export type RegistrationSurfaceLineage = Readonly<{
  flowClass: RegistrationFlowClass;
  entrypoint: string;
  methodClass: "POST";
  actionClass: "REGISTRATION" | "CURRENT_PAGE";
  actionPath: string;
  semanticFields: string[];
  ownedSubmitPresent: true;
  contextConfidence: "HIGH" | "MEDIUM";
  observationMethod: typeof METHODS[number];
  fingerprint: string;
  evidenceHash: string;
}>;

export type CandidateRequiredRoute = Readonly<{
  purpose: CandidateRoutePurpose;
  url: string;
  path: string;
  observedAt: Date;
  robotsDecision: "ALLOWED";
  observationMethod: typeof METHODS[number];
  evidenceHash: string;
}>;

export type CandidateExecutionEvidence = Readonly<{
  id: string;
  observedAt: Date;
  validUntil: Date;
  registrationEntrypoint: string;
  loginEntrypoint: string;
  publicProfileUrl: string;
  semanticFields: string[];
  registrationSurface: RegistrationSurfaceLineage;
  requiredRoutes: CandidateRequiredRoute[];
  capabilityFamily: string;
  observationMethod: typeof METHODS[number];
}>;

export type CandidateExecutionEvidenceResolution = Readonly<{
  status: "FRESH" | "STALE" | "INVALID" | "MISSING";
  evidence: CandidateExecutionEvidence | null;
  observationId: string | null;
}>;

type PermissionEvidenceInput = {
  id: string;
  evidenceType: string;
  evidenceReference: string;
  registrySource: string;
  registryDigest: string;
};

export type CandidateExecutionEvidenceInput = {
  domain: string;
  observedAt: Date;
  permission: PermissionEvidenceInput;
  registrationSurface: RegistrationSurfaceLineage;
  requiredRoutes: Array<{ purpose: CandidateRoutePurpose; url: string; observedAt: Date; robotsDecision: "ALLOWED"; observationMethod: typeof METHODS[number] }>;
  loginEntrypoint: string;
  publicProfileUrl: string;
  publicWebsiteFieldObserved: boolean;
  publicIdentityObserved: boolean;
  capabilityFamily: string;
  observationMethod: typeof METHODS[number];
  policy: { automationAllowed: boolean; robotsDecision: "ALLOWED"; explicitAutomationProhibition: false };
  challenge: { captcha: false; mfa: false; phone: false; payment: false; inviteOnly: false };
};

type ObservationRow = {
  id: string;
  stage: string;
  outcome: string;
  observedAt: Date;
  evidenceVersion: string | null;
  observationHash: string | null;
  facts: unknown;
};

export function buildCandidateExecutionEvidenceObservation(input: CandidateExecutionEvidenceInput) {
  const domain = canonicalCandidateDomain(input.domain);
  const observedAt = validDate(input.observedAt, "candidate_evidence_observed_at_invalid");
  const registrationSurface = validatedRegistrationSurface(input.registrationSurface, domain);
  const registrationEntrypoint = registrationSurface.entrypoint;
  const loginEntrypoint = sameHostUrl(input.loginEntrypoint, domain);
  const publicProfileUrl = sameHostUrl(input.publicProfileUrl, domain);
  const semanticFields = registrationSurface.semanticFields;
  const requiredRoutes = canonicalRequiredRoutes(input.requiredRoutes, domain, observedAt);
  if (requiredRoutes.find((route) => route.purpose === "REGISTRATION")?.url !== registrationEntrypoint || requiredRoutes.find((route) => route.purpose === "LOGIN")?.url !== loginEntrypoint || requiredRoutes.find((route) => route.purpose === "PUBLIC_PROFILE")?.url !== publicProfileUrl) throw new Error("candidate_evidence_route_lineage_mismatch");
  if (!input.publicWebsiteFieldObserved || !input.publicIdentityObserved) throw new Error("candidate_evidence_public_capability_incomplete");
  if (!input.policy.automationAllowed || input.policy.robotsDecision !== "ALLOWED" || input.policy.explicitAutomationProhibition !== false) throw new Error("candidate_evidence_policy_not_admitted");
  if (Object.values(input.challenge).some(Boolean)) throw new Error("candidate_evidence_human_gate_present");
  if (!METHODS.includes(input.observationMethod)) throw new Error("candidate_evidence_method_invalid");
  const permission = permissionEvidence(input.permission);
  const validUntil = new Date(observedAt.getTime() + CANDIDATE_EXECUTION_EVIDENCE_MAX_AGE_MS);
  const facts = {
    schemaVersion: CANDIDATE_EXECUTION_EVIDENCE_VERSION,
    domain,
    observedAt: observedAt.toISOString(),
    validUntil: validUntil.toISOString(),
    provenance: permission,
    policy: input.policy,
    requiredRoutes: requiredRoutes.map((route) => ({ ...route, observedAt: route.observedAt.toISOString() })),
    registration: {
      entrypoint: registrationEntrypoint,
      semanticFields,
      submitAvailable: true,
      surface: registrationSurface,
      evidenceHash: digest({ registrationEntrypoint, semanticFields, submitAvailable: true, surface: registrationSurface })
    },
    challenge: input.challenge,
    login: { entrypoint: loginEntrypoint },
    publicProfile: { url: publicProfileUrl, observed: true, evidenceHash: digest({ publicProfileUrl }) },
    websiteCapability: { publicFieldObserved: true, evidenceHash: digest({ domain, capability: "PUBLIC_WEBSITE_FIELD" }) },
    publicIdentity: { kind: "PUBLIC_PROFILE", observed: true, url: publicProfileUrl },
    capabilityFamily: boundedToken(input.capabilityFamily, "candidate_evidence_capability_family_invalid"),
    observationMethod: input.observationMethod
  };
  return Object.freeze({
    stage: "external_candidate_qualification",
    outcome: "READY_REGISTRATION_PATH",
    observedAt,
    analyzerVersion: CANDIDATE_EXECUTION_EVIDENCE_VERSION,
    sourceUrl: registrationEntrypoint,
    finalUrl: registrationEntrypoint,
    evidenceVersion: CANDIDATE_EXECUTION_EVIDENCE_VERSION,
    formCount: 1,
    fieldCount: semanticFields.length,
    fieldCounts: Object.fromEntries([...semanticFields.map((field) => [field, 1]), ["SUBMIT", 1]]),
    observationHash: `sha256:${digest(facts)}`,
    facts
  });
}

export function resolveCandidateExecutionEvidence(
  row: ObservationRow | null | undefined,
  expected: { domain: string; permissionEvidenceId?: string },
  now = new Date()
): CandidateExecutionEvidenceResolution {
  if (!row) return Object.freeze({ status: "MISSING", evidence: null, observationId: null });
  const invalid = () => Object.freeze({ status: "INVALID" as const, evidence: null, observationId: row.id });
  if (row.stage !== "external_candidate_qualification" || row.outcome !== "READY_REGISTRATION_PATH" || row.evidenceVersion !== CANDIDATE_EXECUTION_EVIDENCE_VERSION) return invalid();
  const facts = record(row.facts); const provenance = record(facts.provenance); const policy = record(facts.policy); const registration = record(facts.registration); const challenge = record(facts.challenge); const login = record(facts.login); const profile = record(facts.publicProfile); const website = record(facts.websiteCapability); const identity = record(facts.publicIdentity);
  const domain = safeDomain(facts.domain); const observedAt = parseDate(facts.observedAt); const validUntil = parseDate(facts.validUntil);
  if (!domain || domain !== canonicalCandidateDomain(expected.domain) || !observedAt || !validUntil || observedAt.getTime() !== row.observedAt.getTime() || validUntil.getTime() - observedAt.getTime() !== CANDIDATE_EXECUTION_EVIDENCE_MAX_AGE_MS) return invalid();
  if (row.observationHash !== `sha256:${digest(facts)}` || provenance.permissionEvidenceId !== expected.permissionEvidenceId || !permissionEvidence(provenance)) return invalid();
  const registrationEntrypoint = safeSameHostUrl(registration.entrypoint, domain); const loginEntrypoint = safeSameHostUrl(login.entrypoint, domain); const publicProfileUrl = safeSameHostUrl(profile.url, domain); const semanticFields = normalizedFieldsOrNull(registration.semanticFields);
  if (!registrationEntrypoint || !loginEntrypoint || !publicProfileUrl || !semanticFields || !REQUIRED_FIELDS.every((field) => semanticFields.includes(field)) || registration.submitAvailable !== true) return invalid();
  const registrationSurface = registrationSurfaceOrNull(registration.surface, domain);
  const requiredRoutes = requiredRoutesOrNull(facts.requiredRoutes, domain, observedAt);
  if (!registrationSurface || !requiredRoutes || registrationSurface.entrypoint !== registrationEntrypoint || registrationSurface.semanticFields.join("\0") !== semanticFields.join("\0")) return invalid();
  if (requiredRoutes.find((route) => route.purpose === "REGISTRATION")?.url !== registrationEntrypoint || requiredRoutes.find((route) => route.purpose === "LOGIN")?.url !== loginEntrypoint || requiredRoutes.find((route) => route.purpose === "PUBLIC_PROFILE")?.url !== publicProfileUrl) return invalid();
  if (policy.automationAllowed !== true || policy.robotsDecision !== "ALLOWED" || policy.explicitAutomationProhibition !== false || Object.values(challenge).some((value) => value !== false)) return invalid();
  if (profile.observed !== true || website.publicFieldObserved !== true || identity.observed !== true || identity.kind !== "PUBLIC_PROFILE" || safeSameHostUrl(identity.url, domain) !== publicProfileUrl) return invalid();
  const capabilityFamily = boundedTokenOrNull(facts.capabilityFamily); const observationMethod = METHODS.includes(facts.observationMethod as typeof METHODS[number]) ? facts.observationMethod as typeof METHODS[number] : null;
  if (!capabilityFamily || !observationMethod || !hash(registration.evidenceHash) || !hash(profile.evidenceHash) || !hash(website.evidenceHash)) return invalid();
  const age = now.getTime() - observedAt.getTime();
  if (!Number.isFinite(age) || age < 0 || now > validUntil) return Object.freeze({ status: "STALE", evidence: null, observationId: row.id });
  return Object.freeze({ status: "FRESH", observationId: row.id, evidence: Object.freeze({ id: row.id, observedAt, validUntil, registrationEntrypoint, loginEntrypoint, publicProfileUrl, semanticFields, registrationSurface, requiredRoutes, capabilityFamily, observationMethod }) });
}

export function buildRegistrationSurfaceLineage(input: {
  domain: string;
  entrypoint: string;
  flowClass: RegistrationFlowClass;
  methodClass: "GET" | "POST" | "OTHER";
  actionClass: "REGISTRATION" | "LOGIN" | "CURRENT_PAGE" | "OTHER";
  actionUrl: string;
  semanticFields: string[];
  ownedSubmitPresent: boolean;
  contextConfidence: "LOW" | "MEDIUM" | "HIGH";
  observationMethod: typeof METHODS[number];
}): RegistrationSurfaceLineage {
  const domain = canonicalCandidateDomain(input.domain);
  const entrypoint = sameHostUrl(input.entrypoint, domain);
  const semanticFields = normalizedFields(input.semanticFields);
  if (!RUNTIME_SAFE_FLOW_CLASSES.includes(input.flowClass as typeof RUNTIME_SAFE_FLOW_CLASSES[number])) throw new Error("candidate_evidence_registration_flow_unsupported");
  if (input.methodClass !== "POST" || !["REGISTRATION", "CURRENT_PAGE"].includes(input.actionClass) || !input.ownedSubmitPresent || !["HIGH", "MEDIUM"].includes(input.contextConfidence) || !REQUIRED_FIELDS.every((field) => semanticFields.includes(field))) throw new Error("candidate_evidence_registration_incomplete");
  if (!METHODS.includes(input.observationMethod)) throw new Error("candidate_evidence_method_invalid");
  const actionPath = sameHostActionPath(input.actionUrl, entrypoint, domain);
  const identity = { flowClass: input.flowClass, entrypoint, methodClass: input.methodClass, actionClass: input.actionClass as "REGISTRATION" | "CURRENT_PAGE", actionPath, semanticFields, ownedSubmitPresent: true as const, contextConfidence: input.contextConfidence as "HIGH" | "MEDIUM", observationMethod: input.observationMethod };
  const fingerprint = digest(identity).slice(0, 24);
  return Object.freeze({ ...identity, fingerprint, evidenceHash: digest({ ...identity, fingerprint }) });
}

function validatedRegistrationSurface(input: unknown, domain: string) {
  const value = registrationSurfaceOrNull(input, domain);
  if (!value) throw new Error("candidate_evidence_registration_incomplete");
  return value;
}

function registrationSurfaceOrNull(input: unknown, domain: string): RegistrationSurfaceLineage | null {
  const value = record(input);
  try {
    const rebuilt = buildRegistrationSurfaceLineage({ domain, entrypoint: String(value.entrypoint ?? ""), flowClass: value.flowClass as RegistrationFlowClass, methodClass: value.methodClass as "GET" | "POST" | "OTHER", actionClass: value.actionClass as "REGISTRATION" | "LOGIN" | "CURRENT_PAGE" | "OTHER", actionUrl: new URL(String(value.actionPath ?? ""), String(value.entrypoint ?? "")).toString(), semanticFields: value.semanticFields as string[], ownedSubmitPresent: value.ownedSubmitPresent === true, contextConfidence: value.contextConfidence as "LOW" | "MEDIUM" | "HIGH", observationMethod: value.observationMethod as typeof METHODS[number] });
    return rebuilt.fingerprint === value.fingerprint && rebuilt.evidenceHash === value.evidenceHash ? rebuilt : null;
  } catch { return null; }
}

function canonicalRequiredRoutes(input: CandidateExecutionEvidenceInput["requiredRoutes"], domain: string, packageObservedAt: Date): CandidateRequiredRoute[] {
  if (!Array.isArray(input) || input.length < REQUIRED_ROUTE_PURPOSES.length || input.length > ROUTE_PURPOSES.length) throw new Error("candidate_evidence_required_routes_invalid");
  const routes = input.map((route) => {
    if (!ROUTE_PURPOSES.includes(route.purpose) || route.robotsDecision !== "ALLOWED" || !METHODS.includes(route.observationMethod)) throw new Error("candidate_evidence_required_routes_invalid");
    const url = sameHostUrl(route.url, domain); const observedAt = validDate(route.observedAt, "candidate_evidence_route_observed_at_invalid");
    if (observedAt.getTime() > packageObservedAt.getTime() || packageObservedAt.getTime() - observedAt.getTime() > CANDIDATE_EXECUTION_EVIDENCE_MAX_AGE_MS) throw new Error("candidate_evidence_route_stale");
    const path = new URL(url).pathname;
    return Object.freeze({ purpose: route.purpose, url, path, observedAt, robotsDecision: route.robotsDecision, observationMethod: route.observationMethod, evidenceHash: digest({ purpose: route.purpose, url, path, observedAt: observedAt.toISOString(), robotsDecision: route.robotsDecision, observationMethod: route.observationMethod }) });
  }).sort((left, right) => ROUTE_PURPOSES.indexOf(left.purpose) - ROUTE_PURPOSES.indexOf(right.purpose));
  if (new Set(routes.map((route) => route.purpose)).size !== routes.length || !REQUIRED_ROUTE_PURPOSES.every((purpose) => routes.some((route) => route.purpose === purpose))) throw new Error("candidate_evidence_required_routes_invalid");
  return routes;
}

function requiredRoutesOrNull(input: unknown, domain: string, packageObservedAt: Date) {
  if (!Array.isArray(input)) return null;
  try {
    const rebuilt = canonicalRequiredRoutes(input.map((item) => { const value = record(item); return { purpose: value.purpose as CandidateRoutePurpose, url: String(value.url ?? ""), observedAt: new Date(String(value.observedAt ?? "")), robotsDecision: value.robotsDecision as "ALLOWED", observationMethod: value.observationMethod as typeof METHODS[number] }; }), domain, packageObservedAt);
    const stored = input.map(record).sort((left, right) => ROUTE_PURPOSES.indexOf(left.purpose as CandidateRoutePurpose) - ROUTE_PURPOSES.indexOf(right.purpose as CandidateRoutePurpose));
    return rebuilt.every((route, index) => route.path === stored[index]?.path && route.evidenceHash === stored[index]?.evidenceHash) ? rebuilt : null;
  } catch { return null; }
}

function permissionEvidence(input: unknown): false | { permissionEvidenceId: string; evidenceType: string; evidenceReference: string; registrySource: string; registryDigest: string } {
  const value = record(input); const permissionEvidenceId = boundedText(value.id ?? value.permissionEvidenceId, 200); const evidenceType = boundedText(value.evidenceType, 120); const evidenceReference = safeEvidenceReference(value.evidenceReference); const registrySource = boundedText(value.registrySource, 240); const registryDigest = hash(value.registryDigest);
  return permissionEvidenceId && evidenceType && evidenceReference && registrySource && registryDigest ? { permissionEvidenceId, evidenceType, evidenceReference, registrySource, registryDigest } : false;
}
function normalizedFields(input: unknown) { const value = normalizedFieldsOrNull(input); if (!value) throw new Error("candidate_evidence_fields_invalid"); return value; }
function normalizedFieldsOrNull(input: unknown) { if (!Array.isArray(input)) return null; const value = [...new Set(input.flatMap((item) => typeof item === "string" && /^[A-Z][A-Z0-9_]{1,63}$/u.test(item) ? [item] : []))].sort(); return value.length === input.length && value.length > 0 && value.length <= 12 ? value : null; }
function sameHostUrl(input: unknown, domain: string) { const value = safeSameHostUrl(input, domain); if (!value) throw new Error("candidate_evidence_url_invalid"); return value; }
function sameHostActionPath(input: unknown, entrypoint: string, domain: string) { if (typeof input !== "string") throw new Error("candidate_evidence_action_invalid"); try { const url = new URL(input, entrypoint); if (url.protocol !== "https:" || url.username || url.password || url.port || url.hostname.toLowerCase().replace(/^www\./u, "") !== domain.replace(/^www\./u, "")) throw new Error("candidate_evidence_action_invalid"); return url.pathname; } catch { throw new Error("candidate_evidence_action_invalid"); } }
function safeSameHostUrl(input: unknown, domain: string) { if (typeof input !== "string") return null; try { const url = new URL(input); if (url.protocol !== "https:" || url.username || url.password || url.port || url.hostname.toLowerCase().replace(/^www\./u, "") !== domain.replace(/^www\./u, "")) return null; url.search = ""; url.hash = ""; return url.toString(); } catch { return null; } }
function safeEvidenceReference(input: unknown) { if (typeof input !== "string") return null; try { const url = new URL(input); return url.protocol === "https:" && !url.username && !url.password && !url.hash ? url.toString() : null; } catch { return null; } }
function boundedToken(input: unknown, code: string) { const value = boundedTokenOrNull(input); if (!value) throw new Error(code); return value; }
function boundedTokenOrNull(input: unknown) { return typeof input === "string" && /^[A-Z0-9_:-]{3,120}$/u.test(input) ? input : null; }
function boundedText(input: unknown, max: number) { return typeof input === "string" && input.trim().length > 0 && input.length <= max && !/[\r\n\0]/u.test(input) ? input.trim() : null; }
function canonicalCandidateDomain(input: string) { const trimmed = input.trim().toLowerCase().replace(/\.$/u, ""); if (!trimmed || trimmed.includes("://") || trimmed.includes("/") || trimmed.includes("@") || trimmed.includes(":")) throw new Error("candidate_evidence_domain_invalid"); let hostname: string; try { hostname = new URL(`https://${trimmed}`).hostname.toLowerCase(); } catch { throw new Error("candidate_evidence_domain_invalid"); } if (hostname !== trimmed || !hostname.includes(".") || hostname.length > 253 || !/^[a-z0-9.-]+$/u.test(hostname)) throw new Error("candidate_evidence_domain_invalid"); return hostname; }
function safeDomain(input: unknown) { try { return typeof input === "string" ? canonicalCandidateDomain(input) : null; } catch { return null; } }
function validDate(input: Date, code: string) { if (!(input instanceof Date) || !Number.isFinite(input.getTime())) throw new Error(code); return new Date(input); }
function parseDate(input: unknown) { if (typeof input !== "string") return null; const value = new Date(input); return Number.isFinite(value.getTime()) ? value : null; }
function record(input: unknown): Record<string, unknown> { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {}; }
function hash(input: unknown) { return typeof input === "string" && /^[a-f0-9]{64}$/u.test(input) ? input : null; }
function digest(input: unknown) { return createHash("sha256").update(stableSerialize(input)).digest("hex"); }
