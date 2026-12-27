import { generateKeyPairSync } from "node:crypto";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigService } from "../api/node_modules/@nestjs/config";
import { PrismaClient } from "../api/node_modules/@prisma/client";
import { PlatformFlagsService } from "../api/src/platform/platform-flags";
import { AdapterResolverService, type ConveyorExecutionRoute } from "../api/src/platform/platform-resolver";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION } from "../api/src/platform/platform-vnext-adapter-candidate-contract";
import type { PlatformModelRequest } from "../api/src/platform/platform-model-port";
import { errorCode, startJourney, startStandaloneFixture, stageTimings, type Journey, type JourneyFixtureOptions, type StageResult } from "./support/email-confirmation/journey";
import { expectJourneyOracles, expectVerifyEmailOutputClean } from "./support/email-confirmation/journey-oracles";
import { scanDatabase, scanText } from "./support/email-confirmation/leak-scan";
import { deterministicLoginPlanModelPort } from "./support/email-confirmation/login-plan-model";
import { FIXTURE_NOTICE_FRAGMENTS, PRODUCER_OBSERVER_CHROMIUM_ARGS, produceFixtureCandidate, researchHttpEvidenceDigest, type ProducedCandidate, type ProducerResearch } from "./support/email-confirmation/producer";
import { syntheticLetters } from "./support/email-confirmation/synthetic";
import { ephemeralCertificate } from "./support/email-confirmation/tls-certificate";

/**
 * VERIFLOW-EMAIL-CONFIRMATION-20261024, W3E tier 3 (P9 consumer plan, design commit 7; Codex seq 27): automatic
 * MAGIC_LINK confirmation exercised beyond manually seeded drafts. A draft the REAL candidate producer made from the
 * REAL loopback fixture drives the REAL candidate-route consumer end to end.
 *
 * Producer (support/email-confirmation/producer.ts): the real HTTP researcher through its createForTest fetch seam
 * pointed at the fixture's loopback port with the journey host, or the real L1 browser observer (real Chromium)
 * against the same fixture; the real package, qualification, manifest, aggregation, generator, contract parser on the
 * PostgreSQL row, and operator approval. The generator's model port is a fake returning a synthetic proposal derived
 * only from the request's own evidence catalog, citing the fixture's terms checkbox (exactly one generation call).
 * Resolver: the REAL AdapterResolverService selects the approved draft for the conveyor (E2E-W4-R0-01): the route the
 * conveyor attempt records is exactly what an independent call of the real resolver returns right after approval.
 * Consumer: the P7 journey (support/email-confirmation/journey.ts) on that candidate through the W3E seam, with the
 * opt-in DETERMINISTIC LOGIN-PLAN MODEL STUB for the API planner. Deterministic model stub; not real-model or
 * real-site performance evidence.
 *
 * The journey stops at the placement-readiness boundary: PLACE requested, never claimed or executed.
 *
 * Coverage honesty (LEAD DECISIONS section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01): GREEN-3 is an OBSERVER-SHAPED
 * SURFACE. Its EMAIL_VERIFICATION_COMPLETED rests on the fixture's account status line "Email address <address>
 * confirmed.", which was written for the account-bound observer's grammar; it shows that a producer-made draft reaches
 * the observer and that the observer completes on that surface, not producer-to-confirmation coverage of real sites,
 * and not causation (what is observed is an honest site's explicit, identity-bound status after the dispatch). The
 * GREEN journeys are marked observer-shaped (observerShaped:true on their [timing] lines). The producer's own evidence
 * is pinned as unchanged by that status line (E2E-W5-R0-04, the [pin] case).
 */

