import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import type { PrismaClient } from "@prisma/client";
import { computeStructuredPageStateHashes, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, mailboxMagicLinkVerificationIdentity, toSafeAccessibleName, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { AuditService } from "../../../common/audit.service";
import { PlacementReadService } from "../../../placements/placement-read.service";
import { ProjectsService } from "../../../projects/projects.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "../../platform-conveyor.service";
import { DomainJourneyService } from "../../platform-domain-journey.service";
import { PlatformFlagsService } from "../../platform-flags";
import { PlatformFulfillmentEmailVerificationService } from "../../platform-fulfillment-email-verification.service";
import { PlatformFulfillmentRegistrationResourceService } from "../../platform-fulfillment-registration-resource.service";
import { PrismaMutationAdmission } from "../../platform-mutation-admission";
import { PlatformFulfillmentMutationAuthority, PrismaPlacementFulfillmentRepository } from "../../platform-placement-fulfillment-durable";
import { AdapterResolverService } from "../../platform-resolver";
import { PlatformRunService } from "../../platform-run.service";
import { ProductionMailBroker } from "../../production-mail-broker";
import type { RelevantSeedWrites } from "./seed-writes";

/**
 * Consumer half of the W3C producer-to-consumer proof. Test support only; no production code imports it.
 *
 * Adapted copies of the integrated candidate-route chain helpers of
 * platform-vnext-candidate-email-verification.postgres.test.ts (P2B, merged at 5e90dde), because test files must not
 * import each other. The one deliberate difference: the route is NOT built by the test. The REAL AdapterResolverService
 * answers both the project journey (ProjectsService.start -> DomainJourneyService) and the conveyor's own
 * PlatformConveyorService.processNext, which records the selected route on the attempt, creates and binds the run and
 * hands it to the durable fulfillment. So the candidate the chain runs is whatever the resolver selects from
 * PostgreSQL (P9 review F10: not a replica of its query).
 *
 * Writes to the models the M1 writer-ownership guard registers come from the test file (seed-writes.ts).
 *
 * Not product code here, as in the repro: the browser (page states are supplied as the worker reports them), the IMAP
 * backend behind ProductionMailBroker (an in-memory inbox, no network, no mailbox secret) and the registration resource
 * rows that the provisioning service would write (seeded directly, so no secret store is touched). The CAPTCHA key in
 * the config is the repro's non-functional placeholder: it is never sent, no state here carries a CAPTCHA blocker and no
 * provider client is constructed.
 */

export const CHAIN_WORKER_ID = "ec-w3c-worker";
/** Every mailed token starts with this prefix, so a log line can be leak-scanned for it. */
export const SYNTHETIC_TOKEN_PREFIX = "synthetic-w3c-";

type Site = { id: string; domain: string };

export async function startCandidateRouteChain(prisma: PrismaClient, site: Site, writes: RelevantSeedWrites) {
  const suffix = randomUUID();
  const domain = site.domain;
  const project = await prisma.project.create({ data: { number: `ec-w3c-${suffix}`, targetUrl: "https://target.ec-consumer.example.test", requiredLinks: 1, maxBudgetUsd: 1 } });
  const target = await prisma.targetLink.create({ data: { projectId: project.id, url: project.targetUrl, linkFormat: "plain_url" } });
  // Same synthetic cost configuration as the integrated repro chain and platform-domain-journey.postgres.test.ts.
  const config = new ConfigService({
    BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
    VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
    CAPTCHA_PROVIDER: "capmonster", CAPMONSTER_API_KEY: "synthetic-never-sent", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.03",
  });
  const flags = new PlatformFlagsService(config);
  const resolver = new AdapterResolverService(prisma as never, flags, config);
  const runtime = { inspect: async () => ({ ready: true, blockers: [] as string[] }), inspectExactAuthority: async () => ({ ready: true, blockers: [] as string[] }) };
  const deliveredWork: string[] = [];
  const conveyorJobs: Array<{ conveyorId: string; attemptId: string }> = [];
  const queue = {
    addFulfillmentWorkJob: async (workRef: string) => { deliveredWork.push(workRef); },
    addPlacementConveyorJob: async (conveyorId: string, attemptId: string) => { conveyorJobs.push({ conveyorId, attemptId }); },
  };
  const conveyorRepository = new PlatformConveyorRepository(prisma as never);
  const runs = new PlatformRunService(prisma as never, flags);
  const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date(), config);
  const conveyors = new PlatformConveyorService(conveyorRepository, runs, queue as never, flags, resolver, fulfillment, runtime as never, config);
  const journeys = new DomainJourneyService(prisma as never, resolver, {} as never, conveyors, config);
  const audit = new AuditService(prisma as never, { markWritten() {} } as never);
  const projects = new ProjectsService(prisma as never, audit, {} as never, { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver, config, journeys, runtime as never);

  // What the resolver selects for this site right now, read-only (the same call the journey and the conveyor make).
  const resolved = await resolver.resolveConveyorRoute({ domain, siteId: site.id, entityId: target.id, automationAllowed: true, humanGates: [] });
  await projects.start(project.id, undefined, { journeyDomain: domain });
  const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: target.id }, include: { attempts: true } });
  if (conveyor.attempts.length !== 1) throw new Error(`fixture expected one conveyor attempt, found ${conveyor.attempts.length}`);
  // The conveyor job the queue would deliver: claim, resolve (real resolver), record the route, create and bind the
  // run, ensure the durable fulfillment.
  const processed = await conveyors.processNext(conveyor.id, conveyor.attempts[0]!.id);
  const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: conveyor.attempts[0]!.id } });
  if (!attempt.platformRunId) throw new Error(`fixture conveyor attempt has no run: ${JSON.stringify(processed)}`);
  const run = await prisma.platformRun.findUniqueOrThrow({ where: { id: attempt.platformRunId } });

  const admissions = new PrismaMutationAdmission(prisma as never, config, flags);
  const authority = new PlatformFulfillmentMutationAuthority(prisma as never, config, admissions);
  const workerId = CHAIN_WORKER_ID;
  async function claimNext(kind: string, claimingWorkerId = workerId) {
    const requests = await prisma.platformRunEvent.findMany({ where: { runId: run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" }, take: 1 });
    const request = requests[0];
    const work = (request?.payload as { work?: { kind?: string; ref?: string; generation?: number } } | undefined)?.work;
    if (!request || work?.kind !== kind || !work.ref) throw new Error(`fixture expected next work ${kind}, found ${work?.kind ?? "none"}`);
    const claimed = await fulfillment.claim(work.ref, claimingWorkerId);
    return { workRef: work.ref, generation: work.generation!, claimed };
  }
  async function settle(work: { workRef: string; generation: number }, fact: Record<string, unknown>, settlingWorkerId = workerId) {
    const now = new Date().toISOString();
    const receipt = { schemaVersion: "fulfillment-worker-receipt/v1", workRef: work.workRef, generation: work.generation, startedAt: now, finishedAt: now, fact } as unknown as FulfillmentWorkerReceipt;
    return fulfillment.settle(work.workRef, settlingWorkerId, receipt);
  }
  const registrationResources = new PlatformFulfillmentRegistrationResourceService(prisma as never, fulfillment, {} as never, {} as never);
  const mailbox = syntheticMailbox(domain);
  const broker = new ProductionMailBroker(mailbox.backend as never, async () => [domain]);
  const emailVerification = new PlatformFulfillmentEmailVerificationService(fulfillment, broker);
  return { prisma, writes, project, target, site, domain, resolved, processed, conveyor, attempt, run, fulfillment, authority, workerId, deliveredWork, conveyorJobs, claimNext, settle, registrationResources, emailVerification, mailbox };
}

export type CandidateRouteChain = Awaited<ReturnType<typeof startCandidateRouteChain>>;

/** In-memory stand-in for the IMAP backend behind ProductionMailBroker: no network, no mailbox secret. It answers the
 * newest message delivered since the reservation's freshness bound, as the IMAP pass would, and counts every poll so a
 * test can prove that a refusal came before any poll. Tokens and codes are synthetic. */
export function syntheticMailbox(domain: string) {
  let inbox: Array<{ kind: "link"; url: string; recipient: string; receivedAt: Date } | { kind: "otp"; otp: string; recipient: string; receivedAt: Date }> = [];
  let polls = 0;
  const backend = {
    reserve: async () => { throw new Error("SYNTHETIC_MAILBOX_RESERVE_NOT_USED"); },
    waitForVerification: async (input: { since: Date }) => {
      polls += 1;
      const message = inbox.filter((item) => item.receivedAt >= input.since).at(-1);
      return message ?? { kind: "timeout" as const, reason: "no_related_verification_message" };
    },
    waitForMagicLink: async () => { polls += 1; return null; },
    release: async () => undefined,
    recordHealth: async () => undefined,
    validateRedirect: async (input: { url: string; allowedHosts: string[] }) => input.allowedHosts.includes(new URL(input.url).hostname),
  };
  return {
    backend,
    polls: () => polls,
    deliverLink(recipient: string) {
      const url = `https://${domain}/verify-email?token=${SYNTHETIC_TOKEN_PREFIX}${randomUUID()}`;
      inbox.push({ kind: "link", url, recipient, receivedAt: new Date() });
      return url;
    },
    deliverCode(recipient: string, otp: string) { inbox.push({ kind: "otp", otp, recipient, receivedAt: new Date() }); },
    reset() { inbox = []; },
  };
}

/** Drives the durable chain from the first observation to a claimed VERIFY_EMAIL work: OBSERVE, REGISTER admitted on
 * the selected candidate's route, the submit marked, REGISTRATION_COMPLETED{verificationRequired:true}. */
export async function registerUntilPendingEmail(chain: CandidateRouteChain, pendingObservedAt = new Date(), reservationMs = 40 * 60_000) {
  const observe = await chain.claimNext("OBSERVE_CURRENT_STATE");
  await chain.settle(observe, { kind: "OBSERVATION_COMPLETED", pageState: registrationState(chain, "observe", false), accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null });
  const register = await chain.claimNext("REGISTER");
  const resources = await seedRegistrationResources(chain, reservationMs);
  const admitted = await chain.authority.admit({ workRef: register.workRef, workerId: chain.workerId, selectedActionId: "submit-registration", pageState: registrationState(chain, "submit", true) });
  await chain.registrationResources.markSubmitted({ workRef: register.workRef, workerId: chain.workerId, credentialId: resources.credential.id, mutationIntentRef: admitted.mutationIntentRef });
  // The worker's REGISTRATION_COMPLETED for a "check your inbox" page with a reserved mailbox.
  await chain.settle(register, {
    kind: "REGISTRATION_COMPLETED", pageState: pendingEmailState(chain, pendingObservedAt), credentialRef: resources.credential.id, mailboxLeaseRef: resources.lifecycle.id,
    authStateRef: `fulfillment_auth_${hex("auth-state", resources.credential.id).slice(0, 40)}`, mutationIntentRef: admitted.mutationIntentRef, verificationRequired: true,
  });
  const verify = await chain.claimNext("VERIFY_EMAIL");
  return { resources, registrationIntentRef: admitted.mutationIntentRef, registerAdmission: admitted, verify, verifyClaim: verify.claimed };
}

export type PendingEmailFlow = Awaited<ReturnType<typeof registerUntilPendingEmail>>;

/** Narrows the service's answer to an issued artifact (a TIMEOUT here would be a fixture error). */
export function issuedArtifact(result: Awaited<ReturnType<PlatformFulfillmentEmailVerificationService["wait"]>>) {
  if (result.kind === "TIMEOUT") throw new Error("fixture expected an issued verification artifact");
  return result as Readonly<{ kind: "URL" | "OTP"; artifactId: string; url?: string; otp?: string; admittedShapes?: readonly string[] }>;
}

export async function latestFulfillmentState(chain: CandidateRouteChain) {
  const event = await chain.prisma.platformRunEvent.findFirstOrThrow({ where: { runId: chain.run.id, eventType: "FULFILLMENT_STATE" }, orderBy: { sequence: "desc" } });
  return (event.payload as { state: Record<string, unknown> }).state;
}

export async function latestRequestedWork(chain: CandidateRouteChain) {
  const event = await chain.prisma.platformRunEvent.findFirstOrThrow({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" } });
  return (event.payload as { work: { kind: string; ref: string; generation: number } }).work;
}

export async function eventCount(chain: CandidateRouteChain, eventType: string) {
  return chain.prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType } });
}

export async function intentCount(chain: CandidateRouteChain, operation: string) {
  return chain.prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: operation as never } });
}

