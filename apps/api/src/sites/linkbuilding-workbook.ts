import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { isValidUrl, normalizeDomain } from "@veriflow/shared";

export interface LinkbuildingWorkbookOptions {
  includeSheets?: string[];
  excludeSheets?: string[];
  includeTypes?: string[];
  minDr?: number;
  limit?: number;
}

export interface LinkbuildingSourceRow {
  sheet: string;
  rowNumber: number;
  domain: string;
  url: string;
  linkType?: string;
  linkAttribute?: string;
  dr?: number;
  traffic?: number;
  indexedProfilePages?: number;
  referringDomains?: number;
  linkedDomains?: number;
  outboundRatio?: number;
  exampleUrl?: string;
  exampleClass?: WorkbookPlacementClass;
  exampleDomain?: string;
  registrationUrl?: string;
  placementUrl?: string;
  sourceDisposition: WorkbookSourceDisposition;
  anchorAllowed?: boolean;
  requiresEmail?: boolean;
  requiresProxy?: boolean;
  captchaType?: string;
  requiresCaptcha: boolean;
  requiresEmailKnown?: boolean;
  requiresProxyKnown?: boolean;
  requiresCaptchaKnown?: boolean;
  notes?: string;
  problem?: string;
  comment?: string;
}

export interface LinkbuildingInstructionRow {
  sheet: string;
  rowNumber: number;
  domain: string;
  url: string;
  exampleUrl?: string;
  notes: string;
}

export interface LinkbuildingCandidate {
  domain: string;
  url: string;
  sourceSheets: string[];
  linkTypes: string[];
  linkAttributes: string[];
  maxDr?: number;
  maxTraffic?: number;
  maxIndexedProfilePages?: number;
  maxReferringDomains?: number;
  maxLinkedDomains?: number;
  maxOutboundRatio?: number;
  exampleUrls: string[];
  exampleClasses: WorkbookPlacementClass[];
  exampleDomains: string[];
  registrationUrls?: string[];
  placementUrls?: string[];
  captchaTypes?: string[];
  capabilityUnknowns?: Array<"requiresEmail" | "requiresProxy" | "requiresCaptcha">;
  sourceDispositions: WorkbookSourceDisposition[];
  supportsAnchor: boolean;
  supportsDescription: boolean;
  requiresEmail: boolean;
  requiresCaptcha: boolean;
  requiresProxy: boolean;
  automationAllowed: boolean;
  executorType: "playwright";
  status: "candidate";
  priority: number;
  notes: string;
  instructionTexts?: string[];
  problems?: string[];
  comments?: string[];
  rows: Array<{ sheet: string; rowNumber: number }>;
}

export type WorkbookPlacementClass = "profile" | "content" | "forum" | "root_slug" | "query_based" | "unknown";
export type WorkbookSourceDisposition = "normal" | "duplicate_source";

export interface LinkbuildingWorkbookResult {
  sourceRows: LinkbuildingSourceRow[];
  instructionRows: LinkbuildingInstructionRow[];
  candidates: LinkbuildingCandidate[];
  skipped: {
    empty: number;
    deleted: number;
    invalidDomain: number;
    sheetFiltered: number;
    typeFiltered: number;
    minDr: number;
  };
  sheets: Array<{ name: string; rows: number; acceptedRows: number }>;
}

interface SheetColumns {
  domain: number;
  url?: number;
  dr?: number;
  traffic?: number;
  indexedProfilePages?: number;
  referringDomains?: number;
  linkedDomains?: number;
  outboundRatio?: number;
  linkAttribute?: number;
  linkType?: number;
  example?: number;
  registrationUrl?: number;
  placementUrl?: number;
  anchorAllowed?: number;
  requiresEmail?: number;
  requiresProxy?: number;
  captchaType?: number;
  notes?: number;
  problem?: number;
  comment?: number;
}

