import { describe, expect, it, vi } from "vitest";

const { phpbbObserver, nodebbObserver } = vi.hoisted(() => ({
  phpbbObserver: {
    observe: vi.fn(),
    close: vi.fn()
  },
  nodebbObserver: {
    observe: vi.fn(),
    close: vi.fn()
  }
}));

vi.mock("./browser-phpbb-xenforo-registration-contract-observer", () => ({
  createBrowserPhpbbXenforoContractObserver: vi.fn(async () => phpbbObserver)
}));

vi.mock("./browser-nodebb-registration-contract-observer", () => ({
  createBrowserNodebbContractObserver: vi.fn(async () => nodebbObserver)
}));

import {
  auditDiscoveryRunRegistrationContracts,
  buildDiscoveryRunRegistrationContractObservations,
  auditHistoricalAddedRegistrationContracts,
  buildHistoricalAddedRegistrationContractObservations,
  parseHistoricalAddedRegistrationContractCandidateIds,
  planHistoricalAddedRegistrationContractAudit,
  routeHistoricalAddedRegistrationContractCandidate,
  planDiscoveryRunRegistrationContractAudit,
  routeDiscoveryRunRegistrationContractCandidate,
  type DiscoveryRunRegistrationContractAuditPrisma,
  type HistoricalAddedRegistrationContractAuditPrisma,
  type RegistrationContractAuditTargetOutcome
} from "./discovery-run-registration-contract-audit";

const NOW = new Date("2026-07-18T12:00:00.000Z");

function linked(engine: string | null, analysis: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    discoveryCandidateId: "discovery-001",
    discoveryEngine: engine,
    intakeCandidate: {
      id: "intake-001",
      domain: "forum.example",
      url: "https://forum.example/",
      status: "added",
      analysis,
      updatedAt: NOW,
      ...overrides
    }
  };
}

function strictResolvedGenericRoute(overrides: Record<string, unknown> = {}) {
  return {
    registrationMap: { mode: "registration", registrationUrl: "https://forum.example/register", fields: {} },
    capabilities: { captchaDetected: false, botChallengeDetected: false },
    discoveryRegistrationRouteResolution: {
      version: 1,
      kind: "browser_intake_same_host_registration_routes_v1",
      candidateUrl: "https://forum.example/",
      entryUrl: "https://forum.example/",
      registrationUrl: "https://forum.example/register",
      observedAt: NOW.toISOString(),
      analyzer: "browser_site_intake",
      source: "html_fetch",
      evidence: [{ url: "https://forum.example/register", evidence: "rendered Register CTA" }]
    },
    ...overrides
  };
}

