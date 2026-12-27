import { UserRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ROLES_KEY } from "../common/roles.decorator";
import { SettingsController } from "./settings.controller";

describe("SettingsController user-management authorization", () => {
  it("allows every authenticated role to read settings and users", () => {
    const readRoles = [UserRole.admin, UserRole.operator, UserRole.viewer];
    expect(Reflect.getMetadata(ROLES_KEY, SettingsController.prototype.get)).toEqual(readRoles);
    expect(Reflect.getMetadata(ROLES_KEY, SettingsController.prototype.users)).toEqual(readRoles);
    expect(Reflect.getMetadata(ROLES_KEY, SettingsController.prototype.checkIntegrations)).toEqual(readRoles);
  });

  it("keeps user mutations admin-only and forwards only the actor id", async () => {
    const createUser = vi.fn(async () => ({ id: "user-2" }));
    const updateUser = vi.fn(async () => ({ id: "user-2" }));
    const controller = new SettingsController({ createUser, updateUser } as never, {} as never);
    const actor = { sub: "admin-1", email: "CANARY_ADMIN_EMAIL@example.com", role: UserRole.admin };

    expect(Reflect.getMetadata(ROLES_KEY, SettingsController.prototype.createUser)).toEqual([UserRole.admin]);
    expect(Reflect.getMetadata(ROLES_KEY, SettingsController.prototype.updateUser)).toEqual([UserRole.admin]);
    await controller.createUser({ email: "viewer@example.com", password: "long-enough-password" }, actor);
    await controller.updateUser("user-2", { isActive: false }, actor);
    expect(createUser).toHaveBeenCalledWith(expect.any(Object), "admin-1");
    expect(updateUser).toHaveBeenCalledWith("user-2", { isActive: false }, "admin-1");
    expect(JSON.stringify([createUser.mock.calls, updateUser.mock.calls])).not.toContain(actor.email);
  });
});
