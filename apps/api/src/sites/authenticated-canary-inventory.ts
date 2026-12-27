import {
  resolveAuthenticatedPlacementCanary,
  type AuthenticatedPlacementCanaryMode
} from "./authenticated-placement-canary";
import { validateScenarioSchema } from "./site-scenario-schema";
import {
  authenticatedPlacementKnownPublicBlockReason,
  authenticatedPlacementKnownUsableSurface,
  isAuthenticatedPlacementRecoverySiteStatus
} from "./authenticated-placement-status";

export type AuthenticatedCanaryInventoryClassification =
  | "ready_no_paid_captcha"
  | "captcha_cost_required"
  | "already_usable"
  | "blocked";

export interface AuthenticatedCanaryInventoryCandidate {
  id: string;
  domain: string;
  analysis: unknown;
  draftSchema: unknown;
  queuedTests: number;
  site: {
    url: string;
    status: string;
    requiresCaptcha: boolean;
    publicLinkClass: string | null;
    publicLinkSourceJobId?: string | null;
    scenarios?: Array<{
      schema: unknown;
      lastSmokeJobId: string | null;
      lastSmokeStatus: string | null;
      lastSmokeMessage?: string | null;
    }>;
    errors?: Array<{ jobId: string | null; diagnosticClass: string | null }>;
    placements?: Array<{ jobId: string; publicLinkClass: string | null }>;
  } | null;
  scenario?: {
    schema: unknown;
    lastSmokeJobId: string | null;
    lastSmokeStatus: string | null;
    lastSmokeMessage?: string | null;
  } | null;
}

export interface AuthenticatedCanaryInventoryEntry {
  id: string;
  domain: string;
  classification: AuthenticatedCanaryInventoryClassification;
  canaryMode: AuthenticatedPlacementCanaryMode | null;
  reasons: string[];
  schemaIssues: string[];
  captchaCostActions: string[];
  recordedRequiresCaptcha: boolean;
  hasReusableRegistrationAccount: boolean;
}

/**
 * Pure classification for the authenticated canary inventory. It performs no
 * I/O and never relaxes the endpoint's deterministic schema requirements.
 */
export function classifyAuthenticatedCanaryInventoryCandidate(
  candidate: AuthenticatedCanaryInventoryCandidate,
  hasReusableRegistrationAccount: boolean
): AuthenticatedCanaryInventoryEntry {
  const reasons: string[] = [];
  const registrationStatus = readString(readRecord(readRecord(candidate.analysis)?.registrationProbe)?.status);
  if (registrationStatus !== "registered") reasons.push("registration_probe_not_registered");
  if (!candidate.site) reasons.push("linked_site_missing");
  if (candidate.queuedTests > 0) reasons.push("candidate_has_queued_test");
  if (!hasReusableRegistrationAccount) reasons.push("reusable_registration_account_missing");

  const resolved = candidate.site
    ? resolveAuthenticatedPlacementCanary({
        analysis: candidate.analysis,
        draftSchema: candidate.draftSchema,
        siteUrl: candidate.site.url
      })
    : null;
  if (!resolved) reasons.push("exact_authenticated_canary_schema_missing");

  const schemaIssues = resolved ? validateScenarioSchema(resolved.schema) : [];
  if (schemaIssues.length > 0) reasons.push("authenticated_canary_schema_unsafe");
  const captchaCostActions = resolved ? findCaptchaCostActions(resolved.schema) : [];

  if (candidate.site && !isAuthenticatedPlacementRecoverySiteStatus(candidate.site.status)) {
    reasons.push(`site_status_blocks_activation:${candidate.site.status}`);
  }
  const alreadyUsableByStatus = candidate.site?.status === "active" &&
    candidate.site.publicLinkClass === "strict_dofollow";
  const inventoryEvidence = candidate.site
    ? [
        ...(candidate.site.errors ?? []),
        ...(candidate.site.placements ?? []).map((placement) => ({
          jobId: placement.jobId,
          diagnosticClass: placement.publicLinkClass
        }))
      ]
    : [];
  const evidenceScenarios = candidate.site
    ? [candidate.scenario, ...withInventoryFailureClasses(candidate.site.scenarios ?? [], inventoryEvidence)]
    : [];
  const knownPublicBlock = candidate.site
    ? evidenceScenarios
        .map((scenario) => authenticatedPlacementKnownPublicBlockReason(candidate.site!, resolved?.canaryMode ?? null, scenario))
        .find((reason): reason is string => Boolean(reason))
    : null;
  const knownUsableSurface = candidate.site
    ? evidenceScenarios.some((scenario) => authenticatedPlacementKnownUsableSurface(
        candidate.site!,
        resolved?.canaryMode ?? null,
        scenario
      ))
    : false;
  const alreadyUsable = alreadyUsableByStatus || knownUsableSurface;
  if (knownPublicBlock && !alreadyUsable) {
    reasons.push("known_authenticated_surface_not_public");
  }
  if (alreadyUsable) reasons.push("site_already_usable");

  const hardReasons = reasons.filter((reason) => reason !== "site_already_usable");
  const classification: AuthenticatedCanaryInventoryClassification = hardReasons.length > 0
    ? "blocked"
    : alreadyUsable
    ? "already_usable"
    : captchaCostActions.length > 0
    ? "captcha_cost_required"
    : "ready_no_paid_captcha";

  return {
    id: candidate.id,
    domain: candidate.domain,
    classification,
    canaryMode: resolved?.canaryMode ?? null,
    reasons,
    schemaIssues,
    captchaCostActions,
    recordedRequiresCaptcha: candidate.site?.requiresCaptcha ?? false,
    hasReusableRegistrationAccount
  };
}

function withInventoryFailureClasses<Scenario extends { lastSmokeJobId: string | null }>(
  scenarios: Scenario[],
  errors: Array<{ jobId: string | null; diagnosticClass: string | null }>
) {
  const classifications = new Map(
    errors
      .filter((error): error is { jobId: string; diagnosticClass: string } => Boolean(error.jobId && error.diagnosticClass))
      .map((error) => [error.jobId, error.diagnosticClass])
  );
  return scenarios.map((scenario) => ({
    ...scenario,
    publicLinkClass: scenario.lastSmokeJobId ? classifications.get(scenario.lastSmokeJobId) ?? null : null
  }));
}

/**
 * Lists every schema action that can invoke a paid CAPTCHA provider. Ordinary
 * CAPTCHA guards are intentionally absent: they stop in manual review and do
 * not spend provider balance.
 */
export function findCaptchaCostActions(schema: unknown): string[] {
  const steps = readRecord(schema)?.steps;
  if (!Array.isArray(steps)) return [];
  const actions: string[] = [];
  steps.forEach((step, index) => {
    const record = readRecord(step);
    const action = readString(record?.action);
    if (!action) return;
    if (["solveCaptcha", "solveExtendedCaptcha", "solveTurnstile", "solveImageCaptcha"].includes(action)) {
      actions.push(`steps[${index}].${action}`);
      return;
    }
    if (
      (action === "authenticateWithAssignedCredentials" || action === "verifyFreshAuthenticatedSession") &&
      record?.allowLoginCaptcha === true
    ) {
      actions.push(`steps[${index}].${action}:allowLoginCaptcha`);
      return;
    }
    if (action === "completeWoWonderPasswordRecovery" && readString(record?.captchaProvider)) {
      actions.push(`steps[${index}].${action}:captchaProvider`);
    }
  });
  return actions;
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function readString(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
