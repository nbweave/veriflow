import { validateScenarioSchema } from "./site-scenario-schema";
import { internalScenarioMode } from "./internal-scenario-binding";

export interface ScenarioPromotionBatchScenario {
  status: string;
  schema: unknown;
  lastSmokeStatus?: string | null;
}

export interface ScenarioPromotionBatchSite {
  status: string;
  publicLinkClass?: string | null;
  scenarios: ScenarioPromotionBatchScenario[];
}

export type ScenarioPromotionBatchSkipReason = "scenario_missing" | "unsupported_schema" | "internal_only_scenario" | `scenario_status_${string}` | "smoke_not_passed" | "public_evidence_missing" | "already_active";

export function getScenarioPromotionBatchSkipReason(site: ScenarioPromotionBatchSite): ScenarioPromotionBatchSkipReason | null {
  const scenario = site.scenarios[0];
  if (!scenario) return "scenario_missing";
  if (!["candidate", "manual_review", "active"].includes(scenario.status)) return `scenario_status_${scenario.status}`;
  if (internalScenarioMode(scenario.schema)) return "internal_only_scenario";
  if (validateScenarioSchema(scenario.schema).length > 0) return "unsupported_schema";
  if (scenario.lastSmokeStatus !== "succeeded") return "smoke_not_passed";
  if (!["strict_dofollow", "public_nofollow", "non_indexable"].includes(site.publicLinkClass ?? "")) return "public_evidence_missing";
  if (["active", "placement_only"].includes(site.status) && scenario.status === "active") return "already_active";
  return null;
}
