import { describe, expect, it, vi } from "vitest";
import {
  createScenarioSmokeJob,
  EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE
} from "./scenario-smoke-job";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import {
  EMAIL_RUNTIME_PROVIDER_UNSUPPORTED,
  EMAIL_RUNTIME_SECRET_UNAVAILABLE
} from "../emails/email-runtime-eligibility";

describe("scenario smoke job resources", () => {
  it("keeps the DB selector aligned with supported Rambler subdomain providers", () => {
    expect(EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE.OR).toContainEqual({
      provider: { endsWith: ".rambler.ru", mode: "insensitive" }
    });
  });

  it.each([null, "", "   ", "MVP4 candidate intake upload; active status still requires passed tests and operator confirmation."])(
    "rejects registration or publication jobs without explicit permission evidence: %s",
    async (permissionSource) => {
      const tx = {
        resourceLease: {
          updateMany: vi.fn(async () => ({ count: 0 }))
        }
      };

      await expect(createScenarioSmokeJob(
        tx as never,
        scenario({ permissionSource }),
        { targetUrl: "https://example.com/", timeoutSeconds: 180 }
      )).rejects.toThrow("Site permissionSource must record owned, synthetic, site-owner-approved, written-permission, terms-permit-automation, or public-registration-reviewed evidence before registration or publication");
      expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
    }
  );

  it("does not let an authenticated-mapping label exempt a write-capable schema", async () => {
    const tx = { resourceLease: { updateMany: vi.fn(async () => ({ count: 0 })) } };
    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({
        permissionSource: null,
        schema: {
          kind: "playwright_steps",
          steps: [
            { action: "fill", selector: "#website", value: "{{targetUrl}}" },
            { action: "saveCurrentUrl", saveAs: "placedUrl" }
          ]
        }
      }),
      {
        targetUrl: "https://registration-probe.invalid/",
        timeoutSeconds: 120,
        maxAttempts: 1,
        authenticatedMappingCandidateId: "candidate-1",
        updateScenarioSmoke: false
      }
    )).rejects.toThrow("authenticated_mapping_schema_binding_invalid");
    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
  });

  it("requires structured active evidence for every external-mutation smoke", async () => {
    const tx = {
      sitePermissionEvidence: { findFirst: vi.fn(async () => null) },
      resourceLease: resourceLeaseMock()
    };

    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({ permissionSource: "owned: marker alone is insufficient" }),
      { targetUrl: "https://example.com/", timeoutSeconds: 180 }
    )).rejects.toThrow("site_permission_evidence_missing");
    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
  });

  it("does not exempt mixed authenticated-mapping and registration tokens", async () => {
    const tx = { resourceLease: { updateMany: vi.fn(async () => ({ count: 0 })) } };
    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({ permissionSource: null, schema: safeMappingSchema() }),
      {
        targetUrl: "https://registration-probe.invalid/",
        timeoutSeconds: 120,
        maxAttempts: 1,
        authenticatedMappingCandidateId: "candidate-1",
        registrationProbeCandidateId: "candidate-1",
        updateScenarioSmoke: false
      }
    )).rejects.toThrow("mapping_only_job_binding_invalid");
    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
  });

  it("does not queue smoke jobs for leased sites", async () => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: {
        updateMany: vi.fn(async () => ({ count: 0 })),
        findFirst: vi.fn(async () => ({ id: "lease-1" }))
      }
    };

    await expect(createScenarioSmokeJob(tx as never, scenario({}), { targetUrl: "https://example.com/", timeoutSeconds: 180 })).rejects.toThrow(
      "Site is currently leased by another job"
    );
  });

  it("requires email accounts to have runtime secrets", async () => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      emailAccount: {
        findFirst: vi.fn(async () => null)
      }
    };

    await expect(createScenarioSmokeJob(tx as never, scenario({ requiresEmail: true }), { targetUrl: "https://example.com/", timeoutSeconds: 180 })).rejects.toThrow(
      "No available email account for smoke test"
    );

    expect(tx.emailAccount.findFirst).toHaveBeenCalledWith({
      where: {
        status: "available",
        secretRef: { not: null },
        ...EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE,
        id: { notIn: [] }
      },
      orderBy: [{ updatedAt: "asc" }]
    });
  });

  it("does not select an email provider without implemented IMAP support", async () => {
    const findFirst = vi.fn(async (_input: unknown) => null);
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      emailAccount: { findFirst }
    };

    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({ requiresEmail: true }),
      { targetUrl: "https://example.com/", timeoutSeconds: 180 },
      { readEmailSecret: vi.fn(async () => ({ password: "must-not-be-read" })) }
    )).rejects.toThrow("No available email account for smoke test");

    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        ...EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE
      })
    }));
    expect(JSON.stringify(findFirst.mock.calls[0]?.[0])).not.toContain("unsupported.example");
  });

  it("admits a supported email-domain fallback when provider is null", async () => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      emailAccount: {
        findFirst: vi.fn(async () => ({
          id: "email-domain-fallback",
          email: "operator@outlook.com",
          provider: null,
          secretRef: "email-secret"
        })),
        update: vi.fn(async () => ({}))
      },
      project: {
        create: vi.fn(async () => ({ id: "project-1", targetLinks: [{ id: "target-1" }] }))
      },
      job: {
        create: vi.fn(async () => ({ id: "job-1" }))
      },
      siteScenario: {
        update: vi.fn(async () => ({}))
      }
    };

    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({ requiresEmail: true }),
      { targetUrl: "https://example.com/", timeoutSeconds: 180 },
      { readEmailSecret: vi.fn(async () => ({ password: "mailbox-password" })) }
    )).resolves.toMatchObject({ job: { id: "job-1" } });

    expect(tx.emailAccount.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining(EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE)
    }));
    expect(tx.resourceLease.createMany).toHaveBeenCalled();
    expect(tx.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "email-domain-fallback" },
      data: { status: "reserved", projectId: "project-1" }
    });
  });

  it("defensively rejects an unsupported selected provider without any admission mutation", async () => {
    const readEmailSecret = vi.fn(async () => ({ password: "must-not-be-read" }));
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      emailAccount: {
        findFirst: vi.fn(async () => ({
          id: "email-unsupported",
          email: "operator@unsupported.example",
          provider: "unsupported.example",
          secretRef: "email-secret"
        })),
        update: vi.fn()
      },
      project: { create: vi.fn() },
      job: { create: vi.fn() }
    };

    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({ requiresEmail: true }),
      { targetUrl: "https://example.com/", timeoutSeconds: 180 },
      { readEmailSecret }
    )).rejects.toThrow(EMAIL_RUNTIME_PROVIDER_UNSUPPORTED);

    expect(readEmailSecret).not.toHaveBeenCalled();
    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
    expect(tx.resourceLease.createMany).not.toHaveBeenCalled();
    expect(tx.emailAccount.update).not.toHaveBeenCalled();
    expect(tx.project.create).not.toHaveBeenCalled();
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it.each([
    ["dangling", null],
    ["missing password", {}],
    ["empty password", { password: "" }],
    ["blank password", { password: "   " }]
  ])("rejects a supported mailbox with %s secret material before creating a project", async (_label, material) => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      emailAccount: {
        findFirst: vi.fn(async () => ({
          id: "email-1",
          provider: "rambler.ru",
          secretRef: "email-secret"
        })),
        update: vi.fn()
      },
      project: { create: vi.fn() },
      job: { create: vi.fn() }
    };

    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({ requiresEmail: true }),
      { targetUrl: "https://example.com/", timeoutSeconds: 180 },
      { readEmailSecret: vi.fn(async () => material) }
    )).rejects.toThrow(EMAIL_RUNTIME_SECRET_UNAVAILABLE);

    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
    expect(tx.resourceLease.createMany).not.toHaveBeenCalled();
    expect(tx.emailAccount.update).not.toHaveBeenCalled();
    expect(tx.project.create).not.toHaveBeenCalled();
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it("selects proxies only through an active placement-enabled pool", async () => {
    const findFirst = vi.fn(async () => null);
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      proxyEndpoint: { findFirst }
    };

    await expect(createScenarioSmokeJob(
      tx as never,
      scenario({ requiresProxy: true }),
      { targetUrl: "https://example.com/", timeoutSeconds: 180 }
    )).rejects.toThrow("No placement-enabled proxy endpoint in an active placement-enabled pool");

    expect(findFirst).toHaveBeenCalledWith({
      where: { ...PLACEMENT_PROXY_AVAILABILITY_WHERE, id: { notIn: [] } },
      orderBy: [{ errorCount: "asc" }, { updatedAt: "asc" }]
    });
  });

  it("uses a plain URL target link for sites that do not support anchors", async () => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      project: {
        create: vi.fn(async () => ({ id: "project-1", targetLinks: [{ id: "target-1" }] }))
      },
      job: {
        create: vi.fn(async () => ({ id: "job-1" }))
      },
      siteScenario: {
        update: vi.fn(async () => ({}))
      }
    };

    await createScenarioSmokeJob(tx as never, scenario({ supportsAnchor: false }), {
      targetUrl: "https://example.com/",
      anchor: "VeriFlow smoke",
      timeoutSeconds: 180
    });

    expect(tx.project.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          targetLinks: {
            create: expect.objectContaining({
              url: "https://example.com/",
              anchor: undefined,
              linkFormat: "plain_url"
            })
          }
        })
      })
    );
    expect(tx.job.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ sitePermissionEvidenceId: "evidence-1" })
    }));
  });

  it("reuses only the explicitly selected registered mailbox for authenticated mapping", async () => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      emailAccount: {
        findFirst: vi.fn(async () => ({ id: "email-registered", secretRef: "email-secret", provider: "outlook.com" })),
        update: vi.fn(async () => ({}))
      },
      project: {
        create: vi.fn(async () => ({ id: "project-1", targetLinks: [{ id: "target-1" }] }))
      },
      job: {
        create: vi.fn(async () => ({ id: "job-1" }))
      },
      siteScenario: {
        update: vi.fn(async () => ({}))
      }
    };

    await createScenarioSmokeJob(tx as never, scenario({ permissionSource: null, schema: safeMappingSchema() }), {
      targetUrl: "https://registration-probe.invalid/",
      timeoutSeconds: 120,
      maxAttempts: 1,
      authenticatedMappingCandidateId: "candidate-registered",
      reuseEmailAccountId: "email-registered",
      updateScenarioSmoke: false
    }, { readEmailSecret: vi.fn(async () => ({ password: "mailbox-password" })) });

    expect(tx.emailAccount.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: ["available", "used"] },
        secretRef: { not: null },
        ...EMAIL_RUNTIME_ACCOUNT_PROVIDER_WHERE,
        AND: [{ id: "email-registered" }, { id: { notIn: [] } }]
      }
    });
    expect(tx.emailAccount.update).toHaveBeenCalledWith({
      where: { id: "email-registered" },
      data: { status: "reserved", projectId: "project-1" }
    });
  });

  it("marks an authenticated placement as a normal smoke with a reusable registered mailbox", async () => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      emailAccount: {
        findFirst: vi.fn(async () => ({ id: "email-registered", secretRef: "email-secret", provider: "live.com" })),
        update: vi.fn(async () => ({}))
      },
      project: {
        create: vi.fn(async () => ({ id: "project-1", targetLinks: [{ id: "target-1" }] }))
      },
      job: {
        create: vi.fn(async () => ({ id: "job-1" }))
      },
      siteScenario: {
        update: vi.fn(async () => ({}))
      }
    };

    await createScenarioSmokeJob(tx as never, scenario({ supportsAnchor: false }), {
      targetUrl: "https://target.example/",
      description: "Approved canary",
      timeoutSeconds: 180,
      siteIntakeCandidateId: "candidate-registered",
      authenticatedPlacementCandidateId: "candidate-registered",
      reuseEmailAccountId: "email-registered"
    }, { readEmailSecret: vi.fn(async () => ({ password: "mailbox-password" })) });

    expect(tx.job.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        selectionReason: expect.stringContaining("authenticated_placement:candidate-registered")
      })
    }));
    expect(tx.siteScenario.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ lastSmokeStatus: "queued" })
    }));
  });

  it("can create site-check jobs without changing scenario smoke state", async () => {
    const tx = {
      sitePermissionEvidence: permissionEvidenceMock(),
      resourceLease: resourceLeaseMock(),
      project: {
        create: vi.fn(async () => ({ id: "project-1", targetLinks: [{ id: "target-1" }] }))
      },
      job: {
        create: vi.fn(async () => ({ id: "job-1" }))
      },
      siteScenario: {
        update: vi.fn(async () => ({}))
      }
    };

    await createScenarioSmokeJob(tx as never, scenario({}), {
      targetUrl: "https://example.com/",
      timeoutSeconds: 180,
      updateScenarioSmoke: false
    });

    expect(tx.siteScenario.update).not.toHaveBeenCalled();
  });
});

