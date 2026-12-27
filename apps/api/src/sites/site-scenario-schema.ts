import {
  CAPTCHA_PROVIDER_ORDER,
  isCaptchaProviderCompatible,
  type CaptchaChallengeKind,
  type CaptchaProvider
} from "@veriflow/shared";
import { validatePlaywrightLocatorInput } from "./playwright-semantic-locator";

export function isSafeScenarioSchema(schema: unknown): boolean {
  return validateScenarioSchema(schema).length === 0;
}

export function isSafeAuthenticatedMappingScenarioSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const candidate = schema as { kind?: unknown; mappingOnly?: unknown };
  return candidate.kind === "playwright_steps" &&
    candidate.mappingOnly === true &&
    validateScenarioSchema(schema).length === 0;
}

const LEGACY_TOKEN_CAPTCHA_KINDS = new Set<CaptchaChallengeKind>([
  "turnstile",
  "recaptcha_v2",
  "recaptcha_v2_enterprise",
  "recaptcha_v3",
  "hcaptcha"
]);
const CAPTCHA_PROVIDERS = new Set<string>(CAPTCHA_PROVIDER_ORDER);
const EXTENDED_RUNTIME_CAPTCHA_KINDS = new Set<CaptchaChallengeKind>([
  "cloudflare_challenge",
  "cloudflare_waiting_room",
  "geetest_v3",
  "geetest_v4",
  "datadome",
  "aws_waf",
  "funcaptcha"
]);
const EXTENDED_RUNTIME_CAPTCHA_FIELDS = new Set([
  "action",
  "kind",
  "provider",
  "fallbackEnabled",
  "timeoutMs",
  "pollIntervalMs",
  "optional"
]);

export function validateScenarioSchema(schema: unknown): string[] {
  const issues: string[] = [];
  if (!schema || typeof schema !== "object") return ["schema must be an object"];

  const candidate = schema as { kind?: unknown; steps?: unknown };
  if (candidate.kind === "playwright_steps") return validatePlaywrightStepsSchema(schema);
  if (candidate.kind === "demo") return issues;
  return [`unsupported scenario kind: ${String(candidate.kind)}`];
}

function validatePlaywrightStepsSchema(schema: unknown): string[] {
  const issues: string[] = [];
  const candidate = schema as {
    steps?: unknown;
    retryPolicy?: unknown;
    success?: unknown;
    probeOnly?: unknown;
    mappingOnly?: unknown;
    registrationAdapter?: unknown;
    requiresCleanPublicVerification?: unknown;
  };

  if (candidate.probeOnly !== undefined && typeof candidate.probeOnly !== "boolean") {
    issues.push("probeOnly must be boolean");
  }
  if (candidate.mappingOnly !== undefined && typeof candidate.mappingOnly !== "boolean") {
    issues.push("mappingOnly must be boolean");
  }
  if (candidate.probeOnly === true && candidate.mappingOnly === true) {
    issues.push("probeOnly and mappingOnly cannot both be true");
  }
  if (candidate.requiresCleanPublicVerification !== undefined && typeof candidate.requiresCleanPublicVerification !== "boolean") {
    issues.push("requiresCleanPublicVerification must be boolean");
  }

  if (!Array.isArray(candidate.steps)) {
    issues.push("steps must be an array");
  } else {
    if (candidate.steps.length === 0) issues.push("steps must contain at least one step");
    candidate.steps.forEach((step, index) => {
      issues.push(...validatePlaywrightStep(step, index));
    });
    if (candidate.probeOnly === true) {
      issues.push(...validateRegistrationProbeSteps(candidate.steps, candidate.registrationAdapter));
    } else if (candidate.mappingOnly === true) {
      issues.push(...validateAuthenticatedMappingSteps(candidate.steps));
    } else if (candidate.requiresCleanPublicVerification !== true && !candidate.steps.some(isVerificationStep)) {
      issues.push("steps must include at least one verification step");
    }
  }

  if (candidate.retryPolicy !== undefined) {
    issues.push(...validateRetryPolicy(candidate.retryPolicy));
  }

  if (candidate.success !== undefined) {
    issues.push(...validateSuccess(candidate.success));
  }

  return issues;
}

