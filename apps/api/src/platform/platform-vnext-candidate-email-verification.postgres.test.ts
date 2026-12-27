import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, MAILBOX_MAGIC_LINK_NAVIGATION_PATH, MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, mailboxMagicLinkVerificationIdentity, toSafeAccessibleName, type FulfillmentWorkerReceipt, type StructuredPageState } from "@veriflow/shared";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { ProjectsService } from "../projects/projects.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "./platform-conveyor.service";
import { stableSerialize } from "./platform-domain";
import { DomainJourneyService } from "./platform-domain-journey.service";
import { PlatformFlagsService } from "./platform-flags";
import type { ConveyorExecutionRoute } from "./platform-resolver";
import { PlatformRunService } from "./platform-run.service";
import { PlatformFulfillmentMutationAuthority, PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import type { PlacementIntentRef } from "./platform-placement-fulfillment";
import { PrismaMutationAdmission } from "./platform-mutation-admission";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION } from "./platform-vnext-adapter-candidate-contract";
import { PlatformFulfillmentRegistrationResourceService } from "./platform-fulfillment-registration-resource.service";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import { ProductionMailBroker } from "./production-mail-broker";

const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

/** Budget of a whole-database leak scan: one LIKE scan per text and json column, so it grows with the database (a
 * 1.2M-event database took more than 5 s, PG-R0-02). */
const LEAK_SCAN_TIMEOUT_MS = 300_000;
/** Every magic link a wait in this file returned, for the final whole-database leak scan. */
const ISSUED_LINKS: string[] = [];

/**
 * VERIFLOW-EMAIL-CONFIRMATION-20261024 -- baseline reproduction on the REAL durable stack.
 *
 * A newly registered site on the current vNext CANDIDATE route (attempt.route UNKNOWN,
 * routeReason VNEXT_CANDIDATE_READY, staged ACCOUNT_REQUIRED candidate draft whose REGISTRATION
 * route fills EMAIL and PASSWORD) is driven through the product's own services on PostgreSQL:
 * ProjectsService.start -> conveyor claim/recordRoute/bindRun -> PrismaPlacementFulfillmentRepository
 * ensure/claim/settle -> PlatformFulfillmentMutationAuthority.admit -> PrismaMutationAdmission ->
 * PlatformFulfillmentEmailVerificationService -> ProductionMailBroker.
 *
 * Only two things are not product code: the browser (the worker's facts and page states are
 * supplied as the worker would report them) and the IMAP backend behind ProductionMailBroker (an
 * in-memory mailbox that "delivers" one synthetic message to the reserved recipient; no network).
 * The registration resource rows that PlatformFulfillmentRegistrationResourceService.bind would
 * write are seeded directly so no provisioning secret store is touched.
 *
 * Chain links: (1) registration submit on the candidate route, (2) pending-email page and state,
 * (3) acquisition of the message from the mailbox reserved for THIS registration, (4) an issued
 * verification artifact bound to the work/reservation, (5) an admitted confirmation action,
 * (6) post-effect account state VERIFIED, (7) the next boundary: clean login of the same credential.
 *
 * "[guard]" cases pass on 6bc1b50 and must keep passing. "[repro]" cases assert the desired
 * behaviour and fail on 6bc1b50 at link (5) with VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED
 * (platform-mutation-admission.ts:709-725, thrown at :725).
 *
 * Design hypotheses embedded in the "[repro]" cases (the API shape of the fix is not decided):
 *   H1 The boundary stays the worker's existing admit call (PlatformFulfillmentMutationAuthority.admit
 *      with workRef/workerId/selectedActionId/pageState) on VERIFY_EMAIL work; no new entry point.
 *   H2 Consent is explicit on the candidate. The seeded candidate carries the old lane's declaration
 *      `emailVerification: { shapes: ["MAGIC_LINK", "OTP"] }` (891a33302). 6bc1b50's parser ignores unknown
 *      top-level fields but binds them into candidateHash, so the declaration is inert today. If the fix
 *      names it differently, only candidateContract() changes.
 *   H3 The admit request also names the issued artifact (`verificationArtifactRef`, as 96b4098cf sent it);
 *      6bc1b50 ignores the extra field.
 *   H4 The magic link is bound to a FRESH observation (worker side, see the worker test); stale evidence
 *      stays refused (guard below), the 60 s rule is not loosened.
 *   H5 After the effect, the existing settlement and reducer apply unchanged: intent SETTLED with
 *      EMAIL_VERIFICATION_COMPLETED, accountState VERIFIED, next CLEAN_LOGIN of the same credential.
 *   H6 OTP is the same admission boundary for one CLICK submit on the VERIFICATION form holding the code.
 *
 * Running it (FBPA-R0-01, F2, PG-R0-02): give this file a disposable database of its own (pg-fixture.sh create-db).
 * Its chains are real Serializable runs; sharing a database with another PostgreSQL suite in the same vitest process
 * (default file parallelism) makes unrelated runs conflict, and only e-mail verification transactions are retried, so
 * the other suites' (and this file's non-verification) steps can abort with P2034. Its finished chains also leave
 * RUNNING conveyors behind, which slow platform-domain-journey.postgres.test.ts's recovery scans past their 5 s
 * timeouts: never run it on that suite's database. Every test has a 30 s budget; the whole-database leak scans, whose
 * cost grows with the database, have their own.
 */
