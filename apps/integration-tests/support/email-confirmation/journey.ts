import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser } from "@playwright/test";
import type { PrismaClient } from "../../../api/node_modules/@prisma/client";
import { createFixtureServer, loadFixtureConfig, type FixtureMessageStyle, type FixtureOtpProbe } from "../../../fixture/src/server";
import { FulfillmentLiveBrowserRuntime } from "../../../worker/src/fulfillment-live-browser-runtime";
import { PlacementFulfillmentApiRepository } from "../../../worker/src/placement-fulfillment-api-repository";
import { executeFulfillmentClaim } from "../../../worker/src/placement-fulfillment-queue-worker";
import { createApiChain, type ApiChain, type CandidateDeclaration, type ExistingCandidate } from "./api-chain";
import { startWorkerApi, type WorkerApi } from "./http-api";
import { authStateHistoryScanText, captureOutput, scanDatabase, scanDatabaseShortCode, scanText, type LeakFinding } from "./leak-scan";
import { closeHttpServer, countRequests, listenLoopback, startConnectProxy, startCountingServer, startTlsTerminator, type ConnectProxy, type CountingServer } from "./loopback-network";
import { SinkImapActivationBackend } from "./sink-mail-backend";
import { startSmtpSink, type SmtpSink } from "./smtp-sink";
import { syntheticLetters } from "./synthetic";
import { ephemeralCertificate } from "./tls-certificate";
import { CanonicalOriginPreflight, LoopbackBrowserPool, MemoryAuthStateStore, refusingModelPort, syntheticCredentialResolver } from "./worker-doubles";

export type JourneyFixtureOptions = Readonly<{
  shape?: "link" | "code";
  otpProbe?: FixtureOtpProbe;
  otpCode?: string;
  deliver?: boolean;
  resendOnPendingPage?: boolean;
  /** A valid link answers 302 to https://forbidden-<letters>.test/landing?token=... */
  untrustedRedirect?: boolean;
  /** apps/fixture/src/server.ts FixtureMessageStyle. "offsite-token-continuation" mails a token endpoint on the journey's
   * forbidden origin (https://forbidden-<letters>.test), whose redirect_url is this site's static page. */
  messageStyle?: FixtureMessageStyle;
  loginBeforeVerify?: boolean;
  /** The pending page offers a "Back to sign in" link (the missing-mail probe can then really attempt a login). */
  pendingPageLoginLink?: boolean;
  /** Default true. False keeps verification on and drops only the registration page's pre-registration notice. */
  registerNotice?: boolean;
  /** Default true (contract (c)): the signed-in profile's account status line. False is an unsupported landing surface. */
  accountStatus?: boolean;
  /** With loginBeforeVerify: registration also signs the user in, and "/" renders the session layout. */
  sessionOnRegister?: boolean;
  /** Default 400: the status of the invalid and expired link pages. */
  errorStatus?: 200 | 400;
  /** The link's lifetime in seconds (fixture default 900). */
  ttlSeconds?: number;
  /** Default false: the decoy landings and the public profile set a fresh, harmless visitor cookie (fixture_visit), so
   * the dispatch changes the cookie set and the observer's C1 condition holds (LEAD DECISIONS 14.3, 14.4 E2E-W5-R0-03). */
  landingCookie?: boolean;
  /** Default "named". "plain": the public profile renders the bio and website in an unnamed container, the website link
   * without rel (J14b; FIXTURE_PUBLIC_PROFILE_MARKUP). */
  publicProfileMarkup?: "named" | "plain";
}>;

/** The site-side oracle: the fixture's own store, read from its file (never through the product). */
export type FixtureStoreSnapshot = Readonly<{
  users: Array<{ id?: string; username?: string; email?: string; emailVerifiedAt?: string | null; shadowOf?: string }>;
  verifications?: Array<{ kind: string; userId?: string; expiresAt?: string; consumedAt: string | null; failedAttempts?: number; token?: string }>;
  sessions?: Array<{ userId: string }>;
}>;

