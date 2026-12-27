'use strict';
// SYNTHETIC HARNESS: runs the UNCHANGED fixture server (apps/fixture/dist from the image under test) with a task-only,
// metadata-only write oracle. Adapted from docs/cloud/.../service-join/fixture-server.cjs (unchanged there).
// The fixture's own config comes from FIXTURE_* in this container's environment (set per scenario by compose); only the
// session secret is read from a private file. The oracle never holds a token, password, cookie or mail body: users are
// listed with a sha256 of their address, verification records with kind/consumed only.
const fs = require('node:fs');
const crypto = require('node:crypto');

const MODULE = '/app/apps/fixture/dist/src/server.js';
const DATA = '/app/data';
const ORACLE = `${DATA}/oracle.json`;
const sha = value => crypto.createHash('sha256').update(String(value).toLowerCase()).digest('hex');
function need(value, code) { if (!value) { console.error(`ELK_FIXTURE_FAILED ${code}`); process.exit(1); } }

function main() {
  const env = process.env;
  need(/^elk[a-f0-9]{8}$/.test(env.ELK_NAMESPACE || '') && ['email-link', 'nomail', 'existing-account'].includes(env.ELK_SCENARIO), 'ELK_FIXTURE_RUN');
  const existing = env.ELK_SCENARIO === 'existing-account';
  need(fs.readdirSync(DATA).length === 0, 'ELK_FIXTURE_DATA_NOT_EMPTY');
  const secretFd = fs.openSync('/run/elk-fixture-private/fixture-session-secret', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const st = fs.fstatSync(secretFd);
  need(st.isFile() && st.uid === process.getuid() && (st.mode & 0o077) === 0 && st.size > 0 && st.size <= 65, 'ELK_FIXTURE_SECRET_FILE');
  const secret = fs.readFileSync(secretFd, 'utf8').replace(/\n$/, ''); fs.closeSync(secretFd);
  need(/^[A-Za-z0-9_-]{32,64}$/.test(secret), 'ELK_FIXTURE_SECRET_SHAPE');
  const { createFixtureServer, loadFixtureConfig } = require(MODULE);
  const fixtureEnv = Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('FIXTURE_')));
  const config = loadFixtureConfig({ ...fixtureEnv, FIXTURE_SESSION_SECRET: secret, FIXTURE_STORAGE_PATH: `${DATA}/fixture.json` });
  const emailCase = config.emailVerification.enabled ? 'REQUIRED_LINK' : 'NOT_REQUIRED';
  need(emailCase === (env.ELK_SCENARIO === 'email-link' ? 'REQUIRED_LINK' : 'NOT_REQUIRED'), 'ELK_FIXTURE_SCENARIO_MISMATCH');
  const server = createFixtureServer(config);
  const handlers = server.listeners('request');
  need(handlers.length === 1, 'ELK_FIXTURE_HANDLER');
  server.removeAllListeners('request');
  const posts = { register: 0, login: 0, profile: 0 }, responses = [], verifyGets = [], proofResourceGets = [];
  // Write ceilings. existing-account: the ONE original-account registration (harness setup, before any product run),
  // the proof's login and the separate placement project's login, and one profile write; everywhere else one of each.
  const setupAccounts = existing ? Number(env.ELK_FIXTURE_SETUP_ACCOUNTS) : 1;
  need(Number.isInteger(setupAccounts) && setupAccounts >= 1 && setupAccounts <= 2 && (existing || setupAccounts === 1), 'ELK_FIXTURE_SETUP_ACCOUNTS');
  const ceilings = existing ? { register: setupAccounts, login: 2, profile: 1 } : { register: 1, login: 1, profile: 1 };
  // The page held for the observer: the first registration page read, or (existing-account, no registration by the
  // product) the first login page read.
  const holdPath = existing ? '/login' : '/register';
  let rejectedPosts = 0, heldRegisterRead = false;
  function oracle() {
    let data = { users: [], sessions: [], verifications: [] };
    if (fs.existsSync(`${DATA}/fixture.json`)) data = JSON.parse(fs.readFileSync(`${DATA}/fixture.json`, 'utf8'));
    const out = {
      schema: 'elk-fixture-oracle/v1', synthetic: true, namespace: env.ELK_NAMESPACE, scenario: env.ELK_SCENARIO, emailCase,
      fixtureConfig: { accountProofResource: config.accountProofResource ?? null, loginRateLimit: config.rateLimits.login.limit, setupAccounts, emailVerification: config.emailVerification.enabled, deliver: config.emailVerification.deliver,
        smtpHost: config.emailVerification.smtpHost || null, smtpPort: config.emailVerification.smtpPort,
        shape: config.emailVerification.shape, messageStyle: config.emailVerification.messageStyle,
        loginBeforeVerify: config.emailVerification.loginBeforeVerify, maxUsers: config.maxUsers,
        pendingPageLoginLink: config.emailVerification.pendingPageLoginLink === true,
        verifyRedirectOrigin: config.emailVerification.verifyRedirectOrigin || null },
      posts, rejectedPosts, responses, verifyGets, heldRegisterRead, proofResourceGets,
      users: (data.users || []).map(u => ({ id: u.id, username: u.username, emailSha256: sha(u.email), website: u.website, bio: u.bio,
        emailVerified: Boolean(u.emailVerifiedAt) })),
      verificationRecords: (data.verifications || []).length,
      verifications: (data.verifications || []).map(v => ({ kind: v.kind, userId: v.userId, consumed: Boolean(v.consumedAt) })),
    };
    const temporary = `${DATA}/oracle.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(out)}\n`, { mode: 0o644 });
    fs.renameSync(temporary, ORACLE);
  }
  oracle();
  server.on('request', (request, response) => {
    const pathname = new URL(request.url, `https://${config.hostname}`).pathname;
    if (request.method === 'POST') {
      const key = ({ '/register': 'register', '/login': 'login', '/settings/profile': 'profile' })[pathname];
      if (!key || posts[key] >= ceilings[key]) { rejectedPosts++; oracle(); response.writeHead(429); response.end('Synthetic write ceiling'); return; }
      posts[key]++;
      const at = Date.now();
      response.once('finish', () => { responses.push({ operation: key, status: response.statusCode, at }); oracle(); });
    }
    if (request.method === 'GET' && pathname === '/verify') {
      const entry = { status: null }; verifyGets.push(entry); oracle();
      response.once('finish', () => { entry.status = response.statusCode; oracle(); });
    }
    // SYNTHETIC identity resource reads (existing-account): status and whether a session cookie was presented only.
    if (request.method === 'GET' && pathname === '/synthetic/authenticated-subject') {
      const entry = { status: null, sessionCookiePresented: /(?:^|;\s*)fixture_session=/.test(request.headers.cookie || ''), at: Date.now() };
      proofResourceGets.push(entry); oracle();
      response.once('finish', () => { entry.status = response.statusCode; oracle(); });
    }
    // Keep the first registration (or, existing-account, login) page read open briefly so the worker observer can see a
    // live browser socket. The harness's own setup client never reads /login.
    if (!heldRegisterRead && request.method === 'GET' && pathname === holdPath) {
      heldRegisterRead = true; oracle(); setTimeout(() => handlers[0](request, response), 500); return;
    }
    handlers[0](request, response);
  });
  server.listen(config.port, '0.0.0.0', () => console.log(JSON.stringify({ event: 'elk-fixture-start', namespace: env.ELK_NAMESPACE, emailCase })));
  process.once('SIGTERM', () => { server.close(() => { oracle(); console.log('ELK_FIXTURE_CLOSED'); process.exit(0); }); server.closeIdleConnections?.(); setTimeout(() => process.exit(0), 5000).unref(); });
}
main();
