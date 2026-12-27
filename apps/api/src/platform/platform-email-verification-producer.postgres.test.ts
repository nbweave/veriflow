import { createHash, randomInt } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "@nestjs/config";
import { PrismaClient, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, PlatformAiAdapterCandidateService, parseVNextAdapterCandidateDraft, type AiAdapterCandidateProposal } from "./platform-ai-adapter-candidate.service";
import { PlatformAcceptedEvidenceManifestService, PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { L1_ROUTE_POLICY_VERSION, PlatformAnonymousBrowserObservationService } from "./platform-anonymous-browser-observation.service";
import { PlatformAnonymousEnrichmentService, type ResearchHttpFetch } from "./platform-anonymous-enrichment.service";
import { stableSerialize } from "./platform-domain";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import { emailVerificationNoticeShapesFromHtml } from "./platform-email-verification-notice";
import { LOOPBACK_CHROMIUM_ARGS, LoopbackSite, loopbackBrowserFactory, traceApiCalls } from "./platform-email-verification-producer.fixture";
import { PlatformEvidenceQualificationService } from "./platform-evidence-qualification.service";
import { PlatformFlagsService } from "./platform-flags";
import type { PlatformModelPort, PlatformModelRequest } from "./platform-model-port";
import { PlatformSiteEvidencePackageService, SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION } from "./platform-site-evidence-package.service";

/**
 * Producer half of the e-mail confirmation proof on real PostgreSQL (P9, tier 1). Recorded HTML goes through the real
 * HTTP researcher, the real selected-package materializer, qualification, manifest and accepted-evidence aggregation,
 * the real candidate generator with a fake model port (no provider call), the real contract parser on the row read back
 * from PostgreSQL, and the real operator approval. No network: every page comes from the recorded map below.
 */
const databaseUrl = process.env.EMAIL_VERIFICATION_PRODUCER_TEST_DATABASE_URL ?? process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;
/** The browser half also needs the local Chromium build (PLAYWRIGHT_BROWSERS_PATH); nothing is downloaded. */
const describeBrowserPostgres = databaseUrl && process.env.PLAYWRIGHT_BROWSERS_PATH ? describe : describe.skip;

const NOTICE_FRAGMENT = "confirmation link to activate your account";
const NOTICES = {
  magicLink: `<p>After you sign up, we will email you a ${NOTICE_FRAGMENT}.</p>`,
  none: "<p>Join the community today.</p>",
  mixed: "<p>We will email you a confirmation link.</p><p>You can also confirm your email with the code we send.</p>",
  labelOnly: "",
} as const;
type NoticeVariant = keyof typeof NOTICES;

describePostgres("e-mail verification producer on PostgreSQL", () => {
  let prisma: PrismaClient;
  let operator: { id: string; email: string };

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    const email = `operator-${letters(10)}@ec-producer.example.test`;
    operator = await prisma.user.create({ data: { email, passwordHash: "p9-placeholder-not-a-password-hash", role: "operator", isActive: true }, select: { id: true, email: true } });
  });
  afterAll(async () => { await prisma?.$disconnect(); });

  it.each(["deterministic bootstrap", "synthetic model proposal"] as const)("declares MAGIC_LINK from a notice on the registration page (%s), persists it, parses it and approves it", async (mode) => {
    const site = await seedSite(prisma);
    const olderModel = new FakeModel("bootstrap");
    const older = await produce(prisma, site, "none", olderModel);
    expect(older.draft.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(older.parsed).not.toBeNull();
    expect(older.parsed!.emailVerification).toBeUndefined();
    const olderApproved = await approve(prisma, older.draft.id, operator);
    expect(olderApproved.status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);

    const model = new FakeModel(mode === "deterministic bootstrap" ? "bootstrap" : "catalog");
    const produced = await produce(prisma, site, "magicLink", model);

    expect.soft(produced.enrichment.sanitizationVersion).toBe("anonymous-enrichment-v4");
    expect.soft(pageSummary(produced.enrichment.pageSummaries, `https://${site.domain}/register`)?.emailVerificationNotices).toEqual(["MAGIC_LINK"]);
    expect.soft(noticeFacts(produced.packageFacts)).toEqual([{ url: `https://${site.domain}/register`, value: { shape: "MAGIC_LINK" } }]);
    expect(model.calls).toHaveLength(1);
    expect(produced.draft.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(produced.draft.promptVersion).toBe(AI_ADAPTER_CANDIDATE_PROMPT_VERSION);
    expect(produced.parsed).not.toBeNull();
    expect(produced.parsed!.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expect(recomputedHash(produced.draft.contract)).toBe((produced.draft.contract as { candidateHash: string }).candidateHash);
    expect(produced.draft.validation).toMatchObject({ valid: true, errors: [], emailVerificationEvidenceReferenceIds: [expect.stringMatching(/^evidence:[a-f0-9]{64}$/u)] });
    expect(produced.draft.validation).not.toHaveProperty("emailVerificationDiagnostics");
    expectPromptWithoutNotice(model.calls[0]!);

    const approved = await approve(prisma, produced.draft.id, operator);
    expect(approved.status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
    const selected = await prisma.vNextAdapterCandidateDraft.findFirst({ where: { siteId: site.id, status: "CANARY_ELIGIBLE" }, orderBy: { createdAt: "desc" }, select: { id: true, contract: true } });
    expect(selected?.id).toBe(produced.draft.id);
    const olderStored = await prisma.vNextAdapterCandidateDraft.findUniqueOrThrow({ where: { id: older.draft.id } });
    expect(olderStored.status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
    expect(parseVNextAdapterCandidateDraft(olderStored.contract)).not.toBeNull();
    expect(recomputedHash(olderStored.contract)).toBe((olderStored.contract as { candidateHash: string }).candidateHash);
    await expectNoStoredNoticeText(prisma, site.id, site.domain);
  }, 60_000);

  it("declares nothing for a registration page without a notice", async () => {
    const site = await seedSite(prisma);
    const model = new FakeModel("bootstrap");
    const produced = await produce(prisma, site, "none", model);
    expect(produced.draft.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(noticeFacts(produced.packageFacts)).toEqual([]);
    expect(produced.parsed!.emailVerification).toBeUndefined();
    expect(produced.draft.validation).not.toHaveProperty("emailVerificationDiagnostics");
    expect(produced.draft.validation).not.toHaveProperty("emailVerificationEvidenceReferenceIds");
  }, 60_000);

  it("declares nothing and records the diagnostic when the page announces both a link and a code", async () => {
    const site = await seedSite(prisma);
    const model = new FakeModel("catalog");
    const produced = await produce(prisma, site, "mixed", model);
    expect.soft(noticeFacts(produced.packageFacts).map((fact) => fact.value)).toEqual([{ shape: "MAGIC_LINK" }, { shape: "OTP" }]);
    expect(produced.draft.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(produced.parsed!.emailVerification).toBeUndefined();
    expect(produced.draft.validation).toMatchObject({ valid: true, emailVerificationDiagnostics: ["email_verification_notice_ambiguous"] });
    expectPromptWithoutNotice(model.calls[0]!);
  }, 60_000);

  it("ignores notice wording that sits only inside a form label", async () => {
    const site = await seedSite(prisma);
    const model = new FakeModel("bootstrap");
    const produced = await produce(prisma, site, "labelOnly", model);
    expect(noticeFacts(produced.packageFacts)).toEqual([]);
    expect(produced.parsed!.emailVerification).toBeUndefined();
  }, 60_000);

  it("still packages a stored v2 enrichment row, which carries no notice and so never declares", async () => {
    const site = await seedSite(prisma);
    const enrichment = await research(prisma, site, "magicLink");
    const { id: _id, createdAt: _createdAt, ...stored } = enrichment as Record<string, unknown>;
    const v2 = await prisma.anonymousSiteEnrichment.create({ data: {
      ...stored, sanitizationVersion: "anonymous-enrichment-v2",
      pageSummaries: (enrichment.pageSummaries as Array<Record<string, unknown>>).map(({ emailVerificationNotices: _notices, ...page }) => page),
    } as never });
    const model = new FakeModel("bootstrap");
    const produced = await produceFrom(prisma, site, v2, model);
    expect(noticeFacts(produced.packageFacts)).toEqual([]);
    expect(produced.draft.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(produced.parsed!.emailVerification).toBeUndefined();
  }, 60_000);
});

/**
 * The Site Laboratory path for new domains: a browser-only package. The real L1 observer runs real Chromium against a
 * loopback copy of the site (fixture module) and persists its rows to PostgreSQL; the Site Laboratory selection
 * (findEligibleBrowserObservation) and materializeBrowser package them; the rest of the chain is the one above.
 */
// L1 extraction stage budgets are wall-clock; under host CPU load a retry observes again with fresh rows (P9R0-F6).
describeBrowserPostgres("e-mail verification producer on PostgreSQL through the browser observer", { retry: 2 }, () => {
  let prisma: PrismaClient;
  let operator: { id: string; email: string };
  let artifacts: string;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    operator = await prisma.user.create({ data: { email: `operator-${letters(10)}@ec-producer.example.test`, passwordHash: "p9-placeholder-not-a-password-hash", role: "operator", isActive: true }, select: { id: true, email: true } });
    artifacts = await mkdtemp(join(tmpdir(), "p9-producer-browser-"));
  });
  afterAll(async () => { await prisma?.$disconnect(); if (artifacts) await rm(artifacts, { recursive: true, force: true }); });

  it.each([
    ["a notice JavaScript renders once the document is parsed", "magicLink", { shapes: ["MAGIC_LINK"] }, undefined],
    ["link and code notices together", "mixed", undefined, ["email_verification_notice_ambiguous"]],
    ["a notice CSS hides", "hidden", undefined, undefined],
  ] as const)("observes %s, packages the browser rows and generates the matching draft", async (_case, variant, declaration, diagnostics) => {
    const site = await seedSite(prisma);
    const loopback = new LoopbackSite({ "/register": browserRegistrationPage(variant) });
    await loopback.start();
    try {
      const batch = await prisma.adapterFactoryBatch.create({ data: { type: "BROWSER_OBSERVATION_ONLY", requestedLimit: 1, allowedStages: ["browser_observation"], filters: {}, maxBatchUsd: 0, maxSiteUsd: 0, concurrency: 1, stopConditions: {}, preview: {}, idempotencyKey: `p9-browser-${letters(16)}` } });
      const batchSite = await prisma.adapterFactoryBatchSite.create({ data: { batchId: batch.id, siteId: site.id, ordinal: 0, status: "running", riskReview: { runtime: { routePolicyVersion: L1_ROUTE_POLICY_VERSION } } } });
      const observer = PlatformAnonymousBrowserObservationService.createForTest(prisma as never, new PlatformFlagsService(new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", AI_EVIDENCE_ACQUISITION_ENABLED: "true" })), new ConfigService({ PLATFORM_ARTIFACTS_DIR: artifacts }), loopbackBrowserFactory(loopback, site.domain, () => chromium.launch({ headless: true, args: [...LOOPBACK_CHROMIUM_ARGS] })));
      const observation = await observer.observe({ siteId: site.id, batchId: batch.id, sourceUrls: [`https://${site.domain}/register`], maxPages: 1, maxBrowserSeconds: 20, maxRequests: 8 });
      expect(observation.blockedReason ?? null).toBeNull();
      await prisma.adapterFactoryBatchSite.update({ where: { id: batchSite.id }, data: { status: "enrichment_useful", result: { browserObservationId: observation.id } } });

      const stored = await prisma.browserSiteObservation.findUniqueOrThrow({ where: { id: observation.id }, include: { pageObservations: true } });
      expect(stored.sanitizationVersion).toBe("anonymous-browser-observation-v6");
      expect(stored.pageObservations.map((page) => page.sanitizationVersion)).toEqual(["browser-page-observation-v5"]);
      const shapes = (stored.pageObservations[0]!.typedEvidence as Array<{ type: string; value: string }>).filter((item) => item.type === "EMAIL_VERIFICATION_NOTICE").map((item) => item.value);
      expect(shapes).toEqual(variant === "magicLink" ? ["MAGIC_LINK"] : variant === "mixed" ? ["MAGIC_LINK", "OTP"] : []);
      // The persisted Playwright trace artifact: the observer's API calls carry the shapes only, never the body copy.
      expect(stored.traceStatus).toBe("saved");
      expect((await traceApiCalls(stored.tracePath!, [NOTICE_FRAGMENT, "We will email you a confirmation link", "confirm your email with the code"])).carrying).toEqual([]);

      const packages = new PlatformSiteEvidencePackageService(prisma as never);
      const eligible = await packages.findEligibleBrowserObservation(site.id, batch.id);
      expect(eligible?.id).toBe(observation.id);
      const packaged = await packages.materializeBrowser({ siteId: site.id, source: { id: eligible!.id, expectedContentHash: eligible!.contentHash } });
      expect(noticeFacts(packaged.package.facts as never).map((fact) => fact.value)).toEqual(shapes.map((shape) => ({ shape })));
      const model = new FakeModel("bootstrap");
      const produced = await produceFromPackage(prisma, site, packaged, model);
      expect(produced.draft.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
      expect(produced.parsed?.emailVerification).toEqual(declaration);
      if (diagnostics) expect(produced.draft.validation).toMatchObject({ emailVerificationDiagnostics: diagnostics });
      else expect(produced.draft.validation).not.toHaveProperty("emailVerificationDiagnostics");
      expect(recomputedHash(produced.draft.contract)).toBe((produced.draft.contract as { candidateHash: string }).candidateHash);
      expectPromptWithoutNotice(model.calls[0]!);
      if (declaration) expect((await approve(prisma, produced.draft.id, operator)).status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);

      const rows = JSON.stringify(await Promise.all([
        prisma.browserSiteObservation.findMany({ where: { siteId: site.id } }),
        prisma.browserPageObservation.findMany({ where: { browserSiteObservationId: observation.id }, include: { evidenceCheckpoints: true } }),
        prisma.siteEvidencePackage.findMany({ where: { domain: site.domain } }),
        prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId: site.id } }),
      ]));
      expect(rows).not.toContain(NOTICE_FRAGMENT);
      expect(rows.toLowerCase()).not.toContain("we will email you");
    } finally { await loopback.stop(); }
  }, 60_000);
});

/** The registration page as the browser sees it. The notice exists only after JavaScript runs (or only CSS-hidden),
 * so static HTML research could not see the first variant and would wrongly see the last. */
function browserRegistrationPage(variant: "magicLink" | "mixed" | "hidden") {
  const notice = variant === "magicLink" ? `<script>document.addEventListener("DOMContentLoaded", () => {
        const p = document.createElement("p"); p.textContent = ${JSON.stringify(`After you sign up, we will email you a ${NOTICE_FRAGMENT}.`)};
        document.getElementById("main").insertBefore(p, document.querySelector("form"));
      });</script>`
    : variant === "mixed" ? NOTICES.mixed
      : `<p style="display:none">After you sign up, we will email you a ${NOTICE_FRAGMENT}.</p>`;
  const html = `<!doctype html><html><head><title>Create account</title></head><body><main id="main"><h1>Create account</h1>${notice}
    <form action="/register" method="post"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
      <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="new-password" required>
      <button type="submit">Create account</button></form></main></body></html>`;
  expect(emailVerificationNoticeShapesFromHtml(html)).toEqual(variant === "magicLink" ? [] : variant === "mixed" ? ["MAGIC_LINK", "OTP"] : ["MAGIC_LINK"]);
  return html;
}

type SeededSite = { id: string; domain: string };

async function seedSite(prisma: PrismaClient): Promise<SeededSite> {
  const domain = `p${letters(10)}.ec-producer.example.test`;
  return prisma.site.create({ data: { domain, url: `https://${domain}/`, status: "candidate", automationAllowed: true, requiresCaptcha: false, priority: 1 }, select: { id: true, domain: true } });
}

function flags() {
  return new PlatformFlagsService(new ConfigService({ AI_PROVIDER_ENABLED: "true", AI_EVIDENCE_ACQUISITION_ENABLED: "true" }));
}

/** The registration site as recorded HTML. Only the notice paragraph differs between variants. */
function recordedSite(variant: NoticeVariant): ResearchHttpFetch {
  const label = variant === "labelOnly" ? `<label for="email">Email. We will email you a ${NOTICE_FRAGMENT}.</label>` : '<label for="email">Email</label>';
  const pages: Record<string, string> = {
    "/": '<!doctype html><html><head><title>Producer fixture</title></head><body><main><h1>Welcome</h1><a href="/register">Sign up</a></main></body></html>',
    "/register": `<!doctype html><html><head><title>Create account</title></head><body><main><h1>Create account</h1>${NOTICES[variant]}
      <form action="/register" method="post">${label}<input id="email" name="email" type="email">
        <label for="password">Password</label><input id="password" name="password" type="password">
        <button type="submit">Create account</button></form></main></body></html>`,
  };
  return async (input) => {
    const path = new URL(input.url).pathname;
    const body = pages[path];
    return { status: body ? 200 : 404, headers: { "content-type": path === "/robots.txt" ? "text/plain" : "text/html; charset=utf-8" }, body: body ?? "", url: input.url, redirects: 0, redirectChain: [] };
  };
}

async function research(prisma: PrismaClient, site: SeededSite, variant: NoticeVariant) {
  const config = new ConfigService({ AI_EVIDENCE_ACQUISITION_ENABLED: "true" });
  const service = PlatformAnonymousEnrichmentService.createForTest(prisma as never, flags(), config, recordedSite(variant));
  const created = await service.enrich(site.id);
  return prisma.anonymousSiteEnrichment.findUniqueOrThrow({ where: { id: created.id } });
}

async function produce(prisma: PrismaClient, site: SeededSite, variant: NoticeVariant, model: FakeModel) {
  return produceFrom(prisma, site, await research(prisma, site, variant), model);
}

async function produceFrom(prisma: PrismaClient, site: SeededSite, enrichment: { id: string; contentHash: string; sanitizationVersion: string; pageSummaries: unknown }, model: FakeModel) {
  const packaged = await new PlatformSiteEvidencePackageService(prisma as never).materializeHttp({ siteId: site.id, source: { id: enrichment.id, expectedContentHash: enrichment.contentHash } });
  return { enrichment, ...await produceFromPackage(prisma, site, packaged, model) };
}

async function produceFromPackage(prisma: PrismaClient, site: SeededSite, packaged: { package: { id: string; packageHash: string } }, model: FakeModel) {
  const qualification = await new PlatformEvidenceQualificationService(prisma as never).qualify({
    packageId: packaged.package.id, expectedPackageHash: packaged.package.packageHash, domain: site.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED",
    extractorVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, validatorRevision: "p9-producer-proof",
  });
  const manifest = await new PlatformAcceptedEvidenceManifestService(prisma as never).create({ domain: site.domain, entries: [{ packageId: packaged.package.id, packageHash: packaged.package.packageHash, qualificationId: qualification.id, qualificationHash: qualification.qualificationHash }] });
  const accepted = new PlatformAcceptedEvidenceMaterializerService(prisma as never, new PlatformEvidenceAggregationService(prisma as never));
  const generator = new PlatformAiAdapterCandidateService(prisma as never, flags(), accepted, model);
  const created = await generator.create({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash });
  const draft = await prisma.vNextAdapterCandidateDraft.findUniqueOrThrow({ where: { id: created.id } });
  const packageRow = await prisma.siteEvidencePackage.findUniqueOrThrow({ where: { id: packaged.package.id } });
  return { packageFacts: packageRow.facts as Array<{ kind: string; url: string; value: unknown }>, draft, parsed: parseVNextAdapterCandidateDraft(draft.contract) };
}

async function approve(prisma: PrismaClient, candidateId: string, operator: { id: string; email: string }) {
  const generator = new PlatformAiAdapterCandidateService(prisma as never, flags(), new PlatformAcceptedEvidenceMaterializerService(prisma as never, new PlatformEvidenceAggregationService(prisma as never)), new FakeModel("bootstrap"));
  return generator.review(candidateId, "approve", "p9 producer proof", { sub: operator.id, email: operator.email, role: "operator" } as never);
}

/** The model port double. It never leaves the process: it records the request and returns either the recorded empty
 * proposal (the generator then assembles the evidence-proved bootstrap itself) or a proposal derived only from the
 * aliases in the request's own catalog. */
class FakeModel implements PlatformModelPort {
  readonly calls: PlatformModelRequest[] = [];
  constructor(private readonly mode: "bootstrap" | "catalog") {}
  async generate(request: PlatformModelRequest) {
    this.calls.push(request);
    return { value: this.mode === "bootstrap" ? { r: "ACCOUNT_REQUIRED", f: [], m: ["REGISTRATION_EVIDENCE_MISSING"], q: 0 } : catalogProposal(request), model: "p9-fake-model", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
  }
}

function catalogProposal(request: PlatformModelRequest): AiAdapterCandidateProposal {
  const catalog = (JSON.parse(request.input) as { x: Array<{ e: string; k: string; p: string; s: Record<string, unknown> }> }).x;
  const form = catalog.find((item) => item.k === "FORM" && item.s.semantic === "REGISTER");
  const email = catalog.find((item) => item.k === "CONTROL" && item.s.pv === "EMAIL");
  const password = catalog.find((item) => item.k === "CONTROL" && item.s.pv === "PASSWORD");
  const commit = catalog.find((item) => item.k === "CONTROL" && item.s.commit === "REGISTER");
  if (!form || !email || !password || !commit) throw new Error(`catalog_incomplete:${JSON.stringify(catalog.map((item) => [item.k, item.p, item.s]))}`);
  return { r: "ACCOUNT_REQUIRED", f: [{ n: "REGISTRATION", a: [
    { t: "NAVIGATE", e: form.e, v: null, i: "NAVIGATION" },
    { t: "FILL", e: email.e, v: "EMAIL", i: "NON_MUTATING_CONTROL" },
    { t: "FILL", e: password.e, v: "PASSWORD", i: "NON_MUTATING_CONTROL" },
    { t: "CLICK", e: commit.e, v: null, i: "REGISTRATION_SUBMIT" },
  ] }], m: [], q: .9 };
}

function expectPromptWithoutNotice(request: PlatformModelRequest) {
  const prompt = `${request.system}\n${request.input}`;
  expect(prompt).not.toContain("EMAIL_VERIFICATION_NOTICE");
  expect(prompt).not.toContain("MAGIC_LINK");
  expect(prompt).not.toMatch(/\bOTP\b/u);
  expect(prompt).not.toContain(NOTICE_FRAGMENT);
  expect(prompt.toLowerCase()).not.toContain("confirm your email");
}

async function expectNoStoredNoticeText(prisma: PrismaClient, siteId: string, domain: string) {
  const rows = await Promise.all([
    prisma.anonymousSiteEnrichment.findMany({ where: { siteId } }),
    prisma.siteEvidencePackage.findMany({ where: { domain } }),
    prisma.evidenceQualification.findMany({ where: { domain } }),
    prisma.acceptedEvidenceManifest.findMany({ where: { domain } }),
    prisma.vNextAdapterCandidateDraft.findMany({ where: { siteId } }),
    prisma.auditEvent.findMany({ where: { entity: "VNextAdapterCandidateDraft" } }),
  ]);
  const stored = JSON.stringify(rows);
  expect(stored).not.toContain(NOTICE_FRAGMENT);
  expect(stored.toLowerCase()).not.toContain("we will email you");
}

function pageSummary(value: unknown, url: string) {
  return (Array.isArray(value) ? value : []).find((page: Record<string, unknown>) => page.finalUrl === url || page.url === url) as Record<string, unknown> | undefined;
}
function noticeFacts(facts: Array<{ kind: string; url: string; value: unknown }>) {
  return facts.filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map((fact) => ({ url: fact.url, value: fact.value }));
}
function recomputedHash(contract: unknown) {
  const { candidateHash: _hash, candidateRef: _ref, ...body } = contract as Record<string, unknown>;
  return `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}`;
}
function letters(count: number) { return Array.from({ length: count }, () => String.fromCharCode(97 + randomInt(26))).join(""); }
