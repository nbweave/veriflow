import { Injectable, Optional } from "@nestjs/common";
import { PlatformMailboxHealthService } from "./platform-mailbox-health.service";
import { Prisma, ResourceLeaseStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformFlagsService } from "./platform-flags";
import { PlatformRegistrationMailboxAllocationService, REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, RegistrationMailboxAllocationContentionError, registrationAllocationOwnerIdentity, type RegistrationMailboxAllocation } from "./platform-registration-mailbox-allocation.service";

export const REGISTRATION_MAILBOX_ALLOCATION_MAX_CANDIDATE_ATTEMPTS = 16 as const;
export const REGISTRATION_MAILBOX_SELECTION_SCAN_BOUND = 1024 as const;
export const REGISTRATION_MAILBOX_IMAP_PREFLIGHT_MAX_AGE_MS = 7_200_000;
export const REGISTRATION_MAILBOX_PROVIDER_FAILURE_QUARANTINE_THRESHOLD = 2 as const;
export type RegistrationResourceAllocationInput = { domain: string; registrationPlanHash: string; purposeRevision: string; expectedSelectionPolicyRevision: string; asOf: string };
export type RegistrationResourceAllocationPreflight = { domain: string; registrationPlanHash: string; ownerIdentity: string; eligibilityCount: number; selectionPolicyRevision: typeof REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION; candidateAttemptBound: typeof REGISTRATION_MAILBOX_ALLOCATION_MAX_CANDIDATE_ATTEMPTS };
export type RegistrationResourceAllocation = RegistrationResourceAllocationPreflight & { allocation: RegistrationMailboxAllocation; candidateAttempts: number };

