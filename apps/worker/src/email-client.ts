import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import { extractEmailVerificationCode } from "@veriflow/shared";

export interface WorkerEmailAccount {
  email: string;
  password?: string;
  provider?: string | null;
  imapUsername?: string | null;
}

export interface MagicLinkSearchInput {
  account: WorkerEmailAccount;
  fromContains?: string;
  subjectContains?: string;
  urlContains: string;
  urlPredicate?: (url: string) => boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  since?: Date;
  signal?: AbortSignal;
}

export interface VerificationCodeSearchInput {
  account: WorkerEmailAccount;
  fromContains?: string;
  subjectContains?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  since: Date;
}

interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
}

export async function waitForMagicLink(input: MagicLinkSearchInput): Promise<string> {
  if (!input.account.password) throw new Error("Email password is missing");
  const settings = resolveImapSettings(input.account);
  const deadline = Date.now() + (input.timeoutMs ?? 120_000);
  const pollIntervalMs = input.pollIntervalMs ?? 10_000;
  const since = input.since ?? new Date(Date.now() - 10 * 60_000);
  let lastTransientFailure: string | null = null;

  while (Date.now() < deadline) {
    throwIfAborted(input.signal);
    try {
      const link = await findMagicLinkOnce(input, settings, since);
      if (link) return link;
      lastTransientFailure = null;
    } catch (error) {
      throwIfAborted(input.signal);
      if (isTerminalImapFailure(error)) throw error;
      lastTransientFailure = classifyRuntimeImapFailure(error);
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())), input.signal);
  }

  throw new Error(lastTransientFailure
    ? `imap_poll_timeout:${lastTransientFailure}`
    : "Magic link not found");
}

/**
 * Waits only for a newly-delivered activation message and returns its short
 * numeric code. The code never enters scenario state or worker diagnostics.
 */
