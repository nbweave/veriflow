import { Prisma, type PrismaClient } from "@prisma/client";
import { createBrowserDiscourseContractObserver, type BrowserDiscourseContractObserver } from "./browser-discourse-registration-contract-observer";
import { createBrowserDrupalContractObserver, type BrowserDrupalContractObserver } from "./browser-drupal-registration-contract-observer";
import { createBrowserElggContractObserver, type BrowserElggContractObserver } from "./browser-elgg-registration-contract-observer";
import { createBrowserGenericContractObserver, type BrowserGenericContractObserver } from "./browser-generic-registration-contract-observer";
import { createBrowserMybbDiscuzContractObserver, type BrowserMybbDiscuzContractObserver } from "./browser-mybb-discuz-registration-contract-observer";
import { createBrowserNodebbContractObserver, type BrowserNodebbContractObserver } from "./browser-nodebb-registration-contract-observer";
import { createBrowserOssnSocialEngineContractObserver, type BrowserOssnSocialEngineContractObserver } from "./browser-ossn-socialengine-registration-contract-observer";
import { createBrowserPhpbbXenforoContractObserver, type BrowserPhpbbXenforoContractObserver } from "./browser-phpbb-xenforo-registration-contract-observer";
import { createBrowserSmfDleContractObserver, type BrowserSmfDleContractObserver } from "./browser-smf-dle-registration-contract-observer";
import { createBrowserWordpressBuddyPressContractObserver, type BrowserWordpressBuddyPressContractObserver } from "./browser-wordpress-buddypress-registration-contract-observer";
import { canonicalEngineId } from "./engine-adapter-registry";
import {
  classifyDiscourseStandardRegistrationObservation,
  mergeDiscourseStandardRegistrationContract,
  prepareDiscourseContractBackfillCandidate,
  type DiscourseContractBackfillPreparation
} from "./discourse-registration-contract-backfill";
import {
  classifyDrupalRegistrationObservation,
  mergeDrupalRegistrationContract,
  prepareDrupalContractBackfillCandidate,
  type DrupalContractBackfillPreparation
} from "./drupal-registration-contract-backfill";
import {
  classifyElggRegistrationObservation,
  mergeElggRegistrationContract,
  prepareElggContractBackfillCandidate,
  type ElggContractBackfillPreparation
} from "./elgg-registration-contract-backfill";
import {
  classifyGenericRegistrationObservation,
  mergeGenericExactRegistrationContract,
  prepareGenericContractBackfillCandidate,
  type GenericContractBackfillPreparation
} from "./generic-registration-contract-backfill";
import {
  classifyMybbDiscuzRegistrationObservation,
  mergeMybbDiscuzBrowserRegistrationContract,
  prepareMybbDiscuzContractBackfillCandidate,
  type MybbDiscuzContractBackfillPreparation
} from "./mybb-discuz-registration-contract-backfill";
import {
  classifyNodebbRegistrationObservation,
  mergeNodebbStandardRegistrationContract,
  prepareNodebbContractBackfillCandidate,
  type NodebbContractBackfillPreparation
} from "./nodebb-registration-contract-backfill";
import {
  classifyOssnSocialEngineRegistrationObservation,
  mergeOssnSocialEngineBrowserContract,
  prepareOssnSocialEngineContractBackfillCandidate,
  type OssnSocialEngineContractBackfillPreparation
} from "./ossn-socialengine-registration-contract-backfill";
import {
  classifyPhpbbXenforoRegistrationObservation,
  mergePhpbbXenforoRegistrationContract,
  preparePhpbbXenforoContractBackfillCandidate,
  type PhpbbXenforoContractBackfillPreparation
} from "./phpbb-xenforo-registration-contract-backfill";
import {
  classifySmfDleRegistrationObservation,
  mergeSmfDleBrowserRegistrationContract,
  prepareSmfDleContractBackfillCandidate,
  type SmfDleContractBackfillPreparation
} from "./smf-dle-registration-contract-backfill";
import {
  classifyWordpressBuddyPressRegistrationObservation,
  mergeWordpressBuddyPressRegistrationContract,
  prepareWordpressBuddyPressContractBackfillCandidate,
  type WordpressBuddyPressContractBackfillPreparation
} from "./wordpress-buddypress-registration-contract-backfill";
import {
  buildSiteObservationAppendData,
  safeRegistrationObservationEvidence,
  type SafeRegistrationObservationEvidence,
  type SiteObservationAppendData
} from "./site-observation";
import type { ObservedNodebbStandardRegistrationContract } from "./site-intake-analysis";

/**
 * The small, explicit adapter groups supported by the read-only discovery
 * audit.  These names are reporting identities, not permission or job types.
 */
export type DiscoveryRunRegistrationContractFamily =
  | "wordpress_buddypress"
  | "discourse"
  | "nodebb"
  | "drupal"
  | "elgg"
  | "phpbb_xenforo"
  | "smf_dle"
  | "mybb_discuz"
  | "ossn_socialengine"
  | "generic";

export type DiscoveryRunRegistrationContractRouteSource =
  | "discovery_engine"
  | "intake_engine"
  | "resolved_route_fallback"
  | "safe_url_fallback";

export type DiscoveryRunRegistrationContractAuditSkipReason =
  | "not_added"
  | "missing_analysis"
  | "unsupported_engine"
  | "no_safe_family_route"
  | "not_preparable";

export interface DiscoveryRunLinkedIntakeCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

/** A discovery row is accepted only when it already links to this `added` intake row. */
export interface DiscoveryRunLinkedAuditCandidate {
  discoveryCandidateId: string | null;
  discoveryEngine: string | null;
  intakeCandidate: DiscoveryRunLinkedIntakeCandidate;
}

/**
 * Historical intake rows are not tied to a synthetic DiscoveryRun.  When an
 * intake row has discovery history, only its freshest non-null engine is
 * considered; otherwise routing is restricted to the safe URL fallback.
 */
export interface HistoricalAddedRegistrationContractAuditCandidate extends DiscoveryRunLinkedIntakeCandidate {
  discoveryCandidates?: Array<{
    id: string;
    engine: string | null;
    updatedAt: Date;
  }>;
}

type AuditTargetBase = {
  discoveryCandidateId: string | null;
  routeSource: DiscoveryRunRegistrationContractRouteSource;
};

export type DiscoveryRunRegistrationContractAuditTarget =
  | (AuditTargetBase & { family: "wordpress_buddypress"; preparation: WordpressBuddyPressContractBackfillPreparation })
  | (AuditTargetBase & { family: "discourse"; preparation: DiscourseContractBackfillPreparation })
  | (AuditTargetBase & { family: "nodebb"; preparation: NodebbContractBackfillPreparation })
  | (AuditTargetBase & { family: "drupal"; preparation: DrupalContractBackfillPreparation })
  | (AuditTargetBase & { family: "elgg"; preparation: ElggContractBackfillPreparation })
  | (AuditTargetBase & { family: "phpbb_xenforo"; preparation: PhpbbXenforoContractBackfillPreparation })
  | (AuditTargetBase & { family: "smf_dle"; preparation: SmfDleContractBackfillPreparation })
  | (AuditTargetBase & { family: "mybb_discuz"; preparation: MybbDiscuzContractBackfillPreparation })
  | (AuditTargetBase & { family: "ossn_socialengine"; preparation: OssnSocialEngineContractBackfillPreparation })
  | (AuditTargetBase & { family: "generic"; preparation: GenericContractBackfillPreparation });

