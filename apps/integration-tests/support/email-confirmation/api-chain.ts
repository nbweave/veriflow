import { createHash, randomUUID } from "node:crypto";
import { vi } from "vitest";
import { ConfigService } from "../../../api/node_modules/@nestjs/config";
import type { PrismaClient } from "../../../api/node_modules/@prisma/client";
import { parseCanonicalStructuredPageState } from "../../../../packages/shared/src/index";
import { AuditService } from "../../../api/src/common/audit.service";
import { PlacementReadService } from "../../../api/src/placements/placement-read.service";
import { ProjectsService } from "../../../api/src/projects/projects.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "../../../api/src/platform/platform-conveyor.service";
import { stableSerialize } from "../../../api/src/platform/platform-domain";
import { DomainJourneyService } from "../../../api/src/platform/platform-domain-journey.service";
import { PlatformFlagsService } from "../../../api/src/platform/platform-flags";
import { AdapterResolverService, type ConveyorExecutionRoute } from "../../../api/src/platform/platform-resolver";
import { PlatformRunService } from "../../../api/src/platform/platform-run.service";
import { PlatformFulfillmentMutationAuthority, PrismaPlacementFulfillmentRepository } from "../../../api/src/platform/platform-placement-fulfillment-durable";
import type { PlacementIntentRef } from "../../../api/src/platform/platform-placement-fulfillment";
import { PrismaMutationAdmission } from "../../../api/src/platform/platform-mutation-admission";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION } from "../../../api/src/platform/platform-vnext-adapter-candidate-contract";
import { PlatformFulfillmentRegistrationResourceService, registrationPlanFromCurrentState } from "../../../api/src/platform/platform-fulfillment-registration-resource.service";
import { registrationFieldProvisioningIdentifier } from "../../../api/src/platform/platform-registration-field-value-provisioning.service";
import { PlatformFulfillmentEmailVerificationService } from "../../../api/src/platform/platform-fulfillment-email-verification.service";
import { PlatformFulfillmentPlanningService } from "../../../api/src/platform/platform-fulfillment-planning.service";
import { ProductionMailBroker } from "../../../api/src/platform/production-mail-broker";
import type { PlatformModelPort } from "../../../api/src/platform/platform-model-port";
import type { ImapActivationBackend } from "../../../api/src/platform/production-mail-broker";
import { fixturePermissionData } from "./owned-metadata-provenance";

/**
 * The API side of the loopback journey on PostgreSQL: a seeded candidate-route site and run driven by the product's
 * own services (the real AdapterResolverService, ProjectsService.start, conveyor claim/recordRoute/bindRun,
 * PrismaPlacementFulfillmentRepository, PlatformFulfillmentMutationAuthority, PrismaMutationAdmission,
 * PlatformFulfillmentEmailVerificationService over the real ProductionMailBroker, PlatformFulfillmentPlanningService
 * over a model port that refuses every call).
 *
 * The conveyor route is the REAL resolver's selection for the site (E2E-W4-R0-01), for a seeded draft and for a draft
 * the real producer made alike: the resolver reads the approved draft from PostgreSQL, and the chain refuses to start
 * unless it selected exactly the chain's candidate (VNEXT_CANDIDATE_READY with its id, ref and hash, a fresh
 * registration that needs a mailbox). The same resolver instance serves ProjectsService.start and DomainJourneyService.
 *
 * Declared doubles (and why):
 * - research and candidate generation: a seeded CANARY_ELIGIBLE STAGED registration-only draft whose REGISTRATION
 *   route is the fixture's real action vocabulary (the model is never asked to produce it);
 * - registration resource provisioning: `bind` validates through the real registrationResourceContext and
 *   registrationPlanFromCurrentState, then writes the rows the production bind leaves behind (lease, allocation
 *   receipt, reservation receipt and ACTIVE lifecycle, allocated credential) directly, because the production
 *   allocator/preparation path writes a provisioning secret, and secret stores are out of bounds. `markSubmitted` is
 *   the production method;
 * - the readiness runtime is a fixed stub, as in platform-domain-journey.postgres.test.ts;
 * - the conveyor job itself: the chain claims the attempt and records the resolver's route directly instead of
 *   PlatformConveyorService.processNext (the W3C PostgreSQL proof runs processNext).
 */
