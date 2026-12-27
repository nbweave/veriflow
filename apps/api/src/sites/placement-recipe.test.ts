import { describe, expect, it } from "vitest";
import {
  applyPlacementRecipeToSchema,
  buildPlacementRecipeFromExamples,
  enrichPlaywrightSchemaWithPlacementRecipe,
  type PlacementRecipe
} from "./placement-recipe";

describe("placement recipe enrichment", () => {
  it("builds a content placement recipe from workbook public URL examples", () => {
    const recipe = buildPlacementRecipeFromExamples("https://social-fixture-c.example/", ["https://social-fixture-c.example/read-blog/1371_example.html"]);

    expect(recipe).toMatchObject({
      version: 2,
      placementType: "content",
      fingerprint: "read_blog_family:content",
      source: "platform_pattern",
      confidence: 0.86,
      registrationUrls: ["/register"],
      contentSubmitUrls: ["/create-blog"],
      submitPaths: ["/create-blog"],
      publicUrlExamples: ["https://social-fixture-c.example/read-blog/1371_example.html"]
    });
    expect(recipe?.titleSelectors).toContain("input[name='blog_title']");
    expect(recipe?.descriptionSelectors).toContain("textarea[name='blog_content']");
    expect(recipe?.avoidPaths).toContain("/post-property");
    expect(recipe?.publicPathHints).toContain("/read-blog/");
  });

  it("builds a profile placement recipe from root-slug profile examples on known profile hosts", () => {
    const recipe = buildPlacementRecipeFromExamples("https://linktr.ee/", ["https://linktr.ee/example-project"]);

    expect(recipe).toMatchObject({
      version: 2,
      placementType: "profile",
      publicUrlExamples: ["https://linktr.ee/example-project"]
    });
    expect(recipe?.submitPaths).toContain("/profile/edit");
    expect(recipe?.publicPathHints).toContain("/");
  });

  it("builds a content placement recipe from root article examples", () => {
    const recipe = buildPlacementRecipeFromExamples("https://blog-fixture-b.example/", ["https://blog-fixture-b.example/the-perspectives-of-being-an-aml-specialist/"]);

    expect(recipe).toMatchObject({
      placementType: "content",
      publicUrlExamples: ["https://blog-fixture-b.example/the-perspectives-of-being-an-aml-specialist/"]
    });
    expect(recipe?.submitPaths).toContain("/create-post");
  });

  it("builds a content placement recipe from query-based forum post examples", () => {
    const recipe = buildPlacementRecipeFromExamples("http://design-fixture-a.example/", [
      "http://design-fixture-a.example/?responsesPage=2&post_id=267192&p=forum_post&forum_id=9"
    ]);

    expect(recipe).toMatchObject({
      placementType: "content",
      publicUrlExamples: ["http://design-fixture-a.example/?responsesPage=2&post_id=267192&p=forum_post&forum_id=9"]
    });
    expect(recipe?.publicPathHints).toContain("/");
  });

  it("keeps ambiguous /p/ workbook examples classified as content", () => {
    const recipe = buildPlacementRecipeFromExamples("https://diary-fixture-a.example/", ["https://diary-fixture-a.example/p/115bbcb09ce6b695"]);

    expect(recipe).toMatchObject({ placementType: "content" });
  });

  it("builds a profile placement recipe from asp.net profile examples", () => {
    const recipe = buildPlacementRecipeFromExamples("https://forum-fixture-e.example/", [
      "https://forum-fixture-e.example/profile.aspx?id=08dc26ed5b55f7b1ab60301a0861f1cc"
    ]);

    expect(recipe).toMatchObject({
      placementType: "profile",
      publicUrlExamples: ["https://forum-fixture-e.example/profile.aspx?id=08dc26ed5b55f7b1ab60301a0861f1cc"]
    });
  });

  it("ignores registration and editor URLs when a workbook also has a public profile example", () => {
    const publicProfile = "https://media-fixture-a.example/profile/?ID=234170";
    const schema = enrichPlaywrightSchemaWithPlacementRecipe(
      {
        kind: "playwright_steps",
        workbookExampleUrls: [
          "https://media-fixture-a.example/registration/?backurl=/",
          "https://media-fixture-a.example/article/create/",
          publicProfile
        ],
        placementRecipe: {
          placementType: "content",
          publicUrlExamples: ["https://media-fixture-a.example/registration/?backurl=/"]
        },
        steps: [
          {
            action: "followPlacementInstructions",
            publicUrlExamples: ["https://media-fixture-a.example/article/create/"]
          }
        ]
      },
      "https://media-fixture-a.example/"
    ) as {
      workbookExampleUrls: string[];
      noLegacyTemplateWorkbookExampleUrls: string[];
      placementRecipe: PlacementRecipe;
      steps: Array<{ publicUrlExamples?: string[] }>;
    };

    expect(schema.workbookExampleUrls).toEqual([publicProfile]);
    expect(schema.noLegacyTemplateWorkbookExampleUrls).toEqual([publicProfile]);
    expect(schema.placementRecipe).toMatchObject({ placementType: "profile", publicUrlExamples: [publicProfile] });
    expect(schema.steps[0]?.publicUrlExamples).toEqual([publicProfile]);
  });

  it("does not treat submission workflow routes as historical public placements", () => {
    expect(buildPlacementRecipeFromExamples("https://tools.example/", [
      "https://tools.example/add-listing",
      "https://tools.example/addTool",
      "https://tools.example/get-featured/#submit",
      "https://tools.example/tool-submitted"
    ])).toBeNull();
  });

  it("keeps the workbook audio-fixture placement while dropping OAuth helpers and category pages", () => {
    const publicGroup = "https://audio-fixture-a.example/group/423704/sample-project/";
    const recipe = buildPlacementRecipeFromExamples("https://audio-fixture-a.example/", [
      "https://audio-fixture-a.example/user_google-page.php",
      "https://audio-fixture-a.example/user_apple-page.php",
      "https://audio-fixture-a.example/categories/industrial/",
      publicGroup
    ]);

    expect(recipe).toMatchObject({
      placementType: "content",
      publicUrlExamples: [publicGroup],
      publicUrlPattern: "https://audio-fixture-a.example/group/{id}/sample-project"
    });
  });

  it("records an example host alias and derives a reusable public URL pattern", () => {
    const recipe = buildPlacementRecipeFromExamples("https://social.example.test/", [
      "https://learn.example.test/en-us/users/sample-brand/"
    ]);

    expect(recipe).toMatchObject({
      version: 2,
      placementType: "profile",
      domainAliases: ["learn.example.test"],
      publicUrlPattern: "https://learn.example.test/en-us/users/{owner}"
    });
  });

  it.each([
    "https://app.tabletop-fixture-a.example/users/12594545/user-alpha",
    "https://models-fixture-b.example/users/user-beta",
    "https://devnet.devnet-fixture-a.example/users/536363/user-gamma"
  ])("does not misclassify workbook user profiles as content: %s", (exampleUrl) => {
    const recipe = buildPlacementRecipeFromExamples(new URL(exampleUrl).origin, [exampleUrl]);

    expect(recipe).toMatchObject({
      placementType: "profile",
      publicUrlExamples: [exampleUrl]
    });
    expect(recipe?.submitPaths).toContain("/profile/edit");
    expect(recipe?.submitPaths).not.toContain("/guest-post");
  });

  it("replaces profile-only discovery with instruction-driven placement when examples are available", () => {
    const schema = enrichPlaywrightSchemaWithPlacementRecipe(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://social-fixture-c.example/" },
          { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}", timeoutMs: 30_000 },
          { action: "assertPageContains", value: "{{plainUrl}}" }
        ]
      },
      "https://social-fixture-c.example/",
      ["https://social-fixture-c.example/read-blog/1371_example.html"]
    ) as Record<string, unknown>;

    expect(schema.placementRecipe).toMatchObject({
      placementType: "content",
      publicUrlExamples: ["https://social-fixture-c.example/read-blog/1371_example.html"]
    });
    expect(schema.steps).toEqual([
      { action: "goto", url: "https://social-fixture-c.example/" },
      expect.objectContaining({
        action: "followPlacementInstructions",
        descriptionValue: "{{description}}",
        linkValue: "{{plainUrl}}",
        fallbackToProfileDiscovery: true,
        publicUrlExamples: ["https://social-fixture-c.example/read-blog/1371_example.html"]
      })
    ]);
  });

  it("adds an optional registration radio step before submit for enriched registration flows", () => {
    const schema = enrichPlaywrightSchemaWithPlacementRecipe(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://social-fixture-c.example/register" },
          { action: "fill", selector: "input[name='email']", value: "{{email}}" },
          { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" },
          { action: "click", selector: "button[type='submit']" },
          { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}" },
          { action: "assertPageContains", value: "{{plainUrl}}" }
        ]
      },
      "https://social-fixture-c.example/",
      ["https://social-fixture-c.example/read-blog/1371"]
    ) as { steps: Array<Record<string, unknown>> };

    const submitIndex = schema.steps.findIndex((step) => step.action === "click");
    const radioIndex = schema.steps.findIndex((step) => step.action === "checkIfVisible" && String(step.selector).includes("radio"));
    const genderSelectIndex = schema.steps.findIndex((step) => step.action === "selectOptionIfVisible" && String(step.selector).includes("gender"));

    expect(radioIndex).toBeGreaterThan(0);
    expect(radioIndex).toBeLessThan(submitIndex);
    expect(genderSelectIndex).toBeGreaterThan(0);
    expect(genderSelectIndex).toBeLessThan(submitIndex);
  });

  it("adds CAPTCHA solving before registration submit for learned recipes", () => {
    const schema = applyPlacementRecipeToSchema(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://site.example/" },
          { action: "clickIfVisible", selector: "a[href*='register'], button:has-text('Register')" },
          { action: "fill", selector: "input[name='email']", value: "{{email}}" },
          { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" },
          { action: "click", selector: "button[type='submit']" },
          { action: "followPlacementInstructions", linkValue: "{{plainUrl}}" }
        ]
      },
      {
        version: 2,
        placementType: "profile",
        source: "ai",
        captchaKinds: ["recaptcha", "hcaptcha"]
      }
    ) as { steps: Array<Record<string, unknown>> };

    const solveIndex = schema.steps.findIndex((step) => step.action === "solveCaptcha");
    const registrationEntryIndex = schema.steps.findIndex((step) => step.action === "clickIfVisible");
    const submitIndex = schema.steps.findIndex((step) => step.action === "click");

    expect(solveIndex).toBeGreaterThan(registrationEntryIndex);
    expect(solveIndex).toBeLessThan(submitIndex);
    expect(schema.steps[solveIndex]).toEqual({ action: "solveCaptcha", timeoutMs: 120_000 });
  });

  it("does not duplicate an existing CAPTCHA solver", () => {
    const schema = applyPlacementRecipeToSchema(
      {
        kind: "playwright_steps",
        steps: [
          { action: "goto", url: "https://site.example/register" },
          { action: "fill", selector: "input[name='password']", value: "{{sitePassword}}" },
          { action: "solveCaptcha", kind: "hcaptcha" },
          { action: "click", selector: "button[type='submit']" },
          { action: "followPlacementInstructions", linkValue: "{{plainUrl}}" }
        ]
      },
      {
        version: 2,
        placementType: "profile",
        source: "ai",
        captchaKinds: ["hcaptcha"]
      }
    ) as { steps: Array<Record<string, unknown>> };

    expect(schema.steps.filter((step) => step.action === "solveCaptcha")).toHaveLength(1);
  });

  it("upgrades unknown workbook recipes when examples identify a content pattern", () => {
    const schema = enrichPlaywrightSchemaWithPlacementRecipe(
      {
        kind: "playwright_steps",
        placementRecipe: {
          placementType: "unknown",
          submitUrls: ["https://blog-fixture-b.example/"],
          publicUrlExamples: ["https://blog-fixture-b.example/the-perspectives-of-being-an-aml-specialist/"]
        },
        steps: [
          { action: "goto", url: "https://blog-fixture-b.example/" },
          { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}" },
          { action: "assertPageContains", value: "{{plainUrl}}" }
        ]
      },
      "https://blog-fixture-b.example/",
      []
    ) as Record<string, unknown>;

    expect(schema.placementRecipe).toMatchObject({
      placementType: "content",
      publicUrlExamples: ["https://blog-fixture-b.example/the-perspectives-of-being-an-aml-specialist/"]
    });
    expect(schema.placementRecipe).not.toMatchObject({
      submitUrls: ["https://blog-fixture-b.example/"]
    });
  });

  it("repairs a previously persisted content recipe when the workbook example is a user profile", () => {
    const exampleUrl = "https://app.tabletop-fixture-a.example/users/12594545/user-alpha";
    const staleRecipe = {
      placementType: "content",
      submitPaths: ["/guest-post", "/submit-blog", "/article/create"],
      publicUrlExamples: [exampleUrl]
    };
    const schema = enrichPlaywrightSchemaWithPlacementRecipe(
      {
        kind: "playwright_steps",
        placementRecipe: staleRecipe,
        workbookExampleUrls: [exampleUrl],
        steps: [
          { action: "goto", url: "https://app.tabletop-fixture-a.example/" },
          {
            action: "followPlacementInstructions",
            recipe: staleRecipe,
            publicUrlExamples: [exampleUrl],
            fallbackToProfileDiscovery: true
          }
        ]
      },
      "https://app.tabletop-fixture-a.example/"
    ) as { placementRecipe: Record<string, unknown>; steps: Array<Record<string, unknown>> };

    expect(schema.placementRecipe).toMatchObject({ placementType: "profile" });
    expect(schema.placementRecipe.submitPaths).toContain("/profile/edit");
    expect(schema.steps[1]?.recipe).toMatchObject({ placementType: "profile" });
    expect((schema.steps[1]?.recipe as { submitPaths: string[] }).submitPaths).not.toContain("/guest-post");
  });

  it("removes legacy current-page result steps after instruction-driven placement", () => {
    const exampleUrl = "https://devnet.devnet-fixture-a.example/users/536363/user-gamma";
    const schema = enrichPlaywrightSchemaWithPlacementRecipe(
      {
        kind: "playwright_steps",
        workbookExampleUrls: [exampleUrl],
        steps: [
          { action: "goto", url: "https://devnet.devnet-fixture-a.example/index.php?do=register" },
          { action: "discoverAndFillProfilePlacement", descriptionValue: "{{description}}", linkValue: "{{plainUrl}}" },
          { action: "assertPageContains", value: "{{plainUrl}}" },
          { action: "saveCurrentUrl", saveAs: "placedUrl" },
          { action: "screenshot", name: "after-placement" }
        ]
      },
      "https://devnet.devnet-fixture-a.example/"
    ) as { steps: Array<Record<string, unknown>> };

    expect(schema.steps.map((step) => step.action)).toEqual(["goto", "followPlacementInstructions", "screenshot"]);
  });

  it("keeps unrelated assertions outside the placement result sequence", () => {
    const exampleUrl = "https://devnet.devnet-fixture-a.example/users/536363/user-gamma";
    const schema = enrichPlaywrightSchemaWithPlacementRecipe(
      {
        kind: "playwright_steps",
        workbookExampleUrls: [exampleUrl],
        steps: [
          { action: "assertPageContains", value: "Registration" },
          { action: "discoverAndFillProfilePlacement", linkValue: "{{plainUrl}}" },
          { action: "screenshot", name: "after-placement" },
          { action: "assertPageContains", value: "Published" }
        ]
      },
      "https://devnet.devnet-fixture-a.example/"
    ) as { steps: Array<Record<string, unknown>> };

    expect(schema.steps).toEqual([
      { action: "assertPageContains", value: "Registration" },
      expect.objectContaining({ action: "followPlacementInstructions" }),
      { action: "screenshot", name: "after-placement" },
      { action: "assertPageContains", value: "Published" }
    ]);
  });
});
