import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import type { Prisma } from "@prisma/client";
import {
  createEmailRuntimeSecretSnapshotReader,
  resolveEmailRuntimeReadiness,
  type EmailRuntimeEligibilityAccount,
  type EmailRuntimeSecretReader
} from "../emails/email-runtime-eligibility";

export type RuntimeMode = "docker" | "host";
export type ReadinessStatus = "READY" | "NOT_READY";

export interface ReadinessCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface EmailReadinessCounts {
  available: number;
  reserved: number;
  used: number;
  failed: number;
  disabled: number;
  availableWithSecretRef: number;
  runtimeReadyAvailable: number;
  runtimeReadinessScanned: number;
  runtimeReadinessScanLimit: number;
  runtimeReadinessScanTruncated: boolean;
}

export interface EmailReadinessPrisma {
  emailAccount: {
    count(args?: Prisma.EmailAccountCountArgs): Promise<number>;
    findMany(args: Prisma.EmailAccountFindManyArgs): Promise<EmailRuntimeEligibilityAccount[]>;
  };
}

export interface EmailRuntimeReadinessScanOptions {
  scanLimit?: number;
  concurrency?: number;
  readEmailSecret?: EmailRuntimeSecretReader;
}

export interface AvailableEmailRuntimeReadinessCounts {
  availableWithSecretRef: number;
  runtimeReadyAvailable: number;
  runtimeReadinessScanned: number;
  runtimeReadinessScanLimit: number;
  runtimeReadinessScanTruncated: boolean;
}

export const EMAIL_RUNTIME_READINESS_SCAN_LIMIT = 2_000;
export const EMAIL_RUNTIME_READINESS_CONCURRENCY = 8;
const EMAIL_RUNTIME_READINESS_MAX_CONCURRENCY = 32;

export interface ReadinessProbeTargets {
  apiBaseUrl?: string;
  fixtureInternalOrigin?: string;
  fixturePublicOrigin?: string;
  artifactsDir: string;
  secretsDir: string;
  workerHeartbeatFile: string;
}

export const EMAIL_READINESS_STATUSES = ["available", "reserved", "used", "failed", "disabled"] as const;

export const SAFE_E2E_FLAG_EXPECTATIONS = {
  AI_PROVIDER_ENABLED: "false",
  BROWSER_EXECUTION_ENABLED: "false",
  REGISTRATION_MUTATION_ENABLED: "false",
  PLACEMENT_MUTATION_ENABLED: "false",
  LEGACY_EXECUTOR_ENABLED: "false",
  VNEXT_SHADOW_ENABLED: "false",
  VNEXT_LIVE_COHORT_ENABLED: "false",
  URL_TO_ACTIVE_CAPTCHA_MAX_ATTEMPTS: "2",
  URL_TO_ACTIVE_CAPTCHA_MAX_COST_USD: "2",
  URL_TO_ACTIVE_CAPTCHA_DAILY_BUDGET_USD: "10",
  CMS_PROBE_SCHEDULER_ENABLED: "false",
  SITE_CHECK_SCHEDULER_ENABLED: "false",
  QUEUE_MAX_ACTIVE_JOBS: "1",
  SITE_MAX_CONCURRENT_PER_DOMAIN: "1",
  SITE_MAX_CONCURRENT_PER_SITE: "1",
  PROJECT_MAX_CONCURRENT_JOBS: "1",
  PROXY_POOL_MAX_CONCURRENT_JOBS: "1",
  WORKER_CONCURRENCY: "1",
  SECRETS_DIR: "/app/storage/secrets",
  WORKER_ARTIFACTS_DIR: "/app/artifacts",
  WORKER_HEARTBEAT_FILE: "/app/artifacts/worker-heartbeat.json"
} as const;

export const RUNTIME_SAFETY_EXPECTATIONS = {
  AI_PROVIDER_ENABLED: "false",
  BROWSER_EXECUTION_ENABLED: "false",
  REGISTRATION_MUTATION_ENABLED: "false",
  PLACEMENT_MUTATION_ENABLED: "false",
  LEGACY_EXECUTOR_ENABLED: "false",
  VNEXT_SHADOW_ENABLED: "false",
  VNEXT_LIVE_COHORT_ENABLED: "false",
  URL_TO_ACTIVE_CAPTCHA_MAX_ATTEMPTS: "2",
  URL_TO_ACTIVE_CAPTCHA_MAX_COST_USD: "2",
  URL_TO_ACTIVE_CAPTCHA_DAILY_BUDGET_USD: "10",
  CMS_PROBE_SCHEDULER_ENABLED: "false",
  SITE_CHECK_SCHEDULER_ENABLED: "false",
  QUEUE_MAX_ACTIVE_JOBS: "1",
  SITE_MAX_CONCURRENT_PER_DOMAIN: "1",
  SITE_MAX_CONCURRENT_PER_SITE: "1",
  PROJECT_MAX_CONCURRENT_JOBS: "1",
  PROXY_POOL_MAX_CONCURRENT_JOBS: "1",
  WORKER_CONCURRENCY: "1"
} as const;