/** Secret stores are out of bounds: every I/O function of the API secret store throws and is counted (must stay 0). */
const secretStore = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../api/src/common/secret-store", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const io = ["upsertSecret", "deleteSecret", "readSecret", "writePlatformAuthState", "readPlatformAuthState", "createSecretSnapshotReader",
    "provisionSiteAccountPassword", "createOrReadSiteAccountPassword", "createOrReadRegistrationProvisioningSecret", "registrationProvisioningSecretReady",
    "readSiteAccountPassword", "provisionUserTotpSecret", "readUserTotpSecret", "readCmsCredentialSecret"];
  return { ...actual, ...Object.fromEntries(io.map((name) => [name, async () => { secretStore.calls += 1; throw new Error("TEST_SECRET_STORE_FORBIDDEN"); }])) };
});

const databaseUrl = process.env.EMAIL_VERIFICATION_PRODUCER_E2E_DATABASE_URL ?? process.env.EMAIL_VERIFICATION_TEST_DATABASE_URL ?? process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describeLoopback = databaseUrl ? describe : describe.skip;

const ISSUED = "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED";
const CLAIMED = "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED";
const CONSUMED = "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED";
const PLACEHOLDER_PATHS = ["/__veriflow_mailbox_verification__", "/__veriflow_mailbox_verification_result__"];
/** The fixture's link-mode registration-page sentence (apps/fixture/src/server.ts registerPage). Evidence for the
 * producer, never stored: the research keeps only the closed shape. */
const NOTICE_FRAGMENT = "confirmation link to activate your account";
// The producer's trace scan (E2E-W4-R0-03) looks for this fragment too.
if (!FIXTURE_NOTICE_FRAGMENTS.includes(NOTICE_FRAGMENT)) throw new Error("TEST_NOTICE_FRAGMENT_NOT_SCANNED_IN_TRACES");
/** The fixture's registration form, in the order the REGISTRATION route must act on it. */
const FIXTURE_REGISTRATION_ROUTE = [
  ["NAVIGATE", "NAVIGATION", null],
  ["FILL", "NON_MUTATING_CONTROL", "USERNAME"],
  ["FILL", "NON_MUTATING_CONTROL", "EMAIL"],
  ["FILL", "NON_MUTATING_CONTROL", "PASSWORD"],
  ["FILL", "NON_MUTATING_CONTROL", "PASSWORD_CONFIRMATION"],
  ["CHECK", "NON_MUTATING_CONTROL", null],
  ["CLICK", "REGISTRATION_SUBMIT", null],
];

