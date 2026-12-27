import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { WorkerJobPayload } from "../api-client";
import { redactWorkerSecrets, redactWorkerSecretValue } from "../secret-redaction";
import { BrowserPool, type BrowserContextLease } from "../browser-pool";
import type { WorkerConfig } from "../config";
import type { CaptchaAttemptTelemetry } from "../captcha-client";
import { ScenarioError, type ScenarioSuccess } from "./types";
import { resolveDescription, resolvePlacementTitle, resolveProfileName, resolveProfileSlug } from "./content-generator";
import {
  isSearchResultUrl,
  isSiteScopedNavigationUrl,
  resolvePublicPlacementUrlFromPage,
  resolveScenarioTemplate,
  runPlaywrightStep,
  PlaywrightStepError,
  type PlaywrightScenarioStep,
  type PlaywrightStepState
} from "./playwright-steps";
import { classifyScenarioFailure, type ScenarioRetryPolicy } from "./retry-policy";
import { installExtendedCaptchaInitInstrumentation } from "./captcha-instrumentation";

interface ScenarioSchema {
  kind: "playwright_steps";
  steps: PlaywrightScenarioStep[];
  probeOnly?: boolean;
  mappingOnly?: boolean;
  requiresCleanPublicVerification?: boolean;
  registrationAdapter?: string;
  retryPolicy?: ScenarioRetryPolicy;
  success?: {
    profileUrl?: string;
    placedUrl?: string;
  };
}

export function canRunSchemaScenario(job: WorkerJobPayload): boolean {
  const schema = job.site.scenarios?.[0]?.schema;
  return isScenarioSchema(schema);
}

