import tls from "node:tls";
import { createHash } from "node:crypto";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { extractEmailVerificationCode, normalizeDomain } from "@veriflow/shared";
import { readSecret } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { attachMailWaitDiagnostic, classifiedMailWaitDiagnostic, classifyImapError, imapCredentialRejected, mailWaitDiagnostic, mailWaitStageOf, tagMailWaitStage, type MailWaitDiagnostic, type MailWaitStage } from "./mail-wait-diagnostic";

export interface Sprint500PollEmailActivationDto {
  candidateId?: unknown;
  siteId?: unknown;
  emailAccountId?: unknown;
  domain?: unknown;
  submittedAt?: unknown;
  purpose?: unknown;
  timeoutMs?: unknown;
  pollIntervalMs?: unknown;
}

export interface Sprint500PollEmailActivationResult {
  found: boolean;
  activationUrl?: string;
  activationUrls?: string[];
  activationUrlHost?: string;
  receivedAt?: string | null;
  subject?: string | null;
  mailbox?: string;
  reason?: string;
  attempts?: number;
  mailboxesChecked?: number;
}

export interface EmailSecret extends Record<string, unknown> {
  username?: string;
  imapUsername?: string;
  password?: string;
  imapHost?: string;
  imapPort?: string | number;
  imapSecure?: boolean;
  host?: string;
  port?: string | number;
}

interface EmailAccountRef {
  email: string;
  provider?: string | null;
  username?: string;
  password: string;
}

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
}

export interface ActivationPollInput {
  account: EmailAccountRef;
  domain: string;
  since: Date;
  purpose?: "activation" | "password_reset";
  timeoutMs: number;
  pollIntervalMs: number;
  /** vNext candidate route only (see classifySprint500VerificationMessages); absent or false keeps today's rules. */
  strictCandidateRules?: boolean;
  /** Root2912: the login e-mail-code confirmation poll only. The legacy classification then reads codes the SEC-R0-02
   * way (labelled codes only, from prose without links, addresses, host names, non-content blocks or copyright years)
   * and counts a link only when it is a same-site, verification- and token-evidenced link (D5, the candidate route's
   * candidateRouteVerificationUrls). Message selection, freshness, recipient and the ambiguity rules are unchanged.
   * Absent or false keeps today's rules byte for byte. */
  loginCodeRules?: boolean;
  /** The wait's reservation hosts (D2). The candidate route attributes mail by them and by `domain` (SEC-R0-03); the
   * legacy classification ignores them. */
  allowedHosts?: readonly string[];
}

interface ParsedMailSnapshot {
  from: string;
  to: string;
  subject: string;
  date: Date | null;
  messageId: string;
  body: string;
}

export type Sprint500VerificationMessage = ParsedMailSnapshot;
export type Sprint500VerificationResult =
  | { kind: "link"; url: string; receivedAt: string; messageIdHash: string }
  | { kind: "code"; code: string; receivedAt: string; messageIdHash: string }
  | { kind: "none" | "stale_message" | "recipient_mismatch" | "unsafe_message" | "ambiguous" | "unsupported"; reason: string };

interface ExtractActivationUrlInput {
  body: string;
  domain: string;
  subject?: string;
  from?: string;
}

type Sprint500MailboxLinkPurpose = "activation" | "password_reset";

const DEFAULT_ACTIVATION_TIMEOUT_MS = 90_000;
const DEFAULT_ACTIVATION_POLL_INTERVAL_MS = 5_000;
const MIN_ACTIVATION_TIMEOUT_MS = 5_000;
const MAX_ACTIVATION_TIMEOUT_MS = 120_000;
const MIN_ACTIVATION_POLL_INTERVAL_MS = 1_000;
const MAX_ACTIVATION_POLL_INTERVAL_MS = 15_000;
const FRESHNESS_GRACE_MS = 30_000;
const MAX_FETCHED_MESSAGES = 50;
const FETCH_BATCH_SIZE = 5;
const MAX_CANDIDATE_MAILBOXES = 16;
const TERMINAL_FAILURE_CONFIRMATIONS = 2;
/** A typed-verification pass is not started with less than this left: its commands would be cut by the poll's own
 * deadline instead of answering, and the cut command would be read as a mailbox failure. */
const MIN_VERIFICATION_PASS_MS = 5_000;
const IMAP_COMMAND_CAP_MS = 30_000;
/** A verification command stopped by the poll's own deadline, not by its own cap: the wait ended, nothing failed. */
export const IMAP_POLL_DEADLINE_REACHED = "imap_poll_deadline_reached";
const REDIRECT_PARAMS = ["url", "u", "target", "redirect", "redirect_url", "return", "return_url", "next", "to", "link", "r"];

