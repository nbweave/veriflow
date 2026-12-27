import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { persistCaptchaAttemptEvidence } from "./captcha-attempt-evidence";
import {
  captchaProviderIncompatibilityReason,
  hasCompleteCaptchaInstructionTarget,
  selectCaptchaProviderRoute,
  type CaptchaBoundedVisualRejectionDetails,
  type CaptchaChallengeKind,
  type CaptchaProvider as SharedCaptchaProvider
} from "@veriflow/shared";

export type CaptchaProvider = SharedCaptchaProvider;
export type LegacyTokenCaptchaKind = "turnstile" | "recaptcha_v2" | "recaptcha_v2_enterprise" | "recaptcha_v3" | "hcaptcha";
/** Browser token injection currently supports only these legacy single-token kinds. */
export type TokenCaptchaKind = LegacyTokenCaptchaKind;
export type CaptchaKind = CaptchaChallengeKind;
export type CaptchaAttemptClassification =
  | "solved"
  | "unsupported"
  | "timeout"
  | "network"
  | "rate_limited"
  | "provider_rejected"
  | "configuration"
  | "budget_exhausted";

export type CaptchaProviderCheckpoint = Readonly<{
  provider: CaptchaProvider;
  phase: "BROKER_STARTED" | "ATTEMPT_STARTED" | "TASK_DISPATCH_STARTED" | "TASK_CREATED" | "TASK_NOT_CREATED" | "ATTEMPT_FINISHED";
  dispatchState: "NOT_DISPATCHED" | "AMBIGUOUS" | "CONFIRMED";
  classification?: CaptchaAttemptClassification;
  retryable?: boolean;
  errorCode?: string;
  taskId?: string | number;
  failureEvidenceRef?: string;
  failureEvidenceHash?: `sha256:${string}`;
}>;

export type CaptchaProviderCheckpointSink = (
  checkpoint: CaptchaProviderCheckpoint,
  timing?: Readonly<{ deadlineAt: number }>,
) => Promise<void | Readonly<{ replay?: boolean }>>;

export interface CaptchaConfig {
  captchaProvider?: CaptchaProvider;
  /** Fail-closed gate for one exact authority-scoped reCAPTCHA click canary. */
  recaptchaClickEnabled?: boolean;
  capMonsterApiKey?: string;
  capMonsterBaseUrl?: string;
  capGuruApiKey?: string;
  capGuruBaseUrl?: string;
  ruCaptchaApiKey?: string;
  ruCaptchaBaseUrl?: string;
  captchaBudgetMaxPercent?: number;
  captchaBudgetSafetyPercent?: number;
  captchaBudgetStatePath?: string;
  artifactsDir?: string;
  onAttempt?: (attempt: CaptchaAttemptTelemetry) => void;
}

export type CaptchaProviderFeedbackOutcome = "correct" | "incorrect";

/**
 * Sends acceptance feedback only where the provider documents a task-feedback
 * API. Feedback is intentionally separate from solving: it is free, bounded,
 * and its failure must never turn a known site outcome into an ambiguous one.
 */
export async function reportCaptchaProviderOutcome(
  provider: CaptchaProvider,
  taskId: string | number,
  outcome: CaptchaProviderFeedbackOutcome,
  config: CaptchaConfig,
  timeoutMs = 5_000,
): Promise<"reported" | "unsupported"> {
  if (provider !== "rucaptcha") return "unsupported";
  const clientKey = config.ruCaptchaApiKey?.trim();
  const numericTaskId = typeof taskId === "number" ? taskId : Number(taskId);
  if (!clientKey || !Number.isSafeInteger(numericTaskId) || numericTaskId <= 0) {
    throw new Error("CAPTCHA_PROVIDER_FEEDBACK_INPUT_INVALID");
  }
  const method = outcome === "correct" ? "reportCorrect" : "reportIncorrect";
  const response = await postJson(`${jsonProviderBaseUrl("rucaptcha", config)}/${method}`, {
    clientKey,
    taskId: numericTaskId,
  }, timeoutMs);
  assertRuCaptchaResponse(response, method);
  return "reported";
}

const CAPTCHA_FAILURE_EVIDENCE_TIMEOUT_MS = 1_000;

export type CaptchaVisualRejectionEvidence = Readonly<{
  image: Buffer;
  width: number;
  height: number;
  bindingHash: `sha256:${string}`;
  taskTextHash: `sha256:${string}`;
  diagnostic: CaptchaBoundedVisualRejectionDetails;
}>;

/** Separate from provider failures: no task, charge or successful challenge is implied. */
export async function persistVisualCaptchaRejection(
  evidence: CaptchaVisualRejectionEvidence,
  identity: Readonly<{ workRef: string; revealRef: string }>,
  config: Pick<CaptchaConfig, "artifactsDir">,
  deadlineAt: number,
): Promise<void> {
  if (!config.artifactsDir || deadlineAt <= Date.now()) return;
  const image = evidence.image;
  if (image.length < 24 || image.length > 4_000_000
    || !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || image.readUInt32BE(16) !== evidence.width || image.readUInt32BE(20) !== evidence.height
    || evidence.width < 32 || evidence.height < 32 || evidence.width > 2_048 || evidence.height > 2_048) return;
  const workRefHash = `sha256:${createHash("sha256").update(identity.workRef).digest("hex")}`;
  const revealRefHash = `sha256:${createHash("sha256").update(identity.revealRef).digest("hex")}`;
  const evidenceId = createHash("sha256").update(workRefHash).update("\0").update(revealRefHash).digest("hex");
  const persist = async () => {
    const artifactRoot = await realpath(resolve(config.artifactsDir!));
    const evidenceDir = join(artifactRoot, `captcha-rejection-${evidenceId}`);
    await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
    const directory = await lstat(evidenceDir);
    if (!directory.isDirectory() || directory.isSymbolicLink()) return;
    await chmod(evidenceDir, 0o700);
    const manifest = {
      schemaVersion: "captcha-visual-rejection-evidence/v1",
      dispatchState: "NOT_DISPATCHED",
      capturedAt: new Date().toISOString(),
      workRefHash,
      revealRefHash,
      bindingHash: evidence.bindingHash,
      taskTextHash: evidence.taskTextHash,
      width: evidence.width,
      height: evidence.height,
      diagnostic: evidence.diagnostic,
      imageFile: "challenge.png",
      imageHash: `sha256:${createHash("sha256").update(image).digest("hex")}`,
    };
    await writeProtectedArtifact(join(evidenceDir, "challenge.png"), image);
    await writeProtectedArtifact(join(evidenceDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      persist(),
      new Promise<void>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, Math.min(CAPTCHA_FAILURE_EVIDENCE_TIMEOUT_MS, deadlineAt - Date.now()));
        timer.unref();
      }),
    ]);
  } catch {
    // Diagnostic IO must not change reveal/provider settlement.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface CaptchaAttemptTelemetry {
  provider: CaptchaProvider;
  type: CaptchaKind;
  status: "succeeded" | "failed" | "skipped";
  classification: CaptchaAttemptClassification;
  retryable: boolean;
  attempts: number;
  timeoutMs?: number;
  cost?: number;
  durationMs: number;
  taskId?: string | number;
  errorCode?: string;
  error?: string;
}

export interface CaptchaProxy {
  protocol: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

interface CaptchaRequestOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  provider?: CaptchaProvider;
  allowFallback?: boolean;
  userAgent?: string;
  proxy?: CaptchaProxy;
  cookies?: string;
  /** Awaited durable lifecycle hook. A failure prevents or stops provider IO. */
  onProviderCheckpoint?: CaptchaProviderCheckpointSink;
  /** Internal absolute attempt deadline so preflight and polling share one clock. */
  providerDeadlineAt?: number;
}

type LegacyTokenCaptchaSolveInputFor<K extends LegacyTokenCaptchaKind> = CaptchaRequestOptions & {
  kind: K;
  websiteURL: string;
  websiteKey: string;
  action?: string;
  minScore?: number;
  isEnterprise?: boolean;
  isInvisible?: boolean;
  recaptchaDataSValue?: string;
  apiDomain?: "google.com" | "recaptcha.net";
};

export type LegacyTokenCaptchaSolveInput = {
  [K in LegacyTokenCaptchaKind]: LegacyTokenCaptchaSolveInputFor<K>
}[LegacyTokenCaptchaKind];

export interface ImageToTextCaptchaSolveInput extends CaptchaRequestOptions {
  kind: "image_to_text";
  imageBase64?: string;
  websiteURL?: string;
}

export interface RecaptchaClickSolveInput extends CaptchaRequestOptions {
  kind: "recaptcha_click";
  imageBase64: string;
  grid: "3x3" | "4x4";
  task: string;
  /** Exact Google classification id observed from the current challenge response. */
  taskDefinition?: `/m/${string}`;
  websiteURL?: string;
}

export interface ImageGridClickSolveInput extends CaptchaRequestOptions {
  kind: "image_grid_click";
  imageBase64: string;
  grid: `${number}x${number}`;
  /** Worker-local cell boxes relative to the submitted image. Required for
   * non-standard rectangular grids whose provider answer uses coordinates. */
  cells?: ReadonlyArray<Readonly<{ x: number; y: number; width: number; height: number }>>;
  task: string;
  artifactBindingHash?: `sha256:${string}`;
  artifactChallengeHash?: `sha256:${string}`;
  websiteURL?: string;
}

export interface VisualClickCoordinatesSolveInput extends CaptchaRequestOptions {
  kind: "visual_click_coordinates";
  imageBase64: string;
  width: number;
  height: number;
  task: string;
  artifactBindingHash?: `sha256:${string}`;
  artifactChallengeHash?: `sha256:${string}`;
  websiteURL?: string;
}

interface CloudflareCaptchaBase extends CaptchaRequestOptions {
  websiteURL: string;
  websiteKey: string;
  userAgent: string;
}

export interface CloudflareChallengeTokenSolveInput extends CloudflareCaptchaBase {
  kind: "cloudflare_challenge";
  cloudflareTaskType: "token";
  pageAction: string;
  pageData: string;
  data: string;
}

export interface CloudflareChallengeClearanceSolveInput extends CloudflareCaptchaBase {
  kind: "cloudflare_challenge";
  cloudflareTaskType: "cf_clearance";
  htmlPageBase64: string;
  proxy: CaptchaProxy;
}

export type CloudflareChallengeSolveInput = CloudflareChallengeTokenSolveInput | CloudflareChallengeClearanceSolveInput;

export interface CloudflareWaitingRoomSolveInput extends CloudflareCaptchaBase {
  kind: "cloudflare_waiting_room";
  htmlPageBase64: string;
  proxy: CaptchaProxy;
}

interface GeeTestCaptchaBase extends CaptchaRequestOptions {
  websiteURL: string;
  gt: string;
  geetestApiServerSubdomain?: string;
}

export interface GeeTestV3SolveInput extends GeeTestCaptchaBase {
  kind: "geetest_v3";
  challenge: string;
}

export interface GeeTestV4SolveInput extends GeeTestCaptchaBase {
  kind: "geetest_v4";
  geetestGetLib?: string;
  initParameters?: Record<string, string | number | boolean>;
}

export interface DataDomeSolveInput extends CaptchaRequestOptions {
  kind: "datadome";
  websiteURL: string;
  metadata: {
    captchaUrl: string;
    datadomeCookie: string;
    datadomeVersion?: "new";
  };
  proxy: CaptchaProxy;
}

interface AwsWafSolveInputBase extends CaptchaRequestOptions {
  kind: "aws_waf";
  websiteURL: string;
  cookieSolution?: boolean;
}

export interface AwsWafCaptchaSolveInput extends AwsWafSolveInputBase {
  mode: "captcha";
  websiteKey: string;
  captchaScript: string;
}

export interface AwsWafChallengeSolveInput extends AwsWafSolveInputBase {
  mode: "challenge";
  challengeScript: string;
  websiteKey: string;
  context: string;
  iv: string;
  captchaScript?: string;
}

export interface AwsWafChallengeOnlySolveInput extends AwsWafSolveInputBase {
  mode: "challenge_only";
  challengeScript: string;
}

export type AwsWafSolveInput = AwsWafCaptchaSolveInput | AwsWafChallengeSolveInput | AwsWafChallengeOnlySolveInput;

export interface FunCaptchaSolveInput extends CaptchaRequestOptions {
  kind: "funcaptcha";
  websiteURL: string;
  websitePublicKey: string;
  data?: string;
  funcaptchaApiJSSubdomain?: string;
  cookies?: string;
}

