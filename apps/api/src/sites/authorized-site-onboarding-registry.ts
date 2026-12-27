import { createHash } from "node:crypto";
import { normalizeDomain } from "@veriflow/shared";
import {
  SITE_PERMISSION_EVIDENCE_TYPES,
  type SitePermissionEvidenceType
} from "./site-permission-evidence-registry";

export const MANAGED_CMS_FAMILIES = ["wordpress", "ghost", "discourse", "joomla", "drupal"] as const;
export type ManagedCmsFamily = (typeof MANAGED_CMS_FAMILIES)[number];

export const CMS_AUTH_METHODS = {
  wordpress: ["application_password"],
  ghost: ["admin_api_key"],
  discourse: ["api_key"],
  joomla: ["api_token"],
  drupal: ["basic_auth"]
} as const satisfies Record<ManagedCmsFamily, readonly string[]>;

export type CmsAuthMethod = (typeof CMS_AUTH_METHODS)[ManagedCmsFamily][number];

export const ONBOARDING_PERMISSION_SCOPES = [
  "content:create",
  "content:publish",
  "automation:execute",
  "thread:reply",
  "topic:create"
] as const;
export type OnboardingPermissionScope = (typeof ONBOARDING_PERMISSION_SCOPES)[number];

export interface AuthorizedSiteOnboardingDto {
  schemaVersion: number;
  source: string;
  apply?: boolean;
  entries: unknown[];
}

export interface AuthorizedSiteOnboardingEntry {
  row: number;
  url: string;
  domain: string;
  evidenceType: SitePermissionEvidenceType;
  evidenceReference: string;
  scope: OnboardingPermissionScope[];
  documentHash?: string;
  validUntil?: Date;
  cmsFamily?: ManagedCmsFamily;
  authMethod?: CmsAuthMethod;
  credentialVaultRef?: string;
  apiBaseUrl?: string;
  note?: string;
  ownershipChallengeId?: string;
}

export interface ParsedAuthorizedSiteOnboardingRegistry {
  schemaVersion: 1 | 2;
  source: string;
  apply: boolean;
  digest: string;
  entries: AuthorizedSiteOnboardingEntry[];
}

export interface AuthorizedSiteOnboardingIssue {
  row?: number;
  field: string;
  message: string;
}

export class AuthorizedSiteOnboardingRegistryError extends Error {
  constructor(readonly issues: AuthorizedSiteOnboardingIssue[]) {
    super("Authorized site onboarding registry validation failed");
  }
}

const ENTRY_FIELDS = new Set([
  "url",
  "domain",
  "evidenceType",
  "evidenceReference",
  "scope",
  "documentHash",
  "validUntil",
  "cmsFamily",
  "authMethod",
  "credentialVaultRef",
  "apiBaseUrl",
  "note",
  "ownershipChallengeId"
]);
const TOP_LEVEL_FIELDS = new Set(["schemaVersion", "source", "apply", "entries"]);
const MAX_ENTRIES = 5_000;

