import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformAnonymousEnrichmentService } from "./platform-anonymous-enrichment.service";
import { PlatformAnonymousBrowserObservationService, type BrowserResearchResult, type ResearchRedirectClassification } from "./platform-anonymous-browser-observation.service";
import { CANDIDATE_EXECUTION_EVIDENCE_VERSION, resolveCandidateExecutionEvidence, type CandidateExecutionEvidenceResolution } from "./platform-candidate-execution-evidence";
import { normalizeResearchDomain } from "./platform-research-batch.service";
import { CONVEYOR_BROWSER_RESEARCH_LIMITS, CONVEYOR_HTTP_RESEARCH_LIMITS, PlatformConveyorReadonlyResearchAuthority, PlatformResearchAuthorityError } from "./platform-conveyor-readonly-research-authority";
import { structuredReadonlyAdmissionBlocker } from "./platform-structured-readonly-policy";

export type SiteIntelligenceSuitability = "READY_FOR_EXECUTION" | "EXECUTION_CANDIDATE" | "SAFE_TO_EXPLORE" | "EXISTING_ACCOUNT_EXECUTION_CANDIDATE" | "REJECT" | "HUMAN_REQUIRED" | "INSUFFICIENT_EVIDENCE";
export type SiteIntelligenceResult = {
  schemaVersion: "site-intelligence-v1";
  domain: string;
  reachable: boolean;
  registrationAvailable: boolean;
  registrationEntrypoint: string | null;
  loginEntrypoint: string | null;
  registrationComplexity: "SIMPLE" | "MODERATE" | "UNSUPPORTED" | "UNKNOWN";
  emailVerificationLikely: boolean | null;
  captcha: "ABSENT" | "PRESENT" | "UNKNOWN";
  phoneRequired: boolean;
  paymentRequired: boolean;
  placementSurfaceCandidate: string | null;
  publicPageCandidate: string | null;
  blocker: string | null;
  suitability: SiteIntelligenceSuitability;
  evidenceSource: "ANONYMOUS_HTTP" | "ANONYMOUS_HTTP_BROWSER" | "POLICY";
  browserFallbackUsed: boolean;
  browserPartialEvidence: boolean;
  browserPartialEvidencePages: number;
  browserFailedStage: string | null;
  researchDurationMs: number;
  researchRedirects: ReadonlyArray<{ from: string; to: string; status: number; classification: ResearchRedirectClassification }>;
  registrationRevalidation?: BrowserResearchResult["registrationRevalidation"];
  qualificationEvidenceStatus?: CandidateExecutionEvidenceResolution["status"];
  qualificationEvidenceId?: string | null;
};

type AnonymousObservation = {
  httpStatus: number | null;
  pagesSucceeded: number;
  blockedReason: string | null;
  policyUncertain: boolean;
  observedEntrypoints: unknown;
  pageSummaries: unknown;
  forms: unknown;
  labels: unknown;
  buttons: unknown;
  captchaMarkers: unknown;
  placementSurfaces: unknown;
  visitedUrls?: unknown;
  sourceUrl?: string;
  finalUrl?: string | null;
  durationMs?: number;
  redirectChain?: unknown;
};

/** One read-only product seam over the existing bounded HTTP observer. It owns
 * policy-first admission and exposes only compact semantic facts. */
@Injectable()
export class PlatformSiteIntelligence {
  constructor(
    private readonly prisma: PrismaService,
    private readonly http: PlatformAnonymousEnrichmentService,
    private readonly browser: PlatformAnonymousBrowserObservationService
  ) {}

