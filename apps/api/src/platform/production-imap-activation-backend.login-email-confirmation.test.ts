import { beforeEach, describe, expect, it, vi } from "vitest";
import { classifySprint500VerificationMessages, pollImapForSprint500Verification, type Sprint500VerificationMessage } from "../worker/sprint500-email-activation.service";
import { readSecret } from "../common/secret-store";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";

// Root2692 login-email-confirmation/v1: the credential-bound poll of the existing IMAP backend. No secret store, IMAP
// server or network: the secret read, the IMAP pass and the confirming login are replaced. Synthetic values only.
const imap = vi.hoisted(() => ({ loginWorks: false, constructed: 0 }));
vi.mock("../common/secret-store", () => ({ readSecret: vi.fn() }));
vi.mock("imapflow", () => ({
  ImapFlow: vi.fn(function ImapFlowStub() {
    imap.constructed += 1;
    return {
      connect: async () => { if (!imap.loginWorks) throw new Error("synthetic login refused"); },
      list: async () => [],
      logout: async () => undefined,
    };
  }),
}));
vi.mock("../worker/sprint500-email-activation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker/sprint500-email-activation.service")>();
  return { ...actual, pollImapForSprint500Verification: vi.fn() };
});

const pollMock = vi.mocked(pollImapForSprint500Verification);
const readSecretMock = vi.mocked(readSecret);
const RECIPIENT = "owner@mail.test";
const PASSWORD = "fixture-placeholder-password";
const SINCE = new Date("2026-11-08T12:00:00Z");
const input = (over: Record<string, unknown> = {}) => ({ emailAccountId: "mailbox-1", recipient: RECIPIENT, siteHost: "site.test", since: SINCE, timeoutMs: 30_000, ...over }) as never;

function backend(account: Record<string, unknown> | null = { id: "mailbox-1", email: RECIPIENT, provider: null, secretRef: "opaque-secret-ref", status: "used" }) {
  const prisma: any = {
    emailAccount: { findUnique: vi.fn(async () => account) },
    registrationMailReservationLifecycle: { findUnique: vi.fn(), findFirst: vi.fn() },
  };
  return { subject: new ProductionImapActivationBackend(prisma), prisma };
}
const mail = (over: Partial<Sprint500VerificationMessage> = {}): Sprint500VerificationMessage => ({
  from: "noreply@site.test", to: RECIPIENT, subject: "Confirm your login", date: new Date("2026-11-08T12:00:05Z"), messageId: "<m1@site.test>",
  body: "Your site.test confirmation code is 482913", ...over });
const classify = (messages: Sprint500VerificationMessage[]) => pollMock.mockImplementation(async (pollInput) =>
  classifySprint500VerificationMessages(messages, { expectedRecipient: pollInput.account.email, domain: pollInput.domain, since: pollInput.since,
    ...(pollInput.loginCodeRules ? { loginCodeRules: true } : {}) }));
// Root2912: a single-code login mail with ordinary footer digits (a link's and an address's digits, a © year, a year before
// "All rights reserved", a code in the <title>). Synthetic values only.
const FOOTER_TEXT = "Your site.test confirmation code is 482913.\nFor your security, never share this code.\n"
  + "Help: https://site.test/help/2026 or support2026@site.test\n© 2026 Site Test. 2026 All rights reserved.";
const FOOTER_HTML = "<html><head><title>Your code 482913</title><style>.box{width:6000px}</style></head><body><p>Your site.test confirmation code is "
  + "<b>482913</b>.</p><p>For your security, never share this code.</p><p><a href=\"https://site.test/\">Site Test</a> <a href=\"https://site.test/help/2026\">Help</a> &copy; 2026 Site Test</p></body></html>";
const footerMail = () => mail({ body: `${FOOTER_TEXT}\n${FOOTER_HTML}` });

beforeEach(() => {
  pollMock.mockReset();
  readSecretMock.mockReset();
  readSecretMock.mockResolvedValue({ password: PASSWORD, imapHost: "imap.mail.test", imapPort: 993 } as never);
  imap.loginWorks = false;
  imap.constructed = 0;
});