export interface DiscoveryRunRegistrationContractAuditPlan {
  targets: DiscoveryRunRegistrationContractAuditTarget[];
  skipped: Record<DiscoveryRunRegistrationContractAuditSkipReason, number>;
  routed: Partial<Record<DiscoveryRunRegistrationContractFamily, number>>;
}

/**
 * Converts a linked discovery candidate into one typed, GET-only observer
 * target. Discovery's engine is authoritative when it is one of the families
 * we implement. An unsupported engine is normally rejected, except when the
 * row also carries a valid, browser-resolved strict same-host registration
 * route; that narrow case may use the residual generic adapter and still has
 * to pass its exact-form checks. With an absent engine only, exact URL
 * signatures may select a family; ambiguous routes (for example a bare
 * `/signup`) fall back solely to the residual generic adapter and still have
 * to pass its exact-form checks.
 *
 * This function has no I/O and makes no registration, CAPTCHA, queue,
 * promotion, permission, or placement decision.
 */
export function routeDiscoveryRunRegistrationContractCandidate(
  candidate: DiscoveryRunLinkedAuditCandidate
): { target: DiscoveryRunRegistrationContractAuditTarget | null; reason: DiscoveryRunRegistrationContractAuditSkipReason | null } {
  const intake = candidate.intakeCandidate;
  if (intake.status !== "added") return { target: null, reason: "not_added" };
  const analysis = record(intake.analysis);
  if (!analysis) return { target: null, reason: "missing_analysis" };

  const discoveryEngine = canonicalEngineId(candidate.discoveryEngine);
  const intakeEngine = discoveryEngine ? null : trustedCurrentIntakeEngine(analysis);
  const canonicalEngine = discoveryEngine ?? intakeEngine;
  const engineFamily = canonicalEngine ? familyForDiscoveryEngine(canonicalEngine) : null;
  const resolvedRouteFallback = canonicalEngine && !engineFamily && hasStrictResolvedSameHostRegistrationRoute(intake, analysis);
  if (canonicalEngine && !engineFamily && !resolvedRouteFallback) return { target: null, reason: "unsupported_engine" };
  const family = engineFamily ?? (resolvedRouteFallback ? "generic" : safeUrlFallbackFamily(intake, analysis));
  if (!family) return { target: null, reason: "no_safe_family_route" };
  const routeSource: DiscoveryRunRegistrationContractRouteSource = engineFamily
    ? discoveryEngine ? "discovery_engine" : "intake_engine"
    : resolvedRouteFallback
      ? "resolved_route_fallback"
      : "safe_url_fallback";
  // Unsupported product labels must not be injected into the residual generic
  // preparer. It needs to independently reject any known-family evidence and
  // prove an exact generic form from a fresh GET-only observation.
  const routingEngine = engineFamily ? canonicalEngine : fallbackRoutingEngine(family, intake, analysis);
  const routingCandidate = {
    ...intake,
    // Existing family preparers deliberately use the discovery identity as
    // evidence.  It is injected into a transient copy only; successful
    // contract merges use the original persisted analysis below.
    analysis: routingEngine ? { ...analysis, discoveryEngine: routingEngine } : analysis
  };
  const target = prepareTarget(family, routingCandidate, analysis, candidate.discoveryCandidateId, routeSource);
  return target ? { target, reason: null } : { target: null, reason: "not_preparable" };
}

/** Plans all supplied linked rows without sorting or fetching additional candidates. */
export function planDiscoveryRunRegistrationContractAudit(
  candidates: DiscoveryRunLinkedAuditCandidate[],
  options: { maxCandidates: number }
): DiscoveryRunRegistrationContractAuditPlan {
  if (!Number.isInteger(options.maxCandidates) || options.maxCandidates < 1) throw new Error("maxCandidates must be a positive integer");
  const skipped = emptySkips();
  const routed: Partial<Record<DiscoveryRunRegistrationContractFamily, number>> = {};
  const eligible: DiscoveryRunRegistrationContractAuditTarget[] = [];
  for (const candidate of candidates) {
    const routedCandidate = routeDiscoveryRunRegistrationContractCandidate(candidate);
    if (!routedCandidate.target) {
      skipped[routedCandidate.reason!] += 1;
      continue;
    }
    eligible.push(routedCandidate.target);
    routed[routedCandidate.target.family] = (routed[routedCandidate.target.family] ?? 0) + 1;
  }
  return { targets: eligible.slice(0, options.maxCandidates), skipped, routed };
}

/**
 * Routes an historical `added` intake row without inventing a DiscoveryRun.
 * A newest linked engine remains authoritative, including an unsupported
 * label; safe URL routing is used only when no linked engine exists.
 */
export function routeHistoricalAddedRegistrationContractCandidate(
  candidate: HistoricalAddedRegistrationContractAuditCandidate
): { target: DiscoveryRunRegistrationContractAuditTarget | null; reason: DiscoveryRunRegistrationContractAuditSkipReason | null } {
  const newest = newestLinkedDiscoveryEngine(candidate.discoveryCandidates);
  return routeDiscoveryRunRegistrationContractCandidate({
    discoveryCandidateId: newest?.id ?? null,
    discoveryEngine: newest?.engine ?? null,
    intakeCandidate: candidate
  });
}

/** Plans a bounded historical batch while preserving the strict shared routing rules. */
export function planHistoricalAddedRegistrationContractAudit(
  candidates: HistoricalAddedRegistrationContractAuditCandidate[],
  options: { maxCandidates: number }
): DiscoveryRunRegistrationContractAuditPlan {
  return planDiscoveryRunRegistrationContractAudit(
    candidates.map((candidate) => {
      const newest = newestLinkedDiscoveryEngine(candidate.discoveryCandidates);
      return {
        discoveryCandidateId: newest?.id ?? null,
        discoveryEngine: newest?.engine ?? null,
        intakeCandidate: candidate
      };
    }),
    options
  );
}

/** The only Prisma surface used while applying a proven exact contract. */
export type RegistrationContractAuditPrisma = Pick<PrismaClient, "$transaction" | "siteIntakeCandidate" | "siteObservation">;
export type HistoricalAddedRegistrationContractAuditPrisma = RegistrationContractAuditPrisma;

/** Injectable Prisma surface so the discovery service can invoke this without a CLI process. */
export type DiscoveryRunRegistrationContractAuditPrisma = RegistrationContractAuditPrisma & Pick<PrismaClient, "discoveryRun" | "discoveryCandidate" | "siteObservation">;

export interface RegistrationContractAuditExecutionOptions {
  concurrency: number;
  timeoutMs: number;
  settleMs: number;
  signal?: AbortSignal;
}

export interface DiscoveryRunRegistrationContractAuditOptions extends RegistrationContractAuditExecutionOptions {
  runId: string;
  /** Defaults to false: a dry run cannot open a browser or write analysis. */
  execute?: boolean;
  maxCandidates: number;
}

