import { normalizeDomain } from "@veriflow/shared";
import { enrichPlaywrightSchemaWithPlacementRecipe } from "./placement-recipe";
import { withSiteCandidateAdmissionMetadata } from "./site-candidate-admission-metadata";
import { validateScenarioSchema } from "./site-scenario-schema";

export interface Sprint500ScenarioBackfillSite {
  id: string;
  domain: string;
  url: string;
  status: string;
  automationAllowed: boolean;
  requiresCaptcha?: boolean | null;
  requiresEmail?: boolean | null;
  requiresProxy?: boolean | null;
  permissionSource?: string | null;
  notes?: string | null;
  permissionEvidence?: Array<{ id: string }>;
  placements?: Array<{ id: string }>;
  scenarios?: Array<{
    id: string;
    version: number;
    status: string;
    schema?: unknown;
    notes?: string | null;
    lastSmokeStatus?: string | null;
  }>;
}

export interface Sprint500ScenarioBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  testStatus: string;
  reason?: string | null;
  analysis: unknown;
  draftSchema?: unknown;
  scenarioId?: string | null;
  site: Sprint500ScenarioBackfillSite | null;
  batch?: { source: string } | null;
}

export interface Sprint500ScenarioBackfillOptions {
  requirePermissionEvidence?: boolean;
  requireAutomationAllowed?: boolean;
  protectPlacedSites?: boolean;
  updateExistingDrafts?: boolean;
}

export interface Sprint500ScenarioBackfillPreparation {
  candidateId: string;
  siteId: string;
  domain: string;
  normalizedDomain: string;
  action: "create" | "update";
  scenarioId?: string;
  scenarioVersion: number;
  entryUrl: string;
  directSubmit: boolean;
  schema: Record<string, unknown>;
  analysis: Record<string, unknown>;
  reason: string;
}

export interface Sprint500ScenarioBackfillSkip {
  candidateId: string;
  domain: string;
  reason: string;
}

const DRAFT_MARKER = "Sprint 500 workbook Playwright draft.";

const EMAIL_SELECTOR = "input[type='email'], input[name*='email' i], input[id*='email' i], input[placeholder*='email' i]";
const USERNAME_SELECTOR =
  "input[name*='user' i], input[id*='user' i], input[name*='login' i], input[id*='login' i], input[name*='name' i], input[id*='name' i]";
const PASSWORD_SELECTOR = "input[type='password']:not([name*='confirm' i]):not([id*='confirm' i]):not([placeholder*='confirm' i])";
const PASSWORD_CONFIRM_SELECTOR =
  "input[type='password'][name*='confirm' i], input[type='password'][id*='confirm' i], input[type='password'][placeholder*='confirm' i], input[type='password'][name*='repeat' i], input[type='password'][id*='repeat' i]";
const REQUIRED_CHECKBOX_SELECTOR =
  "input[type='checkbox'][required], input[type='checkbox'][name*='terms' i], input[type='checkbox'][id*='terms' i], input[type='checkbox'][name*='agree' i], input[type='checkbox'][id*='agree' i], input[type='checkbox'][name*='privacy' i]";
const OPTIONAL_GENDER_RADIO_SELECTOR =
  "input[type='radio'][name*='gender' i], input[type='radio'][name*='sex' i], input[type='radio'][value='male' i], input[type='radio'][value='m' i], input[type='radio'][value='1']";
const SUBMIT_SELECTOR =
  "button[type='submit'], input[type='submit'], button:has-text('Sign up'), button:has-text('Register'), button:has-text('Join'), button:has-text('Create'), button:has-text('Continue'), button:has-text('Submit')";
const SIGNUP_LINK_SELECTOR =
  "a[href*='signup' i], a[href*='sign-up' i], a[href*='register' i], a[href*='registration' i], a[href*='join' i], a[href*='create-account' i], a:has-text('Sign up'), a:has-text('Sign Up'), a:has-text('Register'), a:has-text('Join'), a:has-text('Create account'), button:has-text('Sign up'), button:has-text('Register'), button:has-text('Join'), [role='button']:has-text('Sign up'), [role='button']:has-text('Register'), [role='button']:has-text('Join')";
