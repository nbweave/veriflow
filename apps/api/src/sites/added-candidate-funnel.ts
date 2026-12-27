import { canonicalEngineId } from "./engine-adapter-registry";
import { readFreshLearningPreflight, type LearningPreflightStatus } from "./learning-candidate-preflight";
import { buildRegistrationProbeSchema, buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";
import { deriveScenarioFingerprint } from "./scenario-recipe-learner";
import { deriveSiteCandidateRoute } from "./site-candidate-scan";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import {
  hasExactRegistrationCaptchaSolver,
  isExactLocalDeterministicRegistrationCaptcha
} from "./local-deterministic-registration-captcha";

export type AddedCandidateRegistrationReadiness =
  | "ready_without_captcha"
  | "captcha_capable"
  | "adapter_incomplete"
  | "terminal_or_no_fit"
  | "missing_site_or_scenario";

export type AddedCandidateFreshPreflight = LearningPreflightStatus | "not_fresh";

export interface AddedCandidateFunnelCandidate {
  id: string;
  domain: string;
  url: string;
  analysis: unknown;
  draftSchema: unknown;
  discoveryCandidates?: Array<{ engine: string | null }>;
  site: { status: string; requiresCaptcha: boolean } | null;
  scenario: { status: string; schema: unknown } | null;
}

export interface AddedCandidateFunnelEntry {
  id: string;
  domain: string;
  engine: string;
  freshPreflight: AddedCandidateFreshPreflight;
  recordedPreflight: string | null;
  registrationReadiness: AddedCandidateRegistrationReadiness;
  registrationAdapter: string | null;
  family: string;
  queueStage: "read_only_preflight" | "registration_probe" | "registration_probe_with_captcha" | "adapter_repair" | "repair_linkage" | "do_not_queue";
  reasons: string[];
}

export interface AddedCandidateFunnelFamily {
  family: string;
  engine: string;
  count: number;
  domains: string[];
  candidateIds: string[];
}

export interface AddedCandidateFunnelReport {
  counts: {
    addedCandidates: number;
    freshPreflightCandidates: number;
    reusableFamilies: number;
  };
  matrix: Array<{
    engine: string;
    freshPreflight: AddedCandidateFreshPreflight;
    registrationReadiness: AddedCandidateRegistrationReadiness;
    count: number;
  }>;
  queues: Record<AddedCandidateRegistrationReadiness, AddedCandidateFunnelEntry[]>;
  topReusableFamilies: AddedCandidateFunnelFamily[];
}

/**
 * Read-only triage for the imported `added` pool.  It intentionally derives
 * queue labels from stored evidence only; it neither refreshes preflight data
 * nor creates registration jobs or invokes CAPTCHA providers.
 */
export function summarizeAddedCandidateFunnel(
  candidates: AddedCandidateFunnelCandidate[],
  now = new Date()
): AddedCandidateFunnelReport {
  const entries = candidates.map((candidate) => classifyAddedCandidateFunnelCandidate(candidate, now));
  const matrix = new Map<string, {
    engine: string;
    freshPreflight: AddedCandidateFreshPreflight;
    registrationReadiness: AddedCandidateRegistrationReadiness;
    count: number;
  }>();
  const queues: Record<AddedCandidateRegistrationReadiness, AddedCandidateFunnelEntry[]> = {
    ready_without_captcha: [],
    captcha_capable: [],
    adapter_incomplete: [],
    terminal_or_no_fit: [],
    missing_site_or_scenario: []
  };

  for (const entry of entries) {
    const key = `${entry.engine}\u0000${entry.freshPreflight}\u0000${entry.registrationReadiness}`;
    const current = matrix.get(key);
    if (current) current.count += 1;
    else matrix.set(key, {
      engine: entry.engine,
      freshPreflight: entry.freshPreflight,
      registrationReadiness: entry.registrationReadiness,
      count: 1
    });
    queues[entry.registrationReadiness].push(entry);
  }

  const reusableFamilies = reusableFamiliesFrom(entries);
  for (const queue of Object.values(queues)) queue.sort(byDomainThenId);

  return {
    counts: {
      addedCandidates: entries.length,
      freshPreflightCandidates: entries.filter((entry) => entry.freshPreflight !== "not_fresh").length,
      reusableFamilies: reusableFamilies.length
    },
    matrix: [...matrix.values()].sort((left, right) =>
      right.count - left.count ||
      left.engine.localeCompare(right.engine) ||
      left.freshPreflight.localeCompare(right.freshPreflight) ||
      left.registrationReadiness.localeCompare(right.registrationReadiness)
    ),
    queues,
    topReusableFamilies: reusableFamilies.slice(0, 25)
  };
}

export function classifyAddedCandidateFunnelCandidate(
  candidate: AddedCandidateFunnelCandidate,
  now = new Date()
): AddedCandidateFunnelEntry {
  const analysis = record(candidate.analysis);
  const fresh = readFreshLearningPreflight(candidate.analysis, now);
  const recordedPreflight = stringValue(record(analysis?.learningPreflight)?.status);
  const freshPreflight = fresh?.status ?? "not_fresh";
  const engine = candidateEngine(candidate);
  const registrationAdapter = registrationAdapterFrom(candidate.analysis, candidate.scenario?.schema ?? candidate.draftSchema);
  const family = candidateFamily(candidate, registrationAdapter);

  if (!candidate.site || !candidate.scenario) {
    const missing = [!candidate.site ? "site" : null, !candidate.scenario ? "scenario" : null]
      .filter((value): value is string => Boolean(value));
    return entry(candidate, {
      engine,
      freshPreflight,
      recordedPreflight,
      registrationReadiness: "missing_site_or_scenario",
      registrationAdapter,
      family,
      queueStage: "repair_linkage",
      reasons: missing.map((value) => `missing_${value}`)
    });
  }

  const requiresCaptcha = registrationProbeRequiresCaptcha({
    analysis: candidate.analysis,
    site: { requiresCaptcha: candidate.site.requiresCaptcha }
  });
  const schema = safeRegistrationSchema(candidate.analysis, candidate.scenario.schema ?? candidate.draftSchema);
  const localDeterministicCaptcha = isExactLocalDeterministicRegistrationCaptcha(schema);
  const captchaDeferredByPreflight = fresh?.status === "terminal_blocked" &&
    fresh.reason === "CAPTCHA deferred by deterministic non-CAPTCHA policy" &&
    (requiresCaptcha || localDeterministicCaptcha);
  const exactLocalTerminalPreflight = fresh?.status === "terminal_blocked" && localDeterministicCaptcha;
  const route = deriveSiteCandidateRoute(candidate.analysis);
  if (
    route.route === "blocked_policy" ||
    (fresh && ["terminal_blocked", "auth_wall", "cooldown"].includes(fresh.status) && !captchaDeferredByPreflight && !exactLocalTerminalPreflight)
  ) {
    return entry(candidate, {
      engine,
      freshPreflight,
      recordedPreflight,
      registrationReadiness: "terminal_or_no_fit",
      registrationAdapter,
      family,
      queueStage: "do_not_queue",
      reasons: uniqueStrings([
        ...(fresh ? [`fresh_preflight:${fresh.status}`, fresh.reason] : []),
        ...(route.route === "blocked_policy" ? route.reasons : [])
      ])
    });
  }

  const previousProbeStatus = stringValue(record(analysis?.registrationProbe)?.status);
  const passwordOptional = isPasswordOptionalAdapter(registrationAdapter);
  const gateWithoutCaptcha = getSiteCandidateRegistrationGate(candidate.analysis, { allowCaptcha: false, passwordOptional });
  const gateWithCaptcha = getSiteCandidateRegistrationGate(candidate.analysis, { allowCaptcha: true, passwordOptional });

  if (!schema || previousProbeStatus) {
    return entry(candidate, {
      engine,
      freshPreflight,
      recordedPreflight,
      registrationReadiness: "adapter_incomplete",
      registrationAdapter,
      family,
      queueStage: "adapter_repair",
      reasons: uniqueStrings([
        ...(schema ? [] : ["registration_adapter_missing"]),
        ...(previousProbeStatus ? [`registration_probe_already_recorded:${previousProbeStatus}`] : []),
        ...(fresh?.status === "individual_scenario_required" ? ["fresh_preflight:individual_scenario_required"] : [])
      ])
    });
  }

  if (localDeterministicCaptcha) {
    return entry(candidate, {
      engine,
      freshPreflight,
      recordedPreflight,
      registrationReadiness: "ready_without_captcha",
      registrationAdapter,
      family,
      queueStage: fresh ? "registration_probe" : "read_only_preflight",
      reasons: exactLocalTerminalPreflight ? ["fresh_preflight:terminal_local_contract"] : []
    });
  }

  if (requiresCaptcha) {
    const captchaReasons = uniqueStrings([
      ...gateWithCaptcha.reasons,
      ...(hasExactRegistrationCaptchaSolver(schema) ? [] : ["registration_stage:captcha_solver_missing"])
    ]);
    if (captchaReasons.length === 0) {
      return entry(candidate, {
        engine,
        freshPreflight,
        recordedPreflight,
        registrationReadiness: "captcha_capable",
        registrationAdapter,
        family,
        queueStage: fresh ? "registration_probe_with_captcha" : "read_only_preflight",
        reasons: captchaDeferredByPreflight ? ["fresh_preflight:captcha_deferred"] : []
      });
    }
    return entry(candidate, {
      engine,
      freshPreflight,
      recordedPreflight,
      registrationReadiness: "adapter_incomplete",
      registrationAdapter,
      family,
      queueStage: "adapter_repair",
      reasons: captchaReasons
    });
  }

  if (gateWithoutCaptcha.canQueue) {
    return entry(candidate, {
      engine,
      freshPreflight,
      recordedPreflight,
      registrationReadiness: "ready_without_captcha",
      registrationAdapter,
      family,
      queueStage: fresh ? "registration_probe" : "read_only_preflight",
      reasons: []
    });
  }

  return entry(candidate, {
    engine,
    freshPreflight,
    recordedPreflight,
    registrationReadiness: "adapter_incomplete",
    registrationAdapter,
    family,
    queueStage: "adapter_repair",
    reasons: gateWithoutCaptcha.reasons
  });
}

function reusableFamiliesFrom(entries: AddedCandidateFunnelEntry[]): AddedCandidateFunnelFamily[] {
  const families = new Map<string, AddedCandidateFunnelEntry[]>();
  for (const entry of entries) {
    if (entry.family.startsWith("generic@")) continue;
    const members = families.get(entry.family) ?? [];
    members.push(entry);
    families.set(entry.family, members);
  }
  return [...families.entries()]
    .map(([family, members]) => ({
      family,
      engine: members[0]!.engine,
      count: new Set(members.map((member) => member.domain)).size,
      domains: uniqueStrings(members.map((member) => member.domain)),
      candidateIds: members.map((member) => member.id).sort()
    }))
    .filter((family) => family.count >= 2)
    .sort((left, right) => right.count - left.count || left.family.localeCompare(right.family));
}

function entry(
  candidate: AddedCandidateFunnelCandidate,
  value: Omit<AddedCandidateFunnelEntry, "id" | "domain">
): AddedCandidateFunnelEntry {
  return { id: candidate.id, domain: candidate.domain, ...value };
}

function candidateEngine(candidate: AddedCandidateFunnelCandidate) {
  const analysis = record(candidate.analysis);
  const registrationMap = record(analysis?.registrationMap);
  const admission = record(analysis?.admission);
  const discovered = candidate.discoveryCandidates?.map((item) => item.engine).find((value) => Boolean(value)) ?? null;
  return canonicalEngineId(discovered) ??
    canonicalEngineId(stringValue(admission?.engine)) ??
    canonicalEngineId(stringValue(analysis?.engine)) ??
    canonicalEngineId(stringValue(analysis?.family)) ??
    canonicalEngineId(stringValue(registrationMap?.engine)) ??
    "unknown";
}

function candidateFamily(candidate: AddedCandidateFunnelCandidate, registrationAdapter: string | null) {
  const analysis = record(candidate.analysis);
  const admission = record(analysis?.admission);
  const persisted = stringValue(admission?.fingerprint);
  if (persisted) return persisted;
  const schema = candidate.scenario?.schema ?? candidate.draftSchema;
  try {
    return deriveScenarioFingerprint({
      siteUrl: candidate.url,
      exampleUrls: [],
      analysis: analysis ?? undefined,
      scenarioSchema: schema
    });
  } catch {
    return registrationAdapter ? `adapter:${registrationAdapter}` : "generic@unknown";
  }
}

function registrationAdapterFrom(analysisInput: unknown, scenarioSchema: unknown) {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const admission = record(analysis?.admission);
  const scenario = record(scenarioSchema);
  return stringValue(registrationProbe?.registrationAdapter) ??
    stringValue(admission?.registrationAdapter) ??
    stringValue(scenario?.registrationAdapter) ??
    stringValue(safeRegistrationSchema(analysisInput, scenarioSchema)?.registrationAdapter);
}

function safeRegistrationSchema(analysis: unknown, scenarioSchema: unknown) {
  try {
    return buildRegistrationProbeSchemaFromAnalysis(analysis) ?? buildRegistrationProbeSchema(scenarioSchema);
  } catch {
    return null;
  }
}

function isPasswordOptionalAdapter(adapter: string | null) {
  return [
    "catalogportala_email_activation_mapping_v1",
    "catalogportala_account_setup_v2",
    "catalogportala_exact_login_resume_v3",
    "punbbforuma_punbb_activation_mapping_v1"
  ].includes(adapter ?? "");
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter((value) => Boolean(value?.trim())))].sort();
}

function byDomainThenId(left: AddedCandidateFunnelEntry, right: AddedCandidateFunnelEntry) {
  return left.domain.localeCompare(right.domain) || left.id.localeCompare(right.id);
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
