"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCcw, RotateCcw } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { AdminFilterBar, AdminPanel, EntityCell, MetaList, RowDetails, UrlValue } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ColumnCheckbox, ColumnSearch, ColumnSelect } from "../../components/TableHeaderControls";
import { formatFallback } from "../../lib/format";
import { apiFetch } from "../../lib/api";
import { findHelpStatus } from "../../lib/help-status-catalog";
import { compareText, matchesSearch, uniqueOptions } from "../../lib/list-controls";
import { DataTable } from "@/components/ui/data-table";

interface Job {
  id: string;
  status: string;
  attempt: number;
  maxAttempts: number;
  engine?: string;
  stage?: string;
  costUsd?: number;
  publicUrl?: string | null;
  fallbackAction: string;
  finalReason?: string | null;
  project: { number: string };
  site: { domain: string };
  targetLink?: { url: string; anchor?: string | null } | null;
  proxyEndpoint?: { host: string; port: number } | null;
  emailAccount?: { email: string } | null;
}

function formatJobStatus(status: string) {
  return findHelpStatus("work", "job", status)?.labelRu ?? status;
}

export default function JobsPage() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [includeSmoke, setIncludeSmoke] = useState(false);
  const [includeLegacy, setIncludeLegacy] = useState(false);

  const statusOptions = useMemo(() => uniqueOptions(jobs.map((job) => job.status)), [jobs]);
  const visibleJobs = useMemo(
    () =>
      jobs
        .filter((job) => statusFilter === "all" || job.status === statusFilter)
        .filter((job) => matchesSearch(search, [job.project.number, job.site.domain, job.status, job.targetLink?.url]))
        .sort((a, b) => compareText(a.project.number, b.project.number, "asc")),
    [jobs, search, statusFilter]
  );

  async function load() {
    const [canonical, historical] = await Promise.all([
      apiFetch<Job[]>("/jobs/canonical"),
      includeLegacy ? apiFetch<Job[]>(`/jobs${includeSmoke ? "?includeSmoke=true" : ""}`) : Promise.resolve([]),
    ]);
    setJobs([...canonical, ...historical]);
  }

  async function recoverStale() {
    setRecovering(true);
    setError("");
    setMessage("");
    try {
      const result = await apiFetch<{ runningJobs: number; recovered: Array<{ jobId: string }> }>("/jobs/recover-stale", { method: "POST" });
      setMessage(`Проверено running: ${result.runningJobs}; восстановлено: ${result.recovered.length}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось восстановить зависшие задания");
    } finally {
      setRecovering(false);
    }
  }

  const columns: ColumnDef<Job>[] = [
    {
      accessorFn: (job) => job.project.number,
      id: "project",
      header: "Проект",
      size: 220,
      cell: ({ row }) => <EntityCell title={<CellText value={row.original.project.number} />} subtitle={<CellText value={row.original.site.domain} />} />
    },
    {
      accessorKey: "status",
      header: "Статус",
      size: 160,
      cell: ({ row }) => (
        <div className="status-stack">
          <StatusBadge status={row.original.status} label={formatJobStatus(row.original.status)} />
          <MetaList items={[{ label: "Попытка", value: `${row.original.attempt}/${row.original.maxAttempts}` }]} />
        </div>
      )
    },
    {
      accessorFn: (job) => job.targetLink?.url ?? "",
      id: "target",
      header: "Цель",
      size: 300,
      cell: ({ row }) => (
        <>
          <UrlValue value={row.original.targetLink?.url ?? null} />
          {row.original.targetLink?.anchor ? <MetaList items={[{ label: "Анкор", value: <CellText value={row.original.targetLink.anchor} variant="truncate" /> }]} /> : null}
        </>
      )
    },
    {
      accessorKey: "finalReason",
      header: "Причина",
      size: 280,
      cell: ({ row }) => <CellText value={row.original.finalReason ?? "-"} variant="clamp" />
    },
    {
      id: "actions",
      header: "Действия",
      enableSorting: false,
      size: 190,
      cell: ({ row }) => {
        const job = row.original;
        return (
          <div className="grid gap-2">
            <Link className="btn" href="/projects">Открыть проекты</Link>
            <RowDetails>
              <MetaList items={[
                { label: "Исполнение", value: job.engine === "vnext" ? "Текущий конвейер" : "Историческое задание" },
                ...(job.stage ? [{ label: "Этап", value: job.stage }] : []),
                ...(job.costUsd !== undefined ? [{ label: "Расходы", value: `$${job.costUsd.toFixed(4)}` }] : []),
                { label: "Fallback", value: formatFallback(job.fallbackAction) },
                { label: "Прокси", value: job.proxyEndpoint ? `${job.proxyEndpoint.host}:${job.proxyEndpoint.port}` : "-" },
                { label: "Почта", value: job.emailAccount?.email ?? "-" }
              ]} />
              <UrlValue value={job.targetLink?.url ?? null} copy />
              {job.publicUrl ? <UrlValue value={job.publicUrl} copy /> : null}
            </RowDetails>
          </div>
        );
      }
    }
  ];

  useEffect(() => {
    load().catch((err) => setError(err instanceof Error ? err.message : "Не удалось загрузить задания"));
  }, [includeSmoke, includeLegacy]);

  return (
    <>
      <PageHeader
        title="Задания"
        subtitle="Текущие размещения, этапы и результаты. Управление запуском — в проектах."
        actions={
          <>
            {includeLegacy ? <button className="btn" onClick={recoverStale} disabled={recovering}>
              <RotateCcw size={16} />
              Восстановить старые зависшие
            </button> : null}
            <button className="btn" onClick={load}>
              <RefreshCcw size={16} />
              Обновить
            </button>
          </>
        }
      />
      {error ? <div className="panel error-text">{error}</div> : null}
      {message ? <div className="panel">{message}</div> : null}
      <AdminPanel title="Задания" subtitle={`${visibleJobs.length} показано из ${jobs.length} рабочих заданий${includeSmoke ? " вместе со smoke" : ""}`}>
        <AdminFilterBar>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeLegacy} onChange={(event) => setIncludeLegacy(event.target.checked)} /> Показать старые задания</label>
          <ColumnSearch value={search} onChange={setSearch} placeholder="Проект, сайт, цель" />
          <ColumnSelect value={statusFilter} onChange={setStatusFilter} label="Статус заданий">
            <option value="all">Все статусы</option>
            {statusOptions.map((status) => (
              <option key={status} value={status}>
                {formatJobStatus(status)}
              </option>
            ))}
          </ColumnSelect>
          {includeLegacy ? <ColumnCheckbox checked={includeSmoke} onChange={setIncludeSmoke} label="Smoke" /> : null}
        </AdminFilterBar>
        <div className="p-4 sm:p-5">
          <DataTable columns={columns} data={visibleJobs} getRowId={(job) => job.id} emptyMessage="Заданий нет" />
        </div>
      </AdminPanel>
    </>
  );
}
