import { EmailStatus, UserRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ROLES_KEY } from "../common/roles.decorator";
import { EmailsController } from "./emails.controller";

describe("EmailsController management authorization", () => {
  it("allows viewer/operator/admin reads and keeps status/notes mutation admin-only", () => {
    expect(Reflect.getMetadata(ROLES_KEY, EmailsController.prototype.list)).toEqual([
      UserRole.admin,
      UserRole.operator,
      UserRole.viewer
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, EmailsController.prototype.update)).toEqual([UserRole.admin]);
  });

  it("forwards only actor id to updates", async () => {
    const update = vi.fn(async () => ({ id: "email-1" }));
    const controller = new EmailsController({ update } as never);
    const actor = { sub: "admin-1", email: "CANARY_ADMIN_EMAIL@example.com", role: UserRole.admin };

    await controller.update("email-1", { status: EmailStatus.disabled }, actor);

    expect(update).toHaveBeenCalledWith("email-1", { status: EmailStatus.disabled }, "admin-1");
    expect(JSON.stringify(update.mock.calls)).not.toContain(actor.email);
  });
});
