import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { PlatformRegistrationCaptchaCapabilityBindingService, REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION, type RegistrationCaptchaCapabilityBinding } from "./platform-registration-captcha-capability-binding.service";
import { PlatformRegistrationPreSubmitPreparationService, REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION, type RegistrationPreSubmitPreparationResult } from "./platform-registration-pre-submit-preparation.service";
import { PlatformRegistrationMailReservationService, REGISTRATION_MAIL_RESERVATION_POLICY_REVISION, type RegistrationMailReservationReadiness } from "./platform-registration-mail-reservation.service";
import type { RegistrationBoundaryPlan } from "./platform-registration-boundary-planner.service";
import type { SiteStateSnapshot } from "./platform-site-state-model";

export const REGISTRATION_READINESS_SCHEMA_VERSION = "registration-readiness-v2" as const;
export const REGISTRATION_READINESS_POLICY_REVISION = "registration-readiness-v2" as const;
export const REGISTRATION_READINESS_RESERVATION_PURPOSE_REVISION = "registration-readiness-mail-reservation-v1" as const;

export type RegistrationReadinessResult = {
  schemaVersion: typeof REGISTRATION_READINESS_SCHEMA_VERSION; domain: string;
  authority: { manifestHash: string; authorityHash: string; snapshotHash: string; registrationPlanHash: string };
  preparation: { preparationHash: string; reused: boolean; refreshed: boolean; allocationRecovered: boolean; mailboxBindingHash: string; bindingReady: true; emailReady: true; loginIdentifierReady: true; passwordReady: true };
  captcha: { bindingHash: string; readinessHash: string; status: RegistrationCaptchaCapabilityBinding["captchaStatus"]; type: RegistrationCaptchaCapabilityBinding["captchaType"]; classificationSource: "deterministic" | "unresolved"; providerCapability?: string; providerConfigured: boolean; requiredSolverInputs: string[] };
  mailReservation: RegistrationMailReservationReadiness["reservation"] & { reservationReady: true };
  unresolvedPrerequisites: string[]; executionEligible: false; readinessHash: string;
};

/** Composes short-lived preparation and reservation in one exact-authority process window. */
@Injectable()
export class PlatformRegistrationReadinessOrchestratorService {
  constructor(
    private readonly flags: PlatformFlagsService,
    private readonly preparation: PlatformRegistrationPreSubmitPreparationService,
    private readonly captcha: PlatformRegistrationCaptchaCapabilityBindingService,
    private readonly reservations: PlatformRegistrationMailReservationService
  ) {}

  async ready(input: ReadinessInput): Promise<RegistrationReadinessResult> {
    const value = assertInput(input);
    if (!this.flags.enabled("REGISTRATION_READINESS_ENABLED")) throw new Error("registration_readiness_disabled");
    const current = await this.currentPreparation(value);
    const captcha = this.captcha.bind({ domain: value.domain, registrationPlan: value.registrationPlan, preparation: current.preparation, siteState: value.siteState, expectedRegistrationPlanHash: value.expectedRegistrationPlanHash, expectedPreparationHash: current.preparation.preparationHash, expectedPolicyRevision: value.expectedCaptchaCapabilityPolicyRevision });
    const reservation = await this.reservations.reserve({
      domain: value.domain,
      manifestHash: value.manifestHash,
      authorityHash: value.authorityHash,
      snapshotHash: value.siteState.snapshotHash,
      registrationPlan: value.registrationPlan,
      expectedRegistrationPlanHash: value.expectedRegistrationPlanHash,
      expectedReservationPolicyRevision: REGISTRATION_MAIL_RESERVATION_POLICY_REVISION,
      executionOperationId: executionOperationId(value),
      purposeRevision: REGISTRATION_READINESS_RESERVATION_PURPOSE_REVISION,
      asOf: value.asOf,
      preparation: current.preparation
    });
    const captchaUnresolved = captcha.captchaStatus === "CAPTCHA_CAPABILITY_READY" || captcha.captchaStatus === "CAPTCHA_NOT_PRESENT" ? [] : [captcha.captchaStatus];
    const canonical = {
      schemaVersion: REGISTRATION_READINESS_SCHEMA_VERSION,
      domain: value.domain,
      authority: { manifestHash: value.manifestHash, authorityHash: value.authorityHash, snapshotHash: value.siteState.snapshotHash, registrationPlanHash: value.expectedRegistrationPlanHash },
      preparation: { preparationHash: current.preparation.preparationHash, reused: current.reused, refreshed: current.refreshed, allocationRecovered: current.preparation.allocation.recoveredDuringRun, mailboxBindingHash: current.preparation.binding.bindingHash, bindingReady: true as const, emailReady: true as const, loginIdentifierReady: true as const, passwordReady: true as const },
      captcha: { bindingHash: captcha.bindingHash, readinessHash: captcha.bindingHash, status: captcha.captchaStatus, type: captcha.captchaType, classificationSource: captcha.captchaType === "CAPTCHA_PRESENT_TYPE_UNRESOLVED" ? "unresolved" as const : "deterministic" as const, ...(captcha.providerCapability ? { providerCapability: captcha.providerCapability } : {}), providerConfigured: captcha.providerConfigured, requiredSolverInputs: captcha.requiredSolverInputs },
      mailReservation: { ...reservation.reservation, reservationReady: true as const },
      unresolvedPrerequisites: [...captchaUnresolved, "REGISTRATION_APPROVAL_REQUIRED"],
      executionEligible: false as const
    };
    return freeze({ ...canonical, readinessHash: digest(canonical) });
  }

