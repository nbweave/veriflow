import { describe, expect, it } from "vitest";
import {
  advanceExactFamilyReadOnlyPreflightState,
  buildExactFamilyReadOnlyPreflightRequest,
  decodeExactFamilyReadOnlyPreflightCursor,
  encodeExactFamilyReadOnlyPreflightCursor,
  exactRegistrationFamilyFor,
  legacyGenericExactFamilyFor,
  planExactFamilyReadOnlyPreflight,
  readExactFamilyReadOnlyPreflightOptions,
  selectExactFamilyReadOnlyPreflightCandidates,
  type ExactFamilyReadOnlyPreflightCandidate
} from "./exact-registration-family-read-only-preflight";

function candidate(
  id: string,
  domain = `${id}.example`,
  analysis: unknown = wordpressAnalysis(domain),
  overrides: Partial<ExactFamilyReadOnlyPreflightCandidate> = {}
): ExactFamilyReadOnlyPreflightCandidate {
  return {
    id,
    domain,
    url: `https://${domain}/`,
    status: "added",
    analysis,
    draftSchema: {},
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    site: { status: "candidate" },
    scenario: { status: "candidate", schema: {} },
    ...overrides
  };
}

function wordpressAnalysis(domain: string) {
  const registrationUrl = `https://${domain}/wp-login.php?action=register`;
  const loginUrl = `https://${domain}/wp-login.php`;
  return {
    registrationMap: {
      mode: "registration",
      registrationUrl,
      fields: {
        username: { source: "detected", selector: "input#user_login[name='user_login']" },
        email: { source: "detected", selector: "input#user_email[name='user_email']" }
      },
      submit: { selector: "input#wp-submit[name='wp-submit'][type='submit']" },
      extendedRegistration: {
        kind: "wordpress_standard_password_reset_v1",
        registrationUrl,
        loginUrl,
        passwordResetUrlContains: `${loginUrl}?action=rp`,
        formSelector: "form#registerform[name='registerform']",
        usernameSelector: "input#user_login[name='user_login']",
        emailSelector: "input#user_email[name='user_email']",
        submitSelector: "input#wp-submit[name='wp-submit'][type='submit']",
        resetFormSelector: "form#resetpassform",
        resetPasswordSelector: "input#pass1[name='pass1']",
        resetPasswordConfirmationSelector: "input#pass2[name='pass2']",
        resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']",
        publicSurfaceContract: "cohort:author_profile"
      }
    }
  };
}

function buddypressAnalysis(domain: string) {
  const registrationUrl = `https://${domain}/register/`;
  const loginUrl = `https://${domain}/wp-login.php`;
  return {
    registrationMap: {
      mode: "registration",
      registrationUrl,
      fields: {
        username: { source: "detected", selector: "input#signup_username[name='signup_username']" },
        email: { source: "detected", selector: "input#signup_email[name='signup_email']" },
        password: { source: "detected", selector: "input#signup_password[name='signup_password']" },
        passwordConfirmation: { source: "detected", selector: "input#signup_password_confirm[name='signup_password_confirm']" }
      },
      submit: { selector: "input#signup_submit[name='signup_submit'][type='submit']" },
      extendedRegistration: {
        kind: "wordpress_buddypress_standard_v1",
        registrationUrl,
        loginUrl,
        formSelector: "form#signup_form[name='signup_form']",
        usernameSelector: "input#signup_username[name='signup_username']",
        emailSelector: "input#signup_email[name='signup_email']",
        passwordSelector: "input#signup_password[name='signup_password']",
        passwordConfirmationSelector: "input#signup_password_confirm[name='signup_password_confirm']",
        submitSelector: "input#signup_submit[name='signup_submit'][type='submit']",
        publicSurfaceContract: "surface_seed:community_member"
      }
    }
  };
}

