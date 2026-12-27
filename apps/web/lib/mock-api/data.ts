// In-memory visual fixtures. Mutation handlers share these bindings intentionally.
const longUrl =
  "https://example-very-long-domain-for-layout-checking.example.com/path/to/profile/settings/placement-page?utm_source=visual-regression&utm_campaign=veriflow-layout";

const longMessage =
  "Playwright finished with a long diagnostic message that should wrap inside the table cell instead of stretching the whole viewport or hiding actions.";

const longPath = "/artifacts/2026/07/03/site-checks/extremely-long-domain-name.example.com/run-with-long-identifier/screenshots/failure-before-submit.png";

const now = "2026-07-03T10:30:00.000Z";

interface MockProjectRun {
  id: string;
  sequence: number;
  status: string;
  startedAt: string;
  pausedAt: string | null;
  stoppedAt: string | null;
  completedAt: string | null;
  startedBy: { id: string; email: string };
  selectionDecisions: Array<{
    id: string;
    outcome: "selected" | "rejected";
    reason: string | null;
    createdAt: string;
    site: { id: string; domain: string; url: string };
  }>;
  jobs: Array<{
    id: string;
    siteId: string;
    status: string;
    queuedAt: string;
    startedAt: string | null;
    finishedAt: string | null;
  }>;
}

export interface MockProject {
  id: string;
  number: string;
  targetUrl: string;
  requiredLinks: number;
  maxBudgetUsd: number;
  placementPolicy: "strict_only" | "allow_placement_only";
  placementWorkflow: "direct" | "forum_approval";
  priority: number;
  notes: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  targetLinks: Array<{
    id: string;
    url: string;
    anchor: string | null;
    description: string | null;
    linkFormat: "plain_url" | "anchor_html" | "anchor_markdown" | "anchor_bbcode";
  }>;
  stopLists: Array<{ id: string; value: string }>;
  runs: MockProjectRun[];
  _count: { jobs: number; placements: number; errors: number };
}

export const mockProjects: MockProject[] = [
  {
    id: "project-1",
    number: "AL-2026-VERY-LONG-PROJECT-NUMBER-0001",
    targetUrl: longUrl,
    requiredLinks: 40,
    maxBudgetUsd: 10.4,
    placementPolicy: "allow_placement_only",
    placementWorkflow: "direct",
    priority: 0,
    notes: null,
    status: "draft",
    createdAt: "2026-07-03T10:30:00.000Z",
    updatedAt: "2026-07-03T10:30:00.000Z",
    targetLinks: [{ id: "project-1-target-1", url: longUrl, anchor: null, description: null, linkFormat: "plain_url" }],
    stopLists: [],
    runs: [],
    _count: { jobs: 0, placements: 0, errors: 0 }
  },
  {
    id: "project-2",
    number: "AL-2026-002",
    targetUrl: "https://target.example.org/",
    requiredLinks: 12,
    maxBudgetUsd: 3.12,
    placementPolicy: "strict_only",
    placementWorkflow: "direct",
    priority: 0,
    notes: null,
    status: "manual_review",
    createdAt: "2026-07-02T10:30:00.000Z",
    updatedAt: "2026-07-02T10:30:00.000Z",
    targetLinks: [{ id: "project-2-target-1", url: "https://target.example.org/", anchor: null, description: null, linkFormat: "plain_url" }],
    stopLists: [],
    runs: [],
    _count: { jobs: 8, placements: 5, errors: 1 }
  }
];

export const mockDiscoveryRuns = [
  {
    id: "discovery-run-1",
    name: "Discovery business thresholds",
    status: "completed",
    topics: ["wordpress seo forum discussion"],
    language: "en",
    region: "us",
    targetUrl: "https://example.com/",
    anchor: "VeriFlow",
    projectId: "project-1",
    project: { id: mockProjects[0].id, number: mockProjects[0].number, targetUrl: mockProjects[0].targetUrl },
    sources: ["serper"],
    generatedQueries: ["wordpress seo forum discussion forum"],
    limits: { maxUrls: 100, maxDomains: 100, ahrefsLimit: 5 },
    capabilities: { canStart: false, canRepeat: true, canCancel: false, retryableCount: 5, ahrefsEligibleCount: 1, exportableCount: 17 },
    createdAt: now,
    completedAt: now,
    stats: {
      totalCandidates: 17,
      byStatus: { duplicate: 10, technical_rejected: 3, manual_review: 1, rejected: 1, excluded: 1, intake_created: 1 },
      byReason: { duplicate_existing_site: 8, ahrefs_filter_failed: 2 },
      bySource: { serper: 17 },
      sources: [{ source: "serper", collected: 48, errors: [] }],
      ahrefs: {
        selected: 5,
        checked: 3,
        cacheHits: 1,
        apiRequests: 1,
        apiTargets: 2,
        apiUnitsUsed: 50,
        unitsUsageApiKey: 1250,
        unitsLimitApiKey: 200000,
        usageResetDate: "2026-08-01",
        accepted: 1,
        rejected: 1,
        manualReview: 1,
        deadLetter: 0
      }
    },
    _count: { candidates: 17 }
  }
];

