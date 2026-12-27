"use client";

import type { ReactNode } from "react";
import { Ban, Check, Eye, RefreshCcw, X } from "lucide-react";
import { AdminCell, AdminTable, AdminTableWrap, EntityCell, MetaList, UrlValue } from "../../../components/AdminTable";
import { CellText } from "../../../components/CellText";
import { DateStack } from "../../../components/DateStack";
import { StatusBadge } from "../../../components/StatusBadge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "../../../components/ui/sheet";
import { isDiscoveryRunActive } from "../discovery-view-model";
import { canAccept, discoveryRunCounts, displayMetric, formatAhrefsUsage, formatDiscoveryReason, formatDiscoverySource, formatDiscoveryStage, formatDiscoveryStatus, formatOptionalMetric, formatRecordEntryValue, formatRecordLabel } from "./display";
import { EmptyState, ResourceError, ResourcePlaceholder } from "./resource-ui";
import type { CandidateSummary, DiscoveryCandidate, DiscoveryRun, ResourceState } from "./types";

export function CandidateSummaryStrip({ summary, selectedRun, candidates, state }: {
  summary: CandidateSummary; selectedRun?: DiscoveryRun; candidates?: DiscoveryCandidate[]; state?: ResourceState;
}) {
  const counts = discoveryRunCounts(selectedRun, candidates);
  const ahrefs = selectedRun?.stats?.ahrefs;
  return <div className="discovery-candidate-summary">
    <div className="discovery-candidate-context">
      <span>{selectedRun ? selectedRun.sources.map(formatDiscoverySource).join(", ") : "Запуск не выбран"}</span>
      {candidates ? <span>Загружено: {candidates.length}; по фильтрам: {summary.visible}; всего в запуске: {displayMetric(summary.total)}</span> : null}
      {state && state.status !== "ready" ? <span>{state.status === "error" ? "Список не обновлён; сводка запуска — последний полученный снимок." : "Список кандидатов загружается."}</span> : null}
    </div>
    <div className="discovery-candidate-summary-grid">
      <CandidateSummaryItem label="Всего" value={displayMetric(summary.total)} />
      <CandidateSummaryItem label="Тех. прошли" value={displayMetric(counts.passed)} tone="ok" />
      <CandidateSummaryItem label="Переданы" value={displayMetric(summary.accepted)} tone="ok" />
      <CandidateSummaryItem label="Проверка" value={displayMetric(summary.review)} tone="warn" />
      <CandidateSummaryItem label="Отсеяны" value={displayMetric(summary.rejected)} tone="danger" />
      <CandidateSummaryItem label="Ahrefs units" value={displayMetric(ahrefs?.apiUnitsUsed)} />
    </div>
    {selectedRun ? <details className="discovery-run-metrics-details"><summary>Источники и Ahrefs</summary><div>
      {selectedRun.stats?.sources?.map((source) => <SummaryMetric key={source.source} label={formatDiscoverySource(source.source)} value={displayMetric(source.collected)} />)}
      <SummaryMetric label="Ahrefs выбрано" value={displayMetric(ahrefs?.selected)} />
      <SummaryMetric label="Ahrefs проверено" value={displayMetric(ahrefs?.checked)} />
      <SummaryMetric label="Из кэша" value={displayMetric(ahrefs?.cacheHits)} />
      <SummaryMetric label="Месячный расход" value={formatAhrefsUsage(ahrefs)} />
    </div></details> : null}
  </div>;
}

function CandidateSummaryItem({ label, value, tone = "neutral" }: { label: string; value: ReactNode; tone?: "neutral" | "ok" | "warn" | "danger" }) {
  return <div className={`discovery-candidate-summary-item is-${tone}`}><span>{label}</span><strong>{value}</strong></div>;
}
function SummaryMetric({ label, value }: { label: string; value: ReactNode }) {
  return <div className="discovery-summary-metric"><span>{label}</span><strong>{value}</strong></div>;
}

