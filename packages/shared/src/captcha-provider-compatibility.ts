/**
 * The single compatibility policy for the CAPTCHA solver providers used by
 * the API planner and worker dispatcher.  Keep provider capabilities here so
 * a planning report cannot advertise a route the worker will refuse to send.
 */
export const CAPTCHA_PROVIDER_ORDER = ["capmonster", "capguru", "rucaptcha"] as const;
export type CaptchaProvider = typeof CAPTCHA_PROVIDER_ORDER[number];

export function isCaptchaProvider(value: unknown): value is CaptchaProvider {
  return typeof value === "string" && CAPTCHA_PROVIDER_ORDER.some((provider) => provider === value);
}

export const CAPTCHA_PROVIDER_API_KEY: Record<CaptchaProvider, string> = {
  capmonster: "CAPMONSTER_API_KEY",
  capguru: "CAPGURU_API_KEY",
  rucaptcha: "RUCAPTCHA_API_KEY",
};

export const CAPTCHA_CHALLENGE_KINDS = [
  "turnstile",
  "recaptcha_v2",
  "recaptcha_v2_enterprise",
  "recaptcha_v3",
  "recaptcha_click",
  "image_grid_click",
  "visual_click_coordinates",
  "hcaptcha",
  "image_to_text",
  "cloudflare_challenge",
  "cloudflare_waiting_room",
  "geetest_v3",
  "geetest_v4",
  "datadome",
  "aws_waf",
  "funcaptcha"
] as const;
export type CaptchaChallengeKind = typeof CAPTCHA_CHALLENGE_KINDS[number];

const PROVIDERS_BY_KIND: Record<CaptchaChallengeKind, readonly CaptchaProvider[]> = {
  // Cap.Guru currently marks Turnstile as temporarily unavailable. Keep the
  // route fail-closed instead of spending a job attempt on an endpoint the
  // provider explicitly does not offer.
  turnstile: ["capmonster", "rucaptcha"],
  recaptcha_v2: ["capmonster", "capguru", "rucaptcha"],
  recaptcha_v2_enterprise: ["capmonster", "rucaptcha"],
  recaptcha_v3: ["capmonster", "capguru", "rucaptcha"],
  recaptcha_click: ["capmonster", "rucaptcha"],
  // RuCaptcha GridTask is documented for arbitrary grids. Cap.Guru recap/oth
  // and CapMonster's task-specific models are not generic image contracts.
  image_grid_click: ["rucaptcha"],
  // One exact bounded screenshot may be solved as raw click coordinates. The
  // worker revalidates its pixel and node binding before applying any point.
  visual_click_coordinates: ["rucaptcha"],
  // None of the configured providers currently documents an hCaptcha token route.
  // Cap.Guru lists hCaptcha only for click recognition, which is not
  // compatible with the single-token browser injection contract used here.
  // Keep this fail-closed so the planner never spends on a token task that the
  // provider's current capability table explicitly marks unsupported.
  hcaptcha: [],
  image_to_text: ["capmonster", "capguru", "rucaptcha"],
  cloudflare_challenge: ["capmonster"],
  cloudflare_waiting_room: ["capmonster"],
  geetest_v3: ["capmonster", "rucaptcha"],
  geetest_v4: ["capmonster", "rucaptcha"],
  datadome: ["capmonster"],
  aws_waf: ["capmonster"],
  funcaptcha: ["capmonster", "rucaptcha"]
};

export interface CaptchaProviderRoute {
  /** Compatible configured providers in deterministic attempt order. */
  providers: CaptchaProvider[];
  /** Configured providers that were deliberately excluded by this policy. */
  incompatibleProviders: CaptchaProvider[];
  primary?: CaptchaProvider;
  fallback?: CaptchaProvider;
}

export interface CaptchaProviderCompatibilityContext {
  /** Enterprise must use a provider with a documented Enterprise task. */
  recaptchaV3Enterprise?: boolean;
  /** Non-default loading domain requires a documented parameter mapping. */
  recaptchaApiDomain?: "google.com" | "recaptcha.net";
}

