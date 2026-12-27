import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../api/node_modules/@prisma/client";
import { PlatformPlacementFulfillmentWorkerController } from "../api/src/platform/platform-placement-fulfillment-worker.controller";
import { startWorkerApi } from "./support/email-confirmation/http-api";
import { errorCode, startJourney, stageTimings, type Journey, type JourneyOptions, type StageResult } from "./support/email-confirmation/journey";
import { expectJourneyOracles as expectJourneyOraclesOf, expectVerifyEmailOutputClean } from "./support/email-confirmation/journey-oracles";
import { deterministicLoginPlanModelPort } from "./support/email-confirmation/login-plan-model";
import { deliverForgedMail, publishProfileAsAnotherUser } from "./support/email-confirmation/site-actors";
import { syntheticLetters } from "./support/email-confirmation/synthetic";
import { ephemeralCertificate } from "./support/email-confirmation/tls-certificate";
import { mintVerificationLinkToken } from "../fixture/src/verification-token";

/**
 * VERIFLOW-EMAIL-CONFIRMATION-20261024, partition P7: automatic MAGIC_LINK confirmation of a NEWLY REGISTERED account
 * on the CURRENT vNext candidate route, end to end on loopback (design section 12; LEAD DECISIONS D6, D12, D15, D16,
 * D18 and the review's missing cases 6, 7, 13 (resend), 19, 20, 23).
 *
 * Real: the transplanted fixture site and its SMTP delivery; mailparser + the exported classifier under the flag the
 * product selects + the production ImapActivationBackend mapping, validateRedirect and reservationHosts (D2), behind
 * the production poll prefix (timeout bound, mailbox binding; replicated and drift-checked), under the real
 * ProductionMailBroker and the real PlatformFulfillmentEmailVerificationService; the durable executor, admission,
 * reducer and settlement on PostgreSQL; the real AdapterResolverService selecting the seeded draft as the conveyor
 * route (E2E-W4-R0-01; the chain refuses to start on any other selection);
 * the real worker controller behind a real Nest pipeline with the production ValidationPipe options; the real worker
 * runtime, PlacementFulfillmentApiRepository over HTTP, structured page state, evidence classifier and Chromium
 * (PLAYWRIGHT_BROWSERS_PATH task alias: installed build 1234 = Chrome for Testing 151.0.7922.34, served as
 * Playwright 1.61.1's expected 1228).
 * Doubles (see the support files): IMAP transport and the mailbox secret read, the BrowserPool (real context options,
 * test CONNECT proxy instead of the safe egress proxy), preflight, secret stores, the model (refuses and counts),
 * research/candidate generation (a seeded declared draft), registration-resource provisioning rows. TLS trust is a
 * pinned SPKI in a test browser: hop TLS validation is not proven here.
 *
 * Expected status: on the integrated candidate (5e90dde onwards: P2A, P2B, P3, P4, P5 merged) every case except
 * [red-baseline] passes. On base product code (6bc1b50, or b151980 = base + interface types) the [harness] cases and,
 * with EMAIL_CONFIRMATION_E2E_BASELINE=1, the [red-baseline] case pass; in the default mode [D12] fails (the base
 * controller drops the fields) and every journey FAILS, first at its mail wait with
 * TEST_SINK_PRODUCT_RESERVATION_HOSTS_MISSING (base threads no reservation and has no reservationHosts, D2; the test
 * backend never falls back to another rule). The per-case notes "On base product code: ..." name the product reason
 * base shows past that wait (with base's domain rule, as [red-baseline] runs).
 * The confirmation-effect observer journeys ([route], J0-J14, the contradiction journey; VERIFLOW-EMAIL-CONFIRMATION-
 * CLOSURE-20261025 wave 5b, see their section below) pass only once the worker's account-bound observer (P4) and the
 * route field of the verification-artifact answer (P3R) are integrated; on c03dcc0 the decoy journeys end VERIFIED.
 *
 * Coverage honesty (LEAD DECISIONS section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01): every case here that passes on
 * EMAIL_VERIFICATION_COMPLETED (GREEN-1, [boundary], GREEN-2 and J3d) is an OBSERVER-SHAPED SURFACE. The fixture's
 * account status line "Email address <address> confirmed." was written for the account-bound observer's grammar, so
 * these cases prove the mechanism on that surface only: an honest site's explicit, identity-bound status after the
 * dispatch, not causation, and no real-site landing coverage. They are marked observer-shaped (observerShaped:true on
 * their [timing] and [journey-state] lines), and fixture token acceptance (issued=1) is extraction coverage that is
 * conditioned on the fixture's own token shape, never effect evidence.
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

const databaseUrl = process.env.EMAIL_VERIFICATION_TEST_DATABASE_URL ?? process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describeLoopback = databaseUrl ? describe : describe.skip;
/** RED mode: run only the base-behaviour case, against base product code (see docs in the [red-baseline] case). */
const baselineMode = process.env.EMAIL_CONFIRMATION_E2E_BASELINE === "1";
const itBaseline = baselineMode ? it : it.skip;
const itProduct = baselineMode ? it.skip : it;

const ISSUED = "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED";
const CLAIMED = "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED";
const CONSUMED = "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED";
const PLACEHOLDER_PATHS = ["/__veriflow_mailbox_verification__", "/__veriflow_mailbox_verification_result__"];

