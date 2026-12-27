import type { LinkbuildingCandidate } from "./linkbuilding-workbook";
import { deriveSiteCandidateRoute, deriveSiteCandidateStrictSignalsFromAnalysis, type SiteCandidateRoute } from "./site-candidate-scan";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";

export type LinkbuildingRepairLane =
  | "already_runnable"
  | "queue_ready"
  | "browser_check"
  | "scenario_repair"
  | "legacy_repair"
  | "unscanned"
  | "captcha_review"
  | "policy_blocked"
  | "low_signal_manual";

export interface LinkbuildingRepairSite {
  domain: string;
  status: string;
  automationAllowed: boolean;
  supportsAnchor: boolean;
  requiresEmail?: boolean;
  requiresCaptcha?: boolean;
  executorType: string;
  priority: number;
  disabledUntil?: Date | string | null;
  permissionSource?: string | null;
  notes?: string | null;
  scenarios: Array<{
    id?: string;
    status: string;
    lastSmokeStatus?: string | null;
    lastSmokeAt?: Date | string | null;
    lastSmokeMessage?: string | null;
  }>;
}

export interface LinkbuildingRepairIntakeCandidate {
  id: string;
  domain: string;
  status: string;
  testStatus: string;
  analysis?: unknown | null;
  reason?: string | null;
  requestedTests?: number;
  queuedTests?: number;
  passedTests?: number;
  failedTests?: number;
  manualReviewTests?: number;
  createdAt?: Date | string;
  batch?: {
    source?: string | null;
    targetUrl?: string | null;
    requestedTests?: number | null;
  } | null;
  site?: {
    status?: string;
    automationAllowed?: boolean;
  } | null;
  scenario?: {
    id?: string;
    status?: string;
    lastSmokeStatus?: string | null;
  } | null;
}

export interface LinkbuildingRepairScanRow {
  domain: string;
  route?: SiteCandidateRoute;
  routeReasons?: string[];
  nextAction?: string;
  blockers?: string[];
  strictSignals?: string[];
  entryLinks?: string[];
  class?: string;
  smokeReady?: boolean;
  productionSmokeReady?: boolean;
  productionBlocked?: boolean;
  fetchedUrl?: string;
  registrationUrl?: string;
}

export interface LinkbuildingRepairBacklogInput {
  workbookCandidates: LinkbuildingCandidate[];
  sites: LinkbuildingRepairSite[];
  intakeCandidates: LinkbuildingRepairIntakeCandidate[];
  scanRows?: LinkbuildingRepairScanRow[];
  targetLinksPerProject?: number;
  topLimit?: number;
  now?: Date;
}

export interface LinkbuildingRepairBacklogRow {
  domain: string;
  lane: LinkbuildingRepairLane;
  score: number;
  priority: number;
  route?: SiteCandidateRoute;
  routeReasons: string[];
  blockers: string[];
  strictSignals: string[];
  entryLinks: string[];
  workbook: {
    linkTypes: string[];
    sourceSheets: string[];
    maxDr?: number;
    maxTraffic?: number;
    supportsAnchor: boolean;
    requiresEmail: boolean;
    requiresCaptcha: boolean;
    exampleUrls: string[];
  };
  site?: {
    status: string;
    automationAllowed: boolean;
    supportsAnchor: boolean;
    requiresEmail?: boolean;
    requiresCaptcha?: boolean;
    executorType: string;
    scenarioStatus?: string;
    lastSmokeStatus?: string | null;
  };
  intake?: {
    id: string;
    status: string;
    testStatus: string;
    source?: string | null;
    requestedTests?: number | null;
    passedTests?: number;
    failedTests?: number;
    manualReviewTests?: number;
    reason?: string | null;
  };
  scan?: {
    class?: string;
    fetchedUrl?: string;
    registrationUrl?: string;
    smokeReady?: boolean;
    productionSmokeReady?: boolean;
  };
  recommendedAction: string;
}

