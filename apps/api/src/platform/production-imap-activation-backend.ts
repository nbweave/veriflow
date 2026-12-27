import { ConflictException, Injectable } from "@nestjs/common";
import { ImapFlow } from "imapflow";
import { PrismaService } from "../prisma/prisma.service";
import { readSecret } from "../common/secret-store";
import { pollImapForSprint500Verification, resolveImapAuthUsername, resolveImapSettings, type EmailSecret, type ImapSettings } from "../worker/sprint500-email-activation.service";
import { attachMailWaitDiagnostic, mailWaitDiagnostic, mailWaitDiagnosticOf } from "../worker/mail-wait-diagnostic";
import type { ImapActivationBackend, ImapActivationWaitInput, MailReservationBinding, ProductionMailbox } from "./production-mail-broker";
import type { ActivationMailReservationBinding } from "./platform-mail-broker";
import type { Prisma } from "@prisma/client";
import { activationReceiptHashValid, activationRecipientHash } from "./account-activation-authorization";

/** Production adapter over the existing bounded TLS IMAP reader. Secret
 * material stays inside this backend and neither message bodies nor mailbox
 * credentials cross the MailBroker boundary. */
@Injectable()
export class ProductionImapActivationBackend implements ImapActivationBackend {
  constructor(private readonly prisma: PrismaService) {}

  async reserve(input: { runId: string; siteId: string }): Promise<ProductionMailbox> {
    if (!hash(input.runId) || !input.siteId) throw new Error("mailbroker_reservation_identity_invalid");
    const lifecycle = await this.prisma.registrationMailReservationLifecycle.findFirst({
      where: { executionOperationHash: input.runId, status: "RESERVING" },
      include: { receipt: true },
      orderBy: { createdAt: "desc" }
    });
    if (!lifecycle?.receipt || lifecycle.receipt.siteId !== input.siteId) throw new Error("mailbroker_reservation_lineage_invalid");
    const account = await this.prisma.emailAccount.findUnique({ where: { id: lifecycle.receipt.emailAccountId }, select: { id: true, email: true, provider: true, status: true, secretRef: true } });
    if (!account?.email || account.status !== "available" || !account.secretRef) throw new Error("mailbroker_reservation_mailbox_unavailable");
    return { id: account.id, recipient: account.email.trim().toLowerCase(), provider: account.provider };
  }

  async waitForMagicLink(input: ImapActivationWaitInput) {
    const result = await this.poll(input);
    if (result.kind === "link") return { url: result.url, recipient: input.mailbox.recipient, receivedAt: new Date(result.receivedAt) };
    if (["ambiguous", "unsafe_message", "recipient_mismatch"].includes(result.kind)) throw new Error(`production_imap_${result.kind}`);
    return null;
  }

  /** W3: the poll loop's finite diagnostic (mailWaitDiagnosticOf) travels with each answer: on a timeout as an
   * additive `diagnostic` field, on a refusal and on a link or code in the in-process side table only. The answer
   * shapes and the refusal messages are unchanged.
   *
   * F8 (W3-fix): poll() (frozen, drift-pinned) rewrites an IMAP authentication failure whose confirming login then
   * succeeds into "no related verification message". The mailbox was never read on those passes, so that answer would
   * start the missing-mail wait and probe. The rewrite is the only poll() answer without a diagnostic (the poll loop
   * attaches one to every result), so it is recognised here and answered as the transient poll failure it is: the
   * existing reason the same LOGIN rejection had before F1, with FAILED/AUTH/UNKNOWN (the passes failed at LOGIN, a
   * separate login worked: no credential verdict, no read). waitForMagicLink and waitForOtp answer null either way. */
  async waitForVerification(input: ImapActivationWaitInput) {
    const result = await this.poll(input);
    if (confirmedLoginRewrite(result)) {
      return { kind: "timeout" as const, reason: CONFIRMED_LOGIN_POLL_FAILURE, diagnostic: mailWaitDiagnostic("FAILED", "AUTH", "UNKNOWN", { attempted: true }) };
    }
    const diagnostic = mailWaitDiagnosticOf(result);
    const carry = <T>(answer: T) => diagnostic ? attachMailWaitDiagnostic(answer, diagnostic) : answer;
    if (result.kind === "link") return carry({ kind: "link" as const, url: result.url, recipient: input.mailbox.recipient, receivedAt: new Date(result.receivedAt) });
    if (result.kind === "code") return carry({ kind: "otp" as const, otp: result.code, recipient: input.mailbox.recipient, receivedAt: new Date(result.receivedAt) });
    if (["ambiguous", "unsafe_message", "recipient_mismatch"].includes(result.kind)) throw carry(new Error(`production_imap_${result.kind}`));
    return { kind: "timeout" as const, reason: result.reason, ...(diagnostic ? { diagnostic } : {}) };
  }

