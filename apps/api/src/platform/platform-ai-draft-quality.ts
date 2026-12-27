import { createHash } from "node:crypto";
import type { AdapterAction, HumanGate, InteractionFingerprint } from "./platform-domain";

export type ObservedTarget = { target: string; evidenceSource: "label" | "role" | "placeholder" | "button_text" | "path" | "title"; evidenceText: string; evidenceConfidence: number; pageUrl?: string; evidenceHash?: string };
export type ReadonlyEnrichment = { sourceTimestamp: string; allowedHost: string; paths: string[]; targets: ObservedTarget[]; titles: string[]; frameworkHints: string[]; captchaMarkers: string[]; redirectHosts: string[] };
export type DraftQuality = { modelConfidence: number; evidenceCoverage: number; entrypointCoverage: number; targetCoverage: number; assertionCoverage: number; validationScore: number; finalConfidence: number; inventedSelectors: string[]; inventedSelectorCount: number };

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const SECRET = /(?:token|cookie|authorization|csrf|hidden|script|<[^>]+>)/i;

/** Keeps only explicitly permitted anonymous observations; raw HTML is never a field. */
export function sanitizeReadonlyEnrichment(input: Partial<ReadonlyEnrichment>, allowedHost: string): ReadonlyEnrichment {
  const clean = (values: unknown, max = 32) => Array.isArray(values) ? values.filter((value): value is string => typeof value === "string").map((value) => value.replace(EMAIL, "[REDACTED]").trim()).filter((value) => value && !SECRET.test(value)).slice(0, max) : [];
  const targets = Array.isArray(input.targets) ? input.targets.filter((value): value is ObservedTarget => Boolean(value && typeof value === "object" && typeof (value as ObservedTarget).target === "string" && typeof (value as ObservedTarget).evidenceText === "string" && !SECRET.test((value as ObservedTarget).target) && !EMAIL.test((value as ObservedTarget).target) && !SECRET.test((value as ObservedTarget).evidenceText) && !EMAIL.test((value as ObservedTarget).evidenceText) && (!(value as ObservedTarget).pageUrl || sameHost((value as ObservedTarget).pageUrl!, allowedHost)))).map((value) => ({ ...value, target: value.target.slice(0, 160), evidenceText: value.evidenceText.replace(EMAIL, "[REDACTED]").slice(0, 240), evidenceConfidence: clamp(value.evidenceConfidence), pageUrl: value.pageUrl ? safePageUrl(value.pageUrl) : undefined, evidenceHash: value.evidenceHash?.slice(0, 128) })).slice(0, 48) : [];
  return { sourceTimestamp: input.sourceTimestamp && !Number.isNaN(Date.parse(input.sourceTimestamp)) ? input.sourceTimestamp : new Date(0).toISOString(), allowedHost: allowedHost.toLowerCase(), paths: clean(input.paths), targets, titles: clean(input.titles, 4), frameworkHints: clean(input.frameworkHints, 12), captchaMarkers: clean(input.captchaMarkers, 12), redirectHosts: clean(input.redirectHosts, 12).filter((host) => host === allowedHost.toLowerCase()) };
}
export function enrichmentHash(value: ReadonlyEnrichment) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
export function enrichmentFromFingerprint(fingerprint: InteractionFingerprint, host: string): ReadonlyEnrichment { return sanitizeReadonlyEnrichment({ sourceTimestamp: new Date(0).toISOString(), allowedHost: host, paths: Object.values(fingerprint.detectedPaths), targets: fingerprint.formSignature.map((target) => ({ target, evidenceSource: "label", evidenceText: target, evidenceConfidence: .6 })), frameworkHints: fingerprint.frameworkHints, captchaMarkers: fingerprint.authMarkers.filter((value) => /captcha|recaptcha|hcaptcha|turnstile/i.test(value)) }, host); }

/** Converts an append-only L1 record into the same sanitized, evidence-hash
 * catalog consumed by the draft factory. It never treats an observed form as
 * proof of authentication, publication, or a production success assertion. */
type BrowserEvidencePage = { approvedUrl: string; finalUrl?: string | null; semanticTargets: unknown; typedEvidence: unknown };

