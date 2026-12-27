import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { SiteContractSchema, type SiteContract } from "./platform-domain";

export type FirstLiveCanaryType = "EXISTING_ACCOUNT_CLEAN_LOGIN_PLACEMENT" | "NEW_REGISTRATION_FULL_FLOW" | "API_ONLY";
export type FirstLiveReadinessStatus = "READY_NOW" | "COMPLETABLE_BY_DISCOVERY" | "NO_SAFE_FIRST_LIVE_CANDIDATE";

type ReadinessCandidate = {
  siteId: string; domain: string; canaryType: FirstLiveCanaryType; score: number; scoreBreakdown: Record<string, number>;
  policy: { allowed: boolean; source: string | null }; account: { confirmed: boolean; mailboxReady: boolean };
  proxyRequired: boolean; captcha: Array<{ state: string; verificationLevel: string; reason: string }>;
  exactAdapter: boolean; loginAssertion: boolean; placementSurface: boolean; placementAssertion: boolean; publicVerification: boolean;
  expectedActions: string[]; expectedCostUsd: number; hardBlockers: string[]; missingContractComponents: string[];
  discovery: { eligible: boolean; mode: "authenticated_read_only" | null; estimatedCostUsd: number; nextApproval: string | null; completionChance: "high" | "medium" | "low" };
  recommendation: "ready_now" | "completable_by_discovery" | "reject";
};
type SiteReadModel = {
  id: string; domain: string; automationAllowed: boolean; requiresCaptcha: boolean; requiresProxy: boolean; disabledUntil: Date | null;
  accountCredentials: Array<{ status: string; confirmedAt: Date | null; secretRef: string | null; emailAccount: { status: string; secretRef: string | null } | null }>;
  permissionEvidence: Array<{ scope: string[]; registrySource: string; evidenceType: string }>;
  placements: Array<{ publicLinkClass: string | null; publicLinkVerifiedAt: Date | null }>;
  platformAccounts: Array<{ cleanLoginPassed: boolean }>;
  discoveryRuns: Array<{ status: string; failureCategory: string | null }>;
  jobs: Array<{ status: string; purpose: string; finalReason: string | null }>;
};

/** Pure DB-only selection. It cannot create an Adapter, approval, plan, run, or job. */
@Injectable()
export class PlatformFirstLiveCandidateService {
  constructor(private readonly prisma: PrismaService) {}

