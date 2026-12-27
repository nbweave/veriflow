"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { DomainBatchCatalog, DomainBatchInput, DomainBatchPreview } from "@veriflow/shared";
import { Button } from "../../components/ui/button";
import { apiFetch } from "../../lib/api";
import { downloadPlacementBrief } from "./download-placement-brief";

const control = "min-h-10 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm";

export function DomainBatchPanel(props: { projectId: string; onStarted: () => Promise<void> }) {
  const [catalog, setCatalog] = useState<DomainBatchCatalog | null>(null);
  const [search, setSearch] = useState("");
  const [historicalOnly, setHistoricalOnly] = useState(true);
  const [entries, setEntries] = useState<DomainBatchInput["entries"]>([]);
  const [researchBudgetUsd, setResearchBudget] = useState(.52);
  const [executionBudgetUsd, setExecutionBudget] = useState(.26);
  const [maxCaptchaSolves, setCaptchaLimit] = useState(1);
  const [preview, setPreview] = useState<DomainBatchPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);
  const input: DomainBatchInput = { entries, researchBudgetUsd, executionBudgetUsd, maxCaptchaSolves };
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<DomainBatchCatalog>(`/projects/${props.projectId}/domain-catalog`, { signal: controller.signal })
      .then(setCatalog).catch((err) => { if (!controller.signal.aborted) setError(String(err.message ?? err)); });
    return () => controller.abort();
  }, [props.projectId]);
  const visible = useMemo(() => (catalog?.sites ?? []).filter((site) => (!historicalOnly || site.historyCount > 0)
    && site.domain.includes(search.trim().toLowerCase())), [catalog, historicalOnly, search]);
  function invalidate() { revision.current += 1; setPreview(null); setError(""); }
  function select(domain: string) {
    invalidate();
    setEntries((current) => current.some((entry) => entry.domain === domain) ? current.filter((entry) => entry.domain !== domain)
      : current.length >= 30 || !catalog?.targets.length ? current
      : [...current, { domain, targetLinkId: catalog.targets[current.length % catalog.targets.length]!.id }]);
  }
  async function check() {
    const current = ++revision.current;
    setBusy(true); setError(""); setPreview(null);
    try {
      const next = await apiFetch<DomainBatchPreview>(`/projects/${props.projectId}/domain-batch/preview`, { method: "POST", body: JSON.stringify(input) });
      if (current === revision.current) setPreview(next);
    } catch (err) { if (current === revision.current) setError(err instanceof Error ? err.message : "Не удалось проверить состав"); }
    finally { setBusy(false); }
  }
  async function start() {
    if (!preview?.admitted || !preview.runtimeReady || busy) return;
    setBusy(true); setError("");
    try {
      await apiFetch(`/projects/${props.projectId}/domain-batch/start`, { method: "POST", body: JSON.stringify({ input: preview.plan.input, previewHash: preview.plan.previewHash }) });
      await props.onStarted();
    } catch (err) { setError(err instanceof Error ? err.message : "Не удалось запустить партию"); }
    finally { setBusy(false); }
  }
  return <section className="grid gap-4 rounded-xl border border-border bg-background p-4" aria-label="Партия площадок и ТЗ">
    <div><h3 className="text-sm font-medium">Партия площадок и ТЗ</h3>
      <p className="mt-1 text-xs text-muted-foreground">Выберите до 30 доменов и назначьте ссылки. История размещений помогает отбору; готовность маршрутов проверяется отдельно.</p></div>
    {error ? <p role="alert" className="break-all text-sm text-destructive">{error}</p> : null}
    {!catalog ? <p className="text-sm">Загрузка площадок…</p> : <>
      <input aria-label="Поиск площадки" className={control} placeholder="Найти домен" value={search} onChange={(event) => setSearch(event.target.value)} />
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={historicalOnly} onChange={(event) => setHistoricalOnly(event.target.checked)} /> Только с историей успешных размещений</label>
      <div className="max-h-64 overflow-y-auto rounded-lg border border-border">
        {visible.map((site) => <label key={site.siteId} className="flex items-center gap-3 border-b border-border p-3 text-sm last:border-0">
          <input type="checkbox" checked={entries.some((entry) => entry.domain === site.domain)} disabled={busy || entries.length >= 30 && !entries.some((entry) => entry.domain === site.domain)} onChange={() => select(site.domain)} />
          <span className="min-w-0 break-all">{site.domain}<span className="block text-xs text-muted-foreground">Исторических размещений: {site.historyCount}{!site.automationAllowed ? " · требуется разрешение" : ""}</span></span>
        </label>)}
        {!visible.length ? <p className="p-3 text-sm text-muted-foreground">Площадок по этим условиям нет.</p> : null}
      </div>
      <p className="text-sm font-medium">Выбрано: {entries.length}</p>
      {entries.map((entry) => <label key={entry.domain} className="grid gap-2 text-sm sm:grid-cols-2 sm:items-center"><span className="break-all">{entry.domain}</span>
        <select aria-label={`Целевая ссылка для ${entry.domain}`} className={control} disabled={busy} value={entry.targetLinkId} onChange={(event) => { invalidate(); setEntries((current) => current.map((row) => row.domain === entry.domain ? { ...row, targetLinkId: event.target.value } : row)); }}>
          {catalog.targets.map((target, index) => <option value={target.id} key={target.id}>{index + 1}. {target.url} · {target.anchor ?? "без анкора"}</option>)}
        </select></label>)}
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="grid gap-1 text-xs">Исследование одного домена, до $<input className={control} type="number" min={0} max={5} step={.01} value={researchBudgetUsd} disabled={busy} onChange={(event) => { invalidate(); setResearchBudget(Number(event.target.value)); }} /></label>
        <label className="grid gap-1 text-xs">Исполнение на домене, до $<input className={control} type="number" min={.01} max={1.15} step={.01} value={executionBudgetUsd} disabled={busy} onChange={(event) => { invalidate(); setExecutionBudget(Number(event.target.value)); }} /></label>
        <label className="grid gap-1 text-xs">Решений CAPTCHA на домен, до<input className={control} type="number" min={0} max={5} step={1} value={maxCaptchaSolves} disabled={busy} onChange={(event) => { invalidate(); setCaptchaLimit(Number(event.target.value)); }} /></label>
      </div>
      <Button type="button" variant="outline" disabled={busy || !entries.length} onClick={check}>{busy ? "Обработка…" : "Проверить состав и сформировать ТЗ"}</Button>
    </>}
    {preview ? <div className="grid gap-3" aria-live="polite">
      <p className="text-sm">Предел партии: ${preview.plan.maximumUsd.toFixed(2)}. Доступно в проекте: ${preview.remainingUsd.toFixed(2)}.</p>
      {preview.plan.rows.map((row) => <div key={row.domain} className="rounded-lg border border-border p-3 text-xs">
        <p className="break-all font-medium">{row.domain} → {row.targetUrl}</p>
        <p className="mt-1">{row.route === "PREPARED" ? "Адаптер подтверждён" : row.route === "CANDIDATE" ? "Маршрут подготовлен для испытания" : "Сначала потребуется исследование"} · анкор: {row.anchor ?? "URL"}</p>
        {row.blockers.length ? <p className="mt-1 break-all text-destructive">{row.blockers.join(", ")}</p> : null}
      </div>)}
      {preview.blockers.length ? <p className="break-all text-sm text-destructive">Запуск недоступен: {preview.blockers.join(", ")}. Скорректируйте состав или бюджет проекта и повторите проверку.</p> : null}
      {!preview.runtimeReady ? <p className="text-sm text-muted-foreground">Исполнение сейчас выключено или недоступно. Состав и ТЗ можно проверить до его включения.</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={() => downloadPlacementBrief(preview.briefMarkdown)}>Скачать ТЗ</Button>
        <Button type="button" disabled={busy || !preview.admitted || !preview.runtimeReady} onClick={start}>Запустить выбранные площадки ({preview.plan.rows.length})</Button>
      </div>
    </div> : null}
  </section>;
}