export async function parseLinkbuildingWorkbook(path: string, options: LinkbuildingWorkbookOptions = {}): Promise<LinkbuildingWorkbookResult> {
  const workbook = await loadCompatibleWorkbook(path);

  const includeSheets = normalizeFilterSet(options.includeSheets);
  const excludeSheets = normalizeFilterSet(options.excludeSheets);
  const includeTypes = normalizeFilterSet(options.includeTypes);
  const skipped: LinkbuildingWorkbookResult["skipped"] = {
    empty: 0,
    deleted: 0,
    invalidDomain: 0,
    sheetFiltered: 0,
    typeFiltered: 0,
    minDr: 0
  };
  const sourceRows: LinkbuildingSourceRow[] = [];
  const instructionRows: LinkbuildingInstructionRow[] = [];
  const sheets: LinkbuildingWorkbookResult["sheets"] = [];

  workbook.eachSheet((worksheet) => {
    const sheetName = worksheet.name;
    if (includeSheets && !includeSheets.has(normalizeFilterValue(sheetName))) {
      skipped.sheetFiltered += Math.max(0, worksheet.rowCount - 1);
      return;
    }
    if (excludeSheets?.has(normalizeFilterValue(sheetName))) {
      skipped.sheetFiltered += Math.max(0, worksheet.rowCount - 1);
      return;
    }

    if (isInstructionSheet(sheetName)) {
      const rows = parseInstructionRows(worksheet);
      instructionRows.push(...rows);
      sourceRows.push(...rows.map(instructionToSourceRow));
      sheets.push({ name: sheetName, rows: nonEmptyRowCount(worksheet), acceptedRows: rows.length });
      return;
    }

    const header = rowValues(worksheet.getRow(1));
    const columns = resolveSheetColumns(header);
    const normalizedSitesSchema = isNormalizedSitesHeader(header);
    let acceptedRows = 0;

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const values = rowValues(row);
      if (!values.some(Boolean)) {
        skipped.empty += 1;
        return;
      }

      const rawType = get(values, columns.linkType);
      const linkType = rawType ? normalizeWhitespace(rawType) : undefined;
      const fillArgb = readCellFillArgb(row.getCell(columns.domain + 1));
      if (isDeletedRow(values, linkType) || isDeletedFill(fillArgb)) {
        skipped.deleted += 1;
        return;
      }
      if (includeTypes && (!linkType || !includeTypes.has(normalizeFilterValue(linkType)))) {
        skipped.typeFiltered += 1;
        return;
      }

      const dr = parseNumber(get(values, columns.dr));
      if (options.minDr !== undefined && (dr === undefined || dr < options.minDr)) {
        skipped.minDr += 1;
        return;
      }

      const rowText = values.join(" ");
      const urls = extractUrls(rowText);
      const rawDomain = get(values, columns.domain);
      const rawRegistrationUrl = get(values, columns.registrationUrl);
      const rawPlacementUrl = get(values, columns.placementUrl);
      const rawExampleUrl = get(values, columns.example);
      const registrationUrl = normalizeHttpUrl(rawRegistrationUrl);
      const placementUrl = normalizeHttpUrl(rawPlacementUrl);
      const explicitExampleUrl = firstUsefulPlacementUrl(rawExampleUrl);
      const exampleUrl = normalizedSitesSchema ? explicitExampleUrl : explicitExampleUrl ?? urls.find(isUsefulPlacementExampleUrl);
      const domain = normalizedSitesSchema ? normalizeDomainCandidate(rawDomain) : resolveRowDomain(rawDomain, exampleUrl);
      if (!domain) {
        skipped.invalidDomain += 1;
        return;
      }

      const workbookUrl = normalizeHttpUrl(get(values, columns.url));
      if (
        normalizedSitesSchema &&
        ((normalizeOptional(get(values, columns.url)) && (!workbookUrl || !isSafeSameSiteUrl(workbookUrl, domain))) ||
          (normalizeOptional(rawRegistrationUrl) && (!registrationUrl || !isSafeSameSiteUrl(registrationUrl, domain))) ||
          (normalizeOptional(rawPlacementUrl) && (!placementUrl || !isSafeSameSiteUrl(placementUrl, domain))) ||
          (normalizeOptional(rawExampleUrl) && (!exampleUrl || !isSafeSameSiteUrl(exampleUrl, domain))))
      ) {
        skipped.invalidDomain += 1;
        return;
      }
      const url = workbookUrl && isSafeSameSiteUrl(workbookUrl, domain) ? workbookUrl : `https://${domain}/`;
      if (!isValidUrl(url)) {
        skipped.invalidDomain += 1;
        return;
      }

      const normalizedNotes = normalizedSitesSchema
        ? buildNormalizedRowNotes({
            notes: normalizeOptional(get(values, columns.notes)),
            registrationUrl,
            placementUrl,
            platformType: linkType,
            captchaType: normalizeOptional(get(values, columns.captchaType))
          })
        : normalizeOptional(get(values, columns.notes));
      const explicitRequiresEmail = parseOptionalBoolean(get(values, columns.requiresEmail));
      const explicitRequiresProxy = parseOptionalBoolean(get(values, columns.requiresProxy));
      const rawCaptchaType = normalizeOptional(get(values, columns.captchaType));
      const captchaType = normalizeCaptchaType(rawCaptchaType);
      sourceRows.push({
        sheet: sheetName,
        rowNumber,
        domain,
        url,
        linkType,
        linkAttribute: normalizeOptional(get(values, columns.linkAttribute)),
        dr,
        traffic: parseNumber(get(values, columns.traffic)),
        indexedProfilePages: parseNumber(get(values, columns.indexedProfilePages)),
        referringDomains: parseNumber(get(values, columns.referringDomains)),
        linkedDomains: parseNumber(get(values, columns.linkedDomains)),
        outboundRatio: parseNumber(get(values, columns.outboundRatio)),
        exampleUrl,
        exampleClass: exampleUrl ? classifyWorkbookPlacementUrl(exampleUrl) : undefined,
        exampleDomain: exampleUrl ? normalizeDomain(exampleUrl) : undefined,
        registrationUrl,
        placementUrl,
        sourceDisposition: isDuplicateSourceFill(fillArgb) ? "duplicate_source" : "normal",
        anchorAllowed: resolveAnchorAllowed(get(values, columns.anchorAllowed), header),
        requiresEmail: explicitRequiresEmail,
        requiresProxy: explicitRequiresProxy,
        captchaType,
        requiresCaptcha: Boolean(captchaType),
        requiresEmailKnown: explicitRequiresEmail !== undefined,
        requiresProxyKnown: explicitRequiresProxy !== undefined,
        requiresCaptchaKnown: rawCaptchaType !== undefined,
        notes: normalizedNotes,
        problem: normalizeOptional(get(values, columns.problem)),
        comment: normalizeOptional(get(values, columns.comment))
      });
      acceptedRows += 1;
    });

    sheets.push({ name: sheetName, rows: Math.max(0, worksheet.rowCount - 1), acceptedRows });
  });

  const candidates = buildCandidates(sourceRows).slice(0, options.limit ?? Number.POSITIVE_INFINITY);
  return { sourceRows, instructionRows, candidates, skipped, sheets };
}

