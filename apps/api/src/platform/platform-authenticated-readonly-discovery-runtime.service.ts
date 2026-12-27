import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";
import { readSiteAccountPassword } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformFlagsService } from "./platform-flags";
import { SiteContractSchema, type Assertion, type SemanticTarget } from "./platform-domain";
import { guardAuthenticatedReadonlyControl, guardAuthenticatedReadonlyRequest, platformDiscoveryApprovalHash } from "./platform-authenticated-readonly-discovery.service";

const EVIDENCE_SCHEMA = "authenticated-discovery-v1";
const ARTIFACT_RESERVE_MS = 2_000;
const MAX_INSPECTION_PAGES = 4;
export type DiscoveryEvidenceKind = "AUTHENTICATED_ENTRYPOINT" | "LOGIN_ASSERTION" | "PROFILE_SURFACE" | "PLACEMENT_SURFACE" | "FIELD_TARGET" | "ACTION_TARGET" | "PLACEMENT_ASSERTION_CANDIDATE" | "PUBLIC_URL_CANDIDATE" | "CAPTCHA_MARKER" | "HUMAN_GATE";
export type BrowserFactory = () => Promise<Browser>;
export type DiscoverySecretReader = (ref: string, binding: { siteId: string; emailAccountId: string }) => Promise<string>;
type DiscoveryTimeline = { at: string; event: string; detail?: Record<string, unknown> };
type ObservedControl = { kind: DiscoveryEvidenceKind; roleOrType?: string; label?: string; control?: string; mutationRequired: boolean };
export type LoginMutationWindowState = "PRE_LOGIN" | "LOGIN_FORM_READY" | "LOGIN_SUBMIT_ARMED" | "LOGIN_POST_IN_FLIGHT" | "LOGIN_POST_CONSUMED" | "LOGIN_ASSERTION_PENDING" | "AUTHENTICATED_READ_ONLY" | "TERMINAL_BLOCKED";
export class ExactLoginMutationWindow {
  state: LoginMutationWindowState = "PRE_LOGIN"; loginPostCount = 0; loginGetCount = 0; unexpectedMutationCount = 0; blockedMutationCount = 0; loginSubmitClickCount = 0; redirectCount = 0; loginAssertionReachedAt: string | null = null;
  constructor(private readonly envelope: { allowedHost: string; allowedPath: string; maxPostCount: number }) {}
  formReady() { this.state = "LOGIN_FORM_READY"; }
  armSubmit() { if (this.state !== "LOGIN_FORM_READY") return "BLOCKED_LOGIN_POST_SEQUENCE"; this.loginSubmitClickCount += 1; this.state = "LOGIN_SUBMIT_ARMED"; return null; }
  request(method: string, url: string) { const parsed = new URL(url); const normalized = method.toUpperCase(); if (normalized === "GET" || normalized === "HEAD") { this.loginGetCount += 1; return null; } if (normalized !== "POST") return this.block("BLOCKED_LOGIN_POST_SEQUENCE"); if (this.state !== "LOGIN_SUBMIT_ARMED") return this.block(this.state === "AUTHENTICATED_READ_ONLY" ? "BLOCKED_POST_ASSERTION_MUTATION" : "BLOCKED_LOGIN_POST_SEQUENCE"); if (parsed.hostname.toLowerCase() !== this.envelope.allowedHost) return this.block("BLOCKED_LOGIN_POST_HOST"); if (parsed.pathname !== this.envelope.allowedPath || parsed.search) return this.block("BLOCKED_LOGIN_POST_PATH"); if (this.loginPostCount >= this.envelope.maxPostCount) return this.block("BLOCKED_LOGIN_POST_COUNT"); this.loginPostCount += 1; this.state = "LOGIN_POST_CONSUMED"; return null; }
  assertionPassed() { if (this.loginPostCount !== 1) return this.block("LOGIN_ASSERTION_FAILED"); this.state = "AUTHENTICATED_READ_ONLY"; this.loginAssertionReachedAt = new Date().toISOString(); return null; }
  private block(code: string) { this.unexpectedMutationCount += 1; this.blockedMutationCount += 1; this.state = "TERMINAL_BLOCKED"; return code; }
}

