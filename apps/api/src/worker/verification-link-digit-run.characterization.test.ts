import { describe, expect, it } from "vitest";
import { extractEmailVerificationCode } from "@veriflow/shared";
import { classifySprint500VerificationMessages } from "./sprint500-email-activation.service";

/**
 * Characterization (W3-CLASSIFIER): how ONE related verification mail is classified when digit runs sit inside its
 * activation URL, on both classifiers. These assertions pin TODAY's outcomes; they are not a statement of intent.
 *
 * - Legacy (KNOWN route, strictCandidateRules absent/false): the code reader extractEmailVerificationCode runs over
 *   `subject\nbody` with only HTML tags removed, so a 4-8 digit run inside a visible URL that is within 80 non-digit
 *   characters of a keyword (verify, confirm, activation, code, ...) is read as a code. One URL plus that "code" is
 *   returned as ambiguous ("multiple verification artifacts in one message"). Cases marked [hazard].
 * - Candidate (vNext CANDIDATE route, strictCandidateRules: true): codes are read only from prose with links, addresses
 *   and host names removed and only next to a code label (code/OTP/PIN/...), so digits inside the URL never count.
 *
 * Synthetic fixture mail only: hosts, addresses, ids, tokens and codes are made up.
 */
const since = new Date("2026-10-24T12:00:00.000Z");
const recipient = "bound-recipient@mail.test";
const domain = "site.test";
/** An opaque token the candidate route accepts as token evidence (same shape as the existing candidate-route tests). */
const LONG = "vrf_Q7xK2m9VbT4pLz8RwN3c_site";
const CONFIRM_SUBJECT = "Confirm your e-mail address";

const mail = (subject: string, body: string) => ({
  to: `Bound <${recipient}>`, from: "Site <noreply@site.test>", subject, date: new Date(since.getTime() + 5_000), messageId: "<m-1@site.test>", body,
});
const legacy = (subject: string, body: string) => classifySprint500VerificationMessages([mail(subject, body)], { expectedRecipient: recipient, domain, since });
const candidate = (subject: string, body: string) => classifySprint500VerificationMessages([mail(subject, body)], { expectedRecipient: recipient, domain, since, strictCandidateRules: true });

const AMBIGUOUS = { kind: "ambiguous", reason: "multiple verification artifacts in one message" } as const;
const UNSUPPORTED = { kind: "unsupported", reason: "related message has no supported link or code" } as const;
const NONE = { kind: "none", reason: "no related verification message" } as const;
const link = (url: string) => ({ kind: "link", url });
const code = (value: string) => ({ kind: "code", code: value });

type Expected = typeof AMBIGUOUS | typeof UNSUPPORTED | typeof NONE | ReturnType<typeof link> | ReturnType<typeof code>;
type Case = {
  title: string;
  subject: string;
  body: string;
  legacy: Expected;
  candidate: Expected;
  /** What extractEmailVerificationCode reads from `subject\nbody` today (the legacy code reader's input). */
  legacyCodeReader: ReturnType<typeof extractEmailVerificationCode>;
};