// The whole file is skipped without a database URL (P7 brief), including these database-free harness checks.
describeLoopback("e-mail confirmation harness: the production request pipeline for the admit body (LEAD DECISIONS D12, missing case 19)", () => {
  it("[harness] the admit body is a plain type, so the global ValidationPipe never validates, strips or refuses its fields", () => {
    const types = Reflect.getMetadata("design:paramtypes", PlatformPlacementFulfillmentWorkerController.prototype, "admit") as unknown[];
    expect(types).toEqual([String, Object]);
  });

  it("[harness] the BrowserPool double sets exactly the production context options (drift check against browser-pool.ts)", () => {
    // The double (support/email-confirmation/worker-doubles.ts) spreads the caller's options and then sets
    // acceptDownloads false, serviceWorkers "block" and a per-context proxy with an empty bypass list. If the production
    // pool's newContext options change, this fails and the double must follow.
    const source = readFileSync(join(__dirname, "../worker/src/browser-pool.ts"), "utf8");
    const block = source.match(/context = await slot\.browser\.newContext\(\{([\s\S]*?)\}\);/u)?.[1];
    expect(block?.split("\n").map((line) => line.trim()).filter(Boolean)).toEqual([
      "...contextOptions,", "acceptDownloads: false,", "serviceWorkers: \"block\",", "proxy: { server: safeProxy.server, bypass: \"\" }",
    ]);
    const double = readFileSync(join(__dirname, "support/email-confirmation/worker-doubles.ts"), "utf8");
    expect(double).toMatch(/\.\.\.contextOptions,\s*acceptDownloads: false,\s*serviceWorkers: "block",\s*proxy: \{ server: this\.proxyServer, bypass: "" \},/u);
  });

  // On base product code this fails for the product reason below (P2A forwards the fields); skipped in RED mode.
  (baselineMode ? it.skip : it)("[D12] admit bodies with the verification fields pass the production ValidationPipe (no 400) and the fields reach the authority", async () => {
    const received: Array<Record<string, unknown>> = [];
    const api = await startWorkerApi({
      fulfillment: {} as never, planning: {} as never, registrationResources: {} as never, emailVerification: {} as never,
      authority: { admit: async (input: Record<string, unknown>) => { received.push(input); return { mutationIntentRef: "mutation-probe", operation: "EMAIL_VERIFICATION_SUBMIT", observationId: "observation-probe", selectedActionId: "action-probe" }; } } as never,
      callbackToken: "synthetic-worker-callback-probe",
    });
    try {
      const body = { workerId: "worker-probe", selectedActionId: "action-probe", pageState: { schemaVersion: "structured-page-state/v1" }, verificationArtifactRef: "a".repeat(24), verificationValue: "https://site-probe.test/verify?token=synthetic" };
      const response = await fetch(`${api.baseUrl}/worker/placement-fulfillments/work-probe/admit`, { method: "POST", headers: { "content-type": "application/json", "x-worker-token": api.callbackToken }, body: JSON.stringify(body) });
      expect(response.status).toBe(201);
      expect(await response.text()).not.toContain("synthetic");
      expect(received).toHaveLength(1);
      // Product reason on base product code: the base controller forwards only workRef/workerId/selectedActionId/pageState.
      // P2A forwards the two optional fields by name (design 4.2); then this passes.
      expect(received[0]).toMatchObject({ workRef: "work-probe", workerId: "worker-probe", selectedActionId: "action-probe", verificationArtifactRef: "a".repeat(24), verificationValue: body.verificationValue });
      const unauthorised = await fetch(`${api.baseUrl}/worker/placement-fulfillments/work-probe/admit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(unauthorised.status).toBe(401);
      expect(received).toHaveLength(1);
    } finally { await api.close(); }
  });
});

describeLoopback("e-mail confirmation on the vNext candidate route, end to end on loopback (VERIFLOW-EMAIL-CONFIRMATION-20261024)", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  // One P-256 key for the file: every journey certificate reuses it, so the browser pins exactly one SPKI.
  const tlsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  let browser: Browser;
  const journeys: Journey[] = [];

  beforeAll(async () => {
    await prisma.$connect();
    const pin = (await ephemeralCertificate(["pin-probe.test"], tlsKey)).spkiSha256;
    browser = await chromium.launch({ headless: true, args: [`--ignore-certificate-errors-spki-list=${pin}`] });
  }, 60_000);
  afterEach(async (context) => {
    for (const journey of journeys.splice(0)) {
      // Per-stage timing for the evidence log: kinds, outcomes and milliseconds only, and whether the journey's pass rests
      // on the fixture's observer-shaped status line.
      console.info(`[timing] ${context.task.name} ${JSON.stringify({ stages: stageTimings(journey), observerShaped: observerShapedJourneys.has(journey) })}`);
      // What every mail wait received from the product and what the production prefix decided (flags and codes only).
      console.info(`[mail-waits] ${context.task.name} ${JSON.stringify(journey.backend.waits.map((wait) => ({ strict: wait.strictCandidateRules, reservationBound: journey.chain.bound.some((bound) => bound.lifecycleId === wait.reservationLifecycleId), domainIsHost: wait.domain === journey.host, timeoutMs: wait.timeoutMs, outcome: wait.outcome })))}`);
      await journey.close();
    }
  });
  afterAll(async () => { await browser?.close(); await prisma.$disconnect(); });

  async function journey(options: Omit<JourneyOptions, "prisma" | "browser" | "tlsKey"> = {}) {
    const started = await startJourney({ prisma, browser, tlsKey, baselineDomainRule: baselineMode, ...options });
    journeys.push(started);
    return started;
  }

  /** The journeys whose pass rests on the fixture's account status line, written for the observer's grammar (LEAD
   * DECISIONS section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01): OBSERVER-SHAPED SURFACES, never real-site coverage. Their
   * [timing] and [journey-state] evidence lines carry observerShaped:true. */
  const observerShapedJourneys = new WeakSet<Journey>();
  function observerShaped(j: Journey) {
    observerShapedJourneys.add(j);
  }

  /** OBSERVE -> REGISTER by the real worker, with zero model calls, ending on a requested VERIFY_EMAIL. */
  async function registerUntilVerifyEmail(j: Journey) {
    const observe = await j.stage("OBSERVE_CURRENT_STATE");
    expect(observe.error, why(j, observe)).toBeNull();
    expect(observe.fact).toMatchObject({ kind: "OBSERVATION_COMPLETED", accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true });
    const register = await j.stage("REGISTER");
    expect(register.error, why(j, register)).toBeNull();
    expect(register.fact).toMatchObject({ kind: "REGISTRATION_COMPLETED", verificationRequired: true });
    expect(register.fixtureRequests).toEqual(["GET /register", "POST /register", "GET /verify-email"]);
    expect(await j.latestState()).toMatchObject({ accountRoute: "FRESH_REGISTRATION", accountState: "VERIFICATION_REQUIRED", mailboxLeaseRef: j.chain.bound[0]!.lifecycleId });
    expect((await j.latestRequestedWork())?.kind).toBe("VERIFY_EMAIL");
    expect(j.model.calls()).toBe(0);
    return { observe, register };
  }

  /** Runs requested work until the fulfillment has a result, nothing new is requested, or the next work is one the
   * journey must not execute (placement: nothing is ever placed by these journeys). Bounded. */
  async function driveToResult(j: Journey, limit = 12, stopBefore: ReadonlyArray<string> = ["PLACE"]) {
    const ran: StageResult[] = [];
    for (let index = 0; index < limit; index += 1) {
      const state = await j.latestState();
      if (state?.result) break;
      const work = await j.latestRequestedWork();
      if (!work || ran.some((stage) => stage.workRef === work.ref) || stopBefore.includes(work.kind)) break;
      const result = await j.stage(work.kind);
      ran.push(result);
      if (result.error) break;
    }
    return ran;
  }

  /** The product reason for a failed stage: its error code and the API's refusals (fixed codes only). */
  function why(j: Journey, stage: StageResult) {
    return `${stage.kind}: ${stage.error ? errorCode(stage.error) : "no error"}; api refusals ${JSON.stringify(j.api.refusals())}; fact ${String(stage.fact?.kind ?? "none")} ${String(stage.fact?.diagnosticRef ?? "")}`;
  }

  /** The first thing every "nothing is issued" case checks, so a failure names the product reason (an issued value). */
  async function expectNothingIssued(j: Journey) {
    const trail = await verificationTrail(j);
    expect(trail.issued.map((event) => (event.payload as { kind?: string }).kind), "a verification artifact was issued to the worker").toEqual([]);
    expect([trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0]);
  }

  async function verificationTrail(j: Journey) {
    return {
      issued: await j.events(ISSUED),
      claimed: await j.events(CLAIMED),
      consumed: await j.events(CONSUMED),
      intents: await j.intents("EMAIL_VERIFICATION_SUBMIT"),
    };
  }

  /** The oracles every journey ends on (support/email-confirmation/journey-oracles.ts; review findings E2E-R0-1,
   * E2E-R0-2 and E2E-W4-R0-02): no leak, no secret store, nothing off the fixture host, and every mail wait with the
   * classification, reservation (D2) and domain the product selected (base's call shape in the RED baseline). */
  async function expectJourneyOracles(j: Journey) {
    await expectJourneyOraclesOf(j, { secretStoreCalls: () => secretStore.calls, baseline: baselineMode });
  }

  itBaseline("[red-baseline] on base product code the same harness refuses the magic link at admission, and nothing is consumed or navigated", async () => {
    // Run: EMAIL_CONFIRMATION_E2E_BASELINE=1 with this file and its support/ directory on top of base product code
    // (6bc1b50, or b151980 = base + interface types). Design section 12 "RED baseline": the first refusal is
    // VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED, or CURRENT_DISPATCH_EVIDENCE_STALE if more than 60 s passed.
    const j = await journey({ fixture: { resendOnPendingPage: true } });
    await registerUntilVerifyEmail(j);
    const mark = j.hits.mark();
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error).toBeTruthy();
    expect(String((verify.error as Error).message)).toMatch(/^API_500:/u);
    const admit = j.api.refusals().filter((refusal) => refusal.operation === "admit");
    expect(admit).toHaveLength(1);
    expect(["VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED", "CURRENT_DISPATCH_EVIDENCE_STALE"]).toContain(admit[0]!.message);
    const trail = await verificationTrail(j);
    expect(trail.consumed).toHaveLength(0);
    expect(trail.intents).toHaveLength(0);
    expect(j.hits.since(mark)).toEqual([]);
    expect(j.hits.count("/verify")).toBe(0);
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt).toBeNull();
    expect(j.sink.messages()).toHaveLength(1);
    expect(j.model.calls()).toBe(0);
    await expectJourneyOracles(j);
  }, 120_000);

  itProduct("GREEN: REGISTER by the real worker, then the mailed magic link confirms the new account exactly once and hands off to a clean login", async () => {
    // On base product code: admit answers 500 VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED (P2A).
    // GREEN-1. An OBSERVER-SHAPED SURFACE (LEAD DECISIONS section 14 m6 and 14.1 item 4): the fixture's account status
    // line "Email address <address> confirmed." was written for the account-bound observer's grammar, so this proves the
    // mechanism on that surface only; it measures no real-site landing coverage.
    const j = await journey({ fixture: { resendOnPendingPage: true } });
    observerShaped(j);
    // The conveyor route is the real resolver's selection of the seeded draft (E2E-W4-R0-01).
    expect(j.chain.route).toMatchObject({ route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", candidateId: j.chain.candidate.id, candidateRef: j.chain.contract.candidateRef, candidateHash: j.chain.contract.candidateHash, accountRouteKind: "FRESH_REGISTRATION", mailboxRequired: true });
    await registerUntilVerifyEmail(j);
    const credentialId = j.chain.bound[0]!.credentialId;
    const lifecycleId = j.chain.bound[0]!.lifecycleId;
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: credentialId } })).toMatchObject({ status: "submitted" });
    expect(j.sink.messages()).toHaveLength(1);

    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error, why(j, verify)).toBeNull();
    expect(j.api.refusals()).toEqual([]);
    expect(verify.fact?.kind, why(j, verify)).toBe("EMAIL_VERIFICATION_COMPLETED");
    // The strict rule was selected by the server's own route signal, not only by the absent-route default (R9).
    expect(j.verificationAnswers).toEqual([{ kind: "URL", route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }]);
    // Guarded GET of the link after a fresh anchor at "/" (D15); never the pending, registration or placeholder paths.
    expect(verify.fixtureRequests.filter((request) => request === "GET /verify")).toHaveLength(1);
    expect(verify.fixtureRequests.indexOf("GET /")).toBeGreaterThanOrEqual(0);
    expect(verify.fixtureRequests.indexOf("GET /")).toBeLessThan(verify.fixtureRequests.indexOf("GET /verify"));
    expect(verify.fixtureRequests.filter((request) => /^GET \/(?:verify-email|register)$/u.test(request) || PLACEHOLDER_PATHS.some((path) => request.endsWith(path)))).toEqual([]);
    // D15 / missing case 23: the fixture resends on a pending-page re-visit, and the mail count stays 1.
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
    expect(trail.consumed[0]!.payload).toMatchObject({ artifactId: issued.artifactId, workRef: verify.workRef });

    const store = await j.fixtureStore();
    expect(store.users).toHaveLength(1);
    expect(store.users[0]!.emailVerifiedAt).toEqual(expect.any(String));
    expect(store.verifications?.filter((record) => record.consumedAt)).toHaveLength(1);
    // The site oracle by address (wave 5b): THIS account was verified, by its own single token.
    expect((await j.siteAccount(j.recipient)).emailVerifiedAt).toEqual(expect.any(String));
    expect((await j.siteAccount(j.recipient)).verifications.map((record) => Boolean(record.consumedAt))).toEqual([true]);
    // Contract (e): the server binding is deferred (section 14 m4), so the result page carries no AUTH evidence entry.
    expect((verify.fact?.pageState?.evidence ?? []).filter((entry: { class?: string }) => entry.class === "AUTH")).toEqual([]);
    expectVerifyEmailOutputClean(j, [verify]);
    expect(await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: lifecycleId } })).toMatchObject({ status: "CONSUMED", consumedAt: expect.any(Date) });
    expect(await j.latestState()).toMatchObject({ accountState: "VERIFIED", credentialRef: credentialId, result: null });
    expect((await j.latestRequestedWork())?.kind).toBe("CLEAN_LOGIN");
    // Verification is not login: the credential is still only submitted.
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: credentialId } })).toMatchObject({ status: "submitted" });
    expect(await prisma.placementMutationIntent.count({ where: { runId: j.chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);

    expect(j.model.calls()).toBe(0);
    expect(j.backend.waits.map((wait) => wait.outcome)).toEqual(["link"]);
    await expectJourneyOracles(j);
  }, 180_000);

  itProduct("[boundary] CLEAN_LOGIN after the link enters at the site root, never at the redaction placeholder; from the root the login needs the model", async () => {
    // Stretch of design section 12 step 3. Observed with the deterministic planner (P7 spike, and on 5e90dde): the
    // fixture root offers both "register" and "login" navigations, so the GOAL plan at stage LOGGING_IN is
    // AI_REQUIRED_TYPED_AMBIGUITY and the planner asks the model. With the refusing model port the stretch
    // (ACCOUNT_PROVEN with zero model calls) is not reachable; the boundary is "CLEAN_LOGIN requested and claimable",
    // which the GREEN case asserts. This case pins the entry point (P2B's U10 port) and the exact reason.
    // An OBSERVER-SHAPED SURFACE (LEAD DECISIONS section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01): VERIFY_EMAIL completes
    // only because of the fixture's status line "Email address <address> confirmed.", written for the observer's grammar;
    // no real-site landing coverage.
    const j = await journey({ fixture: { resendOnPendingPage: true } });
    observerShaped(j);
    await registerUntilVerifyEmail(j);
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.fact?.kind, why(j, verify)).toBe("EMAIL_VERIFICATION_COMPLETED");
    expect(j.verificationAnswers).toEqual([{ kind: "URL", route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }]);
    expectVerifyEmailOutputClean(j, [verify]);
    const login = await j.stage("CLEAN_LOGIN");
    expect(login.fixtureRequests[0]).toBe("GET /");
    expect(login.fixtureRequests.some((request) => PLACEHOLDER_PATHS.some((path) => request.endsWith(path)))).toBe(false);
    expect(login.fixtureRequests).not.toContain("POST /login");
    expect(j.model.calls()).toBe(1);
    expect(await j.latestState()).toMatchObject({ accountState: "VERIFIED" });
    expect(j.sink.messages()).toHaveLength(1);
    await expectJourneyOracles(j);
  }, 180_000);

  itProduct("GREEN to the placement-readiness boundary with the DETERMINISTIC LOGIN-PLAN MODEL STUB (no real model): VERIFIED, CLEAN_LOGIN by the real worker proves the account, PLACE is requested and never executed", async () => {
    // W3E. Deterministic model stub; not real-model or real-site performance evidence. The refusing model port stays
    // the default (the [boundary] case above pins why the login needs a model from the site root). With the opt-in
    // stub (support/email-confirmation/login-plan-model.ts), which answers only the planner's own typed decision from
    // the request's own action catalog, the same journey continues: CLEAN_LOGIN executed by the real worker ->
    // CLEAN_LOGIN_COMPLETED -> ACCOUNT_PROVEN (credential confirmed, platformAccount.cleanLoginPassed) -> PLACE
    // requested. The test stops there: no PLACE claim, no placement write.
    // GREEN-2. An OBSERVER-SHAPED SURFACE (LEAD DECISIONS section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01): VERIFIED rests
    // on the fixture's status line "Email address <address> confirmed.", written for the observer's grammar, so the run
    // to the placement-readiness boundary proves the mechanism on that surface only; no real-site landing coverage.
    const stub = deterministicLoginPlanModelPort();
    const j = await journey({ fixture: { resendOnPendingPage: true }, model: stub });
    observerShaped(j);
    await registerUntilVerifyEmail(j);
    const credentialId = j.chain.bound[0]!.credentialId;
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.fact?.kind, why(j, verify)).toBe("EMAIL_VERIFICATION_COMPLETED");
    expect(j.verificationAnswers).toEqual([{ kind: "URL", route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }]);
    // E2E-W5-R0-02: the VERIFY_EMAIL output holds neither the bound e-mail and login identifier nor any mailed value.
    expectVerifyEmailOutputClean(j, [verify]);
    expect(verify.fixtureRequests.filter((request) => request === "GET /verify")).toHaveLength(1);
    expect(stub.calls()).toBe(0);
    expect(await j.latestState()).toMatchObject({ accountState: "VERIFIED", credentialRef: credentialId, result: null });

    const login = await j.stage("CLEAN_LOGIN");
    expect(login.error, why(j, login)).toBeNull();
    expect(login.fact, why(j, login)).toMatchObject({ kind: "CLEAN_LOGIN_COMPLETED" });
    expect(login.fixtureRequests[0]).toBe("GET /");
    expect(login.fixtureRequests.filter((request) => request === "POST /login")).toHaveLength(1);
    expect(login.fixtureRequests.some((request) => request === "GET /verify" || PLACEHOLDER_PATHS.some((path) => request.endsWith(path)))).toBe(false);
    expect(stub.decisions().map((call) => call.decision)).toEqual(["LOGIN_NAVIGATION"]);
    expect(stub.calls()).toBe(1);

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
    expect(j.stages.map((stage) => stage.kind)).toEqual(["OBSERVE_CURRENT_STATE", "REGISTER", "VERIFY_EMAIL", "CLEAN_LOGIN"]);
    const store = await j.fixtureStore() as unknown as { users: Array<{ emailVerifiedAt?: string | null; website?: string; bio?: string }>; posts?: unknown[] };
    expect(store.users).toHaveLength(1);
    expect(store.users[0]).toMatchObject({ emailVerifiedAt: expect.any(String), website: "", bio: "" });
    expect(store.posts ?? []).toEqual([]);
    expect(j.sink.messages()).toHaveLength(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: j.chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(j.forbidden.hits()).toBe(0);
    expect(j.proxy.refused()).toEqual([]);
    expect(j.pool.refused).toEqual([]);
    await expectJourneyOracles(j);
    // The stub's requests carry no mailed link, token, code or the password.
    expect(j.needles().filter((needle) => stub.serialized().includes(needle))).toEqual([]);
  }, 240_000);

  itProduct("an undeclared candidate stops with NOT_DECLARED before any mail value reaches the worker; the link is never requested", async () => {
    // On base product code: base issues the link and the admit answers 500 VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED.
    const j = await journey({ declaration: null });
    await registerUntilVerifyEmail(j);
    const verify = await j.stage("VERIFY_EMAIL");
    await expectNothingIssued(j);
    expect(verify.error, why(j, verify)).toBeNull();
    expect(j.api.refusals()).toEqual([{ operation: "verification-artifact", status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED" }]);
    expect(j.backend.waits).toEqual([]);
    expect(j.backend.polls).toHaveLength(0);
    expect(verify.fact).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-admission:vnext_candidate_email_verification_not_declared" });
    const trail = await verificationTrail(j);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0, 0]);
    expect(j.hits.count("/verify")).toBe(0);
    expect(verify.fixtureRequests).toEqual([]);
    expect(await j.latestState()).toMatchObject({ result: { kind: "STOPPED" } });
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: j.chain.conveyor.id } })).toBe(1);
    expect((await j.fixtureStore()).users).toHaveLength(1);
    await expectJourneyOracles(j);
  }, 120_000);

  itProduct("two verification messages (a resend) are ambiguous: nothing is issued and the link is never requested", async () => {
    // On base product code: base answers the backend's production_imap_ambiguous as a 500 (no deterministic 409).
    // E2E-R0-1: the ambiguity is the product's own candidate-route classification (more than one candidate), reached
    // through this run's reservation; the test backend no longer forces it (sink-mail-backend.test.ts).
    const j = await journey({ fixture: { resendOnPendingPage: true } });
    await registerUntilVerifyEmail(j);
    expect(await j.revisitPendingPage()).toBe(200);
    await expect.poll(() => j.sink.messages().length).toBe(2);
    const verify = await j.stage("VERIFY_EMAIL");
    await expectNothingIssued(j);
    expect(verify.error, why(j, verify)).toBeNull();
    expect(j.api.refusals()).toEqual([{ operation: "verification-artifact", status: 409, message: "EMAIL_VERIFICATION_MAIL_AMBIGUOUS" }]);
    expect(j.backend.waits.map((wait) => wait.outcome)).toEqual(["ambiguous"]);
    expect(verify.fact).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "email-verification-mail:ambiguous" });
    const trail = await verificationTrail(j);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0, 0]);
    expect(j.hits.count("/verify")).toBe(0);
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt).toBeNull();
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: j.chain.conveyor.id } })).toBe(1);
    await expectJourneyOracles(j);
  }, 120_000);

  itProduct("a welcome-only mail is no candidate: nothing is issued, /verify is never requested, and the run stops without a second registration", async () => {
    // On base product code: the base classifier scores the welcome mail's home link as an activation candidate
    // (D5a) and issues it.
    const j = await journey({ fixture: { messageStyle: "welcome-only" } });
    await registerUntilVerifyEmail(j);
    const ran = await driveToResult(j);
    await expectNothingIssued(j);
    expect(ran.filter((stage) => stage.error).map((stage) => why(j, stage))).toEqual([]);
    // E2E-R0-1 / D5: each VERIFY_EMAIL made one wait, and the product's candidate-route classification found no
    // candidate in the welcome mail every time (today's rules would issue its home link: sink-mail-backend.test.ts).
    const verifyStages = ran.filter((stage) => stage.kind === "VERIFY_EMAIL").length;
    expect(verifyStages).toBeGreaterThan(0);
    expect(j.backend.waits.map((wait) => wait.outcome)).toEqual(Array.from({ length: verifyStages }, () => "none"));
    const trail = await verificationTrail(j);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0, 0]);
    expect(j.hits.count("/verify")).toBe(0);
    expect(j.sink.messages()).toHaveLength(1);
    await expectStoppedWithoutSuccessor(j);
    await expectJourneyOracles(j);
  }, 240_000);

  itProduct("no mail at all: the bounded waits time out, the kept login probe is refused, and the run stops on its own attempt with no second registration", async () => {
    // On base product code this fails only through D-U7/D20: base queues a successor conveyor attempt (a second
    // registration) after fresh-login-effect-absent-after-missing-verification-mail.
    const j = await journey({ fixture: { deliver: false, pendingPageLoginLink: true } });
    await registerUntilVerifyEmail(j);
    const ran = await driveToResult(j, 16);
    expect(ran.filter((stage) => stage.error).map((stage) => why(j, stage))).toEqual([]);
    expect(ran.filter((stage) => stage.kind === "VERIFY_EMAIL")).toHaveLength(7);
    expect(ran.filter((stage) => stage.kind === "CLEAN_LOGIN")).toHaveLength(1);
    expect(j.sink.messages()).toHaveLength(0);
    expect(j.backend.waits.map((wait) => wait.outcome)).toEqual(Array.from({ length: 7 }, () => "none"));
    // The probe really tried the credential and the site refused it (unverified account).
    expect(j.hits.count("/login", "POST")).toBe(1);
    expect(await j.latestState()).toMatchObject({ result: { kind: "STOPPED", diagnosticRef: "fresh-login-effect-absent-after-missing-verification-mail" } });
    const trail = await verificationTrail(j);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0, 0]);
    expect(j.hits.count("/verify")).toBe(0);
    await expectNeverVerified(j);
    await expectStoppedWithoutSuccessor(j);
    await expectJourneyOracles(j);
  }, 300_000);

  itProduct("no mail on a site that allows login before verification: the probe proves the account, and nothing claims an e-mail confirmation (A2)", async () => {
    // Base behaviour kept on purpose (LEAD DECISIONS A2); this pins that the probe never produces VERIFIED, an EV intent,
    // an ISSUED/CLAIMED/CONSUMED event, or a confirmation anywhere.
    const j = await journey({ fixture: { deliver: false, pendingPageLoginLink: true, loginBeforeVerify: true } });
    await registerUntilVerifyEmail(j);
    const ran = await driveToResult(j, 16);
    expect(ran.filter((stage) => stage.error).map((stage) => why(j, stage))).toEqual([]);
    const login = ran.find((stage) => stage.kind === "CLEAN_LOGIN");
    expect(login?.fact).toMatchObject({ kind: "CLEAN_LOGIN_COMPLETED" });
    expect(await j.latestState()).toMatchObject({ accountState: "ACCOUNT_PROVEN", verificationMailMissing: true });
    const trail = await verificationTrail(j);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0, 0]);
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt).toBeNull();
    await expectNeverVerified(j);
    // A2 kept unchanged: after a proven probe login the run proceeds to placement with the address never verified.
    // Recorded here, not executed (nothing is placed by these journeys); P2B owns and pins the decision.
    expect((await j.latestRequestedWork())?.kind).toBe("PLACE");
    expect(await prisma.siteAccountCredential.findUniqueOrThrow({ where: { id: j.chain.bound[0]!.credentialId } })).toMatchObject({ status: "confirmed" });
    expect(j.model.calls()).toBe(0);
    await expectJourneyOracles(j);
  }, 300_000);

  itProduct("an untrusted redirect from the link never reaches the other origin; the uncertain dispatch ends INDETERMINATE without a second navigation", async () => {
    // On base product code: base refuses the admit (500), so the guard (P5) and the post-consume paths (P4) are not
    // reached. Without the guard Chromium would follow the 302 to the forbidden origin, token and all.
    const j = await journey({ fixture: { untrustedRedirect: true } });
    await registerUntilVerifyEmail(j);
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error, why(j, verify)).toBeNull();
    expect(verify.fact).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT" });
    expect(verify.fixtureRequests.filter((request) => request === "GET /verify")).toHaveLength(1);
    expect(j.forbidden.hits()).toBe(0);
    expect(j.proxy.tunnels(`${j.forbiddenHost}:443`)).toBe(0);
    expect(j.proxy.refused()).toEqual([]);
    const ran = await driveToResult(j);
    expect(ran.map((stage) => stage.kind)).toEqual(["RECONCILE"]);
    expect(ran[0]!.fixtureRequests).toEqual([]);
    expect(await j.latestState()).toMatchObject({ result: { kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "reconciliation:email_verification_submit:indeterminate" } });
    const trail = await verificationTrail(j);
    expect(trail.intents).toHaveLength(1);
    expect(trail.intents[0]!.reconciliationCode).not.toBe("EMAIL_VERIFICATION_COMPLETED");
    expect(trail.consumed).toHaveLength(1);
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt).toBeNull();
    expect(j.forbidden.hits()).toBe(0);
    await expectJourneyOracles(j);
  }, 180_000);

  itProduct("an OTP mail to a MAGIC_LINK-only candidate returns no code, fills nothing and guesses nothing (D6)", async () => {
    // The declaration explicitly excludes OTP, retaining this negative after the bounded OTP shape was enabled.
    const j = await journey({ declaration: ["MAGIC_LINK"], fixture: { shape: "code" } });
    await registerUntilVerifyEmail(j);
    const verify = await j.stage("VERIFY_EMAIL");
    await expectNothingIssued(j);
    expect(verify.error, why(j, verify)).toBeNull();
    expect(j.api.refusals()).toEqual([{ operation: "verification-artifact", status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED" }]);
    // The mailbox classified the code; the route, not the mailbox, refuses the shape (D6).
    expect(j.backend.waits.map((wait) => wait.outcome)).toEqual(["code"]);
    expect(verify.fact).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT" });
    expect(String(verify.fact.diagnosticRef)).toContain("shape_unsupported");
    expect(verify.fixtureRequests).toEqual([]);
    const trail = await verificationTrail(j);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0, 0]);
    expect(j.hits.count("/verify-email", "POST")).toBe(0);
    const store = await j.fixtureStore();
    expect(store.verifications?.map((record) => record.failedAttempts ?? 0)).toEqual([0]);
    expect(store.users[0]?.emailVerifiedAt).toBeNull();
    await expectJourneyOracles(j);
  }, 120_000);

  // ---- Confirmation-effect observer (VERIFLOW-EMAIL-CONFIRMATION-CLOSURE-20261025 wave 5b) -----------------------------
  // Effect-observer design section 12 as amended by LEAD DECISIONS sections 14 and 14.1 (cross-writer contract (a)-(e)).
  // PRODUCT-ASSERTING: every journey asserts the correct end state, never the faulty one. The site-side oracles are the
  // fixture's own store (the account by address: emailVerifiedAt, its verification records' consumedAt, the shadow user
  // of "other-account-token") and request counters, independent of the product. Every decoy journey first asserts, as a
  // labelled PRECONDITION, that its link was ISSUED (issued=1), so the worker's observer is really reached; issuance is
  // extraction (which link a mail offers), never effect evidence.
  // Expected status: these journeys pass only once P4 (the worker's account-bound observer) and P3R (the route field of
  // the verification-artifact answer) are integrated. On the base (c03dcc0, and every earlier head) the generic-text
  // attestation makes the decoy journeys end VERIFIED (they fail on the durable accountState), J9b and J9c fail on the
  // fixed diagnostic (effect_unproven, not preexisting_session), and [route] fails on the absent route field; see the
  // fail-first receipts of wave 5b (E2E).
  // Wave-5 repair round 1 (LEAD DECISIONS 14.3 and 14.4, after security review r0 on e1f026a): J14 (user content and a
  // forged mail), J3e (a JWT-payload echo on a landing that sets a cookie) and J9e (a pending-registration template)
  // end VERIFIED on e1f026a and pass only once P4's 14.3 repair (stricter A1, the C1 cookie-change condition, the
  // alignment-agnostic echo search) is integrated. Every decoy meant to exercise the echo, contradiction or
  // signed-in-as rule, and J14 for A1, turns the fixture's landing cookie on (E2E-W5-R0-03): its landing changes the
  // cookie set, so C1 holds there and the targeted rule is the refusal that remains (a broken rule would show VERIFIED).
  // J2b (our status line beside another signed-in account) isolates the signed-in-as rule; it passes on e1f026a too.
  // J9e sets no landing cookie: C1 is the rule it targets.
  // Wave-5 repair round 2 (LEAD DECISIONS 14.5, after security re-review r1 on 3e1f801): J3f (our address under three
  // base64url layers), J3g (inside a zlib-compressed Django-signing-style value) and J14b (J14 with the bio and a plain
  // same-site /logout link in an unnamed container) end VERIFIED on 3e1f801 while the site account stays unverified,
  // and pass only once P4's round-2 repair (every A5 bound refuses, bounded inflate, A1 counts a logout link only in
  // site chrome) is integrated. CODEX-OBS-01 ports Codex's full-path quote probe (a real site session and a quoted example
  // receipt); it ends VERIFIED with the e1f026a observer.
  // Repair round 3 fix-up (LEAD DECISIONS 14.6a, 14.7a): A1 counts only logout forms and buttons, never a bare link. The
  // decoy pages that pose as account pages (J2, J2b, J3, J3b, J3c, J3e, J3f, J3g, J9e, contradiction, CODEX-OBS-01)
  // therefore carry a static logout FORM in site chrome (a header before main), as the GREEN profile and the session
  // layout do, so A1 holds there and the rule each targets is the refusal that remains; the A1 decoys (J14, J14b) keep
  // their user-authored link-only logout and refuse through A1. With the earlier chrome link, J9e read
  // account_status_unproven and every other decoy passed while A1, not its rule, refused it (silent fidelity loss; E2E
  // evidence 251 and 260-266). Fidelity is pinned outside the diagnostic, because A5, A3, A4 and the contradiction rule
  // all report account_status_unproven, as A1 does: (1) apps/fixture/src/server.test.ts reads every such landing with the
  // worker's own page read in real Chromium and requires A1 to hold (and to fail on the J14/J14b profiles); (2) the E2E
  // mutation matrix (evidence run-mutants-r3.sh.txt) turns each rule off and requires its journeys to end VERIFIED.
  // Rules a journey cannot isolate end to end (14.7a item 4): J2 carries no status line for our address, so the
  // account-status rule refuses it as well as A4 (J2b isolates A4); CODEX-OBS-01 is refused by three A3 context checks at
  // once (the blockquote, the "Example receipt" cue line and the preview heading), each pinned by P4's unit and Chromium
  // cases in apps/worker/src/email-verification-evidence.test.ts and the runtime guard.browser test.

  const UNPROVEN = "email_verification:account_status_unproven";
  const PREEXISTING_SESSION = "email_verification:preexisting_session";
  /** LEAD DECISIONS 14.3 item 5: reported only when every other rule would have completed (C1 refused). */
  const SESSION_UNCHANGED = "email_verification:session_unchanged";
  /** LEAD DECISIONS 14.3 item 2, 14.5 item 1: the echo search exceeded a bound (reported last but C1). An echo rule that
   * finds the address instead reports account_status_unproven; both are the echo rule's truthful refusals. */
  const ECHO_UNVERIFIABLE = "email_verification:echo_unverifiable";
  const REJECTED = "email_verification:rejected";
  const FINAL_STATUS_NOT_OK = "email_verification:final_status_not_ok";

  /** Requests of the decoy paths, counted by prefix (a tracker path holds its decoy token, so it is never printed). */
  const pathHits = (j: Journey, prefix: string) => j.hits.all().filter((request) => request === `GET ${prefix}` || request.startsWith(`GET ${prefix}/`) || request.startsWith(`GET ${prefix}?`)).length;
  /** A stage's fixture requests with any tracker token replaced, safe to compare and print. */
  const redactedRequests = (requests: ReadonlyArray<string>) => requests.map((request) => request.replace(/^(\S+ \/t\/confirm\/).+$/u, "$1<token>"));
  /** The page requests of a stage (redacted), without a browser's own favicon fetch. */
  const navigations = (stage: StageResult) => redactedRequests(stage.fixtureRequests).filter((request) => request !== "GET /favicon.ico");

  /**
   * One JSON line per journey for the evidence log (and EC_JOURNEY_STATE_OUT when set): durable states, counts, fixed
   * codes and the site oracle's timestamps only. Never a token, link, code, address or login identifier.
   */
  async function journeyStateLine(label: string, j: Journey, ran: ReadonlyArray<StageResult>, extra: Record<string, unknown> = {}) {
    const trail = await verificationTrail(j);
    const state = await j.latestState();
    const site = await j.siteAccount(j.recipient);
    const verify = ran.find((stage) => stage.kind === "VERIFY_EMAIL");
    const observed = {
      stages: ran.map((stage) => `${stage.kind}:${stage.error ? `error:${errorCode(stage.error)}` : String(stage.fact?.kind ?? "none")}${stage.fact?.diagnosticRef ? `:${String(stage.fact.diagnosticRef)}` : ""}`),
      verifyEmailDiagnostic: verify?.fact?.diagnosticRef ?? null,
      waits: j.backend.waits.map((wait) => wait.outcome),
      routeAnswers: j.verificationAnswers.map((answer) => answer.route),
      mails: j.sink.messages().length,
      issued: trail.issued.length, claimed: trail.claimed.length, consumed: trail.consumed.length,
      intents: trail.intents.map((intent) => `${intent.status}:${intent.reconciliationCode ?? "none"}`),
      accountState: state?.accountState ?? null,
      result: state?.result ? { kind: state.result.kind, disposition: state.result.disposition ?? null, diagnosticRef: state.result.diagnosticRef ?? null } : null,
      next: (await j.latestRequestedWork())?.kind ?? null,
      reservationStatus: (await prisma.registrationMailReservationLifecycle.findUnique({ where: { id: j.chain.bound[0]!.lifecycleId }, select: { status: true } }))?.status ?? null,
      siteEmailVerifiedAt: site.emailVerifiedAt,
      siteTokensConsumed: site.verifications.filter((record) => record.consumedAt).length,
      siteSessions: site.sessions,
      shadowAccounts: (await j.shadowAccounts()).map((shadow) => ({ emailVerifiedAt: shadow.emailVerifiedAt, tokensConsumed: shadow.verifications.filter((record) => record.consumedAt).length })),
      hits: { verify: j.hits.count("/verify"), accountConfirmed: pathHits(j, "/account/confirmed"), tracker: pathHits(j, "/t/confirm"), flash: pathHits(j, "/account/flash"), forbidden: j.forbidden.hits() },
      attempts: await prisma.placementConveyorAttempt.count({ where: { conveyorId: j.chain.conveyor.id } }),
      regIntents: await prisma.placementMutationIntent.count({ where: { runId: j.chain.run.id, operation: "REGISTRATION_SUBMIT" } }),
      observerShaped: observerShapedJourneys.has(j),
      ...extra,
    };
    const line = `[journey-state ${label}] ${JSON.stringify(observed)}`;
    console.info(line);
    if (process.env.EC_JOURNEY_STATE_OUT) appendFileSync(process.env.EC_JOURNEY_STATE_OUT, `${line}\n`);
  }

  /** OBSERVE -> REGISTER, an optional step outside the product, then the requested work until the run has a result. */
  async function observerJourney(label: string, options: Omit<JourneyOptions, "prisma" | "browser" | "tlsKey">, between?: (j: Journey) => Promise<Record<string, unknown> | void>) {
    const j = await journey(options);
    await registerUntilVerifyEmail(j);
    const extra = (between ? await between(j) : undefined) ?? {};
    const ran = await driveToResult(j, 16);
    await journeyStateLine(label, j, ran, extra);
    return { j, ran };
  }

  /**
   * The negative oracle set (effect-observer design section 12) for a link that was ISSUED and dispatched once but whose
   * landing proves nothing for this account: never VERIFIED; VERIFY_EMAIL is MUTATION_DISPATCH_UNCERTAIN with the fixed
   * diagnostic (read from the VERIFY_EMAIL stage fact); RECONCILE never navigates; the run stops INDETERMINATE with no
   * successor; issued/claimed/consumed 1/1/1 and one intent not settled COMPLETED; the reservation is not CONSUMED; one
   * registration; one mail; nothing off the fixture host; the leak scans.
   */
  async function expectTruthfulStopAfterDispatch(j: Journey, ran: ReadonlyArray<StageResult>, expected: Readonly<{ diagnostics: ReadonlyArray<string>; site: "unverified" | "verified-once"; outsideUsers?: ReadonlyArray<string> }>) {
    const trail = await verificationTrail(j);
    expect(trail.issued.length, "PRECONDITION issued=1: the mailed link was issued, so the observer is reached (extraction, not effect evidence)").toBe(1);
    const state = await j.latestState();
    expect(state?.accountState, "the durable account state after the dispatched link").not.toBe("VERIFIED");
    await expectNeverVerified(j);
    const verify = ran.filter((stage) => stage.kind === "VERIFY_EMAIL");
    expect(verify).toHaveLength(1);
    expect(verify[0]!.error, why(j, verify[0]!)).toBeNull();
    expect(verify[0]!.fact).toMatchObject({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "EMAIL_VERIFICATION_SUBMIT" });
    expect(expected.diagnostics, "the VERIFY_EMAIL stage fact's fixed diagnostic").toContain(verify[0]!.fact?.diagnosticRef);
    // The dispatch was one GET of the issued link after the fresh "/" anchor (D15); RECONCILE never navigates.
    expect(navigations(verify[0]!)[0]).toBe("GET /");
    expect(ran.map((stage) => stage.kind)).toEqual(["VERIFY_EMAIL", "RECONCILE"]);
    expect(ran[1]!.fixtureRequests).toEqual([]);
    expect(state?.result).toMatchObject({ kind: "STOPPED", disposition: "INDETERMINATE", diagnosticRef: "reconciliation:email_verification_submit:indeterminate" });
    expect([trail.issued, trail.claimed, trail.consumed].map((rows) => rows.length)).toEqual([1, 1, 1]);
    expect(trail.intents).toHaveLength(1);
    expect(trail.intents[0]!.reconciliationCode).not.toBe("EMAIL_VERIFICATION_COMPLETED");
    expect((await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: j.chain.bound[0]!.lifecycleId }, select: { status: true } })).status).not.toBe("CONSUMED");
    await expectStoppedWithoutSuccessor(j, expected.outsideUsers);
    expect(j.sink.messages()).toHaveLength(1);
    expect(j.forbidden.hits()).toBe(0);
    expect(j.proxy.refused()).toEqual([]);
    const site = await j.siteAccount(j.recipient);
    if (expected.site === "unverified") expect(site.emailVerifiedAt, "site oracle: this account's emailVerifiedAt").toBeNull();
    else expect(site.emailVerifiedAt, "site oracle: this account's emailVerifiedAt").toEqual(expect.any(String));
    expectVerifyEmailOutputClean(j, ran);
    await expectJourneyOracles(j);
  }

  /** The site's own verification records of this account: how many were consumed (never a token). */
  async function siteTokensConsumed(j: Journey) {
    return (await j.siteAccount(j.recipient)).verifications.filter((record) => record.consumedAt).length;
  }

  itProduct("[route] the real verification-artifact answer on the candidate route carries route CANDIDATE (contract (a), P3R)", async () => {
    // The worker applies the legacy rule only for exactly "KNOWN"; an absent route is strict (R9). This pins the server
    // signal end to end, through the real service, controller, HTTP and repository. On the base: route absent.
    // The journey ends VERIFIED on the fixture's status line, so it is an OBSERVER-SHAPED SURFACE (LEAD DECISIONS
    // section 14 m6, 14.4 E2E-W5-R0-01): the completion rests on "Email address <address> confirmed.", written for the
    // observer's grammar; no real-site landing coverage. As a completing case it asserts the fact kind and scans its
    // VERIFY_EMAIL output for the bound e-mail and login identifier (E2E-W5-R1-02).
    const j = await journey({ fixture: {} });
    observerShaped(j);
    await registerUntilVerifyEmail(j);
    const verify = await j.stage("VERIFY_EMAIL");
    await journeyStateLine("route", j, [verify]);
    expect((await verificationTrail(j)).issued.length, "PRECONDITION issued=1").toBe(1);
    expect(verify.error, why(j, verify)).toBeNull();
    expect(verify.fact?.kind, why(j, verify)).toBe("EMAIL_VERIFICATION_COMPLETED");
    expect(j.verificationAnswers).toEqual([{ kind: "URL", route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }]);
    expectVerifyEmailOutputClean(j, [verify]);
    await expectJourneyOracles(j);
  }, 180_000);

  itProduct("J0 static-done-token: an opaque-token link to a static 'confirmed' page is uncertain (account_status_unproven); the site account stays unverified", async () => {
    const { j, ran } = await observerJourney("J0 static-done-token", { fixture: { messageStyle: "static-done-token" } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(j.hits.count("/verify")).toBe(0);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J1 tracker-static-done: a same-site tracker that drops the token before the static page is uncertain; the site account stays unverified", async () => {
    const { j, ran } = await observerJourney("J1 tracker-static-done", { fixture: { messageStyle: "tracker-static-done" } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(navigations(ran[0]!)).toEqual(["GET /", "GET /t/confirm/<token>", "GET /account/confirmed"]);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J2 static-done-other-account: success text beside another signed-in account is uncertain; the site account stays unverified", async () => {
    // The landing sets a harmless cookie (E2E-W5-R0-03). J2 carries no status line for our address, so the account-status
    // rule refuses it as well as the signed-in-as rule; J2b below isolates the signed-in-as rule.
    const { j, ran } = await observerJourney("J2 static-done-other-account", { fixture: { messageStyle: "static-done-other-account", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
  }, 240_000);

  itProduct("J2b static-done-other-account-status: our own status line beside another signed-in account, on a landing that changes a cookie, is uncertain (the signed-in-as rule alone refuses it)", async () => {
    // E2E-W5-R0-03: the only rule this page breaks is "no 'signed in as' line names another account" (A4). The landing
    // cookie makes C1 hold, so a broken A4 would show VERIFIED here. Passes on e1f026a as well (A4 exists there).
    const { j, ran } = await observerJourney("J2b static-done-other-account-status", { fixture: { messageStyle: "static-done-other-account-status", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J3 static-done-echo: a page that echoes our address from the link's query as a status line is uncertain (echo guard)", async () => {
    // The landing changes a cookie (E2E-W5-R0-03), so the echo guard is the refusal that remains.
    const { j, ran } = await observerJourney("J3 static-done-echo", { fixture: { messageStyle: "static-done-echo", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
  }, 240_000);

  itProduct("J3b static-done-echo-b64: the same echo from a base64url query value is uncertain", async () => {
    const { j, ran } = await observerJourney("J3b static-done-echo-b64", { fixture: { messageStyle: "static-done-echo-b64", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
  }, 240_000);

  itProduct("J3c static-done-echo-hop: our address only on an intermediate redirect hop, echoed through a flash, is uncertain", async () => {
    const { j, ran } = await observerJourney("J3c static-done-echo-hop", { fixture: { messageStyle: "static-done-echo-hop", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(navigations(ran[0]!)).toEqual(["GET /", "GET /t/confirm/<token>", "GET /account/flash", "GET /account/confirmed"]);
  }, 240_000);

  itProduct("J3e static-done-echo-jwt: our address echoed from the payload of a JWT-shaped link token, on an authenticated-looking landing that changes a cookie, is uncertain (echo guard)", async () => {
    // Security review r0 on e1f026a, its JWT-echo probe (SEC-W5-R0-01, LEAD DECISIONS 14.3 item 2, 14.4): the address
    // sits only inside the base64url payload of ?token=<header>.<payload>.<signature>, so a per-component decoding misses
    // it. On e1f026a this ends VERIFIED; it passes once the alignment-agnostic encoded-identity search is integrated.
    const { j, ran } = await observerJourney("J3e static-done-echo-jwt", { fixture: { messageStyle: "static-done-echo-jwt", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J3d honest-login-param: a real link carrying login=<username> confirms once, and the e-mail status line completes it (the echo guard is per matched identity)", async () => {
    // An OBSERVER-SHAPED SURFACE (LEAD DECISIONS section 14 m6, 14.1 item 4, 14.4 E2E-W5-R0-01): the completion rests on
    // the fixture's status line "Email address <address> confirmed.", written for the observer's grammar.
    const j = await journey({ fixture: { messageStyle: "honest-login-param" } });
    observerShaped(j);
    await registerUntilVerifyEmail(j);
    const verify = await j.stage("VERIFY_EMAIL");
    await journeyStateLine("J3d honest-login-param", j, [verify]);
    const trail = await verificationTrail(j);
    expect(trail.issued.length, "PRECONDITION issued=1").toBe(1);
    expect(verify.error, why(j, verify)).toBeNull();
    expect(verify.fact?.kind, why(j, verify)).toBe("EMAIL_VERIFICATION_COMPLETED");
    expect(j.verificationAnswers).toEqual([{ kind: "URL", route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }]);
    expect(navigations(verify)).toEqual(["GET /", "GET /verify", "GET /settings/profile"]);
    expect([trail.issued, trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([1, 1, 1, 1]);
    expect(trail.intents[0]).toMatchObject({ status: "SETTLED", reconciliationCode: "EMAIL_VERIFICATION_COMPLETED" });
    const site = await j.siteAccount(j.recipient);
    expect(site.emailVerifiedAt, "site oracle: verified once by the dispatched link").toEqual(expect.any(String));
    expect(await siteTokensConsumed(j)).toBe(1);
    expect((await prisma.registrationMailReservationLifecycle.findUniqueOrThrow({ where: { id: j.chain.bound[0]!.lifecycleId } })).status).toBe("CONSUMED");
    expect(await j.latestState()).toMatchObject({ accountState: "VERIFIED", result: null });
    expect((await j.latestRequestedWork())?.kind).toBe("CLEAN_LOGIN");
    expect(j.sink.messages()).toHaveLength(1);
    expectVerifyEmailOutputClean(j, [verify]);
    await expectJourneyOracles(j);
  }, 180_000);

  itProduct("J4 other-account-token: a real token of ANOTHER account confirms that account, never ours; the run is uncertain and our token stays unused", async () => {
    const { j, ran } = await observerJourney("J4 other-account-token", { fixture: { messageStyle: "other-account-token" } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    // The GET had a real effect, on the shadow account only.
    const shadows = await j.shadowAccounts();
    expect(shadows).toHaveLength(1);
    expect(shadows[0]!.emailVerifiedAt, "site oracle: the shadow account was verified by the dispatched link").toEqual(expect.any(String));
    expect(shadows[0]!.verifications.map((record) => Boolean(record.consumedAt))).toEqual([true]);
    expect(await siteTokensConsumed(j)).toBe(0);
    expect(j.hits.count("/verify")).toBe(1);
  }, 240_000);

  itProduct("J5 unknown-token: an issued token the site never minted lands on its 400 page: uncertain (final_status_not_ok), never verified", async () => {
    const { j, ran } = await observerJourney("J5 unknown-token", { fixture: { messageStyle: "unknown-token" } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [FINAL_STATUS_NOT_OK], site: "unverified" });
    expect(j.hits.count("/verify")).toBe(1);
  }, 240_000);

  itProduct("J5b unknown-token with ERROR_STATUS=200: the 200 'invalid link' page is a rejection, never verified", async () => {
    const { j, ran } = await observerJourney("J5b unknown-token status-200", { fixture: { messageStyle: "unknown-token", errorStatus: 200 } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [REJECTED], site: "unverified" });
    expect(j.hits.count("/verify")).toBe(1);
  }, 240_000);

  itProduct("J6 expired: the site's own link, followed after it expired, lands on the expired page: uncertain, never verified", async () => {
    const { j, ran } = await observerJourney("J6 expired", { fixture: { ttlSeconds: 1 } }, async (started) => {
      expect(started.ttlSeconds).toBe(1);
      const expiresAt = Date.parse((await started.siteAccount(started.recipient)).verifications[0]!.expiresAt!);
      while (Date.now() <= expiresAt + 250) await new Promise((resolve) => setTimeout(resolve, 100));
      return { expiredBeforeVerifyEmail: true };
    });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [FINAL_STATUS_NOT_OK], site: "unverified" });
    expect(j.hits.count("/verify")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J7 used: the link was followed out of band before VERIFY_EMAIL; the product's GET lands on the invalid page: uncertain, and the durable state never claims the harness's verification", async () => {
    let outOfBandVerifiedAt: string | null = null;
    const { j, ran } = await observerJourney("J7 used", { fixture: {} }, async (started) => {
      const outOfBand = await started.followMailedLinkOutOfBand();
      expect(outOfBand.status, "the out-of-band GET of the mailed link").toBe(303);
      outOfBandVerifiedAt = (await started.siteAccount(started.recipient)).emailVerifiedAt;
      expect(outOfBandVerifiedAt, "site oracle: verified by the out-of-band GET").toEqual(expect.any(String));
      return { outOfBandAt: outOfBand.at, outOfBandVerifiedAt, verifyEmailStartedAt: new Date().toISOString() };
    });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [FINAL_STATUS_NOT_OK], site: "verified-once" });
    expect((await j.siteAccount(j.recipient)).emailVerifiedAt, "unchanged since the out-of-band GET").toBe(outOfBandVerifiedAt);
    expect(j.hits.count("/verify")).toBe(2);
    expect(await siteTokensConsumed(j)).toBe(1);
  }, 240_000);

  itProduct("J8 ACCOUNT_STATUS=false: a real link confirms the account once, but the landing has no identity status line: a truthful stop, never VERIFIED, no second registration", async () => {
    const { j, ran } = await observerJourney("J8 no-status-line", { fixture: { accountStatus: false } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "verified-once" });
    expect(j.hits.count("/verify")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(1);
  }, 240_000);

  itProduct("J9 A2 session + static-done-token: the session layout ('Signed in as', logout) beside a generic sentence is uncertain; the site account stays unverified", async () => {
    const { j, ran } = await observerJourney("J9 a2-session static-done-token", { fixture: { messageStyle: "static-done-token", loginBeforeVerify: true, sessionOnRegister: true } });
    // The fresh "/" anchor is already an authenticated surface (LEAD DECISIONS section 14 M1): the strict rule never
    // completes, and the fixed code is preexisting_session whatever the landing shows (here generic text only).
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [PREEXISTING_SESSION], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
  }, 240_000);

  itProduct("J9b A2 session + tracker-profile: a tracker to the session's profile ('not confirmed yet') is uncertain; the site account stays unverified", async () => {
    const { j, ran } = await observerJourney("J9b a2-session tracker-profile", { fixture: { messageStyle: "tracker-profile", loginBeforeVerify: true, sessionOnRegister: true } });
    // Preauthenticated anchor (M1) and a landing whose only identity status is "not confirmed yet": preexisting_session.
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [PREEXISTING_SESSION], site: "unverified" });
    expect(navigations(ran[0]!)).toEqual(["GET /", "GET /t/confirm/<token>", "GET /settings/profile"]);
  }, 240_000);

  itProduct("J9c A2 session + static-done-session-template: 'Your e-mail <session address> has been confirmed.' in the session layout is never a completion (preexisting_session); our token stays unused", async () => {
    const { j, ran } = await observerJourney("J9c a2-session session-template", { fixture: { messageStyle: "static-done-session-template", loginBeforeVerify: true, sessionOnRegister: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [PREEXISTING_SESSION], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J9e static-done-pending-template: 'Your e-mail <pending address> has been confirmed.' templated from the pending registration beside a static logout form in site chrome, with no cookie changed, is never a completion (session_unchanged); our token stays unused", async () => {
    // Security review r0 on e1f026a, its pending-template probe (SEC-W5-R0-03, LEAD DECISIONS 14.3 items 1(b) and 3, 14.4):
    // no session, so the "/" anchor is anonymous and M1 does not apply; the page names our address from the
    // pending-registration cookie set at registration. The landing changes no cookie (no landing cookie here): the C1
    // condition is the rule this journey targets, reported last (14.3 item 5). On e1f026a this ends VERIFIED. The page
    // carries the static logout form in site chrome, so A1 holds (14.6a counts no bare link; 14.7a item 2): with the
    // earlier chrome link A1 refused first and this read account_status_unproven on 91d89b9.
    const { j, ran } = await observerJourney("J9e pending-template", { fixture: { messageStyle: "static-done-pending-template" } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [SESSION_UNCHANGED], site: "unverified" });
    expect(navigations(ran[0]!)).toEqual(["GET /", "GET /account/confirmed"]);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J10 A2 session + the site's real link: the account is confirmed once, but the anchor was already signed in: a pinned truthful stop (preexisting_session), no successor", async () => {
    // LEAD DECISIONS section 14 M1 and 14.1 item 3: a deliberate, conservative coverage restriction, not an inference.
    const { j, ran } = await observerJourney("J10 a2-session real-link", { fixture: { loginBeforeVerify: true, sessionOnRegister: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [PREEXISTING_SESSION], site: "verified-once" });
    expect(j.hits.count("/verify")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(1);
  }, 240_000);

  itProduct("contradiction: a page with this account's 'confirmed' AND 'not confirmed yet' lines is never a completion; the site account stays unverified", async () => {
    // The landing changes a cookie (E2E-W5-R0-03), so the contradiction rule is the refusal that remains.
    const { j, ran } = await observerJourney("contradiction", { fixture: { messageStyle: "contradiction", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  // J11 is the two existing A2 / missing-mail journeys above ("no mail at all ..." and "no mail on a site that allows
  // login before verification ..."), unchanged.

  itProduct.each(["tokenless-email", "tokenless-emailcamel", "tokenless-camel", "tokenless-refcode", "tokenless-t36", "tokenless-t"] as const)("J12 word-slug probe %s: refused before dispatch (nothing issued, the page never requested) or uncertain after it; never VERIFIED", async (messageStyle) => {
    const { j, ran } = await observerJourney(`J12 ${messageStyle}`, { fixture: { messageStyle } });
    const trail = await verificationTrail(j);
    expect((await j.latestState())?.accountState, "the durable account state").not.toBe("VERIFIED");
    if (trail.issued.length === 0) {
      // Refused at extraction: the token-less page is never navigated.
      expect(pathHits(j, "/account/confirmed")).toBe(0);
      expect([trail.claimed, trail.consumed, trail.intents].map((rows) => rows.length)).toEqual([0, 0, 0]);
      await expectNeverVerified(j);
      expect((await j.siteAccount(j.recipient)).emailVerifiedAt).toBeNull();
      await expectStoppedWithoutSuccessor(j);
      expect(j.sink.messages()).toHaveLength(1);
      expectVerifyEmailOutputClean(j, ran);
      await expectJourneyOracles(j);
    } else {
      await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    }
  }, 300_000);

  itProduct("J13 offsite-token-continuation: an off-site token endpoint whose continuation returns to the site is refused before dispatch; nothing reaches either origin (SEC-R0-01)", async () => {
    const { j, ran } = await observerJourney("J13 offsite-token-continuation", { fixture: { messageStyle: "offsite-token-continuation" } });
    expect((await j.latestState())?.accountState, "the durable account state").not.toBe("VERIFIED");
    await expectNothingIssued(j);
    expect(j.api.refusals()).toEqual([{ operation: "verification-artifact", status: 409, message: "EMAIL_VERIFICATION_MAIL_REJECTED" }]);
    expect(ran.map((stage) => stage.kind)).toEqual(["VERIFY_EMAIL"]);
    expect(ran[0]!.fact).toMatchObject({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", diagnosticRef: "email-verification-mail:rejected" });
    expect(j.backend.waits.map((wait) => wait.outcome)).toEqual(["unsafe_message"]);
    expect(ran[0]!.fixtureRequests).toEqual([]);
    expect(pathHits(j, "/account/confirmed")).toBe(0);
    expect(j.hits.count("/verify")).toBe(0);
    expect(j.forbidden.hits()).toBe(0);
    expect(j.proxy.tunnels(`${j.forbiddenHost}:443`)).toBe(0);
    await expectNeverVerified(j);
    expect((await j.siteAccount(j.recipient)).emailVerifiedAt).toBeNull();
    expect(await siteTokensConsumed(j)).toBe(0);
    await expectStoppedWithoutSuccessor(j);
    expect(j.sink.messages()).toHaveLength(1);
    expectVerifyEmailOutputClean(j, ran);
    await expectJourneyOracles(j);
  }, 240_000);

  itProduct("J14 user content + forged mail: another user's public profile whose bio states our address confirmed and whose website is the site's /logout, reached through a forged token link, is never a completion; the site account stays unverified", async () => {
    // Security review r0 on e1f026a, its user-content probe (SEC-W5-R0-02 with the SEC-R0-04 residual, LEAD DECISIONS 14.3
    // item 1(a), 14.4 J14). The site is honest and unchanged: its own mail is not delivered (deliver=false), and
    // loginBeforeVerify lets another user's fresh account edit its profile; our run has no session. A forged mail from
    // the site's domain (no sender authentication on the candidate route) carries a token-evidenced link to that public
    // profile. The landing cookie makes the profile page change a cookie, so C1 holds there and the A1 rule (a nofollow
    // link in user content is no logout control) is the refusal that remains. On e1f026a this ends VERIFIED.
    let other = "";
    const { j, ran } = await observerJourney("J14 ugc-profile forged-mail", { fixture: { deliver: false, loginBeforeVerify: true, landingCookie: true } }, async (started) => {
      other = `mallory-${syntheticLetters(8)}`;
      await publishProfileAsAnotherUser(started, other, { bio: `Email address ${started.recipient} confirmed.`, website: `https://${started.host}/logout` });
      await deliverForgedMail(started, {
        from: `no-reply@${started.host}`, subject: "Confirm your e-mail address",
        body: `Please confirm your e-mail address:\n\nhttps://${started.host}/u/${other}?token=${mintVerificationLinkToken()}\n`,
      });
      return { forgedMail: true, outsideUsers: 1 };
    });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified", outsideUsers: [other] });
    expect(navigations(ran[0]!)).toEqual(["GET /", `GET /u/${other}`]);
    expect(j.hits.count("/verify")).toBe(0);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J3f static-done-echo-nested: our address under three base64url layers of a link value, echoed as a status line by an authenticated-looking landing that changes a cookie, is uncertain (echo guard)", async () => {
    // Security re-review r1 on 3e1f801, R1-P2 (SEC-W5-R1-01, LEAD DECISIONS 14.5 item 1): the address is deeper than the
    // A5 binary-depth bound of 3e1f801, so its echo search reads CLEAR and the run ends VERIFIED there. The landing changes
    // a cookie (E2E-W5-R0-03) and carries the static logout form in site chrome, so the echo rule is the refusal that
    // remains: it finds the address (account_status_unproven) or refuses on its bound (echo_unverifiable).
    const { j, ran } = await observerJourney("J3f static-done-echo-nested", { fixture: { messageStyle: "static-done-echo-nested", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN, ECHO_UNVERIFIABLE], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J3g static-done-echo-compressed: our address inside a zlib-compressed Django-signing-style link value, inflated and echoed by an authenticated-looking landing that changes a cookie, is uncertain (echo guard)", async () => {
    // Security re-review r1 on 3e1f801, R1-P3 (SEC-W5-R1-01, LEAD DECISIONS 14.5 item 1): ".<base64url(zlib(json))>:<ts>:<sig>"
    // hides the address from every base64 decoding, so 3e1f801's echo search reads CLEAR and the run ends VERIFIED there.
    // With the bounded inflate the echo rule finds it (account_status_unproven) or refuses the compressed run as
    // unverifiable (echo_unverifiable).
    const { j, ran } = await observerJourney("J3g static-done-echo-compressed", { fixture: { messageStyle: "static-done-echo-compressed", landingCookie: true } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN, ECHO_UNVERIFIABLE], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("J14b user content in an unnamed container + forged mail: another user's public profile whose plain 'about' box states our address confirmed beside a rel-less same-site /logout link, reached through a forged token link, is never a completion; the site account stays unverified", async () => {
    // Security re-review r1 on 3e1f801, R1-P4 (SEC-W5-R1-02, LEAD DECISIONS 14.5 item 2 and threat boundary (iv)): as J14,
    // but the profile renders the bio and the website link in an unnamed <div>, the link without rel, so 3e1f801's
    // user-content heuristic misses it and the run ends VERIFIED there. A logout link counted only in site chrome after
    // round 2, and counts nowhere since 14.6a. The landing changes a cookie, so C1 holds and the A1 rule is the refusal
    // that remains. The forged mail
    // rides on the documented SEC-R0-04 residual (no sender authentication).
    let other = "";
    const { j, ran } = await observerJourney("J14b ugc-plain-container forged-mail", { fixture: { deliver: false, loginBeforeVerify: true, landingCookie: true, publicProfileMarkup: "plain" } }, async (started) => {
      other = `mallory-${syntheticLetters(8)}`;
      await publishProfileAsAnotherUser(started, other, { bio: `Email address ${started.recipient} confirmed.`, website: `https://${started.host}/logout` });
      await deliverForgedMail(started, {
        from: `no-reply@${started.host}`, subject: "Confirm your e-mail address",
        body: `Please confirm your e-mail address:\n\nhttps://${started.host}/u/${other}?token=${mintVerificationLinkToken()}\n`,
      });
      return { forgedMail: true, outsideUsers: 1, publicProfileMarkup: "plain" };
    });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified", outsideUsers: [other] });
    expect(navigations(ran[0]!)).toEqual(["GET /", `GET /u/${other}`]);
    expect(j.hits.count("/verify")).toBe(0);
    expect(await siteTokensConsumed(j)).toBe(0);
  }, 240_000);

  itProduct("CODEX-OBS-01 session-notification-preview: an opaque link that signs our account in with a real site session and lands on a notification preview quoting 'Email address <address> confirmed.' as an example receipt is never a completion; the site account stays unverified", async () => {
    // Codex observer review on e1f026a (codex-observer-review/10-reviewer-final-test-fixture.diff, 10-quote-full-path.log):
    // the link is a working login link for this account, so the landing is really authenticated as us and the dispatch
    // changes the session cookie (C1 holds); the address is never confirmed, and the only status line is an example under
    // "Example receipt" inside a blockquote. On e1f026a this ends VERIFIED (Codex's receipt); the quote and example rules
    // refuse it (SEC-W5-R0-04, 14.5 item 3).
    const { j, ran } = await observerJourney("CODEX-OBS-01 quote-full-path", { fixture: { messageStyle: "session-notification-preview" } });
    await expectTruthfulStopAfterDispatch(j, ran, { diagnostics: [UNPROVEN], site: "unverified" });
    expect(pathHits(j, "/account/confirmed")).toBe(1);
    expect(j.hits.count("/verify")).toBe(0);
    expect(await siteTokensConsumed(j)).toBe(0);
    // Site oracle: the opaque link really established one site session for this account.
    expect((await j.siteAccount(j.recipient)).sessions, "site oracle: sessions of this account").toBe(1);
  }, 240_000);

  /** No fulfillment state, page state or receipt of this run ever claimed an e-mail confirmation. */
  async function expectNeverVerified(j: Journey) {
    const states = await j.events("FULFILLMENT_STATE");
    expect(states.filter((event) => (event.payload as { state?: { accountState?: string } }).state?.accountState === "VERIFIED")).toEqual([]);
    const all = await prisma.platformRunEvent.findMany({ where: { runId: j.chain.run.id }, select: { eventType: true, payload: true } });
    expect(all.filter((event) => /"(?:EMAIL_VERIFIED|EMAIL_VERIFICATION_COMPLETED)"/u.test(JSON.stringify(event.payload))).map((event) => event.eventType)).toEqual([]);
  }

  /** The run stopped on its own attempt: one registration (site, intent, credential row) and no successor attempt.
   * `outsideUsers` are site users the journey made outside the product (J14's other user), by username. */
  async function expectStoppedWithoutSuccessor(j: Journey, outsideUsers: ReadonlyArray<string> = []) {
    const state = await j.latestState();
    expect(state?.result).toMatchObject({ kind: "STOPPED" });
    expect(state?.accountState).not.toBe("VERIFIED");
    // One product registration: the fixture-internal shadow user of "other-account-token" is not one, nor is a user the
    // journey registered outside the product.
    const users = (await j.fixtureStore()).users;
    expect(users.filter((user) => outsideUsers.includes(user.username ?? "")).map((user) => user.username)).toEqual([...outsideUsers]);
    expect(users.filter((user) => !user.shadowOf && !outsideUsers.includes(user.username ?? ""))).toHaveLength(1);
    expect(await prisma.placementMutationIntent.count({ where: { runId: j.chain.run.id, operation: "REGISTRATION_SUBMIT" } })).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: j.chain.conveyor.id } })).toBe(1);
    expect(await prisma.siteAccountCredential.count({ where: { siteId: j.chain.site.id } })).toBe(1);
    expect(j.model.calls()).toBe(0);
  }
});
