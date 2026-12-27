import { normalizeDomain } from "@veriflow/shared";
import { Prisma, PrismaClient, type PublicLinkClass, type Site, type SiteScenario } from "@prisma/client";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import {
  parseAuthenticatedPlacementCandidateId,
  parseSiteCheckRunId,
  parseSmokeScenarioId
} from "../worker/scenario-selection";
import {
  verifyPublicLink,
  type PublicLinkVerificationInput,
  type PublicLinkVerificationResult
} from "./site-public-link-verifier";

const STRICT_PILOT_WRITER = buildWriterStamp("strict-pilot-reverification");

export const STRICT_PILOT_DOMAINS = [
  "article-fixture-a.example",
  "map-fixture-a.example",
  "notepad-fixture-a.example",
  "markdown-fixture-a.example",
  "snippet-fixture-a.example",
  "paste-fixture-a.example",
  "collab-fixture-a.example",
  "journal-fixture-a.example",
  "linkpage-fixture-a.example",
  "checklist-fixture-a.example"
] as const;

export interface StrictPilotReverificationOptions {
  apply: boolean;
  domains: string[];
  evidenceMode?: StrictPilotEvidenceMode;
}

export type StrictPilotEvidenceMode = "strict_pilot" | "authenticated_placement";

export interface StrictPilotEvidenceSnapshot {
  evidenceSource: "scenario_last_smoke" | "site_check_fallback";
  site: {
    id: string;
    domain: string;
    status: string;
    automationAllowed: boolean;
    supportsAnchor: boolean;
    publicLinkClass: PublicLinkClass | null;
    publicLinkReason: string | null;
    publicLinkVerifiedAt: Date | null;
    publicLinkSourceJobId: string | null;
    updatedAt: Date;
  };
  scenario: {
    id: string;
    siteId: string;
    status: string;
    lastSmokeStatus: string | null;
    lastSmokeJobId: string | null;
    updatedAt: Date;
  };
  job: {
    id: string;
    projectId: string;
    siteId: string;
    targetLinkId: string | null;
    status: string;
    purpose: string;
    selectionReason: string | null;
    updatedAt: Date;
  };
  targetLink: {
    id: string;
    projectId: string;
    url: string;
    anchor: string | null;
    linkFormat: string;
  } | null;
  placement: {
    jobId: string;
    projectId: string;
    siteId: string;
    placedUrl: string;
    anchor: string | null;
    status: string;
    publicLinkClass: PublicLinkClass | null;
    publicLinkReason: string | null;
    publicLinkVerifiedAt: Date | null;
    placedAt: Date;
  } | null;
}

export type StrictPilotChainValidation =
  | {
      ok: true;
      verificationInput: PublicLinkVerificationInput;
      anchorMode: "exact_anchor" | "plain_url";
    }
  | { ok: false; reason: string };

export interface StrictPilotReverificationRow {
  domain: string;
  state: "invalid_chain" | "verified" | "incomplete_evidence" | "apply_failed";
  reason: string;
  siteId?: string;
  scenarioId?: string;
  jobId?: string;
  placedUrl?: string;
  anchorMode?: "exact_anchor" | "plain_url";
  evidenceSource?: "scenario_last_smoke" | "site_check_fallback";
  classification?: PublicLinkClass;
  strict?: boolean;
  applied?: boolean;
}

type VerifyPublicLink = (input: PublicLinkVerificationInput) => Promise<PublicLinkVerificationResult>;
type IncludedJob = Prisma.JobGetPayload<{ include: { targetLink: true; placement: true } }>;

export function parseStrictPilotReverificationArgs(argv: string[]): StrictPilotReverificationOptions {
  let apply = false;
  let requestedDomains: string[] | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--apply") {
      apply = true;
      continue;
    }
    if (argument === "--domains") {
      const value = argv[index + 1];
      if (!value) throw new Error("--domains requires a comma-separated value");
      requestedDomains = splitDomains(value);
      index += 1;
      continue;
    }
    if (argument.startsWith("--domains=")) {
      requestedDomains = splitDomains(argument.slice("--domains=".length));
      continue;
    }
    if (argument === "--") continue;
    throw new Error(`Unknown argument: ${argument}`);
  }

  const domains = canonicalPilotDomains(requestedDomains ?? [...STRICT_PILOT_DOMAINS]);
  if (domains.length === 0) throw new Error("At least one strict pilot domain is required");
  return { apply, domains };
}

