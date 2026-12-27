import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { robotsTxtDisallows } from "../discovery/discovery-filter";
import { safeDiscoveryFetchText } from "../discovery/safe-discovery-http";
import { PlatformFlagsService } from "./platform-flags";
import { allowsConveyorReadonlyResearch, type ConveyorReadonlyResearchAuthority, PlatformResearchAuthorityError } from "./platform-conveyor-readonly-research-authority";
import { emailVerificationNoticeShapesFromHtml } from "./platform-email-verification-notice";
import { classifyFormSemantic, decodeCharacterReferences } from "./platform-readonly-form-evidence-extractor";
import { structuredReadonlyAdmissionBlocker, type StructuredReadonlyPolicySite } from "./platform-structured-readonly-policy";
import type { VNextEmailVerificationShape } from "./platform-vnext-adapter-candidate-contract";

/** v4 decodes character references in visible text (labels, button and link text, the title), as the browser
 * shows it: a v3 label "Terms &amp; Privacy" hashed differently from the worker's observed "Terms & Privacy", so a
 * CHECK:CHECKBOX:<label hash> route step materialized from HTTP evidence could never match at runtime. */
export const ANONYMOUS_ENRICHMENT_VERSION = "anonymous-enrichment-v4";
/** The selected-package materializer accepts a stored row on any of these: v3 and v4 rows carry
 * notice facts, v2 rows carry none and so yield no e-mail verification
 * declaration. v2 and v3 labels keep character references literal. */
export const ANONYMOUS_ENRICHMENT_ACCEPTED_VERSIONS = ["anonymous-enrichment-v2", "anonymous-enrichment-v3", ANONYMOUS_ENRICHMENT_VERSION] as const;
const USER_AGENT = "VeriFlow-Anonymous-Enrichment/1.0";
const ROBOTS_MAX_BYTES = 100_000;
const PAGE_MAX_BYTES = 250_000;
const STANDARD_PATHS = ["/login", "/register", "/signup", "/user/login", "/account/login"];
const SECRET = /(?:token|cookie|authorization|csrf|hidden|script|<[^>]+>)/i;
const EMAIL_VALUE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const CAPTCHA = /(?:captcha|recaptcha|hcaptcha|turnstile|verify you are human)/i;
type Target = { pageUrl: string; formIndex?: number; targetType: "field" | "button" | "link"; role?: string; tag?: string; type?: string; name?: string; id?: string; label?: string; placeholder?: string; visibleText?: string; cssHint?: string; observationMode: "http" | "playwright"; observedAt: string; evidenceHash: string };
export type ResearchHttpFetch = typeof safeDiscoveryFetchText;
type PilotSite = StructuredReadonlyPolicySite & { id: string; domain: string; url: string; notes: string | null; automationAllowed: boolean; priority: number };
export type AnonymousEnrichmentPilotPlan = {
  selected: Array<PilotSite & { policy: ReturnType<typeof policy> }>;
  rejected: Array<{ id: string; domain: string; reason: string }>;
  counts: { candidates: number; captchaExcluded: number; queryEligible: number; inspected: number; selected: number; rejected: number };
};

export type AnonymousEnrichmentDiagnostic = AnonymousEnrichmentPilotPlan & {
  databaseConnected: boolean;
  anonymousSiteEnrichmentTableAvailable: boolean;
  intakeBatch: { id: string; exists: boolean };
};

@Injectable()
export class PlatformAnonymousEnrichmentService {
  private fetchText: ResearchHttpFetch = safeDiscoveryFetchText;

  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  static createForTest(prisma: PrismaService, flags: PlatformFlagsService, config: ConfigService, fetchText: ResearchHttpFetch) {
    const service = new PlatformAnonymousEnrichmentService(prisma, flags, config);
    service.fetchText = fetchText;
    return service;
  }

  async selectPilot(limit = 10) {
    return (await this.planPilot(limit)).selected;
  }

