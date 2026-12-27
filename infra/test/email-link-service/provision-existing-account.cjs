'use strict';
// SYNTHETIC HARNESS (existing-account scenario), API phase, with the API running WITHOUT any proof authority and the
// worker NOT started. Through the product's own operator routes only: POST /api/auth/login, POST /api/emails/import
// (the destination mailbox the original account was registered with; the product writes the EmailAccount row and its
// `emails` secret) and POST /api/projects (the proof-only project). Writes no credential, run, proof or placement fact.
// The receipt carries ids only; proof-authority.cjs maps them into the operator-delivered authority.
const r = require('./runtime.cjs');

async function main() {
  const c = r.loadRun();
  r.requireFact(c.scenario === 'existing-account', 'ELK_EXISTING_SCENARIO');
  r.requireFact(!r.fs.existsSync('/evidence/existing-account-api.json'), 'ELK_EXISTING_API_ALREADY_DONE');
  const base = JSON.parse(r.readBounded('/evidence/provision-base.json', 64 * 1024));
  r.requireFact(base.event === 'elk-base-provisioned' && base.namespace === c.namespace && base.scenario === c.scenario, 'ELK_EXISTING_BASE_RECEIPT');
  const call = async (method, route, { token, json, form, expected }) => {
    const response = await fetch(`${c.apiOrigin}/api${route}`, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : form });
    const text = await response.text();
    r.requireFact(response.status === expected, `ELK_EXISTING_HTTP_${method}_${route.replace(/[^a-z]/g, '_').toUpperCase()}_${response.status}`);
    return text ? JSON.parse(text) : null;
  };
  const login = await call('POST', '/auth/login', { json: { email: base.operatorEmail, password: r.operatorPassword() }, expected: 201 });
  r.requireFact(login?.user?.sub === base.operatorId && login.user.role === 'operator' && typeof login.accessToken === 'string', 'ELK_EXISTING_LOGIN');
  const form = new FormData();
  form.append('file', new Blob([`${c.mailbox.address}:${r.mailboxPassword()}\n`], { type: 'text/plain' }), 'elk-synthetic-mailbox.txt');
  const imported = await call('POST', '/emails/import', { token: login.accessToken, form, expected: 201 });
  r.requireFact(imported?.imported === 1 && Array.isArray(imported.rejected) && imported.rejected.length === 0, 'ELK_EXISTING_MAILBOX_IMPORT_RESULT');
  const proofTarget = `${c.targetHref}-proof`;
  const project = await call('POST', '/projects', { token: login.accessToken, expected: 201, json: { number: `elk-${c.namespace}-proof`,
    targetUrl: proofTarget, requiredLinks: 1, maxBudgetUsd: 0.26, placementPolicy: 'allow_placement_only', placementWorkflow: 'direct',
    targetLinks: [{ url: proofTarget, anchor: c.anchorText, linkFormat: c.linkFormat }] } });
  r.requireFact(project?.targetLinks?.length === 1 && project.targetLinks[0].url === proofTarget, 'ELK_EXISTING_PROOF_PROJECT');
  await call('POST', '/auth/logout', { token: login.accessToken, json: {}, expected: 201 });
  const { client, Prisma } = await r.openDatabase(c);
  try {
    const rows = await client.$transaction(async tx => {
      await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
      return { accounts: await tx.emailAccount.findMany(), credentials: await tx.siteAccountCredential.count(), projects: await tx.project.count() };
    });
    r.requireFact(rows.accounts.length === 1 && rows.credentials === 0 && rows.projects === 1, 'ELK_EXISTING_API_ROWS');
    const account = rows.accounts[0];
    r.requireFact(account.email === c.mailbox.address && account.status === 'available' && /^email_[a-f0-9]{24}$/.test(account.secretRef || '')
      && account.imapHealthStatus === null, 'ELK_EXISTING_MAILBOX_ROW_SHAPE');
    const receipt = { event: 'elk-existing-account-api-provisioned', namespace: c.namespace, via: ['POST /api/emails/import (operator)', 'POST /api/projects (operator)'],
      emailAccountId: account.id, mailboxSecretRef: account.secretRef, addressSha256: r.digest(Buffer.from(account.email.toLowerCase())),
      proofProjectId: project.id, proofTargetLinkId: project.targetLinks[0].id, proofTargetUrl: proofTarget };
    r.writeReceipt('/evidence/existing-account-api.json', receipt); console.log(JSON.stringify(receipt));
  } finally { await client.$disconnect(); }
}
main().catch(r.fail);