describe("discovery-run registration contract audit routing", () => {
  it("uses the linked DiscoveryCandidate engine before other inference", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked("phpBB", {
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
    }));
    expect(result.reason).toBeNull();
    expect(result.target).toMatchObject({ family: "phpbb_xenforo", routeSource: "discovery_engine", preparation: { family: "phpbb3" } });
    // The injected routing evidence is not persisted merely by preparing.
    expect(result.target?.preparation.analysis).not.toHaveProperty("discoveryEngine");
  });

  it("routes a Drupal discovery identity only to the exact /user/register observer", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked("Drupal", {
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/en/user/register" }
    }));
    expect(result.reason).toBeNull();
    expect(result.target).toMatchObject({
      family: "drupal",
      routeSource: "discovery_engine",
      preparation: { registrationUrl: "https://forum.example/en/user/register" }
    });
  });

  it("routes an Elgg discovery identity only to its strict /register observer", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked("Elgg", {
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/network/register" }
    }, { url: "https://forum.example/network/discussion/10" }));
    expect(result.reason).toBeNull();
    expect(result.target).toMatchObject({
      family: "elgg",
      routeSource: "discovery_engine",
      preparation: { registrationUrl: "https://forum.example/network/register" }
    });
  });

  it("uses only exact, safe URL signatures when an engine is absent", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked(null, {
      registrationMap: {
        mode: "registration",
        registrationUrl: "https://forum.example/member.php?mod=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected" },
          password: { selector: "input[name='password']", source: "detected" },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
          username: { selector: "input[name='username']", source: "detected" }
        },
        discoveredEntryLinks: [{ url: "https://forum.example/home.php?mod=space&uid=42" }]
      }
    }));
    expect(result.reason).toBeNull();
    expect(result.target).toMatchObject({ family: "mybb_discuz", routeSource: "safe_url_fallback", preparation: { family: "discuz" } });
  });

  it("uses the Drupal adapter for its sole safe URL signature when an engine is absent", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked(null, {
      discoveryEngine: "drupal",
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/user/register" }
    }));
    expect(result.target).toMatchObject({ family: "drupal", routeSource: "safe_url_fallback" });
  });

  it("does not guess an engine from a broad signup path", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked(null, {
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/signup", fields: {} },
      capabilities: { captchaDetected: false, botChallengeDetected: false }
    }));
    // A residual generic target is allowed, but no named platform adapter is
    // selected until an exact anonymous observation proves it.
    expect(result.target).toMatchObject({ family: "generic", routeSource: "safe_url_fallback" });
  });

  it("does not reinterpret unsupported engine labels as generic", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked("vBulletin", {
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/register" }
    }));
    expect(result).toEqual({ target: null, reason: "unsupported_engine" });
  });

  it("uses generic exact observation for an unsupported engine only after a matching strict route resolution", () => {
    const result = routeDiscoveryRunRegistrationContractCandidate(linked("vBulletin", strictResolvedGenericRoute()));
    expect(result.reason).toBeNull();
    expect(result.target).toMatchObject({
      family: "generic",
      routeSource: "resolved_route_fallback",
      preparation: { registrationUrl: "https://forum.example/register" }
    });
    // The unsupported label remains discovery metadata; it is not injected as
    // generic-adapter evidence merely to force preparation.
    expect(result.target?.preparation.analysis).not.toHaveProperty("discoveryEngine");
  });

  it("keeps an unsupported engine blocked when resolved-route evidence is malformed or no longer matches the map", () => {
    const staleMap = strictResolvedGenericRoute({
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/join" }
    });
    const malformedSource = strictResolvedGenericRoute({
      discoveryRegistrationRouteResolution: {
        ...strictResolvedGenericRoute().discoveryRegistrationRouteResolution,
        source: "search_result"
      }
    });
    expect(routeDiscoveryRunRegistrationContractCandidate(linked("vBulletin", staleMap))).toEqual({ target: null, reason: "unsupported_engine" });
    expect(routeDiscoveryRunRegistrationContractCandidate(linked("vBulletin", malformedSource))).toEqual({ target: null, reason: "unsupported_engine" });
  });

  it("plans only linked added candidate preparations and exposes aggregate reasons", () => {
    const phpbb = linked("phpbb", { registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" } });
    const notAdded = linked("phpbb", { registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" } }, { id: "intake-002", status: "testing" });
    const unsupported = linked("vBulletin", { registrationMap: { mode: "registration", registrationUrl: "https://forum.example/register" } }, { id: "intake-003" });
    const plan = planDiscoveryRunRegistrationContractAudit([phpbb, notAdded, unsupported], { maxCandidates: 1 });
    expect(plan.targets).toHaveLength(1);
    expect(plan.routed).toEqual({ phpbb_xenforo: 1 });
    expect(plan.skipped).toMatchObject({ not_added: 1, unsupported_engine: 1 });
  });
});

describe("historical added registration contract audit", () => {
  it("parses only a bounded explicit candidate selector", () => {
    expect(parseHistoricalAddedRegistrationContractCandidateIds(" intake-001, intake-002 ")).toEqual(["intake-001", "intake-002"]);
    expect(parseHistoricalAddedRegistrationContractCandidateIds("  ")).toBeUndefined();
    expect(() => parseHistoricalAddedRegistrationContractCandidateIds("intake-001,intake-001")).toThrow("unique");
    expect(() => parseHistoricalAddedRegistrationContractCandidateIds("*")).toThrow("invalid");
    expect(() => parseHistoricalAddedRegistrationContractCandidateIds(Array.from({ length: 11 }, (_, index) => `intake-${index}`).join(","))).toThrow("1..10");
  });

  it("uses only the freshest linked discovery engine before safe URL routing", () => {
    const result = routeHistoricalAddedRegistrationContractCandidate({
      ...linked(null, {
        registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
      }).intakeCandidate,
      discoveryCandidates: [
        { id: "discovery-old", engine: "wordpress", updatedAt: new Date("2026-07-17T12:00:00.000Z") },
        { id: "discovery-new", engine: "phpbb", updatedAt: NOW }
      ]
    });
    expect(result.target).toMatchObject({
      discoveryCandidateId: "discovery-new",
      family: "phpbb_xenforo",
      routeSource: "discovery_engine",
      preparation: { family: "phpbb3" }
    });
  });

  it("uses safe URL routing when historical rows have no linked engine", () => {
    const candidate = {
      ...linked(null, {
        registrationMap: { mode: "registration", registrationUrl: "https://forum.example/member.php?action=register" }
      }).intakeCandidate,
      discoveryCandidates: []
    };
    const plan = planHistoricalAddedRegistrationContractAudit([candidate], { maxCandidates: 1 });
    expect(plan.targets).toMatchObject([{ discoveryCandidateId: null, family: "mybb_discuz", routeSource: "safe_url_fallback" }]);
  });

  it("dry-runs one cursor page without observers or analysis writes", async () => {
    const findMany = vi.fn().mockResolvedValue([{
      ...linked(null, {
        registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
      }).intakeCandidate,
      discoveryCandidates: []
    }]);
    const createMany = vi.fn();
    const prisma = { siteIntakeCandidate: { findMany }, siteObservation: { createMany } } as unknown as HistoricalAddedRegistrationContractAuditPrisma;
    const result = await auditHistoricalAddedRegistrationContracts(prisma, {
      execute: false,
      cursor: "intake-000",
      batchSize: 100,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0,
      runId: "historical-audit-test-run"
    });
    expect(result).toMatchObject({
      mode: "dry_run",
      cursor: { current: "intake-000", next: "intake-001", complete: true },
      pool: { addedLoaded: 1, planned: 1 },
      safety: { execute: false, analysisWrites: false, formSubmissions: 0 }
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "added", id: { gt: "intake-000" } },
      take: 101
    }));
    expect(createMany).not.toHaveBeenCalled();
  });

  it("refuses execute mode without an explicit candidate selector before querying", async () => {
    const findMany = vi.fn();
    const prisma = {
      siteIntakeCandidate: { findMany, updateMany: vi.fn() },
      siteObservation: { createMany: vi.fn() }
    } as unknown as HistoricalAddedRegistrationContractAuditPrisma;
    await expect(auditHistoricalAddedRegistrationContracts(prisma, {
      execute: true,
      batchSize: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0,
      runId: "historical-audit-missing-selector"
    })).rejects.toThrow("execute requires explicit candidateIds");
    expect(findMany).not.toHaveBeenCalled();
  });

  it("executes only the explicitly selected candidate ids without a cursor scan", async () => {
    phpbbObserver.observe.mockReset();
    phpbbObserver.close.mockReset();
    phpbbObserver.observe.mockResolvedValue({ observation: null, reason: "redirect_not_registration" });
    phpbbObserver.close.mockResolvedValue(undefined);
    const findMany = vi.fn().mockResolvedValue([{
      ...linked(null, {
        registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
      }).intakeCandidate,
      discoveryCandidates: []
    }]);
    const prisma = {
      siteIntakeCandidate: { findMany, updateMany: vi.fn() },
      siteObservation: { createMany: vi.fn().mockResolvedValue({ count: 1 }) }
    } as unknown as HistoricalAddedRegistrationContractAuditPrisma;
    const result = await auditHistoricalAddedRegistrationContracts(prisma, {
      execute: true,
      candidateIds: ["intake-001"],
      batchSize: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0,
      runId: "historical-audit-explicit-candidate"
    });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "added", id: { in: ["intake-001"] } },
      take: 1
    }));
    expect(result).toMatchObject({
      mode: "execute",
      cursor: { current: null, next: null, complete: true },
      pool: { addedLoaded: 1, planned: 1 }
    });
    expect(phpbbObserver.observe).toHaveBeenCalledTimes(1);
  });

  it("atomically commits the NodeBB contract with its immutable observation and safely replays after insert failure", async () => {
    nodebbObserver.observe.mockReset();
    nodebbObserver.close.mockReset();
    const observedAt = new Date().toISOString();
    nodebbObserver.observe.mockResolvedValue({
      observation: {
        observedUrl: "https://forum.example/register",
        observedAt,
        formCount: 1,
        formMethod: "post",
        formActionAttribute: "/register",
        formActionUrl: "https://forum.example/register",
        emailCount: 1,
        usernameCount: 1,
        passwordCount: 1,
        passwordConfirmationCount: 1,
        submitCount: 1,
        unsupportedRequiredClipAount: 0,
        nodebbAssetCount: 1,
        nodebbRegisterAssetCount: 1,
        ajaxifyRegisterTemplateDetected: false,
        legacyNodebbConfigDetected: true,
        pageRegisterClassDetected: true,
        captchaDetected: false,
        botChallengeDetected: false,
        inviteOnlyDetected: false
      },
      reason: null
    });
    nodebbObserver.close.mockResolvedValue(undefined);
    let candidateAnalysis: Record<string, unknown> = {
      capabilities: { registrationFormDetected: true, captchaDetected: false, botChallengeDetected: false },
      registrationMap: {
        version: 1,
        mode: "registration",
        registrationUrl: "https://forum.example/register",
        fields: {}
      }
    };
    let failAtomicCreate = true;
    let failAppendCreateMany = false;
    const immutableObservations: any[] = [];
    const appendedObservations: any[] = [];
    const candidateRow = () => ({
      id: "intake-nodebb",
      domain: "forum.example",
      url: "https://forum.example/",
      status: "added",
      analysis: candidateAnalysis,
      updatedAt: NOW,
      discoveryCandidates: [{ id: "discovery-nodebb", engine: "nodebb", updatedAt: NOW }]
    });
    const tx = {
      siteObservation: {
        create: vi.fn(async ({ data }: any) => {
          if (failAtomicCreate) throw new Error("observation storage unavailable");
          const created = { id: "observation-nodebb-atomic", observationHash: data.observationHash, analyzerVersion: data.analyzerVersion };
          immutableObservations.push({ ...data, id: created.id });
          return created;
        })
      },
      siteIntakeCandidate: {
        updateMany: vi.fn(async ({ data }: any) => {
          candidateAnalysis = data.analysis;
          return { count: 1 };
        })
      }
    };
    const prisma = {
      siteIntakeCandidate: { findMany: vi.fn(async () => [candidateRow()]) },
      siteObservation: {
        createMany: vi.fn(async ({ data }: any) => {
          if (failAppendCreateMany) throw new Error("append-only batch unavailable");
          appendedObservations.push(...data);
          return { count: data.length };
        })
      },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx))
    } as unknown as HistoricalAddedRegistrationContractAuditPrisma;
    const options = {
      execute: true as const,
      candidateIds: ["intake-nodebb"],
      batchSize: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0,
      runId: "historical-nodebb-atomic"
    };

    const failed = await auditHistoricalAddedRegistrationContracts(prisma, options);
    expect(failed.families.nodebb).toMatchObject({ persisted: 0, reasons: { observer_error: 1 } });
    expect((candidateAnalysis as any).registrationMap.extendedRegistration).toBeUndefined();
    expect(immutableObservations).toHaveLength(0);
    expect(appendedObservations).toHaveLength(1);

    failAtomicCreate = false;
    // The old implementation wrote the contract first and would now leave it
    // detached when this later createMany failed. Atomic NodeBB success no
    // longer calls the outer append path at all.
    failAppendCreateMany = true;
    const recovered = await auditHistoricalAddedRegistrationContracts(prisma, options);
    expect(recovered.families.nodebb).toMatchObject({ persisted: 1, reasons: {} });
    expect(immutableObservations).toHaveLength(1);
    expect(appendedObservations).toHaveLength(1);
    const evidence = (candidateAnalysis as any).registrationMap.extendedRegistration.observationEvidence;
    expect((candidateAnalysis as any).registrationMap.extendedRegistration.engineMarkerSet).toBe("legacy_runtime");
    expect(evidence).toEqual({
      observationId: "observation-nodebb-atomic",
      observationHash: immutableObservations[0].observationHash,
      analyzerVersion: "historical-added-registration-contract-audit-v1"
    });
    expect(evidence.observationHash).toMatch(/^sha256:[a-f0-9]{64}$/);

    const replay = await auditHistoricalAddedRegistrationContracts(prisma, options);
    expect(replay.pool.planned).toBe(0);
    expect(immutableObservations).toHaveLength(1);
    expect(appendedObservations).toHaveLength(1);
    expect(nodebbObserver.observe).toHaveBeenCalledTimes(2);
  });

  it("builds one immutable, correlated observation for each inspected target", () => {
    const plan = planHistoricalAddedRegistrationContractAudit([{
      ...linked("phpbb", {
        registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
      }).intakeCandidate,
      discoveryCandidates: [{ id: "discovery-001", engine: "phpbb", updatedAt: NOW }]
    }], { maxCandidates: 1 });
    const target = plan.targets[0]!;
    const records = buildHistoricalAddedRegistrationContractObservations([{
      target,
      inspected: 1,
      observed: 1,
      persisted: 0,
      exactContractProved: false,
      finalUrl: "https://forum.example/ucp.php?mode=register",
      observedAt: NOW.toISOString(),
      reason: "public_profile_missing"
    } satisfies RegistrationContractAuditTargetOutcome], {
      runId: "historical-run-001",
      cursor: "intake-000",
      nextCursor: "intake-001"
    });
    expect(records).toEqual([expect.objectContaining({
      candidateId: "intake-001",
      stage: "historical_added_registration_contract_audit",
      outcome: "exact_contract_not_proved",
      reason: "public_profile_missing",
      sourceUrl: "https://forum.example/",
      finalUrl: "https://forum.example/ucp.php?mode=register",
      analyzerVersion: "historical-added-registration-contract-audit-v1",
      facts: expect.objectContaining({
        family: "phpbb_xenforo",
        routeSource: "discovery_engine",
        historicalAuditRunId: "historical-run-001",
        cursor: "intake-000",
        nextCursor: "intake-001"
      })
    })]);
  });
});