describePostgres("candidate-route e-mail confirmation chain on PostgreSQL (VERIFLOW-EMAIL-CONFIRMATION-20261024 baseline)", { timeout: 30_000 }, () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => { await prisma.$connect(); });
  afterAll(async () => { await prisma.$disconnect(); });

  it("[guard] links 1-4: candidate-route registration with a pending-email page reaches VERIFY_EMAIL and the reserved mailbox's link becomes an artifact bound to that work", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);

    // (1) The registration submit was admitted on the candidate route and settled once.
    const registration = await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: flow.registrationIntentRef } });
    expect(registration).toMatchObject({ operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED", runId: chain.run.id, siteId: chain.site.id });
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted", runId: chain.run.id, mutationIntentId: flow.registrationIntentRef });
    // (2) Pending e-mail: the durable state requires verification and binds this run's reservation.
    expect(await latestFulfillmentState(chain)).toMatchObject({
      accountRoute: "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED",
      credentialRef: flow.resources.credential.id, mailboxLeaseRef: flow.resources.lifecycle.id,
    });
    expect(flow.verifyClaim).toMatchObject({
      claim: { kind: "VERIFY_EMAIL", runId: chain.run.id, allowedEffects: "LIVE" },
      execution: { accountRouteKind: "FRESH_REGISTRATION", credential: { credentialId: flow.resources.credential.id, emailAccountId: flow.resources.emailAccount.id } },
    });

    // (3) A message for another recipient in the same inbox is not this registration's mail. The broker refuses it
    // (mailbox_recipient_binding_invalid); on the candidate route the wait answers that deterministically as
    // 409 EMAIL_VERIFICATION_MAIL_REJECTED (D3, P3's mapping), never a 500. Nothing is issued and the answer carries
    // no link or token.
    chain.mailbox.deliverLink(`other-${flow.resources.recipient}`);
    const refused = await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }).then(() => undefined, (error: unknown) => error);
    expect(refused).toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_MAIL_REJECTED" });
    expect(JSON.stringify((refused as { getResponse?: () => unknown }).getResponse?.() ?? null)).not.toMatch(/token|synthetic-|https?:/u);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } })).toBe(0);
    // (3)+(4) The reserved recipient's message becomes one issued artifact bound to this work.
    chain.mailbox.reset();
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    expect(artifact).toMatchObject({ kind: "URL", artifactId: expect.stringMatching(/^[a-f0-9]{24}$/u) });
    const url = artifact.url!;
    expect(new URL(url).hostname).toBe(chain.domain);
    // Bound to the reservation's execution operation hash, not to the run id or the URL alone.
    expect(artifact.artifactId).toBe(createHash("sha256").update(`${flow.resources.reservation.executionOperationHash}|${url}`).digest("hex").slice(0, 24));
    const issued = await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } });
    expect(issued).toHaveLength(1);
    expect(issued[0]!.payload).toMatchObject({ workRef: flow.verify.workRef, artifactId: artifact.artifactId, kind: "URL" });
    expect(JSON.stringify(issued[0]!.payload)).not.toContain("token=");
  });

  it("[repro] links 5-7 MAGIC_LINK: admits the mailbox-issued magic link on the candidate route, settles the account as verified and hands off to clean login of the same credential", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    expect(artifact.kind).toBe("URL");
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);

    // (5) The worker's request, as apps/worker/src/fulfillment-live-browser-runtime.ts:734-737 sends it,
    // on a FRESH observation. It also names the issued artifact (hypothesis H3: the fix binds admission
    // to it, as the old lane's 96b4098cf/105bea3c3 did); 6bc1b50 ignores the extra field.
    const request = { workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions[0]!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! };
    // 6bc1b50: rejects with VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED (platform-mutation-admission.ts:725).
    const admitted = await chain.authority.admit(request);
    expect(admitted).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", selectedActionId: linkState.actions[0]!.actionId });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } }))
      .toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED", runId: chain.run.id, siteId: chain.site.id, targetLinkId: null });

    await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
    // (6) Post-effect proof as the worker reports it after following the link (:745-750).
    await chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } }))
      .toMatchObject({ status: "SETTLED", reconciliationCode: "EMAIL_VERIFICATION_COMPLETED" });
    // The proven verification used its reservation exactly once (D1).
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CONSUMED", cancelledAt: null, consumedAt: expect.any(Date) });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", credentialRef: flow.resources.credential.id, result: null });
    // (7) The next boundary: a clean login of exactly this registration's credential is requested and claimable.
    const login = await chain.claimNext("CLEAN_LOGIN");
    expect(login.claimed).toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, execution: { credential: { credentialId: flow.resources.credential.id } } });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    // The transient link crossed only the wait answer and the admit body: no text or json column of the database
    // holds the link or its token after the whole chain.
    const token = new URL(artifact.url!).searchParams.get("token")!;
    expect(token).toMatch(/^synthetic-/u);
    // A whole-database scan: its cost grows with the database, so it has its own budget (PG-R0-02).
    expect(await columnsContaining(prisma, [token, artifact.url!])).toEqual([]);
  }, LEAK_SCAN_TIMEOUT_MS);

  // P8: the issued OTP authorizes the actual empty native form before any typing.
  it("[repro] bounded OTP slice: admits a one-time-code submit on the candidate route's verification form and settles the account as verified", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverCode(flow.resources.recipient, "482913");
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    expect(artifact.kind).toBe("OTP");
    // The worker admits and consumes on the observed empty code form before the first fill.
    const codeState = otpCodeState(chain);
    const request = { workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: "submit-verification-code", pageState: codeState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.otp! };
    // 6bc1b50: rejects with VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED (platform-mutation-admission.ts:725).
    const admitted = await chain.authority.admit(request);
    expect(admitted).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", selectedActionId: "submit-verification-code" });
    await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
    await chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, codeState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", credentialRef: flow.resources.credential.id, result: null });
  });

  it("[guard] a magic link bound to the registration-time observation is refused as stale evidence and creates no verification intent", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    // The worker observed the "check your inbox" page five minutes before the link arrives.
    const flow = await registerUntilPendingEmail(chain, new Date(Date.now() - 5 * 60_000));
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    // What fulfillment-live-browser-runtime.ts:733 does today: bind the link to the durable prior state.
    const stale = magicLinkState(chain, artifact.artifactId, artifact.url!, prior);
    const request = { workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: stale.actions[0]!.actionId, pageState: stale, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! };
    await expect(chain.authority.admit(request)).rejects.toThrow("CURRENT_DISPATCH_EVIDENCE_STALE");
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(0);
  });

  it("[guard] a confirmation mail that has not arrived never schedules a second registration in the same fulfillment", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    const timeout = await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 });
    expect(timeout).toMatchObject({ kind: "TIMEOUT", reason: "no_related_verification_message" });
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    // The worker's stop for a timed-out wait (fulfillment-live-browser-runtime.ts:716-723, :1994-1998).
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:no_related_verification_message", pageState: prior });
    const next = await latestRequestedWork(chain);
    expect(next.kind).not.toBe("REGISTER");
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted" });
  });

  it("[guard] D8: a consume refused after admission settles the intent as not dispatched; nothing is verified, nothing retried", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
    // The reservation is cancelled between admission and consume (an operator stop or a cleanup elsewhere).
    await prisma.registrationMailReservationLifecycle.update({ where: { id: flow.resources.lifecycle.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    await expect(chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId })).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(0);
    // Nothing was navigated, so the worker settles the admitted intent as never dispatched (D8).
    await chain.settle(flow.verify, {
      kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: linkState, mutationIntentRef: admitted.mutationIntentRef,
      disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-consume:email_verification_reservation_ended",
    });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } }))
      .toMatchObject({ status: "CANCELLED", reconciliationCode: "MUTATION_DISPATCH_NOT_STARTED", dispatchedAt: null });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } } })).toBe(0);
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", result: { kind: "STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT" } });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
  });

  it("[guard] D1: a reservation that ended before settlement turns a completed verification into an uncertain dispatch and an INDETERMINATE stop, never a 500 or VERIFIED", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
    await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
    // The sweeper expires the reservation while the worker is on the landing page.
    await prisma.registrationMailReservationLifecycle.update({ where: { id: flow.resources.lifecycle.id }, data: { status: "EXPIRED", expiredAt: new Date() } });
    await expect(chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId }))
      .resolves.toMatchObject({ state: "PROCESSING" });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT", result: null });
    // SEC-R0-05: the stored latest page states the verification as still pending, never the success the server refused.
    expect(await latestFulfillmentState(chain)).toMatchObject({ latestPageState: { session: { emailVerification: "PENDING" }, progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } } });
    // Reconciliation can never prove a verification, even when a worker reports the effect as existing.
    const reconcile = await chain.claimNext("RECONCILE");
    await chain.settle(reconcile, { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "EFFECT_EXISTS", pageState: verifiedState(chain, linkState), publicUrl: null });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "reconciliation:email_verification_submit:indeterminate" } });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "SETTLED", reconciliationCode: "INDETERMINATE" });
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "EXPIRED", consumedAt: null });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    // SEC-R0-05: no persisted state, settlement or event of this run claims the refused success.
    expect(await latestFulfillmentState(chain)).toMatchObject({ latestPageState: { session: { emailVerification: "PENDING" }, progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED" } } });
    const payloads = JSON.stringify((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id } })).map((event) => event.payload));
    expect(payloads).not.toContain('"emailVerification":"VERIFIED"');
    expect(payloads).not.toContain('"businessCheckpoint":"EMAIL_VERIFIED"');
    expect(payloads).not.toContain('"accountState":"VERIFIED"');
  });

  it("[guard] D14: a reservation that ends before any mail stops the run on the same attempt: lease released, reservation cancelled, credential kept, mailbox unchanged, no successor", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain, new Date(), 9_000);
    // Inside its last minimum wait (5 s) the reservation has ended for waiting: the wait answers ENDED without polling.
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, flow.resources.lifecycle.expiresAt.getTime() - Date.now() - 4_000)));
    await expect(chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).rejects.toThrow("EMAIL_VERIFICATION_RESERVATION_ENDED");
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    const mailboxBefore = await prisma.emailAccount.findUniqueOrThrow({ where: { id: flow.resources.emailAccount.id } });
    // The worker's settlement of ENDED (design 4.5 item 9).
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended", pageState: prior });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", result: { kind: "STOPPED", diagnosticRef: "email-verification-mail-timeout:verification_reservation_ended" } });
    expect(await prisma.registrationMailboxLease.findUniqueOrThrow({ where: { id: flow.resources.lease.id } })).toMatchObject({ status: "released", releaseReason: "registration_aborted" });
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CANCELLED", consumedAt: null });
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted" });
    expect(await prisma.emailAccount.findUniqueOrThrow({ where: { id: flow.resources.emailAccount.id } })).toMatchObject({ status: mailboxBefore.status, notes: mailboxBefore.notes });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "TERMINAL", blockerCode: "email-verification-mail-timeout:verification_reservation_ended" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(0);
  }, 30_000);

  it("[guard] D6: a code mailed to a MAGIC_LINK-only candidate is never issued: no value reaches the worker and no ISSUED event exists", async () => {
    const chain = await createCandidateRegistrationChain(prisma, ["MAGIC_LINK"]);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverCode(flow.resources.recipient, "482913");
    const answer = await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }).then((value) => ({ value }), (error: Error) => ({ error }));
    expect("error" in answer && answer.error.message).toBe("VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED");
    expect(JSON.stringify(answer)).not.toContain("482913");
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } })).toBe(0);
  });

  it("[guard] A2: the kept missing-mail probe never verifies the e-mail; a successful probe login is ACCOUNT_PROVEN with the e-mail unverified, and PLACE is scheduled", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    let verify = flow.verify;
    // Six bounded VERIFY_EMAIL recoveries (30-120 s apart), then the probe.
    for (let stop = 0; stop <= 6; stop += 1) {
      expect(await chain.emailVerification.wait({ workRef: verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toMatchObject({ kind: "TIMEOUT", reason: "no_related_verification_message" });
      const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
      await chain.settle(verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:no_related_verification_message", pageState: prior });
      if (stop < 6) {
        await chain.advance(130_000);
        verify = await chain.claimNext("VERIFY_EMAIL");
      }
    }
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "REGISTERED", verificationMailMissing: true, result: null });
    const login = await chain.claimNext("CLEAN_LOGIN");
    expect(login.claimed).toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, current: { verificationMailMissing: true } });
    // The site lets the unverified account log in (login-before-verify): the probe proves the account, not the e-mail.
    const state = await latestFulfillmentState(chain) as { authStateRef: string };
    await chain.settle(login, {
      kind: "CLEAN_LOGIN_COMPLETED", pageState: loggedInState(chain), accountProofRef: `account-proof-${chain.run.id}`, credentialRef: flow.resources.credential.id,
      authStateRef: state.authStateRef, mutationIntentRef: null, freshContextGeneration: 3,
    });
    expect(await latestFulfillmentState(chain)).toMatchObject({ milestone: "ACCOUNT_PROVEN", accountState: "ACCOUNT_PROVEN", verificationMailMissing: true, result: null });
    // Downstream consequence (A2 extension): PLACE is scheduled with the e-mail never verified (pre-existing, R12).
    expect((await latestRequestedWork(chain)).kind).toBe("PLACE");
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "confirmed" });
    // The probe never asserts e-mail confirmation anywhere: no EV intent, claim, issue or consumption, no VERIFIED state.
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(0);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: { in: ["FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"] } } })).toBe(0);
    const payloads = JSON.stringify((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id } })).map((event) => event.payload));
    expect(payloads).not.toContain('"accountState":"VERIFIED"');
    expect(payloads).not.toContain("EMAIL_VERIFICATION_COMPLETED");
    expect(payloads).not.toContain('"businessCheckpoint":"EMAIL_VERIFIED"');
    expect(await prisma.platformRun.findUniqueOrThrow({ where: { id: chain.run.id } })).not.toMatchObject({ status: "EMAIL_VERIFIED" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
  });

  // SEC-W4-R1-02 (lead decisions section 12), CANDIDATE route: this site's own link-free pre-mail ("we are sending you a
  // separate confirmation") answers a wait as 'related, no supported link or code'. It must not end the run on the first
  // wait: within the VERIFY_EMAIL budget it waits again, as missing mail does; once the budget is spent it is a truthful
  // stop, and it never starts the A2 missing-mail probe. Both orders are pinned here on the durable stack; the mail side
  // is pinned through the real classifier in production-imap-activation-backend.test.ts. A KNOWN run keeps its stop on
  // the first work (REG-W5-R0-01, pinned below).
  const RELATED_PRE_MAIL_REASON = "verification_mailbox_timeout:related_message_has_no_supported_link_or_code";
  const RELATED_PRE_MAIL_DIAGNOSTIC = `email-verification-mail-timeout:${RELATED_PRE_MAIL_REASON}`;

  it("[guard] SEC-W4-R1-02 order 1: a link-free pre-mail answers the first wait; the run waits again and the confirmation mail that follows verifies it", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverPreMail(flow.resources.recipient);
    expect(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toEqual({ kind: "TIMEOUT", reason: RELATED_PRE_MAIL_REASON });
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    // The worker's stop for a timed-out wait (fulfillment-live-browser-runtime.ts emailVerificationTimeoutDiagnostic).
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: RELATED_PRE_MAIL_DIAGNOSTIC, pageState: prior });
    expect(await latestFulfillmentState(chain)).toMatchObject({
      accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, result: null,
      automaticRecovery: { stage: "VERIFY_EMAIL", attempts: 1, decision: "WAIT", diagnosticRef: RELATED_PRE_MAIL_DIAGNOSTIC },
    });
    expect((await latestRequestedWork(chain)).kind).toBe("VERIFY_EMAIL");
    // The confirmation mail lands after the first bounded wait; the next VERIFY_EMAIL issues, admits and settles it.
    await chain.advance(130_000);
    const verify = await chain.claimNext("VERIFY_EMAIL");
    await verifyByMagicLink(chain, { ...flow, verify });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", credentialRef: flow.resources.credential.id, verificationMailMissing: false, result: null });
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CONSUMED", consumedAt: expect.any(Date) });
    const login = await chain.claimNext("CLEAN_LOGIN");
    expect(login.claimed).toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, current: { verificationMailMissing: false }, execution: { credential: { credentialId: flow.resources.credential.id } } });
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } })).toBe(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
  });

  it("[guard] SEC-W4-R1-02 order 2: only the pre-mail: bounded waits, then a truthful stop on the same attempt; never the missing-mail probe, never a successor", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverPreMail(flow.resources.recipient);
    let verify = flow.verify;
    // Six bounded VERIFY_EMAIL recoveries (30-120 s apart), then the stop: the same budget missing mail gets.
    for (let stop = 0; stop <= 6; stop += 1) {
      expect(await chain.emailVerification.wait({ workRef: verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toEqual({ kind: "TIMEOUT", reason: RELATED_PRE_MAIL_REASON });
      const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
      await chain.settle(verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: RELATED_PRE_MAIL_DIAGNOSTIC, pageState: prior });
      if (stop < 6) {
        expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, result: null, automaticRecovery: { stage: "VERIFY_EMAIL", attempts: stop + 1 } });
        await chain.advance(130_000);
        verify = await chain.claimNext("VERIFY_EMAIL");
      }
    }
    expect(await latestFulfillmentState(chain)).toMatchObject({
      accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false,
      result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: RELATED_PRE_MAIL_DIAGNOSTIC },
    });
    const requested = (await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "asc" } }))
      .map((event) => (event.payload as { work: { kind: string } }).work.kind);
    // The probe never starts on the site's own mail: no CLEAN_LOGIN is ever requested, and no REGISTER after the first.
    expect(requested).not.toContain("CLEAN_LOGIN");
    expect(requested.filter((kind) => kind === "VERIFY_EMAIL")).toHaveLength(7);
    expect(requested.filter((kind) => kind === "REGISTER")).toHaveLength(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: { in: ["EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT"] } } })).toBe(0);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: { in: ["FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"] } } })).toBe(0);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "TERMINAL", blockerCode: RELATED_PRE_MAIL_DIAGNOSTIC });
    // The existing submitted-account cleanup of a mail-timeout stop, now after the budget instead of on the first wait:
    // lease released, reservation cancelled and never consumed, credential kept.
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted" });
    expect(await prisma.registrationMailboxLease.findUniqueOrThrow({ where: { id: flow.resources.lease.id } })).toMatchObject({ status: "released", releaseReason: "registration_aborted" });
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CANCELLED", consumedAt: null });
    const payloads = JSON.stringify((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id } })).map((event) => event.payload));
    expect(payloads).not.toContain('"verificationMailMissing":true');
    expect(payloads).not.toContain('"accountState":"VERIFIED"');
    expect(payloads).not.toContain('"accountState":"ACCOUNT_PROVEN"');
  });

  // REG-W5-R0-01 (LEAD DECISIONS 14.4): the related-mail wait (4c714ac, K5) is CANDIDATE only. The settle states the
  // run's route to the reducer from the run's own lineage, so a KNOWN run with only the pre-mail stops on its first
  // VERIFY_EMAIL work exactly as before 4c714ac (the guard above shows CANDIDATE still waits within the budget).
  it("[guard] REG-W5-R0-01 KNOWN: only a link-free pre-mail stops the run on its first VERIFY_EMAIL work, exactly as before 4c714ac: TRANSIENT/RETRY_LATER with the related status, the submitted-account cleanup, no successor", async () => {
    const chain = await createRegistrationChain(prisma, "KNOWN");
    const flow = await registerUntilPendingEmail(chain);
    expect(await prisma.platformRun.findUniqueOrThrow({ where: { id: chain.run.id } })).toMatchObject({ adapterVersionId: expect.any(String) });
    chain.mailbox.deliverPreMail(flow.resources.recipient);
    // The wait answers through the legacy (KNOWN) rules: the same related status the candidate route reports.
    expect(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toEqual({ kind: "TIMEOUT", reason: RELATED_PRE_MAIL_REASON });
    const before = await latestFulfillmentState(chain);
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: RELATED_PRE_MAIL_DIAGNOSTIC, pageState: before.latestPageState });
    // Exactly the stop of 4c714ac^: the plain WORK_STOPPED transition, no recovery, the stored page kept.
    expect(await latestFulfillmentState(chain)).toEqual({ ...before, version: Number(before.version) + 1, receiptId: expect.stringMatching(/^receipt:/u),
      result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: RELATED_PRE_MAIL_DIAGNOSTIC } });
    const requested = (await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "asc" } }))
      .map((event) => (event.payload as { work: { kind: string } }).work.kind);
    expect(requested).toEqual(["OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL"]);
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "TERMINAL", route: "KNOWN", blockerCode: RELATED_PRE_MAIL_DIAGNOSTIC });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    // The submitted-account cleanup of a mail-timeout stop (D-U7, D14), on the first work as before.
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted" });
    expect(await prisma.registrationMailboxLease.findUniqueOrThrow({ where: { id: flow.resources.lease.id } })).toMatchObject({ status: "released", releaseReason: "registration_aborted" });
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CANCELLED", consumedAt: null });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: { in: ["EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT"] } } })).toBe(0);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: { in: ["FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"] } } })).toBe(0);
  });

  it("[guard] REG-W5-R0-01 KNOWN: missing mail keeps its bounded waits on the KNOWN route (unchanged); the route only scopes the related status", async () => {
    const chain = await createRegistrationChain(prisma, "KNOWN");
    const flow = await registerUntilPendingEmail(chain);
    expect(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toEqual({ kind: "TIMEOUT", reason: "no_related_verification_message" });
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:no_related_verification_message", pageState: prior });
    expect(await latestFulfillmentState(chain)).toMatchObject({ result: null, automaticRecovery: { stage: "VERIFY_EMAIL", attempts: 1, decision: "WAIT" } });
    expect((await latestRequestedWork(chain)).kind).toBe("VERIFY_EMAIL");
  });

  // C2 (final review): W3 F2 answers an IMAP SEARCH the server refused as a mailbox command failure. Before W3 that
  // refusal read as an empty mailbox and waited again; after W3 its transient stop ended the run on the first stop. On
  // the durable stack it now waits again within the VERIFY_EMAIL budget (same route rule as the related pre-mail),
  // never starts the missing-mail probe, and once the budget is spent stops truthfully on the same attempt.
  const SEARCH_REFUSED_REASON = "verification_mailbox_timeout:imap_command_failed:uid_search";
  const SEARCH_REFUSED_DIAGNOSTIC = `email-verification-mail-timeout:${SEARCH_REFUSED_REASON}`;

  it("[guard] C2 CANDIDATE: a refused mailbox SEARCH waits within the VERIFY_EMAIL budget, then stops truthfully on the same attempt; never the missing-mail probe, never a successor", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.refuseSearch(flow.resources.recipient);
    let verify = flow.verify;
    for (let stop = 0; stop <= 6; stop += 1) {
      // The broker's answer for the poll loop's "verification mailbox timeout:imap_command_failed:UID_SEARCH".
      expect(await chain.emailVerification.wait({ workRef: verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toEqual({ kind: "TIMEOUT", reason: SEARCH_REFUSED_REASON });
      const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
      await chain.settle(verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: SEARCH_REFUSED_DIAGNOSTIC, pageState: prior });
      if (stop < 6) {
        expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false, result: null,
          automaticRecovery: { stage: "VERIFY_EMAIL", attempts: stop + 1, decision: "WAIT", diagnosticRef: SEARCH_REFUSED_DIAGNOSTIC } });
        expect((await latestRequestedWork(chain)).kind).toBe("VERIFY_EMAIL");
        await chain.advance(130_000);
        verify = await chain.claimNext("VERIFY_EMAIL");
      }
    }
    expect(await latestFulfillmentState(chain)).toMatchObject({
      accountState: "VERIFICATION_REQUIRED", verificationMailMissing: false,
      result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: SEARCH_REFUSED_DIAGNOSTIC },
    });
    const requested = (await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "asc" } }))
      .map((event) => (event.payload as { work: { kind: string } }).work.kind);
    expect(requested).not.toContain("CLEAN_LOGIN");
    expect(requested.filter((kind) => kind === "VERIFY_EMAIL")).toHaveLength(7);
    expect(requested.filter((kind) => kind === "REGISTER")).toHaveLength(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: { in: ["EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT"] } } })).toBe(0);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "TERMINAL", blockerCode: SEARCH_REFUSED_DIAGNOSTIC });
    // The existing submitted-account cleanup of a mail-timeout stop, after the budget: lease released, reservation
    // cancelled and never consumed, credential kept.
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted" });
    expect(await prisma.registrationMailboxLease.findUniqueOrThrow({ where: { id: flow.resources.lease.id } })).toMatchObject({ status: "released", releaseReason: "registration_aborted" });
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CANCELLED", consumedAt: null });
    const payloads = JSON.stringify((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id } })).map((event) => event.payload));
    expect(payloads).not.toContain('"verificationMailMissing":true');
  });

  it("[guard] C2 CANDIDATE: a refused mailbox SEARCH, then the confirmation mail: the wait after the refusal verifies once and hands off to clean login", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.refuseSearch(flow.resources.recipient);
    expect(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toEqual({ kind: "TIMEOUT", reason: SEARCH_REFUSED_REASON });
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: SEARCH_REFUSED_DIAGNOSTIC, pageState: prior });
    expect((await latestRequestedWork(chain)).kind).toBe("VERIFY_EMAIL");
    await chain.advance(130_000);
    const verify = await chain.claimNext("VERIFY_EMAIL");
    await verifyByMagicLink(chain, { ...flow, verify });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", verificationMailMissing: false, result: null });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(1);
    expect((await chain.claimNext("CLEAN_LOGIN")).claimed).toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, current: { verificationMailMissing: false } });
  });

  it("[guard] C2 KNOWN: a refused mailbox SEARCH keeps the first stop (same route rule as the related pre-mail); no recovery, no successor", async () => {
    const chain = await createRegistrationChain(prisma, "KNOWN");
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.refuseSearch(flow.resources.recipient);
    expect(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 })).toEqual({ kind: "TIMEOUT", reason: SEARCH_REFUSED_REASON });
    const before = await latestFulfillmentState(chain);
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: SEARCH_REFUSED_DIAGNOSTIC, pageState: before.latestPageState });
    expect(await latestFulfillmentState(chain)).toMatchObject({ result: { kind: "STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: SEARCH_REFUSED_DIAGNOSTIC } });
    expect(await latestFulfillmentState(chain)).not.toHaveProperty("automaticRecovery");
    const requested = (await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "asc" } }))
      .map((event) => (event.payload as { work: { kind: string } }).work.kind);
    expect(requested).toEqual(["OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL"]);
  });

  // PG-W5-R0-01 (LEAD DECISIONS 14.4; the pg reviewer's PGR0-W4 probes): two executions of one claimed VERIFY_EMAIL work
  // (a stalled-job redelivery to the same worker). Execution 1's wait times out and its stop settles the work, which
  // requests the next VERIFY_EMAIL within the budget; execution 2 reads the confirmation mail that landed meanwhile.
  // Once the work is settled nothing on it may issue, admit, claim, consume or settle another fact; the next
  // VERIFY_EMAIL reads the same mail and verifies exactly once, so no confirmation is lost to reconciliation.
  it.each([
    ["related", "wait-then-stop"], ["missing", "wait-then-stop"], ["related", "stop-then-wait"], ["missing", "stop-then-wait"],
  ] as const)("[guard] PG-W5-R0-01 (PGR0-W4, %s, %s): nothing on a VERIFY_EMAIL work whose stop is settled issues, admits, claims, consumes or settles; the next VERIFY_EMAIL verifies once", async (variant, order) => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    const diagnosticRef = variant === "related" ? RELATED_PRE_MAIL_DIAGNOSTIC : "email-verification-mail-timeout:no_related_verification_message";
    if (variant === "related") chain.mailbox.deliverPreMail(flow.resources.recipient);
    const waitOn = (work: { workRef: string }) => chain.emailVerification.wait({ workRef: work.workRef, workerId: chain.workerId, timeoutMs: 5_000 });
    expect((await waitOn(flow.verify)).kind).toBe("TIMEOUT");
    chain.mailbox.deliverLink(flow.resources.recipient);
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    const stopReceipt = { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef, pageState: prior };
    let late: ReturnType<typeof issuedArtifact> | null = null;
    let stopped: unknown;
    if (order === "wait-then-stop") {
      late = issuedArtifact(await waitOn(flow.verify));
      stopped = await chain.settle(flow.verify, stopReceipt);
    } else {
      stopped = await chain.settle(flow.verify, stopReceipt);
      await expect(waitOn(flow.verify)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
      await expect(chain.fulfillment.verificationResourceContext(flow.verify.workRef, chain.workerId)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
      expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } })).toBe(0);
    }
    expect(await latestFulfillmentState(chain)).toMatchObject({ result: null, automaticRecovery: { stage: "VERIFY_EMAIL", attempts: 1 } });
    if (late) {
      const linkState = magicLinkState(chain, late.artifactId, late.url!);
      const request = { workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: late.artifactId, verificationValue: late.url! };
      await expect(chain.authority.admit(request)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
      await expect(chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: late.artifactId })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
      await expect(chain.fulfillment.recordVerificationArtifactIssued(flow.verify.workRef, chain.workerId, late.artifactId, "URL")).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
      // A different fact for the settled work is refused; the worker never gets the stop's settlement as its answer.
      await expect(chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: `intent-${randomUUID()}`, artifactRef: late.artifactId }))
        .rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
    }
    await expect(chain.settle(flow.verify, { ...stopReceipt, diagnosticRef: "email-verification-mail-timeout:verification_mailbox_timeout:imap_network_timeout" }))
      .rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
    // The same receipt again (a replay of the accepted stop) still answers the earlier settlement.
    await expect(chain.settle(flow.verify, stopReceipt)).resolves.toEqual(stopped);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(0);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: { in: ["FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"] } } })).toBe(0);
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "ACTIVE", consumedAt: null });
    expect((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_SETTLED" } })).filter((event) => (event.payload as { workRef?: string }).workRef === flow.verify.workRef)).toHaveLength(1);
    // The recovery the accepted stop requested reads the same mail and verifies exactly once.
    await chain.advance(130_000);
    const verify = await chain.claimNext("VERIFY_EMAIL");
    const artifact = issuedArtifact(await waitOn(verify));
    if (late) expect(artifact.artifactId).toBe(late.artifactId);
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    const admitted = await chain.authority.admit({ workRef: verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
    await chain.emailVerification.consume({ workRef: verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
    await chain.settle(verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", result: null });
    expect(await prisma.placementMutationIntent.findMany({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" }, select: { id: true, status: true } })).toEqual([{ id: admitted.mutationIntentRef, status: "SETTLED" }]);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED" } })).toBe(1);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(1);
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CONSUMED" });
    expect((await latestRequestedWork(chain)).kind).toBe("CLEAN_LOGIN");
  });

  // PG-W5-R0-01, the remaining order: execution 2's admission commits before execution 1's stop settles the work. The
  // fence then refuses the dispatch marker, so the link is never followed; the admitted intent's not-started fact is a
  // different fact for the settled work and is refused too, so the intent stays open until the recovery the stop
  // requested is claimed: that claim is the existing crash-recovery reconciliation without navigation (INDETERMINATE).
  // Never VERIFIED and nothing dispatched; the cost is a run that could have verified ends INDETERMINATE (reported).
  it("[guard] PG-W5-R0-01 remaining order: an admission committed before the stop's settlement dispatches nothing after it; the next VERIFY_EMAIL is a crash-recovery reconciliation without navigation, INDETERMINATE, never VERIFIED", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
    await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:no_related_verification_message", pageState: prior });
    const settled = { status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" };
    await expect(chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId })).rejects.toMatchObject(settled);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(0);
    await expect(chain.settle(flow.verify, { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: linkState, mutationIntentRef: admitted.mutationIntentRef, disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-consume:failed" }))
      .rejects.toMatchObject(settled);
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "PREPARED" });
    await chain.advance(130_000);
    const reconcile = await chain.claimNext("VERIFY_EMAIL");
    expect(reconcile.claimed).toMatchObject({ claim: { kind: "RECONCILE" }, current: { pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" } });
    await chain.settle(reconcile, { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "INDETERMINATE", pageState: linkState, publicUrl: null });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "SETTLED", reconciliationCode: "INDETERMINATE" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } } })).toBe(0);
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", result: { kind: "STOPPED", disposition: "INDETERMINATE" } });
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(0);
    const payloads = JSON.stringify((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id } })).map((event) => event.payload));
    expect(payloads).not.toContain('"accountState":"VERIFIED"');
  });

  // PG-W5-R0-01 atomicity (D11 interleavings): the issue, the admission's claim and the dispatch marker race the stop's
  // settlement of the same work. Whichever commits first, nothing of the verification is appended after the work's
  // settlement event: the issue and consume read it under the work lock settle holds, and the binder's claim append is
  // fenced on the run version the settlement moves.
  it.each(["issue", "admit", "consume"] as const)("[guard] PG-W5-R0-01: %s racing the stop's settlement of the same work never appends after the settlement", async (step) => {
    const eventTypes = { issue: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", admit: "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", consume: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } as const;
    const outcomes: string[] = [];
    for (let round = 0; round < SETTLEMENT_RACE_ROUNDS; round += 1) {
      const chain = await createCandidateRegistrationChain(prisma);
      const flow = await registerUntilPendingEmail(chain);
      const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
      chain.mailbox.deliverLink(flow.resources.recipient);
      const waitOn = () => chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 });
      let race: () => Promise<unknown> = waitOn;
      if (step !== "issue") {
        const artifact = issuedArtifact(await waitOn());
        const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
        const admit = () => chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
        if (step === "admit") race = admit;
        else {
          await admit();
          race = () => chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
        }
      }
      const [raced, stopped] = await Promise.allSettled([race(), chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "email-verification-mail-timeout:no_related_verification_message", pageState: prior })]);
      expect(stopped.status).toBe("fulfilled");
      const events = await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id }, orderBy: { sequence: "asc" }, select: { eventType: true, sequence: true, payload: true } });
      const settledAt = events.find((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && (event.payload as { workRef?: string }).workRef === flow.verify.workRef)!.sequence;
      const appended = events.filter((event) => event.eventType === eventTypes[step]);
      expect(appended.every((event) => event.sequence < settledAt)).toBe(true);
      if (raced.status === "rejected") expect(raced.reason).toMatchObject({ message: expect.stringMatching(/^(EMAIL_VERIFICATION_WORK_ALREADY_SETTLED|FULFILLMENT_EVENT_CONFLICT)$/u) });
      else expect(appended).toHaveLength(1);
      outcomes.push(raced.status === "fulfilled" ? "before-settlement" : String((raced.reason as Error).message));
    }
    expect(outcomes).toHaveLength(SETTLEMENT_RACE_ROUNDS);
    // Fixed codes only: which side won each round (a stress run sets EV_SETTLEMENT_RACE_ROUNDS and reads this line).
    if (process.env.EV_SETTLEMENT_RACE_LOG) console.info(JSON.stringify({ guard: "PG-W5-R0-01-race", step, outcomes: Object.fromEntries([...new Set(outcomes)].map((outcome) => [outcome, outcomes.filter((value) => value === outcome).length])) }));
  }, 900_000);

  it("[guard] PG-W5-R0-01: a replay of a downgraded completion answers its earlier settlement; any other fact for the settled work is a 409", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
    await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
    await prisma.registrationMailReservationLifecycle.update({ where: { id: flow.resources.lifecycle.id }, data: { status: "EXPIRED", expiredAt: new Date() } });
    const completed = { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId };
    // The proof fails (reservation ended), so the stored fact is the uncertain dispatch, not the worker's completion.
    const first = await chain.settle(flow.verify, completed);
    const settledFact = ((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_SETTLED" } })).map((event) => event.payload as { workRef?: string; fact?: { kind?: string } })
      .find((payload) => payload.workRef === flow.verify.workRef))!.fact;
    expect(settledFact).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", diagnosticRef: "email-verification-effect-unproven" });
    await expect(chain.settle(flow.verify, completed)).resolves.toEqual(first);
    await expect(chain.settle(flow.verify, { ...completed, pageState: verifiedState(chain, linkState) })).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
    await expect(chain.settle(flow.verify, { kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "EMAIL_VERIFICATION_SUBMIT", pageState: linkState, mutationIntentRef: admitted.mutationIntentRef, disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-consume:failed" }))
      .rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT", result: null });
  });

  // PG-W5-R0-02 (LEAD DECISIONS 14.4): the route a verification uses is the run's immutable lineage (the conveyor
  // creates the run with an adapter version only on the KNOWN route). attempt.route is rewritten by recordRoute on every
  // conveyor re-claim, before the route fence ends a mismatching attempt; if it ever disagrees with the lineage while
  // the work can still run, the wait, the issue, consume and admit refuse EMAIL_VERIFICATION_RESERVATION_INVALID, so the
  // worker never gets a route that selects the legacy observer (or admits a code) for a candidate run.
  it.each(["CANDIDATE", "KNOWN"] as const)("[guard] PG-W5-R0-02 %s run: an attempt route that disagrees with the run's lineage is refused EMAIL_VERIFICATION_RESERVATION_INVALID by the wait, the issue, consume and admit; nothing is issued or admitted", async (kind) => {
    const chain = await createRegistrationChain(prisma, kind);
    const flow = await registerUntilPendingEmail(chain);
    expect(await chain.fulfillment.verificationResourceContext(flow.verify.workRef, chain.workerId)).toMatchObject({ route: kind });
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    expect(artifact).toMatchObject({ route: kind });
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    // What recordRoute writes on a conveyor re-claim under the attempt's current lease (platform-conveyor.service.ts).
    const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } });
    const lease = { leaseOwner: attempt.leaseOwner!, leaseGeneration: attempt.leaseGeneration };
    if (kind === "CANDIDATE") await chain.conveyorRepository.recordRoute(attempt.id, knownSemanticAdapterRoute(await seedApprovedSemanticAdapter(prisma, chain.domain)), lease);
    else await chain.conveyorRepository.recordRoute(attempt.id, { route: "UNKNOWN", reasonCode: "NO_EXACT_ADAPTER", adapterEligibilityClass: "NONE", executorKind: "BOUNDED_ADAPTIVE_AGENT" } as unknown as ConveyorExecutionRoute, lease);
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "RUNNING", route: kind === "CANDIDATE" ? "KNOWN" : "UNKNOWN" });
    const invalid = { status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" };
    await expect(chain.fulfillment.verificationResourceContext(flow.verify.workRef, chain.workerId)).rejects.toMatchObject(invalid);
    chain.mailbox.deliverCode(flow.resources.recipient, "482913");
    const answer = await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }).then((value) => ({ value }), (error: unknown) => ({ error }));
    expect(answer).toMatchObject({ error: invalid });
    expect(JSON.stringify(answer)).not.toContain("482913");
    await expect(chain.fulfillment.recordVerificationArtifactIssued(flow.verify.workRef, chain.workerId, artifact.artifactId, "URL")).rejects.toMatchObject(invalid);
    await expect(chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! }))
      .rejects.toMatchObject(invalid);
    await expect(chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId })).rejects.toMatchObject(invalid);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } })).toBe(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(0);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: { in: ["FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"] } } })).toBe(0);
  });

  it("[guard] CLEAN_LOGIN after VERIFIED whose effect is absent stops the run: no second VERIFY_EMAIL, no successor registration", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    const verified = await verifyByMagicLink(chain, flow);
    const login = await chain.claimNext("CLEAN_LOGIN");
    // The worker's login submit was admitted, then its effect could not be confirmed (seeded as admission records it).
    const loginIntent = await seedAdmittedIntent(chain, flow, "LOGIN_SUBMIT", verified.linkState);
    await chain.settle(login, { kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", pageState: loggedInState(chain, "UNPROVEN"), mutationIntentRef: loginIntent, credentialRef: flow.resources.credential.id, mailboxLeaseRef: null, publicUrl: null });
    const reconcile = await chain.claimNext("RECONCILE");
    await chain.settle(reconcile, { kind: "RECONCILIATION_COMPLETED", operation: "LOGIN_SUBMIT", outcome: "EFFECT_ABSENT", pageState: loggedInState(chain, "UNPROVEN"), publicUrl: null });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "reconciliation:login_submit:effect_absent" } });
    expect((await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_REQUESTED" } })).filter((event) => (event.payload as { work: { kind: string } }).work.kind === "VERIFY_EMAIL")).toHaveLength(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.attempt.conveyorId } })).toBe(1);
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(1);
  });

  it("[guard] a stale worker resuming after its work was re-claimed as a reconciliation gets its late EMAIL_VERIFICATION_COMPLETED refused", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
    await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
    // The first worker stalls past its 30-minute claim; another worker re-claims the work and is told to reconcile.
    await chain.advance(31 * 60_000);
    const reclaimed = await chain.claimNext("VERIFY_EMAIL", "ec-repro-worker-2");
    expect(reclaimed.claimed).toMatchObject({ claim: { kind: "RECONCILE" }, current: { pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" } });
    const late = { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId };
    await expect(chain.settle(flow.verify, late)).rejects.toThrow("FULFILLMENT_WORK_CLAIM_STALE");
    // The reconciling worker never navigates for this operation: INDETERMINATE.
    await chain.settle(reclaimed, { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "INDETERMINATE", pageState: linkState, publicUrl: null }, "ec-repro-worker-2");
    const stopped = await latestFulfillmentState(chain);
    expect(stopped).toMatchObject({ accountState: "VERIFICATION_REQUIRED", result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "reconciliation:email_verification_submit:indeterminate" } });
    // Arriving after the settlement, the late fact changes nothing either, and it is refused rather than answered with
    // the reconciliation's settlement (PG-W5-R0-01, LEAD DECISIONS 14.4: a different fact for a settled work is a 409).
    await expect(chain.settle(flow.verify, late)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED" });
    // The reconciling worker's own receipt, replayed, still answers its settlement.
    await expect(chain.settle(reclaimed, { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "INDETERMINATE", pageState: linkState, publicUrl: null }, "ec-repro-worker-2"))
      .resolves.toMatchObject({ state: "SETTLED" });
    expect(await latestFulfillmentState(chain)).toEqual(stopped);
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "SETTLED", reconciliationCode: "INDETERMINATE" });
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "ACTIVE", consumedAt: null });
  });

  it("[guard] an admit response lost after commit turns the re-delivered work into a crash-recovery reconciliation without navigation; the intent never stays PREPARED", async () => {
    const chain = await createCandidateRegistrationChain(prisma);
    const flow = await registerUntilPendingEmail(chain);
    chain.mailbox.deliverLink(flow.resources.recipient);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
    const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
    // Admission commits (intent PREPARED, artifact claimed), but the response never reaches the worker.
    const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "PREPARED" });
    // The job is re-delivered to the same worker while its claim is current: the open intent makes it a reconciliation.
    const redelivered = await chain.claimNext("VERIFY_EMAIL");
    expect(redelivered.claimed).toMatchObject({ claim: { kind: "RECONCILE", workRef: flow.verify.workRef }, current: { pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" } });
    await chain.settle(redelivered, { kind: "RECONCILIATION_COMPLETED", operation: "EMAIL_VERIFICATION_SUBMIT", outcome: "INDETERMINATE", pageState: linkState, publicUrl: null });
    expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "SETTLED", reconciliationCode: "INDETERMINATE" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, status: { in: ["PREPARED", "DISPATCHED", "RECONCILIATION_REQUIRED"] } } })).toBe(0);
    expect(await latestFulfillmentState(chain)).toMatchObject({ result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "reconciliation:email_verification_submit:indeterminate" } });
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(0);
    expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_MUTATION_CRASH_RECOVERY" } })).toBe(1);
  });

  // PG-R0-01: ordinary concurrency between UNRELATED fulfillments. Their Serializable transactions conflict with each
  // other (one winner per overlapping set was observed), so an e-mail verification's consume and settle must be retried
  // server-side: an aborted settle is re-delivered as a crash-recovery reconciliation, which can never prove the
  // effect, so without the retry a confirmed account ends STOPPED/INDETERMINATE.
  it("[guard] PG-R0-01: unrelated e-mail verifications consumed at the same moment all record their dispatch marker; a serialization abort is retried, never surfaced", async () => {
    for (let round = 0; round < CONCURRENT_ROUNDS; round += 1) {
      const ready: Array<Awaited<ReturnType<typeof admittedMagicLink>>> = [];
      for (let i = 0; i < CONCURRENT_FULFILLMENTS; i += 1) ready.push(await admittedMagicLink(await createCandidateRegistrationChain(prisma)));
      const consumed = await Promise.allSettled(ready.map(({ chain, flow, artifact }) => chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId })));
      expect(consumed.map(outcomeOf)).toEqual(ready.map(() => "fulfilled"));
      for (const { chain } of ready) expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(1);
    }
  }, 240_000);

  it("[guard] PG-R0-01: unrelated e-mail verifications settled at the same moment all end VERIFIED and hand off to clean login; none is lost to a serialization abort", async () => {
    for (let round = 0; round < CONCURRENT_ROUNDS; round += 1) {
      const ready: Array<Awaited<ReturnType<typeof admittedMagicLink>>> = [];
      for (let i = 0; i < CONCURRENT_FULFILLMENTS; i += 1) {
        const admitted = await admittedMagicLink(await createCandidateRegistrationChain(prisma));
        await admitted.chain.emailVerification.consume({ workRef: admitted.flow.verify.workRef, workerId: admitted.chain.workerId, artifactId: admitted.artifact.artifactId });
        ready.push(admitted);
      }
      const settled = await Promise.allSettled(ready.map(({ chain, flow, artifact, linkState, admitted }) => chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId })));
      expect(settled.map(outcomeOf)).toEqual(ready.map(() => "fulfilled"));
      for (const { chain, flow, admitted } of ready) {
        expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "SETTLED", reconciliationCode: "EMAIL_VERIFICATION_COMPLETED" });
        expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CONSUMED" });
        expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", result: null });
        expect((await latestRequestedWork(chain)).kind).toBe("CLEAN_LOGIN");
      }
    }
  }, 240_000);

  it("[guard] D1 + PG-R0-01: a settlement racing the expiry sweeper or a cancel never fails; VERIFIED only with the reservation CONSUMED, otherwise an uncertain dispatch", async () => {
    for (let round = 0; round < 6; round += 1) {
      const { chain, flow, artifact, linkState, admitted } = await admittedMagicLink(await createCandidateRegistrationChain(prisma));
      await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
      const lifecycleId = flow.resources.lifecycle.id;
      // The sweeper's and the terminal cleanups' own statement shapes.
      const competitor = round % 2 === 0
        ? () => prisma.registrationMailReservationLifecycle.updateMany({ where: { id: lifecycleId, status: { in: ["ACTIVE", "RESERVING"] } }, data: { status: "EXPIRED", expiredAt: new Date() } })
        : () => prisma.registrationMailReservationLifecycle.updateMany({ where: { id: lifecycleId, status: { in: ["RESERVING", "ACTIVE"] }, consumedAt: null, cancelledAt: null }, data: { status: "CANCELLED", cancelledAt: new Date() } });
      const [settled, competed] = await Promise.allSettled([
        chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId }),
        competitor(),
      ]);
      expect([outcomeOf(settled), outcomeOf(competed)]).toEqual(["fulfilled", "fulfilled"]);
      const lifecycle = await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: lifecycleId } });
      const intent = await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } });
      if (lifecycle.status === "CONSUMED") {
        expect(intent).toMatchObject({ status: "SETTLED", reconciliationCode: "EMAIL_VERIFICATION_COMPLETED" });
        expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED" });
      } else {
        expect(lifecycle).toMatchObject({ status: round % 2 === 0 ? "EXPIRED" : "CANCELLED", consumedAt: null });
        expect(intent).toMatchObject({ status: "RECONCILIATION_REQUIRED" });
        expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", pendingReconciliation: "EMAIL_VERIFICATION_SUBMIT" });
      }
    }
  }, 120_000);

  // PGB-01: the admit's authority load is a Serializable transaction as well, and unrelated fulfillments' loads conflict
  // under ordinary concurrency: two admits at once lost one in every round, eight at once about three in four (reviews
  // pg-r0b A1). A lost admit is a worker error, not a settlement: the work waits out its 30-minute claim, and a second
  // loss ends the run unconfirmed. An e-mail verification admit's authority load is therefore retried server-side.
  it("[guard] PGB-01: 2, then 8, unrelated e-mail verification admits at the same moment are all admitted inside the worker's callback timeout, and each run then confirms exactly once", async () => {
    const deadlocksBefore = await deadlockCount(prisma);
    for (const [k, rounds] of PGB01_UNRELATED_ADMITS) {
      for (let round = 0; round < rounds; round += 1) {
        const ready: Array<Awaited<ReturnType<typeof issuedMagicLink>>> = [];
        for (let i = 0; i < k; i += 1) ready.push(await issuedMagicLink(await createCandidateRegistrationChain(prisma)));
        const admits = await Promise.allSettled(ready.map((issued) => timed(() => admitIssued(issued))));
        expect(admits.map(outcomeOf), `${k} unrelated admits, round ${round}`).toEqual(ready.map(() => "fulfilled"));
        const admitted = admits.map((result) => (result as PromiseFulfilledResult<Timed<Awaited<ReturnType<typeof admitIssued>>>>).value);
        for (const { ms } of admitted) expect(ms).toBeLessThan(WORKER_CALLBACK_TIMEOUT_MS);
        for (const [i, { chain, linkState }] of ready.entries()) {
          // One admission each: one PREPARED intent, one claim, one dispatch page state; nothing consumed yet.
          expect(await prisma.placementMutationIntent.findMany({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" }, select: { id: true, status: true } }))
            .toEqual([{ id: admitted[i]!.value.mutationIntentRef, status: "PREPARED" }]);
          expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED" } })).toBe(1);
          expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "STRUCTURED_PAGE_STATE", payload: { path: ["observationId"], equals: linkState.observationId } } })).toBe(1);
          expect(await prisma.platformRunEvent.count({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" } })).toBe(0);
        }
        // The admitted runs carry on as the workers would, all at once: consume, then settle with proof.
        const verified = ready.map((issued, i) => ({ ...issued, admitted: admitted[i]!.value }));
        expect((await Promise.allSettled(verified.map((r) => consumeAdmitted(r)))).map(outcomeOf)).toEqual(ready.map(() => "fulfilled"));
        expect((await Promise.allSettled(verified.map((r) => settleVerified(r)))).map(outcomeOf)).toEqual(ready.map(() => "fulfilled"));
        for (const r of verified) await expectVerifiedOnce(r);
      }
    }
    expect(await deadlockCount(prisma)).toBe(deadlocksBefore);
  }, 180_000);

  // PGB-02: eight attempts (about 1.3 s) ran out once 16 or more settles overlapped (2 of 6 rounds at 16, 5 of 6 at 24;
  // reviews pg-r0b C10), and the confirmed account then ended STOPPED/INDETERMINATE through crash recovery. The retry is
  // bounded by the callback's elapsed time instead, well inside the worker's 15 s.
  it("[guard] PGB-02: 16, then 24, unrelated verified settles overlapping at once all end VERIFIED exactly once inside the worker's callback timeout; none INDETERMINATE, no effect doubled", async () => {
    const deadlocksBefore = await deadlockCount(prisma);
    for (const [k, rounds] of PGB02_OVERLAPPING_SETTLES) {
      for (let round = 0; round < rounds; round += 1) {
        const ready: Array<Awaited<ReturnType<typeof admittedMagicLink>>> = [];
        for (let i = 0; i < k; i += 1) {
          const admitted = await admittedMagicLink(await createCandidateRegistrationChain(prisma));
          await consumeAdmitted(admitted);
          ready.push(admitted);
        }
        const settled = await Promise.allSettled(ready.map((r) => timed(() => settleVerified(r))));
        expect(settled.map(outcomeOf), `${k} overlapping settles, round ${round}`).toEqual(ready.map(() => "fulfilled"));
        for (const result of settled) expect((result as PromiseFulfilledResult<Timed<unknown>>).value.ms).toBeLessThan(WORKER_CALLBACK_TIMEOUT_MS);
        for (const r of ready) await expectVerifiedOnce(r);
      }
    }
    expect(await deadlockCount(prisma)).toBe(deadlocksBefore);
  }, 300_000);

  it("[guard] no link or token any test of this file was issued is held by a text or json column of the database (runs last)", async () => {
    // Every guard above that reached an issued link (admitted, refused, settled, downgraded, reconciled or raced).
    expect(ISSUED_LINKS.length).toBeGreaterThan(10);
    const needles = ISSUED_LINKS.flatMap((url) => [url, new URL(url).searchParams.get("token")!]);
    expect(needles.every((needle) => needle.length > 20)).toBe(true);
    // The scan is not vacuous: a synthetic probe value planted in an event payload is found, then rolled back.
    const probe = `synthetic-leak-probe-${randomUUID()}`;
    await prisma.$transaction(async (tx) => {
      const run = await tx.platformRun.create({ data: { id: `run-leak-probe-${randomUUID().slice(0, 8)}`, idempotencyKey: `leak-probe-${randomUUID()}` } as never });
      await tx.platformRunEvent.create({ data: { id: `leak-probe-${randomUUID()}`, runId: run.id, sequence: 1, toStatus: "DISCOVERED", stage: "probe", eventType: "LEAK_PROBE", payload: { note: `x${probe}x` } } });
      expect(await columnsContaining(tx, [probe])).toContain("PlatformRunEvent.payload=1");
      throw new Error("LEAK_PROBE_ROLLBACK");
    }, { timeout: LEAK_SCAN_TIMEOUT_MS }).catch((error: Error) => { if (error.message !== "LEAK_PROBE_ROLLBACK") throw error; });
    expect(await columnsContaining(prisma, needles)).toEqual([]);
  }, LEAK_SCAN_TIMEOUT_MS);
});

