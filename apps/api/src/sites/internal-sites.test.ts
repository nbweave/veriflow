import { describe, expect, it } from "vitest";
import { isInternalHarnessSite } from "./internal-sites";

describe("internal site filters", () => {
  it("detects MVP2 harness sites only from structured URL/domain identity", () => {
    expect(
      isInternalHarnessSite({
        domain: "mvp2-02.harness.example.test",
        url: "http://mvp2-02.harness.example.test/mvp2-harness/mvp2-02"
      })
    ).toBe(true);
    expect(isInternalHarnessSite({ domain: "external.example", url: "https://external.example", notes: "Owned MVP2 harness site." })).toBe(false);
  });

  it("detects the VPS smoke-test placeholder", () => {
    expect(isInternalHarnessSite({ domain: "demo-vps-smoke.local", url: "https://demo-vps-smoke.local" })).toBe(true);
    expect(isInternalHarnessSite({
      domain: "harness.example.test",
      url: "https://harness.example.test/dashboard"
    })).toBe(true);
  });

  it("keeps normal external sites eligible", () => {
    expect(isInternalHarnessSite({ domain: "checklist-fixture-a.example", url: "https://checklist-fixture-a.example/" })).toBe(false);
  });
});
