import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import ReportsPage from "../page";
import { createReportDownloader, type ReportDownloadState } from "./report-download";

// Root Vitest intentionally has no web alias or DOM environment. These are
// design-system boundaries, not a copied page or a replacement lifecycle.
vi.mock("../../../components/AdminTable", () => ({
  AdminPanel: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  AdminFilterBar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  EntityCell: ({ title }: { title: ReactNode }) => <span>{title}</span>,
  MetaList: () => null,
  RowDetails: ({ children }: { children: ReactNode }) => <div>{children}</div>
}));
vi.mock("../../../components/PageHeader", () => ({
  PageHeader: ({ title, actions }: { title: string; actions: ReactNode }) => <header><h1>{title}</h1>{actions}</header>
}));
vi.mock("../../../components/ui/data-table", () => ({
  DataTable: () => { throw new Error("Unavailable data must not render an empty table"); }
}));

afterEach(() => vi.unstubAllGlobals());

it("the actual Reports page initially exposes loading, native filters and no empty-success table", () => {
  const fetch = vi.fn(() => { throw new Error("Unexpected server-render fetch"); });
  vi.stubGlobal("fetch", fetch);
  const html = renderToStaticMarkup(<ReportsPage />);
  expect(html).toContain("Загрузка отчётов…");
  expect(html).toContain('aria-busy="true"');
  expect(html).toContain('role="status"');
  expect(html).toContain('aria-label="Поиск"');
  expect(html).toContain('type="checkbox"');
  expect(html).toContain("Smoke");
  expect(html).not.toContain("Отчётов пока нет");
  expect(html).not.toContain("0 записей");
  expect(fetch).not.toHaveBeenCalled();
});

it("a synchronous unmount during handoff cannot publish an operation result afterwards", async () => {
  const states: ReportDownloadState[] = [];
  const owner: ReturnType<typeof createReportDownloader> = createReportDownloader({
    fetch: async () => ({ ok: true, blob: async () => new Blob() }),
    token: () => null,
    save: () => owner.dispose()
  }, (state) => states.push(state));
  try {
    owner.download({ id: "synthetic", project: { number: "SYNTHETIC" } });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(states).toEqual([{ id: "synthetic", projectNumber: "SYNTHETIC", status: "pending" }]);
  } finally {
    owner.dispose();
  }
});
