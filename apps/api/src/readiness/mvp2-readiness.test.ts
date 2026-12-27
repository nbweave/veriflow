import { describe, expect, it } from "vitest";
import { getMvp2Readiness } from "./mvp2-readiness";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";

describe("MVP2 readiness", () => {
  const now = new Date("2026-06-22T12:00:00.000Z");
  const safeSchema = { kind: "playwright_steps", steps: [{ action: "goto", url: "{{siteUrl}}" }, { action: "assertPageContains", value: "{{anchor}}" }] };

  it("reports runnable sites, smoke candidates and active smoke blockers", async () => {
    const prisma = {
      site: {
        findMany: async () => [
          site("ready.example", "active", true, [
            { version: 1, status: "active", schema: safeSchema, lastSmokeStatus: "succeeded", lastSmokeAt: now, lastSmokeMessage: "passed" }
          ]),
          site("active-with-old-failed-candidate.example", "active", true, [
            { version: 2, status: "candidate", schema: safeSchema, lastSmokeStatus: "failed", lastSmokeAt: now, lastSmokeMessage: "old draft failed" },
            { version: 1, status: "active", schema: safeSchema, lastSmokeStatus: "succeeded", lastSmokeAt: now, lastSmokeMessage: "passed" }
          ]),
          site("needs-smoke.example", "manual_review", true, [
            { version: 2, status: "candidate", schema: safeSchema, lastSmokeStatus: "failed", lastSmokeAt: now, lastSmokeMessage: "fix selectors" }
          ]),
          site("queued.example", "manual_review", true, [
            { version: 1, status: "candidate", schema: safeSchema, lastSmokeStatus: "queued", lastSmokeAt: now, lastSmokeMessage: "queued" }
          ]),
          site("bad-active.example", "active", true, [
            { version: 1, status: "active", schema: safeSchema, lastSmokeStatus: null, lastSmokeAt: null, lastSmokeMessage: null }
          ])
        ]
      },
      job: {
        groupBy: async () => [{ status: "queued", _count: { _all: 2 } }],
        findMany: async (args: { where?: { status?: string } }) => {
          if (args.where?.status === "retrying") {
            return [
              {
                id: "retry-1",
                projectId: "project-1",
                siteId: "site-1",
                attempt: 1,
                maxAttempts: 3,
                updatedAt: new Date("2026-06-22T11:59:00.000Z"),
                finalReason: "timeout"
              }
            ];
          }
          return [];
        }
      },
      siteMetrics: {
        findMany: async () => [{ totalRuns: 4, successfulRuns: 3, failedRuns: 1, averageDurationMs: 12_000 }]
      },
      errorRecord: {
        findMany: async () => [
          {
            id: "err-1",
            siteId: "site-1",
            jobId: "job-1",
            stage: "playwright_steps:2:click",
            type: "validation",
            screenshotPath: null,
            tracePath: "/artifacts/job-1/trace.zip",
            logPath: "/artifacts/job-1/worker.log",
            context: {},
            createdAt: now
          }
        ]
      },
      emailAccount: {
        count: async () => 1,
        findMany: async () => []
      },
      proxyEndpoint: {
        count: async () => 1
      }
    };

    const result = await getMvp2Readiness(prisma as never, { target: 3, now, retryDelayMs: 10_000, retryStaleBufferMs: 10_000 });

    expect(result.counts.runnableSites).toBe(2);
    expect(result.counts.smokeCandidateSites).toBe(1);
    expect(result.counts.failedSmokeCandidateSites).toBe(1);
    expect(result.firstSmokeCandidateDomains).toEqual(["bad-active.example"]);
    expect(result.firstFailedSmokeCandidateDomains).toEqual(["needs-smoke.example"]);
    expect(result.issues.map((issue) => issue.code)).toContain("mvp2_pool_too_small");
    expect(result.issues.map((issue) => issue.code)).toContain("active_site_without_passed_smoke");
    expect(result.issues.map((issue) => issue.code)).toContain("failed_smoke_candidates_present");
    expect(result.issues.map((issue) => issue.code)).toContain("missing_error_artifacts");
    expect(result.issues.map((issue) => issue.code)).toContain("stale_retrying_jobs");
    expect(result.counts.errorsMissingArtifacts).toBe(1);
    expect(result.counts.staleRetryingJobs).toBe(1);
    expect(result.runtime.successRate).toBe(75);
  });

  it("blocks MVP2 when smoke candidates need missing email or proxy resources", async () => {
    let proxyCountWhere: unknown;
    const prisma = {
      site: {
        findMany: async () => [
          site(
            "email-proxy.example",
            "manual_review",
            true,
            [{ version: 1, status: "candidate", schema: safeSchema, lastSmokeStatus: null, lastSmokeAt: null, lastSmokeMessage: null }],
            { requiresEmail: true, requiresProxy: true }
          )
        ]
      },
      job: {
        groupBy: async () => [],
        findMany: async () => []
      },
      siteMetrics: {
        findMany: async () => []
      },
      errorRecord: {
        findMany: async () => []
      },
      emailAccount: {
        count: async () => 0,
        findMany: async () => []
      },
      proxyEndpoint: {
        count: async (args: { where: unknown }) => {
          proxyCountWhere = args.where;
          return 0;
        }
      }
    };

    const result = await getMvp2Readiness(prisma as never, { target: 1, now });

    expect(result.counts.smokeCandidatesRequiringEmail).toBe(1);
    expect(result.counts.smokeCandidatesRequiringProxy).toBe(1);
    expect(result.counts.availableEmailAccounts).toBe(0);
    expect(result.counts.activeProxyEndpoints).toBe(0);
    expect(proxyCountWhere).toEqual(PLACEMENT_PROXY_AVAILABILITY_WHERE);
    expect(result.issues.map((issue) => issue.code)).toContain("email_pool_empty_for_mvp2");
    expect(result.issues.map((issue) => issue.code)).toContain("proxy_pool_empty_for_mvp2");
  });

  it("blocks on runtime readiness even when email inventory has a secretRef", async () => {
    const prisma = {
      site: {
        findMany: async () => [
          site(
            "email-runtime.example",
            "manual_review",
            true,
            [{ version: 1, status: "candidate", schema: safeSchema, lastSmokeStatus: null, lastSmokeAt: null, lastSmokeMessage: null }],
            { requiresEmail: true }
          )
        ]
      },
      job: { groupBy: async () => [], findMany: async () => [] },
      siteMetrics: { findMany: async () => [] },
      errorRecord: { findMany: async () => [] },
      emailAccount: {
        count: async () => 1,
        findMany: async () => [{
          email: "operator@outlook.com",
          provider: "outlook.com",
          secretRef: "dangling-secret"
        }]
      },
      proxyEndpoint: { count: async () => 1 }
    };

    const result = await getMvp2Readiness(prisma as never, {
      target: 1,
      now,
      emailRuntimeReadiness: {
        readEmailSecret: async () => null
      }
    });

    expect(result.counts.availableEmailAccountsWithSecretRef).toBe(1);
    expect(result.counts.runtimeReadyAvailableEmailAccounts).toBe(0);
    expect(result.issues.map((issue) => issue.code)).toContain("email_pool_empty_for_mvp2");
    expect(JSON.stringify(result)).not.toContain("dangling-secret");
    expect(JSON.stringify(result)).not.toContain("operator@outlook.com");
  });

  it("does not block when an available mailbox passes the shared runtime contract", async () => {
    const prisma = {
      site: {
        findMany: async () => [
          site(
            "email-runtime-ready.example",
            "manual_review",
            true,
            [{ version: 1, status: "candidate", schema: safeSchema, lastSmokeStatus: null, lastSmokeAt: null, lastSmokeMessage: null }],
            { requiresEmail: true }
          )
        ]
      },
      job: { groupBy: async () => [], findMany: async () => [] },
      siteMetrics: { findMany: async () => [] },
      errorRecord: { findMany: async () => [] },
      emailAccount: {
        count: async () => 1,
        findMany: async () => [{
          email: "operator@outlook.com",
          provider: null,
          secretRef: "email-secret"
        }]
      },
      proxyEndpoint: { count: async () => 1 }
    };

    const result = await getMvp2Readiness(prisma as never, {
      target: 1,
      now,
      emailRuntimeReadiness: {
        readEmailSecret: async () => ({ password: "mailbox-password" })
      }
    });

    expect(result.counts.runtimeReadyAvailableEmailAccounts).toBe(1);
    expect(result.issues.map((issue) => issue.code)).not.toContain("email_pool_empty_for_mvp2");
  });

  it("publishes bounded-scan metadata and warns when runtime-ready count is a lower bound", async () => {
    const prisma = {
      site: {
        findMany: async () => [
          site(
            "email-runtime-bounded.example",
            "manual_review",
            true,
            [{ version: 1, status: "candidate", schema: safeSchema, lastSmokeStatus: null, lastSmokeAt: null, lastSmokeMessage: null }],
            { requiresEmail: true }
          )
        ]
      },
      job: { groupBy: async () => [], findMany: async () => [] },
      siteMetrics: { findMany: async () => [] },
      errorRecord: { findMany: async () => [] },
      emailAccount: {
        count: async () => 3,
        findMany: async () => [
          { email: "one@outlook.com", provider: null, secretRef: "secret-1" },
          { email: "two@outlook.com", provider: null, secretRef: "secret-2" },
          { email: "three@outlook.com", provider: null, secretRef: "secret-3" }
        ]
      },
      proxyEndpoint: { count: async () => 1 }
    };

    const result = await getMvp2Readiness(prisma as never, {
      target: 1,
      now,
      emailRuntimeReadiness: {
        scanLimit: 2,
        concurrency: 1,
        readEmailSecret: async () => ({ password: "mailbox-password" })
      }
    });

    expect(result.counts).toMatchObject({
      availableEmailAccountsWithSecretRef: 3,
      runtimeReadyAvailableEmailAccounts: 2,
      emailRuntimeReadinessScanned: 2,
      emailRuntimeReadinessScanLimit: 2,
      emailRuntimeReadinessScanTruncated: true
    });
    expect(result.issues.map((issue) => issue.code)).toContain("email_runtime_readiness_scan_truncated");
    expect(result.issues.map((issue) => issue.code)).not.toContain("email_pool_empty_for_mvp2");
  });

  it("reports when the pool is too small and no smoke candidates are available", async () => {
    const prisma = {
      site: {
        findMany: async () => [
          site("ready.example", "active", true, [
            { version: 1, status: "active", schema: safeSchema, lastSmokeStatus: "succeeded", lastSmokeAt: now, lastSmokeMessage: "passed" }
          ]),
          site("needs-permission.example", "candidate", false, []),
          site("allowed-no-scenario.example", "manual_review", true, [])
        ]
      },
      job: {
        groupBy: async () => [],
        findMany: async () => []
      },
      siteMetrics: {
        findMany: async () => []
      },
      errorRecord: {
        findMany: async () => []
      },
      emailAccount: {
        count: async () => 1,
        findMany: async () => []
      },
      proxyEndpoint: {
        count: async () => 1
      }
    };

    const result = await getMvp2Readiness(prisma as never, { target: 2, now });

    expect(result.counts.smokeCandidateSites).toBe(0);
    expect(result.counts.playwrightInventorySites).toBe(3);
    expect(result.counts.playwrightSitesWithScenarios).toBe(1);
    expect(result.counts.automationBlockedPlaywrightSites).toBe(1);
    expect(result.counts.automationAllowedWithoutScenario).toBe(1);
    expect(result.issues.map((issue) => issue.code)).toContain("mvp2_no_smoke_candidates");
  });

  it("excludes active and smoke-candidate sites without explicit mutation permission", async () => {
    const prisma = {
      site: {
        findMany: async () => [
          site(
            "unpermitted-active.example",
            "active",
            true,
            [{ version: 1, status: "active", schema: safeSchema, lastSmokeStatus: "succeeded", lastSmokeAt: now, lastSmokeMessage: "passed" }],
            { permissionSource: "Linkbuilding workbook: no-LegacyTemplate Playwright smoke candidate." }
          ),
          site(
            "unpermitted-smoke.example",
            "manual_review",
            true,
            [{ version: 1, status: "candidate", schema: safeSchema, lastSmokeStatus: null, lastSmokeAt: null, lastSmokeMessage: null }],
            { permissionSource: "User-approved controlled public pilot." }
          )
        ]
      },
      job: { groupBy: async () => [], findMany: async () => [] },
      siteMetrics: { findMany: async () => [] },
      errorRecord: { findMany: async () => [] },
      emailAccount: { count: async () => 1, findMany: async () => [] },
      proxyEndpoint: { count: async () => 1 }
    };

    const result = await getMvp2Readiness(prisma as never, { target: 1, now });

    expect(result.counts.automationSites).toBe(0);
    expect(result.counts.activeAutomationWithoutPermission).toBe(1);
    expect(result.counts.runnableSites).toBe(0);
    expect(result.counts.smokeCandidateSites).toBe(0);
    expect(result.issues.map((issue) => issue.code)).toContain("active_automation_permission_missing");
  });

  it("does not count scalar strict labels without an exact source placement chain", async () => {
    const prisma = {
      site: {
        findMany: async () => [
          site(
            "stale-label.example",
            "active",
            true,
            [{ version: 1, status: "active", schema: safeSchema, lastSmokeStatus: "succeeded", lastSmokeAt: now, lastSmokeMessage: "passed" }],
            { coherentEvidence: false }
          )
        ]
      },
      job: { groupBy: async () => [], findMany: async () => [] },
      siteMetrics: { findMany: async () => [] },
      errorRecord: { findMany: async () => [] },
      emailAccount: { count: async () => 1, findMany: async () => [] },
      proxyEndpoint: { count: async () => 1 }
    };

    const result = await getMvp2Readiness(prisma as never, { target: 1, now });

    expect(result.counts.runnableSites).toBe(0);
  });

  it("counts a durably persisted-only site as runnable only when the policy allows a fallback", async () => {
    const scenarioId = "scenario-persisted.example-1";
    const jobId = "evidence-persisted.example";
    const persistedSite = {
      id: "persisted.example",
      domain: "persisted.example",
      status: "active",
      automationAllowed: true,
      permissionSource: "written-permission: readiness test fixture",
      publicLinkClass: null,
      publicLinkReason: null,
      publicLinkVerifiedAt: null,
      publicLinkSourceJobId: null,
      publicLinkSourceJob: null,
      disabledUntil: null,
      executorType: "playwright",
      requiresEmail: false,
      requiresProxy: false,
      scenarios: [
        {
          id: scenarioId,
          version: 1,
          status: "active",
          schema: safeSchema,
          lastSmokeStatus: "succeeded",
          lastSmokeJobId: jobId,
          lastSmokeAt: now,
          lastSmokeMessage: "passed"
        }
      ],
      placements: [
        {
          id: "placement-persisted.example",
          jobId,
          siteId: "persisted.example",
          status: "succeeded",
          publicLinkClass: null,
          placedUrl: "https://persisted.example/profile",
          job: { id: jobId, siteId: "persisted.example", status: "succeeded", selectionReason: `active_scenario:${scenarioId}` }
        }
      ],
      metrics: { totalRuns: 1 }
    };
    const prisma = {
      site: { findMany: async () => [persistedSite] },
      job: { groupBy: async () => [], findMany: async () => [] },
      siteMetrics: { findMany: async () => [] },
      errorRecord: { findMany: async () => [] },
      emailAccount: { count: async () => 1, findMany: async () => [] },
      proxyEndpoint: { count: async () => 1 }
    };

    const original = process.env.PLACEMENT_SUCCESS_POLICY;
    try {
      process.env.PLACEMENT_SUCCESS_POLICY = "strict_public";
      const strictResult = await getMvp2Readiness(prisma as never, { target: 1, now });
      expect(strictResult.counts.runnableSites).toBe(0);

      process.env.PLACEMENT_SUCCESS_POLICY = "persisted";
      const relaxedResult = await getMvp2Readiness(prisma as never, { target: 1, now });
      expect(relaxedResult.counts.runnableSites).toBe(1);
    } finally {
      process.env.PLACEMENT_SUCCESS_POLICY = original;
    }
  });
});

