import { describe, expect, it, vi } from "vitest";
import { AuthRedisService } from "./auth-redis.service";

describe("AuthRedisService", () => {
  it("uses atomic Redis scripts for shared failure accounting and authoritative TTL", async () => {
    const client = {
      defineCommand: vi.fn(),
      runCommand: vi.fn()
        .mockResolvedValueOnce(30_000)
        .mockResolvedValueOnce(30_000)
    };
    const service = new AuthRedisService({ fulfillmentWorkQueue: { client: Promise.resolve(client) } } as never);

    await expect(service.recordLoginFailure("failure-key", "blocked-key", 5, 60_000, 30_000)).resolves.toBe(30_000);
    await expect(service.blockedTtl("blocked-key")).resolves.toBe(30_000);

    expect(client.runCommand).toHaveBeenNthCalledWith(1, "veriflowRecordLoginFailureV1", [
      "failure-key",
      "blocked-key",
      "5",
      "60000",
      "30000"
    ]);
    expect(client.runCommand).toHaveBeenNthCalledWith(2, "veriflowReadTtlV1", ["blocked-key"]);
    expect(client.defineCommand).toHaveBeenCalledWith("veriflowRecordLoginFailureV1", expect.objectContaining({ numberOfKeys: 2 }));
    expect(client.defineCommand).toHaveBeenCalledWith("veriflowReadTtlV1", expect.objectContaining({ numberOfKeys: 1, readOnly: true }));
  });
});
