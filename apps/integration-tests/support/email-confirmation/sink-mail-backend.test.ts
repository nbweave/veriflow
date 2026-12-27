import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ImapActivationWaitInput } from "../../../api/src/platform/production-mail-broker";
import { isCandidateRouteSecretValue } from "../../../api/src/worker/sprint500-email-activation.service";
import { SinkImapActivationBackend } from "./sink-mail-backend";
import type { SinkMessage, SmtpSink } from "./smtp-sink";

/**
 * The test ImapActivationBackend must decide exactly what the production backend decides for the same wait (review
 * finding E2E-R0-1): the production poll() prefix (timeout bound, mailbox binding, the wait's own reservation through
 * the product's reservationHosts, D2) and the classification the PRODUCT selected (strictCandidateRules only when the
 * wait asks for it). Otherwise the welcome-only, resend and D2 journeys would pass whatever the product selects.
 * Database-free: the two Prisma reads are answered by an in-memory double; the messages are raw RFC 822 bytes in the
 * fixture's own templates (support/smtp-sink.test.ts covers the SMTP conversation itself).
 */

const host = "site-sinkcheck.test";
const otherHost = "site-othersink.test";
const origin = `https://${host}`;
const recipient = "member-sinkcheck@mailbox-sinkcheck.test";
const account = { id: "email-account-sinkcheck", email: recipient, provider: "synthetic", secretRef: "synthetic-mailbox-ref:sinkcheck" };
const lifecycleId = "lifecycle-sinkcheck";

type Lifecycle = { id: string; status: string; consumedAt: Date | null; cancelledAt: Date | null; createdAt: Date; receipt: { emailAccountId: string; domain: string; allowedHosts: unknown } };

function activeLifecycle(overrides: Partial<Lifecycle> = {}, receipt: Partial<Lifecycle["receipt"]> = {}): Lifecycle {
  return { id: lifecycleId, status: "ACTIVE", consumedAt: null, cancelledAt: null, createdAt: new Date(), ...overrides, receipt: { emailAccountId: account.id, domain: host, allowedHosts: [host], ...receipt } };
}

/** The two reads the production prefix makes, answered in memory (field selection is not modelled). */
function prismaDouble(state: { account?: typeof account | null; lifecycles?: Lifecycle[] }) {
  const reads: string[] = [];
  const lifecycles = state.lifecycles ?? [activeLifecycle()];
  return {
    reads,
    client: {
      emailAccount: {
        findUnique: async (query: { where: { id: string } }) => { reads.push("emailAccount.findUnique"); const value = state.account === undefined ? account : state.account; return value && value.id === query.where.id ? { ...value } : null; },
      },
      registrationMailReservationLifecycle: {
        findUnique: async (query: { where: { id: string } }) => { reads.push("lifecycle.findUnique"); return structuredClone(lifecycles.find((item) => item.id === query.where.id) ?? null); },
        findFirst: async (query: { where: { status: string; receipt: { emailAccountId: string } } }) => {
          reads.push("lifecycle.findFirst");
          const matching = lifecycles.filter((item) => item.status === query.where.status && item.receipt.emailAccountId === query.where.receipt.emailAccountId);
          return structuredClone(matching.sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0] ?? null);
        },
      },
    },
  };
}