export class AuthenticatedDiscoveryRuntimeError extends Error {
  constructor(readonly code: "approval_invalid" | "login_failed" | "blocked_security" | "time_budget_exceeded" | "runtime_error", message: string) { super(message); }
}
class LoginAssertionMismatchError extends Error {}

export function sanitizeDiscoveryLabel(value: string | null | undefined) {
  return (value ?? "").replace(/[\r\n\t]+/g, " ").replace(/(?:password|token|cookie|csrf|authorization)\s*[:=]?\s*\S+/gi, "[REDACTED]").trim().slice(0, 160);
}
export function discoveredEvidenceHash(pageUrl: string, item: ObservedControl) {
  return createHash("sha256").update(JSON.stringify({ schema: EVIDENCE_SCHEMA, pageUrl, ...item })).digest("hex");
}
export function filterAuthenticatedObservedLinks(pageUrl: string, links: Array<{ href: string; label: string }>, allowedHost: string) {
  const unique = new Set<string>();
  return links.flatMap((link) => {
    try {
      const target = new URL(link.href, pageUrl);
      if (guardAuthenticatedReadonlyRequest("GET", target.toString(), allowedHost) || unique.has(target.toString())) return [];
      unique.add(target.toString());
      return [{ url: target.toString(), label: sanitizeDiscoveryLabel(link.label) }];
    } catch { return []; }
  });
}

@Injectable()
export class PlatformAuthenticatedReadonlyDiscoveryRuntimeService {
  private browserFactory: BrowserFactory = () => chromium.launch({ headless: true });
  private secretReader: DiscoverySecretReader = readSiteAccountPassword;
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  /** Test-only instance seam. Production uses the private Playwright factory. */
  setBrowserFactoryForTest(factory: BrowserFactory) { this.browserFactory = factory; }
  /** Test-only instance seam; no secret value is stored on the service. */
  setSecretReaderForTest(reader: DiscoverySecretReader) { this.secretReader = reader; }

