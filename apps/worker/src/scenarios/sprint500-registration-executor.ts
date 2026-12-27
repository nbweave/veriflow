import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type Response
} from "playwright";
import { closeBrowserWithDeadline, closeContextWithDeadline } from "./sprint500-browser-close";
import {
  solveCaptcha,
  type CaptchaConfig,
  type CaptchaProxy,
  type LegacyCaptchaSolveResult
} from "../captcha-client";
import {
  advanceSprint500RegistrationIdentityStep,
  liveRegistrationFeedbackMessages,
  liveRegistrationValidityIssues,
  openFreshSprint500RegistrationSurface,
  repairSprint500RuntimeRegistrationMap,
  type Sprint500RuntimeRegistrationRepair
} from "./sprint500-runtime-registration-repair";

export type Sprint500RegistrationFieldSource = "detected" | "heuristic" | "manual" | string;
export type Sprint500RegistrationFieldInputMode = "sequential" | "fill" | "select" | "check";

export interface Sprint500RegistrationField {
  selector: string;
  kind?: string;
  source: Sprint500RegistrationFieldSource;
  optional?: boolean;
  active?: boolean;
  inputMode?: Sprint500RegistrationFieldInputMode;
}

export interface Sprint500RegistrationAdditionalField extends Sprint500RegistrationField {
  name?: string;
  value?: string;
  valueSource?: "literal" | "session_email" | "session_username" | "session_password" | string;
}

export interface Sprint500RegistrationCheckbox {
  selector: string;
  source?: Sprint500RegistrationFieldSource;
  optional?: boolean;
  active?: boolean;
  evidence?: string[];
}

export interface Sprint500RegistrationSubmit {
  selector: string;
  source?: Sprint500RegistrationFieldSource;
  evidence?: string[];
  waitAfterSubmit?: "strict" | "settle";
}

export interface Sprint500PostRegistrationLoginMap {
  loginUrl: string;
  fields: {
    email?: Sprint500RegistrationField;
    password?: Sprint500RegistrationField;
    username?: Sprint500RegistrationField;
  };
  submit: Sprint500RegistrationSubmit;
  successMarkers?: string[];
}

export interface Sprint500RegistrationMap {
  version?: number;
  mode: "registration";
  registrationUrl: string;
  fields: {
    email?: Sprint500RegistrationField;
    password?: Sprint500RegistrationField;
    passwordConfirmation?: Sprint500RegistrationField;
    username?: Sprint500RegistrationField;
  };
  submit: Sprint500RegistrationSubmit;
  additionalFields?: Sprint500RegistrationAdditionalField[];
  requiredCheckboxes?: Sprint500RegistrationCheckbox[];
  blockers?: Array<{ type?: string; message?: string } | string>;
  captcha?: Sprint500RegistrationCaptchaContract;
  genericExactRegistration?: Record<string, unknown>;
  postRegistrationLoginMap?: Sprint500PostRegistrationLoginMap;
}

export interface Sprint500ReadyNoCaptchaCandidate {
  domain?: string;
  requiresProxy?: boolean;
  admissionStatus?: "ready_no_captcha" | "ready_with_captcha" | string;
  registrationMap: Sprint500RegistrationMap;
  capabilities?: {
    registrationFormDetected?: boolean;
    captchaDetected?: boolean;
    botChallengeDetected?: boolean;
    unsupportedRequiredFieldDetected?: boolean;
  };
  registrationRepair?: {
    mode: "auto";
    action: "technical_retry" | "map_refresh" | "recovery_only" | "provider_canary";
    source: "stored_decision" | "legacy_inference" | "resource_failure";
  };
}

export type Sprint500SupportedCaptchaKind =
  | "turnstile"
  | "recaptcha_v2"
  | "recaptcha_v2_enterprise"
  | "recaptcha_v3"
  | "hcaptcha";

export interface Sprint500RegistrationCaptchaContract {
  kind?: Sprint500SupportedCaptchaKind | "recaptcha" | "recaptcha_v2_enterprise" | "hcaptcha" | string;
  type?: Sprint500SupportedCaptchaKind | "recaptcha" | "hcaptcha" | string;
  captchaType?: Sprint500SupportedCaptchaKind | "recaptcha" | "hcaptcha" | string;
  source?: string;
  siteKey?: string;
  websiteKey?: string;
  siteKeySelector?: string;
  responseSelector: string;
  scopeSelector?: string;
  action?: string;
  minScore?: number;
  isEnterprise?: boolean;
}

export interface Sprint500RegistrationSession {
  email: string;
  password: string;
  username?: string;
  credentialStatus?: "allocated" | "submitted" | "confirmed";
  reusedExistingCredential?: boolean;
  recovery?: {
    previousAttemptAt: string;
    previousSubmitAttempted?: boolean;
  };
}

export interface Sprint500RegistrationProxy {
  server: string;
  username?: string;
  password?: string;
}

export interface Sprint500RegistrationResult {
  success: boolean;
  error: string | null;
  registrationUrl: string;
  currentUrl: string | null;
  durationMs: number;
  filledFields: string[];
  checkedCheckboxes: string[];
  successSignal:
    | "success_marker"
    | "post_submit_login_verified"
    | "email_activation_verified"
    | "email_activation_login_verified"
    | "password_reset_login_verified"
    | null;
  warnings: string[];
  captcha: Sprint500RegistrationCaptchaReceipt | null;
  emailActivation: Sprint500EmailActivationReceipt | null;
  accountRecovery?: Sprint500AccountRecoveryReceipt | null;
  errorArtifact: Sprint500RegistrationErrorArtifactReceipt | null;
  submitAttempted?: boolean;
  runtimeLearning?: Sprint500RegistrationRuntimeLearning | null;
}

export interface Sprint500RegistrationRuntimeLearning {
  version: 1;
  observedAt: string;
  observedUrl: string | null;
  confidence: "high" | "partial";
  registrationMap: Sprint500RegistrationMap | null;
  captchaDetectedKind: string | null;
  unresolvedRequiredControls: string[];
}

export interface Sprint500RegistrationCaptchaReceipt {
  kind: Sprint500SupportedCaptchaKind;
  provider: string;
  taskId?: string | number;
  responseSelector: string;
  applied: true;
}

export interface Sprint500RegistrationExecutorOptions {
  headless?: boolean;
  timeoutMs?: number;
  navigationTimeoutMs?: number;
  typingDelayMs?: number;
  successTimeoutMs?: number;
  successMarkers?: string[];
  emailConfirmationMarkers?: string[];
  emailActivationTimeoutMs?: number;
  emailActivationPollIntervalMs?: number;
  captchaTimeoutMs?: number;
  emailActivationBridge?: Sprint500EmailActivationBridge;
  errorArtifactsEnabled?: boolean;
  errorArtifactsDir?: string;
  errorArtifactTimeoutMs?: number;
  captchaConfig?: CaptchaConfig;
  captchaSolver?: Sprint500CaptchaSolver;
  existingAccountRecoveryEnabled?: boolean;
  existingAccountRecoveryDiscoveryEnabled?: boolean;
  createPage?: (proxy: Sprint500RegistrationProxy | null) => Promise<Sprint500RegistrationPageLease>;
}

export interface Sprint500EmailActivationMetadata {
  candidateId?: string | null;
  siteId?: string | null;
  emailAccountId?: string | null;
  domain?: string | null;
}

export interface Sprint500EmailActivationPollRequest extends Sprint500EmailActivationMetadata {
  submittedAt: string;
  purpose?: "activation" | "password_reset";
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface Sprint500EmailActivationPollResult {
  found: boolean;
  activationUrl?: string;
  activationUrls?: string[];
  activationUrlHost?: string;
  receivedAt?: string | null;
  subject?: string | null;
  mailbox?: string;
  reason?: string;
  attempts?: number;
  mailboxesChecked?: number;
}

export interface Sprint500EmailActivationBridge {
  pollActivationLink(input: Sprint500EmailActivationPollRequest): Promise<Sprint500EmailActivationPollResult>;
}

export interface Sprint500EmailActivationReceipt {
  required: boolean;
  attempted: boolean;
  found: boolean;
  activated: boolean;
  marker: string | null;
  activationUrlHost?: string;
  currentUrl?: string | null;
  receivedAt?: string | null;
  mailbox?: string;
  reason?: string;
  attempts?: number;
  mailboxesChecked?: number;
}

export interface Sprint500AccountRecoveryReceipt {
  attempted: true;
  outcome:
    | "login_verified"
    | "activation_login_verified"
    | "password_reset_login_verified"
    | "account_absent"
    | "activation_verified_login_unavailable"
    | "inconclusive";
  freshRegistrationAllowed: boolean;
  activationAttempted: boolean;
  passwordResetAttempted: boolean;
  passwordResetCaptchaAttempted?: boolean;
  passwordResetCaptchaSolved?: boolean;
  passwordResetCaptchaKind?: Sprint500SupportedCaptchaKind | "unknown_captcha";
  accountAbsentEvidence?: string;
  reason?: string;
  evidenceTrace?: string[];
}

export interface Sprint500RegistrationErrorArtifactReceipt {
  capturedAt: string;
  domain: string | null;
  currentUrl: string | null;
  screenshotPath?: string;
  htmlPath?: string;
  diagnosticsPath?: string;
  formErrorMessages: string[];
  visibleTextExcerpt?: string;
  captureErrors?: string[];
}

export interface Sprint500CaptchaSolveRequest {
  kind: Sprint500SupportedCaptchaKind;
  websiteURL: string;
  websiteKey: string;
  responseSelector: string;
  action?: string;
  minScore?: number;
  isEnterprise?: boolean;
  isInvisible?: boolean;
  recaptchaDataSValue?: string;
  proxy?: CaptchaProxy;
  userAgent?: string;
  cookies?: string;
  timeoutMs?: number;
}

export type Sprint500CaptchaSolver = (
  request: Sprint500CaptchaSolveRequest,
  config: CaptchaConfig
) => Promise<Pick<LegacyCaptchaSolveResult, "token" | "provider" | "taskId">>;

export interface Sprint500RegistrationPageLease {
  page: Page;
  close: () => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_NAVIGATION_TIMEOUT_MS = 45_000;
const DEFAULT_TYPING_DELAY_MS = 75;
const DEFAULT_SUCCESS_TIMEOUT_MS = 12_000;
const DEFAULT_SUCCESS_MARKERS = [
  "text=/registration successful|account (?:was |has been )?created|profile created|thank you for registering|welcome to your (?:new )?account/i",
  "text=/регистрац(?:ия|ии).*успеш/i"
];
const DEFAULT_EMAIL_CONFIRMATION_MARKERS = [
  "text=/verify your email|confirm your email|confirmation email|activation link|check your email|check your inbox|email has been sent/i",
  "text=/подтвердите.*почт|проверьте.*почт|письм(?:о|а).*подтвержд|ссылк(?:а|у).*активац/i"
];
const REGISTRATION_IGNORABLE_PLACEMENT_BLOCKERS = new Set(["missing_description", "missing_link"]);

/**
 * Isolated Sprint 500 registration executor for the `ready_no_captcha` lane.
 *
 * Normal candidates accept only `source: "detected"` selectors. An explicit
 * automatic-repair candidate may carry inert placeholder selectors, but the
 * live page must replace every required control during read-only DOM repair
 * before this module fills a field or can create an external account.
 */
export async function runSprint500ReadyNoCaptchaRegistration(
  candidate: Sprint500ReadyNoCaptchaCandidate,
  input: {
    proxy?: Sprint500RegistrationProxy | null;
    session: Sprint500RegistrationSession;
    emailActivation?: Sprint500EmailActivationMetadata | null;
  },
  options: Sprint500RegistrationExecutorOptions = {}
): Promise<Sprint500RegistrationResult> {
  const startedAt = Date.now();
  const filledFields: string[] = [];
  const checkedCheckboxes: string[] = [];
  const warnings: string[] = [];
  let captchaReceipt: Sprint500RegistrationCaptchaReceipt | null = null;
  let lease: Sprint500RegistrationPageLease | null = null;
  let registrationUrl = "";
  let currentUrl: string | null = null;
  let emailActivationReceipt: Sprint500EmailActivationReceipt | null = null;
  let accountRecoveryReceipt: Sprint500AccountRecoveryReceipt | null = null;
  let errorArtifact: Sprint500RegistrationErrorArtifactReceipt | null = null;
  let submitAttempted = false;
  let runtimeLearning: Sprint500RegistrationRuntimeLearning | null = null;

  try {
    const normalized = validateReadyNoCaptchaCandidate(candidate, input.session);
    registrationUrl = normalized.registrationUrl;
    if (candidate.registrationRepair) {
      warnings.push(
        `Automatic registration repair: ${candidate.registrationRepair.action} (${candidate.registrationRepair.source}).`
      );
    }

    lease = await (options.createPage ?? createDefaultPageLease)(input.proxy ?? null, options);
    const { page } = lease;
    page.setDefaultTimeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS);
    await installSprint500CaptchaRenderCapture(page);

    await gotoSprint500RegistrationSurface(
      page,
      registrationUrl,
      options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      warnings
    );
    assertSprint500RegistrationDestination(page.url(), candidate);
    await dismissSprint500CookieConsent(page, warnings);

    const accountRecoveryRequired = input.session.reusedExistingCredential === true &&
      (
        input.session.credentialStatus !== "allocated" ||
        candidate.registrationRepair?.action === "recovery_only"
      );
    if (input.session.reusedExistingCredential === true && !accountRecoveryRequired) {
      warnings.push("Stored credentials are allocated only; a fresh registration attempt is allowed without recovery.");
    }
    if (accountRecoveryRequired) {
      if (options.existingAccountRecoveryEnabled !== true) {
        throw new Error("existing_account_recovery_disabled: enable the guarded recovery canary before retrying a prior credential");
      }
      const recovery = await recoverSprint500ExistingAccount(page, {
        candidate,
        session: input.session,
        activation: input.emailActivation,
        proxy: input.proxy ?? null,
        registrationUrl,
        options,
        warnings
      });
      accountRecoveryReceipt = recovery.receipt;
      emailActivationReceipt = recovery.emailActivationReceipt;
      captchaReceipt = recovery.captchaReceipt;
      if (recovery.verified) {
        currentUrl = page.url();
        warnings.push("Reused quarantined credential was recovered before registration; duplicate submit was skipped.");
        return {
          success: true,
          error: null,
          registrationUrl,
          currentUrl,
          durationMs: Date.now() - startedAt,
          filledFields,
          checkedCheckboxes,
          successSignal: recovery.successSignal,
          warnings,
          captcha: captchaReceipt,
          emailActivation: emailActivationReceipt,
          accountRecovery: accountRecoveryReceipt,
          errorArtifact,
          submitAttempted,
          runtimeLearning
        };
      }
      if (!recovery.receipt.freshRegistrationAllowed) {
        throw new Sprint500AccountRecoveryError(
          `existing_account_recovery_inconclusive: ${recovery.receipt.reason ?? "existing account could not be safely recovered"}`,
          recovery.receipt,
          recovery.emailActivationReceipt
        );
      }
      warnings.push(
        `The site explicitly reported that the previous account does not exist (${recovery.receipt.accountAbsentEvidence ?? "account_absent"}); one fresh registration is allowed.`
      );
      await gotoSprint500RegistrationSurface(
        page,
        registrationUrl,
        options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
        warnings
      );
      await dismissSprint500CookieConsent(page, warnings);
    }

    let runtimeRepair = await repairSprint500RuntimeRegistrationMap(page, normalized.map, warnings);
    if (runtimeRepairNeedsFreshSurface(runtimeRepair.unresolvedRequiredControls)) {
      const opened = await openFreshSprint500RegistrationSurface(page, warnings, normalized.map);
      if (opened) runtimeRepair = await repairSprint500RuntimeRegistrationMap(page, normalized.map, warnings);
    }
    for (let step = 0; step < 2; step += 1) {
      const needsIdentityStep = runtimeRepair.unresolvedRequiredControls.some((reason) =>
        reason === "registration_form_not_found" ||
        reason === "registration_password_not_found" ||
        reason === "registration_submit_not_found"
      );
      if (!needsIdentityStep) break;
      const advanced = await advanceSprint500RegistrationIdentityStep(page, input.session, warnings);
      if (!advanced) break;
      runtimeRepair = await repairSprint500RuntimeRegistrationMap(page, normalized.map, warnings);
    }
    let runtimeMap = runtimeRepair.map;
    runtimeLearning = buildRuntimeRegistrationLearning(candidate, runtimeRepair, page.url());
    if (runtimeRepair.unresolvedRequiredControls.length) {
      throw new Error(
        `registration_form_invalid: unsupported required controls: ${runtimeRepair.unresolvedRequiredControls.join(", ")}`
      );
    }

    await typeDetectedField(page, "email", runtimeMap.fields.email, input.session.email, {
      filledFields,
      typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
      warnings
    });
    await typeDetectedField(page, "password", runtimeMap.fields.password, input.session.password, {
      filledFields,
      typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
      warnings
    });
    await typeDetectedField(page, "username", runtimeMap.fields.username, input.session.username, {
      filledFields,
      typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
      warnings
    });
    await typeDetectedField(page, "passwordConfirmation", runtimeMap.fields.passwordConfirmation, input.session.password, {
      filledFields,
      typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
      warnings
    });
    for (const field of runtimeMap.additionalFields ?? []) {
      await typeDetectedAdditionalField(page, field, {
        filledFields,
        typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
        session: input.session,
        warnings
      });
    }

    await page.waitForTimeout(250);
    const initialRuntimeMap = runtimeMap;
    const refreshedRepair = await repairSprint500RuntimeRegistrationMap(page, runtimeMap, warnings);
    runtimeRepair = refreshedRepair;
    runtimeMap = refreshedRepair.map;
    runtimeLearning = buildRuntimeRegistrationLearning(candidate, refreshedRepair, page.url());
    if (runtimeRepair.unresolvedRequiredControls.length) {
      throw new Error(
        `registration_form_invalid: unsupported required controls: ${runtimeRepair.unresolvedRequiredControls.join(", ")}`
      );
    }
    await refillSprint500RegistrationValues(page, initialRuntimeMap, runtimeMap, input.session, {
      filledFields,
      typingDelayMs: options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS,
      warnings
    });

    for (const checkbox of runtimeMap.requiredCheckboxes ?? []) {
      const checked = await checkDetectedCheckboxIfVisible(page, checkbox, warnings);
      if (checked && !checkedCheckboxes.includes(checkbox.selector)) checkedCheckboxes.push(checkbox.selector);
    }

    const runtimeCaptcha = normalizeSprint500CaptchaContract(runtimeMap);
    if (!runtimeCaptcha && runtimeRepair.captchaDetectedKind) {
      throw new Error(`runtime_captcha_detected:${runtimeRepair.captchaDetectedKind}: exact sitekey/response contract is unavailable`);
    }
    if (runtimeCaptcha) {
      captchaReceipt = await solveAndInjectCaptcha(page, runtimeCaptcha, {
        registrationUrl: page.url(),
        proxy: input.proxy ?? null,
        config: options.captchaConfig,
        solver: options.captchaSolver,
        timeoutMs: options.captchaTimeoutMs ?? 120_000
      });
    }

    await refillSprint500RegistrationValues(page, runtimeMap, runtimeMap, input.session, {
      filledFields,
      typingDelayMs: 0,
      warnings
    });
    const validityIssues = await liveRegistrationValidityIssues(page, runtimeMap.submit.selector);
    if (validityIssues.length) {
      throw new Error(`registration_form_invalid: ${validityIssues.join("; ")}`);
    }
    if (await verifyPostSubmitAuthenticatedSurface(page, runtimeMap, warnings)) {
      currentUrl = page.url();
      warnings.push("Registration page became authenticated before an explicit submit; duplicate submission was skipped.");
      return {
        success: true,
        error: null,
        registrationUrl,
        currentUrl,
        durationMs: Date.now() - startedAt,
        filledFields,
        checkedCheckboxes,
        successSignal: "post_submit_login_verified",
        warnings,
        captcha: captchaReceipt,
        emailActivation: emailActivationReceipt,
        errorArtifact,
        submitAttempted,
        runtimeLearning
      };
    }

    const submitWaitMode = runtimeMap.submit.waitAfterSubmit ?? "strict";
    const beforeSubmitUrl = page.url();
    const authenticationBaseline = await captureSprint500AuthenticationState(page);
    const submittedAt = new Date().toISOString();
    const urlChanged = submitWaitMode === "strict"
      ? waitForUrlChange(page, beforeSubmitUrl, options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS)
      : Promise.resolve(false);
    const networkIdle = submitWaitMode === "strict"
      ? page.waitForLoadState("networkidle", {
        timeout: options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS
      }).then(() => true, () => false)
      : Promise.resolve(false);

    submitAttempted = true;
    await clickDetectedSubmit(page, runtimeMap.submit, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, warnings);

    const [strictChanged] = await Promise.all([urlChanged, networkIdle]);
    await page.waitForTimeout(submitWaitMode === "settle" ? 2_000 : 1_000);
    currentUrl = page.url();
    const changed = submitWaitMode === "settle" ? currentUrl !== beforeSubmitUrl : strictChanged;

    const captchaFailure = await visibleRuntimeCaptchaFailure(page);
    if (captchaFailure) {
      throw new Error(`runtime_captcha_detected:${captchaFailure}: registration response requires CAPTCHA handling`);
    }
    const failureMarker = await firstVisibleRegistrationFailureMarker(page);
    if (failureMarker) {
      if (
        /already (?:exists|registered|taken)|email.*(?:exists|registered)|username.*(?:exists|taken)/i.test(failureMarker) &&
        await verifyDynamicPostRegistrationLogin(page, candidate, input.session, options, warnings)
      ) {
        currentUrl = page.url();
        warnings.push("An existing account was reconciled by a fresh same-site login; duplicate registration was not attempted.");
        return {
          success: true,
          error: null,
          registrationUrl,
          currentUrl,
          durationMs: Date.now() - startedAt,
          filledFields,
          checkedCheckboxes,
          successSignal: "post_submit_login_verified",
          warnings,
          captcha: captchaReceipt,
          emailActivation: emailActivationReceipt,
          errorArtifact,
          submitAttempted,
          runtimeLearning
        };
      }
      throw new Error(`registration_failed: ${failureMarker}`);
    }
    const postSubmitValidityIssues = await liveRegistrationValidityIssues(page, runtimeMap.submit.selector);
    if (postSubmitValidityIssues.length) {
      throw new Error(`registration_form_rejected: ${postSubmitValidityIssues.join("; ")}`);
    }
    const postSubmitFeedback = await liveRegistrationFeedbackMessages(page, runtimeMap.submit.selector);
    if (postSubmitFeedback.length) {
      throw new Error(`registration_form_rejected: ${postSubmitFeedback.join("; ")}`);
    }
    const emailConfirmationMarker = await firstVisibleMarker(page, options.emailConfirmationMarkers ?? DEFAULT_EMAIL_CONFIRMATION_MARKERS);
    let marker: string | null = null;
    let postRegistrationLoginVerified = false;
    let emailActivationVerified = false;
    let emailActivationLoginVerified = false;
    if (emailConfirmationMarker) {
      marker = await firstVisibleMarker(page, [
        ...(runtimeMap.postRegistrationLoginMap?.successMarkers ?? []),
        ...(options.successMarkers ?? DEFAULT_SUCCESS_MARKERS)
      ]);
      if (!marker) {
        const activation = await activateEmailIfRequired(page, {
          marker: emailConfirmationMarker,
          candidate,
          activation: input.emailActivation,
          submittedAt,
          loginMap: runtimeMap.postRegistrationLoginMap,
          session: input.session,
          options
        });
        emailActivationReceipt = activation.receipt;
        emailActivationVerified = activation.verified;
        emailActivationLoginVerified = activation.loginVerified;
        if (!activation.loginVerified) {
          warnings.push("Email activation was verified, but a fresh login contract was unavailable or did not verify.");
        }
        currentUrl = page.url();
      }
    } else {
      marker = await firstVisibleMarker(page, options.successMarkers ?? DEFAULT_SUCCESS_MARKERS);
      postRegistrationLoginVerified = marker
        ? false
        : await verifyPostSubmitAuthenticatedSurface(page, runtimeMap, warnings, authenticationBaseline);
      if (!marker && !postRegistrationLoginVerified) {
        try {
          postRegistrationLoginVerified = await verifyPostRegistrationLoginIfConfigured(
            page,
            runtimeMap.postRegistrationLoginMap,
            input.session,
            options
          );
        } catch (error) {
          warnings.push(`Stored post-registration login contract did not verify: ${errorMessage(error)}`);
        }
      }
      if (!marker && !postRegistrationLoginVerified) {
        try {
          postRegistrationLoginVerified = await verifyDynamicPostRegistrationLogin(
            page,
            candidate,
            input.session,
            options,
            warnings
          );
        } catch (error) {
          if (!(error instanceof Sprint500AccountAbsentError)) throw error;
          warnings.push(
            `Fresh login after registration reported an absent account (${error.evidence}); registration success remains unverified.`
          );
        }
      }
      if (
        !marker &&
        !postRegistrationLoginVerified &&
        options.emailActivationBridge &&
        input.emailActivation?.candidateId &&
        input.emailActivation.emailAccountId
      ) {
        try {
          const activation = await activateEmailIfRequired(page, {
            marker: "post_submit_unverified_email_probe",
            candidate,
            activation: input.emailActivation,
            submittedAt,
            loginMap: runtimeMap.postRegistrationLoginMap,
            session: input.session,
            options
          });
          emailActivationReceipt = activation.receipt;
          emailActivationVerified = activation.verified;
          emailActivationLoginVerified = activation.loginVerified;
          currentUrl = page.url();
        } catch (error) {
          if (error instanceof Sprint500EmailActivationError) {
            emailActivationReceipt = error.receipt;
          }
          warnings.push(`Post-submit email evidence was inconclusive: ${errorMessage(error)}`);
        }
      }
    }
    if (!marker && !postRegistrationLoginVerified && !emailActivationVerified) {
      for (let reconciliationAttempt = 0; reconciliationAttempt < 3; reconciliationAttempt += 1) {
        await page.waitForTimeout(1_000);
        marker = await firstVisibleMarker(page, [
          ...(runtimeMap.postRegistrationLoginMap?.successMarkers ?? []),
          ...(options.successMarkers ?? DEFAULT_SUCCESS_MARKERS)
        ]);
        if (marker) {
          warnings.push(`Delayed registration success marker observed after reconciliation attempt ${reconciliationAttempt + 1}.`);
          break;
        }
        postRegistrationLoginVerified = await verifyPostSubmitAuthenticatedSurface(
          page,
          runtimeMap,
          warnings,
          authenticationBaseline
        );
        if (postRegistrationLoginVerified) {
          warnings.push(`Delayed authenticated session observed after reconciliation attempt ${reconciliationAttempt + 1}.`);
          break;
        }
      }
    }
    if (postRegistrationLoginVerified) currentUrl = page.url();
    const registrationSurfaceVisible = marker || postRegistrationLoginVerified || emailActivationVerified
      ? false
      : await isSprint500RegistrationSurfaceVisible(page, runtimeMap);
    if (registrationSurfaceVisible) {
      const delayedValidityIssues = await liveRegistrationValidityIssues(page, runtimeMap.submit.selector);
      if (delayedValidityIssues.length) {
        throw new Error(`registration_form_rejected: ${delayedValidityIssues.join("; ")}`);
      }
      const delayedFeedback = await liveRegistrationFeedbackMessages(page, runtimeMap.submit.selector);
      if (delayedFeedback.length) {
        throw new Error(`registration_form_rejected: ${delayedFeedback.join("; ")}`);
      }
      throw new Error("registration_success_unverified: registration form remained visible after submit");
    }
    const successSignal = marker
      ? "success_marker"
      : postRegistrationLoginVerified
        ? "post_submit_login_verified"
        : emailActivationLoginVerified
          ? "email_activation_login_verified"
          : emailActivationVerified
            ? "email_activation_verified"
        : null;

    const resultError = successSignal
      ? null
      : changed
        ? "Registration submit changed URL, but no hard success marker or post-registration login verification was observed"
        : "Registration submit completed, but no hard success marker or post-registration login verification was observed";
    if (!successSignal && lease?.page) {
      errorArtifact = await captureSprint500RegistrationErrorArtifacts(lease.page, {
        candidate,
        registrationUrl,
        currentUrl,
        error: new Error(resultError ?? "registration_success_unverified"),
        session: input.session,
        options
      });
      if (errorArtifact?.captureErrors?.length) {
        warnings.push(`Error artifact capture partial failure: ${errorArtifact.captureErrors.join("; ")}`);
      }
    }

    return {
      success: Boolean(successSignal),
      error: resultError,
      registrationUrl,
      currentUrl,
      durationMs: Date.now() - startedAt,
      filledFields,
      checkedCheckboxes,
      successSignal,
      warnings,
      captcha: captchaReceipt,
      emailActivation: emailActivationReceipt,
      accountRecovery: accountRecoveryReceipt,
      errorArtifact,
      submitAttempted,
      runtimeLearning
    };
  } catch (error) {
    if (error instanceof Sprint500EmailActivationError) {
      emailActivationReceipt ??= error.receipt;
    }
    if (error instanceof Sprint500AccountRecoveryError) {
      accountRecoveryReceipt ??= error.receipt;
      emailActivationReceipt ??= error.emailActivationReceipt;
    }
    if (lease?.page) {
      currentUrl = currentUrl ?? lease.page.url();
      errorArtifact = await captureSprint500RegistrationErrorArtifacts(lease.page, {
        candidate,
        registrationUrl,
        currentUrl,
        error,
        session: input.session,
        options
      });
      if (errorArtifact?.captureErrors?.length) {
        warnings.push(`Error artifact capture partial failure: ${errorArtifact.captureErrors.join("; ")}`);
      }
    }
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      registrationUrl,
      currentUrl,
      durationMs: Date.now() - startedAt,
      filledFields,
      checkedCheckboxes,
      successSignal: null,
      warnings,
      captcha: captchaReceipt,
      emailActivation: emailActivationReceipt,
      accountRecovery: accountRecoveryReceipt,
      errorArtifact,
      submitAttempted,
      runtimeLearning
    };
  } finally {
    await lease?.close().catch(() => undefined);
  }
}

