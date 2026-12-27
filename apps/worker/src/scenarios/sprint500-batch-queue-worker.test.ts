import { describe, expect, it } from "vitest";
import { assertSprint500BatchKindSupported } from "./sprint500-batch-queue-worker";

describe("Sprint500 retired mutation kinds", () => {
  it.each(["scan", "placement_scan", "placement_conveyor"] as const)(
    "does not gate the non-legacy-mutation %s kind",
    (kind) => {
      expect(() => assertSprint500BatchKindSupported(kind)).not.toThrow();
    }
  );

  it.each(["registration", "placement"] as const)(
    "rejects the retired %s kind",
    (kind) => {
      expect(() => assertSprint500BatchKindSupported(kind)).toThrow(`SPRINT500_MUTATION_KIND_RETIRED:${kind}`);
    }
  );
});