function validatePlaywrightStep(step: unknown, index: number): string[] {
  const prefix = `steps[${index}]`;
  if (!step || typeof step !== "object") return [`${prefix} must be an object`];

  const candidate = step as Record<string, unknown>;
  const action = candidate.action;
  if (typeof action !== "string") return [`${prefix}.action must be a string`];

  const issues: string[] = [];
  switch (action) {
    case "goto":
      requireString(candidate, "url", prefix, issues);
      break;
    case "gotoIfSelectorMissing":
      requireString(candidate, "url", prefix, issues);
      requireLocator(candidate, "selector", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "fill":
    case "fillIfVisible":
    case "fillIfEmpty":
    case "setContent":
    case "setHtml":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "value", prefix, issues);
      if (["fillIfVisible", "fillIfEmpty"].includes(action)) validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "click":
      requireLocator(candidate, "selector", prefix, issues);
      if (candidate.singleAttempt !== undefined && typeof candidate.singleAttempt !== "boolean") {
        issues.push(`${prefix}.singleAttempt must be boolean`);
      }
      break;
    case "submitForm":
      requireLocator(candidate, "selector", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "clickIfVisible":
      requireLocator(candidate, "selector", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "press":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "key", prefix, issues);
      break;
    case "check":
      requireLocator(candidate, "selector", prefix, issues);
      if (candidate.checked !== undefined && typeof candidate.checked !== "boolean") issues.push(`${prefix}.checked must be boolean`);
      break;
    case "checkIfVisible":
      requireLocator(candidate, "selector", prefix, issues);
      if (candidate.checked !== undefined && typeof candidate.checked !== "boolean") issues.push(`${prefix}.checked must be boolean`);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "selectOption":
      requireLocator(candidate, "selector", prefix, issues);
      if (candidate.value === undefined && candidate.label === undefined) {
        issues.push(`${prefix}.value or ${prefix}.label must be a non-empty string`);
      } else {
        if (candidate.value !== undefined) requireString(candidate, "value", prefix, issues);
        if (candidate.label !== undefined) requireString(candidate, "label", prefix, issues);
        if (candidate.value !== undefined && candidate.label !== undefined) {
          issues.push(`${prefix} must use either value or label, not both`);
        }
      }
      break;
    case "selectOptionIfVisible":
      requireLocator(candidate, "selector", prefix, issues);
      if (candidate.preferredValues !== undefined && !isStringArray(candidate.preferredValues)) {
        issues.push(`${prefix}.preferredValues must be an array of strings`);
      }
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "fillRequiredTextFields":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "value", prefix, issues);
      validateOptionalPositiveInteger(candidate, "maxFields", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "fillOssnRegistrationBirthdate":
      requireString(candidate, "value", prefix, issues);
      if (candidate.value !== "01/01/1990") issues.push(`${prefix}.value must be the neutral OSSN birthdate`);
      break;
    case "completeMybbRegistrationAgreement":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "answerMybbSimpleSecurityQuestion":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "acceptSortableBoardRegistrationTerms":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "solveSortableBoardSortableCaptcha":
      break;
    case "waitForSelector":
      requireLocator(candidate, "selector", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "waitForURL":
      requireString(candidate, "value", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "waitForTimeout":
      requirePositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "screenshot":
      if (candidate.name !== undefined && typeof candidate.name !== "string") issues.push(`${prefix}.name must be a string`);
      break;
    case "assertUrlContains":
    case "assertPageContains":
      requireString(candidate, "value", prefix, issues);
      break;
    case "assertTextContains":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "value", prefix, issues);
      break;
    case "assertAttributeContains":
    case "assertAttachedAttributeContains":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "attribute", prefix, issues);
      requireString(candidate, "value", prefix, issues);
      break;
    case "assertFieldValueContains":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "value", prefix, issues);
      if (candidate.surfaceType !== undefined && typeof candidate.surfaceType !== "string") {
        issues.push(`${prefix}.surfaceType must be a string`);
      }
      break;
    case "manualReview":
      requireString(candidate, "message", prefix, issues);
      validateOptionalErrorType(candidate, prefix, issues);
      break;
    case "manualReviewIfSelector":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "message", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      validateOptionalErrorType(candidate, prefix, issues);
      break;
    case "registrationCheckpoint":
      if (candidate.registrationUrl !== undefined) requireString(candidate, "registrationUrl", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      if (candidate.allowLoginAfterRegistration !== undefined && typeof candidate.allowLoginAfterRegistration !== "boolean") {
        issues.push(`${prefix}.allowLoginAfterRegistration must be boolean`);
      }
      if (candidate.allowRegistrationRepair !== undefined && typeof candidate.allowRegistrationRepair !== "boolean") {
        issues.push(`${prefix}.allowRegistrationRepair must be boolean`);
      }
      break;
    case "verifyFreshAuthenticatedSession":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      if (candidate.startUrl !== undefined) requireString(candidate, "startUrl", prefix, issues);
      validateOptionalLoginCaptcha(candidate, prefix, issues);
      break;
    case "capturePostRegistrationEvidence":
      validateOptionalPositiveInteger(candidate, "maxFields", prefix, issues);
      break;
    case "authenticateWithAssignedCredentials":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      if (candidate.loginUrl !== undefined) requireString(candidate, "loginUrl", prefix, issues);
      validateOptionalLoginCaptcha(candidate, prefix, issues);
      break;
    case "verifyAuthenticatedMappingSession":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      if (candidate.allowContentCaptcha !== undefined && typeof candidate.allowContentCaptcha !== "boolean") {
        issues.push(`${prefix}.allowContentCaptcha must be boolean`);
      }
      break;
    case "openAuthenticatedNavigation":
      requireString(candidate, "text", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "discoverAuthenticatedProfileEditor":
      validateOptionalPositiveInteger(candidate, "maxPages", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "openCareerPortalAOwnedCompany":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "openDleProfileEdit":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "acceptDleRegistrationRulesIfPresent":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "submitDleRegistration":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "submitDleProfile":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "openPhpBb2PublicProfileByUsername":
      requireString(candidate, "settingsUrl", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "solveTurnstile":
      validateCaptchaSolveFields(candidate, prefix, issues, "turnstile");
      break;
    case "solveCaptcha":
      if (candidate.kind !== undefined && !LEGACY_TOKEN_CAPTCHA_KINDS.has(candidate.kind as CaptchaChallengeKind)) {
        issues.push(`${prefix}.kind must be turnstile, recaptcha_v2, recaptcha_v2_enterprise, recaptcha_v3 or hcaptcha`);
      }
      validateCaptchaSolveFields(
        candidate,
        prefix,
        issues,
        LEGACY_TOKEN_CAPTCHA_KINDS.has(candidate.kind as CaptchaChallengeKind)
          ? candidate.kind as CaptchaChallengeKind
          : undefined
      );
      break;
    case "solveExtendedCaptcha":
      if (!EXTENDED_RUNTIME_CAPTCHA_KINDS.has(candidate.kind as CaptchaChallengeKind)) {
        issues.push(`${prefix}.kind must be cloudflare_challenge, cloudflare_waiting_room, geetest_v3, geetest_v4, datadome, aws_waf or funcaptcha`);
      }
      validateCaptchaSolveFields(
        candidate,
        prefix,
        issues,
        EXTENDED_RUNTIME_CAPTCHA_KINDS.has(candidate.kind as CaptchaChallengeKind)
          ? candidate.kind as CaptchaChallengeKind
          : undefined
      );
      break;
    case "solveImageCaptcha":
      requireString(candidate, "imageSelector", prefix, issues);
      requireString(candidate, "responseSelector", prefix, issues);
      if (candidate.provider !== undefined && !CAPTCHA_PROVIDERS.has(String(candidate.provider))) {
        issues.push(`${prefix}.provider must be capmonster, capguru or rucaptcha`);
      } else {
        validateCaptchaProviderCompatibility(candidate.provider, "image_to_text", prefix, issues);
      }
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      validateOptionalPositiveInteger(candidate, "pollIntervalMs", prefix, issues);
      if (candidate.optional !== undefined && typeof candidate.optional !== "boolean") {
        issues.push(`${prefix}.optional must be boolean`);
      }
      break;
    case "waitForEmailLink":
    case "openEmailLinkIfAvailable":
      requireString(candidate, "urlContains", prefix, issues);
      if (candidate.fromContains !== undefined && typeof candidate.fromContains !== "string") issues.push(`${prefix}.fromContains must be a string`);
      if (candidate.subjectContains !== undefined && typeof candidate.subjectContains !== "string") issues.push(`${prefix}.subjectContains must be a string`);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      validateOptionalPositiveInteger(candidate, "pollIntervalMs", prefix, issues);
      validateOptionalPositiveInteger(candidate, "lookbackMs", prefix, issues);
      if (candidate.saveAs !== undefined && !["emailLink", "profileUrl", "placedUrl"].includes(String(candidate.saveAs))) {
        issues.push(`${prefix}.saveAs must be emailLink, profileUrl or placedUrl`);
      }
      if (candidate.open !== undefined && typeof candidate.open !== "boolean") issues.push(`${prefix}.open must be boolean`);
      break;
    case "fillEmailVerificationCode":
      requireString(candidate, "selector", prefix, issues);
      if (candidate.fromContains !== undefined && typeof candidate.fromContains !== "string") issues.push(`${prefix}.fromContains must be a string`);
      if (candidate.subjectContains !== undefined && typeof candidate.subjectContains !== "string") issues.push(`${prefix}.subjectContains must be a string`);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      validateOptionalPositiveInteger(candidate, "pollIntervalMs", prefix, issues);
      validateOptionalPositiveInteger(candidate, "lookbackMs", prefix, issues);
      break;
    case "completeWoWonderEmailActivation":
      requireString(candidate, "activationPath", prefix, issues);
      if (typeof candidate.activationPath === "string" && !/^\/[a-z0-9/_-]+$/i.test(candidate.activationPath)) {
        issues.push(`${prefix}.activationPath must be a site-relative path`);
      }
      if (candidate.fromContains !== undefined && typeof candidate.fromContains !== "string") issues.push(`${prefix}.fromContains must be a string`);
      if (candidate.subjectContains !== undefined && typeof candidate.subjectContains !== "string") issues.push(`${prefix}.subjectContains must be a string`);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      validateOptionalPositiveInteger(candidate, "pollIntervalMs", prefix, issues);
      break;
    case "completeWoWonderPasswordRecovery":
      if (candidate.fromContains !== undefined && typeof candidate.fromContains !== "string") issues.push(`${prefix}.fromContains must be a string`);
      if (candidate.subjectContains !== undefined && typeof candidate.subjectContains !== "string") issues.push(`${prefix}.subjectContains must be a string`);
      if (candidate.captchaProvider !== undefined && !CAPTCHA_PROVIDERS.has(String(candidate.captchaProvider))) {
        issues.push(`${prefix}.captchaProvider must be capmonster, capguru or rucaptcha`);
      }
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      validateOptionalPositiveInteger(candidate, "pollIntervalMs", prefix, issues);
      break;
    case "submitWoWonderFeedPost":
      if (candidate.submitLabel !== undefined && !["Share", "Post"].includes(String(candidate.submitLabel))) {
        issues.push(`${prefix}.submitLabel must be Share or Post`);
      }
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "fillTinyMceEditor":
      requireString(candidate, "frameSelector", prefix, issues);
      requireString(candidate, "value", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "uploadNeutralReadBlogThumbnail":
      requireString(candidate, "selector", prefix, issues);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "uploadNeutralRegistrationImage":
      requireString(candidate, "selector", prefix, issues);
      if (!['avatar', 'cover'].includes(String(candidate.role))) issues.push(`${prefix}.role must be avatar or cover`);
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "verifyPreciseRegistrationGeolocation":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "fillMappedReadBlogTags":
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "saveCurrentUrl":
      requireSaveAs(candidate, prefix, issues);
      break;
    case "extractAttribute":
      requireLocator(candidate, "selector", prefix, issues);
      requireString(candidate, "attribute", prefix, issues);
      requireSaveAs(candidate, prefix, issues);
      break;
    case "discoverAndFillProfilePlacement":
      if (candidate.descriptionValue !== undefined && typeof candidate.descriptionValue !== "string") {
        issues.push(`${prefix}.descriptionValue must be a string`);
      }
      if (candidate.linkValue !== undefined && typeof candidate.linkValue !== "string") {
        issues.push(`${prefix}.linkValue must be a string`);
      }
      if (candidate.exampleProfileUrls !== undefined && !isStringArray(candidate.exampleProfileUrls)) {
        issues.push(`${prefix}.exampleProfileUrls must be an array of strings`);
      }
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    case "followPlacementInstructions":
      if (candidate.titleValue !== undefined && typeof candidate.titleValue !== "string") {
        issues.push(`${prefix}.titleValue must be a string`);
      }
      if (candidate.descriptionValue !== undefined && typeof candidate.descriptionValue !== "string") {
        issues.push(`${prefix}.descriptionValue must be a string`);
      }
      if (candidate.linkValue !== undefined && typeof candidate.linkValue !== "string") {
        issues.push(`${prefix}.linkValue must be a string`);
      }
      if (candidate.publicUrlExamples !== undefined && !isStringArray(candidate.publicUrlExamples)) {
        issues.push(`${prefix}.publicUrlExamples must be an array of strings`);
      }
      if (candidate.fallbackToProfileDiscovery !== undefined && typeof candidate.fallbackToProfileDiscovery !== "boolean") {
        issues.push(`${prefix}.fallbackToProfileDiscovery must be boolean`);
      }
      if (candidate.strictRecipeSelectors !== undefined && typeof candidate.strictRecipeSelectors !== "boolean") {
        issues.push(`${prefix}.strictRecipeSelectors must be boolean`);
      }
      if (candidate.recipe !== undefined) issues.push(...validatePlacementRecipe(candidate.recipe, `${prefix}.recipe`));
      validateOptionalPositiveInteger(candidate, "timeoutMs", prefix, issues);
      break;
    default:
      issues.push(`${prefix}.action is unsupported: ${action}`);
  }

  return issues;
}

function validatePlacementRecipe(input: unknown, prefix: string): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [`${prefix} must be an object`];
  const recipe = input as Record<string, unknown>;
  const issues: string[] = [];
  const allowedKeys = new Set([
    "version", "placementType", "fingerprint", "source", "confidence", "registrationUrls", "loginUrls", "editUrls",
    "contentSubmitUrls", "submitUrls", "submitPaths", "publicUrlExamples", "avoidUrls", "avoidPaths", "titleSelectors",
    "descriptionSelectors", "linkSelectors", "submitSelectors", "publicPathHints", "publicUrlPattern", "domainAliases",
    "requiresEmail", "captchaKinds", "avoidSelectors", "fieldSelectors"
  ]);
  for (const key of Object.keys(recipe)) {
    if (!allowedKeys.has(key)) issues.push(`${prefix}.${key} is unsupported`);
  }
  if (recipe.version !== undefined && recipe.version !== 2) issues.push(`${prefix}.version must be 2`);
  if (recipe.placementType !== undefined && typeof recipe.placementType !== "string") issues.push(`${prefix}.placementType must be a string`);
  if (recipe.fingerprint !== undefined && typeof recipe.fingerprint !== "string") issues.push(`${prefix}.fingerprint must be a string`);
  if (recipe.source !== undefined && !["workbook_example", "platform_pattern", "ai", "manual"].includes(String(recipe.source))) {
    issues.push(`${prefix}.source is unsupported`);
  }
  if (recipe.confidence !== undefined && (typeof recipe.confidence !== "number" || recipe.confidence < 0 || recipe.confidence > 1)) {
    issues.push(`${prefix}.confidence must be from 0 to 1`);
  }
  if (recipe.requiresEmail !== undefined && typeof recipe.requiresEmail !== "boolean") issues.push(`${prefix}.requiresEmail must be boolean`);
  if (recipe.publicUrlPattern !== undefined && typeof recipe.publicUrlPattern !== "string") issues.push(`${prefix}.publicUrlPattern must be a string`);
  for (const key of [
    "registrationUrls",
    "loginUrls",
    "editUrls",
    "contentSubmitUrls",
    "submitUrls",
    "submitPaths",
    "publicUrlExamples",
    "avoidUrls",
    "avoidPaths",
    "titleSelectors",
    "descriptionSelectors",
    "linkSelectors",
    "submitSelectors",
    "publicPathHints",
    "domainAliases",
    "captchaKinds",
    "avoidSelectors"
  ]) {
    if (recipe[key] !== undefined && !isStringArray(recipe[key])) issues.push(`${prefix}.${key} must be an array of strings`);
  }
  if (recipe.fieldSelectors !== undefined) {
    if (!recipe.fieldSelectors || typeof recipe.fieldSelectors !== "object" || Array.isArray(recipe.fieldSelectors)) {
      issues.push(`${prefix}.fieldSelectors must be an object`);
    } else {
      const fields = recipe.fieldSelectors as Record<string, unknown>;
      for (const key of ["title", "bio", "website", "content"]) {
        if (fields[key] !== undefined && !isStringArray(fields[key])) issues.push(`${prefix}.fieldSelectors.${key} must be an array of strings`);
      }
      for (const key of Object.keys(fields)) {
        if (!["title", "bio", "website", "content"].includes(key)) issues.push(`${prefix}.fieldSelectors.${key} is unsupported`);
      }
    }
  }
  const serialized = JSON.stringify(recipe).toLowerCase();
  if (/javascript:|<script|\bevaluate\b|\bfunction\s*\(|=>/.test(serialized)) issues.push(`${prefix} contains executable content`);
  return issues;
}

function isVerificationStep(step: unknown): boolean {
  if (!step || typeof step !== "object") return false;
  const action = (step as { action?: unknown }).action;
  return action === "followPlacementInstructions" || action === "waitForURL" || action === "assertUrlContains" || action === "assertTextContains" || action === "assertPageContains" || action === "assertAttributeContains" || action === "extractAttribute";
}

function validateRetryPolicy(input: unknown): string[] {
  if (!input || typeof input !== "object") return ["retryPolicy must be an object"];
  const policy = input as Record<string, unknown>;
  const issues: string[] = [];
  for (const key of ["retryableErrorTypes", "nonRetryableErrorTypes", "retryableStages", "nonRetryableStages"]) {
    if (policy[key] !== undefined && !isStringArray(policy[key])) issues.push(`retryPolicy.${key} must be an array of strings`);
  }
  return issues;
}

function validateSuccess(input: unknown): string[] {
  if (!input || typeof input !== "object") return ["success must be an object"];
  const success = input as Record<string, unknown>;
  const issues: string[] = [];
  if (success.profileUrl !== undefined && typeof success.profileUrl !== "string") issues.push("success.profileUrl must be a string");
  if (success.placedUrl !== undefined && typeof success.placedUrl !== "string") issues.push("success.placedUrl must be a string");
  return issues;
}

function validateRegistrationProbeSteps(steps: unknown[], registrationAdapter?: unknown) {
  const issues: string[] = [];
  const checkpointIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "registrationCheckpoint");
  const freshSessionIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "verifyFreshAuthenticatedSession");
  const evidenceIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "capturePostRegistrationEvidence");
  const freshLoginResume = [
    "captcha_registration_fresh_login_resume_v1",
    "generic_fresh_login_resume_v1",
    "dle_fresh_login_resume_v1",
    "discuz_fresh_login_resume_v1"
  ].includes(String(registrationAdapter));
  const emailActivationResume = [
    "ossn_email_confirmation_resume_v2",
    "phpbb3_sortable_board_activation_resume_v2"
  ].includes(String(registrationAdapter));
  const sortableBoardActivationResend = registrationAdapter === "phpbb3_sortable_board_activation_resend_v3";
  const freshLoginResumeAllowedActions = new Set([
    "goto",
    "waitForEmailLink",
    "openEmailLinkIfAvailable",
    "registrationCheckpoint",
    "verifyFreshAuthenticatedSession",
    "manualReviewIfSelector",
    "openDleProfileEdit",
    "verifyAuthenticatedMappingSession",
    "saveCurrentUrl",
    "capturePostRegistrationEvidence",
    "screenshot"
  ]);
  const sortableBoardActivationResendAllowedActions = new Set([
    "goto",
    "waitForSelector",
    "assertAttributeContains",
    "assertAttachedAttributeContains",
    "manualReviewIfSelector",
    "fill",
    "click",
    "waitForTimeout",
    "waitForEmailLink",
    "registrationCheckpoint",
    "verifyFreshAuthenticatedSession",
    "saveCurrentUrl",
    "capturePostRegistrationEvidence",
    "screenshot"
  ]);
  const activationContractMapper = [
    "catalogportala_email_activation_mapping_v1",
    "punbbforuma_punbb_activation_mapping_v1"
  ].includes(String(registrationAdapter));
  if (activationContractMapper) {
    const emailIndex = steps.findIndex((step) => ["openEmailLinkIfAvailable", "waitForEmailLink"].includes(
      String((step as { action?: unknown })?.action)
    ));
    const stopIndex = steps.findIndex((step) => {
      const candidate = step as { action?: unknown; errorType?: unknown };
      return candidate?.action === "manualReviewIfSelector" && candidate.errorType === "manual_review";
    });
    if (emailIndex < 0 || evidenceIndex <= emailIndex || stopIndex <= evidenceIndex) {
      issues.push("activation-contract mapper must open e-mail, capture evidence, then stop for an exact phase-2 adapter");
    }
  } else if (sortableBoardActivationResend) {
    const actionSequence = steps.map((step) => String((step as { action?: unknown })?.action));
    const expectedActionSequence = [
      "goto",
      "waitForSelector",
      "assertAttributeContains",
      "assertAttachedAttributeContains",
      "assertAttachedAttributeContains",
      "manualReviewIfSelector",
      "fill",
      "fill",
      "click",
      "waitForTimeout",
      "manualReviewIfSelector",
      "waitForEmailLink",
      "registrationCheckpoint",
      "verifyFreshAuthenticatedSession",
      "saveCurrentUrl",
      "capturePostRegistrationEvidence",
      "screenshot"
    ];
    const gotoIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "goto");
    const fillIndexes = steps.flatMap((step, index) => (step as { action?: unknown })?.action === "fill" ? [index] : []);
    const submitIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "click");
    const emailIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "waitForEmailLink");
    const goto = gotoIndex >= 0 ? steps[gotoIndex] as Record<string, unknown> : null;
    const usernameFill = fillIndexes[0] !== undefined ? steps[fillIndexes[0]] as Record<string, unknown> : null;
    const emailFill = fillIndexes[1] !== undefined ? steps[fillIndexes[1]] as Record<string, unknown> : null;
    const submit = submitIndex >= 0 ? steps[submitIndex] as Record<string, unknown> : null;
    const email = emailIndex >= 0 ? steps[emailIndex] as Record<string, unknown> : null;
    const checkpoint = checkpointIndex >= 0 ? steps[checkpointIndex] as Record<string, unknown> : null;
    const actionAssertion = steps.find((step) => (step as { action?: unknown })?.action === "assertAttributeContains") as Record<string, unknown> | undefined;
    const creationTimeAssertion = steps[3] as Record<string, unknown> | undefined;
    const formTokenAssertion = steps[4] as Record<string, unknown> | undefined;
    if (
      actionSequence.length !== expectedActionSequence.length ||
      actionSequence.some((action, index) => action !== expectedActionSequence[index]) ||
      gotoIndex !== 0 ||
      goto?.url !== "https://board-fixture-a.example/boardforum/ucp.php?mode=resend_act" ||
      fillIndexes.length !== 2 ||
      fillIndexes[0]! <= gotoIndex ||
      fillIndexes[1]! <= fillIndexes[0]! ||
      usernameFill?.selector !== "form#resend[method='post'] input#username[name='username'][type='text']" ||
      usernameFill?.value !== "{{uniqueUsername}}" ||
      emailFill?.selector !== "form#resend[method='post'] input#email[name='email'][type='email']" ||
      emailFill?.value !== "{{email}}" ||
      submitIndex <= fillIndexes[1]! ||
      submit?.singleAttempt !== true ||
      submit?.selector !== "form#resend[method='post'] input#submit[name='submit'][type='submit']" ||
      actionAssertion?.selector !== "form#resend[method='post']" ||
      actionAssertion?.attribute !== "action" ||
      actionAssertion?.value !== "ucp.php?mode=resend_act" ||
      creationTimeAssertion?.action !== "assertAttachedAttributeContains" ||
      creationTimeAssertion?.selector !== "form#resend[method='post'] input[name='creation_time'][type='hidden']" ||
      creationTimeAssertion?.attribute !== "type" ||
      creationTimeAssertion?.value !== "hidden" ||
      formTokenAssertion?.action !== "assertAttachedAttributeContains" ||
      formTokenAssertion?.selector !== "form#resend[method='post'] input[name='form_token'][type='hidden']" ||
      formTokenAssertion?.attribute !== "type" ||
      formTokenAssertion?.value !== "hidden" ||
      emailIndex <= submitIndex ||
      email?.urlContains !== "board-fixture-a.example/boardforum/ucp.php?mode=activate" ||
      email?.open !== true ||
      checkpointIndex <= emailIndex ||
      checkpoint?.registrationUrl !== "https://board-fixture-a.example/boardforum/ucp.php?mode=register" ||
      checkpoint?.allowRegistrationRepair !== false ||
      freshSessionIndex <= checkpointIndex
    ) {
      issues.push("SortableBoard activation resend must submit the assigned identity once, open activation e-mail, then prove a fresh authenticated session");
    }
  } else if (emailActivationResume) {
    const emailIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "waitForEmailLink");
    if (emailIndex < 0 || freshSessionIndex <= emailIndex) {
      issues.push("email-activation resume must open e-mail then prove a fresh authenticated session");
    }
    if (checkpointIndex >= 0) {
      const checkpoint = steps[checkpointIndex] as { allowRegistrationRepair?: unknown };
      if (checkpointIndex <= emailIndex || checkpointIndex >= freshSessionIndex || checkpoint.allowRegistrationRepair !== false) {
        issues.push("email-activation resume checkpoint must be read-only between e-mail activation and fresh-session verification");
      }
    }
  } else if (freshLoginResume) {
    const gotoIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "goto");
    if (gotoIndex < 0 || freshSessionIndex <= gotoIndex) {
      issues.push("fresh-login resume must prove a fresh authenticated session after goto");
    }
  } else {
    if (checkpointIndex < 0) issues.push("probeOnly steps must include registrationCheckpoint");
    if (freshSessionIndex < 0 || freshSessionIndex <= checkpointIndex) {
      issues.push("probeOnly steps must prove a fresh authenticated session after registrationCheckpoint");
    }
  }
  if (!activationContractMapper && (evidenceIndex < 0 || evidenceIndex <= freshSessionIndex)) {
    issues.push("probeOnly steps must capture authenticated evidence after fresh-session verification");
  }
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const candidate = step as Record<string, unknown>;
    if ((freshLoginResume || emailActivationResume) && !freshLoginResumeAllowedActions.has(String(candidate.action))) {
      issues.push(`fresh-login resume cannot use ${String(candidate.action)}`);
    }
    if (sortableBoardActivationResend && !sortableBoardActivationResendAllowedActions.has(String(candidate.action))) {
      issues.push(`SortableBoard activation resend cannot use ${String(candidate.action)}`);
    }
    if (["discoverAndFillProfilePlacement", "followPlacementInstructions", "setContent", "setHtml"].includes(String(candidate.action))) {
      issues.push(`probeOnly steps cannot use ${String(candidate.action)}`);
    }
    if (["fill", "fillIfVisible", "fillIfEmpty"].includes(String(candidate.action)) && typeof candidate.value === "string") {
      if (/\{\{(?:targetUrl|plainUrl|linkHtml|markdownLink|bbcodeLink|description)\}\}/.test(candidate.value)) {
        issues.push("probeOnly steps cannot write placement content");
      }
    }
  }
  return issues;
}

