import { describe, expect, it } from "vitest";
import {
  discoveryEnqueueNotice,
  discoveryRunActions,
  discoveryRunAhrefsLimit,
  isDiscoveryCandidateTransferred,
  parseDiscoveryTab,
  resolveDiscoveryRunId
} from "./discovery-view-model";

describe("Discovery view model", () => {
  it("keeps candidates as the default tab", () => {
    expect(parseDiscoveryTab(null)).toBe("candidates");
    expect(parseDiscoveryTab("unknown")).toBe("candidates");
    expect(parseDiscoveryTab("exclusions")).toBe("exclusions");
  });

  it("prefers a valid URL run, then storage, then the newest run", () => {
    const runs = [{ id: "new", status: "completed" }, { id: "active", status: "running" }, { id: "old", status: "completed" }];
    expect(resolveDiscoveryRunId(runs, "old", "new")).toBe("old");
    expect(resolveDiscoveryRunId(runs, "missing", "old")).toBe("old");
    expect(resolveDiscoveryRunId(runs, null, "missing")).toBe("active");
    expect(resolveDiscoveryRunId([], "old", "new")).toBeNull();
  });

  it("derives status-aware actions when the API has no capabilities", () => {
    expect(discoveryRunActions({ id: "draft", status: "draft" })).toMatchObject({ start: true, repeat: false, cancel: false });
    expect(discoveryRunActions({ id: "running", status: "running" })).toMatchObject({ start: false, cancel: true, ahrefs: false });
    expect(discoveryRunActions({ id: "done", status: "completed" }, [{ status: "pending_ahrefs" }])).toMatchObject({ repeat: true, retry: true, ahrefs: true, export: true });
    expect(discoveryRunActions({ id: "empty", status: "completed" })).toMatchObject({ export: false });
  });

  it("treats server capabilities as authoritative", () => {
    expect(discoveryRunActions({
      id: "run",
      status: "completed",
      capabilities: { canRepeat: false, ahrefsEligibleCount: 0, exportableCount: 0 }
    }, [{ status: "pending_ahrefs" }])).toMatchObject({ repeat: false, ahrefs: false, export: false });
  });

  it("keeps Ahrefs disabled by default and reads a selected run limit", () => {
    expect(discoveryRunAhrefsLimit({})).toBe(0);
    expect(discoveryRunAhrefsLimit({ limits: { ahrefsLimit: 25 } })).toBe(25);
    expect(discoveryRunAhrefsLimit({ limits: { ahrefsLimit: 25 }, capabilities: { ahrefsLimit: 10 } })).toBe(10);
  });

  it("does not report queue failure as a successful start", () => {
    expect(discoveryEnqueueNotice({
      name: "SaaS draft",
      queue: { enqueued: false, error: "Redis unavailable" }
    }, "create")).toBe("Черновик «SaaS draft» сохранён, но не поставлен в очередь: Redis unavailable");
    expect(discoveryEnqueueNotice({ queue: { enqueued: false } }, "repeat")).toContain("Повтор сохранён как черновик");
  });

  it("reports candidate transfer only for an accepted intake response", () => {
    expect(isDiscoveryCandidateTransferred("intake_created")).toBe(true);
    expect(isDiscoveryCandidateTransferred("accepted")).toBe(true);
    expect(isDiscoveryCandidateTransferred("technical_rejected")).toBe(false);
    expect(isDiscoveryCandidateTransferred("manual_review")).toBe(false);
  });
});
