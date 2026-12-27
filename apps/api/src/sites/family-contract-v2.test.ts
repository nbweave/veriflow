import { describe, expect, it } from "vitest";
import { deriveReadOnlyFamilyContractV2, summarizeReadOnlyFamilyContracts } from "./family-contract-v2";

const OBSERVED_AT = "2026-07-16T00:00:00.000Z";

function analysis(domain: string, overrides: Record<string, unknown> = {}) {
  return {
    fetchedUrl: `https://${domain}/register`,
    httpStatus: 200,
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      publicPostingUnavailableDetected: false
    },
    registrationMap: {
      mode: "registration",
      entryUrl: `https://${domain}/register`,
      registrationUrl: `https://${domain}/register`,
      fields: {
        email: { selector: "input[name='email']", source: "detected", required: true },
        password: { selector: "input[name='password']", source: "detected", required: true }
      },
      submit: { selector: "button[type='submit']", evidence: ["form id=register"] },
      extendedRegistration: { kind: "wowonder_extended_v1" },
      postRegistration: { emailConfirmation: { status: "possible" } }
    },
    ...overrides
  };
}

function contract(
  domain: string,
  liveAnalysis: Record<string, unknown> = analysis(domain),
  publicUrl = `https://${domain}/read-blog/42`,
  includeFreshPublicEvidence = true,
  publicLinkClass: "strict_dofollow" | "public_nofollow" | "non_indexable" = "strict_dofollow"
) {
  return deriveReadOnlyFamilyContractV2({
    domain,
    candidateUrl: `https://${domain}/`,
    liveAnalysis,
    historicalAnalysis: { workbookEvidence: { publicUrlExamples: [publicUrl] } },
    livePublicEvidence: includeFreshPublicEvidence ? [{
      requestedUrl: publicUrl,
      finalUrl: publicUrl,
      checkedAt: OBSERVED_AT,
      routePreserved: true,
      publicLinkClass,
      externalLinkObserved: true,
      strictExternalLinkObserved: publicLinkClass === "strict_dofollow",
      robotsAllowed: publicLinkClass !== "non_indexable"
    }] : [],
    observedAt: OBSERVED_AT
  });
}