export async function waitForVerificationCode(input: VerificationCodeSearchInput): Promise<string> {
  if (!input.account.password) throw new Error("Email password is missing");
  const settings = resolveImapSettings(input.account);
  const deadline = Date.now() + (input.timeoutMs ?? 120_000);
  const pollIntervalMs = input.pollIntervalMs ?? 10_000;
  let lastTransientFailure: string | null = null;

  while (Date.now() < deadline) {
    try {
      const code = await findVerificationCodeOnce(input, settings);
      if (code) return code;
      lastTransientFailure = null;
    } catch (error) {
      if (isTerminalImapFailure(error)) throw error;
      lastTransientFailure = classifyRuntimeImapFailure(error);
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
  }

  throw new Error(lastTransientFailure
    ? `imap_poll_timeout:${lastTransientFailure}`
    : "Email verification code not found");
}


function imapAuthUsername(account: WorkerEmailAccount) {
  return account.imapUsername?.trim() || account.email;
}

function resolveImapSettings(account: WorkerEmailAccount): ImapSettings {
  const provider = (account.provider || account.email.split("@").pop() || "").toLowerCase();
  if (provider === "rambler.ru" || provider.endsWith(".rambler.ru")) {
    return { host: "imap.rambler.ru", port: 993, secure: true };
  }
  if (provider === "outlook.com" || provider === "hotmail.com" || provider === "live.com") {
    return { host: "outlook.office365.com", port: 993, secure: true };
  }
  if (provider === "mail.ru" || provider.endsWith(".mail.ru") || provider === "bk.ru" || provider === "list.ru" || provider === "inbox.ru") {
    return { host: "imap.mail.ru", port: 993, secure: true };
  }
  if (provider === "gmail.com" || provider === "googlemail.com") {
    return { host: "imap.gmail.com", port: 993, secure: true };
  }
  if (provider === "timeweb" || provider === "timeweb.ru" || provider.endsWith(".tw1.ru")) {
    return { host: "imap.timeweb.ru", port: 993, secure: true };
  }
  throw new Error(`Unsupported email provider: ${provider || "unknown"}`);
}

async function findMagicLinkOnce(input: MagicLinkSearchInput, settings: ImapSettings, since: Date): Promise<string | null> {
  const client = new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    auth: {
      user: imapAuthUsername(input.account),
      pass: input.account.password ?? ""
    },
    logger: false
  });
  attachImapErrorHandler(client);
  const closeOnAbort = () => client.close();
  input.signal?.addEventListener("abort", closeOnAbort, { once: true });

  try {
    throwIfAborted(input.signal);
    await client.connect();
    throwIfAborted(input.signal);
    const mailboxes = await candidateMailboxes(client);
    let mailboxesCompleted = 0;
    let lastMailboxError: unknown = null;
    for (const mailbox of mailboxes) {
      try {
        const lock = await client.getMailboxLock(mailbox);
        try {
          const uids = await client.search({ since });
          if (!uids) {
            mailboxesCompleted += 1;
            continue;
          }
          const latest = [...uids].sort((a, b) => b - a).slice(0, 20);
          for (const sequence of latest) {
            const message = await client.fetchOne(sequence, { envelope: true, source: true });
            if (!message || !message.source) continue;
            const fromText = message.envelope?.from?.map((entry) => entry.address || entry.name || "").join(" ") ?? "";
            const subject = message.envelope?.subject ?? "";
            const messageDate = message.envelope?.date;
            if (messageDate && messageDate.getTime() < since.getTime() - 30_000) continue;
            if (input.fromContains && !fromText.toLowerCase().includes(input.fromContains.toLowerCase())) continue;
            if (input.subjectContains && !subject.toLowerCase().includes(input.subjectContains.toLowerCase())) continue;

            const parsed = (await simpleParser(message.source)) as ParsedMail;
            const body = [parsed.text, parsed.html].filter(Boolean).join("\n");
            const link = extractUrl(body, input.urlContains, input.urlPredicate);
            if (link) return link;
          }
          mailboxesCompleted += 1;
        } finally {
          lock.release();
        }
      } catch (error) {
        lastMailboxError = error;
      }
    }
    if (mailboxesCompleted === 0 && lastMailboxError) throw lastMailboxError;
    return null;
  } finally {
    input.signal?.removeEventListener("abort", closeOnAbort);
    await client.logout().catch(() => undefined);
  }
}

async function findVerificationCodeOnce(input: VerificationCodeSearchInput, settings: ImapSettings): Promise<string | null> {
  const client = new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    auth: {
      user: imapAuthUsername(input.account),
      pass: input.account.password ?? ""
    },
    logger: false
  });
  attachImapErrorHandler(client);

  await client.connect();
  try {
    const mailboxes = await candidateMailboxes(client);
    let mailboxesCompleted = 0;
    let lastMailboxError: unknown = null;
    for (const mailbox of mailboxes) {
      try {
        const lock = await client.getMailboxLock(mailbox);
        try {
          // IMAP SINCE is day-granular. Fetch recent candidates, then enforce the
          // request timestamp using the message envelope before parsing a code.
          const uids = await client.search({ since: input.since });
          if (!uids) {
            mailboxesCompleted += 1;
            continue;
          }
          const latest = [...uids].sort((a, b) => b - a).slice(0, 20);
          for (const sequence of latest) {
            const message = await client.fetchOne(sequence, { envelope: true, source: true });
            if (!message || !message.source) continue;
            const fromText = message.envelope?.from?.map((entry) => entry.address || entry.name || "").join(" ") ?? "";
            const subject = message.envelope?.subject ?? "";
            const messageDate = message.envelope?.date;
            if (messageDate && messageDate.getTime() < input.since.getTime() - 30_000) continue;
            if (input.fromContains && !fromText.toLowerCase().includes(input.fromContains.toLowerCase())) continue;
            if (input.subjectContains && !subject.toLowerCase().includes(input.subjectContains.toLowerCase())) continue;

            const parsed = (await simpleParser(message.source)) as ParsedMail;
            const body = [subject, parsed.text, parsed.html].filter(Boolean).join("\n");
            const code = extractVerificationCode(body);
            if (code) return code;
          }
          mailboxesCompleted += 1;
        } finally {
          lock.release();
        }
      } catch (error) {
        lastMailboxError = error;
      }
    }
    if (mailboxesCompleted === 0 && lastMailboxError) throw lastMailboxError;
    return null;
  } finally {
    await client.logout().catch(() => undefined);
  }
}

