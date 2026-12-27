import { describe, expect, it, vi } from "vitest";
import { REGISTRATION_MAILBOX_ALLOCATION_MAX_CANDIDATE_ATTEMPTS, REGISTRATION_MAILBOX_PROVIDER_FAILURE_QUARANTINE_THRESHOLD, REGISTRATION_MAILBOX_SELECTION_SCAN_BOUND, PlatformRegistrationResourceAllocatorService, emailImapAccountHealthFresh, emailImapPreflightCheckedAt, emailImapPreflightFresh, mailboxProviderFailureCounts } from "./platform-registration-resource-allocator.service";
import { REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, RegistrationMailboxAllocationContentionError, registrationAllocationOwnerIdentity } from "./platform-registration-mailbox-allocation.service";

const input = { domain: "directory-fixture-a.example", registrationPlanHash: "a".repeat(64), purposeRevision: "directory_fixture_a-clean-registration-v1", expectedSelectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, asOf: "2026-08-08T00:00:00.000Z" };
function setup(options: { enabled?: boolean; candidates?: string[]; candidateProviders?: Record<string, string>; candidateNotes?: Record<string, string | null>; rejectedProviders?: string[]; submittedAttemptProviders?: string[]; count?: number; prior?: { emailAccountId: string; status: string; expiresAt: Date } | null; acquire?: ReturnType<typeof vi.fn> } = {}) {
  const ids = options.candidates ?? ["mailbox-a", "mailbox-b"];
  const prisma: any = {
    site: { findUnique: vi.fn(async () => ({ id: "site-1" })) },
    emailAccount: { count: vi.fn(async () => options.count ?? ids.length), findMany: vi.fn(async () => ids.map((id, index) => ({ id, provider: options.candidateProviders?.[id] ?? "mail.test", email: `${id}@${options.candidateProviders?.[id] ?? "mail.test"}`, notes: options.candidateNotes?.[id] ?? "sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T23:00:00.000Z", createdAt: new Date(1_000 + index) }))) },
    siteAccountCredential: { findMany: vi.fn(async () => (options.rejectedProviders ?? []).map((provider) => ({ emailAccount: { provider, email: `redacted@${provider}` } }))) },
    placementConveyorAttempt: { findMany: vi.fn(async () => (options.submittedAttemptProviders ?? []).map((_, index) => ({ conveyor: { projectRunId: `project-run-${index}` } }))) },
    registrationMailboxLease: {
      findUnique: vi.fn(async () => options.prior ?? null),
      findMany: vi.fn(async () => (options.submittedAttemptProviders ?? []).map((provider) => ({ emailAccount: { provider, email: `redacted@${provider}` } }))),
    },
  };
  const allocations = { acquire: options.acquire ?? vi.fn(async (value: any) => ({ ownerIdentity: registrationAllocationOwnerIdentity(value), leaseId: `lease-${value.emailAccountId}`, receiptId: `receipt-${value.emailAccountId}`, allocationHash: "b".repeat(64), status: "active", expiresAt: "2026-08-08T01:00:00.000Z", emailAccountId: value.emailAccountId, selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, mailBrokerReservationCreated: false, accountRowCreated: false, passwordSecretProvisioningRequired: true, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false })) };
  return { prisma, allocations, service: new PlatformRegistrationResourceAllocatorService(prisma, { enabled: vi.fn(() => options.enabled ?? true) } as never, allocations as never) };
}

