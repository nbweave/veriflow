import { ImapFlow } from "imapflow";
import { attachImapErrorHandler, type WorkerEmailAccount } from "../email-client";

export interface Sprint500EmailPreflightAccountRecord {
  id: string;
  email: string;
  provider?: string | null;
  account: WorkerEmailAccount;
  metadata?: Record<string, unknown>;
}

export interface Sprint500EmailPreflightPersistInput {
  emailAccount: Pick<Sprint500EmailPreflightAccountRecord, "id" | "email">;
  result: Sprint500EmailPreflightResult;
}

export interface Sprint500EmailPreflightRepository {
  fetchEmailPreflightCandidates(input: { limit: number; provider?: string }): Promise<Sprint500EmailPreflightAccountRecord[]>;
  persistEmailPreflightResult(input: Sprint500EmailPreflightPersistInput): Promise<void>;
}

export interface Sprint500EmailPreflightOptions {
  limit?: number;
  concurrency?: number;
  provider?: string;
  timeoutMs?: number;
  checkAccount?: (account: WorkerEmailAccount, timeoutMs: number) => Promise<Sprint500EmailPreflightResult>;
}

export interface Sprint500EmailPreflightResult {
  status: "ok" | "failed";
  detail: string;
  provider: string;
  durationMs: number;
}

export interface Sprint500EmailPreflightRunResult {
  checked: number;
  ok: number;
  failed: number;
  byProvider: Record<string, { ok: number; failed: number }>;
  byDetail: Record<string, number>;
  results: Array<{
    emailAccountId: string;
    email: string;
    result: Sprint500EmailPreflightResult;
  }>;
}

const DEFAULT_LIMIT = 100;
const DEFAULT_CONCURRENCY = 10;
const DEFAULT_TIMEOUT_MS = 15_000;

export async function runSprint500EmailImapPreflight(
  repository: Sprint500EmailPreflightRepository,
  options: Sprint500EmailPreflightOptions = {}
): Promise<Sprint500EmailPreflightRunResult> {
  const limit = boundedInt(options.limit, DEFAULT_LIMIT, 1, 500);
  const concurrency = boundedInt(options.concurrency, DEFAULT_CONCURRENCY, 1, 50);
  const timeoutMs = boundedInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 3_000, 60_000);
  const accounts = await repository.fetchEmailPreflightCandidates({ limit, ...(options.provider ? { provider: options.provider } : {}) });
  const results: Sprint500EmailPreflightRunResult["results"] = [];
  let cursor = 0;

  async function worker() {
    while (cursor < accounts.length) {
      const account = accounts[cursor++];
      if (!account) continue;
      const result = await (options.checkAccount ?? checkSprint500EmailImapAccount)(account.account, timeoutMs);
      const item = { emailAccountId: account.id, email: account.email, result };
      results.push(item);
      await repository.persistEmailPreflightResult({
        emailAccount: { id: account.id, email: account.email },
        result
      });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(accounts.length, 1)) }, worker));
  return summarizeEmailPreflight(results);
}

export async function checkSprint500EmailImapAccount(
  account: WorkerEmailAccount,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<Sprint500EmailPreflightResult> {
  const startedAt = Date.now();
  const provider = resolveEmailProvider(account);
  const settings = resolveSprint500ImapSettings(account);
  if (!settings) {
    return { status: "failed", detail: "unsupported_provider", provider, durationMs: Date.now() - startedAt };
  }
  if (!account.password) {
    return { status: "failed", detail: "missing_password", provider, durationMs: Date.now() - startedAt };
  }
  const client = new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    auth: { user: account.imapUsername?.trim() || account.email, pass: account.password },
    logger: false
  });
  attachImapErrorHandler(client);
  try {
    await withTimeout(client.connect(), timeoutMs, "timeout");
    await withTimeout(client.list(), timeoutMs, "list_timeout");
    return { status: "ok", detail: "login_ok", provider, durationMs: Date.now() - startedAt };
  } catch (error) {
    return { status: "failed", detail: classifyImapError(error), provider, durationMs: Date.now() - startedAt };
  } finally {
    await client.logout().catch(() => undefined);
  }
}

function summarizeEmailPreflight(results: Sprint500EmailPreflightRunResult["results"]): Sprint500EmailPreflightRunResult {
  const byProvider: Record<string, { ok: number; failed: number }> = {};
  const byDetail: Record<string, number> = {};
  for (const item of results) {
    const provider = item.result.provider || "unknown";
    byProvider[provider] ??= { ok: 0, failed: 0 };
    byProvider[provider][item.result.status] += 1;
    byDetail[item.result.detail] = (byDetail[item.result.detail] ?? 0) + 1;
  }
  return {
    checked: results.length,
    ok: results.filter((item) => item.result.status === "ok").length,
    failed: results.filter((item) => item.result.status === "failed").length,
    byProvider,
    byDetail,
    results
  };
}

function resolveSprint500ImapSettings(account: WorkerEmailAccount) {
  const provider = resolveEmailProvider(account);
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
  return null;
}

function resolveEmailProvider(account: WorkerEmailAccount) {
  return (account.provider || account.email.split("@").pop() || "unknown").trim().toLowerCase();
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, detail: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(detail)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function classifyImapError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/timeout|timed out|etimedout/i.test(message)) return "timeout";
  if (/authentication|auth|login|invalid credentials|NO \[AUTHENTICATIONFAILED\]|AUTHENTICATIONFAILED/i.test(message)) return "login_rejected";
  if (/disabled|blocked|locked|suspended/i.test(message)) return "account_disabled";
  if (/certificate|tls|ssl/i.test(message)) return "tls_error";
  return message.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").slice(0, 200) || "imap_error";
}

function boundedInt(input: unknown, fallback: number, min: number, max: number) {
  const parsed = Number(input ?? fallback);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}
