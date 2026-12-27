import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readAccountProofAuthority, intakeSubmittedAccountProof, mappedProofBinding, assertIntakeProofLineage } from './platform-account-proof-authority';

describe('one independently pinned submitted source and explicit mapped custody', () => {
  let dir: string; let a: any; let saved: any;
  const keys=['ACCOUNT_PROOF_AUTHORITY_FILE','ACCOUNT_PROOF_AUTHORITY_SHA256','ACCOUNT_PROOF_NAMESPACE','SECRETS_DIR'];
  beforeEach(async () => {
    saved={...process.env}; dir=await mkdtemp(join(tmpdir(),'proof-authority-synthetic-')); process.env.SECRETS_DIR=join(dir,'private');
    a={schema:'submitted-account-proof-authority/v1',domain:'proof.example',notBefore:new Date(Date.now()-60000).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
      source:{namespace:'source',credentialId:'source-c',siteId:'source-s',mailboxId:'source-m',credentialStatus:'submitted',confirmedAt:null,
        operation:'REGISTRATION_SUBMIT',status:'SETTLED',outcome:'INDETERMINATE',attemptStatus:'TERMINAL',runId:'source-r',fulfillmentRef:'source-f',mutationIntentId:'source-i',firstSubmittedAt:new Date(Date.now()-86400000).toISOString(),
        settlementReceiptRef:`reconcile:${createHash('sha256').update('source-i:INDETERMINATE').digest('hex')}`,
        provisioningRecord:{kind:'registration_provisioning_password',domain:'proof.example',siteId:'source-s',emailAccountId:'source-m',registrationPlanHash:'a'.repeat(64),bindingHash:'b'.repeat(64),ownerIdentity:'source-owner',leaseId:'source-l',receiptId:'source-receipt',loginIdentifier:'syntheticuser',password:'Synthetic!Password-42'}},
      destination:{secretDirectory:process.env.SECRETS_DIR,namespace:'destination',siteId:'dest-s',credentialId:'dest-c',mailboxId:'dest-m',projectId:'dest-p',actorId:'dest-actor'},
      identity:{email:'selected@synthetic.test',loginIdentifier:'syntheticuser'},oracle:{schema:'authenticated-subject-json/v1',adapterVersionId:'approved-version',origin:'https://proof.example',path:'/authenticated-subject'}};
    a.identity.loginIdentifier = a.source.provisioningRecord.loginIdentifier = registrationFieldProvisioningIdentifier(a.source.provisioningRecord.registrationPlanHash, a.source.provisioningRecord.ownerIdentity);
    await pin();
  });
  async function pin() { const raw=JSON.stringify(a); const file=join(dir,'authority.json'); await writeFile(file,raw,{mode:0o600}); process.env.ACCOUNT_PROOF_AUTHORITY_FILE=file;process.env.ACCOUNT_PROOF_AUTHORITY_SHA256=createHash('sha256').update(raw).digest('hex');process.env.ACCOUNT_PROOF_NAMESPACE='destination'; }
  afterEach(async () => {for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}await rm(dir,{recursive:true,force:true});});
  it('refuses caller/admin claims without the independently configured matching private pin',async()=>{
    process.env.ACCOUNT_PROOF_AUTHORITY_SHA256='0'.repeat(64); await expect(readAccountProofAuthority()).rejects.toThrow('ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE');
  });
  it.each(['namespace','site','episode','redirectpath','expired'])('refuses invalid %s binding',async kind=>{
    if(kind==='namespace')a.destination.namespace='foreign';if(kind==='site')a.source.provisioningRecord.siteId='foreign';if(kind==='episode')a.source.outcome='SUCCESS';if(kind==='redirectpath')a.oracle.path='/identity?subject=echo';if(kind==='expired')a.expiresAt=new Date(Date.now()-1).toISOString();await pin();await expect(readAccountProofAuthority()).rejects.toThrow('ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE');
  });
  it('preserves source, creates distinct mapped private custody and SUBMITTED only, with no imported execution rows',async()=>{
    const sourceBefore=JSON.stringify(a.source);let row:any;let audit:any;
    const tx:any={ $executeRaw:vi.fn(), project:{findUnique:async()=>({id:'dest-p'})},site:{findUnique:async()=>({id:'dest-s',domain:'proof.example',automationAllowed:true})},emailAccount:{findUnique:async()=>({id:'dest-m',email:a.identity.email,secretRef:'synthetic-mail-ref'})},siteAccountCredential:{findUnique:async()=>null,count:async()=>0,create:async({data}:any)=>(row=data)},auditEvent:{create:async({data}:any)=>(audit=data)}};
    const db={$transaction:async(fn:any)=>fn(tx)};
    const result=await intakeSubmittedAccountProof(db,'dest-p','dest-actor');expect(result).toEqual({credentialId:'dest-c',status:'submitted',confirmed:false});
    expect(row).not.toHaveProperty('runId');expect(row).not.toHaveProperty('intentId');expect(row).not.toHaveProperty('mutationIntentId');expect(row).not.toHaveProperty('registrationAuthorityPlanHash');
    expect(JSON.stringify(a.source)).toBe(sourceBefore);
    const trusted=await readAccountProofAuthority();const mapped=mappedProofBinding(trusted);const registry=JSON.parse(await readFile(join(dir,'private','registration_provisioning.json'),'utf8'));
    expect(registry[mapped.ref]).toMatchObject({siteId:'dest-s',emailAccountId:'dest-m',bindingHash:mapped.binding.bindingHash,password:'Synthetic!Password-42'});
    expect(registry[mapped.ref]).not.toEqual(a.source.provisioningRecord);expect(JSON.stringify(audit)).not.toContain('Synthetic!Password-42');expect(JSON.stringify(audit)).not.toContain(process.env.SECRETS_DIR!);expect(audit.metadata.destination).not.toHaveProperty('secretDirectory');
    const c={...row,runId:null,intentId:null,mutationIntentId:null,emailAccount:{email:a.identity.email}};
    await expect(assertIntakeProofLineage({auditEvent:{findFirst:async()=>audit}},c,'proof.example')).resolves.toBeUndefined();
    const reordered={...audit,metadata:{...audit.metadata,destination:Object.fromEntries(Object.entries(audit.metadata.destination).reverse())}};
    await expect(assertIntakeProofLineage({auditEvent:{findFirst:async()=>reordered}},c,'proof.example')).resolves.toBeUndefined();
    const foreign={...reordered,metadata:{...reordered.metadata,destination:{...reordered.metadata.destination,namespace:'foreign'}}};
    await expect(assertIntakeProofLineage({auditEvent:{findFirst:async()=>foreign}},c,'proof.example')).rejects.toThrow();
    await expect(assertIntakeProofLineage({auditEvent:{findFirst:async()=>audit}},{...c,registrationBindingHash:'c'.repeat(64)},'proof.example')).rejects.toThrow();
    await expect(intakeSubmittedAccountProof(db,'foreign-project','dest-actor')).rejects.toThrow();
  });
});
