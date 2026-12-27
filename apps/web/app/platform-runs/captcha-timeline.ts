import { parseCaptchaApplicationDiagnostic, type CaptchaApplicationDiagnostic } from "@veriflow/shared/captcha-diagnostic";

const stages: Record<string, string> = {
  FULFILLMENT_CAPTCHA_REVEAL_AUTHORIZED: "Подготовка CAPTCHA разрешена",
  FULFILLMENT_CAPTCHA_HYDRATION_BOUND: "Запрос загрузки CAPTCHA привязан к попытке",
  FULFILLMENT_CAPTCHA_HYDRATION_DISPATCHED: "Запрос загрузки CAPTCHA отправлен",
  FULFILLMENT_CAPTCHA_HYDRATION_SETTLED: "Загрузка CAPTCHA завершена",
  FULFILLMENT_CAPTCHA_REVEAL_SETTLED: "Сбор задания CAPTCHA завершён",
  FULFILLMENT_CAPTCHA_AUTHORIZED: "Вызов сервиса разрешён, отправка ещё не подтверждена",
  FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT: "Состояние сервиса распознавания",
  FULFILLMENT_CAPTCHA_VERIFICATION_DISPATCHED: "Одноразовая проверка CAPTCHA сайтом разрешена; отправка ещё не подтверждена",
  FULFILLMENT_CAPTCHA_VERIFICATION_SETTLED: "Проверка CAPTCHA сайтом завершена",
  FULFILLMENT_CAPTCHA_SETTLED: "Обработка CAPTCHA завершена",
};
const outcomes: Record<string, string> = {
  NO_GRID: "Полное задание не подтверждено",
  ARTIFACT_PROVEN: "Задание подтверждено", GRID_PROVEN: "Сетка подтверждена",
  ARTIFACT_READY: "Задание готово к отправке",
  NO_ARTIFACT: "Задание не собрано; сервис не вызывался", UNSUPPORTED: "Формат не поддержан",
  RESPONSE_REJECTED: "Ответ загрузчика не принят", NOT_DISPATCHED: "Отправки в сервис не было",
  DISPATCH_AMBIGUOUS: "Отправка не подтверждена; повтор заблокирован",
  SOLVED: "Ответ применён; прохождение проверяется отдельно",
};
const phases: Record<string, string> = {
  BROKER_STARTED: "Выбран маршрут распознавания", ATTEMPT_STARTED: "Начата попытка сервиса",
  TASK_DISPATCH_STARTED: "Отправка задания начата", TASK_CREATED: "Сервис принял задание — это ещё не прохождение CAPTCHA",
  TASK_NOT_CREATED: "Задание не создано", ATTEMPT_FINISHED: "Попытка сервиса завершена",
};
const verificationOutcomes: Record<string, string> = {
  ACCEPTED: "Сайт принял CAPTCHA; регистрация и размещение проверяются отдельно",
  REJECTED: "Сайт отклонил ответ CAPTCHA; автоматический повтор запрещён",
  DISPATCH_AMBIGUOUS: "Результат проверки CAPTCHA сайтом не подтверждён; повтор запрещён",
};
const diagnosticCodes = new Set([
  "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED", "CAPTCHA_INSTRUCTION_INCOMPLETE",
  "CAPTCHA_PRE_DISPATCH_REPLAY_NO_GRID", "CAPTCHA_REVEAL_DIAGNOSTIC_INVALID",
  "CAPTCHA_OBSERVATION_TIMEOUT", "CAPTCHA_LEASE_DEADLINE_ELAPSED",
]);
const rejectionLabels: Record<string, string> = {
  REALM_UNSAFE: "Контекст страницы недостоверен", FORM_SCOPE_INVALID: "Не определена форма",
  WIDGET_CARDINALITY: "Не определён единственный виджет", EMBEDDED_REALM: "Вложенный контекст не поддержан",
  VISUAL_TARGET_CARDINALITY: "Не определена область изображения", INSTRUCTION_CARDINALITY: "Не определена инструкция",
  VERIFY_CARDINALITY: "Не определена кнопка проверки", CONTROL_TOPOLOGY: "Не определены элементы управления",
  LISTENER_OR_SURFACE_AMBIGUITY: "Неоднозначная область взаимодействия",
  VISUAL_REFERENCE_UNPROVEN: "Визуальный образец не подтверждён",
  INSTRUCTION_TARGET_UNRESOLVED: "Не определено, что нужно выбрать",
};
const proofFailureLabels: Record<string, string> = {
  CHOICE_GEOMETRY: "Не совпала геометрия вариантов", REFERENCE_CARDINALITY: "Не выделен единственный образец",
  REGIONS_OVERLAP: "Области изображений пересекаются", REGIONS_NOT_EXPOSED: "Области не доступны для взаимодействия",
  PAINTING_PSEUDO_ELEMENT: "Обнаружено наложение псевдоэлемента", REGIONS_COVERED: "Изображение перекрыто другим элементом",
  ANIMATION_ACTIVE: "Изображение анимируется", NATIVE_GEOMETRY_MISMATCH: "Геометрия браузера отличается от DOM",
  REFERENCE_PIXELS_EMPTY: "Снимок не подтверждает содержимое образца",
};
const applicationStages: Record<CaptchaApplicationDiagnostic["stage"], string> = {
  PREPARE: "Подготовка применения", PROVIDER_WAIT: "Ожидание сервиса", ANSWER_VALIDATION: "Проверка ответа сервиса",
  CHALLENGE_REVALIDATION: "Повторная проверка задания", APPLY_GUARD: "Проверка допустимости применения",
  TILE_REVALIDATION: "Повторная проверка элемента", TILE_CLICK: "Нажатие на элемент", TILE_EFFECT: "Проверка эффекта нажатия",
  VERIFY_REVALIDATION: "Повторная проверка кнопки", VERIFY_CLICK: "Нажатие проверки", VERIFY_EFFECT: "Проверка её эффекта",
  CLEAR_WAIT: "Ожидание завершения CAPTCHA", GUARD_RELEASE: "Завершающая проверка ограничений",
  FORM_REVALIDATION: "Повторная проверка формы", FINAL_INSPECTION: "Итоговая проверка CAPTCHA", UNCLASSIFIED: "Этап не уточнён",
};
const applicationReasons: Record<string, string> = {
  CAPTCHA_VERIFY_AUTHORITY_UNPROVEN: "Одноразовый допуск к проверке сайта не подтверждён",
  CAPTCHA_VERIFY_REQUEST_UNPROVEN: "Запрос проверки не соответствует текущему заданию и ответу",
  CAPTCHA_VERIFY_RESPONSE_INVALID: "Ответ сайта не соответствует поддержанному формату проверки",
  CAPTCHA_VERIFY_RESPONSE_REJECTED: "Сайт отклонил ответ CAPTCHA",
  CAPTCHA_VERIFY_DEADLINE_ELAPSED: "Истёк срок одноразовой проверки сайта",
  CAPTCHA_VERIFY_LOCAL_PROOF_INVALID: "Успех проверки не подтверждён состоянием виджета и формы",
  CAPTCHA_VERIFY_DISPATCH_AMBIGUOUS: "Исход запроса проверки неизвестен; повтор запрещён",
};
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const label = (labels: Record<string, string>, value: unknown) => typeof value === "string" && Object.hasOwn(labels, value) ? labels[value] : undefined;

