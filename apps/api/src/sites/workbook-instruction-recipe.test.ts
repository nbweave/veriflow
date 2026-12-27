import { describe, expect, it } from "vitest";
import type { LinkbuildingCandidate } from "./linkbuilding-workbook";
import { compileWorkbookInstructionRecipe, isInstructionEvidenceCandidate } from "./workbook-instruction-recipe";

describe("workbook instruction recipe compiler", () => {
  it("turns explicit registration and profile-edit instructions into a deterministic route recipe", () => {
    const result = compileWorkbookInstructionRecipe(
      candidate({
        domain: "comments-fixture-a.example",
        exampleUrls: ["https://comments-fixture-a.example/by/sample-brand/about/"],
        instructionTexts: [
          "Регистрацию следует провести здесь: https://comments-fixture-a.example/profile/signup/. После регистрации необходимо подтвердить электронную почту. Затем перейдите и отредактируйте профиль здесь: https://comments-fixture-a.example/home/settings/profile/. Ссылку разместить в поле Веб-сайт, текст в Биография. Скриншот https://prnt.sc/demo"
        ]
      })
    );

    expect(result.evidence).toMatchObject({
      actionable: true,
      placementType: "profile",
      emailConfirmationLikely: true,
      exactRouteReady: true,
      blockers: []
    });
    expect(result.evidence.registrationUrls).toEqual(["https://comments-fixture-a.example/profile/signup/"]);
    expect(result.evidence.editUrls).toEqual(["https://comments-fixture-a.example/home/settings/profile/"]);
    expect(result.evidence.fieldKinds).toEqual(expect.arrayContaining(["bio", "website"]));
    expect(result.evidence.confidence).toBeGreaterThanOrEqual(0.8);
    expect(result.recipe).toMatchObject({
      fingerprint: "workbook_instruction:profile",
      source: "manual",
      requiresEmail: true,
      publicUrlExamples: ["https://comments-fixture-a.example/by/sample-brand/about/"]
    });
    expect(result.recipe?.fieldSelectors?.website).toContain("input[name*='website' i]");
    expect(JSON.stringify(result.recipe)).not.toContain("prnt.sc");
  });

  it("compiles content routes and no-registration instructions without inventing an account flow", () => {
    const result = compileWorkbookInstructionRecipe(
      candidate({
        domain: "notes.example",
        linkTypes: ["статейная"],
        exampleUrls: ["https://notes.example/posts/demo-article"],
        requiresEmail: false,
        instructionTexts: [
          "Регистрация не требуется. Перейдите на https://notes.example/create-post и создайте статью. Заполните заголовок и поле Content, затем Publish."
        ]
      })
    );

    expect(result.evidence).toMatchObject({
      actionable: true,
      placementType: "content",
      noRegistration: true,
      exactRouteReady: true,
      blockers: []
    });
    expect(result.evidence.contentSubmitUrls).toEqual(["https://notes.example/create-post"]);
    expect(result.recipe).toMatchObject({ requiresEmail: false, fingerprint: "workbook_instruction:content" });
    expect(result.recipe?.submitUrls).toContain("https://notes.example/create-post");
    expect(isInstructionEvidenceCandidate(candidate({
      domain: "notes.example",
      linkTypes: ["статейная"],
      exampleUrls: ["https://notes.example/posts/demo-article"],
      requiresEmail: false,
      instructionTexts: ["Регистрация не требуется. Публикуем статью через https://notes.example/create-post в поле Content."]
    }))).toBe(true);
  });

  it("keeps paid-only and non-public instructions out of automatic recipe batches", () => {
    const result = compileWorkbookInstructionRecipe(
      candidate({
        domain: "paid.example",
        linkTypes: ["статейная"],
        exampleUrls: ["https://paid.example/posts/demo"],
        instructionTexts: ["Публикация возможна только на платном тарифе. Бесплатно ссылка не отображается и не будет кликабельной."]
      })
    );

    expect(result.evidence.blockers).toEqual(expect.arrayContaining(["paid_only", "public_link_unavailable"]));
    expect(result.recipe).toBeNull();
  });

  it("uses a structured placement route without treating it as public proof", () => {
    const result = compileWorkbookInstructionRecipe(
      candidate({
        domain: "routes.example",
        registrationUrls: ["https://routes.example/register"],
        placementUrls: ["https://routes.example/profile/edit"],
        exampleUrls: ["https://routes.example/users/demo"],
        instructionTexts: ["Регистрируемся и заполняем профиль Website."]
      })
    );

    expect(result.evidence.registrationUrls).toEqual(["https://routes.example/register"]);
    expect(result.evidence.editUrls).toEqual(["https://routes.example/profile/edit"]);
    expect(result.evidence.publicUrlExamples).toEqual(["https://routes.example/users/demo"]);
    expect(result.evidence.exactRouteReady).toBe(true);
  });

  it("normalizes supported workbook CAPTCHA names into the recipe", () => {
    const result = compileWorkbookInstructionRecipe(candidate({ captchaTypes: ["reCAPTCHA v2", "reCAPTCHA v3", "hCaptcha", "Cloudflare Turnstile", "image captcha"] }));
    expect(result.recipe?.captchaKinds).toEqual(["recaptcha_v2", "recaptcha_v3", "hcaptcha", "turnstile", "image_to_text"]);
  });

  it("blocks an unsupported workbook CAPTCHA type instead of dropping it", () => {
    const result = compileWorkbookInstructionRecipe(candidate({ captchaTypes: ["GeeTest v4"] }));
    expect(result.evidence.blockers).toContain("unsupported_captcha_type");
    expect(result.recipe).toBeNull();
  });

  it("fails closed when structured routes point outside the candidate site", () => {
    const result = compileWorkbookInstructionRecipe(
      candidate({
        domain: "victim.example",
        registrationUrls: ["https://attacker.example/register"],
        placementUrls: ["https://victim.example/profile/edit"],
        exampleUrls: ["https://victim.example/users/demo"],
        instructionTexts: ["Регистрируемся и заполняем профиль Website."]
      })
    );

    expect(result.evidence.registrationUrls).toEqual([]);
    expect(result.evidence.blockers).toContain("cross_site_workflow_url");
    expect(result.evidence.exactRouteReady).toBe(false);
    expect(result.recipe).toBeNull();
  });

  it("uses SEO columns as ranking evidence without treating them as browser selectors", () => {
    const weak = compileWorkbookInstructionRecipe(candidate({ instructionTexts: ["Регистрируемся и заполняем профиль Website."], maxTraffic: 10 }));
    const strong = compileWorkbookInstructionRecipe(
      candidate({ instructionTexts: ["Регистрируемся и заполняем профиль Website."], maxTraffic: 1_000_000, maxReferringDomains: 50_000 })
    );

    expect(strong.evidence.score).toBeGreaterThan(weak.evidence.score);
    expect(JSON.stringify(strong.recipe)).not.toContain("50000");
  });

  const platformContracts = [
    {
      family: "phpbb",
      example: "https://community.example/forum/memberlist.php?mode=viewprofile&u=42",
      registration: "https://community.example/forum/ucp.php?mode=register",
      edit: "https://community.example/forum/ucp.php?i=ucp_profile&mode=profile_info"
    },
    {
      family: "phpbb2",
      example: "https://community.example/forum/profile.php?mode=viewprofile&u=42",
      registration: "https://community.example/forum/profile.php?mode=register",
      edit: "https://community.example/forum/profile.php?mode=editprofile"
    },
    {
      family: "discuz",
      example: "https://community.example/bbs/home.php?mod=space&uid=42",
      registration: "https://community.example/bbs/member.php?mod=register",
      edit: "https://community.example/bbs/home.php?mod=spacecp&ac=profile&op=base"
    },
    {
      family: "vbulletin",
      example: "https://community.example/forums/member.php?u=42",
      registration: "https://community.example/forums/register.php",
      edit: "https://community.example/forums/profile.php?do=editprofile"
    },
    {
      family: "mybb",
      example: "https://community.example/board/member.php?action=profile&uid=42",
      registration: "https://community.example/board/member.php?action=register",
      edit: "https://community.example/board/usercp.php?action=profile"
    },
    {
      family: "smf",
      example: "https://community.example/forum/index.php?action=profile;u=42",
      registration: "https://community.example/forum/index.php?action=register",
      edit: "https://community.example/forum/index.php?action=profile;area=forumprofile"
    },
    {
      family: "xenforo",
      example: "https://community.example/community/members/example-user.42/",
      registration: "https://community.example/community/register/",
      edit: "https://community.example/community/account/account-details"
    },
    {
      family: "discourse",
      example: "https://community.example/discuss/u/example-user/summary",
      registration: "https://community.example/discuss/signup",
      edit: "https://community.example/discuss/my/preferences/profile"
    }
  ];

  it.each(platformContracts)("compiles an exact workbook $family contract even when the note is only ok", ({ family, example, registration, edit }) => {
    const input = candidate({
      domain: "community.example",
      instructionTexts: ["ok"],
      exampleUrls: [example],
      exampleClasses: ["profile"]
    });
    const result = compileWorkbookInstructionRecipe(input);

    expect(result.evidence).toMatchObject({
      actionable: true,
      exactRouteReady: true,
      routeContract: `workbook_platform_contract:${family}`,
      placementType: "profile",
      registrationUrls: [registration]
    });
    expect(result.evidence.editUrls).toContain(edit);
    expect(result.evidence.fieldKinds).toEqual(["bio", "website"]);
    expect(isInstructionEvidenceCandidate(input)).toBe(true);
  });

  it("fails closed for generic, cross-host, ambiguous, and unsafe public examples", () => {
    for (const exampleUrls of [
      ["https://community.example/members/example-user"],
      ["https://community.example/network/members/example-user/profile/"],
      ["https://community.example/forum/memberlist.php?mode=viewprofile"],
      ["https://community.example/bbs/home.php?mod=space"],
      ["https://other.example/forum/memberlist.php?mode=viewprofile&u=42"],
      [
        "https://community.example/forum/memberlist.php?mode=viewprofile&u=42",
        "https://community.example/bbs/home.php?mod=space&uid=42"
      ],
      ["https://community.example/delete/members/example-user/profile/"]
    ]) {
      const input = candidate({ domain: "community.example", instructionTexts: ["ok"], exampleUrls, exampleClasses: ["profile"] });
      const result = compileWorkbookInstructionRecipe(input);
      expect(result.evidence.exactRouteReady).toBe(false);
      expect(result.evidence.routeContract).toBeUndefined();
      expect(isInstructionEvidenceCandidate(input)).toBe(false);
    }
  });

  it("does not call a confidence-only recipe exact when either route half is missing", () => {
    const input = candidate({
      instructionTexts: ["Регистрация не требуется. Публикуем контент."],
      linkTypes: ["статейная"],
      exampleUrls: ["https://profiles.example/posts/public-example"],
      exampleClasses: ["content"]
    });
    const result = compileWorkbookInstructionRecipe(input);

    expect(result.evidence.confidence).toBeGreaterThanOrEqual(0.75);
    expect(result.evidence.exactRouteReady).toBe(false);
    expect(isInstructionEvidenceCandidate(input)).toBe(false);
  });

  it("does not misclassify a commercial premium page as a content submission route", () => {
    const input = candidate({
      domain: "content.example",
      instructionTexts: ["Создайте публикацию после перехода на https://content.example/premium."],
      linkTypes: ["статейная"],
      exampleUrls: ["https://content.example/posts/public-example"],
      exampleClasses: ["content"]
    });
    const result = compileWorkbookInstructionRecipe(input);

    expect(result.evidence.contentSubmitUrls).toEqual([]);
    expect(result.evidence.exactRouteReady).toBe(false);
    expect(isInstructionEvidenceCandidate(input)).toBe(false);
  });
});

function candidate(overrides: Partial<LinkbuildingCandidate> = {}): LinkbuildingCandidate {
  const domain = overrides.domain ?? "profiles.example";
  return {
    domain,
    url: `https://${domain}/`,
    sourceSheets: ["Бесплатные площадки"],
    linkTypes: ["профиль"],
    linkAttributes: ["dofollow"],
    exampleUrls: [`https://${domain}/users/demo`],
    exampleClasses: ["profile"],
    exampleDomains: [domain],
    sourceDispositions: ["normal"],
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: true,
    requiresCaptcha: false,
    requiresProxy: false,
    automationAllowed: false,
    executorType: "playwright",
    status: "candidate",
    priority: 800,
    notes: "Workbook instruction candidate",
    instructionTexts: ["Регистрируемся и заполняем профиль Website."],
    rows: [{ sheet: "Бесплатные площадки", rowNumber: 2 }],
    ...overrides
  };
}
