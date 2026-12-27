import { createHash } from "crypto";
import {
  isSortableBoardActivationResendHiddenMarkerRetry,
  isNodebbPreSubmitMarkerRetry
} from "./registration-probe";
import { validateScenarioSchema } from "./site-scenario-schema";

type JsonRecord = Record<string, unknown>;

export type RegistrationRecipeRecoverySource =
  | "current_verified_candidate_analysis"
  | "latest_compatible_failed_registration_job"
  | "latest_successful_preparation_snapshot"
  | "persisted_exact_registration_contract"
  | "compatible_previous_registration_job_schema";

export type RegistrationRecipeResumeMode =
  | "post_registration_auth_check"
  | "email_verification_resume"
  | "exact_login_resume"
  | "full_registration_retry";

export interface RegistrationRecipeSnapshot {
  recipeVersion: 1;
  recipeKind: string;
  contractRevision: string;
  registrationUrl: string | null;
  exactSelectors: string[];
  stepSequence: string[];
  captchaPlan: {
    required: boolean;
    actions: string[];
  };
  consentPlan: {
    selectors: string[];
  };
  observationTimestamp: string;
  source: RegistrationRecipeRecoverySource;
  sourceAnalysisJobId?: string | null;
  resumeMode: RegistrationRecipeResumeMode;
  fingerprint: string;
  schema?: unknown;
}

export interface RegistrationRecipeRecoveryCandidate {
  id: string;
  siteId?: string | null;
  analysis: unknown;
  scenario?: { schema?: unknown | null } | null;
}

export interface RegistrationRecipeRecoveryJob {
  id: string;
  siteId: string;
  selectionReason?: string | null;
  status?: string | null;
  createdAt?: Date | string | null;
  finishedAt?: Date | string | null;
  scenario?: { id: string; schema?: unknown | null } | null;
}

export interface RegistrationRecipeRecoveryResult {
  canQueue: boolean;
  schema: JsonRecord | null;
  source: RegistrationRecipeRecoverySource | null;
  fingerprint: string | null;
  resumeMode: RegistrationRecipeResumeMode | null;
  plannedSteps: string[];
  snapshot: RegistrationRecipeSnapshot | null;
  blockerCode?: "registration_recipe_missing" | "registration_recipe_incompatible" | "registration_recipe_stale";
  blockerDetails?: string;
}