/** Rounds of each settlement race (PG-W5-R0-01); a stress run may raise it through the environment. */
const SETTLEMENT_RACE_ROUNDS = Number(process.env.EV_SETTLEMENT_RACE_ROUNDS) || 4;

/** Unrelated fulfillments per concurrent round, and rounds: four at once lost three of four settles per round before
 * the server-side retry (reviews/pg-r0 C1). A stress run may raise both through the environment. */
const CONCURRENT_FULFILLMENTS = Number(process.env.EV_CONCURRENCY_FULFILLMENTS) || 4;
const CONCURRENT_ROUNDS = Number(process.env.EV_CONCURRENCY_ROUNDS) || 3;

/** "fulfilled", or the rejection's Prisma code or message, so a failing round names what aborted. */
function outcomeOf(result: PromiseSettledResult<unknown>) {
  if (result.status === "fulfilled") return "fulfilled";
  const reason = result.reason as { code?: unknown; message?: unknown };
  return typeof reason?.code === "string" ? `${reason.code}:${String(reason.message ?? "").replace(/\s+/gu, " ").slice(-120)}` : String(reason?.message ?? reason).slice(0, 160);
}

/** Unrelated e-mail verification admits at the same moment, and rounds of each (PGB-01): fixed, so the gate is the
 * same on every run. Two at once lost one admit in every observed round before the fix (reviews pg-r0b A1). */
