import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { classifySprint500VerificationMessages, pollImapForSprint500Verification, type Sprint500VerificationMessage } from "../worker/sprint500-email-activation.service";
import { readSecret } from "../common/secret-store";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";
import { ProductionMailBroker } from "./production-mail-broker";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import { FulfillmentReducer, type InternalFulfillment } from "./platform-placement-fulfillment";

// No secret store, IMAP server or network: the secret read and the IMAP pass are replaced. The pass runs the real
// classifier over a synthetic mailbox, so the domain the backend polls with decides what the wait can see.
vi.mock("../common/secret-store", () => ({ readSecret: vi.fn() }));
vi.mock("imapflow", () => ({ ImapFlow: vi.fn(() => { throw new Error("IMAP network access is not allowed in this test"); }) }));
vi.mock("../worker/sprint500-email-activation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/sprint500-email-activation.service")>();
  return { ...actual, pollImapForSprint500Verification: vi.fn() };
});

const operation = "a".repeat(64);
const MAILBOX_ID = "mailbox-shared";
const RECIPIENT = "shared-recipient@mail.test";
// Synthetic fixture mail: two sites' confirmation mails in one shared mailbox.
const syntheticMailbox: Sprint500VerificationMessage[] = [
  { from: "noreply@site-a.test", to: RECIPIENT, subject: "Confirm your e-mail", date: new Date("2026-10-24T12:00:05Z"), messageId: "<a@site-a.test>", body: "Confirm your address: https://site-a.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_a" },
  { from: "noreply@site-b.test", to: RECIPIENT, subject: "Confirm your e-mail", date: new Date("2026-10-24T12:00:06Z"), messageId: "<b@site-b.test>", body: "Confirm your address: https://site-b.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_b" },
];

const pollMock = vi.mocked(pollImapForSprint500Verification);
const readSecretMock = vi.mocked(readSecret);

beforeEach(() => {
  pollMock.mockReset();
  pollMock.mockImplementation(async (input) => classifySprint500VerificationMessages(syntheticMailbox, { expectedRecipient: input.account.email, domain: input.domain, since: input.since }));
  readSecretMock.mockReset();
  readSecretMock.mockResolvedValue({ password: "fixture-placeholder", imapHost: "imap.mail.test", imapPort: 993 } as never);
});

function lifecycleRow(id: string, domain: string, overrides: Record<string, unknown> = {}) {
  return { id, status: "ACTIVE", consumedAt: null, cancelledAt: null, expiresAt: new Date("2026-10-24T12:40:00Z"), createdAt: new Date(), receipt: { siteId: `site-${domain}`, emailAccountId: MAILBOX_ID, domain, allowedHosts: [domain] }, ...overrides };
}

function mockPrisma(lifecycles: Array<ReturnType<typeof lifecycleRow>>) {
  return {
    registrationMailReservationLifecycle: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => lifecycles.find((row) => row.id === args.where.id) ?? null),
      // The newest ACTIVE lifecycle of the mailbox: today's lookup. The wait must never use it (D2).
      findFirst: vi.fn(async () => lifecycles.at(-1) ?? null),
    },
    emailAccount: { findUnique: vi.fn(async () => ({ id: MAILBOX_ID, email: RECIPIENT, provider: null, secretRef: "opaque-secret-ref" })) },
  };
}

const mailbox = { id: MAILBOX_ID, recipient: RECIPIENT };
const since = new Date("2026-10-24T12:00:00Z");

