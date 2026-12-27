import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AdapterStatus, AdapterType, Prisma } from "@prisma/client";
import { Job, Queue, Worker, type RedisOptions } from "bullmq";
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { DEFAULT_PLATFORM_BUDGET } from "./platform-budget";
import { PlatformDslRuntime, type DslStorageState } from "./platform-dsl-runtime";
import { PlatformFailureCode, PlatformRunStatus, SiteContractSchema } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { FakeMailBroker } from "./platform-mail-broker";
import { AdapterResolverService } from "./platform-resolver";
import { PlatformRunService } from "./platform-run.service";
import { fixtureContract, fixtureFingerprint } from "./testing/deterministic-canary-contract";

export type PlatformCanaryStage = "platform.fingerprint" | "platform.adapter-resolution" | "platform.registration" | "platform.email-verification" | "platform.clean-login" | "platform.placement" | "platform.public-verification";
export interface PlatformCanaryJob { runId: string; siteId: string; expectedRunVersion: number; adapterVersionId?: string; idempotencyKey: string }
export interface CreateCanaryInput { siteIds: string[]; stopAfterStage?: "clean_login" | "placement" | "public_verification"; maxUsdPerRun?: number }
const QUEUE_NAME = "platform-canary";
const STAGES: PlatformCanaryStage[] = ["platform.fingerprint", "platform.adapter-resolution", "platform.registration", "platform.email-verification", "platform.clean-login", "platform.placement", "platform.public-verification"];
type CanaryRun = { id: string; siteId: string | null; entityId: string | null; version: number; status: string; budgetMaxUsd: Prisma.Decimal; adapterVersionId: string | null; idempotencyKey: string; intentId?: string | null; cohortId?: string | null; policyVersion?: string | null; site?: { domain: string } | null };
export type EntityProfile = { displayName: string; website: string; description: string; slug: string; version: number };
export type PublicVerificationResult = { verdict: "live" | "pending" | "not_found" | "private" | "mismatch"; publicUrl?: string; httpStatus?: number; matchedAssertions: string[]; failedAssertions: string[]; initialCookieCount: number; finalUrl?: string; redirectChain: string[] };