export const REQUIRED_WORKER_COMPOSE_ENV_KEYS = [
  "REDIS_URL",
  "API_BASE_URL",
  "WORKER_CALLBACK_TOKEN",
  "WORKER_CONCURRENCY",
  "WORKER_ARTIFACTS_DIR",
  "WORKER_HEARTBEAT_FILE",
  "WORKER_HEARTBEAT_INTERVAL_MS",
  "WORKER_HEARTBEAT_MAX_AGE_MS",
  "AI_PROVIDER_ENABLED",
  "BROWSER_EXECUTION_ENABLED",
  "REGISTRATION_MUTATION_ENABLED",
  "PLACEMENT_MUTATION_ENABLED",
  "LEGACY_EXECUTOR_ENABLED",
  "CAPTCHA_PROVIDER",
  "CAPMONSTER_API_KEY",
  "CAPMONSTER_API_BASE_URL",
  "CAPGURU_API_KEY",
  "CAPGURU_API_BASE_URL",
  "RUCAPTCHA_API_KEY",
  "RUCAPTCHA_API_BASE_URL",
  "CAPTCHA_BUDGET_MAX_PERCENT",
  "CAPTCHA_BUDGET_SAFETY_PERCENT",
  "CAPTCHA_BUDGET_STATE_PATH",
  "URL_TO_ACTIVE_CAPTCHA_MAX_ATTEMPTS",
  "URL_TO_ACTIVE_CAPTCHA_MAX_COST_USD",
  "URL_TO_ACTIVE_CAPTCHA_DAILY_BUDGET_USD"
] as const;

export const WORKER_HEARTBEAT_SCHEMA_VERSION = 2;

export async function collectEmailReadinessCounts(
  prisma: EmailReadinessPrisma,
  options: EmailRuntimeReadinessScanOptions = {}
): Promise<EmailReadinessCounts> {
  const [available, reserved, used, failed, disabled, runtime] = await Promise.all([
    prisma.emailAccount.count({ where: { status: "available" } }),
    prisma.emailAccount.count({ where: { status: "reserved" } }),
    prisma.emailAccount.count({ where: { status: "used" } }),
    prisma.emailAccount.count({ where: { status: "failed" } }),
    prisma.emailAccount.count({ where: { status: "disabled" } }),
    collectAvailableEmailRuntimeReadinessCounts(prisma, options)
  ]);
  return { available, reserved, used, failed, disabled, ...runtime };
}

export async function collectAvailableEmailRuntimeReadinessCounts(
  prisma: EmailReadinessPrisma,
  options: EmailRuntimeReadinessScanOptions = {}
): Promise<AvailableEmailRuntimeReadinessCounts> {
  const scanLimit = boundedPositiveInteger(options.scanLimit, EMAIL_RUNTIME_READINESS_SCAN_LIMIT, EMAIL_RUNTIME_READINESS_SCAN_LIMIT);
  const concurrency = boundedPositiveInteger(
    options.concurrency,
    EMAIL_RUNTIME_READINESS_CONCURRENCY,
    EMAIL_RUNTIME_READINESS_MAX_CONCURRENCY
  );
  const [availableWithSecretRef, rows] = await Promise.all([
    prisma.emailAccount.count({ where: { status: "available", secretRef: { not: null } } }),
    prisma.emailAccount.findMany({
      where: { status: "available", secretRef: { not: null } },
      select: { email: true, provider: true, secretRef: true },
      orderBy: { id: "asc" },
      take: scanLimit + 1
    })
  ]);
  const accounts = rows.slice(0, scanLimit);
  const readEmailSecret = options.readEmailSecret ?? await createEmailRuntimeSecretSnapshotReader()
    .catch(() => async () => null);
  const runtimeReadyAvailable = await countRuntimeReadyEmailAccounts(accounts, concurrency, readEmailSecret);
  return {
    availableWithSecretRef,
    runtimeReadyAvailable,
    runtimeReadinessScanned: accounts.length,
    runtimeReadinessScanLimit: scanLimit,
    runtimeReadinessScanTruncated: rows.length > scanLimit || availableWithSecretRef > accounts.length
  };
}