export function parseAuthorizedSiteOnboardingRegistry(input: AuthorizedSiteOnboardingDto): ParsedAuthorizedSiteOnboardingRegistry {
  const issues: AuthorizedSiteOnboardingIssue[] = [];
  if (input && typeof input === "object") {
    const unknownFields = Object.keys(input).filter((field) => !TOP_LEVEL_FIELDS.has(field));
    if (unknownFields.length) issues.push({ field: "registry", message: `Unknown fields: ${unknownFields.join(", ")}` });
  }
  if (input?.schemaVersion !== 1 && input?.schemaVersion !== 2) {
    issues.push({ field: "schemaVersion", message: "schemaVersion must be 1 or 2" });
  }
  const source = readString(input?.source, "source", issues, undefined, 300);
  const apply = input?.apply === undefined ? false : input.apply;
  if (typeof apply !== "boolean") {
    issues.push({ field: "apply", message: "apply must be a boolean; omit it for dry-run" });
  }
  if (!Array.isArray(input?.entries)) {
    issues.push({ field: "entries", message: "entries must be an array" });
  }
  const rawEntries = Array.isArray(input?.entries) ? input.entries : [];
  if (!rawEntries.length) issues.push({ field: "entries", message: "entries must contain at least one site" });
  if (rawEntries.length > MAX_ENTRIES) {
    issues.push({ field: "entries", message: `entries cannot contain more than ${MAX_ENTRIES} sites` });
  }

  const schemaVersion = input?.schemaVersion === 2 ? 2 : 1;
  const entries = rawEntries.map((value, index) => parseEntry(value, index + 1, schemaVersion, issues)).filter(isDefined);
  const firstRowByDomain = new Map<string, number>();
  for (const entry of entries) {
    const firstRow = firstRowByDomain.get(entry.domain);
    if (firstRow !== undefined) {
      issues.push({ row: entry.row, field: "domain", message: `Duplicate domain ${entry.domain}; first seen at row ${firstRow}` });
    } else {
      firstRowByDomain.set(entry.domain, entry.row);
    }
  }
  if (issues.length) throw new AuthorizedSiteOnboardingRegistryError(issues);

  const canonicalEntries = entries
    .map(({ row: _row, validUntil, ...entry }) => ({
      ...entry,
      ...(validUntil ? { validUntil: validUntil.toISOString() } : {})
    }))
    .sort((left, right) => left.domain.localeCompare(right.domain));
  const digest = createHash("sha256").update(JSON.stringify({ schemaVersion, source, entries: canonicalEntries })).digest("hex");
  return { schemaVersion, source, apply: apply as boolean, digest, entries };
}

