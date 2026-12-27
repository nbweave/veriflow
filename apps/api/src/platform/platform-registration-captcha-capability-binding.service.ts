import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { selectCaptchaProviderRoute, type CaptchaChallengeKind, type CaptchaProvider } from "@veriflow/shared";
import { stableSerialize } from "./platform-domain";
import { siteStateSnapshotCanonical, type SiteStateFact, type SiteStateSnapshot } from "./platform-site-state-model";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";
import type { RegistrationPreSubmitPreparationResult } from "./platform-registration-pre-submit-preparation.service";

export const REGISTRATION_CAPTCHA_CAPABILITY_BINDING_SCHEMA_VERSION = "registration-captcha-capability-binding-v1" as const;
export const REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION = "registration-captcha-capability-policy-v1" as const;
type CaptchaType = "CAPTCHA_NOT_PRESENT" | "RECAPTCHA_V2" | "RECAPTCHA_V3" | "HCAPTCHA" | "TURNSTILE" | "IMAGE_CAPTCHA" | "CUSTOM_CAPTCHA" | "CAPTCHA_PRESENT_TYPE_UNRESOLVED";
type CaptchaStatus = "CAPTCHA_NOT_PRESENT" | "CAPTCHA_CAPABILITY_READY" | "CAPTCHA_TYPE_EVIDENCE_INSUFFICIENT" | "CAPTCHA_PROVIDER_UNAVAILABLE";

export type RegistrationCaptchaCapabilityBinding = {
  schemaVersion: typeof REGISTRATION_CAPTCHA_CAPABILITY_BINDING_SCHEMA_VERSION; domain: string; registrationPlanHash: string; preparationHash: string;
  captchaStatus: CaptchaStatus; captchaType: CaptchaType; evidenceRefs: string[]; providerCapability?: string; providerPolicyRevision: typeof REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION; providerConfigured: boolean; requiredSolverInputs: string[]; solverExecutionAllowed: false; approvalRequired: true; bindingHash: string;
};
export type RegistrationCaptchaEvidenceAssessment = Pick<RegistrationCaptchaCapabilityBinding, "captchaStatus" | "captchaType" | "evidenceRefs" | "providerCapability" | "providerPolicyRevision" | "providerConfigured" | "requiredSolverInputs" | "solverExecutionAllowed" | "approvalRequired">;

/** Pure evidence and configuration-metadata binding. It never contacts a CAPTCHA provider or a website. */
@Injectable()
export class PlatformRegistrationCaptchaCapabilityBindingService {
  constructor(private readonly config: ConfigService) {}

  bind(input: { domain: string; registrationPlan: RegistrationBoundaryPlan; preparation: RegistrationPreSubmitPreparationResult; siteState: SiteStateSnapshot; expectedRegistrationPlanHash: string; expectedPreparationHash: string; expectedPolicyRevision: string }): RegistrationCaptchaCapabilityBinding {
    assertInput(input);
    const assessment = this.inspectEvidence(input);
    const canonical = { schemaVersion: REGISTRATION_CAPTCHA_CAPABILITY_BINDING_SCHEMA_VERSION, domain: input.domain.toLowerCase(), registrationPlanHash: input.expectedRegistrationPlanHash, preparationHash: input.expectedPreparationHash, ...assessment };
    return freeze({ ...canonical, bindingHash: digest(canonical) });
  }

  /** Pure durable-evidence assessment, usable before short-lived pre-submit preparation exists. */
  inspectEvidence(input: { domain: string; registrationPlan: RegistrationBoundaryPlan; siteState: SiteStateSnapshot; expectedRegistrationPlanHash: string; expectedPolicyRevision: string }): RegistrationCaptchaEvidenceAssessment {
    assertEvidenceInput(input);
    const evidenceRefs = unique(captchaFields(input.registrationPlan).flatMap((field) => field.evidenceReferenceIds));
    const facts = factsFor(input.siteState, evidenceRefs), captchaType = classify(input.registrationPlan, facts);
    const kind = kindFor(captchaType), available = configured(this.config), preferred = configuredProvider(this.config);
    const route = kind ? selectCaptchaProviderRoute(kind, available, preferred) : { providers: [] as CaptchaProvider[] };
    const primary = route.providers[0], requiredSolverInputs = kind ? inputSchema(kind) : [];
    const captchaStatus: CaptchaStatus = captchaType === "CAPTCHA_NOT_PRESENT" ? "CAPTCHA_NOT_PRESENT" : !kind ? "CAPTCHA_TYPE_EVIDENCE_INSUFFICIENT" : !primary ? "CAPTCHA_PROVIDER_UNAVAILABLE" : "CAPTCHA_CAPABILITY_READY";
    return freeze({ captchaStatus, captchaType, evidenceRefs, ...(primary ? { providerCapability: `${primary.toUpperCase()}_${kind!.toUpperCase()}` } : {}), providerPolicyRevision: REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION, providerConfigured: Boolean(primary), requiredSolverInputs, solverExecutionAllowed: false as const, approvalRequired: true as const });
  }
}

