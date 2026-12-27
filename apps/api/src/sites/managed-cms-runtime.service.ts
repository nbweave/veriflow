import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JobPurpose, Prisma } from "@prisma/client";
import { AuditService } from "../common/audit.service";
import { CmsCredentialSecretError, readCmsCredentialSecret } from "../common/secret-store";
import { QueueService } from "../common/queue.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  activeCmsPermissionWhere,
  type CmsPermissionEvidenceLike,
  cmsCredentialRuntimeFailure,
  cmsPermissionEvidenceFailure
} from "./cms-permission-gate";
import { hasExplicitSiteMutationPermission } from "./site-mutation-permission";
import { createScenarioSmokeJob, ScenarioSmokeJobError } from "./scenario-smoke-job";
import { probeWordPressCapabilities } from "./wordpress-capability-probe";

export interface CmsPublicationCanaryDto {
  confirmExternalWrite: boolean;
  targetUrl?: string;
  anchor?: string;
  description?: string;
  timeoutSeconds?: number;
}

export interface CmsCredentialProbeBatchDto {
  credentialIds?: string[];
  limit?: number;
  concurrency?: number;
}

export interface CmsPublicationCanaryBatchDto extends Omit<CmsPublicationCanaryDto, "confirmExternalWrite"> {
  credentialIds?: string[];
  limit?: number;
  waveSize?: number;
  concurrency?: number;
  dryRun?: boolean;
  confirmExternalWrite?: boolean;
}

