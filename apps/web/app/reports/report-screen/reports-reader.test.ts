import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReportsReader, parseReports, reportSummaryLabels, REPORTS_READ_TIMEOUT_MS, type Report, type ReportsState, type ReportsTransport } from "./reports-reader";

const row: Report = { id: "report-a", format: "xlsx", filePath: "synthetic.xlsx", createdAt: "2026-09-14T10:00:00Z", project: { number: "A" } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("Reports list contract and summary", () => {
  it("keeps valid rows, extra JSON and original order without normalizing optional summaries", () => {
    const rows = [row, { ...row, id: "report-b", summary: null }, { ...row, id: "report-c", summary: { completedLinks: 0 } }];
    expect(parseReports(rows)).toBe(rows);
    expect(parseReports([])).toEqual([]);
  });

  // Wrap each payload so Vitest does not interpret an array payload as arguments.
  it.each([null, {}, { reports: [] }, [null], [{ ...row, project: null }], [row, { ...row }], [row, { ...row, id: "b", format: 4 }]].map((payload) => ({ payload })))("rejects the whole malformed list: $payload", ({ payload }) => {
    expect(() => parseReports(payload)).toThrow("Некорректный ответ списка отчётов");
  });

  it.each([undefined, null, {}, [], "legacy", { completedLinks: 0 }, { incomplete: null }, { incomplete: "false" }].map((summary) => ({ summary })))("does not infer incomplete=false from absence or malformed JSON: $summary", ({ summary }) => {
    expect(reportSummaryLabels(summary).incomplete).toBe("Неизвестно");
  });

  it("preserves measured zero/false/true and never infers completion from counts", () => {
    expect(reportSummaryLabels({ completedLinks: 0, requiredLinks: 0, incomplete: false })).toEqual({ progress: "0 / 0", incomplete: "Нет" });
    expect(reportSummaryLabels({ completedLinks: 0, requiredLinks: 4, incomplete: true })).toEqual({ progress: "0 / 4", incomplete: "Да" });
    expect(reportSummaryLabels({ completedLinks: 4, requiredLinks: 4 })).toEqual({ progress: "4 / 4", incomplete: "Неизвестно" });
    expect(reportSummaryLabels({ completedLinks: "0", requiredLinks: null })).toEqual({ progress: "- / -", incomplete: "Неизвестно" });
  });
});

describe("Reports read ownership (transport deliberately ignores AbortSignal)", () => {
  it("uses exact query semantics and ignores an older same-query reply", async () => {
    const older = deferred<unknown>();
    const newer = deferred<unknown>();
    const read = vi.fn<ReportsTransport>().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const states: ReportsState[] = [];
    const owner = createReportsReader(true, read, (state) => states.push(state));
    owner.load();
    owner.load();
    expect(read.mock.calls.map(([path]) => path)).toEqual(["/reports?includeSmoke=true", "/reports?includeSmoke=true"]);
    expect(read.mock.calls[0][1].signal?.aborted).toBe(true);
    newer.resolve([row]);
    await flush();
    const latest = states.at(-1);
    older.resolve([]);
    await flush();
    expect(states.at(-1)).toBe(latest);
    expect(latest).toMatchObject({ status: "ready", reports: [row], includeSmoke: true });
    owner.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("isolates false/true/false effects, late rejection, and StrictMode dispose/recreate", async () => {
    const old = deferred<unknown>();
    const smoke = deferred<unknown>();
    const current = deferred<unknown>();
    const read = vi.fn<ReportsTransport>().mockReturnValueOnce(old.promise).mockReturnValueOnce(smoke.promise).mockReturnValueOnce(current.promise);
    const states: ReportsState[] = [];
    const publish = (state: ReportsState) => states.push(state);
    const first = createReportsReader(false, read, publish);
    first.load();
    first.dispose();
    const second = createReportsReader(true, read, publish);
    second.load();
    second.dispose();
    const third = createReportsReader(false, read, publish);
    third.load();
    expect(states.at(-1)).toMatchObject({ status: "loading", reports: null, includeSmoke: false });
    current.resolve([row]);
    await flush();
    const count = states.length;
    old.reject(new Error("old request"));
    smoke.resolve([{ ...row, id: "smoke" }]);
    first.load();
    await flush();
    expect(states).toHaveLength(count);
    expect(read.mock.calls.map(([path]) => path)).toEqual(["/reports", "/reports?includeSmoke=true", "/reports"]);
    third.dispose();
  });

  it("separates unavailable, empty, refreshing, stale failure, malformed and recovered data", async () => {
    const read = vi.fn<ReportsTransport>()
      .mockRejectedValueOnce(new Error("synthetic failure"))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ reports: [] })
      .mockResolvedValueOnce([row]);
    const states: ReportsState[] = [];
    const owner = createReportsReader(false, read, (state) => states.push(state));
    owner.load();
    expect(states.at(-1)).toMatchObject({ status: "loading", reports: null });
    await flush();
    expect(states.at(-1)).toMatchObject({ status: "error", reports: null });
    owner.load();
    await flush();
    expect(states.at(-1)).toMatchObject({ status: "ready", reports: [] });
    owner.load();
    expect(states.at(-1)).toMatchObject({ status: "loading", reports: [] });
    await flush();
    expect(states.at(-1)).toMatchObject({ status: "error", reports: [], error: "Некорректный ответ списка отчётов" });
    owner.load();
    await flush();
    expect(states.at(-1)).toEqual({ includeSmoke: false, status: "ready", reports: [row] });
    owner.dispose();
  });

  it("expires an ignored abort without replay; late success cannot replace recovery", async () => {
    const hung = deferred<unknown>();
    const read = vi.fn<ReportsTransport>().mockReturnValueOnce(hung.promise).mockResolvedValueOnce([row]);
    const states: ReportsState[] = [];
    const owner = createReportsReader(false, read, (state) => states.push(state));
    owner.load();
    vi.advanceTimersByTime(REPORTS_READ_TIMEOUT_MS);
    expect(states.at(-1)).toMatchObject({ status: "error", reports: null });
    expect(read).toHaveBeenCalledTimes(1);
    owner.load();
    await flush();
    const count = states.length;
    hung.resolve([]);
    await flush();
    expect(states).toHaveLength(count);
    owner.dispose();
  });
});
