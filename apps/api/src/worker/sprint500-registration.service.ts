import { createHash, randomUUID } from "node:crypto";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import {
  EmailStatus,
  Prisma,
  ProjectStatus,
  ResourceLeaseKind,
  ResourceLeaseStatus,
  SiteAccountCredentialStatus
} from "@prisma/client";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import {
  planSprint500RegistrationRepair
} from "@veriflow/shared";
import { SCAN_FALLBACK_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { readSecret } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { activeSitePermissionWhere } from "../sites/cms-permission-gate";
import { lockSiteRegistrationAttemptTx } from "../sites/registration-attempt-ledger";
import { ensureSprint500ProjectTx } from "./sprint500-project";
import { buildSprint500ProxyLeaseTargets, isSprint500RotatingProxyEndpoint, sprint500RotatingProxyMaxLeases } from "./sprint500-proxy-reservation";
import { resolveSiteAccountPassword, SiteAccountCredentialError } from "./site-account-credentials";
import {
  array,
  classifySprint500HardRegistrationBlocker,
  isActiveSprint500AutoDefer,
  isRetryableTechnicalScanFailure,
  mergeSprint500RegistrationAnalysis,
  mergeSprint500RegistrationMapBackfillAnalysis,
  mergeSprint500RegistrationResourceFailureAnalysis,
  numberValue,
  record,
  sprint500CmsFamilyFilter,
  sprint500CredentialStatusAfterResult,
  sprint500SessionDisposition,
  stringValue,
  toReadyNoCaptchaCandidateRecord,
  toRegistrationMapBackfillCandidateRecord,
  type CandidateRow,
  type Sprint500HardRegistrationBlocker,
  type Sprint500PersistRegistrationResultDto
} from "./sprint500-registration-analysis";

export {
  classifySprint500HardRegistrationBlocker,
  isActiveSprint500AutoDefer,
  mergeSprint500RegistrationAnalysis,
  mergeSprint500RegistrationMapBackfillAnalysis,
  mergeSprint500RegistrationResourceFailureAnalysis,
  sprint500CredentialStatusAfterResult,
  type Sprint500HardRegistrationBlocker,
  type Sprint500PersistRegistrationResultDto
};

const SPRINT500_REGISTRATION_WRITER = buildWriterStamp("sprint500-registration-service");

export interface Sprint500ReserveProxiesDto {
  limit: number;
  candidateCount: number;
  concurrency: number;
  purpose: "scan_fallback";
}

export interface Sprint500ReserveSessionsDto {
  limit: number;
  candidateCount: number;
  candidates: Array<{ id?: unknown; siteId?: unknown; domain?: unknown }>;
}

export interface Sprint500FinalizeRegistrationBatchDto {
  stats?: Record<string, unknown>;
  candidateCount?: unknown;
  proxyCount?: unknown;
  sessionCount?: unknown;
  totalDurationMs?: unknown;
  persisted?: Record<string, unknown>;
}

export interface Sprint500RegistrationMapBackfillResultDto {
  candidate?: {
    id?: unknown;
    siteId?: unknown;
    domain?: unknown;
  };
  proxy?: {
    id?: unknown;
    proxyEndpointId?: unknown;
    leaseId?: unknown;
  } | null;
  result?: {
    status?: unknown;
    registrationMap?: unknown;
    admissionStatus?: unknown;
    reason?: unknown;
    blockers?: unknown;
    observation?: unknown;
    currentUrl?: unknown;
    durationMs?: unknown;
  };
  proxyDisposition?: unknown;
}

export interface Sprint500RegistrationMapBackfillStateDto {
  candidateIds?: unknown;
  batchId?: unknown;
  status?: unknown;
  reason?: unknown;
  failureKind?: unknown;
}

export interface Sprint500EmailPreflightResultDto {
  emailAccount?: {
    id?: unknown;
    email?: unknown;
  };
  result?: {
    status?: unknown;
    detail?: unknown;
    provider?: unknown;
    durationMs?: unknown;
  };
}

// Deep recovery and email activation can legitimately keep a 100-domain,
// concurrency-3 batch active for more than 20 minutes. Keep leases beyond the
// maximum expected batch duration so another wave cannot claim the same site
// or mailbox while the first worker is still running.
const SPRINT500_LEASE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_BATCH_FETCH_MULTIPLIER = 50;
const MAX_BATCH_SCAN_ROWS = 2_000;

@Injectable()
export class Sprint500RegistrationService {
  constructor(private readonly prisma: PrismaService) {}

  async fetchReadyNoCaptchaCandidates(input: {
    limit: number;
    processWithCaptcha?: unknown;
    captchaKinds?: unknown;
    cmsFamily?: unknown;
    domains?: unknown;
    retryFailed?: unknown;
    repairFailed?: unknown;
  }) {
    const limit = positiveInt(input.limit, "limit", 100);
    const processWithCaptcha = booleanValue((input as { processWithCaptcha?: unknown }).processWithCaptcha);
    const captchaKinds = sprint500CaptchaKindFilter(input.captchaKinds);
    const retryFailed = booleanValue(input.retryFailed);
    const repairFailed = retryFailed && booleanValue(input.repairFailed);
    const cmsFamily = sprint500CmsFamilyFilter(input.cmsFamily);
    const domains = sprint500DomainFilter(input.domains);
    const scanRows = cmsFamily ? MAX_BATCH_SCAN_ROWS : Math.min(MAX_BATCH_SCAN_ROWS, Math.max(limit, limit * MAX_BATCH_FETCH_MULTIPLIER));
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        ...(domains.length ? { domain: { in: domains } } : {}),
        status: { notIn: ["duplicate", "invalid", "promoted"] },
        site: {
          is: {
            automationAllowed: true,
            permissionEvidence: { some: activeSitePermissionWhere() },
            status: { notIn: ["active", "archived", "blocked_for_project", "broken"] }
          }
        }
      },
      include: {
        site: {
          select: {
            id: true,
            domain: true,
            url: true,
            automationAllowed: true,
            requiresProxy: true,
            status: true,
            permissionSource: true
          }
        }
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: scanRows
    });

    const ready = [];
    for (const candidate of candidates as CandidateRow[]) {
      const mapped = toReadyNoCaptchaCandidateRecord(candidate, {
        processWithCaptcha,
        captchaKinds,
        cmsFamily,
        domains,
        retryFailed,
        repairFailed
      });
      if (!mapped) continue;
      ready.push(mapped);
      if (ready.length >= limit) break;
    }
    return ready;
  }

  async fetchRegistrationMapBackfillCandidates(input: {
    limit: number;
    domains?: unknown;
    includeTesting?: unknown;
    forceSelected?: unknown;
    retryTechnicalOnly?: unknown;
  }) {
    const limit = positiveInt(input.limit, "limit", 250);
    const domains = sprint500DomainFilter(input.domains);
    const includeTesting = booleanValue(input.includeTesting);
    const forceSelected = booleanValue(input.forceSelected);
    const retryTechnicalOnly = booleanValue(input.retryTechnicalOnly);
    const rows = await this.prisma.siteIntakeCandidate.findMany({
      where: {
        siteId: { not: null },
        ...(domains.length ? { domain: { in: domains } } : {}),
        status: { in: includeTesting ? ["added", "testing", "manual_review"] : ["added", "testing"] },
        site: {
          is: {
            automationAllowed: true,
            status: { notIn: ["active", "archived", "blocked_for_project", "broken"] }
          }
        }
      },
      select: {
        id: true,
        siteId: true,
        domain: true,
        url: true,
        status: true,
        testStatus: true,
        analysis: true,
        updatedAt: true,
        site: { select: { id: true, domain: true, url: true, automationAllowed: true, status: true } }
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: Math.min(Math.max(limit * 20, limit), MAX_BATCH_SCAN_ROWS)
    });

    const selected = [];
    const selectedDomains = new Set<string>();
    for (const row of rows as Array<CandidateRow & { updatedAt: Date }>) {
      const normalizedDomain = row.domain.toLowerCase();
      if (selectedDomains.has(normalizedDomain)) continue;
      const candidate = toRegistrationMapBackfillCandidateRecord(row, {
        domains,
        forceSelected,
        retryTechnicalOnly
      });
      if (!candidate) continue;
      selected.push(candidate);
      selectedDomains.add(normalizedDomain);
      if (selected.length >= limit) break;
    }
    return selected;
  }

  async markRegistrationMapBackfillBatchState(input: Sprint500RegistrationMapBackfillStateDto) {
    const candidateIds = array(input.candidateIds).map(stringValue).filter((value): value is string => Boolean(value));
    if (!candidateIds.length || candidateIds.length > 250) {
      throw new BadRequestException("candidateIds must contain 1-250 candidate ids");
    }
    const status = stringValue(input.status);
    if (status !== "scanning" && status !== "failed") {
      throw new BadRequestException("backfill batch state is invalid");
    }
    const batchId = stringValue(input.batchId);
    const reason = stringValue(input.reason);
    const failureKind = stringValue(input.failureKind);
    if (status === "failed" && !isRetryableTechnicalScanFailure(failureKind)) {
      throw new BadRequestException("backfill failure kind is invalid");
    }
    const startedAt = new Date();
    const candidates = await this.prisma.siteIntakeCandidate.findMany({
      where: { id: { in: candidateIds } },
      select: { id: true, analysis: true }
    });
    await this.prisma.$transaction(
      candidates.map((candidate) => {
        const analysis = record(candidate.analysis) ?? {};
        const backfill = record(analysis.sprint500RegistrationMapBackfill) ?? {};
        return this.prisma.siteIntakeCandidate.update({
          where: { id: candidate.id },
          data: {
            analysis: {
              ...analysis,
              sprint500RegistrationMapBackfill: {
                ...backfill,
                version: 5,
                status,
                ...(batchId ? { batchId } : {}),
                ...(status === "scanning"
                  ? { startedAt: startedAt.toISOString() }
                  : {
                      observedAt: startedAt.toISOString(),
                      reason: reason ?? "scan_batch_failed",
                      failureKind,
                      retryable: true
                    }),
                source: "sprint500_bulk_readonly_mapper"
              }
            } as Prisma.InputJsonValue
          }
        });
      })
    );
    return { ok: true, status, updated: candidates.length };
  }

  async reserveActiveProxies(input: Sprint500ReserveProxiesDto) {
    if (input.purpose !== "scan_fallback") {
      throw new BadRequestException("SPRINT500_REGISTRATION_MUTATION_RETIRED");
    }
    const limit = positiveInt(input.limit, "limit", 100);
    if (limit === 0) return [];

    const reserved = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const project = await ensureSprint500ProjectTx(tx);
      if (project.status !== ProjectStatus.running) throw new BadRequestException("SPRINT500_PROJECT_NOT_RUNNING");
      await expireSprint500LeasesTx(tx, now);
      const leased = await tx.resourceLease.findMany({
        where: { kind: ResourceLeaseKind.proxy, status: ResourceLeaseStatus.active },
        select: { resourceId: true, proxyEndpointId: true }
      });
      const activeLeaseCounts = countActiveLeasesByResource(leased);
      const proxies = await tx.proxyEndpoint.findMany({
        where: SCAN_FALLBACK_PROXY_AVAILABILITY_WHERE,
        orderBy: [{ errorCount: "asc" }, { updatedAt: "asc" }],
        take: Math.max(limit, 250),
        select: {
          id: true,
          host: true,
          port: true,
          protocol: true,
          secretRef: true,
          errorCount: true,
          type: true
        }
      });
      const leaseTargets = buildSprint500ProxyLeaseTargets({
        proxies,
        activeLeaseCounts,
        limit,
        rotatingProxyMaxLeases: sprint500RotatingProxyMaxLeases()
      });
      const reserved = [];
      for (const proxy of leaseTargets) {
        const lease = await tx.resourceLease.create({
          data: {
            kind: ResourceLeaseKind.proxy,
            resourceId: sprint500ProxyLeaseResourceId(proxy),
            projectId: project.id,
            proxyEndpointId: proxy.id,
            reason: "sprint500_scan_fallback",
            expiresAt: new Date(now.getTime() + SPRINT500_LEASE_TTL_MS),
            ...SPRINT500_REGISTRATION_WRITER,
          },
          select: { id: true }
        });
        reserved.push({ ...proxy, leaseId: lease.id });
      }
      return reserved;
    });

    return Promise.all(reserved.map(async (proxy) => {
      const secret = await readSecret<{ username?: string; password?: string }>("proxies", proxy.secretRef);
      return {
        id: proxy.id,
        proxyEndpointId: proxy.id,
        leaseId: proxy.leaseId,
        networkFailureCount: proxy.errorCount,
        proxy: {
          server: `${normalizeProxyProtocol(proxy.protocol)}://${formatProxyHost(proxy.host)}:${proxy.port}`,
          ...(secret?.username ? { username: secret.username } : {}),
          ...(secret?.password ? { password: secret.password } : {})
        }
      };
    }));
  }

  async reserveFreeSessions(input: Sprint500ReserveSessionsDto) {
    const limit = positiveInt(input.limit, "limit", 100);
    const candidateBindings = (Array.isArray(input.candidates) ? input.candidates : [])
      .map((candidate) => ({
        id: stringValue(candidate.id),
        siteId: stringValue(candidate.siteId),
        domain: stringValue(candidate.domain)
      }))
      .filter((candidate): candidate is { id: string; siteId: string; domain: string | null } => Boolean(candidate.id && candidate.siteId))
      .slice(0, limit);
    if (!candidateBindings.length) return [];

    const reserved = await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const project = await ensureSprint500ProjectTx(tx);
      if (project.status !== ProjectStatus.running) throw new BadRequestException("SPRINT500_PROJECT_NOT_RUNNING");
      await expireSprint500LeasesTx(tx, now);
      for (const siteId of [...new Set(candidateBindings.map((candidate) => candidate.siteId))].sort()) {
        await lockSiteRegistrationAttemptTx(tx, siteId);
      }
      const activeSiteLeases = await tx.resourceLease.findMany({
        where: {
          kind: ResourceLeaseKind.site,
          status: ResourceLeaseStatus.active,
          resourceId: { in: candidateBindings.map((candidate) => candidate.siteId) }
        },
        select: { resourceId: true }
      });
      const leasedSiteIds = new Set(activeSiteLeases.map((lease) => lease.resourceId));
      const availableCandidateBindings = candidateBindings.filter((candidate) => !leasedSiteIds.has(candidate.siteId));
      const leased = await tx.resourceLease.findMany({
        where: { kind: ResourceLeaseKind.email, status: ResourceLeaseStatus.active },
        select: { resourceId: true }
      });
      const leasedIds = new Set(leased.map((lease) => lease.resourceId));
      const candidateRows = await tx.siteIntakeCandidate.findMany({
        where: { id: { in: availableCandidateBindings.map((candidate) => candidate.id) } },
        select: { id: true, analysis: true }
      });
      const priorEmailByCandidateId = new Map(candidateRows.map((candidate) => [
        candidate.id,
        stringValue(record(record(candidate.analysis)?.sprint500Registration)?.emailAccountId)
      ]));
      const priorRepairByCandidateId = new Map(candidateRows.map((candidate) => {
        const analysis = record(candidate.analysis);
        return [
          candidate.id,
          planSprint500RegistrationRepair({
            registration: analysis?.sprint500Registration,
            resourceFailure: analysis?.sprint500RegistrationResourceFailure
          })
        ] as const;
      }));
      const priorRecoveryByCandidateId = new Map(candidateRows.map((candidate) => {
        const registration = record(record(candidate.analysis)?.sprint500Registration);
        const previousAttemptAt =
          stringValue(registration?.firstSubmitAttemptedAt) ??
          stringValue(registration?.lastSubmitAttemptedAt) ??
          (registration?.submitAttempted === true
            ? stringValue(registration.completedAt)
            : null);
        return [
          candidate.id,
          previousAttemptAt
            ? {
                previousAttemptAt,
                previousSubmitAttempted: registration?.submitAttempted === true
              }
            : null
        ] as const;
      }));
      const allPriorEmailIds = [...new Set(
        [...priorEmailByCandidateId.values()].filter((value): value is string => Boolean(value))
      )];
      const priorCredentials = allPriorEmailIds.length
        ? await tx.siteAccountCredential.findMany({
            where: { emailAccountId: { in: allPriorEmailIds } },
            select: {
              siteId: true,
              emailAccountId: true,
              status: true,
              firstSubmittedAt: true,
              confirmedAt: true,
              createdAt: true
            }
          })
        : [];
      const priorCredentialByKey = new Map(
        priorCredentials.map((credential) => [
          `${credential.siteId}:${credential.emailAccountId}`,
          credential
        ])
      );
      const priorEmailStates = allPriorEmailIds.length
        ? await tx.emailAccount.findMany({
            where: { id: { in: allPriorEmailIds } },
            select: { id: true, status: true, secretRef: true, notes: true }
          })
        : [];
      const priorEmailStateById = new Map(priorEmailStates.map((email) => [email.id, email]));
      const blockedCandidateIds = new Set(availableCandidateBindings.flatMap((candidate) => {
        const priorEmailId = priorEmailByCandidateId.get(candidate.id);
        if (!priorEmailId) return [];
        const credential = priorCredentialByKey.get(`${candidate.siteId}:${priorEmailId}`);
        const requiresRecovery =
          Boolean(credential && credentialRequiresRecovery(credential.status)) ||
          priorRepairByCandidateId.get(candidate.id)?.nextAction === "recovery_only";
        if (credential?.status === SiteAccountCredentialStatus.invalid) return [candidate.id];
        if (!credential || !requiresRecovery) return [];
        const state = priorEmailStateById.get(priorEmailId);
        return leasedIds.has(priorEmailId) ||
          !state?.secretRef ||
          !(state.status === EmailStatus.used || state.status === EmailStatus.available)
          ? [candidate.id]
          : [];
      }));
      const runnableCandidateBindings = availableCandidateBindings.filter(
        (candidate) => !blockedCandidateIds.has(candidate.id)
      );
      const priorEmailIds = allPriorEmailIds.filter((emailId) => {
        const state = priorEmailStateById.get(emailId);
        return !leasedIds.has(emailId) &&
          Boolean(state?.secretRef) &&
          Boolean(state && (state.status === EmailStatus.used || state.status === EmailStatus.available)) &&
          emailImapPreflightOk(state?.notes);
      });
      const priorEmails = priorEmailIds.length
        ? await tx.emailAccount.findMany({
            where: {
              id: { in: priorEmailIds },
              status: { in: [EmailStatus.used, EmailStatus.available] },
              secretRef: { not: null }
            },
            select: { id: true, email: true, secretRef: true, status: true, notes: true }
          })
        : [];
      const priorEmailById = new Map(priorEmails.map((email) => [email.id, email]));
      const preferredEmailByCandidateId = new Map<string, (typeof priorEmails)[number]>();
      for (const candidate of runnableCandidateBindings) {
        const priorEmailId = priorEmailByCandidateId.get(candidate.id);
        const priorEmail = priorEmailId ? priorEmailById.get(priorEmailId) : null;
        if (
          priorEmail &&
          priorCredentialByKey.has(`${candidate.siteId}:${priorEmail.id}`)
        ) {
          preferredEmailByCandidateId.set(candidate.id, priorEmail);
        }
      }
      const freshCount = runnableCandidateBindings.filter((candidate) => !preferredEmailByCandidateId.has(candidate.id)).length;
      const freshEmails = await tx.emailAccount.findMany({
        where: {
          status: EmailStatus.available,
          secretRef: { not: null },
          // A fresh identity may be switched safely before any remote submit.
          // Admit only mailboxes whose latest persisted IMAP preflight passed;
          // mergeSprint500EmailPreflightNote keeps exactly one current marker.
          notes: { contains: "sprint500_imap_preflight:ok:login_ok" },
          id: { notIn: [...leasedIds, ...priorEmailIds] }
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: freshCount,
        select: { id: true, email: true, secretRef: true }
      });
      let freshIndex = 0;
      const emails = runnableCandidateBindings.flatMap((candidate) => {
        const preferred = preferredEmailByCandidateId.get(candidate.id);
        const email = preferred ?? freshEmails[freshIndex++];
        const credential = preferred
          ? priorCredentialByKey.get(`${candidate.siteId}:${preferred.id}`)
          : null;
        const credentialCreatedAt = credential?.createdAt instanceof Date
          ? credential.createdAt.toISOString()
          : stringValue(credential?.createdAt);
        const credentialStatus = credential?.status ?? SiteAccountCredentialStatus.allocated;
        const requiresRecovery = Boolean(
          preferred &&
          (
            credentialRequiresRecovery(credentialStatus) ||
            priorRepairByCandidateId.get(candidate.id)?.nextAction === "recovery_only"
          )
        );
        const lifecycleAttemptAt = credential?.firstSubmittedAt instanceof Date
          ? credential.firstSubmittedAt.toISOString()
          : credential?.confirmedAt instanceof Date
            ? credential.confirmedAt.toISOString()
            : null;
        const recovery = requiresRecovery
          ? priorRecoveryByCandidateId.get(candidate.id) ??
            (lifecycleAttemptAt || credentialCreatedAt
              ? {
                  previousAttemptAt: lifecycleAttemptAt ?? credentialCreatedAt!,
                  previousSubmitAttempted: true
                }
              : null)
          : null;
        return email
          ? [{
              ...email,
              candidate,
              credentialStatus,
              // A stored password alone is not remote-account evidence.
              // Recovery is required only after a submit or confirmed login.
              reusedExistingCredential: requiresRecovery,
              recovery
            }]
          : [];
      });
      const reservedCandidateIds = new Set(emails.map((email) => email.candidate.id));
      const unavailable = candidateBindings.flatMap((candidate) => {
        const reason = leasedSiteIds.has(candidate.siteId)
          ? "site_leased"
          : blockedCandidateIds.has(candidate.id)
            ? "prior_credential_blocked"
            : !reservedCandidateIds.has(candidate.id)
              ? "fresh_pool_exhausted"
              : null;
        return reason ? [{ candidateId: candidate.id, reason }] : [];
      });
      const leaseByEmailId = new Map<string, string>();
      const siteLeaseBySiteId = new Map<string, string>();
      for (const email of emails) {
        const siteLease = await tx.resourceLease.create({
          data: {
            kind: ResourceLeaseKind.site,
            resourceId: email.candidate.siteId,
            projectId: project.id,
            siteId: email.candidate.siteId,
            reason: "sprint500_registration_candidate",
            expiresAt: new Date(now.getTime() + SPRINT500_LEASE_TTL_MS),
            ...SPRINT500_REGISTRATION_WRITER,
          },
          select: { id: true }
        });
        siteLeaseBySiteId.set(email.candidate.siteId, siteLease.id);
        const lease = await tx.resourceLease.create({
          data: {
            kind: ResourceLeaseKind.email,
            resourceId: email.id,
            projectId: project.id,
            emailAccountId: email.id,
            reason: "sprint500_registration_batch",
            expiresAt: new Date(now.getTime() + SPRINT500_LEASE_TTL_MS),
            ...SPRINT500_REGISTRATION_WRITER,
          },
          select: { id: true }
        });
        leaseByEmailId.set(email.id, lease.id);
      }
      if (emails.length) {
        await tx.emailAccount.updateMany({
          where: { id: { in: emails.map((email) => email.id) } },
          data: { status: EmailStatus.reserved, projectId: project.id }
        });
      }
      return {
        project,
        candidateBindings,
        unavailable,
        emails: emails.map((email) => ({
          ...email,
          leaseId: leaseByEmailId.get(email.id) ?? null,
          siteLeaseId: siteLeaseBySiteId.get(email.candidate.siteId) ?? null,
          candidate: email.candidate
        }))
      };
    });

    const sessionsByCandidateId = new Map<string, Record<string, unknown>>(
      reserved.unavailable.map((unavailable) => [
        unavailable.candidateId,
        {
          id: `unavailable:${unavailable.candidateId}`,
          candidateId: unavailable.candidateId,
          emailAccountId: null,
          leaseId: null,
          siteLeaseId: null,
          credentialStatus: null,
          reusedExistingCredential: false,
          session: null,
          reason: unavailable.reason
        }
      ])
    );
    for (const email of reserved.emails) {
      if (!email) continue;
      if (!email.candidate?.siteId) continue;
      try {
        const emailSecret = await readSecret<{ password?: string }>("emails", email.secretRef);
        const password = await resolveSiteAccountPassword(
          this.prisma,
          { siteId: email.candidate.siteId, emailAccountId: email.id },
          {
            provisioning: { kind: "sprint500_registration_batch" },
            forbiddenMailboxPassword: emailSecret?.password
          }
        );
        sessionsByCandidateId.set(email.candidate.id, {
          id: email.id,
          candidateId: email.candidate.id,
          emailAccountId: email.id,
          leaseId: email.leaseId,
          siteLeaseId: email.siteLeaseId,
          credentialStatus: email.credentialStatus,
          reusedExistingCredential: email.reusedExistingCredential,
          reason: null,
          session: {
            email: email.email,
            password,
            username: sprint500Username(email.candidate.domain ?? email.email, email.id),
            ...(email.reusedExistingCredential && email.recovery
              ? { recovery: email.recovery }
              : {})
          }
        });
      } catch (error) {
        await this.releaseFailedSessionReservation(
          email.id,
          email.leaseId,
          email.siteLeaseId,
          email.candidate.siteId,
          reserved.project.id,
          error,
          email.reusedExistingCredential === true
        );
        sessionsByCandidateId.set(email.candidate.id, {
          id: `unavailable:${email.candidate.id}`,
          candidateId: email.candidate.id,
          emailAccountId: null,
          leaseId: null,
          siteLeaseId: null,
          credentialStatus: email.credentialStatus,
          reusedExistingCredential: email.reusedExistingCredential,
          session: null,
          reason: "password_provision_failed"
        });
      }
    }
    return reserved.candidateBindings.flatMap((candidate) => {
      const session = sessionsByCandidateId.get(candidate.id);
      return session ? [session] : [];
    });
  }

  async fetchEmailPreflightCandidates(input: { limit: number; provider?: unknown }) {
    const limit = positiveInt(input.limit, "limit", 500);
    const provider = stringValue(input.provider)?.toLowerCase();
    const rows = await this.prisma.emailAccount.findMany({
      where: {
        status: EmailStatus.available,
        secretRef: { not: null },
        ...(provider ? { provider: { equals: provider } } : {}),
        resourceLeases: {
          none: { status: ResourceLeaseStatus.active }
        }
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: limit,
      select: { id: true, email: true, provider: true, secretRef: true, notes: true }
    });

    const accounts = [];
    for (const row of rows) {
      const secret = await readSecret<{ password?: string; imapUsername?: string }>("emails", row.secretRef);
      accounts.push({
        id: row.id,
        email: row.email,
        provider: row.provider,
        account: {
          email: row.email,
          provider: row.provider,
          ...(secret?.password ? { password: secret.password } : {}),
          ...(typeof secret?.imapUsername === "string" && secret.imapUsername.trim() ? { imapUsername: secret.imapUsername.trim() } : {})
        },
        metadata: { notes: row.notes }
      });
    }
    return accounts;
  }

  async persistEmailPreflightResult(input: Sprint500EmailPreflightResultDto) {
    const emailAccountId = stringValue(input.emailAccount?.id);
    if (!emailAccountId) throw new BadRequestException("emailAccount.id is required");
    const result = record(input.result) ?? {};
    const status = stringValue(result.status);
    const detail = sanitizeNoteValue(stringValue(result.detail) ?? "unknown");
    const provider = sanitizeNoteValue(stringValue(result.provider) ?? "unknown");
    const checkedAt = new Date();
    const terminal = isTerminalEmailPreflightFailure(status, detail);
    const current = await this.prisma.emailAccount.findUnique({
      where: { id: emailAccountId },
      select: { notes: true }
    });
    if (!current) throw new NotFoundException("Sprint500 email account not found");
    const note = `sprint500_imap_preflight:${status ?? "unknown"}:${detail}; provider=${provider}; checkedAt=${checkedAt.toISOString()}`;

    await this.prisma.emailAccount.update({
      where: { id: emailAccountId },
      data: {
        ...(terminal ? { status: EmailStatus.failed } : {}),
        notes: mergeSprint500EmailPreflightNote(current.notes, note)
      }
    });
    return { ok: true, emailAccountId, status, terminal };
  }

  async persistRegistrationResult(input: Sprint500PersistRegistrationResultDto) {
    const candidateId = stringValue(input.candidate?.id);
    if (!candidateId) throw new BadRequestException("candidate.id is required");

    const candidateStatus = registrationCandidateStatus(input.candidateStatus);
    const proxyDisposition = sprint500ProxyDisposition(input.proxyDisposition);
    const sessionDisposition = sprint500SessionDisposition(input.sessionDisposition);
    const result = record(input.result) ?? {};
    const hardBlocker = classifySprint500HardRegistrationBlocker(result);
    const finishedAt = new Date();
    const emailAccountId = stringValue(input.session?.emailAccountId) ?? stringValue(input.session?.id);
    const project = await this.prisma.$transaction(async (tx) => {
      const project = await ensureSprint500ProjectTx(tx);
      const candidate = await tx.siteIntakeCandidate.findUnique({
        where: { id: candidateId },
        select: {
          id: true,
          siteId: true,
          domain: true,
          url: true,
          analysis: true,
          status: true,
          testStatus: true,
          reason: true
        }
      });
      if (!candidate) throw new NotFoundException("Sprint500 candidate not found");

      const resourceFailure =
        stringValue(record(result.failureDecision)?.failureClass) === "resource" ||
        candidateStatus === "failed_session_unavailable";
      const analysis = resourceFailure
        ? mergeSprint500RegistrationResourceFailureAnalysis(candidate.analysis, result, finishedAt)
        : mergeSprint500RegistrationAnalysis(candidate.analysis, {
            candidateStatus,
            result,
            input,
            hardBlocker,
            finishedAt
          });
      await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          analysis: analysis as Prisma.InputJsonValue,
          status: resourceFailure ? candidate.status : hardBlocker ? "manual_review" : "testing",
          testStatus: resourceFailure
            ? candidate.testStatus
            : candidateStatus === "registered"
              ? "not_started"
              : failureTestStatus(candidateStatus),
          reason: resourceFailure
            ? candidate.reason
            : hardBlocker
              ? `Sprint500 registration deferred by Error Visualizer: ${hardBlocker.reason}`
              : sprint500CandidateReason(candidateStatus, result)
        }
      });

      if (candidateStatus === "registered" && candidate.siteId) {
        await tx.site.update({
          where: { id: candidate.siteId },
          data: {
            errorStreak: 0,
            disabledUntil: null,
            lastCheckedAt: finishedAt
          }
        });
      }

      if (candidate.siteId && emailAccountId) {
        await applySprint500CredentialLifecycleTx(tx, {
          siteId: candidate.siteId,
          emailAccountId,
          candidateStatus,
          result,
          finishedAt
        });
      }

      await applyProxyDispositionTx(tx, {
        proxyEndpointId: stringValue(input.proxy?.proxyEndpointId) ?? stringValue(input.proxy?.id),
        leaseId: stringValue(input.proxy?.leaseId),
        disposition: proxyDisposition,
        reason: candidateStatus,
        finishedAt
      });
      await applySessionDispositionTx(tx, {
        emailAccountId,
        leaseId: stringValue(input.session?.leaseId),
        disposition: sessionDisposition,
        projectId: project.id,
        reason: sprint500SessionResultReason(candidateStatus, result)
      });
      if (candidate.siteId && !resourceFailure) {
        await releaseLeaseTx(tx, {
          leaseId: stringValue(input.session?.siteLeaseId),
          kind: ResourceLeaseKind.site,
          resourceId: candidate.siteId,
          reason: candidateStatus
        });
      }

      return project;
    });

    return { ok: true, candidateId, projectId: project.id, candidateStatus };
  }

  async persistRegistrationMapBackfillResult(input: Sprint500RegistrationMapBackfillResultDto) {
    const candidateId = stringValue(input.candidate?.id);
    if (!candidateId) throw new BadRequestException("candidate.id is required");
    const result = record(input.result) ?? {};
    const status = sprint500BackfillStatus(result.status);
    const proxyDisposition = sprint500ProxyDisposition(input.proxyDisposition);
    const finishedAt = new Date();
    const output = await this.prisma.$transaction(async (tx) => {
      const project = await ensureSprint500ProjectTx(tx);
      const candidate = await tx.siteIntakeCandidate.findUnique({
        where: { id: candidateId },
        select: { id: true, analysis: true, status: true, updatedAt: true }
      });
      if (!candidate) throw new NotFoundException("Sprint500 backfill candidate not found");
      const mergedAnalysis = mergeSprint500RegistrationMapBackfillAnalysis(candidate.analysis, {
        status,
        result,
        finishedAt
      });
      await tx.siteIntakeCandidate.update({
        where: { id: candidate.id },
        data: {
          analysis: mergedAnalysis as Prisma.InputJsonValue,
          status: status === "detected" ? "testing" : status === "deferred" ? "manual_review" : candidate.status,
          testStatus: status === "detected" ? "not_started" : status === "deferred" ? "manual_review" : undefined,
          reason: sprint500BackfillCandidateReason(status, result)
        }
      });
      await applyProxyDispositionTx(tx, {
        proxyEndpointId: stringValue(input.proxy?.proxyEndpointId) ?? stringValue(input.proxy?.id),
        leaseId: stringValue(input.proxy?.leaseId),
        disposition: proxyDisposition,
        reason: `registration_map_backfill_${status}`,
        finishedAt
      });
      return { projectId: project.id };
    });
    return { ok: true, candidateId, projectId: output.projectId, status };
  }

  async finalizeRegistrationBatch(input: Sprint500FinalizeRegistrationBatchDto) {
    return {
      ok: true,
      candidateCount: numberValue(input.candidateCount) ?? 0,
      proxyCount: numberValue(input.proxyCount) ?? 0,
      sessionCount: numberValue(input.sessionCount) ?? 0,
      totalDurationMs: numberValue(input.totalDurationMs) ?? 0,
      persisted: record(input.persisted) ?? {},
      stats: record(input.stats) ?? {}
    };
  }

  private async releaseFailedSessionReservation(
    emailAccountId: string,
    leaseId: string | null,
    siteLeaseId: string | null,
    siteId: string,
    projectId: string,
    error: unknown,
    restoreUsed = false
  ) {
    const reason = error instanceof SiteAccountCredentialError ? error.code : "sprint500_session_password_unavailable";
    await this.prisma.$transaction(async (tx) => {
      await releaseLeaseTx(tx, { leaseId, kind: ResourceLeaseKind.email, resourceId: emailAccountId, reason });
      await releaseLeaseTx(tx, { leaseId: siteLeaseId, kind: ResourceLeaseKind.site, resourceId: siteId, reason });
      await tx.emailAccount.update({
        where: { id: emailAccountId },
        data: {
          status: restoreUsed ? EmailStatus.used : EmailStatus.available,
          projectId: restoreUsed ? projectId : null,
          notes: `Sprint500 session reservation released: ${reason}; project=${projectId}`
        }
      });
    });
  }
}

