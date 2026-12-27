import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformCanaryService, type PlatformCanaryJob, type PlatformCanaryStage } from "./platform-canary.service";
import { startDeterministicCanaryFixture, type DeterministicCanaryFixture } from "./testing/deterministic-canary-fixture";

describe("platform canary deterministic vertical slice", () => {
  let fixture: DeterministicCanaryFixture | undefined;
  afterEach(async () => fixture?.close());

  it("keeps the retired runtime verifiable as a local-only reference", async () => {
    fixture = await startDeterministicCanaryFixture();
    const db = memoryDb(); const runs = memoryRuns(); const flags = { enabled: () => true };
    const resolver = { resolve: vi.fn(async () => ({ strategy: "exact_match", adapterId: "adapter-1", adapterVersionId: "version-1", confidence: 1, reasons: ["fixture binding"], rejectedCandidates: [] })) };
    const service = new PlatformCanaryService({ get: (name: string, fallback?: string) => ({ REDIS_URL: "redis://127.0.0.1:6379", PLATFORM_CANARY_SITE_IDS: "fixture-site", PLATFORM_CANARY_FIXTURE_URL: fixture!.baseUrl }[name] ?? fallback) } as never, db as never, flags as never, runs as never, resolver as never);
    const jobs: Array<{ name: PlatformCanaryStage; data: PlatformCanaryJob }> = [];
    (service as any).enqueue = async (name: PlatformCanaryStage, data: PlatformCanaryJob) => { jobs.push({ name, data }); return {}; };
    const response = await service.create({ siteIds: ["fixture-site"] });
    expect(response.runId).toBe("run-1");
    expect(jobs).toHaveLength(1);
    for (let index = 0; index < 7; index += 1) { const job = jobs[index]; expect(job.name).toBe(["platform.fingerprint", "platform.adapter-resolution", "platform.registration", "platform.email-verification", "platform.clean-login", "platform.placement", "platform.public-verification"][index]); await service.process(job.name, job.data); }

    const diagnostics = fixture.diagnostics(); const run = runs.state(); const account = db.account(); const context = run.events.find((event: { eventType: string }) => event.eventType === "clean_login_context")?.payload as Record<string, unknown>;
    const publicResult = run.events.find((event: { eventType: string }) => event.eventType === "public_verification_result")?.payload as Record<string, unknown>;
    expect(diagnostics).toMatchObject({ registrations: 1, verifications: 1, successfulLogins: 1, placementSubmissions: 1 }); expect(diagnostics.publicPageReads).toBeGreaterThanOrEqual(1);
    expect(context.contextId).not.toBe(context.registrationContextId); expect(context.initialCookies).toEqual([]); expect(publicResult.initialCookieCount).toBe(0); expect(publicResult.verdict).toBe("live");
    expect(account.cleanLoginPassed).toBe(true); expect(run.status).toBe("LIVE"); expect(run.llmCalls).toBe(0); expect(run.spentUsd).toBeLessThanOrEqual(1); expect(jobs).toHaveLength(7); expect(db.attempts()).toHaveLength(1); expect(run.evidence).toHaveLength(1);
    await expect(service.process(jobs[5].name, jobs[5].data)).resolves.toEqual({ skipped: true }); expect(fixture.diagnostics().placementSubmissions).toBe(1);
    await service.onModuleDestroy();
  });
});

function memoryRuns() {
  let run: any; const events: any[] = []; const evidence: any[] = [];
  const getRun = vi.fn(async () => run ? { ...run, site: { id: "fixture-site", domain: "127.0.0.1" } } : null);
  return {
    createRun: vi.fn(async (input: any) => { if (!run) run = { id: "run-1", entityId: null, ...input, version: 0, status: "DISCOVERED", currentStage: "discovery", spentUsd: 0, browserSeconds: 0, llmCalls: 0 }; return run; }),
    getRun,
    transition: vi.fn(async (input: any) => { run.status = input.to.toUpperCase(); run.currentStage = input.stage; run.version += 1; events.push({ eventType: "transition", payload: input.payload ?? {} }); return { ...run }; }),
    bindAdapter: vi.fn(async (input: any) => { run.adapterId = input.adapterId; run.adapterVersionId = input.adapterVersionId; run.version += 1; return { ...run }; }),
    appendEvent: vi.fn(async (input: any) => { run.version += 1; events.push({ eventType: input.eventType, payload: input.payload }); return {}; }),
    recordCost: vi.fn(async (input: any) => { run.spentUsd += input.spentUsd ?? 0; run.browserSeconds += input.browserSeconds ?? 0; run.llmCalls += input.llmCalls ?? 0; run.version += 1; return { ...run }; }),
    recordFailure: vi.fn(async (input: any) => { run.status = "FAILED"; run.failureCode = input.code; run.version += 1; return { ...run }; }),
    recordEvidenceAndLive: vi.fn(async (input: any) => { evidence.push(input.evidence); run.status = "LIVE"; run.version += 1; return { ...run }; }),
    state: () => ({ ...run, events, evidence })
  };
}

function memoryDb() {
  let adapter: any; let version: any; let account: any; const attempts: any[] = []; const binding: any = { domain: "127.0.0.1", adapterId: "adapter-1", adapterVersionId: "version-1" };
  return {
    site: { findUnique: vi.fn(async () => ({ id: "fixture-site", domain: "127.0.0.1" })) },
    adapter: { findFirst: vi.fn(async () => adapter), create: vi.fn(async (data: any) => (adapter = { id: "adapter-1", ...data.data })), findMany: vi.fn(async () => []) },
    adapterVersion: { upsert: vi.fn(async (args: any) => (version = { id: "version-1", ...(version ?? {}), ...args.create })), findUnique: vi.fn(async () => version) },
    adapterPlatformBinding: { upsert: vi.fn(async () => binding), findMany: vi.fn(async () => [{ ...binding, adapter, adapterVersion: version }]) },
    platformFingerprint: { upsert: vi.fn(async () => ({})) },
    platformAccount: { upsert: vi.fn(async (args: any) => (account = { ...args.create })), update: vi.fn(async (args: any) => (account = { ...account, ...args.data })), findFirst: vi.fn(async () => account) },
    placementAttempt: { findUnique: vi.fn(async ({ where }: any) => attempts.find((attempt) => attempt.idempotencyKey === where.idempotencyKey) ?? null), findFirst: vi.fn(async () => attempts.at(-1) ?? null), create: vi.fn(async (args: any) => { const attempt = { id: `attempt-${attempts.length + 1}`, ...args.data }; attempts.push(attempt); return attempt; }), update: vi.fn(async ({ where, data }: any) => { const attempt = attempts.find((item) => item.id === where.id); Object.assign(attempt, data); return attempt; }) },
    account: () => account, attempts: () => attempts
  };
}
