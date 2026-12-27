import { PrismaClient, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import type { StructuredPageState } from "@veriflow/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";
import {
  CHAIN_WORKER_ID, SYNTHETIC_TOKEN_PREFIX, columnsContaining, eventCount, intentCount, issuedArtifact, latestFulfillmentState, latestRequestedWork,
  magicLinkState, registerUntilPendingEmail, startCandidateRouteChain, verifiedState, type CandidateRouteChain, type PendingEmailFlow,
} from "./testing/email-verification-consumer/candidate-route-chain";
import type { RelevantSeedWrites } from "./testing/email-verification-consumer/seed-writes";
import { FakeModel, NOTICE_NEEDLES, approve, noticeFacts, produce, promptNoticeLeaks, recomputedHash, seedOperator, seedSite, type NoticeVariant, type Operator, type SeededSite } from "./testing/email-verification-consumer/producer";

/**
 * Tier 2 of the e-mail confirmation proof (mission VERIFLOW-EMAIL-CONFIRMATION-20261024, W3C; P9 consumer plan, design
 * commit 6): a PRODUCER-MADE draft drives the REAL integrated candidate-route consumer on PostgreSQL.
 *
 * Producer (real): recorded registration-page HTML -> PlatformAnonymousEnrichmentService (createForTest fetch seam, no
 * network) -> materializeHttp -> qualification -> accepted evidence manifest -> PlatformAiAdapterCandidateService with
 * a fake model port (exactly one call, never a provider) -> the persisted draft re-read from PostgreSQL and parsed with
 * the real parser -> the real operator review (approve) -> CANARY_ELIGIBLE.
 * Selection (real): AdapterResolverService.resolveConveyorRoute answers ProjectsService.start/DomainJourneyService and
 * PlatformConveyorService.processNext, which records the selected route, creates and binds the run and hands it to the
 * durable fulfillment. The test never builds the route.
 * Consumer (real, as integrated at 5e90dde): PrismaPlacementFulfillmentRepository, PlatformFulfillmentMutationAuthority
 * and PrismaMutationAdmission (REGISTER, then EMAIL_VERIFICATION_SUBMIT: declared intersect admitted),
 * PlatformFulfillmentEmailVerificationService and ProductionMailBroker. Stand-ins (see the helper modules): the model
 * port, the browser's page states, the IMAP backend and the registration-resource rows provisioning would leave.
 *
 * Without P9 (core head 5e90dde alone) the generator never declares, so the MAGIC_LINK cases fail at the declaration
 * and the run would stop at VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED (the RED run in the W3C evidence).
 */
const databaseUrl = process.env.EMAIL_VERIFICATION_PRODUCER_TEST_DATABASE_URL ?? process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

/** A synthetic eight-digit code: long enough that a hex digest or a UUID in some column cannot match it by chance. */
const OTP_CODE = "73914826";
const NOT_DECLARED = "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED";
const EV_EVENTS = ["FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"] as const;

describePostgres("a producer-made draft drives the integrated candidate-route consumer on PostgreSQL (W3C tier 2)", () => {
  let prisma: PrismaClient;
  let operator: Operator;
  let writes: RelevantSeedWrites;
  /** Every transient value a case handled (links, tokens); the final case scans the whole database for them. */
  const handled: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    await prisma.$connect();
    writes = seedWrites(prisma);
    operator = await seedOperator(prisma);
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it.each(["deterministic bootstrap", "synthetic model proposal"] as const)(
    "MAGIC_LINK (%s): a link notice on the recorded registration page is declared by the real producer, selected by the real resolver, and the mailed link is admitted, consumed and settled VERIFIED, then CLEAN_LOGIN is requested",
    async (mode) => {
      const site = await seedSite(prisma, writes);
      // An older approved draft of the same site without a declaration: the resolver must prefer the newer producer row.
      const older = await produceApproved(site, "none", new FakeModel("bootstrap"));
      expect(older.parsed?.emailVerification).toBeUndefined();

      const model = new FakeModel(mode === "deterministic bootstrap" ? "bootstrap" : "catalog");
      const produced = await produce(prisma, site, "magicLink", model);
      expect(model.calls).toHaveLength(1);
      expect(produced.draft).toMatchObject({ status: VNextAdapterCandidateDraftStatus.STATIC_VALIDATED, promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION });
      // The persisted row, read back and parsed with the real parser, declares exactly the link shape (P9).
      const stored = await prisma.vNextAdapterCandidateDraft.findUniqueOrThrow({ where: { id: produced.draft.id } });
      const parsed = parseVNextAdapterCandidateDraft(stored.contract);
      expect(parsed?.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
      expect(recomputedHash(stored.contract)).toBe(parsed!.candidateHash);
      expect(noticeFacts(produced.packageFacts)).toEqual([{ url: `https://${site.domain}/register`, value: { shape: "MAGIC_LINK" } }]);
      expect(parsed!.routes.REGISTRATION?.map((action) => `${action.tool}|${action.derivedIntent}|${action.valueRef ?? ""}`))
        .toEqual(["NAVIGATE|NAVIGATION|", "FILL|NON_MUTATING_CONTROL|EMAIL", "FILL|NON_MUTATING_CONTROL|PASSWORD", "CLICK|REGISTRATION_SUBMIT|"]);
      expect(parsed!.entrypoints.register).toBe(`https://${site.domain}/register`);
      expect(promptNoticeLeaks(model.calls[0]!)).toEqual([]);
      expect((await approve(prisma, produced.draft.id, operator)).status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
      expect(await prisma.auditEvent.count({ where: { entity: "VNextAdapterCandidateDraft", entityId: produced.draft.id, action: "vnext_adapter_candidate_approved_for_project_canary" } })).toBe(1);

      const chain = await startCandidateRouteChain(prisma, site, writes);
      expectSelectedProducerRow(chain, produced.draft.id, parsed!);
      const flow = await registerUntilPendingEmail(chain);
      // REGISTER was admitted against the producer route's commit and settled once; verification is required.
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: flow.registrationIntentRef } }))
        .toMatchObject({ operation: "REGISTRATION_SUBMIT", status: "SETTLED", reconciliationCode: "REGISTRATION_COMPLETED", runId: chain.run.id, siteId: site.id });
      expect(await latestFulfillmentState(chain)).toMatchObject({ accountRoute: "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED", credentialRef: flow.resources.credential.id, mailboxLeaseRef: flow.resources.lifecycle.id });
      expect(flow.verifyClaim).toMatchObject({ claim: { kind: "VERIFY_EMAIL", runId: chain.run.id }, execution: { accountRouteKind: "FRESH_REGISTRATION", credential: { credentialId: flow.resources.credential.id } } });
      // The wait context reads the approved producer draft: declared ["MAGIC_LINK"] intersect admitted ["MAGIC_LINK"].
      expect(await chain.fulfillment.verificationResourceContext(flow.verify.workRef, CHAIN_WORKER_ID))
        .toMatchObject({ route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"], reservationLifecycleId: flow.resources.lifecycle.id, domain: site.domain, siteId: site.id });

      const url = chain.mailbox.deliverLink(flow.resources.recipient);
      handled.push(url, new URL(url).searchParams.get("token")!);
      const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, timeoutMs: 5_000 }));
      expect(artifact).toMatchObject({ kind: "URL", url, admittedShapes: ["MAGIC_LINK"] });
      expect(chain.mailbox.polls()).toBe(1);
      const issued = await prisma.platformRunEvent.findMany({ where: { runId: chain.run.id, eventType: "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" } });
      expect(issued.map((event) => event.payload)).toEqual([expect.objectContaining({
        schemaVersion: "fulfillment-verification-artifact/v2", workRef: flow.verify.workRef, artifactId: artifact.artifactId, kind: "URL",
        reservationLifecycleId: flow.resources.lifecycle.id, siteId: site.id,
      })]);

      // EV admission on a fresh observation names the issued artifact and its value.
      const linkState = magicLinkState(chain, artifact.artifactId, url);
      const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: url });
      expect(admitted).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", selectedActionId: linkState.actions.at(-1)!.actionId });
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } }))
        .toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT", status: "PREPARED", runId: chain.run.id, siteId: site.id, targetLinkId: null });
      await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, artifactId: artifact.artifactId });
      // Settlement with proof: the post-effect observation, the claimed artifact and the admitted intent.
      await chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId });
      expect(await prisma.placementMutationIntent.findUniqueOrThrow({ where: { id: admitted.mutationIntentRef } })).toMatchObject({ status: "SETTLED", reconciliationCode: "EMAIL_VERIFICATION_COMPLETED" });
      expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: flow.resources.lifecycle.id } })).toMatchObject({ status: "CONSUMED", cancelledAt: null, consumedAt: expect.any(Date) });
      expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", credentialRef: flow.resources.credential.id, result: null });
      // The next boundary: a clean login of exactly this registration's credential.
      const login = await chain.claimNext("CLEAN_LOGIN");
      expect(login.claimed).toMatchObject({ claim: { kind: "CLEAN_LOGIN" }, execution: { credential: { credentialId: flow.resources.credential.id } } });

      expect(await intentCount(chain, "REGISTRATION_SUBMIT")).toBe(1);
      expect(await intentCount(chain, "EMAIL_VERIFICATION_SUBMIT")).toBe(1);
      expect(await eventCount(chain, "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED")).toBe(1);
      expect(await eventCount(chain, "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).toBe(1);
      expect(await eventCount(chain, "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).toBe(1);
      expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.conveyor.id } })).toBe(1);
      expect(chain.mailbox.polls()).toBe(1);
      // The model port was used once, by the generator; fulfillment never reached it.
      expect(model.calls).toHaveLength(1);
      expect((await columnsContaining(prisma, [url, new URL(url).searchParams.get("token")!])).hits).toEqual([]);
    },
    120_000,
  );

  it.each([
    ["notice-free", "none", undefined],
    ["mixed link and code", "mixed", ["email_verification_notice_ambiguous"]],
  ] as const)("N1 (%s registration page): no declaration, so the wait answers 409 VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED before any poll; nothing is issued, claimed or consumed and no successor registration or attempt follows", async (_label, variant, diagnostics) => {
    const site = await seedSite(prisma, writes);
    const produced = await produceApproved(site, variant, new FakeModel("bootstrap"));
    expect(produced.parsed?.emailVerification).toBeUndefined();
    if (diagnostics) expect(produced.draft.validation).toMatchObject({ valid: true, emailVerificationDiagnostics: diagnostics });
    else expect(produced.draft.validation).not.toHaveProperty("emailVerificationDiagnostics");
    expect(produced.draft.validation).not.toHaveProperty("emailVerificationEvidenceReferenceIds");

    const chain = await startCandidateRouteChain(prisma, site, writes);
    expectSelectedProducerRow(chain, produced.draft.id, produced.parsed!);
    const flow = await registerUntilPendingEmail(chain);
    expect(await chain.fulfillment.verificationResourceContext(flow.verify.workRef, CHAIN_WORKER_ID)).toMatchObject({ route: "CANDIDATE", admittedShapes: [] });
    // A real confirmation link is already waiting: only the declaration check can keep it from the worker.
    const url = chain.mailbox.deliverLink(flow.resources.recipient);
    handled.push(url, new URL(url).searchParams.get("token")!);
    const refused = await waitRefusal(chain, flow);
    expect(refused).toMatchObject({ status: 409, message: NOT_DECLARED });
    expect(JSON.stringify(refusalBody(refused))).not.toMatch(/token|synthetic-|https?:/u);
    expect(chain.mailbox.polls()).toBe(0);
    await expectNoVerificationAndNoSuccessor(chain, flow);
  }, 120_000);

  it("N9 (OTP-only notice): the producer declaration admits only OTP and issues the site-bound code for bounded pre-fill admission", async () => {
    const site = await seedSite(prisma, writes);
    const produced = await produceApproved(site, "code", new FakeModel("bootstrap"));
    expect(produced.parsed?.emailVerification).toEqual({ shapes: ["OTP"] });
    expect(noticeFacts(produced.packageFacts)).toEqual([{ url: `https://${site.domain}/register`, value: { shape: "OTP" } }]);
    const chain = await startCandidateRouteChain(prisma, site, writes);
    expectSelectedProducerRow(chain, produced.draft.id, produced.parsed!);
    const flow = await registerUntilPendingEmail(chain);
    expect(await chain.fulfillment.verificationResourceContext(flow.verify.workRef, CHAIN_WORKER_ID)).toMatchObject({ route: "CANDIDATE", admittedShapes: ["OTP"] });
    chain.mailbox.deliverCode(flow.resources.recipient, OTP_CODE);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, timeoutMs: 5_000 }));
    expect(artifact.kind).toBe("OTP");
    expect(artifact.admittedShapes).toEqual(["OTP"]);
    expect("otp" in artifact && artifact.otp === OTP_CODE).toBe(true);
    expect(chain.mailbox.polls()).toBe(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: chain.run.id, operation: "EMAIL_VERIFICATION_SUBMIT" } })).toBe(0);
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED" });
  }, 120_000);

  it("leak scan: after every case, no text or json column of the database holds a mailed link, token or code, or any notice wording", async () => {
    expect(handled.length).toBeGreaterThanOrEqual(8);
    // Positive control: the scanner finds a value that is stored (the operator's synthetic address), case-insensitively.
    expect((await columnsContaining(prisma, [operator.email.toUpperCase()])).hits).toEqual(["User.email=1"]);
    const scan = await columnsContaining(prisma, [...handled, SYNTHETIC_TOKEN_PREFIX, "token=", OTP_CODE, ...NOTICE_NEEDLES]);
    expect(scan.scannedColumns).toBeGreaterThan(500);
    expect(scan.hits).toEqual([]);
  }, 120_000);

  async function produceApproved(site: SeededSite, variant: NoticeVariant, model: FakeModel) {
    const produced = await produce(prisma, site, variant, model);
    expect(model.calls).toHaveLength(1);
    expect(promptNoticeLeaks(model.calls[0]!)).toEqual([]);
    expect(produced.draft.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(produced.parsed).not.toBeNull();
    expect(recomputedHash(produced.draft.contract)).toBe(produced.parsed!.candidateHash);
    expect((await approve(prisma, produced.draft.id, operator)).status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
    return produced;
  }
});