describe("registration resource allocator", () => {
  it("defaults the dedicated feature flag to a hard no-write gate", async () => {
    const { service, prisma, allocations } = setup({ enabled: false });
    await expect(service.allocate(input)).rejects.toThrow("registration_resource_allocation_disabled");
    expect(prisma.site.findUnique).not.toHaveBeenCalled(); expect(prisma.emailAccount.findMany).not.toHaveBeenCalled(); expect(allocations.acquire).not.toHaveBeenCalled();
  });

  it("uses the bounded allocator for a separately validated current fulfillment claim", async () => {
    const { service, allocations } = setup({ enabled: false, candidates: ["mailbox-current-claim"] });
    await expect(service.allocateForCurrentClaim(input)).resolves.toMatchObject({ allocation: { emailAccountId: "mailbox-current-claim" } });
    expect(allocations.acquire).toHaveBeenCalledOnce();
  });



  it("does not replay an active owner lease when its mailbox preflight is stale", async () => {
    const ownerIdentity = registrationAllocationOwnerIdentity(input);
    const { service, allocations } = setup({
      prior: {
        emailAccountId: "mailbox-prior",
        status: "active",
        expiresAt: new Date("2026-08-08T01:00:00.000Z"),
        emailAccount: {
          id: "mailbox-prior",
          status: "available",
          secretRef: "secret-ref",
          notes: "sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T21:30:00.000Z",
        },
      } as any,
    });

    await expect(service.allocate(input)).rejects.toThrow("registration_resource_allocation_owner_mailbox_not_current");
    expect(allocations.acquire).not.toHaveBeenCalled();
  });

  it("requires current IMAP preflight proof for VNext mailbox eligibility", async () => {
    const { service, prisma } = setup({ candidates: ["mailbox-old"] });
    await service.preflight(input);

    expect(prisma.emailAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: expect.arrayContaining([{ imapHealthStatus: "READY" }]) }),
      select: expect.objectContaining({ notes: true, imapHealthStatus: true }),
    }));
  });


  it("rejects stale IMAP preflight markers from VNext mailbox eligibility", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-stale"],
      candidateNotes: { "mailbox-stale": "sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T21:30:00.000Z" },
    });

    await expect(service.allocate(input)).rejects.toThrow("registration_resource_allocation_no_claimable_mailbox");
    expect(allocations.acquire).not.toHaveBeenCalled();
  });

  it("uses structured health and rejects an old success after a failed check or secret rotation", () => {
    const mailbox = { secretRef: "secret-v1", imapHealthSecretRef: "secret-v1", imapHealthStatus: "READY", imapHealthCheckedAt: new Date(input.asOf), notes: null };
    expect(emailImapAccountHealthFresh(mailbox, input.asOf)).toBe(true);
    expect(emailImapAccountHealthFresh({ ...mailbox, imapHealthStatus: "UNAVAILABLE" }, input.asOf)).toBe(false);
    expect(emailImapAccountHealthFresh({ ...mailbox, secretRef: "secret-v2" }, input.asOf)).toBe(false);
  });

  it("parses only current ok IMAP preflight markers", () => {
    expect(emailImapPreflightFresh("sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T23:00:00.000Z", input.asOf)).toBe(true);
    expect(emailImapPreflightFresh("sprint500_imap_preflight:ok:select_completed; provider=mail.test; checkedAt=2026-08-07T23:00:00.000Z", input.asOf)).toBe(false);
    expect(emailImapPreflightFresh("sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T21:30:00.000Z", input.asOf)).toBe(false);
    expect(emailImapPreflightFresh("sprint500_imap_preflight:failed:login_rejected; provider=mail.test; checkedAt=2026-08-07T23:00:00.000Z", input.asOf)).toBe(false);
    expect(emailImapPreflightCheckedAt("sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T23:30:00.000Z")).toBe(Date.parse("2026-08-07T23:30:00.000Z"));
  });

  it("uses the canonical ordered eligible set and records its policy", async () => {
    const { service, prisma, allocations } = setup({ candidates: ["mailbox-old", "mailbox-next"] });
    const result = await service.allocate(input);
    expect(result).toMatchObject({ eligibilityCount: 2, selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, candidateAttempts: 1, allocation: { emailAccountId: "mailbox-old" } });
    expect(prisma.emailAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: REGISTRATION_MAILBOX_SELECTION_SCAN_BOUND, where: expect.objectContaining({ status: "available", secretRef: { not: null }, OR: expect.arrayContaining([{ imapHealthStatus: "READY" }]), siteAccounts: { none: { siteId: "site-1" } }, registrationMailboxLeases: { none: { status: "active", expiresAt: { gt: new Date(input.asOf) } } } }) }));
    expect(allocations.acquire).toHaveBeenCalledWith(expect.objectContaining({ emailAccountId: "mailbox-old", selectionRank: 0 })); expect(Object.isFrozen(result)).toBe(true);
  });


  it("prefers the freshest current IMAP preflight marker before older mailbox creation order", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-old-created", "mailbox-newer-preflight"],
      candidateNotes: {
        "mailbox-old-created": "sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T23:00:00.000Z",
        "mailbox-newer-preflight": "sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T23:30:00.000Z",
      },
    });

    await expect(service.allocate(input)).resolves.toMatchObject({ allocation: { emailAccountId: "mailbox-newer-preflight" } });
    expect(allocations.acquire).toHaveBeenCalledWith(expect.objectContaining({ emailAccountId: "mailbox-newer-preflight", selectionRank: 0 }));
  });

  it("falls through only a proven atomic conflict and remains bounded", async () => {
    const conflict: any = { code: "P2002" }; const acquire = vi.fn().mockRejectedValueOnce(conflict).mockResolvedValueOnce({ ownerIdentity: registrationAllocationOwnerIdentity(input), leaseId: "lease-b", receiptId: "receipt-b", allocationHash: "b".repeat(64), status: "active", expiresAt: "2026-08-08T01:00:00.000Z", emailAccountId: "mailbox-b", selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, mailBrokerReservationCreated: false, accountRowCreated: false, passwordSecretProvisioningRequired: true, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false });
    const { service } = setup({ candidates: ["mailbox-a", "mailbox-b"], acquire });
    await expect(service.allocate(input)).resolves.toMatchObject({ candidateAttempts: 2, allocation: { emailAccountId: "mailbox-b" } });
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("falls through mailbox lock contention without waiting for the fulfillment claim", async () => {
    const acquire = vi.fn()
      .mockRejectedValueOnce(new RegistrationMailboxAllocationContentionError())
      .mockResolvedValueOnce({ ownerIdentity: registrationAllocationOwnerIdentity(input), leaseId: "lease-b", receiptId: "receipt-b", allocationHash: "b".repeat(64), status: "active", expiresAt: "2026-08-08T01:00:00.000Z", emailAccountId: "mailbox-b", selectionPolicyRevision: REGISTRATION_MAILBOX_SELECTION_POLICY_REVISION, mailBrokerReservationCreated: false, accountRowCreated: false, passwordSecretProvisioningRequired: true, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false });
    const { service } = setup({ candidates: ["mailbox-a", "mailbox-b"], acquire });
    await expect(service.allocateForCurrentClaim(input)).resolves.toMatchObject({ candidateAttempts: 2, allocation: { emailAccountId: "mailbox-b" } });
    expect(acquire).toHaveBeenCalledTimes(2);
  });

  it("prefers a mailbox provider without failed or unverified submitted registrations on the same site", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-old", "mailbox-diverse"],
      candidateProviders: { "mailbox-old": "rejected.test", "mailbox-diverse": "fresh.test" },
      rejectedProviders: ["rejected.test", "rejected.test"],
    });
    await expect(service.allocate(input)).resolves.toMatchObject({ allocation: { emailAccountId: "mailbox-diverse" } });
    expect(allocations.acquire).toHaveBeenCalledWith(expect.objectContaining({ emailAccountId: "mailbox-diverse", selectionRank: 0 }));
  });

  it("uses submitted unverified history as a provider penalty", async () => {
    const { service, prisma, allocations } = setup({
      candidates: ["mailbox-rambler", "mailbox-outlook"],
      candidateProviders: { "mailbox-rambler": "rambler.ru", "mailbox-outlook": "outlook.com" },
      rejectedProviders: ["rambler.ru", "rambler.ru", "rambler.ru"],
    });

    await expect(service.allocate(input)).resolves.toMatchObject({ allocation: { emailAccountId: "mailbox-outlook" } });
    expect(prisma.siteAccountCredential.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ status: { in: ["invalid", "submitted"] }, firstSubmittedAt: { not: null } }),
    }));
    expect(allocations.acquire).toHaveBeenCalledWith(expect.objectContaining({ emailAccountId: "mailbox-outlook", selectionRank: 0 }));
  });



  it("does not exhaust the only provider while fresh capacity exceeds same-site failures", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-rambler-a", "mailbox-rambler-b"],
      candidateProviders: { "mailbox-rambler-a": "rambler.ru", "mailbox-rambler-b": "rambler.ru" },
      rejectedProviders: ["rambler.ru"],
    });

    await expect(service.allocate(input)).resolves.toMatchObject({ allocation: { emailAccountId: "mailbox-rambler-a" } });
    expect(allocations.acquire).toHaveBeenCalledOnce();
  });

  it("quarantines repeated same-provider rejected history instead of declaring fresh aliases independent", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-rambler-a", "mailbox-rambler-b"],
      candidateProviders: { "mailbox-rambler-a": "rambler.ru", "mailbox-rambler-b": "rambler.ru" },
      rejectedProviders: ["rambler.ru", "rambler.ru"],
    });

    await expect(service.allocate(input)).rejects.toThrow("registration_resource_allocation_provider_pool_exhausted_for_site");
    expect(allocations.acquire).not.toHaveBeenCalled();
  });

  it("counts submitted email verification timeouts as provider pressure without exhausting remaining fresh capacity", async () => {
    const { service, prisma, allocations } = setup({
      candidates: ["mailbox-rambler-a", "mailbox-rambler-b"],
      candidateProviders: { "mailbox-rambler-a": "rambler.ru", "mailbox-rambler-b": "rambler.ru" },
      submittedAttemptProviders: ["rambler.ru"],
    });

    await expect(service.allocate(input)).resolves.toMatchObject({ allocation: { emailAccountId: "mailbox-rambler-a" } });
    expect(prisma.placementConveyorAttempt.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        domain: input.domain,
        registrationSubmits: { gt: 0 },
        verifiedPublic: false,
        OR: expect.arrayContaining([{ blockerCode: "fresh-login-effect-absent-after-missing-verification-mail" }]),
      }),
    }));
    expect(prisma.registrationMailboxLease.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ siteId: "site-1", domain: input.domain, runId: { in: ["project-run-0"] } }),
    }));
    expect(allocations.acquire).toHaveBeenCalledOnce();
  });

  it("quarantines repeated submitted timeout history before burning more same-provider mailboxes", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-rambler-a", "mailbox-rambler-b"],
      candidateProviders: { "mailbox-rambler-a": "rambler.ru", "mailbox-rambler-b": "rambler.ru" },
      submittedAttemptProviders: ["rambler.ru", "rambler.ru"],
    });

    await expect(service.allocate(input)).rejects.toThrow("registration_resource_allocation_provider_pool_exhausted_for_site");
    expect(allocations.acquire).not.toHaveBeenCalled();
  });

  it("quarantines a mailbox provider after repeated submitted no-mail failures for the same domain", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-rambler-a", "mailbox-rambler-b"],
      candidateProviders: { "mailbox-rambler-a": "rambler.ru", "mailbox-rambler-b": "rambler.ru" },
      submittedAttemptProviders: Array.from({ length: REGISTRATION_MAILBOX_PROVIDER_FAILURE_QUARANTINE_THRESHOLD }, () => "rambler.ru"),
    });

    await expect(service.allocate(input)).rejects.toThrow("registration_resource_allocation_provider_pool_exhausted_for_site");
    expect(allocations.acquire).not.toHaveBeenCalled();
  });

  it("uses an alternate provider when the prior provider is quarantined for the same domain", async () => {
    const { service, allocations } = setup({
      candidates: ["mailbox-rambler", "mailbox-mailru"],
      candidateProviders: { "mailbox-rambler": "rambler.ru", "mailbox-mailru": "mail.ru" },
      submittedAttemptProviders: Array.from({ length: REGISTRATION_MAILBOX_PROVIDER_FAILURE_QUARANTINE_THRESHOLD }, () => "rambler.ru"),
    });

    await expect(service.allocate(input)).resolves.toMatchObject({ allocation: { emailAccountId: "mailbox-mailru" } });
    expect(allocations.acquire).toHaveBeenCalledWith(expect.objectContaining({ emailAccountId: "mailbox-mailru", selectionRank: 0 }));
  });

  it("counts fallback email domains without retaining addresses", () => {
    expect(mailboxProviderFailureCounts([
      { emailAccount: { provider: null, email: "redacted@fallback.test" } },
      { emailAccount: { provider: "MAIL.TEST", email: "redacted@ignored.test" } },
      { emailAccount: null },
    ])).toEqual(new Map([["fallback.test", 1], ["mail.test", 1]]));
  });

  it("replays an active owner without selecting another mailbox", async () => {
    const { service, prisma, allocations } = setup({ prior: { emailAccountId: "mailbox-a", status: "active", expiresAt: new Date("2026-08-08T01:00:00.000Z"), emailAccount: { id: "mailbox-a", status: "available", secretRef: "secret-ref", notes: "sprint500_imap_preflight:ok:login_ok; provider=mail.test; checkedAt=2026-08-07T23:00:00.000Z" } } as any });
    await expect(service.allocate(input)).resolves.toMatchObject({ candidateAttempts: 0, allocation: { emailAccountId: "mailbox-a" } });
    expect(prisma.emailAccount.findMany).not.toHaveBeenCalled(); expect(allocations.acquire).toHaveBeenCalledWith(expect.objectContaining({ emailAccountId: "mailbox-a" }));
  });

  it("does not replay an owner whose active status is already expired by time", async () => {
    const { service, allocations } = setup({ prior: { emailAccountId: "mailbox-a", status: "active", expiresAt: new Date(input.asOf) } });
    await expect(service.allocate(input)).rejects.toThrow("registration_resource_allocation_owner_not_active");
    expect(allocations.acquire).not.toHaveBeenCalled();
  });

  it("has no credential, account, mail broker, browser, AI, or executor collaborators", async () => {
    const { service, allocations } = setup({ candidates: ["opaque-mailbox-id"] });
    const result = await service.allocate(input);
    expect(Object.keys((service as any))).toEqual(expect.arrayContaining(["prisma", "flags", "allocations"]));
    expect(result.allocation).toMatchObject({ emailAccountId: "opaque-mailbox-id", mailBrokerReservationCreated: false, accountRowCreated: false, passwordSecretProvisioningRequired: true, captchaCapabilityReady: false, approvalSatisfied: false, executionEligible: false });
    expect(allocations.acquire).toHaveBeenCalledOnce();
  });

  it("rejects invalid plan or policy input before any allocation", async () => {
    const { service, allocations } = setup();
    await expect(service.allocate({ ...input, expectedSelectionPolicyRevision: "unknown" })).rejects.toThrow("registration_resource_allocator_input_invalid");
    expect(allocations.acquire).not.toHaveBeenCalled();
  });
});