export type CaptchaSolveInput =
  | LegacyTokenCaptchaSolveInput
  | ImageToTextCaptchaSolveInput
  | RecaptchaClickSolveInput
  | ImageGridClickSolveInput
  | VisualClickCoordinatesSolveInput
  | CloudflareChallengeSolveInput
  | CloudflareWaitingRoomSolveInput
  | GeeTestV3SolveInput
  | GeeTestV4SolveInput
  | DataDomeSolveInput
  | AwsWafSolveInput
  | FunCaptchaSolveInput;

export type TurnstileSolveInput = Omit<LegacyTokenCaptchaSolveInput, "kind">;

interface CaptchaSolveResultBase {
  provider: CaptchaProvider;
  taskId?: string | number;
  cost?: number;
  /** Present for backwards-compatible single-token and image-to-text tasks. */
  token?: string;
}

export interface LegacyCaptchaSolveResult extends CaptchaSolveResultBase {
  token: string;
  /** Returned only when the provider binds a reCAPTCHA v3 token to this exact User-Agent. */
  userAgent?: string;
}

export interface CloudflareChallengeSolveResult extends CaptchaSolveResultBase {
  kind: "cloudflare_challenge";
  solution:
    | { cloudflareTaskType: "token"; token: string; userAgent?: string }
    | { cloudflareTaskType: "cf_clearance"; cf_clearance: string };
}

export interface CloudflareWaitingRoomSolveResult extends CaptchaSolveResultBase {
  kind: "cloudflare_waiting_room";
  solution: { cf_clearance: string };
}

export interface GeeTestV3SolveResult extends CaptchaSolveResultBase {
  kind: "geetest_v3";
  solution: { challenge: string; validate: string; seccode: string };
}

export interface GeeTestV4SolveResult extends CaptchaSolveResultBase {
  kind: "geetest_v4";
  solution: {
    captcha_id: string;
    lot_number: string;
    pass_token: string;
    gen_time: string;
    captcha_output: string;
  };
}

export interface DataDomeSolveResult extends CaptchaSolveResultBase {
  kind: "datadome";
  solution: {
    domains: Record<string, {
      cookies: Record<string, string>;
      localStorage: Record<string, string> | null;
    }>;
  };
}

export interface AwsWafSolveResult extends CaptchaSolveResultBase {
  kind: "aws_waf";
  solution:
    | { cookies: { "aws-waf-token": string }; userAgent?: string }
    | { captcha_voucher: string; existing_token: string; userAgent?: string };
}

export interface FunCaptchaSolveResult extends CaptchaSolveResultBase {
  kind: "funcaptcha";
  token: string;
  solution: { token: string; userAgent?: string };
}

export interface RecaptchaClickSolveResult extends CaptchaSolveResultBase {
  kind: "recaptcha_click";
  solution: { answer: boolean[] };
}

export interface ImageGridClickSolveResult extends CaptchaSolveResultBase {
  kind: "image_grid_click";
  solution: { answer: boolean[] };
}

export interface VisualClickCoordinatesSolveResult extends CaptchaSolveResultBase {
  kind: "visual_click_coordinates";
  solution: { points: Array<{ x: number; y: number }> };
}

export type CaptchaSolveResult =
  | LegacyCaptchaSolveResult
  | RecaptchaClickSolveResult
  | ImageGridClickSolveResult
  | VisualClickCoordinatesSolveResult
  | CloudflareChallengeSolveResult
  | CloudflareWaitingRoomSolveResult
  | GeeTestV3SolveResult
  | GeeTestV4SolveResult
  | DataDomeSolveResult
  | AwsWafSolveResult
  | FunCaptchaSolveResult;

/**
 * A typed provider failure lets the scenario retry policy distinguish a
 * transient solver timeout from a page-level CAPTCHA block. It contains only
 * provider, classification, optional task id and a redacted message.
 */
export class CaptchaSolveError extends Error {
  constructor(
    message: string,
    readonly errorType: "captcha" | "timeout" | "network" | "rate_limited",
    readonly retryable: boolean,
    readonly classification: CaptchaAttemptClassification,
    readonly dispatchState: "NOT_DISPATCHED" | "AMBIGUOUS" = "AMBIGUOUS",
    readonly provider?: CaptchaProvider,
    readonly taskId?: string | number,
    readonly errorCode?: string,
  ) {
    super(message);
    this.name = "CaptchaSolveError";
  }
}

class CaptchaProviderAttemptError extends Error {
  constructor(
    message: string,
    readonly provider: CaptchaProvider,
    readonly classification: CaptchaAttemptClassification,
    readonly retryable: boolean,
    readonly taskId?: string | number,
    readonly errorCode?: string,
    readonly dispatchState: "NOT_DISPATCHED" | "AMBIGUOUS" = "AMBIGUOUS",
    readonly taskNotCreated: boolean = false,
  ) {
    super(message);
    this.name = "CaptchaProviderAttemptError";
  }
}

export async function solveTurnstile(input: TurnstileSolveInput, config: CaptchaConfig): Promise<LegacyCaptchaSolveResult> {
  return solveCaptcha({ ...input, kind: "turnstile" }, config);
}

export function solveCaptcha(input: LegacyTokenCaptchaSolveInput | ImageToTextCaptchaSolveInput, config: CaptchaConfig): Promise<LegacyCaptchaSolveResult>;
export function solveCaptcha(input: RecaptchaClickSolveInput, config: CaptchaConfig): Promise<RecaptchaClickSolveResult>;
export function solveCaptcha(input: ImageGridClickSolveInput, config: CaptchaConfig): Promise<ImageGridClickSolveResult>;
export function solveCaptcha(input: VisualClickCoordinatesSolveInput, config: CaptchaConfig): Promise<VisualClickCoordinatesSolveResult>;
export function solveCaptcha(input: CloudflareChallengeSolveInput, config: CaptchaConfig): Promise<CloudflareChallengeSolveResult>;
export function solveCaptcha(input: CloudflareWaitingRoomSolveInput, config: CaptchaConfig): Promise<CloudflareWaitingRoomSolveResult>;
export function solveCaptcha(input: GeeTestV3SolveInput, config: CaptchaConfig): Promise<GeeTestV3SolveResult>;
export function solveCaptcha(input: GeeTestV4SolveInput, config: CaptchaConfig): Promise<GeeTestV4SolveResult>;
export function solveCaptcha(input: DataDomeSolveInput, config: CaptchaConfig): Promise<DataDomeSolveResult>;
export function solveCaptcha(input: AwsWafSolveInput, config: CaptchaConfig): Promise<AwsWafSolveResult>;
export function solveCaptcha(input: FunCaptchaSolveInput, config: CaptchaConfig): Promise<FunCaptchaSolveResult>;
export function solveCaptcha(input: CaptchaSolveInput, config: CaptchaConfig): Promise<CaptchaSolveResult>;
export async function solveCaptcha(input: CaptchaSolveInput, config: CaptchaConfig): Promise<CaptchaSolveResult> {
  validateCaptchaSolveInput(input);
  const configured = configuredCaptchaProviders(config);
  if (configured.length === 0) throw new Error("No CAPTCHA provider is configured");
  const preferred = input.provider ?? config.captchaProvider;
  const compatibilityContext = {
    recaptchaV3Enterprise: input.kind === "recaptcha_v3" && input.isEnterprise === true,
    ...(isLegacyTokenCaptchaSolveInput(input) ? { recaptchaApiDomain: input.apiDomain } : {}),
  };
  const providerRoute = selectCaptchaProviderRoute(input.kind, configured, preferred, compatibilityContext);

  const failures: CaptchaProviderAttemptError[] = [];
  const incompatibleFailures: CaptchaProviderAttemptError[] = [];
  for (const provider of providerRoute.incompatibleProviders) {
    const failure = new CaptchaProviderAttemptError(
      captchaProviderIncompatibilityReason(provider, input.kind, compatibilityContext) ?? "CAPTCHA provider is incompatible with this challenge",
      provider,
      "unsupported",
      false,
      undefined,
      "UNSUPPORTED_CAPTCHA_KIND"
    );
    incompatibleFailures.push(failure);
    emitCaptchaAttempt(config, {
      provider,
      type: input.kind,
      status: "skipped",
      classification: failure.classification,
      retryable: failure.retryable,
      attempts: 0,
      durationMs: 0,
      errorCode: failure.errorCode,
      error: safeCaptchaErrorMessage(failure.message)
    });
  }
  const eligible = input.allowFallback === false && input.provider
    ? providerRoute.providers.filter((provider) => provider === input.provider).slice(0, 1)
    : input.allowFallback === false ? providerRoute.providers.slice(0, 1) : providerRoute.providers;
  if (eligible.length === 0) throw finalCaptchaSolveError(incompatibleFailures);

  const deadlineAt = Date.now() + Math.max(1, input.timeoutMs ?? 120_000);
  let providerAttempts = 0;
  for (let index = 0; index < eligible.length; index += 1) {
    const provider = eligible[index]!;
    if (Date.now() >= deadlineAt) break;
    const startedAt = Date.now();
    const attempts = ++providerAttempts;
    const providerTimeoutMs = captchaProviderAttemptTimeout(deadlineAt - Date.now(), eligible.length - index);
    const providerDeadlineAt = Math.min(deadlineAt, Date.now() + providerTimeoutMs);
    try {
      await emitProviderCheckpoint(input, {
        provider,
        phase: "ATTEMPT_STARTED",
        dispatchState: "NOT_DISPATCHED",
      }).catch(() => undefined);
      const solved = await runWithCaptchaBudget(provider, config, providerDeadlineAt, () => {
        const remainingMs = Math.floor(providerDeadlineAt - Date.now());
        if (remainingMs <= 0) {
          throw new CaptchaProviderAttemptError(
            "CAPTCHA provider deadline elapsed during preflight",
            provider,
            "timeout",
            true,
            undefined,
            "CAPTCHA_PROVIDER_PREFLIGHT_TIMEOUT",
            "NOT_DISPATCHED",
          );
        }
        const scoped = { ...input, timeoutMs: remainingMs, providerDeadlineAt };
        return provider === "capguru"
          ? solveWithCapGuru(scoped, config)
          : solveWithJsonProvider(scoped, config, provider);
      });
      await emitProviderCheckpoint(input, {
        provider,
        phase: "ATTEMPT_FINISHED",
        dispatchState: "CONFIRMED",
        classification: "solved",
        retryable: false,
        ...(solved.taskId === undefined ? {} : { taskId: solved.taskId }),
      }).catch(() => undefined);
      emitCaptchaAttempt(config, {
        provider,
        type: input.kind,
        status: "succeeded",
        classification: "solved",
        retryable: false,
        attempts,
        timeoutMs: providerTimeoutMs,
        cost: solved.cost,
        durationMs: Date.now() - startedAt,
        taskId: solved.taskId
      });
      return solved;
    } catch (error) {
      let failure = classifyCaptchaProviderFailure(provider, error);
      if (failure.taskNotCreated && failure.taskId === undefined) {
        const taskNotCreatedRecorded = !input.onProviderCheckpoint || await emitProviderCheckpoint(input, {
          provider,
          phase: "TASK_NOT_CREATED",
          dispatchState: "NOT_DISPATCHED",
          classification: failure.classification,
          retryable: failure.retryable,
          errorCode: failure.errorCode ?? "CAPTCHA_PROVIDER_TASK_NOT_CREATED",
        }).then(() => true, () => false);
        if (taskNotCreatedRecorded) {
          failure = new CaptchaProviderAttemptError(
            failure.message,
            failure.provider,
            failure.classification,
            failure.retryable,
            undefined,
            failure.errorCode ?? "CAPTCHA_PROVIDER_TASK_NOT_CREATED",
            "NOT_DISPATCHED",
            true,
          );
        }
      }
      failures.push(failure);
      const failureEvidence = await boundedVisualCaptchaProviderFailure(input, config, failure);
      await emitProviderCheckpoint(input, {
        provider,
        phase: "ATTEMPT_FINISHED",
        dispatchState: failure.dispatchState,
        classification: failure.classification,
        retryable: failure.retryable,
        ...(failure.errorCode ? { errorCode: failure.errorCode } : {}),
        ...(failure.taskId === undefined ? {} : { taskId: failure.taskId }),
        ...failureEvidence,
      }).catch(() => undefined);
      emitCaptchaAttempt(config, {
        provider,
        type: input.kind,
        status: "failed",
        classification: failure.classification,
        retryable: failure.retryable,
        attempts,
        timeoutMs: providerTimeoutMs,
        durationMs: Date.now() - startedAt,
        taskId: failure.taskId,
        errorCode: failure.errorCode,
        error: safeCaptchaErrorMessage(failure.message)
      });
      // Once a provider request may have crossed the network boundary, a
      // fallback would risk creating a second paid task for the same challenge.
      if (failure.dispatchState !== "NOT_DISPATCHED") break;
    }
  }
  if (Date.now() >= deadlineAt && failures.length === 0) {
    failures.push(new CaptchaProviderAttemptError("CAPTCHA solve timed out before a provider attempt", "capmonster", "timeout", true));
  }
  throw finalCaptchaSolveError(failures);
}

