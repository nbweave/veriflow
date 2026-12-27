import { UserRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ROLES_KEY } from "../common/roles.decorator";
import { ProxiesController } from "./proxies.controller";

describe("ProxiesController pool authorization", () => {
  it("allows viewer/operator/admin reads and keeps pool mutations admin-only", () => {
    const readRoles = [UserRole.admin, UserRole.operator, UserRole.viewer];
    expect(Reflect.getMetadata(ROLES_KEY, ProxiesController.prototype.list)).toEqual(readRoles);
    expect(Reflect.getMetadata(ROLES_KEY, ProxiesController.prototype.listPools)).toEqual(readRoles);
    expect(Reflect.getMetadata(ROLES_KEY, ProxiesController.prototype.createPool)).toEqual([UserRole.admin]);
    expect(Reflect.getMetadata(ROLES_KEY, ProxiesController.prototype.updatePool)).toEqual([UserRole.admin]);
    expect(Reflect.getMetadata(ROLES_KEY, ProxiesController.prototype.deletePool)).toEqual([UserRole.admin]);
    expect(Reflect.getMetadata(ROLES_KEY, ProxiesController.prototype.assignPool)).toEqual([UserRole.admin]);
  });

  it("forwards only actor id to pool mutations", async () => {
    const createPool = vi.fn(async () => ({ id: "pool-1" }));
    const updatePool = vi.fn(async () => ({ id: "pool-1" }));
    const deletePool = vi.fn(async () => ({ id: "pool-1", deleted: true }));
    const assignPool = vi.fn(async () => ({ id: "endpoint-1" }));
    const controller = new ProxiesController({ createPool, updatePool, deletePool, assignPool } as never);
    const actor = { sub: "admin-1", email: "CANARY_ADMIN_EMAIL@example.com", role: UserRole.admin };

    await controller.createPool({ name: "pool" }, actor);
    await controller.updatePool("pool-1", { status: "disabled" }, actor);
    await controller.deletePool("pool-1", actor);
    await controller.assignPool("endpoint-1", { poolId: "pool-1" }, actor);

    expect(createPool).toHaveBeenCalledWith({ name: "pool" }, "admin-1");
    expect(updatePool).toHaveBeenCalledWith("pool-1", { status: "disabled" }, "admin-1");
    expect(deletePool).toHaveBeenCalledWith("pool-1", "admin-1");
    expect(assignPool).toHaveBeenCalledWith("endpoint-1", { poolId: "pool-1" }, "admin-1");
    expect(JSON.stringify([createPool.mock.calls, updatePool.mock.calls, deletePool.mock.calls, assignPool.mock.calls])).not.toContain(actor.email);
  });
});