export interface HistoricalAddedRegistrationContractAuditOptions extends RegistrationContractAuditExecutionOptions {
  /** Defaults to false: a dry run cannot open a browser or write analysis. */
  execute?: boolean;
  /**
   * Explicit intake ids are mandatory in execute mode. This keeps a canary
   * audit from ever widening into a cursor scan because of a missing or
   * misspelled environment variable. The bound is intentionally small.
   */
  candidateIds?: string[];
  /** The `SiteIntakeCandidate.id` cursor from the last completed raw batch. */
  cursor?: string | null;
  /** Raw added rows per batch. This intentionally never exceeds 100. */
  batchSize: number;
  /** Stable ID for all immutable observations emitted by one CLI run. */
  runId: string;
}

/** Parses the intentionally narrow CLI selector without accepting blanks or broad wildcards. */
export function parseHistoricalAddedRegistrationContractCandidateIds(value: string | undefined): string[] | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const candidateIds = value.split(",").map((id) => id.trim());
  validateExplicitHistoricalCandidateIds(candidateIds);
  return candidateIds;
}

export interface DiscoveryRunRegistrationContractFamilyReport {
  prepared: number;
  inspected: number;
  observed: number;
  persisted: number;
  reasons: Record<string, number>;
}

/**
 * Candidate-level conclusion safe for the DiscoveryService to consume after
 * an execute-mode audit. `finalFailure` is false for browser failures and
 * optimistic-lock races, so those rows remain eligible for a later retry.
 */
export interface DiscoveryRunRegistrationContractCandidateOutcome {
  reason: string | null;
  exactContractProved: boolean;
  persisted: number;
  transient: boolean;
  finalFailure: boolean;
}

export interface DiscoveryRunRegistrationContractAuditResult {
  mode: "dry_run" | "execute";
  discoveryRunId: string;
  pool: {
    linkedAddedLoaded: number;
    truncated: boolean;
    planned: number;
    skipped: Record<DiscoveryRunRegistrationContractAuditSkipReason, number>;
  };
  families: Partial<Record<DiscoveryRunRegistrationContractFamily, DiscoveryRunRegistrationContractFamilyReport>>;
  /** Empty in dry-run mode because no browser conclusion has been observed. */
  candidateOutcomes: Record<string, DiscoveryRunRegistrationContractCandidateOutcome>;
  bounds: Pick<DiscoveryRunRegistrationContractAuditOptions, "maxCandidates" | "concurrency">;
  safety: {
    execute: boolean;
    navigation: "GET only";
    formFills: 0;
    formSubmissions: 0;
    accountsCreated: 0;
    registrationJobsQueued: 0;
    captchaProviderCalls: 0;
    promotions: 0;
    placementWrites: 0;
    analysisWrites: false | "proven exact contract only; updatedAt guarded";
  };
}

export interface HistoricalAddedRegistrationContractAuditResult {
  mode: "dry_run" | "execute";
  cursor: {
    current: string | null;
    next: string | null;
    complete: boolean;
  };
  pool: {
    addedLoaded: number;
    truncated: boolean;
    planned: number;
    skipped: Record<DiscoveryRunRegistrationContractAuditSkipReason, number>;
  };
  families: Partial<Record<DiscoveryRunRegistrationContractFamily, DiscoveryRunRegistrationContractFamilyReport>>;
  bounds: Pick<HistoricalAddedRegistrationContractAuditOptions, "batchSize" | "concurrency">;
  safety: DiscoveryRunRegistrationContractAuditResult["safety"];
}

type AuditObservers = {
  wordpress_buddypress?: BrowserWordpressBuddyPressContractObserver;
  discourse?: BrowserDiscourseContractObserver;
  nodebb?: BrowserNodebbContractObserver;
  drupal?: BrowserDrupalContractObserver;
  elgg?: BrowserElggContractObserver;
  phpbb_xenforo?: BrowserPhpbbXenforoContractObserver;
  smf_dle?: BrowserSmfDleContractObserver;
  mybb_discuz?: BrowserMybbDiscuzContractObserver;
  ossn_socialengine?: BrowserOssnSocialEngineContractObserver;
  generic?: BrowserGenericContractObserver;
};

type BrowserAuditEvidence = { observedUrl: string; observedAt: string };
type AuditOutcome = {
  inspected: number;
  observed: number;
  persisted: number;
  exactContractProved: boolean;
  finalUrl: string | null;
  observedAt: string | null;
  /** Redacted numerical page-shape evidence only; never raw observer output. */
  evidence?: SafeRegistrationObservationEvidence | null;
  /** True only when this exact observation was committed with its contract. */
  observationPersisted?: boolean;
  observationId?: string | null;
  reason?: string;
};

type RegistrationContractAuditObservationCorrelation =
  | { kind: "discovery_run"; discoveryRunId: string }
  | { kind: "historical_added"; runId: string; cursor: string | null; nextCursor: string | null };

export interface RegistrationContractAuditTargetOutcome extends AuditOutcome {
  target: DiscoveryRunRegistrationContractAuditTarget;
}

export interface RegistrationContractAuditExecutionResult {
  families: Partial<Record<DiscoveryRunRegistrationContractFamily, DiscoveryRunRegistrationContractFamilyReport>>;
  outcomes: RegistrationContractAuditTargetOutcome[];
}

/**
 * Audit one explicit DiscoveryRun after candidates have been linked to intake.
 * It loads only linked rows currently in `added`, opens GET-only observers,
 * and stores an analysis update solely when a strict family classifier proves
 * a current contract. Execute mode additionally appends one immutable
 * observation per inspected target. It never fills or submits a form, creates an account,
 * calls a CAPTCHA provider, queues a job, promotes a candidate, or writes a
 * placement. The `updatedAt` predicate leaves a concurrently changed intake
 * row untouched.
 */
export async function auditDiscoveryRunRegistrationContracts(
  prisma: DiscoveryRunRegistrationContractAuditPrisma,
  options: DiscoveryRunRegistrationContractAuditOptions
): Promise<DiscoveryRunRegistrationContractAuditResult> {
  validateAuditOptions(options);
  throwIfAuditAborted(options.signal);
  const run = await prisma.discoveryRun.findUnique({ where: { id: options.runId }, select: { id: true } });
  if (!run) throw new Error("DiscoveryRun was not found");
  const rows = await prisma.discoveryCandidate.findMany({
    where: { runId: options.runId, siteIntakeCandidate: { is: { status: "added" } } },
    select: {
      id: true,
      engine: true,
      siteIntakeCandidate: { select: { id: true, domain: true, url: true, status: true, analysis: true, updatedAt: true } }
    },
    orderBy: { id: "asc" },
    take: options.maxCandidates + 1
  });
  const poolTruncated = rows.length > options.maxCandidates;
  const linked = rows.slice(0, options.maxCandidates).flatMap((row) => row.siteIntakeCandidate ? [{
    discoveryCandidateId: row.id,
    discoveryEngine: row.engine,
    intakeCandidate: row.siteIntakeCandidate
  }] : []);
  const plan = planDiscoveryRunRegistrationContractAudit(linked, { maxCandidates: options.maxCandidates });
  const base = {
    discoveryRunId: options.runId,
    pool: { linkedAddedLoaded: linked.length, truncated: poolTruncated, planned: plan.targets.length, skipped: plan.skipped },
    bounds: { maxCandidates: options.maxCandidates, concurrency: options.concurrency }
  };
  if (options.execute !== true) {
    return {
      mode: "dry_run",
      ...base,
      families: initialFamilyReport(plan.targets),
      candidateOutcomes: {},
      safety: auditSafety(false)
    };
  }
  throwIfAuditAborted(options.signal);
  const audit = await auditRegistrationContractAuditTargets(prisma, plan.targets, options, {
    kind: "discovery_run",
    discoveryRunId: options.runId
  });
  throwIfAuditAborted(options.signal);
  await appendDiscoveryRunRegistrationContractObservations(prisma, audit.outcomes, {
    discoveryRunId: options.runId
  }, options.signal);
  return {
    mode: "execute",
    ...base,
    families: audit.families,
    candidateOutcomes: buildDiscoveryRunCandidateOutcomes(linked, audit.outcomes),
    safety: auditSafety(true)
  };
}

