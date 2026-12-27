import { resolveAuthenticatedPlacementCanary } from "./authenticated-placement-canary";
import { buildAuthenticatedMappingProbeSchema } from "./authenticated-mapping-probe";
import { authenticatedMappingPageRejection } from "./authenticated-placement-map";
import {
  authenticatedPlacementFailedNonStrictEvidence,
  readAuthenticatedPlacementCanaryMode
} from "./authenticated-placement-status";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import {
  siteCandidateAdmissionMetadataChanged,
  withSiteCandidateAdmissionMetadata
} from "./site-candidate-admission-metadata";
import { siteMutationPermissionFailure } from "./site-mutation-permission";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { exactForumPublicProfileGate } from "./forum-public-profile-preflight";
import { readPlacementSuccessPolicy } from "./placement-success-policy";

export type StagedAdmissionAction =
  | "refresh_metadata"
  | "read_only_preflight"
  | "registration_probe"
  | "captcha_registration_probe"
  | "captcha_registration_ready"
  | "authenticated_mapping"
  | "placement_canary"
  | "placement_canary_ready"
  | "in_flight"
  | "complete"
  | "blocked";

export interface StagedAdmissionCandidatePlan {
  candidateId: string;
  domain: string;
  action: StagedAdmissionAction;
  reason: string;
  refreshedAnalysis: Record<string, unknown>;
  canMutateExternalSite: boolean;
  exactCanaryReady: boolean;
  captchaRegistrationReady: boolean;
}

export interface StagedAdmissionPlanningCandidate {
  id: string;
  domain: string;
  url: string;
  analysis: unknown;
  draftSchema: unknown;
  queuedTests: number;
  manualReviewTests?: number;
  testStatus?: string;
  site: {
    url: string;
    status: string;
    requiresCaptcha?: boolean;
    permissionSource?: string | null;
  } | null;
  scenario: {
    schema: unknown;
    lastSmokeJobId?: string | null;
    lastSmokeStatus?: string | null;
    lastSmokeMessage?: string | null;
    publicLinkClass?: string | null;
  } | null;
  activeJobKinds?: ReadonlySet<"registration" | "mapping" | "placement">;
}

export interface StagedAdmissionBudget {
  metadata: number;
  preflight: number;
  registrations: number;
  captchaRegistrations: number;
  mappings: number;
  placementCanaries: number;
  queuedJobs: number;
}

export function allocateStagedAdmissionBudget(
  plans: StagedAdmissionCandidatePlan[],
  budget: StagedAdmissionBudget
) {
  const remaining = { ...budget };
  const selected: StagedAdmissionCandidatePlan[] = [];
  const deferred: Array<StagedAdmissionCandidatePlan & { deferredReason: string }> = [];
  for (const plan of plans) {
    const key = budgetKey(plan.action);
    if (!key) continue;
    const consumesJob = ["registration_probe", "captcha_registration_probe", "authenticated_mapping", "placement_canary"].includes(plan.action);
    if (remaining[key] <= 0 || (consumesJob && remaining.queuedJobs <= 0)) {
      deferred.push({ ...plan, deferredReason: consumesJob && remaining.queuedJobs <= 0 ? "queued job budget exhausted" : `${key} budget exhausted` });
      continue;
    }
    remaining[key] -= 1;
    if (consumesJob) remaining.queuedJobs -= 1;
    selected.push(plan);
  }
  return { selected, deferred, remaining };
}

/**
 * A blocked or in-flight row must not permanently hide later actionable
 * domains. The previous coordinator sliced the database result before
 * planning, so the same first 25 blocked candidates could starve a pool of
 * more than 1,500 sites forever.
 */
export function selectStagedAdmissionWindow(
  plans: StagedAdmissionCandidatePlan[],
  limit: number
) {
  const actionable = plans
    .map((plan, index) => ({ plan, index }))
    .filter(({ plan }) => budgetKey(plan.action) !== null)
    .sort((left, right) =>
      stagedAdmissionActionPriority(left.plan.action) - stagedAdmissionActionPriority(right.plan.action) ||
      left.index - right.index
    )
    .map(({ plan }) => plan);
  const diagnostic = plans.filter((plan) => budgetKey(plan.action) === null);
  return [...actionable, ...diagnostic].slice(0, limit);
}

/**
 * Finish candidates that are closest to independently verified public-link
 * evidence before spending the bounded window on new read-only discovery.
 * Ordering remains stable inside each action, so the oldest candidate of the
 * same kind still advances first.
 */
