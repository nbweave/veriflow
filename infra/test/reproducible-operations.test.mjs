// Offline infrastructure invariants. Docker, randomness and failing tools are
// mocked; these tests do not prove container startup, encryption or restoration.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const sentinel = 'SYNTHETIC_VALUE_MUST_NOT_BE_LOGGED';
const scripts = ['infra/deploy/release-revision.sh', 'infra/deploy/rollback-release.sh',
  'infra/deploy/restore-source-stamp.sh', 'infra/test/isolated-e2e/generate-env.sh',
  'infra/test/offline-verification/generate-env.sh'];
const read = p => readFileSync(p, 'utf8');
function put(p, value, mode = 0o600) {
  mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, value, { mode }); chmodSync(p, mode);
}
function harness(t, git = false) {
  const base = mkdtempSync(join(tmpdir(), 'veriflow-ops-synthetic-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo'), bin = join(base, 'bin'), out = join(base, 'runtime');
  mkdirSync(repo); mkdirSync(bin);
  for (const p of scripts) { mkdirSync(dirname(join(repo, p)), { recursive: true }); copyFileSync(join(root, p), join(repo, p)); }
  put(join(repo, '.gitignore'), 'ignored.data\n');
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: base, LANG: 'C', LC_ALL: 'C' };
  // Fixed synthetic output, never real credentials or TOTP material.
  put(join(bin, 'openssl'), '#!/bin/sh\nprintf "%s" "SyntheticOnlyABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"\n', 0o700);
  put(join(bin, 'python3'), '#!/bin/sh\nprintf "%s\\n" "SYNTHETICTESTONLY"\n', 0o700);
  let sha;
  if (git) {
    const g = args => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
    g(['init', '-q']); g(['add', '.']);
    g(['-c', 'user.name=Synthetic Test', '-c', 'user.email=synthetic@example.invalid', 'commit', '-qm', 'synthetic fixture']);
    sha = g(['rev-parse', 'HEAD']);
  }
  const run = (script, args = [], extra = {}) => spawnSync('bash', [join(repo, script), ...args], {
    cwd: repo, encoding: 'utf8', timeout: 10000, env: { ...env, ...extra }
  });
  return { base, repo, bin, out, env, sha, run };
}
function noSecret(result) { assert.ok(!`${result.stdout}${result.stderr}`.includes(sentinel)); }

