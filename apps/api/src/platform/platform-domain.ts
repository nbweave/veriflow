import { createHash } from "node:crypto";
import { normalizeDomain } from "@veriflow/shared";

export enum PlatformRunStatus {
  DISCOVERED = "discovered", ANALYZING = "analyzing", NOT_ELIGIBLE = "not_eligible", AUTOMATION_NOT_ALLOWED = "automation_not_allowed",
  ELIGIBLE = "eligible", EXACT_ADAPTER_FOUND = "exact_adapter_found", FAMILY_ADAPTER_FOUND = "family_adapter_found",
  ADAPTER_CANDIDATE = "adapter_candidate", ADAPTER_TESTING = "adapter_testing", ADAPTER_READY = "adapter_ready",
  REGISTRATION_RUNNING = "registration_running", REGISTERED = "registered", EMAIL_VERIFICATION_PENDING = "email_verification_pending",
  EMAIL_VERIFIED = "email_verified", CLEAN_LOGIN_RUNNING = "clean_login_running", CLEAN_LOGIN_OK = "clean_login_ok",
  PLACEMENT_RUNNING = "placement_running", PLACEMENT_SUBMITTED = "placement_submitted", PENDING_MODERATION = "pending_moderation",
  PUBLIC_VERIFICATION_RUNNING = "public_verification_running", REGISTRATION_COMPLETE = "registration_complete", ACCOUNT_PROVEN = "account_proven",
  READONLY_DISCOVERY_COMPLETE = "readonly_discovery_complete", LIVE = "live", HUMAN_REQUIRED = "human_required", FAILED = "failed", QUARANTINED = "quarantined"
}

export enum PlatformFailureCode {
  REGISTRATION_PAGE_NOT_FOUND = "registration_page_not_found", REGISTRATION_FORM_NOT_FOUND = "registration_form_not_found",
  REGISTRATION_REJECTED = "registration_rejected", EMAIL_TIMEOUT = "email_timeout", VERIFICATION_LINK_INVALID = "verification_link_invalid",
  LOGIN_PAGE_NOT_FOUND = "login_page_not_found", LOGIN_FAILED = "login_failed", PROFILE_EDITOR_NOT_FOUND = "profile_editor_not_found",
  PLACEMENT_FORM_NOT_FOUND = "placement_form_not_found", PLACEMENT_REJECTED = "placement_rejected", PUBLIC_PAGE_NOT_FOUND = "public_page_not_found",
  CAPTCHA_REQUIRED = "captcha_required", PHONE_VERIFICATION_REQUIRED = "phone_verification_required", TWO_FACTOR_REQUIRED = "two_factor_required",
  PAYMENT_REQUIRED = "payment_required", MANUAL_MODERATION = "manual_moderation", ADAPTER_BROKEN = "adapter_broken",
  BUDGET_EXCEEDED = "budget_exceeded", TIMEOUT = "timeout", UNKNOWN = "unknown"
}

export type AdapterType = "exact" | "family" | "generated" | "manual";
export type AdapterAction =
  | { type: "goto"; url?: string; valueFrom?: "candidatePublicUrl" }
  | { type: "click"; target: SemanticTarget }
  | { type: "fill"; target: SemanticTarget; valueFrom: EntityField }
  | { type: "select"; target: SemanticTarget; valueFrom: EntityField }
  | { type: "check"; target: SemanticTarget }
  | { type: "upload"; target: SemanticTarget; assetFrom: EntityField }
  | { type: "waitFor"; assertion: Assertion }
  | { type: "extract"; target: SemanticTarget; saveAs: string }
  | { type: "assert"; assertion: Assertion }
  | { type: "screenshot"; name: string };
export type EntityField = "email" | "password" | "username" | "displayName" | "slug" | "companyName" | "website" | "description" | "phone" | "asset";
export interface SemanticTarget { role?: string; name?: string; label?: string; placeholder?: string; text?: string; testId?: string; cssFallback?: string }
/** The first four names keep Phase 1 contracts compatible; the explicit names
 * are the small executable subset used by the deterministic canary runtime. */