function stagedAdmissionActionPriority(action: StagedAdmissionAction) {
  if (action === "placement_canary") return 0;
  if (action === "authenticated_mapping") return 1;
  if (action === "captcha_registration_probe") return 2;
  if (action === "registration_probe") return 3;
  if (action === "refresh_metadata") return 4;
  if (action === "read_only_preflight") return 5;
  return 6;
}

export function planStagedAdmissionCandidate(
  candidate: StagedAdmissionPlanningCandidate,
  options: { allowPlacementWrites: boolean; allowCaptcha?: boolean }
): StagedAdmissionCandidatePlan {
  const refreshedAnalysis = withSiteCandidateAdmissionMetadata(candidate.analysis, {
    siteUrl: candidate.url,
    scenarioSchema: candidate.scenario?.schema ?? candidate.draftSchema,
    siteRequiresCaptcha: candidate.site?.requiresCaptcha === true
  });
  const base = basePlan(candidate, refreshedAnalysis);
  if (!candidate.site) return blocked(base, "Candidate has no linked site");
  if (siteCandidateAdmissionMetadataChanged(candidate.analysis, refreshedAnalysis)) {
    return { ...base, action: "refresh_metadata", reason: "Admission metadata is missing or stale" };
  }

  const inFlight = candidate.activeJobKinds;
  if (inFlight?.size) {
    return { ...base, action: "in_flight", reason: `Existing staged job: ${[...inFlight].sort().join(",")}` };
  }

  const analysis = record(candidate.analysis) ?? {};
  const registrationProbe = record(analysis.registrationProbe);
  const authenticatedMapping = record(analysis.authenticatedMapping);
  const authenticatedPlacementMap = record(analysis.authenticatedPlacementMap);
  const rejectedMappedPage = authenticatedMapping?.status === "mapped"
    ? authenticatedMappingPageRejection(authenticatedMapping)
      ?? authenticatedMappingPageRejection(authenticatedPlacementMap)
    : null;
  const exactCanary = rejectedMappedPage
    ? null
    : resolveAuthenticatedPlacementCanary({
        analysis,
        draftSchema: candidate.draftSchema ?? candidate.scenario?.schema,
        siteUrl: candidate.site.url
      });
  const permissionFailure = siteMutationPermissionFailure(candidate.site);
  const permitted = !permissionFailure;

  if (candidate.site.status === "active") {
    return { ...base, action: "complete", reason: "Site is already active", canMutateExternalSite: permitted, exactCanaryReady: Boolean(exactCanary) };
  }

  if (exactCanary) {
    if (!candidate.scenario) {
      return blocked({ ...base, exactCanaryReady: true }, "Exact placement canary requires a bound scenario");
    }
    if (["awaiting_verification", "verifying"].includes(candidate.scenario?.lastSmokeStatus ?? "")) {
      return { ...base, action: "in_flight", reason: "Authenticated placement is awaiting delayed public verification", canMutateExternalSite: permitted, exactCanaryReady: true };
    }
    const previousCanaryMode = readAuthenticatedPlacementCanaryMode(candidate.scenario.schema);
    const previousSurfaceFailure = authenticatedPlacementFailedNonStrictEvidence({
      ...candidate.scenario,
      lastSmokeJobId: candidate.scenario.lastSmokeJobId ?? null,
      lastSmokeStatus: candidate.scenario.lastSmokeStatus ?? null
    });
    const hasProvenDifferentPublicSurface =
      previousSurfaceFailure?.classification === "public_target_link_missing" &&
      previousCanaryMode !== exactCanary.canaryMode;
    if (
      candidate.testStatus === "manual_review" &&
      (candidate.manualReviewTests ?? 0) > 0 &&
      !hasProvenDifferentPublicSurface
    ) {
      return blocked({ ...base, exactCanaryReady: true }, "Previous authenticated placement canary failed; a different proven surface or adapter repair is required");
    }
    if (candidate.queuedTests > 0) {
      return { ...base, action: "in_flight", reason: "Candidate already has a queued placement test", canMutateExternalSite: permitted, exactCanaryReady: true };
    }
    if (!permitted) return blocked({ ...base, exactCanaryReady: true }, permissionFailure!);
    return {
      ...base,
      action: options.allowPlacementWrites ? "placement_canary" : "placement_canary_ready",
      reason: options.allowPlacementWrites
        ? "Exact authenticated mapping and explicit site permission are ready"
        : "Exact authenticated mapping is ready; placement write requires explicit coordinator opt-in",
      canMutateExternalSite: true,
      exactCanaryReady: true
    };
  }

  if (registrationProbe?.status === "registered") {
    if (authenticatedMapping?.status === "queued" || authenticatedMapping?.status === "retrying") {
      return { ...base, action: "in_flight", reason: "Authenticated mapping is already queued" };
    }
    if (authenticatedMapping?.status === "mapped") {
      if (rejectedMappedPage && buildAuthenticatedMappingProbeSchema(analysis)) {
        return {
          ...base,
          action: "authenticated_mapping",
          reason: "Login or registration page was stored as authenticated mapping evidence; one bounded read-only repair pass is ready"
        };
      }
      if (integer(authenticatedMapping.discoveryVersion) < 2 && buildAuthenticatedMappingProbeSchema(analysis)) {
        return {
          ...base,
          action: "authenticated_mapping",
          reason: "Legacy mapping is ready for one bounded read-only profile-editor discovery pass"
        };
      }
      return blocked(base, "Authenticated mapping completed but no exact canary could be compiled; operator adapter repair is required");
    }
    if (authenticatedMapping?.status === "failed" && integer(authenticatedMapping.automatedRetryCount) >= 1) {
      return blocked(base, "Authenticated mapping automatic retry was exhausted; adapter repair is required");
    }
    if (buildAuthenticatedMappingProbeSchema(analysis)) {
      return {
        ...base,
        action: "authenticated_mapping",
        reason: authenticatedMapping?.status === "failed"
          ? "Failed authenticated mapping is ready for one bounded automatic retry"
          : "Registered account is ready for read-only authenticated mapping"
      };
    }
    return blocked(base, "Registered account has no deterministic authenticated mapping route");
  }

  if (["queued", "retrying"].includes(String(registrationProbe?.status ?? ""))) {
    return { ...base, action: "in_flight", reason: "Registration probe is already queued" };
  }
  if (registrationProbe?.status === "failed") {
    if (integer(registrationProbe.automatedRetryCount) >= 1) {
      return blocked(base, "Registration automatic retry was exhausted; adapter repair is required");
    }
    const failureReason = String(registrationProbe.reason ?? "");
    const captchaFailure = registrationProbe.errorType === "captcha" || /captcha/i.test(failureReason);
    const confirmationResume = /email (?:confirmation|activation)|confirmation link/i.test(failureReason);
    const recoverySchema = buildRegistrationProbeSchemaFromAnalysis(analysis);
    if (!recoverySchema) {
      return blocked(base, "Failed registration requires an explicit retry workflow");
    }
    const captchaRecovery = captchaFailure || candidate.site.requiresCaptcha === true;
    const preflight = readFreshLearningPreflight(analysis);
    const preflightReady = Boolean(
      preflight && (
        ["viable", "individual_scenario_required"].includes(preflight.status) ||
        (captchaRecovery && preflight.status === "terminal_blocked" && preflight.reason === "CAPTCHA deferred by deterministic non-CAPTCHA policy")
      )
    );
    const recoveryGate = getSiteCandidateRegistrationGate(analysis, {
      allowCaptcha: captchaRecovery,
      passwordOptional: isPasswordOptionalRecoveryAdapter(record(recoverySchema)?.registrationAdapter)
    });
    if (!preflightReady || !recoveryGate.canQueue) {
      return blocked(base, "Failed registration has no currently executable bounded recovery schema");
    }
    if (!permitted) return blocked(base, permissionFailure!);
    if (captchaRecovery) {
      const captchaBase = { ...base, captchaRegistrationReady: true, canMutateExternalSite: true };
      return {
        ...captchaBase,
        action: options.allowCaptcha ? "captcha_registration_probe" : "captcha_registration_ready",
        reason: options.allowCaptcha
          ? "Failed CAPTCHA registration is ready for one paid-provider recovery attempt"
          : "Failed CAPTCHA registration is recoverable; paid CAPTCHA requires explicit coordinator opt-in"
      };
    }
    return {
      ...base,
      action: "registration_probe",
      reason: confirmationResume
        ? "Email-confirmation registration is ready for one bounded resume attempt"
        : "Failed registration has a compiled login-only or family-specific bounded recovery",
      canMutateExternalSite: true
    };
  }

  const publicProfileGate = exactForumPublicProfileGate(analysis, undefined, {
    allowPersistedOnly: readPlacementSuccessPolicy() === "persisted"
  });
  if (publicProfileGate.needsPreflight) {
    return {
      ...base,
      action: "read_only_preflight",
      reason: publicProfileGate.reason ?? "Fresh anonymous public-profile preflight is required"
    };
  }
  if (!publicProfileGate.ready) {
    return blocked(base, `Read-only public-profile preflight blocks registration: ${publicProfileGate.reason}`);
  }

  const preflight = readFreshLearningPreflight(analysis);
  if (!preflight) {
    return { ...base, action: "read_only_preflight", reason: "Fresh bounded read-only preflight is required" };
  }
  const captchaDeferred = preflight.status === "terminal_blocked" &&
    preflight.reason === "CAPTCHA deferred by deterministic non-CAPTCHA policy";
  if (!["viable", "individual_scenario_required"].includes(preflight.status) && !captchaDeferred) {
    return blocked(base, `Read-only preflight blocks registration: ${preflight.reason}`);
  }

  const admission = record(analysis.admission);
  const registration = record(admission?.registration);
  const readyWithoutCaptcha = registration?.readyWithoutCaptcha === true || registration?.ready === true;
  const readyWithCaptcha = registration?.readyWithCaptcha === true;
  if (readyWithoutCaptcha) {
    if (!permitted) return blocked(base, permissionFailure!);
    const adapter = currentRegistrationAdapter(analysis);
    if (isGenericRegistrationAdapter(adapter)) {
      return blocked(base, "Generic exact registration requires a family-specific adapter before staged registration");
    }
    return {
      ...base,
      action: "registration_probe",
      reason: "Exact registration schema and explicit site permission are ready",
      canMutateExternalSite: true
    };
  }
  if (readyWithCaptcha) {
    const captchaBase = { ...base, captchaRegistrationReady: true };
    if (!permitted) return blocked(captchaBase, permissionFailure!);
    const adapter = currentRegistrationAdapter(analysis);
    if (isGenericRegistrationAdapter(adapter)) {
      return blocked(captchaBase, "Generic exact CAPTCHA registration requires a family-specific adapter before staged registration");
    }
    return {
      ...captchaBase,
      action: options.allowCaptcha ? "captcha_registration_probe" : "captcha_registration_ready",
      reason: options.allowCaptcha
        ? "Exact CAPTCHA registration schema, paid-provider opt-in, and explicit site permission are ready"
        : "Exact CAPTCHA registration is ready; paid CAPTCHA requires explicit coordinator opt-in",
      canMutateExternalSite: true
    };
  }
  return blocked(base, stringArray(registration?.reasons).join(", ") || "Candidate is not ready for a deterministic registration probe");
}