/**
 * Keeps a useful part of the shared deadline for a compatible fallback. With
 * the normal 120s limit, the first of two providers gets 80s and the fallback
 * retains 40s; a provider that fails immediately leaves the full remaining
 * deadline to the next one.
 */
export function captchaProviderAttemptTimeout(remainingMs: number, eligibleProvidersRemaining: number) {
  const remaining = Math.max(1, Math.floor(remainingMs));
  if (eligibleProvidersRemaining <= 1) return remaining;
  const fallbackReserve = Math.min(
    Math.floor(remaining / 2),
    45_000,
    Math.max(15_000, Math.ceil(remaining / 3))
  );
  return Math.max(1, remaining - fallbackReserve);
}

function configuredCaptchaProviders(config: CaptchaConfig): CaptchaProvider[] {
  const configured: CaptchaProvider[] = [];
  if (config.capMonsterApiKey?.trim()) configured.push("capmonster");
  if (config.capGuruApiKey?.trim()) configured.push("capguru");
  if (config.ruCaptchaApiKey?.trim()) configured.push("rucaptcha");
  return configured;
}

function classifyCaptchaProviderFailure(provider: CaptchaProvider, error: unknown): CaptchaProviderAttemptError {
  if (error instanceof CaptchaProviderAttemptError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const errorCode = captchaProviderErrorCode(message);
  if (["ERROR_TOO_MUCH_REQUESTS", "ERROR_NO_SLOT_AVAILABLE"].includes(errorCode ?? "")) {
    return new CaptchaProviderAttemptError(message, provider, "rate_limited", true, undefined, errorCode);
  }
  if (["ERROR_SERVICE_NOT_AVAILABLE", "ERROR_PROXY_READ_TIMEOUT"].includes(errorCode ?? "")) {
    return new CaptchaProviderAttemptError(message, provider, "network", true, undefined, errorCode);
  }
  if (errorCode === "ERROR_ZERO_BALANCE") {
    return new CaptchaProviderAttemptError(message, provider, "budget_exhausted", false, undefined, errorCode);
  }
  if (["ERROR_KEY_DOES_NOT_EXIST", "ERROR_WRONG_USER_KEY", "ERROR_IP_NOT_ALLOWED", "ERROR_IP_BANNED", "ERROR_ACCOUNT_SUSPENDED"].includes(errorCode ?? "")) {
    return new CaptchaProviderAttemptError(message, provider, "configuration", false, undefined, errorCode);
  }
  if (errorCode === "ERROR_TASK_NOT_SUPPORTED") {
    return new CaptchaProviderAttemptError(message, provider, "unsupported", false, undefined, errorCode);
  }
  if (/timed out|timeout|aborted|AbortError/i.test(message)) {
    return new CaptchaProviderAttemptError(message, provider, "timeout", true, undefined, errorCode);
  }
  if (/HTTP 429|too much requests|rate limit/i.test(message)) {
    return new CaptchaProviderAttemptError(message, provider, "rate_limited", true, undefined, errorCode);
  }
  if (/HTTP 5\d\d|ECONN|ENOTFOUND|EAI_AGAIN|ERR_NETWORK|socket|connection|fetch failed/i.test(message)) {
    return new CaptchaProviderAttemptError(message, provider, "network", true, undefined, errorCode);
  }
  if (/budget limit|zero balance|insufficient funds/i.test(message)) {
    return new CaptchaProviderAttemptError(message, provider, "budget_exhausted", false, undefined, errorCode);
  }
  if (/not configured|key does not exist|invalid key|ip not allowed|ip banned/i.test(message)) {
    return new CaptchaProviderAttemptError(message, provider, "configuration", false, undefined, errorCode);
  }
  if (/does not document|not supported|unsupported/i.test(message)) {
    return new CaptchaProviderAttemptError(message, provider, "unsupported", false, undefined, errorCode);
  }
  return new CaptchaProviderAttemptError(message, provider, "provider_rejected", false, undefined, errorCode);
}

function finalCaptchaSolveError(failures: CaptchaProviderAttemptError[]): CaptchaSolveError {
  // A later request that may have reached a provider is safety-dominant over
  // an earlier retryable preflight failure. Never lose its task lineage and
  // accidentally report the combined attempt as safe to repeat.
  const selected = failures.find((failure) => failure.taskId !== undefined)
    ?? failures.find((failure) => failure.dispatchState !== "NOT_DISPATCHED")
    ?? failures.find((failure) => failure.retryable)
    ?? failures.at(-1);
  if (!selected) {
    return new CaptchaSolveError("No compatible CAPTCHA provider is configured", "captcha", false, "configuration");
  }
  const errorType = selected.classification === "timeout"
    ? "timeout"
    : selected.classification === "network"
      ? "network"
      : selected.classification === "rate_limited"
        ? "rate_limited"
        : "captcha";
  const summary = failures.map((failure) => `${failure.provider}: ${safeCaptchaErrorMessage(failure.message)}`).join("; ");
  return new CaptchaSolveError(
    `All compatible CAPTCHA providers failed: ${summary}`,
    errorType,
    selected.retryable,
    selected.classification,
    selected.dispatchState,
    selected.provider,
    selected.taskId,
    selected.errorCode,
  );
}

async function emitProviderCheckpoint(
  input: CaptchaSolveInput,
  checkpoint: CaptchaProviderCheckpoint,
) {
  if (!input.onProviderCheckpoint) return;
  const deadlineAt = input.providerDeadlineAt;
  if (checkpoint.phase === "TASK_DISPATCH_STARTED" && deadlineAt !== undefined && deadlineAt <= Date.now()) {
    throw new CaptchaProviderAttemptError(
      "CAPTCHA provider deadline elapsed before dispatch checkpoint",
      checkpoint.provider,
      "timeout",
      true,
      undefined,
      "CAPTCHA_PROVIDER_DISPATCH_TIMEOUT",
      "NOT_DISPATCHED",
    );
  }
  try {
    const result = await input.onProviderCheckpoint(
      checkpoint,
      checkpoint.phase === "TASK_DISPATCH_STARTED" && deadlineAt !== undefined ? { deadlineAt } : undefined,
    );
    if (checkpoint.phase === "TASK_DISPATCH_STARTED" && result?.replay === true) {
      throw new CaptchaProviderAttemptError(
        "CAPTCHA provider dispatch checkpoint was already recorded",
        checkpoint.provider,
        "provider_rejected",
        false,
        checkpoint.taskId,
        "CAPTCHA_PROVIDER_DISPATCH_REPLAY_REQUIRES_RECONCILIATION",
        "AMBIGUOUS",
      );
    }
  } catch (error) {
    if (error instanceof CaptchaProviderAttemptError) throw error;
    throw new CaptchaProviderAttemptError(
      "CAPTCHA provider checkpoint could not be persisted",
      checkpoint.provider,
      "network",
      true,
      checkpoint.taskId,
      "CAPTCHA_PROVIDER_CHECKPOINT_FAILED",
      checkpoint.dispatchState === "NOT_DISPATCHED" ? "NOT_DISPATCHED" : "AMBIGUOUS",
    );
  }
}

function captchaProviderErrorCode(message: string) {
  return message.match(/\b(?:ERROR|CAPTCHA)_[A-Z0-9_]+\b/i)?.[0]?.toUpperCase();
}

function safeCaptchaErrorMessage(value: string) {
  return value
    .replace(/\b(clientKey|key|password|proxyPassword)\s*[:=]\s*(["']?)([^\s&,;"'}]+)/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .slice(0, 240);
}

async function persistVisualCaptchaProviderFailure(
  input: CaptchaSolveInput,
  config: CaptchaConfig,
  failure: CaptchaProviderAttemptError,
): Promise<Pick<CaptchaProviderCheckpoint, "failureEvidenceRef" | "failureEvidenceHash"> | undefined> {
  if ((input.kind !== "visual_click_coordinates" && input.kind !== "image_grid_click") || !config.artifactsDir || failure.taskId === undefined || !failure.errorCode
    || failure.dispatchState === "NOT_DISPATCHED" || failure.classification === "solved") return undefined;
  try {
    const image = Buffer.from(normalizeImageBase64(input.imageBase64), "base64");
    if (image.length < 8 || !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return undefined;
    const imageHash = `sha256:${createHash("sha256").update(image).digest("hex")}` as const;
    const taskTextHash = `sha256:${createHash("sha256").update(input.task).update("\0").digest("hex")}` as const;
    const providerRequestId = String(failure.taskId);
    const evidenceId = createHash("sha256").update(JSON.stringify({
      artifactChallengeHash: input.artifactChallengeHash,
      artifactBindingHash: input.artifactBindingHash,
      imageHash,
      taskTextHash,
      provider: failure.provider,
      providerRequestId,
      classification: failure.classification,
      retryable: failure.retryable,
      errorCode: failure.errorCode,
      dispatchState: failure.dispatchState,
    })).digest("hex");
    const artifactRoot = await realpath(resolve(config.artifactsDir));
    const evidenceDirectory = `captcha-failure-${evidenceId}`;
    const evidenceDir = join(artifactRoot, evidenceDirectory);
    const imageFile = "challenge.png";
    const manifestFile = "manifest.json";
    const manifest = Object.freeze({
      schemaVersion: "captcha-provider-failure-evidence/v1",
      artifactKind: input.kind,
      artifactBindingHash: input.artifactBindingHash,
      artifactChallengeHash: input.artifactChallengeHash,
      ...(input.kind === "image_grid_click" ? { grid: input.grid } : { width: input.width, height: input.height }),
      task: input.task,
      taskTextHash,
      imageFile,
      imageHash,
      provider: failure.provider,
      providerRequestId,
      classification: failure.classification,
      retryable: failure.retryable,
      errorCode: failure.errorCode,
      dispatchState: failure.dispatchState,
    });
    const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
    const failureEvidenceHash = `sha256:${createHash("sha256").update(serialized).digest("hex")}` as const;
    await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
    const evidenceDirStat = await lstat(evidenceDir);
    if (!evidenceDirStat.isDirectory() || evidenceDirStat.isSymbolicLink()) return undefined;
    await chmod(evidenceDir, 0o700).catch(() => undefined);
    await writeProtectedArtifact(join(evidenceDir, imageFile), image);
    await writeProtectedArtifact(join(evidenceDir, manifestFile), serialized);
    return Object.freeze({
      failureEvidenceRef: `${evidenceDirectory}/${manifestFile}`,
      failureEvidenceHash,
    });
  } catch {
    // Evidence is diagnostic only and must not change provider settlement.
    return undefined;
  }
}

async function boundedVisualCaptchaProviderFailure(
  input: CaptchaSolveInput,
  config: CaptchaConfig,
  failure: CaptchaProviderAttemptError,
) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      persistVisualCaptchaProviderFailure(input, config, failure),
      new Promise<undefined>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, CAPTCHA_FAILURE_EVIDENCE_TIMEOUT_MS, undefined);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function writeProtectedArtifact(path: string, contents: string | Buffer) {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, contents, { mode: 0o600 });
    await rename(temporaryPath, path);
    await chmod(path, 0o600).catch(() => undefined);
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}

function emitCaptchaAttempt(config: CaptchaConfig, attempt: CaptchaAttemptTelemetry) {
  try {
    config.onAttempt?.(attempt);
  } catch {
    // Telemetry must never turn a provider result into a failed CAPTCHA solve.
  }
}

function validateCaptchaSolveInput(input: CaptchaSolveInput) {
  if (input.proxy) validateCaptchaProxy(input.proxy);
  if (input.cookies !== undefined) requireBoundedString(input.cookies, "cookies", 64_000, true);
  if (input.kind === "image_to_text") {
    requireBoundedString(input.imageBase64, "imageBase64", 12_000_000);
    return;
  }
  if (input.kind === "recaptcha_click") {
    requireBoundedString(input.imageBase64, "imageBase64", 12_000_000);
    requireBoundedString(input.task, "task", 256);
    if (!hasCompleteCaptchaInstructionTarget(input.task)) throw new Error("CAPTCHA instruction target is incomplete");
    if (input.taskDefinition !== undefined && !/^\/m\/[a-z0-9_]{2,96}$/iu.test(input.taskDefinition)) {
      throw new Error("taskDefinition is invalid");
    }
    if (!["3x3", "4x4"].includes(input.grid)) throw new Error("grid must be 3x3 or 4x4");
    if (input.websiteURL !== undefined) requireHttpUrl(input.websiteURL, "websiteURL");
    return;
  }
  if (input.kind === "image_grid_click") {
    requireBoundedString(input.imageBase64, "imageBase64", 12_000_000);
    requireBoundedString(input.task, "task", 256);
    if (!hasCompleteCaptchaInstructionTarget(input.task)) throw new Error("CAPTCHA instruction target is incomplete");
    const dimensions = parseImageGridDimensions(input.grid);
    if (!dimensions) throw new Error("grid must be a rectangular 2x2 through 6x6 grid");
    if (!["3x3", "4x4"].includes(input.grid)) validateImageGridCells(input.cells, dimensions.columns * dimensions.rows);
    if (input.websiteURL !== undefined) requireHttpUrl(input.websiteURL, "websiteURL");
    return;
  }
  if (input.kind === "visual_click_coordinates") {
    requireBoundedString(input.imageBase64, "imageBase64", 12_000_000);
    requireBoundedString(input.task, "task", 256);
    if (!hasCompleteCaptchaInstructionTarget(input.task)) throw new Error("CAPTCHA instruction target is incomplete");
    if (!Number.isSafeInteger(input.width) || !Number.isSafeInteger(input.height)
      || input.width < 1 || input.height < 1 || input.width > 8_192 || input.height > 8_192) {
      throw new Error("visual CAPTCHA dimensions must be positive bounded integers");
    }
    if (input.websiteURL !== undefined) requireHttpUrl(input.websiteURL, "websiteURL");
    for (const [name, value] of [["artifactBindingHash", input.artifactBindingHash], ["artifactChallengeHash", input.artifactChallengeHash]] as const) {
      if (value !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(value)) throw new Error(`${name} must be a sha256 digest`);
    }
    return;
  }
  requireHttpUrl(input.websiteURL, "websiteURL");

  if (isLegacyTokenCaptchaSolveInput(input)) {
    requireBoundedString(input.websiteKey, "websiteKey", 8_192);
    validateOptionalBrowserUserAgent(input.userAgent);
    if (input.isInvisible !== undefined && typeof input.isInvisible !== "boolean") {
      throw new Error("isInvisible must be a boolean");
    }
    if (input.recaptchaDataSValue !== undefined) {
      requireBoundedString(input.recaptchaDataSValue, "recaptchaDataSValue", 8_192);
    }
    if (input.action !== undefined) requireBoundedString(input.action, "action", 512);
    if (input.apiDomain !== undefined && (!input.kind.startsWith("recaptcha_")
      || !["google.com", "recaptcha.net"].includes(input.apiDomain))) {
      throw new Error("CAPTCHA_PROVIDER_INPUT_INVALID: unsupported reCAPTCHA apiDomain");
    }
    return;
  }
  if (input.kind === "cloudflare_challenge") {
    requireBoundedString(input.websiteKey, "websiteKey", 8_192);
    requireWindowsUserAgent(input.userAgent);
    if (input.cloudflareTaskType === "token") {
      requireBoundedString(input.pageAction, "pageAction", 512);
      requireBoundedString(input.pageData, "pageData", 2_000_000);
      requireBoundedString(input.data, "data", 2_000_000);
    } else {
      requireBoundedBase64(input.htmlPageBase64, "htmlPageBase64", 12_000_000);
      requireOwnProxy(input.proxy, input.kind);
    }
    return;
  }
  if (input.kind === "cloudflare_waiting_room") {
    requireBoundedString(input.websiteKey, "websiteKey", 8_192);
    requireWindowsUserAgent(input.userAgent);
    requireBoundedBase64(input.htmlPageBase64, "htmlPageBase64", 12_000_000);
    requireOwnProxy(input.proxy, input.kind);
    return;
  }
  if (input.kind === "geetest_v3") {
    requireBoundedString(input.gt, "gt", 8_192);
    requireBoundedString(input.challenge, "challenge", 32_768);
    validateOptionalWindowsUserAgent(input.userAgent);
    return;
  }
  if (input.kind === "geetest_v4") {
    requireBoundedString(input.gt, "gt", 8_192);
    validateOptionalWindowsUserAgent(input.userAgent);
    if (input.geetestGetLib !== undefined) requireBoundedString(input.geetestGetLib, "geetestGetLib", 1_000_000);
    if (input.initParameters && JSON.stringify(input.initParameters).length > 64_000) {
      throw new Error("initParameters exceeds the supported 64000 character limit");
    }
    return;
  }
  if (input.kind === "datadome") {
    requireHttpUrl(input.metadata.captchaUrl, "metadata.captchaUrl");
    const cookie = requireBoundedString(input.metadata.datadomeCookie, "metadata.datadomeCookie", 64_000);
    if (!/(?:^|;\s*)datadome=/.test(cookie)) throw new Error("DataDome CAPTCHA requires a datadome cookie");
    validateOptionalWindowsUserAgent(input.userAgent);
    requireOwnProxy(input.proxy, input.kind);
    return;
  }
  if (input.kind === "aws_waf") {
    validateOptionalWindowsUserAgent(input.userAgent);
    if (input.mode === "captcha") {
      requireBoundedString(input.websiteKey, "websiteKey", 64_000);
      requireHttpUrl(input.captchaScript, "captchaScript");
    } else {
      requireHttpUrl(input.challengeScript, "challengeScript");
      if (input.mode === "challenge") {
        requireBoundedString(input.websiteKey, "websiteKey", 64_000);
        requireBoundedString(input.context, "context", 2_000_000, true);
        requireBoundedString(input.iv, "iv", 64_000, true);
        if (input.captchaScript !== undefined) requireHttpUrl(input.captchaScript, "captchaScript");
      }
    }
    return;
  }
  if (input.kind === "funcaptcha") {
    requireBoundedString(input.websitePublicKey, "websitePublicKey", 8_192);
    validateOptionalWindowsUserAgent(input.userAgent);
    if (input.funcaptchaApiJSSubdomain !== undefined) {
      const subdomain = requireBoundedString(input.funcaptchaApiJSSubdomain, "funcaptchaApiJSSubdomain", 1_024);
      if (/[:/]/.test(subdomain)) throw new Error("funcaptchaApiJSSubdomain must be a hostname without scheme or path");
    }
    if (input.cookies !== undefined) requireBoundedString(input.cookies, "cookies", 64_000, true);
    if (input.data !== undefined) {
      const data = requireBoundedString(input.data, "data", 2_000_000);
      try {
        const parsed = JSON.parse(data) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      } catch {
        throw new Error("FunCaptcha data must be a JSON object string as required by the provider API");
      }
    }
  }
}

function requireBoundedString(value: string | undefined, field: string, maxLength: number, allowEmpty = false) {
  if (typeof value !== "string") throw new Error(`${field} is required`);
  const normalized = value.trim();
  if (!allowEmpty && !normalized) throw new Error(`${field} is required`);
  if (value.length > maxLength) throw new Error(`${field} exceeds the supported ${maxLength} character limit`);
  if (/[\u0000]/.test(value)) throw new Error(`${field} contains an unsupported null byte`);
  return value;
}

function requireHttpUrl(value: string | undefined, field: string) {
  const normalized = requireBoundedString(value, field, 8_192);
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(`${field} must be an absolute HTTP(S) URL`);
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`${field} must be an absolute HTTP(S) URL`);
  return normalized;
}

function requireBoundedBase64(value: string | undefined, field: string, maxLength: number) {
  const normalized = requireBoundedString(value, field, maxLength).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new Error(`${field} must be valid base64 without a data URL prefix`);
  }
  return normalized;
}

function validateCaptchaProxy(proxy: CaptchaProxy) {
  const protocol = proxy.protocol.trim().toLowerCase().replace(":", "");
  if (!["http", "https", "socks4", "socks5"].includes(protocol)) throw new Error("CAPTCHA proxy protocol is unsupported");
  requireBoundedString(proxy.host, "proxy.host", 1_024);
  if (!Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65_535) throw new Error("CAPTCHA proxy port is invalid");
  if (proxy.username !== undefined) requireBoundedString(proxy.username, "proxy.username", 8_192, true);
  if (proxy.password !== undefined) requireBoundedString(proxy.password, "proxy.password", 8_192, true);
}

function requireOwnProxy(proxy: CaptchaProxy | undefined, kind: CaptchaKind) {
  if (!proxy) throw new Error(`${kind} requires an own proxy according to the provider API contract`);
}

function requireWindowsUserAgent(userAgent: string | undefined) {
  const normalized = requireBoundedString(userAgent, "userAgent", 2_048);
  if (!/Windows NT/i.test(normalized)) throw new Error("userAgent must be a current Windows browser User-Agent for this provider task");
}

function validateOptionalWindowsUserAgent(userAgent: string | undefined) {
  if (userAgent !== undefined) requireWindowsUserAgent(userAgent);
}

function validateOptionalBrowserUserAgent(userAgent: string | undefined) {
  if (userAgent === undefined) return;
  const normalized = requireBoundedString(userAgent, "userAgent", 2_048);
  if (/[\r\n]/.test(normalized)) throw new Error("userAgent contains unsupported line breaks");
}

interface CaptchaBudgetProviderState {
  accountFingerprint?: string;
  baselineBalance: number;
  lastBalance: number;
  minimumBalance: number;
  observedSpend: number;
  startedAt: string;
  updatedAt: string;
}

interface CaptchaBudgetState {
  version: 1;
  maxPercent: number;
  safetyPercent: number;
  providers: Partial<Record<CaptchaProvider, CaptchaBudgetProviderState>>;
}

type BudgetLockWaiter = {
  state: "queued" | "active" | "released";
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
};

const budgetLockQueue: BudgetLockWaiter[] = [];
let budgetLockHeld = false;

async function runWithCaptchaBudget<T>(
  provider: CaptchaProvider,
  config: CaptchaConfig,
  deadlineAt: number,
  operation: () => Promise<T>
): Promise<T> {
  const maxPercent = config.captchaBudgetMaxPercent;
  if (!maxPercent) return operation();
  const statePath = config.captchaBudgetStatePath;
  if (!statePath) throw new Error("CAPTCHA budget is enabled but CAPTCHA_BUDGET_STATE_PATH is not configured");

  return withBudgetLock(async () => {
    const safetyPercent = Math.min(config.captchaBudgetSafetyPercent ?? 1, maxPercent);
    let before: number;
    try {
      before = await getProviderBalance(provider, config, remainingBudgetTimeout(deadlineAt));
    } catch (error) {
      const failure = classifyCaptchaProviderFailure(provider, error);
      throw new CaptchaProviderAttemptError(
        failure.message,
        provider,
        failure.classification,
        failure.retryable,
        failure.taskId,
        failure.errorCode,
        "NOT_DISPATCHED"
      );
    }
    const state = await readBudgetState(statePath, maxPercent, safetyPercent);
    const now = new Date().toISOString();
    const existing = state.providers[provider];
    const accountFingerprint = provider === "rucaptcha" ? createHash("sha256")
      .update(jsonProviderBaseUrl("rucaptcha", config)).update("\0").update(config.ruCaptchaApiKey ?? "").digest("hex") : undefined;
    if (before <= 0 || (accountFingerprint && existing && existing.accountFingerprint !== accountFingerprint)) {
      throw new CaptchaProviderAttemptError("CAPTCHA balance is empty or its budget belongs to a different account", provider,
        "budget_exhausted", false, undefined, before <= 0 ? "ERROR_ZERO_BALANCE" : "CAPTCHA_BUDGET_ACCOUNT_MISMATCH", "NOT_DISPATCHED");
    }
    const baselineBalance = existing?.baselineBalance ?? before;
    const minimumBalance = baselineBalance * (1 - maxPercent / 100);
    const safetyReserve = baselineBalance * (safetyPercent / 100);

    if (before - safetyReserve < minimumBalance - Number.EPSILON) {
      throw new CaptchaProviderAttemptError(
        `CAPTCHA budget limit reached for ${provider}; maximum spend is ${maxPercent}% of the recorded starting balance`,
        provider,
        "budget_exhausted",
        false,
        undefined,
        "CAPTCHA_BUDGET_EXHAUSTED",
        "NOT_DISPATCHED"
      );
    }

    state.maxPercent = maxPercent;
    state.safetyPercent = safetyPercent;
    state.providers[provider] = { ...budgetProviderState(existing, baselineBalance, before, minimumBalance, now),
      ...(accountFingerprint ? { accountFingerprint } : {}) };
    await writeBudgetState(statePath, state);

    try {
      return await operation();
    } finally {
      const after = await getProviderBalance(provider, config, remainingBudgetTimeout(deadlineAt)).catch(() => undefined);
      if (after !== undefined) {
        const updatedAt = new Date().toISOString();
        state.providers[provider] = budgetProviderState(state.providers[provider], baselineBalance, after, minimumBalance, updatedAt);
        await writeBudgetState(statePath, state).catch(() => undefined);
      }
    }
  }, deadlineAt, provider);
}

function budgetProviderState(
  existing: CaptchaBudgetProviderState | undefined,
  baselineBalance: number,
  currentBalance: number,
  minimumBalance: number,
  updatedAt: string
): CaptchaBudgetProviderState {
  return {
    baselineBalance,
    ...(existing?.accountFingerprint ? { accountFingerprint: existing.accountFingerprint } : {}),
    lastBalance: currentBalance,
    minimumBalance,
    observedSpend: Math.max(0, baselineBalance - currentBalance),
    startedAt: existing?.startedAt ?? updatedAt,
    updatedAt
  };
}

async function withBudgetLock<T>(operation: () => Promise<T>, deadlineAt: number, provider: CaptchaProvider): Promise<T> {
  const release = await acquireBudgetLock(deadlineAt, provider);
  try {
    return await operation();
  } finally {
    release();
  }
}

function acquireBudgetLock(deadlineAt: number, provider: CaptchaProvider): Promise<() => void> {
  return new Promise<() => void>((resolve, reject) => {
    const remaining = Math.floor(deadlineAt - Date.now());
    if (remaining <= 0) {
      reject(new CaptchaProviderAttemptError("CAPTCHA budget lock deadline exceeded", provider, "timeout", true, undefined, "CAPTCHA_BUDGET_LOCK_TIMEOUT", "NOT_DISPATCHED"));
      return;
    }
    const waiter: BudgetLockWaiter = { state: "queued", resolve, reject };
    waiter.timer = setTimeout(() => {
      if (waiter.state !== "queued") return;
      waiter.state = "released";
      const index = budgetLockQueue.indexOf(waiter);
      if (index >= 0) budgetLockQueue.splice(index, 1);
      reject(new CaptchaProviderAttemptError("CAPTCHA budget lock deadline exceeded", provider, "timeout", true, undefined, "CAPTCHA_BUDGET_LOCK_TIMEOUT", "NOT_DISPATCHED"));
    }, remaining);
    budgetLockQueue.push(waiter);
    pumpBudgetLock();
  });
}

function pumpBudgetLock() {
  if (budgetLockHeld) return;
  let waiter = budgetLockQueue.shift();
  while (waiter && waiter.state !== "queued") waiter = budgetLockQueue.shift();
  if (!waiter) return;
  budgetLockHeld = true;
  waiter.state = "active";
  if (waiter.timer) clearTimeout(waiter.timer);
  let released = false;
  waiter.resolve(() => {
    if (released) return;
    released = true;
    waiter.state = "released";
    budgetLockHeld = false;
    pumpBudgetLock();
  });
}

function remainingBudgetTimeout(deadlineAt: number) {
  return Math.max(1, Math.min(20_000, Math.floor(deadlineAt - Date.now())));
}

async function readBudgetState(path: string, maxPercent: number, safetyPercent: number): Promise<CaptchaBudgetState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as CaptchaBudgetState;
    if (parsed.version !== 1 || !parsed.providers || typeof parsed.providers !== "object") throw new Error("invalid CAPTCHA budget state");
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { version: 1, maxPercent, safetyPercent, providers: {} };
  }
}

