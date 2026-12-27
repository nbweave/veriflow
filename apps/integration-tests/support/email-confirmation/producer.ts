import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "../../../api/node_modules/@nestjs/config";
import type { PrismaClient } from "../../../api/node_modules/@prisma/client";
import { PlatformAiAdapterCandidateService, parseVNextAdapterCandidateDraft, type AiAdapterCandidateProposal } from "../../../api/src/platform/platform-ai-adapter-candidate.service";
import { PlatformAcceptedEvidenceManifestService, PlatformAcceptedEvidenceMaterializerService } from "../../../api/src/platform/platform-accepted-evidence-manifest.service";
import { L1_ROUTE_POLICY_VERSION, PlatformAnonymousBrowserObservationService } from "../../../api/src/platform/platform-anonymous-browser-observation.service";
import { PlatformAnonymousEnrichmentService, type ResearchHttpFetch } from "../../../api/src/platform/platform-anonymous-enrichment.service";
import { LOOPBACK_CHROMIUM_ARGS, loopbackBrowserFactory, traceApiCalls } from "../../../api/src/platform/platform-email-verification-producer.fixture";
import { PlatformEvidenceAggregationService } from "../../../api/src/platform/platform-evidence-aggregation.service";
import { PlatformEvidenceQualificationService } from "../../../api/src/platform/platform-evidence-qualification.service";
import { PlatformFlagsService } from "../../../api/src/platform/platform-flags";
import type { PlatformModelPort, PlatformModelRequest } from "../../../api/src/platform/platform-model-port";
import { PlatformSiteEvidencePackageService, SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION } from "../../../api/src/platform/platform-site-evidence-package.service";
import type { ExistingCandidate } from "./api-chain";
import type { JourneyFixture } from "./journey";

/**
 * The REAL candidate producer pointed at a journey's REAL loopback fixture (P9 consumer plan, tier 3).
 *
 * Real: the HTTP researcher (PlatformAnonymousEnrichmentService, through its createForTest fetch seam), or the L1
 * browser observer (PlatformAnonymousBrowserObservationService with real Chromium, through P9's loopback browser
 * factory), the selected-package materializer, qualification, manifest, accepted-evidence aggregation, the candidate
 * generator, the contract parser on the row read back from PostgreSQL, and the operator approval.
 * Doubles: the research fetch (`loopbackResearchFetch`: https://<journey host>/* answered by the fixture's plain-HTTP
 * loopback port with `Host: <journey host>`; any other host is refused), and the generator's model port
 * (`CatalogProposalModel`: a synthetic proposal derived only from the request's own evidence catalog, citing the
 * fixture's terms checkbox; no provider call). Nothing leaves 127.0.0.1.
 */
export type ProducerResearch = "http" | "browser";

/** The fixture's registration-page notice sentences (apps/fixture/src/server.ts registerPage), as fragments: link mode
 * "After you sign up, we will email you a confirmation link to activate your account.", code mode "... a verification
 * code to confirm your email address.". Evidence for the producer, never stored as text. */
export const FIXTURE_NOTICE_FRAGMENTS = Object.freeze(["After you sign up", "we will email you", "confirmation link to activate your account", "verification code to confirm your email address"]);

/** What browser research's saved observer artifacts held, scanned before they were deleted (counts and fixed
 * `<type> <callId>` labels only; no page text). */
export type ObserverArtifactScan = Readonly<{
  /** Every file the observer saved under its PLATFORM_ARTIFACTS_DIR (traces and screenshots), across attempts. */
  files: number;
  /** Playwright trace archives among them. */
  traces: number;
  /** API calls in those traces (P9's traceApiCalls: the observer's own calls, not the test route's fulfil calls). */
  apiCalls: number;
  /** API calls whose recorded parameters or results contain a notice fragment (must be empty). */
  carryingNotice: ReadonlyArray<string>;
  /** Positive control for the same scan: API calls that carry the researched registration URL (the observer's own
   * navigation), so an empty `carryingNotice` cannot come from a scan that sees nothing. */
  carryingRegistrationUrl: number;
}>;

