"use client";

import { useEffect, useMemo, useState } from "react";
import { Ban, Check, Loader2, Pencil, Play, Plus, RefreshCcw, Trash2, X } from "lucide-react";
import { AdminCell, AdminPanel, AdminTable, AdminTableWrap, EntityCell, MetaList, UrlValue } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { DateStack } from "../../components/DateStack";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ColumnSearch, ColumnSelect } from "../../components/TableHeaderControls";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "../../components/ui/sheet";
import { apiFetch } from "../../lib/api";
import {
  EMPTY_DISCOVERY_EXCLUSION_DRAFT, buildDiscoveryExclusionCreatePayload, buildDiscoveryExclusionUpdatePayload,
  canManageDiscoveryExclusions, discoveryExclusionExpiryState, exclusionExpiryPreset, expiryInputToIso, expiryIsoToInput,
  type DiscoveryExclusionDraft
} from "./discovery-exclusions";
import { isDiscoveryCandidateTransferred, isDiscoveryRunActive } from "./discovery-view-model";
import { CandidateDetailSheet, CandidateSummaryStrip, CandidateTable } from "./discovery-screen/candidate-components";
import { DiscoveryTabs } from "./discovery-screen/discovery-tabs";
import { RunContextBar, RunsTable, RunToolbar } from "./discovery-screen/run-components";
import { EmptyState, Field, InlineError, ModalError, ResourceError, ResourcePlaceholder } from "./discovery-screen/resource-ui";
import { CANDIDATE_STATUS_OPTIONS, displayMetric, errorMessage, formatDiscoveryReason, formatDiscoverySource, formatDiscoveryStatus, formatProjectOption, isCandidateDecisionLocked, summarizeCandidates } from "./discovery-screen/display";
import { candidateFilterOptions, filterCandidates, filterExclusions } from "./discovery-screen/filters";
import { DEFAULT_RUN_FORM, currentNumber, isValidManualAhrefsLimit, selectFormProject } from "./discovery-screen/run-form";
import { createReadSlot, runLatestRead } from "./discovery-screen/request-lifecycle";
import { useDiscoveryData } from "./discovery-screen/use-discovery-data";
import { useRunActions } from "./discovery-screen/use-run-actions";
import type { DiscoveryCandidate, DiscoveryExclusion, DiscoveryProject, ResourceState } from "./discovery-screen/types";