  async assess(input: { domain: string; siteId: string; conveyorId?: string; conveyorAttemptId?: string; permissionEvidenceId?: string; credentialPath?: "FRESH_REGISTRATION" | "EXISTING_ACCOUNT_PROOF"; loginEntrypointHint?: string; placementSurfaceHint?: string; trustedExistingAccount?: boolean; runtimeFirst?: boolean }): Promise<SiteIntelligenceResult> {
    const domain = normalizeResearchDomain(input.domain);
    const credentialPath = input.credentialPath ?? "FRESH_REGISTRATION";
    const site = await this.prisma.site.findUnique({
      where: { id: input.siteId },
      select: {
        domain: true, url: true, status: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true,
        observations: { where: { stage: "external_candidate_qualification", outcome: "READY_REGISTRATION_PATH", evidenceVersion: CANDIDATE_EXECUTION_EVIDENCE_VERSION }, orderBy: { observedAt: "desc" }, take: 1, select: { id: true, stage: true, outcome: true, observedAt: true, evidenceVersion: true, observationHash: true, facts: true } }
      }
    });
    if (!site || normalizeResearchDomain(site.domain) !== domain) {
      return blocked(domain, "SITE_NOT_RESEARCHABLE", "INSUFFICIENT_EVIDENCE");
    }
    if (site.disabledUntil && site.disabledUntil > new Date()) {
      return blocked(domain, "SITE_DISABLED", "INSUFFICIENT_EVIDENCE");
    }
    const admissionBlocker = structuredReadonlyAdmissionBlocker(site);
    if (admissionBlocker === "CAPTCHA_POLICY_BLOCKED") return blocked(domain, "CAPTCHA_UNAUTHORIZED", "REJECT", "PRESENT");
    if (admissionBlocker === "STRUCTURED_POLICY_PROHIBITED") return blocked(domain, "EXECUTION_POLICY_NOT_ADMITTED", "HUMAN_REQUIRED");
    if (admissionBlocker) return blocked(domain, admissionBlocker, "HUMAN_REQUIRED");

    const qualification = credentialPath === "FRESH_REGISTRATION" && !input.runtimeFirst
      ? resolveCandidateExecutionEvidence(site.observations?.[0], { domain, permissionEvidenceId: input.permissionEvidenceId })
      : Object.freeze({ status: "MISSING" as const, evidence: null, observationId: null });
    const qualifiedHints = qualification.evidence ? [qualification.evidence.registrationEntrypoint, qualification.evidence.loginEntrypoint, ...qualification.evidence.requiredRoutes.filter((route) => !["REGISTRATION", "LOGIN"].includes(route.purpose)).map((route) => route.url)] : [];

    if (Boolean(input.conveyorId) !== Boolean(input.conveyorAttemptId)) throw new PlatformResearchAuthorityError("READONLY_RESEARCH_NOT_AUTHORIZED");
    const researchAuthority = input.conveyorId && input.conveyorAttemptId
      ? await new PlatformConveyorReadonlyResearchAuthority(this.prisma).authorize({ conveyorId: input.conveyorId, attemptId: input.conveyorAttemptId, siteId: input.siteId, domain })
      : undefined;
    const preferredUrls = credentialPath === "EXISTING_ACCOUNT_PROOF" ? [input.loginEntrypointHint, input.placementSurfaceHint].filter((value): value is string => Boolean(value)) : qualifiedHints;
    const requiredPolicyUrls = qualification.evidence?.requiredRoutes.map((route) => route.url) ?? [];
    const observation = await this.http.enrich(input.siteId, { allowPlaywright: false, ...CONVEYOR_HTTP_RESEARCH_LIMITS, researchAuthority, ...(preferredUrls.length ? { preferredUrls } : {}), ...(requiredPolicyUrls.length ? { requiredPolicyUrls } : {}), ...(credentialPath === "EXISTING_ACCOUNT_PROOF" ? { includeRegistration: false } : {}) }) as AnonymousObservation;
    if (qualification.status === "FRESH" && policyBlocker(observation.blockedReason)) return withQualification(blocked(domain, "POLICY_DRIFT", "HUMAN_REQUIRED"), qualification);
    const trustedLoginEntrypoint = credentialPath === "EXISTING_ACCOUNT_PROOF" && input.trustedExistingAccount ? input.loginEntrypointHint : undefined;
    const httpResult = withQualification(deriveSiteIntelligence(domain, observation, undefined, credentialPath, trustedLoginEntrypoint), qualification);
    const registrationRevalidation = evidenceBoundRegistrationRevalidation(domain, credentialPath, qualification, observation, httpResult);
    if (input.runtimeFirst || !shouldUseBrowserFallback(observation, httpResult, credentialPath, Boolean(registrationRevalidation))) return httpResult;
    try {
      const browser = await this.browser.research({ siteId: input.siteId, sourceUrls: researchSourceUrls(observation, preferredUrls), ...CONVEYOR_BROWSER_RESEARCH_LIMITS, researchAuthority, ...(registrationRevalidation ? { registrationRevalidation } : {}) });
      const derived = deriveSiteIntelligence(domain, mergeObservations(observation, browser), { browserFallbackUsed: true, browserPartialEvidence: browser.partialEvidence, browserPartialEvidencePages: browser.partialEvidencePages, browserFailedStage: browser.failedStage, researchDurationMs: Number(observation.durationMs ?? 0) + browser.durationMs, researchRedirects: browser.redirectChain, registrationRevalidation: browser.registrationRevalidation }, credentialPath, trustedLoginEntrypoint);
      const current = withQualification(browser.registrationRevalidation?.completionReason === "COMPLETE_CURRENT_FORM" && qualification.evidence ? { ...derived, registrationEntrypoint: qualification.evidence.registrationEntrypoint } : derived, qualification);
      if (registrationRevalidation && current.captcha === "PRESENT") return Object.freeze({ ...current, suitability: "HUMAN_REQUIRED" as const, blocker: "CHALLENGE_DRIFT" });
      if (registrationRevalidation && browser.registrationRevalidation?.completionReason === "NOT_REQUESTED") return Object.freeze({ ...current, suitability: "SAFE_TO_EXPLORE" as const, blocker: "ROUTE_DRIFT" });
      if (registrationRevalidation && browser.registrationRevalidation?.completionReason === "CURRENT_CHALLENGE") return Object.freeze({ ...current, suitability: "HUMAN_REQUIRED" as const, blocker: "CHALLENGE_DRIFT" });
      if (registrationRevalidation && browser.registrationRevalidation?.subreason === "QUALIFIED_REGISTRATION_SURFACE_CHANGED") return Object.freeze({ ...current, suitability: "SAFE_TO_EXPLORE" as const, blocker: "REGISTRATION_SURFACE_DRIFT" });
      const missingCurrentRoutes = qualification.evidence?.requiredRoutes.filter((route) => !browser.visitedUrls.some((url) => sameUrlPath(url, route.url))) ?? [];
      if (missingCurrentRoutes.length) return Object.freeze({ ...current, suitability: "SAFE_TO_EXPLORE" as const, blocker: missingCurrentRoutes.some((route) => route.purpose === "LOGIN") ? "AUTH_CAPABILITY_DRIFT" : "ROUTE_DRIFT" });
      if (registrationRevalidation && browser.registrationRevalidation?.completionReason !== "COMPLETE_CURRENT_FORM" && current.captcha !== "PRESENT" && current.suitability !== "HUMAN_REQUIRED") {
        return Object.freeze({ ...current, suitability: "SAFE_TO_EXPLORE" as const, blocker: "DYNAMIC_REGISTRATION_SEMANTICS_INCOMPLETE" });
      }
      return current;
    } catch (error) {
      const failure = error instanceof PlatformResearchAuthorityError ? error.code
        : error instanceof Error ? error.message.replace(/[^A-Za-z0-9:_-]/gu, "_").slice(0, 120) : "BROWSER_RESEARCH_FAILED";
      return Object.freeze({ ...httpResult, browserFallbackUsed: true, browserFailedStage: failure });
    }
  }
}