const DIRECT_TITLE_SELECTOR =
  "input[name*='title' i], input[id*='title' i], input[placeholder*='title' i], input[name*='name' i], input[id*='name' i], input[placeholder*='name' i], input[name*='tool' i], input[id*='tool' i], input[placeholder*='tool' i], input[name*='product' i], input[id*='product' i], input[placeholder*='product' i]";
const DIRECT_URL_SELECTOR =
  "input[type='url'], input[name*='website' i], input[name*='homepage' i], input[name*='url' i], input[name*='link' i], input[name*='site' i], input[id*='website' i], input[id*='homepage' i], input[id*='url' i], input[id*='link' i], input[id*='site' i], input[placeholder*='website' i], input[placeholder*='homepage' i], input[placeholder*='url' i], input[placeholder*='http' i], input[placeholder*='site' i]";
const DIRECT_DESCRIPTION_SELECTOR =
  "textarea[name*='description' i], textarea[name*='desc' i], textarea[name*='about' i], textarea[name*='bio' i], textarea[id*='description' i], textarea[id*='desc' i], textarea[id*='about' i], textarea[placeholder*='description' i], textarea[placeholder*='about' i], [contenteditable='true']";

export function prepareSprint500ScenarioBackfillCandidate(
  candidate: Sprint500ScenarioBackfillCandidate,
  options: Sprint500ScenarioBackfillOptions = {}
): Sprint500ScenarioBackfillPreparation | Sprint500ScenarioBackfillSkip {
  const site = candidate.site;
  const normalizedDomain = normalizeDomain(candidate.domain);
  if (!site) return skip(candidate, "site_missing");
  if (!normalizedDomain) return skip(candidate, "invalid_domain");
  if (["invalid", "duplicate", "promoted"].includes(candidate.status)) return skip(candidate, `candidate_${candidate.status}`);
  if (candidate.scenarioId && !options.updateExistingDrafts) return skip(candidate, "candidate_scenario_exists");
  if (options.requirePermissionEvidence !== false && !site.permissionEvidence?.length) return skip(candidate, "permission_evidence_missing");
  if (options.requireAutomationAllowed !== false && site.automationAllowed !== true) return skip(candidate, "automation_not_enabled");
  if (
    options.protectPlacedSites !== false &&
    (site.status === "active" || site.status === "placement_only" || Boolean(site.placements?.length))
  ) {
    return skip(candidate, "already_placed_or_active");
  }

  const existingDraft = latestSprint500Draft(site);
  if (existingDraft && !options.updateExistingDrafts) return skip(candidate, "sprint500_draft_exists");
  const action = existingDraft ? "update" : "create";
  const scenarioVersion = existingDraft?.version ?? nextScenarioVersion(site);
  const entryUrl = resolveSprint500EntryUrl(candidate);
  if (!entryUrl) return skip(candidate, "entry_url_missing");
  if (!isSameSiteHttpUrl(entryUrl, site.domain || candidate.domain)) return skip(candidate, "entry_url_cross_site");

  const analysis = record(candidate.analysis) ?? {};
  const directSubmit = isDirectSubmitAnalysis(analysis);
  const exampleUrls = sprint500ExampleUrls(analysis, site.domain || candidate.domain);
  const schema = buildSprint500WorkbookScenario({
    entryUrl,
    domain: normalizedDomain,
    directSubmit,
    exampleUrls
  });
  const schemaIssues = validateScenarioSchema(schema);
  if (schemaIssues.length > 0) return skip(candidate, `schema_invalid:${schemaIssues.join(";")}`);

  const refreshedAnalysis = withSiteCandidateAdmissionMetadata({
    ...analysis,
    sprint500: {
      version: 1,
      source: "management_workbook_authorized_sprint_500",
      relaxedPlacementPolicy: "persisted",
      genericWorkbookDraft: true,
      directSubmit
    },
    draftSchema: schema,
    reason: directSubmit
      ? "Sprint 500 workbook draft created for controlled direct-submit/read-only-preflight sequencing."
      : "Sprint 500 workbook draft created for controlled email-registration/read-only-preflight sequencing."
  }, {
    siteUrl: site.url || candidate.url,
    scenarioSchema: schema,
    siteRequiresCaptcha: site.requiresCaptcha === true
  });

  return {
    candidateId: candidate.id,
    siteId: site.id,
    domain: candidate.domain,
    normalizedDomain,
    action,
    scenarioId: existingDraft?.id,
    scenarioVersion,
    entryUrl,
    directSubmit,
    schema,
    analysis: refreshedAnalysis,
    reason: directSubmit
      ? "Sprint 500 scenario backfill: direct-submit workbook draft; active still requires saved Placement."
      : "Sprint 500 scenario backfill: email-registration workbook draft; active still requires saved Placement."
  };
}

