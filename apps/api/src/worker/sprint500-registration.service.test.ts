import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectStatus, SiteAccountCredentialStatus } from "@prisma/client";
vi.mock("../common/secret-store", () => ({
  readSecret: vi.fn(async () => ({ password: "MailboxPass123!" }))
}));
vi.mock("./site-account-credentials", () => ({
  SiteAccountCredentialError: class SiteAccountCredentialError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  },
  resolveSiteAccountPassword: vi.fn(async () => "SitePass123!")
}));
import {
  classifySprint500HardRegistrationBlocker,
  credentialRequiresRecovery,
  isActiveSprint500AutoDefer,
  isTerminalSprint500MailboxFailure,
  mergeSprint500RegistrationAnalysis,
  mergeSprint500RegistrationMapBackfillAnalysis,
  mergeSprint500RegistrationResourceFailureAnalysis,
  sprint500CredentialStatusAfterResult,
  Sprint500RegistrationService
} from "./sprint500-registration.service";
import { buildAuthenticatedMappingProbeSchema } from "../sites/authenticated-mapping-probe";
import { readSecret } from "../common/secret-store";
import { resolveSiteAccountPassword } from "./site-account-credentials";

describe("Sprint500RegistrationService", () => {
  it("rejects retired registration proxy reservations before touching Prisma", async () => {
    const service = new Sprint500RegistrationService({} as never);

    await expect(service.reserveActiveProxies({
      limit: 1,
      candidateCount: 1,
      concurrency: 1,
      purpose: "registration" as never
    })).rejects.toThrow("SPRINT500_REGISTRATION_MUTATION_RETIRED");
  });

  it("does not reserve resources when the retired system project is stopped", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(ProjectStatus.stopped),
      resourceLease: { updateMany: vi.fn() },
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback) => callback(tx))
    } as never);

    await expect(service.reserveActiveProxies({
      limit: 1,
      candidateCount: 1,
      concurrency: 1,
      purpose: "scan_fallback"
    })).rejects.toThrow("SPRINT500_PROJECT_NOT_RUNNING");
    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.mocked(readSecret).mockReset().mockResolvedValue({ password: "MailboxPass123!" });
    vi.mocked(resolveSiteAccountPassword).mockReset().mockResolvedValue("SitePass123!");
  });

  it("separates terminal mailbox credential failures from retryable network timeouts", () => {
    expect(isTerminalSprint500MailboxFailure(
      "failed_other | activation_poll_terminal:imap_auth_failed | password_reset_surface_not_found"
    )).toBe(true);
    expect(isTerminalSprint500MailboxFailure("failed_timeout | activation_poll_timeout:imap_network_timeout")).toBe(false);
  });

  it("separates allocated credentials from remote-account evidence", () => {
    expect(credentialRequiresRecovery(SiteAccountCredentialStatus.allocated)).toBe(false);
    expect(credentialRequiresRecovery(SiteAccountCredentialStatus.submitted)).toBe(true);
    expect(credentialRequiresRecovery(SiteAccountCredentialStatus.confirmed)).toBe(true);
    expect(credentialRequiresRecovery(SiteAccountCredentialStatus.invalid)).toBe(true);

    expect(sprint500CredentialStatusAfterResult(
      SiteAccountCredentialStatus.allocated,
      "failed_network",
      { submitAttempted: false }
    )).toBe(SiteAccountCredentialStatus.allocated);
    expect(sprint500CredentialStatusAfterResult(
      SiteAccountCredentialStatus.allocated,
      "failed_other",
      { submitAttempted: true }
    )).toBe(SiteAccountCredentialStatus.submitted);
    expect(sprint500CredentialStatusAfterResult(
      SiteAccountCredentialStatus.submitted,
      "registered",
      { submitAttempted: false }
    )).toBe(SiteAccountCredentialStatus.confirmed);
    expect(sprint500CredentialStatusAfterResult(
      SiteAccountCredentialStatus.submitted,
      "failed_other",
      {
        submitAttempted: false,
        accountRecovery: {
          outcome: "account_absent",
          freshRegistrationAllowed: true
        }
      }
    )).toBe(SiteAccountCredentialStatus.allocated);
    expect(sprint500CredentialStatusAfterResult(
      SiteAccountCredentialStatus.invalid,
      "registered",
      { submitAttempted: true }
    )).toBe(SiteAccountCredentialStatus.invalid);
  });

  it("records resource failures separately without replacing the last site registration result", () => {
    const previousRegistration = {
      status: "failed_validation",
      completedAt: "2026-07-29T00:00:00.000Z",
      error: "registration_form_not_found"
    };
    const merged = mergeSprint500RegistrationResourceFailureAnalysis({
      sprint500Registration: previousRegistration
    }, {
      error: "Registration resource unavailable: password_provision_failed",
      failureDecision: {
        failureClass: "resource",
        retryable: true,
        nextAction: "technical_retry",
        submitSafety: "no_submit_observed",
        reason: "password_provision_failed"
      }
    }, new Date("2026-07-30T00:00:00.000Z"));

    expect(merged).toMatchObject({
      sprint500Registration: previousRegistration,
      sprint500RegistrationResourceFailure: {
        observedAt: "2026-07-30T00:00:00.000Z",
        reason: "password_provision_failed",
        failureDecision: {
          failureClass: "resource",
          nextAction: "technical_retry"
        }
      }
    });
  });

  it("does not overwrite site state or release another attempt's site lease on resource failure", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      siteIntakeCandidate: {
        findUnique: vi.fn(async () => ({
          id: "candidate-1",
          siteId: "site-1",
          domain: "one.example",
          url: "https://one.example/register",
          analysis: {
            sprint500Registration: {
              status: "failed_validation",
              error: "registration_form_not_found"
            }
          },
          status: "ready",
          testStatus: "not_started",
          reason: "Existing site diagnosis"
        })),
        update: vi.fn(async () => ({}))
      },
      resourceLease: {
        updateMany: vi.fn(async () => ({ count: 0 }))
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    await service.persistRegistrationResult({
      candidate: { id: "candidate-1" },
      candidateStatus: "failed_session_unavailable",
      proxyDisposition: "not_assigned",
      sessionDisposition: "not_assigned",
      result: {
        success: false,
        error: "Registration resource unavailable: site_leased",
        failureDecision: {
          failureClass: "resource",
          retryable: true,
          nextAction: "technical_retry",
          submitSafety: "no_submit_observed",
          reason: "site_leased"
        }
      }
    });

    expect(tx.siteIntakeCandidate.update).toHaveBeenCalledWith({
      where: { id: "candidate-1" },
      data: expect.objectContaining({
        status: "ready",
        testStatus: "not_started",
        reason: "Existing site diagnosis",
        analysis: expect.objectContaining({
          sprint500Registration: {
            status: "failed_validation",
            error: "registration_form_not_found"
          },
          sprint500RegistrationResourceFailure: expect.objectContaining({
            reason: "site_leased"
          })
        })
      })
    });
    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
  });

  it("reuses an allocated identity for a fresh registration without entering recovery", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async () => ({ id: "lease-allocated" }))
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [{
          id: "candidate-1",
          analysis: {
            sprint500Registration: {
              emailAccountId: "email-allocated",
              completedAt: "2026-07-28T18:16:07.463Z",
              submitAttempted: false
            }
          }
        }])
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          siteId: "site-1",
          emailAccountId: "email-allocated",
          status: SiteAccountCredentialStatus.allocated,
          firstSubmittedAt: null,
          confirmedAt: null,
          createdAt: new Date("2026-07-28T16:48:44.523Z")
        }])
      },
      emailAccount: {
        findMany: vi.fn(async () => [{
          id: "email-allocated",
          email: "allocated@example.com",
          secretRef: "email-secret",
          status: "used",
          notes: "sprint500_imap_preflight:ok:login_ok"
        }]),
        updateMany: vi.fn(async () => ({ count: 1 }))
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    const result = await service.reserveFreeSessions({
      limit: 1,
      candidateCount: 1,
      candidates: [{ id: "candidate-1", siteId: "site-1", domain: "one.example" }]
    });

    expect(result).toEqual([
      expect.objectContaining({
        emailAccountId: "email-allocated",
        credentialStatus: SiteAccountCredentialStatus.allocated,
        reusedExistingCredential: false,
        session: {
          email: "allocated@example.com",
          password: "SitePass123!",
          username: expect.any(String)
        }
      })
    ]);
  });

  it("forces recovery for an allocated identity when the persisted failure is recovery-only", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async () => ({ id: "lease-recovery" }))
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [{
          id: "candidate-1",
          analysis: {
            sprint500Registration: {
              status: "failed_timeout",
              emailAccountId: "email-allocated",
              completedAt: "2026-07-28T18:16:07.463Z",
              submitAttempted: false,
              failureDecision: {
                failureClass: "uncertain",
                retryable: true,
                nextAction: "recovery_only",
                submitSafety: "submitted_unverified",
                reason: "submit_observed_without_confirmed_registration"
              }
            }
          }
        }])
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          siteId: "site-1",
          emailAccountId: "email-allocated",
          status: SiteAccountCredentialStatus.allocated,
          firstSubmittedAt: null,
          confirmedAt: null,
          createdAt: new Date("2026-07-28T16:48:44.523Z")
        }])
      },
      emailAccount: {
        findMany: vi.fn(async () => [{
          id: "email-allocated",
          email: "allocated@example.com",
          secretRef: "email-secret",
          status: "used",
          notes: "sprint500_imap_preflight:ok:login_ok"
        }]),
        updateMany: vi.fn(async () => ({ count: 1 }))
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    const result = await service.reserveFreeSessions({
      limit: 1,
      candidateCount: 1,
      candidates: [{ id: "candidate-1", siteId: "site-1", domain: "one.example" }]
    });

    expect(result).toEqual([
      expect.objectContaining({
        emailAccountId: "email-allocated",
        credentialStatus: SiteAccountCredentialStatus.allocated,
        reusedExistingCredential: true,
        session: expect.objectContaining({
          email: "allocated@example.com",
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        })
      })
    ]);
  });

  it("reuses a quarantined site-account credential instead of allocating a second identity", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async () => ({ id: "lease-reused" }))
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [{
          id: "candidate-1",
          analysis: {
            sprint500Registration: {
              emailAccountId: "email-quarantined",
              completedAt: "2026-07-28T18:16:07.463Z",
              submitAttempted: false
            }
          }
        }])
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          siteId: "site-1",
          emailAccountId: "email-quarantined",
          status: SiteAccountCredentialStatus.submitted,
          createdAt: new Date("2026-07-28T16:48:44.523Z")
        }])
      },
      emailAccount: {
        findMany: vi.fn(async ({ where }: { where: { status?: { in?: string[] } | string } }) => {
          const includesUsed = where.status === undefined ||
            (typeof where.status === "string"
              ? where.status === "used"
              : where.status.in?.includes("used"));
          return includesUsed
            ? [{
                id: "email-quarantined",
                email: "quarantined@example.com",
                secretRef: "email-secret",
                status: "used",
                notes: "sprint500_imap_preflight:ok:login_ok"
              }]
            : [];
        }),
        updateMany: vi.fn(async () => ({ count: 1 }))
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    const result = await service.reserveFreeSessions({
      limit: 1,
      candidateCount: 1,
      candidates: [{ id: "candidate-1", siteId: "site-1", domain: "one.example" }]
    });

    expect(result).toEqual([
      expect.objectContaining({
        emailAccountId: "email-quarantined",
        credentialStatus: SiteAccountCredentialStatus.submitted,
        reusedExistingCredential: true,
        session: {
          email: "quarantined@example.com",
          password: "SitePass123!",
          username: expect.any(String),
          recovery: {
            previousAttemptAt: "2026-07-28T16:48:44.523Z",
            previousSubmitAttempted: true
          }
        }
      })
    ]);
    expect(tx.emailAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: { in: ["used", "available"] }
      })
    }));
  });

  it("does not allocate a new identity when the existing site credential mailbox is terminally failed", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn()
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [{
          id: "candidate-1",
          analysis: {
            sprint500Registration: {
              emailAccountId: "email-failed",
              completedAt: "2026-07-28T18:16:07.463Z",
              submitAttempted: true
            }
          }
        }])
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          siteId: "site-1",
          emailAccountId: "email-failed",
          status: SiteAccountCredentialStatus.submitted,
          createdAt: new Date("2026-07-28T16:48:44.523Z")
        }])
      },
      emailAccount: {
        findMany: vi.fn(async ({ where }: { where: { status?: unknown } }) =>
          where.status
            ? []
            : [{
                id: "email-failed",
                email: "failed@example.com",
                secretRef: "email-secret",
                status: "failed"
              }]
        ),
        updateMany: vi.fn()
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    const result = await service.reserveFreeSessions({
      limit: 1,
      candidateCount: 1,
      candidates: [{ id: "candidate-1", siteId: "site-1", domain: "one.example" }]
    });

    expect(result).toEqual([
      expect.objectContaining({
        candidateId: "candidate-1",
        session: null,
        reason: "prior_credential_blocked"
      })
    ]);
    expect(tx.resourceLease.create).not.toHaveBeenCalled();
    expect(tx.emailAccount.updateMany).not.toHaveBeenCalled();
  });

  it("never schedules an invalid credential for recovery or fresh registration", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn()
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [{
          id: "candidate-1",
          analysis: { sprint500Registration: { emailAccountId: "email-invalid", submitAttempted: true } }
        }])
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          siteId: "site-1",
          emailAccountId: "email-invalid",
          status: SiteAccountCredentialStatus.invalid,
          firstSubmittedAt: new Date("2026-08-23T00:00:00.000Z"),
          confirmedAt: new Date("2026-08-23T00:00:01.000Z"),
          createdAt: new Date("2026-08-23T00:00:00.000Z")
        }])
      },
      emailAccount: {
        findMany: vi.fn(async () => [{
          id: "email-invalid",
          email: "invalid@example.com",
          secretRef: "email-secret",
          status: "used"
        }]),
        updateMany: vi.fn()
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    await expect(service.reserveFreeSessions({
      limit: 1,
      candidateCount: 1,
      candidates: [{ id: "candidate-1", siteId: "site-1", domain: "one.example" }]
    })).resolves.toEqual([expect.objectContaining({
      candidateId: "candidate-1",
      session: null,
      reason: "prior_credential_blocked"
    })]);
    expect(tx.resourceLease.create).not.toHaveBeenCalled();
    expect(tx.emailAccount.updateMany).not.toHaveBeenCalled();
  });

  it("may replace a failed mailbox only when the prior credential was never submitted", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async () => ({ id: "lease-fresh" }))
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [{
          id: "candidate-1",
          analysis: {
            sprint500Registration: {
              emailAccountId: "email-failed",
              completedAt: "2026-07-28T18:16:07.463Z",
              submitAttempted: false
            }
          }
        }])
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          siteId: "site-1",
          emailAccountId: "email-failed",
          status: SiteAccountCredentialStatus.allocated,
          firstSubmittedAt: null,
          confirmedAt: null,
          createdAt: new Date("2026-07-28T16:48:44.523Z")
        }])
      },
      emailAccount: {
        findMany: vi.fn(async ({ where }: { where: { id?: { in?: string[] }; status?: unknown } }) =>
          where.id?.in?.includes("email-failed")
            ? [{
                id: "email-failed",
                email: "failed@example.com",
                secretRef: "failed-secret",
                status: "failed"
              }]
            : [{
                id: "email-fresh",
                email: "fresh@example.com",
                secretRef: "fresh-secret",
                status: "available"
              }]
        ),
        updateMany: vi.fn(async () => ({ count: 1 }))
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    const result = await service.reserveFreeSessions({
      limit: 1,
      candidateCount: 1,
      candidates: [{ id: "candidate-1", siteId: "site-1", domain: "one.example" }]
    });

    expect(result).toEqual([
      expect.objectContaining({
        emailAccountId: "email-fresh",
        credentialStatus: SiteAccountCredentialStatus.allocated,
        reusedExistingCredential: false,
        session: expect.objectContaining({ email: "fresh@example.com" })
      })
    ]);
    expect(tx.emailAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: "available",
        notes: { contains: "sprint500_imap_preflight:ok:login_ok" }
      })
    }));
  });

  it("does not reuse a prior mailbox that lacks current IMAP preflight proof", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async ({ data }: { data: { kind: string; resourceId: string } }) => ({ id: `${data.kind}-lease:${data.resourceId}` }))
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [{
          id: "candidate-1",
          analysis: { sprint500Registration: { emailAccountId: "email-prior", completedAt: "2026-07-28T18:16:07.463Z", submitAttempted: true } }
        }])
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [{
          siteId: "site-1",
          emailAccountId: "email-prior",
          status: SiteAccountCredentialStatus.submitted,
          firstSubmittedAt: new Date("2026-07-28T18:16:07.463Z"),
          confirmedAt: null,
          createdAt: new Date("2026-07-28T16:48:44.523Z")
        }])
      },
      emailAccount: {
        findMany: vi.fn(async ({ where }: { where: { id?: { in?: string[] } } }) =>
          where.id?.in?.includes("email-prior")
            ? [{ id: "email-prior", email: "prior@example.com", secretRef: "prior-secret", status: "available", notes: "legacy import without preflight" }]
            : [{ id: "email-fresh", email: "fresh@example.com", secretRef: "fresh-secret", status: "available", notes: "sprint500_imap_preflight:ok:login_ok" }]
        ),
        updateMany: vi.fn(async () => ({ count: 1 }))
      }
    };
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    const result = await service.reserveFreeSessions({
      limit: 1,
      candidateCount: 1,
      candidates: [{ id: "candidate-1", siteId: "site-1", domain: "one.example" }]
    });

    expect(result).toEqual([expect.objectContaining({
      emailAccountId: "email-fresh",
      reusedExistingCredential: false,
      session: expect.objectContaining({ email: "fresh@example.com" })
    })]);
    expect(tx.emailAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: { in: ["email-prior"] } }),
      select: expect.objectContaining({ notes: true })
    }));
  });

  it("isolates a broken second password reservation without releasing later leases", async () => {
    const candidates = Array.from({ length: 4 }, (_, index) => ({
      id: `candidate-${index + 1}`,
      siteId: `site-${index + 1}`,
      domain: `site-${index + 1}.example`
    }));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: sprint500ProjectModel(),
      resourceLease: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 1 })),
        create: vi.fn(async ({ data }: { data: { kind: string; resourceId: string } }) => ({
          id: `${data.kind}-lease:${data.resourceId}`
        }))
      },
      siteIntakeCandidate: {
        findMany: vi.fn(async () => candidates.map((candidate) => ({
          id: candidate.id,
          analysis: {}
        })))
      },
      siteAccountCredential: {
        findMany: vi.fn(async () => [])
      },
      emailAccount: {
        findMany: vi.fn(async () => candidates.map((candidate, index) => ({
          id: `email-${index + 1}`,
          email: `robot-${index + 1}@example.com`,
          secretRef: `secret-${index + 1}`,
          status: "available",
          candidate
        }))),
        updateMany: vi.fn(async () => ({ count: 4 })),
        update: vi.fn(async () => ({}))
      }
    };
    vi.mocked(resolveSiteAccountPassword).mockImplementation(async (_prisma, binding) => {
      if (binding.siteId === "site-2") throw new Error("password provisioning failed");
      return `SitePass-${binding.siteId}`;
    });
    const service = new Sprint500RegistrationService({
      $transaction: vi.fn(async (callback: (transaction: typeof tx) => unknown) => callback(tx))
    } as never);

    const result = await service.reserveFreeSessions({
      limit: 4,
      candidateCount: 4,
      candidates
    });

    expect(result).toHaveLength(4);
    expect(result.map((entry) => ({
      candidateId: entry.candidateId,
      hasSession: Boolean(entry.session),
      reason: entry.reason
    }))).toEqual([
      { candidateId: "candidate-1", hasSession: true, reason: null },
      { candidateId: "candidate-2", hasSession: false, reason: "password_provision_failed" },
      { candidateId: "candidate-3", hasSession: true, reason: null },
      { candidateId: "candidate-4", hasSession: true, reason: null }
    ]);
    const releasedLeaseIds = (tx.resourceLease.updateMany.mock.calls as unknown as Array<[
      { where?: { id?: string } }
    ]>)
      .map(([input]) => input?.where?.id)
      .filter(Boolean);
    expect(releasedLeaseIds).toEqual([
      "email-lease:email-2",
      "site-lease:site-2"
    ]);
  });

  it("scans beyond the first sparse page and admits registration candidates with placement-only blockers", async () => {
    const findMany = vi.fn(async () => [
      ...Array.from({ length: 120 }, (_, index) => nonReadyCandidate(index)),
      ...Array.from({ length: 12 }, (_, index) => readyCandidate(index))
    ]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 10, processWithCaptcha: "1" });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 500 }));
    expect(result).toHaveLength(10);
    expect(result[0]).toMatchObject({
      domain: "ready-0.example",
      candidate: {
        admissionStatus: "ready_no_captcha",
        registrationMap: {
          blockers: [{ type: "missing_description" }, { type: "missing_link" }]
        }
      }
    });
  });

  it("matches cmsFamily from current Sprint500 nested family-template fields", async () => {
    const findMany = vi.fn(async () => [
      {
        ...readyCandidate(1),
        analysis: {
          ...readyCandidate(1).analysis,
          admission: {
            registration: {
              family: "xenforo",
              readyWithoutCaptcha: true
            }
          },
          sprint500Placement: {
            familyTemplate: {
              family: "xenforo",
              templateId: "xenforo-standard-profile-v1"
            }
          }
        }
      }
    ]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 1, processWithCaptcha: "1", cmsFamily: "xenforo" });

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2_000 }));
    expect(result).toHaveLength(1);
    expect(result[0]?.domain).toBe("ready-1.example");
  });

  it("passes post-registration login maps to the worker for strict success verification", async () => {
    const candidate = readyCandidate(1);
    (candidate.analysis.registrationMap as Record<string, unknown>).postRegistrationLoginMap = {
      loginUrl: "https://ready-1.example/login",
      fields: {
        email: { selector: "#login-email", source: "detected" },
        password: { selector: "#login-password", source: "detected" },
        username: { selector: "#login-username", source: "detected", optional: true }
      },
      submit: { selector: "button.login", source: "detected" },
      successMarkers: ["text=/dashboard/i"]
    };
    const findMany = vi.fn(async () => [candidate]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 1 });

    expect(result[0]?.candidate.registrationMap).toMatchObject({
      postRegistrationLoginMap: {
        loginUrl: "https://ready-1.example/login",
        fields: {
          email: { selector: "#login-email", source: "detected" },
          password: { selector: "#login-password", source: "detected" },
          username: { selector: "#login-username", source: "detected", optional: true }
        },
        submit: { selector: "button.login", source: "detected" },
        successMarkers: ["text=/dashboard/i"]
      }
    });
  });

  it("passes detected additional registration fields to the worker", async () => {
    const candidate = readyCandidate(2);
    (candidate.analysis.registrationMap as Record<string, unknown>).additionalFields = [
      {
        name: "birthdate",
        kind: "date",
        selector: "#id_birthdate",
        source: "detected",
        value: "1995-05-15",
        inputMode: "fill"
      }
    ];
    const findMany = vi.fn(async () => [candidate]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 1 });

    expect(result[0]?.candidate.registrationMap).toMatchObject({
      additionalFields: [
        {
          name: "birthdate",
          kind: "date",
          selector: "#id_birthdate",
          source: "detected",
          value: "1995-05-15",
          inputMode: "fill"
        }
      ]
    });
  });

  it("requires an explicit retry flag before admitting prior registration failures", async () => {
    const candidate = readyCandidate(3);
    (candidate.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_selector",
      completedAt: "2026-07-28T00:00:00.000Z",
      failureDecision: {
        failureClass: "transport",
        retryable: true,
        nextAction: "technical_retry",
        submitSafety: "no_submit_observed",
        reason: "transport_timeout"
      }
    };
    const findMany = vi.fn(async () => [candidate]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    await expect(service.fetchReadyNoCaptchaCandidates({ limit: 1 })).resolves.toEqual([]);
    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      domains: [candidate.domain]
    })).resolves.toEqual([]);
    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      domains: [candidate.domain],
      retryFailed: true
    })).resolves.toHaveLength(1);
  });

  it("does not send map-refresh and provider-canary failures through blind registration retry", async () => {
    const formMissing = readyCandidate(31);
    (formMissing.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_validation",
      error: "registration_form_not_found",
      failureDecision: {
        failureClass: "form_contract",
        retryable: true,
        nextAction: "map_refresh",
        submitSafety: "no_submit_observed",
        reason: "registration_form_not_found"
      }
    };
    const providerFailure = readyCandidate(32);
    (providerFailure.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_validation",
      error: "All compatible CAPTCHA providers failed",
      failureDecision: {
        failureClass: "provider",
        retryable: true,
        nextAction: "provider_canary",
        submitSafety: "no_submit_observed",
        reason: "captcha_provider_timeout"
      }
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [formMissing, providerFailure]) }
    } as never);

    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 2,
      retryFailed: true
    })).resolves.toEqual([]);
  });

  it("routes form and provider failures through explicit automatic repair", async () => {
    const formMissing = readyCandidate(34);
    (formMissing.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_validation",
      error: "registration_form_not_found"
    };
    (formMissing.analysis as Record<string, unknown>).sprint500RegistrationMapBackfill = {
      status: "failed",
      observedAt: new Date().toISOString()
    };
    (formMissing.analysis as Record<string, unknown>).sprint500AutoDefer = {
      status: "deferred",
      reason: "no_registration_form",
      observedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };

    const providerFailure = readyCandidate(35);
    (providerFailure.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_validation",
      error: "All compatible CAPTCHA providers failed: CAPTCHA solve timed out"
    };

    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [formMissing, providerFailure]) }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({
      limit: 2,
      retryFailed: true,
      repairFailed: true,
      processWithCaptcha: true,
      captchaKinds: "turnstile,recaptcha_v2"
    });

    expect(result).toHaveLength(2);
    expect(result.map((entry) => entry.candidate.registrationRepair)).toEqual([
      {
        mode: "auto",
        action: "map_refresh",
        source: "legacy_inference"
      },
      {
        mode: "auto",
        action: "provider_canary",
        source: "legacy_inference"
      }
    ]);
    expect(result[1]?.candidate.admissionStatus).toBe("ready_with_captcha");
  });

  it("live-revalidates a stale map before retrying a technical failure", async () => {
    const candidate = readyCandidate(37);
    (candidate.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_network",
      error: "page.goto: net::ERR_TIMED_OUT"
    };
    (candidate.analysis as Record<string, unknown>).sprint500RegistrationMapBackfill = {
      status: "mapped",
      observedAt: "2025-01-01T00:00:00.000Z"
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [candidate]) }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      retryFailed: true,
      repairFailed: true
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.candidate.registrationRepair).toEqual({
      mode: "auto",
      action: "technical_retry",
      source: "legacy_inference"
    });
  });

  it("does not override hard site defers during automatic repair", async () => {
    const candidate = readyCandidate(36);
    (candidate.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_validation",
      error: "registration_form_not_found"
    };
    (candidate.analysis as Record<string, unknown>).sprint500AutoDefer = {
      status: "deferred",
      reason: "phone_required",
      observedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [candidate]) }
    } as never);

    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      retryFailed: true,
      repairFailed: true
    })).resolves.toEqual([]);
  });

  it("live-revalidates an automated visualizer defer before filling or submitting", async () => {
    const candidate = readyCandidate(38);
    (candidate.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_validation",
      error: "registration_form_not_found"
    };
    (candidate.analysis as Record<string, unknown>).sprint500AutoDefer = {
      status: "deferred",
      reason: "phone_required",
      source: "sprint500_error_visualizer",
      observedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [candidate]) }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      retryFailed: true,
      repairFailed: true
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.candidate.registrationRepair).toMatchObject({
      mode: "auto",
      action: "map_refresh"
    });
  });

  it("keeps unsupported CAPTCHA defers fail-closed during automatic repair", async () => {
    const candidate = readyCandidate(39);
    (candidate.analysis as Record<string, unknown>).sprint500Registration = {
      status: "failed_validation",
      error: "registration_form_not_found"
    };
    (candidate.analysis as Record<string, unknown>).sprint500AutoDefer = {
      status: "deferred",
      reason: "unsupported_captcha",
      source: "sprint500_error_visualizer",
      observedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [candidate]) }
    } as never);

    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      retryFailed: true,
      repairFailed: true,
      processWithCaptcha: true,
      captchaKinds: "turnstile,recaptcha_v2"
    })).resolves.toEqual([]);
  });

  it("admits hCaptcha only when the worker advertised a compatible provider route", async () => {
    const candidate = readyCandidate(33);
    candidate.analysis.capabilities.captchaDetected = true;
    (candidate.analysis as Record<string, unknown>).admissionStatus = "ready_with_captcha";
    (candidate.analysis.registrationMap as Record<string, unknown>).captcha = {
      kind: "hcaptcha",
      siteKey: "hcaptcha-key",
      responseSelector: "textarea[name='h-captcha-response']"
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [candidate]) }
    } as never);

    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      processWithCaptcha: "1",
      captchaKinds: "turnstile,recaptcha_v2"
    })).resolves.toEqual([]);
    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      processWithCaptcha: "1",
      captchaKinds: ""
    })).resolves.toEqual([]);
    await expect(service.fetchReadyNoCaptchaCandidates({
      limit: 1,
      processWithCaptcha: "1",
      captchaKinds: "hcaptcha"
    })).resolves.toHaveLength(1);
  });

  it("rejects stale and failed registration maps before resource reservation", async () => {
    const stale = readyCandidate(30);
    (stale.analysis as Record<string, unknown>).sprint500RegistrationMapBackfill = {
      status: "detected",
      observedAt: "2026-01-01T00:00:00.000Z"
    };
    const failed = readyCandidate(31);
    (failed.analysis as Record<string, unknown>).sprint500RegistrationMapBackfill = {
      status: "failed",
      observedAt: new Date().toISOString()
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [stale, failed]) }
    } as never);

    await expect(service.fetchReadyNoCaptchaCandidates({ limit: 2 })).resolves.toEqual([]);
  });

  it("passes a username-only authenticated login contract to the worker", async () => {
    const candidate = readyCandidate(32);
    (candidate.analysis.registrationMap as Record<string, unknown>).authenticatedLogin = {
      kind: "authenticated_login_observed_v1",
      version: 1,
      loginEntryUrl: "https://ready-32.example/login",
      identifierSelector: "#username",
      identifierKind: "username",
      passwordSelector: "#password",
      submitSelector: "#login"
    };
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany: vi.fn(async () => [candidate]) }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 1 });

    expect(result[0]?.candidate.registrationMap.postRegistrationLoginMap).toMatchObject({
      loginUrl: "https://ready-32.example/login",
      fields: {
        username: { selector: "#username", source: "detected" },
        password: { selector: "#password", source: "detected" }
      }
    });
    expect(
      (result[0]?.candidate.registrationMap.postRegistrationLoginMap?.fields as Record<string, unknown>)?.email
    ).toBeUndefined();
  });

  it("passes the requiresProxy routing constraint to the worker", async () => {
    const candidate = readyCandidate(4);
    (candidate.site as typeof candidate.site & { requiresProxy: boolean }).requiresProxy = true;
    const findMany = vi.fn(async () => [candidate]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 1 });

    expect(result[0]?.candidate).toMatchObject({
      domain: candidate.domain,
      requiresProxy: true
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: {
        site: {
          select: expect.objectContaining({ requiresProxy: true })
        }
      }
    }));
  });

  it("persists an authenticated checkpoint that can seed the post-registration read-only scan", () => {
    const merged = mergeSprint500RegistrationAnalysis(
      {
        registrationMap: {
          mode: "registration",
          registrationUrl: "https://registered.example/register",
          fields: {
            email: { selector: "#email", source: "detected" },
            password: { selector: "#password", source: "detected" }
          },
          submit: { selector: "button[type='submit']", source: "detected" },
          blockers: []
        }
      },
      {
        candidateStatus: "registered",
        result: {
          currentUrl: "https://registered.example/account",
          registrationUrl: "https://registered.example/register",
          successSignal: "password_reset_login_verified",
          captchaAttempts: [{
            provider: "capguru",
            type: "hcaptcha",
            status: "failed",
            classification: "timeout",
            retryable: true,
            attempts: 1,
            timeoutMs: 20_000,
            durationMs: 20_001,
            errorCode: "TIMEOUT",
            error: "provider timeout"
          }],
          accountRecovery: {
            attempted: true,
            outcome: "password_reset_login_verified",
            freshRegistrationAllowed: false,
            activationAttempted: true,
            passwordResetAttempted: true
          }
        },
        input: {
          session: {
            emailAccountId: "email-registered",
            session: { username: "registered-owner" }
          }
        },
        hardBlocker: null,
        finishedAt: new Date("2026-07-28T16:00:00.000Z")
      }
    );

    expect(merged).toMatchObject({
      sprint500Registration: {
        status: "registered",
        emailAccountId: "email-registered",
        successSignal: "password_reset_login_verified",
        accountRecovery: {
          outcome: "password_reset_login_verified"
        },
        captchaAttempts: [
          expect.objectContaining({
            provider: "capguru",
            type: "hcaptcha",
            classification: "timeout",
            retryable: true
          })
        ]
      },
      registrationProbe: {
        status: "registered",
        profileUrl: "https://registered.example/account",
        assignedUsername: "registered-owner",
        evidence: {
          url: "https://registered.example/account",
          accountRecovery: {
            outcome: "password_reset_login_verified"
          }
        }
      }
    });
    expect(buildAuthenticatedMappingProbeSchema(merged)).toMatchObject({
      mappingOnly: true,
      steps: expect.arrayContaining([
        { action: "goto", url: "https://registered.example/account" },
        expect.objectContaining({ action: "authenticateWithAssignedCredentials" })
      ])
    });
  });

  it("persists only a high-confidence same-site runtime registration map", () => {
    const merged = mergeSprint500RegistrationAnalysis(
      readyCandidate(7).analysis,
      {
        candidateStatus: "failed_selector",
        result: {
          currentUrl: "https://auth.ready-7.example/register",
          registrationUrl: "https://ready-7.example/register",
          runtimeLearning: {
            version: 1,
            observedAt: "2026-07-28T16:10:00.000Z",
            observedUrl: "https://auth.ready-7.example/register",
            confidence: "high",
            captchaDetectedKind: null,
            unresolvedRequiredControls: [],
            registrationMap: {
              version: 2,
              mode: "registration",
              registrationUrl: "https://auth.ready-7.example/register",
              fields: {
                email: { selector: "#live-email", source: "detected" },
                password: { selector: "#live-password", source: "detected" }
              },
              submit: { selector: "#live-submit", source: "detected" }
            }
          }
        },
        input: {
          candidate: { domain: "ready-7.example" },
          sessionDisposition: "release"
        },
        hardBlocker: null,
        finishedAt: new Date("2026-07-28T16:10:01.000Z")
      }
    );

    expect(merged).toMatchObject({
      registrationMap: {
        registrationUrl: "https://auth.ready-7.example/register",
        fields: {
          email: { selector: "#live-email" },
          password: { selector: "#live-password" }
        },
        submit: { selector: "#live-submit" }
      },
      sprint500RegistrationLearning: {
        confidence: "high",
        applied: true
      },
      sprint500Registration: {
        submitAttempted: false,
        sessionDisposition: "release"
      }
    });
  });

  it("records automatic repair execution so repeated failures stay observable", () => {
    const merged = mergeSprint500RegistrationAnalysis(
      {
        sprint500Registration: {
          status: "failed_selector",
          repairAttemptCount: 2
        }
      },
      {
        candidateStatus: "failed_selector",
        result: {
          error: "registration_email_not_found",
          submitAttempted: false
        },
        input: {
          candidate: {
            domain: "repair.example",
            metadata: {
              repairPlan: {
                failureClass: "form_contract",
                retryable: true,
                nextAction: "map_refresh",
                submitSafety: "no_submit_observed",
                reason: "registration_email_not_found",
                source: "legacy_inference"
              }
            }
          },
          sessionDisposition: "release"
        },
        hardBlocker: null,
        finishedAt: new Date("2026-07-28T16:12:00.000Z")
      }
    );

    expect(merged).toMatchObject({
      sprint500Registration: {
        repairAttemptCount: 3,
        repairExecution: {
          action: "map_refresh",
          source: "legacy_inference",
          startedFromFailureClass: "form_contract",
          completedAt: "2026-07-28T16:12:00.000Z",
          outcome: "failed"
        }
      }
    });
  });

  it("does not apply a runtime map learned on an unrelated host", () => {
    const original = readyCandidate(8).analysis;
    const merged = mergeSprint500RegistrationAnalysis(
      original,
      {
        candidateStatus: "failed_selector",
        result: {
          runtimeLearning: {
            version: 1,
            observedUrl: "https://accounts.attacker.example/register",
            confidence: "high",
            registrationMap: {
              mode: "registration",
              registrationUrl: "https://accounts.attacker.example/register",
              fields: {
                email: { selector: "#email", source: "detected" },
                password: { selector: "#password", source: "detected" }
              },
              submit: { selector: "#submit", source: "detected" }
            }
          }
        },
        input: {
          candidate: { domain: "ready-8.example" },
          sessionDisposition: "release"
        },
        hardBlocker: null,
        finishedAt: new Date("2026-07-28T16:11:00.000Z")
      }
    );

    const mergedRecord = merged as Record<string, unknown>;
    expect(mergedRecord.registrationMap).toEqual(original.registrationMap);
    expect(mergedRecord.sprint500RegistrationLearning).toMatchObject({ applied: false });
  });

  it("does not return mutation candidates without explicit permission source", async () => {
    const candidate = readyCandidate(3);
    candidate.site.permissionSource = null;
    const findMany = vi.fn(async () => [candidate]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 1 });

    expect(result).toEqual([]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        site: {
          is: expect.objectContaining({
            automationAllowed: true,
            permissionEvidence: expect.objectContaining({ some: expect.any(Object) })
          })
        }
      })
    }));
  });

  it("does not return candidates explicitly deferred by the Error Visualizer fallback gate", async () => {
    const candidate = readyCandidate(4);
    (candidate.analysis as Record<string, unknown>).sprint500AutoDefer = {
      status: "deferred",
      reason: "registration_url_404_path_join",
      source: "sprint500_error_visualizer",
      observedAt: new Date().toISOString()
    };
    const findMany = vi.fn(async () => [candidate]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchReadyNoCaptchaCandidates({ limit: 1, processWithCaptcha: "1" });

    expect(result).toEqual([]);
  });

  it("falls back to the candidate URL when an older scan stored a browser error URL", async () => {
    const candidate = {
      ...nonReadyCandidate(5),
      domain: "stale-browser-error.example",
      url: "https://stale-browser-error.example/",
      updatedAt: new Date("2026-07-28T00:00:00.000Z"),
      analysis: {
        capabilities: {},
        registrationMap: {
          mode: "registration",
          registrationUrl: "chrome-error://chromewebdata/",
          fields: {}
        }
      }
    };
    const findMany = vi.fn(async () => [candidate]);
    const service = new Sprint500RegistrationService({
      siteIntakeCandidate: { findMany }
    } as never);

    const result = await service.fetchRegistrationMapBackfillCandidates({
      limit: 1,
      domains: [candidate.domain],
      forceSelected: "1"
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      domain: candidate.domain,
      registrationUrl: candidate.url
    });
  });

  it("clears an older automatic defer when the deep scanner finds an executable registration form", () => {
    const merged = mergeSprint500RegistrationMapBackfillAnalysis(
      {
        sprint500AutoDefer: {
          status: "deferred",
          reason: "registration_url_404_path_join"
        }
      },
      {
        status: "detected",
        finishedAt: new Date("2026-07-28T00:00:00.000Z"),
        result: {
          status: "detected",
          admissionStatus: "ready_no_captcha",
          registrationMap: {
            version: 1,
            mode: "registration",
            registrationUrl: "https://ready.example/register",
            fields: {
              email: { selector: "#email", source: "detected" },
              password: { selector: "#password", source: "detected" }
            },
            requiredCheckboxes: [],
            submit: { selector: "button[type='submit']", source: "detected" },
            blockers: []
          }
        }
      }
    );

    expect(merged).toMatchObject({
      sprint500AutoDefer: null,
      admissionStatus: "ready_no_captcha",
      capabilities: { registrationFormDetected: true },
      sprint500RegistrationMapBackfill: { status: "detected" }
    });
  });

  it("persists exact unsupported required field diagnostics for bulk analysis", () => {
    const merged = mergeSprint500RegistrationMapBackfillAnalysis(
      {},
      {
        status: "deferred",
        finishedAt: new Date("2026-07-28T00:00:00.000Z"),
        result: {
          status: "deferred",
          reason: "unsupported_required_control",
          scanNetwork: {
            path: "direct",
            directAttemptedRoutes: 3,
            proxyAttemptedRoutes: 0
          },
          observation: {
            formCount: 1,
            unsupportedRequiredClipAount: 1,
            unsupportedRequiredControls: [
              {
                tag: "select",
                type: null,
                name: "country",
                id: "country",
                label: "Country",
                selector: "form#register select#country"
              }
            ],
            captcha: { kind: "none" }
          }
        }
      }
    );

    expect(merged).toMatchObject({
      sprint500RegistrationMapBackfill: {
        version: 5,
        status: "deferred",
        network: {
          path: "direct",
          directAttemptedRoutes: 3,
          proxyAttemptedRoutes: 0
        },
        diagnostics: {
          formCount: 1,
          unsupportedRequiredClipAount: 1,
          unsupportedRequiredControls: [
            {
              tag: "select",
              name: "country",
              label: "Country"
            }
          ]
        }
      }
    });
  });

  it("keeps scoped read-only blocker provenance separate from Error Visualizer defers", () => {
    const merged = mergeSprint500RegistrationMapBackfillAnalysis(
      {},
      {
        status: "deferred",
        finishedAt: new Date("2026-07-28T00:00:00.000Z"),
        result: {
          status: "deferred",
          reason: "paywall",
          observation: {
            blockerEvidence: {
              type: "paywall",
              phrase: "paid membership required",
              scope: "form"
            }
          }
        }
      }
    );

    expect(merged).toMatchObject({
      sprint500AutoDefer: {
        version: 2,
        status: "deferred",
        reason: "paywall",
        scope: "form",
        source: "sprint500_bulk_readonly_mapper",
        observedAt: "2026-07-28T00:00:00.000Z",
        expiresAt: "2026-08-04T00:00:00.000Z"
      }
    });
  });

  it("classifies Error Visualizer hard blockers for automatic Sprint500 defer", () => {
    expect(classifySprint500HardRegistrationBlocker({
      errorArtifact: {
        formErrorMessages: ["Your IP has been listed by Stop Spammers. Contact the allowlist administrator."]
      }
    })).toMatchObject({
      type: "blocked_by_spam_filter",
      reason: "blocked_by_spam_filter"
    });
    expect(classifySprint500HardRegistrationBlocker({
      errorArtifact: { visibleTextExcerpt: "Checking your browser before accessing the site" }
    })).toMatchObject({
      type: "bot_wall",
      reason: "bot_wall"
    });
    expect(classifySprint500HardRegistrationBlocker({
      blockerEvidence: {
        type: "phone_required",
        phrase: "phone number required",
        scope: "form"
      }
    })).toMatchObject({
      type: "phone_required",
      reason: "phone_required",
      scope: "form"
    });
    expect(classifySprint500HardRegistrationBlocker({
      errorArtifact: {
        visibleTextExcerpt: "New registrations are currently not being accepted."
      }
    })).toMatchObject({
      type: "registration_closed",
      reason: "registration_closed"
    });
    expect(classifySprint500HardRegistrationBlocker({
      errorArtifact: {
        formErrorMessages: ["Select the matching random images to continue"]
      }
    })).toMatchObject({
      type: "unsupported_captcha",
      reason: "unsupported_captcha"
    });
    expect(classifySprint500HardRegistrationBlocker({
      error: "All compatible CAPTCHA providers failed for hcaptcha: ERROR_CAPTCHA_UNSOLVABLE"
    })).toBeNull();
    expect(classifySprint500HardRegistrationBlocker({
      error: "No compatible CAPTCHA provider is configured for hcaptcha"
    })).toBeNull();
    expect(classifySprint500HardRegistrationBlocker({
      error: "Cloudflare task failed at CAPTCHA provider"
    })).toBeNull();
    expect(classifySprint500HardRegistrationBlocker({
      errorArtifact: {
        visibleTextExcerpt: "Upgrade e-Sword to continue using the newest Bible modules."
      }
    })).toBeNull();
    expect(classifySprint500HardRegistrationBlocker({
      errorArtifact: {
        visibleTextExcerpt: "Continue with Google",
        formErrorMessages: []
      }
    })).toBeNull();
    expect(classifySprint500HardRegistrationBlocker({
      blockerEvidence: {
        type: "oauth_only",
        phrase: "only OAuth controls are available",
        scope: "form"
      }
    })).toMatchObject({
      type: "oauth_only",
      reason: "oauth_only",
      scope: "form"
    });
  });

  it("expires automatic defers and does not treat legacy unscoped records as permanent", () => {
    const now = Date.parse("2026-07-30T00:00:00.000Z");
    expect(isActiveSprint500AutoDefer({
      sprint500AutoDefer: {
        status: "deferred",
        observedAt: "2026-07-29T00:00:00.000Z",
        expiresAt: "2026-08-05T00:00:00.000Z"
      }
    }, now)).toBe(true);
    expect(isActiveSprint500AutoDefer({
      sprint500AutoDefer: {
        status: "deferred",
        observedAt: "2026-07-01T00:00:00.000Z"
      }
    }, now)).toBe(false);
    expect(isActiveSprint500AutoDefer({
      sprint500AutoDefer: {
        status: "deferred",
        source: "sprint500_error_visualizer"
      }
    }, now)).toBe(false);
  });
});

