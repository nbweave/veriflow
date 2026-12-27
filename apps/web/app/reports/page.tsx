"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Download, RefreshCcw } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { AdminFilterBar, AdminPanel, EntityCell, MetaList, RowDetails } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { DateStack } from "../../components/DateStack";
import { PageHeader } from "../../components/PageHeader";
import { ColumnCheckbox, ColumnSearch } from "../../components/TableHeaderControls";
import { apiFetch, getToken } from "../../lib/api";
import { compareDate, matchesSearch } from "../../lib/list-controls";
import { DataTable } from "../../components/ui/data-table";
import { createReportsReader, reportSummaryLabels, type Report, type ReportsState } from "./report-screen/reports-reader";
import { createReportDownloader, saveReportBlob, type ReportDownloadState } from "./report-screen/report-download";

export default function ReportsPage() {
  const [list, setList] = useState<ReportsState>({ includeSmoke: false, status: "loading", reports: null });
  const [hasLoaded, setHasLoaded] = useState(false);
  const [operation, setOperation] = useState<ReportDownloadState | null>(null);
  const [includeSmoke, setIncludeSmoke] = useState(false);
  const [search, setSearch] = useState("");
  const reader = useRef<ReturnType<typeof createReportsReader> | null>(null);
  const downloader = useRef<ReturnType<typeof createReportDownloader> | null>(null);

  useEffect(() => {
    const owner = createReportsReader(includeSmoke, (path, options) => apiFetch<unknown>(path, options), (state) => {
      setList(state);
      if (state.reports !== null) setHasLoaded(true);
    });
    reader.current = owner;
    owner.load();
    return () => {
      owner.dispose();
      if (reader.current === owner) reader.current = null;
    };
  }, [includeSmoke]);

  useEffect(() => {
    const owner = createReportDownloader({ fetch: (path, options) => fetch(path, options), token: getToken, save: saveReportBlob }, setOperation);
    downloader.current = owner;
    return () => {
      owner.dispose();
      if (downloader.current === owner) downloader.current = null;
    };
  }, []);

  function changeIncludeSmoke(value: boolean) {
    if (value === includeSmoke) return;
    // Invalidate before the next effect, even for a rapid false/true/false cycle.
    reader.current?.dispose();
    reader.current = null;
    setList({ includeSmoke: value, status: "loading", reports: null });
    setIncludeSmoke(value);
  }

  const current = list.includeSmoke === includeSmoke ? list : null;
  const reports = current?.reports ?? null;
  const loading = !current || current.status === "loading";
  const stale = reports !== null && current?.status !== "ready";
  const downloading = operation?.status === "pending";
  const visibleReports = useMemo(
    () => (reports ?? [])
      .filter((report) => matchesSearch(search, [report.project.number, report.format]))
      .sort((a, b) => compareDate(a.createdAt, b.createdAt, "desc")),
    [reports, search]
  );

  const columns: ColumnDef<Report>[] = [
    {
      accessorFn: (report) => report.project.number,
      id: "project",
      header: "Проект",
      size: 240,
      cell: ({ row }) => <EntityCell title={<CellText value={row.original.project.number} />} />
    },
    {
      accessorKey: "format",
      header: "Формат",
      size: 320,
      cell: ({ row }) => {
        const summary = reportSummaryLabels(row.original.summary);
        return (
          <>
            <CellText value={row.original.format} />
            <MetaList items={[
              { label: "Готово", value: summary.progress },
              { label: "Неполный", value: summary.incomplete }
            ]} />
          </>
        );
      }
    },
    {
      accessorKey: "createdAt",
      header: "Создан",
      size: 170,
      cell: ({ row }) => <DateStack value={row.original.createdAt} />
    },
    {
      id: "actions",
      header: "Действия",
      enableSorting: false,
      size: 190,
      cell: ({ row }) => (
        <div className="grid gap-2">
          <button className="btn" type="button" disabled={downloading} aria-label={`Скачать отчёт ${row.original.id}`} onClick={() => downloader.current?.download(row.original)}><Download size={15} />{downloading && operation?.id === row.original.id ? "Скачивание…" : "Скачать"}</button>
          <RowDetails><MetaList items={[{ label: "ID", value: row.original.id }, { label: "Файл", value: row.original.filePath }]} /></RowDetails>
        </div>
      )
    }
  ];

  return (
    <>
      <PageHeader
        title="Отчеты"
        subtitle="Готовые XLSX по проектам. Неполные отчёты отмечены в строке."
        actions={<button className="btn" type="button" disabled={loading} onClick={() => reader.current?.load()}><RefreshCcw size={16} />Обновить</button>}
      />
      {current?.error ? <div className="panel" role="alert">{current.error}</div> : null}
      {operation ? (
        <div className="panel" role={operation.status === "error" ? "alert" : "status"}>
          {operation.status === "error" ? "Не удалось скачать отчёт" : operation.status === "pending" ? "Скачивание отчёта" : "Скачивание передано браузеру: отчёт"} {operation.id} (проект {operation.projectNumber}).
        </div>
      ) : null}
      <AdminPanel title="История отчётов" subtitle="Формирование отчёта не запускает новые задания.">
        <AdminFilterBar>
          <ColumnSearch value={search} onChange={setSearch} placeholder="Проект или формат" />
          <ColumnCheckbox checked={includeSmoke} onChange={changeIncludeSmoke} label="Smoke" />
        </AdminFilterBar>
        <div className="p-4 sm:p-5" aria-busy={loading}>
          {loading ? <p role="status">{stale ? "Обновление отчётов…" : "Загрузка отчётов…"}</p> : null}
          {stale ? <p role="status">Показан предыдущий результат для текущего фильтра Smoke; актуальность не подтверждена.</p> : null}
          {/* Keep table preferences after the first result, but never expose rows or
              counters without a result for the selected query. */}
          {hasLoaded || reports !== null ? (
            <div hidden={reports === null}>
              <DataTable columns={columns} data={visibleReports} getRowId={(report) => report.id} emptyMessage={reports === null ? "Данные отчётов недоступны" : stale ? "В предыдущем результате нет подходящих отчётов" : search.trim() ? "По запросу ничего не найдено" : "Отчётов пока нет"} />
            </div>
          ) : null}
          {reports === null && !loading ? <p>Данные отчётов недоступны.</p> : null}
        </div>
      </AdminPanel>
    </>
  );
}
