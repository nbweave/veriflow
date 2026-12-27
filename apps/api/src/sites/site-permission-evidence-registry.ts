import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { normalizeDomain } from "@veriflow/shared";

export const SITE_PERMISSION_EVIDENCE_TYPES = [
  "owned",
  "synthetic",
  "site-owner-approved",
  "written-permission",
  "terms-permit-automation",
  "public-registration-reviewed"
] as const;

export const SITE_MUTATION_PERMISSION_SCOPES = ["content:publish", "automation:execute"] as const;

export type SitePermissionEvidenceType = (typeof SITE_PERMISSION_EVIDENCE_TYPES)[number];

export interface SitePermissionEvidenceIntakeDto {
  source: string;
  apply?: boolean;
  entries?: unknown[];
  csv?: string;
}

export interface SitePermissionEvidenceEntry {
  domain: string;
  evidenceType: SitePermissionEvidenceType;
  evidenceReference: string;
  note?: string;
  row: number;
}

export interface ParsedSitePermissionEvidenceRegistry {
  source: string;
  apply: boolean;
  digest: string;
  entries: SitePermissionEvidenceEntry[];
}

export interface SitePermissionEvidenceRegistryIssue {
  row?: number;
  field: string;
  message: string;
}

export class SitePermissionEvidenceRegistryError extends Error {
  constructor(readonly issues: SitePermissionEvidenceRegistryIssue[]) {
    super("Permission evidence registry validation failed");
  }
}

const JSON_ENTRY_FIELDS = new Set([
  "domain",
  "evidenceType",
  "evidence_type",
  "evidenceReference",
  "evidence_reference",
  "note"
]);
const MAX_REGISTRY_ENTRIES = 5_000;
const MAX_SOURCE_LENGTH = 300;
const MAX_REFERENCE_LENGTH = 1_500;
const MAX_NOTE_LENGTH = 2_000;

export function parseSitePermissionEvidenceRegistry(input: SitePermissionEvidenceIntakeDto): ParsedSitePermissionEvidenceRegistry {
  const issues: SitePermissionEvidenceRegistryIssue[] = [];
  const source = readRequiredString(input?.source, "source", issues, undefined, MAX_SOURCE_LENGTH);
  const apply = input?.apply === undefined ? false : input.apply;
  if (typeof apply !== "boolean") {
    issues.push({ field: "apply", message: "apply must be a boolean; omit it for dry-run" });
  }

  const hasEntries = Array.isArray(input?.entries);
  const hasCsv = typeof input?.csv === "string";
  if (hasEntries === hasCsv) {
    issues.push({ field: "registry", message: "Provide exactly one of entries or csv" });
  }

  let rawEntries: Array<{ value: unknown; row: number }> = [];
  if (hasEntries) {
    rawEntries = input.entries!.map((value, index) => ({ value, row: index + 1 }));
  } else if (hasCsv) {
    rawEntries = parseCsvEntries(input.csv!, issues);
  }

  if (!rawEntries.length && !issues.some((issue) => issue.field === "csv")) {
    issues.push({ field: "registry", message: "Registry must contain at least one entry" });
  }
  if (rawEntries.length > MAX_REGISTRY_ENTRIES) {
    issues.push({ field: "registry", message: `Registry cannot contain more than ${MAX_REGISTRY_ENTRIES} entries` });
  }

  const entries = rawEntries.map(({ value, row }) => parseEntry(value, row, issues)).filter(isDefined);
  const firstRowByDomain = new Map<string, number>();
  for (const entry of entries) {
    const firstRow = firstRowByDomain.get(entry.domain);
    if (firstRow !== undefined) {
      issues.push({
        row: entry.row,
        field: "domain",
        message: `Duplicate normalized domain ${entry.domain}; first seen at row ${firstRow}`
      });
    } else {
      firstRowByDomain.set(entry.domain, entry.row);
    }
  }

  if (issues.length) throw new SitePermissionEvidenceRegistryError(issues);

  const canonical = {
    source,
    entries: entries.map(({ domain, evidenceType, evidenceReference, note, row }) => ({
      domain,
      evidenceType,
      evidenceReference,
      ...(note ? { note } : {}),
      row
    }))
  };
  return {
    source,
    apply: apply as boolean,
    entries,
    digest: createHash("sha256").update(JSON.stringify(canonical)).digest("hex")
  };
}

export function permissionSourceForEvidence(entry: SitePermissionEvidenceEntry) {
  return `${entry.evidenceType}: ${entry.evidenceReference}`;
}

export function permissionScopesForEvidence(_entry: Pick<SitePermissionEvidenceEntry, "evidenceType">) {
  return [...SITE_MUTATION_PERMISSION_SCOPES];
}

export function permissionEvidenceMarker(digest: string) {
  return `[permission-evidence:${digest}]`;
}

export function permissionEvidenceHistoryReason(
  registry: Pick<ParsedSitePermissionEvidenceRegistry, "source" | "digest">,
  entry: SitePermissionEvidenceEntry,
  status: string,
  previousPermissionSource: string | null
) {
  const parts = [
    permissionEvidenceMarker(registry.digest),
    `source=${singleLine(registry.source)}`,
    `row=${entry.row}`,
    `type=${entry.evidenceType}`,
    `reference=${singleLine(entry.evidenceReference)}`,
    entry.note ? `note=${singleLine(entry.note)}` : undefined,
    previousPermissionSource ? `previous=${singleLine(previousPermissionSource)}` : undefined,
    `status=${status} (unchanged)`
  ].filter(isDefined);
  return `Permission evidence recorded: ${parts.join("; ")}`;
}