function sprint500ProjectModel(status: ProjectStatus = ProjectStatus.running) {
  return {
    findUnique: vi.fn(async ({ where }: { where: { number?: string; id?: string } }) => where.number
      ? { id: "project-sprint500" }
      : {
          id: "project-sprint500",
          targetUrl: "https://example.test/brand/",
          status
        }),
    create: vi.fn()
  };
}

function nonReadyCandidate(index: number) {
  return {
    id: `non-ready-${index}`,
    siteId: `site-non-ready-${index}`,
    domain: `non-ready-${index}.example`,
    url: `https://non-ready-${index}.example/`,
    status: "added",
    testStatus: "not_started",
    analysis: { capabilities: {} },
    site: {
      id: `site-non-ready-${index}`,
      domain: `non-ready-${index}.example`,
      url: `https://non-ready-${index}.example/`,
      automationAllowed: true,
      permissionSource: "public-registration-reviewed: test-registry" as string | null,
      status: "candidate"
    }
  };
}

function readyCandidate(index: number) {
  return {
    id: `ready-${index}`,
    siteId: `site-ready-${index}`,
    domain: `ready-${index}.example`,
    url: `https://ready-${index}.example/`,
    status: "added",
    testStatus: "not_started",
    analysis: {
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: false,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: {
        mode: "registration",
        registrationUrl: `https://ready-${index}.example/register`,
        fields: {
          email: { selector: "#email", source: "detected" },
          password: { selector: "#password", source: "detected" }
        },
        submit: { selector: "button[type='submit']", source: "detected" },
        blockers: [{ type: "missing_description" }, { type: "missing_link" }]
      }
    },
    site: {
      id: `site-ready-${index}`,
      domain: `ready-${index}.example`,
      url: `https://ready-${index}.example/`,
      automationAllowed: true,
      permissionSource: "public-registration-reviewed: test-registry" as string | null,
      status: "candidate"
    }
  };
}
