import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { normalizeDomain } from "@veriflow/shared";
import { AuditRequestContext } from "../common/audit-request-context";
import { PrismaService } from "../prisma/prisma.service";
import { CMS_REQUIRED_PERMISSION_SCOPES } from "./cms-permission-gate";
import {
  hashOwnershipValue,
  OWNERSHIP_DNS_LABEL,
  ownershipHttpPath,
  ownershipProofPayload,
  type OwnershipProofDependencies,
  verifyOwnershipProof
} from "./site-ownership-verification";

const MAX_BATCH = 500;
const MAX_VERIFY_LIMIT = 100;
const MAX_CONCURRENCY = 10;
const METHODS = ["dns_txt", "http_well_known"];

export interface IssueSiteOwnershipBatchDto {
  schemaVersion?: unknown;
  source?: unknown;
  entries?: unknown;
  ttlHours?: unknown;
  confirmAuthority?: unknown;
}

export interface VerifySiteOwnershipBatchDto {
  limit?: unknown;
  concurrency?: unknown;
}

interface ParsedOwnershipEntry { url: string; hostAscii: string; siteDomain: string }

@Injectable()
export class SiteOwnershipChallengeService {
  constructor(private readonly prisma: PrismaService, private readonly auditContext: AuditRequestContext) {}

