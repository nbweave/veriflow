'use strict';
// SYNTHETIC HARNESS (W1 email-link service). Shared helpers for the task-owned container scripts.
// Adapted from docs/cloud/pilot-next-2026-11-03/examples/service-join/runtime.cjs (that file is unchanged): the run
// contract is this harness's own run.json, bound by sha256, with the actual image and container ids of THIS run.
// Never prints secrets. Failure codes are fixed strings that name the failed check, never a value.
const fs = require('node:fs');
const crypto = require('node:crypto');
const net = require('node:net');
const { createRequire } = require('node:module');

const RUN_DIR = '/run/elk';
const PRIVATE_DIR = '/run/elk-private';
const SCENARIOS = Object.freeze(['email-link', 'nomail', 'existing-account']);

class HarnessCheckError extends Error {}
function requireFact(value, code) {
  if (!value) throw new HarnessCheckError(typeof code === 'string' && /^[A-Z0-9_:.-]{3,120}$/.test(code) ? code : 'ELK_CHECK_FAILED');
}
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readBounded(filename, maximum = 1024 * 1024, privateUid) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    requireFact(before.isFile() && before.size > 0 && before.size <= maximum, 'ELK_FILE_BOUND');
    if (privateUid !== undefined) requireFact(before.uid === privateUid && (before.mode & 0o077) === 0, 'ELK_PRIVATE_FILE_MODE');
    const bytes = Buffer.alloc(before.size);
    let used = 0;
    while (used < bytes.length) { const n = fs.readSync(fd, bytes, used, bytes.length - used, null); if (!n) break; used += n; }
    requireFact(used === before.size, 'ELK_FILE_SHORT_READ');
    return bytes;
  } finally { fs.closeSync(fd); }
}
function fileHash(filename) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    requireFact(fs.fstatSync(fd).isFile(), 'ELK_HASH_NOT_FILE');
    const h = crypto.createHash('sha256'), bytes = Buffer.alloc(1024 * 1024);
    for (;;) { const n = fs.readSync(fd, bytes, 0, bytes.length, null); if (!n) break; h.update(bytes.subarray(0, n)); }
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}