export function CandidateTable({ candidates, totalSelectedCandidates, selectedRun, state, canManage, busyId, onRetry, onDetail, onAccept, onRecheck, onReject, onExclude }: {
  candidates: DiscoveryCandidate[]; totalSelectedCandidates: number; selectedRun: DiscoveryRun | null;
  state: ResourceState; canManage: boolean; busyId: string | null; onRetry: () => void;
  onDetail: (candidate: DiscoveryCandidate) => void; onAccept: (candidate: DiscoveryCandidate) => void;
  onRecheck: (candidate: DiscoveryCandidate) => void; onReject: (candidate: DiscoveryCandidate) => void;
  onExclude: (candidate: DiscoveryCandidate) => void;
}) {
  const decisionsLocked = Boolean(selectedRun && isDiscoveryRunActive(selectedRun.status));
  if (state.status === "idle" || state.status === "loading") return <ResourcePlaceholder label="Загружаем кандидатов…" />;
  if (state.status === "error") return <ResourceError message={state.error} onRetry={onRetry} />;
  if (!selectedRun) return <EmptyState title="Запуск не выбран" text="Выберите запуск выше или создайте новый." />;
  if (candidates.length === 0) {
    if (totalSelectedCandidates > 0) return <EmptyState title="Нет совпадений по фильтрам" text="Сбросьте часть фильтров или измените поисковый запрос." />;
    const total = discoveryRunCounts(selectedRun).total;
    if (total !== undefined && total > 0) return <EmptyState title="В полученном списке нет кандидатов" text="Сводка запуска содержит кандидатов. Обновите данные, чтобы сверить снимки." />;
    return <EmptyState title="Кандидатов пока нет" text="Черновик ещё не запускался или анализ пока не нашёл площадки." />;
  }
  return <AdminTableWrap className="discovery-candidates-table-wrap"><AdminTable className="discovery-candidates-table table-fixed">
    <thead><tr><th className="col-main">Площадка</th><th className="col-status">Статус</th><th>Сигналы</th><th className="cell-message">Причина</th><th className="cell-date">Дата</th><th className="cell-actions">Действия</th></tr></thead>
    <tbody>{candidates.map((candidate) => <tr key={candidate.id}>
      <AdminCell label="Площадка" priority="primary" className="col-main"><EntityCell
        title={<button className="discovery-candidate-link" type="button" onClick={() => onDetail(candidate)}>{candidate.domain}</button>}
        subtitle={<span className="discovery-candidate-url-stack"><UrlValue value={candidate.normalizedUrl} copy />{candidate.title ? <CellText value={candidate.title} variant="truncate" /> : null}</span>}
        meta={<MetaList items={[{ label: "Источник", value: formatDiscoverySource(candidate.source) }, { label: "HTTP", value: candidate.httpStatus ?? "—" }]} />}
      /></AdminCell>
      <AdminCell label="Статус" className="col-status"><StatusBadge status={candidate.status} label={formatDiscoveryStatus(candidate.status)} /><div className="helper-text">{formatDiscoveryStage(candidate.stage)}</div></AdminCell>
      <AdminCell label="Сигналы"><MetaList items={[
        { label: "Движок", value: candidate.engine ?? "не определён" },
        { label: "DR", value: formatOptionalMetric(candidate.ahrefsMetrics?.domainRating) },
        { label: "Трафик", value: formatOptionalMetric(candidate.ahrefsMetrics?.organicTraffic) },
        { label: "Доноры", value: formatOptionalMetric(candidate.ahrefsMetrics?.refDomains) },
        { label: "Страна", value: candidate.ahrefsMetrics?.topCountry }
      ]} /></AdminCell>
      <AdminCell label="Причина" className="cell-message"><CellText value={formatDiscoveryReason(candidate.rejectionReason)} title={candidate.rejectionReason ?? undefined} variant="clamp" /></AdminCell>
      <AdminCell label="Дата" className="cell-date"><DateStack value={candidate.createdAt} /></AdminCell>
      <AdminCell label="Действия" priority="actions" className="cell-actions"><div className="toolbar discovery-candidate-actions">
        <button className="btn" type="button" onClick={() => onDetail(candidate)}><Eye size={14} />Карточка</button>
        {canManage && !decisionsLocked ? <DropdownMenu>
          <DropdownMenuTrigger asChild><button className="btn" type="button" disabled={busyId === candidate.id}>Действия</button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {canAccept(candidate) ? <DropdownMenuItem onSelect={() => onAccept(candidate)}><Check size={14} />Передать в площадки</DropdownMenuItem> : null}
            <DropdownMenuItem onSelect={() => onRecheck(candidate)}><RefreshCcw size={14} />Перепроверить</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onReject(candidate)}><X size={14} />Отклонить</DropdownMenuItem>
            <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => onExclude(candidate)}><Ban size={14} />В минус-список</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu> : null}
      </div></AdminCell>
    </tr>)}</tbody>
  </AdminTable></AdminTableWrap>;
}

