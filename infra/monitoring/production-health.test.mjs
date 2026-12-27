import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  collectProductionHealth,
  configFromEnv,
  overallStatus,
  parseEnv,
  writeStateAtomic
} from "./production-health.mjs";

const script = fileURLToPath(new URL("./production-health.mjs", import.meta.url));
const fullSha = "a".repeat(40);

test("healthy release produces a machine-readable ok summary and persists queue state", async () => {
  const writes = [];
  const calls = [];
  const config = baseConfig();
  const summary = await collectProductionHealth(config, {
    now: () => new Date("2026-07-21T12:00:00.000Z"),
    readText: (path) => {
      if (path.endsWith(".veriflow-source-sha") || path.endsWith(".veriflow-release-sha")) return `${fullSha}\n`;
      throw new Error("missing state");
    },
    statfs: () => ({ blocks: 100n, bavail: 60n }),
    run: (_command, args, options) => {
      calls.push({ args, options });
      if (args.includes("redis-cli")) return commandResult(0, "0\n0\n0\n1\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n");
      return commandResult(0);
    },
    requestJson: async (url, options) => {
      assert.equal(options.method, "GET");
      assert.equal(url, "https://veriflow.example.com/api/health/ready");
      return { status: "ok", service: "veriflow-api", build: { commit: fullSha } };
    },
    writeState: (path, state) => writes.push({ path, state })
  });

  assert.equal(summary.status, "ok");
  assert.equal(summary.checkedAt, "2026-07-21T12:00:00.000Z");
  assert.equal(summary.checks.length, 8);
  assert.ok(summary.checks.every((check) => check.status === "ok"));
  assert.deepEqual(writes, [{
    path: config.stateFile,
    state: {
      schemaVersion: 1,
      checkedAt: "2026-07-21T12:00:00.000Z",
      queue: { waiting: 0, prioritized: 0, delayed: 0, active: 1, failed: 0, queues: { "sprint500-batches": { waiting: 0, prioritized: 0, delayed: 0, active: 1, failed: 0 }, "placement-conveyors": { waiting: 0, prioritized: 0, delayed: 0, active: 0, failed: 0 }, "placement-fulfillments": { waiting: 0, prioritized: 0, delayed: 0, active: 0, failed: 0 }, "adapter-factory-work": { waiting: 0, prioritized: 0, delayed: 0, active: 0, failed: 0 } } }
    }
  }]);
  assert.ok(calls.some((call) => call.args.includes("dist/healthcheck.js")));
  assert.ok(calls.every((call) => call.options.env.COMPOSE_PROFILES === "fixture"));
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(summary)));
});

test("critical faults fail closed and webhook output never exposes its secret URL", async () => {
  let posted;
  const config = {
    ...baseConfig(),
    webhookUrl: "https://alerts.example.com/hook?token=top-secret-token",
    forceCritical: true
  };
  const summary = await collectProductionHealth(config, {
    now: () => new Date("2026-07-21T13:00:00.000Z"),
    readText: (path) => {
      if (path.endsWith(".veriflow-source-sha")) return fullSha;
      if (path.endsWith(".veriflow-release-sha")) return "b".repeat(40);
      if (path === config.stateFile) return JSON.stringify({ schemaVersion: 1, queue: { failed: 5 } });
      throw new Error("missing");
    },
    statfs: () => ({ blocks: 100n, bavail: 10n }),
    run: (_command, args) => {
      if (args.includes("redis-cli")) return commandResult(0, "900\n100\n1\n2\n20\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n");
      if (args.includes("--deployment")) return commandResult(0);
      return commandResult(1);
    },
    requestJson: async (url, options) => {
      if (options.method === "POST") {
        posted = { url, body: options.body };
        return {};
      }
      throw new Error("public API unavailable");
    },
    writeState: () => {}
  });

  assert.equal(summary.status, "critical");
  assert.equal(summary.notification.status, "sent");
  assert.equal(posted.url, config.webhookUrl);
  assert.equal(posted.body.status, "critical");
  assert.equal(summary.checks.find((check) => check.id === "queue").metrics.failedGrowth, 15);
  const output = JSON.stringify(summary);
  assert.doesNotMatch(output, /top-secret-token/);
  assert.doesNotMatch(output, /alerts\.example\.com/);
});

test("warning and critical status precedence is deterministic", () => {
  assert.equal(overallStatus([{ status: "ok" }, { status: "warning" }]), "warning");
  assert.equal(overallStatus([{ status: "warning" }, { status: "critical" }]), "critical");
});

