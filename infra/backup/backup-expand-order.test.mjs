import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const verifyRestoreScript = readFileSync(join(process.cwd(), "infra/backup/verify-restore.sh"), "utf8");

test("pre-migration backup emits empty TOTP refs without querying a missing column", () => {
  const fixture = createFixture(false);
  try {
    runCapture(fixture);
    assert.equal(readFileSync(`${fixture.prefix}.totp`, "utf8"), "");
    assert.doesNotMatch(readFileSync(fixture.queryLog, "utf8"), /FROM "User"/);
  } finally {
    fixture.cleanup();
  }
});

test("post-migration backup captures every User TOTP ref", () => {
  const fixture = createFixture(true);
  try {
    runCapture(fixture);
    assert.equal(readFileSync(`${fixture.prefix}.totp`, "utf8"), "totp_111111111111111111111111\ntotp_222222222222222222222222\n");
    assert.match(readFileSync(fixture.queryLog, "utf8"), /FROM "User"/);
  } finally {
    fixture.cleanup();
  }
});

test("backup accepts the worker-readable proxy registry contract", () => {
  const root = mkdtempSync(join(tmpdir(), "veriflow-backup-proxy-mode-"));
  const registry = join(root, "registry");
  const destination = join(root, "snapshot");
  const binDir = join(root, "bin");
  mkdirSync(registry);
  mkdirSync(binDir);
  const fakeStat = join(binDir, "stat");
  writeFileSync(fakeStat, `#!/bin/sh
case "$2" in
  %a) printf '640\\n' ;;
  %g) printf '1001\\n' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  chmodSync(fakeStat, 0o700);
  const proxies = join(registry, "proxies.json");
  writeFileSync(proxies, "{}", { mode: 0o640 });
  chmodSync(proxies, 0o640);
  try {
    const result = spawnSync("sh", ["-c", '. "$1"; copy_secret_registry "$2"', "backup-proxy-mode-test", join(process.cwd(), "infra/backup/backup.sh"), destination], {
      cwd: process.cwd(),
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, BACKUP_LIB_ONLY: "true", BACKUP_SECRET_REGISTRY_DIR: registry, WORKER_SECRET_READER_GID: "1001" },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stdout, "1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("backup validates VNext registration provisioning references separately", () => {
  const root = mkdtempSync(join(tmpdir(), "veriflow-backup-registration-provisioning-"));
  const registry = join(root, "registration_provisioning.json");
  const refs = join(root, "registration-provisioning.refs");
  const ref = "registration_provisioning_111111111111111111111111";
  const record = {
    kind: "registration_provisioning_password",
    domain: "example.test",
    siteId: "site-1",
    emailAccountId: "email-1",
    registrationPlanHash: "a".repeat(64),
    bindingHash: "b".repeat(64),
    ownerIdentity: "registration_owner_1",
    leaseId: "lease-1",
    receiptId: "receipt-1",
    loginIdentifier: "member123",
    password: "Aa1!registration-secret"
  };
  writeFileSync(registry, JSON.stringify({ [ref]: record }), { mode: 0o600 });
  writeFileSync(refs, `${ref}|site-1|email-1|example.test|${record.registrationPlanHash}|${record.bindingHash}|${record.ownerIdentity}|lease-1|receipt-1\n`, { mode: 0o600 });
  try {
    const valid = runBackupFunction("validate_registration_provisioning_refs", registry, refs);
    assert.equal(valid.status, 0, valid.stderr || valid.stdout);
    writeFileSync(refs, `${ref}|wrong-site|email-1|example.test|${record.registrationPlanHash}|${record.bindingHash}|${record.ownerIdentity}|lease-1|receipt-1\n`, { mode: 0o600 });
    const mismatched = runBackupFunction("validate_registration_provisioning_refs", registry, refs);
    assert.notEqual(mismatched.status, 0);
    assert.match(mismatched.stderr, /registration provisioning registry has 1 invalid/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("backup validates typed-API auth state and permits only a clean pre-submit placeholder without a file", () => {
  const root = mkdtempSync(join(tmpdir(), "veriflow-backup-fulfillment-auth-"));
  const registry = join(root, "fulfillment-auth");
  const refs = join(root, "fulfillment-auth.refs");
  mkdirSync(registry, { mode: 0o750 });
  const contractHash = `sha256:${"c".repeat(64)}`;
  const ref = `fulfillment_auth_${createHash("sha256").update(`typed-api|fulfillment-1|site-1|${contractHash}`).digest("hex").slice(0, 40)}`;
  const entry = join(registry, `${ref}.json`);
  writeFileSync(entry, JSON.stringify({ schemaVersion: "fulfillment-typed-api-secret/v1", ref, fulfillmentRef: "fulfillment-1", siteId: "site-1", credentialRef: "credential-1", contractHash, token: "private-token" }), { mode: 0o640 });
  writeFileSync(refs, `${ref}|site-1|credential-1|fulfillment-1|submitted|2026-08-22T12:00:00.000Z|mutation-1\n`, { mode: 0o600 });
  try {
    assert.equal(runBackupFunction("validate_fulfillment_auth_refs", registry, refs).status, 0);
    writeFileSync(refs, `${ref}|site-1|credential-1|fulfillment-2|confirmed|2026-08-23T01:00:00.000Z|__NULL__\n`, { mode: 0o600 });
    assert.equal(runBackupFunction("validate_fulfillment_auth_refs", registry, refs).status, 0);
    writeFileSync(refs, `${ref}|site-1|credential-1|fulfillment-2|submitted|2026-08-23T01:00:00.000Z|mutation-2\n`, { mode: 0o600 });
    assert.notEqual(runBackupFunction("validate_fulfillment_auth_refs", registry, refs).status, 0);
    writeFileSync(refs, `${ref}|site-1|credential-1|fulfillment-2|confirmed|__NULL__|__NULL__\n`, { mode: 0o600 });
    assert.notEqual(runBackupFunction("validate_fulfillment_auth_refs", registry, refs).status, 0);
    writeFileSync(refs, `${ref}|site-1|credential-1|fulfillment-1|submitted|2026-08-22T12:00:00.000Z|mutation-1\n`, { mode: 0o600 });
    rmSync(entry);
    assert.notEqual(runBackupFunction("validate_fulfillment_auth_refs", registry, refs).status, 0);
    writeFileSync(refs, `${ref}|site-1|credential-1|fulfillment-1|invalid|2026-08-22T12:00:00.000Z|mutation-1\n`, { mode: 0o600 });
    assert.equal(runBackupFunction("validate_fulfillment_auth_refs", registry, refs).status, 0);
    writeFileSync(refs, `${ref}|site-1|credential-1|fulfillment-1|allocated|__NULL__|__NULL__\n`, { mode: 0o600 });
    assert.equal(runBackupFunction("validate_fulfillment_auth_refs", registry, refs).status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore verification supports pre-lineage schemas and rejects unsupported site-account refs", () => {
  assert.match(verifyRestoreScript, /to_jsonb\(c\)->>/);
  assert.match(verifyRestoreScript, /registrationPlanHash/);
  assert.doesNotMatch(verifyRestoreScript, /c\."registrationPlanHash"/);
  assert.match(verifyRestoreScript, /"secretRef" NOT LIKE/);
  assert.match(verifyRestoreScript, /site_account_%/);
  assert.match(verifyRestoreScript, /registration_provisioning_%/);
  assert.match(verifyRestoreScript, /fulfillment_auth_%/);
  assert.match(verifyRestoreScript, /site-account credentials contain unsupported secret reference types/);
});

function runBackupFunction(name, ...args) {
  return spawnSync("sh", ["-c", `. "$1"; ${name} "$2" "$3"`, "backup-function-test", join(process.cwd(), "infra/backup/backup.sh"), ...args], {
    cwd: process.cwd(),
    env: { ...process.env, BACKUP_LIB_ONLY: "true" },
    encoding: "utf8"
  });
}

function runCapture(fixture) {
  const result = spawnSync("sh", ["-c", '. "$1"; capture_database_refs "$2"', "backup-expand-test", fixture.script, fixture.prefix], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PATH: `${fixture.binDir}:${process.env.PATH}`,
      BACKUP_LIB_ONLY: "true",
      POSTGRES_USER: "test",
      POSTGRES_PASSWORD: "test",
      POSTGRES_DB: "test",
      MOCK_TOTP_COLUMN: fixture.hasColumn ? "1" : "0",
      MOCK_QUERY_LOG: fixture.queryLog
    },
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function createFixture(hasColumn) {
  const root = mkdtempSync(join(tmpdir(), "veriflow-backup-expand-"));
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  const fakePsql = join(binDir, "psql");
  writeFileSync(fakePsql, `#!/bin/sh
set -eu
args="$*"
printf '%s\\n' "$args" >>"$MOCK_QUERY_LOG"
case "$args" in
  *information_schema.columns*) printf '%s\\n' "$MOCK_TOTP_COLUMN" ;;
  *'FROM "User"'*)
    [ "$MOCK_TOTP_COLUMN" = 1 ] || exit 97
    printf '%s\\n' totp_111111111111111111111111 totp_222222222222222222222222
    ;;
  *) : ;;
esac
`, { mode: 0o700 });
  chmodSync(fakePsql, 0o700);
  const queryLog = join(root, "queries.log");
  writeFileSync(queryLog, "", { mode: 0o600 });
  return {
    hasColumn,
    binDir,
    queryLog,
    prefix: join(root, "refs"),
    script: join(process.cwd(), "infra/backup/backup.sh"),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}