export interface Assertion { kind: "url" | "visible" | "text" | "http_status" | "url_matches" | "visible_text" | "element_visible" | "element_absent"; value: string | number; target?: SemanticTarget }
export interface FlowDefinition { actions: AdapterAction[] }
/** Static, reviewed login surface only. It intentionally has no discovery or code hook. */
export interface LoginFlowDefinition {
  loginUrl: string;
  emailTarget: SemanticTarget;
  passwordTarget: SemanticTarget;
  submitTarget: SemanticTarget;
  successAssertions: Assertion[];
  failureSelectors: SemanticTarget[];
  captchaStopSelectors: SemanticTarget[];
  allowedHosts: string[];
  timeoutMs?: number;
}

export interface InteractionFingerprint {
  registrationKind: "email_password" | "magic_link" | "email_otp" | "social_auth" | "unknown";
  placementKind: "business_listing" | "user_profile" | "company_profile" | "directory_submission" | "unknown";
  publicationKind: "instant" | "moderated" | "unknown";
  detectedPaths: { register?: string; login?: string; dashboard?: string; profile?: string; placement?: string };
  formSignature: string[];
  authMarkers: string[];
  frameworkHints: string[];
  networkHints: string[];
}

export interface SiteContract {
  id: string;
  domain: string;
  version: number;
  adapterType: AdapterType;
  familyId?: string;
  policy: { automationAllowed: boolean | null; allowedHosts: string[]; humanGates: HumanGate[]; onboardingPlacementException?: boolean };
  capabilities: Capability[];
  entrypoints: { register?: string; login?: string; dashboard?: string; placement?: string };
  auth: { kind: "password" | "magic_link" | "email_otp" | "social_auth" | "unknown" };
  loginFlow?: LoginFlowDefinition;
  flows: { register?: FlowDefinition; verifyEmail?: FlowDefinition; loginProbe?: FlowDefinition; placement?: FlowDefinition; publicVerification?: FlowDefinition };
  successAssertions: { registration: Assertion[]; login: Assertion[]; placement: Assertion[]; publicPage: Assertion[] };
  fingerprint: InteractionFingerprint;
  confidence: number;
}
export type HumanGate = "captcha" | "two_factor_auth" | "phone_verification" | "payment" | "legal_attestation" | "manual_moderation";
export type Capability = "register" | "verify_email" | "login" | "edit_profile" | "submit_listing" | "verify_public_page";

const HUMAN_GATES = new Set<HumanGate>(["captcha", "two_factor_auth", "phone_verification", "payment", "legal_attestation", "manual_moderation"]);
const CAPABILITIES = new Set<Capability>(["register", "verify_email", "login", "edit_profile", "submit_listing", "verify_public_page"]);
const ACTION_TYPES = new Set<AdapterAction["type"]>(["goto", "click", "fill", "select", "check", "upload", "waitFor", "extract", "assert", "screenshot"]);
const FORBIDDEN_DSL_KEYS = new Set(["eval", "script", "shell", "rawJavaScript", "javascript", "command"]);

export type SchemaResult<T> = { success: true; data: T } | { success: false; errors: string[] };
/** Matches the repository's existing pure scenario-schema pattern without adding a second validation runtime. */
export const SiteContractSchema = { safeParse: (input: unknown): SchemaResult<SiteContract> => {
  const errors = validateSiteContract(input);
  return errors.length ? { success: false, errors } : { success: true, data: normalizeSiteContract(input as SiteContract) };
} };

