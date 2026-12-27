/**
 * Host conformance of the SYNTHETIC mail server (infra/test/email-link-service/mail-server.mjs) against the product's
 * REAL mail readers. No Docker, no database, no network beyond 127.0.0.1.
 *
 * Path under test, end to end:
 *   real fixture registration (apps/fixture/src/server.ts) -> real fixture SMTP client (deliverFixtureMail)
 *   -> synthetic SMTP -> synthetic IMAPS (leaf from a per-run synthetic CA, SAN imap.mail.veriflow.test)
 *   -> product readSecret + resolveImapSettings + pollImapForSprint500Verification / findVerificationOnce
 *      (real imapflow, real mailparser, default certificate verification) in a child process whose ONLY extra trust
 *      anchor is the synthetic CA (NODE_EXTRA_CA_CERTS), plus ProductionImapActivationBackend and
 *      PlatformMailboxHealthService.probe.
 *
 * Declared seams (see infra/test/email-link-service/README.md): the child's resolver maps only the synthetic mail host
 * name to 127.0.0.1; the backend job's two Prisma reads come from a row source. Nothing product-side is mocked.
 *
 * Secrets: every password is generated here at runtime and only ever written to 0600 files in a 0700 temp dir; links
 * leave the child only as sha256 + host + path. Nothing secret is printed.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import { connect as connectTcp } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect as connectTls } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertSecret } from "../../api/src/common/secret-store";
import { classifySprint500VerificationMessages, isCandidateRouteSecretValue, type Sprint500VerificationMessage } from "../../api/src/worker/sprint500-email-activation.service";
import { deliverFixtureMail } from "../../fixture/src/mail";
import { createFixtureServer, type FixtureConfig } from "../../fixture/src/server";
import { mintVerificationLinkToken } from "../../fixture/src/verification-token";
import { applyScenario, forgeDuplicateToken, loadUsersFile, oracleKey, startSyntheticMailServer, type MailOracle, type SyntheticMailServer } from "../../../infra/test/email-link-service/mail-server.mjs";
import { createSyntheticPki, type SyntheticPki } from "../../../infra/test/email-link-service/pki.mjs";

const ROOT = resolve(__dirname, "../../..");
const API_DIR = join(ROOT, "apps/api");
const CHILD = join(__dirname, "product-imap-reader.child.ts");
const TSX_CLI = createRequire(join(API_DIR, "package.json")).resolve("tsx/cli");
const MAIL_HOST = "imap.mail.veriflow.test";
const FIXTURE_HOST = "fixture.example.test";
const FIXTURE_ORIGIN = `https://${FIXTURE_HOST}`;
const RESERVATION = { lifecycleId: "lifecycle-synthetic-1", domain: FIXTURE_HOST, allowedHosts: [FIXTURE_HOST] };
const CHILD_TIMEOUT_MS = 60_000;

type Identity = { address: string; password: string };
type Account = { id: string; email: string; provider: string | null; secretRef: string };
type ChildResult = { ok: true; job: string; result: Record<string, unknown> } | { ok: false; job: string; error: string };

let work: string;
let secretsDir: string;
let pki: SyntheticPki;
let foreignPki: SyntheticPki;
let mail: SyntheticMailServer;
let fixture: { server: Server; baseUrl: string; storagePath: string };
let mailboxA: Identity;
let mailboxB: Identity & { alias: string };
/** The first registration's freshness bound (whole seconds, see the first test). */
let since: Date;

const synthetic = (label: string) => `${label}-${randomBytes(5).toString("hex")}`;
const verificationMailBody = (token: string) => `Confirm your address to finish signing up:\n\n${FIXTURE_ORIGIN}/verify?token=${token}\n\nThis link expires shortly.`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const account = (identity: Identity, secretRef: string, provider: string | null = "synthetic.test"): Account => ({ id: `mailbox-${secretRef}`, email: identity.address, provider, secretRef });

/** Runs one job of the real product reader in a child with an explicit environment: no inherited proxy, preload,
 * NODE_OPTIONS or extra CA. `caFile` null means no extra trust anchor at all. */
