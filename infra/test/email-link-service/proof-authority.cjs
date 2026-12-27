'use strict';
// SYNTHETIC HARNESS (existing-account scenario): the DISCLOSED fixture/operator setup seam, run once as the one-shot
// `proof-setup` task after provision-existing-account.cjs and BEFORE the API is given any proof authority.
//
// 1. The ORIGINAL submitted account exists on the fixture: it is created through the fixture's own HTTPS
//    GET/POST /register (CSRF, Origin, Caddy root CA, the pinned fixture IPv4). It stands for the source namespace's
//    actually submitted registration whose outcome stayed INDETERMINATE. No product code runs it and the destination
//    database learns nothing from it. (wrong-subject control only: the account's e-mail is another synthetic address,
//    so a successful login with the custody credential authenticates a subject other than the selected one.)
// 2. The operator-delivered authority (schema submitted-account-proof-authority/v1, readAccountProofAuthority in
//    apps/api/src/platform/platform-account-proof-authority.ts): a synthetic SOURCE episode (its own namespace and ids;
//    none of them exists in the destination database, and nothing here writes one), the private custody (the original
//    login identifier and password) and the explicit destination mapping (this run's site, mailbox, proof project and
//    operator). The login identifier is derived with the product's own registrationFieldProvisioningIdentifier. The file
//    is written 0600 (root, the API's uid) into a directory mounted read-only into the API; its sha256 is the pin that
//    run-scenario.sh then gives the recreated API. Nothing is written to the database or the secret store here: the
//    product's intake (POST .../submitted-account-proof/intake) installs the custody itself.
const https = require('node:https');
const crypto = require('node:crypto');
const r = require('./runtime.cjs');
const { PROOF_RESOURCE_PATH } = require('./existing-account.cjs');

const DIR = '/run/elk-proof-authority';
const hex = bytes => crypto.randomBytes(bytes).toString('hex');

function fixtureRequest(c, ca, method, path, { cookie = '', form } = {}) {
  const body = form ? Buffer.from(new URLSearchParams(form).toString()) : null;
  return new Promise((resolve, reject) => {
    const request = https.request({ host: c.fixtureHostname, servername: c.fixtureHostname, port: 443, method, path, agent: false, ca,
      rejectUnauthorized: true, timeout: 15000,
      lookup: (_h, o, cb) => o.all ? cb(null, [{ address: c.fixtureIpv4, family: 4 }]) : cb(null, c.fixtureIpv4, 4),
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': body.length,
        origin: `https://${c.fixtureHostname}` } : {}) } }, response => {
      let text = ''; response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; if (text.length > 256 * 1024) request.destroy(new r.HarnessCheckError('ELK_PROOF_SETUP_FIXTURE_BODY_BOUND')); });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }));
    });
    request.on('timeout', () => request.destroy(new r.HarnessCheckError('ELK_PROOF_SETUP_FIXTURE_TIMEOUT')));
    request.on('error', reject);
    if (body) request.end(body); else request.end();
  });
}
const cookiesOf = headers => (headers['set-cookie'] || []).map(line => line.split(';')[0]).filter(pair => /^[a-z_]+=./.test(pair));

