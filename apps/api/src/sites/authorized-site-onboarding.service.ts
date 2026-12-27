import { createHash } from "node:crypto";
import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma, SiteStatus } from "@prisma/client";
import { AuditRequestContext } from "../common/audit-request-context";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { PrismaService } from "../prisma/prisma.service";
import {
  AuthorizedSiteOnboardingRegistryError,
  parseAuthorizedSiteOnboardingRegistry,
  type AuthorizedSiteOnboardingDto,
  type AuthorizedSiteOnboardingEntry,
  type ParsedAuthorizedSiteOnboardingRegistry
} from "./authorized-site-onboarding-registry";
import { hasExplicitSiteMutationPermission } from "./site-mutation-permission";
import { permissionSourceForEvidence } from "./site-permission-evidence-registry";

const AUTHORIZED_ONBOARDING_WRITER = buildWriterStamp("authorized-site-onboarding");

@Injectable()
export class AuthorizedSiteOnboardingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditContext: AuditRequestContext
  ) {}

  async intake(input: AuthorizedSiteOnboardingDto, userId: string) {
    let registry: ParsedAuthorizedSiteOnboardingRegistry;
    try {
      registry = parseAuthorizedSiteOnboardingRegistry(input);
    } catch (error) {
      if (error instanceof AuthorizedSiteOnboardingRegistryError) {
        throw new BadRequestException({ message: error.message, issues: error.issues });
      }
      throw error;
    }

    if (!registry.apply) {
      const [receipt, sites, ownershipChallenges] = await Promise.all([
        this.prisma.siteOnboardingReceipt.findUnique({ where: { digest: registry.digest } }),
        loadExistingSites(this.prisma, registry),
        loadOwnershipChallenges(this.prisma, registry)
      ]);
      const effectiveRegistry = bindOwnershipChallenges(registry, ownershipChallenges, Boolean(receipt));
      const plan = buildOnboardingPlan(effectiveRegistry, sites);
      return buildResult("dry-run", effectiveRegistry, plan, Boolean(receipt));
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const priorReceipt = await tx.siteOnboardingReceipt.findUnique({ where: { digest: registry.digest } });
      if (priorReceipt) {
        return {
          mode: "apply" as const,
          registryDigest: registry.digest,
          registrySource: registry.source,
          replayed: true,
          receipt: priorReceipt.summary,
          safety: safetySummary()
        };
      }

      const [sitesBefore, ownershipChallenges] = await Promise.all([
        loadExistingSites(tx, registry),
        loadOwnershipChallenges(tx, registry)
      ]);
      const effectiveRegistry = bindOwnershipChallenges(registry, ownershipChallenges, false);
      const plan = buildOnboardingPlan(effectiveRegistry, sitesBefore);
      assertConflictFree(plan);

      const marker = onboardingMarker(registry.digest);
      const missing = plan.filter((item) => item.siteAction === "create");
      if (missing.length) {
        await tx.site.createMany({
          data: missing.map(({ entry }) => ({
            url: entry.url,
            domain: entry.domain,
            status: SiteStatus.candidate,
            automationAllowed: false,
            executorType: entry.cmsFamily === "wordpress" ? "cms_api" : "playwright",
            permissionSource: permissionSourceForEvidence(entry),
            notes: `${marker} source=${singleLine(registry.source)}; row=${entry.row}; permission recorded; activation pending capability probe`
          }))
        });
      }

      for (const item of plan) {
        if (item.siteAction !== "update_permission" || !item.site) continue;
        await tx.site.update({
          where: { id: item.site.id },
          data: {
            url: item.entry.url,
            permissionSource: permissionSourceForEvidence(item.entry),
            notes: appendNote(
              item.site.notes,
              `${marker} source=${singleLine(registry.source)}; row=${item.entry.row}; permission recorded; status and automation unchanged`
            )
          }
        });
      }

      for (const item of plan) {
        if (!item.site || item.entry.cmsFamily !== "wordpress" || item.site.executorType === "cms_api") continue;
        await tx.site.update({
          where: { id: item.site.id },
          data: { executorType: "cms_api" }
        });
      }

      const sitesAfter = await loadExistingSites(tx, effectiveRegistry);
      const siteByDomain = new Map(sitesAfter.map((site) => [site.domain, site]));
      const evidenceRows: Prisma.SitePermissionEvidenceCreateManyInput[] = [];
      const credentialRows: Prisma.SitePublishingCredentialCreateManyInput[] = [];
      const historyRows: Prisma.SiteStatusHistoryCreateManyInput[] = [];
      const auditRows: Prisma.AuditEventCreateManyInput[] = [];

      for (const item of plan) {
        const site = siteByDomain.get(item.entry.domain);
        if (!site) throw new Error(`Onboarding invariant failed for ${item.entry.domain}`);
        evidenceRows.push({
          siteId: site.id,
          evidenceType: item.entry.evidenceType,
          evidenceReference: item.entry.evidenceReference,
          registrySource: registry.source,
          registryDigest: registry.digest,
          registryRow: item.entry.row,
          scope: item.entry.scope,
          documentHash: item.entry.documentHash,
          validUntil: item.entry.validUntil,
          note: item.entry.note,
          appliedByUserId: userId,
          ownershipChallengeId: item.entry.ownershipChallengeId,
          ...AUTHORIZED_ONBOARDING_WRITER,
        });
        if (item.credentialAction === "create" && item.entry.cmsFamily && item.entry.authMethod && item.entry.credentialVaultRef) {
          credentialRows.push({
            siteId: site.id,
            cmsFamily: item.entry.cmsFamily,
            authMethod: item.entry.authMethod,
            vaultRef: item.entry.credentialVaultRef,
            version: item.credentialVersion,
            apiBaseUrl: item.entry.apiBaseUrl,
            status: "candidate",
            note: item.entry.note
          });
        }
        historyRows.push({
          siteId: site.id,
          from: site.status,
          to: site.status,
          reason: `${marker} permission evidence and CMS binding recorded; activation requires a safe capability probe`
        });
        auditRows.push({
          userId,
          action: "site.authorized_onboarding.apply",
          entity: "site",
          entityId: site.id,
          metadata: {
            registryDigest: registry.digest,
            registryRow: item.entry.row,
            domain: item.entry.domain,
            siteAction: item.siteAction,
            credentialAction: item.credentialAction,
            evidenceType: item.entry.evidenceType,
            scope: item.entry.scope,
            cmsFamily: item.entry.cmsFamily ?? null,
            authMethod: item.entry.authMethod ?? null,
            vaultReferenceHash: item.entry.credentialVaultRef ? sha256(item.entry.credentialVaultRef) : null,
            statusAfter: site.status,
            automationAllowedAfter: site.automationAllowed,
            externalMutation: false
          } as Prisma.InputJsonValue
        });
      }

      const manualEvidenceRows = evidenceRows.filter((row) => !row.ownershipChallengeId);
      const ownershipEvidenceRows = evidenceRows.filter((row) => row.ownershipChallengeId);
      if (manualEvidenceRows.length) await tx.sitePermissionEvidence.createMany({ data: manualEvidenceRows, skipDuplicates: true });
      for (const row of ownershipEvidenceRows) {
        const ownershipChallengeId = row.ownershipChallengeId!;
        const consumed = await tx.siteOwnershipChallenge.updateMany({
          where: {
            id: ownershipChallengeId,
            status: "verified",
            consumedAt: null,
            proofValidUntil: { gt: new Date() }
          },
          data: {
            status: "consumed",
            consumedAt: new Date(),
            consumedByRegistryDigest: registry.digest
          }
        });
        if (consumed.count !== 1) {
          throw new BadRequestException(`Ownership challenge ${ownershipChallengeId} is no longer consumable; no changes were applied`);
        }
        await tx.sitePermissionEvidence.create({ data: row });
      }
      if (credentialRows.length) await tx.sitePublishingCredential.createMany({ data: credentialRows, skipDuplicates: true });
      if (historyRows.length) await tx.siteStatusHistory.createMany({ data: historyRows });
      if (auditRows.length) await tx.auditEvent.createMany({ data: auditRows });

      const summary = summarizePlan(plan);
      await tx.auditEvent.create({
        data: {
          userId,
          action: "site.authorized_onboarding.registry_apply",
          entity: "site_onboarding_registry",
          entityId: registry.digest,
          metadata: { ...summary, source: registry.source, externalMutation: false } as Prisma.InputJsonValue
        }
      });
      await tx.siteOnboardingReceipt.create({
        data: {
          digest: registry.digest,
          schemaVersion: effectiveRegistry.schemaVersion,
          source: registry.source,
          entryCount: effectiveRegistry.entries.length,
          summary: summary as Prisma.InputJsonValue,
          createdByUserId: userId
        }
      });

      const appliedPlan = plan.map((item) => ({
        ...item,
        site: siteByDomain.get(item.entry.domain)
      }));
      return buildResult("apply", effectiveRegistry, appliedPlan, false);
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 120_000
    });

    this.auditContext.markWritten();
    return result;
  }
}