/** The seed writes to models the M1 writer-ownership guard registers, kept in this test file (see seed-writes.ts). */
function seedWrites(prisma: PrismaClient): RelevantSeedWrites {
  return {
    sitePermissionEvidence: (data) => prisma.sitePermissionEvidence.create({ data }),
    registrationMailboxLease: (data) => prisma.registrationMailboxLease.create({ data }),
    registrationMailboxAllocationReceipt: (data) => prisma.registrationMailboxAllocationReceipt.create({ data }),
    siteAccountCredential: (data) => prisma.siteAccountCredential.create({ data }),
  };
}

/** The real resolver picked the producer's persisted row, and processNext recorded exactly that on the attempt. */
function expectSelectedProducerRow(chain: CandidateRouteChain, candidateId: string, parsed: { candidateRef: string; candidateHash: string }) {
  expect(chain.resolved).toMatchObject({
    route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER",
    accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: true, candidateId, candidateRef: parsed.candidateRef, candidateHash: parsed.candidateHash,
  });
  expect(chain.processed).toMatchObject({ state: "fulfillment_queued" });
  expect(chain.attempt).toMatchObject({ route: "UNKNOWN", platformRunId: chain.run.id });
  expect(chain.attempt.blockerDetail).toMatchObject({ routeReason: "VNEXT_CANDIDATE_READY", candidateId, candidateRef: parsed.candidateRef, candidateHash: parsed.candidateHash });
}

