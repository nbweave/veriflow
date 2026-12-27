import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { PlatformTerminalReadonlyObservationArtifactService } from "./platform-terminal-readonly-observation-artifact.service";

const databaseUrl = process.env.RESEARCH_BATCH_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("TerminalReadonlyObservationArtifact on PostgreSQL", () => {
  it("persists one sanitized immutable artifact per exact terminal source without mutating packages or qualifications", async () => {
    const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    const suffix = randomUUID().slice(0, 8);
    const startedAt = new Date("2026-08-08T01:00:00.000Z");
    const finishedAt = new Date("2026-08-08T01:00:05.000Z");
    try {
      const site = await prisma.site.create({ data: { domain: `terminal-${suffix}.example.test`, url: `https://terminal-${suffix}.example.test/`, status: "candidate", automationAllowed: true } });
      const batch = await prisma.researchBatch.create({ data: { idempotencyKey: `terminal-${suffix}`, selectionHash: "a".repeat(64) } });
      const result = await prisma.researchBatchDomainResult.create({ data: { batchId: batch.id, siteId: site.id, ordinal: 0, domain: site.domain, sourceUrl: site.url, workStatus: "RUNNING", phase: "HTTP_COMPLETE", startedAt } });
      const http = await prisma.anonymousSiteEnrichment.create({ data: { siteId: site.id, sourceUrl: site.url, finalUrl: site.url, mode: "http", httpStatus: 200, visitedUrls: [site.url], pageSummaries: [{ url: site.url, finalUrl: site.url, status: 200, title: "Terminal fixture", forms: [{ name: "safe" }], controls: [{ name: "safe" }], password: "must-not-persist" }], observedEntrypoints: { login: `${site.url}login` }, policyUncertain: false, blockedReason: "timeout", sanitizationVersion: "fixture-v1", contentHash: "b".repeat(64), requestCount: 1, pagesAttempted: 1, pagesSucceeded: 1, durationMs: 5 } });
      await prisma.researchBatchDomainResult.update({ where: { id: result.id }, data: { httpEnrichmentId: http.id, httpRequestsUsed: 1 } });
      const service = new PlatformTerminalReadonlyObservationArtifactService(prisma as never);
      const value = await service.terminalize(result.id, "TECHNICAL_BLOCKER", "http_timeout", { sourceId: http.id, authorization: "never" }, "c".repeat(64), finishedAt);
      const artifact = await prisma.terminalReadonlyObservationArtifact.findUniqueOrThrow({ where: { researchBatchDomainResultId: result.id } });
      expect(Object.isFrozen(value)).toBe(true);
      expect(artifact.artifactHash).toBe(value.artifactHash);
      expect(JSON.stringify(artifact)).not.toMatch(/must-not-persist|never/);
      expect(await service.backfill(result.id)).toMatchObject({ id: artifact.id, artifactHash: artifact.artifactHash });
      expect(await prisma.terminalReadonlyObservationArtifact.count({ where: { researchBatchDomainResultId: result.id } })).toBe(1);
      await expect(prisma.terminalReadonlyObservationArtifact.update({ where: { id: artifact.id }, data: { domain: "changed.example.test" } })).rejects.toThrow("TerminalReadonlyObservationArtifact is immutable");
      await expect(prisma.terminalReadonlyObservationArtifact.delete({ where: { id: artifact.id } })).rejects.toThrow("TerminalReadonlyObservationArtifact is immutable");
      expect(await prisma.siteEvidencePackage.count({ where: { resultId: result.id } })).toBe(0);
      expect(await prisma.evidenceQualification.count({ where: { domain: site.domain } })).toBe(0);
    } finally { await prisma.$disconnect(); }
  }, 30_000);
});
