"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle, RefreshCcw } from "lucide-react";
import type { ColumnDef } from "@tanstack/react-table";
import { AdminFilterBar, AdminPanel, EntityCell, MetaList, RowDetails, UrlValue } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { DateStack } from "../../components/DateStack";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ColumnSearch } from "../../components/TableHeaderControls";
import { DataTable } from "@/components/ui/data-table";
import { formatFallback } from "../../lib/format";
import { apiFetch } from "../../lib/api";
import { compareDate, matchesSearch } from "../../lib/list-controls";
import { findHelpStatus } from "../../lib/help-status-catalog";

interface Placement {
  id: string;
  profileUrl?: string | null;
  placedUrl: string;
  anchor?: string | null;
  fallbackAction: string;
  status: string;
  publicLinkClass?: "strict_dofollow" | "public_nofollow" | "non_indexable" | "blocked" | null;
  publicLinkReason?: string | null;
  publicLinkVerifiedAt?: string | null;
  placedAt: string;
  project: { number: string };
  site: { domain: string };
}

function formatResultStatus(status: string) {
  return findHelpStatus("work", "placement-result", status)?.labelRu ?? status;
}

function PlacementDetails({ placement }: { placement: Placement }) {
  return (
    <div className="min-w-0 [&_.row-details]:mt-0 [&_.row-details-trigger]:min-w-20 md:[&_.row-details-trigger]:w-auto">
      <RowDetails>
        <MetaList items={[
          { label: "Fallback", value: formatFallback(placement.fallbackAction) },
          { label: "Класс ссылки", value: formatResultStatus(placement.publicLinkClass ?? "unverified") },
          { label: "Причина", value: placement.publicLinkReason ?? "-" },
          { label: "Проверено", value: placement.publicLinkVerifiedAt ? <DateStack value={placement.publicLinkVerifiedAt} /> : "-" }
        ]} />
        <div className="min-w-0">
          <strong>URL размещения</strong>
          <UrlValue value={placement.placedUrl} copy />
        </div>
        {placement.profileUrl ? (
          <div className="min-w-0">
            <strong>URL профиля</strong>
            <UrlValue value={placement.profileUrl} copy />
          </div>
        ) : null}
      </RowDetails>
    </div>
  );
}

function PlacementMobileCard({ placement }: { placement: Placement }) {
  return (
    <article data-testid="result-card" className="grid min-w-0 gap-4 overflow-hidden">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <EntityCell title={<CellText value={placement.project.number} />} subtitle={<CellText value={placement.site.domain} />} />
        <DateStack value={placement.placedAt} className="shrink-0" />
      </div>
      <div className="grid min-w-0 gap-1">
        <span className="text-xs font-medium text-muted-foreground">Размещение</span>
        <UrlValue value={placement.placedUrl} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <StatusBadge status={placement.status} label={formatResultStatus(placement.status)} />
        <StatusBadge status={placement.publicLinkClass ?? "unverified"} label={formatResultStatus(placement.publicLinkClass ?? "unverified")} />
      </div>
      {placement.anchor ? (
        <div className="grid min-w-0 gap-1">
          <span className="text-xs font-medium text-muted-foreground">Анкор</span>
          <CellText value={placement.anchor} variant="clamp" />
        </div>
      ) : null}
      <PlacementDetails placement={placement} />
    </article>
  );
}