export function isCaptchaProviderCompatible(
  provider: CaptchaProvider,
  kind: CaptchaChallengeKind,
  context: CaptchaProviderCompatibilityContext = {}
) {
  if (kind.startsWith("recaptcha_") && context.recaptchaApiDomain === "recaptcha.net" && provider !== "rucaptcha") return false;
  if (kind === "recaptcha_v3" && context.recaptchaV3Enterprise) return provider === "capmonster" || provider === "rucaptcha";
  return PROVIDERS_BY_KIND[kind].includes(provider);
}

export function supportedCaptchaKindsForProvider(provider: CaptchaProvider): CaptchaChallengeKind[] {
  return CAPTCHA_CHALLENGE_KINDS.filter((kind) => isCaptchaProviderCompatible(provider, kind));
}

export function incompatibleCaptchaKindsForProvider(
  provider: CaptchaProvider,
  kinds: CaptchaChallengeKind | readonly CaptchaChallengeKind[]
) {
  const requiredKinds = [...new Set(Array.isArray(kinds) ? kinds : [kinds])];
  return requiredKinds.filter((kind) => !isCaptchaProviderCompatible(provider, kind));
}

/**
 * Resolves one or more CAPTCHA kinds against the configured providers.  A
 * provider must support every supplied kind; this prevents a mixed challenge
 * from being routed to a provider that can solve only part of it.
 */
export function selectCaptchaProviderRoute(
  kinds: CaptchaChallengeKind | readonly CaptchaChallengeKind[],
  availableProviders: readonly CaptchaProvider[] = CAPTCHA_PROVIDER_ORDER,
  preferredProvider?: CaptchaProvider,
  context: CaptchaProviderCompatibilityContext = {}
): CaptchaProviderRoute {
  const requiredKinds = [...new Set(Array.isArray(kinds) ? kinds : [kinds])];
  const available = CAPTCHA_PROVIDER_ORDER.filter((provider) => availableProviders.includes(provider));
  const ordered = preferredProvider && available.includes(preferredProvider)
    ? [preferredProvider, ...available.filter((provider) => provider !== preferredProvider)]
    : available;
  const providers = ordered.filter((provider) => requiredKinds.every((kind) => isCaptchaProviderCompatible(provider, kind, context)));
  const incompatibleProviders = ordered.filter((provider) => !providers.includes(provider));

  return {
    providers,
    incompatibleProviders,
    ...(providers[0] ? { primary: providers[0] } : {}),
    ...(providers[1] ? { fallback: providers[1] } : {})
  };
}

export function captchaProviderIncompatibilityReason(
  provider: CaptchaProvider,
  kind: CaptchaChallengeKind,
  context: CaptchaProviderCompatibilityContext = {}
) {
  if (isCaptchaProviderCompatible(provider, kind, context)) return undefined;
  if (kind.startsWith("recaptcha_") && context.recaptchaApiDomain === "recaptcha.net" && provider !== "rucaptcha") {
    return `${provider} adapter has no confirmed recaptcha.net parameter mapping; provider dispatch is blocked`;
  }
  if (provider === "capguru" && kind === "recaptcha_v3" && context.recaptchaV3Enterprise) {
    return "Cap.Guru token API does not document reCAPTCHA v3 Enterprise support; provider dispatch is blocked";
  }
  if (provider === "capmonster" && kind === "hcaptcha") {
    return "CapMonster does not document an hCaptcha token task; provider dispatch is blocked";
  }
  if (provider === "capguru" && kind === "hcaptcha") {
    return "Cap.Guru supports hCaptcha click recognition, not the token contract required by this worker; provider dispatch is blocked";
  }
  if (provider === "capguru" && kind === "recaptcha_v2_enterprise") {
    return "Cap.Guru token API does not document reCAPTCHA v2 Enterprise support; provider dispatch is blocked";
  }
  if (provider === "capguru") {
    return `Cap.Guru API does not document ${kind} support; provider dispatch is blocked`;
  }
  return `${provider} is incompatible with ${kind}; provider dispatch is blocked`;
}