@Injectable()
export class ManagedCmsRuntimeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly config: ConfigService
  ) {}

  async probe(siteId: string, credentialId: string, userId?: string) {
    const credential = await this.requireCredential(siteId, credentialId);
    const evidence = await this.findActivePermission(siteId);
    const permissionFailure = cmsPermissionEvidenceFailure(evidence, siteId);
    if (permissionFailure || !hasExplicitSiteMutationPermission(credential.site)) {
      throw new BadRequestException(permissionFailure ?? "site_permission_not_recorded");
    }

    let secret;
    try {
      secret = await readCmsCredentialSecret(credential.vaultRef, {
        cmsFamily: credential.cmsFamily,
        authMethod: credential.authMethod,
        version: credential.version
      });
    } catch (error) {
      const code = error instanceof CmsCredentialSecretError ? error.code : "cms_secret_resolution_failed";
      await this.prisma.sitePublishingCredential.update({
        where: { id: credential.id },
        data: { status: "candidate", lastProbeStatus: code, lastProbeDetail: code, lastProbedAt: new Date() }
      });
      throw new BadRequestException(code);
    }

    try {
      const result = await probeWordPressCapabilities({
        apiBaseUrl: credential.apiBaseUrl ?? credential.site.url,
        secret
      });
      const verified = result.auth === "yes" && result.publishAllowed === "yes" && result.routeAvailable === "yes";
      const status = verified ? "verified" : result.auth === "no" ? "rejected" : "candidate";
      await this.prisma.sitePublishingCredential.update({
        where: { id: credential.id },
        data: {
          status,
          lastProbeStatus: verified ? "verified" : "not_publishable",
          lastProbeDetail: JSON.stringify(result),
          lastProbedAt: new Date(result.checkedAt)
        }
      });
      await this.audit.write({
        userId,
        action: "site.cms_capability_probe",
        entity: "site_publishing_credential",
        entityId: credential.id,
        metadata: {
          siteId,
          cmsFamily: credential.cmsFamily,
          version: credential.version,
          verified,
          mutationCount: 0,
          auth: result.auth,
          publishAllowed: result.publishAllowed
        }
      });
      return { credentialId: credential.id, siteId, status, verified, result };
    } catch (error) {
      const code = safeProbeErrorCode(error);
      await this.prisma.sitePublishingCredential.update({
        where: { id: credential.id },
        data: {
          status: ["active", "verified"].includes(credential.status) ? credential.status : "candidate",
          lastProbeStatus: code,
          lastProbeDetail: code,
          lastProbedAt: new Date()
        }
      });
      await this.audit.write({
        userId,
        action: "site.cms_capability_probe_failed",
        entity: "site_publishing_credential",
        entityId: credential.id,
        metadata: { siteId, cmsFamily: credential.cmsFamily, version: credential.version, code, mutationCount: 0 }
      });
      throw new BadRequestException(code);
    }
  }

  async probeBatch(input: CmsCredentialProbeBatchDto = {}, userId?: string) {
    const limit = input.limit ?? 500;
    const concurrency = input.concurrency ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new BadRequestException("limit must be an integer from 1 to 500");
    }
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20) {
      throw new BadRequestException("concurrency must be an integer from 1 to 20");
    }
    const credentialIds = normalizeCredentialIds(input.credentialIds);
    if (credentialIds.length > 500) throw new BadRequestException("credentialIds cannot contain more than 500 values");

    const credentials = await this.prisma.sitePublishingCredential.findMany({
      where: {
        ...(credentialIds.length ? { id: { in: credentialIds } } : {}),
        status: { not: "retired" },
        cmsFamily: "wordpress",
        authMethod: "application_password"
      },
      orderBy: [{ lastProbedAt: "asc" }, { createdAt: "asc" }],
      take: limit,
      select: { id: true, siteId: true }
    });
    const results = await runLimited(credentials, concurrency, async (credential) => {
      try {
        const result = await this.probe(credential.siteId, credential.id, userId);
        return { credentialId: credential.id, siteId: credential.siteId, ok: true as const, status: result.status };
      } catch (error) {
        return {
          credentialId: credential.id,
          siteId: credential.siteId,
          ok: false as const,
          reason: readExceptionMessage(error)
        };
      }
    });
    return {
      selected: credentials.length,
      verified: results.filter((result) => result.ok && result.status === "verified").length,
      failed: results.filter((result) => !result.ok).length,
      results
    };
  }

  async probeDue(input: { limit?: number; concurrency?: number } = {}) {
    const now = new Date();
    const refreshBefore = new Date(now.getTime() - 12 * 60 * 60 * 1_000);
    const credentials = await this.prisma.sitePublishingCredential.findMany({
      where: {
        status: { in: ["verified", "active"] },
        cmsFamily: "wordpress",
        authMethod: "application_password",
        OR: [
          { lastProbedAt: null },
          { lastProbedAt: { lt: refreshBefore } },
          { lastProbeStatus: { not: "verified" } }
        ]
      },
      orderBy: [{ lastProbedAt: "asc" }, { createdAt: "asc" }],
      take: Math.min(500, Math.max(1, input.limit ?? 100)),
      select: { id: true, siteId: true }
    });
    const concurrency = Math.min(20, Math.max(1, input.concurrency ?? 5));
    const results = await runLimited(credentials, concurrency, async (credential) => {
      try {
        await this.probe(credential.siteId, credential.id);
        return { credentialId: credential.id, siteId: credential.siteId, ok: true as const };
      } catch (error) {
        return { credentialId: credential.id, siteId: credential.siteId, ok: false as const, reason: readExceptionMessage(error) };
      }
    });
    return { selected: credentials.length, succeeded: results.filter((result) => result.ok).length, failed: results.filter((result) => !result.ok).length, results };
  }

  async queuePublicationCanaryBatch(input: CmsPublicationCanaryBatchDto = {}, userId: string) {
    const limit = input.limit ?? 500;
    const waveSize = input.waveSize ?? 10;
    const concurrency = input.concurrency ?? 5;
    const dryRun = input.dryRun !== false;
    validateIntegerRange("limit", limit, 1, 500);
    validateIntegerRange("waveSize", waveSize, 1, 50);
    validateIntegerRange("concurrency", concurrency, 1, 10);
    if (!dryRun && input.confirmExternalWrite !== true) {
      throw new BadRequestException("confirmExternalWrite=true is required because each queued canary creates a real public CMS post");
    }
    if (!dryRun) {
      throw new BadRequestException("Apply mode moved to POST /sites/cms-canary-runs so rollout state, waves and stop-loss survive restarts");
    }
    const targetUrl = input.targetUrl?.trim() || this.config.get<string>("MVP2_SMOKE_TARGET_URL")?.trim();
    if (!targetUrl || !isSafeTargetUrl(targetUrl)) throw new BadRequestException("A valid HTTPS targetUrl is required");
    const timeoutSeconds = input.timeoutSeconds ?? 120;
    validateIntegerRange("timeoutSeconds", timeoutSeconds, 30, 300);
    const credentialIds = normalizeCredentialIds(input.credentialIds);
    if (credentialIds.length > 500) throw new BadRequestException("credentialIds cannot contain more than 500 values");

    const now = new Date();
    const credentials = await this.prisma.sitePublishingCredential.findMany({
      where: {
        ...(credentialIds.length ? { id: { in: credentialIds } } : {}),
        status: { in: ["verified", "active"] },
        cmsFamily: "wordpress",
        authMethod: "application_password"
      },
      orderBy: [{ lastProbedAt: "asc" }, { createdAt: "asc" }],
      // Readiness is evaluated after joined state is loaded. Scan beyond the
      // requested ready quota so blocked/already-runnable rows cannot starve
      // credential 501+ on later rollout calls.
      take: credentialIds.length ? Math.max(limit, credentialIds.length) : 5_000,
      include: {
        site: {
          include: {
            permissionEvidence: {
              where: activeCmsPermissionWhere(now),
              orderBy: { createdAt: "desc" },
              take: 1
            },
            scenarios: {
              orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
              take: 1
            },
            jobs: {
              where: {
                purpose: JobPurpose.cms_publication_canary,
                status: { in: ["queued", "retrying", "running"] }
              },
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { id: true, status: true }
            }
          }
        }
      }
    });

    const preview = credentials.map((credential) => {
      const reason = publicationCanaryReadinessFailure(credential, now);
      return {
        credentialId: credential.id,
        siteId: credential.siteId,
        domain: credential.site.domain,
        status: reason ? "blocked" as const : "ready" as const,
        ...(reason ? { reason } : {})
      };
    });
    const allReady = preview.filter((item) => item.status === "ready");
    const ready = allReady.slice(0, limit);
    if (dryRun) {
      return {
        mode: "dry-run" as const,
        selected: preview.length,
        ready: ready.length,
        readyTotal: allReady.length,
        blocked: preview.length - allReady.length,
        waveSize,
        queueableNow: Math.min(waveSize, ready.length),
        remainingReady: allReady.length,
        results: preview
      };
    }

    const wave = ready.slice(0, waveSize);
    const queued = await runLimited(wave, concurrency, async (item) => {
      try {
        const result = await this.queuePublicationCanary(item.siteId, item.credentialId, {
          confirmExternalWrite: true,
          targetUrl,
          anchor: input.anchor,
          description: input.description,
          timeoutSeconds
        }, userId);
        return { ...item, status: "queued" as const, jobId: result.job.id, scenarioId: result.scenario.id };
      } catch (error) {
        return { ...item, status: "failed" as const, reason: readExceptionMessage(error) };
      }
    });
    const queuedCount = queued.filter((item) => item.status === "queued").length;
    return {
      mode: "apply" as const,
      selected: preview.length,
      ready: ready.length,
      readyTotal: allReady.length,
      blocked: preview.length - allReady.length,
      waveSize,
      queued: queuedCount,
      failed: queued.filter((item) => item.status === "failed").length,
      remainingReady: Math.max(0, allReady.length - queuedCount),
      results: [...preview.filter((item) => item.status === "blocked"), ...queued]
    };
  }

  async queuePublicationCanary(
    siteId: string,
    credentialId: string,
    input: CmsPublicationCanaryDto,
    userId: string,
    cmsCanaryRunItemId?: string
  ) {
    if (input?.confirmExternalWrite !== true) {
      throw new BadRequestException("confirmExternalWrite=true is required because the canary creates a real public CMS post");
    }
    const targetUrl = input.targetUrl?.trim() || this.config.get<string>("MVP2_SMOKE_TARGET_URL")?.trim();
    if (!targetUrl || !isSafeTargetUrl(targetUrl)) throw new BadRequestException("A valid HTTPS targetUrl is required");
    const timeoutSeconds = input.timeoutSeconds ?? 120;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 300) {
      throw new BadRequestException("timeoutSeconds must be an integer from 30 to 300");
    }
    await this.queue.assertCanAcceptPlacementJobs(1);

    const prepared = await this.prisma.$transaction(async (tx) => {
      const runItem = cmsCanaryRunItemId
        ? await lockCmsCanaryRunItem(tx, cmsCanaryRunItemId, siteId, credentialId)
        : null;
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Site" WHERE "id" = ${siteId} FOR UPDATE`);
      const credential = await tx.sitePublishingCredential.findFirst({
        where: { id: credentialId, siteId },
        include: { site: true }
      });
      if (!credential) throw new NotFoundException("CMS credential binding not found");
      if (credential.site.executorType !== "cms_api") throw new BadRequestException("Site executor must be cms_api");
      if (
        ["active", "placement_only"].includes(credential.site.status) &&
        credential.site.automationAllowed &&
        ["strict_dofollow", "public_nofollow", "non_indexable"].includes(credential.site.publicLinkClass ?? "")
      ) {
        throw new BadRequestException("site_already_runnable");
      }
      if (!hasExplicitSiteMutationPermission(credential.site)) throw new BadRequestException("site_permission_not_recorded");
      const evidence = await tx.sitePermissionEvidence.findFirst({
        where: {
          siteId,
          ...(runItem ? { id: runItem.sitePermissionEvidenceId } : {}),
          ...activeCmsPermissionWhere()
        },
        orderBy: { createdAt: "desc" }
      });
      const permissionFailure = cmsPermissionEvidenceFailure(evidence, siteId);
      if (permissionFailure) throw new BadRequestException(permissionFailure);
      const credentialFailure = cmsCredentialRuntimeFailure(credential, siteId, new Date(), ["verified", "active"]);
      if (credentialFailure) throw new BadRequestException(credentialFailure);

      const latest = await tx.siteScenario.findFirst({
        where: { siteId },
        orderBy: [{ version: "desc" }, { updatedAt: "desc" }]
      });
      const schema = { kind: "cms_api", schemaVersion: 1, family: "wordpress", credentialId: credential.id };
      const scenario = latest && JSON.stringify(latest.schema) === JSON.stringify(schema)
        ? latest
        : await tx.siteScenario.create({
            data: {
              siteId,
              version: (latest?.version ?? 0) + 1,
              status: "candidate",
              schema,
              notes: "Managed WordPress REST scenario; no credential material is stored in schema."
            }
          });
      if (["queued", "running"].includes(scenario.lastSmokeStatus ?? "")) {
        throw new BadRequestException("CMS canary is already queued or running");
      }
      const smoke = await createScenarioSmokeJob(tx, { ...scenario, site: credential.site }, {
        targetUrl,
        anchor: input.anchor,
        description: input.description,
        timeoutSeconds,
        maxAttempts: 2,
        projectNumber: `CMS-CANARY-${sanitizeProjectNumber(credential.site.domain)}-${Date.now()}`,
        sitePublishingCredentialId: credential.id,
        sitePermissionEvidenceId: evidence!.id,
        purpose: JobPurpose.cms_publication_canary
      });
      if (runItem) {
        const attached = await tx.cmsCanaryRunItem.updateMany({
          where: { id: runItem.id, state: "queue_pending", jobId: null },
          data: { jobId: smoke.job.id, reason: null, diagnosticClass: null }
        });
        if (attached.count !== 1) throw new ConflictException("CMS canary run item job binding changed concurrently");
      }
      return { ...smoke, scenario, evidenceId: evidence!.id };
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 30_000
    }).catch((error) => {
      if (error instanceof ScenarioSmokeJobError) throw new BadRequestException(error.message);
      throw error;
    });

    await this.queue.addPlacementJob(prepared.job.id, { priority: Math.max(1, 100 - prepared.job.priority) });
    if (cmsCanaryRunItemId) {
      await this.prisma.cmsCanaryRunItem.updateMany({
        where: { id: cmsCanaryRunItemId, jobId: prepared.job.id, state: "queue_pending" },
        data: { state: "queued", queuedAt: new Date() }
      });
    }
    await this.audit.write({
      userId,
      action: "site.cms_publication_canary_queue",
      entity: "site",
      entityId: siteId,
      metadata: {
        credentialId,
        permissionEvidenceId: prepared.evidenceId,
        scenarioId: prepared.scenario.id,
        jobId: prepared.job.id,
        confirmExternalWrite: true
      }
    });
    return prepared;
  }

  private requireCredential(siteId: string, credentialId: string) {
    return this.prisma.sitePublishingCredential.findFirst({
      where: { id: credentialId, siteId, status: { not: "retired" } },
      include: { site: true }
    }).then((credential) => {
      if (!credential) throw new NotFoundException("CMS credential binding not found");
      if (credential.cmsFamily !== "wordpress" || credential.authMethod !== "application_password") {
        throw new BadRequestException("Only WordPress Application Password credentials are supported in this runtime release");
      }
      return credential;
    });
  }

  private findActivePermission(siteId: string) {
    return this.prisma.sitePermissionEvidence.findFirst({
      where: { siteId, ...activeCmsPermissionWhere() },
      orderBy: { createdAt: "desc" }
    });
  }
}