export type CandidateDeclaration = ReadonlyArray<"MAGIC_LINK" | "OTP"> | null;

export type ApiChain = Awaited<ReturnType<typeof createApiChain>>;

/**
 * An EXISTING site and approved candidate to run the chain on, instead of the seeded declared draft (W3E seam for the
 * P9 consumer plan: a draft the real candidate producer made). The draft must be the site's newest CANARY_ELIGIBLE
 * draft and carry exactly this ref and hash (checked first, for a clear error), and the real resolver must then select
 * it (the chain refuses otherwise).
 */
export type ExistingCandidate = Readonly<{ siteId: string; id: string; candidateRef: string; candidateHash: string }>;

export async function createApiChain(prisma: PrismaClient, input: Readonly<{
  domain: string;
  declaration: CandidateDeclaration;
  recipient: string;
  backend: ImapActivationBackend;
  model: PlatformModelPort;
  /** Run on this existing site and candidate; `declaration` is then ignored (the candidate carries its own). */
  candidate?: ExistingCandidate;
}>) {
  const { domain } = input;
  const suffix = randomUUID();
  const project = await prisma.project.create({ data: { number: `ec-loopback-${suffix}`, targetUrl: `https://target-${domain}`, requiredLinks: 1, maxBudgetUsd: 1 } });
  const target = await prisma.targetLink.create({ data: { projectId: project.id, url: project.targetUrl, linkFormat: "plain_url" } });
  const site = input.candidate ? await existingSite(prisma, input.candidate, domain) : await prisma.site.create({ data: { domain, url: `https://${domain}`, automationAllowed: true, requiresProxy: false } });
  // Declared fixture metadata producer, shared verbatim with the independent read-only source witness. The
  // preceding project suffix remains random; no OTP, model answer or generated value is sampled or screened.
  await prisma.sitePermissionEvidence.create({ data: fixturePermissionData(site.id, domain) });
  const existing = input.candidate ? await existingCandidate(prisma, input.candidate) : null;
  const contract = existing ? existing.contract : candidateContract(domain, input.declaration);
  const candidate = existing ? existing.row : await prisma.vNextAdapterCandidateDraft.create({ data: {
    siteId: site.id, acceptedEvidenceManifestId: `manifest-${suffix}`, manifestHash: hex("manifest", suffix), snapshotHash: hex("snapshot", suffix),
    attemptOrdinal: 1, idempotencyKey: `ec-loopback-${suffix}`, candidateRef: contract.candidateRef, promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
    model: "synthetic-fixture", contract: contract as never, validation: {}, missingInformation: [], status: "CANARY_ELIGIBLE",
  } });
  // Same synthetic configuration as platform-domain-journey.postgres.test.ts. The CAPTCHA key is a placeholder that
  // is never sent: the fixture has no CAPTCHA and the worker has no CAPTCHA executor.
  const config = new ConfigService({
    BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
    VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
    CAPTCHA_PROVIDER: "capmonster", CAPMONSTER_API_KEY: "synthetic-never-sent", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.03",
  });
  const resolver = new AdapterResolverService(prisma as never, new PlatformFlagsService(config), config);
  // The read-only selection the conveyor makes for this attempt (platform-conveyor.service.ts processNext).
  const route: ConveyorExecutionRoute = await resolver.resolveConveyorRoute({ domain, siteId: site.id, entityId: target.id, automationAllowed: true, humanGates: [] });
  if (route.route !== "UNKNOWN" || route.reasonCode !== "VNEXT_CANDIDATE_READY" || route.candidateId !== candidate.id
    || route.candidateRef !== contract.candidateRef || route.candidateHash !== contract.candidateHash
    || route.accountRouteKind !== "FRESH_REGISTRATION" || route.mailboxRequired !== true) {
    throw new Error(`TEST_REAL_RESOLVER_DID_NOT_SELECT_THE_CANDIDATE:${route.route}:${route.reasonCode}:${route.candidateId === candidate.id ? "same-candidate" : "other-candidate"}`);
  }
  const runtime = { inspect: vi.fn(async () => ({ ready: true, blockers: [] })), inspectExactAuthority: vi.fn(async () => ({ ready: true, blockers: [] })) };
  const conveyorRepository = new PlatformConveyorRepository(prisma as never);
  const conveyors = new PlatformConveyorService(conveyorRepository, {} as never, { addPlacementConveyorJob: vi.fn(async () => undefined) } as never, new PlatformFlagsService(config), resolver as never, {} as never, runtime as never, config);
  const journeys = new DomainJourneyService(prisma as never, resolver as never, {} as never, conveyors, config);
  const audit = new AuditService(prisma as never, { markWritten() {} } as never);
  const projects = new ProjectsService(prisma as never, audit, {} as never, { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver as never, config, journeys, runtime as never);
  await projects.start(project.id, undefined, { journeyDomain: domain });
  const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: target.id }, include: { attempts: true } });
  const attempt = conveyor.attempts[0]!;
  const conveyorClaim = await conveyorRepository.claim(conveyor.id, attempt.id, "ec-loopback-conveyor", new Date(Date.now() + 60 * 60_000));
  if (!conveyorClaim || conveyorClaim.state !== "claimed") throw new Error("fixture conveyor attempt not claimed");
  await conveyorRepository.recordRoute(attempt.id, route, { leaseOwner: conveyorClaim.leaseOwner, leaseGeneration: conveyorClaim.leaseGeneration });
  const flags = new PlatformFlagsService(config);
  const runs = new PlatformRunService(prisma as never, flags);
  const run = await runs.createConveyorRun({ attemptId: attempt.id, conveyorId: conveyor.id, siteId: site.id, entityId: target.id, budgetMaxUsd: .26 });
  await conveyorRepository.bindRun(attempt.id, run.id, { leaseOwner: conveyorClaim.leaseOwner, leaseGeneration: conveyorClaim.leaseGeneration });
  const queued: string[] = [];
  const queue = { addFulfillmentWorkJob: vi.fn(async (workRef: string) => { queued.push(workRef); }), addPlacementConveyorJob: vi.fn(async () => undefined) };
  // The durable executor's clock. Recovery work carries a notBefore of 30-120 s (recoveryDelayMs); instead of
  // sleeping, the journey moves this clock to the work's notBefore for the claim call only (see journey.ts stage()),
  // which is what the delayed queue job firing means to the executor. Everything else runs on the real clock.
  const clock = { offsetMs: 0 };
  const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date(Date.now() + clock.offsetMs), config);
  const admissions = new PrismaMutationAdmission(prisma as never, config, flags);
  const authority = new PlatformFulfillmentMutationAuthority(prisma as never, config, admissions);
  await fulfillment.ensure(run.intentId as PlacementIntentRef);

  const emailAccount = await prisma.emailAccount.create({ data: { email: input.recipient, provider: "synthetic", status: "available", secretRef: `synthetic-mailbox-ref:${suffix}` } });
  const productionResources = new PlatformFulfillmentRegistrationResourceService(prisma as never, fulfillment, {} as never, {} as never);
  const bound: Array<{ credentialId: string; lifecycleId: string; leaseId: string }> = [];
  const registrationResources = {
    async bind(request: { workRef: string; workerId: string; pageState: unknown }) {
      const state = parseCanonicalStructuredPageState(request.pageState);
      const context = await fulfillment.registrationResourceContext(request.workRef, request.workerId, state);
      const plan = registrationPlanFromCurrentState(context.state, context.domain);
      if (plan.mailboxRequirement.status === "MAILBOX_NOT_EVIDENCED") throw new Error("TEST_FIXTURE_EXPECTED_A_MAILBOX_REGISTRATION");
      const rowSuffix = randomUUID();
      const ownerIdentity = `fulfillment_owner_${hex("owner", rowSuffix).slice(0, 24)}`;
      const bindingHash = hex("mailbox-binding", rowSuffix);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 40 * 60_000);
      const lease = await prisma.registrationMailboxLease.create({ data: { ownerIdentity, domain, siteId: site.id, registrationPlanHash: plan.planHash, emailAccountId: emailAccount.id, expiresAt, sourceLane: "VNEXT", runId: run.id } });
      const allocation = await prisma.registrationMailboxAllocationReceipt.create({ data: {
        schemaVersion: "registration-mailbox-allocation/v1", ownerIdentity, domain, siteId: site.id, registrationPlanHash: plan.planHash, emailAccountId: emailAccount.id,
        leaseId: lease.id, selectionPolicyRevision: "synthetic", selectionRank: 0, allocationHash: hex("allocation", rowSuffix), sourceLane: "VNEXT", runId: run.id,
      } });
      const executionOperationHash = hex("execution-operation", rowSuffix);
      const reservation = await prisma.registrationMailReservationReceipt.create({ data: {
        schemaVersion: "registration-mail-reservation/v1", domain, manifestHash: hex("m", rowSuffix), authorityHash: hex("a", rowSuffix), snapshotHash: hex("s", rowSuffix),
        registrationPlanHash: plan.planHash, siteId: site.id, mailboxBindingHash: bindingHash, emailAccountId: emailAccount.id, recipientHash: hex("recipient", input.recipient),
        executionOperationHash, purposeRevision: `vnext-registration:${run.id}`, policyRevision: "registration-mail-reservation-v1",
        freshnessAfter: new Date(now.getTime() - 1_000), allowedHosts: [domain], allowedHostsHash: hex("hosts", domain), expiresAt, reservationHash: hex("reservation", rowSuffix),
      } });
      const lifecycle = await prisma.registrationMailReservationLifecycle.create({ data: {
        receiptId: reservation.id, executionOperationHash, status: "ACTIVE", brokerReservationId: `broker-${rowSuffix}`, expiresAt,
      } });
      const secretRef = `synthetic-credential-ref:${rowSuffix}`;
      const credential = await prisma.siteAccountCredential.create({ data: {
        siteId: site.id, emailAccountId: emailAccount.id, secretRef, status: "allocated",
        writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", intentId: context.fulfillmentRef, runId: run.id,
        cohortId: context.cohortId, policyVersion: context.policyVersion, mutationIntentId: null,
        registrationPlanHash: plan.planHash, registrationAuthorityPlanHash: context.candidateRegistrationPlanHash ?? null, registrationBindingHash: bindingHash, registrationOwnerIdentity: ownerIdentity,
        registrationLeaseId: lease.id, registrationReceiptId: allocation.id,
      } });
      bound.push({ credentialId: credential.id, lifecycleId: lifecycle.id, leaseId: lease.id });
      return Object.freeze({
        credential: {
          kind: "REGISTRATION_PROVISIONING", siteId: site.id, credentialId: credential.id, emailAccountId: emailAccount.id,
          email: input.recipient, loginIdentifier: registrationFieldProvisioningIdentifier(plan.planHash, ownerIdentity), credentialSecretRef: secretRef, emailSecretRef: emailAccount.secretRef,
          domain, registrationPlanHash: plan.planHash, bindingHash, ownerIdentity, leaseId: lease.id, receiptId: allocation.id,
        },
        mailboxLeaseRef: lease.id,
        mailReservationRef: lifecycle.id,
        registrationPlanHash: plan.planHash,
        authorityStateRef: context.currentStateRef,
      });
    },
    markSubmitted: (request: { workRef: string; workerId: string; credentialId: string; mutationIntentRef: string }) => productionResources.markSubmitted(request),
  };
  const broker = new ProductionMailBroker(input.backend, async () => [domain]);
  const emailVerification = new PlatformFulfillmentEmailVerificationService(fulfillment, broker);
  const planning = new PlatformFulfillmentPlanningService(input.model);
  return { prisma, project, target, site, domain, candidate, contract, resolver, route, run, attempt, conveyor, fulfillment, authority, admissions, emailAccount, registrationResources, bound, emailVerification, planning, broker, queued, clock };
}