export function validateSiteContract(input: unknown): string[] {
  if (!isRecord(input)) return ["contract must be an object"];
  const errors: string[] = [];
  const contract = input as Partial<SiteContract>;
  if (!isNonEmptyString(contract.id)) errors.push("id is required");
  if (!isNormalizedDomain(contract.domain)) errors.push("domain must be normalized");
  if (!Number.isInteger(contract.version) || (contract.version ?? 0) < 1) errors.push("version must be a positive integer");
  if (!isOneOf(contract.adapterType, ["exact", "family", "generated", "manual"])) errors.push("adapterType is invalid");
  if (contract.familyId !== undefined && !isNonEmptyString(contract.familyId)) errors.push("familyId must be non-empty when present");
  if (!Number.isFinite(contract.confidence) || (contract.confidence ?? -1) < 0 || (contract.confidence ?? 2) > 1) errors.push("confidence must be between 0 and 1");
  errors.push(...validatePolicy(contract.policy));
  if (!Array.isArray(contract.capabilities) || contract.capabilities.some((value) => !CAPABILITIES.has(value))) errors.push("capabilities must contain known values");
  errors.push(...validateEntrypoints(contract.entrypoints, contract.policy?.allowedHosts ?? []));
  if (!isRecord(contract.auth) || !isOneOf(contract.auth.kind, ["password", "magic_link", "email_otp", "social_auth", "unknown"])) errors.push("auth.kind is invalid");
  errors.push(...validateFlows(contract.flows, contract.policy?.allowedHosts ?? []));
  if (contract.loginFlow !== undefined) errors.push(...validateLoginFlowDefinition(contract.loginFlow));
  errors.push(...validateAssertions(contract.successAssertions));
  errors.push(...validateFingerprint(contract.fingerprint));
  if (contract.policy?.automationAllowed === false && Object.values(contract.flows ?? {}).some(Boolean)) errors.push("automationAllowed=false cannot contain executable flows");
  return errors;
}

