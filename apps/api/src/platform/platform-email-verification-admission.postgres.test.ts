import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { Prisma, PrismaClient, type EmailAccount, type RegistrationMailReservationLifecycle, type RegistrationMailReservationReceipt } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, mailboxMagicLinkVerificationIdentity, mailboxVerificationArtifactId, parseCanonicalStructuredPageState, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import type { BindEmailVerificationTx } from "./platform-email-verification-contract";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION } from "./platform-registration-mailbox-allocation.service";
import { PlatformRegistrationResourceAllocatorService } from "./platform-registration-resource-allocator.service";
import { mutationSettlementReceiptRef, PrismaMutationAdmission, type MutationAdmissionInput } from "./platform-mutation-admission";
import { bindEmailVerificationArtifactTx, emailVerificationFactWithProofTx, PlatformFulfillmentMutationAuthority, PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { acceptedEventId, settledEventId, verificationArtifactClaimEventId, verificationArtifactConsumedEventId, verificationArtifactEventId } from "./placement-fulfillment-durable-internal";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION } from "./platform-vnext-adapter-candidate-contract";
import { parseVNextSemanticAdapter } from "./platform-vnext-semantic-adapter";

/**
 * Real-PostgreSQL verification of the durable side of e-mail verification (mission VERIFLOW-EMAIL-CONFIRMATION-20261024,
 * partition P2B): the verification resource context, the admission binder, consume, the settlement proof and the
 * reservation lifecycle. A fake cannot show what the primary key, the advisory locks, the lifecycle trigger and the
 * isolation levels do, and a fake cannot show that a refused binding leaves no intent and no claim behind.
 *
 * Every row is synthetic and seeded directly, honest in every column unless an option breaks one. The suite runs
 * only against a loopback database (the task's disposable ec_* fixture). It reads EMAIL_VERIFICATION_TEST_DATABASE_URL
 * and falls back to CANONICAL_CONSISTENCY_TEST_DATABASE_URL when that is unset or empty (an empty value must never
 * skip the suite silently, PG-R0-04).
 *
 * Running it (FBPA-R0-01, F2): give this file a disposable database of its own (pg-fixture.sh create-db). Sharing a
 * database with another PostgreSQL suite in the same vitest process (default file parallelism) makes unrelated runs'
 * Serializable transactions conflict (P2034) in steps that are not e-mail verification transactions, and its seeded
 * RUNNING conveyors slow platform-domain-journey.postgres.test.ts's recovery scans: never run it on that suite's database.
 */
const databaseUrl = process.env.EMAIL_VERIFICATION_TEST_DATABASE_URL?.trim() || process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL?.trim() || undefined;
const suite = databaseUrl ? describe : describe.skip;
// Real time at load, whole seconds: the authority reads the wall clock for its lease and claim fences, while
// admission and the repository take NOW (or a moved clock) by injection.
const NOW = new Date(Math.floor(Date.now() / 1_000) * 1_000);
const WORKER = "ec-p2b-worker";
/**
 * The whole-database leak scan's own budget (FBPA-W5-R1-02, as PG-R0-02 in the candidate-route suite): it counts every
 * text and json column, so its cost grows with the database and the host load. Its planted-sentinel positive control
 * runs inside an interactive transaction, whose Prisma default (5 s) expired under a load average of about 20.
 */
const LEAK_SCAN_TIMEOUT_MS = 300_000;
/** Synthetic token material: it must never appear in a row the product wrote. */
const SECRET_TOKEN = "tok-sentinel-p2b-7c1f9e2b4a";
/** Twelve digits: a code that cannot collide with digit runs of the hashes stored elsewhere in the database. */
const SECRET_CODE = "739164825031";

type Shape = "MAGIC_LINK" | "OTP";
type MailboxVariant = Readonly<{ receiptSiteId?: string; receiptDomain?: string; emptyHash?: boolean; expiresInMs?: number; emailAccountId?: string }>;
type Options = Readonly<{
  route?: "UNKNOWN" | "KNOWN";
  declared?: Shape[] | null;
  shape?: Shape;
  filledOtp?: boolean;
  credentialFromOtherRun?: boolean;
  registrationSettled?: boolean;
  issued?: "v2" | "v1" | "none";
  receiptSiteOther?: boolean;
  receiptDomainOther?: boolean;
  credentialAccountOther?: boolean;
  stateLeaseOther?: boolean;
  lifecycleExpiresInMs?: number;
  emptyExecutionHash?: boolean;
  destination?: string;
  /** Fix the site's domain label in advance (so a destination can name the fixture's own origin). */
  domainLabel?: string;
  /** Reuse another fixture's mailbox account (a second reservation on the same mailbox, for another site). */
  emailAccountId?: string;
  /** Another run on the SAME site sharing one reservation, as existing-account mail recovery does. */
  shared?: Readonly<{ mailbox: SeededMailbox; site: { id: string }; domain: string; credentialId: string }>;
  /** The run's immutable lineage: the conveyor creates the run with the adapter version only on the KNOWN route
   * (createConveyorRun). Defaults to the attempt route's own lineage; the other value breaks it (PG-W5-R0-02). */
  runLineage?: "KNOWN" | "CANDIDATE";
}>;
type SeededMailbox = Readonly<{ emailAccount: EmailAccount; receipt: RegistrationMailReservationReceipt; lifecycle: RegistrationMailReservationLifecycle; executionOperationHash: string }>;
type Seeded = Readonly<{
  run: { id: string }; site: { id: string }; domain: string; origin: string; attempt: { id: string }; credentialId: string;
  artifactId: string; artifactValue: string; mailbox: SeededMailbox; fulfillmentRef: string; workRef: string; suffix: string;
  current: StructuredPageState; stateEventId: string;
}>;
/** PrismaMutationAdmission.admit with the e-mail verification option, typed so this suite compiles whether or not the
 * admission partition has added the parameter yet (the call is the same method either way). */
type AdmitWithBinder = (input: MutationAdmissionInput & Readonly<{ verificationArtifactRef?: string }>, options?: Readonly<{ bindEmailVerificationTx?: BindEmailVerificationTx }>) => ReturnType<PrismaMutationAdmission["admit"]>;