const PGB01_UNRELATED_ADMITS = [[2, 3], [8, 2]] as const;
/** Unrelated verified settles overlapping at once, and rounds of each (PGB-02): fixed thresholds of 16 and more. */
const PGB02_OVERLAPPING_SETTLES = [[16, 1], [24, 2]] as const;
/** The worker's timeout for an admit, consume or settle callback (callbackTimeoutMs in
 * apps/worker/src/placement-fulfillment-api-repository.ts): an answer after it is lost to the worker. */
const WORKER_CALLBACK_TIMEOUT_MS = 15_000;

type Timed<T> = Readonly<{ value: T; ms: number }>;
/** The callback's result and its wall-clock duration, as the worker's timeout sees it. */
async function timed<T>(callback: () => Promise<T>): Promise<Timed<T>> {
  const started = performance.now();
  const value = await callback();
  return { value, ms: performance.now() - started };
}

/** Deadlocks PostgreSQL has detected in this database so far. */
async function deadlockCount(prisma: PrismaClient) {
  const rows = await prisma.$queryRawUnsafe<Array<{ deadlocks: bigint }>>("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()");
  return Number(rows[0]!.deadlocks);
}

/** A candidate-route registration up to the issued magic link, as the worker holds it right before admit. */
async function issuedMagicLink(chain: Chain) {
  const flow = await registerUntilPendingEmail(chain);
  chain.mailbox.deliverLink(flow.resources.recipient);
  const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
  const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
  return { chain, flow, artifact, linkState };
}

