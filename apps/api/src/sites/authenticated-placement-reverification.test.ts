import { describe, expect, it } from "vitest";
import {
  AUTHENTICATED_PLACEMENT_REVERIFICATION_DOMAINS,
  parseAuthenticatedPlacementReverificationArgs
} from "./authenticated-placement-reverification";

describe("authenticated placement re-verification", () => {
  it("is dry-run by default and keeps the production allowlist bounded", () => {
    expect(parseAuthenticatedPlacementReverificationArgs([])).toEqual({
      apply: false,
      domains: [...AUTHENTICATED_PLACEMENT_REVERIFICATION_DOMAINS]
    });
    expect(AUTHENTICATED_PLACEMENT_REVERIFICATION_DOMAINS).toHaveLength(14);
  });

  it("canonicalizes, deduplicates and rejects unrelated domains", () => {
    expect(parseAuthenticatedPlacementReverificationArgs([
      "--domains=WWW.Startup-Fixture-A.Example,startup-fixture-a.example,pad-fixture-a.example"
    ])).toEqual({
      apply: false,
      domains: ["startup-fixture-a.example", "pad-fixture-a.example"]
    });
    expect(() => parseAuthenticatedPlacementReverificationArgs(["--domains=unrelated.example"]))
      .toThrow(/not allowlisted/);
  });

  it("requires a second explicit confirmation before applying fresh evidence", () => {
    expect(() => parseAuthenticatedPlacementReverificationArgs(["--apply"], "false"))
      .toThrow(/REVERIFY_CONFIRM=true/);
    expect(parseAuthenticatedPlacementReverificationArgs(["--apply", "--domains=startup-fixture-a.example"], "true"))
      .toEqual({ apply: true, domains: ["startup-fixture-a.example"] });
  });
});