type PrismaSiteReader = Pick<PrismaService, "site"> | Pick<Prisma.TransactionClient, "site">;
type PrismaOwnershipReader = Pick<PrismaService, "siteOwnershipChallenge"> | Pick<Prisma.TransactionClient, "siteOwnershipChallenge">;

interface ExistingCredential {
  id: string;
  cmsFamily: string;
  authMethod: string;
  vaultRef: string;
  apiBaseUrl: string | null;
  status: string;
  version: number;
}

interface ExistingSite {
  id: string;
  url: string;
  domain: string;
  status: SiteStatus;
  automationAllowed: boolean;
  permissionSource: string | null;
  notes: string | null;
  executorType: string;
  publishingCredentials: ExistingCredential[];
}

interface OnboardingPlanItem {
  entry: AuthorizedSiteOnboardingEntry;
  site?: ExistingSite;
  siteAction: "create" | "update_permission" | "preserve" | "conflict";
  credentialAction: "none" | "create" | "preserve" | "conflict";
  credentialVersion: number;
  conflicts: string[];
}

async function loadExistingSites(reader: PrismaSiteReader, registry: ParsedAuthorizedSiteOnboardingRegistry): Promise<ExistingSite[]> {
  return reader.site.findMany({
    where: { domain: { in: registry.entries.map((entry) => entry.domain) } },
    select: {
      id: true,
      url: true,
      domain: true,
      status: true,
      automationAllowed: true,
      permissionSource: true,
      notes: true,
      executorType: true,
      publishingCredentials: {
        select: {
          id: true,
          cmsFamily: true,
          authMethod: true,
          vaultRef: true,
          apiBaseUrl: true,
          status: true,
          version: true
        }
      }
    }
  });
}