/** What the worker received from the real verification-artifact answer, minus the value: kind, the route signal
 * (P3R; "<absent>" when the answer carries none) and the admitted shapes. Never the link, code or artifact id. */
export type VerificationAnswerRecord = Readonly<{ kind: unknown; route: unknown; admittedShapes: unknown }>;

/** What a journey's fixture is before any chain or run exists: its synthetic host and its plain-HTTP loopback base
 * URL (send `Host: <host>`), for research against the real fixture HTML. */
export type JourneyFixture = Readonly<{
  letters: string;
  host: string;
  canonicalOrigin: string;
  fixturePort: number;
  fixtureBaseUrl: string;
  hits: ReturnType<typeof countRequests>;
}>;

/** A PLATFORM_MODEL_PORT double that counts its calls (worker-doubles.ts refusingModelPort is the default). */
export type JourneyModelDouble = Readonly<{ port: unknown; calls(): number }>;

export type JourneyOptions = Readonly<{
  prisma: PrismaClient;
  browser: Browser;
  /** The PEM key whose SPKI the test browser pins (one key per test file, one certificate per journey). */
  tlsKey: string;
  declaration?: CandidateDeclaration;
  fixture?: JourneyFixtureOptions;
  /** Cap of one mailbox wait of the test backend (ms). */
  passCapMs?: number;
  /** RED baseline on base product code only: the test backend resolves the mail domain by base 6bc1b50's rule (the
   * mailbox's newest ACTIVE lifecycle), because base has no reservationHosts and its broker threads no reservation.
   * Otherwise (the default) it uses the product's own D2 reservationHosts and refuses a wait without a reservation. */
  baselineDomainRule?: boolean;
  /** FulfillmentRuntimeConfig.fulfillmentEmailVerificationMaxPolls (production default 1). */
  maxPolls?: number;
  /** Run on an EXISTING site and approved candidate instead of the seeded declared draft (`declaration` is then
   * ignored). A function is called once the fixture listens and before any chain row exists, with the journey host
   * and the fixture's loopback base URL, so a producer can research the real fixture first. */
  candidate?: ExistingCandidate | ((fixture: JourneyFixture) => Promise<ExistingCandidate>);
  /** Opt-in model double for the API planner (default: refusingModelPort, which throws on every call). */
  model?: JourneyModelDouble;
}>;

export type StageResult = Readonly<{
  kind: string;
  workRef: string;
  ms: number;
  loaded: any;
  fact: any;
  settled: any;
  error: unknown;
  /** Fixture requests ("METHOD /pathname") received while this stage ran. */
  fixtureRequests: ReadonlyArray<string>;
  /** Recovery delay (notBefore) skipped by moving the executor clock for the claim. */
  skippedDelayMs: number;
  /** Everything written to stdout/stderr and the console while this stage ran (in memory only, for the leak scans). */
  consoleOutput: string;
}>;

export type Journey = Awaited<ReturnType<typeof startJourney>>;

/**
 * One loopback journey: its own synthetic host, fixture, SMTP sink, TLS terminators, CONNECT proxy, PostgreSQL chain,
 * Nest worker API and worker runtime, all on 127.0.0.1. The Chromium instance is shared by the test file.
 */