  /** DB-only selection. This method deliberately never calls enrich(), fetch(), queues or AI. */
  async planPilot(limit = 10): Promise<AnonymousEnrichmentPilotPlan> {
    const selectedLimit = Math.min(Math.max(limit, 1), 10);
    const where = { status: "candidate" as const, NOT: { domain: { contains: "notion.site" } } };
    const [candidates, captchaExcluded, queryEligible, sites] = await Promise.all([
      this.prisma.site.count({ where: { status: "candidate" } }),
      this.prisma.site.count({ where: { status: "candidate", requiresCaptcha: true } }),
      this.prisma.site.count({ where }),
      this.prisma.site.findMany({ where, select: {
        id: true, domain: true, url: true, notes: true, status: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true, priority: true,
      }, orderBy: [{ priority: "desc" }, { createdAt: "asc" }], take: selectedLimit * 4 })
    ]);
    const rejected: AnonymousEnrichmentPilotPlan["rejected"] = [];
    const selected: AnonymousEnrichmentPilotPlan["selected"] = [];
    for (const site of sites as PilotSite[]) {
      const reason = pilotRejectionReason(site);
      if (reason) {
        rejected.push({ id: site.id, domain: site.domain, reason });
        continue;
      }
      if (selected.length < selectedLimit) selected.push({ ...site, policy: policy(site) });
    }
    return { selected, rejected, counts: { candidates, captchaExcluded, queryEligible, inspected: sites.length, selected: selected.length, rejected: rejected.length } };
  }

  /** Read-only diagnostic used by the CLI before any enrichment is allowed. */
  async diagnostic(limit = 10, intakeBatchId = "pc_batch_20260803"): Promise<AnonymousEnrichmentDiagnostic> {
    const [plan, connectivity, table, batch] = await Promise.all([
      this.planPilot(limit),
      this.prisma.$queryRaw<Array<{ ok: number }>>`SELECT 1 AS ok`,
      // PostgreSQL returns regclass here; cast explicitly because Prisma cannot
      // deserialize regclass from $queryRaw.
      this.prisma.$queryRaw<Array<{ available: string | null }>>`SELECT to_regclass('public."AnonymousSiteEnrichment"')::text AS available`,
      this.prisma.siteIntakeBatch.findUnique({ where: { id: intakeBatchId }, select: { id: true } })
    ]);
    return {
      ...plan,
      databaseConnected: connectivity[0]?.ok === 1,
      anonymousSiteEnrichmentTableAvailable: Boolean(table[0]?.available),
      intakeBatch: { id: intakeBatchId, exists: Boolean(batch) }
    };
  }