describe("discovery-run registration contract audit observations", () => {
  it("builds an immutable, correlated observation for each target outcome", () => {
    const plan = planDiscoveryRunRegistrationContractAudit([linked("phpbb", {
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
    })], { maxCandidates: 1 });
    const target = plan.targets[0]!;
    const records = buildDiscoveryRunRegistrationContractObservations([{
      target,
      inspected: 1,
      observed: 0,
      persisted: 0,
      exactContractProved: false,
      finalUrl: null,
      observedAt: null,
      evidence: {
        evidenceVersion: "registration-form-shape-v1",
        formCount: 1,
        fieldCount: 4,
        fieldCounts: { email: 1, password: 1, passwordConfirmation: 1, username: 1 },
        observationHash: "sha256:6a71920a2faf47a08dfb15c77333e7ac127d05af4619128ac7ac0fa26837a9d8",
        captchaDetected: false,
        botChallengeDetected: false
      },
      reason: "redirect_not_registration"
    } satisfies RegistrationContractAuditTargetOutcome], { discoveryRunId: "discovery-run-001" });
    expect(records).toEqual([expect.objectContaining({
      candidateId: "intake-001",
      stage: "discovery_run_registration_contract_audit",
      outcome: "exact_contract_not_proved",
      reason: "redirect_not_registration",
      sourceUrl: "https://forum.example/",
      finalUrl: null,
      analyzerVersion: "discovery-run-registration-contract-audit-v1",
      evidenceVersion: "registration-form-shape-v1",
      formCount: 1,
      fieldCount: 4,
      fieldCounts: { email: 1, password: 1, passwordConfirmation: 1, username: 1 },
      observationHash: "sha256:6a71920a2faf47a08dfb15c77333e7ac127d05af4619128ac7ac0fa26837a9d8",
      facts: expect.objectContaining({
        discoveryRunId: "discovery-run-001",
        discoveryCandidateId: "discovery-001",
        family: "phpbb_xenforo",
        routeSource: "discovery_engine",
        inspected: 1,
        observed: 0,
        persisted: 0,
        exactContractProved: false,
        observationEvidenceVersion: "registration-form-shape-v1",
        observationHashKind: "sha256:normalized-registration-form-shape-v1",
        captchaDetected: false,
        botChallengeDetected: false
      })
    })]);
  });

  it("redacts token-like query values before persisting source or final URLs", () => {
    const plan = planDiscoveryRunRegistrationContractAudit([linked("phpbb", {
      registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
    }, { url: "https://forum.example/?view=register&sid=secret-session" })], { maxCandidates: 1 });
    const records = buildDiscoveryRunRegistrationContractObservations([{
      target: plan.targets[0]!,
      inspected: 1,
      observed: 1,
      persisted: 0,
      exactContractProved: false,
      finalUrl: "https://forum.example/ucp.php?mode=register&csrf_token=must-not-persist#hidden",
      observedAt: NOW.toISOString(),
      reason: "no_exact_form"
    } satisfies RegistrationContractAuditTargetOutcome], { discoveryRunId: "discovery-run-safe-url" });

    expect(records[0]).toMatchObject({
      sourceUrl: "https://forum.example/?view=register",
      finalUrl: "https://forum.example/ucp.php?mode=register"
    });
    expect(JSON.stringify(records[0])).not.toContain("must-not-persist");
    expect(JSON.stringify(records[0])).not.toContain("secret-session");
  });

  it("appends one observation per target when executing the DiscoveryRun audit", async () => {
    phpbbObserver.observe.mockReset();
    phpbbObserver.close.mockReset();
    phpbbObserver.observe.mockResolvedValue({ observation: null, reason: "redirect_not_registration" });
    phpbbObserver.close.mockResolvedValue(undefined);
    const findUnique = vi.fn().mockResolvedValue({ id: "discovery-run-001" });
    const findMany = vi.fn().mockResolvedValue([{
      id: "discovery-001",
      engine: "phpbb",
      siteIntakeCandidate: linked("phpbb", {
        registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
      }).intakeCandidate
    }]);
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      discoveryRun: { findUnique },
      discoveryCandidate: { findMany },
      siteObservation: { createMany },
      siteIntakeCandidate: { updateMany: vi.fn() }
    } as unknown as DiscoveryRunRegistrationContractAuditPrisma;

    const result = await auditDiscoveryRunRegistrationContracts(prisma, {
      runId: "discovery-run-001",
      execute: true,
      maxCandidates: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0
    });

    expect(result.families.phpbb_xenforo).toMatchObject({ prepared: 1, inspected: 1, observed: 0, persisted: 0, reasons: { redirect_not_registration: 1 } });
    expect(result.candidateOutcomes).toEqual({
      "intake-001": {
        reason: "redirect_not_registration",
        exactContractProved: false,
        persisted: 0,
        transient: false,
        finalFailure: true
      }
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        candidateId: "intake-001",
        stage: "discovery_run_registration_contract_audit",
        outcome: "exact_contract_not_proved",
        reason: "redirect_not_registration",
        facts: expect.objectContaining({ discoveryRunId: "discovery-run-001", discoveryCandidateId: "discovery-001" })
      })]
    });
    expect(phpbbObserver.close).toHaveBeenCalledTimes(1);
  });

  it("reports observer failures as transient and never as a final candidate rejection", async () => {
    phpbbObserver.observe.mockReset();
    phpbbObserver.close.mockReset();
    phpbbObserver.observe.mockRejectedValue(new Error("browser unavailable"));
    phpbbObserver.close.mockResolvedValue(undefined);
    const prisma = {
      discoveryRun: { findUnique: vi.fn().mockResolvedValue({ id: "discovery-run-002" }) },
      discoveryCandidate: { findMany: vi.fn().mockResolvedValue([{
        id: "discovery-002",
        engine: "phpbb",
        siteIntakeCandidate: {
          ...linked("phpbb", {
            registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
          }).intakeCandidate,
          id: "intake-002"
        }
      }]) },
      siteObservation: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
      siteIntakeCandidate: { updateMany: vi.fn() }
    } as unknown as DiscoveryRunRegistrationContractAuditPrisma;

    const result = await auditDiscoveryRunRegistrationContracts(prisma, {
      runId: "discovery-run-002",
      execute: true,
      maxCandidates: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0
    });

    expect(result.candidateOutcomes["intake-002"]).toEqual({
      reason: "observer_error",
      exactContractProved: false,
      persisted: 0,
      transient: true,
      finalFailure: false
    });
  });

  it("keeps NodeBB HTTP failures transient instead of retiring the candidate", async () => {
    nodebbObserver.observe.mockReset();
    nodebbObserver.close.mockReset();
    nodebbObserver.observe.mockResolvedValue({ observation: null, reason: "http_error" });
    nodebbObserver.close.mockResolvedValue(undefined);
    const prisma = {
      discoveryRun: { findUnique: vi.fn().mockResolvedValue({ id: "discovery-run-nodebb-http" }) },
      discoveryCandidate: { findMany: vi.fn().mockResolvedValue([{
        id: "discovery-nodebb-http",
        engine: "nodebb",
        siteIntakeCandidate: {
          ...linked("nodebb", {
            registrationMap: { mode: "registration", registrationUrl: "https://forum.example/register" }
          }).intakeCandidate,
          id: "intake-nodebb-http"
        }
      }]) },
      siteObservation: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
      siteIntakeCandidate: { updateMany: vi.fn() }
    } as unknown as DiscoveryRunRegistrationContractAuditPrisma;

    const result = await auditDiscoveryRunRegistrationContracts(prisma, {
      runId: "discovery-run-nodebb-http",
      execute: true,
      maxCandidates: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0
    });

    expect(result.candidateOutcomes["intake-nodebb-http"]).toEqual({
      reason: "http_error",
      exactContractProved: false,
      persisted: 0,
      transient: true,
      finalFailure: false
    });
  });

  it("includes exact routing exclusions in the execute-mode candidate map", async () => {
    const prisma = {
      discoveryRun: { findUnique: vi.fn().mockResolvedValue({ id: "discovery-run-003" }) },
      discoveryCandidate: { findMany: vi.fn().mockResolvedValue([{
        id: "discovery-003",
        engine: "vBulletin",
        siteIntakeCandidate: {
          ...linked("vBulletin", {
            registrationMap: { mode: "registration", registrationUrl: "https://forum.example/register" }
          }).intakeCandidate,
          id: "intake-003"
        }
      }]) },
      siteObservation: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
      siteIntakeCandidate: { updateMany: vi.fn() }
    } as unknown as DiscoveryRunRegistrationContractAuditPrisma;

    const result = await auditDiscoveryRunRegistrationContracts(prisma, {
      runId: "discovery-run-003",
      execute: true,
      maxCandidates: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0
    });

    expect(result.candidateOutcomes["intake-003"]).toEqual({
      reason: "unsupported_engine",
      exactContractProved: false,
      persisted: 0,
      transient: false,
      finalFailure: true
    });
  });

  it("aborts an in-flight browser audit before contract or observation writes", async () => {
    phpbbObserver.observe.mockReset();
    phpbbObserver.close.mockReset();
    phpbbObserver.observe.mockImplementation(() => new Promise(() => undefined));
    phpbbObserver.close.mockResolvedValue(undefined);
    const updateMany = vi.fn();
    const createMany = vi.fn();
    const prisma = {
      discoveryRun: { findUnique: vi.fn().mockResolvedValue({ id: "discovery-run-cancel" }) },
      discoveryCandidate: { findMany: vi.fn().mockResolvedValue([{
        id: "discovery-cancel",
        engine: "phpbb",
        siteIntakeCandidate: linked("phpbb", {
          registrationMap: { mode: "registration", registrationUrl: "https://forum.example/ucp.php?mode=register" }
        }).intakeCandidate
      }]) },
      siteObservation: { createMany },
      siteIntakeCandidate: { updateMany }
    } as unknown as DiscoveryRunRegistrationContractAuditPrisma;
    const controller = new AbortController();

    const pending = auditDiscoveryRunRegistrationContracts(prisma, {
      runId: "discovery-run-cancel",
      execute: true,
      maxCandidates: 1,
      concurrency: 1,
      timeoutMs: 5_000,
      settleMs: 0,
      signal: controller.signal
    });
    await vi.waitFor(() => expect(phpbbObserver.observe).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "discovery_run_cancelled" });
    expect(updateMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(phpbbObserver.close).toHaveBeenCalledTimes(1);
  });
});