/** The worker's admit of an issued magic link on its fresh observation. */
function admitIssued({ chain, flow, artifact, linkState }: Awaited<ReturnType<typeof issuedMagicLink>>) {
  return chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
}

/** A candidate-route registration up to an admitted magic link, as the worker leaves it right before consume. */
async function admittedMagicLink(chain: Chain) {
  const issued = await issuedMagicLink(chain);
  return { ...issued, admitted: await admitIssued(issued) };
}

type AdmittedMagicLink = Awaited<ReturnType<typeof admittedMagicLink>>;

/** The worker's consume right before it follows the admitted link. */
function consumeAdmitted({ chain, flow, artifact }: AdmittedMagicLink) {
  return chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
}

/** The worker's settlement after following the link, reporting the verified page. */
function settleVerified({ chain, flow, artifact, linkState, admitted }: AdmittedMagicLink) {
  return chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId });
}

/** A run confirmed exactly once: one settlement of its verification work, one claim, one dispatch marker, the one
 * intent settled as completed, the reservation consumed, the account VERIFIED with no result, one clean login
 * requested and delivered, no reconciliation or crash recovery, and an event log whose sequence matches the run. */
async function expectVerifiedOnce({ chain, flow, admitted }: AdmittedMagicLink) {
  const events = await chain.prisma.platformRunEvent.findMany({ where: { runId: chain.run.id }, orderBy: { sequence: "asc" }, select: { eventType: true, sequence: true, payload: true } });
  const count = (eventType: string) => events.filter((event) => event.eventType === eventType).length;
  expect(events.filter((event) => event.eventType === "FULFILLMENT_WORK_SETTLED" && (event.payload as { workRef?: string }).workRef === flow.verify.workRef)).toHaveLength(1);
  expect(count("FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).toBe(1);
  expect(count("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).toBe(1);
  expect(count("FULFILLMENT_MUTATION_CRASH_RECOVERY")).toBe(0);
  expect(await chain.prisma.placementMutationIntent.findMany({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" }, select: { id: true, status: true, reconciliationCode: true } }))
    .toEqual([{ id: admitted.mutationIntentRef, status: "SETTLED", reconciliationCode: "EMAIL_VERIFICATION_COMPLETED" }]);
  expect(await chain.prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CONSUMED", cancelledAt: null, consumedAt: expect.any(Date) });
  expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", result: null, pendingReconciliation: null });
  const requested = events.filter((event) => event.eventType === "FULFILLMENT_WORK_REQUESTED").map((event) => (event.payload as { work: { kind: string; ref: string } }).work);
  expect(requested.map((work) => work.kind)).toEqual(["OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL", "CLEAN_LOGIN"]);
  expect(chain.delivered.filter((ref) => ref === requested.at(-1)!.ref)).toHaveLength(1);
  const sequences = events.map((event) => event.sequence);
  expect(sequences.every((sequence, index) => index === 0 || sequence === sequences[index - 1]! + 1)).toBe(true);
  expect((await chain.prisma.platformRun.findUniqueOrThrow({ where: { id: chain.run.id } })).version).toBe(sequences.at(-1));
}

/** The full magic-link verification of a pending registration, as the worker performs it, up to VERIFIED. */
async function verifyByMagicLink(chain: Chain, flow: Awaited<ReturnType<typeof registerUntilPendingEmail>>) {
  chain.mailbox.deliverLink(flow.resources.recipient);
  const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: chain.workerId, timeoutMs: 5_000 }));
  const linkState = magicLinkState(chain, artifact.artifactId, artifact.url!);
  const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: chain.workerId, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: artifact.url! });
  await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: chain.workerId, artifactId: artifact.artifactId });
  await chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId });
  expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED" });
  return { artifact, linkState, admitted };
}