/** Rows that PlatformFulfillmentRegistrationResourceService.bind would leave behind for a mailbox-backed registration,
 * seeded directly so no provisioning secret store is touched. Synthetic recipient on a reserved test name. */
export async function seedRegistrationResources(chain: CandidateRouteChain, reservationMs = 40 * 60_000) {
  const { prisma, writes, site, domain, run } = chain;
  const suffix = randomUUID();
  const planHash = hex("registration-plan", suffix);
  const bindingHash = hex("mailbox-binding", suffix);
  const ownerIdentity = `fulfillment_owner_${hex("owner", suffix).slice(0, 24)}`;
  const recipient = `ec-w3c-${suffix}@mailbox.example.test`;
  const fulfillmentRef = await currentFulfillmentRef(chain);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 40 * 60_000);
  const emailAccount = await prisma.emailAccount.create({ data: { email: recipient, provider: "synthetic", status: "available", secretRef: `synthetic-mailbox-ref:${suffix}` } });
  const lease = await writes.registrationMailboxLease({ ownerIdentity, domain, siteId: site.id, registrationPlanHash: planHash, emailAccountId: emailAccount.id, expiresAt, sourceLane: "VNEXT", runId: run.id });
  const allocation = await writes.registrationMailboxAllocationReceipt({
    schemaVersion: "registration-mailbox-allocation/v1", ownerIdentity, domain, siteId: site.id, registrationPlanHash: planHash, emailAccountId: emailAccount.id,
    leaseId: lease.id, selectionPolicyRevision: "synthetic", selectionRank: 0, allocationHash: hex("allocation", suffix), sourceLane: "VNEXT", runId: run.id,
  });
  const executionOperationHash = hex("execution-operation", suffix);
  const reservationExpiresAt = new Date(now.getTime() + reservationMs);
  const reservation = await prisma.registrationMailReservationReceipt.create({ data: {
    schemaVersion: "registration-mail-reservation/v1", domain, manifestHash: hex("m", suffix), authorityHash: hex("a", suffix), snapshotHash: hex("s", suffix),
    registrationPlanHash: planHash, siteId: site.id, mailboxBindingHash: bindingHash, emailAccountId: emailAccount.id, recipientHash: hex("recipient", recipient),
    executionOperationHash, purposeRevision: `vnext-registration:${run.id}`, policyRevision: "registration-mail-reservation-v1",
    freshnessAfter: new Date(now.getTime() - 1_000), allowedHosts: [domain], allowedHostsHash: hex("hosts", domain), expiresAt: reservationExpiresAt, reservationHash: hex("reservation", suffix),
  } });
  const lifecycle = await prisma.registrationMailReservationLifecycle.create({ data: {
    receiptId: reservation.id, executionOperationHash, status: "ACTIVE", brokerReservationId: `broker-${suffix}`, expiresAt: reservationExpiresAt,
  } });
  const credential = await writes.siteAccountCredential({
    siteId: site.id, emailAccountId: emailAccount.id, secretRef: `synthetic-credential-ref:${suffix}`, status: "allocated",
    writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", intentId: fulfillmentRef, runId: run.id,
    registrationPlanHash: planHash, registrationAuthorityPlanHash: null, registrationBindingHash: bindingHash, registrationOwnerIdentity: ownerIdentity,
    registrationLeaseId: lease.id, registrationReceiptId: allocation.id,
  });
  return { emailAccount, recipient, lease, allocation, reservation, lifecycle, credential };
}