function validateAuthenticatedMappingSteps(steps: unknown[]) {
  const issues: string[] = [];
  const safeActions = new Set([
    "goto",
    "gotoIfSelectorMissing",
    "waitForSelector",
    "waitForURL",
    "waitForTimeout",
    "screenshot",
    "assertUrlContains",
    "assertPageContains",
    "assertTextContains",
    "assertAttributeContains",
    "manualReview",
    "manualReviewIfSelector",
    "authenticateWithAssignedCredentials",
    "verifyAuthenticatedMappingSession",
    "openAuthenticatedNavigation",
    "discoverAuthenticatedProfileEditor",
    "openCareerPortalAOwnedCompany",
    "openDleProfileEdit",
    "capturePostRegistrationEvidence",
    "saveCurrentUrl"
  ]);
  const authIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "authenticateWithAssignedCredentials");
  const navigationIndex = steps.findIndex((step) => ["openAuthenticatedNavigation", "discoverAuthenticatedProfileEditor", "openDleProfileEdit", "openCareerPortalAOwnedCompany"].includes(
    String((step as { action?: unknown })?.action)
  ));
  const evidenceIndex = steps.findIndex((step) => (step as { action?: unknown })?.action === "capturePostRegistrationEvidence");
  if (authIndex < 0) issues.push("mappingOnly steps must include authenticateWithAssignedCredentials");
  if (navigationIndex >= 0 && navigationIndex <= authIndex) {
    issues.push("mappingOnly steps must open observed navigation after authentication");
  }
  const evidencePrerequisite = navigationIndex >= 0 ? navigationIndex : authIndex;
  if (evidenceIndex < 0 || evidenceIndex <= evidencePrerequisite) {
    issues.push(navigationIndex >= 0
      ? "mappingOnly steps must capture authenticated evidence after navigation"
      : "mappingOnly steps must capture authenticated evidence after authentication");
  }
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const candidate = step as Record<string, unknown>;
    if (!safeActions.has(String(candidate.action))) {
      issues.push(`mappingOnly steps cannot use ${String(candidate.action)}`);
    }
  }
  return issues;
}