  async issue(input: IssueSiteOwnershipBatchDto, idempotencyKey: string | undefined, userId: string) {
    const parsed = parseIssue(input, idempotencyKey);
    const keyHash = sha256(parsed.idempotencyKey);
    const requestDigest = sha256(JSON.stringify({
      schemaVersion: 1,
      source: parsed.source,
      ttlHours: parsed.ttlHours,
      entries: parsed.entries.slice().sort((a, b) => a.hostAscii.localeCompare(b.hostAscii))
    }));
    const existing = await this.prisma.siteOwnershipVerificationBatch.findUnique({
      where: { createdByUserId_idempotencyKeyHash: { createdByUserId: userId, idempotencyKeyHash: keyHash } },
      include: { challenges: { orderBy: { hostAscii: "asc" } } }
    });
    if (existing) {
      if (existing.requestDigest !== requestDigest) throw new ConflictException("Idempotency-Key was already used with a different ownership batch");
      return renderBatch(existing, true);
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + parsed.ttlHours * 60 * 60 * 1_000);
    const prepared = parsed.entries.map((entry) => {
      const id = randomUUID();
      const publicNonce = randomBytes(32).toString("base64url");
      const scope = [...CMS_REQUIRED_PERMISSION_SCOPES].sort();
      const payload = ownershipProofPayload({ id, scope, publicNonce });
      return { id, ...entry, publicNonce, scope, payload, expectedValueHash: hashOwnershipValue(payload) };
    });

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const batch = await tx.siteOwnershipVerificationBatch.create({
          data: {
            source: parsed.source,
            idempotencyKeyHash: keyHash,
            requestDigest,
            entryCount: prepared.length,
            expiresAt,
            authorityConfirmedAt: now,
            createdByUserId: userId,
            challenges: {
              create: prepared.map(({ id, hostAscii, siteDomain, publicNonce, scope, expectedValueHash }) => ({
                id, hostAscii, siteDomain, methods: METHODS, scope, publicNonce, expectedValueHash, expiresAt
              }))
            }
          },
          include: { challenges: { orderBy: { hostAscii: "asc" } } }
        });
        await tx.auditEvent.create({
          data: {
            userId,
            action: "site.ownership_verification.batch_created",
            entity: "site_ownership_verification_batch",
            entityId: batch.id,
            metadata: {
              requestDigest,
              source: parsed.source,
              entryCount: prepared.length,
              expiresAt: expiresAt.toISOString(),
              authorityConfirmed: true,
              scope: [...CMS_REQUIRED_PERMISSION_SCOPES]
            } as Prisma.InputJsonValue
          }
        });
        return batch;
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 120_000 });
      this.auditContext.markWritten();
      return renderBatch(created, false);
    } catch (error) {
      if (isUniqueConstraint(error)) {
        const replay = await this.prisma.siteOwnershipVerificationBatch.findUnique({
          where: { createdByUserId_idempotencyKeyHash: { createdByUserId: userId, idempotencyKeyHash: keyHash } },
          include: { challenges: { orderBy: { hostAscii: "asc" } } }
        });
        if (replay?.requestDigest === requestDigest) return renderBatch(replay, true);
        if (replay) throw new ConflictException("Idempotency-Key was already used with a different ownership batch");
      }
      throw error;
    }
  }

  async get(batchId: string) {
    const batch = await this.prisma.siteOwnershipVerificationBatch.findUnique({
      where: { id: batchId }, include: { challenges: { orderBy: { hostAscii: "asc" } } }
    });
    if (!batch) throw new NotFoundException("Ownership verification batch not found");
    return renderBatch(batch, true);
  }

  async list(limit?: string) {
    const take = parseInteger(limit, "limit", 1, 100, 25);
    return this.prisma.siteOwnershipVerificationBatch.findMany({
      orderBy: { createdAt: "desc" }, take,
      select: { id: true, source: true, entryCount: true, expiresAt: true, createdAt: true }
    });
  }

  async verifyBatch(
    batchId: string,
    input: VerifySiteOwnershipBatchDto,
    userId: string,
    dependencies: OwnershipProofDependencies = {}
  ) {
    const limit = parseInteger(input?.limit, "limit", 1, MAX_VERIFY_LIMIT, MAX_VERIFY_LIMIT);
    const concurrency = parseInteger(input?.concurrency, "concurrency", 1, MAX_CONCURRENCY, 5);
    const batch = await this.prisma.siteOwnershipVerificationBatch.findUnique({ where: { id: batchId } });
    if (!batch) throw new NotFoundException("Ownership verification batch not found");
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.siteOwnershipChallenge.updateMany({
        where: { batchId, status: "verifying", leaseUntil: { lte: now } },
        data: { status: "pending", leaseUntil: null, lastFailureCode: "verification_lease_recovered" }
      }),
      this.prisma.siteOwnershipChallenge.updateMany({
        where: { batchId, status: { in: ["pending", "verifying"] }, expiresAt: { lte: now } },
        data: { status: "expired", leaseUntil: null, lastFailureCode: "challenge_expired" }
      })
    ]);
    const candidates = await this.prisma.siteOwnershipChallenge.findMany({
      where: {
        batchId,
        status: "pending",
        expiresAt: { gt: now },
        OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }]
      },
      orderBy: { createdAt: "asc" },
      take: limit
    });

    const checks = await mapWithConcurrency(candidates, concurrency, async (challenge) => {
      const claimedAt = new Date();
      const claim = await this.prisma.siteOwnershipChallenge.updateMany({
        where: { id: challenge.id, status: "pending", expiresAt: { gt: claimedAt } },
        data: { status: "verifying", leaseUntil: new Date(claimedAt.getTime() + 60_000), lastAttemptAt: claimedAt, attemptCount: { increment: 1 } }
      });
      if (claim.count !== 1) return { id: challenge.id, hostAscii: challenge.hostAscii, status: "not_claimed" };
      const proof = await verifyOwnershipProof(challenge, dependencies);
      const completedAt = new Date();
      if (proof.verified && proof.method) {
        const proofValidUntil = new Date(Math.min(challenge.expiresAt.getTime(), completedAt.getTime() + 24 * 60 * 60 * 1_000));
        const saved = await this.prisma.siteOwnershipChallenge.updateMany({
          where: { id: challenge.id, status: "verifying" },
          data: {
            status: "verified", verifiedAt: completedAt, proofValidUntil, verifiedMethod: proof.method,
            leaseUntil: null, nextAttemptAt: null, lastFailureCode: null, lastObservationHash: proof.observationHash ?? null
          }
        });
        if (saved.count !== 1) return { id: challenge.id, hostAscii: challenge.hostAscii, status: "verification_lease_lost" };
        return { id: challenge.id, hostAscii: challenge.hostAscii, status: "verified", method: proof.method, proofValidUntil };
      }
      const backoffSeconds = Math.min(900, 15 * 2 ** Math.min(challenge.attemptCount, 6));
      const saved = await this.prisma.siteOwnershipChallenge.updateMany({
        where: { id: challenge.id, status: "verifying" },
        data: {
          status: "pending", leaseUntil: null, nextAttemptAt: new Date(completedAt.getTime() + backoffSeconds * 1_000),
          lastFailureCode: proof.reason.slice(0, 300), lastObservationHash: proof.observationHash ?? null
        }
      });
      if (saved.count !== 1) return { id: challenge.id, hostAscii: challenge.hostAscii, status: "verification_lease_lost" };
      return { id: challenge.id, hostAscii: challenge.hostAscii, status: "pending", reason: proof.reason, retryAfterSeconds: backoffSeconds };
    });
    const counts = await this.prisma.siteOwnershipChallenge.groupBy({ by: ["status"], where: { batchId }, _count: { _all: true } });
    await this.prisma.auditEvent.create({
      data: {
        userId,
        action: "site.ownership_verification.batch_checked",
        entity: "site_ownership_verification_batch",
        entityId: batchId,
        metadata: { checked: checks.length, counts, externalMutation: false } as Prisma.InputJsonValue
      }
    });
    this.auditContext.markWritten();
    return { batchId, checked: checks.length, counts: Object.fromEntries(counts.map((row) => [row.status, row._count._all])), challenges: checks };
  }
}