export interface Sprint500ActivationPollDependencies {
  findOnce?: (
    input: ActivationPollInput,
    settings: ImapSettings,
    deadlineAt: number
  ) => Promise<Sprint500PollEmailActivationResult>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Sprint500VerificationPollDependencies {
  findOnce?: (input: ActivationPollInput, settings: ImapSettings, deadlineAt: number) => Promise<Sprint500VerificationResult>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

@Injectable()
export class Sprint500EmailActivationService {
  constructor(private readonly prisma: PrismaService) {}

  async pollActivationLink(input: Sprint500PollEmailActivationDto): Promise<Sprint500PollEmailActivationResult> {
    const candidateId = stringValue(input.candidateId);
    const emailAccountId = stringValue(input.emailAccountId);
    if (!candidateId) throw new BadRequestException("candidateId is required");
    if (!emailAccountId) throw new BadRequestException("emailAccountId is required");

    const submittedAt = dateValue(input.submittedAt);
    if (!submittedAt) throw new BadRequestException("submittedAt must be an ISO date");
    const timeoutMs = boundedInt(input.timeoutMs, DEFAULT_ACTIVATION_TIMEOUT_MS, MIN_ACTIVATION_TIMEOUT_MS, MAX_ACTIVATION_TIMEOUT_MS);
    const purpose = mailboxLinkPurpose(input.purpose);
    const pollIntervalMs = boundedInt(
      input.pollIntervalMs,
      DEFAULT_ACTIVATION_POLL_INTERVAL_MS,
      MIN_ACTIVATION_POLL_INTERVAL_MS,
      MAX_ACTIVATION_POLL_INTERVAL_MS
    );

    const [candidate, emailAccount] = await Promise.all([
      this.prisma.siteIntakeCandidate.findUnique({
        where: { id: candidateId },
        select: { id: true, siteId: true, domain: true, url: true }
      }),
      this.prisma.emailAccount.findUnique({
        where: { id: emailAccountId },
        select: { id: true, email: true, provider: true, secretRef: true }
      })
    ]);
    if (!candidate) throw new NotFoundException("Sprint500 candidate not found");
    if (!emailAccount) throw new NotFoundException("Email account not found");
    if (stringValue(input.siteId) && candidate.siteId !== stringValue(input.siteId)) {
      throw new BadRequestException("siteId does not match candidate");
    }

    const domain = normalizeSprint500Domain(stringValue(input.domain) ?? candidate.domain ?? candidate.url);
    const candidateDomain = normalizeSprint500Domain(candidate.domain || candidate.url);
    if (candidateDomain && domain && candidateDomain !== domain) {
      throw new BadRequestException("domain does not match candidate");
    }
    if (!domain) throw new BadRequestException("domain is required");
    if (!emailAccount.secretRef) throw new BadRequestException("email account has no secretRef");

    const secret = await readSecret<EmailSecret>("emails", emailAccount.secretRef);
    if (!secret?.password) throw new BadRequestException("email account secret has no password");
    const result = await pollImapForSprint500ActivationLink({
      account: {
        email: emailAccount.email,
        provider: emailAccount.provider,
        username: resolveImapAuthUsername(emailAccount.email, secret),
        password: secret.password
      },
      domain,
      since: new Date(submittedAt.getTime() - FRESHNESS_GRACE_MS),
      purpose,
      timeoutMs,
      pollIntervalMs
    }, resolveImapSettings(emailAccount.email, emailAccount.provider, secret));

    return result;
  }
}

export async function pollImapForSprint500ActivationLink(
  input: ActivationPollInput,
  settings: ImapSettings,
  dependencies: Sprint500ActivationPollDependencies = {}
): Promise<Sprint500PollEmailActivationResult> {
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const findOnce = dependencies.findOnce ?? findActivationLinkOnce;
  const deadline = now() + input.timeoutMs;
  const missingReason = input.purpose === "password_reset"
    ? "password_reset_link_not_found"
    : "activation_link_not_found";
  let lastReason = missingReason;
  let attempts = 0;
  let mailboxesChecked = 0;
  let terminalReason: string | null = null;
  let consecutiveTerminalFailures = 0;
  while (now() < deadline) {
    attempts += 1;
    const found = await findOnce(input, settings, deadline).catch((error) => ({
      found: false as const,
      reason: activationPollFailureReason(error),
      mailboxesChecked: 0
    }));
    mailboxesChecked += found.mailboxesChecked ?? 0;
    if (found.found) return { ...found, attempts, mailboxesChecked };
    if (found.reason) lastReason = found.reason;
    if (found.reason === "imap_auth_failed" || found.reason === "imap_tls_failed") {
      if (terminalReason === found.reason) consecutiveTerminalFailures += 1;
      else {
        terminalReason = found.reason;
        consecutiveTerminalFailures = 1;
      }
      if (consecutiveTerminalFailures >= TERMINAL_FAILURE_CONFIRMATIONS) {
        return {
          found: false,
          reason: `activation_poll_terminal:${found.reason}`,
          attempts,
          mailboxesChecked
        };
      }
    } else {
      terminalReason = null;
      consecutiveTerminalFailures = 0;
    }
    await wait(Math.min(input.pollIntervalMs, Math.max(0, deadline - now())));
  }
  return {
    found: false,
    reason: lastReason === missingReason
      ? input.purpose === "password_reset" ? "password_reset_link_timeout" : "activation_link_timeout"
      : `activation_poll_timeout:${lastReason}`,
    attempts,
    mailboxesChecked
  };
}

/** Agent-facing typed polling over the existing Sprint500 TLS IMAP backend. */
export async function pollImapForSprint500Verification(input: ActivationPollInput, settings: ImapSettings, dependencies: Sprint500VerificationPollDependencies = {}): Promise<Sprint500VerificationResult> {
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.sleep ?? sleep;
  const findOnce = dependencies.findOnce ?? findVerificationOnce;
  const deadline = now() + input.timeoutMs;
  let last: Sprint500VerificationResult = { kind: "none", reason: "no related verification message" };
  let terminalReason: string | null = null;
  let consecutiveTerminalFailures = 0;
  // W3: the finite diagnostic of the pass `last` came from, and what the passes so far demonstrated (cumulative). It
  // travels in a side table next to the unchanged result (mailWaitDiagnosticOf), never inside `reason`.
  const evidence = { attempted: false, authenticated: false, mailboxRead: false };
  let diagnostic: MailWaitDiagnostic = mailWaitDiagnostic("NONE", "UNKNOWN", "UNKNOWN");
  const failed = (error: unknown) => {
    const where = classifyImapError(error, mailWaitStageOf(error) ?? "UNKNOWN");
    // A failure after LOGIN (session setup or a mailbox command) shows the connection was authenticated.
    if (!["CONNECT", "AUTH", "UNKNOWN"].includes(where.stage)) evidence.authenticated = true;
    return mailWaitDiagnostic("FAILED", where.stage, where.reason, evidence);
  };
  const carry = <T extends Sprint500VerificationResult>(result: T) => attachMailWaitDiagnostic(result, mailWaitDiagnostic(diagnostic.resultKind, diagnostic.stage, diagnostic.reason, evidence));
  // The first pass always runs; a later one only with its minimum budget left.
  for (let pass = 0; pass === 0 ? now() < deadline : deadline - now() >= MIN_VERIFICATION_PASS_MS; pass += 1) {
    let cut: string | null = null;
    let cutError: unknown = null;
    let passError: unknown = null;
    evidence.attempted = true;
    const result = await findOnce(input, settings, deadline).catch((error): Sprint500VerificationResult | null => {
      if (imapPollDeadlineReached(error)) { cut = (error as Error).message; cutError = error; return null; }
      passError = error;
      return { kind: "unsupported" as const, reason: activationPollFailureReason(error) };
    });
    // The poll's own deadline cut this pass. After a pass that finished, the wait ended with what that pass saw.
    // With none finished, the mailbox was never read: that is its own reason, not "no message", and it is not retried.
    if (!result) {
      if (pass === 0) { last = { kind: "unsupported", reason: cut ?? IMAP_POLL_DEADLINE_REACHED }; diagnostic = failed(cutError); }
      break;
    }
    last = result;
    if (passError !== null) diagnostic = failed(passError);
    else {
      // A pass that returned classified what it read: its connect() resolved and at least one mailbox finished.
      evidence.authenticated = true;
      evidence.mailboxRead = true;
      diagnostic = classifiedMailWaitDiagnostic(result, evidence);
    }
    if (last.kind === "link" || last.kind === "code" || last.kind === "ambiguous" || last.kind === "unsafe_message") return carry(last);
    if (last.kind === "unsupported" && ["imap_auth_failed", "imap_tls_failed"].includes(last.reason)) {
      if (terminalReason === last.reason) consecutiveTerminalFailures += 1;
      else {
        terminalReason = last.reason;
        consecutiveTerminalFailures = 1;
      }
      if (consecutiveTerminalFailures >= TERMINAL_FAILURE_CONFIRMATIONS) return carry(last);
    } else {
      terminalReason = null;
      consecutiveTerminalFailures = 0;
    }
    await wait(Math.min(input.pollIntervalMs, Math.max(0, deadline - now())));
  }
  return carry(last.kind === "none" || last.kind === "unsupported" ? { kind: "none", reason: `verification mailbox timeout${last.reason ? `:${last.reason}` : ""}` } : last);
}

function activationPollFailureReason(error: unknown) {
  // F1: ImapFlow reports a rejected LOGIN/AUTHENTICATE as Error("Command failed") with authenticationFailed set. A
  // credential verdict (NO [AUTHENTICATIONFAILED|AUTHORIZATIONFAILED|EXPIRED], or a plain NO) decides before any
  // message pattern, so the designed terminal-auth path is reachable. A temporary refusal (NO [UNAVAILABLE], [LIMIT],
  // ...) or a connection lost during LOGIN carries the same flag but is not one: it falls through, as before F1.
  if (imapCredentialRejected(error)) return "imap_auth_failed";
  const message = error instanceof Error ? error.message : String(error);
  const commandFailure = message.match(/imap_command_failed:([A-Z_]+)/i)?.[1]?.toUpperCase();
  const commandTimeout = message.match(/imap_command_timeout:([A-Z_]+)/i)?.[1]?.toUpperCase();
  if (
    /authenticationfailed|invalid credentials?|invalid (?:user|password)|login rejected|auth(?:entication)? failed/i.test(message) ||
    /imap_command_failed:LOGIN/i.test(message) ||
    /imap_command_timeout:LOGIN/i.test(message)
  ) return "imap_auth_failed";
  if (/certificate (?:has expired|is not yet valid|verify failed)|self[- ]signed|unable to verify|hostname.*certificate|tls_certificate/i.test(message)) {
    return "imap_tls_failed";
  }
  if (commandFailure) return `imap_command_failed:${safeImapCommandName(commandFailure)}`;
  if (commandTimeout) return `imap_command_timeout:${safeImapCommandName(commandTimeout)}`;
  if (/timeout|timed out/i.test(message)) return "imap_network_timeout";
  if (/connect|socket|network|econn|dns|enotfound|eof|tls|ssl|imap_not_connected/i.test(message)) return "imap_network_failed";
  return "imap_poll_failed";
}

function safeImapCommandName(command: string) {
  return command.replace(/[^A-Z_]/g, "").slice(0, 32) || "UNKNOWN";
}

async function findActivationLinkOnce(
  input: ActivationPollInput,
  settings: ImapSettings,
  deadlineAt: number
): Promise<Sprint500PollEmailActivationResult> {
  const client = new MinimalTlsImapClient({
    settings,
    username: input.account.username ?? input.account.email,
    password: input.account.password,
    deadlineAt
  });
  await client.connect();
  try {
    const mailboxes = await client.candidateMailboxes();
    let mailboxesChecked = 0;
    let mailboxesCompleted = 0;
    let lastMailboxError: unknown = null;
    for (const mailbox of mailboxes) {
      try {
        await client.selectMailbox(mailbox);
        mailboxesChecked += 1;
        const uids = (await client.searchSince(input.since)).slice(-MAX_FETCHED_MESSAGES).reverse();
        if (!uids.length) {
          mailboxesCompleted += 1;
          continue;
        }
        const rawMessages = await fetchMessageSourcesResilient(client, uids);
        for (const rawMessage of rawMessages) {
          const parsed = parseRawEmail(rawMessage);
          if (parsed.date && parsed.date.getTime() < input.since.getTime()) continue;
          const activationUrls = extractSprint500MailboxActionUrls({
            body: parsed.body,
            subject: parsed.subject,
            from: parsed.from,
            domain: input.domain,
            purpose: input.purpose ?? "activation"
          });
          const activationUrl = activationUrls[0];
          if (!activationUrl) continue;
          return {
            found: true,
            activationUrl,
            activationUrls,
            activationUrlHost: new URL(activationUrl).hostname,
            receivedAt: parsed.date?.toISOString() ?? null,
            subject: parsed.subject || null,
            mailbox,
            mailboxesChecked
          };
        }
        mailboxesCompleted += 1;
      } catch (error) {
        lastMailboxError = error;
      }
    }
    if (mailboxesCompleted === 0 && lastMailboxError) throw lastMailboxError;
    return {
      found: false,
      reason: input.purpose === "password_reset"
        ? "password_reset_link_not_found"
        : "activation_link_not_found",
      mailboxesChecked
    };
  } finally {
    await client.logout().catch(() => undefined);
  }
}

async function findVerificationOnce(input: ActivationPollInput, settings: ImapSettings, deadlineAt: number): Promise<Sprint500VerificationResult> {
  const client = new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    auth: { user: input.account.username ?? input.account.email, pass: input.account.password },
    logger: false,
  });
  attachImapFlowErrorHandler(client);
  // W3: the stage a connect() failure happened in, from ImapFlow's own state (not greeted yet: CONNECT; greeted, not
  // logged in: AUTH; logged in: SESSION). The error itself and its message are unchanged.
  await withImapCommandDeadline(client.connect(), deadlineAt, "LOGIN").catch((error: unknown) => { throw tagMailWaitStage(error, imapFlowConnectStage(client)); });
  try {
    const messages: Sprint500VerificationMessage[] = [];
    let mailboxesCompleted = 0;
    const mailboxErrors: unknown[] = [];
    for (const mailbox of await imapFlowCandidateMailboxes(client)) {
      let stage: MailWaitStage = "SELECT";
      try {
        const lock = await withImapCommandDeadline(client.getMailboxLock(mailbox), deadlineAt, "SELECT");
        try {
          stage = "SEARCH";
          const uids = await withImapCommandDeadline(client.search({ since: input.since }), deadlineAt, "UID_SEARCH");
          // F2: ImapFlow answers a SEARCH the server refused (NO/BAD) with `false`: a mailbox command failure, not a
          // mailbox that holds nothing, so it is never counted as a completed read.
          if (!uids) throw new Error("imap_command_failed:UID_SEARCH");
          const latest = [...uids].sort((left, right) => Number(right) - Number(left)).slice(0, MAX_FETCHED_MESSAGES);
          for (const uid of latest) {
            stage = "FETCH";
            const message = await withImapCommandDeadline(client.fetchOne(uid, { envelope: true, source: true }), deadlineAt, "UID_FETCH");
            if (!message || !message.source) continue;
            stage = "PARSE";
            const parsed = await simpleParser(message.source);
            const body = [parsed.text, parsed.html].filter(Boolean).join("\n");
            messages.push({
              from: parsed.from?.text ?? "",
              to: parsedAddressText(parsed.to),
              subject: parsed.subject ?? message.envelope?.subject ?? "",
              date: parsed.date ?? message.envelope?.date ?? null,
              messageId: parsed.messageId ?? "",
              body,
            });
          }
          mailboxesCompleted += 1;
        } finally {
          lock.release();
        }
      } catch (error) {
        mailboxErrors.push(tagMailWaitStage(error, stage));
      }
    }
    if (mailboxesCompleted === 0) { const failure = mailboxPassError(mailboxErrors); if (failure) throw failure; }
    const unique = [...new Map(messages.map((message) => [createHash("sha256").update(`${message.messageId}|${message.date?.toISOString() ?? ""}|${message.subject}|${message.body}`).digest("hex"), message])).values()];
    return classifySprint500VerificationMessages(unique, { expectedRecipient: input.account.email, domain: input.domain, since: input.since, ...(input.allowedHosts ? { allowedHosts: input.allowedHosts } : {}), ...(input.strictCandidateRules ? { strictCandidateRules: true } : {}), ...(input.loginCodeRules ? { loginCodeRules: true } : {}) });
  } finally {
    await client.logout().catch(() => undefined);
  }
}



function parsedAddressText(input: { text?: string } | Array<{ text?: string }> | undefined) {
  if (Array.isArray(input)) return input.map((item) => item.text ?? "").filter(Boolean).join(", ");
  return input?.text ?? "";
}

function imapFlowConnectStage(client: ImapFlow): MailWaitStage {
  const state = client as unknown as { authenticated?: unknown; greeting?: unknown };
  return state.authenticated ? "SESSION" : state.greeting !== undefined ? "AUTH" : "CONNECT";
}

function attachImapFlowErrorHandler(client: { on(event: "error", listener: (error: unknown) => void): unknown }) {
  client.on("error", () => undefined);
}

