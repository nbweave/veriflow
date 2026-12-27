"use client";

import { StatusBadge } from "../../components/StatusBadge";
import { useState } from "react";
import { apiFetch } from "../../lib/api";
import { downloadPlacementBrief } from "./download-placement-brief";

export interface ProjectRunDecision {
  id: string;
  outcome: "selected" | "rejected";
  reason?: string | null;
  createdAt: string;
  site?: { id: string; domain: string; url?: string } | null;
}

export interface ProjectRunJob {
  id: string;
  siteId: string;
  status: string;
  queuedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface ProjectRun {
  id: string;
  sequence: number;
  projectId?: string;
  domainPlanHash?: string | null;
  status: string;
  startedAt: string;
  pausedAt?: string | null;
  stoppedAt?: string | null;
  completedAt?: string | null;
  startedBy?: { id: string; email: string } | null;
  selectionDecisions: ProjectRunDecision[];
  jobs: ProjectRunJob[];
  execution?: {
    engine: "legacy" | "vnext" | "crowd";
    total: number;
    preparing?: number;
    queued: number;
    running: number;
    succeeded: number;
    blocked: number;
    terminal: number;
  };
}

export function ProjectRunHistory(props: { projectNumber: string; runs: ProjectRun[]; loading?: boolean }) {
  const [error, setError] = useState("");
  const [downloading, setDownloading] = useState<string | null>(null);
  async function download(run: ProjectRun) {
    if (!run.projectId) return;
    setDownloading(run.id); setError("");
    try {
      const result = await apiFetch<{ markdown: string }>(`/projects/${run.projectId}/runs/${run.id}/brief`);
      downloadPlacementBrief(result.markdown);
    } catch { setError("Не удалось загрузить ТЗ запуска"); }
    finally { setDownloading(null); }
  }
  if (props.loading) {
    return <div className="px-5 py-5 text-sm text-muted-foreground" aria-busy="true">Загрузка истории запусков…</div>;
  }
  if (!props.runs.length) {
    return <div className="px-5 py-5 text-sm text-muted-foreground">Запусков пока нет.</div>;
  }

  return (
    <section className="grid gap-3 px-4 py-4 sm:px-5" aria-label={`История запусков ${props.projectNumber}`}>
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {props.runs.map((run) => {
        const execution = run.execution ?? legacyExecution(run.jobs);
        return (
          <article key={run.id} className="grid gap-3 rounded-xl border border-border bg-background px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">Запуск #{run.sequence}</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {formatDate(run.startedAt)}{run.startedBy?.email ? ` · ${run.startedBy.email}` : ""}
                </p>
              </div>
              <StatusBadge status={run.status} />
            </div>
            {run.domainPlanHash && run.projectId ? <button type="button" className="btn" disabled={downloading === run.id} onClick={() => void download(run)}>{downloading === run.id ? "Загрузка…" : "Скачать ТЗ этого запуска"}</button> : null}
            <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              <RunMetric label="Площадок" value={execution.total} />
              <RunMetric label="Успешно" value={execution.succeeded} />
              <RunMetric label="В работе" value={execution.queued + execution.running + (execution.preparing ?? 0)} />
              <RunMetric label="Требуют внимания" value={execution.blocked} />
            </dl>
            <details className="rounded-lg border border-border bg-card">
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium">Решения отбора ({run.selectionDecisions.length})</summary>
              <div className="grid gap-2 border-t border-border px-3 py-3">
                {run.selectionDecisions.length ? run.selectionDecisions.map((decision) => (
                  <div key={decision.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="min-w-0 break-all text-foreground">{decision.site?.domain ?? "Удалённая площадка"}</span>
                    <span className={decision.outcome === "selected" ? "text-emerald-600" : "text-muted-foreground"}>
                      {decision.outcome === "selected" ? "выбрано" : `отклонено: ${decision.reason ?? "без причины"}`}
                    </span>
                  </div>
                )) : <p className="text-xs text-muted-foreground">Решения ещё не записаны.</p>}
              </div>
            </details>
          </article>
        );
      })}
    </section>
  );
}

function RunMetric(props: { label: string; value: number }) {
  return (
    <div className="rounded-lg bg-secondary px-3 py-2">
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="mt-1 font-medium text-foreground">{props.value}</dd>
    </div>
  );
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("ru-RU");
}

function legacyExecution(jobs: ProjectRunJob[]) {
  const succeeded = jobs.filter((job) => job.status === "succeeded").length;
  const terminal = jobs.filter((job) => ["succeeded", "failed", "manual_review", "dead_letter", "cancelled"].includes(job.status)).length;
  return {
    total: jobs.length,
    preparing: 0,
    queued: jobs.filter((job) => ["queued", "retrying"].includes(job.status)).length,
    running: jobs.filter((job) => job.status === "running").length,
    succeeded,
    blocked: terminal - succeeded,
    terminal,
  };
}