async function loadCompatibleWorkbook(path: string) {
  const input = await readFile(path);
  const archive = await assertSafeWorkbookArchive(input);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(input as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    return workbook;
  } catch (originalError) {
    const normalizedInput = await normalizePrefixedSpreadsheetXml(archive);
    if (!normalizedInput) throw originalError;
    const compatibleWorkbook = new ExcelJS.Workbook();
    try {
      await compatibleWorkbook.xlsx.load(normalizedInput as unknown as Parameters<typeof compatibleWorkbook.xlsx.load>[0]);
      return compatibleWorkbook;
    } catch (fallbackError) {
      throw new Error(
        `Unable to read workbook after OOXML namespace compatibility fallback: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
        { cause: originalError }
      );
    }
  }
}

const MAX_WORKBOOK_BYTES = 25 * 1024 * 1024;
const MAX_WORKBOOK_ENTRIES = 2_000;
const MAX_WORKBOOK_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_WORKBOOK_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

async function assertSafeWorkbookArchive(input: Buffer) {
  if (input.byteLength > MAX_WORKBOOK_BYTES) throw new Error(`Workbook exceeds ${MAX_WORKBOOK_BYTES} bytes`);
  const archive = await JSZip.loadAsync(input, { createFolders: false });
  const entries = Object.entries(archive.files);
  if (entries.length > MAX_WORKBOOK_ENTRIES) throw new Error(`Workbook contains more than ${MAX_WORKBOOK_ENTRIES} ZIP entries`);
  let totalUncompressedBytes = 0;
  for (const [name, entry] of entries) {
    const originalName = entry.unsafeOriginalName ?? name;
    if (originalName.startsWith("/") || originalName.split("/").includes("..")) throw new Error("Workbook contains an unsafe ZIP entry path");
    const declaredSize = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
    if (!Number.isSafeInteger(declaredSize) || declaredSize < 0 || declaredSize > MAX_WORKBOOK_ENTRY_BYTES) {
      throw new Error(`Workbook ZIP entry exceeds ${MAX_WORKBOOK_ENTRY_BYTES} bytes`);
    }
    totalUncompressedBytes += declaredSize;
    if (totalUncompressedBytes > MAX_WORKBOOK_UNCOMPRESSED_BYTES) {
      throw new Error(`Workbook expands beyond ${MAX_WORKBOOK_UNCOMPRESSED_BYTES} bytes`);
    }
    if (!entry.dir && /\.(?:xml|rels)$/i.test(name)) {
      const xml = await entry.async("string");
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Workbook XML document types and entities are forbidden");
    }
  }
  return archive;
}

async function normalizePrefixedSpreadsheetXml(archive: JSZip) {
  let changed = false;
  const spreadsheetXml = Object.keys(archive.files).filter((name) =>
    /^(?:xl\/workbook\.xml|xl\/styles\.xml|xl\/sharedStrings\.xml|xl\/worksheets\/[^/]+\.xml|xl\/tables\/[^/]+\.xml)$/i.test(name)
  );
  for (const name of spreadsheetXml) {
    const entry = archive.file(name);
    if (!entry) continue;
    const xml = await entry.async("string");
    if (!xml.includes('xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"')) continue;
    const normalized = xml
      .replace(/(<\/?)(?:x):/g, "$1")
      .replace(
        'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"',
        'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
      );
    archive.file(name, normalized);
    changed = true;
  }
  for (const name of Object.keys(archive.files).filter((entryName) => /(?:^|\/)\_rels\/[^/]+\.rels$/i.test(entryName))) {
    const entry = archive.file(name);
    if (!entry) continue;
    const xml = await entry.async("string");
    const sourceDirectory = name === "_rels/.rels" ? "" : name.replace(/\/_rels\/[^/]+\.rels$/i, "");
    const normalized = xml.replace(/Target="\/([^"#?]+)([?#][^"]*)?"/g, (_match, absolutePath: string, suffix: string | undefined) => {
      const relativePath = sourceDirectory ? posix.relative(sourceDirectory, absolutePath) : absolutePath;
      return `Target="${relativePath}${suffix ?? ""}"`;
    });
    if (normalized === xml) continue;
    archive.file(name, normalized);
    changed = true;
  }
  return changed ? archive.generateAsync({ type: "nodebuffer" }) : null;
}

export function buildCandidates(rows: LinkbuildingSourceRow[]): LinkbuildingCandidate[] {
  const byDomain = new Map<string, LinkbuildingSourceRow[]>();
  for (const row of rows) {
    const bucket = byDomain.get(row.domain) ?? [];
    bucket.push(row);
    byDomain.set(row.domain, bucket);
  }

  return [...byDomain.entries()]
    .map(([domain, domainRows]) => {
      const sortedRows = [...domainRows].sort(rowSort);
      const primary = sortedRows[0];
      const maxDr = maxDefined(domainRows.map((row) => row.dr));
      const maxTraffic = maxDefined(domainRows.map((row) => row.traffic));
      const maxIndexedProfilePages = maxDefined(domainRows.map((row) => row.indexedProfilePages));
      const maxReferringDomains = maxDefined(domainRows.map((row) => row.referringDomains));
      const maxLinkedDomains = maxDefined(domainRows.map((row) => row.linkedDomains));
      const maxOutboundRatio = maxDefined(domainRows.map((row) => row.outboundRatio));
      const linkTypes = unique(domainRows.map((row) => row.linkType).filter(isString));
      const linkAttributes = unique(domainRows.map((row) => row.linkAttribute).filter(isString));
      const sourceSheets = unique(domainRows.map((row) => row.sheet));
      const exampleUrls = unique(domainRows.map((row) => row.exampleUrl).filter(isString)).slice(0, 5);
      const exampleClasses = unique(domainRows.map((row) => row.exampleClass).filter((value): value is WorkbookPlacementClass => Boolean(value)));
      const exampleDomains = unique(domainRows.map((row) => row.exampleDomain).filter(isString));
      const registrationUrls = unique(domainRows.map((row) => row.registrationUrl).filter(isString));
      const placementUrls = unique(domainRows.map((row) => row.placementUrl).filter(isString));
      const captchaTypes = unique(domainRows.map((row) => row.captchaType).filter(isString));
      const sourceDispositions = unique(domainRows.map((row) => row.sourceDisposition));
      const requiresCaptcha = domainRows.some((row) => row.requiresCaptcha);
      const supportsAnchor = resolveCandidateSupportsAnchor(domainRows);
      const requiresEmail = resolveCandidateRequiresEmail(domainRows);
      const instructionTexts = unique(domainRows.map((row) => row.notes).filter(isString));
      const problems = unique(domainRows.map((row) => row.problem).filter(isString));
      const comments = unique(domainRows.map((row) => row.comment).filter(isString));
      const priority = Math.round((maxDr ?? 0) * 10 + typePriority(linkTypes));
      const capabilityUnknowns = resolveCapabilityUnknowns(domainRows);

      return {
        domain,
        url: primary.url,
        sourceSheets,
        linkTypes,
        linkAttributes,
        maxDr,
        maxTraffic,
        maxIndexedProfilePages,
        maxReferringDomains,
        maxLinkedDomains,
        maxOutboundRatio,
        exampleUrls,
        exampleClasses,
        exampleDomains,
        registrationUrls,
        placementUrls,
        captchaTypes,
        capabilityUnknowns,
        sourceDispositions,
        supportsAnchor,
        supportsDescription: true,
        requiresEmail,
        requiresCaptcha,
        requiresProxy: domainRows.some((row) => row.requiresProxy === true),
        automationAllowed: false,
        executorType: "playwright" as const,
        status: "candidate" as const,
        priority,
        notes: buildCandidateNotes({
          sourceSheets,
          linkTypes,
          linkAttributes,
          maxDr,
          maxTraffic,
          maxIndexedProfilePages,
          maxReferringDomains,
          maxLinkedDomains,
          maxOutboundRatio,
          exampleUrls,
          problems,
          comments,
          capabilityUnknowns,
          rows: domainRows
        }),
        instructionTexts,
        problems,
        comments,
        rows: domainRows.map((row) => ({ sheet: row.sheet, rowNumber: row.rowNumber }))
      };
    })
    .sort((a, b) => b.priority - a.priority || a.domain.localeCompare(b.domain));
}

function resolveSheetColumns(header: string[]): SheetColumns {
  if (isNormalizedSitesHeader(header)) {
    return {
      url: findExactHeader(header, "url"),
      domain: findExactHeader(header, "domain") ?? 1,
      registrationUrl: findExactHeader(header, "registration_url"),
      placementUrl: findExactHeader(header, "placement_url"),
      example: findExactHeader(header, "example_placement_url"),
      linkType: findExactHeader(header, "platform_type"),
      requiresEmail: findExactHeader(header, "requires_email"),
      requiresProxy: findExactHeader(header, "requires_proxy"),
      captchaType: findExactHeader(header, "captcha_type"),
      notes: findExactHeader(header, "notes")
    };
  }
  const firstHeader = normalizeFilterValue(header[0] ?? "");
  if (!hasKnownHeader(header)) {
    return {
      domain: 0,
      dr: 1,
      linkAttribute: 3,
      linkType: 4
    };
  }

  const domain = firstHeader.includes("тип ссылки") ? 1 : 0;
  return {
    domain,
    dr: findHeader(header, /^dr$/i),
    traffic: findHeader(header, /traffic/i),
    indexedProfilePages: findHeader(header, /страниц.*(?:профил|индекс)|indexed.*profile/i),
    referringDomains: findHeader(header, /referring\s+domains?/i),
    linkedDomains: findHeader(header, /linked\s+domains?/i),
    outboundRatio: findHeader(header, /соотношение|ratio/i),
    linkAttribute: findHeader(header, /dof|nofollow|dof\/nof/i),
    linkType: findHeader(header, /тип.*ссыл/i),
    example: findHeader(header, /пример/i),
    anchorAllowed: findHeader(header, /анкор/i),
    notes: findHeader(header, /дополнение|инструкц|note/i),
    problem: findHeader(header, /^проблема$|^problem$/i),
    comment: findHeader(header, /^комментар|^comment/i)
  };
}

function isNormalizedSitesHeader(header: string[]) {
  const normalized = new Set(header.map((value) => normalizeFilterValue(value)));
  return [
    "url",
    "domain",
    "registration_url",
    "placement_url",
    "example_placement_url",
    "platform_type",
    "requires_email",
    "requires_proxy",
    "captcha_type",
    "notes"
  ].every((column) => normalized.has(column));
}

function findExactHeader(header: string[], value: string) {
  const index = header.findIndex((cell) => normalizeFilterValue(cell) === value);
  return index >= 0 ? index : undefined;
}

function hasKnownHeader(header: string[]) {
  return header.some((value) => /^(dr|traffic)$/i.test(value) || /dof|nofollow|тип.*ссыл|пример|анкор|дополнение|инструкц|комментар|note/i.test(value));
}

function isInstructionSheet(sheetName: string) {
  return /инструкц/i.test(sheetName);
}

function parseInstructionRows(worksheet: ExcelJS.Worksheet): LinkbuildingInstructionRow[] {
  const rows: LinkbuildingInstructionRow[] = [];
  worksheet.eachRow((row, rowNumber) => {
    const values = rowValues(row);
    if (!values.some(Boolean)) return;

    const domain = resolveRowDomain(values[0], values.slice(1).join(" "));
    const notes = normalizeOptional(values.slice(1).join(" "));
    if (!domain || !notes) return;

    rows.push({
      sheet: worksheet.name,
      rowNumber,
      domain,
      url: `https://${domain}/`,
      exampleUrl: extractUrls(notes).filter(isUsefulPlacementExampleUrl).at(-1),
      notes: `Instruction: ${notes}`
    });
  });
  return rows;
}

