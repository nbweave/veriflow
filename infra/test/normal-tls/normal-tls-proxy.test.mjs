// Normal certificate validation through a forward proxy, in ordinary sandboxed
// Chromium, with a synthetic CA trusted ONLY through a per-test NSS database
// ($HOME/.pki/nssdb, populated by certutil). No SPKI allowlist, no
// certificate-ignore flag, no ignoreHTTPSErrors, no --no-sandbox, no system or
// global trust change.
//
// Run as a NON-ROOT user (Chromium's sandbox refuses uid 0, and --no-sandbox is
// not allowed here):
//   node --test infra/test/normal-tls/normal-tls-proxy.test.mjs
// Needs: openssl, certutil (libnss3-tools), the workspace Playwright and its
// matching Chromium (PLAYWRIGHT_BROWSERS_PATH may select the cache), Linux /proc.
// Everything is loopback: an HTTPS origin and a CONNECT proxy in this process.
// The proxy tunnels only the synthetic *.veriflow.test names (which resolve
// nowhere) and refuses anything else. Optional: NORMAL_TLS_EVIDENCE_FILE=<path>
// writes versions, the observed browser process and per-case results as JSON.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync, constants, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const workerRequire = createRequire(join(REPO, 'apps/worker/package.json'));
const { chromium } = workerRequire('playwright');
const PLAYWRIGHT_VERSION = workerRequire('playwright/package.json').version;

const ORIGIN_HOST = 'origin.veriflow.test';
const MISMATCH_HOST = 'mismatch.veriflow.test';
const CA_A_NAME = 'VeriFlow Synthetic TLS Root A';
const CA_B_NAME = 'VeriFlow Synthetic TLS Root B';
// The worker's own launch shape (apps/worker/src/browser-pool.ts launchSlot and
// createLease): sandboxed headless launch with these args, proxy set per context
// with bypass "". --use-system-ca is what the pool adds for the canonical
// controlled fixture; Chromium 149 has no such switch (it is a Node.js flag
// name), so it changes nothing and trust still comes only from the NSS DB.
const WORKER_POOL_ARGS = ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--use-system-ca'];
// Any of these in the real browser argv would void the proof.
const FORBIDDEN_FLAG_PREFIXES = [
  '--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--ignore-ssl-errors',
  '--allow-insecure-localhost', '--disable-web-security', '--test-type', '--ignore-urlfetcher-cert-requests',
];

function onPath(name) {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue;
    try {
      accessSync(join(directory, name), constants.X_OK);
      return join(directory, name);
    } catch {}
  }
  throw new Error(`PREREQUISITE_MISSING_${name}`);
}

const OPENSSL = onPath('openssl');
const CERTUTIL = onPath('certutil');
const evidence = { scope: 'synthetic loopback CA/leaf, per-test NSS DB, local CONNECT proxy', cases: [] };
let work;
let pki;
let origin;
let mismatchOrigin;
let proxy;

const openssl = (...args) => execFileSync(OPENSSL, args, { cwd: pki, stdio: ['ignore', 'pipe', 'pipe'] });
const certutil = (...args) => execFileSync(CERTUTIL, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function makeCa(name, subject) {
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', `${name}.key`, '-out', `${name}.crt`, '-days', '2', '-subj', `/CN=${subject}`,
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    '-addext', 'subjectKeyIdentifier=hash');
}

function makeLeaf(name, caName, dnsName) {
  writeFileSync(join(pki, `${name}.ext`), [
    `subjectAltName=DNS:${dnsName}`, 'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth',
    'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid',
  ].join('\n') + '\n');
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', `/CN=${dnsName}`);
  openssl('x509', '-req', '-in', `${name}.csr`, '-CA', `${caName}.crt`, '-CAkey', `${caName}.key`,
    '-set_serial', `0x${randomBytes(12).toString('hex')}`, '-days', '2', '-extfile', `${name}.ext`, '-out', `${name}.crt`);
  return { key: readFileSync(join(pki, `${name}.key`)), cert: readFileSync(join(pki, `${name}.crt`)) };
}

function listen(server) {
  const sockets = new Set();
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done({
      port: server.address().port,
      close: () => new Promise((closed) => { for (const socket of sockets) socket.destroy(); server.close(() => closed()); }),
    }));
  });
}

async function startOrigin(leaf) {
  const requests = [];
  const tlsClientErrors = [];
  const server = https.createServer({ ...leaf, minVersion: 'TLSv1.2' }, (request, response) => {
    const nonce = new URL(request.url, 'https://placeholder.invalid').searchParams.get('nonce') ?? '';
    requests.push({ host: request.headers.host, nonce });
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`<!doctype html><title>synthetic origin</title><p id="nonce">${nonce.replace(/[^0-9a-f]/g, '')}</p>`);
  });
  server.on('tlsClientError', (error) => tlsClientErrors.push(error.code ?? 'TLS_CLIENT_ERROR'));
  return { ...(await listen(server)), requests, tlsClientErrors };
}

