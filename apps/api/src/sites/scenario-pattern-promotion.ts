import { normalizeDomain } from "@veriflow/shared";
import { Prisma } from "@prisma/client";
import type { PlacementRecipe } from "./placement-recipe";
import type { PublicLinkClassification } from "./site-learning-public-link-verification";

export interface ScenarioFamilyIdentity {
  fingerprint: string;
  placementType: string;
}

export interface ConfirmedScenarioPatternInput {
  attemptId?: string | null;
  jobId: string | null;
  siteId: string;
  domain: string;
  placedUrl: string | null;
  publicLinkClass: PublicLinkClassification;
  recipe: unknown;
  family?: ScenarioFamilyIdentity | null;
}

export type ConfirmedScenarioPatternResult =
  | {
      confirmed: true;
      pattern: {
        id: string;
        fingerprint: string;
        placementType: string;
        status: string;
        successCount: number;
        successfulDomains: string[];
      };
      recipe: PlacementRecipe;
    }
  | { confirmed: false; reason: string };

/**
 * Store the wave-family identity in the executable recipe itself. SiteScenario
 * deliberately keeps this metadata in its JSON schema, so no schema migration
 * is required and the active scenario remains self-describing.
 */
export function withScenarioFamilyIdentity(
  recipe: unknown,
  family: Partial<ScenarioFamilyIdentity>
): PlacementRecipe | null {
  const source = readRecord(recipe);
  if (!source) return null;
  const fingerprint = nonEmptyString(family.fingerprint) ?? nonEmptyString(source.fingerprint);
  const placementType = nonEmptyString(family.placementType) ?? nonEmptyString(source.placementType);
  if (!fingerprint || !placementType) return null;
  return { ...(source as PlacementRecipe), fingerprint, placementType };
}

/**
 * A ScenarioPattern is evidence, not a draft. It may only be created or
 * advanced after both the placement job row and its placement row succeeded,
 * and after clean-context public-link verification passed.
 */
export async function recordConfirmedScenarioPatternSuccess(
  tx: Prisma.TransactionClient,
  input: ConfirmedScenarioPatternInput
): Promise<ConfirmedScenarioPatternResult> {
  if (!isVerifiedPublicPlacementClass(input.publicLinkClass)) {
    return { confirmed: false, reason: "Public placement verification did not prove a usable public link" };
  }
  if (!input.jobId) return { confirmed: false, reason: "Learning attempt has no placement job" };
  if (!input.placedUrl) return { confirmed: false, reason: "Learning attempt has no placed URL" };

  const job = await tx.job.findUnique({
    where: { id: input.jobId },
    select: {
      id: true,
      siteId: true,
      status: true,
      site: { select: { domain: true } },
      placement: {
        select: { jobId: true, siteId: true, status: true, placedUrl: true, publicLinkClass: true }
      }
    }
  });
  if (!job || job.status !== "succeeded") {
    return { confirmed: false, reason: "Placement job is not confirmed succeeded" };
  }
  if (job.siteId !== input.siteId) {
    return { confirmed: false, reason: "Placement job belongs to another site" };
  }
  const domain = normalizeDomain(input.domain);
  if (!domain || domain !== normalizeDomain(job.site.domain)) {
    return { confirmed: false, reason: "Learning domain does not match the placement job site" };
  }
  if (!job.placement || job.placement.status !== "succeeded") {
    return { confirmed: false, reason: "Successful placement row is missing" };
  }
  if (job.placement.jobId !== input.jobId || job.placement.siteId !== input.siteId) {
    return { confirmed: false, reason: "Placement row does not match the learning job" };
  }
  if (job.placement.placedUrl !== input.placedUrl) {
    return { confirmed: false, reason: "Placement row URL does not match the verified URL" };
  }
  if (!isVerifiedPublicPlacementClass(job.placement.publicLinkClass)) {
    return { confirmed: false, reason: "Placement row does not prove a usable public link" };
  }
  if (job.placement.publicLinkClass !== input.publicLinkClass) {
    return { confirmed: false, reason: "Placement row public-link class differs from delayed verification" };
  }

  const recipe = withScenarioFamilyIdentity(input.recipe, input.family ?? {});
  if (!recipe?.fingerprint || !recipe.placementType) {
    return { confirmed: false, reason: "Verified attempt has no scenario family identity" };
  }
  const confidence = validConfidence(recipe.confidence);
  const source = nonEmptyString(recipe.source) ?? "workbook_example";
  // The successfulDomains array is maintained with a read/merge/write cycle.
  // Serialize writers for one family so simultaneous clean-context
  // verifications cannot overwrite each other's domain.
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`scenario-pattern:${recipe.fingerprint}:${recipe.placementType}`}))`);
  const pattern = await tx.scenarioPattern.upsert({
    where: {
      fingerprint_placementType: {
        fingerprint: recipe.fingerprint,
        placementType: recipe.placementType
      }
    },
    // A later domain proves another success, but it is not authority to
    // replace the family's established portable recipe. In particular, an
    // authenticated canary may only have a narrower site-local recipe.
    update: {},
    create: {
      fingerprint: recipe.fingerprint,
      placementType: recipe.placementType,
      recipe: recipe as Prisma.InputJsonValue,
      confidence,
      source,
      status: "learning"
    }
  });

  const successfulDomains = distinctDomains([...pattern.successfulDomains, domain]);
  const updated = await tx.scenarioPattern.update({
    where: { id: pattern.id },
    data: {
      successfulDomains,
      successCount: successfulDomains.length,
      consecutiveFailureCount: 0,
      lastErrorClass: null,
      status: pattern.status === "disabled" ? "disabled" : successfulDomains.length >= 3 ? "active" : "learning"
    },
    select: {
      id: true,
      fingerprint: true,
      placementType: true,
      status: true,
      successCount: true,
      successfulDomains: true
    }
  });

  if (input.attemptId) {
    await tx.learningAttempt.update({
      where: { id: input.attemptId },
      data: { patternId: updated.id }
    });
  }
  return { confirmed: true, pattern: updated, recipe };
}

function isVerifiedPublicPlacementClass(value: unknown): value is "strict_dofollow" | "public_nofollow" | "non_indexable" {
  return value === "strict_dofollow" || value === "public_nofollow" || value === "non_indexable";
}

function distinctDomains(domains: string[]) {
  return [...new Set(domains.map(normalizeDomain).filter(Boolean))].sort();
}

function validConfidence(input: unknown) {
  return typeof input === "number" && Number.isFinite(input) && input >= 0 && input <= 1 ? input : 0;
}

function nonEmptyString(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