export function validateReadyNoCaptchaCandidate(
  candidate: Sprint500ReadyNoCaptchaCandidate,
  session: Sprint500RegistrationSession
): { registrationUrl: string; map: Sprint500RegistrationMap; captcha: Sprint500RegistrationCaptchaContractNormalized | null } {
  const automaticRepair = candidate.registrationRepair?.mode === "auto";
  const admissionStatus = candidate.admissionStatus ?? "ready_no_captcha";
  if (!["ready_no_captcha", "ready_with_captcha"].includes(admissionStatus)) {
    throw new Error(`Candidate admissionStatus must be ready_no_captcha or ready_with_captcha, got ${candidate.admissionStatus}`);
  }
  const readyWithCaptcha = admissionStatus === "ready_with_captcha";
  if (!automaticRepair && !readyWithCaptcha && candidate.capabilities?.captchaDetected) {
    throw new Error("ready_no_captcha candidate has captchaDetected=true");
  }
  if (candidate.capabilities?.botChallengeDetected) throw new Error(`${admissionStatus} candidate has botChallengeDetected=true`);
  if (!automaticRepair && candidate.capabilities?.unsupportedRequiredFieldDetected) {
    throw new Error(`${admissionStatus} candidate has unsupportedRequiredFieldDetected=true`);
  }

  const map = candidate.registrationMap;
  if (!map || map.mode !== "registration") throw new Error("registrationMap.mode must be registration");
  const registrationUrl = assertHttpUrl(map.registrationUrl, "registrationMap.registrationUrl");
  if (!automaticRepair) {
    assertDetectedField(map.fields?.email, "registrationMap.fields.email");
    assertDetectedField(map.fields?.password, "registrationMap.fields.password");
    assertOptionalDetectedField(map.fields?.username, "registrationMap.fields.username");
    assertOptionalDetectedField(map.fields?.passwordConfirmation, "registrationMap.fields.passwordConfirmation");
    for (const [index, field] of (map.additionalFields ?? []).entries()) {
      assertOptionalDetectedField(field, `registrationMap.additionalFields[${index}]`);
      if (!field || field.active === false) continue;
      if (
        field.valueSource &&
        !["literal", "session_email", "session_username", "session_password"].includes(field.valueSource)
      ) {
        throw new Error(`registrationMap.additionalFields[${index}].valueSource is unsupported`);
      }
      if (!field.optional && !stringValue(field.value) && !field.valueSource?.startsWith("session_")) {
        throw new Error(`registrationMap.additionalFields[${index}].value must be a non-empty string`);
      }
      assertFieldInputMode(field.inputMode, `registrationMap.additionalFields[${index}].inputMode`);
    }
    assertDetectedSubmit(map.submit);
    assertOptionalPostRegistrationLoginMap(map.postRegistrationLoginMap);
    for (const checkbox of map.requiredCheckboxes ?? []) {
      if (checkbox.active === false) continue;
      if (checkbox.source && checkbox.source !== "detected") {
        throw new Error(`registrationMap.requiredCheckboxes selector must be detected: ${checkbox.selector}`);
      }
      assertSelector(checkbox.selector, "registrationMap.requiredCheckboxes.selector");
    }
    const blockerTypes = (map.blockers ?? [])
      .map((blocker) => typeof blocker === "string" ? blocker : blocker.type)
      .filter(Boolean);
    const blockingTypes = blockerTypes.filter((blocker) => {
      if (isRegistrationIgnorablePlacementBlocker(blocker)) return false;
      if (readyWithCaptcha && isCaptchaBlocker(blocker)) return false;
      return true;
    });
    if (blockingTypes.length > 0) throw new Error(`registrationMap has blockers: ${blockingTypes.join(",")}`);
  }
  const captcha = normalizeSprint500CaptchaContract(map);
  if (!automaticRepair && readyWithCaptcha && !captcha) {
    throw new Error("ready_with_captcha candidate requires an exact supported captcha contract");
  }
  if (!automaticRepair && !readyWithCaptcha && captcha) {
    throw new Error("ready_no_captcha candidate includes a captcha contract");
  }
  if (!session.email) throw new Error("session.email is required");
  if (!session.password) throw new Error("session.password is required");

  return { registrationUrl, map, captcha };
}

export interface Sprint500RegistrationCaptchaContractNormalized {
  kind: Sprint500SupportedCaptchaKind;
  siteKey?: string;
  siteKeySelector?: string;
  responseSelector: string;
  scopeSelector?: string;
  action?: string;
  minScore?: number;
  isEnterprise?: boolean;
  isInvisible?: boolean;
  recaptchaDataSValue?: string;
}

async function createDefaultPageLease(
  proxy: Sprint500RegistrationProxy | null,
  options: Sprint500RegistrationExecutorOptions
): Promise<Sprint500RegistrationPageLease> {
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  browser = await chromium.launch({ headless: options.headless ?? true });
  const contextOptions: BrowserContextOptions = proxy ? { proxy: normalizeProxy(proxy) } : {};
  context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  return {
    page,
    close: async () => {
      await closeContextWithDeadline(context, { label: "sprint500 registration executor context", timeoutMs: 2_000 });
      await closeBrowserWithDeadline(browser, { label: "sprint500 registration executor browser" });
    }
  };
}

function normalizeProxy(proxy: Sprint500RegistrationProxy): NonNullable<BrowserContextOptions["proxy"]> {
  if (!proxy.server.trim()) throw new Error("proxy.server is required when proxy is provided");
  return {
    server: proxy.server,
    ...(proxy.username ? { username: proxy.username } : {}),
    ...(proxy.password ? { password: proxy.password } : {})
  };
}

async function typeDetectedField(
  page: Page,
  name: string,
  field: Sprint500RegistrationField | undefined,
  value: string | undefined,
  options: { filledFields: string[]; typingDelayMs: number; warnings: string[] }
) {
  if (!field || field.active === false) return;
  if (!value) {
    if (field.optional) return;
    throw new Error(`Session value is missing for required field: ${name}`);
  }
  let locator = page.locator(field.selector).first();
  try {
    await locator.waitFor({ state: "visible" });
  } catch (error) {
    const reboundSelector = await rebindDetectedRegistrationField(page, name, field);
    if (!reboundSelector) throw error;
    options.warnings.push(`Registration field selector was rebound after a dynamic DOM update: ${name}`);
    field.selector = reboundSelector;
    locator = page.locator(reboundSelector).first();
    await locator.waitFor({ state: "visible" });
  }
  if (!(await locator.isEnabled())) throw new Error(`Field is disabled: ${name}`);
  await assertFieldLocatorCompatible(locator, field, name);
  await applyDetectedInputValue(locator, field, value, options.typingDelayMs, options.warnings);
  const retained = await detectedInputValueMatches(locator, field, value);
  if (!retained) {
    await applyDetectedInputValue(
      locator,
      field.inputMode === "select" || field.inputMode === "check" ? field : { ...field, inputMode: "fill" },
      value,
      0,
      options.warnings
    );
    await page.waitForTimeout(100);
    if (!(await detectedInputValueMatches(locator, field, value))) {
      throw new Error(`registration_field_value_not_retained:${name}:${field.selector}`);
    }
    options.warnings.push(`Controlled registration field was safely refilled after a page re-render: ${name}`);
  }
  if (!options.filledFields.includes(name)) options.filledFields.push(name);
}

async function rebindDetectedRegistrationField(
  page: Page,
  name: string,
  field: Sprint500RegistrationField
) {
  return page.evaluate(({ logicalName, kind }) => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const identity = (element: Element) => {
      const input = element as HTMLInputElement;
      const labels = input.labels
        ? Array.from(input.labels).map((label) => label.textContent ?? "").join(" ")
        : "";
      return [
        element.getAttribute("name"),
        element.id,
        element.getAttribute("type"),
        element.getAttribute("autocomplete"),
        element.getAttribute("placeholder"),
        element.getAttribute("aria-label"),
        labels
      ].filter(Boolean).join(" ").toLowerCase();
    };
    const target = `${logicalName} ${kind ?? ""}`.toLowerCase();
    const controls = Array.from(document.querySelectorAll("input, textarea, select")).filter(visible);
    const matches = controls.filter((element) => {
      const input = element as HTMLInputElement;
      const signal = identity(element);
      if (/passwordconfirmation|password_confirmation|confirm.*password|repeat.*password/.test(target)) {
        return input.type === "password" && /confirm|repeat|again|verify|pass2|pwd2/.test(signal);
      }
      if (/(?:^|:)password$|login_password/.test(target)) {
        return input.type === "password" && !/confirm|repeat|again|verify|pass2|pwd2/.test(signal);
      }
      if (/(?:^|:)email$|login_email|session_email|email_confirmation/.test(target)) {
        return (input.type === "email" || /e-?mail/.test(signal)) &&
          (/confirmation/.test(target) ? /confirm|repeat|again|verify/.test(signal) : !/confirm|repeat|again|verify/.test(signal));
      }
      if (/username|nickname|handle|login_username/.test(target)) {
        return input.type !== "email" && /user.?name|nickname|handle|login/.test(signal);
      }
      const tokens = target.split(/[^a-z0-9]+/).filter((token) => token.length >= 3);
      return tokens.some((token) => signal.includes(token));
    });
    if (matches.length !== 1) return null;
    const element = matches[0]!;
    if (element.id && document.querySelectorAll(`#${CSS.escape(element.id)}`).length === 1) {
      return `#${CSS.escape(element.id)}`;
    }
    const attributeName = element.getAttribute("name");
    if (attributeName) {
      const escapedName = attributeName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const selector = `${element.tagName.toLowerCase()}[name="${escapedName}"]`;
      if (document.querySelectorAll(selector).length === 1) return selector;
    }
    return null;
  }, { logicalName: name, kind: field.kind }).catch(() => null);
}

async function typeDetectedAdditionalField(
  page: Page,
  field: Sprint500RegistrationAdditionalField,
  options: { filledFields: string[]; typingDelayMs: number; session: Sprint500RegistrationSession; warnings: string[] }
) {
  const name = field.name ?? field.kind ?? field.selector;
  const value = field.valueSource === "session_email"
    ? options.session.email
    : field.valueSource === "session_username"
      ? options.session.username
      : field.valueSource === "session_password"
        ? options.session.password
        : field.value;
  await typeDetectedField(page, `additional:${name}`, field, value, options);
}

async function refillSprint500RegistrationValues(
  page: Page,
  previousMap: Sprint500RegistrationMap,
  map: Sprint500RegistrationMap,
  session: Sprint500RegistrationSession,
  options: { filledFields: string[]; typingDelayMs: number; warnings: string[] }
) {
  const ensure = async (
    name: string,
    previousField: Sprint500RegistrationField | undefined,
    field: Sprint500RegistrationField | undefined,
    value: string | undefined
  ) => {
    if (!field || field.active === false || !value) return;
    if (previousField?.selector === field.selector) {
      const locator = page.locator(field.selector).first();
      if (await detectedInputValueMatches(locator, field, value)) return;
    }
    await typeDetectedField(page, name, field, value, options);
  };
  await ensure("email", previousMap.fields.email, map.fields.email, session.email);
  await ensure("password", previousMap.fields.password, map.fields.password, session.password);
  await ensure("username", previousMap.fields.username, map.fields.username, session.username);
  await ensure(
    "passwordConfirmation",
    previousMap.fields.passwordConfirmation,
    map.fields.passwordConfirmation,
    session.password
  );
  for (const field of map.additionalFields ?? []) {
    const previous = (previousMap.additionalFields ?? []).find((candidate) =>
      candidate.selector === field.selector ||
      (candidate.name && field.name && candidate.name === field.name)
    );
    const name = field.name ?? field.kind ?? field.selector;
    const value = field.valueSource === "session_email"
      ? session.email
      : field.valueSource === "session_username"
        ? session.username
        : field.valueSource === "session_password"
          ? session.password
          : field.value;
    await ensure(`additional:${name}`, previous, field, value);
  }
}

function shouldFillDirectly(field: Sprint500RegistrationField) {
  if (field.inputMode === "fill") return true;
  const kind = field.kind?.toLowerCase();
  return kind === "date" || kind === "birthdate";
}