export default function DiscoveryPage() {
  const [message, setMessage] = useState("");
  const [modalError, setModalError] = useState("");
  const data = useDiscoveryData(setMessage);
  const { tab, setTab, runs, projects, exclusions, selectedRun, selectedCandidates, currentUser,
    runsState, projectsState, exclusionsState, candidatesState, candidatesLoaded, selectedRunIdRef, selectRun,
    loadRuns, loadExclusions, loadCandidates } = data;
  const canManage = canManageDiscoveryExclusions(currentUser?.role);
  const { runActions, busyAction, refreshing, refreshDiscovery, form, setForm, createError, createSheetOpen, createRunTriggerRef,
    setCreateSheetVisibility, createRun, runOperation, ahrefsDialogOpen, setAhrefsDialogOpen, ahrefsLimit,
    setAhrefsLimit, ahrefsForceRefresh, setAhrefsForceRefresh, ahrefsError, ahrefsRunName, openAhrefsDialog, runAhrefs,
    exporting, exportError, downloadExport } = useRunActions(data, canManage, setMessage, setModalError);

  // Candidate decisions and exclusion drafts retain their existing page lifetime.
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [reasonFilter, setReasonFilter] = useState("all");
  const [ahrefsFilter, setAhrefsFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("");
  const [candidateBusyId, setCandidateBusyId] = useState<string | null>(null);
  const [candidateDetailOpen, setCandidateDetailOpen] = useState(false);
  const [candidateDetail, setCandidateDetail] = useState<DiscoveryCandidate | null>(null);
  const [candidateDetailState, setCandidateDetailState] = useState<ResourceState>({ status: "idle" });
  const [rejectCandidate, setRejectCandidate] = useState<DiscoveryCandidate | null>(null);
  const [rejectReason, setRejectReason] = useState("manual_reject");
  const [excludeCandidate, setExcludeCandidate] = useState<DiscoveryCandidate | null>(null);
  const [candidateExclusion, setCandidateExclusion] = useState<DiscoveryExclusionDraft>({ ...EMPTY_DISCOVERY_EXCLUSION_DRAFT });
  const [manualExclusionOpen, setManualExclusionOpen] = useState(false);
  const [exclusionForm, setExclusionForm] = useState<DiscoveryExclusionDraft>({ ...EMPTY_DISCOVERY_EXCLUSION_DRAFT });
  const [exclusionBusyId, setExclusionBusyId] = useState<string | null>(null);
  const [editingExclusionId, setEditingExclusionId] = useState<string | null>(null);
  const [exclusionEdit, setExclusionEdit] = useState({ reason: "", expiresAt: "" });
  const [deleteExclusionTarget, setDeleteExclusionTarget] = useState<DiscoveryExclusion | null>(null);
  const [exclusionSearch, setExclusionSearch] = useState("");
  const [exclusionScopeFilter, setExclusionScopeFilter] = useState("all");
  const [exclusionExpiryFilter, setExclusionExpiryFilter] = useState("current");
  const [detailRead] = useState(createReadSlot);

  useEffect(() => {
    detailRead.activate();
    return () => detailRead.dispose();
  }, [detailRead]);
  useEffect(() => {
    detailRead.invalidate();
    setCandidateDetailOpen(false);
    setCandidateDetail(null);
    setCandidateDetailState({ status: "idle" });
  }, [data.selectedRunId, detailRead]);

  const { sources: sourceOptions, reasons: reasonOptions } = useMemo(() => candidateFilterOptions(selectedCandidates), [selectedCandidates]);
  const visibleCandidates = useMemo(() => filterCandidates(selectedCandidates, {
    search, status: statusFilter, source: sourceFilter, reason: reasonFilter, ahrefs: ahrefsFilter, date: dateFilter
  }), [ahrefsFilter, dateFilter, reasonFilter, search, selectedCandidates, sourceFilter, statusFilter]);
  const candidateSummary = useMemo(() => summarizeCandidates(candidatesLoaded ? selectedCandidates : undefined, visibleCandidates.length, selectedRun ?? undefined), [candidatesLoaded, selectedCandidates, selectedRun, visibleCandidates.length]);
  const visibleExclusions = useMemo(() => filterExclusions(exclusions, projects, {
    search: exclusionSearch, scope: exclusionScopeFilter, expiry: exclusionExpiryFilter
  }), [exclusionExpiryFilter, exclusionScopeFilter, exclusionSearch, exclusions, projects]);
  const sourceErrors = useMemo(() => selectedRun?.stats?.sources?.flatMap((source) => source.errors.map((error) => ({ source: formatDiscoverySource(source.source), error }))) ?? [], [selectedRun]);

  async function performCandidateAction(candidate: DiscoveryCandidate, action: "accept" | "recheck" | "reject", reason?: string) {
    if (!canManage) return;
    if (isCandidateDecisionLocked(candidate.runId, runs)) {
      setMessage("Ручные решения по кандидатам доступны после завершения запуска.");
      return;
    }
    setCandidateBusyId(candidate.id);
    setMessage("");
    try {
      const result = await apiFetch<DiscoveryCandidate>(`/discovery/candidates/${candidate.id}/${action}`, {
        method: "POST", body: reason ? JSON.stringify({ reason }) : undefined
      });
      setModalError("");
      setRejectCandidate(null);
      setMessage(action === "accept"
        ? isDiscoveryCandidateTransferred(result.status) ? "Кандидат передан в площадки." : `Кандидат не передан в площадки: ${formatDiscoveryReason(result.rejectionReason)}.`
        : action === "recheck" ? "Кандидат перепроверен." : "Кандидат отклонён.");
      await Promise.all([loadCandidates(candidate.runId, true), loadRuns(true)]);
    } catch (error) {
      const nextError = errorMessage(error, "Не удалось выполнить действие с кандидатом");
      if (action === "reject") setModalError(nextError);
      setMessage(nextError);
    } finally { setCandidateBusyId(null); }
  }

  function openRejectDialog(candidate: DiscoveryCandidate) {
    if (isCandidateDecisionLocked(candidate.runId, runs)) {
      setMessage("Ручные решения по кандидатам доступны после завершения запуска.");
      return;
    }
    setModalError("");
    setRejectReason(candidate.rejectionReason ?? "manual_reject");
    setRejectCandidate(candidate);
  }

  function openCandidateExclusionDialog(candidate: DiscoveryCandidate) {
    if (isCandidateDecisionLocked(candidate.runId, runs)) {
      setMessage("Ручные решения по кандидатам доступны после завершения запуска.");
      return;
    }
    setModalError("");
    const run = runs.find((item) => item.id === candidate.runId);
    setCandidateExclusion({ scope: run?.projectId ? "project" : "global", projectId: run?.projectId ?? "",
      targetType: "domain", target: candidate.domain, reason: candidate.rejectionReason ?? "policy_restricted", expiresAt: "" });
    setExcludeCandidate(candidate);
  }

  async function confirmCandidateExclusion() {
    if (!excludeCandidate || !canManage) return;
    if (isCandidateDecisionLocked(excludeCandidate.runId, runs)) {
      setExcludeCandidate(null);
      setMessage("Ручные решения по кандидатам доступны после завершения запуска.");
      return;
    }
    setCandidateBusyId(excludeCandidate.id);
    setMessage("");
    try {
      const reason = candidateExclusion.reason.trim();
      if (!reason) throw new Error("Укажите причину исключения");
      if (candidateExclusion.scope === "project" && !candidateExclusion.projectId) throw new Error("Выберите проект");
      await apiFetch(`/discovery/candidates/${excludeCandidate.id}/exclude`, {
        method: "POST", body: JSON.stringify({ reason, scope: candidateExclusion.scope,
          projectId: candidateExclusion.scope === "project" ? candidateExclusion.projectId : undefined,
          urlOnly: candidateExclusion.targetType === "url", expiresAt: expiryInputToIso(candidateExclusion.expiresAt) })
      });
      setModalError("");
      const runId = excludeCandidate.runId;
      setExcludeCandidate(null);
      setMessage("Кандидат добавлен в минус-список.");
      await Promise.all([loadCandidates(runId, true), loadRuns(true), loadExclusions(true)]);
    } catch (error) {
      const nextError = errorMessage(error, "Не удалось исключить кандидата");
      setModalError(nextError);
      setMessage(nextError);
    } finally { setCandidateBusyId(null); }
  }

  async function openCandidateDetail(candidate: DiscoveryCandidate) {
    if (candidate.runId !== selectedRunIdRef.current) return;
    await runLatestRead(detailRead, candidate.id, async (signal) => {
      const detail = await apiFetch<DiscoveryCandidate>(`/discovery/candidates/${candidate.id}`, { signal });
      if (!detail || detail.id !== candidate.id || detail.runId !== candidate.runId) throw new Error("Сервер не вернул карточку выбранного кандидата.");
      return detail;
    }, {
      start: () => {
        setCandidateDetail(candidate);
        setCandidateDetailOpen(true);
        setCandidateDetailState({ status: "loading" });
      },
      success: (detail) => {
        if (selectedRunIdRef.current !== candidate.runId) return;
        setCandidateDetail(detail);
        setCandidateDetailState({ status: "ready" });
      },
      error: (error) => {
        if (selectedRunIdRef.current !== candidate.runId) return;
        setCandidateDetailState({ status: "error", error: errorMessage(error, "Не удалось загрузить карточку кандидата") });
      }
    });
  }

  async function createExclusion() {
    if (!canManage) return;
    setExclusionBusyId("create");
    setMessage("");
    try {
      const payload = buildDiscoveryExclusionCreatePayload(exclusionForm);
      await apiFetch<DiscoveryExclusion>("/discovery/exclusions", { method: "POST", body: JSON.stringify(payload) });
      setModalError("");
      setExclusionForm({ ...EMPTY_DISCOVERY_EXCLUSION_DRAFT });
      setManualExclusionOpen(false);
      setMessage("Исключение добавлено в минус-список.");
      await loadExclusions(true);
    } catch (error) {
      const nextError = errorMessage(error, "Не удалось добавить исключение");
      setModalError(nextError);
      setMessage(nextError);
    } finally { setExclusionBusyId(null); }
  }

  function startEditingExclusion(exclusion: DiscoveryExclusion) {
    setEditingExclusionId(exclusion.id);
    setExclusionEdit({ reason: exclusion.reason, expiresAt: expiryIsoToInput(exclusion.expiresAt) });
  }

  async function saveExclusion(exclusion: DiscoveryExclusion) {
    if (!canManage) return;
    setExclusionBusyId(exclusion.id);
    try {
      const payload = buildDiscoveryExclusionUpdatePayload(exclusionEdit.reason, exclusionEdit.expiresAt);
      await apiFetch<DiscoveryExclusion>(`/discovery/exclusions/${exclusion.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      setEditingExclusionId(null);
      setMessage("Причина и срок исключения обновлены.");
      await loadExclusions(true);
    } catch (error) {
      setMessage(errorMessage(error, "Не удалось обновить исключение"));
    } finally { setExclusionBusyId(null); }
  }

  async function deleteExclusion() {
    if (!deleteExclusionTarget || !canManage) return;
    const exclusion = deleteExclusionTarget;
    setExclusionBusyId(exclusion.id);
    try {
      await apiFetch<{ deleted: true }>(`/discovery/exclusions/${exclusion.id}`, { method: "DELETE" });
      setModalError("");
      setDeleteExclusionTarget(null);
      setEditingExclusionId((current) => current === exclusion.id ? null : current);
      setMessage("Исключение удалено из минус-списка.");
      await loadExclusions(true);
    } catch (error) {
      const nextError = errorMessage(error, "Не удалось удалить исключение");
      setModalError(nextError);
      setMessage(nextError);
    } finally { setExclusionBusyId(null); }
  }

  return <>
    <PageHeader title="Поиск площадок" subtitle="Найдите кандидатов, проверьте их и передайте подходящие в базу площадок" actions={<>
      <button ref={createRunTriggerRef} className="btn primary" type="button" disabled={!canManage} onClick={() => setCreateSheetVisibility(true)}><Plus size={16} />Новый запуск</button>
      <button className="btn" type="button" disabled={refreshing} onClick={() => void refreshDiscovery()}>{refreshing ? <Loader2 className="discovery-spin" size={16} /> : <RefreshCcw size={16} />}Обновить</button>
    </>} />
    <div className="discovery-page">
      {currentUser?.role === "viewer" ? <div className="panel discovery-message" role="status">Режим просмотра: запуски и изменения доступны только ролям admin и operator.</div> : null}
      {message ? <div className="panel discovery-message" role="status" aria-live="polite">{message}</div> : null}
      {data.userState.status === "error" ? <ResourceError message={data.userState.error} onRetry={() => { setMessage(""); void data.loadCurrentUser(); }} /> : null}
      <DiscoveryTabs value={tab} onChange={setTab} />
      {tab === "candidates" ? <section id="discovery-panel-candidates" role="tabpanel" aria-labelledby="discovery-tab-candidates" className="discovery-tab-panel">
        <div className="discovery-run-control-panel">
          <RunContextBar runs={runs} selectedRun={selectedRun} state={runsState} onSelect={selectRun} onRetry={() => void loadRuns()} />
          {selectedRun ? <RunToolbar run={selectedRun} actions={runActions!} canManage={canManage} busyAction={busyAction} exporting={exporting} exportError={exportError}
            onStart={() => void runOperation("start")} onRepeat={() => void runOperation("repeat")} onRetry={() => void runOperation("retry-failed")} onCancel={() => void runOperation("cancel")} onAhrefs={openAhrefsDialog} onExport={(format) => void downloadExport(format)} /> : null}
        </div>
        {selectedRun?.error ? <InlineError title="Ошибка запуска" message={selectedRun.error} /> : null}
        {sourceErrors.length ? <div className="discovery-source-errors" role="alert"><strong>Ошибки источников</strong><ul>{sourceErrors.map((item, index) => <li key={`${item.source}-${index}`}><b>{item.source}:</b> {item.error}</li>)}</ul></div> : null}
        <AdminPanel className="discovery-candidates-panel !mt-0" title="Кандидаты" subtitle={!selectedRun ? "Выберите запуск" : candidatesLoaded ? `Показано ${visibleCandidates.length} из ${selectedCandidates.length} загруженных; всего в запуске: ${displayMetric(candidateSummary.total)}` : "Ожидается актуальный список кандидатов"}>
          <CandidateSummaryStrip summary={candidateSummary} selectedRun={selectedRun ?? undefined} candidates={candidatesLoaded ? selectedCandidates : undefined} state={candidatesState} />
          {selectedRun && isDiscoveryRunActive(selectedRun.status) ? <div className="discovery-candidate-decision-lock" role="note">Анализ ещё выполняется. Карточки кандидатов доступны для просмотра, а ручные решения — после завершения запуска.</div> : null}
          <div className="discovery-filter-bar">
            <ColumnSearch value={search} onChange={setSearch} placeholder="Домен, URL, причина" />
            <ColumnSelect value={statusFilter} onChange={setStatusFilter} label="Статус кандидатов"><option value="all">Все статусы</option>{CANDIDATE_STATUS_OPTIONS.map((status) => <option key={status} value={status}>{formatDiscoveryStatus(status)}</option>)}</ColumnSelect>
            <details className="discovery-filter-details"><summary>Дополнительные фильтры</summary><div className="discovery-filter-details-body">
              <ColumnSelect value={sourceFilter} onChange={setSourceFilter} label="Источник кандидатов">
                <option value="all">Все источники</option>{sourceOptions.map((source) => <option key={source} value={source}>{formatDiscoverySource(source)}</option>)}
                {sourceFilter !== "all" && !sourceOptions.includes(sourceFilter) ? <option value={sourceFilter}>{formatDiscoverySource(sourceFilter)} (нет в списке)</option> : null}
              </ColumnSelect>
              <ColumnSelect value={reasonFilter} onChange={setReasonFilter} label="Причина отклонения">
                <option value="all">Все причины</option>{reasonOptions.map((reason) => <option key={reason} value={reason}>{formatDiscoveryReason(reason)}</option>)}
                {reasonFilter !== "all" && !reasonOptions.includes(reasonFilter) ? <option value={reasonFilter}>{formatDiscoveryReason(reasonFilter)} (нет в списке)</option> : null}
              </ColumnSelect>
              <ColumnSelect value={ahrefsFilter} onChange={setAhrefsFilter} label="Ahrefs-статус"><option value="all">Ahrefs: все</option><option value="checked">С метриками</option><option value="missing">Без метрик</option><option value="pending">Ожидает Ahrefs</option><option value="cache_hit">Из кэша</option></ColumnSelect>
              <label className="column-filter column-date"><span>Дата</span><input aria-label="Дата кандидата" type="date" value={dateFilter} onChange={(event) => setDateFilter(event.target.value)} /></label>
            </div></details>
          </div>
          <CandidateTable candidates={visibleCandidates} totalSelectedCandidates={selectedCandidates.length} selectedRun={selectedRun} state={candidatesState} canManage={canManage} busyId={candidateBusyId}
            onRetry={() => { if (selectedRun) void loadCandidates(selectedRunIdRef.current); else void loadRuns(); }} onDetail={(candidate) => void openCandidateDetail(candidate)}
            onAccept={(candidate) => void performCandidateAction(candidate, "accept")} onRecheck={(candidate) => void performCandidateAction(candidate, "recheck")} onReject={openRejectDialog} onExclude={openCandidateExclusionDialog} />
        </AdminPanel>
      </section> : null}
      {tab === "runs" ? <section id="discovery-panel-runs" role="tabpanel" aria-labelledby="discovery-tab-runs" className="discovery-tab-panel"><AdminPanel className="discovery-runs-panel" title="Запуски" subtitle="Последние загруженные запуски (до 50). Выберите запуск, чтобы открыть кандидатов."><RunsTable runs={runs} selectedRun={selectedRun} state={runsState} onRetry={() => void loadRuns()} onOpen={(runId) => selectRun(runId, "candidates")} /></AdminPanel></section> : null}
      {tab === "exclusions" ? <section id="discovery-panel-exclusions" role="tabpanel" aria-labelledby="discovery-tab-exclusions" className="discovery-tab-panel">
        <AdminPanel className="discovery-exclusions-panel" title="Минус-список" subtitle={`${visibleExclusions.length} из ${exclusions.length}; истёкшие правила не блокируют кандидатов`} toolbar={canManage ? <button className="btn primary" type="button" onClick={() => { setModalError(""); setManualExclusionOpen(true); }}><Plus size={15} />Добавить</button> : null}>
          {!canManage ? <div className="discovery-readonly-note">Минус-список доступен только для чтения. Изменения разрешены ролям admin и operator.</div> : null}
          <div className="discovery-filter-bar">
            <ColumnSearch value={exclusionSearch} onChange={setExclusionSearch} placeholder="Домен, URL, причина, проект" />
            <ColumnSelect value={exclusionScopeFilter} onChange={setExclusionScopeFilter} label="Область минус-списка"><option value="all">Все области</option><option value="global">Глобальные</option><option value="project">Проектные</option></ColumnSelect>
            <ColumnSelect value={exclusionExpiryFilter} onChange={setExclusionExpiryFilter} label="Срок минус-списка"><option value="current">Действующие</option><option value="all">Все сроки</option><option value="permanent">Бессрочные</option><option value="temporary">Временные</option><option value="expired">Истёкшие</option></ColumnSelect>
          </div>
          <ExclusionsTable exclusions={visibleExclusions} projects={projects} state={exclusionsState} canManage={canManage} busyId={exclusionBusyId} editingId={editingExclusionId} edit={exclusionEdit} onEditChange={setExclusionEdit} onStartEdit={startEditingExclusion} onCancelEdit={() => setEditingExclusionId(null)} onSave={(exclusion) => void saveExclusion(exclusion)} onDelete={(exclusion) => { setModalError(""); setDeleteExclusionTarget(exclusion); }} onRetry={() => void loadExclusions()} />
        </AdminPanel>
      </section> : null}
    </div>
    <NewRunSheet open={createSheetOpen} onOpenChange={setCreateSheetVisibility} form={form} setForm={setForm} projects={projects} projectsState={projectsState} canManage={canManage} busy={busyAction === "create"} blocked={busyAction !== null && busyAction !== "refresh"} error={createError} onSave={() => void createRun(false)} onStart={() => void createRun(true)} />
    <CandidateDetailSheet open={candidateDetailOpen} onOpenChange={(open) => { setCandidateDetailOpen(open); if (!open) detailRead.invalidate(); }} candidate={candidateDetail} state={candidateDetailState} onRetry={() => { if (candidateDetail) void openCandidateDetail(candidateDetail); }} />
    <Dialog open={ahrefsDialogOpen} onOpenChange={setAhrefsDialogOpen}>
      <DialogContent>
        <DialogHeader><DialogTitle>Проверить кандидатов через Ahrefs</DialogTitle><DialogDescription>Лимит относится к запуску «{ahrefsRunName}». Внешний запрос расходует API units.</DialogDescription></DialogHeader>
        <Field label="Лимит кандидатов"><input type="number" min={1} max={100} value={ahrefsLimit} onChange={(event) => setAhrefsLimit(Number(event.target.value))} /></Field>
        {ahrefsLimit < 1 ? <div className="discovery-inline-hint">Автоматический Ahrefs выключен. Укажите ручной лимит от 1 до 100.</div> : null}
        {ahrefsError ? <ModalError message={ahrefsError} /> : null}
        <label className="checkbox-control"><input type="checkbox" checked={ahrefsForceRefresh} onChange={(event) => setAhrefsForceRefresh(event.target.checked)} />Игнорировать кэш Ahrefs</label>
        <DialogFooter><DialogClose asChild><button className="btn" type="button">Отмена</button></DialogClose><button className="btn primary" type="button" disabled={Boolean(busyAction) || !isValidManualAhrefsLimit(ahrefsLimit)} onClick={() => void runAhrefs()}>{busyAction === "ahrefs" ? <Loader2 className="discovery-spin" size={15} /> : <Play size={15} />}Запустить проверку</button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(rejectCandidate)} onOpenChange={(open) => !open && setRejectCandidate(null)}>
      <DialogContent>
        <DialogHeader><DialogTitle>Отклонить кандидата</DialogTitle><DialogDescription>{rejectCandidate?.domain}. Причина сохранится в истории проверки.</DialogDescription></DialogHeader>
        <Field label="Причина"><textarea rows={4} maxLength={1_000} value={rejectReason} onChange={(event) => setRejectReason(event.target.value)} /></Field>
        {modalError ? <ModalError message={modalError} /> : null}
        <DialogFooter><DialogClose asChild><button className="btn" type="button">Отмена</button></DialogClose><button className="btn danger" type="button" disabled={!rejectReason.trim() || candidateBusyId === rejectCandidate?.id} onClick={() => rejectCandidate && void performCandidateAction(rejectCandidate, "reject", rejectReason.trim())}><X size={15} />Отклонить</button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(excludeCandidate)} onOpenChange={(open) => !open && setExcludeCandidate(null)}>
      <DialogContent>
        <DialogHeader><DialogTitle>Добавить кандидата в минус-список</DialogTitle><DialogDescription>Правило сразу исключит {excludeCandidate?.domain} из текущих и будущих проверок выбранной области.</DialogDescription></DialogHeader>
        <ExclusionDraftFields draft={candidateExclusion} setDraft={setCandidateExclusion} projects={projects} lockTarget candidate={excludeCandidate} />
        {modalError ? <ModalError message={modalError} /> : null}
        <DialogFooter><DialogClose asChild><button className="btn" type="button">Отмена</button></DialogClose><button className="btn danger" type="button" disabled={candidateBusyId === excludeCandidate?.id || !candidateExclusion.reason.trim()} onClick={() => void confirmCandidateExclusion()}><Ban size={15} />Добавить в минус-список</button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={manualExclusionOpen} onOpenChange={(open) => { setManualExclusionOpen(open); if (!open) setModalError(""); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>Новое исключение</DialogTitle><DialogDescription>Задайте область, цель, причину и необязательный срок действия.</DialogDescription></DialogHeader>
        <ExclusionDraftFields draft={exclusionForm} setDraft={setExclusionForm} projects={projects} />
        {modalError ? <ModalError message={modalError} /> : null}
        <DialogFooter><DialogClose asChild><button className="btn" type="button">Отмена</button></DialogClose><button className="btn primary" type="button" disabled={exclusionBusyId === "create"} onClick={() => void createExclusion()}><Ban size={15} />Добавить исключение</button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={Boolean(deleteExclusionTarget)} onOpenChange={(open) => !open && setDeleteExclusionTarget(null)}>
      <DialogContent>
        <DialogHeader><DialogTitle>Удалить исключение?</DialogTitle><DialogDescription>{deleteExclusionTarget?.url ?? deleteExclusionTarget?.domain}. Кандидаты снова смогут проходить проверку минус-списка.</DialogDescription></DialogHeader>
        {modalError ? <ModalError message={modalError} /> : null}
        <DialogFooter><DialogClose asChild><button className="btn" type="button">Отмена</button></DialogClose><button className="btn danger" type="button" disabled={exclusionBusyId === deleteExclusionTarget?.id} onClick={() => void deleteExclusion()}><Trash2 size={15} />Удалить</button></DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

function ExclusionsTable({ exclusions, projects, state, canManage, busyId, editingId, edit, onEditChange, onStartEdit, onCancelEdit, onSave, onDelete, onRetry }: {
  exclusions: DiscoveryExclusion[]; projects: DiscoveryProject[]; state: ResourceState; canManage: boolean;
  busyId: string | null; editingId: string | null; edit: { reason: string; expiresAt: string };
  onEditChange: (value: { reason: string; expiresAt: string }) => void;
  onStartEdit: (exclusion: DiscoveryExclusion) => void; onCancelEdit: () => void;
  onSave: (exclusion: DiscoveryExclusion) => void; onDelete: (exclusion: DiscoveryExclusion) => void; onRetry: () => void;
}) {
  if (state.status === "idle" || state.status === "loading") return <ResourcePlaceholder label="Загружаем минус-список…" />;
  if (state.status === "error") return <ResourceError message={state.error} onRetry={onRetry} />;
  if (exclusions.length === 0) return <EmptyState title="Исключений не найдено" text="Добавьте домен или URL либо измените фильтры." />;
  return <AdminTableWrap><AdminTable className="discovery-exclusions-table table-fixed">
    <thead><tr><th>Цель</th><th>Область</th><th>Причина</th><th>Срок</th><th>Создано</th><th className="cell-actions">Действия</th></tr></thead>
    <tbody>{exclusions.map((exclusion) => {
      const editing = editingId === exclusion.id;
      const expiryState = discoveryExclusionExpiryState(exclusion.expiresAt);
      const project = projects.find((item) => item.id === exclusion.projectId);
      return <tr key={exclusion.id}>
        <AdminCell label="Цель" priority="primary"><EntityCell title={<CellText value={exclusion.domain ?? exclusion.url ?? "Цель не задана"} />} subtitle={exclusion.url ? <UrlValue value={exclusion.url} copy /> : undefined} meta={<MetaList items={[{ label: "Тип", value: exclusion.url ? "точный URL" : "весь домен" }]} />} /></AdminCell>
        <AdminCell label="Область"><StatusBadge status={exclusion.scope === "global" ? "active" : "queued"} label={exclusion.scope === "global" ? "Все проекты" : "Один проект"} />{exclusion.scope === "project" ? <div className="helper-text">{project?.number ?? exclusion.projectId ?? "Проект удалён"}</div> : null}</AdminCell>
        <AdminCell label="Причина" className="cell-message">{editing ? <textarea aria-label={`Причина исключения ${exclusion.domain ?? exclusion.url ?? exclusion.id}`} rows={3} maxLength={1_000} value={edit.reason} onChange={(event) => onEditChange({ ...edit, reason: event.target.value })} /> : <CellText value={exclusion.reason} variant="clamp" />}</AdminCell>
        <AdminCell label="Срок">{editing ? <div className="field">
          <input aria-label={`Срок исключения ${exclusion.domain ?? exclusion.url ?? exclusion.id}`} type="datetime-local" value={edit.expiresAt} onChange={(event) => onEditChange({ ...edit, expiresAt: event.target.value })} />
          <div className="toolbar">{[7, 30, 90].map((days) => <button key={days} className="btn" type="button" onClick={() => onEditChange({ ...edit, expiresAt: exclusionExpiryPreset(days) })}>{days} дн.</button>)}<button className="btn" type="button" aria-label="Бессрочно" onClick={() => onEditChange({ ...edit, expiresAt: "" })}>∞</button></div>
        </div> : <><StatusBadge status={expiryState === "expired" ? "inactive" : "active"} label={expiryState === "permanent" ? "Бессрочно" : expiryState === "expired" ? "Истекло" : "Действует"} />{exclusion.expiresAt ? <DateStack value={exclusion.expiresAt} /> : null}</>}</AdminCell>
        <AdminCell label="Создано"><DateStack value={exclusion.createdAt} /><div className="helper-text">{exclusion.user?.email ?? "системное правило"}</div></AdminCell>
        <AdminCell label="Действия" priority="actions" className="cell-actions">{canManage ? <div className="toolbar">{editing ? <>
          <button className="btn primary" type="button" disabled={busyId === exclusion.id} onClick={() => onSave(exclusion)}><Check size={14} />Сохранить</button><button className="btn" type="button" onClick={onCancelEdit}>Отмена</button>
        </> : <button className="btn" type="button" onClick={() => onStartEdit(exclusion)}><Pencil size={14} />Изменить</button>}<button className="btn danger" type="button" disabled={busyId === exclusion.id} onClick={() => onDelete(exclusion)}><Trash2 size={14} />Удалить</button></div> : <span className="helper-text">Только просмотр</span>}</AdminCell>
      </tr>;
    })}</tbody>
  </AdminTable></AdminTableWrap>;
}

function NewRunSheet({ open, onOpenChange, form, setForm, projects, projectsState, canManage, busy, blocked = false, error, onSave, onStart }: {
  open: boolean; onOpenChange: (open: boolean) => void; form: typeof DEFAULT_RUN_FORM;
  setForm: (value: typeof DEFAULT_RUN_FORM | ((current: typeof DEFAULT_RUN_FORM) => typeof DEFAULT_RUN_FORM)) => void;
  projects: DiscoveryProject[]; projectsState: ResourceState; canManage: boolean; busy: boolean; blocked?: boolean; error?: string;
  onSave: () => void; onStart: () => void;
}) {
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="right" className="discovery-sheet discovery-create-sheet w-full gap-0 overflow-hidden p-0 sm:max-w-[600px]">
      <SheetHeader className="discovery-sheet-header"><SheetTitle>Новый запуск</SheetTitle><SheetDescription>Сохраните безопасный черновик или сразу запустите анализ.</SheetDescription></SheetHeader>
      <div className="discovery-create-sheet-body" data-testid="new-run-scroll-body"><div className="form discovery-form">
        {error ? <ModalError message={error} /> : null}
        {blocked && !busy ? <div className="discovery-inline-hint" role="status">Выполняется другое действие запуска. Дождитесь его завершения.</div> : null}
        <div className="discovery-form-section-head"><span>1</span><div><strong>Контекст поиска</strong><p>Проект необязателен и лишь задаёт контекст.</p></div></div>
        <Field label="Проект"><select value={form.projectId} disabled={projectsState.status === "loading"} onChange={(event) => { const projectId = event.target.value; setForm((current) => selectFormProject(current, projectId, projects)); }}><option value="">Глобальный запуск</option>{projects.map((project) => <option key={project.id} value={project.id}>{formatProjectOption(project)}</option>)}</select></Field>
        {projectsState.status === "error" ? <div className="discovery-inline-hint">{projectsState.error}</div> : null}
        <div className="form-row">
          <Field label="Название запуска"><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Например, SaaS forums US" /></Field>
          <Field label="Язык"><select value={form.language} onChange={(event) => setForm({ ...form, language: event.target.value })}><option value="en">en</option><option value="ru">ru</option></select></Field>
        </div>
        <Field label="Темы поиска"><textarea value={form.topics} onChange={(event) => setForm({ ...form, topics: event.target.value })} rows={2} /></Field>
        <div className="form-row">
          <Field label="Целевой URL"><input value={form.targetUrl} onChange={(event) => setForm({ ...form, targetUrl: event.target.value })} /></Field>
          <Field label="Регион"><input value={form.region} onChange={(event) => setForm({ ...form, region: event.target.value })} /></Field>
        </div>
        <div className="form-row">
          <Field label="Анкор"><input value={form.anchor} onChange={(event) => setForm({ ...form, anchor: event.target.value })} /></Field>
          <Field label="Источники"><select value={form.sources} onChange={(event) => setForm({ ...form, sources: event.target.value })}><option value="manual">Ручной список</option><option value="manual,serper">Ручной список + Serper</option><option value="serper">Serper</option><option value="manual,serpapi">Ручной список + SerpApi</option><option value="serpapi">SerpApi</option></select></Field>
        </div>
        <Field label="Описание"><textarea value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} rows={3} /></Field>
        <div className="discovery-form-section-head"><span>2</span><div><strong>Безопасные ограничения</strong><p>По умолчанию: тестовый запуск, Ahrefs выключен.</p></div></div>
        <div className="form-row">
          <Field label="Лимит URL"><input type="number" min={1} max={500} value={form.maxUrls} onChange={(event) => setForm({ ...form, maxUrls: Number(event.target.value) })} /></Field>
          <Field label="Лимит доменов"><input type="number" min={1} max={500} value={form.maxDomains} onChange={(event) => setForm({ ...form, maxDomains: Number(event.target.value) })} /></Field>
        </div>
        <div className="toolbar discovery-switches">
          <label className="checkbox-control"><input type="checkbox" checked={form.respectRobots} onChange={(event) => setForm({ ...form, respectRobots: event.target.checked })} />Учитывать robots.txt</label>
          <label className="checkbox-control"><input type="checkbox" checked={form.dryRun} onChange={(event) => setForm({ ...form, dryRun: event.target.checked })} />Тестовый запуск</label>
          <label className="checkbox-control"><input type="checkbox" checked={form.ahrefsAuto} onChange={(event) => setForm({ ...form, ahrefsAuto: event.target.checked, ahrefsLimit: event.target.checked ? Math.max(1, currentNumber(form.ahrefsLimit)) : 0 })} />Автоматический Ahrefs</label>
        </div>
        {form.ahrefsAuto ? <Field label="Лимит Ahrefs"><input type="number" min={1} max={100} value={form.ahrefsLimit} onChange={(event) => setForm({ ...form, ahrefsLimit: Number(event.target.value) })} /></Field> : <div className="discovery-safe-default">Ahrefs выключен · лимит 0</div>}
        <details className="discovery-form-details"><summary>Ручной список URL</summary><div className="discovery-form-details-body"><Field label="По одному URL в строке"><textarea value={form.manualText} onChange={(event) => setForm({ ...form, manualText: event.target.value })} rows={5} /></Field></div></details>
        <details className="discovery-form-details"><summary>SEO-фильтры</summary><div className="discovery-form-details-body">
          <div className="form-row">
            <Field label="Мин. DR"><input type="number" min={0} max={100} value={form.minDomainRating} onChange={(event) => setForm({ ...form, minDomainRating: event.target.value })} /></Field>
            <Field label="Мин. UR"><input type="number" min={0} max={100} value={form.minUrlRating} onChange={(event) => setForm({ ...form, minUrlRating: event.target.value })} /></Field>
          </div>
          <div className="form-row">
            <Field label="Мин. органический трафик"><input type="number" min={0} value={form.minOrganicTraffic} onChange={(event) => setForm({ ...form, minOrganicTraffic: event.target.value })} /></Field>
            <Field label="Мин. домены-доноры"><input type="number" min={0} value={form.minRefDomains} onChange={(event) => setForm({ ...form, minRefDomains: event.target.value })} /></Field>
          </div>
          <div className="form-row">
            <Field label="Мин. ссылок"><input type="number" min={0} value={form.minBacklinks} onChange={(event) => setForm({ ...form, minBacklinks: event.target.value })} /></Field>
            <Field label="Страны трафика"><input value={form.allowedTopCountries} onChange={(event) => setForm({ ...form, allowedTopCountries: event.target.value })} placeholder="Все страны" /></Field>
          </div>
        </div></details>
      </div></div>
      <SheetFooter className="discovery-sheet-footer">
        <button className="btn" type="button" disabled={busy || blocked || !canManage} onClick={onSave}>{busy ? <Loader2 className="discovery-spin" size={15} /> : <Plus size={15} />}Сохранить черновик</button>
        <button className="btn primary" type="button" disabled={busy || blocked || !canManage} onClick={onStart}><Play size={15} />Запустить анализ</button>
      </SheetFooter>
    </SheetContent>
  </Sheet>;
}

function ExclusionDraftFields({ draft, setDraft, projects, lockTarget = false, candidate }: {
  draft: DiscoveryExclusionDraft; setDraft: (value: DiscoveryExclusionDraft | ((current: DiscoveryExclusionDraft) => DiscoveryExclusionDraft)) => void;
  projects: DiscoveryProject[]; lockTarget?: boolean; candidate?: DiscoveryCandidate | null;
}) {
  return <div className="form discovery-dialog-form">
    <div className="form-row">
      <Field label="Область действия"><select value={draft.scope} onChange={(event) => setDraft((current) => ({ ...current, scope: event.target.value as DiscoveryExclusionDraft["scope"], projectId: event.target.value === "global" ? "" : current.projectId }))}><option value="global">Все проекты</option><option value="project">Один проект</option></select></Field>
      {draft.scope === "project" ? <Field label="Проект"><select value={draft.projectId} onChange={(event) => setDraft((current) => ({ ...current, projectId: event.target.value }))}><option value="">Выберите проект</option>{projects.map((project) => <option key={project.id} value={project.id}>{formatProjectOption(project)}</option>)}</select></Field> : <div className="field"><label>Охват</label><div className="helper-text">Правило применяется ко всем запускам.</div></div>}
    </div>
    <div className="form-row">
      <Field label="Тип цели"><select value={draft.targetType} onChange={(event) => setDraft((current) => ({ ...current, targetType: event.target.value as DiscoveryExclusionDraft["targetType"], target: candidate ? event.target.value === "url" ? candidate.normalizedUrl : candidate.domain : "" }))}><option value="domain">Весь домен</option><option value="url">Точный URL</option></select></Field>
      <Field label={draft.targetType === "domain" ? "Домен" : "URL"}><input value={draft.target} readOnly={lockTarget} onChange={(event) => setDraft((current) => ({ ...current, target: event.target.value }))} placeholder={draft.targetType === "domain" ? "community.example" : "https://community.example/thread/1"} /></Field>
    </div>
    <Field label="Причина"><textarea rows={3} maxLength={1_000} value={draft.reason} onChange={(event) => setDraft((current) => ({ ...current, reason: event.target.value }))} /></Field>
    <div className="form-row">
      <Field label="Действует до"><input type="datetime-local" value={draft.expiresAt} onChange={(event) => setDraft((current) => ({ ...current, expiresAt: event.target.value }))} /></Field>
      <div className="field"><label>Быстрый срок</label><div className="toolbar">{[7, 30, 90].map((days) => <button key={days} className="btn" type="button" onClick={() => setDraft((current) => ({ ...current, expiresAt: exclusionExpiryPreset(days) }))}>{days} дн.</button>)}<button className="btn" type="button" onClick={() => setDraft((current) => ({ ...current, expiresAt: "" }))}>Бессрочно</button></div></div>
    </div>
  </div>;
}