/**
 * Audits a pre-routed family plan with the existing GET-only browser
 * observers. This is shared by DiscoveryRun and historical intake callers;
 * it performs no selection and never creates discovery, registration, CAPTCHA,
 * job, promotion, or placement records.
 */
export async function auditRegistrationContractAuditTargets(
  prisma: RegistrationContractAuditPrisma,
  targets: DiscoveryRunRegistrationContractAuditTarget[],
  options: RegistrationContractAuditExecutionOptions,
  observationCorrelation: RegistrationContractAuditObservationCorrelation
): Promise<RegistrationContractAuditExecutionResult> {
  validateAuditExecutionOptions(options);
  throwIfAuditAborted(options.signal);
  const families = initialFamilyReport(targets);
  const outcomes: RegistrationContractAuditTargetOutcome[] = [];
  if (targets.length === 0) return { families, outcomes };
  const observers = await createAuditObservers(targets, options);
  try {
    throwIfAuditAborted(options.signal);
    for (let offset = 0; offset < targets.length; offset += options.concurrency) {
      throwIfAuditAborted(options.signal);
      const group = targets.slice(offset, offset + options.concurrency);
      const settled = await Promise.allSettled(group.map((target) => auditTarget(prisma, target, observers, observationCorrelation, options.signal)));
      throwIfAuditAborted(options.signal);
      for (let index = 0; index < settled.length; index += 1) {
        const target = group[index]!;
        const family = families[target.family]!;
        const result = settled[index]!;
        if (result.status === "rejected") {
          family.inspected += 1;
          increment(family.reasons, "observer_error");
          outcomes.push({ target, ...auditSkipped("observer_error") });
          continue;
        }
        family.inspected += result.value.inspected;
        family.observed += result.value.observed;
        family.persisted += result.value.persisted;
        if (result.value.reason) increment(family.reasons, result.value.reason);
        outcomes.push({ target, ...result.value });
      }
    }
  } finally {
    try {
      await closeAuditObservers(observers);
    } catch (error) {
      // Browser cleanup must not replace the run's cancellation result. For a
      // live run, the AbortError is the durable control-plane conclusion.
      if (!options.signal?.aborted) throw error;
    }
  }
  return { families, outcomes };
}

/**
 * Converts both routed browser outcomes and routing rejections into one
 * candidate-keyed result. This deliberately happens only after execution:
 * dry runs have no browser facts and must not be used for automatic removal.
 *
 * A candidate can be linked to more than one discovery row. Merging is
 * conservative: any transient member wins over a final failure, and any
 * proven contract wins over a failure. That prevents an automatic status
 * change while a second observation still needs retrying.
 */
function buildDiscoveryRunCandidateOutcomes(
  linked: DiscoveryRunLinkedAuditCandidate[],
  outcomes: RegistrationContractAuditTargetOutcome[]
): Record<string, DiscoveryRunRegistrationContractCandidateOutcome> {
  const outcomesByTarget = new Map(outcomes.map((outcome) => [auditTargetKey(outcome.target), outcome]));
  const result: Record<string, DiscoveryRunRegistrationContractCandidateOutcome> = {};
  for (const candidate of linked) {
    const routed = routeDiscoveryRunRegistrationContractCandidate(candidate);
    const current = routed.target
      ? candidateOutcomeFromAuditOutcome(outcomesByTarget.get(auditTargetKey(routed.target)))
      : candidateOutcomeFromRoutingReason(routed.reason);
    const candidateId = candidate.intakeCandidate.id;
    result[candidateId] = result[candidateId]
      ? mergeCandidateOutcomes(result[candidateId], current)
      : current;
  }
  return result;
}

function auditTargetKey(target: DiscoveryRunRegistrationContractAuditTarget) {
  return `${target.preparation.candidateId}\u0000${target.discoveryCandidateId ?? ""}`;
}

function candidateOutcomeFromAuditOutcome(
  outcome: RegistrationContractAuditTargetOutcome | undefined
): DiscoveryRunRegistrationContractCandidateOutcome {
  if (!outcome) {
    return { reason: "observer_error", exactContractProved: false, persisted: 0, transient: true, finalFailure: false };
  }
  const reason = outcome.reason ?? null;
  const transient = isTransientAuditReason(reason) || (outcome.exactContractProved && outcome.persisted === 0);
  return {
    reason,
    exactContractProved: outcome.exactContractProved,
    persisted: outcome.persisted,
    transient,
    finalFailure: !outcome.exactContractProved && !transient
  };
}

function candidateOutcomeFromRoutingReason(
  reason: DiscoveryRunRegistrationContractAuditSkipReason | null
): DiscoveryRunRegistrationContractCandidateOutcome {
  return {
    reason: reason ?? "not_preparable",
    exactContractProved: false,
    persisted: 0,
    transient: false,
    finalFailure: true
  };
}

function mergeCandidateOutcomes(
  left: DiscoveryRunRegistrationContractCandidateOutcome,
  right: DiscoveryRunRegistrationContractCandidateOutcome
): DiscoveryRunRegistrationContractCandidateOutcome {
  const exactContractProved = left.exactContractProved || right.exactContractProved;
  const transient = left.transient || right.transient;
  const persisted = left.persisted + right.persisted;
  const preferredReason = transient
    ? (left.transient ? left.reason : right.reason)
    : exactContractProved
      ? null
      : (left.reason ?? right.reason);
  return {
    reason: preferredReason,
    exactContractProved,
    persisted,
    transient,
    finalFailure: !exactContractProved && !transient
  };
}

function isTransientAuditReason(reason: string | null) {
  return reason === "observer_error" || reason === "http_error" || reason === "updated_during_audit";
}

/**
 * Audits one bounded page of historical `SiteIntakeCandidate status=added`
 * rows. Cursor advancement follows raw intake ids, including rows that are
 * safely skipped, so a resume cannot loop forever on unsupported history.
 * The query reads only the newest linked non-null discovery engine; absent
 * engine evidence is intentionally routed only by the safe URL fallback.
 */
