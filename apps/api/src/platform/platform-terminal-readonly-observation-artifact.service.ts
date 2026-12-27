import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { Prisma, type ResearchTerminalStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";

export const TERMINAL_READONLY_OBSERVATION_ARTIFACT_SCHEMA_VERSION = "terminal-readonly-observation-artifact-v1" as const;
export const TERMINAL_READONLY_OBSERVATION_VERSION = "research-batch-observation-v1" as const;
export type TerminalReadonlyObservationArtifactReference = { artifactHash: string; artifactId?: never } | { artifactId: string; expectedArtifactHash: string };

type TerminalInput = {
  id: string; batchId: string; domain: string; sourceUrl: string; resultHash: string | null;
  httpRequestsUsed: number; browserRequestsUsed: number; browserContextsUsed: number;
  startedAt: Date | null; createdAt: Date; httpEnrichmentId: string | null; browserObservationId: string | null;
  selectionSnapshot: Prisma.JsonValue;
  http: Record<string, unknown> | null; browser: Record<string, unknown> | null;
};

type ArtifactValue = {
  domain: string; canonicalDomain: string; researchBatchId: string; researchBatchDomainResultId: string; sourceIdentity: string;
  terminalClassification: Exclude<ResearchTerminalStatus, "EVIDENCE_READY">; terminalReasonCode: string;
  schemaVersion: typeof TERMINAL_READONLY_OBSERVATION_ARTIFACT_SCHEMA_VERSION; observationVersion: typeof TERMINAL_READONLY_OBSERVATION_VERSION;
  startedAt: Date; finishedAt: Date; counters: Record<string, number>; requestedUrls: string[]; successfulUrls: string[];
  failureSummaries: Array<Record<string, unknown>>; policyMetadata: Record<string, unknown>; authBoundaryMetadata: Record<string, unknown>;
  partialFacts: Array<Record<string, unknown>>; sanitizedObservations: Record<string, unknown>; contentHashes: Record<string, string>;
  provenance: Record<string, unknown>; artifactHash: string;
};

/** DB-only immutable memory for terminal read-only observations; it performs no acquisition or interpretation beyond the supplied terminal classification. */
@Injectable()
export class PlatformTerminalReadonlyObservationArtifactService {
  constructor(private readonly prisma: PrismaService) {}

  async terminalize(resultId: string, terminalClassification: Exclude<ResearchTerminalStatus, "EVIDENCE_READY">, terminalReasonCode: string, detail: Record<string, unknown>, resultHash: string, finishedAt: Date) {
    const result = { ...await this.load(resultId), resultHash };
    const value = createTerminalReadonlyObservationArtifact({ result, terminalClassification, terminalReasonCode, detail, finishedAt });
    await this.prisma.$transaction(async (tx) => {
      const terminalized = await tx.researchBatchDomainResult.updateMany({ where: { id: resultId, workStatus: { not: "TERMINAL" } }, data: { workStatus: "TERMINAL", phase: "TERMINAL", terminalStatus: terminalClassification, blockerCode: terminalReasonCode, blockerDetail: detail as Prisma.InputJsonValue, resultHash, leaseOwner: null, leaseExpiresAt: null, finishedAt } });
      if (!terminalized.count) return;
      await tx.terminalReadonlyObservationArtifact.create({ data: toData(value) });
    });
    return freeze(value);
  }

  async backfill(resultId: string) {
    const result = await this.load(resultId);
    const stored = await this.prisma.researchBatchDomainResult.findUniqueOrThrow({ where: { id: resultId } });
    if (stored.workStatus !== "TERMINAL" || !stored.terminalStatus || stored.terminalStatus === "EVIDENCE_READY" || !stored.blockerCode || !stored.finishedAt || !stored.resultHash) throw new Error("terminal_observation_backfill_source_invalid");
    const value = createTerminalReadonlyObservationArtifact({ result: { ...result, resultHash: stored.resultHash }, terminalClassification: stored.terminalStatus, terminalReasonCode: stored.blockerCode, detail: record(stored.blockerDetail), finishedAt: stored.finishedAt });
    const persisted = await this.prisma.terminalReadonlyObservationArtifact.findUnique({ where: { researchBatchDomainResultId: resultId } });
    if (persisted) {
      if (persisted.artifactHash !== value.artifactHash) throw new Error("terminal_observation_artifact_replay_mismatch");
      return freeze(persisted);
    }
    try { return freeze(await this.prisma.terminalReadonlyObservationArtifact.create({ data: toData(value) })); }
    catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      const replay = await this.prisma.terminalReadonlyObservationArtifact.findUnique({ where: { researchBatchDomainResultId: resultId } });
      if (!replay || replay.artifactHash !== value.artifactHash) throw new Error("terminal_observation_artifact_replay_mismatch");
      return freeze(replay);
    }
  }

  async backfillExact(batchId: string, domains: string[]) {
    if (!batchId || !Array.isArray(domains) || !domains.length || new Set(domains).size !== domains.length) throw new Error("terminal_observation_backfill_input_invalid");
    const canonicalDomains = domains.map(normalizeDomain);
    if (new Set(canonicalDomains).size !== canonicalDomains.length) throw new Error("terminal_observation_backfill_input_invalid");
    const rows = await this.prisma.researchBatchDomainResult.findMany({ where: { batchId, domain: { in: canonicalDomains } }, select: { id: true, domain: true } });
    if (rows.length !== canonicalDomains.length || new Set(rows.map((row) => row.domain)).size !== canonicalDomains.length) throw new Error("terminal_observation_backfill_result_not_found");
    const byDomain = new Map(rows.map((row) => [row.domain, row.id]));
    const artifacts = [];
    for (const domain of canonicalDomains.sort((left, right) => left.localeCompare(right))) artifacts.push(await this.backfill(byDomain.get(domain)!));
    return freeze(artifacts);
  }

  /** Explicit identity-only read; deliberately no latest-by-domain lookup exists. */
  async materialize(input: TerminalReadonlyObservationArtifactReference) {
    const expected = "artifactHash" in input ? input.artifactHash : input.expectedArtifactHash;
    if (!isHash(expected)) throw new Error("terminal_observation_artifact_hash_invalid");
    const row = await this.prisma.terminalReadonlyObservationArtifact.findUnique({ where: "artifactHash" in input ? { artifactHash: input.artifactHash } : { id: input.artifactId } });
    if (!row) throw new Error("terminal_observation_artifact_not_found");
    if (row.artifactHash !== expected) throw new Error("terminal_observation_artifact_hash_mismatch");
    if (digest(canonicalRow(row)) !== row.artifactHash) throw new Error("terminal_observation_artifact_integrity_mismatch");
    return freeze(row);
  }

  private async load(resultId: string): Promise<TerminalInput> {
    const row = await this.prisma.researchBatchDomainResult.findUnique({ where: { id: resultId } });
    if (!row) throw new Error("terminal_observation_result_not_found");
    const [http, browser] = await Promise.all([
      row.httpEnrichmentId ? this.prisma.anonymousSiteEnrichment.findUnique({ where: { id: row.httpEnrichmentId } }) : null,
      row.browserObservationId ? this.prisma.browserSiteObservation.findUnique({ where: { id: row.browserObservationId }, include: { pageObservations: { orderBy: { sequence: "asc" } } } }) : null
    ]);
    return {
      id: row.id, batchId: row.batchId, domain: row.domain, sourceUrl: row.sourceUrl, resultHash: row.resultHash,
      httpRequestsUsed: row.httpRequestsUsed, browserRequestsUsed: row.browserRequestsUsed, browserContextsUsed: row.browserContextsUsed,
      startedAt: row.startedAt, createdAt: row.createdAt, httpEnrichmentId: row.httpEnrichmentId, browserObservationId: row.browserObservationId,
      selectionSnapshot: row.selectionSnapshot, http: http as unknown as Record<string, unknown> | null,
      browser: browser as unknown as Record<string, unknown> | null
    };
  }
}

