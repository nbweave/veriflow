export interface LegacyHistoryInputRecord {
  sourceRef: string;
  kind: "placement" | "error";
  domain?: string;
  projectNumber?: string;
  targetUrl?: string;
  placedUrl?: string;
  anchor?: string;
  stage?: string;
  message?: string;
  artifactPath?: string;
  raw: Record<string, unknown>;
}

export function parseLegacyHistoryNdjson(content: string): LegacyHistoryInputRecord[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => parseRecord(line, index + 1));
}

export function placementMappingIssues(record: LegacyHistoryInputRecord) {
  if (record.kind !== "placement") return [];
  const issues: string[] = [];
  if (!record.domain) issues.push("domain_missing");
  if (!isHttpUrl(record.targetUrl)) issues.push("target_url_missing_or_invalid");
  if (!isHttpUrl(record.placedUrl)) issues.push("placed_url_missing_or_invalid");
  return issues;
}

function parseRecord(line: string, lineNumber: number): LegacyHistoryInputRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error(`Legacy history line ${lineNumber} is not valid JSON`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Legacy history line ${lineNumber} must be an object`);
  const record = raw as Record<string, unknown>;
  if (typeof record.sourceRef !== "string" || !record.sourceRef.trim()) throw new Error(`Legacy history line ${lineNumber} is missing sourceRef`);
  if (record.kind !== "placement" && record.kind !== "error") throw new Error(`Legacy history line ${lineNumber} has unsupported kind`);
  return {
    sourceRef: record.sourceRef.trim(),
    kind: record.kind,
    domain: optionalString(record.domain)?.toLowerCase(),
    projectNumber: optionalString(record.projectNumber),
    targetUrl: optionalString(record.targetUrl),
    placedUrl: optionalString(record.placedUrl),
    anchor: optionalString(record.anchor),
    stage: optionalString(record.stage),
    message: optionalString(record.message),
    artifactPath: optionalString(record.artifactPath),
    raw: readRaw(record.raw, record)
  };
}

function optionalString(value: unknown) {
  if (typeof value !== "string") return undefined;
  return value.trim() || undefined;
}

function readRaw(value: unknown, fallback: Record<string, unknown>) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : fallback;
}

function isHttpUrl(input: string | undefined) {
  if (!input) return false;
  try {
    const url = new URL(input);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
