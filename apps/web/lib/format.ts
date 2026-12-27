export function formatStatus(status?: string | null) {
  const value = status ?? "unknown";
  const labels: Record<string, string> = {
    account_ready: "Аккаунт готов",
    active: "Активен",
    active_candidate: "Уже активен",
    added: "Добавлен",
    allowed: "Разрешено",
    ambiguous: "Неоднозначно",
    archived: "Архив",
    available: "Доступно",
    awaiting_verification: "Ожидает проверки",
    blocker: "Блокер",
    blocked: "Заблокирован",
    blocked_for_project: "Заблокирован для проекта",
    broken: "Сломан",
    cancelled: "Отменено",
    candidate: "Кандидат",
    completed: "Завершен",
    disabled: "Отключен",
    draft: "Черновик",
    duplicate: "Дубликат",
    excluded: "Исключен",
    failed: "Ошибка",
    high: "Высокая",
    inactive: "Неактивен",
    insufficient_sites: "Недостаточно сайтов из базы",
    invalid: "Некорректный",
    intake_created: "Добавлен в обработку",
    low: "Низкая",
    manual: "Ручная проверка",
    manual_retry: "Ручной повтор",
    manual_review: "Ручная проверка",
    medium: "Средняя",
    missing: "Не задано",
    needs_browser_check: "Нужна проверка",
    not_started: "Не запускался",
    observing: "Наблюдение",
    ok: "ОК",
    paused: "Приостановлен",
    passed: "Пройдено",
    pending: "Ожидает",
    pending_ahrefs: "Ожидает Ahrefs",
    placement_only: "Активна",
    planned: "Запланирован",
    policy_block: "Policy-блок",
    promoted: "Активирован",
    queued: "В очереди",
    ready: "Готово",
    reject: "Отклонен",
    rejected: "Отклонен",
    registered: "Зарегистрирован",
    registration_failed: "Регистрация не выполнена",
    registration_in_progress: "Идет регистрация",
    registration_queued: "Регистрация в очереди",
    registration_ready: "Готов к регистрации",
    reserved: "Зарезервирован",
    retrying: "Повтор",
    review: "На проверке",
    running: "В работе",
    stopped: "Остановлен",
    succeeded: "Успешно",
    success: "Успешно",
    technical_passed: "Техническая проверка пройдена",
    technical_rejected: "Техническая проверка не пройдена",
    test_ready: "Готов к тесту",
    testing: "На тестах",
    unknown: "Неизвестно",
    unused: "Не потребовался",
    used: "Использован",
    verified: "Проверен",
    warning: "Предупреждение"
  };

  const direct = labels[value];
  if (direct) return direct;

  const match = value.match(/^([a-z_]+)\s+(.+)$/i);
  if (match) return `${labels[match[1]] ?? match[1]} ${match[2]}`;

  return value;
}

export function formatFallback(value?: string | null) {
  const labels: Record<string, string> = {
    none: "Нет",
    plain_url: "Обычный URL",
    skip_site: "Пропустить сайт",
    manual_review: "Ручная проверка"
  };
  return labels[value ?? ""] ?? value ?? "-";
}

export function yesNo(value: boolean) {
  return value ? "Да" : "Нет";
}

export function allowedReview(value: boolean) {
  return value ? "Разрешено" : "Проверка";
}

export function formatDuration(ms?: number | null) {
  if (ms === null || ms === undefined) return "-";
  if (ms < 1000) return `${ms} мс`;
  const seconds = Math.round(ms / 100) / 10;
  if (seconds < 60) return `${seconds} сек`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes} мин ${rest} сек`;
}

export function shortUrl(input?: string | null, maxLength = 58) {
  if (!input) return "-";
  try {
    const parsed = new URL(input);
    const path = `${parsed.pathname}${parsed.search}`;
    const compactPath = path === "/" ? "" : path;
    const value = `${parsed.hostname}${compactPath}`;
    if (value.length <= maxLength) return value;
    const hostBudget = Math.min(parsed.hostname.length, Math.max(22, Math.floor(maxLength * 0.46)));
    const pathBudget = Math.max(12, maxLength - hostBudget - 4);
    return `${parsed.hostname.slice(0, hostBudget)}...${compactPath.slice(-pathBudget)}`;
  } catch {
    return input.length > maxLength ? `${input.slice(0, maxLength - 3)}...` : input;
  }
}

export function shortMiddle(input?: string | null, maxLength = 58) {
  if (!input) return "-";
  if (input.length <= maxLength) return input;
  const left = Math.ceil((maxLength - 3) / 2);
  const right = Math.floor((maxLength - 3) / 2);
  return `${input.slice(0, left)}...${input.slice(-right)}`;
}