function parseEntry(value: unknown, row: number, schemaVersion: 1 | 2, issues: AuthorizedSiteOnboardingIssue[]): AuthorizedSiteOnboardingEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    issues.push({ row, field: "entry", message: "Entry must be an object" });
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter((field) => !ENTRY_FIELDS.has(field));
  if (unknownFields.length) issues.push({ row, field: "entry", message: `Unknown fields: ${unknownFields.join(", ")}` });

  const rawUrl = readString(record.url, "url", issues, row, 2_000);
  const parsedUrl = parseHttpsUrl(rawUrl, "url", issues, row);
  const urlDomain = parsedUrl ? normalizeDomain(parsedUrl.hostname) : "";
  const declaredDomain = record.domain === undefined
    ? urlDomain
    : normalizeDomain(readString(record.domain, "domain", issues, row, 500));
  if (declaredDomain && !isValidDomain(declaredDomain)) {
    issues.push({ row, field: "domain", message: `Invalid domain: ${declaredDomain}` });
  }
  if (urlDomain && declaredDomain && urlDomain !== declaredDomain) {
    issues.push({ row, field: "domain", message: `domain ${declaredDomain} does not match url host ${urlDomain}` });
  }

  const ownershipChallengeId = readOptionalString(record.ownershipChallengeId, "ownershipChallengeId", issues, row, 80);
  if (ownershipChallengeId && !/^[a-zA-Z0-9_-]{8,80}$/.test(ownershipChallengeId)) {
    issues.push({ row, field: "ownershipChallengeId", message: "ownershipChallengeId is invalid" });
  }
  if (ownershipChallengeId && schemaVersion !== 2) {
    issues.push({ row, field: "ownershipChallengeId", message: "ownershipChallengeId requires schemaVersion 2" });
  }
  const manualEvidenceFields = ["evidenceType", "evidenceReference", "scope", "documentHash", "validUntil"];
  if (ownershipChallengeId && manualEvidenceFields.some((field) => record[field] !== undefined)) {
    issues.push({ row, field: "evidence", message: "ownershipChallengeId cannot be combined with client-supplied evidence fields" });
  }
  const rawEvidenceType = ownershipChallengeId
    ? "site-owner-approved"
    : readString(record.evidenceType, "evidenceType", issues, row, 80).toLowerCase();
  const evidenceType = SITE_PERMISSION_EVIDENCE_TYPES.find((candidate) => candidate === rawEvidenceType);
  if (rawEvidenceType && !evidenceType) issues.push({ row, field: "evidenceType", message: `Unknown evidence type ${rawEvidenceType}` });
  const evidenceReference = ownershipChallengeId
    ? `owner-verification:${ownershipChallengeId}`
    : readString(record.evidenceReference, "evidenceReference", issues, row, 1_500);
  const scope = ownershipChallengeId
    ? (["automation:execute", "content:publish"] as OnboardingPermissionScope[])
    : parseScopes(record.scope, row, issues);
  const documentHash = ownershipChallengeId ? undefined : readOptionalString(record.documentHash, "documentHash", issues, row, 80);
  if (documentHash && !/^sha256:[a-f0-9]{64}$/i.test(documentHash)) {
    issues.push({ row, field: "documentHash", message: "documentHash must use sha256:<64 hex characters>" });
  }
  const validUntil = ownershipChallengeId ? undefined : parseFutureDate(record.validUntil, row, issues);
  const note = readOptionalString(record.note, "note", issues, row, 2_000);

  const credentialFields = ["cmsFamily", "authMethod", "credentialVaultRef"] as const;
  const credentialFieldCount = credentialFields.filter((field) => record[field] !== undefined).length;
  if (credentialFieldCount !== 0 && credentialFieldCount !== credentialFields.length) {
    issues.push({ row, field: "credential", message: "cmsFamily, authMethod and credentialVaultRef must be supplied together" });
  }

  let cmsFamily: ManagedCmsFamily | undefined;
  let authMethod: CmsAuthMethod | undefined;
  let credentialVaultRef: string | undefined;
  let apiBaseUrl: string | undefined;
  if (credentialFieldCount === credentialFields.length) {
    const rawFamily = readString(record.cmsFamily, "cmsFamily", issues, row, 40).toLowerCase();
    cmsFamily = MANAGED_CMS_FAMILIES.find((candidate) => candidate === rawFamily);
    if (!cmsFamily) issues.push({ row, field: "cmsFamily", message: `Unknown CMS family ${rawFamily}` });

    const rawAuthMethod = readString(record.authMethod, "authMethod", issues, row, 60).toLowerCase();
    if (cmsFamily && !(CMS_AUTH_METHODS[cmsFamily] as readonly string[]).includes(rawAuthMethod)) {
      issues.push({ row, field: "authMethod", message: `${rawAuthMethod} is not allowed for ${cmsFamily}` });
    } else if (cmsFamily) {
      authMethod = rawAuthMethod as CmsAuthMethod;
    }

    credentialVaultRef = readString(record.credentialVaultRef, "credentialVaultRef", issues, row, 700);
    if (credentialVaultRef && !isSafeVaultReference(credentialVaultRef)) {
      issues.push({
        row,
        field: "credentialVaultRef",
        message: "credentialVaultRef must be an opaque vault://, aws-sm://, gcp-sm://, azure-kv:// or secret:// reference without query/fragment"
      });
    }

    if (record.apiBaseUrl !== undefined) {
      const rawApiBaseUrl = readString(record.apiBaseUrl, "apiBaseUrl", issues, row, 2_000);
      const parsedApiBase = parseHttpsUrl(rawApiBaseUrl, "apiBaseUrl", issues, row);
      if (parsedApiBase) {
        const apiHost = parsedApiBase.hostname.toLowerCase().replace(/\.$/, "");
        const siteHost = parsedUrl?.hostname.toLowerCase().replace(/\.$/, "");
        if (siteHost && apiHost !== siteHost) {
          issues.push({ row, field: "apiBaseUrl", message: `API host ${apiHost} must exactly match site host ${siteHost}` });
        }
        apiBaseUrl = canonicalUrl(parsedApiBase);
      }
    }
  } else if (record.apiBaseUrl !== undefined) {
    issues.push({ row, field: "apiBaseUrl", message: "apiBaseUrl requires CMS credential fields" });
  }

  if (!parsedUrl || !declaredDomain || !evidenceType || !evidenceReference || !scope.length) return undefined;
  return {
    row,
    url: canonicalUrl(parsedUrl),
    domain: declaredDomain,
    evidenceType,
    evidenceReference,
    scope,
    ...(documentHash ? { documentHash: documentHash.toLowerCase() } : {}),
    ...(validUntil ? { validUntil } : {}),
    ...(cmsFamily ? { cmsFamily } : {}),
    ...(authMethod ? { authMethod } : {}),
    ...(credentialVaultRef ? { credentialVaultRef } : {}),
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    ...(note ? { note } : {}),
    ...(ownershipChallengeId ? { ownershipChallengeId } : {})
  };
}

