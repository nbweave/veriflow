import { describe, expect, it, vi } from "vitest";
import type React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { LaboratoryListNotice, SiteEvidenceMetadata, SiteReadinessDetails, SiteReadinessSignals } from "./SiteReadiness";
import { evidenceDateLabel, evidenceKindLabel, historicalStateLabel, laboratoryListNotice, laboratoryPageLabel, type LaboratoryListState, type SiteReadinessFacts } from "./site-readiness-presenter";

vi.mock("../ui/badge", () => ({
  Badge: ({ children, variant }: { children?: React.ReactNode; variant?: string }) => (
    <span data-slot="badge" data-variant={variant}>{children}</span>
  ),
  badgeVariants: () => "",
}));

const facts: SiteReadinessFacts = { scope: "SITE_FACTS_ONLY", siteStatus: "broken", automationAllowed: false, factoryStatus: "QUARANTINED", needsAttention: true, concerns: ["AUTOMATION_DISABLED", "SITE_BROKEN", "FACTORY_QUARANTINED", "ADAPTER_REVOKED", "LATEST_ATTEMPT_UNVERIFIED"] };
const list: LaboratoryListState = { hasData: true, loading: false, error: null, siteCount: 0, total: 0, limit: 50, offset: 0 };

describe("Site readiness presentation", () => {
  it("renders historical proof alongside current attention, not as a readiness grant", () => {
    const signals = renderToStaticMarkup(<SiteReadinessSignals readiness={facts} hasHistory historyAlreadyShown={false} />);
    expect(signals).toContain("Подтверждено ранее");
    expect(signals).toContain("Требует внимания сейчас");
    const details = renderToStaticMarkup(<SiteReadinessDetails readiness={facts} latestAttempt={{ id: "attempt-2", status: "TERMINAL", outcome: "PUBLIC_VERIFICATION_FAILED", blockerCode: "PUBLIC_VERIFICATION_FAILED", createdAt: "2026-09-10T09:00:00.000Z" }} />);
    for (const text of ["broken", "выключен", "карантине", "отозвано", "PUBLIC_VERIFICATION_FAILED", "attempt-2", "не разрешают новый запуск"]) expect(details).toContain(text);
    expect(historicalStateLabel("VERIFIED_PUBLIC", "old label")).toBe("Подтверждено ранее");
    expect(historicalStateLabel("ADAPTER_READY", "Адаптер одобрен")).toBe("Адаптер одобрен");
  });

  it("renders absence of history and old API fields without claiming readiness or a zero count", () => {
    const signals = renderToStaticMarkup(<SiteReadinessSignals hasHistory={false} historyAlreadyShown={false} />);
    expect(signals).toContain("Текущие сигналы не предоставлены API");
    expect(signals).toContain("Публичного подтверждения в истории нет");
    expect(signals).not.toContain("Подтверждено ранее");
    const details = renderToStaticMarkup(<SiteReadinessDetails />);
    expect(details).toContain("Готовность неизвестна");
    expect(details).toContain("Последняя попытка не предоставлена API");
  });

  it("does not equate no current concerns with executable", () => {
    const html = renderToStaticMarkup(<SiteReadinessDetails readiness={{ ...facts, siteStatus: "active", factoryStatus: null, needsAttention: false, concerns: [], automationAllowed: true }} latestAttempt={null} />);
    expect(html).toContain("Это не проверка допуска к запуску");
    expect(html).toContain("Записей попыток нет");
  });

  it("binds the displayed result to its own date, attempt and adapter version", () => {
    const html = renderToStaticMarkup(<SiteEvidenceMetadata evidence={{ verifiedAt: "2026-09-09T12:00:00Z", attemptId: "history-1", adapterVersionId: "old-version", operatorInterventions: 1 }} />);
    for (const text of ["2026-09-09T12:00:00.000Z", "history-1", "old-version", "с помощью оператора", "не проверка площадки сейчас"]) expect(html).toContain(text);
    expect(html).not.toContain("Автономный результат");
    const unknown = renderToStaticMarkup(<SiteEvidenceMetadata evidence={{ verifiedAt: null }} />);
    expect(unknown).toContain("Дата проверки не указана");
    expect(unknown).toContain("не указана");
    expect(evidenceDateLabel("invalid-date")).toBe("Дата проверки не указана");
    expect(evidenceKindLabel(0)).toBe("Автономный результат выбранной попытки");
  });

  it("distinguishes loading, error, stale, empty and incomplete pages", () => {
    expect(laboratoryListNotice({ ...list, hasData: false, loading: true })).toBe("Загружаем площадки…");
    expect(laboratoryListNotice({ ...list, hasData: false, error: "failed" })).toContain("Данные о площадках не получены");
    expect(laboratoryListNotice({ ...list, error: "failed" })).toContain("актуальность не подтверждена");
    expect(laboratoryListNotice(list)).toContain("площадок нет");
    expect(laboratoryListNotice({ ...list, total: 90, siteCount: 4 })).toContain("не полностью");
    expect(laboratoryListNotice({ ...list, total: 90, siteCount: 50 })).toBeNull();
    const html = renderToStaticMarkup(<LaboratoryListNotice {...list} hasData={false} error="failed" />);
    expect(html).toContain('role="status"');
    expect(html).not.toContain("площадок нет");
    expect(laboratoryPageLabel(4, 90, 0)).toBe("На странице: 4; найдено: 90; смещение: 0");
  });

  it("keeps the mounted dashboard wired to additive facts and separate read errors", () => {
    const source = readFileSync(new URL("./SiteLaboratoryDashboard.tsx", import.meta.url), "utf8");
    expect(source).toContain("<SiteReadinessSignals readiness={site.readiness}");
    const details = readFileSync(new URL("./SiteLaboratoryDetails.tsx", import.meta.url), "utf8");
    const summary = readFileSync(new URL("./SiteLaboratorySummary.tsx", import.meta.url), "utf8");
    expect(source).toContain('import { SiteDetails } from "./SiteLaboratoryDetails"');
    expect(source).toContain('import { SummaryCards } from "./SiteLaboratorySummary"');
    expect(source).toContain("<SiteDetails");
    expect(source).toContain("site={activeSite}");
    expect(source).toContain("<SummaryCards data={data}");
    expect(details).toContain("<SiteReadinessSignals readiness={site.readiness}");
    expect(details).toContain("<SiteReadinessDetails readiness={site.readiness} latestAttempt={site.latestAttempt}");
    expect(details).toContain("<SiteEvidenceMetadata evidence={site.evidence}");
    expect(source).toContain("loading={loading} error={loadError}");
    expect(summary).toContain('data.summary.approvedAdapterSiteCount ?? "Нет данных"');
    for (const owner of [source, details]) expect(owner).not.toContain('site.evidence.autonomous ? "Автономный результат');
  });
});
