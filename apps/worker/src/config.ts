import type { RedisOptions } from "bullmq";
import { normalizeControlledPrivateHost, type BrowserPoolOptions } from "./browser-pool";
import { parseCanonicalControlledFixture, type CanonicalControlledFixture } from "./canonical-controlled-fixture";
import { parseCaptchaResourceDiagnosticPath } from "./captcha-resource-diagnostic";

export const DEFAULT_ADVANCED_CAPTCHA_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

export interface WorkerConfig {
  redisUrl: string;
  apiBaseUrl: string;
  callbackToken: string;
  buildCommit?: string;
  concurrency: number;
  artifactsDir: string;
  heartbeatFile: string;
  heartbeatIntervalMs: number;
  heartbeatMaxAgeMs: number;
  browserPool?: BrowserPoolOptions;
  traceSuccessSamplePercent?: number;
  browserExecutionEnabled?: boolean;
  registrationMutationEnabled?: boolean;
  placementMutationEnabled?: boolean;
  typedApiExecutionEnabled?: boolean;
  captchaResourceDiagnosticPath?: string;
  captchaProvider?: "capmonster" | "capguru" | "rucaptcha";
  advancedCaptchaUserAgent?: string;
  capMonsterApiKey?: string;
  capMonsterBaseUrl: string;
  capGuruApiKey?: string;
  capGuruBaseUrl: string;
  ruCaptchaApiKey?: string;
  ruCaptchaBaseUrl?: string;
  captchaBudgetMaxPercent?: number;
  captchaBudgetSafetyPercent?: number;
  captchaBudgetStatePath?: string;
  fulfillmentEmailVerificationMaxPolls?: number;
  canonicalControlledFixture?: CanonicalControlledFixture;
}

export function loadConfig(): WorkerConfig {
  const callbackToken = process.env.WORKER_CALLBACK_TOKEN;
  if (!callbackToken) throw new Error("WORKER_CALLBACK_TOKEN is required");
  const artifactsDir = process.env.WORKER_ARTIFACTS_DIR ?? `${process.cwd()}/../../artifacts`;
  const captchaResourceDiagnosticPath = parseCaptchaResourceDiagnosticPath(process.env.VNEXT_CAPTCHA_RESOURCE_DIAGNOSTIC_PATH);
  const controlledPrivateHosts = parseControlledPrivateHosts(process.env.WORKER_CONTROLLED_PRIVATE_HOSTS);
  const canonicalControlledFixture = parseCanonicalControlledFixture(process.env, controlledPrivateHosts);

  return {
    redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
    apiBaseUrl: process.env.API_BASE_URL ?? "http://localhost:4000/api",
    callbackToken,
    buildCommit: process.env.VERIFLOW_BUILD_SHA?.trim() || undefined,
    concurrency: Number(process.env.WORKER_CONCURRENCY ?? "2"),
    artifactsDir,
    heartbeatFile: process.env.WORKER_HEARTBEAT_FILE?.trim() || "/tmp/veriflow-worker-heartbeat.json",
    heartbeatIntervalMs: parsePositiveInteger(process.env.WORKER_HEARTBEAT_INTERVAL_MS, 10_000, "WORKER_HEARTBEAT_INTERVAL_MS"),
    heartbeatMaxAgeMs: parsePositiveInteger(process.env.WORKER_HEARTBEAT_MAX_AGE_MS, 45_000, "WORKER_HEARTBEAT_MAX_AGE_MS"),
    browserPool: {
      maxBrowsers: parsePositiveInteger(process.env.BROWSER_POOL_MAX_BROWSERS, 2, "BROWSER_POOL_MAX_BROWSERS"),
      maxContextsPerBrowser: parsePositiveInteger(
        process.env.BROWSER_POOL_MAX_CONTEXTS_PER_BROWSER,
        10,
        "BROWSER_POOL_MAX_CONTEXTS_PER_BROWSER"
      ),
      recycleAfterContexts: parsePositiveInteger(
        process.env.BROWSER_POOL_RECYCLE_AFTER_CONTEXTS,
        100,
        "BROWSER_POOL_RECYCLE_AFTER_CONTEXTS"
      ),
      recycleAfterBrowserErrors: parsePositiveInteger(
        process.env.BROWSER_POOL_RECYCLE_AFTER_ERRORS,
        3,
        "BROWSER_POOL_RECYCLE_AFTER_ERRORS"
      ),
      acquireTimeoutMs: parsePositiveInteger(process.env.BROWSER_POOL_ACQUIRE_TIMEOUT_MS, 45_000, "BROWSER_POOL_ACQUIRE_TIMEOUT_MS"),
      launchTimeoutMs: parsePositiveInteger(process.env.BROWSER_POOL_LAUNCH_TIMEOUT_MS, 30_000, "BROWSER_POOL_LAUNCH_TIMEOUT_MS"),
      releaseTimeoutMs: parsePositiveInteger(process.env.BROWSER_POOL_RELEASE_TIMEOUT_MS, 5_000, "BROWSER_POOL_RELEASE_TIMEOUT_MS"),
      shutdownGraceMs: parseNonNegativeInteger(
        process.env.BROWSER_POOL_SHUTDOWN_GRACE_MS,
        15 * 60_000,
        "BROWSER_POOL_SHUTDOWN_GRACE_MS"
      ),
      controlledPrivateHosts,
      canonicalControlledFixture
    },
    canonicalControlledFixture,
    traceSuccessSamplePercent: parsePercentage(process.env.WORKER_TRACE_SUCCESS_SAMPLE_PERCENT, 0, "WORKER_TRACE_SUCCESS_SAMPLE_PERCENT"),
    browserExecutionEnabled: process.env.BROWSER_EXECUTION_ENABLED === "true",
    registrationMutationEnabled: process.env.REGISTRATION_MUTATION_ENABLED === "true",
    placementMutationEnabled: process.env.PLACEMENT_MUTATION_ENABLED === "true",
    typedApiExecutionEnabled: process.env.TYPED_API_EXECUTION_ENABLED === "true",
    captchaResourceDiagnosticPath,
    captchaProvider: parseCaptchaProvider(process.env.CAPTCHA_PROVIDER),
    advancedCaptchaUserAgent: parseAdvancedCaptchaUserAgent(process.env.ADVANCED_CAPTCHA_USER_AGENT),
    capMonsterApiKey: process.env.CAPMONSTER_API_KEY,
    capMonsterBaseUrl: process.env.CAPMONSTER_API_BASE_URL ?? "https://api.capmonster.cloud",
    capGuruApiKey: process.env.CAPGURU_API_KEY,
    capGuruBaseUrl: process.env.CAPGURU_API_BASE_URL ?? "https://api2.cap.guru",
    ruCaptchaApiKey: process.env.RUCAPTCHA_API_KEY,
    ruCaptchaBaseUrl: process.env.RUCAPTCHA_API_BASE_URL ?? "https://api.rucaptcha.com",
    captchaBudgetMaxPercent:
      parseOptionalPercent(process.env.CAPTCHA_BUDGET_MAX_PERCENT, "CAPTCHA_BUDGET_MAX_PERCENT") ?? 50,
    captchaBudgetSafetyPercent:
      parseOptionalPercent(process.env.CAPTCHA_BUDGET_SAFETY_PERCENT, "CAPTCHA_BUDGET_SAFETY_PERCENT") ?? 2,
    captchaBudgetStatePath: process.env.CAPTCHA_BUDGET_STATE_PATH?.trim() || `${artifactsDir}/captcha-budget.json`,
    fulfillmentEmailVerificationMaxPolls: parsePositiveInteger(process.env.FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS, 3, "FULFILLMENT_EMAIL_VERIFICATION_MAX_POLLS")
  };
}

