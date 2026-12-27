'use strict';
// SYNTHETIC HARNESS observer. Run ONLY via `docker exec --user 1001` in this run's worker container, after the worker
// started and before the journey. Adapted from docs/cloud/.../service-join/observe-worker.cjs (unchanged there).
// No sockets, DB, browser launch, credentials or application mutation: it reads /proc and the NSS database and writes
// one proof file. It proves, on a live journey browser: worker and browser run as uid 1001; no forbidden sandbox/TLS
// flags; every renderer has seccomp filter mode 2 and no_new_privs; the browser opened pwuser's NSS cert9.db, which holds
// exactly the fixture Caddy CA as 'veriflow-fixture-ca' C,,; the browser's executable hash is the one recorded at image
// build; and its traffic goes browser -> worker loopback proxy -> the pinned fixture IPv4:443.
const { execFileSync } = require('node:child_process');
const r = require('./runtime.cjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PROOF = '/app/artifacts/elk-worker-proof.json';
const STATE = '/app/artifacts/elk-observer-state.json';
const forbidden = ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors', '--ignore-ssl-errors',
  '--allow-insecure-localhost', '--disable-web-security', '--test-type', '--ignore-urlfetcher-cert-requests', '--ignore-certificate-errors-spki-list'];
let active;
function state(c, stage, extra = {}) {
  const temporary = `${STATE}.${process.pid}.tmp`;
  r.fs.writeFileSync(temporary, `${JSON.stringify({ event: 'elk-observer-state', namespace: c.namespace, observerPid: process.pid, stage, ...extra })}\n`, { flag: 'wx', mode: 0o644 });
  r.fs.renameSync(temporary, STATE);
}
function proc(pid, name) { return r.fs.readFileSync(`/proc/${pid}/${name}`, 'utf8'); }
function processes() {
  const rows = [];
  const link = (pid, name) => { try { return r.fs.readlinkSync(`/proc/${pid}/${name}`); } catch { return null; } };
  for (const name of r.fs.readdirSync('/proc')) if (/^\d+$/.test(name)) try {
    const pid = Number(name), raw = proc(pid, 'stat'), stat = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    rows.push({ pid, ppid: Number(stat[1]), birthTicks: stat[19], argv: proc(pid, 'cmdline').split('\0').filter(Boolean),
      status: proc(pid, 'status'), exe: link(pid, 'exe'), cwd: link(pid, 'cwd') });
  } catch {} // a process that exits during observation is not asserted
  return rows;
}
function socketInodes(pid) {
  const found = new Set();
  let entries; try { entries = r.fs.readdirSync(`/proc/${pid}/fd`); } catch { return found; }
  for (const fd of entries) try { const m = /^socket:\[(\d+)\]$/.exec(r.fs.readlinkSync(`/proc/${pid}/fd/${fd}`)); if (m) found.add(m[1]); } catch {}
  return found;
}
function tcp() {
  return r.fs.readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1).map(line => {
    const f = line.trim().split(/\s+/), decode = v => { const [ip, port] = v.split(':'); return { ip: ip.match(/../g).reverse().map(x => parseInt(x, 16)).join('.'), port: parseInt(port, 16) }; };
    return { local: decode(f[1]), remote: decode(f[2]), state: f[3], inode: f[9] };
  });
}
// The Caddy root file is root-only (mode 0600) and this observer deliberately stays uid 1001, so it reports the sha256
// of the base64 body of the ONE certificate pwuser's NSS holds as 'veriflow-fixture-ca' C,,; the driver (root) compares
// it with the same digest of the Caddy root it reads itself. The entrypoint already proved byte equality before start.
function nssTrust() {
  const listing = execFileSync('certutil', ['-d', 'sql:/home/pwuser/.pki/nssdb', '-L'], { encoding: 'utf8', timeout: 3000 });
  r.requireFact(listing.split('\n').filter(line => /^veriflow-fixture-ca\s+C,,\s*$/.test(line)).length === 1, 'ELK_OBSERVER_NSS_ROW');
  const stored = execFileSync('certutil', ['-d', 'sql:/home/pwuser/.pki/nssdb', '-L', '-n', 'veriflow-fixture-ca', '-a'], { encoding: 'utf8', timeout: 3000 });
  const blocks = stored.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
  r.requireFact(blocks.length === 1, 'ELK_OBSERVER_NSS_CERT_COUNT');
  return r.digest(Buffer.from(blocks[0].replace(/-----[^-]+-----|\s/g, '')));
}
const isWorker = p => p.cwd === '/app/apps/worker' && p.argv.some(a => a === 'dist/main.js' || a === '/app/apps/worker/dist/main.js');
/** The worker is unchanged iff the process recorded at preflight (pid + birth ticks) is still the one worker, and every
 * other process with the worker's signature is its own child that has not exec'd yet: between fork and exec a child
 * the worker spawns (Playwright launching the browser, any child_process call) carries the worker's exe, cmdline and
 * cwd for a moment. A second worker that is not such a child, a restart (new pid or birth ticks) or no worker fails.
 * This is one sample; preExecWindow() below bounds how long such a child may keep the signature across samples. */