export function createTerminalReadonlyObservationArtifact(input: { result: TerminalInput; terminalClassification: Exclude<ResearchTerminalStatus, "EVIDENCE_READY">; terminalReasonCode: string; detail: Record<string, unknown>; finishedAt: Date }): ArtifactValue {
  const { result } = input;
  const domain = normalizeDomain(result.domain);
  if (!result.id || !result.batchId || !result.startedAt || !input.finishedAt || input.finishedAt < result.startedAt || !terminalReason(input.terminalClassification, input.terminalReasonCode)) throw new Error("terminal_observation_source_provenance_invalid");
  if (result.httpEnrichmentId !== stringId(result.http?.id) || result.browserObservationId !== stringId(result.browser?.id)) throw new Error("terminal_observation_source_linkage_invalid");
  const http = httpObservation(result.http, domain);
  const browser = browserObservation(result.browser, domain);
  const requestedUrls = unique([safeUrl(result.sourceUrl), ...http.requestedUrls, ...browser.requestedUrls]);
  const successfulUrls = unique([...http.successfulUrls, ...browser.successfulUrls]);
  const partialFacts = [...http.partialFacts, ...browser.partialFacts].sort(compare);
  const canonical = {
    schemaVersion: TERMINAL_READONLY_OBSERVATION_ARTIFACT_SCHEMA_VERSION,
    observationVersion: TERMINAL_READONLY_OBSERVATION_VERSION,
    domain, canonicalDomain: domain,
    source: { sourceIdentity: `research-batch-domain-result:${result.id}`, researchBatchId: result.batchId, researchBatchDomainResultId: result.id, resultHash: result.resultHash, selectionSnapshot: sanitize(result.selectionSnapshot) },
    terminal: { classification: input.terminalClassification, reasonCode: input.terminalReasonCode, interpretation: { classifier: "platform-research-batch-v1", detail: sanitize(input.detail) } },
    observation: {
      startedAt: result.startedAt.toISOString(), finishedAt: input.finishedAt.toISOString(),
      counters: { httpRequests: nonnegative(result.httpRequestsUsed), browserRequests: nonnegative(result.browserRequestsUsed), browserContexts: nonnegative(result.browserContextsUsed), aiCalls: 0, credentialReads: 0, mutations: 0 },
      requestedUrls, successfulUrls, failureSummaries: [...http.failures, ...browser.failures].sort(compare),
      policyMetadata: http.policy, authBoundaryMetadata: input.terminalClassification === "AUTHENTICATED_DISCOVERY_REQUIRED" ? { boundary: "anonymous_public_surface_only", noCredentialRead: true } : {},
      partialFacts, sanitizedObservations: { ...(http.value ? { http: http.value } : {}), ...(browser.value ? { browser: browser.value } : {}) },
      contentHashes: { ...(http.contentHash ? { http: http.contentHash } : {}), ...(browser.contentHash ? { browser: browser.contentHash } : {}) },
      provenance: { resultHash: result.resultHash, selectionSnapshot: sanitize(result.selectionSnapshot), interpretation: { classifier: "platform-research-batch-v1", detail: sanitize(input.detail) }, sourceRecordIds: [result.httpEnrichmentId, result.browserObservationId].filter((value): value is string => Boolean(value)), sourceResultId: result.id, sourceBatchId: result.batchId, extractorVersions: unique([stringValue(result.http?.sanitizationVersion), stringValue(result.browser?.sanitizationVersion)].filter((value): value is string => Boolean(value))) }
    }
  };
  return {
    domain, canonicalDomain: domain, researchBatchId: result.batchId, researchBatchDomainResultId: result.id, sourceIdentity: canonical.source.sourceIdentity,
    terminalClassification: input.terminalClassification, terminalReasonCode: input.terminalReasonCode,
    schemaVersion: canonical.schemaVersion, observationVersion: canonical.observationVersion, startedAt: result.startedAt, finishedAt: input.finishedAt,
    counters: canonical.observation.counters, requestedUrls, successfulUrls, failureSummaries: canonical.observation.failureSummaries,
    policyMetadata: canonical.observation.policyMetadata, authBoundaryMetadata: canonical.observation.authBoundaryMetadata, partialFacts,
    sanitizedObservations: canonical.observation.sanitizedObservations, contentHashes: canonical.observation.contentHashes, provenance: canonical.observation.provenance,
    artifactHash: digest(canonical)
  };
}