for (const value of ['', 'unknown', 'a'.repeat(7), 'A'.repeat(40), 'z'.repeat(40)]) {
  test(`full-SHA validation rejects ${value || 'missing'}`, t => {
    const h = harness(t); const r = h.run(scripts[0], ['assert-full-sha', value]);
    assert.notEqual(r.status, 0); noSecret(r);
  });
}
test('source identity derives exact clean HEAD and accepts only that override', t => {
  const h = harness(t, true);
  for (const args of [['assert-source'], ['assert-source', h.sha]]) {
    const r = h.run(scripts[0], args); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout.trim(), h.sha);
  }
  assert.notEqual(h.run(scripts[0], ['assert-source', A]).status, 0);
});
for (const kind of ['no-git', 'tracked', 'untracked', 'git-failure']) {
  test(`source identity refuses ${kind} without creating runtime data`, t => {
    const h = harness(t, kind !== 'no-git');
    if (kind === 'tracked') put(join(h.repo, '.gitignore'), 'changed\n');
    if (kind === 'untracked') put(join(h.repo, 'new.data'), 'synthetic\n');
    if (kind === 'git-failure') put(join(h.bin, 'git'), '#!/bin/sh\nexit 127\n', 0o700);
    const r = h.run(scripts[0], ['assert-source']); assert.notEqual(r.status, 0); assert.ok(!existsSync(h.out)); noSecret(r);
  });
}
test('archive procedure excludes ignored local material; clean status alone does not', t => {
  const h = harness(t, true); put(join(h.repo, 'ignored.data'), sentinel);
  assert.equal(h.run(scripts[0], ['assert-source']).status, 0);
  const archive = execFileSync('git', ['archive', '--format=tar', h.sha], { cwd: h.repo, env: h.env });
  const listing = spawnSync('tar', ['-tf', '-'], { input: archive, encoding: 'utf8', env: h.env });
  assert.equal(listing.status, 0); assert.doesNotMatch(listing.stdout, /ignored\.data/);
  assert.match(listing.stdout, /infra\/deploy\/release-revision.sh/);
});
for (const [lane, variable] of [['isolated-e2e', 'E2E_RUNTIME_DIR'], ['offline-verification', 'OV_RUNTIME_DIR']]) {
  const script = `infra/test/${lane}/generate-env.sh`;
  test(`${lane}: exact source, private file, no inherited secrets, no regeneration`, t => {
    const h = harness(t, true);
    const extra = { [variable]: h.out, POSTGRES_PASSWORD: sentinel, JWT_SECRET: sentinel,
      ADMIN_PASSWORD: sentinel, ADMIN_TOTP_SECRET_BASE32: sentinel, WORKER_CALLBACK_TOKEN: sentinel,
      FIXTURE_ADMIN_TOKEN: sentinel, FIXTURE_SESSION_SECRET: sentinel };
    const first = h.run(script, [], extra); assert.equal(first.status, 0, first.stderr); noSecret(first);
    const file = join(h.out, '.env.local'), before = read(file);
    assert.ok(before.includes(`VERIFLOW_BUILD_SHA=${h.sha}\n`));
    assert.ok(!before.includes(sentinel)); assert.equal(statSync(file).mode & 0o777, 0o600);
    const second = h.run(script, [], extra); assert.notEqual(second.status, 0); noSecret(second);
    assert.equal(read(file), before); assert.match(second.stderr, /existing|retained/i);
  });
  for (const kind of ['bad-sha', 'dirty', 'retained', 'empty-directory', 'symlink', 'random-failure']) {
    test(`${lane}: refuses ${kind} before publishing an environment`, t => {
      const h = harness(t, true), extra = { [variable]: h.out };
      if (kind === 'bad-sha') extra.SOURCE_SHA = A;
      if (kind === 'dirty') put(join(h.repo, 'new.data'), 'synthetic');
      if (kind === 'retained') put(join(h.out, 'keep.data'), sentinel);
      if (kind === 'empty-directory') mkdirSync(h.out);
      if (kind === 'symlink') { mkdirSync(join(h.base, 'target')); symlinkSync(join(h.base, 'target'), h.out); }
      if (kind === 'random-failure') put(join(h.bin, 'openssl'), '#!/bin/sh\nexit 19\n', 0o700);
      const r = h.run(script, [], extra); assert.notEqual(r.status, 0); noSecret(r);
      assert.ok(!existsSync(join(h.out, '.env.local')));
      if (kind === 'retained') assert.equal(read(join(h.out, 'keep.data')), sentinel);
    });
  }
}
function recovery(t, source = A, release = A) {
  const h = harness(t); put(join(h.repo, '.veriflow-release-sha'), `${release}\n`);
  if (source !== null) put(join(h.repo, '.veriflow-source-sha'), `${source}\n`);
  put(join(h.repo, '.env'), '# synthetic only\n'); put(join(h.repo, 'backups/keep'), sentinel);
  const calls = join(h.base, 'docker.calls');
  put(join(h.bin, 'docker'), `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_CALLS"
if [ "$1" = image ]; then [ "\${MOCK_IMAGE_FAIL:-0}" = 0 ] || exit 55; echo "$MOCK_SHA"; exit 0; fi
if [ "$1" = inspect ]; then echo "\${MOCK_RUNNING_SHA:-$MOCK_SHA}"; exit 0; fi
if [ "$1" = compose ]; then
  case " $* " in *" ps -q "*) echo synthetic-container;; *" up "*) exit "\${MOCK_UP_EXIT:-0}";; esac
  exit 0
fi
exit 2
`, 0o700);
  const run = (args = [A, 'api', 'worker', 'web'], extra = {}) => h.run(scripts[1], args, { MOCK_CALLS: calls, MOCK_SHA: A, ...extra });
  return { ...h, calls, runRollback: run, callsText: () => existsSync(calls) ? read(calls) : '' };
}
for (const source of [B, null, 'unknown']) {
  test(`cross-release or unknown source (${source || 'missing'}) refuses before Docker and preserves evidence`, t => {
    const h = recovery(t, source); const r = h.runRollback(); assert.equal(r.status, 66, r.stderr);
    assert.equal(h.callsText(), ''); assert.equal(read(join(h.repo, '.veriflow-release-sha')).trim(), A);
    if (source !== null) assert.equal(read(join(h.repo, '.veriflow-source-sha')).trim(), source);
    assert.equal(read(join(h.repo, 'backups/keep')), sentinel); noSecret(r);
  });
}
test('same-source restart verifies images before up, never builds/pulls or changes stamps', t => {
  const h = recovery(t); const r = h.runRollback(); assert.equal(r.status, 0, r.stderr);
  const calls = h.callsText(); assert.ok(calls.indexOf('image inspect') < calls.indexOf(' up '));
  assert.match(calls, /--no-build/); assert.match(calls, /--pull never/);
  assert.doesNotMatch(calls, /prisma:migrate|pg_restore|down|volume rm|veriflow\/fixture/);
  assert.equal(read(join(h.repo, '.veriflow-source-sha')).trim(), A);
  assert.equal(read(join(h.repo, '.veriflow-release-sha')).trim(), A); noSecret(r);
});
for (const [name, extra] of [['missing image', { MOCK_IMAGE_FAIL: '1' }], ['wrong image label', { MOCK_SHA: B }],
  ['not-ready service', { MOCK_UP_EXIT: '42' }], ['runtime drift', { MOCK_RUNNING_SHA: B }]]) {
  test(`restart failure: ${name} propagates nonzero without relabeling`, t => {
    const h = recovery(t); const r = h.runRollback(undefined, extra); assert.notEqual(r.status, 0);
    if (name.includes('image')) assert.doesNotMatch(h.callsText(), / up /);
    if (name === 'not-ready service') assert.equal(r.status, 42);
    assert.equal(read(join(h.repo, '.veriflow-source-sha')).trim(), A); noSecret(r);
  });
}
test('changed completed marker and non-application service refuse before Docker', t => {
  const h = recovery(t, A, B); assert.equal(h.runRollback().status, 65); assert.equal(h.callsText(), '');
  put(join(h.repo, '.veriflow-release-sha'), `${A}\n`);
  assert.equal(h.runRollback([A, 'postgres']).status, 64); assert.equal(h.callsText(), '');
});
test('source-stamp helper refuses cross-source relabeling; same stamp is a no-op', t => {
  const h = recovery(t, B); let r = h.run(scripts[2], [A]); assert.equal(r.status, 66);
  assert.equal(read(join(h.repo, '.veriflow-source-sha')).trim(), B);
  put(join(h.repo, '.veriflow-source-sha'), `${A}\n`); r = h.run(scripts[2], [A]); assert.equal(r.status, 0);
  assert.equal(read(join(h.repo, '.veriflow-source-sha')).trim(), A);
});
function backup(t, payload = `not-real-encryption:${sentinel}`) {
  const h = harness(t), directory = join(h.base, 'backups'), archive = join(directory, 'veriflow-synthetic.tar.age');
  const digest = createHash('sha256').update(payload).digest('hex');
  put(archive, payload); put(`${archive}.sha256`, `${digest}  veriflow-synthetic.tar.age\n`);
  put(`${archive}.manifest`, 'format_version=2\nencrypted=true\nincludes=postgresql,secret-registry\n');
  const run = () => spawnSync('sh', [join(root, 'infra/backup/verify-latest.sh')], {
    encoding: 'utf8', timeout: 10000, env: { ...h.env, BACKUP_DIR: directory, BACKUP_MAX_AGE_SECONDS: '60' }
  });
  return { ...h, archive, digest, runBackup: run };
}
test('fresh nonempty synthetic envelope passes only metadata checks; archive is untouched', t => {
  const h = backup(t), before = read(h.archive), r = h.runBackup(); assert.equal(r.status, 0, r.stderr);
  assert.equal(read(h.archive), before); noSecret(r);
});
for (const kind of ['empty', 'partial', 'checksum', 'permissions', 'symlink', 'stale', 'future', 'hash-failure']) {
  test(`backup envelope rejects ${kind} and preserves existing data`, t => {
    const h = backup(t, kind === 'empty' ? '' : `not-real-encryption:${sentinel}`);
    if (kind === 'partial') rmSync(`${h.archive}.manifest`);
    if (kind === 'checksum') put(`${h.archive}.sha256`, `${'0'.repeat(64)}\n`);
    if (kind === 'permissions') chmodSync(h.archive, 0o644);
    if (kind === 'symlink') { const target = `${h.archive}.target`; copyFileSync(h.archive, target); rmSync(h.archive); symlinkSync(target, h.archive); }
    if (kind === 'stale' || kind === 'future') { const time = new Date(Date.now() + (kind === 'future' ? 3600000 : -3600000)); utimesSync(h.archive, time, time); }
    if (kind === 'hash-failure') put(join(h.bin, 'sha256sum'), `#!/bin/sh\nprintf '%s\\n' '${h.digest}  synthetic'\nexit 23\n`, 0o700);
    const before = read(h.archive), r = h.runBackup(); assert.notEqual(r.status, 0); noSecret(r); assert.equal(read(h.archive), before);
  });
}

test('boot overlay has separate resources, closed mutation gates and no duplicate build', () => {
  // Static contract only. Compose merge/daemon behavior is a deferred check.
  const overlay = read(join(root, 'infra/test/isolated-e2e/compose.operations.yml'));
  assert.match(overlay, /internal: true/);
  for (const resource of ['internal', 'edge', 'pgdata', 'redisdata', 'fixturedata', 'caddydata']) {
    assert.ok(overlay.includes(`name: veriflowops20260910_${resource}`));
  }
  for (const gate of ['BROWSER_EXECUTION_ENABLED', 'REGISTRATION_MUTATION_ENABLED',
    'PLACEMENT_MUTATION_ENABLED', 'TYPED_API_EXECUTION_ENABLED', 'VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED']) {
    assert.equal(overlay.split(`${gate}: "false"`).length - 1, 2);
  }
  assert.match(overlay, /127\.0\.0\.1:33000:3000/);
  assert.doesNotMatch(overlay, /\bbuild:|privileged:|network_mode:|docker\.sock|NODE_TLS_REJECT_UNAUTHORIZED/);
});