/** Display only closed status labels and bounded counts, never images, task text, cookies or provider tokens. */
export function captchaEventSummary(event: { eventType: string; payload?: unknown }): string | null {
  const stage = label(stages, event.eventType);
  if (!stage) return null;
  const payload = object(event.payload);
  if (event.eventType === "FULFILLMENT_CAPTCHA_VERIFICATION_DISPATCHED") return stage;
  if (event.eventType === "FULFILLMENT_CAPTCHA_VERIFICATION_SETTLED") {
    const outcome = payload.schemaVersion === "fulfillment-captcha-verification-settlement/v1"
      && typeof payload.verificationRef === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(payload.verificationRef)
      ? label(verificationOutcomes, payload.outcome) : undefined;
    return [stage, outcome ?? "Результат проверки не подтверждён"].join(" · ");
  }
  let applicationDiagnostic: CaptchaApplicationDiagnostic | undefined;
  if (event.eventType === "FULFILLMENT_CAPTCHA_SETTLED" && payload.applied === false
    && (payload.outcome === "NOT_DISPATCHED" || payload.outcome === "DISPATCH_AMBIGUOUS")) {
    try { applicationDiagnostic = parseCaptchaApplicationDiagnostic(payload.applicationDiagnostic); }
    catch { /* Historical and malformed payloads keep the closed status-only display. */ }
  }
  const outcomeLabel = applicationDiagnostic && payload.outcome === "DISPATCH_AMBIGUOUS"
    ? "Применение CAPTCHA не подтверждено; повтор запрещён" : label(outcomes, payload.outcome);
  const parts = [stage, outcomeLabel, label(phases, payload.phase)].filter(Boolean);
  if (event.eventType === "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT" && payload.phase === "ATTEMPT_FINISHED" && payload.classification === "solved") {
    parts.push("Сервис вернул ответ — применение и прохождение ещё не подтверждены");
  }
  if (applicationDiagnostic) {
    parts.push(applicationStages[applicationDiagnostic.stage], `Причина: ${label(applicationReasons, applicationDiagnostic.reason) ?? applicationDiagnostic.reason}`);
    if (applicationDiagnostic.stage === "UNCLASSIFIED") parts.push("Детали применения не записаны");
    else parts.push(`Кликов выполнено: ${applicationDiagnostic.completedTileClicks}/${applicationDiagnostic.selectedCount}`,
      `Нажатие проверки: ${applicationDiagnostic.verifyCompleted ? "завершено" : applicationDiagnostic.verifyAttempted ? "начато" : "не начато"}`);
    if (applicationDiagnostic.guard) parts.push(`Ограничение: ${applicationDiagnostic.guard.source}/${applicationDiagnostic.guard.effect}`);
  }
  if (typeof payload.diagnosticCode === "string" && diagnosticCodes.has(payload.diagnosticCode)) parts.push(payload.diagnosticCode);
  if (payload.dispatchState === "NOT_DISPATCHED") parts.push("Отправки в сервис не было");
  if (payload.dispatchState === "AMBIGUOUS") parts.push("Исход отправки неизвестен; повтор запрещён");
  const details = object(payload.diagnosticDetails);
  const rejection = label(rejectionLabels, details.rejection);
  if (rejection) parts.push(rejection);
  const proofFailure = label(proofFailureLabels, details.visualProofFailure);
  if (proofFailure) parts.push(proofFailure);
  for (const [key, title] of [
    ["visualRasterCandidateCount", "Растровых изображений"], ["visualVectorCandidateCount", "Векторных изображений"],
    ["visualFullyBoundedCount", "Полностью в области"], ["visualPartiallyVisibleCount", "Частично видимых"],
  ] as const) {
    const count = details[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= 4096) parts.push(`${title}: ${count}`);
  }
  return parts.join(" · ");
}