async function runChild(job: Record<string, unknown>, caFile: string | null): Promise<ChildResult> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(work, "home"),
    TMPDIR: join(work, "tmp"),
    TZ: "UTC",
    LANG: "C.UTF-8",
    NODE_ENV: "test",
    SECRETS_DIR: secretsDir,
    CHILD_SYNTHETIC_HOSTS: JSON.stringify({ [MAIL_HOST]: "127.0.0.1" }),
    ...(caFile ? { NODE_EXTRA_CA_CERTS: caFile } : {}),
  };
  const child = spawn(process.execPath, [TSX_CLI, CHILD], { cwd: API_DIR, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { if (stdout.length < 64 * 1024) stdout += chunk; });
  child.stderr.on("data", (chunk) => { if (stderr.length < 16 * 1024) stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS);
  child.stdin.end(JSON.stringify(job));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  clearTimeout(timer);
  const last = stdout.trim().split("\n").pop() ?? "";
  if (code !== 0 || !last.startsWith("{")) throw new Error(`child exited ${code}: ${stderr.slice(0, 600)}`);
  return JSON.parse(last) as ChildResult;
}

function okResult(report: ChildResult) {
  if (!report.ok) throw new Error(`child job ${report.job} failed: ${report.error}`);
  return report.result;
}

function userCounts(oracle: MailOracle, address: string) {
  return oracle.imap.perUser[oracleKey(address)] ?? { sessions: 0, loginOk: 0, loginFailed: 0, list: 0, selects: 0, searches: 0, fetchCommands: 0, messagesFetched: 0, logouts: 0 };
}

async function writeSecret(ref: string, value: Record<string, unknown>) {
  const previous = process.env.SECRETS_DIR;
  process.env.SECRETS_DIR = secretsDir;
  try {
    await upsertSecret("emails", ref, value);
  } finally {
    if (previous === undefined) delete process.env.SECRETS_DIR; else process.env.SECRETS_DIR = previous;
  }
}

// ----------------------------------------------------------------- fixture registration through its real form

class Jar {
  private readonly cookies = new Map<string, string>();
  add(headers: Headers) {
    for (const raw of headers.getSetCookie()) {
      const pair = raw.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      if (at > 0) this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
  }
  header() { return [...this.cookies].map(([key, value]) => `${key}=${value}`).join("; "); }
}

async function registerAtFixture(username: string, email: string) {
  const jar = new Jar();
  const page = await fetch(`${fixture.baseUrl}/register`);
  jar.add(page.headers);
  const csrf = /name="_csrf" value="([^"]+)"/u.exec(await page.text())?.[1];
  if (!csrf) throw new Error("fixture register page has no CSRF token");
  const password = `Pw1-${randomBytes(9).toString("base64url")}`;
  const response = await fetch(`${fixture.baseUrl}/register`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: jar.header(), origin: FIXTURE_ORIGIN },
    body: new URLSearchParams({ _csrf: csrf, username, email, password, confirmPassword: password, terms: "on" }),
  });
  await response.arrayBuffer();
  return response;
}

async function fixtureStore() {
  return JSON.parse(await readFile(fixture.storagePath, "utf8")) as {
    users: Array<{ id: string; email: string; emailVerifiedAt: string | null }>;
    verifications: Array<{ kind: string; token?: string; userId: string; consumedAt: string | null }>;
  };
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), "elk-w1a-"));
  await chmod(work, 0o700);
  for (const dir of ["home", "tmp", "secrets"]) await mkdir(join(work, dir), { mode: 0o700 });
  secretsDir = join(work, "secrets");
  pki = await createSyntheticPki({ dir: join(work, "pki"), hostnames: [MAIL_HOST] });
  foreignPki = await createSyntheticPki({ dir: join(work, "pki-foreign"), hostnames: [MAIL_HOST], caName: "Unrelated synthetic CA" });

  mailboxA = { address: `${synthetic("elk-a")}@mail.veriflow.test`, password: randomBytes(18).toString("base64url") };
  mailboxB = { address: `${synthetic("elk-b")}@mail.veriflow.test`, alias: `${synthetic("elk-b-alias")}@mail.veriflow.test`, password: randomBytes(18).toString("base64url") };
  const usersFile = join(work, "users.json");
  await writeFile(usersFile, JSON.stringify({ mailboxes: [
    { address: mailboxA.address, password: mailboxA.password },
    { address: mailboxB.address, password: mailboxB.password, aliases: [mailboxB.alias] },
  ] }), { mode: 0o600 });
  mail = await startSyntheticMailServer({
    host: "127.0.0.1",
    tls: { key: await readFile(pki.leafKeyFile, "utf8"), cert: await readFile(pki.leafCertFile, "utf8") },
    mailboxes: loadUsersFile(usersFile),
    oracleFile: join(work, "oracle.json"),
  });

  const storageDir = await mkdtemp(join(work, "fixture-"));
  const config: FixtureConfig = {
    port: 0,
    hostname: FIXTURE_HOST,
    publicOrigin: FIXTURE_ORIGIN,
    adminToken: randomBytes(16).toString("hex"),
    sessionSecret: randomBytes(24).toString("hex"),
    storagePath: join(storageDir, "fixture.json"),
    maxUsers: 20,
    sessionTtlSeconds: 3600,
    rateLimits: { register: { limit: 50, windowMs: 60_000 }, login: { limit: 50, windowMs: 60_000 }, reset: { limit: 50, windowMs: 60_000 } },
    trustProxyHeaders: false,
    emailVerification: {
      enabled: true, deliver: true, ttlSeconds: 900, from: `no-reply@${FIXTURE_HOST}`,
      smtpHost: "127.0.0.1", smtpPort: mail.smtpPort, shape: "link", loginBeforeVerify: false,
    },
  };
  const server = createFixtureServer(config);
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", () => done()); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind");
  fixture = { server, baseUrl: `http://127.0.0.1:${address.port}`, storagePath: config.storagePath };

  await writeSecret("emails_a_good", { password: mailboxA.password, imapHost: MAIL_HOST, imapPort: mail.imapPort, imapSecure: true });
  await writeSecret("emails_a_wrongpass", { password: randomBytes(18).toString("base64url"), imapHost: MAIL_HOST, imapPort: mail.imapPort, imapSecure: true });
  await writeSecret("emails_a_by_ip", { password: mailboxA.password, imapHost: "127.0.0.1", imapPort: mail.imapPort, imapSecure: true });
  await writeSecret("emails_b_good", { password: mailboxB.password, imapHost: MAIL_HOST, imapPort: mail.imapPort, imapSecure: true });
}, 60_000);

afterAll(async () => {
  await new Promise<void>((done) => { if (!fixture) return done(); fixture.server.close(() => done()); fixture.server.closeAllConnections?.(); });
  await mail?.close();
  if (work) await rm(work, { recursive: true, force: true });
});