/** A mutation intent exactly as PrismaMutationAdmission records one, for an operation this fixture cannot route. */
async function seedAdmittedIntent(chain: Chain, flow: Awaited<ReturnType<typeof registerUntilPendingEmail>>, operation: "LOGIN_SUBMIT", observed: StructuredPageState) {
  const fulfillmentRef = await currentFulfillmentRef(chain);
  const latest = await chain.prisma.placementMutationIntent.findFirst({ where: { runId: chain.run.id }, orderBy: { mutationGeneration: "desc" } });
  const attempt = await chain.prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } });
  const intent = await chain.prisma.placementMutationIntent.create({ data: {
    idempotencyKey: `mutation:${hex(fulfillmentRef, operation)}`, runId: chain.run.id, conveyorAttemptId: chain.attempt.id, siteId: chain.site.id, targetLinkId: null,
    mutationGeneration: (latest?.mutationGeneration ?? 0) + 1, leaseGeneration: attempt.leaseGeneration, leaseOwner: attempt.leaseOwner ?? "fixture", mutationClass: operation, operation,
    logicalMutationOrdinal: 1, fulfillmentRef, observationId: observed.observationId, currentEvidenceHash: observed.hashes.executionStateHash, executionGrantId: null, budgetReservationId: null,
    contextGeneration: observed.session.contextGeneration, subjectRef: `sps-action:${hex("login", flow.resources.credential.id)}`, targetRef: null, cohortId: chain.run.cohortId,
    writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext", status: "PREPARED",
  } });
  return intent.id;
}