function discourseAnalysis(domain: string) {
  const registrationUrl = `https://${domain}/signup`;
  const signupApiUrl = `https://${domain}/u`;
  const profilePreferencesUrl = `https://${domain}/my/preferences/profile`;
  const publicProfileExampleUrl = `https://${domain}/u/public-example/summary`;
  return {
    registrationMap: {
      mode: "registration",
      registrationUrl,
      fields: {
        email: { source: "detected", selector: "input#new-account-email" },
        username: { source: "detected", selector: "input#new-account-username" },
        password: { source: "detected", selector: "input#new-account-password" }
      },
      submit: {
        selector: "button#create-account",
        evidence: [
          "form id=new-account",
          "discourse standard signup form observed",
          `discourse signup api=${signupApiUrl}`,
          `discourse public profile=${publicProfileExampleUrl}`
        ]
      },
      discoveredEntryLinks: [{
        url: publicProfileExampleUrl,
        evidence: "discourse public profile surface observed"
      }],
      extendedRegistration: {
        kind: "discourse_standard_signup_v1",
        signupApiUrl,
        profilePreferencesUrl,
        publicProfileExampleUrl,
        formSelector: "form#new-account",
        emailSelector: "input#new-account-email",
        usernameSelector: "input#new-account-username",
        passwordSelector: "input#new-account-password",
        submitSelector: "button#create-account"
      }
    }
  };
}

function elggAnalysis(domain: string) {
  const registrationUrl = `https://${domain}/network/register`;
  const registrationActionUrl = `https://${domain}/network/action/register`;
  const publicProfileExampleUrl = `https://${domain}/network/profile/public-example`;
  return {
    registrationMap: {
      mode: "registration",
      registrationUrl,
      fields: {
        email: { source: "detected", selector: "input[name='email']" },
        username: { source: "detected", selector: "input[name='username']" },
        password: { source: "detected", selector: "input[name='password']" },
        passwordConfirmation: { source: "detected", selector: "input[name='password2']" }
      },
      submit: {
        selector: "input[type='submit']",
        evidence: [
          "form class=elgg-form-register",
          "form method=post",
          `form action=${registrationActionUrl}`,
          "elgg standard registration form observed"
        ]
      },
      extendedRegistration: {
        kind: "elgg_standard_registration_v1",
        registrationUrl,
        registrationActionUrl,
        publicProfileExampleUrl,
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
}

function phpBb3Analysis(domain: string) {
  return {
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: `https://${domain}/community/ucp.php?mode=register&sid=stale-session`,
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='new_password']", source: "detected" },
        passwordConfirmation: { selector: "input[name='password_confirm']", source: "detected" },
        username: { selector: "input[name='username']", source: "detected" }
      },
      submit: {
        selector: "input[name='submit']",
        evidence: [
          "form id=register",
          "form action=/community/ucp.php?mode=register&sid=dynamic-session"
        ]
      },
      requiredCheckboxes: [],
      blockers: []
    }
  };
}

function smfAnalysis(domain: string) {
  return {
    capabilities: {
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false
    },
    registrationMap: {
      version: 1,
      mode: "registration",
      registrationUrl: `https://${domain}/boards/index.php?action=signup;PHPSESSID=stale-session`,
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='passwrd1']", source: "detected" },
        passwordConfirmation: { selector: "input[name='passwrd2']", source: "detected" },
        username: { selector: "input[name='user']", source: "detected" }
      },
      submit: {
        selector: "input[name='regSubmit']",
        evidence: [
          "form id=registration",
          "form name=registration",
          "form action=/boards/index.php?action=signup2;PHPSESSID=dynamic-session"
        ]
      },
      requiredCheckboxes: [],
      blockers: []
    }
  };
}

function dleAnalysis(domain: string) {
  return {
    registrationMap: {
      version: 1,
      registrationUrl: `https://${domain}/index.php?do=register`,
      fields: {
        email: { selector: "input[name='email']", source: "detected" },
        password: { selector: "input[name='password1']", source: "detected" },
        passwordConfirmation: { selector: "input[name='password2']", source: "detected" },
        username: { selector: "input[name='name']", source: "detected" }
      },
      submit: {
        selector: "button[name='submit']",
        evidence: ["form id=registration", "form name=registration"]
      },
      discoveredEntryLinks: [
        { url: `https://${domain}/user/example/`, evidence: "linkbuilding_workbook_public_example" }
      ]
    }
  };
}