export function validateStrictPilotEvidenceChain(
  snapshot: StrictPilotEvidenceSnapshot,
  evidenceMode: StrictPilotEvidenceMode = "strict_pilot"
): StrictPilotChainValidation {
  if (snapshot.site.status !== "active") return { ok: false, reason: "site_not_active" };
  if (!snapshot.site.automationAllowed) return { ok: false, reason: "site_automation_not_allowed" };
  if (snapshot.scenario.siteId !== snapshot.site.id) return { ok: false, reason: "scenario_site_mismatch" };
  if (snapshot.scenario.status !== "active" || snapshot.scenario.lastSmokeStatus !== "succeeded") {
    return { ok: false, reason: "scenario_not_active_with_succeeded_smoke" };
  }
  if (!snapshot.scenario.lastSmokeJobId || snapshot.scenario.lastSmokeJobId !== snapshot.job.id) {
    if (snapshot.evidenceSource === "scenario_last_smoke") {
      return { ok: false, reason: "scenario_smoke_job_mismatch" };
    }
  }
  if (snapshot.job.status !== "succeeded" || snapshot.job.siteId !== snapshot.site.id) {
    return { ok: false, reason: "job_not_succeeded_for_site" };
  }
  if (parseSmokeScenarioId(snapshot.job.selectionReason) !== snapshot.scenario.id) {
    return { ok: false, reason: "job_scenario_token_mismatch" };
  }
  if (evidenceMode === "authenticated_placement") {
    if (snapshot.job.purpose !== "authenticated_placement") {
      return { ok: false, reason: "job_is_not_authenticated_placement" };
    }
    if (!parseAuthenticatedPlacementCandidateId(snapshot.job.selectionReason)) {
      return { ok: false, reason: "authenticated_placement_candidate_token_missing" };
    }
  }
  if (snapshot.evidenceSource === "site_check_fallback" && !parseSiteCheckRunId(snapshot.job.selectionReason)) {
    return { ok: false, reason: "fallback_job_is_not_a_site_check" };
  }
  if (!snapshot.targetLink || snapshot.job.targetLinkId !== snapshot.targetLink.id) {
    return { ok: false, reason: "target_link_missing_or_mismatched" };
  }
  if (snapshot.targetLink.projectId !== snapshot.job.projectId || !isPublicHttpUrl(snapshot.targetLink.url)) {
    return { ok: false, reason: "target_link_project_or_url_mismatch" };
  }
  if (!snapshot.placement) return { ok: false, reason: "placement_missing" };
  if (
    snapshot.placement.jobId !== snapshot.job.id ||
    snapshot.placement.siteId !== snapshot.site.id ||
    snapshot.placement.projectId !== snapshot.job.projectId ||
    snapshot.placement.status !== "succeeded"
  ) {
    return { ok: false, reason: "placement_chain_mismatch" };
  }
  const placedHost = publicHttpHost(snapshot.placement.placedUrl);
  if (!placedHost || normalizeDomain(placedHost) !== normalizeDomain(snapshot.site.domain)) {
    return { ok: false, reason: "placement_url_outside_site_domain" };
  }

  if (evidenceMode === "authenticated_placement" || !snapshot.site.supportsAnchor) {
    return {
      ok: true,
      anchorMode: "plain_url",
      verificationInput: {
        placedUrl: snapshot.placement.placedUrl,
        targetUrl: snapshot.targetLink.url,
        expectedAnchor: null
      }
    };
  }

  const expectedAnchor = normalizeAnchor(snapshot.targetLink.anchor);
  if (!expectedAnchor || snapshot.targetLink.linkFormat === "plain_url") {
    return { ok: false, reason: "exact_anchor_target_evidence_missing" };
  }
  if (normalizeAnchor(snapshot.placement.anchor) !== expectedAnchor) {
    return { ok: false, reason: "placement_anchor_mismatch" };
  }
  return {
    ok: true,
    anchorMode: "exact_anchor",
    verificationInput: {
      placedUrl: snapshot.placement.placedUrl,
      targetUrl: snapshot.targetLink.url,
      expectedAnchor
    }
  };
}

