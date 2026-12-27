import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import {
  applyStrictPilotClassification,
  parseStrictPilotReverificationArgs,
  reverifyStrictPilotPlacements,
  validateStrictPilotEvidenceChain,
  type StrictPilotEvidenceSnapshot
} from "./strict-pilot-reverification";

describe("strict pilot re-verification", () => {
  it("requires one exact succeeded Job/Placement/Scenario chain with exact anchor evidence", () => {
    expect(validateStrictPilotEvidenceChain(snapshot())).toEqual({
      ok: true,
      anchorMode: "exact_anchor",
      verificationInput: {
        placedUrl: "https://markdown-fixture-a.example/public-note",
        targetUrl: "https://target.example/page",
        expectedAnchor: "Exact anchor"
      }
    });
    expect(
      validateStrictPilotEvidenceChain(snapshot({ placement: { anchor: "Wrong anchor" } }))
    ).toEqual({ ok: false, reason: "placement_anchor_mismatch" });
    expect(
      validateStrictPilotEvidenceChain(snapshot({ job: { selectionReason: "scenario_smoke:other-scenario" } }))
    ).toEqual({ ok: false, reason: "job_scenario_token_mismatch" });
  });

  it("keeps explicitly plain-URL pilots separate from exact-anchor pilots", () => {
    expect(
      validateStrictPilotEvidenceChain(
        snapshot({
          site: { domain: "checklist-fixture-a.example", supportsAnchor: false },
          placement: { placedUrl: "https://checklist-fixture-a.example/viewro/abc", anchor: "https://target.example/page" },
          targetLink: { anchor: null, linkFormat: "plain_url" }
        })
      )
    ).toMatchObject({
      ok: true,
      anchorMode: "plain_url",
      verificationInput: { expectedAnchor: null }
    });
  });

  it("verifies authenticated placement canaries as exact plain URLs even on anchor-capable sites", () => {
    expect(
      validateStrictPilotEvidenceChain(
        snapshot({
          job: {
            purpose: "authenticated_placement",
            selectionReason: "scenario_smoke:scenario-1;authenticated_placement:candidate-1"
          },
          targetLink: { anchor: null, linkFormat: "plain_url" },
          placement: { anchor: null }
        }),
        "authenticated_placement"
      )
    ).toMatchObject({
      ok: true,
      anchorMode: "plain_url",
      verificationInput: { expectedAnchor: null }
    });
  });

  it("rejects authenticated placement evidence without the matching purpose and candidate token", () => {
    expect(validateStrictPilotEvidenceChain(snapshot(), "authenticated_placement"))
      .toEqual({ ok: false, reason: "job_is_not_authenticated_placement" });
    expect(
      validateStrictPilotEvidenceChain(
        snapshot({
          job: {
            purpose: "authenticated_placement",
            selectionReason: "scenario_smoke:scenario-1"
          }
        }),
        "authenticated_placement"
      )
    ).toEqual({ ok: false, reason: "authenticated_placement_candidate_token_missing" });
  });

  it("accepts an exact succeeded site-check fallback without requiring it to replace lastSmokeJobId", () => {
    expect(
      validateStrictPilotEvidenceChain(
        snapshot({
          evidenceSource: "site_check_fallback",
          scenario: { lastSmokeJobId: "deleted-historical-job" },
          job: { selectionReason: "site_check:check-1;scenario_smoke:scenario-1" }
        })
      )
    ).toMatchObject({ ok: true, anchorMode: "exact_anchor" });
  });

  it("rejects fallback jobs with the wrong scenario token or no site-check token", () => {
    expect(
      validateStrictPilotEvidenceChain(
        snapshot({
          evidenceSource: "site_check_fallback",
          scenario: { lastSmokeJobId: "deleted-historical-job" },
          job: { selectionReason: "site_check:check-1;scenario_smoke:other-scenario" }
        })
      )
    ).toEqual({ ok: false, reason: "job_scenario_token_mismatch" });
    expect(
      validateStrictPilotEvidenceChain(
        snapshot({
          evidenceSource: "site_check_fallback",
          scenario: { lastSmokeJobId: "deleted-historical-job" },
          job: { selectionReason: "scenario_smoke:scenario-1" }
        })
      )
    ).toEqual({ ok: false, reason: "fallback_job_is_not_a_site_check" });
  });

  it("allowlists only the ten pilots and canonicalizes checklist-fixture-a.example", () => {
    expect(parseStrictPilotReverificationArgs(["--domains=checklist-fixture-a.example,markdown-fixture-a.example", "--apply"])).toEqual({
      apply: true,
      domains: ["checklist-fixture-a.example", "markdown-fixture-a.example"]
    });
    expect(() => parseStrictPilotReverificationArgs(["--domains=unrelated.example"])).toThrow(/not an allowlisted strict pilot/);
  });

  it("is write-free by default even when complete strict evidence is returned", async () => {
    const transaction = vi.fn();
    const prisma = fakePrisma(transaction);
    const verifier = vi.fn(async () => ({ ok: true, classification: "strict_dofollow" as const, reason: "verified" }));

    const report = await reverifyStrictPilotPlacements(prisma, { apply: false, domains: ["markdown-fixture-a.example"] }, verifier);

    expect(report).toMatchObject({
      mode: "dry-run",
      counts: { requested: 1, verified: 1, strict: 1, applied: 0, applyFailed: 0 },
      rows: [{ domain: "markdown-fixture-a.example", state: "verified", classification: "strict_dofollow", applied: false }]
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("never applies transient or incomplete evidence even with --apply", async () => {
    const transaction = vi.fn();
    const prisma = fakePrisma(transaction);
    const verifier = vi.fn(async () => ({
      ok: false,
      classification: "blocked" as const,
      cooldown: true,
      reason: "robots.txt timeout"
    }));

    const report = await reverifyStrictPilotPlacements(prisma, { apply: true, domains: ["markdown-fixture-a.example"] }, verifier);

    expect(report).toMatchObject({
      mode: "apply",
      counts: { incompleteEvidence: 1, applied: 0 },
      rows: [{ state: "incomplete_evidence", applied: false }]
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("loads the latest valid site-check fallback when the historical smoke job was deleted", async () => {
    const value = snapshot({
      evidenceSource: "site_check_fallback",
      scenario: { lastSmokeJobId: "deleted-historical-job" },
      job: { id: "site-check-job", selectionReason: "site_check:check-1;scenario_smoke:scenario-1" },
      placement: { jobId: "site-check-job" }
    });
    const transaction = vi.fn();
    const findMany = vi.fn(async () => [{ ...value.job, targetLink: value.targetLink, placement: value.placement }]);
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ ...value.site, scenarios: [value.scenario] })) },
      job: { findUnique: vi.fn(async () => null), findMany },
      $transaction: transaction
    } as unknown as PrismaClient;
    const verifier = vi.fn(async () => ({ ok: true, classification: "strict_dofollow" as const, reason: "verified" }));

    const report = await reverifyStrictPilotPlacements(prisma, { apply: false, domains: ["markdown-fixture-a.example"] }, verifier);

    expect(report.rows).toEqual([
      expect.objectContaining({
        domain: "markdown-fixture-a.example",
        state: "verified",
        jobId: "site-check-job",
        evidenceSource: "site_check_fallback",
        applied: false
      })
    ]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ siteId: "site-1", status: "succeeded" }),
      orderBy: [{ finishedAt: "desc" }, { createdAt: "desc" }]
    }));
    expect(transaction).not.toHaveBeenCalled();
  });

  it("continues through newer invalid site-check jobs to an older valid chain", async () => {
    const value = snapshot({
      evidenceSource: "site_check_fallback",
      scenario: { lastSmokeJobId: "deleted-historical-job" },
      job: { id: "valid-job", selectionReason: "site_check:valid;scenario_smoke:scenario-1" },
      placement: { jobId: "valid-job" }
    });
    const invalid = {
      ...value.job,
      id: "newer-invalid-job",
      selectionReason: "site_check:newer;scenario_smoke:scenario-1",
      targetLink: value.targetLink,
      placement: { ...value.placement, jobId: "newer-invalid-job", anchor: "wrong anchor" }
    };
    const valid = { ...value.job, targetLink: value.targetLink, placement: value.placement };
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ ...value.site, scenarios: [value.scenario] })) },
      job: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => [invalid, valid]) },
      $transaction: vi.fn()
    } as unknown as PrismaClient;
    const verifier = vi.fn(async () => ({ ok: true, classification: "strict_dofollow" as const, reason: "verified" }));

    const report = await reverifyStrictPilotPlacements(prisma, { apply: false, domains: ["markdown-fixture-a.example"] }, verifier);

    expect(report.rows[0]).toMatchObject({ state: "verified", jobId: "valid-job" });
  });

  it("applies a complete classification with exact placement and site CAS guards", async () => {
    const value = snapshot();
    const placementUpdateMany = vi.fn(async () => ({ count: 1 }));
    const siteUpdateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      site: { findUnique: vi.fn(async () => value.site), updateMany: siteUpdateMany },
      siteScenario: { findUnique: vi.fn(async () => value.scenario) },
      job: { findUnique: vi.fn(async () => ({ ...value.job, targetLink: value.targetLink, placement: value.placement })) },
      placement: { updateMany: placementUpdateMany }
    };
    const transaction = vi.fn(async (callback: (client: typeof tx) => Promise<void>) => callback(tx));
    const prisma = { $transaction: transaction } as unknown as PrismaClient;

    await applyStrictPilotClassification(prisma, value, {
      ok: false,
      classification: "public_nofollow",
      reason: "Target link has a blocked rel"
    });

    expect(placementUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        jobId: "job-1",
        siteId: "site-1",
        placedUrl: "https://markdown-fixture-a.example/public-note",
        publicLinkClass: null,
        publicLinkVerifiedAt: null
      }),
      data: expect.objectContaining({ publicLinkClass: "public_nofollow", publicLinkVerifiedAt: expect.any(Date) })
    }));
    expect(siteUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "site-1",
        updatedAt: value.site.updatedAt,
        publicLinkSourceJobId: null
      }),
      data: expect.objectContaining({ publicLinkClass: "public_nofollow", publicLinkSourceJobId: "job-1" })
    }));
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "Serializable" }));
  });
});

