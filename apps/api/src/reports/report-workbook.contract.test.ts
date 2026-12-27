import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { buildProjectReportWorkbook, summarizeProjectReport } from "./report-workbook";
import type { ProjectReportInput, ProjectReportPlacement } from "./report-workbook";

function placement(overrides: Partial<ProjectReportPlacement> = {}): ProjectReportPlacement {
  return {
    placedAt: new Date("2026-09-11T10:00:00.000Z"),
    placedUrl: "https://repeated.example/early",
    targetUrl: "https://target.example/selected",
    anchor: "0",
    fallbackAction: "none",
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified",
    site: { domain: "repeated.example" },
    ...overrides,
  };
}

// Historical workbook inputs intentionally differ from ReportsService's accepted
// placement subset. Neither the renderer nor its summary selects policy winners.
function history(): ProjectReportInput {
  return {
    number: "0",
    targetUrl: "https://target.example/",
    requiredLinks: 7,
    placements: [
      placement({ placedAt: new Date("2026-09-13T10:00:00.000Z"), placedUrl: "https://unknown.example/late", site: { domain: "unknown.example" }, publicLinkClass: null, publicLinkReason: null, targetUrl: null, anchor: null }),
      placement({ placedAt: new Date("2026-09-12T10:00:00.000Z"), placedUrl: "https://private.example/tie-first", site: { domain: "private.example" }, publicLinkClass: null, publicLinkReason: "placement_persisted_profile_not_publicly_rendered; surface=about", fallbackAction: "plain_url", anchor: null }),
      placement({ placedAt: new Date("2026-09-12T10:00:00.000Z"), placedUrl: "https://repeated.example/tie-second", publicLinkClass: "public_nofollow", fallbackAction: "plain_url", anchor: null }),
      placement({ profileUrl: null }),
      placement({ placedAt: new Date("2026-09-12T11:00:00.000Z"), placedUrl: "https://nonindex.example/post", site: { domain: "nonindex.example" }, publicLinkClass: "non_indexable" }),
      placement({ placedAt: new Date("2026-09-12T12:00:00.000Z"), placedUrl: "https://legacy.example/post", site: { domain: "legacy.example" }, publicLinkClass: null, publicLinkReason: "placement_persisted_private_or_not_rendered; surface=about", fallbackAction: "plain_url" }),
    ],
    errors: [
      { stage: "publish", message: "late", type: "runtime", createdAt: new Date("2026-09-13T10:00:00.000Z"), site: { domain: "failed.example" } },
      { stage: "login", message: "early", type: "runtime", createdAt: new Date("2026-09-11T10:00:00.000Z"), site: { domain: "failed.example" } },
      { stage: "prepare", message: "no site", type: "runtime", createdAt: new Date("2026-09-12T10:00:00.000Z"), site: null },
    ],
  };
}

const expectedSummary = {
  requiredLinks: 7, completedLinks: 6, successfulSites: 5, failedSites: 1,
  fallbackPlainUrlCount: 3, activeTotal: 6, publicVerifiedCount: 3,
  persistedProfileCount: 2, failedCount: 3, incomplete: true,
};