describe("synthetic mail server against the product's real IMAP readers", () => {
  let mailedLinkSha: string;
  let wrongPasswordReason: string | undefined;

  it("delivers the fixture's real verification mail and the product backend issues exactly that link over verified TLS", async () => {
    // The reservation's freshness bound precedes the registration submit; whole seconds keep the bound at or before
    // the fixture's second-resolution Date header (see README, open row R2).
    since = new Date(Math.floor(Date.now() / 1000) * 1000);
    const registered = await registerAtFixture(synthetic("elk-user"), mailboxA.address);
    expect(registered.status).toBe(303);
    expect(registered.headers.get("location")).toBe("/verify-email");

    const store = await fixtureStore();
    const user = store.users.find((row) => row.email === mailboxA.address);
    const verification = store.verifications.find((row) => row.userId === user?.id);
    expect(verification?.kind).toBe("link");
    mailedLinkSha = sha256(`${FIXTURE_ORIGIN}/verify?token=${encodeURIComponent(verification!.token!)}`);
    const delivered = mail.oracle();
    expect(delivered.smtp.messagesAccepted).toBe(1);
    expect(delivered.smtp.deliveriesPerRecipient[oracleKey(mailboxA.address)]).toBe(1);
    expect(delivered.mailboxes[oracleKey(mailboxA.address)]?.messages).toBe(1);

    const result = okResult(await runChild({ kind: "backend", account: account(mailboxA, "emails_a_good"), reservation: RESERVATION, sinceIso: since.toISOString(), timeoutMs: 15_000, strict: true }, pki.caCertFile));
    expect(result).toMatchObject({ kind: "link", urlSha256: mailedLinkSha, urlProtocol: "https:", urlHost: FIXTURE_HOST, urlPath: "/verify", urlQueryKeys: ["token"], recipientSha256: sha256(mailboxA.address) });

    const read = userCounts(mail.oracle(), mailboxA.address);
    expect(read.loginOk).toBeGreaterThanOrEqual(1);
    expect(read.loginFailed).toBe(0);
    expect(read.selects).toBeGreaterThanOrEqual(1);
    expect(read.searches).toBeGreaterThanOrEqual(1);
    expect(read.messagesFetched).toBeGreaterThanOrEqual(1);
    expect(mail.oracle().imap.tlsFailures).toBe(0);
  }, 90_000);

  it("the issued link is the fixture's live confirmation link: following it verifies exactly that account", async () => {
    const before = await fixtureStore();
    const user = before.users.find((row) => row.email === mailboxA.address)!;
    const token = before.verifications.find((row) => row.userId === user.id)!.token!;
    expect(sha256(`${FIXTURE_ORIGIN}/verify?token=${encodeURIComponent(token)}`)).toBe(mailedLinkSha);
    const response = await fetch(`${fixture.baseUrl}/verify?token=${encodeURIComponent(token)}`, { redirect: "manual" });
    await response.arrayBuffer();
    expect(response.status).toBe(303);
    const after = await fixtureStore();
    expect(after.users.find((row) => row.id === user.id)?.emailVerifiedAt).toEqual(expect.any(String));
  });

  it("the plain product poll (readSecret + resolveImapSettings + pollImapForSprint500Verification) reads the same link", async () => {
    const result = okResult(await runChild({ kind: "poll", account: account(mailboxA, "emails_a_good"), reservation: RESERVATION, sinceIso: since.toISOString(), timeoutMs: 15_000, pollIntervalMs: 250, strict: true }, pki.caCertFile));
    expect(result).toMatchObject({ settings: { host: MAIL_HOST, port: mail.imapPort, secure: true }, kind: "link", urlSha256: mailedLinkSha });
  }, 90_000);

  it("PlatformMailboxHealthService.probe accepts the right password and refuses a wrong one", async () => {
    expect(okResult(await runChild({ kind: "probe", account: account(mailboxA, "emails_a_good") }, pki.caCertFile))).toEqual({ probe: true });
    const before = userCounts(mail.oracle(), mailboxA.address);
    expect(okResult(await runChild({ kind: "probe", account: account(mailboxA, "emails_a_wrongpass") }, pki.caCertFile))).toEqual({ probe: false });
    const after = userCounts(mail.oracle(), mailboxA.address);
    expect(after.loginFailed).toBeGreaterThan(before.loginFailed);
    expect(after.loginOk).toBe(before.loginOk);
  }, 90_000);

  it("a wrong mailbox password never reads the mailbox: LOGIN is refused and nothing is selected, searched or fetched", async () => {
    const before = userCounts(mail.oracle(), mailboxA.address);
    const result = okResult(await runChild({ kind: "poll", account: account(mailboxA, "emails_a_wrongpass"), reservation: RESERVATION, sinceIso: since.toISOString(), timeoutMs: 6_000, pollIntervalMs: 250, strict: true }, pki.caCertFile));
    // W3 F1 (integrated by the lead): this server answers NO [AUTHENTICATIONFAILED]; the real ImapFlow credential verdict is
    // now classified imap_auth_failed, which is terminal after two consecutive confirmations - the same shape as the TLS
    // case below. Before W3 it collapsed into the transient timeout reason imap_poll_failed.
    expect(result).toEqual({ settings: { host: MAIL_HOST, port: mail.imapPort, secure: true }, kind: "unsupported", reason: "imap_auth_failed" });
    wrongPasswordReason = String(result.reason);
    const after = userCounts(mail.oracle(), mailboxA.address);
    expect(after.loginFailed).toBeGreaterThanOrEqual(before.loginFailed + 2);
    expect(after.loginOk).toBe(before.loginOk);
    expect([after.selects, after.searches, after.messagesFetched]).toEqual([before.selects, before.searches, before.messagesFetched]);
  }, 90_000);

  // Formerly an expected failure pinning the W3 defect (a refused LOGIN reported as imap_poll_failed). With W3's F1 fix
  // integrated, the credential rejection is the asserted classification.
  it("[W3 F1 integrated] a refused mailbox login is classified imap_auth_failed, not imap_poll_failed", () => {
    expect(wrongPasswordReason).toBe("imap_auth_failed");
  });

  it.each([
    ["an unrelated synthetic CA", () => foreignPki.caCertFile],
    ["no extra CA at all", () => null],
  ])("an untrusted mail certificate (%s) is a TLS failure: imap_tls_failed and no login", async (_label, ca) => {
    const before = mail.oracle();
    const result = okResult(await runChild({ kind: "poll", account: account(mailboxA, "emails_a_good"), reservation: RESERVATION, sinceIso: since.toISOString(), timeoutMs: 8_000, pollIntervalMs: 250, strict: true }, ca()));
    expect(result).toEqual({ settings: { host: MAIL_HOST, port: mail.imapPort, secure: true }, kind: "unsupported", reason: "imap_tls_failed" });
    const after = mail.oracle();
    expect(after.imap.tlsFailures).toBeGreaterThanOrEqual(before.imap.tlsFailures + 2);
    expect(userCounts(after, mailboxA.address).loginOk).toBe(userCounts(before, mailboxA.address).loginOk);
  }, 90_000);

  it("the certificate is checked against the mail host name: the right server dialled by IP is a TLS failure", async () => {
    const result = okResult(await runChild({ kind: "poll", account: account(mailboxA, "emails_a_by_ip"), reservation: RESERVATION, sinceIso: since.toISOString(), timeoutMs: 8_000, pollIntervalMs: 250, strict: true }, pki.caCertFile));
    expect(result).toEqual({ settings: { host: "127.0.0.1", port: mail.imapPort, secure: true }, kind: "unsupported", reason: "imap_tls_failed" });
  }, 90_000);

  it("SEARCH SINCE is applied by the server: a freshness bound two days ahead fetches nothing", async () => {
    const before = userCounts(mail.oracle(), mailboxA.address);
    const future = new Date(Date.now() + 2 * 86_400_000);
    const result = okResult(await runChild({ kind: "poll", account: account(mailboxA, "emails_a_good"), reservation: RESERVATION, sinceIso: future.toISOString(), timeoutMs: 6_000, pollIntervalMs: 250, strict: true }, pki.caCertFile));
    // A server that ignored SINCE would hand the message over and the product would call it stale_message.
    expect(result).toMatchObject({ kind: "none", reason: "verification mailbox timeout:no related verification message" });
    const after = userCounts(mail.oracle(), mailboxA.address);
    expect(after.searches).toBeGreaterThan(before.searches);
    expect(after.messagesFetched).toBe(before.messagesFetched);
  }, 90_000);

  it("mail for another recipient (an alias delivered into the polled mailbox) is read but never admitted", async () => {
    const sinceB = new Date(Math.floor(Date.now() / 1000) * 1000);
    expect((await registerAtFixture(synthetic("elk-alias-user"), mailboxB.alias)).status).toBe(303);
    expect(mail.oracle().mailboxes[oracleKey(mailboxB.address)]?.messages).toBe(1);
    const before = userCounts(mail.oracle(), mailboxB.address);
    const strict = okResult(await runChild({ kind: "poll", account: account(mailboxB, "emails_b_good"), reservation: RESERVATION, sinceIso: sinceB.toISOString(), timeoutMs: 6_000, pollIntervalMs: 250, strict: true }, pki.caCertFile));
    expect(strict).toMatchObject({ kind: "none", reason: "verification mailbox timeout:no related verification message" });
    expect(strict).not.toHaveProperty("urlSha256");
    expect(userCounts(mail.oracle(), mailboxB.address).messagesFetched).toBeGreaterThan(before.messagesFetched);
    // The legacy classification names the reason, which shows the message really was fetched and compared.
    const legacy = okResult(await runChild({ kind: "poll", account: account(mailboxB, "emails_b_good"), reservation: RESERVATION, sinceIso: sinceB.toISOString(), timeoutMs: 6_000, pollIntervalMs: 250, strict: false }, pki.caCertFile));
    expect(legacy).toMatchObject({ kind: "recipient_mismatch" });
    const backend = await runChild({ kind: "backend", account: account(mailboxB, "emails_b_good"), reservation: RESERVATION, sinceIso: sinceB.toISOString(), timeoutMs: 5_000, strict: true }, pki.caCertFile);
    expect(okResult(backend)).toMatchObject({ kind: "timeout", reason: "verification mailbox timeout:no related verification message" });
  }, 120_000);
});