  async enrich(siteId: string, options: { allowPlaywright?: boolean; maxPages?: number; maxRequests?: number; researchAuthority?: ConveyorReadonlyResearchAuthority; preferredUrls?: string[]; requiredPolicyUrls?: string[]; includeRegistration?: boolean } = {}) {
    const maxPages = Math.min(4, Math.max(1, options.maxPages ?? 4));
    const maxRequests = Math.max(1, options.maxRequests ?? 20);
    const authorityAllowed = options.researchAuthority
      ? allowsConveyorReadonlyResearch(options.researchAuthority, "HTTP", { siteId, maxPages, maxRequests })
      : false;
    if (options.researchAuthority && !authorityAllowed) throw new PlatformResearchAuthorityError("READONLY_RESEARCH_NOT_AUTHORIZED");
    if (!this.flags.enabled("AI_READONLY_ENRICHMENT")) {
      if (!options.researchAuthority) throw new PlatformResearchAuthorityError("RESEARCH_FEATURE_DISABLED");
    }
    const site = await this.prisma.site.findUnique({ where: { id: siteId }, select: {
      id: true, domain: true, url: true, status: true, automationAllowed: true, requiresCaptcha: true, requiresProxy: true, disabledUntil: true,
    } });
    if (!site) throw new BadRequestException("site_not_eligible_for_enrichment");
    const decision = policy(site, authorityAllowed); if (decision.blocked) return this.persistBlocked(site, decision.reason!);
    const startedAt = Date.now(); const budget = new HttpRequestBudget(maxRequests);
    try {
      let origin = canonicalOrigin(site.url, site.domain);
      assertResearchHttpUrl(origin, site.domain, true);
      const robots = await this.getRobots(origin, site.domain, budget);
      origin = canonicalOrigin(robots.url, site.domain);
      const effectiveHost = new URL(origin).hostname;
      if (robotsTxtDisallows(robots.text, origin, USER_AGENT)) return this.persistBlocked(site, "robots_blocked", { requestCount: budget.used, durationMs: Date.now() - startedAt });
      for (const requiredUrl of canonicalRequiredPolicyUrls(options.requiredPolicyUrls, site.domain)) {
        if (robotsTxtDisallows(robots.text, requiredUrl, USER_AGENT)) return this.persistBlocked(site, "robots_blocked", { requestCount: budget.used, durationMs: Date.now() - startedAt });
      }
      const pages: PageObservation[] = [];
      const home = await this.getPage(origin, effectiveHost, budget, robots.text); pages.push(home);
      const candidates = candidateUrls(home, origin, effectiveHost, options.preferredUrls, options.includeRegistration !== false);
      for (const url of candidates.slice(0, Math.max(0, maxPages - 1))) {
        if (!budget.remaining) break;
        if (robotsTxtDisallows(robots.text, url, USER_AGENT)) return this.persistBlocked(site, "robots_blocked", { requestCount: budget.used, durationMs: Date.now() - startedAt });
        pages.push(await this.getPage(url, effectiveHost, budget, robots.text));
      }
      const observedAt = new Date().toISOString(); const aggregate = aggregatePages(pages, observedAt);
    // Playwright is deliberately a separate explicit branch. Unknown policy
    // never opens a browser; the current pilot invokes HTTP-only enrichment.
      if (options.allowPlaywright && decision.playwrightAllowed && this.flags.enabled("BROWSER_EXECUTION_ENABLED")) {
      // The browser implementation is intentionally not reached by batch code.
      // It remains a future operator-only fallback behind both policy and flag.
        aggregate.policyUncertain = false;
      }
      const value = { sourceUrl: origin, observedAt, mode: "http" as const, finalUrl: home.finalUrl, httpStatus: home.status, visitedUrls: unique([robots.url, ...pages.flatMap((page) => [page.url, page.finalUrl])]), redirects: pages.flatMap((page) => page.redirects), pageSummaries: pages.map((page) => ({ url: page.url, finalUrl: page.finalUrl, status: page.status, title: page.title, semanticPageType: semanticPageType(page), forms: page.forms, controls: page.targets, labels: page.labels, buttons: page.buttons, links: page.links, frameworkHints: page.frameworkHints, emailVerificationNotices: page.emailVerificationNotices })), redirectHosts: unique(pages.flatMap((page) => page.redirectHosts)), title: home.title, frameworkHints: aggregate.frameworkHints, observedEntrypoints: aggregate.entrypoints, observedTargets: aggregate.targets, forms: aggregate.forms, buttons: aggregate.buttons, labels: aggregate.labels, roles: aggregate.roles, placeholders: aggregate.placeholders, captchaMarkers: aggregate.captchaMarkers, successMarkers: [], placementSurfaces: aggregate.placementSurfaces, policyUncertain: decision.uncertain, blockedReason: aggregate.targets.length === 0 && aggregate.forms.length === 0 ? "no_useful_evidence" : undefined, sanitizationVersion: ANONYMOUS_ENRICHMENT_VERSION, contentHash: hash(aggregate), evidenceCount: aggregate.targets.length, httpCostUsd: new Prisma.Decimal(0), browserSeconds: 0, requestCount: budget.used, pagesAttempted: pages.length, pagesSucceeded: pages.filter((page) => page.status >= 200 && page.status < 400).length, durationMs: Date.now() - startedAt };
      return this.prisma.anonymousSiteEnrichment.create({ data: { siteId: site.id, ...value } as Prisma.AnonymousSiteEnrichmentUncheckedCreateInput });
    } catch (error) {
      return this.persistBlocked(site, classifyHttpError(error), { requestCount: budget.used, durationMs: Date.now() - startedAt });
    }
  }