interface OwnershipChallengeForOnboarding {
  id: string;
  hostAscii: string;
  siteDomain: string;
  scope: string[];
  expectedValueHash: string;
  status: string;
  proofValidUntil: Date | null;
  verifiedMethod: string | null;
  lastObservationHash: string | null;
  consumedAt: Date | null;
  consumedByRegistryDigest: string | null;
}

async function loadOwnershipChallenges(
  reader: PrismaOwnershipReader,
  registry: ParsedAuthorizedSiteOnboardingRegistry
): Promise<OwnershipChallengeForOnboarding[]> {
  const ids = registry.entries.map((entry) => entry.ownershipChallengeId).filter((id): id is string => Boolean(id));
  if (!ids.length) return [];
  return reader.siteOwnershipChallenge.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      hostAscii: true,
      siteDomain: true,
      scope: true,
      expectedValueHash: true,
      status: true,
      proofValidUntil: true,
      verifiedMethod: true,
      lastObservationHash: true,
      consumedAt: true,
      consumedByRegistryDigest: true
    }
  });
}

function bindOwnershipChallenges(
  registry: ParsedAuthorizedSiteOnboardingRegistry,
  challenges: OwnershipChallengeForOnboarding[],
  receiptExists: boolean
): ParsedAuthorizedSiteOnboardingRegistry {
  const byId = new Map(challenges.map((challenge) => [challenge.id, challenge]));
  const now = Date.now();
  const entries = registry.entries.map((entry) => {
    if (!entry.ownershipChallengeId) return entry;
    const challenge = byId.get(entry.ownershipChallengeId);
    const issue = (message: string) => new BadRequestException({
      message: "Ownership challenge validation failed; no changes were applied",
      issues: [{ row: entry.row, field: "ownershipChallengeId", message }]
    });
    if (!challenge) throw issue(`Unknown ownership challenge ${entry.ownershipChallengeId}`);
    const exactHost = new URL(entry.url).hostname.toLowerCase().replace(/\.$/, "");
    if (challenge.hostAscii !== exactHost || challenge.siteDomain !== entry.domain) {
      throw issue(`Ownership challenge host ${challenge.hostAscii} does not match ${exactHost}`);
    }
    if (entry.apiBaseUrl) {
      const apiHost = new URL(entry.apiBaseUrl).hostname.toLowerCase().replace(/\.$/, "");
      if (apiHost !== challenge.hostAscii) {
        throw issue(`API host ${apiHost} must exactly match ownership proof host ${challenge.hostAscii}`);
      }
    }
    const replayedConsumption = receiptExists && challenge.status === "consumed"
      && challenge.consumedByRegistryDigest === registry.digest;
    if (!replayedConsumption && challenge.status !== "verified") throw issue(`Ownership challenge is ${challenge.status}, not verified`);
    if (!replayedConsumption && (!challenge.proofValidUntil || challenge.proofValidUntil.getTime() <= now)) {
      throw issue("Ownership proof has expired");
    }
    for (const required of ["content:publish", "automation:execute"]) {
      if (!challenge.scope.includes(required)) throw issue(`Ownership proof is missing ${required} scope`);
    }
    return {
      ...entry,
      evidenceType: "site-owner-approved" as const,
      evidenceReference: `owner-verification:${challenge.id}:${challenge.verifiedMethod ?? "verified"}`,
      scope: challenge.scope.filter((scope): scope is AuthorizedSiteOnboardingEntry["scope"][number] =>
        ["content:create", "content:publish", "automation:execute", "thread:reply", "topic:create"].includes(scope)
      ).sort(),
      documentHash: `sha256:${challenge.lastObservationHash ?? challenge.expectedValueHash}`
    };
  });
  return { ...registry, entries };
}