// W1c: the delivery scenarios the full-service negative controls use (run-scenario.sh ELK_VARIANT wrong-recipient,
// stale, ambiguous). Each one must reach the product's REAL strict candidate-route reader over verified IMAPS with the
// outcome the control relies on; a server that ignored its scenario would hand over a clean, issuable link instead.
describe("delivery scenarios of the W1c negative controls, read by the product", () => {
  async function scenarioServer(scenario: "wrong-recipient" | "backdate" | "duplicate-distinct") {
    const identity: Identity = { address: `${synthetic(`elk-${scenario}`)}@mail.veriflow.test`, password: randomBytes(18).toString("base64url") };
    const usersFile = join(work, `users-${scenario}-${randomBytes(3).toString("hex")}.json`);
    await writeFile(usersFile, JSON.stringify({ mailboxes: [{ address: identity.address, password: identity.password }] }), { mode: 0o600 });
    const server = await startSyntheticMailServer({ host: "127.0.0.1", tls: { key: await readFile(pki.leafKeyFile, "utf8"), cert: await readFile(pki.leafCertFile, "utf8") }, mailboxes: loadUsersFile(usersFile), scenario });
    const secretRef = `emails_${scenario.replace(/-/gu, "_")}_${randomBytes(3).toString("hex")}`;
    await writeSecret(secretRef, { password: identity.password, imapHost: MAIL_HOST, imapPort: server.imapPort, imapSecure: true });
    return { server, identity, secretRef };
  }
  // The fixture's own verification mail shape (apps/fixture/src/server.ts sendVerificationMessage), sent by its real
  // SMTP client; the token is synthetic and stays in this process. It is minted as the fixture mints it
  // (mintVerificationLinkToken), which clears the product's token-evidence bar for every draw; a base64url(32 bytes)
  // token is refused about 2% of the time, and then duplicate-distinct had no candidate at all (W1-FLAKE).
  const verificationMail = (to: string) => ({ from: `no-reply@${FIXTURE_HOST}`, to, subject: "Confirm your fixture account",
    body: verificationMailBody(mintVerificationLinkToken()) });
  const wholeSecond = () => new Date(Math.floor(Date.now() / 1000) * 1000);

  it("wrong-recipient: the mail lands in the polled mailbox addressed to someone else, is fetched, and is never admitted", async () => {
    const { server, identity, secretRef } = await scenarioServer("wrong-recipient");
    try {
      const sinceW = wholeSecond();
      await deliverFixtureMail(verificationMail(identity.address), { host: "127.0.0.1", port: server.smtpPort });
      const delivered = server.oracle();
      expect([delivered.scenario, delivered.scenarioApplied, delivered.scenarioMisses, delivered.smtp.messagesAccepted, delivered.smtp.deliveriesPerRecipient[oracleKey(identity.address)], delivered.mailboxes[oracleKey(identity.address)]?.messages])
        .toEqual(["wrong-recipient", 1, 0, 1, 1, 1]);
      const strict = okResult(await runChild({ kind: "backend", account: account(identity, secretRef), reservation: RESERVATION, sinceIso: sinceW.toISOString(), timeoutMs: 5_000, strict: true }, pki.caCertFile));
      expect(strict).toEqual({ kind: "timeout", reason: "verification mailbox timeout:no related verification message" });
      // The legacy classification names why: the product did fetch and compare the message.
      expect(okResult(await runChild({ kind: "poll", account: account(identity, secretRef), reservation: RESERVATION, sinceIso: sinceW.toISOString(), timeoutMs: 6_000, pollIntervalMs: 250, strict: false }, pki.caCertFile)))
        .toMatchObject({ kind: "recipient_mismatch" });
      const read = userCounts(server.oracle(), identity.address);
      expect(read.messagesFetched).toBeGreaterThanOrEqual(2);
      expect(read.loginFailed).toBe(0);
    } finally {
      await server.close();
    }
  }, 90_000);

  it("backdate: a site mail whose Date predates the freshness bound is still returned by SEARCH SINCE but is stale, never issued", async () => {
    const { server, identity, secretRef } = await scenarioServer("backdate");
    try {
      const sinceB = wholeSecond();
      await deliverFixtureMail(verificationMail(identity.address), { host: "127.0.0.1", port: server.smtpPort });
      expect([server.oracle().scenarioApplied, server.oracle().mailboxes[oracleKey(identity.address)]?.messages]).toEqual([1, 1]);
      expect(okResult(await runChild({ kind: "poll", account: account(identity, secretRef), reservation: RESERVATION, sinceIso: sinceB.toISOString(), timeoutMs: 6_000, pollIntervalMs: 250, strict: true }, pki.caCertFile)))
        .toMatchObject({ kind: "stale_message", reason: "verification message predates current submit" });
      expect(okResult(await runChild({ kind: "backend", account: account(identity, secretRef), reservation: RESERVATION, sinceIso: sinceB.toISOString(), timeoutMs: 5_000, strict: true }, pki.caCertFile)))
        .toEqual({ kind: "timeout", reason: "verification message predates current submit" });
      expect(userCounts(server.oracle(), identity.address).messagesFetched).toBeGreaterThanOrEqual(2);
    } finally {
      await server.close();
    }
  }, 90_000);

  it("duplicate-distinct: two distinct same-site links are ambiguous; the backend refuses with production_imap_ambiguous and returns no link", async () => {
    const { server, identity, secretRef } = await scenarioServer("duplicate-distinct");
    try {
      const sinceD = wholeSecond();
      await deliverFixtureMail(verificationMail(identity.address), { host: "127.0.0.1", port: server.smtpPort });
      expect([server.oracle().scenarioApplied, server.oracle().smtp.messagesAccepted, server.oracle().mailboxes[oracleKey(identity.address)]?.messages]).toEqual([1, 1, 2]);
      expect(okResult(await runChild({ kind: "poll", account: account(identity, secretRef), reservation: RESERVATION, sinceIso: sinceD.toISOString(), timeoutMs: 6_000, pollIntervalMs: 250, strict: true }, pki.caCertFile)))
        .toMatchObject({ kind: "ambiguous", reason: "more than one verification candidate" });
      const backend = await runChild({ kind: "backend", account: account(identity, secretRef), reservation: RESERVATION, sinceIso: sinceD.toISOString(), timeoutMs: 5_000, strict: true }, pki.caCertFile);
      expect(backend).toEqual({ ok: false, job: "backend", error: "production_imap_ambiguous" });
      // Only the first accepted message is altered: a later one is stored as received.
      await deliverFixtureMail(verificationMail(identity.address), { host: "127.0.0.1", port: server.smtpPort });
      expect([server.oracle().scenarioApplied, server.oracle().mailboxes[oracleKey(identity.address)]?.messages]).toEqual([1, 3]);
    } finally {
      await server.close();
    }
  }, 90_000);

  it("a scenario that cannot apply is counted as a miss and the message is stored unchanged", async () => {
    const { server, identity } = await scenarioServer("duplicate-distinct");
    try {
      await deliverFixtureMail({ from: `no-reply@${FIXTURE_HOST}`, to: identity.address, subject: "no link", body: "Nothing to confirm here." }, { host: "127.0.0.1", port: server.smtpPort });
      expect([server.oracle().scenarioApplied, server.oracle().scenarioMisses, server.oracle().mailboxes[oracleKey(identity.address)]?.messages]).toEqual([0, 1, 1]);
    } finally {
      await server.close();
    }
  });
});