function harness(prisma: PrismaClient) {
  const flags = new PlatformFlagsService(new ConfigService({}));
  const queue = { addFulfillmentWorkJob: vi.fn(async () => undefined), addPlacementConveyorJob: vi.fn(async () => undefined) };
  let clock = NOW;
  const repository = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => clock);
  const admission = new PrismaMutationAdmission(prisma as never, undefined, undefined, () => NOW);
  const admitWithBinder: AdmitWithBinder = admission.admit.bind(admission);
  const authority = new PlatformFulfillmentMutationAuthority(prisma as never, new ConfigService({}), admission);

  /** An approved-shape exact adapter and its semantic-adapter version for the domain. */
  async function seedAdapterVersion(suffix: string, domain: string) {
    // Shared-site runs use one current approved exact version: the database permits one active approval per domain.
    const current = await prisma.vNextAdapterApproval.findFirst({ where: { domain, revokedAt: null }, select: { adapterVersionId: true } });
    if (current) return current.adapterVersionId;
    const contract = adapterContract(domain);
    expect(parseVNextSemanticAdapter(contract)).not.toBeNull();
    const adapter = await prisma.adapter.create({ data: { id: `adapter-${suffix}`, type: "exact", status: "production" } as never });
    const version = await prisma.adapterVersion.create({ data: { id: `adapter-version-${suffix}`, adapterId: adapter.id, version: 1, contract: contract as never, fingerprint: { contractHash: contract.contractHash } } });
    await prisma.adapterPlatformBinding.create({ data: { domain, adapterId: adapter.id, adapterVersionId: version.id, confidence: 1 } });
    await prisma.vNextAdapterApproval.create({ data: { adapterVersionId: version.id, domain,
      contractHash: contract.contractHash, candidateRef: contract.candidateRef as string, publicEvidenceId: contract.publicEvidenceId as string,
      reason: "Synthetic current adapter authority for isolated admission tests" } });
    return version.id;
  }

  // Receipts are immutable in the database (a trigger refuses updates), so every receipt variant is created as such.
  async function mailbox(suffix: string, domain: string, siteId: string, variant: MailboxVariant = {}): Promise<SeededMailbox> {
    const executionOperationHash = variant.emptyHash ? "" : digest({ suffix, kind: "execution" });
    const emailAccount = variant.emailAccountId
      ? await prisma.emailAccount.findUniqueOrThrow({ where: { id: variant.emailAccountId } })
      : await prisma.emailAccount.create({ data: { email: `EC-P2B-${suffix}@Mailbox.Example.Test`, provider: "synthetic", status: "available", secretRef: `synthetic-mailbox-ref:${suffix}` } });
    const expiresAt = new Date(NOW.getTime() + (variant.expiresInMs ?? 3_600_000));
    const receipt = await prisma.registrationMailReservationReceipt.create({ data: {
      schemaVersion: "registration-mail-reservation/v1", domain: variant.receiptDomain ?? domain, siteId: variant.receiptSiteId ?? siteId, emailAccountId: emailAccount.id, executionOperationHash,
      allowedHosts: [domain], allowedHostsHash: digest({ hosts: domain }), authorityHash: digest("authority"), manifestHash: digest("manifest"),
      mailboxBindingHash: digest({ suffix, kind: "binding" }), policyRevision: "registration-mail-reservation-v1", purposeRevision: `p2b:${suffix}`, recipientHash: digest({ suffix, kind: "recipient" }),
      registrationPlanHash: digest({ suffix, kind: "plan" }), reservationHash: digest({ suffix, kind: "reservation" }), snapshotHash: digest("snapshot"),
      expiresAt, freshnessAfter: new Date(NOW.getTime() - 600_000),
    } });
    const lifecycle = await prisma.registrationMailReservationLifecycle.create({ data: {
      // The lifecycle's own hash column is unique among live rows; only the receipt's copy is what the binder recomputes from.
      receiptId: receipt.id, executionOperationHash: executionOperationHash || digest({ suffix, kind: "lifecycle" }), status: "ACTIVE", brokerReservationId: `broker-${suffix}`, expiresAt,
    } });
    return { emailAccount, receipt, lifecycle, executionOperationHash };
  }

  /** One VERIFY_EMAIL work's worth of durable state: run, attempt, accepted intent, state, a RUNNING claim, the
   * reservation, the registration and its credential, the ISSUED event and the admitted page state. */
  async function fixture(options: Options = {}): Promise<Seeded> {
    const route = options.route ?? "UNKNOWN";
    const shape = options.shape ?? "MAGIC_LINK";
    const suffix = randomUUID().slice(0, 8);
    const domain = options.shared?.domain ?? fixtureDomain(options.domainLabel ?? `p2b${suffix}`);
    const origin = `https://${domain}`;
    const user = await prisma.user.create({ data: { email: `op-${suffix}@ec-durable.example.test`, passwordHash: `fixture:${suffix}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `p2b-${suffix}`, targetUrl: "https://target.ec-durable.example.test", requiredLinks: 1, status: "running" } as never });
    const projectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "running", executionOwner: "vnext", executionAdmittedAt: NOW } as never });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.ec-durable.example.test", anchor: "fixture anchor" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
    const site = options.shared?.site ?? await prisma.site.create({ data: { url: origin, domain, status: "active", automationAllowed: true, permissionSource: "synthetic: e-mail verification durable" } });
    if (!options.shared) await prisma.sitePermissionEvidence.create({ data: { siteId: site.id, evidenceType: "synthetic", evidenceReference: `ev-${suffix}`, registryDigest: digest("registry"), registryRow: 1, registrySource: "synthetic", scope: ["content:publish", "automation:execute"] } as never });
    const conveyor = await prisma.placementConveyor.create({ data: {
      idempotencyKey: `p2b-${suffix}`, intakeBatchId: intake.id, targetLinkId: target.id, createdByUserId: user.id, projectRunId: projectRun.id, projectRunSlot: 0,
      inputDomains: [domain], policy: { schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "LIVE" }, status: "RUNNING",
    } as never });
    const run = await prisma.platformRun.create({ data: { id: `run-${suffix}`, idempotencyKey: `run-${suffix}`, siteId: site.id } as never });
    const fulfillmentRef = `fulfillment:${suffix}`;
    const workRef = `work_${suffix}`;

    let candidate: { id: string; candidateRef: string; candidateHash: string } | null = null;
    let adapterVersionId: string | null = null;
    if (route === "UNKNOWN") {
      const contract = candidateContract(domain, options.declared === undefined ? [shape] : options.declared);
      const row = await prisma.vNextAdapterCandidateDraft.create({ data: {
        siteId: site.id, status: "CANARY_ELIGIBLE", candidateRef: contract.candidateRef, contract: contract as never, idempotencyKey: `cand-${suffix}`,
        acceptedEvidenceManifestId: `manifest-${suffix}`, manifestHash: digest({ suffix, kind: "manifest" }), snapshotHash: digest({ suffix, kind: "snapshot" }), attemptOrdinal: 1,
        promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, model: "synthetic", missingInformation: [], validation: {},
      } });
      candidate = { id: row.id, candidateRef: contract.candidateRef, candidateHash: contract.candidateHash };
    } else {
      adapterVersionId = await seedAdapterVersion(suffix, domain);
    }
    // The run's lineage, as the conveyor writes it: the adapter version only on the KNOWN route.
    const lineage = options.runLineage ?? (route === "KNOWN" ? "KNOWN" : "CANDIDATE");
    if (lineage === "KNOWN") await prisma.platformRun.update({ where: { id: run.id }, data: { adapterVersionId: adapterVersionId ?? await seedAdapterVersion(`${suffix}-lineage`, domain) } });
    const attempt = await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: conveyor.id, siteId: site.id, domain, inputIndex: 0, attemptNumber: 1, route, status: "RUNNING", stage: "EXECUTION",
      leaseOwner: "lease-owner-1", leaseGeneration: 1, leaseExpiresAt: new Date(NOW.getTime() + 2 * 3_600_000), startedAt: new Date(NOW.getTime() - 60_000), platformRunId: run.id,
      adapterVersionId, registrationSubmits: 1,
      blockerDetail: candidate ? { routeReason: "VNEXT_CANDIDATE_READY", candidateId: candidate.id, candidateRef: candidate.candidateRef, candidateHash: candidate.candidateHash } : { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
    } as never });

    const otherSite = options.receiptSiteOther ? await prisma.site.create({ data: { url: `https://o${suffix}.ec-durable.example.test`, domain: `o${suffix}.ec-durable.example.test`, status: "active", automationAllowed: true, permissionSource: "synthetic" } }) : null;
    const mailboxRows = options.shared?.mailbox ?? await mailbox(suffix, domain, site.id, {
      receiptSiteId: otherSite?.id, receiptDomain: options.receiptDomainOther ? `elsewhere-${suffix}.ec-durable.example.test` : undefined,
      emptyHash: options.emptyExecutionHash, expiresInMs: options.lifecycleExpiresInMs, emailAccountId: options.emailAccountId,
    });
    // "Another run" is a real, earlier run of the same site, as existing-account recovery would have.
    const earlierRun = options.credentialFromOtherRun ? await prisma.platformRun.create({ data: { id: `run-elsewhere-${suffix}`, idempotencyKey: `run-elsewhere-${suffix}`, siteId: site.id } as never }) : null;
    const otherAccount = options.credentialAccountOther ? await prisma.emailAccount.create({ data: { email: `x-${suffix}@mailbox.example.test` } }) : null;

    // Existing-account recovery reuses the one credential a site and mailbox already have.
    const registration = options.shared ? null : await prisma.placementMutationIntent.create({ data: {
      idempotencyKey: `reg-${suffix}`, runId: earlierRun?.id ?? run.id, conveyorAttemptId: attempt.id, siteId: site.id,
      mutationGeneration: 1, leaseGeneration: 1, leaseOwner: "lease-owner-1", mutationClass: "REGISTRATION_SUBMIT", operation: "REGISTRATION_SUBMIT",
      logicalMutationOrdinal: 1, fulfillmentRef, observationId: `obs-reg-${suffix}`, currentEvidenceHash: digest("reg"),
      subjectRef: "sps-action:reg", writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext",
      status: options.registrationSettled === false ? "DISPATCHED" : "SETTLED",
    } as never });
    if (registration) await prisma.placementMutationIntent.update({ where: { id: registration.id }, data: { settlementReceiptRef: mutationSettlementReceiptRef(registration.id, "REGISTRATION_COMPLETED") } });
    const credential = options.shared ? { id: options.shared.credentialId } : await prisma.siteAccountCredential.create({ data: {
      siteId: site.id, emailAccountId: otherAccount?.id ?? mailboxRows.emailAccount.id, secretRef: `synthetic-credential-ref:${suffix}`, status: "submitted",
      runId: earlierRun?.id ?? run.id, intentId: fulfillmentRef, mutationIntentId: registration!.id, sourceLane: "VNEXT",
    } as never });

    // The admitted page state, exactly as the worker binds or observes it.
    const artifactValue = options.destination ?? (shape === "MAGIC_LINK" ? `${origin}/verify?token=${SECRET_TOKEN}` : SECRET_CODE);
    const artifactId = mailboxVerificationArtifactId(mailboxRows.executionOperationHash || "unused", artifactValue);
    const current = shape === "MAGIC_LINK" ? magicLinkState(site.id, domain, artifactId) : otpState(site.id, domain, route !== "KNOWN" && !options.filledOtp);
    const work = { ref: workRef, fulfillmentRef, kind: "VERIFY_EMAIL", generation: 5, policyVersion: "placement-fulfillment-policy/v1", inputHash: digest({ suffix, kind: "work" }), state: "QUEUED", deliveryAttempts: 0 };
    let sequence = 0;
    const event = async (id: string, eventType: string, payload: unknown) => {
      sequence += 1;
      await prisma.platformRunEvent.create({ data: { id, runId: run.id, sequence, toStatus: "EMAIL_VERIFICATION_PENDING", stage: "placement_fulfillment", eventType, payload: payload as Prisma.InputJsonValue, writerId: "platform-run-service", sourceLane: "VNEXT" } });
    };
    await event(acceptedEventId(fulfillmentRef as never), "FULFILLMENT_ACCEPTED", { schemaVersion: "placement-fulfillment-durable/v1", intent: { canonicalOrigin: origin, domain, siteId: site.id }, state: { ref: fulfillmentRef } });
    await event(`state-${suffix}`, "FULFILLMENT_STATE", { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef, state: {
      ref: fulfillmentRef, version: 4, milestone: "OBSERVED", accountRoute: options.credentialFromOtherRun && route === "KNOWN" ? "EXISTING_ACCOUNT" : "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED",
      credentialRef: credential.id, authStateRef: `fulfillment_auth_${suffix}fixture`, mailboxLeaseRef: options.stateLeaseOther ? "lifecycle-elsewhere" : mailboxRows.lifecycle.id,
      latestPageState: current, pendingReconciliation: null, result: null,
    } });
    await event(workRef, "FULFILLMENT_WORK_REQUESTED", { schemaVersion: "fulfillment-work/v1", work });
    await event(`claim-${suffix}`, "FULFILLMENT_WORK_CLAIMED", {
      schemaVersion: "fulfillment-work-claim/v1", workRef, workerId: WORKER, generation: work.generation, claimAttempt: 1,
      claimedAt: new Date(NOW.getTime() - 60_000).toISOString(), claimExpiresAt: new Date(NOW.getTime() + 2 * 3_600_000).toISOString(), leaseOwner: "lease-owner-1", leaseGeneration: 1,
    });
    const issued = options.issued ?? "v2";
    if (issued !== "none") {
      await event(verificationArtifactEventId(workRef, artifactId), "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", issued === "v1"
        ? { schemaVersion: "fulfillment-verification-artifact/v1", fulfillmentRef, workRef, artifactId, kind: shape === "MAGIC_LINK" ? "URL" : "OTP" }
        : { schemaVersion: "fulfillment-verification-artifact/v2", fulfillmentRef, workRef, artifactId, kind: shape === "MAGIC_LINK" ? "URL" : "OTP", reservationLifecycleId: mailboxRows.lifecycle.id, siteId: site.id });
    }
    const stateEventId = `sps-${suffix}`;
    await event(stateEventId, "STRUCTURED_PAGE_STATE", current);
    await prisma.platformRun.update({ where: { id: run.id }, data: { version: sequence } });
    return { run, site, domain, origin, attempt, credentialId: credential.id, artifactId, artifactValue, mailbox: mailboxRows, fulfillmentRef, workRef, suffix, current, stateEventId };
  }

  /** The admission PlatformFulfillmentMutationAuthority makes, with the real binder as its option. */
  function admit(f: Seeded, overrides: { value?: string; artifactRef?: string | null; binder?: false; now?: Date } = {}) {
    const artifactRef = overrides.artifactRef === null ? undefined : overrides.artifactRef ?? f.artifactId;
    return admitWithBinder({
      operation: "EMAIL_VERIFICATION_SUBMIT", workRef: f.workRef, accountRoute: "ACCOUNT_REQUIRED", runId: f.run.id, fulfillmentRef: f.fulfillmentRef, cohortId: null,
      siteId: f.site.id, targetLinkId: null, conveyorAttemptId: f.attempt.id, logicalMutationOrdinal: 1,
      selectedActionId: f.current.actions.find((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")!.actionId,
      ...(artifactRef ? { verificationArtifactRef: artifactRef } : {}), currentState: f.current,
      dispatchEvidence: { eventId: f.stateEventId, runId: f.run.id, observationId: f.current.observationId, executionStateHash: f.current.hashes.executionStateHash, origin: f.origin, contextGeneration: f.current.session.contextGeneration, observedAt: f.current.capturedAt },
      fence: { scope: "FULFILLMENT", leaseId: f.attempt.id, ownerId: "lease-owner-1", generation: 1, policyVersion: "autonomous-vnext" },
      expectedFenceGeneration: 1, now: NOW.toISOString(),
    }, overrides.binder === false ? {} : {
      bindEmailVerificationTx: (tx, context) => bindEmailVerificationArtifactTx(tx, {
        runId: f.run.id, workRef: f.workRef, fulfillmentRef: f.fulfillmentRef, siteId: f.site.id, mutationIntentRef: context.mutationIntentRef,
        verificationArtifactRef: artifactRef ?? f.artifactId, verificationValue: overrides.value ?? f.artifactValue, shape: context.shape, route: context.route,
        canonicalOrigin: f.origin, now: overrides.now ?? NOW,
      }),
    });
  }
  /** The worker's admit request through the authority, as the controller passes it. */
  function admitViaAuthority(f: Seeded, overrides: { value?: unknown; artifactRef?: unknown; pageState?: StructuredPageState } = {}) {
    const pageState = overrides.pageState ?? f.current;
    return authority.admit({
      workRef: f.workRef, workerId: WORKER, selectedActionId: pageState.actions.find((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT")!.actionId, pageState,
      ...("artifactRef" in overrides ? (overrides.artifactRef === undefined ? {} : { verificationArtifactRef: overrides.artifactRef }) : { verificationArtifactRef: f.artifactId }),
      ...("value" in overrides ? (overrides.value === undefined ? {} : { verificationValue: overrides.value }) : { verificationValue: f.artifactValue }),
    } as never);
  }
  const intents = (f: Seeded) => prisma.placementMutationIntent.count({ where: { runId: f.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } });
  const claim = (f: Seeded) => prisma.platformRunEvent.findUnique({ where: { id: verificationArtifactClaimEventId(f.artifactId) } });
  const consumed = (f: Seeded) => prisma.platformRunEvent.findUnique({ where: { id: verificationArtifactConsumedEventId(f.workRef, f.artifactId) } });

  /** The VERIFY_EMAIL work's settlement, as settle appends it (a stop accepted while another execution of the same
   * claimed work still runs). */
  async function settleWork(f: Seeded) {
    const run = await prisma.platformRun.findUniqueOrThrow({ where: { id: f.run.id } });
    await prisma.platformRunEvent.create({ data: { id: settledEventId(f.workRef), runId: f.run.id, sequence: run.version + 1, toStatus: "EMAIL_VERIFICATION_PENDING", stage: "placement_fulfillment", eventType: "FULFILLMENT_WORK_SETTLED",
      payload: { schemaVersion: "fulfillment-work-settlement/v1", workRef: f.workRef, generation: 5, workerId: WORKER, inputHash: digest({ suffix: f.suffix, kind: "work" }), outputHash: digest("stop"),
        fact: { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:no_related_verification_message" }, view: { state: "PROCESSING", ref: f.fulfillmentRef } },
      writerId: "platform-run-service", sourceLane: "VNEXT" } });
    await prisma.platformRun.update({ where: { id: f.run.id }, data: { version: run.version + 1 } });
  }

  return {
    repository, mailbox, fixture, admit, admitViaAuthority, intents, claim, consumed, settleWork,
    setClock(value: Date) { clock = value; },
    context: (f: { workRef: string }) => repository.verificationResourceContext(f.workRef, WORKER),
    issue: (f: Seeded, kind: "URL" | "OTP" = "URL") => repository.recordVerificationArtifactIssued(f.workRef, WORKER, f.artifactId, kind),
    consume: (f: Seeded) => repository.claimVerificationArtifact(f.workRef, WORKER, f.artifactId),
  };
}

suite("e-mail verification durable side on PostgreSQL", { timeout: 30_000 }, () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const h = harness(prisma);

  beforeAll(async () => {
    const host = new URL(databaseUrl!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing to run against non-loopback host ${host}`);
    await prisma.$connect();
  });
  afterAll(async () => prisma.$disconnect());

  // ------------------------------------------------------------------------------------------------------------------
  // The verification resource context (D2, D6; ENDED versus INVALID, lane 96250e3 + c45f49f)
  // ------------------------------------------------------------------------------------------------------------------
  describe("the verification resource context", () => {
    it("returns the reservation the wait must poll: its lifecycle, domain, hosts, freshness, recipient, end, route and admitted shapes", async () => {
      h.setClock(NOW);
      const f = await h.fixture({ declared: ["MAGIC_LINK", "OTP"] });
      const context = await h.context(f);
      expect(context).toMatchObject({
        runId: f.run.id, fulfillmentRef: f.fulfillmentRef, executionOperationHash: f.mailbox.executionOperationHash,
        brokerReservationId: f.mailbox.lifecycle.brokerReservationId, reservationLifecycleId: f.mailbox.lifecycle.id,
        siteId: f.site.id, mailboxId: f.mailbox.emailAccount.id, recipient: f.mailbox.emailAccount.email.trim().toLowerCase(),
        allowedHosts: [f.domain], domain: f.domain, route: "CANDIDATE",
      });
      expect(context.since.toISOString()).toBe(f.mailbox.receipt.freshnessAfter.toISOString());
      expect(context.reservationUsableUntil).toBeInstanceOf(Date);
      expect(context.reservationUsableUntil.toISOString()).toBe(f.mailbox.lifecycle.expiresAt.toISOString());
      // Both declared shapes are admitted, with OTP bound to its actual pre-fill native form.
      expect(context.admittedShapes).toEqual(["MAGIC_LINK", "OTP"]);
    });

    it.each([
      ["no declaration", null, []],
      ["the code only", ["OTP"], ["OTP"]],
      ["the magic link", ["MAGIC_LINK"], ["MAGIC_LINK"]],
    ] as const)("admits on the candidate route what the candidate declared intersected with the admitted shapes: %s", async (_label, declared, admitted) => {
      h.setClock(NOW);
      const f = await h.fixture({ declared: declared ? [...declared] : null });
      await expect(h.context(f)).resolves.toMatchObject({ route: "CANDIDATE", admittedShapes: admitted });
    });

    it("admits both shapes on a KNOWN adapter route, whatever any candidate declared (A4)", async () => {
      h.setClock(NOW);
      const f = await h.fixture({ route: "KNOWN" });
      await expect(h.context(f)).resolves.toMatchObject({ route: "KNOWN", admittedShapes: ["MAGIC_LINK", "OTP"], domain: f.domain });
    });

    it("takes the route from the run's lineage: the conveyor's KNOWN run carries its adapter version, a candidate run none (PG-W5-R0-02)", async () => {
      h.setClock(NOW);
      const known = await h.fixture({ route: "KNOWN" });
      expect(await prisma.platformRun.findUniqueOrThrow({ where: { id: known.run.id } })).toMatchObject({ adapterVersionId: expect.any(String) });
      await expect(h.context(known)).resolves.toMatchObject({ route: "KNOWN" });
      const candidate = await h.fixture();
      expect(await prisma.platformRun.findUniqueOrThrow({ where: { id: candidate.run.id } })).toMatchObject({ adapterVersionId: null });
      await expect(h.context(candidate)).resolves.toMatchObject({ route: "CANDIDATE" });
    });

    it.each([
      ["a candidate attempt on a run the conveyor created on the KNOWN route", { route: "UNKNOWN", runLineage: "KNOWN" }],
      ["a KNOWN attempt on a run the conveyor created on the candidate route", { route: "KNOWN", runLineage: "CANDIDATE" }],
    ] as const)("refuses %s EMAIL_VERIFICATION_RESERVATION_INVALID in the context, the issue, consume, the authority's admit and the binder; nothing is recorded (PG-W5-R0-02)", async (_label, options) => {
      h.setClock(NOW);
      const f = await h.fixture({ ...options, credentialFromOtherRun: options.route === "KNOWN", issued: "none" });
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_INVALID");
      await expect(h.issue(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_INVALID");
      await expect(h.consume(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_INVALID");
      expect(await prisma.platformRunEvent.count({ where: { id: verificationArtifactEventId(f.workRef, f.artifactId) } })).toBe(0);
      // Issued under the honest lineage first (as a wait before a re-route would have), then admitted under the broken one.
      await prisma.platformRunEvent.create({ data: { id: verificationArtifactEventId(f.workRef, f.artifactId), runId: f.run.id, sequence: (await prisma.platformRun.findUniqueOrThrow({ where: { id: f.run.id } })).version + 1, toStatus: "EMAIL_VERIFICATION_PENDING", stage: "placement_fulfillment", eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED",
        payload: { schemaVersion: "fulfillment-verification-artifact/v2", fulfillmentRef: f.fulfillmentRef, workRef: f.workRef, artifactId: f.artifactId, kind: "URL", reservationLifecycleId: f.mailbox.lifecycle.id, siteId: f.site.id }, writerId: "platform-run-service", sourceLane: "VNEXT" } });
      await prisma.platformRun.update({ where: { id: f.run.id }, data: { version: { increment: 1 } } });
      await expect(h.admitViaAuthority(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_INVALID");
      const refused = await h.admit(f).then(() => null, (error: unknown) => error as Error);
      expect(refused?.message).toMatch("EMAIL_VERIFICATION_RESERVATION_INVALID");
      expect(await h.intents(f)).toBe(0);
      expect(await h.claim(f)).toBeNull();
      expect(await h.consumed(f)).toBeNull();
    });

    it("is usable until its last minimum wait, then ENDED: the production backend refuses a wait under 5 s", async () => {
      const f = await h.fixture({ lifecycleExpiresInMs: 10 * 60_000 });
      const expiresAt = f.mailbox.lifecycle.expiresAt.getTime();
      h.setClock(new Date(expiresAt - 6_000));
      await expect(h.context(f)).resolves.toMatchObject({ reservationLifecycleId: f.mailbox.lifecycle.id });
      h.setClock(new Date(expiresAt - 5_000));
      await expect(h.context(f)).resolves.toMatchObject({ reservationLifecycleId: f.mailbox.lifecycle.id });
      h.setClock(new Date(expiresAt - 4_999));
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
      h.setClock(new Date(expiresAt));
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
      h.setClock(NOW);
    });

    it.each([
      ["cancelled", { status: "CANCELLED", cancelledAt: NOW }],
      ["expired by the sweeper", { status: "EXPIRED", expiredAt: NOW }],
      ["consumed by a proven verification", { status: "CONSUMED", consumedAt: NOW }],
    ] as const)("calls an owned, bound reservation that was %s ENDED, never INVALID", async (_label, data) => {
      h.setClock(NOW);
      const f = await h.fixture();
      await prisma.registrationMailReservationLifecycle.update({ where: { id: f.mailbox.lifecycle.id }, data });
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    });

    it.each([
      ["a receipt for another site", { receiptSiteOther: true }],
      ["a receipt for another domain than the fulfillment's intent", { receiptDomainOther: true }],
      ["a receipt without an execution hash", { emptyExecutionHash: true }],
      ["a state bound to no reservation", { stateLeaseOther: true }],
    ] as const)("calls %s INVALID, before and after the reservation's end (a binding failure, not an ending)", async (_label, options) => {
      const f = await h.fixture({ ...options, lifecycleExpiresInMs: 10 * 60_000 });
      h.setClock(NOW);
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_INVALID");
      h.setClock(new Date(NOW.getTime() + 11 * 60_000));
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_INVALID");
      h.setClock(NOW);
    });

    it("binds each wait to its own reservation when one mailbox holds two ACTIVE reservations for two sites (D2)", async () => {
      h.setClock(NOW);
      const first = await h.fixture();
      const second = await h.fixture({ emailAccountId: first.mailbox.emailAccount.id });
      expect(second.mailbox.emailAccount.id).toBe(first.mailbox.emailAccount.id);
      const live = await prisma.registrationMailReservationLifecycle.findMany({ where: { status: "ACTIVE", receipt: { emailAccountId: first.mailbox.emailAccount.id } } });
      expect(live.map((row) => row.id).sort()).toEqual([first.mailbox.lifecycle.id, second.mailbox.lifecycle.id].sort());
      const [a, b] = await Promise.all([h.context(first), h.context(second)]);
      expect(a).toMatchObject({ reservationLifecycleId: first.mailbox.lifecycle.id, domain: first.domain, siteId: first.site.id, allowedHosts: [first.domain] });
      expect(b).toMatchObject({ reservationLifecycleId: second.mailbox.lifecycle.id, domain: second.domain, siteId: second.site.id, allowedHosts: [second.domain] });
      expect(a.domain).not.toBe(b.domain);
      expect(a.recipient).toBe(b.recipient);
    });
  });

  // ------------------------------------------------------------------------------------------------------------------
  // Admission bound to the exact issued artifact (design 4.2 binder steps 1-10; lane 105bea3 + dc90c7a suite, ported
  // with the KNOWN-binding decision A4/D7: no re-certification refusal, the binding applies on every route)
  // ------------------------------------------------------------------------------------------------------------------
  describe("admission binds the issued artifact", () => {
    async function refused(f: Seeded, code: string | RegExp, overrides?: Parameters<typeof h.admit>[1]) {
      const error = await h.admit(f, overrides).then(() => null, (caught: unknown) => caught as Error);
      expect(error?.message).toMatch(code);
      expect(String(error?.message)).not.toContain(SECRET_TOKEN);
      expect(String(error?.message)).not.toContain(SECRET_CODE);
      expect(await h.intents(f)).toBe(0);
      expect(await h.claim(f)).toBeNull();
      return error;
    }

    it("admits a declared magic link on the candidate route and claims its artifact exactly once", async () => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      expect(intent).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED", runId: f.run.id, fulfillmentRef: f.fulfillmentRef });
      const claimed = await h.claim(f);
      expect(claimed).toMatchObject({ runId: f.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED" });
      expect(claimed!.payload).toEqual({
        schemaVersion: "fulfillment-verification-artifact-claim/v1", artifactId: f.artifactId, runId: f.run.id, fulfillmentRef: f.fulfillmentRef,
        workRef: f.workRef, mutationIntentRef: intent.id, reservationLifecycleId: f.mailbox.lifecycle.id, kind: "URL", shape: "MAGIC_LINK",
      });
    });

    it("admits a declared candidate OTP on the actual empty native form and claims its exact artifact once", async () => {
      const f = await h.fixture({ shape: "OTP", declared: ["OTP"] });
      expect(f.current.controls.find(control => control.semanticRole === "EMAIL_VERIFICATION_CODE")?.completion).toBe("EMPTY");
      expect(f.current.surfaces[0]!.readiness).toEqual({ required: 1, satisfied: 0, blocking: 1, commitAvailable: false });
      await expect(h.admit(f)).resolves.toMatchObject({ status: "PREPARED" });
      expect((await h.claim(f))!.payload).toMatchObject({ shape: "OTP", kind: "OTP", artifactId: f.artifactId });
      expect(await h.intents(f)).toBe(1);
    });

    it("admits a magic link and a code on a KNOWN adapter route with the binding, where the account may come from an earlier run (D7)", async () => {
      const link = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true });
      await expect(h.admit(link)).resolves.toMatchObject({ status: "PREPARED" });
      expect((await h.claim(link))!.payload).toMatchObject({ shape: "MAGIC_LINK", kind: "URL" });
      const code = await h.fixture({ route: "KNOWN", shape: "OTP", credentialFromOtherRun: true });
      await expect(h.admit(code)).resolves.toMatchObject({ status: "PREPARED" });
      expect((await h.claim(code))!.payload).toMatchObject({ shape: "OTP", kind: "OTP" });
    });

    it("refuses an e-mail verification without the artifact ref or without the binder, on both routes (old workers)", async () => {
      for (const route of ["UNKNOWN", "KNOWN"] as const) {
        await refused(await h.fixture({ route, credentialFromOtherRun: route === "KNOWN" }), "EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED", { artifactRef: null });
        await refused(await h.fixture({ route, credentialFromOtherRun: route === "KNOWN" }), "EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED", { binder: false });
      }
    });

    it("refuses undeclared magic links and OTP on a MAGIC_LINK-only candidate", async () => {
      await refused(await h.fixture({ declared: null }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
      await refused(await h.fixture({ declared: ["OTP"] }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
      await refused(await h.fixture({ shape: "OTP", declared: ["MAGIC_LINK"] }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
      await refused(await h.fixture({ shape: "OTP", declared: null }), "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
      await refused(await h.fixture({ shape: "OTP", declared: ["OTP"], filledOtp: true }), "EMAIL_VERIFICATION_SHAPE_INVALID");
    });

    it("refuses an artifact the server never issued for this work, and an in-flight v1 record", async () => {
      await refused(await h.fixture({ issued: "none" }), "EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED");
      await refused(await h.fixture({ issued: "v1" }), "EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED");
      await refused(await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, issued: "v1" }), "EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED");
    });

    it("refuses an issued artifact presented with the other shape's kind", async () => {
      // KNOWN classifies any control-bound verification click as a code: the ISSUED kind is the gate.
      const f = await h.fixture({ route: "KNOWN", shape: "OTP", credentialFromOtherRun: true });
      await prisma.platformRunEvent.update({ where: { id: verificationArtifactEventId(f.workRef, f.artifactId) }, data: { payload: { schemaVersion: "fulfillment-verification-artifact/v2", fulfillmentRef: f.fulfillmentRef, workRef: f.workRef, artifactId: f.artifactId, kind: "URL", reservationLifecycleId: f.mailbox.lifecycle.id, siteId: f.site.id } } });
      await refused(f, "EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED");
    });

    it("refuses a magic-link action forged for a different artifact before anything is written", async () => {
      await refused(await h.fixture(), /EMAIL_VERIFICATION_SHAPE_INVALID|OPERATION_SURFACE_NOT_READY/, { artifactRef: "ffffffffffffffffffffffff" });
    });

    it("refuses a transient value that is not the issued link or code", async () => {
      await refused(await h.fixture(), "EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH", { value: "https://example.test/verify?token=other" });
      await refused(await h.fixture({ route: "KNOWN", shape: "OTP", credentialFromOtherRun: true }), "EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH", { value: "000000" });
    });

    it("refuses a code that is not 4-12 digits even when it hashes to the issued artifact", async () => {
      await refused(await h.fixture({ route: "KNOWN", shape: "OTP", credentialFromOtherRun: true, destination: "12ab56" }), "EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH");
    });

    it("refuses a link that leaves the canonical origin, even when it hashes to the issued artifact", async () => {
      await refused(await h.fixture({ destination: `https://elsewhere.ec-durable.example.test/verify?token=${SECRET_TOKEN}` }), "EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED");
      for (const variant of [
        (domain: string) => `http://${domain}/verify?token=${SECRET_TOKEN}`,
        (domain: string) => `https://${domain}:8443/verify?token=${SECRET_TOKEN}`,
        (domain: string) => `https://synthetic-user:synthetic-pass@${domain}/verify`,
        (domain: string) => `https://www.${domain}/verify?token=${SECRET_TOKEN}`,
      ]) {
        const label = freshLabel();
        await refused(await h.fixture({ domainLabel: label, destination: variant(fixtureDomain(label)) }), "EMAIL_VERIFICATION_DESTINATION_ORIGIN_UNSUPPORTED");
      }
    });

    it("binds the full link, fragment and raw encoding included, through the artifact id (D13)", async () => {
      const fragmentLabel = freshLabel();
      const fragment = await h.fixture({ domainLabel: fragmentLabel, destination: `https://${fixtureDomain(fragmentLabel)}/verify?token=${SECRET_TOKEN}#confirmed` });
      await expect(h.admit(fragment)).resolves.toMatchObject({ status: "PREPARED" });
      // Characters Chromium re-encodes: only the exact issued string is the artifact, never its normalised form.
      const encodedLabel = freshLabel();
      const raw = `https://${fixtureDomain(encodedLabel)}/verify?token=${SECRET_TOKEN}&n=a b|c~\u00fc`;
      const encoded = await h.fixture({ domainLabel: encodedLabel, destination: raw });
      expect(new URL(raw).href).not.toBe(raw);
      await refused(encoded, "EMAIL_VERIFICATION_ARTIFACT_VALUE_MISMATCH", { value: new URL(raw).href });
      await expect(h.admit(encoded)).resolves.toMatchObject({ status: "PREPARED" });
    });

    it.each(["UNKNOWN", "KNOWN"] as const)("refuses the wrong site, account or reservation on the %s route", async (route) => {
      const known = route === "KNOWN" ? { route, credentialFromOtherRun: true } as const : {};
      await refused(await h.fixture({ ...known, receiptSiteOther: true }), /EMAIL_VERIFICATION_(RESERVATION|OWNERSHIP)_INVALID/);
      await refused(await h.fixture({ ...known, receiptDomainOther: true }), "EMAIL_VERIFICATION_RESERVATION_INVALID");
      await refused(await h.fixture({ ...known, credentialAccountOther: true }), "EMAIL_VERIFICATION_OWNERSHIP_INVALID");
      await refused(await h.fixture({ ...known, stateLeaseOther: true }), "EMAIL_VERIFICATION_OWNERSHIP_INVALID");
      await refused(await h.fixture({ ...known, lifecycleExpiresInMs: -1_000 }), "EMAIL_VERIFICATION_RESERVATION_INVALID");
      await refused(await h.fixture({ ...known, emptyExecutionHash: true }), "EMAIL_VERIFICATION_RESERVATION_INVALID");
    });

    it("refuses, on the candidate route, an account that is not this run's own settled registration", async () => {
      await refused(await h.fixture({ credentialFromOtherRun: true }), "EMAIL_VERIFICATION_LINEAGE_INVALID");
      await refused(await h.fixture({ registrationSettled: false }), "EMAIL_VERIFICATION_LINEAGE_INVALID");
    });

    it("refuses a second admission for the same fulfillment without writing a second claim", async () => {
      const f = await h.fixture();
      await h.admit(f);
      await expect(h.admit(f)).rejects.toThrow(/UNRESOLVED_MUTATION_PRESENT|MUTATION_INTENT_IDEMPOTENCY_CONFLICT/);
      expect(await h.intents(f)).toBe(1);
      expect(await prisma.platformRunEvent.count({ where: { id: verificationArtifactClaimEventId(f.artifactId) } })).toBe(1);
    });

    it("refuses the same artifact in another run that shares the reservation, as existing-account recovery does", async () => {
      const first = await h.fixture();
      await h.admit(first);
      const second = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, shared: first, destination: first.artifactValue });
      expect(second.artifactId).toBe(first.artifactId);
      const error = await h.admit(second).then(() => null, (caught: unknown) => caught as Error);
      expect(error?.message).toBe("EMAIL_VERIFICATION_ARTIFACT_REUSED");
      expect(await h.intents(second)).toBe(0);
      expect(await prisma.platformRunEvent.count({ where: { id: verificationArtifactClaimEventId(first.artifactId) } })).toBe(1);
    });

    it("refuses an artifact whose consumption was recorded before claims existed", async () => {
      const f = await h.fixture();
      await prisma.platformRunEvent.create({ data: { id: `legacy-consumed-${f.suffix}`, runId: f.run.id, sequence: 800, toStatus: "EMAIL_VERIFIED", stage: "placement_fulfillment", eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED", payload: { schemaVersion: "fulfillment-verification-artifact-consumption/v1", artifactId: f.artifactId, workRef: "an-older-work" }, writerId: "platform-run-service", sourceLane: "VNEXT" } });
      await refused(f, "EMAIL_VERIFICATION_ARTIFACT_REUSED");
    });

    it("lets exactly one of many concurrent admissions through, for one fulfillment and across runs", async () => {
      const f = await h.fixture();
      const same = await Promise.allSettled(Array.from({ length: 5 }, () => h.admit(f)));
      expect(same.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(await h.intents(f)).toBe(1);

      const origin = await h.fixture();
      const others: Seeded[] = [];
      for (let i = 0; i < 3; i += 1) others.push(await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, shared: origin, destination: origin.artifactValue }));
      const sharedAttempts = await prisma.placementConveyorAttempt.findMany({ where: { id: { in: others.map((item) => item.attempt.id) } }, select: { adapterVersionId: true } });
      expect(sharedAttempts).toHaveLength(3);
      expect(new Set(sharedAttempts.map((attempt) => attempt.adapterVersionId)).size).toBe(1);
      expect(sharedAttempts[0]!.adapterVersionId).not.toBeNull();
      const across = await Promise.allSettled([origin, ...others].map((item) => h.admit(item)));
      expect(across.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      for (const result of across) if (result.status === "rejected") expect(String((result.reason as Error).message)).toMatch(/EMAIL_VERIFICATION_ARTIFACT_(REUSED|CLAIM_CONFLICT)|FULFILLMENT_EVENT_CONFLICT/);
      expect(await prisma.platformRunEvent.count({ where: { id: verificationArtifactClaimEventId(origin.artifactId) } })).toBe(1);
    });
  });

  // ------------------------------------------------------------------------------------------------------------------
  // The authority's own checks before admission, and the issue and consume ends of the artifact
  // ------------------------------------------------------------------------------------------------------------------
  describe("the authority, issue and consume", () => {
    it.each([
      ["no artifact ref or value", { artifactRef: undefined, value: undefined }],
      ["a ref that is not 24 lowercase hex", { artifactRef: "F".repeat(24) }],
      ["an empty value", { value: "" }],
      ["a value over 4096 characters", { value: `https://x.test/${"a".repeat(4_096)}` }],
      ["a value that is not a string", { value: 482913 }],
    ] as const)("refuses %s with EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED before writing anything", async (_label, overrides) => {
      const f = await h.fixture();
      const before = await prisma.platformRunEvent.count({ where: { runId: f.run.id } });
      const error = await h.admitViaAuthority(f, overrides).then(() => null, (caught: unknown) => caught as Error & { getStatus?: () => number });
      expect(error?.message).toBe("EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED");
      expect(error?.getStatus?.()).toBe(409);
      expect(await prisma.platformRunEvent.count({ where: { runId: f.run.id } })).toBe(before);
      expect(await h.intents(f)).toBe(0);
    });

    it.each(["UNKNOWN", "KNOWN"] as const)("refuses every step on a VERIFY_EMAIL work whose fact is already settled, on the %s route: the context, the issue, the authority's admit, the binder and consume answer EMAIL_VERIFICATION_WORK_ALREADY_SETTLED and record nothing (PG-W5-R0-01)", async (route) => {
      h.setClock(NOW);
      const f = await h.fixture({ route, credentialFromOtherRun: route === "KNOWN" });
      await h.settleWork(f);
      const settled = "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED";
      await expect(h.context(f)).rejects.toMatchObject({ status: 409, message: settled });
      await expect(h.issue(f)).rejects.toMatchObject({ status: 409, message: settled });
      await expect(h.admitViaAuthority(f)).rejects.toMatchObject({ status: 409, message: settled });
      const refused = await h.admit(f).then(() => null, (error: unknown) => error as Error);
      expect(refused?.message).toMatch(settled);
      await expect(h.consume(f)).rejects.toMatchObject({ status: 409, message: settled });
      expect(await h.intents(f)).toBe(0);
      expect(await h.claim(f)).toBeNull();
      expect(await h.consumed(f)).toBeNull();
      expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: f.mailbox.lifecycle.id } })).toMatchObject({ status: "ACTIVE", consumedAt: null });
    });

    it("declares no dispatch for an admission that committed before its work's fact was settled: consume after the settlement is refused and writes no marker (PG-W5-R0-01)", async () => {
      h.setClock(NOW);
      const f = await h.fixture();
      await expect(h.admit(f)).resolves.toMatchObject({ status: "PREPARED" });
      await h.settleWork(f);
      await expect(h.consume(f)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
      expect(await h.consumed(f)).toBeNull();
    });

    it("answers a verification action of no product-fixed shape with a 409 before admission, recording nothing", async () => {
      const f = await h.fixture();
      const other = magicLinkState(f.site.id, f.domain, "f".repeat(24));
      const before = await prisma.platformRunEvent.count({ where: { runId: f.run.id } });
      const error = await h.admitViaAuthority(f, { pageState: other }).then(() => null, (caught: unknown) => caught as Error & { getStatus?: () => number });
      expect(error?.message).toBe("EMAIL_VERIFICATION_SHAPE_INVALID");
      expect(error?.getStatus?.()).toBe(409);
      expect(await prisma.platformRunEvent.count({ where: { runId: f.run.id } })).toBe(before);
      expect(await h.intents(f)).toBe(0);
    });

    it("admits through the authority with the binder, bound to the accepted intent's canonical origin", async () => {
      const f = await h.fixture();
      const admitted = await h.admitViaAuthority(f);
      expect(admitted).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT" });
      expect((await h.claim(f))!.payload).toMatchObject({ mutationIntentRef: admitted.mutationIntentRef, workRef: f.workRef, shape: "MAGIC_LINK" });
    });

    it("records a v2 ISSUED event with the reservation and site from the server context, once", async () => {
      const f = await h.fixture({ issued: "none" });
      await expect(h.issue(f)).resolves.toEqual({ artifactRef: f.artifactId, recorded: true });
      await expect(h.issue(f)).resolves.toEqual({ artifactRef: f.artifactId, recorded: false });
      const issued = await prisma.platformRunEvent.findUniqueOrThrow({ where: { id: verificationArtifactEventId(f.workRef, f.artifactId) } });
      expect(issued.payload).toEqual({ schemaVersion: "fulfillment-verification-artifact/v2", fulfillmentRef: f.fulfillmentRef, workRef: f.workRef, artifactId: f.artifactId, kind: "URL", reservationLifecycleId: f.mailbox.lifecycle.id, siteId: f.site.id });
      // On a route that admits both kinds, the same artifact recorded as the other kind is a conflict, not a second record.
      const known = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, issued: "none" });
      await expect(h.issue(known, "URL")).resolves.toMatchObject({ recorded: true });
      await expect(h.issue(known, "OTP")).rejects.toThrow("EMAIL_VERIFICATION_ARTIFACT_CONFLICT");
    });

    it("refuses to re-record an in-flight v1 artifact as v2 (fail closed across the upgrade)", async () => {
      const f = await h.fixture({ issued: "v1" });
      await expect(h.issue(f)).rejects.toThrow("EMAIL_VERIFICATION_ARTIFACT_CONFLICT");
    });

    it.each([
      ["a code when only the magic link is admitted", { declared: ["MAGIC_LINK"] as Shape[] }, "OTP", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED"],
      ["anything for a candidate that declared nothing", { declared: null }, "URL", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED"],
    ] as const)("never issues %s on the candidate route (D6)", async (_label, options, kind, code) => {
      const f = await h.fixture({ ...options, issued: "none" });
      await expect(h.issue(f, kind)).rejects.toThrow(code);
      expect(await prisma.platformRunEvent.count({ where: { runId: f.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } })).toBe(0);
    });

    it("issues either kind on a KNOWN route", async () => {
      const f = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, shape: "OTP", issued: "none" });
      await expect(h.issue(f, "OTP")).resolves.toMatchObject({ recorded: true });
    });

    it("refuses consume before admission, and consumes an admitted artifact once", async () => {
      const f = await h.fixture();
      await expect(h.consume(f)).rejects.toThrow("EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED");
      expect(await h.consumed(f)).toBeNull();
      await h.admit(f);
      await expect(h.consume(f)).resolves.toEqual({ artifactRef: f.artifactId, claimed: true });
      await expect(h.consume(f)).resolves.toEqual({ artifactRef: f.artifactId, claimed: false });
      expect(await prisma.platformRunEvent.count({ where: { id: verificationArtifactConsumedEventId(f.workRef, f.artifactId) } })).toBe(1);
    });

    it("refuses consume of an artifact claimed for another work", async () => {
      const first = await h.fixture();
      await h.admit(first);
      const second = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, shared: first, destination: first.artifactValue });
      await expect(h.consume(second)).rejects.toThrow("EMAIL_VERIFICATION_ARTIFACT_REUSED");
      expect(await h.consumed(second)).toBeNull();
    });

    it.each(["SETTLED", "CANCELLED", "RECONCILIATION_REQUIRED"] as const)("refuses consume once the admitted intent is %s", async (status) => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      await prisma.placementMutationIntent.update({ where: { id: intent.id }, data: { status } });
      await expect(h.consume(f)).rejects.toThrow("EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED");
      expect(await h.consumed(f)).toBeNull();
    });
  });

  // ------------------------------------------------------------------------------------------------------------------
  // Settlement proof (design 4.6; lane 105bea3 + a4b1aca; LEAD DECISIONS D1)
  // ------------------------------------------------------------------------------------------------------------------
  describe("settlement of a completed verification", () => {
    /** The page the worker observes after its navigation: a NEW observation of the same session, reporting verified. */
    const resultPage = (f: Seeded, overrides: { generation?: number; credentialPath?: "NONE" | "FRESH" | "EXISTING_ACCOUNT"; capturedAt?: string; observationId?: string; verified?: boolean; siteId?: string } = {}) => {
      const admitted = f.current;
      return baseState(overrides.siteId ?? admitted.site.siteId, admitted.site.canonicalHost, {
        observationId: overrides.observationId ?? `obs-result-${f.suffix}`,
        capturedAt: overrides.capturedAt ?? new Date(Date.parse(admitted.capturedAt) + 2_000).toISOString(),
        session: { ...admitted.session, contextGeneration: overrides.generation ?? admitted.session.contextGeneration, credentialPath: overrides.credentialPath ?? admitted.session.credentialPath, auth: "UNPROVEN", emailVerification: overrides.verified === false ? "PENDING" : "VERIFIED" },
        progress: { ...admitted.progress, businessCheckpoint: overrides.verified === false ? "EMAIL_VERIFICATION_REQUIRED" : "EMAIL_VERIFIED", materialTransition: true },
      });
    };
    const settle = (f: Seeded, intentId: string, pageState: StructuredPageState, options: { workRef?: string; artifactRef?: string; fulfillmentRef?: string } = {}) => prisma.$transaction((tx) => emailVerificationFactWithProofTx(tx, {
      runId: f.run.id, workRef: options.workRef ?? f.workRef, fulfillmentRef: options.fulfillmentRef ?? f.fulfillmentRef, now: NOW,
      fact: { kind: "EMAIL_VERIFICATION_COMPLETED", pageState, mutationIntentRef: intentId, artifactRef: options.artifactRef ?? f.artifactId },
    }));
    const lifecycle = (f: Seeded) => prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: f.mailbox.lifecycle.id } });
    const unproven = { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT", diagnosticRef: "email-verification-effect-unproven" };

    it("accepts a new observation of the same session after the declared dispatch, and marks the reservation consumed (D1)", async () => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      await h.consume(f);
      await expect(settle(f, intent.id, resultPage(f))).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      const after = await lifecycle(f);
      expect(after).toMatchObject({ status: "CONSUMED", cancelledAt: null });
      expect(after.consumedAt?.toISOString()).toBe(NOW.toISOString());
      // The consumed reservation has ended for any later wait or binding.
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    });

    it.each([
      ["an observation after admission but before any dispatch", { dispatch: false }],
      ["the admitted observation itself", { observation: "admitted" }],
      ["a page captured before the admitted one", { earlier: true }],
      ["a page from another browser session", { generation: 99 }],
      ["a page with another credential path", { credentialPath: "EXISTING_ACCOUNT" }],
      ["a page of another site", { otherSite: true }],
      ["a page that does not report verified", { verified: false }],
      ["a completion settled under another work", { otherWork: true }],
      ["a completion naming another artifact", { otherArtifact: true }],
      ["a completion for another fulfillment", { otherFulfillment: true }],
    ] as const)("turns %s into an uncertain dispatch and leaves the reservation untouched", async (_label, variant) => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      if (!("dispatch" in variant)) await h.consume(f);
      const otherSite = "otherSite" in variant ? await prisma.site.create({ data: { url: `https://s${f.suffix}.ec-durable.example.test`, domain: `s${f.suffix}.ec-durable.example.test`, status: "active", automationAllowed: true, permissionSource: "synthetic" } }) : null;
      const page = resultPage(f, {
        ...("observation" in variant ? { observationId: f.current.observationId } : {}),
        ...("earlier" in variant ? { capturedAt: new Date(Date.parse(f.current.capturedAt) - 1_000).toISOString() } : {}),
        ...("generation" in variant ? { generation: variant.generation } : {}),
        ...("credentialPath" in variant ? { credentialPath: variant.credentialPath } : {}),
        ...("verified" in variant ? { verified: false } : {}),
        ...(otherSite ? { siteId: otherSite.id } : {}),
      });
      const settled = await settle(f, intent.id, page, {
        ...("otherWork" in variant ? { workRef: `work_other_${f.suffix}` } : {}),
        ...("otherArtifact" in variant ? { artifactRef: "ffffffffffffffffffffffff" } : {}),
        ...("otherFulfillment" in variant ? { fulfillmentRef: `fulfillment:other-${f.suffix}` } : {}),
      });
      expect(settled).toMatchObject({ ...unproven, mutationIntentRef: intent.id });
      expect(await lifecycle(f)).toMatchObject({ status: "ACTIVE", consumedAt: null });
    });

    it.each([
      ["EXPIRED by the sweeper", { status: "EXPIRED", expiredAt: NOW }],
      ["CANCELLED by a cleanup", { status: "CANCELLED", cancelledAt: NOW }],
      ["CONSUMED already", { status: "CONSUMED", consumedAt: new Date(NOW.getTime() - 1_000) }],
    ] as const)("downgrades a proven completion whose reservation is %s at settlement, never throwing (D1)", async (_label, data) => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      await h.consume(f);
      await prisma.registrationMailReservationLifecycle.update({ where: { id: f.mailbox.lifecycle.id }, data });
      await expect(settle(f, intent.id, resultPage(f))).resolves.toMatchObject({ ...unproven, mutationIntentRef: intent.id });
      expect(await lifecycle(f)).toMatchObject({ status: data.status });
    });

    it("consumes a reservation once: a second proven completion for it is downgraded", async () => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      await h.consume(f);
      await expect(settle(f, intent.id, resultPage(f))).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED" });
      await expect(settle(f, intent.id, resultPage(f, { observationId: `obs-again-${f.suffix}` }))).resolves.toMatchObject(unproven);
    });

    // REG-W4-R0-02: KNOWN keeps adapter-identity authority, but its completion goes through the same proof (A4, D7).
    it.each(["MAGIC_LINK", "OTP"] as const)("settles a KNOWN-route %s through the same proof: unproven before the dispatch marker, proven once after it with the reservation CONSUMED, a second completion downgraded", async (shape) => {
      const f = await h.fixture({ route: "KNOWN", shape, credentialFromOtherRun: true });
      const intent = await h.admit(f);
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: intent.id } })).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED", runId: f.run.id });
      await expect(settle(f, intent.id, resultPage(f))).resolves.toMatchObject({ ...unproven, mutationIntentRef: intent.id });
      expect(await lifecycle(f)).toMatchObject({ status: "ACTIVE", consumedAt: null });
      await h.consume(f);
      await expect(settle(f, intent.id, resultPage(f))).resolves.toMatchObject({ kind: "EMAIL_VERIFICATION_COMPLETED", mutationIntentRef: intent.id, artifactRef: f.artifactId });
      const after = await lifecycle(f);
      expect(after).toMatchObject({ status: "CONSUMED", cancelledAt: null });
      expect(after.consumedAt?.toISOString()).toBe(NOW.toISOString());
      await expect(settle(f, intent.id, resultPage(f, { observationId: `obs-again-${f.suffix}` }))).resolves.toMatchObject({ ...unproven, mutationIntentRef: intent.id });
      await expect(h.context(f)).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    });

    it("downgrades a completion whose intent is no longer open", async () => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      await h.consume(f);
      await prisma.placementMutationIntent.update({ where: { id: intent.id }, data: { status: "RECONCILIATION_REQUIRED" } });
      await expect(settle(f, intent.id, resultPage(f))).resolves.toMatchObject(unproven);
      expect(await lifecycle(f)).toMatchObject({ status: "ACTIVE", consumedAt: null });
    });

    it("never lets a reconciliation report the verification as done", async () => {
      const f = await h.fixture();
      const reconcile = (outcome: "EFFECT_EXISTS" | "EFFECT_ABSENT" | "INDETERMINATE") => prisma.$transaction((tx) => emailVerificationFactWithProofTx(tx, { runId: f.run.id, workRef: f.workRef, fulfillmentRef: f.fulfillmentRef, now: NOW, fact: {
        kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome, pageState: f.current, publicUrl: null,
      } }));
      await expect(reconcile("EFFECT_EXISTS")).resolves.toMatchObject({ kind: "RECONCILIATION_COMPLETED", outcome: "INDETERMINATE" });
      await expect(reconcile("EFFECT_ABSENT")).resolves.toMatchObject({ outcome: "EFFECT_ABSENT" });
      await expect(reconcile("INDETERMINATE")).resolves.toMatchObject({ outcome: "INDETERMINATE" });
      expect(await lifecycle(f)).toMatchObject({ status: "ACTIVE", consumedAt: null });
    });
  });

  // ------------------------------------------------------------------------------------------------------------------
  // Concurrency and interleavings (LEAD DECISIONS D9, D10, D11)
  // ------------------------------------------------------------------------------------------------------------------
  describe("concurrency", () => {
    const status = (error: unknown) => typeof (error as { getStatus?: unknown })?.getStatus === "function" ? (error as { getStatus: () => number }).getStatus() : 500;

    it("lets exactly one of N parallel worker admits through the authority: one PREPARED intent, one claim, the rest refused 409 or 500, nothing consumed (D10)", async () => {
      const f = await h.fixture();
      const results = await Promise.allSettled(Array.from({ length: 6 }, () => h.admitViaAuthority(f)));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      for (const result of results) {
        if (result.status !== "rejected") continue;
        // 409 for the authority's own unresolved check; 500 for admission's plain Error or a serialization abort.
        expect([409, 500]).toContain(status(result.reason));
        expect(String((result.reason as Error).message)).not.toContain(SECRET_TOKEN);
      }
      expect(await prisma.placementMutationIntent.count({ where: { runId: f.run.id, operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED" } })).toBe(1);
      expect(await h.intents(f)).toBe(1);
      expect(await prisma.platformRunEvent.count({ where: { runId: f.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED" } })).toBe(1);
      expect(await prisma.platformRunEvent.count({ where: { runId: f.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(0);
      expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: f.mailbox.lifecycle.id } })).toMatchObject({ status: "ACTIVE", consumedAt: null });
    });

    it("never writes a dispatch marker before the claim, whichever of admit and consume runs first (D11)", async () => {
      for (let round = 0; round < 4; round += 1) {
        const f = await h.fixture();
        const [admitted, consumed] = await Promise.allSettled([h.admit(f), h.consume(f)]);
        const claimEvent = await h.claim(f);
        const marker = await h.consumed(f);
        if (consumed.status === "fulfilled") {
          expect(admitted.status).toBe("fulfilled");
          expect(claimEvent && marker && claimEvent.sequence < marker.sequence).toBe(true);
        } else {
          expect(String((consumed.reason as Error).message)).toMatch(/EMAIL_VERIFICATION_ARTIFACT_NOT_ADMITTED|FULFILLMENT_EVENT_CONFLICT|serializ|could not|P2034/u);
          expect(marker).toBeNull();
        }
        if (admitted.status === "rejected") expect(claimEvent).toBeNull();
      }
    });

    it("never settles a completion without the dispatch marker, whichever of consume and settlement runs first (D11)", async () => {
      for (let round = 0; round < 4; round += 1) {
        const f = await h.fixture();
        const intent = await h.admit(f);
        const page = baseState(f.site.id, f.domain, {
          observationId: `obs-race-${f.suffix}`, capturedAt: new Date(Date.parse(f.current.capturedAt) + 1_000).toISOString(),
          session: { ...f.current.session, emailVerification: "VERIFIED" }, progress: { ...f.current.progress, businessCheckpoint: "EMAIL_VERIFIED", materialTransition: true },
        });
        const [, settled] = await Promise.allSettled([
          h.consume(f),
          prisma.$transaction((tx) => emailVerificationFactWithProofTx(tx, { runId: f.run.id, workRef: f.workRef, fulfillmentRef: f.fulfillmentRef, now: NOW, fact: { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page, mutationIntentRef: intent.id, artifactRef: f.artifactId } }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }),
        ]);
        const after = await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: f.mailbox.lifecycle.id } });
        if (settled.status === "fulfilled" && settled.value.kind === "EMAIL_VERIFICATION_COMPLETED") {
          expect(await h.consumed(f)).not.toBeNull();
          expect(after.status).toBe("CONSUMED");
        } else {
          expect(after).toMatchObject({ status: "ACTIVE", consumedAt: null });
        }
      }
    });

    it("lets the settlement and the expiry sweeper race on the reservation without a trigger error: it ends CONSUMED with a proven fact, or EXPIRED with a downgraded one (D1, D11)", async () => {
      for (let round = 0; round < 4; round += 1) {
        const f = await h.fixture();
        const intent = await h.admit(f);
        await h.consume(f);
        const page = baseState(f.site.id, f.domain, {
          observationId: `obs-sweep-${f.suffix}`, capturedAt: new Date(Date.parse(f.current.capturedAt) + 1_000).toISOString(),
          session: { ...f.current.session, emailVerification: "VERIFIED" }, progress: { ...f.current.progress, businessCheckpoint: "EMAIL_VERIFIED", materialTransition: true },
        });
        const proof = () => prisma.$transaction((tx) => emailVerificationFactWithProofTx(tx, { runId: f.run.id, workRef: f.workRef, fulfillmentRef: f.fulfillmentRef, now: NOW, fact: { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page, mutationIntentRef: intent.id, artifactRef: f.artifactId } }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        // The sweeper's own statement shape (registration mailbox lease recovery expireStale / lazy expiry).
        const sweep = () => prisma.registrationMailReservationLifecycle.updateMany({ where: { id: f.mailbox.lifecycle.id, status: { in: ["ACTIVE", "RESERVING"] } }, data: { status: "EXPIRED", expiredAt: NOW } });
        const [settled, swept] = await Promise.allSettled([proof(), sweep()]);
        expect(swept.status).toBe("fulfilled");
        if (settled.status === "rejected") {
          // A serialization abort is retryable and never a trigger error; the retry sees the sweep and downgrades.
          expect(String((settled.reason as Error).message)).not.toMatch(/lifecycle is terminal|transition is invalid/u);
          await expect(proof()).resolves.toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email-verification-effect-unproven" });
        }
        const after = await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: f.mailbox.lifecycle.id } });
        const final = settled.status === "fulfilled" ? settled.value.kind : "MUTATION_DISPATCH_UNCERTAIN";
        expect(after.status === "CONSUMED" ? final === "EMAIL_VERIFICATION_COMPLETED" : after.status === "EXPIRED" && final === "MUTATION_DISPATCH_UNCERTAIN").toBe(true);
      }
    });

    it("consumes a reservation once when two completions race for it", async () => {
      const f = await h.fixture();
      const intent = await h.admit(f);
      await h.consume(f);
      const page = (n: number) => baseState(f.site.id, f.domain, {
        observationId: `obs-twin-${n}-${f.suffix}`, capturedAt: new Date(Date.parse(f.current.capturedAt) + 1_000 + n).toISOString(),
        session: { ...f.current.session, emailVerification: "VERIFIED" }, progress: { ...f.current.progress, businessCheckpoint: "EMAIL_VERIFIED", materialTransition: true },
      });
      const results = await Promise.allSettled([1, 2].map((n) => prisma.$transaction((tx) => emailVerificationFactWithProofTx(tx, { runId: f.run.id, workRef: f.workRef, fulfillmentRef: f.fulfillmentRef, now: NOW, fact: { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: page(n), mutationIntentRef: intent.id, artifactRef: f.artifactId } }), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })));
      expect(results.filter((result) => result.status === "fulfilled" && result.value.kind === "EMAIL_VERIFICATION_COMPLETED")).toHaveLength(1);
      expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: f.mailbox.lifecycle.id } })).toMatchObject({ status: "CONSUMED" });
    });

    it("never offers a mailbox that already has an account on a site to that site again: one reservation per (mailbox, site) (D9)", async () => {
      const f = await h.fixture();
      const other = await h.fixture();
      const asOf = new Date().toISOString();
      // The fixture's mailbox becomes allocatable in every respect except its account on f's site.
      await prisma.emailAccount.update({ where: { id: f.mailbox.emailAccount.id }, data: { status: "available", imapHealthStatus: "READY", imapHealthCheckedAt: new Date(Date.now() - 60_000), imapHealthSecretRef: f.mailbox.emailAccount.secretRef } });
      const allocator = new PlatformRegistrationResourceAllocatorService(prisma as never, new PlatformFlagsService(new ConfigService({})), {} as never);
      const input = (domain: string) => ({ domain, registrationPlanHash: digest({ domain, kind: "plan-d9" }), purposeRevision: "d9-probe", expectedSelectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, asOf });
      const [own, foreign] = await Promise.all([allocator.preflight(input(f.domain)), allocator.preflight(input(other.domain))]);
      // Same pool, same instant: the only difference is f's mailbox, eligible for the other site and never for its own.
      expect(foreign.eligibilityCount - own.eligibilityCount).toBe(1);
      await prisma.emailAccount.update({ where: { id: f.mailbox.emailAccount.id }, data: { imapHealthStatus: null, imapHealthCheckedAt: null, imapHealthSecretRef: null } });
      // The same raw link under another reservation is another artifact, so the claim is per (reservation, value).
      expect(mailboxVerificationArtifactId(f.mailbox.executionOperationHash, f.artifactValue)).not.toBe(mailboxVerificationArtifactId(other.mailbox.executionOperationHash, f.artifactValue));
    });
  });

  // ------------------------------------------------------------------------------------------------------------------
  // The legacy-consumption index (migration 20260923100000, lane 78422c0) and the leak scan
  // ------------------------------------------------------------------------------------------------------------------
  // ------------------------------------------------------------------------------------------------------------------
  // Decision Q8 (read compatibility, served adapter rows): a KNOWN run whose stored adapter contract carries the served
  // emailVerification declaration admits only the shapes it proved, in the context and at ISSUED, and refuses the rest
  // with VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN. A contract without the field, or one that does not parse, keeps
  // main's both shapes (R1).
  // ------------------------------------------------------------------------------------------------------------------
  describe("a KNOWN run on a served adapter row (decision Q8)", () => {
    /** Re-points the KNOWN fixture's run and attempt at a new adapter version (approved versions are immutable): the
     * fixture's own contract with `emailVerification` inside the hashed body, as the served compiler stored it, or a
     * contract given as is. */
    async function servedAdapterVersion(f: Seeded, served: Readonly<{ emailVerification?: unknown; raw?: Record<string, unknown> }>) {
      const { contractHash: _mainHash, ...body } = adapterContract(f.domain);
      const servedBody = served.emailVerification === undefined ? body : { ...body, emailVerification: served.emailVerification };
      const contract = served.raw ?? { ...servedBody, contractHash: `sha256:${createHash("sha256").update(canonicalJson(servedBody)).digest("hex")}` };
      const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: f.attempt.id }, select: { adapterVersionId: true } });
      const current = await prisma.adapterVersion.findUniqueOrThrow({ where: { id: attempt.adapterVersionId! } });
      const version = await prisma.adapterVersion.create({ data: { id: `adapter-version-served-${f.suffix}`, adapterId: current.adapterId, version: current.version + 1, contract: contract as never, fingerprint: { contractHash: (contract as { contractHash?: unknown }).contractHash ?? null } as never } });
      await prisma.platformRun.update({ where: { id: f.run.id }, data: { adapterVersionId: version.id } });
      await prisma.placementConveyorAttempt.update({ where: { id: f.attempt.id }, data: { adapterVersionId: version.id } });
      return contract;
    }
    const issuedCount = (f: Seeded) => prisma.platformRunEvent.count({ where: { runId: f.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } });

    it("fixture check: the served contract parses with its declaration, and the main-shape contract without one", () => {
      expect(parseVNextSemanticAdapter(adapterContract("fixture.ec-durable.example.test"))?.emailVerification).toBeUndefined();
      const { contractHash: _hash, ...body } = adapterContract("fixture.ec-durable.example.test");
      const servedBody = { ...body, emailVerification: { declared: ["MAGIC_LINK", "OTP"], proven: ["MAGIC_LINK"] } };
      expect(parseVNextSemanticAdapter({ ...servedBody, contractHash: `sha256:${createHash("sha256").update(canonicalJson(servedBody)).digest("hex")}` })?.emailVerification)
        .toEqual({ declared: ["MAGIC_LINK", "OTP"], proven: ["MAGIC_LINK"] });
    });

    it("a declaration that proved only the magic link admits it alone: a code is never issued, a link is", async () => {
      h.setClock(NOW);
      const f = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, issued: "none" });
      await servedAdapterVersion(f, { emailVerification: { declared: ["MAGIC_LINK", "OTP"], proven: ["MAGIC_LINK"] } });
      await expect(h.context(f)).resolves.toMatchObject({ route: "KNOWN", admittedShapes: ["MAGIC_LINK"] });
      await expect(h.issue(f, "OTP")).rejects.toMatchObject({ status: 409, message: "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" });
      expect(await issuedCount(f)).toBe(0);
      await expect(h.issue(f, "URL")).resolves.toMatchObject({ recorded: true });
      expect(await issuedCount(f)).toBe(1);
    });

    it("a declaration that proved nothing admits nothing: nothing is issued", async () => {
      h.setClock(NOW);
      const f = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, issued: "none" });
      await servedAdapterVersion(f, { emailVerification: { declared: ["MAGIC_LINK"], proven: [] } });
      await expect(h.context(f)).resolves.toMatchObject({ route: "KNOWN", admittedShapes: [] });
      for (const kind of ["URL", "OTP"] as const) await expect(h.issue(f, kind)).rejects.toMatchObject({ status: 409, message: "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" });
      expect(await issuedCount(f)).toBe(0);
    });

    it("a declaration that proved both admits both", async () => {
      h.setClock(NOW);
      const f = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, issued: "none" });
      await servedAdapterVersion(f, { emailVerification: { declared: ["MAGIC_LINK", "OTP"], proven: ["MAGIC_LINK", "OTP"] } });
      await expect(h.context(f)).resolves.toMatchObject({ route: "KNOWN", admittedShapes: ["MAGIC_LINK", "OTP"] });
    });

    it.each([
      ["a main-shape contract without the field", {}],
      ["a contract that does not parse", { raw: { schemaVersion: "vnext-semantic-adapter/v1", exactDomain: "unparsable.example.test" } }],
    ] as const)("%s keeps main's both shapes (R1; admission still refuses an unparsable contract)", async (_label, served) => {
      h.setClock(NOW);
      const f = await h.fixture({ route: "KNOWN", credentialFromOtherRun: true, shape: "OTP", issued: "none" });
      await servedAdapterVersion(f, served);
      await expect(h.context(f)).resolves.toMatchObject({ route: "KNOWN", admittedShapes: ["MAGIC_LINK", "OTP"] });
      await expect(h.issue(f, "OTP")).resolves.toMatchObject({ recorded: true });
    });

    it("the candidate route is untouched by any adapter declaration: its codes stay the candidate codes", async () => {
      h.setClock(NOW);
      const f = await h.fixture({ declared: null, issued: "none" });
      await expect(h.issue(f, "URL")).rejects.toMatchObject({ status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED" });
    });
  });

  it("serves the binder's legacy-consumption lookup from the partial index, also on a generic plan", async () => {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL plan_cache_mode = force_generic_plan");
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      for (let i = 0; i < 7; i += 1) await tx.$queryRaw(Prisma.sql`SELECT id FROM "PlatformRunEvent" WHERE "eventType" = 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED' AND payload->>'artifactId' = ${"a".repeat(24)} LIMIT 1`);
      const plan = await tx.$queryRaw<Array<{ "QUERY PLAN": string }>>(Prisma.sql`EXPLAIN SELECT id FROM "PlatformRunEvent" WHERE "eventType" = 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED' AND payload->>'artifactId' = ${"a".repeat(24)} LIMIT 1`);
      expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("PlatformRunEvent_verification_consumed_artifact_idx");
    });
  });

  it("never persists the transient link, token or code in any text or json column of the database (runs last)", async () => {
    const sentinels = [SECRET_TOKEN, SECRET_CODE, "synthetic-pass"];
    const columns = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>(Prisma.sql`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'character', 'json', 'jsonb', 'ARRAY')
      ORDER BY table_name, column_name`);
    const tables = new Set(columns.map((column) => column.table_name));
    for (const table of ["PlatformRunEvent", "PlacementMutationIntent", "SiteAccountCredential", "RegistrationMailReservationLifecycle", "RegistrationMailReservationReceipt", "EmailAccount", "BudgetLedgerEntry"]) expect(tables).toContain(table);
    const scan = async (client: Prisma.TransactionClient | PrismaClient) => {
      const hits: string[] = [];
      for (const { table_name: table, column_name: column } of columns) {
        const rows = await client.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${table}" WHERE "${column}"::text LIKE ANY ($1::text[])`, sentinels.map((value) => `%${value}%`));
        if (rows[0]!.n) hits.push(`${table}.${column}=${rows[0]!.n}`);
      }
      return hits;
    };
    // The scan is not vacuous: a sentinel planted in an event payload is found, then rolled back.
    await prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.create({ data: { id: `run-leak-probe-${randomUUID().slice(0, 8)}`, idempotencyKey: `leak-probe-${randomUUID()}` } as never });
      await tx.platformRunEvent.create({ data: { id: `leak-probe-${randomUUID()}`, runId: run.id, sequence: 1, toStatus: "DISCOVERED", stage: "probe", eventType: "LEAK_PROBE", payload: { note: `x${SECRET_TOKEN}x` } } });
      expect((await scan(tx)).some((hit) => hit.startsWith("PlatformRunEvent.payload="))).toBe(true);
      throw new Error("LEAK_PROBE_ROLLBACK");
    }, { timeout: LEAK_SCAN_TIMEOUT_MS, maxWait: 10_000 }).catch((error: Error) => { if (error.message !== "LEAK_PROBE_ROLLBACK") throw error; });
    expect(await scan(prisma)).toEqual([]);
  }, LEAK_SCAN_TIMEOUT_MS);
});

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function freshLabel() { return `p2b${randomUUID().slice(0, 8)}`; }
function fixtureDomain(label: string) { return `${label}.ec-durable.example.test`; }

