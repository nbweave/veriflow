import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollImapForSprint500Verification, type ActivationPollInput, type ImapSettings, type Sprint500VerificationResult } from "./sprint500-email-activation.service";
import { mailWaitDiagnosticOf } from "./mail-wait-diagnostic";
import { canaries, closedLoopbackPort, rfc822, startImapStub, stubTlsMaterial, trustStubCa, type ImapStub, type ImapStubScript, type StubTlsMaterial } from "./imap-stub.test-support";

/**
 * The real ImapFlow-based verification reader (findVerificationOnce, reached through the real bounded poll loop with
 * its default findOnce) against a scripted loopback TLS IMAP stub. Synthetic identities only; nothing leaves 127.0.0.1.
 * The loop's sleep is shortened; its clock and every IMAP deadline are real.
 *
 * Each row asserts the unchanged result (kind and reason strings are compatibility surface: the reducer and the
 * worker match them) and the finite diagnostic W3 carries next to it.
 */
let material: StubTlsMaterial;
let restoreCa: () => void = () => undefined;
const stubs: ImapStub[] = [];
const secrets = canaries();
const recipient = `${secrets.localPart}@mail.test`;
const since = new Date(Date.now() - 60_000);

beforeAll(async () => {
  material = await stubTlsMaterial();
  restoreCa = trustStubCa(material.caPem);
}, 60_000);

afterAll(async () => {
  restoreCa();
  await Promise.all(stubs.map((stub) => stub.close()));
});

async function stub(script: Partial<ImapStubScript> = {}, cert: "trusted" | "wrongCa" = "trusted") {
  const started = await startImapStub(cert === "trusted" ? material.trusted : material.wrongCa, { password: secrets.password, ...script });
  stubs.push(started);
  return started;
}

/** timeoutMs 5 600 with a 300 ms pass interval: exactly two passes (a later pass needs 5 s left); 5 000: one pass. */
function poll(port: number, overrides: Partial<ActivationPollInput> = {}) {
  const settings: ImapSettings = { host: "127.0.0.1", port, secure: true };
  const input: ActivationPollInput = {
    account: { email: recipient, password: secrets.password },
    domain: "site.test",
    since,
    timeoutMs: 5_600,
    pollIntervalMs: 300,
    purpose: "activation",
    ...overrides,
  };
  return pollImapForSprint500Verification(input, settings, { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 300))) });
}

/** The result's finite diagnostic (W3), and proof that no synthetic secret value or address reaches it. */
function diagnosticOf(result: Sprint500VerificationResult) {
  const diagnostic = mailWaitDiagnosticOf(result);
  const json = JSON.stringify(diagnostic);
  for (const value of Object.values(secrets)) expect(json).not.toContain(value);
  expect(json).not.toContain("@");
  return diagnostic;
}
const evidence = (authenticated: boolean, mailboxRead: boolean) => ({ attempted: true, authenticated, mailboxRead });

const siteMail = (overrides: Partial<Parameters<typeof rfc822>[0]> = {}) => rfc822({
  from: "Site <noreply@site.test>", to: recipient, subject: "Confirm your e-mail address", date: new Date(), messageId: "<confirm@site.test>",
  body: `Please confirm your e-mail: https://site.test/verify?token=${secrets.linkToken}`, ...overrides,
});

