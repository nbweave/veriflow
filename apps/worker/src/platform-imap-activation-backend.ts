import { waitForMagicLink, waitForVerificationCode } from "./email-client";

export interface PlatformMailboxResource {
  id: string;
  recipient: string;
  provider?: string | null;
  password: string;
}
export interface PlatformMailboxResourceBroker {
  reserve(input: { runId: string; siteId: string }): Promise<PlatformMailboxResource>;
  release(input: { mailbox: PlatformMailboxResource; outcome: "success" | "timeout" | "failed" }): Promise<void>;
  recordHealth?(input: { mailbox: PlatformMailboxResource; healthy: boolean; reason?: string }): Promise<void>;
}
/** Adapter only: existing IMAP polling remains in email-client.ts. It exposes
 * no body, password or token to logs or the caller's event payload. */
export function createPlatformImapActivationBackend(resources: PlatformMailboxResourceBroker) {
  const mailboxes = new Map<string, PlatformMailboxResource>();
  return {
    async reserve(input: { runId: string; siteId: string }) { const mailbox = await resources.reserve(input); mailboxes.set(mailbox.id, mailbox); return { id: mailbox.id, recipient: mailbox.recipient, provider: mailbox.provider }; },
    async waitForMagicLink(input: { mailbox: { id: string; recipient: string; provider?: string | null }; since: Date; timeoutMs: number }) { const mailbox = required(mailboxes, input.mailbox.id); const url = await waitForMagicLink({ account: { email: mailbox.recipient, password: mailbox.password, provider: mailbox.provider }, urlContains: "", timeoutMs: input.timeoutMs, since: input.since }); return url ? { url, recipient: mailbox.recipient, receivedAt: new Date() } : null; },
    async waitForOtp(input: { mailbox: { id: string; recipient: string; provider?: string | null }; since: Date; timeoutMs: number }) { const mailbox = required(mailboxes, input.mailbox.id); const otp = await waitForVerificationCode({ account: { email: mailbox.recipient, password: mailbox.password, provider: mailbox.provider }, timeoutMs: input.timeoutMs, since: input.since }); return otp ? { otp, recipient: mailbox.recipient, receivedAt: new Date() } : null; },
    async release(input: { mailbox: { id: string }; outcome: "success" | "timeout" | "failed" }) { const mailbox = required(mailboxes, input.mailbox.id); mailboxes.delete(mailbox.id); await resources.release({ mailbox, outcome: input.outcome }); },
    async recordHealth(input: { mailbox: { id: string }; healthy: boolean; reason?: string }) { const mailbox = required(mailboxes, input.mailbox.id); await resources.recordHealth?.({ mailbox, healthy: input.healthy, reason: input.reason }); },
    async validateRedirect(input: { url: string; allowedHosts: string[] }) { try { const url = new URL(input.url); return !url.username && !url.password && input.allowedHosts.includes(url.hostname.toLowerCase()); } catch { return false; } }
  };
}
function required(mailboxes: Map<string, PlatformMailboxResource>, id: string) { const mailbox = mailboxes.get(id); if (!mailbox) throw new Error("platform_mailbox_reservation_missing"); return mailbox; }
