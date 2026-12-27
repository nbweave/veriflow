import { createHash } from "node:crypto";
import { simpleParser } from "../../../api/node_modules/mailparser";
import type { PrismaClient } from "../../../api/node_modules/@prisma/client";
import { ProductionImapActivationBackend } from "../../../api/src/platform/production-imap-activation-backend";
import type { ImapActivationWaitInput, MailReservationBinding } from "../../../api/src/platform/production-mail-broker";
import {
  classifySprint500VerificationMessages,
  pollImapForSprint500Verification,
  type ActivationPollInput,
  type Sprint500VerificationMessage,
  type Sprint500VerificationResult,
} from "../../../api/src/worker/sprint500-email-activation.service";
import type { SmtpSink } from "./smtp-sink";

/** One entry per mail wait the product made (one backend call): what the product asked for and what the production
 * prefix decided. Never a message body, link or code. */
export type SinkWaitRecord = Readonly<{
  /** Exactly the classification the product selected for this wait (true only when it asked for the candidate route). */
  strictCandidateRules: boolean;
  /** The reservation the product threaded into this wait (D2), or null when it threaded none. */
  reservationLifecycleId: string | null;
  /** The wait's timeoutMs as the product asked for it (before the pass cap). */
  timeoutMs: number;
  /** The domain the production prefix resolved for the classifier, or null when the prefix refused the wait. */
  domain: string | null;
  /** The classification result kind, or "refused:<fixed code>" when the production prefix refused the wait. */
  outcome: string;
}>;

/** One entry per mailbox pass (a wait makes one or more): never a message body, link or code. */
export type SinkPollRecord = Readonly<{ domain: string; recipientMatches: boolean; strict: boolean; messages: number; result: Sprint500VerificationResult["kind"] }>;

/**
 * How the production prefix resolves the classifier's domain:
 * - "d2": the product's own private reservationHosts(account, wait.reservation) (LEAD DECISIONS D2), the only mode
 *   for the journeys on the product under test. It refuses a wait without a reservation; there is no harness default.
 * - "base": base 6bc1b50's rule (the mailbox's newest ACTIVE lifecycle), replicated for the RED baseline only, because
 *   base product code has no reservationHosts and its broker threads no reservation.
 */
export type SinkDomainRule = "d2" | "base";

/** The pass interval of the sink (production: 5 s). */
const SINK_POLL_INTERVAL_MS = 250;
/** Settings handed to the real poll loop. Never connected to: findOnce is injected and reads the sink. */
const SINK_SETTINGS = Object.freeze({ host: "sink.invalid", port: 0, secure: true });

/**
 * The test ImapActivationBackend (design section 12, LEAD DECISIONS D16). It IS the production
 * ProductionImapActivationBackend: waitForVerification / waitForMagicLink / waitForOtp, their result mapping, the
 * production validateRedirect rule and (domain rule "d2") the production reservationHosts are inherited unchanged.
 * Only the private mailbox pass `poll` is replaced, because the production pass reads the mailbox secret and speaks
 * TLS IMAP to a provider, both out of bounds offline.
 *
 * The replacement runs what the production poll() runs, in its order (sink-mail-backend.test.ts pins production
 * poll() line by line, so a change there fails the drift check until this follows):
 * 1. the production prefix, before any mailbox read: the timeoutMs bound (5 000-120 000, safe integer,
 *    production_imap_timeout_invalid), the mailbox binding (a secret reference and the account's own address,
 *    production_imap_mailbox_binding_invalid) and the classifier's domain through the wait's own reservation
 *    (domain rule above; EMAIL_VERIFICATION_RESERVATION_INVALID / production_imap_domain_binding_invalid);
 * 2. the real bounded loop pollImapForSprint500Verification (deadline, early return on link/code/ambiguous/unsafe,
 *    "verification mailbox timeout:<reason>" at the deadline) with the account's own address and the product's own
 *    classification flag (strictCandidateRules only when the wait asks for it), and an injected findOnce instead of
 *    an IMAP session;
 * 3. findOnce reads the raw RFC 822 bytes the fixture delivered to the loopback SMTP sink for this address, parses
 *    each with the real mailparser.simpleParser, builds the same snapshot and de-duplication as findVerificationOnce,
 *    and classifies with the real exported classifySprint500VerificationMessages under the same flag.
 * Declared deviations: the mailbox secret read, IMAP settings, login and the IMAP-authentication-failure confirmation
 * are not run (the sink never reports an authentication failure); the pass interval is 250 ms instead of 5 s, and a
 * wait's loop is capped at `passCapMs`, so a "no mail" journey is bounded in seconds.
 */
export class SinkImapActivationBackend extends ProductionImapActivationBackend {
  readonly waits: SinkWaitRecord[] = [];
  readonly polls: SinkPollRecord[] = [];

  constructor(private readonly db: PrismaClient, private readonly sink: SmtpSink, private readonly options: Readonly<{ passCapMs: number; domainRule: SinkDomainRule }>) {
    super(db as never);
    // The production pass is private; shadow it on this instance only. If a later refactor stops routing the wait
    // methods through `poll`, the inherited pass runs and refuses at the secret store (mocked to throw in the journey),
    // so the seam can never silently fall back to a real mailbox.
    (this as unknown as { poll: (input: ImapActivationWaitInput) => Promise<Sprint500VerificationResult> }).poll = (input) => this.sinkPass(input);
  }

