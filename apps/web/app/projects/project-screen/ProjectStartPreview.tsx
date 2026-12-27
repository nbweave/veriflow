"use client";

import { useState } from "react";
import { AlertCircle, LoaderCircle, Play, RefreshCcw } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { Skeleton } from "../../../components/ui/skeleton";
import { DomainBatchPanel } from "../DomainBatchPanel";
import { buildProjectCanaryEnvelope, PROJECT_CANARY_BOUNDS, type ProjectQualificationPreview } from "../project-lifecycle";
import { controlClass, fieldClass } from "./form-styles";
import { formatProviderCostQuote } from "./project-view-model";
import type { Project } from "./types";

export function ProjectStartPreview(props: {
  project: Project;
  preview?: ProjectQualificationPreview;
  loading: boolean;
  starting: boolean;
  canManage?: boolean;
  previewUnavailable?: boolean;
  onRefresh: () => void;
  onClose: () => void;
  onStart: () => void;
  onStartJourney: (domain: string) => Promise<void>;
  onBatchStarted: () => Promise<void>;
}) {
  const [journeyDomain, setJourneyDomain] = useState("");
  const canManage = props.canManage !== false;
  const envelope = props.preview ? buildProjectCanaryEnvelope(props.preview) : null;
  const candidate = envelope ? props.preview?.candidates.find((item) => item.domain === envelope.canary.domain) : null;
  const targetLink = props.preview?.targetLink;

  return (
    <section className="grid gap-4 px-4 py-4 sm:px-5" aria-label={`Проверка запуска ${props.project.number}`}>
      <fieldset disabled={!canManage} className="contents"><DomainBatchPanel key={props.project.id} projectId={props.project.id} onStarted={props.onBatchStarted} /></fieldset>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">Qualification preview</h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">Read-only проверка. ProjectRun и внешняя работа ещё не создаются.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" type="button" disabled={props.loading || props.starting} onClick={props.onRefresh}>
            {props.loading ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCcw aria-hidden="true" />}Обновить
          </Button>
          <Button variant="outline" size="sm" type="button" disabled={props.starting} onClick={props.onClose}>Закрыть</Button>
        </div>
      </div>
      <form className="grid gap-3 rounded-xl border border-border bg-background px-4 py-3" onSubmit={(event) => {
        event.preventDefault();
        if (canManage && !props.loading && !props.starting && journeyDomain.trim()) void props.onStartJourney(journeyDomain);
      }}>
        <label className={fieldClass}>
          <span className="text-sm font-medium">Размещение на выбранном домене</span>
          <input className={controlClass} value={journeyDomain} onChange={(event) => setJourneyDomain(event.target.value)}
            placeholder="example.com" required maxLength={253} autoCapitalize="none" autoCorrect="off" spellCheck={false}
            disabled={props.starting || !canManage} aria-describedby={`journey-help-${props.project.id}`} />
        </label>
        <p id={`journey-help-${props.project.id}`} className="text-xs leading-5 text-muted-foreground">
          Укажите разрешённый домен без https:// и пути. Система исследует площадку, подготовит способ размещения и проверит публичный результат в пределах бюджета проекта.
        </p>
        <div><Button type="submit" disabled={!canManage || props.loading || props.starting || !journeyDomain.trim()}>
          {props.starting ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <Play aria-hidden="true" />}
          {props.starting ? "Запуск…" : "Исследовать и разместить"}
        </Button></div>
      </form>
      {props.preview ? <>
        <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-5">
          <QualificationMetric label="Пул" value={props.preview.counts.pool} />
          <QualificationMetric label="Допущено" value={props.preview.counts.admitted} />
          <QualificationMetric label="readyNow" value={props.preview.counts.readyNow} />
          <QualificationMetric label="UNKNOWN" value={props.preview.counts.boundedUnknown} />
          <QualificationMetric label="Отклонено" value={props.preview.counts.rejected} />
        </div>
        <div className="grid gap-3 rounded-xl border border-border bg-background px-4 py-4 text-xs">
          <div>
            <p className="font-medium">Бюджет проекта</p>
            <p className="mt-1 text-muted-foreground">Учтено по квитанциям и безопасным лимитам ${props.preview.budget.spentUsd.toFixed(4)} · зарезервировано ${props.preview.budget.reservedUsd.toFixed(4)} · осталось ${props.preview.budget.remainingUsd.toFixed(4)} из ${props.preview.budget.maximumUsd.toFixed(2)}</p>
          </div>
          <dl className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
            <CanaryBound label="AI" value={`$${props.preview.budget.breakdown.aiUsd.toFixed(4)}`} />
            <CanaryBound label="Browser" value={`$${props.preview.budget.breakdown.browserUsd.toFixed(4)}`} />
            <CanaryBound label="Proxy" value={`$${props.preview.budget.breakdown.proxyUsd.toFixed(4)}`} />
            <CanaryBound label="CAPTCHA" value={`$${props.preview.budget.breakdown.captchaUsd.toFixed(4)}`} />
            <CanaryBound label="Mailbox" value={`$${props.preview.budget.breakdown.mailboxUsd.toFixed(4)}`} />
            <CanaryBound label="Другие" value={`$${props.preview.budget.breakdown.otherUsd.toFixed(4)}`} />
          </dl>
        </div>
        <div className={`rounded-xl border px-4 py-3 text-xs leading-5 ${props.preview.runtime.ready ? "border-border bg-background" : "border-destructive/40 bg-destructive/5"}`}>
          <p className="font-medium">Browser runtime: {props.preview.runtime.ready ? "READY" : "BLOCKED"}</p>
          <p className="text-muted-foreground">API {props.preview.runtime.apiBrowserExecutionEnabled ? "on" : "off"}; worker browser {props.preview.runtime.workerBrowserExecutionEnabled ? "on" : "off"}; fulfillment consumer {props.preview.runtime.workerFulfillmentConsumerRunning ? "running" : "stopped"}; heartbeat {props.preview.runtime.workerHeartbeatReady ? "ready" : "not ready"}.</p>
          {props.preview.runtime.blockers.length ? <p className="break-all text-destructive">Blockers: {props.preview.runtime.blockers.join(", ")}</p> : null}
        </div>
        <div className="grid gap-2">
          <p className="text-xs font-medium">Кандидаты и blocker-коды</p>
          {props.preview.candidates.length ? props.preview.candidates.map((item) => (
            <div key={item.siteId} className="grid gap-1 rounded-xl border border-border bg-background px-4 py-3 text-xs sm:grid-cols-[minmax(0,1fr)_auto]">
              <div className="min-w-0">
                <p className="break-all font-medium">{item.domain}</p>
                <p className="break-all text-muted-foreground">account: {item.accountCapability}; adapter/authority: {item.routePreview?.adapterVersionId ?? item.candidateCanary?.candidateCanaryAuthorityId ?? "—"}; blocker: {[item.blocker, item.routeBlocker].filter(Boolean).join(", ") || "—"}</p>
                {item.costForecast ? <div className="grid gap-1 text-muted-foreground">
                  <p>Прогноз стоимости: минимум ${item.costForecast.minimumUsd.toFixed(4)} · ожидаемо {item.costForecast.status === "READY" ? `$${item.costForecast.expectedUsd.toFixed(4)}` : "не определено"} · безопасный максимум {item.costForecast.safeMaximumUsd === null ? "не определён" : `$${item.costForecast.safeMaximumUsd.toFixed(4)}`}</p>
                  <p className="break-all">По сервисам: {item.costForecast.quotes.map(formatProviderCostQuote).join(" · ")} · Другие: $0.0000</p>
                  {item.costForecast.blockers.length ? <p className="break-all text-destructive">Почему расчёт не готов: {item.costForecast.blockers.join(", ")}</p> : null}
                </div> : null}
              </div>
              <p className="font-medium">{item.readyNow ? "READY_NOW" : item.boundedUnknownCandidate ? "UNKNOWN" : item.admitted ? item.routePreview?.route ?? "BLOCKED" : "REJECTED"}</p>
            </div>
          )) : <p className="text-xs text-muted-foreground">Кандидатов нет.</p>}
        </div>
        {envelope && candidate && targetLink ? <div className="grid gap-3 rounded-xl border border-border bg-background px-4 py-4 text-xs">
          <div>
            <p className="font-medium">Точный будущий bounded canary</p>
            <p className="mt-1 break-all text-muted-foreground">{candidate.domain} → {targetLink.url}</p>
          </div>
          <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <CanaryBound label="Route" value={envelope.canary.authorityKind === "CANDIDATE_CANARY" ? "UNKNOWN / ONE-SHOT CANDIDATE" : "KNOWN / APPROVED ADAPTER"} />
            <CanaryBound label={envelope.canary.authorityKind === "CANDIDATE_CANARY" ? "Candidate authority" : "AdapterVersion"} value={candidate.routePreview?.adapterVersionId ?? candidate.candidateCanary?.candidateCanaryAuthorityId ?? "—"} />
            <CanaryBound label="TargetLinkId" value={targetLink.id} />
            <CanaryBound label="Link format" value={targetLink.linkFormat} />
            <CanaryBound label="Target URL" value={targetLink.url} />
            <CanaryBound label="Scope" value="FULL_FLOW" />
            <CanaryBound label="Placement mutation" value={`≤ ${PROJECT_CANARY_BOUNDS.maxPlacementMutations}`} />
            <CanaryBound label="Registration" value={`≤ ${envelope.canary.maxRegistrationSubmissions}`} />
            <CanaryBound label="CAPTCHA" value={`≤ ${envelope.canary.maxCaptchaSolves}`} />
            <CanaryBound label="Business retries" value={`${PROJECT_CANARY_BOUNDS.maxBusinessRetries}`} />
            <CanaryBound label="AI / total budget" value={`$${envelope.canary.perDomainAiBudgetUsd} / $${envelope.canary.globalAiBudgetUsd}`} />
          </dl>
          <div className="flex justify-end">
            <Button type="button" disabled={!canManage || props.starting || props.loading || props.previewUnavailable} onClick={props.onStart}>
              {props.starting ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <Play aria-hidden="true" />}
              {props.starting ? "Запуск…" : "Запустить этот bounded canary"}
            </Button>
          </div>
        </div> : <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertTitle>LIVE Start заблокирован</AlertTitle>
          <AlertDescription>Нужны runtime READY, readyNow ≥ 1, exact target link и либо approved KNOWN adapter, либо одноразовый approved candidate authority.</AlertDescription>
        </Alert>}
      </> : props.loading ? <div className="grid gap-2" aria-busy="true"><Skeleton className="h-16 w-full" /><Skeleton className="h-24 w-full" /></div> : null}
    </section>
  );
}

function QualificationMetric({ label, value }: { label: string; value: number }) {
  return <div className="rounded-lg border border-border bg-background px-3 py-2"><span className="text-muted-foreground">{label}</span><strong className="ml-2">{value}</strong></div>;
}

function CanaryBound({ label, value }: { label: string; value: string }) {
  return <div><dt className="text-muted-foreground">{label}</dt><dd className="break-all font-medium">{value}</dd></div>;
}
