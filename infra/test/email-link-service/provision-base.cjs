'use strict';
// SYNTHETIC HARNESS provisioning, DB only, with the API and worker NOT started (adapted from
// docs/cloud/.../service-join/provision-fixture.cjs, unchanged there). Creates exactly: the synthetic operator User
// (bcryptjs hash of a runtime-generated password; there is no product route that creates the first operator), the
// controlled fixture Site, its SitePermissionEvidence and ONE approved (CANARY_ELIGIBLE) candidate draft whose contract
// the product's own parser accepts. Writes no account, mailbox, verification, reservation or placement facts: those must
// be produced by the product during the run.
const r = require('./runtime.cjs');
const { candidateFor } = require('./candidate.cjs');
const { adapterContractFor } = require('./existing-account.cjs');

async function main() {
  const c = r.loadRun();
  r.requireFact(!r.fs.existsSync('/evidence/provision-base.json'), 'ELK_PROVISION_ALREADY_DONE');
  const { client, Prisma } = await r.openDatabase(c);
  try {
    if (c.scenario === 'existing-account') return await provisionExistingAccountBase(c, client, Prisma);
    const { parseVNextAdapterCandidateDraft } = require('/app/apps/api/dist/src/platform/platform-vnext-adapter-candidate-contract.js');
    const candidate = candidateFor(c);
    const parsed = parseVNextAdapterCandidateDraft(candidate);
    r.requireFact(parsed, 'ELK_CANDIDATE_REJECTED_BY_PRODUCT_PARSER');
    r.requireFact(c.scenario === 'email-link' ? parsed.emailVerification?.shapes?.join(',') === 'MAGIC_LINK' : parsed.emailVerification === undefined, 'ELK_CANDIDATE_EMAIL_DECLARATION');
    const bcrypt = r.packagedRequire('bcryptjs');
    const passwordHash = await bcrypt.hash(r.operatorPassword(), 12);
    const operatorEmail = `operator-${c.namespace}@operator.veriflow.test`;
    const result = await client.$transaction(async tx => {
      const lock = await tx.$queryRaw(Prisma.sql`SELECT pg_try_advisory_xact_lock(784020261103::bigint) AS acquired`);
      r.requireFact(lock.length === 1 && lock[0].acquired, 'ELK_PROVISION_LOCK');
      await r.checkDatabase(tx, Prisma, c);
      await r.checkOnlyRows(tx, Prisma, {}, 'ELK_PROVISION_DB_NOT_EMPTY');
      const user = await tx.user.create({ data: { email: operatorEmail, passwordHash, role: 'operator', isActive: true, totpEnabled: false } });
      const site = await tx.site.create({ data: { domain: c.fixtureHostname, url: `https://${c.fixtureHostname}`,
        status: 'candidate', automationAllowed: true, executorType: 'playwright', requiresEmail: c.scenario === 'email-link',
        requiresCaptcha: false, requiresProxy: false, supportsAnchor: c.scenario === 'email-link',
        notes: `Synthetic controlled fixture (${c.namespace}); no real site permission or result evidence` } });
      const permission = await tx.sitePermissionEvidence.create({ data: { siteId: site.id,
        evidenceType: 'synthetic', evidenceReference: `elk:${c.namespace}`,
        registrySource: 'elk-synthetic-fixture', registryDigest: r.digest(Buffer.from(c.namespace)), registryRow: 1,
        scope: ['automation:execute', 'content:publish'], writerId: 'elk-synthetic-fixture', sourceLane: 'VNEXT',
        appliedByUserId: user.id, note: 'Local synthetic fixture only' } });
      const draft = await tx.vNextAdapterCandidateDraft.create({ data: { siteId: site.id,
        acceptedEvidenceManifestId: candidate.source.acceptedEvidenceManifestId, manifestHash: candidate.source.manifestHash,
        snapshotHash: candidate.source.snapshotHash, attemptOrdinal: 1, idempotencyKey: `elk:${c.namespace}:${candidate.candidateHash}`,
        candidateRef: candidate.candidateRef, promptVersion: candidate.source.promptVersion, model: 'synthetic-fixture-input',
        contract: candidate, validation: { valid: true, errors: [], source: 'product-dist-parseVNextAdapterCandidateDraft' },
        missingInformation: [], status: 'CANARY_ELIGIBLE' } });
      await r.checkOnlyRows(tx, Prisma, { User: 1, Site: 1, SitePermissionEvidence: 1, VNextAdapterCandidateDraft: 1 }, 'ELK_PROVISION_ROWS');
      return { operatorId: user.id, operatorEmail, siteId: site.id, permissionId: permission.id, candidateId: draft.id,
        candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 30000 });
    const receipt = { event: 'elk-base-provisioned', namespace: c.namespace, scenario: c.scenario, sourceCommit: c.sourceCommit,
      appImageId: c.images.app, emailCase: c.emailCase, candidateComplete: true,
      candidateEmailVerification: c.scenario === 'email-link' ? ['MAGIC_LINK'] : null, ...result,
      seams: ['operator User row written directly (no product route creates the first operator)',
        'Site, SitePermissionEvidence and approved candidate draft written directly, as the accepted NoMail baseline did'] };
    r.writeReceipt('/evidence/provision-base.json', receipt); console.log(JSON.stringify(receipt));
  } finally { await client.$disconnect(); }
}

/**
 * existing-account: the operator, the fixture Site + permission evidence, ONE approved exact KNOWN vnext adapter (Adapter,
 * AdapterVersion, AdapterPlatformBinding, VNextAdapterApproval, shaped as the product registry's approval writes them)
 * and the fixture's same-host login-entrypoint evidence. No candidate draft, mailbox, project, credential or any account
 * fact: the mailbox and projects come through the product API, the credential only through the trusted intake.
 */
async function provisionExistingAccountBase(c, client, Prisma) {
  const { parseVNextSemanticAdapter, vNextAdapterApprovalState } = require('/app/apps/api/dist/src/platform/platform-vnext-semantic-adapter.js');
  const contract = adapterContractFor(c);
  const parsed = parseVNextSemanticAdapter(contract);
  r.requireFact(parsed && parsed.contractHash === contract.contractHash && parsed.accountRoute === 'ACCOUNT_REQUIRED'
    && parsed.executor.kind === 'SEMANTIC_BROWSER', 'ELK_ADAPTER_REJECTED_BY_PRODUCT_PARSER');
  const bcrypt = r.packagedRequire('bcryptjs');
  const passwordHash = await bcrypt.hash(r.operatorPassword(), 12);
  const operatorEmail = `operator-${c.namespace}@operator.veriflow.test`;
  const origin = `https://${c.fixtureHostname}`;
  const result = await client.$transaction(async tx => {
    const lock = await tx.$queryRaw(Prisma.sql`SELECT pg_try_advisory_xact_lock(784020261103::bigint) AS acquired`);
    r.requireFact(lock.length === 1 && lock[0].acquired, 'ELK_PROVISION_LOCK');
    await r.checkDatabase(tx, Prisma, c);
    await r.checkOnlyRows(tx, Prisma, {}, 'ELK_PROVISION_DB_NOT_EMPTY');
    const user = await tx.user.create({ data: { email: operatorEmail, passwordHash, role: 'operator', isActive: true, totpEnabled: false } });
    const site = await tx.site.create({ data: { domain: c.fixtureHostname, url: origin,
      status: 'active', automationAllowed: true, executorType: 'playwright', requiresEmail: false,
      requiresCaptcha: false, requiresProxy: false, supportsAnchor: true, publicLinkClass: 'strict_dofollow',
      notes: `Synthetic controlled fixture (${c.namespace}); no real site permission or result evidence` } });
    const permission = await tx.sitePermissionEvidence.create({ data: { siteId: site.id,
      evidenceType: 'synthetic', evidenceReference: `elk:${c.namespace}`,
      registrySource: 'elk-synthetic-fixture', registryDigest: r.digest(Buffer.from(c.namespace)), registryRow: 1,
      scope: ['automation:execute', 'content:publish'], writerId: 'elk-synthetic-fixture', sourceLane: 'VNEXT',
      appliedByUserId: user.id, note: 'Local synthetic fixture only' } });
    const adapter = await tx.adapter.create({ data: { type: 'exact', status: 'canary', writerId: 'elk-synthetic-fixture', sourceLane: 'VNEXT' } });
    const version = await tx.adapterVersion.create({ data: { adapterId: adapter.id, version: 1, contract,
      fingerprint: { contractHash: contract.contractHash }, writerId: 'elk-synthetic-fixture', sourceLane: 'VNEXT' } });
    const binding = await tx.adapterPlatformBinding.create({ data: { domain: c.fixtureHostname, adapterId: adapter.id, adapterVersionId: version.id,
      confidence: 1, writerId: 'vnext:adapter-registry', sourceLane: 'VNEXT' } });
    const approval = await tx.vNextAdapterApproval.create({ data: { adapterVersionId: version.id, domain: c.fixtureHostname,
      contractHash: contract.contractHash, candidateRef: contract.candidateRef, publicEvidenceId: contract.publicEvidenceId,
      reason: 'Synthetic approved adapter for the isolated existing-account harness (disclosed seam)', approvedByUserId: user.id } });
    r.requireFact(vNextAdapterApprovalState(version.contract, approval) === 'approved', 'ELK_ADAPTER_APPROVAL_STATE');
    const evidence = await tx.loginEntrypointEvidence.create({ data: { siteId: site.id, kind: 'LOGIN_ENTRYPOINT_LINK', sourceUrl: `${origin}/`,
      targetUrl: `${origin}/login`, normalizedHost: c.fixtureHostname, normalizedPath: '/login', sanitizedLabel: 'Login',
      evidenceHash: r.digest(Buffer.from(`elk-login-entrypoint:${c.namespace}`)), extractionVersion: 'elk-synthetic-fixture' } });
    await r.checkOnlyRows(tx, Prisma, { User: 1, Site: 1, SitePermissionEvidence: 1, Adapter: 1, AdapterVersion: 1, AdapterPlatformBinding: 1,
      VNextAdapterApproval: 1, LoginEntrypointEvidence: 1 }, 'ELK_PROVISION_ROWS');
    return { operatorId: user.id, operatorEmail, siteId: site.id, permissionId: permission.id, adapterId: adapter.id,
      adapterVersionId: version.id, bindingId: binding.id, approvalId: approval.id, contractHash: contract.contractHash,
      loginEntrypointEvidenceId: evidence.id };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 30000 });
  const receipt = { event: 'elk-base-provisioned', namespace: c.namespace, scenario: c.scenario, variant: c.variant, sourceCommit: c.sourceCommit,
    appImageId: c.images.app, emailCase: c.emailCase, ...result,
    seams: ['operator User row written directly (no product route creates the first operator)',
      'Site and SitePermissionEvidence written directly, as the accepted NoMail baseline did',
      'approved exact KNOWN adapter (Adapter, AdapterVersion, AdapterPlatformBinding, VNextAdapterApproval) written directly: the registry approval route needs a recorded research run with verified public evidence',
      'LoginEntrypointEvidence (same-host /login) written directly, as the accepted PostgreSQL proof composition does'] };
  r.writeReceipt('/evidence/provision-base.json', receipt); console.log(JSON.stringify(receipt));
}
main().catch(r.fail);
