import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readAccountProofAuthority, accountProofObservation, expectedAccountProofRef, proofDigest } from './platform-account-proof-authority';

// Root2258 (record 6ad97b1c): the HTML identity-field oracle is selected ONLY from the privately pinned operator authority;
// the JSON oracle, its observation shape and its reference derivation stay byte-compatible.
const HTML = 'authenticated-subject-html-field/v1';
const JSON_SCHEMA = 'authenticated-subject-json/v1';
// Runtime path import of the shared SOURCE (the installed @veriflow/shared may be another tree's dist; static import
// outside apps/api rootDir would break tsc).
const sharedSource = () => import(join(__dirname, '..', '..', '..', '..', 'packages', 'shared', 'src', 'account-login-proof'));

describe('authority-selected HTML identity-field oracle beside the unchanged JSON oracle', () => {
  let dir: string; let a: any; let saved: any;
  const keys = ['ACCOUNT_PROOF_AUTHORITY_FILE', 'ACCOUNT_PROOF_AUTHORITY_SHA256', 'ACCOUNT_PROOF_NAMESPACE', 'SECRETS_DIR'];
  beforeEach(async () => {
    saved = { ...process.env }; dir = await mkdtemp(join(tmpdir(), 'proof-authority-html-synthetic-')); process.env.SECRETS_DIR = join(dir, 'private');
    a = { schema: 'submitted-account-proof-authority/v1', domain: 'proof.example', notBefore: new Date(Date.now() - 60000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
      source: { namespace: 'source', credentialId: 'source-c', siteId: 'source-s', mailboxId: 'source-m', credentialStatus: 'submitted', confirmedAt: null,
        operation: 'REGISTRATION_SUBMIT', status: 'SETTLED', outcome: 'INDETERMINATE', attemptStatus: 'TERMINAL', runId: 'source-r', fulfillmentRef: 'source-f', mutationIntentId: 'source-i',
        firstSubmittedAt: new Date(Date.now() - 86400000).toISOString(),
        settlementReceiptRef: `reconcile:${createHash('sha256').update('source-i:INDETERMINATE').digest('hex')}`,
        provisioningRecord: { kind: 'registration_provisioning_password', domain: 'proof.example', siteId: 'source-s', emailAccountId: 'source-m', registrationPlanHash: 'a'.repeat(64),
          bindingHash: 'b'.repeat(64), ownerIdentity: 'source-owner', leaseId: 'source-l', receiptId: 'source-r', loginIdentifier: '', password: 'Synthetic!Password-42' } },
      destination: { secretDirectory: process.env.SECRETS_DIR, namespace: 'destination', siteId: 'dest-s', credentialId: 'dest-c', mailboxId: 'dest-m', projectId: 'dest-p', actorId: 'dest-actor' },
      identity: { email: 'selected@synthetic.test', loginIdentifier: '' },
      oracle: { schema: HTML, field: 'email', adapterVersionId: 'approved-version', origin: 'https://proof.example', path: '/setting/general' } };
    a.identity.loginIdentifier = a.source.provisioningRecord.loginIdentifier = registrationFieldProvisioningIdentifier(a.source.provisioningRecord.registrationPlanHash, a.source.provisioningRecord.ownerIdentity);
    await pin();
  });
  async function pin() {
    const raw = JSON.stringify(a); const file = join(dir, 'authority.json'); await writeFile(file, raw, { mode: 0o600 });
    process.env.ACCOUNT_PROOF_AUTHORITY_FILE = file; process.env.ACCOUNT_PROOF_AUTHORITY_SHA256 = createHash('sha256').update(raw).digest('hex'); process.env.ACCOUNT_PROOF_NAMESPACE = 'destination';
  }
  afterEach(async () => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } await rm(dir, { recursive: true, force: true }); });

  it('accepts the pinned HTML oracle with one fixed field name', async () => {
    const t = await readAccountProofAuthority();
    expect(t.oracle).toEqual({ schema: HTML, field: 'email', adapterVersionId: 'approved-version', origin: 'https://proof.example', path: '/setting/general' });
  });
  it.each([
    ['missing field', (o: any) => { delete o.field; }], ['empty field', (o: any) => { o.field = ''; }], ['selector-like field', (o: any) => { o.field = 'input[name=email]'; }],
    ['space', (o: any) => { o.field = 'e mail'; }], ['too long', (o: any) => { o.field = 'a'.repeat(65); }], ['leading digit', (o: any) => { o.field = '1email'; }],
    ['non-string field', (o: any) => { o.field = ['email']; }], ['unknown schema', (o: any) => { o.schema = 'authenticated-subject-html-field/v2'; }],
    ['query path', (o: any) => { o.path = '/setting/general?subject=echo'; }], ['foreign origin', (o: any) => { o.origin = 'https://other.example'; }],
  ])('refuses an invalid HTML oracle: %s', async (_label, mutate) => {
    mutate(a.oracle); await pin(); await expect(readAccountProofAuthority()).rejects.toThrow('ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE');
  });
  it('keeps the JSON oracle validation unchanged (a stray field key is ignored exactly as before)', async () => {
    a.oracle = { schema: JSON_SCHEMA, adapterVersionId: 'approved-version', origin: 'https://proof.example', path: '/authenticated-subject' }; await pin();
    await expect(readAccountProofAuthority()).resolves.toMatchObject({ oracle: { schema: JSON_SCHEMA } });
    a.oracle.field = 'email'; await pin();
    await expect(readAccountProofAuthority()).resolves.toMatchObject({ oracle: { schema: JSON_SCHEMA } });
  });
  it('keeps the JSON observation shape/binding and adds schema+field only for HTML', async () => {
    const html = await readAccountProofAuthority();
    a.oracle = { schema: JSON_SCHEMA, adapterVersionId: 'approved-version', origin: 'https://proof.example', path: '/authenticated-subject' }; await pin();
    const json = await readAccountProofAuthority();
    const binding = (t: any) => proofDigest([t.destination.namespace, t.pin, 'dest-s', 'dest-c', 'approved-version', 'work-1', 'fulfil-1']);
    const j = accountProofObservation(json, 'work-1', 'fulfil-1', 'dest-s', 'dest-c', 'approved-version');
    expect(Object.keys(j)).toEqual(['origin', 'path', 'subject', 'expiresAt', 'binding']);
    expect(j).toEqual({ origin: 'https://proof.example', path: '/authenticated-subject', subject: 'selected@synthetic.test', expiresAt: json.expiresAt, binding: binding(json) });
    const h = accountProofObservation(html, 'work-1', 'fulfil-1', 'dest-s', 'dest-c', 'approved-version');
    expect(h).toEqual({ origin: 'https://proof.example', path: '/setting/general', subject: 'selected@synthetic.test', expiresAt: html.expiresAt, binding: binding(html), schema: HTML, field: 'email' });
  });
  it('domain-separates expected references by schema, keeps JSON byte-identical, and agrees with the worker derivation', async () => {
    const shared = await sharedSource();
    const json = { origin: 'https://proof.example', path: '/authenticated-subject', subject: 's', expiresAt: 'x', binding: 'b' };
    const html = { ...json, path: '/setting/general', schema: HTML, field: 'email' };
    expect(expectedAccountProofRef(json, 'm-1')).toBe(`account-proof:${createHash('sha256').update(JSON.stringify([JSON_SCHEMA, 'b', 'm-1'])).digest('hex')}`);
    expect(expectedAccountProofRef(html, 'm-1')).toBe(`account-proof:${createHash('sha256').update(JSON.stringify([HTML, 'b', 'm-1'])).digest('hex')}`);
    expect(expectedAccountProofRef(html, 'm-1')).not.toBe(expectedAccountProofRef(json, 'm-1'));
    for (const p of [json, html]) expect(shared.accountLoginProofReference(p, 'm-1')).toBe(expectedAccountProofRef(p, 'm-1'));
  });
});