export const mockDiscoveryCandidates = [
  {
    id: "discovery-candidate-1",
    runId: "discovery-run-1",
    url: "https://wordpress.org/support/plugin/wordpress-seo/",
    normalizedUrl: "https://wordpress.org/support/plugin/wordpress-seo/",
    domain: "wordpress.org",
    source: "serper",
    status: "intake_created",
    stage: "intake",
    engine: "WordPress comments",
    httpStatus: 200,
    title: "WordPress SEO support",
    rejectionReason: null,
    ahrefsMetrics: { domainRating: 97, organicTraffic: 110, refDomains: 153, backlinks: 298, topCountry: "US" },
    createdAt: now
  },
  {
    id: "discovery-candidate-2",
    runId: "discovery-run-1",
    url: "https://forum-fixture-b.example/help",
    normalizedUrl: "https://forum-fixture-b.example/help",
    domain: "forum-fixture-b.example",
    source: "serper",
    status: "rejected",
    stage: "ahrefs",
    engine: "unknown",
    httpStatus: 200,
    title: "SEO Forum help",
    rejectionReason: "ahrefs_filter_failed",
    ahrefsMetrics: { domainRating: 31, organicTraffic: 0, refDomains: 1, backlinks: 2 },
    createdAt: now
  }
];

export interface MockDiscoveryExclusion {
  id: string;
  scope: "global" | "project";
  projectId: string | null;
  domain: string | null;
  url: string | null;
  reason: string;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  user: { id: string; email: string } | null;
  sourceCandidate: null;
}

export const mockDiscoveryExclusions: MockDiscoveryExclusion[] = [
  {
    id: "discovery-exclusion-global",
    scope: "global",
    projectId: null,
    domain: "blocked-community.example",
    url: null,
    reason: "policy_restricted",
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    user: { id: "operator-1", email: "operator@example.com" },
    sourceCandidate: null
  },
  {
    id: "discovery-exclusion-project",
    scope: "project",
    projectId: "project-1",
    domain: "temporary-community.example",
    url: "https://temporary-community.example/thread/1",
    reason: "Temporary project duplicate",
    expiresAt: "2026-08-21T12:00:00.000Z",
    createdAt: "2026-07-20T12:00:00.000Z",
    updatedAt: "2026-07-20T12:00:00.000Z",
    user: { id: "operator-1", email: "operator@example.com" },
    sourceCandidate: null
  }
];

export const mockSites = [
  {
    id: "site-1",
    domain: "very-long-community-domain-name-for-layout-checking.example.com",
    url: longUrl,
    status: "active",
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: true,
    requiresCaptcha: false,
    requiresProxy: true,
    automationAllowed: true,
    permissionSource: "written-permission: visual mock agreement",
    hasMutationPermission: true,
    errorStreak: 0,
    disabledUntil: null,
    executorType: "playwright",
    priority: 920,
    isInternalHarness: false,
    hasActiveScenario: true,
    successRate: 94,
    metrics: {
      totalRuns: 120,
      successfulRuns: 113,
      failedRuns: 7,
      averageDurationMs: 87321,
      lastDurationMs: 80210,
      lastOutcome: "succeeded",
      lastRunAt: now
    },
    _count: { jobs: 20, placements: 14, errors: 1 }
  },
  {
    id: "site-2",
    domain: "manual-review-site.example.org",
    url: "https://manual-review-site.example.org/register",
    status: "manual_review",
    supportsAnchor: true,
    supportsDescription: false,
    requiresEmail: true,
    requiresCaptcha: true,
    requiresProxy: false,
    automationAllowed: false,
    permissionSource: null,
    hasMutationPermission: false,
    errorStreak: 3,
    disabledUntil: "2026-07-04T10:30:00.000Z",
    executorType: "playwright",
    priority: 610,
    isInternalHarness: false,
    hasActiveScenario: false,
    successRate: null,
    metrics: null,
    _count: { jobs: 7, placements: 2, errors: 3 }
  },
  {
    id: "site-harness-1",
    domain: "mvp2-01.harness.example.test",
    url: "https://harness.example.test/mvp2-harness/mvp2-01",
    status: "active",
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: false,
    requiresCaptcha: false,
    requiresProxy: false,
    automationAllowed: true,
    permissionSource: "synthetic: owned internal MVP2 smoke harness served by VeriFlow VPS",
    hasMutationPermission: true,
    errorStreak: 0,
    disabledUntil: null,
    executorType: "playwright",
    priority: 69,
    isInternalHarness: true,
    hasActiveScenario: true,
    successRate: 100,
    metrics: {
      totalRuns: 10,
      successfulRuns: 10,
      failedRuns: 0,
      averageDurationMs: 3200,
      lastDurationMs: 3100,
      lastOutcome: "succeeded",
      lastRunAt: now
    },
    _count: { jobs: 10, placements: 10, errors: 0 }
  }
];