/** A login page after a clean login in a fresh browser context (or, with "UNPROVEN", one whose outcome is unknown). */
function loggedInState(chain: Chain, auth: "CLEAN_LOGIN_VERIFIED" | "UNPROVEN" = "CLEAN_LOGIN_VERIFIED") {
  return pageState(chain, "logged-in", {
    site: { siteId: chain.site.id, canonicalHost: chain.domain, location: { scheme: "https", origin: `https://${chain.domain}`, path: "/account", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "LOGGING_IN",
    page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth, emailVerification: "NOT_REQUIRED" },
    progress: { businessCheckpoint: auth === "CLEAN_LOGIN_VERIFIED" ? "ACCOUNT_PROVEN" : "LOGIN_SUBMITTED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "ACCOUNT", placementPersistence: "NOT_STARTED" },
  });
}

/** Every text, json and array column of the public schema whose value contains one of the needles, as
 * "table.column=count" (information_schema driven, so a new column is scanned too). */
async function columnsContaining(prisma: PrismaClient | Prisma.TransactionClient, needles: string[]) {
  const columns = await prisma.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'character', 'json', 'jsonb', 'ARRAY') ORDER BY table_name, column_name");
  const hits: string[] = [];
  for (const { table_name: table, column_name: column } of columns) {
    const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM "${table}" WHERE "${column}"::text LIKE ANY ($1::text[])`, needles.map((needle) => `%${needle}%`));
    if (rows[0]!.n) hits.push(`${table}.${column}=${rows[0]!.n}`);
  }
  return hits;
}

/** Drives the real durable chain from the initial observation to a claimed VERIFY_EMAIL work. */
async function registerUntilPendingEmail(chain: Chain, pendingObservedAt = new Date(), reservationMs = 40 * 60_000) {
  const observe = await chain.claimNext("OBSERVE_CURRENT_STATE");
  await chain.settle(observe, { kind: "OBSERVATION_COMPLETED", pageState: registrationState(chain, "observe", false), accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null });
  const register = await chain.claimNext("REGISTER");
  const resources = await seedRegistrationResources(chain, reservationMs);
  const admitted = await chain.authority.admit({ workRef: register.workRef, workerId: chain.workerId, selectedActionId: "submit-registration", pageState: registrationState(chain, "submit", true) });
  await chain.registrationResources.markSubmitted({ workRef: register.workRef, workerId: chain.workerId, credentialId: resources.credential.id, mutationIntentRef: admitted.mutationIntentRef });
  // The worker's REGISTRATION_COMPLETED for a "check your inbox" page with a reserved mailbox
  // (fulfillment-live-browser-runtime.ts:497-526).
  await chain.settle(register, {
    kind: "REGISTRATION_COMPLETED", pageState: pendingEmailState(chain, pendingObservedAt), credentialRef: resources.credential.id, mailboxLeaseRef: resources.lifecycle.id,
    authStateRef: `fulfillment_auth_${hex("auth-state", resources.credential.id).slice(0, 40)}`, mutationIntentRef: admitted.mutationIntentRef, verificationRequired: true,
  });
  const verify = await chain.claimNext("VERIFY_EMAIL");
  return { resources, registrationIntentRef: admitted.mutationIntentRef, verify, verifyClaim: verify.claimed };
}

/** Narrows the service's answer to an issued artifact (a TIMEOUT here would be a fixture error). */
function issuedArtifact(result: Awaited<ReturnType<PlatformFulfillmentEmailVerificationService["wait"]>>) {
  if (result.kind === "TIMEOUT") throw new Error("fixture expected an issued verification artifact");
  const artifact = result as Readonly<{ kind: "URL" | "OTP"; artifactId: string; url?: string; otp?: string }>;
  if (artifact.url) ISSUED_LINKS.push(artifact.url);
  return artifact;
}

async function latestFulfillmentState(chain: Chain) {
  const event = await chain.prisma.platformRunEvent.findFirstOrThrow({ where: { runId: chain.run.id, eventType: "FULFILLMENT_STATE" }, orderBy: { sequence: "desc" } });
  return (event.payload as { state: Record<string, unknown> }).state;
}

async function latestRequestedWork(chain: Chain) {
  const event = await chain.prisma.platformRunEvent.findFirstOrThrow({ where: { runId: chain.run.id, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" } });
  return (event.payload as { work: { kind: string; ref: string; generation: number } }).work;
}

async function createCandidateRegistrationChain(prisma: PrismaClient, declared?: Array<"MAGIC_LINK" | "OTP">) {
  return createRegistrationChain(prisma, "CANDIDATE", declared);
}

/** The real durable chain on the CANDIDATE route (an approved candidate draft, routed UNKNOWN/VNEXT_CANDIDATE_READY) or
 * on the KNOWN route (an operator-approved, domain-bound semantic adapter: an exact adapter in production, its version,
 * the domain binding and its vNext approval, routed KNOWN/VNEXT_SEMANTIC_ADAPTER_READY). As the conveyor does
 * (platform-conveyor.service.ts processNext), the run is created with the adapter version only on the KNOWN route: that
 * is the run's immutable lineage the durable layer reads the e-mail verification route from (PG-W5-R0-02). */
async function createRegistrationChain(prisma: PrismaClient, kind: "CANDIDATE" | "KNOWN", declared?: Array<"MAGIC_LINK" | "OTP">) {
  const suffix = randomUUID();
  const domain = `${suffix}.ec-repro.example.test`;
  const project = await prisma.project.create({ data: { number: `ec-repro-${suffix}`, targetUrl: "https://target.ec-repro.example.test", requiredLinks: 1, maxBudgetUsd: 1 } });
  const target = await prisma.targetLink.create({ data: { projectId: project.id, url: project.targetUrl, linkFormat: "plain_url" } });
  const site = await prisma.site.create({ data: { domain, url: `https://${domain}`, automationAllowed: true, requiresProxy: false } });
  await prisma.sitePermissionEvidence.create({ data: {
    siteId: site.id, evidenceType: "synthetic", evidenceReference: `synthetic:${domain}`,
    registrySource: "ec-repro-fixture", registryDigest: randomUUID(), registryRow: 1,
    scope: ["automation:execute", "content:publish"],
  } });
  const contract = candidateContract(domain, declared);
  const candidate = kind === "CANDIDATE" ? await prisma.vNextAdapterCandidateDraft.create({ data: {
    siteId: site.id, acceptedEvidenceManifestId: `manifest-${suffix}`, manifestHash: hex("manifest", suffix), snapshotHash: hex("snapshot", suffix),
    attemptOrdinal: 1, idempotencyKey: `ec-repro-${suffix}`, candidateRef: contract.candidateRef, promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
    model: "synthetic-fixture", contract: contract as never, validation: {}, missingInformation: [], status: "CANARY_ELIGIBLE",
  } }) : null;
  const knownAdapterVersionId = kind === "KNOWN" ? await seedApprovedSemanticAdapter(prisma, domain) : null;
  // Same synthetic cost configuration as platform-domain-journey.postgres.test.ts. The CAPTCHA
  // key is a placeholder that is never sent: no state in this chain carries a CAPTCHA blocker.
  const config = new ConfigService({
    BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
    VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
    CAPTCHA_PROVIDER: "capmonster", CAPMONSTER_API_KEY: "synthetic-never-sent", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.03",
  });
  const route: ConveyorExecutionRoute = candidate ? {
    route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY",
    adapterEligibilityClass: "EXECUTABLE", executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER",
    accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: true,
    candidateId: candidate.id, candidateRef: contract.candidateRef, candidateHash: contract.candidateHash,
  } : knownSemanticAdapterRoute(knownAdapterVersionId!);
  const resolver = { resolveConveyorRoute: vi.fn(async () => route) };
  const runtime = { inspect: vi.fn(async () => ({ ready: true, blockers: [] })), inspectExactAuthority: vi.fn(async () => ({ ready: true, blockers: [] })) };
  const conveyorRepository = new PlatformConveyorRepository(prisma as never);
  const conveyors = new PlatformConveyorService(conveyorRepository, {} as never, { addPlacementConveyorJob: vi.fn(async () => undefined) } as never, new PlatformFlagsService(config), resolver as never, {} as never, runtime as never, config);
  const journeys = new DomainJourneyService(prisma as never, resolver as never, {} as never, conveyors, config);
  const audit = new AuditService(prisma as never, { markWritten() {} } as never);
  const projects = new ProjectsService(prisma as never, audit, {} as never, { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver as never, config, journeys, runtime as never);
  await projects.start(project.id, undefined, { journeyDomain: domain });
  const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: target.id }, include: { attempts: true } });
  const attempt = conveyor.attempts[0]!;
  const conveyorClaim = await conveyorRepository.claim(conveyor.id, attempt.id, "ec-repro-conveyor", new Date(Date.now() + 30 * 60_000));
  if (!conveyorClaim || conveyorClaim.state !== "claimed") throw new Error("fixture conveyor attempt not claimed");
  await conveyorRepository.recordRoute(attempt.id, route, { leaseOwner: conveyorClaim.leaseOwner, leaseGeneration: conveyorClaim.leaseGeneration });
  const flags = new PlatformFlagsService(config);
  const runs = new PlatformRunService(prisma as never, flags);
  const run = await runs.createConveyorRun({ attemptId: attempt.id, conveyorId: conveyor.id, siteId: site.id, entityId: target.id, budgetMaxUsd: .26,
    adapterVersionId: route.route === "KNOWN" ? route.adapterVersionId ?? undefined : undefined });
  await conveyorRepository.bindRun(attempt.id, run.id, { leaseOwner: conveyorClaim.leaseOwner, leaseGeneration: conveyorClaim.leaseGeneration });
  const delivered: string[] = [];
  const queue = { addFulfillmentWorkJob: vi.fn(async (workRef: string) => { delivered.push(workRef); }), addPlacementConveyorJob: vi.fn(async () => undefined) };
  // The repository's clock can be moved forward (recovery delays, claim expiry); the authority and admission keep the
  // wall clock, which only fences their own leases and the 60 s evidence freshness.
  let offsetMs = 0;
  const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date(Date.now() + offsetMs), config);
  const admissions = new PrismaMutationAdmission(prisma as never, config, flags);
  const authority = new PlatformFulfillmentMutationAuthority(prisma as never, config, admissions);
  await fulfillment.ensure(run.intentId as PlacementIntentRef);
  const workerId = "ec-repro-worker";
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
  const broker = new ProductionMailBroker(mailbox.backend, async () => [domain]);
  const emailVerification = new PlatformFulfillmentEmailVerificationService(fulfillment, broker);
  /** Moves the repository clock forward, renewing the conveyor's attempt lease as the conveyor heartbeat would. */
  async function advance(ms: number) {
    offsetMs += ms;
    await prisma.placementConveyorAttempt.update({ where: { id: attempt.id }, data: { leaseExpiresAt: new Date(Date.now() + offsetMs + 30 * 60_000) } });
  }
  return { prisma, project, target, site, domain, candidate, contract, run, attempt, fulfillment, authority, workerId, delivered, claimNext, settle, advance, registrationResources, emailVerification, mailbox, conveyorRepository };
}

/** An operator-approved, domain-bound vNext semantic adapter for the domain, with a REGISTRATION route whose action keys
 * are the registration form's (registrationState), so the KNOWN chain registers through the product's own admission. */
async function seedApprovedSemanticAdapter(prisma: PrismaClient, domain: string) {
  const suffix = randomUUID().slice(0, 8);
  const contract = knownSemanticAdapterContract(domain);
  const adapter = await prisma.adapter.create({ data: { id: `ec-known-adapter-${suffix}`, type: "exact", status: "production" } as never });
  const version = await prisma.adapterVersion.create({ data: { id: `ec-known-adapter-version-${suffix}`, adapterId: adapter.id, version: 1, contract: contract as never, fingerprint: { contractHash: contract.contractHash } } });
  await prisma.adapterPlatformBinding.create({ data: { domain, adapterId: adapter.id, adapterVersionId: version.id, confidence: 1 } });
  await prisma.vNextAdapterApproval.create({ data: { adapterVersionId: version.id, domain, contractHash: contract.contractHash, candidateRef: contract.candidateRef as string, publicEvidenceId: contract.publicEvidenceId as string, reason: "synthetic approval (ec-repro KNOWN chain)" } });
  return version.id;
}

/** The resolver's answer for an approved semantic adapter (platform-resolver.ts), as the conveyor records it. */
function knownSemanticAdapterRoute(adapterVersionId: string): ConveyorExecutionRoute {
  return {
    route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE", adapterVersionId,
    executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: true,
  } as ConveyorExecutionRoute;
}