function validatePolicy(policy: SiteContract["policy"] | undefined) {
  if (!isRecord(policy) || !Array.isArray(policy.allowedHosts) || !Array.isArray(policy.humanGates) || ![true, false, null].includes(policy.automationAllowed ?? null)) return ["policy is invalid"];
  const errors: string[] = [];
  if (policy.allowedHosts.some((host) => !isNormalizedHost(host))) errors.push("policy.allowedHosts must be normalized hosts");
  if (policy.humanGates.some((gate) => !HUMAN_GATES.has(gate))) errors.push("policy.humanGates contains an unknown value");
  if (policy.onboardingPlacementException !== undefined && typeof policy.onboardingPlacementException !== "boolean") errors.push("policy.onboardingPlacementException must be boolean");
  return errors;
}
function validateEntrypoints(entrypoints: SiteContract["entrypoints"] | undefined, hosts: string[]) {
  if (!isRecord(entrypoints)) return ["entrypoints is invalid"];
  return Object.values(entrypoints).flatMap((url) => isSafeContractUrl(url, hosts) ? [] : ["entrypoint URL is unsafe or outside allowlist"]);
}
function validateFlows(flows: SiteContract["flows"] | undefined, hosts: string[]) {
  if (!isRecord(flows)) return ["flows is invalid"];
  return Object.values(flows).flatMap((flow) => {
    if (flow === undefined) return [];
    if (!isRecord(flow) || !Array.isArray(flow.actions)) return ["flow must contain actions"];
    return flow.actions.flatMap((action) => validateAdapterAction(action, hosts));
  });
}
export function validateAdapterAction(input: unknown, allowedHosts: string[]): string[] {
  if (!isRecord(input)) return ["action must be an object"];
  if (Object.keys(input).some((key) => FORBIDDEN_DSL_KEYS.has(key))) return ["arbitrary code and shell fields are forbidden"];
  if (!ACTION_TYPES.has(input.type as AdapterAction["type"])) return ["unknown adapter action type"];
  if (input.type === "goto") {
    const staticUrl = isNonEmptyString(input.url) && input.valueFrom === undefined && isSafeContractUrl(input.url, allowedHosts);
    const candidateUrl = input.url === undefined && input.valueFrom === "candidatePublicUrl";
    return staticUrl || candidateUrl ? [] : ["goto URL is unsafe or outside allowlist"];
  }
  if (["click", "check"].includes(input.type as string)) return validateTarget(input.target);
  if (["fill", "select"].includes(input.type as string)) return [...validateTarget(input.target), ...validateEntityField(input.valueFrom)];
  if (input.type === "upload") return [...validateTarget(input.target), ...validateEntityField(input.assetFrom)];
  if (["waitFor", "assert"].includes(input.type as string)) return validateAssertion(input.assertion);
  if (input.type === "extract") return [...validateTarget(input.target), ...(isNonEmptyString(input.saveAs) ? [] : ["extract.saveAs is required"])];
  if (input.type === "screenshot") return isNonEmptyString(input.name) ? [] : ["screenshot.name is required"];
  return ["unknown adapter action type"];
}
export function validateLoginFlowDefinition(value: unknown): string[] {
  if (!isRecord(value)) return ["login flow is invalid"];
  const flow = value as Partial<LoginFlowDefinition>;
  const hosts = Array.isArray(flow.allowedHosts) ? flow.allowedHosts : [];
  const errors = [
    isSafeContractUrl(flow.loginUrl, hosts) ? [] : ["login URL is unsafe or outside allowlist"],
    validateTarget(flow.emailTarget), validateTarget(flow.passwordTarget), validateTarget(flow.submitTarget),
    Array.isArray(flow.successAssertions) && flow.successAssertions.length ? flow.successAssertions.flatMap(validateAssertion) : ["login success assertions are required"],
    Array.isArray(flow.failureSelectors) ? flow.failureSelectors.flatMap(validateTarget) : ["login failure selectors are required"],
    Array.isArray(flow.captchaStopSelectors) && flow.captchaStopSelectors.length ? flow.captchaStopSelectors.flatMap(validateTarget) : ["login captcha stop selectors are required"],
    hosts.length && hosts.every(isNormalizedHost) ? [] : ["login allowed hosts are required"],
    flow.timeoutMs === undefined || (Number.isInteger(flow.timeoutMs) && flow.timeoutMs > 0 && flow.timeoutMs <= 60_000) ? [] : ["login timeout must be 1..60000ms"]
  ];
  return errors.flat();
}
export function loginFlowActions(flow: LoginFlowDefinition): FlowDefinition {
  return { actions: [
    { type: "goto", url: flow.loginUrl },
    { type: "fill", target: flow.emailTarget, valueFrom: "email" },
    { type: "fill", target: flow.passwordTarget, valueFrom: "password" },
    { type: "click", target: flow.submitTarget },
    ...flow.successAssertions.map((assertion) => ({ type: "waitFor" as const, assertion })),
    { type: "screenshot", name: "clean-login-success" }
  ] };
}
function validateEntityField(value: unknown) { return isOneOf(value, ["email", "password", "username", "displayName", "slug", "companyName", "website", "description", "phone", "asset"]) ? [] : ["value source is invalid"]; }
function validateTarget(value: unknown) { return isRecord(value) && ["role", "name", "label", "placeholder", "text", "testId", "cssFallback"].some((key) => isNonEmptyString(value[key])) ? [] : ["semantic target is required"]; }
function validateAssertions(input: SiteContract["successAssertions"] | undefined) {
  if (!isRecord(input)) return ["successAssertions is invalid"];
  return [input.registration, input.login, input.placement, input.publicPage].flatMap((assertions) => Array.isArray(assertions) ? assertions.flatMap(validateAssertion) : ["assertions must be arrays"]);
}
function validateAssertion(value: unknown) { return isRecord(value) && isOneOf(value.kind, ["url", "visible", "text", "http_status", "url_matches", "visible_text", "element_visible", "element_absent"]) && (typeof value.value === "string" || typeof value.value === "number") ? [] : ["assertion is invalid"]; }
function validateFingerprint(value: unknown) {
  if (!isRecord(value)) return ["fingerprint is invalid"];
  const stringArrays = [value.formSignature, value.authMarkers, value.frameworkHints, value.networkHints];
  const validArray = stringArrays.every((items) => Array.isArray(items) && items.every(isNonEmptyString));
  const kinds = isOneOf(value.registrationKind, ["email_password", "magic_link", "email_otp", "social_auth", "unknown"]) && isOneOf(value.placementKind, ["business_listing", "user_profile", "company_profile", "directory_submission", "unknown"]) && isOneOf(value.publicationKind, ["instant", "moderated", "unknown"]);
  const paths = isRecord(value.detectedPaths) && Object.values(value.detectedPaths).every((path) => typeof path === "string" && path.startsWith("/"));
  return validArray && kinds && paths ? [] : ["fingerprint is invalid"];
}

