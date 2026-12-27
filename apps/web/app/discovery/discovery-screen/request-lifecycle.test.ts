import { describe, expect, it, vi } from "vitest";
import { discoveryLocation, readDiscoveryLocation, readRunPreference, writeRunPreference } from "./navigation";
import { createReadSlot, requireListResponse, runLatestRead } from "./request-lifecycle";
import { DEFAULT_CANDIDATE_FILTERS, filterCandidates } from "./filters";
import type { DiscoveryCandidate } from "./types";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

describe("page read ownership", () => {
  it("ignores obsolete success and does not let its finally release the next run", async () => {
    const slot = createReadSlot();
    const a = deferred<string>();
    const b = deferred<string>();
    const success = vi.fn();
    const error = vi.fn();
    const first = runLatestRead(slot, "run-a", () => a.promise, { success, error });
    const second = runLatestRead(slot, "run-b", () => b.promise, { success, error }, true);
    a.resolve("obsolete-a");
    await first;
    expect(success).not.toHaveBeenCalled();
    expect(slot.isPending()).toBe(true);
    b.resolve("current-b");
    await second;
    expect(success.mock.calls).toEqual([["current-b"]]);
    expect(error).not.toHaveBeenCalled();
    expect(slot.isPending()).toBe(false);
  });

  it("ignores an obsolete failure after switching runs", async () => {
    const slot = createReadSlot();
    const old = deferred<string>();
    const success = vi.fn();
    const error = vi.fn();
    const pending = runLatestRead(slot, "old", () => old.promise, { success, error });
    await runLatestRead(slot, "new", async () => "new", { success, error });
    old.reject(new Error("old failed"));
    await pending;
    expect(success.mock.calls).toEqual([["new"]]);
    expect(error).not.toHaveBeenCalled();
  });

  it("invalidates null selection and unmount, including StrictMode cleanup/setup", async () => {
    const slot = createReadSlot();
    const request = deferred<string>();
    const success = vi.fn();
    const error = vi.fn();
    let signal!: AbortSignal;
    const pending = runLatestRead(slot, "run-a", (value) => { signal = value; return request.promise; }, { success, error });
    slot.invalidate();
    expect(signal.aborted).toBe(true);
    expect(slot.isPending()).toBe(false);
    slot.dispose();
    const readWhileUnmounted = vi.fn(async () => "forbidden");
    await runLatestRead(slot, "run-a", readWhileUnmounted, { success, error });
    expect(readWhileUnmounted).not.toHaveBeenCalled();
    slot.activate();
    await runLatestRead(slot, "run-b", async () => "current", { success, error });
    request.resolve("before-cleanup");
    await pending;
    expect(success.mock.calls).toEqual([["current"]]);
    expect(error).not.toHaveBeenCalled();
  });

  it("coalesces only the same quiet read without adding a replay", async () => {
    const slot = createReadSlot();
    const request = deferred<number>();
    const read = vi.fn(() => request.promise);
    const handlers = { success: vi.fn(), error: vi.fn() };
    const pending = runLatestRead(slot, "same-run", read, handlers);
    await runLatestRead(slot, "same-run", read, handlers, true);
    expect(read).toHaveBeenCalledTimes(1);
    request.resolve(0);
    await pending;
    expect(handlers.success).toHaveBeenCalledWith(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("clears busy state after failure and allows an explicit recovery", async () => {
    const slot = createReadSlot();
    let state = "idle";
    let message = "";
    const handlers = {
      start: () => { state = "loading"; message = ""; },
      success: () => { state = "ready"; message = ""; },
      error: (error: unknown) => { state = "error"; message = String(error); }
    };
    await runLatestRead(slot, "runs", async () => { throw new Error("offline"); }, handlers);
    expect(state).toBe("error");
    expect(message).toContain("offline");
    expect(slot.isPending()).toBe(false);
    await runLatestRead(slot, "runs", async () => [], handlers);
    expect(state).toBe("ready");
    expect(message).toBe("");
    expect(slot.isPending()).toBe(false);
  });

  it("applies the current filter to an arriving snapshot, not a captured query", async () => {
    const slot = createReadSlot();
    const request = deferred<DiscoveryCandidate[]>();
    let rows: DiscoveryCandidate[] = [];
    let filters = { ...DEFAULT_CANDIDATE_FILTERS };
    const pending = runLatestRead(slot, "run-a", () => request.promise, { success: (value) => { rows = value; }, error: () => { throw new Error("unexpected"); } });
    filters = { ...filters, status: "manual_review" };
    request.resolve([
      { id: "a", runId: "run-a", domain: "a.example", normalizedUrl: "https://a.example/", url: "https://a.example/", source: "manual", status: "technical_passed", stage: "technical_filter", createdAt: "2026-09-01T12:00:00Z" },
      { id: "b", runId: "run-a", domain: "b.example", normalizedUrl: "https://b.example/", url: "https://b.example/", source: "manual", status: "manual_review", stage: "technical_filter", createdAt: "2026-09-01T12:00:00Z" }
    ]);
    await pending;
    expect(filterCandidates(rows, filters).map((row) => row.id)).toEqual(["b"]);
  });

  it("distinguishes missing or wrapped responses from a genuine empty list", () => {
    expect(requireListResponse([])).toEqual([]);
    for (const value of [undefined, null, {}, { total: 0 }, { items: [] }]) {
      expect(() => requireListResponse(value)).toThrow("без списка");
    }
  });
});

describe("Discovery URL and optional browser preference", () => {
  it("preserves unrelated query and hash while parsing tabs with the real owner", () => {
    expect(discoveryLocation("https://app.example/discovery?keep=1&tab=runs&run=old#details", "candidates", "new")).toBe("/discovery?keep=1&run=new#details");
    expect(readDiscoveryLocation("https://app.example/discovery?tab=unknown&run=a")).toEqual({ tab: "candidates", runId: "a" });
    expect(readDiscoveryLocation("https://app.example/discovery?tab=exclusions&run=b")).toEqual({ tab: "exclusions", runId: "b" });
  });
  it("does not turn blocked storage into a failed API read or selection", () => {
    expect(readRunPreference(() => { throw new Error("SecurityError"); })).toBeNull();
    expect(() => writeRunPreference("run-a", () => { throw new Error("QuotaExceededError"); })).not.toThrow();
    const write = vi.fn();
    writeRunPreference(null, write);
    expect(write).toHaveBeenCalledWith("veriflow_discovery_selected_run", null);
  });
});
