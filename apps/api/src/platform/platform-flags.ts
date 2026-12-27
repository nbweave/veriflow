import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export const PLATFORM_FEATURE_FLAG_NAMES = [
  "AI_PROVIDER_ENABLED",
  "BROWSER_EXECUTION_ENABLED",
  "REGISTRATION_MUTATION_ENABLED",
  "PLACEMENT_MUTATION_ENABLED",
  "VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED",
  "LEGACY_EXECUTOR_ENABLED",
  "VNEXT_SHADOW_ENABLED",
  "VNEXT_LIVE_COHORT_ENABLED",
  "NEW_PLATFORM_PIPELINE",
  "NEW_ADAPTER_RESOLVER",
  "NEW_PLATFORM_UI",
  "PLATFORM_CANARY_EXECUTION",
  "PLATFORM_PRODUCTION_CANARY",
  "AUTHENTICATED_READONLY_DISCOVERY",
  "AI_EVIDENCE_ACQUISITION_ENABLED",
  "AI_ADAPTER_AUTO_PROMOTION"
] as const;

const LEGACY_PLATFORM_FLAG_ROLES = {
  AI_SITE_CLASSIFICATION: "AI_PROVIDER_ENABLED",
  AI_ADAPTER_DRAFTING: "AI_PROVIDER_ENABLED",
  AI_READONLY_ENRICHMENT: "AI_EVIDENCE_ACQUISITION_ENABLED",
  AI_FACTORY_RESEARCH_BATCH: "VNEXT_SHADOW_ENABLED",
  REGISTRATION_RESOURCE_ALLOCATION_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_FIELD_PROVISIONING_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_PREPARATION_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_READINESS_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_CAPTCHA_EVIDENCE_ACQUISITION_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_CAPTCHA_SOLVER_READINESS_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_EXECUTION_APPROVAL_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_MAIL_RESERVATION_ENABLED: "REGISTRATION_MUTATION_ENABLED",
  REGISTRATION_BROWSER_EXECUTION_ENABLED: "BROWSER_EXECUTION_ENABLED",
  ANONYMOUS_BROWSER_OBSERVATION: "BROWSER_EXECUTION_ENABLED",
  ANONYMOUS_LOGIN_FORM_OBSERVATION: "BROWSER_EXECUTION_ENABLED",
  AI_ADAPTER_SANDBOX_TEST: false,
  AI_ADAPTER_GENERATION: false
} as const;

export type PlatformFeatureFlagName = typeof PLATFORM_FEATURE_FLAG_NAMES[number];
export type PlatformFeatureFlags = Record<PlatformFeatureFlagName, boolean>;
export type LegacyPlatformFlagName = keyof typeof LEGACY_PLATFORM_FLAG_ROLES;
export type PlatformFlagInputName = PlatformFeatureFlagName | LegacyPlatformFlagName;

export function parsePlatformFeatureFlags(source: Record<string, unknown>): PlatformFeatureFlags {
  return Object.fromEntries(PLATFORM_FEATURE_FLAG_NAMES.map((name) => [name, parseBoolean(source[name], name)])) as PlatformFeatureFlags;
}

export function validatePlatformConfiguration(source: Record<string, unknown>) {
  parsePlatformFeatureFlags(source);
  return source;
}

function parseBoolean(value: unknown, name: string) {
  if (value === undefined || value === "") return false;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

@Injectable()
export class PlatformFlagsService {
  constructor(private readonly config: ConfigService) {}

  enabled(flag: PlatformFlagInputName) {
    const role = LEGACY_PLATFORM_FLAG_ROLES[flag as LegacyPlatformFlagName];
    if (typeof role === "boolean") return role;
    const canonical = role ?? flag as PlatformFeatureFlagName;
    return parseBoolean(this.config.get<string>(canonical), canonical);
  }

  all() {
    return parsePlatformFeatureFlags(Object.fromEntries(
      PLATFORM_FEATURE_FLAG_NAMES.map((name) => [name, this.config.get<string>(name)])
    ));
  }

  assertPipelineEnabled() {
    // Kept as a compatibility seam for legacy callers. DomainJourney owns
    // progression from research to execution, so a global "pipeline ready"
    // switch must not strand an otherwise valid domain in a manual state.
  }
}
