// Executes the real worker-entrypoint.sh with /bin/sh and the real certutil
// against throwaway roots. Proves NSS init/import/readback failures stop the
// script before the worker (setpriv ... node dist/main.js) is reached.
//
// Run: node --test infra/test/isolated-e2e/worker-entrypoint.test.mjs
// Needs: /bin/sh, certutil (libnss3-tools), openssl. Any uid works.
//
// Only three commands are stubbed, each recording its call to a trace file:
//   update-ca-certificates  (would rewrite the host CA bundle)
//   chown                   (pwuser does not exist outside the image)
//   setpriv                 (the worker start; reaching it = worker admitted)
// All paths go through VERIFLOW_E2E_ENTRYPOINT_ROOT, a temp dir. Synthetic CA
// keys are generated per run in that temp dir and deleted afterwards.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync, constants, existsSync, mkdirSync, mkdtempSync,
  readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// ENTRYPOINT_UNDER_TEST runs these assertions against another copy, e.g. the
// pre-fix script with only its paths prefixed, to show the cases discriminate.
const ENTRYPOINT = process.env.ENTRYPOINT_UNDER_TEST || join(HERE, 'worker-entrypoint.sh');
const NICKNAME = 'veriflow-fixture-ca';
const TRUST = 'C,,';
const SYSTEM_CA_FILE = '/usr/local/share/ca-certificates/veriflow-fixture-e2e.crt';

function onPath(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error(`PREREQUISITE_MISSING_${name}`);
}

const CERTUTIL = onPath('certutil');
const OPENSSL = onPath('openssl');
let work;
let stubBin;
let pki;
let caseCounter = 0;

