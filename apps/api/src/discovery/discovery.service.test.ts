import { DiscoveryCandidateStatus, DiscoveryExclusionScope, DiscoveryRunStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { DiscoveryService, normalizePublicDiscoveryExclusionDomain } from "./discovery.service";

function createService(prisma: unknown = {}, config: unknown = {}) {
  return new DiscoveryService(prisma as never, {} as never, config as never, {} as never, {} as never);
}

describe("discovery service helpers", () => {
  it("locks a project before reading its current target and creating a linked run", async () => {
    const order: string[] = [];
    const tx = {
      $executeRaw: vi.fn(async () => { order.push("lock"); return 1; }),
      project: {
        findUnique: vi.fn(async () => {
          order.push("project");
          return {
            id: "project-1",
            number: "PROJECT-1",
            targetUrl: "https://stale.example/",
            targetLinks: [{ url: "https://current.example/", anchor: "Current", description: "Current copy" }],
          };
        }),
      },
      discoveryRun: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          order.push("run");
          return { id: "run-1", status: DiscoveryRunStatus.draft, ...data };
        }),
      },
    };
    const prisma = { $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)) };
    const service = createService(prisma);

    const result = await service.createRun({ projectId: "project-1", topics: ["placement"] }, "operator-1");

    expect(order).toEqual(["lock", "project", "run"]);
    expect(tx.project.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: { targetLinks: { orderBy: [{ position: "asc" }, { id: "asc" }], take: 1 } },
    }));
    expect(tx.discoveryRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        projectId: "project-1",
        targetUrl: "https://current.example/",
        anchor: "Current",
        description: "Current copy",
      }),
    }));
    expect(result).toMatchObject({ id: "run-1", capabilities: { canStart: true } });
  });

  it("never auto-intakes CAPTCHA or anti-bot manual-review candidates", async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: "technical-1" }]);
    const service = createService({ discoveryCandidate: { findMany } });
    const acceptCandidate = vi.spyOn(service, "acceptCandidate").mockResolvedValue({} as never);

    await (service as unknown as { autoIntakeTechnicalPasses: (runId: string) => Promise<void> })
      .autoIntakeTechnicalPasses("run-1");

    expect(findMany).toHaveBeenCalledWith({
      where: {
        runId: "run-1",
        status: "technical_passed"
      },
      orderBy: [{ domain: "asc" }, { id: "asc" }],
      take: 500,
      select: { id: true }
    });
    expect(acceptCandidate).toHaveBeenCalledWith("technical-1", undefined);
  });

  it("checks global and matching project exclusions for project-linked runs", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const service = createService({
      discoveryExclusion: { findFirst }
    });

    await (service as unknown as { findActiveExclusion: (domain: string, url: string, projectId?: string | null) => Promise<unknown> }).findActiveExclusion(
      "example.com",
      "https://example.com/thread",
      "project-1"
    );

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        AND: [
          {
            OR: [{ scope: DiscoveryExclusionScope.global }, { scope: DiscoveryExclusionScope.project, projectId: "project-1" }]
          },
          { OR: [{ domain: "example.com" }, { url: "https://example.com/thread" }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] }
        ]
      }
    });
  });

  it("falls back to global exclusions for global runs", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const service = createService({
      discoveryExclusion: { findFirst }
    });

    await (service as unknown as { findActiveExclusion: (domain: string, url: string, projectId?: string | null) => Promise<unknown> }).findActiveExclusion(
      "example.com",
      "https://example.com/thread",
      null
    );

    expect(findFirst).toHaveBeenCalledWith({
      where: {
        AND: [
          { scope: DiscoveryExclusionScope.global },
          { OR: [{ domain: "example.com" }, { url: "https://example.com/thread" }] },
          { OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] }
        ]
      }
    });
  });

  it("exports the linked intake candidate id in CSV", async () => {
    const service = createService();
    vi.spyOn(service, "listCandidates").mockResolvedValue([
      {
        url: "https://example.com/thread?utm_source=x",
        normalizedUrl: "https://example.com/thread",
        domain: "example.com",
        source: "manual",
        status: "intake_created",
        stage: "intake",
        engine: "Discourse",
        rejectionReason: null,
        httpStatus: 200,
        ahrefsMetrics: {
          domainRating: 42,
          urlRating: 12,
          organicTraffic: 1200,
          refDomains: 35,
          backlinks: 420,
          topCountry: "US"
        },
        siteIntakeCandidateId: "intake-1",
        title: "Thread"
      } as never
    ]);

    const csv = await service.exportCsv("run-1");

    expect(csv.split("\n")[0]).toContain("siteIntakeCandidateId");
    expect(csv).toContain('"intake-1"');
  });

  it("preserves collection source statistics when later stages rebuild run stats", async () => {
    const service = createService({
      discoveryCandidate: {
        findMany: vi.fn().mockResolvedValue([
          { status: "technical_passed", source: "serper", rejectionReason: null },
          { status: "duplicate", source: "serper", rejectionReason: "duplicate_existing_site" }
        ])
      },
      discoveryRun: {
        findUnique: vi.fn().mockResolvedValue({
          stats: {
            sources: [{ source: "serper", collected: 48, errors: [] }],
            ahrefs: { checked: 1, apiUnitsUsed: 50 }
          }
        })
      }
    });

    const stats = await (
      service as unknown as {
        rebuildRunStats: (runId: string) => Promise<Record<string, unknown>>;
      }
    ).rebuildRunStats("run-1");

    expect(stats.sources).toEqual([{ source: "serper", collected: 48, errors: [] }]);
    expect(stats.ahrefs).toEqual({ checked: 1, apiUnitsUsed: 50 });
    expect(stats.bySource).toEqual({ serper: 2 });
    expect(stats.byReason).toEqual({ duplicate_existing_site: 1 });
  });

  it("records exact Ahrefs usage fields returned by the free usage endpoint", async () => {
    const service = createService();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          limits_and_usage: {
            units_limit_api_key: 200000,
            units_usage_api_key: 1250,
            usage_reset_date: "2026-08-01"
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const usage = await (
      service as unknown as {
        fetchAhrefsUsage: (apiKey: string) => Promise<Record<string, unknown> | undefined>;
      }
    ).fetchAhrefsUsage("test-key");

    expect(usage).toEqual({ unitsLimitApiKey: 200000, unitsUsageApiKey: 1250, usageResetDate: "2026-08-01" });
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers;
    expect(headers.get("authorization")).toBe("Bearer test-key");
    vi.unstubAllGlobals();
  });

  it("aborts Ahrefs response parsing after response headers have arrived", async () => {
    const service = createService();
    const controller = new AbortController();
    const fetchMock = vi.fn((_url: string, options?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(streamController) {
          options?.signal?.addEventListener("abort", () => {
            const error = new Error("provider_aborted");
            error.name = "AbortError";
            streamController.error(error);
          }, { once: true });
        }
      });
      return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = (service as unknown as {
      fetchAhrefsUsage: (apiKey: string, signal: AbortSignal) => Promise<Record<string, unknown> | undefined>;
    }).fetchAhrefsUsage("test-key", controller.signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    vi.unstubAllGlobals();
  });

  it("aborts the active in-process run after cancellation is committed", async () => {
    const update = vi.fn().mockResolvedValue({ id: "run-1", status: "cancelled" });
    const transaction = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      discoveryRun: {
        findUnique: vi.fn().mockResolvedValue({ id: "run-1", status: "running" }),
        update
      }
    };
    const service = createService({
      $transaction: vi.fn((callback) => callback(transaction))
    });
    const cancellation = (service as unknown as {
      beginRunCancellation: (runId: string) => { signal: AbortSignal; dispose: () => void };
    }).beginRunCancellation("run-1");
    vi.spyOn(service, "getRun").mockResolvedValue({ id: "run-1", status: "cancelled" } as never);

    await service.cancelRun("run-1");

    expect(update).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: { status: "cancelled", completedAt: expect.any(Date) }
    });
    expect(cancellation.signal.aborted).toBe(true);
    cancellation.dispose();
  });

  it("returns stable UI capabilities and candidate counters with a run", async () => {
    const service = createService({
      discoveryRun: {
        findUnique: vi.fn().mockResolvedValue({
          id: "run-1",
          status: DiscoveryRunStatus.completed,
          candidates: [
            { status: "technical_rejected", rejectionReason: "fetch_failed" },
            { status: "technical_rejected", rejectionReason: "manual_reject" },
            { status: "technical_passed", rejectionReason: null },
            { status: "ahrefs_checked", rejectionReason: null }
          ]
        })
      }
    });

    const run = await service.getRun("run-1");

    expect(run.capabilities).toEqual({
      canStart: false,
      canRepeat: true,
      canCancel: false,
      retryableCount: 1,
      ahrefsEligibleCount: 2,
      exportableCount: 4
    });
  });

  it("clones terminal run configuration into a fresh repeat draft", async () => {
    const create = vi.fn().mockResolvedValue({ id: "run-2", status: DiscoveryRunStatus.draft });
    const service = createService({
      discoveryRun: {
        findUnique: vi.fn().mockResolvedValue({
          id: "run-1",
          name: "Discovery CRM",
          status: DiscoveryRunStatus.completed,
          topics: ["crm"],
          language: "en",
          region: "US",
          targetUrl: "https://target.example/",
          anchor: "CRM",
          description: "desc",
          projectId: "project-1",
          sources: ["serper"],
          manualUrls: [],
          generatedQueries: ["crm forum"],
          filters: { seo: { minDomainRating: 20 } },
          limits: { maxUrls: 25, ahrefsLimit: 0 },
          dryRun: true,
          respectRobots: true,
          createdBy: "user-old"
        }),
        create
      }
    });

    const repeated = await service.repeatRun("run-1", "user-new");

    expect(repeated).toMatchObject({
      id: "run-2",
      status: DiscoveryRunStatus.draft,
      capabilities: { canStart: true, canRepeat: false, canCancel: false }
    });
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "Discovery CRM (repeat)",
        status: DiscoveryRunStatus.draft,
        topics: ["crm"],
        generatedQueries: ["crm forum"],
        createdBy: "user-new",
        stats: expect.objectContaining({ repeatedFromRunId: "run-1" })
      })
    });
  });

  it("persists rebuilt run stats after a manual rejection", async () => {
    const runUpdate = vi.fn().mockResolvedValue({});
    const discoveryCandidate = {
      findUnique: vi.fn().mockResolvedValue({
        id: "candidate-1",
        runId: "run-1",
        run: { status: DiscoveryRunStatus.completed }
      }),
      update: vi.fn().mockResolvedValue({ id: "candidate-1", runId: "run-1", status: "rejected" }),
      findMany: vi.fn().mockResolvedValue([
        { status: "rejected", source: "manual", rejectionReason: "not relevant" }
      ])
    };
    const discoveryRun = {
      findUnique: vi.fn().mockResolvedValue({ stats: { sources: [] } }),
      update: runUpdate
    };
    const transaction = { $executeRaw: vi.fn().mockResolvedValue(1), discoveryCandidate, discoveryRun };
    const service = createService({
      discoveryCandidate,
      discoveryRun,
      $transaction: vi.fn((callback) => callback(transaction))
    });

    await service.rejectCandidate("candidate-1", { reason: "not relevant" });

    expect(runUpdate).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: {
        stats: expect.objectContaining({
          totalCandidates: 1,
          byStatus: { rejected: 1 },
          byReason: { "not relevant": 1 }
        })
      }
    });
  });

  it("serializes concurrent persisted stats snapshots per run", async () => {
    let candidates = [
      { status: "rejected", source: "manual", rejectionReason: "first" }
    ];
    let persistedStats: Record<string, unknown> = {};
    let readCount = 0;
    let releaseFirstRead!: () => void;
    const firstReadReleased = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    let markFirstReadStarted!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => { markFirstReadStarted = resolve; });
    const transaction = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      discoveryCandidate: {
        findMany: vi.fn(async () => {
          const snapshot = candidates.map((candidate) => ({ ...candidate }));
          readCount += 1;
          if (readCount === 1) {
            markFirstReadStarted();
            await firstReadReleased;
          }
          return snapshot;
        })
      },
      discoveryRun: {
        findUnique: vi.fn(async () => ({ stats: persistedStats })),
        update: vi.fn(async ({ data }: { data: { stats: Record<string, unknown> } }) => {
          persistedStats = data.stats;
          return {};
        })
      }
    };
    let transactionTail = Promise.resolve();
    const transactionMock = vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => {
      const previous = transactionTail;
      let release!: () => void;
      transactionTail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await callback(transaction);
      } finally {
        release();
      }
    });
    const service = createService({ $transaction: transactionMock });
    const persist = (service as unknown as { persistRunStats: (runId: string) => Promise<void> }).persistRunStats.bind(service);

    const first = persist("run-1");
    await firstReadStarted;
    candidates = [
      ...candidates,
      { status: "excluded", source: "serper", rejectionReason: "second" }
    ];
    const second = persist("run-1");
    releaseFirstRead();
    await Promise.all([first, second]);

    expect(transaction.$executeRaw).toHaveBeenCalledTimes(2);
    expect(persistedStats).toMatchObject({
      totalCandidates: 2,
      byStatus: { rejected: 1, excluded: 1 },
      byReason: { first: 1, second: 1 }
    });
  });

  it("refreshes persisted stats after accept-gating, exclusion, and recheck mutations", async () => {
    const candidateUpdate = vi.fn().mockResolvedValue({ id: "candidate-1", runId: "run-1" });
    const service = createService({
      discoveryCandidate: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({
            id: "candidate-1",
            runId: "run-1",
            status: "technical_passed",
            normalizedUrl: "https://example.com/articles/1",
            run: { filters: { purpose: "public_registration_expansion" } }
          })
          .mockResolvedValueOnce({
            id: "candidate-1",
            runId: "run-1",
            domain: "example.com",
            normalizedUrl: "https://example.com/articles/1",
            run: { status: DiscoveryRunStatus.completed }
          })
          .mockResolvedValueOnce({
            id: "candidate-1",
            runId: "run-1",
            run: { limits: {}, respectRobots: true }
          }),
        update: candidateUpdate
      },
      discoveryExclusion: {
        create: vi.fn().mockResolvedValue({ id: "exclusion-1", reason: "blocked" })
      }
    });
    const persistRunStats = vi.fn().mockResolvedValue(undefined);
    const recheckCandidateInternal = vi.fn().mockResolvedValue({ id: "candidate-1", runId: "run-1" });
    Object.assign(service as object, { persistRunStats, recheckCandidateInternal });

    await service.acceptCandidate("candidate-1");
    await service.excludeCandidate("candidate-1", { reason: "blocked" });
    await service.recheckCandidate("candidate-1");

    expect(persistRunStats).toHaveBeenCalledTimes(3);
    expect(persistRunStats).toHaveBeenNthCalledWith(1, "run-1");
    expect(persistRunStats).toHaveBeenNthCalledWith(2, "run-1");
    expect(persistRunStats).toHaveBeenNthCalledWith(3, "run-1");
  });

  it.each([DiscoveryRunStatus.queued, DiscoveryRunStatus.running])(
    "rejects every manual candidate mutation while the run is %s",
    async (status) => {
      const candidateUpdate = vi.fn();
      const exclusionCreate = vi.fn();
      const createSiteCandidateBatch = vi.fn();
      const service = new DiscoveryService(
        {
          discoveryCandidate: {
            findUnique: vi.fn().mockResolvedValue({
              id: "candidate-1",
              runId: "run-1",
              status: DiscoveryCandidateStatus.technical_passed,
              domain: "example.com",
              normalizedUrl: "https://example.com/register",
              run: { status, filters: {}, limits: {}, respectRobots: true }
            }),
            update: candidateUpdate
          },
          discoveryExclusion: { create: exclusionCreate }
        } as never,
        { createSiteCandidateBatch } as never,
        {} as never,
        {} as never,
        {} as never
      );
      const recheckCandidateInternal = vi.fn();
      Object.assign(service as object, { recheckCandidateInternal });

      await expect(service.acceptCandidate("candidate-1")).rejects.toThrow("queued or running");
      await expect(service.rejectCandidate("candidate-1")).rejects.toThrow("queued or running");
      await expect(service.excludeCandidate("candidate-1")).rejects.toThrow("queued or running");
      await expect(service.recheckCandidate("candidate-1")).rejects.toThrow("queued or running");

      expect(candidateUpdate).not.toHaveBeenCalled();
      expect(exclusionCreate).not.toHaveBeenCalled();
      expect(createSiteCandidateBatch).not.toHaveBeenCalled();
      expect(recheckCandidateInternal).not.toHaveBeenCalled();
    }
  );

  it("observes cancellation committed by another API process", async () => {
    const service = createService({
      discoveryRun: {
        findUnique: vi.fn().mockResolvedValue({ status: "cancelled" })
      }
    });
    const cancellation = (service as unknown as {
      beginRunCancellation: (runId: string) => { signal: AbortSignal; dispose: () => void };
    }).beginRunCancellation("run-remote");

    await vi.waitFor(() => expect(cancellation.signal.aborted).toBe(true));

    cancellation.dispose();
  });

  it("does not resurrect a run cancelled during the start transition", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const service = createService({
      discoveryRun: {
        findUnique: vi.fn().mockResolvedValue({
          id: "run-1",
          status: DiscoveryRunStatus.queued,
          limits: {},
          sources: [],
          manualUrls: [],
          generatedQueries: [],
          language: "en",
          region: null,
          respectRobots: true
        }),
        updateMany
      }
    });
    vi.spyOn(service, "getRun").mockResolvedValue({ id: "run-1", status: DiscoveryRunStatus.cancelled } as never);

    const result = await service.startRun("run-1");

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", status: DiscoveryRunStatus.queued }
    }));
    expect(result).toMatchObject({ status: DiscoveryRunStatus.cancelled });
  });

  it("stops automatic intake before its first side effect when the run is cancelled", async () => {
    const findMany = vi.fn();
    const service = createService({ discoveryCandidate: { findMany } });
    const acceptCandidate = vi.spyOn(service, "acceptCandidate");
    const controller = new AbortController();
    controller.abort();

    await expect((service as unknown as {
      autoIntakeTechnicalPasses: (runId: string, signal: AbortSignal) => Promise<void>;
    }).autoIntakeTechnicalPasses("run-1", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
      message: "discovery_run_cancelled"
    });

    expect(findMany).not.toHaveBeenCalled();
    expect(acceptCandidate).not.toHaveBeenCalled();
  });

  it("uses the isolated Ahrefs retry budget for both POST and usage requests", async () => {
    const config = {
      get: vi.fn((key: string, fallback?: string) => key === "DISCOVERY_AHREFS_RETRY_ATTEMPTS" ? "1" : fallback)
    };
    const service = createService({}, config);
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response("unavailable", { status: 503 })));
    vi.stubGlobal("fetch", fetchMock);

    await expect((service as unknown as {
      fetchAhrefsBatch: (input: { apiKey: string; urls: string[] }) => Promise<unknown>;
    }).fetchAhrefsBatch({ apiKey: "test-key", urls: ["https://example.com/"] })).rejects.toThrow("HTTP 503");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    await expect((service as unknown as {
      fetchAhrefsUsage: (apiKey: string) => Promise<unknown>;
    }).fetchAhrefsUsage("test-key")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("reports actual Ahrefs POST attempts instead of logical batch count", async () => {
    const service = createService({}, { get: vi.fn((_key: string, fallback?: string) => fallback) });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("retry", { status: 503, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ targets: [{ domain_rating: 42 }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await (service as unknown as {
      fetchAhrefsBatch: (input: { apiKey: string; urls: string[] }) => Promise<{ attempts: number; targets: unknown[] }>;
    }).fetchAhrefsBatch({ apiKey: "test-key", urls: ["https://example.com/"] });

    expect(result.attempts).toBe(2);
    expect(result.targets).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it("uses CAS so Ahrefs cannot overwrite a candidate that left pending_ahrefs", async () => {
    const updateMany = vi.fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const service = createService({
      discoveryRun: {
        findUnique: vi.fn().mockResolvedValue({
          id: "run-1",
          region: null,
          filters: {},
          dryRun: true
        })
      },
      discoveryCandidate: {
        findMany: vi.fn().mockResolvedValue([{
          id: "candidate-1",
          domain: "example.com",
          normalizedUrl: "https://example.com/register",
          status: DiscoveryCandidateStatus.technical_passed
        }]),
        updateMany
      }
    }, {
      get: vi.fn((key: string) => key === "AHREFS_API_KEY" ? "test-key" : undefined)
    });
    const metrics = {
      provider: "ahrefs" as const,
      url: "https://example.com/register",
      domainRating: 50,
      organicTraffic: 1_000,
      fetchedAt: new Date().toISOString()
    };
    Object.assign(service as object, {
      fetchAhrefsUsage: vi.fn().mockResolvedValue(undefined),
      getAhrefsMetricsForCandidates: vi.fn().mockResolvedValue({
        metricsByCandidateId: new Map([["candidate-1", metrics]]),
        apiRequests: 1,
        apiTargets: 1
      }),
      isRunCancelled: vi.fn().mockResolvedValue(false)
    });

    const summary = await (service as unknown as {
      runAhrefsForRunInternal: (runId: string, input: { limit: number }) => Promise<Record<string, number>>;
    }).runAhrefsForRunInternal("run-1", { limit: 1 });

    expect(updateMany).toHaveBeenNthCalledWith(1, expect.objectContaining({
      where: expect.objectContaining({
        id: { in: ["candidate-1"] },
        status: { in: expect.arrayContaining([
          DiscoveryCandidateStatus.technical_passed,
          DiscoveryCandidateStatus.pending_ahrefs,
          DiscoveryCandidateStatus.ahrefs_checked
        ]) }
      })
    }));
    expect(updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
      where: { id: "candidate-1", status: DiscoveryCandidateStatus.pending_ahrefs }
    }));
    expect(summary).toMatchObject({ checked: 0, accepted: 0, skipped: 1 });
  });

  it.each([
    "localhost",
    "127.0.0.1",
    "10.0.0.1",
    "forum.local",
    "example.com/path",
    "example.com:8080",
    "https://example.com",
    "*.example.com",
    "-invalid.example.com",
    "invalid..example.com",
    "com"
  ])("rejects unsafe or non-host exclusion domain %s", (domain) => {
    expect(() => normalizePublicDiscoveryExclusionDomain(domain)).toThrow();
  });

  it("normalizes a public exclusion host and rejects a mismatched URL host", async () => {
    expect(normalizePublicDiscoveryExclusionDomain("WWW.ПРИМЕР.РФ.")).toBe("xn--e1afmkfd.xn--p1ai");
    const create = vi.fn();
    const service = createService({ discoveryExclusion: { create } });

    await expect(service.createExclusion({
      domain: "example.com",
      url: "https://other.example.net/forum",
      reason: "blocked"
    })).rejects.toThrow("domain must match");
    expect(create).not.toHaveBeenCalled();
  });
});