describe("ProductionImapActivationBackend.pollLoginEmailConfirmation", () => {
  it("polls the credential's own mailbox for the site host from the login's freshness bound and answers the code", async () => {
    classify([mail()]);
    const { subject, prisma } = backend();
    const result = await subject.pollLoginEmailConfirmation(input());
    expect(result).toEqual({ kind: "CODE", code: "482913", receivedAt: new Date("2026-11-08T12:00:05Z") });
    expect(prisma.emailAccount.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "mailbox-1" } }));
    expect(prisma.registrationMailReservationLifecycle.findUnique).not.toHaveBeenCalled();
    expect(prisma.registrationMailReservationLifecycle.findFirst).not.toHaveBeenCalled();
    const [pollInput] = pollMock.mock.calls[0]!;
    expect(pollInput).toMatchObject({ account: { email: RECIPIENT, password: PASSWORD }, domain: "site.test", allowedHosts: ["site.test"], since: SINCE, timeoutMs: 30_000, pollIntervalMs: 5_000, purpose: "activation" });
    expect(pollInput).not.toHaveProperty("strictCandidateRules");
    expect(pollInput).toHaveProperty("loginCodeRules", true);
  });

  it("Root2912: reads the one labelled code of a login mail whose footer holds help-link, address and year digits", async () => {
    classify([footerMail()]);
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "CODE", code: "482913", receivedAt: new Date("2026-11-08T12:00:05Z") });
  });

  it("Root2912: the registration (default) reading of that same mail is unchanged and still ambiguous", () => {
    const options = { expectedRecipient: RECIPIENT, domain: "site.test", since: SINCE };
    expect(classifySprint500VerificationMessages([footerMail()], options)).toEqual({ kind: "ambiguous", reason: "multiple verification artifacts in one message" });
    expect(classifySprint500VerificationMessages([footerMail()], { ...options, loginCodeRules: true })).toMatchObject({ kind: "code", code: "482913" });
  });

  it.each([
    ["mail to another recipient", [mail({ to: "someone-else@mail.test" })], "UNSAFE_MESSAGE"],
    ["only mail older than the login", [mail({ date: new Date("2026-11-08T11:59:00Z") })], "NO_FRESH_CODE"],
    ["two equally fresh different codes", [mail(), mail({ messageId: "<m2@site.test>", body: "Your site.test confirmation code is 739104" })], "AMBIGUOUS_CODE"],
    ["two distinct labelled codes in one mail", [mail({ body: "Your site.test confirmation code is 482913. Your backup code is 739104." })], "AMBIGUOUS_CODE"],
    ["a code and a same-site verification link in one mail", [mail({ body: "Your site.test confirmation code is 482913 or confirm: https://site.test/confirm-login?token=vrf_Q7xK2m9VbT4pLz8RwN3c" })], "AMBIGUOUS_CODE"],
    ["a link instead of a code", [mail({ body: "Confirm your login: https://site.test/confirm-login?token=vrf_Q7xK2m9VbT4pLz8RwN3c" })], "UNSAFE_MESSAGE"],
    ["no related mail", [mail({ subject: "Weekly news", body: "Nothing to see" })], "NO_FRESH_CODE"],
  ] as const)("answers %s through the real classifier as %s", async (_label, messages, reason) => {
    classify([...messages]);
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason });
  });

  it.each([
    [{ kind: "none", reason: "verification mailbox timeout:no related verification message" }, "NO_FRESH_CODE"],
    [{ kind: "none", reason: "verification mailbox timeout:related message has no supported link or code" }, "NO_FRESH_CODE"],
    [{ kind: "stale_message", reason: "verification message predates current submit" }, "NO_FRESH_CODE"],
    [{ kind: "none", reason: "verification mailbox timeout:imap_poll_failed" }, "MAIL_POLL_FAILED"],
    [{ kind: "unsupported", reason: "imap_tls_failed" }, "MAIL_POLL_FAILED"],
    [{ kind: "code", code: "12ab", receivedAt: "2026-11-08T12:00:05Z", messageIdHash: "h" }, "UNSAFE_MESSAGE"],
    [{ kind: "link", url: "https://site.test/x", receivedAt: "2026-11-08T12:00:05Z", messageIdHash: "h" }, "UNSAFE_MESSAGE"],
    [{ kind: "unsafe_message", reason: "x" }, "UNSAFE_MESSAGE"],
    [{ kind: "recipient_mismatch", reason: "x" }, "UNSAFE_MESSAGE"],
    [{ kind: "ambiguous", reason: "x" }, "AMBIGUOUS_CODE"],
  ] as const)("maps the poll answer %j to %s", async (answer, reason) => {
    pollMock.mockResolvedValue(answer as never);
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason });
    expect(imap.constructed).toBe(0);
  });

  it("answers MAIL_AUTH_FAILED when the passes failed at LOGIN and a separate login also fails", async () => {
    pollMock.mockResolvedValue({ kind: "unsupported", reason: "imap_auth_failed" } as never);
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAIL_AUTH_FAILED" });
    pollMock.mockResolvedValue({ kind: "none", reason: "verification mailbox timeout:imap_auth_failed" } as never);
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAIL_AUTH_FAILED" });
    expect(imap.constructed).toBe(2);
  });

  it("answers the confirmed-login rewrite (passes failed at LOGIN, a separate login worked) as MAIL_POLL_FAILED, never NO_FRESH_CODE", async () => {
    imap.loginWorks = true;
    pollMock.mockResolvedValue({ kind: "unsupported", reason: "imap_auth_failed" } as never);
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAIL_POLL_FAILED" });
  });

  it("answers MAIL_POLL_FAILED when the poll loop throws, with no error text in the answer", async () => {
    pollMock.mockRejectedValue(new Error(`exploded near ${PASSWORD}`));
    const answer = await backend().subject.pollLoginEmailConfirmation(input());
    expect(answer).toEqual({ kind: "UNAVAILABLE", reason: "MAIL_POLL_FAILED" });
    expect(JSON.stringify(answer)).not.toContain(PASSWORD);
  });

  it.each([
    ["no account", null],
    ["a disabled account", { id: "mailbox-1", email: RECIPIENT, provider: null, secretRef: "opaque-secret-ref", status: "disabled" }],
    ["a failed account", { id: "mailbox-1", email: RECIPIENT, provider: null, secretRef: "opaque-secret-ref", status: "failed" }],
    ["no secret reference", { id: "mailbox-1", email: RECIPIENT, provider: null, secretRef: null, status: "used" }],
    ["another address than the bound recipient", { id: "mailbox-1", email: "other@mail.test", provider: null, secretRef: "opaque-secret-ref", status: "available" }],
  ])("answers MAILBOX_UNAVAILABLE for %s without reading a secret or polling", async (_label, account) => {
    await expect(backend(account).subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAILBOX_UNAVAILABLE" });
    expect(readSecretMock).not.toHaveBeenCalled();
    expect(pollMock).not.toHaveBeenCalled();
  });

  it("answers MAILBOX_UNAVAILABLE when the secret has no password or cannot be read", async () => {
    readSecretMock.mockResolvedValueOnce({} as never);
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAILBOX_UNAVAILABLE" });
    readSecretMock.mockRejectedValueOnce(new Error("secret store unavailable"));
    await expect(backend().subject.pollLoginEmailConfirmation(input())).resolves.toEqual({ kind: "UNAVAILABLE", reason: "MAILBOX_UNAVAILABLE" });
    expect(pollMock).not.toHaveBeenCalled();
  });

  it("refuses a wait outside the backend bounds and an invalid binding before any read", async () => {
    const { subject, prisma } = backend();
    for (const timeoutMs of [4_999, 120_001, 1.5]) await expect(subject.pollLoginEmailConfirmation(input({ timeoutMs }))).rejects.toThrow("production_imap_timeout_invalid");
    await expect(subject.pollLoginEmailConfirmation(input({ siteHost: "not a host" }))).rejects.toThrow("production_imap_login_binding_invalid");
    await expect(subject.pollLoginEmailConfirmation(input({ since: new Date("x") }))).rejects.toThrow("production_imap_login_binding_invalid");
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
  });
});