export function isCompletePublicLinkVerification(result: PublicLinkVerificationResult) {
  return result.cooldown !== true;
}

export async function reverifyStrictPilotPlacements(
  prisma: PrismaClient,
  options: StrictPilotReverificationOptions,
  verifier: VerifyPublicLink = verifyPublicLink
) {
  const rows: StrictPilotReverificationRow[] = [];

  for (const domain of options.domains) {
    const evidenceMode = options.evidenceMode ?? "strict_pilot";
    const loaded = await loadStrictPilotEvidence(prisma, domain, evidenceMode);
    if (!loaded.snapshot || !loaded.validation?.ok) {
      rows.push({ domain, state: "invalid_chain", reason: loaded.reason ?? "exact_evidence_chain_missing" });
      continue;
    }
    const { snapshot, validation } = loaded;
    let verification: PublicLinkVerificationResult;
    try {
      verification = await verifier(validation.verificationInput);
    } catch (error) {
      verification = {
        ok: false,
        classification: "blocked",
        cooldown: true,
        reason: `GET-only verification failed before complete evidence was collected: ${error instanceof Error ? error.message : String(error)}`
      };
    }

    const base = {
      domain,
      siteId: snapshot.site.id,
      scenarioId: snapshot.scenario.id,
      jobId: snapshot.job.id,
      placedUrl: snapshot.placement!.placedUrl,
      anchorMode: validation.anchorMode,
      evidenceSource: snapshot.evidenceSource,
      classification: verification.classification,
      strict: verification.ok && verification.classification === "strict_dofollow"
    };
    if (!isCompletePublicLinkVerification(verification)) {
      rows.push({
        ...base,
        state: "incomplete_evidence",
        applied: false,
        reason: verification.reason
      });
      continue;
    }

    if (!options.apply) {
      rows.push({ ...base, state: "verified", applied: false, reason: verification.reason });
      continue;
    }

    try {
      await applyStrictPilotClassification(prisma, snapshot, verification, evidenceMode);
      rows.push({ ...base, state: "verified", applied: true, reason: verification.reason });
    } catch (error) {
      rows.push({
        ...base,
        state: "apply_failed",
        applied: false,
        reason: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return {
    mode: options.apply ? "apply" : "dry-run",
    domains: options.domains,
    counts: {
      requested: options.domains.length,
      verified: rows.filter((row) => row.state === "verified").length,
      strict: rows.filter((row) => row.strict).length,
      classifiedNonStrict: rows.filter((row) => row.state === "verified" && !row.strict).length,
      invalidChain: rows.filter((row) => row.state === "invalid_chain").length,
      incompleteEvidence: rows.filter((row) => row.state === "incomplete_evidence").length,
      applied: rows.filter((row) => row.applied).length,
      applyFailed: rows.filter((row) => row.state === "apply_failed").length
    },
    rows
  };
}

async function loadStrictPilotEvidence(
  prisma: PrismaClient,
  domain: string,
  evidenceMode: StrictPilotEvidenceMode
): Promise<{
  snapshot?: StrictPilotEvidenceSnapshot;
  validation?: StrictPilotChainValidation;
  reason?: string;
}> {
  const site = await prisma.site.findUnique({
    where: { domain },
    include: {
      scenarios: {
        where: { status: "active", lastSmokeStatus: "succeeded" },
        orderBy: [{ lastSmokeAt: "desc" }, { updatedAt: "desc" }]
      }
    }
  });
  if (!site) return { reason: "site_missing" };
  if (site.status !== "active") return { reason: "site_not_active" };
  if (!site.automationAllowed) return { reason: "site_automation_not_allowed" };
  if (site.scenarios.length === 0) return { reason: "active_succeeded_scenario_missing" };

  const failures: string[] = [];
  for (const scenario of site.scenarios) {
    if (scenario.lastSmokeJobId) {
      const job = await prisma.job.findUnique({
        where: { id: scenario.lastSmokeJobId },
        include: { targetLink: true, placement: true }
      });
      if (job) {
        const snapshot = snapshotFromCurrentRows(site, scenario, job, "scenario_last_smoke");
        const validation = validateStrictPilotEvidenceChain(snapshot, evidenceMode);
        if (validation.ok) return { snapshot, validation };
        failures.push(`${scenario.id}:last_smoke:${validation.reason}`);
      } else {
        failures.push(`${scenario.id}:last_smoke:job_missing`);
      }
    }

    const fallbackJobs = await prisma.job.findMany({
      where: {
        siteId: site.id,
        status: "succeeded",
        AND: [
          { selectionReason: { contains: "site_check:" } },
          { selectionReason: { contains: `scenario_smoke:${scenario.id}` } }
        ],
        placement: { is: { siteId: site.id, status: "succeeded" } }
      },
      include: { targetLink: true, placement: true },
      orderBy: [{ finishedAt: "desc" }, { createdAt: "desc" }],
      take: 25
    });
    for (const job of fallbackJobs) {
      if (parseSiteCheckRunId(job.selectionReason) === null || parseSmokeScenarioId(job.selectionReason) !== scenario.id) continue;
      const snapshot = snapshotFromCurrentRows(site, scenario, job, "site_check_fallback");
      const validation = validateStrictPilotEvidenceChain(snapshot, evidenceMode);
      if (validation.ok) return { snapshot, validation };
      failures.push(`${scenario.id}:site_check:${job.id}:${validation.reason}`);
    }
  }
  return { reason: failures.join(",") || "exact_evidence_chain_missing" };
}

export async function applyStrictPilotClassification(
  prisma: PrismaClient,
  snapshot: StrictPilotEvidenceSnapshot,
  verification: PublicLinkVerificationResult,
  evidenceMode: StrictPilotEvidenceMode = "strict_pilot"
) {
  if (!isCompletePublicLinkVerification(verification)) {
    throw new Error("Incomplete public-link evidence cannot be applied");
  }
  const verifiedAt = new Date();
  const reason = `GET-only public-link re-verification: ${verification.reason}`;

  await prisma.$transaction(async (tx) => {
    const [site, scenario, job] = await Promise.all([
      tx.site.findUnique({ where: { id: snapshot.site.id } }),
      tx.siteScenario.findUnique({ where: { id: snapshot.scenario.id } }),
      tx.job.findUnique({ where: { id: snapshot.job.id }, include: { targetLink: true, placement: true } })
    ]);
    if (!site || !scenario || !job) throw new Error("Strict pilot evidence disappeared before apply");
    const current = snapshotFromCurrentRows(site, scenario, job, snapshot.evidenceSource);
    const validation = validateStrictPilotEvidenceChain(current, evidenceMode);
    if (!validation.ok) throw new Error(`Strict pilot evidence changed before apply: ${validation.reason}`);
    if (!sameEvidenceSnapshot(snapshot, current)) throw new Error("Strict pilot evidence snapshot changed before apply");

    const placement = await tx.placement.updateMany({
      where: {
        jobId: snapshot.job.id,
        siteId: snapshot.site.id,
        projectId: snapshot.job.projectId,
        placedUrl: snapshot.placement!.placedUrl,
        placedAt: snapshot.placement!.placedAt,
        status: "succeeded",
        publicLinkClass: snapshot.placement!.publicLinkClass,
        publicLinkReason: snapshot.placement!.publicLinkReason,
        publicLinkVerifiedAt: snapshot.placement!.publicLinkVerifiedAt
      },
      data: {
        publicLinkClass: verification.classification,
        publicLinkReason: reason,
        publicLinkVerifiedAt: verifiedAt,
        ...STRICT_PILOT_WRITER,
      }
    });
    if (placement.count !== 1) throw new Error("Placement classification CAS failed");

    const updatedSite = await tx.site.updateMany({
      where: {
        id: snapshot.site.id,
        domain: snapshot.site.domain,
        status: "active",
        automationAllowed: true,
        updatedAt: snapshot.site.updatedAt,
        publicLinkClass: snapshot.site.publicLinkClass,
        publicLinkReason: snapshot.site.publicLinkReason,
        publicLinkVerifiedAt: snapshot.site.publicLinkVerifiedAt,
        publicLinkSourceJobId: snapshot.site.publicLinkSourceJobId
      },
      data: {
        publicLinkClass: verification.classification,
        publicLinkReason: reason,
        publicLinkVerifiedAt: verifiedAt,
        publicLinkSourceJobId: snapshot.job.id,
        lastCheckedAt: verifiedAt
      }
    });
    if (updatedSite.count !== 1) throw new Error("Site classification CAS failed");
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}

function snapshotFromCurrentRows(
  site: Site,
  scenario: SiteScenario,
  job: IncludedJob,
  evidenceSource: StrictPilotEvidenceSnapshot["evidenceSource"]
): StrictPilotEvidenceSnapshot {
  return {
    evidenceSource,
    site: {
      id: site.id,
      domain: site.domain,
      status: site.status,
      automationAllowed: site.automationAllowed,
      supportsAnchor: site.supportsAnchor,
      publicLinkClass: site.publicLinkClass,
      publicLinkReason: site.publicLinkReason,
      publicLinkVerifiedAt: site.publicLinkVerifiedAt,
      publicLinkSourceJobId: site.publicLinkSourceJobId,
      updatedAt: site.updatedAt
    },
    scenario: {
      id: scenario.id,
      siteId: scenario.siteId,
      status: scenario.status,
      lastSmokeStatus: scenario.lastSmokeStatus,
      lastSmokeJobId: scenario.lastSmokeJobId,
      updatedAt: scenario.updatedAt
    },
    job: {
      id: job.id,
      projectId: job.projectId,
      siteId: job.siteId,
      targetLinkId: job.targetLinkId,
      status: job.status,
      purpose: job.purpose,
      selectionReason: job.selectionReason,
      updatedAt: job.updatedAt
    },
    targetLink: job.targetLink,
    placement: job.placement
  };
}

function sameEvidenceSnapshot(left: StrictPilotEvidenceSnapshot, right: StrictPilotEvidenceSnapshot) {
  return (
    left.evidenceSource === right.evidenceSource &&
    left.site.id === right.site.id &&
    left.site.updatedAt.getTime() === right.site.updatedAt.getTime() &&
    left.site.publicLinkClass === right.site.publicLinkClass &&
    left.site.publicLinkReason === right.site.publicLinkReason &&
    sameDate(left.site.publicLinkVerifiedAt, right.site.publicLinkVerifiedAt) &&
    left.site.publicLinkSourceJobId === right.site.publicLinkSourceJobId &&
    left.scenario.id === right.scenario.id &&
    left.scenario.updatedAt.getTime() === right.scenario.updatedAt.getTime() &&
    left.job.id === right.job.id &&
    left.job.updatedAt.getTime() === right.job.updatedAt.getTime() &&
    left.job.purpose === right.job.purpose &&
    left.targetLink?.id === right.targetLink?.id &&
    left.targetLink?.url === right.targetLink?.url &&
    left.targetLink?.anchor === right.targetLink?.anchor &&
    left.targetLink?.linkFormat === right.targetLink?.linkFormat &&
    left.placement?.jobId === right.placement?.jobId &&
    left.placement?.placedUrl === right.placement?.placedUrl &&
    left.placement?.anchor === right.placement?.anchor &&
    sameDate(left.placement?.placedAt ?? null, right.placement?.placedAt ?? null) &&
    left.placement?.publicLinkClass === right.placement?.publicLinkClass &&
    left.placement?.publicLinkReason === right.placement?.publicLinkReason &&
    sameDate(left.placement?.publicLinkVerifiedAt ?? null, right.placement?.publicLinkVerifiedAt ?? null)
  );
}

function canonicalPilotDomains(input: string[]) {
  const allowed = new Map(STRICT_PILOT_DOMAINS.map((domain) => [normalizeDomain(domain), domain]));
  const selected: string[] = [];
  for (const requested of input) {
    const canonical = allowed.get(normalizeDomain(requested));
    if (!canonical) throw new Error(`Domain is not an allowlisted strict pilot: ${requested}`);
    if (!selected.includes(canonical)) selected.push(canonical);
  }
  return selected;
}

function splitDomains(value: string) {
  return value.split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean);
}

function normalizeAnchor(value: string | null | undefined) {
  return value?.replace(/\s+/g, " ").trim() ?? "";
}

function isPublicHttpUrl(input: string) {
  return publicHttpHost(input) !== null;
}

function publicHttpHost(input: string) {
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url.hostname;
  } catch {
    return null;
  }
}

function sameDate(left: Date | null, right: Date | null) {
  return left === null || right === null ? left === right : left.getTime() === right.getTime();
}
