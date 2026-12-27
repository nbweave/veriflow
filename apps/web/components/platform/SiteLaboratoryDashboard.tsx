"use client";

import Link from "next/link";
import { AutomaticPlacementStart } from "./AutomaticPlacementStart";
import { useEffect, useMemo, useState } from "react";
import { LoaderCircle, Pause, Play, RefreshCw, Search, Square } from "lucide-react";
import { apiFetch, apiUpload } from "../../lib/api";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { buildAdapterPreparationRun, SITE_STATE_LABELS, siteStateLabel } from "./site-laboratory-presenter";
import { LaboratoryListNotice, SiteReadinessSignals } from "./SiteReadiness";
import { evidenceDateLabel, historicalStateLabel, laboratoryPageLabel } from "./site-readiness-presenter";
import type { CandidateProject, CurrentWork, PreparationPreview, SiteStateFilter, WorkAction } from "./site-laboratory-model";
import { ACCOUNT_LABELS, adapterLabel, stateVariant, usd } from "./site-laboratory-display";
import { PreparationPreviewSheet } from "./PreparationPreviewSheet";
import { SummaryCards } from "./SiteLaboratorySummary";
import { SiteDetails } from "./SiteLaboratoryDetails";
import { useSiteLaboratoryQuery } from "./useSiteLaboratoryQuery";

function workActionLabel(action: WorkAction) {
  if (action === "PAUSE") return "Пауза";
  if (action === "RESUME") return "Продолжить";
  return "Остановить";
}

function workActionIcon(action: WorkAction) {
  if (action === "PAUSE") return <Pause />;
  if (action === "RESUME") return <Play />;
  return <Square />;
}

function projectActionNotice(action: WorkAction) {
  if (action === "PAUSE") return "Проект приостановлен: новые действия не начнутся";
  if (action === "RESUME") return "Проект продолжен с сохранённого состояния";
  return "Проект остановлен: текущий атомарный шаг будет безопасно завершён";
}

