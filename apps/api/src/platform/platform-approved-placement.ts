export const APPROVED_PLACEMENT_SCHEMA_VERSION = "approved-placement-materialization/v1" as const;

export type ApprovedPlacementMaterialization = Readonly<{
  schemaVersion: typeof APPROVED_PLACEMENT_SCHEMA_VERSION;
  domain: string;
  contextUrl: string;
  title: string | null;
  renderedContent: string;
  approvalRef: string;
  snapshotHash: string;
  contentHash: string;
}>;

export function normalizeApprovedPlacementMaterialization(
  input: unknown,
  expected: { domain: string; targetUrl?: string },
): ApprovedPlacementMaterialization | null {
  if (input === undefined || input === null) return null;
  if (!record(input) || input.schemaVersion !== APPROVED_PLACEMENT_SCHEMA_VERSION) throw new Error("APPROVED_PLACEMENT_INVALID");
  const domain = canonicalHost(input.domain);
  if (domain !== canonicalHost(expected.domain)) throw new Error("APPROVED_PLACEMENT_DOMAIN_MISMATCH");
  const contextUrl = sameDomainHttps(input.contextUrl, domain);
  const title = optionalText(input.title, 256);
  const renderedContent = requiredText(input.renderedContent, 16_000);
  const approvalRef = requiredText(input.approvalRef, 256);
  const snapshotHash = exactHash(input.snapshotHash);
  const contentHash = exactHash(input.contentHash);
  if (expected.targetUrl && !renderedContent.includes(expected.targetUrl)) throw new Error("APPROVED_PLACEMENT_TARGET_MISSING");
  return Object.freeze({ schemaVersion: APPROVED_PLACEMENT_SCHEMA_VERSION, domain, contextUrl, title, renderedContent, approvalRef, snapshotHash, contentHash });
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalHost(value: unknown) {
  if (typeof value !== "string") throw new Error("APPROVED_PLACEMENT_DOMAIN_INVALID");
  const normalized = value.trim().toLowerCase().replace(/\.$/u, "");
  if (!normalized || normalized.length > 253 || !/^[a-z0-9.-]+$/u.test(normalized)) throw new Error("APPROVED_PLACEMENT_DOMAIN_INVALID");
  return normalized;
}

function sameDomainHttps(value: unknown, domain: string) {
  if (typeof value !== "string") throw new Error("APPROVED_PLACEMENT_CONTEXT_INVALID");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("APPROVED_PLACEMENT_CONTEXT_INVALID"); }
  if (url.protocol !== "https:" || url.username || url.password || canonicalHost(url.hostname) !== domain || url.hash) throw new Error("APPROVED_PLACEMENT_CONTEXT_INVALID");
  return url.toString();
}

function requiredText(value: unknown, max: number) {
  if (typeof value !== "string") throw new Error("APPROVED_PLACEMENT_TEXT_INVALID");
  const text = value.trim();
  if (!text || text.length > max || text.includes("\0")) throw new Error("APPROVED_PLACEMENT_TEXT_INVALID");
  return text;
}

function optionalText(value: unknown, max: number) {
  if (value === undefined || value === null || value === "") return null;
  return requiredText(value, max);
}

function exactHash(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw new Error("APPROVED_PLACEMENT_HASH_INVALID");
  return value;
}