export function buildOnboardingPlan(registry: ParsedAuthorizedSiteOnboardingRegistry, sites: ExistingSite[]): OnboardingPlanItem[] {
  const siteByDomain = new Map(sites.map((site) => [site.domain, site]));
  return registry.entries.map((entry) => {
    const site = siteByDomain.get(entry.domain);
    const proposedPermission = permissionSourceForEvidence(entry);
    const conflicts: string[] = [];
    let siteAction: OnboardingPlanItem["siteAction"];
    if (!site) siteAction = "create";
    else if (site.permissionSource === proposedPermission) siteAction = "preserve";
    else if (hasExplicitSiteMutationPermission(site)) {
      siteAction = "conflict";
      conflicts.push(`existing explicit permission differs: ${site.permissionSource}`);
    } else siteAction = "update_permission";

    if (site && entry.cmsFamily === "wordpress" && site.executorType !== "cms_api"
      && ["active", "placement_only"].includes(site.status)) {
      conflicts.push(`active site executor cannot be replaced by cms_api during onboarding`);
    }

    let credentialAction: OnboardingPlanItem["credentialAction"] = "none";
    let credentialVersion = 1;
    if (entry.cmsFamily) {
      const familyCredentials = site?.publishingCredentials.filter((credential) => credential.cmsFamily === entry.cmsFamily) ?? [];
      credentialVersion = Math.max(0, ...familyCredentials.map((credential) => credential.version)) + 1;
      const current = familyCredentials.filter((credential) => credential.status !== "retired");
      if (!current.length) credentialAction = "create";
      else if (current.length === 1
        && current[0].authMethod === entry.authMethod
        && current[0].vaultRef === entry.credentialVaultRef
        && current[0].apiBaseUrl === (entry.apiBaseUrl ?? null)) {
        credentialAction = "preserve";
        credentialVersion = current[0].version;
      } else {
        credentialAction = "conflict";
        conflicts.push(`an active ${entry.cmsFamily} credential binding already exists with different metadata`);
      }
    }
    if (conflicts.length) siteAction = "conflict";
    return { entry, ...(site ? { site } : {}), siteAction, credentialAction, credentialVersion, conflicts };
  });
}

function assertConflictFree(plan: OnboardingPlanItem[]) {
  const conflicts = plan.filter((item) => item.conflicts.length);
  if (!conflicts.length) return;
  throw new BadRequestException({
    message: "Authorized onboarding registry conflicts with existing protected state; no changes were applied",
    issues: conflicts.flatMap((item) => item.conflicts.map((message) => ({ row: item.entry.row, field: "conflict", message })))
  });
}

function buildResult(
  mode: "dry-run" | "apply",
  registry: ParsedAuthorizedSiteOnboardingRegistry,
  plan: OnboardingPlanItem[],
  receiptExists: boolean
) {
  return {
    mode,
    registryDigest: registry.digest,
    registrySource: registry.source,
    receiptExists,
    replayed: false,
    ...summarizePlan(plan),
    safety: safetySummary(),
    sites: plan.map((item) => ({
      row: item.entry.row,
      domain: item.entry.domain,
      currentSiteId: item.site?.id ?? null,
      credentialId: item.entry.cmsFamily
        ? item.site?.publishingCredentials.find((credential) =>
            credential.cmsFamily === item.entry.cmsFamily && credential.status !== "retired"
          )?.id ?? null
        : null,
      siteAction: item.siteAction,
      credentialAction: item.credentialAction,
      conflicts: item.conflicts,
      resultingStatus: item.site?.status ?? SiteStatus.candidate,
      resultingAutomationAllowed: item.site?.automationAllowed ?? false
    }))
  };
}

function summarizePlan(plan: OnboardingPlanItem[]) {
  return {
    validated: plan.length,
    sitesCreated: plan.filter((item) => item.siteAction === "create").length,
    permissionsUpdated: plan.filter((item) => item.siteAction === "update_permission").length,
    credentialsCreated: plan.filter((item) => item.credentialAction === "create").length,
    unchanged: plan.filter((item) => item.siteAction === "preserve" && ["none", "preserve"].includes(item.credentialAction)).length,
    conflicts: plan.filter((item) => item.conflicts.length).length
  };
}

function safetySummary() {
  return {
    siteStatusChanged: false,
    automationAllowedChanged: false,
    capabilityProbeExecuted: false,
    externalMutationCreated: false,
    rawCredentialsAccepted: false
  };
}

function onboardingMarker(digest: string) {
  return `[authorized-onboarding:${digest}]`;
}

function appendNote(existing: string | null, note: string) {
  const current = existing?.trim();
  return current ? `${current}\n${note}` : note;
}

function singleLine(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
