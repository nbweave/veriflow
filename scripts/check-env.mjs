import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";

const args = process.argv.slice(2);
const deploymentMode = args.includes("--deployment");
const envPath = args.find((arg) => !arg.startsWith("--")) ?? ".env";
if (!existsSync(envPath)) {
  console.error(`${envPath} is missing`);
  process.exit(1);
}

const env = {};
for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
  if (!line || line.trim().startsWith("#") || !line.includes("=")) continue;
  const [key, ...parts] = line.split("=");
  env[key] = parts.join("=").trim().replace(/^"(.*)"$/, "$1");
}

const required = [
  "APP_DOMAIN",
  "PUBLIC_APP_URL",
  "CADDY_EMAIL",
  "POSTGRES_DB",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "DATABASE_URL",
  "REDIS_URL",
  "JWT_SECRET",
  "ADMIN_EMAIL",
  "ADMIN_PASSWORD",
  "ADMIN_TOTP_SECRET_BASE32",
  "WORKER_CALLBACK_TOKEN"
];

const optionalIntegrations = [
  "OPENAI_API_BASE_URL",
  "OPENAI_API_KEY",
  "SERPER_API_KEY",
  "SERPAPI_KEY",
  "AHREFS_API_KEY",
  "CAPMONSTER_API_BASE_URL",
  "CAPMONSTER_API_KEY",
  "CAPGURU_API_BASE_URL",
  "CAPGURU_API_KEY",
  "RUCAPTCHA_API_BASE_URL",
  "RUCAPTCHA_API_KEY"
];
const optionalScaling = [
  "SCALING_TARGET_PROJECTS",
  "SCALING_TARGET_WORKER_CONCURRENCY",
  "QUEUE_MAX_WAITING_JOBS",
  "QUEUE_MAX_ACTIVE_JOBS",
  "SITE_MAX_CONCURRENT_PER_DOMAIN",
  "SITE_MAX_CONCURRENT_PER_SITE",
  "PROJECT_MAX_CONCURRENT_JOBS",
  "PROXY_POOL_MAX_CONCURRENT_JOBS",
  "RUNTIME_THROTTLE_RETRY_DELAY_MS",
  "RESOURCE_LEASE_TTL_SECONDS",
  "SITE_COOLDOWN_MINUTES",
  "SITE_COOLDOWN_FAILURE_THRESHOLD",
  "PROJECT_BATCH_MAX_PROJECTS",
  "PROJECT_BATCH_WAVE_SIZE",
  "ARTIFACT_RETENTION_ENABLED",
  "ARTIFACT_RETENTION_RUN_ON_START",
  "ARTIFACT_RETENTION_DAYS",
  "ARTIFACT_TRACE_RETENTION_DAYS",
  "ARTIFACT_SCREENSHOT_RETENTION_DAYS",
  "ARTIFACT_LOG_RETENTION_DAYS",
  "ARTIFACT_RETENTION_INTERVAL_MS",
  "ARTIFACT_RETENTION_BATCH_SIZE",
  "ARTIFACT_RETENTION_DRY_RUN",
  "DEPLOY_QUEUE_DRAIN_TIMEOUT_MS"
];
const optionalSecurityAndDiscovery = [
  "AUTH_LOGIN_MAX_ATTEMPTS",
  "AUTH_LOGIN_WINDOW_MS",
  "AUTH_LOGIN_BLOCK_MS",
  "CORS_ALLOWED_ORIGINS",
  "DISCOVERY_WORKER_CONCURRENCY",
  "AHREFS_CACHE_TTL_DAYS",
  "DISCOVERY_EXCLUSION_TTL_DAYS"
];
const executionFlags = [
  "AI_PROVIDER_ENABLED",
  "BROWSER_EXECUTION_ENABLED",
  "REGISTRATION_MUTATION_ENABLED",
  "PLACEMENT_MUTATION_ENABLED",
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
];
const deploymentRequired = [
  "BACKUP_AGE_RECIPIENT",
  "BACKUP_RETENTION_DAYS",
  "NODE_ENV",
  "AUTH_COOKIE_SECURE"
];
let failed = false;

for (const key of required) {
  const ok = Boolean(env[key]);
  const issue = ok ? validateEnvValue(key, env[key]) : "missing";
  console.log(`${key}: ${issue ? issue : "set"}`);
  failed ||= Boolean(issue);
}

for (const key of optionalIntegrations) {
  console.log(`${key}: ${env[key] ? "set" : "missing"}`);
}

for (const key of optionalScaling) {
  console.log(`${key}: ${env[key] ? "set" : "missing"}`);
}

for (const key of optionalSecurityAndDiscovery) {
  console.log(`${key}: ${env[key] ? "set" : "missing"}`);
}

for (const key of executionFlags) {
  console.log(`${key}: ${env[key] ? "set" : "missing"}`);
}

if (deploymentMode) {
  for (const key of deploymentRequired) {
    const issue = env[key] ? validateEnvValue(key, env[key]) : "missing";
    console.log(`${key}: ${issue || "set"}`);
    failed ||= Boolean(issue);
  }

  for (const [key, issue] of deploymentChecks(env)) {
    console.log(`${key}: ${issue || "set"}`);
    failed ||= Boolean(issue);
  }
}

