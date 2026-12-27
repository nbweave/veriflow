import { describe, expect, it } from "vitest";
import { createOperationSlot } from "./operation-lifecycle";

describe("page operation lifecycle", () => {
  it("does not let a finishing refresh unlock a pending mutation", () => {
    const mutation = createOperationSlot();
    const refresh = createOperationSlot();
    const write = mutation.begin()!;
    const read = refresh.begin()!;
    read.finish();
    expect(mutation.isPending()).toBe(true);
    expect(write.current()).toBe(true);
    expect(mutation.begin()).toBeNull();
    write.finish();
    expect(mutation.isPending()).toBe(false);
  });
  it("releases on completion and admits an explicit retry, not a replay", () => {
    const slot = createOperationSlot();
    const first = slot.begin()!;
    expect(slot.begin()).toBeNull();
    first.finish();
    const retry = slot.begin()!;
    expect(retry.current()).toBe(true);
    first.finish();
    expect(slot.isPending()).toBe(true);
    retry.finish();
    expect(slot.isPending()).toBe(false);
  });
  it("invalidates late completion after unmount without cancelling the server action", () => {
    const slot = createOperationSlot();
    const old = slot.begin()!;
    slot.dispose();
    expect(old.current()).toBe(false);
    expect(slot.begin()).toBeNull();
    slot.activate();
    const current = slot.begin()!;
    old.finish();
    expect(current.current()).toBe(true);
    expect(slot.isPending()).toBe(true);
  });
});