export async function auditHistoricalAddedRegistrationContracts(
  prisma: HistoricalAddedRegistrationContractAuditPrisma,
  options: HistoricalAddedRegistrationContractAuditOptions
): Promise<HistoricalAddedRegistrationContractAuditResult> {
  validateHistoricalAuditOptions(options);
  const explicitCandidateIds = options.candidateIds?.map((id) => id.trim());
  const rows = await prisma.siteIntakeCandidate.findMany({
    where: {
      status: "added",
      ...(explicitCandidateIds
        ? { id: { in: explicitCandidateIds } }
        : options.cursor
          ? { id: { gt: options.cursor } }
          : {})
    },
    select: {
      id: true,
      domain: true,
      url: true,
      status: true,
      analysis: true,
      updatedAt: true,
      discoveryCandidates: {
        where: { engine: { not: null } },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: 1,
        select: { id: true, engine: true, updatedAt: true }
      }
    },
    orderBy: { id: "asc" },
    take: explicitCandidateIds ? explicitCandidateIds.length : options.batchSize + 1
  });
  const truncated = explicitCandidateIds ? false : rows.length > options.batchSize;
  const candidates = (explicitCandidateIds ? rows : rows.slice(0, options.batchSize)) as HistoricalAddedRegistrationContractAuditCandidate[];
  const plan = planHistoricalAddedRegistrationContractAudit(candidates, { maxCandidates: options.batchSize });
  const nextCursor = explicitCandidateIds ? null : candidates.at(-1)?.id ?? null;
  const base = {
    cursor: {
      current: options.cursor?.trim() || null,
      next: nextCursor,
      complete: !truncated
    },
    pool: {
      addedLoaded: candidates.length,
      truncated,
      planned: plan.targets.length,
      skipped: plan.skipped
    },
    bounds: { batchSize: options.batchSize, concurrency: options.concurrency }
  };
  if (options.execute !== true) {
    return { mode: "dry_run", ...base, families: initialFamilyReport(plan.targets), safety: auditSafety(false) };
  }
  const audit = await auditRegistrationContractAuditTargets(prisma, plan.targets, options, {
    kind: "historical_added",
    runId: options.runId,
    cursor: base.cursor.current,
    nextCursor: base.cursor.next
  });
  throwIfAuditAborted(options.signal);
  await appendHistoricalAddedRegistrationContractObservations(prisma, audit.outcomes, {
    runId: options.runId,
    cursor: base.cursor.current,
    nextCursor: base.cursor.next
  }, options.signal);
  return {
    mode: "execute",
    ...base,
    families: audit.families,
    safety: auditSafety(true)
  };
}

async function createAuditObservers(
  targets: DiscoveryRunRegistrationContractAuditTarget[],
  options: Pick<DiscoveryRunRegistrationContractAuditOptions, "timeoutMs" | "settleMs">
): Promise<AuditObservers> {
  const families = new Set(targets.map((target) => target.family));
  return {
    wordpress_buddypress: families.has("wordpress_buddypress") ? await createBrowserWordpressBuddyPressContractObserver(options) : undefined,
    discourse: families.has("discourse") ? await createBrowserDiscourseContractObserver(options) : undefined,
    nodebb: families.has("nodebb") ? await createBrowserNodebbContractObserver(options) : undefined,
    drupal: families.has("drupal") ? await createBrowserDrupalContractObserver(options) : undefined,
    elgg: families.has("elgg") ? await createBrowserElggContractObserver(options) : undefined,
    phpbb_xenforo: families.has("phpbb_xenforo") ? await createBrowserPhpbbXenforoContractObserver(options) : undefined,
    smf_dle: families.has("smf_dle") ? await createBrowserSmfDleContractObserver(options) : undefined,
    mybb_discuz: families.has("mybb_discuz") ? await createBrowserMybbDiscuzContractObserver(options) : undefined,
    ossn_socialengine: families.has("ossn_socialengine") ? await createBrowserOssnSocialEngineContractObserver(options) : undefined,
    generic: families.has("generic") ? await createBrowserGenericContractObserver(options) : undefined
  };
}

async function auditTarget(
  prisma: RegistrationContractAuditPrisma,
  target: DiscoveryRunRegistrationContractAuditTarget,
  observers: AuditObservers,
  observationCorrelation: RegistrationContractAuditObservationCorrelation,
  signal?: AbortSignal
): Promise<AuditOutcome> {
  throwIfAuditAborted(signal);
  switch (target.family) {
    case "wordpress_buddypress": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.wordpress_buddypress, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyWordpressBuddyPressRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeWordpressBuddyPressRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "discourse": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.discourse, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyDiscourseStandardRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeDiscourseStandardRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "nodebb": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.nodebb, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyNodebbRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistNodebbAuditContractWithObservation(
        prisma,
        target,
        classified.contract,
        result.observation,
        observationCorrelation,
        signal
      );
    }
    case "drupal": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.drupal, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyDrupalRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeDrupalRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "elgg": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.elgg, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyElggRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeElggRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "phpbb_xenforo": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.phpbb_xenforo, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyPhpbbXenforoRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergePhpbbXenforoRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "smf_dle": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.smf_dle, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifySmfDleRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeSmfDleBrowserRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "mybb_discuz": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.mybb_discuz, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyMybbDiscuzRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeMybbDiscuzBrowserRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "ossn_socialengine": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.ossn_socialengine, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyOssnSocialEngineRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeOssnSocialEngineBrowserContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
    case "generic": {
      const result = await raceAuditCancellation(requiredAuditObserver(observers.generic, target.family).observe(target.preparation), signal);
      if (!result.observation) return auditSkipped(result.reason);
      const classified = classifyGenericRegistrationObservation(target.preparation, result.observation);
      if (!classified.contract) return auditObservedSkip(classified.reason, result.observation);
      return persistAuditContract(prisma, target, mergeGenericExactRegistrationContract(target.preparation.analysis, classified.contract), result.observation, signal);
    }
  }
}

async function persistAuditContract(
  prisma: RegistrationContractAuditPrisma,
  target: DiscoveryRunRegistrationContractAuditTarget,
  analysis: Record<string, unknown> | null,
  evidence: BrowserAuditEvidence,
  signal?: AbortSignal
): Promise<AuditOutcome> {
  if (!analysis) return auditObservedSkip("invalid", evidence);
  throwIfAuditAborted(signal);
  const update = await prisma.siteIntakeCandidate.updateMany({
    where: { id: target.preparation.candidateId, status: "added", updatedAt: target.preparation.updatedAt },
    data: { analysis: analysis as Prisma.InputJsonValue }
  });
  return update.count === 1
    ? auditExactContract(evidence, 1)
    : { ...auditExactContract(evidence, 0), reason: "updated_during_audit" };
}

class AuditCandidateUpdatedError extends Error {}

/**
 * NodeBB is executable immediately after this backfill, so its immutable
 * structural observation and typed contract are committed in one database
 * transaction. The contract stores the returned observation id/hash; an
 * optimistic-lock miss rolls both writes back and a retry starts cleanly.
 */