async function checkDetectedCheckboxIfVisible(
  page: Page,
  checkbox: Sprint500RegistrationCheckbox,
  warnings: string[]
) {
  if (checkbox.active === false) return false;
  const locator = page.locator(checkbox.selector).first();
  const visible = await locator.isVisible().catch(() => false);
  if (!visible) {
    const checked = await page.evaluate(({ selector }) => {
      const element = document.querySelector(selector);
      if (!(element instanceof HTMLInputElement) || element.type !== "checkbox" || element.disabled) return false;
      const label = element.labels
        ? Array.from(element.labels).find((candidate) => {
            if (!(candidate instanceof HTMLElement)) return false;
            const style = window.getComputedStyle(candidate);
            const rect = candidate.getBoundingClientRect();
            return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
          })
        : null;
      label?.click();
      if (!element.checked) {
        element.checked = true;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return element.checked;
    }, { selector: checkbox.selector }).catch(() => false);
    if (checked) {
      warnings.push(`Hidden native consent checkbox was activated through its visible control: ${checkbox.selector}`);
      return true;
    }
    if (!checkbox.optional) warnings.push(`Required checkbox is not actionable: ${checkbox.selector}`);
    return false;
  }
  if (!(await locator.isEnabled())) {
    warnings.push(`Required checkbox is disabled: ${checkbox.selector}`);
    return false;
  }
  try {
    await locator.check({ timeout: 3_000 });
  } catch (error) {
    const checked = await page.evaluate(({ selector }) => {
      const element = document.querySelector(selector);
      if (!(element instanceof HTMLInputElement) || element.type !== "checkbox" || element.disabled) return false;
      element.checked = true;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return element.checked;
    }, { selector: checkbox.selector }).catch(() => false);
    if (!checked) throw error;
    warnings.push(`Checkbox checked through DOM fallback after click interception: ${checkbox.selector}`);
  }
  return true;
}

async function clickDetectedSubmit(page: Page, submitConfig: Sprint500RegistrationSubmit, timeoutMs: number, warnings: string[]) {
  const selector = submitConfig.selector;
  const submit = page.locator(selector).first();
  await submit.waitFor({ state: "visible", timeout: timeoutMs });
  if (!(await submit.isEnabled())) {
    try {
      await page.waitForFunction(
        (submitSelector) => {
          const element = document.querySelector(submitSelector);
          if (!(element instanceof HTMLButtonElement) && !(element instanceof HTMLInputElement)) return false;
          return !element.disabled;
        },
        selector,
        { timeout: timeoutMs }
      );
    } catch {
      // Preserve the stable selector failure below instead of leaking a Playwright timeout.
    }
    if (!(await submit.isEnabled())) throw new Error(`Submit control is disabled: ${selector}`);
    warnings.push(`Submit became enabled after a dynamic form update: ${selector}`);
  }

  try {
    await submit.click({
      timeout: Math.min(timeoutMs, 3_000),
      // Navigation is observed explicitly by the caller. Letting click wait
      // for its own navigation creates duplicate waits on legacy image submits.
      noWaitAfter: true
    });
  } catch (error) {
    const clicked = await page.evaluate(({ selector: submitSelector }) => {
      const element = document.querySelector(submitSelector);
      if (!(element instanceof HTMLElement)) return false;
      if (
        (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) &&
        element.disabled
      ) {
        return false;
      }
      element.click();
      return true;
    }, { selector }).catch(() => false);
    if (!clicked) throw error;
    warnings.push(`Submit clicked through DOM fallback after click interception: ${selector}`);
  }
}

async function verifyPostRegistrationLoginIfConfigured(
  page: Page,
  loginMap: Sprint500PostRegistrationLoginMap | undefined,
  session: Sprint500RegistrationSession,
  options: Sprint500RegistrationExecutorOptions,
  verification: { allowExistingSessionMarker?: boolean } = {}
) {
  if (!loginMap) return false;
  await page.goto(loginMap.loginUrl, {
    waitUntil: "domcontentloaded",
    timeout: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
  });
  const alreadyAuthenticatedMarker = await firstVisibleMarker(page, loginMap.successMarkers ?? []);
  if (verification.allowExistingSessionMarker !== false && alreadyAuthenticatedMarker) return true;

  await typePostRegistrationLoginField(
    page,
    "email",
    loginMap.fields.email,
    resolvePostRegistrationLoginFieldValue(loginMap.fields.email, "email", session),
    options
  );
  await typePostRegistrationLoginField(page, "password", loginMap.fields.password, session.password, options);
  await typePostRegistrationLoginField(
    page,
    "username",
    loginMap.fields.username,
    resolvePostRegistrationLoginFieldValue(loginMap.fields.username, "username", session),
    options
  );

  const beforeSubmitUrl = page.url();
  const authenticationBaseline = await captureSprint500AuthenticationState(page);
  const accountAbsentBaseline = await visibleAccountAbsentMarkers(page);
  const urlChanged = waitForUrlChange(page, beforeSubmitUrl, options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS);
  const networkIdle = page.waitForLoadState("networkidle", {
    timeout: options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS
  }).then(() => true, () => false);
  await clickDetectedSubmit(page, loginMap.submit, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, []);
  const [changed] = await Promise.all([urlChanged, networkIdle]);
  await page.waitForTimeout(1_000);

  const accountAbsentEvidence = await firstNewVisibleAccountAbsentMarker(page, accountAbsentBaseline);
  if (accountAbsentEvidence) throw new Sprint500AccountAbsentError(accountAbsentEvidence);
  const failureMarker = await firstVisibleLoginFailureMarker(page);
  if (failureMarker) {
    throw new Error(`post_registration_login_failed: ${failureMarker}`);
  }
  const marker = await firstVisibleMarker(page, loginMap.successMarkers ?? []);
  if (marker) return true;
  const loginSurfaceVisible = await isSprint500PostRegistrationLoginSurfaceVisible(page, loginMap);
  if (loginSurfaceVisible) {
    throw new Error("post_registration_login_failed: login form remained visible after submit");
  }
  if (await authenticatedSurfaceHasHardEvidence(page, authenticationBaseline)) return true;
  if (changed) {
    throw new Error("post_registration_login_failed: URL changed without authenticated session evidence");
  }
  return false;
}

async function verifyDynamicPostRegistrationLogin(
  page: Page,
  candidate: Sprint500ReadyNoCaptchaCandidate,
  session: Sprint500RegistrationSession,
  options: Sprint500RegistrationExecutorOptions,
  warnings: string[],
  verification: { allowExistingSessionEvidence?: boolean } = {}
) {
  try {
    const allowExistingSessionEvidence = verification.allowExistingSessionEvidence !== false;
    if (allowExistingSessionEvidence && await authenticatedSurfaceHasHardEvidence(page)) return true;
    const opened = await openFreshSprint500LoginSurface(page, allowExistingSessionEvidence);
    if (!opened && !/login|sign.?in/i.test(page.url())) return false;
    await page.waitForTimeout(500);
    if (allowExistingSessionEvidence && await authenticatedSurfaceHasHardEvidence(page)) return true;
    let contract = await discoverSprint500RuntimeLoginContract(page);
    if (!contract) return false;

    const fillLoginContract = async (activeContract: NonNullable<typeof contract>) => {
      const identityValue = activeContract.identityKind === "username"
        ? session.username ?? session.email
        : session.email;
      const identity = page.locator(activeContract.identitySelector).first();
      const password = page.locator(activeContract.passwordSelector).first();
      await identity.waitFor({ state: "visible", timeout: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 8_000) });
      await password.waitFor({ state: "visible", timeout: Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 8_000) });
      await identity.fill(identityValue);
      await dispatchDetectedInputEvents(identity, warnings);
      await password.fill(session.password);
      await dispatchDetectedInputEvents(password, warnings);
    };
    await fillLoginContract(contract);
    const refreshedContract = await discoverSprint500RuntimeLoginContract(page);
    if (refreshedContract) {
      if (
        refreshedContract.identitySelector !== contract.identitySelector ||
        refreshedContract.passwordSelector !== contract.passwordSelector ||
        refreshedContract.submitSelector !== contract.submitSelector
      ) {
        warnings.push("Login controls were rediscovered after a dynamic form update.");
      }
      contract = refreshedContract;
      await fillLoginContract(contract);
    }

    const beforeUrl = page.url();
    const authenticationBaseline = await captureSprint500AuthenticationState(page);
    const accountAbsentBaseline = await visibleAccountAbsentMarkers(page);
    const changed = waitForUrlChange(page, beforeUrl, options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS);
    await clickDetectedSubmit(
      page,
      { selector: contract.submitSelector, source: "detected", waitAfterSubmit: "settle" },
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      warnings
    );
    await Promise.race([
      changed,
      page.waitForTimeout(options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS)
    ]);
    await page.waitForTimeout(750);
    const accountAbsentEvidence = await firstNewVisibleAccountAbsentMarker(page, accountAbsentBaseline);
    if (accountAbsentEvidence) throw new Sprint500AccountAbsentError(accountAbsentEvidence);
    if (await firstVisibleLoginFailureMarker(page)) return false;
    if (await authenticatedSurfaceHasHardEvidence(page, authenticationBaseline)) {
      warnings.push(`Fresh same-site login verified an existing account for ${candidate.domain ?? "candidate"}.`);
      return true;
    }
    const loginStillVisible = await page.locator(contract.passwordSelector).first().isVisible().catch(() => false);
    const cookie = await firstSessionLikeCookieName(page);
    const accountRoute = /(?:^|\/)(?:account|dashboard|member|members|profile|settings)(?:\/|$)/i.test(
      new URL(page.url()).pathname
    );
    if (!loginStillVisible && accountRoute && cookie) {
      warnings.push(`Fresh same-site login reached an authenticated account route for ${candidate.domain ?? "candidate"}.`);
      return true;
    }
    return false;
  } catch (error) {
    if (error instanceof Sprint500AccountAbsentError) throw error;
    warnings.push(`Fresh same-site login reconciliation was inconclusive: ${errorMessage(error)}`);
    return false;
  }
}

interface Sprint500ExistingAccountRecoveryResult {
  verified: boolean;
  successSignal: "post_submit_login_verified" | "email_activation_login_verified" | "password_reset_login_verified";
  receipt: Sprint500AccountRecoveryReceipt;
  emailActivationReceipt: Sprint500EmailActivationReceipt | null;
  captchaReceipt: Sprint500RegistrationCaptchaReceipt | null;
}

async function recoverSprint500ExistingAccount(
  page: Page,
  input: {
    candidate: Sprint500ReadyNoCaptchaCandidate;
    session: Sprint500RegistrationSession;
    activation?: Sprint500EmailActivationMetadata | null;
    proxy: Sprint500RegistrationProxy | null;
    registrationUrl: string;
    options: Sprint500RegistrationExecutorOptions;
    warnings: string[];
  }
): Promise<Sprint500ExistingAccountRecoveryResult> {
  const evidenceTrace: string[] = ["recovery_started"];
  const baseReceipt: Sprint500AccountRecoveryReceipt = {
    attempted: true,
    outcome: "inconclusive",
    freshRegistrationAllowed: false,
    activationAttempted: false,
    passwordResetAttempted: false,
    evidenceTrace
  };
  const storedLoginMap = input.candidate.registrationMap.postRegistrationLoginMap;
  if (storedLoginMap) {
    evidenceTrace.push("stored_login_contract_checked");
    try {
      const verified = await verifyPostRegistrationLoginIfConfigured(
        page,
        storedLoginMap,
        input.session,
        input.options,
        { allowExistingSessionMarker: false }
      );
      if (verified) {
        evidenceTrace.push("stored_login_verified");
        return {
          verified: true,
          successSignal: "post_submit_login_verified",
          receipt: { ...baseReceipt, outcome: "login_verified" },
          emailActivationReceipt: null,
          captchaReceipt: null
        };
      }
    } catch (error) {
      if (error instanceof Sprint500AccountAbsentError) {
        return accountAbsentRecoveryResult(baseReceipt, error.evidence);
      }
      input.warnings.push(`Stored login recovery did not verify: ${errorMessage(error)}`);
    }
  }

  if (input.options.existingAccountRecoveryDiscoveryEnabled !== false) {
    evidenceTrace.push("dynamic_login_discovery_checked");
    let dynamicLoginVerified = false;
    try {
      dynamicLoginVerified = await verifyDynamicPostRegistrationLogin(
        page,
        input.candidate,
        input.session,
        input.options,
        input.warnings,
        { allowExistingSessionEvidence: false }
      );
    } catch (error) {
      if (error instanceof Sprint500AccountAbsentError) {
        return accountAbsentRecoveryResult(baseReceipt, error.evidence);
      }
      throw error;
    }
    if (dynamicLoginVerified) {
      evidenceTrace.push("dynamic_login_verified");
      return {
        verified: true,
        successSignal: "post_submit_login_verified",
        receipt: { ...baseReceipt, outcome: "login_verified" },
        emailActivationReceipt: null,
        captchaReceipt: null
      };
    }
  }

  let emailActivationReceipt: Sprint500EmailActivationReceipt | null = null;
  let activationVerifiedWithoutLogin = false;
  const previousAttemptAt = input.session.recovery?.previousAttemptAt;
  if (
    input.options.emailActivationBridge &&
    input.activation?.candidateId &&
    input.activation.emailAccountId &&
    previousAttemptAt
  ) {
    baseReceipt.activationAttempted = true;
    evidenceTrace.push("previous_activation_mail_checked");
    try {
      const activation = await activateEmailIfRequired(page, {
        marker: "existing_account_recovery",
        candidate: input.candidate,
        activation: input.activation,
        submittedAt: previousAttemptAt,
        loginMap: storedLoginMap,
        session: input.session,
        options: {
          ...input.options,
          emailActivationTimeoutMs: Math.min(input.options.emailActivationTimeoutMs ?? 60_000, 60_000)
        }
      });
      emailActivationReceipt = activation.receipt;
      if (activation.loginVerified) {
        evidenceTrace.push("previous_activation_login_verified");
        return {
          verified: true,
          successSignal: "email_activation_login_verified",
          receipt: {
            ...baseReceipt,
            outcome: "activation_login_verified",
            reason: "previous activation email was accepted and a fresh login was verified"
          },
          emailActivationReceipt,
          captchaReceipt: null
        };
      }
      activationVerifiedWithoutLogin = activation.verified;
      if (activationVerifiedWithoutLogin) evidenceTrace.push("previous_activation_verified");
    } catch (error) {
      if (error instanceof Sprint500EmailActivationError) {
        emailActivationReceipt = error.receipt;
      }
      input.warnings.push(`Previous email activation recovery was inconclusive: ${errorMessage(error)}`);
    }
  }

  const passwordReset = await attemptSprint500PasswordResetRecovery(page, {
    candidate: input.candidate,
    session: input.session,
    activation: input.activation,
    proxy: input.proxy,
    options: input.options,
    warnings: input.warnings
  });
  baseReceipt.passwordResetAttempted = passwordReset.attempted;
  evidenceTrace.push(`password_reset:${passwordReset.reason ?? passwordReset.outcome}`);
  baseReceipt.passwordResetCaptchaAttempted = passwordReset.captchaAttempted;
  baseReceipt.passwordResetCaptchaSolved = Boolean(passwordReset.captchaReceipt);
  if (passwordReset.captchaKind) baseReceipt.passwordResetCaptchaKind = passwordReset.captchaKind;
  if (passwordReset.outcome === "verified") {
    evidenceTrace.push("password_reset_login_verified");
    return {
      verified: true,
      successSignal: "password_reset_login_verified",
      receipt: {
        ...baseReceipt,
        outcome: "password_reset_login_verified",
        reason: passwordReset.reason
      },
      emailActivationReceipt,
      captchaReceipt: passwordReset.captchaReceipt
    };
  }
  if (passwordReset.outcome === "account_absent") {
    evidenceTrace.push("password_reset_account_absent");
    return accountAbsentRecoveryResult(
      baseReceipt,
      passwordReset.accountAbsentEvidence ?? "password reset explicitly reported that the account does not exist",
      emailActivationReceipt,
      passwordReset.captchaReceipt
    );
  }

  if (input.options.existingAccountRecoveryDiscoveryEnabled !== false) {
    const identityProbe = await probeSprint500RegistrationIdentityAvailability(page, {
      candidate: input.candidate,
      session: input.session,
      registrationUrl: input.registrationUrl,
      options: input.options,
      warnings: input.warnings
    });
    evidenceTrace.push(`registration_identity_probe:${identityProbe.outcome}:${identityProbe.reason}`);
    if (identityProbe.outcome === "account_absent") {
      return accountAbsentRecoveryResult(
        baseReceipt,
        identityProbe.evidence ?? "registration identity availability check reported that the account does not exist",
        emailActivationReceipt,
        passwordReset.captchaReceipt
      );
    }
    if (identityProbe.outcome === "account_exists") {
      return {
        verified: false,
        successSignal: "post_submit_login_verified",
        receipt: {
          ...baseReceipt,
          outcome: activationVerifiedWithoutLogin ? "activation_verified_login_unavailable" : "inconclusive",
          reason: `registration_identity_exists:${identityProbe.reason}`
        },
        emailActivationReceipt,
        captchaReceipt: passwordReset.captchaReceipt
      };
    }
  }

  return {
    verified: false,
    successSignal: "post_submit_login_verified",
    receipt: {
      ...baseReceipt,
      outcome: activationVerifiedWithoutLogin ? "activation_verified_login_unavailable" : "inconclusive",
      reason: passwordReset.reason ??
        (activationVerifiedWithoutLogin
          ? "activation was verified, but login and password reset could not be verified"
          : "login, activation, and password reset did not provide hard account evidence")
    },
    emailActivationReceipt,
    captchaReceipt: passwordReset.captchaReceipt
  };
}

function accountAbsentRecoveryResult(
  base: Sprint500AccountRecoveryReceipt,
  evidence: string,
  emailActivationReceipt: Sprint500EmailActivationReceipt | null = null,
  captchaReceipt: Sprint500RegistrationCaptchaReceipt | null = null
): Sprint500ExistingAccountRecoveryResult {
  return {
    verified: false,
    successSignal: "post_submit_login_verified",
    receipt: {
      ...base,
      outcome: "account_absent",
      freshRegistrationAllowed: true,
      accountAbsentEvidence: evidence,
      reason: "the destination explicitly reported that no account exists for the stored identity"
    },
    emailActivationReceipt,
    captchaReceipt
  };
}

interface Sprint500RegistrationIdentityProbeResult {
  outcome: "account_absent" | "account_exists" | "inconclusive";
  reason: string;
  evidence?: string;
}

async function probeSprint500RegistrationIdentityAvailability(
  page: Page,
  input: {
    candidate: Sprint500ReadyNoCaptchaCandidate;
    session: Sprint500RegistrationSession;
    registrationUrl: string;
    options: Sprint500RegistrationExecutorOptions;
    warnings: string[];
  }
): Promise<Sprint500RegistrationIdentityProbeResult> {
  try {
    await gotoSprint500RegistrationSurface(
      page,
      input.registrationUrl,
      input.options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
      input.warnings
    );
    const repair = await repairSprint500RuntimeRegistrationMap(
      page,
      input.candidate.registrationMap,
      input.warnings
    );
    const identityFields = [
      repair.map.fields.email?.active === false
        ? null
        : repair.map.fields.email && { field: repair.map.fields.email, value: input.session.email, kind: "email" },
      repair.map.fields.username?.active === false || !input.session.username
        ? null
        : repair.map.fields.username && { field: repair.map.fields.username, value: input.session.username, kind: "username" }
    ].filter((item): item is {
      field: Sprint500RegistrationField;
      value: string;
      kind: string;
    } => Boolean(item?.field?.selector && item.value));
    if (!identityFields.length) {
      return { outcome: "inconclusive", reason: "registration_identity_fields_not_found" };
    }

    const baseline = await visibleRegistrationIdentityEvidence(page);
    const accountAbsentBaseline = await visibleAccountAbsentMarkers(page);
    let filled = 0;
    for (const identity of identityFields) {
      const locator = page.locator(identity.field.selector).first();
      if (!await locator.isVisible().catch(() => false)) continue;
      await locator.fill(identity.value);
      await dispatchDetectedInputEvents(locator, input.warnings);
      await locator.press("Tab").catch(() => undefined);
      filled += 1;
    }
    if (!filled) return { outcome: "inconclusive", reason: "registration_identity_fields_not_actionable" };

    await page.waitForTimeout(Math.min(2_500, input.options.successTimeoutMs ?? 2_500));
    const baselineFingerprints = new Set(baseline.map((item) => item.fingerprint));
    const freshEvidence = (await visibleRegistrationIdentityEvidence(page))
      .filter((item) => !baselineFingerprints.has(item.fingerprint));
    const exists = freshEvidence.find((item) => item.outcome === "account_exists");
    if (exists) {
      input.warnings.push(`Registration identity probe found existing-account evidence: ${exists.evidence}`);
      return { outcome: "account_exists", reason: exists.evidence, evidence: exists.evidence };
    }
    const absent = await firstNewVisibleAccountAbsentMarker(page, accountAbsentBaseline);
    const available = freshEvidence.find((item) => item.outcome === "account_absent");
    if (absent || available) {
      const evidence = absent ?? available!.evidence;
      input.warnings.push(`Registration identity probe found fresh account-absence evidence: ${evidence}`);
      return { outcome: "account_absent", reason: evidence, evidence };
    }
    return { outcome: "inconclusive", reason: "registration_identity_availability_unreported" };
  } catch (error) {
    const reason = `registration_identity_probe_failed:${errorMessage(error)}`;
    input.warnings.push(reason);
    return { outcome: "inconclusive", reason };
  }
}

interface Sprint500PasswordResetRecoveryResult {
  attempted: boolean;
  outcome: "verified" | "account_absent" | "inconclusive";
  captchaAttempted: boolean;
  captchaKind: Sprint500SupportedCaptchaKind | "unknown_captcha" | null;
  captchaReceipt: Sprint500RegistrationCaptchaReceipt | null;
  accountAbsentEvidence?: string;
  reason?: string;
}

interface Sprint500PasswordResetRequestContract {
  identitySelector: string;
  submitSelector: string;
  identityKind: "email" | "username";
  identityModeSelector?: string;
  companionIdentityFields: Array<{
    selector: string;
    kind: "email" | "username";
  }>;
}

async function attemptSprint500PasswordResetRecovery(
  page: Page,
  input: {
    candidate: Sprint500ReadyNoCaptchaCandidate;
    session: Sprint500RegistrationSession;
    activation?: Sprint500EmailActivationMetadata | null;
    proxy: Sprint500RegistrationProxy | null;
    options: Sprint500RegistrationExecutorOptions;
    warnings: string[];
  }
): Promise<Sprint500PasswordResetRecoveryResult> {
  let captchaAttempted = false;
  let captchaKind: Sprint500SupportedCaptchaKind | "unknown_captcha" | null = null;
  let captchaReceipt: Sprint500RegistrationCaptchaReceipt | null = null;
  const result = (
    value: Omit<Sprint500PasswordResetRecoveryResult, "captchaAttempted" | "captchaKind" | "captchaReceipt">
  ): Sprint500PasswordResetRecoveryResult => ({
    ...value,
    captchaAttempted,
    captchaKind,
    captchaReceipt
  });
  const resetSurfaceOpened = await openSprint500PasswordResetSurface(page, input.candidate, input.options);
  if (!resetSurfaceOpened) {
    return result({ attempted: false, outcome: "inconclusive", reason: "password_reset_surface_not_found" });
  }
  let requestContract = await discoverSprint500PasswordResetRequestContract(page);
  if (!requestContract) {
    return result({ attempted: false, outcome: "inconclusive", reason: "password_reset_request_form_not_found" });
  }

  await fillSprint500PasswordResetIdentityFields(page, requestContract, input.session, input.warnings);
  const refreshedRequestContract = await discoverSprint500PasswordResetRequestContract(page);
  if (refreshedRequestContract) {
    if (
      refreshedRequestContract.identitySelector !== requestContract.identitySelector ||
      refreshedRequestContract.submitSelector !== requestContract.submitSelector
    ) {
      input.warnings.push("Password-reset controls were rediscovered after a dynamic form update.");
    }
    requestContract = refreshedRequestContract;
    await fillSprint500PasswordResetIdentityFields(page, requestContract, input.session, input.warnings);
  }
  const resetCaptcha = await discoverSprint500RecoveryCaptchaContract(page, requestContract.identitySelector);
  captchaKind = resetCaptcha.detectedKind;
  if (resetCaptcha.detectedKind && !resetCaptcha.contract) {
    captchaAttempted = true;
    return result({
      attempted: false,
      outcome: "inconclusive",
      reason: `password_reset_captcha_contract_unavailable:${resetCaptcha.detectedKind}`
    });
  }
  if (resetCaptcha.contract) {
    captchaAttempted = true;
    try {
      captchaReceipt = await solveAndInjectCaptcha(page, resetCaptcha.contract, {
        registrationUrl: page.url(),
        proxy: input.proxy,
        config: input.options.captchaConfig,
        solver: input.options.captchaSolver,
        timeoutMs: input.options.captchaTimeoutMs ?? 120_000
      });
      await fillSprint500PasswordResetIdentityFields(page, requestContract, input.session, input.warnings);
      const postCaptchaRequestContract = await discoverSprint500PasswordResetRequestContract(page);
      if (postCaptchaRequestContract) {
        requestContract = postCaptchaRequestContract;
        await fillSprint500PasswordResetIdentityFields(page, requestContract, input.session, input.warnings);
      }
    } catch (error) {
      return result({
        attempted: false,
        outcome: "inconclusive",
        reason: `password_reset_captcha_failed:${errorMessage(error)}`
      });
    }
  }
  await safelyUnlockSprint500PasswordResetSubmit(page, requestContract, Boolean(captchaReceipt));
  const submittedAt = new Date().toISOString();
  const accountAbsentBaseline = await visibleAccountAbsentMarkers(page);
  await clickDetectedSubmit(
    page,
    { selector: requestContract.submitSelector, source: "detected", waitAfterSubmit: "settle" },
    input.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    input.warnings
  );
  await page.waitForTimeout(750);

  const accountAbsentEvidence = await firstNewVisibleAccountAbsentMarker(page, accountAbsentBaseline);
  if (accountAbsentEvidence) {
    return result({
      attempted: true,
      outcome: "account_absent",
      accountAbsentEvidence,
      reason: "password reset request explicitly reported that the account does not exist"
    });
  }
  const captchaFailure = await visibleRuntimeCaptchaFailure(page);
  if (captchaFailure) {
    captchaKind = normalizeSprint500CaptchaKind(captchaFailure, false) ?? "unknown_captcha";
    return result({
      attempted: true,
      outcome: "inconclusive",
      reason: `password_reset_captcha_rejected:${captchaFailure}`
    });
  }
  const requestFailure = await firstVisiblePasswordResetFailureMarker(page);
  if (requestFailure) {
    return result({ attempted: true, outcome: "inconclusive", reason: `password_reset_request_failed:${requestFailure}` });
  }
  if (
    !input.options.emailActivationBridge ||
    !input.activation?.candidateId ||
    !input.activation.emailAccountId ||
    !input.activation.domain
  ) {
    return result({ attempted: true, outcome: "inconclusive", reason: "password_reset_mailbox_bridge_unavailable" });
  }

  const pollResult = await input.options.emailActivationBridge.pollActivationLink({
    candidateId: input.activation.candidateId,
    siteId: input.activation.siteId ?? undefined,
    emailAccountId: input.activation.emailAccountId,
    domain: input.activation.domain,
    submittedAt,
    purpose: "password_reset",
    ...(input.options.emailActivationTimeoutMs
      ? { timeoutMs: input.options.emailActivationTimeoutMs }
      : {}),
    ...(input.options.emailActivationPollIntervalMs
      ? { pollIntervalMs: input.options.emailActivationPollIntervalMs }
      : {})
  });
  const resetUrls = [...new Set(
    (pollResult.activationUrls?.length ? pollResult.activationUrls : [pollResult.activationUrl])
      .filter((url): url is string => Boolean(url))
      .filter((url) => isSameSiteUrl(url, input.activation!.domain!))
  )].slice(0, 5);
  if (!pollResult.found || !resetUrls.length) {
    return result({
      attempted: true,
      outcome: "inconclusive",
      reason: pollResult.reason ?? "password_reset_link_not_found"
    });
  }

  let resetApplied = false;
  let lastFailure = "password_reset_form_not_found";
  for (const resetUrl of resetUrls) {
    const response = await page.goto(resetUrl, {
      waitUntil: "domcontentloaded",
      timeout: input.options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    }).catch((error) => {
      lastFailure = `password_reset_navigation_failed:${errorMessage(error)}`;
      return null;
    });
    if (response && response.status() >= 400) {
      lastFailure = `password_reset_http_${response.status()}`;
      continue;
    }
    const applyContract = await discoverSprint500PasswordResetApplyContract(page);
    if (!applyContract) {
      const failure = await firstVisiblePasswordResetFailureMarker(page);
      lastFailure = failure ? `password_reset_link_rejected:${failure}` : "password_reset_form_not_found";
      continue;
    }
    for (const selector of applyContract.passwordSelectors) {
      const password = page.locator(selector).first();
      await password.fill(input.session.password);
      await dispatchDetectedInputEvents(password, input.warnings);
    }
    await clickDetectedSubmit(
      page,
      { selector: applyContract.submitSelector, source: "detected", waitAfterSubmit: "settle" },
      input.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      input.warnings
    );
    await page.waitForTimeout(750);
    const failure = await firstVisiblePasswordResetFailureMarker(page);
    if (failure) {
      lastFailure = `password_reset_apply_failed:${failure}`;
      continue;
    }
    const formStillVisible = await page.locator(applyContract.passwordSelectors[0]!).first().isVisible().catch(() => false);
    const successMarker = await firstVisiblePasswordResetSuccessMarker(page);
    if (!successMarker && formStillVisible) {
      lastFailure = "password_reset_success_unverified";
      continue;
    }
    resetApplied = true;
    break;
  }
  if (!resetApplied) {
    return result({ attempted: true, outcome: "inconclusive", reason: lastFailure });
  }

  const loginVerified = await verifyDynamicPostRegistrationLogin(
    page,
    input.candidate,
    input.session,
    input.options,
    input.warnings,
    { allowExistingSessionEvidence: false }
  );
  return loginVerified
    ? result({ attempted: true, outcome: "verified", reason: "password reset completed and a fresh login was verified" })
    : result({ attempted: true, outcome: "inconclusive", reason: "password_reset_applied_login_unverified" });
}

