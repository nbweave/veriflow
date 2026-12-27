import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";
import type { AuthorityAwareSiteState } from "./platform-authority-aware-state-materializer.service";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";
import type { RegistrationCaptchaEvidenceAssessment } from "./platform-registration-captcha-capability-binding.service";

export const CAPTCHA_CHALLENGE_OBSERVABILITY_POLICY_REVISION = "captcha-challenge-observability-v1" as const;
export type CaptchaChallengeStrategy = "NONE" | "PASSIVE_DOM_EXTENDED" | "CHALLENGE_IMAGE_OBSERVATION" | "CONTROL_RELATIONSHIP_OBSERVATION";
export type CaptchaChallengeObservabilityPlan = { schemaVersion: "captcha-challenge-observability-plan-v1"; domain: string; registrationPlanHash: string; authorityHash: string; priorCapabilitiesExhausted: Array<"STATIC" | "DYNAMIC">; strategySelected: CaptchaChallengeStrategy; observations: { challengeImagePresent: boolean; answerControlPresent: boolean; firstPartyChallengeResourcePresent: boolean; providerRuntimeResourcePresent: boolean }; deterministicClassification?: "IMAGE_CAPTCHA" | "CUSTOM_CAPTCHA"; evidenceRefs: string[]; aiFallbackAllowed: false; planHash: string };

/** Pure projection of accepted CAPTCHA facts. It neither navigates nor classifies a provider. */
export function planCaptchaChallengeObservability(input: { authorityState: AuthorityAwareSiteState; registrationPlan: RegistrationBoundaryPlan; binding: RegistrationCaptchaEvidenceAssessment; expectedPolicyRevision: string }): CaptchaChallengeObservabilityPlan {
  if (!input.authorityState?.siteState || input.binding.captchaStatus !== "CAPTCHA_TYPE_EVIDENCE_INSUFFICIENT" || input.expectedPolicyRevision !== CAPTCHA_CHALLENGE_OBSERVABILITY_POLICY_REVISION || input.registrationPlan.status !== "DECLARATIVE_ONLY" || input.registrationPlan.authorityStateHash !== input.authorityState.stateHash) throw new Error("captcha_challenge_observability_input_invalid");
  const refs = [...input.registrationPlan.requiredFields, ...input.registrationPlan.optionalFields].filter((field) => field.role === "CAPTCHA").flatMap((field) => field.evidenceReferenceIds).filter((id, index, all) => all.indexOf(id) === index).sort();
  const facts = input.authorityState.siteState.pages.flatMap((page) => [...page.pageFacts, ...page.forms.flatMap((form) => form.facts)]).filter((fact) => refs.includes(fact.evidenceReferenceId));
  if (!refs.length || facts.length === 0) throw new Error("captcha_challenge_observability_evidence_missing");
  const values = facts.map((fact: any) => fact.value?.captchaEvidence).filter(Boolean) as Array<any>;
  const modes = new Set(facts.map((fact) => fact.provenance.mode)); const challengeImagePresent = values.some((value) => Array.isArray(value.challengeImages) && value.challengeImages.length > 0);
  const firstPartyChallengeResourcePresent = values.some((value) => Array.isArray(value.runtimeResources) && value.runtimeResources.some((resource: any) => resource?.resourceType === "image"));
  const providerRuntimeResourcePresent = values.some((value) => Array.isArray(value.runtimeResources) && value.runtimeResources.some((resource: any) => resource?.resourceType === "script" || resource?.resourceType === "iframe"));
  const priorCapabilitiesExhausted = ([modes.has("http") && "STATIC", modes.has("browser") && "DYNAMIC"].filter(Boolean) as Array<"STATIC" | "DYNAMIC">);
  const deterministicClassification = challengeImagePresent ? "IMAGE_CAPTCHA" as const : undefined;
  const strategySelected: CaptchaChallengeStrategy = deterministicClassification ? "CONTROL_RELATIONSHIP_OBSERVATION" : !modes.has("browser") ? "PASSIVE_DOM_EXTENDED" : "CHALLENGE_IMAGE_OBSERVATION";
  const canonical = { schemaVersion: "captcha-challenge-observability-plan-v1" as const, domain: input.authorityState.domain, registrationPlanHash: input.registrationPlan.planHash, authorityHash: input.authorityState.authorityHash, priorCapabilitiesExhausted, strategySelected, observations: { challengeImagePresent, answerControlPresent: true, firstPartyChallengeResourcePresent, providerRuntimeResourcePresent }, ...(deterministicClassification ? { deterministicClassification } : {}), evidenceRefs: refs, aiFallbackAllowed: false as const };
  return freeze({ ...canonical, planHash: digest(canonical) });
}
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
