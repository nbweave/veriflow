export interface CrowdQueuePlanLike {
  id: string;
  status: string;
  selectedOpportunityId?: string | null;
  selectedDraftRevisionId?: string | null;
  activeApprovalId?: string | null;
}

export interface CrowdOpportunityLike {
  id: string;
  status: string;
  recommendedAction: string;
  relevanceScore?: number | null;
  confidence?: number | null;
}

export interface CrowdPlanCreationSelection {
  projectId?: string | null;
  projectRunId?: string | null;
  targetLinkId?: string | null;
  siteId?: string | null;
}

export const CROWD_STATUS_LABELS: Record<string, string> = {
  collecting: "Поиск контекста",
  drafted: "Текст требует исправлений",
  awaiting_approval: "Ожидает решения",
  approved: "Согласовано",
  queue_pending: "Создание задания",
  queued: "В очереди",
  running: "Публикация выполняется",
  pending_moderation: "Ожидает модерации",
  verified: "Ссылка подтверждена",
  failed: "Ошибка публикации",
  adapter_repair: "Требуется ремонт адаптера",
  removed: "Ссылка удалена",
  rejected: "Отклонено",
  changes_requested: "Запрошены изменения",
  expired: "Согласование истекло",
  revoked: "Согласование отозвано",
  cancelled: "Отменено",
  manual_review: "Ручная проверка"
};

export function crowdStatusLabel(status: string) {
  return CROWD_STATUS_LABELS[status] ?? status;
}

export function crowdQueueCounts(plans: CrowdQueuePlanLike[]) {
  return {
    total: plans.length,
    awaiting: plans.filter((plan) => plan.status === "awaiting_approval").length,
    collecting: plans.filter((plan) => ["collecting", "drafted", "changes_requested", "manual_review"].includes(plan.status)).length,
    approved: plans.filter((plan) => ["approved", "queue_pending", "queued", "running", "pending_moderation", "verified"].includes(plan.status)).length
  };
}

export function selectPrimaryOpportunity<T extends CrowdOpportunityLike>(
  opportunities: T[],
  selectedOpportunityId?: string | null
): T | null {
  const selected = opportunities.find((opportunity) => opportunity.id === selectedOpportunityId);
  if (selected) return selected;
  return [...opportunities].sort((left, right) => {
    const eligible = Number(right.status === "eligible") - Number(left.status === "eligible");
    const action = actionPriority(right.recommendedAction) - actionPriority(left.recommendedAction);
    return eligible || action || (right.relevanceScore ?? 0) - (left.relevanceScore ?? 0)
      || (right.confidence ?? 0) - (left.confidence ?? 0);
  })[0] ?? null;
}

export function canCollectCrowdPlan(plan: CrowdQueuePlanLike, canManage: boolean) {
  return canManage && !["rejected", "cancelled"].includes(plan.status);
}

export function canCreateCrowdPlan(selection: CrowdPlanCreationSelection, canManage: boolean) {
  return canManage && [
    selection.projectId,
    selection.projectRunId,
    selection.targetLinkId,
    selection.siteId
  ].every((value) => Boolean(value?.trim()));
}

export function canCreateCrowdDraft(plan: CrowdQueuePlanLike, opportunity: CrowdOpportunityLike | null, canManage: boolean) {
  return canManage
    && !["rejected", "cancelled"].includes(plan.status)
    && opportunity?.status === "eligible"
    && ["reply_existing", "create_topic"].includes(opportunity.recommendedAction);
}

export function canDecideCrowdPlan(plan: CrowdQueuePlanLike, canManage: boolean) {
  return canManage && Boolean(plan.selectedDraftRevisionId) && !["rejected", "cancelled"].includes(plan.status);
}

export function canQueueCrowdPlan(
  plan: CrowdQueuePlanLike,
  capabilities: { queueEnabled?: boolean } | null | undefined,
  canManage: boolean
) {
  return canManage && ["approved", "queue_pending"].includes(plan.status) && Boolean(plan.activeApprovalId) && capabilities?.queueEnabled === true;
}

export function canCancelCrowdPlan(plan: CrowdQueuePlanLike, executionOwner: "crowd" | "vnext", canManage: boolean) {
  return canManage && executionOwner === "crowd" && plan.status !== "cancelled";
}

function actionPriority(action: string) {
  if (action === "reply_existing") return 2;
  if (action === "create_topic") return 1;
  return 0;
}