async function persistNodebbAuditContractWithObservation(
  prisma: RegistrationContractAuditPrisma,
  target: Extract<DiscoveryRunRegistrationContractAuditTarget, { family: "nodebb" }>,
  contract: ObservedNodebbStandardRegistrationContract,
  browserEvidence: BrowserAuditEvidence,
  correlation: RegistrationContractAuditObservationCorrelation,
  signal?: AbortSignal
): Promise<AuditOutcome> {
  throwIfAuditAborted(signal);
  const evidence = safeRegistrationObservationEvidence(browserEvidence);
  if (!evidence?.observationHash) return auditObservedSkip("invalid", browserEvidence);
  const exactOutcome = auditExactContract(browserEvidence, 1);
  const record = correlation.kind === "historical_added"
    ? buildHistoricalAddedRegistrationContractObservations([{ target, ...exactOutcome }], {
        runId: correlation.runId,
        cursor: correlation.cursor,
        nextCursor: correlation.nextCursor
      })[0]
    : buildDiscoveryRunRegistrationContractObservations([{ target, ...exactOutcome }], {
        discoveryRunId: correlation.discoveryRunId
      })[0];
  if (!record || record.observationHash !== evidence.observationHash) {
    return auditObservedSkip("invalid", browserEvidence);
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      throwIfAuditAborted(signal);
      const observation = await tx.siteObservation.create({
        data: record,
        select: { id: true, observationHash: true, analyzerVersion: true }
      });
      if (
        !/^[A-Za-z0-9_-]{1,191}$/.test(observation.id) ||
        observation.analyzerVersion !== record.analyzerVersion ||
        !observation.observationHash || observation.observationHash !== evidence.observationHash
      ) {
        throw new Error("nodebb_observation_hash_mismatch");
      }
      const analysis = mergeNodebbStandardRegistrationContract(target.preparation.analysis, contract, {
        observationId: observation.id,
        observationHash: observation.observationHash,
        analyzerVersion: observation.analyzerVersion as "historical-added-registration-contract-audit-v1" | "discovery-run-registration-contract-audit-v1"
      });
      if (!analysis) throw new Error("nodebb_contract_merge_failed");
      const update = await tx.siteIntakeCandidate.updateMany({
        where: { id: target.preparation.candidateId, status: "added", updatedAt: target.preparation.updatedAt },
        data: { analysis: analysis as unknown as Prisma.InputJsonValue }
      });
      if (update.count !== 1) throw new AuditCandidateUpdatedError("updated_during_audit");
      return observation;
    });
    return { ...exactOutcome, observationPersisted: true, observationId: created.id };
  } catch (error) {
    if (error instanceof AuditCandidateUpdatedError) {
      return { ...auditExactContract(browserEvidence, 0), reason: "updated_during_audit" };
    }
    throw error;
  }
}

function initialFamilyReport(targets: DiscoveryRunRegistrationContractAuditTarget[]) {
  const report: Partial<Record<DiscoveryRunRegistrationContractFamily, DiscoveryRunRegistrationContractFamilyReport>> = {};
  for (const target of targets) {
    const current = report[target.family] ?? { prepared: 0, inspected: 0, observed: 0, persisted: 0, reasons: {} };
    current.prepared += 1;
    report[target.family] = current;
  }
  return report;
}

function requiredAuditObserver<T>(observer: T | undefined, family: string): T {
  if (!observer) throw new Error(`missing observer for ${family}`);
  return observer;
}
function auditSkipped(reason: string | null): AuditOutcome {
  return {
    inspected: 1,
    observed: 0,
    persisted: 0,
    exactContractProved: false,
    finalUrl: null,
    observedAt: null,
    evidence: null,
    reason: reason ?? "invalid"
  };
}
function auditObservedSkip(reason: string | null, evidence: BrowserAuditEvidence): AuditOutcome {
  return {
    inspected: 1,
    observed: 1,
    persisted: 0,
    exactContractProved: false,
    finalUrl: safeObservationUrl(evidence.observedUrl),
    observedAt: safeObservationTime(evidence.observedAt),
    evidence: safeRegistrationObservationEvidence(evidence),
    reason: reason ?? "invalid"
  };
}
function auditExactContract(evidence: BrowserAuditEvidence, persisted: number): AuditOutcome {
  return {
    inspected: 1,
    observed: 1,
    persisted,
    exactContractProved: true,
    finalUrl: safeObservationUrl(evidence.observedUrl),
    observedAt: safeObservationTime(evidence.observedAt),
    evidence: safeRegistrationObservationEvidence(evidence)
  };
}
function increment(values: Record<string, number>, key: string) { values[key] = (values[key] ?? 0) + 1; }
async function closeAuditObservers(observers: AuditObservers) {
  const active = Object.values(observers).filter(Boolean) as Array<{ close(): Promise<void> }>;
  await Promise.all(active.map((observer) => observer.close()));
}

export function buildHistoricalAddedRegistrationContractObservations(
  outcomes: RegistrationContractAuditTargetOutcome[],
  correlation: { runId: string; cursor: string | null; nextCursor: string | null }
): SiteObservationAppendData[] {
  return outcomes.map(({ target, ...outcome }) => buildSiteObservationAppendData({
    candidateId: target.preparation.candidateId,
    stage: "historical_added_registration_contract_audit",
    outcome: outcome.exactContractProved ? "exact_contract_proved" : "exact_contract_not_proved",
    reason: outcome.exactContractProved ? null : boundedObservationReason(outcome.reason),
    observedAt: outcome.observedAt ?? undefined,
    analyzerVersion: "historical-added-registration-contract-audit-v1",
    sourceUrl: safeObservationSourceUrl(target.preparation.candidateUrl),
    finalUrl: safeObservationUrl(outcome.finalUrl),
    ...auditObservationEvidenceData(outcome.evidence ?? null),
    facts: {
      family: target.family,
      routeSource: target.routeSource,
      analyzer: "historical-added-registration-contract-audit-v1",
      historicalAuditRunId: correlation.runId,
      cursor: correlation.cursor,
      nextCursor: correlation.nextCursor,
      discoveryCandidateId: target.discoveryCandidateId,
      ...auditObservationEvidenceFacts(outcome.evidence ?? null)
    }
  }));
}

/**
 * Produces one append-only discovery-audit record for every browser target.
 * This is intentionally a compact factual record: it correlates the result
 * to both the DiscoveryRun and DiscoveryCandidate without duplicating the
 * mutable candidate analysis or changing audit semantics.
 */
export function buildDiscoveryRunRegistrationContractObservations(
  outcomes: RegistrationContractAuditTargetOutcome[],
  correlation: { discoveryRunId: string }
): SiteObservationAppendData[] {
  return outcomes.map(({ target, ...outcome }) => buildSiteObservationAppendData({
    candidateId: target.preparation.candidateId,
    stage: "discovery_run_registration_contract_audit",
    outcome: outcome.exactContractProved ? "exact_contract_proved" : "exact_contract_not_proved",
    reason: outcome.reason ? boundedObservationReason(outcome.reason) : null,
    observedAt: outcome.observedAt ?? undefined,
    analyzerVersion: "discovery-run-registration-contract-audit-v1",
    sourceUrl: safeObservationSourceUrl(target.preparation.candidateUrl),
    finalUrl: safeObservationUrl(outcome.finalUrl),
    ...auditObservationEvidenceData(outcome.evidence ?? null),
    facts: {
      analyzer: "discovery-run-registration-contract-audit-v1",
      discoveryRunId: correlation.discoveryRunId,
      discoveryCandidateId: target.discoveryCandidateId,
      family: target.family,
      routeSource: target.routeSource,
      inspected: outcome.inspected,
      observed: outcome.observed,
      persisted: outcome.persisted,
      exactContractProved: outcome.exactContractProved,
      ...auditObservationEvidenceFacts(outcome.evidence ?? null)
    }
  }));
}

function auditObservationEvidenceData(evidence: SafeRegistrationObservationEvidence | null) {
  if (!evidence) return {};
  return {
    evidenceVersion: evidence.evidenceVersion,
    formCount: evidence.formCount,
    fieldCount: evidence.fieldCount,
    fieldCounts: evidence.fieldCounts,
    observationHash: evidence.observationHash
  };
}

