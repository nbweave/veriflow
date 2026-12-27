import { describe, expect, it } from "vitest";
import {
  deriveCandidateAutoQueueBlockReasons,
  hasDomainLevelAutoQueueBlockReason,
  isNetworkPreflightFailure,
  isProfilePlacementDiscoveryFailure,
  isPublicPlacementVisibilityFailure,
  isVisibleTargetMissingFailure,
  normalizePublicPlacementVisibilityFailureReason,
  PUBLIC_PLACEMENT_VISIBILITY_FAILURE_REASON
} from "./site-candidate-auto-queue-blockers";

describe("site candidate auto queue blockers", () => {
  it("recognizes the canonical public placement visibility failure", () => {
    expect(isPublicPlacementVisibilityFailure(PUBLIC_PLACEMENT_VISIBILITY_FAILURE_REASON)).toBe(true);
  });

  it("recognizes legacy Playwright content assertions as public placement visibility failures", () => {
    const message = "Expected page content to contain https://veriflow.example/target-page";

    expect(isPublicPlacementVisibilityFailure(message)).toBe(true);
    expect(normalizePublicPlacementVisibilityFailureReason(message)).toBe(
      `${PUBLIC_PLACEMENT_VISIBILITY_FAILURE_REASON}; ${message}`
    );
  });

  it("does not mark unrelated placement failures as public visibility failures", () => {
    expect(isPublicPlacementVisibilityFailure("Could not discover profile placement fields after registration")).toBe(false);
  });

  it("keeps unresolved profile placement discovery out of automatic candidate waves", () => {
    expect(isProfilePlacementDiscoveryFailure("Could not discover profile placement fields after registration")).toBe(true);
    expect(
      deriveCandidateAutoQueueBlockReasons({
        reason: "Could not discover profile placement fields after registration"
      })
    ).toEqual(["auto_queue_block:profile_fields_unresolved"]);
  });

  it("keeps network preflight failures out of automatic candidate waves", () => {
    expect(isNetworkPreflightFailure("Candidate registration map is not smoke-ready: network_preflight:dns_unresolved:example.com")).toBe(true);
    expect(
      deriveCandidateAutoQueueBlockReasons({
        reason: "Candidate registration map is not smoke-ready: network_preflight:dns_unresolved:example.com"
      })
    ).toEqual(["auto_queue_block:network_preflight"]);
  });

  it("reports public visibility failures as automatic queue blockers", () => {
    expect(
      deriveCandidateAutoQueueBlockReasons({
        reason: "Expected page content to contain https://veriflow.example/target-page"
      })
    ).toEqual(["auto_queue_block:public_url_not_immediate"]);
  });

  it("keeps placement-instruction misses and hard timeouts out of automatic candidate waves", () => {
    expect(deriveCandidateAutoQueueBlockReasons({ reason: "Could not follow placement instructions" })).toEqual([
      "auto_queue_block:placement_instructions_unresolved"
    ]);
    expect(deriveCandidateAutoQueueBlockReasons({ reason: "Job exceeded hard timeout after 180 seconds plus 15000ms grace" })).toEqual([
      "auto_queue_block:hard_timeout"
    ]);
  });

  it("keeps captcha and runtime navigation failures out of automatic candidate waves", () => {
    expect(deriveCandidateAutoQueueBlockReasons({ reason: "CAPTCHA detected during no-LegacyTemplate workbook smoke" })).toEqual([
      "auto_queue_block:captcha_detected"
    ]);
    expect(deriveCandidateAutoQueueBlockReasons({ reason: "page.goto: net::ERR_CONNECTION_REFUSED at https://example.test/" })).toEqual([
      "auto_queue_block:runtime_navigation_failure"
    ]);
    expect(deriveCandidateAutoQueueBlockReasons({ reason: "page.goto: Timeout 30000ms exceeded." })).toEqual([
      "auto_queue_block:runtime_navigation_failure"
    ]);
  });

  it("recognizes missing fixed selectors as terminal domain-level queue blockers", () => {
    const candidate = { reason: "Visible target not found for fill: input[name='email']" };

    expect(isVisibleTargetMissingFailure(candidate.reason)).toBe(true);
    expect(deriveCandidateAutoQueueBlockReasons(candidate)).toEqual(["auto_queue_block:visible_target_missing"]);
    expect(hasDomainLevelAutoQueueBlockReason(candidate)).toBe(true);
  });

  it("does not make repairable placement discovery misses domain-level blockers", () => {
    expect(hasDomainLevelAutoQueueBlockReason({ reason: "Could not discover profile placement fields after registration" })).toBe(false);
    expect(hasDomainLevelAutoQueueBlockReason({ reason: "Could not follow placement instructions" })).toBe(false);
  });

  it("does not crash a registration wave when a legacy row stores a structured reason", () => {
    expect(deriveCandidateAutoQueueBlockReasons({ reason: { code: "legacy_error" } })).toEqual([]);
  });
});
