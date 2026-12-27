import { isDeepStrictEqual } from "node:util";
import { resolveAuthenticatedPlacementCanary } from "./authenticated-placement-canary";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { deriveScenarioFingerprint } from "./scenario-recipe-learner";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";
import { canonicalEngineId } from "./engine-adapter-registry";
import {
  hasExactRegistrationCaptchaSolver,
  isExactLocalDeterministicRegistrationCaptcha
} from "./local-deterministic-registration-captcha";

export type SiteCandidateAdmissionStage =
  | "read_only_preflight"
  | "registration_probe"
  | "authenticated_mapping"
  | "placement_canary";

export interface CandidateAdmissionMetadataInput {
  siteUrl: string;
  scenarioSchema?: unknown;
  discoveryEngine?: string | null;
  siteRequiresCaptcha?: boolean;
}

export function siteCandidateAdmissionMetadataChanged(currentInput: unknown, refreshedInput: unknown) {
  const current = record(currentInput);
  const refreshed = record(refreshedInput);
  return !isDeepStrictEqual(current?.admission ?? null, refreshed?.admission ?? null);
}

/**
 * Persist the deterministic routing identity that used to be recomputed only
 * inside previews. This is diagnostic/admission metadata, never permission to
 * mutate a site. A production write still has to compile an exact
 * authenticated canary and pass the site permission guard at queue time.
 */
export function withSiteCandidateAdmissionMetadata(
  analysisInput: unknown,
  input: CandidateAdmissionMetadataInput
) {
  const analysis = record(analysisInput) ?? {};
  const scenarioSchema = input.scenarioSchema ?? analysis.scenarioSchema ?? analysis.draftSchema;
  const fingerprint = deriveScenarioFingerprint({
    siteUrl: input.siteUrl,
    exampleUrls: candidateExampleUrls(analysis, scenarioSchema),
    analysis: withoutAdmissionMetadata(analysis),
    scenarioSchema
  });
  const registrationProbe = record(analysis.registrationProbe);
  const compiledRegistration = buildRegistrationProbeSchemaFromAnalysis(analysis);
  const registrationAdapter = stringValue(registrationProbe?.registrationAdapter)
    ?? stringValue(record(scenarioSchema)?.registrationAdapter)
    ?? stringValue(record(compiledRegistration)?.registrationAdapter);
  const gateWithoutCaptcha = getSiteCandidateRegistrationGate(analysis, {
    allowCaptcha: false,
    passwordOptional: isPasswordOptionalAdapter(registrationAdapter)
  });
  const gateWithCaptcha = getSiteCandidateRegistrationGate(analysis, {
    allowCaptcha: true,
    passwordOptional: isPasswordOptionalAdapter(registrationAdapter)
  });
  const requiresCaptcha = registrationProbeRequiresCaptcha({
    analysis,
    site: { requiresCaptcha: input.siteRequiresCaptcha === true }
  });
  const registrationSchemaReady = Boolean(compiledRegistration);
  const captchaSolverReady = hasExactRegistrationCaptchaSolver(compiledRegistration);
  const localDeterministicCaptcha = isExactLocalDeterministicRegistrationCaptcha(compiledRegistration);
  const readyWithoutCaptcha = registrationSchemaReady && (
    localDeterministicCaptcha || (!requiresCaptcha && gateWithoutCaptcha.canQueue)
  );
  const reasonsWithCaptcha = localDeterministicCaptcha ? [] : [
    ...gateWithCaptcha.reasons,
    ...(requiresCaptcha && registrationSchemaReady && !captchaSolverReady
      ? ["registration_stage:captcha_solver_missing"]
      : [])
  ];
  const readyWithCaptcha = registrationSchemaReady && requiresCaptcha && captchaSolverReady &&
    (localDeterministicCaptcha || reasonsWithCaptcha.length === 0);
  const exactCanary = resolveAuthenticatedPlacementCanary({
    analysis,
    draftSchema: scenarioSchema,
    siteUrl: input.siteUrl
  });
  const stage = admissionStage(analysis, readyWithoutCaptcha || readyWithCaptcha, registrationSchemaReady, Boolean(exactCanary));
  const existingAdmission = record(analysis.admission);
  const persistedDiscoveryEngine = existingAdmission?.engineSource === "discovery"
    ? stringValue(existingAdmission.engine)
    : null;
  const discoveryEngine = normalizedEngine(input.discoveryEngine) ?? normalizedEngine(persistedDiscoveryEngine);
  const engine = discoveryEngine ?? engineFromFingerprint(fingerprint);

  return {
    ...analysis,
    admission: {
      version: 1,
      engine,
      engineSource: discoveryEngine ? "discovery" : "scenario_fingerprint",
      fingerprint,
      registrationAdapter: registrationAdapter ?? null,
      stage,
      registration: {
        ready: readyWithoutCaptcha,
        readyWithoutCaptcha,
        readyWithCaptcha,
        requiresCaptcha,
        reasons: localDeterministicCaptcha ? [] : gateWithoutCaptcha.reasons,
        reasonsWithCaptcha
      },
      authenticatedPlacement: {
        exactMappingReady: Boolean(exactCanary),
        canaryMode: exactCanary?.canaryMode ?? null,
        permissionRequiredAtQueue: true
      }
    }
  };
}

function admissionStage(
  analysis: Record<string, unknown>,
  registrationGateReady: boolean,
  registrationSchemaReady: boolean,
  exactCanaryReady: boolean
): SiteCandidateAdmissionStage {
  if (record(analysis.registrationProbe)?.status === "registered") {
    return exactCanaryReady ? "placement_canary" : "authenticated_mapping";
  }
  return registrationGateReady && registrationSchemaReady ? "registration_probe" : "read_only_preflight";
}

function candidateExampleUrls(analysis: Record<string, unknown>, scenarioSchema: unknown) {
  const registrationMap = record(analysis.registrationMap);
  const workbookEvidence = record(analysis.workbookInstructionEvidence);
  const schema = record(scenarioSchema);
  return [...new Set([
    ...stringArray(schema?.workbookExampleUrls),
    ...stringArray(schema?.noLegacyTemplateWorkbookExampleUrls),
    ...stringArray(workbookEvidence?.publicUrlExamples),
    ...array(registrationMap?.discoveredEntryLinks)
      .map(record)
      .map((entry) => stringValue(entry?.url))
      .filter((value): value is string => Boolean(value))
  ])].slice(0, 5);
}

function engineFromFingerprint(fingerprint: string) {
  const platform = fingerprint.split(":", 1)[0];
  return platform.startsWith("generic@") ? "generic" : platform;
}

function normalizedEngine(input: string | null | undefined) {
  return canonicalEngineId(input);
}

function isPasswordOptionalAdapter(adapter: string | null | undefined) {
  return [
    "catalogportala_email_activation_mapping_v1",
    "catalogportala_account_setup_v2",
    "catalogportala_exact_login_resume_v3",
    "punbbforuma_punbb_activation_mapping_v1",
    "wordpress_standard_password_reset_v1"
  ].includes(adapter ?? "");
}

function withoutAdmissionMetadata(input: Record<string, unknown>) {
  const copy = { ...input };
  delete copy.admission;
  return copy;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringArray(input: unknown): string[] {
  return array(input).filter((value): value is string => typeof value === "string");
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
