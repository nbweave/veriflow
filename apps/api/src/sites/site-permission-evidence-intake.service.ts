import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma, SiteStatus } from "@prisma/client";
import { AuditRequestContext } from "../common/audit-request-context";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { PrismaService } from "../prisma/prisma.service";
import {
  parseSitePermissionEvidenceRegistry,
  permissionEvidenceHistoryReason,
  permissionEvidenceMarker,
  permissionScopesForEvidence,
  permissionSourceForEvidence,
  SitePermissionEvidenceRegistryError,
  type SitePermissionEvidenceEntry,
  type SitePermissionEvidenceIntakeDto
} from "./site-permission-evidence-registry";

const PERMISSION_EVIDENCE_INTAKE_WRITER = buildWriterStamp("site-permission-evidence-intake");

@Injectable()
export class SitePermissionEvidenceIntakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditContext: AuditRequestContext
  ) {}

  async intake(input: SitePermissionEvidenceIntakeDto, userId?: string) {
    let registry;
    try {
      registry = parseSitePermissionEvidenceRegistry(input);
    } catch (error) {
      if (error instanceof SitePermissionEvidenceRegistryError) {
        throw new BadRequestException({ message: error.message, issues: error.issues });
      }
      throw error;
    }

    if (!registry.apply) {
      const sites = await this.prisma.site.findMany({
        where: { domain: { in: registry.entries.map((entry) => entry.domain) } },
        select: {
          id: true,
          domain: true,
          status: true,
          automationAllowed: true,
          permissionSource: true,
          notes: true
        }
      });
      const ordered = matchRegistrySites(registry.entries, sites);
      return buildResult("dry-run", registry, ordered);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const sites = await tx.site.findMany({
        where: { domain: { in: registry.entries.map((entry) => entry.domain) } },
        select: {
          id: true,
          domain: true,
          status: true,
          automationAllowed: true,
          permissionSource: true,
          notes: true
        }
      });
      const ordered = matchRegistrySites(registry.entries, sites);
      const histories: Prisma.SiteStatusHistoryCreateManyInput[] = [];
      const audits: Prisma.AuditEventCreateManyInput[] = [];
      const evidenceRows: Prisma.SitePermissionEvidenceCreateManyInput[] = [];
      let applied = 0;
      let replayed = 0;

      for (const item of ordered) {
        evidenceRows.push({
          siteId: item.site.id,
          evidenceType: item.entry.evidenceType,
          evidenceReference: item.entry.evidenceReference,
          registrySource: registry.source,
          registryDigest: registry.digest,
          registryRow: item.entry.row,
          scope: permissionScopesForEvidence(item.entry),
          note: item.entry.note,
          appliedByUserId: userId,
          ...PERMISSION_EVIDENCE_INTAKE_WRITER,
        });
        const proposedPermissionSource = permissionSourceForEvidence(item.entry);
        const marker = permissionEvidenceMarker(registry.digest);
        const alreadyApplied = item.site.permissionSource === proposedPermissionSource && item.site.notes?.includes(marker);
        if (alreadyApplied) {
          replayed += 1;
          continue;
        }

        const reason = permissionEvidenceHistoryReason(
          registry,
          item.entry,
          item.site.status,
          item.site.permissionSource
        );
        await tx.site.update({
          where: { id: item.site.id },
          data: {
            permissionSource: proposedPermissionSource,
            notes: appendSiteNote(item.site.notes, reason)
          }
        });
        histories.push({
          siteId: item.site.id,
          from: item.site.status,
          to: item.site.status,
          reason
        });
        audits.push({
          userId,
          action: "site.permission_evidence.apply",
          entity: "site",
          entityId: item.site.id,
          metadata: {
            registrySource: registry.source,
            registryDigest: registry.digest,
            registryRow: item.entry.row,
            domain: item.entry.domain,
            evidenceType: item.entry.evidenceType,
            evidenceReference: item.entry.evidenceReference,
            ...(item.entry.note ? { note: item.entry.note } : {}),
            previousPermissionSource: item.site.permissionSource,
            proposedPermissionSource,
            statusBefore: item.site.status,
            statusAfter: item.site.status,
            automationAllowedBefore: item.site.automationAllowed,
            automationAllowedAfter: item.site.automationAllowed
          } as Prisma.InputJsonValue
        });
        applied += 1;
      }

      if (histories.length) await tx.siteStatusHistory.createMany({ data: histories });
      if (audits.length) await tx.auditEvent.createMany({ data: audits });
      const evidenceCreated = evidenceRows.length
        ? (await tx.sitePermissionEvidence.createMany({ data: evidenceRows, skipDuplicates: true })).count
        : 0;
      await tx.auditEvent.create({
        data: {
          userId,
          action: "site.permission_evidence.registry_apply",
          entity: "site_permission_registry",
          entityId: registry.digest,
          metadata: {
            registrySource: registry.source,
            registryDigest: registry.digest,
            entryCount: registry.entries.length,
            applied,
            replayed,
            evidenceCreated,
            evidenceReplayed: evidenceRows.length - evidenceCreated,
            statusMutation: false,
            automationAllowedMutation: false,
            externalMutation: false
          }
        }
      });

      return buildResult("apply", registry, ordered, {
        applied,
        replayed,
        evidenceCreated,
        evidenceReplayed: evidenceRows.length - evidenceCreated
      });
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 120_000
    });

    this.auditContext.markWritten();
    return result;
  }
}

