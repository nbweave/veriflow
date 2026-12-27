#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, readFileSync, renameSync, statfsSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { request } from "node:https";
import { dirname, join, resolve } from "node:path";
import { isPublicAddress } from "../deploy/verify-public-fixture.mjs";

const FULL_SHA = /^[0-9a-f]{40}$/;
const MAX_HTTP_RESPONSE_BYTES = 64 * 1024;

export async function collectProductionHealth(config, dependencies = {}) {
  const deps = {
    now: dependencies.now ?? (() => new Date()),
    readText: dependencies.readText ?? ((path) => readFileSync(path, "utf8")),
    writeState: dependencies.writeState ?? writeStateAtomic,
    statfs: dependencies.statfs ?? ((path) => statfsSync(path, { bigint: true })),
    run: dependencies.run ?? runCommand,
    requestJson: dependencies.requestJson ?? requestPinnedJson
  };
  const checkedAt = deps.now();
  const checks = [];

  const expectedSha = resolveExpectedSha(config, deps, checks);
  if (expectedSha) {
    checks.push(checkReleaseStamp(config, deps, expectedSha));
    checks.push(checkRevisionLabels(config, deps, expectedSha));
  }
  checks.push(checkDeploymentEnv(config, deps, expectedSha));
  checks.push(checkWorkerReadiness(config, deps, expectedSha));
  checks.push(checkDisk(config, deps));
  checks.push(checkBackup(config, deps));

  const queue = checkQueue(config, deps);
  checks.push(queue.check);
  checks.push(await checkPublicApi(config, deps, expectedSha));

  if (config.forceCritical) {
    checks.push({ id: "controlled_fault", status: "critical", detail: "controlled monitoring fault requested" });
  }

  if (config.stateWrite && queue.snapshot) {
    try {
      deps.writeState(config.stateFile, {
        schemaVersion: 1,
        checkedAt: checkedAt.toISOString(),
        queue: queue.snapshot
      });
    } catch {
      checks.push({ id: "monitor_state", status: "critical", detail: "monitoring state could not be persisted" });
    }
  }

  const status = overallStatus(checks);
  const summary = {
    schemaVersion: 1,
    checkedAt: checkedAt.toISOString(),
    status,
    release: { expectedSha: expectedSha ?? null },
    checks
  };

  if (config.webhookUrl && shouldNotify(status, config.webhookOn)) {
    try {
      await deps.requestJson(config.webhookUrl, { method: "POST", body: summary, timeoutMs: config.httpTimeoutMs });
      summary.notification = { status: "sent" };
    } catch {
      summary.notification = { status: "failed" };
    }
  }

  return summary;
}

export function configFromEnv(input = process.env, cwd = process.cwd(), argv = process.argv.slice(2)) {
  const envPathArg = argv.find((arg) => arg.startsWith("--env="));
  const envPath = resolve(cwd, envPathArg ? envPathArg.slice("--env=".length) : ".env");
  const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  const env = { ...fileEnv, ...input };
  return {
    cwd,
    envPath,
    publicAppUrl: env.PUBLIC_APP_URL?.trim() || "",
    expectedSha: env.EXPECTED_BUILD_SHA?.trim() || "",
    fixtureEnabled: env.E2E_FIXTURE_ENABLED?.trim() === "true",
    diskWarningPercent: integerSetting(env.MONITOR_DISK_WARNING_PERCENT, 70, "MONITOR_DISK_WARNING_PERCENT", 1, 99),
    diskCriticalPercent: integerSetting(env.MONITOR_DISK_CRITICAL_PERCENT, 85, "MONITOR_DISK_CRITICAL_PERCENT", 1, 100),
    backupMaxAgeSeconds: integerSetting(env.MONITOR_BACKUP_MAX_AGE_SECONDS, 90_000, "MONITOR_BACKUP_MAX_AGE_SECONDS", 60, 31_536_000),
    queueWaitingWarning: integerSetting(env.MONITOR_QUEUE_WAITING_WARNING, 100, "MONITOR_QUEUE_WAITING_WARNING", 1, 10_000_000),
    queueWaitingCritical: integerSetting(env.MONITOR_QUEUE_WAITING_CRITICAL, 1_000, "MONITOR_QUEUE_WAITING_CRITICAL", 1, 10_000_000),
    queueFailedGrowthWarning: integerSetting(env.MONITOR_QUEUE_FAILED_GROWTH_WARNING, 1, "MONITOR_QUEUE_FAILED_GROWTH_WARNING", 0, 10_000_000),
    queueFailedGrowthCritical: integerSetting(env.MONITOR_QUEUE_FAILED_GROWTH_CRITICAL, 10, "MONITOR_QUEUE_FAILED_GROWTH_CRITICAL", 1, 10_000_000),
    stateFile: resolve(cwd, env.MONITOR_STATE_FILE?.trim() || "storage/monitoring/production-health-state.json"),
    stateWrite: !argv.includes("--no-state") && env.MONITOR_STATE_WRITE?.trim() !== "false",
    webhookUrl: env.MONITOR_ALERT_WEBHOOK_URL?.trim() || "",
    webhookOn: env.MONITOR_WEBHOOK_ON?.trim() || "critical",
    httpTimeoutMs: integerSetting(env.MONITOR_HTTP_TIMEOUT_MS, 15_000, "MONITOR_HTTP_TIMEOUT_MS", 1_000, 120_000),
    forceCritical: env.MONITOR_FORCE_CRITICAL?.trim() === "true"
  };
}

