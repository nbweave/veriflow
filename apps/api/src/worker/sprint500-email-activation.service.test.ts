import { describe, expect, it, vi } from "vitest";
import { simpleParser } from "mailparser";
import {
  classifySprint500VerificationMessages,
  isCandidateRouteSecretValue,
  isPlausibleTimestampRun,
  extractSprint500ActivationUrl,
  extractSprint500ActivationUrls,
  extractSprint500PasswordResetUrl,
  extractSprint500PasswordResetUrls,
  fetchMessageSourcesResilient,
  pollImapForSprint500ActivationLink,
  IMAP_POLL_DEADLINE_REACHED,
  mailboxPassError,
  pollImapForSprint500Verification,
  resolveImapAuthUsername,
  resolveImapSettings,
  withImapCommandDeadline
} from "./sprint500-email-activation.service";

describe("Sprint500 typed verification mailbox classification", () => {
  const since = new Date("2026-08-12T10:00:00.000Z");
  const message = (overrides: Record<string, unknown> = {}) => ({
    to: "Bound User <bound@example.test>", from: "accounts@example.test", subject: "Verify your account", date: new Date("2026-08-12T10:00:05.000Z"), body: "", messageId: "message-1", ...overrides
  });

  it("returns a fresh exact-recipient same-site link", () => {
    expect(classifySprint500VerificationMessages([message({ body: "Open https://example.test/verify?token=opaque" })], { expectedRecipient: "bound@example.test", domain: "example.test", since })).toMatchObject({ kind: "link", url: "https://example.test/verify?token=opaque" });
  });


  it("recognizes welcome registration mail with a safe same-site completion link", () => {
    expect(classifySprint500VerificationMessages([message({
      subject: "Welcome to BlogFixtureA",
      body: "Your blog-fixture-a.example account was created. Complete registration at https://blog-fixture-a.example/members/complete?token=opaque",
    })], { expectedRecipient: "bound@example.test", domain: "blog-fixture-a.example", since })).toMatchObject({
      kind: "link",
      url: "https://blog-fixture-a.example/members/complete?token=opaque",
    });
  });

  it("recognizes validation wording before extracting a safe same-site link", () => {
    expect(classifySprint500VerificationMessages([message({
      subject: "Validate your account",
      body: "Open https://example.test/account/validation?token=opaque",
    })], { expectedRecipient: "bound@example.test", domain: "example.test", since })).toMatchObject({
      kind: "link",
      url: "https://example.test/account/validation?token=opaque",
    });
  });

  it("returns a fresh exact-recipient code without exposing the message body", () => {
    const result = classifySprint500VerificationMessages([message({ body: "Your verification code is 483921" })], { expectedRecipient: "bound@example.test", domain: "example.test", since });
    expect(result).toMatchObject({ kind: "code", code: "483921" });
    expect(result).not.toHaveProperty("body");
  });

  it.each([
    ["stale_message", message({ date: new Date("2026-08-12T09:59:59.000Z"), body: "Your verification code is 483921" })],
    ["recipient_mismatch", message({ to: "other@example.test", body: "Your verification code is 483921" })],
    ["unsafe_message", message({ body: "Verify at https://evil.test/verify?token=opaque" })]
  ])("returns %s precisely", (kind, candidate) => {
    expect(classifySprint500VerificationMessages([candidate], { expectedRecipient: "bound@example.test", domain: "example.test", since })).toMatchObject({ kind });
  });

  it("rejects equally fresh conflicting candidates as ambiguous", () => {
    expect(classifySprint500VerificationMessages([
      message({ messageId: "one", body: "Your verification code is 483921" }),
      message({ messageId: "two", body: "Your verification code is 654321" })
    ], { expectedRecipient: "bound@example.test", domain: "example.test", since })).toMatchObject({ kind: "ambiguous" });
  });
});

