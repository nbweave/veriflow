import type { ReactNode } from "react";
import { isDiscoveryRunActive } from "../discovery-view-model";
import type { AhrefsRunStats, CandidateSummary, DiscoveryCandidate, DiscoveryProject, DiscoveryRun } from "./types";

const DISCOVERY_STATUS_LABELS: Record<string, string> = {
  draft: "Черновик", found: "Найден", duplicate: "Дубликат", excluded: "Исключён",
  technical_rejected: "Тех. отказ", index_rejected: "Не индексируется", technical_passed: "Тех. пройдено",
  pending_ahrefs: "Ждёт Ahrefs", ahrefs_checked: "Ahrefs проверен", accepted: "Принят", rejected: "Отклонён",
  manual_review: "Ручная проверка", intake_created: "В площадках", queued: "В очереди", running: "В работе",
  completed: "Завершён", failed: "Ошибка", cancelled: "Отменён"
};
const DISCOVERY_STAGE_LABELS: Record<string, string> = {
  found: "Найдено", precheck: "Предпроверка", dedupe: "Дедупликация", technical_filter: "Техническая проверка",
  indexability_filter: "Проверка индексации", mvp1_filter: "MVP1-фильтр", ahrefs: "Ahrefs",
  intake: "Передача в площадки", exclusion: "Минус-список", manual_review: "Ручное решение", recheck: "Перепроверка"
};
const DISCOVERY_REASON_LABELS: Record<string, string> = {
  duplicate_existing_site: "Площадка уже есть в базе", duplicate_existing_intake_candidate: "Уже есть в площадках",
  duplicate_domain_in_run: "Домен уже есть в этом запуске", excluded: "Домен в минус-списке",
  closed_or_archived: "Закрыто или архив", technical_unavailable: "Сайт недоступен",
  no_registration_or_reply_form: "Нет регистрации или формы ответа", not_indexable: "Страница не индексируется",
  captcha_or_antibot: "CAPTCHA или антибот", unsupported_engine: "Движок не определён",
  ahrefs_filter_failed: "Не прошёл Ahrefs-фильтр", ahrefs_unavailable: "Ahrefs недоступен", ahrefs_error: "Ошибка Ahrefs",
  manual_reject: "Отклонено вручную", policy_restricted: "Ограничено политикой", api_limit: "Достигнут лимит API"
};

export const CANDIDATE_STATUS_OPTIONS = [
  "technical_passed", "manual_review", "pending_ahrefs", "ahrefs_checked", "accepted", "intake_created",
  "rejected", "technical_rejected", "index_rejected", "duplicate", "excluded"
];

export function canAccept(candidate: DiscoveryCandidate) {
  return ["technical_passed", "manual_review", "accepted", "pending_ahrefs", "ahrefs_checked"].includes(candidate.status);
}
export function isCandidateDecisionLocked(runId: string, runs: DiscoveryRun[]) {
  return isDiscoveryRunActive(runs.find((run) => run.id === runId)?.status);
}

export function summarizeCandidates(candidates: DiscoveryCandidate[] | undefined, visible: number, run?: DiscoveryRun): CandidateSummary {
  const counts = discoveryRunCounts(run, candidates);
  return { total: counts.total, visible, accepted: counts.accepted, review: counts.review, rejected: counts.rejected };
}

function knownCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}
function sumCounts(...values: Array<number | undefined>) {
  return values.every((value) => value !== undefined) ? values.reduce<number>((total, value) => total + (value ?? 0), 0) : undefined;
}

// Display only: do not use these counts for admission or transfer eligibility.
// An omitted array means unavailable; [] means a successfully returned empty list.
export function discoveryRunCounts(run?: DiscoveryRun, candidates?: DiscoveryCandidate[]) {
  const total = knownCount(run?.stats?.totalCandidates) ?? knownCount(run?._count?.candidates) ?? candidates?.length;
  const byStatus = run?.stats?.byStatus;
  const values = byStatus ? Object.values(byStatus) : [];
  const sum = values.reduce((acc, value) => acc + (knownCount(value) ?? 0), 0);
  const coherentMap = Boolean(byStatus && values.every((value) => knownCount(value) !== undefined) && (total === undefined || sum <= total));
  const completeMap = coherentMap && total !== undefined && sum === total;
  const completeCandidates = candidates !== undefined && total === candidates.length;
  const candidateCounts = completeCandidates ? candidates.reduce<Record<string, number>>((counts, candidate) => {
    counts[candidate.status] = (counts[candidate.status] ?? 0) + 1;
    return counts;
  }, {}) : undefined;
  const count = (status: string): number | undefined => {
    if (completeMap) return byStatus?.[status] ?? 0;
    if (candidateCounts) return candidateCounts[status] ?? 0;
    if (coherentMap) return knownCount(byStatus?.[status]);
    if (!byStatus && total === 0) return 0;
    return undefined;
  };
  return {
    total,
    passed: count("technical_passed"),
    accepted: sumCounts(count("accepted"), count("intake_created")),
    review: count("manual_review"),
    rejected: sumCounts(count("rejected"), count("technical_rejected"), count("index_rejected"), count("excluded"), count("duplicate"))
  };
}