function parseScopes(value: unknown, row: number, issues: AuthorizedSiteOnboardingIssue[]) {
  if (!Array.isArray(value) || !value.length) {
    issues.push({ row, field: "scope", message: "scope must be a non-empty array" });
    return [];
  }
  const normalized = value.map((item) => typeof item === "string" ? item.trim().toLowerCase() : "");
  if (normalized.some((item) => !item)) issues.push({ row, field: "scope", message: "scope values must be non-blank strings" });
  const unknown = normalized.filter((item) => !(ONBOARDING_PERMISSION_SCOPES as readonly string[]).includes(item));
  if (unknown.length) issues.push({ row, field: "scope", message: `Unknown scopes: ${[...new Set(unknown)].join(", ")}` });
  for (const required of ["content:publish", "automation:execute"] as const) {
    if (!normalized.includes(required)) issues.push({ row, field: "scope", message: `scope must include ${required}` });
  }
  if (new Set(normalized).size !== normalized.length) issues.push({ row, field: "scope", message: "scope contains duplicates" });
  return normalized.filter((item): item is OnboardingPermissionScope =>
    (ONBOARDING_PERMISSION_SCOPES as readonly string[]).includes(item)
  ).sort();
}

function parseHttpsUrl(value: string, field: string, issues: AuthorizedSiteOnboardingIssue[], row: number) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") issues.push({ row, field, message: `${field} must use HTTPS` });
    if (url.username || url.password) issues.push({ row, field, message: `${field} cannot contain credentials` });
    if (url.port) issues.push({ row, field, message: `${field} cannot contain a custom port` });
    if (url.search) issues.push({ row, field, message: `${field} cannot contain a query string` });
    if (url.hash) issues.push({ row, field, message: `${field} cannot contain a fragment` });
    if (!isValidDomain(normalizeDomain(url.hostname))) issues.push({ row, field, message: `${field} must use a valid DNS domain` });
    return url;
  } catch {
    issues.push({ row, field, message: `${field} must be an absolute URL` });
    return undefined;
  }
}

function canonicalUrl(url: URL) {
  url.username = "";
  url.password = "";
  url.hash = "";
  if (!url.pathname) url.pathname = "/";
  return url.toString();
}

function isSafeVaultReference(value: string) {
  if (/\s|[?#]/.test(value)) return false;
  return /^(?:vault|aws-sm|gcp-sm|azure-kv|secret):\/\/[A-Za-z0-9][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9][A-Za-z0-9._~-]*)*$/.test(value);
}

function parseFutureDate(value: unknown, row: number, issues: AuthorizedSiteOnboardingIssue[]) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    issues.push({ row, field: "validUntil", message: "validUntil must be an ISO date-time string" });
    return undefined;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    issues.push({ row, field: "validUntil", message: "validUntil must be an exact ISO date-time string" });
    return undefined;
  }
  if (date.getTime() <= Date.now()) issues.push({ row, field: "validUntil", message: "validUntil must be in the future" });
  return date;
}

function readString(
  value: unknown,
  field: string,
  issues: AuthorizedSiteOnboardingIssue[],
  row: number | undefined,
  maxLength: number
) {
  const location = row === undefined ? {} : { row };
  if (typeof value !== "string") {
    issues.push({ ...location, field, message: `${field} must be a string` });
    return "";
  }
  const normalized = value.trim();
  if (!normalized) issues.push({ ...location, field, message: `${field} cannot be blank` });
  if (normalized.length > maxLength) issues.push({ ...location, field, message: `${field} cannot exceed ${maxLength} characters` });
  return normalized;
}

function readOptionalString(
  value: unknown,
  field: string,
  issues: AuthorizedSiteOnboardingIssue[],
  row: number,
  maxLength: number
) {
  if (value === undefined || value === null || value === "") return undefined;
  return readString(value, field, issues, row, maxLength) || undefined;
}

function isValidDomain(domain: string) {
  if (!domain || domain.length > 253 || domain.includes("/") || domain.includes(" ")) return false;
  return domain.split(".").length >= 2 && domain.split(".").every((label) =>
    Boolean(label) && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
  );
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
}
