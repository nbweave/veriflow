import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { observeAccountProofResource, accountLoginProofReference } from "@veriflow/shared";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAccountProofAuthority, expectedAccountProofRef, accountProofObservation, intakeSubmittedAccountProof } from "./platform-account-proof-authority";
import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { PROJECT_ACCOUNT_CAPABILITY_INCLUDE, projectAccountRef, resolveLoginProofAccountCapability, resolveProjectAccountCapability } from "../projects/project-account-capability";
import { ProjectsService } from "../projects/projects.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "./platform-conveyor.service";
import { DomainJourneyService } from "./platform-domain-journey.service";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { PrismaMutationAdmission } from "./platform-mutation-admission";
import { submittedRegistrationAuthRecoverySource } from "./placement-fulfillment-durable-internal";
import { PlatformFulfillmentMutationAuthority, PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { AdapterResolverService } from "./platform-resolver";
import { PlatformRunService } from "./platform-run.service";
import { parseVNextSemanticAdapter } from "./platform-vnext-semantic-adapter";

/**
 * Root1425 EXISTING_ACCOUNT_LOGIN_PROOF on a disposable, fully migrated PostgreSQL (the offline pg lane).
 *
 * 1. The REAL Prisma queries of PlatformConveyorRepository.preflightExistingAccount({ submittedLoginProof: true }): the
 *    sibling count, the site-wide unresolved REGISTRATION_SUBMIT count and the credential's own lineage lookup, against
 *    real rows (real enum/Date/null semantics, real `{ not: null }`, real site scoping, the real intent status CHECK).
 * 2. resolveLoginProofAccountCapability on rows loaded with the real PROJECT_ACCOUNT_CAPABILITY_INCLUDE.
 * 3. The guarded confirmation (confirmProvenSubmittedAccountTx, not exported) through the real path that reaches it:
 *    ProjectsService.start (EXISTING_ACCOUNT_LOGIN_PROOF canary) -> PlatformConveyorService.processNext (the use-time
 *    preflight) -> PrismaPlacementFulfillmentRepository claim/settle -> PlatformFulfillmentMutationAuthority +
 *    PrismaMutationAdmission (LOGIN_SUBMIT) -> settle CLEAN_LOGIN_COMPLETED -> persistFactProjection, inside one real
 *    PostgreSQL transaction (so a refused confirm rolls the whole settlement back).
 *
 * Doubles: queue delivery (records nothing), the worker runtime readiness probe and the research queue. The worker's
 * facts are supplied as the worker would report them. Every site is a synthetic *.test origin, every e-mail is on a
 * *.test mailbox domain, every secret reference is a synthetic opaque label; no provider, mailbox, browser or site is
 * contacted.
 */
const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL?.trim() || undefined;
const suite = databaseUrl ? describe : describe.skip;

type PreflightInput = Parameters<PlatformConveyorRepository["preflightExistingAccount"]>[0];
type RegistrationIntentStatus = "PREPARED" | "DISPATCHED" | "RECONCILIATION_REQUIRED" | "SETTLED" | "CANCELLED" | "VERIFIED" | "QUARANTINED";
type SiteRow = { id: string; domain: string; url: string };

const EVIDENCE = { ref: `ev:${"e".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"b".repeat(64)}` as const };

suite("Root1425 EXISTING_ACCOUNT_LOGIN_PROOF on PostgreSQL", { timeout: 60_000 }, () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const repository = new PlatformConveyorRepository(prisma as never);
  const ownedProjects: string[] = [];
  const privateFixtures: string[] = [];
  const savedProofEnv = { ...process.env };
  beforeAll(async () => prisma.$connect());
  afterEach(async () => {
    await prisma.projectRun.updateMany({ where: { projectId: { in: ownedProjects } }, data: { status: "stopped" } });
    await prisma.project.updateMany({ where: { id: { in: ownedProjects } }, data: { status: "stopped" } });
  });
  afterAll(async () => {
    await prisma.$disconnect();
    for (const dir of privateFixtures) await rm(dir, { recursive: true, force: true });
    for (const key of ["ACCOUNT_PROOF_AUTHORITY_FILE", "ACCOUNT_PROOF_AUTHORITY_SHA256", "ACCOUNT_PROOF_NAMESPACE", "SECRETS_DIR"]) {
      if (savedProofEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedProofEnv[key];
    }
  });

  // ---- (1) preflightExistingAccount({ submittedLoginProof: true }) on real rows -------------------------------------

  describe("preflightExistingAccount with submittedLoginProof", () => {
    it("admits the single submitted credential whose own REGISTRATION_SUBMIT is SETTLED INDETERMINATE on the same site", async () => {
      const f = await subject();
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: f.episode.intent.id } }))
        .toMatchObject({ siteId: f.site.id, operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "INDETERMINATE" });
      const before = await credentialRow(f.credential.id);

      await expect(repository.preflightExistingAccount(f.input())).resolves.toEqual({
        credentialId: f.credential.id, siteId: f.site.id, accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", historicalPublicIdentityUsable: false,
      });
      // Read-only: the credential row is exactly as it was.
      expect(await credentialRow(f.credential.id)).toEqual(before);
    });

    it("refuses missing original mutation without independently trusted intake provenance", async () => {
      const f = await subject({ ownIntent: false });
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
    });

    it.each(["outcome", "canonical receipt", "original run", "original fulfillment", "original attempt terminal"])("refuses changed %s original lineage without touching the subject", async kind => {
      const f=await subject();
      if(kind==="outcome")await prisma.placementMutationIntent.update({where:{id:f.episode.intent.id},data:{reconciliationCode:"REGISTRATION_COMPLETED"}});
      if(kind==="canonical receipt")await prisma.placementMutationIntent.update({where:{id:f.episode.intent.id},data:{settlementReceiptRef:"reconcile:foreign"}});
      if(kind==="original run")await prisma.siteAccountCredential.update({where:{id:f.credential.id},data:{runId:"foreign-original-run"}});
      if(kind==="original fulfillment")await prisma.siteAccountCredential.update({where:{id:f.credential.id},data:{intentId:"foreign-original-fulfillment"}});
      if(kind==="original attempt terminal")await prisma.placementConveyorAttempt.updateMany({where:{platformRunId:f.episode.platformRunId},data:{status:"PENDING"}});
      const before=await credentialRow(f.credential.id);
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
      expect(await credentialRow(f.credential.id)).toEqual(before);
    });
    it("refuses an unused substantive VNEXT sibling and an unresolved login from another run", async () => {
      const sibling=await subject();const unused=await siblingCredential(sibling.site,{status:"allocated",confirmed:false,submitted:false});
      await prisma.siteAccountCredential.update({where:{id:unused.id},data:{sourceLane:"VNEXT"}});
      await expect(repository.preflightExistingAccount(sibling.input())).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
      const login=await subject();await registrationEpisode(login.site,"PREPARED",{operation:"LOGIN_SUBMIT"});
      await expect(repository.preflightExistingAccount(login.input())).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    });

    it("refuses the same submitted credential without the login proof (the confirmed-account preflight is not widened)", async () => {
      const f = await subject();
      await expect(repository.preflightExistingAccount(f.input({ submittedLoginProof: false }))).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
      const { submittedLoginProof: _omitted, ...plain } = f.input();
      await expect(repository.preflightExistingAccount(plain)).rejects.toThrow("EXISTING_ACCOUNT_NOT_CONFIRMED");
    });

    it.each([
      ["a confirmed sibling", { status: "confirmed", confirmed: true, submitted: true }],
      ["a submitted sibling", { status: "submitted", confirmed: false, submitted: true }],
      ["a never-confirmed, still-allocated sibling that has firstSubmittedAt", { status: "allocated", confirmed: false, submitted: true }],
      ["an allocated sibling stamped confirmedAt", { status: "allocated", confirmed: true, submitted: false }],
      ["a legacy submitted sibling without timestamps", { status: "submitted", confirmed: false, submitted: false }],
      ["a legacy confirmed sibling without timestamps", { status: "confirmed", confirmed: false, submitted: false }],
    ] as const)("refuses as AMBIGUOUS when the site carries %s", async (_label, sibling) => {
      const f = await subject();
      await siblingCredential(f.site, sibling);
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    });

    it.each(["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] as const)("refuses as AMBIGUOUS while another run's %s REGISTRATION_SUBMIT is unresolved on the site", async (status) => {
      const f = await subject();
      await registrationEpisode(f.site, status);
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    });

    it("refuses as AMBIGUOUS when the credential's OWN REGISTRATION_SUBMIT is still DISPATCHED on the same site (the site-wide unresolved count sees it before the lineage check)", async () => {
      const f = await subject({ ownIntentStatus: "DISPATCHED" });
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    });

    it.each([
      ["an invalid sibling, even one with both timestamps", (site: SiteRow) => siblingCredential(site, { status: "invalid", confirmed: true, submitted: true })],
      ["another run's CANCELLED (proven not dispatched) REGISTRATION_SUBMIT", (site: SiteRow) => registrationEpisode(site, "CANCELLED")],
      ["another run's SETTLED REGISTRATION_SUBMIT", (site: SiteRow) => registrationEpisode(site, "SETTLED")],
      ["a confirmed account on another site", async () => siblingCredential(await createSite(), { status: "confirmed", confirmed: true, submitted: true })],
      ["a submitted account on another site", async () => siblingCredential(await createSite(), { status: "submitted", confirmed: false, submitted: true })],
      ["an unresolved DISPATCHED REGISTRATION_SUBMIT on another site", async () => registrationEpisode(await createSite(), "DISPATCHED")],
    ] as const)("is NOT ambiguous with %s", async (_label, seed) => {
      const f = await subject();
      await seed(f.site);
      await expect(repository.preflightExistingAccount(f.input())).resolves.toMatchObject({ credentialId: f.credential.id, siteId: f.site.id });
    });

    it("refuses as LINEAGE_INVALID when the credential's own SETTLED REGISTRATION_SUBMIT is on another site", async () => {
      const other = await createSite();
      const foreign = await registrationEpisode(other, "SETTLED", { reconciliationCode: "INDETERMINATE" });
      const f = await subject({ ownIntent: false, mutationIntentId: foreign.intent.id });
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
    });

    it("refuses as LINEAGE_INVALID when the credential's own REGISTRATION_SUBMIT is still DISPATCHED on another site", async () => {
      const other = await createSite();
      const foreign = await registrationEpisode(other, "DISPATCHED");
      const f = await subject({ ownIntent: false, mutationIntentId: foreign.intent.id });
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
    });

    it.each(["CANCELLED", "VERIFIED", "QUARANTINED"] as const)("refuses as LINEAGE_INVALID when the credential's own same-site REGISTRATION_SUBMIT is %s, not SETTLED", async (status) => {
      const f = await subject({ ownIntentStatus: status });
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
    });

    it("refuses as LINEAGE_INVALID when the credential's own intent is a SETTLED LOGIN_SUBMIT, or names no existing intent", async () => {
      const login = await subject({ ownIntentOperation: "LOGIN_SUBMIT" });
      await expect(repository.preflightExistingAccount(login.input())).rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
      const dangling = await subject({ ownIntent: false, mutationIntentId: `r1425-missing-intent-${randomUUID()}` });
      await expect(repository.preflightExistingAccount(dangling.input())).rejects.toThrow("ACCOUNT_PROOF_LINEAGE_INVALID");
    });

    it.each([
      ["a confirmed target", { status: "confirmed" as const, confirmedAt: new Date() }],
      ["a submitted target already stamped confirmedAt", { confirmedAt: new Date() }],
      ["a submitted target without firstSubmittedAt", { firstSubmittedAt: null }],
      ["an allocated target", { status: "allocated" as const }],
      ["a registration-provisioned target without its registration binding", { registrationBindingHash: null }],
    ])("refuses %s as NOT_SUBMITTED", async (_label, patch) => {
      const f = await subject();
      await prisma.siteAccountCredential.update({ where: { id: f.credential.id }, data: patch });
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("EXISTING_ACCOUNT_LOGIN_PROOF_NOT_SUBMITTED");
    });

    it("refuses a submitted target whose mailbox is disabled or has no secret as NOT_SUBMITTED", async () => {
      const disabled = await subject();
      await prisma.emailAccount.update({ where: { id: disabled.credential.emailAccountId! }, data: { status: "disabled" } });
      await expect(repository.preflightExistingAccount(disabled.input())).rejects.toThrow("EXISTING_ACCOUNT_LOGIN_PROOF_NOT_SUBMITTED");
      const secretless = await subject();
      await prisma.emailAccount.update({ where: { id: secretless.credential.emailAccountId! }, data: { secretRef: null } });
      await expect(repository.preflightExistingAccount(secretless.input())).rejects.toThrow("EXISTING_ACCOUNT_LOGIN_PROOF_NOT_SUBMITTED");
    });
  });

  // ---- (2) resolveLoginProofAccountCapability on rows loaded with the real include ----------------------------------

  describe("resolveLoginProofAccountCapability on PROJECT_ACCOUNT_CAPABILITY_INCLUDE rows", () => {
    it("selects exactly the bound submitted account (with the same-host login entrypoint) while the default capability stays fresh", async () => {
      const f = await subject();
      await loginEvidence(f.site);
      const site = await capabilitySite(f.site.id);
      expect(resolveLoginProofAccountCapability(site, projectAccountRef(f.credential.id))).toEqual({
        state: "existing",
        account: {
          domain: f.site.domain, credentialId: f.credential.id, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginEntrypoint: `https://${f.site.domain}/login`,
          loginIdentifierRef: "EMAIL", placementHint: { historicalEvidenceRef: digest({ site: f.site.id, kind: "login" }), accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true },
        },
      });
      // The unchanged default never selects an unconfirmed account.
      expect(resolveProjectAccountCapability(site)).toEqual({ state: "fresh" });
      // Another ref binds nothing.
      expect(resolveLoginProofAccountCapability(site, projectAccountRef(`r1425-other-${randomUUID()}`))).toEqual({ state: "blocked", reason: "LOGIN_PROOF_ACCOUNT_NOT_BOUND" });
    });

    it("is AMBIGUOUS when another run's unprojected REGISTRATION_SUBMIT is unresolved on the site, and when a sibling may exist", async () => {
      const unprojected = await subject();
      await loginEvidence(unprojected.site);
      await registrationEpisode(unprojected.site, "RECONCILIATION_REQUIRED");
      expect(resolveLoginProofAccountCapability(await capabilitySite(unprojected.site.id), projectAccountRef(unprojected.credential.id)))
        .toEqual({ state: "blocked", reason: "LOGIN_PROOF_ACCOUNT_AMBIGUOUS" });

      const sibling = await subject();
      await loginEvidence(sibling.site);
      await siblingCredential(sibling.site, { status: "allocated", confirmed: false, submitted: true });
      expect(resolveLoginProofAccountCapability(await capabilitySite(sibling.site.id), projectAccountRef(sibling.credential.id)))
        .toEqual({ state: "blocked", reason: "LOGIN_PROOF_ACCOUNT_AMBIGUOUS" });
    });

    it("requires the login entrypoint evidence, refuses a disabled-mailbox bound account as NOT_SUBMITTED and a confirmed one (reported AMBIGUOUS)", async () => {
      const noEvidence = await subject();
      expect(resolveLoginProofAccountCapability(await capabilitySite(noEvidence.site.id), projectAccountRef(noEvidence.credential.id)))
        .toEqual({ state: "blocked", reason: "LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED" });

      const disabled = await subject();
      await loginEvidence(disabled.site);
      await prisma.emailAccount.update({ where: { id: disabled.credential.emailAccountId! }, data: { status: "disabled" } });
      expect(resolveLoginProofAccountCapability(await capabilitySite(disabled.site.id), projectAccountRef(disabled.credential.id)))
        .toEqual({ state: "blocked", reason: "LOGIN_PROOF_ACCOUNT_NOT_SUBMITTED" });

      // The may-exist/unresolved-count check runs first: a confirmed bound account has no unresolved submitted
      // registration (count 0), so it is refused as AMBIGUOUS (the documented order), never selected.
      const confirmed = await subject();
      await loginEvidence(confirmed.site);
      await prisma.siteAccountCredential.update({ where: { id: confirmed.credential.id }, data: { status: "confirmed", confirmedAt: new Date() } });
      expect(resolveLoginProofAccountCapability(await capabilitySite(confirmed.site.id), projectAccountRef(confirmed.credential.id)))
        .toEqual({ state: "blocked", reason: "LOGIN_PROOF_ACCOUNT_AMBIGUOUS" });
    });
  });

  // ---- (3) the real start -> conveyor -> durable chain, ending in the guarded confirmation ---------------------------

  describe("the real EXISTING_ACCOUNT_LOGIN_PROOF chain and the guarded confirmation", () => {
    it("composes trusted immutable mapped SUBMITTED intake through real A admission, producer and guarded confirmation without importing original execution history", async () => {
      const chain=await proofChain({intake:true});
      const before=await credentialRow(chain.credential.id);
      expect(before).toMatchObject({status:'submitted',confirmedAt:null,runId:null,intentId:null,mutationIntentId:null,registrationAuthorityPlanHash:null,writerId:'platform-account-proof-intake'});
      expect(await prisma.platformRun.count({where:{id:'source-run'}})).toBe(0);
      const custody=await prisma.auditEvent.findFirstOrThrow({where:{action:"account_proof.submitted_intake",entityId:chain.credential.id}});
      expect(JSON.stringify(custody.metadata)).not.toContain(process.env.SECRETS_DIR!);
      expect((custody.metadata as any).destination).not.toHaveProperty("secretDirectory");
      expect(await prisma.placementMutationIntent.count({where:{id:'source-registration'}})).toBe(0);
      const {loginWork,loginIntentId}=await chain.observeAndAdmitLogin();
      expect(await chain.settleCleanLogin(loginWork,loginIntentId)).toMatchObject({state:'SETTLED',result:{kind:'ACCOUNT_PROVEN'}});
      expect(await credentialRow(chain.credential.id)).toMatchObject({status:'confirmed',runId:null,intentId:null,mutationIntentId:null,writerId:'platform-account-proof-intake'});
      expect(await prisma.placementMutationIntent.count({where:{runId:chain.run.id,operation:'REGISTRATION_SUBMIT'}})).toBe(0);
    });

    it("persists a fenced ACCOUNT_PROOF conveyor of exactly the bound submitted account with registration fixed at 0", async () => {
      const chain = await proofChain();
      expect(chain.policy).toMatchObject({
        executionScope: "ACCOUNT_PROOF", allowedEffects: "LIVE", maxRegistrationSubmissions: 0,
        routeFence: { requiredRoute: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL", adapterVersionId: chain.adapterVersionId },
        existingAccountsByDomain: { [chain.site.domain]: { credentialId: chain.credential.id, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginIdentifierRef: "EMAIL" } },
      });
      expect(Object.keys(chain.policy.existingAccountsByDomain as Record<string, unknown>)).toEqual([chain.site.domain]);
      // processNext passed the real use-time preflight and queued the proof's first work.
      expect(chain.processed).toMatchObject({ state: "fulfillment_queued", blockerCode: null });
      expect(chain.attempt).toMatchObject({ status: "RUNNING", route: "KNOWN" });
    });

    it.each(["PREPARED","DISPATCHED"] as const)("refuses an unrelated same-run other-fulfillment %s LOGIN at claim, real admission and settle",async status=>{
      const atClaim=await proofChain();await unrelatedOwnRunLogin(atClaim,status);
      await expect(atClaim.claimNext("OBSERVE_CURRENT_STATE")).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
      const atAdmit=await proofChain();
      await expect(atAdmit.observeAndAdmitLogin(()=>unrelatedOwnRunLogin(atAdmit,status))).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
      expect(await prisma.placementMutationIntent.count({where:{runId:atAdmit.run.id,operation:"LOGIN_SUBMIT"}})).toBe(1);
      const atSettle=await proofChain();const {loginWork,loginIntentId}=await atSettle.observeAndAdmitLogin();
      const before=await credentialRow(atSettle.credential.id);await unrelatedOwnRunLogin(atSettle,status);
      await expect(atSettle.settleCleanLogin(loginWork,loginIntentId)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
      expect(await credentialRow(atSettle.credential.id)).toEqual(before);
      expect(await prisma.platformAccount.count({where:{runId:atSettle.run.id}})).toBe(0);
    });
    it.each(["sibling", "pending", "invalidated"])("rechecks %s inserted between loadAuthority and the REAL canonical admission transaction",async kind=>{
      let inserted=false;
      const chain=await proofChain({beforeCanonicalAdmit:async c=>{
        inserted=true;
        if(kind==="sibling") {const sibling=await siblingCredential(c.site,{status:"allocated",confirmed:false,submitted:false});await prisma.siteAccountCredential.update({where:{id:sibling.id},data:{sourceLane:"VNEXT"}});}
        if(kind==="pending")await unrelatedOwnRunLogin(c,"PREPARED");
        if(kind==="invalidated")await prisma.siteAccountCredential.update({where:{id:c.credential.id},data:{status:"invalid"}});
      }});
      await expect(chain.observeAndAdmitLogin()).rejects.toThrow(kind==="invalidated"?"ACCOUNT_PROOF_SUBJECT_INVALID":"ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
      expect(inserted).toBe(true);
      expect(await prisma.placementMutationIntent.count({where:{runId:chain.run.id,operation:"LOGIN_SUBMIT"}})).toBe(kind==="pending"?1:0);
      expect(await prisma.platformAccount.count({where:{runId:chain.run.id}})).toBe(0);
    });

    it("keeps a genuine clean placeholder positive, but a late already-settled mutation reference makes it substantive",async()=>{
      const f=await subject();const placeholder=await prisma.siteAccountCredential.create({data:{siteId:f.site.id,status:"allocated",sourceLane:"VNEXT",writerId:"platform-fulfillment-registration-resource",secretRef:`fulfillment_auth_${createHash('sha256').update(randomUUID()).digest('hex').slice(0,40)}`}});
      await expect(repository.preflightExistingAccount(f.input())).resolves.toMatchObject({credentialId:f.credential.id});
      await prisma.siteAccountCredential.update({where:{id:placeholder.id},data:{mutationIntentId:f.episode.intent.id}});
      await expect(repository.preflightExistingAccount(f.input())).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    });

    it("confirms the proven account only by the guarded compare-and-set: status/confirmedAt/lastAttemptAt change, the original registration episode does not, nothing is placed", async () => {
      const chain = await proofChain();
      const before = await credentialRow(chain.credential.id);
      const originalIntentBefore = await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: chain.episode.intent.id } });
      const { loginWork, loginIntentId } = await chain.observeAndAdmitLogin();
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: loginIntentId } })).toMatchObject({ operation: "LOGIN_SUBMIT", status: "PREPARED", runId: chain.run.id, siteId: chain.site.id });

      const view = await chain.settleCleanLogin(loginWork, loginIntentId);
      expect(await chain.settleCleanLogin(loginWork, loginIntentId)).toEqual(view); // canonical receipt replay, no second confirmation/effect

      expect(view).toMatchObject({ state: "SETTLED", result: { kind: "ACCOUNT_PROVEN", credentialRef: chain.credential.id, accountProofRef: expect.stringMatching(/^account-proof:/) } });
      const after = await credentialRow(chain.credential.id);
      expect(after.status).toBe("confirmed");
      expect(after.confirmedAt).toBeInstanceOf(Date);
      expect(after.lastAttemptAt?.getTime()).toBe(after.confirmedAt!.getTime());
      // Everything but status/confirmedAt/lastAttemptAt (and Prisma's updatedAt) is the original registration episode.
      const strip = ({ status: _s, confirmedAt: _c, lastAttemptAt: _l, updatedAt: _u, ...rest }: typeof before) => rest;
      expect(strip(after)).toEqual(strip(before));
      expect(after).toMatchObject({ runId: chain.episode.platformRunId, intentId: chain.episode.fulfillmentRef, mutationIntentId: chain.episode.intent.id,
        writerId: "platform-mutation-admission", sourceLane: "VNEXT" });
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: chain.episode.intent.id } })).toEqual(originalIntentBefore);
      // The proof record: the proving run's PlatformAccount bound to its own LOGIN_SUBMIT.
      expect(await prisma.platformAccount.findMany({ where: { siteAccountCredentialId: chain.credential.id } })).toEqual([expect.objectContaining({
        runId: chain.run.id, siteId: chain.site.id, cleanLoginPassed: true, mutationIntentId: loginIntentId, secretRef: "fulfillment_auth_r1425_proof", sourceLane: "VNEXT",
      })]);
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: loginIntentId } })).toMatchObject({ status: "SETTLED", reconciliationCode: "CLEAN_LOGIN_COMPLETED" });
      // Terminal ACCOUNT_PROVEN; no PLACE work, no placement mutation, no registration.
      expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } }))
        .toMatchObject({ status: "TERMINAL", outcome: "ACCOUNT_PROVEN", accountProven: true, placementWrites: 0, registrationSubmits: 0, verifiedPublic: false });
      expect(await prisma.platformRun.findUniqueOrThrow({ where: { id: chain.run.id } })).toMatchObject({ status: "ACCOUNT_PROVEN" });
      expect(await chain.requestedWorkKinds()).toEqual(["OBSERVE_CURRENT_STATE", "CLEAN_LOGIN"]);
      expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: { not: "LOGIN_SUBMIT" } } })).toBe(0);
      expect(await prisma.placementAttempt.count({ where: { runId: chain.run.id } })).toBe(0);
    });

    it.each([
      ["was confirmed out of band", { status: "confirmed" as const, confirmedAt: new Date("2026-11-04T00:00:00.000Z") }],
      ["was stamped confirmedAt out of band", { confirmedAt: new Date("2026-11-04T00:00:00.000Z") }],
      ["was invalidated", { status: "invalid" as const }],
      ["lost its firstSubmittedAt", { firstSubmittedAt: null }],
    ])("refuses the whole proof settlement (one real transaction, rolled back) when the bound credential %s before the login settles", async (_label, patch) => {
      const chain = await proofChain();
      const { loginWork, loginIntentId } = await chain.observeAndAdmitLogin();
      await prisma.siteAccountCredential.update({ where: { id: chain.credential.id }, data: patch });
      const before = await credentialRow(chain.credential.id);
      const eventsBefore = await prisma.platformRunEvent.count({ where: { runId: chain.run.id } });

      await expect(chain.settleCleanLogin(loginWork, loginIntentId)).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_INVALID");

      // Nothing of the settlement persisted: the credential, the LOGIN_SUBMIT intent, the proof record, the events, the attempt.
      expect(await credentialRow(chain.credential.id)).toEqual(before);
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: loginIntentId } })).toMatchObject({ status: "PREPARED", settlementReceiptRef: null });
      expect(await prisma.platformAccount.count({ where: { siteAccountCredentialId: chain.credential.id } })).toBe(0);
      expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id } })).toBe(eventsBefore);
      expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "RUNNING", outcome: null, accountProven: false });
    });

    it("never confirms an uncertain login from heuristic reconciliation EFFECT_EXISTS", async () => {
      const chain = await proofChain();
      const before = await credentialRow(chain.credential.id);
      const { loginWork, loginIntentId } = await chain.observeAndAdmitLogin();
      await chain.settleUncertainLogin(loginWork, loginIntentId);
      const view = await chain.reconcileLogin();
      expect(view).toMatchObject({ state: "SETTLED", result: { kind: "STOPPED", disposition: "INDETERMINATE" } });
      expect(await credentialRow(chain.credential.id)).toEqual(before);
      expect(await prisma.platformAccount.count({ where: { runId: chain.run.id } })).toBe(0);
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: loginIntentId } })).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
    });

    it("refuses the reconciled proof settlement (rolled back) when the bound credential was confirmed out of band before the reconciliation", async () => {
      const chain = await proofChain();
      const { loginWork, loginIntentId } = await chain.observeAndAdmitLogin();
      await chain.settleUncertainLogin(loginWork, loginIntentId);
      let before: Awaited<ReturnType<typeof credentialRow>> | undefined;
      let eventsBefore = -1;

      // Between the RECONCILE claim and its settlement, the credential is confirmed out of band.
      await expect(chain.reconcileLogin(async () => {
        await prisma.siteAccountCredential.update({ where: { id: chain.credential.id }, data: { status: "confirmed", confirmedAt: new Date("2026-11-04T00:00:00.000Z") } });
        before = await credentialRow(chain.credential.id);
        eventsBefore = await prisma.platformRunEvent.count({ where: { runId: chain.run.id } });
      })).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_INVALID");

      expect(await credentialRow(chain.credential.id)).toEqual(before);
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: loginIntentId } })).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
      expect(await prisma.platformAccount.count({ where: { siteAccountCredentialId: chain.credential.id } })).toBe(0);
      expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id } })).toBe(eventsBefore);
      expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "RUNNING", accountProven: false });
    });

    it("never hands the proof claim the original run's recovery session, even when the original registration became reconcilable after processNext", async () => {
      const chain = await proofChain();
      // Contrived after the use-time preflight (which requires SETTLED): the original REGISTRATION_SUBMIT is an uncertain,
      // reconcilable dispatch with its canonical receipt.
      const intent = await prisma.placementMutationIntent.update({ where: { id: chain.episode.intent.id }, data: { status: "RECONCILIATION_REQUIRED", reconciledAt: null,
        reconciliationCode: null, dispatchReceiptRef: `dispatch:${createHash("sha256").update(chain.episode.intent.id).digest("hex")}` } });
      // Outside the proof scope these exact rows ARE the original run's read-only recovery source.
      expect(submittedRegistrationAuthRecoverySource(await credentialRow(chain.credential.id), intent)).not.toBeNull();

      await expect(chain.claimNext("OBSERVE_CURRENT_STATE")).rejects.toThrow("ACCOUNT_PROOF_SUBJECT_AMBIGUOUS");
    });

    it("re-checks the subject at use: processNext refuses the proof when an unresolved registration appears on the site after start", async () => {
      const chain = await proofChain({ beforeProcess: async (site) => { await registrationEpisode(site, "PREPARED"); } });
      expect(chain.processed).toMatchObject({ state: "terminal", outcome: "INTERNAL_ERROR", blockerCode: "ACCOUNT_PROOF_SUBJECT_AMBIGUOUS" });
      expect(chain.attempt).toMatchObject({ status: "TERMINAL", platformRunId: null, blockerCode: "ACCOUNT_PROOF_SUBJECT_AMBIGUOUS" });
      expect(await credentialRow(chain.credential.id)).toMatchObject({ status: "submitted", confirmedAt: null });
    });

    it("keeps the proof-confirmed intake lineage when a later, separate ordinary run logs the confirmed account in", async () => {
      // Observed on the full service stack (existing-account harness, namespace elk2b035fde): the separate placement
      // project's ordinary CLEAN_LOGIN re-confirmed the proof-confirmed intake row and relabeled it as the placement run's
      // (confirmedAt, runId, intentId, mutationIntentId, writerId), erasing the trusted intake mapping the proof kept.
      const chain = await proofChain({ intake: true });
      const { loginWork, loginIntentId } = await chain.observeAndAdmitLogin();
      expect(await chain.settleCleanLogin(loginWork, loginIntentId)).toMatchObject({ state: "SETTLED", result: { kind: "ACCOUNT_PROVEN" } });
      const confirmed = await credentialRow(chain.credential.id);
      expect(confirmed).toMatchObject({ status: "confirmed", writerId: "platform-account-proof-intake", runId: null, intentId: null, mutationIntentId: null });
      const later = await chain.ordinaryRun();
      expect(later.policy).toMatchObject({ executionScope: "FULL_FLOW", maxRegistrationSubmissions: 0,
        existingAccountsByDomain: { [chain.site.domain]: { credentialId: chain.credential.id } } });
      const second = await later.observeAndAdmitLogin();
      expect(await later.settleCleanLogin(second.loginWork, second.loginIntentId)).toMatchObject({ state: "PROCESSING" });
      const after = await credentialRow(chain.credential.id);
      const keep = ({ lastAttemptAt: _l, updatedAt: _u, ...rest }: typeof confirmed) => rest;
      expect(keep(after)).toEqual(keep(confirmed));
      expect(after.lastAttemptAt!.getTime()).toBeGreaterThanOrEqual(confirmed.lastAttemptAt!.getTime());
      // The later run's login is recorded by its own PlatformAccount, bound to its own LOGIN_SUBMIT; no registration.
      expect(await prisma.platformAccount.findMany({ where: { runId: later.runId } })).toEqual([expect.objectContaining({
        siteAccountCredentialId: chain.credential.id, cleanLoginPassed: true, mutationIntentId: second.loginIntentId })]);
      expect(await prisma.placementMutationIntent.count({ where: { runId: later.runId, operation: "REGISTRATION_SUBMIT" } })).toBe(0);
    });

    it("keeps an earlier run's proof-confirmed account lineage (runId set) when a later ordinary run logs it in", async () => {
      // The non-intake subject keeps its ORIGINAL run's lineage when the proof confirms it; a later ordinary run is another run.
      const chain = await proofChain();
      const { loginWork, loginIntentId } = await chain.observeAndAdmitLogin();
      await chain.settleCleanLogin(loginWork, loginIntentId);
      const confirmed = await credentialRow(chain.credential.id);
      expect(confirmed).toMatchObject({ status: "confirmed", runId: chain.episode.platformRunId, mutationIntentId: chain.episode.intent.id });
      const later = await chain.ordinaryRun();
      expect(later.runId).not.toBe(chain.episode.platformRunId);
      const second = await later.observeAndAdmitLogin();
      await later.settleCleanLogin(second.loginWork, second.loginIntentId);
      const keep = ({ lastAttemptAt: _l, updatedAt: _u, ...rest }: typeof confirmed) => rest;
      expect(keep(await credentialRow(chain.credential.id))).toEqual(keep(confirmed));
    });

    it("refuses to start the proof canary while a sibling account may exist on the site (no conveyor is created)", async () => {
      await expect(proofChain({ beforeStart: async (site) => { await siblingCredential(site, { status: "submitted", confirmed: false, submitted: true }); } }))
        .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:LOGIN_PROOF_ACCOUNT_AMBIGUOUS");
    });
  });

  // ---- fixture ------------------------------------------------------------------------------------------------------

  async function createSite(): Promise<SiteRow> {
    const suffix = randomUUID();
    const domain = `${suffix}.r1425-proof.test`;
    return prisma.site.create({ data: { domain, url: `https://${domain}`, automationAllowed: true, requiresProxy: false, status: "active", publicLinkClass: "strict_dofollow",
      permissionEvidence: { create: { evidenceType: "synthetic", evidenceReference: `fixture:${suffix}`, registrySource: "isolated-postgres-test", registryDigest: randomUUID(), registryRow: 1, scope: ["automation:execute", "content:publish"] } } } });
  }

  async function createProject() {
    const suffix = randomUUID();
    const project = await prisma.project.create({ data: { number: `r1425-${suffix}`, targetUrl: "https://target.r1425-proof.test", requiredLinks: 1, maxBudgetUsd: 20,
      targetLinks: { create: [{ position: 0, url: "https://target.r1425-proof.test/0", linkFormat: "plain_url" as const }] } }, include: { targetLinks: true } });
    ownedProjects.push(project.id);
    return project;
  }

  async function mailbox() {
    const suffix = randomUUID();
    return prisma.emailAccount.create({ data: { email: `r1425-${suffix}@mailbox.r1425-proof.test`, provider: "synthetic", status: "used", secretRef: `synthetic-mailbox-ref:${suffix}` } });
  }

  async function loginEvidence(site: SiteRow) {
    await prisma.loginEntrypointEvidence.create({ data: { siteId: site.id, kind: "LOGIN_ENTRYPOINT_LINK", sourceUrl: site.url, targetUrl: `https://${site.domain}/login`,
      normalizedHost: site.domain, normalizedPath: "/login", evidenceHash: digest({ site: site.id, kind: "login" }), extractionVersion: "synthetic" } });
  }

  /**
   * A finished registration episode of another (stopped) run on `site`: its project run, conveyor, platform run,
   * terminal attempt and its mutation intent in `status` (REGISTRATION_SUBMIT unless overridden).
   */
  async function registrationEpisode(site: SiteRow, status: RegistrationIntentStatus, options: { operation?: "REGISTRATION_SUBMIT" | "LOGIN_SUBMIT"; reconciliationCode?: string } = {}) {
    const suffix = randomUUID();
    const hex = (kind: string) => createHash("sha256").update(`${suffix}:${kind}`).digest("hex");
    const user = await prisma.user.create({ data: { email: `r1425-op-${suffix}@operator.r1425-proof.test`, passwordHash: `fixture:${suffix}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `r1425-original-${suffix}`, targetUrl: "https://target.r1425-proof.test", requiredLinks: 1, status: "stopped" } as never });
    ownedProjects.push(project.id);
    const projectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "stopped", executionOwner: "vnext", executionAdmittedAt: new Date(Date.now() - 86_400_000) } as never });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.r1425-proof.test/original" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
    const conveyor = await prisma.placementConveyor.create({ data: {
      idempotencyKey: `r1425-original-${suffix}`, intakeBatchId: intake.id, targetLinkId: target.id, createdByUserId: user.id, projectRunId: projectRun.id, projectRunSlot: 0,
      inputDomains: [site.domain], policy: { schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "LIVE" }, status: "STOPPED",
    } as never });
    const platformRun = await prisma.platformRun.create({ data: { id: `r1425-original-run-${suffix}`, idempotencyKey: `r1425-original-run-${suffix}`, siteId: site.id, finishedAt: new Date(Date.now() - 3_600_000) } as never });
    const attempt = await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: conveyor.id, siteId: site.id, domain: site.domain, inputIndex: 0, attemptNumber: 1, route: "KNOWN", status: "TERMINAL", stage: "EXECUTION",
      leaseGeneration: 1, startedAt: new Date(Date.now() - 86_400_000), finishedAt: new Date(Date.now() - 3_600_000), platformRunId: platformRun.id,
      registrationSubmits: 1, blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
    } as never });
    const fulfillmentRef = `r1425-original-fulfillment:${suffix}`;
    const dispatched = status !== "PREPARED" && status !== "CANCELLED";
    const reconciled = ["SETTLED", "CANCELLED", "VERIFIED", "QUARANTINED"].includes(status);
    const operation = options.operation ?? "REGISTRATION_SUBMIT";
    const intent = await prisma.placementMutationIntent.create({ data: {
      idempotencyKey: `r1425-original-${operation}-${suffix}`, runId: platformRun.id, conveyorAttemptId: attempt.id, siteId: site.id,
      mutationGeneration: 1, leaseGeneration: 1, leaseOwner: `r1425-lease-owner-${suffix}`, mutationClass: operation, operation,
      logicalMutationOrdinal: 1, fulfillmentRef, observationId: `r1425-obs-${suffix}`, currentEvidenceHash: hex("evidence"),
      subjectRef: "sps-action:original", writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext", status,
      ...(dispatched ? { dispatchedAt: new Date(Date.now() - 86_000_000), dispatchReceiptRef: `dispatch:${hex("dispatch")}` } : {}),
      ...(reconciled ? { reconciledAt: new Date(Date.now() - 80_000_000), reconciliationCode: options.reconciliationCode ?? (status === "CANCELLED" ? "MUTATION_NOT_DISPATCHED" : "INDETERMINATE") } : {}),
    } as never });
    if (reconciled) await prisma.placementMutationIntent.update({ where: { id: intent.id }, data: {
      settlementReceiptRef: `reconcile:${createHash("sha256").update(`${intent.id}:${options.reconciliationCode ?? 'INDETERMINATE'}`).digest('hex')}` } });
    return { intent, platformRunId: platformRun.id, fulfillmentRef, suffix, hex };
  }

  /** A sibling credential on `site` in the given lifecycle shape (timestamps set or null). */
  async function siblingCredential(site: SiteRow, shape: { status: "allocated" | "submitted" | "confirmed" | "invalid"; confirmed: boolean; submitted: boolean }) {
    const account = await mailbox();
    return prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: account.id, status: shape.status,
      firstSubmittedAt: shape.submitted ? new Date(Date.now() - 86_400_000) : null, confirmedAt: shape.confirmed ? new Date(Date.now() - 80_000_000) : null,
      secretRef: `synthetic-account-ref:${randomUUID()}` } });
  }

  /**
   * The proof subject: ONE registration-provisioned browser credential of the original run, actually submitted
   * (firstSubmittedAt) and never confirmed, whose own REGISTRATION_SUBMIT settled INDETERMINATE on the same site.
   */
  async function subject(options: {
    site?: SiteRow;
    ownIntent?: boolean;
    ownIntentStatus?: RegistrationIntentStatus;
    ownIntentOperation?: "REGISTRATION_SUBMIT" | "LOGIN_SUBMIT";
    mutationIntentId?: string;
  } = {}) {
    const site = options.site ?? await createSite();
    const project = await createProject();
    const episode = await registrationEpisode(site, options.ownIntentStatus ?? "SETTLED", { operation: options.ownIntentOperation, reconciliationCode: "INDETERMINATE" });
    const account = await mailbox();
    const credential = await prisma.siteAccountCredential.create({ data: {
      siteId: site.id, emailAccountId: account.id, status: "submitted", firstSubmittedAt: new Date(Date.now() - 86_000_000), confirmedAt: null,
      lastAttemptAt: new Date(Date.now() - 86_000_000),
      secretRef: `registration_provisioning_${episode.hex("secret").slice(0, 24)}`, writerId: "platform-mutation-admission", sourceLane: "VNEXT",
      runId: episode.platformRunId, intentId: episode.fulfillmentRef, cohortId: `r1425-cohort-${episode.suffix}`, policyVersion: "autonomous-vnext",
      mutationIntentId: options.mutationIntentId ?? (options.ownIntent === false ? null : episode.intent.id),
      registrationPlanHash: episode.hex("plan"), registrationAuthorityPlanHash: episode.hex("authority"), registrationBindingHash: episode.hex("binding"),
      registrationOwnerIdentity: `r1425-owner-${episode.hex("owner").slice(0, 24)}`, registrationLeaseId: `r1425-lease-${episode.suffix}`, registrationReceiptId: `r1425-receipt-${episode.suffix}`,
    } });
    const targetLinkId = project.targetLinks[0]!.id;
    const input = (overrides: Partial<PreflightInput> = {}): PreflightInput => ({
      siteId: site.id, domain: site.domain, targetLinkId, budgetMaxUsd: .26, allowSubmittedLoginRecovery: false, submittedLoginProof: true,
      account: {
        credentialId: credential.id, credentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginEntrypoint: `https://${site.domain}/login`, loginIdentifierRef: "EMAIL",
        placementHint: { historicalEvidenceRef: digest({ site: site.id, kind: "login" }), accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true },
      } as PreflightInput["account"],
      ...overrides,
    });
    return { site, project, targetLinkId, episode, credential, input };
  }

  async function credentialRow(id: string) {
    return prisma.siteAccountCredential.findUniqueOrThrow({ where: { id } });
  }

  async function capabilitySite(siteId: string) {
    return prisma.site.findUniqueOrThrow({ where: { id: siteId }, include: PROJECT_ACCOUNT_CAPABILITY_INCLUDE });
  }

  async function seedApprovedAdapter(domain: string) {
    const suffix = randomUUID();
    const contract = adapterContract(domain);
    expect(parseVNextSemanticAdapter(contract)).not.toBeNull();
    const adapter = await prisma.adapter.create({ data: { id: `r1425-adapter-${suffix}`, type: "exact", status: "production" } as never });
    const version = await prisma.adapterVersion.create({ data: { id: `r1425-adapter-version-${suffix}`, adapterId: adapter.id, version: 1, contract: contract as never, fingerprint: { contractHash: contract.contractHash } } });
    await prisma.adapterPlatformBinding.create({ data: { domain, adapterId: adapter.id, adapterVersionId: version.id, confidence: 1 } });
    await prisma.vNextAdapterApproval.create({ data: { adapterVersionId: version.id, domain, contractHash: contract.contractHash,
      candidateRef: contract.candidateRef as string, publicEvidenceId: contract.publicEvidenceId as string, reason: "Synthetic approved adapter for the isolated Root1425 login-proof test" } });
    return version.id;
  }

  /**
   * The real chain up to the conveyor's first work: the subject (with login evidence and an approved exact adapter),
   * ProjectsService.start with the EXISTING_ACCOUNT_LOGIN_PROOF canary bound by accountRef, then processNext.
   */
  async function intakeDestinationFixture() {
    const site=await createSite();const project=await createProject();const account=await mailbox();
    const user=await prisma.user.create({data:{email:`proof-intake-${randomUUID()}@synthetic.test`,passwordHash:'synthetic-only',role:'operator'}});
    const id=`proof-intake-c-${randomUUID()}`;
    return {site,project,targetLinkId:project.targetLinks[0]!.id, actorId:user.id,
      credential:{id,emailAccountId:account.id,registrationPlanHash:'a'.repeat(64),registrationBindingHash:'b'.repeat(64),registrationOwnerIdentity:'source-owner',registrationLeaseId:'source-lease',registrationReceiptId:'source-receipt',runId:'source-run',intentId:'source-fulfillment',mutationIntentId:'source-registration',firstSubmittedAt:new Date(Date.now()-86400000)}};
  }
  async function unrelatedOwnRunLogin(chain:any,status:"PREPARED"|"DISPATCHED") {
    const id=`proof-foreign-login-${randomUUID()}`;const fulfillmentRef=`other-fulfillment:${randomUUID()}`;
    return prisma.placementMutationIntent.create({data:{id,idempotencyKey:`mutation:${createHash('sha256').update(`${fulfillmentRef}:LOGIN_SUBMIT:1`).digest('hex')}`,
      runId:chain.run.id,conveyorAttemptId:chain.attempt.id,siteId:chain.site.id,mutationGeneration:99,leaseGeneration:chain.attempt.leaseGeneration,leaseOwner:chain.attempt.leaseOwner!,
      mutationClass:"LOGIN_SUBMIT",operation:"LOGIN_SUBMIT",logicalMutationOrdinal:1,fulfillmentRef,observationId:"other-observation",currentEvidenceHash:'a'.repeat(64),
      writerId:"platform-mutation-admission",sourceLane:"VNEXT",policyVersion:"autonomous-vnext",status,
      ...(status==="DISPATCHED"?{dispatchedAt:new Date(),dispatchReceiptRef:`dispatch:${createHash('sha256').update(id).digest('hex')}`}:{})}});
  }
  let currentAuthority: any;
  async function configureAuthority(f: any, adapterVersionId: string) {
    const dir = await mkdtemp(join(tmpdir(), "veriflow-proof-synthetic-")); privateFixtures.push(dir);
    const mailbox = await prisma.emailAccount.findUniqueOrThrow({ where: { id: f.credential.emailAccountId } });
    const a = { schema: "submitted-account-proof-authority/v1", domain: f.site.domain,
      notBefore: new Date(Date.now()-60000).toISOString(), expiresAt: new Date(Date.now()+3600000).toISOString(),
      source: { namespace: "synthetic-destination", credentialId: f.credential.id, siteId: f.site.id, mailboxId: mailbox.id,
        credentialStatus: "submitted", confirmedAt: null, operation: "REGISTRATION_SUBMIT", status: "SETTLED", outcome: "INDETERMINATE", attemptStatus: "TERMINAL",
        runId: f.credential.runId, fulfillmentRef: f.credential.intentId, mutationIntentId: f.credential.mutationIntentId, firstSubmittedAt: f.credential.firstSubmittedAt.toISOString(),
        settlementReceiptRef: `reconcile:${createHash('sha256').update(`${f.credential.mutationIntentId}:INDETERMINATE`).digest('hex')}`,
        provisioningRecord: { kind: "registration_provisioning_password", domain: f.site.domain, siteId: f.site.id, emailAccountId: mailbox.id,
          registrationPlanHash: f.credential.registrationPlanHash, bindingHash: f.credential.registrationBindingHash,
          ownerIdentity: f.credential.registrationOwnerIdentity, leaseId: f.credential.registrationLeaseId, receiptId: f.credential.registrationReceiptId, loginIdentifier: "syntheticuser", password: "Synthetic!Password-42" } },
      destination: { secretDirectory: join(dir, "private"), namespace: "synthetic-destination", siteId: f.site.id, credentialId: f.credential.id, mailboxId: mailbox.id, projectId: f.project.id, actorId: "synthetic-operator" },
      identity: { email: mailbox.email, loginIdentifier: "syntheticuser" },
      oracle: { schema: "authenticated-subject-json/v1", adapterVersionId, origin: `https://${f.site.domain}`, path: "/authenticated-subject" } };
    a.identity.loginIdentifier = a.source.provisioningRecord.loginIdentifier = registrationFieldProvisioningIdentifier(a.source.provisioningRecord.registrationPlanHash, a.source.provisioningRecord.ownerIdentity);
    const raw = JSON.stringify(a); const file = join(dir, "authority.json"); await writeFile(file, raw, { mode: 0o600 });
    process.env.ACCOUNT_PROOF_AUTHORITY_FILE=file; process.env.ACCOUNT_PROOF_AUTHORITY_SHA256=createHash('sha256').update(raw).digest('hex');
    process.env.ACCOUNT_PROOF_NAMESPACE=a.destination.namespace; process.env.SECRETS_DIR=join(dir, 'private');
    currentAuthority = await readAccountProofAuthority();
  }
  async function proofChain(hooks: { intake?: boolean; beforeStart?: (site: SiteRow) => Promise<void>; beforeProcess?: (site: SiteRow) => Promise<void>; beforeCanonicalAdmit?: (chain: any) => Promise<unknown> } = {}) {
    const f: any = hooks.intake ? await intakeDestinationFixture() : await subject();
    await loginEvidence(f.site);
    const adapterVersionId = await seedApprovedAdapter(f.site.domain);
    await configureAuthority(f, adapterVersionId);
    if (hooks.intake) {
      const a = currentAuthority; a.source.namespace = "synthetic-source"; a.source.credentialId = "source-credential"; a.source.siteId = "source-site"; a.source.mailboxId = "source-mailbox";
      a.source.provisioningRecord.siteId="source-site"; a.source.provisioningRecord.emailAccountId="source-mailbox";
      a.destination.actorId = f.actorId;
      const raw=JSON.stringify(a); await writeFile(process.env.ACCOUNT_PROOF_AUTHORITY_FILE!,raw,{mode:0o600}); process.env.ACCOUNT_PROOF_AUTHORITY_SHA256=createHash('sha256').update(raw).digest('hex');
      currentAuthority=await readAccountProofAuthority();
      await intakeSubmittedAccountProof(prisma, f.project.id, f.actorId);
      f.credential = await prisma.siteAccountCredential.findUniqueOrThrow({where:{id:f.credential.id}});
    }
    const config = new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
      VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true" });
    const flags = new PlatformFlagsService(config);
    const resolver = new AdapterResolverService(prisma as never, flags, config);
    const runtime = { inspect: async () => ({ ready: true, blockers: [] as string[] }), inspectExactAuthority: async () => ({ ready: true, blockers: [] as string[] }) };
    const queue = { addFulfillmentWorkJob: async () => undefined, addPlacementConveyorJob: async () => undefined };
    const runs = new PlatformRunService(prisma as never, flags);
    const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date(), config);
    const conveyors = new PlatformConveyorService(repository, runs, queue as never, flags, resolver, fulfillment, runtime as never, config);
    const journeys = new DomainJourneyService(prisma as never, resolver, {} as never, conveyors, config);
    const projects = new ProjectsService(prisma as never, new AuditService(prisma as never, { markWritten() {} } as never), {} as never,
      { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver, config, journeys, runtime as never);
    await hooks.beforeStart?.(f.site);
    await projects.start(f.project.id, undefined, { canary: {
      authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF", accountRef: projectAccountRef(f.credential.id), domain: f.site.domain, adapterVersionId, targetLinkId: f.targetLinkId,
    } });
    const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: f.targetLinkId }, include: { attempts: true } });
    if (conveyor.attempts.length !== 1) throw new Error(`fixture expected one conveyor attempt, found ${conveyor.attempts.length}`);
    await hooks.beforeProcess?.(f.site);
    const processed = await conveyors.processNext(conveyor.id, conveyor.attempts[0]!.id);
    const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: conveyor.attempts[0]!.id } });
    const run = attempt.platformRunId ? await prisma.platformRun.findUniqueOrThrow({ where: { id: attempt.platformRunId } }) : null;
    const canonicalAdmission = new PrismaMutationAdmission(prisma as never, config, flags);
    const realAdmit = canonicalAdmission.admit.bind(canonicalAdmission);
    if (hooks.beforeCanonicalAdmit) canonicalAdmission.admit = async (input, options) => {
      await hooks.beforeCanonicalAdmit!({ ...f, run, attempt });
      return realAdmit(input, options);
    };
    const authority = new PlatformFulfillmentMutationAuthority(prisma as never, config, canonicalAdmission);
    const workerId = "r1425-proof-worker";

    function requireRun() {
      if (!run) throw new Error(`fixture conveyor attempt has no run: ${JSON.stringify(processed)}`);
      return run;
    }
    async function claimNext(kind: string) {
      const request = await prisma.platformRunEvent.findFirst({ where: { runId: requireRun().id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" } });
      const work = (request?.payload as { work?: { kind?: string; ref?: string; generation?: number } } | undefined)?.work;
      if (!request || work?.kind !== kind || !work.ref) throw new Error(`fixture expected next work ${kind}, found ${work?.kind ?? "none"}`);
      const claimed = await fulfillment.claim(work.ref, workerId);
      return { workRef: work.ref, generation: work.generation!, claimed };
    }
    async function settle(work: { workRef: string; generation: number }, fact: Record<string, unknown>) {
      const now = new Date().toISOString();
      const receipt = { schemaVersion: "fulfillment-worker-receipt/v1", workRef: work.workRef, generation: work.generation, startedAt: now, finishedAt: now, fact } as unknown as FulfillmentWorkerReceipt;
      return fulfillment.settle(work.workRef, workerId, receipt);
    }
    /** Observation of the bound existing account, then the CLEAN_LOGIN claim and its admitted LOGIN_SUBMIT (PREPARED). */
    async function observeAndAdmitLogin(beforeAdmit?: () => Promise<unknown>) {
      const observe = await claimNext("OBSERVE_CURRENT_STATE");
      const observed = await settle(observe, { kind: "OBSERVATION_COMPLETED", pageState: observationState(f.site), accountRoute: "EXISTING_ACCOUNT",
        registrationPrefillReady: false, existingCredentialRef: f.credential.id });
      expect(observed).toMatchObject({ state: "PROCESSING", milestone: "OBSERVED" });
      const loginWork = await claimNext("CLEAN_LOGIN");
      await beforeAdmit?.();
      const admitted = await authority.admit({ workRef: loginWork.workRef, workerId, selectedActionId: "submit-login", pageState: loginFormState(f.site) });
      expect(admitted).toMatchObject({ operation: "LOGIN_SUBMIT", mutationIntentRef: expect.any(String) });
      return { loginWork, loginIntentId: admitted.mutationIntentRef };
    }
    async function settleCleanLogin(work: { workRef: string; generation: number }, loginIntentId: string) {
      const proof = (work as any).claimed.execution.accountProof;
      // Browser HTTPResponse seam only; real HTTP discrimination is separately
      // covered by worker account-login-proof.test. This calls the actual shared
      // producer, then real admission/settlement/CAS against PostgreSQL.
      let authenticated = false;
      const url = `${proof.origin}${proof.path}`;
      const page = { url: () => url, goto: async () => {
        const body = Buffer.from(JSON.stringify({ authenticated, subject: authenticated ? proof.subject : null }));
        return { url: () => url, status: () => authenticated ? 200 : 401, request: () => ({ redirectedFrom: () => null }), fromServiceWorker: () => false,
          allHeaders: async () => ({ 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': String(body.length) }), body: async () => body };
      } };
      expect(await observeAccountProofResource(page, proof, false, Date.now()+3000)).toBe(true);
      authenticated = true; expect(await observeAccountProofResource(page, proof, true, Date.now()+3000)).toBe(true);
      const produced = accountLoginProofReference(proof, loginIntentId);
      expect(produced).toBe(expectedAccountProofRef(proof, loginIntentId));
      return settle(work, { kind: "CLEAN_LOGIN_COMPLETED", pageState: cleanLoginState(f.site), accountProofRef: produced, credentialRef: f.credential.id,
        authStateRef: "fulfillment_auth_r1425_proof", mutationIntentRef: loginIntentId, freshContextGeneration: 3 });
    }
    /** The login was clicked but its outcome is unknown: the worker reports an uncertain LOGIN_SUBMIT dispatch. */
    function settleUncertainLogin(work: { workRef: string; generation: number }, loginIntentId: string) {
      return settle(work, { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: loginFormState(f.site), mutationIntentRef: loginIntentId,
        credentialRef: null, mailboxLeaseRef: null, authStateRef: "fulfillment_auth_r1425_proof", publicUrl: null });
    }
    /** The read-only reconciliation finds the account logged in (EFFECT_EXISTS) in a fresh context. */
    async function reconcileLogin(beforeSettle?: () => Promise<void>) {
      const reconcile = await claimNext("RECONCILE");
      await beforeSettle?.();
      return settle(reconcile, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_EXISTS", pageState: cleanLoginState(f.site), publicUrl: null });
    }
    /** A separate, ordinary APPROVED_ADAPTER project run of the (by then confirmed) bound account: observe and clean login. */
    async function ordinaryRun() {
      const project = await createProject();
      const targetLinkId = project.targetLinks[0]!.id;
      await projects.start(project.id, undefined, { canary: { authorityKind: "APPROVED_ADAPTER", domain: f.site.domain, adapterVersionId, targetLinkId,
        maxRegistrationSubmissions: 0, maxPlacementMutations: 1 } });
      const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId }, include: { attempts: true } });
      const processed = await conveyors.processNext(conveyor.id, conveyor.attempts[0]!.id);
      const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: conveyor.attempts[0]!.id } });
      if (!attempt.platformRunId) throw new Error(`fixture ordinary attempt has no run: ${JSON.stringify(processed)}`);
      const runId = attempt.platformRunId;
      const claim = async (kind: string) => {
        const request = await prisma.platformRunEvent.findFirst({ where: { runId, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" } });
        const work = (request?.payload as { work?: { kind?: string; ref?: string; generation?: number } } | undefined)?.work;
        if (!request || work?.kind !== kind || !work.ref) throw new Error(`fixture expected next ordinary work ${kind}, found ${work?.kind ?? "none"}`);
        return { workRef: work.ref, generation: work.generation!, claimed: await fulfillment.claim(work.ref, workerId) };
      };
      return { runId, policy: conveyor.policy as Record<string, unknown>,
        async observeAndAdmitLogin() {
          const observe = await claim("OBSERVE_CURRENT_STATE");
          await settle(observe, { kind: "OBSERVATION_COMPLETED", pageState: observationState(f.site), accountRoute: "EXISTING_ACCOUNT",
            registrationPrefillReady: false, existingCredentialRef: f.credential.id });
          const loginWork = await claim("CLEAN_LOGIN");
          const admitted = await authority.admit({ workRef: loginWork.workRef, workerId, selectedActionId: "submit-login", pageState: loginFormState(f.site) });
          return { loginWork, loginIntentId: admitted.mutationIntentRef };
        },
        settleCleanLogin(work: { workRef: string; generation: number }, loginIntentId: string) {
          return settle(work, { kind: "CLEAN_LOGIN_COMPLETED", pageState: cleanLoginState(f.site), accountProofRef: `account-proof:${"c".repeat(64)}`,
            credentialRef: f.credential.id, authStateRef: "fulfillment_auth_r1425_later", mutationIntentRef: loginIntentId, freshContextGeneration: 3 });
        },
      };
    }
    async function requestedWorkKinds() {
      const requests = await prisma.platformRunEvent.findMany({ where: { runId: requireRun().id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "asc" } });
      return requests.map((request) => (request.payload as { work?: { kind?: string } }).work?.kind);
    }
    return { ...f, adapterVersionId, conveyor, policy: conveyor.policy as Record<string, unknown>, processed, attempt, run: run!, claimNext, observeAndAdmitLogin, settleCleanLogin, settleUncertainLogin, reconcileLogin, requestedWorkKinds, ordinaryRun };
  }
});

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }

