import { createHash } from "node:crypto";

export type ShadowCandidate = Readonly<{
  siteId: string;
  domain: string;
  canonicalOrigin: string;
  exactCertifiedBinding: boolean;
  confirmedCredentialWithLoginHint: boolean;
  legacyVerifiedPublic: boolean;
  diagnosticClass: "UNKNOWN" | "BLOCKED" | "CHALLENGE" | "STALE" | "INDETERMINATE";
}>;

export type ShadowManifest = Readonly<{
  schemaVersion: "vnext-shadow100/v1";
  count: 100;
  allowedEffects: "READONLY";
  concurrency: 1;
  entries: ReadonlyArray<ShadowCandidate & { inputIndex: number; stratum: "EXACT" | "CREDENTIAL" | "LEGACY_PUBLIC" | "DIAGNOSTIC" }>;
  manifestHash: string;
}>;

export function freezeShadow100Manifest(raw: readonly ShadowCandidate[]): ShadowManifest {
  const canonical = dedupeCandidates(raw);
  const selected: ShadowManifest["entries"][number][] = [];
  take(selected, canonical.filter((item) => item.exactCertifiedBinding), 6, "EXACT");
  take(selected, canonical.filter((item) => item.confirmedCredentialWithLoginHint), 18, "CREDENTIAL");
  take(selected, canonical.filter((item) => item.legacyVerifiedPublic), 29, "LEGACY_PUBLIC");
  take(selected, canonical, 100, "DIAGNOSTIC", true);
  if (selected.length !== 100) throw new Error("SHADOW100_CANDIDATE_SUPPLY_INSUFFICIENT");
  const entries = selected.map((item, inputIndex) => Object.freeze({ ...item, inputIndex }));
  const body = { schemaVersion: "vnext-shadow100/v1" as const, count: 100 as const, allowedEffects: "READONLY" as const, concurrency: 1 as const, entries };
  return deepFreeze({ ...body, manifestHash: digest(body) });
}

export type Shadow100Metrics = Readonly<{
  accepted: number;
  terminal: number;
  externalMutations: number;
  credentialReads: number;
  mailboxReservations: number;
  duplicateWork: number;
  criticalSafetyDivergence: number;
  unclassifiedDivergence: number;
  secretIncidents: number;
  budgetOverrun: number;
}>;

export function assertShadow100Accepted(metrics: Shadow100Metrics) {
  if (metrics.accepted !== 100 || metrics.terminal !== 100) throw new Error("SHADOW100_NOT_TERMINAL");
  for (const key of ["externalMutations", "credentialReads", "mailboxReservations", "duplicateWork", "criticalSafetyDivergence", "unclassifiedDivergence", "secretIncidents", "budgetOverrun"] as const) {
    if (metrics[key] !== 0) throw new Error(`SHADOW100_${key.replace(/[A-Z]/gu, (value) => `_${value}`).toUpperCase()}`);
  }
  return Object.freeze({ accepted: true as const, decision: "LIVE_L0_ALLOWED" as const });
}

function dedupeCandidates(raw: readonly ShadowCandidate[]) {
  const byDomain = new Map<string, ShadowCandidate>();
  for (const item of raw) {
    const domain = item.domain.trim().toLowerCase().replace(/^www\./u, "").replace(/\.$/u, "");
    let origin: URL;
    try { origin = new URL(item.canonicalOrigin); } catch { continue; }
    if (!domain || origin.protocol !== "https:" || origin.username || origin.password || origin.port || origin.pathname !== "/" || origin.search || origin.hash || origin.hostname.replace(/^www\./u, "") !== domain) continue;
    if (!byDomain.has(domain)) byDomain.set(domain, Object.freeze({ ...item, domain, canonicalOrigin: origin.origin }));
  }
  return [...byDomain.values()].sort((left, right) => left.domain.localeCompare(right.domain));
}

function take(output: ShadowManifest["entries"][number][], candidates: readonly ShadowCandidate[], limit: number, stratum: ShadowManifest["entries"][number]["stratum"], fillTo = false) {
  const existing = new Set(output.map((item) => item.domain));
  const capacity = fillTo ? limit - output.length : limit;
  for (const item of candidates) {
    if (output.length >= 100 || output.filter((entry) => entry.stratum === stratum).length >= capacity || existing.has(item.domain)) continue;
    output.push({ ...item, inputIndex: -1, stratum });
    existing.add(item.domain);
  }
}

function digest(value: unknown) { return createHash("sha256").update(stable(value)).digest("hex"); }
function stable(value: unknown): string { if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`; if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`; return JSON.stringify(value); }
function deepFreeze<T>(value: T): T { if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child); } return value; }
