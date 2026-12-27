import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  directAnalyze: vi.fn(),
  directClose: vi.fn(async () => undefined),
  proxyAnalyze: vi.fn(),
  proxyClose: vi.fn(async () => undefined),
  classify: vi.fn(),
  getPublicExample: vi.fn()
}));

vi.mock("./browser-site-intake-analysis", () => ({
  createBrowserSiteIntakeAnalyzer: vi.fn(async () => ({
    analyze: mocks.directAnalyze,
    close: mocks.directClose
  }))
}));

vi.mock("./learning-preflight-runtime", () => ({
  readLearningPreflightRuntimeConfig: () => ({
    useBrowser: true,
    concurrency: 1,
    timeoutMs: 8_000,
    settleMs: 750,
    maxEntryLinksToFetch: 1,
    maxEntryUrls: 4,
    maxHtmlBytes: 2_000_000,
    revealSignupModals: false,
    proxyMode: "challenge_fallback",
    proxyPoolSize: 2,
    proxyAttempts: 1,
    proxyMaxAgeHours: 72,
    allowUnscopedProxies: false
  }),
  createLearningPreflightProxyPool: vi.fn(async () => ({
    analyzers: [{
      get: vi.fn(async () => {
        mocks.events.push("proxy:get");
        return { analyze: mocks.proxyAnalyze, close: mocks.proxyClose };
      }),
      close: mocks.proxyClose,
      initialized: () => true
    }],
    recordsRead: 1,
    rejected: 0
  }))
}));

vi.mock("./learning-candidate-preflight", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./learning-candidate-preflight")>();
  return {
    ...actual,
    assertPublicCandidateUrl: vi.fn(async () => undefined),
    classifyLearningPreflight: mocks.classify
  };
});

vi.mock("./site-candidate-public-example-preflight", () => ({
  getCandidatePublicExamplePreflightOutcome: mocks.getPublicExample
}));

import { SiteLearningService } from "./site-learning.service";
import { withSiteCandidateAdmissionMetadata } from "./site-candidate-admission-metadata";

const probe = (overrides: Record<string, unknown>) => ({
  version: 1 as const,
  status: "terminal_blocked" as const,
  score: 0,
  checkedAt: new Date(0).toISOString(),
  reason: "Browser network timeout",
  signals: [],
  ...overrides
});

