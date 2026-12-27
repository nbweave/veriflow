import { createHash, randomInt } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import type { PrismaClient } from "@prisma/client";
import { PlatformAcceptedEvidenceManifestService, PlatformAcceptedEvidenceMaterializerService } from "../../platform-accepted-evidence-manifest.service";
import { PlatformAiAdapterCandidateService } from "../../platform-ai-adapter-candidate.service";
import { PlatformAnonymousEnrichmentService, type ResearchHttpFetch } from "../../platform-anonymous-enrichment.service";
import { stableSerialize } from "../../platform-domain";
import { PlatformEvidenceAggregationService } from "../../platform-evidence-aggregation.service";
import { PlatformEvidenceQualificationService } from "../../platform-evidence-qualification.service";
import { PlatformFlagsService } from "../../platform-flags";
import type { PlatformModelPort, PlatformModelRequest } from "../../platform-model-port";
import { PlatformSiteEvidencePackageService, SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION } from "../../platform-site-evidence-package.service";
import { parseVNextAdapterCandidateDraft, type AiAdapterCandidateProposal } from "../../platform-vnext-adapter-candidate-contract";
import type { RelevantSeedWrites } from "./seed-writes";

/**
 * Producer half of the W3C producer-to-consumer proof (mission VERIFLOW-EMAIL-CONFIRMATION-20261024, wave 3a). Test
 * support only; no production code imports it. Adapted copies of the P9 PostgreSQL test's helpers
 * (platform-email-verification-producer.postgres.test.ts at a881e76), because test files must not import each other:
 * recorded HTML goes through the REAL HTTP researcher (createForTest fetch seam, no network), the REAL selected-package
 * materializer, qualification, manifest and accepted-evidence aggregation, and the REAL candidate generator behind a
 * fake model port that never leaves the process. Every identity is synthetic; every host is a reserved test name with
 * no digit run.
 */

/** Distinctive notice sentences (leak-scan needles: none of them may reach a persisted row or a log line). */
export const LINK_NOTICE_FRAGMENT = "confirmation link to activate your account";
export const CODE_NOTICE_FRAGMENT = "verification code to confirm your email address";
export const MIXED_NOTICE_FRAGMENT = "confirm your email with the code we send";
export const NOTICE_NEEDLES = [LINK_NOTICE_FRAGMENT, CODE_NOTICE_FRAGMENT, MIXED_NOTICE_FRAGMENT, "we will email you"] as const;

/** The registration page's notice paragraph per variant. Only this paragraph differs between variants. */
export const NOTICES = {
  magicLink: `<p>After you sign up, we will email you a ${LINK_NOTICE_FRAGMENT}.</p>`,
  code: `<p>After you sign up, we will email you a ${CODE_NOTICE_FRAGMENT}.</p>`,
  mixed: `<p>We will email you a confirmation link.</p><p>You can also ${MIXED_NOTICE_FRAGMENT}.</p>`,
  none: "<p>Join the community today.</p>",
} as const;
export type NoticeVariant = keyof typeof NOTICES;

export type SeededSite = { id: string; domain: string };
export type Operator = { id: string; email: string };

export function letters(count: number) { return Array.from({ length: count }, () => String.fromCharCode(97 + randomInt(26))).join(""); }
export function hex(...parts: string[]) { return createHash("sha256").update(parts.join("|")).digest("hex"); }

/** A candidate site that the project journey, the Site Laboratory promotion and the resolver all accept: https, no port,
 * automation allowed, no proxy or CAPTCHA requirement, with an active synthetic permission (scope automation:execute
 * and content:publish). The permission is created before any research, so it never post-dates an observation. */
export async function seedSite(prisma: PrismaClient, writes: RelevantSeedWrites, label = "w"): Promise<SeededSite> {
  const domain = `${label}${letters(10)}.ec-consumer.example.test`;
  const site = await prisma.site.create({ data: { domain, url: `https://${domain}/`, status: "candidate", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, priority: 1 }, select: { id: true, domain: true } });
  await writes.sitePermissionEvidence({
    siteId: site.id, evidenceType: "synthetic", evidenceReference: `synthetic:${domain}`,
    registrySource: "ec-w3c-fixture", registryDigest: hex("registry", domain), registryRow: 1,
    scope: ["automation:execute", "content:publish"],
  });
  return site;
}