export function sprint500BackfillDraftMarker() {
  return DRAFT_MARKER;
}

function buildSprint500WorkbookScenario(input: {
  entryUrl: string;
  domain: string;
  directSubmit: boolean;
  exampleUrls: string[];
}): Record<string, unknown> {
  const schema = input.directSubmit
    ? buildDirectSubmitScenario(input.entryUrl, input.exampleUrls)
    : buildEmailRegistrationScenario(input.entryUrl, input.domain, input.exampleUrls);
  return enrichPlaywrightSchemaWithPlacementRecipe(schema, input.entryUrl, input.exampleUrls) as Record<string, unknown>;
}

function buildEmailRegistrationScenario(entryUrl: string, domain: string, exampleUrls: string[]) {
  return {
    kind: "playwright_steps",
    sprint500WorkbookDraft: true,
    workbookExampleUrls: exampleUrls.slice(0, 5),
    steps: [
      { action: "goto", url: entryUrl },
      { action: "waitForSelector", selector: "body", timeoutMs: 10_000 },
      { action: "clickIfVisible", selector: SIGNUP_LINK_SELECTOR, timeoutMs: 2_500 },
      { action: "waitForTimeout", timeoutMs: 1_500 },
      { action: "fillIfVisible", selector: EMAIL_SELECTOR, value: "{{email}}", timeoutMs: 2_000 },
      { action: "fillIfVisible", selector: USERNAME_SELECTOR, value: "{{uniqueUsername}}", timeoutMs: 2_000 },
      { action: "fillIfVisible", selector: PASSWORD_SELECTOR, value: "{{sitePassword}}", timeoutMs: 2_000 },
      { action: "fillIfVisible", selector: PASSWORD_CONFIRM_SELECTOR, value: "{{sitePassword}}", timeoutMs: 2_000 },
      { action: "checkIfVisible", selector: OPTIONAL_GENDER_RADIO_SELECTOR, checked: true, timeoutMs: 2_000 },
      { action: "checkIfVisible", selector: REQUIRED_CHECKBOX_SELECTOR, checked: true, timeoutMs: 2_000 },
      { action: "clickIfVisible", selector: SUBMIT_SELECTOR, timeoutMs: 3_000 },
      { action: "waitForTimeout", timeoutMs: 5_000 },
      { action: "openEmailLinkIfAvailable", urlContains: domain, timeoutMs: 30_000, pollIntervalMs: 5_000, saveAs: "emailLink", open: true },
      { action: "waitForTimeout", timeoutMs: 2_000 },
      { action: "registrationCheckpoint", registrationUrl: entryUrl, timeoutMs: 5_000, allowLoginAfterRegistration: true, allowRegistrationRepair: true },
      {
        action: "discoverAndFillProfilePlacement",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 30_000,
        exampleProfileUrls: exampleUrls.slice(0, 5)
      },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "screenshot", name: "sprint500-workbook-after-placement" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { placedUrl: "{{placedUrl}}" }
  };
}

function buildDirectSubmitScenario(entryUrl: string, exampleUrls: string[]) {
  return {
    kind: "playwright_steps",
    sprint500WorkbookDraft: true,
    directSubmitDraft: true,
    workbookExampleUrls: exampleUrls.slice(0, 5),
    steps: [
      { action: "goto", url: entryUrl },
      { action: "waitForSelector", selector: "body", timeoutMs: 10_000 },
      { action: "fillIfVisible", selector: EMAIL_SELECTOR, value: "{{email}}", timeoutMs: 2_000 },
      { action: "fillIfVisible", selector: DIRECT_TITLE_SELECTOR, value: "{{anchor}}", timeoutMs: 2_000 },
      { action: "fillIfVisible", selector: DIRECT_URL_SELECTOR, value: "{{plainUrl}}", timeoutMs: 2_000 },
      { action: "fillIfVisible", selector: DIRECT_DESCRIPTION_SELECTOR, value: "{{description}}\n\n{{plainUrl}}", timeoutMs: 2_000 },
      { action: "checkIfVisible", selector: REQUIRED_CHECKBOX_SELECTOR, checked: true, timeoutMs: 2_000 },
      { action: "clickIfVisible", selector: SUBMIT_SELECTOR, timeoutMs: 3_000 },
      { action: "waitForTimeout", timeoutMs: 5_000 },
      { action: "assertPageContains", value: "{{plainUrl}}" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "screenshot", name: "sprint500-direct-submit-after-placement" }
    ],
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { placedUrl: "{{placedUrl}}" }
  };
}

function latestSprint500Draft(site: Sprint500ScenarioBackfillSite) {
  const drafts = site.scenarios?.filter((scenario) =>
    record(scenario.schema)?.sprint500WorkbookDraft === true && scenario.lastSmokeStatus !== "succeeded"
  ) ?? [];
  return drafts.sort((left, right) => right.version - left.version)[0] ?? null;
}

function nextScenarioVersion(site: Sprint500ScenarioBackfillSite) {
  return Math.max(0, ...(site.scenarios?.map((scenario) => scenario.version) ?? [])) + 1;
}

function resolveSprint500EntryUrl(candidate: Sprint500ScenarioBackfillCandidate) {
  const analysis = record(candidate.analysis);
  const registrationMap = record(analysis?.registrationMap);
  const workbookInstructionEvidence = record(analysis?.workbookInstructionEvidence);
  const instructionEntry = booleanValue(workbookInstructionEvidence?.noRegistration)
    ? stringArray(workbookInstructionEvidence?.contentSubmitUrls)[0]
    : stringArray(workbookInstructionEvidence?.registrationUrls)[0];
  return firstValidHttpUrl([
    instructionEntry,
    stringValue(registrationMap?.registrationUrl),
    stringValue(registrationMap?.entryUrl),
    candidate.url,
    candidate.site?.url
  ]);
}

function isDirectSubmitAnalysis(analysis: Record<string, unknown>) {
  const registrationMap = record(analysis.registrationMap);
  const evidence = record(analysis.workbookInstructionEvidence);
  return registrationMap?.mode === "direct_submission" || booleanValue(evidence?.noRegistration);
}

function sprint500ExampleUrls(analysis: Record<string, unknown>, domain: string) {
  const workbookMetadata = record(analysis.workbookMetadata);
  const evidence = record(analysis.workbookInstructionEvidence);
  const registrationMap = record(analysis.registrationMap);
  const discovered = array(registrationMap?.discoveredEntryLinks)
    .map(record)
    .map((entry) => stringValue(entry?.url))
    .filter((value): value is string => Boolean(value));
  return uniqueStrings([
    ...stringArray(workbookMetadata?.publicExamples),
    ...stringArray(evidence?.publicUrlExamples),
    ...discovered
  ]).filter((url) => isSameSiteHttpUrl(url, domain)).slice(0, 5);
}

function isSameSiteHttpUrl(input: string, domain: string) {
  try {
    const url = new URL(input);
    const urlDomain = stripWww(normalizeDomain(url.href));
    const siteDomain = stripWww(normalizeDomain(domain));
    return ["http:", "https:"].includes(url.protocol) &&
      Boolean(urlDomain) &&
      Boolean(siteDomain) &&
      (urlDomain === siteDomain || urlDomain.endsWith(`.${siteDomain}`) || siteDomain.endsWith(`.${urlDomain}`));
  } catch {
    return false;
  }
}

function firstValidHttpUrl(values: Array<string | null | undefined>) {
  return values.find((value): value is string => {
    if (!value) return false;
    try {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol);
    } catch {
      return false;
    }
  }) ?? null;
}

function skip(candidate: Sprint500ScenarioBackfillCandidate, reason: string): Sprint500ScenarioBackfillSkip {
  return { candidateId: candidate.id, domain: candidate.domain, reason };
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

function stringArray(input: unknown) {
  return array(input).filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function booleanValue(input: unknown) {
  return input === true || input === "true";
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}

function stripWww(input: string) {
  return input.toLowerCase().replace(/^www\./, "");
}