  private async currentPreparation(value: ReturnType<typeof assertInput>) {
    try { return { preparation: await this.preparation.inspect(value), reused: true, refreshed: false }; }
    catch (error) {
      if (!refreshable(error)) throw error;
      return { preparation: await this.preparation.prepare(value), reused: false, refreshed: true };
    }
  }
}

type ReadinessInput = {
  domain: string; manifestHash: string; authorityHash: string; registrationPlan: RegistrationBoundaryPlan; siteState: SiteStateSnapshot;
  expectedRegistrationPlanHash: string; expectedPreparationPolicyRevision: string; expectedCaptchaCapabilityPolicyRevision: string; expectedReadinessPolicyRevision: string; asOf: string;
};
function assertInput(input: ReadinessInput) {
  if (!input || !domain(input.domain) || ![input.manifestHash, input.authorityHash, input.expectedRegistrationPlanHash].every(hash) || input.expectedPreparationPolicyRevision !== REGISTRATION_PRE_SUBMIT_PREPARATION_POLICY_REVISION || input.expectedCaptchaCapabilityPolicyRevision !== REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION || input.expectedReadinessPolicyRevision !== REGISTRATION_READINESS_POLICY_REVISION || Number.isNaN(Date.parse(input.asOf)) || input.registrationPlan?.status !== "DECLARATIVE_ONLY" || input.registrationPlan.domain !== input.domain || input.registrationPlan.planHash !== input.expectedRegistrationPlanHash || input.siteState?.source.domain !== input.domain || input.siteState.snapshotHash !== input.registrationPlan.snapshotHash) throw new Error("registration_readiness_input_invalid");
  return { ...input, domain: input.domain.toLowerCase() };
}
function executionOperationId(value: ReturnType<typeof assertInput>) {
  return digest({ schemaVersion: REGISTRATION_READINESS_SCHEMA_VERSION, purposeRevision: REGISTRATION_READINESS_RESERVATION_PURPOSE_REVISION, domain: value.domain, manifestHash: value.manifestHash, authorityHash: value.authorityHash, snapshotHash: value.siteState.snapshotHash, registrationPlanHash: value.expectedRegistrationPlanHash, preparationPolicyRevision: value.expectedPreparationPolicyRevision, captchaPolicyRevision: value.expectedCaptchaCapabilityPolicyRevision, readinessPolicyRevision: value.expectedReadinessPolicyRevision });
}
function refreshable(error: unknown) { return error instanceof Error && ["registration_pre_submit_preparation_expired", "registration_pre_submit_preparation_recovery_lineage_missing", "registration_pre_submit_preparation_secret_unavailable"].includes(error.message); }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value); }
function hash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