const cases: Case[] = [
  // Link-only mails whose URL carries a numeric id.
  {
    title: "[hazard] plain text, query uid of 6 digits after 'verify', short token: legacy ambiguous, candidate unsupported (token too short)",
    subject: CONFIRM_SUBJECT, body: "Please verify your e-mail: https://site.test/verify?uid=123456&token=AbCdEf",
    legacy: AMBIGUOUS, candidate: UNSUPPORTED, legacyCodeReader: { kind: "code", value: "123456" },
  },
  {
    title: "[hazard] plain text, query uid of 6 digits, opaque token: legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/verify?uid=123456&token=${LONG}`,
    legacy: AMBIGUOUS, candidate: link(`https://site.test/verify?uid=123456&token=${LONG}`), legacyCodeReader: { kind: "code", value: "123456" },
  },
  {
    title: "[hazard] plain text, path id of 5 digits after /verify/, short path token: legacy ambiguous, candidate unsupported",
    subject: CONFIRM_SUBJECT, body: "Please verify your e-mail: https://site.test/account/verify/48213/AbCdEfGh",
    legacy: AMBIGUOUS, candidate: UNSUPPORTED, legacyCodeReader: { kind: "code", value: "48213" },
  },
  {
    title: "[hazard] plain text, path id of 5 digits, opaque path token: legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: "Please verify your e-mail: https://site.test/account/verify/48213/Zq7Lm2XvR9bT4kWp8NcY3dHs6FgJ1aQe",
    legacy: AMBIGUOUS, candidate: link("https://site.test/account/verify/48213/Zq7Lm2XvR9bT4kWp8NcY3dHs6FgJ1aQe"), legacyCodeReader: { kind: "code", value: "48213" },
  },
  {
    title: "query uid of 3 digits (below the 4-digit floor): link on both",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/verify?uid=123&token=${LONG}`,
    legacy: link(`https://site.test/verify?uid=123&token=${LONG}`), candidate: link(`https://site.test/verify?uid=123&token=${LONG}`), legacyCodeReader: { kind: "none" },
  },
  {
    title: "[hazard] query uid of 4 digits: legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/verify?uid=1234&token=${LONG}`,
    legacy: AMBIGUOUS, candidate: link(`https://site.test/verify?uid=1234&token=${LONG}`), legacyCodeReader: { kind: "code", value: "1234" },
  },
  {
    title: "[hazard] query uid of 8 digits: legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/verify?uid=12345678&token=${LONG}`,
    legacy: AMBIGUOUS, candidate: link(`https://site.test/verify?uid=12345678&token=${LONG}`), legacyCodeReader: { kind: "code", value: "12345678" },
  },
  {
    title: "query uid of 9 digits (above the 8-digit ceiling): link on both",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/verify?uid=123456789&token=${LONG}`,
    legacy: link(`https://site.test/verify?uid=123456789&token=${LONG}`), candidate: link(`https://site.test/verify?uid=123456789&token=${LONG}`), legacyCodeReader: { kind: "none" },
  },
  {
    title: "query uid of 10 digits: link on both",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/verify?uid=1234567890&token=${LONG}`,
    legacy: link(`https://site.test/verify?uid=1234567890&token=${LONG}`), candidate: link(`https://site.test/verify?uid=1234567890&token=${LONG}`), legacyCodeReader: { kind: "none" },
  },
  {
    title: "[hazard] Laravel-style signed verify URL (/email/verify/12345/<sha1>?expires=<10 digits>&signature=<hex>): legacy ambiguous, candidate link",
    subject: "Verify Email Address",
    body: "Please click the button below to verify your email address.\nhttps://site.test/email/verify/12345/88fc11cf97e83d3febdd0dd4e10901b2bdfb749d?expires=1761300000&signature=e3aabbdab5a9d63452e754fbe46a8b800115991f2f5842789272718956ce7510",
    legacy: AMBIGUOUS,
    candidate: link("https://site.test/email/verify/12345/88fc11cf97e83d3febdd0dd4e10901b2bdfb749d?expires=1761300000&signature=e3aabbdab5a9d63452e754fbe46a8b800115991f2f5842789272718956ce7510"),
    legacyCodeReader: { kind: "code", value: "12345" },
  },
  {
    title: "[hazard] 5-digit run inside a mixed-case token value (token=xY48213k...): legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: "Please verify your e-mail: https://site.test/verify?token=xY48213kLmNoPqRsTuVwZbQ",
    legacy: AMBIGUOUS, candidate: link("https://site.test/verify?token=xY48213kLmNoPqRsTuVwZbQ"), legacyCodeReader: { kind: "code", value: "48213" },
  },
  {
    title: "[hazard] year path segment before /confirm (digits read by the digits-then-keyword pattern): legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/2026/confirm?token=${LONG}`,
    legacy: AMBIGUOUS, candidate: link(`https://site.test/2026/confirm?token=${LONG}`), legacyCodeReader: { kind: "code", value: "2026" },
  },
  {
    title: "[hazard] 4-digit port in the host (site.test:8443): legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test:8443/verify?token=${LONG}`,
    legacy: AMBIGUOUS, candidate: link(`https://site.test:8443/verify?token=${LONG}`), legacyCodeReader: { kind: "code", value: "8443" },
  },
  {
    title: "control: same link without any digit run: link on both",
    subject: CONFIRM_SUBJECT, body: `Please verify your e-mail: https://site.test/verify?token=${LONG}`,
    legacy: link(`https://site.test/verify?token=${LONG}`), candidate: link(`https://site.test/verify?token=${LONG}`), legacyCodeReader: { kind: "none" },
  },
  // Plain text vs HTML.
  {
    title: "HTML, URL only inside href (tags are stripped before code reading): link on both",
    subject: CONFIRM_SUBJECT, body: `<p>Please verify your e-mail.</p><a href="https://site.test/verify?uid=123456&amp;token=${LONG}">Verify e-mail</a>`,
    legacy: link(`https://site.test/verify?uid=123456&token=${LONG}`), candidate: link(`https://site.test/verify?uid=123456&token=${LONG}`), legacyCodeReader: { kind: "none" },
  },
  {
    title: "[hazard] HTML, URL also printed as the visible anchor text: legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT, body: `<p>Please verify your e-mail.</p><a href="https://site.test/verify?uid=123456&amp;token=${LONG}">https://site.test/verify?uid=123456&amp;token=${LONG}</a>`,
    legacy: AMBIGUOUS, candidate: link(`https://site.test/verify?uid=123456&token=${LONG}`), legacyCodeReader: { kind: "code", value: "123456" },
  },
  {
    title: "[hazard] multipart as the IMAP reader joins it (text part with the URL + HTML part with href only): legacy ambiguous, candidate link",
    subject: CONFIRM_SUBJECT,
    body: `Please verify your e-mail: https://site.test/verify?uid=123456&token=${LONG}\n<p>Please verify your e-mail.</p><a href="https://site.test/verify?uid=123456&amp;token=${LONG}">Verify e-mail</a>`,
    legacy: AMBIGUOUS, candidate: link(`https://site.test/verify?uid=123456&token=${LONG}`), legacyCodeReader: { kind: "code", value: "123456" },
  },
  // Distance from the keyword (subject without a code keyword; relatedness comes from "welcome" + the domain).
  {
    title: "digit run in the URL more than 80 non-digit characters from any keyword: legacy link, candidate none (welcome-only wording, no token evidence)",
    subject: "Welcome to site.test",
    body: "Hello and welcome aboard, your new account is nearly ready for you here at our place.\nhttps://site.test/activation?token=AbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGh&uid=48213",
    legacy: link("https://site.test/activation?token=AbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGhAbCdEfGh&uid=48213"),
    candidate: NONE, legacyCodeReader: { kind: "none" },
  },
  {
    title: "[hazard] same mail with the digit run within 80 characters of 'activation' in the path: legacy ambiguous, candidate none",
    subject: "Welcome to site.test",
    body: "Hello and welcome aboard, your new account is nearly ready for you here at our place.\nhttps://site.test/activation?token=AbCdEfGh&uid=48213",
    legacy: AMBIGUOUS, candidate: NONE, legacyCodeReader: { kind: "code", value: "48213" },
  },
  {
    title: "[hazard] 'Your code:' followed by a URL whose last segment is digits: legacy ambiguous, candidate none",
    subject: "Your account", body: "Your code: https://site.test/c/482913",
    legacy: AMBIGUOUS, candidate: NONE, legacyCodeReader: { kind: "code", value: "482913" },
  },
  // A human-readable code, with and without a link.
  {
    title: "code-only mail with a labelled code: code on both",
    subject: CONFIRM_SUBJECT, body: "Your verification code is 482913",
    legacy: code("482913"), candidate: code("482913"), legacyCodeReader: { kind: "code", value: "482913" },
  },
  {
    title: "code-only mail with 'verify' but no code label: legacy code, candidate unsupported",
    subject: CONFIRM_SUBJECT, body: "Please verify with 482913 on the site.",
    legacy: code("482913"), candidate: UNSUPPORTED, legacyCodeReader: { kind: "code", value: "482913" },
  },
  {
    title: "OTP plus a separate digit-free link: ambiguous on both (by design)",
    subject: CONFIRM_SUBJECT, body: `Your verification code is 482913. Or click https://site.test/verify?token=${LONG}`,
    legacy: AMBIGUOUS, candidate: AMBIGUOUS, legacyCodeReader: { kind: "code", value: "482913" },
  },
  {
    title: "OTP repeated in a code= link without token evidence: legacy ambiguous, candidate code",
    subject: CONFIRM_SUBJECT, body: "Your confirmation code is 482913 or click https://site.test/verify?code=482913",
    legacy: AMBIGUOUS, candidate: code("482913"), legacyCodeReader: { kind: "code", value: "482913" },
  },
  {
    title: "digit-free prose run blocked by digits inside the URL (keyword ... URL with digits ... 'ref 48213'): legacy link, candidate link",
    subject: CONFIRM_SUBJECT, body: `Please confirm via https://site.test/confirm/7?token=${LONG} - order ref 48213`,
    legacy: link(`https://site.test/confirm/7?token=${LONG}`), candidate: link(`https://site.test/confirm/7?token=${LONG}`), legacyCodeReader: { kind: "none" },
  },
];