async function fillSprint500PasswordResetIdentityFields(
  page: Page,
  contract: Sprint500PasswordResetRequestContract,
  session: Sprint500RegistrationSession,
  warnings: string[]
) {
  if (contract.identityModeSelector) {
    const mode = page.locator(contract.identityModeSelector).first();
    await mode.click({ force: true, timeout: 3_000 }).catch((error) => {
      warnings.push(`Password reset identity mode could not be selected: ${errorMessage(error)}`);
    });
    await page.waitForTimeout(150);
  }
  const fields = [
    {
      selector: contract.identitySelector,
      kind: contract.identityKind
    },
    ...(contract.identityModeSelector ? contract.companionIdentityFields : [])
  ];
  const filled = new Set<string>();
  for (const field of fields) {
    if (filled.has(field.selector)) continue;
    const value = field.kind === "username"
      ? session.username ?? session.email
      : session.email;
    const locator = page.locator(field.selector).first();
    if (!(await locator.isVisible().catch(() => false))) continue;
    await locator.fill(value);
    await dispatchDetectedInputEvents(locator, warnings);
    filled.add(field.selector);
  }
}

async function safelyUnlockSprint500PasswordResetSubmit(
  page: Page,
  contract: Sprint500PasswordResetRequestContract,
  exactCaptchaSolved: boolean
) {
  const submit = page.locator(contract.submitSelector).first();
  if (await submit.isEnabled().catch(() => false)) return;
  if (!exactCaptchaSolved) return;
  await page.waitForTimeout(500);
  if (await submit.isEnabled().catch(() => false)) return;
  await page.evaluate(({ identitySelector, submitSelector }) => {
    const identities = Array.from(document.querySelectorAll(identitySelector));
    const submits = Array.from(document.querySelectorAll(submitSelector));
    if (identities.length !== 1 || submits.length !== 1) return false;
    const identity = identities[0] as HTMLInputElement;
    const submit = submits[0] as HTMLButtonElement | HTMLInputElement;
    const form = identity.closest("form");
    if (!form || !form.contains(submit)) return false;
    const captchaResponses = Array.from(form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "textarea[name='g-recaptcha-response'], textarea[name='h-captcha-response'], input[name='cf-turnstile-response']"
    ));
    if (captchaResponses.length !== 1 || !captchaResponses[0]!.value.trim()) return false;
    if (!form.checkValidity()) return false;
    submit.disabled = false;
    submit.removeAttribute("disabled");
    for (const event of ["input", "change"]) {
      form.dispatchEvent(new Event(event, { bubbles: true }));
    }
    return true;
  }, {
    identitySelector: contract.identitySelector,
    submitSelector: contract.submitSelector
  }).catch(() => false);
}

async function discoverSprint500RecoveryCaptchaContract(
  page: Page,
  identitySelector: string
): Promise<{
  detectedKind: Sprint500SupportedCaptchaKind | "unknown_captcha" | null;
  contract: Sprint500RegistrationCaptchaContractNormalized | null;
}> {
  return page.evaluate((selector) => {
    type DetectedCaptchaKind =
      | "hcaptcha"
      | "turnstile"
      | "recaptcha_v2"
      | "recaptcha_v2_enterprise"
      | "recaptcha_v3"
      | "unknown_captcha";
    const identities = Array.from(document.querySelectorAll(selector));
    if (identities.length !== 1) return { detectedKind: null, contract: null };
    const scope = identities[0]!.closest("form, [role='form'], [role='dialog']");
    if (!scope) return { detectedKind: null, contract: null };
    const escape = (value: string) => globalThis.CSS?.escape
      ? globalThis.CSS.escape(value)
      : value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const selectorFor = (element: Element) => {
      const tag = element.tagName.toLowerCase();
      const id = element.id.trim();
      if (id) {
        const candidate = `${tag}#${escape(id)}`;
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      }
      const name = element.getAttribute("name")?.trim();
      if (name) {
        const candidate = `${tag}[name='${escape(name)}']`;
        if (document.querySelectorAll(candidate).length === 1) return candidate;
        const scopeId = scope.id.trim();
        if (
          scopeId &&
          scope.querySelectorAll(candidate).length === 1 &&
          document.querySelectorAll(`${scope.tagName.toLowerCase()}#${escape(scopeId)}`).length === 1
        ) {
          return `${scope.tagName.toLowerCase()}#${escape(scopeId)} ${candidate}`;
        }
      }
      return null;
    };
    type CaptchaCapture = {
      kind?: string;
      siteKey?: string;
      action?: string;
      responseSelector?: string;
      scopeSelector?: string;
    };
    const allCaptured = ((window as typeof window & {
      __veriflowCaptchaContracts?: CaptchaCapture[];
    }).__veriflowCaptchaContracts ?? []).filter((entry) =>
      Boolean(entry.kind && entry.siteKey && entry.responseSelector)
    );
    const captured = allCaptured.filter((entry) => {
      if (!entry.scopeSelector) return allCaptured.length === 1;
      const capturedScope = document.querySelector(entry.scopeSelector);
      return Boolean(
        capturedScope &&
        (capturedScope === scope || scope.contains(capturedScope) || capturedScope.contains(scope))
      );
    });
    if (captured.length > 1) return { detectedKind: "unknown_captcha", contract: null };
    const capture = captured[0] ?? null;
    const widgets = Array.from(scope.querySelectorAll(
      ".h-captcha[data-sitekey], .g-recaptcha[data-sitekey], .cf-turnstile[data-sitekey], [data-hcaptcha-widget-id][data-sitekey]"
    ));
    if (widgets.length > 1) return { detectedKind: "unknown_captcha", contract: null };
    const widget = widgets[0] ?? null;
    const iframe = scope.querySelector<HTMLIFrameElement>(
      "iframe[src*='hcaptcha.com'], iframe[src*='recaptcha'], iframe[src*='turnstile']"
    );
    const signal = `${widget?.className ?? ""} ${widget?.getAttribute("data-hcaptcha-widget-id") ?? ""} ${iframe?.src ?? ""}`.toLowerCase();
    const capturedKind = capture?.kind &&
      ["hcaptcha", "turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3"].includes(capture.kind)
      ? capture.kind as Exclude<DetectedCaptchaKind, "unknown_captcha">
      : null;
    const detectedKind: DetectedCaptchaKind | null = /hcaptcha|h-captcha/.test(signal) ||
      scope.querySelector("textarea[name='h-captcha-response']")
      ? "hcaptcha"
      : /turnstile/.test(signal) || scope.querySelector("input[name='cf-turnstile-response']")
        ? "turnstile"
        : /recaptcha/.test(signal) || scope.querySelector("textarea[name='g-recaptcha-response']")
          ? "recaptcha_v2"
          : capturedKind
            ? capturedKind
            : scope.querySelector(
                "[class*='captcha' i], [id*='captcha' i], [name*='captcha' i], img[src*='captcha' i]"
              )
              ? "unknown_captcha"
              : null;
    if (!detectedKind) return { detectedKind: null, contract: null };
    if (detectedKind === "unknown_captcha") return { detectedKind, contract: null };
    let frameSiteKey: string | null = null;
    try {
      const frameUrl = iframe?.src ? new URL(iframe.src, location.href) : null;
      frameSiteKey = frameUrl?.searchParams.get("sitekey") ?? frameUrl?.searchParams.get("k") ?? null;
    } catch {
      frameSiteKey = null;
    }
    const siteKey = widget?.getAttribute("data-sitekey")?.trim() || frameSiteKey || capture?.siteKey || null;
    const response = detectedKind === "hcaptcha"
      ? scope.querySelector("textarea[name='h-captcha-response']")
      : detectedKind === "turnstile"
        ? scope.querySelector("input[name='cf-turnstile-response']")
        : scope.querySelector("textarea[name='g-recaptcha-response']");
    const responseSelector = response ? selectorFor(response) : capture?.responseSelector ?? null;
    if (!siteKey || !responseSelector || document.querySelectorAll(responseSelector).length !== 1) {
      return { detectedKind, contract: null };
    }
    return {
      detectedKind,
      contract: {
        kind: detectedKind,
        siteKey,
        responseSelector,
        ...(capture?.scopeSelector ? { scopeSelector: capture.scopeSelector } : {}),
        ...(capture?.action ? { action: capture.action } : {})
      }
    };
  }, identitySelector).catch(() => ({ detectedKind: null, contract: null })) as Promise<{
    detectedKind: Sprint500SupportedCaptchaKind | "unknown_captcha" | null;
    contract: Sprint500RegistrationCaptchaContractNormalized | null;
  }>;
}

async function openSprint500PasswordResetSurface(
  page: Page,
  candidate: Sprint500ReadyNoCaptchaCandidate,
  options: Sprint500RegistrationExecutorOptions
) {
  if (await clickStrongSprint500PasswordResetTrigger(page)) return true;

  const sameSiteResetUrls = await page.evaluate(() => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const currentHost = location.hostname.toLowerCase().replace(/^www\./, "");
    const sameSite = (hostname: string) => {
      const host = hostname.toLowerCase().replace(/^www\./, "");
      return host === currentHost || host.endsWith(`.${currentHost}`) || currentHost.endsWith(`.${host}`);
    };
    return Array.from(document.querySelectorAll<HTMLElement>(
      "a[href], form[action], [data-href], [data-url], [data-action], [data-popup], link[href]"
    ))
      .map((element, index) => {
        const rawTarget = element instanceof HTMLAnchorElement || element instanceof HTMLLinkElement
          ? element.href
          : element instanceof HTMLFormElement
            ? element.action
            : element.getAttribute("data-href") ??
              element.getAttribute("data-url") ??
              element.getAttribute("data-action") ??
              element.getAttribute("data-popup");
        if (!rawTarget) return null;
        let url: URL;
        try {
          url = new URL(rawTarget, location.href);
        } catch {
          return null;
        }
        const signal = [
          element.textContent,
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          element.getAttribute("name"),
          element.id,
          element.getAttribute("rel"),
          url.pathname,
          url.search,
          url.hash
        ].filter(Boolean).join(" ").toLowerCase();
        if (!["http:", "https:"].includes(url.protocol) || !sameSite(url.hostname)) return null;
        let score = visible(element) ? 20 : 0;
        if (/forgot|forget|reset|recover|recovery|lost.?password|password.*lost|account.?help|забыли.*парол|восстанов.*парол|passwort.*vergess|passwort.*zur[üu]ck|mot de passe.*oubli|r[ée]initial.*mot de passe|olvid.*contrase|restablec.*contrase|esquec.*senha|redefin.*senha|忘记密码|找回密码|重置密码/.test(signal)) score += 100;
        if (/password|forgot|reset|recover|lost/.test(`${url.pathname}${url.search}`.toLowerCase())) score += 40;
        if (/user.?name|forgot[_-]?username/.test(signal)) score -= 160;
        if (/register|sign.?up|oauth|sso|google|facebook|apple|pricing|subscribe/.test(signal)) score -= 120;
        return score > 60 ? { url: url.href, score, index } : null;
      })
      .filter((value): value is { url: string; score: number; index: number } => Boolean(value))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .filter((value, index, all) => all.findIndex((candidate) => candidate.url === value.url) === index)
      .slice(0, 8)
      .map((value) => value.url);
  }).catch(() => []);
  for (const sameSiteResetUrl of Array.isArray(sameSiteResetUrls) ? sameSiteResetUrls : []) {
    await page.goto(sameSiteResetUrl, {
      waitUntil: "domcontentloaded",
      timeout: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    }).catch(() => undefined);
    if (await discoverSprint500PasswordResetRequestContract(page)) return true;
    if (await clickStrongSprint500PasswordResetTrigger(page)) return true;
  }

  const resetButton = page.getByRole("button", {
    name: /forgot|reset|recover|lost.*password|забыли.*парол|восстанов.*парол|passwort.*vergess|mot de passe.*oubli|olvid.*contrase|esquec.*senha|忘记密码|找回密码/i
  }).first();
  if (await resetButton.isVisible().catch(() => false)) {
    const clicked = await resetButton.click({ timeout: 5_000, noWaitAfter: true }).then(() => true, () => false);
    if (clicked) {
      await page.waitForTimeout(500);
      if (await discoverSprint500PasswordResetRequestContract(page)) return true;
    }
  }

  if (options.existingAccountRecoveryDiscoveryEnabled === false) return false;
  if (await openSprint500RecoveryLoginHop(page, candidate, options)) return true;

  const origins: string[] = [];
  for (const rawUrl of [
    page.url(),
    candidate.registrationMap.postRegistrationLoginMap?.loginUrl,
    candidate.registrationMap.registrationUrl
  ]) {
    if (!rawUrl) continue;
    try {
      const origin = new URL(rawUrl).origin;
      if (!origins.includes(origin)) origins.push(origin);
    } catch {
      // Ignore malformed stored URLs and continue with the remaining trusted origins.
    }
  }
  if (!origins.length) return false;
  const resetPaths = await sprint500PasswordResetPathCandidates(page, candidate);
  for (const origin of origins) {
    for (const path of resetPaths) {
      const response = await page.goto(new URL(path, origin).href, {
        waitUntil: "domcontentloaded",
        timeout: Math.min(options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS, 10_000)
      }).catch(() => null);
      if (response && response.status() >= 400) continue;
      if (await discoverSprint500PasswordResetRequestContract(page)) return true;
      if (await clickStrongSprint500PasswordResetTrigger(page)) return true;
    }
  }
  return false;
}

async function sprint500PasswordResetPathCandidates(
  page: Page,
  candidate: Sprint500ReadyNoCaptchaCandidate
) {
  const platformSignal = await page.evaluate(() => [
    document.querySelector("meta[name='generator']")?.getAttribute("content"),
    document.documentElement.getAttribute("data-discourse"),
    document.body?.className,
    document.documentElement.innerHTML.slice(0, 80_000)
  ].filter(Boolean).join(" ").toLowerCase()).catch(() => "");
  const storedSignal = [
    candidate.registrationMap.registrationUrl,
    candidate.registrationMap.postRegistrationLoginMap?.loginUrl
  ].filter(Boolean).join(" ").toLowerCase();
  const signal = `${platformSignal} ${storedSignal}`;
  const common = [
    "/forgot-password",
    "/forgot_password",
    "/password/forgot",
    "/password/new",
    "/password/reset",
    "/password_resets/new",
    "/reset-password",
    "/reset_password",
    "/account/forgot-password",
    "/account/password/reset",
    "/account/recovery",
    "/auth/forgot-password",
    "/auth/reset-password",
    "/auth/password/reset",
    "/user/password",
    "/user/reset-password",
    "/users/password/new",
    "/members/password/new",
    "/identity/account/forgot-password",
    "/password-forgotten",
    "/password-recovery",
    "/forgotten-password",
    "/passwort-vergessen",
    "/passwort-vergessen/",
    "/mot-de-passe-oublie",
    "/contrasena-olvidada",
    "/login-modal",
    "/login/modal",
    "/gk-framework/auth/password-forgotten/modal",
    "/lostpassword",
    "/lost-password",
    "/recover",
    "/recovery",
    "/#/forgot-password",
    "/#/reset-password"
  ];
  const platformSpecific: string[] = [];
  if (/wordpress|wp-content|wp-login/.test(signal)) {
    platformSpecific.push("/wp-login.php?action=lostpassword");
  }
  if (/phpbb|ucp\.php/.test(signal)) {
    platformSpecific.push("/ucp.php?mode=sendpassword");
  }
  if (/xenforo|xf-|lost-password/.test(signal)) {
    platformSpecific.push("/index.php?lost-password/", "/index.php?account/lost-password");
  }
  if (/simple machines|smf_|action=register/.test(signal)) {
    platformSpecific.push("/index.php?action=reminder");
  }
  if (/mybb|member\.php/.test(signal)) {
    platformSpecific.push("/member.php?action=lostpw");
  }
  if (/invision|ipslayout|ipscommunity/.test(signal)) {
    platformSpecific.push("/lostpassword/", "/index.php?/lostpassword/");
  }
  if (/discuz|member\.php\?mod=register/.test(signal)) {
    platformSpecific.push("/member.php?mod=lostpasswd");
  }
  if (/drupal|user-register-form/.test(signal)) {
    platformSpecific.push("/user/password");
  }
  if (/discourse|ember-application/.test(signal)) {
    platformSpecific.push("/password-reset");
  }
  return [...new Set([...platformSpecific, ...common])].slice(0, 20);
}

export async function clickStrongSprint500PasswordResetTrigger(page: Page) {
  const resetTriggerIndex = await page.evaluate(() => {
    const roots: Array<Document | ShadowRoot> = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of Array.from(roots[index]!.querySelectorAll("*"))) {
        if (element.shadowRoot && !roots.includes(element.shadowRoot)) roots.push(element.shadowRoot);
      }
    }
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const currentHost = location.hostname.toLowerCase().replace(/^www\./, "");
    const sameSite = (hostname: string) => {
      const host = hostname.toLowerCase().replace(/^www\./, "");
      return host === currentHost || host.endsWith(`.${currentHost}`) || currentHost.endsWith(`.${host}`);
    };
    const elements = roots.flatMap((root) => Array.from(root.querySelectorAll<HTMLElement>(
      "a[href], a[data-popup], button, [role='button'], input[type='button'], input[type='submit'], [data-href], [data-url], [data-action], [data-popup]"
    )));
    const matches = elements.map((element, index) => {
      let url: URL | null = null;
      const rawTarget = element instanceof HTMLAnchorElement
        ? element.href
        : element.getAttribute("data-href") ??
          element.getAttribute("data-url") ??
          element.getAttribute("data-action") ??
          element.getAttribute("data-popup");
      if (rawTarget) {
        try {
          url = new URL(rawTarget, location.href);
        } catch {
          url = null;
        }
        if (url && (!["http:", "https:"].includes(url.protocol) || !sameSite(url.hostname))) return null;
      }
      const signal = [
        element.textContent,
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.getAttribute("value"),
        url?.pathname,
        url?.search
      ].filter(Boolean).join(" ").toLowerCase();
      let score = 0;
      if (
        /forgot.*password|reset.*password|recover.*password|lost.?password|password.*forgot|password.*reset|can.?t (?:log|sign) in|trouble (?:logging|signing) in|account help|need help|забыли.*парол|восстанов.*парол|не могу войти|passwort.*vergess|mot de passe.*oubli|olvid.*contrase|esquec.*senha|忘记密码|找回密码/.test(
          signal
        )
      ) score += 120;
      if (/forgot|reset|recover|lost.?password/.test(`${url?.pathname ?? ""}${url?.search ?? ""}`)) score += 50;
      if (/user.?name|forgot[_-]?username/.test(signal)) score -= 120;
      if (/register|sign.?up|create.?account|oauth|sso|google|facebook|apple/.test(signal)) score -= 140;
      return visible(element) && score > 0 ? { index, score } : null;
    }).filter((entry): entry is { index: number; score: number } => Boolean(entry));
    return matches.sort((left, right) => right.score - left.score || left.index - right.index)[0]?.index ?? null;
  }).catch(() => null);
  if (resetTriggerIndex !== null) {
    const triggerCollection = page.locator(
      "a[href], a[data-popup], button, [role='button'], input[type='button'], input[type='submit'], [data-href], [data-url], [data-action], [data-popup]"
    );
    const trigger = typeof (triggerCollection as Locator & { nth?: unknown }).nth === "function"
      ? triggerCollection.nth(resetTriggerIndex)
      : triggerCollection.first();
    const clicked = await trigger.click({ timeout: 5_000, noWaitAfter: true }).then(() => true, () => false);
    if (clicked) {
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(750);
      if (await discoverSprint500PasswordResetRequestContract(page)) return true;
    }
  }
  return false;
}