export function recoverGenericRegistrationRecipeForRetry(input: {
  candidate: RegistrationRecipeRecoveryCandidate;
  currentSchema: unknown;
  previousJobs: RegistrationRecipeRecoveryJob[];
  now?: Date;
  maxAgeDays?: number;
}): RegistrationRecipeRecoveryResult {
  const now = input.now ?? new Date();
  const candidateAnalysis = record(input.candidate.analysis);
  const previousProbe = record(candidateAnalysis?.registrationProbe);
  if (previousProbe?.registrationAdapter === "nodebb_standard_registration_v1") {
    if (!isNodebbPreSubmitMarkerRetry(candidateAnalysis, previousProbe)) {
      return incompatible(
        "registration_recipe_incompatible",
        "NodeBB registration is one-shot except for the exact first pre-submit marker timeout."
      );
    }
    const exactCurrent = record(input.currentSchema);
    const exactCurrentIssues = validateScenarioSchema(exactCurrent);
    if (
      !exactCurrent ||
      exactCurrent.registrationAdapter !== "nodebb_standard_registration_v1" ||
      exactCurrentIssues.length > 0
    ) {
      return incompatible(
        "registration_recipe_incompatible",
        "The exact current NodeBB registration recipe is missing or unsafe; historical fallback is forbidden."
      );
    }
    return success(exactCurrent, "current_verified_candidate_analysis", null, "full_registration_retry", now);
  }
  const previousSortableBoardAdapter = stringValue(previousProbe?.registrationAdapter);
  if ([
    "phpbb3_sortable_board_sortable_captcha_v1",
    "phpbb3_sortable_board_activation_resume_v2",
    "phpbb3_sortable_board_activation_resend_v3"
  ].includes(previousSortableBoardAdapter ?? "")) {
    const expectedAdapter = previousSortableBoardAdapter === "phpbb3_sortable_board_sortable_captcha_v1"
      ? "phpbb3_sortable_board_activation_resume_v2"
      : previousSortableBoardAdapter === "phpbb3_sortable_board_activation_resume_v2"
      ? "phpbb3_sortable_board_activation_resend_v3"
      : isSortableBoardActivationResendHiddenMarkerRetry(previousProbe)
      ? "phpbb3_sortable_board_activation_resend_v3"
      : null;
    if (!expectedAdapter) {
      return incompatible(
        "registration_recipe_incompatible",
        "SortableBoard activation resend is one-shot; another automated recovery is forbidden."
      );
    }
    const exactCurrent = record(input.currentSchema);
    const exactCurrentIssues = validateScenarioSchema(exactCurrent);
    if (!exactCurrent || exactCurrent.registrationAdapter !== expectedAdapter || exactCurrentIssues.length > 0) {
      return incompatible(
        "registration_recipe_incompatible",
        "The exact current SortableBoard activation recovery recipe is missing or unsafe; historical fallback is forbidden."
      );
    }
    return success(exactCurrent, "current_verified_candidate_analysis", null, "email_verification_resume", now);
  }
  const failedGenericResume = previousProbe?.status === "failed" &&
    previousProbe.registrationAdapter === "generic_fresh_login_resume_v1";
  const current = record(input.currentSchema);
  if (current && (!failedGenericResume || isResumeOnlySchema(current))) {
    const normalized = normalizeRecoveredResumeSchema(current, registrationUrlFromAnalysis(input.candidate.analysis));
    if (normalized.schema && normalized.compatible) {
      return success(normalized.schema, "current_verified_candidate_analysis", null, normalized.resumeMode, now);
    }
  }

  const sitePreparation = record(record(input.candidate.analysis)?.sitePreparation);
  const registration = record(sitePreparation?.registration);
  const snapshotSchema = schemaFromSnapshot(record(registration?.recipeSnapshot)) ??
    schemaFromSnapshot(record(previousProbe?.recipeSnapshot));
  if (snapshotSchema) {
    const normalized = normalizeRecoveredResumeSchema(snapshotSchema, registrationUrlFromAnalysis(input.candidate.analysis));
    if (normalized.schema && normalized.compatible) {
      return success(normalized.schema, "latest_successful_preparation_snapshot", null, normalized.resumeMode, now);
    }
  }

  const currentRegistrationUrl = registrationUrlFromAnalysis(input.candidate.analysis);
  const sortedJobs = [...input.previousJobs].sort((left, right) => timestamp(right.finishedAt ?? right.createdAt) - timestamp(left.finishedAt ?? left.createdAt));
  let lastFailure: RegistrationRecipeRecoveryResult | null = null;
  for (const job of sortedJobs) {
    const compatible = compatibleRegistrationJob(input.candidate, job, now, input.maxAgeDays ?? 30);
    if (!compatible.canQueue) {
      lastFailure = compatible;
      continue;
    }
    const sourceSchema = record(job.scenario?.schema);
    const normalized = normalizeRecoveredResumeSchema(sourceSchema, currentRegistrationUrl);
    if (!normalized.schema) {
      lastFailure = {
        canQueue: false,
        schema: null,
        source: "compatible_previous_registration_job_schema",
        fingerprint: null,
        resumeMode: null,
        plannedSteps: [],
        snapshot: null,
        blockerCode: "registration_recipe_incompatible",
        blockerDetails: normalized.reason ?? "Previous registration job schema cannot be converted to a safe resume recipe."
      };
      continue;
    }
    if (!normalized.compatible) {
      lastFailure = {
        canQueue: false,
        schema: null,
        source: "compatible_previous_registration_job_schema",
        fingerprint: null,
        resumeMode: null,
        plannedSteps: [],
        snapshot: null,
        blockerCode: "registration_recipe_incompatible",
        blockerDetails: normalized.reason ?? "Previous registration recipe is not compatible with the current candidate."
      };
      continue;
    }
    return success(normalized.schema, job.status === "failed" || job.status === "manual_review"
      ? "latest_compatible_failed_registration_job"
      : "compatible_previous_registration_job_schema", job.id, normalized.resumeMode, now);
  }

  return lastFailure ?? {
    canQueue: false,
    schema: null,
    source: null,
    fingerprint: null,
    resumeMode: null,
    plannedSteps: [],
    snapshot: null,
    blockerCode: "registration_recipe_missing",
    blockerDetails: "No compatible previous registration recipe snapshot or job schema was found."
  };
}