async function startConnectProxy(routes) {
  const log = [];
  const server = http.createServer((request, response) => {
    log.push({ method: request.method, target: request.url, decision: 'DENIED_NOT_CONNECT' });
    response.writeHead(403).end();
  });
  server.on('connect', (request, client, head) => {
    const port = routes.get(request.url);
    if (!port) {
      log.push({ method: 'CONNECT', target: request.url, decision: 'DENIED' });
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    log.push({ method: 'CONNECT', target: request.url, decision: 'TUNNELLED' });
    const upstream = net.connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  return { ...(await listen(server)), log };
}

// ---- /proc observation of the real browser process ----
function parentOf(pid) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
}
function processesWithParent(parent) {
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try { if (parentOf(Number(entry)) === parent) found.push(Number(entry)); } catch {}
  }
  return found;
}
function readProc(pid, file) {
  try { return readFileSync(`/proc/${pid}/${file}`, 'utf8'); } catch { return null; }
}
function observeBrowser(home) {
  const browsers = processesWithParent(process.pid)
    .map((pid) => ({ pid, exe: (() => { try { return readlinkSync(`/proc/${pid}/exe`); } catch { return null; } })() }))
    .filter((row) => row.exe && /chrom/i.test(row.exe));
  assert.equal(browsers.length, 1, `expected one browser child process, saw ${JSON.stringify(browsers)}`);
  const [{ pid, exe }] = browsers;
  const argv = (readProc(pid, 'cmdline') ?? '').split('\0').filter(Boolean);
  const descendants = [];
  for (let frontier = [pid]; frontier.length;) {
    const next = frontier.flatMap((parent) => processesWithParent(parent));
    descendants.push(...next);
    frontier = next;
  }
  // Chromium rewrites child process titles, so a child's cmdline can be one
  // space-joined string rather than NUL-separated argv.
  const renderers = descendants
    .map((child) => ({ argv: (readProc(child, 'cmdline') ?? '').split(/[\0 ]/), status: readProc(child, 'status') ?? '' }))
    .filter((child) => child.argv.includes('--type=renderer'))
    .map((child) => ({
      seccomp: /^Seccomp:\s*(\d+)/m.exec(child.status)?.[1] ?? null,
      noNewPrivs: /^NoNewPrivs:\s*(\d+)/m.exec(child.status)?.[1] ?? null,
    }));
  const nssDbFds = [];
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    try {
      const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (target.startsWith(join(home, '.pki/nssdb'))) nssDbFds.push(target.slice(home.length));
    } catch {}
  }
  return { pid, executable: exe, argv, renderers, nssDbFdsUnderHome: [...new Set(nssDbFds)].sort() };
}
// A renderer applies its own seccomp filter during startup, so one that was
// just forked (e.g. for an error page) can briefly read Seccomp: 0. Re-read
// for up to 3 s; the assertions still require every renderer to reach mode 2.
async function observeSettledBrowser(home) {
  let observed;
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    observed = { ...observeBrowser(home), observationAttempts: attempt };
    if (observed.renderers.length && observed.renderers.every((renderer) => renderer.seccomp === '2')) break;
    await new Promise((settle) => setTimeout(settle, 100));
  }
  return observed;
}

// ---- one isolated NSS profile per case ----
function nssHome(label, setup) {
  const home = mkdtempSync(join(work, `home-${label}-`));
  const db = join(home, '.pki/nssdb');
  mkdirSync(db, { recursive: true });
  certutil('-d', `sql:${db}`, '-N', '--empty-password');
  setup(db);
  return { home, listing: certutil('-d', `sql:${db}`, '-L') };
}
const importCa = (caName, trust) => (db) =>
  certutil('-d', `sql:${db}`, '-A', '-t', trust, '-n', `synthetic-${caName}`, '-i', join(pki, `${caName}.crt`));

