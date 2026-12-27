"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, RefreshCcw, X } from "lucide-react";
import { AdminCell, AdminFilterBar, AdminPanel, AdminTable, AdminTableWrap, EntityCell, MetaList, RowDetails, UrlValue } from "../../components/AdminTable";
import { CellText } from "../../components/CellText";
import { DateStack } from "../../components/DateStack";
import { PageHeader } from "../../components/PageHeader";
import { StatusBadge } from "../../components/StatusBadge";
import { ColumnSearch, ColumnSelect } from "../../components/TableHeaderControls";
import { apiFetch } from "../../lib/api";
import { compareDate, matchesSearch } from "../../lib/list-controls";
import { findHelpStatus } from "../../lib/help-status-catalog";

interface SiteCheckRun {
  id: string;
  trigger: string;
  status: string;
  stage?: string | null;
  errorType?: string | null;
  message?: string | null;
  diagnosticClass?: string | null;
  repairRecommendation?: string | null;
  repairRecommendationReason?: string | null;
  repairReviewStatus?: string | null;
  repairReviewNote?: string | null;
  repairReviewedAt?: string | null;
  screenshotPath?: string | null;
  tracePath?: string | null;
  logPath?: string | null;
  scheduledFor: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  createdAt: string;
  site: { id: string; domain: string; url: string };
  scenario?: { version: number; lastSmokeStatus?: string | null } | null;
  job?: { id: string; status: string; attempt: number; maxAttempts: number } | null;
}

function formatCheckStatus(status: string) {
  return findHelpStatus("control", "site-check", status)?.labelRu ?? status;
}

function formatRepairRecommendation(status: string) {
  return findHelpStatus("control", "repair-recommendation", status)?.labelRu ?? status;
}

function formatRepairReview(status?: string | null) {
  if (!status) return "-";
  return findHelpStatus("control", "repair-review", status)?.labelRu ?? status;
}

function formatLinkedJobStatus(status?: string | null) {
  if (!status) return "-";
  return findHelpStatus("work", "job", status)?.labelRu ?? status;
}