describe("SiteLearningService production proxy preflight", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.length = 0;
    mocks.directAnalyze.mockImplementation(async () => {
      mocks.events.push("direct:analyze");
      return { analysis: { testRoute: "direct" }, draftSchema: {} };
    });
    mocks.proxyAnalyze.mockImplementation(async () => {
      mocks.events.push("proxy:analyze");
      return { analysis: { testRoute: "proxy", secretMarker: undefined }, draftSchema: {} };
    });
    mocks.classify.mockImplementation((analysis: { testRoute?: string }) => analysis.testRoute === "proxy"
      ? probe({ status: "viable", score: 90, reason: "Current registration form detected", signals: ["registration_form"] })
      : probe({ httpStatus: 599 }));
    mocks.getPublicExample.mockResolvedValue({ historicalWarnings: [], blockingReasons: [], liveEvidence: null });
  });

  it("keeps admission metadata stable for a scenario-less candidate with a draft schema", async () => {
    const updateMany = vi.fn(async (_args: any) => ({ count: 1 }));
    const prisma = {
      siteIntakeCandidate: { updateMany },
      site: { updateMany: vi.fn() },
      proxyEndpoint: { findMany: vi.fn() },
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma))
    };
    const service = new SiteLearningService(prisma as never);
    const internals = service as unknown as {
      applyRepeatedFamilyPreflightBlocks(stage: number): Promise<unknown[]>;
      loadPreflightCandidates(stage: number, candidateIds?: string[]): Promise<unknown[]>;
    };
    const draftSchema = {
      kind: "playwright_steps",
      workbookExampleUrls: ["https://site.example/forum/topic/42"],
      placementRecipe: { placementType: "forum" },
      steps: []
    };
    vi.spyOn(internals, "applyRepeatedFamilyPreflightBlocks").mockResolvedValue([]);
    vi.spyOn(internals, "loadPreflightCandidates").mockResolvedValue([{
      id: "candidate-scenario-less-draft",
      domain: "site.example",
      url: "https://site.example/register",
      analysis: {},
      draftSchema,
      updatedAt: new Date("2026-07-22T12:00:00.000Z"),
      status: "added",
      siteId: "site-draft",
      site: { status: "candidate", requiresCaptcha: false },
      scenario: null
    }]);
    mocks.classify.mockReturnValue(probe({ status: "viable", score: 90, reason: "Current registration form detected" }));

    await service.preflight({ stage: 3, candidateIds: ["candidate-scenario-less-draft"], limit: 1 });

    const persisted = updateMany.mock.calls[0]?.[0]?.data?.analysis as Record<string, unknown>;
    const refreshed = withSiteCandidateAdmissionMetadata(persisted, {
      siteUrl: "https://site.example/register",
      scenarioSchema: draftSchema,
      siteRequiresCaptcha: false
    });
    const withoutDraft = withSiteCandidateAdmissionMetadata(persisted, {
      siteUrl: "https://site.example/register",
      siteRequiresCaptcha: false
    });
    expect(refreshed.admission).toEqual(persisted.admission);
    expect((persisted.admission as any).fingerprint).not.toBe((withoutDraft.admission as any).fingerprint);
  });

  it("runs direct first, retries only the access failure and returns the better proxy result without secrets", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      siteIntakeCandidate: { updateMany },
      site: { updateMany: vi.fn() },
      proxyEndpoint: { findMany: vi.fn() },
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma))
    };
    const service = new SiteLearningService(prisma as never);
    const internals = service as unknown as {
      applyRepeatedFamilyPreflightBlocks(stage: number): Promise<unknown[]>;
      loadPreflightCandidates(stage: number, candidateIds?: string[]): Promise<unknown[]>;
    };
    vi.spyOn(internals, "applyRepeatedFamilyPreflightBlocks").mockResolvedValue([]);
    vi.spyOn(internals, "loadPreflightCandidates").mockResolvedValue([{
      id: "candidate-network",
      domain: "site.example",
      url: "https://site.example/register",
      analysis: {},
      updatedAt: new Date("2026-07-22T12:00:00.000Z"),
      status: "added",
      siteId: "site-1",
      site: { status: "candidate", requiresCaptcha: false },
      scenario: { schema: { kind: "playwright_steps", steps: [] } }
    }]);

    const result = await service.preflight({ stage: 2, candidateIds: ["candidate-network"], limit: 1 });

    expect(mocks.events[0]).toBe("direct:analyze");
    expect(mocks.events.at(-2)).toBe("proxy:get");
    expect(mocks.events.at(-1)).toBe("proxy:analyze");
    expect(mocks.events.slice(0, -2).every((event) => event === "direct:analyze")).toBe(true);
    expect(result.candidates[0]).toMatchObject({
      status: "viable",
      selectedRoute: "proxy",
      directStatus: "terminal_blocked",
      proxyFallbackStatus: "viable",
      proxyFallbackAttempted: true,
      proxyFallbackImproved: true,
      proxyAttempts: 1,
      proxyErrors: []
    });
    expect(JSON.stringify(result)).not.toContain("password");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(updateMany).toHaveBeenCalledOnce();
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "candidate-network", updatedAt: new Date("2026-07-22T12:00:00.000Z") }
    }));
    expect(mocks.directClose).toHaveBeenCalledOnce();
    expect(mocks.proxyClose).toHaveBeenCalled();
  });

  it("refreshes an explicitly nominated legacy exact candidate despite a stale family block", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      siteIntakeCandidate: { updateMany },
      site: { updateMany: vi.fn() },
      proxyEndpoint: { findMany: vi.fn() },
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma))
    };
    const service = new SiteLearningService(prisma as never);
    const internals = service as unknown as {
      applyRepeatedFamilyPreflightBlocks(stage: number): Promise<unknown[]>;
      loadPreflightCandidates(stage: number, candidateIds?: string[]): Promise<unknown[]>;
    };
    vi.spyOn(internals, "applyRepeatedFamilyPreflightBlocks").mockResolvedValue([]);
    vi.spyOn(internals, "loadPreflightCandidates").mockResolvedValue([{
      id: "legacy-exact",
      domain: "legacy.example",
      url: "https://legacy.example/wp-login.php?action=register",
      analysis: {
        learningPreflight: {
          version: 1,
          status: "not_checked",
          checkedAt: new Date(0).toISOString(),
          reason: "legacy marker",
          signals: []
        },
        familyPreflight: {
          status: "blocked",
          expiresAt: new Date(Date.now() + 60_000).toISOString()
        },
        registrationMap: {
          extendedRegistration: { kind: "wordpress_standard_password_reset_v1" }
        }
      },
      updatedAt: new Date("2026-07-22T12:00:00.000Z"),
      status: "added",
      siteId: "site-legacy",
      site: { status: "candidate", requiresCaptcha: false },
      scenario: { schema: { kind: "playwright_steps", steps: [] } }
    }]);

    const result = await service.preflight({
      stage: 2,
      candidateIds: ["legacy-exact"],
      exactFamilyReadOnly: true,
      limit: 1
    });

    expect(result.checked).toBe(1);
    expect(mocks.directAnalyze).toHaveBeenCalledWith("https://legacy.example/");
    expect(updateMany).toHaveBeenCalledOnce();
  });

  it("fails closed on an optimistic-lock miss before changing site cooldown state", async () => {
    const updateMany = vi.fn(async () => ({ count: 0 }));
    const siteUpdateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      siteIntakeCandidate: { updateMany },
      site: { updateMany: siteUpdateMany },
      proxyEndpoint: { findMany: vi.fn() },
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma))
    };
    const service = new SiteLearningService(prisma as never);
    const internals = service as unknown as {
      applyRepeatedFamilyPreflightBlocks(stage: number): Promise<unknown[]>;
      loadPreflightCandidates(stage: number, candidateIds?: string[]): Promise<unknown[]>;
    };
    vi.spyOn(internals, "applyRepeatedFamilyPreflightBlocks").mockResolvedValue([]);
    vi.spyOn(internals, "loadPreflightCandidates").mockResolvedValue([{
      id: "candidate-raced",
      domain: "site.example",
      url: "https://site.example/register",
      analysis: {},
      updatedAt: new Date("2026-07-22T12:00:00.000Z"),
      status: "added",
      siteId: "site-raced",
      site: {
        status: "broken",
        updatedAt: new Date("2026-07-22T12:00:00.000Z"),
        disabledUntil: new Date("2026-07-23T12:00:00.000Z"),
        requiresCaptcha: false
      },
      scenario: { schema: { kind: "playwright_steps", steps: [] } }
    }]);

    await expect(service.preflight({
      stage: 2,
      candidateIds: ["candidate-raced"],
      limit: 1,
      force: true
    })).rejects.toThrow("updated_during_preflight");

    expect(updateMany).toHaveBeenCalledOnce();
    expect(siteUpdateMany).not.toHaveBeenCalled();
  });

  it("rolls back preflight persistence when the site cooldown claim changed concurrently", async () => {
    const candidateUpdateMany = vi.fn(async () => ({ count: 1 }));
    const siteUpdateMany = vi.fn(async () => ({ count: 0 }));
    const prisma = {
      siteIntakeCandidate: { updateMany: candidateUpdateMany },
      site: { updateMany: siteUpdateMany },
      proxyEndpoint: { findMany: vi.fn() },
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma))
    };
    const service = new SiteLearningService(prisma as never);
    const internals = service as unknown as {
      applyRepeatedFamilyPreflightBlocks(stage: number): Promise<unknown[]>;
      loadPreflightCandidates(stage: number, candidateIds?: string[]): Promise<unknown[]>;
    };
    vi.spyOn(internals, "applyRepeatedFamilyPreflightBlocks").mockResolvedValue([]);
    vi.spyOn(internals, "loadPreflightCandidates").mockResolvedValue([{
      id: "candidate-site-raced",
      domain: "site.example",
      url: "https://site.example/register",
      analysis: {},
      updatedAt: new Date("2026-07-22T12:00:00.000Z"),
      status: "added",
      siteId: "site-raced",
      site: {
        status: "broken",
        updatedAt: new Date("2026-07-22T11:59:00.000Z"),
        disabledUntil: new Date("2026-07-23T12:00:00.000Z"),
        requiresCaptcha: false
      },
      scenario: { schema: { kind: "playwright_steps", steps: [] } }
    }]);

    await expect(service.preflight({
      stage: 2,
      candidateIds: ["candidate-site-raced"],
      limit: 1,
      force: true
    })).rejects.toThrow("site_updated_during_preflight");

    expect(siteUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: "site-raced",
        status: "broken",
        updatedAt: new Date("2026-07-22T11:59:00.000Z")
      }
    }));
  });
});