export async function seedOperator(prisma: PrismaClient): Promise<Operator> {
  return prisma.user.create({ data: { email: `operator-${letters(10)}@ec-consumer.example.test`, passwordHash: "w3c-placeholder-not-a-password-hash", role: "operator", isActive: true }, select: { id: true, email: true } });
}

export function producerFlags() {
  return new PlatformFlagsService(new ConfigService({ AI_PROVIDER_ENABLED: "true", AI_EVIDENCE_ACQUISITION_ENABLED: "true" }));
}

/** The registration page, identical for the HTTP researcher (recorded) and the loopback browser (served). */
export function registrationPageHtml(notice: string) {
  return `<!doctype html><html><head><title>Create account</title></head><body><main id="main"><h1>Create account</h1>${notice}
      <form action="/register" method="post"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
        <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="new-password" required>
        <button type="submit">Create account</button></form></main></body></html>`;
}

export const HOME_PAGE_HTML = '<!doctype html><html><head><title>Consumer fixture</title></head><body><main><h1>Welcome</h1><a href="/register">Sign up</a></main></body></html>';

/** Recorded HTTP responses for the HTTP researcher's fetch seam: no socket is opened. */
export function recordedFetch(pages: Record<string, string>): ResearchHttpFetch & { readonly hits: string[] } {
  const hits: string[] = [];
  const fetchText = (async (input: { url: string }) => {
    const path = new URL(input.url).pathname;
    hits.push(path);
    const body = pages[path];
    return { status: body ? 200 : 404, headers: { "content-type": path === "/robots.txt" ? "text/plain" : "text/html; charset=utf-8" }, body: body ?? "", url: input.url, redirects: 0, redirectChain: [] };
  }) as unknown as ResearchHttpFetch & { readonly hits: string[] };
  Object.defineProperty(fetchText, "hits", { value: hits });
  return fetchText;
}

export function recordedSite(variant: NoticeVariant) {
  return recordedFetch({ "/": HOME_PAGE_HTML, "/register": registrationPageHtml(NOTICES[variant]) });
}

export function recordedResearcher(prisma: PrismaClient, fetchText: ResearchHttpFetch) {
  return PlatformAnonymousEnrichmentService.createForTest(prisma as never, producerFlags(), new ConfigService({ AI_EVIDENCE_ACQUISITION_ENABLED: "true" }), fetchText);
}

export async function research(prisma: PrismaClient, site: SeededSite, variant: NoticeVariant) {
  const created = await recordedResearcher(prisma, recordedSite(variant)).enrich(site.id);
  return prisma.anonymousSiteEnrichment.findUniqueOrThrow({ where: { id: created.id } });
}

export function generator(prisma: PrismaClient, model: PlatformModelPort) {
  return new PlatformAiAdapterCandidateService(prisma as never, producerFlags(), new PlatformAcceptedEvidenceMaterializerService(prisma as never, new PlatformEvidenceAggregationService(prisma as never)), model);
}

/** Recorded research -> package -> qualification -> manifest -> generator; the draft is re-read from PostgreSQL and
 * parsed with the real parser. */
export async function produce(prisma: PrismaClient, site: SeededSite, variant: NoticeVariant, model: FakeModel) {
  const enrichment = await research(prisma, site, variant);
  const packaged = await new PlatformSiteEvidencePackageService(prisma as never).materializeHttp({ siteId: site.id, source: { id: enrichment.id, expectedContentHash: enrichment.contentHash } });
  const qualification = await new PlatformEvidenceQualificationService(prisma as never).qualify({
    packageId: packaged.package.id, expectedPackageHash: packaged.package.packageHash, domain: site.domain, verdict: "ACCEPTED", reasonCode: "VALIDATED",
    extractorVersion: SELECTED_SITE_EVIDENCE_PACKAGE_MATERIALIZER_VERSION, validatorRevision: "w3c-producer-consumer-proof",
  });
  const manifest = await new PlatformAcceptedEvidenceManifestService(prisma as never).create({ domain: site.domain, entries: [{ packageId: packaged.package.id, packageHash: packaged.package.packageHash, qualificationId: qualification.id, qualificationHash: qualification.qualificationHash }] });
  const created = await generator(prisma, model).create({ manifestId: manifest.id, expectedManifestHash: manifest.manifestHash });
  const draft = await prisma.vNextAdapterCandidateDraft.findUniqueOrThrow({ where: { id: created.id } });
  const packageRow = await prisma.siteEvidencePackage.findUniqueOrThrow({ where: { id: packaged.package.id } });
  return { enrichment, packageFacts: packageRow.facts as Array<{ kind: string; url: string; value: unknown }>, draft, parsed: parseVNextAdapterCandidateDraft(draft.contract) };
}