function expectOutcome(actual: unknown, expected: Expected) {
  if (expected.kind === "link" || expected.kind === "code") expect(actual).toMatchObject(expected);
  else expect(actual).toEqual(expected);
}

describe("verification link digit runs: current classifier outcomes (characterization)", () => {
  describe.each(cases)("$title", (c) => {
    it("legacy (KNOWN route) classifier", () => expectOutcome(legacy(c.subject, c.body), c.legacy));
    it("candidate (vNext CANDIDATE route) classifier", () => expectOutcome(candidate(c.subject, c.body), c.candidate));
    it("legacy code reader input (extractEmailVerificationCode over subject + body)", () => expect(extractEmailVerificationCode(`${c.subject}\n${c.body}`)).toEqual(c.legacyCodeReader));
  });
});

/**
 * Not product behaviour: what the shared code reader returns when http(s) URLs are blanked out of its input first,
 * the shape of the narrow legacy fix discussed in the W3-CLASSIFIER report. Pins the fix's reach and its two risks.
 */
describe("narrow-fix probe: extractEmailVerificationCode over subject + body with http(s) URLs blanked (not product code)", () => {
  const withoutUrls = (subject: string, body: string) => extractEmailVerificationCode(`${subject}\n${body}`.replace(/https?:\/\/[^\s"'<>]+/gi, " "));
  it("every [hazard] case reads no code once the URL is blanked", () => {
    for (const c of cases.filter((item) => item.title.startsWith("[hazard]"))) expect([c.title, withoutUrls(c.subject, c.body)]).toEqual([c.title, { kind: "none" }]);
  });
  it("an OTP outside the link still reads (OTP + link stays ambiguous; code-only stays code)", () => {
    expect(withoutUrls(CONFIRM_SUBJECT, `Your verification code is 482913. Or click https://site.test/verify?token=${LONG}`)).toEqual({ kind: "code", value: "482913" });
    expect(withoutUrls(CONFIRM_SUBJECT, "Your verification code is 482913")).toEqual({ kind: "code", value: "482913" });
  });
  it("risk: blanking a URL can bring a keyword within reach of a later prose number (link today, ambiguous after a naive fix)", () => {
    expect(withoutUrls(CONFIRM_SUBJECT, `Please confirm via https://site.test/confirm/7?token=${LONG} - order ref 48213`)).toEqual({ kind: "code", value: "48213" });
  });
});