function parseCsvEntries(csv: string, issues: SitePermissionEvidenceRegistryIssue[]) {
  if (!csv.trim()) return [];
  let records: Record<string, unknown>[];
  try {
    records = parse(csv, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      trim: true,
      relax_column_count: false
    }) as Record<string, unknown>[];
  } catch (error) {
    issues.push({ field: "csv", message: `CSV parse failed: ${error instanceof Error ? error.message : String(error)}` });
    return [];
  }

  const headers = records.length ? Object.keys(records[0]) : readCsvHeader(csv);
  const unknownHeaders = headers.filter((header) => !JSON_ENTRY_FIELDS.has(header));
  if (unknownHeaders.length) {
    issues.push({ field: "csv", message: `Unknown CSV columns: ${unknownHeaders.join(", ")}` });
  }
  for (const pair of [["evidenceType", "evidence_type"], ["evidenceReference", "evidence_reference"]] as const) {
    if (pair.every((header) => headers.includes(header))) {
      issues.push({ field: "csv", message: `Use only one of ${pair.join(" or ")}` });
    }
  }
  return records.map((value, index) => ({ value, row: index + 2 }));
}

function readCsvHeader(csv: string) {
  try {
    const rows = parse(csv, { bom: true, to_line: 1, trim: true }) as string[][];
    return rows[0] ?? [];
  } catch {
    return [];
  }
}

function parseEntry(value: unknown, row: number, issues: SitePermissionEvidenceRegistryIssue[]): SitePermissionEvidenceEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    issues.push({ row, field: "entry", message: "Entry must be an object" });
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter((field) => !JSON_ENTRY_FIELDS.has(field));
  if (unknownFields.length) {
    issues.push({ row, field: "entry", message: `Unknown fields: ${unknownFields.join(", ")}` });
  }
  if (record.evidenceType !== undefined && record.evidence_type !== undefined) {
    issues.push({ row, field: "evidenceType", message: "Use only one of evidenceType or evidence_type" });
  }
  if (record.evidenceReference !== undefined && record.evidence_reference !== undefined) {
    issues.push({ row, field: "evidenceReference", message: "Use only one of evidenceReference or evidence_reference" });
  }

  const rawDomain = readRequiredString(record.domain, "domain", issues, row, 500);
  const domain = normalizeDomain(rawDomain);
  if (!isValidDomain(domain)) {
    issues.push({ row, field: "domain", message: `Invalid domain: ${rawDomain || "(blank)"}` });
  }

  const rawType = readRequiredString(
    record.evidenceType ?? record.evidence_type,
    "evidenceType",
    issues,
    row,
    80
  ).toLowerCase();
  const evidenceType = SITE_PERMISSION_EVIDENCE_TYPES.find((type) => type === rawType);
  if (rawType && !evidenceType) {
    issues.push({
      row,
      field: "evidenceType",
      message: `Unknown evidence type ${rawType}; allowed: ${SITE_PERMISSION_EVIDENCE_TYPES.join(", ")}`
    });
  }

  const evidenceReference = readRequiredString(
    record.evidenceReference ?? record.evidence_reference,
    "evidenceReference",
    issues,
    row,
    MAX_REFERENCE_LENGTH
  );
  const note = readOptionalString(record.note, "note", issues, row, MAX_NOTE_LENGTH);
  if (!domain || !isValidDomain(domain) || !evidenceType || !evidenceReference) return undefined;
  return { domain, evidenceType, evidenceReference, ...(note ? { note } : {}), row };
}

function readRequiredString(
  value: unknown,
  field: string,
  issues: SitePermissionEvidenceRegistryIssue[],
  row: number | undefined,
  maxLength: number
) {
  if (typeof value !== "string") {
    issues.push({ ...(row === undefined ? {} : { row }), field, message: `${field} must be a string` });
    return "";
  }
  const normalized = value.trim();
  if (!normalized) {
    issues.push({ ...(row === undefined ? {} : { row }), field, message: `${field} cannot be blank` });
  } else if (normalized.length > maxLength) {
    issues.push({ ...(row === undefined ? {} : { row }), field, message: `${field} cannot exceed ${maxLength} characters` });
  }
  return normalized;
}

function readOptionalString(
  value: unknown,
  field: string,
  issues: SitePermissionEvidenceRegistryIssue[],
  row: number,
  maxLength: number
) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    issues.push({ row, field, message: `${field} must be a string` });
    return undefined;
  }
  const normalized = value.trim();
  if (!normalized) {
    issues.push({ row, field, message: `${field} cannot contain only whitespace` });
    return undefined;
  }
  if (normalized.length > maxLength) {
    issues.push({ row, field, message: `${field} cannot exceed ${maxLength} characters` });
  }
  return normalized;
}

function isValidDomain(domain: string) {
  if (!domain || domain.length > 253 || domain.includes("/") || domain.includes(" ")) return false;
  return domain.split(".").every((label) => Boolean(label) && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

function singleLine(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