if (failed) process.exit(1);

function validateEnvValue(key, value) {
  if (!value) return "missing";
  const lower = value.toLowerCase();
  const secretLike = /(password|secret|token)/i.test(key);
  if (secretLike && (lower.includes("change-this") || lower.includes("replace-with"))) return "placeholder";
  if (key === "ADMIN_TOTP_SECRET_BASE32" && value === "JBSWY3DPEHPK3PXP") return "placeholder";
  if (key === "JWT_SECRET" && value.length < 32) return "too_short";
  if (key === "WORKER_CALLBACK_TOKEN" && value.length < 24) return "too_short";
  if (key === "BACKUP_AGE_RECIPIENT" && /(replace|example|change-this)/i.test(value)) return "placeholder";
  if (key === "BACKUP_AGE_RECIPIENT" && !isValidAgeRecipient(value)) return "invalid_age_recipient";
  if (key === "BACKUP_RETENTION_DAYS" && (!/^\d+$/.test(value) || Number(value) < 90)) return "must_be_at_least_90";
  if (key === "NODE_ENV" && value !== "production") return "must_be_production";
  if (key === "AUTH_COOKIE_SECURE" && value !== "true") return "must_be_true";
  return "";
}

function deploymentChecks(values) {
  const checks = [];
  const buildSha = process.env.VERIFLOW_BUILD_SHA?.trim() || "";
  checks.push(["VERIFLOW_BUILD_SHA", /^[0-9a-f]{40}$/.test(buildSha) ? "" : "missing_or_not_full_sha"]);

  if (values.DEPLOY_QUEUE_DRAIN_TIMEOUT_MS) {
    checks.push([
      "DEPLOY_QUEUE_DRAIN_TIMEOUT_MS_BOUNDED",
      validateBoundedInteger(values.DEPLOY_QUEUE_DRAIN_TIMEOUT_MS, 30_000, 3_600_000)
    ]);
  }

  checks.push(["PUBLIC_APP_URL_HTTPS", validatePublicHttpsOrigin(values.PUBLIC_APP_URL)]);
  checks.push(["APP_DOMAIN_PUBLIC", validatePublicHostname(values.APP_DOMAIN)]);

  if (values.E2E_FIXTURE_ENABLED?.trim() === "true") {
    const publicOrigin = values.E2E_FIXTURE_PUBLIC_ORIGIN?.trim() || values.FIXTURE_PUBLIC_ORIGIN?.trim();
    checks.push(["FIXTURE_PUBLIC_ORIGIN_HTTPS", validatePublicHttpsOrigin(publicOrigin)]);
    checks.push(["FIXTURE_ADMIN_TOKEN", validateEnvValue("FIXTURE_ADMIN_TOKEN", values.FIXTURE_ADMIN_TOKEN)]);
    checks.push(["FIXTURE_SESSION_SECRET", validateFixtureSessionSecret(values.FIXTURE_SESSION_SECRET)]);
  }

  return checks;
}

function validateBoundedInteger(value, minimum, maximum) {
  if (!/^\d+$/.test(value)) return "must_be_integer";
  const parsed = Number(value);
  return parsed >= minimum && parsed <= maximum ? "" : `must_be_between_${minimum}_and_${maximum}`;
}

function validateHttpsPublicUrl(value) {
  if (!value) return "missing";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return "must_use_https";
    return validatePublicHostname(url.hostname);
  } catch {
    return "invalid_url";
  }
}

function validatePublicHttpsOrigin(value) {
  const urlIssue = validateHttpsPublicUrl(value);
  if (urlIssue) return urlIssue;
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || (url.port && url.port !== "443") || url.pathname !== "/") {
    return "must_be_credential_free_origin";
  }
  return "";
}

function validatePublicHostname(value) {
  const hostname = value?.trim().toLowerCase().replace(/\.$/, "") || "";
  if (!hostname) return "missing";
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".test")) {
    return "not_public";
  }
  if (isIP(hostname) !== 0) return "not_public";
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)) {
    return "invalid_hostname";
  }
  return "";
}

function validateFixtureSessionSecret(value) {
  const presenceIssue = validateEnvValue("FIXTURE_SESSION_SECRET", value);
  if (presenceIssue) return presenceIssue;
  return value.length >= 32 ? "" : "too_short";
}

function isValidAgeRecipient(value) {
  const normalized = value.toLowerCase();
  if (value !== normalized || !/^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(normalized)) return false;
  const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const data = [...normalized.slice(4)].map((character) => alphabet.indexOf(character));
  if (data.some((item) => item < 0)) return false;
  const hrp = [..."age"];
  const values = [
    ...hrp.map((character) => character.charCodeAt(0) >> 5),
    0,
    ...hrp.map((character) => character.charCodeAt(0) & 31),
    ...data
  ];
  let checksum = 1;
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  for (const item of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ item;
    for (let index = 0; index < generators.length; index += 1) {
      if ((top >>> index) & 1) checksum ^= generators[index];
    }
    checksum >>>= 0;
  }
  return checksum === 1;
}
