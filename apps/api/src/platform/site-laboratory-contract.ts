import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";

export const SITE_LABORATORY_PREPARATION_SOURCE = "site_laboratory_prepare_v1" as const;
export const SITE_LABORATORY_CANDIDATE_PLAN_SCHEMA = "site-laboratory-candidate-plan/v1" as const;
export const SITE_LABORATORY_EVIDENCE_VALIDATOR_REVISION = "site-laboratory-evidence-validator/v2" as const;

export type SiteLaboratoryEvidenceBinding = Readonly<{
  siteId: string;
  domain: string;
  permissionEvidenceId: string;
  permissionEvidenceHash: string;
}>;

export function createSiteLaboratoryEvidenceBinding(input: {
  id: string;
  siteId: string;
  domain: string;
  evidenceType: string;
  registrySource: string;
  registryDigest: string;
  scope: string[];
  validUntil: Date | null;
  revokedAt: Date | null;
  policyVersion: string | null;
}): SiteLaboratoryEvidenceBinding {
  const identity = {
    permissionEvidenceId: input.id,
    siteId: input.siteId,
    domain: input.domain,
    evidenceType: input.evidenceType,
    registrySource: input.registrySource,
    registryDigest: input.registryDigest,
    scope: [...input.scope].sort(),
    validUntil: input.validUntil?.toISOString() ?? null,
    revokedAt: input.revokedAt?.toISOString() ?? null,
    policyVersion: input.policyVersion,
  };
  return Object.freeze({ siteId: input.siteId, domain: input.domain, permissionEvidenceId: input.id, permissionEvidenceHash: sha256(identity) });
}

/**
 * A replayable description of read-only research and candidate drafting.
 * This is deliberately not an execution authority: no site, account, or
 * future mutation is authorised by it.
 */
export type SiteLaboratoryCandidatePlan = Readonly<{
  schemaVersion: typeof SITE_LABORATORY_CANDIDATE_PLAN_SCHEMA;
  previewHash: string;
  researchPreviewHash: string;
  materializerVersion: string;
  candidatePipelineVersion: string;
  siteIds: readonly string[];
  maxAttemptsPerSite: 1 | 2;
  maxAiCalls: number;
  maxAiUsd: number;
}>;

export function createSiteLaboratoryCandidatePlan(input: Omit<SiteLaboratoryCandidatePlan, "schemaVersion" | "previewHash">): SiteLaboratoryCandidatePlan {
  const body = {
    schemaVersion: SITE_LABORATORY_CANDIDATE_PLAN_SCHEMA,
    researchPreviewHash: input.researchPreviewHash,
    materializerVersion: input.materializerVersion,
    candidatePipelineVersion: input.candidatePipelineVersion,
    siteIds: [...new Set(input.siteIds)].sort(),
    maxAttemptsPerSite: input.maxAttemptsPerSite,
    maxAiCalls: input.maxAiCalls,
    maxAiUsd: input.maxAiUsd,
  } as const;
  return Object.freeze({ ...body, previewHash: sha256(body) });
}

export function siteLaboratoryCandidatePlan(filters: unknown, allowedStages: unknown): SiteLaboratoryCandidatePlan | null {
  if (!record(filters) || filters.source !== SITE_LABORATORY_PREPARATION_SOURCE || !Array.isArray(allowedStages) || !allowedStages.includes("ai_candidate")) return null;
  const plan = filters.candidatePlan;
  if (!record(plan)
    || plan.schemaVersion !== SITE_LABORATORY_CANDIDATE_PLAN_SCHEMA
    || typeof plan.materializerVersion !== "string" || !plan.materializerVersion
    || typeof plan.candidatePipelineVersion !== "string" || !plan.candidatePipelineVersion
    || !hash(plan.previewHash) || !hash(plan.researchPreviewHash)
    || (plan.maxAttemptsPerSite !== 1 && plan.maxAttemptsPerSite !== 2)
    || typeof plan.maxAiCalls !== "number" || !Number.isSafeInteger(plan.maxAiCalls) || plan.maxAiCalls < 1
    || typeof plan.maxAiUsd !== "number" || !Number.isFinite(plan.maxAiUsd) || plan.maxAiUsd <= 0
    || !Array.isArray(plan.siteIds) || plan.siteIds.length < 1 || plan.siteIds.length > 10
    || plan.siteIds.some((siteId) => !ref(siteId))
    || new Set(plan.siteIds).size !== plan.siteIds.length
    || plan.maxAiCalls !== plan.siteIds.length * plan.maxAttemptsPerSite) return null;
  const parsed = { ...plan, siteIds: [...plan.siteIds].sort() } as unknown as SiteLaboratoryCandidatePlan;
  const { previewHash, ...body } = parsed;
  return previewHash === sha256(body) ? Object.freeze(parsed) : null;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function ref(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value);
}

function hash(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);
}

function sha256(value: unknown) {
  return `sha256:${createHash("sha256").update(stableSerialize(value)).digest("hex")}`;
}