describe("real ImapFlow reader against a scripted TLS IMAP stub", () => {
  it("F1: a LOGIN answered NO [AUTHENTICATIONFAILED] is an IMAP authentication failure, terminal after two passes", async () => {
    const server = await stub({ rejectLogins: Infinity, loginNoText: secrets.noText });
    const result = await poll(server.port);
    expect(result).toEqual({ kind: "unsupported", reason: "imap_auth_failed" });
    expect(server.logins()).toBe(2);
    expect(JSON.stringify(result)).not.toContain(secrets.noText);
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence: evidence(false, false) });
  }, 20_000);

  it.each(["AUTHORIZATIONFAILED", "EXPIRED", null] as const)("F1: a LOGIN answered NO %s (a credential rejection) is terminal imap_auth_failed after two passes", async (code) => {
    const server = await stub({ rejectLogins: Infinity, loginResponseCode: code, loginNoText: secrets.noText });
    const result = await poll(server.port);
    expect(result).toEqual({ kind: "unsupported", reason: "imap_auth_failed" });
    expect(server.logins()).toBe(2);
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence: evidence(false, false) });
  }, 20_000);

  it.each(["UNAVAILABLE", "LIMIT", "INUSE", "SERVERBUG"])("W3-fix: a LOGIN answered NO [%s] (not a credential rejection) stays the transient imap_poll_failed, never terminal auth", async (code) => {
    const server = await stub({ rejectLogins: Infinity, loginResponseCode: code, loginNoText: secrets.noText });
    const result = await poll(server.port);
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_poll_failed" });
    expect(server.logins()).toBe(2);
    expect(JSON.stringify(result)).not.toContain(secrets.noText);
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "AUTH", reason: "COMMAND_REJECTED", evidence: evidence(false, false) });
  }, 20_000);

  it.each(["bye", "close"] as const)("W3-fix: a server that closes the TLS connection while LOGIN is in flight (%s) is a network failure, not TLS and not auth", async (drop) => {
    const server = await stub({ loginDrop: drop });
    const result = await poll(server.port);
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_poll_failed" });
    expect(server.logins()).toBe(2);
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "CONNECT", reason: "NETWORK_FAILED", evidence: evidence(false, false) });
  }, 20_000);

  it("F2: a SEARCH answered BAD in every mailbox is a mailbox command failure, never 'no related verification message'", async () => {
    const server = await stub({ search: "BAD", messages: [siteMail()] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_command_failed:UID_SEARCH" });
    expect(server.commands()).toContain("SEARCH");
    expect(server.commands()).not.toContain("FETCH");
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "SEARCH", reason: "COMMAND_REJECTED", evidence: evidence(true, false) });
  }, 20_000);

  it("F2: a SEARCH answered NO is the same mailbox command failure", async () => {
    const server = await stub({ search: "NO" });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_command_failed:UID_SEARCH" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "SEARCH", reason: "COMMAND_REJECTED", evidence: evidence(true, false) });
  }, 20_000);

  it("a certificate from a CA nothing trusts is a TLS failure (verification stays on), terminal after two passes", async () => {
    const server = await stub({}, "wrongCa");
    const result = await poll(server.port);
    expect(result).toEqual({ kind: "unsupported", reason: "imap_tls_failed" });
    expect(server.logins()).toBe(0);
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "CONNECT", reason: "TLS_FAILED", evidence: evidence(false, false) });
  }, 20_000);

  it("a refused connection is a network failure, not an authentication failure", async () => {
    const result = await poll(await closedLoopbackPort(), { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_network_failed" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "CONNECT", reason: "NETWORK_FAILED", evidence: evidence(false, false) });
  }, 20_000);

  it("F3: a server that never greets is cut by the poll's own deadline; the reason keeps its LOGIN label, the stage says CONNECT", async () => {
    const server = await stub({ greeting: false });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_poll_deadline_reached:LOGIN" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "CONNECT", reason: "DEADLINE_REACHED", evidence: evidence(false, false) });
    expect(server.logins()).toBe(0);
  }, 20_000);

  it("F4: a SELECT answered NO in every mailbox keeps today's generic reason; the diagnostic keeps the stage and typed status", async () => {
    const server = await stub({ select: "NO" });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_poll_failed" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "SELECT", reason: "COMMAND_REJECTED", evidence: evidence(true, false) });
  }, 20_000);

  it("an empty mailbox read end to end is 'no related verification message', with the read demonstrated", async () => {
    const server = await stub({ messages: [] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:no related verification message" });
    expect(server.commands()).toEqual(expect.arrayContaining(["LOGIN", "SELECT", "SEARCH", "LOGOUT"]));
    expect(diagnosticOf(result)).toEqual({ resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: evidence(true, true) });
  }, 20_000);

  it("malformed message bytes are read and classified as the product classifies them (no related message)", async () => {
    const server = await stub({ messages: ["\u0000\u0001 not a mail \r\n\r\n--broken-boundary--\r\n"] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:no related verification message" });
    expect(server.commands()).toContain("FETCH");
    expect(diagnosticOf(result)).toEqual({ resultKind: "NONE", stage: "CLASSIFY", reason: "NO_RELATED_MESSAGE", evidence: evidence(true, true) });
  }, 20_000);

  it("a related message to another recipient is a recipient mismatch (legacy classification)", async () => {
    const server = await stub({ messages: [siteMail({ to: "someone-else@mail.test" })] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "recipient_mismatch", reason: "verification message recipient does not match current credential" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "RECIPIENT_MISMATCH", stage: "CLASSIFY", reason: "RECIPIENT_MISMATCH", evidence: evidence(true, true) });
  }, 20_000);

  it("a stale related message is stale", async () => {
    const server = await stub({ messages: [siteMail({ date: new Date(since.getTime() - 3_600_000) })] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "stale_message", reason: "verification message predates current submit" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "STALE_MESSAGE", stage: "CLASSIFY", reason: "STALE_MESSAGE", evidence: evidence(true, true) });
  }, 20_000);

  it("a related message without a usable link or code keeps its own kind in the diagnostic, though the reason collapses into the timeout", async () => {
    const server = await stub({ messages: [siteMail({ body: "Please confirm your e-mail address. We will send the confirmation separately." })] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:related message has no supported link or code" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "UNSUPPORTED", stage: "CLASSIFY", reason: "RELATED_UNUSABLE", evidence: evidence(true, true) });
  }, 20_000);

  it("two links in one related message are ambiguous", async () => {
    const server = await stub({ messages: [siteMail({ body: `Confirm: https://site.test/verify?token=${secrets.linkToken} or https://site.test/activate?token=${secrets.linkToken}x` })] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toEqual({ kind: "ambiguous", reason: "multiple verification artifacts in one message" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "AMBIGUOUS", stage: "CLASSIFY", reason: "MULTIPLE_ARTIFACTS", evidence: evidence(true, true) });
  }, 20_000);

  it("a fresh related message with the site's link is the link; the diagnostic claims a read, not a bound artifact", async () => {
    const server = await stub({ messages: [siteMail()] });
    const result = await poll(server.port, { timeoutMs: 5_000 });
    expect(result).toMatchObject({ kind: "link", url: `https://site.test/verify?token=${secrets.linkToken}` });
    expect(diagnosticOf(result)).toEqual({ resultKind: "LINK", stage: "CLASSIFY", reason: "UNKNOWN", evidence: evidence(true, true) });
  }, 20_000);

  it("evidence is cumulative: a pass that read the mailbox stays demonstrated when a later pass fails at LOGIN", async () => {
    const server = await stub({ messages: [], rejectFromLogin: 2 });
    const result = await poll(server.port);
    expect(server.logins()).toBe(2);
    expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_auth_failed" });
    expect(diagnosticOf(result)).toEqual({ resultKind: "FAILED", stage: "AUTH", reason: "AUTH_REJECTED", evidence: evidence(true, true) });
  }, 20_000);
});
