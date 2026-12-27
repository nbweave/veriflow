'use strict';
// SYNTHETIC HARNESS (existing-account scenario): the INDEPENDENT anonymous browser check of the public page, run once
// as the one-shot `public-check` task AFTER the product's own VERIFY_PUBLIC. It is not the product's verifier and shares
// nothing with the worker: its own container (worker image, uid 1001, seccomp profile, no capabilities), a fresh HOME on
// tmpfs, its own NSS database that trusts ONLY the fixture's Caddy root (certutil, nickname elk-public-check-ca C,,),
// Chromium with its sandbox ON (chromiumSandbox: true) and normal certificate validation, a fresh context (no cookies,
// no storage), and the host name pinned to this run's fixture IPv4. It records the HTTP status, the final URL and every
// anchor's href attribute and text; the driver's finish phase judges them. No credential, cookie or token is involved.
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const r = require('./runtime.cjs');

async function main() {
  const c = r.loadRun();
  r.requireFact(c.scenario === 'existing-account', 'ELK_PUBLIC_CHECK_SCENARIO');
  r.requireFact(process.getuid() === 1001 && process.getgid() === 1001, 'ELK_PUBLIC_CHECK_UID');
  const url = new URL(process.argv[2] || '');
  r.requireFact(url.protocol === 'https:' && url.hostname === c.fixtureHostname && url.port === '' && /^\/u\/[a-z0-9]+$/.test(url.pathname)
    && !url.search && !url.hash && !url.username && !url.password, 'ELK_PUBLIC_CHECK_URL');
  const out = '/out/public-browser-check.json';
  r.requireFact(!r.fs.existsSync(out), 'ELK_PUBLIC_CHECK_NOT_FRESH');
  const home = process.env.HOME;
  r.requireFact(home === '/tmp/elk-public-home' && !r.fs.existsSync(home), 'ELK_PUBLIC_CHECK_HOME');
  const nss = `${home}/.pki/nssdb`;
  r.fs.mkdirSync(nss, { recursive: true, mode: 0o700 });
  // The fixture's public Caddy root, handed over by the root driver (this uid cannot read the Caddy volume); the driver's
  // finish phase checks that its sha256 equals the Caddy root in the volume.
  const ca = '/out/fixture-caddy-root.crt';
  const trustedCaSha256 = r.fileHash(ca);
  execFileSync('certutil', ['-d', `sql:${nss}`, '-N', '--empty-password'], { stdio: 'ignore', timeout: 10000 });
  execFileSync('certutil', ['-d', `sql:${nss}`, '-A', '-t', 'C,,', '-n', 'elk-public-check-ca', '-i', ca], { stdio: 'ignore', timeout: 10000 });
  const listing = execFileSync('certutil', ['-d', `sql:${nss}`, '-L'], { encoding: 'utf8', timeout: 10000 });
  const rows = listing.split('\n').filter(line => /\s[CcPpTu,]*,[CcPpTu,]*,[CcPpTu,]*\s*$/.test(line));
  r.requireFact(rows.length === 1 && /^elk-public-check-ca\s+C,,\s*$/.test(rows[0]), 'ELK_PUBLIC_CHECK_NSS_ROW');
  const { chromium } = createRequire('/app/apps/worker/package.json')('playwright');
  const browser = await chromium.launch({ chromiumSandbox: true, args: [`--host-resolver-rules=MAP ${c.fixtureHostname} ${c.fixtureIpv4}`] });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const initialCookies = (await context.cookies()).length;
    const page = await context.newPage();
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const anchors = await page.$$eval('a', nodes => nodes.map(node => ({ href: node.getAttribute('href'), text: node.textContent })));
    // Sandbox evidence from /proc while the page is open: every browser process of this check runs as uid 1001 without a
    // sandbox-disabling flag, and every renderer is in seccomp filter mode 2 with no_new_privs (as the worker observer requires).
    const forbidden = ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--disable-web-security', '--ignore-certificate-errors-spki-list'];
    const browsers = [];
    for (const pid of r.fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) try {
      // Zygote children rewrite their argv into one space-joined string (as the worker observer also handles): join first.
      const line = r.fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
      if (!/chrome-headless-shell|headless_shell/.test(line.split(' ')[0] || '')) continue;
      const status = r.fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      browsers.push({ renderer: /(?:^|\s)--type=renderer(?:\s|$)/.test(line), forbiddenFlag: forbidden.some(flag => new RegExp(`(?:^|\\s)${flag}(?:[\\s=]|$)`).test(line)),
        uid1001: /^Uid:\s+1001\b/m.test(status), seccomp2: /^Seccomp:\s+2\b/m.test(status), noNewPrivs: /^NoNewPrivs:\s+1\b/m.test(status) });
    } catch {}
    const renderers = browsers.filter(b => b.renderer);
    const sandbox = browsers.length > 0 && renderers.length > 0 && browsers.every(b => !b.forbiddenFlag && b.uid1001) && renderers.every(b => b.seccomp2 && b.noNewPrivs);
    const caps = Object.fromEntries(r.fs.readFileSync('/proc/self/status', 'utf8').split('\n').filter(l => /^Cap(Eff|Bnd):/.test(l)).map(l => l.split(':\t')));
    const result = { event: 'elk-public-browser-check', namespace: c.namespace, url: url.href, status: response ? response.status() : null,
      finalUrl: page.url(), initialCookies, uid: process.getuid(), sandbox, sandboxEvidence: { browserProcesses: browsers.length, renderers: renderers.length },
      capabilities: caps, trustedCaSha256, tlsTrust: 'nss:fixture-caddy-root-only', browserVersion: browser.version(), anchors };
    r.fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
    console.log(JSON.stringify({ event: result.event, status: result.status, anchors: anchors.length }));
  } finally { await browser.close(); }
}
main().catch(r.fail);
