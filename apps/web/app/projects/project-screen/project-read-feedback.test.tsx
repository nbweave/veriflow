import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProjectDetailPanel } from "./ProjectReadFeedback";
import type { ProjectDetail } from "./types";

vi.mock("@/lib/utils", () => import("../../../lib/utils"));

const data: ProjectDetail = {
  id: "a", number: "A", targetUrl: "https://target.example/", requiredLinks: 1, maxBudgetUsd: .26,
  placementPolicy: "allow_placement_only", placementWorkflow: "direct", status: "running",
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", targetLinks: [], stopLists: [],
  runs: [{ id: "run-a", sequence: 7, status: "running", startedAt: "2026-09-01T00:00:00.000Z", selectionDecisions: [], jobs: [] }],
  domainJourneys: [{ id: "journey-a", domain: "site.example", status: "RESEARCH_QUEUED", failureCode: null, updatedAt: "2026-09-01T00:00:00.000Z" }],
};

describe("real detail consumers at the read boundary", () => {
  it("does not call unavailable history empty or leave a failed read loading", () => {
    const html = renderToStaticMarkup(createElement(ProjectDetailPanel, { projectNumber: "A", detail: { pending: false, error: "offline" }, onRefresh: vi.fn() }));
    expect(html).toContain("Данные пока недоступны");
    expect(html).toContain("Повторить загрузку истории");
    expect(html).not.toContain("Запусков пока нет");
    expect(html).not.toContain('aria-busy="true"');
  });

  it("only displays empty after a successful empty detail", () => {
    const html = renderToStaticMarkup(createElement(ProjectDetailPanel, { projectNumber: "A", detail: { data: { ...data, runs: [], domainJourneys: [] }, pending: false, error: "" }, onRefresh: vi.fn() }));
    expect(html).toContain("Запусков пока нет");
    expect(html).not.toContain("недоступны");
  });

  it("keeps run and journey public props and stale contents visible during refresh and failure", () => {
    for (const pending of [true, false]) {
      const html = renderToStaticMarkup(createElement(ProjectDetailPanel, { projectNumber: "A", detail: { data, pending, error: "refresh failed" }, onRefresh: vi.fn() }));
      expect(html).toContain('aria-label="История запусков A"');
      expect(html).toContain("Запуск #7");
      expect(html).toContain("site.example");
      expect(html).toContain("Показаны последние загруженные данные");
    }
  });
});
