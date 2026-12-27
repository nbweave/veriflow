"use client";

import { useEffect, useState } from "react";
import type { DomainBatchCatalog } from "@veriflow/shared";
import { apiFetch } from "../../lib/api";
import { Button } from "../ui/button";

type Pool = { id: string; status: string; successCount: number; successGoal: number; candidateCount: number;
  examined: Array<{ domain: string; reason: string }>; lastReason: string | null; maximumUsd: number; allocatedUsd: number;
  runs: Array<{ id: string; status: string }> };
const statusLabel: Record<string, string> = { RUNNING: "В работе", PAUSED: "Приостановлен", STOPPED: "Остановлен", COMPLETED: "Цель достигнута", EXHAUSTED: "Достигнут предел", NEEDS_INPUT: "Нужно решение" };
const reasonLabel: Record<string, string> = {
  POOL_BUDGET_EXHAUSTED: "Достигнут бюджет запуска", POOL_DEADLINE_REACHED: "Истёк срок запуска",
  POOL_CANDIDATES_EXHAUSTED: "Доступные домены проверены", WAITING_MUTATION_RECONCILIATION: "Проверяется результат отправленного действия",
  PROJECT_DEFINITION_CHANGED: "Настройки проекта изменились", WAITING_ADMISSION: "Ожидается готовность исполнителя или ресурсов",
  POOL_SCAN_CONTINUES: "Подбираются следующие домены", BATCH_SCHEDULED: "Площадки переданы в обработку",
  PROJECT_BUDGET_EXHAUSTED: "Недостаточно доступного бюджета проекта", DOMAIN_BATCH_PROJECT_QUOTA_EXCEEDED: "Достигнута квота проекта",
  DOMAIN_BATCH_PROJECT_NOT_STARTABLE: "Текущее состояние проекта не позволяет продолжить", POOL_PLAN_CORRUPT: "Не удалось прочитать сохранённые настройки запуска",
};