function legacyGenericExactAnalysis(options: {
  registrationMapEngine?: string;
  discoveryEngine?: string;
  preflightStatus?: string | null;
  pageTitle?: string;
} = {}) {
  return {
    ...(options.pageTitle ? { pageTitle: options.pageTitle } : {}),
    ...(options.preflightStatus === null ? {} : {
      learningPreflight: {
        version: 1,
        status: options.preflightStatus ?? "not_checked",
        checkedAt: "2026-07-17T00:00:00.000Z",
        reason: "legacy",
        signals: []
      }
    }),
    admission: {
      version: 1,
      registrationAdapter: "generic_exact_registration_v1"
    },
    registrationMap: {
      mode: "registration",
      ...(options.registrationMapEngine ? { engine: options.registrationMapEngine } : {}),
      registrationUrl: "https://legacy.example/register",
      fields: {
        email: { source: "detected", selector: "input[name='email']" },
        password: { source: "detected", selector: "input[name='password']" }
      },
      submit: { selector: "button#submit", evidence: ["form id=register"] }
    },
    ...(options.discoveryEngine ? { discoveryEngine: options.discoveryEngine } : {})
  };
}

describe("exact registration-family read-only preflight", () => {
  it("is explicit opt-in and keeps all bounded controls", () => {
    expect(readExactFamilyReadOnlyPreflightOptions({}, "/tmp/state.json")).toMatchObject({
      execute: false,
      selectionStage: "all",
      waveSize: 25,
      maxWaves: 20,
      waveConcurrency: 1,
      maxPoolSize: 5_000,
      resetCursor: false,
      statePath: "/tmp/state.json"
    });
    expect(readExactFamilyReadOnlyPreflightOptions({ EXACT_FAMILY_PREFLIGHT_EXECUTE: "1" }, "/tmp/state.json").execute).toBe(false);
    expect(readExactFamilyReadOnlyPreflightOptions({ EXACT_FAMILY_PREFLIGHT_EXECUTE: "true", EXACT_FAMILY_PREFLIGHT_STAGE: "2" }, "/tmp/state.json"))
      .toMatchObject({ execute: true, selectionStage: 2 });
    expect(() => readExactFamilyReadOnlyPreflightOptions({ EXACT_FAMILY_PREFLIGHT_STAGE: "5" }, "/tmp/state.json")).toThrow("all or an integer from 1 to 4");
    expect(() => readExactFamilyReadOnlyPreflightOptions({ EXACT_FAMILY_PREFLIGHT_WAVE_SIZE: "26" }, "/tmp/state.json")).toThrow("1 to 25");
    expect(() => readExactFamilyReadOnlyPreflightOptions({ EXACT_FAMILY_PREFLIGHT_WAVE_CONCURRENCY: "5" }, "/tmp/state.json")).toThrow("1 to 4");
  });

  it("selects only fully validated family contracts and refreshes legacy not_checked evidence", () => {
    const now = new Date("2026-07-17T00:00:00.000Z");
    const current = {
      version: 1,
      strategyVersion: 2,
      status: "viable",
      score: 80,
      checkedAt: now.toISOString(),
      reason: "fresh",
      signals: []
    };
    const legacyNotChecked = {
      learningPreflight: {
        version: 1,
        status: "not_checked",
        checkedAt: now.toISOString(),
        reason: "legacy",
        signals: []
      },
      ...wordpressAnalysis("legacy.example")
    };
    const malformed = wordpressAnalysis("malformed.example") as any;
    malformed.registrationMap.extendedRegistration.emailSelector = "input#other";
    const genericWordpress = { pageTitle: "WordPress community", registrationMap: { registrationUrl: "https://generic.example/wp-login.php?action=register" } };
    const blocked = wordpressAnalysis("blocked.example") as any;
    blocked.familyPreflight = { status: "blocked", expiresAt: new Date(now.getTime() + 60_000).toISOString() };

    const selected = selectExactFamilyReadOnlyPreflightCandidates([
      candidate("legacy", "legacy.example", legacyNotChecked),
      candidate("wp", "wp.example", wordpressAnalysis("wp.example")),
      candidate("bp", "bp.example", buddypressAnalysis("bp.example")),
      candidate("discourse", "discourse.example", discourseAnalysis("discourse.example")),
      candidate("phpbb", "phpbb.example", phpBb3Analysis("phpbb.example")),
      candidate("smf", "smf.example", smfAnalysis("smf.example")),
      candidate("dle", "dle.example", dleAnalysis("dle.example")),
      candidate("malformed", "malformed.example", malformed),
      candidate("generic", "generic.example", genericWordpress),
      candidate("fresh", "fresh.example", { ...wordpressAnalysis("fresh.example"), learningPreflight: current }),
      candidate("blocked", "blocked.example", blocked),
      candidate("cooldown", "cooldown.example", wordpressAnalysis("cooldown.example"), {
        site: { status: "candidate", disabledUntil: new Date(now.getTime() + 60_000) }
      }),
      candidate("not-added", "not-added.example", wordpressAnalysis("not-added.example"), { status: "manual_review" })
    ], "all", now);

    expect(selected.map((entry) => [entry.candidate.id, entry.family])).toEqual([
      ["dle", "datalife_engine"],
      ["bp", "buddypress"],
      ["discourse", "discourse"],
      ["legacy", "wordpress"],
      ["phpbb", "phpbb"],
      ["smf", "smf"],
      ["wp", "wordpress"]
    ]);
    expect(exactRegistrationFamilyFor(genericWordpress)).toBeNull();
    expect(exactRegistrationFamilyFor(malformed)).toBeNull();

    const testing = candidate("testing", "testing.example", wordpressAnalysis("testing.example"), { status: "testing" });
    expect(selectExactFamilyReadOnlyPreflightCandidates([testing], "all", now)).toEqual([]);
    expect(selectExactFamilyReadOnlyPreflightCandidates([testing], "all", now, { allowTestingStatus: true })).toHaveLength(1);
  });

  it("sends a proven Elgg contract to GET-only family preflight", () => {
    const analysis = elggAnalysis("elgg.example");
    const selected = selectExactFamilyReadOnlyPreflightCandidates([
      candidate("elgg", "elgg.example", analysis)
    ], "all", new Date("2026-07-17T00:00:00.000Z"));

    expect(exactRegistrationFamilyFor(analysis)).toBe("elgg");
    expect(selected.map((entry) => [entry.candidate.id, entry.family])).toEqual([["elgg", "elgg"]]);
  });

  it("rechecks a newly exact adapter when only foreign sibling domains caused the old family block", () => {
    const now = new Date("2026-07-17T00:00:00.000Z");
    const foreignBlock = phpBb3Analysis("foreign-block.example") as any;
    foreignBlock.capabilities.captchaDetected = true;
    foreignBlock.registrationMap.submit.selector = "input[name='refresh_vc']";
    foreignBlock.registrationMap.submit.evidence.push("Visual confirmation confirm_code mode=confirm");
    foreignBlock.familyPreflight = {
      status: "blocked",
      reasonCode: "preflight_terminal",
      expiresAt: "2026-08-01T00:00:00.000Z",
      sourceDomains: ["different-failed-board.example"]
    };

    const ownBlock = structuredClone(foreignBlock);
    ownBlock.familyPreflight.sourceDomains = ["own-block.example"];

    const selected = selectExactFamilyReadOnlyPreflightCandidates([
      candidate("foreign-block", "foreign-block.example", foreignBlock),
      candidate("own-block", "own-block.example", ownBlock)
    ], "all", now);

    expect(selected.map((entry) => [entry.candidate.id, entry.family])).toEqual([
      ["foreign-block", "phpbb"]
    ]);
  });

  it("admits the 25/11/1 legacy generic-exact model only with unambiguous observed family evidence", () => {
    const wordpress = Array.from({ length: 25 }, (_, index) => candidate(
      `wp-${index}`,
      `wp-${index}.example`,
      legacyGenericExactAnalysis(),
      { discoveryCandidates: [{ engine: "wordpress" }] }
    ));
    const buddypress = Array.from({ length: 11 }, (_, index) => candidate(
      `bp-${index}`,
      `bp-${index}.example`,
      legacyGenericExactAnalysis({ registrationMapEngine: "BuddyPress" })
    ));
    const discourse = [candidate(
      "discourse-0",
      "discourse-0.example",
      legacyGenericExactAnalysis(),
      { discoveryCandidates: [{ engine: "Discourse" }] }
    )];
    const phpBb = [candidate(
      "phpbb-0",
      "phpbb-0.example",
      legacyGenericExactAnalysis(),
      { discoveryCandidates: [{ engine: "phpBB" }] }
    )];
    const smf = [candidate(
      "smf-0",
      "smf-0.example",
      legacyGenericExactAnalysis({ discoveryEngine: "SMF" })
    )];
    const dle = [candidate(
      "dle-0",
      "dle-0.example",
      legacyGenericExactAnalysis({ registrationMapEngine: "DLE" })
    )];
    const xenforo = [candidate(
      "xenforo-0",
      "xenforo-0.example",
      legacyGenericExactAnalysis(),
      { discoveryCandidates: [{ engine: "XenForo" }] }
    )];
    const missingLegacyPreflight = candidate(
      "wp-missing-preflight",
      "wp-missing-preflight.example",
      legacyGenericExactAnalysis({ preflightStatus: null }),
      { discoveryCandidates: [{ engine: "WordPress" }] }
    );
    const blockedMissingLegacyPreflight = candidate(
      "wp-blocked-missing-preflight",
      "wp-blocked-missing-preflight.example",
      {
        ...legacyGenericExactAnalysis({ preflightStatus: null }),
        familyPreflight: {
          status: "blocked",
          reasonCode: "preflight_terminal",
          expiresAt: "2026-08-01T00:00:00.000Z"
        }
      },
      { discoveryCandidates: [{ engine: "WordPress" }] }
    );
    const labelsOnly = candidate(
      "labels-only",
      "labels-only.example",
      legacyGenericExactAnalysis({ pageTitle: "WordPress Discourse BuddyPress" })
    );
    const wrongPreflight = candidate(
      "wrong-preflight",
      "wrong-preflight.example",
      legacyGenericExactAnalysis({ discoveryEngine: "wordpress", preflightStatus: "viable" })
    );
    const conflicting = candidate(
      "conflicting",
      "conflicting.example",
      legacyGenericExactAnalysis({ registrationMapEngine: "wordpress", discoveryEngine: "discourse" })
    );

    const selected = selectExactFamilyReadOnlyPreflightCandidates(
      [...wordpress, ...buddypress, ...discourse, ...phpBb, ...smf, ...dle, ...xenforo, missingLegacyPreflight, blockedMissingLegacyPreflight, labelsOnly, wrongPreflight, conflicting],
      "all",
      new Date("2026-07-17T00:01:00.000Z")
    );

    expect(selected).toHaveLength(43);
    expect(selected.reduce((counts, entry) => {
      counts[entry.family] += 1;
      return counts;
    }, {
      wordpress: 0,
      buddypress: 0,
      discourse: 0,
      nodebb: 0,
      phpbb: 0,
      phpbb2: 0,
      smf: 0,
      datalife_engine: 0,
      xenforo: 0,
      elgg: 0
    })).toMatchObject({
      wordpress: 27,
      buddypress: 11,
      discourse: 1,
      phpbb: 1,
      smf: 1,
      datalife_engine: 1,
      xenforo: 1
    });
    expect(legacyGenericExactFamilyFor(labelsOnly)).toBeNull();
    expect(legacyGenericExactFamilyFor(wrongPreflight)).toBeNull();
    expect(legacyGenericExactFamilyFor(conflicting)).toBeNull();
    expect(legacyGenericExactFamilyFor(missingLegacyPreflight)).toBe("wordpress");
  });

  it("uses stage-bound waves and resumable cursors without mixing endpoint stages", () => {
    const profileScenario = { status: "candidate", schema: { placementRecipe: { placementType: "profile" } } };
    const rows = [
      candidate("four", "four.example", wordpressAnalysis("four.example")),
      candidate("three", "three.example", discourseAnalysis("three.example"), {
        scenario: { status: "candidate", schema: { placementRecipe: { placementType: "content" } } }
      }),
      candidate("two-a", "a.example", wordpressAnalysis("a.example"), { scenario: profileScenario }),
      candidate("two-b", "b.example", buddypressAnalysis("b.example"), { scenario: profileScenario }),
      candidate("duplicate", "www.a.example", wordpressAnalysis("www.a.example"), { scenario: profileScenario })
    ];
    const first = planExactFamilyReadOnlyPreflight(rows, { selectionStage: "all", waveSize: 2, maxWaves: 2 });

    expect(first.selectedCandidates).toBe(4);
    expect(first.selectedFamilies).toMatchObject({ wordpress: 2, buddypress: 1, discourse: 1 });
    expect(first.waves.map((wave) => ({ stage: wave.stage, candidateIds: wave.candidateIds }))).toEqual([
      { stage: 2, candidateIds: ["two-a", "two-b"] },
      { stage: 3, candidateIds: ["three"] }
    ]);
    expect(first.remainingAfterPlan).toBe(1);

    const resumed = planExactFamilyReadOnlyPreflight(rows, {
      selectionStage: "all",
      waveSize: 2,
      maxWaves: 2,
      cursor: first.nextCursor ?? undefined
    });
    expect(resumed.waves.map((wave) => ({ stage: wave.stage, candidateIds: wave.candidateIds }))).toEqual([
      { stage: 4, candidateIds: ["four"] }
    ]);
    expect(resumed.completeAfterPlan).toBe(true);
  });

  it("binds cursor state to the chosen stage selection and produces only preflight input", () => {
    const cursor = encodeExactFamilyReadOnlyPreflightCursor({
      version: 1,
      selectionStage: "all",
      stage: 2,
      afterDomain: "www.example.com",
      afterId: "candidate-1"
    });
    expect(decodeExactFamilyReadOnlyPreflightCursor(cursor, "all")).toEqual({
      version: 1,
      selectionStage: "all",
      stage: 2,
      afterDomain: "example.com",
      afterId: "candidate-1"
    });
    expect(() => decodeExactFamilyReadOnlyPreflightCursor(cursor, 2)).toThrow("different stage selection");

    const request = buildExactFamilyReadOnlyPreflightRequest({
      index: 1,
      stage: 2,
      candidateIds: ["one", "two"],
      families: {
        wordpress: 1,
        buddypress: 1,
        discourse: 0,
        nodebb: 0,
        phpbb: 0,
        phpbb2: 0,
        smf: 0,
        datalife_engine: 0,
        xenforo: 0,
        elgg: 0
      },
      first: { version: 1, selectionStage: "all", stage: 2, afterDomain: "one.example", afterId: "one" },
      last: { version: 1, selectionStage: "all", stage: 2, afterDomain: "two.example", afterId: "two" }
    });
    expect(request).toEqual({ stage: 2, limit: 2, candidateIds: ["one", "two"], exactFamilyReadOnly: true });
    expect(JSON.stringify(request)).not.toMatch(/registration|captcha|mapping|placement|queue|force/i);
  });

  it("keeps resumable state aggregate-only", () => {
    const cursor = encodeExactFamilyReadOnlyPreflightCursor({
      version: 1,
      selectionStage: 2,
      stage: 2,
      afterDomain: "two.example",
      afterId: "two"
    });
    const state = advanceExactFamilyReadOnlyPreflightState({
      previous: {
        version: 1,
        selectionStage: 2,
        cursor,
        processedCandidates: 25,
        checkedCandidates: 20,
        completedWaves: 1,
        counts: { viable: 20 },
        reasons: { "Fresh form observed": 20 },
        familyBlocks: {},
        proxyFallback: { attempted: 2, improved: 1 },
        completed: false,
        updatedAt: "2026-07-16T00:00:00.000Z"
      },
      selectionStage: 2,
      cursor,
      processedThisRun: 2,
      completedWavesThisRun: 1,
      summary: {
        checked: 1,
        counts: { viable: 1 },
        reasons: { "Fresh form observed": 1 },
        familyBlocks: {},
        proxyFallback: { attempted: 0, improved: 0 }
      },
      completed: false,
      updatedAt: "2026-07-17T00:00:00.000Z"
    });
    expect(state).toMatchObject({ processedCandidates: 27, checkedCandidates: 21, completedWaves: 2, counts: { viable: 21 } });
    expect(JSON.stringify(state)).not.toMatch(/candidateIds|password|secret/i);
  });
});