/** Retained only as a local fixture rollback reference; PlatformModule must not register or export it. */
@Injectable()
export class PlatformCanaryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlatformCanaryService.name);
  // A disabled canary must not touch BullMQ at application bootstrap.  Besides
  // keeping the execution gate fail-closed, this lets read-only CLI contexts
  // start without constructing an execution resource.
  private queue?: Queue<PlatformCanaryJob>;
  private worker?: Worker<PlatformCanaryJob>;
  private readonly runtime = new PlatformDslRuntime();
  readonly mail = new FakeMailBroker();
  private readonly credentials = new Map<string, { email: string; password: string; registrationContextId?: string; authState?: DslStorageState }>();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly flags: PlatformFlagsService,
    private readonly runs: PlatformRunService,
    private readonly resolver: AdapterResolverService
  ) {}

  onModuleInit() {
    if (!this.executionEnabled()) return;
    this.worker = new Worker<PlatformCanaryJob>(QUEUE_NAME, (job) => this.process(job.name as PlatformCanaryStage, job.data), { connection: redisConnection(this.config), concurrency: 1 });
    this.worker.on("failed", (job, error) => this.logger.error(`Platform canary ${job?.name ?? "unknown"} ${job?.id ?? "unknown"} failed: ${error.message}`));
  }
  async onModuleDestroy() { await this.worker?.close(); await this.queue?.close(); }

  async create(input: CreateCanaryInput) {
    this.assertExecutionEnabled();
    if (input.siteIds.length !== 1) throw new BadRequestException("This deterministic canary accepts exactly one fixture site");
    if (input.maxUsdPerRun !== undefined && (!Number.isFinite(input.maxUsdPerRun) || input.maxUsdPerRun < 0 || input.maxUsdPerRun > DEFAULT_PLATFORM_BUDGET.maxUsd)) throw new BadRequestException("maxUsdPerRun is invalid");
    const siteId = input.siteIds[0];
    if (!this.allowlistedSiteIds().includes(siteId)) throw new BadRequestException("Site is not in the platform canary allowlist");
    const site = await this.prisma.site.findUnique({ where: { id: siteId } });
    if (!site) throw new BadRequestException("Canary site not found");
    const fixture = this.fixtureUrl(site.domain);
    const stopAfterStage = input.stopAfterStage ?? "public_verification";
    const key = `platform-canary:v2:${siteId}:${stopAfterStage}:${input.maxUsdPerRun ?? DEFAULT_PLATFORM_BUDGET.maxUsd}`;
    const run = await this.runs.createRun({ idempotencyKey: key, siteId, budgetMaxUsd: input.maxUsdPerRun ?? DEFAULT_PLATFORM_BUDGET.maxUsd });
    await this.ensureFixtureAdapter(site.domain, fixture);
    await this.enqueue("platform.fingerprint", { runId: run.id, siteId, expectedRunVersion: run.version, idempotencyKey: key });
    return { runId: run.id, siteId, status: run.status };
  }

  async process(stage: PlatformCanaryStage, data: PlatformCanaryJob) {
    this.assertExecutionEnabled();
    const run = await this.runs.getRun(data.runId);
    if (!run || terminal(run.status) || run.version !== data.expectedRunVersion) return { skipped: true };
    try {
      if (stage === "platform.fingerprint") await this.fingerprint(data);
      else if (stage === "platform.adapter-resolution") await this.resolve(data);
      else if (stage === "platform.registration") await this.register(data);
      else if (stage === "platform.email-verification") await this.verify(data);
      else if (stage === "platform.clean-login") await this.cleanLogin(data);
      else if (stage === "platform.placement") await this.placement(data);
      else if (stage === "platform.public-verification") await this.publicVerification(data);
      else throw new BadRequestException(`Unsupported platform canary stage: ${stage}`);
      return { skipped: false };
    } catch (error) {
      const latest = await this.runs.getRun(data.runId);
      if (latest && !terminal(latest.status)) await this.runs.recordFailure({ id: latest.id, expectedVersion: latest.version, code: failureCode(error), message: safeError(error), stage });
      throw error;
    }
  }

  private async fingerprint(data: PlatformCanaryJob) {
    let run: CanaryRun = await this.mustRun(data, PlatformRunStatus.DISCOVERED);
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.ANALYZING, stage: "fingerprint" });
    const fingerprint = fixtureFingerprint();
    await this.prisma.platformFingerprint.upsert({ where: { runId: run.id }, create: { runId: run.id, fingerprintVersion: 1, registrationKind: fingerprint.registrationKind, placementKind: fingerprint.placementKind, publicationKind: fingerprint.publicationKind, detectedPaths: fingerprint.detectedPaths as Prisma.InputJsonValue, formSignature: fingerprint.formSignature as Prisma.InputJsonValue, authMarkers: fingerprint.authMarkers as Prisma.InputJsonValue, frameworkHints: fingerprint.frameworkHints as Prisma.InputJsonValue, networkHints: fingerprint.networkHints as Prisma.InputJsonValue, contentHash: "fixture-v1" }, update: {} });
    run = await this.runs.getRun(run.id) ?? run;
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.ELIGIBLE, stage: "fingerprint" });
    await this.enqueueNext("platform.adapter-resolution", run, data);
  }

  private async resolve(data: PlatformCanaryJob) {
    let run: CanaryRun = await this.mustRun(data, PlatformRunStatus.ELIGIBLE);
    const site = run.site;
    if (!site) throw new Error("canary_site_missing");
    const resolution = await this.resolver.resolve({ domain: site.domain, fingerprint: fixtureFingerprint(), automationAllowed: true, humanGates: [] });
    await this.event(run.id, "adapter_resolution", { strategy: resolution.strategy, confidence: resolution.confidence, reasons: resolution.reasons, rejectedCandidates: resolution.rejectedCandidates });
    if (resolution.strategy !== "exact_match" || !resolution.adapterId || !resolution.adapterVersionId) throw new Error("fixture_exact_adapter_not_resolved");
    run = await this.runs.getRun(run.id) ?? run;
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.EXACT_ADAPTER_FOUND, stage: "adapter_resolution", payload: { adapterId: resolution.adapterId } });
    run = await this.runs.bindAdapter({ id: run.id, expectedVersion: run.version, adapterId: resolution.adapterId, adapterVersionId: resolution.adapterVersionId, stage: "adapter_resolution" });
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.ADAPTER_READY, stage: "adapter_resolution" });
    await this.enqueueNext("platform.registration", run, data, resolution.adapterVersionId);
  }

  private async register(data: PlatformCanaryJob) {
    let run: CanaryRun = await this.mustRun(data, PlatformRunStatus.ADAPTER_READY);
    if (Number(run.budgetMaxUsd) <= 0) return this.budgetExceeded(run, "registration");
    const adapter = await this.adapterContract(run, data.adapterVersionId);
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.REGISTRATION_RUNNING, stage: "registration" });
    const reservation = await this.mail.reserveMailbox({ runId: run.id, siteId: data.siteId });
    const credentials = this.credentials.get(run.id) ?? { email: reservation.recipient, password: "fixture-password-not-a-secret" };
    this.credentials.set(run.id, credentials);
    const result = await this.runtime.execute({ contract: adapter, flow: adapter.flows.register!, values: credentials, stage: "registration", onEvent: (eventType, payload) => this.event(run.id, eventType, payload), isTerminal: () => this.isTerminal(run.id) });
    credentials.registrationContextId = result.contextId;
    const verificationUrl = result.extracts.verificationUrl;
    if (!verificationUrl) throw new Error("fixture_verification_url_missing");
    this.assertFixtureVerificationUrl(verificationUrl, adapter.policy.allowedHosts);
    this.mail.publishVerification(run.id, verificationUrl);
    await this.prisma.platformAccount.upsert({ where: { id: `fixture-${run.id}` }, create: { id: `fixture-${run.id}`, siteId: data.siteId, externalAccountId: credentials.email, secretRef: `fixture:${run.id}`, ...canaryProvenance(run) }, update: { ...canaryProvenance(run) } });
    await this.event(run.id, "registration_context_closed", { contextId: result.contextId });
    run = await this.runs.getRun(run.id) ?? run;
    run = await this.runs.recordCost({ id: run.id, expectedVersion: run.version, browserSeconds: 1 });
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.EMAIL_VERIFICATION_PENDING, stage: "registration" });
    await this.enqueueNext("platform.email-verification", run, data, data.adapterVersionId);
  }

  private async verify(data: PlatformCanaryJob) {
    let run: CanaryRun = await this.mustRun(data, PlatformRunStatus.EMAIL_VERIFICATION_PENDING);
    if (Number(run.budgetMaxUsd) <= 0) return this.budgetExceeded(run, "email_verification");
    const reservation = this.mail.reservationForRun(run.id); if (!reservation) throw new Error("fixture_mailbox_reservation_missing");
    const artifact = await this.mail.waitForVerification({ runId: run.id, reservationId: reservation.id, timeoutMs: 5_000 });
    if (artifact.kind === "timeout") throw Object.assign(new Error("email_timeout"), { platformFailureCode: PlatformFailureCode.EMAIL_TIMEOUT });
    if (artifact.kind === "otp") throw Object.assign(new Error("fixture_otp_unsupported"), { platformFailureCode: PlatformFailureCode.UNKNOWN });
    const adapter = await this.adapterContract(run, data.adapterVersionId); this.assertFixtureVerificationUrl(artifact.url, adapter.policy.allowedHosts);
    const browser = await chromium.launch({ headless: true }); const context = await browser.newContext(); const page = await context.newPage();
    try { await page.goto(artifact.url, { waitUntil: "domcontentloaded", timeout: 8_000 }); if (!page.url().includes("/verify")) throw new Error("verification_assertion_failed"); await this.mail.consumeVerificationArtifact({ runId: run.id, artifactId: artifact.artifactId }); }
    finally { await context.close(); await browser.close(); }
    await this.prisma.platformAccount.update({ where: { id: `fixture-${run.id}` }, data: { cleanLoginFailureReason: null, ...canaryProvenance(run) } });
    run = await this.runs.getRun(run.id) ?? run; run = await this.runs.recordCost({ id: run.id, expectedVersion: run.version, browserSeconds: 1 });
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.EMAIL_VERIFIED, stage: "email_verification" });
    await this.enqueueNext("platform.clean-login", run, data, data.adapterVersionId);
  }

  private async cleanLogin(data: PlatformCanaryJob) {
    let run: CanaryRun = await this.mustRun(data, PlatformRunStatus.EMAIL_VERIFIED);
    if (Number(run.budgetMaxUsd) <= 0) return this.budgetExceeded(run, "clean_login");
    const credentials = this.credentials.get(run.id); if (!credentials?.registrationContextId) throw new Error("registration_context_not_closed");
    const adapter = await this.adapterContract(run, data.adapterVersionId);
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.CLEAN_LOGIN_RUNNING, stage: "clean_login" });
    const result = await this.runtime.execute({ contract: adapter, flow: adapter.flows.loginProbe!, values: credentials, stage: "clean_login", onEvent: (eventType, payload) => this.event(run.id, eventType, payload), isTerminal: () => this.isTerminal(run.id) });
    if (result.initialCookies.length) throw new Error("clean_login_context_has_registration_cookies");
    credentials.authState = result.storageState;
    await this.prisma.platformAccount.update({ where: { id: `fixture-${run.id}` }, data: { cleanLoginPassed: true, cleanLoginCheckedAt: new Date(), secretRef: `fixture-auth:${run.id}`, ...canaryProvenance(run) } });
    await this.event(run.id, "clean_login_context", { contextId: result.contextId, registrationContextId: credentials.registrationContextId, initialCookies: result.initialCookies });
    run = await this.runs.getRun(run.id) ?? run; run = await this.runs.recordCost({ id: run.id, expectedVersion: run.version, browserSeconds: 1 });
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.CLEAN_LOGIN_OK, stage: "clean_login", separateCleanLoginRun: true });
    await this.mail.releaseMailbox({ runId: run.id, reservationId: this.mail.reservationForRun(run.id)?.id ?? "missing" });
    if (!this.stopsAt(run, "clean_login")) await this.enqueueNext("platform.placement", run, data, data.adapterVersionId);
  }

  private async placement(data: PlatformCanaryJob) {
    let run: CanaryRun = await this.mustRun(data, PlatformRunStatus.CLEAN_LOGIN_OK);
    if (Number(run.budgetMaxUsd) <= 0) return this.budgetExceeded(run, "placement");
    const account = await this.prisma.platformAccount.findFirst({ where: { runId: run.id } });
    if (!account?.cleanLoginPassed) throw new Error("placement_requires_clean_login");
    const credentials = this.credentials.get(run.id); if (!credentials?.authState) throw new Error("clean_login_auth_state_missing");
    const adapter = await this.adapterContract(run, data.adapterVersionId); const entity = fixtureEntity(run);
    const idempotencyKey = `${entity.slug}|${run.siteId}|${adapter.fingerprint.placementKind}|${entity.version}`;
    const existing = await this.prisma.placementAttempt.findUnique({ where: { idempotencyKey } });
    if (existing?.candidatePublicUrl) { if (!this.stopsAt(run, "placement")) await this.enqueueNext("platform.public-verification", run, data, data.adapterVersionId); return; }
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.PLACEMENT_RUNNING, stage: "placement" });
    const result = await this.runtime.execute({ contract: adapter, flow: adapter.flows.placement!, values: entity, storageState: credentials.authState, stage: "placement", onEvent: (eventType, payload) => this.event(run.id, eventType, payload), isTerminal: () => this.isTerminal(run.id) });
    const candidatePublicUrl = result.extracts.candidatePublicUrl; if (!candidatePublicUrl) throw new Error("candidate_public_url_missing"); this.assertAllowedHost(candidatePublicUrl, adapter.policy.allowedHosts);
    const attempt = await this.prisma.placementAttempt.create({ data: { platformAccountId: account.id, adapterVersionId: run.adapterVersionId, entityId: run.entityId, entityVersion: entity.version, placementKind: adapter.fingerprint.placementKind, status: adapter.fingerprint.publicationKind === "moderated" ? "pending_moderation" : "submitted", candidatePublicUrl, idempotencyKey, submittedAt: new Date(), ...canaryProvenance(run) } });
    run = await this.runs.getRun(run.id) ?? run; run = await this.runs.recordCost({ id: run.id, expectedVersion: run.version, browserSeconds: 1 });
    const moderated = adapter.fingerprint.publicationKind === "moderated";
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: moderated ? PlatformRunStatus.PENDING_MODERATION : PlatformRunStatus.PLACEMENT_SUBMITTED, stage: "placement", payload: { placementAttemptId: attempt.id, candidatePublicUrl } });
    if (!moderated && !this.stopsAt(run, "placement")) await this.enqueueNext("platform.public-verification", run, data, data.adapterVersionId);
  }

  private async publicVerification(data: PlatformCanaryJob) {
    let run: CanaryRun = await this.mustRun(data, PlatformRunStatus.PLACEMENT_SUBMITTED);
    if (Number(run.budgetMaxUsd) <= 0) return this.budgetExceeded(run, "public_verification");
    const attempt = await this.prisma.placementAttempt.findFirst({ where: { runId: run.id }, orderBy: { createdAt: "desc" } });
    if (!attempt?.candidatePublicUrl) throw new Error("placement_attempt_missing");
    const adapter = await this.adapterContract(run, data.adapterVersionId); const entity = fixtureEntity(run); this.assertAllowedHost(attempt.candidatePublicUrl, adapter.policy.allowedHosts);
    run = await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.PUBLIC_VERIFICATION_RUNNING, stage: "public_verification" });
    const verification = await verifyPublicPage(attempt.candidatePublicUrl, adapter.policy.allowedHosts, entity, run.id);
    await this.event(run.id, "public_verification_result", verification as unknown as Record<string, unknown>);
    run = await this.runs.getRun(run.id) ?? run; run = await this.runs.recordCost({ id: run.id, expectedVersion: run.version, browserSeconds: 1 });
    if (verification.verdict === "live") {
      if (verification.initialCookieCount !== 0) throw new Error("public_verification_context_not_empty");
      await this.runs.recordEvidenceAndLive({ id: run.id, expectedVersion: run.version, stage: "public_verification", evidence: { placementAttemptId: attempt.id, publicUrl: verification.publicUrl!, finalUrl: verification.finalUrl, httpStatus: verification.httpStatus, screenshotPath: verificationArtifacts(run.id).screenshotPath, tracePath: verificationArtifacts(run.id).tracePath, textExcerpt: verificationExcerpt(entity), redirectChain: verification.redirectChain, matchedAssertions: verification.matchedAssertions, adapterVersionId: run.adapterVersionId!, entityVersion: entity.version } });
      await this.prisma.placementAttempt.update({ where: { id: attempt.id }, data: { status: "live", finishedAt: new Date(), ...canaryProvenance(run) } }); return;
    }
    if (verification.verdict === "pending") { await this.runs.transition({ id: run.id, expectedVersion: run.version, to: PlatformRunStatus.PENDING_MODERATION, stage: "public_verification", payload: verification as unknown as Record<string, unknown> }); return; }
    await this.runs.recordFailure({ id: run.id, expectedVersion: run.version, code: verification.verdict === "private" ? PlatformFailureCode.LOGIN_FAILED : PlatformFailureCode.PUBLIC_PAGE_NOT_FOUND, message: `Public verification ${verification.verdict}`, stage: "public_verification" });
  }

  private async adapterContract(run: { adapterVersionId: string | null }, requested?: string) { const version = await this.prisma.adapterVersion.findUnique({ where: { id: requested ?? run.adapterVersionId ?? "" } }); if (!version) throw new Error("adapter_version_missing"); const parsed = SiteContractSchema.safeParse(version.contract); if (!parsed.success) throw new Error(`adapter_contract_invalid:${parsed.errors.join(",")}`); return parsed.data; }
  private async mustRun(data: PlatformCanaryJob, expected: PlatformRunStatus): Promise<CanaryRun> { const run = await this.runs.getRun(data.runId); if (!run || terminal(run.status) || run.version !== data.expectedRunVersion || run.status !== expected.toUpperCase()) throw new Error("stale_or_invalid_platform_stage_job"); return run; }
  private async enqueueNext(stage: PlatformCanaryStage, run: { id: string; siteId: string | null; version: number; idempotencyKey: string }, previous: PlatformCanaryJob, adapterVersionId?: string) { if (!run.siteId) throw new Error("canary_site_missing"); await this.enqueue(stage, { runId: run.id, siteId: run.siteId, expectedRunVersion: run.version, adapterVersionId: adapterVersionId ?? previous.adapterVersionId, idempotencyKey: run.idempotencyKey }); }
  private queueForExecution() { return this.queue ??= new Queue<PlatformCanaryJob>(QUEUE_NAME, { connection: redisConnection(this.config) }); }
  private async enqueue(stage: PlatformCanaryStage, data: PlatformCanaryJob) { return this.queueForExecution().add(stage, data, { jobId: `${data.runId}:${stage}`, attempts: 1, removeOnComplete: false, removeOnFail: false }); }
  private async event(runId: string, eventType: string, payload: Record<string, unknown>) { const run = await this.runs.getRun(runId); if (!run || terminal(run.status)) return; await this.runs.appendEvent({ id: runId, expectedVersion: run.version, stage: run.currentStage, eventType, payload }); }
  private async isTerminal(runId: string) { const run = await this.runs.getRun(runId); return !run || terminal(run.status); }
  private async budgetExceeded(run: { id: string; version: number }, stage: string) { await this.runs.recordFailure({ id: run.id, expectedVersion: run.version, code: PlatformFailureCode.BUDGET_EXCEEDED, message: "Configured canary budget does not permit a browser stage", stage }); }
  private assertExecutionEnabled() { if (!this.executionEnabled()) throw new BadRequestException("Platform canary execution is disabled"); }
  private executionEnabled() { return this.flags.enabled("NEW_PLATFORM_PIPELINE") && this.flags.enabled("NEW_ADAPTER_RESOLVER") && this.flags.enabled("PLATFORM_CANARY_EXECUTION"); }
  private allowlistedSiteIds() { return (this.config.get<string>("PLATFORM_CANARY_SITE_IDS", "") ?? "").split(",").map((value) => value.trim()).filter(Boolean); }
  private fixtureUrl(domain: string) { const raw = this.config.get<string>("PLATFORM_CANARY_FIXTURE_URL"); if (!raw) throw new BadRequestException("PLATFORM_CANARY_FIXTURE_URL is required"); const url = new URL(raw); if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.hostname !== domain) throw new BadRequestException("Canary site is not the configured local fixture"); return url; }
  private assertFixtureVerificationUrl(value: string, allowedHosts: string[]) { const url = new URL(value); if (url.protocol !== "http:" || !allowedHosts.includes(url.hostname) || !["127.0.0.1", "localhost"].includes(url.hostname)) throw Object.assign(new Error("verification_link_invalid"), { platformFailureCode: PlatformFailureCode.VERIFICATION_LINK_INVALID }); }
  private assertAllowedHost(value: string, allowedHosts: string[]) { const url = new URL(value); if (url.protocol !== "http:" || !allowedHosts.includes(url.hostname)) throw Object.assign(new Error("public_host_not_allowed"), { platformFailureCode: PlatformFailureCode.PUBLIC_PAGE_NOT_FOUND }); }
  private stopsAt(run: { idempotencyKey: string }, stage: "clean_login" | "placement") { return run.idempotencyKey.includes(`:${stage}:`); }
  private async ensureFixtureAdapter(domain: string, base: URL) {
    const contract = fixtureContract(base); const valid = SiteContractSchema.safeParse(contract); if (!valid.success) throw new Error(`fixture_contract_invalid:${valid.errors.join(",")}`);
    let adapter = await this.prisma.adapter.findFirst({ where: { type: AdapterType.exact, familyId: "deterministic-local-fixture" } });
    if (!adapter) adapter = await this.prisma.adapter.create({ data: { type: AdapterType.exact, familyId: "deterministic-local-fixture", status: AdapterStatus.canary, ...fixtureAdapterProvenance() } });
    const version = await this.prisma.adapterVersion.upsert({ where: { adapterId_version: { adapterId: adapter.id, version: 1 } }, create: { adapterId: adapter.id, version: 1, contract: contract as unknown as Prisma.InputJsonValue, fingerprint: fixtureFingerprint() as unknown as Prisma.InputJsonValue, ...fixtureAdapterProvenance() }, update: { contract: contract as unknown as Prisma.InputJsonValue, fingerprint: fixtureFingerprint() as unknown as Prisma.InputJsonValue, ...fixtureAdapterProvenance() } });
    await this.prisma.adapterPlatformBinding.upsert({ where: { domain_adapterId: { domain, adapterId: adapter.id } }, create: { domain, adapterId: adapter.id, adapterVersionId: version.id, confidence: 1, ...fixtureAdapterProvenance() }, update: { adapterVersionId: version.id, confidence: 1, ...fixtureAdapterProvenance() } });
  }
}