export type ProducedCandidate = Readonly<{
  candidate: ExistingCandidate;
  research: ProducerResearch;
  /** Fixture requests ("METHOD /pathname") the research made. */
  researchRequests: ReadonlyArray<string>;
  /** Browser research only: each L1 observation attempt's outcome (fixed codes and counts); at most 2. */
  researchAttempts: ReadonlyArray<string>;
  /** Shapes the research recorded on the registration page, as packaged facts. */
  noticeFacts: ReadonlyArray<Readonly<{ url: string; value: unknown }>>;
  declaration: unknown;
  validation: unknown;
  generationModel: CatalogProposalModel;
  timings: Readonly<Record<string, number>>;
  /** Browser research only (null for HTTP research, which saves nothing): the scan of the observer's saved artifacts. */
  artifactScan: ObserverArtifactScan | null;
}>;

const flags = () => new PlatformFlagsService(new ConfigService({ AI_PROVIDER_ENABLED: "true", AI_EVIDENCE_ACQUISITION_ENABLED: "true" }));

export async function produceFixtureCandidate(prisma: PrismaClient, fixture: JourneyFixture, options: Readonly<{
  research: ProducerResearch;
  /** Chromium launcher for the browser observer (the test file owns browser construction). */
  launchChromium?: () => Promise<unknown>;
}>): Promise<ProducedCandidate> {
  const timings: Record<string, number> = {};
  const timed = async <T>(name: string, run: () => Promise<T>) => { const started = Date.now(); try { return await run(); } finally { timings[name] = Date.now() - started; } };
  const site = await prisma.site.create({ data: { domain: fixture.host, url: `https://${fixture.host}`, automationAllowed: true, requiresProxy: false }, select: { id: true, domain: true } });
  const operator = await prisma.user.create({ data: { email: `operator-${fixture.letters}@ec-producer-journey.test`, passwordHash: "w3e-placeholder-not-a-password-hash", role: "operator", isActive: true }, select: { id: true, email: true } });
  const mark = fixture.hits.mark();
  const researchAttempts: string[] = [];
  const { packaged, artifactScan } = options.research === "http"
    ? { packaged: await timed("researchHttp", () => researchHttp(prisma, fixture, site.id)), artifactScan: null }
    : await timed("researchBrowser", () => researchBrowser(prisma, fixture, site.id, options.launchChromium, researchAttempts));
  const researchRequests = fixture.hits.since(mark);
  const packageRow = await prisma.siteEvidencePackage.findUniqueOrThrow({ where: { id: packaged.package.id } });
  const noticeFacts = (packageRow.facts as Array<{ kind: string; url: string; value: unknown }>).filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map((fact) => Object.freeze({ url: fact.url, value: fact.value }));

  const generationModel = new CatalogProposalModel();
  const accepted = new PlatformAcceptedEvidenceMaterializerService(prisma as never, new PlatformEvidenceAggregationService(prisma as never));
  const draft = await timed("generate", async () => {
    const qualification = await new PlatformEvidenceQualificationService(prisma as never).qualify({
      packageId: packaged.package.id, expectedPackageHash: packaged.package.packageHash, domain: site.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED",
      extractorVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, validatorRevision: "w3e-producer-journey",
    });
    const manifest = await new PlatformAcceptedEvidenceManifestService(prisma as never).create({ domain: site.domain, entries: [{ packageId: packaged.package.id, packageHash: packaged.package.packageHash, qualificationId: qualification.id, qualificationHash: qualification.qualificationHash }] });
    const created = await new PlatformAiAdapterCandidateService(prisma as never, flags(), accepted, generationModel).create({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash });
    return prisma.vNextAdapterCandidateDraft.findUniqueOrThrow({ where: { id: created.id } });
  });
  if (draft.status !== "STATIC_VALIDATED") throw new Error(`TEST_PRODUCER_DRAFT_NOT_STATIC_VALIDATED:${draft.status}:${JSON.stringify(draft.validation).slice(0, 400)}`);
  const parsed = parseVNextAdapterCandidateDraft(draft.contract);
  if (!parsed) throw new Error("TEST_PRODUCER_DRAFT_DOES_NOT_PARSE");
  // Operator approval through the real review path (re-parses the stored contract), with a review model that must
  // never be called.
  const reviewModel: PlatformModelPort = { generate: async () => { throw new Error("TEST_REVIEW_MODEL_CALLED"); } };
  const approved = await timed("approve", () => new PlatformAiAdapterCandidateService(prisma as never, flags(), accepted, reviewModel)
    .review(draft.id, "approve", "w3e producer journey", { sub: operator.id, email: operator.email, role: "operator" } as never));
  if (approved.status !== "CANARY_ELIGIBLE") throw new Error(`TEST_PRODUCER_DRAFT_NOT_APPROVED:${approved.status}`);
  const contract = draft.contract as { candidateRef: string; candidateHash: string };
  return Object.freeze({
    candidate: Object.freeze({ siteId: site.id, id: draft.id, candidateRef: contract.candidateRef, candidateHash: contract.candidateHash }),
    research: options.research,
    researchRequests,
    researchAttempts: Object.freeze(researchAttempts),
    noticeFacts,
    declaration: parsed.emailVerification,
    validation: draft.validation,
    generationModel,
    timings: Object.freeze(timings),
    artifactScan,
  });
}