async function expireSprint500LeasesTx(tx: Prisma.TransactionClient, now: Date) {
  const expiredSprint500EmailLeases = await tx.resourceLease.findMany({
    where: {
      kind: ResourceLeaseKind.email,
      status: ResourceLeaseStatus.active,
      reason: "sprint500_registration_batch",
      expiresAt: { lte: now }
    },
    select: { resourceId: true, projectId: true }
  });
  await tx.resourceLease.updateMany({
    where: {
      status: ResourceLeaseStatus.active,
      expiresAt: { lte: now }
    },
    data: {
      status: ResourceLeaseStatus.expired,
      releasedAt: now,
      reason: "lease_ttl_expired",
      ...SPRINT500_REGISTRATION_WRITER,
    }
  });
  const expiredEmailIds = [...new Set(expiredSprint500EmailLeases.map((lease) => lease.resourceId))];
  if (expiredEmailIds.length) {
    await tx.emailAccount.updateMany({
      where: { id: { in: expiredEmailIds }, status: EmailStatus.reserved },
      data: {
        status: EmailStatus.used,
        notes: "Sprint500 registration reservation expired; email quarantined as used."
      }
    });
  }
}

async function applyProxyDispositionTx(
  tx: Prisma.TransactionClient,
  input: {
    proxyEndpointId: string | null;
    leaseId: string | null;
    disposition: "release" | "increment_failure" | "mark_failed" | "not_assigned";
    reason: string;
    finishedAt: Date;
  }
) {
  if (!input.proxyEndpointId) return;
  await releaseLeaseTx(tx, {
    leaseId: input.leaseId,
    kind: ResourceLeaseKind.proxy,
    resourceId: input.proxyEndpointId,
    reason: `sprint500_${input.reason}`
  });
  if (input.disposition === "mark_failed" || input.disposition === "increment_failure") {
    await tx.proxyEndpoint.update({
      where: { id: input.proxyEndpointId },
      data: {
        errorCount: { increment: 1 },
        notes: `Sprint500 registration reported a network failure; independent proxy health check required: ${input.reason}`
      }
    });
  }
}