export async function runSchemaScenario(
  config: WorkerConfig,
  job: WorkerJobPayload,
  sharedBrowserPool?: BrowserPool,
  abortSignal?: AbortSignal
): Promise<ScenarioSuccess> {
  const schema = job.site.scenarios?.[0]?.schema;
  const scenarioRef = job.site.scenarios?.[0];
  if (!isScenarioSchema(schema)) {
    throw new ScenarioError("Site scenario schema is missing or unsupported", "scenario_load", {}, false);
  }

  const artifactDir = join(config.artifactsDir, job.id);
  await mkdir(artifactDir, { recursive: true });

  const screenshotPath = join(artifactDir, "screenshot.png");
  const tracePath = join(artifactDir, "trace.zip");
  const logPath = join(artifactDir, "worker.log");
  const progressLogPath = join(artifactDir, "progress.log");
  const logLines = [
    `job_id=${job.id}`,
    `project=${job.project.number}`,
    `site=${job.site.domain}`,
    `scenario=playwright_steps`
  ];
  let currentStage = "playwright_steps";
  let currentStep: PlaywrightScenarioStep | null = null;
  let currentStepIndex = 0;
  const deadlineAt = Date.now() + Math.max(1, job.timeoutSeconds) * 1000;
  const browserPool = sharedBrowserPool ?? new BrowserPool(config.browserPool);
  const ownsBrowserPool = !sharedBrowserPool;
  let contextLease: BrowserContextLease | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let activeTraceContext: BrowserContext | null = null;
  let traceSaved = false;
  let state: PlaywrightStepState = {};
  const captchaAttempts: CaptchaAttemptTelemetry[] = [];
  const captchaConfig = {
    ...config,
    onAttempt: (attempt: CaptchaAttemptTelemetry) => captchaAttempts.push(attempt)
  };
  const usesExtendedCaptcha = schema.steps.some((step) => step.action === "solveExtendedCaptcha");
  const traceEnabled = shouldTraceSchemaScenario(job, schema.steps);
  const abortActiveContext = () => {
    void contextLease?.release(abortSignal?.reason);
  };
  try {
    if (abortSignal?.aborted) throw abortSignal.reason ?? new Error("Scenario was aborted before browser acquisition");
    abortSignal?.addEventListener("abort", abortActiveContext, { once: true });
    if (!traceEnabled) {
      // A retry may reuse the same job artifact directory. Remove a trace left
      // by an older attempt before browser acquisition so an acquisition
      // failure cannot leave a stale credential-bearing archive behind.
      await rm(tracePath, { force: true });
      logLines.push("trace=disabled_sensitive_runtime");
    }
    contextLease = await browserPool.acquireContext(
      browserContextOptionsForJob(job, usesExtendedCaptcha ? config.advancedCaptchaUserAgent : undefined),
      Math.max(1, deadlineAt - Date.now())
    );
    context = contextLease.context;
    if (usesExtendedCaptcha) await installExtendedCaptchaInitInstrumentation(context);
    activeTraceContext = await startSchemaTraceIfSafe(context, job, schema.steps);
    page = await context.newPage();
    const pageContextLease = contextLease;
    page.on("crash", () => pageContextLease.markBrowserError(new Error("Playwright page crashed")));
    state = {
      assignedUsername: job.registrationIdentity?.username,
      description: await resolveDescription(config, job),
      profileName: resolveProfileName(job),
      profileSlug: resolveProfileSlug(job),
      placementTitle: resolvePlacementTitle(job)
    };
    await writeFile(progressLogPath, `${logLines.join("\n")}\nstatus=browser_ready\n`, "utf8");

    for (const [index, step] of schema.steps.entries()) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) throw new Error(`Scenario exceeded job timeoutSeconds=${job.timeoutSeconds}`);
      context.setDefaultTimeout(Math.max(250, Math.min(remainingMs, 30_000)));
      page.setDefaultNavigationTimeout(Math.max(250, Math.min(remainingMs, 30_000)));
      currentStep = step;
      currentStepIndex = index + 1;
      currentStage = `playwright_steps:${index + 1}:${step.action}`;
      state.freshLoginVerificationPending = schema.steps
        .slice(index + 1)
        .some((candidate) => candidate.action === "verifyFreshAuthenticatedSession");
      logLines.push(`step_${index + 1}=${step.action}`);
      await writeFile(progressLogPath, `${logLines.join("\n")}\ncurrent_stage=${currentStage}\n`, "utf8");
      await runPlaywrightStep(page, artifactDir, step, job, state, { remainingMs }, captchaConfig);
    }

    const resultBaseUrl = page.url();
    const profileUrl =
      resolveScenarioResultUrl(resolveScenarioTemplate(schema.success?.profileUrl, job, state) ?? state.profileUrl, resultBaseUrl) ?? resultBaseUrl;
    const placedUrl =
      resolveScenarioResultUrl(resolveScenarioTemplate(schema.success?.placedUrl, job, state) ?? state.placedUrl, resultBaseUrl) ?? resultBaseUrl;
    if (schema.probeOnly) {
      if (!hasCompletedRegistrationProbe(schema, state)) {
        throw new PlaywrightStepError("Registration probe ended without a completed registration checkpoint", "auth", false);
      }
      const profileUrl =
        resolveScenarioResultUrl(resolveScenarioTemplate(schema.success?.profileUrl, job, state) ?? state.profileUrl, resultBaseUrl) ?? resultBaseUrl;
      await page.screenshot({ path: screenshotPath, fullPage: true });
      traceSaved = await finishSuccessfulTrace(activeTraceContext, tracePath, shouldSampleSuccessfulTrace(job.id, config.traceSuccessSamplePercent));
      activeTraceContext = null;
      logLines.push("status=registration_probe_succeeded");
      logLines.push(`trace=${traceSaved ? "sampled" : "discarded"}`);
      await writeFile(logPath, `${logLines.join("\n")}\n`, "utf8");
      await contextLease.release();
      contextLease = null;
      context = null;
      page = null;
      return {
        profileUrl,
        // The API treats registrationProbe as a distinct result and never
        // creates a Placement from this URL.
        placedUrl: profileUrl,
        status: "succeeded",
        screenshotPath,
        ...(traceSaved ? { tracePath } : {}),
        logPath,
        ...(captchaAttempts.length ? { captchaAttempts } : {}),
        registrationProbe: {
          registrationCompleted: true,
          registrationCheckpointUrl: state.registrationCheckpointUrl,
          currentUrl: resultBaseUrl,
          assignedUsername: state.assignedUsername,
          evidence: state.registrationEvidence as Record<string, unknown> | undefined
        }
      };
    }
    if (schema.mappingOnly) {
      if (!state.authenticatedSession) {
        throw new PlaywrightStepError("Authenticated mapping ended without a confirmed session", "auth", false);
      }
      await page.screenshot({ path: screenshotPath, fullPage: true });
      traceSaved = await finishSuccessfulTrace(activeTraceContext, tracePath, shouldSampleSuccessfulTrace(job.id, config.traceSuccessSamplePercent));
      activeTraceContext = null;
      logLines.push("status=authenticated_mapping_succeeded");
      logLines.push(`trace=${traceSaved ? "sampled" : "discarded"}`);
      await writeFile(logPath, `${logLines.join("\n")}\n`, "utf8");
      await contextLease.release();
      contextLease = null;
      context = null;
      page = null;
      return {
        profileUrl,
        placedUrl: profileUrl,
        status: "succeeded",
        screenshotPath,
        ...(traceSaved ? { tracePath } : {}),
        logPath,
        ...(captchaAttempts.length ? { captchaAttempts } : {}),
        authenticatedMapping: {
          authenticated: true,
          currentUrl: resultBaseUrl,
          evidence: state.registrationEvidence as Record<string, unknown> | undefined
        }
      };
    }
    const anchor = job.fallbackAction === "plain_url" || job.targetLink?.linkFormat === "plain_url" ? undefined : job.targetLink?.anchor;
    currentStage = "public_placement_resolve";
    const resolvedPlacedUrl = await resolvePublicPlacementUrlFromPage(
      page,
      job.targetLink?.url ?? job.project.targetUrl,
      state,
      job,
      deadlineAt,
      placedUrl
    );
    const finalProfileUrl = profileUrl === placedUrl ? resolvedPlacedUrl : profileUrl;
    if (resolvedPlacedUrl !== placedUrl) logLines.push(`resolved_placed_url=${resolvedPlacedUrl}`);
    await page.screenshot({ path: screenshotPath, fullPage: true });
    traceSaved = await finishSuccessfulTrace(activeTraceContext, tracePath, shouldSampleSuccessfulTrace(job.id, config.traceSuccessSamplePercent));
    activeTraceContext = null;
    await contextLease.release();
    contextLease = null;
    context = null;
    page = null;
    if (shouldSkipPublicVerificationForPersistedPlacement(job, state)) {
      state.publicVisibilityStatus = "unknown";
      logLines.push("public_visibility=unknown");
      logLines.push("public_verification=skipped_persisted_policy");
    } else if (requiresWorkerPublicVerification(job)) {
      currentStage = "public_placement_verify";
      currentStep = null;
      contextLease = await browserPool.acquireContext(publicVerificationContextOptions(), Math.max(1, deadlineAt - Date.now()));
      const verificationLease = contextLease;
      let verificationError: unknown;
      try {
        activeTraceContext = await startSchemaTraceIfSafe(verificationLease.context, job, schema.steps);
        const publicLinkClass = await verifyPublicPlacementInContext(verificationLease.context, resolvedPlacedUrl, job, deadlineAt);
        state.publicVisibilityStatus = "verified_public";
        state.publicLinkClass = publicLinkClass ?? "strict_dofollow";
        await finishSuccessfulTrace(activeTraceContext, tracePath, false);
        activeTraceContext = null;
      } catch (error) {
        verificationError = error;
        traceSaved = (await finishFailedTrace(activeTraceContext, tracePath)) || traceSaved;
        activeTraceContext = null;
        if (canAcceptPrivatePersistedPlacement(job, state, error)) {
          state.publicVisibilityStatus = publicVisibilityStatusFromError(error);
          logLines.push(`public_visibility=${state.publicVisibilityStatus}`);
          logLines.push("public_verification=non_blocking_persisted_policy");
        } else {
          throw error;
        }
      } finally {
        await verificationLease.release(verificationError);
        contextLease = null;
      }
    } else {
      // The API performs the authoritative static+rendered verification before
      // a production callback can succeed. Repeating it here used another
      // isolated context and did not add an independent trust boundary.
      logLines.push("public_verification=deferred_to_api");
    }

    logLines.push("status=succeeded");
    logLines.push(`trace=${traceSaved ? "sampled" : "discarded"}`);
    await writeFile(logPath, `${logLines.join("\n")}\n`, "utf8");

    return {
      profileUrl: finalProfileUrl,
      placedUrl: resolvedPlacedUrl,
      anchor,
      status: "succeeded",
      placementPersistenceStatus: state.placementPersistenceStatus ?? "not_attempted",
      publicVisibilityStatus: state.publicVisibilityStatus ?? "not_checked",
      publicLinkClass: state.publicLinkClass ?? null,
      placementPersistenceEvidence: state.placementPersistenceEvidence,
      screenshotPath,
      ...(traceSaved ? { tracePath } : {}),
      logPath,
      ...(captchaAttempts.length ? { captchaAttempts } : {})
    };
  } catch (error) {
    const classification = classifyScenarioFailure(error, currentStage, schema.retryPolicy);
    const stepContext = error instanceof PlaywrightStepError ? error.context : {};
    await page?.screenshot({ path: screenshotPath, fullPage: true }).catch(() => undefined);
    traceSaved = (await finishFailedTrace(activeTraceContext, tracePath)) || traceSaved;
    activeTraceContext = null;
    await writeFile(
      logPath,
      `${logLines.join("\n")}\nstatus=failed\nstage=${currentStage}\nerror_type=${classification.errorType}\nretryable=${classification.retryable}\nmessage=${redactWorkerSecrets(error, job)}\n`,
      "utf8"
    );
    await contextLease?.release(error);
    contextLease = null;
    context = null;
    page = null;
    throw new ScenarioError(
      redactWorkerSecrets(error, job),
      currentStage,
      {
        screenshotPath,
        ...(traceSaved ? { tracePath } : {}),
        logPath,
        context: {
          scenarioId: scenarioRef?.id,
          scenarioVersion: scenarioRef?.version,
          scenarioKind: "playwright_steps",
          stepIndex: currentStepIndex || undefined,
          stepAction: currentStep?.action,
          retryPolicy: schema.retryPolicy,
          errorType: classification.errorType,
          retryable: classification.retryable,
          assignedUsername: state.assignedUsername,
          ...(state.postRegistrationAuth ? { postRegistrationAuth: state.postRegistrationAuth } : {}),
          ...(captchaAttempts.length ? { captchaAttempts } : {}),
          ...(redactWorkerSecretValue(stepContext, job) as Record<string, unknown>)
        }
      },
      classification.retryable,
      classification.errorType
    );
  } finally {
    abortSignal?.removeEventListener("abort", abortActiveContext);
    await contextLease?.release();
    if (ownsBrowserPool) await browserPool.close(0);
  }
}