async function openSprint500RecoveryLoginHop(
  page: Page,
  candidate: Sprint500ReadyNoCaptchaCandidate,
  options: Sprint500RegistrationExecutorOptions
) {
  if (await clickStrongSprint500LoginTrigger(page)) {
    if (await discoverSprint500PasswordResetRequestContract(page)) return true;
    if (await clickStrongSprint500PasswordResetTrigger(page)) return true;
  }
  const findLoginTargets = () => page.evaluate(() => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const currentHost = location.hostname.toLowerCase().replace(/^www\./, "");
    const sameSite = (hostname: string) => {
      const host = hostname.toLowerCase().replace(/^www\./, "");
      return host === currentHost || host.endsWith(`.${currentHost}`) || currentHost.endsWith(`.${host}`);
    };
    return Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
      .filter(visible)
      .map((anchor, index) => {
        let url: URL;
        try {
          url = new URL(anchor.href, location.href);
        } catch {
          return null;
        }
        const signal = [
          anchor.textContent,
          anchor.getAttribute("aria-label"),
          anchor.getAttribute("title"),
          url.pathname,
          url.search
        ].filter(Boolean).join(" ").toLowerCase();
        if (!["http:", "https:"].includes(url.protocol) || !sameSite(url.hostname)) return null;
        let score = 0;
        if (/log.?in|sign.?in|member.?login|account.?login|войти|вход|connexion|se connecter|anmelden|einloggen|iniciar sesi[oó]n|acceder|entrar|登录|登入/.test(signal)) score += 100;
        if (/login|signin|sign-in|auth|session/.test(url.pathname.toLowerCase())) score += 40;
        if (/register|sign.?up|create.?account|forgot|reset|recover|oauth|sso|google|facebook|apple|pricing/.test(signal)) score -= 140;
        return score > 0 ? { url: url.href, score, index } : null;
      })
      .filter((value): value is { url: string; score: number; index: number } => Boolean(value))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .filter((value, index, all) => all.findIndex((candidate) => candidate.url === value.url) === index)
      .slice(0, 5)
      .map((value) => value.url);
  }).catch(() => []);
  const candidateUrls: string[] = [];
  const pushCandidate = (value: string | undefined) => {
    if (!value) return;
    try {
      const url = new URL(value);
      const domain = candidate.domain ?? new URL(candidate.registrationMap.registrationUrl).hostname;
      if (isSameSiteUrl(url.href, domain) && !candidateUrls.includes(url.href)) candidateUrls.push(url.href);
    } catch {
      // Ignore malformed stored URLs and keep the recovery search fail-closed.
    }
  };
  pushCandidate(candidate.registrationMap.postRegistrationLoginMap?.loginUrl);
  pushCandidate(candidate.registrationMap.registrationUrl);
  try {
    pushCandidate(new URL("/", candidate.registrationMap.registrationUrl).href);
  } catch {
    // The registration URL was validated before execution.
  }

  for (const candidateUrl of candidateUrls.slice(0, 3)) {
    if (candidateUrl !== page.url()) {
      await page.goto(candidateUrl, {
        waitUntil: "domcontentloaded",
        timeout: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
      }).catch(() => undefined);
    }
    if (await discoverSprint500PasswordResetRequestContract(page)) return true;
    if (await clickStrongSprint500PasswordResetTrigger(page)) return true;
    if (await clickStrongSprint500LoginTrigger(page)) {
      if (await discoverSprint500PasswordResetRequestContract(page)) return true;
      if (await clickStrongSprint500PasswordResetTrigger(page)) return true;
    }
    const loginTargets = await findLoginTargets();
    for (const loginTarget of Array.isArray(loginTargets) ? loginTargets : []) {
      if (loginTarget === page.url()) continue;
      await page.goto(loginTarget, {
        waitUntil: "domcontentloaded",
        timeout: options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
      }).catch(() => undefined);
      if (await discoverSprint500PasswordResetRequestContract(page)) return true;
      if (await clickStrongSprint500PasswordResetTrigger(page)) return true;
    }
  }
  return false;
}

export async function clickStrongSprint500LoginTrigger(page: Page) {
  const selector = await page.evaluate(() => {
    const roots: Array<Document | ShadowRoot> = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of Array.from(roots[index]!.querySelectorAll("*"))) {
        if (element.shadowRoot && !roots.includes(element.shadowRoot)) roots.push(element.shadowRoot);
      }
    }
    const deepQueryAll = (query: string) => roots.flatMap((root) => {
      try {
        return Array.from(root.querySelectorAll<HTMLElement>(query));
      } catch {
        return [];
      }
    });
    const visible = (element: HTMLElement) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const escape = (value: string) => globalThis.CSS?.escape
      ? globalThis.CSS.escape(value)
      : value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const candidates = deepQueryAll(
      "a[href], button, [role='button'], [title], [data-popup], [data-href], [data-url], [data-action]"
    )
      .filter(visible)
      .map((element, index) => {
        const signal = [
          element.textContent,
          element.getAttribute("title"),
          element.getAttribute("aria-label"),
          element.getAttribute("value"),
          element.getAttribute("data-popup"),
          element.getAttribute("data-href"),
          element.getAttribute("data-url"),
          element.getAttribute("data-action")
        ].filter(Boolean).join(" ").toLowerCase();
        let score = 0;
        if (/^(?:\s|.){0,20}(?:log.?in|sign.?in|войти|вход|connexion|se connecter|anmelden|einloggen|iniciar sesi[oó]n|acceder|entrar|登录|登入)(?:\s|.){0,40}$/.test(signal)) {
          score += 100;
        }
        if (/login|sign.?in|auth/.test(signal)) score += 30;
        if (/register|sign.?up|create.?account|forgot|reset|recover|oauth|facebook|google|apple/.test(signal)) score -= 120;
        return score > 0 ? { element, score, index } : null;
      })
      .filter((entry): entry is { element: HTMLElement; score: number; index: number } => Boolean(entry))
      .sort((left, right) => right.score - left.score || left.index - right.index);
    const target = candidates[0]?.element;
    if (!target) return null;
    const tag = target.tagName.toLowerCase();
    if (target.id) return `${tag}#${escape(target.id)}`;
    for (const attribute of ["title", "data-popup", "data-href", "data-url", "data-action"]) {
      const value = target.getAttribute(attribute)?.trim();
      if (!value) continue;
      const candidate = `${tag}[${attribute}='${escape(value)}']`;
      if (deepQueryAll(candidate).length === 1) return candidate;
    }
    target.setAttribute("data-veriflow-login-trigger", "true");
    return "[data-veriflow-login-trigger='true']";
  }).catch(() => null);
  if (!selector) return false;
  const clicked = await page.locator(selector).first()
    .click({ timeout: 5_000, noWaitAfter: true })
    .then(() => true, () => false);
  if (!clicked) return false;
  await page.waitForTimeout(750);
  return true;
}

export async function discoverSprint500PasswordResetRequestContract(
  page: Page
): Promise<Sprint500PasswordResetRequestContract | null> {
  return page.evaluate(() => {
    const roots: Array<Document | ShadowRoot> = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of Array.from(roots[index]!.querySelectorAll("*"))) {
        if (element.shadowRoot && !roots.includes(element.shadowRoot)) roots.push(element.shadowRoot);
      }
    }
    const deepQueryAll = (selector: string) => roots.flatMap((root) => {
      try {
        return Array.from(root.querySelectorAll(selector));
      } catch {
        return [];
      }
    });
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const escape = (value: string) => globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const selectorFor = (element: Element, scope: Element) => {
      const tag = element.tagName.toLowerCase();
      const id = element.id.trim();
      if (id) {
        const selector = `${tag}#${escape(id)}`;
        if (deepQueryAll(selector).length === 1) return selector;
      }
      const name = element.getAttribute("name")?.trim();
      if (name) {
        const selector = `${tag}[name='${escape(name)}']`;
        if (scope.querySelectorAll(selector).length === 1) {
          const scopeId = scope.id.trim();
          if (
            scopeId &&
            deepQueryAll(`${scope.tagName.toLowerCase()}#${escape(scopeId)}`).length === 1
          ) {
            return `${scope.tagName.toLowerCase()}#${escape(scopeId)} ${selector}`;
          }
          if (deepQueryAll(selector).length === 1) return selector;
        }
      }
      const segments: string[] = [];
      let current: Element | null = element;
      while (current && current !== scope) {
        const parent: Element | null = current.parentElement;
        if (!parent) return null;
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
        const position = siblings.indexOf(current) + 1;
        segments.unshift(siblings.length > 1
          ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
          : current.tagName.toLowerCase());
        current = parent;
      }
      const scopeId = scope.id.trim();
      if (
        scopeId &&
        deepQueryAll(`${scope.tagName.toLowerCase()}#${escape(scopeId)}`).length === 1
      ) {
        const selector = `${scope.tagName.toLowerCase()}#${escape(scopeId)} > ${segments.join(" > ")}`;
        return deepQueryAll(selector).length === 1 ? selector : null;
      }
      current = scope;
      while (current && current !== document.body) {
        const parent: Element | null = current.parentElement;
        if (!parent) return null;
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
        const position = siblings.indexOf(current) + 1;
        segments.unshift(siblings.length > 1
          ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
          : current.tagName.toLowerCase());
        current = parent;
      }
      const selector = `body > ${segments.join(" > ")}`;
      return deepQueryAll(selector).length === 1 ? selector : null;
    };
    const signal = (element: Element) => [
      element.getAttribute("name"),
      element.id,
      element.getAttribute("placeholder"),
      element.getAttribute("aria-label"),
      element.getAttribute("autocomplete"),
      element.textContent
    ].filter(Boolean).join(" ").toLowerCase();
    const forms = deepQueryAll("form, [role='form'], [role='dialog'], main, section, div")
      .filter(visible)
      .map((scope, index) => {
        const passwords = Array.from(scope.querySelectorAll<HTMLInputElement>("input[type='password']")).filter(visible);
        const identities = Array.from(scope.querySelectorAll<HTMLInputElement>("input[type='email'], input[type='text'], input:not([type])"))
          .filter((element) => visible(element) && /email|e-?mail|user|login|account|почт|邮箱|电子邮件|correo|courriel|benutzer|usuario|utilisateur|帳戶|账号/.test(signal(element)));
        const submits = Array.from(scope.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
          "button, input[type='submit'], input[type='button'], input[type='image'], [role='button']"
        )).filter(visible);
        const scopeSignal = [
          scope.id,
          scope.getAttribute("name"),
          scope.getAttribute("action"),
          scope.textContent
        ].filter(Boolean).join(" ").toLowerCase();
        const score = passwords.length === 0 && identities.length >= 1 && submits.length >= 1 &&
          /(?:forgot|forget|reset|recover|lost).{0,40}password|password.{0,40}(?:forgot|forget|reset|recover|lost)|sendpassword|lostpassword|забыли.*парол|восстанов.*парол|passwort.{0,40}(?:vergess|zurücksetz)|mot de passe.{0,40}(?:oubli|réinitial)|(?:olvid|restablec).{0,40}contrase|(?:esquec|redefin).{0,40}senha|忘记密码|找回密码|重置密码/.test(scopeSignal)
          ? 100
          : -100;
        const identity = identities.find((element) => element.type === "email" || /email|e-?mail|почт|邮箱|电子邮件|correo|courriel/.test(signal(element)))
          ?? identities[0];
        const submit = submits.find((element) =>
          /send|submit|continue|reset|recover|forgot|instruction|email|восстанов|отправ/.test(signal(element))
        ) ?? submits.find((element) => element.getAttribute("type")?.toLowerCase() === "submit")
          ?? submits[0];
        return {
          scope,
          score,
          identities,
          identity,
          submit,
          controls: scope.querySelectorAll("input, button, [role='button']").length,
          index
        };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) =>
        right.score - left.score ||
        left.controls - right.controls ||
        left.index - right.index
      );
    const match = forms[0];
    if (!match?.identity || !match.submit) return null;
    const scope = match.scope;
    if (!scope || !scope.contains(match.submit)) return null;
    const identitySelector = selectorFor(match.identity, scope);
    const submitSelector = selectorFor(match.submit, scope);
    const identitySignal = signal(match.identity);
    const identityKind = match.identity.type === "email" || /email|e-?mail|почт|邮箱|电子邮件|correo|courriel/.test(identitySignal)
      ? "email"
      : "username";
    const identityContainer = match.identity.closest(
      ".control-group, .form-group, .field, .input-group, fieldset, label"
    );
    const modeRadios = Array.from(scope.querySelectorAll<HTMLInputElement>("input[type='radio']"))
      .map((radio, index) => {
        const radioSignal = [
          signal(radio),
          radio.closest("label, .control-group, .form-group, .field")?.textContent
        ].filter(Boolean).join(" ").toLowerCase();
        let score = radio.checked ? 10 : 0;
        if (identityContainer?.contains(radio) || radio.closest(".control-group, .form-group, .field") === identityContainer) {
          score += 100;
        }
        if (identityKind === "email" && /email|e-?mail|почт|邮箱|电子邮件|correo|courriel/.test(radioSignal)) score += 60;
        if (identityKind === "username" && /user|login|account|пользоват|логин|benutzer|usuario|utilisateur|账号/.test(radioSignal)) score += 60;
        return { radio, score, index };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.index - right.index);
    const identityModeSelector = modeRadios[0]
      ? selectorFor(modeRadios[0].radio, scope)
      : null;
    const companionIdentityFields = identityModeSelector
      ? match.identities
          .filter((element) => element !== match.identity && element.required)
          .map((element) => {
            const selector = selectorFor(element, scope);
            const elementSignal = signal(element);
            const kind = element.type === "email" || /email|e-?mail|почт|邮箱|电子邮件|correo|courriel/.test(elementSignal)
              ? "email" as const
              : "username" as const;
            return selector ? { selector, kind } : null;
          })
          .filter((entry): entry is { selector: string; kind: "email" | "username" } => Boolean(entry))
      : [];
    return identitySelector && submitSelector
      ? {
          identitySelector,
          submitSelector,
          identityKind,
          ...(identityModeSelector ? { identityModeSelector } : {}),
          companionIdentityFields
        }
      : null;
  }).catch(() => null) as Promise<Sprint500PasswordResetRequestContract | null>;
}

async function discoverSprint500PasswordResetApplyContract(page: Page) {
  return page.evaluate(() => {
    const roots: Array<Document | ShadowRoot> = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of Array.from(roots[index]!.querySelectorAll("*"))) {
        if (element.shadowRoot && !roots.includes(element.shadowRoot)) roots.push(element.shadowRoot);
      }
    }
    const deepQueryAll = (selector: string) => roots.flatMap((root) => {
      try {
        return Array.from(root.querySelectorAll(selector));
      } catch {
        return [];
      }
    });
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const escape = (value: string) => globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const selectorFor = (element: Element, scope: Element) => {
      const tag = element.tagName.toLowerCase();
      const id = element.id.trim();
      if (id) {
        const selector = `${tag}#${escape(id)}`;
        if (deepQueryAll(selector).length === 1) return selector;
      }
      const name = element.getAttribute("name")?.trim();
      if (name) {
        const selector = `${tag}[name='${escape(name)}']`;
        if (scope.querySelectorAll(selector).length === 1) {
          const scopeId = scope.id.trim();
          if (
            scopeId &&
            deepQueryAll(`${scope.tagName.toLowerCase()}#${escape(scopeId)}`).length === 1
          ) {
            return `${scope.tagName.toLowerCase()}#${escape(scopeId)} ${selector}`;
          }
          if (deepQueryAll(selector).length === 1) return selector;
        }
      }
      const segments: string[] = [];
      let current: Element | null = element;
      while (current && current !== scope) {
        const parent: Element | null = current.parentElement;
        if (!parent) return null;
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
        const position = siblings.indexOf(current) + 1;
        segments.unshift(siblings.length > 1
          ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
          : current.tagName.toLowerCase());
        current = parent;
      }
      const scopeId = scope.id.trim();
      if (
        scopeId &&
        deepQueryAll(`${scope.tagName.toLowerCase()}#${escape(scopeId)}`).length === 1
      ) {
        const selector = `${scope.tagName.toLowerCase()}#${escape(scopeId)} > ${segments.join(" > ")}`;
        return deepQueryAll(selector).length === 1 ? selector : null;
      }
      return null;
    };
    const elementSignal = (element: Element) => [
      element.getAttribute("name"),
      element.id,
      element.getAttribute("value"),
      element.getAttribute("aria-label"),
      element.textContent
    ].filter(Boolean).join(" ").toLowerCase();
    const forms = deepQueryAll("form, [role='form'], [role='dialog']")
      .filter(visible)
      .map((scope, index) => {
        const passwords = Array.from(scope.querySelectorAll<HTMLInputElement>("input[type='password']")).filter(visible);
        const submits = Array.from(scope.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input[type='submit'], input[type='button']"))
          .filter((element) => visible(element) && /save|submit|continue|reset|change|update|сохран|измен|восстанов/.test(elementSignal(element)));
        const scopeSignal = [
          scope.id,
          scope.getAttribute("name"),
          scope.getAttribute("action"),
          scope.textContent
        ].filter(Boolean).join(" ").toLowerCase();
        const score = passwords.length >= 1 && passwords.length <= 2 && submits.length >= 1 &&
          /password|reset|new pass|change pass|нов.*парол|измен.*парол|восстанов.*парол/.test(scopeSignal)
          ? 100 - index
          : -100;
        return { score, passwords, submit: submits[0] };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score);
    const match = forms[0];
    if (!match?.submit) return null;
    const scope = match.passwords[0]?.closest("form, [role='form'], [role='dialog']");
    if (!scope || !scope.contains(match.submit)) return null;
    const passwordSelectors = match.passwords.map((element) => selectorFor(element, scope));
    const submitSelector = selectorFor(match.submit, scope);
    return passwordSelectors.every(Boolean) && submitSelector
      ? { passwordSelectors: passwordSelectors as string[], submitSelector }
      : null;
  }).catch(() => null);
}

async function openFreshSprint500LoginSurface(
  page: Page,
  allowExistingSessionEvidence: boolean
) {
  const findTarget = () => page.evaluate(() => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const currentHost = location.hostname.toLowerCase().replace(/^www\./, "");
    const sameSite = (hostname: string) => {
      const host = hostname.toLowerCase().replace(/^www\./, "");
      return host === currentHost || host.endsWith(`.${currentHost}`) || currentHost.endsWith(`.${host}`);
    };
    return Array.from(document.querySelectorAll("a[href]"))
      .filter(visible)
      .map((element, index) => {
        const anchor = element as HTMLAnchorElement;
        let url: URL;
        try {
          url = new URL(anchor.href, location.href);
        } catch {
          return null;
        }
        const signal = `${anchor.textContent ?? ""} ${anchor.getAttribute("aria-label") ?? ""} ${url.pathname}`.toLowerCase();
        if (!["http:", "https:"].includes(url.protocol) || !sameSite(url.hostname)) return null;
        if (/google|facebook|apple|github|twitter|linkedin|oauth|sso/.test(signal)) return null;
        let score = 0;
        if (/log.?in|sign.?in|member.?login|account.?login/.test(signal)) score += 100;
        if (/login|signin|sign-in/.test(url.pathname.toLowerCase())) score += 40;
        if (/register|sign.?up|create.?account|forgot|reset|pricing/.test(signal)) score -= 100;
        return score > 0 ? { url: url.href, score, index } : null;
      })
      .filter((value): value is { url: string; score: number; index: number } => Boolean(value))
      .sort((left, right) => right.score - left.score || left.index - right.index)[0]?.url ?? null;
  }).catch(() => null);
  const openTarget = async () => {
    const target = await findTarget();
    if (!target || target === page.url()) return false;
    await page.goto(target, { waitUntil: "domcontentloaded" });
    return true;
  };
  if (await openTarget()) return true;

  const clickLoginButton = async () => {
    const button = page.getByRole("button", {
      name: /log.?in|sign.?in|member.?login|войти|вход|connexion|se connecter|anmelden|einloggen|iniciar sesi[oó]n|acceder|entrar|登录|登入/i
    }).first();
    if (!(await button.isVisible().catch(() => false))) return false;
    return button.click({ timeout: 5_000, noWaitAfter: true }).then(async () => {
      await page.waitForTimeout(500);
      return true;
    }, () => false);
  };
  if (await clickLoginButton()) return true;

  let origin: string | null = null;
  try {
    origin = new URL(page.url()).origin;
  } catch {
    origin = null;
  }
  if (!origin) return false;

  if (new URL(page.url()).pathname !== "/") {
    await page.goto(origin, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    if (await openTarget()) return true;
    if (await clickLoginButton()) return true;
  }

  for (const path of [
    "/login",
    "/signin",
    "/sign-in",
    "/account/login",
    "/members/login",
    "/users/sign_in",
    "/auth/login",
    "/session/new"
  ]) {
    await page.goto(new URL(path, origin).href, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    if (allowExistingSessionEvidence && await authenticatedSurfaceHasHardEvidence(page)) return true;
    if (await discoverSprint500RuntimeLoginContract(page)) return true;
  }
  return false;
}

async function discoverSprint500RuntimeLoginContract(page: Page) {
  return page.evaluate(() => {
    const roots: Array<Document | ShadowRoot> = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of Array.from(roots[index]!.querySelectorAll("*"))) {
        if (element.shadowRoot && !roots.includes(element.shadowRoot)) roots.push(element.shadowRoot);
      }
    }
    const deepQueryAll = (selector: string) => roots.flatMap((root) => {
      try {
        return Array.from(root.querySelectorAll(selector));
      } catch {
        return [];
      }
    });
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const escape = (value: string) => globalThis.CSS?.escape
      ? globalThis.CSS.escape(value)
      : value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const selectorFor = (element: Element, scope: Element) => {
      const tag = element.tagName.toLowerCase();
      const id = element.id.trim();
      if (id && deepQueryAll(`${tag}#${escape(id)}`).length === 1) return `${tag}#${escape(id)}`;
      const name = element.getAttribute("name")?.trim();
      if (name) {
        const selector = `${tag}[name='${escape(name)}']`;
        if (scope.querySelectorAll(selector).length === 1) {
          const formId = scope.id.trim();
          if (
            formId &&
            deepQueryAll(`${scope.tagName.toLowerCase()}#${escape(formId)}`).length === 1
          ) {
            return `${scope.tagName.toLowerCase()}#${escape(formId)} ${selector}`;
          }
          if (deepQueryAll(selector).length === 1) return selector;
        }
      }
      const segments: string[] = [];
      let current: Element | null = element;
      while (current && current !== scope) {
        const parent: Element | null = current.parentElement;
        if (!parent) return null;
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
        const position = siblings.indexOf(current) + 1;
        segments.unshift(siblings.length > 1
          ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
          : current.tagName.toLowerCase());
        current = parent;
      }
      const scopeId = scope.id.trim();
      if (
        scopeId &&
        deepQueryAll(`${scope.tagName.toLowerCase()}#${escape(scopeId)}`).length === 1
      ) {
        const selector = `${scope.tagName.toLowerCase()}#${escape(scopeId)} > ${segments.join(" > ")}`;
        return deepQueryAll(selector).length === 1 ? selector : null;
      }
      return null;
    };
    const identity = (element: Element) => [
      element.getAttribute("name"),
      element.id,
      element.getAttribute("placeholder"),
      element.getAttribute("autocomplete"),
      element.getAttribute("aria-label"),
      element.textContent
    ].filter(Boolean).join(" ").toLowerCase();
    const forms = deepQueryAll("form, [role='form'], [role='dialog']")
      .filter(visible)
      .map((scope, index) => {
        const passwords = Array.from(scope.querySelectorAll<HTMLInputElement>("input[type='password']")).filter(visible);
        const identities = Array.from(scope.querySelectorAll<HTMLInputElement>(
          "input[type='email'], input[type='text'], input:not([type])"
        )).filter((element) => visible(element) &&
          /email|e-?mail|user|login|account|почт|пользоват|логин|correo|courriel|benutzer|usuario|utilisateur|邮箱|电子邮件|账号/.test(identity(element)));
        const submits = Array.from(scope.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
          "button, input[type='submit'], input[type='button'], input[type='image']"
        )).filter((element) => visible(element) &&
          /log.?in|sign.?in|continue|submit|войти|вход|connexion|se connecter|anmelden|einloggen|iniciar sesi[oó]n|acceder|entrar|登录|登入/i.test(identity(element)));
        const signal = `${scope.id} ${scope.getAttribute("name") ?? ""} ${scope.textContent ?? ""}`.toLowerCase();
        const score = passwords.length === 1 && identities.length >= 1 && submits.length >= 1
          ? 20 +
            (/log.?in|sign.?in|войти|connexion|anmelden|iniciar sesi[oó]n|登录/.test(signal) ? 10 : 0) -
            (/register|sign.?up|create.?account|регистрац|inscri|registrier|registrarse|注册/.test(signal) ? 20 : 0)
          : -100;
        return { scope, index, score, password: passwords[0], identity: identities[0], submit: submits[0] };
      })
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.index - right.index);
    const match = forms[0];
    if (!match?.identity || !match.password || !match.submit) return null;
    const identitySelector = selectorFor(match.identity, match.scope);
    const passwordSelector = selectorFor(match.password, match.scope);
    const submitSelector = selectorFor(match.submit, match.scope);
    if (!identitySelector || !passwordSelector || !submitSelector) return null;
    const identitySignal = identity(match.identity);
    return {
      identitySelector,
      passwordSelector,
      submitSelector,
      identityKind:
        /user|login|пользоват|логин|benutzer|usuario|utilisateur|账号/.test(identitySignal) &&
        !/email|e-?mail|почт|correo|courriel|邮箱|电子邮件/.test(identitySignal)
        ? "username" as const
        : "email" as const
    };
  }).catch(() => null);
}

