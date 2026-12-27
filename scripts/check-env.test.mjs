import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const fullSha = "a".repeat(40);

test("deployment env gate accepts a full release SHA and encrypted-backup settings", () => {
  const result = runCheck(validDeploymentEnv(), { VERIFLOW_BUILD_SHA: fullSha });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /VERIFLOW_BUILD_SHA: set/);
  assert.match(result.output, /BACKUP_AGE_RECIPIENT: set/);
  assert.match(result.output, /DEPLOY_QUEUE_DRAIN_TIMEOUT_MS_BOUNDED: set/);
});

test("deployment env gate fails closed for missing backup encryption and short SHA", () => {
  const env = validDeploymentEnv()
    .replace(/^BACKUP_AGE_RECIPIENT=.*\n/m, "")
    .replace(/^BACKUP_RETENTION_DAYS=.*\n/m, "");
  const result = runCheck(env, { VERIFLOW_BUILD_SHA: "abc123" });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /BACKUP_AGE_RECIPIENT: missing/);
  assert.match(result.output, /BACKUP_RETENTION_DAYS: missing/);
  assert.match(result.output, /VERIFLOW_BUILD_SHA: missing_or_not_full_sha/);
});

test("deployment env gate requires production-only secure cookies", () => {
  const env = validDeploymentEnv()
    .replace("NODE_ENV=production", "NODE_ENV=development")
    .replace("AUTH_COOKIE_SECURE=true", "AUTH_COOKIE_SECURE=false");
  const result = runCheck(env, { VERIFLOW_BUILD_SHA: fullSha });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /NODE_ENV: must_be_production/);
  assert.match(result.output, /AUTH_COOKIE_SECURE: must_be_true/);
});

test("deployment fixture gate rejects internal and placeholder public readiness settings", () => {
  const env = `${validDeploymentEnv()}
E2E_FIXTURE_ENABLED=true
E2E_FIXTURE_PUBLIC_ORIGIN=http://fixture:3310
FIXTURE_ADMIN_TOKEN=replace-with-local-fixture-admin-token
FIXTURE_SESSION_SECRET=short
`;
  const result = runCheck(env, { VERIFLOW_BUILD_SHA: fullSha });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /FIXTURE_PUBLIC_ORIGIN_HTTPS: must_use_https/);
  assert.match(result.output, /FIXTURE_ADMIN_TOKEN: placeholder/);
  assert.match(result.output, /FIXTURE_SESSION_SECRET: too_short/);
});

test("deployment env gate rejects an unbounded queue drain timeout", () => {
  const result = runCheck(`${validDeploymentEnv()}DEPLOY_QUEUE_DRAIN_TIMEOUT_MS=999\n`, { VERIFLOW_BUILD_SHA: fullSha });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /DEPLOY_QUEUE_DRAIN_TIMEOUT_MS_BOUNDED: must_be_between_30000_and_3600000/);
});

test("generated env uses the required encrypted-backup retention contract", () => {
  const directory = mkdtempSync(join(tmpdir(), "veriflow-generate-env-"));
  const envPath = join(directory, ".env");
  try {
    const generated = spawnSync(process.execPath, [
      join(root, "scripts/generate-env.mjs"),
      "--output", envPath,
      "--domain", "veriflow.example.com",
      "--backup-age-recipient", "age1q9k0naf5vesp855ylyn57jmyr22fdq640pxfduc2z22tmcanzgaqs9nk03"
    ], { cwd: root, encoding: "utf8" });
    assert.equal(generated.status, 0, `${generated.stdout || ""}${generated.stderr || ""}`);
    const checked = spawnSync(process.execPath, [join(root, "scripts/check-env.mjs"), envPath, "--deployment"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, VERIFLOW_BUILD_SHA: fullSha }
    });
    const output = `${checked.stdout || ""}${checked.stderr || ""}`;
    assert.equal(checked.status, 0, output);
    assert.match(output, /BACKUP_RETENTION_DAYS: set/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function runCheck(contents, extraEnv) {
  const directory = mkdtempSync(join(tmpdir(), "veriflow-check-env-"));
  const envPath = join(directory, ".env");
  writeFileSync(envPath, contents, { mode: 0o600 });
  try {
    const result = spawnSync(process.execPath, [join(root, "scripts/check-env.mjs"), envPath, "--deployment"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...extraEnv }
    });
    return { status: result.status, output: `${result.stdout || ""}${result.stderr || ""}` };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function validDeploymentEnv() {
  return `APP_DOMAIN=veriflow.example.com
PUBLIC_APP_URL=https://veriflow.example.com
CADDY_EMAIL=ops@example.com
POSTGRES_DB=veriflow
POSTGRES_USER=veriflow
POSTGRES_PASSWORD=a-secure-postgres-password
DATABASE_URL=postgresql://veriflow:a-secure-postgres-password@postgres:5432/veriflow
REDIS_URL=redis://redis:6379
JWT_SECRET=${"j".repeat(40)}
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=a-secure-admin-password
ADMIN_TOTP_SECRET_BASE32=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
WORKER_CALLBACK_TOKEN=${"w".repeat(32)}
NODE_ENV=production
AUTH_COOKIE_SECURE=true
BACKUP_AGE_RECIPIENT=age1q9k0naf5vesp855ylyn57jmyr22fdq640pxfduc2z22tmcanzgaqs9nk03
BACKUP_RETENTION_DAYS=90
DEPLOY_QUEUE_DRAIN_TIMEOUT_MS=1020000
`;
}