export interface LinkbuildingRepairBacklogReport {
  generatedAt: string;
  targetLinksPerProject: number;
  summary: {
    workbookCandidates: number;
    realExternalRunnableSites: number;
    realExternalAnchorRunnableSites: number;
    repairDeficit: number;
    topLimit: number;
    byLane: Record<LinkbuildingRepairLane, number>;
    byRoute: Partial<Record<SiteCandidateRoute, number>>;
    queueReady: number;
    browserCheck: number;
    scenarioRepair: number;
    legacyRepair: number;
    unscanned: number;
    blocked: number;
  };
  domains: {
    realExternalRunnable: string[];
    queueReady: string[];
    browserCheck: string[];
    scenarioRepair: string[];
    legacyRepair: string[];
    unscanned: string[];
    blocked: string[];
  };
  topBacklog: LinkbuildingRepairBacklogRow[];
  rows: LinkbuildingRepairBacklogRow[];
}

export function buildLinkbuildingRepairBacklog(input: LinkbuildingRepairBacklogInput): LinkbuildingRepairBacklogReport {
  const now = input.now ?? new Date();
  const targetLinksPerProject = input.targetLinksPerProject ?? 500;
  const topLimit = input.topLimit ?? 100;
  const sitesByDomain = new Map(input.sites.map((site) => [site.domain, site]));
  const intakeByDomain = groupByDomain(input.intakeCandidates);
  const scanRowsByDomain = groupScanRows(input.scanRows ?? []);
  const realExternalRunnableSites = input.sites.filter((site) => isRealExternalRunnableSite(site, now));
  const realExternalAnchorRunnableSites = realExternalRunnableSites.filter((site) => site.supportsAnchor);

  const rows = input.workbookCandidates
    .map((candidate) =>
      buildRepairRow({
        candidate,
        site: sitesByDomain.get(candidate.domain),
        intakes: intakeByDomain.get(candidate.domain) ?? [],
        scanRows: scanRowsByDomain.get(candidate.domain) ?? [],
        now
      })
    )
    .sort((a, b) => b.score - a.score || a.domain.localeCompare(b.domain));

  const byLane = initializeLaneCounts();
  const byRoute: Partial<Record<SiteCandidateRoute, number>> = {};
  for (const row of rows) {
    byLane[row.lane] += 1;
    if (row.route) byRoute[row.route] = (byRoute[row.route] ?? 0) + 1;
  }

  const blockedRows = rows.filter((row) => row.lane === "captcha_review" || row.lane === "policy_blocked");
  const reportRows = rows.filter((row) => row.lane !== "already_runnable");
  return {
    generatedAt: now.toISOString(),
    targetLinksPerProject,
    summary: {
      workbookCandidates: input.workbookCandidates.length,
      realExternalRunnableSites: realExternalRunnableSites.length,
      realExternalAnchorRunnableSites: realExternalAnchorRunnableSites.length,
      repairDeficit: Math.max(0, targetLinksPerProject - realExternalRunnableSites.length),
      topLimit,
      byLane,
      byRoute,
      queueReady: byLane.queue_ready,
      browserCheck: byLane.browser_check,
      scenarioRepair: byLane.scenario_repair,
      legacyRepair: byLane.legacy_repair,
      unscanned: byLane.unscanned,
      blocked: blockedRows.length
    },
    domains: {
      realExternalRunnable: realExternalRunnableSites.map((site) => site.domain).sort(),
      queueReady: domainsForLane(rows, "queue_ready", topLimit),
      browserCheck: domainsForLane(rows, "browser_check", topLimit),
      scenarioRepair: domainsForLane(rows, "scenario_repair", topLimit),
      legacyRepair: domainsForLane(rows, "legacy_repair", topLimit),
      unscanned: domainsForLane(rows, "unscanned", topLimit),
      blocked: blockedRows.slice(0, topLimit).map((row) => row.domain)
    },
    topBacklog: reportRows.slice(0, topLimit),
    rows
  };
}

