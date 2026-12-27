import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createErrorsRequests, ERROR_ARTIFACT_TIMEOUT_MS, ERRORS_READ_TIMEOUT_MS, type ReadTicket } from "./requests";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  try { expect(vi.getTimerCount()).toBe(0); }
  finally { vi.clearAllTimers(); vi.useRealTimers(); }
});

describe("Errors page request ownership", () => {
  it("invalidates an older list success even when the transport ignores abort", async () => {
    const owner = createErrorsRequests();
    const old = owner.beginList()!;
    const transport = deferred<string>();
    const completion = transport.promise.then(() => old.isCurrent());
    const latest = owner.beginList()!;
    expect(old.signal.aborted).toBe(true);
    transport.resolve("old rows");
    expect(await completion).toBe(false);
    old.finish();
    expect(latest.isCurrent()).toBe(true);
    latest.finish();
    expect(latest.isCurrent()).toBe(false);
  });

  it("invalidates an older rejection without releasing the current read", async () => {
    const owner = createErrorsRequests();
    const old = owner.beginList()!;
    const transport = deferred<never>();
    const completion = transport.promise.catch(() => old.isCurrent());
    const latest = owner.beginList()!;
    transport.reject(new Error("old read failed"));
    expect(await completion).toBe(false);
    old.finish();
    expect(latest.isCurrent()).toBe(true);
    owner.close();
  });

  it("fences setup-cleanup-setup lifetimes, including abort-ignoring downloads", () => {
    const first = createErrorsRequests();
    const expired = vi.fn();
    const list = first.beginList(expired)!;
    const download = first.beginDownload("log:a", expired)!;
    first.close();
    const second = createErrorsRequests();
    const next = second.beginList()!;
    expect(list.signal.aborted).toBe(true);
    expect(download.signal.aborted).toBe(true);
    expect(list.isCurrent()).toBe(false);
    expect(download.isCurrent()).toBe(false);
    expect(first.beginList()).toBeUndefined();
    expect(first.beginDownload("log:b")).toBeUndefined();
    list.finish();
    download.finish();
    expect(next.isCurrent()).toBe(true);
    second.close();
    vi.advanceTimersByTime(ERROR_ARTIFACT_TIMEOUT_MS);
    expect(expired).not.toHaveBeenCalled();
  });

  it("isolates download keys and cannot release a newer download with an old ticket", () => {
    const owner = createErrorsRequests();
    const a = owner.beginDownload("log:a")!;
    expect(owner.beginDownload("log:a")).toBeUndefined();
    const trace = owner.beginDownload("trace:a")!;
    const other = owner.beginDownload("log:b")!;
    a.finish();
    const next = owner.beginDownload("log:a")!;
    a.finish();
    owner.beginList()!.finish();
    expect(next.isCurrent()).toBe(true);
    expect(trace.isCurrent()).toBe(true);
    expect(other.isCurrent()).toBe(true);
    owner.close();
  });

  it.each(["success", "rejection"] as const)("expires a never-settling list, permits explicit retry and ignores late %s", async (outcome) => {
    const owner = createErrorsRequests();
    const expired = vi.fn();
    const old = owner.beginList(expired)!;
    const transport = deferred<string>();
    const completion = transport.promise.then(() => old.isCurrent(), () => old.isCurrent()).finally(old.finish);
    vi.advanceTimersByTime(ERRORS_READ_TIMEOUT_MS - 1);
    expect(expired).not.toHaveBeenCalled();
    expect(old.isCurrent()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledOnce();
    expect(old.isCurrent()).toBe(false);
    expect(old.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const retry = owner.beginList()!;
    if (outcome === "success") transport.resolve("obsolete rows");
    else transport.reject(new Error("obsolete rejection"));
    expect(await completion).toBe(false);
    expect(expired).toHaveBeenCalledOnce();
    expect(retry.isCurrent()).toBe(true);
    retry.finish();
    owner.close();
  });

  it("invalidates replacement, expiry and disposal identities before abort observers run", () => {
    const owner = createErrorsRequests();
    const first = owner.beginList()!;
    const replaced = vi.fn(() => expect(first.isCurrent()).toBe(false));
    first.signal.addEventListener("abort", replaced);
    const second = owner.beginList()!;
    expect(replaced).toHaveBeenCalledOnce();
    second.finish();
    const order: string[] = [];
    let replacement: ReadTicket | undefined;
    const download = owner.beginDownload("log:a", () => {
      expect(download.isCurrent()).toBe(false);
      order.push("timeout");
    })!;
    download.signal.addEventListener("abort", () => {
      expect(download.isCurrent()).toBe(false);
      order.push("abort");
      replacement = owner.beginDownload("log:a");
    });
    vi.advanceTimersByTime(ERROR_ARTIFACT_TIMEOUT_MS);
    expect(order).toEqual(["timeout", "abort"]);
    expect(replacement?.isCurrent()).toBe(true);
    download.finish();
    expect(replacement?.isCurrent()).toBe(true);
    const other = owner.beginDownload("trace:b")!;
    replacement!.signal.addEventListener("abort", () => expect(other.isCurrent()).toBe(false));
    owner.close();
  });

  it("expires only its key, without ending downloads owned by other keys", () => {
    const owner = createErrorsRequests();
    const expiredA = vi.fn();
    const expiredOther = vi.fn();
    const a = owner.beginDownload("log:a", expiredA)!;
    vi.advanceTimersByTime(1);
    const trace = owner.beginDownload("trace:a", expiredOther)!;
    const other = owner.beginDownload("log:b", expiredOther)!;
    owner.beginList()!.finish();
    vi.advanceTimersByTime(ERROR_ARTIFACT_TIMEOUT_MS - 1);
    expect(expiredA).toHaveBeenCalledOnce();
    expect(expiredOther).not.toHaveBeenCalled();
    expect(trace.isCurrent()).toBe(true);
    expect(other.isCurrent()).toBe(true);
    const retry = owner.beginDownload("log:a")!;
    a.finish();
    expect(retry.isCurrent()).toBe(true);
    owner.close();
  });

  it("clears every terminal timer on finish", () => {
    const owner = createErrorsRequests();
    const expired = vi.fn();
    owner.beginList(expired)!.finish();
    owner.beginDownload("log:a", expired)!.finish();
    vi.advanceTimersByTime(ERROR_ARTIFACT_TIMEOUT_MS * 2);
    expect(expired).not.toHaveBeenCalled();
    owner.close();
  });
});