test("environment parsing is bounded and host input overrides file values", () => {
  const directory = mkdtempSync(join(tmpdir(), "veriflow-monitor-config-"));
  try {
    const envPath = join(directory, ".env");
    writeFileSync(envPath, "PUBLIC_APP_URL=https://from-file.example\nMONITOR_DISK_WARNING_PERCENT=72\n");
    const parsed = parseEnv("export A=one\nB='two words'\ninvalid-key=no\n# ignored\n");
    assert.deepEqual(parsed, { A: "one", B: "two words" });
    const config = configFromEnv({ PUBLIC_APP_URL: "https://override.example" }, directory, []);
    assert.equal(config.publicAppUrl, "https://override.example");
    assert.equal(config.diskWarningPercent, 72);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("monitor without override uses the completed release marker and ignores stale build env", async () => {
  const directory = mkdtempSync(join(tmpdir(), "veriflow-monitor-release-"));
  try {
    writeFileSync(join(directory, ".env"), `PUBLIC_APP_URL=https://veriflow.example.com\nVERIFLOW_BUILD_SHA=${"b".repeat(40)}\n`);
    writeFileSync(join(directory, ".veriflow-source-sha"), `${fullSha}\n`);
    writeFileSync(join(directory, ".veriflow-release-sha"), `${fullSha}\n`);
    const config = configFromEnv({}, directory, ["--no-state"]);
    const summary = await collectProductionHealth(config, {
      readText: (path) => readFileSync(path, "utf8"),
      statfs: () => ({ blocks: 100n, bavail: 60n }),
      run: (_command, args) => args.includes("redis-cli") ? commandResult(0, "0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n") : commandResult(0),
      requestJson: async () => ({ status: "ok", service: "veriflow-api", build: { commit: fullSha } })
    });

    assert.equal(config.expectedSha, "");
    assert.equal(summary.release.expectedSha, fullSha);
    assert.equal(summary.status, "ok");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("monitor without override fails on real drift from the completed release", async () => {
  const config = { ...baseConfig(), expectedSha: "", stateWrite: false };
  const summary = await collectProductionHealth(config, {
    readText: (path) => path.endsWith(".veriflow-release-sha") ? `${fullSha}\n` : `${"b".repeat(40)}\n`,
    statfs: () => ({ blocks: 100n, bavail: 60n }),
    run: (_command, args) => args.includes("redis-cli") ? commandResult(0, "0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n0\n") : commandResult(0),
    requestJson: async () => ({ status: "ok", service: "veriflow-api", build: { commit: fullSha } })
  });

  assert.equal(summary.release.expectedSha, fullSha);
  assert.equal(summary.status, "critical");
  assert.equal(summary.checks.find((check) => check.id === "release_stamp").status, "critical");
});

test("state writes are atomic and private", () => {
  const directory = mkdtempSync(join(tmpdir(), "veriflow-monitor-state-"));
  try {
    const path = join(directory, "nested", "state.json");
    writeStateAtomic(path, { schemaVersion: 1, queue: { failed: 3 } });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { schemaVersion: 1, queue: { failed: 3 } });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(directory, "nested")).mode & 0o777, 0o700);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI prints one JSON critical summary and exits nonzero on failed checks", () => {
  const directory = mkdtempSync(join(tmpdir(), "veriflow-monitor-cli-"));
  try {
    const result = spawnSync(process.execPath, [script, "--no-state"], {
      cwd: directory,
      encoding: "utf8",
      env: { ...process.env, EXPECTED_BUILD_SHA: fullSha, PUBLIC_APP_URL: "" }
    });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "");
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.status, "critical");
    assert.ok(summary.checks.some((check) => check.status === "critical"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("monitoring is wired into package scripts, VPS verification and environment templates", () => {
  const packageJson = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"));
  assert.equal(packageJson.scripts["monitor:production"], "node infra/monitoring/production-health.mjs");

  const verifyScript = readFileSync(fileURLToPath(new URL("../deploy/verify-vps.sh", import.meta.url)), "utf8");
  assert.match(verifyScript, /RUN_MONITORING_GATE:=true/);
  assert.match(verifyScript, /production-health\.mjs --no-state/);
  assert.doesNotMatch(verifyScript, /EXPECTED_BUILD_SHA=.*production-health\.mjs/);

  for (const relative of ["../../.env.example", "../../.env.docker.example", "../../.env.host.example"]) {
    const template = readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
    assert.match(template, /^MONITOR_DISK_CRITICAL_PERCENT=85$/m);
    assert.match(template, /^MONITOR_BACKUP_MAX_AGE_SECONDS=90000$/m);
    assert.match(template, /^MONITOR_ALERT_WEBHOOK_URL=$/m);
  }
});

function baseConfig() {
  return {
    cwd: "/srv/veriflow",
    envPath: "/srv/veriflow/.env",
    publicAppUrl: "https://veriflow.example.com",
    expectedSha: fullSha,
    fixtureEnabled: true,
    diskWarningPercent: 70,
    diskCriticalPercent: 85,
    backupMaxAgeSeconds: 90_000,
    queueWaitingWarning: 100,
    queueWaitingCritical: 1_000,
    queueFailedGrowthWarning: 1,
    queueFailedGrowthCritical: 10,
    stateFile: "/srv/veriflow/storage/monitoring/production-health-state.json",
    stateWrite: true,
    webhookUrl: "",
    webhookOn: "critical",
    httpTimeoutMs: 15_000,
    forceCritical: false
  };
}

function commandResult(status, stdout = "") {
  return { status, stdout, stderr: "" };
}
