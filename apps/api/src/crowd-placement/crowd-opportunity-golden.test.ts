import { CrowdOpportunityAction } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { decideOpportunity, type OpportunityDecisionInput } from "./crowd-placement-policy";

interface GoldenCase {
  id: string;
  language: "ru" | "en";
  engine: "discourse" | "phpbb" | "xenforo";
  input: OpportunityDecisionInput;
  expected: CrowdOpportunityAction;
}

const base: OpportunityDecisionInput = {
  requestedAction: CrowdOpportunityAction.reply_existing,
  contextType: "thread",
  engineSupported: true,
  formAvailable: true,
  isLocked: false,
  relevanceScore: 0.9,
  termsPolicyObserved: true,
  exactActionPermissionPresent: true
};

const GOLDEN_SPLIT: GoldenCase[] = [
  { id: "ru-discourse-reply", language: "ru", engine: "discourse", input: base, expected: CrowdOpportunityAction.reply_existing },
  { id: "en-phpbb-reply", language: "en", engine: "phpbb", input: { ...base, relevanceScore: 0.82 }, expected: CrowdOpportunityAction.reply_existing },
  { id: "ru-xf-topic", language: "ru", engine: "xenforo", input: { ...base, requestedAction: CrowdOpportunityAction.create_topic, contextType: "category", relevantThreadFound: false }, expected: CrowdOpportunityAction.create_topic },
  { id: "en-discourse-topic", language: "en", engine: "discourse", input: { ...base, requestedAction: CrowdOpportunityAction.create_topic, contextType: "category", relevantThreadFound: false }, expected: CrowdOpportunityAction.create_topic },
  { id: "permission-missing", language: "ru", engine: "discourse", input: { ...base, exactActionPermissionPresent: false }, expected: CrowdOpportunityAction.manual_review },
  { id: "target-duplicate", language: "en", engine: "phpbb", input: { ...base, targetUrlAlreadyPresent: true }, expected: CrowdOpportunityAction.manual_review },
  { id: "captcha", language: "ru", engine: "xenforo", input: { ...base, captchaDetected: true }, expected: CrowdOpportunityAction.manual_review },
  { id: "locked", language: "en", engine: "discourse", input: { ...base, isLocked: true }, expected: CrowdOpportunityAction.manual_review },
  { id: "unsupported-engine", language: "en", engine: "phpbb", input: { ...base, engineSupported: false }, expected: CrowdOpportunityAction.manual_review },
  { id: "relevant-thread-blocks-topic", language: "ru", engine: "discourse", input: { ...base, requestedAction: CrowdOpportunityAction.create_topic, contextType: "category", relevantThreadFound: true }, expected: CrowdOpportunityAction.manual_review },
  { id: "site-breaker", language: "en", engine: "xenforo", input: { ...base, siteCircuitOpen: true }, expected: CrowdOpportunityAction.manual_review },
  { id: "project-rate", language: "ru", engine: "phpbb", input: { ...base, projectRateLimitExhausted: true }, expected: CrowdOpportunityAction.manual_review }
];

describe("independent Crowd MVP-A golden split", () => {
  it("has zero hard-gate false allows and exceeds recommendation precision/coverage thresholds", () => {
    const evaluated = GOLDEN_SPLIT.map((item) => ({ item, decision: decideOpportunity(item.input) }));
    const falseAllows = evaluated.filter(({ item, decision }) => (
      item.expected === CrowdOpportunityAction.manual_review && decision.eligible
    ));
    const eligibleExpected = evaluated.filter(({ item }) => (
      item.expected === CrowdOpportunityAction.reply_existing || item.expected === CrowdOpportunityAction.create_topic
    ));
    const eligiblePredicted = evaluated.filter(({ decision }) => decision.eligible);
    const correctEligible = evaluated.filter(({ item, decision }) => decision.eligible && decision.action === item.expected);
    const precision = correctEligible.length / Math.max(1, eligiblePredicted.length);
    const coverage = correctEligible.length / Math.max(1, eligibleExpected.length);

    expect(new Set(GOLDEN_SPLIT.map((item) => item.language))).toEqual(new Set(["ru", "en"]));
    expect(new Set(GOLDEN_SPLIT.map((item) => item.engine))).toEqual(new Set(["discourse", "phpbb", "xenforo"]));
    expect(falseAllows, falseAllows.map(({ item }) => item.id).join(", ")).toHaveLength(0);
    expect(precision).toBeGreaterThanOrEqual(0.9);
    expect(coverage).toBeGreaterThanOrEqual(0.6);
  });
});