export function parseEnv(text) {
  const result = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const separator = normalized.indexOf("=");
    if (separator <= 0) continue;
    const key = normalized.slice(0, separator).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    let value = normalized.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    result[key] = value;
  }
  return result;
}

export function overallStatus(checks) {
  if (checks.some((check) => check.status === "critical")) return "critical";
  if (checks.some((check) => check.status === "warning")) return "warning";
  return "ok";
}

function resolveExpectedSha(config, deps, checks) {
  let expected = config.expectedSha;
  if (!expected) {
    try {
      expected = deps.readText(join(config.cwd, ".veriflow-release-sha")).trim();
    } catch {
      expected = "";
    }
  }
  if (!FULL_SHA.test(expected)) {
    checks.push({ id: "release_revision", status: "critical", detail: "expected full release SHA is missing or invalid" });
    return null;
  }
  return expected;
}

function checkReleaseStamp(config, deps, expectedSha) {
  try {
    const source = deps.readText(join(config.cwd, ".veriflow-source-sha")).trim();
    const released = deps.readText(join(config.cwd, ".veriflow-release-sha")).trim();
    return source === expectedSha && released === expectedSha
      ? { id: "release_stamp", status: "ok", detail: "source and completed release stamps match" }
      : { id: "release_stamp", status: "critical", detail: "source or completed release stamp does not match expected SHA" };
  } catch {
    return { id: "release_stamp", status: "critical", detail: "source or completed release stamp is missing" };
  }
}

function checkRevisionLabels(config, deps, expectedSha) {
  const helper = join(config.cwd, "infra/deploy/release-revision.sh");
  const images = ["api", "web", "worker", "fixture"].map((service) => `veriflow/${service}:${expectedSha}`);
  const imageResult = deps.run("bash", [helper, "verify-images", expectedSha, ...images], commandOptions(config, expectedSha));
  const services = ["api", "web", "worker", ...(config.fixtureEnabled ? ["fixture"] : [])];
  const runningResult = deps.run("bash", [helper, "verify-running", expectedSha, ...services], commandOptions(config, expectedSha));
  return imageResult.status === 0 && runningResult.status === 0
    ? { id: "release_labels", status: "ok", detail: "image and running container revisions match" }
    : { id: "release_labels", status: "critical", detail: "image or running container revision drift detected" };
}

function checkDeploymentEnv(config, deps, expectedSha) {
  if (!expectedSha) return { id: "environment", status: "critical", detail: "deployment environment cannot be verified without release SHA" };
  const result = deps.run(process.execPath, [join(config.cwd, "scripts/check-env.mjs"), config.envPath, "--deployment"], commandOptions(config, expectedSha));
  return result.status === 0
    ? { id: "environment", status: "ok", detail: "deployment environment preflight passed" }
    : { id: "environment", status: "critical", detail: "deployment environment preflight failed" };
}

function checkWorkerReadiness(config, deps, expectedSha) {
  const result = deps.run(
    "docker",
    ["compose", "--env-file", ".env", "exec", "-T", "worker", "node", "dist/healthcheck.js"],
    commandOptions(config, expectedSha)
  );
  return result.status === 0
    ? { id: "worker_readiness", status: "ok", detail: "worker heartbeat readiness passed" }
    : { id: "worker_readiness", status: "critical", detail: "worker heartbeat readiness failed" };
}