function httpObservation(row: Record<string, unknown> | null, domain: string) {
  if (!row) return emptyObservation();
  const pages = records(row.pageSummaries);
  const requestedUrls = unique([safeUrl(row.sourceUrl), ...strings(row.visitedUrls).map(safeUrl), ...pages.flatMap((page) => [safeUrl(page.url), safeUrl(page.finalUrl)])]);
  const successfulUrls = unique([safeUrl(row.finalUrl), ...pages.filter((page) => status(page.status) >= 200 && status(page.status) < 400).map((page) => safeUrl(page.finalUrl ?? page.url))]);
  const partialFacts = pages.flatMap((page, index) => pageFacts("http", String(row.id), dateValue(row.observedAt), page, index, domain));
  const blockedReason = stringValue(row.blockedReason);
  return {
    requestedUrls, successfulUrls, partialFacts,
    failures: blockedReason ? [{ source: "http", classification: blockedReason, httpStatus: numberValue(row.httpStatus), durationMs: nonnegative(numberValue(row.durationMs)) }] : [],
    policy: { policyUncertain: Boolean(row.policyUncertain), ...(blockedReason?.startsWith("robots_") ? { robots: { outcome: blockedReason, httpStatus: numberValue(row.httpStatus) } } : {}) },
    contentHash: hashValue(row.contentHash),
    value: sanitize({ id: row.id, sourceUrl: row.sourceUrl, finalUrl: row.finalUrl, observedAt: row.observedAt, httpStatus: row.httpStatus, requestCount: row.requestCount, pagesAttempted: row.pagesAttempted, pagesSucceeded: row.pagesSucceeded, durationMs: row.durationMs, blockedReason, policyUncertain: row.policyUncertain, observedEntrypoints: row.observedEntrypoints, pageSummaries: pages }) as Record<string, unknown>
  };
}

