import type { LaboratoryResponse } from "./site-laboratory-model";

const invalidResponse = () => new Error("API вернул неполные или некорректные данные площадок. Повторите загрузку.");
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => typeof value === "string";
const nullableText = (value: unknown) => value === null || text(value);
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value);
const boolean = (value: unknown) => typeof value === "boolean";
const strings = (value: unknown) => Array.isArray(value) && value.every(text);
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const oneOf = (value: unknown, values: readonly unknown[]) => values.includes(value);
function fields(value: unknown, checks: Record<string, (value: unknown) => boolean>): value is Record<string, unknown> {
  return record(value) && Object.entries(checks).every(([key, check]) => check(value[key]));
}

/** Check the render contract, not business acceptance. Never replace unknowns
 * with zero, missing rows with an empty page, or absent authority with defaults.
 * New fields are retained; older APIs may omit additive readiness/provenance.
 */
export function parseLaboratoryResponse(value: unknown): LaboratoryResponse {
  if (!record(value)) throw invalidResponse();
  const summaryKeys = ["totalSites", "newCount", "researchingCount", "candidateReadyCount", "adapterReadyCount", "runningCount", "verifiedPublicCount", "autonomousVerifiedPublicCount", "humanAssistedVerifiedPublicCount", "needsAttentionCount", "actualCostUsd"];
  const summary = value.summary;
  if (!record(summary) || !summaryKeys.every((key) => finite(summary[key]))) throw invalidResponse();
  for (const key of ["historicallyVerifiedSiteCount", "approvedAdapterSiteCount", "attentionSiteCount"]) {
    if (!optional(summary[key], (item) => item === null || finite(item))) throw invalidResponse();
  }
  if (!fields(value.pagination, { total: finite, offset: finite, limit: finite })) throw invalidResponse();
  const { total, offset, limit } = value.pagination;
  if (![total, offset, limit].every(Number.isSafeInteger) || (total as number) < 0 || (offset as number) < 0 || (limit as number) < 1) throw invalidResponse();
  if (!Array.isArray(value.currentWork) || !value.currentWork.every((work) => fields(work, {
    id: text, kind: (item) => oneOf(item, ["FACTORY_BATCH", "CONVEYOR"]), status: text, domains: strings,
    startedAt: nullableText, finishedAt: nullableText, projectId: (item) => optional(item, nullableText), projectNumber: (item) => optional(item, nullableText),
    allowedActions: (item) => Array.isArray(item) && item.every((action) => oneOf(action, ["PAUSE", "RESUME", "STOP"])),
  }))) throw invalidResponse();
  if (!Array.isArray(value.sites) || !value.sites.every(validSite)) throw invalidResponse();
  // The checks above cover every field consumed by this UI. The original object
  // and ordering are deliberately retained, including additive API properties.
  return value as unknown as LaboratoryResponse;
}

function validSite(value: unknown): boolean {
  if (!fields(value, { siteId: text, domain: text, state: (item) => oneOf(item, ["NEW", "RESEARCHING", "CANDIDATE_READY", "ADAPTER_READY", "RUNNING", "VERIFIED_PUBLIC", "NEEDS_ATTENTION", "BLOCKED"]), blockerCode: nullableText })) return false;
  if (!fields(value.adapter, { candidateId: nullableText, candidateStatus: nullableText, adapterVersionId: nullableText, version: (item) => item === null || finite(item), reviewState: (item) => oneOf(item, [null, "PENDING_REVIEW", "APPROVED", "REJECTED", "REVOKED", "INVALID"]), approved: boolean })) return false;
  if (!fields(value.account, { route: (item) => oneOf(item, [null, "ACCOUNTLESS", "ACCOUNT_REQUIRED"]), state: (item) => oneOf(item, ["NOT_REQUIRED", "MISSING", "READY", "PROVEN"]) })) return false;
  if (!fields(value.cost, { actualUsd: finite, estimatedRemainingUsd: finite })) return false;
  if (!fields(value.evidence, { count: finite, publicUrl: nullableText, verifiedAt: nullableText, autonomous: boolean, humanAssisted: boolean,
    attemptId: (item) => optional(item, nullableText), adapterVersionId: (item) => optional(item, nullableText), operatorInterventions: (item) => optional(item, (count) => count === null || finite(count)),
  })) return false;
  if (!optional(value.latestAttempt, (item) => item === null || fields(item, { id: text, status: text, outcome: nullableText, blockerCode: nullableText, createdAt: nullableText }))) return false;
  if (!(value.latestRun === null || fields(value.latestRun, { id: text, kind: (item) => oneOf(item, ["FACTORY_BATCH", "CONVEYOR"]), status: text, outcome: nullableText }))) return false;
  if (!(value.handoff === null || fields(value.handoff, { state: (item) => oneOf(item, ["AVAILABLE", "ACTIVE", "VERIFYING"]), runId: text, expiresAt: nullableText }))) return false;
  if (!optional(value.readiness, (item) => item === null || fields(item, {
    scope: (field) => optional(field, (scope) => scope === "SITE_FACTS_ONLY"), siteStatus: (field) => optional(field, text),
    automationAllowed: (field) => optional(field, boolean), factoryStatus: (field) => optional(field, nullableText),
    needsAttention: (field) => optional(field, boolean), concerns: (field) => optional(field, strings),
  }))) return false;
  return true;
}