async function writeBudgetState(path: string, state: CaptchaBudgetState) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, path);
  await chmod(path, 0o600).catch(() => undefined);
}

async function getProviderBalance(provider: CaptchaProvider, config: CaptchaConfig, timeoutMs = 20_000): Promise<number> {
  if (provider !== "capguru") {
    const clientKey = provider === "rucaptcha" ? config.ruCaptchaApiKey : config.capMonsterApiKey;
    if (!clientKey) throw new Error(`${provider} API key is not configured`);
    const baseUrl = jsonProviderBaseUrl(provider, config);
    const body = (await postJson(`${baseUrl}/getBalance`, { clientKey }, timeoutMs)) as {
      errorId?: number;
      errorCode?: string;
      errorDescription?: string;
      balance?: number;
    };
    if (provider === "rucaptcha") assertRuCaptchaResponse(body, "getBalance");
    else assertProviderOk(body, "CapMonster getBalance");
    if (typeof body.balance !== "number" || !Number.isFinite(body.balance) || body.balance < 0) throw new Error(`${provider} getBalance did not return a numeric balance`);
    return body.balance;
  }

  const key = config.capGuruApiKey;
  if (!key) throw new Error("CAPGURU_API_KEY is not configured");
  const baseUrl = normalizeBaseUrl(config.capGuruBaseUrl ?? "https://api2.cap.guru");
  const url = new URL(`${baseUrl}/res.php`);
  url.searchParams.set("key", key);
  url.searchParams.set("action", "getbalance");
  url.searchParams.set("json", "1");
  const text = await getText(url, timeoutMs);
  try {
    const body = JSON.parse(text) as { status?: number | string; request?: string | number; error_text?: string };
    if (body.status === 1 || body.status === "1") return numericBalance(body.request, "Cap.Guru getbalance");
    throw new Error(`Cap.Guru getbalance failed: ${body.error_text || body.request || "provider_error"}`);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return numericBalance(text.trim(), "Cap.Guru getbalance");
  }
}