/** The stored research columns that vary with time or identity only, never with what the site served: the row id, the
 * site id, the observation time, the stored contentHash (computed over an aggregate that includes the observation time)
 * and the research duration. */
const RESEARCH_VOLATILE_COLUMNS: ReadonlySet<string> = new Set(["id", "siteId", "observedAt", "contentHash", "durationMs"]);
/** Keys removed at every depth inside the remaining columns: each observed target carries the observation time and an
 * evidenceHash computed over the target INCLUDING that time (platform-anonymous-enrichment.service.ts target()). */
const RESEARCH_TIME_DERIVED_KEYS: ReadonlySet<string> = new Set(["observedAt", "evidenceHash"]);

function withoutTimeDerivedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimeDerivedKeys);
  if (value === null || typeof value !== "object" || value.constructor !== Object) return value === null || typeof value !== "object" ? value : String(value);
  return Object.fromEntries(Object.entries(value).filter(([key]) => !RESEARCH_TIME_DERIVED_KEYS.has(key)).map(([key, item]) => [key, withoutTimeDerivedKeys(item)]));
}

/**
 * The REAL HTTP researcher's evidence for one site, as a digest of every stored AnonymousSiteEnrichment column except the
 * volatile ones (RESEARCH_VOLATILE_COLUMNS), with the time-derived keys removed inside them (RESEARCH_TIME_DERIVED_KEYS),
 * and the fixture requests the research made. That row is all the selected
 * package materializer reads from HTTP research, so an equal digest means equal producer evidence. Research only:
 * nothing is packaged, qualified or generated. For the E2E-W5-R0-04 pin, which researches one host served by differently
 * configured fixtures.
 */
export async function researchHttpEvidenceDigest(prisma: PrismaClient, fixture: Pick<JourneyFixture, "host" | "fixturePort" | "hits">, siteId: string) {
  const mark = fixture.hits.mark();
  const service = PlatformAnonymousEnrichmentService.createForTest(prisma as never, flags(), new ConfigService({ AI_EVIDENCE_ACQUISITION_ENABLED: "true" }), loopbackResearchFetch(fixture));
  const created = await service.enrich(siteId);
  const enrichment = await prisma.anonymousSiteEnrichment.findUniqueOrThrow({ where: { id: created.id } });
  if (enrichment.blockedReason) throw new Error(`TEST_PRODUCER_HTTP_RESEARCH_BLOCKED:${enrichment.blockedReason}`);
  const evidence = Object.entries(enrichment)
    .filter(([column]) => !RESEARCH_VOLATILE_COLUMNS.has(column))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([column, value]) => [column, withoutTimeDerivedKeys(value)]);
  const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return Object.freeze({
    digest: digestOf(evidence),
    columns: evidence.length,
    /** Per column, so a difference can be named by column (never by value). */
    columnDigests: Object.freeze(Object.fromEntries(evidence.map(([column, value]) => [String(column), digestOf(value)]))),
    requests: Object.freeze(fixture.hits.since(mark)),
  });
}