export function deriveSiteIntelligence(domainInput: string, observation: AnonymousObservation, provenance: Pick<SiteIntelligenceResult, "browserFallbackUsed" | "browserPartialEvidence" | "browserPartialEvidencePages" | "browserFailedStage" | "researchDurationMs" | "researchRedirects" | "registrationRevalidation"> | undefined = undefined, credentialPath: "FRESH_REGISTRATION" | "EXISTING_ACCOUNT_PROOF" = "FRESH_REGISTRATION", trustedLoginEntrypoint?: string): SiteIntelligenceResult {
  const domain = normalizeResearchDomain(domainInput);
  const source = provenance ?? { browserFallbackUsed: false, browserPartialEvidence: false, browserPartialEvidencePages: 0, browserFailedStage: null, researchDurationMs: Number(observation.durationMs ?? 0), researchRedirects: redirects(observation.redirectChain) };
  const existingAccount = credentialPath === "EXISTING_ACCOUNT_PROOF";
  const entrypoints = object(observation.observedEntrypoints);
  const forms = [...objects(observation.forms), ...objects(observation.pageSummaries).flatMap((page) => objects(page.forms))];
  const registerForms = forms.filter((form) => String(form.semanticType).toUpperCase() === "REGISTER");
  const loginForms = forms.filter((form) => String(form.semanticType).toUpperCase() === "LOGIN");
  const safeRegisterForms = selectRegistrationForms(registerForms.filter((form) => Boolean(safeUrl(formUrl(form), domain))));
  const safeLoginForms = loginForms.filter((form) => Boolean(safeUrl(formUrl(form), domain)));
  const registrationEntrypoint = safeUrl(entrypoint(entrypoints.register) || formUrl(safeRegisterForms[0]), domain);
  const loginEntrypoint = safeUrl(entrypoint(entrypoints.login) || formUrl(safeLoginForms[0]) || (existingAccount ? trustedLoginEntrypoint ?? "" : ""), domain);
  const placementSurfaceCandidate = firstSafeUrl([
    entrypoint(entrypoints.placement), entrypoint(entrypoints.profile),
    ...objects(observation.placementSurfaces).flatMap((item) => [string(item.href), string(item.url)])
  ], domain);
  const publicPageCandidate = firstSafeUrl([entrypoint(entrypoints.public), placementSurfaceCandidate], domain);
  const registrationFields = fieldSignals(safeRegisterForms);
  const relevantFields = existingAccount ? fieldSignals(safeLoginForms) : registrationFields;
  const hasEmail = registrationFields.some((value) => /\b(?:e-?mail)\b/u.test(value));
  const hasPassword = registrationFields.some((value) => /\bpassword\b/u.test(value));
  const phoneRequired = relevantFields.some((value) => /\b(?:phone|mobile|telephone|tel)\b/u.test(value));
  const paymentRequired = relevantFields.some((value) => /\b(?:payment|credit.?card|card.?number|billing|checkout)\b/u.test(value));
  const captcha = array(observation.captchaMarkers).length ? "PRESENT" : observation.pagesSucceeded > 0 ? "ABSENT" : "UNKNOWN";
  const reachable = observation.pagesSucceeded > 0 && observation.httpStatus !== null && observation.httpStatus >= 200 && observation.httpStatus < 500;
  const registrationAvailable = Boolean(registrationEntrypoint);
  const textSignal = [...array(observation.labels), ...array(observation.buttons), ...objects(observation.pageSummaries).flatMap((page) => [page.title, ...array(page.labels), ...array(page.buttons)])].map(string).join(" ");
  const emailVerificationLikely = /verify|confirm|activation/iu.test(textSignal) && /e-?mail/iu.test(textSignal) ? true : reachable ? null : null;
  const registrationComplexity = !registrationAvailable ? "UNKNOWN" : !hasEmail || !hasPassword ? "UNSUPPORTED" : registrationFields.length <= 4 ? "SIMPLE" : "MODERATE";
  const candidateEvidenceComplete = reachable && captcha === "ABSENT" && !phoneRequired && !paymentRequired && registrationAvailable && Boolean(registrationEntrypoint) && registrationComplexity !== "UNSUPPORTED" && !observation.policyUncertain;
  const loginMfaRequired = existingAccount && /\b(?:2fa|mfa|two[ -]?factor|one[ -]?time|verification code|authenticator|sms code)\b/iu.test(`${relevantFields.join(" ")} ${textSignal}`);

  let suitability: SiteIntelligenceSuitability = "READY_FOR_EXECUTION";
  let blocker: string | null = null;
  if (researchHumanBlocker(observation.blockedReason)) { suitability = "HUMAN_REQUIRED"; blocker = safeBlocker(observation.blockedReason); }
  else if (researchRejectBlocker(observation.blockedReason)) { suitability = "REJECT"; blocker = safeBlocker(observation.blockedReason); }
  else if (policyBlocker(observation.blockedReason)) { suitability = "HUMAN_REQUIRED"; blocker = safeBlocker(observation.blockedReason); }
  else if (captcha === "PRESENT") { suitability = "REJECT"; blocker = "CAPTCHA_UNAUTHORIZED"; }
  else if (existingAccount && phoneRequired) { suitability = "REJECT"; blocker = "LOGIN_PHONE_REQUIRED"; }
  else if (existingAccount && loginMfaRequired) { suitability = "REJECT"; blocker = "LOGIN_MFA_REQUIRED"; }
  else if (existingAccount && paymentRequired) { suitability = "REJECT"; blocker = "LOGIN_PAYMENT_REQUIRED"; }
  else if (!existingAccount && phoneRequired) { suitability = "REJECT"; blocker = "PHONE_REQUIRED"; }
  else if (!existingAccount && paymentRequired) { suitability = "REJECT"; blocker = "PAYMENT_REQUIRED"; }
  else if (observation.policyUncertain) { suitability = "HUMAN_REQUIRED"; blocker = "POLICY_UNCERTAIN"; }
  else if (existingAccount && loginEntrypoint && exactNoUsefulDom(observation.blockedReason)) { suitability = "EXISTING_ACCOUNT_EXECUTION_CANDIDATE"; blocker = "NO_USEFUL_DOM"; }
  else if (!reachable) { suitability = "INSUFFICIENT_EVIDENCE"; blocker = safeBlocker(observation.blockedReason) ?? "SITE_UNREACHABLE"; }
  else if (insufficientEvidenceBlocker(observation.blockedReason) && !candidateEvidenceComplete && existingAccount) { suitability = "INSUFFICIENT_EVIDENCE"; blocker = safeBlocker(observation.blockedReason); }
  else if (existingAccount && !loginEntrypoint) { suitability = "INSUFFICIENT_EVIDENCE"; blocker = "LOGIN_ENTRYPOINT_UNAVAILABLE"; }
  else if (!existingAccount && /^remote_http_status:/iu.test(observation.blockedReason ?? "")) { suitability = "INSUFFICIENT_EVIDENCE"; blocker = safeBlocker(observation.blockedReason); }
  else if (!existingAccount && !candidateEvidenceComplete && (!registrationAvailable || registrationComplexity === "UNSUPPORTED" || insufficientEvidenceBlocker(observation.blockedReason))) { suitability = "SAFE_TO_EXPLORE"; blocker = safeBlocker(observation.blockedReason) ?? "ADAPTIVE_DISCOVERY_REQUIRED"; }
  else if (!placementSurfaceCandidate) { suitability = "EXECUTION_CANDIDATE"; blocker = "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN"; }

  return Object.freeze({
    schemaVersion: "site-intelligence-v1",
    domain,
    reachable,
    registrationAvailable,
    registrationEntrypoint,
    loginEntrypoint,
    registrationComplexity,
    emailVerificationLikely,
    captcha,
    phoneRequired,
    paymentRequired,
    placementSurfaceCandidate,
    publicPageCandidate,
    blocker,
    suitability,
    evidenceSource: source.browserFallbackUsed ? "ANONYMOUS_HTTP_BROWSER" : "ANONYMOUS_HTTP",
    ...source,
    qualificationEvidenceStatus: "MISSING",
    qualificationEvidenceId: null
  });
}

