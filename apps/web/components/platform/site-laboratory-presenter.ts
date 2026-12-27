export type SiteState = "NEW" | "RESEARCHING" | "CANDIDATE_READY" | "ADAPTER_READY" | "RUNNING" | "VERIFIED_PUBLIC" | "NEEDS_ATTENTION" | "BLOCKED";
export type SiteAccountRoute = "ACCOUNTLESS" | "ACCOUNT_REQUIRED" | null;

export const SITE_STATE_LABELS: Record<SiteState, string> = {
  NEW: "Новая",
  RESEARCHING: "Изучается",
  CANDIDATE_READY: "Адаптер на проверке",
  ADAPTER_READY: "Адаптер одобрен",
  RUNNING: "Размещение выполняется",
  VERIFIED_PUBLIC: "Размещение подтверждено",
  NEEDS_ATTENTION: "Нужно внимание",
  BLOCKED: "Остановлена"
};

const BLOCKER_LABELS: Record<string, string> = {
  NO_EXACT_ADAPTER: "Нет готового адаптера",
  EXACT_ADAPTER_NOT_EXECUTABLE: "Адаптер нужно исправить",
  ACCOUNT_REQUIRED: "Нужен аккаунт",
  CREDENTIAL_NOT_AVAILABLE: "Нет доступного аккаунта",
  PERMISSION_REQUIRED: "Нет подтверждённого разрешения",
  BUDGET_EXHAUSTED: "Закончился бюджет",
  DUPLICATE_PLACEMENT: "Размещение уже существует",
  PUBLIC_VERIFICATION_FAILED: "Публичный результат не подтверждён",
  POLICY_BLOCKED: "Размещение запрещено правилами площадки"
};

export function siteStateLabel(state: SiteState) {
  return SITE_STATE_LABELS[state];
}

export function blockerLabel(code: string | null) {
  if (!code) return "Нет";
  return BLOCKER_LABELS[code] ?? diagnosticBlocker(code).label;
}

export function siteAccountRouteLabel(route: SiteAccountRoute) {
  if (route === "ACCOUNTLESS") return "Аккаунт не нужен";
  if (route === "ACCOUNT_REQUIRED") return "Регистрация или вход";
  return "Ещё не определён";
}

const BLOCKER_ACTIONS: Record<string, string> = {
  NO_EXACT_ADAPTER: "Запустите исследование и подготовку AI-сценария.",
  EXACT_ADAPTER_NOT_EXECUTABLE: "Переисследуйте площадку и проверьте новую версию адаптера.",
  ACCOUNT_REQUIRED: "Подготовьте аккаунт или разрешите одну регистрацию в проекте.",
  CREDENTIAL_NOT_AVAILABLE: "Добавьте или подтвердите пригодный аккаунт.",
  PERMISSION_REQUIRED: "Подтвердите разрешение на автоматизацию и публикацию.",
  BUDGET_EXHAUSTED: "Увеличьте бюджет проекта или выберите более дешёвую площадку.",
  DUPLICATE_PLACEMENT: "Исключите домен или создайте проект для другого целевого URL.",
  PUBLIC_VERIFICATION_FAILED: "Проверьте публичный URL и выполните reconciliation без повторного размещения.",
  POLICY_BLOCKED: "Исключите площадку: автоматическое размещение на ней не разрешено."
};

export function siteRecommendedAction(input: {
  state: SiteState;
  blockerCode: string | null;
  candidateStatus: string | null;
  adapterReviewState: string | null;
  accountState: "NOT_REQUIRED" | "MISSING" | "READY" | "PROVEN";
}) {
  if (input.candidateStatus === "STATIC_VALIDATED") return "Проверьте и одобрите либо отклоните AI-сценарий.";
  if (input.adapterReviewState === "PENDING_REVIEW") return "Проверьте версию адаптера после подтверждённого размещения.";
  if (input.candidateStatus === "CANARY_ELIGIBLE") return "Назначьте площадку прямому проекту и подтвердите один canary.";
  if (input.blockerCode) return BLOCKER_ACTIONS[input.blockerCode] ?? diagnosticBlocker(input.blockerCode).action;
  if (input.accountState === "MISSING") return "Подготовьте аккаунт или разрешите регистрацию в проекте.";
  if (input.state === "BLOCKED") return "Проверьте разрешение и состояние площадки; не запускайте размещение вслепую.";
  if (input.state === "NEEDS_ATTENTION") return "Откройте техническую диагностику и устраните сохранённый blocker.";
  return "Дополнительных действий сейчас не требуется.";
}

