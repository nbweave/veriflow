import { describe, expect, it, vi } from "vitest";
import { recordConfirmedScenarioPatternSuccess, withScenarioFamilyIdentity } from "./scenario-pattern-promotion";

describe("scenario pattern promotion", () => {
  it("stores the authoritative family identity in the executable recipe", () => {
    expect(withScenarioFamilyIdentity(
      { version: 2, placementType: "unknown", fingerprint: "old", source: "ai" },
      { fingerprint: "phpbb:profile:email_password", placementType: "profile" }
    )).toMatchObject({ fingerprint: "phpbb:profile:email_password", placementType: "profile" });
  });

  it("does not upsert a pattern without a confirmed successful placement row", async () => {
    const upsert = vi.fn();
    const tx = {
      $executeRaw: vi.fn(),
      job: { findUnique: vi.fn().mockResolvedValue({ id: "job-one.example", siteId: "site-one.example", status: "succeeded", site: { domain: "one.example" }, placement: null }) },
      scenarioPattern: { upsert },
      learningAttempt: { update: vi.fn() }
    };

    const result = await recordConfirmedScenarioPatternSuccess(tx as never, input("one.example"));

    expect(result).toEqual({ confirmed: false, reason: "Successful placement row is missing" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("rejects blocked evidence before pattern lookup", async () => {
    const tx = {
      job: { findUnique: vi.fn() },
      scenarioPattern: { upsert: vi.fn() }
    };

    const result = await recordConfirmedScenarioPatternSuccess(tx as never, { ...input("one.example"), publicLinkClass: "blocked" });

    expect(result).toEqual({ confirmed: false, reason: "Public placement verification did not prove a usable public link" });
    expect(tx.job.findUnique).not.toHaveBeenCalled();
    expect(tx.scenarioPattern.upsert).not.toHaveBeenCalled();
  });

  it("records a confirmed nofollow family when the placement row matches", async () => {
    const pattern = {
      id: "pattern-nofollow",
      fingerprint: "phpbb:profile:email_password",
      placementType: "profile",
      status: "learning",
      successCount: 0,
      successfulDomains: [] as string[]
    };
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      job: { findUnique: vi.fn().mockResolvedValue({
        id: "job-one.example",
        siteId: "site-one.example",
        status: "succeeded",
        site: { domain: "one.example" },
        placement: { jobId: "job-one.example", siteId: "site-one.example", status: "succeeded", placedUrl: "https://placed.example/profile", publicLinkClass: "public_nofollow" }
      }) },
      scenarioPattern: {
        upsert: vi.fn().mockResolvedValue(pattern),
        update: vi.fn().mockImplementation(({ data }) => Promise.resolve({ ...pattern, ...data }))
      },
      learningAttempt: { update: vi.fn().mockResolvedValue({}) }
    };

    const result = await recordConfirmedScenarioPatternSuccess(tx as never, {
      ...input("one.example"),
      publicLinkClass: "public_nofollow"
    });

    expect(result.confirmed).toBe(true);
  });

  it("does not count a domain that differs from the placement job site", async () => {
    const upsert = vi.fn();
    const tx = {
      $executeRaw: vi.fn(),
      job: { findUnique: vi.fn().mockResolvedValue({
        id: "job-fake.example",
        siteId: "site-fake.example",
        status: "succeeded",
        site: { domain: "real.example" },
        placement: { jobId: "job-fake.example", siteId: "site-fake.example", status: "succeeded", placedUrl: "https://placed.example/profile", publicLinkClass: "strict_dofollow" }
      }) },
      scenarioPattern: { upsert },
      learningAttempt: { update: vi.fn() }
    };

    const result = await recordConfirmedScenarioPatternSuccess(tx as never, input("fake.example"));

    expect(result).toEqual({ confirmed: false, reason: "Learning domain does not match the placement job site" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("activates only after three confirmed distinct normalized domains", async () => {
    let pattern = {
      id: "pattern-1",
      fingerprint: "phpbb:profile:email_password",
      placementType: "profile",
      status: "learning",
      successCount: 0,
      successfulDomains: [] as string[]
    };
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      job: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { id: string } }) => {
          const domain = where.id.replace(/^job-/, "");
          return Promise.resolve({
            id: where.id,
            siteId: `site-${domain}`,
            status: "succeeded",
            site: { domain },
            placement: { jobId: where.id, siteId: `site-${domain}`, status: "succeeded", placedUrl: "https://placed.example/profile", publicLinkClass: "strict_dofollow" }
          });
        })
      },
      scenarioPattern: {
        upsert: vi.fn().mockImplementation(() => Promise.resolve(pattern)),
        update: vi.fn().mockImplementation(({ data }: { data: Partial<typeof pattern> }) => {
          pattern = { ...pattern, ...data };
          return Promise.resolve(pattern);
        })
      },
      learningAttempt: { update: vi.fn().mockResolvedValue({}) }
    };

    const first = await recordConfirmedScenarioPatternSuccess(tx as never, input("WWW.One.Example"));
    const duplicate = await recordConfirmedScenarioPatternSuccess(tx as never, input("one.example"));
    const second = await recordConfirmedScenarioPatternSuccess(tx as never, input("two.example"));
    const third = await recordConfirmedScenarioPatternSuccess(tx as never, input("three.example"));

    expect(first.confirmed && first.pattern).toMatchObject({ status: "learning", successCount: 1 });
    expect(duplicate.confirmed && duplicate.pattern).toMatchObject({ status: "learning", successCount: 1 });
    expect(second.confirmed && second.pattern).toMatchObject({ status: "learning", successCount: 2 });
    expect(third.confirmed && third.pattern).toMatchObject({
      status: "active",
      successCount: 3,
      successfulDomains: ["one.example", "three.example", "two.example"]
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(4);
  });

  it("records authenticated evidence without creating or updating a fake learning attempt", async () => {
    const pattern = {
      id: "pattern-1",
      fingerprint: "dle_profile:profile:email_password",
      placementType: "profile",
      status: "learning",
      successCount: 0,
      successfulDomains: [] as string[]
    };
    const learningAttemptUpdate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      job: { findUnique: vi.fn().mockResolvedValue({
        id: "job-dle.example",
        siteId: "site-dle.example",
        status: "succeeded",
        site: { domain: "dle.example" },
        placement: { jobId: "job-dle.example", siteId: "site-dle.example", status: "succeeded", placedUrl: "https://dle.example/user/test/", publicLinkClass: "strict_dofollow" }
      }) },
      scenarioPattern: {
        upsert: vi.fn().mockResolvedValue(pattern),
        update: vi.fn().mockImplementation(({ data }) => Promise.resolve({ ...pattern, ...data }))
      },
      learningAttempt: { update: learningAttemptUpdate }
    };

    const result = await recordConfirmedScenarioPatternSuccess(tx as never, {
      jobId: "job-dle.example",
      siteId: "site-dle.example",
      domain: "dle.example",
      placedUrl: "https://dle.example/user/test/",
      publicLinkClass: "strict_dofollow",
      recipe: { version: 2, source: "manual", confidence: 1 },
      family: { fingerprint: "dle_profile:profile:email_password", placementType: "profile" }
    });

    expect(result.confirmed).toBe(true);
    expect(learningAttemptUpdate).not.toHaveBeenCalled();
    expect(tx.scenarioPattern.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: {} }));
  });
});

function input(domain: string) {
  const normalizedDomain = domain.toLowerCase().replace(/^www\./, "");
  return {
    attemptId: `attempt-${domain}`,
    jobId: `job-${normalizedDomain}`,
    siteId: `site-${normalizedDomain}`,
    domain,
    placedUrl: "https://placed.example/profile",
    publicLinkClass: "strict_dofollow" as const,
    recipe: {
      version: 2 as const,
      fingerprint: "phpbb:profile:email_password",
      placementType: "profile",
      source: "ai" as const,
      confidence: 0.9
    }
  };
}
