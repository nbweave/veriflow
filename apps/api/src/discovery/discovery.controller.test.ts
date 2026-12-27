import { describe, expect, it, vi } from "vitest";
import { DiscoveryController } from "./discovery.controller";

describe("DiscoveryController", () => {
  const user = { sub: "user-1", email: "operator@example.com", role: "operator" } as const;

  it("queues long-running discovery work and writes an operator audit event", async () => {
    const discovery = { startRun: vi.fn() };
    const queue = { enqueueRun: vi.fn().mockResolvedValue({ id: "run-1", status: "queued" }) };
    const audit = { write: vi.fn().mockResolvedValue(undefined) };
    const controller = new DiscoveryController(discovery as never, queue as never, audit as never);

    const result = await controller.startRun("run-1", user);

    expect(result).toEqual({ id: "run-1", status: "queued" });
    expect(queue.enqueueRun).toHaveBeenCalledWith("run-1");
    expect(discovery.startRun).not.toHaveBeenCalled();
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        action: "discovery.run.queue",
        entityId: "run-1",
        metadata: { action: "run" }
      })
    );
  });

  it("creates a real draft by default without touching the queue", async () => {
    const discovery = {
      createRun: vi.fn().mockResolvedValue({
        id: "run-1",
        status: "draft",
        capabilities: { canStart: true }
      })
    };
    const queue = { enqueueRun: vi.fn() };
    const audit = { write: vi.fn().mockResolvedValue(undefined) };
    const controller = new DiscoveryController(discovery as never, queue as never, audit as never);

    const result = await controller.createRun({ topics: ["crm"], targetUrl: "https://target.example" }, user);

    expect(result).toMatchObject({ id: "run-1", status: "draft" });
    expect(queue.enqueueRun).not.toHaveBeenCalled();
  });

  it("supports create-and-start while returning queued only after enqueue succeeds", async () => {
    const discovery = {
      createRun: vi.fn().mockResolvedValue({ id: "run-1", status: "draft" })
    };
    const queue = {
      enqueueRun: vi.fn().mockResolvedValue({
        id: "run-1",
        status: "queued",
        queue: { enqueued: true, jobId: "discovery-run-1" }
      })
    };
    const audit = { write: vi.fn().mockResolvedValue(undefined) };
    const controller = new DiscoveryController(discovery as never, queue as never, audit as never);

    const result = await controller.createRun({
      topics: ["crm"],
      targetUrl: "https://target.example",
      startImmediately: true
    }, user);

    expect(result).toMatchObject({ status: "queued", queue: { enqueued: true } });
    expect(queue.enqueueRun).toHaveBeenCalledWith("run-1");
  });

  it("returns the preserved draft and a clear queue error when immediate enqueue fails", async () => {
    const draft = {
      id: "run-1",
      status: "draft",
      capabilities: { canStart: true }
    };
    const discovery = {
      createRun: vi.fn().mockResolvedValue(draft),
      getRun: vi.fn().mockResolvedValue(draft)
    };
    const queue = { enqueueRun: vi.fn().mockRejectedValue(new Error("Discovery queue is unavailable; the run was not queued")) };
    const audit = { write: vi.fn().mockResolvedValue(undefined) };
    const controller = new DiscoveryController(discovery as never, queue as never, audit as never);

    const result = await controller.createRun({
      topics: ["crm"],
      targetUrl: "https://target.example",
      startImmediately: true
    }, user);

    expect(result).toMatchObject({
      id: "run-1",
      status: "draft",
      queue: { enqueued: false, action: "run", error: expect.stringContaining("not queued") }
    });
  });

  it("clones and queues a terminal run through the repeat endpoint", async () => {
    const discovery = {
      repeatRun: vi.fn().mockResolvedValue({ id: "run-2", status: "draft" })
    };
    const queue = {
      enqueueRun: vi.fn().mockResolvedValue({ id: "run-2", status: "queued", queue: { enqueued: true } })
    };
    const audit = { write: vi.fn().mockResolvedValue(undefined) };
    const controller = new DiscoveryController(discovery as never, queue as never, audit as never);

    const result = await controller.repeatRun("run-1", user);

    expect(discovery.repeatRun).toHaveBeenCalledWith("run-1", "user-1");
    expect(queue.enqueueRun).toHaveBeenCalledWith("run-2");
    expect(result).toMatchObject({ id: "run-2", status: "queued" });
  });
});