function requireString(input: Record<string, unknown>, key: string, prefix: string, issues: string[]) {
  if (typeof input[key] !== "string" || input[key] === "") issues.push(`${prefix}.${key} must be a non-empty string`);
}

function requireLocator(input: Record<string, unknown>, key: string, prefix: string, issues: string[]) {
  issues.push(...validatePlaywrightLocatorInput(input[key], `${prefix}.${key}`));
}

function requireSaveAs(input: Record<string, unknown>, prefix: string, issues: string[]) {
  if (input.saveAs !== "profileUrl" && input.saveAs !== "placedUrl") issues.push(`${prefix}.saveAs must be profileUrl or placedUrl`);
}

function validateOptionalErrorType(input: Record<string, unknown>, prefix: string, issues: string[]) {
  if (input.errorType !== undefined && (typeof input.errorType !== "string" || input.errorType === "")) {
    issues.push(`${prefix}.errorType must be a non-empty string`);
  }
}

function validateOptionalLoginCaptcha(input: Record<string, unknown>, prefix: string, issues: string[]) {
  if (input.allowLoginCaptcha !== undefined && typeof input.allowLoginCaptcha !== "boolean") {
    issues.push(`${prefix}.allowLoginCaptcha must be boolean`);
  }
  if (input.captchaProvider !== undefined && !CAPTCHA_PROVIDERS.has(String(input.captchaProvider))) {
    issues.push(`${prefix}.captchaProvider must be capmonster, capguru or rucaptcha`);
  }
  if (input.captchaProvider !== undefined && input.allowLoginCaptcha !== true) {
    issues.push(`${prefix}.captchaProvider requires allowLoginCaptcha=true`);
  }
}