export const mockCandidateBatches = [
  {
    id: "batch-1",
    source: "operator_ui",
    targetUrl: longUrl,
    anchor: "VeriFlow visual candidate",
    requestedTests: 10,
    createdAt: now,
    candidates: [
      {
        id: "candidate-1",
        url: "https://candidate-layout-check.example.net/register/account/profile",
        domain: "candidate-layout-check.example.net",
        status: "candidate",
        testStatus: "manual_review",
        reason: "route=needs_browser_check routeReasons=missing_description|missing_link nextAction=Open browser check and inspect profile fields strictSignals=none blockers=missing_description",
        requestedTests: 10,
        queuedTests: 2,
        passedTests: 3,
        failedTests: 1,
        manualReviewTests: 1,
        analysis: {
          confidence: "medium",
          registrationMap: {
            entryUrl: "https://candidate-layout-check.example.net/",
            registrationUrl: "https://candidate-layout-check.example.net/register/account/profile",
            confidence: "medium",
            fields: {
              email: { selector: "input[name='email']", kind: "email", required: true, source: "detected" },
              password: { selector: "input[type='password']", kind: "password", required: true, source: "fallback" }
            },
            postRegistration: { placement: { strategy: "runtime_discovery" } },
            blockers: [{ type: "missing_description", severity: "warning", message: longMessage }],
            instructions: [{ step: 1, action: "fill", target: "input[name='email']", value: "{{email}}", note: longMessage }]
          }
        },
        site: { id: "site-1", status: "candidate", automationAllowed: false },
        scenario: { id: "scenario-1", version: 1, status: "candidate", lastSmokeStatus: "manual_review", lastSmokeMessage: longMessage, lastSmokeAt: now }
      }
    ]
  }
];

export const mockScenarioResponse = {
  site: { id: "site-1", domain: mockSites[0].domain, url: mockSites[0].url, status: "active", executorType: "playwright", automationAllowed: true },
  scenarios: [
    {
      id: "scenario-1",
      siteId: "site-1",
      version: 2,
      status: "active",
      schema: { kind: "playwright", steps: [{ action: "goto", url: longUrl }] },
      notes: longMessage,
      lastSmokeStatus: "succeeded",
      lastSmokeJobId: "job-smoke-1",
      lastSmokeAt: now,
      lastSmokeMessage: "Smoke completed successfully with a long but wrapped status detail.",
      createdAt: now,
      updatedAt: now
    }
  ]
};

