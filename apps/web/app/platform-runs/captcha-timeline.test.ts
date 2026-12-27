import { describe, expect, it } from "vitest";
import { captchaEventSummary } from "./captcha-timeline";

describe("CAPTCHA operator timeline", () => {
  it("distinguishes one-shot verification admission from an actual site response", () => {
    const summary = captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_VERIFICATION_DISPATCHED", payload: {
      outcome: "ACCEPTED", response: "private-secret",
    } });
    expect(summary).toContain("отправка ещё не подтверждена");
    expect(summary).not.toContain("Сайт принял");
    expect(summary).not.toContain("private-secret");
  });

  it.each([
    ["ACCEPTED", "Сайт принял CAPTCHA; регистрация и размещение проверяются отдельно"],
    ["REJECTED", "Сайт отклонил ответ CAPTCHA; автоматический повтор запрещён"],
    ["DISPATCH_AMBIGUOUS", "Результат проверки CAPTCHA сайтом не подтверждён; повтор запрещён"],
  ])("shows the closed site verification outcome %s separately from business completion", (outcome, expected) => {
    expect(captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_VERIFICATION_SETTLED", payload: {
      schemaVersion: "fulfillment-captcha-verification-settlement/v1", verificationRef: "captcha_verification_fixture", outcome,
      body: "private-secret", token: "private-secret",
    } })).toBe(`Проверка CAPTCHA сайтом завершена · ${expected}`);
  });

  it.each([
    { outcome: "ACCEPTED" },
    { schemaVersion: "unknown", verificationRef: "captcha_verification_fixture", outcome: "ACCEPTED" },
    { schemaVersion: "fulfillment-captcha-verification-settlement/v1", verificationRef: "private secret", outcome: "ACCEPTED" },
    { schemaVersion: "fulfillment-captcha-verification-settlement/v1", verificationRef: "captcha_verification_fixture", outcome: "private-secret" },
  ])("never invents acceptance from an unknown or incomplete verification event", (payload) => {
    expect(captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_VERIFICATION_SETTLED", payload }))
      .toBe("Проверка CAPTCHA сайтом завершена · Результат проверки не подтверждён");
  });

  it("shows the pre-provider visual rejection with bounded image counts", () => {
    const summary = captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_REVEAL_SETTLED", payload: {
      outcome: "NO_ARTIFACT", diagnosticCode: "CAPTCHA_POST_HYDRATION_VISUAL_REJECTED",
      diagnosticDetails: { rejection: "VISUAL_REFERENCE_UNPROVEN", visualProofFailure: "REGIONS_COVERED", visualRasterCandidateCount: 3, visualVectorCandidateCount: 1, visualFullyBoundedCount: 3, visualPartiallyVisibleCount: 1 },
    } });
    expect(summary).toContain("сервис не вызывался");
    expect(summary).toContain("Визуальный образец не подтверждён");
    expect(summary).toContain("Частично видимых: 1");
    expect(summary).toContain("Изображение перекрыто другим элементом");
  });

  it("does not confuse provider acceptance with CAPTCHA clearance or public verification", () => {
    expect(captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT", payload: { phase: "TASK_CREATED" } })).toContain("ещё не прохождение");
    expect(captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_SETTLED", payload: { outcome: "SOLVED" } })).toContain("прохождение проверяется отдельно");
  });

  it("distinguishes a provider answer from a failed application without suggesting a retry", () => {
    const provider = captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_PROVIDER_CHECKPOINT", payload: {
      phase: "ATTEMPT_FINISHED", classification: "solved", taskId: "task-1",
    } });
    expect(provider).toContain("Сервис вернул ответ");
    expect(provider).toContain("прохождение ещё не подтверждены");
    const application = captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_SETTLED", payload: {
      outcome: "DISPATCH_AMBIGUOUS", applied: false, applicationDiagnostic: {
        schemaVersion: "captcha-application/v1", reason: "CUSTOM_GRID_FORBIDDEN_HTTP_MUTATION", stage: "VERIFY_EFFECT",
        selectedCount: 3, completedTileClicks: 3, verifyAttempted: true, verifyCompleted: true,
        guard: { source: "APPLY", effect: "HTTP_MUTATION" },
      },
    } });
    expect(application).toContain("Применение CAPTCHA не подтверждено; повтор запрещён");
    expect(application).toContain("CUSTOM_GRID_FORBIDDEN_HTTP_MUTATION");
    expect(application).toContain("Кликов выполнено: 3/3");
    expect(application).toContain("Нажатие проверки: завершено");
    expect(application).toContain("APPLY/HTTP_MUTATION");
    expect(application).not.toContain("Отправка не подтверждена");
    expect(application).not.toContain("Сервис вернул ответ");
  });

  it.each([
    ["CAPTCHA_VERIFY_RESPONSE_REJECTED", "Сайт отклонил ответ CAPTCHA"],
    ["CAPTCHA_VERIFY_RESPONSE_INVALID", "Ответ сайта не соответствует поддержанному формату проверки"],
    ["CAPTCHA_VERIFY_AUTHORITY_UNPROVEN", "Одноразовый допуск к проверке сайта не подтверждён"],
  ])("explains the closed site verification failure %s", (reason, expected) => {
    const summary = captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_SETTLED", payload: {
      outcome: "DISPATCH_AMBIGUOUS", applied: false, applicationDiagnostic: {
        schemaVersion: "captcha-application/v1", reason, stage: "VERIFY_EFFECT",
        selectedCount: 3, completedTileClicks: 3, verifyAttempted: true, verifyCompleted: true,
      },
    } });
    expect(summary).toContain(`Причина: ${expected}`);
    expect(summary).toContain("повтор запрещён");
    expect(summary).not.toContain("Сайт принял");
  });

  it("keeps old events readable and never renders malformed application material", () => {
    const legacy = { eventType: "FULFILLMENT_CAPTCHA_SETTLED", payload: { outcome: "DISPATCH_AMBIGUOUS", applied: false } };
    const summary = captchaEventSummary(legacy);
    expect(summary).toContain("Отправка не подтверждена");
    for (const applicationDiagnostic of [
      { reason: "private-secret" },
      { schemaVersion: "captcha-application/v1", reason: "CUSTOM_IMAGE_GRID_UNPROVEN", stage: "CLEAR_WAIT",
        selectedCount: 3, completedTileClicks: 3, verifyAttempted: true, verifyCompleted: true, url: "private-secret" },
    ]) {
      expect(captchaEventSummary({ ...legacy, payload: { ...legacy.payload, applicationDiagnostic } })).toBe(summary);
    }
  });

  it("does not turn uninstrumented placeholder counters into measured progress or provider success", () => {
    const summary = captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_SETTLED", payload: {
      outcome: "NOT_DISPATCHED", applied: false, applicationDiagnostic: {
        schemaVersion: "captcha-application/v1", reason: "MALFORMED_PROVIDER_CONTRACT", stage: "UNCLASSIFIED",
        selectedCount: 0, completedTileClicks: 0, verifyAttempted: false, verifyCompleted: false,
      },
    } });
    expect(summary).toContain("Детали применения не записаны");
    expect(summary).toContain("Отправки в сервис не было");
    expect(summary).not.toContain("Кликов выполнено");
    expect(summary).not.toContain("Нажатие проверки:");
    expect(summary).not.toContain("Сервис вернул ответ");
  });

  it("never renders arbitrary payload material", () => {
    const summary = captchaEventSummary({ eventType: "FULFILLMENT_CAPTCHA_REVEAL_SETTLED", payload: {
      outcome: "private-secret", phase: "private-secret", diagnosticCode: "private-secret", image: "private-secret",
      diagnosticDetails: { rejection: "private-secret", visualRasterCandidateCount: "private-secret", visualVectorCandidateCount: 100000 },
    } });
    expect(summary).not.toContain("private-secret");
    expect(summary).not.toContain("100000");
    expect(captchaEventSummary({ eventType: "FULFILLMENT_WORK_SETTLED" })).toBeNull();
  });
});