  async execute(planId: string) {
    if (!this.flags.enabled("AUTHENTICATED_READONLY_DISCOVERY")) throw new AuthenticatedDiscoveryRuntimeError("approval_invalid", "authenticated_readonly_discovery_disabled");
    if (this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new AuthenticatedDiscoveryRuntimeError("approval_invalid", "production_execution_guard_failed");
    const artifactsDir = this.config.get<string>("PLATFORM_ARTIFACTS_DIR");
    if (!artifactsDir || !(await writable(artifactsDir))) throw new AuthenticatedDiscoveryRuntimeError("runtime_error", "authenticated_discovery_artifact_directory_unavailable");
    const loaded = await this.loadApprovedPlan(planId);
    const run = await this.createOneShotRun(loaded);
    return this.executeReservedRun(run.id, loaded, artifactsDir);
  }

  private async loadApprovedPlan(planId: string) {
    const plan = await this.prisma.platformDiscoveryPlan.findUnique({
      where: { id: planId },
      include: {
        completion: true,
        site: { select: { domain: true } },
        siteAccountCredential: { include: { emailAccount: { select: { id: true, email: true, status: true, secretRef: true } } } }
      }
    });
    if (!plan?.siteAccountCredential || !plan.completion.policyAllowed) throw new AuthenticatedDiscoveryRuntimeError("approval_invalid", "authenticated_discovery_plan_not_ready");
    const adapterVersion = plan.sourceAdapterVersionId ? await this.prisma.adapterVersion.findUnique({ where: { id: plan.sourceAdapterVersionId }, include: { adapter: true } }) : null;
    const contract = SiteContractSchema.safeParse(adapterVersion?.contract);
    const urls = Array.isArray(plan.approvedUrls) ? plan.approvedUrls.filter((item): item is string => typeof item === "string") : [];
    const entryUrl = urls[0];
    let host = ""; try { host = entryUrl ? new URL(entryUrl).hostname.toLowerCase() : ""; } catch { /* rejected below */ }
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim();
    const approval = await this.prisma.platformDiscoveryApproval.findFirst({ where: { discoveryPlanId: plan.id, status: "APPROVED_NOT_STARTED", expiresAt: { gt: new Date() }, runs: { none: {} } }, include: { loginMutationEnvelope: true } });
    const account = plan.siteAccountCredential;
    const envelope = approval?.loginMutationEnvelope;
    const expectedApprovalHash = approval && envelope?.allowedPath && envelope.expectedSubmitEvidenceHash ? platformDiscoveryApprovalHash({
      planId: plan.id, planHash: plan.planHash, releaseSha: approval.releaseSha, domain: plan.site.domain, approvedUrls: urls,
      mode: plan.mode, accountReference: account.id, maxWallTimeSeconds: plan.maxWallTimeSeconds, maxCostUsd: Number(plan.maxCostUsd),
      retries: plan.maxRetries, maxAccounts: plan.maxAccounts, expiresAt: approval.expiresAt.toISOString(), oneShot: true, approvedBy: approval.approvedBy,
      loginMutationEnvelopeId: envelope.id, loginMutationEnvelopeVersion: envelope.envelopeVersion, loginMutationEnvelopeHash: envelope.envelopeHash,
      loginMutationAdapterVersionId: envelope.adapterVersionId, loginMutationMaxPostCount: envelope.maxPostCount,
      loginMutationAllowedPath: envelope.allowedPath, loginMutationSubmitEvidenceHash: envelope.expectedSubmitEvidenceHash
    }) : null;
    const valid = Boolean(
      approval && releaseSha && /^[0-9a-f]{40}$/u.test(releaseSha) && approval.approvalHash === expectedApprovalHash && approval.planHash === plan.planHash && approval.approvedMode === plan.mode && approval.releaseSha === releaseSha && approval.approvedDomain === plan.site.domain &&
      JSON.stringify(approval.approvedUrls) === JSON.stringify(urls) && approval.accountReference === account.id && approval.maxWallTimeSeconds === 60 && Number(approval.maxCostUsd) === 0.01 && approval.retries === 0 && approval.maxAccounts === 1 && approval.oneShot &&
      account.status === "confirmed" && account.confirmedAt && account.secretRef && account.emailAccount?.secretRef && ["available", "reserved", "used"].includes(account.emailAccount?.status ?? "") &&
      adapterVersion?.adapter.id === plan.sourceAdapterId && adapterVersion.adapter.type === "exact" && ["canary", "production"].includes(adapterVersion.adapter.status) &&
      contract.success && contract.data.loginFlow && contract.data.domain === plan.site.domain && contract.data.policy.automationAllowed && !contract.data.policy.humanGates.length &&
      entryUrl && host && urls.length === 1 && contract.data.policy.allowedHosts.includes(host) &&
      approval.loginMutationEnvelope?.status === "REVIEWED" && approval.loginMutationEnvelope.allowedMethod === "POST" && approval.loginMutationEnvelope.allowedHost === host && Boolean(approval.loginMutationEnvelope.allowedPath) && approval.loginMutationEnvelope.maxPostCount === 1 && approval.loginMutationEnvelope.allowedBeforeAssertionOnly && Boolean(approval.loginMutationEnvelope.expectedSubmitEvidenceHash) &&
      approval.loginMutationEnvelopeId === approval.loginMutationEnvelope.id && approval.loginMutationEnvelopeVersion === approval.loginMutationEnvelope.envelopeVersion && approval.loginMutationEnvelopeHash === approval.loginMutationEnvelope.envelopeHash && approval.loginMutationAdapterVersionId === adapterVersion.id && approval.loginMutationAdapterVersionId === approval.loginMutationEnvelope.adapterVersionId && approval.loginMutationMaxPostCount === 1 && approval.loginMutationAllowedPath === approval.loginMutationEnvelope.allowedPath && Boolean(approval.loginMutationSubmitEvidenceHash) && approval.loginMutationSubmitEvidenceHash === approval.loginMutationEnvelope.expectedSubmitEvidenceHash
    );
    if (!valid || !contract.success || !contract.data.loginFlow || !entryUrl || !approval || !account.emailAccount || !account.emailAccountId) throw new AuthenticatedDiscoveryRuntimeError("approval_invalid", "authenticated_discovery_approval_or_contract_invalid");
    return { plan, approval, contract: contract.data, entryUrl, host, account: { ...account, emailAccount: account.emailAccount, emailAccountId: account.emailAccountId } };
  }

  private async createOneShotRun(loaded: Awaited<ReturnType<PlatformAuthenticatedReadonlyDiscoveryRuntimeService["loadApprovedPlan"]>>) {
    try {
      return await this.prisma.$transaction(async (tx) => tx.platformDiscoveryRun.create({ data: {
        planId: loaded.plan.id, approvalId: loaded.approval.id, siteId: loaded.plan.siteId, accountReference: loaded.account.id, status: "STARTING", contextId: randomUUID(), artifactMetadata: { schemaVersion: EVIDENCE_SCHEMA, timeline: [] }
      } }));
    } catch { throw new AuthenticatedDiscoveryRuntimeError("approval_invalid", "authenticated_discovery_approval_already_consumed"); }
  }

  private async executeReservedRun(runId: string, loaded: Awaited<ReturnType<PlatformAuthenticatedReadonlyDiscoveryRuntimeService["loadApprovedPlan"]>>, artifactsDir: string) {
    const started = Date.now(); const deadline = started + loaded.approval.maxWallTimeSeconds * 1_000 - ARTIFACT_RESERVE_MS;
    const timeline: DiscoveryTimeline[] = []; const note = (event: string, detail?: Record<string, unknown>) => timeline.push({ at: new Date().toISOString(), event, detail });
    let browser: Browser | undefined; let context: BrowserContext | undefined; let page: Page | undefined; let mutationRequests = 0; let pagesVisited = 0; let evidenceCount = 0;
    const contextId = randomUUID(); const artifacts: Record<string, unknown> = {};
    const elapsed = () => Date.now() - started;
    let finalStatus: "COMPLETED_USEFUL" | "COMPLETED_INSUFFICIENT" | "BLOCKED_SECURITY" | "TIME_BUDGET_EXCEEDED" | "HUMAN_REQUIRED" | "FAILED_RUNTIME" = "FAILED_RUNTIME";
    let failureCategory: string | undefined; let failureDetail: string | undefined;
    try {
      browser = await this.browserFactory(); context = await browser.newContext();
      if ((await context.cookies()).length !== 0) throw new AuthenticatedDiscoveryRuntimeError("blocked_security", "authenticated_discovery_context_not_fresh");
      const reviewedEnvelope = loaded.approval.loginMutationEnvelope!;
      const mutationWindow = new ExactLoginMutationWindow({ allowedHost: reviewedEnvelope.allowedHost, allowedPath: reviewedEnvelope.allowedPath!, maxPostCount: reviewedEnvelope.maxPostCount });
      await context.route("**/*", async (route) => {
        const request = route.request(); let verdict: string | null = null;
        try { if (new URL(request.url()).hostname.toLowerCase() !== loaded.host) verdict = "external_navigation_blocked"; else verdict = mutationWindow.request(request.method(), request.url()); } catch { verdict = "invalid_navigation_url"; }
        if (verdict) { if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method().toUpperCase())) mutationRequests += 1; note("request_blocked", { category: verdict }); await route.abort("blockedbyclient"); return; }
        await route.continue();
      });
      await context.tracing.start({ screenshots: true, snapshots: true });
      page = await context.newPage(); note("context_created", { fresh: true });
      const login = loaded.contract.loginFlow!; const timeout = Math.min(login.timeoutMs ?? 20_000, Math.max(1_000, deadline - Date.now()));
      const response = await page.goto(login.loginUrl, { waitUntil: "domcontentloaded", timeout });
      assertSameHost(page.url(), loaded.host); await stopIfVisible(page, login.captchaStopSelectors, timeout);
      mutationWindow.formReady();
      await target(page, login.emailTarget).fill(loaded.account.emailAccount.email, { timeout });
      const password = await this.secretReader(loaded.account.secretRef, { siteId: loaded.plan.siteId, emailAccountId: loaded.account.emailAccountId });
      await target(page, login.passwordTarget).fill(password, { timeout });
      const armError = mutationWindow.armSubmit(); if (armError) throw new AuthenticatedDiscoveryRuntimeError("blocked_security", armError);
      await target(page, login.submitTarget).click({ timeout });
      await assertLogin(page, login.successAssertions, login.failureSelectors, timeout); const assertionError = mutationWindow.assertionPassed(); if (assertionError) throw new AuthenticatedDiscoveryRuntimeError("login_failed", assertionError); note("login_assertion_passed");
      artifacts.loginMutation = { envelopeHash: reviewedEnvelope.envelopeHash, state: mutationWindow.state, loginPostCount: mutationWindow.loginPostCount, loginGetCount: mutationWindow.loginGetCount, unexpectedMutationCount: mutationWindow.unexpectedMutationCount, blockedMutationCount: mutationWindow.blockedMutationCount, loginSubmitClickCount: mutationWindow.loginSubmitClickCount, redirectCount: mutationWindow.redirectCount, loginAssertionReachedAt: mutationWindow.loginAssertionReachedAt };
      await persistPage(this.prisma, runId, 0, loaded.entryUrl, page.url(), response?.status() ?? null, await extractControls(page), loaded.host); pagesVisited += 1; evidenceCount += await persistEvidence(this.prisma, runId, page.url(), await extractControls(page));
      artifacts.postLoginScreenshot = await saveScreenshot(page, artifactsDir, `${runId}-post-login.png`);
      const links = filterAuthenticatedObservedLinks(page.url(), await observedLinks(page), loaded.host).slice(0, MAX_INSPECTION_PAGES - 1);
      for (const [index, link] of links.entries()) {
        if (Date.now() >= deadline) throw new AuthenticatedDiscoveryRuntimeError("time_budget_exceeded", "authenticated_discovery_time_budget_exceeded");
        const result = await page.goto(link.url, { waitUntil: "domcontentloaded", timeout: Math.min(8_000, deadline - Date.now()) }); assertSameHost(page.url(), loaded.host);
        const controls = await extractControls(page); const pageId = await persistPage(this.prisma, runId, index + 1, link.url, page.url(), result?.status() ?? null, controls, loaded.host); pagesVisited += 1; evidenceCount += await persistEvidence(this.prisma, runId, page.url(), controls, pageId);
        if (controls.some((item) => item.kind === "PLACEMENT_SURFACE")) artifacts.placementSurfaceScreenshot = await saveScreenshot(page, artifactsDir, `${runId}-placement-surface.png`);
      }
      if (mutationRequests) throw new AuthenticatedDiscoveryRuntimeError("blocked_security", "authenticated_discovery_mutation_blocked");
      finalStatus = evidenceCount ? "COMPLETED_USEFUL" : "COMPLETED_INSUFFICIENT";
    } catch (error) {
      const failure = error instanceof AuthenticatedDiscoveryRuntimeError ? error : new AuthenticatedDiscoveryRuntimeError("runtime_error", safeError(error));
      if (failure.code === "login_failed") note("login_failed");
      finalStatus = failure.code === "blocked_security" ? "BLOCKED_SECURITY" : failure.code === "time_budget_exceeded" ? "TIME_BUDGET_EXCEEDED" : failure.code === "login_failed" ? "HUMAN_REQUIRED" : "FAILED_RUNTIME";
      failureCategory = failure.code; failureDetail = safeError(failure);
    } finally {
      if (context && page) artifacts.failureScreenshot ??= await saveScreenshot(page, artifactsDir, `${runId}-final.png`);
      if (context) artifacts.trace = await saveTrace(context, artifactsDir, `${runId}.zip`);
      await context?.close().catch(() => undefined); await browser?.close().catch(() => undefined);
    }
    return this.finish(runId, finalStatus, { started, elapsed, pagesVisited, evidenceCount, mutationRequests, timeline, artifacts, failure: failureCategory, failureDetail });
  }

  private async finish(runId: string, status: "COMPLETED_USEFUL" | "COMPLETED_INSUFFICIENT" | "BLOCKED_SECURITY" | "TIME_BUDGET_EXCEEDED" | "HUMAN_REQUIRED" | "FAILED_RUNTIME", input: { started: number; elapsed: () => number; pagesVisited: number; evidenceCount: number; mutationRequests: number; timeline: DiscoveryTimeline[]; artifacts: Record<string, unknown>; failure?: string; failureDetail?: string }) {
    const wallTimeMs = input.elapsed(); const billableMs = Math.min(wallTimeMs, 60_000); const costUsd = Math.min(0.01, Number((billableMs / 1_000 * 0.0001).toFixed(6)));
    const resultHash = createHash("sha256").update(JSON.stringify({ runId, status, wallTimeMs, pages: input.pagesVisited, evidence: input.evidenceCount, blocked: input.mutationRequests })).digest("hex");
    return this.prisma.platformDiscoveryRun.update({ where: { id: runId }, data: { status, completedAt: new Date(), wallTimeMs, billableMs, costUsd, pagesVisited: input.pagesVisited, evidenceCount: input.evidenceCount, blockedMutationRequests: input.mutationRequests, artifactMetadata: { schemaVersion: EVIDENCE_SCHEMA, timeline: input.timeline, artifacts: input.artifacts, failureDetail: input.failureDetail } as never, failureCategory: input.failure ?? null, resultHash } });
  }
}