async function lockCmsCanaryRunItem(
  tx: Prisma.TransactionClient,
  itemId: string,
  siteId: string,
  credentialId: string
) {
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CmsCanaryRunItem" WHERE "id" = ${itemId} FOR UPDATE`);
  const item = await tx.cmsCanaryRunItem.findUnique({
    where: { id: itemId },
    include: { run: { select: { status: true, stopReason: true, externalWriteConfirmedAt: true } } }
  });
  if (!item) throw new NotFoundException("CMS canary run item not found");
  if (item.siteId !== siteId || item.sitePublishingCredentialId !== credentialId) {
    throw new ConflictException("CMS canary run item binding does not match requested site and credential");
  }
  if (item.state !== "queue_pending" || item.jobId) {
    throw new ConflictException("CMS canary run item is not awaiting an atomic job binding");
  }
  if (
    !["running", "observing"].includes(item.run.status) ||
    item.run.stopReason === "target_reached_draining" ||
    !item.run.externalWriteConfirmedAt
  ) {
    throw new ConflictException("CMS canary run no longer permits external writes");
  }
  return item;
}

function safeProbeErrorCode(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /^wordpress_[a-z0-9_]+$/.test(message) ? message : "wordpress_probe_failed";
}

function isSafeTargetUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port;
  } catch {
    return false;
  }
}