/** The real operator review (STATIC_VALIDATED -> CANARY_ELIGIBLE re-parses the stored contract and writes an audit event). */
export async function approve(prisma: PrismaClient, candidateId: string, operator: Operator) {
  return generator(prisma, new FakeModel("bootstrap")).review(candidateId, "approve", "w3c producer-consumer proof", { sub: operator.id, email: operator.email, role: "operator" } as never);
}

/** The model port double. It never leaves the process: it records each request and returns either the recorded empty
 * proposal (the generator then assembles its evidence-proved bootstrap itself) or a proposal built only from the
 * aliases in the request's own catalog. */
export class FakeModel implements PlatformModelPort {
  readonly calls: PlatformModelRequest[] = [];
  constructor(private readonly mode: "bootstrap" | "catalog") {}
  async generate(request: PlatformModelRequest) {
    this.calls.push(request);
    return { value: this.mode === "bootstrap" ? { r: "ACCOUNT_REQUIRED", f: [], m: ["REGISTRATION_EVIDENCE_MISSING"], q: 0 } : catalogProposal(request), model: "w3c-fake-model", inputTokens: 0, outputTokens: 0, costUsd: 0, durationMs: 0 };
  }
}

function catalogProposal(request: PlatformModelRequest): AiAdapterCandidateProposal {
  const catalog = (JSON.parse(request.input) as { x: Array<{ e: string; k: string; p: string; s: Record<string, unknown> }> }).x;
  const form = catalog.find((item) => item.k === "FORM" && item.s.semantic === "REGISTER");
  const email = catalog.find((item) => item.k === "CONTROL" && item.s.pv === "EMAIL");
  const password = catalog.find((item) => item.k === "CONTROL" && item.s.pv === "PASSWORD");
  const commit = catalog.find((item) => item.k === "CONTROL" && item.s.commit === "REGISTER");
  if (!form || !email || !password || !commit) throw new Error(`catalog_incomplete:${JSON.stringify(catalog.map((item) => [item.k, item.p, item.s]))}`);
  return { r: "ACCOUNT_REQUIRED", f: [{ n: "REGISTRATION", a: [
    { t: "NAVIGATE", e: form.e, v: null, i: "NAVIGATION" },
    { t: "FILL", e: email.e, v: "EMAIL", i: "NON_MUTATING_CONTROL" },
    { t: "FILL", e: password.e, v: "PASSWORD", i: "NON_MUTATING_CONTROL" },
    { t: "CLICK", e: commit.e, v: null, i: "REGISTRATION_SUBMIT" },
  ] }], m: [], q: .9 };
}

/** What the model saw that it must never see: notice facts, shape names or notice wording. Empty when clean. */
export function promptNoticeLeaks(request: PlatformModelRequest) {
  const prompt = `${request.system}\n${request.input}`;
  return [
    prompt.includes("EMAIL_VERIFICATION_NOTICE") ? "EMAIL_VERIFICATION_NOTICE" : null,
    prompt.includes("MAGIC_LINK") ? "MAGIC_LINK" : null,
    /\bOTP\b/u.test(prompt) ? "OTP" : null,
    ...NOTICE_NEEDLES.filter((needle) => prompt.toLowerCase().includes(needle.toLowerCase())),
  ].filter((item): item is string => Boolean(item));
}

export function noticeFacts(facts: Array<{ kind: string; url: string; value: unknown }>) {
  return facts.filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map((fact) => ({ url: fact.url, value: fact.value }));
}

/** The stored contract's own hash, recomputed from its body (the parser's binding). */
export function recomputedHash(contract: unknown) {
  const { candidateHash: _hash, candidateRef: _ref, ...body } = contract as Record<string, unknown>;
  return `sha256:${createHash("sha256").update(stableSerialize(body)).digest("hex")}`;
}
