import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { PlatformRegistrationCaptchaCapabilityBindingService, REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION, type RegistrationCaptchaEvidenceAssessment } from "./platform-registration-captcha-capability-binding.service";
import type { AuthorityAwareSiteState } from "./platform-authority-aware-state-materializer.service";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";

export const REGISTRATION_CAPTCHA_SOLVER_READINESS_SCHEMA_VERSION = "registration-captcha-solver-readiness-v1" as const;
export const REGISTRATION_CAPTCHA_SOLVER_READINESS_POLICY_REVISION = "registration-captcha-solver-readiness-v1" as const;
const IMAGE_ARTIFACT_CONTRACT = { mimeTypes: ["image/png", "image/jpeg", "image/gif", "image/webp"], maxBytes: 9_000_000, contentHashRequired: true as const, challengeControlBindingRequired: true as const, sameSessionRequired: true as const, sessionAffinityRequired: true as const, artifactLifetime: "EPHEMERAL_SAME_SESSION" as const, cookiesPersisted: false as const, headersPersisted: false as const };
const EXECUTION_POLICY = { revision: "registration-captcha-solver-execution-policy-v1", maxTasks: 2, maxPolls: 24, timeoutMs: 120_000, maxCostPercent: 50, retries: 1, fallbackPolicy: "EXISTING_DETERMINISTIC_ROUTE" as const, challengeRefreshPolicy: "RELOAD_AND_REBIND_SAME_SESSION" as const };

export type CaptchaExecutionApproval = { schemaVersion: "registration-captcha-execution-approval-v1"; domain: string; authorityHash: string; registrationPlanHash: string; captchaBindingHash: string; approved: true; approvalHash: string };
export type RegistrationCaptchaSolverReadiness = {
  schemaVersion: typeof REGISTRATION_CAPTCHA_SOLVER_READINESS_SCHEMA_VERSION; domain: string; authorityHash: string; registrationPlanHash: string; captchaBindingHash: string;
  challengeEvidence: Array<{ id: string; packageHash: string; factHash: string; sourceEvidenceHash: string | null; url: string; formIndex: number | null; provenance: unknown }>;
  captchaType: "IMAGE_CAPTCHA" | RegistrationCaptchaEvidenceAssessment["captchaType"]; provider: { capability?: string; configured: boolean; credentialMetadataAvailable: boolean; requestContractSupported: boolean; pollingContractSupported: boolean; imageResponseFormatSupported: boolean; policyRevision: string };
  inputBinding: { requiredInputs: string[]; imageArtifactContract?: typeof IMAGE_ARTIFACT_CONTRACT; proxyRequired: boolean; sameSessionRequired: boolean; sessionAffinityRequired: boolean };
  executionPolicy: typeof EXECUTION_POLICY; readiness: { captchaCapabilityReady: boolean; solverInputContractReady: boolean; providerReady: boolean; executionApprovalReady: boolean }; executionAllowed: false; blocker?: "CAPTCHA_IMAGE_ARTIFACT_CONTRACT_MISSING" | "CAPTCHA_PROVIDER_NOT_CONFIGURED" | "CAPTCHA_PROVIDER_CAPABILITY_MISSING" | "CAPTCHA_SOLVER_INPUT_NOT_READY" | "CAPTCHA_EXECUTION_APPROVAL_REQUIRED"; readinessHash: string;
};

/** Builds readiness only. Challenge acquisition, provider calls, and execution remain separate bounded modules. */
@Injectable()
export class PlatformRegistrationCaptchaSolverReadinessService {
  constructor(private readonly flags: PlatformFlagsService, private readonly captcha: PlatformRegistrationCaptchaCapabilityBindingService) {}

  ready(input: { domain: string; authorityState: AuthorityAwareSiteState; registrationPlan: RegistrationBoundaryPlan; expectedAuthorityHash: string; expectedRegistrationPlanHash: string; expectedCapabilityPolicyRevision: string; expectedReadinessPolicyRevision: string; approval?: CaptchaExecutionApproval }): RegistrationCaptchaSolverReadiness {
    if (!this.flags.enabled("REGISTRATION_CAPTCHA_SOLVER_READINESS_ENABLED")) throw new Error("registration_captcha_solver_readiness_disabled");
    return this.inspect(input);
  }