function instructionToSourceRow(row: LinkbuildingInstructionRow): LinkbuildingSourceRow {
  return {
    sheet: row.sheet,
    rowNumber: row.rowNumber,
    domain: row.domain,
    url: row.url,
    exampleUrl: row.exampleUrl,
    exampleClass: row.exampleUrl ? classifyWorkbookPlacementUrl(row.exampleUrl) : undefined,
    exampleDomain: row.exampleUrl ? normalizeDomain(row.exampleUrl) : undefined,
    sourceDisposition: "normal",
    requiresCaptcha: false,
    requiresCaptchaKnown: false,
    requiresEmailKnown: false,
    requiresProxyKnown: false,
    notes: row.notes
  };
}

function nonEmptyRowCount(worksheet: ExcelJS.Worksheet) {
  let count = 0;
  worksheet.eachRow((row) => {
    if (rowValues(row).some(Boolean)) count += 1;
  });
  return count;
}

function rowValues(row: ExcelJS.Row): string[] {
  const values: string[] = [];
  row.eachCell({ includeEmpty: true }, (cell, columnNumber) => {
    values[columnNumber - 1] = cellToText(cell);
  });
  return values;
}

function cellToText(cell: ExcelJS.Cell): string {
  const value = cell.value;
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value).trim();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    const record = value as unknown as Record<string, unknown>;
    if (typeof record.text === "string") return record.text.trim();
    const nestedText = asRecord(record.text);
    if (Array.isArray(nestedText?.richText)) {
      return richTextToString(nestedText.richText);
    }
    if ("result" in value && value.result !== undefined && value.result !== null) return String(value.result).trim();
    if ("richText" in value && Array.isArray(value.richText)) {
      return richTextToString(value.richText);
    }
    if ("hyperlink" in value && typeof value.hyperlink === "string") return value.hyperlink.trim();
  }
  const displayText: unknown = cell.text;
  if (typeof displayText === "string") return displayText.trim();
  const displayRecord = asRecord(displayText);
  if (Array.isArray(displayRecord?.richText)) return richTextToString(displayRecord.richText);
  return "";
}

