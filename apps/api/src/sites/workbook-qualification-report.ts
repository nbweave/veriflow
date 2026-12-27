import { buildIndividualScenarioPlan } from "./individual-scenario-plan";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { buildRegistrationProbeSchema, buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { deriveScenarioFingerprint } from "./scenario-recipe-learner";
import { deriveSiteCandidateRoute } from "./site-candidate-scan";
import { getSiteCandidateTestGate } from "./site-candidate-test-gate";

export interface WorkbookQualificationCandidate {
  id: string;
  domain: string;
  url: string;
  analysis: unknown;
  draftSchema: unknown;
  site: { status: string; requiresCaptcha: boolean } | null;
  scenario: { schema: unknown } | null;
}

export interface WorkbookQualificationSummary {
  total: number;
  checked: number;
  freshChecked: number;
  preflight: Record<string, number>;
  routes: Record<string, number>;
  blockers: Record<string, number>;
  individualPlans: Record<string, number>;
  fingerprints: Array<{ fingerprint: string; count: number; domains: string[] }>;
  reusableFamilies: Array<{ fingerprint: string; count: number; domains: string[] }>;
  registrationProbeReady: Array<{ id: string; domain: string }>;
  registrationProbeCaptchaReady: Array<{ id: string; domain: string }>;
  smokeReady: Array<{ id: string; domain: string }>;
  notChecked: Array<{ id: string; domain: string }>;
}

/**
 * Produces the checkpoint used by the 500-site qualification runner.  It is
 * deliberately read-only: readiness here may nominate a probe or smoke, but
 * never creates an account, job, placement, or active site.
 */
export function summarizeWorkbookQualification(
  candidates: WorkbookQualificationCandidate[],
  now = new Date()
): WorkbookQualificationSummary {
  const preflight: Record<string, number> = {};
  const routes: Record<string, number> = {};
  const blockers: Record<string, number> = {};
  const individualPlans: Record<string, number> = {};
  const familyMap = new Map<string, Set<string>>();
  const registrationProbeReady: Array<{ id: string; domain: string }> = [];
  const registrationProbeCaptchaReady: Array<{ id: string; domain: string }> = [];
  const smokeReady: Array<{ id: string; domain: string }> = [];
  const notChecked: Array<{ id: string; domain: string }> = [];
  let checked = 0;
  let freshChecked = 0;

  for (const candidate of candidates) {
    const rawProbe = readRawPreflight(candidate.analysis);
    const freshProbe = readFreshLearningPreflight(candidate.analysis, now);
    const probeStatus = rawProbe?.status ?? "not_checked";
    increment(preflight, probeStatus);
    if (rawProbe) checked += 1;
    if (freshProbe) freshChecked += 1;
    if (!rawProbe) notChecked.push({ id: candidate.id, domain: candidate.domain });

    const route = deriveSiteCandidateRoute(candidate.analysis);
    increment(routes, route.route);
    for (const reason of route.reasons) increment(blockers, reason);
    if (getSiteCandidateTestGate(candidate.analysis).canQueue) {
      smokeReady.push({ id: candidate.id, domain: candidate.domain });
    }

    const examples = extractExamples(candidate.analysis, candidate.scenario?.schema ?? candidate.draftSchema);
    const fingerprint = deriveScenarioFingerprint({
      siteUrl: candidate.url,
      exampleUrls: examples,
      analysis: readRecord(candidate.analysis),
      scenarioSchema: candidate.scenario?.schema ?? candidate.draftSchema
    });
    const domains = familyMap.get(fingerprint) ?? new Set<string>();
    domains.add(candidate.domain);
    familyMap.set(fingerprint, domains);

    if (freshProbe?.status === "individual_scenario_required") {
      const plan = buildIndividualScenarioPlan({
        id: candidate.id,
        domain: candidate.domain,
        url: candidate.url,
        analysis: candidate.analysis,
        examples
      });
      increment(individualPlans, plan.status);
    }

    if (isRegistrationProbeReady(candidate, freshProbe, false)) {
      registrationProbeReady.push({ id: candidate.id, domain: candidate.domain });
    } else if (isRegistrationProbeReady(candidate, freshProbe, true) && requiresCaptcha(candidate)) {
      registrationProbeCaptchaReady.push({ id: candidate.id, domain: candidate.domain });
    }
  }

  const fingerprints = [...familyMap.entries()]
    .map(([fingerprint, domains]) => ({ fingerprint, count: domains.size, domains: [...domains].sort().slice(0, 25) }))
    .sort((left, right) => right.count - left.count || left.fingerprint.localeCompare(right.fingerprint));

  return {
    total: candidates.length,
    checked,
    freshChecked,
    preflight: sortCounts(preflight),
    routes: sortCounts(routes),
    blockers: sortCounts(blockers),
    individualPlans: sortCounts(individualPlans),
    fingerprints,
    reusableFamilies: fingerprints.filter((family) => !family.fingerprint.startsWith("generic@") && family.count >= 2),
    registrationProbeReady: registrationProbeReady.sort(byDomain),
    registrationProbeCaptchaReady: registrationProbeCaptchaReady.sort(byDomain),
    smokeReady: smokeReady.sort(byDomain),
    notChecked: notChecked.sort(byDomain)
  };
}

function isRegistrationProbeReady(
  candidate: WorkbookQualificationCandidate,
  preflight: ReturnType<typeof readFreshLearningPreflight>,
  allowCaptcha: boolean
) {
  const captchaDeferred = Boolean(
    allowCaptcha &&
    preflight?.status === "terminal_blocked" &&
    preflight.reason === "CAPTCHA deferred by deterministic non-CAPTCHA policy" &&
    requiresCaptcha(candidate)
  );
  if (!preflight || (!["individual_scenario_required", "viable"].includes(preflight.status) && !captchaDeferred)) return false;
  if (requiresCaptcha(candidate) && !allowCaptcha) return false;
  const analysis = readRecord(candidate.analysis);
  const registrationProbe = readRecord(analysis?.registrationProbe);
  if (typeof registrationProbe?.status === "string") return false;
  const registrationMap = readRecord(analysis?.registrationMap);
  const blockers = Array.isArray(registrationMap?.blockers) ? registrationMap.blockers : [];
  if (blockers.some((blocker) => {
    const type = String(readRecord(blocker)?.type);
    return ["missing_registration_form", "missing_email", "missing_password"].includes(type) || (type === "captcha" && !allowCaptcha);
  })) {
    return false;
  }
  return Boolean(
    buildRegistrationProbeSchemaFromAnalysis(candidate.analysis) ??
      buildRegistrationProbeSchema(candidate.scenario?.schema ?? candidate.draftSchema)
  );
}

function requiresCaptcha(candidate: WorkbookQualificationCandidate) {
  if (candidate.site?.requiresCaptcha) return true;
  const analysis = readRecord(candidate.analysis);
  const registrationMap = readRecord(analysis?.registrationMap);
  const blockers = Array.isArray(registrationMap?.blockers) ? registrationMap.blockers : [];
  if (blockers.some((blocker) => readRecord(blocker)?.type === "captcha")) return true;
  const capabilities = readRecord(analysis?.capabilities);
  return capabilities?.captchaDetected === true || capabilities?.botChallengeDetected === true;
}

function readRawPreflight(analysis: unknown) {
  const value = readRecord(readRecord(analysis)?.learningPreflight);
  if (!value || typeof value.status !== "string" || typeof value.checkedAt !== "string") return null;
  return { status: value.status, checkedAt: value.checkedAt };
}

function extractExamples(analysis: unknown, schema: unknown) {
  const analysisRecord = readRecord(analysis);
  const registrationMap = readRecord(analysisRecord?.registrationMap);
  const schemaRecord = readRecord(schema);
  const links = Array.isArray(registrationMap?.discoveredEntryLinks)
    ? registrationMap.discoveredEntryLinks
        .map(readRecord)
        .filter((item): item is Record<string, unknown> => Boolean(item))
        .filter((item) => /linkbuilding_workbook_(?:example|public_example)/.test(String(item.evidence)))
        .map((item) => item.url)
        .filter((value): value is string => typeof value === "string")
    : [];
  return [...new Set([
    ...stringArray(schemaRecord?.workbookExampleUrls),
    ...stringArray(schemaRecord?.noLegacyTemplateWorkbookExampleUrls),
    ...links
  ])].slice(0, 5);
}

function increment(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}

function sortCounts(counts: Record<string, number>) {
  return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])));
}

function byDomain(left: { domain: string }, right: { domain: string }) {
  return left.domain.localeCompare(right.domain);
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}