/** A STAGED registration-only candidate whose REGISTRATION route is the fixture's real registration vocabulary
 * (observed in the spike: username, email, password, confirmation, terms, submit). */
export function candidateContract(exactDomain: string, declaration: CandidateDeclaration) {
  const fill = (valueRef: string) => ({ tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef, semanticFamily: `FIELD:${valueRef}`, evidenceReferenceId: `ref-${valueRef.toLowerCase().replaceAll("_", "-")}` });
  const routes = {
    REGISTRATION: [
      fill("USERNAME"), fill("EMAIL"), fill("PASSWORD"), fill("PASSWORD_CONFIRMATION"),
      { tool: "CHECK", derivedIntent: "NON_MUTATING_CONTROL", valueRef: null, semanticFamily: "CHECK:REQUIRED", evidenceReferenceId: "ref-terms" },
      { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
    ],
  };
  const body = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION,
    exactDomain,
    state: "STATIC_VALIDATED",
    routability: "UNKNOWN",
    certification: "NOT_ELIGIBLE",
    planningMode: "STAGED",
    accountRoute: "ACCOUNT_REQUIRED",
    executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-ec-loopback", manifestHash: hex("manifest", exactDomain), snapshotHash: hex("snapshot", exactDomain),
      aggregatePackageHash: hex("aggregate", exactDomain), packages: [{ id: "package-ec-loopback", packageHash: hex("package", exactDomain) }],
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1,
    },
    entrypoints: { register: `https://${exactDomain}/register` },
    routes,
    ...(declaration ? { emailVerification: { shapes: [...declaration] } } : {}),
    unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digest(body)}`;
  const candidateRef = `adapter-candidate-draft:${digest({ ...body, candidateHash })}`;
  return { ...body, candidateHash, candidateRef };
}

async function existingSite(prisma: PrismaClient, candidate: ExistingCandidate, domain: string) {
  const site = await prisma.site.findUniqueOrThrow({ where: { id: candidate.siteId } });
  if (site.domain !== domain) throw new Error("TEST_EXISTING_CANDIDATE_SITE_IS_NOT_THE_JOURNEY_HOST");
  return site;
}

async function existingCandidate(prisma: PrismaClient, candidate: ExistingCandidate) {
  const row = await prisma.vNextAdapterCandidateDraft.findFirst({ where: { siteId: candidate.siteId, status: "CANARY_ELIGIBLE" }, orderBy: { createdAt: "desc" } });
  if (!row || row.id !== candidate.id) throw new Error("TEST_EXISTING_CANDIDATE_IS_NOT_THE_RESOLVER_SELECTION");
  const contract = row.contract as { candidateRef?: unknown; candidateHash?: unknown } | null;
  if (row.candidateRef !== candidate.candidateRef || contract?.candidateRef !== candidate.candidateRef || contract?.candidateHash !== candidate.candidateHash) {
    throw new Error("TEST_EXISTING_CANDIDATE_REF_OR_HASH_MISMATCH");
  }
  return { row, contract: contract as Readonly<Record<string, unknown> & { candidateRef: string; candidateHash: string }> };
}

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
export function hex(...parts: string[]) { return createHash("sha256").update(parts.join("|")).digest("hex"); }