export function resolveEmailReadinessStatus(counts: Pick<EmailReadinessCounts, "runtimeReadyAvailable">): ReadinessStatus {
  return counts.runtimeReadyAvailable >= 1 ? "READY" : "NOT_READY";
}

export function formatEmailReadinessOutput(counts: EmailReadinessCounts) {
  return JSON.stringify(
    {
      status: resolveEmailReadinessStatus(counts),
      counts
    },
    null,
    2
  );
}

export function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const normalized = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const separator = normalized.indexOf("=");
    if (separator <= 0) continue;
    const key = normalized.slice(0, separator).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    env[key] = parseEnvValue(normalized.slice(separator + 1).trim());
  }
  return env;
}

async function countRuntimeReadyEmailAccounts(
  accounts: EmailRuntimeEligibilityAccount[],
  concurrency: number,
  readEmailSecret?: EmailRuntimeSecretReader
) {
  let nextIndex = 0;
  let ready = 0;
  const workers = Array.from({ length: Math.min(concurrency, accounts.length) }, async () => {
    while (nextIndex < accounts.length) {
      const account = accounts[nextIndex];
      nextIndex += 1;
      const result = await resolveEmailRuntimeReadiness(account, readEmailSecret);
      if (result.ready) ready += 1;
    }
  });
  await Promise.all(workers);
  return ready;
}

function boundedPositiveInteger(input: number | undefined, fallback: number, maximum: number) {
  if (!Number.isFinite(input)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(input!)));
}

export function validateRuntimeEnvTopology(env: Record<string, string | undefined>, runtime: RuntimeMode): ReadinessCheck[] {
  const expectedHosts = runtime === "docker"
    ? {
        DATABASE_URL: ["postgres"],
        REDIS_URL: ["redis"],
        API_BASE_URL: ["api"],
        INTERNAL_API_URL: ["api"]
      }
    : {
        DATABASE_URL: ["127.0.0.1", "localhost"],
        REDIS_URL: ["127.0.0.1", "localhost"],
        API_BASE_URL: ["127.0.0.1", "localhost"],
        INTERNAL_API_URL: ["127.0.0.1", "localhost"]
      };
  const requiredKeys = ["DATABASE_URL", "REDIS_URL", "API_BASE_URL"] as const;
  const checks: ReadinessCheck[] = [];

  for (const key of requiredKeys) {
    checks.push(validateUrlHost(key, env[key], expectedHosts[key]));
  }
  if (env.INTERNAL_API_URL?.trim()) {
    checks.push(validateUrlHost("INTERNAL_API_URL", env.INTERNAL_API_URL, expectedHosts.INTERNAL_API_URL));
  }
  return checks;
}

export function validateSafeE2eExampleFlags(env: Record<string, string | undefined>): ReadinessCheck[] {
  return Object.entries(SAFE_E2E_FLAG_EXPECTATIONS).map(([name, expected]) => validateExpectedValue(name, env[name], expected));
}

export function validateRuntimeSafetySettings(env: Record<string, string | undefined>): ReadinessCheck[] {
  return Object.entries(RUNTIME_SAFETY_EXPECTATIONS).map(([name, expected]) => validateExpectedValue(name, env[name], expected));
}

export function resolveReadinessProbeTargets(env: Record<string, string | undefined>, runtime: RuntimeMode): ReadinessProbeTargets {
  const docker = runtime === "docker";
  return {
    apiBaseUrl: docker ? "http://localhost:4000/api" : env.API_BASE_URL?.trim(),
    fixtureInternalOrigin: env.E2E_FIXTURE_INTERNAL_ORIGIN?.trim()
      || (docker ? "http://fixture:3310" : `http://127.0.0.1:${env.FIXTURE_PORT?.trim() || "3310"}`),
    fixturePublicOrigin: env.E2E_FIXTURE_PUBLIC_ORIGIN?.trim() || env.FIXTURE_PUBLIC_ORIGIN?.trim(),
    artifactsDir: env.WORKER_ARTIFACTS_DIR?.trim() || (docker ? "/app/artifacts" : "artifacts"),
    secretsDir: env.SECRETS_DIR?.trim() || (docker ? "/app/storage/secrets" : "storage/secrets"),
    workerHeartbeatFile: env.WORKER_HEARTBEAT_FILE?.trim() || (docker ? "/app/artifacts/worker-heartbeat.json" : "artifacts/worker-heartbeat.json")
  };
}