describe("report workbook compatibility", () => {
  it("keeps sheet order, columns, widths, date cells and header styles", () => {
    const { workbook } = buildProjectReportWorkbook(history());
    expect(workbook.creator).toBe("VeriFlow Platform");
    expect(workbook.created).toBeInstanceOf(Date);
    expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual([
      "Лист1", "Summary", "Successful sites detail", "Unsuccessful sites",
    ]);
    const layouts = [
      { headers: ["Дата размещения", "URL страницы размещения", "Целевая страница", "Анкор"], keys: ["placedAt", "profileUrl", "placedUrl", "anchor"], widths: [18, 64, 56, 32], rows: 7 },
      { headers: ["Field", "Value"], keys: ["field", "value"], widths: [28, 64], rows: 14 },
      { headers: ["Project", "Site", "Profile URL", "Placed URL", "Anchor", "Fallback", "Public link class", "Verification reason", "Placed at"], keys: ["project", "site", "profileUrl", "placedUrl", "anchor", "fallback", "publicLinkClass", "publicLinkReason", "placedAt"], widths: [18, 28, 48, 48, 28, 18, 22, 48, 24], rows: 7 },
      { headers: ["Project", "Site", "Stage", "Message", "Type", "Created at"], keys: ["project", "site", "stage", "message", "type", "createdAt"], widths: [18, 28, 20, 64, 18, 24], rows: 4 },
    ];
    workbook.worksheets.forEach((sheet, index) => {
      const layout = layouts[index]!;
      expect(sheet.getRow(1).values).toEqual([, ...layout.headers]);
      expect(sheet.columns.map((column) => column.key)).toEqual(layout.keys);
      expect(sheet.columns.map((column) => column.width)).toEqual(layout.widths);
      expect(sheet.getRow(1).font.bold).toBe(true);
      expect(sheet.rowCount).toBe(layout.rows);
    });
    expect(workbook.getWorksheet("Лист1")!.getCell("A2").value).toEqual(new Date("2026-09-11T10:00:00.000Z"));
    expect(workbook.getWorksheet("Лист1")!.getCell("A2").numFmt).toBe("yyyy-mm-dd");
  });

  it("keeps stable placement ties, error input order and caller-owned data through serialization", async () => {
    const input = history();
    const before = structuredClone(input);
    input.placements.forEach((row) => { Object.freeze(row.site); Object.freeze(row); });
    input.errors.forEach((row) => { if (row.site) Object.freeze(row.site); Object.freeze(row); });
    Object.freeze(input.placements);
    Object.freeze(input.errors);
    Object.freeze(input);
    const { workbook, summary } = buildProjectReportWorkbook(input);
    expect(summary).toEqual(expectedSummary);
    const reloaded = new ExcelJS.Workbook();
    await reloaded.xlsx.load(await workbook.xlsx.writeBuffer());
    const expectedUrls = [
      "https://repeated.example/early", "https://private.example/tie-first",
      "https://repeated.example/tie-second", "https://nonindex.example/post",
      "https://legacy.example/post", "https://unknown.example/late",
    ];
    expectedUrls.forEach((url, index) => {
      expect(reloaded.getWorksheet("Лист1")!.getRow(index + 2).getCell(2).text).toBe(url);
      expect(reloaded.getWorksheet("Successful sites detail")!.getRow(index + 2).getCell(4).text).toBe(url);
    });
    expect([2, 3, 4].map((row) => reloaded.getWorksheet("Unsuccessful sites")!.getRow(row).getCell(4).text)).toEqual(["late", "early", "no site"]);
    expect(reloaded.getWorksheet("Лист1")!.getCell("A2").type).toBe(ExcelJS.ValueType.Date);
    expect(reloaded.getWorksheet("Лист1")!.getCell("A2").numFmt).toBe("yyyy-mm-dd");
    expect(input).toEqual(before);
  });

  it("renders literal summary counts with historical classes, not a second inclusion policy", () => {
    const input = history();
    const { workbook, summary } = buildProjectReportWorkbook(input);
    expect(summarizeProjectReport(input)).toEqual(expectedSummary);
    expect(summary).toEqual(expectedSummary);
    const rows = workbook.getWorksheet("Summary")!;
    const expected = [
      ["Project number", "0"], ["Target URL", "https://target.example/"],
      ["Required links", 7], ["Completed links", 6], ["Successful sites", 5],
      ["Failed sites", 1], ["Active total", 6], ["Public verified placements", 3],
      ["Persisted profile placements", 2], ["Failed count", 3], ["Plain URL fallbacks", 3],
      ["Generated at", expect.any(String)], ["Incomplete", "yes"],
    ];
    expected.forEach((row, index) => expect(rows.getRow(index + 2).values).toEqual([, ...row]));
    const detail = workbook.getWorksheet("Successful sites detail")!;
    expect([2, 3, 4, 5, 6, 7].map((row) => detail.getRow(row).getCell(7).text)).toEqual([
      "strict_dofollow", "none_or_not_public", "public_nofollow", "non_indexable", "none_or_not_public", "not_verified",
    ]);
  });

  it("keeps zero counts numeric and renders missing metadata without losing the string zero", () => {
    const input: ProjectReportInput = { number: "0", targetUrl: "https://target.example/", requiredLinks: 1, placements: [], errors: [] };
    const empty = buildProjectReportWorkbook(input);
    expect(empty.summary).toEqual({ requiredLinks: 1, completedLinks: 0, successfulSites: 0, failedSites: 0, fallbackPlainUrlCount: 0, activeTotal: 0, publicVerifiedCount: 0, persistedProfileCount: 0, failedCount: 0, incomplete: true });
    expect(empty.workbook.getWorksheet("Summary")!.getCell("B5").value).toBe(0);
    expect(empty.workbook.getWorksheet("Summary")!.getCell("B5").type).toBe(ExcelJS.ValueType.Number);
    expect(empty.workbook.getWorksheet("Лист1")!.rowCount).toBe(1);
    const populated = buildProjectReportWorkbook({ ...input, placements: [placement({ targetUrl: undefined, profileUrl: null, publicLinkClass: undefined, publicLinkReason: undefined })] });
    expect(populated.summary.incomplete).toBe(false);
    expect(populated.workbook.getWorksheet("Summary")!.getCell("B14").text).toBe("no");
    expect(populated.workbook.getWorksheet("Лист1")!.getCell("C2").text).toBe(input.targetUrl);
    expect(populated.workbook.getWorksheet("Лист1")!.getCell("D2").text).toBe("0");
    const detail = populated.workbook.getWorksheet("Successful sites detail")!;
    expect(detail.getCell("A2").text).toBe("0");
    expect(detail.getCell("C2").text).toBe("");
    expect(detail.getCell("E2").text).toBe("0");
    expect(detail.getCell("G2").text).toBe("not_verified");
    expect(detail.getCell("H2").text).toBe("");
  });

  it("retains the existing empty-anchor distinction at the public builder boundary", () => {
    // Boundary characterization, not a claimed reachable project-creation defect:
    // normalizeProjectDefinition converts empty target anchors to null.
    const { workbook } = buildProjectReportWorkbook({ ...history(), placements: [placement({ anchor: "" })] });
    expect(workbook.getWorksheet("Лист1")!.getCell("D2").text).toBe("https://target.example/selected");
    expect(workbook.getWorksheet("Successful sites detail")!.getCell("E2").text).toBe("");
  });

  it("round-trips large literal anchors and the error sanitizer's control, length and redaction contract", async () => {
    const anchor = "=" + "Я".repeat(2048);
    const canary = "CANARY_REPORT_PASSWORD_NOT_REAL";
    const input: ProjectReportInput = {
      number: "TEXT", targetUrl: "https://target.example/", requiredLinks: 1,
      placements: [placement({ anchor })],
      errors: [
        { stage: "publish", message: "\u0007=1+1 " + "x".repeat(700), type: "runtime", createdAt: new Date("2026-09-13T00:00:00.000Z") },
        { stage: "publish", message: `password=${canary}\n    at publish (/app/src/publish.ts:4:2)`, type: "runtime", createdAt: new Date("2026-09-13T00:00:00.000Z"), context: { secret: canary } },
        { stage: "publish", message: "\u0007\t\n", type: "runtime", createdAt: new Date("2026-09-13T00:00:00.000Z") },
      ],
    };
    const before = structuredClone(input);
    const { workbook } = buildProjectReportWorkbook(input);
    const reloaded = new ExcelJS.Workbook();
    await reloaded.xlsx.load(await workbook.xlsx.writeBuffer());
    for (const [name, cell] of [["Лист1", "D2"], ["Successful sites detail", "E2"]]) {
      expect(reloaded.getWorksheet(name!)!.getCell(cell!).value).toBe(anchor);
      expect(reloaded.getWorksheet(name!)!.getCell(cell!).type).toBe(ExcelJS.ValueType.String);
    }
    const failed = reloaded.getWorksheet("Unsuccessful sites")!;
    expect(failed.getCell("D2").text).toBe("'=1+1 " + "x".repeat(493) + "…");
    expect(failed.getCell("D2").text.length).toBe(500);
    expect(failed.getCell("D2").type).toBe(ExcelJS.ValueType.String);
    expect(failed.getCell("D3").text).toContain("[REDACTED]");
    expect(failed.getCell("D3").text).toContain("[REDACTED_STACK_TRACE]");
    expect(failed.getCell("D4").text).toBe("Error details unavailable");
    const allCells: string[] = [];
    reloaded.eachSheet((sheet) => sheet.eachRow((row) => row.eachCell((cell) => allCells.push(cell.text))));
    expect(allCells.join("\n")).not.toContain(canary);
    expect(allCells.join("\n")).not.toContain("/app/src/publish.ts");
    expect(input).toEqual(before);
  });

  it("treats both persisted-profile reason prefixes as non-public even with a public link class", () => {
    const input: ProjectReportInput = {
      number: "0", targetUrl: "https://target.example/", requiredLinks: 3,
      placements: [
        placement({ placedAt: new Date("2026-09-01T10:00:00.000Z"), site: { domain: "control.example" }, publicLinkClass: "strict_dofollow", publicLinkReason: "verified" }),
        placement({ placedAt: new Date("2026-09-02T10:00:00.000Z"), site: { domain: "current-prefix.example" }, publicLinkClass: "strict_dofollow", publicLinkReason: "placement_persisted_profile_not_publicly_rendered; surface=about" }),
        placement({ placedAt: new Date("2026-09-03T10:00:00.000Z"), site: { domain: "legacy-prefix.example" }, publicLinkClass: "strict_dofollow", publicLinkReason: "placement_persisted_private_or_not_rendered; surface=about" }),
      ],
      errors: [],
    };
    const expected = {
      requiredLinks: 3, completedLinks: 3, successfulSites: 3, failedSites: 0,
      fallbackPlainUrlCount: 0, activeTotal: 3, publicVerifiedCount: 1,
      persistedProfileCount: 2, failedCount: 0, incomplete: false,
    };
    expect(summarizeProjectReport(input)).toEqual(expected);
    const { workbook, summary } = buildProjectReportWorkbook(input);
    expect(summary).toEqual(expected);
    const summarySheet = workbook.getWorksheet("Summary")!;
    expect(summarySheet.getCell("B9").value).toBe(1);
    expect(summarySheet.getCell("B10").value).toBe(2);
    const detail = workbook.getWorksheet("Successful sites detail")!;
    expect([2, 3, 4].map((row) => detail.getRow(row).getCell(7).text)).toEqual([
      "strict_dofollow", "none_or_not_public", "none_or_not_public",
    ]);
  });
});