// W1-FLAKE: the duplicate-distinct copy must be a credible second candidate for EVERY token, not for most. The copy's
// token used to be a fresh random draw, and about 2% of draws were refused as token evidence by the product
// (isCandidateRouteSecretValue: a lower-case run of 8, word dominance or word pieces), so the copy was no candidate and
// the product issued the original link. These checks run the scenario's own copy step and the product's real strict
// classifier over many deterministically seeded tokens; no server, no network.
describe("duplicate-distinct copy: a credible original always yields two distinct candidates (unit)", () => {
  const seeded = (seed: string) => {
    let counter = 0;
    let pool = Buffer.alloc(0);
    const bytes = (count: number) => {
      while (pool.length < count) pool = Buffer.concat([pool, createHash("sha256").update(`${seed}:${counter++}`).digest()]);
      const out = Buffer.from(pool.subarray(0, count));
      pool = pool.subarray(count);
      return out;
    };
    return { bytes, pick: (max: number) => bytes(6).readUIntBE(0, 6) % max };
  };
  const at = new Date("2026-11-03T10:00:01Z");
  const to = "elk-duplicate-unit@mail.veriflow.test";
  // The bytes the synthetic server stores for the fixture's mail (deliverFixtureMail's DATA, CRLF lines).
  const rawMail = (token: string) => Buffer.from([`From: no-reply@${FIXTURE_HOST}`, `To: ${to}`, "Subject: Confirm your fixture account",
    `Date: ${at.toUTCString()}`, `Message-ID: <${sha256(token).slice(0, 24)}@${FIXTURE_HOST}>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "",
    ...verificationMailBody(token).split("\n"), ""].join("\r\n"), "latin1");
  const { simpleParser } = createRequire(join(API_DIR, "package.json"))("mailparser") as { simpleParser(source: Buffer): Promise<{ from?: { text?: string }; to?: { text?: string } | Array<{ text?: string }>; subject?: string; date?: Date; messageId?: string; text?: string; html?: string | false }> };
  // As the product's reader maps a fetched message (findVerificationOnce).
  const snapshot = async (raw: Buffer): Promise<Sprint500VerificationMessage> => {
    const parsed = await simpleParser(raw);
    return { from: parsed.from?.text ?? "", to: Array.isArray(parsed.to) ? parsed.to.map((item) => item.text ?? "").filter(Boolean).join(", ") : parsed.to?.text ?? "",
      subject: parsed.subject ?? "", date: parsed.date ?? null, messageId: parsed.messageId ?? "", body: [parsed.text, parsed.html].filter(Boolean).join("\n") };
  };
  const classifyStrict = (messages: Sprint500VerificationMessage[]) => classifySprint500VerificationMessages(messages,
    { expectedRecipient: to, domain: FIXTURE_HOST, since: new Date(at.getTime() - 1000), allowedHosts: [FIXTURE_HOST], strictCandidateRules: true });
  const classifyScenario = async (token: string) => {
    const copies = applyScenario("duplicate-distinct", rawMail(token), at);
    expect(copies).toHaveLength(2);
    return classifyStrict(await Promise.all(copies!.map(snapshot)));
  };
  /** The product's answer for the original mail alone: is its link a candidate at all? */
  const originalAlone = async (token: string) => classifyStrict([await snapshot(rawMail(token))]);
  const AMBIGUOUS = { kind: "ambiguous", reason: "more than one verification candidate" };

  it("the scenario's copy step on 2,000 seeded fixture tokens is ambiguous every time, through the real parser and classifier", async () => {
    const { pick } = seeded("w1-flake-fixture-raw");
    const outcomes = new Map<string, number>();
    for (let index = 0; index < 2_000; index += 1) {
      const result = await classifyScenario(mintVerificationLinkToken(pick));
      const key = JSON.stringify(result.kind === "ambiguous" ? result : { kind: result.kind });
      outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
    }
    expect(Object.fromEntries(outcomes)).toEqual({ [JSON.stringify(AMBIGUOUS)]: 2_000 });
  }, 120_000);

  it("the forged token differs only in its digits and keeps the product's token-evidence answer, for 20,000 seeded fixture and 20,000 base64url tokens", () => {
    const { pick, bytes } = seeded("w1-flake-forge-invariance");
    const defects: string[] = [];
    let refusedOriginals = 0;
    let digitless = 0;
    for (let index = 0; index < 40_000; index += 1) {
      const original = index % 2 ? bytes(32).toString("base64url") : mintVerificationLinkToken(pick);
      const forged = forgeDuplicateToken(original);
      if (forged === null) { digitless += 1; if (/[1-9]/u.test(original)) defects.push(original); continue; }
      const credible = isCandidateRouteSecretValue(original);
      if (!credible) refusedOriginals += 1;
      if (forged === original || forged.replace(/[0-9]/gu, "#") !== original.replace(/[0-9]/gu, "#") || isCandidateRouteSecretValue(forged) !== credible) defects.push(original);
    }
    expect(defects).toEqual([]);
    // The base64url half does contain originals the product refuses (so the invariance is exercised both ways) and a
    // few without a digit 1-9 (a counted miss); the fixture half has neither (mintVerificationLinkToken: ten digits).
    expect(refusedOriginals).toBeGreaterThan(0);
    expect(digitless).toBeLessThan(200);
  });

  it("over 1,000 seeded base64url originals the copy is a candidate exactly when the original is: ambiguous, or no link at all", async () => {
    const { bytes } = seeded("w1-flake-base64url-raw");
    const tally = { ambiguous: 0, neither: 0, miss: 0 };
    for (let index = 0; index < 1_000; index += 1) {
      const original = bytes(32).toString("base64url");
      if (forgeDuplicateToken(original) === null) { tally.miss += 1; continue; }
      const alone = await originalAlone(original);
      const result = await classifyScenario(original);
      if (alone.kind === "link") { tally.ambiguous += 1; expect(result).toEqual(AMBIGUOUS); }
      else { tally.neither += 1; expect(result).toEqual(alone); }
    }
    expect(tally.ambiguous).toBeGreaterThan(900);
    expect(tally.neither).toBeGreaterThan(0);
  }, 120_000);

  it("an original the product reads as a password-reset link (\"reset\" inside the token) yields no link, never the copy's", async () => {
    // A forge that rewrites letters (the former random redraw, or a letter substitution) drops the word, and the copy's
    // link is then issued alone.
    const original = "Q9x0T5h2W8n4Z6resetK3mXp7";
    expect(isCandidateRouteSecretValue(original)).toBe(true);
    expect((await originalAlone(original)).kind).toBe("unsupported");
    expect(forgeDuplicateToken(original)).toBe("Q1x0T6h3W9n5Z7resetK4mXp8");
    expect(await classifyScenario(original)).toEqual(await originalAlone(original));
  });

  it("a token without a digit 1-9 outside a percent escape is a counted miss, never an identical copy", () => {
    expect(forgeDuplicateToken("aeAEI0_-aeAEI0_-")).toBeNull();
    expect(forgeDuplicateToken("abcd%2F%3Aefgh")).toBeNull();
    expect(applyScenario("duplicate-distinct", rawMail("aeAEI0_-aeAEI0_-"), at)).toBeNull();
  });
});

describe("synthetic mail server protocol bounds and privacy", () => {
  it("refuses unknown recipients, over-long lines and commands before authentication", async () => {
    const smtp = await converse(connectTcp(mail.smtpPort, "127.0.0.1"), ["EHLO t.test", "MAIL FROM:<x@fixture.example.test>", "RCPT TO:<nobody@mail.veriflow.test>", "QUIT"]);
    expect(/^550 5\.1\.1/mu.test(smtp)).toBe(true);
    const longLine = await converse(connectTcp(mail.smtpPort, "127.0.0.1"), [`EHLO ${"a".repeat(5000)}`]);
    expect(/^500 5\.5\.6 line too long/mu.test(longLine)).toBe(true);
    const imap = await converse(connectTls({ port: mail.imapPort, host: "127.0.0.1", servername: MAIL_HOST, ca: await readFile(pki.caCertFile, "utf8") }), ["a1 SELECT INBOX", "a2 LOGOUT"]);
    expect(/^a1 BAD command not valid before authentication/mu.test(imap)).toBe(true);
    const literal = await converse(connectTls({ port: mail.imapPort, host: "127.0.0.1", servername: MAIL_HOST, ca: await readFile(pki.caCertFile, "utf8") }), ["a1 LOGIN {999999999}"]);
    expect(/^\* BYE literal too large/mu.test(literal)).toBe(true);
  }, 30_000);

  it("accepts LOGIN with literal strings and serves UID SEARCH SINCE / UID FETCH BODY.PEEK[] in the legacy reader's form", async () => {
    const address = Buffer.from(mailboxA.address);
    const password = Buffer.from(mailboxA.password);
    const socket = connectTls({ port: mail.imapPort, host: "127.0.0.1", servername: MAIL_HOST, ca: await readFile(pki.caCertFile, "utf8") });
    const transcript = await converse(socket, [
      `a1 LOGIN {${address.length}}`, `${mailboxA.address} {${password.length}}`, mailboxA.password,
      "a2 LIST \"\" \"*\"", "a3 SELECT \"INBOX\"", `a4 UID SEARCH SINCE ${imapDate(since)}`, "a5 UID FETCH 1 (BODY.PEEK[])", "a6 LOGOUT",
    ], { waitForContinuation: true });
    // Boolean checks only: the transcript holds the mailed link, which must never reach a failure message.
    const has = (pattern: RegExp) => pattern.test(transcript);
    expect([
      has(/^a1 OK/mu),
      has(/^\* LIST \(\\HasNoChildren\) "\/" INBOX$/mu),
      has(/^\* 1 EXISTS$/mu),
      has(/^\* SEARCH 1$/mu),
      has(/^\* 1 FETCH \(UID 1 BODY\[\] \{\d+\}$/mu),
      transcript.includes(`To: ${mailboxA.address}`),
      has(/^a6 OK LOGOUT completed/mu),
    ]).toEqual([true, true, true, true, true, true, true]);
  }, 30_000);

  it("a 'drop' scenario accepts mail at SMTP and stores nothing (counted as dropped)", async () => {
    const usersFile = join(work, "users-drop.json");
    await writeFile(usersFile, JSON.stringify({ mailboxes: [{ address: mailboxA.address, password: mailboxA.password }] }), { mode: 0o600 });
    const dropping = await startSyntheticMailServer({ tls: { key: await readFile(pki.leafKeyFile, "utf8"), cert: await readFile(pki.leafCertFile, "utf8") }, mailboxes: loadUsersFile(usersFile), scenario: "drop" });
    try {
      await deliverFixtureMail({ from: `no-reply@${FIXTURE_HOST}`, to: mailboxA.address, subject: "Confirm your fixture account", body: "Confirm your address." }, { host: "127.0.0.1", port: dropping.smtpPort });
      const oracle = dropping.oracle();
      expect([oracle.smtp.messagesAccepted, oracle.smtp.messagesDropped, oracle.mailboxes[oracleKey(mailboxA.address)]?.messages]).toEqual([0, 1, 0]);
    } finally {
      await dropping.close();
    }
  });

  it("keeps SMTP transparent: a dot-stuffed body line from the fixture client is served unstuffed (RFC 5321 4.5.2)", async () => {
    const usersFile = join(work, "users-dot.json");
    await writeFile(usersFile, JSON.stringify({ mailboxes: [{ address: mailboxA.address, password: mailboxA.password }] }), { mode: 0o600 });
    const ca = await readFile(pki.caCertFile, "utf8");
    const server = await startSyntheticMailServer({ tls: { key: await readFile(pki.leafKeyFile, "utf8"), cert: await readFile(pki.leafCertFile, "utf8") }, mailboxes: loadUsersFile(usersFile) });
    try {
      await deliverFixtureMail({ from: `no-reply@${FIXTURE_HOST}`, to: mailboxA.address, subject: "dots", body: "first\n.leading-dot line\n..two dots\nlast" }, { host: "127.0.0.1", port: server.smtpPort });
      const transcript = await converse(connectTls({ port: server.imapPort, host: "127.0.0.1", servername: MAIL_HOST, ca }), [
        `a1 LOGIN "${mailboxA.address}" "${mailboxA.password}"`, "a2 SELECT INBOX", "a3 FETCH 1 (BODY.PEEK[])", "a4 LOGOUT",
      ]);
      expect([
        transcript.includes("\r\nfirst\r\n.leading-dot line\r\n..two dots\r\nlast\r\n"),
        transcript.includes("\r\n..leading-dot line\r\n"),
        /^a4 OK LOGOUT completed/mu.test(transcript),
      ]).toEqual([true, false, true]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("refuses a users file readable by group or others", async () => {
    const loose = join(work, "users-loose.json");
    await writeFile(loose, JSON.stringify({ mailboxes: [{ address: "x@mail.veriflow.test", password: "p".repeat(16) }] }), { mode: 0o644 });
    await chmod(loose, 0o644);
    expect(() => loadUsersFile(loose)).toThrow(/MAIL_USERS_FILE_MODE/u);
  });

  it("the oracle file holds counts only: no address, password, token or link", async () => {
    await new Promise((done) => setTimeout(done, 100));
    const text = await readFile(join(work, "oracle.json"), "utf8");
    const store = await fixtureStore();
    const secrets = [mailboxA.address, mailboxA.password, mailboxB.address, mailboxB.alias, mailboxB.password, FIXTURE_HOST, "verify?token", ...store.verifications.map((row) => row.token ?? "").filter(Boolean)];
    for (const secret of secrets) expect(text.includes(secret)).toBe(false);
    const oracle = JSON.parse(text) as MailOracle;
    expect(oracle).toMatchObject({ schema: "veriflow-synthetic-mail-oracle/v1", synthetic: true, scenario: "normal" });
    for (const key of [...Object.keys(oracle.imap.perUser), ...Object.keys(oracle.smtp.deliveriesPerRecipient), ...Object.keys(oracle.mailboxes)]) expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(oracle.smtp.messagesAccepted).toBe(2);
  });
});

function imapDate(date: Date) {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${date.getUTCDate()}-${months[date.getUTCMonth()]}-${date.getUTCFullYear()}`;
}

/** Writes lines one at a time (each after the previous reply, or after a "+" continuation) and returns the transcript.
 * Used only for protocol-level checks; it never prints anything. */
function converse(socket: import("node:net").Socket, lines: string[], options: { waitForContinuation?: boolean } = {}): Promise<string> {
  return new Promise((done, fail) => {
    let transcript = "";
    let index = 0;
    const timer = setTimeout(() => { socket.destroy(); done(transcript); }, 8_000);
    socket.on("error", (error) => { clearTimeout(timer); if (transcript) done(transcript); else fail(error); });
    socket.on("close", () => { clearTimeout(timer); done(transcript); });
    socket.on("data", (chunk) => {
      transcript += chunk.toString("latin1");
      if (!/\r\n$/u.test(transcript)) return;
      const lastLine = transcript.trimEnd().split("\r\n").pop() ?? "";
      const ready = index === 0 || (options.waitForContinuation && lastLine.startsWith("+")) || /^(?:\d{3} |[a-z]\d+ (?:OK|NO|BAD))/u.test(lastLine);
      if (ready && index < lines.length) socket.write(`${lines[index++]}\r\n`);
    });
  });
}