function parseControlledPrivateHosts(input: string | undefined) {
  if (!input?.trim()) return [];
  return [...new Set(input.split(",").map(normalizeControlledPrivateHost))].sort();
}

function parsePositiveInteger(input: string | undefined, fallback: number, name: string): number {
  if (!input?.trim()) return fallback;
  const parsed = Number(input);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function parseNonNegativeInteger(input: string | undefined, fallback: number, name: string): number {
  if (!input?.trim()) return fallback;
  const parsed = Number(input);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative integer`);
  return parsed;
}

function parsePercentage(input: string | undefined, fallback: number, name: string) {
  if (!input?.trim()) return fallback;
  const parsed = Number(input);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) throw new Error(`${name} must be between 0 and 100`);
  return parsed;
}

function parseCaptchaProvider(input: string | undefined): "capmonster" | "capguru" | "rucaptcha" | undefined {
  const normalized = input?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "capmonster" || normalized === "capguru" || normalized === "rucaptcha") return normalized;
  throw new Error("CAPTCHA_PROVIDER must be capmonster, capguru or rucaptcha when set");
}

function parseAdvancedCaptchaUserAgent(input: string | undefined) {
  const value = input?.trim() || DEFAULT_ADVANCED_CAPTCHA_USER_AGENT;
  if (value.length > 2_048 || !/Windows NT/i.test(value) || !/Chrome\/[1-9][0-9]{2,}(?:\.|\s|$)/i.test(value) || /[\r\n\0]/.test(value)) {
    throw new Error("ADVANCED_CAPTCHA_USER_AGENT must be a bounded Windows Chrome User-Agent");
  }
  return value;
}

function parseOptionalPercent(input: string | undefined, name: string): number | undefined {
  if (!input?.trim()) return undefined;
  const parsed = Number(input);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100) throw new Error(`${name} must be a number greater than 0 and at most 100`);
  return parsed;
}

export function parseRedisUrl(redisUrl: string): RedisOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined
  };
}
