import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "@nestjs/config";
import {
  deriveScenarioFingerprint,
  sanitizeLearningInventory,
  sanitizeRuntimeLearningEvidence,
  ScenarioRecipeLearner,
  validateLearnedPlacementRecipe
} from "./scenario-recipe-learner";

describe("scenario recipe learner", () => {
  it("shares one platform fingerprint across read-blog family domains", () => {
    const analysis = { registrationMap: { fields: { email: {}, password: {} } } };

    expect(deriveScenarioFingerprint({ siteUrl: "https://social-fixture-c.example/", exampleUrls: ["https://social-fixture-c.example/read-blog/1371"], analysis })).toBe(
      "read_blog_family:content:email_password"
    );
    expect(deriveScenarioFingerprint({ siteUrl: "https://social-fixture-d.example/", exampleUrls: ["https://social-fixture-d.example/read-blog/42"], analysis })).toBe(
      "read_blog_family:content:email_password"
    );
  });

  it("prefers an exact WoWonder contract over a stale read-blog workbook URL", () => {
    const analysis = {
      registrationMap: { fields: { email: {}, password: {} } },
      authenticatedMapping: {
        status: "mapped",
        evidence: {
          fields: [{ tag: "textarea", name: "postText", selector: "textarea[name='postText']" }],
          contracts: {
            woWonderFeed: {
              formSelector: "#publisher-box-focus",
              textareaSelector: "textarea[name='postText']",
              submitSelector: "button#publisher-button",
              submitType: "button"
            }
          }
        }
      }
    };

    expect(deriveScenarioFingerprint({
      siteUrl: "https://social.example/",
      exampleUrls: ["https://social.example/read-blog/42"],
      analysis
    })).toBe("wowonder_feed:content:email_password");
  });

  const exactContractCases = [
    {
      name: "read-blog create-blog TinyMCE",
      input: {
        siteUrl: "https://blog.example/",
        exampleUrls: ["https://blog.example/read-blog/42"],
        analysis: {
          registrationMap: { fields: { email: {}, password: {} } },
          authenticatedMapping: {
            status: "mapped",
            evidence: {
              url: "https://blog.example/create-blog",
              fields: [{ tag: "iframe", selector: "#blog_content_ifr" }]
            }
          }
        }
      },
      expected: "read_blog_family:content:email_password"
    },
    {
      name: "OSSN wall",
      input: {
        siteUrl: "https://ossn.example/",
        exampleUrls: ["https://ossn.example/u/alice"],
        analysis: {
          registrationMap: { fields: { email: {}, password: {} } },
          authenticatedMapping: {
            status: "mapped",
            evidence: {
              fields: [{ tag: "div", selector: ".ossn-wall-textarea" }],
              navigation: [{ selector: ".ossn-wall-post", text: "Post" }]
            }
          }
        }
      },
      expected: "ossn_wall:content:email_password"
    },
    {
      name: "DLE info and signature profile",
      input: {
        siteUrl: "https://dle.example/",
        exampleUrls: ["https://dle.example/user/alice/"],
        analysis: {
          registrationMap: {
            registrationUrl: "https://dle.example/index.php?do=register",
            fields: { email: {}, password: {} }
          },
          authenticatedMapping: {
            status: "mapped",
            evidence: {
              fields: [
                { tag: "textarea", name: "info", selector: "#info" },
                { tag: "textarea", name: "signature", selector: "#signature" }
              ]
            }
          }
        }
      },
      expected: "dle_profile:profile:email_password"
    },
    {
      name: "phpBB2 profile",
      input: {
        siteUrl: "https://forum.example/",
        exampleUrls: ["https://forum.example/profile.php?mode=viewprofile&u=42"],
        analysis: {
          registrationMap: {
            registrationUrl: "https://forum.example/profile.php?mode=register",
            fields: { email: {}, password: {}, link: { selector: "input[name='website']" } },
            discoveredEntryLinks: [{ url: "https://forum.example/profile.php?mode=viewprofile&u=42" }]
          }
        }
      },
      expected: "phpbb2_profile:profile:email_password"
    },
    {
      name: "Discuz homepage profile",
      input: {
        siteUrl: "https://discuz.example/",
        exampleUrls: ["https://discuz.example/home.php?mod=space&uid=42"],
        analysis: {
          registrationMap: {
            registrationUrl: "https://discuz.example/member.php?mod=register",
            fields: { email: {}, password: {} }
          }
        }
      },
      expected: "discuz_profile_homepage:profile:email_password"
    },
    {
      name: "vBulletin homepage profile",
      input: {
        siteUrl: "https://vbulletin.example/",
        exampleUrls: ["https://vbulletin.example/member.php?u=42"],
        analysis: {
          registrationMap: {
            registrationUrl: "https://vbulletin.example/register.php?do=register",
            fields: { email: {}, password: {}, link: { selector: "input[name='homepage']" } }
          }
        }
      },
      expected: "vbulletin_profile_homepage:profile:email_password"
    },
    {
      name: "generic authenticated profile editor",
      input: {
        siteUrl: "https://profiles.example/register",
        exampleUrls: ["https://profiles.example/u/veriflowuser"],
        analysis: {
          registrationMap: { fields: { email: {}, password: {} } },
          registrationProbe: { assignedUsername: "veriflowuser" },
          sitePreparation: {
            placement: { placementType: "profile" }
          },
          authenticatedPlacementMap: {
            status: "selectors_observed",
            profileUrl: "https://profiles.example/settings/profile",
            fields: {
              link: { selector: "#website" },
              description: { selector: "#bio" }
            },
            navigation: [{ text: "View profile", href: "/u/veriflowuser" }]
          }
        },
        scenarioSchema: {
          kind: "playwright_steps",
          authenticatedPlacementCanaryMode: "profile",
          steps: [
            { action: "goto", url: "https://profiles.example/settings/profile" },
            { action: "fill", selector: "#bio", value: "{{description}}" },
            { action: "fill", selector: "#website", value: "{{targetUrl}}" },
            { action: "click", selector: "button[type='submit']" },
            { action: "goto", url: "https://profiles.example/u/veriflowuser" }
          ]
        }
      },
      expected: "generic@profiles.example:profile:email_password"
    }
  ] satisfies Array<{ name: string; input: Parameters<typeof deriveScenarioFingerprint>[0]; expected: string }>;

  it.each(exactContractCases)("recognizes the exact $name contract", ({ input, expected }) => {
    expect(deriveScenarioFingerprint(input)).toBe(expected);
  });

  it("uses the compiled scenario schema when raw mapping evidence is unavailable", () => {
    const input = {
      siteUrl: "https://social.example/",
      exampleUrls: ["https://social.example/read-blog/42"],
      analysis: { registrationMap: { fields: { email: {}, password: {} } } }
    };

    expect(deriveScenarioFingerprint({
      ...input,
      scenarioSchema: {
        steps: [
          { action: "fill", selector: "textarea[name='postText']" },
          { action: "submitWoWonderFeedPost" }
        ]
      }
    })).toBe("wowonder_feed:content:email_password");

    expect(deriveScenarioFingerprint({
      ...input,
      scenarioSchema: {
        steps: [
          { action: "goto", url: "https://social.example/create-blog" },
          { action: "fillTinyMceEditor", frameSelector: "#blog_ifr" }
        ]
      }
    })).toBe("read_blog_family:content:email_password");
  });

  it("derives a platform and placement fingerprint", () => {
    expect(deriveScenarioFingerprint({ siteUrl: "https://community.example/", exampleUrls: ["https://community.example/members/alice"], analysis: { pageTitle: "WordPress BuddyPress", registrationMap: { fields: { email: {}, password: {} } } } })).toBe("buddypress:profile:email_password");
  });

  it("does not reuse a generic pattern across unrelated domains", () => {
    const analysis = { registrationMap: { fields: { email: {}, password: {} } } };

    expect(deriveScenarioFingerprint({ siteUrl: "https://first.example/", exampleUrls: ["https://first.example/users/alice"], analysis })).toBe(
      "generic@first.example:profile:email_password"
    );
    expect(deriveScenarioFingerprint({ siteUrl: "https://second.example/", exampleUrls: ["https://second.example/users/alice"], analysis })).toBe(
      "generic@second.example:profile:email_password"
    );
  });

  it("does not mistake a generic /members/ URL for a BuddyPress family", () => {
    expect(
      deriveScenarioFingerprint({
        siteUrl: "https://unrelated.example/",
        exampleUrls: ["https://unrelated.example/members/alice"],
        analysis: { registrationMap: { fields: { email: {}, password: {} } } }
      })
    ).toBe("generic@unrelated.example:profile:email_password");
  });

  it("carries a fresh CAPTCHA signal into a deterministic workbook recipe", async () => {
    const learner = new ScenarioRecipeLearner(new ConfigService({}));

    await expect(
      learner.learn({
        siteUrl: "https://community.example/",
        domain: "community.example",
        exampleUrls: ["https://community.example/members/alice/profile/"],
        analysis: { capabilities: { captchaDetected: true } }
      })
    ).resolves.toMatchObject({
      source: "workbook_example",
      recipe: {
        placementType: "profile",
        captchaKinds: ["auto_detect"]
      }
    });
  });

  it.each([
    ["Drupal 10 drupal-settings-json", "drupal"],
    ["SocialEngine Engine4_Member members/signup", "socialengine"]
  ])("recognizes additional reusable platform families: %s", (signal, family) => {
    expect(
      deriveScenarioFingerprint({
        siteUrl: "https://community.example/",
        exampleUrls: ["https://community.example/users/alice"],
        analysis: { pageTitle: signal, registrationMap: { fields: { email: {}, password: {} } } }
      })
    ).toBe(`${family}:profile:email_password`);
  });

  it("removes executable selectors from the AI inventory", () => {
    const inventory = sanitizeLearningInventory({ registrationMap: { fields: { website: { selector: "javascript:alert(1)", kind: "link" } }, submit: { selector: "button[type=submit]" } } });
    expect(inventory).toMatchObject({ registration: { fields: { website: { kind: "link" } }, submit: { selector: "button[type=submit]" } } });
  });

  it("passes only safe DOM structure to a repair attempt", () => {
    const evidence = sanitizeRuntimeLearningEvidence({
      stage: "profile",
      diagnosticClass: "no_profile_fields",
      message: "Failed for operator@example.com password=super-secret",
      context: {
        manualReviewCode: "no_profile_fields",
        currentUrl: "https://community.example/settings/profile?token=secret#private"
      },
      htmlFragment:
        "<form action='/settings/profile' method='post'><input type='email' name='email' value='operator@example.com'><input type='password' value='super-secret'><textarea name='bio' aria-label='Biography'>private text</textarea></form>"
    });

    expect(evidence).toMatchObject({
      diagnosticClass: "no_profile_fields",
      message: "Failed for [email] password=[redacted]",
      currentUrl: "https://community.example/settings/profile",
      controls: [
        { tag: "form", action: "/settings/profile", method: "post" },
        { tag: "input", type: "email", name: "email" },
        { tag: "input", type: "password" },
        { tag: "textarea", name: "bio", "aria-label": "Biography" }
      ]
    });
    expect(JSON.stringify(evidence)).not.toContain("super-secret");
    expect(JSON.stringify(evidence)).not.toContain("operator@example.com");
    expect(JSON.stringify(evidence)).not.toContain("token=secret");
  });

  it("rejects recipe URLs outside the candidate and example domains", () => {
    expect(validateLearnedPlacementRecipe({ version: 2, placementType: "profile", source: "ai", editUrls: ["https://evil.example/edit"] }, { siteUrl: "https://site.example/", exampleUrls: [] })).toContain("editUrls URL is outside the candidate or example domains");
  });

  it("keeps scenario learning deterministic even when a provider key and canonical AI gate exist", async () => {
    const learner = new ScenarioRecipeLearner(new ConfigService({ OPENAI_API_KEY: "test-key", AI_PROVIDER_ENABLED: "true", SCENARIO_LEARNING_AI_ENABLED: "true" }));
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as never;
    try {
      await expect(
        learner.learn({ siteUrl: "https://site.example/", domain: "site.example", exampleUrls: [], repairReason: "field missing" })
      ).resolves.toMatchObject({ source: "workbook_example" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