export function browserContextOptionsForJob(job: WorkerJobPayload, advancedCaptchaUserAgent?: string): BrowserContextOptions {
  return {
    ...(job.proxy
      ? {
          proxy: {
            server: `${job.proxy.protocol}://${job.proxy.host}:${job.proxy.port}`,
            username: job.proxy.username,
            password: job.proxy.password
          }
        }
      : {}),
    ...(advancedCaptchaUserAgent ? { userAgent: advancedCaptchaUserAgent } : {})
  };
}

export function publicVerificationContextOptions(): BrowserContextOptions {
  // Deliberately no storageState, cookies, HTTP credentials or proxy. Public
  // evidence must be visible from a clean anonymous browser session.
  return {};
}

const CAPTCHA_RUNTIME_SECRET_ACTIONS = new Set<PlaywrightScenarioStep["action"]>([
  "solveTurnstile",
  "solveCaptcha",
  "solveImageCaptcha",
  "solveExtendedCaptcha",
  // These actions can solve a CAPTCHA internally when one is present.
  "authenticateWithAssignedCredentials",
  "verifyFreshAuthenticatedSession",
  "completeWoWonderPasswordRecovery"
]);

const EMAIL_RUNTIME_SECRET_ACTIONS = new Set<PlaywrightScenarioStep["action"]>([
  "fillEmailVerificationCode",
  "waitForEmailLink",
  "openEmailLinkIfAvailable",
  "completeWoWonderEmailActivation",
  "completeWoWonderPasswordRecovery"
]);