export function buildRegistrationRecipeSnapshot(input: {
  schema: unknown;
  source: RegistrationRecipeRecoverySource;
  sourceAnalysisJobId?: string | null;
  resumeMode?: RegistrationRecipeResumeMode | null;
  observedAt?: Date;
}): RegistrationRecipeSnapshot {
  const schema = record(input.schema) ?? {};
  const stepSequence = steps(schema).map((step) => String(step.action ?? "")).filter(Boolean);
  const exactSelectors = collectSelectors(schema);
  const captchaActions = steps(schema)
    .filter((step) => /captcha/i.test(String(step.action ?? "")))
    .map((step) => String(step.action));
  const consentSelectors = steps(schema)
    .filter((step) => ["check", "checkIfVisible"].includes(String(step.action ?? "")))
    .map((step) => stringValue(step.selector))
    .filter((value): value is string => Boolean(value));
  const fingerprint = registrationRecipeFingerprint(schema);
  return {
    recipeVersion: 1,
    recipeKind: stringValue(schema.registrationAdapter) ?? stringValue(schema.kind) ?? "unknown",
    contractRevision: String(schema.registrationMapVersion ?? schema.contractRevision ?? "unversioned"),
    registrationUrl: registrationUrlFromSchema(schema),
    exactSelectors,
    stepSequence,
    captchaPlan: {
      required: captchaActions.length > 0,
      actions: captchaActions
    },
    consentPlan: {
      selectors: consentSelectors
    },
    observationTimestamp: (input.observedAt ?? new Date()).toISOString(),
    source: input.source,
    ...(input.sourceAnalysisJobId ? { sourceAnalysisJobId: input.sourceAnalysisJobId } : {}),
    resumeMode: input.resumeMode ?? resumeModeForSchema(schema),
    fingerprint,
    schema: redactSchema(schema)
  };
}

export function registrationRecipeFingerprint(schema: unknown): string {
  return createHash("sha256").update(stableStringify(redactSchema(schema))).digest("hex");
}

export function plannedRegistrationRecipeSteps(schema: unknown): string[] {
  return steps(record(schema)).map((step) => {
    const action = String(step.action ?? "");
    const selector = stringValue(step.selector);
    const url = stringValue(step.url) ?? stringValue(step.startUrl);
    return [action, selector ? `selector=${selector}` : null, url ? `url=${url}` : null]
      .filter(Boolean)
      .join(" ");
  });
}

function success(
  schema: JsonRecord,
  source: RegistrationRecipeRecoverySource,
  sourceJobId: string | null,
  resumeMode: RegistrationRecipeResumeMode,
  now: Date
): RegistrationRecipeRecoveryResult {
  const fingerprint = registrationRecipeFingerprint(schema);
  return {
    canQueue: true,
    schema,
    source,
    fingerprint,
    resumeMode,
    plannedSteps: plannedRegistrationRecipeSteps(schema),
    snapshot: buildRegistrationRecipeSnapshot({
      schema,
      source,
      sourceAnalysisJobId: sourceJobId,
      resumeMode,
      observedAt: now
    })
  };
}

function compatibleRegistrationJob(
  candidate: RegistrationRecipeRecoveryCandidate,
  job: RegistrationRecipeRecoveryJob,
  now: Date,
  maxAgeDays: number
): RegistrationRecipeRecoveryResult {
  if (!candidate.siteId || job.siteId !== candidate.siteId) {
    return incompatible("registration_recipe_incompatible", "Previous registration job belongs to a different site.");
  }
  if (!String(job.selectionReason ?? "").includes(`registration_probe:${candidate.id}`)) {
    return incompatible("registration_recipe_incompatible", "Previous registration job does not belong to the current candidate.");
  }
  const ageMs = now.getTime() - timestamp(job.finishedAt ?? job.createdAt);
  if (Number.isFinite(ageMs) && ageMs > maxAgeDays * 24 * 60 * 60_000) {
    return incompatible("registration_recipe_stale", `Previous registration recipe is older than ${maxAgeDays} days.`);
  }
  const schema = record(job.scenario?.schema);
  if (!schema) return incompatible("registration_recipe_incompatible", "Previous registration job has no scenario schema.");
  const issues = validateScenarioSchema(schema);
  if (issues.length) return incompatible("registration_recipe_incompatible", `Previous registration schema is unsafe: ${issues.join("; ")}`);
  return {
    canQueue: true,
    schema: null,
    source: null,
    fingerprint: null,
    resumeMode: null,
    plannedSteps: [],
    snapshot: null
  };
}