interface Sprint500AuthenticationState {
  cookies: Record<string, string>;
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

async function captureSprint500AuthenticationState(page: Page): Promise<Sprint500AuthenticationState> {
  const pageContext = typeof (page as Page & { context?: unknown }).context === "function"
    ? page.context()
    : null;
  const cookies = pageContext
    ? await pageContext.cookies(page.url()).catch(() => [])
    : [];
  const storage = await page.evaluate(() => ({
    localStorage: Object.fromEntries(Array.from({ length: localStorage.length }, (_, index) => {
      const key = localStorage.key(index) ?? "";
      return [key, localStorage.getItem(key) ?? ""];
    }).filter(([key]) => Boolean(key))),
    sessionStorage: Object.fromEntries(Array.from({ length: sessionStorage.length }, (_, index) => {
      const key = sessionStorage.key(index) ?? "";
      return [key, sessionStorage.getItem(key) ?? ""];
    }).filter(([key]) => Boolean(key)))
  })).catch(() => ({ localStorage: {}, sessionStorage: {} }));
  const normalizedStorage = storage && typeof storage === "object" && !Array.isArray(storage)
    ? storage as { localStorage?: Record<string, string>; sessionStorage?: Record<string, string> }
    : {};
  return {
    cookies: Object.fromEntries(cookies.map((cookie) => [cookie.name, cookie.value])),
    localStorage: normalizedStorage.localStorage ?? {},
    sessionStorage: normalizedStorage.sessionStorage ?? {}
  };
}

async function hasSprint500AuthenticationStateDelta(page: Page, before: Sprint500AuthenticationState) {
  const after = await captureSprint500AuthenticationState(page);
  const meaningfulCookieChanged = Object.entries(after.cookies).some(([name, value]) => {
    if (/csrf|xsrf|nonce|consent|analytics|tracking|utm|locale|lang/i.test(name)) return false;
    return /sid|session|sess|auth|login|logged|remember|jwt|token|user|member|account/i.test(name) &&
      Boolean(value) &&
      before.cookies[name] !== value;
  });
  const meaningfulStorageChanged = (["localStorage", "sessionStorage"] as const).some((kind) =>
    Object.entries(after[kind]).some(([key, value]) => {
      if (/consent|analytics|tracking|utm|locale|lang/i.test(key)) return false;
      return /auth|login|session|account|user|member|token|jwt/i.test(key) &&
        Boolean(value) &&
        before[kind][key] !== value;
    })
  );
  return meaningfulCookieChanged || meaningfulStorageChanged;
}

async function authenticatedSurfaceHasHardEvidence(
  page: Page,
  authenticationBaseline?: Sprint500AuthenticationState
) {
  const marker = await firstVisibleAuthenticatedSessionMarker(page);
  if (!marker) return false;
  return Boolean(await firstSessionLikeCookieName(page)) ||
    await hasStrongAuthenticatedPageEvidence(page) ||
    Boolean(authenticationBaseline && await hasSprint500AuthenticationStateDelta(page, authenticationBaseline));
}

async function activateEmailIfRequired(
  page: Page,
  input: {
    marker: string;
    candidate: Sprint500ReadyNoCaptchaCandidate;
    activation?: Sprint500EmailActivationMetadata | null;
    submittedAt: string;
    loginMap?: Sprint500PostRegistrationLoginMap;
    session: Sprint500RegistrationSession;
    options: Sprint500RegistrationExecutorOptions;
  }
): Promise<{ verified: true; loginVerified: boolean; receipt: Sprint500EmailActivationReceipt }> {
  const baseReceipt: Sprint500EmailActivationReceipt = {
    required: true,
    attempted: false,
    found: false,
    activated: false,
    marker: input.marker
  };
  if (!input.options.emailActivationBridge) {
    throw new Error("email_activation_required: email activation bridge is not configured");
  }
  const activation = input.activation;
  const domain = activation?.domain ?? input.candidate.domain ?? null;
  if (!activation?.candidateId || !activation.emailAccountId || !domain) {
    throw new Error("email_activation_required: candidateId, emailAccountId, and domain are required");
  }
  const verifyFreshLogin = async () => {
    let loginVerified = false;
    if (input.loginMap) {
      try {
        loginVerified = await verifyPostRegistrationLoginIfConfigured(
          page,
          input.loginMap,
          input.session,
          input.options,
          { allowExistingSessionMarker: false }
        );
      } catch {
        loginVerified = false;
      }
    }
    if (!loginVerified) {
      loginVerified = await verifyDynamicPostRegistrationLogin(
        page,
        input.candidate,
        input.session,
        input.options,
        [],
        { allowExistingSessionEvidence: false }
      );
    }
    return loginVerified;
  };

  const pollResult = await input.options.emailActivationBridge.pollActivationLink({
    candidateId: activation.candidateId,
    siteId: activation.siteId ?? undefined,
    emailAccountId: activation.emailAccountId,
    domain,
    submittedAt: input.submittedAt,
    ...(input.options.emailActivationTimeoutMs ? { timeoutMs: input.options.emailActivationTimeoutMs } : {}),
    ...(input.options.emailActivationPollIntervalMs ? { pollIntervalMs: input.options.emailActivationPollIntervalMs } : {})
  });
  const receipt: Sprint500EmailActivationReceipt = {
    ...baseReceipt,
    attempted: true,
    found: pollResult.found,
    activated: false,
    ...(pollResult.activationUrlHost ? { activationUrlHost: pollResult.activationUrlHost } : {}),
    ...(pollResult.receivedAt ? { receivedAt: pollResult.receivedAt } : {}),
    ...(pollResult.mailbox ? { mailbox: pollResult.mailbox } : {}),
    ...(pollResult.reason ? { reason: pollResult.reason } : {}),
    ...(pollResult.attempts === undefined ? {} : { attempts: pollResult.attempts }),
    ...(pollResult.mailboxesChecked === undefined ? {} : { mailboxesChecked: pollResult.mailboxesChecked })
  };
  const activationUrls = [...new Set(
    (pollResult.activationUrls?.length ? pollResult.activationUrls : [pollResult.activationUrl])
      .filter((url): url is string => Boolean(url))
      .filter((url) => isSameSiteUrl(url, domain))
  )].slice(0, 5);
  if (!pollResult.found || !activationUrls.length) {
    const loginVerified = await verifyFreshLogin();
    if (loginVerified) {
      receipt.reason = `${pollResult.reason ?? "activation link not found"}; fresh login verified`;
      return { verified: true, loginVerified: true, receipt };
    }
    throw new Sprint500EmailActivationError(`email_activation_required: ${pollResult.reason ?? "activation link not found"}`, receipt);
  }

  const activationPage = await page.context().newPage();
  let activationPageVerified = false;
  let activationNavigationAccepted = false;
  let lastActivationFailure = "activation URL was not accepted";
  try {
    for (const activationUrl of activationUrls) {
      let navigationFailed = false;
      const response = await activationPage.goto(activationUrl, {
        waitUntil: "domcontentloaded",
        timeout: input.options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
      }).catch((error) => {
        navigationFailed = true;
        lastActivationFailure = `activation navigation failed: ${errorMessage(error)}`;
        return null;
      });
      if (navigationFailed) continue;
      if (response && response.status() >= 400) {
        lastActivationFailure = `activation URL returned HTTP ${response.status()}`;
        continue;
      }
      await activationPage.waitForLoadState("networkidle", {
        timeout: input.options.successTimeoutMs ?? DEFAULT_SUCCESS_TIMEOUT_MS
      }).catch(() => undefined);
      const failureMarker = await firstVisibleActivationFailureMarker(activationPage);
      if (failureMarker) {
        lastActivationFailure = `activation page rejected the link: ${failureMarker}`;
        continue;
      }
      activationNavigationAccepted = true;
      const activationMarker = await firstVisibleActivationSuccessMarker(activationPage);
      receipt.activationUrlHost = new URL(activationUrl).hostname;
      receipt.currentUrl = activationPage.url();
      if (activationMarker) {
        activationPageVerified = true;
        break;
      }
      lastActivationFailure = "activation URL was accepted, but no hard activation evidence was observed";
    }
    if (!activationNavigationAccepted) {
      throw new Sprint500EmailActivationError(`email_activation_failed: ${lastActivationFailure}`, receipt);
    }
  } finally {
    await activationPage.close().catch(() => undefined);
  }

  const loginVerified = await verifyFreshLogin();
  if (!loginVerified) receipt.reason = "fresh login not verified";
  const verified = activationPageVerified || loginVerified;
  receipt.activated = verified;
  if (!verified) {
    throw new Sprint500EmailActivationError(
      "email_activation_success_unverified: activation page had no success marker and fresh login was unavailable",
      receipt
    );
  }
  return { verified: true, loginVerified, receipt };
}

class Sprint500EmailActivationError extends Error {
  constructor(message: string, readonly receipt: Sprint500EmailActivationReceipt) {
    super(message);
  }
}

class Sprint500AccountAbsentError extends Error {
  constructor(readonly evidence: string) {
    super(`account_absent_after_identity_action:${evidence}`);
  }
}

class Sprint500AccountRecoveryError extends Error {
  constructor(
    message: string,
    readonly receipt: Sprint500AccountRecoveryReceipt,
    readonly emailActivationReceipt: Sprint500EmailActivationReceipt | null
  ) {
    super(message);
  }
}

async function captureSprint500RegistrationErrorArtifacts(
  page: Page,
  input: {
    candidate: Sprint500ReadyNoCaptchaCandidate;
    registrationUrl: string;
    currentUrl: string | null;
    error: unknown;
    session: Sprint500RegistrationSession;
    options: Sprint500RegistrationExecutorOptions;
  }
): Promise<Sprint500RegistrationErrorArtifactReceipt | null> {
  if (!shouldCaptureErrorArtifacts(input.options)) return null;
  const capturedAt = new Date().toISOString();
  const domain = artifactDomain(input.candidate, input.registrationUrl);
  const rootDir = resolveErrorArtifactsDir(input.options);
  const baseName = `${sanitizeArtifactSegment(domain ?? "unknown")}-${capturedAt.replace(/[:.]/g, "-")}`;
  const screenshotPath = join(rootDir, `${baseName}.png`);
  const htmlPath = join(rootDir, `${baseName}.html`);
  const diagnosticsPath = join(rootDir, `${baseName}.json`);
  const captureErrors: string[] = [];
  let formErrorMessages: string[] = [];
  let visibleTextExcerpt: string | undefined;

  await mkdir(rootDir, { recursive: true, mode: 0o700 }).catch((error) => {
    captureErrors.push(`mkdir:${errorMessage(error)}`);
  });
  if (captureErrors.length) {
    return {
      capturedAt,
      domain,
      currentUrl: input.currentUrl,
      formErrorMessages,
      captureErrors
    };
  }

  await page.screenshot({
    path: screenshotPath,
    fullPage: true,
    timeout: input.options.errorArtifactTimeoutMs ?? 5_000
  }).catch((error) => {
    captureErrors.push(`screenshot:${errorMessage(error)}`);
  });

  const diagnostics = await collectSprint500RegistrationErrorDiagnostics(page).catch((error) => {
    captureErrors.push(`diagnostics:${errorMessage(error)}`);
    return null;
  });
  if (diagnostics) {
    formErrorMessages = diagnostics.formErrorMessages;
    visibleTextExcerpt = diagnostics.visibleTextExcerpt || undefined;
  }

  const redactionValues = sensitiveRedactionValues(input.session);
  await page.content()
    .then((html) => writeFile(htmlPath, redactSensitiveValues(html, redactionValues), { encoding: "utf8", mode: 0o600 }))
    .catch((error) => {
      captureErrors.push(`html:${errorMessage(error)}`);
    });

  const diagnosticsPayload = {
    capturedAt,
    domain,
    registrationUrl: input.registrationUrl || null,
    currentUrl: input.currentUrl,
    error: errorMessage(input.error),
    title: diagnostics?.title ?? null,
    formErrorMessages,
    visibleTextExcerpt: visibleTextExcerpt ? redactSensitiveValues(visibleTextExcerpt, redactionValues) : undefined,
    captureErrors
  };
  await writeFile(diagnosticsPath, `${JSON.stringify(diagnosticsPayload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 }).catch((error) => {
    captureErrors.push(`diagnostics_write:${errorMessage(error)}`);
  });

  return {
    capturedAt,
    domain,
    currentUrl: input.currentUrl,
    ...(!captureErrors.some((item) => item.startsWith("screenshot:")) ? { screenshotPath } : {}),
    ...(!captureErrors.some((item) => item.startsWith("html:")) ? { htmlPath } : {}),
    ...(!captureErrors.some((item) => item.startsWith("diagnostics_write:")) ? { diagnosticsPath } : {}),
    formErrorMessages,
    ...(visibleTextExcerpt ? { visibleTextExcerpt: redactSensitiveValues(visibleTextExcerpt, redactionValues) } : {}),
    ...(captureErrors.length ? { captureErrors } : {})
  };
}

async function collectSprint500RegistrationErrorDiagnostics(page: Page) {
  return page.evaluate(() => {
    const selectors = [
      "[role='alert']",
      "[aria-live]",
      ".error",
      ".errors",
      ".field-error",
      ".form-error",
      ".invalid-feedback",
      ".help-block",
      ".alert",
      ".alert-danger",
      ".alert-error",
      ".message",
      ".notice",
      ".warning",
      "[class*='error']",
      "[class*='invalid']",
      "[id*='error']",
      "[id*='invalid']"
    ];
    const messages = new Set<string>();
    for (const selector of selectors) {
      for (const element of Array.from(document.querySelectorAll(selector))) {
        const htmlElement = element as HTMLElement;
        const text = (htmlElement.innerText || htmlElement.textContent || "").replace(/\s+/g, " ").trim();
        if (text && text.length <= 1_000) messages.add(text);
      }
    }
    const invalidControls = Array.from(document.querySelectorAll("input, textarea, select"))
      .map((control) => {
        const element = control as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        const validation = element.validationMessage?.replace(/\s+/g, " ").trim();
        const ariaInvalid = element.getAttribute("aria-invalid");
        const describedBy = element.getAttribute("aria-describedby");
        const describedText = describedBy
          ? describedBy.split(/\s+/)
              .map((id) => document.getElementById(id)?.innerText || document.getElementById(id)?.textContent || "")
              .join(" ")
              .replace(/\s+/g, " ")
              .trim()
          : "";
        const name = element.getAttribute("name") || element.getAttribute("id") || element.getAttribute("type") || element.tagName.toLowerCase();
        if (validation) return `${name}: ${validation}`;
        if (ariaInvalid === "true" && describedText) return `${name}: ${describedText}`;
        return "";
      })
      .filter(Boolean);
    for (const message of invalidControls) messages.add(message);
    return {
      title: document.title || "",
      formErrorMessages: Array.from(messages).slice(0, 30),
      visibleTextExcerpt: (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 8_000)
    };
  });
}

async function typePostRegistrationLoginField(
  page: Page,
  name: string,
  field: Sprint500RegistrationField | undefined,
  value: string | undefined,
  options: { typingDelayMs?: number }
) {
  if (!field || field.active === false) return;
  if (!value) {
    if (field.optional) return;
    throw new Error(`Session value is missing for required post-registration login field: ${name}`);
  }
  const locator = page.locator(field.selector).first();
  await locator.waitFor({ state: "visible" });
  if (!(await locator.isEnabled())) throw new Error(`Post-registration login field is disabled: ${name}`);
  await assertFieldLocatorCompatible(locator, field, `post_login_${name}`);
  await applyDetectedInputValue(locator, field, value, options.typingDelayMs ?? DEFAULT_TYPING_DELAY_MS, []);
}

async function applyDetectedInputValue(
  locator: Locator,
  field: Sprint500RegistrationField,
  value: string,
  typingDelayMs: number,
  warnings: string[]
) {
  await locator.focus();
  if (field.inputMode === "check") {
    await locator.check();
  } else if (field.inputMode === "select") {
    await locator.selectOption(value);
  } else if (shouldFillDirectly(field)) {
    await locator.fill(value);
  } else {
    await locator.fill("");
    await locator.pressSequentially(value, { delay: typingDelayMs });
  }
  await dispatchDetectedInputEvents(locator, warnings);
}

async function detectedInputValueMatches(locator: Locator, field: Sprint500RegistrationField, expected: string) {
  if (field.inputMode === "check") {
    if (typeof (locator as Locator & { isChecked?: unknown }).isChecked !== "function") return true;
    return locator.isChecked().catch(() => false);
  }
  if (typeof (locator as Locator & { inputValue?: unknown }).inputValue !== "function") return true;
  const value = await locator.inputValue().catch(() => null);
  if (value === null) return false;
  return field.inputMode === "select" ? value === expected : value.trim() === expected.trim();
}

async function assertFieldLocatorCompatible(
  locator: Locator,
  field: Sprint500RegistrationField,
  name: string
) {
  const type = (await locator.getAttribute("type").catch(() => null))?.toLowerCase() ?? "";
  if (field.inputMode === "check") {
    if (type && type !== "checkbox" && type !== "radio") {
      throw new Error(`registration_field_type_mismatch:${name}: expected checkbox/radio, got ${type}`);
    }
    return;
  }
  if (["hidden", "checkbox", "radio", "submit", "button", "image", "file", "reset"].includes(type)) {
    throw new Error(`registration_field_type_mismatch:${name}: expected writable field, got ${type}`);
  }
}

async function dispatchDetectedInputEvents(locator: Locator, warnings: string[]) {
  for (const event of ["input", "change", "blur"]) {
    await locator.dispatchEvent(event).catch((error) => {
      warnings.push(`Page handler rejected synthetic ${event} event; native input state was preserved: ${errorMessage(error)}`);
    });
  }
}

async function verifyPostSubmitAuthenticatedSurface(
  page: Page,
  map: Sprint500RegistrationMap,
  warnings: string[],
  authenticationBaseline?: Sprint500AuthenticationState
) {
  const marker = await firstVisibleAuthenticatedSessionMarker(page);
  if (!marker) return false;
  const cookie = await firstSessionLikeCookieName(page);
  if (!cookie) {
    const strongPageEvidence = await hasStrongAuthenticatedPageEvidence(page);
    const sessionDelta = Boolean(
      authenticationBaseline &&
      await hasSprint500AuthenticationStateDelta(page, authenticationBaseline)
    );
    if (!strongPageEvidence && !sessionDelta) {
      warnings.push(`Authenticated session marker was visible after submit, but no session-like cookie was present: ${marker}`);
      return false;
    }
    warnings.push(
      `Authenticated session accepted without a recognizable cookie name: ${marker}; evidence=${sessionDelta ? "session_delta" : "strong_page"}`
    );
    return true;
  }
  const registrationSurfaceVisible = await isSprint500RegistrationSurfaceVisible(page, map);
  if (registrationSurfaceVisible) {
    warnings.push(`Registration form remained visible, but post-submit auth indicators were observed: ${marker}; cookie=${cookie}`);
  }
  return true;
}

async function hasStrongAuthenticatedPageEvidence(page: Page) {
  const evidence = await page.evaluate(() => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const text = (document.body?.innerText ?? "").replace(/\s+/g, " ").slice(0, 30_000);
    const logout = Array.from(document.querySelectorAll(
      "a[href*='logout' i], a[href*='signout' i], a[href*='sign-out' i], button"
    )).some((element) => visible(element) && /log\s*out|sign\s*out|logout/i.test(
      `${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""} ${element.getAttribute("href") ?? ""}`
    ));
    const accountRoute = /(?:^|\/)(?:account|communitydashboard|dashboard|inbox|member|members|messages|profile|settings)(?:\/|$)/i.test(location.pathname);
    const accountText = /welcome\b|member since|last login|account settings|profile settings|my profile|my messages/i.test(text);
    const accountNavigation = Array.from(document.querySelectorAll(
      "a[href*='account' i], a[href*='dashboard' i], a[href*='inbox' i], a[href*='message' i], a[href*='profile' i]"
    )).some(visible);
    return (logout && (accountRoute || accountText)) ||
      (accountRoute && accountText && accountNavigation);
  }).catch(() => false);
  return evidence === true;
}

async function firstVisibleAuthenticatedSessionMarker(page: Page) {
  return firstVisibleMarker(page, [
    "text=/logout/i",
    "text=/log out|sign out|dashboard|my account|account settings|profile settings|my profile/i",
    "a[href*='/logout']",
    "a[href*='/signout']",
    "a[href*='/sign-out']",
    "a[href*='/dashboard']",
    "a[href*='/account']",
    "a[href*='/profile']"
  ]);
}

async function firstSessionLikeCookieName(page: Page) {
  const pageContext = typeof (page as Page & { context?: unknown }).context === "function"
    ? page.context()
    : null;
  const cookies = pageContext
    ? await pageContext.cookies(page.url()).catch(() => [])
    : [];
  const found = cookies.find((cookie) => {
    if (!cookie.value) return false;
    const name = cookie.name.toLowerCase();
    if (/csrf|xsrf|nonce|consent|analytics|tracking|utm|locale|lang/.test(name)) return false;
    return /sid|session|sess|auth|login|logged|remember|jwt|token|user|member|account/.test(name);
  });
  return found?.name ?? null;
}

async function installSprint500CaptchaRenderCapture(page: Page) {
  const addInitScript = (page as Page & {
    addInitScript?: (script: () => void) => Promise<void>;
  }).addInitScript;
  if (typeof addInitScript !== "function") return;
  await addInitScript.call(page, () => {
    type CaptchaRenderOptions = {
      sitekey?: unknown;
      siteKey?: unknown;
      action?: unknown;
      callback?: unknown;
    };
    type CaptchaCapture = {
      kind: "hcaptcha" | "turnstile" | "recaptcha_v2";
      siteKey: string;
      action?: string;
      responseSelector: string;
      scopeSelector?: string;
      callback?: (token: string) => void;
    };
    type CaptchaProvider = {
      render?: (container: unknown, options?: CaptchaRenderOptions, ...rest: unknown[]) => unknown;
    };
    const runtime = window as typeof window & {
      __veriflowCaptchaContracts?: CaptchaCapture[];
      hcaptcha?: CaptchaProvider;
      turnstile?: CaptchaProvider;
      grecaptcha?: CaptchaProvider;
    };
    runtime.__veriflowCaptchaContracts ??= [];
    const capture = (
      kind: CaptchaCapture["kind"],
      options: CaptchaRenderOptions | undefined,
      container: unknown
    ) => {
      const siteKey = String(options?.sitekey ?? options?.siteKey ?? "").trim();
      if (!siteKey) return;
      const containerElement = typeof container === "string"
        ? document.getElementById(container)
        : container instanceof Element
          ? container
          : null;
      const scope = containerElement?.closest("form, [role='form'], [role='dialog']");
      const scopeId = scope?.id.trim();
      const scopeSelector = scope && scopeId &&
        document.querySelectorAll(`${scope.tagName.toLowerCase()}#${CSS.escape(scopeId)}`).length === 1
        ? `${scope.tagName.toLowerCase()}#${CSS.escape(scopeId)}`
        : undefined;
      const responseSelector = kind === "hcaptcha"
        ? "textarea[name='h-captcha-response']"
        : kind === "turnstile"
          ? "input[name='cf-turnstile-response']"
          : "textarea[name='g-recaptcha-response']";
      runtime.__veriflowCaptchaContracts!.push({
        kind,
        siteKey,
        ...(typeof options?.action === "string" && options.action.trim()
          ? { action: options.action.trim() }
          : {}),
        responseSelector,
        ...(scopeSelector ? { scopeSelector } : {}),
        ...(typeof options?.callback === "function"
          ? { callback: options.callback as (token: string) => void }
          : {})
      });
      runtime.__veriflowCaptchaContracts = runtime.__veriflowCaptchaContracts!.slice(-10);
    };
    const patch = (
      name: "hcaptcha" | "turnstile" | "grecaptcha",
      kind: CaptchaCapture["kind"]
    ) => {
      const provider = runtime[name];
      const render = provider?.render;
      if (!provider || typeof render !== "function" || (render as { __veriflowWrapped?: boolean }).__veriflowWrapped) {
        return;
      }
      const wrapped = function (
        this: CaptchaProvider,
        container: unknown,
        options?: CaptchaRenderOptions,
        ...rest: unknown[]
      ) {
        capture(kind, options, container);
        return render.call(this, container, options, ...rest);
      };
      Object.defineProperty(wrapped, "__veriflowWrapped", { value: true });
      try {
        provider.render = wrapped;
      } catch {
        // Some providers freeze their public API. DOM extraction remains the fallback.
      }
    };
    const patchAll = () => {
      patch("hcaptcha", "hcaptcha");
      patch("turnstile", "turnstile");
      patch("grecaptcha", "recaptcha_v2");
    };
    patchAll();
    window.setInterval(patchAll, 25);
  }).catch(() => undefined);
}