function assertInput(input: Parameters<PlatformRegistrationCaptchaCapabilityBindingService["bind"]>[0]) {
  if (!input || !hash(input.expectedPreparationHash) || input.preparation?.domain !== input.domain || input.preparation.registrationPlanHash !== input.expectedRegistrationPlanHash || input.preparation.preparationHash !== input.expectedPreparationHash || input.preparation.executionEligible) throw new Error("registration_captcha_capability_binding_lineage_invalid");
  assertEvidenceInput(input);
}
function assertEvidenceInput(input: Parameters<PlatformRegistrationCaptchaCapabilityBindingService["inspectEvidence"]>[0]) {
  if (!input || !domain(input.domain) || !hash(input.expectedRegistrationPlanHash) || input.expectedPolicyRevision !== REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION || input.registrationPlan?.status !== "DECLARATIVE_ONLY" || input.registrationPlan.domain !== input.domain || input.registrationPlan.planHash !== input.expectedRegistrationPlanHash || input.siteState?.source.domain !== input.domain || input.siteState.snapshotHash !== input.registrationPlan.snapshotHash || digest(siteStateSnapshotCanonical(input.siteState)) !== input.siteState.snapshotHash) throw new Error("registration_captcha_capability_binding_lineage_invalid");
}
function captchaFields(plan: RegistrationBoundaryPlan) { return [...plan.requiredFields, ...plan.optionalFields].filter((field) => field.role === "CAPTCHA"); }
function factsFor(snapshot: SiteStateSnapshot, refs: string[]) { const wanted = new Set(refs); return snapshot.pages.flatMap((page) => [...page.pageFacts, ...page.forms.flatMap((form) => form.facts)]).filter((fact) => wanted.has(fact.evidenceReferenceId)); }
function classify(plan: RegistrationBoundaryPlan, facts: SiteStateFact[]): CaptchaType {
  if (plan.captchaRequirement.status === "CAPTCHA_NOT_OBSERVED") return "CAPTCHA_NOT_PRESENT";
  if (!facts.length) return "CAPTCHA_PRESENT_TYPE_UNRESOLVED";
  const evidence = facts.map((fact) => stableSerialize(fact.value).toLowerCase()).join(" ");
  if (/"(?:captchatype|provider|family)":"turnstile"|cf-turnstile|challenges\.cloudflare\.com\/turnstile/.test(evidence)) return "TURNSTILE";
  if (/"(?:captchatype|provider|family)":"hcaptcha"|h-captcha|hcaptcha\.com/.test(evidence)) return "HCAPTCHA";
  if (/"(?:captchatype|provider|family)":"recaptcha_v3"|recaptcha[^a-z0-9]*v3|grecaptcha\.execute/.test(evidence)) return "RECAPTCHA_V3";
  if (/"(?:captchatype|provider|family)":"recaptcha_v2"|g-recaptcha-response|g-recaptcha/.test(evidence) && /sitekey|site_key|data-sitekey/.test(evidence)) return "RECAPTCHA_V2";
  if (/"(?:captchatype|provider|family)":"image_captcha"|captcha_image|imagecaptcha/.test(evidence)) return "IMAGE_CAPTCHA";
  if (/"(?:captchatype|provider|family)":"custom_captcha"|customcaptcha/.test(evidence)) return "CUSTOM_CAPTCHA";
  return "CAPTCHA_PRESENT_TYPE_UNRESOLVED";
}
function kindFor(type: CaptchaType): CaptchaChallengeKind | undefined { return ({ RECAPTCHA_V2: "recaptcha_v2", RECAPTCHA_V3: "recaptcha_v3", HCAPTCHA: "hcaptcha", TURNSTILE: "turnstile", IMAGE_CAPTCHA: "image_to_text" } as Partial<Record<CaptchaType, CaptchaChallengeKind>>)[type]; }
function inputSchema(kind: CaptchaChallengeKind) { return kind === "image_to_text" ? ["imageArtifact"] : kind === "recaptcha_v3" ? ["pageUrl", "siteKey", "action"] : ["pageUrl", "siteKey"]; }
function configured(config: ConfigService): CaptchaProvider[] { return ([ ["capmonster", "CAPMONSTER_API_KEY"], ["capguru", "CAPGURU_API_KEY"], ["rucaptcha", "RUCAPTCHA_API_KEY"] ] as const).flatMap(([provider, key]) => config.get<string>(key)?.trim() ? [provider] : []); }
function configuredProvider(config: ConfigService): CaptchaProvider | undefined { const value = config.get<string>("CAPTCHA_PROVIDER")?.trim().toLowerCase(); return value === "capmonster" || value === "capguru" || value === "rucaptcha" ? value : undefined; }
function unique(values: string[]) { return [...new Set(values)].sort((left, right) => left.localeCompare(right)); }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
