import { isSafeScenarioSchema } from "./site-scenario-schema";
import { getSiteCandidateTestGate } from "./site-candidate-test-gate";

export interface ScenarioSmokeBatchScenario {
  status?: string | null;
  schema: unknown;
  lastSmokeStatus?: string | null;
  intakeCandidates?: Array<{ analysis?: unknown | null }>;
}

export interface ScenarioSmokeBatchOptions {
  includePassed?: boolean;
  includeRunning?: boolean;
  includeFailed?: boolean;
  scenarioStatuses?: Iterable<string>;
}

export type ScenarioSmokeBatchSkipReason =
  | "scenario_missing"
  | "unsupported_schema"
  | "probe_only_scenario"
  | "mapping_only_scenario"
  | `scenario_status_${string}`
  | "smoke_already_passed"
  | "smoke_failed"
  | "smoke_queued"
  | "smoke_running"
  | "smoke_retrying"
  | "site_candidate_not_smoke_ready";

export type ScenarioSmokeStartBlockReason = "smoke_queued" | "smoke_running" | "smoke_retrying";

export function getScenarioSmokeBatchSkipReason(
  scenario: ScenarioSmokeBatchScenario | null | undefined,
  options: ScenarioSmokeBatchOptions = {}
): ScenarioSmokeBatchSkipReason | null {
  if (!scenario) return "scenario_missing";
  if (scenario.status && !allowedScenarioStatuses(options.scenarioStatuses).has(scenario.status)) return `scenario_status_${scenario.status}`;
  const schema = readSchemaFlags(scenario.schema);
  if (schema.probeOnly === true) return "probe_only_scenario";
  if (schema.mappingOnly === true) return "mapping_only_scenario";
  if (!isSafeScenarioSchema(scenario.schema)) return "unsupported_schema";
  if (!options.includePassed && scenario.lastSmokeStatus === "succeeded") return "smoke_already_passed";
  if (!options.includeFailed && scenario.lastSmokeStatus === "failed") return "smoke_failed";
  if (!options.includeRunning && scenario.lastSmokeStatus === "queued") return "smoke_queued";
  if (!options.includeRunning && scenario.lastSmokeStatus === "running") return "smoke_running";
  if (!options.includeRunning && scenario.lastSmokeStatus === "retrying") return "smoke_retrying";
  if (!isLinkedSiteCandidateSmokeReady(scenario)) return "site_candidate_not_smoke_ready";
  return null;
}

function readSchemaFlags(input: unknown): { probeOnly?: unknown; mappingOnly?: unknown } {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as { probeOnly?: unknown; mappingOnly?: unknown }) : {};
}

export function getScenarioSmokeStartBlockReason(scenario: Pick<ScenarioSmokeBatchScenario, "lastSmokeStatus">): ScenarioSmokeStartBlockReason | null {
  if (scenario.lastSmokeStatus === "queued") return "smoke_queued";
  if (scenario.lastSmokeStatus === "running") return "smoke_running";
  if (scenario.lastSmokeStatus === "retrying") return "smoke_retrying";
  return null;
}

function allowedScenarioStatuses(input: Iterable<string> | undefined) {
  return new Set(input ?? ["candidate", "manual_review", "active"]);
}

function isLinkedSiteCandidateSmokeReady(scenario: ScenarioSmokeBatchScenario) {
  const linkedCandidate = scenario.intakeCandidates?.[0];
  if (!linkedCandidate) return true;
  return getSiteCandidateTestGate(linkedCandidate.analysis).canQueue;
}
