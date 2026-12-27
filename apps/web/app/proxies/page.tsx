"use client";

import { ChangeEvent, useEffect, useMemo, useState } from "react";
import { RefreshCcw, ShieldCheck, Upload } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { AdminFilterBar, AdminPanel, EntityCell, MetaList, RowDetails } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { DateStack } from "../../components/DateStack";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ColumnSearch, ColumnSelect } from "../../components/TableHeaderControls";
import { apiFetch, apiUpload } from "../../lib/api";
import { compareDate, matchesSearch, uniqueOptions } from "../../lib/list-controls";
import { findHelpStatus } from "../../lib/help-status-catalog";
import { DataTable } from "@/components/ui/data-table";

interface ProxyEndpoint {
  id: string;
  host: string;
  port: number;
  protocol: string;
  status: string;
  provider?: string | null;
  type?: string | null;
  country?: string | null;
  usernameMasked?: string | null;
  credentialsConfigured: boolean;
  errorCount: number;
  sourceFile?: string | null;
  lastCheckedAt?: string | null;
  notes?: string | null;
}

function formatProxyStatus(status: string) {
  return findHelpStatus("system", "proxy-endpoint", status)?.labelRu ?? status;
}

export default function ProxiesPage() {
  const [proxies, setProxies] = useState<ProxyEndpoint[]>([]);
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  const statusOptions = useMemo(() => uniqueOptions(proxies.map((proxy) => proxy.status)), [proxies]);
  const visibleProxies = useMemo(
    () =>
      proxies
        .filter((proxy) => statusFilter === "all" || proxy.status === statusFilter)
        .filter((proxy) => matchesSearch(search, [proxy.host, proxy.provider, proxy.country, proxy.type, proxy.status, proxy.protocol]))
        .sort((a, b) => compareDate(a.lastCheckedAt, b.lastCheckedAt, "desc")),
    [proxies, search, statusFilter]
  );

  const columns = useMemo<ColumnDef<ProxyEndpoint>[]>(() => [
    {
      accessorKey: "host",
      header: "Хост",
      size: 280,
      cell: ({ row }) => (
        <EntityCell
          title={<CellText value={row.original.host} />}
          meta={<MetaList items={[{ label: "Провайдер", value: row.original.provider }, { label: "Страна", value: row.original.country }, { label: "Тип", value: row.original.type }]} />}
        />
      )
    },
    {
      accessorKey: "status",
      header: "Статус",
      size: 172,
      cell: ({ row }) => <div className="status-stack"><StatusBadge status={row.original.status} label={formatProxyStatus(row.original.status)} /><MetaList items={[{ label: "Ошибки", value: row.original.errorCount }]} /></div>
    },
    {
      id: "connection",
      accessorFn: (proxy) => `${proxy.protocol}://${proxy.host}:${proxy.port}`,
      header: "Подключение",
      size: 300,
      cell: ({ row }) => <><CellText value={`${row.original.protocol}://${row.original.host}:${row.original.port}`} /><MetaList items={[{ label: "Пользователь", value: row.original.usernameMasked ?? "-" }]} /></>
    },
    {
      accessorKey: "lastCheckedAt",
      header: "Проверка",
      size: 160,
      cell: ({ row }) => <DateStack value={row.original.lastCheckedAt} />
    },
    {
      id: "actions",
      header: "Действия",
      enableSorting: false,
      size: 250,
      cell: ({ row }) => (
        <div className="cell-actions">
          <button className="btn" onClick={() => checkOne(row.original.id)}><ShieldCheck size={15} />Проверить</button>
          <RowDetails>
            <MetaList items={[
              { label: "Секрет", value: row.original.credentialsConfigured ? "Сохранен" : "-" },
              { label: "Источник", value: row.original.sourceFile ?? "-" },
              { label: "Notes", value: row.original.notes ?? "-" }
            ]} />
          </RowDetails>
        </div>
      )
    }
  ], []);

  async function load() {
    setProxies(await apiFetch<ProxyEndpoint[]>("/proxies"));
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append("file", file);
    const result = await apiUpload<{ imported: number; rejected: Array<{ line: number; reason: string }> }>("/proxies/import", form);
    setMessage(`Импортировано прокси: ${result.imported}; отклонено: ${result.rejected.length}`);
    await load();
  }

  async function checkOne(id: string) {
    setMessage("Проверяем прокси...");
    const result = await apiFetch<{ status: string; detail: string; ip?: string }>(`/proxies/${id}/check`, { method: "POST" });
    setMessage(`Прокси ${formatProxyStatus(result.status)}: ${result.ip ?? result.detail}`);
    await load();
  }

  async function checkAll() {
    setMessage("Проверяем все прокси...");
    const result = await apiFetch<{ checked: number; active: number; failed: number }>("/proxies/check-all", { method: "POST" });
    setMessage(`Проверено: ${result.checked}; активных: ${result.active}; ошибок: ${result.failed}`);
    await load();
  }

  useEffect(() => {
    load().catch((err) => setMessage(err instanceof Error ? err.message : "Не удалось загрузить прокси"));
  }, []);

  return (
    <>
      <PageHeader
        title="Прокси"
        subtitle="Рабочий пул прокси. Доступы хранятся как secret refs и не показываются."
        actions={
          <>
            <label className="btn primary">
              <Upload size={16} />
              Импорт TXT/CSV
              <input type="file" accept=".txt,.csv,text/plain,text/csv" onChange={upload} hidden />
            </label>
            <button className="btn" onClick={checkAll}>
              <ShieldCheck size={16} />
              Проверить все
            </button>
            <button className="btn" onClick={load}>
              <RefreshCcw size={16} />
              Обновить
            </button>
          </>
        }
      />
      {message ? <div className="panel">{message}</div> : null}
      <AdminPanel title="Прокси">
        <AdminFilterBar>
          <ColumnSearch value={search} onChange={setSearch} placeholder="Хост, провайдер, страна" />
          <ColumnSelect value={statusFilter} onChange={setStatusFilter} label="Статус прокси">
            <option value="all">Все статусы</option>
            {statusOptions.map((status) => (
              <option key={status} value={status}>
                {formatProxyStatus(status)}
              </option>
            ))}
          </ColumnSelect>
        </AdminFilterBar>
        <div className="p-4 sm:p-5">
          <DataTable columns={columns} data={visibleProxies} getRowId={(proxy) => proxy.id} emptyMessage="Прокси пока не импортированы" />
        </div>
      </AdminPanel>
    </>
  );
}
