import { describe, expect, it } from "vitest";
import { selectedItemsById, toggleSelectedId, toggleVisibleSelection } from "./site-selection";

describe("site selection", () => {
  it("keeps selections that are temporarily hidden by search", () => {
    const selected = toggleVisibleSelection(["site-a"], ["site-b"], false);

    expect(selected).toEqual(["site-a", "site-b"]);
    expect(selectedItemsById(
      [{ id: "site-a", domain: "a.example" }, { id: "site-b", domain: "b.example" }],
      selected
    )).toHaveLength(2);
  });

  it("clears only currently visible selections", () => {
    expect(toggleVisibleSelection(["site-a", "site-b"], ["site-b"], true)).toEqual(["site-a"]);
  });

  it("toggles one site without affecting accumulated selections", () => {
    expect(toggleSelectedId(["site-a"], "site-b")).toEqual(["site-a", "site-b"]);
    expect(toggleSelectedId(["site-a", "site-b"], "site-b")).toEqual(["site-a"]);
  });
});