export function extractWorkerComposeEnvironmentKeys(composeText: string): string[] {
  const keys = new Set<string>();
  let inWorker = false;
  let inEnvironment = false;

  for (const line of composeText.split(/\r?\n/)) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(line)) {
      inWorker = /^  worker:\s*$/.test(line);
      inEnvironment = false;
      continue;
    }
    if (!inWorker) continue;
    if (/^    environment:\s*$/.test(line)) {
      inEnvironment = true;
      continue;
    }
    if (inEnvironment && /^    [A-Za-z0-9_-]+:\s*/.test(line)) {
      inEnvironment = false;
      continue;
    }
    if (!inEnvironment) continue;
    const match = line.match(/^      ([A-Z0-9_]+):/);
    if (match) keys.add(match[1]);
  }

  return [...keys].sort();
}

export function validateWorkerComposeEnvironment(composeText: string): ReadinessCheck {
  const present = new Set(extractWorkerComposeEnvironmentKeys(composeText));
  const missing = REQUIRED_WORKER_COMPOSE_ENV_KEYS.filter((key) => !present.has(key));
  return {
    name: "worker compose env whitelist",
    ok: missing.length === 0,
    detail: missing.length === 0 ? "required safe keys are present" : `missing keys: ${missing.join(", ")}`
  };
}

export interface WorkerHeartbeatSnapshot {
  schemaVersion: number;
  service: string;
  pid: number;
  ready: boolean;
  startedAt: string;
  lastHeartbeatAt: string;
  build?: {
    commit?: string;
    builtAt?: string;
  };
  runtime?: {
    browserExecutionEnabled?: boolean;
    fulfillmentConsumerRunning?: boolean;
  };
  processing?: {
    hungCallbacks?: number;
    stalledFulfillments?: number;
  };
}

export interface FileReadLike {
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
}

export async function checkWorkerHeartbeatFile(
  file: string,
  options: {
    fs?: FileReadLike;
    now?: Date;
    maxAgeMs: number;
    processExists?: (pid: number) => boolean;
  }
): Promise<ReadinessCheck> {
  try {
    const content = await (options.fs ?? { readFile }).readFile(file, "utf8");
    const snapshot = JSON.parse(content) as WorkerHeartbeatSnapshot;
    validateWorkerHeartbeatSnapshot(snapshot, options);
    return { name: "worker heartbeat", ok: true, detail: "fresh ready heartbeat found" };
  } catch (error) {
    return { name: "worker heartbeat", ok: false, detail: sanitizeErrorMessage(errorMessage(error)) };
  }
}

export function validateWorkerHeartbeatSnapshot(
  snapshot: WorkerHeartbeatSnapshot,
  options: {
    now?: Date;
    maxAgeMs: number;
    processExists?: (pid: number) => boolean;
  }
) {
  if (snapshot.schemaVersion !== WORKER_HEARTBEAT_SCHEMA_VERSION || snapshot.service !== "veriflow-worker") {
    throw new Error("Worker heartbeat format is invalid");
  }
  if (!snapshot.ready) throw new Error("Worker reports that it is not ready");
  if (!Number.isInteger(snapshot.pid) || snapshot.pid <= 0) throw new Error("Worker heartbeat PID is invalid");
  const heartbeatAt = Date.parse(snapshot.lastHeartbeatAt);
  if (!Number.isFinite(heartbeatAt)) throw new Error("Worker heartbeat timestamp is invalid");
  const ageMs = (options.now ?? new Date()).getTime() - heartbeatAt;
  if (ageMs < -5_000 || ageMs > options.maxAgeMs) throw new Error(`Worker heartbeat is stale (${ageMs}ms old)`);
  if (options.processExists && !options.processExists(snapshot.pid)) {
    throw new Error(`Worker process ${snapshot.pid} is not running`);
  }
  if (!snapshot.runtime || typeof snapshot.runtime.browserExecutionEnabled !== "boolean"
    || typeof snapshot.runtime.fulfillmentConsumerRunning !== "boolean") {
    throw new Error("Worker heartbeat runtime is invalid");
  }
  if (!snapshot.processing || !Number.isInteger(snapshot.processing.hungCallbacks)
    || !Number.isInteger(snapshot.processing.stalledFulfillments)) {
    throw new Error("Worker heartbeat processing state is invalid");
  }
  if (snapshot.runtime.browserExecutionEnabled && !snapshot.runtime.fulfillmentConsumerRunning) {
    throw new Error("Worker fulfillment consumer is not running");
  }
  if ((snapshot.processing.hungCallbacks ?? 0) > 0) throw new Error("Worker callback is hung");
  if ((snapshot.processing.stalledFulfillments ?? 0) > 0) throw new Error("Worker fulfillment is stalled");
  return snapshot;
}

export interface FileAccessLike {
  access(path: string, mode?: number): Promise<void>;
}

