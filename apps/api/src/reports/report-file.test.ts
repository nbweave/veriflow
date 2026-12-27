import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reserveReportPath } from "./report-file";

const io = vi.hoisted(() => ({ open: vi.fn(), close: vi.fn(), unlink: vi.fn() }));
vi.mock("node:fs/promises", () => ({ open: io.open, unlink: io.unlink }));

beforeEach(() => {
  vi.resetAllMocks();
  io.open.mockResolvedValue({ close: io.close });
  io.close.mockResolvedValue(undefined);
  io.unlink.mockResolvedValue(undefined);
});

describe("report reservation ownership", () => {
  it("closes a successful exclusive reservation without deleting it", async () => {
    const path = join("reports", "project-P-1.xlsx");
    await expect(reserveReportPath("reports", "project-P-1")).resolves.toBe(path);
    expect(io.open).toHaveBeenCalledExactlyOnceWith(path, "wx");
    expect(io.close).toHaveBeenCalledOnce();
    expect(io.unlink).not.toHaveBeenCalled();
  });

  it.each(["EIO", "EEXIST"])("cleans up a close failure (%s) without retrying the reservation", async (code) => {
    const failure = Object.assign(new Error("Synthetic close failure"), { code });
    io.close.mockRejectedValueOnce(failure);
    await expect(reserveReportPath("reports", "project-P-1")).rejects.toBe(failure);
    expect(io.open).toHaveBeenCalledOnce();
    expect(io.close).toHaveBeenCalledOnce();
    expect(io.unlink).toHaveBeenCalledExactlyOnceWith(join("reports", "project-P-1.xlsx"));
  });

  it("preserves the close exception when cleanup also fails", async () => {
    const failure = Object.assign(new Error("Synthetic close failure"), { code: "EIO" });
    io.close.mockRejectedValueOnce(failure);
    io.unlink.mockRejectedValueOnce(Object.assign(new Error("Synthetic cleanup failure"), { code: "EACCES" }));
    await expect(reserveReportPath("reports", "project-P-1")).rejects.toBe(failure);
    expect(io.unlink).toHaveBeenCalledOnce();
  });

  it("never unlinks colliding pre-existing paths when the new handle fails to close", async () => {
    const collision = Object.assign(new Error("Synthetic collision"), { code: "EEXIST" });
    const failure = Object.assign(new Error("Synthetic close failure"), { code: "EIO" });
    io.open.mockRejectedValueOnce(collision).mockRejectedValueOnce(collision);
    io.close.mockRejectedValueOnce(failure);
    await expect(reserveReportPath("reports", "project-P-1")).rejects.toBe(failure);
    expect(io.open.mock.calls).toEqual([
      [join("reports", "project-P-1.xlsx"), "wx"],
      [join("reports", "project-P-1-1.xlsx"), "wx"],
      [join("reports", "project-P-1-2.xlsx"), "wx"],
    ]);
    expect(io.unlink).toHaveBeenCalledExactlyOnceWith(join("reports", "project-P-1-2.xlsx"));
  });

  it("propagates an open failure without claiming ownership or deleting anything", async () => {
    const failure = Object.assign(new Error("Synthetic open failure"), { code: "EACCES" });
    io.open.mockRejectedValueOnce(failure);
    await expect(reserveReportPath("reports", "project-P-1")).rejects.toBe(failure);
    expect(io.open).toHaveBeenCalledOnce();
    expect(io.close).not.toHaveBeenCalled();
    expect(io.unlink).not.toHaveBeenCalled();
  });
});
