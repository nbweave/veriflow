import { describe, expect, it, vi } from "vitest";
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "8.8.8.8" }]) }));
import {
  buildPinnedPublicRequestOptions,
  getCandidatePublicExamplePreflightOutcome,
  getCandidatePublicExamplePreflightReasons
} from "./site-candidate-public-example-preflight";

describe("candidate public example preflight", () => {
  it("pins the transport to the validated IP while preserving HTTPS Host and SNI", () => {
    const options = buildPinnedPublicRequestOptions(new URL("https://public.example:8443/profile/a?x=1"), "93.184.216.34");
    expect(options).toMatchObject({
      protocol: "https:",
      hostname: "93.184.216.34",
      port: "8443",
      path: "/profile/a?x=1",
      servername: "public.example",
      headers: { host: "public.example:8443" }
    });
    expect(options).not.toHaveProperty("lookup");
  });

  it("accepts a live read-blog example that keeps its public route", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/read-blog/42", 200));

    await expect(getCandidatePublicExamplePreflightReasons(candidate(), { fetchImpl })).resolves.toEqual([]);
  });

  it("returns timestamped fresh route evidence for the family census", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => String(url).endsWith("/robots.txt")
      ? response("https://social.example/robots.txt", 200, "User-agent: *\nAllow: /")
      : response("https://social.example/read-blog/42", 200));

    const outcome = await getCandidatePublicExamplePreflightOutcome(candidate(), { fetchImpl: fetchImpl as typeof fetch });
    expect(outcome.blockingReasons).toEqual([]);
    expect(outcome.liveEvidence).toEqual([
      expect.objectContaining({
        requestedUrl: "https://social.example/read-blog/42",
        finalUrl: "https://social.example/read-blog/42",
        routePreserved: true,
        publicLinkClass: "strict_dofollow",
        externalLinkObserved: true,
        strictExternalLinkObserved: true,
        robotsAllowed: true,
        checkedAt: expect.any(String)
      })
    ]);
  });

  it("blocks a workbook example that redirects to the welcome page", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/welcome", 200));

    await expect(getCandidatePublicExamplePreflightReasons(candidate(), { fetchImpl })).resolves.toEqual([
      "network_preflight:public_example_redirected:social.example"
    ]);
  });

  it("blocks a workbook example that no longer exists", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/read-blog/42", 404));

    await expect(getCandidatePublicExamplePreflightReasons(candidate(), { fetchImpl })).resolves.toEqual([
      "network_preflight:public_example_http_404:social.example"
    ]);
  });

  it("accepts a live public profile example for an unrelated placement family", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 200));
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    await expect(getCandidatePublicExamplePreflightReasons(input, { fetchImpl })).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("blocks a profile example that now redirects to login", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/login", 200));
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    await expect(getCandidatePublicExamplePreflightReasons(input, { fetchImpl })).resolves.toEqual([
      "network_preflight:public_example_redirected:social.example"
    ]);
  });

  it("blocks a profile example that now returns an access error", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 401));
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    await expect(getCandidatePublicExamplePreflightReasons(input, { fetchImpl })).resolves.toEqual([
      "network_preflight:public_example_http_401:social.example"
    ]);
  });

  it("blocks a public profile with no external placement link", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 200, '<a href="https://facebook.com/social">Social</a>'));
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    await expect(getCandidatePublicExamplePreflightReasons(input, { fetchImpl })).resolves.toEqual([
      "network_preflight:public_example_link_missing:social.example"
    ]);
  });

  it("accepts a public profile whose external links are nofollow as placement-only", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/robots.txt")
        ? response("https://social.example/robots.txt", 200, "User-agent: *\nAllow: /")
        : response("https://social.example/users/alice", 200, '<a href="https://target.example/placement" rel="noopener nofollow">Placement</a>')
    );
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    const outcome = await getCandidatePublicExamplePreflightOutcome(input, { fetchImpl: fetchImpl as typeof fetch });
    expect(outcome.blockingReasons).toEqual([]);
    expect(outcome.liveEvidence).toEqual([expect.objectContaining({
      publicLinkClass: "public_nofollow",
      externalLinkObserved: true,
      strictExternalLinkObserved: false,
      robotsAllowed: true
    })]);
  });

  it("accepts a public profile with a noindex meta directive as placement-only", async () => {
    const fetchImpl = vi.fn(async () => response(
      "https://social.example/users/alice",
      200,
      '<meta name="robots" content="noindex,follow"><a href="https://target.example/placement">Placement</a>'
    ));
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    const outcome = await getCandidatePublicExamplePreflightOutcome(input, { fetchImpl });
    expect(outcome.blockingReasons).toEqual([]);
    expect(outcome.liveEvidence).toEqual([expect.objectContaining({
      publicLinkClass: "non_indexable",
      externalLinkObserved: true
    })]);
  });

  it("accepts a public profile path disallowed by robots.txt as non-indexable", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/robots.txt")
        ? response("https://social.example/robots.txt", 200, "User-agent: *\nDisallow: /users/\nAllow: /users/public-help")
        : response("https://social.example/users/alice", 200)
    );
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    const outcome = await getCandidatePublicExamplePreflightOutcome(input, { fetchImpl: fetchImpl as typeof fetch });
    expect(outcome.blockingReasons).toEqual([]);
    expect(outcome.liveEvidence).toEqual([expect.objectContaining({
      publicLinkClass: "non_indexable",
      externalLinkObserved: true,
      robotsAllowed: false
    })]);
  });

  it("honors a more specific robots allow rule", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).endsWith("/robots.txt")
        ? response("https://social.example/robots.txt", 200, "User-agent: *\nDisallow: /users/\nAllow: /users/alice")
        : response("https://social.example/users/alice", 200)
    );
    const input = candidate();
    input.draftSchema.placementRecipe.fingerprint = "buddypress:profile:email_password";
    input.draftSchema.noLegacyTemplateWorkbookExampleUrls = ["https://social.example/users/alice"];

    await expect(getCandidatePublicExamplePreflightReasons(input, { fetchImpl: fetchImpl as typeof fetch })).resolves.toEqual([]);
  });

  it("uses workbook evidence inherited by the queue instead of an empty rescanned draft", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 401));
    const input = {
      ...candidate(),
      draftSchema: {
        kind: "playwright_steps",
        placementRecipe: { fingerprint: "buddypress:profile:email_password" },
        steps: []
      },
      resolvedSchema: {
        kind: "playwright_steps",
        noLegacyTemplateWorkbookExampleUrls: ["https://social.example/users/alice"],
        placementRecipe: { fingerprint: "buddypress:profile:email_password" },
        steps: []
      }
    };

    await expect(getCandidatePublicExamplePreflightReasons(input, { fetchImpl })).resolves.toEqual([
      "network_preflight:public_example_http_401:social.example"
    ]);
  });

  it("keeps a missing historical example as a warning when an explicit instruction route exists", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 404));
    const input = candidate();
    input.draftSchema.placementRecipe = {
      fingerprint: "workbook_instruction:profile",
      registrationUrls: ["https://social.example/signup"],
      editUrls: ["https://social.example/settings/profile"]
    };
    input.analysis = {
      workbookInstructionEvidence: {
        actionable: true,
        exactRouteReady: true,
        confidence: 0.92,
        blockers: [],
        registrationUrls: ["https://social.example/signup"],
        editUrls: ["https://social.example/settings/profile"]
      }
    };

    await expect(getCandidatePublicExamplePreflightOutcome(input, { fetchImpl })).resolves.toEqual({
      blockingReasons: [],
      historicalWarnings: ["network_preflight:public_example_http_404:social.example"],
      liveEvidence: []
    });
    await expect(getCandidatePublicExamplePreflightReasons(input, { fetchImpl })).resolves.toEqual([]);
  });

  it("keeps a failed public example blocking for confidence-only instruction evidence", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 404));
    const input = candidate();
    input.draftSchema.placementRecipe = {
      fingerprint: "workbook_instruction:profile",
      registrationUrls: ["https://social.example/signup"]
    };
    input.analysis = {
      workbookInstructionEvidence: {
        actionable: true,
        exactRouteReady: false,
        confidence: 0.93,
        blockers: [],
        registrationUrls: ["https://social.example/signup"]
      }
    };

    await expect(getCandidatePublicExamplePreflightOutcome(input, { fetchImpl })).resolves.toEqual({
      blockingReasons: ["network_preflight:public_example_http_404:social.example"],
      historicalWarnings: [],
      liveEvidence: []
    });
  });

  it("requires exact evidence and the current workbook recipe to share a route", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 404));
    const input = candidate();
    input.draftSchema.placementRecipe = {
      fingerprint: "workbook_instruction:profile",
      registrationUrls: ["https://social.example/different-signup"]
    };
    input.analysis = {
      workbookInstructionEvidence: {
        actionable: true,
        exactRouteReady: true,
        confidence: 0.93,
        blockers: [],
        registrationUrls: ["https://social.example/signup"]
      }
    };

    await expect(getCandidatePublicExamplePreflightOutcome(input, { fetchImpl })).resolves.toEqual({
      blockingReasons: ["network_preflight:public_example_http_404:social.example"],
      historicalWarnings: [],
      liveEvidence: []
    });
  });

  it("does not accept matching registration with a different destination route", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 404));
    const input = candidate();
    input.draftSchema.placementRecipe = {
      fingerprint: "workbook_instruction:profile",
      registrationUrls: ["https://social.example/signup"],
      editUrls: ["https://social.example/different-profile"]
    };
    input.analysis = {
      workbookInstructionEvidence: {
        actionable: true,
        exactRouteReady: true,
        confidence: 0.93,
        blockers: [],
        registrationUrls: ["https://social.example/signup"],
        editUrls: ["https://social.example/settings/profile"]
      }
    };

    await expect(getCandidatePublicExamplePreflightOutcome(input, { fetchImpl })).resolves.toEqual({
      blockingReasons: ["network_preflight:public_example_http_404:social.example"],
      historicalWarnings: [],
      liveEvidence: []
    });
  });

  it("does not trust a low-confidence self-contained exact recipe without evidence", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 404));
    const input = candidate();
    input.draftSchema.placementRecipe = {
      fingerprint: "workbook_instruction:profile",
      exactRouteReady: true,
      confidence: 0.5,
      registrationUrls: ["https://social.example/signup"],
      editUrls: ["https://social.example/settings/profile"]
    };

    await expect(getCandidatePublicExamplePreflightOutcome(input, { fetchImpl })).resolves.toEqual({
      blockingReasons: ["network_preflight:public_example_http_404:social.example"],
      historicalWarnings: [],
      liveEvidence: []
    });
  });

  it("does not fall back to a stale exact draft when the resolved schema is generic", async () => {
    const fetchImpl = vi.fn(async () => response("https://social.example/users/alice", 404));
    const input = {
      ...candidate(),
      analysis: {
        workbookInstructionEvidence: {
          actionable: true,
          exactRouteReady: true,
          confidence: 0.93,
          blockers: [],
          registrationUrls: ["https://social.example/signup"]
        }
      },
      resolvedSchema: {
        noLegacyTemplateWorkbookExampleUrls: ["https://social.example/users/alice"],
        placementRecipe: { fingerprint: "generic:profile" }
      },
      draftSchema: {
        kind: "playwright_steps",
        noLegacyTemplateWorkbookExampleUrls: ["https://social.example/users/alice"],
        placementRecipe: {
          fingerprint: "workbook_instruction:profile",
          registrationUrls: ["https://social.example/signup"]
        },
        steps: []
      }
    };

    await expect(getCandidatePublicExamplePreflightOutcome(input, { fetchImpl })).resolves.toEqual({
      blockingReasons: ["network_preflight:public_example_http_404:social.example"],
      historicalWarnings: [],
      liveEvidence: []
    });
  });

  it("blocks a redirect hop before a request can reach a private address", async () => {
    const fetchImpl = vi.fn(async () => new Response("", {
      status: 302,
      headers: { location: "http://127.0.0.1/internal" }
    }));
    const assertPublicUrl = vi.fn(async (url: string) => {
      if (new URL(url).hostname === "127.0.0.1") throw new Error("private");
      return new URL(url);
    });

    await expect(getCandidatePublicExamplePreflightOutcome(candidate(), {
      fetchImpl: fetchImpl as typeof fetch,
      assertPublicUrl
    })).resolves.toEqual({
      blockingReasons: ["network_preflight:public_example_unreachable:social.example"],
      historicalWarnings: [],
      liveEvidence: []
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(assertPublicUrl).toHaveBeenCalledWith("http://127.0.0.1/internal");
  });

  it("does not mark robots as allowed when robots.txt redirects to a private address", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => String(url).endsWith("/robots.txt")
      ? new Response("", { status: 302, headers: { location: "http://127.0.0.1/robots.txt" } })
      : response("https://social.example/read-blog/42", 200));
    const assertPublicUrl = vi.fn(async (url: string) => {
      if (new URL(url).hostname === "127.0.0.1") throw new Error("private");
      return new URL(url);
    });

    await expect(getCandidatePublicExamplePreflightOutcome(candidate(), {
      fetchImpl: fetchImpl as typeof fetch,
      assertPublicUrl
    })).resolves.toEqual({
      blockingReasons: ["network_preflight:public_example_robots_unavailable:social.example"],
      historicalWarnings: [],
      liveEvidence: []
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("records an exact phpBB3 login redirect from anonymous GET-only profile preflight", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("manual");
      if (String(url).includes("mode=viewprofile")) {
        return new Response("", { status: 302, headers: { location: "/ucp.php?mode=login" } });
      }
      return response("https://forum.example/ucp.php?mode=login", 200, '<form id="login">Login</form>');
    });

    const outcome = await getCandidatePublicExamplePreflightOutcome(exactForumCandidate(
      "phpbb3_standard_v1",
      "https://forum.example/memberlist.php?mode=viewprofile&u=42"
    ), { fetchImpl: fetchImpl as typeof fetch });

    expect(outcome.anonymousForumPublicProfilePreflight).toMatchObject({
      version: 1,
      family: "phpbb3",
      status: "login_wall",
      requestedUrl: "https://forum.example/memberlist.php?mode=viewprofile&u=42",
      finalUrl: "https://forum.example/ucp.php?mode=login",
      httpStatus: 200
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("records public SMF profile evidence even when the old profile has no external link", async () => {
    const fetchImpl = vi.fn(async () => response(
      "https://forum.example/index.php?action=profile;u=42",
      200,
      '<div id="profileview"><h2>Member profile</h2></div>'
    ));

    const outcome = await getCandidatePublicExamplePreflightOutcome(exactForumCandidate(
      "smf_standard_v1",
      "https://forum.example/index.php?action=profile;u=42"
    ), { fetchImpl });

    expect(outcome.anonymousForumPublicProfilePreflight).toMatchObject({
      family: "smf",
      status: "public",
      httpStatus: 200
    });
    expect(outcome.liveEvidence).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not return persistable ready evidence when an exact NodeBB profile redirects cross-origin", async () => {
    const requestedUrl = "https://forum.example/user/alice";
    const finalUrl = "https://evil.example/user/alice";
    const perfectNodebbProfile = `
      <body class="page-user page-user-alice page-status-200">
        <div class="user-info" data-uid="42"></div>
        <script id="ajaxify-data" type="application/json">{"template":{"name":"account/profile"}}</script>
        <script defer src="/assets/nodebb.min.js?v=1"></script>
      </body>`;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === requestedUrl) {
        const redirect = new Response("", { status: 302, headers: { location: finalUrl } });
        Object.defineProperty(redirect, "url", { value: requestedUrl });
        return redirect;
      }
      return response(finalUrl, 200, perfectNodebbProfile);
    });

    const outcome = await getCandidatePublicExamplePreflightOutcome(
      exactForumCandidate("nodebb_standard_registration_v1", requestedUrl),
      { fetchImpl: fetchImpl as typeof fetch, assertPublicUrl: vi.fn().mockResolvedValue(undefined) }
    );

    expect(outcome.blockingReasons).toEqual(["network_preflight:public_example_redirected:evil.example"]);
    expect(outcome.liveEvidence).toEqual([]);
    expect(outcome.anonymousForumPublicProfilePreflight).toMatchObject({
      family: "nodebb",
      status: "inconclusive",
      requestedUrl,
      finalUrl,
      reason: expect.stringContaining("redirected across origins")
    });
  });

  it("fails closed without spending a request when an exact forum candidate has no public profile URL", async () => {
    const fetchImpl = vi.fn();
    const input = exactForumCandidate("phpbb3_standard_v1", undefined);

    const outcome = await getCandidatePublicExamplePreflightOutcome(input, { fetchImpl: fetchImpl as typeof fetch });

    expect(outcome.anonymousForumPublicProfilePreflight).toMatchObject({
      family: "phpbb3",
      status: "missing_example",
      reason: expect.stringContaining("No exact anonymous phpbb3 public-profile URL")
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

function candidate(): {
  domain: string;
  analysis: unknown;
  draftSchema: {
    kind: string;
    noLegacyTemplateWorkbookExampleUrls: string[];
    placementRecipe: Record<string, unknown>;
    steps: unknown[];
  };
} {
  return {
    domain: "social.example",
    analysis: undefined as unknown,
    draftSchema: {
      kind: "playwright_steps",
      noLegacyTemplateWorkbookExampleUrls: ["https://social.example/read-blog/42"],
      placementRecipe: { fingerprint: "read_blog_family:content", registrationUrls: [] as string[] },
      steps: []
    }
  };
}

function response(url: string, status: number, body = '<a href="https://target.example/placement">Placement</a>') {
  const result = new Response(body, { status });
  Object.defineProperty(result, "url", { value: url });
  return result;
}

function exactForumCandidate(registrationAdapter: string, profileUrl: string | undefined) {
  return {
    domain: "forum.example",
    analysis: { admission: { registrationAdapter } },
    draftSchema: {
      kind: "playwright_steps",
      noLegacyTemplateWorkbookExampleUrls: profileUrl ? [profileUrl] : [],
      placementRecipe: { fingerprint: `${registrationAdapter}:profile`, registrationUrls: [] as string[] },
      steps: []
    }
  };
}
