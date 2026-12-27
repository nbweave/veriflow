import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { buildProjectReportWorkbook, summarizeProjectReport } from "./report-workbook";

describe("project report workbook", () => {
  it("matches the four-column placement sheet format from the sample report", () => {
    const { workbook } = buildProjectReportWorkbook({
      number: "AUTO-123",
      targetUrl: "https://portal-fixture-c.example/",
      requiredLinks: 3,
      placements: [
        {
          placedAt: new Date("2026-06-11T00:00:00.000Z"),
          profileUrl: "https://forum.example/topic-1",
          placedUrl: "https://forum.example/topic-1",
          targetUrl: "https://portal-fixture-c.example/",
          anchor: "portal-fixture-c.example",
          fallbackAction: "none",
          site: { domain: "forum.example" }
        },
        {
          placedAt: new Date("2026-06-12T00:00:00.000Z"),
          profileUrl: "https://forum.example/topic-2",
          placedUrl: "https://forum.example/topic-2",
          targetUrl: "https://portal-fixture-c.example/review/ripper-casino/",
          anchor: null,
          fallbackAction: "plain_url",
          site: { domain: "board.example" }
        }
      ],
      errors: [
        {
          stage: "publish",
          message: "captcha required",
          type: "captcha",
          createdAt: new Date("2026-06-12T10:00:00.000Z"),
          site: { domain: "failed.example" }
        }
      ]
    });

    const sheet = workbook.getWorksheet("Лист1");
    expect(sheet?.getRow(1).values).toEqual([, "Дата размещения", "URL страницы размещения", "Целевая страница", "Анкор"]);
    expect(sheet?.getRow(2).getCell(2).text).toBe("https://forum.example/topic-1");
    expect(sheet?.getRow(3).getCell(3).text).toBe("https://portal-fixture-c.example/review/ripper-casino/");
    expect(sheet?.getRow(3).getCell(4).text).toBe("https://portal-fixture-c.example/review/ripper-casino/");
  });

  it("summarizes successful sites, failed sites and plain-url fallbacks", () => {
    const summary = summarizeProjectReport({
      number: "AUTO-123",
      targetUrl: "https://example.com",
      requiredLinks: 4,
      placements: [
        {
          placedAt: new Date(),
          profileUrl: "https://site-a.example/post-1",
          placedUrl: "https://example.com",
          anchor: "brand",
          fallbackAction: "none",
          site: { domain: "site-a.example" }
        },
        {
          placedAt: new Date(),
          profileUrl: "https://site-a.example/post-2",
          placedUrl: "https://example.com/offer",
          anchor: null,
          fallbackAction: "plain_url",
          site: { domain: "site-a.example" }
        },
        {
          placedAt: new Date(),
          profileUrl: "https://site-b.example/post-1",
          placedUrl: "https://example.com/blog",
          anchor: "blog anchor",
          fallbackAction: "none",
          site: { domain: "site-b.example" }
        }
      ],
      errors: [
        {
          stage: "publish",
          message: "blocked",
          type: "manual_review",
          createdAt: new Date(),
          site: { domain: "site-c.example" }
        },
        {
          stage: "publish",
          message: "blocked again",
          type: "manual_review",
          createdAt: new Date(),
          site: { domain: "site-c.example" }
        }
      ]
    });

    expect(summary).toEqual({
      requiredLinks: 4,
      completedLinks: 3,
      successfulSites: 2,
      failedSites: 1,
      fallbackPlainUrlCount: 1,
      activeTotal: 3,
      publicVerifiedCount: 0,
      persistedProfileCount: 0,
      failedCount: 2,
      incomplete: true
    });
  });

  it("does not label persisted profile placements as verified public links", () => {
    const { workbook } = buildProjectReportWorkbook({
      number: "AUTO-PRIVATE",
      targetUrl: "https://example.com/",
      requiredLinks: 1,
      placements: [
        {
          placedAt: new Date("2026-07-21T00:00:00.000Z"),
          profileUrl: "https://comments-fixture-a.example/by/demo/about/",
          placedUrl: "https://comments-fixture-a.example/by/demo/about/",
          targetUrl: "https://example.com/",
          anchor: "VeriFlow candidate",
          fallbackAction: "plain_url",
          publicLinkClass: null,
          publicLinkReason: "placement_persisted_profile_not_publicly_rendered; surface=about; field=#settings-bio; publicVisibility=not_publicly_rendered",
          site: { domain: "comments-fixture-a.example" }
        }
      ],
      errors: []
    });

    const detail = workbook.getWorksheet("Successful sites detail");
    expect(detail?.getRow(2).getCell(7).text).toBe("none_or_not_public");
  });

  it("separates public verified and persisted profile counts", () => {
    const summary = summarizeProjectReport({
      number: "AUTO-HYBRID",
      targetUrl: "https://example.com/",
      requiredLinks: 3,
      placements: [
        {
          placedAt: new Date(),
          profileUrl: "https://forum.example/u/demo",
          placedUrl: "https://forum.example/u/demo",
          targetUrl: "https://example.com/",
          anchor: "VeriFlow candidate",
          fallbackAction: "none",
          publicLinkClass: "public_nofollow",
          publicLinkReason: "verified",
          site: { domain: "forum.example" }
        },
        {
          placedAt: new Date(),
          profileUrl: "https://comments-fixture-a.example/by/demo/about/",
          placedUrl: "https://comments-fixture-a.example/by/demo/about/",
          targetUrl: "https://example.com/",
          anchor: "VeriFlow candidate",
          fallbackAction: "plain_url",
          publicLinkClass: null,
          publicLinkReason: "placement_persisted_profile_not_publicly_rendered; surface=about; field=#settings-bio; publicVisibility=not_publicly_rendered",
          site: { domain: "comments-fixture-a.example" }
        }
      ],
      errors: [
        {
          stage: "publish",
          message: "save failed",
          type: "manual_review",
          createdAt: new Date(),
          site: { domain: "failed.example" }
        }
      ]
    });

    expect(summary).toMatchObject({
      activeTotal: 2,
      publicVerifiedCount: 1,
      persistedProfileCount: 1,
      failedCount: 1
    });
  });

  it("keeps legacy persisted private reason out of public verified counts", () => {
    const summary = summarizeProjectReport({
      number: "AUTO-LEGACY",
      targetUrl: "https://example.com/",
      requiredLinks: 1,
      placements: [
        {
          placedAt: new Date(),
          profileUrl: "https://legacy.example/u/demo",
          placedUrl: "https://legacy.example/u/demo",
          targetUrl: "https://example.com/",
          anchor: "VeriFlow candidate",
          fallbackAction: "plain_url",
          publicLinkClass: null,
          publicLinkReason: "placement_persisted_private_or_not_rendered; surface=about; field=#settings-bio; publicVisibility=not_publicly_rendered",
          site: { domain: "legacy.example" }
        }
      ],
      errors: []
    });

    expect(summary).toMatchObject({
      publicVerifiedCount: 0,
      persistedProfileCount: 1
    });
  });

  it("does not expose ErrorRecord secrets or stack frames in the generated workbook", async () => {
    const canaries = [
      "CANARY_BEARER_TOKEN_123456789",
      "CANARY_PASSWORD_123456789",
      "canary.report@example.com",
      "CANARY_PROXY_PASSWORD_123456789",
      "sk-proj-CANARYREPORTKEY123456789"
    ];
    const { workbook } = buildProjectReportWorkbook({
      number: "AUTO-REDACTION",
      targetUrl: "https://example.com/",
      requiredLinks: 1,
      placements: [],
      errors: [{
        stage: "publish",
        message: [
          `Authorization: Bearer ${canaries[0]}`,
          `password=${canaries[1]}`,
          `email=${canaries[2]}`,
          `proxy=http://worker:${canaries[3]}@proxy.example:8080`,
          `api_key=${canaries[4]}`,
          "Error: failed",
          "    at publish (/app/src/publish.ts:42:7)"
        ].join("\n"),
        type: "runtime",
        createdAt: new Date("2026-07-21T00:00:00.000Z"),
        site: { domain: "failed.example" },
        context: {
          email: canaries[2],
          password: canaries[1],
          stack: "at contextLeak (/app/src/context.ts:1:1)"
        }
      }]
    });

    const serialized = await workbook.xlsx.writeBuffer();
    const reloaded = new ExcelJS.Workbook();
    await reloaded.xlsx.load(serialized);
    const exportedText = reloaded.getWorksheet("Unsuccessful sites")?.getRow(2).getCell(4).text ?? "";

    for (const canary of canaries) expect(exportedText).not.toContain(canary);
    expect(exportedText).toContain("[REDACTED_STACK_TRACE]");
    expect(exportedText).not.toContain("/app/src/publish.ts");
  });
});
