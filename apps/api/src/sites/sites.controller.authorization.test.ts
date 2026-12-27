import { UserRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ROLES_KEY } from "../common/roles.decorator";
import { SitesController } from "./sites.controller";

describe("SitesController authorized onboarding boundary", () => {
  it("is admin-only and forwards the authenticated user id", async () => {
    const intake = vi.fn().mockResolvedValue({ mode: "dry-run" });
    const controller = new SitesController({} as never, {} as never, {} as never, { intake } as never, {} as never, {} as never, {} as never, {} as never);
    const body = { schemaVersion: 1, source: "test", entries: [] };

    expect(Reflect.getMetadata(ROLES_KEY, SitesController.prototype.intakeAuthorizedSites)).toEqual([UserRole.admin]);
    await expect(controller.intakeAuthorizedSites(body, {
      sub: "admin-1",
      email: "admin@example.com",
      role: UserRole.admin
    })).resolves.toEqual({ mode: "dry-run" });
    expect(intake).toHaveBeenCalledWith(body, "admin-1");
  });

  it("keeps CMS probe and canary mutations admin-only", () => {
    expect(Reflect.getMetadata(ROLES_KEY, SitesController.prototype.probeCmsCredentialBatch)).toEqual([UserRole.admin]);
    expect(Reflect.getMetadata(ROLES_KEY, SitesController.prototype.probeCmsCredential)).toEqual([UserRole.admin]);
    expect(Reflect.getMetadata(ROLES_KEY, SitesController.prototype.queueCmsCanary)).toEqual([UserRole.admin]);
    expect(Reflect.getMetadata(ROLES_KEY, SitesController.prototype.createCmsCanaryRun)).toEqual([UserRole.admin]);
  });

  it("forwards the authenticated user id for registration confirmation and retry", async () => {
    const confirmSitePreparationRegistration = vi.fn().mockResolvedValue({ status: "queued" });
    const retrySitePreparationRegistration = vi.fn().mockResolvedValue({ status: "queued" });
    const controller = new SitesController({
      confirmSitePreparationRegistration,
      retrySitePreparationRegistration
    } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const user = {
      sub: "operator-1",
      email: "operator@example.com",
      role: UserRole.operator
    };
    const body = {
      registrationWriteConfirmed: true,
      termsAccepted: true,
      termsReference: "https://site.example/terms"
    };

    await controller.confirmSitePreparationRegistration("site-1", body, "idem-confirm", user);
    await controller.retrySitePreparationRegistration("site-1", body, "idem-retry", user);

    expect(confirmSitePreparationRegistration).toHaveBeenCalledWith("site-1", body, "idem-confirm", "operator-1");
    expect(retrySitePreparationRegistration).toHaveBeenCalledWith("site-1", body, "idem-retry", "operator-1");
  });
});
