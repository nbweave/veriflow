"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { Activity, AlertCircle, ArrowRight, BriefcaseBusiness, CheckCircle2, Globe2, ListChecks, LoaderCircle, Network, RefreshCcw } from "lucide-react";
import { PageContainer } from "../../components/PageContainer";
import { PageHeader } from "../../components/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";
import { Skeleton } from "../../components/ui/skeleton";
import { apiFetch } from "../../lib/api";

export interface Dashboard {
  activeProjects: number;
  jobs: { queued: number; running: number };
  queueHealth?: { snapshot?: { waitingJobs?: number; activeJobs?: number } };
  verifiedPublic?: { sites: number; placements: number; autonomousSites: number; humanAssistedSites: number };
  resources?: { proxies?: { active: number; failed: number; total: number } };
}

export default function DashboardPage() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  async function load() {
    setError("");
    if (data) setRefreshing(true);
    else setLoading(true);

    try {
      setData(await apiFetch<Dashboard>("/dashboard"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить дашборд");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <PageContainer width="standard">
      <PageHeader
        title="Обзор"
        subtitle="Текущая работа и публично подтверждённые результаты"
        actions={
          <Button variant="outline" onClick={load} disabled={loading || refreshing}>
            {loading || refreshing ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : <RefreshCcw aria-hidden="true" />}
            {refreshing ? "Обновление…" : "Обновить"}
          </Button>
        }
      />

      {error ? (
        <Alert variant="destructive" className="mb-4">
          <AlertCircle aria-hidden="true" />
          <AlertTitle>Не удалось обновить данные</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {loading && !data ? <DashboardSkeleton /> : null}
      {data ? <DashboardContent data={data} /> : null}

      {!loading && !data ? (
        <Card className="items-center justify-center px-6 py-14 text-center">
          <AlertCircle className="mb-4 size-8 text-muted-foreground" aria-hidden="true" />
          <CardTitle>Данные обзора недоступны</CardTitle>
          <CardDescription className="mt-2 max-w-md">Повторите загрузку. До успешного ответа система не показывает нулевые показатели.</CardDescription>
          <Button onClick={load} className="mt-5">Повторить</Button>
        </Card>
      ) : null}
    </PageContainer>
  );
}

function DashboardContent({ data }: { data: Dashboard }) {
  const waitingJobs = data.queueHealth?.snapshot?.waitingJobs ?? data.jobs.queued;
  const runningJobs = data.queueHealth?.snapshot?.activeJobs ?? data.jobs.running;
  const confirmed = data.verifiedPublic;
  const proxies = data.resources?.proxies;

  return (
    <div className="grid gap-4 lg:gap-5">
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Главные показатели">
        <Metric label="Активные проекты" value={data.activeProjects} description="в очереди и в работе" icon={<BriefcaseBusiness />} tone="primary" />
        <Metric label="Подтверждённые домены" value={confirmed?.sites} description="с публично проверенным размещением" icon={<Globe2 />} tone="info" />
        <Metric label="Задания в очереди" value={waitingJobs + runningJobs} description={`${formatNumber(runningJobs)} выполняется сейчас`} icon={<ListChecks />} tone="warning" />
        <Metric label="Подтверждённые размещения" value={confirmed?.placements} description="публичный результат проверен" icon={<CheckCircle2 />} tone="success" />
      </section>

      <div className="grid items-stretch gap-4 lg:grid-cols-2 lg:gap-5">
        <Card>
          <CardHeader className="border-b border-border">
            <CardTitle>Подтверждённые результаты</CardTitle>
            <CardDescription>Те же подтверждения, что в разделе «Площадки». Один домен учитывается один раз.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 pt-5">
            <div className="grid grid-cols-2 gap-3">
              <CompactMetric label="Автономно" value={confirmed?.autonomousSites} />
              <CompactMetric label="С помощью оператора" value={confirmed?.humanAssistedSites} />
            </div>
            <p className="text-xs leading-5 text-muted-foreground">Домен может иметь оба типа размещений. Подтверждение результата не означает готовность к новому запуску.</p>
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline" size="sm"><Link href="/sites">Площадки <ArrowRight aria-hidden="true" /></Link></Button>
              <Button asChild variant="ghost" size="sm"><Link href="/results">Результаты</Link></Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-start justify-between gap-4 border-b border-border">
            <div><CardTitle>Очередь сейчас</CardTitle><CardDescription className="mt-1">Текущие задания размещения.</CardDescription></div>
            <Activity className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </CardHeader>
          <CardContent className="grid flex-1 content-start p-0">
            <QueueRow label="Выполняются" value={runningJobs} tone="info" />
            <QueueRow label="Ожидают запуска" value={waitingJobs} tone="neutral" />
            <Link className="flex min-h-12 items-center justify-between px-5 text-sm font-medium hover:bg-accent" href="/jobs">Перейти к заданиям <ArrowRight className="size-4" aria-hidden="true" /></Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="border-b border-border"><CardTitle>Проекты</CardTitle><CardDescription>Выберите существующий проект или создайте новый.</CardDescription></CardHeader>
          <CardContent className="pt-5"><Button asChild><Link href="/projects">Открыть проекты <ArrowRight aria-hidden="true" /></Link></Button></CardContent>
        </Card>
        <Card>
          <CardHeader className="border-b border-border"><CardTitle>Ресурсы</CardTitle><CardDescription>Доступность прокси для размещения.</CardDescription></CardHeader>
          <CardContent className="p-0">
            <HealthRow icon={<Network />} label="Доступные прокси" value={proxies ? formatNumber(proxies.active) : "Нет данных"} />
            <Link className="flex min-h-12 items-center justify-between px-5 text-sm font-medium hover:bg-accent" href="/proxies">Управлять прокси <ArrowRight className="size-4" aria-hidden="true" /></Link>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

const metricTone = {
  primary: "bg-primary/10 text-primary",
  info: "bg-[var(--info-bg)] text-[var(--info)]",
  warning: "bg-[var(--warning-bg)] text-[var(--warning)]",
  success: "bg-[var(--ok-bg)] text-[var(--ok)]"
};

function Metric({
  label,
  value,
  description,
  icon,
  tone
}: {
  label: string;
  value: number | undefined;
  description: string;
  icon: ReactNode;
  tone: keyof typeof metricTone;
}) {
  return (
    <Card className="min-h-[132px] justify-between overflow-hidden">
      <CardHeader className="flex flex-row items-start justify-between gap-3 pb-2">
        <CardDescription className="text-xs font-medium leading-5">{label}</CardDescription>
        <span className={`grid size-9 shrink-0 place-items-center rounded-lg ${metricTone[tone]} [&>svg]:size-[18px]`} aria-hidden="true">
          {icon}
        </span>
      </CardHeader>
      <CardContent>
        <strong className="block text-3xl font-semibold leading-none tracking-[-0.04em] text-foreground">{formatNumber(value)}</strong>
        <span className="mt-2 block text-xs leading-5 text-muted-foreground">{description}</span>
      </CardContent>
    </Card>
  );
}

function CompactMetric({ label, value, accent = false }: { label: string; value: number | undefined; accent?: boolean }) {
  return (
    <div className="grid gap-1 bg-card px-4 py-3.5">
      <span className="text-[11px] leading-4 text-muted-foreground">{label}</span>
      <strong className={accent ? "text-lg font-semibold text-[var(--warning)]" : "text-lg font-semibold text-foreground"}>{formatNumber(value)}</strong>
    </div>
  );
}

const queueTone = {
  info: "bg-[var(--info)]",
  neutral: "bg-muted-foreground",
  warning: "bg-[var(--warning)]",
  danger: "bg-[var(--danger)]"
};

function QueueRow({ label, value, tone }: { label: string; value: number | undefined; tone: keyof typeof queueTone }) {
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-4 border-b border-border px-5">
      <span className="flex min-w-0 items-center gap-2.5 text-sm text-muted-foreground">
        <span className={`size-2 shrink-0 rounded-full ${queueTone[tone]}`} aria-hidden="true" />
        <span className="truncate">{label}</span>
      </span>
      <strong className="text-sm font-semibold tabular-nums text-foreground">{formatNumber(value)}</strong>
    </div>
  );
}

function HealthRow({ icon, label, value, warning = false }: { icon: ReactNode; label: string; value: string; warning?: boolean }) {
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-4 border-b border-border px-5 last:border-b-0">
      <span className="flex min-w-0 items-center gap-2.5 text-sm text-muted-foreground">
        <span className="text-muted-foreground [&>svg]:size-4" aria-hidden="true">{icon}</span>
        <span className="truncate">{label}</span>
      </span>
      <strong className={warning ? "text-xs font-medium text-[var(--warning)]" : "text-xs font-medium text-foreground"}>{value}</strong>
    </div>
  );
}

function DashboardSkeleton() {
  return (
    <div className="grid gap-4 lg:gap-5" aria-label="Загрузка обзора" aria-busy="true">
      <Card><CardContent className="flex items-center gap-4 p-6"><Skeleton className="size-11" /><div className="grid flex-1 gap-2"><Skeleton className="h-5 w-56" /><Skeleton className="h-4 w-full max-w-xl" /></div></CardContent></Card>
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Card className="min-h-[132px]" key={index}>
            <CardHeader className="flex flex-row items-start justify-between"><Skeleton className="h-4 w-28" /><Skeleton className="size-9" /></CardHeader>
            <CardContent className="grid gap-2"><Skeleton className="h-8 w-20" /><Skeleton className="h-3 w-32" /></CardContent>
          </Card>
        ))}
      </section>
      <div className="grid gap-4 lg:grid-cols-12 lg:gap-5">
        <Skeleton className="min-h-[292px] rounded-2xl lg:col-span-7" />
        <Skeleton className="min-h-[292px] rounded-2xl lg:col-span-5" />
        <Skeleton className="min-h-[278px] rounded-2xl lg:col-span-7" />
        <Skeleton className="min-h-[278px] rounded-2xl lg:col-span-5" />
      </div>
    </div>
  );
}

function formatNumber(value: number | undefined) {
  return value === undefined ? "Нет данных" : new Intl.NumberFormat("ru-RU").format(value);
}