async function applySessionDispositionTx(
  tx: Prisma.TransactionClient,
  input: {
    emailAccountId: string | null;
    leaseId: string | null;
    disposition: "mark_used" | "release" | "quarantine_unknown" | "not_assigned";
    projectId: string;
    reason: string;
  }
) {
  if (!input.emailAccountId) return;
  await releaseLeaseTx(tx, {
    leaseId: input.leaseId,
    kind: ResourceLeaseKind.email,
    resourceId: input.emailAccountId,
    reason: `sprint500_${input.reason}`
  });
  const terminalMailboxFailure = isTerminalSprint500MailboxFailure(input.reason);
  if (terminalMailboxFailure) {
    await tx.emailAccount.update({
      where: { id: input.emailAccountId },
      data: {
        status: EmailStatus.failed,
        projectId: input.projectId,
        notes: `Sprint500 mailbox cannot be safely reused; manual credential or TLS repair is required: ${input.reason}`
      }
    });
    return;
  }
  if (input.disposition === "release") {
    await tx.emailAccount.update({
      where: { id: input.emailAccountId },
      data: { status: EmailStatus.available, projectId: null }
    });
    return;
  }
  if (input.disposition === "mark_used" || input.disposition === "quarantine_unknown") {
    await tx.emailAccount.update({
      where: { id: input.emailAccountId },
      data: {
        status: EmailStatus.used,
        projectId: input.projectId,
        notes: input.disposition === "quarantine_unknown"
          ? `Sprint500 registration outcome unknown; email quarantined as used: ${input.reason}`
          : undefined
      }
    });
  }
}