async function waitRefusal(chain: CandidateRouteChain, flow: PendingEmailFlow) {
  return chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, timeoutMs: 5_000 }).then(
    (value) => { throw new Error(`fixture expected a refusal, got ${value.kind}`); },
    (error: unknown) => error as Error & { status?: number; getResponse?: () => unknown },
  );
}

function refusalBody(error: { getResponse?: () => unknown }) { return error.getResponse?.() ?? null; }

/** Nothing was issued, claimed or consumed; the worker's terminal stop for the refusal (the shared terminal-code
 * mapping: WORK_STOPPED UNSUPPORTED NEW_INTENT email-verification-admission:<code>) creates no second registration,
 * no new REGISTER work and no successor attempt. */
async function expectNoVerificationAndNoSuccessor(chain: CandidateRouteChain, flow: PendingEmailFlow) {
  for (const eventType of EV_EVENTS) expect(await eventCount(chain, eventType)).toBe(0);
  expect(await intentCount(chain, "EMAIL_VERIFICATION_SUBMIT")).toBe(0);
  const prior = (await latestFulfillmentState(chain)).latestPageState as StructuredPageState;
  const diagnosticRef = `email-verification-admission:${NOT_DECLARED.toLowerCase()}`;
  await chain.settle(flow.verify, { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef, pageState: prior });
  expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFICATION_REQUIRED", result: { kind: "STOPPED", disposition: "UNSUPPORTED", diagnosticRef } });
  expect((await latestRequestedWork(chain)).kind).not.toBe("REGISTER");
  expect(await intentCount(chain, "REGISTRATION_SUBMIT")).toBe(1);
  expect(await chain.prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.conveyor.id } })).toBe(1);
  expect(await chain.prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({ status: "TERMINAL", blockerCode: diagnosticRef });
  expect(await chain.prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: flow.resources.credential.id } })).toMatchObject({ status: "submitted" });
  for (const eventType of EV_EVENTS) expect(await eventCount(chain, eventType)).toBe(0);
  expect(chain.mailbox.polls()).toBe(0);
}
