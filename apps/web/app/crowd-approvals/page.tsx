"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  FileText,
  Plus,
  RefreshCcw,
  Search,
  ShieldCheck,
  X
} from "lucide-react";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge, type StatusTone } from "../../components/StatusBadge";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Input } from "../../components/ui/input";
import { apiFetch } from "../../lib/api";
import {
  canCancelCrowdPlan,
  canCollectCrowdPlan,
  canCreateCrowdPlan,
  canCreateCrowdDraft,
  canDecideCrowdPlan,
  canQueueCrowdPlan,
  crowdQueueCounts,
  crowdStatusLabel,
  selectPrimaryOpportunity
} from "./crowd-approvals-view-model";

type Role = "admin" | "operator" | "viewer";
type OpportunityAction = "reply_existing" | "create_topic" | "skip" | "manual_review";
type Decision = "approved" | "rejected" | "changes_requested";

interface CurrentUser {
  sub: string;
  role: Role;
}

interface QueuePlan {
  id: string;
  status: string;
  statusReason?: string | null;
  selectedOpportunityId?: string | null;
  selectedDraftRevisionId?: string | null;
  activeApprovalId?: string | null;
  seedUrl?: string | null;
  riskFlags: string[];
  createdAt: string;
  updatedAt: string;
  project: { id: string; number: string };
  site: { id: string; domain: string; status: string };
  targetLink: { id: string; url: string; anchor?: string | null; description?: string | null };
  opportunities: Opportunity[];
  draftRevisions: DraftRevision[];
  approvals: Approval[];
}

interface OpportunityObservation {
  id: string;
  title?: string | null;
  contextExcerpt?: string | null;
  language?: string | null;
  activityAt?: string | null;
  formAvailable: boolean;
  isLocked: boolean;
  moderationState?: string | null;
  contextHash: string;
  analyzerVersion: string;
  observedAt: string;
  evidence?: {
    collectorMode?: string;
    termsPolicy?: { observed?: boolean; url?: string; hash?: string };
    firstPost?: { excerpt?: string; contentHash?: string } | null;
    lastPost?: { excerpt?: string; contentHash?: string } | null;
    publicationCapability?: { replyAvailable?: boolean; topicAvailable?: boolean; writableFormObserved?: boolean };
    targetUrlAlreadyPresent?: boolean;
  } | null;
}

interface Opportunity {
  id: string;
  canonicalUrl: string;
  contextType: string;
  engine?: string | null;
  recommendedAction: OpportunityAction;
  status: string;
  relevanceScore?: number | null;
  confidence?: number | null;
  reasonCodes: string[];
  contextHash: string;
  termsPolicyHash: string;
  observedAt: string;
  sourceDiscoveryCandidateId?: string | null;
  observations?: OpportunityObservation[];
}

interface DraftEvaluation {
  passed?: boolean;
  failedReasonCodes?: string[];
  checks?: Array<{ code: string; passed: boolean }>;
}

interface DraftRevision {
  id: string;
  opportunityId: string;
  revision: number;
  action: OpportunityAction;
  title?: string | null;
  body: string;
  targetUrl: string;
  identityRef: string;
  contentHash: string;
  policyVersion: string;
  evaluation: DraftEvaluation;
  cost?: { currency?: string; total?: number; mode?: string } | null;
  generatorVersion?: string;
  createdAt: string;
}

interface Approval {
  id: string;
  opportunityId: string;
  draftRevisionId: string;
  decision: Decision;
  snapshotHash: string;
  scenarioVersion?: number | null;
  permissionEvidenceId?: string | null;
  termsPolicyHash: string;
  policyVersion: string;
  expiresAt?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
  comment?: string | null;
  createdAt: string;
  operator?: { id: string; email: string };
}

interface DispatchOutbox {
  id: string;
  state: "blocked" | "ready" | "dispatching" | "dispatched" | "cancelled" | "dead_letter";
  adapterKey?: string | null;
  action: OpportunityAction;
  snapshotHash: string;
  dedupeKey: string;
  blockedReasons: string[];
  attemptCount: number;
  availableAt?: string | null;
  jobId?: string | null;
  queueDeliveredAt?: string | null;
  mutationStartedAt?: string | null;
  reconcileRequiredAt?: string | null;
  dispatchedAt?: string | null;
  lastError?: string | null;
  createdAt: string;
}

interface VerificationCheck {
  id: string;
  status: "pending_moderation" | "public" | "missing" | "removed" | "manual_review";
  attempt: number;
  permalink?: string | null;
  externalPostId?: string | null;
  expectedLinkFound: boolean;
  reason?: string | null;
  checkedAt: string;
}

interface PlanDetail extends QueuePlan {
  site: QueuePlan["site"] & {
    availableAccounts: Array<{ id: string; identityRef: string; email: string; status: string }>;
  };
  project: QueuePlan["project"] & { targetUrl?: string; status?: string; placementWorkflow?: string };
  projectRun: { id: string; status: string; sequence: number; executionOwner: "crowd" | "vnext" };
  capabilities: { shadowMode: boolean; externalWriteEnabled: boolean; queueEnabled: boolean; dispatchEnabled: boolean };
  opportunities: Opportunity[];
  draftRevisions: DraftRevision[];
  approvals: Approval[];
  dispatchOutbox: DispatchOutbox[];
  verificationChecks: VerificationCheck[];
}

interface CollectResponse {
  accepted: true;
  replayed: boolean;
  planId: string;
  status: string;
}

interface PlanningOptions {
  projects: Array<{
    id: string;
    number: string;
    status: string;
    placementWorkflow: string;
    canCreatePlanningRun: boolean;
    targetLinks: Array<{ id: string; url: string; anchor?: string | null; description?: string | null }>;
    runs: Array<{ id: string; sequence: number; status: string; startedAt: string }>;
  }>;
  sites: Array<{
    id: string;
    domain: string;
    url: string;
    publicLinkClass?: string | null;
    scenarios: Array<{ id: string; version: number }>;
  }>;
  constraints: {
    shadowMode: true;
    externalWriteEnabled: false;
    projectRunStatuses: string[];
    siteRequires: string[];
  };
}

interface CreatePlansResponse {
  id: string;
  plans: Array<{ id: string }>;
}

const EMPTY_PLANNING_OPTIONS: PlanningOptions = {
  projects: [],
  sites: [],
  constraints: {
    shadowMode: true,
    externalWriteEnabled: false,
    projectRunStatuses: [],
    siteRequires: []
  }
};

const controlClass = "min-h-10 w-full rounded-[10px] border border-input bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-ring focus:ring-2 focus:ring-ring/20 disabled:opacity-50";
const NEW_PLANNING_RUN = "__new_crowd_planning_run__";