function auditObservationEvidenceFacts(evidence: SafeRegistrationObservationEvidence | null) {
  if (!evidence) return {};
  return {
    observationEvidenceVersion: evidence.evidenceVersion,
    observationHashKind: "sha256:normalized-registration-form-shape-v1",
    captchaDetected: evidence.captchaDetected,
    botChallengeDetected: evidence.botChallengeDetected
  };
}

async function appendDiscoveryRunRegistrationContractObservations(
  prisma: DiscoveryRunRegistrationContractAuditPrisma,
  outcomes: RegistrationContractAuditTargetOutcome[],
  correlation: { discoveryRunId: string },
  signal?: AbortSignal
) {
  const records = buildDiscoveryRunRegistrationContractObservations(
    outcomes.filter((outcome) => outcome.observationPersisted !== true),
    correlation
  );
  throwIfAuditAborted(signal);
  if (records.length) await prisma.siteObservation.createMany({ data: records });
}

async function appendHistoricalAddedRegistrationContractObservations(
  prisma: HistoricalAddedRegistrationContractAuditPrisma,
  outcomes: RegistrationContractAuditTargetOutcome[],
  correlation: { runId: string; cursor: string | null; nextCursor: string | null },
  signal?: AbortSignal
) {
  const records = buildHistoricalAddedRegistrationContractObservations(
    outcomes.filter((outcome) => outcome.observationPersisted !== true),
    correlation
  );
  throwIfAuditAborted(signal);
  if (records.length) await prisma.siteObservation.createMany({ data: records });
}

function validateAuditOptions(options: DiscoveryRunRegistrationContractAuditOptions) {
  if (!options.runId.trim()) throw new Error("runId is required");
  if (!Number.isInteger(options.maxCandidates) || options.maxCandidates < 1 || options.maxCandidates > 500) throw new Error("maxCandidates must be integer 1..500");
  validateAuditExecutionOptions(options);
}
function validateHistoricalAuditOptions(options: HistoricalAddedRegistrationContractAuditOptions) {
  if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 100) throw new Error("batchSize must be integer 1..100");
  if (options.execute === true && !options.candidateIds?.length) throw new Error("execute requires explicit candidateIds");
  if (options.candidateIds !== undefined) {
    const normalized = validateExplicitHistoricalCandidateIds(options.candidateIds);
    if (options.cursor !== undefined && options.cursor !== null) throw new Error("cursor cannot be combined with candidateIds");
    if (options.batchSize < normalized.length) throw new Error("batchSize must be at least candidateIds length");
  }
  if (options.cursor !== undefined && options.cursor !== null && !options.cursor.trim()) throw new Error("cursor must be a non-empty intake candidate id");
  if (!options.runId.trim()) throw new Error("runId is required");
  validateAuditExecutionOptions(options);
}

function validateExplicitHistoricalCandidateIds(candidateIds: string[]): string[] {
  if (!Array.isArray(candidateIds) || candidateIds.length < 1 || candidateIds.length > 10) {
    throw new Error("candidateIds must contain 1..10 explicit intake candidate ids");
  }
  const normalized = candidateIds.map((id) => typeof id === "string" ? id.trim() : "");
  if (normalized.some((id) => !/^[A-Za-z0-9_-]{1,191}$/.test(id))) throw new Error("candidateIds contains an invalid intake candidate id");
  if (new Set(normalized).size !== normalized.length) throw new Error("candidateIds must be unique");
  return normalized;
}
function validateAuditExecutionOptions(options: RegistrationContractAuditExecutionOptions) {
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 4) throw new Error("concurrency must be integer 1..4");
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 5_000 || options.timeoutMs > 30_000) throw new Error("timeoutMs must be integer 5000..30000");
  if (!Number.isInteger(options.settleMs) || options.settleMs < 0 || options.settleMs > 3_000) throw new Error("settleMs must be integer 0..3000");
}

function throwIfAuditAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("discovery_run_cancelled");
  error.name = "AbortError";
  throw error;
}

async function raceAuditCancellation<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAuditAborted(signal);
  if (!signal) return promise;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => {
          const error = new Error("discovery_run_cancelled");
          error.name = "AbortError";
          reject(error);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      })
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function auditSafety(execute: boolean): DiscoveryRunRegistrationContractAuditResult["safety"] {
  return { execute, navigation: "GET only", formFills: 0, formSubmissions: 0, accountsCreated: 0, registrationJobsQueued: 0, captchaProviderCalls: 0, promotions: 0, placementWrites: 0, analysisWrites: execute ? "proven exact contract only; updatedAt guarded" : false };
}

