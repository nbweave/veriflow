import { createHash } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import { normalizeDomainBatchInput } from "./project-domain-batch";
import { stableSerialize } from "../platform/platform-domain";

export const OPEN_POOL_STATUSES = ["RUNNING", "PAUSED", "NEEDS_INPUT"];
export type PlacementPoolInput = {
  targetLinkId: string;
  successGoal: number;
  maxDomains: number;
  batchSize: number;
  maximumUsd: number;
  researchBudgetUsd: number;
  executionBudgetUsd: number;
  maxCaptchaSolves: number;
  deadlineHours: number;
  preferredDomains: string[];
};
export type PoolCandidate = { siteId: string; domain: string };
export type ExaminedDomain = PoolCandidate & { reason: string };
export type PlacementPoolConfig = PlacementPoolInput & { definitionHash: string };

export function poolHash(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
export function placementDefinitionHash(project: {
  targetUrl: string; requiredLinks: number; maxBudgetUsd: unknown; placementPolicy: string; placementWorkflow: string;
  targetLinks: unknown[]; stopLists: unknown[];
}) {
  return poolHash({ targetUrl: project.targetUrl, requiredLinks: project.requiredLinks, maxBudgetUsd: String(project.maxBudgetUsd),
    placementPolicy: project.placementPolicy, placementWorkflow: project.placementWorkflow,
    targetLinks: project.targetLinks, stopLists: project.stopLists });
}

export function normalizePlacementPoolInput(raw: unknown): PlacementPoolInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BadRequestException("POOL_INVALID_INPUT");
  const value = raw as Record<string, unknown>;
  const keys = ["targetLinkId", "successGoal", "maxDomains", "batchSize", "maximumUsd", "researchBudgetUsd", "executionBudgetUsd", "maxCaptchaSolves", "deadlineHours", "preferredDomains"];
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new BadRequestException("POOL_UNKNOWN_FIELD");
  const integer = (key: string, fallback: number, max: number) => {
    const result = value[key] ?? fallback;
    if (typeof result !== "number" || !Number.isInteger(result) || result < 1 || result > max) throw new BadRequestException(`POOL_INVALID_${key}`);
    return result;
  };
  const maximumUsd = value.maximumUsd;
  if (typeof maximumUsd !== "number" || !Number.isFinite(maximumUsd) || maximumUsd < .01 || maximumUsd > 100 || Math.abs(maximumUsd * 100 - Math.round(maximumUsd * 100)) > 1e-7) throw new BadRequestException("POOL_INVALID_BUDGET");
  const rawDomains = value.preferredDomains ?? [];
  if (!Array.isArray(rawDomains) || rawDomains.length > 30) throw new BadRequestException("POOL_INVALID_PREFERRED_DOMAINS");
  const normalized = normalizeDomainBatchInput({
    entries: (rawDomains.length ? rawDomains : ["validation.example"]).map((domain) => ({ domain, targetLinkId: value.targetLinkId })),
    researchBudgetUsd: value.researchBudgetUsd, executionBudgetUsd: value.executionBudgetUsd, maxCaptchaSolves: value.maxCaptchaSolves,
  });
  return { targetLinkId: normalized.entries[0]!.targetLinkId, successGoal: integer("successGoal", 20, 5000),
    maxDomains: integer("maxDomains", 200, 5000), batchSize: integer("batchSize", 3, 5), maximumUsd,
    researchBudgetUsd: normalized.researchBudgetUsd, executionBudgetUsd: normalized.executionBudgetUsd,
    maxCaptchaSolves: normalized.maxCaptchaSolves, deadlineHours: integer("deadlineHours", 24, 168),
    preferredDomains: rawDomains.length ? normalized.entries.map((entry) => entry.domain) : [] };
}

export function poolRemainingSlots(config: PlacementPoolInput, successCount: number, allocatedUsd: number) {
  return Math.max(0, Math.min(config.batchSize, config.successGoal - successCount,
    Math.floor((config.maximumUsd - allocatedUsd + 1e-7) / config.executionBudgetUsd)));
}