async function researchHttp(prisma: PrismaClient, fixture: JourneyFixture, siteId: string) {
  const service = PlatformAnonymousEnrichmentService.createForTest(prisma as never, flags(), new ConfigService({ AI_EVIDENCE_ACQUISITION_ENABLED: "true" }), loopbackResearchFetch(fixture));
  const created = await service.enrich(siteId);
  const enrichment = await prisma.anonymousSiteEnrichment.findUniqueOrThrow({ where: { id: created.id } });
  if (enrichment.blockedReason) throw new Error(`TEST_PRODUCER_HTTP_RESEARCH_BLOCKED:${enrichment.blockedReason}`);
  return new PlatformSiteEvidencePackageService(prisma as never).materializeHttp({ siteId, source: { id: enrichment.id, expectedContentHash: enrichment.contentHash } });
}

/**
 * One L1 browser observation of the fixture's registration page, packaged exactly as Site Laboratory selects it
 * (findEligibleBrowserObservation, materializeBrowser). The L1 observer works to fixed per-stage time budgets, so on a
 * loaded host its page extraction can end as a partial timeout whose evidence is not eligible. One ineligible
 * observation was seen in the W3E repeat runs, on a visibly loaded host, before these diagnostics existed (its cause
 * was not recorded; a timeout is the hypothesis). A timed-out attempt is retried ONCE with a fresh batch, and every
 * attempt's outcome is recorded (fixed codes and counts only); any other ineligibility, or a second timeout, fails
 * with the same diagnostics.
 *
 * The observer saves its Playwright trace and page screenshot under a temporary PLATFORM_ARTIFACTS_DIR. Before that
 * directory is deleted, every saved trace is scanned for the notice fragments (E2E-W4-R0-03); the result is returned
 * for the journey to assert. No mail token can be in these artifacts: research runs before any registration.
 */
async function researchBrowser(prisma: PrismaClient, fixture: JourneyFixture, siteId: string, launchChromium: (() => Promise<unknown>) | undefined, attempts: string[]) {
  if (!launchChromium) throw new Error("TEST_PRODUCER_BROWSER_LAUNCHER_REQUIRED");
  const artifacts = await mkdtemp(join(tmpdir(), "w3e-producer-browser-"));
  try {
    for (let attempt = 1; ; attempt += 1) {
      const batch = await prisma.adapterFactoryBatch.create({ data: { type: "BROWSER_OBSERVATION_ONLY", requestedLimit: 1, allowedStages: ["browser_observation"], filters: {}, maxBatchUsd: 0, maxSiteUsd: 0, concurrency: 1, stopConditions: {}, preview: {}, idempotencyKey: `w3e-browser-${randomUUID()}` } });
      const batchSite = await prisma.adapterFactoryBatchSite.create({ data: { batchId: batch.id, siteId, ordinal: 0, status: "running", riskReview: { runtime: { routePolicyVersion: L1_ROUTE_POLICY_VERSION } } } });
      // P9's loopback factory answers every request the observer's own guard continues for the journey host from the
      // fixture's loopback port (it reads only `.port`); Chromium resolves no host name at all.
      const factory = loopbackBrowserFactory({ port: fixture.fixturePort } as never, fixture.host, (() => launchChromium()) as never);
      const observer = PlatformAnonymousBrowserObservationService.createForTest(prisma as never,
        new PlatformFlagsService(new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", AI_EVIDENCE_ACQUISITION_ENABLED: "true" })),
        new ConfigService({ PLATFORM_ARTIFACTS_DIR: artifacts }), factory);
      const observation = await observer.observe({ siteId, batchId: batch.id, sourceUrls: [`https://${fixture.host}/register`], maxPages: 1, maxBrowserSeconds: 20, maxRequests: 8 });
      if (observation.blockedReason) throw new Error(`TEST_PRODUCER_BROWSER_RESEARCH_BLOCKED:${observation.blockedReason}`);
      await prisma.adapterFactoryBatchSite.update({ where: { id: batchSite.id }, data: { status: "enrichment_useful", result: { browserObservationId: observation.id } } });
      const packages = new PlatformSiteEvidencePackageService(prisma as never);
      const eligible = await packages.findEligibleBrowserObservation(siteId, batch.id);
      const outcome = await observationOutcome(prisma, observation.id, eligible?.id === observation.id);
      attempts.push(outcome.summary);
      if (eligible && eligible.id === observation.id) {
        const packaged = await packages.materializeBrowser({ siteId, source: { id: eligible.id, expectedContentHash: eligible.contentHash } });
        return { packaged, artifactScan: await scanObserverArtifacts(artifacts, `https://${fixture.host}/register`) };
      }
      if (!outcome.timedOut || attempt >= 2) throw new Error(`TEST_PRODUCER_BROWSER_OBSERVATION_NOT_ELIGIBLE:${attempts.join("|")}`);
    }
  } finally { await rm(artifacts, { recursive: true, force: true }); }
}

/** Scans every Playwright trace the observer saved (all attempts) with P9's traceApiCalls for the notice fragments. A
 * trace archive that cannot be read fails the research (fail closed). */
async function scanObserverArtifacts(directory: string, registrationUrl: string): Promise<ObserverArtifactScan> {
  const files = await filesUnder(directory);
  const traces = files.filter((file) => file.endsWith(".zip"));
  let apiCalls = 0;
  let carryingRegistrationUrl = 0;
  const carryingNotice: string[] = [];
  for (const trace of traces) {
    const scanned = await traceApiCalls(trace, FIXTURE_NOTICE_FRAGMENTS);
    apiCalls += scanned.calls.length;
    carryingNotice.push(...scanned.carrying);
    carryingRegistrationUrl += (await traceApiCalls(trace, [registrationUrl])).carrying.length;
  }
  return Object.freeze({ files: files.length, traces: traces.length, apiCalls, carryingNotice: Object.freeze(carryingNotice), carryingRegistrationUrl });
}

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => entry.isDirectory() ? filesUnder(join(directory, entry.name)) : Promise.resolve(entry.isFile() ? [join(directory, entry.name)] : [])));
  return nested.flat();
}