function richTextToString(parts: Array<{ text?: unknown }>) {
  return parts.map((part) => (part && "text" in part ? String(part.text ?? "") : "")).join("").trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function resolveRowDomain(rawDomain: string | undefined, exampleUrl: string | undefined) {
  const fromCell = normalizeDomainCandidate(rawDomain);
  if (fromCell) return fromCell;
  if (exampleUrl) return normalizeDomain(exampleUrl);
  return undefined;
}

function normalizeDomainCandidate(input: string | undefined) {
  const value = normalizeOptional(input);
  if (!value) return undefined;
  const firstToken = value.split(/\s+/)[0]?.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (!firstToken || /^(сабмиты|крауд|тип|важно!?|\d+[.)])$/i.test(firstToken)) return undefined;
  if (!/^[a-z0-9а-яё.-]+\.(?:[a-zа-яё]{2,}|xn--[a-z0-9-]{2,})$/i.test(firstToken)) return undefined;
  if (/\.(?:html?|php|aspx?|jsp)$/i.test(firstToken)) return undefined;
  return normalizeDomain(firstToken);
}

function firstUsefulPlacementUrl(input: string | undefined) {
  return extractUrls(input ?? "").find(isUsefulPlacementExampleUrl);
}

export function isUsefulPlacementExampleUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    const host = normalizeDomain(url.toString());
    if (!host || host === "google.com" || host.endsWith(".google.com")) return false;
    if (["prnt.sc", "imgur.com", "gyazo.com"].includes(host.replace(/^www\./, ""))) return false;
    const pathname = url.pathname.replace(/\/+$/, "");
    const route = `${pathname}${url.search}`.toLowerCase();
    if (/(?:^|\/)(?:login|log-in|signin|sign-in|register|registration|signup|sign-up|join|submit(?:-[^/?]+)?|create-account)(?:\/|$|\?)/.test(route)) return false;
    if (/(?:^|\/)(?:account|compose|dashboard|edit|edit-profile|settings|write|create-(?:article|blog|post|page)|add-(?:article|blog|listing|post|page|product|resource|site|tool)|add(?:listing|product|resource|site|tool)|get-featured|tool-submitted)(?:\/|$|\?)/.test(route)) {
      return false;
    }
    if (/[?&](?:mode|action|do|view)=(?:login|signin|register|registration|signup|join|submit)\b/.test(route)) return false;
    return pathname.length > 0 || hasPlacementQuery(url.searchParams);
  } catch {
    return false;
  }
}