export async function startJourney(options: JourneyOptions) {
  const letters = syntheticLetters(12);
  const host = `site-${letters}.test`;
  const forbiddenHost = `forbidden-${letters}.test`;
  const canonicalOrigin = `https://${host}`;
  const recipient = `member-${letters}@mailbox-${letters}.test`;
  const password = `Synthetic-${letters}-Pass9`; // secret-scan: allow=synthetic-loopback-password
  const callbackToken = `synthetic-worker-callback-${letters}`;
  const workerId = `ec-loopback-worker-${letters}`;
  const fixtureOptions = options.fixture ?? {};
  const cleanups: Array<() => Promise<unknown>> = [];
  const output = captureOutput();
  cleanups.push(async () => output.stop());
  try {
    const certificate = await ephemeralCertificate([host, forbiddenHost], options.tlsKey);
    const sink = await startSmtpSink();
    cleanups.push(sink.close);
    const dir = await mkdtemp(join(tmpdir(), "ec-p7-fixture-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const storagePath = join(dir, "fixture.json");
    const fixtureConfig = loadFixtureConfig(fixtureEnvironment({ host, letters, forbiddenHost, storagePath, smtpPort: sink.port, options: fixtureOptions }));
    const fixtureServer = createFixtureServer(fixtureConfig);
    const hits = countRequests(fixtureServer);
    const fixturePort = await listenLoopback(fixtureServer);
    cleanups.push(() => closeHttpServer(fixtureServer));
    const fixtureBaseUrl = `http://127.0.0.1:${fixturePort}`;
    const fixtureTls = await startTlsTerminator({ key: certificate.key, cert: certificate.cert, upstreamPort: fixturePort });
    cleanups.push(fixtureTls.close);
    const forbidden: CountingServer = await startCountingServer();
    cleanups.push(forbidden.close);
    const forbiddenTls = await startTlsTerminator({ key: certificate.key, cert: certificate.cert, upstreamPort: forbidden.port });
    cleanups.push(forbiddenTls.close);
    const proxy: ConnectProxy = await startConnectProxy(new Map([[`${host}:443`, fixtureTls.port], [`${forbiddenHost}:443`, forbiddenTls.port]]));
    cleanups.push(proxy.close);

    const backend = new SinkImapActivationBackend(options.prisma, sink, { passCapMs: options.passCapMs ?? 1_500, domainRule: options.baselineDomainRule ? "base" : "d2" });
    const model = options.model ?? refusingModelPort();
    const candidate = typeof options.candidate === "function"
      ? await options.candidate(Object.freeze({ letters, host, canonicalOrigin, fixturePort, fixtureBaseUrl, hits }))
      : options.candidate;
    const chain: ApiChain = await createApiChain(options.prisma, {
      domain: host,
      declaration: options.declaration === undefined ? ["MAGIC_LINK"] : options.declaration,
      recipient,
      backend,
      model: model.port as never,
      ...(candidate ? { candidate } : {}),
    });
    const api: WorkerApi = await startWorkerApi({ ...chain, callbackToken });
    cleanups.push(api.close);

    const repository = new PlacementFulfillmentApiRepository({ apiBaseUrl: api.baseUrl, callbackToken, buildCommit: "ec-loopback-test" });
    // The real answer of the verification-artifact callback, as the worker receives it over HTTP: only its kind, route
    // signal and admitted shapes are kept (never the link, code or artifact id).
    const verificationAnswers: VerificationAnswerRecord[] = [];
    const waitForVerification = repository.waitForVerification.bind(repository);
    repository.waitForVerification = async (...args: Parameters<typeof waitForVerification>) => {
      const answer = await waitForVerification(...args);
      verificationAnswers.push(Object.freeze({
        kind: answer?.kind ?? null,
        route: answer && typeof answer === "object" && "route" in answer ? answer.route : "<absent>",
        // The answer is typed (P4 6684051) and its TIMEOUT variant has no admittedShapes, so narrow by key first.
        admittedShapes: answer && typeof answer === "object" && "admittedShapes" in answer && Array.isArray(answer.admittedShapes) ? [...answer.admittedShapes] : null,
      }));
      return answer;
    };
    const pool = new LoopbackBrowserPool(options.browser, `http://127.0.0.1:${proxy.port}`, host);
    const preflight = new CanonicalOriginPreflight(canonicalOrigin);
    const authStates = new MemoryAuthStateStore();
    const credentials = syntheticCredentialResolver(password);
    const runtime = new FulfillmentLiveBrowserRuntime(
      pool as never, repository, preflight, credentials as never, authStates as never, null,
      (async () => { throw new Error("TEST_FULFILLMENT_PROXY_NOT_EXPECTED"); }) as never,
      { fulfillmentEmailVerificationMaxPolls: options.maxPolls ?? 1 } as never,
    );
    const readonlyAdapter = { execute: async () => { throw new Error("TEST_READONLY_ADAPTER_NOT_EXPECTED"); } };
    const stages: StageResult[] = [];

    const prisma = options.prisma;
    const runId = chain.run.id;
    async function latestRequestedWork() {
      const event = await prisma.platformRunEvent.findFirst({ where: { runId, eventType: "FULFILLMENT_WORK_REQUESTED" }, orderBy: { sequence: "desc" } });
      return (event?.payload as { work?: { kind: string; ref: string; generation: number } } | undefined)?.work ?? null;
    }
    async function latestState() {
      const event = await prisma.platformRunEvent.findFirst({ where: { runId, eventType: "FULFILLMENT_STATE" }, orderBy: { sequence: "desc" } });
      return (event?.payload as { state?: Record<string, any> } | undefined)?.state ?? null;
    }
    async function events(eventType: string) {
      return prisma.platformRunEvent.findMany({ where: { runId, eventType }, orderBy: { sequence: "asc" } });
    }
    async function intents(operation: string) {
      return prisma.placementMutationIntent.findMany({ where: { runId, operation: operation as never }, orderBy: { createdAt: "asc" } });
    }
    async function fixtureStore(): Promise<FixtureStoreSnapshot> {
      try { return JSON.parse(await readFile(storagePath, "utf8")) as FixtureStoreSnapshot; }
      catch { return { users: [], verifications: [] }; }
    }
    /** Site-side oracle by address: the fixture's user with this e-mail, its verification records and its sessions. */
    async function siteAccount(email: string) {
      const store = await fixtureStore();
      const user = store.users.find((item) => item.email?.toLowerCase() === email.toLowerCase()) ?? null;
      const verifications = user ? (store.verifications ?? []).filter((record) => record.userId === user.id) : [];
      return {
        exists: Boolean(user),
        emailVerifiedAt: user?.emailVerifiedAt ?? null,
        verifications: verifications.map((record) => ({ kind: record.kind, consumedAt: record.consumedAt, expiresAt: record.expiresAt ?? null })),
        sessions: user ? (store.sessions ?? []).filter((session) => session.userId === user.id).length : 0,
      };
    }
    /** The fixture-internal shadow users ("other-account-token"), as site-side oracles (no token). */
    async function shadowAccounts() {
      const store = await fixtureStore();
      return store.users.filter((item) => item.shadowOf).map((user) => ({
        email: user.email ?? "",
        emailVerifiedAt: user.emailVerifiedAt ?? null,
        verifications: (store.verifications ?? []).filter((record) => record.userId === user.id).map((record) => ({ kind: record.kind, consumedAt: record.consumedAt })),
      }));
    }

    /** Claims the next requested work over HTTP, executes it with the real runtime and settles it, exactly as the
     * queue worker's job body does (placement-fulfillment-queue-worker.ts). A thrown error is the job failing. */
    async function stage(expectedKind: string): Promise<StageResult> {
      const work = await latestRequestedWork() as { kind: string; ref: string; generation: number; notBefore?: string } | null;
      if (!work || work.kind !== expectedKind) throw new Error(`journey expected next work ${expectedKind}, found ${work?.kind ?? "none"}`);
      // A delayed recovery job fires at its notBefore. Instead of sleeping 30-120 s, the executor's clock is moved to
      // that instant for the CLAIM only, then put back, so no other freshness rule sees a shifted clock.
      const dueAt = work.notBefore ? Date.parse(work.notBefore) : Number.NaN;
      const skippedMs = Number.isFinite(dueAt) && dueAt > Date.now() ? dueAt - Date.now() + 1_000 : 0;
      const started = Date.now();
      const mark = hits.mark();
      const outputMark = output.text().length;
      let loaded: any = null; let fact: any = null; let settled: any = null; let error: unknown = null;
      try {
        chain.clock.offsetMs = skippedMs;
        try { loaded = await repository.claim(work.ref, workerId); } finally { chain.clock.offsetMs = 0; }
        if (loaded?.state !== "COMPLETED") {
          fact = await executeFulfillmentClaim(loaded, readonlyAdapter as never, runtime, workerId);
          const now = new Date().toISOString();
          settled = await repository.settle(work.ref, workerId, { schemaVersion: "fulfillment-worker-receipt/v1", workRef: work.ref, generation: loaded.claim.generation, startedAt: now, finishedAt: now, fact } as never);
        }
      } catch (caught) { error = caught; }
      const result = Object.freeze({ kind: expectedKind, workRef: work.ref, ms: Date.now() - started, skippedDelayMs: skippedMs, loaded, fact, settled, error, fixtureRequests: hits.since(mark), consoleOutput: output.text().slice(outputMark) });
      stages.push(result);
      return result;
    }

    /** Every secret-bearing value this journey produced: each mailed link, token and code, and the password. The
     * observer probes' links count too (a tracker or static-page link is the issued value), and so does every minted
     * fixture token wherever it sits in a link (a tracker path segment, an off-site endpoint). */
    function needles() {
      const values = new Set<string>([password]);
      for (const message of sink.messages()) {
        const text = message.raw.toString("utf8");
        for (const link of text.match(/https?:\/\/[^\s"<>]+/gu) ?? []) if (/token=|\/verify|vrf_|\/t\/confirm\/|\/account\/confirmed|\/activate\?/u.test(link)) values.add(link);
        for (const token of text.matchAll(/token=([A-Za-z0-9_.~%-]+)/gu)) values.add(decodeURIComponent(token[1]!));
        for (const token of text.match(/vrf_[A-Za-z0-9]{20}/gu) ?? []) values.add(token);
        for (const match of text.matchAll(/Your verification code is (\d{4,8})\b/giu)) values.add(match[1]!);
      }
      return [...values].filter((value) => value.length >= 4);
    }

    async function scanLeaks(): Promise<{ findings: LeakFinding[]; columns: number; needles: number }> {
      const values = needles();
      const short = values.filter(value => /^[0-9]{4,8}(?![\s\S])/u.test(value));
      const database = await scanDatabase(prisma, values.filter(value => !short.includes(value)));
      const shortScans = await Promise.all(short.map(value => scanDatabaseShortCode(prisma, value)));
      const findings = [
        ...database.findings,
        ...shortScans.flatMap(scan => scan.findings),
        ...scanText("auth-state-store", authStateHistoryScanText(authStates.history), values),
        ...scanText("stdout-stderr-console", output.text(), values),
        ...scanText("api-refusals", JSON.stringify(api.refusals()), values),
        ...scanText("preflight-records", JSON.stringify(preflight.pathnames), values),
      ];
      if (shortScans.length) console.info(`[otp-short-code-classification] ${JSON.stringify(shortScans.map(scan => ({ rawMatchingRows: scan.rawMatchingRows, classifiedHashMatches: scan.classifiedHashes, leaks: scan.findings })))}`);
      return { findings, columns: database.columns, needles: values.length };
    }

    /** The pending-page re-visit a user (or the site) makes: GET /verify-email with the pending cookie the worker's
     * REGISTER context received, sent straight to the fixture's loopback port. With resendOnPendingPage on, the
     * fixture mails a second, fresh link. */
    async function revisitPendingPage() {
      const states = authStates.history as Array<{ storageState?: { cookies?: Array<{ name: string; value: string }> } }>;
      const cookie = [...states].reverse().flatMap((entry) => entry.storageState?.cookies ?? []).find((item) => item.name === "fixture_pending_verification");
      if (!cookie) throw new Error("journey has no pending-verification cookie to revisit with");
      const response = await fetch(`http://127.0.0.1:${fixturePort}/verify-email`, { headers: { cookie: `${cookie.name}=${cookie.value}` } });
      await response.text();
      return response.status;
    }

    /**
     * Follows the mailed link OUTSIDE the product, as the user (or a mail scanner) would: one plain HTTP GET of the first
     * mail's only link, sent straight to the fixture's loopback port with `Host: <journey host>`, no redirect followed.
     * Returns the status and when it was sent; the link itself is never returned, logged or stored.
     */
    async function followMailedLinkOutOfBand(): Promise<{ status: number; at: string }> {
      const message = sink.messages()[0];
      if (!message) throw new Error("journey has no mail to follow out of band");
      const links = message.raw.toString("utf8").match(/https?:\/\/[^\s"<>]+/gu) ?? [];
      if (links.length !== 1) throw new Error("journey mail does not hold exactly one link");
      const link = new URL(links[0]!);
      if (link.host !== host) throw new Error("journey mail link is not on the journey host");
      const at = new Date().toISOString();
      const status = await new Promise<number>((resolve, reject) => {
        const outgoing = httpRequest({ host: "127.0.0.1", port: fixturePort, method: "GET", path: `${link.pathname}${link.search}`, headers: { host } }, (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        });
        outgoing.on("error", () => reject(new Error("journey out-of-band request failed")));
        outgoing.end();
      });
      return { status, at };
    }

    // Fixture-only oracle mutation, never product data: wrong/expired/reused code outcomes on the same attempt.
    async function alterFixtureCode(outcome: "wrong" | "expired" | "reused") {
      const store = JSON.parse(await readFile(storagePath, "utf8"));
      const record = store.verifications.find((item: {kind:string}) => item.kind === "code");
      if (!record) throw new Error("TEST_CODE_RECORD_MISSING");
      if (outcome === "wrong") record.code = record.code === "1111" ? "2222" : "1111";
      if (outcome === "expired") record.expiresAt = new Date(Date.now() - 1000).toISOString();
      if (outcome === "reused") record.consumedAt = new Date().toISOString();
      await writeFile(storagePath, JSON.stringify(store), "utf8");
    }

    async function close() {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
    }

    return {
      letters, host, forbiddenHost, canonicalOrigin, recipient, workerId,
      chain, api, repository, runtime, pool, preflight, authStates, credentials, model, backend,
      sink, hits, proxy, forbidden, stages, fixturePort,
      stage, latestRequestedWork, latestState, events, intents, fixtureStore, scanLeaks, revisitPendingPage, output, close,
      fixtureBaseUrl, needles, alterFixtureCode,
      siteAccount, shadowAccounts, followMailedLinkOutOfBand, verificationAnswers,
      /** The fixture's link lifetime (FIXTURE_EMAIL_VERIFICATION_TTL_SECONDS). */
      ttlSeconds: fixtureConfig.emailVerification?.ttlSeconds ?? 900,
    };
  } catch (error) {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
    throw error;
  }
}

/** The fixture environment of a journey site (FIXTURE_* variables; apps/fixture/src/server.ts loadFixtureConfig). With
 * `smtpPort` null the site mails nothing. */
function fixtureEnvironment(input: Readonly<{ host: string; letters: string; forbiddenHost: string; storagePath: string; smtpPort: number | null; options: JourneyFixtureOptions }>): NodeJS.ProcessEnv {
  const { host, letters, forbiddenHost, storagePath, smtpPort, options } = input;
  return {
    FIXTURE_HOSTNAME: host,
    FIXTURE_SESSION_SECRET: `synthetic-fixture-session-${letters}`, // secret-scan: allow=synthetic-fixture-session-secret
    FIXTURE_STORAGE_PATH: storagePath,
    FIXTURE_TRUST_PROXY_HEADERS: "false",
    FIXTURE_EMAIL_VERIFICATION: "true",
    FIXTURE_EMAIL_DELIVERY: options.deliver === false || smtpPort === null ? "false" : "true",
    FIXTURE_EMAIL_FROM: `no-reply@${host}`,
    FIXTURE_SMTP_HOST: smtpPort === null ? "" : "127.0.0.1",
    ...(smtpPort === null ? {} : { FIXTURE_SMTP_PORT: String(smtpPort) }),
    FIXTURE_EMAIL_VERIFICATION_SHAPE: options.shape ?? "link",
    FIXTURE_EMAIL_VERIFICATION_OTP_PROBE: options.otpProbe ?? "plain",
    ...(options.otpCode ? { FIXTURE_EMAIL_VERIFICATION_OTP_CODE: options.otpCode } : {}),
    FIXTURE_EMAIL_VERIFICATION_LOGIN_BEFORE_VERIFY: options.loginBeforeVerify ? "true" : "false",
    FIXTURE_EMAIL_VERIFICATION_RESEND_ON_PENDING_PAGE: options.resendOnPendingPage ? "true" : "false",
    FIXTURE_EMAIL_VERIFICATION_REDIRECT_ORIGIN: options.untrustedRedirect ? `https://${forbiddenHost}` : "",
    FIXTURE_EMAIL_MESSAGE_STYLE: options.messageStyle ?? "plain",
    FIXTURE_EMAIL_VERIFICATION_PENDING_LOGIN_LINK: options.pendingPageLoginLink ? "true" : "false",
    FIXTURE_EMAIL_VERIFICATION_REGISTER_NOTICE: options.registerNotice === false ? "false" : "true",
    FIXTURE_EMAIL_VERIFICATION_ACCOUNT_STATUS: options.accountStatus === false ? "false" : "true",
    FIXTURE_EMAIL_VERIFICATION_SESSION_ON_REGISTER: options.sessionOnRegister ? "true" : "false",
    FIXTURE_EMAIL_VERIFICATION_ERROR_STATUS: String(options.errorStatus ?? 400),
    FIXTURE_EMAIL_OFFSITE_ORIGIN: options.messageStyle === "offsite-token-continuation" ? `https://${forbiddenHost}` : "",
    FIXTURE_EMAIL_VERIFICATION_LANDING_COOKIE: options.landingCookie ? "true" : "false",
    FIXTURE_PUBLIC_PROFILE_MARKUP: options.publicProfileMarkup ?? "named",
    ...(options.ttlSeconds === undefined ? {} : { FIXTURE_EMAIL_VERIFICATION_TTL_SECONDS: String(options.ttlSeconds) }),
    FIXTURE_RATE_LIMIT_REGISTER: "50/1m",
    FIXTURE_RATE_LIMIT_LOGIN: "50/1m",
  };
}

/**
 * A journey site on its own, with no chain, run, mail sink, TLS or browser: the same fixture environment as a journey's
 * (apps/fixture), mailing nothing, on a plain-HTTP loopback port that answers `Host: <host>`. Several of them can serve
 * the SAME host one after another, so research of one host can be compared across fixture options (E2E-W5-R0-04).
 */
export async function startStandaloneFixture(input: Readonly<{ host: string; letters: string; options?: JourneyFixtureOptions }>) {
  const dir = await mkdtemp(join(tmpdir(), "ec-p7-fixture-"));
  try {
    const server = createFixtureServer(loadFixtureConfig(fixtureEnvironment({
      host: input.host, letters: input.letters, forbiddenHost: `forbidden-${input.letters}.test`, storagePath: join(dir, "fixture.json"), smtpPort: null, options: input.options ?? {},
    })));
    const hits = countRequests(server);
    const fixturePort = await listenLoopback(server);
    return Object.freeze({
      host: input.host, letters: input.letters, canonicalOrigin: `https://${input.host}`, fixturePort, fixtureBaseUrl: `http://127.0.0.1:${fixturePort}`, hits,
      close: async () => { await closeHttpServer(server).catch(() => undefined); await rm(dir, { recursive: true, force: true }); },
    });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Per-stage timing line for the evidence log (kinds and milliseconds only). */
export function stageTimings(journey: Pick<Journey, "stages">) {
  return journey.stages.map((stage) => ({ stage: stage.kind, ms: stage.ms, ...(stage.skippedDelayMs ? { skippedDelayMs: stage.skippedDelayMs } : {}), outcome: stage.error ? `THREW:${errorCode(stage.error)}` : String(stage.fact?.kind ?? stage.loaded?.state ?? "none") }));
}

/** A fixed product code from a stage error (PlacementFulfillmentApiError codes are bounded diagnostics). */
export function errorCode(error: unknown) {
  return error instanceof Error ? error.message.replace(/[^A-Za-z0-9_:.-]/gu, "_").slice(0, 120) : "non-error";
}