function rawMail(input: { subject: string; body: string; date: Date; id: string; to?: string }): SinkMessage {
  const raw = [
    `From: no-reply@${host}`, `To: ${input.to ?? recipient}`, `Subject: ${input.subject}`, `Date: ${input.date.toUTCString()}`,
    `Message-ID: <${input.id}@${host}>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", input.body.replaceAll("\n", "\r\n"), "",
  ].join("\r\n");
  return Object.freeze({ mailFrom: `no-reply@${host}`, rcptTo: Object.freeze([input.to ?? recipient]), raw: Buffer.from(raw, "utf8"), receivedAt: input.date });
}

// The fixture's own templates (apps/fixture/src/server.ts sendVerificationMessage), synthetic tokens only. The tokens have
// the fixture's own shape (mintVerificationLinkToken in apps/fixture/src/verification-token.ts: "vrf_" and ten pairs of a
// consonant and a digit, no character twice), drawn once and fixed here so the test is deterministic. LEAD DECISIONS
// sections 12-13: on the candidate route only an opaque, secret-like run is token evidence, so a word slug would make
// every link here a non-candidate (the suite pins that the fixed values qualify, below; apps/fixture/src/server.test.ts
// pins that every minted token does).
const tokens = Object.freeze({ first: "vrf_d8x5K3G0p4n6N2z9R7t1", second: "vrf_F6j0n9d1g8s4V2h3S5t7", single: "vrf_W5d0m1t3X4j9S8F2p6V7" });
const confirmBody = (token: string) => `Confirm your address to finish signing up:\n\n${origin}/verify?token=${token}\n\nThis link expires shortly.`;
const welcomeOnlyBody = `Welcome to ${host}! Your account has been created.\n\nVisit ${origin}/ to get started.\n\nUnsubscribe: ${origin}/unsubscribe`;
const resendMessages = () => [
  rawMail({ subject: "Confirm your fixture account", body: confirmBody(tokens.first), date: new Date(Date.now() - 30_000), id: "first" }),
  rawMail({ subject: "Confirm your fixture account", body: confirmBody(tokens.second), date: new Date(Date.now() - 10_000), id: "second" }),
];
const welcomeOnlyMessages = () => [rawMail({ subject: `Welcome to ${host}`, body: welcomeOnlyBody, date: new Date(Date.now() - 10_000), id: "welcome" })];
const singleLinkMessages = () => [rawMail({ subject: "Confirm your fixture account", body: confirmBody(tokens.single), date: new Date(Date.now() - 10_000), id: "single" })];

function sinkOf(messages: SinkMessage[]): SmtpSink {
  return Object.freeze({ port: 0, messages: () => [...messages], close: async () => undefined });
}

function backendFor(messages: SinkMessage[], state: Parameters<typeof prismaDouble>[0] = {}, domainRule: "d2" | "base" = "d2") {
  const prisma = prismaDouble(state);
  const backend = new SinkImapActivationBackend(prisma.client as never, sinkOf(messages), { passCapMs: 600, domainRule });
  return { backend, reads: prisma.reads };
}

function waitInput(overrides: Partial<ImapActivationWaitInput> = {}): ImapActivationWaitInput {
  return {
    mailbox: { id: account.id, recipient, provider: "synthetic" },
    since: new Date(Date.now() - 60_000),
    timeoutMs: 5_000,
    reservation: { lifecycleId, domain: host, allowedHosts: [host] },
    ...overrides,
  };
}

/** A result or refusal as kind/host/code only: an assertion failure never prints a mailed link or token. */
async function outcome(backend: SinkImapActivationBackend, input: ImapActivationWaitInput) {
  try {
    const result = await backend.waitForVerification(input);
    return result.kind === "link" ? { kind: "link", host: new URL(result.url).hostname } : { kind: result.kind };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : "non-error" };
  }
}

describe("test ImapActivationBackend over the loopback SMTP sink: the product decides the classification (E2E-R0-1)", () => {
  it("mails synthetic tokens the candidate route accepts as token evidence (LEAD DECISIONS section 12)", () => {
    // Precondition of the cases below: if this fails, the product's token rule changed and the links here are no longer
    // candidates; choose new opaque synthetic tokens rather than weakening an expectation.
    for (const token of Object.values(tokens)) expect(isCandidateRouteSecretValue(token)).toBe(true);
  });

  it("classifies a resend with the candidate-route rules only when the wait asks for them, and with today's rules otherwise", async () => {
    const strict = backendFor(resendMessages());
    expect(await outcome(strict.backend, waitInput({ strictCandidateRules: true }))).toEqual({ refused: "production_imap_ambiguous" });
    const base = backendFor(resendMessages());
    // Today's rules pick the newest link: a product that stops selecting the candidate route issues it.
    expect(await outcome(base.backend, waitInput())).toEqual({ kind: "link", host });
    expect(await outcome(base.backend, waitInput({ strictCandidateRules: false }))).toEqual({ kind: "link", host });
    expect(strict.backend.waits.map((wait) => [wait.strictCandidateRules, wait.outcome])).toEqual([[true, "ambiguous"]]);
    expect(base.backend.waits.map((wait) => [wait.strictCandidateRules, wait.outcome])).toEqual([[false, "link"], [false, "link"]]);
    expect(base.backend.polls.map((poll) => poll.strict)).toEqual([false, false]);
  });

  it("finds no candidate in a welcome-only mail on the candidate route, while today's rules issue its home link (D5)", async () => {
    const strict = backendFor(welcomeOnlyMessages());
    expect(await outcome(strict.backend, waitInput({ strictCandidateRules: true }))).toEqual({ kind: "timeout" });
    const base = backendFor(welcomeOnlyMessages());
    expect(await outcome(base.backend, waitInput())).toEqual({ kind: "link", host });
    expect(strict.backend.waits.map((wait) => [wait.strictCandidateRules, wait.outcome])).toEqual([[true, "none"]]);
  });

  it("returns the single verification link on the candidate route", async () => {
    const { backend } = backendFor(singleLinkMessages());
    expect(await outcome(backend, waitInput({ strictCandidateRules: true }))).toEqual({ kind: "link", host });
    expect(backend.waits).toEqual([{ strictCandidateRules: true, reservationLifecycleId: lifecycleId, timeoutMs: 5_000, domain: host, outcome: "link" }]);
    const recorded = JSON.stringify([backend.waits, backend.polls]);
    expect(recorded).not.toMatch(/token|verify|vrf_/u);
    for (const token of Object.values(tokens)) expect(recorded).not.toContain(token);
  });
});

describe("test ImapActivationBackend over the loopback SMTP sink: the production poll prefix runs before any mailbox read (E2E-R0-1)", () => {
  it.each([4_999, 120_001, 5_000.5, Number.NaN])("refuses timeoutMs %s with the production bound, reading nothing", async (timeoutMs) => {
    const { backend, reads } = backendFor(singleLinkMessages());
    expect(await outcome(backend, waitInput({ timeoutMs, strictCandidateRules: true }))).toEqual({ refused: "production_imap_timeout_invalid" });
    expect(reads).toEqual([]);
    expect(backend.polls).toEqual([]);
    expect(backend.waits.map((wait) => wait.outcome)).toEqual(["refused:production_imap_timeout_invalid"]);
  });

  it.each([
    ["an unknown mailbox", { account: null }],
    ["a mailbox without a secret reference", { account: { ...account, secretRef: "" } }],
    ["a mailbox whose address is not the wait's recipient", { account: { ...account, email: "member-other@mailbox-sinkcheck.test" } }],
  ])("refuses %s with the production mailbox binding check", async (_name, state) => {
    const { backend } = backendFor(singleLinkMessages(), state as Parameters<typeof prismaDouble>[0]);
    expect(await outcome(backend, waitInput({ strictCandidateRules: true }))).toEqual({ refused: "production_imap_mailbox_binding_invalid" });
    expect(backend.polls).toEqual([]);
  });
});

describe("test ImapActivationBackend over the loopback SMTP sink: the wait polls only through its own reservation (D2, E2E-R0-1)", () => {
  it("refuses a wait without a reservation: there is no harness default domain", async () => {
    const { backend } = backendFor(singleLinkMessages());
    expect(await outcome(backend, waitInput({ reservation: undefined, strictCandidateRules: true }))).toEqual({ refused: "production_imap_domain_binding_invalid" });
    expect(backend.polls).toEqual([]);
    expect(backend.waits).toEqual([{ strictCandidateRules: true, reservationLifecycleId: null, timeoutMs: 5_000, domain: null, outcome: "refused:production_imap_domain_binding_invalid" }]);
  });

  it.each([
    ["a consumed lifecycle", [activeLifecycle({ status: "CONSUMED", consumedAt: new Date() })], undefined],
    ["a cancelled lifecycle", [activeLifecycle({ cancelledAt: new Date() })], undefined],
    ["another mailbox's lifecycle", [activeLifecycle({}, { emailAccountId: "email-account-other" })], undefined],
    ["a lifecycle of another domain", [activeLifecycle({}, { domain: otherHost, allowedHosts: [otherHost] })], undefined],
    ["a wait that asks for a host its receipt does not allow", [activeLifecycle()], { lifecycleId, domain: host, allowedHosts: [host, otherHost] }],
    ["an unknown lifecycle", [], undefined],
  ] as const)("refuses %s with the product's EMAIL_VERIFICATION_RESERVATION_INVALID", async (_name, lifecycles, reservation) => {
    const { backend } = backendFor(singleLinkMessages(), { lifecycles: [...lifecycles] });
    expect(await outcome(backend, waitInput({ strictCandidateRules: true, ...(reservation ? { reservation } : {}) }))).toEqual({ refused: "EMAIL_VERIFICATION_RESERVATION_INVALID" });
    expect(backend.polls).toEqual([]);
  });

  it("classifies with the domain of the wait's own reservation receipt", async () => {
    // A link of host X cannot be a candidate for a reservation of host Y: the domain is the receipt's, not the mail's.
    const lifecycle = activeLifecycle({}, { domain: otherHost, allowedHosts: [otherHost] });
    const { backend } = backendFor(singleLinkMessages(), { lifecycles: [lifecycle] });
    expect(await outcome(backend, waitInput({ strictCandidateRules: true, reservation: { lifecycleId, domain: otherHost, allowedHosts: [otherHost] } }))).toEqual({ kind: "timeout" });
    expect(backend.waits.map((wait) => [wait.domain, wait.outcome])).toEqual([[otherHost, "none"]]);
  });

  it("in RED-baseline mode only, resolves the domain by base 6bc1b50's rule (the mailbox's newest ACTIVE lifecycle)", async () => {
    const older = activeLifecycle({ id: "lifecycle-older", createdAt: new Date(Date.now() - 60_000) }, { domain: otherHost, allowedHosts: [otherHost] });
    const { backend, reads } = backendFor(singleLinkMessages(), { lifecycles: [older, activeLifecycle()] }, "base");
    expect(await outcome(backend, waitInput({ reservation: undefined }))).toEqual({ kind: "link", host });
    expect(reads).toEqual(["emailAccount.findUnique", "lifecycle.findFirst"]);
    const none = backendFor(singleLinkMessages(), { lifecycles: [] }, "base");
    expect(await outcome(none.backend, waitInput({ reservation: undefined }))).toEqual({ refused: "production_imap_domain_binding_invalid" });
  });
});

describe("test ImapActivationBackend: drift check against the production pass it replicates", () => {
  const trimmed = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

  it("production poll() is exactly the prefix, poll input and tail the sink replicates or declares as not run", () => {
    // If this fails, production-imap-activation-backend.ts poll() changed: make sink-mail-backend.ts follow it.
    const source = readFileSync(join(__dirname, "../../../api/src/platform/production-imap-activation-backend.ts"), "utf8");
    const body = source.match(/\n  private async poll\(input: ImapActivationWaitInput\) \{\n([\s\S]*?)\n  \}\n/u)?.[1];
    expect(trimmed(body ?? "")).toEqual([
      // Replicated by the sink, in this order.
      "if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 5_000 || input.timeoutMs > 120_000) throw new Error(\"production_imap_timeout_invalid\");",
      "// Item 11 (RULINGS.md section 4): exactly one of the activation's binding and the ordinary wait's own reservation (D2).",
      "// Both or neither is refused here, before any database lookup or mailbox read; there is no unbound poll and no",
      "// \"newest lifecycle\" lookup on any path.",
      "if (Boolean(input.binding) === Boolean(input.reservation)) throw new Error(\"production_imap_domain_binding_invalid\");",
      "const account = await this.prisma.emailAccount.findUnique({ where: { id: input.mailbox.id }, select: { id: true, email: true, provider: true, secretRef: true } });",
      "if (!account?.secretRef || account.email.trim().toLowerCase() !== input.mailbox.recipient.trim().toLowerCase()) throw new Error(\"production_imap_mailbox_binding_invalid\");",
      "const { domain, allowedHosts } = input.binding ? await this.activationHosts(account, input.binding) : await this.reservationHosts(account.id, input.reservation);",
      // Not run offline (declared): the mailbox secret read and the IMAP settings/login.
      "const access = await this.mailboxAccess(account);",
      "if (!access) throw new Error(\"production_imap_secret_unavailable\");",
      // Replicated, with the declared interval and pass-cap deviations.
      "const { result, auth } = await this.pollMailbox(account, access, { domain, allowedHosts, since: input.since, timeoutMs: input.timeoutMs, strictCandidateRules: input.strictCandidateRules });",
      // Not reachable offline: the sink never reports an IMAP authentication failure.
      "if (auth === \"CONFIRMED_LOGIN\") {",
      "return { kind: \"none\" as const, reason: \"no related verification message\" };",
      "}",
      "return result;",
    ]);
  });

  it("the production mailbox pass builds the snapshot, de-duplicates and classifies exactly as the sink's findOnce does", () => {
    const source = readFileSync(join(__dirname, "../../../api/src/worker/sprint500-email-activation.service.ts"), "utf8");
    const pass = source.match(/\nasync function findVerificationOnce\([\s\S]*?\n\}\n/u)?.[0] ?? "";
    const lines = trimmed(pass);
    for (const line of [
      "const body = [parsed.text, parsed.html].filter(Boolean).join(\"\\n\");",
      "from: parsed.from?.text ?? \"\",",
      "to: parsedAddressText(parsed.to),",
      "subject: parsed.subject ?? message.envelope?.subject ?? \"\",",
      "date: parsed.date ?? message.envelope?.date ?? null,",
      "messageId: parsed.messageId ?? \"\",",
      "const unique = [...new Map(messages.map((message) => [createHash(\"sha256\").update(`${message.messageId}|${message.date?.toISOString() ?? \"\"}|${message.subject}|${message.body}`).digest(\"hex\"), message])).values()];",
      "return classifySprint500VerificationMessages(unique, { expectedRecipient: input.account.email, domain: input.domain, since: input.since, ...(input.allowedHosts ? { allowedHosts: input.allowedHosts } : {}), ...(input.strictCandidateRules ? { strictCandidateRules: true } : {}), ...(input.loginCodeRules ? { loginCodeRules: true } : {}) });",
    ]) expect(lines).toContain(line);
  });
});