function buildRepairRow(input: {
  candidate: LinkbuildingCandidate;
  site?: LinkbuildingRepairSite;
  intakes: LinkbuildingRepairIntakeCandidate[];
  scanRows: LinkbuildingRepairScanRow[];
  now: Date;
}): LinkbuildingRepairBacklogRow {
  const latestIntake = input.intakes[0];
  const latestScanRow = input.scanRows[0];
  const routeFromAnalysis = latestIntake?.analysis ? deriveSiteCandidateRoute(latestIntake.analysis) : undefined;
  const route = chooseRoute(latestScanRow?.route, routeFromAnalysis?.route);
  const routeReasons = unique([...(latestScanRow?.routeReasons ?? []), ...(routeFromAnalysis?.reasons ?? [])]);
  const blockers = unique([...(latestScanRow?.blockers ?? []), ...readAnalysisBlockers(latestIntake?.analysis)]);
  const strictSignals = unique([...(latestScanRow?.strictSignals ?? []), ...deriveSignals(latestIntake?.analysis)]);
  const entryLinks = unique([...(latestScanRow?.entryLinks ?? []), ...readEntryLinks(latestIntake?.analysis)]).slice(0, 5);
  const gate = latestIntake?.analysis ? getSiteCandidateRegistrationGate(latestIntake.analysis) : undefined;
  const smokeReady = Boolean(latestScanRow?.smokeReady || gate?.canQueue);
  const scenario = chooseRepairScenario(input.site);
  const runnable = input.site ? isRealExternalRunnableSite(input.site, input.now) : false;
  const lane = resolveRepairLane({
    runnable,
    candidateRequiresCaptcha: input.candidate.requiresCaptcha,
    siteRequiresCaptcha: input.site?.requiresCaptcha ?? false,
    route,
    blockers,
    strictSignals,
    entryLinks,
    smokeReady,
    site: input.site,
    intake: latestIntake,
    scenario
  });

  return {
    domain: input.candidate.domain,
    lane,
    score: scoreRepairRow(input.candidate, lane, route, blockers, strictSignals, entryLinks),
    priority: input.candidate.priority,
    route,
    routeReasons,
    blockers,
    strictSignals,
    entryLinks,
    workbook: {
      linkTypes: input.candidate.linkTypes,
      sourceSheets: input.candidate.sourceSheets,
      maxDr: input.candidate.maxDr,
      maxTraffic: input.candidate.maxTraffic,
      supportsAnchor: input.candidate.supportsAnchor,
      requiresEmail: input.candidate.requiresEmail,
      requiresCaptcha: input.candidate.requiresCaptcha,
      exampleUrls: input.candidate.exampleUrls.slice(0, 3)
    },
    site: input.site
      ? {
          status: input.site.status,
          automationAllowed: input.site.automationAllowed,
          supportsAnchor: input.site.supportsAnchor,
          requiresEmail: input.site.requiresEmail,
          requiresCaptcha: input.site.requiresCaptcha,
          executorType: input.site.executorType,
          scenarioStatus: scenario?.status,
          lastSmokeStatus: scenario?.lastSmokeStatus ?? null
        }
      : undefined,
    intake: latestIntake
      ? {
          id: latestIntake.id,
          status: latestIntake.status,
          testStatus: latestIntake.testStatus,
          source: latestIntake.batch?.source,
          requestedTests: latestIntake.requestedTests ?? latestIntake.batch?.requestedTests,
          passedTests: latestIntake.passedTests,
          failedTests: latestIntake.failedTests,
          manualReviewTests: latestIntake.manualReviewTests,
          reason: latestIntake.reason
        }
      : undefined,
    scan: latestScanRow
      ? {
          class: latestScanRow.class,
          fetchedUrl: latestScanRow.fetchedUrl,
          registrationUrl: latestScanRow.registrationUrl,
          smokeReady: latestScanRow.smokeReady,
          productionSmokeReady: latestScanRow.productionSmokeReady
        }
      : undefined,
    recommendedAction: recommendedAction(lane)
  };
}

