import { describe, expect, it, vi } from "vitest";
import { PlacementsService } from "./placements.service";

describe("PlacementsService", () => {
  it("delegates product results and compatibility parity to the canonical read model", async () => {
    const reads = {
      list: vi.fn(async () => [{ id: "canonical:evidence-1" }]),
      parity: vi.fn(async () => ({ matched: 1 })),
    };
    const service = new PlacementsService(reads as never);

    await expect(service.list("project-1", true)).resolves.toEqual([{ id: "canonical:evidence-1" }]);
    await expect(service.parity("project-1")).resolves.toEqual({ matched: 1 });
    expect(reads.list).toHaveBeenCalledWith("project-1");
    expect(reads.parity).toHaveBeenCalledWith("project-1");
  });
});
