import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProjectCreateForm } from "./ProjectCreateForm";
import { ProjectDraftEditor } from "./ProjectDraftEditor";
import { ProjectBatchPreview, ProjectImportForm } from "./ProjectTools";
import { formatProviderCostQuote, projectStatusOptions, visibleProjects } from "./project-view-model";
import type { ProjectDetail } from "./types";

vi.mock("@/lib/utils", () => import("../../../lib/utils"));

const project: ProjectDetail = {
  id: "project-a", number: "PRJ-2", targetUrl: "https://target.example/first", requiredLinks: 2, maxBudgetUsd: .52,
  placementPolicy: "strict_only", placementWorkflow: "forum_approval", priority: 0, notes: null, status: "draft",
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-02T00:00:00.000Z",
  targetLinks: [
    { id: "target-1", url: "https://target.example/first", anchor: null, description: null, linkFormat: "plain_url" },
    { id: "target-2", url: "https://target.example/second", anchor: "Анкор", description: "Описание", linkFormat: "anchor_markdown" },
  ], stopLists: [{ id: "stop-1", value: "excluded.example" }], runs: [],
};

describe("extracted projects presentation characterization", () => {
  it("preserves list filtering, descending creation time, numeric number ties and input order", () => {
    const rows = [{ ...project, id: "ten", number: "PRJ-10" }, project, { ...project, id: "new", status: "running", createdAt: "2026-09-03T00:00:00.000Z" }];
    expect(visibleProjects(rows, "", "all").map((row) => row.id)).toEqual(["new", "project-a", "ten"]);
    expect(visibleProjects(rows, " target.example/first ", "draft").map((row) => row.id)).toEqual(["project-a", "ten"]);
    expect(rows.map((row) => row.id)).toEqual(["ten", "project-a", "new"]);
    expect(projectStatusOptions(rows)).toEqual(["draft", "running"]);
  });

  it("preserves target order, optional text normalization and draft field bounds", () => {
    const onSave = vi.fn(async () => false);
    const html = renderToStaticMarkup(createElement(ProjectDraftEditor, { project, saving: false, onCancel: vi.fn(), onSave }));
    expect(html).toContain('aria-label="Редактирование проекта PRJ-2"');
    expect(html.indexOf("https://target.example/first")).toBeLessThan(html.indexOf("https://target.example/second"));
    expect(html).toContain('value="anchor_markdown" selected=""');
    expect(html).toContain('min="0.26" max="100" step="0.01"');
    expect(html).toContain("excluded.example"); expect(html).not.toContain('value="null"'); expect(onSave).not.toHaveBeenCalled();
  });

  it("keeps creation and import disabled for viewers and during submission, with the wave dry-run-only", () => {
    for (const state of [{ canManage: false, busy: false }, { canManage: true, busy: true }]) {
      const html = renderToStaticMarkup(createElement(ProjectCreateForm, { ...state, onCreate: vi.fn(async () => false) }));
      expect(html).toContain('<fieldset disabled=""'); expect(html).toContain('value="0.26"');
      const imported = renderToStaticMarkup(createElement(ProjectImportForm, { ...state, error: "", message: "", onImport: vi.fn(async () => false) }));
      expect(imported).toContain('<fieldset disabled=""'); expect(imported).toContain('name="file"'); expect(imported).toContain('accept=".xlsx"');
    }
    const batch = renderToStaticMarkup(createElement(ProjectBatchPreview, { canManage: true, busy: false, message: "", onPreview: vi.fn() }));
    expect(batch).toContain("Проверить волну"); expect(batch).toContain("LIVE-волна заблокирована");
  });

  it("freezes all editable draft fields while saving without hiding its data", () => {
    const html = renderToStaticMarkup(createElement(ProjectDraftEditor, { project, saving: true, onCancel: vi.fn(), onSave: vi.fn(async () => false) }));
    expect(html).toContain('<fieldset disabled=""'); expect(html).toContain("excluded.example"); expect(html).toContain('value="PRJ-2"');
  });

  it("distinguishes free, unknown, zero and missing provider maxima", () => {
    const quote = { category: "ai" as const, provider: "fixture", sku: "fixture", tariffVersion: "fixture", basis: "fixture", state: "KNOWN" as const, minimumUsd: 0, expectedUsd: 0, safeMaximumUsd: 0, blocker: null };
    expect(formatProviderCostQuote(quote)).toBe("AI: ожидаемо $0.0000, максимум $0.0000");
    expect(formatProviderCostQuote({ ...quote, safeMaximumUsd: null })).toBe("AI: ожидаемо $0.0000, максимум $—");
    expect(formatProviderCostQuote({ ...quote, state: "FREE" })).toBe("AI: $0.0000");
    expect(formatProviderCostQuote({ ...quote, state: "UNKNOWN" })).toBe("AI: тариф не задан");
  });
});
