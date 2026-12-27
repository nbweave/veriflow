import { describe, expect, it } from "vitest";
import { CrowdPlacementModule } from "../crowd-placement/crowd-placement.module";
import { WorkerModule } from "./worker.module";

describe("WorkerModule Crowd wiring", () => {
  it("does not import the retired Crowd worker callback runtime", () => {
    const imports = Reflect.getMetadata("imports", WorkerModule) as unknown[] | undefined;
    expect(imports).not.toContain(CrowdPlacementModule);
  });
});