function prepareTarget(
  family: DiscoveryRunRegistrationContractFamily,
  candidate: DiscoveryRunLinkedIntakeCandidate,
  originalAnalysis: Record<string, unknown>,
  discoveryCandidateId: string | null,
  routeSource: DiscoveryRunRegistrationContractRouteSource
): DiscoveryRunRegistrationContractAuditTarget | null {
  switch (family) {
    case "wordpress_buddypress": {
      const preparation = prepareWordpressBuddyPressContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "discourse": {
      const preparation = prepareDiscourseContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "nodebb": {
      const preparation = prepareNodebbContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "drupal": {
      const preparation = prepareDrupalContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "elgg": {
      const preparation = prepareElggContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "phpbb_xenforo": {
      const preparation = preparePhpbbXenforoContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "smf_dle": {
      const preparation = prepareSmfDleContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "mybb_discuz": {
      const preparation = prepareMybbDiscuzContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "ossn_socialengine": {
      const preparation = prepareOssnSocialEngineContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
    case "generic": {
      const preparation = prepareGenericContractBackfillCandidate(candidate);
      return preparation ? { family, discoveryCandidateId, routeSource, preparation: restoreAnalysis(preparation, originalAnalysis) } : null;
    }
  }
}

function familyForDiscoveryEngine(engine: string): DiscoveryRunRegistrationContractFamily | null {
  if (["wordpress", "buddypress"].includes(engine)) return "wordpress_buddypress";
  if (engine === "discourse") return "discourse";
  if (engine === "nodebb") return "nodebb";
  if (engine === "drupal") return "drupal";
  if (engine === "elgg") return "elgg";
  if (["phpbb", "phpbb2", "xenforo"].includes(engine)) return "phpbb_xenforo";
  if (["smf", "datalife_engine"].includes(engine)) return "smf_dle";
  if (["mybb", "discuz"].includes(engine)) return "mybb_discuz";
  if (["ossn", "socialengine", "socialportala_socialengine"].includes(engine)) return "ossn_socialengine";
  if (["generic", "generic_comments"].includes(engine)) return "generic";
  return null;
}

/**
 * Browser preparation can precede any DiscoveryRun. Trust only the current
 * HTML analyzer's explicit NodeBB identity; a workbook label, page title,
 * URL or legacy admission fingerprint is not sufficient.
 */
function trustedCurrentIntakeEngine(analysis: Record<string, unknown>) {
  if (
    analysis.source !== "html_fetch" ||
    analysis.analyzer !== "mvp4_html_registration_map" ||
    canonicalEngineId(stringValue(analysis.engine)) !== "nodebb"
  ) return null;
  return "nodebb";
}

/**
 * An unsupported discovery label is never enough to select the generic
 * observer. The exception is deliberately tied to the persisted route record
 * made by `discovery-registration-route-resolver`: a same-host route that the
 * GET-only browser observed from the candidate's own entry page. Rechecking
 * the persisted map prevents an old route record from being used after a
 * later analysis update changed the route.
 *
 * This is routing evidence only. `prepareGenericContractBackfillCandidate`
 * still rejects CAPTCHA/bot claims and known-family markers, and the generic
 * observer must freshly prove exactly one safe form and a public surface.
 */
function hasStrictResolvedSameHostRegistrationRoute(
  intake: DiscoveryRunLinkedIntakeCandidate,
  analysis: Record<string, unknown>
) {
  const resolution = record(analysis.discoveryRegistrationRouteResolution);
  const map = record(analysis.registrationMap);
  if (!resolution || !map || map.mode !== "registration") return false;
  if (
    resolution.version !== 1 ||
    resolution.kind !== "browser_intake_same_host_registration_routes_v1" ||
    resolution.source !== "html_fetch" ||
    !stringValue(resolution.analyzer) ||
    !Array.isArray(resolution.evidence) ||
    !validResolutionTimestamp(resolution.observedAt) ||
    (resolution.httpStatus !== undefined && !validResolutionHttpStatus(resolution.httpStatus))
  ) return false;

  const candidate = safeUrl(intake.url);
  const resolvedCandidate = safeUrl(stringValue(resolution.candidateUrl));
  const entry = safeUrl(stringValue(resolution.entryUrl));
  const registration = safeUrl(stringValue(resolution.registrationUrl));
  const mappedRegistration = safeUrl(stringValue(map.registrationUrl));
  if (!candidate || !resolvedCandidate || !entry || !registration || !mappedRegistration) return false;
  if (
    !sameCanonicalUrl(candidate, resolvedCandidate) ||
    !sameStrictHost(candidate, entry) ||
    !sameStrictHost(candidate, registration) ||
    !sameCanonicalUrl(registration, mappedRegistration)
  ) return false;
  return true;
}

/**
 * A URL fallback deliberately recognises only signatures unique to a supported
 * family.  Broad paths such as `/register` and `/signup` are not treated as a
 * particular engine; a residual generic row may handle them after its own
 * exact DOM validation.
 */
function safeUrlFallbackFamily(
  intake: DiscoveryRunLinkedIntakeCandidate,
  analysis: Record<string, unknown>
): DiscoveryRunRegistrationContractFamily | null {
  const map = record(analysis.registrationMap);
  const registration = stringValue(map?.registrationUrl);
  const urls = [registration, intake.url].map(safeUrl).filter((url): url is URL => Boolean(url));
  for (const url of urls) {
    if ((/\/wp-login\.php$/i.test(url.pathname) && url.searchParams.get("action")?.toLowerCase() === "register") || /\/wp-signup\.php$/i.test(url.pathname)) return "wordpress_buddypress";
    if (/\/ucp\.php$/i.test(url.pathname) && url.searchParams.get("mode")?.toLowerCase() === "register") return "phpbb_xenforo";
    if (/\/member\.php$/i.test(url.pathname) && url.searchParams.get("action")?.toLowerCase() === "register") return "mybb_discuz";
    if (/\/member\.php$/i.test(url.pathname) && ["register", "registerinow"].includes(url.searchParams.get("mod")?.toLowerCase() ?? "")) return "mybb_discuz";
    if (/\/index\.php$/i.test(url.pathname) && ["register", "signup"].includes(url.searchParams.get("action")?.toLowerCase() ?? "")) return "smf_dle";
    if (/\/index\.php$/i.test(url.pathname) && url.searchParams.get("do")?.toLowerCase() === "register") return "smf_dle";
    if (!url.search && !url.hash && /\/user\/register$/i.test(url.pathname)) return "drupal";
  }
  // Generic is not a platform guess. It is allowed only when intake already
  // observed a same-site registration URL, and its observer will still reject
  // every non-exact form, CAPTCHA, redirect, or missing public surface.
  return map?.mode === "registration" && registration ? "generic" : null;
}

/** The exact fallback signatures above also identify the narrow adapter variant. */
function fallbackRoutingEngine(
  family: DiscoveryRunRegistrationContractFamily,
  intake: DiscoveryRunLinkedIntakeCandidate,
  analysis: Record<string, unknown>
) {
  const registration = safeUrl(stringValue(record(analysis.registrationMap)?.registrationUrl)) ?? safeUrl(intake.url);
  if (family === "wordpress_buddypress") return "wordpress";
  if (family === "phpbb_xenforo") return "phpbb";
  if (family === "smf_dle") return registration?.searchParams.get("do")?.toLowerCase() === "register" ? "datalife_engine" : "smf";
  if (family === "mybb_discuz") return registration?.searchParams.get("mod")?.toLowerCase().startsWith("register") ? "discuz" : "mybb";
  if (family === "drupal") return "drupal";
  return null;
}

function newestLinkedDiscoveryEngine(
  candidates: HistoricalAddedRegistrationContractAuditCandidate["discoveryCandidates"]
) {
  return [...(candidates ?? [])]
    .filter((candidate) => stringValue(candidate.engine))
    .sort((left, right) =>
      right.updatedAt.getTime() - left.updatedAt.getTime() || right.id.localeCompare(left.id)
    )[0] ?? null;
}

function restoreAnalysis<T extends { analysis: Record<string, unknown> }>(preparation: T, analysis: Record<string, unknown>): T {
  return { ...preparation, analysis };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function stringValue(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : null; }
function boundedObservationReason(value: string | undefined) {
  const text = stringValue(value);
  return text ? text.replace(/\s+/g, " ").slice(0, 160) : "invalid";
}
function safeObservationUrl(value: unknown) {
  const url = safeUrl(stringValue(value));
  if (!url) return null;
  // Registration routes legitimately use queries such as `mode=register`,
  // but a redirected page must never put a token, session id, or password in
  // the immutable evidence log. The exact form observer does not need those
  // values to explain an outcome.
  for (const key of [...url.searchParams.keys()]) {
    if (/(?:token|secret|password|auth|session|csrf|nonce|sid|code|key)/i.test(key)) {
      url.searchParams.delete(key);
    }
  }
  url.hash = "";
  return url.toString();
}
function safeObservationSourceUrl(value: string) {
  const url = safeObservationUrl(value);
  if (!url) throw new Error("candidate URL must be a safe absolute HTTP(S) URL");
  return url;
}
function safeObservationTime(value: unknown) {
  const parsed = typeof value === "string" ? new Date(value) : null;
  return parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}
function sameStrictHost(left: URL, right: URL) { return left.host.toLowerCase() === right.host.toLowerCase(); }
function sameCanonicalUrl(left: URL, right: URL) {
  const normalizedLeft = new URL(left.toString());
  const normalizedRight = new URL(right.toString());
  normalizedLeft.hash = "";
  normalizedRight.hash = "";
  return normalizedLeft.toString() === normalizedRight.toString();
}
function validResolutionTimestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(new Date(value).getTime());
}
function validResolutionHttpStatus(value: unknown) {
  return Number.isInteger(value) && Number(value) >= 100 && Number(value) <= 599;
}
function safeUrl(value: string | null): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url : null;
  } catch { return null; }
}
function emptySkips(): Record<DiscoveryRunRegistrationContractAuditSkipReason, number> {
  return { not_added: 0, missing_analysis: 0, unsupported_engine: 0, no_safe_family_route: 0, not_preparable: 0 };
}
