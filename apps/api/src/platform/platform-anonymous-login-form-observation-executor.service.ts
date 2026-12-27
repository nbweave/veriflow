import { BadRequestException, Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { chromium, type Browser, type BrowserContext, type Page, type Route } from "playwright";
import { createHash, randomUUID } from "node:crypto";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { stableSerialize } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { PORTAL_FIXTURE_A_LOGIN_URL, normalizeLoginFormAction, submitControlSignature, type AnonymousLoginFormEvidenceInput } from "./platform-anonymous-login-form-observation.service";
import { classifyLoginFormRequest, loginFormEvidenceUseful, summarizeAnonymousCookies } from "./platform-login-form-network-policy";

const MAX_WALL_MS = 30_000;
const MAX_COST_USD = 0.003;
const HYDRATION_MS = 350;
const ARTIFACT_RESERVE_MS = 2_000;
const SCHEMA_VERSION = "anonymous-login-form-v2";

type Counters = { contextsCreated: number; initialCookieCount: number; finalCookieCount: number; sameHostCookiesCreated: number; externalCookieAttempts: number; storageStatePersisted: false; allowedGetHeadRequests: number; externalRequests: number; blockedExternalAttempts: number; blockedExternalSubresources: number; blockedExternalDocuments: number; blockedActiveSubresources: number; blockedMutationAttempts: number; fillCalls: number; typeCalls: number; clickCalls: number; submitCalls: number; loginAttempts: number; accountReads: number; secretStoreReads: number; mailboxCalls: number; proxyCalls: number; captchaCalls: number; aiCalls: number; queueJobs: number };
type Extracted = { kind: string; host?: string; path?: string; details: Record<string, unknown>; hash: string };

@Injectable()
export class PlatformAnonymousLoginFormObservationExecutor {
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  async createApproval(planId: string, expiresInMinutes = 20) {
    const plan = await this.loadPlan(planId);
    if (expiresInMinutes < 1 || expiresInMinutes > 30) throw new BadRequestException("anonymous_login_form_approval_expiry_invalid");
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim();
    if (!releaseSha) throw new BadRequestException("anonymous_login_form_release_missing");
    const expiresAt = new Date(Date.now() + expiresInMinutes * 60_000);
    const payload = { version: 1, planId: plan.id, planHash: plan.planHash, releaseSha, domain: plan.site.domain, approvedUrls: plan.approvedUrls, mode: plan.mode, maxWallTimeSeconds: plan.maxWallTimeSeconds, maxCostUsd: Number(plan.maxCostUsd), retries: plan.maxRetries, maxContexts: plan.maxContexts, expiresAt: expiresAt.toISOString(), oneShot: true };
    const approvalHash = hash(payload);
    const existing = await this.prisma.anonymousLoginFormObservationApproval.findUnique({ where: { approvalHash } });
    if (existing) return existing;
    return this.prisma.anonymousLoginFormObservationApproval.create({ data: { planId: plan.id, planHash: plan.planHash, releaseSha, approvedDomain: plan.site.domain, approvedUrls: plan.approvedUrls as never, approvedMode: plan.mode, maxWallTimeSeconds: plan.maxWallTimeSeconds, maxCostUsd: Number(plan.maxCostUsd), retries: plan.maxRetries, maxContexts: plan.maxContexts, oneShot: true, approvalHash, expiresAt } });
  }

  async preflight(planId: string) {
    const plan = await this.loadPlan(planId);
    const approval = await this.prisma.anonymousLoginFormObservationApproval.findFirst({ where: { planId, status: "APPROVED_NOT_STARTED" }, orderBy: { createdAt: "desc" }, include: { runs: { select: { id: true } } } });
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "";
    const artifactsDir = this.config.get<string>("PLATFORM_ARTIFACTS_DIR");
    const checks = {
      planHash: planHashValid(plan),
      exactUrl: validPlanUrl(plan),
      limits: plan.maxWallTimeSeconds === 30 && Number(plan.maxCostUsd) === MAX_COST_USD && plan.maxRetries === 0 && plan.maxContexts === 1,
      approvalExists: Boolean(approval), approvalUnexpired: Boolean(approval && approval.expiresAt > new Date()), approvalUnused: Boolean(approval && approval.runs.length === 0),
      approvalBinding: Boolean(approval && approval.planHash === plan.planHash && approval.releaseSha === releaseSha && approval.approvedDomain === plan.site.domain && JSON.stringify(approval.approvedUrls) === JSON.stringify(plan.approvedUrls) && approval.approvedMode === plan.mode && approval.maxWallTimeSeconds === 30 && Number(approval.maxCostUsd) === MAX_COST_USD && approval.retries === 0 && approval.maxContexts === 1 && approval.oneShot),
      artifactsWritable: await writable(artifactsDir), executionFlagDisabled: !this.flags.enabled("ANONYMOUS_LOGIN_FORM_OBSERVATION"), noPriorRun: (await this.prisma.anonymousLoginFormObservationRun.count({ where: { planId } })) === 0
    };
    const runtimeReady = Object.entries(checks).filter(([key]) => key !== "executionFlagDisabled").every(([, ok]) => ok);
    return { planId, planHash: plan.planHash, approval: approval ? { id: approval.id, approvalHash: approval.approvalHash, expiresAt: approval.expiresAt, status: approval.status } : null, checks, status: runtimeReady ? (checks.executionFlagDisabled ? "READY_BUT_EXECUTION_FLAG_DISABLED" : "READY") : "PREFLIGHT_BLOCKED", sideEffects: zeroCounters() };
  }

  async start(planId: string) {
    if (!this.flags.enabled("ANONYMOUS_LOGIN_FORM_OBSERVATION")) throw new ExecutorError("approval_invalid", "anonymous_login_form_execution_flag_disabled");
    const preflight = await this.preflight(planId);
    if (preflight.status !== "READY") throw new ExecutorError("approval_invalid", `anonymous_login_form_preflight_${preflight.status.toLowerCase()}`);
    const loaded = await this.loadPlan(planId);
    const approval = await this.prisma.anonymousLoginFormObservationApproval.findFirstOrThrow({ where: { planId, status: "APPROVED_NOT_STARTED", expiresAt: { gt: new Date() }, runs: { none: {} } } });
    const run = await this.prisma.anonymousLoginFormObservationRun.create({ data: { planId, approvalId: approval.id, contextId: randomUUID(), resultHash: hash({ planId, approvalId: approval.id, started: Date.now() }) } });
    return this.execute(run.id, loaded, approval);
  }

  private async execute(runId: string, plan: Awaited<ReturnType<PlatformAnonymousLoginFormObservationExecutor["loadPlan"]>>, approval: { id: string }) {
    const started = Date.now(); const deadline = started + MAX_WALL_MS; const workDeadline = deadline - ARTIFACT_RESERVE_MS;
    const counters = zeroCounters(); const timeline: Array<Record<string, unknown>> = []; const note = (event: string, details: Record<string, unknown> = {}) => timeline.push({ at: new Date().toISOString(), event, ...details });
    const sourceUrl = planUrl(plan); let browser: Browser | undefined; let context: BrowserContext | undefined; let page: Page | undefined; let responseStatus: number | null = null; let finalUrl: string | null = null; let extracted: Extracted[] = []; let failureCategory: string | null = null; let status: "COMPLETED_USEFUL" | "COMPLETED_INSUFFICIENT" | "COMPLETED_DEGRADED_STATIC" | "BLOCKED_EXTERNAL_NAVIGATION" | "BLOCKED_MUTATION" | "CLIENT_RENDERED_FORM_REQUIRES_EXTERNAL_SCRIPT" | "CAPTCHA_OR_BOT_WALL" | "TIME_BUDGET_EXCEEDED" | "FAILED_RUNTIME" = "FAILED_RUNTIME"; let screenshot: Record<string, unknown> = {}; let trace: Record<string, unknown> = {}; let violation: "BLOCKED_EXTERNAL_NAVIGATION" | "BLOCKED_MUTATION" | null = null;
    const artifactsDir = this.config.get<string>("PLATFORM_ARTIFACTS_DIR")!;
    try {
      browser = await chromium.launch(); context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [] }); counters.contextsCreated = 1;
      counters.initialCookieCount = (await context.cookies()).length; if (counters.initialCookieCount !== 0) throw new ExecutorError("blocked_security", "anonymous_login_form_initial_cookies_not_empty");
      await context.tracing.start({ screenshots: true, snapshots: true });
      page = await context.newPage(); note("context_created", { contextId: "redacted", initialCookies: counters.initialCookieCount });
      await context.route("**/*", async (route) => { const decision = await guard(route, page!, plan.site.domain, counters); if (!decision.allow) { if (decision.blocksRun) violation ??= decision.class === "mutation" ? "BLOCKED_MUTATION" : "BLOCKED_EXTERNAL_NAVIGATION"; await route.abort("blockedbyclient"); } });
      const response = await page.goto(sourceUrl, { waitUntil: "domcontentloaded", timeout: Math.min(7_000, workDeadline - Date.now()) }); responseStatus = response?.status() ?? null;
      if (violation) throw new ExecutorError("blocked_security", violation); if (Date.now() >= workDeadline) throw new ExecutorError("time_budget_exceeded", "anonymous_login_form_deadline_before_extraction");
      await page.waitForTimeout(Math.min(HYDRATION_MS, Math.max(1, workDeadline - Date.now()))); finalUrl = page.url(); if (new URL(finalUrl).hostname.toLowerCase() !== plan.site.domain) throw new ExecutorError("blocked_security", "anonymous_login_form_cross_host_final_url");
      note("PAGE_METADATA", { httpStatus: responseStatus, finalHost: plan.site.domain, title: safe(await page.title()) });
      note("FORM_SUMMARY", { forms: await page.locator("form").count() });
      screenshot = await saveScreenshot(page, artifactsDir, runId, deadline);
      extracted = await extractAnonymousLoginFormEvidence(page, sourceUrl, plan.site.domain); note("static_form_extracted", { evidence: extracted.length });
      const human = extracted.some((item) => ["CAPTCHA_MARKER", "MFA_MARKER", "HUMAN_GATE"].includes(item.kind));
      const useful = loginFormEvidenceUseful(extracted.map((item) => item.kind));
      status = human ? "CAPTCHA_OR_BOT_WALL" : counters.blockedActiveSubresources && !extracted.some((item) => item.kind === "LOGIN_FORM") ? "CLIENT_RENDERED_FORM_REQUIRES_EXTERNAL_SCRIPT" : useful ? (counters.blockedActiveSubresources ? "COMPLETED_DEGRADED_STATIC" : "COMPLETED_USEFUL") : "COMPLETED_INSUFFICIENT";
    } catch (error) {
      const typed = error instanceof ExecutorError ? error : new ExecutorError("runtime_error", safeError(error)); failureCategory = typed.message; status = typed.message === "BLOCKED_EXTERNAL_NAVIGATION" ? "BLOCKED_EXTERNAL_NAVIGATION" : typed.message === "BLOCKED_MUTATION" ? "BLOCKED_MUTATION" : typed.code === "time_budget_exceeded" ? "TIME_BUDGET_EXCEEDED" : "FAILED_RUNTIME"; note("failed", { category: typed.code, reason: typed.message });
    } finally {
      if (page && screenshot.disposition !== "saved") screenshot = await saveScreenshot(page, artifactsDir, runId, deadline);
      if (context) { const cookies = await context.cookies().catch(() => []); const cookieSummary = summarizeAnonymousCookies(cookies.map((cookie) => cookie.domain), plan.site.domain); counters.finalCookieCount = cookieSummary.finalCookieCount; counters.sameHostCookiesCreated = cookieSummary.sameHostCookiesCreated; counters.externalCookieAttempts = cookieSummary.externalCookieAttempts; const tracePath = join(artifactsDir, `${runId}.zip`); try { await context.tracing.stop({ path: tracePath }); trace = await artifact(tracePath); } catch (error) { trace = { disposition: "failed", reason: safeError(error) }; } }
      await context?.close().catch(() => undefined); await browser?.close().catch(() => undefined);
    }
    if (screenshot.disposition !== "saved" || trace.disposition !== "saved") { failureCategory ??= "artifact_incomplete"; note("artifact_incomplete", { screenshot: screenshot.disposition ?? "missing", trace: trace.disposition ?? "missing" }); }
    if (counters.externalCookieAttempts || counters.blockedMutationAttempts || counters.fillCalls || counters.typeCalls || counters.clickCalls || counters.submitCalls || counters.loginAttempts || counters.accountReads || counters.secretStoreReads || counters.mailboxCalls || counters.proxyCalls || counters.captchaCalls || counters.aiCalls || counters.queueJobs) { status = counters.blockedMutationAttempts ? "BLOCKED_MUTATION" : "FAILED_RUNTIME"; failureCategory ??= "security_invariant_violation"; }
    const evidence = extracted.map((item) => ({ planId: plan.id, runId, kind: item.kind as never, sourceUrl, normalizedHost: item.host ?? null, normalizedPath: item.path ?? null, sanitizedDetails: item.details as never, evidenceHash: item.hash, schemaVersion: SCHEMA_VERSION, provenance: { source: "anonymous_login_form_executor", runId, staticExtraction: true, policy: "login-form-network-policy-v2" }, truncated: false }));
    if (evidence.length) await this.prisma.anonymousLoginFormEvidence.createMany({ data: evidence, skipDuplicates: true });
    const duration = Math.max(0, Date.now() - started); const billableMs = Math.min(duration, MAX_WALL_MS); const costUsd = Math.min(MAX_COST_USD, Number((billableMs / 1000 * 0.0001).toFixed(6)));
    const resultHash = hash({ runId, status, finalUrl, responseStatus, extracted: extracted.map((item) => item.hash), counters, duration, costUsd });
    const result = await this.prisma.anonymousLoginFormObservationRun.update({ where: { id: runId }, data: { status, finalUrl, httpStatus: responseStatus, completedAt: new Date(), wallTimeMs: duration, billableMs, costUsd, formsCount: extracted.filter((item) => item.kind === "LOGIN_FORM").length, evidenceCount: evidence.length, blockedMutations: counters.blockedMutationAttempts, counters: counters as never, timeline: timeline as never, screenshotMetadata: screenshot as never, traceMetadata: trace as never, failureCategory, resultHash } });
    const envelope = await this.finalizeObservation(plan.sourceAdapterVersionId);
    return { run: result, envelope, counters, evidence: extracted.map(({ hash: evidenceHash, kind, host, path }) => ({ kind, evidenceHash, host: host ?? null, path: path ?? null })), sideEffects: { ...counters, externalHttp: 0, browserContexts: counters.contextsCreated } };
  }

  async finalizeObservation(adapterVersionId: string) {
    return this.prisma.loginMutationEnvelope.findFirst({ where: { adapterVersionId }, orderBy: { envelopeVersion: "desc" } });
  }

  private async loadPlan(planId: string) {
    const plan = await this.prisma.anonymousLoginFormObservationPlan.findUnique({ where: { id: planId }, include: { site: { select: { domain: true } } } });
    if (!plan || plan.status !== "OBSERVATION_PREPARED_NOT_APPROVED" || plan.mode !== "anonymous_login_form_readonly" || !validPlanUrl(plan)) throw new BadRequestException("anonymous_login_form_plan_invalid");
    return plan;
  }
}