export function credentialRequiresRecovery(status: SiteAccountCredentialStatus) {
  return status === SiteAccountCredentialStatus.submitted ||
    status === SiteAccountCredentialStatus.confirmed ||
    status === SiteAccountCredentialStatus.invalid;
}

async function applySprint500CredentialLifecycleTx(
  tx: Prisma.TransactionClient,
  input: {
    siteId: string;
    emailAccountId: string;
    candidateStatus: string;
    result: Record<string, unknown>;
    finishedAt: Date;
  }
) {
  const credential = await tx.siteAccountCredential.findFirst({
    where: { siteId: input.siteId, emailAccountId: input.emailAccountId },
    select: {
      id: true,
      status: true,
      firstSubmittedAt: true,
      confirmedAt: true
    }
  });
  if (!credential) return;

  const nextStatus = sprint500CredentialStatusAfterResult(
    credential.status,
    input.candidateStatus,
    input.result
  );
  const accountAbsent = nextStatus === SiteAccountCredentialStatus.allocated &&
    credential.status !== SiteAccountCredentialStatus.allocated;
  await tx.siteAccountCredential.update({
    where: { id: credential.id },
    data: {
      status: nextStatus,
      lastAttemptAt: input.finishedAt,
      ...(nextStatus === SiteAccountCredentialStatus.submitted && !credential.firstSubmittedAt
        ? { firstSubmittedAt: input.finishedAt }
        : {}),
      ...(nextStatus === SiteAccountCredentialStatus.confirmed
        ? {
            firstSubmittedAt: credential.firstSubmittedAt ?? input.finishedAt,
            confirmedAt: credential.confirmedAt ?? input.finishedAt
          }
        : {}),
      ...(accountAbsent
        ? {
            firstSubmittedAt: null,
            confirmedAt: null
          }
        : {}),
      ...SPRINT500_REGISTRATION_WRITER,
    }
  });
}