export function classifyWorkbookPlacementUrl(rawUrl: string): WorkbookPlacementClass {
  try {
    const url = new URL(rawUrl);
    const pathname = url.pathname.toLowerCase();
    const search = url.search.toLowerCase();
    const combined = `${pathname}${search}`;
    if (/[?&](?:post_id|topic_id|thread_id|article_id|forum_id)=/.test(search)) return "query_based";
    if (/[?&](?:mode|action|do|view)=(?:viewprofile|profile|member|space)\b/.test(search)) return "query_based";
    if (/(?:^|\/)(?:forum|forums|topic|topics|thread|threads|discussion|discussions)(?:\/|$)/.test(pathname)) return "forum";
    if (/(?:^|\/)(?:profile|profiles|user|users|member|members|author|authors|people|u)(?:\/|$)|profile\.(?:php|aspx|asp)/.test(combined)) {
      return "profile";
    }
    if (/(?:^|\/)(?:read|read-blog|blog|blogs|post|posts|article|articles|story|stories|page|pages)(?:\/|$)/.test(pathname)) return "content";
    const segments = pathname.split("/").filter(Boolean);
    if (segments.length === 1) return "root_slug";
    return "unknown";
  } catch {
    return "unknown";
  }
}

function hasPlacementQuery(params: URLSearchParams) {
  return ["id", "u", "user", "userid", "memberid", "post_id", "topic_id", "thread_id", "article_id", "p", "page", "view", "mode", "action"].some(
    (key) => params.has(key)
  );
}