export async function checkPathReadable(name: string, path: string, fs: FileAccessLike = { access }): Promise<ReadinessCheck> {
  return checkPathAccess(name, path, constants.R_OK, fs);
}

export async function checkPathWritable(name: string, path: string, fs: FileAccessLike = { access }): Promise<ReadinessCheck> {
  return checkPathAccess(name, path, constants.W_OK, fs);
}

export async function runReadinessProbe(name: string, probe: () => Promise<string>): Promise<ReadinessCheck> {
  try {
    return { name, ok: true, detail: await probe() };
  } catch (error) {
    return { name, ok: false, detail: sanitizeErrorMessage(errorMessage(error)) };
  }
}

export function resolveReadinessStatus(checks: ReadinessCheck[]): ReadinessStatus {
  return checks.every((check) => check.ok) ? "READY" : "NOT_READY";
}

export function resolveApiHealthUrl(apiBaseUrl: string) {
  const url = new URL(apiBaseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/api") ? `${path}/health` : `${path}/api/health`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function resolveFixtureHealthUrl(publicOrigin: string) {
  const url = new URL(publicOrigin);
  url.pathname = "/health";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function fixtureReadinessEnabled(env: Record<string, string | undefined>) {
  return env.E2E_FIXTURE_ENABLED?.trim() === "true";
}

export function validateFixtureReadinessEnv(env: Record<string, string | undefined>): ReadinessCheck[] {
  const publicOrigin = env.E2E_FIXTURE_PUBLIC_ORIGIN?.trim() || env.FIXTURE_PUBLIC_ORIGIN?.trim();
  const checks: ReadinessCheck[] = [
    validatePublicOrigin("fixture public origin", publicOrigin),
    validateSecretPresence("fixture admin token", env.FIXTURE_ADMIN_TOKEN),
    validateSecretPresence("fixture session secret", env.FIXTURE_SESSION_SECRET),
    { name: "fixture no CAPTCHA mode", ok: true, detail: "CAPTCHA provider execution is hard-disabled" },
    { name: "fixture reset endpoint", ok: true, detail: "not invoked by readiness" }
  ];
  return checks;
}

export function sanitizeErrorMessage(message: string) {
  return message
    .replace(/:\/\/[^/@\s]+@/g, "://***@")
    .replace(/([?&](?:password|token|secret|key)=)[^&\s]+/gi, "$1***")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]");
}

function checkPathAccess(name: string, path: string, mode: number, fs: FileAccessLike): Promise<ReadinessCheck> {
  return runReadinessProbe(name, async () => {
    await fs.access(path, mode);
    return "path is accessible";
  });
}

function validateExpectedValue(name: string, actual: string | undefined, expected: string): ReadinessCheck {
  if (actual === undefined || actual.trim() === "") return { name, ok: false, detail: "missing" };
  if (actual.trim() !== expected) return { name, ok: false, detail: "unexpected value" };
  return { name, ok: true, detail: "expected value set" };
}

function validateUrlHost(name: string, value: string | undefined, allowedHosts: string[]): ReadinessCheck {
  if (!value?.trim()) return { name, ok: false, detail: "missing" };
  try {
    const url = new URL(value);
    const ok = allowedHosts.includes(url.hostname);
    return {
      name,
      ok,
      detail: ok ? `host=${url.hostname}` : `host=${url.hostname}; expected one of: ${allowedHosts.join(", ")}`
    };
  } catch {
    return { name, ok: false, detail: "invalid URL" };
  }
}

function validatePublicOrigin(name: string, value: string | undefined): ReadinessCheck {
  if (!value?.trim()) return { name, ok: false, detail: "missing" };
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    const publicHostname = Boolean(hostname)
      && hostname !== "localhost"
      && !hostname.endsWith(".localhost")
      && !hostname.endsWith(".local")
      && !hostname.endsWith(".test")
      && !hostname.includes(":")
      && isIP(hostname) === 0;
    const originOnly = url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password && (!url.port || url.port === "443");
    const ok = url.protocol === "https:" && publicHostname && originOnly;
    return {
      name,
      ok,
      detail: ok ? `public HTTPS origin host=${hostname}` : "origin must be a credential-free public HTTPS origin"
    };
  } catch {
    return { name, ok: false, detail: "invalid URL" };
  }
}

function validateSecretPresence(name: string, value: string | undefined): ReadinessCheck {
  const normalized = value?.trim() || "";
  const ok = Boolean(normalized) && !/^(replace|change-this|example|test)$/i.test(normalized) && !normalized.includes("replace-with");
  return { name, ok, detail: ok ? "set" : "missing or placeholder" };
}

function parseEnvValue(value: string) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