function workerUnchanged(all, readyWorker, matches = isWorker) {
  const workers = all.filter(matches);
  const same = workers.filter(p => p.pid === readyWorker.pid && p.birthTicks === readyWorker.birthTicks);
  const others = workers.filter(p => p.pid !== readyWorker.pid);
  const preExecChildren = others.filter(p => p.ppid === readyWorker.pid);
  return { ok: same.length === 1 && workers.length === 1 + others.length && preExecChildren.length === others.length,
    worker: same[0] ?? null, preExecChildren: preExecChildren.length, children: preExecChildren };
}
// fork-to-exec takes microseconds to a few milliseconds; half a second is far above that under load and far below the
// life of a real second worker (a persistent clone was accepted in every sample for 3.8 s before this window existed).
const PRE_EXEC_WINDOW_MS = 500;
/** The pre-exec window, enforced across samples: each signature-carrying child (pid + birth ticks) may keep the worker's
 * signature for at most windowMs after it was first seen; a child still carrying it later is not between fork and
 * exec but a second worker, and fails. Returns a sampler: (children, now) -> { ok, overdue }. */
function preExecWindow(windowMs = PRE_EXEC_WINDOW_MS) {
  const firstSeen = new Map();
  return (children, now = Date.now()) => {
    const live = new Set();
    let overdue = 0;
    for (const p of children) {
      const key = `${p.pid}:${p.birthTicks}`;
      live.add(key);
      if (!firstSeen.has(key)) firstSeen.set(key, now);
      else if (now - firstSeen.get(key) > windowMs) overdue += 1;
    }
    for (const key of [...firstSeen.keys()]) if (!live.has(key)) firstSeen.delete(key);
    return { ok: overdue === 0, overdue };
  };
}
function preflight(c) {
  r.requireFact(process.getuid() === 1001, 'ELK_OBSERVER_UID');
  for (const file of [PROOF, STATE]) r.requireFact(!r.fs.existsSync(file), 'ELK_OBSERVER_STALE_FILE');
  const workers = processes().filter(isWorker);
  r.requireFact(workers.length === 1 && /^Uid:\s+1001\b/m.test(workers[0].status), 'ELK_OBSERVER_WORKER_PROCESS');
  const heartbeat = JSON.parse(r.readBounded('/app/artifacts/worker-heartbeat.json', 65536));
  const age = Date.now() - Date.parse(heartbeat.lastHeartbeatAt);
  r.requireFact(heartbeat.service === 'veriflow-worker' && heartbeat.ready === true && heartbeat.pid === workers[0].pid
    && heartbeat.build?.commit === c.sourceCommit && age >= -5000 && age <= 45000
    && heartbeat.runtime?.browserExecutionEnabled === true && heartbeat.runtime?.registrationMutationEnabled === true
    && heartbeat.runtime?.placementMutationEnabled === true && heartbeat.runtime?.fulfillmentConsumerRunning === true, 'ELK_OBSERVER_HEARTBEAT');
  return { worker: workers[0], caSha256: nssTrust() };
}
async function main() {
  const c = r.loadRun();
  active = c;
  const deadlineMs = Number(process.argv[2]);
  r.requireFact(Number.isInteger(deadlineMs) && deadlineMs >= 10000 && deadlineMs <= 1800000, 'ELK_OBSERVER_DEADLINE_ARG');
  const ready = preflight(c);
  state(c, 'READY_FOR_JOB', { workerPid: ready.worker.pid });
  const deadline = Date.now() + deadlineMs;
  let preExecChildSamples = 0;
  const preExec = preExecWindow();
  while (Date.now() < deadline) {
    const all = processes(), identity = workerUnchanged(all, ready.worker);
    r.requireFact(identity.ok && preExec(identity.children).ok, 'ELK_OBSERVER_WORKER_CHANGED');
    preExecChildSamples += identity.preExecChildren ? 1 : 0;
    const worker = identity.worker, children = new Set([worker.pid]);
    for (let changed = true; changed;) { changed = false; for (const p of all) if (children.has(p.ppid) && !children.has(p.pid)) { children.add(p.pid); changed = true; } }
    const browsers = all.filter(p => children.has(p.pid) && (/(?:chrome|headless_shell|chrome-headless-shell)/i.test(p.exe || '') || p.argv.join(' ').includes('--type=renderer')));
    const root = browsers.find(p => p.ppid === worker.pid && !p.argv.join(' ').includes('--type='));
    const renderers = browsers.filter(p => p.argv.join(' ').includes('--type=renderer'));
    if (!root || !renderers.length) { await sleep(25); continue; }
    for (const p of browsers) r.requireFact(!forbidden.some(flag => p.argv.join(' ').includes(flag)) && /^Uid:\s+1001\b/m.test(p.status), 'ELK_OBSERVER_BROWSER_FLAGS_OR_UID');
    if (!renderers.every(p => /^Seccomp:\s+2\b/m.test(p.status) && /^NoNewPrivs:\s+1\b/m.test(p.status))) { await sleep(25); continue; }
    let exeSha; try { exeSha = r.fileHash(root.exe); } catch { await sleep(25); continue; }
    r.requireFact(exeSha === c.browserExecutableSha256, 'ELK_OBSERVER_BROWSER_EXECUTABLE');
    const nssFds = [];
    for (const fd of (() => { try { return r.fs.readdirSync(`/proc/${root.pid}/fd`); } catch { return []; } })()) try {
      const target = r.fs.readlinkSync(`/proc/${root.pid}/fd/${fd}`); if (target.startsWith('/home/pwuser/.pki/nssdb/')) nssFds.push(target);
    } catch {}
    if (!nssFds.includes('/home/pwuser/.pki/nssdb/cert9.db')) { await sleep(25); continue; }
    const workerFds = socketInodes(worker.pid), browserFds = new Set(browsers.flatMap(p => [...socketInodes(p.pid)])), sockets = tcp();
    const listeners = sockets.filter(s => workerFds.has(s.inode) && s.state === '0A' && s.local.ip === '127.0.0.1');
    const proxy = sockets.find(s => browserFds.has(s.inode) && s.state === '01' && s.remote.ip === '127.0.0.1' && listeners.some(l => l.local.port === s.remote.port));
    const accepted = proxy && sockets.find(s => workerFds.has(s.inode) && s.state === '01' && s.local.ip === '127.0.0.1'
      && s.local.port === proxy.remote.port && s.remote.ip === proxy.local.ip && s.remote.port === proxy.local.port);
    const upstream = sockets.find(s => workerFds.has(s.inode) && s.state === '01' && s.remote.ip === c.fixtureIpv4 && s.remote.port === 443);
    if (!proxy || !accepted || !upstream) { await sleep(25); continue; }
    const caSha256 = nssTrust();
    r.requireFact(caSha256 === ready.caSha256, 'ELK_OBSERVER_CA_CHANGED');
    const proof = { event: 'elk-worker-normal-nss-sandbox', namespace: c.namespace, sourceCommit: c.sourceCommit, workerImageId: c.images.worker,
      worker: { pid: worker.pid, birthTicks: worker.birthTicks, uid: 1001, preExecChildSamples },
      browser: { pid: root.pid, executable: root.exe, executableSha256: exeSha, argvForbiddenFlags: [] },
      uid: process.getuid(), nssCaBodySha256: caSha256, nssFds,
      rendererStatuses: renderers.map(p => ({ pid: p.pid, seccomp: 2, noNewPrivs: 1 })),
      proxySocket: proxy, proxyAcceptedSocket: accepted, pinnedUpstreamSocket: upstream };
    r.writeReceipt(PROOF, proof);
    state(c, 'OBSERVED', { workerPid: ready.worker.pid, proofSha256: r.fileHash(PROOF) });
    console.log(JSON.stringify({ event: proof.event, browserPid: root.pid, renderers: renderers.length, upstream: `${upstream.remote.ip}:${upstream.remote.port}` }));
    return;
  }
  throw new r.HarnessCheckError('ELK_OBSERVER_DEADLINE');
}
if (require.main === module) main().catch(error => { if (active) try { state(active, 'FAILED'); } catch {} r.fail(error); });
module.exports = { processes, isWorker, workerUnchanged, preExecWindow, PRE_EXEC_WINDOW_MS };