  async waitForOtp(input: ImapActivationWaitInput) {
    const result = await this.poll(input);
    if (result.kind === "code") return { otp: result.code, recipient: input.mailbox.recipient, receivedAt: new Date(result.receivedAt) };
    if (["ambiguous", "unsafe_message", "recipient_mismatch"].includes(result.kind)) throw new Error(`production_imap_${result.kind}`);
    return null;
  }

  async release(_input: { mailbox: ProductionMailbox; outcome: "success" | "timeout" | "failed" }): Promise<void> {
    // No IMAP connection is opened for reservation-only lifecycle release.
  }

  async validateRedirect(input: { url: string; allowedHosts: string[] }): Promise<boolean> {
    try {
      const url = new URL(input.url);
      return url.protocol === "https:" && !url.username && !url.password && input.allowedHosts.includes(url.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  /**
   * Root2692 login-email-confirmation/v1: ONE bounded poll of a site credential's OWN bound mailbox for the code a site
   * e-mails right after that credential's LOGIN_SUBMIT. The binding is the credential's EmailAccount (id and exact
   * recipient), the site host and the login intent's freshness bound, all read server-side by the caller; there is no
   * registration reservation, lifecycle or lineage. It reuses poll()'s internals (secret read, IMAP settings, auth user
   * name, the bounded poll loop, the classifier's exact-recipient rule and the confirmed-login rewrite handling) and
   * answers a finite result only: the code itself (CODE) or one fixed reason. No message body, address, secret or
   * error text crosses it.
   */
  async pollLoginEmailConfirmation(input: LoginEmailConfirmationPollInput): Promise<LoginEmailConfirmationPollResult> {
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 5_000 || input.timeoutMs > 120_000) throw new Error("production_imap_timeout_invalid");
    const host = typeof input.siteHost === "string" ? input.siteHost.trim().toLowerCase() : "";
    if (!LOGIN_SITE_HOST.test(host) || !(input.since instanceof Date) || !Number.isFinite(input.since.getTime())) throw new Error("production_imap_login_binding_invalid");
    const account = await this.prisma.emailAccount.findUnique({ where: { id: input.emailAccountId }, select: { id: true, email: true, provider: true, secretRef: true, status: true } });
    if (!account?.secretRef || !account.email || !LOGIN_USABLE_MAILBOX_STATUSES.has(String(account.status))
      || account.email.trim().toLowerCase() !== input.recipient.trim().toLowerCase()) return unavailable("MAILBOX_UNAVAILABLE");
    const access = await this.mailboxAccess(account).catch(() => null);
    if (!access) return unavailable("MAILBOX_UNAVAILABLE");
    let polled: Awaited<ReturnType<ProductionImapActivationBackend["pollMailbox"]>>;
    try {
      polled = await this.pollMailbox(account, access, { domain: host, allowedHosts: [host], since: input.since, timeoutMs: input.timeoutMs, loginCodeRules: true });
    } catch {
      return unavailable("MAIL_POLL_FAILED");
    }
    // The confirmed-login rewrite of poll(): the passes failed at LOGIN while a separate login worked, so the mailbox
    // was never read. That is a poll failure, never "no fresh code"; a login that also fails is the auth verdict.
    if (polled.auth === "CONFIRMED_LOGIN") return unavailable("MAIL_POLL_FAILED");
    if (polled.auth === "REJECTED") return unavailable("MAIL_AUTH_FAILED");
    return loginEmailConfirmationAnswer(polled.result);
  }

  private async poll(input: ImapActivationWaitInput) {
    if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 5_000 || input.timeoutMs > 120_000) throw new Error("production_imap_timeout_invalid");
    // Item 11 (RULINGS.md section 4): exactly one of the activation's binding and the ordinary wait's own reservation (D2).
    // Both or neither is refused here, before any database lookup or mailbox read; there is no unbound poll and no
    // "newest lifecycle" lookup on any path.
    if (Boolean(input.binding) === Boolean(input.reservation)) throw new Error("production_imap_domain_binding_invalid");
    const account = await this.prisma.emailAccount.findUnique({ where: { id: input.mailbox.id }, select: { id: true, email: true, provider: true, secretRef: true } });
    if (!account?.secretRef || account.email.trim().toLowerCase() !== input.mailbox.recipient.trim().toLowerCase()) throw new Error("production_imap_mailbox_binding_invalid");
    const { domain, allowedHosts } = input.binding ? await this.activationHosts(account, input.binding) : await this.reservationHosts(account.id, input.reservation);
    const access = await this.mailboxAccess(account);
    if (!access) throw new Error("production_imap_secret_unavailable");
    const { result, auth } = await this.pollMailbox(account, access, { domain, allowedHosts, since: input.since, timeoutMs: input.timeoutMs, strictCandidateRules: input.strictCandidateRules });
    if (auth === "CONFIRMED_LOGIN") {
      return { kind: "none" as const, reason: "no related verification message" };
    }
    return result;
  }

  /** The mailbox secret and the IMAP settings poll() and the login poll both use. Null when there is no password. */
  private async mailboxAccess(account: { email: string; provider: string | null; secretRef: string | null }) {
    const secret = await readSecret<EmailSecret>("emails", account.secretRef!);
    if (!secret?.password) return null;
    return { password: secret.password, settings: resolveImapSettings(account.email, account.provider, secret), authUsername: resolveImapAuthUsername(account.email, secret) };
  }

  /** The bounded poll loop plus poll()'s auth-failure confirmation: `auth` is CONFIRMED_LOGIN when the passes failed at
   * LOGIN but a separate login worked, REJECTED when that login also failed, null otherwise. */
  private async pollMailbox(
    account: { email: string; provider: string | null },
    access: { password: string; settings: ImapSettings; authUsername: string },
    binding: { domain: string; allowedHosts: string[]; since: Date; timeoutMs: number; strictCandidateRules?: boolean; loginCodeRules?: boolean },
  ) {
    const result = await pollImapForSprint500Verification({
      account: { email: account.email, provider: account.provider, username: access.authUsername, password: access.password },
      domain: binding.domain,
      allowedHosts: binding.allowedHosts,
      since: binding.since,
      timeoutMs: binding.timeoutMs,
      pollIntervalMs: 5_000,
      purpose: "activation",
      ...(binding.strictCandidateRules ? { strictCandidateRules: true } : {}),
      ...(binding.loginCodeRules ? { loginCodeRules: true } : {}),
    }, access.settings);
    if (!verificationAuthFailure(result)) return { result, auth: null };
    return { result, auth: await confirmImapLogin(access.settings, access.authUsername, access.password) ? "CONFIRMED_LOGIN" as const : "REJECTED" as const };
  }

  /**
   * The site domain and hosts this poll classifies with: the wait's own reservation (D2), never "the mailbox's newest
   * ACTIVE lifecycle", which on a shared mailbox can belong to another site. The lifecycle must be this mailbox's,
   * ACTIVE, neither consumed nor cancelled, for the same domain, and its receipt must allow every host the wait allows.
   * The candidate route attributes mail only to this domain and these hosts (SEC-R0-03); KNOWN ignores the hosts.
   * Expiry is the resource context's decision (a bounded recovery may poll an ACTIVE lifecycle past expiresAt), and the
   * wait is capped at the context's reservationUsableUntil.
   */
  private async reservationHosts(emailAccountId: string, reservation: MailReservationBinding | undefined) {
    if (!reservation) throw new Error("production_imap_domain_binding_invalid");
    const lifecycle = await this.prisma.registrationMailReservationLifecycle.findUnique({ where: { id: reservation.lifecycleId }, include: { receipt: true } });
    const receipt = lifecycle?.receipt;
    const domain = receipt?.domain?.trim().toLowerCase();
    const receiptHosts = Array.isArray(receipt?.allowedHosts) ? receipt.allowedHosts.filter((value): value is string => typeof value === "string").map((host) => host.trim().toLowerCase()) : [];
    const requestedHosts = reservation.allowedHosts.map((host) => host.trim().toLowerCase());
    if (!lifecycle || !receipt || receipt.emailAccountId !== emailAccountId || lifecycle.status !== "ACTIVE" || lifecycle.consumedAt || lifecycle.cancelledAt
      || !domain || domain !== reservation.domain.trim().toLowerCase() || !receiptHosts.includes(domain)
      || !requestedHosts.length || requestedHosts.some((host) => !receiptHosts.includes(host))) {
      throw new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID");
    }
    return { domain, allowedHosts: requestedHosts };
  }

  /**
   * Item 11 (served, ESG-07): an owner-authorized activation reads through exactly its bound lifecycle (ACTIVE, or EXPIRED
   * by the sweep; never consumed or cancelled), loaded by id, never the mailbox's latest reservation. The receipt's one
   * allowed host is the domain, so the poll classifies with that domain and that host only.
   */
  private async activationHosts(account: { id: string; email: string }, binding: ActivationMailReservationBinding) {
    const lifecycle = await this.prisma.registrationMailReservationLifecycle.findUnique({ where: { id: binding.lifecycleId }, include: { receipt: true } });
    if (!activationBindingHolds(lifecycle, account, binding, new Date())) throw new Error("production_imap_activation_binding_invalid");
    const domain = lifecycle?.receipt?.domain?.trim().toLowerCase();
    const allowedHosts = Array.isArray(lifecycle?.receipt?.allowedHosts) ? lifecycle.receipt.allowedHosts.filter((value): value is string => typeof value === "string") : [];
    if (!domain || !allowedHosts.includes(domain)) throw new Error("production_imap_domain_binding_invalid");
    return { domain, allowedHosts: [domain] };
  }
}

function hash(value: string) { return /^[a-f0-9]{64}$/u.test(value); }

/** The activation poll's own check of its bound lifecycle, as strict as the API's (account-activation-authorization.ts):
 * ACTIVE, or EXPIRED by the sweep with its expiry elapsed and recorded at or after it; never consumed or cancelled; the
 * receipt's mailbox, domain, single allowed host and recipient hash those of this mailbox; the receipt hash intact. */
function activationBindingHolds(
  lifecycle: (Prisma.RegistrationMailReservationLifecycleGetPayload<{ include: { receipt: true } }>) | null,
  account: { id: string; email: string },
  binding: ActivationMailReservationBinding,
  now: Date,
) {
  if (!lifecycle?.receipt || lifecycle.id !== binding.lifecycleId || lifecycle.consumedAt || lifecycle.cancelledAt) return false;
  const sweptHistory = lifecycle.status === "EXPIRED" && lifecycle.expiredAt instanceof Date && lifecycle.expiresAt <= now && lifecycle.expiredAt >= lifecycle.expiresAt;
  if (lifecycle.status !== "ACTIVE" && !sweptHistory) return false;
  const receipt = lifecycle.receipt;
  const hosts = Array.isArray(receipt.allowedHosts) ? receipt.allowedHosts : [];
  return receipt.emailAccountId === account.id && receipt.domain === binding.domain && hosts.length === 1 && hosts[0] === binding.domain
    && lifecycle.receiptId === receipt.id && lifecycle.executionOperationHash === receipt.executionOperationHash
    && receipt.recipientHash === activationRecipientHash(account.email) && activationReceiptHashValid(receipt);
}

/** Root2692: the credential-bound login poll's binding, all read server-side by the caller. */
export type LoginEmailConfirmationPollInput = Readonly<{ emailAccountId: string; recipient: string; siteHost: string; since: Date; timeoutMs: number }>;
export type LoginEmailConfirmationPollUnavailable = "MAILBOX_UNAVAILABLE" | "MAIL_AUTH_FAILED" | "MAIL_POLL_FAILED" | "NO_FRESH_CODE" | "AMBIGUOUS_CODE" | "UNSAFE_MESSAGE";
export type LoginEmailConfirmationPollResult =
  | Readonly<{ kind: "CODE"; code: string; receivedAt: Date }>
  | Readonly<{ kind: "UNAVAILABLE"; reason: LoginEmailConfirmationPollUnavailable }>;

/** EmailStatus values a bound, already used account mailbox may still be read in (never failed or disabled). */
const LOGIN_USABLE_MAILBOX_STATUSES: ReadonlySet<string> = new Set(["available", "reserved", "used"]);
const LOGIN_SITE_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const LOGIN_CODE = /^\d{4,12}$/u;
/** The poll loop's answers that mean "the mailbox was read and holds no usable fresh code". */
const LOGIN_NO_FRESH_REASONS: ReadonlySet<string> = new Set([
  "no related verification message",
  "related message has no supported link or code",
  "verification mailbox timeout:no related verification message",
  "verification mailbox timeout:related message has no supported link or code",
]);

function unavailable(reason: LoginEmailConfirmationPollUnavailable): LoginEmailConfirmationPollResult {
  return Object.freeze({ kind: "UNAVAILABLE" as const, reason });
}

/** The finite mapping of one poll answer. A link is never a login code; a message to another recipient, an unsafe
 * artifact or a non-numeric code is UNSAFE_MESSAGE; mail older than the login is no fresh code. */
function loginEmailConfirmationAnswer(result: { kind: string; reason?: string; code?: string; receivedAt?: string }): LoginEmailConfirmationPollResult {
  if (result.kind === "code") {
    if (typeof result.code !== "string" || !LOGIN_CODE.test(result.code)) return unavailable("UNSAFE_MESSAGE");
    const receivedAt = new Date(result.receivedAt ?? "");
    return Object.freeze({ kind: "CODE" as const, code: result.code, receivedAt });
  }
  if (result.kind === "ambiguous") return unavailable("AMBIGUOUS_CODE");
  if (["link", "unsafe_message", "recipient_mismatch"].includes(result.kind)) return unavailable("UNSAFE_MESSAGE");
  if (result.kind === "stale_message") return unavailable("NO_FRESH_CODE");
  if ((result.kind === "none" || result.kind === "unsupported") && LOGIN_NO_FRESH_REASONS.has(result.reason ?? "")) return unavailable("NO_FRESH_CODE");
  return unavailable("MAIL_POLL_FAILED");
}

/** The existing poll-failure reason (verification mailbox timeout:imap_poll_failed), unchanged as a string. */
const CONFIRMED_LOGIN_POLL_FAILURE = "verification mailbox timeout:imap_poll_failed";

/** poll()'s confirmed-login rewrite: exactly its literal answer, and no poll-loop diagnostic attached. The bounded poll
 * loop never answers this pair itself (its own "none" always carries the "verification mailbox timeout" prefix). */
function confirmedLoginRewrite(result: { kind: string; reason?: string }) {
  return result.kind === "none" && result.reason === "no related verification message" && mailWaitDiagnosticOf(result) === undefined;
}

function verificationAuthFailure(result: { kind: string; reason?: string }) {
  return result.kind === "unsupported" && /(?:^|:)imap_auth_failed(?:$|:)/u.test(result.reason ?? "")
    || result.kind === "none" && /(?:^|:)imap_auth_failed(?:$|:)/u.test(result.reason ?? "");
}

async function confirmImapLogin(settings: ImapSettings, username: string, password: string) {
  const client = new ImapFlow({ host: settings.host, port: settings.port, secure: settings.secure, auth: { user: username, pass: password }, logger: false });
  try {
    await withTimeout(client.connect(), 15_000);
    await withTimeout(client.list(), 15_000);
    return true;
  } catch {
    return false;
  } finally {
    await client.logout().catch(() => undefined);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("imap_login_confirmation_timeout")), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