export default function CrowdApprovalsPage() {
  const [plans, setPlans] = useState<QueuePlan[]>([]);
  const [planningOptions, setPlanningOptions] = useState<PlanningOptions | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [detail, setDetail] = useState<PlanDetail | null>(null);
  const [selectedOpportunityId, setSelectedOpportunityId] = useState<string | null>(null);
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [statusFilter, setStatusFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [actionFilter, setActionFilter] = useState("all");
  const [engineFilter, setEngineFilter] = useState("all");
  const [riskFilter, setRiskFilter] = useState("all");
  const [siteFilter, setSiteFilter] = useState("all");
  const [languageFilter, setLanguageFilter] = useState("all");
  const [operatorFilter, setOperatorFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [bulkSelected, setBulkSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [identityRef, setIdentityRef] = useState("site-account:");
  const [disclosure, setDisclosure] = useState("");
  const [comment, setComment] = useState("");
  const [placementWriteConfirmed, setPlacementWriteConfirmed] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [createProjectId, setCreateProjectId] = useState("");
  const [createRunId, setCreateRunId] = useState("");
  const [createTargetId, setCreateTargetId] = useState("");
  const [createSiteId, setCreateSiteId] = useState("");
  const [createSeedUrl, setCreateSeedUrl] = useState("");

  const counts = useMemo(() => crowdQueueCounts(plans), [plans]);
  const funnel = useMemo(() => ({
    found: plans.filter((plan) => plan.opportunities.length > 0).length,
    eligible: plans.filter((plan) => plan.opportunities[0]?.status === "eligible").length,
    drafted: plans.filter((plan) => plan.draftRevisions.length > 0).length,
    approved: plans.filter((plan) => plan.status === "approved").length,
    rejected: plans.filter((plan) => plan.status === "rejected" || plan.opportunities[0]?.status === "rejected").length,
    cost: plans.reduce((sum, plan) => sum + Number(plan.draftRevisions[0]?.cost?.total ?? 0), 0)
  }), [plans]);
  const visiblePlans = useMemo(() => plans.filter((plan) => {
    if (statusFilter !== "all" && plan.status !== statusFilter) return false;
    if (projectFilter !== "all" && plan.project.id !== projectFilter) return false;
    const opportunity = plan.opportunities[0];
    if (actionFilter !== "all" && opportunity?.recommendedAction !== actionFilter) return false;
    if (engineFilter !== "all" && opportunity?.engine !== engineFilter) return false;
    if (riskFilter !== "all" && !plan.riskFlags.includes(riskFilter)) return false;
    if (siteFilter !== "all" && plan.site.id !== siteFilter) return false;
    if (languageFilter !== "all" && plan.opportunities[0]?.observations?.[0]?.language !== languageFilter) return false;
    if (operatorFilter !== "all" && plan.approvals[0]?.operator?.id !== operatorFilter) return false;
    const haystack = `${plan.project.number} ${plan.site.domain} ${plan.targetLink.url} ${plan.status}`.toLowerCase();
    return haystack.includes(search.trim().toLowerCase());
  }), [plans, search, statusFilter, projectFilter, actionFilter, engineFilter, riskFilter, siteFilter, languageFilter, operatorFilter]);
  const projectOptions = useMemo(() => [...new Map(plans.map((plan) => [plan.project.id, plan.project])).values()], [plans]);
  const actionOptions = useMemo(() => [...new Set(plans.map((plan) => plan.opportunities[0]?.recommendedAction).filter(Boolean))] as string[], [plans]);
  const engineOptions = useMemo(() => [...new Set(plans.map((plan) => plan.opportunities[0]?.engine).filter(Boolean))] as string[], [plans]);
  const riskOptions = useMemo(() => [...new Set(plans.flatMap((plan) => plan.riskFlags))], [plans]);
  const siteOptions = useMemo(() => [...new Map(plans.map((plan) => [plan.site.id, plan.site])).values()], [plans]);
  const languageOptions = useMemo(() => [...new Set(plans.map((plan) => plan.opportunities[0]?.observations?.[0]?.language).filter(Boolean))] as string[], [plans]);
  const operatorOptions = useMemo(() => [...new Map(plans.map((plan) => plan.approvals[0]?.operator).filter(Boolean).map((operator) => [operator!.id, operator!])).values()], [plans]);
  const primaryOpportunity = useMemo(() => detail
    ? selectPrimaryOpportunity(detail.opportunities, selectedOpportunityId ?? detail.selectedOpportunityId)
    : null, [detail, selectedOpportunityId]);
  const selectedDraft = detail?.draftRevisions.find((revision) => revision.id === detail.selectedDraftRevisionId)
    ?? detail?.draftRevisions[0]
    ?? null;
  const canManage = user?.role === "admin" || user?.role === "operator";
  const selectedAccountActive = Boolean(detail?.site.availableAccounts.some((account) => (
    account.identityRef === identityRef && !["failed", "disabled"].includes(account.status)
  )));
  const planningProject = planningOptions?.projects.find((project) => project.id === createProjectId) ?? null;
  const planningSite = planningOptions?.sites.find((site) => site.id === createSiteId) ?? null;
  const createReady = canCreateCrowdPlan({
    projectId: createProjectId,
    projectRunId: createRunId,
    targetLinkId: createTargetId,
    siteId: createSiteId
  }, canManage);
  const decisionReady = Boolean(primaryOpportunity && selectedDraft && primaryOpportunity.id === selectedDraft.opportunityId)
    && Boolean(detail && canDecideCrowdPlan(detail, canManage));

  async function loadQueue(preferredId?: string | null) {
    setError("");
    const [nextPlans, currentUser, nextPlanningOptions] = await Promise.all([
      apiFetch<QueuePlan[]>("/crowd-plans?limit=100"),
      apiFetch<CurrentUser>("/auth/me"),
      apiFetch<unknown>("/crowd-planning-options")
    ]);
    setPlans(nextPlans);
    setUser(currentUser);
    setPlanningOptions(normalizePlanningOptions(nextPlanningOptions));
    const nextId = preferredId && nextPlans.some((plan) => plan.id === preferredId)
      ? preferredId
      : selectedPlanId && nextPlans.some((plan) => plan.id === selectedPlanId)
        ? selectedPlanId
        : nextPlans[0]?.id ?? null;
    setSelectedPlanId(nextId);
    if (!nextId) setDetail(null);
  }

  async function loadDetail(id: string) {
    const next = await apiFetch<PlanDetail>(`/crowd-plans/${id}`);
    setDetail(next);
    setSelectedOpportunityId(next.selectedOpportunityId ?? selectPrimaryOpportunity(next.opportunities)?.id ?? null);
    const latestDraft = next.draftRevisions.find((revision) => revision.id === next.selectedDraftRevisionId) ?? next.draftRevisions[0];
    if (latestDraft) {
      setDraftTitle(latestDraft.title ?? "");
      setDraftBody(latestDraft.body);
      setIdentityRef(latestDraft.identityRef);
    } else {
      setDraftTitle("");
      setDraftBody("");
      setIdentityRef(next.site.availableAccounts.find((account) => !["failed", "disabled"].includes(account.status))?.identityRef ?? "site-account:");
    }
    setPlacementWriteConfirmed(false);
    setTermsAccepted(false);
  }

  async function refreshAll() {
    setLoading(true);
    try {
      await loadQueue(selectedPlanId);
      if (selectedPlanId) await loadDetail(selectedPlanId);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось загрузить очередь согласований"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadQueue().catch((caught) => setError(errorMessage(caught, "Не удалось загрузить очередь"))).finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!planningOptions) return;
    if (!planningOptions.projects.some((project) => project.id === createProjectId)) {
      setCreateProjectId(planningOptions.projects[0]?.id ?? "");
    }
    if (!planningOptions.sites.some((site) => site.id === createSiteId)) {
      setCreateSiteId(planningOptions.sites[0]?.id ?? "");
    }
  }, [planningOptions, createProjectId, createSiteId]);

  useEffect(() => {
    if (!planningProject) {
      setCreateRunId("");
      setCreateTargetId("");
      return;
    }
    const runAllowed = planningProject.runs.some((run) => run.id === createRunId)
      || (planningProject.canCreatePlanningRun && createRunId === NEW_PLANNING_RUN);
    if (!runAllowed) {
      setCreateRunId(planningProject.canCreatePlanningRun ? NEW_PLANNING_RUN : planningProject.runs[0]?.id ?? "");
    }
    if (!planningProject.targetLinks.some((target) => target.id === createTargetId)) {
      setCreateTargetId(planningProject.targetLinks[0]?.id ?? "");
    }
  }, [planningProject, createRunId, createTargetId]);

  useEffect(() => {
    setCreateSeedUrl(planningSite?.url ?? "");
  }, [planningSite?.id, planningSite?.url]);

  useEffect(() => {
    if (!selectedPlanId) return;
    setMessage("");
    setError("");
    void loadDetail(selectedPlanId).catch((caught) => setError(errorMessage(caught, "Не удалось загрузить plan")));
  }, [selectedPlanId]);

  useEffect(() => {
    if (!detail || (!["collector_queued", "collector_running"].includes(detail.statusReason ?? "")
      && !["queue_pending", "queued", "running", "pending_moderation"].includes(detail.status))) return;
    const planId = detail.id;
    const timer = window.setInterval(() => {
      void Promise.all([loadQueue(planId), loadDetail(planId)]).catch((caught) => {
        setError(errorMessage(caught, "Не удалось обновить статус Crowd-процесса"));
      });
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [detail?.id, detail?.statusReason]);

  async function createPlan() {
    if (!createReady) return;
    setBusy("create-plan");
    setError("");
    setMessage("");
    try {
      const created = await apiFetch<CreatePlansResponse>(`/projects/${createProjectId}/crowd-plans`, {
        method: "POST",
        body: JSON.stringify({
          projectRunId: createRunId === NEW_PLANNING_RUN ? undefined : createRunId,
          items: [{
            targetLinkId: createTargetId,
            siteId: createSiteId,
            seedUrl: createSeedUrl.trim() || undefined
          }],
          maxContextsPerSite: 10
        })
      });
      const planId = created.plans[0]?.id;
      setMessage(createRunId === NEW_PLANNING_RUN
        ? "Созданы отдельный planning run и crowd-plan без обычных Job. Теперь можно запустить read-only поиск веток."
        : "Crowd-plan создан в существующем run. Теперь можно запустить read-only поиск веток.");
      await loadQueue(planId);
      if (planId) await loadDetail(planId);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось создать crowd-plan"));
    } finally {
      setBusy(null);
    }
  }

  async function collect() {
    if (!detail) return;
    setBusy("collect");
    setError("");
    setMessage("");
    try {
      const result = await apiFetch<CollectResponse>(`/crowd-plans/${detail.id}/collect-async`, {
        method: "POST",
        body: JSON.stringify({ maxPages: 10, maxDepth: 1, timeoutMs: 8_000 })
      });
      setMessage(result.replayed
        ? "Bounded read-only анализ уже находится в очереди. Внешних записей: 0."
        : "Bounded read-only анализ поставлен во внутренний persistent scheduler. Статус обновится автоматически; внешних записей: 0.");
      await loadQueue(detail.id);
      await loadDetail(detail.id);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось выполнить read-only поиск"));
    } finally {
      setBusy(null);
    }
  }

  async function createDraft() {
    if (!detail || !primaryOpportunity || !selectedAccountActive) return;
    setBusy("draft");
    setError("");
    setMessage("");
    try {
      await apiFetch(`/crowd-plans/${detail.id}/drafts`, {
        method: "POST",
        body: JSON.stringify({
          opportunityId: primaryOpportunity.id,
          title: primaryOpportunity.recommendedAction === "create_topic" ? draftTitle : undefined,
          body: draftBody,
          disclosure: disclosure || undefined,
          identityRef,
          expectedLanguage: primaryOpportunity.observations?.[0]?.language ?? undefined,
          disclosureRequired: Boolean(disclosure),
          generatorVersion: "operator-ui-v1"
        })
      });
      setMessage("Новая immutable revision сохранена. При успешных policy checks plan ожидает решения оператора.");
      await loadQueue(detail.id);
      await loadDetail(detail.id);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось сохранить revision"));
    } finally {
      setBusy(null);
    }
  }

  async function generateDraft() {
    if (!detail || !primaryOpportunity || !selectedAccountActive) return;
    setBusy("generate-draft");
    setError("");
    setMessage("");
    try {
      await apiFetch(`/crowd-plans/${detail.id}/drafts/generate`, {
        method: "POST",
        body: JSON.stringify({
          opportunityId: primaryOpportunity.id,
          identityRef,
          disclosure: disclosure || undefined,
          expectedLanguage: primaryOpportunity.observations?.[0]?.language ?? undefined,
          disclosureRequired: Boolean(disclosure)
        })
      });
      setMessage(selectedDraft ? "Создана новая regenerated revision; прежняя версия сохранена в истории." : "Создана context-based draft revision.");
      await loadQueue(detail.id);
      await loadDetail(detail.id);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось сгенерировать revision"));
    } finally {
      setBusy(null);
    }
  }

  async function decide(decision: Decision) {
    if (!detail || !primaryOpportunity || !selectedDraft) return;
    setBusy(decision);
    setError("");
    setMessage("");
    try {
      await apiFetch(`/crowd-plans/${detail.id}/decision`, {
        method: "POST",
        headers: { "idempotency-key": decisionKey(detail.id, selectedDraft.id, decision) },
        body: JSON.stringify({
          decision,
          opportunityId: primaryOpportunity.id,
          draftRevisionId: selectedDraft.id,
          comment: comment || undefined,
          placementWriteConfirmed: decision === "approved" ? placementWriteConfirmed : undefined,
          termsAccepted: decision === "approved" ? termsAccepted : undefined
        })
      });
      setComment("");
      setPlacementWriteConfirmed(false);
      setTermsAccepted(false);
      setMessage(decision === "approved"
        ? "Snapshot согласован и записан в outbox. Если controlled write разрешён для площадки, публикацию можно поставить в очередь отдельной кнопкой."
        : decision === "rejected" ? "Plan отклонён." : "Запрошена новая версия текста.");
      await loadQueue(detail.id);
      await loadDetail(detail.id);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось сохранить решение"));
    } finally {
      setBusy(null);
    }
  }

  async function queuePlacement() {
    if (!detail || !canQueueCrowdPlan(detail, detail.capabilities, canManage)) return;
    setBusy("queue");
    setError("");
    setMessage("");
    try {
      const result = await apiFetch<{ delivery?: { delivered?: number; owner?: string }; conveyorsCreated?: number; runnable?: boolean }>(`/crowd-plans/${detail.id}/queue`, { method: "POST" });
      setMessage(result.runnable === false
        ? "Партия привязана к VNext, но проект уже приостановлен или остановлен. Новая mutation не запущена."
        : result.delivery?.delivered
        ? `Согласованные snapshots этой партии переданы единому VNext-конвейеру: ${result.conveyorsCreated ?? result.delivery.delivered}. Перед каждой отправкой система повторно проверит approval, адаптер, permissions, аккаунт и бюджет.`
        : "Партия уже привязана к VNext-конвейеру; scheduler продолжит тот же неизменяемый запуск без нового Job или повторной mutation.");
      await loadQueue(detail.id);
      await loadDetail(detail.id);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось поставить Crowd-публикацию в очередь"));
    } finally {
      setBusy(null);
    }
  }

  async function bulkReject() {
    const selected = plans.filter((plan) => bulkSelected.includes(plan.id));
    const actionable = selected.filter((plan) => plan.selectedOpportunityId && plan.selectedDraftRevisionId && !["rejected", "cancelled"].includes(plan.status));
    if (!actionable.length) return;
    setBusy("bulk-reject");
    setError("");
    const results = await Promise.allSettled(actionable.map((plan) => apiFetch(`/crowd-plans/${plan.id}/decision`, {
      method: "POST",
      headers: { "idempotency-key": decisionKey(plan.id, plan.selectedDraftRevisionId!, "rejected") },
      body: JSON.stringify({
        decision: "rejected",
        opportunityId: plan.selectedOpportunityId,
        draftRevisionId: plan.selectedDraftRevisionId,
        comment: "Bulk reject from Crowd approvals queue"
      })
    })));
    const rejected = results.filter((result) => result.status === "fulfilled").length;
    setBulkSelected([]);
    setMessage(`Массовое отклонение: ${rejected}/${actionable.length}.`);
    if (rejected !== actionable.length) setError("Часть plans не удалось отклонить; очередь обновлена.");
    await loadQueue(selectedPlanId);
    if (selectedPlanId) await loadDetail(selectedPlanId);
    setBusy(null);
  }

  async function cancelPlan() {
    if (!detail) return;
    setBusy("cancel");
    try {
      await apiFetch(`/crowd-plans/${detail.id}/cancel`, { method: "POST" });
      setMessage("Plan отменён; active approval отозван.");
      await loadQueue(detail.id);
      await loadDetail(detail.id);
    } catch (caught) {
      setError(errorMessage(caught, "Не удалось отменить plan"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageHeader
        title="Crowd approvals"
        subtitle="Поиск релевантных веток, версии текста и точечное согласование. После approval публикацию выполняет только единый VNext-конвейер."
        actions={
          <Button variant="outline" disabled={loading || Boolean(busy)} onClick={() => void refreshAll()}>
            <RefreshCcw className={loading ? "animate-spin" : ""} />
            Обновить
          </Button>
        }
      />

      <Card className="mb-5">
        <CardHeader className="border-b border-border">
          <CardTitle>Новый crowd-plan</CardTitle>
          <CardDescription>
            Свяжите существующий project run, целевую ссылку и только допущенную smoke-tested площадку.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 pt-5">
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            <Field label="Проект">
              <select
                className={controlClass}
                value={createProjectId}
                onChange={(event) => setCreateProjectId(event.target.value)}
                disabled={!canManage || Boolean(busy)}
              >
                {!planningOptions?.projects.length ? <option value="">Нет проектов с активным run</option> : null}
                {planningOptions?.projects.map((project) => (
                  <option key={project.id} value={project.id}>{project.number} · {crowdStatusLabel(project.status)}</option>
                ))}
              </select>
            </Field>
            <Field label="Запуск проекта">
              <select
                className={controlClass}
                value={createRunId}
                onChange={(event) => setCreateRunId(event.target.value)}
                disabled={!canManage || Boolean(busy) || !planningProject}
              >
                {!planningProject?.runs.length && !planningProject?.canCreatePlanningRun ? <option value="">Нет допустимого run</option> : null}
                {planningProject?.canCreatePlanningRun ? (
                  <option value={NEW_PLANNING_RUN}>Создать отдельный crowd planning run</option>
                ) : null}
                {planningProject?.runs.map((run) => (
                  <option key={run.id} value={run.id}>Run #{run.sequence} · {crowdStatusLabel(run.status)}</option>
                ))}
              </select>
            </Field>
            <Field label="Целевая ссылка">
              <select
                className={controlClass}
                value={createTargetId}
                onChange={(event) => setCreateTargetId(event.target.value)}
                disabled={!canManage || Boolean(busy) || !planningProject}
              >
                {!planningProject?.targetLinks.length ? <option value="">Нет target link</option> : null}
                {planningProject?.targetLinks.map((target) => (
                  <option key={target.id} value={target.id}>{target.anchor || target.url}</option>
                ))}
              </select>
            </Field>
            <Field label="Площадка">
              <select
                className={controlClass}
                value={createSiteId}
                onChange={(event) => setCreateSiteId(event.target.value)}
                disabled={!canManage || Boolean(busy)}
              >
                {!planningOptions?.sites.length ? <option value="">Нет smoke-tested площадок</option> : null}
                {planningOptions?.sites.map((site) => (
                  <option key={site.id} value={site.id}>{site.domain} · scenario v{site.scenarios[0]?.version ?? "-"}</option>
                ))}
              </select>
            </Field>
          </div>
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
            <Field label="Seed URL форума">
              <Input
                value={createSeedUrl}
                onChange={(event) => setCreateSeedUrl(event.target.value)}
                disabled={!canManage || Boolean(busy) || !planningSite}
                placeholder={planningSite?.url ?? "https://forum.example/"}
                maxLength={2_048}
              />
            </Field>
            <Button disabled={!createReady || Boolean(busy)} onClick={() => void createPlan()}>
              <Plus />{busy === "create-plan" ? "Создание…" : "Создать plan"}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Новый planning run создаётся без обычных Job. Список площадок уже отфильтрован сервером: active site, automation allowed и активный сценарий с успешным smoke. Создание plan не публикует данные на форуме.
          </p>
        </CardContent>
      </Card>

      <div className="mb-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-6">
        <Metric label="Всего plans" value={counts.total} />
        <Metric label="Найдено" value={funnel.found} tone="text-sky-500" />
        <Metric label="Eligible" value={funnel.eligible} tone="text-sky-500" />
        <Metric label="Drafted" value={funnel.drafted} tone="text-amber-500" />
        <Metric label="Approved shadow" value={funnel.approved} tone="text-emerald-500" />
        <Metric label="Rejected" value={funnel.rejected} tone="text-destructive" />
      </div>
      <p className="mb-5 text-xs text-muted-foreground">Учтённая стоимость текущего shadow funnel: {funnel.cost.toFixed(4)} USD. Внешних write, CAPTCHA, proxy и browser-submit затрат нет.</p>

      {error ? <Notice tone="danger" text={error} /> : null}
      {message ? <Notice tone="success" text={message} /> : null}

      <div className="grid min-w-0 gap-5 xl:grid-cols-[360px_minmax(0,1fr)]">
        <Card className="min-h-[520px] xl:max-h-[calc(100dvh-210px)]">
          <CardHeader className="border-b border-border">
            <CardTitle>Очередь</CardTitle>
            <CardDescription>Выберите project/site/target plan</CardDescription>
            <div className="relative mt-2">
              <Search className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
              <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Проект, домен или URL" className="pl-9" />
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <select className={controlClass} value={projectFilter} onChange={(event) => setProjectFilter(event.target.value)}>
                <option value="all">Все проекты</option>
                {projectOptions.map((project) => <option value={project.id} key={project.id}>{project.number}</option>)}
              </select>
              <select className={controlClass} value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
                <option value="all">Все статусы</option>
                <option value="awaiting_approval">Ожидают решения</option>
                <option value="collecting">Поиск контекста</option>
                <option value="drafted">Текст требует исправлений</option>
                <option value="manual_review">Ручная проверка</option>
                <option value="approved">Согласовано</option>
                <option value="rejected">Отклонено</option>
              </select>
              <select className={controlClass} value={actionFilter} onChange={(event) => setActionFilter(event.target.value)}>
                <option value="all">Все действия</option>
                {actionOptions.map((action) => <option value={action} key={action}>{actionLabel(action)}</option>)}
              </select>
              <select className={controlClass} value={engineFilter} onChange={(event) => setEngineFilter(event.target.value)}>
                <option value="all">Все движки</option>
                {engineOptions.map((engine) => <option value={engine} key={engine}>{engine}</option>)}
              </select>
              <select className={controlClass} value={siteFilter} onChange={(event) => setSiteFilter(event.target.value)}>
                <option value="all">Все площадки</option>
                {siteOptions.map((site) => <option value={site.id} key={site.id}>{site.domain}</option>)}
              </select>
              <select className={controlClass} value={riskFilter} onChange={(event) => setRiskFilter(event.target.value)}>
                <option value="all">Все риски</option>
                {riskOptions.map((risk) => <option value={risk} key={risk}>{risk}</option>)}
              </select>
              <select className={controlClass} value={languageFilter} onChange={(event) => setLanguageFilter(event.target.value)}>
                <option value="all">Все языки</option>
                {languageOptions.map((language) => <option value={language} key={language}>{language}</option>)}
              </select>
              <select className={controlClass} value={operatorFilter} onChange={(event) => setOperatorFilter(event.target.value)}>
                <option value="all">Все операторы</option>
                {operatorOptions.map((operator) => <option value={operator.id} key={operator.id}>{operator.email}</option>)}
              </select>
            </div>
            <Button variant="destructive" size="sm" disabled={!canManage || !bulkSelected.length || Boolean(busy)} onClick={() => void bulkReject()}>
              <X />{busy === "bulk-reject" ? "Отклонение…" : `Отклонить выбранные (${bulkSelected.length})`}
            </Button>
          </CardHeader>
          <CardContent className="grid gap-2 overflow-y-auto p-3">
            {visiblePlans.map((plan) => (
              <div key={plan.id} className={`flex items-start gap-2 rounded-xl border p-2 transition-colors ${selectedPlanId === plan.id ? "border-primary bg-primary/5" : "border-border hover:bg-accent/50"}`}>
                <input
                  type="checkbox"
                  className="mt-2 size-4"
                  checked={bulkSelected.includes(plan.id)}
                  onChange={(event) => setBulkSelected((current) => event.target.checked ? [...current, plan.id] : current.filter((id) => id !== plan.id))}
                  aria-label={`Выбрать plan ${plan.project.number} ${plan.site.domain}`}
                  disabled={!canManage}
                />
                <button
                  type="button"
                  onClick={() => setSelectedPlanId(plan.id)}
                  className="grid min-w-0 flex-1 gap-2 p-1 text-left"
                >
                <div className="flex items-start justify-between gap-3">
                  <span className="min-w-0 truncate text-sm font-medium text-foreground">{plan.project.number}</span>
                  <StatusBadge status={plan.status} label={crowdStatusLabel(plan.status)} tone={statusTone(plan.status)} size="sm" />
                </div>
                <span className="truncate text-xs text-muted-foreground">{plan.site.domain}</span>
                <span className="truncate text-xs text-muted-foreground">{plan.targetLink.url}</span>
                <div className="grid gap-1 text-[11px] text-muted-foreground">
                  <span className="truncate">{plan.opportunities[0]?.contextType ?? "контекст не найден"} · {actionLabel(plan.opportunities[0]?.recommendedAction)}</span>
                  <span>Релевантность {formatScore(plan.opportunities[0]?.relevanceScore)} · Cost {formatCost(plan.draftRevisions[0]?.cost)}</span>
                  <span>Approval {plan.approvals[0] ? decisionLabel(plan.approvals[0].decision) : "нет"} · TTL {formatDate(plan.approvals[0]?.expiresAt)}</span>
                </div>
                <span className="text-[11px] text-muted-foreground">Обновлён {formatDate(plan.updatedAt)}</span>
                </button>
              </div>
            ))}
            {!visiblePlans.length ? <Empty text={loading ? "Загрузка…" : "Plans по фильтру не найдены"} /> : null}
          </CardContent>
        </Card>

        <div className="grid min-w-0 content-start gap-5">
          {!detail ? <Card><CardContent className="p-8"><Empty text="Выберите plan из очереди" /></CardContent></Card> : (
            <>
              <Card>
                <CardHeader className="border-b border-border">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <CardTitle>{detail.project.number} · {detail.site.domain}</CardTitle>
                      <CardDescription className="mt-1">Run #{detail.projectRun.sequence} · {detail.targetLink.url}</CardDescription>
                    </div>
                    <StatusBadge status={detail.status} label={crowdStatusLabel(detail.status)} tone={statusTone(detail.status)} />
                  </div>
                </CardHeader>
                <CardContent className="grid gap-4 pt-5">
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                    <Fact label="Workflow" value={detail.project.placementWorkflow ?? "direct / shadow override"} />
                    <Fact label="Ветка/раздел" value={primaryOpportunity?.contextType ?? "не найдено"} />
                    <Fact label="Действие" value={actionLabel(primaryOpportunity?.recommendedAction)} />
                    <Fact label="Риск-флаги" value={detail.riskFlags.length ? String(detail.riskFlags.length) : "нет"} />
                    <Fact label="Статус анализа" value={detail.statusReason ?? "без блокирующей причины"} />
                  </div>
                  {detail.riskFlags.length ? (
                    <div className="flex flex-wrap gap-2 text-xs">
                      {detail.riskFlags.map((risk) => <span className="rounded-md bg-amber-500/10 px-2 py-1 text-amber-700 dark:text-amber-300" key={risk}>{risk}</span>)}
                    </div>
                  ) : null}
                  <div className={`flex flex-wrap gap-2 rounded-xl border p-3 text-sm ${detail.capabilities.externalWriteEnabled ? "border-emerald-500/25 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300" : "border-amber-500/25 bg-amber-500/5 text-amber-700 dark:text-amber-300"}`}>
                    <ShieldCheck className="mt-0.5 size-4 shrink-0" />
                    <span>{detail.capabilities.externalWriteEnabled
                      ? "Запуск разрешён только для площадки из точного allowlist и выполняется единым VNext-конвейером после проверки exact adapter, permissions, аккаунта и бюджета."
                      : "Controlled write выключен по умолчанию или площадка отсутствует в точном allowlist. Approval фиксирует snapshot без запуска worker."}</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={!canCollectCrowdPlan(detail, canManage) || Boolean(busy)} onClick={() => void collect()}>
                      <Search />{busy === "collect" ? "Анализ…" : detail.status === "approved" ? "Проверить snapshot повторно" : "Найти ветки read-only"}
                    </Button>
                    {canManage ? (
                      <Button
                        variant="outline"
                        disabled={!canQueueCrowdPlan(detail, detail.capabilities, canManage) || Boolean(busy)}
                        onClick={() => void queuePlacement()}
                      >
                        <Check />{busy === "queue" ? "Постановка…" : "Запустить согласованную партию через VNext"}
                      </Button>
                    ) : null}
                    {canCancelCrowdPlan(detail, detail.projectRun.executionOwner, canManage)
                      ? <Button variant="outline" disabled={Boolean(busy) || detail.status === "cancelled"} onClick={() => void cancelPlan()}>Отменить plan</Button>
                      : null}
                  </div>
                  {canManage && detail.projectRun.executionOwner === "vnext" ? (
                    <p className="text-xs text-muted-foreground">Партия уже передана единому конвейеру. Для безопасной остановки используйте Pause или Stop проекта.</p>
                  ) : null}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Opportunities</CardTitle>
                  <CardDescription>Контекст форума и детерминированная рекомендация</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-3">
                  {detail.opportunities.map((opportunity) => {
                    const observation = opportunity.observations?.[0];
                    const active = primaryOpportunity?.id === opportunity.id;
                    return (
                      <button
                        key={opportunity.id}
                        type="button"
                        onClick={() => setSelectedOpportunityId(opportunity.id)}
                        className={`grid gap-3 rounded-xl border p-4 text-left ${active ? "border-primary bg-primary/5" : "border-border hover:bg-accent/40"}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="truncate text-sm font-medium text-foreground">{observation?.title || opportunity.canonicalUrl}</div>
                            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                              <span>{opportunity.engine || "unknown"}</span>
                              <span>{opportunity.contextType}</span>
                              <span>relevance {formatScore(opportunity.relevanceScore)}</span>
                              <span>confidence {formatScore(opportunity.confidence)}</span>
                            </div>
                          </div>
                          <StatusBadge status={opportunity.status} label={opportunity.status === "eligible" ? "Допущено" : "Заблокировано"} tone={opportunity.status === "eligible" ? "success" : "warning"} size="sm" />
                        </div>
                        <div className="flex flex-wrap gap-2 text-xs">
                          <span className="rounded-md bg-muted px-2 py-1 text-muted-foreground">{actionLabel(opportunity.recommendedAction)}</span>
                          {opportunity.reasonCodes.map((reason) => <span key={reason} className="rounded-md bg-destructive/10 px-2 py-1 text-destructive">{reason}</span>)}
                        </div>
                        <div className="flex items-center gap-2 text-xs text-primary">
                          <ExternalLink className="size-3.5" />
                          <span className="truncate">{opportunity.canonicalUrl}</span>
                        </div>
                        <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-3">
                          <span>Form: {observation?.formAvailable ? "yes" : "no"}</span>
                          <span>Locked: {observation?.isLocked ? "yes" : "no"}</span>
                          <span>Terms: {observation?.evidence?.termsPolicy?.observed ? "observed" : "missing"}</span>
                        </div>
                        {observation?.contextExcerpt ? <p className="line-clamp-4 text-xs leading-5 text-muted-foreground">{observation.contextExcerpt}</p> : null}
                        <div className="grid gap-1 text-[11px] text-muted-foreground">
                          <span>Last activity: {formatDate(observation?.activityAt)}</span>
                          <span>Observed: {formatDate(opportunity.observedAt)}</span>
                          <span>Discovery provenance: {opportunity.sourceDiscoveryCandidateId ?? "manual/imported Site"}</span>
                          <span>Target already present: {observation?.evidence?.targetUrlAlreadyPresent ? "yes — blocked" : "no"}</span>
                          <span>First post: {observation?.evidence?.firstPost?.excerpt ?? "not structurally detected"}</span>
                          <span>Last post: {observation?.evidence?.lastPost?.excerpt ?? "not structurally detected"}</span>
                        </div>
                      </button>
                    );
                  })}
                  {!detail.opportunities.length ? <Empty text="Запустите bounded read-only поиск по seed URL" /> : null}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Draft revision</CardTitle>
                  <CardDescription>{primaryOpportunity ? `Для ${actionLabel(primaryOpportunity.recommendedAction)} · ${primaryOpportunity.canonicalUrl}` : "Сначала выберите eligible opportunity"}</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-4">
                  {primaryOpportunity?.recommendedAction === "create_topic" ? (
                    <Field label="Заголовок темы">
                      <Input value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)} disabled={!canCreateCrowdDraft(detail, primaryOpportunity, canManage)} maxLength={200} />
                    </Field>
                  ) : null}
                  <Field label="Текст сообщения">
                    <textarea
                      className={`${controlClass} min-h-40 resize-y leading-6`}
                      value={draftBody}
                      onChange={(event) => setDraftBody(event.target.value)}
                      disabled={!canCreateCrowdDraft(detail, primaryOpportunity, canManage)}
                      placeholder={`Добавьте естественный контекст и точную ссылку ${detail.targetLink.url}`}
                      maxLength={5_000}
                    />
                  </Field>
                  <div className="grid gap-4 md:grid-cols-2">
                    <Field label="Аккаунт площадки (без секрета)">
                      <select className={controlClass} value={identityRef} onChange={(event) => setIdentityRef(event.target.value)} disabled={!canCreateCrowdDraft(detail, primaryOpportunity, canManage)}>
                        {!detail.site.availableAccounts.length ? <option value="site-account:">Нет привязанного аккаунта</option> : null}
                        {detail.site.availableAccounts.map((account) => <option value={account.identityRef} key={account.id} disabled={["failed", "disabled"].includes(account.status)}>{account.email} · {account.status}</option>)}
                      </select>
                    </Field>
                    <Field label="Disclosure, если требуется правилами">
                      <Input value={disclosure} onChange={(event) => setDisclosure(event.target.value)} disabled={!canCreateCrowdDraft(detail, primaryOpportunity, canManage)} />
                    </Field>
                  </div>
                  {selectedDraft ? (
                    <div className={`rounded-xl border p-3 text-sm ${selectedDraft.evaluation?.passed ? "border-emerald-500/30 bg-emerald-500/5" : "border-destructive/30 bg-destructive/5"}`}>
                      Revision {selectedDraft.revision}: {selectedDraft.evaluation?.passed ? "policy checks passed" : `blocked — ${(selectedDraft.evaluation?.failedReasonCodes ?? []).join(", ") || "unknown reason"}`}
                      <div className="mt-1 text-xs text-muted-foreground">Generator: {selectedDraft.generatorVersion ?? "operator"} · Cost: {formatCost(selectedDraft.cost)}</div>
                    </div>
                  ) : null}
                  {primaryOpportunity?.recommendedAction === "create_topic" ? <p className="rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-amber-700 dark:text-amber-300">Новая тема допустима только когда read-only анализ не нашёл релевантной ветки и подтвержден scope topic:create.</p> : null}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      disabled={!canCreateCrowdDraft(detail, primaryOpportunity, canManage) || Boolean(busy) || !selectedAccountActive}
                      onClick={() => void generateDraft()}
                    >
                      <RefreshCcw />{busy === "generate-draft" ? "Генерация…" : selectedDraft ? "Regenerate revision" : "Generate draft"}
                    </Button>
                    <Button
                      variant="outline"
                      disabled={!canCreateCrowdDraft(detail, primaryOpportunity, canManage) || Boolean(busy) || !draftBody.trim() || !selectedAccountActive}
                      onClick={() => void createDraft()}
                    >
                      <FileText />{busy === "draft" ? "Сохранение…" : "Сохранить ручную revision"}
                    </Button>
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Решение оператора</CardTitle>
                  <CardDescription>Approval относится только к выбранным opportunity и revision</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-4">
                  <Field label="Комментарий">
                    <textarea className={`${controlClass} min-h-24 resize-y`} value={comment} onChange={(event) => setComment(event.target.value)} disabled={!decisionReady} maxLength={2_000} />
                  </Field>
                  <div className="grid gap-2 rounded-xl border border-border p-3 text-sm">
                    <label className="flex items-start gap-2">
                      <input type="checkbox" className="mt-1 size-4" checked={termsAccepted} onChange={(event) => setTermsAccepted(event.target.checked)} disabled={!decisionReady} />
                      <span>Я проверил правила площадки и подтверждаю актуальность зафиксированного termsPolicyHash.</span>
                    </label>
                    <label className="flex items-start gap-2">
                      <input type="checkbox" className="mt-1 size-4" checked={placementWriteConfirmed} onChange={(event) => setPlacementWriteConfirmed(event.target.checked)} disabled={!decisionReady} />
                      <span>Я подтверждаю конкретное действие, текст, URL и аккаунт. Само согласование не публикует материал.</span>
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button disabled={!decisionReady || !termsAccepted || !placementWriteConfirmed || detail.status !== "awaiting_approval" || Boolean(busy)} onClick={() => void decide("approved")}>
                      <Check />Согласовать snapshot
                    </Button>
                    <Button variant="outline" disabled={!decisionReady || Boolean(busy)} onClick={() => void decide("changes_requested")}>
                      <AlertTriangle />Нужны изменения
                    </Button>
                    <Button variant="destructive" disabled={!decisionReady || Boolean(busy)} onClick={() => void decide("rejected")}>
                      <X />Отклонить
                    </Button>
                  </div>
                  {!canManage ? <p className="text-sm text-muted-foreground">Viewer имеет только read-доступ.</p> : null}
                  {detail.approvals.length ? (
                    <div className="grid gap-2 border-t border-border pt-4">
                      {detail.approvals.map((approval) => (
                        <div key={approval.id} className="grid gap-2 rounded-xl border border-border p-3 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <StatusBadge status={approval.decision} label={decisionLabel(approval.decision)} tone={approval.decision === "approved" ? "success" : approval.decision === "rejected" ? "danger" : "warning"} size="sm" />
                            <span className="text-xs text-muted-foreground">{formatDate(approval.createdAt)}</span>
                          </div>
                          <code className="truncate text-xs text-muted-foreground" title={approval.snapshotHash}>snapshot {approval.snapshotHash.slice(0, 16)}…</code>
                          <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
                            <span>Scenario v{approval.scenarioVersion ?? "-"}</span>
                            <span title={approval.permissionEvidenceId ?? undefined}>Permission {approval.permissionEvidenceId ?? "not applicable"}</span>
                            <span>Operator {approval.operator?.email ?? "-"}</span>
                            <span>Expires {formatDate(approval.expiresAt)}</span>
                            <span title={approval.termsPolicyHash}>Terms {approval.termsPolicyHash.slice(0, 16)}…</span>
                            <span>Policy {approval.policyVersion}</span>
                            <span>{approval.revokedAt ? `Revoked: ${approval.revocationReason ?? "yes"}` : "Active decision record"}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {(detail.dispatchOutbox ?? []).length ? (
                    <div className="grid gap-2 border-t border-border pt-4">
                      <div>
                        <h3 className="text-sm font-medium text-foreground">Transactional outbox</h3>
                        <p className="mt-1 text-xs text-muted-foreground">Один frozen payload связан максимум с одним Job; после mutation checkpoint слепой retry запрещён.</p>
                      </div>
                      {detail.dispatchOutbox.map((item) => (
                        <div key={item.id} className="grid gap-2 rounded-xl border border-border p-3 text-sm">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <StatusBadge status={item.state} label={outboxStateLabel(item.state)} tone={outboxTone(item.state)} size="sm" />
                            <span className="text-xs text-muted-foreground">{item.adapterKey ?? "adapter unavailable"}</span>
                          </div>
                          <div className="flex flex-wrap gap-2 text-xs">
                            {item.blockedReasons.map((reason) => (
                              <span key={reason} className="rounded-md bg-amber-500/10 px-2 py-1 text-amber-700 dark:text-amber-300">{reason}</span>
                            ))}
                          </div>
                          <code className="truncate text-xs text-muted-foreground" title={item.dedupeKey}>dedupe {item.dedupeKey.slice(0, 16)}…</code>
                          <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
                            <span>Attempts {item.attemptCount}</span>
                            <span>Created {formatDate(item.createdAt)}</span>
                            <span>Available {formatDate(item.availableAt)}</span>
                            <span>Queue delivered {formatDate(item.queueDeliveredAt)}</span>
                            <span>Mutation started {formatDate(item.mutationStartedAt)}</span>
                            <span>Dispatched {formatDate(item.dispatchedAt)}</span>
                            <span title={item.jobId ?? undefined}>Job {item.jobId ?? "-"}</span>
                            <span>Reconcile {formatDate(item.reconcileRequiredAt)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {detail.verificationChecks?.length ? (
                    <div className="grid gap-2 border-t border-border pt-4">
                      <div>
                        <h3 className="text-sm font-medium text-foreground">Проверки публичности</h3>
                        <p className="mt-1 text-xs text-muted-foreground">Анонимная проверка точной ссылки выполняется независимо от worker.</p>
                      </div>
                      {detail.verificationChecks.map((check) => (
                        <div key={check.id} className="grid gap-1 rounded-xl border border-border p-3 text-xs text-muted-foreground">
                          <div className="flex items-center justify-between gap-2">
                            <StatusBadge status={check.status} label={verificationLabel(check.status)} tone={statusTone(check.status)} size="sm" />
                            <span>#{check.attempt} · {formatDate(check.checkedAt)}</span>
                          </div>
                          <span>{check.reason ?? "без причины"}</span>
                          {check.permalink ? <span className="truncate" title={check.permalink}>{check.permalink}</span> : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {detail.draftRevisions.length || detail.approvals.length ? (
                    <div className="grid gap-2 border-t border-border pt-4">
                      <h3 className="text-sm font-medium text-foreground">Timeline</h3>
                      {buildTimeline(detail).map((event) => (
                        <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/50 px-3 py-2 text-xs" key={event.key}>
                          <span>{event.label}</span><span className="text-muted-foreground">{formatDate(event.at)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            </>
          )}
        </div>
      </div>
    </>
  );
}

function Metric({ label, value, tone = "text-foreground" }: { label: string; value: number; tone?: string }) {
  return <Card><CardContent className="grid gap-1 p-4"><span className="text-xs text-muted-foreground">{label}</span><strong className={`text-2xl font-semibold ${tone}`}>{value}</strong></CardContent></Card>;
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div className="grid gap-1 rounded-xl bg-muted/60 p-3"><span className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</span><span className="truncate text-sm font-medium text-foreground" title={value}>{value}</span></div>;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="grid gap-2 text-xs font-medium text-muted-foreground"><span>{label}</span>{children}</label>;
}

function Empty({ text }: { text: string }) {
  return <div className="grid min-h-28 place-items-center rounded-xl border border-dashed border-border p-5 text-center text-sm text-muted-foreground">{text}</div>;
}

function Notice({ tone, text }: { tone: "danger" | "success"; text: string }) {
  return <div className={`mb-4 rounded-xl border px-4 py-3 text-sm ${tone === "danger" ? "border-destructive/30 bg-destructive/5 text-destructive" : "border-emerald-500/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300"}`}>{text}</div>;
}

function statusTone(status: string): StatusTone {
  if (["approved", "verified", "public", "dispatched"].includes(status)) return "success";
  if (["rejected", "cancelled", "revoked", "expired", "failed", "removed", "dead_letter"].includes(status)) return "danger";
  if (["awaiting_approval", "drafted", "changes_requested", "manual_review", "pending_moderation", "adapter_repair"].includes(status)) return "warning";
  if (["collecting", "queue_pending", "queued", "running", "dispatching"].includes(status)) return "info";
  return "neutral";
}

function verificationLabel(status: VerificationCheck["status"]) {
  if (status === "public") return "Публична";
  if (status === "pending_moderation") return "Ожидает модерации";
  if (status === "removed") return "Удалена";
  if (status === "manual_review") return "Ручная проверка";
  return "Не найдена";
}

function actionLabel(action?: string | null) {
  if (action === "reply_existing") return "Ответ в существующей ветке";
  if (action === "create_topic") return "Создание новой темы";
  if (action === "skip") return "Пропустить";
  if (action === "manual_review") return "Ручная проверка";
  return "не выбрано";
}

function decisionLabel(decision: Decision) {
  if (decision === "approved") return "Согласовано";
  if (decision === "rejected") return "Отклонено";
  return "Нужны изменения";
}

function outboxStateLabel(state: DispatchOutbox["state"]) {
  if (state === "blocked") return "Dispatch заблокирован";
  if (state === "ready") return "Готов к dispatch";
  if (state === "dispatching") return "Отправляется";
  if (state === "dispatched") return "Отправлено";
  if (state === "cancelled") return "Отменено";
  return "Dead letter";
}

function outboxTone(state: DispatchOutbox["state"]): StatusTone {
  if (state === "dispatched") return "success";
  if (state === "blocked" || state === "ready") return "warning";
  if (state === "cancelled" || state === "dead_letter") return "danger";
  return "info";
}

function formatScore(value?: number | null) {
  return value === null || value === undefined ? "-" : `${Math.round(value * 100)}%`;
}

function formatDate(value?: string | null) {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("ru-RU") : value;
}

function formatCost(cost?: DraftRevision["cost"]) {
  if (!cost) return "0";
  return `${cost.total ?? 0} ${cost.currency ?? "USD"}${cost.mode ? ` · ${cost.mode}` : ""}`;
}

function buildTimeline(detail: PlanDetail) {
  return [
    {
      key: `plan:${detail.id}`,
      at: detail.createdAt,
      label: "Crowd plan создан"
    },
    ...detail.opportunities.map((opportunity) => ({
      key: `analysis:${opportunity.id}`,
      at: opportunity.observedAt,
      label: `Read-only analysis · ${actionLabel(opportunity.recommendedAction)}`
    })),
    ...detail.draftRevisions.map((revision) => ({
      key: `draft:${revision.id}`,
      at: revision.createdAt,
      label: `Draft revision ${revision.revision} · ${revision.generatorVersion ?? "operator"}`
    })),
    ...detail.approvals.map((approval) => ({
      key: `approval:${approval.id}`,
      at: approval.createdAt,
      label: `${decisionLabel(approval.decision)}${approval.revokedAt ? ` · revoked: ${approval.revocationReason ?? "yes"}` : ""}`
    })),
    ...detail.dispatchOutbox.map((item) => ({
      key: `outbox:${item.id}`,
      at: item.createdAt,
      label: `Dispatch intent · ${outboxStateLabel(item.state)}`
    }))
  ].sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime());
}

function decisionKey(planId: string, draftId: string, decision: Decision) {
  const nonce = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  return `crowd-ui:${planId}:${draftId}:${decision}:${nonce}`;
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function normalizePlanningOptions(value: unknown): PlanningOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_PLANNING_OPTIONS;
  const candidate = value as Partial<PlanningOptions>;
  if (!Array.isArray(candidate.projects) || !Array.isArray(candidate.sites)) return EMPTY_PLANNING_OPTIONS;
  return {
    projects: candidate.projects,
    sites: candidate.sites,
    constraints: candidate.constraints ?? EMPTY_PLANNING_OPTIONS.constraints
  };
}