function browserObservation(row: Record<string, unknown> | null, domain: string) {
  if (!row) return emptyObservation();
  const pages = records(row.pageObservations);
  const requestedUrls = unique([safeUrl(row.sourceUrl), ...pages.map((page) => safeUrl(page.approvedUrl))]);
  const successfulUrls = unique([safeUrl(row.finalUrl), ...pages.filter((page) => String(page.status).toLowerCase() === "completed").map((page) => safeUrl(page.finalUrl ?? page.approvedUrl))]);
  const partialFacts = pages.flatMap((page, index) => pageFacts("browser", String(row.id), dateValue(row.observedAt), page, index, domain));
  const blockedReason = stringValue(row.blockedReason);
  return {
    requestedUrls, successfulUrls, partialFacts,
    failures: blockedReason ? [{ source: "browser", classification: blockedReason, durationMs: nonnegative(numberValue(row.durationMs)) }] : [], policy: {}, contentHash: hashValue(row.contentHash),
    value: sanitize({ id: row.id, sourceUrl: row.sourceUrl, finalUrl: row.finalUrl, observedAt: row.observedAt, pageStatus: row.pageStatus, browserVersion: row.browserVersion, durationMs: row.durationMs, browserSeconds: row.browserSeconds, externalRequestCount: row.externalRequestCount, blockedRequestCount: row.blockedRequestCount, blockedReason, observedEntrypoints: row.observedEntrypoints, forms: row.forms, inputs: row.inputs, buttons: row.buttons, labels: row.labels, pageObservations: pages }) as Record<string, unknown>
  };
}