describe("family contract v2", () => {
  it("produces the same host-independent hash only for the same exact platform, form and fresh surface", () => {
    const first = contract("one.example");
    const second = contract("two.example");
    expect(first.structuralHash).toBe(second.structuralHash);
    expect(first.scope.domain).not.toBe(second.scope.domain);
    expect(first.groupingEligible).toBe(true);
    expect(first.canaryReady).toBe(false);
    expect(first.blockers).toEqual(expect.arrayContaining(["authenticated_editor_unmapped", "public_target_link_unverified"]));
  });

  it("separates materially different forms", () => {
    const first = contract("one.example");
    const changed = analysis("two.example");
    (changed.registrationMap as any).fields.email.selector = "input[name='account_email']";
    const second = contract("two.example", changed);
    expect(first.structuralHash).not.toBe(second.structuralHash);
  });

  it("does not let stale workbook URLs satisfy the fresh public-surface gate", () => {
    const result = contract("one.example", analysis("one.example"), "https://one.example/read-blog/42", false);
    expect(result.historicalSurfaceHints).toEqual(["surface_seed:read_blog"]);
    expect(result.livePublicSurfaceContracts).toEqual([]);
    expect(result.groupingEligible).toBe(false);
    expect(result.blockers).toContain("fresh_public_surface_contract_missing");
  });

  it.each(["public_nofollow", "non_indexable"] as const)(
    "accepts a fresh %s public surface for placement-only family grouping",
    (publicLinkClass) => {
      const result = contract(
        "one.example",
        analysis("one.example"),
        "https://one.example/read-blog/42",
        true,
        publicLinkClass
      );
      expect(result.groupingEligible).toBe(true);
      expect(result.livePublicSurfaceContracts).toEqual(["surface_seed:read_blog"]);
    }
  );

  it("rejects generic forms even when their common selectors are identical", () => {
    const generic = analysis("one.example");
    delete (generic.registrationMap as any).extendedRegistration;
    (generic.registrationMap as any).submit = { selector: "button[type='submit']", evidence: ["form id=signup"] };
    const result = contract("one.example", generic);
    expect(result.groupingEligible).toBe(false);
    expect(result.blockers).toContain("reusable_platform_adapter_missing");
  });

  it("keeps a known WordPress family visible while explaining that no exact adapter exists", () => {
    const wordpress = analysis("one.example", { pageTitle: "WordPress community" });
    delete (wordpress.registrationMap as any).extendedRegistration;
    (wordpress.registrationMap as any).entryUrl = "https://one.example/wp-login.php?action=register";
    (wordpress.registrationMap as any).registrationUrl = "https://one.example/wp-login.php?action=register";
    (wordpress as any).fetchedUrl = "https://one.example/wp-login.php?action=register";

    const result = contract("one.example", wordpress);

    expect(result.platform).toEqual({
      id: "wordpress",
      exactRegistrationAdapter: null
    });
    expect(result.groupingEligible).toBe(false);
    expect(result.blockers).toContain("exact_wordpress_registration_adapter_unavailable");
    expect(result.blockers).not.toContain("reusable_platform_adapter_missing");
  });

  it("whitelists only the observed Elgg adapter with a fresh public profile", () => {
    const domain = "elgg.example";
    const registrationUrl = `https://${domain}/network/register`;
    const profileUrl = `https://${domain}/network/profile/public-member`;
    const elgg = {
      fetchedUrl: registrationUrl,
      httpStatus: 200,
      pageTitle: "Elgg community",
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: false,
        botChallengeDetected: false,
        publicPostingUnavailableDetected: false
      },
      registrationMap: {
        mode: "registration",
        entryUrl: registrationUrl,
        registrationUrl,
        fields: {
          email: { selector: "input[name='email']", source: "detected", required: true },
          username: { selector: "input[name='username']", source: "detected", required: true },
          password: { selector: "input[name='password']", source: "detected", required: true },
          passwordConfirmation: { selector: "input[name='password2']", source: "detected", required: true }
        },
        submit: {
          selector: "input[type='submit']",
          evidence: [
            "form class=elgg-form-register",
            "form method=post",
            `form action=https://${domain}/network/action/register`,
            "elgg standard registration form observed"
          ]
        },
        extendedRegistration: {
          kind: "elgg_standard_registration_v1",
          registrationUrl,
          registrationActionUrl: `https://${domain}/network/action/register`,
          publicProfileExampleUrl: profileUrl,
          formSelector: "form.elgg-form-register",
          csrfTokenSelector: "input[name='__elgg_token']",
          csrfTimestampSelector: "input[name='__elgg_ts']",
          nameSelector: "input[name='name']",
          emailSelector: "input[name='email']",
          usernameSelector: "input[name='username']",
          passwordSelector: "input[name='password']",
          passwordConfirmationSelector: "input[name='password2']",
          submitSelector: "input[type='submit']"
        }
      }
    };
    const result = contract(domain, elgg, profileUrl);

    expect(result.platform).toEqual({ id: "elgg", exactRegistrationAdapter: "elgg_standard_registration_v1" });
    expect(result.livePublicSurfaceContracts).toEqual(["cohort:profile_slug"]);
    expect(result.groupingEligible).toBe(true);
  });

  it("groups only the exact phpBB3 form with its exact public-profile surface", () => {
    const phpbb = {
      fetchedUrl: "https://one.example/community/ucp.php?mode=register&language=ru",
      httpStatus: 200,
      pageTitle: "phpBB forum",
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: false,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false,
        publicPostingUnavailableDetected: false
      },
      registrationMap: {
        mode: "registration",
        entryUrl: "https://one.example/community/ucp.php?mode=register&language=ru",
        registrationUrl: "https://one.example/community/ucp.php?mode=register&language=ru&sid=stale",
        fields: {
          email: { selector: "input[name='email']", source: "detected", required: true },
          password: { selector: "input[name='new_password']", source: "detected", required: true },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected", required: true },
          username: { selector: "input[name='username']", source: "detected", required: true }
        },
        submit: {
          selector: "input[name='submit']",
          evidence: [
            "form id=register",
            "form action=/community/ucp.php?mode=register&language=ru&sid=dynamic"
          ]
        },
        requiredCheckboxes: [],
        postRegistration: { emailConfirmation: { status: "possible" } }
      },
      anonymousForumPublicProfilePreflight: {
        version: 1,
        family: "phpbb3",
        status: "public",
        checkedAt: new Date().toISOString(),
        reason: "Exact member profile is readable in an anonymous GET-only session"
      }
    };
    const publicUrl = "https://one.example/community/memberlist.php?mode=viewprofile&u=42";
    const result = contract("one.example", phpbb, publicUrl);

    expect(result.platform).toEqual({ id: "phpbb", exactRegistrationAdapter: "phpbb3_standard_v1" });
    expect(result.livePublicSurfaceContracts).toEqual(["surface_seed:phpbb3_profile"]);
    expect(result.groupingEligible).toBe(true);
  });

  it("keeps an exact phpBB3 contract out of reusable groups until its public profile is freshly observed", () => {
    const phpbb = {
      fetchedUrl: "https://one.example/ucp.php?mode=register",
      httpStatus: 200,
      pageTitle: "phpBB forum",
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: false,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false,
        publicPostingUnavailableDetected: false
      },
      registrationMap: {
        mode: "registration",
        entryUrl: "https://one.example/ucp.php?mode=register",
        registrationUrl: "https://one.example/ucp.php?mode=register",
        fields: {
          email: { selector: "input[name='email']", source: "detected", required: true },
          password: { selector: "input[name='new_password']", source: "detected", required: true },
          passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected", required: true },
          username: { selector: "input[name='username']", source: "detected", required: true }
        },
        submit: { selector: "input[name='submit']", evidence: ["form id=register", "form action=/ucp.php?mode=register"] },
        requiredCheckboxes: []
      }
    };
    const result = contract("one.example", phpbb, "https://one.example/memberlist.php?mode=viewprofile&u=42");
    expect(result.groupingEligible).toBe(false);
    expect(result.blockers).toContain("fresh_phpbb3_public_profile_unconfirmed");
  });

  it("recognizes the exact standard WoWonder registration contract without the extended variant", () => {
    const standard = analysis("one.example");
    delete (standard.registrationMap as any).extendedRegistration;
    (standard.registrationMap as any).fields.passwordConfirmation = {
      selector: "input[name='confirm_password']",
      source: "detected",
      required: false
    };
    (standard.registrationMap as any).fields.username = {
      selector: "input[name='username']",
      source: "detected",
      required: false
    };
    (standard.registrationMap as any).submit.selector = "#sign_submit";
    (standard.registrationMap as any).submit.evidence.push("browser verified accept_terms enables #sign_submit");
    (standard.registrationMap as any).requiredCheckboxes = [{ selector: "input[name='accept_terms']" }];
    const result = contract("one.example", standard);
    expect(result.platform).toEqual({
      id: "wowonder",
      exactRegistrationAdapter: "wowonder_standard_registration_v1"
    });
    expect(result.groupingEligible).toBe(true);
  });

  it("rejects fallback fields and cross-domain public examples", () => {
    const changed = analysis("one.example");
    (changed.registrationMap as any).fields.email.source = "fallback";
    (changed.registrationMap as any).fields.password.source = "fallback";
    const result = contract("one.example", changed, "https://unrelated.example/read-blog/42");
    expect(result.groupingEligible).toBe(false);
    expect(result.structuralHash).toBeNull();
    expect(result.blockers).toEqual(expect.arrayContaining(["detected_fields_missing", "fresh_public_surface_contract_missing"]));
  });

  it("rejects cross-site registration and fetched origins", () => {
    const crossRegistration = analysis("one.example");
    (crossRegistration.registrationMap as any).registrationUrl = "https://accounts.unrelated.example/register";
    expect(contract("one.example", crossRegistration).blockers).toContain("registration_route_cross_site");

    const crossFetch = analysis("one.example", { fetchedUrl: "https://parked.unrelated.example/register" });
    expect(contract("one.example", crossFetch).blockers).toContain("live_origin_mismatch");

    const downgrade = analysis("one.example", { fetchedUrl: "http://one.example/register" });
    expect(contract("one.example", downgrade).blockers).toContain("live_origin_mismatch");

    const otherPort = analysis("one.example");
    (otherPort.registrationMap as any).registrationUrl = "https://one.example:8443/register";
    expect(contract("one.example", otherPort).blockers).toContain("registration_route_cross_site");
  });

  it("rejects a form that posts to a different origin", () => {
    const changed = analysis("one.example");
    (changed.registrationMap as any).submit.evidence.push("form action=https://evil.example/submit");
    const result = contract("one.example", changed);
    expect(result.groupingEligible).toBe(false);
    expect(result.blockers).toContain("form_action_cross_site");
  });

  it("counts full multi-domain sets rather than the 12-domain output sample", () => {
    const contracts = Array.from({ length: 14 }, (_, index) => contract(`site-${index}.example`));
    const summary = summarizeReadOnlyFamilyContracts(contracts);
    expect(summary).toMatchObject({
      contracts: 14,
      groupingEligibleDomains: 14,
      candidateFamilies: 1,
      multiDomainCandidateFamilies: 1,
      multiDomainCandidateFamilyDomains: 14,
      canaryReadyDomains: 0,
      runnableDomainsAdded: 0
    });
    expect(summary.families[0].domains).toBe(14);
    expect(summary.families[0].samples).toHaveLength(12);
  });
});