function readCellFillArgb(cell: ExcelJS.Cell) {
  const color = cell.fill && "fgColor" in cell.fill ? cell.fill.fgColor : undefined;
  return color && "argb" in color && typeof color.argb === "string" ? color.argb.toUpperCase() : undefined;
}

function isDeletedFill(argb: string | undefined) {
  return argb === "FFDD7E6B" || argb === "FFFF0000" || argb === "FFF4CCCC";
}

function isDuplicateSourceFill(argb: string | undefined) {
  return argb === "FF00FF00" || argb === "FF93C47D" || argb === "FFB6D7A8";
}

function extractUrls(input: string): string[] {
  const matches = input.match(/https?:\/\/[^\s,;\]\)"']+|(?:www\.)[^\s,;\]\)"']+/gi) ?? [];
  return unique(
    matches
      .map((url) => url.trim().replace(/[.)]+$/g, ""))
      .map((url) => (url.startsWith("http") ? url : `https://${url}`))
      .filter(isValidUrl)
  );
}

function resolveAnchorAllowed(value: string | undefined, header: string[]) {
  const normalized = normalizeFilterValue(value ?? "");
  if (["нет", "no", "false", "0", "n"].includes(normalized)) return false;
  if (["да", "yes", "true", "1", "y"].includes(normalized)) return true;
  if (header.some((cell) => /все сайты позволяют оставить анкорную ссылку/i.test(cell))) return true;
  return undefined;
}

function resolveCandidateSupportsAnchor(rows: LinkbuildingSourceRow[]) {
  if (rows.some((row) => row.anchorAllowed === false)) return false;
  if (rows.some((row) => row.anchorAllowed === true)) return true;
  return true;
}

function resolveCandidateRequiresEmail(rows: LinkbuildingSourceRow[]) {
  if (rows.some((row) => row.requiresEmail === true)) return true;
  if (rows.some((row) => row.requiresEmail === false)) return false;
  return true;
}

function resolveCapabilityUnknowns(rows: LinkbuildingSourceRow[]): NonNullable<LinkbuildingCandidate["capabilityUnknowns"]> {
  const unknowns: NonNullable<LinkbuildingCandidate["capabilityUnknowns"]> = [];
  if (!hasConsistentKnownBoolean(rows.map((row) => ({ known: row.requiresEmailKnown, value: row.requiresEmail })))) unknowns.push("requiresEmail");
  if (!hasConsistentKnownBoolean(rows.map((row) => ({ known: row.requiresProxyKnown, value: row.requiresProxy })))) unknowns.push("requiresProxy");
  if (!hasConsistentKnownBoolean(rows.map((row) => ({ known: row.requiresCaptchaKnown, value: row.requiresCaptcha })))) unknowns.push("requiresCaptcha");
  return unknowns;
}

function hasConsistentKnownBoolean(values: Array<{ known?: boolean; value?: boolean }>) {
  const knownValues = new Set(values.filter((entry) => entry.known).map((entry) => entry.value));
  return values.length > 0 && values.every((entry) => entry.known) && knownValues.size === 1;
}

function isDeletedRow(values: string[], linkType: string | undefined) {
  if (/удалено|deleted|removed/i.test(linkType ?? "")) return true;
  return values.some((value) => /^удалено$/i.test(value.trim()));
}