export function normalizeInteractionFingerprint(input: InteractionFingerprint): InteractionFingerprint {
  return {
    ...input,
    detectedPaths: Object.fromEntries(Object.entries(input.detectedPaths).flatMap(([key, value]) => value ? [[key, normalizeUrlPath(value)]] : [])),
    formSignature: normalizeHints(input.formSignature), authMarkers: normalizeHints(input.authMarkers), frameworkHints: normalizeHints(input.frameworkHints), networkHints: normalizeHints(input.networkHints)
  } as InteractionFingerprint;
}
export function normalizeUrlPath(value: string) { const path = new URL(value, "https://platform.invalid").pathname.replace(/\/{2,}/g, "/").replace(/\/$/, ""); return path || "/"; }
export function normalizeLabel(value: string) { return value.trim().toLowerCase().replace(/\s+/g, " "); }
export function normalizeFormSignature(items: string[]) { return normalizeHints(items); }
export function normalizeHints(items: string[]) { return [...new Set(items.map(normalizeLabel).filter(Boolean))].sort(); }
export function stableSerialize(value: unknown): string { return JSON.stringify(sortValue(value)); }
export function fingerprintContentHash(input: InteractionFingerprint) { return createHash("sha256").update(stableSerialize(normalizeInteractionFingerprint(input))).digest("hex"); }
function sortValue(value: unknown): unknown { if (Array.isArray(value)) return value.map(sortValue); if (isRecord(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])])); return value; }
function normalizeSiteContract(contract: SiteContract): SiteContract { return { ...contract, domain: normalizeDomain(contract.domain), policy: { ...contract.policy, allowedHosts: normalizeHints(contract.policy.allowedHosts) }, fingerprint: normalizeInteractionFingerprint(contract.fingerprint) }; }
function isSafeContractUrl(value: unknown, allowedHosts: string[]) { if (!isNonEmptyString(value)) return false; if (value.startsWith("/")) return true; try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && allowedHosts.includes(url.hostname.toLowerCase()); } catch { return false; } }
function isNormalizedHost(value: unknown) { return isNonEmptyString(value) && value === value.toLowerCase() && !value.includes(":") && !value.includes("/"); }
function isNormalizedDomain(value: unknown) { return isNonEmptyString(value) && value === normalizeDomain(value) && !value.includes("/"); }
function isOneOf(value: unknown, allowed: readonly string[]) { return typeof value === "string" && allowed.includes(value); }
function isNonEmptyString(value: unknown): value is string { return typeof value === "string" && Boolean(value.trim()); }
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