function resolveRepairLane(input: {
  runnable: boolean;
  candidateRequiresCaptcha: boolean;
  siteRequiresCaptcha: boolean;
  route?: SiteCandidateRoute;
  blockers: string[];
  strictSignals: string[];
  entryLinks: string[];
  smokeReady: boolean;
  site?: LinkbuildingRepairSite;
  intake?: LinkbuildingRepairIntakeCandidate;
  scenario?: LinkbuildingRepairSite["scenarios"][number];
}): LinkbuildingRepairLane {
  if (input.runnable) return "already_runnable";
  if (input.strictSignals.some((signal) => ["public_posting_unavailable", "auth_wall", "unsupported_required_field"].includes(signal))) {
    return "policy_blocked";
  }
  if (input.route === "blocked_policy") return "policy_blocked";
  if (
    input.route === "captcha_review" ||
    input.strictSignals.includes("captcha") ||
    input.strictSignals.includes("bot_challenge") ||
    input.blockers.includes("captcha")
  ) {
    return "captcha_review";
  }
  if ((input.candidateRequiresCaptcha || input.siteRequiresCaptcha) && !input.route) return "captcha_review";
  if (input.route === "test_ready" && input.smokeReady && input.site?.automationAllowed && input.scenario && hasOpenCandidateTestSlot(input.intake)) {
    return "queue_ready";
  }
  if (input.route === "needs_browser_check" || (input.blockers.includes("missing_registration_form") && input.entryLinks.length > 0)) return "browser_check";
  if (input.site?.status === "broken") return "legacy_repair";
  if (!input.intake && !input.route) return "unscanned";
  if (input.route === "test_ready" || input.site || input.intake) return "scenario_repair";
  return "low_signal_manual";
}

function hasOpenCandidateTestSlot(candidate: LinkbuildingRepairIntakeCandidate | undefined) {
  if (!candidate) return true;
  if (["duplicate", "invalid", "failed", "manual_review", "passed", "promoted"].includes(candidate.status)) return false;
  if (["failed", "manual_review", "passed"].includes(candidate.testStatus)) return false;

  const requestedTests = candidate.requestedTests ?? candidate.batch?.requestedTests ?? 1;
  const finishedTests = (candidate.passedTests ?? 0) + (candidate.failedTests ?? 0) + (candidate.manualReviewTests ?? 0);
  const queuedTests = candidate.queuedTests ?? 0;
  return requestedTests - finishedTests - queuedTests > 0;
}

function chooseRepairScenario(site: LinkbuildingRepairSite | undefined) {
  if (!site) return undefined;
  return (
    site.scenarios.find((scenario) => scenario.status === "active" && scenario.lastSmokeStatus === "succeeded") ??
    site.scenarios.find((scenario) => scenario.status === "candidate" && !scenario.lastSmokeStatus) ??
    site.scenarios[0]
  );
}

function scoreRepairRow(
  candidate: LinkbuildingCandidate,
  lane: LinkbuildingRepairLane,
  route: SiteCandidateRoute | undefined,
  blockers: string[],
  strictSignals: string[],
  entryLinks: string[]
) {
  const laneBonus: Record<LinkbuildingRepairLane, number> = {
    queue_ready: 100_000,
    browser_check: 70_000,
    scenario_repair: 50_000,
    legacy_repair: 40_000,
    unscanned: 30_000,
    low_signal_manual: 10_000,
    captcha_review: -10_000,
    policy_blocked: -30_000,
    already_runnable: -100_000
  };
  let score = candidate.priority + laneBonus[lane];
  if (route === "test_ready") score += 5_000;
  if (entryLinks.length > 0) score += 2_500;
  if (!candidate.requiresEmail) score += 1_500;
  if (candidate.supportsAnchor) score += 1_000;
  if (candidate.requiresCaptcha) score -= 5_000;
  score -= blockers.length * 150;
  score -= strictSignals.length * 5_000;
  return score;
}

