import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { buildProjectBriefTemplateWorkbook, parseProjectBriefWorksheet } from "./project-brief";

describe("project brief parsing", () => {
  it("parses the production-style workbook format with stop list", () => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Лист1");
    worksheet.addRows([
      ["", "URL", "Анкор", "Кол-во"],
      ["", "https://finance-fixture-a.example/", "https://finance-fixture-a.example/", 10],
      ["", "https://finance-fixture-a.example/", "finance-fixture-a.example", "5"],
      ["", "https://finance-fixture-a.example/", "crypto blog", 3],
      ["", "", "", ""],
      ["", "СТОП лист", "", ""],
      ["", "https://graph-fixture-a.example/example/project", "", ""],
      ["", "https://maker-fixture-a.example/example", "", ""]
    ]);

    const parsed = parseProjectBriefWorksheet(worksheet);

    expect(parsed.targetUrl).toBe("https://finance-fixture-a.example/");
    expect(parsed.requiredLinks).toBe(18);
    expect(parsed.targetLinks.filter((link) => link.linkFormat === "plain_url")).toHaveLength(15);
    expect(parsed.targetLinks.filter((link) => link.linkFormat === "anchor_html")).toHaveLength(3);
    expect(parsed.targetLinks.slice(0, 10).every((link) => link.anchor === "https://finance-fixture-a.example/")).toBe(true);
    expect(parsed.targetLinks.slice(10, 15).every((link) => link.anchor === "finance-fixture-a.example")).toBe(true);
    expect(parsed.targetLinks.slice(15).every((link) => link.anchor === "crypto blog")).toBe(true);
    expect(parsed.stopList).toEqual(["https://graph-fixture-a.example/example/project", "https://maker-fixture-a.example/example"]);
  });

  it("builds a reusable xlsx template with expected headers", () => {
    const workbook = buildProjectBriefTemplateWorkbook();
    const worksheet = workbook.getWorksheet("Лист1");

    expect(worksheet).toBeDefined();
    expect(worksheet?.getRow(1).values).toEqual([, "", "URL", "Анкор", "Кол-во"]);
    expect(worksheet?.getRow(7).getCell(2).text).toBe("СТОП лист");
  });
});