describe("Sprint500 candidate-route verification classification (strictCandidateRules)", () => {
  // Synthetic fixture mail only: hosts, addresses, tokens and codes are made up.
  const since = new Date("2026-10-24T12:00:00.000Z");
  const recipient = "bound-recipient@mail.test";
  const domain = "site.test";
  const at = (seconds: number) => new Date(since.getTime() + seconds * 1_000);
  const mail = (overrides: Partial<{ to: string; from: string; subject: string; date: Date | null; body: string; messageId: string }> = {}) => ({
    to: `Bound <${recipient}>`, from: "Site <noreply@site.test>", subject: "Confirm your e-mail address", date: at(5), messageId: "<site-1@site.test>", body: "", ...overrides,
  });
  const strict = (messages: ReturnType<typeof mail>[]) => classifySprint500VerificationMessages(messages, { expectedRecipient: recipient, domain, since, strictCandidateRules: true });
  const legacy = (messages: ReturnType<typeof mail>[]) => classifySprint500VerificationMessages(messages, { expectedRecipient: recipient, domain, since });
  const siteConfirm = mail({ body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
  const securityNotice = mail({ from: "Mail Provider <security@provider.example>", subject: "Security alert: new sign-in", date: at(2), messageId: "<notice@provider.example>", body: "Security notice: a new sign-in to your mailbox. Device id 482913. If this was you, no action is needed." });
  // SEC-W4-03: this site's own fresh verification mail that holds nothing the candidate route can use.
  const RELATED_UNUSABLE = { kind: "unsupported", reason: "related message has no supported link or code" };
  // Lead section 12 positives (synthetic values of real-world shapes). Laravel: /email/verify/<id>/<sha1 of the address>
  // ?expires=<unix time>&signature=<HMAC-SHA256 hex>.
  const LARAVEL_LINK = "https://site.test/email/verify/12345/88fc11cf97e83d3febdd0dd4e10901b2bdfb749d?expires=1761300000&signature=e3aabbdab5a9d63452e754fbe46a8b800115991f2f5842789272718956ce7510";
  const RANDOM_32 = "Zq7Lm2XvR9bT4kWp8NcY3dHs6FgJ1aQe";
  const HEX_40 = "3f9a1c2b7d4e8f60a1b2c3d4e5f60718293a4b5c";
  const JWT_LIKE = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI0MiIsImV4cCI6MTc2MTM4NjQwMH0.MnBlD25ophL0htudWN30Hwu6Iev2fUCH3FanXgMIqbg";

  it("ignores a provider security notice with digits before the site mail: no code is a candidate, and the site link is issued", () => {
    expect(strict([securityNotice])).toEqual({ kind: "none", reason: "no related verification message" });
    expect(strict([securityNotice, siteConfirm])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    // KNOWN keeps today's classification: the notice's digits are a code there.
    expect(legacy([securityNotice])).toMatchObject({ kind: "code", code: "482913" });
  });

  it("treats another site's confirm mail and a related mail to an alias recipient as no usable message yet", () => {
    const otherSite = mail({ from: "Other <noreply@other-site.test>", messageId: "<other@other-site.test>", body: "Please confirm your e-mail: https://other-site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_other" });
    const alias = mail({ to: "bound-recipient+alias@mail.test", messageId: "<alias@site.test>", body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_alias" });
    const catchAll = mail({ to: "anyone@mail.test", messageId: "<catch-all@site.test>", body: "Your verification code is 482913 for site.test" });
    for (const messages of [[otherSite], [alias], [catchAll], [otherSite, alias, catchAll]]) {
      expect(strict(messages)).toEqual({ kind: "none", reason: "no related verification message" });
    }
    // KNOWN keeps today's precise refusals.
    expect(legacy([otherSite])).toMatchObject({ kind: "unsafe_message" });
    expect(legacy([alias])).toMatchObject({ kind: "recipient_mismatch" });
  });

  describe("SEC-R0-03: a message is attributed only by an exact From domain or body link host", () => {
    const forumMail = mail({ from: "Forum <noreply@forum.site.test>", messageId: "<forum-1@forum.site.test>", body: "Please confirm your e-mail for forum.site.test: https://forum.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_forum" });

    it("PROBE F1: another site's confirm mail on a subdomain of the reserved domain is no usable message yet", () => {
      expect(strict([forumMail])).toEqual({ kind: "none", reason: "no related verification message" });
    });

    it("PROBE F2: this site's own confirm mail next to the subdomain site's mail is issued", () => {
      expect(strict([forumMail, siteConfirm])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    });

    it.each([
      ["a display name naming the domain", "site.test <noreply@other.example>"],
      ["a display name shaped as a site address", "\"noreply@site.test\" <noreply@other.example>"],
      ["a subdomain sender", "Forum <noreply@forum.site.test>"],
    ])("does not attribute a mail by %s", (_label, from) => {
      expect(strict([mail({ from, body: "Your verification code is 482913" })])).toEqual({ kind: "none", reason: "no related verification message" });
    });

    it("does not attribute a mail that names the domain only in its text", () => {
      expect(strict([mail({ from: "Mailer <noreply@esp.example>", body: "Thanks for joining site.test. Your verification code is 482913" })])).toEqual({ kind: "none", reason: "no related verification message" });
    });

    it("an off-site activation endpoint in mail not attributable to this site is no usable message yet (TIMEOUT), not unsafe", () => {
      const offSite = `https://id.brand-auth.example/activate?token=vrf_Q7xK2m9VbT4pLz8RwN3c_off-site&redirect_url=${encodeURIComponent("https://site.test/account/confirmed")}`;
      expect(strict([mail({ from: "Brand <noreply@brand-auth.example>", body: `Thanks for signing up at site.test. Activate your account here: ${offSite}` })]))
        .toEqual({ kind: "none", reason: "no related verification message" });
    });

    it("attributes a mail by a body link whose host is the reserved domain, whatever its sender", () => {
      expect(strict([mail({ from: "Mailer <noreply@esp.example>", body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" })]))
        .toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    });

    it("documents the residual risk (SEC-R0-04, owner sign-off): no sender authentication is read, so a forged mail is attributed", () => {
      // The snapshot carries From, To, Subject, Date, Message-ID and the body only: no DKIM, SPF or Authentication-Results.
      // Anyone who knows a reserved address and the site can mail a same-site, token-bearing link within the window;
      // it is issued, and the worker opens it once on the site's own origin. The owner option (not implemented):
      // require Authentication-Results dkim=pass aligned to the site's domain on the candidate route.
      const forged = mail({ from: "Site <noreply@site.test>", messageId: "<forged@attacker.example>", body: "Please confirm your e-mail: https://site.test/account/delete?token=vrf_Q7xK2m9VbT4pLz8RwN3c_forged&confirm=1" });
      expect(strict([forged])).toMatchObject({ kind: "link", url: "https://site.test/account/delete?token=vrf_Q7xK2m9VbT4pLz8RwN3c_forged&confirm=1" });
    });

    it("attributes a mail by a host the reservation's receipt allows, and only then", () => {
      const accounts = mail({ from: "Accounts <noreply@accounts.site.test>", body: "Please confirm your e-mail: https://accounts.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_acct" });
      expect(classifySprint500VerificationMessages([accounts], { expectedRecipient: recipient, domain, since, strictCandidateRules: true, allowedHosts: ["site.test", "accounts.site.test"] }))
        .toMatchObject({ kind: "link", url: "https://accounts.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_acct" });
      expect(strict([accounts])).toEqual({ kind: "none", reason: "no related verification message" });
    });
  });

  it("keeps a precise refusal for an unsafe verification mail attributable to this site and recipient", () => {
    expect(strict([mail({ body: "Confirm your e-mail for site.test: https://evil-mailer.example/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_off-site" })])).toMatchObject({ kind: "unsafe_message" });
  });

  it.each(["next", "redirect", "return_url"])("issues the same-site verify link itself, never the same-site %s= continuation", (parameter) => {
    const verify = `https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site&${parameter}=${encodeURIComponent("https://site.test/dashboard")}`;
    expect(strict([mail({ body: `Please confirm your e-mail: ${verify}` })])).toEqual(expect.objectContaining({ kind: "link", url: new URL(verify).toString() }));
    // KNOWN keeps today's unwrapping, which replaces the verify link by its continuation.
    expect(legacy([mail({ body: `Please confirm your e-mail: ${verify}` })])).toMatchObject({ kind: "link", url: "https://site.test/dashboard" });
  });

  it("unwraps an off-site tracker around a same-site verify link", () => {
    const tracker = `https://click.tracker.example/c?u=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}`;
    expect(strict([mail({ body: `Please confirm your e-mail: ${tracker}` })])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
  });

  describe("SEC-R0-01: an off-site URL is unwrapped only when it is a pure redirector", () => {
    // The reviewer's PROBE E table: an off-site, token-bearing verification endpoint whose redirect parameter names a
    // same-site continuation. Issuing the continuation would let the worker open a "confirmed" page while the real
    // token stays unused at the off-site endpoint (a false VERIFIED).
    it.each([
      ["redirect", "https://site.test/account/confirmed"],
      ["redirect_url", "https://site.test/registration/complete"],
      ["return_url", "https://site.test/email/verified"],
      ["next", "https://site.test/welcome?confirmed=1&token=vrf_Q7xK2m9VbT4pLz8RwN3c_cont"],
    ])("never issues the same-site %s= continuation of an off-site activation endpoint; attributable mail is unsafe", (parameter, continuation) => {
      const offSiteVerify = `https://id.brand-auth.example/activate?token=vrf_Q7xK2m9VbT4pLz8RwN3c_off-site&${parameter}=${encodeURIComponent(continuation)}`;
      const message = mail({ subject: "Activate your site.test account", body: `Thanks for signing up at site.test. Activate your account here: ${offSiteVerify}` });
      expect(strict([message])).toEqual({ kind: "unsafe_message", reason: "verification message contains no safe same-site artifact" });
      // KNOWN keeps today's unwrapping (A4): it issues the continuation. Residual on the old route, listed for owner sign-off.
      expect(legacy([message])).toMatchObject({ kind: "link", url: new URL(continuation).toString() });
    });

    it.each([
      ["a token-like path segment", `https://auth.brand.example/v/Ab12Cd34Ef56Gh78Ij90?next=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}`],
      ["a token-like parameter beside the redirect", `https://click.tracker.example/c?u=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}&sig=fixture-signature`],
      ["a long opaque parameter value", `https://click.tracker.example/c?u=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}&id=Ab12Cd34Ef56Gh78Ij90`],
      ["verification wording in another parameter", `https://click.tracker.example/c?action=confirm-email&u=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}`],
      ["a verification route in its fragment", `https://click.tracker.example/c?u=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}#/activate`],
    ])("does not unwrap an off-site wrapper that carries verification evidence of its own (%s)", (_label, wrapper) => {
      expect(strict([mail({ body: `Please confirm your e-mail: ${wrapper}` })])).toEqual({ kind: "unsafe_message", reason: "verification message contains no safe same-site artifact" });
    });

    it("reads a welcome mail whose tracker carries an opaque id around a plain site page as no usable message, not unsafe", () => {
      const tracked = (target: string) => `https://click.tracker.example/c?u=${encodeURIComponent(target)}&id=Ab12Cd34Ef56Gh78Ij90`;
      const welcome = mail({ subject: "Welcome to site.test", body: `Welcome! Your site.test account was created. Visit ${tracked("https://site.test/")} or ${tracked("https://site.test/account")}` });
      expect(strict([welcome])).toEqual({ kind: "none", reason: "no related verification message" });
      // The same opaque tracker around a verification link stays unsafe: it is this site's verify mail, refused.
      expect(strict([mail({ body: `Please confirm your e-mail: ${tracked("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}` })])).toMatchObject({ kind: "unsafe_message" });
    });

    it("still unwraps a pure tracker that carries only campaign parameters, and nested pure trackers", () => {
      const verify = "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site";
      const campaign = `https://click.tracker.example/c?utm_source=mail&utm_medium=email&u=${encodeURIComponent(verify)}`;
      const nested = `https://links.mailer.example/r?url=${encodeURIComponent(`https://click.tracker.example/c?u=${encodeURIComponent(verify)}`)}`;
      expect(strict([mail({ body: `Please confirm your e-mail: ${campaign}` })])).toMatchObject({ kind: "link", url: verify });
      expect(strict([mail({ body: `Please confirm your e-mail: ${nested}` })])).toMatchObject({ kind: "link", url: verify });
    });

    it.each([
      ["a confirmed page", "https://site.test/account/confirmed"],
      ["a confirm route", "https://site.test/welcome/confirm"],
      ["an e-mail confirm route", "https://site.test/email/confirm"],
      ["a registration-complete page", "https://site.test/registration/complete"],
      ["a token parameter shorter than six characters", "https://site.test/verify?token=abc"],
      ["a short path segment", "https://site.test/verify/abc123"],
    ])("never issues a same-site link without token evidence (%s): it is no candidate, and this site's mail is related, never missing (lead hardening b, SEC-W4-03)", (_label, link) => {
      // Nothing is issued. The mail did arrive, so the answer is "related, no supported link", not "no message".
      expect(strict([mail({ body: `Please confirm your e-mail address: ${link}` })])).toEqual(RELATED_UNUSABLE);
      const tracker = `https://click.tracker.example/c?u=${encodeURIComponent(link)}`;
      expect(strict([mail({ body: `Please confirm your e-mail address: ${tracker}` })])).toEqual(RELATED_UNUSABLE);
    });

    it.each([
      ["a token parameter", "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site"],
      ["a prefixed token parameter", "https://site.test/account/confirm?confirmation_token=vrf_Q7xK2m9VbT4pLz8RwN3c_site"],
      ["a token-like path segment", "https://site.test/confirm/Ab12Cd34Ef56Gh78Ij90"],
      ["a 40-hex hash path segment", `https://site.test/activate/${HEX_40}`],
      ["a Laravel-style signed URL", LARAVEL_LINK],
    ])("still issues a same-site verification link that carries token evidence (%s)", (_label, link) => {
      expect(strict([mail({ body: `Please confirm your e-mail address: ${link}` })])).toMatchObject({ kind: "link", url: new URL(link).toString() });
    });

    it("issues the site's own verify link when the same mail also carries an off-site activation endpoint", () => {
      const offSite = `https://id.brand-auth.example/activate?token=vrf_Q7xK2m9VbT4pLz8RwN3c_off-site&next=${encodeURIComponent("https://site.test/account/confirmed")}`;
      expect(strict([mail({ body: `Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site\nOr use our partner: ${offSite}` })]))
        .toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    });
  });

  it("issues one link for a Laravel-style signed verify URL with a numeric user id", () => {
    const laravel = LARAVEL_LINK;
    const message = mail({ subject: "Verify Email Address", body: `Please click the button below to verify your email address.\n${laravel}\nIf you did not create an account, no further action is required.` });
    expect(strict([message])).toMatchObject({ kind: "link", url: laravel });
    // Today the digits inside the link are read as a code beside the link.
    expect(legacy([message])).toMatchObject({ kind: "ambiguous" });
  });

  it("issues one candidate from a confirm mail that also carries logo, home, unsubscribe and privacy links", () => {
    const body = [
      '<a href="https://site.test/"><img src="https://site.test/static/logo.png" alt="Site"></a>',
      '<p>Please confirm your e-mail address.</p>',
      '<a href="https://site.test/account/confirm?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site">Confirm</a>',
      '<a href="https://site.test/unsubscribe?token=vrf_Q7xK2m9VbT4pLz8RwN3c_unsub">Unsubscribe</a> <a href="https://site.test/privacy">Privacy</a>',
    ].join("\n");
    expect(strict([mail({ body })])).toMatchObject({ kind: "link", url: "https://site.test/account/confirm?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
  });

  it("finds no candidate in a welcome-only mail", () => {
    const welcome = mail({ subject: "Welcome to site.test", body: "Welcome! Your site.test account was created. Visit https://site.test/ or manage it at https://site.test/account. <img src=\"https://site.test/static/logo.png\">" });
    expect(strict([welcome])).toEqual({ kind: "none", reason: "no related verification message" });
  });

  it("reads no code from a numeric fixture host or the recipient address", () => {
    const numericHost = "site-48213.test";
    const message = mail({ from: `Site <noreply@${numericHost}>`, body: `Please confirm your e-mail for ${numericHost}: https://${numericHost}/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site` });
    expect(classifySprint500VerificationMessages([message], { expectedRecipient: recipient, domain: numericHost, since, strictCandidateRules: true })).toMatchObject({ kind: "link", url: `https://${numericHost}/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site` });
  });

  it("does not issue a passwordless sign-in mail or a password-reset mail as verification", () => {
    const signIn = mail({ subject: "Your sign-in link for site.test", body: "Click to sign in to site.test: https://site.test/auth/magic?token=vrf_Q7xK2m9VbT4pLz8RwN3c_login. The link expires in 15 minutes." });
    const reset = mail({ subject: "Reset your password", body: "We received a password reset request for site.test. Reset it here: https://site.test/password/reset?token=vrf_Q7xK2m9VbT4pLz8RwN3c_reset" });
    expect(strict([signIn])).toEqual({ kind: "none", reason: "no related verification message" });
    expect(strict([reset])).toEqual({ kind: "none", reason: "no related verification message" });
    expect(strict([reset, siteConfirm])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
  });

  it("documents the limit: a sign-in mail worded and routed as a confirmation cannot be told apart", () => {
    // The classifier cannot tell this from a verification mail; the worker's before/after transition proof is the
    // backstop (a sign-in landing does not show the verified state), so the run ends uncertain, never VERIFIED.
    const confirmSignIn = mail({ subject: "Confirm it's you", body: "Confirm your sign-in to site.test: https://site.test/auth/confirm?token=vrf_Q7xK2m9VbT4pLz8RwN3c_login" });
    expect(strict([confirmSignIn])).toMatchObject({ kind: "link" });
  });

  it("does not issue a site mail whose sender Date predates the reservation's freshness bound (coverage limit)", () => {
    // A sender clock running behind makes a genuine mail look stale; it is not issued, and the wait ends without it.
    expect(strict([mail({ date: new Date(since.getTime() - 1_000) })])).toMatchObject({ kind: "stale_message" });
    expect(strict([mail({ date: null })])).toMatchObject({ kind: "stale_message" });
  });

  it("refuses more than one distinct candidate as ambiguous, whatever their dates", () => {
    const first = mail({ messageId: "<one@site.test>", date: at(5), body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_one" });
    const resend = mail({ messageId: "<two@site.test>", date: at(50), body: "Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_two" });
    expect(strict([first, resend])).toMatchObject({ kind: "ambiguous" });
    // KNOWN keeps today's newest-wins.
    expect(legacy([first, resend])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_two" });
    // The same link delivered twice is one candidate.
    expect(strict([first, { ...first, messageId: "<copy@site.test>", date: at(9) }])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_one" });
  });

  it.each([
    ["an address-like run", "a@".repeat(60_000)],
    ["a dotted run", "a.".repeat(60_000)],
    ["a repeated Russian reset stem", "восстанов".repeat(15_000)],
    ["stray angle brackets", "<".repeat(120_000)],
  ])("classifies a mail with %s in time linear in its size", (_label, filler) => {
    const started = performance.now();
    expect(strict([mail({ body: `Please confirm your e-mail: https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site ${filler}` })])).toMatchObject({ kind: "link" });
    // Measured at about 10 ms; a quadratic pattern takes tens of seconds on this input.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  describe("SEC-R0-02: a code is read only where the mail labels one, never from markup or a footer year", () => {
    const LINK = "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site";
    // One ordinary transactional confirm mail: its text part and its HTML part, joined as findVerificationOnce joins them.
    const TEXT_PART = `Hi,\n\nPlease confirm your e-mail address by opening the link below:\n${LINK}\n\nThanks,\nThe Site team`;
    const HTML_HEAD = '<!doctype html><html><head><meta charset="utf-8"><title>Confirm your e-mail address</title>'
      + "<style>body{font-family:Arial,sans-serif;color:#333333;background:#ffffff}</style></head>";
    const HTML_BODY = `<body><p>Please confirm your e-mail address.</p><p><a href="${LINK}">Confirm e-mail</a></p></body></html>`;
    const REALISTIC_HTML = [
      '<!DOCTYPE html><html lang="en"><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Confirm your e-mail address - Site 2026</title>',
      "<style type=\"text/css\">.btn{background:#1a73e8;color:#ffffff;padding:12px 24px}.muted{color:#777777;font-size:12px}</style></head>",
      '<body style="margin:0"><table width="600" cellpadding="0" cellspacing="0"><tr><td>',
      '<img src="https://site.test/static/logo.png" width="120" height="40" alt="Site">',
      "<h1>Confirm your e-mail address</h1><p>Thanks for signing up. Please confirm your e-mail address to activate your account.</p>",
      `<p><a class="btn" href="${LINK}">Confirm e-mail</a></p>`,
      '<p class="muted">&copy; 2026 Site Ltd. &middot; 1 Example Street, Springfield 12345, Exampleland. All rights reserved.</p>',
      '<p class="muted"><a href="https://site.test/unsubscribe?token=vrf_Q7xK2m9VbT4pLz8RwN3c_unsub">Unsubscribe</a> | <a href="https://site.test/privacy">Privacy</a></p>',
      "</td></tr></table></body></html>",
    ].join("\n");

    it("PROBE A: an HTML part whose <style> holds a colour such as #333333 issues the one link", () => {
      expect(strict([mail({ body: `${TEXT_PART}\n${HTML_HEAD}${HTML_BODY}` })])).toMatchObject({ kind: "link", url: LINK });
    });

    it("PROBE B: a copyright year in the footer next to the confirm sentence issues the one link", () => {
      expect(strict([mail({ body: `Please confirm your e-mail address: ${LINK}\n\n(c) 2026 Site Ltd.` })])).toMatchObject({ kind: "link", url: LINK });
    });

    it("PROBE C: a footer year beside a link that is no candidate is no OTP code either", () => {
      // No code and no link: the site's confirm mail is related but unusable (SEC-W4-03), never a code and never "no mail".
      expect(strict([mail({ body: "Please confirm your e-mail address: https://site.test/go/fixture-opaque\n\n(c) 2026 Site Ltd." })])).toEqual(RELATED_UNUSABLE);
    });

    it("PROBE D: the same mail parsed by the real mailparser (multipart/alternative) issues the one link", async () => {
      const boundary = "fixture-boundary";
      const raw = [
        "From: Site <noreply@site.test>", `To: Bound <${recipient}>`, "Subject: Confirm your e-mail address",
        `Date: ${at(5).toUTCString()}`, "Message-ID: <site-1@site.test>", "MIME-Version: 1.0",
        `Content-Type: multipart/alternative; boundary="${boundary}"`, "",
        `--${boundary}`, "Content-Type: text/plain; charset=utf-8", "", TEXT_PART, "",
        `--${boundary}`, "Content-Type: text/html; charset=utf-8", "", `${HTML_HEAD}${HTML_BODY}`, "",
        `--${boundary}--`, "",
      ].join("\r\n");
      const parsed = await simpleParser(Buffer.from(raw));
      const body = [parsed.text, parsed.html].filter(Boolean).join("\n");
      expect(strict([mail({ subject: parsed.subject ?? "", date: parsed.date ?? null, body })])).toMatchObject({ kind: "link", url: LINK });
    });

    it("a keyword only in the <title> beside digits in the <style> makes no code", () => {
      const body = `<html><head><title>Your verification code</title><style>.code{color:#123456;width:4800px}</style></head><body><p>Please confirm your e-mail address.</p><a href="${LINK}">Confirm</a></body></html>`;
      expect(strict([mail({ body })])).toMatchObject({ kind: "link", url: LINK });
    });

    it("a realistic HTML confirm mail (head, title, style, logo, footer year, postal address, unsubscribe, privacy) issues the one link", () => {
      expect(strict([mail({ body: `${TEXT_PART}\n\n(c) 2026 Site Ltd.\n${REALISTIC_HTML}` })])).toMatchObject({ kind: "link", url: LINK });
      expect(strict([mail({ body: REALISTIC_HTML })])).toMatchObject({ kind: "link", url: LINK });
    });

    it("digits near confirm or verify wording without a code label are no code", () => {
      expect(strict([mail({ body: `Please confirm your e-mail for order 48213: ${LINK}` })])).toMatchObject({ kind: "link", url: LINK });
      // An unlabelled number is no code; the site's confirm mail is related but unusable (SEC-W4-03), never "no mail".
      expect(strict([mail({ body: "Please confirm your e-mail address. Reference 482913." })])).toEqual(RELATED_UNUSABLE);
    });

    it.each([
      ["English", "Your site.test verification code is 482913", "482913"],
      ["Russian", "Ваш код подтверждения для site.test: 482913", "482913"],
      ["a one-time code after the digits", "482913 is your one-time code for site.test", "482913"],
      ["a PIN", "Use PIN 4829 to confirm your site.test e-mail", "4829"],
      ["an OTP", "site.test OTP: 48291302", "48291302"],
      ["a copyright year before the code", "Copyright 2026 Site Ltd. Your verification code is 482913", "482913"],
      ["a footer year after the code", "Your verification code is 482913.\n\n© 2026 Site Ltd. All rights reserved.", "482913"],
    ])("still reads a labelled code (%s)", (_label, body, code) => {
      expect(strict([mail({ body })])).toMatchObject({ kind: "code", code });
    });

    it.each([
      ["unclosed style openings", "<style>".repeat(30_000)],
      ["closed style blocks", "<style>a</style>".repeat(15_000)],
      ["head openings without a close", "<head><title>".repeat(15_000)],
      ["copyright marks", "(c) ".repeat(60_000)],
      ["year runs", "2026 ".repeat(40_000)],
      ["code labels", "code ".repeat(40_000)],
    ])("reads codes in time linear in the mail's size (%s)", (_label, filler) => {
      const started = performance.now();
      expect(strict([mail({ body: `Please confirm your e-mail: ${LINK} ${filler}` })])).toMatchObject({ kind: "link", url: LINK });
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  });

  it("counts a code only from a mail attributable to this site, read with links and addresses removed", () => {
    expect(strict([mail({ body: "Your site.test verification code is 482913" })])).toMatchObject({ kind: "code", code: "482913" });
    expect(strict([mail({ from: "Mailer <noreply@mailer.example>", body: "Your verification code is 482913" })])).toEqual({ kind: "none", reason: "no related verification message" });
  });

  describe("SEC-W4-03: this site's own verification mail that holds nothing usable is related, never 'no related verification message'", () => {
    // "No related verification message" starts the A2 missing-mail login probe once the VERIFY_EMAIL budget is spent; on a
    // site that allows login before verification the run would then go on to placement with the address never verified,
    // while the site's verification mail sits in the mailbox. A fresh mail to the exact recipient, attributable to this
    // site, worded as a verification, with no candidate and no unsafe link, is "related message has no supported link or
    // code" instead, the legacy wording, which never starts the probe. Nothing is issued either way.
    it.each([
      ["an ESP's opaque click tracker as the only link", "Please confirm your e-mail address: https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4\n\nThe Site team, https://site.test/"],
      ["a Django-allauth colon key", "Please confirm your e-mail address: https://site.test/accounts/confirm-email/Mg:1tS4Xe:AbCdEfGh123IjKl/"],
      ["a vBulletin activation link", "Please confirm your e-mail address to activate your account: https://site.test/register.php?a=act&u=123&i=456789"],
      ["a token-less confirm link", "Please confirm your e-mail: https://site.test/account/confirmed"],
      ["an unlabelled number", "Please confirm your e-mail address. Your confirmation number: 482913."],
    ])("reports %s as related but unusable, with nothing issued", (_label, body) => {
      expect(strict([mail({ body })])).toEqual(RELATED_UNUSABLE);
    });

    it("reads Russian verification wording the same way", () => {
      expect(strict([mail({ subject: "Подтверждение регистрации", body: "Подтвердите адрес электронной почты: https://site.test/account/confirmed" })])).toEqual(RELATED_UNUSABLE);
      expect(strict([mail({ subject: "Активация аккаунта", body: "Для активации аккаунта откройте https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4 (site.test, https://site.test/)" })])).toEqual(RELATED_UNUSABLE);
    });

    it("keeps a mail of this site without verification wording (welcome-only) as no message: the missing-mail probe stays in play", () => {
      const tracked = mail({ subject: "Welcome to site.test", body: "Welcome! Your site.test account was created. Get started: https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4" });
      expect(strict([tracked])).toEqual({ kind: "none", reason: "no related verification message" });
    });

    it("keeps verification-worded mail that is not this site's, or not to the exact recipient, as mailbox noise", () => {
      const esp = mail({ from: "Mailer <noreply@esp.example>", body: "Please confirm your e-mail address: https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4" });
      const alias = mail({ to: "bound-recipient+alias@mail.test", body: "Please confirm your e-mail: https://site.test/account/confirmed" });
      expect(strict([esp, alias])).toEqual({ kind: "none", reason: "no related verification message" });
    });

    it("never hides a usable candidate, never outranks an unsafe mail, and outranks a stale one", () => {
      const unusable = mail({ messageId: "<unusable@site.test>", body: "Please confirm your e-mail: https://site.test/account/confirmed" });
      expect(strict([unusable, siteConfirm])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
      const unsafe = mail({ messageId: "<unsafe@site.test>", body: "Confirm your e-mail for site.test: https://evil-mailer.example/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_off-site" });
      expect(strict([unusable, unsafe])).toMatchObject({ kind: "unsafe_message" });
      const stale = mail({ messageId: "<stale@site.test>", date: new Date(since.getTime() - 1_000) });
      expect(strict([stale, unusable])).toEqual(RELATED_UNUSABLE);
    });

    it("keeps a sign-in or password-reset mail without verification wording as no message", () => {
      const signIn = mail({ subject: "Your sign-in link for site.test", body: "Click to sign in to site.test: https://click.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4" });
      expect(strict([signIn])).toEqual({ kind: "none", reason: "no related verification message" });
    });
  });

  describe("SEC-W4-02: token evidence is the shape of a server-side secret, not a token-like name", () => {
    // Each of these reaches a token-less page; opening it proves nothing, so it is never a candidate (lead hardening b).
    it.each([
      ["a hyphenated slug with a digit", "Welcome to site.test! Your registration is complete: https://site.test/registration-complete-2026"],
      ["a profile step slug", "Welcome to site.test! Complete your account here: https://site.test/complete-your-account-step2"],
      ["a timestamp t= parameter", "Your site.test account is confirmed. Continue: https://site.test/account/confirmed?t=1730000000"],
      ["a fragment-only token on a static page", "Your site.test account is confirmed: https://site.test/account/confirmed#token=fixture123"],
    ])("REVIEW PROBE: %s is never a MAGIC_LINK candidate", (_label, body) => {
      expect(strict([mail({ subject: "Welcome to Site", body })])).not.toMatchObject({ kind: "link" });
    });

    it.each([
      ["a hyphenated slug with a digit", "https://site.test/registration-complete-2026"],
      ["a profile step slug", "https://site.test/complete-your-account-step2"],
      ["an unbroken word with a year", "https://site.test/confirm/registrationcomplete2026"],
      ["a capitalised slug", "https://site.test/confirm/Complete-Your-Account-Step2"],
      ["a timestamp t= parameter", "https://site.test/account/confirmed?t=1730000000"],
      ["a word k= parameter", "https://site.test/account/confirmed?k=public-site-key"],
      ["a slug t= parameter", "https://site.test/account/confirmed?t=welcome-back-member-2026"],
      ["a numeric token parameter", "https://site.test/verify?token=1730000000"],
      ["a long numeric token parameter", "https://site.test/verify?token=17300000000000000"],
      ["a word with a number as the token", "https://site.test/verify?token=WELCOME2026"],
      ["a short word as the token", "https://site.test/verify?token=abcdefghij"],
      ["a short opaque t= parameter of letters only", "https://site.test/account/activate?t=AbCdEfGhIj"],
      ["a fragment-only token", "https://site.test/account/confirmed#token=fixture123"],
      ["a long fragment-only token", "https://site.test/account/confirmed#token=Ab12Cd34Ef56Gh78Ij90"],
      ["a fragment-only path token", "https://site.test/account/confirmed#Ab12Cd34Ef56Gh78Ij90"],
      ["a short token in a client-side route", "https://site.test/#/verify?token=fixture123"],
    ])("never issues %s; the confirm mail is related but unusable", (_label, link) => {
      expect(strict([mail({ body: `Please confirm your e-mail address: ${link}` })])).toEqual(RELATED_UNUSABLE);
    });

    it.each([
      ["a long slug path segment", `https://site.test/confirm/${"Ab-".repeat(40_000)}x`],
      ["a long uppercase run", `https://site.test/confirm/${"A".repeat(120_000)}1!`],
      ["a long word-like token value", `https://site.test/verify?token=${"Ab".repeat(60_000)}`],
      ["a long client-side route", `https://site.test/#/${"confirm/".repeat(15_000)}`],
    ])("judges token evidence in time linear in the link's size (%s)", (_label, link) => {
      const started = performance.now();
      expect(strict([mail({ body: `Please confirm your e-mail address: ${link}` })])).toHaveProperty("kind");
      expect(performance.now() - started).toBeLessThan(2_000);
    });

    it("documents the coverage limit: a short numeric code inside a link is not a secret by its shape", () => {
      // A six-digit link code has the shape of a timestamp or an id, so it is not issued; the run stops truthfully on
      // "related, no supported link" instead of opening a page that may prove nothing.
      expect(strict([mail({ body: "Please confirm your e-mail address: https://site.test/verify?email=bound&code=482913" })])).toEqual(RELATED_UNUSABLE);
    });

    it.each([
      ["a UUID path segment", "https://site.test/confirm/3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b"],
      ["a JWT-shaped token with an opaque signature", "https://site.test/verify?token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.Ab12Cd34Ef56Gh78Ij90"],
      ["a token-like path segment", "https://site.test/confirm/Ab12Cd34Ef56Gh78Ij90"],
    ])("still issues a link whose secret has an opaque shape (%s)", (_label, link) => {
      expect(strict([mail({ body: `Please confirm your e-mail address: ${link}` })])).toMatchObject({ kind: "link", url: new URL(link).toString() });
    });
  });

  describe("lead section 12: token evidence is an opaque, secret-like run (SEC-W4-R1-01, FBPA-R1-01)", () => {
    const confirmMail = (link: string) => mail({ body: `Please confirm your e-mail address: ${link}` });
    // Base-36 milliseconds and hex seconds of 2025-10-25T10:00:00Z, as cache-busting t= values are commonly built.
    const base36Ms = (1_761_386_400_000).toString(36);
    const hexSeconds = Math.floor(1_761_386_400_000 / 1_000).toString(16);

    describe("negatives: a token-less page is never a candidate, whatever its slug or parameter looks like", () => {
      it.each([
        // SEC-W4-R1-01, the security reviewer's nine probe links.
        ["a camelCase page name with a year", "https://site.test/account/confirmed/registrationComplete2026"],
        ["a camelCase slug with a step number", "https://site.test/welcome/emailConfirmedStep2"],
        ["a hyphenated slug with a digit-first word (2fa)", "https://site.test/account/confirmed-enable-2fa-next"],
        ["a hyphenated slug with an ordinal (1st)", "https://site.test/registration/complete-your-1st-post"],
        ["a hyphenated slug with a duration (24h)", "https://site.test/account/confirmed-within-24h"],
        ["a base-36 millisecond timestamp t=", `https://site.test/account/confirmed?t=${base36Ms}`],
        ["a hex seconds timestamp t=", `https://site.test/account/confirmed?t=${hexSeconds}`],
        ["a basic ISO-8601 timestamp t=", "https://site.test/account/confirmed?t=20261025T120000Z"],
        ["a promo_code= of words", "https://site.test/registration/complete?promo_code=WELCOME-NEW-MEMBER"],
        // The same shapes in a parameter the site names a token, and the timestamps in a path segment.
        ["a camelCase token= value", "https://site.test/verify?token=registrationComplete2026"],
        ["a base-36 timestamp token= value", `https://site.test/verify?token=${base36Ms}`],
        ["a hex timestamp path segment", `https://site.test/account/confirmed/${hexSeconds}`],
        ["an ISO-8601 timestamp path segment", "https://site.test/account/confirmed/20261025T120000Z"],
        // FBPA-R1-01: a word slug of 16+ characters under a name that only ends in code or key.
        ["a ref_code slug", "https://site.test/account/confirmed?ref_code=welcome-email-2026"],
        ["a promo_code slug", "https://site.test/welcome/confirmed?promo_code=SPRING-WELCOME-OFFER"],
        ["a source_code slug", "https://site.test/registration/confirmed?source_code=newsletter-signup-form"],
        ["an api_key slug", "https://site.test/account/confirmed?api_key=public-site-key-2026"],
        // A token= value that is a word slug: the old rule counted a named secret of 16+ characters even as words.
        ["a word-slug token= value of 16+ characters", "https://site.test/verify?token=fixture-token-site"],
      ])("SEC-W4-R1-01 / FBPA-R1-01: %s is never a MAGIC_LINK candidate", (_label, link) => {
        expect(strict([confirmMail(link)])).not.toMatchObject({ kind: "link" });
        expect(strict([confirmMail(link)])).toEqual(RELATED_UNUSABLE);
      });

      it.each([
        ["Welcome to site.test! Your registration is complete: https://site.test/account/confirmed?ref_code=welcome-email-2026"],
        ["Your site.test account is confirmed. Enjoy: https://site.test/welcome/confirmed?promo_code=SPRING-WELCOME-OFFER"],
        ["Your registration is complete: https://site.test/registration/confirmed?source_code=newsletter-signup-form"],
        ["Your site.test account is confirmed: https://site.test/account/confirmed?api_key=public-site-key-2026"],
      ])("FBPA-R1-01 (the reviewer's welcome mails): %s issues nothing", (body) => {
        expect(strict([mail({ subject: "Welcome to Site", body })])).not.toMatchObject({ kind: "link" });
      });

      it.each(["ref_code", "promo_code", "source_code", "invite_code", "api_key", "site_key", "t", "k", "id", "uid", "u", "user", "state", "session", "utm_content", "confirmed", "tokens"])(
        "FBPA-R1-01: a parameter named %s is not a verification-scoped secret name, even with an opaque value",
        (name) => {
          expect(strict([confirmMail(`https://site.test/account/confirmed?${name}=${RANDOM_32}`)])).toEqual(RELATED_UNUSABLE);
        },
      );

      // Word slugs of 20+ characters that pass the length and entropy bars: only the letter-run and word-piece rules
      // keep them out. None of them may count, whether as a path segment or as a token= value.
      it.each([
        "YourAccountIsNowActive", "IsOkToGoNowMyFriend2026", "WelcomeAboardAndHaveANiceDay2026", "your-link-is-valid-24h-only",
        "WelcomeBack2026Member", "CONFIRM-HTML-EMAIL-2026", "CONFIRMATIONCOMPLETED2026", "SPRING-WELCOME-OFFER", "Thank-You-For-Joining-Us",
        "thanks_for_joining_us_2026", "SEE-YOU-SOON-AT-THE-SITE", "welcome-1761386400-member", "OkThxBye2026WeLoveYou",
        "have-a-nice-day-2026-member", "HAVE-A-NICE-DAY-2026-OK", "IAmNewHere2026Member", "your-new-account-v2-is-ok",
        "pls-confirm-thx-2026-ok", "ok-2fa-on-1st-day-24h-max", "Email-Verified-Successfully", "user-42-welcome-page-v2",
      ])("a word slug (%s) is no token, as a path segment or a token value", (slug) => {
        expect(isCandidateRouteSecretValue(slug)).toBe(false);
        expect(strict([confirmMail(`https://site.test/account/confirmed/${slug}`)])).toEqual(RELATED_UNUSABLE);
        expect(strict([confirmMail(`https://site.test/verify?token=${slug}`)])).toEqual(RELATED_UNUSABLE);
      });

      it("reads a plausible timestamp in decimal, hex or base 36 (seconds to nanoseconds, within 50 years) or ISO-8601 basic form as no secret", () => {
        const now = 1_761_386_400_000;
        for (const run of [String(now / 1_000), String(now), `${now}000`, `${now}000000`, (now / 1_000).toString(16), now.toString(16), (now / 1_000).toString(36), now.toString(36), "20261025T120000Z", "20261025T1200"]) {
          expect(isPlausibleTimestampRun(run, now), run).toBe(true);
        }
        // Short opaque values decode as base-36 millisecond timestamps too: one more reason a secret needs 20+ characters.
        expect(isPlausibleTimestampRun("Ab12Cd34", now)).toBe(true);
        for (const run of [RANDOM_32, HEX_40, "Q7xK2m9VbT4pLz8RwN3c", String(now * 1_000_000_000), "1"]) expect(isPlausibleTimestampRun(run, now), run).toBe(false);
      });

      it("never takes token evidence from a fragment, not even an explicit client-side route", () => {
        for (const link of [
          `https://site.test/account/confirmed#token=${RANDOM_32}`,
          `https://site.test/#/verify?token=${RANDOM_32}`,
          `https://site.test/#!/verify?token=${RANDOM_32}`,
          `https://site.test/#/confirm/${RANDOM_32}`,
          `https://site.test/account/confirmed#${RANDOM_32}`,
        ]) expect(strict([confirmMail(link)]), link).toEqual(RELATED_UNUSABLE);
      });
    });

    describe("positives: real-world secret shapes are still issued", () => {
      it.each([
        ["a 32-character random token", `https://site.test/verify?token=${RANDOM_32}`],
        ["Laravel's signed verify URL", LARAVEL_LINK],
        ["a 40-hex path segment", `https://site.test/activate/${HEX_40}`],
        ["a JWT-like base64url token", `https://site.test/verify?token=${JWT_LIKE}`],
        ["a UUID path segment", "https://site.test/confirm/3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b"],
        ["a Devise-style confirmation_token of 20 characters", "https://site.test/users/confirmation?confirmation_token=xs9kQ2mZpL7vRtN4bW8c"],
        ["the loopback fixture's token shape (vrf_ + 22 base64url)", "https://site.test/verify?token=vrf_Hq3Zt9LmX2pRk7WbN4cYdA"],
        ["an ASP.NET Core base64url code", "https://site.test/Account/ConfirmEmail?userId=42&code=CfDJ8Hq3Zt9LmX2pRk7WbN4cYdA5sVf6GjK1uE0wTrB"],
        ["a base64url token with = padding", "https://site.test/verify?token=Zq7Lm2XvR9bT4kWp8NcY3dHs6FgJ1aQe8w%3D%3D"],
        ["a token link that also carries a fragment (D13: the fragment is ignored, the query token counts)", `https://site.test/verify?token=${RANDOM_32}#welcome`],
      ])("%s is issued", (_label, link) => {
        expect(strict([confirmMail(link)])).toMatchObject({ kind: "link", url: new URL(link).toString() });
      });

      it.each(["token", "code", "key", "hash", "signature", "sig", "verify", "verification", "confirm", "confirmation", "activation", "activate", "otp", "ticket", "nonce",
        "confirmation_token", "verification_token", "verify_token", "confirm_code", "activation_key", "activationKey", "email_token", "email-hash", "verifySignature"])(
        "a verification-scoped name (%s) with an opaque value is token evidence", (name) => {
          const link = `https://site.test/email/verify?${name}=${RANDOM_32}`;
          expect(strict([confirmMail(link)])).toMatchObject({ kind: "link", url: link });
        },
      );

      it("measures the fail-closed share of random secrets (seeded, deterministic): every class keeps at least 95% and word slugs keep 0%", () => {
        // mulberry32: a fixed-seed generator, so this measurement never flakes. Measured with crypto.randomBytes over 50,000
        // tokens per class (evidence w4/impl/P3/r2-*): base64url 32 bytes 1.6%, hex 40 0.8%, UUID 0.5%, fixture shape 1.3%.
        let seed = 0x5eed1234;
        const next = () => { seed = seed + 0x6d2b79f5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4_294_967_296; };
        const draw = (alphabet: string, length: number) => Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
        const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const HEX = "0123456789abcdef";
        const classes: Record<string, () => string> = {
          "base64url, 43": () => draw(B64URL, 43),
          "fixture vrf_ + 22": () => `vrf_${draw(B64URL, 22)}`,
          "Devise-like, 20": () => draw(B64URL.slice(0, 62), 20),
          "hex, 40": () => draw(HEX, 40),
          "hex, 64": () => draw(HEX, 64),
          "UUID": () => [8, 4, 4, 4, 12].map((length) => draw(HEX, length)).join("-"),
        };
        // Lead section 13 accepts failing closed on unusual short tokens: its word-dominance rule costs the shortest
        // admitted length (20 characters) about 3 points (100,000 draws: 94.7% accepted instead of 97.8% under the
        // section-12 rules alone; evidence w4/impl/P3/r3/22-rule-variants.log), so that class keeps at least 94%.
        const floors: Record<string, number> = { "Devise-like, 20": 0.94 };
        for (const [label, make] of Object.entries(classes)) {
          const counted = Array.from({ length: 2_000 }, make).filter((value) => isCandidateRouteSecretValue(value)).length;
          expect(counted / 2_000, label).toBeGreaterThanOrEqual(floors[label] ?? 0.95);
        }
      });
    });

    describe("coverage limits: short or unusual secrets now stop truthfully as 'related, no supported link or code'", () => {
      it.each([
        ["an 8-character key", "https://site.test/account/activate?key=Ab12Cd34"],
        ["a MyBB-style 10-character code", "https://site.test/member.php?action=activate&uid=2&code=AbCdEfGhIj"],
        ["a phpBB-style bare k= key", "https://site.test/ucp.php?mode=activate&u=2&k=7KQ2ZAB1X"],
        ["a bare t= parameter, whatever its value", `https://site.test/account/activate?t=${RANDOM_32}`],
        ["a WordPress-style 16-character key", "https://site.test/wp-activate.php?key=kq3m8zt1vxp7w2nr"],
        ["a 20-hex hash (pure hex needs 32)", "https://site.test/activate/3f9a1c2b7d4e8f60a1b2"],
        ["a standard-base64 code with + and /", "https://site.test/Account/ConfirmEmail?userId=42&code=CfDJ8Ab12%2BCd34%2FEf56Gh78Ij90Kl12%3D"],
        ["a lower-case token with an 8-letter run", "https://site.test/verify?token=kqzmwtvxpbn3w2nr5yb6"],
        ["a token that reads as camelCase word pieces", "https://site.test/verify?token=vrf_AbcDefGhij-KlmnOpq_RstUv"],
        ["a six-digit code in a link", "https://site.test/verify?email=bound&code=482913"],
        ["a Django-allauth colon key", "https://site.test/accounts/confirm-email/Mg:1tS4Xe:AbCdEfGh123IjKl/"],
        ["a token in a hashbang client-side route", `https://site.test/#!/verify?token=${RANDOM_32}`],
      ])("%s is not issued", (_label, link) => {
        expect(strict([confirmMail(link)])).toEqual(RELATED_UNUSABLE);
      });
    });
  });

  describe("lead section 13: a run that reads as words by letter dominance is never token evidence (SEC-W4-R2-01, FBPA-R2-01)", () => {
    const confirmMail = (link: string) => mail({ body: `Please confirm your e-mail address: ${link}` });
    // Accepted of 100,000 (fixed seed), measured with the section-13 predicate (evidence w4/impl/P3/r3/20-*): 97.897%,
    // 98.005%, 97.906%, 98.424%, 98.427% and 98.627%. Before section 13 (ee1280b, r3/21-*): 98.803%, 98.389%, 99.139%,
    // 98.635%, 98.606% and 99.488%.
    const PINNED_ACCEPTED = { base64url24: 97_897, base64url32: 98_005, hex20: 97_906, hex32: 98_424, fixture: 98_427, uuid: 98_627 };
    // SEC-W4-R2-01: the security reviewer's word slugs with one odd piece (e in e-mail, E in EMail, i in iPhone, X in
    // XBox, x, t, b, tv, pc, mr, qr, hr). Each was issued as a link at 4a0f59e, as a path segment and under token=.
    const SEC_W4_R2_01 = [
      "your-e-mail-is-now-active", "e-mail-ok-thank-you-2026", "thank-you-your-e-mail-is-ok", "new-e-mail-address-saved", "e-mail-change-done-2026",
      "EMailVerifiedThanks2026", "YourEMailIsVerifiedNow", "eMailVerifiedThanks2026", "VerifiedViaEMail2026Ok", "E-MAIL-VERIFIED-THANKS-2026",
      "Your-E-Mail-Is-Now-Active", "your_e_mail_is_now_active", "e-mail-verified-thank-you", "iPhoneAppAccountReady", "OAuthLinkedOk2026Thanks",
      "XBoxAccountLinked2026", "eShopAccountReady2026", "welcome-to-the-tv-club-2026", "your-pc-is-now-linked-2026", "mr-smith-welcome-aboard",
      "scan-the-qr-code-to-login", "x-mas-welcome-gift-2026", "t-shirt-club-welcome-2026", "plan-b-is-ready-for-you", "welcome-hr-team-member-2026",
    ];
    // FBPA-R2-01: the eight slugs the FBPA reviewer saw issued at 4a0f59e, and the four it saw refused.
    const FBPA_R2_01 = [
      "your-e-mail-is-now-active", "e-mail-ok-thanks-2026", "Welcome-to-the-site-Mr-Smith", "your-qr-pass-is-ready-2026", "Plan-B-Welcome-Pack-2026",
      "iPhone-users-welcome-2026", "my-profile-page-v2-x-ok", "joined-via-the-pc-site",
      "thank-you-x-the-team", "welcome-to-the-crm-2026", "hello-dr-who-welcome-26", "see-u-soon-at-the-site",
    ];

    it.each([...new Set([...SEC_W4_R2_01, ...FBPA_R2_01])])("a word slug with one odd piece (%s) is no token, as a path segment or a token= value", (slug) => {
      expect(strict([confirmMail(`https://site.test/account/confirmed/${slug}`)])).toEqual(RELATED_UNUSABLE);
      expect(strict([confirmMail(`https://site.test/account/confirmed?token=${slug}`)])).toEqual(RELATED_UNUSABLE);
      expect(strict([confirmMail(`https://site.test/verify?token=${slug}`)])).toEqual(RELATED_UNUSABLE);
      expect(isCandidateRouteSecretValue(slug)).toBe(false);
    });

    it("every probe slug of SEC-W4-02, SEC-W4-R1-01, FBPA-R1-01, SEC-W4-R2-01 and FBPA-R2-01, and P3's contrived word-slug corpus, is no token", () => {
      const base36Ms = Date.now().toString(36);
      const hexSeconds = Math.floor(Date.now() / 1_000).toString(16);
      const corpus = [
        // SEC-W4-02
        "registration-complete-2026", "complete-your-account-step2", "registrationcomplete2026", "Complete-Your-Account-Step2", "public-site-key",
        "welcome-back-member-2026", "1730000000", "17300000000000000", "WELCOME2026", "abcdefghij", "AbCdEfGhIj", "fixture123",
        // SEC-W4-R1-01 (with the base-36 and hex timestamps of now)
        "registrationComplete2026", "emailConfirmedStep2", "confirmed-enable-2fa-next", "complete-your-1st-post", "confirmed-within-24h",
        base36Ms, hexSeconds, "20261025T120000Z", "WELCOME-NEW-MEMBER",
        // FBPA-R1-01
        "welcome-email-2026", "SPRING-WELCOME-OFFER", "newsletter-signup-form", "public-site-key-2026", "fixture-token-site",
        // SEC-W4-R2-01 and FBPA-R2-01
        ...SEC_W4_R2_01, ...FBPA_R2_01,
        // P3's contrived word slugs of 20+ characters (evidence w4/impl/P3/r2-probes/corpus.mjs), including vowel-less
        // abbreviations and acronyms (thx, pls, cfg, HTML) that the letter-dominance share alone would not hold back.
        "YourAccountIsNowActive", "IsOkToGoNowMyFriend2026", "WelcomeAboardAndHaveANiceDay2026", "your-link-is-valid-24h-only", "WelcomeBack2026Member",
        "CONFIRM-HTML-EMAIL-2026", "CONFIRMATIONCOMPLETED2026", "myNewAccountIsOk2026Done", "Thank-You-For-Joining-Us", "thanks_for_joining_us_2026",
        "account-ok-2026-10-25-done", "SEE-YOU-SOON-AT-THE-SITE", "ConfirmedByEmailOn20261025", "welcome-1761386400-member", "step-2-of-3-is-done-now",
        "OkThxBye2026WeLoveYou", "YOUR_ACCOUNT_IS_READY_NOW", "Your_Email_Is_Now_Verified", "all-set-see-you-on-the-site", "ThanksForSigningUpToday",
        "hello-and-welcome-to-our-site", "ProfileStep2Of3Complete", "AccountReadyGoToDashboard", "join-us-on-day-1-of-2026", "your-new-site-account-ok",
        "WeAreGladYouJoinedUs2026", "NowYouCanLogIn-2026-Oct", "ok-done-thx-bye-2026-1st", "GetStartedWithYourAccount", "WelcomeToTheSiteMember42",
        "MyAccount-Overview-Page-1", "Email-Verified-Successfully", "AccountActivated-Thanks-2026", "activated_2026_10_25_120000", "user-42-welcome-page-v2",
        "mh63zgg0mh63zgg0mh63zgg0", "1761386400000-1761386400000", "t-1761386400123456789", "20261025T120000123456Z", "pls-confirm-thx-2026-ok",
        "btn-ok-msg-sent-thx-bye", "v2-api-cfg-src-dst-2026", "OkThxBye2026WeLoveYou2", "PlsCfmYrAcctThx2026Ok", "page-v2-step-3-of-4-ok",
        "a1-b2-c3-welcome-member", "HiThereWelcomeAboard2026", "NiceToMeetYouNewMember", "TxtMsgSentPlsChk20261025", "have-a-nice-day-2026-member",
        "HAVE-A-NICE-DAY-2026-OK", "IAmNewHere2026Member", "WhatIDidOnMyFirstDay2026", "your-new-account-v2-is-ok", "Welcome-Aboard-v3-2026-Ok",
        "SeeYouSoon-ATeam-2026-Ok", "ok-2fa-on-1st-day-24h-max",
      ];
      const counted = corpus.filter((slug) => isCandidateRouteSecretValue(slug));
      expect(counted).toEqual([]);
    });

    it("pins the acceptance of random secrets over a fixed-seed sample of 100,000 per class (evidence w4/impl/P3/r3)", () => {
      // mulberry32 bytes, encoded as the real generators encode them (Buffer base64url / hex, RFC 4122 v4 UUID), so the
      // measurement is deterministic and never flakes. The counts are pinned: any change of the predicate shows here.
      // Lead section 13 asks for at least 99.9%. The section-13 letter-dominance rule alone refuses about 1.1% of
      // 32-character base64url and 1.3% of 40-hex secrets (the reviewer's own calibration, 40-calibration-out.jsonl,
      // measured 0.96% and 1.17% on top of the previous rules), so 99.9% is not reachable while that rule holds; the
      // shortfall is recorded as a deviation and every refused secret stops truthfully (fail closed), never VERIFIED.
      let seed = 0x5eed1234;
      const nextByte = () => { seed = seed + 0x6d2b79f5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) >>> 24; };
      const bytes = (count: number) => Buffer.from(Array.from({ length: count }, nextByte));
      const uuid = () => { const b = bytes(16); b[6] = b[6]! & 0x0f | 0x40; b[8] = b[8]! & 0x3f | 0x80; const h = b.toString("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; };
      const classes: Array<[string, () => string, number]> = [
        ["base64url of 24 bytes (32 characters)", () => bytes(24).toString("base64url"), PINNED_ACCEPTED.base64url24],
        ["base64url of 32 bytes (43 characters)", () => bytes(32).toString("base64url"), PINNED_ACCEPTED.base64url32],
        ["hex of 20 bytes (40 characters, SHA-1 size)", () => bytes(20).toString("hex"), PINNED_ACCEPTED.hex20],
        ["hex of 32 bytes (64 characters, SHA-256 size)", () => bytes(32).toString("hex"), PINNED_ACCEPTED.hex32],
        ["the loopback fixture's minted shape (vrf_ + base64url of 16 bytes)", () => `vrf_${bytes(16).toString("base64url")}`, PINNED_ACCEPTED.fixture],
        ["UUID v4 (recorded, not in the section-13 list)", uuid, PINNED_ACCEPTED.uuid],
      ];
      const measured = classes.map(([label, make, pinned]) => {
        let accepted = 0;
        for (let index = 0; index < 100_000; index += 1) if (isCandidateRouteSecretValue(make())) accepted += 1;
        return { label, accepted, pinned };
      });
      for (const { label, accepted, pinned } of measured) {
        expect(accepted, label).toBe(pinned);
        expect(accepted / 100_000, label).toBeGreaterThanOrEqual(0.97);
      }
    }, 120_000);
  });

  describe("lead section 13 framing: realistic legitimate link forms and decoys, each recorded as issued, refused or a truthful stop", () => {
    // The classifier only chooses which link of a mail to consider (an extraction hint). "Issued" is never proof of a
    // confirmation: the worker opens the link and proves or refuses the effect on the landing page (P4). Synthetic
    // hosts, accounts and token values only.
    const confirmMail = (link: string, subject = "Confirm your e-mail address") => mail({ subject, body: `Please confirm your e-mail address: ${link}` });
    const DEVISE_TOKEN = "xs9kQ2mZpL7vRtN4bW8c";
    const AUTH0_TICKET = "Hq3Zt9LmX2pRk7WbN4cYdA5sVf6GjK1u";
    const DISCOURSE_HEX = "3f9a1c2b7d4e8f60a1b2c3d4e5f60718";
    const WP_KEY = "Xk2Lm9Pq7Rt4Vw8Yz3Bc";

    it.each([
      ["Devise ?confirmation_token= (a 20-character friendly token)", `https://site.test/users/confirmation?confirmation_token=${DEVISE_TOKEN}`],
      ["Laravel's signed verify URL", LARAVEL_LINK],
      ["Auth0 ?ticket= on the site's own host", `https://site.test/u/email-verification?ticket=${AUTH0_TICKET}`],
      ["Discourse /u/activate-account/<32 hex>", `https://site.test/u/activate-account/${DISCOURSE_HEX}`],
      ["a WordPress-style ?key=&login= confirmation", `https://site.test/wp-login.php?action=confirm_email&key=${WP_KEY}&login=bound`],
    ])("issued (an extraction hint; the worker proves the effect): %s", (_label, link) => {
      expect(strict([confirmMail(link)])).toMatchObject({ kind: "link", url: new URL(link).toString() });
    });

    it("issued: an ESP click tracker that is a pure redirector around a token link yields the site's own link, never the tracker", () => {
      const target = `https://site.test/verify?token=${RANDOM_32}`;
      expect(strict([confirmMail(`https://click.esp-tracker.example/c?u=${encodeURIComponent(target)}`)])).toMatchObject({ kind: "link", url: target });
    });

    it.each([
      ["Django-allauth /accounts/confirm-email/<key>/ with a signed colon key", "https://site.test/accounts/confirm-email/Mg:1tS4Xe:AbCdEfGh123IjKl/"],
      ["Django-allauth /accounts/confirm-email/<key>/ with a 64-character lower-case key", "https://site.test/accounts/confirm-email/q8hxkzmbwlt3vpjrnc0dfygsakeu9oizm2tqbwnxhrlpvj5kdsgcmyefatuoi1zh/"],
      ["Firebase ?mode=verifyEmail&oobCode= on the site's own host (oobCode is no verification-scoped name)", `https://site.test/__/auth/action?mode=verifyEmail&oobCode=${RANDOM_32}&apiKey=synthetic-api-key&lang=en`],
      ["a WordPress multisite wp-activate.php?key= of 16 hex digits", "https://site.test/wp-activate.php?key=3f9a1c2b7d4e8f60"],
      ["an ESP click tracker that hides its target in an opaque parameter", "https://u1234.ct.esp-tracker.example/ls/click?upn=Q1w2E3r4T5y6U7i8O9p0Aa1Bb2Cc3Dd4"],
    ])("truthful stop, nothing issued (related, no supported link or code): %s", (_label, link) => {
      expect(strict([confirmMail(link)])).toEqual(RELATED_UNUSABLE);
    });

    it.each([
      ["Firebase on its own auth domain", `https://site-test.firebaseapp.com/__/auth/action?mode=verifyEmail&oobCode=${RANDOM_32}&apiKey=synthetic-api-key`],
      ["Auth0 on the tenant's domain", `https://site-test.eu.auth0.com/u/email-verification?ticket=${AUTH0_TICKET}#`],
    ])("refused as an off-site verification endpoint (unsafe, the run stops as rejected mail): %s", (_label, link) => {
      expect(strict([confirmMail(link)])).toEqual({ kind: "unsafe_message", reason: "verification message contains no safe same-site artifact" });
    });

    it("a WordPress-style set-password mail (?key=&login=, no verification wording) is no verification message", () => {
      const setPassword = mail({ subject: "[site.test] Login Details", body: `Username: bound\n\nTo set your password, visit the following address:\n\nhttps://site.test/wp-login.php?action=rp&key=${WP_KEY}&login=bound\n\nhttps://site.test/wp-login.php` });
      expect(strict([setPassword])).toEqual({ kind: "none", reason: "no related verification message" });
    });

    it("decoy: a token-bearing link to a static 'confirmed' page is issued, because the classifier cannot see where it lands (the worker's landing proof is the only effect evidence)", () => {
      const link = `https://site.test/account/confirmed?token=${RANDOM_32}`;
      expect(strict([confirmMail(link)])).toMatchObject({ kind: "link", url: link });
    });

    it("decoy: a done mail with only token-less links issues nothing and stays 'no related verification message'", () => {
      expect(strict([mail({ subject: "Welcome to Site", body: "Your e-mail address has been verified. Your account: https://site.test/account/confirmed" })]))
        .toEqual({ kind: "none", reason: "no related verification message" });
    });
  });

  describe("FBPA-R1-02: a statement that the address is already verified, with no request to act, is not a verification request", () => {
    it.each([
      ["an activated welcome with a home link", "Welcome to Site", "Your site.test account has been activated. Welcome aboard! https://site.test/"],
      ["a confirmed note with a profile link", "Welcome to Site", "Thanks! Your e-mail is confirmed. Visit your profile: https://site.test/profile"],
      ["a successfully verified note", "Welcome to Site", "Your e-mail address has been successfully verified. Your account: https://site.test/account"],
      ["a thank-you for confirming", "Welcome to Site", "Thanks for confirming your e-mail address. Your site.test dashboard: https://site.test/dashboard"],
      ["a Russian activated note", "Добро пожаловать", "Ваш аккаунт на site.test успешно активирован. https://site.test/"],
      ["a Russian confirmed note", "Добро пожаловать", "Ваш адрес электронной почты подтверждён. Профиль: https://site.test/profile"],
    ])("%s stays 'no related verification message' (A2 unchanged)", (_label, subject, body) => {
      expect(strict([mail({ subject, body })])).toEqual({ kind: "none", reason: "no related verification message" });
    });

    it.each([
      ["a request after the statement", "Your account has been created. Please confirm your e-mail: https://site.test/account/confirmed"],
      ["a click request", "Your e-mail is confirmed once you click the link: https://site.test/account/confirmed"],
      ["a pending activation", "Your account is not yet activated. To activate it, open https://site.test/account/confirmed"],
      ["a code request", "Your e-mail has been verified? Use the code we send next to confirm it."],
      ["a Russian request", "Ваш аккаунт создан. Подтвердите адрес: https://site.test/account/confirmed"],
    ])("control: %s stays related but unusable", (_label, body) => {
      expect(strict([mail({ subject: "Welcome to Site", body })])).toEqual(RELATED_UNUSABLE);
    });

    it("never hides this site's real confirmation mail beside it, and leaves KNOWN unchanged", () => {
      const activated = mail({ messageId: "<activated@site.test>", subject: "Welcome to Site", body: "Your site.test account has been activated. Welcome aboard! https://site.test/" });
      expect(strict([activated, siteConfirm])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
      // KNOWN keeps today's classification (A4), which issues the home link of such a mail: the pre-existing KNOWN
      // residual R-P3-1 (a token-less same-site link; owner decision 5), unchanged by this round.
      expect(legacy([activated])).toMatchObject({ kind: "link", url: "https://site.test/" });
    });

    // SEC-W4-R2-03 and FBPA-R2-03 (lead section 13): the skip applies only to a mail that yields no token-evidenced
    // candidate. A token-evidenced verification link is itself the request to act, whatever the wording around it.
    it.each([
      ["Activate your account", "Welcome! Your account is activated after confirming your e-mail address: https://site.test/verify?token=Q7xK2m9VbT4pLz8RwN3cJ5hY"],
      ["E-mail confirmation", "Your e-mail address is confirmed by opening this link within 24 hours: https://site.test/verify?token=Q7xK2m9VbT4pLz8RwN3cJ5hY"],
      ["Account activation", "Your account will only be usable once it is activated. Activation link: https://site.test/activate?token=Q7xK2m9VbT4pLz8RwN3cJ5hY"],
      ["Verify your e-mail", "Your address is verified as soon as you open https://site.test/verify?token=Q7xK2m9VbT4pLz8RwN3cJ5hY"],
      ["Welcome to Site", "Your account has been created and is activated after confirmation: https://site.test/verify?token=Q7xK2m9VbT4pLz8RwN3cYdA5"],
    ])("SEC-W4-R2-03 / FBPA-R2-03: a confirmation mail worded as a result (%s) is still read for its token link", (subject, body) => {
      const link = /https:\/\/\S+/u.exec(body)![0];
      expect(strict([mail({ subject, body })])).toMatchObject({ kind: "link", url: link });
    });

    it("SEC-W4-R2-03: a done statement with a token-evidenced link is issued (the link is the request; the worker's landing proof decides the effect), with a token-less one it is not", () => {
      const withToken = mail({ subject: "Welcome to Site", body: `Your e-mail address has been verified. Your account: https://site.test/account/confirmed?token=${RANDOM_32}` });
      expect(strict([withToken])).toMatchObject({ kind: "link", url: `https://site.test/account/confirmed?token=${RANDOM_32}` });
      const withoutToken = mail({ subject: "Welcome to Site", body: "Your e-mail address has been verified. Your account: https://site.test/account/confirmed?token=welcome-back-member-2026" });
      expect(strict([withoutToken])).toEqual({ kind: "none", reason: "no related verification message" });
    });
  });

  describe("SEC-W4-R1-02: a link-free pre-mail never hides the confirmation mail that follows it", () => {
    const preMail = mail({ messageId: "<welcome@site.test>", subject: "Welcome to site.test", date: at(3), body: "Thanks for signing up! To activate your account, please confirm your e-mail address with the link in the separate message we are sending you." });
    const lateConfirm = mail({ messageId: "<confirm@site.test>", date: at(150), body: `Please confirm your e-mail: https://site.test/verify?token=${RANDOM_32}` });

    it("the pre-mail alone is related but unusable (a truthful status, never 'no mail'); with the later mail, in either order, the link is issued", () => {
      expect(strict([preMail])).toEqual(RELATED_UNUSABLE);
      expect(strict([preMail, lateConfirm])).toMatchObject({ kind: "link", url: `https://site.test/verify?token=${RANDOM_32}` });
      expect(strict([lateConfirm, preMail])).toMatchObject({ kind: "link", url: `https://site.test/verify?token=${RANDOM_32}` });
    });
  });

  describe("SEC-W4-01: candidacy and the off-site check use the exact hosts attribution uses", () => {
    // A forum on a subdomain is another registration's site (SEC-R0-03). Its confirm mail is attributable to this site
    // through a footer link to the parent site; its own verify link must not become this reservation's candidate.
    const forumWithParentFooter = mail({
      from: "Forum <noreply@forum.site.test>", messageId: "<forum-2@forum.site.test>",
      body: "Please confirm your e-mail for the forum: https://forum.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_forum\nPart of the site.test network: https://site.test/",
    });
    const withHosts = (messages: ReturnType<typeof mail>[], allowedHosts: string[]) => classifySprint500VerificationMessages(messages, { expectedRecipient: recipient, domain, since, strictCandidateRules: true, allowedHosts });

    it("this site's own confirm mail next to the subdomain site's footer-linked mail is issued, never ambiguous", () => {
      expect(withHosts([forumWithParentFooter, siteConfirm], ["site.test"])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
      expect(strict([forumWithParentFooter, siteConfirm])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    });

    it("the subdomain site's footer-linked mail alone is never a candidate: attributable mail with an off-site verify link is unsafe", () => {
      expect(withHosts([forumWithParentFooter], ["site.test"])).toEqual({ kind: "unsafe_message", reason: "verification message contains no safe same-site artifact" });
    });

    it("a subdomain the receipt allows is this site's host for candidacy too", () => {
      expect(withHosts([forumWithParentFooter], ["site.test", "forum.site.test"])).toMatchObject({ kind: "link", url: "https://forum.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_forum" });
    });

    it("a pure click tracker on a subdomain of the site is an off-site redirector, unwrapped to the site's verify link", () => {
      const tracker = `https://click.site.test/c?u=${encodeURIComponent("https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site")}`;
      expect(withHosts([mail({ body: `Please confirm your e-mail: ${tracker}` })], ["site.test"])).toMatchObject({ kind: "link", url: "https://site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    });

    it("a www. link is the reserved domain itself", () => {
      expect(withHosts([mail({ body: "Please confirm your e-mail: https://www.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" })], ["site.test"])).toMatchObject({ kind: "link", url: "https://www.site.test/verify?token=vrf_Q7xK2m9VbT4pLz8RwN3c_site" });
    });
  });
});

describe("Sprint500 IMAP credential mapping", () => {
  it("uses the mailbox address for IMAP unless an explicit IMAP username is configured", () => {
    expect(resolveImapAuthUsername("mailbox@example.test", { username: "site-login", password: "secret" })).toBe("mailbox@example.test");
    expect(resolveImapAuthUsername("mailbox@example.test", { imapUsername: "imap-login", username: "site-login", password: "secret" })).toBe("imap-login");
  });

  it("uses the Timeweb IMAP endpoint for catch-all mailboxes", () => {
    expect(resolveImapSettings("probe@mail.example.test", "timeweb", { password: "secret" })).toEqual({
      host: "imap.timeweb.ru",
      port: 993,
      secure: true,
    });
  });
});

describe("Sprint500 email activation link extraction", () => {
  it("extracts a same-site activation URL from an HTML email body", () => {
    const url = extractSprint500ActivationUrl({
      domain: "decks-fixture-a.example",
      subject: "Confirm your email",
      body: `
        <html>
          <body>
            <a href="https://decks-fixture-a.example/users/confirmation?confirmation_token=abc123&amp;source=email">Confirm account</a>
          </body>
        </html>
      `
    });

    expect(url).toBe("https://decks-fixture-a.example/users/confirmation?confirmation_token=abc123&source=email");
  });

  it("unwraps common tracking redirects only when their target is same-site", () => {
    const url = extractSprint500ActivationUrl({
      domain: "audio-fixture-a.example",
      subject: "Please verify your account",
      body: "https://track.mailer.example/click?url=https%3A%2F%2Faudio-fixture-a.example%2Faccount%2Fverify%3Ftoken%3Dabc"
    });

    expect(url).toBe("https://audio-fixture-a.example/account/verify?token=abc");
  });

  it("accepts a same-site login URL when the email supplies an activation token", () => {
    const url = extractSprint500ActivationUrl({
      domain: "models-fixture-a.example",
      subject: "Confirm your email",
      body: "Open https://models-fixture-a.example/login?token=abc123 to activate your account."
    });

    expect(url).toBe("https://models-fixture-a.example/login?token=abc123");
  });

  it("rejects external, unsubscribe, and asset links", () => {
    const url = extractSprint500ActivationUrl({
      domain: "thebloodsugardiet.com",
      subject: "Confirm your email",
      body: [
        "https://cdn.example/logo.png",
        "https://mailer.example/unsubscribe?token=abc",
        "https://evil.example/confirm?token=abc"
      ].join("\n")
    });

    expect(url).toBeNull();
  });

  it("returns ranked same-site fallback links so a stale first URL does not block activation", () => {
    const urls = extractSprint500ActivationUrls({
      domain: "example.com",
      subject: "Activate your account",
      body: [
        "https://example.com/activate?token=stale",
        "https://example.com/account/verify?token=fresh",
        "https://example.com/privacy"
      ].join("\n")
    });

    expect(urls).toEqual([
      "https://example.com/activate?token=stale",
      "https://example.com/account/verify?token=fresh"
    ]);
  });

  it("extracts a same-site password reset URL without confusing it with activation or tracking links", () => {
    const url = extractSprint500PasswordResetUrl({
      domain: "example.com",
      subject: "Reset your password",
      body: [
        "https://example.com/account/activate?token=activation-only",
        "https://mailer.example/click?url=https%3A%2F%2Fexample.com%2Fpassword%2Freset%3Freset_token%3Dabc123",
        "https://example.com/privacy"
      ].join("\n")
    });

    expect(url).toBe("https://example.com/password/reset?reset_token=abc123");
  });

  it("rejects external password reset URLs", () => {
    const url = extractSprint500PasswordResetUrl({
      domain: "example.com",
      subject: "Reset your password",
      body: "https://evil.example/password/reset?token=abc123"
    });

    expect(url).toBeNull();
  });

  it("unwraps a same-site tracking redirect before ranking the password reset target", () => {
    const url = extractSprint500PasswordResetUrl({
      domain: "shop-fixture-a.example",
      subject: "Reset your password",
      body: [
        "https://mail.shop-fixture-a.example/wf/click?url=https%253A%252F%252Fshop-fixture-a.example%252Fusers%252Fpassword%252Fedit%253Freset_password_token%253Dabc",
        "https://mail.shop-fixture-a.example/wf/open?upn=tracking-pixel"
      ].join("\n")
    });

    expect(url).toBe("https://shop-fixture-a.example/users/password/edit?reset_password_token=abc");
  });

  it("unwraps a double-encoded redirect embedded in an escaped HTML attribute", () => {
    const url = extractSprint500PasswordResetUrl({
      domain: "example.com",
      subject: "Reset your password",
      body: String.raw`<a href=\"https:\/\/mailer.example\/click?url=https%253A%252F%252Fexample.com%252Fpassword%252Freset%253Ftoken%253Dabc\u0026source=email\">Reset</a>`
    });

    expect(url).toBe("https://example.com/password/reset?token=abc");
  });

  it("rejects same-site tracking pixels that do not contain an actionable target", () => {
    const urls = extractSprint500PasswordResetUrls({
      domain: "shop-fixture-a.example",
      subject: "Reset your password",
      body: "https://mail.shop-fixture-a.example/wf/open?upn=tracking-pixel"
    });

    expect(urls).toEqual([]);
  });
});

describe("Sprint500 resilient IMAP polling", () => {
  const input = {
    account: {
      email: "robot@example.com",
      password: "mailbox-password"
    },
    domain: "example.com",
    since: new Date("2026-07-29T00:00:00.000Z"),
    timeoutMs: 20_000,
    pollIntervalMs: 1_000
  };
  const settings = { host: "imap.example.com", port: 993, secure: true };

  it("does not retry individual UIDs through a client whose transport was destroyed", async () => {
    let usable = true;
    const fetchMessageSources = vi.fn(async () => {
      usable = false;
      throw new Error("imap_command_timeout:UID");
    });

    await expect(fetchMessageSourcesResilient({
      fetchMessageSources,
      isUsable: () => usable
    }, [11, 12, 13])).rejects.toThrow("imap_command_timeout:UID");

    expect(fetchMessageSources).toHaveBeenCalledTimes(1);
    expect(fetchMessageSources).toHaveBeenCalledWith([11, 12, 13]);
  });

  it("falls back to individual UIDs only while the IMAP transport remains usable", async () => {
    const fetchMessageSources = vi.fn(async (uids: number[]) => {
      if (uids.length > 1) throw new Error("imap_command_failed:UID");
      return [`message-${uids[0]}`];
    });

    await expect(fetchMessageSourcesResilient({
      fetchMessageSources,
      isUsable: () => true
    }, [21, 22])).resolves.toEqual(["message-21", "message-22"]);

    expect(fetchMessageSources).toHaveBeenCalledTimes(3);
  });

  it("opens a new attempt after a transient IMAP timeout and can still find the link", async () => {
    let clock = 0;
    let calls = 0;
    const result = await pollImapForSprint500ActivationLink(input, settings, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      findOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("imap_connect_timeout");
        return {
          found: true,
          activationUrl: "https://example.com/activate?token=fresh",
          activationUrls: ["https://example.com/activate?token=fresh"],
          activationUrlHost: "example.com",
          mailboxesChecked: 2
        };
      }
    });

    expect(result).toMatchObject({
      found: true,
      attempts: 2,
      mailboxesChecked: 2
    });
  });

  it("does not quarantine a mailbox after one isolated authentication-looking response", async () => {
    let clock = 0;
    let calls = 0;
    const result = await pollImapForSprint500ActivationLink(input, settings, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      findOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("imap_command_failed:LOGIN:AUTHENTICATIONFAILED");
        return {
          found: true,
          activationUrl: "https://example.com/activate?token=recovered",
          activationUrls: ["https://example.com/activate?token=recovered"],
          activationUrlHost: "example.com",
          mailboxesChecked: 1
        };
      }
    });

    expect(result).toMatchObject({ found: true, attempts: 2 });
  });


  describe("the verification poll's own deadline", () => {
    it("never starts a pass with less than the minimum budget left, and always runs the first", async () => {
      let clock = 0;
      const remainingAtStart: number[] = [];
      const result = await pollImapForSprint500Verification(input, settings, {
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        findOnce: async (_input, _settings, deadlineAt) => {
          remainingAtStart.push(deadlineAt - clock);
          // What a pass started this late does: its command is cut by the deadline.
          if (deadlineAt - clock < 5_000) throw new Error("imap_command_timeout:SELECT");
          return { kind: "none", reason: "no related verification message" };
        }
      });
      expect(Math.min(...remainingAtStart)).toBeGreaterThanOrEqual(5_000);
      expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:no related verification message" });

      let short = 0;
      let passes = 0;
      await pollImapForSprint500Verification({ ...input, timeoutMs: 5_000 }, settings, {
        now: () => { short += 1; return short; },
        sleep: async () => undefined,
        findOnce: async () => { passes += 1; return { kind: "none", reason: "no related verification message" }; }
      });
      expect(passes).toBe(1);
    });

    it("reads a pass cut by the poll deadline as the wait ending, not as a transport or login failure", async () => {
      for (const command of ["LOGIN", "SELECT", "UID_SEARCH"]) {
        let clock = 0;
        let calls = 0;
        const result = await pollImapForSprint500Verification(input, settings, {
          now: () => clock,
          sleep: async (ms) => { clock += ms; },
          findOnce: async () => {
            calls += 1;
            if (calls === 1) return { kind: "none", reason: "no related verification message" };
            clock = input.timeoutMs - 1;
            throw new Error(`${IMAP_POLL_DEADLINE_REACHED}:${command}`);
          }
        });
        expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:no related verification message" });
      }
    });

    it("never reports a pass that no mailbox finished as no message: a first pass cut by the deadline has its own reason", async () => {
      let clock = 0;
      const result = await pollImapForSprint500Verification(input, settings, {
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        findOnce: async () => { clock = input.timeoutMs - 1; throw new Error(`${IMAP_POLL_DEADLINE_REACHED}:SELECT`); }
      });
      expect(result).toEqual({ kind: "none", reason: `verification mailbox timeout:${IMAP_POLL_DEADLINE_REACHED}:SELECT` });
    });

    it("lets a genuine mailbox error win over a later deadline cut in the same pass", () => {
      const genuine = new Error("imap_command_timeout:SELECT");
      const failed = new Error("imap_command_failed:SELECT");
      const cut = new Error(`${IMAP_POLL_DEADLINE_REACHED}:SELECT`);
      expect(mailboxPassError([genuine, cut])).toBe(genuine);
      expect(mailboxPassError([failed, cut, cut])).toBe(failed);
      expect(mailboxPassError([cut, genuine])).toBe(genuine);
      expect(mailboxPassError([cut])).toBe(cut);
      expect(mailboxPassError([])).toBeNull();
    });

    it("keeps a command that outlives its own cap a command timeout, apart from the deadline", async () => {
      vi.useFakeTimers();
      try {
        const never = new Promise<never>(() => undefined);
        const nearDeadline = withImapCommandDeadline(never, Date.now() + 2_000, "SELECT");
        const nearExpectation = expect(nearDeadline).rejects.toThrow(`${IMAP_POLL_DEADLINE_REACHED}:SELECT`);
        await vi.advanceTimersByTimeAsync(2_001);
        await nearExpectation;
        const farDeadline = withImapCommandDeadline(never, Date.now() + 90_000, "SELECT");
        const farExpectation = expect(farDeadline).rejects.toThrow("imap_command_timeout:SELECT");
        await vi.advanceTimersByTimeAsync(30_001);
        await farExpectation;
      } finally {
        vi.useRealTimers();
      }
    });

    it("still reports a genuine command timeout from a pass that had its budget", async () => {
      let clock = 0;
      const result = await pollImapForSprint500Verification(input, settings, {
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        findOnce: async () => { clock += 1; throw new Error("imap_command_timeout:SELECT"); }
      });
      expect(result).toEqual({ kind: "none", reason: "verification mailbox timeout:imap_command_timeout:SELECT" });
    });
  });

  it("returns a concrete safe IMAP command reason for typed verification polling", async () => {
    let clock = 0;
    const result = await pollImapForSprint500Verification(input, settings, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      findOnce: async () => {
        throw new Error("imap_mailbox_search_failed:imap_command_failed:UID_SEARCH");
      }
    });

    expect(result).toEqual({
      kind: "none",
      reason: "verification mailbox timeout:imap_command_failed:UID_SEARCH"
    });
  });

  it("does not quarantine typed verification after one isolated authentication-looking response", async () => {
    let clock = 0;
    let calls = 0;
    const result = await pollImapForSprint500Verification(input, settings, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      findOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("imap_command_failed:LOGIN:AUTHENTICATIONFAILED");
        return {
          kind: "link",
          url: "https://example.com/activate?token=recovered",
          receivedAt: "2026-07-29T00:00:02.000Z",
          messageIdHash: "message-hash"
        };
      }
    });

    expect(result).toMatchObject({ kind: "link", url: "https://example.com/activate?token=recovered" });
    expect(calls).toBe(2);
  });

  it("preserves confirmed terminal authentication failures for typed verification polling", async () => {
    let clock = 0;
    const result = await pollImapForSprint500Verification(input, settings, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      findOnce: async () => {
        throw new Error("imap_command_failed:LOGIN:AUTHENTICATIONFAILED");
      }
    });

    expect(result).toEqual({
      kind: "unsupported",
      reason: "imap_auth_failed"
    });
    expect(clock).toBe(input.pollIntervalMs);
  });

  it("treats a generic repeated IMAP LOGIN command failure as terminal auth failure", async () => {
    let clock = 0;
    const result = await pollImapForSprint500Verification(input, settings, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      findOnce: async () => {
        throw new Error("imap_command_failed:LOGIN");
      }
    });

    expect(result).toEqual({
      kind: "unsupported",
      reason: "imap_auth_failed"
    });
    expect(clock).toBe(input.pollIntervalMs);
  });

  it("marks credentials terminal only after the same authentication failure is confirmed twice", async () => {
    let clock = 0;
    const result = await pollImapForSprint500ActivationLink(input, settings, {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      findOnce: async () => {
        throw new Error("imap_command_failed:LOGIN:AUTHENTICATIONFAILED");
      }
    });

    expect(result).toEqual({
      found: false,
      reason: "activation_poll_terminal:imap_auth_failed",
      attempts: 2,
      mailboxesChecked: 0
    });
  });
});