function buildCandidateNotes(input: {
  sourceSheets: string[];
  linkTypes: string[];
  linkAttributes: string[];
  maxDr?: number;
  maxTraffic?: number;
  maxIndexedProfilePages?: number;
  maxReferringDomains?: number;
  maxLinkedDomains?: number;
  maxOutboundRatio?: number;
  exampleUrls: string[];
  problems: string[];
  comments: string[];
  capabilityUnknowns: NonNullable<LinkbuildingCandidate["capabilityUnknowns"]>;
  rows: LinkbuildingSourceRow[];
}) {
  const originalNotes = unique(input.rows.map((row) => row.notes).filter(isString)).slice(0, 3);
  const parts = [
    "Linkbuilding workbook import.",
    `sheets=${input.sourceSheets.join("|")}`,
    input.linkTypes.length ? `types=${input.linkTypes.join("|")}` : undefined,
    input.linkAttributes.length ? `attributes=${input.linkAttributes.join("|")}` : undefined,
    input.maxDr !== undefined ? `maxDr=${input.maxDr}` : undefined,
    input.maxTraffic !== undefined ? `maxTraffic=${input.maxTraffic}` : undefined,
    input.maxIndexedProfilePages !== undefined ? `maxIndexedProfilePages=${input.maxIndexedProfilePages}` : undefined,
    input.maxReferringDomains !== undefined ? `maxReferringDomains=${input.maxReferringDomains}` : undefined,
    input.maxLinkedDomains !== undefined ? `maxLinkedDomains=${input.maxLinkedDomains}` : undefined,
    input.maxOutboundRatio !== undefined ? `maxOutboundRatio=${input.maxOutboundRatio}` : undefined,
    input.exampleUrls.length ? `examples=${input.exampleUrls.join(" | ")}` : undefined,
    originalNotes.length ? `notes=${originalNotes.join(" | ")}` : undefined,
    input.problems.length ? `problems=${input.problems.join(" | ")}` : undefined,
    input.comments.length ? `comments=${input.comments.join(" | ")}` : undefined,
    input.capabilityUnknowns.length ? `unknown=${input.capabilityUnknowns.join("|")}` : undefined
  ].filter(isString);
  return parts.join(" ").slice(0, 3000);
}

function rowSort(a: LinkbuildingSourceRow, b: LinkbuildingSourceRow) {
  return (b.dr ?? -1) - (a.dr ?? -1) || typePriority([b.linkType].filter(isString)) - typePriority([a.linkType].filter(isString));
}

function typePriority(types: string[]) {
  const normalized = types.map((type) => normalizeFilterValue(type)).join(" ");
  if (/статей/.test(normalized)) return 4;
  if (/сабмит/.test(normalized)) return 3;
  if (/проф/.test(normalized)) return 2;
  if (/форум|крауд/.test(normalized)) return 1;
  return 0;
}

function findHeader(header: string[], pattern: RegExp) {
  const index = header.findIndex((value) => pattern.test(value));
  return index >= 0 ? index : undefined;
}

function get(values: string[], index: number | undefined) {
  return index === undefined ? undefined : values[index];
}

function parseNumber(value: string | undefined) {
  if (!value) return undefined;
  const parsed = Number(value.replace(",", "."));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeHttpUrl(value: string | undefined) {
  const normalized = normalizeOptional(value);
  if (!normalized || !isValidUrl(normalized)) return undefined;
  try {
    const url = new URL(normalized);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function isSafeSameSiteUrl(rawUrl: string, domain: string) {
  try {
    const url = new URL(rawUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return false;
    const urlDomain = normalizeDomain(url.toString()).replace(/^www\./, "");
    const siteDomain = domain.toLowerCase().replace(/^www\./, "");
    return urlDomain === siteDomain || urlDomain.endsWith(`.${siteDomain}`);
  } catch {
    return false;
  }
}

function normalizeCaptchaType(value: string | undefined) {
  if (!value || isExplicitNoCaptcha(value)) return undefined;
  return normalizeWhitespace(value);
}

function isExplicitNoCaptcha(value: string | undefined) {
  return /^(?:0|false|no|none|нет|без\s+капч[и]?)$/i.test(normalizeWhitespace(value ?? ""));
}

function parseOptionalBoolean(value: string | undefined) {
  const normalized = normalizeFilterValue(value ?? "");
  if (!normalized) return undefined;
  if (["1", "true", "yes", "да", "y"].includes(normalized)) return true;
  if (["0", "false", "no", "нет", "n"].includes(normalized)) return false;
  return undefined;
}

function buildNormalizedRowNotes(input: {
  notes?: string;
  registrationUrl?: string;
  placementUrl?: string;
  platformType?: string;
  captchaType?: string;
}) {
  const routeEvidence = [
    input.registrationUrl ? `Registration URL: ${input.registrationUrl}` : undefined,
    input.placementUrl ? `Placement URL: ${input.placementUrl}` : undefined,
    input.platformType ? `Platform type: ${input.platformType}` : undefined,
    input.captchaType ? `CAPTCHA type: ${input.captchaType}` : undefined,
    input.notes
  ].filter(isString);
  return routeEvidence.length ? routeEvidence.join(" ") : undefined;
}

function normalizeOptional(value: string | undefined) {
  const normalized = normalizeWhitespace(value ?? "");
  return normalized || undefined;
}

function normalizeWhitespace(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeFilterSet(values: string[] | undefined) {
  if (!values?.length) return undefined;
  return new Set(values.map(normalizeFilterValue).filter(Boolean));
}

function normalizeFilterValue(value: string) {
  return normalizeWhitespace(value).toLowerCase();
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function maxDefined(values: Array<number | undefined>) {
  const defined = values.filter((value): value is number => value !== undefined);
  return defined.length ? Math.max(...defined) : undefined;
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
