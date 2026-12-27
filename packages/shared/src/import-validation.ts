import { EXECUTOR_TYPES, SITE_STATUSES, type SiteImportRow, type ValidationIssue } from "./types.js";

const SECRET_COLUMN_PATTERNS = [
  /pass(word)?/i,
  /парол/i,
  /token/i,
  /secret/i,
  /api[_ -]?key/i,
  /credential/i,
  /cookie/i,
  /proxy[_ -]?login/i,
  /proxy[_ -]?password/i,
  /ssh/i,
  /private[_ -]?key/i
];

export const SITE_IMPORT_TEMPLATE_COLUMNS = [
  "url",
  "domain",
  "status",
  "supportsAnchor",
  "supportsDescription",
  "requiresEmail",
  "requiresCaptcha",
  "requiresProxy",
  "automationAllowed",
  "executorType",
  "notes"
] as const;

export function findSecretLikeColumns(columns: string[]): string[] {
  return columns.filter((column) => SECRET_COLUMN_PATTERNS.some((pattern) => pattern.test(column)));
}

export function normalizeDomain(input: string): string {
  try {
    const url = input.includes("://") ? new URL(input) : new URL(`https://${input}`);
    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return input.trim().toLowerCase().replace(/^www\./, "");
  }
}

export function isValidUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

export function parseBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value > 0;
  if (typeof value !== "string") return false;
  return ["1", "true", "yes", "y", "да", "истина"].includes(value.trim().toLowerCase());
}

export function validateSiteImportRows(rows: SiteImportRow[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    if (!row.url || !isValidUrl(row.url)) {
      issues.push({ row: rowNumber, field: "url", message: "URL must include http:// or https:// protocol" });
    }

    if (row.status && !SITE_STATUSES.includes(row.status)) {
      issues.push({ row: rowNumber, field: "status", message: `Unsupported site status: ${row.status}` });
    }

    if (row.executorType && !EXECUTOR_TYPES.includes(row.executorType)) {
      issues.push({ row: rowNumber, field: "executorType", message: `Unsupported executor type: ${row.executorType}` });
    }

    if (row.automationAllowed) {
      issues.push({
        row: rowNumber,
        field: "automationAllowed",
        message: "General site import cannot enable automation; use the permission-evidence workflow first"
      });
    }
  });

  return issues;
}