export function isTerminalSprint500MailboxFailure(reason: string) {
  return /activation_poll_terminal:imap_(?:auth|tls)_failed|activation_poll_timeout:imap_auth_failed|imap_auth_failed|imap_tls_failed/i.test(
    reason
  );
}

async function releaseLeaseTx(
  tx: Prisma.TransactionClient,
  input: {
    leaseId: string | null;
    kind: ResourceLeaseKind;
    resourceId: string;
    reason: string;
  }
) {
  const data = { status: ResourceLeaseStatus.released, releasedAt: new Date(), reason: input.reason, ...SPRINT500_REGISTRATION_WRITER };
  if (input.leaseId) {
    await tx.resourceLease.updateMany({
      where: { id: input.leaseId, status: ResourceLeaseStatus.active },
      data
    });
    return;
  }
  await tx.resourceLease.updateMany({
    where: { kind: input.kind, resourceId: input.resourceId, status: ResourceLeaseStatus.active },
    data
  });
}

function sprint500CaptchaKindFilter(input: unknown) {
  if (input === undefined || input === null) return null;
  const allowed = new Set(["turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3", "hcaptcha"]);
  const values = (Array.isArray(input) ? input : String(input).split(","))
    .map((value) => String(value).trim().toLowerCase())
    .filter((value) => allowed.has(value));
  return [...new Set(values)];
}