function structuredState(site: SiteRow, body: Partial<Omit<StructuredPageState, "hashes">> & Pick<StructuredPageState, "stage" | "session">): StructuredPageState {
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `r1425-${body.stage.toLowerCase()}-${randomUUID()}`,
    capturedAt: new Date().toISOString(),
    site: { siteId: site.id, canonicalHost: site.domain, location: { scheme: "https", origin: `https://${site.domain}`, path: "/login", pathClass: "LOGIN", queryKeys: [] } },
    page: { kind: "LOGIN", frameworkHints: [], dialogs: [] },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "NONE", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [EVIDENCE],
    ...body,
  };
  return { ...base, hashes: computeStructuredPageStateHashes(base, null) };
}

/** The proof's first observation: the site's login page, anonymously, context generation 1. */
function observationState(site: SiteRow) {
  return structuredState(site, { stage: "OBSERVING", session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" } });
}

function loginControl(controlId: string, semanticRole: "EMAIL" | "PASSWORD" | "UNKNOWN", surfaceId: string): StructuredPageState["controls"][number] {
  const button = semanticRole === "UNKNOWN";
  return {
    controlId, surfaceId, kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: null,
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole, labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`,
    required: !button, disabled: false, completion: button ? "UNKNOWN" : "PRESENT", capabilities: button ? ["CLICK"] : ["FILL"], validation: [],
  };
}

/** The login form the worker restates before the LOGIN_SUBMIT: e-mail, password and a "Log in" submit (generation 2). */
function loginFormState(site: SiteRow) {
  const surfaceId = "login-form";
  return structuredState(site, {
    stage: "LOGGING_IN",
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [{
      surfaceId, role: "LOGIN", formFingerprint: `sha256:${"c".repeat(64)}`, method: "POST", actionPath: "/login", active: true, blockers: [],
      readiness: { required: 2, satisfied: 2, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE.ref] },
    }],
    controls: [loginControl("email-control", "EMAIL", surfaceId), loginControl("password-control", "PASSWORD", surfaceId), loginControl("submit-control", "UNKNOWN", surfaceId)],
    actions: [
      { actionId: "fill-email", tool: "FILL", controlId: "email-control", navigationRef: null, navigation: null, valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "fill-password", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "submit-login", tool: "CLICK", controlId: "submit-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:LOGIN", derivedIntent: "LOGIN_SUBMIT", evidenceRefs: [EVIDENCE.ref] },
    ],
    progress: { businessCheckpoint: "LOGIN_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
  });
}

/** The worker's post-login observation in a fresh context (generation 3): an authenticated, clean-login-verified page. */
function cleanLoginState(site: SiteRow) {
  return structuredState(site, {
    stage: "LOGGING_IN",
    site: { siteId: site.id, canonicalHost: site.domain, location: { scheme: "https", origin: `https://${site.domain}`, path: "/account", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    page: { kind: "PROFILE", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED", emailVerification: "NOT_REQUIRED" },
    progress: { businessCheckpoint: "ACCOUNT_PROVEN", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
  });
}

/** A compiled ACCOUNT_REQUIRED semantic-browser adapter with register and login entrypoints; its LOGIN action families
 * are the ones loginFormState reports. */
function adapterContract(domain: string) {
  const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
  const body: Record<string, unknown> = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: domain, accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef: "adapter-candidate:r1425-fixture", publicEvidenceId: "public-evidence:r1425-fixture",
    entrypoints: { register: `https://${domain}/register`, login: `https://${domain}/login`, placement: `https://${domain}/settings/profile` },
    routes: {
      REGISTRATION: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
      LOGIN: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
      PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE"), action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT")],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}` } as Record<string, unknown> & { contractHash: string };
}