export function matchesAhrefsFilter(candidate: DiscoveryCandidate, filter: string) {
  if (filter === "checked") return Boolean(candidate.ahrefsMetrics);
  if (filter === "missing") return !candidate.ahrefsMetrics;
  if (filter === "pending") return candidate.status === "pending_ahrefs";
  if (filter === "cache_hit") return candidate.ahrefsMetrics?.cacheHit === true;
  return true;
}

export function displayMetric(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) ? value : "—";
}
export function formatAhrefsUsage(stats?: AhrefsRunStats) {
  if (typeof stats?.unitsUsageApiKey !== "number" || !Number.isFinite(stats.unitsUsageApiKey)) return "—";
  const limit = stats.unitsLimitApiKey === null ? "∞" : typeof stats.unitsLimitApiKey === "number" && Number.isFinite(stats.unitsLimitApiKey) ? stats.unitsLimitApiKey : "?";
  return `${stats.unitsUsageApiKey} / ${limit}`;
}

export function toDateInputValue(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  // Match DateStack's browser-local calendar day, not the UTC ISO day.
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function formatOptionalMetric(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : "—";
}
export function formatProjectOption(project: DiscoveryProject) {
  return `${project.number} · ${project.targetUrl}`;
}
export function formatDiscoveryStatus(status?: string | null) {
  return status ? DISCOVERY_STATUS_LABELS[status] ?? status : "Неизвестно";
}
export function formatDiscoveryStage(stage?: string | null) {
  return stage ? DISCOVERY_STAGE_LABELS[stage] ?? stage : "Этап не задан";
}
export function formatDiscoveryReason(reason?: string | null) {
  return reason ? DISCOVERY_REASON_LABELS[reason] ?? reason : "—";
}
export function formatDiscoverySource(source?: string | null) {
  const labels: Record<string, string> = { manual: "Ручной список", serper: "Serper", serpapi: "SerpApi", crawler: "Crawler" };
  return source ? labels[source] ?? source : "неизвестно";
}
export function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}
export function runOperationMessage(action: "start" | "repeat" | "cancel" | "retry-failed") {
  if (action === "start") return "Анализ поставлен в очередь.";
  if (action === "repeat") return "Создан повторный запуск с теми же настройками.";
  if (action === "cancel") return "Запуск остановится на ближайшей безопасной границе этапа.";
  return "Повторная проверка ошибок поставлена в очередь.";
}

const DISCOVERY_RECORD_LABELS: Record<string, string> = {
  source: "Источник", engine: "Движок", httpStatus: "HTTP-статус", fetchedUrl: "Фактический URL",
  title: "Заголовок страницы", rejectionReason: "Причина отклонения", id: "Идентификатор", status: "Статус",
  responseTimeMs: "Время ответа, мс", reachable: "Доступность", registrationForm: "Форма регистрации",
  replyForm: "Форма ответа", captcha: "CAPTCHA", indexable: "Индексируется", robotsAllowed: "Разрешено robots.txt",
  noindex: "Запрет noindex", canonicalUrl: "Канонический URL", domainRating: "Рейтинг домена (DR)",
  urlRating: "Рейтинг URL (UR)", organicTraffic: "Органический трафик", refDomains: "Домены-доноры",
  backlinks: "Обратные ссылки", topCountry: "Основная страна", cacheHit: "Получено из кэша", requestedTests: "Запрошено тестов"
};
export function formatRecordLabel(value: string) {
  return DISCOVERY_RECORD_LABELS[value] ?? humanizeKey(value);
}
function humanizeKey(value: string) {
  return value.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}
export function formatRecordEntryValue(key: string, value: unknown): ReactNode {
  if (key === "status" && typeof value === "string") {
    const labels: Record<string, string> = { candidate: "Кандидат", created: "Создан" };
    return labels[value] ?? formatDiscoveryStatus(value);
  }
  if (key === "engine" && value === "unknown") return "Не определён";
  return formatRecordValue(value);
}
export function formatRecordValue(value: unknown): ReactNode {
  if (typeof value === "boolean") return value ? "Да" : "Нет";
  if (typeof value === "number") return formatOptionalMetric(value);
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => typeof item === "object" ? JSON.stringify(item) : String(item)).join(", ") || "—";
  if (value && typeof value === "object") return JSON.stringify(value);
  return "—";
}