  private async persistBlocked(site: { id: string; url: string; domain: string }, reason: string, metrics: { requestCount?: number; durationMs?: number } = {}) { return this.prisma.anonymousSiteEnrichment.create({ data: { siteId: site.id, sourceUrl: canonicalOrigin(site.url, site.domain), mode: "http", redirectHosts: [], observedEntrypoints: {}, observedTargets: [], forms: [], buttons: [], labels: [], roles: [], placeholders: [], captchaMarkers: [], successMarkers: [], placementSurfaces: [], policyUncertain: reason === "operator_or_policy_denied", blockedReason: reason, sanitizationVersion: ANONYMOUS_ENRICHMENT_VERSION, contentHash: hash({ site: site.domain, reason }), evidenceCount: 0, requestCount: metrics.requestCount ?? 0, durationMs: metrics.durationMs ?? 0 } }); }
  private async getRobots(origin: string, allowedHost: string, budget: HttpRequestBudget) {
    const url = `${origin}/robots.txt`;
    if (!budget.take()) return { url, status: 0, text: "", blockedReason: "request_limit" };
    const response = await this.fetchText({
      url,
      timeoutMs: number(this.config, "AI_ENRICHMENT_PAGE_TIMEOUT_MS", 8_000),
      maxBytes: ROBOTS_MAX_BYTES,
      maxRedirects: budget.remaining,
      headers: { "user-agent": USER_AGENT, accept: "text/plain" },
      redirectAllowed: (next) => isResearchHttpUrlAllowed(next, allowedHost, true, new URL(origin).protocol)
    });
    budget.consume(response.redirects);
    if (response.status === 404) return { url: response.url, status: response.status, text: "", blockedReason: undefined };
    const contentType = responseHeader(response.headers, "content-type");
    const encoding = responseHeader(response.headers, "content-encoding");
    if (response.status < 200 || response.status >= 300) return { url: response.url, status: response.status, text: "", blockedReason: undefined };
    if ((encoding && encoding.toLowerCase() !== "identity") || !/^text\/(?:plain|robots)(?:;|$)/i.test(contentType ?? "")) {
      return { url: response.url, status: response.status, text: "", blockedReason: undefined };
    }
    return { url: response.url, status: response.status, text: response.body, blockedReason: undefined };
  }

  private async getPage(url: string, allowedHost: string, budget: HttpRequestBudget, robotsText: string): Promise<PageObservation> {
    if (!budget.take()) return emptyPage(url, 0, [], "request_limit");
    assertResearchHttpUrl(url, allowedHost);
    const response = await this.fetchText({
      url,
      timeoutMs: number(this.config, "AI_ENRICHMENT_PAGE_TIMEOUT_MS", 8_000),
      maxBytes: PAGE_MAX_BYTES,
      maxRedirects: budget.remaining,
      headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" },
      redirectAllowed: (next) => {
        if (!isResearchHttpUrlAllowed(next, allowedHost, false, new URL(url).protocol)) return false;
        if (robotsTxtDisallows(robotsText, next.toString(), USER_AGENT)) throw new Error("research_robots_blocked");
        return true;
      }
    });
    budget.consume(response.redirects);
    const contentType = responseHeader(response.headers, "content-type") ?? "";
    const encoding = responseHeader(response.headers, "content-encoding");
    if (encoding && encoding.toLowerCase() !== "identity") return emptyPage(url, response.status, response.redirectChain ?? [], "unsupported_content_encoding");
    const html = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType) ? response.body : "";
    return parsePage(url, response.url, response.status, response.redirectChain ?? [], html);
  }
}

class HttpRequestBudget {
  used = 0;
  constructor(private readonly max: number) {}
  get remaining() { return this.max - this.used; }
  take() { if (this.used >= this.max) return false; this.used += 1; return true; }
  consume(count: number) { if (!Number.isInteger(count) || count < 0 || count > this.remaining) throw new Error("request_limit"); this.used += count; }
}

type FormField = { name?: string; id?: string; type: string; autocomplete?: string; ariaLabel?: string; placeholder?: string; label?: string };
type FormButton = { text: string; type: "submit" | "button" };
type FormObservation = { pageUrl: string; formIndex: number; action: string; method: string; semanticType: "LOGIN" | "REGISTER" | "PLACEMENT" | "PROFILE" | "OTHER"; fields: FormField[]; labels: string[]; buttons: string[]; buttonTargets: FormButton[] };
type PageObservation = { url: string; finalUrl: string; status: number; redirects: Array<{ from: string; to: string; status: number }>; redirectHosts: string[]; title?: string; links: Array<{ pageUrl: string; href: string; text: string }>; forms: FormObservation[]; targets: Target[]; buttons: string[]; labels: string[]; roles: string[]; placeholders: string[]; captchaMarkers: string[]; frameworkHints: string[]; emailVerificationNotices: VNextEmailVerificationShape[]; reason?: string };