/** Fixed codes and counts of one stored observation (no page text, no URL). */
async function observationOutcome(prisma: PrismaClient, observationId: string, eligible: boolean) {
  const stored = await prisma.browserSiteObservation.findUniqueOrThrow({ where: { id: observationId }, include: { pageObservations: true } });
  const pages = stored.pageObservations.map((page) => {
    const row = page as unknown as { status?: string; httpStatus?: number | null; failureCategory?: string | null; timedOutStage?: string | null; extractionDisposition?: string | null; forms?: unknown; semanticTargets?: unknown; typedEvidence?: unknown };
    const length = (value: unknown) => Array.isArray(value) ? value.length : 0;
    return { status: row.status ?? null, http: row.httpStatus ?? null, failure: row.failureCategory ?? null, timedOutStage: row.timedOutStage ?? null, extraction: row.extractionDisposition ?? null, forms: length(row.forms), targets: length(row.semanticTargets), evidence: length(row.typedEvidence) };
  });
  const timedOut = pages.some((page) => page.failure === "page_timeout" || page.failure === "time_budget_exceeded" || page.timedOutStage !== null || page.status === "partial_timeout" || page.extraction === "partial_timeout" || page.extraction === "no_budget");
  return { timedOut, summary: `${eligible ? "eligible" : "not-eligible"}:${JSON.stringify({ requests: stored.requestCount, contexts: stored.browserContexts, pages })}` };
}

/** Chromium arguments for the browser observer's own browser: no host name resolves (P9 fixture module). */
export const PRODUCER_OBSERVER_CHROMIUM_ARGS = LOOPBACK_CHROMIUM_ARGS;

/**
 * The researcher's fetch seam (same contract as safeDiscoveryFetchText): https://<journey host>[/path] is answered
 * by the fixture's plain-HTTP loopback port with `Host: <journey host>`, following redirects within the same bounds
 * and `redirectAllowed` rule; any other scheme, host, port or userinfo is refused before a byte is sent.
 */