function checkDisk(config, deps) {
  try {
    const stats = deps.statfs(config.cwd);
    const blocks = Number(stats.blocks);
    const available = Number(stats.bavail);
    const usedPercent = blocks > 0 ? Math.round(((blocks - available) / blocks) * 1000) / 10 : 100;
    const status = usedPercent >= config.diskCriticalPercent
      ? "critical"
      : usedPercent >= config.diskWarningPercent ? "warning" : "ok";
    return {
      id: "disk",
      status,
      detail: status === "ok" ? "disk usage is below warning threshold" : `disk usage is ${status}`,
      metrics: { usedPercent },
      thresholds: { warningPercent: config.diskWarningPercent, criticalPercent: config.diskCriticalPercent }
    };
  } catch {
    return { id: "disk", status: "critical", detail: "disk usage could not be measured" };
  }
}

function checkBackup(config, deps) {
  const options = commandOptions(config);
  const result = deps.run("sh", [join(config.cwd, "infra/backup/verify-latest.sh")], {
    ...options,
    env: { ...options.env, BACKUP_DIR: join(config.cwd, "backups"), BACKUP_MAX_AGE_SECONDS: String(config.backupMaxAgeSeconds) }
  });
  return result.status === 0
    ? { id: "backup", status: "ok", detail: "latest encrypted DB and secret-registry backup is fresh and valid" }
    : { id: "backup", status: "critical", detail: "latest encrypted backup is missing, stale or invalid" };
}

function checkQueue(config, deps) {
  const script = "local o={} for i=1,#KEYS,5 do o[#o+1]=redis.call('LLEN',KEYS[i]);o[#o+1]=redis.call('ZCARD',KEYS[i+1]);o[#o+1]=redis.call('ZCARD',KEYS[i+2]);o[#o+1]=redis.call('LLEN',KEYS[i+3]);o[#o+1]=redis.call('ZCARD',KEYS[i+4]) end return o";
  const queueNames = ["sprint500-batches", "placement-conveyors", "placement-fulfillments", "adapter-factory-work"];
  const keys = queueNames.flatMap((name) => ["wait", "prioritized", "delayed", "active", "failed"].map((suffix) => `bull:${name}:${suffix}`));
  const result = deps.run("docker", ["compose", "--env-file", ".env", "exec", "-T", "redis", "redis-cli", "--raw", "EVAL", script, String(keys.length), ...keys], commandOptions(config));
  if (result.status !== 0) return { check: { id: "queue", status: "critical", detail: "canonical queue metrics are unavailable" }, snapshot: null };
  const values = result.stdout.trim().split(/\s+/).map(Number);
  if (values.length !== keys.length || values.some((value) => !Number.isInteger(value) || value < 0)) {
    return { check: { id: "queue", status: "critical", detail: "canonical queue metrics are malformed" }, snapshot: null };
  }
  const queues = Object.fromEntries(queueNames.map((name, index) => {
    const [waiting, prioritized, delayed, active, failed] = values.slice(index * 5, index * 5 + 5);
    return [name, { waiting, prioritized, delayed, active, failed }];
  }));
  const totals = Object.values(queues).reduce((sum, queue) => ({ waiting: sum.waiting + queue.waiting, prioritized: sum.prioritized + queue.prioritized, delayed: sum.delayed + queue.delayed, active: sum.active + queue.active, failed: sum.failed + queue.failed }), { waiting: 0, prioritized: 0, delayed: 0, active: 0, failed: 0 });
  const { waiting, prioritized, delayed, active, failed } = totals;
  const backlog = waiting + prioritized + delayed;
  const previous = readPreviousQueue(config.stateFile, deps);
  const failedGrowth = previous ? Math.max(0, failed - previous.failed) : 0;
  const status = backlog >= config.queueWaitingCritical || failedGrowth >= config.queueFailedGrowthCritical
    ? "critical"
    : backlog >= config.queueWaitingWarning || failedGrowth >= config.queueFailedGrowthWarning ? "warning" : "ok";
  return {
    check: {
      id: "queue",
      status,
      detail: status === "ok" ? "canonical queues are within thresholds" : `canonical queues are ${status}`,
      metrics: { waiting, prioritized, delayed, active, failed, backlog, failedGrowth, queues },
      thresholds: {
        backlogWarning: config.queueWaitingWarning,
        backlogCritical: config.queueWaitingCritical,
        failedGrowthWarning: config.queueFailedGrowthWarning,
        failedGrowthCritical: config.queueFailedGrowthCritical
      }
    },
    snapshot: { waiting, prioritized, delayed, active, failed, queues }
  };
}

