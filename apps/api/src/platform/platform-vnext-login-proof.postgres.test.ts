import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { projectAccountRef } from "../projects/project-account-capability";
import { ProjectsService } from "../projects/projects.service";
import { readAccountProofAuthority } from "./platform-account-proof-authority";
import { PlatformConveyorRepository, PlatformConveyorService } from "./platform-conveyor.service";
import { DomainJourneyService } from "./platform-domain-journey.service";
import { PlatformFlagsService } from "./platform-flags";
import { PlatformFulfillmentPlanningService } from "./platform-fulfillment-planning.service";
import { PrismaMutationAdmission } from "./platform-mutation-admission";
import { PlatformFulfillmentMutationAuthority, PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { registrationFieldProvisioningIdentifier } from "./platform-registration-field-value-provisioning.service";
import { AdapterResolverService } from "./platform-resolver";
import { PlatformRunService } from "./platform-run.service";
import { PlatformVNextAdapterRegistryService } from "./platform-vnext-adapter-registry.service";
import { VNEXT_LOGIN_PROOF_APPROVAL_STAGE, VNEXT_LOGIN_PROOF_ROUTE_REASON, parseVNextLoginProofAdapter } from "./platform-vnext-login-proof-adapter";
import { parseVNextSemanticAdapter } from "./platform-vnext-semantic-adapter";

/**
 * Root1780 FG-PRODUCER1780 composition on a disposable, fully migrated PostgreSQL (the existing offline pg lane, the
 * same CANONICAL_CONSISTENCY_TEST_DATABASE_URL gate as platform-account-proof.postgres.test.ts; skipped without it).
 *
 * The REAL producers and boundaries, in order, on real rows and real transactions:
 *   platform HTTP AnonymousSiteEnrichment row (the platform's own observation record; synthetic *.test origin)
 *   -> G2 PlatformVNextAdapterRegistryService.recordLoginProofEntrypoint (pre-start, exact bound SUBMITTED subject)
 *   -> G1 PlatformVNextAdapterRegistryService.approveLoginProof (closed LOGIN_PROOF_ONLY contract + one-shot approval)
 *   -> ordinary FULL_FLOW / registry / resolver purposes refuse it
 *   -> ProjectsService.start(EXISTING_ACCOUNT_LOGIN_PROOF) -> PlatformConveyorService.processNext
 *      (proof-only route resolution, CAS consumption, run binding)
 *   -> PrismaPlacementFulfillmentRepository claims (purpose + consumed-approval re-check, USERNAME custody)
 *   -> planning context (provider-free); mutation admission without a recorded plan refused (exact code); then the
 *      supported prepare -> DETERMINISTIC planner -> recordPlan path and one real PREPARED LOGIN_SUBMIT admission
 *      (no dispatch, settlement, proof or confirmation).
 * No approval, binding, login mutation or proof result is seeded. No browser, site, provider, mailbox or secret store is
 * contacted; the authority file is a synthetic private temp file, as in the existing proof suite.
 */
const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL?.trim() || undefined;
const suite = databaseUrl ? describe : describe.skip;

type SiteRow = { id: string; domain: string; url: string };
const EVIDENCE = { ref: `ev:${"e".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"b".repeat(64)}` as const };

suite("Root1780 LOGIN_PROOF_ONLY producer composition on PostgreSQL", { timeout: 90_000 }, () => {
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

  it("composes G2 -> G1 -> proof admission -> one-shot consumption -> run binding, purpose-only, without confirmation", async () => {
    const f = await subject();
    const services = wire();
    const actor = { sub: f.operator.id, email: f.operator.email, role: "operator" as const };
    const accountRef = projectAccountRef(f.credential.id);
    const originalIntentBefore = await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: f.episode.intent.id } });
    const credentialBefore = await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: f.credential.id } });

    // Before G2 the proof capability is blocked on the missing entrypoint (the circular preflight this producer breaks).
    const preG2Project = await createProject();
    await expect(services.projects.start(preG2Project.id, undefined, { canary: { authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF", accountRef, domain: f.site.domain,
      adapterVersionId: "not-yet-approved", targetLinkId: preG2Project.targetLinks[0]!.id } })).rejects.toThrow(/LOGIN_PROOF_LOGIN_ENTRYPOINT_REQUIRED/u);

    // ---- G2: platform HTTP enrichment -> login-form entrypoint of the exact bound SUBMITTED subject.
    const evidence = await services.registry.recordLoginProofEntrypoint(f.site.id, accountRef, actor);
    expect(evidence).toMatchObject({ kind: "LOGIN_FORM_ENTRYPOINT", targetUrl: `https://${f.site.domain}/welcome`, loginIdentifierRef: "USERNAME" });

    // ---- G1: one LOGIN_PROOF_ONLY approval compiled from that evidence.
    const approved = await services.registry.approveLoginProof(f.site.id, { accountRef, loginEvidenceId: evidence.evidenceId, loginIdentifierRef: "USERNAME",
      reason: "Root1780 synthetic composition control" }, actor);
    expect(approved).toMatchObject({ purpose: "LOGIN_PROOF_ONLY", status: "APPROVED_NOT_STARTED", loginIdentifierRef: "USERNAME" });
    const version = await prisma.adapterVersion.findUniqueOrThrow({ where: { id: approved.adapterVersionId }, include: { adapter: true, bindings: true, vnextApproval: true } });
    expect(parseVNextLoginProofAdapter(version.contract)).not.toBeNull();
    expect(parseVNextSemanticAdapter(version.contract)).toBeNull();
    expect(version.adapter).toMatchObject({ type: "exact", status: "candidate", sourceLane: "VNEXT" });
    expect(version.bindings).toEqual([]);
    expect(version.vnextApproval).toBeNull();
    expect(await prisma.adapterPlatformBinding.count({ where: { domain: f.site.domain } })).toBe(0);
    // Approval is not confirmation.
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: f.credential.id } })).toEqual(credentialBefore);

    // ---- Purpose: ordinary resolution, ordinary registry approval and an ordinary FULL_FLOW start cannot use it.
    await expect(services.resolver.resolveConveyorRoute({ domain: f.site.domain, siteId: f.site.id, entityId: f.targetLinkId, automationAllowed: true, humanGates: [],
      existingAccountReady: true, existingCredentialAccessKind: "SEMANTIC_BROWSER_LOGIN" })).resolves.toMatchObject({ route: "UNKNOWN" });
    await expect(services.registry.approve(approved.adapterVersionId, "Try the ordinary approval path", actor)).rejects.toThrow("VNEXT_ADAPTER_CONTRACT_INVALID");
    const ordinaryProject = await createProject();
    await expect(services.projects.start(ordinaryProject.id, undefined, { canary: { authorityKind: "APPROVED_ADAPTER", domain: f.site.domain,
      adapterVersionId: approved.adapterVersionId, targetLinkId: ordinaryProject.targetLinks[0]!.id, maxRegistrationSubmissions: 0, maxPlacementMutations: 1 } }))
      .rejects.toThrow(/CANARY_DOMAIN_NOT_ADMITTED/u);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: ordinaryProject.targetLinks[0]!.id } })).toBe(0);
    expect(await approvalRow(approved.approvalId)).toMatchObject({ status: "APPROVED_NOT_STARTED", consumedAt: null, runId: null });

    // ---- The proof start: the authority oracle binds the approved LOGIN_PROOF_ONLY adapter version.
    await configureAuthority(f, approved.adapterVersionId);
    await services.projects.start(f.project.id, undefined, { canary: { authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF", accountRef, domain: f.site.domain,
      adapterVersionId: approved.adapterVersionId, targetLinkId: f.targetLinkId } });
    const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: f.targetLinkId }, include: { attempts: true } });
    expect(conveyor.attempts).toHaveLength(1);
    const policy = conveyor.policy as Record<string, any>;
    expect(policy).toMatchObject({ executionScope: "ACCOUNT_PROOF", maxRegistrationSubmissions: 0, captchaSolves: 0, maxPlacementMutations: 0,
      routeFence: { requiredRoute: "KNOWN", requiredReasonCode: VNEXT_LOGIN_PROOF_ROUTE_REASON, adapterVersionId: approved.adapterVersionId, accountRouteKind: "EXISTING_CREDENTIAL" } });
    expect(policy.existingAccountsByDomain[f.site.domain]).toMatchObject({ credentialId: f.credential.id, loginEntrypoint: `https://${f.site.domain}/welcome`, loginIdentifierRef: "USERNAME" });

    // ---- processNext: proof-only resolution, CAS consumption, run binding.
    await services.conveyors.processNext(conveyor.id, conveyor.attempts[0]!.id);
    const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: conveyor.attempts[0]!.id } });
    expect(attempt).toMatchObject({ route: "KNOWN", adapterVersionId: approved.adapterVersionId, blockerDetail: expect.objectContaining({ routeReason: VNEXT_LOGIN_PROOF_ROUTE_REASON }) });
    expect(attempt.platformRunId).toEqual(expect.any(String));
    expect(await approvalRow(approved.approvalId)).toMatchObject({ status: "CONSUMED", consumedAt: expect.any(Date), runId: attempt.platformRunId, revokedAt: null });

    // ---- One-shot: the real CAS refuses a second consumption, and the route no longer resolves for the proof.
    await expect(repository.consumeLoginProofApproval(attempt.id, { route: "KNOWN", reasonCode: VNEXT_LOGIN_PROOF_ROUTE_REASON, adapterEligibilityClass: "EXECUTABLE",
      executorKind: "BOUNDED_ADAPTIVE_AGENT", adapterVersionId: approved.adapterVersionId, approvalId: approved.approvalId }, f.site.id, f.credential.id)).resolves.toBe(false);
    await expect(services.resolver.resolveConveyorRoute({ domain: f.site.domain, siteId: f.site.id, entityId: f.targetLinkId, automationAllowed: true, humanGates: [],
      existingAccountReady: true, existingCredentialAccessKind: "SEMANTIC_BROWSER_LOGIN", loginProofCredentialId: f.credential.id })).resolves.toMatchObject({ route: "UNKNOWN" });

    // ---- Claims under the consumed approval: observation, then CLEAN_LOGIN with the USERNAME custody binding.
    const runId = attempt.platformRunId!;
    const observe = await claimNext(prisma, services.fulfillment, runId, "OBSERVE_CURRENT_STATE");
    await settle(services.fulfillment, observe, { kind: "OBSERVATION_COMPLETED", pageState: observationState(f.site), accountRoute: "EXISTING_ACCOUNT",
      registrationPrefillReady: false, existingCredentialRef: f.credential.id });
    const login = await claimNext(prisma, services.fulfillment, runId, "CLEAN_LOGIN");
    const claimed = login.claimed as any;
    expect(claimed.execution.credential).toEqual(expect.objectContaining({ kind: "REGISTRATION_PROVISIONED_ACCOUNT", credentialId: f.credential.id,
      emailAccountId: f.credential.emailAccountId, email: null, emailSecretRef: null, loginIdentifierRef: "USERNAME",
      loginIdentifier: registrationFieldProvisioningIdentifier(f.credential.registrationPlanHash!, f.credential.registrationOwnerIdentity!) }));
    expect(claimed.execution.accountProof).toMatchObject({ origin: `https://${f.site.domain}`, subject: f.mailboxEmail });

    // ---- Provider-free planning context, and no LOGIN_SUBMIT without this work's own recorded LOGIN plan.
    const form = loginFormState(f.site);
    const planning = await services.fulfillment.planningContext(login.workRef, WORKER, form);
    expect(planning).toMatchObject({ modelPlanningAllowed: false, replayContract: null });
    await expect(services.authority.admit({ workRef: login.workRef, workerId: WORKER, selectedActionId: "submit-login", pageState: form }))
      .rejects.toThrow("VNEXT_LOGIN_PROOF_ACTION_NOT_PLANNED");
    expect(await prisma.placementMutationIntent.count({ where: { runId, operation: "LOGIN_SUBMIT" } })).toBe(0);

    // ---- Positive canonical admission: the supported prepare -> DETERMINISTIC planner -> recordPlan path, then the real
    // authority + PrismaMutationAdmission. One PREPARED LOGIN_SUBMIT intent; nothing is dispatched or settled.
    const model = vi.fn();
    const planner = new PlatformFulfillmentPlanningService({ generate: model } as never);
    const prepared = await services.fulfillment.planningAttempt(login.workRef, WORKER, form, "LOGIN");
    expect(prepared.existing).toBeNull();
    expect(prepared.context).toMatchObject({ modelPlanningAllowed: false });
    const planned = await planner.plan({ ...prepared.context, planType: "LOGIN" });
    expect(planned).toMatchObject({ source: "DETERMINISTIC", metrics: { plannerCalls: 0, costUsd: 0 }, plan: { planType: "LOGIN" } });
    expect(model).not.toHaveBeenCalled();
    await services.fulfillment.recordPlan(login.workRef, WORKER, prepared.context.state, planned as never, prepared.context.planningAttemptRef);
    const admitted = await services.authority.admit({ workRef: login.workRef, workerId: WORKER, selectedActionId: "submit-login", pageState: form });
    expect(admitted).toMatchObject({ operation: "LOGIN_SUBMIT", mutationIntentRef: expect.any(String) });
    const intents = await prisma.placementMutationIntent.findMany({ where: { runId, operation: "LOGIN_SUBMIT" } });
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ id: admitted.mutationIntentRef, status: "PREPARED", siteId: f.site.id, conveyorAttemptId: attempt.id,
      logicalMutationOrdinal: 1, dispatchedAt: null, dispatchReceiptRef: null, reconciledAt: null });
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: f.credential.id } })).toMatchObject({ status: "submitted", confirmedAt: null });

    // ---- Original provenance and no confirmation, registration or placement anywhere.
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: f.episode.intent.id } })).toEqual(originalIntentBefore);
    // Admission may stamp attempt bookkeeping on the credential; its identity, status and original lineage are unchanged.
    const credentialAfter = await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: f.credential.id } });
    for (const field of ["status", "confirmedAt", "firstSubmittedAt", "secretRef", "runId", "intentId", "mutationIntentId", "writerId", "registrationPlanHash",
      "registrationBindingHash", "registrationOwnerIdentity", "registrationLeaseId", "registrationReceiptId", "emailAccountId"] as const) {
      expect(credentialAfter[field]).toEqual(credentialBefore[field]);
    }
    expect(await prisma.placementMutationIntent.count({ where: { runId, operation: { in: ["REGISTRATION_SUBMIT", "PLACEMENT_WRITE"] } } })).toBe(0);
    expect(await approvalRow(approved.approvalId)).toMatchObject({ status: "CONSUMED", runId });
  });

  // ---- fixture: patterns of platform-account-proof.postgres.test.ts (not exported there), synthetic *.test only ----

  function wire() {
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
    const registry = new PlatformVNextAdapterRegistryService(prisma as never, { markWritten() {} } as never, flags);
    const authority = new PlatformFulfillmentMutationAuthority(prisma as never, config, new PrismaMutationAdmission(prisma as never, config, flags));
    return { resolver, fulfillment, conveyors, projects, registry, authority };
  }

  async function approvalRow(id: string) {
    return prisma.productionCleanLoginApproval.findUniqueOrThrow({ where: { id } }).then((row) => ({ ...row, allowedStageOk: row.allowedStage === VNEXT_LOGIN_PROOF_APPROVAL_STAGE }));
  }

  async function createSite(): Promise<SiteRow> {
    const suffix = randomUUID();
    const domain = `${suffix}.r1780-login-proof.test`;
    return prisma.site.create({ data: { domain, url: `https://${domain}`, automationAllowed: true, requiresProxy: false, status: "active", publicLinkClass: "strict_dofollow",
      permissionEvidence: { create: { evidenceType: "synthetic", evidenceReference: `fixture:${suffix}`, registrySource: "isolated-postgres-test", registryDigest: randomUUID(), registryRow: 1, scope: ["automation:execute", "content:publish"] } } } });
  }

  async function createProject() {
    const suffix = randomUUID();
    const project = await prisma.project.create({ data: { number: `r1780-${suffix}`, targetUrl: "https://target.r1780-login-proof.test", requiredLinks: 1, maxBudgetUsd: 20,
      targetLinks: { create: [{ position: 0, url: "https://target.r1780-login-proof.test/0", linkFormat: "plain_url" as const }] } }, include: { targetLinks: true } });
    ownedProjects.push(project.id);
    return project;
  }

  /** A finished original registration episode of another, stopped run: SETTLED INDETERMINATE REGISTRATION_SUBMIT. */
  async function registrationEpisode(site: SiteRow) {
    const suffix = randomUUID();
    const hex = (kind: string) => createHash("sha256").update(`${suffix}:${kind}`).digest("hex");
    const user = await prisma.user.create({ data: { email: `r1780-op-${suffix}@operator.r1780-login-proof.test`, passwordHash: `fixture:${suffix}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `r1780-original-${suffix}`, targetUrl: "https://target.r1780-login-proof.test", requiredLinks: 1, status: "stopped" } as never });
    ownedProjects.push(project.id);
    const projectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "stopped", executionOwner: "vnext", executionAdmittedAt: new Date(Date.now() - 86_400_000) } as never });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.r1780-login-proof.test/original" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
    const conveyor = await prisma.placementConveyor.create({ data: {
      idempotencyKey: `r1780-original-${suffix}`, intakeBatchId: intake.id, targetLinkId: target.id, createdByUserId: user.id, projectRunId: projectRun.id, projectRunSlot: 0,
      inputDomains: [site.domain], policy: { schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "LIVE" }, status: "STOPPED",
    } as never });
    const platformRun = await prisma.platformRun.create({ data: { id: `r1780-original-run-${suffix}`, idempotencyKey: `r1780-original-run-${suffix}`, siteId: site.id, finishedAt: new Date(Date.now() - 3_600_000) } as never });
    const attempt = await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: conveyor.id, siteId: site.id, domain: site.domain, inputIndex: 0, attemptNumber: 1, route: "KNOWN", status: "TERMINAL", stage: "EXECUTION",
      leaseGeneration: 1, startedAt: new Date(Date.now() - 86_400_000), finishedAt: new Date(Date.now() - 3_600_000), platformRunId: platformRun.id,
      registrationSubmits: 1, blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
    } as never });
    const fulfillmentRef = `r1780-original-fulfillment:${suffix}`;
    const intent = await prisma.placementMutationIntent.create({ data: {
      idempotencyKey: `r1780-original-REGISTRATION_SUBMIT-${suffix}`, runId: platformRun.id, conveyorAttemptId: attempt.id, siteId: site.id,
      mutationGeneration: 1, leaseGeneration: 1, leaseOwner: `r1780-lease-owner-${suffix}`, mutationClass: "REGISTRATION_SUBMIT", operation: "REGISTRATION_SUBMIT",
      logicalMutationOrdinal: 1, fulfillmentRef, observationId: `r1780-obs-${suffix}`, currentEvidenceHash: hex("evidence"),
      subjectRef: "sps-action:original", writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext", status: "SETTLED",
      dispatchedAt: new Date(Date.now() - 86_000_000), dispatchReceiptRef: `dispatch:${hex("dispatch")}`,
      reconciledAt: new Date(Date.now() - 80_000_000), reconciliationCode: "INDETERMINATE",
    } as never });
    const settled = await prisma.placementMutationIntent.update({ where: { id: intent.id }, data: {
      settlementReceiptRef: `reconcile:${createHash("sha256").update(`${intent.id}:INDETERMINATE`).digest("hex")}` } });
    return { intent: settled, platformRunId: platformRun.id, fulfillmentRef, suffix, hex };
  }

  /** The proof subject (registration-provisioned, SUBMITTED, never confirmed) plus the platform's own HTTP enrichment of
   * the site's /welcome login form (username + password), as the anonymous HTTP enrichment service persists it. */
  async function subject() {
    const site = await createSite();
    const project = await createProject();
    const episode = await registrationEpisode(site);
    const mailboxEmail = `r1780-${episode.suffix}@mailbox.r1780-login-proof.test`;
    const account = await prisma.emailAccount.create({ data: { email: mailboxEmail, provider: "synthetic", status: "used", secretRef: `synthetic-mailbox-ref:${episode.suffix}` } });
    const credential = await prisma.siteAccountCredential.create({ data: {
      siteId: site.id, emailAccountId: account.id, status: "submitted", firstSubmittedAt: new Date(Date.now() - 86_000_000), confirmedAt: null,
      lastAttemptAt: new Date(Date.now() - 86_000_000), secretRef: `registration_provisioning_${episode.hex("secret").slice(0, 24)}`,
      writerId: "platform-mutation-admission", sourceLane: "VNEXT", runId: episode.platformRunId, intentId: episode.fulfillmentRef,
      cohortId: `r1780-cohort-${episode.suffix}`, policyVersion: "autonomous-vnext", mutationIntentId: episode.intent.id,
      registrationPlanHash: episode.hex("plan"), registrationAuthorityPlanHash: episode.hex("authority"), registrationBindingHash: episode.hex("binding"),
      registrationOwnerIdentity: `r1780-owner-${episode.hex("owner").slice(0, 24)}`, registrationLeaseId: `r1780-lease-${episode.suffix}`, registrationReceiptId: `r1780-receipt-${episode.suffix}`,
    } });
    await prisma.anonymousSiteEnrichment.create({ data: { siteId: site.id, sourceUrl: `https://${site.domain}/`, mode: "http", observedAt: new Date(),
      finalUrl: `https://${site.domain}/welcome`, httpStatus: 200, sanitizationVersion: "synthetic-r1780", contentHash: episode.hex("enrichment"),
      observedEntrypoints: { login: `https://${site.domain}/welcome` },
      forms: [{ pageUrl: `https://${site.domain}/welcome`, formIndex: 0, action: `https://${site.domain}/welcome`, method: "post", semanticType: "LOGIN",
        fields: [{ type: "text", name: "username" }, { type: "password", name: "password" }, { type: "checkbox", name: "remember_device", id: "remember_device" }],
        labels: [], buttons: ["Login"], buttonTargets: [{ text: "Login", type: "submit" }] }] } as never });
    const operator = await prisma.user.create({ data: { email: `r1780-approver-${episode.suffix}@operator.r1780-login-proof.test`, passwordHash: `fixture:${episode.suffix}`, role: "operator" } });
    return { site, project, targetLinkId: project.targetLinks[0]!.id, episode, credential, operator, mailboxEmail };
  }

  async function configureAuthority(f: Awaited<ReturnType<typeof subject>>, adapterVersionId: string) {
    const dir = await mkdtemp(join(tmpdir(), "veriflow-r1780-synthetic-")); privateFixtures.push(dir);
    const c = f.credential;
    const loginIdentifier = registrationFieldProvisioningIdentifier(c.registrationPlanHash!, c.registrationOwnerIdentity!);
    const a = { schema: "submitted-account-proof-authority/v1", domain: f.site.domain,
      notBefore: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      source: { namespace: "synthetic-r1780", credentialId: c.id, siteId: f.site.id, mailboxId: c.emailAccountId, credentialStatus: "submitted", confirmedAt: null,
        operation: "REGISTRATION_SUBMIT", status: "SETTLED", outcome: "INDETERMINATE", attemptStatus: "TERMINAL",
        runId: c.runId, fulfillmentRef: c.intentId, mutationIntentId: c.mutationIntentId, firstSubmittedAt: c.firstSubmittedAt!.toISOString(),
        settlementReceiptRef: `reconcile:${createHash("sha256").update(`${c.mutationIntentId}:INDETERMINATE`).digest("hex")}`,
        provisioningRecord: { kind: "registration_provisioning_password", domain: f.site.domain, siteId: f.site.id, emailAccountId: c.emailAccountId,
          registrationPlanHash: c.registrationPlanHash, bindingHash: c.registrationBindingHash, ownerIdentity: c.registrationOwnerIdentity,
          leaseId: c.registrationLeaseId, receiptId: c.registrationReceiptId, loginIdentifier, password: "Synthetic!Password-r1780" } },
      destination: { secretDirectory: join(dir, "private"), namespace: "synthetic-r1780", siteId: f.site.id, credentialId: c.id, mailboxId: c.emailAccountId,
        projectId: f.project.id, actorId: f.operator.id },
      identity: { email: f.mailboxEmail, loginIdentifier },
      oracle: { schema: "authenticated-subject-json/v1", adapterVersionId, origin: `https://${f.site.domain}`, path: "/authenticated-subject" } };
    const raw = JSON.stringify(a); const file = join(dir, "authority.json"); await writeFile(file, raw, { mode: 0o600 });
    process.env.ACCOUNT_PROOF_AUTHORITY_FILE = file; process.env.ACCOUNT_PROOF_AUTHORITY_SHA256 = createHash("sha256").update(raw).digest("hex");
    process.env.ACCOUNT_PROOF_NAMESPACE = a.destination.namespace; process.env.SECRETS_DIR = join(dir, "private");
    await readAccountProofAuthority();
  }
});

