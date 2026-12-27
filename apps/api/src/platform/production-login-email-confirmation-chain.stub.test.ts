import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mailboxVerificationArtifactId } from "@veriflow/shared";
import { readSecret } from "../common/secret-store";
import { canaries, rfc822, startImapStub, stubTlsMaterial, trustStubCa, type ImapStub, type ImapStubScript, type StubTlsMaterial } from "../worker/imap-stub.test-support";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";

/**
 * Root2692: the login e-mail-confirmation wait end to end through the ACTUAL extraction path, as the worker's HTTP
 * answer: the real PlatformFulfillmentEmailVerificationService.waitLoginEmailConfirmation, the real
 * ProductionImapActivationBackend credential-bound poll, the real bounded poll loop, the real ImapFlow reader, the real
 * message parser, classifier and shared code extractor, against the existing scripted loopback TLS IMAP stub and its
 * RFC 822 fixtures (the same harness as production-mail-wait-chain.stub.test.ts). Only the mailbox secret read
 * (synthetic, runtime-random values), the database rows and the loop's pass interval (300 ms) are replaced. No real
 * mailbox, site or network: the stub listens on loopback only.
 */
vi.mock("../common/secret-store", () => ({ readSecret: vi.fn() }));
vi.mock("../worker/sprint500-email-activation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/sprint500-email-activation.service")>();
  const shortSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 300)));
  return { ...actual, pollImapForSprint500Verification: vi.fn((input, settings, dependencies) => actual.pollImapForSprint500Verification(input, settings, { ...dependencies, sleep: shortSleep })) };
});

const secrets = canaries();
const RECIPIENT = `${secrets.localPart}@mail.test`;
const MAILBOX_ID = "mailbox-bound";
const CODE = "482913";
/** The login intent's creation: the freshness bound of the wait. */
const loginCreatedAt = new Date(Math.floor((Date.now() - 60_000) / 1_000) * 1_000);
let material: StubTlsMaterial;
let restoreCa: () => void = () => undefined;
const stubs: ImapStub[] = [];

beforeAll(async () => {
  material = await stubTlsMaterial();
  restoreCa = trustStubCa(material.caPem);
}, 60_000);
afterAll(async () => {
  restoreCa();
  await Promise.all(stubs.map((stub) => stub.close()));
});
beforeEach(() => vi.mocked(readSecret).mockReset());

async function stub(script: Partial<ImapStubScript> = {}) {
  const started = await startImapStub(material.trusted, { password: secrets.password, ...script });
  stubs.push(started);
  return started;
}

function chain(port: number) {
  vi.mocked(readSecret).mockResolvedValue({ password: secrets.password, imapHost: "127.0.0.1", imapPort: port } as never);
  const prisma = {
    // The credential's own EmailAccount; a registration reservation is never read.
    emailAccount: { findUnique: vi.fn(async () => ({ id: MAILBOX_ID, email: RECIPIENT, provider: null, secretRef: secrets.secretRef, status: "available" })) },
    registrationMailReservationLifecycle: { findUnique: vi.fn(), findFirst: vi.fn() },
  };
  const backend = new ProductionImapActivationBackend(prisma as never);
  const fulfillments = {
    loginEmailConfirmationWaitContext: vi.fn(async () => ({
      kind: "READY", runId: "run-1", fulfillmentRef: "fulfillment-1", siteId: "site-1", siteHost: "site.test", credentialRef: "credential-bound", emailAccountId: MAILBOX_ID,
      recipient: RECIPIENT, since: loginCreatedAt, loginMutationIntentRef: "mutation-login", waitBudgetMs: 180_000, claimExpiresAt: new Date(Date.now() + 180_000).toISOString(), capabilityExpiresAtMs: Date.now() + 3_600_000, nowMs: Date.now(),
    })),
    recordLoginEmailConfirmationArtifactIssued: vi.fn(async (_workRef: string, _workerId: string, _intent: unknown, artifactRef: string) => ({ kind: "ISSUED", artifactRef, recorded: true })),
  };
  const service = new PlatformFulfillmentEmailVerificationService(fulfillments as never, {} as never, backend);
  return {
    wait: (timeoutMs = 5_000) => service.waitLoginEmailConfirmation({ workRef: "work-1", workerId: "worker-1", loginMutationIntentRef: "mutation-login", timeoutMs }),
    fulfillments, prisma,
  };
}

/** No synthetic secret-like value crosses the boundary (the code itself is the one value the answer carries). */
function expectNoCanary(...values: unknown[]) {
  const json = JSON.stringify(values, (_key, value) => value instanceof Error ? { name: value.name, message: value.message } : value);
  for (const secret of Object.values(secrets)) expect(json).not.toContain(secret);
}

/** An ordinary "new sign-in" confirmation mail from the site, as an RFC 822 fixture. */
const loginMail = (overrides: Partial<Parameters<typeof rfc822>[0]> = {}) => rfc822({
  from: "Site <noreply@site.test>", to: RECIPIENT, subject: "Confirm your sign-in", date: new Date(), messageId: "<login-confirm@site.test>",
  body: `We noticed a sign-in to your site.test account from a new device or location. Your confirmation code is ${CODE}. Enter it on the sign-in page to continue.`,
  ...overrides,
});

describe("login e-mail confirmation wait through the real reader and extractor (Root2692)", () => {
  it("a fresh sign-in confirmation mail to the bound mailbox is read, parsed and its code extracted: CODE with the artifact id only recorded", async () => {
    const server = await stub({ messages: [loginMail()] });
    const { wait, fulfillments, prisma } = chain(server.port);
    const answer = await wait();
    // Root2722: an opaque, random reference; never the deterministic value-derived id.
    expect(answer).toEqual({ kind: "CODE", artifactRef: expect.stringMatching(/^[a-f0-9]{24}$/u), code: CODE });
    if (answer.kind !== "CODE") throw new Error("expected code");
    expect(answer.artifactRef).not.toBe(mailboxVerificationArtifactId("run-1", CODE));
    expect(fulfillments.recordLoginEmailConfirmationArtifactIssued).toHaveBeenCalledWith("work-1", "worker-1", "mutation-login", answer.artifactRef);
    expect(JSON.stringify(fulfillments.recordLoginEmailConfirmationArtifactIssued.mock.calls)).not.toContain(CODE);
    expect(prisma.registrationMailReservationLifecycle.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    expect(server.logins()).toBeGreaterThanOrEqual(1);
    expectNoCanary(answer);
  }, 30_000);

  it.each([
    ["a mail older than the login (stale)", "NO_FRESH_CODE", () => ({ messages: [loginMail({ date: new Date(loginCreatedAt.getTime() - 3_600_000) })] })],
    ["no mail at all", "NO_FRESH_CODE", () => ({ messages: [] })],
    ["a sign-in mail to another recipient", "UNSAFE_MESSAGE", () => ({ messages: [loginMail({ to: "someone-else@mail.test" })] })],
    ["a mailbox whose password is refused on every login", "MAIL_AUTH_FAILED", () => ({ rejectLogins: Infinity })],
  ] as const)("%s: UNAVAILABLE %s, nothing issued, no code", async (_label, reason, script) => {
    const server = await stub(script());
    const { wait, fulfillments } = chain(server.port);
    const answer = await wait();
    expect(answer).toEqual({ kind: "UNAVAILABLE", reason });
    expect(fulfillments.recordLoginEmailConfirmationArtifactIssued).not.toHaveBeenCalled();
    expect(JSON.stringify(answer)).not.toContain(CODE);
    expectNoCanary(answer);
  }, 30_000);
});