async function solveAndInjectCaptcha(
  page: Page,
  contract: Sprint500RegistrationCaptchaContractNormalized,
  input: {
    registrationUrl: string;
    proxy: Sprint500RegistrationProxy | null;
    config: CaptchaConfig | undefined;
    solver: Sprint500CaptchaSolver | undefined;
    timeoutMs: number;
  }
): Promise<Sprint500RegistrationCaptchaReceipt> {
  if (!input.config?.capMonsterApiKey && !input.config?.capGuruApiKey && !input.config?.ruCaptchaApiKey && !input.solver) {
    throw new Error("A CAPTCHA provider API key is required for ready_with_captcha Sprint500 registration");
  }
  const websiteKey = contract.siteKey ?? await readCaptchaSiteKey(page, contract.siteKeySelector);
  if (!websiteKey) throw new Error("CAPTCHA siteKey could not be resolved");
  let effectiveContract = applySprint500LiveRecaptchaObservation(
    contract,
    await observeSprint500LiveRecaptcha(page, websiteKey)
  );
  const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => undefined);
  const browserCookies = await page.context().cookies(page.url()).catch(() => []);
  const cookies = browserCookies
    .filter((cookie) => cookie.name && cookie.value)
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const request: Sprint500CaptchaSolveRequest = {
    kind: effectiveContract.kind,
    websiteURL: input.registrationUrl,
    websiteKey,
    responseSelector: effectiveContract.responseSelector,
    ...(effectiveContract.action ? { action: effectiveContract.action } : {}),
    ...(effectiveContract.minScore === undefined ? {} : { minScore: effectiveContract.minScore }),
    ...(effectiveContract.isEnterprise === undefined ? {} : { isEnterprise: effectiveContract.isEnterprise }),
    ...(effectiveContract.isInvisible === undefined ? {} : { isInvisible: effectiveContract.isInvisible }),
    ...(effectiveContract.recaptchaDataSValue
      ? { recaptchaDataSValue: effectiveContract.recaptchaDataSValue }
      : {}),
    ...(userAgent ? { userAgent } : {}),
    ...(cookies ? { cookies } : {}),
    ...(toCaptchaProxy(input.proxy) ? { proxy: toCaptchaProxy(input.proxy)! } : {}),
    timeoutMs: input.timeoutMs
  };
  let solved: Pick<LegacyCaptchaSolveResult, "token" | "provider" | "taskId">;
  try {
    solved = await (input.solver ?? solveSprint500Captcha)(request, input.config ?? {});
  } catch (error) {
    const contractMayBeStale = /googlekey|site.?key|invalid.*key|contract.*(?:stale|invalid|unavailable)/i.test(
      errorMessage(error)
    );
    const refreshedContract = contractMayBeStale
      ? await refreshSprint500LiveCaptchaContract(page, effectiveContract)
      : null;
    if (
      refreshedContract &&
      (
        refreshedContract.siteKey !== effectiveContract.siteKey ||
        refreshedContract.responseSelector !== effectiveContract.responseSelector
      )
    ) {
      console.warn(`[Captcha] Live contract changed for ${logDomain(input.registrationUrl)}; retrying once with the fresh widget contract.`);
      effectiveContract = refreshedContract;
      request.kind = refreshedContract.kind;
      request.websiteKey = refreshedContract.siteKey!;
      request.responseSelector = refreshedContract.responseSelector;
      if (refreshedContract.action) request.action = refreshedContract.action;
      else delete request.action;
      solved = await (input.solver ?? solveSprint500Captcha)(request, input.config ?? {});
    } else {
      if (/timed out|timeout/i.test(errorMessage(error))) {
        console.warn(`[Captcha] Timeout reached for domain ${logDomain(input.registrationUrl)}. Status still: processing`);
      }
      throw error;
    }
  }
  if (!solved.token) throw new Error("CAPTCHA provider returned an empty token");
  await injectSprint500CaptchaToken(page, effectiveContract, solved.token);
  return {
    kind: effectiveContract.kind,
    provider: solved.provider,
    ...(solved.taskId === undefined ? {} : { taskId: solved.taskId }),
    responseSelector: effectiveContract.responseSelector,
    applied: true
  };
}

async function refreshSprint500LiveCaptchaContract(
  page: Page,
  previous: Sprint500RegistrationCaptchaContractNormalized
): Promise<Sprint500RegistrationCaptchaContractNormalized | null> {
  const refreshed = await page.evaluate((previousKind) => {
    const kind = previousKind === "recaptcha_v2_enterprise" ? "recaptcha_v2" : previousKind;
    const widgetSelector = kind === "hcaptcha"
      ? ".h-captcha[data-sitekey], [data-hcaptcha-widget-id][data-sitekey]"
      : kind === "turnstile"
        ? ".cf-turnstile[data-sitekey]"
        : ".g-recaptcha[data-sitekey]";
    const iframeSelector = kind === "hcaptcha"
      ? "iframe[src*='hcaptcha.com']"
      : kind === "turnstile"
        ? "iframe[src*='turnstile']"
        : "iframe[src*='recaptcha'][src*='anchor']";
    const responseSelector = kind === "hcaptcha"
      ? "textarea[name='h-captcha-response']"
      : kind === "turnstile"
        ? "input[name='cf-turnstile-response']"
        : "textarea[name='g-recaptcha-response']";
    const widget = Array.from(document.querySelectorAll(widgetSelector)).at(-1) ?? null;
    const iframe = Array.from(document.querySelectorAll<HTMLIFrameElement>(iframeSelector)).at(-1) ?? null;
    let frameKey: string | null = null;
    try {
      const frameUrl = iframe?.src ? new URL(iframe.src, location.href) : null;
      frameKey = frameUrl?.searchParams.get("sitekey") ?? frameUrl?.searchParams.get("k") ?? null;
    } catch {
      frameKey = null;
    }
    const siteKey = widget?.getAttribute("data-sitekey")?.trim() || frameKey;
    const responses = Array.from(document.querySelectorAll(responseSelector));
    if (!siteKey || responses.length !== 1) return null;
    return {
      siteKey,
      responseSelector,
      isEnterprise: kind === "recaptcha_v2" &&
        Boolean(document.querySelector("script[src*='/recaptcha/enterprise.js'], iframe[src*='/recaptcha/enterprise/anchor']")),
      action: widget?.getAttribute("data-action")?.trim() || null
    };
  }, previous.kind).catch(() => null);
  if (!refreshed) return null;
  return {
    ...previous,
    kind: refreshed.isEnterprise ? "recaptcha_v2_enterprise" : previous.kind,
    siteKey: refreshed.siteKey,
    responseSelector: refreshed.responseSelector,
    ...(refreshed.action ? { action: refreshed.action } : {})
  };
}

export interface Sprint500LiveRecaptchaObservation {
  isEnterprise: boolean;
  isInvisible: boolean;
  recaptchaDataSValue?: string;
}

export function applySprint500LiveRecaptchaObservation(
  contract: Sprint500RegistrationCaptchaContractNormalized,
  observation: Sprint500LiveRecaptchaObservation | null
): Sprint500RegistrationCaptchaContractNormalized {
  if (
    !observation ||
    !["recaptcha_v2", "recaptcha_v2_enterprise"].includes(contract.kind)
  ) {
    return contract;
  }
  const normalized = { ...contract };
  // data-s is a one-time value. A previous observation must never survive a
  // fresh live observation that no longer exposes it.
  delete normalized.recaptchaDataSValue;
  return {
    ...normalized,
    kind: observation.isEnterprise ? "recaptcha_v2_enterprise" : "recaptcha_v2",
    isEnterprise: observation.isEnterprise,
    isInvisible: observation.isInvisible,
    ...(observation.recaptchaDataSValue
      ? { recaptchaDataSValue: observation.recaptchaDataSValue }
      : {})
  };
}

async function observeSprint500LiveRecaptcha(
  page: Page,
  websiteKey: string
): Promise<Sprint500LiveRecaptchaObservation | null> {
  return page.evaluate(({ expectedWebsiteKey }) => {
    const matchingWidgets = Array.from(document.querySelectorAll("[data-sitekey]"))
      .filter((element) => element.getAttribute("data-sitekey")?.trim() === expectedWebsiteKey);
    const matchingAnchors = Array.from(document.querySelectorAll("iframe[src*='recaptcha'][src*='anchor']"))
      .flatMap((frame) => {
        try {
          const url = new URL(frame.getAttribute("src") ?? "", location.href);
          return url.searchParams.get("k")?.trim() === expectedWebsiteKey ? [url] : [];
        } catch {
          return [];
        }
      });
    if (matchingWidgets.length === 0 && matchingAnchors.length === 0) return null;

    const dataSValues = [...new Set(matchingWidgets
      .map((element) => element.getAttribute("data-s")?.trim() ?? "")
      .filter(Boolean))];
    return {
      isEnterprise:
        matchingAnchors.some((url) => /\/recaptcha\/enterprise\/anchor/i.test(url.pathname)) ||
        Boolean(document.querySelector("script[src*='/recaptcha/enterprise.js']")),
      isInvisible:
        matchingAnchors.some((url) => url.searchParams.get("size") === "invisible") ||
        matchingWidgets.some((element) => element.getAttribute("data-size") === "invisible"),
      ...(dataSValues.length === 1 ? { recaptchaDataSValue: dataSValues[0] } : {})
    };
  }, { expectedWebsiteKey: websiteKey }).then((observation) => {
    if (!observation || typeof observation !== "object") return null;
    return observation;
  }).catch(() => null);
}

async function solveSprint500Captcha(
  request: Sprint500CaptchaSolveRequest,
  config: CaptchaConfig
): Promise<Pick<LegacyCaptchaSolveResult, "token" | "provider" | "taskId">> {
  // CapMonster solved the same public reCAPTCHA v2 contract in production in
  // seconds when using its built-in network, while forwarding the ASOCKS
  // session proxy repeatedly exhausted the solver deadline. Both ordinary and
  // Enterprise reCAPTCHA v2 are therefore requested proxyless first; the page
  // session itself remains on its assigned proxy. Other challenge kinds retain
  // the exact session proxy because their provider contracts may bind the
  // solution to that address.
  const proxylessRecaptchaV2 = ["recaptcha_v2", "recaptcha_v2_enterprise"].includes(request.kind);
  return solveCaptcha({
    kind: request.kind,
    websiteURL: request.websiteURL,
    websiteKey: request.websiteKey,
    ...(proxylessRecaptchaV2 ? { provider: "capmonster" as const } : {}),
    allowFallback: true,
    timeoutMs: Math.max(30_000, Math.min(request.timeoutMs ?? 120_000, 180_000)),
    pollIntervalMs: 2_000,
    ...(request.action ? { action: request.action } : {}),
    ...(request.minScore === undefined ? {} : { minScore: request.minScore }),
    ...(request.isEnterprise === undefined ? {} : { isEnterprise: request.isEnterprise }),
    ...(request.isInvisible === undefined ? {} : { isInvisible: request.isInvisible }),
    ...(request.recaptchaDataSValue ? { recaptchaDataSValue: request.recaptchaDataSValue } : {}),
    ...(request.userAgent ? { userAgent: request.userAgent } : {}),
    ...(request.cookies ? { cookies: request.cookies } : {}),
    ...(!proxylessRecaptchaV2 && request.proxy ? { proxy: request.proxy } : {})
  }, config);
}

async function readCaptchaSiteKey(page: Page, selector: string | undefined) {
  if (!selector) return null;
  return page.evaluate((siteKeySelector) => {
    const elements = Array.from(document.querySelectorAll(siteKeySelector));
    if (elements.length !== 1) throw new Error(`CAPTCHA siteKey selector must match exactly one element, got ${elements.length}`);
    const element = elements[0] as HTMLInputElement | HTMLTextAreaElement | HTMLElement;
    const value = element.getAttribute("data-sitekey")
      ?? element.getAttribute("data-site-key")
      ?? element.getAttribute("sitekey")
      ?? ("value" in element ? element.value : null)
      ?? element.textContent;
    return value?.trim() || null;
  }, selector);
}

async function injectSprint500CaptchaToken(
  page: Page,
  contract: Sprint500RegistrationCaptchaContractNormalized,
  token: string
) {
  await page.evaluate(({ captchaKind, selector, siteKey, scopeSelector, value }) => {
    type CaptchaCapture = {
      kind: string;
      siteKey?: string;
      responseSelector?: string;
      scopeSelector?: string;
      callback?: (token: string) => void;
    };
    const runtime = window as typeof window & {
      __veriflowCaptchaContracts?: CaptchaCapture[];
      [key: string]: unknown;
    };
    const elements = Array.from(document.querySelectorAll(selector));
    if (elements.length !== 1) {
      throw new Error(`CAPTCHA response selector must match exactly one element, got ${elements.length}`);
    }
    const element = elements[0] as HTMLInputElement | HTMLTextAreaElement;
    if (scopeSelector && !element.closest(scopeSelector)) {
      throw new Error("CAPTCHA response field is outside the captured registration scope");
    }
    if (!("value" in element)) throw new Error("CAPTCHA response selector does not point to a writable field");
    const prototype = element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    for (const event of ["input", "change", "blur"]) {
      element.dispatchEvent(new Event(event, { bubbles: true }));
    }
    const matchingCaptures = (runtime.__veriflowCaptchaContracts ?? []).filter((entry) =>
      entry.kind === captchaKind &&
      entry.siteKey === siteKey &&
      entry.responseSelector === selector &&
      (scopeSelector ? entry.scopeSelector === scopeSelector : true)
    );
    if (matchingCaptures.length === 1 && typeof matchingCaptures[0]?.callback === "function") {
      matchingCaptures[0].callback(value);
    }

    const callbackName = element.closest("[data-sitekey]")?.getAttribute("data-callback");
    const namedCallback = callbackName ? runtime[callbackName] : null;
    if (typeof namedCallback === "function") {
      (namedCallback as (token: string) => void)(value);
    }
  }, {
    captchaKind: contract.kind,
    selector: contract.responseSelector,
    siteKey: contract.siteKey,
    scopeSelector: contract.scopeSelector,
    value: token
  });
}

function normalizeSprint500CaptchaContract(map: Sprint500RegistrationMap): Sprint500RegistrationCaptchaContractNormalized | null {
  const raw = firstRecord(
    map.captcha,
    recordValue(map.genericExactRegistration, "captcha"),
    map.genericExactRegistration
  );
  if (!raw) return null;
  const kind = normalizeSprint500CaptchaKind(raw.kind ?? raw.type ?? raw.captchaType, raw.isEnterprise);
  if (!kind) return null;
  const responseSelector = stringValue(raw.responseSelector);
  if (!responseSelector) throw new Error("captcha.responseSelector must be a non-empty selector");
  assertSelector(responseSelector, "captcha.responseSelector");
  const siteKey = stringValue(raw.siteKey ?? raw.websiteKey);
  const siteKeySelector = stringValue(raw.siteKeySelector);
  if (!siteKey && !siteKeySelector) throw new Error("captcha.siteKey or captcha.siteKeySelector is required");
  if (siteKeySelector) assertSelector(siteKeySelector, "captcha.siteKeySelector");
  return {
    kind,
    ...(siteKey ? { siteKey } : {}),
    ...(siteKeySelector ? { siteKeySelector } : {}),
    responseSelector,
    ...(stringValue(raw.scopeSelector) ? { scopeSelector: stringValue(raw.scopeSelector)! } : {}),
    ...(stringValue(raw.action) ? { action: stringValue(raw.action)! } : {}),
    ...(numberValue(raw.minScore) === null ? {} : { minScore: numberValue(raw.minScore)! }),
    ...(typeof raw.isEnterprise === "boolean" ? { isEnterprise: raw.isEnterprise } : {}),
    ...(typeof raw.isInvisible === "boolean" ? { isInvisible: raw.isInvisible } : {}),
    ...(stringValue(raw.recaptchaDataSValue)
      ? { recaptchaDataSValue: stringValue(raw.recaptchaDataSValue)! }
      : {})
  };
}

function normalizeSprint500CaptchaKind(input: unknown, isEnterprise: unknown): Sprint500SupportedCaptchaKind | null {
  const value = String(input ?? "").trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (value === "recaptcha" || value === "recaptcha_v2" || value === "nocaptcha") {
    return isEnterprise === true ? "recaptcha_v2_enterprise" : "recaptcha_v2";
  }
  if (value === "recaptcha_v2_enterprise") return "recaptcha_v2_enterprise";
  if (value === "recaptcha_v3") return "recaptcha_v3";
  if (value === "turnstile" || value === "cf_turnstile") return "turnstile";
  if (value === "hcaptcha" || value === "h_captcha") return "hcaptcha";
  return null;
}

function isCaptchaBlocker(input: string | undefined) {
  return Boolean(input && /captcha|recaptcha|hcaptcha|turnstile/i.test(input));
}

function isRegistrationIgnorablePlacementBlocker(input: string | undefined) {
  return Boolean(input && REGISTRATION_IGNORABLE_PLACEMENT_BLOCKERS.has(input));
}