export function CandidateDetailSheet({ open, onOpenChange, candidate, state, onRetry }: {
  open: boolean; onOpenChange: (open: boolean) => void; candidate: DiscoveryCandidate | null; state: ResourceState; onRetry?: () => void;
}) {
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="right" className="discovery-sheet discovery-candidate-sheet w-full gap-0 overflow-hidden p-0 sm:max-w-[620px]">
      <SheetHeader className="discovery-sheet-header"><SheetTitle>{candidate?.domain ?? "Карточка кандидата"}</SheetTitle><SheetDescription>{candidate?.normalizedUrl ?? "Технические и SEO-данные кандидата"}</SheetDescription></SheetHeader>
      <div className="discovery-candidate-sheet-body">
        {state.status === "idle" || state.status === "loading" ? <ResourcePlaceholder label="Загружаем карточку…" /> : null}
        {state.status === "error" ? <ResourceError message={state.error} onRetry={onRetry} /> : null}
        {candidate && state.status === "ready" ? <>
          <div className="discovery-detail-hero"><div className="discovery-detail-status"><StatusBadge status={candidate.status} label={formatDiscoveryStatus(candidate.status)} /><span>{formatDiscoveryStage(candidate.stage)}</span></div><p>Полная техническая карточка кандидата и состояние передачи в базу площадок.</p></div>
          <DetailSection title="Основные данные"><RecordGrid record={{ source: formatDiscoverySource(candidate.source), engine: candidate.engine, httpStatus: candidate.httpStatus, fetchedUrl: candidate.fetchedUrl, title: candidate.title, rejectionReason: formatDiscoveryReason(candidate.rejectionReason) }} /></DetailSection>
          <div className="discovery-detail-section-grid"><DetailSection title="Техническая проверка"><RecordGrid record={candidate.technicalSignals} empty="Технические сигналы не сохранены." /></DetailSection><DetailSection title="Индексируемость"><RecordGrid record={candidate.indexability} empty="Данные индексируемости не сохранены." /></DetailSection></div>
          <div className="discovery-detail-section-grid"><DetailSection title="Метрики Ahrefs"><RecordGrid record={candidate.ahrefsMetrics as Record<string, unknown> | null | undefined} empty="Метрики Ahrefs недоступны." /></DetailSection><DetailSection title="Передача в площадки"><RecordGrid record={candidate.siteIntakeCandidate ?? (candidate.siteIntakeCandidateId ? { id: candidate.siteIntakeCandidateId, status: "created" } : null)} empty="Кандидат ещё не передан в площадки." /></DetailSection></div>
        </> : null}
      </div>
    </SheetContent>
  </Sheet>;
}

function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="discovery-detail-section"><h3>{title}</h3>{children}</section>;
}
export function RecordGrid({ record, empty = "Нет данных." }: { record?: Record<string, unknown> | null; empty?: string }) {
  const entries = Object.entries(record ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (!entries.length) return <p className="discovery-detail-empty">{empty}</p>;
  return <dl className="discovery-record-grid">{entries.map(([key, value]) => <div key={key}><dt>{formatRecordLabel(key)}</dt><dd>{formatRecordEntryValue(key, value)}</dd></div>)}</dl>;
}