export const mockDashboard = {
  activeProjects: 2,
  jobs: { queued: 12, running: 4, succeeded: 128, failed: 7, manualReview: 3, deadLetter: 1 },
  queueHealth: {
    policy: {
      targetProjects: 20,
      targetLinksPerProject: 500,
      targetWorkerConcurrency: 20,
      workerConcurrency: 8,
      queueAdmissionEnabled: true,
      maxWaitingJobs: 500,
      maxActiveJobs: 80
    },
    snapshot: { waitingJobs: 12, activeJobs: 4, cooldownDelayedJobs: 3, counts: { waiting: 7, delayed: 3, prioritized: 2, active: 4 } },
    admission: { accepted: false, reasons: ["insufficient_sites_for_target_pool", "worker_concurrency_below_target"], projectedWaitingJobs: 32, maxWaitingJobs: 500, maxActiveJobs: 80 }
  },
  sites: { active: 109, automationAllowed: 109, broken: 2, publicVerified: 16, realExternalProductionReady: 9, realExternalPlacementOnly: 7, publicNofollow: 4, nonIndexable: 3, harnessProductionReady: 100, learning: 31, cooldown: 8, terminalBlocked: 14 },
  placements: 188,
  runtime: { totalRuns: 320, successRate: 91, averageDurationMs: 92345 },
  mvp5Readiness: {
    productionReady: false,
    target: { targetLinksPerProject: 500, totalTargetPlacements: 10000, targetDurationHours: 3 },
    counts: {
      realExternalRunnableSites: 9,
      verifiedPublicPlacementSites: 16,
      verifiedPublicDofollowSites: 9,
      realExternalPlacementOnlySites: 7,
      publicNofollowSites: 4,
      nonIndexableSites: 3,
      realExternalAnchorRunnableSites: 6,
      harnessRunnableSites: 100,
      realExternalAutoQueueEligibleSites: 18
    },
    capacity: {
      observedAveragePlacementDurationMs: 120000,
      requiredWorkerConcurrencyFromObservedDuration: 112,
      configuredWorkerConcurrency: 8,
      concurrencyDeficit: 104
    },
    candidateFunnel: { autoQueueBlockers: { "auto_queue_block:profile_fields_unresolved": 120 } },
    issues: [
      { code: "production_external_pool_too_small", severity: "blocker", message: "Real external runnable pool is below target" },
      { code: "worker_concurrency_below_observed_sla_requirement", severity: "blocker", message: "Worker concurrency is below observed SLA requirement" }
    ]
  },
  mvp2Readiness: {
    target: 100,
    maxSmokeAgeDays: 7,
    counts: {
      runnableSites: 86,
      automationSites: 76,
      activeWithoutPassedSmoke: 9,
      failedSmokeSites: 3,
      staleSmokeSites: 4,
      missingMetricsSites: 5,
      smokeCandidateSites: 22,
      playwrightInventorySites: 44,
      playwrightSitesWithScenarios: 38,
      automationBlockedPlaywrightSites: 6,
      automationAllowedWithoutScenario: 5,
      smokeCandidatesRequiringEmail: 11,
      smokeCandidatesRequiringProxy: 7,
      availableEmailAccounts: 20,
      activeProxyEndpoints: 16,
      staleRunningJobs: 1,
      staleRetryingJobs: 2,
      errorsMissingArtifacts: 1
    },
    runtime: { totalRuns: 210, successRate: 88 },
    firstSmokeCandidateDomains: [mockSites[0].domain, "candidate-layout-check.example.net"],
    issues: [{ code: "worker_concurrency_below_target_for_mvp2_visual_mock", severity: "warning", message: longMessage }]
  },
  problematicSites: [
    {
      id: "site-2",
      domain: mockSites[1].domain,
      status: mockSites[1].status,
      errorStreak: 3,
      successRate: null,
      metrics: { totalRuns: 7, successfulRuns: 2, failedRuns: 5, averageDurationMs: 123456, lastOutcome: "failed", lastRunAt: now }
    }
  ],
  recentErrors: [{ id: "error-1", stage: "profile_discovery_after_registration_with_extremely_long_stage_name", message: longMessage, createdAt: now, project: { number: mockProjects[0].number }, site: { domain: mockSites[0].domain } }]
};

export const mockJobs = [
  {
    id: "job-1",
    status: "manual_review",
    attempt: 2,
    maxAttempts: 3,
    fallbackAction: "manual_review",
    finalReason: longMessage,
    project: { number: mockProjects[0].number },
    site: { domain: mockSites[0].domain },
    targetLink: { url: longUrl, anchor: "A very long anchor for visual table wrapping" },
    proxyEndpoint: { host: "proxy-host-with-very-long-name.example.net", port: 12001 },
    emailAccount: { email: "layout-check-account-with-long-name@example-mail-provider.example.com" }
  }
];

export const mockPlacements = [
  {
    id: "placement-1",
    profileUrl: longUrl,
    placedUrl: `${longUrl}/placed/result/with/deep/path`,
    anchor: "Long anchor text that should wrap inside a table cell on narrow viewports",
    fallbackAction: "plain_url",
    status: "succeeded",
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified",
    publicLinkVerifiedAt: now,
    placedAt: now,
    project: { number: mockProjects[0].number },
    site: { domain: mockSites[0].domain }
  }
];

export const mockReports = [
  { id: "report-1", format: "xlsx-production-readiness-export-with-long-format-label", filePath: longPath, summary: { completedLinks: 18, requiredLinks: 40, incomplete: true }, createdAt: now, project: { number: mockProjects[0].number } }
];

