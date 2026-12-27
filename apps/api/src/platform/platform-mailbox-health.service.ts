import { randomUUID } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ImapFlow } from "imapflow";
import { PrismaService } from "../prisma/prisma.service";
import { readSecret } from "../common/secret-store";
import { resolveImapSettings, resolveImapAuthUsername, type EmailSecret } from "../worker/sprint500-email-activation.service";

const HEALTH_TTL_MS = 2 * 60 * 60_000;
const FAILURE_BACKOFF_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 12_000;

/** Bounded, read-only IMAP health checks. DB leases fence concurrent API owners;
 * mailbox allocation retains its independent atomic lease. No mail is fetched. */
@Injectable()
export class PlatformMailboxHealthService {
  constructor(private readonly prisma: PrismaService) {}

  ensureBoundMailbox(emailAccountId: string) { return this.ensureAvailable("", emailAccountId); }

  async ensureAvailable(siteId: string, emailAccountId?: string, excludedProviders: string[] = []): Promise<void> {
    const now = new Date();
    const base = { ...(excludedProviders.length ? { provider: { notIn: excludedProviders } } : {}), status: "available" as const, secretRef: { not: null }, ...(emailAccountId ? { id: emailAccountId } : {
      siteAccounts: { none: { siteId } },
      registrationMailboxLeases: { none: { status: "active" as const, expiresAt: { gt: now } } },
      resourceLeases: { none: { status: "active" as const, releasedAt: null, expiresAt: { gt: now } } },
    }) };
    const healthy = await this.prisma.emailAccount.findMany({ where: { ...base, imapHealthStatus: "READY", imapHealthCheckedAt: { gte: new Date(now.getTime() - HEALTH_TTL_MS) } }, take: 16 });
    if (healthy.some((row) => row.imapHealthSecretRef === row.secretRef)) return;
    const candidates = await this.prisma.emailAccount.findMany({
      where: { ...base, AND: [
        { OR: [{ imapHealthLeaseUntil: null }, { imapHealthLeaseUntil: { lte: now } }] },
        { OR: [{ imapHealthCheckedAt: null }, { imapHealthCheckedAt: { lte: new Date(now.getTime() - FAILURE_BACKOFF_MS) } }] },
      ] },
      orderBy: [{ imapHealthCheckedAt: { sort: "asc", nulls: "first" } }, { id: "asc" }], take: 4,
    });
    for (const candidate of candidates) {
      const token = randomUUID();
      const claimed = await this.prisma.emailAccount.updateMany({ where: {
        id: candidate.id, secretRef: candidate.secretRef, status: "available",
        imapHealthCheckedAt: candidate.imapHealthCheckedAt,
        OR: [{ imapHealthLeaseUntil: null }, { imapHealthLeaseUntil: { lte: new Date() } }],
      }, data: { imapHealthToken: token, imapHealthLeaseUntil: new Date(Date.now() + 30_000) } });
      if (claimed.count !== 1) continue;
      const ok = await this.probe(candidate);
      const checkedAt = new Date();
      // Read current notes after the network operation and use CAS: never lose
      // an operator edit or apply health to rotated credentials.
      const current = await this.prisma.emailAccount.findUnique({ where: { id: candidate.id } });
      if (!current || current.imapHealthToken !== token) continue;
      const notes = (current.notes ?? "").replace(/sprint500_imap_preflight:[^\n]*/gu, "").trim();
      const marker = ok ? `sprint500_imap_preflight:ok:login_ok; provider=${(candidate.provider ?? "configured").replace(/[^a-zA-Z0-9.-]/gu, "")}; checkedAt=${checkedAt.toISOString()}` : "";
      const saved = await this.prisma.emailAccount.updateMany({ where: {
        id: candidate.id, imapHealthToken: token, secretRef: candidate.secretRef, notes: current.notes, status: "available",
      }, data: {
        imapHealthStatus: ok ? "READY" : "UNAVAILABLE", imapHealthCheckedAt: checkedAt,
        imapHealthSecretRef: candidate.secretRef, imapHealthLeaseUntil: null, imapHealthToken: null,
        // Compatibility for historical registration receipts. Health is now
        // generated automatically; notes are no longer the source of checks.
        notes: [notes, marker].filter(Boolean).join("\n") || null,
      } });
      if (ok && saved.count === 1) return;
    }
  }

  protected async probe(account: { email: string; provider: string | null; secretRef: string | null }): Promise<boolean> {
    let client: ImapFlow | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const secret = await readSecret<EmailSecret>("emails", account.secretRef);
      if (!secret?.password) return false;
      const settings = resolveImapSettings(account.email, account.provider, secret);
      client = new ImapFlow({ ...settings, auth: { user: resolveImapAuthUsername(account.email, secret), pass: secret.password }, logger: false,
        connectionTimeout: PROBE_TIMEOUT_MS, greetingTimeout: PROBE_TIMEOUT_MS, socketTimeout: PROBE_TIMEOUT_MS });
      client.on("error", () => undefined);
      const connection = client;
      await Promise.race([
        (async () => { await connection.connect(); await connection.list(); })(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { connection.close(); reject(new Error("IMAP_HEALTH_TIMEOUT")); }, PROBE_TIMEOUT_MS); }),
      ]);
      return true;
    } catch { return false; }
    finally { if (timer) clearTimeout(timer); client?.close(); }
  }
}