const TERMINAL = new Set<PlatformRunStatus>([PlatformRunStatus.FAILED, PlatformRunStatus.NOT_ELIGIBLE, PlatformRunStatus.AUTOMATION_NOT_ALLOWED, PlatformRunStatus.REGISTRATION_COMPLETE, PlatformRunStatus.ACCOUNT_PROVEN, PlatformRunStatus.READONLY_DISCOVERY_COMPLETE, PlatformRunStatus.HUMAN_REQUIRED, PlatformRunStatus.LIVE]);
const NEXT: Partial<Record<PlatformRunStatus, PlatformRunStatus[]>> = {
  [PlatformRunStatus.DISCOVERED]: [PlatformRunStatus.ANALYZING],
  [PlatformRunStatus.ANALYZING]: [PlatformRunStatus.NOT_ELIGIBLE, PlatformRunStatus.AUTOMATION_NOT_ALLOWED, PlatformRunStatus.ELIGIBLE],
  [PlatformRunStatus.ELIGIBLE]: [PlatformRunStatus.EXACT_ADAPTER_FOUND, PlatformRunStatus.FAMILY_ADAPTER_FOUND, PlatformRunStatus.ADAPTER_CANDIDATE],
  [PlatformRunStatus.EXACT_ADAPTER_FOUND]: [PlatformRunStatus.ADAPTER_TESTING, PlatformRunStatus.ADAPTER_READY],
  [PlatformRunStatus.FAMILY_ADAPTER_FOUND]: [PlatformRunStatus.ADAPTER_TESTING, PlatformRunStatus.ADAPTER_READY],
  [PlatformRunStatus.ADAPTER_CANDIDATE]: [PlatformRunStatus.ADAPTER_TESTING],
  [PlatformRunStatus.ADAPTER_TESTING]: [PlatformRunStatus.ADAPTER_READY],
  [PlatformRunStatus.ADAPTER_READY]: [PlatformRunStatus.REGISTRATION_RUNNING, PlatformRunStatus.REGISTERED],
  [PlatformRunStatus.REGISTRATION_RUNNING]: [PlatformRunStatus.REGISTERED, PlatformRunStatus.EMAIL_VERIFICATION_PENDING],
  [PlatformRunStatus.REGISTERED]: [PlatformRunStatus.EMAIL_VERIFICATION_PENDING, PlatformRunStatus.EMAIL_VERIFIED, PlatformRunStatus.CLEAN_LOGIN_RUNNING],
  [PlatformRunStatus.EMAIL_VERIFICATION_PENDING]: [PlatformRunStatus.EMAIL_VERIFIED],
  [PlatformRunStatus.EMAIL_VERIFIED]: [PlatformRunStatus.CLEAN_LOGIN_RUNNING],
  [PlatformRunStatus.CLEAN_LOGIN_RUNNING]: [PlatformRunStatus.CLEAN_LOGIN_OK],
  [PlatformRunStatus.CLEAN_LOGIN_OK]: [PlatformRunStatus.PLACEMENT_RUNNING],
  [PlatformRunStatus.PLACEMENT_RUNNING]: [PlatformRunStatus.PLACEMENT_SUBMITTED, PlatformRunStatus.PENDING_MODERATION],
  [PlatformRunStatus.PLACEMENT_SUBMITTED]: [PlatformRunStatus.PENDING_MODERATION, PlatformRunStatus.PUBLIC_VERIFICATION_RUNNING],
  [PlatformRunStatus.PENDING_MODERATION]: [PlatformRunStatus.PUBLIC_VERIFICATION_RUNNING],
  [PlatformRunStatus.PUBLIC_VERIFICATION_RUNNING]: [PlatformRunStatus.LIVE]
};
export interface PlatformTransitionInput { from: PlatformRunStatus; to: PlatformRunStatus; hasPublicEvidence?: boolean; publicVerificationSucceeded?: boolean; separateCleanLoginRun?: boolean; existingAccountReady?: boolean; contract?: Pick<SiteContract, "policy"> }
export function isPlatformTerminalStatus(status: PlatformRunStatus) { return TERMINAL.has(status); }
export function validatePlatformTransition(input: PlatformTransitionInput): string[] {
  if (isPlatformTerminalStatus(input.from)) return ["terminal run cannot be mutated; create a retry run instead"];
  if ([PlatformRunStatus.FAILED, PlatformRunStatus.HUMAN_REQUIRED].includes(input.to)) return [];
  if (input.to === PlatformRunStatus.PLACEMENT_RUNNING && input.contract?.policy.onboardingPlacementException && [PlatformRunStatus.REGISTERED, PlatformRunStatus.EMAIL_VERIFIED].includes(input.from)) return [];
  if (!NEXT[input.from]?.includes(input.to)) return [`transition ${input.from} -> ${input.to} is not allowed`];
  if (input.to === PlatformRunStatus.REGISTERED && input.from === PlatformRunStatus.ADAPTER_READY && !input.existingAccountReady) return ["registered requires a verified existing account when registration is skipped"];
  if (input.to === PlatformRunStatus.LIVE && (!input.hasPublicEvidence || !input.publicVerificationSucceeded)) return ["live requires successful public verification and evidence"];
  if (input.to === PlatformRunStatus.CLEAN_LOGIN_OK && !input.separateCleanLoginRun) return ["clean_login_ok requires a separate clean-login run"];
  return [];
}
export function assertPlatformTransition(input: PlatformTransitionInput) { const errors = validatePlatformTransition(input); if (errors.length) throw new Error(errors.join("; ")); }
