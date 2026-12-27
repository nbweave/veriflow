import {
  CAPTCHA_CHALLENGE_KINDS,
  type CaptchaChallengeKind
} from "@veriflow/shared";

export interface CaptchaRequirements {
  kinds: CaptchaChallengeKind[];
  unknown: boolean;
  source: "scenario" | "analysis" | "unknown";
}

const CAPTCHA_KIND_SET = new Set<string>(CAPTCHA_CHALLENGE_KINDS);
const LEGACY_TOKEN_CAPTCHA_KINDS = new Set<CaptchaChallengeKind>([
  "turnstile",
  "recaptcha_v2",
  "recaptcha_v2_enterprise",
  "recaptcha_v3",
  "hcaptcha"
]);
const EXTENDED_CAPTCHA_KINDS = new Set<CaptchaChallengeKind>([
  "cloudflare_challenge",
  "cloudflare_waiting_room",
  "geetest_v3",
  "geetest_v4",
  "datadome",
  "aws_waf",
  "funcaptcha"
]);

export function isCaptchaChallengeKind(value: unknown): value is CaptchaChallengeKind {
  return typeof value === "string" && CAPTCHA_KIND_SET.has(value);
}

/**
 * Reads only stable CAPTCHA intent from a persisted scenario. Dynamic
 * challenge material is deliberately not part of this contract and must be
 * detected by the worker immediately before provider dispatch.
 */
export function captchaRequirementsFromScenario(schema: unknown): CaptchaRequirements {
  const candidate = record(schema);
  const steps = Array.isArray(candidate?.steps) ? candidate.steps : [];
  const kinds: CaptchaChallengeKind[] = [];
  let solveStepObserved = false;
  let unknown = false;

  for (const rawStep of steps) {
    const step = record(rawStep);
    if (!step) continue;
    if (step.action === "solveTurnstile") {
      solveStepObserved = true;
      kinds.push("turnstile");
    } else if (step.action === "solveImageCaptcha") {
      solveStepObserved = true;
      kinds.push("image_to_text");
    } else if (step.action === "solveCaptcha") {
      solveStepObserved = true;
      if (isCaptchaChallengeKind(step.kind) && LEGACY_TOKEN_CAPTCHA_KINDS.has(step.kind)) kinds.push(step.kind);
      else unknown = true;
    } else if (step.action === "solveExtendedCaptcha") {
      solveStepObserved = true;
      if (isCaptchaChallengeKind(step.kind) && EXTENDED_CAPTCHA_KINDS.has(step.kind)) kinds.push(step.kind);
      else unknown = true;
    }
  }

  return {
    kinds: uniqueKinds(kinds),
    unknown,
    source: solveStepObserved ? "scenario" : "unknown"
  };
}

/**
 * Conservative analysis fallback. Only explicit provider/product labels are
 * promoted to a kind. Generic Cloudflare challenge pages and generic
 * "captcha" text remain unknown instead of promising a provider route.
 */
export function captchaRequirementsFromAnalysis(analysis: unknown): CaptchaRequirements {
  const text = safeJsonText(analysis);
  const kinds: CaptchaChallengeKind[] = [];

  if (/cloudflare[_ -]?waiting[_ -]?room|__cfwaitingroom/i.test(text)) kinds.push("cloudflare_waiting_room");
  if (/cloudflare_challenge|cloudflare[- ]challenge|cf_clearance|cf-chl-/i.test(text)) kinds.push("cloudflare_challenge");
  if (/geetest[_ -]?(?:v|version)?4|geetest4/i.test(text)) kinds.push("geetest_v4");
  else if (/geetest[_ -]?(?:v|version)?3|geetest3/i.test(text)) kinds.push("geetest_v3");
  if (/\bdatadome\b/i.test(text)) kinds.push("datadome");
  if (/aws[_ -]?waf|aws-waf-token/i.test(text)) kinds.push("aws_waf");
  if (/funcaptcha|arkose(?:labs)?/i.test(text)) kinds.push("funcaptcha");
  if (/recaptcha_v2_enterprise|recaptcha[^a-z0-9]*(?:v?2)?[^a-z0-9]*enterprise/i.test(text)) {
    kinds.push("recaptcha_v2_enterprise");
  } else if (/recaptcha_v3|recaptcha[^a-z0-9]*v?3/i.test(text)) {
    kinds.push("recaptcha_v3");
  } else if (/recaptcha_v2|recaptcha[^a-z0-9]*v?2/i.test(text)) {
    kinds.push("recaptcha_v2");
  }
  if (/\bturnstile\b|cf-turnstile/i.test(text)) kinds.push("turnstile");
  if (/\bhcaptcha\b|h-captcha/i.test(text)) kinds.push("hcaptcha");
  if (/image_to_text|image[_ -]?captcha|captchaimage|visual-confirmation/i.test(text)) kinds.push("image_to_text");

  const explicitKinds = uniqueKinds(kinds);
  return {
    kinds: explicitKinds,
    unknown: explicitKinds.length === 0 && hasCaptchaEvidence(text),
    source: explicitKinds.length > 0 ? "analysis" : "unknown"
  };
}

export function resolveCaptchaRequirements(schema: unknown, analysis: unknown): CaptchaRequirements {
  const scenario = captchaRequirementsFromScenario(schema);
  if (scenario.source === "scenario") return scenario;
  return captchaRequirementsFromAnalysis(analysis);
}

function hasCaptchaEvidence(text: string) {
  return /captcha|botchallenge|bot_challenge|challenge-platform|challenges\.cloudflare\.com|verify (?:that )?you are human|checking your browser/i.test(text);
}

function uniqueKinds(kinds: CaptchaChallengeKind[]) {
  return [...new Set(kinds)].sort() as CaptchaChallengeKind[];
}

function safeJsonText(value: unknown) {
  try {
    return JSON.stringify(value).toLowerCase();
  } catch {
    return "";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