async function checkPublicApi(config, deps, expectedSha) {
  if (!config.publicAppUrl) return { id: "public_api", status: "critical", detail: "PUBLIC_APP_URL is missing" };
  try {
    const url = new URL(config.publicAppUrl);
    const basePath = url.pathname.replace(/\/+$/, "");
    url.pathname = basePath.endsWith("/api") ? `${basePath}/health/ready` : `${basePath}/api/health/ready`;
    url.search = "";
    url.hash = "";
    const payload = await deps.requestJson(url.toString(), { method: "GET", timeoutMs: config.httpTimeoutMs });
    const healthy = payload?.status === "ok" && payload?.service === "veriflow-api";
    const revisionMatches = expectedSha && payload?.build?.commit === expectedSha;
    return healthy && revisionMatches
      ? { id: "public_api", status: "ok", detail: "public API health and revision match" }
      : { id: "public_api", status: "critical", detail: "public API health or revision does not match" };
  } catch {
    return { id: "public_api", status: "critical", detail: "public API HTTPS health probe failed" };
  }
}

function readPreviousQueue(path, deps) {
  try {
    const parsed = JSON.parse(deps.readText(path));
    return parsed?.schemaVersion === 1 && Number.isInteger(parsed?.queue?.failed) ? parsed.queue : null;
  } catch {
    return null;
  }
}

export function writeStateAtomic(path, state) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
    maxBuffer: 1024 * 1024
  });
  return { status: result.status ?? 1, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function commandOptions(config, expectedSha) {
  return {
    cwd: config.cwd,
    env: {
      ...process.env,
      COMPOSE_PROFILES: config.fixtureEnabled ? "fixture" : "",
      ...(expectedSha ? { VERIFLOW_BUILD_SHA: expectedSha } : {})
    },
    timeout: 30_000
  };
}

async function requestPinnedJson(input, options) {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("monitoring HTTP target must be a credential-free HTTPS URL");
  }
  const answers = await lookup(url.hostname, { all: true, verbatim: true });
  if (!answers.length || answers.some((answer) => !isPublicAddress(answer.address))) {
    throw new Error("monitoring HTTP target DNS is not exclusively public");
  }
  const body = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
  const response = await pinnedRequest(url, answers[0], {
    method: options.method,
    body,
    timeoutMs: options.timeoutMs
  });
  if (response.statusCode < 200 || response.statusCode >= 300) throw new Error("monitoring HTTP target returned non-success status");
  if (!response.body) return {};
  try {
    return JSON.parse(response.body);
  } catch {
    if (options.method === "POST") return {};
    throw new Error("monitoring HTTP target did not return JSON");
  }
}

function pinnedRequest(url, answer, options) {
  return new Promise((resolvePromise, reject) => {
    const req = request(url, {
      method: options.method,
      servername: url.hostname,
      headers: {
        accept: "application/json",
        ...(options.body ? { "content-type": "application/json", "content-length": String(options.body.length) } : {})
      },
      lookup(_hostname, lookupOptions, callback) {
        if (lookupOptions?.all) callback(null, [{ address: answer.address, family: answer.family }]);
        else callback(null, answer.address, answer.family);
      }
    }, (response) => {
      let bytes = 0;
      const chunks = [];
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_HTTP_RESPONSE_BYTES) req.destroy(new Error("monitoring response is too large"));
        else chunks.push(chunk);
      });
      response.on("end", () => resolvePromise({ statusCode: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.setTimeout(options.timeoutMs, () => req.destroy(new Error("monitoring HTTP request timed out")));
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function integerSetting(input, fallback, name, minimum, maximum) {
  if (input === undefined || String(input).trim() === "") return fallback;
  const value = Number(input);
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error(`${name} is invalid`);
  return value;
}

function shouldNotify(status, configured) {
  if (configured === "always") return true;
  if (configured === "warning") return status === "warning" || status === "critical";
  return status === "critical";
}

async function main() {
  try {
    const config = configFromEnv();
    if (config.diskWarningPercent >= config.diskCriticalPercent) throw new Error("disk thresholds are invalid");
    if (config.queueWaitingWarning >= config.queueWaitingCritical) throw new Error("queue backlog thresholds are invalid");
    if (config.queueFailedGrowthWarning >= config.queueFailedGrowthCritical) throw new Error("queue failed-growth thresholds are invalid");
    if (!new Set(["critical", "warning", "always"]).has(config.webhookOn)) throw new Error("MONITOR_WEBHOOK_ON is invalid");
    const summary = await collectProductionHealth(config);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    process.exitCode = summary.status === "critical" ? 1 : 0;
  } catch {
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      status: "critical",
      release: { expectedSha: null },
      checks: [{ id: "monitor_config", status: "critical", detail: "monitoring configuration or execution failed" }]
    })}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1]?.endsWith("production-health.mjs")) await main();