async function imapFlowCandidateMailboxes(client: ImapFlow): Promise<string[]> {
  const names = new Map<string, number>([["INBOX", 1_000]]);
  const mailboxes = await client.list().catch(() => []) as Array<{ path?: string; specialUse?: string; flags?: Set<string> | string[] }>;
  for (const mailbox of mailboxes) {
    if (!mailbox.path) continue;
    const flags = Array.isArray(mailbox.flags) ? mailbox.flags.join(" ") : [...(mailbox.flags ?? [])].join(" ");
    const haystack = `${mailbox.path} ${mailbox.specialUse ?? ""} ${flags}`.toLowerCase();
    if (/sent|draft|trash|deleted|outbox|исходящ|отправлен|корзин|черновик/.test(haystack)) continue;
    const score = mailbox.path.toUpperCase() === "INBOX"
      ? 1_000
      : /junk|spam|bulk|спам|нежелатель/.test(haystack)
        ? 900
        : /all mail|archive|архив|вся почта|other|прочее|notifications|уведомлен/.test(haystack)
          ? 700
          : 300;
    names.set(mailbox.path, Math.max(score, names.get(mailbox.path) ?? 0));
  }
  return [...names.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).slice(0, MAX_CANDIDATE_MAILBOXES).map(([mailbox]) => mailbox);
}

/** Bounds one verification IMAP command by the poll's deadline and by the per-command cap, and says which one
 * stopped it: the cap is a command timeout, the deadline is the wait ending. */
export async function withImapCommandDeadline<T>(promise: Promise<T>, deadlineAt: number, command: string): Promise<T> {
  const remaining = Math.max(1, deadlineAt - Date.now());
  return remaining < IMAP_COMMAND_CAP_MS
    ? timeoutPromise(promise, remaining, `${IMAP_POLL_DEADLINE_REACHED}:${command}`)
    : timeoutPromise(promise, IMAP_COMMAND_CAP_MS, `imap_command_timeout:${command}`);
}

/** The error a pass reports when no mailbox finished: the first genuine failure, so that a deadline cut on a later
 * mailbox can never hide it; a deadline cut only when nothing else failed. */
export function mailboxPassError(errors: readonly unknown[]): unknown {
  return errors.find((error) => !imapPollDeadlineReached(error)) ?? errors[errors.length - 1] ?? null;
}

function imapPollDeadlineReached(error: unknown) {
  return error instanceof Error && error.message.startsWith(`${IMAP_POLL_DEADLINE_REACHED}:`);
}

