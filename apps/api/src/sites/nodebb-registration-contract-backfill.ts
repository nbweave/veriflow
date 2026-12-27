import { normalizeDomain } from "@veriflow/shared";
import {
  exactNodebbAllowedRawActionAttributes,
  exactNodebbRegistrationFamilyContract,
  hasDeclaredNodebbEngineMarker,
  isTypedNodebbRegistrationContract
} from "./nodebb-family-contract";
import type { NodebbStandardRegistrationContract, ObservedNodebbStandardRegistrationContract } from "./site-intake-analysis";

const NODEBB_KIND = "nodebb_standard_registration_v1";
const MAX_OBSERVATION_AGE_MS = 5 * 60_000;

export type NodebbContractBackfillSkipReason =
  | "invalid"
  | "stale_observation"
  | "redirect_non_registration"
  | "http_error"
  | "observer_error"
  | "not_nodebb"
  | "no_exact_form"
  | "captcha_or_bot"
  | "invite_only"
  | "unsupported_required_controls";

export interface NodebbContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface NodebbContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Structural facts collected from one anonymous GET. No values are retained. */
export interface NodebbRegistrationObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formMethod: string | null;
  formActionAttribute: string | null;
  formActionUrl: string | null;
  emailCount: number;
  usernameCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  submitCount: number;
  unsupportedRequiredClipAount: number;
  nodebbAssetCount: number;
  nodebbRegisterAssetCount: number;
  ajaxifyRegisterTemplateDetected: boolean;
  legacyNodebbConfigDetected: boolean;
  pageRegisterClassDetected: boolean;
  captchaDetected: boolean;
  botChallengeDetected: boolean;
  inviteOnlyDetected: boolean;
}

/**
 * Selects only already-classified NodeBB intake rows. The root `/register`
 * route is a family route, not generic-form evidence; the observer must still
 * prove the complete NodeBB document before a typed contract is persisted.
 */
export function prepareNodebbContractBackfillCandidate(
  candidate: NodebbContractBackfillCandidate
): NodebbContractBackfillPreparation | null {
  if (candidate.status !== "added") return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  const hasExtendedRegistration = Boolean(record(map?.extendedRegistration));
  const repairableMalformedNodebb = isTypedNodebbRegistrationContract(map) && !exactNodebbRegistrationFamilyContract(map);
  if (
    !analysis || !map || map.mode !== "registration" ||
    (hasExtendedRegistration && !repairableMalformedNodebb) || record(analysis.registrationProbe) ||
    record(analysis.registrationAttempt) || array(analysis.registrationAttempts).length > 0 ||
    !hasDeclaredNodebbEngineMarker(analysis)
  ) return null;
  const candidateUrl = exactHttpUrl(candidate.url);
  if (!candidateUrl || normalizeDomain(candidateUrl.hostname) !== normalizeDomain(candidate.domain)) return null;
  const storedRegistration = exactHttpUrl(stringValue(map.registrationUrl));
  if (storedRegistration && storedRegistration.origin !== candidateUrl.origin) return null;
  const registrationUrl = storedRegistration && isRootRegisterRoute(storedRegistration)
    ? canonicalUrl(storedRegistration)
    : new URL("/register", candidateUrl.origin).toString();
  return {
    candidateId: candidate.id,
    domain: normalizeDomain(candidate.domain),
    candidateUrl: candidateUrl.toString(),
    registrationUrl,
    analysis,
    updatedAt: candidate.updatedAt
  };
}

