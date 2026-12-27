import { describe, expect, it, vi } from "vitest";
import { createProjectsReadOwner, type ReadTransport } from "./project-reads";
import { startProjectPolling } from "./project-polling";
import type { ProjectDetail } from "./types";

function fixture(id: string, updatedAt = "2026-09-01T00:00:00.000Z"): ProjectDetail {
  return { id, number: id, targetUrl: "https://target.example/", requiredLinks: 1, maxBudgetUsd: .26,
    placementPolicy: "allow_placement_only", placementWorkflow: "direct", status: "draft", createdAt: updatedAt, updatedAt,
    targetLinks: [], stopLists: [], runs: [] };
}

function harness() {
  const calls: Array<{ path: string; signal: AbortSignal; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  // Deliberately ignores abort: the real owner must fence late completions itself.
  const transport: ReadTransport = <T>(path: string, options?: RequestInit) => new Promise<T>((resolve, reject) => {
    calls.push({ path, signal: options!.signal as AbortSignal, resolve: (value) => resolve(value as T), reject });
  });
  const owner = createProjectsReadOwner(transport);
  const dispose = owner.activate();
  return { owner, calls, dispose };
}

const user = { sub: "fixture-user", email: "operator@example.test", role: "operator" };

describe("projects read request ownership", () => {
  it("keeps the newest list and auth response and does not clear a newer refresh spinner", async () => {
    const { owner, calls, dispose } = harness();
    const first = owner.load();
    const second = owner.load();
    await first;
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(owner.getSnapshot().refreshing).toBe(true);
    calls[2]!.resolve([fixture("new")]); calls[3]!.resolve(user);
    await second;
    calls[0]!.resolve([fixture("old")]); calls[1]!.resolve({ ...user, role: "viewer" });
    await Promise.resolve();
    expect(owner.getSnapshot().projects.data?.map((project) => project.id)).toEqual(["new"]);
    expect(owner.getSnapshot().user.data?.role).toBe("operator");
    expect(owner.getSnapshot().refreshing).toBe(false);
    dispose();
  });

  it("publishes list success independently of auth failure and retains stale data on a failed refresh", async () => {
    const { owner, calls, dispose } = harness();
    const first = owner.load(false);
    calls[0]!.resolve([fixture("a")]); calls[1]!.reject(new Error("auth unavailable"));
    await first;
    expect(owner.getSnapshot().projects.data?.[0]?.id).toBe("a");
    expect(owner.getSnapshot().user.error).toBe("auth unavailable");
    const refresh = owner.load(false);
    calls[2]!.reject(new Error("list unavailable")); calls[3]!.resolve(user);
    await refresh;
    expect(owner.getSnapshot().projects).toMatchObject({ pending: false, error: "list unavailable", data: [{ id: "a" }] });
    expect(owner.getSnapshot().user.error).toBe("");
    dispose();
  });

  it("distinguishes never loaded, failed and successfully empty lists", async () => {
    const { owner, calls, dispose } = harness();
    expect(owner.getSnapshot().projects.data).toBeUndefined();
    const failed = owner.load(false);
    calls[0]!.reject(new Error("offline")); calls[1]!.resolve(user); await failed;
    expect(owner.getSnapshot().projects.data).toBeUndefined();
    const empty = owner.load(false);
    calls[2]!.resolve([]); calls[3]!.resolve(user); await empty;
    expect(owner.getSnapshot().projects).toEqual({ data: [], pending: false, error: "" });
    dispose();
  });

  it("switches A to B without allowing A to clear B loading or show its error", async () => {
    const { owner, calls, dispose } = harness();
    const a = owner.toggleProjectDetail("a");
    const b = owner.toggleProjectDetail("b");
    await a;
    calls[0]!.reject(new Error("late A failure")); await Promise.resolve();
    expect(owner.getSnapshot().expandedProjectId).toBe("b");
    expect(owner.getSnapshot().details.b).toEqual({ pending: true, error: "" });
    calls[1]!.resolve(fixture("b")); await b;
    expect(owner.getSnapshot().details.b?.data?.id).toBe("b");
    expect(owner.getSnapshot().details.a?.error).toBe("");
    dispose();
  });

  it("fences same-project reads, rejects mismatched identity, and retains the last good detail", async () => {
    const { owner, calls, dispose } = harness();
    const first = owner.loadProjectDetail("a");
    const second = owner.loadProjectDetail("a");
    calls[1]!.resolve(fixture("a", "2026-09-02T00:00:00.000Z")); await second;
    calls[0]!.resolve(fixture("a")); await first;
    expect(owner.getSnapshot().details.a?.data?.updatedAt).toBe("2026-09-02T00:00:00.000Z");
    const wrong = owner.loadProjectDetail("a"); calls[2]!.resolve(fixture("b")); await wrong;
    expect(owner.getSnapshot().details.a?.data?.id).toBe("a");
    expect(owner.getSnapshot().details.a?.error).toContain("другому проекту");
    dispose();
  });

  it("supports setup-cleanup-setup and ignores unmounted requests even when transport ignores abort", async () => {
    const { owner, calls, dispose } = harness();
    const old = owner.loadProjectDetail("a");
    const live = owner.captureLifetime();
    dispose(); await old;
    expect(live()).toBe(false);
    const cleanup = owner.activate();
    const next = owner.loadProjectDetail("a");
    calls[0]!.resolve(fixture("a", "old")); await Promise.resolve();
    expect(owner.getSnapshot().details.a?.pending).toBe(true);
    calls[1]!.resolve(fixture("a", "new")); await next;
    const listener = vi.fn(); const unsubscribe = owner.subscribe(listener);
    cleanup(); unsubscribe(); listener.mockClear();
    await owner.loadProjectDetail("b");
    expect(calls).toHaveLength(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it("pins the draft independently of history refreshes and refuses implicit editor replacement", async () => {
    const { owner, calls, dispose } = harness();
    const open = owner.openDraft("a"); calls[0]!.resolve(fixture("a", "original")); await open;
    const source = owner.getSnapshot().draft.data;
    const history = owner.loadProjectDetail("a"); calls[1]!.resolve(fixture("a", "newer")); await history;
    await owner.openDraft("a"); await owner.openDraft("b");
    expect(owner.getSnapshot().draft.data).toBe(source);
    expect(owner.getSnapshot().editingProjectId).toBe("a");
    expect(calls).toHaveLength(2);
    owner.closeDraft();
    const b = owner.openDraft("b"); owner.closeDraft(); await b;
    calls[2]!.resolve(fixture("b")); await Promise.resolve();
    expect(owner.getSnapshot().editingProjectId).toBeNull();
    expect(owner.getSnapshot().draft.data).toBeUndefined();
    dispose();
  });

  it("does not resurrect invalidated detail or closed qualification requests", async () => {
    const { owner, calls, dispose } = harness();
    const detail = owner.loadProjectDetail("a"); owner.invalidateProject("a"); await detail;
    calls[0]!.resolve(fixture("a")); await Promise.resolve();
    expect(owner.getSnapshot().details.a).toBeUndefined();
    const preview = owner.loadQualificationPreview("a"); owner.closePreview(); await preview;
    calls[1]!.resolve({ projectId: "a" }); await Promise.resolve();
    expect(owner.getSnapshot().previewProjectId).toBeNull();
    expect(owner.getSnapshot().previews.a?.data).toBeUndefined();
    dispose();
  });

  it("keeps subscriptions, snapshot readers and request callbacks stable across publications", async () => {
    const { owner, calls, dispose } = harness();
    const stable = [owner.subscribe, owner.getSnapshot, owner.load, owner.loadProjectDetail, owner.openDraft];
    const initial = owner.getSnapshot();
    expect(owner.getSnapshot()).toBe(initial);
    const load = owner.loadProjectDetail("a"); calls[0]!.resolve(fixture("a")); await load;
    expect(owner.getSnapshot()).not.toBe(initial);
    expect([owner.subscribe, owner.getSnapshot, owner.load, owner.loadProjectDetail, owner.openDraft]).toEqual(stable);
    dispose();
  });
});

describe("projects polling lifetime", () => {
  it("keeps the five-second visible cadence, skips overlap and stops on cleanup", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    let visible = false;
    const refresh = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const stop = startProjectPolling(refresh, () => visible);
    try {
      await vi.advanceTimersByTimeAsync(5000); expect(refresh).not.toHaveBeenCalled();
      visible = true;
      await vi.advanceTimersByTimeAsync(4999); expect(refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1); expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15000); expect(refresh).toHaveBeenCalledTimes(1);
      resolve(); await Promise.resolve();
      await vi.advanceTimersByTimeAsync(5000); expect(refresh).toHaveBeenCalledTimes(2);
      stop(); resolve(); await Promise.resolve();
      await vi.advanceTimersByTimeAsync(15000); expect(refresh).toHaveBeenCalledTimes(2);
    } finally { stop(); vi.useRealTimers(); }
  });
});