function pemBody(text) {
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  return blocks.map((block) => block.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')).join('');
}

function makeCa(name, subject) {
  execFileSync(OPENSSL, [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', join(pki, `${name}.key`), '-out', join(pki, `${name}.crt`), '-days', '1',
    '-subj', subject,
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  return join(pki, `${name}.crt`);
}

function writeStub(directory, name, body) {
  const path = join(directory, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

before(() => {
  work = mkdtempSync(join(tmpdir(), 'veriflow-entrypoint-test-'));
  pki = join(work, 'pki');
  stubBin = join(work, 'stub-bin');
  mkdirSync(pki);
  mkdirSync(stubBin);
  writeStub(stubBin, 'update-ca-certificates',
    'printf "update-ca-certificates %s\\n" "$*" >>"$ENTRYPOINT_TEST_TRACE"\nexit "${ENTRYPOINT_TEST_UPDATE_CA_EXIT:-0}"');
  writeStub(stubBin, 'chown', 'printf "chown %s\\n" "$*" >>"$ENTRYPOINT_TEST_TRACE"');
  writeStub(stubBin, 'setpriv',
    'printf "WORKER_ADMITTED setpriv %s HOME=%s USER=%s\\n" "$*" "$HOME" "$USER" >>"$ENTRYPOINT_TEST_TRACE"');
  makeCa('fixture-ca', '/CN=VeriFlow Synthetic Fixture CA');
  // Same subject, new key: what a regenerated Caddy root looks like.
  makeCa('fixture-ca-rotated', '/CN=VeriFlow Synthetic Fixture CA');
  makeCa('other-ca', '/CN=VeriFlow Synthetic Other CA');
});

after(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

// A fresh fake container root with the directories the image provides.
function newRoot() {
  caseCounter += 1;
  const root = join(work, `case-${caseCounter}`);
  for (const directory of ['usr/local/share/ca-certificates', 'home/pwuser', 'app/storage/secrets', 'caller-home']) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  return root;
}

const nssDir = (root) => join(root, 'home/pwuser/.pki/nssdb');
const certutil = (...args) => execFileSync(CERTUTIL, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function runEntrypoint(root, caPath, { env = {}, pathPrefix = [] } = {}) {
  const trace = join(root, 'trace.log');
  writeFileSync(trace, '');
  const result = spawnSync('/bin/sh', [ENTRYPOINT], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      PATH: [...pathPrefix, stubBin, dirname(CERTUTIL), '/usr/bin', '/bin'].join(delimiter),
      HOME: join(root, 'caller-home'),
      LC_ALL: 'C',
      CADDY_ROOT_CA: caPath,
      VERIFLOW_E2E_ENTRYPOINT_ROOT: root,
      VERIFLOW_E2E_CA_WAIT_SECONDS: '0',
      ENTRYPOINT_TEST_TRACE: trace,
      ...env,
    },
  });
  assert.equal(result.error, undefined, `entrypoint did not run: ${result.error}`);
  return { ...result, trace: readFileSync(trace, 'utf8') };
}

function assertStoppedBeforeWorker(run, reason) {
  assert.equal(run.signal, null);
  assert.equal(run.status, 1, `expected exit 1, got ${run.status}; stderr:\n${run.stderr}`);
  assert.match(run.stderr, /worker-entrypoint: FATAL: .*; worker not started\n/);
  assert.match(run.stderr, reason);
  assert.doesNotMatch(run.trace, /WORKER_ADMITTED/, 'setpriv/worker must not be reached');
  assert.doesNotMatch(run.trace, /chown .*\.pki/, 'NSS dir must not be handed to pwuser');
  const caBody = pemBody(readFileSync(join(pki, 'fixture-ca.crt'), 'utf8'));
  assert.ok(!run.stderr.replace(/\s+/g, '').includes(caBody.slice(0, 64)), 'no certificate material in diagnostics');
}

function assertAdmittedWithTrust(run, root, caPath) {
  assert.equal(run.status, 0, `expected exit 0; stderr:\n${run.stderr}`);
  assert.equal(run.stderr, '');
  // Independent readback with the real certutil, outside the script.
  const listing = certutil('-d', `sql:${nssDir(root)}`, '-L');
  const rows = listing.split('\n').filter((line) => line.split(/\s+/)[0] === NICKNAME);
  assert.deepEqual(rows.map((line) => line.trim().split(/\s+/)), [[NICKNAME, TRUST]]);
  const stored = certutil('-d', `sql:${nssDir(root)}`, '-L', '-n', NICKNAME, '-a');
  assert.equal(pemBody(stored), pemBody(readFileSync(caPath, 'utf8')));
  assert.deepEqual(readFileSync(join(root, SYSTEM_CA_FILE)), readFileSync(caPath));
  const lines = run.trace.trim().split('\n');
  const nssHandOver = lines.indexOf(`chown -R pwuser:pwuser ${root}/home/pwuser/.pki`);
  const worker = lines.indexOf(`WORKER_ADMITTED setpriv --reuid=1001 --regid=1001 --init-groups node dist/main.js HOME=${root}/home/pwuser USER=pwuser`);
  assert.ok(lines[0] === 'update-ca-certificates ', run.trace);
  assert.ok(nssHandOver > 0 && worker > nssHandOver, run.trace);
  assert.equal(worker, lines.length - 1, 'worker start is the last action');
}

describe('worker-entrypoint.sh NSS trust is fail-closed', () => {
  test('(a) valid synthetic CA: NSS readback shows trust, then the worker is admitted', () => {
    const root = newRoot();
    const ca = join(pki, 'fixture-ca.crt');
    assertAdmittedWithTrust(runEntrypoint(root, ca), root, ca);
  });

  test('(a) restart over the existing NSS database re-verifies and is admitted', () => {
    const root = newRoot();
    const ca = join(pki, 'fixture-ca.crt');
    assertAdmittedWithTrust(runEntrypoint(root, ca), root, ca);
    assert.ok(existsSync(join(nssDir(root), 'cert9.db')));
    assertAdmittedWithTrust(runEntrypoint(root, ca), root, ca);
  });

  test('(b) corrupt CA file stops at NSS import', () => {
    const root = newRoot();
    const ca = join(root, 'corrupt.crt');
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n');
    assertStoppedBeforeWorker(runEntrypoint(root, ca), /NSS import of .* failed/);
  });

  test('(b) empty CA file stops at NSS import', () => {
    const root = newRoot();
    const ca = join(root, 'empty.crt');
    writeFileSync(ca, '');
    assertStoppedBeforeWorker(runEntrypoint(root, ca), /NSS import of .* failed/);
  });

  test('(b) CA that never appears stops before any trust step', () => {
    const root = newRoot();
    const run = runEntrypoint(root, join(root, 'absent.crt'), { env: { VERIFLOW_E2E_CA_WAIT_SECONDS: '1' } });
    assertStoppedBeforeWorker(run, /fixture CA .*absent\.crt not found after 1s/);
    assert.equal(run.trace, '');
  });

  test('(b) nickname already bound to a different CA subject: real import failure stops', () => {
    const root = newRoot();
    mkdirSync(nssDir(root), { recursive: true });
    certutil('-d', `sql:${nssDir(root)}`, '-N', '--empty-password');
    certutil('-d', `sql:${nssDir(root)}`, '-A', '-t', TRUST, '-n', NICKNAME, '-i', join(pki, 'other-ca.crt'));
    assertStoppedBeforeWorker(runEntrypoint(root, join(pki, 'fixture-ca.crt')), /NSS import of .* failed/);
  });

  test('(c) NSS init failure (key4.db obstructed) stops', () => {
    const root = newRoot();
    // A directory where certutil -N must create key4.db: fails for any uid, root included.
    mkdirSync(join(nssDir(root), 'key4.db'), { recursive: true });
    assertStoppedBeforeWorker(runEntrypoint(root, join(pki, 'fixture-ca.crt')), /NSS database init in .* failed/);
  });

  test('(c) NSS database directory cannot be created stops', () => {
    const root = newRoot();
    writeFileSync(join(root, 'home/pwuser/.pki'), 'not a directory');
    assertStoppedBeforeWorker(runEntrypoint(root, join(pki, 'fixture-ca.crt')),
      /creating NSS database directory .* failed/);
  });

  test('(d) readback mismatch: same CA already stored under another nickname (import exits 0)', () => {
    const root = newRoot();
    mkdirSync(nssDir(root), { recursive: true });
    certutil('-d', `sql:${nssDir(root)}`, '-N', '--empty-password');
    certutil('-d', `sql:${nssDir(root)}`, '-A', '-t', 'p,,', '-n', 'stale-fixture-ca', '-i', join(pki, 'fixture-ca.crt'));
    const run = runEntrypoint(root, join(pki, 'fixture-ca.crt'));
    assertStoppedBeforeWorker(run, /NSS readback: expected exactly one 'veriflow-fixture-ca' entry with trust 'C,,'/);
    // Precondition of the case: NSS really accepted the import and kept the old nickname.
    assert.match(certutil('-d', `sql:${nssDir(root)}`, '-L'), /^stale-fixture-ca\s+C,,\s*$/m);
  });

  test('(d) readback mismatch: rotated same-subject CA leaves two entries under the nickname', () => {
    const root = newRoot();
    mkdirSync(nssDir(root), { recursive: true });
    certutil('-d', `sql:${nssDir(root)}`, '-N', '--empty-password');
    certutil('-d', `sql:${nssDir(root)}`, '-A', '-t', TRUST, '-n', NICKNAME, '-i', join(pki, 'fixture-ca.crt'));
    const run = runEntrypoint(root, join(pki, 'fixture-ca-rotated.crt'));
    assertStoppedBeforeWorker(run, /NSS readback: expected exactly one 'veriflow-fixture-ca' entry/);
  });

  test('(d) readback mismatch: PEM bundle source imports only its first certificate', () => {
    const root = newRoot();
    const bundle = join(root, 'bundle.crt');
    writeFileSync(bundle, readFileSync(join(pki, 'fixture-ca.crt'), 'utf8') + readFileSync(join(pki, 'other-ca.crt'), 'utf8'));
    const run = runEntrypoint(root, bundle);
    assertStoppedBeforeWorker(run, /NSS readback: 'veriflow-fixture-ca' does not hold exactly the certificate in .*bundle\.crt/);
    // The table alone looked healthy: one row with the expected trust.
    assert.match(certutil('-d', `sql:${nssDir(root)}`, '-L'), /^veriflow-fixture-ca\s+C,,\s*$/m);
  });

  test('(d) readback mismatch: DER source cannot be compared and stops', () => {
    const root = newRoot();
    const der = join(root, 'fixture-ca.der');
    execFileSync(OPENSSL, ['x509', '-in', join(pki, 'fixture-ca.crt'), '-outform', 'DER', '-out', der]);
    assertStoppedBeforeWorker(runEntrypoint(root, der), /NSS readback: .* holds no PEM certificate to compare/);
  });

  test('(d) readback mismatch: trust column not as imported (fault-injected listing) stops', () => {
    // Fault injection, labelled as such: a certutil shim delegates every call to
    // the real certutil and only rewrites the trust column of the plain -L table
    // to "c,," (valid, not trusted). No real-certutil sequence produced a
    // trust-only mismatch, so this exercises the trust comparison itself.
    const root = newRoot();
    const shimDir = join(root, 'shim-bin');
    mkdirSync(shimDir);
    writeStub(shimDir, 'certutil', [
      `real='${CERTUTIL}'`,
      'case " $* " in',
      '  *" -L "*" -n "* | *" -n "*" -L "*) exec "$real" "$@" ;;',
      `  *" -L "*) "$real" "$@" | sed 's/^\\(${NICKNAME}  *\\)C,,/\\1c,,/'; exit 0 ;;`,
      'esac',
      'exec "$real" "$@"',
    ].join('\n'));
    const run = runEntrypoint(root, join(pki, 'fixture-ca.crt'), { pathPrefix: [shimDir] });
    assertStoppedBeforeWorker(run, /NSS readback: expected exactly one 'veriflow-fixture-ca' entry with trust 'C,,'/);
    // The real store is fine; only the readback was falsified.
    assert.match(certutil('-d', `sql:${nssDir(root)}`, '-L'), /^veriflow-fixture-ca\s+C,,\s*$/m);
  });

  test('system CA store update failure stops before NSS and worker', () => {
    const root = newRoot();
    const run = runEntrypoint(root, join(pki, 'fixture-ca.crt'), { env: { ENTRYPOINT_TEST_UPDATE_CA_EXIT: '1' } });
    assertStoppedBeforeWorker(run, /update-ca-certificates failed/);
    assert.equal(existsSync(nssDir(root)), false);
  });

  test('test seams are rejected when malformed', () => {
    const root = newRoot();
    const ca = join(pki, 'fixture-ca.crt');
    assertStoppedBeforeWorker(runEntrypoint(root, ca, { env: { VERIFLOW_E2E_ENTRYPOINT_ROOT: 'relative/root' } }),
      /VERIFLOW_E2E_ENTRYPOINT_ROOT must be an absolute path/);
    assertStoppedBeforeWorker(runEntrypoint(root, ca, { env: { VERIFLOW_E2E_CA_WAIT_SECONDS: '3s' } }),
      /VERIFLOW_E2E_CA_WAIT_SECONDS must be a non-negative integer/);
  });

  test('the isolated stack never sets the test seams (container paths stay exact)', () => {
    for (const name of ['compose.yml', 'compose.operations.yml', 'env.example', 'generate-env.sh', 'Dockerfile.worker']) {
      const text = readFileSync(join(HERE, name), 'utf8');
      assert.doesNotMatch(text, /VERIFLOW_E2E_ENTRYPOINT_ROOT|VERIFLOW_E2E_CA_WAIT_SECONDS/, name);
    }
    const script = readFileSync(ENTRYPOINT, 'utf8');
    assert.match(script, /ROOT="\$\{VERIFLOW_E2E_ENTRYPOINT_ROOT:-\}"/);
    assert.match(script, /CA_WAIT_SECONDS="\$\{VERIFLOW_E2E_CA_WAIT_SECONDS:-30\}"/);
    assert.doesNotMatch(script, /2>\/dev\/null \|\| true/);
  });
});
