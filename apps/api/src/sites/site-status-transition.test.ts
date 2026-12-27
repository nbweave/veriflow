import { BadRequestException } from "@nestjs/common";
import { describe, expect, it } from "vitest";
import { assertOperatorSiteMutationTarget, assertOperatorSiteStatusTransition, assertUsableSiteActivation } from "./sites.service";

describe("operator site status transitions", () => {
  it("prevents manual creation of placement-only evidence", () => {
    expect(() => assertOperatorSiteStatusTransition("manual_review", "placement_only")).toThrow(BadRequestException);
  });

  it("allows a legacy placement-only row to become active after usable verification", () => {
    expect(() => assertOperatorSiteStatusTransition("placement_only", "active")).not.toThrow();
  });

  it("allows placement-only sites to be disabled", () => {
    expect(() => assertOperatorSiteStatusTransition("placement_only", "candidate")).not.toThrow();
  });

  it("allows operators to mark a site as broken", () => {
    expect(() => assertOperatorSiteStatusTransition("candidate", "broken")).not.toThrow();
    expect(() => assertOperatorSiteStatusTransition("manual_review", "broken")).not.toThrow();
    expect(() => assertOperatorSiteStatusTransition("active", "broken")).not.toThrow();
  });

  it("prevents marking internal harness sites as non-working", () => {
    expect(() =>
      assertOperatorSiteMutationTarget(
        { domain: "fixture.harness.example.test", url: "https://fixture.harness.example.test/register" },
        "broken"
      )
    ).toThrow(BadRequestException);
  });

  it("accepts every publicly verified link class and rejects unverified evidence", () => {
    expect(() => assertUsableSiteActivation("public_nofollow")).not.toThrow();
    expect(() => assertUsableSiteActivation("non_indexable")).not.toThrow();
    expect(() => assertUsableSiteActivation("strict_dofollow")).not.toThrow();
    expect(() => assertUsableSiteActivation(null)).toThrow(BadRequestException);
  });
});
