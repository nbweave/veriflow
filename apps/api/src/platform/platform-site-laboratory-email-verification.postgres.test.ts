import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "@nestjs/config";
import { AdapterFactoryCandidateStatus, PrismaClient, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PlatformAcceptedEvidenceManifestService } from "./platform-accepted-evidence-manifest.service";
import { AUTONOMOUS_FACTORY_OPERATOR, PlatformAdapterFactoryService } from "./platform-adapter-factory.service";
import { PlatformAnonymousBrowserObservationService } from "./platform-anonymous-browser-observation.service";
import { PlatformAnonymousEnrichmentService } from "./platform-anonymous-enrichment.service";
import { admittedEmailVerificationShapes } from "./platform-email-verification-contract";
import { PlatformEvidenceQualificationService } from "./platform-evidence-qualification.service";
import { PlatformFlagsService } from "./platform-flags";
import { AdapterResolverService } from "./platform-resolver";
import { PlatformSiteEvidencePackageService } from "./platform-site-evidence-package.service";
import { parseVNextAdapterCandidateDraft } from "./platform-vnext-adapter-candidate-contract";
import { SiteLaboratoryCandidateLifecycleService } from "./site-laboratory-candidate-lifecycle.service";
import {
  CHAIN_WORKER_ID, columnsContaining, eventCount, intentCount, issuedArtifact, latestFulfillmentState, magicLinkState, registerUntilPendingEmail,
  startCandidateRouteChain, verifiedState,
} from "./testing/email-verification-consumer/candidate-route-chain";
import { LOOPBACK_CHROMIUM_ARGS, LoopbackSite, loopbackBrowserFactory } from "./testing/email-verification-consumer/loopback-browser";
import type { RelevantSeedWrites } from "./testing/email-verification-consumer/seed-writes";
import {
  FakeModel, HOME_PAGE_HTML, LINK_NOTICE_FRAGMENT, NOTICE_NEEDLES, NOTICES, generator, noticeFacts, promptNoticeLeaks, recordedFetch, registrationPageHtml,
  seedOperator, seedSite, type Operator,
} from "./testing/email-verification-consumer/producer";

/**
 * P9 review F10 / LEAD DECISIONS section 9 (W3C, mission VERIFLOW-EMAIL-CONFIRMATION-20261024): the owner-visible
 * consequence of P9 under the EXISTING Site Laboratory automatic promotion, pinned exactly as the policy stands (no
 * product change).
 *
 * Driven for real on PostgreSQL:
 * - L1 browser research: PlatformAdapterFactoryService.createBrowserBatch + startBrowserBatch (the factory's own L1
 *   batch, with the autonomous actor) with the REAL PlatformAnonymousBrowserObservationService and real headless Chromium
 *   against a loopback page this test serves (no host name resolves; nothing leaves the machine);
 * - the Site Laboratory preparation batch: the exact two factory calls of SiteLaboratoryService.start(PREPARE_ADAPTER)
 *   for an autonomous actor (previewCandidatePreparation, createHttpBatch);
 * - the worker's entry SiteLaboratoryCandidateLifecycleService.processBatchFromWorker: the real HTTP stage (recorded
 *   fetch seam), then candidate preparation, which prefers the eligible browser observation (the prior-observation
 *   branch, site-laboratory-candidate-lifecycle.service.ts:79-85; the project-run browser branch :89-98 is not
 *   exercised), the real package, qualification, manifest, generator (fake model port, one call) and the existing
 *   automatic promotion STATIC_VALIDATED -> CANARY_ELIGIBLE (:146-158), gated only on site state and permission.
 * Not real: the model (fake port, never a provider), and in the consequence chain the browser page states and the IMAP
 * backend (see candidate-route-chain.ts).
 *
 * On the pre-P9 core head the browser observer records no notice, so the declaring case fails at the declaration
 * (the RED run in the W3C evidence); the notice-free case passes there too, because the promotion policy predates P9.
 */
const databaseUrl = process.env.EMAIL_VERIFICATION_PRODUCER_TEST_DATABASE_URL ?? process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
/** Also needs the local Chromium build (PLAYWRIGHT_BROWSERS_PATH); nothing is downloaded. */
const describeBrowserPostgres = databaseUrl && process.env.PLAYWRIGHT_BROWSERS_PATH ? describe : describe.skip;

/** The notice exists only after JavaScript runs, so static HTTP research cannot see it: only the browser package can
 * carry it into the draft. */