export function parsePage(url: string, finalUrl: string, status: number, redirects: PageObservation["redirects"], html: string): PageObservation {
  const clean = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  const title = text(match(clean, /<title[^>]*>([\s\S]*?)<\/title>/i));
  const links = [...clean.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .flatMap((item) => { const href = resolveEvidenceLink(item[1]!, finalUrl); return href ? [{ pageUrl: finalUrl, href, text: text(item[2]) }] : []; })
    .filter((item) => safeText(item.text));
  const forms = [...clean.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi)].map((item, formIndex) => parseForm(item[1]!, item[2]!, formIndex, finalUrl));
  const observedAt = new Date().toISOString();
  const targets: Target[] = forms.flatMap((form) => [
    ...form.fields.map((field) => target(finalUrl, "field", observedAt, { formIndex: form.formIndex, tag: field.type === "textarea" ? "textarea" : "input", type: field.type, name: field.name, id: field.id, label: field.label ?? field.ariaLabel, placeholder: field.placeholder, cssHint: field.name ? `[name="${field.name}"]` : field.id ? `#${field.id}` : undefined })),
    ...form.buttonTargets.map((button) => target(finalUrl, "button", observedAt, { formIndex: form.formIndex, role: "button", tag: "button", type: button.type, visibleText: button.text }))
  ]);
  targets.push(...links.filter((link) => /login|log in|sign in|register|sign up|profile|account/i.test(`${link.href} ${link.text}`)).map((link) => target(finalUrl, "link", observedAt, { role: "link", visibleText: link.text })));
  const buttons = forms.flatMap((form) => form.buttons);
  const labels = forms.flatMap((form) => form.labels);
  const fields = forms.flatMap((form) => form.fields);
  const frameworkHints = unique([match(clean, /<meta\b[^>]*name=["']generator["'][^>]*content=["']([^"']+)["']/i) ?? "", /\bid=["']__next["']/i.test(clean) ? "nextjs" : "", /\bdata-v-app\b/i.test(clean) ? "vue" : "", /\bwp-content\b/i.test(clean) ? "wordpress" : ""]);
  return { url, finalUrl, status, redirects, redirectHosts: redirects.map((redirect) => new URL(redirect.to).hostname.toLowerCase()), title: safeText(title) ? title : undefined, links, forms, targets: dedupeTargets(targets), buttons: unique(buttons), labels: unique(labels), roles: unique(targets.map((item) => item.role).filter(Boolean) as string[]), placeholders: unique(fields.map((field) => field.placeholder).filter(Boolean) as string[]), captchaMarkers: unique([...(CAPTCHA.test(text(clean)) ? ["captcha_marker"] : [])]), frameworkHints, emailVerificationNotices: emailVerificationNoticeShapesFromHtml(html) };
}

function parseForm(attributes: string, body: string, formIndex: number, pageUrl: string): FormObservation {
  const labelRows = [...body.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label\s*>/gi)].map((item) => ({ forId: safeAttribute(attr(item[1]!, "for")), text: text(item[2]), body: item[2]! })).filter((item) => safeText(item.text));
  const fields = [...body.matchAll(/<input\b([^>]*)>|<textarea\b([^>]*)>/gi)].map((item) => item[1] ?? item[2] ?? "").flatMap((fieldAttributes) => {
    if (/type=["']?hidden\b/i.test(fieldAttributes) || /\bdisabled\b/i.test(fieldAttributes) || /\breadonly\b/i.test(fieldAttributes)) return [];
    const id = safeAttribute(attr(fieldAttributes, "id"));
    const name = safeAttribute(attr(fieldAttributes, "name"));
    const label = labelRows.find((row) => row.forId && row.forId === id)?.text
      ?? labelRows.find((row) => (id && row.body.includes(id)) || (name && row.body.includes(name)))?.text;
    return [{ name, id, type: safeAttribute(attr(fieldAttributes, "type")) || "text", autocomplete: safeAttribute(attr(fieldAttributes, "autocomplete")), ariaLabel: safeAttribute(attr(fieldAttributes, "aria-label")), placeholder: safeAttribute(attr(fieldAttributes, "placeholder")), label } satisfies FormField];
  });
  const buttonTargets: FormButton[] = [
    ...[...body.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button\s*>/gi)].flatMap((item) => {
      const label = text(item[2]);
      if (!safeText(label)) return [];
      const type = safeAttribute(attr(item[1]!, "type"))?.toLowerCase();
      return [{ text: label, type: !type || type === "submit" ? "submit" as const : "button" as const }];
    }),
    ...[...body.matchAll(/<input\b([^>]*)>/gi)].flatMap((item) => {
      const type = safeAttribute(attr(item[1]!, "type"))?.toLowerCase();
      const label = safeAttribute(attr(item[1]!, "value")) ?? "";
      return ["submit", "button"].includes(type ?? "") && safeText(label) ? [{ text: label, type: type as FormButton["type"] }] : [];
    })
  ];
  const buttons = buttonTargets.map((button) => button.text);
  const action = resolveEvidenceLink(attr(attributes, "action") ?? pageUrl, pageUrl) ?? pageUrl;
  const classified = classifyFormSemantic({ actionPath: new URL(action).pathname, formId: safeAttribute(attr(attributes, "id")), formName: safeAttribute(attr(attributes, "name")), fields, buttons });
  const signal = `${new URL(action).pathname} ${fields.flatMap((field) => [field.name, field.id, field.label, field.placeholder]).filter(Boolean).join(" ")} ${buttons.join(" ")}`;
  const semanticType = classified !== "OTHER" ? classified : /profile|account/i.test(signal) ? "PROFILE" : "OTHER";
  return { pageUrl, formIndex, action, method: (safeAttribute(attr(attributes, "method")) || "get").toLowerCase(), semanticType, fields, labels: labelRows.map((item) => item.text), buttons, buttonTargets };
}
function emptyPage(url: string, status: number, redirects: PageObservation["redirects"], reason: string): PageObservation { return { url, finalUrl: url, status, redirects, redirectHosts: redirects.map((redirect) => new URL(redirect.to).hostname.toLowerCase()), links: [], forms: [], targets: [], buttons: [], labels: [], roles: [], placeholders: [], captchaMarkers: [], frameworkHints: [], emailVerificationNotices: [], reason }; }
function aggregatePages(pages: PageObservation[], observedAt: string) {
  const links = pages.flatMap((page) => page.links).filter((link) => sameHostUrl(link.href, link.pageUrl));
  const forms = pages.flatMap((page) => page.forms);
  const fromForm = (type: FormObservation["semanticType"]) => forms.find((form) => form.semanticType === type)?.action;
  const fromLink = (expression: RegExp) => links.find((item) => expression.test(`${new URL(item.href).pathname} ${item.text}`))?.href;
  const entrypoints = compact({
    register: fromForm("REGISTER") ?? fromLink(/(?:^|\/)register|sign up|signup/i),
    login: fromForm("LOGIN") ?? fromLink(/(?:^|\/)login|log in|sign in/i),
    profile: fromForm("PROFILE") ?? fromLink(/(?:^|\/)(?:profile|account)(?:\/|$)/i),
    placement: fromForm("PLACEMENT") ?? fromLink(/(?:^|\/)(?:submit|publish|add-listing|create-listing)(?:\/|$)|\b(?:submit listing|publish|add listing|create listing)\b/i),
    public: fromLink(/(?:^|\/)(?:public|member|directory|listing)(?:\/|$)/i),
  });
  const targets = dedupeTargets(pages.flatMap((page) => page.targets));
  return { entrypoints, targets, forms: forms.slice(0, 12), buttons: unique(pages.flatMap((page) => page.buttons)), labels: unique(pages.flatMap((page) => page.labels)), roles: unique(pages.flatMap((page) => page.roles)), placeholders: unique(pages.flatMap((page) => page.placeholders)), captchaMarkers: unique(pages.flatMap((page) => page.captchaMarkers)), frameworkHints: unique(pages.flatMap((page) => page.frameworkHints)), placementSurfaces: links.filter((link) => /profile|listing|directory|submit|publish|create/i.test(`${link.href} ${link.text}`)).slice(0, 12), policyUncertain: true, observedAt };
}
function semanticPageType(page: PageObservation) { const formTypes = new Set(page.forms.map((form) => form.semanticType)); if (formTypes.has("PLACEMENT")) return "PLACEMENT"; if (formTypes.has("REGISTER")) return "REGISTER"; if (formTypes.has("LOGIN")) return "LOGIN"; if (formTypes.has("PROFILE")) return "PROFILE"; const value = `${new URL(page.finalUrl).pathname} ${page.title ?? ""}`; if (/login|log in|sign in/i.test(value)) return "LOGIN"; if (/register|sign up|signup/i.test(value)) return "REGISTER"; if (/profile|account/i.test(value)) return "PROFILE"; if (/submit|publish|create|add listing/i.test(value)) return "PLACEMENT"; if (/member|directory|listing|public/i.test(value)) return "PUBLIC_PAGE"; return "HOME_OR_OTHER"; }
function candidateUrls(home: PageObservation, origin: string, host: string, preferred: string[] = [], includeRegistration = true) { const signal = includeRegistration ? /login|log in|sign in|register|sign up|signup|profile|account/i : /login|log in|sign in|profile|account/i; const originProtocol = new URL(origin).protocol; const safePreferred = preferred.flatMap((raw) => { try { const value = new URL(raw); return value.hostname.toLowerCase() === host.toLowerCase() && ["http:", "https:"].includes(value.protocol) && isResearchProtocolAllowed(originProtocol, value.protocol) && !value.username && !value.password ? [value.toString()] : []; } catch { return []; } }); const linked = home.links.map((link) => { try { const value = new URL(link.href, origin); return value.hostname.toLowerCase() === host.toLowerCase() && isResearchProtocolAllowed(originProtocol, value.protocol) && signal.test(`${value.pathname} ${link.text}`) ? value.toString() : undefined; } catch { return undefined; } }).filter((value): value is string => Boolean(value)); const standard = STANDARD_PATHS.filter((path) => includeRegistration || !/register|signup/u.test(path)).map((path) => new URL(path, origin).toString()); return unique([...safePreferred, ...linked, ...standard]); }
function canonicalRequiredPolicyUrls(values: string[] | undefined, host: string) { if (!values) return []; if (!Array.isArray(values) || values.length > 5) throw new Error("required_policy_routes_invalid"); return [...new Set(values.map((raw) => { const url = new URL(raw); if (url.protocol !== "https:" || url.username || url.password || url.port || url.hostname.toLowerCase().replace(/^www\./u, "") !== host.toLowerCase().replace(/^www\./u, "")) throw new Error("required_policy_routes_invalid"); url.hash = ""; return url.toString(); }))]; }
function policy(site: StructuredReadonlyPolicySite & { automationAllowed: boolean }, conveyorAuthorized = false) {
  const blocker = structuredReadonlyAdmissionBlocker(site);
  return blocker
    ? { blocked: true, uncertain: false, playwrightAllowed: false, reason: blocker === "STRUCTURED_POLICY_PROHIBITED" ? "operator_or_policy_denied" : blocker.toLowerCase() }
    : { blocked: false, uncertain: !conveyorAuthorized && !site.automationAllowed, playwrightAllowed: conveyorAuthorized || site.automationAllowed, reason: undefined };
}
function pilotRejectionReason(site: PilotSite) {
  if (!isSafeDomain(site.domain)) return "invalid_domain";
  if (/^api\./i.test(site.domain)) return "api_subdomain";
  return structuredReadonlyAdmissionBlocker(site) ?? undefined;
}
function isSafeDomain(value: string) { try { const hostname = new URL(`https://${value}`).hostname.toLowerCase(); return hostname === value.toLowerCase() && hostname.includes("."); } catch { return false; } }
function canonicalOrigin(url: string, domain: string) { try { const parsed = new URL(url); const protocol = parsed.protocol === "http:" ? "http:" : "https:"; return canonicalResearchHost(parsed.hostname) === canonicalResearchHost(domain) ? `${protocol}//${parsed.host}` : `${protocol}//${domain}`; } catch { return `https://${domain}`; } }
function target(pageUrl: string, targetType: Target["targetType"], observedAt: string, values: Omit<Target, "pageUrl" | "targetType" | "observationMode" | "observedAt" | "evidenceHash">): Target { const base = { pageUrl, targetType, observationMode: "http" as const, observedAt, ...values }; return { ...base, evidenceHash: hash(base) }; }
function compact<T extends Record<string, unknown>>(value: T) { return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)); }
function attr(value: string, name: string) {
  const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\u0060]+))`, "i").exec(value);
  return found?.[1] ?? found?.[2] ?? found?.[3];
}
function match(value: string, expression: RegExp) { return expression.exec(value)?.[1]?.trim(); }
function resolveEvidenceLink(value: string, base: string) { try { const url = new URL(value, base); const root = new URL(base); if (!["http:", "https:"].includes(url.protocol) || url.hostname.toLowerCase() !== root.hostname.toLowerCase() || !isResearchProtocolAllowed(root.protocol, url.protocol) || url.username || url.password || !isStandardPort(url)) return undefined; url.search = ""; url.hash = ""; return url.toString(); } catch { return undefined; } }
function sameHostUrl(value: string, base: string) { try { return new URL(value).hostname.toLowerCase() === new URL(base).hostname.toLowerCase(); } catch { return false; } }
function text(value?: string) { return decodeCharacterReferences((value ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 240); }
function safeText(value: string) { return Boolean(value) && !SECRET.test(value) && !EMAIL_VALUE.test(value) && value.length <= 240; }
function dedupeTargets(values: Target[]) { return [...new Map(values.filter((value) => safeText(value.label ?? value.placeholder ?? value.visibleText ?? value.cssHint ?? "")).map((value) => [value.evidenceHash, value])).values()]; }
function unique(values: string[]) { return [...new Set(values.filter(safeText))].slice(0, 48); }
function hash(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function number(config: ConfigService, key: string, fallback: number) { const value = Number(config.get<string>(key, String(fallback))); return Number.isFinite(value) && value > 0 ? value : fallback; }
export function classifyHttpError(error: unknown) {
  const codes: string[] = [];
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const value = current as { name?: string; message?: string; code?: string; cause?: unknown };
    const message = value.message ?? "";
    if (message === "research_robots_blocked") return "robots_blocked";
    if (message === "discovery_redirect_not_allowed") return "external_redirect_blocked";
    if (message === "discovery_response_too_large") return "response_too_large";
    if (message === "research_url_not_allowed" || message === "discovery_dns_not_public" || message.includes("public_http_without_userinfo")) return "blocked_security";
    if (message === "discovery_request_timeout" || value.name === "TimeoutError" || value.name === "AbortError") return "timeout";
    if (typeof value.code === "string") codes.push(value.code);
    current = value.cause;
  }
  if (codes.some((code) => /^(?:ENOTFOUND|EAI_AGAIN)$/u.test(code))) return "dns_error";
  if (codes.some((code) => /(?:TIMEOUT|TIMEDOUT)/u.test(code))) return "timeout";
  if (codes.some((code) => /(?:TLS|SSL|CERT|SELF_SIGNED|UNABLE_TO_VERIFY)/u.test(code))) return "tls_error";
  if (codes.some((code) => /^(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET)$/u.test(code))) return "connection_error";
  return "unknown_error";
}

function assertResearchHttpUrl(value: string, allowedHost: string, allowCanonicalAlias = false) { if (!isResearchHttpUrlAllowed(new URL(value), allowedHost, allowCanonicalAlias)) throw new Error("research_url_not_allowed"); }
function isResearchHttpUrlAllowed(url: URL, allowedHost: string, allowCanonicalAlias = false, sourceProtocol = url.protocol) { const hostnameMatches = allowCanonicalAlias ? canonicalResearchHost(url.hostname) === canonicalResearchHost(allowedHost) : url.hostname.toLowerCase() === allowedHost.toLowerCase(); return ["http:", "https:"].includes(url.protocol) && isResearchProtocolAllowed(sourceProtocol, url.protocol) && hostnameMatches && !url.username && !url.password && isStandardPort(url); }
function isResearchProtocolAllowed(sourceProtocol: string, targetProtocol: string) { return targetProtocol === sourceProtocol || sourceProtocol === "http:" && targetProtocol === "https:"; }
function canonicalResearchHost(value: string) { return value.toLowerCase().replace(/^www\./u, ""); }
function isStandardPort(url: URL) { return !url.port || (url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443"); }
function responseHeader(headers: Record<string, string | string[] | undefined>, name: string) { const value = headers[name.toLowerCase()]; return Array.isArray(value) ? value[0] : value; }
function safeAttribute(value?: string) { return value && safeText(value) ? value.replace(/\s+/g, " ").trim().slice(0, 180) : undefined; }