export function enrichmentFromBrowserObservation(row: { sourceUrl: string; finalUrl: string | null; observedAt: Date; semanticTargets: unknown; evidence: unknown; frameworkHints: unknown; captchaMarkers: unknown; redirectHosts: unknown }, host: string, pages?: BrowserEvidencePage[]): ReadonlyEnrichment {
  const sources = pages?.length
    ? pages.map((page) => ({ targets: page.semanticTargets, evidence: page.typedEvidence, pageUrl: page.finalUrl ?? page.approvedUrl }))
    : [{ targets: row.semanticTargets, evidence: row.evidence, pageUrl: row.finalUrl ?? row.sourceUrl }];
  const targets: ObservedTarget[] = sources.flatMap(({ targets: sourceTargets, evidence, pageUrl }) => Array.isArray(sourceTargets) ? sourceTargets.flatMap((item): ObservedTarget[] => {
    if (!item || typeof item !== "object") return [];
    const target = item as Record<string, unknown>; const kind = target.kind === "button" ? "button" : target.kind === "input" ? "input" : null;
    if (!kind) return [];
    const value = kind === "button" ? text(target.text) : text(target.placeholder) || text(target.label) || text(target.name);
    const evidenceHash = Array.isArray(evidence) ? evidence.find((item): item is { type: string; value: string; evidenceHash: string } => Boolean(item && typeof item === "object" && typeof (item as { type?: unknown }).type === "string" && typeof (item as { value?: unknown }).value === "string" && typeof (item as { evidenceHash?: unknown }).evidenceHash === "string" && ((kind === "button" && (item as { type: string }).type === "ACTION_TARGET") || (kind === "input" && (item as { type: string }).type === "FORM_TARGET")) && sameTarget((item as { value: string }).value, target)))?.evidenceHash : undefined;
    if (!value || !evidenceHash) return [];
    return [{ target: value, evidenceSource: kind === "button" ? "button_text" : text(target.placeholder) ? "placeholder" : "label", evidenceText: value, evidenceConfidence: 1, pageUrl, evidenceHash }];
  }) : []);
  const paths = [...new Set([row.sourceUrl, row.finalUrl, ...(pages?.flatMap((page) => [page.approvedUrl, page.finalUrl]) ?? [])].flatMap((value) => typeof value === "string" && sameHost(value, host) ? [new URL(value).pathname] : []))];
  return sanitizeReadonlyEnrichment({ sourceTimestamp: row.observedAt.toISOString(), allowedHost: host, paths, targets, frameworkHints: strings(row.frameworkHints), captchaMarkers: strings(row.captchaMarkers), redirectHosts: strings(row.redirectHosts) }, host);
}

export function calculateDraftQuality(input: { modelConfidence: number; schemaValid: boolean; securityValid: boolean; actions: AdapterAction[]; enrichment: ReadonlyEnrichment; humanGates: HumanGate[]; entrypoints?: string[]; unsupportedActions?: string[] }): DraftQuality {
  const observed = new Set(input.enrichment.targets.map((item) => item.target.toLowerCase()));
  const inventedSelectors = input.actions.flatMap((action) => "target" in action ? selectorValues(action.target).filter((value) => !observed.has(value.toLowerCase())) : []);
  const required = input.actions.filter((action) => "target" in action).length;
  const evidenceCoverage = required ? clamp((required - inventedSelectors.length) / required) : 0;
  const entrypoints = (input.entrypoints ?? []).map(pathname).filter((value): value is string => Boolean(value));
  const observedPaths = new Set(input.enrichment.paths.map((value) => value.toLowerCase()));
  const entrypointCoverage = entrypoints.length ? clamp(entrypoints.filter((value) => observedPaths.has(value.toLowerCase())).length / entrypoints.length) : 0;
  const assertions = input.actions.filter((action) => action.type === "assert" || action.type === "waitFor");
  // Every proposed action, including an assertion, is independently rejected
  // by evidenceIssues when its observed evidence mapping is absent.
  const assertionCoverage = assertions.length ? (input.securityValid ? 1 : 0) : 1;
  const validationScore = input.schemaValid && input.securityValid ? clamp(.6 + evidenceCoverage * .4) : 0;
  const hardGate = input.humanGates.some((gate) => ["captcha", "two_factor_auth", "phone_verification", "payment", "legal_attestation"].includes(gate));
  const finalConfidence = hardGate || inventedSelectors.length || (input.unsupportedActions?.length ?? 0) ? 0 : clamp(.25 * clamp(input.modelConfidence) + .35 * evidenceCoverage + .4 * validationScore);
  const uniqueInventedSelectors = [...new Set(inventedSelectors)];
  return { modelConfidence: clamp(input.modelConfidence), evidenceCoverage, entrypointCoverage, targetCoverage: evidenceCoverage, assertionCoverage, validationScore, finalConfidence, inventedSelectors: uniqueInventedSelectors, inventedSelectorCount: uniqueInventedSelectors.length };
}
export function canApproveLocalSandbox(input: DraftQuality & { schemaValid: boolean; securityValid: boolean; humanGates: HumanGate[]; minCoverage?: number; minConfidence?: number }) { return input.schemaValid && input.securityValid && !input.humanGates.some((gate) => gate !== "manual_moderation") && input.evidenceCoverage >= (input.minCoverage ?? .8) && input.finalConfidence >= (input.minConfidence ?? .75); }
export function isLocalFixtureHost(host: string) { return host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".test"); }
function selectorValues(target: { label?: string; role?: string; name?: string; placeholder?: string; text?: string; testId?: string; cssFallback?: string }) { return [target.label, target.name, target.placeholder, target.text, target.testId, target.cssFallback].filter((value): value is string => Boolean(value)); }
function pathname(value: string) { try { return new URL(value, "https://platform.invalid").pathname; } catch { return undefined; } }
function clamp(value: unknown) { return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0; }
function sameHost(value: string, allowedHost: string) { try { return new URL(value).hostname.toLowerCase() === allowedHost.toLowerCase(); } catch { return false; } }
function safePageUrl(value: string) { const url = new URL(value); return `${url.protocol}//${url.host}${url.pathname}`; }
function text(value: unknown) { return typeof value === "string" ? value.trim().slice(0, 240) : ""; }
function strings(value: unknown) { return Array.isArray(value) ? value.flatMap((item) => typeof item === "string" ? [item] : []).slice(0, 32) : []; }
function sameTarget(serialized: string, target: Record<string, unknown>) { try { const parsed = JSON.parse(serialized) as Record<string, unknown>; return parsed.kind === target.kind && (parsed.kind === "button" ? parsed.text === target.text : parsed.name === target.name && parsed.placeholder === target.placeholder && parsed.type === target.type); } catch { return false; } }