// shape 'launch-proxy': proxy given at launch (visible as --proxy-server).
// shape 'worker-pool': the worker pool's launch args, proxy given per context.
async function visit(label, { home, listing }, host, shape = 'launch-proxy') {
  const nonce = randomBytes(16).toString('hex');
  const proxyMark = proxy.log.length;
  const originMark = origin.requests.length + mismatchOrigin.requests.length;
  const proxyServer = `http://127.0.0.1:${proxy.port}`;
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    ...(shape === 'worker-pool' ? { args: WORKER_POOL_ARGS } : { proxy: { server: proxyServer } }),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, TMPDIR: tmpdir(), LANG: 'C.UTF-8', TZ: 'UTC' },
  });
  let row;
  try {
    const context = await browser.newContext({
      ignoreHTTPSErrors: false,
      ...(shape === 'worker-pool' ? { proxy: { server: proxyServer, bypass: '' } } : {}),
    });
    const page = await context.newPage();
    let response = null;
    let navigationError = null;
    try {
      response = await page.goto(`https://${host}/?nonce=${nonce}`, { timeout: 20_000 });
    } catch (error) {
      navigationError = String(error?.message ?? error).split('\n')[0];
    }
    const observed = await observeSettledBrowser(home);
    row = {
      case: label,
      shape,
      url: `https://${host}/`,
      nssListing: listing.split('\n').map((line) => line.trim())
        .filter((line) => line && !/^(Certificate Nickname|SSL,S\/MIME)/.test(line)),
      status: response ? response.status() : null,
      bodyNonceMatches: response ? (await page.textContent('#nonce')) === nonce : false,
      securityDetails: response ? await response.securityDetails() : null,
      navigationError,
      proxyLog: proxy.log.slice(proxyMark),
      originHttpRequests: origin.requests.length + mismatchOrigin.requests.length - originMark,
      browserVersion: browser.version(),
      observed,
    };
    await context.close();
  } finally {
    await browser.close();
  }
  evidence.cases.push(row);
  evidence.browserVersion = row.browserVersion;
  evidence.observedExecutable = row.observed.executable;
  evidence.observedArgv = row.observed.argv;
  return row;
}

function assertNormalBrowserPath(row) {
  const { argv, renderers } = row.observed;
  for (const prefix of FORBIDDEN_FLAG_PREFIXES) {
    assert.equal(argv.some((arg) => arg.startsWith(prefix)), false, `forbidden flag ${prefix} in ${argv.join(' ')}`);
  }
  if (row.shape === 'worker-pool') {
    // Per-context proxy: nothing at launch level; the tunnel in the proxy log is
    // the proof of routing, since *.veriflow.test resolves nowhere else.
    for (const arg of WORKER_POOL_ARGS) assert.ok(argv.includes(arg), `worker pool arg ${arg} missing`);
    assert.equal(argv.some((arg) => arg.startsWith('--proxy-server')), false);
  } else {
    assert.ok(argv.includes(`--proxy-server=http://127.0.0.1:${proxy.port}`), 'browser must be pointed at the proxy');
  }
  // The sandbox is really on: every renderer runs under a seccomp-bpf filter.
  assert.ok(renderers.length >= 1, 'a renderer process must exist');
  for (const renderer of renderers) assert.deepEqual(renderer, { seccomp: '2', noNewPrivs: '1' });
  // The browser opened the per-test NSS database, not some other trust store.
  assert.ok(row.observed.nssDbFdsUnderHome.includes('/.pki/nssdb/cert9.db'), JSON.stringify(row.observed.nssDbFdsUnderHome));
  // Every proxy request was a tunnel to a synthetic name: nothing else was attempted through it.
  assert.ok(row.proxyLog.length >= 1);
  for (const entry of row.proxyLog) assert.equal(entry.decision, 'TUNNELLED', JSON.stringify(entry));
}

function assertCertificateRefused(row, code) {
  assertNormalBrowserPath(row);
  assert.equal(row.status, null);
  assert.match(row.navigationError ?? '', new RegExp(`net::${code}`));
  // The tunnel was built, so the refusal is certificate validation, not routing,
  // and the origin never received an HTTP request.
  assert.ok(row.proxyLog.some((entry) => entry.target === `${new URL(row.url).hostname}:443`));
  assert.equal(row.originHttpRequests, 0);
}

before(async () => {
  assert.notEqual(process.getuid?.(), 0,
    'NON_ROOT_REQUIRED: Chromium refuses its sandbox as uid 0 and --no-sandbox is not allowed; run as an ordinary user');
  work = mkdtempSync(join(tmpdir(), 'veriflow-normal-tls-'));
  pki = join(work, 'pki');
  mkdirSync(pki);
  makeCa('ca-a', CA_A_NAME);
  makeCa('ca-b', CA_B_NAME);
  origin = await startOrigin(makeLeaf('leaf-origin', 'ca-a', ORIGIN_HOST));
  // Issued by the trusted CA, but for a different name than the one browsed.
  mismatchOrigin = await startOrigin(makeLeaf('leaf-wrong-name', 'ca-a', 'other-name.veriflow.test'));
  proxy = await startConnectProxy(new Map([[`${ORIGIN_HOST}:443`, origin.port], [`${MISMATCH_HOST}:443`, mismatchOrigin.port]]));
  Object.assign(evidence, {
    node: process.version,
    playwright: PLAYWRIGHT_VERSION,
    playwrightBrowsersPath: process.env.PLAYWRIGHT_BROWSERS_PATH ?? null,
    uid: process.getuid(),
    openssl: execFileSync(OPENSSL, ['version'], { encoding: 'utf8' }).trim(),
    certutil: CERTUTIL,
    nss: (() => {
      try { return execFileSync('dpkg-query', ['-W', '-f=${Package} ${Version}', 'libnss3-tools'], { encoding: 'utf8' }); }
      catch { return 'UNKNOWN_NOT_DPKG'; }
    })(),
  });
});

