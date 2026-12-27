import { generateKeyPairSync } from "node:crypto";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../api/node_modules/@prisma/client";
import { startJourney, stageTimings, type Journey, type JourneyFixtureOptions } from "./support/email-confirmation/journey";
import { produceFixtureCandidate, type ProducedCandidate } from "./support/email-confirmation/producer";
import { deterministicLoginPlanModelPort } from "./support/email-confirmation/login-plan-model";
import { ephemeralCertificate } from "./support/email-confirmation/tls-certificate";
import * as otpPresence from "../worker/src/email-verification-otp-window";

// Diagnostic-only RAM projections. No raw value, code, hash or arbitrary key/path
// leaves these functions; these categories confer no policy exemption.
function boundedOtpMatch(value: unknown, code: string) {
  let text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof text !== "string") return { encoding: "UNSERIALIZABLE" as const, percentDepth: 0 };
  const variants = [["RAW", code], ["BASE64", Buffer.from(code).toString("base64")],
    ["BASE64URL", Buffer.from(code).toString("base64url")], ["HEX", Buffer.from(code).toString("hex")]] as const;
  for (let depth = 0; depth < 4; depth += 1) {
    for (const [encoding, needle] of variants) if (text.includes(needle)) return { encoding, percentDepth: depth };
    try { const next = decodeURIComponent(text); if (next === text) break; text = next; } catch { break; }
  }
  return null;
}