  async rank(limit = 5) {
    const now = new Date();
    const [sites, bindings] = await Promise.all([
      this.prisma.site.findMany({
        where: { status: { notIn: ["archived", "broken"] } },
        select: {
          id: true, domain: true, status: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true,
          accountCredentials: { select: { status: true, confirmedAt: true, secretRef: true, emailAccount: { select: { status: true, secretRef: true } } } },
          permissionEvidence: { where: { revokedAt: null, OR: [{ validUntil: null }, { validUntil: { gt: now } }] }, select: { scope: true, registrySource: true, evidenceType: true } },
          placements: { select: { publicLinkClass: true, publicLinkVerifiedAt: true } },
          platformAccounts: { select: { cleanLoginPassed: true } },
          discoveryRuns: { select: { status: true, failureCategory: true }, take: 1, orderBy: { createdAt: "desc" } },
          jobs: { select: { status: true, purpose: true, finalReason: true }, take: 20, orderBy: { createdAt: "desc" } }
        }
      }),
      this.prisma.adapterPlatformBinding.findMany({
        where: { adapter: { type: "exact", status: { in: ["canary", "production"] } } },
        include: { adapter: { select: { id: true, status: true } }, adapterVersion: { select: { id: true, contract: true } }, siteContract: { select: { contract: true } } }
      })
    ]);
    const bindingByDomain = new Map(bindings.sort((a, b) => b.confidence - a.confidence).map((binding) => [binding.domain, binding]));
    const candidates = sites.map((site) => this.assess(site, bindingByDomain.get(site.domain), now));
    const shortlisted = candidates.filter((candidate) => candidate.hardBlockers.length === 0).sort(compare).slice(0, clamp(limit));
    const completableByDiscovery = candidates.filter((candidate) => candidate.discovery.eligible).sort(compareDiscovery).slice(0, clamp(limit));
    const futureCandidates = candidates.filter((candidate) => candidate.policy.allowed && candidate.account.confirmed && candidate.captcha.length === 0).sort(compareDiscovery).slice(0, clamp(limit));
    const excluded = candidates.filter((candidate) => candidate.hardBlockers.length > 0).sort((a, b) => a.hardBlockers.length - b.hardBlockers.length || compare(a, b)).slice(0, 10);
    const gateCounts = {
      inspected: candidates.length,
      afterPolicy: candidates.filter((candidate) => !candidate.hardBlockers.some((item) => item.startsWith("policy_") || item.startsWith("automation_"))).length,
      afterAccount: candidates.filter((candidate) => !candidate.hardBlockers.some((item) => item.startsWith("account_") || item.startsWith("mailbox_"))).length,
      afterHumanGate: candidates.filter((candidate) => !candidate.hardBlockers.some((item) => item.startsWith("human_gate_") || item.startsWith("captcha_"))).length,
      afterExactAdapter: candidates.filter((candidate) => !candidate.hardBlockers.includes("reviewed_exact_adapter_missing")).length,
      afterAssertions: candidates.filter((candidate) => !candidate.hardBlockers.some((item) => item.includes("assertion") || item.includes("surface") || item.includes("public_verification"))).length,
      eligible: shortlisted.length,
      readyNow: shortlisted.length,
      completableByDiscovery: completableByDiscovery.length
    };
    const winner = shortlisted[0] ?? null;
    return {
      status: winner ? "READY_NOW" as FirstLiveReadinessStatus : completableByDiscovery.length ? "COMPLETABLE_BY_DISCOVERY" as FirstLiveReadinessStatus : "NO_SAFE_FIRST_LIVE_CANDIDATE" as FirstLiveReadinessStatus,
      gateCounts, readyNow: shortlisted, completableByDiscovery, futureCandidates, shortlist: shortlisted, nearestExcluded: excluded,
      winner,
      preparedPlan: winner ? preparedPlan(winner) : null,
      sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, execution: 0, plansPersisted: 0 }
    };
  }

  private assess(site: SiteReadModel, binding: { adapterVersion: { contract: unknown } | null; siteContract: { contract: unknown } | null } | undefined, now: Date): ReadinessCandidate {
    const credential = site.accountCredentials.find((item) => item.status === "confirmed" && Boolean(item.confirmedAt) && Boolean(item.secretRef) && item.emailAccount?.status !== "disabled" && Boolean(item.emailAccount?.secretRef));
    const activePermission = site.permissionEvidence.find((item) => item.scope.includes("automation:execute"));
    const latestDiscovery = site.discoveryRuns[0];
    const loginRequiresReview = latestDiscovery?.status === "HUMAN_REQUIRED" && latestDiscovery.failureCategory === "login_failed";
    const contract = parseContract(binding?.adapterVersion?.contract ?? binding?.siteContract?.contract);
    const publicHistoricalEvidence = site.placements.some((placement) => Boolean(placement.publicLinkClass && placement.publicLinkVerifiedAt));
    const hasHistoricalSuccess = site.jobs.some((job) => job.status === "succeeded") || publicHistoricalEvidence || site.platformAccounts.some((account) => account.cleanLoginPassed);
    const loginAssertion = Boolean(contract?.loginFlow?.successAssertions.length || contract?.successAssertions.login.length);
    const placementSurface = Boolean(contract?.entrypoints.placement && contract.flows.placement);
    const placementAssertion = Boolean(contract?.successAssertions.placement.length);
    const publicVerification = Boolean(contract?.flows.publicVerification && contract.successAssertions.publicPage.length);
    const blockers: string[] = [];
    if (site.disabledUntil && site.disabledUntil > now) blockers.push("active_cooldown_or_ban");
    if (!site.automationAllowed || !activePermission) blockers.push("policy_current_explicit_approval_missing");
    if (site.requiresCaptcha) blockers.push("captcha_confirmed_or_site_required");
    if (loginRequiresReview) blockers.push("existing_account_login_requires_review");
    if (!credential) blockers.push("account_confirmed_credential_missing");
    if (credential?.emailAccount && !["available", "reserved", "used"].includes(credential.emailAccount.status)) blockers.push("mailbox_unavailable");
    if (!binding) blockers.push("reviewed_exact_adapter_missing");
    if (!contract?.loginFlow) blockers.push("production_login_path_missing");
    if (!loginAssertion) blockers.push("production_login_assertion_missing");
    if (!placementSurface) blockers.push("placement_surface_missing");
    if (!placementAssertion) blockers.push("placement_assertion_missing");
    if (!publicVerification) blockers.push("public_verification_path_missing");
    const missingContractComponents = blockers.filter((item) => [
      "placement_surface_missing", "placement_assertion_missing", "public_verification_path_missing"
    ].includes(item));
    const discoveryEligible = Boolean(
      activePermission && site.automationAllowed && credential &&
      binding && contract?.loginFlow && loginAssertion && missingContractComponents.length > 0 &&
      blockers.every((item) => missingContractComponents.includes(item))
    );
    const scoreBreakdown = {
      policyAllowed: activePermission && site.automationAllowed ? 18 : 0,
      confirmedAccount: credential ? 20 : 0,
      exactLoginMapping: contract?.loginFlow ? 15 : 0,
      placementSurfaceObserved: placementSurface ? 15 : 0,
      productionLoginAssertionObserved: loginAssertion ? 8 : 0,
      publicSuccessAssertionObserved: contract?.successAssertions.publicPage.length ? 8 : 0,
      publicVerificationAvailable: publicVerification ? 8 : 0,
      mailboxReady: credential ? 4 : 0,
      historicalSuccess: hasHistoricalSuccess ? 4 : 0
    };
    const score = blockers.length ? 0 : Object.values(scoreBreakdown).reduce((total, value) => total + value, 0);
    return {
      siteId: site.id, domain: site.domain, canaryType: "EXISTING_ACCOUNT_CLEAN_LOGIN_PLACEMENT", score, scoreBreakdown,
      policy: { allowed: Boolean(activePermission && site.automationAllowed), source: activePermission?.registrySource ?? null },
      account: { confirmed: Boolean(credential), mailboxReady: Boolean(credential) }, proxyRequired: site.requiresProxy,
      captcha: [],
      exactAdapter: Boolean(binding), loginAssertion, placementSurface, placementAssertion, publicVerification,
      expectedActions: contract ? expectedActions(contract) : [], expectedCostUsd: .25, hardBlockers: blockers, missingContractComponents,
      discovery: {
        eligible: discoveryEligible,
        mode: discoveryEligible ? "authenticated_read_only" : null,
        estimatedCostUsd: .01,
        nextApproval: discoveryEligible ? "operator_approval_for_authenticated_read_only_discovery" : null,
        completionChance: discoveryEligible && missingContractComponents.length <= 2 ? "high" : discoveryEligible ? "medium" : "low"
      },
      recommendation: blockers.length === 0 ? "ready_now" : discoveryEligible ? "completable_by_discovery" : "reject"
    };
  }
}