async function main() {
  const c = r.loadRun();
  r.requireFact(c.scenario === 'existing-account', 'ELK_PROOF_SETUP_SCENARIO');
  r.requireFact(!r.fs.existsSync('/evidence/proof-authority.json') && !r.fs.existsSync(`${DIR}/authority.json`), 'ELK_PROOF_SETUP_ALREADY_DONE');
  const base = JSON.parse(r.readBounded('/evidence/provision-base.json', 64 * 1024));
  const api = JSON.parse(r.readBounded('/evidence/existing-account-api.json', 64 * 1024));
  r.requireFact(base.event === 'elk-base-provisioned' && base.namespace === c.namespace && api.event === 'elk-existing-account-api-provisioned'
    && api.namespace === c.namespace && api.addressSha256 === c.mailbox.oracleKey, 'ELK_PROOF_SETUP_RECEIPTS');
  const { registrationFieldProvisioningIdentifier } = require('/app/apps/api/dist/src/platform/platform-registration-field-value-provisioning.service.js');
  const password = r.originalAccountPassword();
  const now = Date.now();
  // ---- The synthetic SOURCE episode (another namespace): opaque ids that exist nowhere in the destination.
  const sourceMutationIntentId = `src-registration-${hex(8)}`;
  const provisioningRecord = { kind: 'registration_provisioning_password', domain: c.fixtureHostname,
    siteId: `src-site-${hex(8)}`, emailAccountId: `src-mailbox-${hex(8)}`, registrationPlanHash: hex(32), bindingHash: hex(32),
    ownerIdentity: `src-owner-${hex(8)}`, leaseId: `src-lease-${hex(8)}`, receiptId: `src-receipt-${hex(8)}`, loginIdentifier: '', password };
  provisioningRecord.loginIdentifier = registrationFieldProvisioningIdentifier(provisioningRecord.registrationPlanHash, provisioningRecord.ownerIdentity);
  r.requireFact(/^[a-z][a-z0-9]{5,31}$/.test(provisioningRecord.loginIdentifier), 'ELK_PROOF_SETUP_LOGIN_IDENTIFIER_SHAPE');
  const destinationCredentialId = `proof-intake-${hex(12)}`;
  const authority = { schema: 'submitted-account-proof-authority/v1', domain: c.fixtureHostname,
    notBefore: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 2 * 3600_000).toISOString(),
    source: { namespace: c.existingAccount.sourceNamespace, credentialId: `src-credential-${hex(8)}`, siteId: provisioningRecord.siteId,
      mailboxId: provisioningRecord.emailAccountId, credentialStatus: 'submitted', confirmedAt: null, operation: 'REGISTRATION_SUBMIT',
      status: 'SETTLED', outcome: 'INDETERMINATE', attemptStatus: 'TERMINAL', runId: `src-run-${hex(8)}`, fulfillmentRef: `src-fulfillment-${hex(8)}`,
      mutationIntentId: sourceMutationIntentId, firstSubmittedAt: new Date(now - 26 * 3600_000).toISOString(),
      settlementReceiptRef: `reconcile:${crypto.createHash('sha256').update(`${sourceMutationIntentId}:INDETERMINATE`).digest('hex')}`,
      provisioningRecord },
    destination: { secretDirectory: '/app/storage/secrets', namespace: c.existingAccount.destinationNamespace, siteId: base.siteId,
      credentialId: destinationCredentialId, mailboxId: api.emailAccountId, projectId: api.proofProjectId, actorId: base.operatorId },
    identity: { email: c.mailbox.address, loginIdentifier: provisioningRecord.loginIdentifier },
    oracle: { schema: 'authenticated-subject-json/v1', adapterVersionId: base.adapterVersionId, origin: `https://${c.fixtureHostname}`, path: PROOF_RESOURCE_PATH } };
  r.requireFact(authority.source.namespace !== authority.destination.namespace, 'ELK_PROOF_SETUP_NAMESPACES');
  // ---- 1. The original account on the fixture, through the fixture's own registration.
  const ca = r.readBounded('/caddy/caddy/pki/authorities/local/root.crt', 16384);
  const fixtureEmail = c.existingAccount.fixtureAccountIsSelectedSubject ? c.mailbox.address : `other-subject-${hex(4)}@mail.veriflow.test`;
  const page = await fixtureRequest(c, ca, 'GET', '/register');
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page.text)?.[1];
  r.requireFact(page.status === 200 && csrf, 'ELK_PROOF_SETUP_FIXTURE_REGISTER_PAGE');
  const registered = await fixtureRequest(c, ca, 'POST', '/register', { cookie: cookiesOf(page.headers).join('; '),
    form: { _csrf: csrf, username: provisioningRecord.loginIdentifier, email: fixtureEmail, password, confirmPassword: password, terms: 'on' } });
  r.requireFact(registered.status === 303 && registered.headers.location === '/settings/profile', 'ELK_PROOF_SETUP_FIXTURE_REGISTER');
  // wrong-subject only: a second, unrelated original account (another synthetic identity) that the fixture's
  // other-subject resource names for a signed-in session.
  let otherAccount = null;
  if (c.existingAccount.fixtureSetupAccounts === 2) {
    const otherEmail = `other-account-${hex(4)}@mail.veriflow.test`, otherUsername = `other${hex(6)}`;
    const otherPage = await fixtureRequest(c, ca, 'GET', '/register');
    const otherCsrf = /name="_csrf" value="([^"]+)"/.exec(otherPage.text)?.[1];
    r.requireFact(otherPage.status === 200 && otherCsrf, 'ELK_PROOF_SETUP_FIXTURE_OTHER_REGISTER_PAGE');
    const other = await fixtureRequest(c, ca, 'POST', '/register', { cookie: cookiesOf(otherPage.headers).join('; '),
      form: { _csrf: otherCsrf, username: otherUsername, email: otherEmail, password, confirmPassword: password, terms: 'on' } });
    r.requireFact(other.status === 303, 'ELK_PROOF_SETUP_FIXTURE_OTHER_REGISTER');
    otherAccount = { emailSha256: r.digest(Buffer.from(otherEmail.toLowerCase())), status: other.status };
  }
  // ---- 2. The operator-delivered authority file (0600, root) and its pin.
  const raw = Buffer.from(JSON.stringify(authority));
  r.fs.writeFileSync(`${DIR}/authority.json`, raw, { flag: 'wx', mode: 0o600 });
  const pin = r.digest(raw);
  r.fs.writeFileSync(`${DIR}/authority.sha256`, `${pin}\n`, { flag: 'wx', mode: 0o644 });
  raw.fill(0);
  const receipt = { event: 'elk-proof-authority-written', namespace: c.namespace, variant: c.variant,
    authorityFile: `${DIR}/authority.json`, authoritySha256: pin, schema: authority.schema,
    sourceNamespace: authority.source.namespace, destinationNamespace: authority.destination.namespace,
    sourceEpisode: { runId: authority.source.runId, fulfillmentRef: authority.source.fulfillmentRef, mutationIntentId: authority.source.mutationIntentId,
      credentialId: authority.source.credentialId, operation: 'REGISTRATION_SUBMIT', status: 'SETTLED', outcome: 'INDETERMINATE', attemptStatus: 'TERMINAL',
      settlementReceiptRef: authority.source.settlementReceiptRef, firstSubmittedAt: authority.source.firstSubmittedAt },
    destination: { siteId: base.siteId, credentialId: destinationCredentialId, mailboxId: api.emailAccountId, projectId: api.proofProjectId, actorId: base.operatorId },
    oracle: authority.oracle, identityEmailSha256: r.digest(Buffer.from(c.mailbox.address.toLowerCase())),
    fixtureAccount: { createdVia: 'fixture HTTPS POST /register (setup seam)', status: registered.status,
      emailIsSelectedSubject: fixtureEmail === c.mailbox.address, emailSha256: r.digest(Buffer.from(fixtureEmail.toLowerCase())) },
    otherFixtureAccount: otherAccount,
    notBefore: authority.notBefore, expiresAt: authority.expiresAt };
  r.writeReceipt('/evidence/proof-authority.json', receipt); console.log(JSON.stringify({ event: receipt.event, authoritySha256: pin }));
}
main().catch(r.fail);