/** Selects a bounded, canonical eligible mailbox set then delegates its atomic claim to the lease primitive. */
@Injectable()
export class PlatformRegistrationResourceAllocatorService {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly allocations: PlatformRegistrationMailboxAllocationService, @Optional() private readonly health?: PlatformMailboxHealthService) {}

  async preflight(input: RegistrationResourceAllocationInput): Promise<RegistrationResourceAllocationPreflight> {
    const value = assertInput(input);
    const site = await this.prisma.site.findUnique({ where: { domain: value.domain }, select: { id: true } });
    if (!site) throw new Error("registration_resource_allocator_site_not_found");
    return freeze({ domain: value.domain, registrationPlanHash: value.registrationPlanHash, ownerIdentity: registrationAllocationOwnerIdentity(value), eligibilityCount: await this.eligibleMailboxCount(value.asOf, site.id), selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, candidateAttemptBound: REGISTRATION_MAILBOX_ALLOCATION_MAX_CANDIDATE_ATTEMPTS });
  }

  async allocate(input: RegistrationResourceAllocationInput): Promise<RegistrationResourceAllocation> {
    if (!this.flags.enabled("REGISTRATION_RESOURCE_ALLOCATION_ENABLED")) throw new Error("registration_resource_allocation_disabled");
    return this.allocateCore(input);
  }

  /** The caller must already hold a validated current fulfillment work claim. */
  async allocateForCurrentClaim(input: RegistrationResourceAllocationInput): Promise<RegistrationResourceAllocation> {
    return this.allocateCore(input);
  }

  private async allocateCore(input: RegistrationResourceAllocationInput): Promise<RegistrationResourceAllocation> {
    const value = assertInput(input);
    const site = await this.prisma.site.findUnique({ where: { domain: value.domain }, select: { id: true } });
    if (!site) throw new Error("registration_resource_allocator_site_not_found");
    const ownerIdentity = registrationAllocationOwnerIdentity(value);
    const prior = await this.prisma.registrationMailboxLease.findUnique({ where: { ownerIdentity }, select: { emailAccountId: true, status: true, expiresAt: true, emailAccount: { select: { id: true, status: true, notes: true, ...MAILBOX_HEALTH_SELECT } } } });
    if (prior && (prior.status !== "active" || prior.expiresAt <= new Date(value.asOf))) throw new Error("registration_resource_allocation_owner_not_active");
    if (prior) await this.health?.ensureAvailable(site.id, prior.emailAccountId);
    // A successful health probe is newer than the caller's initial timestamp.
    if (this.health) value.asOf = new Date().toISOString();
    if (prior && this.health) prior.emailAccount = await this.prisma.emailAccount.findUniqueOrThrow({ where: { id: prior.emailAccountId }, select: { id: true, status: true, notes: true, ...MAILBOX_HEALTH_SELECT } });
    if (prior) {
      if (prior.status !== "active" || prior.expiresAt <= new Date(value.asOf)) throw new Error("registration_resource_allocation_owner_not_active");
      if (!prior.emailAccount || prior.emailAccount.status !== "available" || !prior.emailAccount.secretRef || !emailImapAccountHealthFresh(prior.emailAccount, value.asOf)) throw new Error("registration_resource_allocation_owner_mailbox_not_current");
      const preflight = freeze({
        domain: value.domain,
        registrationPlanHash: value.registrationPlanHash,
        ownerIdentity,
        eligibilityCount: 1,
        selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION,
        candidateAttemptBound: REGISTRATION_MAILBOX_ALLOCATION_MAX_CANDIDATE_ATTEMPTS,
      });
      return freeze({ ...preflight, allocation: await this.allocations.acquire({ domain: value.domain, siteId: site.id, registrationPlanHash: value.registrationPlanHash, purposeRevision: value.purposeRevision, emailAccountId: prior.emailAccountId, selectionRank: 0 }), candidateAttempts: 0 });
    }
    const [rejectedHistory, submittedAttemptHistory] = await Promise.all([
      this.prisma.siteAccountCredential.findMany({
        where: { siteId: site.id, status: { in: ["invalid", "submitted"] }, firstSubmittedAt: { not: null }, emailAccountId: { not: null } },
        select: { emailAccount: { select: { provider: true, email: true } } },
        orderBy: [{ firstSubmittedAt: "desc" }, { id: "desc" }],
        take: 64,
      }),
      this.prisma.placementConveyorAttempt.findMany({
        where: { siteId: site.id, domain: value.domain, status: "TERMINAL", registrationSubmits: { gt: 0 }, verifiedPublic: false, OR: [{ blockerCode: { startsWith: "email-verification-mail-timeout" } }, { blockerCode: { contains: "verification_mailbox_timeout" } }, { blockerCode: "fresh-login-effect-absent-after-missing-verification-mail" }] },
        select: { conveyor: { select: { projectRunId: true } } },
        orderBy: [{ finishedAt: "desc" }, { createdAt: "desc" }],
        take: 32,
      }),
    ]);
    const providerFailures = mailboxProviderFailureCounts(rejectedHistory);
    addCounts(providerFailures, await this.submittedAttemptMailboxProviderHistory(site.id, value.domain, submittedAttemptHistory));
    await this.health?.ensureAvailable(site.id, undefined, [...providerFailures].filter(([, count]) => count >= REGISTRATION_MAILBOX_PROVIDER_FAILURE_QUARANTINE_THRESHOLD).map(([provider]) => provider));
    if (this.health) value.asOf = new Date().toISOString();
    const preflight = await this.preflight(value);
    const eligible = await this.prisma.emailAccount.findMany({ where: eligibleWhere(value.asOf, site.id),
      select: { id: true, provider: true, email: true, notes: true, createdAt: true, ...MAILBOX_HEALTH_SELECT },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: REGISTRATION_MAILBOX_SELECTION_SCAN_BOUND });
    const freshEligible = eligible.filter((mailbox) => emailImapAccountHealthFresh(mailbox, value.asOf));
    const candidates = freshEligible
      .filter((mailbox) => (providerFailures.get(mailboxProviderKey(mailbox)) ?? 0) < REGISTRATION_MAILBOX_PROVIDER_FAILURE_QUARANTINE_THRESHOLD)
      .sort((left, right) => (providerFailures.get(mailboxProviderKey(left)) ?? 0) - (providerFailures.get(mailboxProviderKey(right)) ?? 0)
        || emailImapPreflightCheckedAt(right.notes) - emailImapPreflightCheckedAt(left.notes)
        || left.createdAt.getTime() - right.createdAt.getTime()
        || left.id.localeCompare(right.id))
      .slice(0, REGISTRATION_MAILBOX_ALLOCATION_MAX_CANDIDATE_ATTEMPTS);
    if (!candidates.length && freshEligible.length) throw new Error("registration_resource_allocation_provider_pool_exhausted_for_site");
    for (const [selectionRank, candidate] of candidates.entries()) {
      try {
        const allocation = await this.allocations.acquire({ domain: value.domain, siteId: site.id, registrationPlanHash: value.registrationPlanHash, purposeRevision: value.purposeRevision, emailAccountId: candidate.id, selectionRank });
        return freeze({ ...preflight, allocation, candidateAttempts: selectionRank + 1 });
      } catch (error) {
        if (!isAllocationConflict(error)) throw error;
      }
    }
    throw new Error("registration_resource_allocation_no_claimable_mailbox");
  }

  private async eligibleMailboxCount(asOf: string, siteId: string) {
    const rows = await this.prisma.emailAccount.findMany({
      where: eligibleWhere(asOf, siteId),
      select: { notes: true, ...MAILBOX_HEALTH_SELECT },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: REGISTRATION_MAILBOX_SELECTION_SCAN_BOUND,
    });
    return rows.filter((row) => emailImapAccountHealthFresh(row, asOf)).length;
  }

  private async submittedAttemptMailboxProviderHistory(siteId: string, domain: string, attempts: Array<{ conveyor: { projectRunId: string | null } }>) {
    const runIds = [...new Set(attempts.map((attempt) => attempt.conveyor.projectRunId).filter((value): value is string => Boolean(value)))];
    if (!runIds.length) return [] as Array<{ emailAccount: MailboxProviderProjection | null }>;
    const leases = await this.prisma.registrationMailboxLease.findMany({
      where: { siteId, domain, runId: { in: runIds } },
      select: { emailAccount: { select: { provider: true, email: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 64,
    });
    return leases;
  }

}

function eligibleWhere(asOf: string, siteId: string): Prisma.EmailAccountWhereInput {
  return { status: "available", secretRef: { not: null }, OR: [{ imapHealthStatus: "READY" }, { imapHealthStatus: null, notes: { contains: "sprint500_imap_preflight:ok:login_ok" } }], siteAccounts: { none: { siteId } }, registrationMailboxLeases: { none: { status: "active", expiresAt: { gt: new Date(asOf) } } }, resourceLeases: { none: { status: ResourceLeaseStatus.active, releasedAt: null, expiresAt: { gt: new Date(asOf) } } } };
}
export const MAILBOX_HEALTH_SELECT = { secretRef: true, imapHealthStatus: true, imapHealthCheckedAt: true, imapHealthSecretRef: true } as const;
export type MailboxHealthProjection = { notes?: string | null; secretRef?: string | null; imapHealthStatus?: string | null; imapHealthCheckedAt?: Date | null; imapHealthSecretRef?: string | null };
export function emailImapAccountHealthFresh(mailbox: MailboxHealthProjection, asOf: string) {
  if (!mailbox.imapHealthStatus) return emailImapPreflightFresh(mailbox.notes, asOf);
  const checkedAt = mailbox.imapHealthCheckedAt?.getTime();
  const now = Date.parse(asOf);
  return mailbox.imapHealthStatus === "READY" && Boolean(mailbox.secretRef) && mailbox.imapHealthSecretRef === mailbox.secretRef
    && checkedAt !== undefined && checkedAt <= now && now - checkedAt <= REGISTRATION_MAILBOX_IMAP_PREFLIGHT_MAX_AGE_MS;
}
export function emailImapPreflightFresh(notes: string | null | undefined, asOf: string, maxAgeMs = REGISTRATION_MAILBOX_IMAP_PREFLIGHT_MAX_AGE_MS) {
  const checkedAt = emailImapPreflightCheckedAt(notes);
  const now = Date.parse(asOf);
  return Number.isFinite(checkedAt) && Number.isFinite(now) && checkedAt <= now && now - checkedAt <= maxAgeMs;
}
export function emailImapPreflightCheckedAt(notes: string | null | undefined) {
  if (typeof notes !== "string") return Number.NEGATIVE_INFINITY;
  const match = notes.match(/sprint500_imap_preflight:ok:login_ok; provider=[^;]*; checkedAt=([^\s]+)/u);
  if (!match?.[1]) return Number.NEGATIVE_INFINITY;
  const checkedAt = Date.parse(match[1]);
  return Number.isFinite(checkedAt) ? checkedAt : Number.NEGATIVE_INFINITY;
}
type MailboxProviderProjection = { provider: string | null; email: string };
function mailboxProviderKey(value: MailboxProviderProjection) {
  const explicit = value.provider?.trim().toLowerCase();
  if (explicit) return explicit;
  const at = value.email.lastIndexOf("@");
  return at >= 0 ? value.email.slice(at + 1).trim().toLowerCase() : "unknown";
}
export function mailboxProviderFailureCounts(history: Array<{ emailAccount: MailboxProviderProjection | null }>) {
  const counts = new Map<string, number>();
  addCounts(counts, history);
  return counts;
}
function addCounts(counts: Map<string, number>, history: Array<{ emailAccount: MailboxProviderProjection | null }>) {
  for (const row of history) {
    if (!row.emailAccount) continue;
    const key = mailboxProviderKey(row.emailAccount);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
}
function assertInput(input: RegistrationResourceAllocationInput) {
  if (!input || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(input.domain) || !/^[a-f0-9]{64}$/u.test(input.registrationPlanHash) || !input.purposeRevision || input.expectedSelectionPolicyRevision !== REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION || Number.isNaN(Date.parse(input.asOf))) throw new Error("registration_resource_allocator_input_invalid");
  return { ...input, domain: input.domain.toLowerCase() };
}
function isAllocationConflict(error: unknown) {
  return error instanceof RegistrationMailboxAllocationContentionError
    || error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
    || Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}
function freeze<T>(value: T): T { return Object.freeze(value); }