describe("production IMAP activation backend", () => {
  it("resolves only the exact reserving mailbox and never exposes secrets", async () => {
    const prisma: any = {
      registrationMailReservationLifecycle: { findFirst: vi.fn(async () => ({ receipt: { siteId: "site-1", emailAccountId: "mailbox-1" } })) },
      emailAccount: { findUnique: vi.fn(async () => ({ id: "mailbox-1", email: "Bound@example.test", provider: "outlook.com", status: "available", secretRef: "opaque-secret-ref" })) }
    };
    const backend = new ProductionImapActivationBackend(prisma);

    await expect(backend.reserve({ runId: operation, siteId: "site-1" })).resolves.toEqual({ id: "mailbox-1", recipient: "bound@example.test", provider: "outlook.com" });
    await expect(backend.waitForMagicLink({ mailbox: { id: "mailbox-1", recipient: "bound@example.test" }, since: new Date(), timeoutMs: 5_000 })).rejects.toThrow("production_imap_domain_binding_invalid");
    await expect(backend.validateRedirect({ url: "https://directory-fixture-a.example/verify", allowedHosts: ["directory-fixture-a.example"] })).resolves.toBe(true);
    await expect(backend.validateRedirect({ url: "https://evil.test/verify", allowedHosts: ["directory-fixture-a.example"] })).resolves.toBe(false);
    expect(JSON.stringify(prisma.registrationMailReservationLifecycle.findFirst.mock.calls)).not.toContain("opaque-secret-ref");
  });

  it("fails closed for a missing reservation, wrong site, or unavailable mailbox", async () => {
    const missing = new ProductionImapActivationBackend({ registrationMailReservationLifecycle: { findFirst: vi.fn(async () => null) } } as never);
    await expect(missing.reserve({ runId: operation, siteId: "site-1" })).rejects.toThrow("mailbroker_reservation_lineage_invalid");

    const wrongSite = new ProductionImapActivationBackend({ registrationMailReservationLifecycle: { findFirst: vi.fn(async () => ({ receipt: { siteId: "other", emailAccountId: "mailbox-1" } })) } } as never);
    await expect(wrongSite.reserve({ runId: operation, siteId: "site-1" })).rejects.toThrow("mailbroker_reservation_lineage_invalid");
  });

  describe("polls through the wait's own reservation, never the mailbox's newest ACTIVE lifecycle (D2)", () => {
    it("two ACTIVE lifecycles on one mailbox for two sites: each wait polls only its own site's domain", async () => {
      const prisma = mockPrisma([lifecycleRow("lifecycle-a", "site-a.test"), lifecycleRow("lifecycle-b", "site-b.test")]);
      const backend = new ProductionImapActivationBackend(prisma as never);

      await expect(backend.waitForVerification({ mailbox, since, timeoutMs: 20_000, reservation: { lifecycleId: "lifecycle-a", domain: "site-a.test", allowedHosts: ["site-a.test"] } }))
        .resolves.toMatchObject({ kind: "link", url: "https://site-a.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_a", recipient: RECIPIENT });
      expect(pollMock).toHaveBeenLastCalledWith(expect.objectContaining({ domain: "site-a.test", since, allowedHosts: ["site-a.test"] }), expect.anything());

      await expect(backend.waitForVerification({ mailbox, since, timeoutMs: 20_000, reservation: { lifecycleId: "lifecycle-b", domain: "site-b.test", allowedHosts: ["site-b.test"] } }))
        .resolves.toMatchObject({ kind: "link", url: "https://site-b.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_b" });
      expect(pollMock).toHaveBeenLastCalledWith(expect.objectContaining({ domain: "site-b.test", allowedHosts: ["site-b.test"] }), expect.anything());

      expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
      expect(prisma.registrationMailReservationLifecycle.findUnique.mock.calls.map(([args]) => args.where.id)).toEqual(["lifecycle-a", "lifecycle-b"]);
    });

    it("refuses a poll without its reservation instead of guessing the mailbox's newest lifecycle", async () => {
      const prisma = mockPrisma([lifecycleRow("lifecycle-a", "site-a.test")]);
      const backend = new ProductionImapActivationBackend(prisma as never);
      await expect(backend.waitForVerification({ mailbox, since, timeoutMs: 20_000 })).rejects.toThrow("production_imap_domain_binding_invalid");
      await expect(backend.waitForOtp({ mailbox, since, timeoutMs: 20_000 })).rejects.toThrow("production_imap_domain_binding_invalid");
      expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
      expect(pollMock).not.toHaveBeenCalled();
      expect(readSecretMock).not.toHaveBeenCalled();
    });

    it.each([
      ["no such lifecycle", [], {}],
      ["a lifecycle of another mailbox", [lifecycleRow("lifecycle-a", "site-a.test", { receipt: { siteId: "s", emailAccountId: "mailbox-other", domain: "site-a.test", allowedHosts: ["site-a.test"] } })], {}],
      ["a cancelled lifecycle", [lifecycleRow("lifecycle-a", "site-a.test", { status: "CANCELLED", cancelledAt: new Date() })], {}],
      ["a consumed lifecycle", [lifecycleRow("lifecycle-a", "site-a.test", { status: "CONSUMED", consumedAt: new Date() })], {}],
      ["an expired lifecycle", [lifecycleRow("lifecycle-a", "site-a.test", { status: "EXPIRED" })], {}],
      ["an ACTIVE lifecycle marked consumed", [lifecycleRow("lifecycle-a", "site-a.test", { consumedAt: new Date() })], {}],
      ["another site's domain", [lifecycleRow("lifecycle-a", "site-a.test")], { domain: "site-b.test", allowedHosts: ["site-b.test"] }],
      ["hosts the receipt does not allow", [lifecycleRow("lifecycle-a", "site-a.test")], { allowedHosts: ["site-a.test", "www.site-a.test"] }],
      ["no hosts", [lifecycleRow("lifecycle-a", "site-a.test")], { allowedHosts: [] }],
    ])("refuses %s as EMAIL_VERIFICATION_RESERVATION_INVALID before any secret read or poll", async (_label, lifecycles, override) => {
      const prisma = mockPrisma(lifecycles as Array<ReturnType<typeof lifecycleRow>>);
      const backend = new ProductionImapActivationBackend(prisma as never);
      await expect(backend.waitForVerification({ mailbox, since, timeoutMs: 20_000, reservation: { lifecycleId: "lifecycle-a", domain: "site-a.test", allowedHosts: ["site-a.test"], ...override } }))
        .rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
      expect(readSecretMock).not.toHaveBeenCalled();
      expect(pollMock).not.toHaveBeenCalled();
    });
  });
});