function validateCaptchaSolveFields(
  input: Record<string, unknown>,
  prefix: string,
  issues: string[],
  kind?: CaptchaChallengeKind
) {
  if (kind && EXTENDED_RUNTIME_CAPTCHA_KINDS.has(kind)) {
    for (const key of Object.keys(input)) {
      if (!EXTENDED_RUNTIME_CAPTCHA_FIELDS.has(key)) {
        issues.push(`${prefix}.${key} is runtime-only for ${kind} and must not be persisted`);
      }
    }
  }
  if (input.siteKey !== undefined && typeof input.siteKey !== "string") issues.push(`${prefix}.siteKey must be a string`);
  if (input.siteKeySelector !== undefined && typeof input.siteKeySelector !== "string") issues.push(`${prefix}.siteKeySelector must be a string`);
  if (input.responseSelector !== undefined && typeof input.responseSelector !== "string") issues.push(`${prefix}.responseSelector must be a string`);
  if (input.provider !== undefined && !CAPTCHA_PROVIDERS.has(String(input.provider))) {
    issues.push(`${prefix}.provider must be capmonster, capguru or rucaptcha`);
  } else if (kind) {
    validateCaptchaProviderCompatibility(input.provider, kind, prefix, issues);
  }
  if (input.fallbackEnabled !== undefined && typeof input.fallbackEnabled !== "boolean") issues.push(`${prefix}.fallbackEnabled must be boolean`);
  if (input.optional !== undefined && typeof input.optional !== "boolean") issues.push(`${prefix}.optional must be boolean`);
  validateOptionalPositiveInteger(input, "timeoutMs", prefix, issues);
  validateOptionalPositiveInteger(input, "pollIntervalMs", prefix, issues);
}

function validateCaptchaProviderCompatibility(
  provider: unknown,
  kind: CaptchaChallengeKind,
  prefix: string,
  issues: string[]
) {
  if (provider === undefined || !CAPTCHA_PROVIDERS.has(String(provider))) return;
  if (!isCaptchaProviderCompatible(provider as CaptchaProvider, kind)) {
    issues.push(`${prefix}.provider ${String(provider)} does not support ${kind}`);
  }
}

function validateOptionalPositiveInteger(input: Record<string, unknown>, key: string, prefix: string, issues: string[]) {
  if (input[key] !== undefined) requirePositiveInteger(input, key, prefix, issues);
}

function requirePositiveInteger(input: Record<string, unknown>, key: string, prefix: string, issues: string[]) {
  const value = input[key];
  if (!Number.isInteger(value) || (value as number) <= 0) issues.push(`${prefix}.${key} must be a positive integer`);
}

function isStringArray(input: unknown): boolean {
  return Array.isArray(input) && input.every((item) => typeof item === "string");
}
