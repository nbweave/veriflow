"use client";

import { Download, Loader2, Play, RefreshCcw, RotateCcw, Square } from "lucide-react";
import { AdminCell, AdminTable, AdminTableWrap, EntityCell, MetaList } from "../../../components/AdminTable";
import { CellText } from "../../../components/CellText";
import { DateStack, formatDateParts } from "../../../components/DateStack";
import { StatusBadge } from "../../../components/StatusBadge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu";
import type { DiscoveryRunActions } from "../discovery-view-model";
import { discoveryRunCounts, formatDiscoverySource, formatDiscoveryStatus } from "./display";
import { EmptyState, ResourceError, ResourcePlaceholder } from "./resource-ui";
import type { DiscoveryRun, ResourceState } from "./types";

export function RunContextBar({ runs, selectedRun, state, onSelect, onRetry }: {
  runs: DiscoveryRun[]; selectedRun: DiscoveryRun | null; state: ResourceState;
  onSelect: (id: string | null) => void; onRetry?: () => void;
}) {
  return <div className="discovery-run-context">
    <label><span>Выбранный запуск</span><select aria-label="Выбранный запуск" value={selectedRun?.id ?? ""} disabled={state.status === "loading" || runs.length === 0} onChange={(event) => onSelect(event.target.value || null)}>
      <option value="">Выберите запуск</option>{runs.map((run) => <option key={run.id} value={run.id}>{run.name} · {formatDiscoveryStatus(run.status)}</option>)}
    </select></label>
    {selectedRun ? <div className="discovery-run-context-meta"><StatusBadge status={selectedRun.status} label={formatDiscoveryStatus(selectedRun.status)} /><span>{selectedRun.project?.number ?? "Глобальный"}</span><span>{formatDateParts(selectedRun.createdAt).date}</span></div> : null}
    {state.status === "error" ? <ResourceError message={state.error} onRetry={onRetry} /> : null}
  </div>;
}

export function RunToolbar({ run, actions, canManage, busyAction, exporting, exportError, onStart, onRepeat, onRetry, onCancel, onAhrefs, onExport }: {
  run: DiscoveryRun; actions: DiscoveryRunActions; canManage: boolean; busyAction: string | null;
  exporting: "csv" | "xlsx" | null; exportError: string;
  onStart: () => void; onRepeat: () => void; onRetry: () => void; onCancel: () => void; onAhrefs: () => void;
  onExport: (format: "csv" | "xlsx") => void;
}) {
  const busy = Boolean(busyAction);
  return <div className="discovery-run-toolbar" aria-label={`Действия запуска ${run.name}`}>
    <div className="discovery-run-toolbar-actions">
      {actions.start ? <button className="btn primary" type="button" disabled={busy || !canManage} onClick={onStart}><Play size={15} />Запустить анализ</button> : null}
      {actions.repeat ? <button className="btn primary" type="button" disabled={busy || !canManage} onClick={onRepeat}><RotateCcw size={15} />Повторить запуск</button> : null}
      {actions.retry ? <button className="btn" type="button" disabled={busy || !canManage} onClick={onRetry}><RefreshCcw size={15} />Повторить ошибки</button> : null}
      {actions.ahrefs ? <button className="btn" type="button" disabled={busy || !canManage} onClick={onAhrefs}><Play size={15} />Проверить Ahrefs</button> : null}
      {actions.cancel ? <button className="btn danger" type="button" disabled={busy || !canManage} onClick={onCancel}><Square size={15} />Остановить</button> : null}
    </div>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><button className="btn" type="button" disabled={!actions.export || Boolean(exporting)}>{exporting ? <Loader2 className="discovery-spin" size={15} /> : <Download size={15} />}Экспорт</button></DropdownMenuTrigger>
      <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => onExport("csv")}>CSV</DropdownMenuItem><DropdownMenuItem onSelect={() => onExport("xlsx")}>XLSX</DropdownMenuItem></DropdownMenuContent>
    </DropdownMenu>
    {exportError ? <span className="discovery-export-error" role="alert">{exportError}</span> : null}
  </div>;
}

export function RunsTable({ runs, selectedRun, state, onRetry, onOpen }: {
  runs: DiscoveryRun[]; selectedRun: DiscoveryRun | null; state: ResourceState; onRetry: () => void; onOpen: (id: string) => void;
}) {
  if (state.status === "idle" || state.status === "loading") return <ResourcePlaceholder label="Загружаем запуски…" />;
  if (state.status === "error") return <ResourceError message={state.error} onRetry={onRetry} />;
  if (runs.length === 0) return <EmptyState title="Запусков пока нет" text="Создайте первый черновик поиска площадок." />;
  return <AdminTableWrap><AdminTable className="discovery-runs-table table-fixed">
    <thead><tr><th>Запуск</th><th>Статус</th><th>Кандидаты</th><th>Дата</th><th className="cell-actions">Действие</th></tr></thead>
    <tbody>{runs.map((run) => <tr key={run.id} className={run.id === selectedRun?.id ? "is-selected" : ""}>
      <AdminCell label="Запуск" priority="primary"><EntityCell title={<CellText value={run.name} />} subtitle={<CellText value={run.topics.join(", ")} />} meta={<MetaList items={[{ label: "Проект", value: run.project?.number ?? "глобальный" }, { label: "Источники", value: run.sources.map(formatDiscoverySource).join(", ") }, { label: "Цель", value: run.targetUrl }]} />} /></AdminCell>
      <AdminCell label="Статус"><StatusBadge status={run.status} label={formatDiscoveryStatus(run.status)} />{run.error ? <div className="helper-text discovery-row-error">{run.error}</div> : null}</AdminCell>
      <AdminCell label="Кандидаты"><CellText value={String(discoveryRunCounts(run).total ?? "—")} /></AdminCell>
      <AdminCell label="Дата"><DateStack value={run.createdAt} /></AdminCell>
      <AdminCell label="Действие" priority="actions" className="cell-actions"><button className="btn" type="button" onClick={() => onOpen(run.id)}>Открыть кандидатов</button></AdminCell>
    </tr>)}</tbody>
  </AdminTable></AdminTableWrap>;
}