const WORKER = "r1780-proof-worker";

async function claimNext(prisma: PrismaClient, fulfillment: PrismaPlacementFulfillmentRepository, runId: string, kind: string) {
  const request = await prisma.platformRunEvent.findFirst({ where: { runId, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" } });
  const work = (request?.payload as { work?: { kind?: string; ref?: string; generation?: number } } | undefined)?.work;
  if (!request || work?.kind !== kind || !work.ref) throw new Error(`fixture expected next work ${kind}, found ${work?.kind ?? "none"}`);
  return { workRef: work.ref, generation: work.generation!, claimed: await fulfillment.claim(work.ref, WORKER) };
}

function settle(fulfillment: PrismaPlacementFulfillmentRepository, work: { workRef: string; generation: number }, fact: Record<string, unknown>) {
  const now = new Date().toISOString();
  return fulfillment.settle(work.workRef, WORKER, { schemaVersion: "fulfillment-worker-receipt/v1", workRef: work.workRef, generation: work.generation,
    startedAt: now, finishedAt: now, fact } as unknown as FulfillmentWorkerReceipt);
}

function structuredState(site: SiteRow, body: Partial<Omit<StructuredPageState, "hashes">> & Pick<StructuredPageState, "stage" | "session">): StructuredPageState {
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `r1780-${body.stage.toLowerCase()}-${randomUUID()}`,
    capturedAt: new Date().toISOString(),
    site: { siteId: site.id, canonicalHost: site.domain, location: { scheme: "https", origin: `https://${site.domain}`, path: "/welcome", pathClass: "LOGIN", queryKeys: [] } },
    page: { kind: "LOGIN", frameworkHints: [], dialogs: [] },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "NONE", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [EVIDENCE],
    ...body,
  };
  return { ...base, hashes: computeStructuredPageStateHashes(base, null) };
}

function observationState(site: SiteRow) {
  return structuredState(site, { stage: "OBSERVING", session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" } });
}

function loginControl(controlId: string, semanticRole: "USERNAME" | "PASSWORD" | "UNKNOWN", surfaceId: string): StructuredPageState["controls"][number] {
  const button = semanticRole === "UNKNOWN";
  return {
    controlId, surfaceId, kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: null,
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole, labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`,
    required: !button, disabled: false, completion: button ? "UNKNOWN" : "PRESENT", capabilities: button ? ["CLICK"] : ["FILL"], validation: [],
  } as StructuredPageState["controls"][number];
}

/** The /welcome form as the worker restates it before a LOGIN_SUBMIT: username, password and a submit (generation 2). */
function loginFormState(site: SiteRow) {
  const surfaceId = "login-form";
  return structuredState(site, {
    stage: "LOGGING_IN",
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "EXISTING_ACCOUNT", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [{
      surfaceId, role: "LOGIN", formFingerprint: `sha256:${"c".repeat(64)}`, method: "POST", actionPath: "/welcome", active: true, blockers: [],
      readiness: { required: 2, satisfied: 2, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE.ref] },
    }],
    controls: [loginControl("username-control", "USERNAME", surfaceId), loginControl("password-control", "PASSWORD", surfaceId), loginControl("submit-control", "UNKNOWN", surfaceId)],
    actions: [
      { actionId: "fill-username", tool: "FILL", controlId: "username-control", navigationRef: null, navigation: null, valueRef: "USERNAME", semanticFamily: "FIELD:USERNAME", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "fill-password", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "submit-login", tool: "CLICK", controlId: "submit-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:LOGIN", derivedIntent: "LOGIN_SUBMIT", evidenceRefs: [EVIDENCE.ref] },
    ],
    progress: { businessCheckpoint: "LOGIN_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
  });
}

