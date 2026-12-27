import { createSecretSnapshotReader, readSecret } from "../common/secret-store";

export const IMAP_SUPPORTED_EMAIL_PROVIDERS = [
  "rambler.ru",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "mail.ru",
  "bk.ru",
  "list.ru",
  "inbox.ru",
  "gmail.com",
  "googlemail.com"
] as const;

export const EMAIL_RUNTIME_PROVIDER_UNSUPPORTED = "email_runtime_provider_unsupported";
export const EMAIL_RUNTIME_SECRET_UNAVAILABLE = "email_runtime_secret_unavailable";
export const EMAIL_RUNTIME_PASSWORD_MAX_LENGTH = 4_096;

export type EmailRuntimeReadinessFailureCode =
  | typeof EMAIL_RUNTIME_PROVIDER_UNSUPPORTED
  | typeof EMAIL_RUNTIME_SECRET_UNAVAILABLE;

export interface EmailRuntimeEligibilityAccount {
  email?: string | null;
  provider?: string | null;
  secretRef?: string | null;
}

export interface EmailRuntimeSecret extends Record<string, unknown> {
  password?: unknown;
}

export type EmailRuntimeSecretReader = (ref: string) => Promise<EmailRuntimeSecret | null>;

export type EmailRuntimeReadiness =
  | { ready: true; provider: (typeof IMAP_SUPPORTED_EMAIL_PROVIDERS)[number]; password: string }
  | { ready: false; code: EmailRuntimeReadinessFailureCode };

export function resolveSupportedEmailRuntimeProvider(
  account: Pick<EmailRuntimeEligibilityAccount, "email" | "provider">
): (typeof IMAP_SUPPORTED_EMAIL_PROVIDERS)[number] | null {
  const explicitProvider = account.provider?.trim().toLowerCase();
  const normalizedEmail = account.email?.trim().toLowerCase() ?? "";
  const separator = normalizedEmail.lastIndexOf("@");
  const emailDomain = separator > 0 && separator < normalizedEmail.length - 1
    ? normalizedEmail.slice(separator + 1)
    : "";
  const provider = explicitProvider || emailDomain || "";
  if (provider === "rambler.ru" || provider.endsWith(".rambler.ru")) return "rambler.ru";
  if (provider === "outlook.com") return "outlook.com";
  if (provider === "hotmail.com") return "hotmail.com";
  if (provider === "live.com") return "live.com";
  if (provider === "mail.ru" || provider.endsWith(".mail.ru")) return "mail.ru";
  if (provider === "bk.ru") return "bk.ru";
  if (provider === "list.ru") return "list.ru";
  if (provider === "inbox.ru") return "inbox.ru";
  if (provider === "gmail.com") return "gmail.com";
  if (provider === "googlemail.com") return "googlemail.com";
  return null;
}

export async function resolveEmailRuntimeReadiness(
  account: EmailRuntimeEligibilityAccount,
  readEmailSecret: EmailRuntimeSecretReader = readEmailRuntimeSecret
): Promise<EmailRuntimeReadiness> {
  const provider = resolveSupportedEmailRuntimeProvider(account);
  if (!provider) return { ready: false, code: EMAIL_RUNTIME_PROVIDER_UNSUPPORTED };

  const ref = account.secretRef?.trim();
  if (!ref) return { ready: false, code: EMAIL_RUNTIME_SECRET_UNAVAILABLE };
  try {
    const material = await readEmailSecret(ref);
    if (
      typeof material?.password !== "string" ||
      !material.password.trim() ||
      material.password.length > EMAIL_RUNTIME_PASSWORD_MAX_LENGTH
    ) {
      return { ready: false, code: EMAIL_RUNTIME_SECRET_UNAVAILABLE };
    }
    return { ready: true, provider, password: material.password };
  } catch {
    // Registry paths, references, and secret values must not cross the job
    // admission boundary through an error or log message.
    return { ready: false, code: EMAIL_RUNTIME_SECRET_UNAVAILABLE };
  }
}

export async function hasUsableEmailRuntimeSecret(
  account: EmailRuntimeEligibilityAccount,
  readEmailSecret: EmailRuntimeSecretReader = readEmailRuntimeSecret
) {
  return (await resolveEmailRuntimeReadiness(account, readEmailSecret)).ready;
}

export async function createEmailRuntimeSecretSnapshotReader(): Promise<EmailRuntimeSecretReader> {
  return createSecretSnapshotReader<EmailRuntimeSecret>("emails");
}

async function readEmailRuntimeSecret(ref: string): Promise<EmailRuntimeSecret | null> {
  return readSecret<EmailRuntimeSecret>("emails", ref);
}