function recommendedAction(lane: LinkbuildingRepairLane) {
  switch (lane) {
    case "queue_ready":
      return "Queue one controlled candidate smoke test, then promote only after the worker records a succeeded placement.";
    case "browser_check":
      return "Re-run browser intake directly against the discovered signup URL or add a site-specific registration trigger before queueing smoke.";
    case "scenario_repair":
      return "Repair the generated scenario/registration map selectors, then re-run a one-site smoke.";
    case "legacy_repair":
      return "Re-scan the legacy broken site with blocker persistence before deciding whether it can return to candidate repair.";
    case "unscanned":
      return "Run browser intake scan for this domain before creating a candidate test batch.";
    case "captcha_review":
      return "Keep out of automation unless a human explicitly allowlists CAPTCHA handling for this domain.";
    case "policy_blocked":
      return "Keep out of the production SEO pool unless the policy signal is manually cleared.";
    case "already_runnable":
      return "No repair required for pool expansion.";
    case "low_signal_manual":
      return "Manual inspection required; current signals are too weak for automated smoke.";
  }
}

function chooseRoute(scanRoute: SiteCandidateRoute | undefined, analysisRoute: SiteCandidateRoute | undefined) {
  if (!scanRoute) return analysisRoute;
  if (!analysisRoute) return scanRoute;
  const rank: Record<SiteCandidateRoute, number> = {
    test_ready: 6,
    needs_browser_check: 5,
    manual_retry: 4,
    captcha_review: 3,
    blocked_policy: 2,
    active_candidate: 1
  };
  return rank[scanRoute] >= rank[analysisRoute] ? scanRoute : analysisRoute;
}

function groupByDomain(candidates: LinkbuildingRepairIntakeCandidate[]) {
  const grouped = new Map<string, LinkbuildingRepairIntakeCandidate[]>();
  for (const candidate of candidates) {
    const bucket = grouped.get(candidate.domain) ?? [];
    bucket.push(candidate);
    grouped.set(candidate.domain, bucket);
  }
  for (const bucket of grouped.values()) {
    bucket.sort((a, b) => toTime(b.createdAt) - toTime(a.createdAt));
  }
  return grouped;
}

function groupScanRows(rows: LinkbuildingRepairScanRow[]) {
  const grouped = new Map<string, LinkbuildingRepairScanRow[]>();
  for (const row of rows) {
    const bucket = grouped.get(row.domain) ?? [];
    bucket.push(row);
    grouped.set(row.domain, bucket);
  }
  return grouped;
}

function domainsForLane(rows: LinkbuildingRepairBacklogRow[], lane: LinkbuildingRepairLane, limit: number) {
  return rows
    .filter((row) => row.lane === lane)
    .slice(0, limit)
    .map((row) => row.domain);
}

function isRealExternalRunnableSite(site: LinkbuildingRepairSite, now: Date) {
  return (
    !isHarnessSite(site) &&
    site.status === "active" &&
    site.automationAllowed &&
    site.executorType === "playwright" &&
    (!site.disabledUntil || new Date(site.disabledUntil).getTime() <= now.getTime()) &&
    site.scenarios.some((scenario) => scenario.status === "active" && scenario.lastSmokeStatus === "succeeded")
  );
}

function isHarnessSite(site: LinkbuildingRepairSite) {
  return /^mvp2-\d+\./.test(site.domain.toLowerCase());
}

function readAnalysisBlockers(analysis: unknown) {
  const blockers = readRecord(readRecord(analysis)?.registrationMap)?.blockers;
  if (!Array.isArray(blockers)) return [];
  return blockers.map((blocker) => readRecord(blocker)?.type).filter(isString);
}

function readEntryLinks(analysis: unknown) {
  const links = readRecord(readRecord(analysis)?.registrationMap)?.discoveredEntryLinks;
  if (!Array.isArray(links)) return [];
  return links.map((link) => readRecord(link)?.url).filter(isString);
}

function deriveSignals(analysis: unknown) {
  return analysis ? deriveSiteCandidateStrictSignalsFromAnalysis(analysis) : [];
}

function initializeLaneCounts(): Record<LinkbuildingRepairLane, number> {
  return {
    already_runnable: 0,
    queue_ready: 0,
    browser_check: 0,
    scenario_repair: 0,
    legacy_repair: 0,
    unscanned: 0,
    captcha_review: 0,
    policy_blocked: 0,
    low_signal_manual: 0
  };
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function unique(values: string[]) {
  return [...new Set(values.filter(isString))];
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function toTime(value: Date | string | undefined) {
  if (!value) return 0;
  return new Date(value).getTime();
}