function toCaptchaProxy(proxy: Sprint500RegistrationProxy | null): CaptchaProxy | undefined {
  if (!proxy) return undefined;
  let url: URL;
  try {
    url = new URL(proxy.server);
  } catch {
    return undefined;
  }
  const protocol = url.protocol.replace(/:$/, "") || "http";
  const port = Number(url.port || (protocol === "https" ? 443 : 80));
  if (!url.hostname || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return {
    protocol,
    host: url.hostname.replace(/^\[(.*)]$/, "$1"),
    port,
    ...(proxy.username ? { username: proxy.username } : {}),
    ...(proxy.password ? { password: proxy.password } : {})
  };
}

function isSameSiteUrl(rawUrl: string, domain: string) {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = normalizeDomain(url.hostname);
  const target = normalizeDomain(domain);
  return Boolean(host && target && (
    host === target ||
    host.endsWith(`.${target}`) ||
    target.endsWith(`.${host}`)
  ));
}

function assertSprint500RegistrationDestination(
  observedUrl: string,
  candidate: Sprint500ReadyNoCaptchaCandidate
) {
  const domain = candidate.domain;
  if (!domain || isSameSiteUrl(observedUrl, domain)) return;
  let host = "";
  try {
    host = normalizeDomain(new URL(observedUrl).hostname);
  } catch {
    throw new Error("registration_destination_invalid");
  }
  if (
    /(^|\.)(?:facebook\.com|fb\.com|google\.com|accounts\.google\.com|apple\.com|linkedin\.com|twitter\.com|x\.com)$/.test(
      host
    )
  ) {
    throw new Error(`registration_destination_social_oauth_mismatch:${host}`);
  }
}

function runtimeRepairNeedsFreshSurface(unresolved: string[]) {
  return unresolved.some((reason) =>
    reason === "registration_form_not_found" ||
    reason === "registration_email_not_found" ||
    reason === "registration_password_not_found" ||
    reason === "registration_submit_not_found" ||
    reason === "runtime_registration_snapshot_unavailable"
  );
}

function buildRuntimeRegistrationLearning(
  candidate: Sprint500ReadyNoCaptchaCandidate,
  repair: Sprint500RuntimeRegistrationRepair,
  observedUrl: string
): Sprint500RegistrationRuntimeLearning {
  const domain = candidate.domain ?? candidate.registrationMap.registrationUrl;
  const sameSite = isSameSiteUrl(observedUrl, domain);
  const safeObservedUrl = sameSite ? stableRuntimeRegistrationUrl(observedUrl) : null;
  const map = repair.map;
  const highConfidence = Boolean(
    safeObservedUrl &&
    repair.unresolvedRequiredControls.length === 0 &&
    map.fields.email?.source === "detected" &&
    map.fields.password?.source === "detected" &&
    (!map.submit.source || map.submit.source === "detected") &&
    (!repair.captchaDetectedKind || Boolean(map.captcha))
  );
  return {
    version: 1,
    observedAt: new Date().toISOString(),
    observedUrl: safeObservedUrl,
    confidence: highConfidence ? "high" : "partial",
    registrationMap: highConfidence
      ? {
          ...map,
          version: Math.max(2, map.version ?? 1),
          registrationUrl: safeObservedUrl!
        }
      : null,
    captchaDetectedKind: repair.captchaDetectedKind,
    unresolvedRequiredControls: repair.unresolvedRequiredControls.slice(0, 20)
  };
}

function stableRuntimeRegistrationUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    url.hash = "";
    const allowed = new Set([
      "action",
      "agreed",
      "came_from",
      "do",
      "lang",
      "mode",
      "plan",
      "registration",
      "return_to"
    ]);
    for (const key of [...url.searchParams.keys()]) {
      if (!allowed.has(key.toLowerCase())) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

function normalizeDomain(input: string) {
  try {
    const url = input.includes("://") ? new URL(input) : new URL(`https://${input}`);
    return url.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return input.trim().toLowerCase().replace(/^www\./, "");
  }
}

function shouldCaptureErrorArtifacts(options: Sprint500RegistrationExecutorOptions) {
  if (options.errorArtifactsEnabled === false) return false;
  return Boolean(options.errorArtifactsDir || process.env.SPRINT500_ERROR_ARTIFACTS_DIR || process.env.WORKER_ARTIFACTS_DIR);
}

function resolveErrorArtifactsDir(options: Sprint500RegistrationExecutorOptions) {
  return resolve(
    options.errorArtifactsDir
      ?? process.env.SPRINT500_ERROR_ARTIFACTS_DIR
      ?? join(process.env.WORKER_ARTIFACTS_DIR ?? resolve(process.cwd(), "artifacts"), "sprint500", "errors")
  );
}

function artifactDomain(candidate: Sprint500ReadyNoCaptchaCandidate, registrationUrl: string) {
  if (candidate.domain) return normalizeDomain(candidate.domain);
  if (!registrationUrl) return null;
  try {
    return normalizeDomain(new URL(registrationUrl).hostname);
  } catch {
    return null;
  }
}

function logDomain(rawUrl: string) {
  try {
    return normalizeDomain(new URL(rawUrl).hostname);
  } catch {
    return "unknown";
  }
}

function sanitizeArtifactSegment(input: string) {
  return input
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || "unknown";
}

function sensitiveRedactionValues(session: Sprint500RegistrationSession) {
  return [session.email, session.password, session.username]
    .filter((value): value is string => Boolean(value && value.length >= 3));
}

function redactSensitiveValues(input: string, values: string[]) {
  let output = input;
  for (const value of values) {
    output = output.split(value).join("[REDACTED]");
  }
  return output;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function waitForUrlChange(page: Page, beforeSubmitUrl: string, timeoutMs: number) {
  return page.waitForURL((url) => url.href !== beforeSubmitUrl, { timeout: timeoutMs }).then(() => true, () => false);
}

async function gotoSprint500RegistrationSurface(
  page: Page,
  registrationUrl: string,
  timeoutMs: number,
  warnings: string[]
) {
  try {
    const response = await page.goto(registrationUrl, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await assertRegistrationAccessAvailable(page, response);
    return;
  } catch (error) {
    const message = errorMessage(error);
    if (/interrupted by another navigation|ERR_ABORTED|chrome-error:\/\/chromewebdata/i.test(message)) {
      let lastNavigationError: unknown = error;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await page.waitForTimeout(500 * (attempt + 1));
        await page.goto("about:blank", {
          waitUntil: "commit",
          timeout: Math.min(timeoutMs, 5_000)
        }).catch(() => undefined);
        try {
          const response = await page.goto(registrationUrl, {
            waitUntil: attempt === 0 ? "domcontentloaded" : "commit",
            timeout: timeoutMs
          });
          if (attempt > 0) {
            await page.waitForLoadState("domcontentloaded", {
              timeout: Math.min(8_000, timeoutMs)
            }).catch(() => undefined);
          }
          await assertRegistrationAccessAvailable(page, response);
          warnings.push(`Registration navigation recovered after ${attempt + 1} interrupted-browser retry.`);
          return;
        } catch (retryError) {
          lastNavigationError = retryError;
          if (!/interrupted by another navigation|ERR_ABORTED|chrome-error:\/\/chromewebdata/i.test(errorMessage(retryError))) {
            throw retryError;
          }
        }
      }
      throw lastNavigationError;
    }
    if (/ERR_CERT_COMMON_NAME_INVALID/i.test(message)) {
      const alternate = new URL(registrationUrl);
      alternate.hostname = alternate.hostname.startsWith("www.")
        ? alternate.hostname.slice(4)
        : `www.${alternate.hostname}`;
      const response = await page.goto(alternate.href, { waitUntil: "domcontentloaded", timeout: timeoutMs });
      await assertRegistrationAccessAvailable(page, response);
      warnings.push(`Registration navigation recovered from a certificate host mismatch via ${alternate.hostname}.`);
      return;
    }
    if (!/timeout/i.test(message)) throw error;
    const usable = await page.evaluate(() => {
      const textLength = (document.body?.innerText ?? "").trim().length;
      return document.readyState !== "loading" &&
        textLength > 20 &&
        Boolean(document.querySelector("input, button, form, [role='form']"));
    }).catch(() => false);
    if (usable === true) {
      warnings.push("Registration navigation exceeded the load deadline, but the interactive DOM was usable.");
      return;
    }
    const response = await page.goto(registrationUrl, { waitUntil: "commit", timeout: timeoutMs });
    await page.waitForLoadState("domcontentloaded", { timeout: Math.min(8_000, timeoutMs) }).catch(() => undefined);
    await assertRegistrationAccessAvailable(page, response);
    warnings.push("Registration navigation recovered with a commit-first retry after a load timeout.");
  }
}

export async function dismissSprint500CookieConsent(page: Page, warnings: string[]) {
  const buttons = [
    page.getByRole("button", {
      name: /^(?:deny|decline|reject(?: all)?|refuse(?: all)?|only necessary|necessary only|continue without accepting|ablehnen|nur notwendige|alle ablehnen|tout refuser|refuser|rechazar(?: todo)?|solo necesarias|отклонить|только необходимые|拒绝|仅必要)$/i
    }),
    page.locator(
      "#CybotCookiebotDialogBodyButtonDecline, [data-testid*='reject' i], [id*='cookie'][id*='decline' i], [id*='cookie'][id*='reject' i]"
    )
  ];
  for (const collection of buttons) {
    const button = collection.first();
    if (!(await button.isVisible().catch(() => false))) continue;
    const clicked = await button.click({ timeout: 3_000, noWaitAfter: true }).then(() => true, () => false);
    if (!clicked) continue;
    await page.waitForTimeout(400);
    warnings.push("Dismissed a cookie-consent overlay using its deny/non-essential option.");
    return true;
  }
  return false;
}

async function assertRegistrationAccessAvailable(page: Page, response: Response | null) {
  const status = response?.status() ?? null;
  if (status === 403 || status === 429 || status === 451) {
    throw new Error(`registration_access_blocked_http_${status}`);
  }
  const blockedMarker = await page.evaluate(() => {
    const title = document.title.replace(/\s+/g, " ").trim().toLowerCase();
    const visibleText = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    const leadingText = visibleText.slice(0, 2_000);
    const hasRegistrationSurface = Boolean(document.querySelector(
      "form input[type='password'], form input[type='email'], input[name*='password' i], input[name*='email' i]"
    ));
    const signal = `${title} ${leadingText}`;
    if (
      !hasRegistrationSurface &&
      /not available in (?:your|this) (?:country|region)|blocked in your (?:country|region)|geo.?restricted|service unavailable in your location/.test(signal)
    ) {
      return "geoblock";
    }
    if (
      !hasRegistrationSurface &&
      /^(?:access denied|forbidden|request forbidden|temporarily rate limited|too many requests)\b/.test(title || leadingText)
    ) {
      return "access_denied";
    }
    return null;
  }).catch(() => null);
  if (blockedMarker === "geoblock" || blockedMarker === "access_denied") {
    throw new Error(`registration_access_blocked_${blockedMarker}`);
  }
}

async function firstVisibleMarker(page: Page, markers: string[]) {
  for (const marker of markers) {
    const visible = await page.locator(marker).first().isVisible({ timeout: 500 }).catch(() => false);
    if (visible) return marker;
  }
  return null;
}

async function firstVisibleRegistrationFailureMarker(page: Page) {
  const markers = [
    "text=/wrong username or password|wrong password|invalid credentials|invalid login|incorrect username|incorrect password|authentication failed|login failed/i",
    "text=/email already exists|username already exists|already registered|invalid email|registration failed|sign up failed/i",
    "text=/неверн(?:ый|ые).*парол|неверн(?:ый|ые).*логин|ошибка авторизации|регистрация не удалась/i",
    "text=/identifiants? incorrect|mot de passe incorrect|adresse e-?mail existe d[ée]j[àa]|inscription a [ée]chou[ée]|ung[üu]ltige anmeldedaten|falsches passwort|e-?mail.*bereits|registrierung fehlgeschlagen/i",
    "text=/credenciales inv[áa]lidas|contrase[ñn]a incorrecta|correo.*ya existe|registro fall[óo]|credenciais inv[áa]lidas|senha incorreta|e-?mail.*j[áa] existe|cadastro falhou/i",
    "text=/凭据无效|密码错误|邮箱.*已存在|注册失败|帳號.*已存在/i"
  ];
  return firstVisibleMarker(page, markers);
}

async function visibleRuntimeCaptchaFailure(page: Page) {
  const detected = await page.evaluate(() => {
    const urlSignal = `${location.pathname} ${location.search} ${location.hash}`.toLowerCase();
    const visibleText = (document.body?.innerText ?? "").replace(/\s+/g, " ").toLowerCase().slice(0, 20_000);
    const failure = /captcha[_ -]?(?:failed|invalid|required)|complete (?:the )?captcha|captcha validation failed|verify (?:that )?you are human|robot check|провер.*captcha|капч|captcha.*(?:invalide|erforderlich|ung[üu]ltig|inv[áa]lid|obrigat[oó]ri)|v[ée]rifiez.*humain|kein roboter|no soy un robot|n[aã]o sou rob[oô]|人机验证|验证码/.test(
      `${urlSignal} ${visibleText}`
    );
    if (!failure) return null;
    if (document.querySelector(".h-captcha, iframe[src*='hcaptcha.com'], textarea[name='h-captcha-response']")) return "hcaptcha";
    if (document.querySelector(".cf-turnstile, iframe[src*='turnstile'], input[name='cf-turnstile-response']")) return "turnstile";
    if (document.querySelector(".g-recaptcha, iframe[src*='recaptcha'], textarea[name='g-recaptcha-response']")) return "recaptcha_v2";
    return "unknown_captcha";
  }).catch(() => null);
  return ["hcaptcha", "turnstile", "recaptcha_v2", "unknown_captcha"].includes(String(detected))
    ? String(detected)
    : null;
}

async function firstVisibleLoginFailureMarker(page: Page) {
  const markers = [
    "text=/wrong username or password|wrong password|invalid credentials|invalid login|incorrect username|incorrect password|authentication failed|login failed/i",
    "text=/неверн(?:ый|ые).*парол|неверн(?:ый|ые).*логин|ошибка авторизации/i"
  ];
  return firstVisibleMarker(page, markers);
}

interface Sprint500AccountAbsentMarker {
  evidence: string;
  fingerprint: string;
}

interface Sprint500RegistrationIdentityEvidence {
  outcome: "account_absent" | "account_exists";
  evidence: string;
  fingerprint: string;
}

async function visibleRegistrationIdentityEvidence(
  page: Page
): Promise<Sprint500RegistrationIdentityEvidence[]> {
  const markers = await page.evaluate(() => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const patterns: Array<{
      outcome: "account_absent" | "account_exists";
      locale: string;
      expression: RegExp;
    }> = [
      {
        outcome: "account_exists",
        locale: "en",
        expression: /already (?:exists|registered|in use|taken)|(?:email|e-mail|username|user name|account).{0,80}(?:exists|registered|in use|taken|unavailable)|an account.{0,80}(?:already|exists)/i
      },
      {
        outcome: "account_exists",
        locale: "multi",
        expression: /уже (?:существует|зарегистрирован|используется|занят)|(?:почт|логин|пользовател|аккаунт).{0,80}(?:уже|занят|используется)|bereits (?:registriert|vergeben|vorhanden)|d[ée]j[àa] (?:utilis[ée]|enregistr[ée]|pris)|ya (?:existe|est[aá] registrado|est[aá] en uso)|j[aá] (?:existe|est[aá] registrado|est[aá] em uso)|(?:邮箱|电子邮件|用户名|账户|帐号).{0,30}(?:已存在|已注册|被占用)/i
      },
      {
        outcome: "account_absent",
        locale: "en",
        expression: /(?:email|e-mail|username|user name).{0,60}(?:is |looks )?(?:available|not registered|not in use)|(?:available|not registered|not in use).{0,60}(?:email|e-mail|username|user name)|you can use this (?:email|username)|good to go/i
      },
      {
        outcome: "account_absent",
        locale: "multi",
        expression: /(?:почт|логин|имя пользовател).{0,60}(?:свобод|доступ|не зарегистрирован|не используется)|(?:e-?mail|benutzername).{0,60}(?:verf[üu]gbar|nicht registriert)|(?:correo|usuario).{0,60}(?:disponible|no registrado)|(?:e-?mail|utilisateur).{0,60}(?:disponible|pas enregistr)|(?:e-?mail|usu[aá]rio).{0,60}(?:dispon[ií]vel|n[aã]o registrad)|(?:邮箱|电子邮件|用户名).{0,30}(?:可用|未注册|未被使用)/i
      }
    ];
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(
      "[role='alert'], [role='status'], [aria-live], .error, .errors, .alert, .notice, .message, .help-block, .field-error, .field-message, form p, form li, form small, form [class*='valid'], form [class*='available']"
    )).filter(visible);
    const matches: Array<{
      outcome: "account_absent" | "account_exists";
      evidence: string;
      fingerprint: string;
    }> = [];
    for (const candidate of candidates) {
      const text = candidate.innerText.replace(/\s+/g, " ").trim().slice(0, 1_000);
      if (!text) continue;
      const matched = patterns.find(({ expression }) => expression.test(text));
      if (!matched) continue;
      matches.push({
        outcome: matched.outcome,
        evidence: `registration_identity_${matched.outcome}:${matched.locale}`,
        fingerprint: `${matched.outcome}:${matched.locale}:${text.toLowerCase()}`
      });
    }
    return matches.slice(0, 20);
  }).catch(() => []);
  return Array.isArray(markers) ? markers : [];
}

async function visibleAccountAbsentMarkers(page: Page): Promise<Sprint500AccountAbsentMarker[]> {
  const markers = await page.evaluate(() => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const patterns: Array<{ locale: string; expression: RegExp }> = [
      {
        locale: "en",
        expression: /no such (?:account|user)|no (?:account|user) (?:was )?found|account (?:does not|doesn't) exist|user (?:does not|doesn't) exist|email (?:address )?(?:was )?not found|unknown (?:account|user|email)|we (?:could not|couldn't) find (?:an? )?(?:account|email)|there is no account (?:associated|registered|linked)|doesn'?t seem like.{0,180}is registered|(?:account|user|username|email).{0,120}(?:is not|isn'?t|was not|wasn'?t|not).{0,40}registered/i
      },
      {
        locale: "ru",
        expression: /аккаунт.*не (?:найден|существует|зарегистрирован)|пользователь.*не (?:найден|существует|зарегистрирован)|уч[её]тн.*запис.*не (?:найден|существует)|адрес.*почт.*не (?:найден|зарегистрирован)/i
      },
      {
        locale: "zh",
        expression: /找不到.{0,40}(?:电子邮件|邮箱|用户|账户|帐号)|(?:电子邮件|邮箱|用户|账户|帐号).{0,40}(?:不存在|未找到|未注册)|没有.{0,30}(?:账户|帐号|用户)/i
      },
      {
        locale: "de-fr-es-pt",
        expression: /(?:kein|keine).{0,40}(?:konto|benutzer)|(?:konto|benutzer|e-?mail).{0,60}(?:nicht gefunden|existiert nicht|nicht registriert)|aucun compte|(?:compte|utilisateur|adresse e-?mail).{0,60}(?:introuvable|n'existe pas|pas enregistr)|no existe.{0,40}(?:cuenta|usuario)|(?:correo|cuenta|usuario).{0,60}(?:no est[aá] registrado|no se encontr[oó])|(?:conta|usu[aá]rio|e-?mail).{0,60}(?:n[aã]o existe|n[aã]o foi encontrad|n[aã]o est[aá] registrad)/i
      }
    ];
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(
      "[role='alert'], [role='status'], [aria-live], .error, .errors, .alert, .notice, .message, form p, form li, [role='dialog'] p, [role='dialog'] li"
    )).filter(visible);
    const matches: Array<{ evidence: string; fingerprint: string }> = [];
    for (const candidate of candidates) {
      const text = candidate.innerText.replace(/\s+/g, " ").trim().slice(0, 2_000);
      if (!text) continue;
      const matched = patterns.find(({ expression }) => expression.test(text));
      if (matched) {
        matches.push({
          evidence: `account_absent_dom_delta:${matched.locale}`,
          fingerprint: `${matched.locale}:${text.toLowerCase()}`
        });
      }
    }
    return matches.slice(0, 20);
  }).catch(() => []);
  return Array.isArray(markers) ? markers : [];
}

async function firstNewVisibleAccountAbsentMarker(
  page: Page,
  baseline: Sprint500AccountAbsentMarker[]
) {
  const previousFingerprints = new Set(baseline.map((marker) => marker.fingerprint));
  const current = await visibleAccountAbsentMarkers(page);
  return current.find((marker) => !previousFingerprints.has(marker.fingerprint))?.evidence ?? null;
}

async function firstVisiblePasswordResetFailureMarker(page: Page) {
  return firstVisibleMarker(page, [
    "text=/password reset (?:link|token).*(?:invalid|expired)|invalid reset (?:link|token)|unable to reset password|reset request failed/i",
    "text=/ссылк.*восстанов.*(?:недейств|истек)|токен.*сброс.*(?:недейств|истек)|не удалось.*(?:сброс|восстанов).*парол/i"
  ]);
}

async function firstVisiblePasswordResetSuccessMarker(page: Page) {
  return firstVisibleMarker(page, [
    "text=/password (?:has been |was )?(?:reset|changed|updated)|password reset successful|new password (?:has been )?saved/i",
    "text=/парол.*успешн.*(?:измен|сброш|обновл)|нов.*парол.*сохран/i"
  ]);
}

async function firstVisibleActivationFailureMarker(page: Page) {
  return firstVisibleMarker(page, [
    "text=/activation (?:link|token).*(?:invalid|expired|already used)|invalid activation|unable to activate|verification (?:link|token).*(?:invalid|expired)/i",
    "text=/ссылк.*активац.*(?:недейств|истек)|код.*подтвержд.*(?:недейств|истек)|не удалось.*активир/i"
  ]);
}

async function firstVisibleActivationSuccessMarker(page: Page) {
  return firstVisibleMarker(page, [
    "text=/account (?:has been )?activated|activation successful|email (?:address )?(?:has been )?(?:verified|confirmed)|verification successful|successfully (?:activated|verified|confirmed)/i",
    "text=/аккаунт.*активир|уч[её]тн.*запис.*активир|почт.*подтвержд|успешн.*(?:активац|подтвержд)/i"
  ]);
}

async function isSprint500RegistrationSurfaceVisible(page: Page, map: Sprint500RegistrationMap) {
  const emailVisible = map.fields.email
    ? await page.locator(map.fields.email.selector).first().isVisible().catch(() => false)
    : false;
  const passwordVisible = map.fields.password
    ? await page.locator(map.fields.password.selector).first().isVisible().catch(() => false)
    : false;
  const submitVisible = await page.locator(map.submit.selector).first().isVisible().catch(() => false);
  return passwordVisible && (emailVisible || submitVisible);
}

async function isSprint500PostRegistrationLoginSurfaceVisible(page: Page, loginMap: Sprint500PostRegistrationLoginMap) {
  const identitySelector = loginMap.fields.username?.active === false
    ? loginMap.fields.email?.selector
    : loginMap.fields.username?.selector ?? loginMap.fields.email?.selector;
  const passwordSelector = loginMap.fields.password?.selector;
  const submitSelector = loginMap.submit.selector;
  const identityVisible = identitySelector ? await page.locator(identitySelector).first().isVisible().catch(() => false) : false;
  const passwordVisible = passwordSelector ? await page.locator(passwordSelector).first().isVisible().catch(() => false) : false;
  const submitVisible = submitSelector ? await page.locator(submitSelector).first().isVisible().catch(() => false) : false;
  return passwordVisible && (identityVisible || submitVisible);
}

function resolvePostRegistrationLoginFieldValue(
  field: Sprint500RegistrationField | undefined,
  name: "email" | "username",
  session: Sprint500RegistrationSession
) {
  if (field?.kind === "username" || field?.kind === "login_username") return session.username;
  if (field?.kind === "email" || field?.kind === "login_email") return session.email;
  return name === "username" ? session.username : session.email;
}

function assertDetectedField(field: Sprint500RegistrationField | undefined, path: string) {
  if (!field) throw new Error(`${path} is required`);
  if (field.active === false) throw new Error(`${path} is inactive`);
  if (field.source !== "detected") throw new Error(`${path}.source must be detected`);
  assertSelector(field.selector, `${path}.selector`);
}

function assertOptionalDetectedField(field: Sprint500RegistrationField | undefined, path: string) {
  if (!field || field.active === false) return;
  if (field.source !== "detected") throw new Error(`${path}.source must be detected before execution`);
  assertSelector(field.selector, `${path}.selector`);
}

function assertDetectedSubmit(submit: Sprint500RegistrationSubmit | undefined) {
  if (!submit) throw new Error("registrationMap.submit is required");
  if (submit.source && submit.source !== "detected") throw new Error("registrationMap.submit.source must be detected");
  assertSelector(submit.selector, "registrationMap.submit.selector");
  if (submit.waitAfterSubmit !== undefined && submit.waitAfterSubmit !== "strict" && submit.waitAfterSubmit !== "settle") {
    throw new Error("registrationMap.submit.waitAfterSubmit must be strict or settle");
  }
}

function assertFieldInputMode(inputMode: unknown, path: string) {
  if (inputMode === undefined || inputMode === null) return;
  if (inputMode !== "sequential" && inputMode !== "fill" && inputMode !== "select" && inputMode !== "check") {
    throw new Error(`${path} must be sequential, fill, select, or check`);
  }
}

function assertOptionalPostRegistrationLoginMap(loginMap: Sprint500PostRegistrationLoginMap | undefined) {
  if (!loginMap) return;
  assertHttpUrl(loginMap.loginUrl, "registrationMap.postRegistrationLoginMap.loginUrl");
  if (!loginMap.fields.email && !loginMap.fields.username) {
    throw new Error("registrationMap.postRegistrationLoginMap.fields must include email or username");
  }
  assertOptionalDetectedField(loginMap.fields.email, "registrationMap.postRegistrationLoginMap.fields.email");
  assertDetectedField(loginMap.fields.password, "registrationMap.postRegistrationLoginMap.fields.password");
  assertOptionalDetectedField(loginMap.fields.username, "registrationMap.postRegistrationLoginMap.fields.username");
  assertDetectedSubmit(loginMap.submit);
}

function assertSelector(selector: unknown, path: string): asserts selector is string {
  if (typeof selector !== "string" || !selector.trim()) throw new Error(`${path} must be a non-empty selector`);
}

function assertHttpUrl(input: unknown, path: string) {
  if (typeof input !== "string") throw new Error(`${path} must be a URL string`);
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error(`${path} must be http(s)`);
  return url.toString();
}

function firstRecord(...items: unknown[]) {
  for (const item of items) {
    const record = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
    if (record) return record;
  }
  return null;
}

function recordValue(input: unknown, key: string) {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>)[key] : undefined;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : null;
}

function numberValue(input: unknown) {
  const parsed = Number(input);
  return Number.isFinite(parsed) ? parsed : null;
}
