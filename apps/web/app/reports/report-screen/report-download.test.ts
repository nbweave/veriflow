import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReportDownloader, saveReportBlob, REPORT_DOWNLOAD_TIMEOUT_MS, REPORT_URL_RELEASE_MS, type ReportDownloadDependencies, type ReportDownloadState } from "./report-download";

const report = { id: "report-a", project: { number: "A" } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }
function setup(token: string | null = null) {
  const fetch = vi.fn<ReportDownloadDependencies["fetch"]>();
  const save = vi.fn<ReportDownloadDependencies["save"]>();
  const states: ReportDownloadState[] = [];
  const owner = createReportDownloader({ fetch, save, token: () => token }, (state) => states.push(state));
  return { fetch, save, states, owner };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("report download operation ownership", () => {
  it.each([null, "synthetic-token"])("preserves auth, endpoint, ID and one lock until blob handoff (%s)", async (token) => {
    const { fetch, save, states, owner } = setup(token);
    const blob = deferred<Blob>();
    fetch.mockResolvedValue({ ok: true, blob: () => blob.promise });
    owner.download(report);
    owner.download({ id: "report-b", project: { number: "B" } });
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe("/api/reports/report-a/download");
    expect(fetch.mock.calls[0][1].headers).toEqual(token ? { authorization: "Bearer synthetic-token" } : {});
    expect(fetch.mock.calls[0][1].credentials).toBeUndefined();
    expect(states.at(-1)).toEqual({ id: "report-a", projectNumber: "A", status: "pending" });
    const contents = new Blob(["synthetic report"]);
    blob.resolve(contents);
    await flush();
    expect(save).toHaveBeenCalledWith(contents, "report-a");
    expect(states.at(-1)?.status).toBe("started");
    owner.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["fetch", "http", "blob", "save"])("contains %s failure without a success fallback and permits only explicit retry", async (failure) => {
    const { fetch, save, states, owner } = setup();
    if (failure === "fetch") fetch.mockRejectedValue(new Error("synthetic private detail"));
    else fetch.mockResolvedValue({ ok: failure !== "http", blob: () => failure === "blob" ? Promise.reject(new Error("blob failed")) : Promise.resolve(new Blob()) });
    if (failure === "save") save.mockImplementation(() => { throw new Error("click failed"); });
    owner.download(report);
    await flush();
    expect(states.at(-1)).toEqual({ id: "report-a", projectNumber: "A", status: "error" });
    expect(states.some((state) => state.status === "started")).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    save.mockImplementation(() => {});
    fetch.mockResolvedValue({ ok: true, blob: async () => new Blob() });
    owner.download({ id: "report-b", project: { number: "B" } });
    await flush();
    expect(states.at(-1)).toEqual({ id: "report-b", projectNumber: "B", status: "started" });
    owner.dispose();
  });

  it.each(["fetch", "blob"])("ignores late %s completion after unmount, even if abort is ignored", async (stage) => {
    const { fetch, save, states, owner } = setup();
    const response = deferred<Pick<Response, "ok" | "blob">>();
    const blob = deferred<Blob>();
    fetch.mockReturnValue(response.promise);
    owner.download(report);
    if (stage === "blob") { response.resolve({ ok: true, blob: () => blob.promise }); await flush(); }
    owner.dispose();
    const count = states.length;
    const lateBlob = vi.fn(async () => new Blob());
    if (stage === "fetch") response.resolve({ ok: true, blob: lateBlob });
    else blob.resolve(new Blob());
    await flush();
    expect(save).not.toHaveBeenCalled();
    if (stage === "fetch") expect(lateBlob).not.toHaveBeenCalled();
    expect(states).toHaveLength(count);
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a timed-out request cannot release the next operation's lock or erase its result", async () => {
    const { fetch, save, states, owner } = setup();
    const old = deferred<Pick<Response, "ok" | "blob">>();
    const current = deferred<Pick<Response, "ok" | "blob">>();
    fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    owner.download(report);
    vi.advanceTimersByTime(REPORT_DOWNLOAD_TIMEOUT_MS);
    expect(states.at(-1)?.status).toBe("error");
    expect(fetch).toHaveBeenCalledTimes(1);
    owner.download({ id: "report-b", project: { number: "B" } });
    const oldBlob = vi.fn(async () => new Blob());
    old.resolve({ ok: true, blob: oldBlob });
    await flush();
    expect(oldBlob).not.toHaveBeenCalled();
    owner.download(report);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(states.at(-1)).toEqual({ id: "report-b", projectNumber: "B", status: "pending" });
    current.resolve({ ok: true, blob: async () => new Blob() });
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(states.at(-1)?.status).toBe("started");
    owner.dispose();
  });
});

describe("browser blob handoff boundary (synthetic DOM; no file download)", () => {
  function dom() {
    const link = { href: "", download: "", hidden: false, click: vi.fn(), remove: vi.fn() };
    const create = vi.fn(() => "blob:synthetic");
    const revoke = vi.fn();
    const appendChild = vi.fn();
    const createElement = vi.fn(() => link);
    vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
    vi.stubGlobal("document", { createElement, body: { appendChild } });
    return { link, create, revoke, appendChild, createElement };
  }

  it("keeps the URL alive through click and component disposal, then releases it once", async () => {
    const { link, revoke, appendChild } = dom();
    const owner = createReportDownloader({ fetch: async () => ({ ok: true, blob: async () => new Blob() }), token: () => null, save: saveReportBlob }, () => {});
    owner.download(report);
    await flush();
    owner.dispose();
    expect(link.download).toBe("report-report-a.xlsx");
    expect(appendChild).toHaveBeenCalledWith(link);
    expect(link.click).toHaveBeenCalledTimes(1);
    expect(link.remove).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(REPORT_URL_RELEASE_MS - 1);
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:synthetic");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["element", "append", "click"])("releases an unhanded URL immediately on %s failure", (stage) => {
    const { link, revoke, appendChild, createElement } = dom();
    const fail = () => { throw new Error("synthetic DOM failure"); };
    if (stage === "element") createElement.mockImplementation(fail);
    if (stage === "append") appendChild.mockImplementation(fail);
    if (stage === "click") link.click.mockImplementation(fail);
    expect(() => saveReportBlob(new Blob(), "report-a")).toThrow();
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:synthetic");
    expect(vi.getTimerCount()).toBe(0);
  });
});