after(async () => {
  await Promise.all([origin?.close(), mismatchOrigin?.close(), proxy?.close()]);
  if (work) rmSync(work, { recursive: true, force: true });
  const target = process.env.NORMAL_TLS_EVIDENCE_FILE;
  if (target) writeFileSync(target, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
});

describe('normal TLS through a CONNECT proxy with a per-test NSS trust store', { timeout: 180_000 }, () => {
  test('positive: synthetic CA trusted (C,,) in $HOME/.pki/nssdb -> page loads over HTTPS via the proxy', async () => {
    const row = await visit('trusted-ca', nssHome('trusted', importCa('ca-a', 'C,,')), ORIGIN_HOST);
    assertNormalBrowserPath(row);
    assert.equal(row.navigationError, null);
    assert.equal(row.status, 200);
    assert.equal(row.bodyNonceMatches, true);
    assert.equal(row.securityDetails.issuer, CA_A_NAME);
    assert.equal(row.securityDetails.subjectName, ORIGIN_HOST);
    assert.match(row.securityDetails.protocol, /^TLS 1\.[23]$/);
    assert.deepEqual(row.proxyLog.map((entry) => entry.target), [`${ORIGIN_HOST}:443`]);
    assert.equal(row.originHttpRequests, 1);
  });

  test('negative: empty per-test NSS DB (no CA imported) -> ERR_CERT_AUTHORITY_INVALID', async () => {
    assertCertificateRefused(await visit('no-ca', nssHome('empty', () => {}), ORIGIN_HOST), 'ERR_CERT_AUTHORITY_INVALID');
  });

  test('negative: an unrelated synthetic CA trusted instead -> ERR_CERT_AUTHORITY_INVALID', async () => {
    assertCertificateRefused(await visit('other-ca', nssHome('other', importCa('ca-b', 'C,,')), ORIGIN_HOST),
      'ERR_CERT_AUTHORITY_INVALID');
  });

  test('negative: the right CA present without trust flags (",,") -> ERR_CERT_AUTHORITY_INVALID', async () => {
    assertCertificateRefused(await visit('ca-untrusted-flags', nssHome('noflags', importCa('ca-a', ',,')), ORIGIN_HOST),
      'ERR_CERT_AUTHORITY_INVALID');
  });

  test('negative: trusted CA but certificate issued for another name -> ERR_CERT_COMMON_NAME_INVALID', async () => {
    assertCertificateRefused(await visit('name-mismatch', nssHome('mismatch', importCa('ca-a', 'C,,')), MISMATCH_HOST),
      'ERR_CERT_COMMON_NAME_INVALID');
  });

  test('worker-pool shape, positive: same launch args and per-context proxy, trusted CA -> loads via the proxy', async () => {
    const row = await visit('worker-pool-trusted-ca', nssHome('pool-trusted', importCa('ca-a', 'C,,')), ORIGIN_HOST, 'worker-pool');
    assertNormalBrowserPath(row);
    assert.equal(row.navigationError, null);
    assert.equal(row.status, 200);
    assert.equal(row.bodyNonceMatches, true);
    assert.equal(row.securityDetails.issuer, CA_A_NAME);
    assert.deepEqual(row.proxyLog.map((entry) => entry.target), [`${ORIGIN_HOST}:443`]);
    assert.equal(row.originHttpRequests, 1);
  });

  test('worker-pool shape, negative: empty per-test NSS DB -> ERR_CERT_AUTHORITY_INVALID', async () => {
    assertCertificateRefused(await visit('worker-pool-no-ca', nssHome('pool-empty', () => {}), ORIGIN_HOST, 'worker-pool'),
      'ERR_CERT_AUTHORITY_INVALID');
  });

  test('drift guard: the worker pool still launches with the shape mirrored here', () => {
    const pool = readFileSync(join(REPO, 'apps/worker/src/browser-pool.ts'), 'utf8');
    assert.match(pool, /headless: true,\s*chromiumSandbox: true,/);
    for (const arg of WORKER_POOL_ARGS) assert.ok(pool.includes(`"${arg}"`), `browser-pool.ts no longer passes ${arg}`);
    assert.match(pool, /proxy: \{ server: safeProxy\.server, bypass: "" \}/);
  });
});