function scenario(site: { requiresEmail?: boolean; requiresProxy?: boolean; supportsAnchor?: boolean; permissionSource?: string | null; schema?: unknown }) {
  return {
    id: "scenario-1",
    siteId: "site-1",
    version: 1,
    status: "candidate",
    schema: site.schema ?? {},
    notes: null,
    lastSmokeStatus: null,
    lastSmokeJobId: null,
    lastSmokeAt: null,
    lastSmokeMessage: null,
    createdAt: new Date("2026-06-22T12:00:00.000Z"),
    updatedAt: new Date("2026-06-22T12:00:00.000Z"),
    site: {
      id: "site-1",
      url: "https://site.example/",
      domain: "site.example",
      status: "manual_review",
      notes: null,
      supportsAnchor: site.supportsAnchor ?? true,
      supportsDescription: true,
      requiresEmail: site.requiresEmail ?? false,
      requiresCaptcha: false,
      requiresProxy: site.requiresProxy ?? false,
      automationAllowed: true,
      permissionSource: site.permissionSource === undefined ? "owned: test" : site.permissionSource,
      executorType: "playwright",
      priority: 0,
      errorStreak: 0,
      disabledUntil: null,
      lastCheckedAt: null,
      createdAt: new Date("2026-06-22T12:00:00.000Z"),
      updatedAt: new Date("2026-06-22T12:00:00.000Z")
    }
  } as never;
}

function safeMappingSchema() {
  return {
    kind: "playwright_steps",
    mappingOnly: true,
    steps: [
      { action: "goto", url: "https://site.example/account" },
      { action: "authenticateWithAssignedCredentials" },
      { action: "capturePostRegistrationEvidence" }
    ]
  };
}

function resourceLeaseMock() {
  return {
    updateMany: vi.fn(async () => ({ count: 0 })),
    findFirst: vi.fn(async () => null),
    findMany: vi.fn(async () => []),
    createMany: vi.fn(async () => ({ count: 1 }))
  };
}

function permissionEvidenceMock() {
  return {
    findFirst: vi.fn(async () => ({
      id: "evidence-1",
      siteId: "site-1",
      scope: ["content:publish", "automation:execute"],
      revokedAt: null,
      validUntil: null
    }))
  };
}