interface RegistrySite {
  id: string;
  domain: string;
  status: SiteStatus;
  automationAllowed: boolean;
  permissionSource: string | null;
  notes: string | null;
}

function matchRegistrySites(entries: SitePermissionEvidenceEntry[], sites: RegistrySite[]) {
  const byDomain = new Map(sites.map((site) => [site.domain, site]));
  const unknown = entries.filter((entry) => !byDomain.has(entry.domain));
  if (unknown.length) {
    throw new BadRequestException({
      message: "Permission evidence registry contains unknown sites",
      issues: unknown.map((entry) => ({
        row: entry.row,
        field: "domain",
        message: `Site domain is not present in the database: ${entry.domain}`
      }))
    });
  }
  return entries.map((entry) => ({ entry, site: byDomain.get(entry.domain)! }));
}

function buildResult(
  mode: "dry-run" | "apply",
  registry: ReturnType<typeof parseSitePermissionEvidenceRegistry>,
  ordered: ReturnType<typeof matchRegistrySites>,
  counts?: { applied: number; replayed: number; evidenceCreated?: number; evidenceReplayed?: number }
) {
  return {
    mode,
    applied: counts?.applied ?? 0,
    replayed: counts?.replayed ?? 0,
    evidenceCreated: counts?.evidenceCreated ?? 0,
    evidenceReplayed: counts?.evidenceReplayed ?? 0,
    validated: ordered.length,
    registrySource: registry.source,
    registryDigest: registry.digest,
    safety: {
      statusChanged: false,
      automationAllowedChanged: false,
      structuredPermissionEvidenceChanged: (counts?.evidenceCreated ?? 0) > 0,
      externalMutationCreated: false
    },
    sites: ordered.map(({ entry, site }) => {
      const proposedPermissionSource = permissionSourceForEvidence(entry);
      return {
        id: site.id,
        domain: site.domain,
        row: entry.row,
        status: site.status,
        automationAllowed: site.automationAllowed,
        currentPermissionSource: site.permissionSource,
        proposedPermissionSource,
        alreadyApplied: site.permissionSource === proposedPermissionSource
          && Boolean(site.notes?.includes(permissionEvidenceMarker(registry.digest)))
      };
    })
  };
}

function appendSiteNote(existing: string | null, note: string) {
  const current = existing?.trim();
  return current ? `${current}\n${note}` : note;
}
