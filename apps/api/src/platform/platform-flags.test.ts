import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ConfigService } from "@nestjs/config";
import { describe, expect, it } from "vitest";
import {
  PLATFORM_FEATURE_FLAG_NAMES,
  PlatformFlagsService,
  parsePlatformFeatureFlags,
  validatePlatformConfiguration
} from "./platform-flags";

const EXPECTED_FLAGS = [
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

const RETIRED_EXECUTION_GATES = [
  "PUBLIC_VERIFICATION_REQUIRED",
  "CLEAN_LOGIN_REQUIRED",
  "AI_REASONER_ENABLED",
  "AI_SITE_CLASSIFICATION",
  "AI_ADAPTER_DRAFTING",
  "AI_READONLY_ENRICHMENT",
  "AI_FACTORY_RESEARCH_BATCH",
  "REGISTRATION_RESOURCE_ALLOCATION_ENABLED",
  "REGISTRATION_FIELD_PROVISIONING_ENABLED",
  "REGISTRATION_PREPARATION_ENABLED",
  "REGISTRATION_READINESS_ENABLED",
  "REGISTRATION_CAPTCHA_EVIDENCE_ACQUISITION_ENABLED",
  "REGISTRATION_CAPTCHA_SOLVER_READINESS_ENABLED",
  "REGISTRATION_EXECUTION_APPROVAL_ENABLED",
  "REGISTRATION_MAIL_RESERVATION_ENABLED",
  "REGISTRATION_BROWSER_EXECUTION_ENABLED",
  "ANONYMOUS_BROWSER_OBSERVATION",
  "ANONYMOUS_LOGIN_FORM_OBSERVATION",
  "AI_ADAPTER_SANDBOX_TEST",
  "AI_ADAPTER_GENERATION",
  "LEARNING_WAVES_ENABLED",
  "AUTHENTICATED_PLACEMENT_VERIFICATION_ENABLED",
  "CROWD_WRITE_ENABLED",
  "AI_READONLY_ENRICHMENT_PLAYWRIGHT",
  "QUEUE_ADMISSION_ENABLED",
  "LEARNING_PREFLIGHT_BROWSER",
  "LEARNING_PREFLIGHT_REVEAL_SIGNUP_MODALS",
  "LEARNING_PREFLIGHT_ALLOW_UNSCOPED_PROXIES",
  "PUBLIC_REGISTRATION_AUTORUN_ENABLED",
  "PUBLIC_REGISTRATION_AUTORUN_ALLOW_CAPTCHA",
  "PUBLIC_REGISTRATION_AUTORUN_ALLOW_PLACEMENT_WRITES",
  "STAGED_COORDINATOR_EXECUTE",
  "STAGED_COORDINATOR_MUTATION_ENABLED",
  "PUBLIC_REGISTRATION_DISCOVERY_ENABLED",
  "PUBLIC_REGISTRATION_PERMISSION_APPLY",
  "PUBLIC_REGISTRATION_OPERATOR_ACK",
  "LEGACY_OPENAI_CONTENT_ENABLED",
  "LEGACY_OPENAI_ERROR_DIAGNOSTICS_ENABLED",
  "SCENARIO_LEARNING_AI_ENABLED",
  "DISCOVERY_QUEUE_ENABLED",
  "SPRINT500_EXISTING_ACCOUNT_RECOVERY_ENABLED",
  "URL_TO_ACTIVE_CAPTCHA_ENABLED",
  "URL_TO_ACTIVE_CAPTCHA_FALLBACK_ENABLED"
] as const;

describe("platform feature flags", () => {
  it("exposes exactly the canonical execution gates and defaults all of them off", () => {
    expect(PLATFORM_FEATURE_FLAG_NAMES).toEqual(EXPECTED_FLAGS);
    expect(parsePlatformFeatureFlags({})).toEqual(Object.fromEntries(EXPECTED_FLAGS.map((name) => [name, false])));
  });

  it("rejects malformed canonical configuration", () => {
    expect(() => validatePlatformConfiguration({ NEW_PLATFORM_PIPELINE: "yes" })).toThrow(/true or false/);
  });

  it.each(RETIRED_EXECUTION_GATES)("keeps retired execution gate %s inert during migration", (name) => {
    expect(parsePlatformFeatureFlags({ [name]: "true" })).toEqual(
      Object.fromEntries(EXPECTED_FLAGS.map((flag) => [flag, false]))
    );
  });

  it("maps legacy aliases to their canonical kill switches", () => {
    const flags = new PlatformFlagsService(new ConfigService({
      AI_PROVIDER_ENABLED: "true",
      AI_EVIDENCE_ACQUISITION_ENABLED: "false",
      AI_SITE_CLASSIFICATION: "false",
      BROWSER_EXECUTION_ENABLED: "true",
      REGISTRATION_BROWSER_EXECUTION_ENABLED: "false",
      AI_ADAPTER_SANDBOX_TEST: "true"
    }));

    expect(flags.enabled("AI_SITE_CLASSIFICATION")).toBe(true);
    expect(flags.enabled("AI_READONLY_ENRICHMENT")).toBe(false);
    expect(flags.enabled("REGISTRATION_BROWSER_EXECUTION_ENABLED")).toBe(true);
    expect(flags.enabled("AI_ADAPTER_SANDBOX_TEST")).toBe(false);
  });

  it("keeps canonical runtime switches fail-closed", () => {
    const flags = new PlatformFlagsService(new ConfigService({
      AI_PROVIDER_ENABLED: "false",
      AI_EVIDENCE_ACQUISITION_ENABLED: "true"
    }));

    expect(flags.enabled("AI_READONLY_ENRICHMENT")).toBe(true);
    expect(flags.enabled("AI_SITE_CLASSIFICATION")).toBe(false);
  });

  it("documents every remaining gate with an owner and removal milestone and omits retired gates", () => {
    const example = readFileSync(resolve(__dirname, "../../../../.env.example"), "utf8");
    for (const name of EXPECTED_FLAGS) {
      expect(example.match(new RegExp(`^${name}=`, "gm"))).toHaveLength(1);
      expect(example).toMatch(new RegExp(`# Owner: [^\\n]+; Removal: [^\\n]+\\n${name}=false`));
    }
    for (const name of RETIRED_EXECUTION_GATES) {
      expect(example).not.toMatch(new RegExp(`^${name}=`, "m"));
    }
    expect(example).not.toMatch(/^AI_REASONER_MAX_(?:USD|OUTPUT_TOKENS)=/m);
  });
});
