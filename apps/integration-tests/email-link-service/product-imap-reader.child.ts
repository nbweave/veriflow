/**
 * Child process for mail-server.conformance.test.ts. It exists because NODE_EXTRA_CA_CERTS is read only at process
 * start: the parent generates a per-run synthetic CA and starts this file (through the API's pinned tsx) with an
 * explicit, minimal environment, so the only extra trust anchor is that synthetic CA (or a deliberately wrong one).
 *
 * It runs REAL product code, unmodified: readSecret (SECRETS_DIR), resolveImapSettings, resolveImapAuthUsername,
 * pollImapForSprint500Verification / findVerificationOnce over real imapflow + mailparser,
 * ProductionImapActivationBackend.waitForVerification and PlatformMailboxHealthService.probe.
 *
 * The only harness pieces are declared seams:
 * - a resolver that maps exactly the synthetic mail host name(s) in CHILD_SYNTHETIC_HOSTS to loopback and refuses
 *   every other name (stands in for the compose network's DNS; it also guarantees no real host is ever resolved);
 * - for the "backend" job, a two-method row source standing in for the two Prisma reads the backend makes
 *   (emailAccount.findUnique, registrationMailReservationLifecycle.findUnique). No product logic is replaced.
 *
 * Output: exactly one JSON line on stdout. A found link is reported only as its sha256, host and path, never the
 * token itself; nothing about credentials is printed.
 */
import dns from "node:dns";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { readSecret } from "../../api/src/common/secret-store";
import { pollImapForSprint500Verification, resolveImapAuthUsername, resolveImapSettings, type EmailSecret, type Sprint500VerificationResult } from "../../api/src/worker/sprint500-email-activation.service";
import { ProductionImapActivationBackend } from "../../api/src/platform/production-imap-activation-backend";
import { PlatformMailboxHealthService } from "../../api/src/platform/platform-mailbox-health.service";

type Account = { id: string; email: string; provider: string | null; secretRef: string };
type Reservation = { lifecycleId: string; domain: string; allowedHosts: string[] };
export type ChildJob =
  | { kind: "poll"; account: Account; reservation: Reservation; sinceIso: string; timeoutMs: number; pollIntervalMs: number; strict: boolean }
  | { kind: "backend"; account: Account; reservation: Reservation; sinceIso: string; timeoutMs: number; strict: boolean }
  | { kind: "probe"; account: Account };
export type ChildReport =
  | { ok: true; job: ChildJob["kind"]; result: Record<string, unknown> }
  | { ok: false; job: ChildJob["kind"] | "unknown"; error: string };

function installSyntheticResolver() {
  const hosts: Record<string, string> = JSON.parse(process.env.CHILD_SYNTHETIC_HOSTS ?? "{}");
  const original = dns.lookup;
  const lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    const done = (typeof options === "function" ? options : callback) as (error: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void;
    const all = typeof options === "object" && options !== null && (options as { all?: boolean }).all === true;
    if (isIP(hostname)) return (original as (...args: unknown[]) => void)(hostname, options, callback);
    const address = hosts[hostname.toLowerCase()];
    if (!address || isIP(address) !== 4 || !address.startsWith("127.")) {
      const error = Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname} (synthetic resolver refuses non-synthetic names)`), { code: "ENOTFOUND", hostname }) as NodeJS.ErrnoException;
      process.nextTick(() => done(error));
      return;
    }
    process.nextTick(() => (all ? done(null, [{ address, family: 4 }]) : done(null, address, 4)));
  }) as typeof dns.lookup;
  dns.lookup = lookup;
}

function describe(result: Sprint500VerificationResult | { kind: string; [key: string]: unknown }) {
  const record = result as Record<string, unknown>;
  const out: Record<string, unknown> = { kind: record.kind };
  if (typeof record.reason === "string") out.reason = record.reason;
  if (typeof record.url === "string") {
    const url = new URL(record.url);
    out.urlSha256 = createHash("sha256").update(record.url).digest("hex");
    out.urlProtocol = url.protocol;
    out.urlHost = url.host;
    out.urlPath = url.pathname;
    out.urlQueryKeys = [...url.searchParams.keys()];
  }
  if (typeof record.recipient === "string") out.recipientSha256 = createHash("sha256").update(record.recipient).digest("hex");
  const received = record.receivedAt instanceof Date ? record.receivedAt.toISOString() : record.receivedAt;
  if (typeof received === "string") out.receivedAt = received;
  if (typeof record.messageIdHash === "string") out.messageIdHashPresent = true;
  if ("code" in record || "otp" in record) out.codePresent = true;
  return out;
}

async function runJob(job: ChildJob): Promise<Record<string, unknown>> {
  if (job.kind === "probe") {
    class ExposedProbe extends PlatformMailboxHealthService { run(account: Account) { return this.probe(account); } }
    const ok = await new ExposedProbe(null as never).run(job.account);
    return { probe: ok };
  }
  if (job.kind === "poll") {
    // The same sequence ProductionImapActivationBackend.poll runs, without its database reads.
    const secret = await readSecret<EmailSecret>("emails", job.account.secretRef);
    if (!secret?.password) throw new Error("child_secret_unavailable");
    const settings = resolveImapSettings(job.account.email, job.account.provider, secret);
    const username = resolveImapAuthUsername(job.account.email, secret);
    const result = await pollImapForSprint500Verification({
      account: { email: job.account.email, provider: job.account.provider, username, password: secret.password },
      domain: job.reservation.domain,
      allowedHosts: job.reservation.allowedHosts,
      since: new Date(job.sinceIso),
      timeoutMs: job.timeoutMs,
      pollIntervalMs: job.pollIntervalMs,
      purpose: "activation",
      ...(job.strict ? { strictCandidateRules: true } : {}),
    }, settings);
    return { settings: { host: settings.host, port: settings.port, secure: settings.secure }, ...describe(result) };
  }
  const rows = {
    emailAccount: {
      findUnique: async ({ where }: { where: { id: string } }) => where.id === job.account.id
        ? { id: job.account.id, email: job.account.email, provider: job.account.provider, secretRef: job.account.secretRef }
        : null,
    },
    registrationMailReservationLifecycle: {
      findUnique: async ({ where }: { where: { id: string } }) => where.id === job.reservation.lifecycleId
        ? { id: job.reservation.lifecycleId, status: "ACTIVE", consumedAt: null, cancelledAt: null, receipt: { emailAccountId: job.account.id, domain: job.reservation.domain, allowedHosts: job.reservation.allowedHosts } }
        : null,
    },
  };
  const backend = new ProductionImapActivationBackend(rows as never);
  const result = await backend.waitForVerification({
    mailbox: { id: job.account.id, recipient: job.account.email, provider: job.account.provider },
    since: new Date(job.sinceIso),
    timeoutMs: job.timeoutMs,
    reservation: job.reservation,
    ...(job.strict ? { strictCandidateRules: true } : {}),
  });
  return describe(result);
}

function emit(report: ChildReport) {
  process.stdout.write(`${JSON.stringify(report)}\n`, () => process.exit(0));
}

async function main() {
  installSyntheticResolver();
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error("child_job_too_large");
  }
  const job = JSON.parse(raw) as ChildJob;
  try {
    emit({ ok: true, job: job.kind, result: await runJob(job) });
  } catch (error) {
    emit({ ok: false, job: job.kind, error: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
  }
}

main().catch((error) => emit({ ok: false, job: "unknown", error: (error instanceof Error ? error.message : String(error)).slice(0, 300) }));
