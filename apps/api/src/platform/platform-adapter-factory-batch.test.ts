import { describe, expect, it } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import {
  compileAdapterResearchCandidate,
  freezeAdapterFactoryBatch,
  validateFrozenAdapterFactoryBatch,
  type AdapterFactoryPortfolioEvidence,
} from "./platform-adapter-factory-batch";
import { ExecutionPlanner } from "./platform-placement-fulfillment";

describe("freezeAdapterFactoryBatch", () => {
  it("freezes exactly ten ownership-safe domains under one immutable global budget", () => {
    const evidence = [
      row("strong-a.test", 92, "FRESH_REGISTRATION", "family-a"),
      row("strong-b.test", 91, "FRESH_REGISTRATION", "family-b"),
      row("strong-c.test", 90, "EXISTING_ACCOUNT", "family-c"),
      ...Array.from({ length: 9 }, (_, index) => row(`candidate-${index}.test`, 80 - index, "RESEARCH", index < 4 ? "family-a" : `family-${index}`)),
      { ...row("owned.test", 100, "EXISTING_ACCOUNT", "family-owned"), activeExecutionOwner: true },
      { ...row("captcha.test", 100, "FRESH_REGISTRATION", "family-captcha"), blockers: ["CAPTCHA"] as const },
    ];

    const batch = freezeAdapterFactoryBatch({
      evidence,
      targetLinkId: "target-1",
      globalAiBudgetUsd: 1,
      perDomainAiBudgetUsd: .78,
      modelRequestCeilingUsd: .26,
      generatedAt: "2026-08-18T03:00:00.000Z",
    });

    expect(batch.entries).toHaveLength(10);
    expect(new Set(batch.entries.map((entry) => entry.domain)).size).toBe(10);
    expect(batch.entries.map((entry) => entry.domain)).not.toContain("owned.test");
    expect(batch.entries.map((entry) => entry.domain)).not.toContain("captcha.test");
    expect(batch.entries.slice(0, 3).map((entry) => entry.domain)).toEqual(["strong-a.test", "strong-b.test", "strong-c.test"]);
    expect(batch.budget).toEqual({ globalAiBudgetUsd: 1, perDomainAiBudgetUsd: .78, modelRequestCeilingUsd: .26 });
    expect(batch.limits).toEqual({ concurrency: 1, maxCandidateRepairsPerDomain: 1, maxRegistrationSubmitsPerDomain: 1, maxPlacementMutationsPerDomain: 1 });
    expect(batch.manifestHash).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(validateFrozenAdapterFactoryBatch(batch)).toEqual(batch);
    expect(() => validateFrozenAdapterFactoryBatch({ ...batch, entries: batch.entries.map((entry, index) => index ? entry : { ...entry, score: entry.score - 1 }) } as never)).toThrow("ADAPTER_FACTORY_BATCH_MANIFEST_HASH_MISMATCH");
  });

  it("fails closed when ten eligible domains cannot be frozen", () => {
    expect(() => freezeAdapterFactoryBatch({
      evidence: Array.from({ length: 9 }, (_, index) => row(`candidate-${index}.test`, 80 - index, "RESEARCH", `family-${index}`)),
      targetLinkId: "target-1",
      globalAiBudgetUsd: 1,
      perDomainAiBudgetUsd: .78,
      modelRequestCeilingUsd: .26,
      generatedAt: "2026-08-18T03:00:00.000Z",
    })).toThrow("ADAPTER_FACTORY_BATCH_REQUIRES_TEN_ELIGIBLE_DOMAINS");
  });

  it("rejects secret-shaped portfolio provenance instead of freezing it into a manifest", () => {
    const evidence = Array.from({ length: 10 }, (_, index) => row(`candidate-${index}.test`, 80 - index, "RESEARCH", `family-${index}`));
    evidence[0] = { ...evidence[0]!, historicalHints: ["password=correct-horse-battery-staple"] };
    expect(() => freezeAdapterFactoryBatch({
      evidence, targetLinkId: "target-1", globalAiBudgetUsd: 1, perDomainAiBudgetUsd: .78,
      modelRequestCeilingUsd: .26, generatedAt: "2026-08-18T03:00:00.000Z",
    })).toThrow("ADAPTER_FACTORY_HISTORICAL_HINT_INVALID");
  });
});

