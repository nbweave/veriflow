"use client";

import { ChangeEvent, useEffect, useMemo, useState } from "react";
import { RefreshCcw, Upload } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { AdminFilterBar, AdminPanel, EntityCell, MetaList } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { DateStack } from "../../components/DateStack";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ColumnSearch, ColumnSelect } from "../../components/TableHeaderControls";
import { apiFetch, apiUpload } from "../../lib/api";
import { formatStatus } from "../../lib/format";
import { findHelpStatus } from "../../lib/help-status-catalog";
import { compareDate, matchesSearch, uniqueOptions } from "../../lib/list-controls";
import { DataTable } from "@/components/ui/data-table";

interface EmailAccount {
  id: string;
  email: string;
  provider?: string | null;
  status: string;
  credentialsConfigured: boolean;
  sourceFile?: string | null;
  updatedAt: string;
}

function formatEmailStatus(status: string) {
  return findHelpStatus("system", "email-account", status)?.labelRu ?? formatStatus(status);
}

export default function EmailsPage() {
  const [emails, setEmails] = useState<EmailAccount[]>([]);
  const [message, setMessage] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  const statusOptions = useMemo(() => uniqueOptions(emails.map((account) => account.status)), [emails]);
  const visibleEmails = useMemo(
    () =>
      emails
        .filter((account) => statusFilter === "all" || account.status === statusFilter)
        .filter((account) => matchesSearch(search, [account.email, account.provider, account.status]))
        .sort((a, b) => compareDate(a.updatedAt, b.updatedAt, "desc")),
    [emails, search, statusFilter]
  );

  const columns = useMemo<ColumnDef<EmailAccount>[]>(() => [
    {
      accessorKey: "email",
      header: "Email",
      size: 320,
      cell: ({ row }) => <EntityCell title={<CellText value={row.original.email} />} subtitle={<CellText value={row.original.provider ?? "-"} />} />
    },
    {
      accessorKey: "status",
      header: "Статус",
      size: 180,
      cell: ({ row }) => <div className="status-stack"><StatusBadge status={row.original.status} label={formatEmailStatus(row.original.status)} /><MetaList items={[{ label: "Секрет", value: row.original.credentialsConfigured ? "Сохранен" : "-" }]} /></div>
    },
    {
      accessorKey: "sourceFile",
      header: "Источник",
      size: 320,
      cell: ({ row }) => <CellText value={row.original.sourceFile ?? "-"} />
    },
    {
      accessorKey: "updatedAt",
      header: "Обновлено",
      size: 180,
      cell: ({ row }) => <DateStack value={row.original.updatedAt} />
    }
  ], []);

  async function load() {
    setEmails(await apiFetch<EmailAccount[]>("/emails"));
  }

  async function upload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append("file", file);
    const result = await apiUpload<{ imported: number; rejected: Array<{ line: number; reason: string }> }>("/emails/import", form);
    setMessage(`Импортировано почт: ${result.imported}; отклонено: ${result.rejected.length}`);
    await load();
  }

  useEffect(() => {
    load().catch((err) => setMessage(err instanceof Error ? err.message : "Не удалось загрузить почтовые аккаунты"));
  }, []);

  return (
    <>
      <PageHeader
        title="Почты"
        subtitle="Пул аккаунтов для регистраций. Пароли хранятся как secret refs и не показываются."
        actions={
          <>
            <label className="btn primary">
              <Upload size={16} />
              Импорт TXT/CSV
              <input type="file" accept=".txt,.csv,text/plain,text/csv" onChange={upload} hidden />
            </label>
            <button className="btn" onClick={load}>
              <RefreshCcw size={16} />
              Обновить
            </button>
          </>
        }
      />
      {message ? <div className="panel">{message}</div> : null}
      <AdminPanel title="Почтовые аккаунты">
        <AdminFilterBar>
          <ColumnSearch value={search} onChange={setSearch} placeholder="Email или провайдер" />
          <ColumnSelect value={statusFilter} onChange={setStatusFilter} label="Статус почт">
            <option value="all">Все статусы</option>
            {statusOptions.map((status) => (
              <option key={status} value={status}>
                {formatEmailStatus(status)}
              </option>
            ))}
          </ColumnSelect>
        </AdminFilterBar>
        <div className="p-4 sm:p-5">
          <DataTable columns={columns} data={visibleEmails} getRowId={(account) => account.id} emptyMessage="Почтовых аккаунтов нет" />
        </div>
      </AdminPanel>
    </>
  );
}