function parseContract(value: unknown): SiteContract | null { const parsed = SiteContractSchema.safeParse(value); return parsed.success ? parsed.data : null; }
function expectedActions(contract: SiteContract) { return ["fresh_clean_login", "one_placement", "unauthenticated_public_verification", "evidence_persist", "stop"].filter((item) => item !== "fresh_clean_login" || Boolean(contract.loginFlow)); }
function compare(a: ReadinessCandidate, b: ReadinessCandidate) { return b.score - a.score || a.domain.localeCompare(b.domain); }
function compareDiscovery(a: ReadinessCandidate, b: ReadinessCandidate) { return Number(b.discovery.eligible) - Number(a.discovery.eligible) || b.scoreBreakdown.exactLoginMapping - a.scoreBreakdown.exactLoginMapping || a.missingContractComponents.length - b.missingContractComponents.length || a.domain.localeCompare(b.domain); }
function clamp(limit: number) { return Math.min(5, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 5)); }
function preparedPlan(candidate: ReadinessCandidate) { return { status: "PREPARED_NOT_APPROVED", persisted: false, domain: candidate.domain, siteId: candidate.siteId, canaryType: candidate.canaryType, actions: candidate.expectedActions, budgetMaxUsd: candidate.expectedCostUsd, maxRetries: 0, maxAccounts: 1, maxPlacementAttempts: 1, approvalsRequired: ["current_policy_approval", "operator_start_approval"], rollback: ["stop_after_current_stage", "preserve_evidence", "do_not_resubmit_on_ambiguity"] }; }
