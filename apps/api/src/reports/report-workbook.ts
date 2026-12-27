import ExcelJS from "exceljs";
import { prepareProjectReportRows } from "./report-workbook-rows";
import { projectReportSummaryRows, summarizeProjectReport } from "./report-summary";

export { summarizeProjectReport } from "./report-summary";

export interface ProjectReportPlacement {
  placedAt: Date;
  profileUrl?: string | null;
  placedUrl: string;
  targetUrl?: string | null;
  anchor?: string | null;
  fallbackAction: string;
  publicLinkClass?: string | null;
  publicLinkReason?: string | null;
  site: { domain: string };
}

export interface ProjectReportError {
  stage: string;
  message: string;
  type: string;
  createdAt: Date;
  site?: { domain: string } | null;
  context?: unknown;
}

export interface ProjectReportInput {
  number: string;
  targetUrl: string;
  requiredLinks: number;
  placements: ProjectReportPlacement[];
  errors: ProjectReportError[];
}

export interface ProjectReportSummary {
  requiredLinks: number;
  completedLinks: number;
  successfulSites: number;
  failedSites: number;
  fallbackPlainUrlCount: number;
  activeTotal: number;
  publicVerifiedCount: number;
  persistedProfileCount: number;
  failedCount: number;
  incomplete: boolean;
}

export function buildProjectReportWorkbook(input: ProjectReportInput) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "VeriFlow Platform";
  workbook.created = new Date();

  const rows = prepareProjectReportRows(input);
  const summaryData = summarizeProjectReport(input);

  const reportSheet = workbook.addWorksheet("Лист1");
  reportSheet.columns = [
    { header: "Дата размещения", key: "placedAt", width: 18 },
    { header: "URL страницы размещения", key: "profileUrl", width: 64 },
    { header: "Целевая страница", key: "placedUrl", width: 56 },
    { header: "Анкор", key: "anchor", width: 32 }
  ];
  reportSheet.addRows(rows.placements);
  reportSheet.getRow(1).font = { bold: true };
  reportSheet.getColumn("placedAt").numFmt = "yyyy-mm-dd";

  const summary = workbook.addWorksheet("Summary");
  summary.columns = [
    { header: "Field", key: "field", width: 28 },
    { header: "Value", key: "value", width: 64 }
  ];
  summary.addRows(projectReportSummaryRows(input, summaryData));
  summary.getRow(1).font = { bold: true };

  const successful = workbook.addWorksheet("Successful sites detail");
  successful.columns = [
    { header: "Project", key: "project", width: 18 },
    { header: "Site", key: "site", width: 28 },
    { header: "Profile URL", key: "profileUrl", width: 48 },
    { header: "Placed URL", key: "placedUrl", width: 48 },
    { header: "Anchor", key: "anchor", width: 28 },
    { header: "Fallback", key: "fallback", width: 18 },
    { header: "Public link class", key: "publicLinkClass", width: 22 },
    { header: "Verification reason", key: "publicLinkReason", width: 48 },
    { header: "Placed at", key: "placedAt", width: 24 }
  ];
  successful.addRows(rows.successfulSites);
  successful.getRow(1).font = { bold: true };

  const failed = workbook.addWorksheet("Unsuccessful sites");
  failed.columns = [
    { header: "Project", key: "project", width: 18 },
    { header: "Site", key: "site", width: 28 },
    { header: "Stage", key: "stage", width: 20 },
    { header: "Message", key: "message", width: 64 },
    { header: "Type", key: "type", width: 18 },
    { header: "Created at", key: "createdAt", width: 24 }
  ];
  failed.addRows(rows.unsuccessfulSites);
  failed.getRow(1).font = { bold: true };

  return { workbook, summary: summaryData };
}
