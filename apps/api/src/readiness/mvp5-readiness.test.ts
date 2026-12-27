import { describe, expect, it } from "vitest";
import { getMvp5Readiness, getRealExternalUsableSiteCount } from "./mvp5-readiness";

const now = new Date("2026-07-02T12:00:00.000Z");
const safeSchema = { kind: "playwright_steps", steps: [{ action: "goto", url: "{{siteUrl}}" }, { action: "assertPageContains", value: "{{anchor}}" }] };
const policy = {
  targetProjects: 20,
  targetLinksPerProject: 3,
  targetWorkerConcurrency: 20,
  workerConcurrency: 20,
  maxWaitingJobs: 60,
  maxActiveJobs: 20,
  projectBatchMaxProjects: 20,
  projectBatchWaveSize: 20
};

describe("MVP5 readiness", () => {
  it("blocks production readiness when harness sites hide a small real external pool", async () => {
    const prisma = prismaMock([
      runnableSite("real-1.example", "User-approved real external site"),
      runnableSite("mvp2-001.harness.example.test", "Owned internal MVP2 smoke harness"),
      runnableSite("mvp2-002.harness.example.test", "Owned internal MVP2 smoke harness")
    ]);

    const result = await getMvp5Readiness(prisma as never, { scalingPolicy: policy, now });

    expect(result.productionReady).toBe(false);
    expect(result.counts.realExternalRunnableSites).toBe(1);
    expect(result.counts.harnessRunnableSites).toBe(2);
    expect(result.issues.map((issue) => issue.code)).toContain("production_external_pool_too_small");
    expect(result.issues.map((issue) => issue.code)).toContain("harness_pool_excluded_from_production");
  });

  it("uses the canonical harness detector for demo and example.test hosts", async () => {
    const prisma = prismaMock([
      runnableSite("real-1.example", "User-approved real external site"),
      runnableSite("demo-vps-smoke.local", "internal smoke"),
      runnableSite("preview.harness.example.test", "internal smoke")
    ]);

    const result = await getMvp5Readiness(prisma as never, { scalingPolicy: policy, now });

    expect(result.counts.realExternalRunnableSites).toBe(1);
    expect(result.counts.harnessRunnableSites).toBe(2);
  });

  it("passes when the real external pool and scaling policy meet the target", async () => {
    const prisma = prismaMock([
      runnableSite("real-1.example", "User-approved real external site"),
      runnableSite("real-2.example", "User-approved real external site"),
      runnableSite("real-3.example", "User-approved real external site")
    ]);

    const result = await getMvp5Readiness(prisma as never, { scalingPolicy: policy, now });

    expect(result.productionReady).toBe(true);
    expect(result.counts.realExternalRunnableSites).toBe(3);
    expect(result.issues.filter((issue) => issue.severity === "blocker")).toEqual([]);
  });

  it("excludes legacy sites from runnable production capacity", async () => {
    const prisma = prismaMock([
      runnableSite("legacy-1.example", "Legacy LegacyRunner scenario archive", { executorType: "legacy", schema: { kind: "legacy_bridge" } }),
      runnableSite("legacy-2.example", "Legacy LegacyRunner scenario archive", { executorType: "legacy", schema: { kind: "legacy_bridge" } }),
      runnableSite("legacy-3.example", "Legacy LegacyRunner scenario archive", { executorType: "legacy", schema: { kind: "legacy_bridge" } }),
      runnableSite("legacy-pending.example", "Legacy LegacyRunner scenario archive", {
        executorType: "legacy",
        schema: { kind: "legacy_bridge" },
        lastSmokeStatus: null
      })
    ]);

    const result = await getMvp5Readiness(prisma as never, { scalingPolicy: policy, now });

    expect(result.productionReady).toBe(false);
    expect(result.counts.realExternalRunnableSites).toBe(0);
    expect(result.counts.verifiedPublicPlacementSites).toBe(0);
    expect(result.firstRealExternalRunnableDomains).toEqual([]);
  });

  it("does not offer legacy smoke candidates", async () => {
    const prisma = prismaMock([
      runnableSite("real-1.example", "User-approved real external site"),
      candidateSite("legacy-candidate.example", "Legacy LegacyRunner scenario archive", {
        executorType: "legacy",
        schema: { kind: "legacy_bridge" }
      })
    ]);

    const result = await getMvp5Readiness(prisma as never, { scalingPolicy: policy, now });

    expect(result.productionReady).toBe(false);
    expect(result.counts.realExternalSmokeCandidateSites).toBe(0);
    expect(result.firstRealExternalSmokeCandidateDomains).toEqual([]);
  });

  it("reports only candidates that satisfy the same static queue gates", async () => {
    const prisma = prismaMock(
      [runnableSite("real-1.example", "User-approved real external site")],
      [
        queueCandidate("ready.example"),
        queueCandidate("blocked.example", {
          status: "manual_review",
          testStatus: "manual_review",
          reason: "Could not discover profile placement fields after registration",
          manualReviewTests: 1
        })
      ]
    );

    const result = await getMvp5Readiness(prisma as never, { scalingPolicy: policy, now });

    expect(result.counts.realExternalAutoQueueEligibleSites).toBe(1);
    expect(result.firstRealExternalAutoQueueEligibleDomains).toEqual(["ready.example"]);
    expect(result.candidateFunnel.autoQueueBlockers["auto_queue_block:profile_fields_unresolved"]).toBe(1);
  });

  it("counts one canonical candidate per site and blocks fresh duplicates after a terminal attempt", async () => {
    const stale = queueCandidate("same.example", {
      siteId: "site-same",
      status: "manual_review",
      testStatus: "manual_review",
      reason: "Could not discover profile placement fields after registration",
      manualReviewTests: 1
    });
    const ready = queueCandidate("same.example", { siteId: "site-same" });
    const result = await getMvp5Readiness(prismaMock([], [stale, ready]) as never, { scalingPolicy: policy, now });

    expect(result.counts.analysisGateReadyCandidates).toBe(1);
    expect(result.counts.autoQueueEligibleSites).toBe(0);
    expect(result.candidateFunnel.importedCandidates).toBe(1);
    expect(result.candidateFunnel.duplicateCandidateRows).toBe(1);
    expect(result.candidateFunnel.autoQueueBlockers["deterministic_policy:failed_domain_sibling"]).toBe(1);
  });

  it("keeps CAPTCHA-marked sites out of the deterministic auto queue", async () => {
    const captcha = queueCandidate("captcha.example", { requiresCaptcha: true });
    const result = await getMvp5Readiness(prismaMock([], [captcha]) as never, { scalingPolicy: policy, now });

    expect(result.counts.autoQueueEligibleSites).toBe(0);
    expect(result.candidateFunnel.autoQueueBlockers["deterministic_policy:captcha_deferred"]).toBe(1);
  });

  it("derives the worker concurrency required by the observed placement duration", async () => {
    const result = await getMvp5Readiness(prismaMock([]) as never, {
      scalingPolicy: {
        ...policy,
        targetLinksPerProject: 500,
        maxWaitingJobs: 10_000
      },
      observedAveragePlacementDurationMs: 120_000,
      now
    });

    expect(result.capacity.requiredWorkerConcurrencyFromObservedDuration).toBe(112);
    expect(result.capacity.concurrencyDeficit).toBe(92);
    expect(result.issues.map((issue) => issue.code)).toContain("worker_concurrency_below_observed_sla_requirement");
  });

  it("blocks when runtime worker and queue capacity are below the configured target", async () => {
    const prisma = prismaMock([
      runnableSite("real-1.example", "User-approved real external site"),
      runnableSite("real-2.example", "User-approved real external site"),
      runnableSite("real-3.example", "User-approved real external site")
    ]);

    const result = await getMvp5Readiness(prisma as never, {
      scalingPolicy: {
        ...policy,
        workerConcurrency: 2,
        maxWaitingJobs: 10,
        maxActiveJobs: 2,
        projectBatchMaxProjects: 5
      },
      now
    });

    expect(result.productionReady).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("worker_concurrency_below_target");
    expect(result.issues.map((issue) => issue.code)).toContain("queue_waiting_capacity_below_target");
    expect(result.issues.map((issue) => issue.code)).toContain("queue_active_capacity_below_worker_target");
    expect(result.issues.map((issue) => issue.code)).toContain("project_batch_capacity_below_target");
  });

  it("counts active nofollow sites toward the same verified public placement target", async () => {
    const strictSource = runnableSite("nofollow.example", "Verified public nofollow placement");
    const placementOnly = {
      ...strictSource,
      publicLinkClass: "public_nofollow",
      publicLinkSourceJob: {
        ...strictSource.publicLinkSourceJob,
        placement: {
          ...strictSource.publicLinkSourceJob.placement,
          publicLinkClass: "public_nofollow"
        }
      }
    };
    const result = await getMvp5Readiness(prismaMock([runnableSite("strict.example", "Strict evidence"), placementOnly]) as never, {
      scalingPolicy: { ...policy, targetLinksPerProject: 2, maxWaitingJobs: 40 },
      now
    });

    expect(result.counts.realExternalRunnableSites).toBe(1);
    expect(result.counts.realExternalPlacementOnlySites).toBe(1);
    expect(result.counts.realExternalUsableSites).toBe(2);
    expect(result.counts.verifiedPublicPlacementSites).toBe(2);
    expect(result.counts.verifiedPublicDofollowSites).toBe(1);
    expect(result.counts.publicNofollowSites).toBe(1);
    expect(result.firstRealExternalPlacementOnlyDomains).toEqual(["nofollow.example"]);
    expect(result.productionReady).toBe(true);
  });

  it("counts a durably persisted-only site toward the KPI only when the policy allows a fallback", async () => {
    const persistedOnly = persistedOnlySite("closed-community.example", "User-approved closed community");
    const original = process.env.PLACEMENT_SUCCESS_POLICY;
    try {
      process.env.PLACEMENT_SUCCESS_POLICY = "strict_public";
      const strictResult = await getMvp5Readiness(prismaMock([persistedOnly]) as never, {
        scalingPolicy: { ...policy, targetLinksPerProject: 1 },
        now
      });
      expect(strictResult.counts.verifiedPublicPlacementSites).toBe(0);

      process.env.PLACEMENT_SUCCESS_POLICY = "prefer_public_fallback_persisted";
      const relaxedResult = await getMvp5Readiness(prismaMock([persistedOnly]) as never, {
        scalingPolicy: { ...policy, targetLinksPerProject: 1 },
        now
      });
      expect(relaxedResult.counts.verifiedPublicPlacementSites).toBe(1);
      expect(relaxedResult.productionReady).toBe(true);
    } finally {
      process.env.PLACEMENT_SUCCESS_POLICY = original;
    }
  });

  it("counts a normalized external domain once and excludes the platform sslip host", async () => {
    const result = await getMvp5Readiness(prismaMock([
      runnableSite("duplicate.example", "First exact placement"),
      runnableSite("www.duplicate.example", "Duplicate normalized domain"),
      runnableSite("harness.example.test", "Platform smoke domain")
    ]) as never, {
      scalingPolicy: { ...policy, targetLinksPerProject: 1 },
      now
    });

    expect(result.counts.verifiedPublicPlacementSites).toBe(1);
    expect(result.counts.harnessRunnableSites).toBe(1);
    expect(result.firstRealExternalUsableDomains).toEqual(["duplicate.example"]);
    expect(result.productionReady).toBe(true);
  });

  it("requires an active Playwright scenario, passed smoke and exact successful placement", async () => {
    const smokeMissing = runnableSite("smoke-missing.example", "No successful smoke", { lastSmokeStatus: null });
    const placementMissing = { ...runnableSite("placement-missing.example", "No exact placement"), publicLinkSourceJob: null, publicLinkSourceJobId: null };
    const legacy = runnableSite("legacy.example", "Legacy executor", { executorType: "legacy" });
    const result = await getMvp5Readiness(prismaMock([smokeMissing, placementMissing, legacy]) as never, {
      scalingPolicy: { ...policy, targetLinksPerProject: 1 },
      now
    });

    expect(result.counts.verifiedPublicPlacementSites).toBe(0);
    expect(result.productionReady).toBe(false);
  });

  it("uses the authoritative deduplicated public-placement KPI for the reusable count", async () => {
    const count = await getRealExternalUsableSiteCount(prismaMock([
      runnableSite("duplicate.example", "First exact placement"),
      runnableSite("www.duplicate.example", "Duplicate normalized domain"),
      runnableSite("legacy.example", "Legacy executor", { executorType: "legacy" }),
      runnableSite("harness.example.test", "Platform smoke domain")
    ]) as never, now);

    expect(count).toBe(1);
  });

  it("excludes workbook provenance that does not authorize site mutation", async () => {
    const unpermittedRunnable = {
      ...runnableSite("unpermitted-active.example", "test fixture"),
      permissionSource: "Linkbuilding workbook: no-LegacyTemplate Playwright smoke candidate."
    };
    const unpermittedSmoke = {
      ...candidateSite("unpermitted-smoke.example", "test fixture"),
      permissionSource: "User-approved controlled public pilot."
    };
    const result = await getMvp5Readiness(
      prismaMock(
        [unpermittedRunnable, unpermittedSmoke],
        [queueCandidate("unpermitted-queue.example", { permissionSource: "imported from workbook" })]
      ) as never,
      { scalingPolicy: policy, now }
    );

    expect(result.counts.activeAutomationWithoutPermission).toBe(1);
    expect(result.counts.realExternalRunnableSites).toBe(0);
    expect(result.counts.realExternalSmokeCandidateSites).toBe(0);
    expect(result.counts.realExternalAutoQueueEligibleSites).toBe(0);
    expect(result.candidateFunnel.autoQueueBlockers.site_permission_not_recorded).toBe(1);
    expect(result.issues.map((issue) => issue.code)).toContain("active_automation_permission_missing");
  });

  it("does not count a strict scalar label without its exact source placement chain", async () => {
    const stale = {
      ...runnableSite("stale-label.example", "Stale imported label"),
      publicLinkSourceJobId: null,
      publicLinkSourceJob: null
    };
    const result = await getMvp5Readiness(prismaMock([stale]) as never, {
      scalingPolicy: { ...policy, targetLinksPerProject: 1 },
      now
    });

    expect(result.counts.realExternalRunnableSites).toBe(0);
    expect(result.productionReady).toBe(false);
  });

  it("counts CMS API sites only with current permission and a fresh active credential", async () => {
    const cms = runnableSite("cms.example", "Managed portfolio", {
      executorType: "cms_api",
      schema: { kind: "cms_api", schemaVersion: 1, family: "wordpress", credentialId: "credential-1" }
    });
    Object.assign(cms, {
      permissionEvidence: [{
        id: "evidence-1",
        siteId: "cms.example",
        scope: ["content:publish", "automation:execute"],
        revokedAt: null,
        validUntil: null
      }],
      publishingCredentials: [{
        id: "credential-1",
        siteId: "cms.example",
        cmsFamily: "wordpress",
        authMethod: "application_password",
        status: "active",
        lastProbeStatus: "verified",
        lastProbedAt: now
      }]
    });

    const result = await getMvp5Readiness(prismaMock([cms]) as never, {
      scalingPolicy: { ...policy, targetLinksPerProject: 1 },
      now
    });

    expect(result.counts.realExternalRunnableSites).toBe(1);
  });

  it("does not count a CMS API site after its permission is revoked", async () => {
    const cms = runnableSite("revoked-cms.example", "Managed portfolio", { executorType: "cms_api" });
    Object.assign(cms, {
      permissionEvidence: [{
        id: "evidence-1",
        siteId: "revoked-cms.example",
        scope: ["content:publish", "automation:execute"],
        revokedAt: now,
        validUntil: null
      }],
      publishingCredentials: [{
        id: "credential-1",
        siteId: "revoked-cms.example",
        cmsFamily: "wordpress",
        authMethod: "application_password",
        status: "active",
        lastProbeStatus: "verified",
        lastProbedAt: now
      }]
    });

    const result = await getMvp5Readiness(prismaMock([cms]) as never, {
      scalingPolicy: { ...policy, targetLinksPerProject: 1 },
      now
    });

    expect(result.counts.realExternalRunnableSites).toBe(0);
  });
});