export function AutomaticPlacementPool({ projects, disabled }: { projects: Array<{ id: string; number: string }>; disabled: boolean }) {
  const [projectId, setProjectId] = useState("");
  const [catalog, setCatalog] = useState<DomainBatchCatalog | null>(null);
  const [targetLinkId, setTargetLinkId] = useState("");
  const [goal, setGoal] = useState("20");
  const [budget, setBudget] = useState("40");
  const [maxDomains, setMaxDomains] = useState("200");
  const [research, setResearch] = useState("1");
  const [execution, setExecution] = useState("1");
  const [pools, setPools] = useState<Pool[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setCatalog(null); setTargetLinkId(""); setPools([]); setError(null);
    if (!projectId) return;
    void apiFetch<DomainBatchCatalog>(`/projects/${projectId}/domain-catalog`).then((value) => {
      if (active) { setCatalog(value); setTargetLinkId(value.targets[0]?.id ?? ""); }
    }).catch(() => { if (active) setError("Не удалось загрузить настройки проекта"); });
    const refresh = () => apiFetch<Pool[]>(`/projects/${projectId}/placement-pools`).then((value) => { if (active) setPools(value); })
      .catch(() => { if (active) setError("Не удалось обновить состояние запуска"); });
    void refresh();
    const timer = setInterval(() => void refresh(), 10_000);
    return () => { active = false; clearInterval(timer); };
  }, [projectId]);
  const start = async () => {
    setPending(true); setError(null);
    try {
      const input = { targetLinkId, successGoal: Number(goal), maximumUsd: Number(budget), maxDomains: Number(maxDomains),
        batchSize: 3, researchBudgetUsd: Number(research), executionBudgetUsd: Number(execution), maxCaptchaSolves: 2, deadlineHours: 24 };
      const request = JSON.stringify({ projectId, input });
      const storageKey = `veriflow-placement-pool:${projectId}`;
      const previous = localStorage.getItem(storageKey);
      const saved = previous ? JSON.parse(previous) as { request: string; idempotencyKey: string } : null;
      const idempotencyKey = saved?.request === request ? saved.idempotencyKey : crypto.randomUUID();
      localStorage.setItem(storageKey, JSON.stringify({ request, idempotencyKey }));
      const pool = await apiFetch<Pool>(`/projects/${projectId}/placement-pools`, { method: "POST", body: JSON.stringify({ input, idempotencyKey }) });
      localStorage.removeItem(storageKey);
      setPools((prior) => [pool, ...prior.filter((value) => value.id !== pool.id)]);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Не удалось создать запуск"); }
    finally { setPending(false); }
  };
  const control = async (id: string, action: string) => {
    setPending(true); setError(null);
    try {
      const pool = await apiFetch<Pool>(`/projects/${projectId}/placement-pools/${id}/${action}`, { method: "POST" });
      setPools((prior) => prior.map((value) => value.id === pool.id ? pool : value));
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Не удалось изменить запуск"); }
    finally { setPending(false); }
  };
  const field = "h-9 rounded-[10px] border border-input bg-background px-3 text-sm";
  const activePool = pools.some((pool) => ["RUNNING", "PAUSED", "NEEDS_INPUT"].includes(pool.status));
  return <section className="mb-5 space-y-3 rounded-xl border border-border p-4" aria-label="Автоматическое формирование пула">
    <p className="font-medium">Автоматически подобрать площадки из базы</p>
    <p className="text-sm text-muted-foreground">Задайте число новых публикаций. Система проверяет площадки и берёт следующие после завершения попыток. Засчитываются только публично подтверждённые результаты этого запуска.</p>
    <div className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">Проект<select className={field} value={projectId} disabled={pending || disabled} onChange={(event) => setProjectId(event.target.value)}>
        <option value="">Выберите проект</option>{projects.map((project) => <option key={project.id} value={project.id}>{project.number}</option>)}
      </select></label>
      <label className="grid gap-1 text-sm">Целевой адрес<select className={`${field} max-w-md`} value={targetLinkId} disabled={!catalog || pending || disabled} onChange={(event) => setTargetLinkId(event.target.value)}>
        {(catalog?.targets ?? []).map((target) => <option key={target.id} value={target.id}>{target.url}</option>)}
      </select></label>
      {[ ["Публикаций", goal, setGoal, "1", "5000"], ["Общий бюджет, $", budget, setBudget, "0.01", "100"], ["Проверить доменов, до", maxDomains, setMaxDomains, "1", "5000"],
        ["Подготовка, $/домен", research, setResearch, "0.01", "5"], ["Размещение, $/домен", execution, setExecution, "0.01", "1.15"] ].map(([label, value, setter, step, max]) =>
        <label key={label as string} className="grid gap-1 text-sm">{label as string}<input className={`${field} w-28`} type="number" min={step as string} max={max as string} step={step as string} value={value as string}
          disabled={pending || disabled} onChange={(event) => (setter as (value: string) => void)(event.target.value)} /></label>)}
      <Button disabled={pending || disabled || !targetLinkId || activePool} onClick={() => void start()}>Запустить подбор и размещение</Button>
    </div>
    <p className="text-xs text-muted-foreground">Срок запуска — 24 часа. Пределы проекта сохраняются. Непригодные площадки и ожидание подтверждения не считаются публикациями.</p>
    {pools.map((pool) => <div key={pool.id} className="space-y-2 border-t border-border pt-3">
      <p>{statusLabel[pool.status] ?? pool.status}: подтверждено {pool.successCount} из {pool.successGoal}; рассмотрено {pool.examined.length} из {pool.candidateCount} доменов.</p>
      <p className="text-xs text-muted-foreground">Выделено на попытки: {pool.allocatedUsd.toFixed(2)} из {pool.maximumUsd.toFixed(2)} $. Это верхняя граница, а не фактические расходы.</p>
      {pool.lastReason && reasonLabel[pool.lastReason] ? <p className="text-sm text-muted-foreground">{reasonLabel[pool.lastReason]}</p> : null}
      <div className="flex gap-2">
        {pool.status === "RUNNING" ? <Button variant="outline" disabled={pending || disabled} onClick={() => void control(pool.id, "pause")}>Пауза</Button> : null}
        {pool.status === "PAUSED" ? <Button variant="outline" disabled={pending || disabled} onClick={() => void control(pool.id, "resume")}>Продолжить</Button> : null}
        {["RUNNING", "PAUSED", "NEEDS_INPUT"].includes(pool.status) ? <Button variant="outline" disabled={pending || disabled} onClick={() => void control(pool.id, "stop")}>Остановить</Button> : null}
        <a className="text-sm underline" href="/projects">Открыть проекты и результаты</a>
      </div>
    </div>)}
    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
  </section>;
}
