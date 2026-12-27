import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReportsService } from "./reports.service";

describe("ReportsService canonical placement reads", () => {
  let reportsDir: string | null = null;
  afterEach(async () => {
    if (reportsDir) await rm(reportsDir, { recursive: true, force: true });
    reportsDir = null;
  });

  it("builds the project workbook from canonical evidence and canonical failures", async () => {
    reportsDir = await mkdtemp(join(tmpdir(), "veriflow-report-test-"));
    const reportCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "report-1", ...data }));
    const prisma = {
      project: { findUnique: vi.fn(async () => ({
        id: "project-1",
        number: "P-1",
        targetUrl: "https://target.example/",
        requiredLinks: 1,
        placementPolicy: "strict_only",
        errors: [],
      })) },
      report: { create: reportCreate },
    };
    const checkedAt = new Date("2026-08-20T10:00:00.000Z");
    const placementReads = {
      list: vi.fn(async () => [{
        id: "canonical:evidence-1",
        projectId: "project-1",
        siteId: "site-1",
        placedAt: checkedAt,
        profileUrl: "https://site.example/profile",
        placedUrl: "https://site.example/profile",
        anchor: "Anchor",
        fallbackAction: "none",
        status: "succeeded",
        publicLinkClass: "strict_dofollow",
        publicLinkReason: "canonical_evidence:evidence-1",
        publicLinkVerifiedAt: checkedAt,
        site: { domain: "site.example", url: "https://site.example/", notes: null, permissionSource: "owner" },
        targetLink: { url: "https://target.example/", anchor: "Anchor" },
      }]),
      canonicalFailures: vi.fn(async () => [{
        id: "canonical:attempt-2",
        stage: "LOGIN",
        message: "LOGIN_FAILED",
        type: "canonical",
        createdAt: checkedAt,
        site: { domain: "failed.example" },
      }]),
    };
    const service = new ReportsService(
      prisma as never,
      placementReads as never,
      { get: vi.fn(() => reportsDir) } as never,
    );

    await expect(service.createProjectReport("project-1", "user-1")).resolves.toMatchObject({ id: "report-1" });
    expect(placementReads.list).toHaveBeenCalledWith("project-1");
    expect(reportCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        projectId: "project-1",
        createdBy: "user-1",
        summary: expect.objectContaining({ completedLinks: 1, publicVerifiedCount: 1, failedCount: 1 }),
      }),
    });
  });
});