async function guard(route: Route, page: Page, host: string, counters: Counters) { const request = route.request(); const decision = classifyLoginFormRequest({ method: request.method(), url: request.url(), allowedHost: host, resourceType: request.resourceType(), isNavigation: request.isNavigationRequest(), isMainFrame: request.frame() === page.mainFrame() }); if (decision.allow) { counters.allowedGetHeadRequests += 1; await route.continue(); return decision; } counters.blockedExternalAttempts += 1; if (decision.class === "mutation") counters.blockedMutationAttempts += 1; else if (decision.class === "child_frame_document") counters.blockedExternalDocuments += 1; else if (decision.class === "active_subresource") counters.blockedActiveSubresources += 1; else if (decision.class === "passive_subresource") counters.blockedExternalSubresources += 1; return decision; }
export async function extractAnonymousLoginFormEvidence(page: Page, sourceUrl: string, host: string): Promise<Extracted[]> {
  const result: Extracted[] = []; const usernameCandidates: Array<Record<string, unknown>> = []; let loginFormCount = 0;
  const forms = page.locator("form"); const count = Math.min(await forms.count(), 4);
  for (let i = 0; i < count; i += 1) {
    const form = forms.nth(i); const method = (await form.getAttribute("method") ?? "GET").toUpperCase(); const rawAction = await form.getAttribute("action"); const action = normalizeLoginFormAction(rawAction, sourceUrl, host);
    add(result, "LOGIN_FORM", { formIndex: i, method }, sourceUrl); add(result, "LOGIN_FORM_METHOD", { formIndex: i, method }, sourceUrl); add(result, "LOGIN_FORM_ACTION", { formIndex: i, actionStatus: action.status, queryPolicy: "queryPolicy" in action ? action.queryPolicy : "none" }, sourceUrl, "host" in action ? action.host : undefined, "path" in action ? action.path : undefined);
    const inputs = form.locator("input"); const inputCount = Math.min(await inputs.count(), 12); const formUsernameCandidates: Array<Record<string, unknown>> = []; let passwordPresent = false;
    for (let j = 0; j < inputCount; j += 1) {
      const input = inputs.nth(j); const type = (await input.getAttribute("type") ?? "text").toLowerCase(); const autocomplete = safe(await input.getAttribute("autocomplete")); const label = safe((await input.getAttribute("aria-label")) ?? (await input.getAttribute("placeholder")));
      if (type === "hidden") continue;
      const field = { formIndex: i, type, autocomplete, label };
      if (type === "password") { passwordPresent = true; add(result, "LOGIN_FIELD_PASSWORD", field, sourceUrl); continue; }
      if (!["text", "email"].includes(type)) continue;
      const identity = await input.evaluate((element: HTMLInputElement) => ({
        name: element.getAttribute("name") ?? "", id: element.getAttribute("id") ?? "", autocomplete: element.getAttribute("autocomplete") ?? "",
        ariaLabel: element.getAttribute("aria-label") ?? "", placeholder: element.getAttribute("placeholder") ?? "", readOnly: element.readOnly,
        associatedLabel: Array.from(element.labels ?? []).map((linked) => linked.textContent ?? "").join(" ")
      }));
      if (await input.isDisabled() || identity.readOnly) continue;
      const signals = normalizeUsernameSignals([identity.name, identity.id, identity.autocomplete, identity.ariaLabel, identity.placeholder, identity.associatedLabel, type]);
      if (USERNAME_FIELD_MARKER.test(signals)) formUsernameCandidates.push({ formIndex: i, type, name: safe(identity.name), id: safe(identity.id), autocomplete: safe(identity.autocomplete), ariaLabel: safe(identity.ariaLabel), placeholder: safe(identity.placeholder), label: safe(identity.associatedLabel) });
    }
    if (passwordPresent) { loginFormCount += 1; usernameCandidates.push(...formUsernameCandidates); }
    const submits: AnonymousLoginFormEvidenceInput["submit"][] = [];
    for (const [selector, role] of [["button[type=submit], button:not([type])", "button"], ["input[type=submit]", "input"]] as const) { const controls = form.locator(selector); const controlCount = Math.min(await controls.count(), 4); for (let j = 0; j < controlCount; j += 1) { const control = controls.nth(j); const type = (await control.getAttribute("type") ?? "submit").toLowerCase(); if (type !== "submit") continue; submits.push({ role, type, label: safe((await control.getAttribute("aria-label")) ?? (await control.getAttribute("value")) ?? (await control.textContent())), formIndex: i }); } }
    if (submits.length === 1 && submits[0] && !Array.isArray(submits[0])) { const submit = submits[0] as NonNullable<AnonymousLoginFormEvidenceInput["submit"]>; add(result, "LOGIN_SUBMIT_TARGET", { ...submit, signature: submitControlSignature(submit) }, sourceUrl); } else if (submits.length > 1) add(result, "HUMAN_GATE", { formIndex: i, reason: "multiple_submit_controls" }, sourceUrl);
  }
  if (usernameCandidates.length === 1) add(result, "LOGIN_FIELD_USERNAME", usernameCandidates[0]!, sourceUrl);
  else if (loginFormCount > 0) add(result, "HUMAN_GATE", { reason: usernameCandidates.length ? "ambiguous_username_fields" : "username_field_missing", candidateCount: usernameCandidates.length, formIndexes: [...new Set(usernameCandidates.map((candidate) => candidate.formIndex))] }, sourceUrl);
  if (await page.locator("iframe[src*='captcha' i], [class*='captcha' i], [id*='captcha' i], [data-sitekey]").count()) add(result, "CAPTCHA_MARKER", { marker: "captcha_structural_marker" }, sourceUrl);
  if (await page.locator("input[autocomplete='one-time-code'], [class*='mfa' i], [id*='mfa' i]").count()) add(result, "MFA_MARKER", { marker: "mfa_structural_marker" }, sourceUrl);
  add(result, "LOGIN_REDIRECT_CANDIDATE", { policy: "same_host_only" }, sourceUrl, host, "/"); return result; }
