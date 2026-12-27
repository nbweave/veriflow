import { createHash } from "node:crypto";
import { brotliCompressSync, constants as zlibConstants, deflateRawSync, deflateSync, gzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { canonicalOriginCookiesChanged, classifyAccountBoundEmailVerification, classifyEmailVerification, classifyEmailVerificationTransition, EMAIL_VERIFICATION_OBSERVER_REASONS, type VerificationSignals } from "./email-verification-evidence";

// Mission VERIFLOW-EMAIL-CONFIRMATION-20261024, partition P4 (design section 4.5 item 4; lane 96b4098, a4b1aca,
// 04b6224). A navigation that lands somewhere is not proof that a one-time token was accepted: only a completion
// statement that appears across the dispatch counts. Synthetic page texts only.

function signals(partial: Partial<VerificationSignals>): VerificationSignals {
  return { text: "", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, ...partial };
}

describe("classifyEmailVerification", () => {
  it("does not verify from the synthetic marker without success text", () => {
    const result = classifyEmailVerification(signals({ text: "Welcome back, you are logged in", verifiedMarker: true }));
    expect(result.verified).toBe(false);
  });

  it("verifies from success text alone", () => {
    const result = classifyEmailVerification(signals({ text: "Email address confirmed." }));
    expect(result.verified).toBe(true);
  });

  it("refuses success text next to a rejection or a pending signal", () => {
    expect(classifyEmailVerification(signals({ text: "Email address confirmed.\nThis link has expired." }))).toMatchObject({ verified: false, rejected: true });
    expect(classifyEmailVerification(signals({ text: "Email address confirmed.", codeControl: true }))).toMatchObject({ verified: false, pending: true });
    expect(classifyEmailVerification(signals({ text: "Email address confirmed.", challenge: true }))).toMatchObject({ verified: false, pending: true });
  });

  it("reads a page without text as nothing, never as a failure", () => {
    expect(classifyEmailVerification({ codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false } as unknown as VerificationSignals))
      .toEqual({ verified: false, rejected: false, pending: false });
  });
});

describe("classifyEmailVerificationTransition", () => {
  it("does not verify when the after page reads an unrelated login message", () => {
    const before = signals({ text: "Verify your email to continue" });
    const after = signals({ text: "Welcome back, you are logged in" });
    expect(classifyEmailVerificationTransition(before, after).verified).toBe(false);
  });

  it("does not verify when the success-looking phrase was already present before dispatch (magic link)", () => {
    const text = "Your account is activated once you click the link";
    expect(classifyEmailVerificationTransition(signals({ text }), signals({ text })).verified).toBe(false);
  });

  it("does not verify a completion statement that was already on the page before dispatch", () => {
    const text = "Email address confirmed.";
    expect(classifyEmailVerificationTransition(signals({ text }), signals({ text })).verified).toBe(false);
  });

  it("does not verify when a success phrase is already present on the before page (OTP shape)", () => {
    const text = "Your email address is already verified";
    expect(classifyEmailVerificationTransition(signals({ text }), signals({ text })).verified).toBe(false);
  });

  it("does not verify from the marker without success text", () => {
    const before = signals({ text: "Enter the code we emailed you" });
    const after = signals({ text: "", verifiedMarker: true });
    expect(classifyEmailVerificationTransition(before, after).verified).toBe(false);
  });

  it("verifies when the before page has no success signal and the after page does", () => {
    const before = signals({ text: "Enter the code we emailed you", pendingMarker: true });
    const after = signals({ text: "Email address confirmed." });
    expect(classifyEmailVerificationTransition(before, after)).toEqual({ verified: true, rejected: false, pending: false });
  });

  it("reports the after page's rejection and pending signals", () => {
    const before = signals({ text: "Check your inbox" });
    expect(classifyEmailVerificationTransition(before, signals({ text: "This verification link has expired." }))).toEqual({ verified: false, rejected: true, pending: false });
    expect(classifyEmailVerificationTransition(before, signals({ text: "Enter the code", codeControl: true }))).toEqual({ verified: false, rejected: false, pending: true });
  });
});

describe("a completion statement, not success-looking wording", () => {
  // Each after page contains the success vocabulary, and none reports a verification that happened. The before
  // page carries no success signal, so only the classifier's own reading can refuse them.
  const pending = signals({ text: "Check your inbox", pendingMarker: true });
  it.each([
    ["future", "Your email will be verified shortly."],
    ["conditional", "Your account is activated once you click the link."],
    ["conditional (after)", "Your email address is confirmed after you open the message."],
    ["instructional", "To confirm your email, click the link we sent."],
    ["instructional (please)", "Please verify your email address to continue."],
    ["negated", "Your email has not been verified."],
    ["negated (not yet)", "Your account is not yet activated."],
    ["negated (contraction)", "Your email isn't confirmed."],
    ["requirement", "Email verification is required before your account is activated."],
    ["ordinary login", "Welcome back, you are logged in."],
    ["Russian future", "Ваша почта будет подтверждена после перехода по ссылке."],
    ["Russian negated", "Ваша почта не подтверждена."],
    // A question, or a statement about an earlier state, is what an invalid or used link typically lands on.
    ["question with a login hint", "Account already activated? Sign in below."],
    ["question", "Is your email verified?"],
    ["already", "Your email is already verified."],
    ["Russian question", "Почта уже подтверждена? Войдите."],
    ["Russian already", "Ваш адрес уже подтверждён."],
  ])("does not verify a %s sentence", (_kind, text) => {
    expect(classifyEmailVerificationTransition(pending, signals({ text })).verified).toBe(false);
  });

  it.each([
    "Email address confirmed.",
    "Your email has been verified.",
    "Account activated successfully.",
    "Thanks! Your e-mail address is now confirmed.",
    "Почта подтверждена.",
  ])("verifies %s", (text) => {
    expect(classifyEmailVerificationTransition(pending, signals({ text })).verified).toBe(true);
  });

  it("reads the completion sentence on its own, not glued to a heading above it", () => {
    // innerText puts blocks on separate lines; a cue word in a heading must not suppress the result line.
    const text = "Welcome to your profile\nEmail address confirmed.\nWebsite";
    expect(classifyEmailVerificationTransition(pending, signals({ text })).verified).toBe(true);
  });
});

describe("a completion statement followed by what to do next (repair round 1, review finding F1)", () => {
  // A plain success sentence often goes on with the next step ("you can now log in", "go to your profile"). What a
  // later clause says is not about the completion: only a cue that governs the success phrase refuses it. Before
  // this repair, any "to", "can", "need", "must" or "please" anywhere in the sentence refused it, in English only.
  const pending = signals({ text: "Check your inbox", pendingMarker: true });
  it.each([
    ["a log-in hint after a comma", "Your account has been activated, you can now log in."],
    ["a second clause after 'and'", "Thanks, your email address has been verified and your account is ready to use."],
    ["a sign-in hint after a dash", "Email verified successfully - you can now sign in"],
    ["a navigation hint after a comma", "Your e-mail is confirmed, go to your profile"],
    ["a 'please' instruction after a comma", "Your account is now activated, please log in."],
    ["a 'need' / 'must' next step", "Your email address has been confirmed; you need to choose a password and must accept the rules."],
    ["the Russian log-in hint", "Ваш аккаунт успешно активирован, теперь вы можете войти"],
    ["the Russian navigation hint", "Ваша почта подтверждена, перейдите в профиль, чтобы продолжить."],
  ])("verifies %s", (_kind, text) => {
    expect(classifyEmailVerification(signals({ text })).verified).toBe(true);
    expect(classifyEmailVerificationTransition(pending, signals({ text })).verified).toBe(true);
  });

  it("does not take such a sentence as proof when it was already on the page before dispatch", () => {
    const text = "Your account has been activated, you can now log in.";
    expect(classifyEmailVerificationTransition(signals({ text }), signals({ text })).verified).toBe(false);
  });

  // The cues that do govern the success phrase still refuse it, wherever its clause sits in the sentence.
  it.each([
    ["a condition clause in front", "Once you click the link, your account is activated."],
    ["an 'if' clause in front", "If you clicked the link, your email is confirmed."],
    ["an 'after' clause in front", "After you open the message, your email address is confirmed."],
    ["an 'as soon as' clause in front", "As soon as you click the link, your account is activated."],
    ["a purpose clause in front", "To have your email verified, click the link below."],
    ["a purpose clause around it", "Click the link to get your email verified."],
    ["an instruction", "Please make sure your email is confirmed."],
    ["an instruction without please", "Make sure your email is verified."],
    ["a condition after a comma", "Your account is activated, once you click the link."],
    ["a condition in a later clause", "Your account is activated, but only after you click the link."],
    ["a future that governs both phrases", "Your email will be verified and your account activated."],
    ["an earlier state in front", "This link has already been used, your account is activated."],
    ["an earlier state after it", "Your email was verified already."],
    ["a status line answered 'not yet'", "Email verified: not yet"],
    ["a status line answered 'no'", "Email verified: no"],
    ["a Russian condition in front", "После перехода по ссылке ваша почта подтверждена."],
    ["a Russian condition after it", "Ваша почта подтверждена после перехода по ссылке."],
    ["a Russian 'as soon as' clause in front", "Как только вы перейдёте по ссылке, ваш аккаунт активирован."],
  ])("does not verify %s", (_kind, text) => {
    expect(classifyEmailVerification(signals({ text })).verified).toBe(false);
    expect(classifyEmailVerificationTransition(pending, signals({ text })).verified).toBe(false);
  });
});

/**
 * Mission VERIFLOW-EMAIL-CONFIRMATION-CLOSURE-20261025, wave 5b, partition P4 (LEAD DECISIONS section 14 and 14.1;
 * effect-observer design section 3.3 A1-A6 as amended). The CANDIDATE route's completion rule: an e-mail confirmation
 * counts only when the page the one admitted GET reached is an authenticated account surface that states, as one
 * complete line, that the bound e-mail address is confirmed or verified. Synthetic identities, pages and links only;
 * every refusal reason is one of four fixed codes and never carries page text or an identity.
 */
describe("classifyAccountBoundEmailVerification (CANDIDATE completion rule, wave 5b)", () => {
  const EMAIL = "member.one+tag@mail-fixture.test";
  const LOGIN = "al0123456789abcdef";
  const LINK = "https://site.test/verify?token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq";
  const FINAL = "https://site.test/settings/profile";
  const STATUS = `Email address ${EMAIL} confirmed.`;
  const ANCHOR = signals({ text: "VeriFlow Fixture\nControlled registration and profile-link fixture.\nRegister\nLogin" });
  const FIXED = new Set<string>(EMAIL_VERIFICATION_OBSERVER_REASONS);

  function account(text: string, extra: Partial<VerificationSignals> = {}) {
    return signals({ text, logoutControl: true, loginForm: false, ...extra });
  }
  // sessionChanged: the runtime's C1 reading (LEAD DECISIONS 14.3 item 1b). The default is a dispatch that changed the
  // canonical origin's cookies, so each case below exercises the rule it names; C1 has its own block.
  function binding(extra: Partial<{ email: string | null; loginIdentifier: string | null; navigatedUrls: string[]; sessionChanged: unknown }> = {}) {
    return { email: EMAIL, loginIdentifier: LOGIN, navigatedUrls: [LINK, FINAL], sessionChanged: true, ...extra };
  }
  function classify(after: VerificationSignals, options: { before?: VerificationSignals; binding?: Parameters<typeof binding>[0] } = {}) {
    const result = classifyAccountBoundEmailVerification(options.before ?? ANCHOR, after, binding(options.binding));
    // Leak hygiene: a reason is a fixed code (null only when verified), and nothing the classifier returns names the
    // bound identity, the link or any page text.
    if (result.verified) expect(result.reason).toBeNull();
    else expect(FIXED.has(String(result.reason))).toBe(true);
    const serialized = JSON.stringify(result);
    for (const needle of [EMAIL, LOGIN, "Qm9wN2xY", "member.one"]) expect(serialized).not.toContain(needle);
    return result;
  }
  const verifiedAs = (matched: "EMAIL") => ({ verified: true, rejected: false, pending: false, matched, reason: null });

  describe("U1-U16 (design section 12, as amended by section 14 and 14.1)", () => {
    it("U1: the Codex boundary (generic success on an opaque static done page) is never verified", () => {
      expect(classify(signals({ text: "Site\nYour account has been confirmed." }))).toMatchObject({ verified: false, genericSuccess: true, matched: null, reason: "email_verification:account_status_unproven" });
      // Not even on an authenticated surface: generic text alone is never a completion.
      expect(classify(account("Site\nYour account has been confirmed."))).toMatchObject({ verified: false, genericSuccess: true, reason: "email_verification:account_status_unproven" });
    });

    it("U2: success text naming another account is not verified", () => {
      expect(classify(account("Your account has been confirmed. Signed in as other-user@example.test."))).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });

    it("U3: an authenticated surface stating the bound e-mail address is confirmed is verified (EMAIL)", () => {
      expect(classify(account(`Profile settings\nEmail address confirmed.\n${STATUS}\nView profile\nLogout`))).toMatchObject({ ...verifiedAs("EMAIL"), genericSuccess: true });
      expect(classify(account(STATUS))).toMatchObject(verifiedAs("EMAIL"));
    });

    it.each([
      ["upper case on the page", `Email address ${EMAIL.toUpperCase()} confirmed.`, EMAIL],
      ["upper case in the claim", STATUS, EMAIL.toUpperCase()],
      ["padded claim value", STATUS, `  ${EMAIL} `],
      ["a fullwidth at sign (NFKC)", `Email address ${EMAIL.replace("@", "＠")} confirmed.`, EMAIL],
      ["a no-break space inside the phrase (NFKC)", `Email address ${EMAIL} confirmed.`, EMAIL],
    ])("U4: verifies %s", (_label, text, email) => {
      expect(classify(account(text), { binding: { email } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it.each([
      ["a longer local part", `Email address x${EMAIL} confirmed.`],
      ["a longer domain", `Email address ${EMAIL}.evil confirmed.`],
      ["a longer domain label", `Email address ${EMAIL}-evil.test confirmed.`],
    ])("U5: does not match %s as the bound identity", (_label, text) => {
      expect(classify(account(text)).verified).toBe(false);
    });

    it("U5: still matches the identity before a sentence-final period", () => {
      expect(classify(account(`Your email ${EMAIL} has been verified.`))).toMatchObject(verifiedAs("EMAIL"));
    });

    it("U6: no logout control (or no page read of it) is not verified", () => {
      expect(classify(signals({ text: STATUS }))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      expect(classify(account(STATUS, { logoutControl: false })).verified).toBe(false);
    });

    it("U7 (amended, m6): a visible login form refuses; a change-password field on a settings page does not", () => {
      expect(classify(account(STATUS, { loginForm: true }))).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
      // The page read reports loginForm=false for a change-password form (no sign-in submit, no identifier field).
      expect(classify(account(`Account settings\n${STATUS}\nChange password\nCurrent password\nNew password\nUpdate password\nSign out`))).toMatchObject(verifiedAs("EMAIL"));
    });

    it.each([
      ["not confirmed yet", `Email address ${EMAIL} not confirmed yet.`],
      ["unverified", `Email address ${EMAIL} unverified.`],
      ["a condition", `Email address ${EMAIL} will be confirmed once you click the link.`],
      ["an instruction", `Please confirm email address ${EMAIL}.`],
      ["a question", `Email address ${EMAIL} confirmed?`],
      ["a future", `Your email ${EMAIL} will be verified.`],
      ["already", `Your email ${EMAIL} is already verified.`],
    ])("U8: %s is not verified", (_label, text) => {
      expect(classify(account(text)).verified).toBe(false);
    });

    it("U9: another e-mail address on the status line is not verified", () => {
      expect(classify(account(`Email address ${EMAIL} and other@mail.test confirmed.`)).verified).toBe(false);
      expect(classify(account("Email address other@mail.test confirmed."))).toMatchObject({ verified: false, matched: null, genericSuccess: true, reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["signed in as another address", "Signed in as other@mail.test"],
      ["logged in as another user", "Logged in as someone-else"],
      ["the Russian form", "Вы вошли как другой-пользователь"],
    ])("U10: %s anywhere on the page is not verified", (_label, line) => {
      expect(classify(account(`${line}\n${STATUS}`))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it("U10: signed in as the bound login identifier or e-mail is not another account", () => {
      expect(classify(account(`Signed in as ${LOGIN}\n${STATUS}`))).toMatchObject(verifiedAs("EMAIL"));
      expect(classify(account(`Signed in as ${EMAIL}\n${STATUS}`))).toMatchObject(verifiedAs("EMAIL"));
      // Fail closed: a bound identity next to another address on the same line still names another account.
      expect(classify(account(`Signed in as other@mail.test (${LOGIN})\n${STATUS}`)).verified).toBe(false);
    });

    it.each([
      ["the verification URL, raw", [`https://site.test/verify?token=abc&email=${EMAIL}`, FINAL]],
      ["the final URL, raw", [LINK, `https://site.test/account/confirmed?email=${EMAIL}`]],
      ["the final URL, percent-encoded", [LINK, `https://site.test/account/confirmed?email=${encodeURIComponent(EMAIL)}`]],
    ])("U11: the identity echoed in %s is not verified", (_label, navigatedUrls) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it("U12: the status line already on the page before dispatch is not verified", () => {
      expect(classify(account(STATUS), { before: signals({ text: STATUS }) })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["a code control", { codeControl: true }, null],
      ["a pending marker", { pendingMarker: true }, null],
      ["a challenge", { challenge: true }, null],
      ["rejection text", {}, "This verification link has expired."],
    ] as const)("U13: %s is not verified", (_label, extra, line) => {
      const result = classify(account(line ? `${STATUS}\n${line}` : STATUS, extra));
      expect(result.verified).toBe(false);
      if (line) expect(result).toMatchObject({ rejected: true, reason: "email_verification:rejected" });
      else expect(result).toMatchObject({ pending: true, reason: "email_verification:account_status_unproven" });
    });

    it("U14: identity and status on separate lines are not verified (residual R2)", () => {
      expect(classify(account(`Email address\n${EMAIL}\nconfirmed.`)).verified).toBe(false);
      expect(classify(account(`${EMAIL}\nYour account has been confirmed.`)).verified).toBe(false);
    });

    it("U15: a personalised thank-you whose subject is not the identity is not verified", () => {
      expect(classify(account(`Thanks ${EMAIL}, your account has been confirmed.`))).toMatchObject({ verified: false, genericSuccess: true, reason: "email_verification:account_status_unproven" });
    });

    it.each([
      `Адрес ${EMAIL} подтверждён.`,
      `Адрес ${EMAIL} подтвержден`,
      `Ваша почта ${EMAIL} подтверждена.`,
      `Адрес электронной почты ${EMAIL} подтверждён!`,
      `${EMAIL} был подтверждён.`,
    ])("U16: verifies the Russian status line %s", (text) => {
      expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });

    it("a missing e-mail and login identifier, or an e-mail without @, never bind", () => {
      expect(classify(account(STATUS), { binding: { email: null, loginIdentifier: null } })).toMatchObject({ verified: false, matched: null });
      expect(classify(account("Email address member-one confirmed."), { binding: { email: "member-one" } })).toMatchObject({ verified: false, matched: null });
      expect(classify(account(STATUS), { binding: { email: "" } }).verified).toBe(false);
    });
  });

  describe("section 14.1 (Codex seq 37): only a complete e-mail-specific status assertion counts", () => {
    it.each([
      ["seller/KYC verification of the account (login identifier subject)", `Account ${LOGIN} is verified as a seller.`],
      ["account enablement (login identifier subject)", `Account ${LOGIN} is activated for a trial.`],
      ["an example receipt", `Example receipt: Email address ${EMAIL} confirmed.`],
      ["a prefix", `Thanks, email address ${EMAIL} confirmed.`],
      ["a qualifier after the verb", `Email address ${EMAIL} confirmed as a seller.`],
      ["a trial qualifier", `Email address ${EMAIL} verified for a trial.`],
      ["a quotation", `"Email address ${EMAIL} confirmed."`],
      ["a typographic quotation", `“Email address ${EMAIL} confirmed.”`],
      ["activation wording", `Email address ${EMAIL} activated.`],
      ["activation wording with an auxiliary", `Your email ${EMAIL} has been activated.`],
      ["an account subject with the e-mail", `Account ${EMAIL} is verified.`],
      ["a bare login identifier subject", `${LOGIN} has been verified.`],
      ["a login identifier after an e-mail subject", `Email address ${LOGIN} confirmed.`],
      ["successfully (not part of the assertion)", `Email address ${EMAIL} successfully confirmed.`],
      ["two sentence marks", `Email address ${EMAIL} confirmed!!`],
    ])("does not complete on %s", (_label, text) => {
      expect(classify(account(text)).verified).toBe(false);
    });

    it.each([
      STATUS,
      `Email address ${EMAIL} confirmed`,
      `Your email address ${EMAIL} is confirmed.`,
      `Your e-mail ${EMAIL} has been verified!`,
      `E-mail ${EMAIL} is now verified.`,
      `${EMAIL} has been verified.`,
      `${EMAIL} is confirmed.`,
      `${EMAIL} was verified.`,
    ])("completes on %s", (text) => {
      expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });

    it("never reports LOGIN_IDENTIFIER as a completion subject", () => {
      for (const text of [`Account ${LOGIN} is verified.`, `${LOGIN} has been verified.`, `${LOGIN} is confirmed.`]) {
        expect(classify(account(text))).toMatchObject({ verified: false, matched: null });
      }
    });

    it("refuses a rendered line that contains a raw tab before normalisation (a table row is never a completion)", () => {
      expect(classify(account(`Email address\t${EMAIL}\tConfirmed`))).toMatchObject({ verified: false, matched: null });
      expect(classify(account(`${STATUS}\t`)).verified).toBe(false);
      // The same words joined by spaces are one rendered phrase.
      expect(classify(account(`Email address ${EMAIL} Confirmed`))).toMatchObject(verifiedAs("EMAIL"));
    });

    it("ignores a status line longer than 300 characters", () => {
      expect(classify(account(`Email address ${EMAIL}${" ".repeat(300)}confirmed.`)).verified).toBe(false);
    });
  });

  describe("m1 grammar matrix (LEAD DECISIONS section 14): labels and table rows are not completions (owner option O5)", () => {
    it.each([
      ["ID Verified", `${EMAIL} Verified`],
      ["Email address<TAB>ID<TAB>Confirmed", `Email address\t${EMAIL}\tConfirmed`],
      ["ID Unverified", `${EMAIL} Unverified`],
      ["ID verified member", `${EMAIL} verified member`],
      ["ID (verified)", `${EMAIL} (verified)`],
      ["ID: verified", `${EMAIL}: verified`],
      ["Email: ID (confirmed)", `Email: ${EMAIL} (confirmed)`],
    ])("%s is not a completion", (_label, text) => {
      expect(classify(account(text)).verified).toBe(false);
    });

    it("ID has been verified is a completion", () => {
      expect(classify(account(`${EMAIL} has been verified`))).toMatchObject(verifiedAs("EMAIL"));
    });
  });

  describe("M1 (section 14): a fresh '/' anchor that already was an authenticated surface never completes", () => {
    const authenticatedAnchor = account(`VeriFlow Fixture\nSigned in as ${LOGIN}\nProfile settings\nLogout`);

    it("refuses an honest status line after an authenticated anchor (J10: a deliberate conservative restriction, not a proof claim)", () => {
      expect(classify(account(`Signed in as ${LOGIN}\n${STATUS}`), { before: authenticatedAnchor })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:preexisting_session" });
    });

    it("refuses a J9c-style templated session page ('Your e-mail <session e-mail> has been confirmed.' with a logout control)", () => {
      const done = account(`Signed in as ${LOGIN}\nYour e-mail ${EMAIL} has been confirmed.\nLog out`);
      // Without the anchor rule this line is a complete assertion about the bound address: only M1 refuses it.
      expect(classify(done, { before: ANCHOR }).verified).toBe(true);
      expect(classify(done, { before: authenticatedAnchor })).toMatchObject({ verified: false, reason: "email_verification:preexisting_session" });
    });

    it("refuses a generic page after an authenticated anchor with the same fixed code", () => {
      expect(classify(account("Your account has been confirmed."), { before: authenticatedAnchor })).toMatchObject({ verified: false, reason: "email_verification:preexisting_session" });
    });

    it("keeps an explicit rejection the more specific diagnostic", () => {
      expect(classify(account("This verification link has expired."), { before: authenticatedAnchor })).toMatchObject({ verified: false, reason: "email_verification:rejected" });
    });

    it("does not treat an anchor showing a login form as authenticated, nor a missing page read", () => {
      expect(classify(account(STATUS), { before: account("Log in\nLogout", { loginForm: true }) })).toMatchObject(verifiedAs("EMAIL"));
      expect(classify(account(STATUS), { before: signals({ text: "Welcome" }) })).toMatchObject(verifiedAs("EMAIL"));
    });

    /**
     * SEC-W5-R2-04: the anchor is read with M1's broad predicate (anyLogoutControl: the pre-round-2 A1, a logout link
     * included), so a stricter A1 never widens M1's escape. Before this repair the anchor below did not refuse.
     */
    it("SEC-W5-R2-04: refuses after an anchor whose only logout control is the broad reading (a logout link); A1 never reads that signal on the after page", () => {
      const linkAnchor = signals({ text: "Site\nWelcome back, member\nAccount · Log out", logoutControl: false, anyLogoutControl: true, loginForm: false });
      const done = account(`Your e-mail ${EMAIL} has been confirmed.\nLog out`);
      expect(classify(done, { before: linkAnchor })).toMatchObject({ verified: false, reason: "email_verification:preexisting_session" });
      // A login form beside it means the anchor is not signed in.
      expect(classify(done, { before: signals({ text: "Log in", anyLogoutControl: true, loginForm: true }) })).toMatchObject(verifiedAs("EMAIL"));
      // The broad reading never makes an after page an authenticated surface.
      expect(classify(signals({ text: STATUS, logoutControl: false, anyLogoutControl: true, loginForm: false }))).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });
  });

  describe("m2 echo matrix (A5): per matched identity, over every navigated URL, with bounded decodings", () => {
    const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
    const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");
    it.each([
      ["raw in a query value", `https://site.test/done?email=${EMAIL}`],
      ["percent-encoded", `https://site.test/done?email=${encodeURIComponent(EMAIL)}`],
      ["double percent-encoded", `https://site.test/done?email=${encodeURIComponent(encodeURIComponent(EMAIL))}`],
      ["triple percent-encoded", `https://site.test/done?email=${encodeURIComponent(encodeURIComponent(encodeURIComponent(EMAIL)))}`],
      ["upper case", `https://site.test/done?email=${EMAIL.toUpperCase()}`],
      ["base64url in a query value", `https://site.test/done?d=${b64(EMAIL)}`],
      ["base64url JSON in a query value", `https://site.test/done?state=${b64(JSON.stringify({ email: EMAIL, next: "/home" }))}`],
      ["standard base64 with padding, percent-encoded", `https://site.test/done?d=${encodeURIComponent(Buffer.from(`${EMAIL}!`).toString("base64"))}`],
      ["hex in a query value", `https://site.test/done?h=${hex(EMAIL)}`],
      ["base64url in a path segment", `https://site.test/done/${b64(EMAIL)}/ok`],
      ["hex in a path segment", `https://site.test/u/${hex(EMAIL)}`],
      ["raw in a path segment", `https://site.test/u/${EMAIL}/confirmed`],
      ["in the fragment", `https://site.test/done#email=${encodeURIComponent(EMAIL)}`],
    ])("refuses the bound e-mail echoed %s", (_label, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [LINK, url, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it("refuses an echo on an intermediate redirect hop only (J3c shape)", () => {
      const hops = [LINK, "https://site.test/t/opaque", `https://site.test/c?email=${encodeURIComponent(EMAIL)}`, "https://site.test/done"];
      expect(classify(account(STATUS), { binding: { navigatedUrls: hops } }).verified).toBe(false);
    });

    it("keeps an honest login=<username> link verified when the status names the e-mail (J3d shape)", () => {
      const urls = [`https://site.test/verify?key=${"k".repeat(4)}Z9xQ2mR7vT4pL8sW3nB6&login=${LOGIN}`, FINAL];
      expect(classify(account(STATUS), { binding: { navigatedUrls: urls } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("does not refuse for an identity that is not the matched one, nor for another address in the URL", () => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/verify?u=${b64(LOGIN)}&ref=other@mail.test`, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("ignores decodings that fail and never throws on malformed URLs", () => {
      const urls = [`${LINK}&x=%E0%A4%A&y=%`, "not a url %%%", "https://site.test/%ZZ/zz", `https://site.test/done?h=${"0".repeat(31)}`];
      expect(classify(account(STATUS), { binding: { navigatedUrls: urls } })).toMatchObject(verifiedAs("EMAIL"));
    });
  });

  /**
   * SEC-W5-R0-01 (LEAD DECISIONS 14.3 item 2): the echo guard is an alignment-agnostic encoded-identity search over
   * every navigated URL, raw and after each bounded percent-decoding round, with the whole URL checked before anything
   * is split. Ported from the security reviewer's probe (w5/reviews/security-r0/probes, rule "A5 decoding"/"A5 bounds"):
   * before the repair every row below completed. A found echo keeps account_status_unproven; a URL too long, too many
   * URLs or too deep an encoding to check reads echo_unverifiable when every other rule would have completed.
   */
  describe("A5 echo search: signed serialisations, split parameters, alignments and bounds (SEC-W5-R0-01)", () => {
    const b64u = (value: string) => Buffer.from(value, "utf8").toString("base64url");
    const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${b64u(JSON.stringify({ email: EMAIL, exp: 1793000000 }))}.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWduYXR1cmU`;
    const itsdangerous = `${b64u(JSON.stringify({ email: EMAIL }))}.ZxYwVu.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
    const djangoSigned = `${b64u(JSON.stringify({ e: EMAIL }))}:1tA7Bc:c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
    const railsSigned = `${b64(JSON.stringify({ email: EMAIL }))}--0a1b2c3d4e5f60718293a4b5c6d7e8f901234567`;
    const padding = Array.from({ length: 70 }, (_, index) => `p${index}=1`).join("&");
    const fiveFold = [1, 2, 3, 4, 5].reduce((value) => encodeURIComponent(value), EMAIL);
    const [local, domain] = [EMAIL.slice(0, EMAIL.lastIndexOf("@")), EMAIL.slice(EMAIL.lastIndexOf("@") + 1)];
    const mixedCase = "Member.One+Tag@Mail-Fixture.Test";
    const echoed: ReadonlyArray<readonly [string, string[]]> = [
      ["a JWT payload carrying the address (query value)", [`https://site.test/welcome?token=${jwt}`, FINAL]],
      ["an itsdangerous-style dotted value (path segment)", [`https://site.test/welcome/${itsdangerous}`, FINAL]],
      ["a Django-signing-style colon value", [`https://site.test/welcome?s=${djangoSigned}`, FINAL]],
      ["a Rails-MessageVerifier-style value, percent-encoded", [`https://site.test/welcome?d=${encodeURIComponent(railsSigned)}`, FINAL]],
      ["the address split over two parameters", [`https://site.test/welcome?u=${encodeURIComponent(local)}&d=${domain}`, FINAL]],
      ["the address split over two hops", [`https://site.test/a?u=${encodeURIComponent(local)}`, `https://site.test/b?d=${b64u(domain)}`, FINAL]],
      ["the address after 128 URL components", [`https://site.test/welcome?${padding}&e=${b64u(EMAIL)}`, FINAL]],
      ["the address after 4096 characters of one component", [`https://site.test/welcome?${padding}&e=${"x".repeat(4_200)}${encodeURIComponent(EMAIL)}`, FINAL]],
      ["base64url of the upper-case address", [`https://site.test/done?d=${b64u(EMAIL.toUpperCase())}`, FINAL]],
      ["base64url of a mixed-case address", [`https://site.test/done?d=${b64u(mixedCase)}`, FINAL]],
      ["upper-case hex", [`https://site.test/done?h=${Buffer.from(EMAIL).toString("hex").toUpperCase()}`, FINAL]],
      ["hex glued to other hex digits", [`https://site.test/done?h=0f${Buffer.from(EMAIL).toString("hex")}a`, FINAL]],
      ["base64 at byte alignment 1, glued to other base64 characters", [`https://site.test/done?d=Qk${b64u(`x${EMAIL}`)}`, FINAL]],
      ["base64 at byte alignment 2", [`https://site.test/done?d=${b64u(`xy${EMAIL}!`)}`, FINAL]],
      ["base64url of a query string with the address percent-encoded", [`https://site.test/done?state=${b64u(`next=/home&email=${encodeURIComponent(EMAIL)}`)}`, FINAL]],
      ["a JWT inside a base64url state parameter", [`https://site.test/done?state=${b64u(`{"t":"${jwt}"}`)}`, FINAL]],
      ["the address behind a malformed percent sequence", [`https://site.test/done?x=%&y=%E0%A4%A&e=${encodeURIComponent(encodeURIComponent(EMAIL))}`, FINAL]],
      ["the address as a path segment after a long opaque one", [`https://site.test/${"a".repeat(300)}/${encodeURIComponent(EMAIL)}`, FINAL]],
      ["the address in the fragment of the issued link", [`${LINK}#${b64u(EMAIL)}`, FINAL]],
    ];
    it.each(echoed)("refuses %s (account_status_unproven)", (_label, navigatedUrls) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    const unverifiable: ReadonlyArray<readonly [string, string[]]> = [
      ["the address percent-encoded five times (beyond 4 rounds)", [`https://site.test/welcome?e=${fiveFold}`, FINAL]],
      ["any value percent-encoded beyond 4 rounds", [`https://site.test/welcome?x=${[1, 2, 3, 4, 5].reduce((value) => encodeURIComponent(value), "a/b")}`, FINAL]],
      ["a URL longer than 16384 characters", [`https://site.test/welcome?t=${"Qm9wN2xY".repeat(2_100)}`, FINAL]],
      ["more than 64 navigated URLs", Array.from({ length: 65 }, (_, index) => `https://site.test/hop/${index}`)],
    ];
    it.each(unverifiable)("refuses %s when nothing else refuses (echo_unverifiable)", (_label, navigatedUrls) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:echo_unverifiable" });
    });

    it.each([
      ["an opaque token link", [LINK, FINAL]],
      ["a JWT whose payload carries only a user id", [`https://site.test/welcome?token=eyJhbGciOiJIUzI1NiJ9.${b64u(JSON.stringify({ sub: "usr_8f2k", exp: 1793000000 }))}.c2lnbmF0dXJl`, FINAL]],
      ["the login identifier in the link (J3d)", [`https://site.test/verify?key=Z9xQ2mR7vT4pL8sW3nB6&login=${LOGIN}`, FINAL]],
      ["the address's local part alone", [`https://site.test/verify?key=Z9xQ2mR7vT4pL8sW3nB6&u=${encodeURIComponent(local)}`, FINAL]],
      ["the address's domain alone", [`https://site.test/verify?key=Z9xQ2mR7vT4pL8sW3nB6&mx=${domain}`, FINAL]],
      ["a long opaque token under the length bound", [`https://site.test/verify?token=${"Qm9wN2xY".repeat(1_000)}`, FINAL]],
      ["four percent-encoding rounds of another value", [`https://site.test/verify?x=${[1, 2, 3, 4].reduce((value) => encodeURIComponent(value), "a/b")}`, FINAL]],
      ["64 navigated URLs", Array.from({ length: 64 }, (_, index) => `https://site.test/hop/${index}`)],
    ] as const)("still completes on %s", (_label, navigatedUrls) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [...navigatedUrls] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("keeps account_status_unproven for a found echo and echo_unverifiable before session_unchanged (14.3 item 5)", () => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?token=${jwt}`], sessionChanged: false } })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?e=${fiveFold}`], sessionChanged: false } })).toMatchObject({ verified: false, reason: "email_verification:echo_unverifiable" });
      // A page another rule refuses keeps that rule's code, however unverifiable its URLs are.
      expect(classify(account("Site\nYour account has been confirmed."), { binding: { navigatedUrls: [`https://site.test/welcome?e=${fiveFold}`] } })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
      expect(classify(account(STATUS), { before: account("Site\nLogout"), binding: { navigatedUrls: [`https://site.test/welcome?e=${fiveFold}`] } })).toMatchObject({ verified: false, reason: "email_verification:preexisting_session" });
    });
  });

  /**
   * SEC-W5-R1-01 and FBPA-W5-R1-01 (LEAD DECISIONS 14.5 item 1): every A5 bound refuses, none clears. Before this repair
   * a view at the binary-depth bound was not decoded further and set no bound, and a compressed value was never
   * inflated, so the address three base64url layers deep, or inside an itsdangerous / Django `compress=True` payload or
   * a gzip value, read CLEAR and the landing completed (the security reviewer's probe, w5/reviews/security-r1/probes,
   * rules "A5 depth bound" and "A5 compressed"). Now:
   * - a zlib, gzip or raw-deflate value is inflated (bounded, 64 KiB output) before the search, so the address inside
   *   it is found (account_status_unproven);
   * - the encoded-identity search reads every view, so the address one encoding past the last decoded layer is found;
   * - at the binary-depth bound, a remaining base64 or hex run long enough to carry the identity whose decoding is
   *   printable text, or starts with a zlib or gzip header, or inflates as raw deflate, makes the search unverifiable
   *   (echo_unverifiable): too deeply encoded to check is uncertain, never clear. So is an inflation past its cap.
   * Random-byte tokens decode to neither printable text nor a compressed stream, so they stay CLEAR (pinned below with
   * the fixture's token shapes and 32-byte random tokens): GREEN is unaffected.
   */
  describe("A5 bounds refuse, never clear: nesting past the binary depth and compressed serialisations (SEC-W5-R1-01, FBPA-W5-R1-01)", () => {
    const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");
    const hex = (value: string | Buffer) => Buffer.from(value).toString("hex");
    const layers = (count: number, value: string) => Array.from({ length: count }).reduce<string>((encoded) => b64u(encoded), value);
    // itsdangerous URLSafeSerializer and Django signing.dumps(compress=True) emit "." + base64url(zlib(json)) when
    // compression shortens the payload; the reviewer's payload, shortened by zlib.
    const longJson = JSON.stringify({ email: EMAIL, next: "/account/settings/profile/notifications/preferences", ref: "/account/settings/profile/notifications/preferences", flags: "a".repeat(40) });
    const itsdangerousCompressed = `.${b64u(deflateSync(Buffer.from(longJson, "utf8")))}.ZxYwVu.c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
    const djangoCompressed = `.${b64u(deflateSync(Buffer.from(longJson, "utf8")))}:1tA7Bc:c2lnbmF0dXJlLXNpZ25hdHVyZQ`;
    const stateBlob = b64u(JSON.stringify({ next: `/c?s=${b64u(JSON.stringify({ e: hex(EMAIL), t: 1793000000 }))}`, n: "x1" }));
    const echoed: ReadonlyArray<readonly [string, string]> = [
      ["the address base64url-encoded three times", `https://site.test/welcome?d=${layers(3, EMAIL)}`],
      ["hex inside base64url inside base64url (three layers)", `https://site.test/welcome?d=${b64u(b64u(hex(EMAIL)))}`],
      ["a state blob: base64url JSON, a next URL, base64url JSON, the hex address", `https://site.test/welcome?state=${stateBlob}`],
      ["an itsdangerous compressed payload (leading '.', zlib) in a path segment", `https://site.test/welcome/${itsdangerousCompressed}`],
      ["a Django signing compress=True payload, percent-encoded", `https://site.test/welcome?s=${encodeURIComponent(djangoCompressed)}`],
      ["a gzip query value (base64url)", `https://site.test/welcome?d=${b64u(gzipSync(Buffer.from(JSON.stringify({ email: EMAIL }), "utf8")))}`],
      ["a gzip query value (standard base64, percent-encoded)", `https://site.test/welcome?d=${encodeURIComponent(gzipSync(Buffer.from(EMAIL, "utf8")).toString("base64"))}`],
      ["a raw-deflate value (a SAML HTTP-Redirect-style parameter)", `https://site.test/welcome?SAMLRequest=${encodeURIComponent(deflateRawSync(Buffer.from(`<samlp:AuthnRequest><saml:Subject>${EMAIL}</saml:Subject></samlp:AuthnRequest>`, "utf8")).toString("base64"))}`],
      ["a hex-encoded zlib value", `https://site.test/welcome?z=${hex(deflateSync(Buffer.from(EMAIL, "utf8")))}`],
      ["a gzip value inside a base64url JSON state", `https://site.test/welcome?state=${b64u(JSON.stringify({ g: b64u(gzipSync(Buffer.from(EMAIL, "utf8"))) }))}`],
    ];
    it.each(echoed)("finds the address in %s (account_status_unproven)", (_label, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    const zlibBomb = deflateSync(Buffer.concat([Buffer.alloc(70_000, 0x61), Buffer.from(EMAIL, "utf8")]));
    const unverifiable: ReadonlyArray<readonly [string, string]> = [
      ["the address base64url-encoded four times", `https://site.test/welcome?d=${layers(4, EMAIL)}`],
      ["the address base64url-encoded five times", `https://site.test/welcome?d=${layers(5, EMAIL)}`],
      ["a zlib payload three base64url layers deep", `https://site.test/welcome?d=${b64u(b64u(b64u(deflateSync(Buffer.from(longJson, "utf8")))))}`],
      ["a gzip payload three base64url layers deep", `https://site.test/welcome?d=${b64u(b64u(b64u(gzipSync(Buffer.from(EMAIL, "utf8")))))}`],
      ["a zlib value whose output passes the 64 KiB inflation cap", `https://site.test/welcome?z=${b64u(zlibBomb)}`],
      // The coverage cost, stated: printable text past the binary-depth bound (three layers) is uncertain whatever it says.
      ["printable text that is not the address, three base64url layers deep", `https://site.test/welcome?d=${layers(3, "an opaque but printable session note")}`],
    ];
    it.each(unverifiable)("refuses %s when nothing else refuses (echo_unverifiable)", (_label, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:echo_unverifiable" });
    });

    it("keeps the reviewer's control (the address base64url-encoded twice) and the r0 matrix refused", () => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${layers(2, EMAIL)}`, FINAL] } })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["a JWT whose payload carries only a user id, inside a base64url state", `https://site.test/welcome?state=${b64u(JSON.stringify({ t: `eyJhbGciOiJIUzI1NiJ9.${b64u(JSON.stringify({ sub: "usr_8f2k", exp: 1793000000 }))}.c2lnbmF0dXJl` }))}`],
      ["a zlib value that carries no address", `https://site.test/welcome?z=${b64u(deflateSync(Buffer.from(JSON.stringify({ next: "/account/settings", n: 3 }), "utf8")))}`],
      ["a gzip value that carries no address", `https://site.test/welcome?g=${b64u(gzipSync(Buffer.from("opaque-session-reference-0193", "utf8")))}`],
      ["printable text that is not the address, two base64url layers deep", `https://site.test/welcome?d=${layers(2, "an opaque but printable session note")}`],
    ])("still completes on %s", (_label, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    /**
     * GREEN stays automatic (LEAD DECISIONS 14.5 item 1): random-byte tokens decode to neither printable text nor a
     * compressed stream, so the bound never fires on them. Deterministic draws (SHA-256 of a counter, so a run is
     * reproducible) of the fixture's token shapes and of 32-byte random tokens, each in an issued link and beside the
     * fixture's settled landing URL, all complete. The 2,800 classifications take a few seconds alone and longer beside
     * the whole worker tree, hence the explicit timeout.
     */
    it("keeps the fixture's token shapes and 32-byte random tokens CLEAR (GREEN unaffected)", () => {
      const bytes = (label: string, index: number, length = 32) => {
        const out: Buffer[] = [];
        for (let block = 0; out.length * 32 < length; block += 1) out.push(createHash("sha256").update(`${label}:${index}:${block}`).digest());
        return Buffer.concat(out).subarray(0, length);
      };
      // apps/fixture/src/verification-token.ts at 3e1f801: "vrf_" and ten pairs of a distinct consonant and a distinct digit.
      const fixtureToken = (index: number) => {
        const draw = bytes("fixture", index, 20);
        const letters = [..."bcdghjklmnpqstwxzBCDFGHJKLMNPQRSTVWXZ"];
        const digits = [..."0123456789"];
        for (let at = 0; at < 10; at += 1) {
          const l = at + (draw[at]! % (letters.length - at)); [letters[at], letters[l]] = [letters[l]!, letters[at]!];
          const d = at + (draw[10 + at]! % (digits.length - at)); [digits[at], digits[d]] = [digits[d]!, digits[at]!];
        }
        return `vrf_${Array.from({ length: 10 }, (_, at) => `${letters[at]}${digits[at]}`).join("")}`;
      };
      const shapes: ReadonlyArray<readonly [string, (index: number) => string]> = [
        ["the fixture token (3e1f801)", fixtureToken],
        ["the earlier fixture token, vrf_ + base64url(16 bytes)", (index) => `vrf_${b64u(bytes("vrf16", index, 16))}`],
        ["32 random bytes, base64url", (index) => b64u(bytes("b64u", index))],
        ["32 random bytes, padded base64, percent-encoded", (index) => encodeURIComponent(bytes("b64", index).toString("base64"))],
        ["32 random bytes, hex", (index) => hex(bytes("hex", index))],
        ["32 random bytes, upper-case hex", (index) => hex(bytes("HEX", index)).toUpperCase()],
        ["a Rails-style random value: base64(32 bytes)--hex(20 bytes)", (index) => encodeURIComponent(`${bytes("rails", index).toString("base64")}--${hex(bytes("sig", index, 20))}`)],
      ];
      const failures: string[] = [];
      for (const [shape, token] of shapes) {
        for (let index = 0; index < 400; index += 1) {
          const result = classifyAccountBoundEmailVerification(ANCHOR, account(STATUS), binding({ navigatedUrls: [`https://site.test/verify?token=${token(index)}`, FINAL] }));
          if (!result.verified) failures.push(`${shape}#${index}:${result.reason}`);
        }
      }
      expect(failures).toEqual([]);
    }, 120_000);
  });

  /**
   * FBPA-W5-R2-01 (LEAD DECISIONS 14.6 item 1): one layer of zlib, gzip or raw deflate is the inflate budget. An inflated
   * output that is itself a zlib or gzip stream (a second compression layer), or a decoded run at the binary-depth bound
   * that inflates into one, spends that budget: the search is unverifiable (echo_unverifiable), never clear. Ported from
   * the fbpa-r2 reviewer's probe (w5/reviews/fbpa-r2/P4-nested-compression.jsonl): before this repair every row below
   * completed (verified, reason null), because the second layer was neither inflated nor bounded.
   *
   * Repair round 4 (SEC-W5-R3-01): a stream may also start at a zlib or gzip header inside a decoding. An outer layer that
   * cannot shrink a compressed inner stream stores it verbatim (a stored deflate block), which exposes the inner header,
   * and the inner layer is then inflated as the one layer: the address is FOUND, the more specific refusal
   * (account_status_unproven; an echo wins over a bound, 14.3 item 5). Each row keeps the reviewer's input and states the
   * refusal it now gets. So that the second-layer rule stays pinned on its own, the rows whose inner stream is stored
   * verbatim also have a variant whose inner stream is followed by zero padding: the outer layer then Huffman-codes it,
   * its header is not byte-aligned inside the outer decoding, and only the second-layer rule refuses (echo_unverifiable).
   */
  describe("A5: a second compression layer spends the inflate budget and refuses (FBPA-W5-R2-01)", () => {
    const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");
    const json = Buffer.from(JSON.stringify({ email: EMAIL, next: "/account/settings/profile/notifications" }), "utf8");
    const padded = (stream: Buffer) => Buffer.concat([stream, Buffer.alloc(96)]);
    const FOUND = "email_verification:account_status_unproven";
    const BOUND = "email_verification:echo_unverifiable";
    const twice: ReadonlyArray<readonly [string, string, string]> = [
      ["zlib(zlib(json)), base64url", FOUND, b64u(deflateSync(deflateSync(json)))],
      ["gzip(gzip(json)), base64url", BOUND, b64u(gzipSync(gzipSync(json)))],
      ["zlib(gzip(json)), base64url", BOUND, b64u(deflateSync(gzipSync(json)))],
      ["gzip(zlib(json)), standard base64, percent-encoded", FOUND, encodeURIComponent(gzipSync(deflateSync(json)).toString("base64"))],
      ["raw(zlib(json)), base64url", FOUND, b64u(deflateRawSync(deflateSync(json)))],
      ["raw(gzip(json)), base64url", BOUND, b64u(deflateRawSync(gzipSync(json)))],
      ["zlib(zlib(json)), hex", FOUND, Buffer.from(deflateSync(deflateSync(json))).toString("hex")],
      ["an itsdangerous-like '.' + base64url(zlib(zlib(json))) with a timestamp and a signature", FOUND, encodeURIComponent(`.${b64u(deflateSync(deflateSync(json)))}.ZxYwVu.c2lnbmF0dXJl`)],
      ["zlib(zlib(json)) one base64url layer deep inside a JSON state", FOUND, b64u(JSON.stringify({ z: b64u(deflateSync(deflateSync(json))), n: 1 }))],
      // The second-layer rule alone: the inner zlib stream followed by zero padding, Huffman-coded by the outer layer.
      ["zlib(zlib(json) + zero padding), base64url", BOUND, b64u(deflateSync(padded(deflateSync(json))))],
      ["gzip(zlib(json) + zero padding), standard base64, percent-encoded", BOUND, encodeURIComponent(gzipSync(padded(deflateSync(json))).toString("base64"))],
      ["raw(zlib(json) + zero padding), base64url", BOUND, b64u(deflateRawSync(padded(deflateSync(json))))],
      ["zlib(zlib(json) + zero padding), hex", BOUND, Buffer.from(deflateSync(padded(deflateSync(json)))).toString("hex")],
      ["an itsdangerous-like '.' + base64url(zlib(zlib(json) + zero padding))", BOUND, encodeURIComponent(`.${b64u(deflateSync(padded(deflateSync(json))))}.ZxYwVu.c2lnbmF0dXJl`)],
      ["zlib(zlib(json) + zero padding) one base64url layer deep inside a JSON state", BOUND, b64u(JSON.stringify({ z: b64u(deflateSync(padded(deflateSync(json)))), n: 1 }))],
    ];
    it.each(twice)("refuses %s with %s when nothing else refuses", (_label, reason, value) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason });
    });

    it("refuses a zlib(zlib) value at the binary-depth bound (two base64url layers above it) when nothing else refuses", () => {
      // Stored verbatim by the outer layer, the inner stream is found by its header one layer above the bound.
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(b64u(deflateSync(deflateSync(json))))}`, FINAL] } })).toMatchObject({ verified: false, reason: FOUND });
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(b64u(deflateSync(padded(deflateSync(json)))))}`, FINAL] } })).toMatchObject({ verified: false, reason: BOUND });
    });

    it("keeps a found address the more specific outcome: one zlib layer, and zlib(base64url(zlib(json))), are found (account_status_unproven)", () => {
      for (const value of [b64u(deflateSync(json)), b64u(deflateSync(Buffer.from(b64u(deflateSync(json)))))]) {
        expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      }
    });

    it("still completes on a single compressed layer that carries no address", () => {
      const clean = Buffer.from(JSON.stringify({ next: "/account/settings/profile/notifications", n: 3 }), "utf8");
      for (const value of [b64u(deflateSync(clean)), b64u(gzipSync(clean)), encodeURIComponent(deflateRawSync(clean).toString("base64"))]) {
        expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
      }
    });
  });

  /**
   * FBPA-W5-R3-01 (LEAD DECISIONS 14.8 item 1): a header-bearing inflated output is a second layer when a LENIENT inflate
   * (the first layer's Z_SYNC_FLUSH options and output cap) decodes it without error into non-empty output; its check
   * value is not required. Round 3 required a complete inner stream, so an inner stream whose trailer was dropped, or
   * that a streaming compressor only sync-flushed, read CLEAR, while a decoy that inflates leniently still recovered the
   * address. Ported from the fbpa reviewer's probe (w5/reviews/fbpa-r3/P1-nested-r3.jsonl,
   * probes/zz-fbpa-r3-nested.probe.test.ts.txt): before this repair every reviewer row below completed (verified, reason
   * null). Two of them now find the address instead (their outer layer stores the inner stream verbatim, whose header
   * SEC-W5-R3-01's scan reaches; account_status_unproven); their variants with a gzip inner stream (whose zero-filled
   * header the outer layer Huffman-codes) pin the lenient rule alone.
   * SEC-W5-R3-03 (refusal-only, beyond 14.8 item 1): a header-bearing output whose deflate body decodes (raw, leniently)
   * also counts, so a wrong check value or data after the stream does not clear it either.
   */
  describe("A5: a second compression layer counts without its check value (FBPA-W5-R3-01, SEC-W5-R3-03)", () => {
    const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");
    const json = Buffer.from(JSON.stringify({ email: EMAIL, next: "/account/settings/profile/notifications" }), "utf8");
    const FOUND = "email_verification:account_status_unproven";
    const BOUND = "email_verification:echo_unverifiable";
    const zlibNoTrailer = (bytes: Buffer) => { const stream = deflateSync(bytes); return stream.subarray(0, stream.length - 4); };
    const gzipNoTrailer = (bytes: Buffer) => { const stream = gzipSync(bytes); return stream.subarray(0, stream.length - 8); };
    const sync = { finishFlush: zlibConstants.Z_SYNC_FLUSH };
    const zlibBadCheck = (bytes: Buffer) => { const stream = Buffer.from(deflateSync(bytes)); stream[stream.length - 1] ^= 0xff; return stream; };
    const truncated: ReadonlyArray<readonly [string, string, string]> = [
      ["zlib(zlib(json) without its adler32 trailer), base64url", BOUND, b64u(deflateSync(zlibNoTrailer(json)))],
      ["gzip(gzip(json) without its CRC32 and ISIZE trailer), base64url", BOUND, b64u(gzipSync(gzipNoTrailer(json)))],
      ["zlib(gzip(json) without its trailer), base64url", BOUND, b64u(deflateSync(gzipNoTrailer(json)))],
      ["raw(zlib(json) without its trailer), base64url", FOUND, b64u(deflateRawSync(zlibNoTrailer(json)))],
      ["zlib(a sync-flushed zlib(json) with no final block), base64url", FOUND, b64u(deflateSync(deflateSync(json, sync)))],
      ["zlib(zlib(json) without its trailer), hex", BOUND, deflateSync(zlibNoTrailer(json)).toString("hex")],
      ["an itsdangerous-like '.' + base64url(zlib(zlib(json) without its trailer)) with a timestamp and a signature", BOUND, encodeURIComponent(`.${b64u(deflateSync(zlibNoTrailer(json)))}.ZxYwVu.c2lnbmF0dXJl`)],
      // The lenient rule alone where the zlib-inner rows above are found: gzip inner streams, Huffman-coded by the outer layer.
      ["raw(gzip(json) without its trailer), base64url", BOUND, b64u(deflateRawSync(gzipNoTrailer(json)))],
      ["zlib(a sync-flushed gzip(json) with no final block), base64url", BOUND, b64u(deflateSync(gzipSync(json, sync)))],
    ];
    it.each(truncated)("refuses %s with %s when nothing else refuses", (_label, reason, value) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason });
    });

    it.each([
      ["zlib(zlib(json) with a corrupted adler32)", b64u(deflateSync(zlibBadCheck(json)))],
      ["zlib(gzip(json) followed by 8 bytes of other data)", b64u(deflateSync(Buffer.concat([gzipSync(json), Buffer.from("trailing")])))],
      ["zlib(gzip(json) followed by 2 bytes of other data)", b64u(deflateSync(Buffer.concat([gzipSync(json), Buffer.from("xx")])))],
    ])("SEC-W5-R3-03: refuses %s when nothing else refuses (echo_unverifiable)", (_label, value) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });

    /**
     * FBPA-W5-R3-03 (LEAD DECISIONS 14.8 item 3): the depth-bound clause of the second-layer rule has a case of its own.
     * raw(zlib(json) + zero padding) three base64url layers deep: the run left at the binary-depth bound decodes to
     * raw-deflate bytes (no header, no text, no inner header byte-aligned in them), which inflate into a zlib stream
     * followed by zeros, which carries no text either; only that output being a second layer marks the run as one that
     * could still carry the identity.
     */
    it("refuses raw(zlib(json)) past the binary-depth bound through the second-layer clause alone (echo_unverifiable)", () => {
      const deep = b64u(b64u(b64u(deflateRawSync(Buffer.concat([deflateSync(json), Buffer.alloc(96)])))));
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${deep}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });

    it("still completes on a single layer whose output only starts like a zlib header (its body does not inflate), and on a lone truncated layer that carries no address", () => {
      const clean = Buffer.from(JSON.stringify({ next: "/account/settings/profile/notifications", n: 3 }), "utf8");
      for (const value of [b64u(zlibNoTrailer(clean)), b64u(gzipNoTrailer(clean)), b64u(deflateSync(Buffer.concat([Buffer.from([0x78, 0x9c]), Buffer.from("not a deflate body at all", "utf8")])))]) {
        expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
      }
    });
  });

  /**
   * SEC-W5-R3-01 (LEAD DECISIONS 14.6 item 1: one layer of zlib, gzip or raw deflate, wherever the value sits). '/', '-'
   * and '_' are base64url characters, so a compressed value glued to a path or a prefix ("/account/confirmed/<v>",
   * "state_<v>", "confirmed-<v>") formed one base64 run with what precedes it. Its four character offsets align the
   * value's bytes but start each decoding before them, and an inflate only ever started at byte 0, so nothing inflated and
   * the echo read CLEAR (uncompressed values survive the lossy prefix; a compressed stream does not). A stream may now
   * also start right after each separator character of the run ('/', '+', '-', '_') that the decoding's alignment puts
   * on a byte boundary, and at each zlib or gzip header inside a decoding. Ported from the security reviewer's probe and
   * fuzz (w5/reviews/security-r3/12-observer-unit-r3.jsonl, 14-a5-fuzz.jsonl; probes/email-verification-evidence.
   * security-r3.probe.test.ts and security-r3-a5-fuzz.probe.test.ts): before this repair the glued rows completed
   * (verified, reason null), and the fuzz completed 139 of 6,000 echoes, all compressed values in a path segment.
   */
  describe("A5: one compression layer glued to a path or a prefix (SEC-W5-R3-01)", () => {
    const SECOND = "member-qwhzkxnvbrtp@mailbox-qwhzkxnvbrtp.test";
    const b64u = (bytes: Buffer) => bytes.toString("base64url");
    const state = (email: string) => Buffer.from(JSON.stringify({ email, next: "/account/settings/profile/notifications" }), "utf8");
    const refusedFor = (email: string, url: string) => classify(account(`Email address ${email} confirmed.`), { binding: { email, navigatedUrls: [url, FINAL] } });
    const glued: ReadonlyArray<readonly [string, (email: string) => string]> = [
      ["a path segment /account/confirmed/<base64url(zlib(json))>", (email) => `https://site.test/account/confirmed/${b64u(deflateSync(state(email)))}`],
      ["a path segment /account/confirmed/<base64url(gzip(json))>", (email) => `https://site.test/account/confirmed/${b64u(gzipSync(state(email)))}`],
      ["a path segment /account/confirmed/<base64url(raw(json))>", (email) => `https://site.test/account/confirmed/${b64u(deflateRawSync(state(email)))}`],
      ["a path segment /account/confirmed/<base64(zlib(json)), percent-encoded>", (email) => `https://site.test/account/confirmed/${encodeURIComponent(deflateSync(state(email)).toString("base64"))}`],
      ["a path segment /confirm/<base64url(zlib(address))>", (email) => `https://site.test/confirm/${b64u(deflateSync(Buffer.from(email, "utf8")))}`],
      ["a path segment /welcome/state/<base64url(zlib(json))> before an opaque token", (email) => `https://site.test/welcome/state/${b64u(deflateSync(state(email)))}?token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq`],
      ["a query value glued behind 'state_' (base64url(zlib(json)))", (email) => `https://site.test/account/confirmed?s=state_${b64u(deflateSync(state(email)))}`],
      ["a query value glued behind 'state_' (base64url(raw(json)))", (email) => `https://site.test/account/confirmed?s=state_${b64u(deflateRawSync(state(email)))}`],
      ["a path glued behind '-' (/account/confirmed-<base64url(zlib(json))>)", (email) => `https://site.test/account/confirmed-${b64u(deflateSync(state(email)))}`],
      ["a path glued behind '-' (/account/confirmed-<base64url(raw(json))>)", (email) => `https://site.test/account/confirmed-${b64u(deflateRawSync(state(email)))}`],
      ["a JSON value 'v2/state/<base64url(zlib(json))>' one base64url layer deep", (email) => `https://site.test/account/confirmed?o=${b64u(Buffer.from(JSON.stringify({ s: `v2/state/${b64u(deflateSync(state(email)))}` }), "utf8"))}`],
      ["a zlib value glued behind letters with no separator ('sessionstate<base64url(zlib(json))>')", (email) => `https://site.test/account/confirmed?s=sessionstate${b64u(deflateSync(state(email)))}`],
      ["a gzip value glued behind letters with no separator ('sessionstate<base64url(gzip(json))>')", (email) => `https://site.test/account/confirmed?s=sessionstate${b64u(gzipSync(state(email)))}`],
      ["a hex zlib value glued behind hex letters ('cafe<hex(zlib(json))>')", (email) => `https://site.test/account/confirmed?s=cafe${deflateSync(state(email)).toString("hex")}`],
    ];
    it.each(glued)("finds the address in %s (account_status_unproven)", (_label, url) => {
      for (const email of [EMAIL, SECOND]) expect(refusedFor(email, url(email))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it("keeps the aligned controls refused: the '.'-prefixed itsdangerous form, a bare query value, a 3-character path prefix, hex, and a percent-encoded path in a redirect parameter", () => {
      for (const url of [
        `https://site.test/r?next=${encodeURIComponent(`/account/confirmed/${b64u(deflateSync(state(EMAIL)))}`)}`,
        `https://site.test/account/confirmed/.${b64u(deflateSync(state(EMAIL)))}.ZxYwVu.c2lnbmF0dXJl`,
        `https://site.test/account/confirmed?s=${b64u(deflateSync(state(EMAIL)))}`,
        `https://site.test/c/${b64u(deflateSync(state(EMAIL)))}`,
        `https://site.test/account/confirmed/${deflateSync(state(EMAIL)).toString("hex")}`,
      ]) expect(refusedFor(EMAIL, url)).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it("refuses a glued compressed path value past the binary-depth bound (two base64url layers above it) when nothing else refuses (echo_unverifiable)", () => {
      // At the bound the run is not decoded further; it could still carry the identity only through its stream starts.
      for (const compress of [deflateSync, deflateRawSync]) {
        const deep = b64u(Buffer.from(b64u(Buffer.from(`/account/confirmed/${b64u(compress(state(EMAIL)))}`, "utf8")), "utf8"));
        expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${deep}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:echo_unverifiable" });
      }
    });

    it("refuses when the stream starts exceed the inflation budget (echo_unverifiable), and keeps one such URL clear", () => {
      // "-777" repeated: every '-' starts an aligned stream whose first byte (0xEF) is an invalid deflate block, so each
      // attempt fails at once and adds no view; 2,250 of them per URL, four URLs, pass the 8,192-attempt budget.
      const urls = [1, 2, 3, 4].map((index) => `https://site.test/s${index}?v=${"-777".repeat(2_250)}`);
      expect(classify(account(STATUS), { binding: { navigatedUrls: [...urls, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:echo_unverifiable" });
      expect(classify(account(STATUS), { binding: { navigatedUrls: [urls[0]!, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("still completes on a glued compressed path value that carries no address", () => {
      const clean = Buffer.from(JSON.stringify({ next: "/account/settings/profile/notifications", n: 7 }), "utf8");
      for (const url of [
        `https://site.test/account/confirmed/${b64u(deflateSync(clean))}`,
        `https://site.test/account/confirmed-${b64u(gzipSync(clean))}`,
        `https://site.test/account/confirmed?s=state_${b64u(deflateRawSync(clean))}`,
      ]) expect(classify(account(STATUS), { binding: { navigatedUrls: [url, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    /**
     * The reviewer's seeded generator (mulberry32, seed 20261026), restricted to the class it found: one compression
     * layer somewhere in up to four binary layers (base64, base64url, hex, upper-case hex, the Ruby/Python/PHP wrapped
     * forms; JSON, PHP-escaped and System.Text.Json-escaped containers; JWT, itsdangerous, Django-signing and
     * Rails-MessageVerifier outer shapes), placed as a path segment. Every case is an echo stated as a complete status
     * line with C1 true, so A5 is the only rule that can refuse: none may complete.
     */
    it("never completes on a seeded fuzz of compressed echoes placed as a path segment", () => {
      const prng = (seed: number) => {
        let a = seed >>> 0;
        return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      };
      const random = prng(20261026);
      const pick = <T,>(items: ReadonlyArray<T>) => items[Math.floor(random() * items.length)]!;
      const wrap = (encoded: string, width: number, newline: string) => `${(encoded.match(new RegExp(`.{1,${width}}`, "gu")) ?? []).join(newline)}${newline}`;
      const encoders: ReadonlyArray<(bytes: Buffer) => string> = [
        (bytes) => bytes.toString("base64"), (bytes) => bytes.toString("base64url"), (bytes) => bytes.toString("hex"), (bytes) => bytes.toString("hex").toUpperCase(),
        (bytes) => wrap(bytes.toString("base64"), 60, "\n"), (bytes) => wrap(bytes.toString("base64"), 76, "\n"), (bytes) => wrap(bytes.toString("base64"), 76, "\r\n"),
      ];
      const compressors: ReadonlyArray<(bytes: Buffer) => Buffer> = [(bytes) => deflateSync(bytes), (bytes) => gzipSync(bytes), (bytes) => deflateRawSync(bytes)];
      const containers: ReadonlyArray<(value: string) => string> = [
        (value) => value,
        (value) => JSON.stringify({ n: "x".repeat(Math.floor(random() * 40)), v: value, next: "/account/settings/profile/notifications", t: 1793000000 }),
        (value) => JSON.stringify({ n: "x".repeat(Math.floor(random() * 40)), v: value, next: "/account/settings" }).replace(/\//gu, "\\/"),
        (value) => JSON.stringify({ n: "x".repeat(Math.floor(random() * 40)), v: value, next: "/a?b=1&c=2" }).replace(/\+/gu, "\\u002B").replace(/&/gu, "\\u0026"),
      ];
      const SIG = "c2lnbmF0dXJlLXNpZ25hdHVyZQ";
      const completed: string[] = [];
      for (let index = 0; index < 400; index += 1) {
        const email = pick([EMAIL, SECOND, "user.demo@example.test"]);
        const layers = 1 + Math.floor(random() * 4);
        const compressAt = Math.floor(random() * layers);
        const compressor = pick(compressors);
        let value = random() < 0.5 ? email : JSON.stringify({ email, next: "/account/settings/profile/notifications", n: Math.floor(random() * 1e6) });
        for (let layer = 0; layer < layers; layer += 1) {
          value = (layer === 0 ? containers[0]! : pick(containers))(value);
          let bytes: Buffer = Buffer.from(value, "utf8");
          if (layer === compressAt) bytes = compressor(bytes);
          value = pick(encoders)(bytes);
        }
        const shape = random();
        if (shape < 0.1) value = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ s: value, iat: 1793000000 }), "utf8").toString("base64url")}.${SIG}`;
        else if (shape < 0.2) value = `.${deflateSync(Buffer.from(JSON.stringify({ s: value }), "utf8")).toString("base64url")}.ZxYwVu.${SIG}`;
        else if (shape < 0.3) value = `${Buffer.from(JSON.stringify({ s: value }), "utf8").toString("base64url")}:1tHvQk:${SIG}`;
        else if (shape < 0.4) value = `${Buffer.from(JSON.stringify({ _rails: { message: Buffer.from(JSON.stringify(value)).toString("base64"), exp: null, pur: "state" } })).toString("base64")}--${createHash("sha1").update(value).digest("hex")}`;
        const result = classifyAccountBoundEmailVerification(ANCHOR, account(`Email address ${email} confirmed.`), binding({ email, navigatedUrls: [`https://site.test/account/confirmed/${encodeURIComponent(value)}`, FINAL] }));
        if (result.verified) completed.push(`#${index} layers=${layers} compressAt=${compressAt}`);
      }
      expect(completed).toEqual([]);
    }, 120_000);
  });

  /**
   * SEC-W5-R4-03 and FBPA-W5-R4-03 (LEAD DECISIONS 14.11 item 3): versioned or length-prefixed tokens are common, so a
   * second, header-bearing compression layer glued behind a short prefix INSIDE the first layer's output ("v1:", a type
   * byte, a 4-byte length) spends the one-layer budget too. On df961d4 the second-layer test looked only at byte 0 of an
   * inflated output, so such an output was read as lossy text and the echo read CLEAR, while a decoy that inflates the
   * outer layer, drops the prefix and inflates the inner one leniently recovered the address. The outer layer
   * Huffman-codes its input (zero padding after the inner stream), so the inner header is not byte-visible in the
   * decoding either. Each zlib or gzip header position inside an inflated output (at most 64) is now tested with the same
   * lenient test as byte 0; an output with more header positions than that refuses rather than skipping the rest
   * (stricter than 14.11's wording, which bounds the count). Ported from the security reviewer's probe
   * (w5/reviews/security-r4/21-r4-unit-probe.jsonl, probes/email-verification-evidence.security-r4.probe.test.ts) and the
   * fbpa reviewer's (w5/reviews/fbpa-r4/P1b-a5-r4-final.jsonl, rows 3-5): every row below completed on df961d4.
   */
  describe("A5: a second compression layer glued behind a prefix inside the first layer's output (SEC-W5-R4-03, FBPA-W5-R4-03)", () => {
    const BOUND = "email_verification:echo_unverifiable";
    const b64u = (bytes: Buffer) => bytes.toString("base64url");
    const json = Buffer.from(JSON.stringify({ email: EMAIL, next: "/account/settings/profile/notifications" }), "utf8");
    const clean = Buffer.from(JSON.stringify({ next: "/account/settings/profile/notifications", n: 7 }), "utf8");
    const pad = (bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(96)]);
    const glue = (prefix: string | Buffer, stream: Buffer) => Buffer.concat([Buffer.isBuffer(prefix) ? prefix : Buffer.from(prefix, "latin1"), stream]);
    const v1 = deflateSync(pad(glue("v1:", deflateSync(json))));
    const glued: ReadonlyArray<readonly [string, string]> = [
      ["zlib('v1:' + zlib(json) + zeros), base64url", `https://site.test/welcome?d=${b64u(v1)}`],
      ["zlib(0x01 type byte + zlib(json) + zeros), base64url", `https://site.test/welcome?d=${b64u(deflateSync(pad(glue(Buffer.from([0x01]), deflateSync(json)))))}`],
      ["gzip('x' + gzip(json) + zeros), base64url", `https://site.test/welcome?d=${b64u(gzipSync(pad(glue("x", gzipSync(json)))))}`],
      ["zlib(4-byte length + zlib(json) + zeros), base64url", `https://site.test/welcome?d=${b64u(deflateSync(pad(glue(Buffer.from([0, 0, 0, deflateSync(json).length]), deflateSync(json)))))}`],
      ["raw('v1:' + zlib(json) + zeros), base64url", `https://site.test/welcome?d=${b64u(deflateRawSync(pad(glue("v1:", deflateSync(json)))))}`],
      ["zlib('v1:' + zlib(json) + zeros), hex", `https://site.test/welcome?d=${v1.toString("hex")}`],
      ["an itsdangerous-like '.' + base64url(zlib('v1:' + zlib(json) + zeros)) with a timestamp and a signature", `https://site.test/welcome?d=${encodeURIComponent(`.${b64u(v1)}.ZxYwVu.c2lnbmF0dXJl`)}`],
      ["zlib('{\"v\":1}' + gzip(json) + zeros), base64url", `https://site.test/welcome?d=${b64u(deflateSync(pad(glue('{"v":1}', gzipSync(json)))))}`],
      ["zlib('v1:' + zlib(json) + zeros) as a path segment /account/confirmed/<v>", `https://site.test/account/confirmed/${b64u(v1)}`],
      ["a Django-signing-like '.' + base64url(zlib('v1:' + zlib(json) + zeros)) + ':ts:sig' query value (the reviewer's R4-P4 journey)", `https://site.test/account/confirmed?s=${encodeURIComponent(`.${b64u(v1)}:1tHvQk:c3ludGhldGljLXNpZ25hdHVyZS12YWx1ZQ`)}`],
    ];
    it.each(glued)("refuses %s when nothing else refuses (echo_unverifiable)", (_label, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });

    it("refuses a glued second layer that carries no address too: a second layer is never searched and never cleared", () => {
      const value = b64u(deflateSync(pad(glue("v1:", deflateSync(clean)))));
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });

    it("keeps the reviewer's controls: an output that starts with the inner header refuses, and a stored outer layer exposes the inner header so the address is found", () => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(deflateSync(pad(deflateSync(json))))}`, FINAL] } })).toMatchObject({ verified: false, reason: BOUND });
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(deflateSync(glue("v1:", deflateSync(json)), { level: 0 }))}`, FINAL] } })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });

    it("still completes on a single layer whose output holds a zlib header that does not decode behind a prefix, and on up to 64 such header positions", () => {
      const notAStream = deflateSync(glue("v1:", Buffer.concat([Buffer.from([0x78, 0x9c]), Buffer.from("not a deflate body at all", "utf8")])));
      // "x^" is a valid zlib header (0x785e) whose deflate body, "x^x^...", is a stored block with mismatched lengths.
      const headers = (count: number) => deflateSync(Buffer.from("x^".repeat(count + 4), "latin1"));
      for (const value of [notAStream, headers(32)]) {
        expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(value)}`, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
      }
    });

    it("spends the search's inflation budget on the second-layer tests: many outputs of 64 non-decoding header positions refuse (echo_unverifiable), a few complete", () => {
      // Each value inflates to one distinct byte and "x^" 67 times: 64 zlib header positions after byte 0, none of which
      // decodes, so each output costs about 130 budgeted attempts; 80 such values pass the 8,192-attempt budget.
      const url = (count: number) => `https://site.test/welcome?${Array.from({ length: count }, (_, index) => `v${index}=${b64u(deflateSync(Buffer.concat([Buffer.from([index]), Buffer.from("x^".repeat(67), "latin1")])))}`).join("&")}`;
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url(80), FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url(8), FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("refuses an inflated output with more than 64 zlib or gzip header positions after byte 0, rather than skipping the rest (echo_unverifiable)", () => {
      const value = deflateSync(Buffer.from("x^".repeat(100), "latin1"));
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(value)}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });
  });

  /**
   * FBPA-W5-R5-02 (LEAD DECISIONS 14.13 item 2, the fbpa reviewer's sketch): a sync-flushed inner stream has no final
   * block; it ends with the byte-aligned sync-flush marker 00 00 ff ff. Whatever a token puts after it (a 32-byte MAC, an
   * expiry, zero padding) is then parsed as further deflate blocks, so both lenient inflates of the second-layer test
   * errored, the layer was not counted and the echo read CLEAR, at byte 0 of the first layer's output and behind a prefix
   * inside it, while a decoy that slices the inner stream (by its length prefix or its delimiter) recovered the address.
   * The deflate body is now also inflated up to each of its first four sync-flush markers (the same options and budget);
   * a body with a fifth marker refuses rather than skipping the rest. Ported from the fbpa reviewer's probe
   * (w5/reviews/fbpa-r5/P6-a5-interior-lenient-final.jsonl, probes/zz-fbpa-r5-a5-lenient.probe.test.ts.txt): every row
   * below completed on def1c33 (verified, reason null).
   *
   * FBPA-W5-R5-03: 14.11 item 3's "the same lenient test as at byte 0" at interior header positions. A truncated inner
   * stream (no adler32, no gzip trailer) behind 'v1:' and zero padding is counted by that lenient test only; the reviewer's
   * inner-strict-v2 mutant (a strict inflate at interior positions) let both rows complete while every committed case
   * passed.
   */
  describe("A5: a sync-flushed second layer followed by other data, and truncated second layers behind a prefix (FBPA-W5-R5-02, FBPA-W5-R5-03)", () => {
    const BOUND = "email_verification:echo_unverifiable";
    const b64u = (bytes: Buffer) => bytes.toString("base64url");
    const sync = { finishFlush: zlibConstants.Z_SYNC_FLUSH };
    const json = Buffer.from(JSON.stringify({ email: EMAIL, next: "/account/settings/profile/notifications", pad: "a".repeat(32) }), "utf8");
    const clean = Buffer.from(JSON.stringify({ next: "/account/settings/profile/notifications", n: 7, pad: "a".repeat(32) }), "utf8");
    const syncFlushedZlib = (bytes: Buffer) => deflateSync(bytes, sync);
    const syncFlushedGzip = (bytes: Buffer) => gzipSync(bytes, sync);
    const MAC = Buffer.from("8f3a9c0d17e4b6a25c9e0f1d2b3c4a5e6f708192a3b4c5d6e7f8091a2b3c4d5e", "hex");
    const EXPIRY = Buffer.from("|exp=1793000000", "latin1");
    const ZEROS = Buffer.alloc(96);
    const len32 = (bytes: Buffer) => { const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length); return length; };
    const glue = (...parts: Buffer[]) => Buffer.concat(parts);
    const V1 = Buffer.from("v1:", "latin1");
    const zlibNoTrailer = (bytes: Buffer) => { const stream = deflateSync(bytes); return stream.subarray(0, stream.length - 4); };
    const gzipNoTrailer = (bytes: Buffer) => { const stream = gzipSync(bytes); return stream.subarray(0, stream.length - 8); };

    it("the test data: each inner stream is what a decoy recovers the address from (sync-flushed: no final block, ends with 00 00 ff ff)", () => {
      for (const stream of [syncFlushedZlib(json), syncFlushedGzip(json)]) expect(stream.subarray(-4).toString("hex")).toBe("0000ffff");
      expect(inflateSync(syncFlushedZlib(json), sync).toString("utf8")).toContain(EMAIL);
      expect(inflateRawSync(syncFlushedGzip(json).subarray(10), sync).toString("utf8")).toContain(EMAIL);
      expect(inflateSync(zlibNoTrailer(json), sync).toString("utf8")).toContain(EMAIL);
      expect(inflateRawSync(gzipNoTrailer(json).subarray(10), sync).toString("utf8")).toContain(EMAIL);
    });

    const syncFlushedRows: ReadonlyArray<readonly [string, string]> = [
      ["byte 0: zlib(a sync-flushed zlib(json) + 96 zero bytes), base64url", b64u(deflateSync(glue(syncFlushedZlib(json), ZEROS)))],
      ["byte 0: zlib(a sync-flushed zlib(json) + a 32-byte MAC), base64url", b64u(deflateSync(glue(syncFlushedZlib(json), MAC)))],
      ["byte 0: zlib(a sync-flushed gzip(json) + a 32-byte MAC), base64url", b64u(deflateSync(glue(syncFlushedGzip(json), MAC)))],
      ["interior: zlib(a 4-byte length + a sync-flushed zlib(json) + a 32-byte MAC), base64url", b64u(deflateSync(glue(len32(syncFlushedZlib(json)), syncFlushedZlib(json), MAC)))],
      ["interior: zlib('v1:' + a sync-flushed zlib(json) + '|exp=1793000000'), base64url", b64u(deflateSync(glue(V1, syncFlushedZlib(json), EXPIRY)))],
      ["interior: zlib('v1:' + a sync-flushed zlib(json) + 96 zero bytes), base64url", b64u(deflateSync(glue(V1, syncFlushedZlib(json), ZEROS)))],
      ["interior: zlib('v1:' + a sync-flushed gzip(json) + a 32-byte MAC), base64url", b64u(deflateSync(glue(V1, syncFlushedGzip(json), MAC)))],
      ["interior: zlib(a 4-byte length + a sync-flushed zlib(json) + a 32-byte MAC), hex", deflateSync(glue(len32(syncFlushedZlib(json)), syncFlushedZlib(json), MAC)).toString("hex")],
      ["a Django-signing-like '.' + base64url(zlib(a 4-byte length + a sync-flushed zlib(json) + a 32-byte MAC)) + ':ts:sig' query value (the reviewer's F5-P3 journey)", encodeURIComponent(`.${b64u(deflateSync(glue(len32(syncFlushedZlib(json)), syncFlushedZlib(json), MAC)))}:1tHvQk:c3ludGhldGljLXNpZ25hdHVyZS12YWx1ZQ`)],
    ];
    it.each(syncFlushedRows)("FBPA-W5-R5-02: refuses %s when nothing else refuses (echo_unverifiable)", (_label, value) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });

    it.each([
      ["interior: zlib('v1:' + zlib(json) without its adler32 trailer + 96 zero bytes), base64url", b64u(deflateSync(glue(V1, zlibNoTrailer(json), ZEROS)))],
      ["interior: zlib('v1:' + gzip(json) without its CRC32 and ISIZE trailer + 96 zero bytes), base64url", b64u(deflateSync(glue(V1, gzipNoTrailer(json), ZEROS)))],
    ])("FBPA-W5-R5-03: refuses %s through the lenient test at an interior position (echo_unverifiable)", (_label, value) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${value}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });

    it("refuses a sync-flushed second layer followed by other data that carries no address too: a second layer is never searched and never cleared", () => {
      for (const value of [deflateSync(glue(syncFlushedZlib(clean), MAC)), deflateSync(glue(V1, syncFlushedZlib(clean), EXPIRY))]) {
        expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(value)}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
      }
    });

    /**
     * The marker scan's bound. A header-bearing output whose deflate body starts with an invalid block (0xff: block type
     * 3) decodes up to none of its markers: with four markers nothing counts and the page completes; with a fifth the
     * scan refuses rather than skipping the rest.
     */
    it("tries the first four sync-flush markers of a body and refuses one with a fifth, rather than skipping it (echo_unverifiable)", () => {
      const marked = (count: number) => glue(Buffer.from([0x78, 0x9c, 0xff]), ...Array.from({ length: count }, (_, index) => glue(Buffer.from([0x00, 0x00, 0xff, 0xff]), Buffer.from([0xff, index]))));
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(deflateSync(glue(marked(4), ZEROS)))}`, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(deflateSync(glue(marked(5), ZEROS)))}`, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
    });

    /**
     * Each attempt up to a marker spends the search's inflation budget (LEAD DECISIONS 14.13 item 2: the same options and
     * budget). Each value inflates to one distinct byte, 64 non-decoding zlib headers ("x^" and an invalid block) and four
     * markers after them: each header position costs its two lenient inflates and four marker attempts, so about 30 such
     * values pass the 8,192-attempt budget, while without the markers' cost they would not; a few still complete.
     */
    it("spends the inflation budget on each marker attempt: 30 outputs of 64 header positions with four markers each refuse (echo_unverifiable), 8 complete", () => {
      const output = (index: number) => glue(Buffer.from([index]), Buffer.from("x^\xff".repeat(64), "latin1"), ...Array.from({ length: 4 }, () => Buffer.from([0x00, 0x00, 0xff, 0xff, 0xff])));
      const url = (count: number) => `https://site.test/welcome?${Array.from({ length: count }, (_, index) => `v${index}=${b64u(deflateSync(output(index)))}`).join("&")}`;
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url(30), FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: BOUND });
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url(8), FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("still completes on a single sync-flushed layer that carries no address, followed by other data or not", () => {
      for (const value of [syncFlushedZlib(clean), glue(syncFlushedZlib(clean), MAC), deflateSync(glue(V1, clean, MAC))]) {
        expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${b64u(value)}`, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
      }
    });
  });

  /**
   * FBPA-W5-R1-03: the encoded-identity substring search (hex and base64/base64url of the identity at every byte
   * alignment, LEAD DECISIONS 14.3 item 2) is required, not only defence in depth. These cases find the address only
   * through it; without it they would read echo_unverifiable (still a refusal, but the bound, not the echo).
   */
  describe("A5 encoded-identity search: cases only it can decide (FBPA-W5-R1-03)", () => {
    const b64u = (value: string) => Buffer.from(value, "utf8").toString("base64url");
    it("finds the base64url address in the raw URL when the view budget runs out before its run is decoded", () => {
      // Distinct runs that are both base64 and hex: each spawns six decodings, so the views budget is spent long before
      // the last run, which carries the address, would be decoded.
      const filler = Array.from({ length: 400 }, (_, index) => `f${index}=${index.toString(16).padStart(4, "0")}abcdef${(index * 7919).toString(16).padStart(6, "0")}`).join("&");
      const url = `https://site.test/welcome?${filler}&e=${b64u(EMAIL)}`;
      expect(url.length).toBeLessThan(16_384);
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url, FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      // The same budget without the address is unverifiable, not clear.
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?${filler}`, FINAL] } })).toMatchObject({ verified: false, reason: "email_verification:echo_unverifiable" });
    });

    it("finds the address one base64url layer past the last decoded layer", () => {
      const thrice = b64u(b64u(b64u(EMAIL)));
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/welcome?d=${thrice}`, FINAL] } })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });
  });

  /**
   * SEC-W5-R2-01 and the JSON-unescape view (LEAD DECISIONS 14.6 item 1; FBPA-W5-R2-03, partial). Base64 in its standard
   * line-wrapped library forms (Ruby Base64.encode64: a newline every 60 characters; Python base64.encodebytes and Java's
   * MIME encoder: every 76; PHP chunk_split: every 76 with CRLF) was cut into separate runs at each line break, so an
   * address that crossed a break was in no decoding; and a JSON-escaped value (PHP json_encode's "\/", an escaped
   * newline, System.Text.Json's "\u002B" for "+") hid the address or broke its run. Every text view now also gets
   * the JSON-unescape round and a sibling with all whitespace removed (LEAD DECISIONS 14.7 item 1). Ported from the
   * security reviewer's probe (w5/reviews/security-r2/12-observer-unit.jsonl, rules "A5 wrapped base64" and "A5
   * JSON-escaped base64") and the fbpa reviewer's (fbpa-r2/P1-observer-probes.jsonl, "echo-residual"): before this
   * repair the sweeps and the escape rows completed (except the PHP row, see there).
   */
  describe("A5: wrapped and JSON-escaped encodings (SEC-W5-R2-01; 14.6 item 1's JSON-unescape view)", () => {
    const SECOND = "member-qwhzkxnvbrtp@mailbox-qwhzkxnvbrtp.test";
    const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64");
    const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");
    const wrapped = (value: string, width: number, newline: string) => `${(b64(value).match(new RegExp(`.{1,${width}}`, "gu")) ?? []).join(newline)}${newline}`;
    const state = (offset: number, email: string) => JSON.stringify({ n: "x".repeat(offset), email, next: "/account/settings/profile/notifications", t: 1793000000 });
    const refusedFor = (email: string, url: string) => classify(account(`Email address ${email} confirmed.`), { binding: { email, navigatedUrls: [url, FINAL] } });

    it.each([
      ["Ruby Base64.encode64 (60 characters, LF)", 60, "\n"],
      ["Python base64.encodebytes / Java MIME (76 characters, LF)", 76, "\n"],
      ["PHP chunk_split(base64_encode()) (76 characters, CRLF)", 76, "\r\n"],
    ] as const)("finds the address inside a %s JSON state at each of 60 byte offsets, for two identities", (_label, width, newline) => {
      const completed: string[] = [];
      for (const email of [EMAIL, SECOND]) {
        for (let offset = 0; offset < 60; offset += 1) {
          const result = refusedFor(email, `https://site.test/account/confirmed?state=${encodeURIComponent(wrapped(state(offset, email), width, newline))}&token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq`);
          if (result.verified || result.reason !== "email_verification:account_status_unproven") completed.push(`${email.length}:${offset}:${String(result.reason)}`);
        }
      }
      expect(completed).toEqual([]);
    });

    it("finds the address when a wrapped value sits inside a base64url JSON state as JSON-escaped newlines", () => {
      const completed: number[] = [];
      for (let offset = 0; offset < 60; offset += 1) {
        const outer = b64u(JSON.stringify({ s: wrapped(state(offset, EMAIL), 60, "\n"), v: 2 }));
        if (refusedFor(EMAIL, `https://site.test/account/confirmed?o=${outer}`).reason !== "email_verification:account_status_unproven") completed.push(offset);
      }
      expect(completed).toEqual([]);
    });

    it("finds the address inside PHP json_encode's escaped slashes: base64url(JSON {e: base64(JSON with the address)}) at 60 offsets", () => {
      // A "?" in the inner JSON puts "/" into its base64 (the security reviewer's row had none, so its "\/" case was
      // never exercised). This row already refused before this repair: an ASCII address's own base64 holds no "/", so the
      // encoded-identity search finds it between the escapes. It stays as a pin for the JSON-unescape view.
      const withQuery = (offset: number) => JSON.stringify({ n: "x".repeat(offset), email: EMAIL, next: "/account/settings?tab=profile&from=confirm???", t: 1793000000 });
      const completed: number[] = []; let withSlash = 0;
      for (let offset = 0; offset < 60; offset += 1) {
        const inner = b64(withQuery(offset));
        if (inner.includes("/")) withSlash += 1;
        const outer = b64u(JSON.stringify({ e: inner, v: 2 }).replace(/\//gu, "\\/"));
        if (refusedFor(EMAIL, `https://site.test/account/confirmed?s=${outer}`).reason !== "email_verification:account_status_unproven") completed.push(offset);
      }
      expect(withSlash).toBeGreaterThan(0);
      expect(completed).toEqual([]);
    });

    it.each([
      ["System.Text.Json's default escaping of '+' (\\u002B), base64url", () => b64u(JSON.stringify({ email: EMAIL }).replace("+", "\\u002B"))],
      ["System.Text.Json's default escaping of '+' (\\u002B), percent-encoded", () => encodeURIComponent(JSON.stringify({ email: EMAIL }).replace("+", "\\u002B"))],
      ["every character of the address as a \\uXXXX escape, percent-encoded", () => encodeURIComponent(JSON.stringify({ email: "" }).replace("\"\"", `"${[...EMAIL].map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`))],
      ["the address with JSON-escaped '@' and '.' inside a base64url JSON state inside a base64url JSON state", () => b64u(JSON.stringify({ inner: b64u(JSON.stringify({ email: EMAIL }).replace("@", "\\u0040").replaceAll(".", "\\u002e")) }))],
    ])("finds the address in %s", (_label, value) => {
      expect(refusedFor(EMAIL, `https://site.test/account/confirmed?s=${value()}`)).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["a query with spaces and line breaks", "https://site.test/account/confirmed?q=hello%20world%0Anext%20line&n=3"],
      ["a JSON-escaped state that carries no address", `https://site.test/account/confirmed?s=${b64u(JSON.stringify({ next: "/account\\/settings", note: "line one\nline two", plus: "a+b" }))}`],
      ["a wrapped base64 value that carries no address", `https://site.test/account/confirmed?state=${encodeURIComponent(wrapped(JSON.stringify({ next: "/account/settings/profile/notifications", n: "x".repeat(80) }), 60, "\n"))}`],
    ])("still completes on %s", (_label, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });
  });

  /**
   * Residual R3b (LEAD DECISIONS 14.6 item 1, 14.7 items 1 and 5; SEC-W5-R2-01's UTF-16 rows, SEC-W5-R2-05,
   * FBPA-W5-R2-03): encodings outside A5's list are not searched.
   * A page that decodes such a value and templates our address as a confirmation is a constructed false assertion (the R4
   * class), not an honest reflection. These rows pin the recorded limit, so that a change to A5's encodings is a visible
   * decision; they are not a desired outcome.
   */
  describe("A5's recorded limit, residual R3b: encodings outside 14.6 item 1 are not searched", () => {
    const base32 = (value: string) => {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
      let bits = 0; let buffer = 0; let out = "";
      for (const byte of Buffer.from(value, "utf8")) {
        buffer = (buffer << 8) | byte; bits += 8;
        while (bits >= 5) { bits -= 5; out += alphabet[(buffer >> bits) & 31]; }
      }
      return bits > 0 ? out + alphabet[(buffer << (5 - bits)) & 31] : out;
    };
    const rot13 = (value: string) => value.replace(/[a-z]/giu, (char) => String.fromCharCode(((char.toLowerCase().charCodeAt(0) - 97 + 13) % 26) + (char === char.toLowerCase() ? 97 : 65)));
    it.each([
      ["UTF-16LE base64 of the address, percent-encoded (.NET Encoding.Unicode)", () => encodeURIComponent(Buffer.from(EMAIL, "utf16le").toString("base64"))],
      ["UTF-16LE hex of the address", () => Buffer.from(EMAIL, "utf16le").toString("hex")],
      ["RFC 4648 base32 of the address", () => base32(EMAIL)],
      ["brotli base64url of a JSON state", () => brotliCompressSync(Buffer.from(JSON.stringify({ email: EMAIL, next: "/account/settings/profile/notifications" }), "utf8")).toString("base64url")],
      ["the address in ROT13", () => encodeURIComponent(rot13(EMAIL))],
      ["the address reversed", () => encodeURIComponent([...EMAIL].reverse().join(""))],
    ])("R3b: %s reads CLEAR (the recorded limit)", (_label, value) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [`https://site.test/account/confirmed?e=${value()}`, FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });
  });

  /**
   * Residual R3b, nested headerless encodings (P0 worker author adversarial rows; LEAD DECISIONS 14.6 item 1, 14.10
   * item 2). Raw deflate has no header, so A5 inflates it only from a stream start (byte 0 of a decoding, or right after
   * an aligned separator). Nested in ANOTHER compression layer, the first inflate yields raw-deflate bytes that are no
   * header-bearing second layer (so the second-layer bound does not fire) and no text; glued behind letters or digits, it
   * starts at no stream start. Both read CLEAR. These rows pin that recorded limit: outside the frozen contract, not a
   * desired outcome, and a change to it is a policy decision (Q7: should A5 also try raw deflate on every inflated output
   * and at every byte of a decoding, or treat any second inflatable layer as unverifiable, at the cost of more inflation
   * attempts and of random tokens that happen to inflate?). The controls beside
   * them are inside the contract: raw deflate under base64 or JSON layers, or under a compression layer with a text
   * layer between, is found, and past the binary-depth bound it is unverifiable. (A gzip(raw deflate) probe was found
   * only because a base64url separator happened to align with the stored inner stream; it is data-dependent, so it is
   * not pinned either way.)
   */
  describe("A5's recorded limit, residual R3b: headerless raw deflate nested in another compression layer or glued behind letters", () => {
    const b64u = (value: string | Buffer) => Buffer.from(value).toString("base64url");
    const json = Buffer.from(JSON.stringify({ email: EMAIL, next: "/account/settings/profile/notifications" }), "utf8");
    const glued = `sessionstate${b64u(deflateRawSync(json))}`;
    it.each([
      ["zlib(raw deflate(json)), base64url", () => `https://site.test/welcome?d=${b64u(deflateSync(deflateRawSync(json)))}`],
      ["raw deflate(raw deflate(json)), base64url", () => `https://site.test/welcome?d=${b64u(deflateRawSync(deflateRawSync(json)))}`],
      ["raw deflate(json) glued behind letters with no separator ('sessionstate<base64url(raw(json))>')", () => `https://site.test/account/confirmed?s=${glued}`],
      ["the same glued raw-deflate value inside a base64url JSON state", () => `https://site.test/account/confirmed?o=${b64u(JSON.stringify({ s: glued }))}`],
    ])("R3b: %s reads CLEAR (the recorded limit; outside the frozen contract, policy decision required)", (_label, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url(), FINAL] } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it.each([
      ["raw deflate(json) inside a base64url JSON state", "email_verification:account_status_unproven", () => `https://site.test/welcome?d=${b64u(JSON.stringify({ s: b64u(deflateRawSync(json)) }))}`],
      ["zlib(base64url(raw deflate(json)))", "email_verification:account_status_unproven", () => `https://site.test/welcome?d=${b64u(deflateSync(Buffer.from(b64u(deflateRawSync(json)))))}`],
      ["raw deflate(json) three base64url layers deep", "email_verification:echo_unverifiable", () => `https://site.test/welcome?d=${b64u(b64u(b64u(deflateRawSync(json))))}`],
    ] as const)("in-contract control: %s refuses with %s", (_label, reason, url) => {
      expect(classify(account(STATUS), { binding: { navigatedUrls: [url(), FINAL] } })).toMatchObject({ verified: false, matched: "EMAIL", reason });
    });
  });

  describe("m3 contradiction: a negated, pending or conditional identity-subject phrase anywhere refuses", () => {
    it.each([
      ["not confirmed yet", `Email address ${EMAIL} not confirmed yet.`],
      ["unconfirmed", `${EMAIL} (unconfirmed)`],
      ["unverified", `Status for ${EMAIL}: unverified`],
      ["not verified", `${EMAIL} is not verified`],
      ["pending", `Verification pending for ${EMAIL}`],
      ["conditional", `${EMAIL} will be confirmed after you click the link`],
      ["Russian negated", `Адрес ${EMAIL} не подтверждён.`],
      ["Russian unconfirmed", `Почта ${EMAIL} неподтверждена`],
      ["the login identifier", `${LOGIN}: verification pending`],
      ["the login identifier, negated", `Account ${LOGIN} is not verified`],
      ["an e-mail subject without the identity", "Your email address is not confirmed yet."],
    ])("refuses a confirmed line next to %s", (_label, line) => {
      for (const text of [`${STATUS}\n${line}`, `${line}\n${STATUS}`]) expect(classify(account(text)).verified).toBe(false);
    });
  });

  /**
   * SEC-W5-R0-04 (LEAD DECISIONS 14.3 item 3): the 14.1 example, quotation, prefix and qualifier negatives hold across
   * rendered lines too. The status line refuses when the previous non-empty line ends with ":" or "," (a prefix such as
   * "Thanks,"), ends with a quotation mark, or reads as an example (example, sample, preview, "will show", "once you",
   * пример, образец); and when the next line continues it (a continuing punctuation mark or a lowercase qualifier word,
   * or, after a status line without its own full stop, any lowercase start, a qualifier word or a parenthesis). An
   * e-mail identity inside a visible
   * quote-like container (blockquote, q, pre, code, samp; the page read's quotedText) refuses. Ported from the security
   * reviewer's probe (rules "A3/14.1 example text|quotation|prefix|qualifier"): before the repair every row completed.
   */
  describe("SEC-W5-R0-04: example, quotation, prefix and qualifier context on neighbouring lines", () => {
    it.each([
      ["an example label on the line above (<br> or block split)", `Example receipt:\n${STATUS}`],
      ["a preview after a conditional heading", `Once you confirm your e-mail, your profile will show:\n${STATUS}`],
      ["a quoted receipt split over lines", `“\n${STATUS}\n”`],
      ["a thanks prefix on its own line", `Thanks,\n${STATUS}`],
      ["a qualifier on the next line", `${STATUS}\nas a seller (KYC level 1)`],
      ["a 'sample' line above", `Sample\n${STATUS}`],
      ["a 'preview' line above", `Preview of your profile\n${STATUS}`],
      ["a 'will show' line above", `Your public page will show this line\n${STATUS}`],
      ["a Russian example line above", `Пример\n${STATUS}`],
      ["a line above ending with a quotation mark", `He wrote "\n${STATUS}`],
      ["a guillemet line above", `«\n${STATUS}\n»`],
      ["a lowercase qualifier below", `${STATUS}\nmember since 2020`],
      ["a lowercase line below a status without a full stop", `Email address ${EMAIL} confirmed\nseller tier`],
      ["a comma continuation below", `${STATUS}\n, pending review`],
      ["a dash continuation below", `${STATUS}\n— for a trial`],
      ["a qualifier word below a status without a full stop", `Email address ${EMAIL} confirmed\nFor a trial`],
      ["a parenthesis below a status without a full stop", `Email address ${EMAIL} confirmed\n(trial account)`],
      ["a Russian qualifier below a status without a full stop", `Адрес ${EMAIL} подтверждён\nдля пробного периода`],
    ])("refuses %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["a heading above and a link below", `Profile settings\n${STATUS}\nView profile`],
      ["the legacy marker line above", `Email address confirmed.\n${STATUS}\nLogout`],
      ["an exclamation above", `Welcome back!\n${STATUS}`],
      ["a settings label below", `${STATUS}\nChange password`],
      ["a capitalised line below a full stop", `${STATUS}\nFor security reasons, sign in again on other devices.`],
      ["a parenthesis below a full stop", `${STATUS}\n(Change e-mail address)`],
      ["a lowercase code line below a full stop", `${STATUS}\ncurl https://site.test/api`],
      ["the status line alone", STATUS],
    ])("still completes with %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });

    /**
     * SEC-W5-R1-04 (LEAD DECISIONS 14.5 item 3): the neighbour context reaches further. Up to three preceding non-empty
     * lines are scanned for example, preview or quotation cues; the example vocabulary is wider (for instance, e.g.,
     * sample, demo, preview, "you'll see"); and a bare qualifier on the next line (a qualifier word, no clause of its
     * own) refuses across a full stop. Ported from the security reviewer's probe (w5/reviews/security-r1/probes, rules
     * "A3 context depth|vocabulary|next"): before this repair every row completed.
     */
    it.each([
      ["an example label two lines above (a header line between)", `Example receipt:\nSubject: Welcome to Site\n${STATUS}`],
      ["an example label three lines above", `Example\nSubject: Welcome to Site\nTo: you\n${STATUS}`],
      ["a preview heading two lines above", `Preview\nSubject: Welcome to Site\n${STATUS}`],
      ["an opening quotation mark two lines above", `“\nSubject: Welcome to Site\n${STATUS}`],
      ["a quoted line starting with a quotation mark three lines above", `"Dear member\nSubject: Welcome to Site\nTo: you\n${STATUS}`],
      ["'After you click the link you'll see' (no colon) above", `After you click the link you'll see\n${STATUS}`],
      ["'you’ll see' with a typographic apostrophe above", `On your profile you’ll see\n${STATUS}`],
      ["'you will see' above", `Your profile page you will see\n${STATUS}`],
      ["'For instance' above", `For instance\n${STATUS}`],
      ["'e.g.' above", `Your page shows a line, e.g.\n${STATUS}`],
      ["'Demo' above", `Demo\n${STATUS}`],
      ["'Demonstration account' above", `Demonstration account\n${STATUS}`],
      ["'will look like' above", `Your receipt will look like this\n${STATUS}`],
      ["a Russian 'for instance' above", `Например\n${STATUS}`],
      ["a Russian 'you will see' above", `Вы увидите\n${STATUS}`],
      ["a capitalised bare qualifier after a full stop ('As a seller.')", `${STATUS}\nAs a seller (KYC level 1).`],
      ["a capitalised bare qualifier after a full stop ('For a trial.')", `${STATUS}\nFor a trial.`],
      ["a capitalised bare qualifier after a full stop ('Only for business accounts')", `${STATUS}\nOnly for business accounts`],
      ["a Russian bare qualifier after a full stop", `Адрес ${EMAIL} подтверждён.\nДля пробного периода.`],
    ])("SEC-W5-R1-04: refuses %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["an example cue four lines above (outside the window)", `Example\nSettings\nProfile\nNotifications\n${STATUS}`],
      ["a capitalised sentence with its own clause after a full stop", `${STATUS}\nFor security reasons, sign in again on other devices.`],
      ["a long capitalised sentence after a full stop", `${STATUS}\nAs part of our security review we may ask you to sign in again later this week.`],
      ["a navigation item after a full stop", `${STATUS}\nView profile`],
      ["the fixture profile's lines", `Profile settings\nEmail address confirmed.\n${STATUS}\nView profile\nWebsite\nBio\nSave profile\nLogout`],
    ])("SEC-W5-R1-04: still completes with %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });

    /**
     * SEC-W5-R2-03 (CODEX-OBS-01 class; LEAD DECISIONS 14.1 item 1, 14.7 item 3 and threat boundary (v)): within the
     * three-line window, mail header lines (From:, To:, Subject:, Date:, Reply-To:, От:, Кому:, Тема:) are a preview cue
     * and the example vocabulary names templates, illustrations, "you will receive", "what we send" and "here is what";
     * a parenthesised qualifier on the next line refuses even after a full stop; and an instruction line without the
     * e-mail word whose subject is an address, a link, a code or an account refuses (m3). Ported from the security
     * reviewer's probe (w5/reviews/security-r2/12-observer-unit.jsonl, rules "A3 context (preview)", "A3 context
     * window/vocabulary/next", "m3 instruction"): before this repair every row completed.
     */
    it.each([
      ["a parenthesised qualifier on the next line after a full stop", `${STATUS}\n(as a seller)`],
      ["a parenthesised qualifier 'for your trial account'", `${STATUS}\n(for your trial account)`],
      ["a capitalised parenthesised qualifier after a full stop", `${STATUS}\n(For business accounts only)`],
      ["an example heading four lines up, three mail header lines between", `Example receipt\nFrom: no-reply@site.test\nSubject: Confirmed\nDate: today\n${STATUS}`],
      ["a 'Template' heading above", `Template\n${STATUS}`],
      ["an 'Illustration' heading above", `Illustration\n${STATUS}`],
      ["'Here is what you will receive' above", `Here is what you will receive\n${STATUS}`],
      ["'What we send when you confirm' two lines up", `What we send when you confirm\nWelcome\n${STATUS}`],
      ["the CODEX-OBS-01 variant: a 'Notification templates' heading and From/To/Subject preview lines", `Account notifications\nNotification templates\nFrom: Site <no-reply@site.test>\nTo: ${EMAIL}\nSubject: Email address confirmed\n${STATUS}`],
      ["a single 'Subject:' mail header line above", `Subject: Welcome to Site\n${STATUS}`],
      ["a 'Reply-To:' mail header line three lines above", `Reply-To: support@site.test\nHello,\nThanks for joining.\n${STATUS}`],
      ["Russian mail header lines above", `От: Сайт <no-reply@site.test>\nТема: Адрес подтверждён\n${STATUS}`],
      ["a Russian template line above", `Шаблон письма\n${STATUS}`],
      ["'You’ll receive' above", `You’ll receive this mail\n${STATUS}`],
    ])("SEC-W5-R2-03: refuses %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["'Resend confirmation link' below", `${STATUS}\nResend confirmation link`],
      ["'Confirm your address to continue.' below", `${STATUS}\nConfirm your address to continue.`],
      ["'Please verify your account' below", `${STATUS}\nPlease verify your account`],
      ["'Request a new confirmation code' below", `${STATUS}\nRequest a new confirmation code`],
      ["a Russian instruction without the e-mail word", `${STATUS}\nПодтвердите адрес, чтобы продолжить.`],
    ])("SEC-W5-R2-03 (m3): refuses an instruction line without the e-mail word: %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["the fixture profile's lines", `Profile settings\nEmail address confirmed.\n${STATUS}\nView profile\nWebsite\nBio\nSave profile\nLogout`],
      ["a 'Subject' word without a colon above", `Subject to our terms\n${STATUS}`],
      ["a templates section after the status line", `Dashboard\n${STATUS}\nPopular templates\nInvoice`],
      ["a mail header line four lines above (outside the window)", `Subject: Welcome\nSettings\nProfile\nSecurity\n${STATUS}`],
      ["a capitalised parenthesis that is no qualifier after a full stop", `${STATUS}\n(Change e-mail address)`],
      ["a confirm button about something else below", `${STATUS}\nConfirm changes`],
    ])("SEC-W5-R2-03: still completes with %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });

    it("SEC-W5-R2-03: refuses whenever the page read found a status-like element in a preview context (previewContext), whatever the body says", () => {
      expect(classify(account(STATUS, { previewContext: true }))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      expect(classify(account(STATUS, { previewContext: false }))).toMatchObject(verifiedAs("EMAIL"));
      expect(classify(account(STATUS, { previewContext: undefined }))).toMatchObject(verifiedAs("EMAIL"));
      // The before page's preview context is not this rule.
      expect(classify(account(STATUS), { before: signals({ text: "Site", previewContext: true }) })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("refuses when the bound e-mail sits inside a visible quote-like container (quotedText), whatever the body says", () => {
      expect(classify(account(STATUS, { quotedText: STATUS }))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
      expect(classify(account(STATUS, { quotedText: `To: ${EMAIL.toUpperCase()}` }))).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
      // Only the e-mail identity counts there: code that names the login identifier, or nothing bound, is no quotation of
      // the status.
      expect(classify(account(STATUS, { quotedText: `curl -u ${LOGIN} https://site.test/api` }))).toMatchObject(verifiedAs("EMAIL"));
      expect(classify(account(STATUS, { quotedText: "npm install" }))).toMatchObject(verifiedAs("EMAIL"));
      expect(classify(account(STATUS, { quotedText: undefined }))).toMatchObject(verifiedAs("EMAIL"));
    });
  });

  /**
   * P0 worker author (LEAD DECISIONS 14.13a: an in-scope cue that the reader misses because of what surrounds it is an
   * implementation failure, not residual R4d). Default-ignorable code points (soft hyphen, zero-width space and joiners,
   * word joiner, bidi marks, variation selectors) are not rendered, so "Fr&shy;om: Site" or "Ex&shy;ample receipt" on the
   * line above SHOWS the A3 window's mail-header or example cue, and a paragraph holding only a zero-width space is a
   * visibly blank line (an e-mail editor's spacer), not one of the three lines the window reads. On 554e669 every
   * "refuses" row below completed (verified, reason null). The window now also reads each neighbour with those code points
   * removed (never instead of the line as it is, so it only adds refusals), and boundLines skips a line made only of them,
   * as it skips a blank one. A status line that contains one is still no status assertion: completion fails closed.
   */
  describe("A3 window reads visible text: default-ignorable code points around a neighbouring cue (P0 worker author, 14.13a)", () => {
    it.each([
      ["a mail header line whose label carries a soft hyphen, above", `Fr­om: Site\n${STATUS}`],
      ["a Subject: line that starts with a zero-width space, two lines above", `​Subject: Welcome\nHi member\n${STATUS}`],
      ["an example cue whose word carries a soft hyphen, above", `Ex­ample receipt\n${STATUS}`],
      ["a template cue with a word joiner, above", `Tem⁠plate\n${STATUS}`],
      ["a prefix line whose comma is followed by a zero-width space, above", `Thanks,​\n${STATUS}`],
      ["a line ending with a quotation mark and a left-to-right mark, above", `He wrote "‎\n${STATUS}`],
      ["a mail header line pushed four lines up by zero-width-space spacer lines", `From: Site\n​\n​\n​\n${STATUS}`],
      ["a Subject: line pushed four lines up by soft-hyphen, word-joiner and zero-width-non-joiner spacer lines", `Subject: Welcome\n­\n⁠\n‌\n${STATUS}`],
      ["a lowercase qualifier below that starts with a zero-width space", `${STATUS}\n​as a seller`],
      ["a lowercase qualifier below a zero-width-space spacer line", `${STATUS}\n​\nas a seller`],
    ])("refuses %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["soft hyphens and zero-width spaces in ordinary lines around it", `Wel­come back\n​\n${STATUS}\nView pro­file`],
      ["a mail header line four visible lines above, a spacer line between (skipped as blank, not as content)", `Subject: Welcome\nSettings\nProfile\n​\nSecurity\n${STATUS}`],
    ])("still completes with %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });

    it.each([
      ["a soft hyphen in the status verb", `Email address ${EMAIL} con­firmed.`],
      ["a zero-width space inside the address", `Email address ${EMAIL.replace("@", "​@")} confirmed.`],
      ["a zero-width space before the line", `​Email address ${EMAIL} confirmed.`],
    ])("never completes on a status line with %s (completion is unchanged and fails closed)", (_label, text) => {
      expect(classify(account(text))).toMatchObject({ verified: false, matched: null });
    });
  });

  /**
   * P0 worker author, the same root cause in the other text rules (refusal-only). A default-ignorable code point inside a
   * visible contradiction ("not con&shy;firmed"), a "signed in as" line naming another account, A2's rejection text
   * ("in&shy;valid") or a quoted copy of the bound address hid it from m3, A4, A2 and the quote rule, so the page
   * completed although it SHOWS what each rule refuses. Each rule now also reads the text as rendered, never instead of it.
   */
  describe("m3, A4, A2 rejection text and the quote rule read visible text: default-ignorable code points (P0 worker author)", () => {
    it.each([
      ["m3: a negation whose status verb carries a soft hyphen", `${STATUS}\nEmail address ${EMAIL} is not con­firmed.`],
      ["m3: a negation that carries a zero-width space", `${STATUS}\nEmail address ${EMAIL} is n​ot confirmed.`],
      ["m3: a pending account subject that carries a word joiner", `${STATUS}\nYour ac⁠count confirmation is pending.`],
      ["A4: a 'signed in as' line naming another account, with a soft hyphen", `${STATUS}\nSig­ned in as other-user@example.test`],
    ])("refuses %s (account_status_unproven)", (_label, text) => {
      expect(classify(account(text))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it("A2: rejection text that carries a soft hyphen refuses as rejected, on the CANDIDATE and the legacy reading", () => {
      expect(classify(account(`${STATUS}\nThis link is in­valid.`))).toMatchObject({ verified: false, rejected: true, reason: "email_verification:rejected" });
      expect(classifyEmailVerification(signals({ text: "Your email has been verified.\nThis link is ex­pired." }))).toEqual({ verified: false, rejected: true, pending: false });
    });

    it("the quote rule: a quoted copy of the bound address with a zero-width space refuses", () => {
      expect(classify(account(STATUS, { quotedText: `Email address ${EMAIL.replace("@", "​@")} confirmed.` }))).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["a 'signed in as' line naming the bound address, with a soft hyphen", `${STATUS}\nSig­ned in as ${EMAIL}`],
      ["ordinary text with soft hyphens and zero-width spaces", `Wel­come back\n${STATUS}\nView pro­file\nNo​ti­fi­ca­tions: on`],
    ])("still completes with %s", (_label, text) => {
      expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });
  });

  /**
   * SEC-W5-R0-05 (LEAD DECISIONS 14.3 item 3): m3 refuses pending and conditional wording too (requires, needed,
   * outstanding, awaiting, ожидает, требует), applies the governing and condition cues to e-mail-subject lines without
   * the identity, and refuses a negated or pending account subject ("Your account is not yet confirmed."). Ported from
   * the reviewer's probe (rules "m3 vocabulary", "m3 e-mail subject", "A2 legacy rejected"): before the repair every
   * row completed. The KNOWN legacy rejection pattern is unchanged.
   */
  describe("SEC-W5-R0-05: pending and conditional wording beside the status line", () => {
    it.each([
      ["'requires confirmation' for the address", `${EMAIL} requires confirmation`],
      ["'confirmation needed' for the address", `Confirmation needed for ${EMAIL}`],
      ["Russian 'awaiting confirmation' for the address", `Адрес ${EMAIL} ожидает подтверждения`],
      ["an e-mail-subject pending phrase without the address", "Your e-mail address is still awaiting confirmation."],
      ["an e-mail-subject conditional phrase without the address", "Your email will be confirmed once you click the link."],
      ["an account subject not yet confirmed", "Your account is not yet confirmed."],
      ["an outstanding e-mail confirmation", "Email confirmation outstanding"],
      ["an account that requires activation", "Your account requires activation."],
      ["a Russian e-mail subject that requires confirmation", "Требуется подтверждение почты"],
      ["an e-mail-subject question", "Is your email verified?"],
      ["an instruction before the e-mail status", "Please verify your email address."],
    ])("refuses the status line next to %s", (_label, line) => {
      for (const text of [`${STATUS}\n${line}`, `${line}\n${STATUS}`]) expect(classify(account(text)).verified).toBe(false);
    });

    /**
     * SEC-W5-R1-04 (LEAD DECISIONS 14.5 item 3): an e-mail-subject instruction line without the identity refuses (it
     * opens with an imperative status verb, so GOVERNING_CUE and CONDITION_CUE read as governing the whole line).
     * Ported from the security reviewer's probe (rule "m3 instruction"): before this repair both reviewer rows completed.
     */
    it.each([
      ["'Verify your email address to continue.'", "Verify your email address to continue."],
      ["'Resend confirmation email'", "Resend confirmation email"],
      ["'Re-send verification e-mail'", "Re-send verification e-mail"],
      ["'Confirm your email'", "Confirm your email"],
      ["'Please confirm your e-mail address'", "Please confirm your e-mail address"],
      ["'Request a new confirmation email'", "Request a new confirmation email"],
      ["the Russian 'confirm your e-mail address'", "Подтвердите адрес электронной почты"],
      ["the Russian 'send the confirmation e-mail again'", "Отправить письмо для подтверждения почты повторно"],
    ])("SEC-W5-R1-04: refuses the status line next to the instruction %s", (_label, line) => {
      for (const text of [`${STATUS}\n${line}`, `${line}\n${STATUS}`]) expect(classify(account(text))).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });

    it.each([
      ["a next step after the e-mail status", "Your email has been verified, you can now log in."],
      ["an activated account", "Your account has been activated."],
      ["an e-mail line without a status word", "We will never share your email."],
      ["notifications", "Email notifications are on"],
      ["a change-address link", "Change email address"],
      ["the legacy marker line", "Email address confirmed."],
    ])("still completes next to %s", (_label, line) => {
      for (const text of [`${STATUS}\n${line}`, `${line}\n${STATUS}`]) expect(classify(account(text))).toMatchObject(verifiedAs("EMAIL"));
    });

    it("leaves the KNOWN legacy rule as it was ('Your account is not yet confirmed.' is not legacy rejection text)", () => {
      expect(classifyEmailVerification(signals({ text: "Your account is not yet confirmed." }))).toEqual({ verified: false, rejected: false, pending: false });
      expect(classifyEmailVerificationTransition(signals({ text: "Check your inbox" }), signals({ text: "Your email address has been verified.\nYour account is not yet confirmed." }))).toEqual({ verified: true, rejected: false, pending: false });
    });
  });

  /**
   * The security reviewer's remaining classifier probe rows (w5/reviews/security-r0/probes, rules "A3 identity",
   * "A3 line split", "A3 poisoning", "A3 cap", "14.1 raw tab", "A6"), which already held before the repair: committed as
   * pins so that the repair (and any later one) keeps them. Normalisation stays fail-closed for a different visible
   * address and folds only what NFKC and case folding make the same address.
   */
  describe("security-r0 probe pins: identity normalisation, line splits, poisoning and caps", () => {
    it.each([
      ["a Cyrillic o homoglyph in the page address", `Email address ${EMAIL.replace("o", "\u043e")} confirmed.`, false],
      ["a zero-width space inside the page address", `Email address ${EMAIL.replace("@", "\u200b@")} confirmed.`, false],
      ["a soft hyphen inside the page address", `Email address ${EMAIL.replace("mail", "ma\u00adil")} confirmed.`, false],
      ["a combining acute after a letter of the address", `Email address ${EMAIL.replace("one", "one\u0301")} confirmed.`, false],
      ["a right-to-left override in the line", `Email address ${EMAIL} \u202edemrifnoc\u202c.`, false],
      ["an upper-case page address (the same address)", `EMAIL ADDRESS ${EMAIL.toUpperCase()} CONFIRMED.`, true],
      ["fullwidth letters folded by NFKC (the same visible address)", `Email address ${EMAIL.replace("member", "\uff4d\uff45\uff4d\uff42\uff45\uff52")} confirmed.`, true],
      ["U+2028 joining a prefix to the status line", `Example receipt:\u2028${STATUS}`, false],
      ["NEL (U+0085) between a prefix and the status line", `Example receipt:\u0085${STATUS}`, false],
      ["a private-use placeholder on the status line", `${STATUS}\ue002`, false],
      ["exactly 300 raw characters", `${" ".repeat(300 - STATUS.length)}${STATUS}`, true],
      ["301 raw characters", `${" ".repeat(301 - STATUS.length)}${STATUS}`, false],
      ["a vertical tab joining cells", `Email address\v${EMAIL}\vConfirmed`, false],
      ["no-break spaces between inline cells", `Email address\u00a0${EMAIL}\u00a0Confirmed`, true],
      ["em spaces between inline cells", `Email address\u2003${EMAIL}\u2003Confirmed`, true],
    ] as const)("%s (verified=%s)", (_label, text, expected) => {
      expect(classify(account(text)).verified).toBe(expected);
    });

    it("the status line already on the anchor never completes, whatever its case and spacing (A6)", () => {
      expect(classify(account(STATUS), { before: signals({ text: `EMAIL   ADDRESS ${EMAIL.toUpperCase()}  CONFIRMED.` }) })).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });

    it("a pending data marker beside the status line never completes (A2)", () => {
      expect(classify(account(STATUS, { pendingMarker: true }))).toMatchObject({ verified: false, pending: true });
    });
  });

  describe("identity matching is literal (index search, never a regex built from the identity)", () => {
    it.each([
      ["a dot", "x.y@mail.test", "Email address xzy@mail.test confirmed."],
      ["a dot in the domain", "x.y@mail.test", "Email address x.y@mailxtest confirmed."],
      ["a plus", "ab+c@mail.test", "Email address abbbc@mail.test confirmed."],
      ["a star", "a*b@mail.test", "Email address aaab@mail.test confirmed."],
      ["a character class", "[ab]@mail.test", "Email address a@mail.test confirmed."],
      ["an alternation", "a|b@mail.test", "Email address b@mail.test confirmed."],
      ["a group and a quantifier", "(a){2}@mail.test", "Email address aa@mail.test confirmed."],
    ])("does not let %s in the identity match other text", (_label, email, text) => {
      expect(classify(account(text), { binding: { email } }).verified).toBe(false);
    });

    it.each(["x.y@mail.test", "ab+c@mail.test", "a*b@mail.test", "[ab]@mail.test", "a|b@mail.test", "(a){2}@mail.test", "a$b^c\\d@mail.test"])("matches %s exactly, without throwing", (email) => {
      expect(classify(account(`Email address ${email} confirmed.`), { binding: { email } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("never takes the placeholder characters on a page for the identity", () => {
      for (const marker of ["", "", "⟦ID⟧", "⟦EMAIL⟧"]) {
        expect(classify(account(`Email address ${marker} confirmed.`)).verified).toBe(false);
        expect(classify(account(`${marker} has been verified.`)).verified).toBe(false);
      }
    });
  });

  describe("a short login identifier never binds", () => {
    it("does not take 'signed in as' a login identifier shorter than 8 characters as the bound account", () => {
      expect(classify(account(`Signed in as member7\n${STATUS}`), { binding: { loginIdentifier: "member7" } }).verified).toBe(false);
      expect(classify(account(`Signed in as member78\n${STATUS}`), { binding: { loginIdentifier: "member78" } })).toMatchObject(verifiedAs("EMAIL"));
    });

    it("does not refuse a contradiction about a short identifier that never binds, but still needs the e-mail line", () => {
      expect(classify(account(`member7 unverified seller\n${STATUS}`), { binding: { loginIdentifier: "member7" } })).toMatchObject(verifiedAs("EMAIL"));
    });
  });

  /**
   * LANDING-SURFACE COVERAGE MATRIX (LEAD DECISIONS section 14 m6, 14.1).
   * This block measures which SYNTHETIC, framework-shaped landing surfaces the observer accepts. It is surface coverage
   * only: it is not effect proof (no site state is observed here) and not real-site compatibility (the shapes are
   * hand-written approximations, not captured landings). It is reported separately from extraction coverage.
   */
  describe("landing-surface coverage matrix: synthetic shapes, surface coverage only (not effect proof, not real-site compatibility)", () => {
    type Row = Readonly<{ surface: string; after: VerificationSignals; urls?: string[]; expected: Readonly<{ verified: boolean; reason: string | null }> }>;
    const rows: Row[] = [
      { surface: "Devise: flash on the sign-in page", after: signals({ text: "Your email address has been successfully confirmed.\nLog in\nEmail\nPassword\nRemember me\nLog in", loginForm: true }), urls: [LINK, "https://site.test/users/sign_in"], expected: { verified: false, reason: "email_verification:account_status_unproven" } },
      { surface: "django-allauth: 'You have confirmed that ID is an e-mail address for user ...'", after: account(`You have confirmed that ${EMAIL} is an e-mail address for user ${LOGIN}.`), expected: { verified: false, reason: "email_verification:effect_unproven" } },
      { surface: "django-allauth, signed out: the same receipt on the login page", after: signals({ text: `You have confirmed ${EMAIL}.\nSign In\nUsername\nPassword`, loginForm: true }), expected: { verified: false, reason: "email_verification:effect_unproven" } },
      { surface: "Laravel: dashboard at ?verified=1 with no status text", after: account("Dashboard\nYou're logged in!\nLog Out"), urls: [LINK, "https://site.test/dashboard?verified=1"], expected: { verified: false, reason: "email_verification:effect_unproven" } },
      { surface: "Discourse: account activation page", after: signals({ text: "Activate your account\nYour account is activated and ready to use.\nContinue to site" }), expected: { verified: false, reason: "email_verification:account_status_unproven" } },
      { surface: "GitHub-style e-mail settings label row", after: account(`Emails\n${EMAIL}\tPrimary\tVerified\nAdd email address\nSign out`), expected: { verified: false, reason: "email_verification:effect_unproven" } },
      { surface: "GitHub-style label badge on one line", after: account(`Emails\n${EMAIL} Primary Verified\nSign out`), expected: { verified: false, reason: "email_verification:effect_unproven" } },
      { surface: "masked e-mail address", after: account("Email address m***@mail-fixture.test confirmed."), expected: { verified: false, reason: "email_verification:effect_unproven" } },
      { surface: "settings page with a change-password field (page read: loginForm=false)", after: account(`Account settings\n${STATUS}\nChange password\nCurrent password\nNew password\nUpdate password\nSign out`), expected: { verified: true, reason: null } },
      { surface: "settings page whose password field belongs to a sign-in form (page read: loginForm=true)", after: account(`Account settings\n${STATUS}\nSign in again\nPassword\nSign in`, { loginForm: true }), expected: { verified: false, reason: "email_verification:account_status_unproven" } },
      { surface: "observer-shaped: the loopback fixture's authenticated profile (written for this grammar)", after: account(`Profile settings\nEmail address confirmed.\n${STATUS}\nView profile\nWebsite\nBio\nSave profile\nLogout`), expected: { verified: true, reason: null } },
    ];
    it.each(rows.map((row) => [row.surface, row] as const))("%s", (_surface, row) => {
      const result = classify(row.after, { binding: row.urls ? { navigatedUrls: row.urls } : {} });
      expect({ verified: result.verified, reason: result.reason }).toEqual(row.expected);
    });
  });

  /**
   * SEC-W5-R0-02 (b) and SEC-W5-R0-03 (LEAD DECISIONS 14.3 item 1b): C1, the dispatch itself changed the canonical
   * origin's cookie set. Refusal-only and never sufficient: it does not equate a cookie or a session with verification.
   * Reported as session_unchanged only when every other rule would have completed (14.3 item 5).
   */
  describe("C1: the dispatch must have changed the canonical origin's cookies (refusal-only, never sufficient)", () => {
    it.each([
      ["false", false],
      ["missing", undefined],
      ["the string \"true\"", "true"],
      ["1", 1],
      ["null", null],
    ])("refuses an otherwise complete landing when sessionChanged is %s (session_unchanged)", (_label, sessionChanged) => {
      expect(classify(account(STATUS), { binding: { sessionChanged } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:session_unchanged" });
    });

    it("SEC-W5-R0-03: a done page templating the pending registration's address beside a static logout link, with no cookie change, does not complete", () => {
      const done = account("Site\nLog out\nYour e-mail member.one+tag@mail-fixture.test has been confirmed.");
      expect(classify(done, { binding: { sessionChanged: false } })).toMatchObject({ verified: false, matched: "EMAIL", reason: "email_verification:session_unchanged" });
      // Every other rule completes it: only C1 refuses this page.
      expect(classify(done)).toMatchObject(verifiedAs("EMAIL"));
    });

    it("is never sufficient: a changed cookie set completes nothing on its own", () => {
      expect(classify(account("Site\nYour account has been confirmed."))).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
      expect(classify(account("Welcome back"))).toMatchObject({ verified: false, reason: "email_verification:effect_unproven" });
      expect(classify(signals({ text: STATUS }))).toMatchObject({ verified: false, reason: "email_verification:account_status_unproven" });
    });

    type PrecedenceRow = Readonly<{ after: VerificationSignals; before?: VerificationSignals; navigatedUrls?: string[]; reason: string }>;
    const precedence: ReadonlyArray<readonly [string, PrecedenceRow]> = [
      ["a generic done page", { after: account("Site\nYour account has been confirmed."), reason: "email_verification:account_status_unproven" }],
      ["a page without any statement", { after: account("Welcome back"), reason: "email_verification:effect_unproven" }],
      ["a rejected link", { after: account(`${STATUS}\nThis verification link has expired.`), reason: "email_verification:rejected" }],
      ["an authenticated anchor (M1)", { after: account(STATUS), before: account("Site\nLogout"), reason: "email_verification:preexisting_session" }],
      ["an echoed address (A5)", { after: account(STATUS), navigatedUrls: [`https://site.test/done?email=${EMAIL}`], reason: "email_verification:account_status_unproven" }],
      ["another signed-in account (A4)", { after: account(`Signed in as other@mail.test\n${STATUS}`), reason: "email_verification:account_status_unproven" }],
      ["a contradiction (m3)", { after: account(`${STATUS}\nEmail address ${EMAIL} not confirmed yet.`), reason: "email_verification:account_status_unproven" }],
      ["no logout control (A1)", { after: signals({ text: STATUS }), reason: "email_verification:account_status_unproven" }],
    ];
    it.each(precedence)("keeps the existing code for %s without a cookie change (14.3 item 5)", (_label, row) => {
      const result = classify(row.after, { ...(row.before ? { before: row.before } : {}), binding: { sessionChanged: false, ...(row.navigatedUrls ? { navigatedUrls: row.navigatedUrls } : {}) } });
      expect(result).toMatchObject({ verified: false, reason: row.reason });
    });
  });

  describe("route-independent exports stay as they were", () => {
    it("leaves the legacy transition verified on generic text (the KNOWN rule, residual R1)", () => {
      expect(classifyEmailVerificationTransition(ANCHOR, signals({ text: "Your account has been confirmed." }))).toEqual({ verified: true, rejected: false, pending: false });
      expect(classifyEmailVerification(signals({ text: STATUS }))).toEqual({ verified: false, rejected: false, pending: false });
    });
  });
});

/**
 * C1's in-memory comparison (LEAD DECISIONS 14.3 item 1b). The worker passes the storageState it captured before
 * admission and the one after the landing; only the canonical origin's cookies count, compared by name, domain and path
 * with their value. The function returns a boolean only: no name, value or domain ever leaves it.
 */
describe("canonicalOriginCookiesChanged (C1)", () => {
  const ORIGIN = "https://site.test";
  type Cookie = Readonly<{ name: string; value: string; domain: string; path: string; expires?: number }>;
  const cookie = (name: string, value: string, domain = "site.test", path = "/", expires = -1): Cookie => ({ name, value, domain, path, expires });
  const state = (...cookies: Cookie[]) => ({ cookies, origins: [] });

  it.each([
    ["no change", state(cookie("session", "a")), state(cookie("session", "a")), false],
    ["no cookies before or after", state(), state(), false],
    ["a new cookie on the canonical host", state(), state(cookie("session", "a")), true],
    ["a new cookie beside an unchanged one", state(cookie("csrf", "x")), state(cookie("csrf", "x"), cookie("session", "a")), true],
    ["a changed value", state(cookie("session", "a")), state(cookie("session", "b")), true],
    ["another origin's new cookie only", state(), state(cookie("session", "a", "other.test")), false],
    ["another origin's changed cookie only", state(cookie("session", "a", "other.test")), state(cookie("session", "b", "other.test")), false],
    ["a sub-domain's host-only cookie", state(), state(cookie("session", "a", "sub.site.test")), false],
    ["a sub-domain's domain cookie", state(), state(cookie("session", "a", ".sub.site.test")), false],
    ["a domain cookie of the canonical host", state(), state(cookie("session", "a", ".site.test")), true],
    ["a look-alike domain", state(), state(cookie("session", "a", "evilsite.test")), false],
    ["upper case in the cookie domain", state(), state(cookie("session", "a", "SITE.TEST")), true],
    ["a removed cookie only", state(cookie("session", "a")), state(), false],
    ["an expiry-only change", state(cookie("session", "a", "site.test", "/", 100)), state(cookie("session", "a", "site.test", "/", 200)), false],
    ["the same name on another path", state(cookie("session", "a", "site.test", "/")), state(cookie("session", "a", "site.test", "/"), cookie("session", "a", "site.test", "/account")), true],
  ] as const)("%s", (_label, before, after, expected) => {
    expect(canonicalOriginCookiesChanged(before, after, ORIGIN)).toBe(expected);
  });

  it("counts a parent-domain cookie for a sub-domain origin, never a sibling's", () => {
    expect(canonicalOriginCookiesChanged(state(), state(cookie("session", "a", ".site.test")), "https://www.site.test")).toBe(true);
    expect(canonicalOriginCookiesChanged(state(), state(cookie("session", "a", "api.site.test")), "https://www.site.test")).toBe(false);
  });

  it.each([
    ["a null before state", null, state(cookie("session", "a"))],
    ["a null after state", state(), null],
    ["a before state without cookies", {}, state(cookie("session", "a"))],
    ["cookies that are not an array", { cookies: "session=a" }, state(cookie("session", "a"))],
    ["an after state whose cookies are not an array", state(), { cookies: { session: "a" } }],
  ])("fails closed (unchanged) on %s", (_label, before, after) => {
    expect(canonicalOriginCookiesChanged(before, after, ORIGIN)).toBe(false);
  });

  it("ignores malformed cookie entries and a malformed canonical origin", () => {
    expect(canonicalOriginCookiesChanged(state(), { cookies: [null, 1, { name: 1, value: "a", domain: "site.test", path: "/" }, { name: "s", value: 2, domain: "site.test", path: "/" }] }, ORIGIN)).toBe(false);
    expect(canonicalOriginCookiesChanged(state(), state(cookie("session", "a")), "not an origin")).toBe(false);
    expect(canonicalOriginCookiesChanged(state(), state(cookie("session", "a")), null)).toBe(false);
  });

  it("returns only a boolean (no cookie name, value or domain leaves it)", () => {
    expect(typeof canonicalOriginCookiesChanged(state(), state(cookie("session", "secret-value")), ORIGIN)).toBe("boolean");
  });
});