export async function currentFulfillmentRef(chain: CandidateRouteChain) {
  const accepted = await chain.prisma.platformRunEvent.findFirstOrThrow({ where: { runId: chain.run.id, eventType: "FULFILLMENT_ACCEPTED" } });
  return (accepted.payload as { state: { ref: string } }).state.ref;
}

const EVIDENCE = { ref: `ev:${"e".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"b".repeat(64)}` as const };

export function pageState(chain: CandidateRouteChain, observation: string, body: Partial<Omit<StructuredPageState, "hashes">>): StructuredPageState {
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `ec-w3c-${observation}-${randomUUID()}`,
    capturedAt: new Date().toISOString(),
    site: { siteId: chain.site.id, canonicalHost: chain.domain, location: { scheme: "https", origin: `https://${chain.domain}`, path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    stage: "REGISTERING",
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [EVIDENCE],
    ...body,
  };
  return { ...base, hashes: computeStructuredPageStateHashes(base, null) };
}

function control(controlId: string, semanticRole: "EMAIL" | "PASSWORD" | "UNKNOWN", filled: boolean, surfaceId: string) {
  const button = semanticRole === "UNKNOWN";
  return {
    controlId, surfaceId, kind: button ? "BUTTON" as const : "INPUT" as const, ariaRole: button ? "button" as const : "textbox" as const,
    accessibleName: toSafeAccessibleName(button ? "Create account" : semanticRole === "EMAIL" ? "Email" : "Password"),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole, labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}` as const,
    required: !button, disabled: false, completion: button ? "UNKNOWN" as const : filled ? "PRESENT" as const : "EMPTY" as const,
    capabilities: button ? ["CLICK" as const] : ["FILL" as const], validation: [],
  };
}

/** The registration form as the worker restates it: e-mail, password and a "Create account" submit (the recorded page). */
export function registrationState(chain: CandidateRouteChain, observation: string, filled: boolean) {
  const surfaceId = "registration-form";
  return pageState(chain, observation, {
    surfaces: [{
      surfaceId, role: "REGISTRATION", formFingerprint: `sha256:${"c".repeat(64)}`, method: "POST", actionPath: "/register", active: true, blockers: [],
      readiness: { required: 2, satisfied: filled ? 2 : 0, blocking: 0, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE.ref] },
    }],
    controls: [control("email-control", "EMAIL", filled, surfaceId), control("password-control", "PASSWORD", filled, surfaceId), control("submit-control", "UNKNOWN", false, surfaceId)],
    actions: [
      { actionId: "fill-email", tool: "FILL", controlId: "email-control", navigationRef: null, navigation: null, valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "fill-password", tool: "FILL", controlId: "password-control", navigationRef: null, navigation: null, valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "submit-registration", tool: "CLICK", controlId: "submit-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:REGISTRATION", derivedIntent: "REGISTRATION_SUBMIT", evidenceRefs: [EVIDENCE.ref] },
    ],
  });
}

/** The page a site shows after registration when it mails a confirmation link ("check your inbox"). */
export function pendingEmailState(chain: CandidateRouteChain, observedAt = new Date()) {
  return pageState(chain, "pending-email", {
    capturedAt: observedAt.toISOString(),
    site: { siteId: chain.site.id, canonicalHost: chain.domain, location: { scheme: "https", origin: `https://${chain.domain}`, path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "PENDING" },
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
  });
}

