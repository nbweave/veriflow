import { describe, expect, it } from "vitest";
import { blockerLabel, buildAdapterPreparationRun, buildReadonlyResearchRun, researchExclusionLabel, siteAccountRouteLabel, siteRecommendedAction, siteStateLabel } from "./site-laboratory-presenter";

describe("SiteLaboratoryDashboard labels", () => {
  it("shows operator-friendly site states", () => {
    expect(siteStateLabel("VERIFIED_PUBLIC")).toBe("Размещение подтверждено");
    expect(siteStateLabel("ADAPTER_READY")).toBe("Адаптер одобрен");
  });

  it("keeps the exact terminal code visible instead of collapsing it into manual review", () => {
    expect(blockerLabel("UNEXPECTED_INTERNAL_CODE")).toBe("Остановка VeriFlow: UNEXPECTED_INTERNAL_CODE");
    expect(blockerLabel("reconciliation:registration_submit:effect_absent")).toBe("Сайт доказал, что отправка не сработала");
    expect(blockerLabel("captcha:response_rejected")).toBe("CAPTCHA не была подтверждена");
    expect(blockerLabel(null)).toBe("Нет");
  });

  it("explains research exclusions without technical codes", () => {
    expect(researchExclusionLabel("automation_policy_unknown")).toBe("Автоматическая работа ещё не разрешена");
    expect(researchExclusionLabel("INTERNAL_DETAIL_123")).toBe("Площадка пока не проходит проверку готовности");
  });

  it("explains the account route without internal terms", () => {
    expect(siteAccountRouteLabel("ACCOUNTLESS")).toBe("Аккаунт не нужен");
    expect(siteAccountRouteLabel("ACCOUNT_REQUIRED")).toBe("Регистрация или вход");
    expect(siteAccountRouteLabel(null)).toBe("Ещё не определён");
  });

  it("turns attention states into one clear operator action", () => {
    expect(siteRecommendedAction({ state: "CANDIDATE_READY", blockerCode: null, candidateStatus: "STATIC_VALIDATED", adapterReviewState: null, accountState: "NOT_REQUIRED" }))
      .toBe("Проверьте и одобрите либо отклоните AI-сценарий.");
    expect(siteRecommendedAction({ state: "NEEDS_ATTENTION", blockerCode: "PUBLIC_VERIFICATION_FAILED", candidateStatus: null, adapterReviewState: null, accountState: "READY" }))
      .toBe("Проверьте публичный URL и выполните reconciliation без повторного размещения.");
    expect(siteRecommendedAction({ state: "BLOCKED", blockerCode: "POLICY_BLOCKED", candidateStatus: null, adapterReviewState: null, accountState: "MISSING" }))
      .toBe("Исключите площадку: автоматическое размещение на ней не разрешено.");
    expect(siteRecommendedAction({ state: "NEEDS_ATTENTION", blockerCode: "mutation-reconciliation-recovery-exhausted", candidateStatus: null, adapterReviewState: null, accountState: "READY" }))
      .toBe("Выполните read-only reconciliation; не повторяйте регистрацию или размещение.");
  });

  it("carries the exact preview authority into the confirmed research run", () => {
    expect(buildReadonlyResearchRun({
      previewHash: "preview-1",
      selected: [{ siteId: "site-1" }, { siteId: "site-2" }],
      limits: { concurrency: 2, maxBatchUsd: 0.016 }
    })).toEqual({
      kind: "READONLY_RESEARCH",
      siteIds: ["site-1", "site-2"],
      concurrency: 2,
      maxBatchUsd: 0.016,
      previewHash: "preview-1"
    });
  });

  it("carries the preparation preview into a non-live adapter run", () => {
    expect(buildAdapterPreparationRun({
      previewHash: "preview-prepare",
      selected: [{ siteId: "site-1" }],
      limits: { concurrency: 1, maxBatchUsd: .528 }
    })).toEqual({
      kind: "PREPARE_ADAPTER",
      siteIds: ["site-1"],
      concurrency: 1,
      maxBatchUsd: .528,
      previewHash: "preview-prepare"
    });
  });
});