function prismaMock(sites: unknown[], candidates: unknown[] = []) {
  return {
    site: {
      findMany: async () => sites
    },
    siteIntakeCandidate: {
      groupBy: async () => [],
      findMany: async () => candidates
    }
  };
}

function runnableSite(
  domain: string,
  permissionSource: string,
  overrides: {
    executorType?: string;
    schema?: unknown;
    lastSmokeStatus?: string | null;
  } = {}
) {
  const sourceJobId = `evidence-${domain}`;
  const scenarioId = `scenario-${domain}`;
  const lastSmokeStatus = overrides.lastSmokeStatus === undefined ? "succeeded" : overrides.lastSmokeStatus;
  return {
    id: domain,
    domain,
    url: `https://${domain}/`,
    status: "active",
    automationAllowed: true,
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified",
    publicLinkVerifiedAt: now,
    publicLinkSourceJobId: sourceJobId,
    disabledUntil: null,
    executorType: overrides.executorType ?? "playwright",
    supportsAnchor: true,
    permissionSource: `written-permission: ${permissionSource}`,
    notes: null,
    publicLinkSourceJob: {
      id: sourceJobId,
      siteId: domain,
      status: "succeeded",
      selectionReason: `active_scenario:${scenarioId}`,
      placement: {
        jobId: sourceJobId,
        siteId: domain,
        status: "succeeded",
        placedUrl: `https://${domain}/public/evidence`,
        publicLinkClass: "strict_dofollow",
        publicLinkReason: "verified",
        publicLinkVerifiedAt: now
      }
    },
    scenarios: [
      {
        id: scenarioId,
        version: 1,
        status: "active",
        schema: overrides.schema ?? safeSchema,
        lastSmokeStatus,
        lastSmokeJobId: lastSmokeStatus === "succeeded" ? sourceJobId : null,
        lastSmokeAt: now,
        lastSmokeMessage: "passed"
      }
    ]
  };
}

