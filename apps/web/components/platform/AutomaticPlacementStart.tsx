"use client";

import { useEffect, useRef, useState } from "react";
import type { DomainBatchCatalog, DomainBatchInput, DomainBatchPreview } from "@veriflow/shared";
import { apiFetch } from "../../lib/api";
import { Button } from "../ui/button";

type Project = { id: string; number: string; status: string };

/** One operator action enters the canonical project pipeline. A lost response
 * reuses the exact preview hash, preserving the server's idempotency boundary. */
export function AutomaticPlacementStart({ projects, siteIds, disabled, onStarted }: {
  projects: Project[]; siteIds: string[]; disabled: boolean; onStarted: (runId: string) => void;
}) {
  const [projectId, setProjectId] = useState("");
  const [catalog, setCatalog] = useState<DomainBatchCatalog | null>(null);
  const [targetId, setTargetId] = useState("");
  const [researchUsd, setResearchUsd] = useState("1");
  const [executionUsd, setExecutionUsd] = useState("1");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prepared = useRef<{ key: string; body: { input: DomainBatchInput; previewHash: string } } | null>(null);
  useEffect(() => {
    let active = true;
    setCatalog(null); setTargetId(""); setError(null);
    if (projectId) void apiFetch<DomainBatchCatalog>(`/projects/${projectId}/domain-catalog`).then((value) => {
      if (!active) return;
      setCatalog(value); setTargetId(value.targets[0]?.id ?? "");
    }).catch(() => { if (active) setError("Не удалось загрузить адреса проекта"); });
    return () => { active = false; };
  }, [projectId]);

  const start = async () => {
    if (!catalog || !targetId || pending || !siteIds.length) return;
    setPending(true); setError(null);
    try {
      const entries = siteIds.map((id) => {
        const site = catalog.sites.find((value) => value.siteId === id);
        if (!site) throw new Error("Выбранная площадка больше не доступна в каталоге");
        return { domain: site.domain, targetLinkId: targetId };
      });
      const input: DomainBatchInput = { entries, researchBudgetUsd: Number(researchUsd), executionBudgetUsd: Number(executionUsd), maxCaptchaSolves: 2 };
      if (![input.researchBudgetUsd, input.executionBudgetUsd].every((value) => Number.isFinite(value) && value > 0)) throw new Error("Укажите положительный бюджет на домен");
      const key = JSON.stringify({ projectId, input });
      if (prepared.current?.key !== key) {
        const preview = await apiFetch<DomainBatchPreview>(`/projects/${projectId}/domain-batch/preview`, { method: "POST", body: JSON.stringify(input) });
        if (!preview.admitted) throw new Error([...preview.blockers, ...preview.plan.rows.flatMap((row) => row.blockers.map((code) => `${row.domain}: ${code}`))].join("; ") || "Запуск пока недоступен");
        prepared.current = { key, body: { input, previewHash: preview.plan.previewHash } };
      }
      const result = await apiFetch<{ run: { id: string } }>(`/projects/${projectId}/domain-batch/start`, { method: "POST", body: JSON.stringify(prepared.current!.body) });
      prepared.current = null;
      onStarted(result.run.id);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Не удалось запустить размещение"); }
    finally { setPending(false); }
  };
  const selectionClass = "w-full min-w-0 h-9 rounded-[10px] border border-input bg-background px-3 text-sm";
  return <div className="mb-5 space-y-3 rounded-xl border border-border p-4">
    <p className="font-medium">Запустить</p>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(160px,1fr)_minmax(180px,1.2fr)_140px_140px_auto] xl:items-end">
      <label className="grid min-w-0 gap-1 text-sm">Проект<select className={selectionClass} value={projectId} disabled={pending || disabled} onChange={(event) => setProjectId(event.target.value)}>
        <option value="">Выберите проект</option>
        {projects.filter((project) => ["draft", "stopped", "completed", "manual_review", "insufficient_sites"].includes(project.status)).map((project) => <option key={project.id} value={project.id}>{project.number}</option>)}
      </select></label>
      <label className="grid min-w-0 gap-1 text-sm">Целевой адрес<select className={selectionClass} value={targetId} disabled={!catalog || pending || disabled} onChange={(event) => setTargetId(event.target.value)}>
        {!catalog?.targets.length ? <option value="">Выберите адрес</option> : null}
        {(catalog?.targets ?? []).map((target) => <option key={target.id} value={target.id}>{target.url}{target.anchor ? ` — ${target.anchor}` : ""}</option>)}
      </select></label>
      <label className="grid min-w-0 gap-1 text-sm">Подготовка, $/домен<input className={selectionClass} type="number" min="0.01" step="0.01" value={researchUsd} disabled={pending || disabled} onChange={(event) => setResearchUsd(event.target.value)} /></label>
      <label className="grid min-w-0 gap-1 text-sm">Размещение, $/домен<input className={selectionClass} type="number" min="0.01" step="0.01" value={executionUsd} disabled={pending || disabled} onChange={(event) => setExecutionUsd(event.target.value)} /></label>
      <Button disabled={disabled || pending || !targetId || !siteIds.length} onClick={() => void start()}>{pending ? "Запуск…" : `Запустить (${siteIds.length})`}</Button>
    </div>
    <p className="text-xs text-muted-foreground">Выбрано площадок: {siteIds.length}. Лимиты указаны на домен. Ход работы и остановка — в проекте.</p>
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
  </div>;
}