function sanitizeProjectNumber(input: string) {
  return input.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "site";
}

function normalizeCredentialIds(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.some((value) => typeof value !== "string" || !value.trim())) {
    throw new BadRequestException("credentialIds must be an array of non-blank strings");
  }
  return [...new Set(input.map((value) => value.trim()))];
}

function validateIntegerRange(name: string, value: number, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BadRequestException(`${name} must be an integer from ${min} to ${max}`);
  }
}

export function publicationCanaryReadinessFailure(
  credential: {
    id: string;
    siteId: string;
    cmsFamily: string;
    authMethod: string;
    status: string;
    lastProbeStatus: string | null;
    lastProbedAt: Date | null;
    site: {
      executorType: string;
      status: string;
      automationAllowed: boolean;
      publicLinkClass: string | null;
      permissionSource: string | null;
      permissionEvidence: CmsPermissionEvidenceLike[];
      scenarios: Array<{ lastSmokeStatus: string | null }>;
      jobs: Array<{ id: string; status: string }>;
    };
  },
  now: Date
) {
  if (
    ["active", "placement_only"].includes(credential.site.status) &&
    credential.site.automationAllowed &&
    ["strict_dofollow", "public_nofollow", "non_indexable"].includes(credential.site.publicLinkClass ?? "")
  ) {
    return "site_already_runnable";
  }
  if (credential.site.executorType !== "cms_api") return "site_executor_not_cms_api";
  if (!hasExplicitSiteMutationPermission(credential.site)) return "site_permission_not_recorded";
  const permissionFailure = cmsPermissionEvidenceFailure(credential.site.permissionEvidence[0], credential.siteId, now);
  if (permissionFailure) return permissionFailure;
  const credentialFailure = cmsCredentialRuntimeFailure(credential, credential.siteId, now, ["verified", "active"]);
  if (credentialFailure) return credentialFailure;
  if (credential.site.jobs.length) return "cms_canary_already_queued_or_running";
  if (["queued", "running"].includes(credential.site.scenarios[0]?.lastSmokeStatus ?? "")) {
    return "cms_canary_already_queued_or_running";
  }
  return null;
}

async function runLimited<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  }));
  return results;
}

function readExceptionMessage(error: unknown): string {
  if (error && typeof error === "object" && "response" in error) {
    const response = (error as { response?: unknown }).response;
    if (typeof response === "string") return response;
    if (response && typeof response === "object" && typeof (response as { message?: unknown }).message === "string") {
      return (response as { message: string }).message;
    }
  }
  return error instanceof Error ? error.message : "cms_probe_failed";
}