function numericBalance(value: unknown, context: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${context} did not return a numeric balance`);
  return parsed;
}

function jsonProviderBaseUrl(provider: "capmonster" | "rucaptcha", config: CaptchaConfig) {
  return normalizeBaseUrl(provider === "rucaptcha"
    ? config.ruCaptchaBaseUrl ?? "https://api.rucaptcha.com"
    : config.capMonsterBaseUrl ?? "https://api.capmonster.cloud");
}

async function solveWithJsonProvider(input: CaptchaSolveInput, config: CaptchaConfig, provider: "capmonster" | "rucaptcha"): Promise<CaptchaSolveResult> {
  const clientKey = provider === "rucaptcha" ? config.ruCaptchaApiKey : config.capMonsterApiKey;
  if (!clientKey) throw new Error(`${provider} API key is not configured`);
  const baseUrl = jsonProviderBaseUrl(provider, config);
  // Validate provider-specific payload limits before recording a possible spend.
  let task: Record<string, unknown>;
  try {
    task = provider === "rucaptcha" ? buildRuCaptchaTask(input) : buildCapMonsterTask(input);
  } catch (error) {
    const failure = classifyCaptchaProviderFailure(provider, error);
    throw new CaptchaProviderAttemptError(failure.message, provider, failure.classification, false,
      undefined, failure.errorCode ?? "CAPTCHA_PROVIDER_INPUT_INVALID", "NOT_DISPATCHED");
  }
  await emitProviderCheckpoint(input, {
    provider,
    phase: "TASK_DISPATCH_STARTED",
    dispatchState: "AMBIGUOUS",
  });
  const createTimeoutMs = taskCreateTimeout(input, provider);
  const created = (await postJson(`${baseUrl}/createTask`, {
    clientKey,
    task,
  }, createTimeoutMs)) as { errorId?: number; errorCode?: string; errorDescription?: string; taskId?: number };

  try {
    if (provider === "rucaptcha") assertRuCaptchaResponse(created, "createTask");
    else assertProviderOk(created, "CapMonster createTask");
  } catch (error) {
    const contradictoryTaskId = providerTaskReceipt(created.taskId);
    if (contradictoryTaskId !== undefined) {
      throw withCaptchaTaskContext(provider, contradictoryTaskId, error);
    }
    if (provider === "rucaptcha" && (!isPlainRecord(created) || !Number.isSafeInteger(created.errorId) || Number(created.errorId) <= 0
      || typeof created.errorCode !== "string" || !/^ERROR_[A-Z0-9_]{1,100}$/u.test(created.errorCode))) throw error;
    throw taskNotCreatedFailure(provider, error);
  }
  if (!Number.isSafeInteger(created.taskId) || !created.taskId || created.taskId <= 0) throw new Error(`${provider} createTask did not return taskId`);
  const captureImageAttempt = provider === "rucaptcha" && (input.kind === "image_grid_click" || input.kind === "visual_click_coordinates" || input.kind === "recaptcha_click");
  if (captureImageAttempt) await persistCaptchaAttemptEvidence(config.artifactsDir, { provider, taskId: created.taskId }, {
    stage: "request", task,
    ...("artifactBindingHash" in input ? { bindingHash: input.artifactBindingHash } : {}),
    ...("artifactChallengeHash" in input ? { challengeHash: input.artifactChallengeHash } : {}),
  }, providerDeadlineAt(input));
  await emitProviderCheckpoint(input, {
    provider,
    phase: "TASK_CREATED",
    dispatchState: "CONFIRMED",
    taskId: created.taskId,
  });

  let cost: number | undefined;
  let solution: Record<string, unknown>;
  try {
    if (provider === "rucaptcha") await sleep(Math.min(2_000, Math.max(0, providerDeadlineAt(input) - Date.now())));
    let transientPollErrors = 0;
    solution = await pollUntilReady({
      deadlineAt: providerDeadlineAt(input),
      pollIntervalMs: provider === "rucaptcha" ? Math.max(5_000, input.pollIntervalMs ?? 5_000) : input.pollIntervalMs,
      poll: async (remainingMs) => {
        let raw: unknown;
        try {
          raw = await postJson(`${baseUrl}/getTaskResult`, { clientKey, taskId: created.taskId }, remainingMs);
        } catch (error) {
          const failure = classifyCaptchaProviderFailure(provider, error);
          // Only read-only polling is retried, never createTask. Keep the same task id.
          if (provider === "rucaptcha" && failure.retryable && transientPollErrors++ < 2) return null;
          throw error;
        }
        const body = raw as {
          errorId?: number;
          errorCode?: string;
          errorDescription?: string;
          status?: string;
          cost?: number | string;
          solution?: unknown;
        };
        if (provider === "rucaptcha") assertRuCaptchaResponse(body, "getTaskResult");
        else assertProviderOk(body, "CapMonster getTaskResult");
        if (body.status === "processing") return null;
        if (body.status !== "ready") {
          if (provider === "capmonster") return null;
          throw new Error("CAPTCHA_PROVIDER_RESPONSE_INVALID: unexpected task status");
        }
        if (!isPlainRecord(body.solution)) throw new Error(`${provider} task is ready without a solution object`);
        if (JSON.stringify(body.solution).length > 8_000_000) throw new Error(`${provider} solution exceeds the supported size limit`);
        if (captureImageAttempt) await persistCaptchaAttemptEvidence(config.artifactsDir, { provider, taskId: created.taskId! }, {
          stage: "provider", solution: body.solution, nativeCost: body.cost,
        }, providerDeadlineAt(input));
        // RuCaptcha's API docs do not identify the account currency. Never label
        // a native balance amount as USD; the durable ledger uses its reserved ceiling.
        cost = provider === "rucaptcha" ? undefined : optionalNonNegativeNumber(body.cost);
        return body.solution;
      }
    });
    return provider === "rucaptcha"
      ? parseRuCaptchaSolveResult(input, solution, created.taskId)
      : parseCapMonsterSolveResult(input, solution, created.taskId, cost);
  } catch (error) {
    throw withCaptchaTaskContext(provider, created.taskId, error);
  }
}

function assertRuCaptchaResponse(value: unknown, method: string) {
  if (!isPlainRecord(value) || !Number.isSafeInteger(value.errorId) || Number(value.errorId) < 0) {
    throw new Error(`CAPTCHA_PROVIDER_RESPONSE_INVALID: RuCaptcha ${method}`);
  }
  if (value.errorId !== 0) {
    // Only a bounded machine code is allowed out of the provider trust boundary.
    const code = typeof value.errorCode === "string" && /^ERROR_[A-Z0-9_]{1,100}$/u.test(value.errorCode)
      ? value.errorCode : "CAPTCHA_PROVIDER_REJECTED";
    throw new Error(`RuCaptcha ${method} failed: ${code}`);
  }
}

/** RuCaptcha v2 methods, not CapMonster task names or vendor guesses from tile count. */
export function buildRuCaptchaTask(input: CaptchaSolveInput): Record<string, unknown> {
  validateCaptchaSolveInput(input);
  const incompatibility = captchaProviderIncompatibilityReason("rucaptcha", input.kind);
  if (incompatibility) throw new Error(incompatibility);
  if (input.kind === "image_to_text") return { type: "ImageToTextTask", body: ruCaptchaImage(input.imageBase64!, 100_000, 600) };
  if (input.kind === "image_grid_click" || input.kind === "recaptcha_click") {
    const dimensions = parseImageGridDimensions(input.grid)!;
    const body = ruCaptchaImage(input.imageBase64, 600_000, 1_000);
    if (input.kind === "image_grid_click" && input.cells) {
      const image = Buffer.from(body, "base64");
      const cellWidth = image.readUInt32BE(16) / dimensions.columns;
      const cellHeight = image.readUInt32BE(20) / dimensions.rows;
      if (input.cells.length !== dimensions.rows * dimensions.columns || input.cells.some((cell, index) => {
        const x = index % dimensions.columns * cellWidth, y = Math.floor(index / dimensions.columns) * cellHeight;
        return cell.width < cellWidth * .9 || cell.height < cellHeight * .9
          || cell.x < x - 1 || cell.y < y - 1 || cell.x + cell.width > x + cellWidth + 1 || cell.y + cell.height > y + cellHeight + 1
          || Math.abs(cell.x + cell.width / 2 - x - cellWidth / 2) > cellWidth * .05
          || Math.abs(cell.y + cell.height / 2 - y - cellHeight / 2) > cellHeight * .05;
      })) throw new Error("CAPTCHA_PROVIDER_INPUT_INVALID: RuCaptcha GridTask requires a uniform raster bound to the submitted image");
    }
    return { type: "GridTask", body,
      rows: dimensions.rows, columns: dimensions.columns, comment: input.task,
      minClicks: 1, maxClicks: dimensions.rows * dimensions.columns };
  }
  if (input.kind === "visual_click_coordinates") {
    const body = ruCaptchaImage(input.imageBase64, 600_000, 1_000);
    const image = Buffer.from(body, "base64");
    if (image.readUInt32BE(16) !== input.width || image.readUInt32BE(20) !== input.height) {
      throw new Error("CAPTCHA_PROVIDER_INPUT_INVALID: coordinate bounds differ from the submitted image");
    }
    return { type: "CoordinatesTask", body,
      comment: input.task, minClicks: 1, maxClicks: 32 };
  }
  const browser = input.userAgent ? { userAgent: input.userAgent } : {};
  if (input.kind === "recaptcha_v3") {
    const minScore = input.minScore ?? 0.3;
    if (![0.3, 0.7, 0.9].includes(minScore)) throw new Error("CAPTCHA_PROVIDER_INPUT_INVALID: RuCaptcha minScore must be 0.3, 0.7 or 0.9");
    return { type: "RecaptchaV3TaskProxyless", websiteURL: input.websiteURL, websiteKey: input.websiteKey,
      minScore, ...(input.action ? { pageAction: input.action } : {}), ...(input.isEnterprise ? { isEnterprise: true } : {}),
      ...(input.apiDomain ? { apiDomain: input.apiDomain } : {}) };
  }
  // V3 is proxyless: the browser's HTTPS proxy is not a RuCaptcha task proxy.
  const proxy = ruCaptchaProxy(input.proxy);
  if (input.kind === "recaptcha_v2" || input.kind === "recaptcha_v2_enterprise" || input.kind === "turnstile") {
    const type = input.kind === "turnstile" ? "TurnstileTask" : input.kind === "recaptcha_v2_enterprise" ? "RecaptchaV2EnterpriseTask" : "RecaptchaV2Task";
    return { type: `${type}${input.proxy ? "" : "Proxyless"}`, websiteURL: input.websiteURL, websiteKey: input.websiteKey,
      ...proxy, ...browser,
      ...(input.kind === "turnstile" ? (input.action ? { action: input.action } : {}) : {
        ...(input.apiDomain ? { apiDomain: input.apiDomain } : {}),
        ...(input.cookies ? { cookies: input.cookies } : {}),
        ...(input.isInvisible !== undefined ? { isInvisible: input.isInvisible } : {}),
        ...(input.recaptchaDataSValue ? input.kind === "recaptcha_v2_enterprise"
          ? { enterprisePayload: { s: input.recaptchaDataSValue } } : { recaptchaDataSValue: input.recaptchaDataSValue } : {}),
      }),
    };
  }
  if (input.kind === "geetest_v3" || input.kind === "geetest_v4") {
    return { type: `GeeTestTask${input.proxy ? "" : "Proxyless"}`, websiteURL: input.websiteURL, ...proxy, ...browser,
      ...(input.kind === "geetest_v3" ? { gt: input.gt, challenge: input.challenge,
        ...(input.geetestApiServerSubdomain ? { geetestApiServerSubdomain: input.geetestApiServerSubdomain } : {}) }
        : { version: 4, initParameters: { ...input.initParameters, captcha_id: input.gt } }),
    };
  }
  if (input.kind === "funcaptcha") return { type: `FunCaptchaTask${input.proxy ? "" : "Proxyless"}`,
    websiteURL: input.websiteURL, websitePublicKey: input.websitePublicKey, ...proxy, ...browser,
    ...(input.data ? { data: input.data } : {}),
    ...(input.funcaptchaApiJSSubdomain ? { funcaptchaApiJSSubdomain: input.funcaptchaApiJSSubdomain } : {}),
  };
  throw new Error(`RuCaptcha ${input.kind} is unsupported by this adapter`);
}

function ruCaptchaProxy(proxy: CaptchaProxy | undefined) {
  if (!proxy) return {};
  const proxyType = proxy.protocol.toLowerCase().replace(":", "");
  if (!["http", "socks4", "socks5"].includes(proxyType)) throw new Error("CAPTCHA_PROVIDER_INPUT_INVALID: RuCaptcha proxy protocol is unsupported");
  return { proxyType, proxyAddress: proxy.host, proxyPort: proxy.port,
    ...(proxy.username ? { proxyLogin: proxy.username, proxyPassword: proxy.password ?? "" } : {}) };
}

function ruCaptchaImage(base64: string, maxBytes: number, maxDimension: number) {
  const normalized = normalizeImageBase64(base64);
  requireBoundedBase64(normalized, "imageBase64", Math.ceil(maxBytes / 3) * 4);
  const image = Buffer.from(normalized, "base64");
  // VeriFlow captures PNGs. Accepting other formats without checking dimensions
  // would advertise a payload contract we cannot validate.
  if (image.length < 24 || image.length > maxBytes
    || !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || image.readUInt32BE(16) < 1 || image.readUInt32BE(20) < 1
    || image.readUInt32BE(16) > maxDimension || image.readUInt32BE(20) > maxDimension) {
    throw new Error("CAPTCHA_PROVIDER_INPUT_INVALID: RuCaptcha requires a bounded PNG within the documented image limits");
  }
  return normalized;
}

function parseRuCaptchaSolveResult(input: CaptchaSolveInput, solution: Record<string, unknown>, taskId: number): CaptchaSolveResult {
  const base = { provider: "rucaptcha" as const, taskId };
  if (input.kind === "image_grid_click" || input.kind === "recaptcha_click") {
    const dimensions = parseImageGridDimensions(input.grid)!;
    const size = dimensions.rows * dimensions.columns;
    const indexes = solution.click;
    if (!Array.isArray(indexes) || !indexes.length || indexes.length > size
      || indexes.some((index) => !Number.isSafeInteger(index) || index < 1 || index > size)
      || new Set(indexes).size !== indexes.length) throw new Error("CAPTCHA_PROVIDER_RESPONSE_INVALID: RuCaptcha grid indexes");
    return { ...base, kind: input.kind, solution: { answer: Array.from({ length: size }, (_, index) => indexes.includes(index + 1)) } };
  }
  if (input.kind === "visual_click_coordinates") {
    const coordinates = solution.coordinates;
    if (!Array.isArray(coordinates) || !coordinates.length || coordinates.length > 32) throw new Error("CAPTCHA_PROVIDER_RESPONSE_INVALID: RuCaptcha coordinates");
    const points = coordinates.map((point) => {
      if (!isPlainRecord(point) || !Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)
        || Number(point.x) < 0 || Number(point.y) < 0 || Number(point.x) >= input.width || Number(point.y) >= input.height) {
        throw new Error("CAPTCHA_PROVIDER_RESPONSE_INVALID: RuCaptcha point outside submitted image");
      }
      return { x: Number(point.x), y: Number(point.y) };
    });
    if (new Set(points.map(({ x, y }) => `${x}:${y}`)).size !== points.length) throw new Error("CAPTCHA_PROVIDER_RESPONSE_INVALID: RuCaptcha duplicate point");
    return { ...base, kind: input.kind, solution: { points } };
  }
  // These documented solution shapes match the existing typed application seam.
  return { ...parseCapMonsterSolveResult(input, solution, taskId, undefined), provider: "rucaptcha" };
}

function parseCapMonsterSolveResult(
  input: CaptchaSolveInput,
  solution: Record<string, unknown>,
  taskId: number,
  cost: number | undefined
): CaptchaSolveResult {
  const base = { provider: "capmonster" as const, taskId, ...(cost === undefined ? {} : { cost }) };
  if (isLegacyTokenCaptchaSolveInput(input)) {
    const token = requiredSolutionString(solution.token ?? solution.gRecaptchaResponse, "token", 2_000_000);
    if (input.kind !== "recaptcha_v3") return { ...base, token };
    const userAgent = optionalSolutionString(solution.userAgent, "userAgent", 2_048);
    assertRecaptchaV3UserAgentParity(input.userAgent, userAgent);
    return { ...base, token, ...(userAgent === undefined ? {} : { userAgent }) };
  }
  if (input.kind === "image_to_text") {
    return { ...base, token: requiredSolutionString(solution.text, "text", 128) };
  }
  if (input.kind === "recaptcha_click") {
    const expected = input.grid === "3x3" ? 9 : 16;
    if (!Array.isArray(solution.answer) || solution.answer.length !== expected || solution.answer.some((value) => typeof value !== "boolean")) {
      throw new Error("CapMonster reCAPTCHA click solution has an invalid answer grid");
    }
    return { ...base, kind: input.kind, solution: { answer: [...solution.answer] as boolean[] } };
  }
  if (input.kind === "image_grid_click") {
    throw new Error(captchaProviderIncompatibilityReason("capmonster", input.kind)!);
  }
  if (input.kind === "visual_click_coordinates") {
    throw new Error(captchaProviderIncompatibilityReason("capmonster", input.kind)!);
  }
  if (input.kind === "cloudflare_challenge") {
    if (input.cloudflareTaskType === "token") {
      const token = requiredSolutionString(solution.token, "token", 2_000_000);
      const userAgent = optionalSolutionString(solution.userAgent, "userAgent", 2_048);
      return {
        ...base,
        kind: input.kind,
        token,
        solution: { cloudflareTaskType: "token", token, ...(userAgent === undefined ? {} : { userAgent }) }
      };
    }
    return {
      ...base,
      kind: input.kind,
      solution: {
        cloudflareTaskType: "cf_clearance",
        cf_clearance: requiredSolutionString(solution.cf_clearance, "cf_clearance", 256_000)
      }
    };
  }
  if (input.kind === "cloudflare_waiting_room") {
    return {
      ...base,
      kind: input.kind,
      solution: { cf_clearance: requiredSolutionString(solution.cf_clearance, "cf_clearance", 256_000) }
    };
  }
  if (input.kind === "geetest_v3") {
    return {
      ...base,
      kind: input.kind,
      solution: {
        challenge: requiredSolutionString(solution.challenge, "challenge", 256_000),
        validate: requiredSolutionString(solution.validate, "validate", 256_000),
        seccode: requiredSolutionString(solution.seccode, "seccode", 256_000)
      }
    };
  }
  if (input.kind === "geetest_v4") {
    return {
      ...base,
      kind: input.kind,
      solution: {
        captcha_id: requiredSolutionString(solution.captcha_id, "captcha_id", 256_000),
        lot_number: requiredSolutionString(solution.lot_number, "lot_number", 256_000),
        pass_token: requiredSolutionString(solution.pass_token, "pass_token", 2_000_000),
        gen_time: requiredSolutionString(solution.gen_time, "gen_time", 64_000),
        captcha_output: requiredSolutionString(solution.captcha_output, "captcha_output", 2_000_000)
      }
    };
  }
  if (input.kind === "datadome") {
    return { ...base, kind: input.kind, solution: { domains: parseDataDomeDomains(solution.domains) } };
  }
  if (input.kind === "aws_waf") {
    const userAgent = optionalSolutionString(solution.userAgent, "userAgent", 2_048);
    if (input.cookieSolution) {
      if (!isPlainRecord(solution.cookies)) throw new Error("CapMonster AWS WAF solution is missing cookies");
      return {
        ...base,
        kind: input.kind,
        solution: {
          cookies: { "aws-waf-token": requiredSolutionString(solution.cookies["aws-waf-token"], "aws-waf-token", 2_000_000) },
          ...(userAgent === undefined ? {} : { userAgent })
        }
      };
    }
    return {
      ...base,
      kind: input.kind,
      solution: {
        captcha_voucher: requiredSolutionString(solution.captcha_voucher, "captcha_voucher", 2_000_000),
        existing_token: requiredSolutionString(solution.existing_token, "existing_token", 2_000_000),
        ...(userAgent === undefined ? {} : { userAgent })
      }
    };
  }
  if (input.kind === "funcaptcha") {
    const token = requiredSolutionString(solution.token, "token", 2_000_000);
    const userAgent = optionalSolutionString(solution.userAgent, "userAgent", 2_048);
    return {
      ...base,
      kind: input.kind,
      token,
      solution: { token, ...(userAgent === undefined ? {} : { userAgent }) }
    };
  }
  return assertNeverCaptchaInput(input);
}

function assertRecaptchaV3UserAgentParity(browserUserAgent: string | undefined, providerUserAgent: string | undefined) {
  if (providerUserAgent === undefined) return;
  if (browserUserAgent === undefined) {
    throw new Error("CapMonster reCAPTCHA v3 returned a User-Agent but the current browser User-Agent was not supplied");
  }
  if (providerUserAgent !== browserUserAgent) {
    throw new Error("CapMonster reCAPTCHA v3 solution User-Agent does not match the current browser User-Agent");
  }
}

function parseDataDomeDomains(value: unknown): DataDomeSolveResult["solution"]["domains"] {
  if (!isPlainRecord(value)) throw new Error("CapMonster DataDome solution is missing domains");
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 128) throw new Error("CapMonster DataDome solution has an invalid domain count");
  const domains: DataDomeSolveResult["solution"]["domains"] = {};
  let hasDataDomeCookie = false;
  for (const [domain, rawState] of entries) {
    if (!domain || domain.length > 1_024 || !isPlainRecord(rawState) || !isPlainRecord(rawState.cookies)) {
      throw new Error("CapMonster DataDome solution contains an invalid domain entry");
    }
    const cookieEntries = Object.entries(rawState.cookies);
    if (cookieEntries.length === 0 || cookieEntries.length > 128) throw new Error("CapMonster DataDome solution has an invalid cookie count");
    const cookies: Record<string, string> = {};
    for (const [name, rawValue] of cookieEntries) {
      if (!name || name.length > 256) throw new Error("CapMonster DataDome solution contains an invalid cookie name");
      cookies[name] = requiredSolutionString(rawValue, `domains.${domain}.cookies.${name}`, 256_000);
      if (name.toLowerCase() === "datadome") hasDataDomeCookie = true;
    }
    const localStorage = parseOptionalStringRecord(rawState.localStorage, `domains.${domain}.localStorage`);
    domains[domain] = { cookies, localStorage };
  }
  if (!hasDataDomeCookie) throw new Error("CapMonster DataDome solution does not contain a datadome cookie");
  return domains;
}

function parseOptionalStringRecord(value: unknown, field: string): Record<string, string> | null {
  if (value === null || value === undefined) return null;
  if (!isPlainRecord(value)) throw new Error(`CapMonster solution ${field} has an invalid shape`);
  const entries = Object.entries(value);
  if (entries.length > 128) throw new Error(`CapMonster solution ${field} has too many entries`);
  return Object.fromEntries(entries.map(([key, rawValue]) => {
    if (!key || key.length > 1_024) throw new Error(`CapMonster solution ${field} contains an invalid key`);
    return [key, requiredSolutionString(rawValue, `${field}.${key}`, 256_000)];
  }));
}

function requiredSolutionString(value: unknown, field: string, maxLength: number) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || /[\u0000]/.test(value)) {
    throw new Error(`CapMonster solution field ${field} is missing or invalid`);
  }
  return value;
}

function optionalSolutionString(value: unknown, field: string, maxLength: number) {
  if (value === undefined || value === null) return undefined;
  return requiredSolutionString(value, field, maxLength);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalNonNegativeNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function buildCapMonsterTask(input: CaptchaSolveInput): Record<string, unknown> {
  validateCaptchaSolveInput(input);
  if (isLegacyTokenCaptchaSolveInput(input)) {
    const reason = captchaProviderIncompatibilityReason("capmonster", input.kind, { recaptchaApiDomain: input.apiDomain });
    if (reason) throw new Error(reason);
  }
  if (input.kind === "image_to_text") {
    return {
      type: "ImageToTextTask",
      body: normalizeImageBase64(input.imageBase64 ?? ""),
      recognizingThreshold: 70
    };
  }
  if (input.kind === "recaptcha_click") {
    return {
      type: "ComplexImageTask",
      class: "recaptcha",
      imagesBase64: [normalizeImageBase64(input.imageBase64)],
      metadata: {
        Grid: input.grid,
        ...(input.taskDefinition ? { TaskDefinition: input.taskDefinition } : { Task: input.task }),
      },
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      ...(input.websiteURL ? { websiteURL: input.websiteURL } : {}),
    };
  }
  if (input.kind === "image_grid_click") {
    throw new Error(captchaProviderIncompatibilityReason("capmonster", input.kind)!);
  }
  if (input.kind === "visual_click_coordinates") {
    throw new Error(captchaProviderIncompatibilityReason("capmonster", input.kind)!);
  }
  if (input.kind === "hcaptcha") {
    throw new Error(captchaProviderIncompatibilityReason("capmonster", input.kind)!);
  }
  if (isLegacyTokenCaptchaSolveInput(input)) {
    const legacyInput = input;
    const typeByKind: Record<Exclude<LegacyTokenCaptchaKind, "hcaptcha">, string> = {
      turnstile: "TurnstileTask",
      recaptcha_v2: legacyInput.proxy ? "RecaptchaV2Task" : "RecaptchaV2TaskProxyless",
      recaptcha_v2_enterprise: legacyInput.proxy
        ? "RecaptchaV2EnterpriseTask"
        : "RecaptchaV2EnterpriseTaskProxyless",
      recaptcha_v3: "RecaptchaV3TaskProxyless"
    };
    const task: Record<string, unknown> = {
      type: typeByKind[legacyInput.kind as Exclude<LegacyTokenCaptchaKind, "hcaptcha">],
      websiteURL: legacyInput.websiteURL,
      websiteKey: legacyInput.websiteKey
    };
    if (legacyInput.kind === "recaptcha_v3") {
      task.minScore = Math.min(0.9, Math.max(0.1, legacyInput.minScore ?? 0.3));
      task.pageAction = legacyInput.action ?? "verify";
      if (legacyInput.isEnterprise) task.isEnterprise = true;
    } else {
      if (legacyInput.kind === "turnstile" && legacyInput.action) task.pageAction = legacyInput.action;
      if (["recaptcha_v2", "recaptcha_v2_enterprise"].includes(legacyInput.kind)) {
        if (legacyInput.isInvisible !== undefined) task.isInvisible = legacyInput.isInvisible;
        if (legacyInput.recaptchaDataSValue) task.recaptchaDataSValue = legacyInput.recaptchaDataSValue;
      }
      addCapMonsterBrowserContext(task, legacyInput);
    }
    return task;
  }
  if (input.kind === "cloudflare_challenge") {
    const task: Record<string, unknown> = {
      type: "TurnstileTask",
      websiteURL: input.websiteURL,
      websiteKey: input.websiteKey,
      cloudflareTaskType: input.cloudflareTaskType,
      userAgent: input.userAgent
    };
    if (input.cloudflareTaskType === "token") {
      task.pageAction = input.pageAction;
      task.pageData = input.pageData;
      task.data = input.data;
    } else {
      task.htmlPageBase64 = input.htmlPageBase64;
    }
    addCapMonsterProxy(task, input.proxy);
    return task;
  }
  if (input.kind === "cloudflare_waiting_room") {
    const task: Record<string, unknown> = {
      type: "TurnstileTask",
      websiteURL: input.websiteURL,
      websiteKey: input.websiteKey,
      cloudflareTaskType: "wait_room",
      htmlPageBase64: input.htmlPageBase64,
      userAgent: input.userAgent
    };
    addCapMonsterProxy(task, input.proxy);
    return task;
  }
  if (input.kind === "geetest_v3" || input.kind === "geetest_v4") {
    const task: Record<string, unknown> = {
      type: "GeeTestTask",
      websiteURL: input.websiteURL,
      gt: input.gt,
      version: input.kind === "geetest_v3" ? 3 : 4
    };
    if (input.kind === "geetest_v3") task.challenge = input.challenge;
    if (input.geetestApiServerSubdomain) task.geetestApiServerSubdomain = input.geetestApiServerSubdomain;
    if (input.kind === "geetest_v4") {
      if (input.geetestGetLib) task.geetestGetLib = input.geetestGetLib;
      if (input.initParameters) task.initParameters = input.initParameters;
    }
    addCapMonsterBrowserContext(task, input);
    return task;
  }
  if (input.kind === "datadome") {
    const task: Record<string, unknown> = {
      type: "CustomTask",
      class: "DataDome",
      websiteURL: input.websiteURL,
      metadata: input.metadata
    };
    addCapMonsterBrowserContext(task, input);
    return task;
  }
  if (input.kind === "aws_waf") {
    const task: Record<string, unknown> = {
      type: "AmazonTask",
      websiteURL: input.websiteURL,
      cookieSolution: input.cookieSolution ?? false
    };
    if (input.mode === "captcha") {
      task.websiteKey = input.websiteKey;
      task.captchaScript = input.captchaScript;
    } else {
      task.challengeScript = input.challengeScript;
      task.context = input.mode === "challenge" ? input.context : "";
      task.iv = input.mode === "challenge" ? input.iv : "";
      if (input.mode === "challenge") {
        task.websiteKey = input.websiteKey;
        if (input.captchaScript) task.captchaScript = input.captchaScript;
      }
    }
    addCapMonsterBrowserContext(task, input);
    return task;
  }
  if (input.kind === "funcaptcha") {
    const task: Record<string, unknown> = {
      type: "FunCaptchaTask",
      websiteURL: input.websiteURL,
      websitePublicKey: input.websitePublicKey
    };
    if (input.data) task.data = input.data;
    if (input.funcaptchaApiJSSubdomain) task.funcaptchaApiJSSubdomain = input.funcaptchaApiJSSubdomain;
    if (input.cookies !== undefined) task.cookies = input.cookies;
    addCapMonsterBrowserContext(task, input);
    return task;
  }
  return assertNeverCaptchaInput(input);
}

function addCapMonsterBrowserContext(
  task: Record<string, unknown>,
  input: Pick<CaptchaRequestOptions, "userAgent" | "proxy" | "cookies">
) {
  if (input.userAgent) task.userAgent = input.userAgent;
  if (input.cookies) task.cookies = input.cookies;
  addCapMonsterProxy(task, input.proxy);
}

function addCapMonsterProxy(task: Record<string, unknown>, proxy: CaptchaProxy | undefined) {
  if (!proxy) return;
  task.proxyType = normalizeCapMonsterProxyType(proxy.protocol);
  task.proxyAddress = proxy.host;
  task.proxyPort = proxy.port;
  if (proxy.username !== undefined) task.proxyLogin = proxy.username;
  if (proxy.password !== undefined) task.proxyPassword = proxy.password;
}

function assertNeverCaptchaInput(input: never): never {
  throw new Error(`Unsupported CapMonster CAPTCHA kind: ${String((input as { kind?: unknown }).kind ?? "unknown")}`);
}

function normalizeCapMonsterProxyType(protocol: string) {
  const normalized = protocol.trim().toLowerCase().replace(":", "");
  return ["http", "https", "socks4", "socks5"].includes(normalized) ? normalized : "http";
}

async function solveWithCapGuru(input: CaptchaSolveInput, config: CaptchaConfig): Promise<CaptchaSolveResult> {
  const key = config.capGuruApiKey;
  if (!key) throw new Error("CAPGURU_API_KEY is not configured");
  const baseUrl = normalizeBaseUrl(config.capGuruBaseUrl ?? "https://api2.cap.guru");
  const createUrl = new URL(`${baseUrl}/in.php`);
  if (input.kind === "image_to_text") {
    const form = new URLSearchParams({
      key,
      method: "base64",
      body: normalizeImageBase64(input.imageBase64 ?? ""),
      json: "1",
      vernet: "2"
    });
    await emitProviderCheckpoint(input, { provider: "capguru", phase: "TASK_DISPATCH_STARTED", dispatchState: "AMBIGUOUS" });
    const createTimeoutMs = taskCreateTimeout(input, "capguru");
    const createdText = await postFormText(createUrl, form, createTimeoutMs);
    const created = parseCapGuruCreateResponse(createdText, "Cap.Guru in.php");
    const taskId = created.request;
    if (!taskId) throw new Error("Cap.Guru in.php did not return task id");
    await emitProviderCheckpoint(input, { provider: "capguru", phase: "TASK_CREATED", dispatchState: "CONFIRMED", taskId });
    const token = await pollCapGuruResult(baseUrl, key, taskId, input).catch((error) => {
      throw withCaptchaTaskContext("capguru", taskId, error);
    });
    return { provider: "capguru", token, taskId };
  }
  const incompatibility = captchaProviderIncompatibilityReason("capguru", input.kind, {
    recaptchaV3Enterprise: input.kind === "recaptcha_v3" && input.isEnterprise === true,
    ...(isLegacyTokenCaptchaSolveInput(input) ? { recaptchaApiDomain: input.apiDomain } : {}),
  });
  if (incompatibility) throw new Error(incompatibility);
  if (!isCapGuruTokenInput(input)) throw new Error("Cap.Guru CAPTCHA route is not implemented for this input type");
  createUrl.searchParams.set("key", key);
  createUrl.searchParams.set("method", "userrecaptcha");
  createUrl.searchParams.set("googlekey", input.websiteKey);
  createUrl.searchParams.set("pageurl", input.websiteURL);
  if (input.recaptchaDataSValue) createUrl.searchParams.set("data-s", input.recaptchaDataSValue);
  // Cap.Guru accepts proxy/userAgent as normal token API parameters. Forward
  // the exact Playwright session identity so IP/UA-bound tokens are not solved
  // in a different provider context.
  if (input.userAgent?.trim()) createUrl.searchParams.set("userAgent", input.userAgent);
  if (input.proxy) {
    createUrl.searchParams.set("proxy", capGuruProxy(input.proxy));
    createUrl.searchParams.set("proxytype", normalizeCapGuruProxyType(input.proxy.protocol));
  }
  if (input.kind === "recaptcha_v3") {
    createUrl.searchParams.set("version", "v3");
    createUrl.searchParams.set("min_score", String(Math.min(0.9, Math.max(0.1, input.minScore ?? 0.3))));
    if (input.action) createUrl.searchParams.set("action", input.action);
  }
  createUrl.searchParams.set("json", "1");

  await emitProviderCheckpoint(input, { provider: "capguru", phase: "TASK_DISPATCH_STARTED", dispatchState: "AMBIGUOUS" });
  const createTimeoutMs = taskCreateTimeout(input, "capguru");
  const createdText = await getText(createUrl, createTimeoutMs);
  const created = parseCapGuruCreateResponse(createdText, "Cap.Guru in.php");
  const taskId = created.request;
  if (!taskId) throw new Error("Cap.Guru in.php did not return task id");
  await emitProviderCheckpoint(input, { provider: "capguru", phase: "TASK_CREATED", dispatchState: "CONFIRMED", taskId });

  const token = await pollCapGuruResult(baseUrl, key, taskId, input).catch((error) => {
    throw withCaptchaTaskContext("capguru", taskId, error);
  });

  return { provider: "capguru", token, taskId };
}


function parseImageGridDimensions(grid: string) {
  const match = grid.match(/^([2-6])x([2-6])$/u);
  return match ? { columns: Number(match[1]), rows: Number(match[2]) } : null;
}

function validateImageGridCells(
  cells: ImageGridClickSolveInput["cells"],
  expected: number,
) {
  if (!cells || cells.length !== expected || cells.some((cell) =>
    ![cell.x, cell.y, cell.width, cell.height].every(Number.isFinite)
    || cell.x < 0 || cell.y < 0 || cell.width <= 0 || cell.height <= 0)) {
    throw new Error("non-standard image grid requires one valid box per cell");
  }
}

function isCapGuruTokenInput(input: CaptchaSolveInput): input is LegacyTokenCaptchaSolveInput {
  return ["recaptcha_v2", "recaptcha_v3"].includes(input.kind);
}

function isLegacyTokenCaptchaSolveInput(input: CaptchaSolveInput): input is LegacyTokenCaptchaSolveInput {
  return ["turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3", "hcaptcha"].includes(input.kind);
}

function capGuruProxy(proxy: NonNullable<CaptchaSolveInput["proxy"]>) {
  const credentials = proxy.username ? `${proxy.username}:${proxy.password ?? ""}@` : "";
  return `${credentials}${proxy.host}:${proxy.port}`;
}

function normalizeCapGuruProxyType(protocol: string) {
  const normalized = protocol.trim().toLowerCase().replace(":", "");
  return ["http", "https", "socks4", "socks5"].includes(normalized) ? normalized.toUpperCase() : "HTTP";
}

async function pollCapGuruResult(baseUrl: string, key: string, taskId: string, input: CaptchaSolveInput) {
  return pollUntilReady({
    deadlineAt: providerDeadlineAt(input),
    pollIntervalMs: input.pollIntervalMs,
    poll: async (remainingMs) => {
      const resultUrl = new URL(`${baseUrl}/res.php`);
      resultUrl.searchParams.set("key", key);
      resultUrl.searchParams.set("action", "get");
      resultUrl.searchParams.set("id", taskId);
      resultUrl.searchParams.set("json", "1");
      const body = parseCapGuruResponse(await getText(resultUrl, remainingMs), "Cap.Guru res.php");
      if (body.request === "CAPCHA_NOT_READY" || body.request === "CAPTCHA_NOT_READY") return null;
      return body.request;
    }
  });
}

async function pollUntilReady<T>(input: { poll: (remainingMs: number) => Promise<T | null>; timeoutMs?: number; deadlineAt?: number; pollIntervalMs?: number }) {
  const deadline = input.deadlineAt ?? Date.now() + (input.timeoutMs ?? 120_000);
  // CapMonster documents a minimum two-second status interval. Respecting it
  // avoids rate-limit blocks while preserving callers' longer intervals.
  const pollIntervalMs = Math.max(2_000, input.pollIntervalMs ?? 5_000);

  while (Date.now() < deadline) {
    const remainingMs = Math.max(1, deadline - Date.now());
    const token = await input.poll(remainingMs);
    if (token) return token;
    const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) await sleep(sleepMs);
  }

  throw new Error("CAPTCHA solve timed out");
}

function providerDeadlineAt(input: CaptchaSolveInput) {
  return input.providerDeadlineAt ?? Date.now() + (input.timeoutMs ?? 120_000);
}

function remainingProviderMs(input: CaptchaSolveInput, provider: CaptchaProvider) {
  const remaining = Math.floor(providerDeadlineAt(input) - Date.now());
  if (remaining <= 0) {
    throw new CaptchaProviderAttemptError(
      "CAPTCHA provider deadline elapsed before task dispatch",
      provider,
      "timeout",
      true,
      undefined,
      "CAPTCHA_PROVIDER_DISPATCH_TIMEOUT",
      "AMBIGUOUS",
    );
  }
  return remaining;
}

function taskCreateTimeout(input: CaptchaSolveInput, provider: CaptchaProvider) {
  try {
    return remainingProviderMs(input, provider);
  } catch (error) {
    throw taskNotCreatedFailure(provider, error);
  }
}

async function postJson(url: string, body: unknown, timeoutMs = 20_000) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(providerRequestTimeout(timeoutMs))
  });
  if (!response.ok) throw new Error(`CAPTCHA provider HTTP ${response.status}`);
  return response.json();
}

async function postFormText(url: URL, body: URLSearchParams, timeoutMs = 20_000) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(providerRequestTimeout(timeoutMs))
  });
  if (!response.ok) throw new Error(`CAPTCHA provider HTTP ${response.status}`);
  return response.text();
}

function normalizeImageBase64(input: string) {
  return input.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
}

async function getText(url: URL, timeoutMs = 20_000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(providerRequestTimeout(timeoutMs)) });
  if (!response.ok) throw new Error(`CAPTCHA provider HTTP ${response.status}`);
  return response.text();
}

function providerRequestTimeout(timeoutMs: number) {
  return Math.max(1, Math.min(20_000, Math.floor(timeoutMs)));
}

function withCaptchaTaskContext(provider: CaptchaProvider, taskId: string | number, error: unknown) {
  const failure = classifyCaptchaProviderFailure(provider, error);
  return new CaptchaProviderAttemptError(
    failure.message,
    provider,
    failure.classification,
    failure.retryable,
    taskId,
    failure.errorCode,
    failure.dispatchState,
  );
}

function taskNotCreatedFailure(provider: CaptchaProvider, error: unknown) {
  const failure = classifyCaptchaProviderFailure(provider, error);
  return new CaptchaProviderAttemptError(
    failure.message,
    provider,
    failure.classification,
    failure.retryable,
    undefined,
    failure.errorCode ?? "CAPTCHA_PROVIDER_TASK_NOT_CREATED",
    "AMBIGUOUS",
    true,
  );
}

function parseCapGuruCreateResponse(text: string, context: string) {
  const contradictoryTaskId = contradictoryCapGuruTaskReceipt(text);
  if (contradictoryTaskId !== undefined) {
    throw new CaptchaProviderAttemptError(
      `${context} returned both rejection and task receipt`,
      "capguru",
      "provider_rejected",
      false,
      contradictoryTaskId,
      "CAPTCHA_PROVIDER_CONTRADICTORY_RECEIPT",
      "AMBIGUOUS",
    );
  }
  try {
    return parseCapGuruResponse(text, context);
  } catch (error) {
    if (capGuruResponseProvesTaskNotCreated(text)) {
      throw taskNotCreatedFailure("capguru", error);
    }
    throw error;
  }
}

function capGuruResponseProvesTaskNotCreated(text: string) {
  const trimmed = text.trim();
  if (/^(?:ERROR|CAPTCHA)_[A-Z0-9_]+$/iu.test(trimmed)) return true;
  try {
    const body = JSON.parse(trimmed) as { status?: unknown };
    return body.status === 0 || body.status === "0";
  } catch {
    return false;
  }
}

function contradictoryCapGuruTaskReceipt(text: string) {
  try {
    const body = JSON.parse(text) as { status?: unknown; request?: unknown; taskId?: unknown };
    if (body.status !== 0 && body.status !== "0") return undefined;
    const explicitTaskId = providerTaskReceipt(body.taskId);
    if (explicitTaskId !== undefined) return explicitTaskId;
    if (typeof body.request === "string" && /^(?:ERROR|CAPTCHA)_[A-Z0-9_]+$/iu.test(body.request.trim())) return undefined;
    return providerTaskReceipt(body.request);
  } catch {
    return undefined;
  }
}

function providerTaskReceipt(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{1,160}$/u.test(trimmed) ? trimmed : undefined;
}

function parseCapGuruResponse(text: string, context: string): { request: string } {
  try {
    const body = JSON.parse(text) as { status?: number | string; request?: string; error_text?: string };
    if (body.status === 1 || body.status === "1") return { request: String(body.request ?? "") };
    if (body.request === "CAPCHA_NOT_READY" || body.request === "CAPTCHA_NOT_READY") return { request: body.request };
    throw new Error(`${context} failed: ${body.error_text || body.request || "provider_error"}`);
  } catch (error) {
    if (error instanceof SyntaxError) {
      const trimmed = text.trim();
      if (trimmed.startsWith("OK|")) return { request: trimmed.slice(3) };
      if (trimmed === "CAPCHA_NOT_READY" || trimmed === "CAPTCHA_NOT_READY") return { request: trimmed };
      throw new Error(`${context} failed: ${trimmed.slice(0, 120) || "invalid_response"}`);
    }
    throw error;
  }
}

function assertProviderOk(body: { errorId?: number; errorCode?: string; errorDescription?: string }, context: string) {
  if (body.errorId && body.errorId !== 0) {
    throw new Error(`${context} failed: ${body.errorCode || body.errorDescription || "provider_error"}`);
  }
}

function normalizeBaseUrl(input: string) {
  return input.replace(/\/$/, "");
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
