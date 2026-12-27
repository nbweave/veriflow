import { describe, expect, it, vi } from "vitest";
import { analyzeSiteIntakeCandidate, candidateAnalysisRequiresEmail } from "./site-intake-analysis";
import { isSiteCandidateSmokeReady } from "./site-candidate-test-gate";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { validateScenarioSchema } from "./site-scenario-schema";
import { serializeGenericRegistrationExplorerHeader, type GenericRegistrationExplorerObservation } from "./generic-registration-discovery-explorer";

describe("site intake analysis", () => {
  it("uses generic browser registration explorer evidence when static HTML has only a login entry path", async () => {
    const explorer: GenericRegistrationExplorerObservation = {
      version: 1,
      status: "completed",
      checkedAt: "2026-07-21T00:00:00.000Z",
      maxDepth: 3,
      exploredNodes: 3,
      nodes: [
        { id: "1", url: "https://example.com/", depth: 0, path: [{ action: "start", url: "https://example.com/" }], actionCount: 1, formCandidateCount: 0, bestScore: 0 },
        {
          id: "2",
          url: "https://example.com/login",
          depth: 1,
          path: [
            { action: "start", url: "https://example.com/" },
            { action: "navigate", url: "https://example.com/login", label: "Log in" }
          ],
          actionCount: 1,
          formCandidateCount: 0,
          bestScore: 0
        },
        {
          id: "3",
          url: "https://example.com/register",
          depth: 2,
          path: [
            { action: "start", url: "https://example.com/" },
            { action: "navigate", url: "https://example.com/login", label: "Log in" },
            { action: "navigate", url: "https://example.com/register", label: "Create account" }
          ],
          actionCount: 0,
          formCandidateCount: 1,
          bestScore: 74
        }
      ],
      candidates: [],
      bestFlow: {
        id: "3:1",
        pageUrl: "https://example.com/register",
        depth: 2,
        path: [
          { action: "start", url: "https://example.com/" },
          { action: "navigate", url: "https://example.com/login", label: "Log in" },
          { action: "navigate", url: "https://example.com/register", label: "Create account" }
        ],
        formKind: "role_form",
        formSelector: "[role=\"form\"][aria-label=\"Create account\"]",
        formAction: "https://example.com/register",
        confidence: 94,
        score: 74,
        evidence: ["generic_registration_explorer_v2", "role_form", "registration_context"],
        fields: {
          email: { selector: "input[name='email']", kind: "email", required: true },
          password: { selector: "input[name='password']", kind: "password", required: true },
          username: { selector: "input[name='username']", kind: "username", required: false }
        },
        requiredCheckboxSelectors: ["input[name='terms']"],
        unsupportedRequiredControlSelectors: [],
        submitSelector: "button#create-account",
        captchaDetected: false,
        emailFirst: false,
        multiStep: false
      }
    };
    explorer.candidates = [explorer.bestFlow!];
    const response = new Response("<!doctype html><html><body><a href='/login'>Log in</a></body></html>", {
      status: 200,
      headers: {
        "content-type": "text/html",
        "x-veriflow-registration-explorer": serializeGenericRegistrationExplorerHeader(explorer)
      }
    });
    Object.defineProperty(response, "url", { value: "https://example.com/register" });
    const result = await analyzeSiteIntakeCandidate("https://example.com/", {
      fetchImpl: vi.fn(async () => response),
      trustedBrowserEvidence: true
    });

    expect(result.analysis.browserAnalysis?.registrationExplorer?.bestFlow?.pageUrl).toBe("https://example.com/register");
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/register");
    expect(result.analysis.registrationMap.fields.email).toMatchObject({ selector: "input[name='email']", source: "detected" });
    expect(result.analysis.registrationMap.fields.password).toMatchObject({ selector: "input[name='password']", source: "detected" });
    expect(result.analysis.registrationMap.submit?.selector).toBe("button#create-account");
    expect(result.analysis.registrationMap.requiredCheckboxes).toEqual([{ selector: "input[name='terms']", evidence: expect.any(Array) }]);
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_registration_form");
    expect(getSiteCandidateRegistrationGate(result.analysis).canQueue).toBe(true);
  });

  it("compiles a browser explorer exact form into a registration probe schema", async () => {
    const explorer: GenericRegistrationExplorerObservation = {
      version: 1,
      status: "completed",
      checkedAt: "2026-07-21T00:00:00.000Z",
      maxDepth: 3,
      exploredNodes: 2,
      nodes: [
        { id: "1", url: "https://example.com/", depth: 0, path: [{ action: "start", url: "https://example.com/" }], actionCount: 1, formCandidateCount: 0, bestScore: 0 },
        {
          id: "2",
          url: "https://example.com/register",
          depth: 1,
          path: [
            { action: "start", url: "https://example.com/" },
            { action: "navigate", url: "https://example.com/register", label: "Register" }
          ],
          actionCount: 0,
          formCandidateCount: 1,
          bestScore: 79
        }
      ],
      candidates: [],
      bestFlow: {
        id: "2:1",
        pageUrl: "https://example.com/register",
        depth: 1,
        path: [
          { action: "start", url: "https://example.com/" },
          { action: "navigate", url: "https://example.com/register", label: "Register" }
        ],
        formKind: "form",
        formSelector: "form#register",
        formAction: "https://example.com/register",
        confidence: 99,
        score: 79,
        evidence: ["registration_context"],
        fields: {
          email: { selector: "input[name='email']", kind: "email", required: true },
          password: { selector: "input[name='password']", kind: "password", required: true },
          username: { selector: "input[name='username']", kind: "username", required: false }
        },
        requiredCheckboxSelectors: ["input[name='terms']"],
        unsupportedRequiredControlSelectors: [],
        submitSelector: "button[type='submit']",
        captchaDetected: false,
        emailFirst: false,
        multiStep: false
      }
    };
    explorer.candidates = [explorer.bestFlow!];
    const response = new Response("<!doctype html><html><body><a href='/register'>Register</a></body></html>", {
      status: 200,
      headers: {
        "content-type": "text/html",
        "x-veriflow-registration-explorer": serializeGenericRegistrationExplorerHeader(explorer)
      }
    });
    Object.defineProperty(response, "url", { value: "https://example.com/register" });
    const result = await analyzeSiteIntakeCandidate("https://example.com/", {
      fetchImpl: vi.fn(async () => response),
      trustedBrowserEvidence: true
    });

    expect(result.analysis.registrationMap.submit).toMatchObject({
      selector: "button[type='submit']",
      evidence: expect.arrayContaining([
        "generic_registration_explorer_v2",
        "form id=register",
        "form action=https://example.com/register"
      ])
    });
    const schema = buildRegistrationProbeSchemaFromAnalysis(result.analysis);
    expect(schema).toBeDefined();
    expect(schema?.registrationAdapter).toBe("generic_exact_registration_v1");
    expect(schema?.steps).toEqual(expect.arrayContaining([
      { action: "fill", selector: "form#register input[name='email']", value: "{{email}}" },
      { action: "fill", selector: "form#register input[name='password']", value: "{{sitePassword}}" },
      { action: "click", selector: "form#register button[type='submit'], form#register input[type='submit']" }
    ]));
  });

  it("records only the exact reusable OSSN registration contract", async () => {
    const form = `<!doctype html><html><body>
      <form id="ossn-home-signup" action="/chat/action/user/register" method="post">
        <input type="hidden" name="ossn_ts" value="1">
        <input type="hidden" name="ossn_token" value="token">
        <input type="text" name="firstname"><input type="text" name="lastname">
        <input type="text" name="email"><input type="text" name="email_re">
        <input type="text" name="username"><input type="password" name="password">
        <input type="text" name="birthdate" readonly>
        <input type="radio" name="gender" value="male"><input type="radio" name="gender" value="female">
        <input type="checkbox" name="gdpr_agree">
        <input type="submit" id="ossn-submit-button" value="Create an account">
      </form></body></html>`;
    const analyze = (html: string) => analyzeSiteIntakeCandidate("https://social.example/chat/", {
      fetchImpl: vi.fn(async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }))
    });

    const result = await analyze(form);
    expect(result.analysis.registrationMap.extendedRegistration).toEqual({
      kind: "ossn_standard_v1",
      registrationActionUrl: "https://social.example/chat/action/user/register",
      formSelector: "form#ossn-home-signup",
      firstNameSelector: "input[name='firstname']",
      lastNameSelector: "input[name='lastname']",
      emailSelector: "input[name='email']",
      emailConfirmationSelector: "input[name='email_re']",
      usernameSelector: "input[name='username']",
      passwordSelector: "input[name='password']",
      birthdateSelector: "input[name='birthdate']",
      genderSelector: "input[name='gender']",
      gdprTermsSelector: "input[name='gdpr_agree']",
      submitSelector: "#ossn-submit-button"
    });
    expect(result.analysis.registrationMap.submit?.selector).toBe("#ossn-submit-button");

    expect((await analyze(form.replace('id="ossn-submit-button"', 'id="signup-button"')))
      .analysis.registrationMap.extendedRegistration).toBeUndefined();
    expect((await analyze(form.replace('<input type="checkbox" name="gdpr_agree">', '<input type="text" name="mobile">')))
      .analysis.registrationMap.extendedRegistration).toBeUndefined();
    expect((await analyze(form.replace('/chat/action/user/register', 'https://attacker.example/action/user/register')))
      .analysis.registrationMap.extendedRegistration).toBeUndefined();
  });

  it("records the exact CommentsA email signup contract without using the Google signup button", async () => {
    const html = `<!doctype html><html><body>
      <form id="login-form" action="/profile/signup/" method="post">
        <input type="hidden" name="csrfmiddlewaretoken" value="token">
        <button id="google-signup" type="button">Continue with Google</button>
        <input id="display-name-input" name="display_name" type="text" required aria-label="Name">
        <input id="email-input" name="email" type="email" required aria-label="e.g. johndoe@email.com">
        <input id="password-input" name="password" type="password" required aria-label="Password">
        <div class="g-recaptcha" data-sitekey="commentsaSiteKey123"></div>
        <textarea id="g-recaptcha-response" name="g-recaptcha-response" class="recaptcha_challenge_field"></textarea>
        <input type="hidden" name="recaptcha_response_field" value="manual_challenge">
        <input name="age-declaration" type="checkbox" required> I am 18 or older
        <input name="tos" type="checkbox" required> I agree to Terms of Service
        <input name="privacy-policy" type="checkbox" required> I consent to Privacy Policy
        <input name="data-sharing" type="checkbox"> Optional marketing consent
        <button id="signup-button" type="submit">Sign up</button>
      </form>
    </body></html>`;
    const fetchImpl = vi.fn(async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }));
    const result = await analyzeSiteIntakeCandidate("https://comments-fixture-a.example/profile/signup/", { fetchImpl });

    expect(result.analysis.registrationMap.submit?.selector).toBe("#signup-button");
    expect(result.analysis.registrationMap.submit?.selector).not.toBe("#google-signup");
    expect(result.analysis.capabilities.unsupportedRequiredFieldDetected).toBe(false);
    expect(result.analysis.registrationMap.fields).toMatchObject({
      username: { selector: "input[name='display_name']", source: "detected" },
      email: { selector: "input[name='email']", source: "detected" },
      password: { selector: "input[name='password']", source: "detected" }
    });
    expect(result.analysis.registrationMap.genericExactRegistration).toMatchObject({
      kind: "generic_exact_registration_token_captcha_v2",
      registrationUrl: "https://comments-fixture-a.example/profile/signup/",
      formSelector: "form#login-form",
      usernameSelector: "input[name='display_name']",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      requiredCheckboxSelectors: ["input[name='age-declaration']", "input[name='tos']", "input[name='privacy-policy']"],
      submitSelector: "#signup-button",
      tokenCaptcha: {
        kind: "recaptcha_v2",
        siteKey: "commentsaSiteKey123",
        responseSelector: "form#login-form textarea[name='g-recaptcha-response']"
      }
    });
    const instructions = result.analysis.registrationMap.instructions;
    const actions = instructions.map((step) => step.action);
    expect(instructions.slice(1, 8).map((step) => step.target)).toEqual([
      "input[name='display_name']",
      "input[name='email']",
      "input[name='password']",
      "input[name='age-declaration']",
      "input[name='tos']",
      "input[name='privacy-policy']",
      "form#login-form .g-recaptcha[data-sitekey]"
    ]);
    expect(actions.indexOf("solveCaptcha")).toBeGreaterThan(-1);
    expect(actions.indexOf("solveCaptcha")).toBeLessThan(actions.indexOf("click"));
    expect(actions.indexOf("solveCaptcha")).toBe(actions.indexOf("click") - 1);
    const schema = buildRegistrationProbeSchemaFromAnalysis(result.analysis);
    const schemaSteps = schema?.steps as Array<Record<string, unknown>>;
    expect(schema).toBeDefined();
    expect(schemaSteps.slice(3, 11)).toEqual([
      { action: "fill", selector: "form#login-form input[name='display_name']", value: "{{uniqueUsername}}" },
      { action: "fill", selector: "form#login-form input[name='email']", value: "{{email}}" },
      { action: "fill", selector: "form#login-form input[name='password']", value: "{{sitePassword}}" },
      { action: "check", selector: "form#login-form input[name='age-declaration']", checked: true },
      { action: "check", selector: "form#login-form input[name='tos']", checked: true },
      { action: "check", selector: "form#login-form input[name='privacy-policy']", checked: true },
      expect.objectContaining({
        action: "solveCaptcha",
        kind: "recaptcha_v2",
        siteKeySelector: "form#login-form .g-recaptcha[data-sitekey]",
        responseSelector: "form#login-form textarea[name='g-recaptcha-response']"
      }),
      { action: "click", selector: "form#login-form #signup-button" }
    ]);
    expect(schemaSteps.findIndex((step) => step.action === "solveCaptcha")).toBe(
      schemaSteps.findIndex((step) => step.action === "click") - 1
    );
    expect(JSON.stringify(schema)).not.toMatch(/clientKey|captchaResponseToken|providerTaskId/i);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(validateScenarioSchema(schema!)).toEqual([]);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("records a MyBB agreement contract only on the observed register route", async () => {
    const agreement = `<!doctype html><html><body>
      <form action="member.php" method="post">
        <input type="hidden" name="action" value="register">
        <input type="hidden" name="my_post_key" value="token">
        <p>By registering you agree to the forum rules.</p>
        <input type="submit" name="agree" value="I Agree">
        <input type="submit" name="not_agree" value="I Do Not Agree">
      </form></body></html>`;
    const fetchImpl = vi.fn(async () => new Response(agreement, {
      status: 200,
      headers: { "content-type": "text/html" }
    }));
    const result = await analyzeSiteIntakeCandidate("https://forum.example/community/member.php?action=register", {
      fetchImpl,
      followAgreementForms: false
    });

    expect(result.analysis.registrationMap.submit).toBeDefined();
    expect(result.analysis.registrationMap.extendedRegistration).toEqual(expect.objectContaining({
      kind: "mybb_standard_image_captcha_v1",
      registrationUrl: "https://forum.example/community/member.php?action=register",
      agreementActionUrl: "https://forum.example/community/member.php",
      agreementRequired: true,
      agreementSubmitSelector: "input[name='agree'][type='submit']",
      captchaResponseSelector: "input[name='imagestring']"
    }));
    expect(result.analysis.registrationMap.submit).toMatchObject({
      selector: "input[name='agree'][type='submit']",
      evidence: expect.arrayContaining(["input action=register", "mybb agreement form observed"])
    });
    expect(result.analysis.registrationMap.fields).toMatchObject({
      email: { selector: "input[name='email']", source: "detected" },
      password: { selector: "input[name='password']", source: "detected" },
      username: { selector: "input[name='username']", source: "detected" },
      passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
      description: { source: "fallback" },
      link: { source: "fallback" }
    });
    expect(getSiteCandidateRegistrationGate(result.analysis, { allowCaptcha: true })).toMatchObject({ canQueue: true, reasons: [] });

    const bare = await analyzeSiteIntakeCandidate("https://forum.example/community/member.php", { fetchImpl, followAgreementForms: false });
    expect(bare.analysis.registrationMap.extendedRegistration).toBeUndefined();
  });

  it("records an exact extended WoWonder registration contract", async () => {
    const extendedForm = `<!doctype html><html><body>
      <form id="register" action="/register">
        <input id="username" name="username" type="text" required>
        <input id="email" name="email" type="email" required>
        <input id="first_name" name="first_name" type="text" required>
        <input id="last_name" name="last_name" type="text" required>
        <input id="password" name="password" type="password" required>
        <input id="confirm_password" name="confirm_password" type="password" required>
        <input id="birthday" name="birthday" type="date" required>
        <select id="relationship" name="relationship" required><option value="single">Single</option></select>
        <textarea id="about" name="about" required></textarea>
        <input id="school" name="school" type="text" required>
        <input id="working" name="working" type="text" required>
        <select id="gender" name="gender" required><option value="other">Other</option></select>
        <input id="register_avatar" name="avatar" type="file" accept="image/*" required>
        <input id="register_cover" name="cover" type="file" accept="image/*" required>
        <input id="accept_terms" name="accept_terms" type="checkbox" required>
        <button id="vev-register-location-btn" type="button">Location</button>
        <span id="vev-register-location-status">Checking</span>
        <input id="register_lat" name="register_lat" type="hidden">
        <input id="register_lng" name="register_lng" type="hidden">
        <input id="register_accuracy" name="register_accuracy" type="hidden">
        <input id="register_location_source" name="register_location_source" type="hidden">
        <button id="sign_submit" type="submit">Register</button>
      </form></body></html>`;
    const fetchImpl = vi.fn(async () => new Response(extendedForm, {
      status: 200,
      headers: { "content-type": "text/html" }
    }));

    const result = await analyzeSiteIntakeCandidate("https://social.example/register", { fetchImpl });

    expect(result.analysis.registrationMap.extendedRegistration).toEqual(expect.objectContaining({
      kind: "wowonder_extended_v1",
      formSelector: "form#register",
      avatarSelector: "#register_avatar",
      coverSelector: "#register_cover",
      submitSelector: "#sign_submit"
    }));
    expect(result.analysis.registrationMap.submit?.selector).toBe("#sign_submit");

    const incomplete = await analyzeSiteIntakeCandidate("https://social.example/register", {
      fetchImpl: vi.fn(async () => new Response(extendedForm.replace(/<input id="register_cover"[^>]+>/, ""), {
        status: 200,
        headers: { "content-type": "text/html" }
      }))
    });
    expect(incomplete.analysis.registrationMap.extendedRegistration).toBeUndefined();
  });

  it("records the disabled WoWonder submit that the exact terms checkbox enables", async () => {
    const html = `<!doctype html><html><body>
      <form id="register" method="post">
        <input name="username" type="text">
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <input name="confirm_password" type="password">
        <textarea name="description"></textarea>
        <input id="accept_terms" name="accept_terms" type="checkbox" onchange="activateButton(this)">
        <button id="sign_submit" type="submit" disabled>Sign up</button>
      </form>
      <script>function activateButton(element) { document.getElementById('sign_submit').disabled = !element.checked; }</script>
    </body></html>`;
    const result = await analyzeSiteIntakeCandidate("https://social.example/register", {
      fetchImpl: vi.fn(async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }))
    });

    expect(result.analysis.registrationMap.submit?.selector).toBe("#sign_submit");
    expect(result.analysis.registrationMap.requiredCheckboxes).toEqual([
      expect.objectContaining({ selector: "input[name='accept_terms']" })
    ]);
  });

  it("does not trust an unrelated activateButton script for a disabled submit", async () => {
    const html = `<!doctype html><html><body>
      <form id="register" method="post">
        <input name="email" type="email" required>
        <input name="password" type="password" required>
        <input name="accept_terms" type="checkbox">
        <button id="sign_submit" type="submit" disabled>Sign up</button>
        <script>function activateButton() { return true; }</script>
      </form>
    </body></html>`;
    const result = await analyzeSiteIntakeCandidate("https://social.example/register", {
      fetchImpl: vi.fn(async () => new Response(html, { status: 200, headers: { "content-type": "text/html" } }))
    });

    expect(result.analysis.registrationMap.submit?.selector).not.toBe("#sign_submit");
  });

  it("does not trust a remote page that spoofs the internal browser proof header", async () => {
    const html = `<form id="register">
      <input name="email" type="email"><input name="password" type="password">
      <input name="accept_terms" type="checkbox" onchange="activateButton(this)">
      <button id="sign_submit" type="submit" disabled>Sign up</button>
    </form>`;
    const result = await analyzeSiteIntakeCandidate("https://social.example/register", {
      fetchImpl: vi.fn(async () => new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html",
          "x-veriflow-terms-submit-toggle": "verified"
        }
      }))
    });

    expect(result.analysis.registrationMap.submit?.evidence).not.toContain(
      "browser verified accept_terms enables #sign_submit"
    );
  });

  it("builds an MVP4 draft from fetched registration HTML", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Join Example</title></head>
          <body>
            <form id="signup" action="/register">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <input name="display_name" />
              <button type="submit">Create account</button>
            </form>
            <a href="/settings/profile">Profile settings</a>
            <textarea name="bio"></textarea>
            <input type="url" name="website" />
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.source).toBe("html_fetch");
    expect(result.analysis.confidence).toBe("high");
    expect(result.analysis.capabilities).toEqual(
      expect.objectContaining({
        registrationFormDetected: true,
        profileUrlDetected: true,
        descriptionFieldDetected: true,
        linkFieldDetected: true
      })
    );
    expect(result.analysis.stages.find((stage) => stage.stage === "registration")).toEqual(
      expect.objectContaining({
        status: "form_detected",
        url: "https://example.com/signup"
      })
    );
    expect(result.analysis.registrationMap).toEqual(
      expect.objectContaining({
        entryUrl: "https://example.com/signup",
        registrationUrl: "https://example.com/signup",
        confidence: "high",
        fields: expect.objectContaining({
          email: expect.objectContaining({ selector: "input[name='email']", source: "detected" }),
          password: expect.objectContaining({ selector: "input[name='password']", source: "detected" }),
          description: expect.objectContaining({ selector: "textarea[name='bio']", source: "detected" }),
          link: expect.objectContaining({ selector: "input[name='website']", source: "detected" })
        }),
        verification: expect.objectContaining({
          requiredPassedTests: 10,
          smokeRequired: true
        })
      })
    );
    expect(result.draftSchema.registrationMap).toEqual(result.analysis.registrationMap);
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "fill", selector: "input[name='email']", value: "{{email}}" },
        { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" },
        { action: "fillIfVisible", selector: "input[name='display_name']", value: "{{uniqueUsername}}", timeoutMs: 2000 },
        { action: "goto", url: "https://example.com/settings/profile" },
        { action: "fill", selector: "textarea[name='bio']", value: "{{description}}" },
        { action: "setHtml", selector: "input[name='website']", value: "{{linkHtml}}" }
      ])
    );
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("recognizes localized pseudonym fields without treating picture URLs as placement links", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html><html><body>
          <form action="/signup.html">
            <label>Pseudonyme</label><input type="text" name="pseudo_inc" required>
            <input type="text" name="mail_inc" aria-label="E-mail" required>
            <input type="password" name="pass1_inc" required>
            <input type="password" name="pass2_inc" aria-label="Repeat password" required>
            <label>Public picture URL</label><input type="text" name="picture">
            <button type="submit">Creer un compte</button>
          </form>
        </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup.html", { fetchImpl });

    expect(result.analysis.registrationMap.fields.username).toEqual(
      expect.objectContaining({ selector: "input[name='pseudo_inc']", source: "detected" })
    );
    expect(result.analysis.registrationMap.fields.link?.source).not.toBe("detected");
    expect(result.analysis.capabilities.linkFieldDetected).toBe(false);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("detects legacy human-validation image CAPTCHAs", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html><html><body><form action="/user/access.cgi">
          <input name="email"><input type="password" name="pass">
          <label>Human validation</label>
          <img src="/token.do?token=abc123"><input name="token" maxlength="5">
          <input type="submit" value="Submit">
        </form></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/user/access.cgi?w=signup", { fetchImpl });

    expect(result.analysis.capabilities.captchaDetected).toBe(true);
    expect(result.analysis.registrationMap.blockers).toContainEqual(expect.objectContaining({ type: "captcha" }));
  });

  it("persists a typed generic token CAPTCHA contract from an exact rendered registration form", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html><html><body>
          <form id="join-form" action="/join">
            <input name="email" type="email" required>
            <input name="password" type="password" required>
            <input name="terms" type="checkbox" required> I accept Terms
            <button type="submit">Join</button>
            <iframe src="https://www.google.com/recaptcha/api2/anchor?k=iframeSiteKey123"></iframe>
            <textarea name="g-recaptcha-response"></textarea>
          </form>
        </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://captcha.example/join", { fetchImpl });
    const generic = result.analysis.registrationMap.genericExactRegistration as any;

    expect(result.analysis.capabilities).toMatchObject({
      registrationFormDetected: true,
      captchaDetected: true,
      unsupportedRequiredFieldDetected: false
    });
    expect(generic).toMatchObject({
      kind: "generic_exact_registration_token_captcha_v2",
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      requiredCheckboxSelectors: ["input[name='terms']"],
      submitSelector: "button[type='submit']",
      tokenCaptcha: {
        kind: "recaptcha_v2",
        siteKey: "iframeSiteKey123",
        siteKeySelector: "form#join-form iframe[src*='recaptcha'][src*='anchor'][src*='k=']"
      }
    });
    expect(JSON.stringify(result.analysis.browserAnalysis ?? {})).not.toContain("iframeSiteKey123");
  });

  it("requires an assigned email even when the detected email selector has a randomized name", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="wsfMLo5Agd" />
              <input type="password" name="password" />
              <button type="submit">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.fields.email?.selector).toBe("input[name='wsfMLo5Agd']");
    expect(candidateAnalysisRequiresEmail(result.analysis)).toBe(true);
  });

  it("does not reuse username fields as profile descriptions", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <h1>Create your profile</h1>
            <p>Add a profile description after registration.</p>
            <form action="/signup">
              <input type="email" name="randomEmailField" />
              <input type="password" name="password" />
              <input type="password" name="passconf" aria-label="Confirm password" />
              <input type="text" name="name" />
              <input type="text" name="username" />
              <button name="submit" type="submit">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.fields.description).toEqual(expect.objectContaining({ source: "fallback" }));
    expect(result.draftSchema.steps).not.toContainEqual(
      expect.objectContaining({ selector: "input[name='username']", value: expect.stringContaining("{{description}}") })
    );
  });

  it("discovers and fetches a registration page from a homepage link", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>Example Home</title></head>
            <body>
              <nav><a href="/signup">Create account</a></nav>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <head><title>Signup</title></head>
          <body>
            <form action="/join">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <textarea name="about"></textarea>
              <input type="url" name="homepage" />
              <button type="submit">Join</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.analysis.registrationMap.entryUrl).toBe("https://example.com/");
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/signup");
    expect(result.analysis.registrationMap.discoveredEntryLinks).toEqual([
      {
        url: "https://example.com/signup",
        label: "Create account",
        evidence: "link text=Create account"
      }
    ]);
    expect(result.draftSchema.steps[0]).toEqual({ action: "goto", url: "https://example.com/signup" });
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("follows signup when a stale registration page exposes only a login form", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://globalhealthtrials.example.com/community/members/42/register.php") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>Sign in</title></head>
            <body>
              <form action="/login/">
                <input name="username" autocomplete="username" />
                <input type="password" name="password" />
                <button id="overlay-login-button" type="submit">Log in</button>
              </form>
              <a href="/signup/">Register now.</a>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <head><title>Create account</title></head>
          <body>
            <form action="/login/">
              <input name="username" placeholder="Email" />
              <input type="password" name="password" />
              <input id="overlay-login-button" type="submit" value="Log in/Register" />
            </form>
            <form id="form-signup" action="/signup/?siteid=">
              <input type="email" name="email" />
              <input name="username" />
              <input type="password" name="password1" />
              <input type="password" name="password2" aria-label="Confirm password" />
              <button type="submit">Register</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://globalhealthtrials.example.com/community/members/42/register.php", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.analysis.fetchedUrl).toBe("https://globalhealthtrials.example.com/signup/");
    expect(result.analysis.registrationMap.entryUrl).toBe("https://globalhealthtrials.example.com/community/members/42/register.php");
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://globalhealthtrials.example.com/signup/");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']" }));
    expect(result.analysis.registrationMap.fields.username).toEqual(expect.objectContaining({ selector: "input[name='username']" }));
    expect(result.draftSchema.steps[0]).toEqual({ action: "goto", url: "https://globalhealthtrials.example.com/signup/" });
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("submits a forum agreement page before analyzing the registration form", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://example.com/ucp.php?mode=register" && init?.method === "POST") {
        return new Response(
          `<!doctype html>
          <html>
            <head><title>Register</title></head>
            <body>
              <form method="post" action="/ucp.php?mode=register">
                <label for="username">Username</label>
                <input id="username" name="username" />
                <label for="email">Email address</label>
                <input id="email" name="email" type="email" />
                <label for="password">Password</label>
                <input id="password" name="new_password" type="password" />
                <label for="password_confirm">Confirm password</label>
                <input id="password_confirm" name="password_confirm" type="password" />
                <button type="submit">Register</button>
              </form>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <head><title>Register - Agreement</title></head>
          <body>
            <form method="post" action="/ucp.php?mode=register" id="agreement">
              <p>By accessing this forum, you agree to be legally bound by these terms and rules.</p>
              <input type="hidden" name="creation_time" value="123" />
              <input type="hidden" name="form_token" value="token-123" />
              <input type="submit" name="agreed" value="I agree to these terms" />
              <input type="submit" name="not_agreed" value="I do not agree to these terms" />
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/ucp.php?mode=register", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [, postInit] = fetchImpl.mock.calls[1];
    expect(postInit?.method).toBe("POST");
    expect(String(postInit?.body)).toContain("form_token=token-123");
    expect(String(postInit?.body)).toContain("agreed=I+agree+to+these+terms");
    expect(String(postInit?.body)).not.toContain("not_agreed");
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/ucp.php?mode=register");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='new_password']", source: "detected" }));
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_registration_form");
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_email");
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_password");
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("waits for phpBB minimum registration time before submitting the agreement", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-16T12:00:00.000Z"));
    try {
      const creationTime = Math.floor(Date.now() / 1_000);
      const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          return new Response(
            `<!doctype html><html><body>
              <form id="register" method="post" action="/ucp.php?mode=register">
                <input name="username" />
                <input name="email" type="email" />
                <input name="new_password" type="password" />
                <input name="password_confirm" type="password" />
                <button type="submit">Register</button>
              </form>
            </body></html>`,
            { status: 200, headers: { "content-type": "text/html" } }
          );
        }

        return new Response(
          `<!doctype html><html><body>
            <form method="post" action="/ucp.php?mode=register" id="agreement">
              <p>By accessing this forum, you agree to these terms and rules.</p>
              <input type="hidden" name="creation_time" value="${creationTime}" />
              <input type="hidden" name="form_token" value="token-123" />
              <input type="submit" name="agreed" value="I agree to these terms" />
              <input type="submit" name="not_agreed" value="I do not agree to these terms" />
            </form>
          </body></html>`,
          { status: 200, headers: { "content-type": "text/html" } }
        );
      });

      const pending = analyzeSiteIntakeCandidate("https://example.com/ucp.php?mode=register", { fetchImpl });
      await vi.advanceTimersByTimeAsync(6_499);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(result.analysis.registrationMap.fields.email).toEqual(
        expect.objectContaining({ selector: "input[name='email']", source: "detected" })
      );
      expect(result.analysis.registrationMap.fields.password).toEqual(
        expect.objectContaining({ selector: "input[name='new_password']", source: "detected" })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not submit an agreement form in GET-only observation mode", async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, method: String(init?.method ?? "GET") });
      return new Response(
        `<!doctype html><html><body>
          <form method="post" action="/ucp.php?mode=register" id="agreement">
            <p>By accessing this forum, you agree to these terms and rules.</p>
            <input type="hidden" name="form_token" value="token" />
            <input type="submit" name="agreed" value="I agree to these terms" />
          </form>
        </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }) as unknown as typeof fetch;

    await analyzeSiteIntakeCandidate("https://example.com/ucp.php?mode=register", {
      fetchImpl,
      followAgreementForms: false
    });

    expect(requests).toEqual([{ url: "https://example.com/ucp.php?mode=register", method: "GET" }]);
  });

  it("detects page-level registration controls outside a form", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Create Account</title></head>
          <body>
            <main data-app="signup">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <input type="password" name="password_confirmation" />
              <button type="submit">Sign up</button>
            </main>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.capabilities.registrationFormDetected).toBe(true);
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_registration_form");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='password']", source: "detected" }));
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "fill", selector: "input[name='email']", value: "{{email}}" },
        { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" },
        { action: "fill", selector: "input[name='password_confirmation']", value: "{{sitePassword}}" },
        { action: "click", selector: "button[type='submit']" }
      ])
    );
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("blocks page-level registration controls on non-registration homepages", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Movie Reviews</title></head>
          <body>
            <main>
              <button>Sign up</button>
              <section hidden>
                <input type="email" name="email" />
                <input type="password" name="password" />
                <button type="submit">Create account</button>
              </section>
            </main>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(result.analysis.registrationMap.blockers).toContainEqual(
      expect.objectContaining({
        type: "missing_registration_form",
        message: expect.stringContaining("outside a form")
      })
    );
    expect(result.analysis.manualReviewRequired).toBe(true);
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("prioritizes explicit signup links over event and pricing links", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <a href="/pricing">Start free trial</a>
              <a href="/events/register">Register for webinar</a>
              <a href="/careers">Join our team</a>
              <a href="/account/signup">Sign up</a>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }
      if (url === "https://example.com/account/signup") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <form action="/users">
                <input type="email" name="email" />
                <input type="password" name="password" />
                <button type="submit">Create account</button>
              </form>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response("<!doctype html><html><body>No signup form here</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenNthCalledWith(2, "https://example.com/account/signup", expect.any(Object));
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/account/signup");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='password']", source: "detected" }));
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("prioritizes direct register links over marketing join pro links", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <a href="/s/join-example-pro-for-free">Join pro for free</a>
              <a href="/register">Register</a>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }
      if (url === "https://example.com/register") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <form action="/account">
                <input type="email" name="email" />
                <input type="password" name="password" />
                <button type="submit">Register</button>
              </form>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response("<!doctype html><html><body>Marketing page</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" }
      });
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenNthCalledWith(2, "https://example.com/register", expect.any(Object));
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/register");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='password']", source: "detected" }));
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("builds a smoke-ready draft for direct submit forms without account passwords", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Submit your AI tool</title></head>
          <body>
            <form action="/submit-tool">
              <input type="email" name="contact_email" />
              <textarea name="tool_description"></textarea>
              <input type="url" name="website_url" />
              <button type="submit">Submit tool</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/submit-tool", { fetchImpl });

    expect(result.analysis.confidence).toBe("high");
    expect(result.analysis.registrationMap.mode).toBe("direct_submission");
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_password");
    expect(result.analysis.registrationMap.fields.password).toBeUndefined();
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(true);
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "goto", url: "https://example.com/submit-tool" },
        { action: "fill", selector: "input[name='contact_email']", value: "{{email}}" },
        { action: "fill", selector: "textarea[name='tool_description']", value: "{{description}}" },
        { action: "fill", selector: "input[name='website_url']", value: "{{plainUrl}}" },
        { action: "click", selector: "button[type='submit']" },
        { action: "assertPageContains", value: "{{plainUrl}}" }
      ])
    );
    expect(JSON.stringify(result.draftSchema.steps)).not.toContain("sitePassword");
    expect(JSON.stringify(result.draftSchema.steps)).not.toContain("discoverAndFillProfilePlacement");
    expect(JSON.stringify(result.draftSchema.steps)).not.toContain("registrationCheckpoint");
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("builds a no-LegacyTemplate direct submit draft when the form only asks for description and URL", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Submit resource</title></head>
          <body>
            <form action="/submit-resource">
              <textarea name="resource_description"></textarea>
              <input type="url" name="resource_url" />
              <button type="submit">Submit resource</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/submit-resource", { fetchImpl });

    expect(result.analysis.confidence).toBe("high");
    expect(result.analysis.registrationMap.mode).toBe("direct_submission");
    expect(result.analysis.registrationMap.fields.email).toBeUndefined();
    expect(result.analysis.registrationMap.fields.password).toBeUndefined();
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toEqual(
      expect.arrayContaining(["missing_email", "missing_password"])
    );
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(true);
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "goto", url: "https://example.com/submit-resource" },
        { action: "fill", selector: "textarea[name='resource_description']", value: "{{description}}" },
        { action: "fill", selector: "input[name='resource_url']", value: "{{plainUrl}}" },
        { action: "click", selector: "button[type='submit']" },
        { action: "assertPageContains", value: "{{plainUrl}}" }
      ])
    );
    expect(result.draftSchema.steps.map((step) => step.action)).not.toContain("manualReview");
    expect(JSON.stringify(result.draftSchema.steps)).not.toContain("sitePassword");
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("does not classify an imageURL asset field as a direct-submission target URL", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Submit your AI tool</title></head>
          <body>
            <form action="/submit-tool">
              <input type="text" name="toolName" />
              <textarea name="description"></textarea>
              <input type="url" name="imageURL" />
              <button type="submit">Continue</button>
            </form>
          </body>
        </html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/submit-tool", { fetchImpl });

    expect(result.analysis.registrationMap.mode).not.toBe("direct_submission");
    expect(result.analysis.capabilities.linkFieldDetected).toBe(false);
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
  });

  it("requires direct-submission placement fields to coexist in one form", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Submit resource</title></head>
          <body>
            <form action="/submit-resource">
              <textarea name="resource_description"></textarea>
              <button type="submit">Continue</button>
            </form>
            <form action="/upload-image">
              <input type="url" name="resource_url" />
              <button type="submit">Upload</button>
            </form>
          </body>
        </html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/submit-resource", { fetchImpl });

    expect(result.analysis.registrationMap.mode).not.toBe("direct_submission");
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
  });

  it("detects label-only direct submit fields and fills submission title fields", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Submit your AI tool</title></head>
          <body>
            <form action="/submit-tool">
              <label>Tool Name *</label>
              <input type="text" required placeholder="e.g., ChatGPT" />
              <label>Contact Email *</label>
              <input type="email" required placeholder="you@example.com" />
              <label>Short Description *</label>
              <input type="text" required placeholder="Brief description in one sentence" />
              <label>Website URL *</label>
              <input type="text" required placeholder="https://example.com" />
              <button type="submit">Submit Tool</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/submit-tool", { fetchImpl });

    expect(result.analysis.registrationMap.mode).toBe("direct_submission");
    expect(result.analysis.registrationMap.fields.username).toEqual(expect.objectContaining({ selector: "input[placeholder='e.g., ChatGPT']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.description).toEqual(
      expect.objectContaining({ selector: "input[placeholder='Brief description in one sentence']", source: "detected" })
    );
    expect(result.analysis.registrationMap.fields.link).toEqual(expect.objectContaining({ selector: "input[placeholder='https://example.com']", source: "detected" }));
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(true);
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "fillIfVisible", selector: "input[placeholder='e.g., ChatGPT']", value: "{{anchor}}", timeoutMs: 2000 },
        { action: "fill", selector: "input[placeholder='Brief description in one sentence']", value: "{{description}}" },
        { action: "fill", selector: "input[placeholder='https://example.com']", value: "{{plainUrl}}" }
      ])
    );
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("blocks direct submit forms with required unsupported controls", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Submit your AI tool</title></head>
          <body>
            <form action="/submit-tool">
              <label>Contact Email *</label>
              <input type="email" required placeholder="you@example.com" />
              <label>Short Description *</label>
              <textarea required placeholder="Brief description"></textarea>
              <label>Website URL *</label>
              <input type="text" required placeholder="https://example.com" />
              <label>Tool Image *</label>
              <input type="file" required />
              <label>Category *</label>
              <select required><option value="">Select a category</option></select>
              <button type="submit">Submit Tool</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/submit-tool", { fetchImpl });

    expect(result.analysis.capabilities.unsupportedRequiredFieldDetected).toBe(true);
    expect(result.analysis.manualReviewRequired).toBe(true);
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("blocks Russian secret-word registration challenges before a smoke test", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Регистрация</title></head>
          <body>
            <form action="/registration/">
              <label for="email">Email</label>
              <input id="email" type="email" name="REGISTER[EMAIL]" />
              <label for="password">Пароль</label>
              <input id="password" type="password" name="REGISTER[PASSWORD]" />
              <label for="checkword">Введите секретное кодовое слово</label>
              <input id="checkword" type="text" name="REGISTER[CHECKWORD]" />
              <button type="submit">Зарегистрироваться</button>
            </form>
          </body>
        </html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://media-fixture-a.example/registration/", { fetchImpl });

    expect(result.analysis.capabilities.unsupportedRequiredFieldDetected).toBe(true);
    expect(result.analysis.manualReviewRequired).toBe(true);
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("does not treat URL controls named email as email fields or require contact email for direct submission", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Submit Tool</title></head>
          <body>
            <form action="/submit-tool">
              <input type="text" name="form_fields[name]" id="form-field-name" placeholder="Tool Name" />
              <input type="url" name="form_fields[email]" id="form-field-email" placeholder="https://....." />
              <input type="text" name="form_fields[message]" id="form-field-message" placeholder="Please provide a short description" />
              <textarea name="form_fields[field_7475774]" placeholder="Please describe your product in 2-3 sentences."></textarea>
              <button type="submit">Send</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/submit-tool", { fetchImpl });

    expect(result.analysis.registrationMap.mode).toBe("direct_submission");
    expect(result.analysis.registrationMap.fields.link).toEqual(expect.objectContaining({ selector: "input[name='form_fields[email]']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.email).toBeUndefined();
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_email");
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(true);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("blocks registration maps with duplicated required field selectors", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Create account</title></head>
          <body>
            <form action="/register">
              <input type="text" name="email_password" placeholder="Email password" />
              <button type="submit">Create account</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.registrationMap.fields.email?.selector).toBe("input[name='email_password']");
    expect(result.analysis.registrationMap.fields.password?.selector).toBe("input[name='email_password']");
    expect(result.analysis.registrationMap.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "missing_email" }), expect.objectContaining({ type: "missing_password" })])
    );
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("prefers a linked complete signup form over a partial homepage form", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <form action="/subscribe">
                <input type="email" name="newsletter_email" />
                <button type="submit">Subscribe</button>
              </form>
              <a href="/signup">Create account</a>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/accounts">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <button type="submit">Create account</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/signup");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='password']", source: "detected" }));
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "goto", url: "https://example.com/signup" },
        { action: "fill", selector: "input[name='email']", value: "{{email}}" },
        { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" }
      ])
    );
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("does not use hidden token inputs as submit controls", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <input type="hidden" name="signupToken" value="abc" />
              <button type="submit">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.submit?.selector).toBe("button[type='submit']");
    expect(result.draftSchema.steps).toContainEqual({ action: "click", selector: "button[type='submit']" });
    expect(result.draftSchema.steps).not.toContainEqual({ action: "click", selector: "input[name='signupToken']" });
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("does not treat password recovery submit controls as registration password fields", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="email" />
              <input type="submit" name="submit_forgot_password" value="Email me a link to change my password." />
              <button type="submit">Create account</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ source: "fallback" }));
    expect(result.analysis.registrationMap.fields.password?.selector).toContain("input[type='password']");
    expect(result.analysis.registrationMap.fields.password?.selector).not.toContain("input[name*='password' i]");
    expect(result.analysis.registrationMap.submit?.selector).toBe("button[type='submit']");
    expect(result.analysis.registrationMap.blockers).toContainEqual(expect.objectContaining({ type: "missing_password" }));
    expect(JSON.stringify(result.analysis.registrationMap.fields.password)).not.toContain("submit_forgot_password");
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("checks required terms checkboxes before registration submit", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <label for="terms">I agree to the Terms and Privacy Policy</label>
              <input id="terms" type="checkbox" name="terms" required />
              <button type="submit" disabled>Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.requiredCheckboxes).toEqual([
      {
        selector: "input[name='terms']",
        evidence: expect.any(Array)
      }
    ]);
    expect(result.analysis.stages.find((stage) => stage.stage === "registration")?.selectors).toContain("input[name='terms']");
    expect(result.analysis.registrationMap.instructions).toContainEqual(
      expect.objectContaining({ action: "check", target: "input[name='terms']", note: "required registration checkbox detected" })
    );
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "check", selector: "input[name='terms']", checked: true },
        { action: "click", selector: "button[type='submit'], input[type='submit'], button" }
      ])
    );
    expect(result.draftSchema.steps.findIndex((step) => step.action === "check")).toBeLessThan(result.draftSchema.steps.findIndex((step) => step.action === "click"));
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("fills password confirmation before registration submit", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/register">
              <input id="username" name="username" type="text" placeholder="Username" />
              <input id="email" name="email" type="email" placeholder="E-mail address" />
              <input id="password" name="password" type="password" placeholder="Password" />
              <input id="confirm_password" name="confirm_password" type="password" placeholder="Confirm Password" />
              <label for="accept_terms">I agree to the Terms of Use and Privacy Policy</label>
              <input id="accept_terms" name="accept_terms" type="checkbox" />
              <button id="sign_submit" type="submit" class="disable_btn">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.registrationMap.fields.password).toEqual(
      expect.objectContaining({ selector: "input[name='password']", kind: "password", source: "detected" })
    );
    expect(result.analysis.registrationMap.fields.passwordConfirmation).toEqual(
      expect.objectContaining({ selector: "input[name='confirm_password']", kind: "password_confirmation", source: "detected" })
    );
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" },
        { action: "fill", selector: "input[name='confirm_password']", value: "{{sitePassword}}" },
        { action: "check", selector: "input[name='accept_terms']", checked: true },
        { action: "click", selector: "#sign_submit" }
      ])
    );

    const passwordIndex = result.draftSchema.steps.findIndex((step) => step.action === "fill" && step.selector === "input[name='password']");
    const confirmationIndex = result.draftSchema.steps.findIndex((step) => step.action === "fill" && step.selector === "input[name='confirm_password']");
    const checkIndex = result.draftSchema.steps.findIndex((step) => step.action === "check");
    const submitIndex = result.draftSchema.steps.findIndex((step) => step.action === "click");
    expect(passwordIndex).toBeLessThan(confirmationIndex);
    expect(confirmationIndex).toBeLessThan(checkIndex);
    expect(checkIndex).toBeLessThan(submitIndex);
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("does not classify confirm email controls as password confirmation", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form id="register_form" action="/user/register">
              <label>Email</label>
              <input name="reg_user[username]" type="email" />
              <label>Confirm Email</label>
              <input name="reg_user[email_confirm]" type="text" />
              <label>Password</label>
              <input name="reg_user[password]" type="password" />
              <button id="register" type="submit">Create Account</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/user/register", { fetchImpl });

    expect(result.analysis.registrationMap.fields.passwordConfirmation).toBeUndefined();
    expect(JSON.stringify(result.draftSchema.steps)).not.toContain("reg_user[email_confirm]");
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("does not misclassify numbered password ids as confirmation fields", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form method="post" id="registerform" action="/member.php?mod=register">
              <label for="username215">Username</label>
              <input type="text" id="username215" name="" required />
              <label for="password21">Password</label>
              <input type="password" id="password21" name="" required />
              <label for="password211">Password again</label>
              <input type="password" id="password211" name="" required />
              <label for="email21">Email</label>
              <input type="text" id="email21" name="" required />
              <input type="checkbox" id="agreebbrule" name="agreebbrule" checked="checked" />
              <button id="registerformsubmit" type="submit" name="regsubmit" value="true">Submit</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/member.php?mod=register", { fetchImpl });

    expect(result.analysis.registrationMap.fields.password).toEqual(
      expect.objectContaining({ selector: "#password21", kind: "password", source: "detected" })
    );
    expect(result.analysis.registrationMap.fields.passwordConfirmation).toEqual(
      expect.objectContaining({ selector: "#password211", kind: "password_confirmation", source: "detected" })
    );
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_password");
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "fill", selector: "#password21", value: "{{sitePassword}}" },
        { action: "fill", selector: "#password211", value: "{{sitePassword}}" }
      ])
    );
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("does not treat Discuz security challenge fields as password confirmation", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form method="post" id="registerform" name="register" action="/member.php?mod=register">
              <label for="usr">用户名: *</label>
              <input type="text" id="usr" name="abcUser" />
              <label for="pwd">密码: *</label>
              <input type="password" id="pwd" name="abcPass" />
              <label for="mail">Email: *</label>
              <input type="text" id="mail" name="abcMail" />
              <label for="sec">验证码: *</label>
              <input type="text" id="sec" name="seccodeverify" />
              <button type="submit" name="regsubmit">Submit</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/member.php?mod=register", { fetchImpl });

    expect(result.analysis.registrationMap.fields.passwordConfirmation).toBeUndefined();
    expect(result.analysis.capabilities).toEqual(
      expect.objectContaining({
        captchaDetected: true,
        unsupportedRequiredFieldDetected: true
      })
    );
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).toContain("captcha");
    expect(isSiteCandidateSmokeReady(result.analysis)).toBe(false);
    expect(result.draftSchema.steps).not.toEqual(
      expect.arrayContaining([{ action: "fill", selector: "input[name='seccodeverify']", value: "{{sitePassword}}" }])
    );
  });

  it("does not check optional newsletter boxes during registration", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <label for="newsletter">Subscribe to product updates and offers</label>
              <input id="newsletter" type="checkbox" name="newsletter" />
              <button type="submit">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.requiredCheckboxes).toEqual([]);
    expect(result.draftSchema.steps).not.toContainEqual({ action: "check", selector: "input[name='newsletter']", checked: true });
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("ignores support and contact links when choosing a profile URL", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <button type="submit">Sign up</button>
            </form>
            <a href="/support/contact/memberships">Membership support</a>
            <a href="/settings/profile">Profile settings</a>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.postRegistration.profile.url).toBe("https://example.com/settings/profile");
    expect(result.draftSchema.steps).toContainEqual({ action: "goto", url: "https://example.com/settings/profile" });
  });

  it("ignores password recovery links when choosing a profile URL", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <button type="submit">Sign up</button>
            </form>
            <a href="/user/auth/forgot">Forgot password</a>
            <a href="/settings/profile">Profile settings</a>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.postRegistration.profile.url).toBe("https://example.com/settings/profile");
    expect(result.draftSchema.steps).not.toContainEqual({ action: "goto", url: "https://example.com/user/auth/forgot" });
  });

  it("does not navigate to a password recovery page for runtime profile discovery", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <button type="submit">Sign up</button>
            </form>
            <a href="/user/auth/forgot">Forgot password</a>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.postRegistration.profile.url).toBeUndefined();
    expect(result.draftSchema.steps).not.toContainEqual({ action: "goto", url: "https://example.com/user/auth/forgot" });
    expect(result.draftSchema.steps).toContainEqual(
      expect.objectContaining({ action: "discoverAndFillProfilePlacement" })
    );
  });

  it("does not treat a legacy external-auth gateway as a profile URL", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/register.php">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <button type="submit">Sign up</button>
            </form>
            <a href="/logmein?account_type=WPCC">WordPress.com account settings</a>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.postRegistration.profile.url).toBeUndefined();
    expect(result.draftSchema.steps).not.toContainEqual({ action: "goto", url: "https://example.com/logmein?account_type=WPCC" });
    expect(result.draftSchema.steps).toContainEqual(
      expect.objectContaining({ action: "discoverAndFillProfilePlacement" })
    );
  });

  it("ignores non-registration forms before following a registration link", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <form action="/search">
                <input name="q" />
                <button type="submit">Search</button>
              </form>
              <a href="/signup">Join now</a>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <body>
              <form action="/register">
                <input type="email" name="email" />
                <input type="password" name="password" />
                <textarea name="bio"></textarea>
                <button type="submit">Create account</button>
              </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/signup");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='password']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.description).toEqual(expect.objectContaining({ selector: "textarea[name='bio']", source: "detected" }));
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).not.toContain("missing_registration_form");
    expect(result.draftSchema.steps[0]).toEqual({ action: "goto", url: "https://example.com/signup" });
    expect(result.analysis.registrationMap.postRegistration.placement.strategy).toBe("runtime_discovery");
    expect(result.draftSchema.steps).toContainEqual({
      action: "fillIfVisible",
      selector: "textarea[name='bio']",
      value: "{{description}}\n\n{{plainUrl}}",
      timeoutMs: 2000
    });
    expect(result.draftSchema.steps).toContainEqual({
      action: "registrationCheckpoint",
      registrationUrl: "https://example.com/signup",
      timeoutMs: 45000,
      allowLoginAfterRegistration: true
    });
    expect(result.draftSchema.steps).toContainEqual({
      action: "discoverAndFillProfilePlacement",
      descriptionValue: "{{description}}",
      linkValue: "{{plainUrl}}",
      timeoutMs: 30000
    });
    expect(result.draftSchema.steps).toContainEqual({ action: "assertPageContains", value: "{{plainUrl}}" });
    expect(result.draftSchema.steps.findIndex((step) => step.action === "registrationCheckpoint")).toBeLessThan(
      result.draftSchema.steps.findIndex((step) => step.action === "discoverAndFillProfilePlacement")
    );
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("ignores homepage login forms before following a registration link", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <form id="login" action="/login">
                <input type="email" name="login_email" />
                <input type="password" name="login_password" />
                <button type="submit">Log in</button>
              </form>
              <a href="/signup">Start free account</a>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/register">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <button type="submit">Create account</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/signup");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='password']", source: "detected" }));
    expect(result.draftSchema.steps).not.toContainEqual({ action: "fill", selector: "input[name='login_email']", value: "{{email}}" });
    expect(result.draftSchema.steps[0]).toEqual({ action: "goto", url: "https://example.com/signup" });
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("ignores sign-in forms that contain a nested sign-up link", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <form action="/accounts/sign_in">
                <input type="email" name="user[email]" />
                <input type="password" name="user[password]" />
                <button type="submit">Sign in</button>
                <a href="/accounts/sign_up">Sign up</a>
              </form>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/accounts">
              <input type="email" name="account[email]" />
              <input type="password" name="account[password]" />
              <input name="account[name]" />
              <button type="submit">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/accounts/sign_up");
    expect(result.draftSchema.steps[0]).toEqual({ action: "goto", url: "https://example.com/accounts/sign_up" });
    expect(result.draftSchema.steps).not.toContainEqual({ action: "fill", selector: "input[name='user[email]']", value: "{{email}}" });
    expect(JSON.stringify(result.draftSchema)).not.toContain("sign_in");
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("ignores newsletter email forms before following a registration link", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://example.com/") {
        return new Response(
          `<!doctype html>
          <html>
            <body>
              <form action="/newsletter">
                <input type="email" name="email" />
                <button type="submit">Subscribe</button>
              </form>
              <a href="/signup">Sign up</a>
            </body>
          </html>`,
          {
            status: 200,
            headers: { "content-type": "text/html" }
          }
        );
      }

      return new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/users">
              <input type="email" name="email" />
              <input type="password" name="password" />
              <button type="submit">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      );
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/", { fetchImpl });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result.analysis.registrationMap.registrationUrl).toBe("https://example.com/signup");
    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[name='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[name='password']", source: "detected" }));
    expect(result.draftSchema.steps[0]).toEqual({ action: "goto", url: "https://example.com/signup" });
  });

  it("does not generate selectors from volatile React aria ids", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <body>
            <form action="/signup">
              <input id="react-aria1121491677-7831" type="email" />
              <input id="react-aria1121491677-7832" type="password" />
              <button type="submit">Sign up</button>
            </form>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/signup", { fetchImpl });

    expect(result.analysis.registrationMap.fields.email).toEqual(expect.objectContaining({ selector: "input[type='email']", source: "detected" }));
    expect(result.analysis.registrationMap.fields.password).toEqual(expect.objectContaining({ selector: "input[type='password']", source: "detected" }));
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "fill", selector: "input[type='email']", value: "{{email}}" },
        { action: "fill", selector: "input[type='password']", value: "{{sitePassword}}" }
      ])
    );
    expect(JSON.stringify(result.draftSchema)).not.toContain("react-aria1121491677");
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("detects production-blocking page signals in fetched HTML", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head>
            <title>Just a moment...</title>
            <meta name="robots" content="noindex,nofollow" />
          </head>
          <body>
            <p>Checking your browser before accessing the site.</p>
            <p>Performing security verification. Verify you are human.</p>
            <iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0"></iframe>
            <p>New public posts are disabled.</p>
          </body>
        </html>`,
        {
          status: 503,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.capabilities.botChallengeDetected).toBe(true);
    expect(result.analysis.capabilities.indexingBlockedDetected).toBe(true);
    expect(result.analysis.capabilities.publicPostingUnavailableDetected).toBe(true);
    expect(result.analysis.manualReviewRequired).toBe(true);
    expect(JSON.stringify(result.draftSchema.steps)).toContain("challenges.cloudflare.com");
  });

  it("does not treat passive Cloudflare browser telemetry on a usable form as a bot wall", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html><html><head><title>Create account</title></head><body>
          <form id="register"><input type="email" name="email"><input type="password" name="password"><button type="submit">Register</button></form>
          <script>var a=document.createElement('script');a.src='/cdn-cgi/challenge-platform/scripts/jsd/main.js';</script>
        </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.capabilities.botChallengeDetected).toBe(false);
    expect(result.analysis.capabilities.registrationFormDetected).toBe(true);
  });

  it("detects an Anubis soft-200 denial page as a bot wall", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html><html><head>
          <title>Oh noes!</title>
          <meta name="robots" content="noindex,nofollow">
          <script id="anubis_version" type="application/json">"1.19.1"</script>
          <script id="anubis_base_prefix" type="application/json">""</script>
          <link rel="stylesheet" href="/.within.website/x/xess/xess.min.css?cachebuster=1.19.1">
        </head><body><h1>Access Denied</h1>
          <img src="/.within.website/x/cmd/anubis/static/img/reject.webp?cacheBuster=1.19.1">
          <button>Try again</button>
        </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.httpStatus).toBe(200);
    expect(result.analysis.capabilities.botChallengeDetected).toBe(true);
    expect(result.analysis.capabilities.registrationFormDetected).toBe(false);
    expect(result.analysis.manualReviewRequired).toBe(true);
  });

  it("does not block a real registration form that only documents an Anubis marker", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html><html><head><title>Create account</title></head><body>
          <p>Administrator note: anubis_version is part of our infrastructure documentation.</p>
          <form id="register"><input type="email" name="email"><input type="password" name="password"><button type="submit">Register</button></form>
        </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.capabilities.botChallengeDetected).toBe(false);
    expect(result.analysis.capabilities.registrationFormDetected).toBe(true);
  });

  it("treats a normal Turnstile widget as CAPTCHA without declaring a bot wall", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html><html><head><title>Create account</title></head><body>
          <form id="register">
            <input type="email" name="email"><input type="password" name="password">
            <div class="cf-turnstile" data-sitekey="0x4AAAA-test"></div>
            <input type="hidden" name="cf-turnstile-response">
            <button type="submit">Register</button>
          </form>
          <script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>
        </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.capabilities.captchaDetected).toBe(true);
    expect(result.analysis.capabilities.botChallengeDetected).toBe(false);
    expect(result.analysis.capabilities.registrationFormDetected).toBe(true);
  });

  it("detects temporarily disabled user registration as unavailable public posting", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
        <html>
          <head><title>Log in | Register</title></head>
          <body>
            <section>
              <h1>Log in</h1>
              <b>New User registration is temporarily disabled.</b>
              <form>
                <input type="email" name="email" />
                <input type="password" name="password" />
              </form>
            </section>
          </body>
        </html>`,
        {
          status: 200,
          headers: { "content-type": "text/html" }
        }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.capabilities.publicPostingUnavailableDetected).toBe(true);
    expect(result.analysis.manualReviewRequired).toBe(true);
  });

  it("detects third-party OAuth-only enrollment as an auth wall", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        `<!doctype html>
          <html><head><title>Investor Registration</title></head><body>
            <h1>Verify Your LinkedIn Account</h1>
            <p>Please login via LinkedIn to continue.</p>
            <a href="/auth/social/linkedin">Sign in with LinkedIn</a>
            <form><input name="email" /><input name="new_password" type="password" /></form>
          </body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );

    const result = await analyzeSiteIntakeCandidate("https://example.com/investor/setup/account", { fetchImpl });

    expect(result.analysis.capabilities.authWallDetected).toBe(true);
    expect(result.analysis.manualReviewRequired).toBe(true);
  });

  it("falls back to manual review when candidate HTML cannot be fetched", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network unavailable");
    });

    const result = await analyzeSiteIntakeCandidate("https://example.com/register", { fetchImpl });

    expect(result.analysis.source).toBe("url_fallback");
    expect(result.analysis.confidence).toBe("medium");
    expect(result.analysis.manualReviewRequired).toBe(true);
    expect(result.analysis.registrationMap.blockers.map((blocker) => blocker.type)).toEqual(
      expect.arrayContaining(["missing_registration_form", "missing_email", "missing_password"])
    );
    expect(result.draftSchema.steps).toEqual(
      expect.arrayContaining([
        { action: "goto", url: "https://example.com/register" },
        { action: "fill", selector: "input[type='email'], input[name*='email' i]", value: "{{email}}" }
      ])
    );
    expect(validateScenarioSchema(result.draftSchema)).toEqual([]);
  });

  it("keeps the strict WordPress contract when one exact hCaptcha widget is present", async () => {
    const html = `<!doctype html><form id="registerform" name="registerform" method="post" action="https://blog.example/wp-login.php?action=register">
      <input id="user_login" name="user_login" type="text"><input id="user_email" name="user_email" type="email">
      <div class="h-captcha" data-sitekey="10000000-ffff-ffff-ffff-000000000001"></div>
      <textarea name="h-captcha-response" style="display:none"></textarea>
      <input id="wp-submit" name="wp-submit" type="submit">
    </form>`;
    const analyze = (value: string) => analyzeSiteIntakeCandidate("https://blog.example/wp-login.php?action=register", {
      fetchImpl: vi.fn(async () => new Response(value, { status: 200, headers: { "content-type": "text/html" } }))
    });

    expect((await analyze(html)).analysis.registrationMap.extendedRegistration).toMatchObject({
      kind: "wordpress_standard_password_reset_v1"
    });
    expect((await analyze(html.replace("data-sitekey=\"10000000-ffff-ffff-ffff-000000000001\"", "data-sitekey=\"10000000-ffff-ffff-ffff-000000000001\"></div><div class=\"h-captcha\" data-sitekey=\"10000000-ffff-ffff-ffff-000000000002\""))).analysis.registrationMap.extendedRegistration).toBeUndefined();
    expect((await analyze(html.replace("h-captcha", "g-recaptcha"))).analysis.registrationMap.extendedRegistration).toBeUndefined();
  });
});