  private async sinkPass(input: ImapActivationWaitInput): Promise<Sprint500VerificationResult> {
    const record = {
      strictCandidateRules: input.strictCandidateRules === true,
      reservationLifecycleId: input.reservation?.lifecycleId ?? null,
      timeoutMs: input.timeoutMs,
      domain: null as string | null,
      outcome: "pending",
    };
    try {
      // 1. The production prefix (production-imap-activation-backend.ts poll()), before any mailbox read.
      if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 5_000 || input.timeoutMs > 120_000) throw new Error("production_imap_timeout_invalid");
      const account = await this.db.emailAccount.findUnique({ where: { id: input.mailbox.id }, select: { id: true, email: true, provider: true, secretRef: true } });
      if (!account?.secretRef || account.email.trim().toLowerCase() !== input.mailbox.recipient.trim().toLowerCase()) throw new Error("production_imap_mailbox_binding_invalid");
      const { domain, allowedHosts } = this.options.domainRule === "base"
        ? { domain: await this.baseNewestActiveLifecycleDomain(account.id), allowedHosts: undefined }
        : await this.productReservationHosts(account.id, input.reservation);
      record.domain = domain;
      // Not run offline (declared): readSecret("emails", ...), resolveImapSettings, resolveImapAuthUsername.
      // 2. The real bounded loop, with the product's own flag; interval and cap are the declared deviations.
      const result = await pollImapForSprint500Verification({
        account: { email: account.email, provider: account.provider, password: "" },
        domain,
        ...(allowedHosts ? { allowedHosts } : {}),
        since: input.since,
        timeoutMs: Math.min(input.timeoutMs, this.options.passCapMs),
        pollIntervalMs: SINK_POLL_INTERVAL_MS,
        purpose: "activation",
        ...(input.strictCandidateRules ? { strictCandidateRules: true } : {}),
      }, SINK_SETTINGS, { findOnce: async (pass) => this.findOnce(pass) });
      record.outcome = result.kind;
      return result;
    } catch (error) {
      record.outcome = `refused:${fixedCode(error)}`;
      throw error;
    } finally {
      this.waits.push(Object.freeze({ ...record }));
    }
  }

  /** The product's own D2 rule: the inherited private reservationHosts (domain and hosts). Never a fallback to another rule. */
  private async productReservationHosts(emailAccountId: string, reservation: MailReservationBinding | undefined): Promise<{ domain: string; allowedHosts: string[] }> {
    const resolve = (this as unknown as { reservationHosts?: (id: string, binding: MailReservationBinding | undefined) => Promise<{ domain: string; allowedHosts: string[] }> }).reservationHosts;
    if (typeof resolve !== "function") throw new Error("TEST_SINK_PRODUCT_RESERVATION_HOSTS_MISSING");
    return resolve.call(this, emailAccountId, reservation);
  }

  /** Base 6bc1b50's rule, replicated for the RED baseline only (base product code has no reservationHosts). */
  private async baseNewestActiveLifecycleDomain(emailAccountId: string): Promise<string> {
    const lifecycle = await this.db.registrationMailReservationLifecycle.findFirst({ where: { status: "ACTIVE", receipt: { emailAccountId } }, include: { receipt: true }, orderBy: { createdAt: "desc" } });
    const domain = lifecycle?.receipt?.domain?.trim().toLowerCase();
    const allowedHosts = Array.isArray(lifecycle?.receipt?.allowedHosts) ? lifecycle.receipt.allowedHosts.filter((value): value is string => typeof value === "string") : [];
    if (!domain || !allowedHosts.includes(domain)) throw new Error("production_imap_domain_binding_invalid");
    return domain;
  }

  /** 3. One mailbox pass over the sink, as findVerificationOnce does it after its IMAP fetch. */
  private async findOnce(input: ActivationPollInput): Promise<Sprint500VerificationResult> {
    const recipient = input.account.email.trim().toLowerCase();
    const raws = this.sink.messages().filter((message) => message.rcptTo.includes(recipient));
    const messages: Sprint500VerificationMessage[] = [];
    for (const raw of raws) {
      const parsed = await simpleParser(raw.raw);
      const body = [parsed.text, parsed.html].filter(Boolean).join("\n");
      messages.push({
        from: parsed.from?.text ?? "",
        to: Array.isArray(parsed.to) ? parsed.to.map((item) => item.text ?? "").filter(Boolean).join(", ") : parsed.to?.text ?? "",
        subject: parsed.subject ?? "",
        date: parsed.date ?? null,
        messageId: parsed.messageId ?? "",
        body,
      });
    }
    const unique = [...new Map(messages.map((message) => [createHash("sha256").update(`${message.messageId}|${message.date?.toISOString() ?? ""}|${message.subject}|${message.body}`).digest("hex"), message])).values()];
    const result = classifySprint500VerificationMessages(unique, {
      expectedRecipient: input.account.email, domain: input.domain, since: input.since,
      ...(input.allowedHosts ? { allowedHosts: input.allowedHosts } : {}),
      ...(input.strictCandidateRules ? { strictCandidateRules: true } : {}),
    });
    this.polls.push(Object.freeze({ domain: input.domain, recipientMatches: raws.length > 0, strict: input.strictCandidateRules === true, messages: unique.length, result: result.kind }));
    return result;
  }
}

/** A refusal as a fixed code: production refusals are fixed strings; anything else is cut to a bounded token. */
function fixedCode(error: unknown) {
  return error instanceof Error ? error.message.replace(/[^A-Za-z0-9_:.-]/gu, "_").slice(0, 80) : "non-error";
}
