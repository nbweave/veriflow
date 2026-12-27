export type ProjectLifecycleAction = "start" | "pause" | "resume" | "stop";
export type ProjectRole = "admin" | "operator" | "viewer";

export interface ProjectQualificationCandidate {
  siteId: string;
  domain: string;
  admitted: boolean;
  blocker: string | null;
  accountCapability: string;
  readyNow: boolean;
  boundedUnknownCandidate: boolean;
  routeBlocker: string | null;
  routePreview: {
    route: "KNOWN" | "UNKNOWN";
    reasonCode: string;
    adapterVersionId?: string;
    executorKind?: string;
    accountRouteKind?: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
  } | null;
  candidateCanary: {
    candidateCanaryAuthorityId: string;
    candidateApprovalHash: string;
    candidateId: string;
    candidateRef: string;
    candidateHash: string;
    candidateReleaseSha: string;
    candidatePermissionEvidenceId: string;
    expiresAt: string;
    maxBudgetUsd: number;
    maxRegistrationSubmissions: 0 | 1;
    maxCaptchaSolves: 0 | 1 | 2;
    registrationRoutePresent: boolean;
  } | null;
  costForecast: {
    status: "READY" | "BLOCKED";
    minimumUsd: number;
    expectedUsd: number;
    safeMaximumUsd: number | null;
    blockers: string[];
    quotes: Array<{
      category: "ai" | "browser" | "proxy" | "captcha" | "mailbox";
      provider: string;
      sku: string;
      tariffVersion: string;
      basis: string;
      state: "FREE" | "KNOWN" | "UNKNOWN";
      minimumUsd: number;
      expectedUsd: number;
      safeMaximumUsd: number | null;
      blocker: string | null;
    }>;
  } | null;
}

export interface ProjectQualificationPreview {
  projectId: string;
  placementPolicy: string;
  remainingLinks: number;
  budget: {
    maximumUsd: number;
    spentUsd: number;
    reservedUsd: number;
    remainingUsd: number;
    nextCanaryMaxUsd: number;
    breakdown: {
      aiUsd: number;
      browserUsd: number;
      proxyUsd: number;
      captchaUsd: number;
      mailboxUsd: number;
      otherUsd: number;
    };
  };
  targetLink: {
    id: string;
    url: string;
    linkFormat: string;
  } | null;
  runtime: {
    apiBrowserExecutionEnabled: boolean;
    workerBrowserExecutionEnabled: boolean;
    workerFulfillmentConsumerRunning: boolean;
    workerHeartbeatReady: boolean;
    ready: boolean;
    blockers: string[];
  };
  counts: {
    pool: number;
    admitted: number;
    rejected: number;
    readyNow: number;
    boundedUnknown: number;
    routeScanned: number;
    routeScanTruncated: boolean;
  };
  candidates: ProjectQualificationCandidate[];
}

export const PROJECT_CANARY_BOUNDS = Object.freeze({
  perDomainAiBudgetUsd: 0.26,
  globalAiBudgetUsd: 0.26,
  maxRegistrationSubmissions: 1 as const,
  maxCaptchaSolves: 1 as const,
  maxPlacementMutations: 1 as const,
  maxBusinessRetries: 0 as const
});

export function suggestedProjectMaxBudgetUsd(requiredLinks: number): number {
  if (!Number.isFinite(requiredLinks) || requiredLinks < 1) return 0.26;
  return Math.min(100, Math.max(0.26, Number((Math.floor(requiredLinks) * 0.26).toFixed(6))));
}

export function buildProjectCanaryEnvelope(preview: ProjectQualificationPreview) {
  if (!preview.runtime.ready || preview.counts.readyNow < 1 || !preview.targetLink?.id) return null;
  const approved = preview.candidates.find((item) =>
    item.readyNow
    && item.routePreview?.route === "KNOWN"
    && item.routePreview.reasonCode === "VNEXT_SEMANTIC_ADAPTER_READY"
    && Boolean(item.routePreview.adapterVersionId)
    && item.routePreview.executorKind === "BOUNDED_ADAPTIVE_AGENT"
  );
  if (approved) {
    if (!Number.isFinite(preview.budget.nextCanaryMaxUsd) || preview.budget.nextCanaryMaxUsd < .01 || preview.budget.nextCanaryMaxUsd > .26) return null;
    return {
      canary: {
        authorityKind: "APPROVED_ADAPTER" as const,
        domain: approved.domain,
        adapterVersionId: approved.routePreview!.adapterVersionId!,
        targetLinkId: preview.targetLink.id,
        ...PROJECT_CANARY_BOUNDS,
        perDomainAiBudgetUsd: preview.budget.nextCanaryMaxUsd,
        globalAiBudgetUsd: preview.budget.nextCanaryMaxUsd,
        maxRegistrationSubmissions: approved.routePreview!.accountRouteKind === "FRESH_REGISTRATION" ? 1 as const : 0 as const,
      }
    };
  }
  const candidate = preview.candidates.find((item) => item.readyNow
    && item.routePreview?.route === "UNKNOWN"
    && ["NO_EXACT_ADAPTER", "EXACT_ADAPTER_NOT_EXECUTABLE"].includes(item.routePreview.reasonCode)
    && item.routePreview.executorKind === "BOUNDED_ADAPTIVE_AGENT"
    && Boolean(item.candidateCanary));
  if (!candidate?.candidateCanary || !Number.isFinite(candidate.candidateCanary.maxBudgetUsd)
    || candidate.candidateCanary.maxBudgetUsd < .01 || candidate.candidateCanary.maxBudgetUsd > .26) return null;
  return { canary: {
    authorityKind: "CANDIDATE_CANARY" as const,
    domain: candidate.domain,
    targetLinkId: preview.targetLink.id,
    candidateCanaryAuthorityId: candidate.candidateCanary.candidateCanaryAuthorityId,
    candidateApprovalHash: candidate.candidateCanary.candidateApprovalHash,
    candidateId: candidate.candidateCanary.candidateId,
    candidateRef: candidate.candidateCanary.candidateRef,
    candidateHash: candidate.candidateCanary.candidateHash,
    candidateReleaseSha: candidate.candidateCanary.candidateReleaseSha,
    candidatePermissionEvidenceId: candidate.candidateCanary.candidatePermissionEvidenceId,
    perDomainAiBudgetUsd: candidate.candidateCanary.maxBudgetUsd,
    globalAiBudgetUsd: candidate.candidateCanary.maxBudgetUsd,
    maxRegistrationSubmissions: candidate.candidateCanary.maxRegistrationSubmissions,
    maxCaptchaSolves: candidate.candidateCanary.maxCaptchaSolves,
    maxPlacementMutations: 1 as const,
    maxBusinessRetries: 0 as const,
  } };
}

const NEW_RUN_STATUSES = new Set([
  "draft",
  "stopped",
  "completed",
  "manual_review",
  "insufficient_sites"
]);

export function canManageProjects(role: ProjectRole | undefined): boolean {
  return role === "admin" || role === "operator";
}

export function projectLifecycleActions(status: string): ProjectLifecycleAction[] {
  if (NEW_RUN_STATUSES.has(status)) return ["start"];
  if (status === "paused") return ["resume", "stop"];
  if (["planning", "awaiting_approval", "queued", "running"].includes(status)) return ["pause", "stop"];
  return [];
}

export function projectLifecycleActionLabel(action: ProjectLifecycleAction, status: string): string {
  if (action === "start") return status === "draft" ? "Запустить" : "Новый запуск";
  if (action === "pause") return "Пауза";
  if (action === "resume") return "Продолжить";
  return "Остановить";
}