function basePlan(candidate: StagedAdmissionPlanningCandidate, refreshedAnalysis: Record<string, unknown>): StagedAdmissionCandidatePlan {
  return {
    candidateId: candidate.id,
    domain: candidate.domain,
    action: "blocked",
    reason: "",
    refreshedAnalysis,
    canMutateExternalSite: false,
    exactCanaryReady: false,
    captchaRegistrationReady: false
  };
}

function blocked(base: StagedAdmissionCandidatePlan, reason: string): StagedAdmissionCandidatePlan {
  return { ...base, action: "blocked", reason };
}

function budgetKey(action: StagedAdmissionAction): keyof Omit<StagedAdmissionBudget, "queuedJobs"> | null {
  if (action === "refresh_metadata") return "metadata";
  if (action === "read_only_preflight") return "preflight";
  if (action === "registration_probe") return "registrations";
  if (action === "captcha_registration_probe") return "captchaRegistrations";
  if (action === "authenticated_mapping") return "mappings";
  if (action === "placement_canary") return "placementCanaries";
  return null;
}

function stringArray(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string") : [];
}

function integer(input: unknown) {
  return typeof input === "number" && Number.isInteger(input) && input >= 0 ? input : 0;
}

function isPasswordOptionalRecoveryAdapter(input: unknown) {
  return [
    "catalogportala_email_activation_mapping_v1",
    "catalogportala_account_setup_v2",
    "catalogportala_exact_login_resume_v3",
    "punbbforuma_punbb_activation_mapping_v1"
  ].includes(String(input ?? ""));
}

function currentRegistrationAdapter(analysis: Record<string, unknown>) {
  const compiled = record(buildRegistrationProbeSchemaFromAnalysis(analysis));
  const admission = record(analysis.admission);
  const registrationProbe = record(analysis.registrationProbe);
  return stringValue(compiled?.registrationAdapter) ??
    stringValue(registrationProbe?.registrationAdapter) ??
    stringValue(admission?.registrationAdapter);
}

function isGenericRegistrationAdapter(adapter: string | null) {
  return adapter === "generic_exact_registration_v1" || adapter?.startsWith("generic_") === true;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
