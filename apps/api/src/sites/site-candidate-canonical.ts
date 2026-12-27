import { normalizeDomain } from "@veriflow/shared";
import { hasCoherentExactWorkbookInstruction } from "./workbook-instruction-route-coherence";

export interface CanonicalSiteCandidate {
  siteId?: string | null;
  domain: string;
  status?: string;
  testStatus?: string;
  queuedTests?: number;
  failedTests?: number;
  manualReviewTests?: number;
  updatedAt?: Date | string;
  analysis?: unknown;
  draftSchema?: unknown;
  scenario?: { schema?: unknown | null } | null;
}

export function dedupeSiteCandidates<T extends CanonicalSiteCandidate>(candidates: T[]): T[] {
  const selected = new Map<string, T>();
  for (const candidate of candidates) {
    const key = normalizeDomain(candidate.domain) || candidate.siteId || candidate.domain;
    const existing = selected.get(key);
    if (!existing || compareCanonicalCandidates(candidate, existing) > 0) selected.set(key, candidate);
  }
  return [...selected.values()];
}

/**
 * A stored, high-confidence workbook recipe is more valuable than a newer
 * generic reset row. Timestamps are a tie-breaker only: otherwise every
 * repair would silently discard the instructions it was supposed to retain.
 */
export function scoreSiteCandidateForCanonicalization(candidate: CanonicalSiteCandidate) {
  let score = hasReusableWorkbookInstruction(candidate) ? 10_000 : 0;
  if (candidate.status === "added") score += 400;
  if (candidate.testStatus === "not_started") score += 300;
  if ((candidate.queuedTests ?? 0) === 0) score += 100;
  score -= (candidate.failedTests ?? 0) * 10 + (candidate.manualReviewTests ?? 0) * 10;
  return score;
}

function compareCanonicalCandidates(left: CanonicalSiteCandidate, right: CanonicalSiteCandidate) {
  const scoreDifference = scoreSiteCandidateForCanonicalization(left) - scoreSiteCandidateForCanonicalization(right);
  if (scoreDifference !== 0) return scoreDifference;
  return updatedAtMilliseconds(left) - updatedAtMilliseconds(right);
}

function hasReusableWorkbookInstruction(candidate: CanonicalSiteCandidate) {
  const analysis = readRecord(candidate.analysis);
  const evidence = readRecord(analysis?.workbookInstructionEvidence);
  const schema = candidate.draftSchema ?? candidate.scenario?.schema;
  const recipe = readRecord(readRecord(schema)?.placementRecipe);
  return hasCoherentExactWorkbookInstruction(evidence, recipe);
}

function updatedAtMilliseconds(candidate: CanonicalSiteCandidate) {
  const timestamp = candidate.updatedAt ? new Date(candidate.updatedAt).getTime() : 0;
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringArray(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}
