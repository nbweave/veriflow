import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditService } from "../common/audit.service";
import { PlacementReadService } from "../placements/placement-read.service";
import { PlatformConveyorRepository, PlatformConveyorService } from "../platform/platform-conveyor.service";
import { DomainJourneyService } from "../platform/platform-domain-journey.service";
import { stableSerialize } from "../platform/platform-domain";
import { PlatformFlagsService } from "../platform/platform-flags";
import { AdapterResolverService } from "../platform/platform-resolver";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA_VERSION } from "../platform/platform-vnext-adapter-candidate-contract";
import { parseVNextSemanticAdapter } from "../platform/platform-vnext-semantic-adapter";
import { ProjectsService } from "./projects.service";

/**
 * Registration authority across the real project -> domain-batch preview/start -> journey -> dispatch -> conveyor
 * admission path, and across the two canary entry points, on a disposable PostgreSQL (the offline pg lane).
 *
 * Mission rule under test: explicit zero-registration intent, an ambiguous or changed selected account and an
 * uncertain (actually submitted, never confirmed) predecessor must never silently become registration 1.
 *
 * Real services: ProjectsService, DomainJourneyService, PlatformConveyorService/Repository and the real
 * AdapterResolverService reading seeded exact-adapter and candidate rows. The only doubles are the queue delivery
 * (deliver), the worker runtime readiness probe and the research queue; no provider, mailbox or site is contacted.
 * Every site is a synthetic *.test origin and every secret reference is a synthetic opaque label.
 */
const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL?.trim() || undefined;
const suite = databaseUrl ? describe : describe.skip;

type Policy = {
  maxRegistrationSubmissions?: number;
  routeFence?: { requiredRoute?: string; accountRouteKind?: string };
  existingAccountsByDomain?: Record<string, { credentialId?: string }>;
};