function registrationCandidateStatus(input: unknown) {
  const value = stringValue(input);
  if ([
    "registered",
    "failed_timeout",
    "failed_selector",
    "failed_validation",
    "failed_network",
    "failed_session_unavailable",
    "failed_other"
  ].includes(value ?? "")) return value!;
  throw new BadRequestException("candidateStatus is invalid");
}

function sprint500BackfillStatus(input: unknown): "detected" | "deferred" | "failed" {
  const value = stringValue(input);
  if (value === "detected" || value === "deferred" || value === "failed") return value;
  throw new BadRequestException("backfill status is invalid");
}

function sprint500BackfillCandidateReason(status: "detected" | "deferred" | "failed", result: Record<string, unknown>) {
  if (status === "detected") return "Sprint500 read-only registration map detected; candidate ready for registration batch.";
  if (status === "deferred") return `Sprint500 read-only registration map deferred: ${stringValue(result.reason) ?? "no detail"}`;
  return `Sprint500 read-only registration map failed: ${stringValue(result.reason) ?? "no detail"}`;
}

function sprint500SessionResultReason(status: string, result: Record<string, unknown>) {
  const emailActivation = record(result.emailActivation);
  const accountRecovery = record(result.accountRecovery);
  return [
    status,
    stringValue(emailActivation?.reason),
    stringValue(accountRecovery?.reason),
    stringValue(result.error)
  ]
    .filter((value): value is string => Boolean(value))
    .map(sanitizeNoteValue)
    .join(" | ")
    .slice(0, 1_000);
}

