'use strict';
// SYNTHETIC HARNESS: puts ONE synthetic mailbox into the product's inventory through the product's own operator path
// (POST /api/auth/login, then POST /api/emails/import with a one-line text file "address:password"), with the API
// running and the worker NOT started. The product writes the EmailAccount row and the `emails` secret itself. Health is
// NOT pre-seeded: imapHealthStatus must still be null here; the product's own allocation-time probe sets it during the
// run. The IMAP host is added afterwards by augment-mailbox-secret.cjs (disclosed seam G4).
const r = require('./runtime.cjs');

async function main() {
  const c = r.loadRun();
  r.requireFact(c.scenario === 'email-link', 'ELK_MAILBOX_SCENARIO');
  r.requireFact(!r.fs.existsSync('/evidence/mailbox-import.json'), 'ELK_MAILBOX_ALREADY_IMPORTED');
  const base = JSON.parse(r.readBounded('/evidence/provision-base.json', 64 * 1024));
  r.requireFact(base.event === 'elk-base-provisioned' && base.namespace === c.namespace, 'ELK_MAILBOX_BASE_RECEIPT');
  const call = async (method, route, { token, json, form, expected }) => {
    const response = await fetch(`${c.apiOrigin}/api${route}`, { method, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : form });
    const text = await response.text();
    r.requireFact(response.status === expected, `ELK_MAILBOX_HTTP_${method}_${route.replace(/[^a-z]/g, '_').toUpperCase()}_${response.status}`);
    return text ? JSON.parse(text) : null;
  };
  const login = await call('POST', '/auth/login', { json: { email: base.operatorEmail, password: r.operatorPassword() }, expected: 201 });
  r.requireFact(login?.user?.sub === base.operatorId && login.user.role === 'operator' && typeof login.accessToken === 'string', 'ELK_MAILBOX_LOGIN');
  const form = new FormData();
  form.append('file', new Blob([`${c.mailbox.address}:${r.mailboxPassword()}\n`], { type: 'text/plain' }), 'elk-synthetic-mailbox.txt');
  const imported = await call('POST', '/emails/import', { token: login.accessToken, form, expected: 201 });
  r.requireFact(imported?.imported === 1 && Array.isArray(imported.rejected) && imported.rejected.length === 0, 'ELK_MAILBOX_IMPORT_RESULT');
  await call('POST', '/auth/logout', { token: login.accessToken, json: {}, expected: 201 });
  const { client, Prisma } = await r.openDatabase(c);
  try {
    const rows = await client.$transaction(async tx => {
      await tx.$executeRaw(Prisma.sql`SET TRANSACTION READ ONLY`);
      return tx.emailAccount.findMany();
    });
    r.requireFact(rows.length === 1, 'ELK_MAILBOX_ROW_COUNT');
    const account = rows[0];
    r.requireFact(account.email === c.mailbox.address && account.provider === 'mail.veriflow.test' && account.status === 'available'
      && /^email_[a-f0-9]{24}$/.test(account.secretRef || '') && account.imapHealthStatus === null && account.imapHealthCheckedAt === null
      && account.projectId === null, 'ELK_MAILBOX_ROW_SHAPE');
    const receipt = { event: 'elk-mailbox-imported', namespace: c.namespace, via: 'POST /api/emails/import (operator)',
      emailAccountId: account.id, secretRef: account.secretRef, addressSha256: r.digest(Buffer.from(account.email.toLowerCase())),
      provider: account.provider, status: account.status, imapHealthStatusAtImport: account.imapHealthStatus };
    r.writeReceipt('/evidence/mailbox-import.json', receipt); console.log(JSON.stringify(receipt));
  } finally { await client.$disconnect(); }
}
main().catch(r.fail);
