import { describe, expect, it } from "vitest";
import {
  buildScenarioFamilyPlans,
  enforceScenarioFamilyLimits,
  findFamilyPreflightBlocks,
  getScenarioFamilyPauseReason,
  isReusableFamilyFingerprint,
  readScenarioFamilyConfig,
  selectScenarioFamilyPlan
} from "./scenario-family-conveyor";

function candidate(id: string, domain: string, analysis: unknown = { platform: "buddypress", email: true, password: true }) {
  return {
    id,
    domain,
    url: `https://${domain}/register`,
    analysis,
    examples: [`https://${domain}/members/example`],
    placementType: "profile",
    score: 90
  };
}

describe("scenario family conveyor", () => {
  it("expands only a pattern verified on three distinct domains", () => {
    const candidates = [candidate("a", "one.example"), candidate("b", "two.example")];
    const fingerprint = "buddypress:profile:email_password";
    const plans = buildScenarioFamilyPlans(candidates, [{
      id: "pattern-1",
      fingerprint,
      placementType: "profile",
      status: "active",
      successCount: 3,
      successfulDomains: ["first.example", "second.example", "third.example"]
    }]);

    expect(plans).toMatchObject([{ fingerprint, mode: "verified_expansion", maxBatchSize: 25, maxConcurrency: 6, patternId: "pattern-1" }]);
  });

  it("uses a single-file canary for a new reusable platform family", () => {
    const plans = buildScenarioFamilyPlans([candidate("a", "one.example"), candidate("b", "two.example")], []);

    expect(plans).toMatchObject([{ fingerprint: "buddypress:profile:email_password", mode: "canary", maxBatchSize: 3, maxConcurrency: 1 }]);
    expect(() => enforceScenarioFamilyLimits(plans[0], { batchSize: 4, maxConcurrency: 1 })).toThrow("at most 3");
    expect(() => enforceScenarioFamilyLimits(plans[0], { batchSize: 2, maxConcurrency: 2 })).toThrow("concurrency 1");
  });

  it("does not auto-select a generic site for a cross-domain wave", () => {
    const plans = buildScenarioFamilyPlans([candidate("a", "one.example", {}), candidate("b", "two.example", {})], []);

    expect(plans.every((plan) => plan.mode === "individual")).toBe(true);
    expect(selectScenarioFamilyPlan(plans)).toBeNull();
    expect(selectScenarioFamilyPlan(plans, "generic@one.example:profile:unknown_flow")).toMatchObject({ mode: "individual", maxBatchSize: 1 });
  });

  it("keeps workbook instructions site-specific until a structural family is independently verified", () => {
    const first = candidate("a", "one.example", { placementRecipe: { fingerprint: "workbook_instruction:profile" } });
    const second = candidate("b", "two.example", { placementRecipe: { fingerprint: "workbook_instruction:profile" } });
    const plans = buildScenarioFamilyPlans([first, second], []);

    expect(isReusableFamilyFingerprint("workbook_instruction:profile")).toBe(false);
    expect(plans.every((plan) => plan.mode === "individual")).toBe(true);
    expect(findFamilyPreflightBlocks([
      { fingerprint: "workbook_instruction:profile", domain: "one.example", status: "terminal_blocked", reason: "No actionable registration or placement path" },
      { fingerprint: "workbook_instruction:profile", domain: "two.example", status: "terminal_blocked", reason: "No actionable registration or placement path" }
    ])).toEqual([]);
  });

  it("reads only a complete persisted family guard", () => {
    expect(readScenarioFamilyConfig({ family: { fingerprint: "phpbb:profile:email_password", placementType: "profile", mode: "canary" } })).toEqual({
      fingerprint: "phpbb:profile:email_password",
      placementType: "profile",
      mode: "canary"
    });
    expect(readScenarioFamilyConfig({ family: { fingerprint: "phpbb", mode: "canary" } })).toBeNull();
  });

  it("pauses a canary on its first meaningful failure and expansion on a repeated failure", () => {
    const canary = { fingerprint: "phpbb:profile:email_password", placementType: "profile", mode: "canary" as const };
    expect(getScenarioFamilyPauseReason(canary, [{ domain: "one.example", status: "failed", reason: "Target link is absent" }])).toBe("family_canary_failed:public_link_missing");

    const expansion = { ...canary, mode: "verified_expansion" as const };
    expect(getScenarioFamilyPauseReason(expansion, [
      { domain: "one.example", status: "failed", diagnosticClass: "profile_page_not_found" },
      { domain: "two.example", status: "terminal_blocked", diagnosticClass: "profile_page_not_found" }
    ])).toBe("family_repeat_failure:profile_page_not_found");
  });

  it("quarantines a stale reusable family after the same terminal preflight on two domains", () => {
    expect(findFamilyPreflightBlocks([
      { fingerprint: "read_blog_family:content:email_password", domain: "first.example", status: "terminal_blocked", reason: "No actionable registration or placement path" },
      { fingerprint: "read_blog_family:content:email_password", domain: "second.example", status: "terminal_blocked", reason: "No actionable registration or placement path" },
      { fingerprint: "generic@third.example:content:email_password", domain: "third.example", status: "terminal_blocked", reason: "No actionable registration or placement path" }
    ])).toEqual([{
      fingerprint: "read_blog_family:content:email_password",
      reasonCode: "no_actionable_path",
      domains: ["first.example", "second.example"]
    }]);
  });
});
