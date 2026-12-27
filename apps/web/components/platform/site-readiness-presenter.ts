/** Additive read-model facts. Absence (older API) must never mean eligible. */
export interface SiteReadinessFacts {
  scope: "SITE_FACTS_ONLY";
  siteStatus: string;
  automationAllowed: boolean;
  factoryStatus: string | null;
  needsAttention: boolean;
  concerns: string[];
}

export interface LaboratoryAttempt {
  id: string;
  status: string;
  outcome: string | null;
  blockerCode: string | null;
  createdAt: string | null;
}

export interface EvidenceProvenance {
  attemptId?: string | null;
  adapterVersionId?: string | null;
  operatorInterventions?: number | null;
}

const CONCERN_LABELS: Record<string, string> = {
  AUTOMATION_DISABLED: "Автоматизация выключена в каталоге",
  SITE_ARCHIVED: "Площадка в архиве",
  SITE_BROKEN: "Площадка отмечена как неработающая",
  FACTORY_DEGRADED: "Фабрика отметила деградацию адаптера",
  FACTORY_QUARANTINED: "Площадка на карантине фабрики",
  FACTORY_AI_INVALID: "Фабрика отклонила AI-сценарий как невалидный",
  FACTORY_SANDBOX_FAILED: "Проверка в песочнице фабрики не пройдена",
  FACTORY_HUMAN_REQUIRED: "Фабрика ожидает участия человека",
  FACTORY_REJECTED: "Кандидат фабрики отклонён",
  ADAPTER_REVOKED: "Одобрение адаптера отозвано",
  ADAPTER_REJECTED: "Адаптер отклонён",
  ADAPTER_INVALID: "Одобрение адаптера не прошло проверку",
  CANDIDATE_REJECTED: "AI-сценарий отклонён",
  CANDIDATE_INVALID: "AI-сценарий не прошёл проверку",
  LATEST_ATTEMPT_UNVERIFIED: "Последняя попытка завершена без подтверждённого результата",
};

export function readinessConcernLabel(code: string) {
  return CONCERN_LABELS[code] ?? `Сигнал диагностики: ${code}`;
}

export function historicalStateLabel(state: string, fallback: string) {
  return state === "VERIFIED_PUBLIC" ? "Подтверждено ранее" : fallback;
}

/** Absolute UTC time, with no invented expiry threshold or automatic demotion. */
export function evidenceDateLabel(value: string | null | undefined) {
  if (!value) return "Дата проверки не указана";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Дата проверки не указана" : `Проверка исторического результата: ${date.toISOString()}`;
}

export function evidenceKindLabel(interventions: number | null | undefined) {
  if (interventions === 0) return "Автономный результат выбранной попытки";
  if (typeof interventions === "number" && interventions > 0) return "Результат выбранной попытки с помощью оператора";
  return "Участие оператора в выбранной попытке не указано";
}

export interface LaboratoryListState {
  hasData: boolean;
  loading: boolean;
  error: string | null;
  siteCount: number;
  total: number;
  offset: number;
  limit: number;
}

export function laboratoryListNotice(input: LaboratoryListState): string | null {
  if (input.loading) return input.hasData ? "Обновляем список; показаны ранее загруженные данные." : "Загружаем площадки…";
  if (input.error) return input.hasData ? "Показаны ранее загруженные данные; актуальность не подтверждена." : "Данные о площадках не получены. Повторите загрузку.";
  if (!input.hasData) return "Данные о площадках не получены.";
  const expected = Math.max(0, Math.min(input.limit, input.total - input.offset));
  if (input.siteCount < expected) return "Страница получена не полностью. Обновите список; число строк не равно числу найденных площадок.";
  if (!input.siteCount) return "По выбранным условиям на этой странице площадок нет.";
  return null;
}

export function laboratoryPageLabel(siteCount: number, total: number, offset: number) {
  return `На странице: ${siteCount}; найдено: ${total}; смещение: ${offset}`;
}

/** Partial additive facts are displayable, but absence is not false or empty. */
export function readinessPresentation(value: unknown) {
  const facts = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
  const siteStatus = typeof facts?.siteStatus === "string" ? facts.siteStatus : null;
  const automationAllowed = typeof facts?.automationAllowed === "boolean" ? facts.automationAllowed : null;
  const factoryStatus = facts?.factoryStatus === null || typeof facts?.factoryStatus === "string" ? facts.factoryStatus : undefined;
  const needsAttention = typeof facts?.needsAttention === "boolean" ? facts.needsAttention : null;
  const concerns = Array.isArray(facts?.concerns) && facts.concerns.every((code) => typeof code === "string") ? facts.concerns as string[] : null;
  const complete = facts?.scope === "SITE_FACTS_ONLY" && siteStatus !== null && automationAllowed !== null
    && factoryStatus !== undefined && needsAttention !== null && concerns !== null;
  return { available: facts !== null, complete, siteStatus, automationAllowed, factoryStatus, needsAttention, concerns };
}
