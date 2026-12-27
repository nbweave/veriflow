import {
  selectCaptchaProviderRoute,
  type CaptchaChallengeKind
} from "@veriflow/shared";
import {
  hasPositiveFiniteCaptchaBalance,
  type CaptchaProviderHealth,
  type CaptchaProviderId,
  type CaptchaProviderHealthSummary
} from "../config/captcha-provider-health";
import { captchaRequirementsFromScenario } from "./captcha-control-plane";
import type { SiteCandidateRoute } from "./site-candidate-scan";

export interface CaptchaAutoLearnDecision {
  enabled: boolean;
  provider?: CaptchaProviderId;
  reason: string;
}

export interface ScenarioCaptchaUpgradeResult {
  schema: unknown;
  changed: boolean;
  reason: string;
  blocked?: boolean;
}

export interface ScenarioCaptchaUpgradeOptions {
  fallbackEnabled?: boolean;
}

const CAPTCHA_ONLY_REASONS = new Set(["registration_blocker:captcha", "strict_signal:captcha", "strict_signal:bot_challenge"]);
const CAPTCHA_SOLVE_ACTIONS = new Set(["solveCaptcha", "solveExtendedCaptcha", "solveTurnstile", "solveImageCaptcha"]);

export function chooseCaptchaAutoLearnProvider(
  health: CaptchaProviderHealthSummary,
  preferredProvider?: CaptchaProviderId,
  requiredKinds: readonly CaptchaChallengeKind[] = []
): CaptchaAutoLearnDecision {
  const healthyProviders = (["capmonster", "capguru", "rucaptcha"] as const).filter((provider) =>
    provider === "rucaptcha" ? Boolean(health.ruCaptcha && isCaptchaProviderUsable(health.ruCaptcha))
      : isCaptchaProviderUsable(provider === "capmonster" ? health.capMonster : health.capGuru)
  );
  const route = requiredKinds.length > 0
    ? selectCaptchaProviderRoute(requiredKinds, healthyProviders, preferredProvider)
    : selectCaptchaProviderRoute([], healthyProviders, preferredProvider);
  const provider = route.primary;
  if (provider) {
    const result = provider === "rucaptcha" ? health.ruCaptcha! : provider === "capmonster" ? health.capMonster : health.capGuru;
    return {
      enabled: true,
      provider,
      reason: `${result.name} available and compatible${result.balance ? ` balance=${result.balance}` : ""}`
    };
  }

  return {
    enabled: false,
    reason: requiredKinds.length > 0
      ? `No healthy CAPTCHA provider supports ${requiredKinds.join(", ")}`
      : "No CAPTCHA provider is available"
  };
}

export function canAutoLearnCaptchaRoute(route: SiteCandidateRoute, reasons: string[], decision: CaptchaAutoLearnDecision): boolean {
  return route === "captcha_review" && decision.enabled && hasOnlyCaptchaReasons(reasons);
}

export function hasOnlyCaptchaReasons(reasons: string[]): boolean {
  return reasons.length > 0 && reasons.every((reason) => CAPTCHA_ONLY_REASONS.has(reason));
}