export default function ChecksPage() {
  const [checks, setChecks] = useState<SiteCheckRun[]>([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");

  const visibleChecks = useMemo(
    () =>
      checks
        .filter((check) => matchesSearch(search, [check.site.domain, check.site.url, check.stage, check.diagnosticClass, check.errorType, check.message]))
        .sort((a, b) => compareDate(a.scheduledFor, b.scheduledFor, "desc")),
    [checks, search]
  );

  async function load() {
    const query = statusFilter === "all" ? "" : `?status=${statusFilter}`;
    setChecks(await apiFetch<SiteCheckRun[]>(`/site-checks${query}`));
  }

  async function reviewRepair(check: SiteCheckRun, action: "approve" | "reject") {
    const note = window.prompt(action === "approve" ? "Комментарий к подтверждению repair" : "Причина отклонения repair", "");
    if (note === null) return;

    setBusy(true);
    try {
      await apiFetch(`/site-checks/${check.id}/repair/${action}`, {
        method: "POST",
        body: JSON.stringify({ note: note || undefined })
      });
      setMessage(action === "approve" ? "Repair-рекомендация подтверждена" : "Repair-рекомендация отклонена");
      await load();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Не удалось обновить repair review");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    load().catch((err) => setMessage(err instanceof Error ? err.message : "Не удалось загрузить проверки"));
  }, [statusFilter]);

  return (
    <>
      <PageHeader
        title="Проверки"
        subtitle="История проверок, диагностика и решения по проблемам. Новые размещения запускаются только через проекты VNext."
        actions={
          <button className="btn" onClick={load}>
            <RefreshCcw size={16} />
            Обновить
          </button>
        }
      />
      {message ? <div className="panel">{message}</div> : null}
      <AdminPanel title="Проверки площадок" subtitle="Откройте детали, чтобы увидеть причину, рекомендации и артефакты.">
        <AdminFilterBar>
          <ColumnSearch value={search} onChange={setSearch} placeholder="Сайт, этап, диагностика" />
          <ColumnSelect value={statusFilter} onChange={setStatusFilter} label="Статус проверок">
            <option value="all">Все статусы</option>
            <option value="queued">В очереди</option>
            <option value="running">В работе</option>
            <option value="succeeded">Успешно</option>
            <option value="retrying">Повтор</option>
            <option value="manual_review">Ручная проверка</option>
            <option value="failed">Ошибка</option>
            <option value="cancelled">Отменено</option>
          </ColumnSelect>
        </AdminFilterBar>
        <AdminTableWrap>
          <AdminTable>
            <thead>
              <tr>
                <th className="col-main">Сайт</th>
                <th className="col-status">Статус</th>
                <th>Этап</th>
                <th className="col-wide">Рекомендация</th>
                <th className="col-date">Время</th>
                <th className="col-actions-wide">Детали</th>
              </tr>
            </thead>
            <tbody>
              {visibleChecks.map((check) => (
                <tr key={check.id}>
                  <AdminCell label="Сайт" priority="primary" className="col-main">
                    <EntityCell title={<CellText value={check.site.domain} />} subtitle={<UrlValue value={check.site.url} />} />
                  </AdminCell>
                  <AdminCell label="Статус" className="col-status">
                    <StatusBadge status={check.status} label={formatCheckStatus(check.status)} />
                    {check.job ? <MetaList items={[{ label: "Попытка", value: `${check.job.attempt}/${check.job.maxAttempts}` }]} /> : null}
                  </AdminCell>
                  <AdminCell label="Этап">
                    <CellText value={check.stage ?? "-"} />
                    <MetaList items={[{ label: "Тип", value: check.errorType }, { label: "Класс", value: check.diagnosticClass ?? "-" }]} />
                  </AdminCell>
                  <AdminCell label="Рекомендация" className="col-wide cell-message">
                    {check.repairRecommendation ? <StatusBadge status={check.repairRecommendation} label={formatRepairRecommendation(check.repairRecommendation)} /> : <span className="muted">-</span>}
                    {canReviewRepair(check) ? (
                      <div className="inline-actions">
                        <button className="btn" disabled={busy} onClick={() => reviewRepair(check, "approve")}>
                          <Check size={14} />
                          Подтвердить
                        </button>
                        <button className="btn danger" disabled={busy} onClick={() => reviewRepair(check, "reject")}>
                          <X size={14} />
                          Отклонить
                        </button>
                      </div>
                    ) : null}
                  </AdminCell>
                  <AdminCell label="Время" className="col-date">
                    <DateStack value={check.createdAt} />
                  </AdminCell>
                  <AdminCell label="Детали" priority="actions" className="col-actions-wide">
                    <RowDetails>
                      <MetaList
                        items={[
                          { label: "Trigger", value: check.trigger },
                          { label: "Сценарий", value: `v${check.scenario?.version ?? "-"}` },
                          { label: "Задание", value: formatLinkedJobStatus(check.job?.status) },
                          { label: "Решение", value: formatRepairReview(check.repairReviewStatus) },
                          { label: "Started", value: <DateStack value={check.startedAt} /> },
                          { label: "Finished", value: <DateStack value={check.finishedAt} /> }
                        ]}
                      />
                      {check.repairRecommendationReason ? <CellText value={check.repairRecommendationReason} variant="clamp-3" /> : null}
                      {check.message ? <CellText value={check.message} variant="clamp-3" /> : null}
                      <ArtifactSummary check={check} />
                    </RowDetails>
                  </AdminCell>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        </AdminTableWrap>
      </AdminPanel>
    </>
  );
}

function canReviewRepair(check: SiteCheckRun) {
  return Boolean(check.repairRecommendation && check.repairRecommendation !== "none" && (!check.repairReviewStatus || check.repairReviewStatus === "pending"));
}

function ArtifactSummary({ check }: { check: SiteCheckRun }) {
  const present = [
    check.screenshotPath ? "screenshot" : "",
    check.tracePath ? "trace" : "",
    check.logPath ? "log" : ""
  ].filter(Boolean);

  if (!present.length) return "-";
  return (
    <div className="helper-text">
      <strong>Артефакты: {present.join(", ")}</strong>
      {check.screenshotPath ? <CellText value={`screenshot: ${check.screenshotPath}`} /> : null}
      {check.tracePath ? <CellText value={`trace: ${check.tracePath}`} /> : null}
      {check.logPath ? <CellText value={`log: ${check.logPath}`} /> : null}
    </div>
  );
}
