import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { RequestMethod } from "@nestjs/common";
import { MODULE_METADATA } from "@nestjs/common/constants";
import { describe, expect, it } from "vitest";
import { SiteChecksController } from "./site-checks.controller";
import { SiteChecksModule } from "./site-checks.module";
import { SiteChecksService } from "./site-checks.service";

describe("SiteChecks legacy placement cutover", () => {
  it("keeps history and repair routes without a legacy placement ingress", () => {
    const prototype = SiteChecksController.prototype as unknown as Record<string, unknown>;
    const routes = Object.getOwnPropertyNames(prototype)
      .map((name) => prototype[name])
      .filter((handler): handler is (...args: unknown[]) => unknown => typeof handler === "function")
      .map((handler) => ({ path: Reflect.getMetadata(PATH_METADATA, handler), method: Reflect.getMetadata(METHOD_METADATA, handler) }));

    expect(routes).not.toContainEqual({ path: "queue-due", method: RequestMethod.POST });
    expect(routes).not.toContainEqual({ path: ":siteId/run", method: RequestMethod.POST });
    expect(routes).toContainEqual({ path: "/", method: RequestMethod.GET });
    expect(routes).toContainEqual({ path: ":checkRunId/repair/approve", method: RequestMethod.POST });
  });

  it("does not export the legacy job-writing service to other modules", () => {
    const exports = Reflect.getMetadata(MODULE_METADATA.EXPORTS, SiteChecksModule) as unknown[] | undefined;
    expect(exports ?? []).not.toContain(SiteChecksService);
  });
});
