import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { describe, expect, it } from "vitest";
import { SitesController } from "./sites.controller";

describe("SitesController Sprint500 ingress", () => {
  it("exposes read-only scans but no legacy registration or placement mutation route", () => {
    const routes = controllerRoutes(SitesController);

    expect(routes).toContain("sprint500/scan-batch");
    expect(routes).toContain("sprint500/placement-scan-batch");
    expect(routes).not.toContain("sprint500/registration-batch");
    expect(routes).not.toContain("sprint500/placement-batch");
  });
});

function controllerRoutes(controller: Function) {
  const prototype = controller.prototype as Record<string, object>;
  return Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== "constructor")
    .filter((name) => Reflect.getMetadata(METHOD_METADATA, prototype[name]!) !== undefined)
    .map((name) => Reflect.getMetadata(PATH_METADATA, prototype[name]!) as string);
}
