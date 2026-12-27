import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const script = fileURLToPath(new URL("./verify-latest.sh", import.meta.url));

test("accepts a fresh private encrypted backup receipt with matching checksum", () => {
  const fixture = backupFixture();
  try {
    const result = spawnSync("sh", [script], {
      encoding: "utf8",
      env: { ...process.env, BACKUP_DIR: fixture.directory, BACKUP_MAX_AGE_SECONDS: "60" }
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  } finally {
    fixture.cleanup();
  }
});

test("rejects a checksum mismatch without reading backup contents", () => {
  const fixture = backupFixture();
  try {
    writePrivate(`${fixture.archive}.sha256`, `${"0".repeat(64)}  ${fixture.archive.split("/").at(-1)}\n`);
    const result = spawnSync("sh", [script], { encoding: "utf8", env: { ...process.env, BACKUP_DIR: fixture.directory } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /checksum mismatch/);
  } finally {
    fixture.cleanup();
  }
});

function backupFixture() {
  const directory = mkdtempSync(join(tmpdir(), "veriflow-backup-latest-"));
  const archive = join(directory, "veriflow-20260721T120000Z-1.tar.age");
  const payload = Buffer.from("encrypted-placeholder");
  writePrivate(archive, payload);
  const digest = createHash("sha256").update(payload).digest("hex");
  writePrivate(`${archive}.sha256`, `${digest}  ${archive.split("/").at(-1)}\n`);
  writePrivate(`${archive}.manifest`, "format_version=2\nencrypted=true\nincludes=postgresql,secret-registry\n");
  return { directory, archive, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

function writePrivate(path, contents) {
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}
