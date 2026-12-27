'use strict';
// DISCLOSED HARNESS SEAM (assessment G4, lead decision): the product's mailbox import (POST /emails/import ->
// importEmailAccountsFromText) stores only {email, password, provider}; resolveImapSettings honours an IMAP host only
// from the secret's imapHost. This one-shot adds imapHost/imapPort/imapSecure to the ONE imported record, using the
// product's own readSecret/upsertSecret (same file, same modes: 0640, group WORKER_SECRET_READER_GID) from the image
// under test. It refuses unless the record is exactly the mailbox the product imported for this run (same address,
// provider derived by the product, password present). Nothing is printed except fixed facts; no value leaves this process.
const r = require('./runtime.cjs');

async function main() {
  const c = r.loadRun();
  r.requireFact(c.scenario === 'email-link', 'ELK_AUGMENT_SCENARIO');
  const receipt = JSON.parse(r.readBounded('/evidence/mailbox-import.json', 64 * 1024));
  r.requireFact(receipt.event === 'elk-mailbox-imported' && receipt.namespace === c.namespace
    && /^email_[a-f0-9]{24}$/.test(receipt.secretRef) && receipt.addressSha256 === c.mailbox.oracleKey, 'ELK_AUGMENT_IMPORT_RECEIPT');
  r.requireFact(process.env.SECRETS_DIR === '/app/storage/secrets' && process.env.WORKER_SECRET_READER_GID === '1001', 'ELK_AUGMENT_ENV');
  const store = require('/app/apps/api/dist/src/common/secret-store.js');
  const before = await store.readSecret('emails', receipt.secretRef);
  r.requireFact(before && typeof before === 'object' && String(before.email).toLowerCase() === c.mailbox.address
    && before.provider === 'mail.veriflow.test' && typeof before.password === 'string' && before.password.length >= 24
    && before.imapHost === undefined && before.host === undefined, 'ELK_AUGMENT_RECORD_NOT_THE_IMPORTED_MAILBOX');
  await store.upsertSecret('emails', receipt.secretRef, { ...before, imapHost: c.mailbox.imapHost, imapPort: c.mailbox.imapPort, imapSecure: true });
  const after = await store.readSecret('emails', receipt.secretRef);
  r.requireFact(after.imapHost === c.mailbox.imapHost && after.imapPort === 993 && after.imapSecure === true
    && after.password === before.password && after.email === before.email && after.provider === before.provider, 'ELK_AUGMENT_READBACK');
  const st = r.fs.statSync('/app/storage/secrets/emails.json');
  const out = { event: 'elk-mailbox-secret-augmented', seam: 'G4-imapHost-augmentation', namespace: c.namespace,
    secretRef: receipt.secretRef, addedFields: ['imapHost', 'imapPort', 'imapSecure'], imapHost: c.mailbox.imapHost, imapPort: 993,
    fileMode: (st.mode & 0o777).toString(8), fileGid: st.gid, writer: 'product dist common/secret-store.js upsertSecret' };
  r.requireFact(out.fileMode === '640' && out.fileGid === 1001, 'ELK_AUGMENT_FILE_MODE');
  r.writeReceipt('/evidence/mailbox-secret-augmented.json', out);
  console.log(JSON.stringify(out));
}
main().catch(r.fail);