function emailImapPreflightOk(notes: string | null | undefined) {
  return typeof notes === "string" && notes.includes("sprint500_imap_preflight:ok:login_ok");
}

function isTerminalEmailPreflightFailure(status: string | null, detail: string) {
  if (status !== "failed") return false;
  return /login_rejected|authentication|auth|missing_password|unsupported_provider|account_disabled|blocked/i.test(detail);
}

function sanitizeNoteValue(input: string) {
  return input.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300);
}

function mergeSprint500EmailPreflightNote(existing: string | null, note: string) {
  const preserved = (existing ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("sprint500_imap_preflight:"));
  return [...preserved, note].join("\n").slice(-2_000);
}

function blockerTypeForReason(reason: string | null) {
  if (!reason) return "read_only_deferred";
  if (/browser_request_|unsafe_network/i.test(reason)) return "unsafe_network_target";
  if (/captcha/i.test(reason)) return "unsupported_captcha";
  if (/bot|cloudflare|spam/i.test(reason)) return "bot_wall";
  if (/phone|sms/i.test(reason)) return "phone_required";
  if (/oauth|social/i.test(reason)) return "oauth_only";
  if (/pay|billing|subscribe/i.test(reason)) return "paywall";
  if (/registration.*(?:closed|disabled|not.*accepted)|sign.?up.*(?:closed|disabled)/i.test(reason)) return "registration_closed";
  return "read_only_deferred";
}