function persistedOnlySite(domain: string, permissionSource: string) {
  const jobId = `persisted-job-${domain}`;
  const scenarioId = `persisted-scenario-${domain}`;
  return {
    id: domain,
    domain,
    url: `https://${domain}/`,
    status: "active",
    automationAllowed: true,
    publicLinkClass: null,
    publicLinkReason: null,
    publicLinkVerifiedAt: null,
    publicLinkSourceJobId: null,
    disabledUntil: null,
    executorType: "playwright",
    supportsAnchor: true,
    permissionSource: `written-permission: ${permissionSource}`,
    notes: null,
    publicLinkSourceJob: null,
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
        id: `placement-${domain}`,
        jobId,
        siteId: domain,
        status: "succeeded",
        publicLinkClass: null,
        placedUrl: `https://${domain}/profile`,
        job: { id: jobId, siteId: domain, status: "succeeded", selectionReason: `active_scenario:${scenarioId}` }
      }
    ]
  };
}

function candidateSite(
  domain: string,
  permissionSource: string,
  overrides: {
    executorType?: string;
    schema?: unknown;
  } = {}
) {
  return {
    id: domain,
    domain,
    url: `https://${domain}/`,
    status: "candidate",
    automationAllowed: true,
    publicLinkClass: null,
    disabledUntil: null,
    executorType: overrides.executorType ?? "playwright",
    supportsAnchor: true,
    permissionSource: `written-permission: ${permissionSource}`,
    notes: null,
    scenarios: [{ version: 1, status: "candidate", schema: overrides.schema ?? safeSchema, lastSmokeStatus: null, lastSmokeAt: null, lastSmokeMessage: null }]
  };
}