/** The mailbox-issued magic link bound to a FRESH observation of the pending-email page exactly as the worker binds it
 * (shared mailboxMagicLinkVerificationIdentity(artifactId)); the token-bearing URL itself is never part of the state. */
export function magicLinkState(chain: CandidateRouteChain, artifactId: string, verificationUrl: string) {
  const fresh = pendingEmailState(chain);
  if (new URL(verificationUrl).origin !== fresh.site.location.origin) throw new Error("fixture magic link is not same-origin");
  const identity = mailboxMagicLinkVerificationIdentity(artifactId);
  const { hashes: _hashes, ...withoutHashes } = fresh;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...withoutHashes,
    stage: "VERIFYING_EMAIL",
    session: { ...fresh.session, emailVerification: "LINK_AVAILABLE" },
    actions: [...fresh.actions.filter((action) => action.derivedIntent !== "EMAIL_VERIFICATION_SUBMIT"), {
      actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: MAILBOX_MAGIC_LINK_NAVIGATION_PATH, pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true },
      valueRef: null, semanticFamily: MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef],
    }],
    evidence: [...fresh.evidence.filter((item) => item.ref !== identity.evidenceRef), { ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, fresh.hashes.familyFingerprint) } as StructuredPageState;
}

/** The worker's post-effect observation after following the link, in the same browser session as the admitted page,
 * with the token-bearing location redacted as the worker redacts it. */