describe("mail through the real service, broker, backend, poll loop and classifier", () => {
  // Synthetic fixture mail only.
  const reservedSince = new Date("2026-10-24T12:00:00Z");
  const at = (seconds: number) => new Date(reservedSince.getTime() + seconds * 1_000);
  const mail = (overrides: Partial<Sprint500VerificationMessage> = {}): Sprint500VerificationMessage => ({
    from: "Site <noreply@site.test>", to: RECIPIENT, subject: "Confirm your e-mail address", date: at(5), messageId: "<site@site.test>", body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site", ...overrides,
  });
  const securityNotice = mail({ from: "Mail Provider <security@provider.example>", subject: "Security alert: new sign-in", date: at(2), messageId: "<notice@provider.example>", body: "Security notice: a new sign-in to your mailbox. Device id 482913." });
  let actualPoll: typeof pollImapForSprint500Verification;

  beforeAll(async () => {
    actualPoll = (await vi.importActual<typeof import("../worker/sprint500-email-activation.service")>("../worker/sprint500-email-activation.service")).pollImapForSprint500Verification;
  });

  /** passes[i] is what the mailbox holds on IMAP pass i (the last one repeats); the poll loop runs on a fake clock. */
  function chain(route: "KNOWN" | "CANDIDATE", passes: Sprint500VerificationMessage[][]) {
    let clock = 0;
    let pass = 0;
    pollMock.mockImplementation((input, settings) => actualPoll(input, settings, {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      findOnce: async (poll) => classifySprint500VerificationMessages(passes[Math.min(pass++, passes.length - 1)]!, { expectedRecipient: poll.account.email, domain: poll.domain, since: poll.since, ...(poll.allowedHosts ? { allowedHosts: poll.allowedHosts } : {}), ...(poll.strictCandidateRules ? { strictCandidateRules: true } : {}) }),
    }));
    const prisma = mockPrisma([lifecycleRow("lifecycle-site", "site.test")]);
    const broker = new ProductionMailBroker(new ProductionImapActivationBackend(prisma as never), async () => ["site.test"], () => reservedSince);
    const fulfillments = {
      verificationResourceContext: vi.fn(async () => ({
        runId: "run-1", fulfillmentRef: "fulfillment-1", executionOperationHash: operation, brokerReservationId: "broker-1", reservationLifecycleId: "lifecycle-site",
        siteId: "site-1", mailboxId: MAILBOX_ID, recipient: RECIPIENT, since: reservedSince, allowedHosts: ["site.test"], pageState: {}, domain: "site.test",
        reservationUsableUntil: new Date(Date.now() + 3_600_000), route, admittedShapes: route === "KNOWN" ? ["MAGIC_LINK", "OTP"] : ["MAGIC_LINK"],
      })),
      recordVerificationArtifactIssued: vi.fn(async () => ({ recorded: true })),
    };
    return { fulfillments, service: new PlatformFulfillmentEmailVerificationService(fulfillments as never, broker), passes: () => pass };
  }
  const wait = (service: PlatformFulfillmentEmailVerificationService) => service.wait({ workRef: "work-1", workerId: "worker-1" });
  // W3: every pass of this chain classified what it read, so the answer also carries the finite diagnostic, exactly.
  const read = { attempted: true, authenticated: true, mailboxRead: true };
  const noMail = { kind: "TIMEOUT", reason: "verification_mailbox_timeout:no_related_verification_message", diagnostic: { resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: read } };
  // SEC-W4-03: this site's own fresh verification mail arrived, but holds nothing the candidate route can use.
  const relatedUnusable = { kind: "TIMEOUT", reason: "verification_mailbox_timeout:related_message_has_no_supported_link_or_code", diagnostic: { resultKind: "UNSUPPORTED", stage: "CLASSIFY", reason: "RELATED_UNUSABLE", evidence: read } };

  it("candidate: a provider security notice with digits before the site mail is no stop and no code; the site link is issued", async () => {
    const { fulfillments, service, passes } = chain("CANDIDATE", [[securityNotice], [securityNotice, mail()]]);
    await expect(wait(service)).resolves.toEqual({ kind: "URL", artifactId: expect.stringMatching(/^[a-f0-9]{24}$/u), url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site", admittedShapes: ["MAGIC_LINK"], route: "CANDIDATE" });
    expect(passes()).toBe(2);
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", expect.any(String), "URL");
  });

  it("candidate: a provider notice alone ends as no related message, which keeps the bounded wait and the probe in play", async () => {
    const { fulfillments, service, passes } = chain("CANDIDATE", [[securityNotice]]);
    await expect(wait(service)).resolves.toEqual(noMail);
    expect(passes()).toBeGreaterThan(1);
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("candidate: another site's confirm mail and an alias recipient end as TIMEOUT, not MAIL_REJECTED", async () => {
    const otherSite = mail({ from: "Other <noreply@other-site.test>", messageId: "<other@other-site.test>", body: "Please confirm your e-mail: https://other-site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_other" });
    const alias = mail({ to: "shared-recipient+alias@mail.test", messageId: "<alias@site.test>" });
    const { fulfillments, service } = chain("CANDIDATE", [[otherSite, alias]]);
    await expect(wait(service)).resolves.toEqual(noMail);
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it.each(["next", "redirect", "return_url"])("candidate: a same-site verify link with a same-site %s= continuation is issued as the verify link", async (parameter) => {
    const verify = new URL(`https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site&${parameter}=${encodeURIComponent("https://site.test/dashboard")}`).toString();
    const { service } = chain("CANDIDATE", [[mail({ body: `Please confirm your e-mail: ${verify}` })]]);
    await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: verify });
  });

  it("candidate: an off-site tracker around the verify link is unwrapped to it", async () => {
    const tracker = `https://click.tracker.example/c?u=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}`;
    const { service } = chain("CANDIDATE", [[mail({ body: `Please confirm your e-mail: ${tracker}` })]]);
    await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
  });

  it.each(["redirect", "redirect_url", "return_url", "next"])("candidate: an off-site activation endpoint with a same-site %s= continuation is MAIL_REJECTED, never issued as the continuation (SEC-R0-01)", async (parameter) => {
    // The continuation carries a token of its own, so only the unwrap rule (SEC-R0-01 a) can keep it from being issued.
    const continuation = "https://site.test/account/confirmed?token=vrf_Q7xK2m9VbT4pLz8RwN3c_cont";
    const offSiteVerify = `https://id.brand-auth.example/activate?token=vrf_Q7xK2m9VbT4pLz8RwN3c_off-site&${parameter}=${encodeURIComponent(continuation)}`;
    const { fulfillments, service } = chain("CANDIDATE", [[mail({ subject: "Activate your site.test account", body: `Activate your site.test account here: ${offSiteVerify}` })]]);
    const refusal = await wait(service).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_MAIL_REJECTED" });
    expect(JSON.stringify(refusal)).not.toMatch(/Q7xK2m9VbT4pLz8RwN3c|fixture-/u);
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("candidate: a same-site confirm-path link without token evidence is never issued; the wait ends without it, and never as 'no mail' (lead hardening b, SEC-W4-03)", async () => {
    const { fulfillments, service } = chain("CANDIDATE", [[mail({ body: "Please confirm your e-mail: https://site.test/account/confirmed" })]]);
    await expect(wait(service)).resolves.toEqual(relatedUnusable);
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  describe("SEC-W4-03: this site's own verification mail that the candidate route cannot use is never reported as missing mail", () => {
    it.each([
      ["an ESP's opaque click tracker as the only link", "Please confirm your e-mail address: https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4"],
      ["a Django-allauth colon key", "Please confirm your e-mail address: https://site.test/accounts/confirm-email/Mg:1tS4Xe:AbCdEfGh123IjKl/"],
      ["a vBulletin activation link", "Please confirm your e-mail address to activate your account: https://site.test/register.php?a=act&u=123&i=456789"],
      ["a token-less confirm link", "Please confirm your e-mail: https://site.test/account/confirmed"],
      ["an unlabelled number", "Please confirm your e-mail address. Your confirmation number: 482913."],
    ])("candidate: %s ends the wait as 'related, no supported link or code', with nothing issued", async (_label, body) => {
      const { fulfillments, service, passes } = chain("CANDIDATE", [[mail({ body })]]);
      const answer = await wait(service);
      expect(answer).toEqual(relatedUnusable);
      expect(answer).not.toEqual(noMail);
      // The bounded wait still runs to its end: a usable mail arriving in it would still be found.
      expect(passes()).toBeGreaterThan(1);
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
      expect(JSON.stringify(answer)).not.toMatch(/esp-tracker|Mg:1tS4Xe|456789|482913|account\/confirmed/u);
    });

    it("candidate: a usable confirm mail arriving later in the same wait is still issued", async () => {
      const unusable = mail({ messageId: "<unusable@site.test>", body: "Please confirm your e-mail address: https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4" });
      const { service } = chain("CANDIDATE", [[unusable], [unusable, mail()]]);
      await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    });

    it("candidate: a welcome mail without verification wording stays 'no related verification message' (A2 probe kept)", async () => {
      const welcome = mail({ subject: "Welcome to site.test", body: "Welcome! Your site.test account was created. Get started: https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4" });
      const { service } = chain("CANDIDATE", [[welcome]]);
      await expect(wait(service)).resolves.toEqual(noMail);
    });

    // fulfillment-live-browser-runtime.ts emailVerificationTimeoutDiagnostic: `email-verification-mail-timeout:${reason}`.
    const stop = (reason: string) => ({ kind: "WORK_STOPPED" as const, disposition: "TRANSIENT" as const, next: "RETRY_LATER" as const, diagnosticRef: `email-verification-mail-timeout:${reason}` });
    const pending = (attempts: number) => ({
      ref: "fulfillment:w4-03", intentRef: "placement-intent:w4-03", version: 7, milestone: "OBSERVED", receiptId: "receipt:w4-03", spentUsd: 0, result: null,
      accountRoute: "FRESH_REGISTRATION", latestPageState: null, accountState: "VERIFICATION_REQUIRED", placementState: "NONE", credentialRef: "credential-fresh",
      authStateRef: "fulfillment_auth_fresh", mailboxLeaseRef: "reservation-lifecycle-fresh", pendingReconciliation: null, candidatePublicUrl: null, traceCandidateRef: null,
      ...(attempts ? { automaticRecovery: { stage: "VERIFY_EMAIL", attempts, diagnosticRef: "mail-timeout" }, recoveryAttempts: { VERIFY_EMAIL: attempts } } : {}),
    }) as unknown as InternalFulfillment;

    it("the consequence, as the worker states the status: 'related' never starts the A2 missing-mail probe and, once the VERIFY_EMAIL budget is spent, is a truthful stop; 'no mail' starts the probe", () => {
      const reducer = new FulfillmentReducer();
      for (const attempts of [0, 6]) {
        const related = reducer.reduce(pending(attempts), stop(relatedUnusable.reason));
        expect(related.next).not.toBe("CLEAN_LOGIN");
        expect(related.state.verificationMailMissing ?? false).toBe(false);
      }
      const spent = reducer.reduce(pending(6), stop(relatedUnusable.reason));
      expect(spent.next).toBeNull();
      expect(spent.state.result).toMatchObject({ kind: "STOPPED", diagnosticRef: `email-verification-mail-timeout:${relatedUnusable.reason}` });
      // Control: the missing-mail status waits within the budget, then starts the probe (A2, unchanged).
      expect(reducer.reduce(pending(0), stop(noMail.reason)).next).toBe("VERIFY_EMAIL");
      const probe = reducer.reduce(pending(6), stop(noMail.reason));
      expect(probe.next).toBe("CLEAN_LOGIN");
      expect(probe.state).toMatchObject({ accountState: "REGISTERED", verificationMailMissing: true });
    });

    // Lead decisions section 12, SEC-W4-R1-02: the reducer (platform-placement-fulfillment-reducer.ts, P2B) gives
    // 'related, no supported link or code' the bounded VERIFY_EMAIL waits that 'no mail' gets, and stops without the
    // probe once they are spent (the assertion above). P2B landed that transition and flipped this case from it.fails
    // to it, with the assertion unchanged (P3's cross-partition request in its round-2 result).
    it("within the VERIFY_EMAIL budget, 'related' waits again for a later mail, as 'no mail' does (SEC-W4-R1-02)", () => {
      expect(new FulfillmentReducer().reduce(pending(0), stop(relatedUnusable.reason)).next).toBe("VERIFY_EMAIL");
    });

    it("SEC-W4-R1-02: a link-free pre-mail answers the first wait as related; the next wait issues the confirmation mail that followed it", async () => {
      const preMail = mail({ messageId: "<welcome@site.test>", subject: "Welcome to site.test", date: at(3), body: "Thanks for signing up! To activate your account, please confirm your e-mail address with the link in the separate message we are sending you." });
      const lateConfirm = mail({ messageId: "<confirm@site.test>", date: at(150), body: "Please confirm your e-mail: https://site.test/verify?token=Zq7Lm2XvR9bT4kWp8NcY3dHs6FgJ1aQe" });
      const mailbox: Sprint500VerificationMessage[][] = [[preMail]];
      const { fulfillments, service } = chain("CANDIDATE", mailbox);
      await expect(wait(service)).resolves.toEqual(relatedUnusable);
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
      // The late mail lands after the first bounded wait; the IMAP pass of the next wait sees both.
      mailbox.push([preMail, lateConfirm]);
      await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: "https://site.test/verify?token=Zq7Lm2XvR9bT4kWp8NcY3dHs6FgJ1aQe" });
      expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", expect.any(String), "URL");
    });
  });

  describe("lead section 12: a token-less page is never issued through the real chain, whatever its slug or parameter looks like (SEC-W4-R1-01, FBPA-R1-01)", () => {
    const base36Ms = (1_761_386_400_000).toString(36);
    const hexSeconds = Math.floor(1_761_386_400_000 / 1_000).toString(16);
    it.each([
      ["a camelCase page name with a year", "Please confirm your site.test e-mail address: https://site.test/account/confirmed/registrationComplete2026"],
      ["a camelCase slug with a step number", "Please confirm your e-mail address: https://site.test/welcome/emailConfirmedStep2"],
      ["a slug with 2fa", "Please confirm your site.test e-mail address: https://site.test/account/confirmed-enable-2fa-next"],
      ["a slug with 1st", "Please confirm your e-mail address: https://site.test/registration/complete-your-1st-post"],
      ["a slug with 24h", "Please confirm your e-mail address: https://site.test/account/confirmed-within-24h"],
      ["a base-36 timestamp t=", `Please confirm your site.test e-mail address: https://site.test/account/confirmed?t=${base36Ms}`],
      ["a hex timestamp t=", `Please confirm your e-mail address: https://site.test/account/confirmed?t=${hexSeconds}`],
      ["an ISO-8601 t=", "Please confirm your e-mail address: https://site.test/account/confirmed?t=20261025T120000Z"],
      ["a promo_code of words", "Please confirm your e-mail address: https://site.test/registration/complete?promo_code=WELCOME-NEW-MEMBER"],
      ["the reviewer's ref_code welcome mail", "Welcome to site.test! Your registration is complete: https://site.test/account/confirmed?ref_code=welcome-email-2026"],
      ["the reviewer's promo_code welcome mail", "Your site.test account is confirmed. Enjoy: https://site.test/welcome/confirmed?promo_code=SPRING-WELCOME-OFFER"],
      ["the reviewer's source_code welcome mail", "Your registration is complete: https://site.test/registration/confirmed?source_code=newsletter-signup-form"],
      ["the reviewer's api_key welcome mail", "Your site.test account is confirmed: https://site.test/account/confirmed?api_key=public-site-key-2026"],
      ["a word-slug token= value", "Please confirm your e-mail address: https://site.test/verify?token=fixture-token-site"],
    ])("candidate: %s issues nothing and ends the wait without a value", async (_label, body) => {
      const { fulfillments, service } = chain("CANDIDATE", [[mail({ subject: "Welcome to site.test", body })]]);
      const answer = await wait(service);
      expect(answer).toMatchObject({ kind: "TIMEOUT" });
      expect(answer).not.toHaveProperty("url");
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });
  });

  describe("FBPA-R1-02: a statement that the address is already verified keeps the missing-mail path (A2 unchanged)", () => {
    it.each([
      ["Your site.test account has been activated. Welcome aboard! https://site.test/"],
      ["Thanks! Your e-mail is confirmed. Visit your profile: https://site.test/profile"],
    ])("candidate: '%s' ends the wait as no related verification message", async (body) => {
      const { fulfillments, service } = chain("CANDIDATE", [[mail({ subject: "Welcome to Site", body })]]);
      await expect(wait(service)).resolves.toEqual(noMail);
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });
  });

  describe("SEC-W4-02: a token-less same-site page is never issued, whatever token-like name its link carries", () => {
    it.each([
      ["a timestamp t= parameter", "Your site.test account is confirmed. Continue: https://site.test/account/confirmed?t=1730000000"],
      ["a hyphenated slug with a digit", "Please confirm your e-mail: https://site.test/registration-complete-2026"],
      ["a profile step slug", "Please confirm your e-mail: https://site.test/complete-your-account-step2"],
      ["a fragment-only token", "Please confirm your e-mail: https://site.test/account/confirmed#token=fixture123"],
    ])("candidate: %s is not issued; the wait ends as 'related, no supported link or code'", async (_label, body) => {
      const { fulfillments, service } = chain("CANDIDATE", [[mail({ body })]]);
      await expect(wait(service)).resolves.toEqual(relatedUnusable);
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });
  });

  describe("SEC-W4-01: a subdomain site's mail never becomes this reservation's candidate", () => {
    const forumWithParentFooter = mail({
      from: "Forum <noreply@forum.site.test>", messageId: "<forum-2@forum.site.test>",
      body: "Please confirm your e-mail for the forum: https://forum.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_forum\nPart of the site.test network: https://site.test/",
    });

    it("candidate: beside this site's own confirm mail it is not ambiguous: this site's link is issued", async () => {
      const { fulfillments, service } = chain("CANDIDATE", [[forumWithParentFooter, mail()]]);
      await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
      expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", expect.any(String), "URL");
    });

    it("candidate: alone, attributable through its footer link, it is an off-site verify link: MAIL_REJECTED, nothing issued (fail closed)", async () => {
      const { fulfillments, service } = chain("CANDIDATE", [[forumWithParentFooter]]);
      const refusal = await wait(service).then(() => null, (error: unknown) => error);
      expect(refusal).toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_MAIL_REJECTED" });
      expect(JSON.stringify(refusal)).not.toMatch(/Q7xK2m9VbT4pLz8RwN3c|fixture-/u);
      expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    });
  });

  it("candidate: an HTML confirm mail with a <style> colour and a copyright footer issues its one link, never MAIL_AMBIGUOUS (SEC-R0-02)", async () => {
    const link = "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site";
    const html = `<html><head><title>Confirm your e-mail</title><style>body{color:#333333}</style></head><body><p>Please confirm your e-mail address.</p><a href="${link}">Confirm</a><p>(c) 2026 Site Ltd. All rights reserved.</p></body></html>`;
    const { fulfillments, service } = chain("CANDIDATE", [[mail({ body: `Please confirm your e-mail address: ${link}\n${html}` })]]);
    await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: link });
    expect(fulfillments.recordVerificationArtifactIssued).toHaveBeenCalledExactlyOnceWith("work-1", "worker-1", expect.any(String), "URL");
  });

  it("candidate: another site's confirm mail on a subdomain of the reserved domain ends as TIMEOUT, not MAIL_REJECTED (SEC-R0-03)", async () => {
    const forum = mail({ from: "Forum <noreply@forum.site.test>", messageId: "<forum@forum.site.test>", body: "Please confirm your e-mail for forum.site.test: https://forum.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_forum" });
    const alone = chain("CANDIDATE", [[forum]]);
    await expect(wait(alone.service)).resolves.toEqual(noMail);
    expect(alone.fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
    const beside = chain("CANDIDATE", [[forum, mail()]]);
    await expect(wait(beside.service)).resolves.toMatchObject({ kind: "URL", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
  });

  it("candidate: a Laravel-style signed verify link is one candidate", async () => {
    // Laravel's shape: /email/verify/<id>/<sha1 of the address>?expires=<unix time>&signature=<HMAC-SHA256 hex> (synthetic values).
    const laravel = "https://site.test/email/verify/12345/88fc11cf97e83d3febdd0dd4e10901b2bdfb749d?expires=1761300000&signature=e3aabbdab5a9d63452e754fbe46a8b800115991f2f5842789272718956ce7510";
    const { service } = chain("CANDIDATE", [[mail({ subject: "Verify Email Address", body: `Please click the button below to verify your email address. ${laravel}` })]]);
    await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: laravel });
  });

  it("candidate: a welcome-only mail gives no candidate", async () => {
    const welcome = mail({ subject: "Welcome to site.test", body: "Welcome! Your site.test account was created. Visit https://site.test/ or https://site.test/account" });
    const { fulfillments, service } = chain("CANDIDATE", [[welcome]]);
    await expect(wait(service)).resolves.toEqual(noMail);
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("candidate: two distinct site links are a deterministic MAIL_AMBIGUOUS, with nothing issued", async () => {
    const resend = mail({ messageId: "<resend@site.test>", date: at(40), body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_resend" });
    const { fulfillments, service } = chain("CANDIDATE", [[mail(), resend]]);
    await expect(wait(service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_MAIL_AMBIGUOUS" });
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("candidate: an unsafe verification mail attributable to this site and recipient is a deterministic MAIL_REJECTED", async () => {
    const offSite = mail({ body: "Confirm your e-mail for site.test: https://evil-mailer.example/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_off-site" });
    const { fulfillments, service } = chain("CANDIDATE", [[offSite]]);
    await expect(wait(service)).rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_MAIL_REJECTED" });
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("candidate: a site code mail on a magic-link-only candidate returns no code (D6)", async () => {
    const { fulfillments, service } = chain("CANDIDATE", [[mail({ body: "Your site.test verification code is 482913" })]]);
    const refusal = await wait(service).then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ status: 409, message: "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED" });
    expect(JSON.stringify(refusal)).not.toContain("482913");
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("candidate: a site mail dated before the freshness bound is not issued (sender clock skew is a coverage limit)", async () => {
    const { fulfillments, service } = chain("CANDIDATE", [[mail({ date: new Date(reservedSince.getTime() - 1_000) })]]);
    await expect(wait(service)).resolves.toEqual({ kind: "TIMEOUT", reason: "verification_message_predates_current_submit", diagnostic: { resultKind: "STALE_MESSAGE", stage: "CLASSIFY", reason: "STALE_MESSAGE", evidence: read } });
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("candidate: passwordless sign-in and password-reset mails are not issued as verification", async () => {
    const signIn = mail({ subject: "Your sign-in link for site.test", body: "Click to sign in to site.test: https://site.test/auth/magic?token=vrf_Q7xK2m9VbT4pLz8RwN3c_login" });
    const reset = mail({ subject: "Reset your password", messageId: "<reset@site.test>", body: "Reset your site.test password: https://site.test/password/reset?token=vrf_Q7xK2m9VbT4pLz8RwN3c_reset" });
    const { fulfillments, service } = chain("CANDIDATE", [[signIn, reset]]);
    await expect(wait(service)).resolves.toEqual(noMail);
    expect(fulfillments.recordVerificationArtifactIssued).not.toHaveBeenCalled();
  });

  it("KNOWN keeps today's classification: newest wins between two links (old route, owner sign-off)", async () => {
    const resend = mail({ messageId: "<resend@site.test>", date: at(40), body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_resend" });
    const { service } = chain("KNOWN", [[mail(), resend]]);
    await expect(wait(service)).resolves.toMatchObject({ kind: "URL", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_resend" });
  });
});

const databaseUrl = process.env.EMAIL_VERIFICATION_TEST_DATABASE_URL ?? process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("production IMAP activation backend on PostgreSQL: two ACTIVE lifecycles on one mailbox (D2)", () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  // Letters only: a 4-8 digit run in a fixture host would be read as a code by today's (KNOWN) classifier (D12).
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10).replace(/[0-9]/g, (digit) => "ghijklmnop"[Number(digit)]!);
  const recipient = `p3-shared-${suffix}@mail.test`;
  const domains = { a: `p3-a-${suffix}.test`, b: `p3-b-${suffix}.test` };
  const lifecycleIds: Record<"a" | "b", string> = { a: "", b: "" };
  let emailAccountId = "";
  const hex = (...parts: string[]) => createHash("sha256").update(parts.join("|")).digest("hex");

  beforeAll(async () => {
    const account = await prisma.emailAccount.create({ data: { email: recipient, secretRef: `p3-opaque-ref-${suffix}` } });
    emailAccountId = account.id;
    for (const key of ["a", "b"] as const) {
      const domain = domains[key];
      const site = await prisma.site.create({ data: { domain, url: `https://${domain}` } });
      const now = new Date();
      const receipt = await prisma.registrationMailReservationReceipt.create({ data: {
        schemaVersion: "registration-mail-reservation/v1", domain, manifestHash: hex("manifest", key, suffix), authorityHash: hex("authority", key, suffix), snapshotHash: hex("snapshot", key, suffix),
        registrationPlanHash: hex("plan", key, suffix), siteId: site.id, mailboxBindingHash: hex("binding", key, suffix), emailAccountId: account.id, recipientHash: hex("recipient", suffix),
        executionOperationHash: hex("operation", key, suffix), purposeRevision: "p3-test", policyRevision: "p3-test", freshnessAfter: now, allowedHosts: [domain], allowedHostsHash: hex("hosts", domain),
        expiresAt: new Date(now.getTime() + 40 * 60_000), reservationHash: hex("reservation", key, suffix),
      } });
      // Site B's lifecycle is created later: it is the mailbox's newest ACTIVE lifecycle.
      const lifecycle = await prisma.registrationMailReservationLifecycle.create({ data: { receiptId: receipt.id, executionOperationHash: receipt.executionOperationHash, status: "ACTIVE", brokerReservationId: `p3-broker-${key}-${suffix}`, expiresAt: receipt.expiresAt, createdAt: new Date(now.getTime() + (key === "b" ? 1_000 : 0)) } });
      lifecycleIds[key] = lifecycle.id;
    }
  });

  afterAll(async () => { await prisma.$disconnect(); });

  it("each wait polls only its own reservation's domain, and a cancelled one is refused", async () => {
    const mail: Sprint500VerificationMessage[] = (["a", "b"] as const).map((key, index) => ({
      from: `noreply@${domains[key]}`, to: recipient, subject: "Confirm your e-mail", date: new Date(Date.now() + 60_000 + index), messageId: `<${key}-${suffix}@mail.test>`,
      body: `Confirm your address: https://${domains[key]}/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_${key}`,
    }));
    pollMock.mockImplementation(async (input) => classifySprint500VerificationMessages(mail, { expectedRecipient: input.account.email, domain: input.domain, since: input.since }));
    const backend = new ProductionImapActivationBackend(prisma as never);
    const box = { id: emailAccountId, recipient };
    const sinceNow = new Date(Date.now() - 60_000);

    for (const key of ["a", "b"] as const) {
      await expect(backend.waitForVerification({ mailbox: box, since: sinceNow, timeoutMs: 20_000, reservation: { lifecycleId: lifecycleIds[key], domain: domains[key], allowedHosts: [domains[key]] } }))
        .resolves.toMatchObject({ kind: "link", url: `https://${domains[key]}/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_${key}` });
      expect(pollMock).toHaveBeenLastCalledWith(expect.objectContaining({ domain: domains[key] }), expect.anything());
    }

    await prisma.registrationMailReservationLifecycle.update({ where: { id: lifecycleIds.a }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    pollMock.mockClear();
    await expect(backend.waitForVerification({ mailbox: box, since: sinceNow, timeoutMs: 20_000, reservation: { lifecycleId: lifecycleIds.a, domain: domains.a, allowedHosts: [domains.a] } }))
      .rejects.toMatchObject({ status: 409, message: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
    expect(pollMock).not.toHaveBeenCalled();
  });
});