async function timeoutPromise<T>(promise: Promise<T>, timeoutMs: number, detail: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(detail)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface ImapMessageSourceClient {
  fetchMessageSources(uids: number[]): Promise<string[]>;
  isUsable(): boolean;
}

export async function fetchMessageSourcesResilient(client: ImapMessageSourceClient, uids: number[]) {
  const messages: string[] = [];
  let lastError: unknown = null;
  for (let index = 0; index < uids.length; index += FETCH_BATCH_SIZE) {
    const batch = uids.slice(index, index + FETCH_BATCH_SIZE);
    try {
      messages.push(...await client.fetchMessageSources(batch));
      continue;
    } catch (error) {
      lastError = error;
    }
    if (!client.isUsable()) throw lastError;
    for (const uid of batch) {
      try {
        messages.push(...await client.fetchMessageSources([uid]));
      } catch (error) {
        lastError = error;
        if (!client.isUsable()) throw lastError;
      }
    }
  }
  if (!messages.length && lastError) throw lastError;
  return messages;
}

export function extractSprint500ActivationUrl(input: ExtractActivationUrlInput): string | null {
  return extractSprint500ActivationUrls(input)[0] ?? null;
}

export function extractSprint500ActivationUrls(input: ExtractActivationUrlInput): string[] {
  return extractSprint500MailboxActionUrls({ ...input, purpose: "activation" });
}

export function extractSprint500PasswordResetUrl(input: ExtractActivationUrlInput): string | null {
  return extractSprint500PasswordResetUrls(input)[0] ?? null;
}

export function extractSprint500PasswordResetUrls(input: ExtractActivationUrlInput): string[] {
  return extractSprint500MailboxActionUrls({ ...input, purpose: "password_reset" });
}

/** Classifies only metadata and action material needed by the secret-owning
 * mailbox runtime. Message bodies never cross this boundary.
 *
 * `strictCandidateRules` (the vNext candidate route; default off, which keeps today's rules byte for byte) applies
 * classifyCandidateRouteVerificationMessages instead. */
export function classifySprint500VerificationMessages(messages: Sprint500VerificationMessage[], input: { expectedRecipient: string; domain: string; since: Date; strictCandidateRules?: boolean; allowedHosts?: readonly string[]; loginCodeRules?: boolean }): Sprint500VerificationResult {
  if (input.strictCandidateRules) return classifyCandidateRouteVerificationMessages(messages, input);
  const recipient = input.expectedRecipient.trim().toLowerCase();
  const loginSiteHosts = input.loginCodeRules
    ? new Set([normalizeSprint500Domain(input.domain), ...(input.allowedHosts ?? []).map(normalizeHost)].filter((host): host is string => Boolean(host)))
    : null;
  let sawStale = false; let sawMismatch = false; let sawUnsafe = false; let sawRelated = false;
  const candidates: Array<Extract<Sprint500VerificationResult, { kind: "link" | "code" }> & { timestamp: number }> = [];
  for (const message of messages) {
    const relatedText = `${message.subject}\n${message.body}`;
    if (!isVerificationRelatedText(relatedText, input.domain)) continue;
    sawRelated = true;
    if (!message.date || message.date.getTime() < input.since.getTime()) { sawStale = true; continue; }
    if (!exactRecipient(message.to, recipient)) { sawMismatch = true; continue; }
    // Root2912: the login code poll counts only token-evidenced same-site verification links (D5), so a home, help or
    // logo link is no second artifact, and reads only labelled codes (SEC-R0-02), so a footer year or a link's or an
    // address's digits are no second code. A verification link plus a code, or two distinct codes, stay ambiguous.
    const urls = loginSiteHosts
      ? candidateRouteVerificationUrls(decodeHtmlEntities([message.subject, message.from, message.body].filter(Boolean).join("\n")), loginSiteHosts)
      : extractSprint500ActivationUrls({ body: message.body, subject: message.subject, from: message.from, domain: input.domain });
    const code = input.loginCodeRules
      ? extractCandidateRouteCode(withoutLinksAndAddresses(decodeHtmlEntities(withoutNonContentBlocks(relatedText))))
      : extractEmailVerificationCode(relatedText);
    if (urls.length > 1 || code.kind === "ambiguous" || urls.length === 1 && code.kind === "code") return { kind: "ambiguous", reason: "multiple verification artifacts in one message" };
    const metadata = { receivedAt: message.date.toISOString(), messageIdHash: createHash("sha256").update(message.messageId || `${message.date.toISOString()}|${message.subject}`).digest("hex"), timestamp: message.date.getTime() };
    if (urls[0]) candidates.push({ kind: "link", url: urls[0], ...metadata });
    else if (code.kind === "code") candidates.push({ kind: "code", code: code.value, ...metadata });
    else if (extractUrls(relatedText).some((raw) => looksLikeVerificationUrl(raw))) sawUnsafe = true;
  }
  const unique = candidates.filter((candidate, index, all) => all.findIndex((other) => candidate.kind === other.kind && (candidate.kind === "link" ? other.kind === "link" && other.url === candidate.url : other.kind === "code" && other.code === candidate.code)) === index).sort((left, right) => right.timestamp - left.timestamp);
  if (unique.length) {
    if (unique[1] && unique[1].timestamp === unique[0]!.timestamp) return { kind: "ambiguous", reason: "equally fresh verification messages conflict" };
    const { timestamp: _timestamp, ...selected } = unique[0]!;
    return selected;
  }
  if (sawUnsafe) return { kind: "unsafe_message", reason: "verification message contains no safe same-site artifact" };
  if (sawMismatch) return { kind: "recipient_mismatch", reason: "verification message recipient does not match current credential" };
  if (sawStale) return { kind: "stale_message", reason: "verification message predates current submit" };
  return { kind: sawRelated ? "unsupported" : "none", reason: sawRelated ? "related message has no supported link or code" : "no related verification message" };
}

/**
 * Candidate-route classification (LEAD DECISIONS D3, D4, D5 and the single-candidate rule). Only mail attributable to
 * this reservation can decide anything:
 * - D3: a message counts only when it is addressed to the exact recipient AND is attributable to the site: the domain
 *   of its From address or the host of a body link equals the reserved domain or an allowed host (SEC-R0-03,
 *   attributableToSite; a subdomain is another site). Anything else (a provider security notice, another site's mail,
 *   a subdomain site's mail, an alias or catch-all copy) is mailbox
 *   noise: it is ignored, so it yields "no related verification message" and the bounded wait and the missing-mail
 *   probe stay in play. A precise refusal (unsafe_message, stale_message) is kept only for attributable mail.
 * - D4: a redirect parameter is unwrapped only from an off-site PURE redirector (SEC-R0-01 a); a same-site URL is never
 *   replaced by its continuation (next=, redirect=, return_url=, ...), and neither is an off-site URL that carries
 *   verification evidence of its own (it stays an off-site verification link: unsafe when attributable). "Same site"
 *   and "off site" use the exact hosts attribution uses (SEC-W4-01, isSiteHost): a subdomain the receipt does not allow
 *   is off site, so another subdomain site's verify link is never this reservation's candidate.
 * - D5: only verification-evidenced links are candidates (an activation-like route or a token parameter, still scored
 *   positive, never a password-reset route) that also carry token evidence (SEC-R0-01 b and LEAD DECISIONS section 12,
 *   hasTokenEvidence: an opaque, secret-like run under a verification-scoped name or as a path segment); a sign-in
 *   or password-reset mail without verification wording yields no candidate; codes are read from the text with links,
 *   addresses, host names and <head>/<style>/<script>/<title> blocks removed, only where the text labels a code, and
 *   never from a year beside a copyright mark (SEC-R0-02, extractCandidateRouteCode).
 * - More than one distinct candidate, at any dates, is ambiguous (no newest-wins).
 * - SEC-W4-03: this site's own fresh mail to the exact recipient, worded as a verification (VERIFICATION_WORDING, links
 *   removed), that yields neither a candidate nor an unsafe link is "related message has no supported link or code"
 *   (unsupported), as on the legacy route, never "no related verification message": the mail arrived, so the status
 *   must not claim it is missing (that diagnostic starts the A2 missing-mail login probe). Nothing is issued; the poll
 *   ends it as a TIMEOUT with that reason. Precedence: candidates, unsafe, this, stale, none.
 * - FBPA-R1-02 (LEAD DECISIONS section 12): a statement that the address already is verified, confirmed or activated,
 *   with no request to act (isVerificationDoneStatementWithoutRequest), is no verification request: like a sign-in mail
 *   it is skipped, so it stays "no related verification message" and the A2 behaviour is unchanged. SEC-W4-R2-03
 *   (section 13): only when the mail yields no token-evidenced candidate; such a link is itself the request to act
 *   ("Your account is activated after confirming your e-mail: <token link>" is issued). Issuing it is an extraction
 *   hint, never proof: the worker's landing proof decides whether a confirmation happened.
 * - SEC-W4-R1-02: "related, no supported link or code" is the truthful status of each wait that sees only such a mail;
 *   a later wait still issues the usable mail that follows it. Whether a later wait happens is the reducer's decision.
 * Limits: a sign-in mail worded and routed as a confirmation cannot be told apart (the worker's transition proof is
 * the backstop); a sender whose Date header runs behind the freshness bound is read as stale and not issued; a mail of
 * this site without verification wording (a welcome note) whose only link is unusable stays "no related verification
 * message".
 */
function classifyCandidateRouteVerificationMessages(messages: Sprint500VerificationMessage[], input: { expectedRecipient: string; domain: string; since: Date; allowedHosts?: readonly string[] }): Sprint500VerificationResult {
  const recipient = input.expectedRecipient.trim().toLowerCase();
  const domain = normalizeSprint500Domain(input.domain);
  const noMessage = { kind: "none" as const, reason: "no related verification message" };
  if (!domain) return noMessage;
  const siteHosts = new Set([domain, ...(input.allowedHosts ?? []).map(normalizeHost)].filter(Boolean));
  let sawStale = false; let sawUnsafe = false; let sawUnusable = false;
  const candidates: Array<Extract<Sprint500VerificationResult, { kind: "link" | "code" }> & { timestamp: number }> = [];
  for (const message of messages) {
    const relatedText = `${message.subject}\n${message.body}`;
    if (!isVerificationRelatedText(relatedText, domain)) continue;
    if (!exactRecipient(message.to, recipient) || !attributableToSite(message, siteHosts)) continue;
    if (!message.date || message.date.getTime() < input.since.getTime()) { sawStale = true; continue; }
    const prose = withoutLinksAndAddresses(decodeHtmlEntities(withoutNonContentBlocks(relatedText)));
    if (isAccountAccessMailWithoutVerification(prose)) continue;
    const text = decodeHtmlEntities([message.subject, message.from, message.body].filter(Boolean).join("\n"));
    const urls = candidateRouteVerificationUrls(text, siteHosts);
    // SEC-W4-R2-03 (LEAD DECISIONS section 13): a token-evidenced verification link is itself the request to act, so
    // the done-statement skip applies only to a mail that yields no such candidate.
    if (urls.length === 0 && isVerificationDoneStatementWithoutRequest(prose)) continue;
    const code = extractCandidateRouteCode(prose);
    if (urls.length > 1 || code.kind === "ambiguous" || urls.length === 1 && code.kind === "code") return { kind: "ambiguous", reason: "multiple verification artifacts in one message" };
    const metadata = { receivedAt: message.date.toISOString(), messageIdHash: createHash("sha256").update(message.messageId || `${message.date.toISOString()}|${message.subject}`).digest("hex"), timestamp: message.date.getTime() };
    if (urls[0]) candidates.push({ kind: "link", url: urls[0], ...metadata });
    else if (code.kind === "code") candidates.push({ kind: "code", code: code.value, ...metadata });
    else if (extractUrls(text).some((raw) => isOffSiteVerificationUrl(raw, siteHosts))) sawUnsafe = true;
    else if (VERIFICATION_WORDING.test(prose)) sawUnusable = true;
  }
  const unique = candidates.filter((candidate, index, all) => all.findIndex((other) => candidate.kind === other.kind && (candidate.kind === "link" ? other.kind === "link" && other.url === candidate.url : other.kind === "code" && other.code === candidate.code)) === index);
  if (unique.length > 1) return { kind: "ambiguous", reason: "more than one verification candidate" };
  if (unique[0]) { const { timestamp: _timestamp, ...selected } = unique[0]; return selected; }
  if (sawUnsafe) return { kind: "unsafe_message", reason: "verification message contains no safe same-site artifact" };
  if (sawUnusable) return { kind: "unsupported", reason: "related message has no supported link or code" };
  if (sawStale) return { kind: "stale_message", reason: "verification message predates current submit" };
  return noMessage;
}

/**
 * SEC-R0-03: a message is this site's only when the domain of its From address, or the host of a link in its body,
 * EQUALS the reserved domain or one of the reservation's allowed hosts (a leading "www." is the domain itself, as
 * normalizeDomain has it everywhere). A subdomain does not count ("forum.site.test" is another registration's site),
 * nor does a display name or a domain named only in the text. Every one of these is sender-controlled: no DKIM, SPF or
 * Authentication-Results header is read, so a forged mail to a known reserved address is attributed (SEC-R0-04, a
 * residual risk listed for owner sign-off).
 */
function attributableToSite(message: Sprint500VerificationMessage, siteHosts: ReadonlySet<string>) {
  if (fromAddressDomains(message.from).some((host) => siteHosts.has(normalizeHost(host)))) return true;
  return extractUrls(decodeHtmlEntities(message.body)).some((raw) => {
    const url = safeUrl(raw);
    return Boolean(url && isSiteHost(url, siteHosts));
  });
}

/** SEC-R0-03 and SEC-W4-01: a URL is this site's when its host EQUALS the reserved domain or one of the reservation's
 * allowed hosts (a leading "www." is the domain itself). Attribution, candidacy, unwrapping and the off-site check all
 * use this one rule; a subdomain the receipt does not allow is another site. */
function isSiteHost(url: URL, siteHosts: ReadonlySet<string>) {
  return siteHosts.has(normalizeHost(url.hostname));
}

/** The domains of the From header's addresses: the bracketed address when there is one (a display name never counts),
 * else each bare address token. */
function fromAddressDomains(from: string) {
  const bracketed = [...from.matchAll(/<([^<>\s@]+@[^<>\s@]+)>/gu)].map((match) => match[1]!);
  const addresses = bracketed.length ? bracketed : from.split(/[\s,;]+/u).filter((token) => /^[^@\s"'<>]+@[^@\s"'<>]+$/u.test(token));
  return addresses.map((address) => address.slice(address.lastIndexOf("@") + 1));
}

function normalizeHost(host: string) {
  return normalizeSprint500Domain(host.trim().toLowerCase().replace(/\.$/u, ""));
}

/** Text a code may be read from: no links, mail addresses or host names, whose digits are never a code (D5).
 * Linear in the text: tags and links are removed with bounded patterns, then each whitespace-separated token that
 * holds an address or is a host name is dropped. */
function withoutLinksAndAddresses(text: string) {
  return text
    .replace(/<[^<>]*>/g, " ")
    .replace(/(?:https?:\/\/|www\.)[^\s"'<>]+/gi, " ")
    .replace(/[<>]/g, " ")
    .split(/(\s+)/u)
    .map((token) => token.includes("@") || isHostNameToken(token) ? " " : token)
    .join("");
}

const NON_CONTENT_BLOCK_OPEN = /<(head|style|script|title)(?![a-z0-9-])/giu;
const NON_CONTENT_BLOCK_CLOSE: Readonly<Record<string, RegExp>> = { head: /<\/head/giu, style: /<\/style/giu, script: /<\/script/giu, title: /<\/title/giu };

/** SEC-R0-02: the text without its <head>, <style>, <script> and <title> blocks, whose colours, sizes and titles are
 * never mail prose. One forward scan: each search starts where the previous one ended, and an unclosed block ends the
 * text (nothing after it is prose either), so the work is linear in the text. */
function withoutNonContentBlocks(text: string) {
  const open = NON_CONTENT_BLOCK_OPEN;
  open.lastIndex = 0;
  let out = "";
  let from = 0;
  for (let match = open.exec(text); match; match = open.exec(text)) {
    out += `${text.slice(from, match.index)} `;
    const close = NON_CONTENT_BLOCK_CLOSE[match[1]!.toLowerCase()]!;
    close.lastIndex = open.lastIndex;
    const closing = close.exec(text);
    const end = closing ? text.indexOf(">", close.lastIndex) : -1;
    if (end < 0) return out;
    from = end + 1;
    open.lastIndex = from;
  }
  return out + text.slice(from);
}

/** A code label: "code", "OTP", "PIN", "passcode", "one-time", "код" and its inflections. */
const CODE_LABEL = String.raw`(?<![\p{L}\p{N}])(?:codes?|otp|pin|passcode|one[-\s]?time|код\p{L}*)(?![\p{L}\p{N}])`;
const LABEL_THEN_CODE = new RegExp(String.raw`${CODE_LABEL}[^0-9]{0,40}(?<![0-9])([0-9]{4,8})(?![0-9])`, "giu");
const CODE_THEN_LABEL = new RegExp(String.raw`(?<![0-9])([0-9]{4,8})(?![0-9])[^0-9]{0,40}${CODE_LABEL}`, "giu");
const COPYRIGHT_YEAR_AFTER_MARK = /(?:©|&copy;|\(c\)|copyright)[^0-9]{0,24}(?<![0-9])[0-9]{4}(?:\s*[-–—]\s*[0-9]{4})?(?![0-9])/giu;
const YEAR_BEFORE_RIGHTS = /(?<![0-9])[0-9]{4}(?:\s*[-–—]\s*[0-9]{4})?(?![0-9])(?=[^0-9]{0,48}(?:all rights reserved|все права защищены))/giu;

/**
 * SEC-R0-02: candidate-route code reading. A 4-8 digit run is a code only when the text labels it as one (CODE_LABEL
 * within 40 non-digit characters before or after it), never because it sits near "confirm" or "verify"; a year beside
 * ©, (c), "copyright" or "all rights reserved" is removed first. The caller passes prose without links, addresses, host
 * names and non-content blocks. Every pattern is bounded, so the work is linear in the text.
 */
function extractCandidateRouteCode(prose: string): { kind: "code"; value: string } | { kind: "none" } | { kind: "ambiguous" } {
  const text = prose.replace(COPYRIGHT_YEAR_AFTER_MARK, " ").replace(YEAR_BEFORE_RIGHTS, " ");
  const matches = new Set<string>();
  for (const pattern of [LABEL_THEN_CODE, CODE_THEN_LABEL]) for (const match of text.matchAll(pattern)) if (match[1]) matches.add(match[1]);
  if (matches.size === 0) return { kind: "none" };
  if (matches.size > 1) return { kind: "ambiguous" };
  return { kind: "code", value: [...matches][0]! };
}

function isHostNameToken(token: string) {
  let start = 0; let end = token.length;
  while (start < end && !isAsciiAlphanumeric(token.charCodeAt(start))) start += 1;
  while (end > start && !isAsciiAlphanumeric(token.charCodeAt(end - 1))) end -= 1;
  return end - start <= 253 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/iu.test(token.slice(start, end));
}

function isAsciiAlphanumeric(code: number) {
  return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122;
}

/** Wording that asks to verify, confirm, activate or validate (English and Russian stems), read from the prose with
 * links removed. */
const VERIFICATION_WORDING = /verif|confirm|activat|validat|подтвер|активац|активир/iu;

/** A sign-in or password-reset mail (by its wording, links removed) that does not also ask to verify, confirm or
 * activate: never a verification mail. */
function isAccountAccessMailWithoutVerification(prose: string) {
  const verification = VERIFICATION_WORDING.test(prose);
  const signIn = /\bsign[\s-]?in\b|\blog[\s-]?in\b|\blogin\b|\bmagic link\b|войти|вход/iu.test(prose);
  const reset = /reset (?:your )?password|password reset|forgot(?:ten)? (?:your )?password|recover (?:your )?account|восстанов\S{0,16}\s{1,4}парол|сброс\S{0,16}\s{1,4}парол/iu.test(prose);
  return (signIn || reset) && !verification;
}

/** FBPA-R1-02 (LEAD DECISIONS section 12): statements that the account or address already is verified, confirmed or
 * activated, in English and Russian. */
const VERIFICATION_DONE_STATEMENT = new RegExp([
  String.raw`\b(?:has|have)\s{1,4}(?:now\s{1,4})?been\s{1,4}(?:successfully\s{1,4})?(?:verified|confirmed|activated|validated)\b`,
  String.raw`\b(?:is|are|was|were)\s{1,4}(?:now\s{1,4})?(?:successfully\s{1,4})?(?:verified|confirmed|activated|validated)\b`,
  String.raw`\bsuccessfully\s{1,4}(?:verified|confirmed|activated|validated)\b`,
  String.raw`\bthanks?(?:\s{1,4}you)?\s{1,4}for\s{1,4}(?:verifying|confirming|activating|validating)\b`,
  String.raw`подтвержд[её]н|активирован`,
].join("|"), "iu");
/** A request to act on a verification: please, click, tap, press, the link or button below, follow the link, to verify,
 * confirm your ..., use or enter the code, not yet verified, needs or must be confirmed, pending verification, until,
 * once or after you, will be confirmed, and Russian imperatives, purpose and future phrases. */
const VERIFICATION_REQUEST = new RegExp([
  String.raw`\bplease\b|\bclick|\btap\b|\bpress\b|\b(?:link|button)\s{1,4}below\b|\bfollow\s{1,4}(?:the|this)\s{1,4}link\b`,
  String.raw`\bto\s{1,4}(?:verify|confirm|activate|validate|complete)\b`,
  String.raw`\b(?:verify|confirm|activate|validate)\s{1,4}(?:your|the|this|it|now|here|below|by|e-?mail|account|address|registration)\b`,
  String.raw`\b(?:use|enter|type|input|copy)\s{1,4}(?:(?:the|this|your|following)\s{1,4})?(?:code|pin|otp|link)\b`,
  String.raw`\bnot\s{1,4}(?:yet\s{1,4})?(?:been\s{1,4})?(?:verified|confirmed|activated|validated)\b`,
  String.raw`\b(?:needs?|must)\s{1,4}(?:to\s{1,4})?(?:be\s{1,4})?(?:verif|confirm|activat|validat)`,
  String.raw`\b(?:verification|confirmation|activation|validation)\s{1,4}(?:is\s{1,4})?(?:required|pending|needed)\b|\bpending\s{1,4}(?:verification|confirmation|activation|validation)\b`,
  String.raw`\b(?:until|once|after)\s{1,4}you\b|\bwill\s{1,4}be\s{1,4}(?:verified|confirmed|activated|validated)\b`,
  String.raw`пожалуйста|нажмите|перейдите|подтвердите|активируйте|введите|для\s{1,4}(?:подтвержд|активац)|чтобы\s{1,4}(?:подтверд|активир)|не\s{1,4}(?:подтвержд|активирова)|будет\s{1,4}(?:подтвержд|активирова)|после\s{1,4}подтвержд`,
].join("|"), "iu");

/** FBPA-R1-02: a statement that the account or address already is verified, confirmed or activated, with no request
 * to act ("Your account has been activated. Welcome aboard!", "Your e-mail is confirmed. Visit your profile"), is not a
 * verification request: the welcome of a site that confirms by itself or lets the user in first. Such a mail stays "no
 * related verification message", as a sign-in mail does (isAccountAccessMailWithoutVerification), so the bounded
 * VERIFY_EMAIL waits and the A2 missing-mail probe apply as before; nothing in it is ever issued. Read from the prose
 * (subject and body, links removed); bounded patterns, linear in the prose. */
function isVerificationDoneStatementWithoutRequest(prose: string) {
  return VERIFICATION_DONE_STATEMENT.test(prose) && !VERIFICATION_REQUEST.test(prose);
}

/** Distinct same-site, verification-evidenced links of one message (D4, D5); all of them, so a second one makes the
 * message ambiguous. Same site means one of the reservation's exact hosts (SEC-W4-01). */
function candidateRouteVerificationUrls(text: string, siteHosts: ReadonlySet<string>) {
  return extractUrls(text)
    .map((raw) => candidateRouteUnwrap(raw, siteHosts))
    .filter((url): url is URL => Boolean(url))
    .filter((url) => verificationEvidencedUrl(url) && hasTokenEvidence(url) && scoreActivationUrl(url.toString(), text) > 0)
    .map((url) => url.toString())
    .filter((url, index, all) => all.indexOf(url) === index);
}

/** D4 and SEC-R0-01: a same-site URL is kept as it is; only an off-site PURE REDIRECTOR is unwrapped (up to three
 * levels) to a same-site target. An off-site URL that carries evidence of its own (see wrapperEvidence) is never
 * replaced by its continuation: its token would stay unused while the continuation page proved nothing. Anything else
 * is not a candidate. */
function candidateRouteUnwrap(rawUrl: string, siteHosts: ReadonlySet<string>): URL | null {
  const chain = unwrapChain(rawUrl, siteHosts);
  return chain && chain.evidence === "none" ? chain.target : null;
}

/** The same-site target an off-site URL leads to through its redirect parameters (up to three levels), with the
 * strongest evidence any wrapper on the way carries; null when it leads to no same-site URL. Same site is one of the
 * reservation's exact hosts (isSiteHost), so a tracker on another subdomain is an off-site wrapper. */
function unwrapChain(rawUrl: string, siteHosts: ReadonlySet<string>): { target: URL; evidence: WrapperEvidence } | null {
  let current = safeUrl(rawUrl);
  let evidence: WrapperEvidence = "none";
  for (let depth = 0; current && depth <= 3; depth += 1) {
    if (isSiteHost(current, siteHosts)) return { target: current, evidence };
    if (depth === 3) break;
    const redirect = redirectTarget(current);
    if (!redirect) return null;
    const level = wrapperEvidence(current, redirect);
    if (level === "verification" || evidence === "none") evidence = level;
    current = redirect.url;
  }
  return null;
}

/** The first redirect parameter (REDIRECT_PARAMS order) whose value, raw or decoded up to twice, is an http(s) URL. */
function redirectTarget(url: URL): { key: string; value: string; url: URL } | null {
  for (const key of REDIRECT_PARAMS) {
    const value = url.searchParams.get(key);
    if (!value) continue;
    const target = [value, safelyDecodeURIComponent(value), safelyDecodeURIComponent(safelyDecodeURIComponent(value))]
      .map((candidate) => safeUrl(candidate))
      .find((candidate): candidate is URL => Boolean(candidate));
    if (target) return { key, value, url: target };
  }
  return null;
}

/** Words that make a URL part a verification route of its own (an off-site wrapper bearing one is not a redirector). */
const WRAPPER_VERIFICATION_WORDS = /activat|confirm|verif|validat|complete|registration|registered|token|otp|magic/;
/** Query-parameter names that carry a verification secret: token, code, key, hash, signature/sig, t, k, confirmation,
 * activation, verify, otp and their prefixed or suffixed forms (confirmation_token, activationKey, ...). */
const TOKEN_PARAM_NAME = /^(?:t|k|sig|[a-z0-9_.-]*(?:token|code|key|hash|signature|confirm|confirmation|activation|activate|verify|verification|otp|ticket|nonce))$/;

type WrapperEvidence = "none" | "opaque" | "verification";

/**
 * SEC-R0-01 (a): what an off-site wrapper carries besides its redirect parameter. "verification": a verification route
 * word in its path, fragment or another parameter's name or value, or another parameter with a token-like name.
 * "opaque": only a token-like run (16+ mixed [A-Za-z0-9_-]) in its path, fragment or another parameter's value.
 * "none": it is a pure redirector, the only kind that is unwrapped. Linear in the URL.
 */
function wrapperEvidence(url: URL, redirect: { key: string; value: string }): WrapperEvidence {
  if (WRAPPER_VERIFICATION_WORDS.test(url.pathname.toLowerCase()) || WRAPPER_VERIFICATION_WORDS.test(url.hash.toLowerCase())) return "verification";
  let opaque = hasTokenLikeRun(url.pathname) || hasTokenLikeRun(url.hash);
  let skipped = false;
  for (const [name, value] of url.searchParams) {
    if (!skipped && name === redirect.key && value === redirect.value) { skipped = true; continue; }
    const lowerName = name.toLowerCase();
    if (TOKEN_PARAM_NAME.test(lowerName) || WRAPPER_VERIFICATION_WORDS.test(lowerName) || WRAPPER_VERIFICATION_WORDS.test(value.toLowerCase())) return "verification";
    opaque ||= hasTokenLikeRun(value);
  }
  return opaque ? "opaque" : "none";
}

/**
 * Token evidence on the candidate route (SEC-R0-01 b; LEAD DECISIONS section 12, which replaces the slug heuristics of
 * SEC-W4-02 after SEC-W4-R1-01 and FBPA-R1-01): a candidate-route MAGIC_LINK carries an opaque, secret-like run, not
 * only a verification word in its path or a token-like name. Token evidence is one of:
 * - the value of a query parameter whose name is verification-scoped (VERIFICATION_SECRET_PARAM_NAME: token, code, key,
 *   hash, signature, sig, verify, verification, confirm, confirmation, activate, activation, otp, ticket or nonce as the
 *   whole name, or a verification or e-mail stem joined to token, code, key, hash or signature, such as
 *   confirmation_token or activationKey) that is an opaque secret (isCandidateRouteSecretValue);
 * - a single path segment that is an opaque secret.
 * A prefix-wildcard name (ref_code, promo_code, source_code, invite_code, api_key, site_key) and a bare t= or k= never
 * count, whatever their value. A fragment is never read: it is not sent to the server, and a page's own script decides
 * what it means. A Laravel-style signed URL (/email/verify/<id>/<40-hex>?expires=&signature=<64-hex>) counts by its hash
 * segment or its signature. A token-less "confirmed" or "welcome" page, with a timestamp, a word or a slug of words, is
 * never a candidate: opening it would prove nothing.
 * Token shape is an extraction hint (section 13): it chooses which link of a mail to consider and is never proof that a
 * confirmation happened; a token-bearing link to a static "confirmed" page is still issued, and only the worker's
 * landing proof can tell. A site whose real confirmation links look word-dominated stops truthfully.
 * Coverage limits (measured; evidence w4/impl/P3 rounds 2 and 3), each of which stops truthfully as "related, no
 * supported link or code": a secret shorter than 20 characters (32 for pure hex), such as 8-16 character activation
 * keys (phpBB, MyBB, WordPress multisite) and six-digit link codes; standard base64 with + or /; Django-allauth keys
 * (colon-signed, or 64 lower-case characters); Firebase's oobCode (no verification-scoped name); a token only in a
 * fragment or a client-side route; single-case alphanumeric tokens (about 40-55% of lower-case and 15-30% of upper-case
 * random ones read as letter runs or words); and about 1.5-2% of random mixed-case, hex and UUID tokens (fixed-seed
 * sample of 100,000 per class, pinned in the tests: base64url of 24 bytes 97.9% accepted, 32 bytes 98.0%, 40 hex 97.9%,
 * 64 hex 98.4%, the fixture's vrf_ shape 98.4%, UUID 98.6%; 20-character alphanumeric about 94.7%), whose letters
 * happen to form a run of eight lower-case letters, read as words by dominance, or read as word pieces.
 */
function hasTokenEvidence(url: URL) {
  for (const [name, value] of url.searchParams) if (VERIFICATION_SECRET_PARAM_NAME.test(name.toLowerCase()) && isCandidateRouteSecretValue(value)) return true;
  return url.pathname.split("/").some((segment) => isCandidateRouteSecretValue(segment));
}

/** Query-parameter names (lower-cased) that name a verification secret: the exact names, or a verification or e-mail
 * stem joined, directly or by "_", "-" or ".", to token, code, key, hash or signature. Never a name that only ends in
 * one of them. */
const VERIFICATION_SECRET_PARAM_NAME = /^(?:token|code|key|hash|signature|sig|verify|verification|confirm|confirmation|activate|activation|otp|ticket|nonce|(?:verify|verification|confirm|confirmation|activate|activation|email)[_.-]?(?:token|code|key|hash|signature))$/;

/**
 * LEAD DECISIONS section 12: a query value or path segment is a secret when it is an opaque, secret-like run, or a
 * JWT-like value (three base64url parts joined by dots) whose signature part is one. Pure: no I/O, linear in the value.
 */
export function isCandidateRouteSecretValue(value: string): boolean {
  if (isOpaqueSecretRun(value)) return true;
  const signed = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+={0,2})$/.exec(value);
  return Boolean(signed && isOpaqueSecretRun(signed[1]!));
}

/**
 * An opaque, secret-like run (LEAD DECISIONS sections 12 and 13):
 * - only [A-Za-z0-9_-], with optional "=" padding (base64url or hex);
 * - at least 20 characters, or 32 hex digits for pure hex (hyphens aside, so a UUID is 32 hex digits);
 * - Shannon entropy of at least 3.5 bits per character (pure hex: 3.0, over its hex digits);
 * - no plausible timestamp (isPlausibleTimestampRun);
 * - not dominated by dictionary-like letter runs: no run of eight or more lower-case letters; no reading as words by
 *   letter dominance (readsAsWordsByDominance, section 13: a word-reading run is never token evidence, whatever its
 *   length or entropy); and no reading as word pieces throughout (readsAsWordPieces, section 12, kept because it holds
 *   back vowel-less abbreviations and acronyms such as pls-confirm-thx-2026-ok or CONFIRM-HTML-EMAIL-2026, which the
 *   dominance share alone counts as non-words). Each rule only refuses; none can admit what another refuses.
 * Linear in the value.
 */
function isOpaqueSecretRun(value: string) {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return false;
  const run = value.replace(/=+$/u, "");
  const hexDigits = run.replace(/-/gu, "");
  const pureHex = /^[0-9a-f]+$/iu.test(hexDigits);
  if (pureHex ? hexDigits.length < 32 : run.length < 20) return false;
  if (shannonEntropy(pureHex ? hexDigits : run) < (pureHex ? 3.0 : 3.5)) return false;
  if (isPlausibleTimestampRun(run)) return false;
  if (longestLowercaseRun(run) >= 8) return false;
  if (readsAsWordsByDominance(run)) return false;
  return !readsAsWordPieces(run);
}

/** Section 13: the share of a run's letters that must lie in word-like pieces for the run to read as words (80 %), as
 * the integer ratio WORD_LETTERS_NUMERATOR / WORD_LETTERS_DENOMINATOR so the comparison is exact. */
const WORD_LETTERS_NUMERATOR = 4;
const WORD_LETTERS_DENOMINATOR = 5;

/**
 * LEAD DECISIONS section 13 (SEC-W4-R2-01, FBPA-R2-01), the reviewer's word-dominance rule, exactly:
 * - split the run into letter pieces: digits and separators ("-", "_") end a piece; a lower-case letter followed by an
 *   upper-case one ends a piece (camelCase); an upper-case run followed by lower-case letters is an acronym piece and a
 *   Capitalised word piece (OAuthLinked: O, Auth, Linked); an upper-case run not followed by lower case is one piece;
 * - a word-like piece has two or more letters, one case shape (lower, UPPER or Capitalised, which the split ensures)
 *   and at least one vowel (a, e, i, o, u, y);
 * - the run reads as words when the letters inside word-like pieces are at least 80 % of all its letters.
 * One odd piece (the e of e-mail, the E of EMail, the i of iPhone, the X of XBox, tv, pc, mr, qr) only adds to the
 * non-word share; it never turns a slug of words into a secret. A run without letters never reads as words here.
 * Linear in the run.
 */
function readsAsWordsByDominance(run: string) {
  const length = run.length;
  let letters = 0;
  let wordLetters = 0;
  let index = 0;
  while (index < length) {
    const code = run.charCodeAt(index);
    let end = index + 1;
    if (isUppercaseCode(code)) {
      let upper = end; while (upper < length && isUppercaseCode(run.charCodeAt(upper))) upper += 1;
      const lowerFollows = upper < length && isLowercaseCode(run.charCodeAt(upper));
      if (!lowerFollows) end = upper;
      else if (upper - 1 > index) end = upper - 1;
      else { end = upper; while (end < length && isLowercaseCode(run.charCodeAt(end))) end += 1; }
    } else if (isLowercaseCode(code)) {
      while (end < length && isLowercaseCode(run.charCodeAt(end))) end += 1;
    } else {
      index = end;
      continue;
    }
    const pieceLength = end - index;
    letters += pieceLength;
    if (pieceLength >= 2 && holdsVowel(run, index, end)) wordLetters += pieceLength;
    index = end;
  }
  return letters > 0 && wordLetters * WORD_LETTERS_DENOMINATOR >= letters * WORD_LETTERS_NUMERATOR;
}

function holdsVowel(run: string, start: number, end: number) {
  for (let index = start; index < end; index += 1) if (isVowelCode(run.charCodeAt(index) | 0x20)) return true;
  return false;
}

/** a, e, i, o, u or y (lower case; callers fold ASCII upper case with | 0x20). */
function isVowelCode(code: number) {
  return code === 97 || code === 101 || code === 105 || code === 111 || code === 117 || code === 121;
}

/** Shannon entropy of the character distribution of a text, in bits per character. Linear in the text. */
function shannonEntropy(text: string) {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) { const share = count / text.length; bits -= share * Math.log2(share); }
  return bits;
}

const TIMESTAMP_WINDOW_MS = 50n * 31_557_600_000n;
/** [radix, shape] pairs a run may be read in, and [units per millisecond, milliseconds per unit] for seconds,
 * milliseconds, microseconds and nanoseconds. */
const TIMESTAMP_RADICES: ReadonlyArray<readonly [bigint, RegExp]> = [[10n, /^[0-9]+$/u], [16n, /^[0-9a-f]+$/iu], [36n, /^[0-9a-z]+$/iu]];
const TIMESTAMP_UNITS: ReadonlyArray<readonly [bigint, bigint]> = [[1n, 1_000n], [1n, 1n], [1_000n, 1n], [1_000_000n, 1n]];

/**
 * A run that reads as a time within 50 years of now: decimal, hex or base 36, in seconds, milliseconds, microseconds or
 * nanoseconds, or an ISO-8601 basic date-time (20261025T120000Z). Cache busters and page states are built this way
 * (Date.now().toString(36), hex seconds). A run of more than 40 characters is never one; the work is bounded by that.
 */
export function isPlausibleTimestampRun(run: string, now = Date.now()): boolean {
  if (!run || run.length > 40) return false;
  if (/^[0-9]{8}T[0-9]{4,6}(?:[0-9]{1,9})?Z?$/iu.test(run)) return true;
  const nowMs = BigInt(Math.trunc(now));
  for (const [radix, shape] of TIMESTAMP_RADICES) {
    if (!shape.test(run)) continue;
    let value = 0n;
    for (const char of run.toLowerCase()) value = value * radix + BigInt(Number.parseInt(char, 36));
    for (const [unitsPerMs, msPerUnit] of TIMESTAMP_UNITS) {
      const ms = value * msPerUnit / unitsPerMs;
      if (ms >= nowMs - TIMESTAMP_WINDOW_MS && ms <= nowMs + TIMESTAMP_WINDOW_MS) return true;
    }
  }
  return false;
}

function longestLowercaseRun(text: string) {
  let longest = 0; let run = 0;
  for (let index = 0; index < text.length; index += 1) {
    run = isLowercaseCode(text.charCodeAt(index)) ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

const VOWEL = /[aeiouy]/iu;

/**
 * A run that reads as words, in any letter case and joined in any way: camelCase or PascalCase words, lower-case,
 * Capitalised or UPPER-case words between "-" or "_", with numbers between them. Numbers may carry a short lower-case
 * suffix or a one-letter prefix that ends at a separator (2fa, 1st, 24h, v2). The run is split into letter pieces (an
 * upper-case run followed by lower-case letters is an acronym and a Capitalised word); it reads as words when it has
 * at least one piece and every piece looks like a word: at least two letters, except "A" or "I" before a Capitalised
 * word or standing alone and "a" standing alone, and a two-letter piece holds a vowel. A random secret almost always
 * holds a lone letter or a two-letter piece without a vowel (Ab12Cd34Ef56 does: "Cd"). Linear in the run.
 * Section 12's rule. It is not the only word test: one odd piece makes it answer "not words", so section 13 adds
 * readsAsWordsByDominance, and either one refuses a run. This one still holds back slugs of vowel-less pieces of three
 * or more letters (pls-confirm-thx-2026-ok, TxtMsgSentPlsChk20261025), which the dominance share counts as non-words.
 */
function readsAsWordPieces(run: string) {
  const length = run.length;
  const separatorBefore = (at: number) => at === 0 || isSeparatorCode(run.charCodeAt(at - 1));
  const separatorAt = (at: number) => at >= length || isSeparatorCode(run.charCodeAt(at));
  let pieces = 0;
  let index = 0;
  while (index < length) {
    const code = run.charCodeAt(index);
    if (isDigitCode(code)) {
      let end = index; while (end < length && isDigitCode(run.charCodeAt(end))) end += 1;
      let suffix = end; while (suffix < length && suffix - end < 4 && isLowercaseCode(run.charCodeAt(suffix))) suffix += 1;
      index = suffix > end && suffix - end <= 3 && separatorAt(suffix) ? suffix : end;
      continue;
    }
    if (isUppercaseCode(code)) {
      let upper = index; while (upper < length && isUppercaseCode(run.charCodeAt(upper))) upper += 1;
      let lower = upper; while (lower < length && isLowercaseCode(run.charCodeAt(lower))) lower += 1;
      const loneArticle = code === 65 || code === 73;
      if (lower === upper) {
        if (upper - index === 1 && !(loneArticle && separatorBefore(index) && separatorAt(upper))) return false;
        pieces += 1;
      } else {
        const acronym = upper - 1 - index;
        if (acronym === 1 && !loneArticle) return false;
        if (acronym > 0) pieces += 1;
        if (lower - (upper - 1) === 2 && !VOWEL.test(run.slice(upper - 1, lower))) return false;
        pieces += 1;
      }
      index = lower;
      continue;
    }
    if (isLowercaseCode(code)) {
      let end = index; while (end < length && isLowercaseCode(run.charCodeAt(end))) end += 1;
      if (end - index === 1) {
        if (separatorBefore(index) && end < length && isDigitCode(run.charCodeAt(end))) {
          let digits = end; while (digits < length && isDigitCode(run.charCodeAt(digits))) digits += 1;
          if (separatorAt(digits)) { index = digits; continue; }
        }
        if (!(code === 97 && separatorBefore(index) && separatorAt(end))) return false;
      } else if (end - index === 2 && !VOWEL.test(run.slice(index, end))) return false;
      pieces += 1;
      index = end;
      continue;
    }
    index += 1;
  }
  return pieces > 0;
}

function isDigitCode(code: number) { return code >= 48 && code <= 57; }
function isUppercaseCode(code: number) { return code >= 65 && code <= 90; }
function isLowercaseCode(code: number) { return code >= 97 && code <= 122; }
function isSeparatorCode(code: number) { return code === 45 || code === 95; }

/** A run of at least 16 [A-Za-z0-9_-] characters that mixes letters and digits: an opaque token, not a word. */
function hasTokenLikeRun(text: string) {
  return (text.match(/[A-Za-z0-9_-]{16,}/g) ?? []).some(isMixedToken);
}

function isMixedToken(run: string) {
  return /[A-Za-z]/.test(run) && /[0-9]/.test(run);
}

/** D5: an activation-like route or a token parameter (scoreActivationUrl's +120 and +60 terms), and never a
 * password-reset route. */
function verificationEvidencedUrl(url: URL) {
  const pathAndQuery = `${url.pathname}${url.search}${url.hash}`.toLowerCase();
  if (/forgot|reset|recover|lost-password|password-reset|change-password|new-password/.test(pathAndQuery)) return false;
  return /activat|confirm|verif|validation|email-confirm|account-confirm|complete|registration|registered/.test(pathAndQuery)
    || /[?&](?:token|code|key|hash|verify|verification|activation|confirm)=/i.test(url.search);
}

/** An off-site link that looks like a verification route, or an off-site wrapper of a same-site target that is not
 * unwrapped (SEC-R0-01) and either carries verification marks itself or leads to a verification-evidenced target: in
 * a mail attributable to this site it is unsafe. An opaque tracker around a plain site page is mail noise. */
function isOffSiteVerificationUrl(rawUrl: string, siteHosts: ReadonlySet<string>) {
  const url = safeUrl(rawUrl);
  if (!url || isSiteHost(url, siteHosts)) return false;
  const chain = unwrapChain(rawUrl, siteHosts);
  if (chain?.evidence === "none") return false;
  if (chain && (chain.evidence === "verification" || verificationEvidencedUrl(chain.target))) return true;
  return /activat|confirm|verif|validation/.test(`${url.pathname}${url.search}`.toLowerCase()) && !isTrackingOnlyUrl(url);
}

function isVerificationRelatedText(text: string, domain: string) {
  const normalized = text.toLowerCase();
  const target = normalizeSprint500Domain(domain) ?? domain.toLowerCase();
  return /(?:verif|confirm|activat|validat|security|подтверж|код)/iu.test(text)
    || /(?:welcome|account|registration|registered|sign.?up|signup|complete|created|логин|аккаунт|регистрац)/iu.test(text) && normalized.includes(target);
}

function extractSprint500MailboxActionUrls(
  input: ExtractActivationUrlInput & { purpose: Sprint500MailboxLinkPurpose }
): string[] {
  const domain = normalizeSprint500Domain(input.domain);
  if (!domain) return [];
  const text = decodeHtmlEntities([input.subject, input.from, input.body].filter(Boolean).join("\n"));
  const urls = extractUrls(text)
    .map((url, index) => ({ url: unwrapEmailRedirect(url, domain), index }))
    .filter((candidate): candidate is { url: string; index: number } => Boolean(candidate.url))
    .filter(({ url }) => isSameSiteUrl(url, domain))
    .map((candidate) => ({
      ...candidate,
      score: input.purpose === "password_reset"
        ? scorePasswordResetUrl(candidate.url, text)
        : scoreActivationUrl(candidate.url, text)
    }))
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .filter((candidate, index, all) => all.findIndex((item) => item.url === candidate.url) === index)
    .slice(0, 5);
  return urls.map((candidate) => candidate.url);
}

export function resolveImapSettings(email: string, provider: string | null | undefined, secret: EmailSecret): ImapSettings {
  const secretHost = stringValue(secret.imapHost) ?? stringValue(secret.host);
  const secretPort = numberValue(secret.imapPort) ?? numberValue(secret.port);
  if (secretHost) {
    if (secret.imapSecure === false) {
      throw new BadRequestException("Insecure IMAP is not supported; configure verified TLS/IMAPS");
    }
    return {
      host: secretHost,
      port: secretPort ?? 993,
      secure: true
    };
  }
  const normalized = (provider || email.split("@").pop() || "").toLowerCase();
  if (normalized === "rambler.ru" || normalized.endsWith(".rambler.ru")) {
    return { host: "imap.rambler.ru", port: 993, secure: true };
  }
  if (normalized === "outlook.com" || normalized === "hotmail.com" || normalized === "live.com") {
    return { host: "outlook.office365.com", port: 993, secure: true };
  }
  if (normalized === "mail.ru" || normalized.endsWith(".mail.ru") || normalized === "bk.ru" || normalized === "inbox.ru" || normalized === "list.ru") {
    return { host: "imap.mail.ru", port: 993, secure: true };
  }
  if (normalized === "gmail.com" || normalized === "googlemail.com") {
    return { host: "imap.gmail.com", port: 993, secure: true };
  }
  if (normalized === "timeweb" || normalized === "timeweb.ru" || normalized.endsWith(".tw1.ru")) {
    return { host: "imap.timeweb.ru", port: 993, secure: true };
  }
  throw new BadRequestException(`Unsupported email provider: ${normalized || "unknown"}`);
}

export function resolveImapAuthUsername(email: string, secret: EmailSecret): string {
  return stringValue(secret.imapUsername) ?? email;
}

class MinimalTlsImapClient {
  private socket: tls.TLSSocket | null = null;
  private tagCounter = 1;

  constructor(private readonly input: {
    settings: ImapSettings;
    username: string;
    password: string;
    deadlineAt: number;
  }) {}

  async connect() {
    this.socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const socket = tls.connect({
        host: this.input.settings.host,
        port: this.input.settings.port,
        servername: this.input.settings.host,
        rejectUnauthorized: true
      });
      socket.setKeepAlive(true, 5_000);
      socket.setNoDelay(true);
      const timeout = setTimeout(() => {
        socket.destroy();
        reject(new Error("imap_connect_timeout"));
      }, this.remainingTimeout(8_000));
      const onError = (error: Error) => {
        clearTimeout(timeout);
        reject(error);
      };
      const onData = () => {
        clearTimeout(timeout);
        socket.off("error", onError);
        resolve(socket);
      };
      socket.once("error", onError);
      socket.once("data", onData);
    });
    const socket = this.socket;
    socket.on("error", () => {
      if (this.socket === socket) this.socket = null;
    });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = null;
    });
    await this.command(`LOGIN ${quoteImap(this.input.username)} ${quoteImap(this.input.password)}`);
  }

  async candidateMailboxes() {
    const names = new Map<string, number>([["INBOX", 1_000]]);
    const response = await this.command('LIST "" "*"').catch((error) => {
      throw new Error(`imap_mailbox_discovery_failed:${activationPollFailureReason(error)}`);
    });
    for (const line of response.split(/\r?\n/)) {
      if (!/^\* LIST /i.test(line)) continue;
      const mailbox = parseMailboxName(line);
      if (!mailbox) continue;
      const haystack = `${line} ${mailbox}`.toLowerCase();
      if (/\\noselect/i.test(line)) continue;
      if (/\\(?:sent|drafts|trash)|sent|draft|trash|deleted|outbox|исходящ|отправлен|корзин|черновик/.test(haystack)) {
        continue;
      }
      const score = mailbox.toUpperCase() === "INBOX"
        ? 1_000
        : /\\junk|junk|spam|bulk|спам|нежелатель/.test(haystack)
          ? 900
          : /\\all|all mail|archive|архив|вся почта|other|прочее|notifications|уведомлен/.test(haystack)
            ? 700
            : 300;
      names.set(mailbox, Math.max(score, names.get(mailbox) ?? 0));
    }
    return [...names.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, MAX_CANDIDATE_MAILBOXES)
      .map(([mailbox]) => mailbox);
  }

  async selectMailbox(mailbox: string) {
    await this.command(`SELECT ${quoteImap(mailbox)}`).catch((error) => {
      throw new Error(`imap_mailbox_select_failed:${activationPollFailureReason(error)}`);
    });
  }

  async searchSince(since: Date) {
    const response = await this.command(`UID SEARCH SINCE ${formatImapDate(since)}`).catch((error) => {
      throw new Error(`imap_mailbox_search_failed:${activationPollFailureReason(error)}`);
    });
    const match = response.match(/^\* SEARCH\s+([^\r\n]*)/im);
    return (match?.[1] ?? "")
      .split(/\s+/)
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0);
  }

  async fetchMessageSources(uids: number[]) {
    if (!uids.length) return [];
    const response = await this.command(`UID FETCH ${uids.join(",")} (BODY.PEEK[])`, 12_000).catch((error) => {
      throw new Error(`imap_mailbox_fetch_failed:${activationPollFailureReason(error)}`);
    });
    return extractImapLiterals(response);
  }

  isUsable() {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  async logout() {
    if (!this.socket) return;
    await this.command("LOGOUT", 5_000).catch(() => undefined);
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    this.socket = null;
  }

  private async command(command: string, timeoutMs = 10_000): Promise<string> {
    if (!this.socket || this.socket.destroyed) {
      this.socket = null;
      throw new Error("imap_not_connected");
    }
    const socket = this.socket;
    const tag = `a${this.tagCounter++}`;
    return new Promise((resolve, reject) => {
      let response = "";
      const timeout = setTimeout(
        () => finish(new Error(`imap_command_timeout:${imapCommandName(command)}`), undefined, true),
        this.remainingTimeout(timeoutMs)
      );
      const onData = (chunk: Buffer) => {
        response += chunk.toString("utf8");
        const match = response.match(new RegExp(`(?:^|\\r?\\n)${tag} (OK|NO|BAD)\\b`, "i"));
        if (!match) return;
        if (match[1]?.toUpperCase() === "OK") {
          finish(null, response);
        } else {
          const taggedLine = response
            .split(/\r?\n/)
            .find((line) => new RegExp(`^${tag} (?:NO|BAD)\\b`, "i").test(line))
            ?.replace(/\s+/g, " ")
            .slice(0, 240);
          finish(new Error(
            `imap_command_failed:${imapCommandName(command)}${taggedLine ? `:${taggedLine}` : ""}`
          ));
        }
      };
      const onError = (error: Error) => finish(error, undefined, true);
      const finish = (error: Error | null, value?: string, destroySocket = false) => {
        clearTimeout(timeout);
        socket.off("data", onData);
        socket.off("error", onError);
        if (destroySocket) {
          if (!socket.destroyed) socket.destroy();
          if (this.socket === socket) this.socket = null;
        }
        if (error) reject(error);
        else resolve(value ?? response);
      };
      socket.on("data", onData);
      socket.once("error", onError);
      socket.write(`${tag} ${command}\r\n`);
    });
  }

  private remainingTimeout(capMs: number) {
    return Math.max(1, Math.min(capMs, this.input.deadlineAt - Date.now()));
  }
}


function imapCommandName(command: string) {
  const normalized = command.trim().replace(/\s+/g, " ").toUpperCase();
  if (normalized.startsWith("UID SEARCH ")) return "UID_SEARCH";
  if (normalized.startsWith("UID FETCH ")) return "UID_FETCH";
  return normalized.split(" ")[0]?.replace(/[^A-Z_]/g, "").slice(0, 32) || "UNKNOWN";
}

function parseRawEmail(raw: string): ParsedMailSnapshot {
  const normalized = raw.replace(/\r\n/g, "\n");
  const separator = normalized.indexOf("\n\n");
  const headerText = separator >= 0 ? normalized.slice(0, separator) : "";
  const bodyText = separator >= 0 ? normalized.slice(separator + 2) : normalized;
  const headers = parseHeaders(headerText);
  const parts = extractMimeBodyParts(bodyText, headers.get("content-type") ?? "");
  return {
    from: decodeMimeWords(headers.get("from") ?? ""),
    to: decodeMimeWords(headers.get("to") ?? ""),
    subject: decodeMimeWords(headers.get("subject") ?? ""),
    date: dateValue(headers.get("date")),
    messageId: headers.get("message-id") ?? "",
    body: parts.join("\n")
  };
}

function exactRecipient(raw: string, expected: string) { return raw.toLowerCase().split(/[,;]/u).some((entry) => entry.match(/<?([^<>\s,]+@[^<>\s,]+)>?/u)?.[1]?.toLowerCase() === expected); }
function looksLikeVerificationUrl(raw: string) { try { const url = new URL(raw); return url.protocol === "https:" && /verif|confirm|activat|token|code/iu.test(`${url.pathname}${url.search}`); } catch { return false; } }

function extractMimeBodyParts(bodyText: string, contentType: string): string[] {
  const boundary = contentType.match(/boundary="?([^";]+)"?/i)?.[1];
  if (!boundary) {
    return [decodeBodyPart(bodyText, contentType)];
  }
  return bodyText
    .split(`--${boundary}`)
    .map((part) => part.trim())
    .filter((part) => part && part !== "--")
    .map((part) => {
      const separator = part.indexOf("\n\n");
      if (separator < 0) return decodeBodyPart(part, "");
      const headers = parseHeaders(part.slice(0, separator));
      const nestedContentType = headers.get("content-type") ?? "";
      const decoded = decodeBodyPart(
        part.slice(separator + 2),
        `${nestedContentType} ${headers.get("content-transfer-encoding") ?? ""}`
      );
      return extractMimeBodyParts(decoded, nestedContentType);
    })
    .flat();
}