function diagnosticBlocker(code: string) {
  const value = code.toLowerCase();
  if (value.includes("captcha")) return {
    label: "CAPTCHA не была подтверждена",
    action: "Откройте CAPTCHA receipt: повтор разрешён только если сервис не получил задание или сайт явно отклонил ответ.",
  };
  if (value.startsWith("reconciliation:") && value.endsWith(":effect_absent")) return {
    label: "Сайт доказал, что отправка не сработала",
    action: "Завершите старые credentials и запустите новую ограниченную попытку; повтор старого Submit не требуется.",
  };
  if (value.includes("reconciliation") || value.includes("indeterminate")) return {
    label: "Результат отправки пока нельзя доказать",
    action: "Выполните read-only reconciliation; не повторяйте регистрацию или размещение.",
  };
  if (value.includes("login") || value.includes("credential") || value.includes("identifier")) return {
    label: "Аккаунт или данные входа не подтверждены",
    action: "Проверьте clean-login receipt и замените credential только после доказанного отказа сайта.",
  };
  if (value.includes("registration") || value.includes("aria-invalid") || value.includes("validation")) return {
    label: "Регистрационная форма не приняла данные",
    action: "Откройте validation receipt: VeriFlow должен исправить доказанно невалидные поля до новой регистрации.",
  };
  if (value.includes("public") || value.includes("verification")) return {
    label: "Публичный результат ещё не подтверждён",
    action: "Повторите только анонимную публичную проверку без новой placement mutation.",
  };
  if (value.includes("adapter") || value.includes("planning") || value.includes("trace")) return {
    label: "Сохранённый маршрут сайта больше не совпадает",
    action: "Переисследуйте текущую страницу и соберите новую версию exact adapter без повторения доказанной мутации.",
  };
  if (value.includes("budget") || value.includes("cost")) return {
    label: "Остановлено лимитом расходов",
    action: "Проверьте фактические расходы и задайте новый ограниченный бюджет перед продолжением.",
  };
  if (value.includes("policy") || value.includes("permission")) return {
    label: "Автоматическое действие не разрешено",
    action: "Проверьте permission evidence и правила площадки; без разрешения продолжать нельзя.",
  };
  return { label: `Остановка VeriFlow: ${code}`, action: `Откройте события запуска по коду ${code}; повторяйте только этап, указанный в terminal receipt.` };
}

const RESEARCH_EXCLUSION_LABELS: Record<string, string> = {
  site_not_found: "Площадка больше не найдена",
  automation_policy_unknown: "Автоматическая работа ещё не разрешена",
  robots_or_policy_blocked: "Исследование запрещено правилами площадки",
  network_cooldown_active: "После сетевой ошибки действует временная пауза",
  previous_no_useful_evidence_requires_new_mode: "Обычное HTTP-исследование уже не помогло — нужен другой режим",
  http_auth_or_forbidden: "Публичная часть требует входа или не даёт доступ",
  external_redirect_observed: "Площадка перенаправляет исследование на другой домен",
  account_or_api_subdomain: "Этот служебный поддомен нельзя исследовать анонимно",
  hard_human_gate: "Подтверждена проверка, требующая участия человека",
  existing_ai_draft_not_reenriched_in_http_batch: "Черновик адаптера уже создан — повторное исследование не нужно",
  recommended_mode_blocked: "Площадка заблокирована для этого режима",
  recommended_mode_cooldown: "Площадка временно ожидает после технической ошибки",
  recommended_mode_browser_review_required: "Для площадки нужен безопасный браузерный обзор вместо HTTP",
  site_status_candidate: "Площадка ещё не активирована для рабочего маршрута",
  site_status_placement_only: "Площадка доступна только для подтверждённого маршрута размещения",
  site_status_active: "Площадка уже активна и не требует повторного HTTP-исследования",
  site_status_inactive: "Площадка временно выключена",
  site_status_blocked_for_project: "Площадка заблокирована для выбранного проекта",
  site_status_archived: "Площадка перенесена в архив",
  site_status_broken: "Площадка помечена как неработающая",
  site_status_manual_review: "Площадка ожидает проверки оператора",
  site_permission_evidence_missing: "Нет подтверждённого разрешения на автоматизацию и публикацию"
};

export function researchExclusionLabel(code: string) {
  return RESEARCH_EXCLUSION_LABELS[code] ?? "Площадка пока не проходит проверку готовности";
}

export function buildReadonlyResearchRun(preview: {
  previewHash: string;
  selected: Array<{ siteId: string }>;
  limits: { concurrency: number; maxBatchUsd: number };
}) {
  return {
    kind: "READONLY_RESEARCH" as const,
    siteIds: preview.selected.map((site) => site.siteId),
    concurrency: preview.limits.concurrency,
    maxBatchUsd: preview.limits.maxBatchUsd,
    previewHash: preview.previewHash
  };
}

export function buildAdapterPreparationRun(preview: {
  previewHash: string;
  selected: Array<{ siteId: string }>;
  limits: { concurrency: number; maxBatchUsd: number };
}) {
  return {
    kind: "PREPARE_ADAPTER" as const,
    siteIds: preview.selected.map((site) => site.siteId),
    concurrency: preview.limits.concurrency,
    maxBatchUsd: preview.limits.maxBatchUsd,
    previewHash: preview.previewHash
  };
}
