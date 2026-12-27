// Real verify-restore.sh control flow; checksum, age, tar and Docker boundaries
// are synthetic. No archive is decrypted/extracted and no container is started.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// An explicit source root permits the same regression suite to check an
// immutable baseline in an offline review. Normal repository runs need no env.
const root = process.env.VERIFLOW_TEST_SOURCE_ROOT
  ?? resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const script = join(root, 'infra/backup/verify-restore.sh');
const shell = '/bin/sh';
function commandPath(command) {
  const result = spawnSync(shell, ['-c', 'command -v "$1"', '--', command], { encoding: 'utf8' });
  assert.equal(result.status, 0, `Required local utility is unavailable: ${command}`);
  return result.stdout.trim();
}
function put(path, value, mode = 0o600) {
  writeFileSync(path, value, { mode });
  chmodSync(path, mode);
}
function harness(t, checksumTool = 'sha256sum') {
  const base = mkdtempSync(join(tmpdir(), 'veriflow-restore-error-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, 'bin');
  mkdirSync(bin);
  // No host PATH fallback: even a machine with Docker/age installed cannot
  // execute those programs through this harness.
  for (const utility of ['dirname', 'stat', 'awk', 'grep', 'mktemp', 'chmod', 'rm', 'mkdir']) {
    symlinkSync(commandPath(utility), join(bin, utility));
  }
  const archive = join(base, 'synthetic.tar.age');
  const payload = 'synthetic-not-encrypted-not-an-archive\n';
  const digest = createHash('sha256').update(payload).digest('hex');
  put(archive, payload);
  put(`${archive}.sha256`, `${digest}  synthetic.tar.age\n`);
  put(`${archive}.manifest`, 'format_version=2\nencrypted=true\nincludes=postgresql,secret-registry\n');
  const identity = join(base, 'synthetic.identity');
  put(identity, 'synthetic-not-an-age-key\n');
  const calls = join(base, 'calls');
  put(join(bin, checksumTool), `#!/bin/sh
if [ "\${MOCK_HASH_EMPTY:-0}" != 1 ]; then printf '%s  synthetic\\n' "$MOCK_DIGEST"; fi
exit "\${MOCK_HASH_EXIT:-0}"
`, 0o700);
  put(join(bin, 'docker'), `#!/bin/sh
printf 'docker %s\\n' "$*" >> "$MOCK_CALLS"
[ "$1" = rm ] && exit 0
exit 97
`, 0o700);
  put(join(bin, 'node'), '#!/bin/sh\nexit 98\n', 0o700);
  put(join(bin, 'age'), `#!/bin/sh
printf 'age\\n' >> "$MOCK_CALLS"
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then shift; printf 'synthetic plaintext\\n' > "$1"; exit 0; fi
  shift
done
exit 99
`, 0o700);
  put(join(bin, 'tar'), `#!/bin/sh
printf 'tar %s\\n' "$1" >> "$MOCK_CALLS"
case "$1" in
  -tf) printf 'database.dump\\n';;
  -tvf)
    if [ "\${MOCK_TAR_EMPTY:-0}" != 1 ]; then
      if [ "\${MOCK_TAR_LINK:-0}" = 1 ]; then
        printf 'lrwx------ synthetic/owner 0 2026-09-11 link -> outside\\n'
      else
        printf '%s\\n' '-rw------- synthetic/owner 1 2026-09-11 database.dump'
      fi
    fi
    exit "\${MOCK_TAR_EXIT:-0}";;
  -xf) exit 71;; # Sentinel: stop before any actual extraction.
  *) exit 99;;
esac
`, 0o700);
  const originals = [archive, `${archive}.sha256`, `${archive}.manifest`, identity];
  const originalBytes = originals.map(p => readFileSync(p));
  const env = { PATH: bin, HOME: base, TMPDIR: base, LC_ALL: 'C',
    MOCK_CALLS: calls, MOCK_DIGEST: digest };
  const run = (extra = {}) => spawnSync(shell, [script, archive], {
    cwd: base, env: { ...env, ...extra }, encoding: 'utf8', timeout: 5000,
  });
  const callsText = () => existsSync(calls) ? readFileSync(calls, 'utf8') : '';
  const unchanged = () => originals.forEach((p, i) => assert.deepEqual(readFileSync(p), originalBytes[i]));
  return { archive, identity, run, callsText, unchanged };
}

for (const tool of ['sha256sum', 'shasum']) {
  test(`${tool}: nonzero after a matching digest must not cross the identity gate`, t => {
    const h = harness(t, tool);
    const r = h.run({ MOCK_HASH_EXIT: '23' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /archive checksum command failed/);
    assert.doesNotMatch(r.stderr, /BACKUP_AGE_IDENTITY_FILE is required/);
    assert.equal(h.callsText(), '');
    h.unchanged();
  });
  test(`${tool}: successful digest retains the mandatory identity gate`, t => {
    const h = harness(t, tool);
    const r = h.run();
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /BACKUP_AGE_IDENTITY_FILE is required/);
    assert.equal(h.callsText(), '');
    h.unchanged();
  });
}

test('checksum failure without stdout remains fail-closed before decryption', t => {
  const h = harness(t);
  const r = h.run({ MOCK_HASH_EXIT: '23', MOCK_HASH_EMPTY: '1', BACKUP_AGE_IDENTITY_FILE: h.identity });
  assert.notEqual(r.status, 0);
  assert.equal(h.callsText(), '');
  h.unchanged();
});
test('checksum mismatch remains fail-closed before decryption', t => {
  const h = harness(t);
  const r = h.run({ MOCK_DIGEST: '0'.repeat(64), BACKUP_AGE_IDENTITY_FILE: h.identity });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /encrypted archive checksum mismatch/);
  assert.equal(h.callsText(), '');
  h.unchanged();
});
for (const empty of ['0', '1']) {
  test(`failed tar type inspection (${empty === '1' ? 'empty' : 'regular-looking'} stdout) never extracts`, t => {
    const h = harness(t);
    const r = h.run({ BACKUP_AGE_IDENTITY_FILE: h.identity, MOCK_TAR_EXIT: '24', MOCK_TAR_EMPTY: empty });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /archive entry type inspection failed/);
    assert.match(h.callsText(), /tar -tvf/);
    assert.doesNotMatch(h.callsText(), /tar -xf|docker (build|run|exec)/);
    h.unchanged();
  });
}
test('a successfully listed link remains rejected before extraction', t => {
  const h = harness(t);
  const r = h.run({ BACKUP_AGE_IDENTITY_FILE: h.identity, MOCK_TAR_LINK: '1' });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /links or unsupported entry types/);
  assert.doesNotMatch(h.callsText(), /tar -xf|docker (build|run|exec)/);
  h.unchanged();
});
test('successful regular-file inspection retains the next extraction boundary', t => {
  const h = harness(t);
  const r = h.run({ BACKUP_AGE_IDENTITY_FILE: h.identity });
  assert.equal(r.status, 71, r.stderr); // Mock extractor, not a restore pass.
  assert.match(h.callsText(), /tar -xf/);
  assert.doesNotMatch(h.callsText(), /docker (build|run|exec)/);
  h.unchanged();
});
test('public archive permissions remain forbidden', t => {
  const h = harness(t);
  chmodSync(h.archive, 0o644);
  const r = h.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /must not allow group\/other access/);
  assert.equal(h.callsText(), '');
  h.unchanged();
});
test('symlink archives remain forbidden', t => {
  const h = harness(t);
  const payload = readFileSync(h.archive);
  const target = `${h.archive}.target`;
  put(target, payload);
  rmSync(h.archive);
  symlinkSync(target, h.archive);
  const r = h.run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /regular non-symlink file/);
  assert.equal(h.callsText(), '');
  h.unchanged();
});