function boundedOtpPaths(value: unknown, code: string) {
  type CookieLeaf = { cookieIndex: number; leafType: "STRING" | "FINITE_NUMBER" | "BOOLEAN";
    canonicalForm: "STRING" | "JSON_NUMBER" | "JSON_BOOLEAN" };
  const paths: Array<{ category: string; encoding: string; percentDepth: number } & Partial<CookieLeaf>> = [];
  const own = (object: unknown, key: string): unknown => {
    if (!object || typeof object !== "object") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  const add = (category: string, part: unknown, leaf: Partial<CookieLeaf> = {}) => {
    if (part === undefined || paths.length >= 16) return;
    const match = boundedOtpMatch(part, code);
    if (match) paths.push({ category, ...match, ...leaf });
  };
  if (typeof value === "string") add(/^https?:/u.test(value) ? "URL_STRING" : "OTHER_STRING", value);
  else if (Array.isArray(own(value, "controls")) && Array.isArray(own(value, "actions"))) {
    const controls = own(value, "controls") as unknown[];
    add("CODE_CONTROL_LABEL_HASH", controls.filter(control => own(control, "semanticRole") === "EMAIL_VERIFICATION_CODE").map(control => own(control, "labelHash")));
    add("OTHER_CONTROL_LABEL_HASH", controls.filter(control => own(control, "semanticRole") !== "EMAIL_VERIFICATION_CODE").map(control => own(control, "labelHash")));
    add("STATE_CONTROLS_OTHER", controls);
    add("STATE_COMPUTED_HASHES", own(value, "hashes"));
    add("STATE_ACTIONS", own(value, "actions"));
    add("STATE_SURFACES", own(value, "surfaces"));
    add("STATE_EVIDENCE", own(value, "evidence"));
    add("STATE_LOCATION", own(value, "site"));
    add("STATE_PAGE", own(value, "page"));
    add("STATE_SESSION", own(value, "session"));
    add("STATE_OBSERVATION_ID", own(value, "observationId"));
    add("STATE_CAPTURE_TIME", own(value, "capturedAt"));
  } else if (Array.isArray(own(value, "cookies")) && Array.isArray(own(value, "origins"))) {
    const cookies = own(value, "cookies") as unknown[];
    add("STORAGE_COOKIES", cookies);
    // Fixed native cookie leaves only; index0..15 is structural, never a value.
    // Retain the existing16-record cap and never coerce an expires string/object.
    for (let cookieIndex = 0; cookieIndex < Math.min(cookies.length, 16); cookieIndex += 1) {
      const cookie = cookies[cookieIndex];
      for (const [key, category] of [["name", "COOKIE_NAME"], ["value", "COOKIE_VALUE"],
        ["domain", "COOKIE_DOMAIN"], ["path", "COOKIE_PATH"], ["sameSite", "COOKIE_SAME_SITE"]] as const) {
        const part = own(cookie, key);
        if (typeof part === "string") add(category, part, { cookieIndex, leafType: "STRING", canonicalForm: "STRING" });
      }
      const expires = own(cookie, "expires");
      if (typeof expires === "number" && Number.isFinite(expires))
        add("COOKIE_EXPIRES", expires, { cookieIndex, leafType: "FINITE_NUMBER", canonicalForm: "JSON_NUMBER" });
      for (const [key, category] of [["httpOnly", "COOKIE_HTTP_ONLY"], ["secure", "COOKIE_SECURE"]] as const) {
        const part = own(cookie, key);
        if (typeof part === "boolean") add(category, part, { cookieIndex, leafType: "BOOLEAN", canonicalForm: "JSON_BOOLEAN" });
      }
    }
    add("STORAGE_ORIGINS", own(value, "origins"));
  }
  if (!paths.length) paths.push({ category: "UNKNOWN_UNLOCATED", encoding: "UNKNOWN", percentDepth: 0 });
  return paths;
}

function boundedOtpFact(fact: { kind?: unknown; diagnosticRef?: unknown } | null | undefined) {
  const kinds = ["WORK_STOPPED", "MUTATION_DISPATCH_NOT_STARTED", "MUTATION_DISPATCH_UNCERTAIN", "EMAIL_VERIFICATION_COMPLETED"] as const;
  const kind = kinds.find(value => value === fact?.kind) ?? "OTHER_OR_ABSENT";
  const diagnostics = {
    "email_verification_otp_preload_unsafe": "PRELOAD_UNSAFE",
    "email_verification_code_page_unsafe": "CODE_PAGE_UNSAFE",
    "email_verification_code_storage_unsafe": "CODE_STORAGE_UNSAFE",
    "email_verification_code_action_ambiguous": "CODE_ACTION_AMBIGUOUS",
    "email_verification_code_form_unsupported": "CODE_FORM_UNSUPPORTED",
    "email_verification_otp_runtime_unsafe": "OTP_RUNTIME_UNSAFE",
    "email_verification:otp_result_unsafe": "OTP_RESULT_UNSAFE",
    "email_verification:otp_dispatch_refused": "OTP_DISPATCH_REFUSED",
  } as const;
  const ref = fact?.diagnosticRef;
  const diagnostic = typeof ref !== "string" ? "ABSENT" : Object.hasOwn(diagnostics, ref)
    ? diagnostics[ref as keyof typeof diagnostics] : ref.startsWith("email-verification-admission:")
      ? "ADMISSION_REFUSAL_OTHER" : "OTHER_UNCLASSIFIED";
  return { kind, diagnostic, diagnosticPresent: typeof ref === "string" };
}

const secretStore = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../api/src/common/secret-store", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const io = ["upsertSecret", "deleteSecret", "readSecret", "writePlatformAuthState", "readPlatformAuthState", "createSecretSnapshotReader", "provisionSiteAccountPassword", "createOrReadSiteAccountPassword", "createOrReadRegistrationProvisioningSecret", "registrationProvisioningSecretReady", "readSiteAccountPassword", "provisionUserTotpSecret", "readUserTotpSecret", "readCmsCredentialSecret"];
  return { ...actual, ...Object.fromEntries(io.map(name => [name, async () => { secretStore.calls += 1; throw new Error("TEST_SECRET_STORE_FORBIDDEN"); }])) };
});
const databaseUrl = process.env.EMAIL_VERIFICATION_OTP_E2E_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
suite("bounded OTP: real producer/API/binder/browser on loopback; observer-shaped status, state not causation", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const tlsKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  let browser: Browser;
  const journeys: Journey[] = [];
  beforeAll(async () => {
    await prisma.$connect();
    const pin = (await ephemeralCertificate(["otp-pin.test"], tlsKey)).spkiSha256;
    browser = await chromium.launch({ headless: true, args: [`--ignore-certificate-errors-spki-list=${pin}`] });
  });
  afterEach(async context => {
    for (const j of journeys.splice(0)) { console.info(`[otp-timing] ${context.task.name} ${JSON.stringify(stageTimings(j))}`); await j.close(); }
  });
  afterAll(async () => { await browser?.close(); await prisma.$disconnect(); });
  async function start(fixture: JourneyFixtureOptions = {}) {
    let produced: ProducedCandidate | null = null;
    const stub = deterministicLoginPlanModelPort();
    const j = await startJourney({ prisma, browser, tlsKey, fixture: { shape: "code", ...fixture }, model: stub,
      candidate: async site => { produced = await produceFixtureCandidate(prisma, site, { research: "http" }); return produced.candidate; },
    }); journeys.push(j);
    expect(produced!.declaration).toEqual({ shapes: ["OTP"] });
    expect(produced!.generationModel.calls.length).toBe(1);
    expect(j.chain.candidate.id).toBe(produced!.candidate.id);
    expect((await j.stage("OBSERVE_CURRENT_STATE")).fact?.kind).toBe("OBSERVATION_COMPLETED");
    const register = await j.stage("REGISTER");
    expect(register.error === null).toBe(true);
    expect(register.fact?.kind).toBe("REGISTRATION_COMPLETED");
    expect(register.fixtureRequests).toEqual(["GET /register", "POST /register", "GET /verify-email"]);
    expect(j.sink.messages().length).toBe(1);
    return { j, stub, produced: produced! };
  }
  function inputOrdering(j: Journey) {
    const order: string[] = [];
    const admit = j.repository.admit.bind(j.repository);
    j.repository.admit = async (...args) => { const result = await admit(...args); order.push("admitted-and-claimed"); return result; };
    const consume = j.repository.consumeVerification.bind(j.repository);
    j.repository.consumeVerification = async (...args) => { const result = await consume(...args); order.push("consumed"); return result; };
    const acquire = j.pool.acquireContext.bind(j.pool);
    j.pool.acquireContext = async (...args) => {
      const lease = await acquire(...args);
      await lease.context.exposeBinding("__otpInputSeen", () => { order.push("input"); });
      await lease.context.addInitScript(() => { document.addEventListener("input", event => { if (event.target instanceof HTMLInputElement && event.target.autocomplete === "one-time-code") void (globalThis as any).__otpInputSeen(); }); });
      return lease;
    };
    return order;
  }

  function probeExecution(j: Journey, code: string) {
    const actual = { installed: 0, fired: 0, submitClicks: 0, storageScript: 0, nonceCsp: false, initializedBeforeAuthor: true, cookiePresent: false, localStoragePresent: false };
    const acquire = j.pool.acquireContext.bind(j.pool);
    j.pool.acquireContext = async (...args) => {
      const lease = await acquire(...args);
      lease.context.on("page", page => { page.on("response", response => {
        actual.nonceCsp ||= /script-src 'nonce-[^']+'/u.test(response.headers()["content-security-policy"] ?? "");
      }); });
      await lease.context.exposeBinding("__fixtureOtpProbe", (_source, event: string, initialized: boolean) => {
        if (event === "handler-installed") actual.installed += 1;
        if (event === "handler-fired") actual.fired += 1;
        if (event === "submit-click") actual.submitClicks += 1;
        if (event === "storage-script-ran") actual.storageScript += 1;
        actual.initializedBeforeAuthor &&= initialized === true;
      });
      const release = lease.release.bind(lease);
      return { ...lease, release: async (...releaseArgs: Parameters<typeof release>) => {
        // Test-only ephemeral browser oracle, never product persistence and never serialized with values.
        const snapshot = await lease.context.storageState();
        actual.cookiePresent = snapshot.cookies.some(cookie => cookie.name === "fixture_otp_echo" && cookie.value === code);
        actual.localStoragePresent = snapshot.origins.some(origin => origin.localStorage.some(item => item.name === "fixture_otp_echo" && item.value === code));
        await release(...releaseArgs);
      } };
    };
    return actual;
  }

  it("GREEN: actual empty form admitted and artifact claimed/consumed before one POST; strict state-backed positive; no code persistence", async () => {
    const { j, stub } = await start();
    const beforeCalls = stub.calls();
    const authBefore = j.authStates.history.length;
    const order = inputOrdering(j);
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error === null).toBe(true);
    expect(verify.fact?.kind).toBe("EMAIL_VERIFICATION_COMPLETED");
    expect(verify.fact?.pageState?.session).toMatchObject({ auth: "UNPROVEN", emailVerification: "VERIFIED" });
    expect(j.verificationAnswers).toEqual([{ kind: "OTP", route: "CANDIDATE", admittedShapes: ["OTP"] }]);
    expect(verify.fixtureRequests).toEqual(["GET /verify-email", "POST /verify-email", "GET /settings/profile"]);
    expect(stub.calls()).toBe(beforeCalls);
    for (const event of ["ISSUED", "CLAIMED", "CONSUMED"]) expect((await j.events(`FULFILLMENT_VERIFICATION_ARTIFACT_${event}`)).length).toBe(1);
    const intent = (await j.intents("EMAIL_VERIFICATION_SUBMIT"))[0];
    expect(intent?.status).toBe("SETTLED");
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt !== null).toBe(true);
    expect((await j.fixtureStore()).verifications?.filter(record => record.consumedAt).length).toBe(1);
    expect((await j.latestState())?.accountState).toBe("VERIFIED");
    expect((await j.latestRequestedWork())?.kind).toBe("CLEAN_LOGIN");
    // Pre-fill auth snapshot only; no cookie or localStorage written after the code reaches the site is saved.
    expect(j.authStates.history.length - authBefore).toBe(1);
    expect(order).toEqual(["admitted-and-claimed", "consumed", "input"]);
    expect((await j.scanLeaks()).findings).toEqual([]);
    const login = await j.stage("CLEAN_LOGIN");
    expect(login.error === null).toBe(true);
    expect(login.fact?.kind).toBe("CLEAN_LOGIN_COMPLETED");
    expect((await j.latestRequestedWork())?.kind).toBe("PLACE");
    expect((await j.intents("PLACEMENT_WRITE")).length).toBe(0);
    expect((await j.scanLeaks()).findings).toEqual([]);
    expect(secretStore.calls).toBe(0);
  }, 120_000);
  it.each(["admit", "consume"] as const)("real API %s refusal precedes every input event and POST", async phase => {
    const { j } = await start({ otpCode: "48291371" });
    let fills = 0;
    const acquire = j.pool.acquireContext.bind(j.pool);
    j.pool.acquireContext = async (...args) => {
      const lease = await acquire(...args);
      await lease.context.exposeBinding("__otpInputSeen", () => { fills += 1; });
      await lease.context.addInitScript(() => { document.addEventListener("input", () => { void (globalThis as any).__otpInputSeen(); }); });
      return lease;
    };
    if (phase === "admit") {
      const admit = j.repository.admit.bind(j.repository);
      j.repository.admit = (work, request) => admit(work, { ...request, verificationArtifactRef: "a".repeat(24) });
    } else {
      const consume = j.repository.consumeVerification.bind(j.repository);
      j.repository.consumeVerification = (work, request) => consume(work, { ...request, artifactId: "a".repeat(24) });
    }
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error === null).toBe(true);
    expect(verify.fact?.kind).toBe(phase === "admit" ? "WORK_STOPPED" : "MUTATION_DISPATCH_NOT_STARTED");
    expect(fills).toBe(0);
    expect(verify.fixtureRequests).toEqual(["GET /verify-email"]);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).length).toBe(0);
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt).toBeNull();
    expect((await j.scanLeaks()).findings).toEqual([]);
  }, 120_000);

  it.each(["input", "delegated", "async", "keyup", "paste", "storage"] as const)("one admitted dispatch for %s handlers/storage; no redundant POST or code persistence", async otpProbe => {
    const { j } = await start({ otpProbe, otpCode: "48291371" });
    const order = inputOrdering(j);
    const actual = probeExecution(j, "48291371");
    const authBefore = j.authStates.history.length;
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error === null).toBe(true);
    expect(verify.fact?.kind).toBe("EMAIL_VERIFICATION_COMPLETED");
    expect(verify.fixtureRequests).toEqual(["GET /verify-email", "POST /verify-email", "GET /settings/profile"]);
    expect(j.authStates.history.length - authBefore).toBe(1);
    expect(order).toEqual(["admitted-and-claimed", "consumed", "input"]);
    expect(verify.fact?.pageState?.session.auth).toBe("UNPROVEN");
    console.info(`[otp-probe-oracle] ${JSON.stringify(actual)}`);
    expect(actual.nonceCsp).toBe(true);
    expect(actual.initializedBeforeAuthor).toBe(true);
    if (otpProbe === "storage") {
      expect(actual.storageScript).toBe(1);
      expect(actual.cookiePresent).toBe(true);
      expect(actual.localStoragePresent).toBe(true);
    } else {
      expect(actual.installed).toBe(1);
      expect(actual.fired).toBe(1);
      expect(actual.submitClicks).toBe(0);
    }
    expect((await j.fixtureStore()).users[0]?.emailVerifiedAt !== null).toBe(true);
    expect(j.sink.messages().length).toBe(1);
    expect((await j.scanLeaks()).findings).toEqual([]);
  }, 120_000);


  it("coverage cost: a short code coinciding with the computed prefill label hash stops before admission or typing", async () => {
    const { j } = await start({ otpCode: "4829" });
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error === null).toBe(true);
    expect(verify.fact?.kind).toBe("WORK_STOPPED");
    expect(verify.fixtureRequests).toEqual(["GET /verify-email"]);
    expect((await j.intents("EMAIL_VERIFICATION_SUBMIT")).length).toBe(0);
    expect((await j.events("FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED")).length).toBe(0);
  }, 120_000);

  // Fixed synthetic values distinct from the documented 4829 prefill labelHash collision. No dynamic screening or
  // resampling: each case asserts actual empty prefill absence, completed admission/consume and one real site POST.
  it.each([["9357", "code-name"], ["59371", "code-name"], ["9357", "storage"], ["59371", "storage"]] as const)("short-code post-fill oracle, length/probe %#", async (code, otpProbe) => {
    const { j } = await start({ otpProbe, otpCode: code });
    const actual = probeExecution(j, code);
    const authBefore = j.authStates.history.length;
    let admittedEmpty = false;
    const admissionWitness = { wrapperEntered: false, rawPrefillContainsCode: null as boolean | null,
      emptyControlShape: null as boolean | null, originalAdmitStarted: false,
      originalAdmitResolved: false, originalAdmitRejected: false };
    const admit = j.repository.admit.bind(j.repository);
    j.repository.admit = async (work, request) => {
      admissionWitness.wrapperEntered = true;
      const rawPrefillContainsCode = JSON.stringify(request.pageState).includes(code);
      admissionWitness.rawPrefillContainsCode = rawPrefillContainsCode;
      expect(rawPrefillContainsCode).toBe(false);
      const completions = request.pageState.controls.filter(control => control.semanticRole === "EMAIL_VERIFICATION_CODE").map(control => control.completion);
      admissionWitness.emptyControlShape = completions.length === 1 && completions[0] === "EMPTY";
      expect(completions).toEqual(["EMPTY"]);
      admissionWitness.originalAdmitStarted = true;
      try {
        const result = await admit(work, request);
        admissionWitness.originalAdmitResolved = true; admittedEmpty = true; return result;
      } catch (error) { admissionWitness.originalAdmitRejected = true; throw error; }
    };
    const presenceWitness = { exportCalls: 0, exportCallsCapped: false, originalThrew: false, diagnosticFailed: false,
      matches: [] as Array<{ categories: ReturnType<typeof boundedOtpPaths> }> };
    const originalPresence = otpPresence.otpValuePresent;
    const presenceSpy = vi.spyOn(otpPresence, "otpValuePresent").mockImplementation((value, suppliedCode) => {
      // Exactly one original call, same arguments/result/error. Diagnostics never
      // decide admission and do not claim to observe same-module lexical calls.
      try {
        if (suppliedCode === code) {
          if (presenceWitness.exportCalls < 64) presenceWitness.exportCalls += 1;
          else presenceWitness.exportCallsCapped = true;
        }
      } catch { presenceWitness.diagnosticFailed = true; }
      let found: boolean;
      try { found = originalPresence(value, suppliedCode); }
      catch (error) { presenceWitness.originalThrew = true; throw error; }
      try {
        if (suppliedCode === code && found && presenceWitness.matches.length < 8)
          presenceWitness.matches.push({ categories: boundedOtpPaths(value, code) });
      } catch { presenceWitness.diagnosticFailed = true; }
      return found;
    });
    const verify = await (async () => {
      try { return await j.stage("VERIFY_EMAIL"); } finally { presenceSpy.mockRestore(); }
    })();
    let witness = '{"scope":"TEST_RAM_ONLY","diagnosticFailed":true}';
    try {
      witness = JSON.stringify({ scope: "TEST_RAM_ONLY_EXPORT_SEAM_NOT_LEXICAL_CALLS", admission: admissionWitness,
        guardExportSeamObserved: presenceWitness.exportCalls > 0, presence: presenceWitness, final: boundedOtpFact(verify.fact) });
    } catch { /* Diagnostic formatting must not replace the original assertions. */ }
    expect(verify.error === null, witness).toBe(true);
    expect(admittedEmpty, witness).toBe(true);
    expect(verify.fact?.kind).toBe(otpProbe === "code-name" ? "MUTATION_DISPATCH_UNCERTAIN" : "EMAIL_VERIFICATION_COMPLETED");
    if (otpProbe === "code-name") expect(verify.fact?.diagnosticRef).toBe("email_verification:otp_result_unsafe");
    if (otpProbe === "storage") {
      console.info(`[otp-short-storage-oracle] ${JSON.stringify(actual)}`);
      expect(actual.nonceCsp).toBe(true);
      expect(actual.storageScript).toBe(1);
      expect(actual.initializedBeforeAuthor).toBe(true);
      expect(actual.cookiePresent).toBe(true);
      expect(actual.localStoragePresent).toBe(true);
      console.info(`[otp-short-storage-oracle] ${JSON.stringify(actual)}`);
    }
    expect(verify.fixtureRequests.filter(request => request === "POST /verify-email").length).toBe(1);
    for (const event of ["CLAIMED", "CONSUMED"]) expect((await j.events(`FULFILLMENT_VERIFICATION_ARTIFACT_${event}`)).length).toBe(1);
    expect(j.authStates.history.length - authBefore).toBe(1);
    expect((await j.scanLeaks()).findings).toEqual([]);
  }, 120_000);

  it.each(["split", "generic", "second-code", "code-url", "redirect307", "wrong", "expired", "reused", "preauthenticated", "code-link", "provider-notice"] as const)("truthful bounded stop for %s; no another code, registration or dispatch", async probe => {
    const fixture: JourneyFixtureOptions = probe === "preauthenticated" ? { sessionOnRegister: true, loginBeforeVerify: true }
      : ["wrong", "expired", "reused"].includes(probe) ? {} : { otpProbe: probe as JourneyFixtureOptions["otpProbe"] };
    const { j } = await start({ ...fixture, otpCode: "48291371" });
    if (probe === "wrong" || probe === "expired" || probe === "reused") await j.alterFixtureCode(probe);
    const verify = await j.stage("VERIFY_EMAIL");
    expect(verify.error === null).toBe(true);
    expect(verify.fact?.kind === "EMAIL_VERIFICATION_COMPLETED").toBe(false);
    const noDispatch = ["split", "code-link", "provider-notice"].includes(probe);
    expect(verify.fixtureRequests.filter(request => request === "POST /verify-email").length).toBe(noDispatch ? 0 : 1);
    expect(verify.fixtureRequests.filter(request => request.startsWith("POST ")).length).toBe(noDispatch ? 0 : 1);
    expect((await j.intents("EMAIL_VERIFICATION_SUBMIT")).length).toBe(noDispatch ? 0 : 1);
    if (probe === "generic") expect(verify.fact?.diagnosticRef).toBe("email_verification:account_status_unproven");
    if (probe === "preauthenticated") expect(verify.fact?.diagnosticRef).toBe("email_verification:preexisting_session");
    if ((await j.latestRequestedWork())?.kind === "RECONCILE") {
      const reconcile = await j.stage("RECONCILE"); expect(reconcile.fixtureRequests).toEqual([]);
    }
    expect((await j.latestState())?.accountState === "VERIFIED").toBe(false);
    expect((await j.intents("REGISTRATION_SUBMIT")).length).toBe(1);
    expect(j.sink.messages().length).toBe(1);
    expect(j.backend.waits.length).toBe(1);
    expect(await prisma.placementConveyorAttempt.count({ where: { conveyorId: j.chain.conveyor.id } })).toBe(1);
    expect((await j.scanLeaks()).findings).toEqual([]);
  }, 120_000);

});