function parseIssue(input: IssueSiteOwnershipBatchDto, idempotencyKey: string | undefined) {
  if (input && typeof input === "object") {
    const allowed = new Set(["schemaVersion", "source", "entries", "ttlHours", "confirmAuthority"]);
    const unknown = Object.keys(input).filter((field) => !allowed.has(field));
    if (unknown.length) throw new BadRequestException(`Unknown ownership batch fields: ${unknown.join(", ")}`);
  }
  if (input?.schemaVersion !== 1) throw new BadRequestException("schemaVersion must be 1");
  if (input?.confirmAuthority !== true) throw new BadRequestException("confirmAuthority=true is required");
  const source = typeof input?.source === "string" ? input.source.trim() : "";
  if (!source || source.length > 300) throw new BadRequestException("source must be a non-empty string up to 300 characters");
  if (!idempotencyKey || idempotencyKey.trim().length < 8 || idempotencyKey.trim().length > 200) {
    throw new BadRequestException("Idempotency-Key header must contain 8-200 characters");
  }
  if (!Array.isArray(input?.entries) || !input.entries.length || input.entries.length > MAX_BATCH) {
    throw new BadRequestException(`entries must be an array with 1-${MAX_BATCH} items`);
  }
  const entries = input.entries.map((value, index) => parseEntry(value, index));
  if (new Set(entries.map(({ hostAscii }) => hostAscii)).size !== entries.length) throw new BadRequestException("entries contain duplicate exact hosts");
  return { source, idempotencyKey: idempotencyKey.trim(), ttlHours: parseInteger(input.ttlHours, "ttlHours", 1, 168, 48), entries };
}

function parseEntry(value: unknown, index: number): ParsedOwnershipEntry {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => key !== "url")) {
    throw new BadRequestException(`entries[${index}] must contain only url`);
  }
  const raw = (value as { url?: unknown }).url;
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2_000) throw new BadRequestException(`entries[${index}].url is invalid`);
  let url: URL;
  try { url = new URL(raw); } catch { throw new BadRequestException(`entries[${index}].url must be an absolute HTTPS URL`); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) {
    throw new BadRequestException(`entries[${index}].url must use credential-free standard-port HTTPS without query or fragment`);
  }
  const hostAscii = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!isPublicDnsName(hostAscii)) throw new BadRequestException(`entries[${index}].url must use a public DNS hostname`);
  const siteDomain = normalizeDomain(hostAscii);
  return { url: url.toString(), hostAscii, siteDomain };
}

function isPublicDnsName(hostname: string) {
  if (!hostname || hostname.length > 253 || !hostname.includes(".")) return false;
  if (["localhost", "local", "internal", "test", "invalid", "example"].some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))) return false;
  return hostname.split(".").every((label) => Boolean(label) && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

function renderBatch(batch: { id: string; source: string; requestDigest: string; entryCount: number; expiresAt: Date; createdAt: Date; challenges: Array<{ id: string; hostAscii: string; siteDomain: string; scope: string[]; publicNonce: string; expectedValueHash: string; status: string; verifiedAt: Date | null; proofValidUntil: Date | null; verifiedMethod: string | null; lastFailureCode: string | null; consumedAt: Date | null }> }, replayed: boolean) {
  return {
    id: batch.id, source: batch.source, requestDigest: batch.requestDigest, entryCount: batch.entryCount,
    expiresAt: batch.expiresAt, createdAt: batch.createdAt, replayed,
    challenges: batch.challenges.map((challenge) => {
      const value = ownershipProofPayload({ id: challenge.id, scope: challenge.scope, publicNonce: challenge.publicNonce });
      return {
        id: challenge.id, exactHost: challenge.hostAscii, siteDomain: challenge.siteDomain, status: challenge.status,
        verifiedAt: challenge.verifiedAt, proofValidUntil: challenge.proofValidUntil, verifiedMethod: challenge.verifiedMethod,
        lastFailureCode: challenge.lastFailureCode, consumedAt: challenge.consumedAt,
        dns: { name: `${OWNERSHIP_DNS_LABEL}.${challenge.hostAscii}`, type: "TXT", value },
        http: { url: `https://${challenge.hostAscii}${ownershipHttpPath(challenge.id)}`, body: value }
      };
    })
  };
}

function parseInteger(value: unknown, field: string, min: number, max: number, fallback: number) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = typeof value === "string" ? Number(value) : value;
  if (!Number.isInteger(parsed) || (parsed as number) < min || (parsed as number) > max) {
    throw new BadRequestException(`${field} must be an integer between ${min} and ${max}`);
  }
  return parsed as number;
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) { const index = cursor++; if (index >= items.length) return; results[index] = await worker(items[index]); }
  }));
  return results;
}

function isUniqueConstraint(error: unknown) { return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"; }
function sha256(value: string) { return createHash("sha256").update(value).digest("hex"); }