function canaryProvenance(run: CanaryRun) {
  return { writerId: "platform-canary-service", sourceLane: "PLATFORM_V1", intentId: run.intentId ?? run.idempotencyKey, runId: run.id, cohortId: run.cohortId ?? null, policyVersion: run.policyVersion ?? "platform-canary/v1", mutationIntentId: null } as const;
}

function fixtureAdapterProvenance() {
  return { writerId: "platform-canary-service", sourceLane: "PLATFORM_V1", intentId: null, runId: null, cohortId: null, policyVersion: "platform-canary-fixture/v1", mutationIntentId: null } as const;
}

function fixtureEntity(run: { entityId?: string | null }): EntityProfile { return { displayName: "Fixture Business", website: "https://fixture.example", description: "Deterministic local canary profile", slug: run.entityId?.replace(/[^a-z0-9-]/gi, "-").toLowerCase() || "fixture-business", version: 1 }; }
async function verifyPublicPage(candidate: string, allowedHosts: string[], entity: EntityProfile, runId: string): Promise<PublicVerificationResult> {
  const url = new URL(candidate); if (!allowedHosts.includes(url.hostname)) return { verdict: "not_found", matchedAssertions: [], failedAssertions: ["allowed_host"], initialCookieCount: 0, redirectChain: [] };
  const browser = await chromium.launch({ headless: true }); const context = await browser.newContext(); const page = await context.newPage(); const initialCookieCount = (await context.cookies()).length; const redirects: string[] = [];
  page.on("response", (response) => { if (response.request().isNavigationRequest()) redirects.push(response.url()); });
  try {
    await context.tracing.start({ screenshots: true, snapshots: true }); const response = await page.goto(candidate, { waitUntil: "domcontentloaded", timeout: 8_000 }); const status = response?.status(); const text = (await page.locator("body").innerText()).slice(0, 1000);
    const finalUrl = page.url(); const matched = [text.includes(entity.displayName) && "display_name", text.includes(entity.website) && "website", text.includes(entity.slug) && "slug"].filter((value): value is string => Boolean(value));
    const failed = [!text.includes(entity.displayName) && "display_name", !text.includes(entity.website) && "website", !text.includes(entity.slug) && "slug"].filter((value): value is string => Boolean(value));
    const verdict: PublicVerificationResult["verdict"] = text.includes("Pending moderation") ? "pending" : status === 401 || text.includes("Login required") ? "private" : status === 404 ? "not_found" : failed.length ? "mismatch" : "live";
    const artifacts = verificationArtifacts(runId); await mkdir(dirname(artifacts.screenshotPath), { recursive: true }); await page.screenshot({ path: artifacts.screenshotPath }); await context.tracing.stop({ path: artifacts.tracePath });
    return { verdict, publicUrl: candidate, httpStatus: status, matchedAssertions: matched, failedAssertions: failed, initialCookieCount, finalUrl, redirectChain: redirects.length ? redirects : [candidate] };
  } finally { await context.close(); await browser.close(); }
}
function verificationArtifacts(runId: string) { const directory = process.env.PLATFORM_ARTIFACTS_DIR ?? "/tmp/veriflow-artifacts"; return { screenshotPath: join(directory, `${runId}-public.png`), tracePath: join(directory, `${runId}-public.zip`) }; }
function dirname(path: string) { return path.slice(0, path.lastIndexOf("/")); }
function verificationExcerpt(entity: EntityProfile) { return `${entity.displayName} · ${entity.website} · ${entity.slug}`; }
function terminal(status: string) { return ["FAILED", "NOT_ELIGIBLE", "AUTOMATION_NOT_ALLOWED", "HUMAN_REQUIRED", "LIVE"].includes(status); }
function failureCode(error: unknown) { const candidate = error as { platformFailureCode?: PlatformFailureCode }; return candidate.platformFailureCode ?? PlatformFailureCode.UNKNOWN; }
function safeError(error: unknown) { return error instanceof Error ? error.message.replace(/token=[^\s&]+/gi, "token=[REDACTED]") : "platform_canary_error"; }
function redisConnection(config: ConfigService): RedisOptions { const url = new URL(config.get<string>("REDIS_URL", "redis://localhost:6379")); return { host: url.hostname, port: Number(url.port || 6379), username: url.username || undefined, password: url.password || undefined, maxRetriesPerRequest: null }; }