export function verifiedState(chain: CandidateRouteChain, admitted: StructuredPageState) {
  return pageState(chain, "verified", {
    site: { siteId: chain.site.id, canonicalHost: chain.domain, location: { scheme: "https", origin: `https://${chain.domain}`, path: "/__veriflow_mailbox_verification_result__", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL",
    page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: admitted.session.contextGeneration, mode: "CREDENTIAL_BOUND", credentialPath: admitted.session.credentialPath, auth: "UNPROVEN", emailVerification: "VERIFIED" },
    progress: { businessCheckpoint: "EMAIL_VERIFIED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
  });
}

/** Every text, json and array column of the public schema whose value contains one of the needles (case-insensitive),
 * as "table.column=count". information_schema driven, so a column added later is scanned too. */
export async function columnsContaining(prisma: PrismaClient, needles: readonly string[]) {
  const columns = await prisma.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'character', 'json', 'jsonb', 'ARRAY') ORDER BY table_name, column_name");
  const patterns = needles.map((needle) => `%${needle.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`);
  const hits: string[] = [];
  for (const { table_name: table, column_name: column } of columns) {
    const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${table}" WHERE "${column}"::text ILIKE ANY ($1::text[])`, patterns);
    if (rows[0]!.n) hits.push(`${table}.${column}=${rows[0]!.n}`);
  }
  return { scannedColumns: columns.length, hits };
}

function hex(...parts: string[]) { return createHash("sha256").update(parts.join("|")).digest("hex"); }