export const mockErrors = [
  {
    id: "error-1",
    stage: "runtime_discovery_submit_profile_with_long_stage_name",
    message: longMessage,
    type: "manual_review",
    screenshotPath: longPath,
    tracePath: `${longPath}.zip`,
    logPath: `${longPath}.log`,
    diagnosticClass: "profile_auth_required_after_registration",
    repairRecommendation: "manual_review",
    repairRecommendationReason: longMessage,
    diagnosticsSource: "mock-layout-diagnostics",
    diagnosedAt: now,
    context: { scenarioKind: "playwright", scenarioVersion: 2, stepIndex: 14, stepAction: "click_and_wait_for_navigation_with_long_action_name", retryable: false },
    createdAt: now,
    project: { number: mockProjects[0].number },
    site: { domain: mockSites[0].domain }
  }
];

export const mockChecks = [
  {
    id: "check-1",
    trigger: "scheduled",
    status: "manual_review",
    stage: "post_registration_profile_discovery",
    errorType: "auth",
    message: longMessage,
    diagnosticClass: "profile_auth_required",
    repairRecommendation: "manual_review",
    repairRecommendationReason: longMessage,
    repairReviewStatus: "pending",
    repairReviewNote: null,
    repairReviewedAt: null,
    screenshotPath: longPath,
    tracePath: `${longPath}.zip`,
    logPath: `${longPath}.log`,
    scheduledFor: now,
    startedAt: now,
    finishedAt: now,
    createdAt: now,
    site: { id: "site-1", domain: mockSites[0].domain, url: mockSites[0].url },
    scenario: { version: 2, lastSmokeStatus: "succeeded" },
    job: { id: "job-1", status: "manual_review", attempt: 2, maxAttempts: 3 }
  }
];

export const mockSettings = {
  openai: { configured: true },
  ahrefs: { configured: true },
  serper: { configured: true },
  openaiBaseUrl: "https://api.openai.com/v1/responses/with/a/very/long/mock/path/for/layout",
  captcha: { capMonsterConfigured: false, capGuruConfigured: true, ruCaptchaConfigured: false, ruCaptchaBaseUrl: "https://api.rucaptcha.com", capMonsterBaseUrl: "https://api.capmonster.cloud/createTask", capGuruBaseUrl: "https://api2.cap.guru/in.php?very=long&query=for-layout" },
  worker: {
    callbackTokenConfigured: true,
    concurrency: 8
  },
  scaling: {
    targetProjects: 20,
    targetLinksPerProject: 500,
    targetWorkerConcurrency: 20,
    workerConcurrency: 8,
    queueAdmissionEnabled: true,
    maxWaitingJobs: 500,
    maxActiveJobs: 80,
    perDomainConcurrency: 1,
    perSiteConcurrency: 1,
    runtimeThrottleRetryDelayMs: 900000,
    resourceLeaseTtlSeconds: 600,
    siteCooldownMinutes: 45,
    siteCooldownFailureThreshold: 3,
    projectBatchMaxProjects: 500,
    projectBatchWaveSize: 20,
    targetConcurrencyReady: false
  },
  security: { secretsAreRuntimeOnly: true, adminTotpRequired: true }
};

export const mockIntegrationChecks = [
  { name: "openai", status: "ok", detail: "Mock endpoint reachable with a long diagnostic detail that should wrap cleanly in the settings table.", checkedAt: now },
  { name: "ahrefs", status: "ok", detail: "key configured; live quota check skipped", checkedAt: now },
  { name: "serper", status: "ok", detail: "key configured; live search check skipped", checkedAt: now },
  { name: "capmonster", status: "missing", detail: "CAPMONSTER key is not configured in this visual mock environment.", checkedAt: now }
];

export const mockProxies = [
  {
    id: "proxy-1",
    host: "proxy-host-with-extremely-long-provider-name-and-region.example.net",
    port: 12001,
    protocol: "http",
    status: "active",
    provider: "visual-regression-provider-with-long-name",
    type: "residential",
    country: "US",
    usernameMasked: "layout-check-user-********-with-long-suffix",
    secretRef: "secret://proxies/layout-check-long-secret-reference",
    errorCount: 0,
    sourceFile: "/imports/proxies/2026/very-long-source-file-name-for-layout-checking.csv",
    lastCheckedAt: now,
    notes: longMessage
  }
];

export const mockEmails = [
  {
    id: "email-1",
    email: "visual-layout-check-account-with-long-name@example-mail-provider.example.com",
    provider: "example-mail-provider.example.com",
    status: "available",
    secretRef: "secret://emails/layout-check-long-secret-reference",
    sourceFile: "/imports/emails/2026/very-long-source-file-name-for-layout-checking.csv",
    updatedAt: now
  }
];
