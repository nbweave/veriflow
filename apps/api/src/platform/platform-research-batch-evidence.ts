import { BadRequestException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";

export type ResearchEvidenceFact = {
  kind: string;
  url: string;
  value: unknown;
  evidenceHash: string;
  provenance: {
    mode: "http" | "browser" | "policy";
    sourceId: string;
    observedAt: string;
  };
};

type PackageInput = {
  domain: string;
  resultId: string | null;
  terminalStatus: "EVIDENCE_READY";
  facts: Array<Omit<ResearchEvidenceFact, "evidenceHash">>;
  visitedUrls: string[];
  redirects: Array<{ from: string; to: string; status: number }>;
  counters: { httpRequests: number; browserRequests: number; browserContexts: number };
};

export function normalizeResearchDomain(value: string) {
  const trimmed = value.trim().toLowerCase().replace(/\.$/u, "");
  if (!trimmed || trimmed.includes("://") || trimmed.includes("/") || trimmed.includes("@") || trimmed.includes(":")) {
    throw new BadRequestException("research_domain_invalid");
  }
  let hostname: string;
  try { hostname = new URL(`https://${trimmed}`).hostname.toLowerCase(); }
  catch { throw new BadRequestException("research_domain_invalid"); }
  if (hostname !== trimmed || !hostname.includes(".") || hostname.length > 253 || !/^[a-z0-9.-]+$/u.test(hostname)) {
    throw new BadRequestException("research_domain_invalid");
  }
  return hostname;
}

export function createSiteEvidencePackage(input: PackageInput) {
  const domain = normalizeResearchDomain(input.domain);
  const facts = input.facts.map((fact) => {
    const url = normalizeEvidenceUrl(fact.url, domain);
    const canonical = { kind: fact.kind, url, value: sanitizeEvidenceValue(fact.value, domain), provenance: fact.provenance };
    return { ...canonical, evidenceHash: digest(canonical) };
  });
  const canonical = {
    schemaVersion: "site-evidence-package-v1",
    domain,
    resultId: input.resultId,
    terminalStatus: input.terminalStatus,
    visitedUrls: [...new Set(input.visitedUrls.map((url) => normalizeEvidenceUrl(url, domain)))],
    redirects: input.redirects.map((redirect) => ({ from: normalizeEvidenceUrl(redirect.from, domain), to: normalizeEvidenceUrl(redirect.to, domain), status: redirect.status })),
    facts,
    counters: input.counters
  };
  return { ...canonical, packageHash: digest(canonical) };
}

function normalizeEvidenceUrl(value: string, domain: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new BadRequestException("research_evidence_url_invalid"); }
  if (!["http:", "https:"].includes(url.protocol) || canonicalResearchHost(url.hostname) !== canonicalResearchHost(domain) || url.username || url.password) {
    throw new BadRequestException("research_evidence_url_out_of_scope");
  }
  url.hash = "";
  url.search = "";
  return url.toString();
}

function canonicalResearchHost(value: string) {
  return value.toLowerCase().replace(/^www\./u, "");
}

function sanitizeEvidenceValue(value: unknown, domain: string, key = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeEvidenceValue(item, domain));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([name, item]) => !/(?:token|cookie|authorization|csrf|secret|hidden)/i.test(name) || safeStructuralResponsePath(name, item))
    .map(([name, item]) => [name, sanitizeEvidenceValue(item, domain, name)]));
  if (typeof value !== "string") return value;
  if (/^(?:url|href|action|pageUrl)$/i.test(key)) {
    try { return normalizeEvidenceUrl(value, domain); } catch { return "[REDACTED]"; }
  }
  if (EMAIL_VALUE.test(value) || /(?:token|cookie|authorization|csrf|secret)\s*[:=]/i.test(value)) return "[REDACTED]";
  return value.slice(0, 240);
}

function safeStructuralResponsePath(name: string, value: unknown) {
  return name === "responseSecretPath" && Array.isArray(value) && value.length > 0 && value.length <= 6
    && value.every((item) => typeof item === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(item));
}

const EMAIL_VALUE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

function digest(value: unknown) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

export { canonicalResearchHost, digest };