export function attachImapErrorHandler(client: { on(event: "error", listener: (error: unknown) => void): unknown }) {
  client.on("error", () => undefined);
}

function isTerminalImapFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /authenticationfailed|invalid credentials?|invalid (?:user|password)|login rejected|auth(?:entication)? failed/i.test(message) ||
    /certificate (?:has expired|is not yet valid|verify failed)|self[- ]signed|unable to verify|hostname.*certificate/i.test(message);
}

function classifyRuntimeImapFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out|etimedout/i.test(message)) return "imap_network_timeout";
  if (/connect|socket|network|econn|dns|enotfound|eof|tls|ssl/i.test(message)) return "imap_network_failed";
  return "imap_poll_failed";
}

async function candidateMailboxes(client: ImapFlow): Promise<string[]> {
  const candidates = new Set<string>(["INBOX"]);
  const mailboxes = (await client.list().catch(() => [])) as Array<{
    path?: string;
    specialUse?: string;
    flags?: Set<string> | string[];
  }>;
  for (const mailbox of mailboxes) {
    if (!mailbox.path) continue;
    const flags = Array.isArray(mailbox.flags) ? mailbox.flags.join(" ") : [...(mailbox.flags ?? [])].join(" ");
    const haystack = `${mailbox.path} ${mailbox.specialUse ?? ""} ${flags}`.toLowerCase();
    if (haystack.includes("junk") || haystack.includes("spam") || haystack.includes("bulk") || haystack.includes("спам")) {
      candidates.add(mailbox.path);
    }
  }
  return [...candidates];
}

export function extractUrl(input: string, urlContains: string, urlPredicate?: (url: string) => boolean): string | null {
  const urls = input.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
  const normalizedNeedle = urlContains.toLowerCase();
  const matching = urls
    .map((url, index) => ({ url: sanitizeExtractedEmailUrl(url), index }))
    .filter(({ url }) => url.toLowerCase().includes(normalizedNeedle) && (!urlPredicate || urlPredicate(url)))
    .map((candidate) => ({ ...candidate, score: scoreMagicLinkCandidate(candidate.url) }))
    .sort((left, right) => right.score - left.score || left.index - right.index);
  return matching[0]?.url ?? null;
}

function sanitizeExtractedEmailUrl(rawUrl: string) {
  return rawUrl.replace(/&amp;/g, "&").replace(/[\])}.,;:!?]+$/g, "");
}

function scoreMagicLinkCandidate(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    const pathAndQuery = `${url.pathname}${url.search}`.toLowerCase();
    let score = 0;
    if (/activat|confirm|verif|validation|magic|reset|auth\/email/.test(pathAndQuery)) score += 100;
    if (/[?&](?:token|code|key|hash|verify|activation)=/i.test(url.search)) score += 40;
    if (/\.(?:png|jpe?g|gif|webp|svg|ico|css|js|woff2?)(?:$|\?)/i.test(pathAndQuery)) score -= 200;
    if (/^\/(?:|welcome|home|login|sign-in|register)\/?$/i.test(url.pathname)) score -= 60;
    return score;
  } catch {
    return -500;
  }
}

export function extractVerificationCode(input: string): string | null {
  const result = extractEmailVerificationCode(input);
  return result.kind === "code" ? result.value : null;
}

function sleep(ms: number, signal?: AbortSignal) {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Email polling aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Email polling aborted");
}