describeLoopback("e-mail confirmation on a PRODUCER-MADE candidate, end to end on loopback (VERIFLOW-EMAIL-CONFIRMATION-20261024, W3E tier 3)", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const tlsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  let browser: Browser;
  const runs: Array<{ j: Journey; produced: ProducedCandidate | null; modelCallsPerStage: Record<string, number> }> = [];
  /** The journeys whose pass rests on the fixture's account status line: OBSERVER-SHAPED SURFACES (LEAD DECISIONS
   * section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01). Their [timing] lines carry observerShaped:true. */
  const observerShapedJourneys = new WeakSet<Journey>();
  function observerShaped(j: Journey) {
    observerShapedJourneys.add(j);
  }

  beforeAll(async () => {
    await prisma.$connect();
    const pin = (await ephemeralCertificate(["pin-probe.test"], tlsKey)).spkiSha256;
    browser = await chromium.launch({ headless: true, args: [`--ignore-certificate-errors-spki-list=${pin}`] });
  }, 60_000);
  afterEach(async (context) => {
    for (const run of runs.splice(0)) {
      // Per-stage timing and model calls for the evidence log: kinds, outcomes, milliseconds and counts only.
      console.info(`[timing] ${context.task.name} ${JSON.stringify({ producer: run.produced?.timings ?? null, research: run.produced?.researchRequests ?? null, researchAttempts: run.produced?.researchAttempts.length ?? null, observerArtifacts: run.produced?.artifactScan ?? null, stages: stageTimings(run.j), modelCalls: run.modelCallsPerStage, observerShaped: observerShapedJourneys.has(run.j) })}`);
      // What every mail wait received from the product and what the production prefix decided (flags and codes only).
      console.info(`[mail-waits] ${context.task.name} ${JSON.stringify(run.j.backend.waits.map((wait) => ({ strict: wait.strictCandidateRules, reservationBound: run.j.chain.bound.some((bound) => bound.lifecycleId === wait.reservationLifecycleId), domainIsHost: wait.domain === run.j.host, timeoutMs: wait.timeoutMs, outcome: wait.outcome })))}`);
      await run.j.close();
    }
  });
  afterAll(async () => { await browser?.close(); await prisma.$disconnect(); });

  /** One journey whose candidate the real producer makes from the journey's own fixture, before any chain row. */
  async function producerJourney(research: ProducerResearch, fixture: JourneyFixtureOptions) {
    const stub = deterministicLoginPlanModelPort();
    let produced: ProducedCandidate | null = null;
    let selected: ConveyorExecutionRoute | null = null;
    const modelCallsPerStage: Record<string, number> = {};
    const j = await startJourney({
      prisma, browser, tlsKey, fixture, model: stub,
      candidate: async (site) => {
        produced = await produceFixtureCandidate(prisma, site, { research, launchChromium: () => chromium.launch({ headless: true, args: [...PRODUCER_OBSERVER_CHROMIUM_ARGS] }) });
        modelCallsPerStage.generation = produced.generationModel.calls.length;
        // What the REAL resolver selects for the site right after approval: an independent, read-only call (the same
        // call the project start, the domain journey and the conveyor make), before any chain row exists.
        const config = new ConfigService({});
        selected = await new AdapterResolverService(prisma as never, new PlatformFlagsService(config), config)
          .resolveConveyorRoute({ domain: site.host, siteId: produced.candidate.siteId, entityId: `w3e-independent-${site.letters}`, automationAllowed: true, humanGates: [] });
        return produced.candidate;
      },
    });
    const run = { j, produced: produced as ProducedCandidate | null, modelCallsPerStage };
    runs.push(run);
    await expectRealResolverRoute(j, run.produced!, selected);
    /** Runs one stage and records the login-plan stub's calls during it. */
    const stage = async (kind: string) => {
      const before = stub.calls();
      const result = await j.stage(kind);
      modelCallsPerStage[kind] = (modelCallsPerStage[kind] ?? 0) + stub.calls() - before;
      return result;
    };
    return { j, stub, produced: run.produced!, stage, modelCallsPerStage };
  }

  /**
   * E2E-W4-R0-01: the producer-made draft reaches the consumer through the REAL resolver, not a fixed route. The
   * independent call selects exactly the produced candidate; the conveyor attempt recorded exactly that route; and the
   * chain's resolver (used by ProjectsService.start, DomainJourneyService and the route record) is the real service.
   */
  async function expectRealResolverRoute(j: Journey, produced: ProducedCandidate, selected: ConveyorExecutionRoute | null) {
    expect(selected, "the real resolver's selection right after approval").toMatchObject({
      route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: true,
      candidateId: produced.candidate.id, candidateRef: produced.candidate.candidateRef, candidateHash: produced.candidate.candidateHash,
    });
    const attempt = await prisma.placementConveyorAttempt.findUniqueOrThrow({ where: { id: j.chain.attempt.id } });
    expect({ route: attempt.route, detail: attempt.blockerDetail }, "the route the conveyor attempt recorded is the real resolver's selection").toEqual({
      route: selected!.route,
      detail: {
        routeReason: selected!.reasonCode, adapterEligibilityClass: selected!.adapterEligibilityClass, executorKind: selected!.executorKind,
        candidateId: produced.candidate.id, candidateRef: produced.candidate.candidateRef, candidateHash: produced.candidate.candidateHash,
      },
    });
    expect(j.chain.resolver, "the chain's resolver").toBeInstanceOf(AdapterResolverService);
    expect(vi.isMockFunction(j.chain.resolver.resolveConveyorRoute), "the chain's resolver is a mock").toBe(false);
    expect(j.chain.route, "the route the chain recorded").toEqual(selected);
  }

  function why(j: Journey, stage: StageResult) {
    return `${stage.kind}: ${stage.error ? errorCode(stage.error) : "no error"}; api refusals ${JSON.stringify(j.api.refusals())}; fact ${String(stage.fact?.kind ?? "none")} ${String(stage.fact?.diagnosticRef ?? "")}`;
  }

  /** The producer's own oracles: GET-only research of the real fixture, the closed notice shape, exactly one
   * generation call whose prompt never saw the notice, and an approved draft that the journey's chain runs on. */
  async function expectProducedDraft(j: Journey, produced: ProducedCandidate, declared: boolean) {
    expect(produced.researchRequests.length).toBeGreaterThan(0);
    // Browser research may retry one L1 extraction timeout (producer.ts researchBrowser); the last attempt is eligible.
    expect(produced.researchAttempts.length).toBeLessThanOrEqual(produced.research === "browser" ? 2 : 0);
    if (produced.research === "browser") expect(produced.researchAttempts.at(-1)).toMatch(/^eligible:/u);
    expect(produced.researchRequests.filter((request) => !request.startsWith("GET "))).toEqual([]);
    expect(produced.researchRequests).toContain("GET /register");
    // E2E-W4-R0-03: browser research saves the L1 observer's Playwright trace and page screenshot; every saved trace was
    // scanned before the artifacts were deleted, and no API call in it carries the notice sentence (P9: the notice is
    // reduced in the page, so it never reaches a trace's API calls). DOM snapshots and screenshots render the page by
    // design. HTTP research saves nothing.
    if (produced.research === "browser") {
      expect(produced.artifactScan, "the observer's saved artifacts were scanned before deletion").toMatchObject({ carryingNotice: [] });
      expect(produced.artifactScan!.traces).toBeGreaterThan(0);
      expect(produced.artifactScan!.apiCalls).toBeGreaterThan(0);
      expect(produced.artifactScan!.carryingRegistrationUrl, "positive control: the same scan finds the researched URL").toBeGreaterThan(0);
      expect(produced.artifactScan!.files).toBeGreaterThanOrEqual(produced.artifactScan!.traces);
    } else {
      expect(produced.artifactScan).toBeNull();
    }
    expect(produced.noticeFacts).toEqual(declared ? [{ url: `https://${j.host}/register`, value: { shape: "MAGIC_LINK" } }] : []);
    expect(produced.declaration).toEqual(declared ? { shapes: ["MAGIC_LINK"] } : undefined);
    expect(produced.validation).toMatchObject({ valid: true, errors: [] });
    expect(produced.validation).not.toHaveProperty("emailVerificationDiagnostics");
    expect(produced.generationModel.calls).toHaveLength(1);
    expectPromptWithoutNotice(produced.generationModel.calls[0]!);
    const row = await prisma.vNextAdapterCandidateDraft.findUniqueOrThrow({ where: { id: produced.candidate.id } });
    expect(row).toMatchObject({ siteId: j.chain.site.id, status: "CANARY_ELIGIBLE", promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, candidateRef: produced.candidate.candidateRef });
    const contract = row.contract as { exactDomain: string; accountRoute: string; planningMode: string; entrypoints: Record<string, string>; routes: Record<string, Array<{ tool: string; derivedIntent: string; valueRef: string | null }>>; emailVerification?: unknown };
    expect(contract).toMatchObject({ exactDomain: j.host, accountRoute: "ACCOUNT_REQUIRED", planningMode: "STAGED", entrypoints: { register: `https://${j.host}/register` } });
    expect(Object.keys(contract.routes)).toEqual(["REGISTRATION"]);
    expect(contract.routes.REGISTRATION!.map((action) => [action.tool, action.derivedIntent, action.valueRef])).toEqual(FIXTURE_REGISTRATION_ROUTE);
    expect(contract.emailVerification).toEqual(declared ? { shapes: ["MAGIC_LINK"] } : undefined);
    // The chain runs on exactly this draft: no seeded draft exists for the site.
    expect(j.chain.candidate.id).toBe(produced.candidate.id);
    expect(await prisma.vNextAdapterCandidateDraft.count({ where: { siteId: j.chain.site.id } })).toBe(1);
    // Research made no account on the site.
    expect((await j.fixtureStore()).users).toHaveLength(0);
  }

  /** OBSERVE -> REGISTER by the real worker on the producer's route, with zero model calls. */
  async function registerUntilVerifyEmail(j: Journey, stage: (kind: string) => Promise<StageResult>) {
    const observe = await stage("OBSERVE_CURRENT_STATE");
    expect(observe.error, why(j, observe)).toBeNull();
    expect(observe.fact).toMatchObject({ kind: "OBSERVATION_COMPLETED", accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true });
    const register = await stage("REGISTER");
    expect(register.error, why(j, register)).toBeNull();
    expect(register.fact).toMatchObject({ kind: "REGISTRATION_COMPLETED", verificationRequired: true });
    expect(register.fixtureRequests).toEqual(["GET /register", "POST /register", "GET /verify-email"]);
    expect(await j.latestState()).toMatchObject({ accountRoute: "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED", mailboxLeaseRef: j.chain.bound[0]!.lifecycleId });
    expect((await j.latestRequestedWork())?.kind).toBe("VERIFY_EMAIL");
    expect(j.sink.messages()).toHaveLength(1);
    expect((await j.fixtureStore()).users).toHaveLength(1);
  }

  async function verificationTrail(j: Journey) {
    return { issued: await j.events(ISSUED), claimed: await j.events(CLAIMED), consumed: await j.events(CONSUMED), intents: await j.intents("EMAIL_VERIFICATION_SUBMIT") };
  }

  /** The journey oracles every P7 journey ends on (E2E-W4-R0-02: P7's leak scan over every text/json column, the
   * auth-state store, stdout/stderr, API refusals and preflight records; no secret store; nothing off the fixture host,
   * no tunnel to the forbidden origin; every mail wait with the candidate-route classification and this run's own
   * reservation, resolved to the journey host), plus: the notice sentence on every surface, and every model request
   * (login-plan stub and generator) for the run's mailed link, token, code and password. */
  async function expectNoLeak(j: Journey, stub: ReturnType<typeof deterministicLoginPlanModelPort>, produced: ProducedCandidate) {
    await expectJourneyOracles(j, { secretStoreCalls: () => secretStore.calls });
    const notice = [NOTICE_FRAGMENT];
    const database = await scanDatabase(prisma, notice);
    expect([...database.findings, ...scanText("auth-state-store", j.authStates.serialized(), notice), ...scanText("stdout-stderr-console", j.output.text(), notice)]).toEqual([]);
    const requests = `${stub.serialized()}\n${produced.generationModel.calls.map((request) => `${request.system}\n${request.input}`).join("\n")}`;
    expect(scanText("model-requests", requests, j.needles())).toEqual([]);
    expect(secretStore.calls).toBe(0);
  }

  it.each(["http", "browser"] as const)("GREEN [%s research]: the real producer declares MAGIC_LINK from the fixture's own registration page, and its approved draft runs REGISTER -> VERIFIED -> CLEAN_LOGIN -> ACCOUNT_PROVEN -> PLACE requested (DETERMINISTIC LOGIN-PLAN MODEL STUB, no real model)", async (research) => {
    // GREEN-3. An OBSERVER-SHAPED SURFACE (LEAD DECISIONS section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01): VERIFIED rests
    // on the fixture's status line "Email address <address> confirmed.", written for the observer's grammar. It is not
    // producer-to-confirmation coverage of real sites.
    const { j, stub, produced, stage, modelCallsPerStage } = await producerJourney(research, { resendOnPendingPage: true });
    observerShaped(j);
    await expectProducedDraft(j, produced, true);

    await registerUntilVerifyEmail(j, stage);
    const credentialId = j.chain.bound[0]!.credentialId;
    const lifecycleId = j.chain.bound[0]!.lifecycleId;
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: credentialId } })).toMatchObject({ status: "submitted" });

    const verify = await stage("VERIFY_EMAIL");
    expect(verify.error, why(j, verify)).toBeNull();
    expect(j.api.refusals()).toEqual([]);
    expect(verify.fact?.kind, why(j, verify)).toBe("EMAIL_VERIFICATION_COMPLETED");
    // E2E-W5-R0-02: the real verification-artifact answer carried route CANDIDATE (the strict rule is the server's
    // signal, not only the absent-route default R9), and the VERIFY_EMAIL output holds neither the bound e-mail and login
    // identifier nor any mailed value.
    expect(j.verificationAnswers).toEqual([{ kind: "URL", route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }]);
    expectVerifyEmailOutputClean(j, [verify]);
    expect(verify.fixtureRequests.filter((request) => request === "GET /verify")).toHaveLength(1);
    expect(verify.fixtureRequests.indexOf("GET /")).toBeGreaterThanOrEqual(0);
    expect(verify.fixtureRequests.indexOf("GET /")).toBeLessThan(verify.fixtureRequests.indexOf("GET /verify"));
    expect(verify.fixtureRequests.filter((request) => /^GET \/(?:verify-email|register)$/u.test(request) || PLACEHOLDER_PATHS.some((path) => request.endsWith(path)))).toEqual([]);
    expect(j.sink.messages()).toHaveLength(1);
    const trail = await verificationTrail(j);
    expect(trail.issued).toHaveLength(1);
    const issued = trail.issued[0]!.payload as Record<string, unknown>;
    expect(issued).toMatchObject({ kind: "URL", reservationLifecycleId: lifecycleId, siteId: j.chain.site.id });
    expect(String(issued.schemaVersion)).toMatch(/\/v2$/u);
    expect(trail.intents).toHaveLength(1);
    expect(trail.intents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EMAIL_VERIFICATION_COMPLETED", runId: j.chain.run.id, siteId: j.chain.site.id });
    expect(trail.claimed).toHaveLength(1);
    expect(trail.claimed[0]!.payload).toMatchObject({ artifactId: issued.artifactId, mutationIntentRef: trail.intents[0]!.id, reservationLifecycleId: lifecycleId, shape: "MAGIC_LINK" });
    expect(trail.consumed).toHaveLength(1);
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: lifecycleId } })).toMatchObject({ status: "CONSUMED", consumedAt: expect.any(Date) });
    expect(await j.latestState()).toMatchObject({ accountState: "VERIFIED", credentialRef: credentialId, result: null });
    expect((await j.latestRequestedWork())?.kind).toBe("CLEAN_LOGIN");
    expect(j.hits.count("/verify")).toBe(1);

    const login = await stage("CLEAN_LOGIN");
    expect(login.error, why(j, login)).toBeNull();
    expect(login.fact, why(j, login)).toMatchObject({ kind: "CLEAN_LOGIN_COMPLETED" });
    expect(login.fixtureRequests[0]).toBe("GET /");
    expect(login.fixtureRequests.filter((request) => request === "POST /login")).toHaveLength(1);
    expect(login.fixtureRequests.some((request) => request === "GET /verify" || PLACEHOLDER_PATHS.some((path) => request.endsWith(path)))).toBe(false);
    expect(stub.decisions().map((call) => call.decision)).toEqual(["LOGIN_NAVIGATION"]);
    expect(await j.latestState()).toMatchObject({ accountState: "ACCOUNT_PROVEN", credentialRef: credentialId, result: null });
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: credentialId } })).toMatchObject({ status: "confirmed" });
    const accounts = await prisma.platformAccount.findMany({ where: { runId: j.chain.run.id } });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ siteId: j.chain.site.id, siteAccountCredentialId: credentialId, cleanLoginPassed: true });

    // The placement-readiness boundary: PLACE is requested; nothing claims or executes it, nothing is written.
    const place = await j.latestRequestedWork();
    expect(place?.kind).toBe("PLACE");
    expect((await j.events("FULFILLMENT_WORK_CLAIMED")).filter((event) => (event.payload as { workRef?: string }).workRef === place!.ref)).toEqual([]);
    expect(await prisma.placementMutationIntent.count({ where: { runId: j.chain.run.id, operation: "PLACEMENT_WRITE" } })).toBe(0);
    expect(j.stages.map((item) => item.kind)).toEqual(["OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL", "CLEAN_LOGIN"]);
    const store = await j.fixtureStore() as unknown as { users: Array<{ emailVerifiedAt?: string | null; website?: string; bio?: string }>; verifications?: Array<{ consumedAt: string | null }>; posts?: unknown[] };
    expect(store.users).toHaveLength(1);
    expect(store.users[0]).toMatchObject({ emailVerifiedAt: expect.any(String), website: "", bio: "" });
    expect(store.verifications?.filter((record) => record.consumedAt)).toHaveLength(1);
    expect(store.posts ?? []).toEqual([]);
    expect(j.sink.messages()).toHaveLength(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: j.chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: j.chain.conveyor.id } })).toBe(1);

    // Model calls per stage: one generation call (producer); the login-plan stub only during CLEAN_LOGIN; none at all
    // while the mail was read and the link was used.
    expect(modelCallsPerStage).toEqual({ generation: 1, OBSERVE_CURRENT_STATE: 0, REGISTER: 0, VERIFY_EMAIL: 0, CLEAN_LOGIN: 1 });
    expect(produced.generationModel.calls).toHaveLength(1);
    // One mail wait, and it found the link (its classification, reservation and domain: expectJourneyOracles).
    expect(j.backend.waits.map((wait) => wait.outcome)).toEqual(["link"]);
    await expectNoLeak(j, stub, produced);
  }, 240_000);

  it.each(["http", "browser"] as const)("NEGATIVE [%s research]: the same fixture with its notice switched off gives no declaration, and the run stops with NOT_DECLARED before any mail value reaches the worker", async (research) => {
    const { j, stub, produced, stage, modelCallsPerStage } = await producerJourney(research, { registerNotice: false });
    await expectProducedDraft(j, produced, false);

    await registerUntilVerifyEmail(j, stage);
    const verify = await stage("VERIFY_EMAIL");
    expect(verify.error, why(j, verify)).toBeNull();
    expect(j.api.refusals()).toEqual([{ operation: "verification-artifact", status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED" }]);
    // NOT_DECLARED answers before any poll: the product made no mail wait at all.
    expect(j.backend.waits).toEqual([]);
    expect(j.backend.polls).toHaveLength(0);
    expect(verify.fact).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-admission:vnext_candidate_email_verification_not_declared" });
    const trail = await verificationTrail(j);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0, 0]);
    expect(verify.fixtureRequests).toEqual([]);
    expect(j.hits.count("/verify")).toBe(0);
    expect(await j.latestState()).toMatchObject({ result: { kind: "STOPPED" } });
    expect((await j.latestState())?.accountState).not.toBe("VERIFIED");
    // The site mailed its link; nothing read it, nothing used it, and no second registration was queued.
    expect(j.sink.messages()).toHaveLength(1);
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt).toBeNull();
    expect(await prisma.placementMutationIntent.count({ where: { runId: j.chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: j.chain.conveyor.id } })).toBe(1);
    expect(modelCallsPerStage).toEqual({ generation: 1, OBSERVE_CURRENT_STATE: 0, REGISTER: 0, VERIFY_EMAIL: 0 });
    expect(stub.calls()).toBe(0);
    await expectNoLeak(j, stub, produced);
  }, 240_000);

  it("[pin] the producer's research evidence is unchanged by the fixture's account status line: the HTTP researcher's evidence for one host is the same with the line on and off (E2E-W5-R0-04; design section 12 GREEN-3)", async () => {
    // The status line is rendered only on the signed-in profile (and the decoy pages, which need a decoy style); research
    // is anonymous. Four standalone fixtures serve ONE synthetic host in turn, each researched by the real HTTP
    // researcher (the createForTest fetch seam, as GREEN-3's HTTP research): the default site (status line on), the same
    // again (determinism), ACCOUNT_STATUS=false (the pin), and, as a sensitivity control, the registration notice off,
    // which must change the evidence. The compared value is a digest of every stored research column except the volatile
    // ones (id, site id, observation time, the stored contentHash, which includes that time, and the duration), with the
    // time-derived keys inside them removed (each target's observedAt and its evidenceHash over that time): that row is
    // all the package materializer reads. The determinism control is what showed the time-derived keys. Browser research reads only /register, which the fixture suite pins as
    // byte-identical with the line on and off ("the anonymous research surface is byte-identical ...").
    const letters = syntheticLetters(12);
    const host = `site-${letters}.test`;
    const site = await prisma.site.create({ data: { domain: host, url: `https://${host}`, automationAllowed: true, requiresProxy: false }, select: { id: true } });
    const research = async (options: JourneyFixtureOptions) => {
      const fixture = await startStandaloneFixture({ host, letters, options });
      try { return await researchHttpEvidenceDigest(prisma, fixture, site.id); } finally { await fixture.close(); }
    };
    const on = await research({});
    const onAgain = await research({ accountStatus: true });
    const off = await research({ accountStatus: false });
    const noNotice = await research({ registerNotice: false });
    const differing = (left: typeof on, right: typeof on) => Object.keys(left.columnDigests).filter((column) => left.columnDigests[column] !== right.columnDigests[column]);
    console.info(`[producer-evidence-pin] ${JSON.stringify({ requests: on.requests, columns: on.columns, onEqualsOnAgain: on.digest === onAgain.digest, onEqualsOff: on.digest === off.digest, noticeOffDiffers: noNotice.digest !== on.digest, differingOnAgain: differing(on, onAgain), differingOff: differing(on, off), differingNoticeOff: differing(on, noNotice) })}`);
    expect(on.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(differing(on, onAgain), "research columns that differ between two researches of the same site").toEqual([]);
    expect(differing(on, off), "research columns that differ with the account status line off").toEqual([]);
    expect(on.columns, "every stored research column but the volatile five").toBeGreaterThan(25);
    expect(onAgain.digest, "determinism: the same site researched twice").toBe(on.digest);
    expect(off.digest, "the producer evidence with the account status line off").toBe(on.digest);
    expect(noNotice.digest, "sensitivity control: the registration notice switched off changes the evidence").not.toBe(on.digest);
    // The same anonymous GETs each time, and none of them is a signed-in or decoy page.
    expect(on.requests).toContain("GET /register");
    expect([onAgain.requests, off.requests, noNotice.requests]).toEqual([on.requests, on.requests, on.requests]);
    expect(on.requests.filter((request) => !request.startsWith("GET ") || /^GET \/(?:settings|account|t|u)\//u.test(request))).toEqual([]);
  }, 120_000);
});

/** The notice reaches the generator only as evidence lineage, never as prompt text (P9 producer design 3.1). */
function expectPromptWithoutNotice(request: PlatformModelRequest) {
  const prompt = `${request.system}\n${request.input}`;
  expect(prompt).not.toContain("EMAIL_VERIFICATION_NOTICE");
  expect(prompt).not.toContain("MAGIC_LINK");
  expect(prompt).not.toMatch(/\bOTP\b/u);
  expect(prompt).not.toContain(NOTICE_FRAGMENT);
  expect(prompt.toLowerCase()).not.toContain("we will email you");
}