function knownSemanticAdapterContract(domain: string) {
  const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
  const body: Record<string, unknown> = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: domain, accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef: "adapter-candidate:ec-repro-known", publicEvidenceId: "public-evidence:ec-repro-known",
    entrypoints: { register: `https://${domain}/register`, login: `https://${domain}/login`, placement: `https://${domain}/settings/profile` },
    routes: {
      REGISTRATION: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
      LOGIN: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"), action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
      PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE"), action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT")],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` } as Record<string, unknown> & { contractHash: string };
}

function canonicalJson(value: unknown): string { return JSON.stringify(sortedJson(value)); }
function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson((value as Record<string, unknown>)[key])]));
  return value;
}

type Chain = Awaited<ReturnType<typeof createCandidateRegistrationChain>>;

/** In-memory stand-in for the IMAP backend behind ProductionMailBroker: no network, no mailbox
 * secret. It returns the newest message in the reserved mailbox's inbox, as the IMAP pass would;
 * recipient, freshness, host and single-use binding stay with the product broker. Tokens and codes
 * are synthetic. */
function syntheticMailbox(domain: string) {
  let inbox: Array<{ kind: "link"; url: string; recipient: string; receivedAt: Date } | { kind: "otp"; otp: string; recipient: string; receivedAt: Date } | { kind: "related"; recipient: string; receivedAt: Date } | { kind: "searchRefused"; recipient: string; receivedAt: Date }> = [];
  const backend = {
    reserve: vi.fn(async () => { throw new Error("SYNTHETIC_MAILBOX_RESERVE_NOT_USED"); }),
    waitForVerification: vi.fn(async (input: { since: Date }) => {
      const message = inbox.filter((item) => item.receivedAt >= input.since).at(-1);
      // This site's own mail with no supported link or code: what ProductionImapActivationBackend.waitForVerification
      // returns for the classifier's "related message has no supported link or code" once the poll loop's wait ends.
      if (message?.kind === "related") return { kind: "timeout" as const, reason: "verification mailbox timeout:related message has no supported link or code" };
      // C2: the server refused the IMAP SEARCH (W3 F2): the poll loop's answer once its wait ends.
      if (message?.kind === "searchRefused") return { kind: "timeout" as const, reason: "verification mailbox timeout:imap_command_failed:UID_SEARCH" };
      return message ?? { kind: "timeout" as const, reason: "no_related_verification_message" };
    }),
    waitForMagicLink: vi.fn(async () => null),
    release: vi.fn(async () => undefined),
    recordHealth: vi.fn(async () => undefined),
    validateRedirect: vi.fn(async (input: { url: string; allowedHosts: string[] }) => input.allowedHosts.includes(new URL(input.url).hostname)),
  };
  return {
    backend,
    deliverLink(recipient: string) { inbox.push({ kind: "link", url: `https://${domain}/verify-email?token=synthetic-${randomUUID()}`, recipient, receivedAt: new Date() }); },
    deliverCode(recipient: string, otp: string) { inbox.push({ kind: "otp", otp, recipient, receivedAt: new Date() }); },
    /** A link-free "we are sending you a separate confirmation" pre-mail from the site (SEC-W4-R1-02). */
    deliverPreMail(recipient: string) { inbox.push({ kind: "related", recipient, receivedAt: new Date() }); },
    /** C2: the mailbox server refuses SEARCH (NO/BAD) on every wait, until a newer message lands. */
    refuseSearch(recipient: string) { inbox.push({ kind: "searchRefused", recipient, receivedAt: new Date() }); },
    reset() { inbox = []; },
  };
}

/** Rows that PlatformFulfillmentRegistrationResourceService.bind would leave behind for a
 * mailbox-backed registration, seeded directly so no provisioning secret store is touched. */
async function seedRegistrationResources(chain: Chain, reservationMs = 40 * 60_000) {
  const { prisma, site, domain, run } = chain;
  const suffix = randomUUID();
  const planHash = hex("registration-plan", suffix);
  const bindingHash = hex("mailbox-binding", suffix);
  const ownerIdentity = `fulfillment_owner_${hex("owner", suffix).slice(0, 24)}`;
  const recipient = `ec-repro-${suffix}@mailbox.example.test`;
  const fulfillmentRef = await currentFulfillmentRef(chain);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 40 * 60_000);
  const emailAccount = await prisma.emailAccount.create({ data: { email: recipient, provider: "synthetic", status: "available", secretRef: `synthetic-mailbox-ref:${suffix}` } });
  const lease = await prisma.registrationMailboxLease.create({ data: { ownerIdentity, domain, siteId: site.id, registrationPlanHash: planHash, emailAccountId: emailAccount.id, expiresAt, sourceLane: "VNEXT", runId: run.id } });
  const allocation = await prisma.registrationMailboxAllocationReceipt.create({ data: {
    schemaVersion: "registration-mailbox-allocation/v1", ownerIdentity, domain, siteId: site.id, registrationPlanHash: planHash, emailAccountId: emailAccount.id,
    leaseId: lease.id, selectionPolicyRevision: "synthetic", selectionRank: 0, allocationHash: hex("allocation", suffix), sourceLane: "VNEXT", runId: run.id,
  } });
  const executionOperationHash = hex("execution-operation", suffix);
  // The reservation's own end (immutable once written); the mailbox lease keeps its 40 minutes.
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
  const credential = await prisma.siteAccountCredential.create({ data: {
    siteId: site.id, emailAccountId: emailAccount.id, secretRef: `synthetic-credential-ref:${suffix}`, status: "allocated",
    writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", intentId: fulfillmentRef, runId: run.id,
    registrationPlanHash: planHash, registrationAuthorityPlanHash: null, registrationBindingHash: bindingHash, registrationOwnerIdentity: ownerIdentity,
    registrationLeaseId: lease.id, registrationReceiptId: allocation.id,
  } });
  return { emailAccount, recipient, lease, allocation, reservation, lifecycle, credential };
}

async function currentFulfillmentRef(chain: Chain) {
  const accepted = await chain.prisma.platformRunEvent.findFirstOrThrow({ where: { runId: chain.run.id, eventType: "FULFILLMENT_ACCEPTED" } });
  return (accepted.payload as { state: { ref: string } }).state.ref;
}

const EVIDENCE = { ref: `ev:${"e".repeat(64)}` as const, class: "DOM" as const, digest: `sha256:${"b".repeat(64)}` as const };

function pageState(chain: Chain, observation: string, body: Partial<Omit<StructuredPageState, "hashes">>): StructuredPageState {
  const base: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: `ec-repro-${observation}-${randomUUID()}`,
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

function control(controlId: string, semanticRole: "EMAIL" | "PASSWORD" | "UNKNOWN" | "EMAIL_VERIFICATION_CODE", filled: boolean, surfaceId: string) {
  const button = semanticRole === "UNKNOWN";
  return {
    controlId, surfaceId, kind: button ? "BUTTON" as const : "INPUT" as const, ariaRole: button ? "button" as const : "textbox" as const,
    accessibleName: toSafeAccessibleName(button ? "Create account" : semanticRole === "EMAIL" ? "Email" : semanticRole === "PASSWORD" ? "Password" : "Code"),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole, labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}` as const,
    required: !button, disabled: false, completion: button ? "UNKNOWN" as const : filled ? "PRESENT" as const : "EMPTY" as const,
    capabilities: button ? ["CLICK" as const] : ["FILL" as const], validation: [],
  };
}

/** A current registration form whose actions match the candidate's REGISTRATION route keys. */
function registrationState(chain: Chain, observation: string, filled: boolean) {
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

/** The page a site shows after registration when it mails a confirmation link
 * ("check your inbox"), as the worker restates it after REGISTRATION_SUBMIT. */
function pendingEmailState(chain: Chain, observedAt = new Date()) {
  return pageState(chain, "pending-email", {
    capturedAt: observedAt.toISOString(),
    site: { siteId: chain.site.id, canonicalHost: chain.domain, location: { scheme: "https", origin: `https://${chain.domain}`, path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 2, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "PENDING" },
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
  });
}

/** The mailbox-issued magic link bound to a page state exactly as
 * apps/worker/src/browser-structured-page-state.ts (bindWorkerMagicLinkVerificationAction) binds it, through the
 * shared mailboxMagicLinkVerificationIdentity(artifactId) that admission recomputes. By default the base is a FRESH
 * observation of the pending-email page; the token-bearing URL itself is never part of the state. */
function magicLinkState(chain: Chain, artifactId: string, verificationUrl: string, base?: StructuredPageState) {
  const fresh = base ?? pendingEmailState(chain);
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

/** A fresh observation of the one-time-code form with the mailed code filled in (worker :761-772). */
function otpCodeState(chain: Chain) {
  const surfaceId = "verification-form";
  return pageState(chain, "otp-code", {
    site: { siteId: chain.site.id, canonicalHost: chain.domain, location: { scheme: "https", origin: `https://${chain.domain}`, path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL",
    page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "PENDING", emailVerification: "CODE_AVAILABLE" },
    surfaces: [{
      surfaceId, role: "VERIFICATION", formFingerprint: `sha256:${"d".repeat(64)}`, method: "POST", actionPath: "/verify-email", active: true, blockers: [],
      readiness: { required: 1, satisfied: 0, blocking: 1, commitAvailable: false },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [EVIDENCE.ref] },
    }],
    controls: [control("code-control", "EMAIL_VERIFICATION_CODE", false, surfaceId), control("verify-control", "UNKNOWN", false, surfaceId)],
    actions: [
      { actionId: "fill-verification-code", tool: "FILL", controlId: "code-control", navigationRef: null, navigation: null, valueRef: "EMAIL_VERIFICATION_CODE", semanticFamily: "FIELD:EMAIL_VERIFICATION_CODE", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [EVIDENCE.ref] },
      { actionId: "submit-verification-code", tool: "CLICK", controlId: "verify-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:VERIFICATION", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [EVIDENCE.ref] },
    ],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
  });
}

/** The worker's post-effect observation after the confirmation succeeded (worker :742-745), with the
 * token-bearing location redacted as redactWorkerMagicLinkLocation does. It is a NEW observation in the SAME browser
 * session as the admitted page (the link is followed, or the code submitted, in that page): the settlement proof
 * requires the admitted state's context generation and credential path. */
function verifiedState(chain: Chain, admitted: StructuredPageState) {
  return pageState(chain, "verified", {
    site: { siteId: chain.site.id, canonicalHost: chain.domain, location: { scheme: "https", origin: `https://${chain.domain}`, path: "/__veriflow_mailbox_verification_result__", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL",
    page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: admitted.session.contextGeneration, mode: "CREDENTIAL_BOUND", credentialPath: admitted.session.credentialPath, auth: "UNPROVEN", emailVerification: "VERIFIED" },
    progress: { businessCheckpoint: "EMAIL_VERIFIED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
  });
}

function candidateContract(exactDomain: string, declared: Array<"MAGIC_LINK" | "OTP"> = ["MAGIC_LINK", "OTP"]) {
  const routes = {
    REGISTRATION: [
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "EMAIL", semanticFamily: "FIELD:EMAIL", evidenceReferenceId: "ref-email" },
      { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "FIELD:PASSWORD", evidenceReferenceId: "ref-password" },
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
      acceptedEvidenceManifestId: "manifest-ec-repro", manifestHash: hex("manifest", exactDomain), snapshotHash: hex("snapshot", exactDomain),
      aggregatePackageHash: hex("aggregate", exactDomain), packages: [{ id: "package-ec-repro", packageHash: hex("package", exactDomain) }],
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, attemptOrdinal: 1,
    },
    entrypoints: { register: `https://${exactDomain}/register` },
    routes,
    // Hypothesis H2: explicit consent to one mailbox verification after this candidate's own registration.
    emailVerification: { shapes: declared },
    unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digest(body)}`;
  const candidateRef = `adapter-candidate-draft:${digest({ ...body, candidateHash })}`;
  return { ...body, candidateHash, candidateRef };
}

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function hex(...parts: string[]) { return createHash("sha256").update(parts.join("|")).digest("hex"); }