suite("registration ceiling across domain-batch and canary admission on PostgreSQL", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const ownedProjects: string[] = [];
  beforeAll(async () => prisma.$connect());
  afterEach(async () => {
    await prisma.projectRun.updateMany({ where: { projectId: { in: ownedProjects } }, data: { status: "stopped" } });
    await prisma.project.updateMany({ where: { id: { in: ownedProjects } }, data: { status: "stopped" } });
  });
  afterAll(async () => prisma.$disconnect());

  // ---- start -> dispatch: the frozen row's account capability -------------------------------------------------

  it("refuses dispatch when a row previewed with an existing account loses it after start (no fresh registration)", async () => {
    const f = await fixture();
    const credential = await confirmedBrowserAccount(f.site);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    expect(preview.plan.rows[0]).toMatchObject({ account: "existing", route: "PREPARED", routeRef: f.adapterVersionId, blockers: [] });
    // The frozen row binds the previewed account by an opaque reference, never by its identifier.
    expect(preview.plan.rows[0]!.accountRef).toMatch(/^account-ref:[a-f0-9]{64}$/u);
    expect(JSON.stringify(preview)).not.toContain(credential.id);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    // Out-of-band operator invalidation between start and dispatch.
    await prisma.siteAccountCredential.update({ where: { id: credential.id }, data: { status: "invalid" } });
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(f.deliver).not.toHaveBeenCalled();
    expect(await prisma.placementMutationIntent.count({ where: { siteId: f.site.id } })).toBe(0);
  });

  it("refuses dispatch when the existing account selected at preview is replaced by another confirmed account", async () => {
    const f = await fixture();
    const first = await confirmedBrowserAccount(f.site);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.rows[0]).toMatchObject({ account: "existing", route: "PREPARED" });
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await prisma.siteAccountCredential.update({ where: { id: first.id }, data: { status: "invalid" } });
    await confirmedBrowserAccount(f.site, { withLoginEvidence: false });
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("refuses dispatch when an existing-account row becomes ambiguous after start", async () => {
    const f = await fixture();
    await confirmedBrowserAccount(f.site);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await confirmedBrowserAccount(f.site, { withLoginEvidence: false });
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("refuses dispatch when an account the operator never selected appears on a fresh row after start", async () => {
    const f = await fixture();
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.rows[0]).toMatchObject({ account: "fresh", route: "PREPARED" });
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await confirmedBrowserAccount(f.site);
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("refuses a researched row (no frozen routeRef) whose existing account disappeared before dispatch", async () => {
    const f = await fixture({ adapter: false });
    const credential = await confirmedBrowserAccount(f.site);
    const research = vi.spyOn(f.journeys as never as { queueResearch: () => Promise<string> }, "queueResearch").mockResolvedValue("synthetic-research");
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    expect(preview.plan.rows[0]).toMatchObject({ account: "existing", route: "RESEARCH_REQUIRED", routeRef: null });
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    expect(research).toHaveBeenCalledTimes(1);
    // Research outcome: an approved exact adapter. Meanwhile the account was invalidated.
    await seedApprovedAdapter(f.site.domain);
    await prisma.siteAccountCredential.update({ where: { id: credential.id }, data: { status: "invalid" } });
    await f.prepare(run.id);
    expect((await prisma.domainJourney.findFirstOrThrow({ where: { runId: run.id } })).status).toBe("CANDIDATE_READY");
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  // ---- uncertain predecessor: an actually submitted, never confirmed registration -----------------------------

  it("blocks a fresh row whose site holds an unresolved submitted registration, carrying only a count", async () => {
    const f = await fixture();
    const submitted = await submittedPredecessor(f.site);
    await emptyLegacyAllocation(f.site);
    await emptyLegacyAllocation(f.site);
    await invalidCredential(f.site);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.rows[0]!.account).toBe("fresh");
    expect(preview.plan.rows[0]!.blockers).toEqual(["DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED:submitted=1"]);
    expect(preview.admitted).toBe(false);
    expect(JSON.stringify(preview)).not.toContain(submitted.id);
    expect(JSON.stringify(preview)).not.toContain(submitted.secretRef);
    await expect(f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash })).rejects.toThrow("DOMAIN_BATCH_HAS_BLOCKED_SITES");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
  });

  it("refuses dispatch when an unresolved submitted registration appears on a fresh row after start", async () => {
    const f = await fixture();
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await submittedPredecessor(f.site);
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  // ---- legitimate positives that must keep working -----------------------------------------------------------

  it("dispatches a confirmed existing account with registration ceiling 0 and the exact credential bound", async () => {
    const f = await fixture();
    const credential = await confirmedBrowserAccount(f.site);
    await submittedPredecessor(f.site);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    expect(await authority(run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL", maxRegistrationSubmissions: 0, credentialIds: [credential.id] }]);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it("dispatches an explicitly started independent fresh identity when history holds only invalid, empty or clean records", async () => {
    const f = await fixture();
    await invalidCredential(f.site);
    await emptyLegacyAllocation(f.site);
    await cleanTypedApiPlaceholder(f.site);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    expect(preview.plan.rows[0]).toMatchObject({ account: "fresh", route: "PREPARED", blockers: [] });
    expect(preview.plan.rows[0]).not.toHaveProperty("accountRef");
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    expect(await authority(run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "FRESH_REGISTRATION", maxRegistrationSubmissions: 1, credentialIds: [] }]);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it("dispatches the previewed account once its login research completes, with registration ceiling 0", async () => {
    const f = await fixture();
    const credential = await confirmedBrowserAccount(f.site, { withLoginEvidence: false });
    const research = vi.spyOn(f.journeys as never as { queueResearch: () => Promise<string> }, "queueResearch").mockResolvedValue("synthetic-login-research");
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    expect(preview.plan.rows[0]).toMatchObject({ account: "blocked", route: "RESEARCH_REQUIRED", blockers: [] });
    expect(preview.plan.rows[0]!.accountRef).toMatch(/^account-ref:[a-f0-9]{64}$/u);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    expect(research).toHaveBeenCalledTimes(1);
    await loginObservation(f.site);
    await f.prepare(run.id);
    expect((await prisma.domainJourney.findFirstOrThrow({ where: { runId: run.id } })).status).toBe("CANDIDATE_READY");
    await f.projects.reconcileDomainBatches();
    expect(await authority(run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL", maxRegistrationSubmissions: 0, credentialIds: [credential.id] }]);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it("refuses dispatch when login research completes for another account than the one previewed", async () => {
    const f = await fixture();
    const previewed = await confirmedBrowserAccount(f.site, { withLoginEvidence: false });
    vi.spyOn(f.journeys as never as { queueResearch: () => Promise<string> }, "queueResearch").mockResolvedValue("synthetic-login-research");
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.rows[0]).toMatchObject({ account: "blocked", route: "RESEARCH_REQUIRED" });
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    await prisma.siteAccountCredential.update({ where: { id: previewed.id }, data: { status: "invalid" } });
    await confirmedBrowserAccount(f.site, { withLoginEvidence: false });
    await loginObservation(f.site);
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_CAPABILITY_CHANGED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("requires an explicit account selection for an ambiguous site at preview and creates no run", async () => {
    const f = await fixture();
    await confirmedBrowserAccount(f.site);
    await confirmedBrowserAccount(f.site, { withLoginEvidence: false });
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.rows[0]).toMatchObject({ account: "blocked" });
    expect(preview.plan.rows[0]!.blockers).toContain("DOMAIN_BATCH_ACCOUNT_SELECTION_REQUIRED");
    await expect(f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash })).rejects.toThrow("DOMAIN_BATCH_HAS_BLOCKED_SITES");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
  });

  it("fences an account change between preview and start", async () => {
    const f = await fixture();
    const credential = await confirmedBrowserAccount(f.site);
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    await prisma.siteAccountCredential.update({ where: { id: credential.id }, data: { status: "invalid" } });
    await expect(f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash })).rejects.toThrow("DOMAIN_BATCH_PREVIEW_CHANGED");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
  });

  // ---- approved canary: explicit zero-registration intent ---------------------------------------------------

  it("refuses an approved canary whose explicit zero-registration intent meets a fresh-registration route", async () => {
    const f = await fixture({ siteStatus: "active" });
    await submittedPredecessor(f.site);
    await emptyLegacyAllocation(f.site);
    await invalidCredential(f.site);
    await expect(f.projects.start(f.project.id, undefined, { canary: approvedCanary(f, 0) }))
      .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:REGISTRATION_AUTHORITY_CHANGED");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: f.targetLinkId } })).toBe(0);
  });

  it("admits an approved canary with explicit zero registrations for a confirmed existing account", async () => {
    const f = await fixture({ siteStatus: "active" });
    const credential = await confirmedBrowserAccount(f.site);
    const result = await f.projects.start(f.project.id, undefined, { canary: approvedCanary(f, 0) });
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    expect(await authority(result.run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL", maxRegistrationSubmissions: 0, credentialIds: [credential.id] }]);
  });

  it("refuses an explicit zero ceiling on a project conveyor fenced to a known fresh-registration route", async () => {
    const f = await fixture();
    const run = await prisma.projectRun.create({ data: { projectId: f.project.id, sequence: 1, status: "queued", executionOwner: "vnext", budgetMaxUsd: 1 } as never });
    await prisma.project.update({ where: { id: f.project.id }, data: { status: "queued" } });
    const forecast = await f.forecastFresh();
    await expect(f.conveyors.submitProject({
      domains: [f.site.domain], targetLinkId: f.targetLinkId, executionScope: "FULL_FLOW", allowedEffects: "LIVE",
      perDomainAiBudgetUsd: .26, globalAiBudgetUsd: .26, maxCaptchaSolves: 0, maxRegistrationSubmissions: 0,
      routeFence: { requiredRoute: "KNOWN", requiredReasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterVersionId: f.adapterVersionId!, accountRouteKind: "FRESH_REGISTRATION", executorKind: "BOUNDED_ADAPTIVE_AGENT" },
    } as never, `w2-zero:${run.id}`, undefined, { projectRunId: run.id, slot: 0 }, forecast as never)).rejects.toThrow("maxRegistrationSubmissions must be 1..1");
    expect(await prisma.placementConveyor.count({ where: { projectRunId: run.id } })).toBe(0);
  });

  // ---- candidate canary ------------------------------------------------------------------------------------

  it("refuses a candidate canary on a site whose selected account is ambiguous (two confirmed accounts)", async () => {
    const f = await fixture({ adapter: false });
    await confirmedBrowserAccount(f.site);
    await confirmedBrowserAccount(f.site, { withLoginEvidence: false });
    const candidate = await seedCandidate(f.site);
    const outcome = await f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0 })
      .then(async (result) => ({ granted: await authority(result.run.id) }), (error: Error) => ({ refused: error.message }));
    expect(outcome, JSON.stringify(outcome)).toEqual({ refused: "CANDIDATE_CANARY_NOT_ADMITTED:existing_account_capability_unresolved" });
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: f.targetLinkId } })).toBe(0);
  });

  it("keeps the exact candidate canary as the explicit independent fresh identity route despite a submitted predecessor", async () => {
    const f = await fixture({ adapter: false });
    await submittedPredecessor(f.site);
    const candidate = await seedCandidate(f.site);
    // W2-F5: the independent fresh identity is admitted only under an explicit registration ceiling 1.
    const result = await f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0, maxRegistrationSubmissions: 1 });
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    expect(await authority(result.run.id)).toEqual([{ route: "UNKNOWN", accountRouteKind: null, maxRegistrationSubmissions: 1, credentialIds: [] }]);
  });

  // ---- candidate canary registration authority (W2-F5) -------------------------------------------------------
  // The candidate canary mirrors the approved canary: an omitted registration ceiling never silently becomes
  // registration 1 over an unresolved predecessor; explicit 0 never meets a fresh-registration route.

  it("refuses a candidate canary that omits its registration ceiling on a site with an unresolved submitted predecessor", async () => {
    const f = await fixture({ adapter: false });
    const submitted = await submittedPredecessor(f.site);
    const candidate = await seedCandidate(f.site);
    const outcome = await f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0 })
      .then(async (result) => ({ granted: await authority(result.run.id) }), (error: Error) => ({ refused: error.message }));
    expect(outcome, JSON.stringify(outcome)).toEqual({ refused: "CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED" });
    for (const value of [submitted.id, submitted.secretRef!, submitted.emailAccountId!]) expect(JSON.stringify(outcome)).not.toContain(value);
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: f.targetLinkId } })).toBe(0);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("refuses a candidate canary whose explicit zero-registration intent meets a fresh-registration route", async () => {
    const f = await fixture({ adapter: false });
    const candidate = await seedCandidate(f.site);
    const outcome = await f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0, maxRegistrationSubmissions: 0 })
      .then(async (result) => ({ granted: await authority(result.run.id) }), (error: Error) => ({ refused: error.message }));
    expect(outcome, JSON.stringify(outcome)).toEqual({ refused: "CANDIDATE_CANARY_NOT_ADMITTED:REGISTRATION_AUTHORITY_CHANGED" });
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: f.targetLinkId } })).toBe(0);
  });

  // C6/P6a (final review): the mirror refusal. An explicit registration ceiling 1 never meets a non-fresh
  // (existing-credential) candidate route: refused, nothing started; the matching explicit 0 is admitted with ceiling 0.
  it("refuses a candidate canary whose explicit registration ceiling 1 meets an existing-credential route, and admits the explicit 0", async () => {
    const f = await fixture({ adapter: false });
    const credential = await confirmedBrowserAccount(f.site);
    const candidate = await seedCandidate(f.site);
    const outcome = await f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0, maxRegistrationSubmissions: 1 })
      .then(async (result) => ({ granted: await authority(result.run.id) }), (error: Error) => ({ refused: error.message }));
    expect(outcome, JSON.stringify(outcome)).toEqual({ refused: "CANDIDATE_CANARY_NOT_ADMITTED:REGISTRATION_AUTHORITY_CHANGED" });
    for (const value of [credential.id, credential.secretRef!, credential.emailAccountId!]) expect(JSON.stringify(outcome)).not.toContain(value);
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: f.targetLinkId } })).toBe(0);
    expect(f.deliver).not.toHaveBeenCalled();
    // Positive control on the same site and route: the explicit zero-registration intent is admitted with ceiling 0.
    const result = await f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0, maxRegistrationSubmissions: 0 });
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    expect(await authority(result.run.id)).toEqual([{ route: "UNKNOWN", accountRouteKind: null, maxRegistrationSubmissions: 0, credentialIds: [credential.id] }]);
  });

  it("keeps the derived registration ceiling 1 for a candidate canary that omits it on a site without an unresolved predecessor", async () => {
    const f = await fixture({ adapter: false });
    await invalidCredential(f.site);
    const candidate = await seedCandidate(f.site);
    const result = await f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0 });
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    expect(await authority(result.run.id)).toEqual([{ route: "UNKNOWN", accountRouteKind: null, maxRegistrationSubmissions: 1, credentialIds: [] }]);
  });

  it("rejects a candidate canary registration ceiling other than exactly 0 or 1", async () => {
    const f = await fixture({ adapter: false });
    const candidate = await seedCandidate(f.site);
    for (const value of [2, -1, "1", null, true]) {
      await expect(f.projects.startCandidateCanary(f.project.id, undefined, { siteId: f.site.id, candidateId: candidate.id, maxCaptchaSolves: 0, maxRegistrationSubmissions: value } as never))
        .rejects.toThrow("maxRegistrationSubmissions must be exactly 0 or 1");
    }
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
  });

  // ---- uncertain predecessor outside the domain-batch fence (W2-fix) -----------------------------------------
  // Every other entry point that can reach a fresh registration must apply the same rule as the domain batch:
  // an unresolved, actually submitted or dispatched registration never silently becomes registration 1.

  it("refuses a plain project start (site pool) on a fresh site with an unresolved submitted predecessor", async () => {
    const f = await fixture({ siteStatus: "active", captchaForecast: true, priority: nextPoolPriority() });
    const submitted = await submittedPredecessor(f.site);
    const result = await f.projects.start(f.project.id, undefined, {});
    await expectNoAuthority(result.run.id);
    expect(result).toMatchObject({ conveyorsCreated: 0 });
    expect(result.rejected).toContainEqual(expect.objectContaining({ site: expect.objectContaining({ id: f.site.id }), reason: "PROJECT_ACCOUNT_PREDECESSOR_UNRESOLVED" }));
    expect(await prisma.projectRunSelectionDecision.findMany({ where: { projectRunId: result.run.id, siteId: f.site.id }, select: { outcome: true, reason: true } }))
      .toEqual([{ outcome: "rejected", reason: "PROJECT_ACCOUNT_PREDECESSOR_UNRESOLVED" }]);
    expect(JSON.stringify(result)).not.toContain(submitted.id);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("still grants a plain project start one fresh registration when the site history holds only invalid, empty or clean records", async () => {
    const f = await fixture({ siteStatus: "active", captchaForecast: true, priority: nextPoolPriority() });
    await invalidCredential(f.site);
    await emptyLegacyAllocation(f.site);
    await cleanTypedApiPlaceholder(f.site);
    const result = await f.projects.start(f.project.id, undefined, {});
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    expect(await authority(result.run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "FRESH_REGISTRATION", maxRegistrationSubmissions: 1, credentialIds: [] }]);
  });

  it("refuses a journeyDomain start (no domain plan) on a site with an unresolved submitted predecessor", async () => {
    const f = await fixture();
    await submittedPredecessor(f.site);
    const result = await f.projects.start(f.project.id, undefined, { journeyDomain: f.site.domain });
    await expectNoAuthority(result.run.id);
    expect(await journeyFailure(result.run.id)).toBe("DOMAIN_JOURNEY_ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("still grants a journeyDomain start one fresh registration on a site without an unresolved predecessor", async () => {
    const f = await fixture();
    await invalidCredential(f.site);
    const result = await f.projects.start(f.project.id, undefined, { journeyDomain: f.site.domain });
    expect(await authority(result.run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "FRESH_REGISTRATION", maxRegistrationSubmissions: 1, credentialIds: [] }]);
  });

  it("blocks a fresh domain-batch row whose site holds a dispatched but not yet projected registration of another run", async () => {
    const f = await fixture();
    const inFlight = await dispatchedUnprojectedRegistration(f.site, "RECONCILIATION_REQUIRED");
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.rows[0]!.account).toBe("fresh");
    expect(preview.plan.rows[0]!.blockers).toEqual(["DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED:submitted=1"]);
    expect(preview.admitted).toBe(false);
    for (const value of [inFlight.credential.id, inFlight.credential.secretRef, inFlight.intent.id, inFlight.platformRunId]) expect(JSON.stringify(preview)).not.toContain(value);
    await expect(f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash })).rejects.toThrow("DOMAIN_BATCH_HAS_BLOCKED_SITES");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
  });

  it("refuses dispatch when a registration of another run is admitted (not yet projected) on a fresh row after start", async () => {
    const f = await fixture();
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.admitted).toBe(true);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await dispatchedUnprojectedRegistration(f.site, "PREPARED");
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    await expectNoAuthority(run.id);
    expect(await journeyFailure(run.id)).toBe("DOMAIN_BATCH_ADMISSION:DOMAIN_BATCH_ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it("keeps a fresh row whose only history is a bound allocation never admitted and a registration proved not dispatched", async () => {
    const f = await fixture();
    await dispatchedUnprojectedRegistration(f.site, "CANCELLED");
    const preview = await f.projects.previewDomainBatch(f.project.id, f.input);
    expect(preview.plan.rows[0]).toMatchObject({ account: "fresh", route: "PREPARED", blockers: [] });
    expect(preview.admitted).toBe(true);
    const { run } = await f.projects.startDomainBatch(f.project.id, { input: f.input, previewHash: preview.plan.previewHash });
    await f.prepare(run.id);
    await f.projects.reconcileDomainBatches();
    expect(await authority(run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "FRESH_REGISTRATION", maxRegistrationSubmissions: 1, credentialIds: [] }]);
  });

  it("refuses an approved canary that omits its registration ceiling on a site with an unresolved submitted predecessor", async () => {
    const f = await fixture({ siteStatus: "active" });
    await submittedPredecessor(f.site);
    const { maxRegistrationSubmissions: _omitted, ...canary } = approvedCanary(f, 1);
    await expect(f.projects.start(f.project.id, undefined, { canary }))
      .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(await prisma.projectRun.count({ where: { projectId: f.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: f.targetLinkId } })).toBe(0);
  });

  it("admits an approved canary with an explicit registration ceiling 1 despite an unresolved submitted predecessor", async () => {
    const f = await fixture({ siteStatus: "active" });
    await submittedPredecessor(f.site);
    const result = await f.projects.start(f.project.id, undefined, { canary: approvedCanary(f, 1) });
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    expect(await authority(result.run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "FRESH_REGISTRATION", maxRegistrationSubmissions: 1, credentialIds: [] }]);
  });

  it("keeps the default registration ceiling 1 for an approved canary on a site without an unresolved predecessor", async () => {
    const f = await fixture({ siteStatus: "active" });
    await invalidCredential(f.site);
    const { maxRegistrationSubmissions: _omitted, ...canary } = approvedCanary(f, 1);
    const result = await f.projects.start(f.project.id, undefined, { canary });
    expect(result).toMatchObject({ conveyorsCreated: 1 });
    expect(await authority(result.run.id)).toEqual([{ route: "KNOWN", accountRouteKind: "FRESH_REGISTRATION", maxRegistrationSubmissions: 1, credentialIds: [] }]);
  });

  // ---- fixture -----------------------------------------------------------------------------------------------

  /** Strictly increasing pool priority so a plain (site-pool) start selects this test's site first. */
  let poolPriority = 2_000_000_000;
  function nextPoolPriority() { return ++poolPriority; }

  async function fixture(options: { adapter?: boolean; siteStatus?: "candidate" | "active"; captchaForecast?: boolean; priority?: number } = {}) {
    const suffix = randomUUID();
    const domain = `${suffix}.w2-ceiling.test`;
    const project = await prisma.project.create({ data: { number: `w2-${suffix}`, targetUrl: "https://target.w2-ceiling.test", requiredLinks: 1, maxBudgetUsd: 20,
      targetLinks: { create: [{ position: 0, url: "https://target.w2-ceiling.test/0", linkFormat: "plain_url" as const }] } }, include: { targetLinks: true } });
    ownedProjects.push(project.id);
    const site = await prisma.site.create({ data: { domain, url: `https://${domain}`, automationAllowed: true, status: options.siteStatus ?? "candidate",
      ...(options.siteStatus === "active" ? { publicLinkClass: "strict_dofollow" as const } : {}), ...(options.priority ? { priority: options.priority } : {}),
      permissionEvidence: { create: { evidenceType: "synthetic", evidenceReference: `fixture:${suffix}`, registrySource: "isolated-postgres-test", registryDigest: randomUUID(), registryRow: 1, scope: ["automation:execute", "content:publish"] } } } });
    const adapterVersionId = options.adapter === false ? null : await seedApprovedAdapter(domain);
    const config = new ConfigService({ BROWSER_EXECUTION_ENABLED: "true", VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
      VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
      // A plain start forecasts one CAPTCHA solve. Synthetic forecast-only placeholders: presence check only; no
      // provider is ever called (queue delivery is a vi.fn and no worker runs).
      ...(options.captchaForecast ? { CAPTCHA_PROVIDER: "rucaptcha", RUCAPTCHA_API_KEY: "synthetic-placeholder-not-a-key", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.01" } : {}) });
    const flags = new PlatformFlagsService(config);
    const resolver = new AdapterResolverService(prisma as never, flags, config);
    const runtime = { inspect: vi.fn(async () => ({ ready: true, blockers: [] })), inspectExactAuthority: vi.fn(async () => ({ ready: true, blockers: [] })) };
    const deliver = vi.fn(async () => undefined);
    const conveyors = new PlatformConveyorService(new PlatformConveyorRepository(prisma as never), {} as never, { addPlacementConveyorJob: deliver } as never, flags, resolver as never, {} as never, runtime as never, config);
    const journeys = new DomainJourneyService(prisma as never, resolver as never, {} as never, conveyors, config);
    const projects = new ProjectsService(prisma as never, new AuditService(prisma as never, { markWritten() {} } as never), {} as never,
      { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never, undefined, conveyors, new PlacementReadService(prisma as never), resolver as never, config, journeys, runtime as never);
    const targetLinkId = project.targetLinks[0]!.id;
    const input = { entries: [{ domain, targetLinkId }], researchBudgetUsd: .52, executionBudgetUsd: .26, maxCaptchaSolves: 0 };
    const prepare = (runId: string) => journeys.advance({ projectId: project.id, targetLinkId, siteId: site.id, domain, runId });
    const forecastFresh = async () => (projects as never as { projectRouteCostForecast: (site: unknown, route: unknown, captcha: number) => Promise<unknown> })
      .projectRouteCostForecast(site, await resolver.resolveConveyorRoute({ domain, siteId: site.id, entityId: targetLinkId, automationAllowed: true, humanGates: [], existingAccountReady: false }), 0);
    return { project, site, targetLinkId, adapterVersionId, input, projects, journeys, conveyors, deliver, prepare, forecastFresh };
  }

  function approvedCanary(f: { site: { domain: string }; adapterVersionId: string | null; targetLinkId: string }, maxRegistrationSubmissions: 0 | 1) {
    return { domain: f.site.domain, adapterVersionId: f.adapterVersionId!, targetLinkId: f.targetLinkId, maxRegistrationSubmissions };
  }

  async function authority(runId: string) {
    const conveyors = await prisma.placementConveyor.findMany({ where: { projectRunId: runId }, select: { policy: true } });
    return conveyors.map(({ policy }) => {
      const value = policy as Policy;
      return {
        route: value.routeFence?.requiredRoute ?? null,
        accountRouteKind: value.routeFence?.accountRouteKind ?? null,
        maxRegistrationSubmissions: value.maxRegistrationSubmissions,
        credentialIds: Object.values(value.existingAccountsByDomain ?? {}).map((account) => account.credentialId),
      };
    });
  }

  /** No conveyor (and so no registration authority) exists; on failure the message carries what was granted. */
  async function expectNoAuthority(runId: string) {
    const granted = await authority(runId);
    expect(granted, `authority granted: ${JSON.stringify(granted)}`).toEqual([]);
  }

  async function journeyFailure(runId: string) {
    return (await prisma.domainJourney.findFirstOrThrow({ where: { runId } })).failureCode;
  }

  async function seedApprovedAdapter(domain: string) {
    const suffix = randomUUID();
    const contract = adapterContract(domain);
    expect(parseVNextSemanticAdapter(contract)).not.toBeNull();
    const adapter = await prisma.adapter.create({ data: { id: `w2-adapter-${suffix}`, type: "exact", status: "production" } as never });
    const version = await prisma.adapterVersion.create({ data: { id: `w2-adapter-version-${suffix}`, adapterId: adapter.id, version: 1, contract: contract as never, fingerprint: { contractHash: contract.contractHash } } });
    await prisma.adapterPlatformBinding.create({ data: { domain, adapterId: adapter.id, adapterVersionId: version.id, confidence: 1 } });
    await prisma.vNextAdapterApproval.create({ data: { adapterVersionId: version.id, domain, contractHash: contract.contractHash,
      candidateRef: contract.candidateRef as string, publicEvidenceId: contract.publicEvidenceId as string, reason: "Synthetic approved adapter for isolated registration-ceiling tests" } });
    return version.id;
  }

  async function seedCandidate(site: { id: string; domain: string }) {
    const suffix = randomUUID();
    const contract = candidateContract(site.domain);
    return prisma.vNextAdapterCandidateDraft.create({ data: {
      siteId: site.id, status: "CANARY_ELIGIBLE", candidateRef: contract.candidateRef, contract: contract as never, idempotencyKey: `w2-cand-${suffix}`,
      acceptedEvidenceManifestId: `w2-manifest-${suffix}`, manifestHash: digest({ suffix, kind: "manifest" }), snapshotHash: digest({ suffix, kind: "snapshot" }), attemptOrdinal: 1,
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, model: "synthetic", missingInformation: [], validation: {},
    } });
  }

  async function mailbox() {
    const suffix = randomUUID();
    return prisma.emailAccount.create({ data: { email: `w2-${suffix}@mailbox.w2-ceiling.test`, provider: "synthetic", status: "used", secretRef: `synthetic-mailbox-ref:${suffix}` } });
  }

  async function confirmedBrowserAccount(site: { id: string; domain: string; url: string }, options: { withLoginEvidence?: boolean } = {}) {
    const account = await mailbox();
    const now = new Date();
    const credential = await prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: account.id, status: "confirmed",
      firstSubmittedAt: now, confirmedAt: now, secretRef: `synthetic-account-ref:${randomUUID()}` } });
    if (options.withLoginEvidence !== false && !await prisma.loginEntrypointEvidence.count({ where: { siteId: site.id } })) {
      await prisma.loginEntrypointEvidence.create({ data: { siteId: site.id, kind: "LOGIN_ENTRYPOINT_LINK", sourceUrl: site.url, targetUrl: `https://${site.domain}/login`,
        normalizedHost: site.domain, normalizedPath: "/login", evidenceHash: digest({ site: site.id, kind: "login" }), extractionVersion: "synthetic" } });
    }
    return credential;
  }

  /** A recent anonymous observation exposing a same-origin login entrypoint (the research outcome). */
  async function loginObservation(site: { id: string; url: string }) {
    await prisma.anonymousSiteEnrichment.create({ data: { siteId: site.id, sourceUrl: site.url, mode: "http", contentHash: digest({ site: site.id, kind: "observation" }),
      sanitizationVersion: "synthetic", observedEntrypoints: { login: [`${site.url}/login`] } } });
  }

  async function submittedPredecessor(site: { id: string }) {
    const account = await mailbox();
    return prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: account.id, status: "submitted",
      firstSubmittedAt: new Date(Date.now() - 86_400_000), secretRef: `synthetic-account-ref:${randomUUID()}` } });
  }

  /**
   * The durable state a real registration of another run leaves between mutation admission and the credential
   * projection (fulfillment-live-browser-runtime.ts: bindRegistrationResources -> admit -> click -> settle ->
   * markRegistrationSubmitted; a crash keeps it until reconciliation): a VNEXT allocation bound to that run with a
   * mailbox and the full registration binding, firstSubmittedAt and mutationIntentId still null, and the run's
   * REGISTRATION_SUBMIT mutation intent in `intentStatus`. CANCELLED is the settled proof that it was never dispatched.
   * That run was stopped (conveyor STOPPED, attempt TERMINAL): while it is still active the site-wide execution owner
   * (AMBIGUOUS_EXECUTION_OWNERSHIP) already refuses another dispatch, so only the stopped shape reaches registration.
   */
  async function dispatchedUnprojectedRegistration(site: { id: string; domain: string }, intentStatus: "PREPARED" | "DISPATCHED" | "RECONCILIATION_REQUIRED" | "CANCELLED") {
    const suffix = randomUUID();
    const hex = (kind: string) => createHash("sha256").update(`${suffix}:${kind}`).digest("hex");
    const user = await prisma.user.create({ data: { email: `w2-op-${suffix}@operator.w2-ceiling.test`, passwordHash: `fixture:${suffix}`, role: "operator" } });
    const project = await prisma.project.create({ data: { number: `w2-other-${suffix}`, targetUrl: "https://target.w2-ceiling.test", requiredLinks: 1, status: "running" } as never });
    ownedProjects.push(project.id);
    const projectRun = await prisma.projectRun.create({ data: { projectId: project.id, sequence: 1, status: "running", executionOwner: "vnext", executionAdmittedAt: new Date() } as never });
    const target = await prisma.targetLink.create({ data: { projectId: project.id, url: "https://target.w2-ceiling.test/other" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: target.url, requestedTests: 1 } });
    const conveyor = await prisma.placementConveyor.create({ data: {
      idempotencyKey: `w2-other-${suffix}`, intakeBatchId: intake.id, targetLinkId: target.id, createdByUserId: user.id, projectRunId: projectRun.id, projectRunSlot: 0,
      inputDomains: [site.domain], policy: { schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "LIVE" }, status: "STOPPED",
    } as never });
    const platformRun = await prisma.platformRun.create({ data: { id: `w2-other-run-${suffix}`, idempotencyKey: `w2-other-run-${suffix}`, siteId: site.id } as never });
    const attempt = await prisma.placementConveyorAttempt.create({ data: {
      conveyorId: conveyor.id, siteId: site.id, domain: site.domain, inputIndex: 0, attemptNumber: 1, route: "KNOWN", status: "TERMINAL", stage: "EXECUTION",
      leaseOwner: `w2-lease-owner-${suffix}`, leaseGeneration: 1, leaseExpiresAt: new Date(Date.now() + 3_600_000), startedAt: new Date(Date.now() - 60_000), platformRunId: platformRun.id,
      registrationSubmits: 1, blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
    } as never });
    const fulfillmentRef = `w2-other-fulfillment:${suffix}`;
    const intent = await prisma.placementMutationIntent.create({ data: {
      idempotencyKey: `w2-other-reg-${suffix}`, runId: platformRun.id, conveyorAttemptId: attempt.id, siteId: site.id,
      mutationGeneration: 1, leaseGeneration: 1, leaseOwner: `w2-lease-owner-${suffix}`, mutationClass: "REGISTRATION_SUBMIT", operation: "REGISTRATION_SUBMIT",
      logicalMutationOrdinal: 1, fulfillmentRef, observationId: `w2-obs-${suffix}`, currentEvidenceHash: hex("evidence"),
      subjectRef: "sps-action:register", writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext", status: intentStatus,
      ...(intentStatus === "DISPATCHED" || intentStatus === "RECONCILIATION_REQUIRED" ? { dispatchedAt: new Date(), dispatchReceiptRef: `dispatch:${hex("dispatch")}` } : {}),
      ...(intentStatus === "CANCELLED" ? { reconciledAt: new Date(), reconciliationCode: "MUTATION_NOT_DISPATCHED" } : {}),
    } as never });
    const account = await mailbox();
    const credential = await prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: account.id, status: "allocated",
      secretRef: `registration_provisioning_${hex("secret").slice(0, 24)}`, writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT",
      runId: platformRun.id, intentId: fulfillmentRef, registrationPlanHash: hex("plan"), registrationAuthorityPlanHash: hex("authority"),
      registrationBindingHash: hex("binding"), registrationOwnerIdentity: `w2-owner-${hex("owner").slice(0, 24)}`,
      registrationLeaseId: `w2-lease-${suffix}`, registrationReceiptId: `w2-receipt-${suffix}` } });
    return { credential, intent, platformRunId: platformRun.id };
  }

  async function emptyLegacyAllocation(site: { id: string }) {
    return prisma.siteAccountCredential.create({ data: { siteId: site.id, status: "allocated", secretRef: `synthetic-account-ref:${randomUUID()}` } });
  }

  async function invalidCredential(site: { id: string }) {
    const account = await mailbox();
    return prisma.siteAccountCredential.create({ data: { siteId: site.id, emailAccountId: account.id, status: "invalid",
      firstSubmittedAt: new Date(Date.now() - 86_400_000), secretRef: `synthetic-account-ref:${randomUUID()}` } });
  }

  async function cleanTypedApiPlaceholder(site: { id: string }) {
    return prisma.siteAccountCredential.create({ data: { siteId: site.id, status: "allocated", writerId: "platform-fulfillment-registration-resource",
      sourceLane: "VNEXT", secretRef: `fulfillment_auth_${createHash("sha256").update(randomUUID()).digest("hex").slice(0, 40)}` } });
  }
});

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }

/** A compiled ACCOUNT_REQUIRED semantic-browser adapter with register and login entrypoints. */
function adapterContract(domain: string) {
  const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
  const body: Record<string, unknown> = {
    schemaVersion: "vnext-semantic-adapter/v1", exactDomain: domain, accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    candidateRef: "adapter-candidate:w2-fixture", publicEvidenceId: "public-evidence:w2-fixture",
    entrypoints: { register: `https://${domain}/register`, login: `https://${domain}/login`, placement: `https://${domain}/settings/profile` },
    routes: {
      REGISTRATION: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FILL:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FILL:PASSWORD"), action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION")],
      LOGIN: [action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FILL:EMAIL"), action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FILL:PASSWORD"), action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN")],
      PLACEMENT: [action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FILL:WEBSITE"), action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT")],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}` } as Record<string, unknown> & { contractHash: string };
}

/** A static-validated ACCOUNT_REQUIRED candidate draft with a register entrypoint (fresh-registration capable). */
function candidateContract(exactDomain: string) {
  const body: Record<string, unknown> = {
    schemaVersion: AI_ADAPTER_CANDIDATE_SCHEMA_VERSION, exactDomain, state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE",
    planningMode: "STAGED", accountRoute: "ACCOUNT_REQUIRED", executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-w2", manifestHash: digest({ exactDomain, kind: "manifest" }), snapshotHash: digest({ exactDomain, kind: "snapshot" }),
      aggregatePackageHash: digest({ exactDomain, kind: "aggregate" }), packages: [{ id: "package-w2", packageHash: digest({ exactDomain, kind: "package" }) }],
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
    unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
  };
  const candidateHash = `sha256:${digest(body)}`;
  return { ...body, candidateHash, candidateRef: `adapter-candidate-draft:${digest({ ...body, candidateHash })}` } as Record<string, unknown> & { candidateHash: string; candidateRef: string };
}

import type { FulfillmentWorkerReceipt } from "@veriflow/shared";
import { PrismaPlacementFulfillmentRepository } from "../platform/platform-placement-fulfillment-durable";
import { PlatformRunService } from "../platform/platform-run.service";
import { registrationState } from "../platform/testing/email-verification-consumer/candidate-route-chain";
import { projectAccountRef } from "./project-account-capability";

suite("K4 explicit registration authority over acknowledged unresolved predecessors on PostgreSQL", { timeout: 60_000 }, () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const ownedProjects: string[] = [];
  beforeAll(async () => prisma.$connect());
  afterEach(async () => {
    await prisma.projectRun.updateMany({ where: { projectId: { in: ownedProjects } }, data: { status: "stopped" } });
    await prisma.project.updateMany({ where: { id: { in: ownedProjects } }, data: { status: "stopped" } });
  });
  afterAll(async () => prisma.$disconnect());

  it("W2-F5 end-to-end on BOTH canary paths: explicit maxRegistrationSubmissions 1 acknowledges VNEXT unresolved predecessors and passes REGISTER registrationResourceContext, while clean explicit starts omit the policy key", async () => {
    for (const mode of ["approved", "candidate"] as const) {
      const env = await createCanaryStack({ mode });
      const predecessor = await seedVnextUnresolvedSubmittedPredecessor(env.site, mode === "approved" ? "SETTLED" : "RECONCILIATION_REQUIRED");

      const started = mode === "approved"
        ? await env.projects.start(env.project.id, undefined, {
            canary: { domain: env.domain, adapterVersionId: env.adapterVersionId!, targetLinkId: env.targetLinkId, maxRegistrationSubmissions: 1 },
          })
        : await env.projects.startCandidateCanary(env.project.id, undefined, {
            siteId: env.site.id, candidateId: env.candidateId!, maxCaptchaSolves: 0, maxRegistrationSubmissions: 1,
          });
      expect(started).toMatchObject({ conveyorsCreated: 1 });

      const chain = await env.driveToRegister(env.targetLinkId);
      expect(chain.policy).toMatchObject({
        maxRegistrationSubmissions: 1,
        acknowledgedRegistrationPredecessors: [projectAccountRef(predecessor.credential.id)],
      });
      expect(JSON.stringify(chain.policy)).not.toContain(predecessor.credential.id);

      const context = await env.fulfillment.registrationResourceContext(
        chain.register.workRef,
        env.workerId,
        registrationState(chain.view, `k4-prefill-${mode}`, false),
      );
      expect(context).toMatchObject({
        domain: env.domain,
        runId: chain.run.id,
        workRef: chain.register.workRef,
        state: { site: { siteId: env.site.id } },
      });
      await env.stopProject();

      // Clean-site control on the same canary path: explicit ceiling 1 with 0 unresolved predecessors writes NO policy key.
      const cleanEnv = await createCanaryStack({ mode });
      await seedInvalidVnextCredential(cleanEnv.site);
      if (mode === "approved") {
        await cleanEnv.projects.start(cleanEnv.project.id, undefined, {
          canary: { domain: cleanEnv.domain, adapterVersionId: cleanEnv.adapterVersionId!, targetLinkId: cleanEnv.targetLinkId, maxRegistrationSubmissions: 1 },
        });
      } else {
        await cleanEnv.projects.startCandidateCanary(cleanEnv.project.id, undefined, {
          siteId: cleanEnv.site.id, candidateId: cleanEnv.candidateId!, maxCaptchaSolves: 0, maxRegistrationSubmissions: 1,
        });
      }
      const cleanConveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: cleanEnv.targetLinkId } });
      expect(cleanConveyor.policy as Record<string, unknown>).not.toHaveProperty("acknowledgedRegistrationPredecessors");
      await cleanEnv.stopProject();
    }
  });

  it("implicit start (maxRegistrationSubmissions undefined) with a VNEXT unresolved submitted predecessor stays refused at start on BOTH canary paths", async () => {
    const approvedEnv = await createCanaryStack({ mode: "approved" });
    await seedVnextUnresolvedSubmittedPredecessor(approvedEnv.site, "SETTLED");
    await expect(approvedEnv.projects.start(approvedEnv.project.id, undefined, {
      canary: { domain: approvedEnv.domain, adapterVersionId: approvedEnv.adapterVersionId!, targetLinkId: approvedEnv.targetLinkId },
    })).rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(await prisma.projectRun.count({ where: { projectId: approvedEnv.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: approvedEnv.targetLinkId } })).toBe(0);

    const candidateEnv = await createCanaryStack({ mode: "candidate" });
    await seedVnextUnresolvedSubmittedPredecessor(candidateEnv.site, "RECONCILIATION_REQUIRED");
    await expect(candidateEnv.projects.startCandidateCanary(candidateEnv.project.id, undefined, {
      siteId: candidateEnv.site.id, candidateId: candidateEnv.candidateId!, maxCaptchaSolves: 0,
    })).rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(await prisma.projectRun.count({ where: { projectId: candidateEnv.project.id } })).toBe(0);
    expect(await prisma.placementConveyor.count({ where: { targetLinkId: candidateEnv.targetLinkId } })).toBe(0);
  });

  it("refuses durable registrationResourceContext when a NEW VNEXT unresolved predecessor appears after start outside the acknowledged set", async () => {
    for (const mode of ["approved", "candidate"] as const) {
      const env = await createCanaryStack({ mode });
      const acknowledged = await seedVnextUnresolvedSubmittedPredecessor(env.site, "SETTLED");
      if (mode === "approved") {
        await env.projects.start(env.project.id, undefined, {
          canary: { domain: env.domain, adapterVersionId: env.adapterVersionId!, targetLinkId: env.targetLinkId, maxRegistrationSubmissions: 1 },
        });
      } else {
        await env.projects.startCandidateCanary(env.project.id, undefined, {
          siteId: env.site.id, candidateId: env.candidateId!, maxCaptchaSolves: 0, maxRegistrationSubmissions: 1,
        });
      }
      const chain = await env.driveToRegister(env.targetLinkId);
      expect(chain.policy).toMatchObject({
        acknowledgedRegistrationPredecessors: [projectAccountRef(acknowledged.credential.id)],
      });

      // Race after start: another VNEXT submitted predecessor appears before REGISTER binds resources.
      await seedVnextUnresolvedSubmittedPredecessor(env.site, "RECONCILIATION_REQUIRED");

      await expect(
        env.fulfillment.registrationResourceContext(
          chain.register.workRef,
          env.workerId,
          registrationState(chain.view, `k4-race-${mode}`, false),
        ),
      ).rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");
      await env.stopProject();
    }
  });

  it("refuses durable registrationResourceContext when acknowledgedRegistrationPredecessors is absent on policy, and settles the worker operator stop as POLICY_BLOCKED", async () => {
    const env = await createCanaryStack({ mode: "approved" });
    await env.projects.start(env.project.id, undefined, {
      canary: { domain: env.domain, adapterVersionId: env.adapterVersionId!, targetLinkId: env.targetLinkId, maxRegistrationSubmissions: 1 },
    });
    const chain = await env.driveToRegister(env.targetLinkId);
    expect(chain.policy).not.toHaveProperty("acknowledgedRegistrationPredecessors");

    await seedVnextUnresolvedSubmittedPredecessor(env.site, "SETTLED");

    await expect(
      env.fulfillment.registrationResourceContext(
        chain.register.workRef,
        env.workerId,
        registrationState(chain.view, "k4-absent-key", false),
      ),
    ).rejects.toThrow("REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED");

    const settled = await chain.settle(chain.register, {
      kind: "WORK_STOPPED",
      disposition: "POLICY",
      next: "OPERATOR",
      diagnosticRef: "registration-submitted-account-recovery-required",
    });
    expect(settled).toMatchObject({
      state: "SETTLED",
      result: {
        kind: "STOPPED",
        disposition: "POLICY",
        next: "OPERATOR",
        diagnosticRef: "registration-submitted-account-recovery-required",
      },
    });
    expect(await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: chain.attempt.id } })).toMatchObject({
      status: "TERMINAL",
      outcome: "POLICY_BLOCKED",
      blockerCode: "registration-submitted-account-recovery-required",
      registrationSubmits: 0,
    });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: chain.conveyor.id } })).toBe(1);
  });

  // ---- K4 PostgreSQL fixture helpers -------------------------------------------------------------------------

  async function createCanaryStack(options: { mode: "approved" | "candidate" }) {
    const suffix = randomUUID();
    const domain = `${suffix}.k4-ceiling.test`;
    const project = await prisma.project.create({
      data: {
        number: `k4-${suffix}`,
        targetUrl: "https://target.k4-ceiling.test",
        requiredLinks: 1,
        maxBudgetUsd: 20,
        targetLinks: { create: [{ position: 0, url: "https://target.k4-ceiling.test/0", linkFormat: "plain_url" as const }] },
      },
      include: { targetLinks: true },
    });
    ownedProjects.push(project.id);
    const site = await prisma.site.create({
      data: {
        domain,
        url: `https://${domain}`,
        automationAllowed: true,
        requiresProxy: false,
        status: options.mode === "approved" ? "active" : "candidate",
        ...(options.mode === "approved" ? { publicLinkClass: "strict_dofollow" as const } : {}),
        permissionEvidence: {
          create: {
            evidenceType: "synthetic",
            evidenceReference: `fixture:${suffix}`,
            registrySource: "isolated-postgres-test",
            registryDigest: randomUUID(),
            registryRow: 1,
            scope: ["automation:execute", "content:publish"],
          },
        },
      },
    });
    const adapterVersionId = options.mode === "approved" ? await seedK4ApprovedAdapter(domain) : null;
    const candidateId = options.mode === "candidate" ? (await seedK4Candidate(site)).id : null;
    const config = new ConfigService({
      BROWSER_EXECUTION_ENABLED: "true",
      VNEXT_EXACT_AUTHORITY_EXECUTION_ENABLED: "true",
      VNEXT_BROWSER_EXECUTION_PREPAID: "true",
      VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
    });
    const flags = new PlatformFlagsService(config);
    const resolver = new AdapterResolverService(prisma as never, flags, config);
    const runtime = {
      inspect: async () => ({ ready: true, blockers: [] as string[] }),
      inspectExactAuthority: async () => ({ ready: true, blockers: [] as string[] }),
    };
    const queue = { addFulfillmentWorkJob: async () => undefined, addPlacementConveyorJob: async () => undefined };
    const conveyorRepository = new PlatformConveyorRepository(prisma as never);
    const runs = new PlatformRunService(prisma as never, flags);
    const fulfillment = new PrismaPlacementFulfillmentRepository(prisma as never, queue as never, flags, () => new Date(), config);
    const conveyors = new PlatformConveyorService(conveyorRepository, runs, queue as never, flags, resolver, fulfillment, runtime as never, config);
    const journeys = new DomainJourneyService(prisma as never, resolver, {} as never, conveyors, config);
    const projects = new ProjectsService(
      prisma as never,
      new AuditService(prisma as never, { markWritten() {} } as never),
      {} as never,
      { releaseManyJobLeasesTx: async () => ({ count: 0 }) } as never,
      undefined,
      conveyors,
      new PlacementReadService(prisma as never),
      resolver,
      config,
      journeys,
      runtime as never,
    );
    const targetLinkId = project.targetLinks[0]!.id;
    const workerId = "k4-ceiling-worker";

    async function driveToRegister(linkId: string) {
      const conveyor = await prisma.placementConveyor.findFirstOrThrow({ where: { targetLinkId: linkId }, include: { attempts: true } });
      expect(conveyor.attempts).toHaveLength(1);
      const processed = await conveyors.processNext(conveyor.id, conveyor.attempts[0]!.id);
      const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: conveyor.attempts[0]!.id } });
      if (!attempt.platformRunId) throw new Error(`fixture conveyor attempt has no run: ${JSON.stringify(processed)}`);
      const run = await prisma.platformRun.findUniqueOrThrow({ where: { id: attempt.platformRunId } });
      const view = { site, domain } as never;

      async function claimNext(kind: string) {
        const request = await prisma.platformRunEvent.findFirst({
          where: { runId: run.id, eventType: "FULFILLMENT_WORK_REQUESTED" },
          orderBy: { sequence: "desc" },
        });
        const work = (request?.payload as { work?: { kind?: string; ref?: string; generation?: number } } | undefined)?.work;
        if (!request || work?.kind !== kind || !work.ref) {
          throw new Error(`fixture expected next work ${kind}, found ${work?.kind ?? "none"}`);
        }
        const claimed = await fulfillment.claim(work.ref, workerId);
        return { workRef: work.ref, generation: work.generation!, claimed };
      }

      async function settle(work: { workRef: string; generation: number }, fact: Record<string, unknown>) {
        const now = new Date().toISOString();
        const receipt = {
          schemaVersion: "fulfillment-worker-receipt/v1",
          workRef: work.workRef,
          generation: work.generation,
          startedAt: now,
          finishedAt: now,
          fact,
        } as unknown as FulfillmentWorkerReceipt;
        return fulfillment.settle(work.workRef, workerId, receipt);
      }

      const observe = await claimNext("OBSERVE_CURRENT_STATE");
      await settle(observe, {
        kind: "OBSERVATION_COMPLETED",
        pageState: registrationState(view, "k4-observe", false),
        accountRoute: "FRESH_REGISTRATION",
        registrationPrefillReady: true,
        existingCredentialRef: null,
      });
      const register = await claimNext("REGISTER");
      return {
        conveyor,
        policy: conveyor.policy as Record<string, unknown>,
        attempt,
        run,
        view,
        register,
        claimNext,
        settle,
      };
    }

    async function stopProject() {
      await prisma.placementConveyorAttempt.updateMany({
        where: { conveyor: { projectRun: { projectId: project.id } }, status: { in: ["PENDING", "RUNNING"] } },
        data: { status: "TERMINAL", stage: "TERMINAL", outcome: "POLICY_BLOCKED" },
      });
      await prisma.placementConveyor.updateMany({ where: { projectRun: { projectId: project.id } }, data: { status: "STOPPED" } });
      await prisma.projectRun.updateMany({ where: { projectId: project.id }, data: { status: "stopped" } });
      await prisma.project.update({ where: { id: project.id }, data: { status: "stopped" } });
    }

    return { domain, project, site, targetLinkId, adapterVersionId, candidateId, projects, conveyors, fulfillment, workerId, driveToRegister, stopProject };
  }

  async function seedK4ApprovedAdapter(domain: string) {
    const suffix = randomUUID();
    const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string) => ({ tool, derivedIntent, valueRef, semanticFamily });
    const body: Record<string, unknown> = {
      schemaVersion: "vnext-semantic-adapter/v1",
      exactDomain: domain,
      accountRoute: "ACCOUNT_REQUIRED",
      executor: { kind: "SEMANTIC_BROWSER" },
      candidateRef: "adapter-candidate:k4-fixture",
      publicEvidenceId: "public-evidence:k4-fixture",
      entrypoints: { register: `https://${domain}/register`, login: `https://${domain}/login`, placement: `https://${domain}/settings/profile` },
      routes: {
        REGISTRATION: [
          action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"),
          action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"),
          action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION"),
        ],
        LOGIN: [
          action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL"),
          action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD"),
          action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN"),
        ],
        PLACEMENT: [
          action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE"),
          action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT"),
        ],
      },
    };
    const contractHash = `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}`;
    const contract = { ...body, contractHash };
    expect(parseVNextSemanticAdapter(contract)).not.toBeNull();
    const adapter = await prisma.adapter.create({ data: { id: `k4-adapter-${suffix}`, type: "exact", status: "production" } as never });
    const version = await prisma.adapterVersion.create({
      data: { id: `k4-adapter-version-${suffix}`, adapterId: adapter.id, version: 1, contract: contract as never, fingerprint: { contractHash } },
    });
    await prisma.adapterPlatformBinding.create({ data: { domain, adapterId: adapter.id, adapterVersionId: version.id, confidence: 1 } });
    await prisma.vNextAdapterApproval.create({
      data: {
        adapterVersionId: version.id,
        domain,
        contractHash,
        candidateRef: body.candidateRef as string,
        publicEvidenceId: body.publicEvidenceId as string,
        reason: "Synthetic approved adapter for K4 registration-ceiling durable C8 tests",
      },
    });
    return version.id;
  }

  async function seedK4Candidate(site: { id: string; domain: string }) {
    const suffix = randomUUID();
    const contract = candidateContract(site.domain);
    return prisma.vNextAdapterCandidateDraft.create({
      data: {
        siteId: site.id,
        status: "CANARY_ELIGIBLE",
        candidateRef: contract.candidateRef,
        contract: contract as never,
        idempotencyKey: `k4-cand-${suffix}`,
        acceptedEvidenceManifestId: `k4-manifest-${suffix}`,
        manifestHash: digest({ suffix, kind: "manifest" }),
        snapshotHash: digest({ suffix, kind: "snapshot" }),
        attemptOrdinal: 1,
        promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
        model: "synthetic",
        missingInformation: [],
        validation: {},
      },
    });
  }

  async function seedVnextUnresolvedSubmittedPredecessor(
    site: { id: string; domain: string },
    intentStatus: "SETTLED" | "RECONCILIATION_REQUIRED",
  ) {
    const suffix = randomUUID();
    const hex = (kind: string) => createHash("sha256").update(`${suffix}:${kind}`).digest("hex");
    const user = await prisma.user.create({
      data: { email: `k4-op-${suffix}@operator.k4-ceiling.test`, passwordHash: `fixture:${suffix}`, role: "operator" },
    });
    const priorProject = await prisma.project.create({
      data: { number: `k4-prior-${suffix}`, targetUrl: "https://target.k4-ceiling.test", requiredLinks: 1, status: "stopped" } as never,
    });
    ownedProjects.push(priorProject.id);
    const priorProjectRun = await prisma.projectRun.create({
      data: { projectId: priorProject.id, sequence: 1, status: "stopped", executionOwner: "vnext", executionAdmittedAt: new Date() } as never,
    });
    const priorTarget = await prisma.targetLink.create({ data: { projectId: priorProject.id, url: "https://target.k4-ceiling.test/prior" } });
    const intake = await prisma.siteIntakeBatch.create({ data: { targetUrl: priorTarget.url, requestedTests: 1 } });
    const conveyor = await prisma.placementConveyor.create({
      data: {
        idempotencyKey: `k4-prior-${suffix}`,
        intakeBatchId: intake.id,
        targetLinkId: priorTarget.id,
        createdByUserId: user.id,
        projectRunId: priorProjectRun.id,
        projectRunSlot: 0,
        inputDomains: [site.domain],
        policy: { schemaVersion: "placement-conveyor-policy-v1", executionScope: "FULL_FLOW", allowedEffects: "LIVE" },
        status: "STOPPED",
      } as never,
    });
    const platformRun = await prisma.platformRun.create({
      data: { id: `k4-prior-run-${suffix}`, idempotencyKey: `k4-prior-run-${suffix}`, siteId: site.id } as never,
    });
    const attempt = await prisma.placementConveyorAttempt.create({
      data: {
        conveyorId: conveyor.id,
        siteId: site.id,
        domain: site.domain,
        inputIndex: 0,
        attemptNumber: 1,
        route: "KNOWN",
        status: "TERMINAL",
        outcome: "REGISTRATION_FAILED",
        stage: "TERMINAL",
        blockerCode: "reconciliation:registration_submit:indeterminate",
        leaseOwner: `k4-lease-owner-${suffix}`,
        leaseGeneration: 1,
        leaseExpiresAt: new Date(Date.now() - 60_000),
        startedAt: new Date(Date.now() - 120_000),
        finishedAt: new Date(Date.now() - 60_000),
        platformRunId: platformRun.id,
        registrationSubmits: 1,
        blockerDetail: { routeReason: "VNEXT_SEMANTIC_ADAPTER_READY" },
      } as never,
    });
    const fulfillmentRef = `k4-prior-fulfillment:${suffix}`;
    const firstSubmittedAt = new Date(Date.now() - 90_000);
    const intent = await prisma.placementMutationIntent.create({
      data: {
        idempotencyKey: `k4-prior-reg-${suffix}`,
        runId: platformRun.id,
        conveyorAttemptId: attempt.id,
        siteId: site.id,
        mutationGeneration: 1,
        leaseGeneration: 1,
        leaseOwner: `k4-lease-owner-${suffix}`,
        mutationClass: "REGISTRATION_SUBMIT",
        operation: "REGISTRATION_SUBMIT",
        logicalMutationOrdinal: 1,
        fulfillmentRef,
        observationId: `k4-obs-${suffix}`,
        currentEvidenceHash: hex("evidence"),
        subjectRef: "sps-action:register",
        writerId: "platform-mutation-admission",
        sourceLane: "VNEXT",
        policyVersion: "autonomous-vnext",
        status: intentStatus,
        dispatchedAt: firstSubmittedAt,
        dispatchReceiptRef: `dispatch:${hex("dispatch")}`,
        ...(intentStatus === "SETTLED"
          ? { reconciledAt: new Date(Date.now() - 80_000), reconciliationCode: "INDETERMINATE" }
          : {}),
      } as never,
    });
    const emailAccount = await prisma.emailAccount.create({
      data: { email: `k4-${suffix}@mailbox.k4-ceiling.test`, provider: "synthetic", status: "used", secretRef: `synthetic-mailbox-ref:${suffix}` },
    });
    const credential = await prisma.siteAccountCredential.create({
      data: {
        siteId: site.id,
        emailAccountId: emailAccount.id,
        status: "submitted",
        confirmedAt: null,
        firstSubmittedAt,
        secretRef: `registration_provisioning_${hex("secret").slice(0, 24)}`,
        writerId: "platform-mutation-admission",
        sourceLane: "VNEXT",
        runId: platformRun.id,
        intentId: fulfillmentRef,
        mutationIntentId: intent.id,
        registrationPlanHash: hex("plan"),
        registrationAuthorityPlanHash: hex("authority"),
        registrationBindingHash: hex("binding"),
        registrationOwnerIdentity: `k4-owner-${hex("owner").slice(0, 24)}`,
        registrationLeaseId: `k4-lease-${suffix}`,
        registrationReceiptId: `k4-receipt-${suffix}`,
      },
    });
    return { credential, intent, platformRunId: platformRun.id };
  }

  async function seedInvalidVnextCredential(site: { id: string }) {
    const suffix = randomUUID();
    const emailAccount = await prisma.emailAccount.create({
      data: { email: `k4-inv-${suffix}@mailbox.k4-ceiling.test`, provider: "synthetic", status: "used", secretRef: `synthetic-mailbox-ref:${suffix}` },
    });
    return prisma.siteAccountCredential.create({
      data: {
        siteId: site.id,
        emailAccountId: emailAccount.id,
        status: "invalid",
        confirmedAt: null,
        firstSubmittedAt: new Date(Date.now() - 86_400_000),
        sourceLane: "VNEXT",
        secretRef: `synthetic-account-ref:${suffix}`,
      },
    });
  }
});