function blocked(domain: string, blocker: string, suitability: SiteIntelligenceSuitability, captcha: SiteIntelligenceResult["captcha"] = "UNKNOWN"): SiteIntelligenceResult {
  return Object.freeze({ schemaVersion: "site-intelligence-v1", domain, reachable: false, registrationAvailable: false, registrationEntrypoint: null, loginEntrypoint: null, registrationComplexity: "UNKNOWN", emailVerificationLikely: null, captcha, phoneRequired: false, paymentRequired: false, placementSurfaceCandidate: null, publicPageCandidate: null, blocker, suitability, evidenceSource: "POLICY", browserFallbackUsed: false, browserPartialEvidence: false, browserPartialEvidencePages: 0, browserFailedStage: null, researchDurationMs: 0, researchRedirects: [], qualificationEvidenceStatus: "MISSING", qualificationEvidenceId: null });
}
function withQualification(result: SiteIntelligenceResult, qualification: CandidateExecutionEvidenceResolution): SiteIntelligenceResult { return Object.freeze({ ...result, qualificationEvidenceStatus: qualification.status, qualificationEvidenceId: qualification.observationId }); }
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function objects(value: unknown): Array<Record<string, unknown>> { return array(value).filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)); }
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function string(value: unknown) { return typeof value === "string" ? value.trim().slice(0, 512) : ""; }
function entrypoint(value: unknown) { return Array.isArray(value) ? string(value.find((item) => typeof item === "string")) : string(value); }
function formUrl(form?: Record<string, unknown>) { return form ? string(form.pageUrl) || string(form.action) : ""; }
function fieldSignals(forms: Array<Record<string, unknown>>) { return forms.flatMap((form) => objects(form.fields)).map((field) => [field.name, field.id, field.type, field.label, field.placeholder, field.autocomplete].map(string).join(" ").toLowerCase()); }
function firstSafeUrl(values: Array<string | null>, domain: string) { for (const value of values) { const safe = value && safeUrl(value, domain); if (safe) return safe; } return null; }
function safeUrl(value: string, domain: string) { try { const url = new URL(value); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hostname.toLowerCase().replace(/^www\./u, "") !== domain.replace(/^www\./u, "")) return null; url.search = ""; url.hash = ""; return url.toString(); } catch { return null; } }
function policyBlocker(value: string | null) { return Boolean(value && (value === "robots_blocked" || value === "operator_or_policy_denied" || value.startsWith("robots_"))); }
function researchHumanBlocker(value: string | null) { return value === "UNRELATED_EXTERNAL" || value === "THIRD_PARTY_AUTH"; }
function researchRejectBlocker(value: string | null) { return value === "PAYMENT_PROVIDER" || value === "captcha_unauthorized"; }
function insufficientEvidenceBlocker(value: string | null) { const normalized = value?.toLowerCase() ?? ""; return ["no_useful_evidence", "timeout", "site_unreachable", "unknown", "unknown_error", "response_too_large", "browser_no_useful_evidence", "main_document_timeout", "post_dcl_extraction_timeout", "page_never_settles", "no_useful_dom", "time_budget_exceeded"].includes(normalized) || normalized.startsWith("remote_http_status:"); }
function exactNoUsefulDom(value: string | null) { return value?.toLowerCase() === "no_useful_dom"; }
function safeBlocker(value: string | null) { return value && /^[a-z0-9_:.-]{1,128}$/iu.test(value) ? value.toUpperCase() : null; }
function redirects(value: unknown): SiteIntelligenceResult["researchRedirects"] { return objects(value).flatMap((item) => {
  const classification = string(item.classification) as ResearchRedirectClassification;
  const from = string(item.from); const to = string(item.to); const status = Number(item.status);
  return from && to && Number.isInteger(status) && ["SAME_SITE", "RELATED_FIRST_PARTY_CANDIDATE", "THIRD_PARTY_AUTH", "PAYMENT_PROVIDER", "UNRELATED_EXTERNAL"].includes(classification) ? [{ from, to, status, classification }] : [];
}); }
function shouldUseBrowserFallback(observation: AnonymousObservation, result: SiteIntelligenceResult, credentialPath: "FRESH_REGISTRATION" | "EXISTING_ACCOUNT_PROOF", registrationRevalidationEligible = false) {
  if (result.captcha === "PRESENT" || result.phoneRequired || result.paymentRequired || result.blocker === "LOGIN_MFA_REQUIRED" || result.evidenceSource === "POLICY" || policyBlocker(observation.blockedReason)) return false;
  if (credentialPath === "FRESH_REGISTRATION" && registrationRevalidationEligible) return true;
  if (credentialPath === "EXISTING_ACCOUNT_PROOF" && insufficientEvidenceBlocker(observation.blockedReason)) return true;
  if (credentialPath === "FRESH_REGISTRATION" && result.blocker === "UNSUPPORTED_AUTH") return registrationRevalidationEligible;
  const trigger = String(observation.blockedReason ?? "").toLowerCase();
  if (["no_useful_evidence", "timeout", "site_unreachable", "unknown", "unknown_error", "response_too_large", "external_redirect_blocked"].includes(trigger)) return true;
  return result.blocker === "SITE_UNREACHABLE" || result.blocker === "REGISTRATION_NOT_AVAILABLE" || result.blocker === "LOGIN_ENTRYPOINT_UNAVAILABLE" || result.blocker === "ANONYMOUS_PLACEMENT_SURFACE_UNPROVEN";
}
function evidenceBoundRegistrationRevalidation(domain: string, credentialPath: "FRESH_REGISTRATION" | "EXISTING_ACCOUNT_PROOF", qualification: CandidateExecutionEvidenceResolution, observation: AnonymousObservation, result: SiteIntelligenceResult) {
  if (credentialPath !== "FRESH_REGISTRATION" || qualification.status !== "FRESH" || !qualification.evidence || result.captcha === "PRESENT" || result.phoneRequired || result.paymentRequired || result.suitability === "HUMAN_REQUIRED") return null;
  const entrypoint = safeUrl(qualification.evidence.registrationEntrypoint, domain);
  if (!entrypoint) return null;
  return { entrypoint, requiredSemanticFields: qualification.evidence.semanticFields, qualifiedSurface: qualification.evidence.registrationSurface };
}
function selectRegistrationForms(forms: Array<Record<string, unknown>>) {
  const uniqueForms = new Map(forms.map((form) => [JSON.stringify(form), form]));
  const ranked = [...uniqueForms.values()].map((form) => ({ form, score: registrationFormScore(form), fingerprint: JSON.stringify(form) }))
    .sort((left, right) => right.score - left.score || left.fingerprint.localeCompare(right.fingerprint));
  if (!ranked[0] || ranked[0].score <= 0 || ranked[1]?.score === ranked[0].score) return [];
  return [ranked[0].form];
}
function registrationFormScore(form: Record<string, unknown>) {
  const signals = fieldSignals([form]); const buttons = array(form.buttons).map(string).filter(Boolean); const path = formUrl(form);
  if (signals.some((value) => /\b(?:search|query)\b/u.test(value)) || String(form.method).toUpperCase() === "GET" && !signals.some((value) => /\bpassword\b/u.test(value))) return 0;
  let score = String(form.method).toUpperCase() === "POST" ? 4 : 0;
  if (buttons.length) score += 4;
  if (signals.some((value) => /\be-?mail\b/u.test(value))) score += 3;
  if (signals.some((value) => /\b(?:username|user name|handle)\b/u.test(value))) score += 2;
  const passwords = signals.filter((value) => /\bpassword\b/u.test(value)).length; if (passwords) score += 3; if (passwords >= 2 || signals.some((value) => /\b(?:confirm|repeat).{0,20}password|password.{0,20}(?:confirm|repeat)\b/u.test(value))) score += 4;
  if (/register|sign.?up|create.?account|join/iu.test(path)) score += 2;
  return score;
}
function sameUrlPath(left: string, right: string) { try { const actual = new URL(left); const expected = new URL(right); return actual.origin === expected.origin && actual.pathname === expected.pathname; } catch { return false; } }
function researchSourceUrls(observation: AnonymousObservation, preferred: Array<string | undefined> = []) {
  const entrypoints = object(observation.observedEntrypoints);
  return [...new Set([...preferred, observation.sourceUrl, observation.finalUrl, ...Object.values(entrypoints).flatMap((value) => Array.isArray(value) ? value : [value]).map(string)].filter((value): value is string => Boolean(value)))].slice(0, 4);
}
function mergeObservations(http: AnonymousObservation, browser: BrowserResearchResult): AnonymousObservation {
  const mergeObjectArrays = (left: unknown, right: unknown) => [...objects(left), ...objects(right)];
  const mergeScalars = (left: unknown, right: unknown) => [...array(left), ...array(right)];
  const leftEntrypoints = object(http.observedEntrypoints); const rightEntrypoints = object(browser.observedEntrypoints); const observedEntrypoints: Record<string, string[]> = {};
  for (const key of new Set([...Object.keys(leftEntrypoints), ...Object.keys(rightEntrypoints)])) observedEntrypoints[key] = [...new Set([leftEntrypoints[key], rightEntrypoints[key]].flatMap((value) => Array.isArray(value) ? value : [value]).map(string).filter(Boolean))];
  return {
    httpStatus: browser.httpStatus ?? http.httpStatus,
    pagesSucceeded: http.pagesSucceeded + browser.pagesSucceeded,
    blockedReason: browser.blockedReason,
    policyUncertain: browser.policyUncertain || http.policyUncertain && !insufficientEvidenceBlocker(http.blockedReason),
    observedEntrypoints,
    pageSummaries: mergeObjectArrays(http.pageSummaries, browser.pageSummaries),
    forms: mergeObjectArrays(http.forms, browser.forms),
    labels: mergeScalars(http.labels, browser.labels),
    buttons: mergeScalars(http.buttons, browser.buttons),
    captchaMarkers: mergeScalars(http.captchaMarkers, browser.captchaMarkers),
    placementSurfaces: mergeObjectArrays(http.placementSurfaces, browser.placementSurfaces),
    visitedUrls: mergeScalars(http.visitedUrls, browser.visitedUrls),
    sourceUrl: http.sourceUrl ?? browser.sourceUrl,
    finalUrl: browser.finalUrl ?? http.finalUrl,
    durationMs: Number(http.durationMs ?? 0) + browser.durationMs,
    redirectChain: browser.redirectChain
  };
}
