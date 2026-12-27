import type { PrismaService } from "../prisma/prisma.service";

const CURRENT_EVIDENCE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;

export type First10PortfolioCandidate = {
  domain: string;
  siteId: string;
  status: "READY" | "QUALIFICATION_REQUIRED" | "EXCLUDED";
  accountPath: "EXISTING_ACCOUNT_CONFIRMED";
  currentLoginReadiness: "PROVEN_CURRENT" | "HISTORICAL_ONLY" | "UNPROVEN";
  placementFamily: string;
  commitMechanism: string | null;
  publicIdentity: string | null;
  legacyEvidence: { succeededPlacements: number; publicClassifiedPlacements: number; cleanLoginAccounts: number };
  currentEvidence: { readonlyAttemptId: string | null; observedAt: string | null; readyWithCurrentRuntime: boolean; writableWebsiteTarget: boolean };
  estimatedSuccessConfidence: number;
  exactRemainingRisk: string[];
};

/** Read-only production projection. It performs one SELECT graph and cannot
 * create a run, approval, browser context, queue job, credential, or mutation. */
export async function buildFirst10Portfolio(prisma: PrismaService, limit = 50, now = new Date()) {
  const sites = await prisma.site.findMany({
    where: { accountCredentials: { some: { status: "confirmed", confirmedAt: { not: null }, emailAccount: { status: { not: "disabled" } } } } },
    select: {
      id: true, domain: true, status: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true,
      accountCredentials: { where: { status: "confirmed", confirmedAt: { not: null }, emailAccount: { status: { not: "disabled" } } }, select: { id: true }, take: 1 },
      permissionEvidence: { where: { revokedAt: null, scope: { has: "automation:execute" }, OR: [{ validUntil: null }, { validUntil: { gt: now } }] }, select: { id: true }, take: 1 },
      platformAccounts: { where: { cleanLoginPassed: true }, select: { id: true, cleanLoginCheckedAt: true }, orderBy: { cleanLoginCheckedAt: "desc" } },
      placements: { where: { status: "succeeded" }, select: { publicLinkClass: true, publicLinkVerifiedAt: true } },
      placementConveyorAttempts: { where: { status: "TERMINAL" }, select: { id: true, outcome: true, blockerCode: true, blockerDetail: true, accountProven: true, placementWrites: true, finishedAt: true }, orderBy: { finishedAt: "desc" }, take: 10 },
      loginEntrypointEvidence: { select: { normalizedPath: true, observedAt: true }, orderBy: { observedAt: "desc" }, take: 1 }
    }
  });
  const assessed = sites.map((site) => assess(site, now));
  const ranked = diversify(assessed.sort(compare), Math.min(100, Math.max(10, Math.floor(limit))));
  return {
    generatedAt: now.toISOString(),
    inspected: sites.length,
    candidateCount: ranked.length,
    readyCount: ranked.filter((item) => item.status === "READY").length,
    familyCount: new Set(ranked.filter((item) => item.status === "READY").map((item) => item.placementFamily)).size,
    candidates: ranked,
    sideEffects: { databaseWrites: 0, browserContexts: 0, networkRequests: 0, loginSubmits: 0, placementWrites: 0, aiCalls: 0 }
  };
}