export function SiteLaboratoryDashboard() {
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [stateFilter, setStateFilter] = useState<SiteStateFilter>("ALL");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [activeSiteId, setActiveSiteId] = useState<string | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreparationPreview | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [canDecideCandidates, setCanDecideCandidates] = useState(false);
  const [candidateProjects, setCandidateProjects] = useState<CandidateProject[]>([]);
  const { data, loading, error: loadError, refresh: load } = useSiteLaboratoryQuery({ offset, search, stateFilter }, setError);

  useEffect(() => {
    void Promise.all([
      apiFetch<{ role: "admin" | "operator" | "viewer" }>("/auth/me"),
      apiFetch<CandidateProject[]>("/projects"),
    ]).then(([user, projects]) => {
      setCanDecideCandidates(user.role !== "viewer");
      setCandidateProjects(projects.filter((project) => project.placementWorkflow === "direct" && ["draft", "stopped", "completed", "manual_review", "insufficient_sites", "queued", "running"].includes(project.status)));
    }).catch(() => {
      setCanDecideCandidates(false);
      setCandidateProjects([]);
    });
  }, []);

  const sites = useMemo(() => data?.sites ?? [], [data?.sites]);

  const activeSite = sites.find((site) => site.siteId === activeSiteId) ?? null;

  const toggleSite = (siteId: string) => {
    setSelectedIds((current) => current.includes(siteId) ? current.filter((id) => id !== siteId) : [...current, siteId]);
  };

  const requestPreparationPreview = async () => {
    if (selectedIds.length === 0) return;
    setPreviewPending(true);
    setError(null);
    try {
      setPreview(await apiFetch<PreparationPreview>("/site-laboratory/preview", {
        method: "POST",
        body: JSON.stringify({ kind: "PREPARE_ADAPTER", siteIds: selectedIds, concurrency: 2 })
      }));
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось проверить выбранные площадки");
    } finally {
      setPreviewPending(false);
    }
  };

  const startPreparation = async () => {
    if (!preview?.admitted || preview.selected.length === 0) return;
    setActionPending(true);
    setError(null);
    try {
      await apiFetch("/site-laboratory/runs", {
        method: "POST",
        body: JSON.stringify(buildAdapterPreparationRun(preview))
      });
      setNotice(`Исследование и подготовка сценария поставлены в очередь: ${preview.selected.length}`);
      setPreview(null);
      setSelectedIds([]);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось запустить подготовку");
    } finally {
      setActionPending(false);
    }
  };

  const controlWork = async (work: CurrentWork, action: WorkAction) => {
    setActionPending(true);
    setError(null);
    try {
      if (work.kind === "FACTORY_BATCH") {
        await apiFetch(`/site-laboratory/runs/factory/${work.id}/control`, {
          method: "POST",
          body: JSON.stringify({ action, reason: "Действие оператора в разделе Площадки" })
        });
      } else {
        if (!work.projectId) throw new Error("Проект активного размещения не найден");
        await apiFetch(`/projects/${work.projectId}/${action.toLowerCase()}`, { method: "POST" });
      }
      setNotice(work.kind === "FACTORY_BATCH" ? "Подготовка площадок остановлена" : projectActionNotice(action));
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось изменить работу");
    } finally {
      setActionPending(false);
    }
  };

  const uploadCsv = async (file: File | undefined) => {
    if (!file) return;
    setActionPending(true);
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const result = await apiUpload<{ imported: number }>("/sites/import", form);
      setNotice(`Добавлено площадок: ${result.imported}`);
      setOffset(0);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось добавить площадки");
    } finally {
      setActionPending(false);
    }
  };

  const decideCandidate = async (candidateId: string, action: "approve" | "reject", reason: string) => {
    setActionPending(true);
    setError(null);
    try {
      await apiFetch(`/platform-ai/candidates/${candidateId}/${action}`, { method: "POST", body: JSON.stringify({ reason }) });
      setNotice(action === "approve" ? "AI-сценарий одобрен для проверки внутри проекта" : "AI-сценарий отклонён");
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось сохранить решение по сценарию");
    } finally {
      setActionPending(false);
    }
  };

  const decideAdapter = async (adapterVersionId: string, action: "approve" | "reject", reason: string) => {
    setActionPending(true);
    setError(null);
    try {
      await apiFetch(`/site-laboratory/adapters/${adapterVersionId}/${action}`, { method: "POST", body: JSON.stringify({ reason }) });
      setNotice(action === "approve" ? "Версия адаптера одобрена. Следующий запуск этого домена будет KNOWN без AI-планирования." : "Версия адаптера отклонена и не будет использоваться.");
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось сохранить решение по адаптеру");
    } finally {
      setActionPending(false);
    }
  };

  const authorizeCandidate = async (projectId: string, siteId: string, candidateId: string, maxCaptchaSolves: 0 | 1 | 2) => {
    setActionPending(true);
    setError(null);
    try {
      await apiFetch(`/projects/${projectId}/candidate-canary-runs`, {
        method: "POST",
        body: JSON.stringify({ siteId, candidateId, maxCaptchaSolves })
      });
      setNotice("Одноразовый запуск создан и передан VeriFlow. Дальнейшие этапы выполняются внутри проекта.");
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось запустить сценарий в проекте");
    } finally {
      setActionPending(false);
    }
  };

  const startHandoff = async (runId: string, reason: string) => {
    setActionPending(true);
    setError(null);
    try {
      const result = await apiFetch<{ entryUrl: string }>(`/placement-conveyors/handoff/${runId}/start`, { method: "POST", body: JSON.stringify({ reason }) });
      setNotice("Открыт отдельный браузер оператора. После размещения вернитесь в карточку и укажите публичную ссылку.");
      await load();
      return result.entryUrl;
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось начать передачу оператору");
      throw requestError;
    } finally {
      setActionPending(false);
    }
  };

  const completeHandoff = async (runId: string, publicUrl: string, reason: string) => {
    setActionPending(true);
    setError(null);
    try {
      await apiFetch(`/placement-conveyors/handoff/${runId}/complete`, { method: "POST", body: JSON.stringify({ publicUrl, reason }) });
      setNotice("Публичная ссылка передана на свежую анонимную проверку. Результат с помощью оператора не войдёт в автономную цель 20 доменов.");
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось запустить проверку публичного результата");
      throw requestError;
    } finally {
      setActionPending(false);
    }
  };

  const cancelHandoff = async (runId: string, reason: string) => {
    setActionPending(true);
    setError(null);
    try {
      await apiFetch(`/placement-conveyors/handoff/${runId}/cancel`, { method: "POST", body: JSON.stringify({ reason }) });
      setNotice("Передача оператору отменена, эксклюзивная блокировка освобождена.");
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Не удалось отменить передачу оператору");
      throw requestError;
    } finally {
      setActionPending(false);
    }
  };

  if (loading && !data) {
    return <div className="flex min-h-64 items-center justify-center text-muted-foreground"><LoaderCircle className="mr-2 size-5 animate-spin" />Загружаем площадки…</div>;
  }

  return (
    <div className="space-y-6 p-4 sm:p-6">
      {error ? (
        <div className="flex items-center justify-between gap-4 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={() => void load()}>Повторить</Button>
        </div>
      ) : null}
      {notice ? <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 p-4 text-sm text-emerald-300">{notice}</div> : null}
      {data ? <>
        <SummaryCards data={data} />
        <p className="text-sm text-muted-foreground">Счётчики сайтов могут пересекаться: прошлый успех сохраняется при текущих проблемах. Это не число принятых размещений или допущенных к проекту сайтов. «Нужна помощь» включает текущие сигналы независимо от исторического этапа.</p>
      </> : null}

      {data?.currentWork.length ? (
        <Card>
          <CardHeader><CardTitle>Текущая работа</CardTitle><p className="text-sm text-muted-foreground">Показано до 20 партий подготовки и до 20 конвейеров, не общее число попыток или площадок.</p></CardHeader>
          <CardContent className="grid gap-3 md:grid-cols-2">
            {data.currentWork.map((work) => (
              <div key={`${work.kind}:${work.id}`} className="flex flex-col gap-3 rounded-xl border border-border bg-muted/20 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="font-medium">{work.kind === "FACTORY_BATCH" ? "Подготовка площадок" : "Размещение из проекта"}</div>
                  {work.projectNumber ? <div className="mt-1 text-sm text-muted-foreground">Проект {work.projectNumber}</div> : null}
                  <div className="mt-1 truncate text-sm text-muted-foreground">{work.domains.join(", ") || "Подготовка запуска"}</div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {canDecideCandidates ? work.allowedActions.map((action) => (
                    <Button key={action} size="sm" variant="outline" disabled={actionPending} onClick={() => void controlWork(work, action)}>
                      {workActionIcon(action)}{workActionLabel(action)}
                    </Button>
                  )) : null}
                  {work.projectId ? <Button asChild size="sm" variant="outline"><Link href="/projects">Открыть проект</Link></Button> : null}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="gap-4 lg:grid-cols-[1fr_auto] lg:items-center">
          <div>
            <CardTitle>Площадки</CardTitle>
            <p className="mt-2 text-sm text-muted-foreground">Каталог — не список допущенных к запуску площадок. История успехов, одобрение адаптера и текущий допуск в проекте — разные факты.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <label className="cursor-pointer">Добавить площадки (CSV)<input className="sr-only" style={{ width: 1, minHeight: 0, padding: 0 }} type="file" accept=".csv,text/csv" disabled={actionPending} onChange={(event) => { void uploadCsv(event.target.files?.[0]); event.currentTarget.value = ""; }} /></label>
            </Button>
            <Button variant="outline" onClick={() => void load()} disabled={loading}><RefreshCw className={loading ? "animate-spin" : ""} />Обновить</Button>
            <Button onClick={() => void requestPreparationPreview()} disabled={!selectedIds.length || previewPending || actionPending}>
              {previewPending ? <LoaderCircle className="animate-spin" /> : <Search />}
              Рассчитать подготовку ({selectedIds.length})
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {canDecideCandidates ? <AutomaticPlacementStart projects={candidateProjects} siteIds={selectedIds} disabled={actionPending} onStarted={(runId) => { setNotice(`Автоматическое размещение запущено: ${runId}`); setSelectedIds([]); void load(); }} /> : null}
          <div className="mb-4 grid gap-3 sm:grid-cols-[1fr_230px]">
            <Input value={search} onChange={(event) => { setSearch(event.target.value); setOffset(0); }} placeholder="Найти домен во всей базе" aria-label="Найти домен" />
            <select value={stateFilter} onChange={(event) => { setStateFilter(event.target.value as SiteStateFilter); setOffset(0); }} className="h-9 rounded-[10px] border border-input bg-background px-3 text-sm">
              <option value="ALL">Все состояния</option>
              <option value="ATTENTION">Нужна помощь</option>
              {Object.entries(SITE_STATE_LABELS).map(([value, label]) => <option key={value} value={value}>{historicalStateLabel(value, label)}</option>)}
            </select>
          </div>
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full min-w-[820px] text-left text-sm">
              <thead className="bg-muted/40 text-muted-foreground">
                <tr><th className="w-12 p-3" /><th className="p-3 font-medium">Домен</th><th className="p-3 font-medium">История / этап и сигналы</th><th className="p-3 font-medium">Адаптер</th><th className="p-3 font-medium">Аккаунт</th><th className="p-3 font-medium">Стоимость</th></tr>
              </thead>
              <tbody>
                {sites.map((site) => (
                  <tr key={site.siteId} className="cursor-pointer border-t border-border hover:bg-muted/20" onClick={() => setActiveSiteId(site.siteId)}>
                    <td className="p-3" onClick={(event) => event.stopPropagation()}><input type="checkbox" checked={selectedIds.includes(site.siteId)} onChange={() => toggleSite(site.siteId)} aria-label={`Выбрать ${site.domain}`} /></td>
                    <td className="p-3 font-medium">{site.domain}</td>
                    <td className="p-3">
                      <Badge variant={stateVariant(site.state)}>{historicalStateLabel(site.state, siteStateLabel(site.state))}</Badge>
                      <SiteReadinessSignals readiness={site.readiness} hasHistory={site.evidence.count > 0} historyAlreadyShown={site.state === "VERIFIED_PUBLIC"} />
                      {site.evidence.count > 0 ? <p className="mt-1 text-xs text-muted-foreground">{evidenceDateLabel(site.evidence.verifiedAt)}</p> : null}
                    </td>
                    <td className="p-3 text-muted-foreground">{adapterLabel(site)}</td>
                    <td className="p-3 text-muted-foreground">{ACCOUNT_LABELS[site.account.state]}</td>
                    <td className="p-3 text-muted-foreground">{usd(site.cost.actualUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <LaboratoryListNotice hasData={Boolean(data)} loading={loading} error={loadError} siteCount={sites.length} total={data?.pagination.total ?? 0} offset={data?.pagination.offset ?? 0} limit={data?.pagination.limit ?? 50} />
          </div>
          {data?.pagination ? (
            <div className="mt-4 flex flex-col gap-3 text-sm text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
              <span>{laboratoryPageLabel(sites.length, data.pagination.total, data.pagination.offset)}</span>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={loading || data.pagination.offset === 0} onClick={() => setOffset(Math.max(0, data.pagination.offset - data.pagination.limit))}>Назад</Button>
                <Button variant="outline" size="sm" disabled={loading || data.pagination.offset + data.pagination.limit >= data.pagination.total} onClick={() => setOffset(data.pagination.offset + data.pagination.limit)}>Дальше</Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <SiteDetails site={activeSite} projects={candidateProjects} canDecide={canDecideCandidates} pending={actionPending} onCandidateDecision={decideCandidate} onAdapterDecision={decideAdapter} onAuthorize={authorizeCandidate} onHandoffStart={startHandoff} onHandoffComplete={completeHandoff} onHandoffCancel={cancelHandoff} onClose={() => setActiveSiteId(null)} />
      <PreparationPreviewSheet preview={preview} pending={actionPending} onClose={() => setPreview(null)} onConfirm={() => void startPreparation()} />
    </div>
  );
}