  /** Pure exact-lineage recomputation for a higher authorization boundary. */
  inspect(input: { domain: string; authorityState: AuthorityAwareSiteState; registrationPlan: RegistrationBoundaryPlan; expectedAuthorityHash: string; expectedRegistrationPlanHash: string; expectedCapabilityPolicyRevision: string; expectedReadinessPolicyRevision: string; approval?: CaptchaExecutionApproval }): RegistrationCaptchaSolverReadiness {
    const value = assertInput(input);
    const assessment = this.captcha.inspectEvidence({ domain: value.domain, registrationPlan: value.registrationPlan, siteState: value.authorityState.siteState!, expectedRegistrationPlanHash: value.expectedRegistrationPlanHash, expectedPolicyRevision: value.expectedCapabilityPolicyRevision });
    const challengeEvidence = assessment.evidenceRefs.map((id) => value.authorityState.siteState!.evidenceReferences.find((reference) => reference.id === id)).filter((reference): reference is NonNullable<typeof reference> => Boolean(reference)).map((reference) => ({ id: reference.id, packageHash: reference.packageHash, factHash: reference.factHash, sourceEvidenceHash: reference.sourceEvidenceHash, url: reference.url, formIndex: reference.formIndex, provenance: reference.provenance }));
    if (challengeEvidence.length !== assessment.evidenceRefs.length) throw new Error("registration_captcha_solver_readiness_evidence_binding_invalid");
    const binding = { domain: value.domain, authorityHash: value.expectedAuthorityHash, registrationPlanHash: value.expectedRegistrationPlanHash, snapshotHash: value.registrationPlan.snapshotHash, captchaStatus: assessment.captchaStatus, captchaType: assessment.captchaType, challengeEvidence, providerCapability: assessment.providerCapability ?? null, providerPolicyRevision: assessment.providerPolicyRevision, providerConfigured: assessment.providerConfigured, requiredSolverInputs: assessment.requiredSolverInputs };
    const captchaBindingHash = digest(binding), image = assessment.captchaType === "IMAGE_CAPTCHA", capability = assessment.captchaStatus === "CAPTCHA_CAPABILITY_READY" && image && Boolean(assessment.providerCapability);
    const inputReady = capability && assessment.requiredSolverInputs.length === 1 && assessment.requiredSolverInputs[0] === "imageArtifact";
    const providerReady = inputReady && assessment.providerConfigured && /^(?:CAPMONSTER|CAPGURU|RUCAPTCHA)_IMAGE_TO_TEXT$/u.test(assessment.providerCapability ?? "");
    const approvalReady = validApproval(value.approval, value.domain, value.expectedAuthorityHash, value.expectedRegistrationPlanHash, captchaBindingHash);
    const blocker: RegistrationCaptchaSolverReadiness["blocker"] = !image ? "CAPTCHA_IMAGE_ARTIFACT_CONTRACT_MISSING" : !assessment.providerConfigured ? "CAPTCHA_PROVIDER_NOT_CONFIGURED" : !capability ? "CAPTCHA_PROVIDER_CAPABILITY_MISSING" : !inputReady ? "CAPTCHA_SOLVER_INPUT_NOT_READY" : !providerReady ? "CAPTCHA_PROVIDER_CAPABILITY_MISSING" : !approvalReady ? "CAPTCHA_EXECUTION_APPROVAL_REQUIRED" : undefined;
    const canonical = { schemaVersion: REGISTRATION_CAPTCHA_SOLVER_READINESS_SCHEMA_VERSION, domain: value.domain, authorityHash: value.expectedAuthorityHash, registrationPlanHash: value.expectedRegistrationPlanHash, captchaBindingHash, captchaType: assessment.captchaType, challengeEvidence, provider: { ...(assessment.providerCapability ? { capability: assessment.providerCapability } : {}), configured: assessment.providerConfigured, credentialMetadataAvailable: assessment.providerConfigured, requestContractSupported: providerReady, pollingContractSupported: providerReady, imageResponseFormatSupported: providerReady, policyRevision: assessment.providerPolicyRevision }, inputBinding: { requiredInputs: assessment.requiredSolverInputs, ...(inputReady ? { imageArtifactContract: IMAGE_ARTIFACT_CONTRACT } : {}), proxyRequired: false as const, sameSessionRequired: inputReady, sessionAffinityRequired: inputReady }, executionPolicy: EXECUTION_POLICY, readiness: { captchaCapabilityReady: capability, solverInputContractReady: inputReady, providerReady, executionApprovalReady: approvalReady }, executionAllowed: false as const, ...(blocker ? { blocker } : {}) };
    return freeze({ ...canonical, readinessHash: digest(canonical) });
  }
}

function assertInput(input: Parameters<PlatformRegistrationCaptchaSolverReadinessService["ready"]>[0]) {
  if (!input || !domain(input.domain) || !hash(input.expectedAuthorityHash) || !hash(input.expectedRegistrationPlanHash) || input.expectedCapabilityPolicyRevision !== REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION || input.expectedReadinessPolicyRevision !== REGISTRATION_CAPTCHA_SOLVER_READINESS_POLICY_REVISION || input.authorityState?.domain !== input.domain || input.authorityState.authorityHash !== input.expectedAuthorityHash || input.authorityState.authoritySource?.authorityHash !== input.expectedAuthorityHash || !input.authorityState.siteState || input.registrationPlan?.status !== "DECLARATIVE_ONLY" || input.registrationPlan.domain !== input.domain || input.registrationPlan.authorityStateHash !== input.authorityState.stateHash || input.registrationPlan.planHash !== input.expectedRegistrationPlanHash || input.registrationPlan.snapshotHash !== input.authorityState.siteState.snapshotHash) throw new Error("registration_captcha_solver_readiness_lineage_invalid");
  return { ...input, domain: input.domain.toLowerCase() };
}
function validApproval(value: CaptchaExecutionApproval | undefined, domain: string, authorityHash: string, registrationPlanHash: string, captchaBindingHash: string) { if (!value || value.schemaVersion !== "registration-captcha-execution-approval-v1" || value.domain !== domain || value.authorityHash !== authorityHash || value.registrationPlanHash !== registrationPlanHash || value.captchaBindingHash !== captchaBindingHash || value.approved !== true) return false; const canonical = { schemaVersion: value.schemaVersion, domain, authorityHash, registrationPlanHash, captchaBindingHash, approved: true as const }; return value.approvalHash === digest(canonical); }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