function emptyObservation() { return { requestedUrls: [] as string[], successfulUrls: [] as string[], partialFacts: [] as Array<Record<string, unknown>>, failures: [] as Array<Record<string, unknown>>, policy: {} as Record<string, unknown>, contentHash: undefined as string | undefined, value: undefined as Record<string, unknown> | undefined }; }
function pageFacts(mode: "http" | "browser", sourceId: string, observedAt: string | undefined, page: Record<string, unknown>, index: number, domain: string) {
  const url = safeUrl(page.finalUrl ?? page.url ?? page.approvedUrl);
  const value = sanitize({ formCount: records(page.forms).length, controlCount: records(page.controls).length + records(page.semanticTargets).length, title: page.title, semanticPageType: page.semanticPageType, forms: page.forms, controls: page.controls ?? page.semanticTargets }) as Record<string, unknown>;
  return url ? [{ kind: "PARTIAL_PAGE_OBSERVATION", url, value, provenance: { mode, sourceId, observedAt, pageIndex: index, domain } }] : [];
}
function toData(value: ArtifactValue) { return { ...value, counters: value.counters as Prisma.InputJsonValue, requestedUrls: value.requestedUrls as Prisma.InputJsonValue, successfulUrls: value.successfulUrls as Prisma.InputJsonValue, failureSummaries: value.failureSummaries as Prisma.InputJsonValue, policyMetadata: value.policyMetadata as Prisma.InputJsonValue, authBoundaryMetadata: value.authBoundaryMetadata as Prisma.InputJsonValue, partialFacts: value.partialFacts as Prisma.InputJsonValue, sanitizedObservations: value.sanitizedObservations as Prisma.InputJsonValue, contentHashes: value.contentHashes as Prisma.InputJsonValue, provenance: value.provenance as Prisma.InputJsonValue }; }
function canonicalRow(row: Record<string, any>) { return { schemaVersion: row.schemaVersion, observationVersion: row.observationVersion, domain: row.domain, canonicalDomain: row.canonicalDomain, source: { sourceIdentity: row.sourceIdentity, researchBatchId: row.researchBatchId, researchBatchDomainResultId: row.researchBatchDomainResultId, resultHash: (row.provenance as any)?.resultHash ?? null, selectionSnapshot: (row.provenance as any)?.selectionSnapshot ?? {} }, terminal: { classification: row.terminalClassification, reasonCode: row.terminalReasonCode, interpretation: (row.provenance as any)?.interpretation ?? {} }, observation: { startedAt: row.startedAt.toISOString(), finishedAt: row.finishedAt.toISOString(), counters: row.counters, requestedUrls: row.requestedUrls, successfulUrls: row.successfulUrls, failureSummaries: row.failureSummaries, policyMetadata: row.policyMetadata, authBoundaryMetadata: row.authBoundaryMetadata, partialFacts: row.partialFacts, sanitizedObservations: row.sanitizedObservations, contentHashes: row.contentHashes, provenance: row.provenance } }; }
function terminalReason(status: string, reason: string) { return status !== "EVIDENCE_READY" && /^[a-z0-9_:-]{3,120}$/u.test(reason); }
function normalizeDomain(value: string) { const domain = value.trim().toLowerCase().replace(/\.$/u, ""); if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(domain)) throw new Error("terminal_observation_domain_invalid"); return domain; }
function stringId(value: unknown) { return typeof value === "string" && value ? value : null; }
function stringValue(value: unknown) { return typeof value === "string" && value ? value : undefined; }
function dateValue(value: unknown) { return value instanceof Date ? value.toISOString() : stringValue(value); }
function numberValue(value: unknown) { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function nonnegative(value: number | undefined) { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0; }
function status(value: unknown) { return numberValue(value) ?? 0; }
function hashValue(value: unknown) { return typeof value === "string" && /^[a-f0-9]{16,128}$/iu.test(value) ? value.toLowerCase() : undefined; }
function records(value: unknown) { return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)).slice(0, 32) : []; }
function record(value: unknown) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function strings(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 64) : []; }
function safeUrl(value: unknown) { try { const url = new URL(String(value)); if (!/^https?:$/u.test(url.protocol) || url.username || url.password) return ""; url.hash = ""; url.search = ""; return url.toString(); } catch { return ""; } }
function unique(values: string[]) { return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b)); }
function compare(left: unknown, right: unknown) { return stableSerialize(left).localeCompare(stableSerialize(right)); }
function sanitize(value: unknown, key = ""): unknown { if (/(?:token|cookie|authorization|csrf|secret|credential|password|html|body|header|screenshot|trace)/iu.test(key)) return "[REDACTED]"; if (value instanceof Date) return value.toISOString(); if (Array.isArray(value)) return value.slice(0, 32).map((item) => sanitize(item)); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).slice(0, 48).map(([name, item]) => [name, sanitize(item, name)])); if (typeof value === "string") return /(?:token|cookie|authorization|csrf|secret|credential|password)/iu.test(value) || /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu.test(value) ? "[REDACTED]" : value.slice(0, 240); return value; }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function isHash(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function freeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) freeze(child); } return value; }