describe("compileAdapterResearchCandidate", () => {
  it("keeps an offline result-consistency check static and never calls it a fresh replay", async () => {
    const source = landingState("/signup");
    const result = registrationState();
    const planned = await new ExecutionPlanner().plan({ state: source, planType: "REGISTRATION", modelContext: null });

    const candidate = await compileAdapterResearchCandidate({
      fulfillmentRef: "fulfillment-1",
      domain: "example.test",
      generatedAt: "2026-08-18T03:00:00.000Z",
      plans: [{ planned, sourceState: source, resultState: result }],
      accountProven: false,
      placementPersisted: false,
      verifiedPublic: null,
      repairCount: 0,
    });

    expect(candidate.state).toBe("STATIC_VALIDATED");
    expect(candidate.routability).toBe("UNKNOWN");
    expect(candidate.certification).toBe("NOT_ELIGIBLE");
    expect(candidate.route[0]).toMatchObject({ planType: "REGISTRATION", source: "DETERMINISTIC", staticValidation: "PASS", replayValidation: "NOT_AVAILABLE" });
    expect(candidate.unresolvedStages).toEqual(["REGISTRATION", "ACCOUNT_PROOF", "PLACEMENT", "PUBLIC_VERIFICATION"]);
  });

  it("keeps an incomplete draft non-routable", async () => {
    const candidate = await compileAdapterResearchCandidate({
      fulfillmentRef: "fulfillment-2",
      domain: "example.test",
      generatedAt: "2026-08-18T03:00:00.000Z",
      plans: [],
      accountProven: true,
      placementPersisted: false,
      verifiedPublic: null,
      repairCount: 1,
    });
    expect(candidate).toMatchObject({ state: "DRAFT", routability: "UNKNOWN", certification: "NOT_ELIGIBLE", repair: { used: 1, max: 1 } });
  });

  it("marks only a fresh-context VERIFIED_PUBLIC replay as certified and KNOWN", async () => {
    const source = landingState("/signup");
    const planned = await new ExecutionPlanner().plan({ state: source, planType: "REGISTRATION", modelContext: null });
    const candidate = await compileAdapterResearchCandidate({
      fulfillmentRef: "fulfillment-3", domain: "example.test", generatedAt: "2026-08-18T03:00:00.000Z",
      plans: [{ planned, sourceState: source, resultState: registrationState() }], accountProven: true, placementPersisted: true,
      verifiedPublic: { status: "VERIFIED_PUBLIC", evidenceId: "public-evidence:one" } as never, replayValidated: true, repairCount: 0,
    });
    expect(candidate).toMatchObject({ state: "LIVE_VERIFIED", routability: "KNOWN", certification: "CERTIFIED", proof: { accountProven: true, placementPersisted: true, publicEvidenceId: "public-evidence:one" } });
    expect(candidate.route[0]?.replayValidation).toBe("PASS");
  });
});

function row(domain: string, score: number, route: AdapterFactoryPortfolioEvidence["route"], family: string): AdapterFactoryPortfolioEvidence {
  return {
    siteId: `site-${domain}`,
    domain,
    canonicalOrigin: `https://${domain}`,
    policyAdmitted: true,
    activeExecutionOwner: false,
    blockers: [],
    route,
    family,
    score,
    currentEvidenceRef: `evidence-${domain}`,
    currentEvidenceAt: "2026-08-17T17:30:00.000Z",
    confirmedCredentialId: route === "EXISTING_ACCOUNT" ? `credential-${domain}` : null,
    historicalHints: [],
  };
}

function landingState(path: string): StructuredPageState {
  const base = state("OBSERVING", "UNKNOWN", "/");
  const evidenceRef = base.evidence[0]!.ref;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    actions: [{
      actionId: "navigate-register", tool: "NAVIGATE", controlId: null, navigationRef: evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Create account")!, path, pathClass: "REGISTER", sameOrigin: true },
      valueRef: null, semanticFamily: "NAVIGATION:REGISTER", derivedIntent: "NAVIGATION", evidenceRefs: [evidenceRef],
    }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationState(): StructuredPageState {
  const base = state("REGISTERING", "REGISTRATION", "/signup");
  const evidenceRef = base.evidence[0]!.ref;
  const body: Omit<StructuredPageState, "hashes"> = {
    ...base,
    surfaces: [{ surfaceId: "registration", role: "REGISTRATION", formFingerprint: `sha256:${"a".repeat(64)}`, method: "POST", actionPath: "/signup", active: true, blockers: [], readiness: { required: 2, satisfied: 0, blocking: 0, commitAvailable: true }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] } }],
    progress: { ...base.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY", materialTransition: true },
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function state(stage: StructuredPageState["stage"], kind: StructuredPageState["page"]["kind"], path: string): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1", observationId: `observation-${stage.toLowerCase()}`, capturedAt: "2026-08-18T03:00:00.000Z",
    site: { siteId: "site-example", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path, pathClass: path === "/" ? "ROOT" : "REGISTER", queryKeys: [] } },
    stage, page: { kind, frameworkHints: ["fixture"], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "OBSERVING", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}