function assess(site: {
  id: string; domain: string; status: string; automationAllowed: boolean; requiresCaptcha: boolean; requiresProxy: boolean; disabledUntil: Date | null;
  accountCredentials: Array<{ id: string }>; permissionEvidence: Array<{ id: string }>;
  platformAccounts: Array<{ id: string; cleanLoginCheckedAt: Date | null }>;
  placements: Array<{ publicLinkClass: string | null; publicLinkVerifiedAt: Date | null }>;
  placementConveyorAttempts: Array<{ id: string; outcome: string | null; blockerCode: string | null; blockerDetail: unknown; accountProven: boolean; placementWrites: number; finishedAt: Date | null }>;
  loginEntrypointEvidence: Array<{ normalizedPath: string; observedAt: Date }>;
}, now: Date): First10PortfolioCandidate {
  const latestReadonly = site.placementConveyorAttempts.find((attempt) => attempt.outcome === "READONLY_DISCOVERY_COMPLETE");
  const detail = record(latestReadonly?.blockerDetail);
  const fresh = Boolean(latestReadonly?.finishedAt && now.getTime() - latestReadonly.finishedAt.getTime() <= CURRENT_EVIDENCE_MAX_AGE_MS);
  const readyWithCurrentRuntime = fresh && detail.readyWithCurrentRuntime === true;
  const writableWebsiteTarget = fresh && detail.writableWebsiteTarget === true;
  const currentRuntimeSupport = detail.currentRuntimeSupport === "SUPPORTED";
  const publicIdentity = safeEnum(detail.publicIdentityReadiness);
  const placementFamily = safeEnum(detail.placementPattern) ?? "UNCLASSIFIED";
  const commitMechanism = safeEnum(detail.commitMechanism);
  const risks: string[] = [];
  if (!site.automationAllowed || !site.permissionEvidence.length) risks.push("CURRENT_EXECUTION_AUTHORITY_MISSING");
  if (!["active", "candidate"].includes(site.status)) risks.push("SITE_STATUS_NOT_EXECUTABLE");
  if (site.disabledUntil && site.disabledUntil > now) risks.push("SITE_COOLDOWN_ACTIVE");
  if (site.requiresCaptcha) risks.push("CURRENT_CAPTCHA_REQUIRED");
  if (site.requiresProxy) risks.push("CURRENT_PROXY_REQUIRED");
  if (!site.accountCredentials.length) risks.push("CONFIRMED_ACCOUNT_MISSING");
  if (!latestReadonly || !fresh) risks.push("CURRENT_AUTHENTICATED_DISCOVERY_MISSING");
  if (!latestReadonly?.accountProven) risks.push("CURRENT_CLEAN_LOGIN_NOT_PROVEN");
  if (!writableWebsiteTarget) risks.push("CURRENT_WRITABLE_WEBSITE_NOT_PROVEN");
  if (!currentRuntimeSupport || !commitMechanism) risks.push("CURRENT_COMMIT_MECHANISM_UNSUPPORTED");
  if (!publicIdentity || !["CURRENT_ACCOUNT_BOUND", "SAME_ACCOUNT_HISTORICAL_CONFIRMED"].includes(publicIdentity)) risks.push("PUBLIC_IDENTITY_UNBOUND");
  if (latestReadonly?.placementWrites) risks.push("READONLY_EVIDENCE_CONTAINS_MUTATION");
  const policyBlockers = risks.filter((risk) => /AUTHORITY|STATUS|COOLDOWN|CAPTCHA|PROXY|HUMAN_GATE|ACCOUNT_MISSING|CONTAINS_MUTATION/u.test(risk));
  const status = policyBlockers.length ? "EXCLUDED" : risks.length ? "QUALIFICATION_REQUIRED" : "READY";
  const publicClassifiedPlacements = site.placements.filter((placement) => placement.publicLinkClass && placement.publicLinkVerifiedAt).length;
  const score = Math.max(0, Math.min(99,
    20 + (site.platformAccounts.length ? 12 : 0) + (site.placements.length ? 10 : 0) + (publicClassifiedPlacements ? 10 : 0) +
    (fresh && latestReadonly?.accountProven ? 18 : 0) + (writableWebsiteTarget ? 10 : 0) + (currentRuntimeSupport ? 10 : 0) + (publicIdentity ? 8 : 0) - risks.length * 5
  ));
  return {
    domain: site.domain, siteId: site.id, status, accountPath: "EXISTING_ACCOUNT_CONFIRMED",
    currentLoginReadiness: fresh && latestReadonly?.accountProven ? "PROVEN_CURRENT" : site.platformAccounts.length ? "HISTORICAL_ONLY" : "UNPROVEN",
    placementFamily, commitMechanism, publicIdentity,
    legacyEvidence: { succeededPlacements: site.placements.length, publicClassifiedPlacements, cleanLoginAccounts: site.platformAccounts.length },
    currentEvidence: { readonlyAttemptId: latestReadonly?.id ?? null, observedAt: latestReadonly?.finishedAt?.toISOString() ?? site.loginEntrypointEvidence[0]?.observedAt.toISOString() ?? null, readyWithCurrentRuntime, writableWebsiteTarget },
    estimatedSuccessConfidence: score,
    exactRemainingRisk: risks
  };
}

function diversify(items: First10PortfolioCandidate[], limit: number) {
  const selected: First10PortfolioCandidate[] = [];
  const seen = new Set<string>();
  for (const item of items) if (item.status === "READY" && !seen.has(item.placementFamily)) { selected.push(item); seen.add(item.placementFamily); if (selected.length === limit) return selected; }
  for (const item of items) if (!selected.includes(item)) { selected.push(item); if (selected.length === limit) break; }
  return selected;
}
function compare(left: First10PortfolioCandidate, right: First10PortfolioCandidate) { const rank = { READY: 2, QUALIFICATION_REQUIRED: 1, EXCLUDED: 0 }; return rank[right.status] - rank[left.status] || right.estimatedSuccessConfidence - left.estimatedSuccessConfidence || left.domain.localeCompare(right.domain); }
function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function safeEnum(value: unknown) { return typeof value === "string" && /^[A-Z0-9_:.-]{1,128}$/u.test(value) ? value : null; }