/** The run contract written by run-scenario.sh; its sha256 is pinned in a separate file of the same read-only mount. */
function loadRun() {
  requireFact(!process.env.NODE_OPTIONS && !process.env.NODE_PATH, 'ELK_NODE_ENV_INJECTION');
  const bytes = readBounded(`${RUN_DIR}/run.json`, 256 * 1024);
  const expected = readBounded(`${RUN_DIR}/run.sha256`, 65).toString('utf8').trim();
  requireFact(/^[a-f0-9]{64}$/.test(expected) && digest(bytes) === expected, 'ELK_RUN_CONTRACT_DIGEST');
  const c = JSON.parse(bytes);
  requireFact(c.schema === 'elk-run/v1' && c.synthetic === true, 'ELK_RUN_SCHEMA');
  requireFact(/^elk[a-f0-9]{8}$/.test(c.namespace) && SCENARIOS.includes(c.scenario), 'ELK_RUN_NAMESPACE_OR_SCENARIO');
  requireFact(/^[a-f0-9]{40}$/.test(c.sourceCommit) && /^[a-f0-9]{40}$/.test(c.harnessCommit), 'ELK_RUN_COMMITS');
  requireFact(c.fixtureHostname === 'fixture.example.test' && /^https:\/\/target\.veriflow\.test\/[a-z0-9-]+$/.test(c.targetHref), 'ELK_RUN_HOSTS');
  requireFact(c.emailCase === (c.scenario === 'email-link' ? 'REQUIRED_LINK' : 'NOT_REQUIRED'), 'ELK_RUN_EMAIL_CASE');
  for (const role of ['app', 'worker', 'fixture']) requireFact(/^sha256:[a-f0-9]{64}$/.test(c.images?.[role]), 'ELK_RUN_IMAGE_ID');
  requireFact(net.isIP(c.fixtureIpv4) === 4 && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(c.fixtureIpv4), 'ELK_RUN_FIXTURE_IPV4');
  requireFact(c.apiOrigin === 'http://api:4000' && c.redis?.host === 'redis' && c.redis?.port === 6379, 'ELK_RUN_ORIGINS');
  // W1c: the variant and its knobs are part of the pinned contract; a knob that does not belong to the variant fails.
  const VARIANT_KNOBS = {
    normal: ['normal', true, false, false, null, null], 'red-no-mail-ca': ['normal', true, false, false, null, null],
    replay: ['normal', true, false, false, null, null], 'missing-mail': ['normal', false, false, true, null, null],
    a2: ['normal', false, true, true, null, 1], 'wrong-recipient': ['wrong-recipient', true, false, false, null, 1],
    stale: ['backdate', true, false, false, null, null], ambiguous: ['duplicate-distinct', true, false, false, null, 1],
    uncertain: ['normal', true, false, false, 'https://elsewhere.veriflow.test', null],
  };
  requireFact(Number.isInteger(c.driverDeadlineMs) && c.driverDeadlineMs >= 60_000 && c.driverDeadlineMs <= 60 * 60_000, 'ELK_RUN_DRIVER_DEADLINE');
  if (c.scenario === 'existing-account') {
    // Existing-account proof: no e-mail confirmation anywhere; the variant only selects the fixture's synthetic
    // identity resource mode and whether the fixture account's e-mail is the selected subject (wrong-subject control).
    const EXISTING_KNOBS = { normal: ['session', true, 1], 'wrong-subject': ['other-subject', true, 2], 'foreign-account': ['session', false, 1],
      'public-resource': ['public', true, 1] };
    const ek = EXISTING_KNOBS[c.variant], e = c.existingAccount || {};
    requireFact(Array.isArray(ek) && c.mailScenario === 'normal' && c.fixtureDelivery === false && e.fixtureProofResource === ek[0]
      && e.fixtureAccountIsSelectedSubject === ek[1] && e.fixtureSetupAccounts === ek[2] && e.proofResourcePath === '/synthetic/authenticated-subject'
      && /^elk[a-f0-9]{8}-destination$/.test(e.destinationNamespace) && /^elk[a-f0-9]{8}-source$/.test(e.sourceNamespace)
      && e.destinationNamespace === `${c.namespace}-destination` && e.sourceNamespace === `${c.namespace}-source`, 'ELK_RUN_EXISTING_VARIANT');
    requireFact(/^[a-z0-9-]{3,40}@mail\.veriflow\.test$/.test(c.mailbox?.address) && /^[a-f0-9]{64}$/.test(c.mailbox?.oracleKey)
      && digest(Buffer.from(c.mailbox.address.toLowerCase())) === c.mailbox.oracleKey, 'ELK_RUN_MAILBOX');
    requireFact(c.anchorText === 'Synthetic Anchor' && c.linkFormat === 'anchor_html' && c.emailCase === 'NOT_REQUIRED', 'ELK_RUN_ANCHOR');
    return c;
  }
  const knobs = VARIANT_KNOBS[c.variant];
  requireFact(Array.isArray(knobs) && (c.variant === 'normal' || c.scenario === 'email-link'), 'ELK_RUN_VARIANT');
  const k = c.controlKnobs || {};
  requireFact(c.mailScenario === knobs[0] && (c.scenario !== 'email-link' || c.fixtureDelivery === knobs[1]) && k.fixtureLoginBeforeVerify === knobs[2]
    && k.fixturePendingLoginLink === knobs[3] && k.fixtureVerifyRedirectOrigin === knobs[4] && k.workerEmailVerificationMaxPolls === knobs[5], 'ELK_RUN_VARIANT_KNOBS');
  if (c.scenario === 'email-link') {
    requireFact(/^[a-z0-9-]{3,40}@mail\.veriflow\.test$/.test(c.mailbox?.address) && c.mailbox?.imapHost === 'imap.mail.veriflow.test'
      && c.mailbox?.imapPort === 993 && /^[a-f0-9]{64}$/.test(c.mailbox?.oracleKey), 'ELK_RUN_MAILBOX');
    requireFact(digest(Buffer.from(c.mailbox.address.toLowerCase())) === c.mailbox.oracleKey, 'ELK_RUN_MAILBOX_KEY');
    requireFact(c.anchorText === 'Synthetic Anchor' && c.linkFormat === 'anchor_html', 'ELK_RUN_ANCHOR');
  } else {
    requireFact(c.mailbox === null && c.anchorText === null && c.linkFormat === 'plain_url', 'ELK_RUN_NOMAIL_SHAPE');
  }
  return c;
}