const USERNAME_FIELD_MARKER = /(?:^|[^a-z0-9])(?:username|user|email|e-mail|login|mail address|account name)(?=$|[^a-z0-9])/u;
function normalizeUsernameSignals(values: string[]) { return values.join(" ").normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim(); }
function add(items: Extracted[], kind: string, details: Record<string, unknown>, sourceUrl: string, host?: string, path?: string) { const sanitized = JSON.parse(JSON.stringify(details)) as Record<string, unknown>; items.push({ kind, host, path, details: sanitized, hash: hash({ version: SCHEMA_VERSION, kind, sourceUrl, host: host ?? null, path: path ?? null, details: sanitized }) }); }
function safe(value: string | null) { return (value ?? "").replace(/(?:token|cookie|csrf|password|email|secret)[^\s]*/gi, "[REDACTED]").replace(/\s+/g, " ").trim().slice(0, 120); }
function jsonUrls(value: unknown) { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
async function writable(path: string | undefined) { try { if (!path) return false; await access(path, fsConstants.R_OK | fsConstants.W_OK); return true; } catch { return false; } }
async function artifact(path: string) { try { const [data, info] = await Promise.all([readFile(path), stat(path)]); return { disposition: "saved", path, sizeBytes: info.size, sha256: createHash("sha256").update(data).digest("hex") }; } catch (error) { return { disposition: "failed", reason: safeError(error) }; } }
function hash(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function safeError(error: unknown) { return String(error instanceof Error ? error.message : error).replace(/(?:password|token|cookie|authorization|database_url|secret)\s*[:=]\s*[^\s,;]+/gi, "[REDACTED]").slice(0, 200); }
function planUrl(plan: { approvedUrls: unknown }) { return jsonUrls(plan.approvedUrls)[0]!; }
function validPlanUrl(plan: { approvedUrls: unknown; site: { domain: string } }) { const url = planUrl(plan); try { return Boolean(url) && new URL(url).hostname.toLowerCase() === plan.site.domain && ["http:", "https:"].includes(new URL(url).protocol); } catch { return false; } }
function planHashValid(plan: { id: string; siteId: string; sourceAdapterVersionId: string; planVersion: number; mode: string; approvedUrls: unknown; maxWallTimeSeconds: number; maxCostUsd: unknown; maxRetries: number; maxContexts: number; guardrails: unknown; forensicClassification: string; planHash: string }) {
  return plan.planHash === hash({ version: plan.planVersion, siteId: plan.siteId, sourceAdapterVersionId: plan.sourceAdapterVersionId, mode: plan.mode, approvedUrls: jsonUrls(plan.approvedUrls), maxWallTimeSeconds: plan.maxWallTimeSeconds, maxCostUsd: Number(plan.maxCostUsd), maxRetries: plan.maxRetries, maxContexts: plan.maxContexts, guardrails: plan.guardrails, forensicClassification: plan.forensicClassification });
}
async function saveScreenshot(page: Page, artifactsDir: string, runId: string, deadline: number) { try { const buffer = await page.screenshot({ type: "png", timeout: Math.min(2_000, Math.max(1, deadline - Date.now())) }); const path = join(artifactsDir, `${runId}.png`); await writeFile(path, buffer, { mode: 0o600 }); return artifact(path); } catch (error) { return { disposition: "failed", reason: safeError(error) }; } }
function zeroCounters(): Counters { return { contextsCreated: 0, initialCookieCount: 0, finalCookieCount: 0, sameHostCookiesCreated: 0, externalCookieAttempts: 0, storageStatePersisted: false, allowedGetHeadRequests: 0, externalRequests: 0, blockedExternalAttempts: 0, blockedExternalSubresources: 0, blockedExternalDocuments: 0, blockedActiveSubresources: 0, blockedMutationAttempts: 0, fillCalls: 0, typeCalls: 0, clickCalls: 0, submitCalls: 0, loginAttempts: 0, accountReads: 0, secretStoreReads: 0, mailboxCalls: 0, proxyCalls: 0, captchaCalls: 0, aiCalls: 0, queueJobs: 0 }; }
class ExecutorError extends Error { constructor(readonly code: "approval_invalid" | "blocked_security" | "human_required" | "time_budget_exceeded" | "runtime_error", message: string) { super(message); } }
