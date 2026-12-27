import { describe, expect, it, vi } from "vitest";
import { retryTransactionConflict } from "./platform-transaction-retry";

describe("rolled-back transaction recovery", () => {
  it("retries P2034 and returns the successful transaction result", async () => {
    const run = vi.fn().mockRejectedValueOnce({ code: "P2034" }).mockResolvedValue("committed");
    expect(await retryTransactionConflict(run)).toBe("committed");
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("does not retry an ambiguous connection loss", async () => {
    const error = Object.assign(new Error("connection lost"), { code: "P1017" });
    const run = vi.fn().mockRejectedValue(error);
    await expect(retryTransactionConflict(run)).rejects.toBe(error);
    expect(run).toHaveBeenCalledOnce();
  });
  it("bounds repeated serialization conflicts", async () => {
    const error = { code: "P2034" };
    const run = vi.fn().mockRejectedValue(error);
    await expect(retryTransactionConflict(run)).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