function parseHeaders(headerText: string) {
  const headers = new Map<string, string>();
  const unfolded = headerText.replace(/\n[ \t]+/g, " ");
  for (const line of unfolded.split("\n")) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    headers.set(line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim());
  }
  return headers;
}

function decodeBodyPart(input: string, headerText: string) {
  if (/base64/i.test(headerText)) {
    return Buffer.from(input.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  if (/quoted-printable/i.test(headerText)) {
    return decodeQuotedPrintable(input);
  }
  return input;
}

function decodeMimeWords(input: string) {
  return input.replace(/=\?([^?]+)\?([bqBQ])\?([^?]+)\?=/g, (_match, charset: string, encoding: string, value: string) => {
    const normalized = encoding.toLowerCase() === "b"
      ? Buffer.from(value, "base64").toString("utf8")
      : decodeQuotedPrintable(value.replace(/_/g, " "));
    return /^utf-?8$/i.test(charset) ? normalized : normalized;
  });
}

function decodeQuotedPrintable(input: string) {
  return input
    .replace(/=\r?\n/g, "")
    .replace(/=([A-Fa-f0-9]{2})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function extractUrls(input: string) {
  const normalized = input
    .replace(/\\"/g, '"')
    .replace(/\b(?:href|data-url)\s*=\s*(['"])\s*(https?:\/\/.*?)\1/gi, "$2")
    .replace(/\\u0026/gi, "&")
    .replace(/\\\//g, "/");
  return (normalized.match(/https?:\/\/[^\s"'<>]+/gi) ?? [])
    .map(sanitizeExtractedUrl)
    .filter(Boolean);
}

function unwrapEmailRedirect(rawUrl: string, domain: string): string | null {
  let direct = safeUrl(rawUrl);
  if (!direct) return null;
  for (let depth = 0; depth < 3; depth += 1) {
    const current: URL = direct;
    let unwrapped: URL | null = null;
    for (const key of REDIRECT_PARAMS) {
      const value: string | null = current.searchParams.get(key);
      if (!value) continue;
      const candidates: string[] = [
        value,
        safelyDecodeURIComponent(value),
        safelyDecodeURIComponent(safelyDecodeURIComponent(value))
      ];
      unwrapped = candidates
        .map((candidateValue): URL | null => safeUrl(candidateValue))
        .find((candidate): candidate is URL => Boolean(candidate)) ?? null;
      if (unwrapped) break;
    }
    if (!unwrapped) break;
    direct = unwrapped;
    if (isSameSiteUrl(direct.toString(), domain)) return direct.toString();
  }
  if (isSameSiteUrl(direct.toString(), domain)) return direct.toString();
  return null;
}

function scoreActivationUrl(rawUrl: string, fullText: string) {
  const url = safeUrl(rawUrl);
  if (!url) return -1_000;
  const pathAndQuery = `${url.pathname}${url.search}${url.hash}`.toLowerCase();
  const activationLikeRoute = /activat|confirm|verif|validation|email-confirm|account-confirm|complete|registration|registered/.test(pathAndQuery);
  const hasTokenParam = /[?&](?:token|code|key|hash|verify|verification|activation|confirm)=/i.test(url.search);
  let score = 0;
  if (activationLikeRoute) score += 120;
  if (hasTokenParam) score += 60;
  if (/confirm|verify|activate|activation link|check your inbox|welcome|complete (?:your )?(?:registration|account)|finish (?:your )?(?:registration|account)|подтверд/i.test(fullText.toLowerCase())) score += 20;
  if (/unsubscribe|privacy|terms|preferences/.test(pathAndQuery)) score -= 100;
  if (/login|signin|sign-in|register/.test(pathAndQuery)) score -= activationLikeRoute || hasTokenParam ? 10 : 80;
  if (!activationLikeRoute && !hasTokenParam && /(?:welcome|complete|registration|account)/i.test(fullText) && !/^\/(?:|welcome|home|login|sign-in|register)\/?$/i.test(url.pathname)) score += 15;
  if (isTrackingOnlyUrl(url)) score -= 250;
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|css|js|woff2?)(?:$|\?)/i.test(pathAndQuery)) score -= 250;
  return score;
}

function scorePasswordResetUrl(rawUrl: string, fullText: string) {
  const url = safeUrl(rawUrl);
  if (!url) return -1_000;
  const pathAndQuery = `${url.pathname}${url.search}${url.hash}`.toLowerCase();
  const resetLikeRoute = /forgot|reset|recover|lost-password|password-reset|change-password/.test(pathAndQuery);
  const hasTokenParam = /[?&](?:token|code|key|hash|reset|reset_token|password_token)=/i.test(url.search);
  let score = 0;
  if (resetLikeRoute) score += 120;
  if (hasTokenParam) score += 60;
  if (/reset (?:your )?password|password reset|forgot password|recover (?:your )?account|восстанов.*парол|сброс.*парол/i.test(fullText)) {
    score += 25;
  }
  if (/activat|email-confirm|account-confirm|unsubscribe|privacy|terms|preferences/.test(pathAndQuery)) score -= 120;
  if (/login|signin|sign-in|register/.test(pathAndQuery)) score -= resetLikeRoute || hasTokenParam ? 10 : 80;
  if (isTrackingOnlyUrl(url)) score -= 250;
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|css|js|woff2?)(?:$|\?)/i.test(pathAndQuery)) score -= 250;
  return score;
}

function isTrackingOnlyUrl(url: URL) {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase().replace(/\/+$/, "");
  const trackingHost = /^(?:click|email|emlink|links?|mailer|track|tracking)\./.test(host);
  const trackingPath = /(?:^|\/)(?:click|open|redirect|track|tracking|wf\/open)$/.test(path);
  const resetOrActivationEvidence =
    /activat|confirm|verif|forgot|reset|recover|lost-password|password-reset|change-password/.test(
      `${url.pathname}${url.search}${url.hash}`.toLowerCase()
    ) ||
    /[?&](?:token|code|key|hash|verify|verification|activation|confirm|reset|reset_token|password_token)=/i.test(
      url.search
    );
  return (trackingHost || trackingPath) && !resetOrActivationEvidence;
}

function isSameSiteUrl(rawUrl: string, domain: string) {
  const url = safeUrl(rawUrl);
  if (!url) return false;
  const host = normalizeSprint500Domain(url.hostname);
  const target = normalizeSprint500Domain(domain);
  return Boolean(host && target && (host === target || host.endsWith(`.${target}`)));
}

function extractImapLiterals(response: string) {
  const sources: string[] = [];
  const pattern = /\{(\d+)\}\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(response))) {
    const length = Number(match[1]);
    const start = match.index + match[0].length;
    const source = response.slice(start, start + length);
    if (source.trim()) sources.push(source);
    pattern.lastIndex = start + length;
  }
  return sources;
}

function parseMailboxName(line: string) {
  const quoted = line.match(/"([^"]+)"\s*$/);
  if (quoted?.[1]) return quoted[1];
  const parts = line.trim().split(/\s+/);
  return parts[parts.length - 1]?.replace(/^"|"$/g, "") || null;
}

function sanitizeExtractedUrl(rawUrl: string) {
  return rawUrl
    .replace(/&amp;/gi, "&")
    .replace(/[\])}.,;:!?]+$/g, "");
}

function decodeHtmlEntities(input: string) {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number.parseInt(code, 10)));
}

function quoteImap(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatImapDate(date: Date) {
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getUTCMonth()];
  return `${day}-${month}-${date.getUTCFullYear()}`;
}

function normalizeSprint500Domain(input: string | null | undefined) {
  return input ? normalizeDomain(input) : "";
}

function safeUrl(input: string) {
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    return url;
  } catch {
    return null;
  }
}

function safelyDecodeURIComponent(input: string) {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function boundedInt(input: unknown, fallback: number, min: number, max: number) {
  const parsed = Number(input ?? fallback);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function mailboxLinkPurpose(input: unknown): Sprint500MailboxLinkPurpose {
  if (input === undefined || input === null || input === "" || input === "activation") return "activation";
  if (input === "password_reset") return "password_reset";
  throw new BadRequestException("purpose must be activation or password_reset");
}

function dateValue(input: unknown): Date | null {
  if (input instanceof Date && Number.isFinite(input.getTime())) return input;
  if (typeof input !== "string" || !input.trim()) return null;
  const date = new Date(input);
  return Number.isFinite(date.getTime()) ? date : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : null;
}

function numberValue(input: unknown) {
  const parsed = Number(input);
  return Number.isFinite(parsed) ? parsed : null;
}