function queueCandidate(
  domain: string,
  overrides: {
    siteId?: string;
    status?: string;
    testStatus?: string;
    reason?: string | null;
    manualReviewTests?: number;
    requiresCaptcha?: boolean;
    permissionSource?: string;
  } = {}
) {
  return {
    id: `candidate-${domain}`,
    siteId: overrides.siteId ?? `site-${domain}`,
    domain,
    status: overrides.status ?? "added",
    testStatus: overrides.testStatus ?? "not_started",
    analysis: {
      registrationMap: {
        mode: "registration",
        blockers: [],
        fields: {
          email: { source: "detected", selector: "input[name=email]" },
          password: { source: "detected", selector: "input[name=password]" },
          description: { source: "detected", selector: "textarea[name=description]" },
          link: { source: "detected", selector: "input[name=url]" }
        }
      },
      capabilities: {}
    },
    draftSchema: safeSchema,
    reason: overrides.reason ?? null,
    requestedTests: 1,
    queuedTests: 0,
    passedTests: 0,
    failedTests: 0,
    manualReviewTests: overrides.manualReviewTests ?? 0,
    batch: { targetUrl: "https://owned-target.example/page" },
    site: {
      id: overrides.siteId ?? `site-${domain}`,
      domain,
      status: "candidate",
      executorType: "playwright",
      disabledUntil: null,
      permissionSource: overrides.permissionSource ?? "written-permission: readiness test fixture",
      notes: null,
      requiresCaptcha: overrides.requiresCaptcha ?? false
    },
    scenario: { schema: safeSchema }
  };
}
