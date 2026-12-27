import { ProjectStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ensureSprint500ProjectTx, SPRINT500_PROJECT_NUMBER, SPRINT500_TARGET_URL } from "./sprint500-project";

describe("Sprint500 system project", () => {
  it("serializes first creation and acquires the lifecycle lock before returning", async () => {
    const calls: string[] = [];
    const created = {
      id: "project-new",
      targetUrl: SPRINT500_TARGET_URL,
      status: ProjectStatus.running,
    };
    const tx = {
      $executeRaw: vi.fn(async () => {
        calls.push(calls.length === 0 ? "lock-number" : "lock-project");
        return 1;
      }),
      project: {
        findUnique: vi.fn(async () => {
          calls.push("find-project");
          return null;
        }),
        create: vi.fn(async () => {
          calls.push("create-project");
          return created;
        }),
      },
    };

    await expect(ensureSprint500ProjectTx(tx as never)).resolves.toEqual(created);
    expect(calls).toEqual(["lock-number", "find-project", "create-project", "lock-project"]);
    expect(tx.project.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        number: SPRINT500_PROJECT_NUMBER,
        targetUrl: SPRINT500_TARGET_URL,
        status: ProjectStatus.running,
      }),
    }));
  });

  it("preserves an existing stopped project instead of rewriting it", async () => {
    const existing = {
      id: "project-stopped",
      targetUrl: SPRINT500_TARGET_URL,
      status: ProjectStatus.stopped,
    };
    let read = 0;
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: {
        findUnique: vi.fn(async () => {
          read += 1;
          return read === 1 ? { id: existing.id } : existing;
        }),
        create: vi.fn(),
        update: vi.fn(),
      },
    };

    await expect(ensureSprint500ProjectTx(tx as never)).resolves.toEqual(existing);
    expect(tx.project.create).not.toHaveBeenCalled();
    expect(tx.project.update).not.toHaveBeenCalled();
  });
});