function privateText(name, pattern) {
  const bytes = readBounded(`${PRIVATE_DIR}/${name}`, 512, process.getuid());
  const value = bytes.toString('utf8').replace(/\n$/, '');
  bytes.fill(0);
  requireFact(pattern.test(value), 'ELK_PRIVATE_VALUE_SHAPE');
  return value;
}
const operatorPassword = () => privateText('operator-password', /^[A-Za-z0-9_-]{32,64}$/);
const mailboxPassword = () => privateText('mailbox-password', /^[A-Za-z0-9_-]{24,64}$/);
/** replay variant only: the run's synthetic worker callback token, so the driver can act once as a replaying worker. */
const workerCallbackToken = () => privateText('worker-callback-token', /^[A-Za-z0-9]{32,64}$/);
/** existing-account only: the synthetic password of the ORIGINAL (source-namespace) submitted account. It is generated
 * by run-scenario.sh, used once by proof-authority.cjs (fixture account setup + operator custody file) and never printed. */
const originalAccountPassword = () => privateText('original-account-password', /^[A-Za-z0-9]{24,64}-Aa1$/);

const packagedRequire = createRequire('/app/apps/api/package.json');

async function openDatabase(c) {
  const url = new URL(process.env.DATABASE_URL || '');
  requireFact(url.protocol === 'postgresql:' && url.hostname === 'postgres' && Number(url.port || 5432) === 5432
    && decodeURIComponent(url.pathname.slice(1)) === c.database.name && decodeURIComponent(url.username) === c.database.user
    && url.password && !url.hash && [...url.searchParams].every(([k, v]) => k === 'schema' && v === 'public'), 'ELK_DATABASE_URL');
  const { PrismaClient, Prisma } = packagedRequire('@prisma/client');
  requireFact(Prisma.dmmf.datamodel.models.length === c.database.modelCount, 'ELK_PRISMA_MODEL_COUNT');
  const client = new PrismaClient({ datasourceUrl: url.toString(), log: [], errorFormat: 'minimal' });
  try { await checkDatabase(client, Prisma, c); } catch (error) { await client.$disconnect(); throw error; }
  return { client, Prisma };
}
async function checkDatabase(tx, Prisma, c) {
  const rows = await tx.$queryRaw(Prisma.sql`SELECT current_database() AS database, current_user AS actor, current_schema() AS schema, inet_server_port() AS port`);
  requireFact(rows.length === 1 && rows[0].database === c.database.name && rows[0].actor === c.database.user
    && rows[0].schema === 'public' && rows[0].port === 5432, 'ELK_DATABASE_IDENTITY');
}
function modelNames(Prisma) { return Prisma.dmmf.datamodel.models.map(m => m.name).sort(); }
async function rowCounts(tx, Prisma) {
  const out = {};
  for (const name of modelNames(Prisma)) out[name] = await tx[name[0].toLowerCase() + name.slice(1)].count();
  return out;
}
async function checkOnlyRows(tx, Prisma, expected, code) {
  const counts = await rowCounts(tx, Prisma);
  for (const [name, count] of Object.entries(counts)) requireFact(count === (expected[name] || 0), `${code}:${name}`);
}

function writeReceipt(filename, value) {
  fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
}
/** Failure: print only the fixed check code (never a value), keep any receipts already written. */
function fail(error) {
  const sys = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(error.code) ? `:${error.code}` : '';
  const code = error instanceof HarnessCheckError ? error.message : `ELK_UNEXPECTED:${String(error?.constructor?.name || 'Error').slice(0, 40)}${sys}`;
  console.error(`ELK_FAILED_STOP_RETAIN_EVIDENCE ${code}`);
  if (!(error instanceof HarnessCheckError) && process.env.ELK_DEBUG_ERRORS === '1') console.error(String(error?.stack || error).slice(0, 2000));
  process.exitCode = 1;
}

module.exports = { RUN_DIR, PRIVATE_DIR, fs, digest, readBounded, fileHash, requireFact, loadRun, operatorPassword, mailboxPassword, workerCallbackToken, originalAccountPassword,
  packagedRequire, openDatabase, checkDatabase, rowCounts, checkOnlyRows, modelNames, writeReceipt, fail, HarnessCheckError };