export function loopbackResearchFetch(fixture: Pick<JourneyFixture, "host" | "fixturePort">): ResearchHttpFetch {
  return async (input) => {
    let current = inScope(new URL(input.url), fixture.host);
    const maxRedirects = Math.max(0, Math.min(10, input.maxRedirects ?? 5));
    const maxBytes = Math.max(1, Math.min(5_000_000, input.maxBytes ?? 1_000_000));
    const redirectChain: Array<{ from: string; to: string; status: number }> = [];
    for (let redirects = 0; ; redirects += 1) {
      const response = await loopbackGet(fixture.fixturePort, `${current.pathname}${current.search}`, { ...(input.headers ?? {}), host: fixture.host, "accept-encoding": "identity" }, maxBytes);
      const location = typeof response.headers.location === "string" ? response.headers.location : null;
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return { ...response, url: current.toString(), redirects, redirectChain };
      if (redirects >= maxRedirects) throw new Error("discovery_redirect_limit_exceeded");
      const next = inScope(new URL(location, current), fixture.host);
      if (input.redirectAllowed && !input.redirectAllowed(next)) throw new Error("discovery_redirect_not_allowed");
      redirectChain.push({ from: current.toString(), to: next.toString(), status: response.status });
      current = next;
    }
  };
}

function inScope(url: URL, host: string) {
  if (url.protocol !== "https:" || url.hostname !== host || url.port || url.username || url.password) throw new Error("TEST_RESEARCH_FETCH_OUT_OF_SCOPE");
  return url;
}

function loopbackGet(port: number, path: string, headers: Record<string, string>, maxBytes: number): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers, timeout: 8_000 }, (response) => {
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= maxBytes) chunks.push(chunk); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8").slice(0, maxBytes) }));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("discovery_request_timeout")));
    request.on("error", reject);
    request.end();
  });
}

/**
 * The generator's model port double. It never leaves the process and is called once per generation: it records the
 * request and returns a synthetic proposal derived only from the aliases in the request's own evidence catalog
 * (`JSON.parse(request.input).x`): the REGISTER form's NAVIGATE, the FILL controls by their evidence value ref
 * (`s.pv`: USERNAME, EMAIL, PASSWORD, PASSWORD_CONFIRMATION), the form's one CHECK control (the fixture's required
 * terms checkbox, which the deterministic bootstrap would not fill), and the evidence commit (`s.commit`).
 */
export class CatalogProposalModel implements PlatformModelPort {
  readonly calls: PlatformModelRequest[] = [];
  async generate(request: PlatformModelRequest) {
    this.calls.push(request);
    return { value: fixtureCatalogProposal(request), model: "w3e-catalog-proposal-fake", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
  }
}

type CatalogItem = { e: string; k: string; p: string; o?: string[]; s: Record<string, unknown> };

export function fixtureCatalogProposal(request: PlatformModelRequest): AiAdapterCandidateProposal {
  const catalog = (JSON.parse(request.input) as { x: CatalogItem[] }).x;
  const form = catalog.find((item) => item.k === "FORM" && item.s.semantic === "REGISTER");
  const onForm = (item: CatalogItem) => item.k === "CONTROL" && item.p === form?.p;
  // HTTP research yields one control fact per field. Browser research can yield two for one field (the form-field
  // fact and the semantic-target fact); the one that carries the observed target type is then cited.
  const one = (items: CatalogItem[]) => items.length === 1 ? items[0] : items.filter((item) => item.s.target !== undefined).length === 1 ? items.find((item) => item.s.target !== undefined) : undefined;
  const fills = ["USERNAME", "EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION"].map((valueRef) => ({ valueRef, item: one(catalog.filter((item) => onForm(item) && item.s.pv === valueRef)) }));
  const check = one(catalog.filter((item) => onForm(item) && (item.o ?? []).includes("CHECK")));
  const commit = one(catalog.filter((item) => onForm(item) && item.s.commit === "REGISTER"));
  if (!form || fills.some(({ item }) => !item) || !check || !commit) {
    throw new Error(`TEST_CATALOG_INCOMPLETE:${JSON.stringify(catalog.map((item) => [item.k, item.p, item.o, item.s]))}`);
  }
  return { r: "ACCOUNT_REQUIRED", f: [{ n: "REGISTRATION", a: [
    { t: "NAVIGATE", e: form.e, v: null, i: "NAVIGATION" },
    ...fills.map(({ valueRef, item }) => ({ t: "FILL" as const, e: item!.e, v: valueRef as never, i: "NON_MUTATING_CONTROL" as const })),
    { t: "CHECK", e: check.e, v: null, i: "NON_MUTATING_CONTROL" },
    { t: "CLICK", e: commit.e, v: null, i: "REGISTRATION_SUBMIT" },
  ] }], m: [], q: .9 } as AiAdapterCandidateProposal;
}