const RENDERED_LINK_NOTICE = `<script>addEventListener("load", () => setTimeout(() => {
        const p = document.createElement("p"); p.textContent = ${JSON.stringify(`After you sign up, we will email you a ${LINK_NOTICE_FRAGMENT}.`)};
        document.getElementById("main").insertBefore(p, document.querySelector("form"));
      }, 60));</script>`;

describeBrowserPostgres("Site Laboratory automatic promotion of browser-researched drafts with and without an e-mail verification notice (W3C, P9 review F10)", () => {
  let prisma: PrismaClient;
  let operator: Operator;
  let writes: RelevantSeedWrites;
  let artifacts: string;
  const handled: string[] = [];

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    await prisma.$connect();
    writes = seedWrites(prisma);
    operator = await seedOperator(prisma);
    artifacts = await mkdtemp(join(tmpdir(), "w3c-site-laboratory-"));
  });
  afterAll(async () => {
    await prisma?.$disconnect();
    if (artifacts) await rm(artifacts, { recursive: true, force: true });
  });

  it("owner-visible consequence (LEAD DECISIONS 9, P9 review F10): Site Laboratory's existing automatic promotion makes a browser-researched draft that declares MAGIC_LINK from a registration-page notice CANARY_ELIGIBLE with no operator review, and its candidate route then confirms a mailed link automatically", async () => {
    const prepared = await prepareThroughSiteLaboratory(RENDERED_LINK_NOTICE);
    const { site, draft, parsed } = prepared;
    // Promotion with no operator review: no approval audit event; both research batches have no human approver.
    expect(draft.status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
    expect(await prisma.auditEvent.count({ where: { entity: "VNextAdapterCandidateDraft", entityId: draft.id } })).toBe(0);
    // The declaration came from the browser package's notice (P9), and only from it.
    expect(noticeFacts(prepared.packageFacts)).toEqual([{ url: `https://${site.domain}/register`, value: { shape: "MAGIC_LINK" } }]);
    expect(parsed.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expect(draft.validation).toMatchObject({ valid: true, errors: [], emailVerificationEvidenceReferenceIds: [expect.stringMatching(/^evidence:[a-f0-9]{64}$/u)] });
    expect(admittedEmailVerificationShapes("CANDIDATE", parsed.emailVerification?.shapes)).toEqual(["MAGIC_LINK"]);
    // The batch's own HTTP stage read the same page without the script-rendered notice.
    expect(prepared.httpRegisterNotices).toEqual([]);

    // Consequence: the real resolver routes the auto-promoted draft, and the integrated candidate route admits,
    // consumes and settles a mailed link for it. No human looked at this site at any step.
    const chain = await startCandidateRouteChain(prisma, site, writes);
    expect(chain.resolved).toMatchObject({ route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", candidateId: draft.id, candidateRef: parsed.candidateRef, candidateHash: parsed.candidateHash, accountRouteKind: "FRESH_REGISTRATION" });
    expect(chain.attempt.blockerDetail).toMatchObject({ routeReason: "VNEXT_CANDIDATE_READY", candidateId: draft.id });
    const flow = await registerUntilPendingEmail(chain);
    expect(await chain.fulfillment.verificationResourceContext(flow.verify.workRef, CHAIN_WORKER_ID)).toMatchObject({ route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] });
    const url = chain.mailbox.deliverLink(flow.resources.recipient);
    handled.push(url, new URL(url).searchParams.get("token")!);
    const artifact = issuedArtifact(await chain.emailVerification.wait({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, timeoutMs: 5_000 }));
    expect(artifact).toMatchObject({ kind: "URL", url });
    const linkState = magicLinkState(chain, artifact.artifactId, url);
    const admitted = await chain.authority.admit({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, selectedActionId: linkState.actions.at(-1)!.actionId, pageState: linkState, verificationArtifactRef: artifact.artifactId, verificationValue: url });
    expect(admitted).toMatchObject({ operation: "EMAIL_VERIFICATION_SUBMIT" });
    await chain.emailVerification.consume({ workRef: flow.verify.workRef, workerId: CHAIN_WORKER_ID, artifactId: artifact.artifactId });
    await chain.settle(flow.verify, { kind: "EMAIL_VERIFICATION_COMPLETED", pageState: verifiedState(chain, linkState), mutationIntentRef: admitted.mutationIntentRef, artifactRef: artifact.artifactId });
    expect(await latestFulfillmentState(chain)).toMatchObject({ accountState: "VERIFIED", credentialRef: flow.resources.credential.id });
    expect((await chain.claimNext("CLEAN_LOGIN")).claimed).toMatchObject({ claim: { kind: "CLEAN_LOGIN" } });
    expect(await intentCount(chain, "REGISTRATION_SUBMIT")).toBe(1);
    expect(await eventCount(chain, "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED")).toBe(1);
    expect(await eventCount(chain, "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).toBe(1);
    // Still no review of this draft after the whole confirmation, and the model was used once (by the generator).
    expect(await prisma.auditEvent.count({ where: { entity: "VNextAdapterCandidateDraft", entityId: draft.id } })).toBe(0);
    expect(prepared.model.calls).toHaveLength(1);
  }, 180_000);

  it("current policy pinned (P9 review F10): Site Laboratory's existing automatic promotion makes a notice-free browser-researched draft CANARY_ELIGIBLE with no operator review and WITHOUT a declaration, so its candidate route admits no e-mail verification shape", async () => {
    const prepared = await prepareThroughSiteLaboratory(NOTICES.none);
    const { site, draft, parsed } = prepared;
    expect(draft.status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
    expect(await prisma.auditEvent.count({ where: { entity: "VNextAdapterCandidateDraft", entityId: draft.id } })).toBe(0);
    expect(noticeFacts(prepared.packageFacts)).toEqual([]);
    expect(parsed.emailVerification).toBeUndefined();
    expect(draft.validation).not.toHaveProperty("emailVerificationDiagnostics");
    expect(draft.validation).not.toHaveProperty("emailVerificationEvidenceReferenceIds");
    expect(admittedEmailVerificationShapes("CANDIDATE", parsed.emailVerification?.shapes)).toEqual([]);
    const route = await new AdapterResolverService(prisma as never, prepared.flags, prepared.config).resolveConveyorRoute({ domain: site.domain, siteId: site.id, entityId: "w3c-notice-free-entity", automationAllowed: true, humanGates: [] });
    expect(route).toMatchObject({ route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", candidateId: draft.id, candidateHash: parsed.candidateHash, accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: true });
  }, 180_000);

  it("leak scan: no notice wording, mailed link or token in any text or json column after both preparations", async () => {
    expect(handled.length).toBeGreaterThanOrEqual(2);
    expect((await columnsContaining(prisma, [operator.email.toUpperCase()])).hits).toEqual(["User.email=1"]);
    const scan = await columnsContaining(prisma, [...handled, "token=", ...NOTICE_NEEDLES]);
    expect(scan.scannedColumns).toBeGreaterThan(500);
    expect(scan.hits).toEqual([]);
  }, 120_000);

  /** Research (real L1 browser batch, then the Site Laboratory batch with its real HTTP stage) and candidate
   * preparation through the existing lifecycle, for a registration page with the given notice markup. */
  async function prepareThroughSiteLaboratory(notice: string) {
    const site = await seedSite(prisma, writes, "l");
    const pages = { "/": HOME_PAGE_HTML, "/register": registrationPageHtml(notice) };
    const loopback = new LoopbackSite(pages);
    await loopback.start();
    try {
      const config = new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", AI_EVIDENCE_ACQUISITION_ENABLED: "true", AI_PROVIDER_ENABLED: "true", PLATFORM_ARTIFACTS_DIR: artifacts });
      const flags = new PlatformFlagsService(config);
      // The legacy auto-promotion switch is off throughout; the Site Laboratory promotion does not read it.
      expect(flags.enabled("AI_ADAPTER_AUTO_PROMOTION")).toBe(false);
      const http = recordedFetch(pages);
      const browsers = loopbackBrowserFactory(loopback, site.domain, () => chromium.launch({ headless: true, args: [...LOOPBACK_CHROMIUM_ARGS] }));
      const observer = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, flags, config, browsers);
      const factory = new PlatformAdapterFactoryService(prisma as never, config, PlatformAnonymousEnrichmentService.createForTest(prisma as never, flags, config, http), undefined, flags, observer);

      // 1. L1 browser research of the registration page, through the factory's own L1 batch, with the autonomous actor
      //    that project browser preparation uses when no human approved the parent (prepareProjectBrowser).
      const browserBatch = await factory.createBrowserBatch({ siteIds: [site.id], sourceUrls: [`https://${site.domain}/register`] }, AUTONOMOUS_FACTORY_OPERATOR);
      await factory.startBrowserBatch(browserBatch.id, AUTONOMOUS_FACTORY_OPERATOR);
      expect(await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: browserBatch.id } })).toMatchObject({ type: "BROWSER_OBSERVATION_ONLY", status: "completed", approvedById: null });
      const browserSite = await prisma.adapterFactoryBatchSite.findFirstOrThrow({ where: { batchId: browserBatch.id, siteId: site.id } });
      expect(browserSite.status).toBe("enrichment_useful");
      const browserObservationId = (browserSite.result as { browserObservationId?: string }).browserObservationId;
      expect(loopback.hits.get("/register")).toBeGreaterThanOrEqual(1);
      expect(browsers.refused).toEqual([]);

      // 2. The Site Laboratory preparation batch, exactly as SiteLaboratoryService.start(PREPARE_ADAPTER) creates it
      //    for an autonomous actor.
      const preview = await factory.previewCandidatePreparation({ siteIds: [site.id], concurrency: 1, maxAiAttemptsPerSite: 2 });
      expect(preview).toMatchObject({ admitted: true });
      const batch = await factory.createHttpBatch({ siteIds: [site.id], maxBatchUsd: preview.limits.maxBatchUsd, concurrency: 1, selectionPreviewHash: preview.researchPreviewHash, candidatePlan: preview.candidatePlan! }, AUTONOMOUS_FACTORY_OPERATOR);

      // 3. The worker's entry: HTTP stage, candidate preparation, automatic promotion.
      const model = new FakeModel("bootstrap");
      const lifecycle = new SiteLaboratoryCandidateLifecycleService(
        prisma as never, factory, new PlatformSiteEvidencePackageService(prisma as never), new PlatformEvidenceQualificationService(prisma as never),
        new PlatformAcceptedEvidenceManifestService(prisma as never), generator(prisma, model),
      );
      await lifecycle.processBatchFromWorker(batch.id);

      const batchRow = await prisma.adapterFactoryBatch.findUniqueOrThrow({ where: { id: batch.id }, include: { events: true, sites: true } });
      expect(batchRow).toMatchObject({ type: "HTTP_ENRICHMENT_ONLY", status: "completed", approvedById: null, projectRunId: null });
      const events = batchRow.events.map((event) => event.eventType);
      expect(events).toEqual(expect.arrayContaining(["http_stage_completed", "candidate_preparation_site_completed", "candidate_preparation_completed"]));
      expect(events).not.toContain("candidate_preparation_site_failed");
      expect(http.hits).toContain("/register");
      const drafts = await prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId: site.id } });
      expect(drafts).toHaveLength(1);
      const draft = drafts[0]!;
      expect(batchRow.events.find((event) => event.eventType === "candidate_preparation_site_completed")?.payload)
        .toEqual({ siteId: site.id, domain: site.domain, candidateId: draft.id, candidateStatus: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE, attempts: 1 });
      expect(await prisma.adapterFactoryCandidate.findUniqueOrThrow({ where: { siteId: site.id } })).toMatchObject({ status: AdapterFactoryCandidateStatus.READY_FOR_CANARY });
      expect(model.calls).toHaveLength(1);
      expect(promptNoticeLeaks(model.calls[0]!)).toEqual([]);
      const parsed = parseVNextAdapterCandidateDraft(draft.contract);
      expect(parsed).not.toBeNull();
      expect(parsed!.exactDomain).toBe(site.domain);
      expect(parsed!.accountRoute).toBe("ACCOUNT_REQUIRED");
      // The draft was generated from the browser package alone (the lifecycle prefers it over the HTTP stage's).
      const manifest = await prisma.acceptedEvidenceManifest.findUniqueOrThrow({ where: { id: draft.acceptedEvidenceManifestId } });
      const entries = manifest.packages as Array<{ packageId: string }>;
      expect(entries).toHaveLength(1);
      const packageRow = await prisma.siteEvidencePackage.findUniqueOrThrow({ where: { id: entries[0]!.packageId } });
      expect(packageRow.provenance).toMatchObject({ acquisition: { sourceKind: "browser", batchId: browserBatch.id } });
      expect((packageRow.provenance as { sourceIds?: string[] }).sourceIds).toEqual([browserObservationId]);
      const httpEnrichment = await prisma.anonymousSiteEnrichment.findUniqueOrThrow({ where: { id: batchRow.sites[0]!.enrichmentId! } });
      const httpRegister = (httpEnrichment.pageSummaries as Array<{ finalUrl?: string; url?: string; emailVerificationNotices?: string[] }>)
        .find((page) => (page.finalUrl ?? page.url) === `https://${site.domain}/register`);
      expect(httpRegister).toBeDefined();
      return {
        site, draft, parsed: parsed!, model, config, flags, httpRegisterNotices: httpRegister!.emailVerificationNotices ?? [],
        packageFacts: packageRow.facts as Array<{ kind: string; url: string; value: unknown }>,
      };
    } finally {
      await loopback.stop();
    }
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