function incompatible(
  blockerCode: "registration_recipe_incompatible" | "registration_recipe_stale",
  blockerDetails: string
): RegistrationRecipeRecoveryResult {
  return {
    canQueue: false,
    schema: null,
    source: null,
    fingerprint: null,
    resumeMode: null,
    plannedSteps: [],
    snapshot: null,
    blockerCode,
    blockerDetails
  };
}

function normalizeRecoveredResumeSchema(schema: JsonRecord | null, currentRegistrationUrl: string | null): {
  schema: JsonRecord | null;
  compatible: boolean;
  resumeMode: RegistrationRecipeResumeMode;
  reason?: string;
} {
  if (!schema || schema.kind !== "playwright_steps" || !Array.isArray(schema.steps) || schema.probeOnly !== true) {
    return { schema: null, compatible: false, resumeMode: "post_registration_auth_check", reason: "Recipe is not a probe-only Playwright schema." };
  }
  const adapter = stringValue(schema.registrationAdapter);
  const sourceSteps = steps(schema);
  const freshIndex = sourceSteps.findIndex((step) => step.action === "verifyFreshAuthenticatedSession");
  if (freshIndex < 0) {
    return { schema: null, compatible: false, resumeMode: "post_registration_auth_check", reason: "Recipe does not include fresh authenticated-session verification." };
  }
  const mode = isResumeOnlySchema(schema) ? resumeModeForSchema(schema) : resumeModeForFreshSession(sourceSteps);
  const startUrl = stringValue(sourceSteps[freshIndex]?.startUrl) ??
    stringValue(sourceSteps.find((step) => step.action === "goto")?.url) ??
    currentRegistrationUrl;
  if (!startUrl) return { schema: null, compatible: false, resumeMode: mode, reason: "Resume recipe has no safe start URL." };
  if (currentRegistrationUrl && !sameOrigin(startUrl, currentRegistrationUrl)) {
    return { schema: null, compatible: false, resumeMode: mode, reason: "Resume recipe start URL is not compatible with the current registration URL." };
  }
  if (isResumeOnlySchema(schema)) {
    return { schema: { ...schema, recipeRecovery: recoveryMarker(mode) }, compatible: true, resumeMode: mode };
  }
  if (adapter && adapter !== "generic_fresh_login_resume_v1") {
    return { schema: null, compatible: false, resumeMode: mode, reason: `Adapter ${adapter} is not supported for generic resume recovery.` };
  }
  const freshStep = sourceSteps[freshIndex];
  const emailSteps = sourceSteps
    .slice(0, freshIndex)
    .filter((step) => ["waitForEmailLink", "openEmailLinkIfAvailable"].includes(String(step.action)));
  const evidenceStep = sourceSteps.find((step, index) => index > freshIndex && step.action === "capturePostRegistrationEvidence");
  const screenshotStep = sourceSteps.find((step, index) => index > freshIndex && step.action === "screenshot");
  const resumeSchema: JsonRecord = {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "generic_fresh_login_resume_v1",
    registrationMapVersion: schema.registrationMapVersion,
    steps: [
      { action: "goto", url: startUrl },
      ...emailSteps,
      {
        ...freshStep,
        action: "verifyFreshAuthenticatedSession",
        startUrl,
        timeoutMs: typeof freshStep.timeoutMs === "number" ? freshStep.timeoutMs : 120_000
      },
      { action: "saveCurrentUrl", saveAs: "profileUrl" },
      evidenceStep ? { ...evidenceStep } : { action: "capturePostRegistrationEvidence", maxFields: 40 },
      screenshotStep ? { ...screenshotStep } : { action: "screenshot", name: "registration-probe-generic-recipe-recovery" }
    ],
    retryPolicy: schema.retryPolicy ?? {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: schema.success ?? { profileUrl: "{{profileUrl}}" },
    recipeRecovery: recoveryMarker(mode)
  };
  const issues = validateScenarioSchema(resumeSchema);
  if (issues.length) return { schema: null, compatible: false, resumeMode: mode, reason: `Recovered resume schema is unsafe: ${issues.join("; ")}` };
  return { schema: resumeSchema, compatible: true, resumeMode: mode };
}

function isResumeOnlySchema(schema: JsonRecord) {
  if (schema.registrationAdapter !== "generic_fresh_login_resume_v1" && schema.registrationAdapter !== "captcha_registration_fresh_login_resume_v1") return false;
  const sourceSteps = steps(schema);
  const freshIndex = sourceSteps.findIndex((step) => step.action === "verifyFreshAuthenticatedSession");
  if (freshIndex < 0) return false;
  const unsafeBeforeFresh = sourceSteps
    .slice(0, freshIndex)
    .some((step) => ["fill", "fillIfVisible", "fillIfEmpty", "click", "submitForm", "registrationCheckpoint"].includes(String(step.action)));
  return !unsafeBeforeFresh;
}

function recoveryMarker(mode: RegistrationRecipeResumeMode) {
  return {
    version: 1,
    recoveredAt: new Date().toISOString(),
    resumeMode: mode,
    source: "generic_registration_recipe_recovery"
  };
}

function resumeModeForSchema(schema: JsonRecord | null): RegistrationRecipeResumeMode {
  const sourceSteps = steps(schema);
  return resumeModeForFreshSession(sourceSteps, schema);
}

function resumeModeForFreshSession(sourceSteps: JsonRecord[], schema?: JsonRecord | null): RegistrationRecipeResumeMode {
  const verify = sourceSteps.find((step) => step.action === "verifyFreshAuthenticatedSession");
  if (record(verify?.authenticatedLoginContract)) return "exact_login_resume";
  if (sourceSteps.some((step) => ["waitForEmailLink", "openEmailLinkIfAvailable"].includes(String(step.action)))) return "email_verification_resume";
  if (schema?.registrationAdapter === "generic_fresh_login_resume_v1" || schema?.registrationAdapter === "captcha_registration_fresh_login_resume_v1") return "post_registration_auth_check";
  return verify ? "post_registration_auth_check" : "full_registration_retry";
}

function schemaFromSnapshot(snapshot: JsonRecord | null): JsonRecord | null {
  const schema = record(snapshot?.schema);
  const fingerprint = stringValue(snapshot?.fingerprint);
  if (!schema || !fingerprint || registrationRecipeFingerprint(schema) !== fingerprint) return null;
  return schema;
}

function registrationUrlFromAnalysis(analysis: unknown): string | null {
  return stringValue(record(record(analysis)?.registrationMap)?.registrationUrl);
}

function registrationUrlFromSchema(schema: JsonRecord) {
  return stringValue(steps(schema).find((step) => step.action === "goto")?.url) ??
    stringValue(steps(schema).find((step) => step.action === "verifyFreshAuthenticatedSession")?.startUrl);
}

function collectSelectors(schema: JsonRecord): string[] {
  return [...new Set(steps(schema)
    .flatMap((step) => [
      stringValue(step.selector),
      ...Object.entries(record(step.authenticatedLoginContract) ?? {})
        .filter(([key]) => /selector$/i.test(key))
        .map(([, value]) => stringValue(value))
    ])
    .filter((value): value is string => Boolean(value))
    .filter((value) => !isBroadSelector(value))
    .slice(0, 40))];
}

function isBroadSelector(selector: string) {
  return [
    "button[type='submit']",
    "input[type='submit']",
    "button",
    "form",
    "input"
  ].includes(selector.trim());
}

function steps(schema: JsonRecord | null): JsonRecord[] {
  return Array.isArray(schema?.steps) ? schema.steps.map(record).filter((value): value is JsonRecord => Boolean(value)) : [];
}

function sameOrigin(left: string, right: string) {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function timestamp(value: Date | string | null | undefined) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function redactSchema(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(redactSchema);
  const value = record(input);
  if (!value) return input;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    /(password|secret|token|cookie|authorization|clientKey|captchaResponse)/i.test(key)
      ? "[redacted]"
      : redactSchema(child)
  ]));
}

function stableStringify(input: unknown): string {
  if (Array.isArray(input)) return `[${input.map(stableStringify).join(",")}]`;
  const value = record(input);
  if (value) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(input);
}

function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
