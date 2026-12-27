import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { describe, expect, it } from "vitest";
import { JobsController } from "./jobs.controller";

describe("JobsController mutation ingress", () => {
  it("keeps stale recovery but exposes no manual historical-job retry route", () => {
    const prototype = JobsController.prototype as unknown as Record<string, object>;
    const routes = Object.getOwnPropertyNames(prototype)
      .filter((name) => name !== "constructor")
      .filter((name) => Reflect.getMetadata(METHOD_METADATA, prototype[name]!) !== undefined)
      .map((name) => Reflect.getMetadata(PATH_METADATA, prototype[name]!) as string);

    expect(routes).toContain("recover-stale");
    expect(routes).not.toContain(":id/retry");
  });
});
