import { describe, expect, it, vi } from "vitest";
import { DiscoveryCandidateStatus } from "@prisma/client";
import { DiscoveryService } from "./discovery.service";
import { gatePublicRegistrationIntakeRoute } from "./public-registration-intake-route-gate";

describe("public-registration intake route gate", () => {
  it.each([
    ["https://community.example/register", "path_register"],
    ["https://community.example/account/register/", "path_register"],
    ["https://community.example/signup", "path_signup"],
    ["https://community.example/register.php", "register_php"],
    ["https://community.example/wp-signup.php", "wp_signup_php"],
    ["https://community.example/wp-login.php?action=register", "wp_login_action_register"],
    ["https://community.example/ucp.php?mode=register", "phpbb_mode_register"],
    ["https://community.example/profile.php?mode=register", "phpbb_mode_register"],
    ["https://community.example/member.php?action=register", "mybb_action_register"],
    ["https://community.example/member.php?mod=register", "discuz_mod_register"],
    ["https://community.example/index.php?action=register", "front_controller_action_register"],
    ["https://community.example/index.php?do=register", "front_controller_do_register"]
  ])("accepts exact reusable registration route %s", (url, signature) => {
    expect(gatePublicRegistrationIntakeRoute(url)).toEqual({ accepted: true, reason: null, signature });
  });

  it.each([
    ["https://community.example/t/registration-help/32", "public_registration_content_route"],
    ["https://community.example/forums/topic/how-to-register", "public_registration_content_route"],
    ["https://community.example/blog/register", "public_registration_content_route"],
    ["https://community.example/docs/register", "public_registration_content_route"],
    ["https://community.example/download/register", "public_registration_content_route"],
    ["https://community.example/templates/register", "public_registration_content_route"],
    ["https://community.example/product/register", "public_registration_content_route"],
    ["https://community.example/checkout/register", "public_registration_content_route"],
    ["https://community.example/?s=register", "public_registration_content_route"],
    ["https://community.example/index.php?topic=how-to-register", "public_registration_content_route"],
    ["https://community.example/u/alice", "public_registration_profile_first_route"],
    ["https://community.example/members/alice", "public_registration_profile_first_route"],
    ["https://community.example/memberlist.php?mode=viewprofile&u=1", "public_registration_profile_first_route"],
    ["https://community.example/home.php?mod=space&uid=1", "public_registration_profile_first_route"],
    ["https://community.example/profile.php?uid=1", "public_registration_profile_first_route"],
    ["https://community.example/sign-up", "public_registration_missing_exact_route_signature"],
    ["https://community.example/join", "public_registration_missing_exact_route_signature"],
    ["https://community.example/wp-login.php?action=lostpassword", "public_registration_missing_exact_route_signature"],
    ["https://community.example/members/login", "public_registration_profile_first_route"]
  ])("rejects non-registration result %s", (url, reason) => {
    expect(gatePublicRegistrationIntakeRoute(url)).toEqual({ accepted: false, reason, signature: null });
  });

  it("keeps exact action/do=register front-controller signatures after content and profile rejection", () => {
    expect(gatePublicRegistrationIntakeRoute("https://community.example/article.php?action=register")).toEqual({
      accepted: false,
      reason: "public_registration_content_route",
      signature: null
    });
    expect(gatePublicRegistrationIntakeRoute("https://community.example/anything.php?action=register")).toEqual({
      accepted: true,
      reason: null,
      signature: "front_controller_action_register"
    });
  });

  it("rejects a public-expansion content hit before a fetch or intake can occur", async () => {
    const upsert = vi.fn().mockResolvedValue({ id: "candidate-1" });
    const fetchAndAssessCandidate = vi.fn();
    const service = new DiscoveryService(
      { discoveryCandidate: { upsert } } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    (service as unknown as { isRunCancelled: () => Promise<boolean> }).isRunCancelled = async () => false;
    (service as unknown as { fetchAndAssessCandidate: unknown }).fetchAndAssessCandidate = fetchAndAssessCandidate;

    await (service as unknown as {
      processCollectedUrls: (
        runId: string,
        projectId: string | null,
        urls: Array<{ url: string; source: string }>,
        limits: Record<string, unknown>,
        respectRobots: boolean,
        strictPublicRegistrationRoutes: boolean
      ) => Promise<void>;
    }).processCollectedUrls(
      "run-1",
      null,
      [{ url: "https://community.example/topic/how-to-register", source: "serper" }],
      {
        maxUrls: 100,
        maxDomains: 100,
        maxQueries: 1,
        serpResultsPerQuery: 10,
        serpPage: 1,
        fetchTimeoutMs: 8000,
        allowMultiplePagesPerDomain: false,
        ahrefsLimit: 0
      },
      true,
      true
    );

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        status: DiscoveryCandidateStatus.technical_rejected,
        stage: "public_registration_route_gate",
        rejectionReason: "public_registration_content_route"
      })
    }));
    expect(fetchAndAssessCandidate).not.toHaveBeenCalled();
  });

  it("keeps the same gate at direct candidate acceptance", async () => {
    const update = vi.fn().mockResolvedValue({ id: "candidate-1", status: DiscoveryCandidateStatus.technical_rejected });
    const createSiteCandidateBatch = vi.fn();
    const discoveryCandidate = {
      findUnique: vi.fn().mockResolvedValue({
        id: "candidate-1",
        runId: "run-1",
        status: DiscoveryCandidateStatus.technical_passed,
        normalizedUrl: "https://community.example/topic/how-to-register",
        run: { filters: { purpose: "public_registration_expansion" } }
      }),
      update,
      findMany: vi.fn().mockResolvedValue([{ status: DiscoveryCandidateStatus.technical_rejected, source: "serper", rejectionReason: "public_registration_content_route" }])
    };
    const discoveryRun = {
      findUnique: vi.fn().mockResolvedValue({ stats: {} }),
      update: vi.fn().mockResolvedValue({})
    };
    const transaction = { $executeRaw: vi.fn().mockResolvedValue(1), discoveryCandidate, discoveryRun };
    const service = new DiscoveryService(
      {
        discoveryCandidate,
        discoveryRun,
        $transaction: vi.fn((callback) => callback(transaction))
      } as never,
      { createSiteCandidateBatch } as never,
      {} as never,
      {} as never,
      {} as never
    );

    await service.acceptCandidate("candidate-1");

    expect(update).toHaveBeenCalledWith({
      where: { id: "candidate-1" },
      data: {
        status: DiscoveryCandidateStatus.technical_rejected,
        stage: "public_registration_route_gate",
        rejectionReason: "public_registration_content_route"
      }
    });
    expect(createSiteCandidateBatch).not.toHaveBeenCalled();
  });
});