function site(
  domain: string,
  status: string,
  automationAllowed: boolean,
  scenarios: Array<{
    version: number;
    status: string;
    schema: unknown;
    lastSmokeStatus: string | null;
    lastSmokeAt: Date | null;
    lastSmokeMessage: string | null;
  }>,
  options: {
    requiresEmail?: boolean;
    requiresProxy?: boolean;
    permissionSource?: string;
    coherentEvidence?: boolean;
  } = {}
) {
  const sourceJobId = `evidence-${domain}`;
  const normalizedScenarios = scenarios.map((scenario) => ({
    ...scenario,
    id: `scenario-${domain}-${scenario.version}`,
    lastSmokeJobId: scenario.lastSmokeStatus === "succeeded" ? sourceJobId : null
  }));
  const passedScenario = normalizedScenarios.find(
    (scenario) => scenario.status === "active" && scenario.lastSmokeStatus === "succeeded"
  );
  const coherentEvidence = status === "active" && passedScenario && options.coherentEvidence !== false;
  const verifiedAt = passedScenario?.lastSmokeAt ?? new Date("2026-06-22T12:00:00.000Z");
  return {
    id: domain,
    domain,
    status,
    automationAllowed,
    permissionSource: options.permissionSource ?? "written-permission: readiness test fixture",
    publicLinkClass: status === "active" ? "strict_dofollow" : null,
    publicLinkReason: coherentEvidence ? "verified" : null,
    publicLinkVerifiedAt: coherentEvidence ? verifiedAt : null,
    publicLinkSourceJobId: coherentEvidence ? sourceJobId : null,
    publicLinkSourceJob: coherentEvidence
      ? {
          id: sourceJobId,
          siteId: domain,
          status: "succeeded",
          selectionReason: `active_scenario:${passedScenario.id}`,
          placement: {
            jobId: sourceJobId,
            siteId: domain,
            status: "succeeded",
            placedUrl: `https://${domain}/public/evidence`,
            publicLinkClass: "strict_dofollow",
            publicLinkReason: "verified",
            publicLinkVerifiedAt: verifiedAt
          }
        }
      : null,
    disabledUntil: null,
    executorType: "playwright",
    requiresEmail: options.requiresEmail ?? false,
    requiresProxy: options.requiresProxy ?? false,
    scenarios: normalizedScenarios,
    metrics: { totalRuns: 1 }
  };
}