/**
 * Playwright trace archives contain DOM snapshots, action arguments and
 * network metadata. Redaction after the run cannot make those zip files safe,
 * so tracing is allowed only for scenarios with no supplied or obtainable
 * runtime credential. Screenshots and redacted text logs remain available.
 */
export function shouldTraceSchemaScenario(
  job: Pick<WorkerJobPayload, "siteAccount" | "email" | "proxy" | "cms">,
  steps: readonly PlaywrightScenarioStep[]
) {
  if (
    hasText(job.siteAccount?.password) ||
    hasText(job.email?.password) ||
    hasText(job.proxy?.username) ||
    hasText(job.proxy?.password) ||
    hasText(job.cms?.auth.username) ||
    hasText(job.cms?.auth.applicationPassword)
  ) {
    return false;
  }

  return !steps.some((step) =>
    CAPTCHA_RUNTIME_SECRET_ACTIONS.has(step.action) ||
    EMAIL_RUNTIME_SECRET_ACTIONS.has(step.action) ||
    containsCredentialTemplate(step)
  );
}

export async function startSchemaTraceIfSafe(
  context: BrowserContext,
  job: Pick<WorkerJobPayload, "siteAccount" | "email" | "proxy" | "cms">,
  steps: readonly PlaywrightScenarioStep[]
): Promise<BrowserContext | null> {
  if (!shouldTraceSchemaScenario(job, steps)) return null;
  await context.tracing.start({ screenshots: true, snapshots: true });
  return context;
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function containsCredentialTemplate(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (typeof value === "string") return /\{\{(?:sitePassword|emailPassword)\}\}/.test(value);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((child) => containsCredentialTemplate(child, depth + 1));
  return Object.values(value as Record<string, unknown>).some((child) => containsCredentialTemplate(child, depth + 1));
}

export function requiresWorkerPublicVerification(job: Pick<WorkerJobPayload, "purpose">) {
  return job.purpose !== "production_placement";
}

function canAcceptPrivatePersistedPlacement(job: WorkerJobPayload, state: PlaywrightStepState, error: unknown) {
  if (job.purpose !== "authenticated_placement") return false;
  if (workerPlacementSuccessPolicy() === "strict_public") return false;
  if (state.placementPersistenceStatus !== "persisted") return false;
  if (!(error instanceof PlaywrightStepError)) return false;
  return ["public_target_link_missing", "public_target_anchor_mismatch"].includes(String(error.context.manualReviewCode ?? ""));
}

export function shouldSkipPublicVerificationForPersistedPlacement(
  job: Pick<WorkerJobPayload, "purpose">,
  state: Pick<PlaywrightStepState, "placementPersistenceStatus" | "placementPersistenceEvidence">,
  env: NodeJS.ProcessEnv = process.env
) {
  if (job.purpose !== "authenticated_placement") return false;
  if (workerPlacementSuccessPolicy(env) === "strict_public") return false;
  if (state.placementPersistenceStatus !== "persisted") return false;
  return state.placementPersistenceEvidence?.authenticatedPersisted === true;
}

export function workerPlacementSuccessPolicy(env: NodeJS.ProcessEnv = process.env) {
  const value = env.PLACEMENT_SUCCESS_POLICY?.trim();
  if (value === "persisted" || value === "prefer_public_fallback_persisted") return value;
  return "strict_public";
}

function publicVisibilityStatusFromError(error: unknown): NonNullable<PlaywrightStepState["publicVisibilityStatus"]> {
  if (error instanceof PlaywrightStepError) {
    if (error.context.manualReviewCode === "public_target_link_missing") return "not_publicly_rendered";
    if (error.context.manualReviewCode === "public_target_anchor_mismatch") return "verification_failed";
  }
  return "verification_failed";
}

export function shouldSampleSuccessfulTrace(jobId: string, samplePercent = 0) {
  if (!Number.isFinite(samplePercent) || samplePercent <= 0) return false;
  if (samplePercent >= 100) return true;
  let hash = 2166136261;
  for (let index = 0; index < jobId.length; index += 1) {
    hash ^= jobId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 10_000 < Math.round(samplePercent * 100);
}

export async function finishSuccessfulTrace(context: BrowserContext | null, tracePath: string, retain: boolean) {
  if (!context) return false;
  try {
    if (retain) {
      await context.tracing.stop({ path: tracePath });
      return true;
    }
    await context.tracing.stop();
  } catch {
    // Diagnostics must never turn a successful external write into a retry.
  }
  return false;
}

export async function finishFailedTrace(context: BrowserContext | null, tracePath: string) {
  if (!context) return false;
  try {
    await context.tracing.stop({ path: tracePath });
    return true;
  } catch {
    return false;
  }
}

export async function verifyPublicPlacementUrl(browser: Browser, placedUrl: string, job: WorkerJobPayload, deadlineAt: number) {
  assertPublicPlacementUrlScope(placedUrl, job);
  const context = await browser.newContext();
  try {
    return await verifyPublicPlacementInContext(context, placedUrl, job, deadlineAt);
  } finally {
    await context.close().catch(() => undefined);
  }
}

export async function verifyPublicPlacementInContext(
  context: BrowserContext,
  placedUrl: string,
  job: WorkerJobPayload,
  deadlineAt: number
) {
  assertPublicPlacementUrlScope(placedUrl, job);
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  const page = await context.newPage();
  const requiredAnchor = job.fallbackAction === "plain_url" || job.targetLink?.linkFormat === "plain_url" ? undefined : job.targetLink?.anchor;
  let navigationError: unknown;
  try {
    await page.goto(placedUrl, {
      waitUntil: "domcontentloaded",
      timeout: Math.max(1000, Math.min(deadlineAt - Date.now(), 45_000))
    });
  } catch (error) {
    navigationError = error;
  }
  const publicUrl = page.url();
  if (!isSiteScopedNavigationUrl(publicUrl, job.site.domain, job.site.url)) {
    throw new PlaywrightStepError("Public placement navigation left the configured HTTPS site scope", "manual_review", false, {
      manualReviewCode: "public_placement_external_redirect",
      placedUrl,
      publicUrl,
      expectedSiteDomain: job.site.domain
    });
  }
  // Legacy profile pages can keep loading third-party widgets after their
  // public DOM is ready. Preserve exact non-strict evidence from that DOM;
  // retry the navigation only when the DOM has no conclusive target link.
  const evidence = await inspectPublicTargetLink(page, targetUrl, requiredAnchor).catch(() => null);
  if (evidence === "strict_dofollow") return;
  if (evidence === "public_nofollow") return evidence;
  if (navigationError && (!evidence || evidence === "missing")) throw navigationError;
  const failure = evidence === "anchor_mismatch"
    ? {
        message: "Placed URL publicly renders the target URL with the wrong anchor text",
        manualReviewCode: "public_target_anchor_mismatch"
      }
    : {
        message: "Placed URL does not publicly render the target link",
        manualReviewCode: "public_target_link_missing"
      };
  throw new PlaywrightStepError(failure.message, "manual_review", false, {
    manualReviewCode: failure.manualReviewCode,
    placedUrl,
    targetUrl,
    publicUrl,
    requiredAnchor,
    publicLinkEvidence: evidence
  });
}

function assertPublicPlacementUrlScope(placedUrl: string, job: WorkerJobPayload) {
  const targetUrl = job.targetLink?.url ?? job.project.targetUrl;
  if (isSearchResultUrl(placedUrl)) {
    throw new PlaywrightStepError("Placed URL points to search results, not to a durable placement page", "manual_review", false, {
      manualReviewCode: "placed_url_is_search_result",
      placedUrl,
      targetUrl
    });
  }
  if (sameNormalizedUrl(placedUrl, targetUrl)) {
    throw new PlaywrightStepError("Placed URL points to the target URL, not to a placement page", "manual_review", false, {
      manualReviewCode: "placed_url_is_target",
      placedUrl,
      targetUrl
    });
  }
  if (!isSiteScopedNavigationUrl(placedUrl, job.site.domain, job.site.url)) {
    throw new PlaywrightStepError("Placed URL is outside the configured HTTPS site scope", "manual_review", false, {
      manualReviewCode: "placed_url_outside_site_scope",
      placedUrl,
      expectedSiteDomain: job.site.domain
    });
  }
}

export async function pageHasPublicTargetLink(page: Page, targetUrl: string, requiredAnchor?: string | null) {
  return (await inspectPublicTargetLink(page, targetUrl, requiredAnchor)) === "strict_dofollow";
}

export async function inspectPublicTargetLink(page: Page, targetUrl: string, requiredAnchor?: string | null) {
  const targetUrlCandidates = publicPlacementNeedles(targetUrl).map((candidate) => normalizeUrlForComparison(candidate).replace(/\/$/, ""));
  const targetUrlIdentity = publicHttpUrlIdentity(targetUrl);
  const anchorNeedle = requiredAnchor?.trim().toLowerCase() || null;
  return page.evaluate(
    ({ targetUrlCandidates, targetUrlIdentity, anchorNeedle }) => {
      const normalizeHref = (input: string) => {
        try {
          const url = new URL(input, document.baseURI);
          url.hash = "";
          return url.toString().replace(/\/$/, "");
        } catch {
          return input.trim().replace(/\/$/, "");
        }
      };
      const targetSet = new Set(targetUrlCandidates);
      let sawNofollow = false;
      let sawAnchorMismatch = false;
      for (const link of Array.from(document.querySelectorAll("a[href]"))) {
        const relTokens = new Set((link.getAttribute("rel") || "").toLowerCase().split(/\s+/).filter(Boolean));
        const rawHref = link.getAttribute("href") || "";
        const resolvedHref = (link as { href?: string }).href || rawHref;
        const hrefMatches =
          targetSet.has(normalizeHref(rawHref)) ||
          targetSet.has(normalizeHref(resolvedHref)) ||
          [rawHref, resolvedHref].some((candidate) => {
            if (!targetUrlIdentity) return false;
            try {
              const url = new URL(candidate, document.baseURI);
              if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
              return (
                url.hostname.toLowerCase() === targetUrlIdentity.hostname &&
                url.port === targetUrlIdentity.port &&
                (url.pathname.replace(/\/$/, "") || "/") === targetUrlIdentity.pathname &&
                url.search === targetUrlIdentity.search
              );
            } catch {
              return false;
            }
          });
        if (!hrefMatches) continue;
        if (["nofollow", "ugc", "sponsored"].some((token) => relTokens.has(token))) {
          sawNofollow = true;
          continue;
        }
        if (anchorNeedle && !(link.textContent || "").toLowerCase().includes(anchorNeedle)) {
          sawAnchorMismatch = true;
          continue;
        }
        return "strict_dofollow" as const;
      }
      if (sawAnchorMismatch) return "anchor_mismatch" as const;
      if (sawNofollow) return "public_nofollow" as const;
      return "missing" as const;
    },
    { targetUrlCandidates, targetUrlIdentity, anchorNeedle }
  );
}

function publicHttpUrlIdentity(input: string) {
  try {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return {
      hostname: url.hostname.toLowerCase(),
      port: url.port,
      pathname: url.pathname.replace(/\/$/, "") || "/",
      search: url.search
    };
  } catch {
    return null;
  }
}

function publicPlacementNeedles(targetUrl: string) {
  const normalized = normalizeUrlForComparison(targetUrl);
  return Array.from(new Set([targetUrl, normalized, normalized.replace(/\/$/, "")].filter(Boolean)));
}

function sameNormalizedUrl(left: string, right: string) {
  return normalizeUrlForComparison(left).replace(/\/$/, "") === normalizeUrlForComparison(right).replace(/\/$/, "");
}

export function hasCompletedRegistrationProbe(
  schema: Pick<ScenarioSchema, "registrationAdapter">,
  state: Pick<PlaywrightStepState, "registrationCompleted" | "authenticatedSession" | "registrationCheckpointUrl">
) {
  if (state.registrationCompleted) return true;
  return ["captcha_registration_fresh_login_resume_v1", "generic_fresh_login_resume_v1"].includes(String(schema.registrationAdapter)) &&
    state.authenticatedSession === true &&
    typeof state.registrationCheckpointUrl === "string" &&
    state.registrationCheckpointUrl.length > 0;
}

export function resolveScenarioResultUrl(input: string | undefined, baseUrl: string) {
  if (!input) return undefined;
  try {
    return new URL(input, baseUrl).toString();
  } catch {
    return input;
  }
}

function normalizeUrlForComparison(input: string) {
  try {
    const url = new URL(input);
    url.hash = "";
    return url.toString();
  } catch {
    return input.trim();
  }
}

function isScenarioSchema(input: unknown): input is ScenarioSchema {
  if (!input || typeof input !== "object") return false;
  const candidate = input as { kind?: unknown; steps?: unknown };
  return candidate.kind === "playwright_steps" && Array.isArray(candidate.steps);
}