/** Builds a typed contract only from a recent, exact, challenge-free form. */
export function classifyNodebbRegistrationObservation(
  preparation: Pick<NodebbContractBackfillPreparation, "registrationUrl">,
  observation: NodebbRegistrationObservation,
  now = new Date()
): { contract: ObservedNodebbStandardRegistrationContract | null; reason: NodebbContractBackfillSkipReason | null } {
  if (!recentIso(observation.observedAt, now)) return { contract: null, reason: "stale_observation" };
  const registrationUrl = exactHttpUrl(preparation.registrationUrl);
  const observedUrl = exactHttpUrl(observation.observedUrl);
  if (
    !registrationUrl || !observedUrl ||
    !isRootRegisterRoute(registrationUrl) ||
    !sameCanonicalUrl(registrationUrl, observedUrl)
  ) return { contract: null, reason: "redirect_non_registration" };
  if (observation.formCount !== 1) return { contract: null, reason: "no_exact_form" };
  const rawAction = typeof observation.formActionAttribute === "string"
    ? observation.formActionAttribute
    : null;
  if (!rawAction || !exactNodebbAllowedRawActionAttributes(preparation.registrationUrl).includes(rawAction)) {
    return { contract: null, reason: "no_exact_form" };
  }
  const actionUrl = exactHttpUrl(observation.formActionUrl);
  if (!actionUrl || !sameCanonicalUrl(registrationUrl, actionUrl)) {
    return { contract: null, reason: "redirect_non_registration" };
  }
  if (observation.captchaDetected || observation.botChallengeDetected) return { contract: null, reason: "captcha_or_bot" };
  if (observation.inviteOnlyDetected) return { contract: null, reason: "invite_only" };
  if (observation.unsupportedRequiredClipAount !== 0) return { contract: null, reason: "unsupported_required_controls" };
  const modernMarkersDetected = observation.ajaxifyRegisterTemplateDetected;
  const legacyMarkersDetected = observation.nodebbRegisterAssetCount >= 1 && observation.legacyNodebbConfigDetected;
  if (
    observation.nodebbAssetCount < 1 ||
    (!modernMarkersDetected && !legacyMarkersDetected) ||
    !observation.pageRegisterClassDetected
  ) return { contract: null, reason: "not_nodebb" };
  if (
    typeof observation.formMethod !== "string" || !/^post$/i.test(observation.formMethod) ||
    observation.emailCount !== 1 || observation.usernameCount !== 1 ||
    observation.passwordCount !== 1 || observation.passwordConfirmationCount !== 1 ||
    observation.submitCount !== 1
  ) return { contract: null, reason: "no_exact_form" };

  return {
    reason: null,
    contract: {
      kind: NODEBB_KIND,
      engineMarkerSet: modernMarkersDetected ? "modern_ajaxify" : "legacy_runtime",
      registrationUrl: canonicalUrl(registrationUrl),
      registrationActionUrl: canonicalUrl(actionUrl),
      formSelector: "form[component='register/local']",
      emailSelector: "#email",
      usernameSelector: "#username",
      passwordSelector: "#password",
      passwordConfirmationSelector: "#password-confirm",
      submitSelector: "#register"
    }
  };
}

/** Stores only the exact selectors and non-secret evidence used by the adapter. */
export function mergeNodebbStandardRegistrationContract(
  analysis: Record<string, unknown>,
  observedContract: ObservedNodebbStandardRegistrationContract,
  observationEvidence: NodebbStandardRegistrationContract["observationEvidence"]
) {
  const map = record(analysis.registrationMap);
  const hasExtendedRegistration = Boolean(record(map?.extendedRegistration));
  const repairableMalformedNodebb = isTypedNodebbRegistrationContract(map) && !exactNodebbRegistrationFamilyContract(map);
  if (
    !map || (hasExtendedRegistration && !repairableMalformedNodebb) || record(analysis.registrationProbe) ||
    record(analysis.registrationAttempt) || array(analysis.registrationAttempts).length > 0
  ) return null;
  const contract: NodebbStandardRegistrationContract = { ...observedContract, observationEvidence };
  const {
    requiredCheckboxes: _required,
    hcaptcha: _hcaptcha,
    genericExactRegistration: _generic,
    nodebbContractRevalidation: _revalidation,
    ...safeMap
  } = map;
  return {
    ...analysis,
    capabilities: {
      ...(record(analysis.capabilities) ?? {}),
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      ...safeMap,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      fields: {
        ...(record(map.fields) ?? {}),
        email: detectedField(contract.emailSelector),
        username: detectedField(contract.usernameSelector),
        password: detectedField(contract.passwordSelector),
        passwordConfirmation: detectedField(contract.passwordConfirmationSelector)
      },
      submit: {
        selector: contract.submitSelector,
        evidence: [
          "form component=register/local",
          "form method=post",
          `form action=${contract.registrationActionUrl}`,
          ...(contract.engineMarkerSet === "modern_ajaxify"
            ? ["nodebb marker=ajaxify-register-template"]
            : ["nodebb marker=asset-register-client", "nodebb marker=legacy-runtime-config"]),
          "nodebb marker=asset-nodebb-min",
          "nodebb standard registration form observed"
        ]
      },
      extendedRegistration: contract
    }
  };
}

function isRootRegisterRoute(url: URL) {
  return canonicalPath(url.pathname) === "/register" && !url.search && !url.hash;
}

function exactHttpUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null;
  } catch {
    return null;
  }
}

function canonicalUrl(input: URL) {
  const url = new URL(input.toString());
  url.pathname = canonicalPath(url.pathname);
  url.hash = "";
  return url.toString();
}

function sameCanonicalUrl(left: URL, right: URL) {
  return left.protocol === right.protocol && left.host === right.host &&
    canonicalPath(left.pathname) === canonicalPath(right.pathname) && left.search === right.search;
}

function canonicalPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? path : path.replace(/\/+$/, "");
}

function recentIso(input: string, now: Date) {
  const value = new Date(input);
  const age = now.getTime() - value.getTime();
  return Number.isFinite(value.getTime()) && age >= 0 && age <= MAX_OBSERVATION_AGE_MS ? value : null;
}

function detectedField(selector: string) {
  return { selector, kind: selector === "#email" ? "email" : selector === "#username" ? "username" : selector === "#password-confirm" ? "password_confirmation" : "password", required: true, source: "detected" };
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}