function sprint500ProxyDisposition(input: unknown) {
  const value = stringValue(input);
  if (["release", "increment_failure", "mark_failed", "not_assigned"].includes(value ?? "")) return value as "release" | "increment_failure" | "mark_failed" | "not_assigned";
  return "not_assigned";
}

function failureTestStatus(candidateStatus: string) {
  return candidateStatus === "failed_network" || candidateStatus === "failed_timeout" ? "not_started" : "manual_review";
}

function sprint500CandidateReason(candidateStatus: string, result: Record<string, unknown>) {
  if (candidateStatus === "registered") return "Sprint500 registration completed; ready for authenticated placement.";
  return `Sprint500 registration ${candidateStatus}: ${stringValue(result.error) ?? "no detail"}`;
}

function sprint500Username(seed: string, emailId: string) {
  const digest = createHash("sha256").update(`${seed}|${emailId}`).digest("hex").slice(0, 10);
  // Letters and digits only: several otherwise compatible registration
  // surfaces reject underscores and punctuation in usernames.
  return `veriflow${digest}`;
}

function normalizeProxyProtocol(input: string) {
  const protocol = input.trim().toLowerCase().replace(/:$/, "");
  return ["http", "https", "socks4", "socks5"].includes(protocol) ? protocol : "http";
}

function formatProxyHost(host: string) {
  const value = host.trim();
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}

function sprint500ProxyLeaseResourceId(proxy: { id: string; type?: string | null }) {
  return isSprint500RotatingProxyEndpoint(proxy) ? `${proxy.id}:slot:${randomUUID()}` : proxy.id;
}

function countActiveLeasesByResource(leases: Array<{ resourceId: string; proxyEndpointId?: string | null }>) {
  const counts = new Map<string, number>();
  for (const lease of leases) {
    const key = lease.proxyEndpointId ?? lease.resourceId;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function positiveInt(input: unknown, name: string, max: number) {
  const parsed = Number(input);
  if (!Number.isInteger(parsed) || parsed < 0) throw new BadRequestException(`${name} must be a non-negative integer`);
  return Math.min(parsed, max);
}

function booleanValue(input: unknown) {
  if (typeof input === "boolean") return input;
  if (typeof input !== "string") return false;
  return ["1", "true", "yes", "on"].includes(input.trim().toLowerCase());
}

function sprint500DomainFilter(input: unknown) {
  const raw = Array.isArray(input) ? input : String(input ?? "").split(",");
  return [...new Set(raw
    .map((value) => String(value).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""))
    .filter(Boolean)
  )].slice(0, 100);
}