function fakePrisma(transaction: ReturnType<typeof vi.fn>) {
  const value = snapshot();
  return {
    site: {
      findUnique: vi.fn(async () => ({ ...value.site, scenarios: [value.scenario] }))
    },
    job: {
      findUnique: vi.fn(async () => ({ ...value.job, targetLink: value.targetLink, placement: value.placement }))
    },
    $transaction: transaction
  } as unknown as PrismaClient;
}

function snapshot(
  overrides: {
    evidenceSource?: StrictPilotEvidenceSnapshot["evidenceSource"];
    site?: Partial<StrictPilotEvidenceSnapshot["site"]>;
    scenario?: Partial<StrictPilotEvidenceSnapshot["scenario"]>;
    job?: Partial<StrictPilotEvidenceSnapshot["job"]>;
    targetLink?: Partial<NonNullable<StrictPilotEvidenceSnapshot["targetLink"]>>;
    placement?: Partial<NonNullable<StrictPilotEvidenceSnapshot["placement"]>>;
  } = {}
): StrictPilotEvidenceSnapshot {
  const now = new Date("2026-07-16T10:00:00.000Z");
  return {
    evidenceSource: overrides.evidenceSource ?? "scenario_last_smoke",
    site: {
      id: "site-1",
      domain: "markdown-fixture-a.example",
      status: "active",
      automationAllowed: true,
      supportsAnchor: true,
      publicLinkClass: null,
      publicLinkReason: null,
      publicLinkVerifiedAt: null,
      publicLinkSourceJobId: null,
      updatedAt: now,
      ...overrides.site
    },
    scenario: {
      id: "scenario-1",
      siteId: "site-1",
      status: "active",
      lastSmokeStatus: "succeeded",
      lastSmokeJobId: "job-1",
      updatedAt: now,
      ...overrides.scenario
    },
    job: {
      id: "job-1",
      projectId: "project-1",
      siteId: "site-1",
      targetLinkId: "target-1",
      status: "succeeded",
      purpose: "scenario_smoke",
      selectionReason: "scenario_smoke:scenario-1",
      updatedAt: now,
      ...overrides.job
    },
    targetLink: {
      id: "target-1",
      projectId: "project-1",
      url: "https://target.example/page",
      anchor: "Exact anchor",
      linkFormat: "anchor_html",
      ...overrides.targetLink
    },
    placement: {
      jobId: "job-1",
      projectId: "project-1",
      siteId: "site-1",
      placedUrl: "https://markdown-fixture-a.example/public-note",
      anchor: "Exact anchor",
      status: "succeeded",
      publicLinkClass: null,
      publicLinkReason: null,
      publicLinkVerifiedAt: null,
      placedAt: now,
      ...overrides.placement
    }
  };
}