export function upgradeScenarioSchemaForCaptcha(
  schema: unknown,
  provider?: CaptchaProviderId,
  options: ScenarioCaptchaUpgradeOptions = {}
): ScenarioCaptchaUpgradeResult {
  const record = readRecord(schema);
  const steps = Array.isArray(record?.steps) ? record.steps : null;
  if (!record || record.kind !== "playwright_steps" || !steps) {
    return { schema, changed: false, reason: "schema_not_playwright_steps" };
  }

  const requirements = captchaRequirementsFromScenario(schema);
  if (provider && requirements.kinds.length > 0) {
    const route = selectCaptchaProviderRoute(requirements.kinds, [provider], provider);
    if (!route.primary) {
      return {
        schema,
        changed: false,
        blocked: true,
        reason: `captcha_provider_incompatible:${provider}:${requirements.kinds.join(",")}`
      };
    }
  }

  if (steps.some((step) => readRecord(step)?.action === "completeWoWonderPasswordRecovery")) {
    let changed = false;
    const upgradedSteps = steps.map((step) => {
      const candidate = readRecord(step);
      if (candidate?.action !== "completeWoWonderPasswordRecovery") return step;
      const timeoutMs = Math.max(Number(candidate.timeoutMs) || 0, 300_000);
      if (candidate.captchaProvider === provider && candidate.timeoutMs === timeoutMs) return step;
      changed = true;
      return {
        ...candidate,
        ...(provider ? { captchaProvider: provider } : {}),
        timeoutMs
      };
    });
    return changed
      ? {
          schema: { ...record, steps: upgradedSteps, autoLearnerCaptcha: true },
          changed: true,
          reason: "password_recovery_captcha_provider_enabled"
        }
      : { schema, changed: false, reason: "password_recovery_captcha_provider_already_enabled" };
  }

  if (["captcha_registration_fresh_login_resume_v1", "generic_fresh_login_resume_v1"].includes(String(record.registrationAdapter))) {
    const upgraded = enableFreshLoginCaptcha(steps, provider);
    return upgraded.changed
      ? {
          schema: { ...record, steps: upgraded.steps, autoLearnerCaptcha: true },
          changed: true,
          reason: "fresh_login_captcha_provider_enabled"
        }
      : { schema, changed: false, reason: "fresh_login_captcha_provider_already_enabled" };
  }

  let changed = false;
  const providerSteps = steps.map((step) => {
    const stepRecord = readRecord(step);
    if (!isCaptchaSolveStep(stepRecord)) return step;
    const upgraded = captchaSolveStepWithProvider(stepRecord, provider, options);
    if (upgraded !== stepRecord) changed = true;
    return upgraded;
  });
  const freshLogin = enableFreshLoginCaptcha(providerSteps, provider);
  if (freshLogin.changed) changed = true;
  const nextSteps = freshLogin.steps;

  if (nextSteps.some((step) => isCaptchaSolveStep(readRecord(step)))) {
    const withoutRedundantGuards = nextSteps.filter((step) => !isCaptchaManualReviewStep(step));
    const guardsRemoved = withoutRedundantGuards.length !== nextSteps.length;
    const positioned = positionCaptchaSolveBeforeRegistrationSubmit(withoutRedundantGuards);
    return changed || guardsRemoved || positioned.changed
      ? {
          schema: { ...record, steps: positioned.steps, autoLearnerCaptcha: true },
          changed: true,
          reason: positioned.changed
            ? "captcha_solve_positioned_before_registration_submit"
            : guardsRemoved
            ? "captcha_provider_set_and_redundant_guards_removed"
            : "captcha_provider_set"
        }
      : { schema, changed: false, reason: "captcha_solve_already_present" };
  }

  const captchaGuardIndexes = nextSteps
    .map((step, index) => isCaptchaManualReviewStep(step) ? index : -1)
    .filter((index) => index >= 0);
  const solveStep = buildSolveCaptchaStep(provider, options);

  if (captchaGuardIndexes.length > 0) {
    const solveAt = captchaGuardIndexes[captchaGuardIndexes.length - 1];
    const upgradedSteps = nextSteps.flatMap((step, index) => {
      if (!isCaptchaManualReviewStep(step)) return [step];
      return index === solveAt ? [solveStep] : [];
    });
    const positioned = positionCaptchaSolveBeforeRegistrationSubmit(upgradedSteps);
    return {
      schema: { ...record, steps: positioned.steps, autoLearnerCaptcha: true },
      changed: true,
      reason: positioned.changed
        ? "captcha_manual_review_replaced_and_positioned_before_registration_submit"
        : "captcha_manual_review_guards_replaced_with_provider_solve"
    };
  }

  const insertAt = Math.max(1, nextSteps.findIndex((step) => readRecord(step)?.action === "goto") + 1);
  const positioned = positionCaptchaSolveBeforeRegistrationSubmit([
    ...nextSteps.slice(0, insertAt),
    solveStep,
    ...nextSteps.slice(insertAt)
  ]);
  return {
    schema: { ...record, steps: positioned.steps, autoLearnerCaptcha: true },
    changed: true,
    reason: positioned.changed
      ? "captcha_provider_solve_inserted_before_registration_submit"
      : "captcha_provider_solve_inserted"
  };
}