function requestVerdict(route: Route, host: string, loginPhase: boolean) {
  const request = route.request(); const url = request.url(); const method = request.method().toUpperCase();
  try { if (new URL(url).hostname.toLowerCase() !== host) return "external_navigation_blocked"; } catch { return "invalid_navigation_url"; }
  if (loginPhase && method === "POST") return null; // only credential submission before the mandatory login assertion
  return guardAuthenticatedReadonlyRequest(method, url, host);
}
function assertSameHost(url: string, host: string) { if (guardAuthenticatedReadonlyRequest("GET", url, host)) throw new AuthenticatedDiscoveryRuntimeError("blocked_security", "authenticated_discovery_external_navigation_blocked"); }
function target(page: Page, item: SemanticTarget) { if (item.testId) return page.getByTestId(item.testId); if (item.label) return page.getByLabel(item.label); if (item.role) return page.getByRole(item.role as never, item.name ? { name: item.name } : undefined); if (item.placeholder) return page.getByPlaceholder(item.placeholder); if (item.cssFallback) return page.locator(item.cssFallback); if (item.text) return page.getByText(item.text, { exact: true }); throw new AuthenticatedDiscoveryRuntimeError("runtime_error", "authenticated_discovery_invalid_semantic_target"); }
async function assertLogin(page: Page, assertions: Assertion[], failureSelectors: SemanticTarget[], timeout: number) {
  try {
    for (const assertion of assertions) {
      if (assertion.kind === "element_visible" || assertion.kind === "visible") await target(page, assertion.target ?? { text: String(assertion.value) }).waitFor({ state: "visible", timeout });
      else if (assertion.kind === "element_absent") await target(page, assertion.target ?? { text: String(assertion.value) }).waitFor({ state: "hidden", timeout });
      else if (assertion.kind === "url" || assertion.kind === "url_matches") { if (!(new RegExp(String(assertion.value))).test(page.url())) throw new LoginAssertionMismatchError("login_assertion_failed"); }
      else if (assertion.kind === "visible_text" || assertion.kind === "text") await page.getByText(String(assertion.value), { exact: false }).waitFor({ state: "visible", timeout });
    }
  } catch (error) {
    if (error instanceof AuthenticatedDiscoveryRuntimeError) throw error;
    if (!(error instanceof LoginAssertionMismatchError) && (!(error instanceof Error) || error.name !== "TimeoutError")) throw error;
    if (await anyVisible(page, failureSelectors)) throw new AuthenticatedDiscoveryRuntimeError("login_failed", "authenticated_discovery_explicit_login_failure");
    throw new AuthenticatedDiscoveryRuntimeError("login_failed", "authenticated_discovery_login_assertion_failed");
  }
  if (await anyVisible(page, failureSelectors)) throw new AuthenticatedDiscoveryRuntimeError("login_failed", "authenticated_discovery_explicit_login_failure");
}
async function anyVisible(page: Page, selectors: SemanticTarget[]) { for (const item of selectors) if (await target(page, item).isVisible({ timeout: 250 }).catch(() => false)) return true; return false; }
async function stopIfVisible(page: Page, selectors: SemanticTarget[], timeout: number) { for (const item of selectors) if (await target(page, item).isVisible({ timeout: Math.min(timeout, 500) }).catch(() => false)) throw new AuthenticatedDiscoveryRuntimeError("blocked_security", "authenticated_discovery_captcha_or_human_gate"); }
async function observedLinks(page: Page) { return page.locator("a[href]").evaluateAll((nodes) => nodes.map((node) => ({ href: (node as HTMLAnchorElement).href, label: (node.textContent ?? "").trim() }))); }
async function extractControls(page: Page): Promise<ObservedControl[]> {
  // The callback is deliberately self-contained: Playwright serializes it into
  // the inspected page, so it must not close over runtime helpers or data.
  const raw = await page.locator("input, textarea, select, button, [role=button], a[href]").evaluateAll((nodes) => nodes.slice(0, 80).map((node) => {
    const el = node as HTMLElement;
    return { tag: el.tagName.toLowerCase(), label: (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "").trim(), type: el.getAttribute("type") || el.tagName.toLowerCase() };
  }));
  return raw.map((item) => {
    const label = sanitizeDiscoveryLabel(item.label); const blocked = Boolean(guardAuthenticatedReadonlyControl(label) || /password/i.test(item.type)); const lower = label.toLowerCase();
    const kind: DiscoveryEvidenceKind = /captcha|recaptcha|turnstile/.test(lower) ? "CAPTCHA_MARKER" : blocked ? "HUMAN_GATE" : /profile|bio|website|link|note/.test(lower) ? "PLACEMENT_SURFACE" : item.tag === "a" ? "PROFILE_SURFACE" : /input|textarea|select/.test(item.tag) ? "FIELD_TARGET" : "ACTION_TARGET";
    return { kind, roleOrType: item.type, label, control: item.tag, mutationRequired: blocked };
  });
}
async function persistPage(prisma: PrismaService, runId: string, sequence: number, sourceUrl: string, finalUrl: string, httpStatus: number | null, controls: ObservedControl[], host: string) { const evidence = { schemaVersion: EVIDENCE_SCHEMA, host, controls: controls.map((item) => ({ ...item, label: sanitizeDiscoveryLabel(item.label) })) }; const evidenceHash = createHash("sha256").update(JSON.stringify({ sourceUrl, finalUrl, evidence })).digest("hex"); const page = await prisma.platformDiscoveryPageObservation.create({ data: { runId, sequence, sourceUrl, finalUrl, httpStatus, evidence, evidenceHash } }); return page.id; }
async function persistEvidence(prisma: PrismaService, runId: string, pageUrl: string, controls: ObservedControl[], pageObservationId?: string) { let count = 0; for (const item of controls) { const evidenceHash = discoveredEvidenceHash(pageUrl, item); await prisma.platformDiscoveryEvidence.create({ data: { runId, pageObservationId, kind: item.kind, pageUrl, evidenceHash, roleOrType: item.roleOrType ?? null, sanitizedLabel: sanitizeDiscoveryLabel(item.label) || null, observedControl: item.control ?? null, mutationRequired: item.mutationRequired, schemaVersion: EVIDENCE_SCHEMA } }).catch(() => undefined); count += 1; } return count; }
async function writable(path: string) { try { await access(path, fsConstants.R_OK | fsConstants.W_OK); return true; } catch { return false; } }
async function saveScreenshot(page: Page, directory: string, name: string) { try { await mkdir(directory, { recursive: true }); const path = join(directory, name); await page.screenshot({ path }); return await artifact(path); } catch (error) { return { disposition: "failed", detail: safeError(error) }; } }
async function saveTrace(context: BrowserContext, directory: string, name: string) { try { await mkdir(directory, { recursive: true }); const path = join(directory, name); await context.tracing.stop({ path }); return await artifact(path); } catch (error) { return { disposition: "failed", detail: safeError(error) }; } }
async function artifact(path: string) { const [data, info] = await Promise.all([readFile(path), stat(path)]); return { disposition: "saved", sizeBytes: info.size, sha256: createHash("sha256").update(data).digest("hex") }; }
function safeError(error: unknown) { return String(error instanceof Error ? error.message : error).replace(/(?:password|token|cookie|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]").slice(0, 240); }