export default function ResultsPage() {
  const [placements, setPlacements] = useState<Placement[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestVersion = useRef(0);

  const visiblePlacements = useMemo(
    () =>
      placements
        .filter((placement) => matchesSearch(search, [placement.project.number, placement.site.domain, placement.profileUrl, placement.placedUrl, placement.anchor, placement.status, placement.publicLinkClass]))
        .sort((a, b) => compareDate(a.placedAt, b.placedAt, "desc")),
    [placements, search]
  );

  const columns = useMemo<ColumnDef<Placement>[]>(() => [
    {
      accessorFn: (placement) => placement.project.number,
      id: "project",
      header: "Проект",
      size: 160,
      cell: ({ row }) => <EntityCell title={<CellText value={row.original.project.number} />} subtitle={<CellText value={row.original.site.domain} />} />
    },
    {
      accessorKey: "placedUrl",
      header: "Размещение",
      size: 230,
      cell: ({ row }) => <UrlValue value={row.original.placedUrl} />
    },
    {
      accessorKey: "status",
      header: "Статус",
      size: 140,
      cell: ({ row }) => (
        <div className="status-stack">
          <StatusBadge status={row.original.status} label={formatResultStatus(row.original.status)} />
          <StatusBadge status={row.original.publicLinkClass ?? "unverified"} label={formatResultStatus(row.original.publicLinkClass ?? "unverified")} />
        </div>
      )
    },
    {
      accessorKey: "anchor",
      header: "Анкор",
      size: 176,
      cell: ({ row }) => <CellText value={row.original.anchor ?? "-"} variant="truncate" />
    },
    {
      accessorKey: "placedAt",
      header: "Дата",
      size: 110,
      cell: ({ row }) => <DateStack value={row.original.placedAt} />
    },
    {
      id: "actions",
      header: "Детали",
      enableSorting: false,
      size: 124,
      cell: ({ row }) => <PlacementDetails placement={row.original} />
    }
  ], []);

  const load = useCallback(async (signal?: AbortSignal) => {
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);

    try {
      const nextPlacements = await apiFetch<Placement[]>("/placements", { signal });
      if (signal?.aborted || requestVersion.current !== version) return;
      setPlacements(nextPlacements);
    } catch (loadError) {
      if (signal?.aborted || requestVersion.current !== version) return;
      setError(loadError instanceof Error ? loadError.message : "Не удалось загрузить результаты");
    } finally {
      if (!signal?.aborted && requestVersion.current === version) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  return (
    <>
      <PageHeader
        title="Результаты"
        subtitle="Успешные размещения"
        actions={
          <button className="btn" type="button" onClick={() => void load()} disabled={loading} aria-busy={loading}>
            {loading ? <LoaderCircle className="animate-spin" size={16} aria-hidden="true" /> : <RefreshCcw size={16} aria-hidden="true" />}
            Обновить
          </button>
        }
      />
      <AdminPanel title="Размещения">
        <AdminFilterBar>
          <ColumnSearch value={search} onChange={setSearch} placeholder="Проект, сайт, URL" />
        </AdminFilterBar>
        {error ? (
          <div className="mx-4 mt-4 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive sm:mx-5" role="alert">
            {error}
          </div>
        ) : null}
        <div data-testid="results-list" className="min-w-0 p-4 sm:p-5">
          {loading && placements.length === 0 ? (
            <div className="rounded-2xl border border-border bg-card px-4 py-12 text-center text-sm text-muted-foreground" aria-busy="true">
              Загрузка результатов…
            </div>
          ) : error && placements.length === 0 ? null : (
            <DataTable
              className="min-w-0 [&_[data-slot=table-container]]:max-w-full [&_[data-slot=table]]:min-w-[640px] [&_[data-slot=table]]:table-fixed lg:[&_[data-slot=table]]:min-w-[760px] xl:[&_[data-slot=table]]:min-w-[940px] [&_[data-slot=table-cell]]:min-w-0 [&_[data-slot=table-cell]]:overflow-hidden [&_[data-slot=table-head]]:min-w-0 [&_[data-slot=table-head]]:overflow-hidden [&_th:nth-child(4)]:hidden [&_td:nth-child(4)]:hidden xl:[&_th:nth-child(4)]:table-cell xl:[&_td:nth-child(4)]:table-cell [&_th:nth-child(5)]:hidden [&_td:nth-child(5)]:hidden lg:[&_th:nth-child(5)]:table-cell lg:[&_td:nth-child(5)]:table-cell"
              columns={columns}
              data={visiblePlacements}
              getRowId={(placement) => placement.id}
              emptyMessage="Подтверждённых размещений пока нет"
              mobileRenderer={(row) => <PlacementMobileCard placement={row.original} />}
            />
          )}
        </div>
      </AdminPanel>
    </>
  );
}
