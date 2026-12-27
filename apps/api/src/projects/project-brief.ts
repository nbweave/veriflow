import { BadRequestException } from "@nestjs/common";
import { isValidUrl } from "@veriflow/shared";
import ExcelJS from "exceljs";

export interface BriefSourceRow {
  row: number;
  url: string;
  anchor: string;
  count: number;
  linkFormat: "plain_url" | "anchor_html";
}

export interface ParsedProjectBrief {
  targetLinks: Array<{
    url: string;
    anchor?: string;
    linkFormat: "plain_url" | "anchor_html";
  }>;
  sourceRows: BriefSourceRow[];
  stopList: string[];
  requiredLinks: number;
  targetUrl: string;
}

const HEADER_URL = "url";
const HEADER_ANCHOR = "анкор";
const COUNT_HEADERS = new Set(["кол-во", "количество", "count"]);

export function parseProjectBriefWorksheet(worksheet: ExcelJS.Worksheet): ParsedProjectBrief {
  const headerRow = worksheet.getRow(1);
  const headers = new Map<string, number>();
  headerRow.eachCell((cell, columnNumber) => {
    const value = cellText(cell).toLowerCase();
    if (value) headers.set(value, columnNumber);
  });

  const urlColumn = headers.get(HEADER_URL);
  const anchorColumn = headers.get(HEADER_ANCHOR);
  const countColumn = Array.from(COUNT_HEADERS).map((header) => headers.get(header)).find(Boolean);
  if (!urlColumn || !anchorColumn || !countColumn) {
    throw new BadRequestException("Expected XLSX columns: URL, Анкор, Кол-во");
  }

  const targetLinks: ParsedProjectBrief["targetLinks"] = [];
  const sourceRows: BriefSourceRow[] = [];
  const stopList: string[] = [];
  let stopListMode = false;

  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const url = cellText(row.getCell(urlColumn));
    const anchor = cellText(row.getCell(anchorColumn));
    const count = parsePositiveInteger(row.getCell(countColumn).value);

    if (!url && !anchor && count === null) continue;
    if (/стоп/i.test(url) && !anchor && count === null) {
      stopListMode = true;
      continue;
    }
    if (stopListMode) {
      if (url) stopList.push(url);
      continue;
    }

    if (!isValidUrl(url)) throw new BadRequestException(`Row ${rowNumber}: URL must include http:// or https://`);
    if (count === null) throw new BadRequestException(`Row ${rowNumber}: Кол-во must be a positive integer`);

    const linkFormat = isPlainUrlAnchor(anchor, url) ? "plain_url" : "anchor_html";
    sourceRows.push({ row: rowNumber, url, anchor, count, linkFormat });
    for (let index = 0; index < count; index += 1) {
      targetLinks.push({
        url,
        anchor: anchor || undefined,
        linkFormat
      });
    }
  }

  if (!targetLinks.length) throw new BadRequestException("Brief does not contain target links");

  return {
    targetLinks,
    sourceRows,
    stopList,
    requiredLinks: targetLinks.length,
    targetUrl: targetLinks[0].url
  };
}

export function buildProjectBriefTemplateWorkbook() {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "VeriFlow Platform";
  workbook.created = new Date();

  const worksheet = workbook.addWorksheet("Лист1");
  worksheet.columns = [
    { header: "", key: "spacer", width: 4 },
    { header: "URL", key: "url", width: 48 },
    { header: "Анкор", key: "anchor", width: 32 },
    { header: "Кол-во", key: "count", width: 12 }
  ];

  worksheet.addRows([
    { url: "https://example.com/page", anchor: "https://example.com/page", count: 5 },
    { url: "https://example.com/page", anchor: "example.com", count: 3 },
    { url: "https://example.com/page", anchor: "brand anchor", count: 2 },
    {},
    {},
    { url: "СТОП лист" },
    { url: "https://blocked.example/profile-1" },
    { url: "https://blocked.example/profile-2" }
  ]);

  worksheet.getRow(1).font = { bold: true };
  return workbook;
}

export function cellText(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value == null) return "";
  if (typeof value === "object" && "text" in value) return String(value.text).trim();
  if (typeof value === "object" && "hyperlink" in value) return String(value.hyperlink).trim();
  if (typeof value === "object" && "result" in value && value.result != null) return String(value.result).trim();
  return String(value).trim();
}

export function isPlainUrlAnchor(anchor: string, url: string): boolean {
  if (!anchor) return true;
  if (isValidUrl(anchor)) return true;
  return normalizePlain(anchor) === normalizePlain(url);
}

function normalizePlain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");
}

function parsePositiveInteger(value: ExcelJS.CellValue | undefined) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }

  if (typeof value === "object" && value && "result" in value) {
    return parsePositiveInteger(value.result as ExcelJS.CellValue);
  }

  const text = String(value ?? "").trim();
  if (!text) return null;
  const match = text.match(/\d+/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}