function baseState(siteId: string, domain: string, overrides: Partial<Omit<StructuredPageState, "hashes">>): StructuredPageState {
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: `obs-${randomUUID()}`, capturedAt: new Date(NOW.getTime() - 5_000).toISOString(),
    site: { siteId, canonicalHost: domain, location: { scheme: "https", origin: `https://${domain}`, path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
    evidence: [],
    ...overrides,
  };
  return parseCanonicalStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, null) });
}

/** The worker's synthesized magic-link action, bound to the artifact through the shared identity. */
function magicLinkState(siteId: string, domain: string, artifactId: string) {
  const identity = mailboxMagicLinkVerificationIdentity(artifactId);
  return baseState(siteId, domain, {
    actions: [{ actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef, navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: MAILBOX_MAGIC_LINK_NAVIGATION_PATH, pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true }, valueRef: null, semanticFamily: MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef] }],
    evidence: [{ ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  });
}

/** A code form on a VERIFICATION surface holding the one completed code control. */
function otpState(siteId: string, domain: string, empty = false) {
  const ref = `ev:${"e".repeat(64)}` as const;
  const control = (controlId: string, semanticRole: StructuredPageState["controls"][number]["semanticRole"], kind: "INPUT" | "BUTTON") => ({
    controlId, surfaceId: "code-form", kind, ariaRole: kind === "BUTTON" ? "button" as const : "textbox" as const, accessibleName: null,
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole,
    labelHash: `sha256:${"c".repeat(64)}` as const, required: kind === "INPUT", disabled: false, completion: kind === "INPUT" ? empty ? "EMPTY" as const : "SATISFIED" as const : "UNKNOWN" as const,
    capabilities: kind === "BUTTON" ? ["CLICK" as const] : ["FILL" as const], validation: [],
  });
  return baseState(siteId, domain, {
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "CODE_AVAILABLE" },
    surfaces: [{ surfaceId: "code-form", role: "VERIFICATION", formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: "/verify-email", active: true, blockers: [], readiness: { required: 1, satisfied: empty ? 0 : 1, blocking: empty ? 1 : 0, commitAvailable: !empty }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [ref] } }],
    controls: [control("code", "EMAIL_VERIFICATION_CODE", "INPUT"), control("verify", "UNKNOWN", "BUTTON")],
    actions: [
      { actionId: "fill-code", tool: "FILL", controlId: "code", navigationRef: null, navigation: null, valueRef: "EMAIL_VERIFICATION_CODE", semanticFamily: "FILL:EMAIL_VERIFICATION_CODE", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [ref] },
      { actionId: "verify", tool: "CLICK", controlId: "verify", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:VERIFICATION", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [ref] },
    ],
    evidence: [{ ref, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  });
}

/** A staged ACCOUNT_REQUIRED candidate whose registration fills EMAIL, optionally declaring verification shapes. */
function candidateContract(exactDomain: string, declared: Shape[] | null) {
  const body: Record<string, unknown> = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, exactDomain, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    planningMode: "STAGED", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-ec-p2b", manifestHash: digest({ exactDomain, kind: "manifest" }), snapshotHash: digest({ exactDomain, kind: "snapshot" }),
      aggregatePackageHash: digest({ exactDomain, kind: "aggregate" }), packages: [{ id: "package-ec-p2b", packageHash: digest({ exactDomain, kind: "package" }) }],
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1,
    },
    entrypoints: { register: `https://${exactDomain}/register` },
    routes: {
      REGISTRATION: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", evidenceReferenceId: "ref-email" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
        { tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:REGISTRATION", evidenceReferenceId: "ref-submit" },
      ],
    },
    ...(declared ? { emailVerification: { shapes: declared } } : {}),
    unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digest(body)}`;
  return { ...body, candidateHash, candidateRef: `adapter-candidate-draft:${digest({ ...body, candidateHash })}` } as Record<string, unknown> & { candidateHash: string; candidateRef: string };
}

/** A compiled ACCOUNT_REQUIRED semantic adapter (KNOWN route); no e-mail verification capability (A4: not ported). */
function adapterContract(domain: string) {
  const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
  const body: Record<string, unknown> = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: domain, accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef: "adapter-candidate:fixture", publicEvidenceId: "public-evidence:fixture",
    entrypoints: { register: `https://${domain}/register`, login: `https://${domain}/login`, placement: `https://${domain}/settings/profile` },
    routes: {
      REGISTRATION: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FILL:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FILL:PASSWORD"), action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
      LOGIN: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FILL:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FILL:PASSWORD"), action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
      PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FILL:WEBSITE"), action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT")],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` } as Record<string, unknown> & { contractHash: string };
}

function canonicalJson(value: unknown): string { return JSON.stringify(sortValue(value)); }
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue((value as Record<string, unknown>)[key])]));
  return value;
}