function positionCaptchaSolveBeforeRegistrationSubmit(steps: unknown[]) {
  const solveSteps = steps.filter((step) => isCaptchaSolveStep(readRecord(step)));
  if (solveSteps.length === 0) return { steps, changed: false };
  const firstSolve = solveSteps[0];
  const withoutSolve = steps.filter((step) => !isCaptchaSolveStep(readRecord(step)));
  const checkpointIndex = withoutSolve.findIndex((step) => readRecord(step)?.action === "registrationCheckpoint");
  let submitIndex = -1;
  if (checkpointIndex >= 0) {
    for (let index = checkpointIndex - 1; index >= 0; index -= 1) {
      if (isRegistrationSubmitAction(readRecord(withoutSolve[index])?.action)) {
        submitIndex = index;
        break;
      }
    }
  }
  if (submitIndex < 0) {
    return {
      steps: solveSteps.length === 1 ? steps : [firstSolve, ...withoutSolve],
      changed: solveSteps.length > 1
    };
  }
  const positioned = [
    ...withoutSolve.slice(0, submitIndex),
    firstSolve,
    ...withoutSolve.slice(submitIndex)
  ];
  return {
    steps: positioned,
    changed: solveSteps.length !== 1 || steps.indexOf(firstSolve) !== submitIndex
  };
}

function isRegistrationSubmitAction(input: unknown) {
  return ["click", "clickFirstVisible", "clickIfVisible", "submitForm", "submitDleRegistration"].includes(String(input ?? ""));
}

function enableFreshLoginCaptcha(steps: unknown[], provider?: CaptchaProviderId) {
  let changed = false;
  const upgradedSteps = steps.map((step) => {
    const candidate = readRecord(step);
    if (candidate?.action !== "verifyFreshAuthenticatedSession") return step;
    const timeoutMs = Math.max(Number(candidate.timeoutMs) || 0, 180_000);
    if (candidate.allowLoginCaptcha === true && candidate.captchaProvider === provider && candidate.timeoutMs === timeoutMs) {
      return step;
    }
    changed = true;
    return {
      ...candidate,
      allowLoginCaptcha: true,
      ...(provider ? { captchaProvider: provider } : {}),
      timeoutMs
    };
  });
  return { steps: upgradedSteps, changed };
}

function isCaptchaProviderUsable(health: CaptchaProviderHealth) {
  return health.status === "ok" && hasPositiveFiniteCaptchaBalance(health.balance);
}

function captchaSolveStepWithProvider(
  step: Record<string, unknown>,
  provider: CaptchaProviderId | undefined,
  options: ScenarioCaptchaUpgradeOptions
) {
  const providerChanged = Boolean(provider && step.provider !== provider);
  const canSetFallback = step.action === "solveCaptcha" || step.action === "solveExtendedCaptcha" || step.action === "solveTurnstile";
  const fallbackChanged = canSetFallback && options.fallbackEnabled !== undefined && step.fallbackEnabled !== options.fallbackEnabled;
  if (!providerChanged && !fallbackChanged) return step;
  return {
    ...step,
    ...(provider ? { provider } : {}),
    ...(!canSetFallback || options.fallbackEnabled === undefined ? {} : { fallbackEnabled: options.fallbackEnabled })
  };
}

function buildSolveCaptchaStep(provider?: CaptchaProviderId, options: ScenarioCaptchaUpgradeOptions = {}) {
  return {
    action: "solveCaptcha",
    siteKeySelector:
      ".cf-turnstile, .g-recaptcha, .h-captcha, [data-sitekey], [data-site-key], iframe[src*='turnstile'], iframe[src*='challenges.cloudflare.com'], iframe[src*='google.com/recaptcha'], iframe[src*='recaptcha.net/recaptcha'], iframe[src*='hcaptcha.com']",
    optional: true,
    ...(provider ? { provider } : {}),
    ...(options.fallbackEnabled === undefined ? {} : { fallbackEnabled: options.fallbackEnabled }),
    timeoutMs: 120_000,
    pollIntervalMs: 5_000
  };
}

function isCaptchaManualReviewStep(step: unknown) {
  const record = readRecord(step);
  if (record?.action !== "manualReviewIfSelector") return false;
  return /captcha|recaptcha|hcaptcha|turnstile|cf-chl|challenges\.cloudflare/i.test(`${record.selector ?? ""} ${record.message ?? ""} ${record.errorType ?? ""}`);
}

function isCaptchaSolveStep(step: Record<string, unknown> | null): step is Record<string, unknown> {
  return typeof step?.action === "string" && CAPTCHA_SOLVE_ACTIONS.has(step.action);
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}
