import {
  incompatibleCaptchaKindsForProvider,
  selectCaptchaProviderRoute,
  type CaptchaChallengeKind
} from "@veriflow/shared";
import type { CaptchaProviderId } from "../config/captcha-provider-health";
import {
  classifyAddedCandidateFunnelCandidate,
  type AddedCandidateFreshPreflight,
  type AddedCandidateFunnelCandidate,
  type AddedCandidateRegistrationReadiness
} from "./added-candidate-funnel";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { buildRegistrationProbeSchema, buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";
import {
  captchaRequirementsFromAnalysis,
  captchaRequirementsFromScenario
} from "./captcha-control-plane";

export type CaptchaCandidateType = CaptchaChallengeKind | "unknown";

export type CaptchaCandidateAdapterAvailability =
  | "specific_exact_adapter_available"
  | "generic_exact_adapter_available"
  | "adapter_missing";

export type CaptchaCandidatePreflightState =
  | "fresh_viable"
  | "fresh_captcha_deferred"
  | "fresh_not_queueable"
  | "not_fresh";

export type CaptchaCandidateQueueRoute =
  | "provider_ready"
  | "needs_fresh_preflight"
  | "needs_exact_adapter"
  | "needs_explicit_captcha_type"
  | "needs_compatible_provider"
  | "not_captcha_capable";

export interface CaptchaCandidateQueueCandidate extends AddedCandidateFunnelCandidate {}

export interface CaptchaCandidateQueueEntry {
  id: string;
  domain: string;
  engine: string;
  registrationReadiness: AddedCandidateRegistrationReadiness;
  registrationAdapter: string | null;
  adapterAvailability: CaptchaCandidateAdapterAvailability;
  captchaTypes: CaptchaCandidateType[];
  captchaTypeSource: "schema" | "analysis" | "unknown";
  freshPreflight: AddedCandidateFreshPreflight;
  preflightState: CaptchaCandidatePreflightState;
  route: CaptchaCandidateQueueRoute;
  providerEligibility: Record<CaptchaProviderId, boolean>;
  providerPlan: {
    primaryProvider: CaptchaProviderId | null;
    fallbackProvider: CaptchaProviderId | null;
  };
  reasons: string[];
}

export interface CaptchaCandidateQueueMatrixEntry {
  engine: string;
  adapterAvailability: CaptchaCandidateAdapterAvailability;
  captchaTypes: string;
  freshPreflight: AddedCandidateFreshPreflight;
  preflightState: CaptchaCandidatePreflightState;
  route: CaptchaCandidateQueueRoute;
  count: number;
  candidateIds: string[];
}

export interface CaptchaCandidateQueueReport {
  counts: {
    addedCandidates: number;
    captchaObservedCandidates: number;
    captchaCapableCandidates: number;
    readyForCapMonster: number;
    readyForCapGuru: number;
    readyForRuCaptcha: number;
  };
  matrix: CaptchaCandidateQueueMatrixEntry[];
  capMonsterCandidateIds: string[];
  capGuruCandidateIds: string[];
  ruCaptchaCandidateIds: string[];
  providerReady: CaptchaCandidateQueueEntry[];
  needsFreshPreflight: CaptchaCandidateQueueEntry[];
  needsExactAdapter: CaptchaCandidateQueueEntry[];
  needsExplicitCaptchaType: CaptchaCandidateQueueEntry[];
  needsCompatibleProvider: CaptchaCandidateQueueEntry[];
  notCaptchaCapable: CaptchaCandidateQueueEntry[];
}

/**
 * Produces an evidence-only queue plan for an explicit later CAPTCHA run.
 * It never checks provider balances, creates jobs, refreshes preflight
 * evidence, or changes candidate state.
 */
export function summarizeCaptchaCandidateQueue(
  candidates: CaptchaCandidateQueueCandidate[],
  now = new Date()
): CaptchaCandidateQueueReport {
  const entries = candidates
    .filter((candidate) => candidateRequiresCaptcha(candidate))
    .map((candidate) => classifyCaptchaCandidateQueueCandidate(candidate, now))
    .sort(byDomainThenId);

  const matrix = new Map<string, CaptchaCandidateQueueMatrixEntry>();
  for (const entry of entries) {
    const captchaTypes = entry.captchaTypes.join(",");
    const key = [
      entry.engine,
      entry.adapterAvailability,
      captchaTypes,
      entry.freshPreflight,
      entry.preflightState,
      entry.route
    ].join("\u0000");
    const current = matrix.get(key);
    if (current) current.candidateIds.push(entry.id);
    else matrix.set(key, {
      engine: entry.engine,
      adapterAvailability: entry.adapterAvailability,
      captchaTypes,
      freshPreflight: entry.freshPreflight,
      preflightState: entry.preflightState,
      route: entry.route,
      count: 0,
      candidateIds: [entry.id]
    });
  }

  const providerReady = entries.filter((entry) => entry.route === "provider_ready");
  const capMonsterCandidateIds = providerReady.filter((entry) => entry.providerEligibility.capmonster).map((entry) => entry.id);
  const capGuruCandidateIds = providerReady.filter((entry) => entry.providerEligibility.capguru).map((entry) => entry.id);
  const ruCaptchaCandidateIds = providerReady.filter((entry) => entry.providerEligibility.rucaptcha).map((entry) => entry.id);

  return {
    counts: {
      addedCandidates: candidates.length,
      captchaObservedCandidates: entries.length,
      captchaCapableCandidates: entries.filter((entry) => entry.registrationReadiness === "captcha_capable").length,
      readyForCapMonster: capMonsterCandidateIds.length,
      readyForCapGuru: capGuruCandidateIds.length,
      readyForRuCaptcha: ruCaptchaCandidateIds.length,
    },
    matrix: [...matrix.values()]
      .map((entry) => ({ ...entry, count: entry.candidateIds.length, candidateIds: entry.candidateIds.sort() }))
      .sort(byMatrixOrder),
    capMonsterCandidateIds,
    capGuruCandidateIds,
    ruCaptchaCandidateIds,
    providerReady,
    needsFreshPreflight: entries.filter((entry) => entry.route === "needs_fresh_preflight"),
    needsExactAdapter: entries.filter((entry) => entry.route === "needs_exact_adapter"),
    needsExplicitCaptchaType: entries.filter((entry) => entry.route === "needs_explicit_captcha_type"),
    needsCompatibleProvider: entries.filter((entry) => entry.route === "needs_compatible_provider"),
    notCaptchaCapable: entries.filter((entry) => entry.route === "not_captcha_capable")
  };
}

export function classifyCaptchaCandidateQueueCandidate(
  candidate: CaptchaCandidateQueueCandidate,
  now = new Date()
): CaptchaCandidateQueueEntry {
  const funnel = classifyAddedCandidateFunnelCandidate(candidate, now);
  const schema = safeRegistrationSchema(candidate.analysis, candidate.scenario?.schema ?? candidate.draftSchema);
  const schemaAdapter = stringValue(record(schema)?.registrationAdapter);
  const registrationAdapter = schemaAdapter ?? funnel.registrationAdapter;
  const adapterAvailability = adapterAvailabilityFor(schemaAdapter);
  const captcha = captchaTypesFor(schema, candidate.analysis);
  const explicitCaptchaTypes = captcha.types.filter((type): type is CaptchaChallengeKind => type !== "unknown");
  const compatibleProviderRoute = explicitCaptchaTypes.length === captcha.types.length
    ? selectCaptchaProviderRoute(explicitCaptchaTypes)
    : null;
  const preflight = preflightStateFor(candidate.analysis, now);
  const reasons = [...funnel.reasons];

  let route: CaptchaCandidateQueueRoute;
  if (!preflight.queueable) {
    route = "needs_fresh_preflight";
    reasons.push(preflight.reason);
  } else if (!captcha.types.includes("unknown") && !compatibleProviderRoute?.primary) {
    // Provider impossibility is the controlling blocker even when a schema
    // was deliberately not compiled. A provider-supported CAPTCHA with no
    // exact adapter continues below as adapter work.
    route = "needs_compatible_provider";
    reasons.push("no_compatible_captcha_provider");
  } else if (funnel.registrationReadiness !== "captcha_capable") {
    route = adapterAvailability === "adapter_missing" ? "needs_exact_adapter" : "not_captcha_capable";
    if (route === "needs_exact_adapter") reasons.push("registration_adapter_missing");
  } else if (adapterAvailability === "adapter_missing") {
    route = "needs_exact_adapter";
    reasons.push("registration_adapter_missing");
  } else if (captcha.types.includes("unknown")) {
    route = "needs_explicit_captcha_type";
    reasons.push("captcha_type_not_explicit");
  } else {
    route = "provider_ready";
  }

  const compatibleProviders = route === "provider_ready" ? compatibleProviderRoute?.providers ?? [] : [];
  const providerEligibility = {
    capmonster: compatibleProviders.includes("capmonster"),
    capguru: compatibleProviders.includes("capguru"),
    rucaptcha: compatibleProviders.includes("rucaptcha"),
  };
  if (route === "provider_ready" && compatibleProviderRoute) {
    for (const provider of compatibleProviderRoute.incompatibleProviders) {
      for (const type of incompatibleCaptchaKindsForProvider(provider, explicitCaptchaTypes)) {
        reasons.push(`${provider}_unsupported:${type}`);
      }
    }
  }

  return {
    id: candidate.id,
    domain: candidate.domain,
    engine: funnel.engine,
    registrationReadiness: funnel.registrationReadiness,
    registrationAdapter,
    adapterAvailability,
    captchaTypes: captcha.types,
    captchaTypeSource: captcha.source,
    freshPreflight: funnel.freshPreflight,
    preflightState: preflight.state,
    route,
    providerEligibility,
    providerPlan: {
      primaryProvider: compatibleProviderRoute?.primary ?? null,
      fallbackProvider: compatibleProviderRoute?.fallback ?? null
    },
    reasons: uniqueStrings(reasons)
  };
}

function candidateRequiresCaptcha(candidate: CaptchaCandidateQueueCandidate) {
  return registrationProbeRequiresCaptcha({
    analysis: candidate.analysis,
    site: candidate.site ? { requiresCaptcha: candidate.site.requiresCaptcha } : null
  });
}

function safeRegistrationSchema(analysis: unknown, scenarioSchema: unknown) {
  try {
    return buildRegistrationProbeSchemaFromAnalysis(analysis) ?? buildRegistrationProbeSchema(scenarioSchema);
  } catch {
    return null;
  }
}

function adapterAvailabilityFor(adapter: string | null): CaptchaCandidateAdapterAvailability {
  if (!adapter) return "adapter_missing";
  return adapter.startsWith("generic_")
    ? "generic_exact_adapter_available"
    : "specific_exact_adapter_available";
}

function captchaTypesFor(
  schema: Record<string, unknown> | null,
  analysis: unknown
): { types: CaptchaCandidateType[]; source: "schema" | "analysis" | "unknown" } {
  const scenario = captchaRequirementsFromScenario(schema);
  if (scenario.source === "scenario") {
    return {
      types: uniqueCaptchaTypes([...scenario.kinds, ...(scenario.unknown ? ["unknown" as const] : [])]),
      source: "schema"
    };
  }

  const observed = captchaRequirementsFromAnalysis(analysis);
  if (observed.kinds.length > 0 || observed.unknown) {
    return {
      types: uniqueCaptchaTypes([...observed.kinds, ...(observed.unknown ? ["unknown" as const] : [])]),
      source: observed.kinds.length > 0 ? "analysis" : "unknown"
    };
  }
  return { types: ["unknown"], source: "unknown" };
}

function preflightStateFor(analysis: unknown, now: Date): {
  state: CaptchaCandidatePreflightState;
  queueable: boolean;
  reason: string;
} {
  const fresh = readFreshLearningPreflight(analysis, now);
  if (!fresh) return { state: "not_fresh", queueable: false, reason: "fresh_preflight_required" };
  if (fresh.status === "viable") return { state: "fresh_viable", queueable: true, reason: "" };
  if (fresh.status === "terminal_blocked" && fresh.reason === "CAPTCHA deferred by deterministic non-CAPTCHA policy") {
    return { state: "fresh_captcha_deferred", queueable: true, reason: "" };
  }
  return { state: "fresh_not_queueable", queueable: false, reason: `fresh_preflight:${fresh.status}` };
}

function uniqueCaptchaTypes(values: CaptchaCandidateType[]) {
  return [...new Set(values)].sort() as CaptchaCandidateType[];
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter((value) => Boolean(value?.trim())))].sort();
}

function byDomainThenId(left: CaptchaCandidateQueueEntry, right: CaptchaCandidateQueueEntry) {
  return left.domain.localeCompare(right.domain) || left.id.localeCompare(right.id);
}

function byMatrixOrder(left: CaptchaCandidateQueueMatrixEntry, right: CaptchaCandidateQueueMatrixEntry) {
  return left.engine.localeCompare(right.engine) ||
    left.adapterAvailability.localeCompare(right.adapterAvailability) ||
    left.captchaTypes.localeCompare(right.captchaTypes) ||
    left.freshPreflight.localeCompare(right.freshPreflight) ||
    left.route.localeCompare(right.route);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
