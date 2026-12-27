import { BadRequestException } from "@nestjs/common";
import { Prisma, SiteAccountCredentialStatus } from "@prisma/client";
import {
  planSprint500RegistrationRepair,
  type Sprint500RegistrationRepairPlan
} from "@veriflow/shared";
import { siteMutationPermissionFailure } from "../sites/site-mutation-permission";

export interface Sprint500PersistRegistrationResultDto {
  candidate?: {
    id?: unknown;
    siteId?: unknown;
    domain?: unknown;
    metadata?: unknown;
  };
  proxy?: {
    id?: unknown;
    proxyEndpointId?: unknown;
    leaseId?: unknown;
  } | null;
  session?: {
    id?: unknown;
    emailAccountId?: unknown;
    leaseId?: unknown;
    siteLeaseId?: unknown;
    credentialStatus?: unknown;
    reusedExistingCredential?: unknown;
    session?: {
      email?: unknown;
      username?: unknown;
    };
  } | null;
  result?: Record<string, unknown>;
  candidateStatus?: unknown;
  proxyDisposition?: unknown;
  sessionDisposition?: unknown;
  account?: Record<string, unknown> | null;
}

export interface CandidateRow {
  id: string;
  siteId: string | null;
  domain: string;
  url: string;
  status: string;
  testStatus: string;
  analysis: Prisma.JsonValue | null;
  site: {
    id: string;
    domain: string;
    url: string;
    automationAllowed: boolean;
    requiresProxy?: boolean;
    status: string;
    permissionSource?: string | null;
  } | null;
}

function siteAccountCredentialStatusValue(input: unknown): SiteAccountCredentialStatus | null {
  const value = stringValue(input);
  if (value === SiteAccountCredentialStatus.allocated) return SiteAccountCredentialStatus.allocated;
  if (value === SiteAccountCredentialStatus.submitted) return SiteAccountCredentialStatus.submitted;
  if (value === SiteAccountCredentialStatus.confirmed) return SiteAccountCredentialStatus.confirmed;
  if (value === SiteAccountCredentialStatus.invalid) return SiteAccountCredentialStatus.invalid;
  return null;
}

export function sprint500CredentialStatusAfterResult(
  currentStatus: SiteAccountCredentialStatus,
  candidateStatus: string,
  result: Record<string, unknown>
) {
  if (currentStatus === SiteAccountCredentialStatus.invalid) return currentStatus;
  if (candidateStatus === "registered") return SiteAccountCredentialStatus.confirmed;
  const recovery = record(result.accountRecovery);
  if (
    recovery?.outcome === "account_absent" &&
    recovery.freshRegistrationAllowed === true &&
    result.submitAttempted !== true
  ) {
    return SiteAccountCredentialStatus.allocated;
  }
  if (result.submitAttempted === true && currentStatus !== SiteAccountCredentialStatus.confirmed) {
    return SiteAccountCredentialStatus.submitted;
  }
  return currentStatus;
}

export function toReadyNoCaptchaCandidateRecord(candidate: CandidateRow, options: {
  processWithCaptcha: boolean;
  captchaKinds: string[] | null;
  cmsFamily: Sprint500CmsFamilyFilter | null;
  domains: string[];
  retryFailed: boolean;
  repairFailed: boolean;
}) {
  if (!candidate.site || candidate.site.automationAllowed !== true) return null;
  if (siteMutationPermissionFailure(candidate.site)) return null;
  if (options.domains.length && !options.domains.includes(candidate.domain.toLowerCase())) return null;
  const analysis = record(candidate.analysis);
  if (!analysis) return null;
  if (options.cmsFamily && resolveSprint500CmsFamily(analysis) !== options.cmsFamily) return null;
  if (record(analysis.registrationProbe)?.status === "registered") return null;
  const priorRegistration = record(analysis.sprint500Registration);
  const priorRegistrationStatus = stringValue(priorRegistration?.status);
  const repairPlan = planSprint500RegistrationRepair({
    registration: priorRegistration,
    resourceFailure: analysis.sprint500RegistrationResourceFailure
  });
  let runtimeRepairEnabled = false;
  if (priorRegistrationStatus?.startsWith("failed_")) {
    if (!options.retryFailed) return null;
    if (!repairPlan) return null;
    const normalRetry = ["technical_retry", "recovery_only"].includes(repairPlan.nextAction);
    const automaticRepair = options.repairFailed &&
      repairPlan.retryable &&
      repairPlan.nextAction !== "manual_review";
    if (!normalRetry && !automaticRepair) return null;
    runtimeRepairEnabled = automaticRepair;
  }
  if (
    repairPlan?.nextAction === "recovery_only" &&
    !stringValue(priorRegistration?.emailAccountId)
  ) return null;
  if (
    !hasFreshSprint500RegistrationMap(analysis) &&
    !runtimeRepairEnabled
  ) return null;
  if (runtimeRepairEnabled && !canRunSprint500AutomaticRepairThroughDefer(analysis)) return null;
  const registrationMap = record(analysis.registrationMap);
  const mappedRegistrationMap =
    toRegistrationMap(registrationMap, null) ??
    (runtimeRepairEnabled
      ? toSprint500RuntimeRepairSeedMap(registrationMap, candidate.url || candidate.site.url)
      : null);
  if (!mappedRegistrationMap) return null;
  const repairCaptcha = sprint500RepairCaptchaAdmission({
    analysis,
    registrationMap: mappedRegistrationMap,
    repairPlan,
    runtimeRepairEnabled,
    processWithCaptcha: options.processWithCaptcha,
    supportedKinds: options.captchaKinds
  });
  if (runtimeRepairEnabled && repairCaptcha === null) return null;
  const ignoreRepairableDefer = runtimeRepairEnabled;
  const readyWithoutCaptcha = runtimeRepairEnabled
    ? repairCaptcha === false
    : isReadyWithoutCaptcha(analysis, ignoreRepairableDefer);
  const readyWithCaptcha = runtimeRepairEnabled
    ? repairCaptcha === true
    : !readyWithoutCaptcha &&
      options.processWithCaptcha &&
      isReadyWithCaptcha(analysis, options.captchaKinds, ignoreRepairableDefer);
  if (!readyWithoutCaptcha && !readyWithCaptcha) return null;
  return {
    id: candidate.id,
    siteId: candidate.siteId,
    domain: candidate.domain,
    candidate: {
      domain: candidate.domain,
      requiresProxy: candidate.site.requiresProxy === true,
      admissionStatus: readyWithCaptcha ? "ready_with_captcha" : "ready_no_captcha",
      capabilities: {
        registrationFormDetected: true,
        captchaDetected: readyWithCaptcha,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: false
      },
      registrationMap: mappedRegistrationMap,
      ...(runtimeRepairEnabled && repairPlan
        ? {
            registrationRepair: {
              mode: "auto",
              action: repairPlan.nextAction,
              source: repairPlan.source
            }
          }
        : {})
    },
    metadata: {
      source: "api_prisma_sprint500_registration",
      siteStatus: candidate.site.status,
      candidateStatus: candidate.status,
      candidateTestStatus: candidate.testStatus,
      ...(repairPlan ? { repairPlan } : {})
    }
  };
}

export function toRegistrationMapBackfillCandidateRecord(
  candidate: CandidateRow & { updatedAt: Date },
  options: {
    domains: string[];
    forceSelected?: boolean;
    retryTechnicalOnly?: boolean;
  }
) {
  if (!candidate.site || candidate.site.automationAllowed !== true) return null;
  if (options.domains.length && !options.domains.includes(candidate.domain.toLowerCase())) return null;
  const analysis = record(candidate.analysis) ?? {};
  if (record(analysis.registrationProbe)?.status === "registered") return null;
  const capabilities = record(analysis.capabilities);
  if (
    !options.forceSelected &&
    !options.retryTechnicalOnly &&
    (
      capabilities?.botChallengeDetected === true ||
      capabilities?.unsupportedRequiredFieldDetected === true ||
      isActiveSprint500AutoDefer(analysis)
    )
  ) return null;
  const registrationMap = record(analysis.registrationMap);
  const storedRegistrationUrl = stringValue(registrationMap?.registrationUrl);
  const registrationUrl = storedRegistrationUrl && /^https?:\/\//i.test(storedRegistrationUrl)
    ? storedRegistrationUrl
    : candidate.url;
  if (!/^https?:\/\//i.test(registrationUrl)) return null;
  const currentMap = toRegistrationMap(registrationMap, registrationUrl);
  const backfill = record(analysis.sprint500RegistrationMapBackfill);
  if (
    options.retryTechnicalOnly &&
    !(backfill?.retryable === true && isRetryableTechnicalScanFailure(stringValue(backfill.failureKind)))
  ) {
    return null;
  }
  const fields = record(registrationMap?.fields) ?? {};
  const needsBackfill = !currentMap ||
    stringValue(record(fields.email)?.source) !== "detected" ||
    stringValue(record(fields.password)?.source) !== "detected" ||
    stringValue(record(registrationMap?.submit)?.source) !== "detected" ||
    backfill?.status === "failed";
  if (!options.forceSelected && !options.retryTechnicalOnly && !needsBackfill) return null;
  return {
    id: candidate.id,
    siteId: candidate.siteId,
    domain: candidate.domain,
    url: candidate.url,
    registrationUrl,
    analysis: {
      registrationMap,
      admission: record(analysis.admission),
      capabilities
    },
    metadata: {
      source: "api_prisma_sprint500_registration_map_backfill",
      candidateStatus: candidate.status,
      candidateTestStatus: candidate.testStatus,
      siteStatus: candidate.site.status,
      updatedAt: candidate.updatedAt.toISOString()
    }
  };
}

export function isRetryableTechnicalScanFailure(input: string | null) {
  return ["network", "proxy", "dns", "timeout", "tls", "browser", "access_blocked", "site_unavailable"].includes(input ?? "");
}

function isReadyWithoutCaptcha(
  analysis: Record<string, unknown>,
  ignoreActiveAutoDefer = false
) {
  if (!ignoreActiveAutoDefer && isActiveSprint500AutoDefer(analysis)) return false;
  const admissionRegistration = record(record(analysis.admission)?.registration);
  if (admissionRegistration?.readyWithoutCaptcha === true) return true;
  if (analysis.admissionStatus === "ready_no_captcha") return true;
  const capabilities = record(analysis.capabilities);
  if (capabilities?.captchaDetected === true || capabilities?.botChallengeDetected === true || capabilities?.unsupportedRequiredFieldDetected === true) {
    return false;
  }
  return Boolean(toRegistrationMap(record(analysis.registrationMap), null));
}

function isReadyWithCaptcha(
  analysis: Record<string, unknown>,
  supportedKinds: string[] | null,
  ignoreActiveAutoDefer = false
) {
  if (!ignoreActiveAutoDefer && isActiveSprint500AutoDefer(analysis)) return false;
  const admissionRegistration = record(record(analysis.admission)?.registration);
  if (admissionRegistration?.readyWithCaptcha !== true && analysis.admissionStatus !== "ready_with_captcha") return false;
  const capabilities = record(analysis.capabilities);
  if (capabilities?.botChallengeDetected === true || capabilities?.unsupportedRequiredFieldDetected === true) return false;
  const captcha = record(toRegistrationMap(record(analysis.registrationMap), null)?.captcha);
  const kind = stringValue(captcha?.kind);
  return isSprint500AutomaticCaptchaKind(kind) && (!supportedKinds || supportedKinds.includes(kind!));
}

function sprint500RepairCaptchaAdmission(input: {
  analysis: Record<string, unknown>;
  registrationMap: Record<string, unknown>;
  repairPlan: Sprint500RegistrationRepairPlan | null;
  runtimeRepairEnabled: boolean;
  processWithCaptcha: boolean;
  supportedKinds: string[] | null;
}): boolean | null {
  if (!input.runtimeRepairEnabled) return false;
  const capabilities = record(input.analysis.capabilities);
  const captcha = record(input.registrationMap.captcha);
  const kind = stringValue(captcha?.kind);
  const planMentionsCaptcha = ["map_refresh", "provider_canary"].includes(
    input.repairPlan?.nextAction ?? ""
  ) && /captcha|provider|sitekey/.test(input.repairPlan?.reason ?? "");
  const captchaDetected =
    Boolean(captcha) ||
    capabilities?.captchaDetected === true ||
    input.analysis.admissionStatus === "ready_with_captcha" ||
    planMentionsCaptcha;
  if (!captchaDetected) return false;
  if (!input.processWithCaptcha) return null;
  if (kind && (!isSprint500AutomaticCaptchaKind(kind) || (
    input.supportedKinds &&
    !input.supportedKinds.includes(kind)
  ))) return null;
  return true;
}

function canRunSprint500AutomaticRepairThroughDefer(
  analysis: Record<string, unknown>
) {
  if (!isActiveSprint500AutoDefer(analysis)) return true;
  const defer = record(analysis.sprint500AutoDefer);
  const reason = (stringValue(defer?.reason) ?? "").toLowerCase();
  const source = stringValue(defer?.source);
  const automaticallyObserved = [
    "sprint500_error_visualizer",
    "sprint500_bulk_readonly_mapper"
  ].includes(source ?? "");
  if (automaticallyObserved) {
    // These defers are observations, not operator policy. The executor performs
    // a fresh read-only DOM repair before it fills any field, and fails before
    // submit when the live form is missing or still requires phone/payment.
    // CAPTCHA kinds without a compatible token route remain fail-closed.
    return !/captcha_(?:image|text_input)|unsupported_captcha/.test(reason);
  }
  return !/paywall|phone_required|registration_closed|blocked_by_spam_filter|bot_wall|oauth_only|captcha_(?:image|text_input)|unsupported_captcha/.test(
    reason
  );
}

const SPRINT500_REGISTRATION_MAP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const SPRINT500_AUTO_DEFER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;

export function isActiveSprint500AutoDefer(analysis: Record<string, unknown>, now = Date.now()) {
  const defer = record(analysis.sprint500AutoDefer);
  if (defer?.status !== "deferred") return false;
  const observedAt = stringValue(defer.observedAt);
  if (!observedAt) return false;
  const observedAtMs = Date.parse(observedAt);
  if (!Number.isFinite(observedAtMs) || observedAtMs > now + 5 * 60_000) return false;
  const expiresAt = stringValue(defer.expiresAt);
  if (expiresAt) {
    const expiresAtMs = Date.parse(expiresAt);
    return Number.isFinite(expiresAtMs) && expiresAtMs > now;
  }
  return now - observedAtMs <= SPRINT500_AUTO_DEFER_MAX_AGE_MS;
}

function hasFreshSprint500RegistrationMap(analysis: Record<string, unknown>, now = Date.now()) {
  const backfill = record(analysis.sprint500RegistrationMapBackfill);
  const backfillStatus = stringValue(backfill?.status);
  if (backfillStatus && backfillStatus !== "detected") return false;
  const observedAt =
    stringValue(backfill?.observedAt) ??
    stringValue(record(record(analysis.admission)?.registration)?.observedAt) ??
    stringValue(record(analysis.sprint500RegistrationLearning)?.learnedAt);
  if (!observedAt) return true;
  const observedAtMs = Date.parse(observedAt);
  if (!Number.isFinite(observedAtMs)) return false;
  return observedAtMs <= now + 5 * 60_000 && now - observedAtMs <= SPRINT500_REGISTRATION_MAP_MAX_AGE_MS;
}

function isSprint500AutomaticCaptchaKind(input: string | null) {
  return ["turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3", "hcaptcha"].includes(input ?? "");
}

function toRegistrationMap(input: Record<string, unknown> | null, fallbackUrl: string | null) {
  const registrationUrl = stringValue(input?.registrationUrl) ?? fallbackUrl;
  if (!registrationUrl || !/^https?:\/\//i.test(registrationUrl)) return null;
  if (input?.mode && input.mode !== "registration") return null;
  const fields = record(input?.fields) ?? {};
  const email = toDetectedField(fields.email);
  const password = toDetectedField(fields.password);
  const submit = toSubmit(input?.submit);
  if (!email || !password || !submit) return null;
  const postRegistrationLoginMap =
    toPostRegistrationLoginMap(input?.postRegistrationLoginMap) ??
    toAuthenticatedLoginMap(input?.authenticatedLogin);
  return {
    version: numberValue(input?.version) ?? 1,
    mode: "registration" as const,
    registrationUrl,
    fields: {
      email,
      password,
      ...(toDetectedField(fields.username, true) ? { username: toDetectedField(fields.username, true) } : {}),
      ...(toDetectedField(fields.passwordConfirmation, true) ? { passwordConfirmation: toDetectedField(fields.passwordConfirmation, true) } : {})
    },
    submit,
    additionalFields: array(input?.additionalFields).map(toAdditionalField).filter(Boolean),
    ...(toCaptchaContract(input) ? { captcha: toCaptchaContract(input)! } : {}),
    ...(record(input?.genericExactRegistration) ? { genericExactRegistration: record(input?.genericExactRegistration)! } : {}),
    ...(postRegistrationLoginMap ? { postRegistrationLoginMap } : {}),
    requiredCheckboxes: array(input?.requiredCheckboxes).map(toCheckbox).filter(Boolean),
    blockers: array(input?.blockers).map((blocker) => {
      const item = record(blocker);
      return item ? { type: stringValue(item.type) ?? undefined, message: stringValue(item.message) ?? undefined } : String(blocker);
    })
  };
}

function toSprint500RuntimeRepairSeedMap(
  input: Record<string, unknown> | null,
  fallbackUrl: string | null
) {
  const registrationUrl = stringValue(input?.registrationUrl) ?? fallbackUrl;
  if (!registrationUrl || !/^https?:\/\//i.test(registrationUrl)) return null;
  const fields = record(input?.fields) ?? {};
  const missingSelector = (name: string) => ({
    selector: `#__veriflow_runtime_repair_missing_${name}`,
    source: "detected" as const,
    kind: name
  });
  const postRegistrationLoginMap =
    toPostRegistrationLoginMap(input?.postRegistrationLoginMap) ??
    toAuthenticatedLoginMap(input?.authenticatedLogin);
  return {
    version: numberValue(input?.version) ?? 1,
    mode: "registration" as const,
    registrationUrl,
    fields: {
      email: toDetectedField(fields.email) ?? missingSelector("email"),
      password: toDetectedField(fields.password) ?? missingSelector("password"),
      ...(toDetectedField(fields.username, true)
        ? { username: toDetectedField(fields.username, true)! }
        : {}),
      ...(toDetectedField(fields.passwordConfirmation, true)
        ? { passwordConfirmation: toDetectedField(fields.passwordConfirmation, true)! }
        : {})
    },
    submit: toSubmit(input?.submit) ?? {
      selector: "#__veriflow_runtime_repair_missing_submit",
      source: "detected" as const,
      waitAfterSubmit: "strict" as const,
      evidence: ["runtime_repair_seed"]
    },
    additionalFields: array(input?.additionalFields).map(toAdditionalField).filter(Boolean),
    ...(toCaptchaContract(input) ? { captcha: toCaptchaContract(input)! } : {}),
    ...(record(input?.genericExactRegistration)
      ? { genericExactRegistration: record(input?.genericExactRegistration)! }
      : {}),
    ...(postRegistrationLoginMap ? { postRegistrationLoginMap } : {}),
    requiredCheckboxes: array(input?.requiredCheckboxes).map(toCheckbox).filter(Boolean),
    blockers: array(input?.blockers).map((blocker) => {
      const item = record(blocker);
      return item
        ? {
            type: stringValue(item.type) ?? undefined,
            message: stringValue(item.message) ?? undefined
          }
        : String(blocker);
    })
  };
}

function toAuthenticatedLoginMap(input: unknown) {
  const contract = record(input);
  if (
    contract?.kind !== "authenticated_login_observed_v1" ||
    numberValue(contract.version) !== 1
  ) return null;
  const loginUrl = stringValue(contract.loginEntryUrl);
  const identifierSelector = stringValue(contract.identifierSelector);
  const identifierKind = stringValue(contract.identifierKind);
  const passwordSelector = stringValue(contract.passwordSelector);
  const submitSelector = stringValue(contract.submitSelector);
  if (
    !loginUrl ||
    !/^https?:\/\//i.test(loginUrl) ||
    !identifierSelector ||
    !["email", "username", "username_or_email"].includes(identifierKind ?? "") ||
    !passwordSelector ||
    !submitSelector
  ) return null;
  const identifierField = {
    selector: identifierSelector,
    source: "detected",
    kind: identifierKind === "username" ? "login_username" : "login_email"
  };
  return {
    loginUrl,
    fields: {
      ...(identifierKind === "username"
        ? { username: identifierField }
        : { email: identifierField }),
      password: {
        selector: passwordSelector,
        source: "detected",
        kind: "login_password"
      }
    },
    submit: {
      selector: submitSelector,
      source: "detected",
      waitAfterSubmit: "settle" as const
    },
    successMarkers: []
  };
}

function toPostRegistrationLoginMap(input: unknown) {
  const loginMap = record(input);
  const loginUrl = stringValue(loginMap?.loginUrl);
  if (!loginUrl || !/^https?:\/\//i.test(loginUrl)) return null;
  const fields = record(loginMap?.fields) ?? {};
  const email = toDetectedField(fields.email);
  const username = toDetectedField(fields.username, true);
  const password = toDetectedField(fields.password);
  const submit = toSubmit(loginMap?.submit);
  if ((!email && !username) || !password || !submit) return null;
  return {
    loginUrl,
    fields: {
      ...(email ? { email } : {}),
      password,
      ...(username ? { username } : {})
    },
    submit,
    successMarkers: array(loginMap?.successMarkers).map(String).slice(0, 10)
  };
}

function toCaptchaContract(input: Record<string, unknown> | null) {
  const generic = record(input?.genericExactRegistration);
  const raw = record(input?.captcha) ?? record(generic?.captcha) ?? generic;
  if (!raw) return null;
  const kind = normalizeCaptchaKind(raw.kind ?? raw.type ?? raw.captchaType, raw.isEnterprise);
  const responseSelector = stringValue(raw.responseSelector);
  const siteKey = stringValue(raw.siteKey ?? raw.websiteKey);
  const siteKeySelector = stringValue(raw.siteKeySelector);
  if (!kind || !responseSelector || (!siteKey && !siteKeySelector)) return null;
  return {
    kind,
    responseSelector,
    ...(siteKey ? { siteKey } : {}),
    ...(siteKeySelector ? { siteKeySelector } : {}),
    ...(stringValue(raw.scopeSelector) ? { scopeSelector: stringValue(raw.scopeSelector) } : {}),
    ...(stringValue(raw.action) ? { action: stringValue(raw.action) } : {}),
    ...(numberValue(raw.minScore) === null ? {} : { minScore: numberValue(raw.minScore) }),
    ...(typeof raw.isEnterprise === "boolean" ? { isEnterprise: raw.isEnterprise } : {})
  };
}

function normalizeCaptchaKind(input: unknown, isEnterprise: unknown) {
  const value = String(input ?? "").trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (value === "recaptcha" || value === "recaptcha_v2" || value === "nocaptcha") {
    return isEnterprise === true ? "recaptcha_v2_enterprise" : "recaptcha_v2";
  }
  if (value === "recaptcha_v2_enterprise" || value === "recaptcha_v3" || value === "turnstile" || value === "hcaptcha") return value;
  if (value === "h_captcha") return "hcaptcha";
  if (value === "cf_turnstile") return "turnstile";
  return null;
}

function toDetectedField(input: unknown, optional = false) {
  const field = record(input);
  const selector = stringValue(field?.selector);
  if (!field || !selector || field.source !== "detected") return null;
  return {
    selector,
    source: "detected",
    ...(stringValue(field.kind) ? { kind: stringValue(field.kind) } : {}),
    ...(stringValue(field.inputMode) ? { inputMode: stringValue(field.inputMode) } : {}),
    ...(optional || field.optional === true ? { optional: true } : {}),
    ...(field.active === false ? { active: false } : {})
  };
}

function toAdditionalField(input: unknown) {
  const field = toDetectedField(input, false);
  const source = record(input);
  const value = stringValue(source?.value);
  const valueSource = stringValue(source?.valueSource);
  if (!field || (!value && !["session_email", "session_username", "session_password"].includes(valueSource ?? ""))) return null;
  return {
    ...field,
    ...(value ? { value } : {}),
    ...(stringValue(source?.name) ? { name: stringValue(source?.name) } : {}),
    ...(valueSource ? { valueSource } : {})
  };
}

function toSubmit(input: unknown) {
  const submit = record(input);
  const selector = stringValue(submit?.selector);
  if (!selector) return null;
  const source = stringValue(submit?.source);
  return {
    selector,
    ...(source ? { source } : {}),
    ...(submit?.waitAfterSubmit === "strict" || submit?.waitAfterSubmit === "settle" ? { waitAfterSubmit: submit.waitAfterSubmit } : {}),
    evidence: array(submit?.evidence).map(String).slice(0, 10)
  };
}

function toCheckbox(input: unknown) {
  const checkbox = record(input);
  const selector = stringValue(checkbox?.selector);
  if (!selector) return null;
  return {
    selector,
    ...(stringValue(checkbox?.source) ? { source: stringValue(checkbox?.source) } : {}),
    ...(checkbox?.optional === true ? { optional: true } : {}),
    ...(checkbox?.active === false ? { active: false } : {}),
    evidence: array(checkbox?.evidence).map(String).slice(0, 10)
  };
}

export function mergeSprint500RegistrationAnalysis(
  existing: unknown,
  input: {
    candidateStatus: string;
    result: Record<string, unknown>;
    input: Sprint500PersistRegistrationResultDto;
    hardBlocker: Sprint500HardRegistrationBlocker | null;
    finishedAt: Date;
  }
) {
  const base = record(existing) ?? {};
  const previousRegistration = record(base.sprint500Registration);
  const currentUrl = stringValue(input.result.currentUrl);
  const registrationUrl = stringValue(input.result.registrationUrl);
  const error = stringValue(input.result.error);
  const assignedUsername = stringValue(record(input.input.account)?.username)
    ?? stringValue(record(input.input.session?.session)?.username);
  const success = input.candidateStatus === "registered";
  const hardBlockerPatch = input.hardBlocker ? sprint500HardBlockerAnalysisPatch(base, input.hardBlocker, input.finishedAt) : {};
  const runtimeLearning = record(input.result.runtimeLearning);
  const learnedRegistrationMap = toSafeRuntimeLearnedRegistrationMap(
    runtimeLearning,
    stringValue(input.input.candidate?.domain)
  );
  const runtimeCaptchaKind = stringValue(runtimeLearning?.captchaDetectedKind);
  const learnedCaptchaDetected = Boolean(record(learnedRegistrationMap?.captcha));
  const learnedCaptchaSupported = !learnedCaptchaDetected || isSprint500AutomaticCaptchaKind(
    stringValue(record(learnedRegistrationMap?.captcha)?.kind)
  );
  const submitAttempted = input.result.submitAttempted === true;
  const plannedRepair = record(record(input.input.candidate?.metadata)?.repairPlan);
  const previousRepairAttemptCount = Math.max(
    0,
    Math.trunc(numberValue(previousRegistration?.repairAttemptCount) ?? 0)
  );
  const credentialStatusBefore = siteAccountCredentialStatusValue(input.input.session?.credentialStatus);
  const credentialStatusAfter = credentialStatusBefore
    ? sprint500CredentialStatusAfterResult(credentialStatusBefore, input.candidateStatus, input.result)
    : null;
  const firstSubmitAttemptedAt =
    stringValue(previousRegistration?.firstSubmitAttemptedAt) ??
    (previousRegistration?.submitAttempted === true
      ? stringValue(previousRegistration.completedAt)
      : null) ??
    (submitAttempted ? input.finishedAt.toISOString() : null);
  const lastSubmitAttemptedAt = submitAttempted
    ? input.finishedAt.toISOString()
    : stringValue(previousRegistration?.lastSubmitAttemptedAt) ??
      (previousRegistration?.submitAttempted === true
        ? stringValue(previousRegistration.completedAt)
        : null);
  const runtimeLearningPatch = runtimeLearning
    ? {
        sprint500RegistrationLearning: {
          version: 1,
          learnedAt: stringValue(runtimeLearning.observedAt) ?? input.finishedAt.toISOString(),
          observedUrl: stringValue(runtimeLearning.observedUrl),
          confidence: runtimeLearning.confidence === "high" ? "high" : "partial",
          applied: Boolean(learnedRegistrationMap),
          captchaDetectedKind: runtimeCaptchaKind,
          unresolvedRequiredControls: array(runtimeLearning.unresolvedRequiredControls).map(String).slice(0, 20)
        },
        ...(learnedRegistrationMap
          ? {
              registrationMap: learnedRegistrationMap,
              capabilities: {
                ...(record(base.capabilities) ?? {}),
                registrationFormDetected: true,
                captchaDetected: learnedCaptchaDetected,
                botChallengeDetected: false,
                unsupportedRequiredFieldDetected: !learnedCaptchaSupported
              },
              admissionStatus: learnedCaptchaDetected
                ? learnedCaptchaSupported ? "ready_with_captcha" : "deferred"
                : "ready_no_captcha",
              admission: {
                ...(record(base.admission) ?? {}),
                registration: {
                  ...(record(record(base.admission)?.registration) ?? {}),
                  readyWithoutCaptcha: !learnedCaptchaDetected,
                  readyWithCaptcha: learnedCaptchaDetected && learnedCaptchaSupported,
                  source: "sprint500_registration_runtime_learning",
                  observedAt: input.finishedAt.toISOString()
                }
              }
            }
          : runtimeCaptchaKind
            ? {
                capabilities: {
                  ...(record(base.capabilities) ?? {}),
                  captchaDetected: true
                },
                admissionStatus: "runtime_captcha_requires_exact_contract",
                admission: {
                  ...(record(base.admission) ?? {}),
                  registration: {
                    ...(record(record(base.admission)?.registration) ?? {}),
                    readyWithoutCaptcha: false,
                    readyWithCaptcha: false,
                    source: "sprint500_registration_runtime_learning",
                    observedAt: input.finishedAt.toISOString()
                  }
                }
              }
            : {})
      }
    : {};
  return {
    ...base,
    ...runtimeLearningPatch,
    ...hardBlockerPatch,
    sprint500Registration: {
      version: 1,
      status: input.candidateStatus,
      completedAt: input.finishedAt.toISOString(),
      currentUrl,
      registrationUrl,
      successSignal: stringValue(input.result.successSignal),
      captcha: record(input.result.captcha),
      captchaAttempts: sprint500CaptchaAttempts(input.result.captchaAttempts),
      failureDecision: record(input.result.failureDecision),
      emailActivation: record(input.result.emailActivation),
      accountRecovery: record(input.result.accountRecovery),
      errorArtifact: record(input.result.errorArtifact),
      error,
      submitAttempted,
      networkPath: stringValue(input.result.networkPath),
      directAttempted: ["direct", "direct_then_proxy"].includes(stringValue(input.result.networkPath) ?? ""),
      proxyFallbackAttempted: stringValue(input.result.networkPath) === "direct_then_proxy",
      proxyFallbackReason: stringValue(input.result.proxyFallbackReason),
      proxyFallbackSkippedReason: stringValue(input.result.proxyFallbackSkippedReason),
      ...(firstSubmitAttemptedAt ? { firstSubmitAttemptedAt } : {}),
      ...(lastSubmitAttemptedAt ? { lastSubmitAttemptedAt } : {}),
      sessionDisposition: sprint500SessionDisposition(input.input.sessionDisposition),
      ...(credentialStatusBefore ? { credentialStatusBefore } : {}),
      ...(credentialStatusAfter ? { credentialStatusAfter } : {}),
      ...(plannedRepair
        ? {
            repairAttemptCount: previousRepairAttemptCount + 1,
            repairExecution: {
              action: stringValue(plannedRepair.nextAction),
              source: stringValue(plannedRepair.source),
              startedFromFailureClass: stringValue(plannedRepair.failureClass),
              completedAt: input.finishedAt.toISOString(),
              outcome: success ? "recovered" : "failed"
            }
          }
        : previousRepairAttemptCount
          ? { repairAttemptCount: previousRepairAttemptCount }
          : {}),
      accountRecoveryRequired: input.input.session?.reusedExistingCredential === true,
      filledFields: array(input.result.filledFields).map(String).slice(0, 20),
      checkedCheckboxes: array(input.result.checkedCheckboxes).map(String).slice(0, 20),
      proxyEndpointId: stringValue(input.input.proxy?.proxyEndpointId) ?? stringValue(input.input.proxy?.id),
      emailAccountId: stringValue(input.input.session?.emailAccountId) ?? stringValue(input.input.session?.id)
    },
    ...(success
      ? {
          registrationProbe: {
            version: 1,
            ...(record(base.registrationProbe) ?? {}),
            status: "registered",
            completedAt: input.finishedAt.toISOString(),
            currentUrl,
            registrationCheckpointUrl: currentUrl,
            ...(currentUrl ? { profileUrl: currentUrl } : {}),
            ...(assignedUsername ? { assignedUsername } : {}),
            evidence: {
              source: "sprint500_registration_batch",
              successPolicy: "persisted",
              successSignal: stringValue(input.result.successSignal),
              captcha: record(input.result.captcha),
              emailActivation: record(input.result.emailActivation),
              accountRecovery: record(input.result.accountRecovery),
              errorArtifact: record(input.result.errorArtifact),
              registrationUrl,
              ...(currentUrl ? { url: currentUrl } : {})
            }
          }
        }
      : {})
  };
}

export function mergeSprint500RegistrationResourceFailureAnalysis(
  existing: unknown,
  result: Record<string, unknown>,
  finishedAt: Date
) {
  const base = record(existing) ?? {};
  return {
    ...base,
    sprint500RegistrationResourceFailure: {
      version: 1,
      observedAt: finishedAt.toISOString(),
      reason:
        stringValue(record(result.failureDecision)?.reason) ??
        stringValue(result.error) ??
        "session_unavailable",
      failureDecision: record(result.failureDecision)
    }
  };
}

function sprint500CaptchaAttempts(value: unknown) {
  return array(value)
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    .slice(0, 20)
    .map((entry) => ({
      provider: stringValue(entry.provider),
      type: stringValue(entry.type),
      status: stringValue(entry.status),
      classification: stringValue(entry.classification),
      retryable: entry.retryable === true,
      attempts: numberValue(entry.attempts),
      timeoutMs: numberValue(entry.timeoutMs),
      cost: numberValue(entry.cost),
      durationMs: numberValue(entry.durationMs),
      taskId: stringValue(entry.taskId) ?? numberValue(entry.taskId),
      errorCode: stringValue(entry.errorCode),
      error: stringValue(entry.error)?.slice(0, 500) ?? null
    }));
}

function toSafeRuntimeLearnedRegistrationMap(
  runtimeLearning: Record<string, unknown> | null,
  candidateDomain: string | null
) {
  if (!runtimeLearning || runtimeLearning.confidence !== "high" || !candidateDomain) return null;
  const learnedMap = toRegistrationMap(record(runtimeLearning.registrationMap), null);
  if (!learnedMap || !sameSiteRegistrationUrl(learnedMap.registrationUrl, candidateDomain)) return null;
  return learnedMap;
}

function sameSiteRegistrationUrl(rawUrl: string, rawDomain: string) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
    const domain = rawDomain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
    return Boolean(
      host &&
      domain &&
      (host === domain || host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`))
    );
  } catch {
    return false;
  }
}

export function mergeSprint500RegistrationMapBackfillAnalysis(
  existing: unknown,
  input: {
    status: "detected" | "deferred" | "failed";
    result: Record<string, unknown>;
    finishedAt: Date;
  }
) {
  const base = record(existing) ?? {};
  const registrationMap = record(input.result.registrationMap);
  const blockers = array(input.result.blockers).map(record).filter(Boolean) as Record<string, unknown>[];
  const reason = stringValue(input.result.reason);
  const admissionStatus = stringValue(input.result.admissionStatus);
  if (input.status === "detected" && registrationMap) {
    const captchaKind = stringValue(record(registrationMap.captcha)?.kind);
    const captchaDetected = Boolean(record(registrationMap.captcha));
    const captchaSupported = !captchaKind || isSprint500AutomaticCaptchaKind(captchaKind);
    return {
      ...base,
      capabilities: {
        ...(record(base.capabilities) ?? {}),
        registrationFormDetected: true,
        captchaDetected,
        botChallengeDetected: false,
        unsupportedRequiredFieldDetected: !captchaSupported,
        profileUrlDetected: true
      },
      admissionStatus: captchaDetected
        ? captchaSupported ? "ready_with_captcha" : "deferred"
        : "ready_no_captcha",
      admission: {
        ...(record(base.admission) ?? {}),
        registration: {
          ...(record(record(base.admission)?.registration) ?? {}),
          readyWithoutCaptcha: !captchaDetected,
          readyWithCaptcha: captchaDetected && captchaSupported,
          source: "sprint500_bulk_readonly_mapper",
          observedAt: input.finishedAt.toISOString()
        }
      },
      registrationMap,
      sprint500AutoDefer: null,
      sprint500RegistrationMapBackfill: sprint500BackfillSnapshot(input, { reason, blockers })
    };
  }

  const blockerEvidence = record(record(input.result.observation)?.blockerEvidence);
  const blockerEvidenceType = stringValue(blockerEvidence?.type);
  const blockerEvidenceScope = stringValue(blockerEvidence?.scope);
  const hasDurableScope =
    (blockerEvidenceScope === "page" &&
      ["blocked_by_spam_filter", "bot_wall", "registration_closed"].includes(blockerEvidenceType ?? "")) ||
    (blockerEvidenceScope === "form" &&
      ["phone_required", "oauth_only", "paywall"].includes(blockerEvidenceType ?? ""));
  const hardBlocker: Sprint500HardRegistrationBlocker | null =
    input.status === "deferred" && hasDurableScope
      ? {
          reason: blockerEvidenceType!,
          type: blockerEvidenceType!,
          message: stringValue(blockerEvidence?.phrase) ?? blockerEvidenceType!,
          scope: blockerEvidenceScope as "page" | "form"
        }
      : null;
  return {
    ...base,
    ...(hardBlocker
      ? sprint500HardBlockerAnalysisPatch(
          base,
          hardBlocker,
          input.finishedAt,
          "sprint500_bulk_readonly_mapper"
        )
      : {}),
    sprint500RegistrationMapBackfill: sprint500BackfillSnapshot(input, { reason, blockers })
  };
}

function sprint500BackfillSnapshot(
  input: {
    status: "detected" | "deferred" | "failed";
    result: Record<string, unknown>;
    finishedAt: Date;
  },
  extra: { reason: string | null; blockers: Record<string, unknown>[] }
) {
  const diagnostics = sprint500BackfillDiagnostics(input.result.observation);
  return {
    version: 5,
    status: input.status,
    observedAt: input.finishedAt.toISOString(),
    batchId: stringValue(input.result.batchId),
    admissionStatus: stringValue(input.result.admissionStatus),
    reason: extra.reason,
    failureKind: stringValue(input.result.failureKind),
    retryable: input.result.retryable === true,
    blockers: extra.blockers,
    currentUrl: stringValue(input.result.currentUrl),
    attemptedUrls: array(input.result.attemptedUrls).map(String).slice(0, 12),
    durationMs: numberValue(input.result.durationMs),
    network: sprint500BackfillNetwork(input.result.scanNetwork),
    routeDiagnostics: sprint500RouteDiagnostics(input.result.routeDiagnostics),
    ...(diagnostics ? { diagnostics } : {}),
    source: "sprint500_bulk_readonly_mapper"
  };
}

function sprint500RouteDiagnostics(input: unknown) {
  return array(input).map(record).filter((entry): entry is Record<string, unknown> => Boolean(entry)).slice(0, 12).map((entry) => ({
    requestedUrl: stringValue(entry.requestedUrl),
    finalUrl: stringValue(entry.finalUrl),
    httpStatus: numberValue(entry.httpStatus),
    outcome: stringValue(entry.outcome),
    failureKind: stringValue(entry.failureKind),
    reason: stringValue(entry.reason),
    retryAfter: stringValue(entry.retryAfter),
    server: stringValue(entry.server),
    protection: stringValue(entry.protection)
  }));
}

function sprint500BackfillNetwork(input: unknown) {
  const network = record(input);
  return {
    path: stringValue(network?.path),
    directAttemptedRoutes: numberValue(network?.directAttemptedRoutes) ?? 0,
    proxyAttemptedRoutes: numberValue(network?.proxyAttemptedRoutes) ?? 0,
    proxyFallbackReason: stringValue(network?.proxyFallbackReason),
    proxyFallbackSkippedReason: stringValue(network?.proxyFallbackSkippedReason)
  };
}

function sprint500BackfillDiagnostics(input: unknown) {
  const observation = record(input);
  if (!observation) return null;
  const unsupportedRequiredControls = array(observation.unsupportedRequiredControls)
    .map(record)
    .filter((control): control is Record<string, unknown> => Boolean(control))
    .slice(0, 20)
    .map((control) => ({
      tag: stringValue(control.tag),
      type: stringValue(control.type),
      name: stringValue(control.name),
      id: stringValue(control.id),
      label: stringValue(control.label),
      selector: stringValue(control.selector)
    }));
  const additionalFields = array(observation.additionalFields)
    .map(record)
    .filter((field): field is Record<string, unknown> => Boolean(field))
    .slice(0, 20)
    .map((field) => ({
      selector: stringValue(field.selector),
      name: stringValue(field.name),
      kind: stringValue(field.kind),
      inputMode: stringValue(field.inputMode),
      valueSource: stringValue(field.valueSource)
    }));
  return {
    formCount: numberValue(observation.formCount) ?? 0,
    emailSelector: stringValue(observation.emailSelector),
    passwordSelector: stringValue(observation.passwordSelector),
    usernameSelector: stringValue(observation.usernameSelector),
    submitSelector: stringValue(observation.submitSelector),
    additionalFields,
    unsupportedRequiredClipAount: numberValue(observation.unsupportedRequiredClipAount) ?? unsupportedRequiredControls.length,
    unsupportedRequiredControls,
    captcha: record(observation.captcha),
    blocker: stringValue(observation.blocker),
    blockerEvidence: record(observation.blockerEvidence)
  };
}

export interface Sprint500HardRegistrationBlocker {
  type: string;
  reason: string;
  message: string;
  scope: "page" | "form";
}

function sprint500HardBlockerAnalysisPatch(
  base: Record<string, unknown>,
  blocker: Sprint500HardRegistrationBlocker,
  observedAt: Date,
  source = "sprint500_error_visualizer"
) {
  const existingMap = record(base.registrationMap);
  const existingAdmission = record(base.admission);
  return {
    capabilities: {
      ...(record(base.capabilities) ?? {}),
      registrationFormDetected: false,
      captchaDetected: blocker.type === "captcha" || blocker.type === "unsupported_captcha",
      botChallengeDetected: blocker.type === "bot_wall" || blocker.type === "blocked_by_spam_filter",
      unsupportedRequiredFieldDetected: ["phone_required", "oauth_only", "paywall", "unsupported_required_control"].includes(blocker.type)
    },
    admissionStatus: "deferred",
    admission: {
      ...(existingAdmission ?? {}),
      registration: {
        ...(record(existingAdmission?.registration) ?? {}),
        readyWithoutCaptcha: false,
        readyWithCaptcha: false,
        deferredReason: blocker.reason,
        source,
        observedAt: observedAt.toISOString()
      }
    },
    ...(existingMap
      ? {
          registrationMap: {
            ...existingMap,
            blockers: appendUniqueBlocker(existingMap.blockers, {
              type: blocker.type,
              message: blocker.message,
              scope: blocker.scope,
              source
            })
          }
        }
      : {}),
    sprint500AutoDefer: {
      version: 2,
      status: "deferred",
      reason: blocker.reason,
      blockerType: blocker.type,
      message: blocker.message,
      scope: blocker.scope,
      source,
      observedAt: observedAt.toISOString(),
      expiresAt: new Date(observedAt.getTime() + SPRINT500_AUTO_DEFER_MAX_AGE_MS).toISOString()
    }
  };
}

export function classifySprint500HardRegistrationBlocker(result: Record<string, unknown>): Sprint500HardRegistrationBlocker | null {
  const artifact = record(result.errorArtifact);
  const blockerEvidence =
    record(result.blockerEvidence) ??
    record(artifact?.blockerEvidence) ??
    record(record(result.runtimeLearning)?.blockerEvidence);
  const evidenceType = stringValue(blockerEvidence?.type);
  const evidenceScope = stringValue(blockerEvidence?.scope);
  const evidencePhrase = stringValue(blockerEvidence?.phrase);
  if (
    evidenceScope === "page" &&
    ["blocked_by_spam_filter", "bot_wall", "registration_closed"].includes(evidenceType ?? "")
  ) {
    return {
      type: evidenceType!,
      reason: evidenceType!,
      message: evidencePhrase ?? evidenceType!,
      scope: "page"
    };
  }
  if (
    evidenceScope === "form" &&
    ["phone_required", "oauth_only", "paywall"].includes(evidenceType ?? "")
  ) {
    return {
      type: evidenceType!,
      reason: evidenceType!,
      message: evidencePhrase ?? evidenceType!,
      scope: "form"
    };
  }

  const pageHaystack = [
    ...array(artifact?.formErrorMessages).map((value) => String(value)),
    stringValue(artifact?.visibleTextExcerpt)
  ].filter(Boolean).join("\n").toLowerCase();
  const pageChecks: Array<{ type: string; reason: string; pattern: RegExp }> = [
    { type: "blocked_by_spam_filter", reason: "blocked_by_spam_filter", pattern: /stop spammers|spam filter|blacklist|allowlist|blocked by spam|anti[-\s]?spam/ },
    {
      type: "bot_wall",
      reason: "bot_wall",
      pattern: /cloudflare (?:ray id|security|challenge)|attention required.*cloudflare|sorry, you have been blocked|verify you are human|checking your browser|security verification|just a moment/
    },
    { type: "registration_closed", reason: "registration_closed", pattern: /new registrations? (?:are )?(?:currently )?not (?:being )?accepted|registrations? (?:are |is )?(?:currently )?(?:closed|disabled|unavailable)|sign[-\s]?ups? (?:are |is )?(?:closed|disabled)/ }
  ];
  const pageMatch = pageChecks.find((check) => check.pattern.test(pageHaystack));
  if (pageMatch) {
    return {
      type: pageMatch.type,
      reason: pageMatch.reason,
      message: pageMatch.reason,
      scope: "page"
    };
  }

  const formHaystack = array(artifact?.formErrorMessages)
    .map((value) => String(value))
    .join("\n")
    .toLowerCase();
  const formChecks: Array<{ type: string; reason: string; pattern: RegExp }> = [
    {
      type: "unsupported_captcha",
      reason: "unsupported_captcha",
      pattern: /unsupported captcha|captcha.*unsupported|image captcha|random images?|security image|verification image/
    }
  ];
  const formMatch = formChecks.find((check) => check.pattern.test(formHaystack));
  return formMatch
    ? {
        type: formMatch.type,
        reason: formMatch.reason,
        message: formMatch.reason,
        scope: "form"
      }
    : null;
}

function appendUniqueBlocker(input: unknown, blocker: Record<string, unknown>) {
  const existing = array(input);
  const type = stringValue(blocker.type);
  if (type && existing.map(record).some((item) => stringValue(item?.type) === type)) return existing;
  return [...existing, blocker].slice(0, 20);
}

export function sprint500SessionDisposition(input: unknown) {
  const value = stringValue(input);
  if (["mark_used", "release", "quarantine_unknown", "not_assigned"].includes(value ?? "")) return value as "mark_used" | "release" | "quarantine_unknown" | "not_assigned";
  return "not_assigned";
}

export function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

export function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

export function stringValue(input: unknown) {
  return typeof input === "string" && input.trim().length > 0 ? input.trim() : null;
}

export function numberValue(input: unknown) {
  const parsed = Number(input);
  return Number.isFinite(parsed) ? parsed : null;
}

export type Sprint500CmsFamilyFilter = "xenforo" | "phpbb" | "wordpress";

function resolveSprint500CmsFamily(analysis: Record<string, unknown>) {
  return normalizeSprint500CmsFamily(
    record(analysis.sprint500CmsFamilyTemplate)?.family ??
      record(record(analysis.sprint500Placement)?.familyTemplate)?.family ??
      record(record(analysis.sprint500Placement)?.placementMap)?.platformFamily ??
      record(record(analysis.admission)?.registration)?.family
  );
}

function normalizeSprint500CmsFamily(input: unknown): Sprint500CmsFamilyFilter | null {
  const value = stringValue(input)?.toLowerCase();
  if (value === "xenforo" || value === "phpbb" || value === "wordpress") return value;
  return null;
}

export function sprint500CmsFamilyFilter(input: unknown): Sprint500CmsFamilyFilter | null {
  const value = stringValue(input)?.toLowerCase();
  if (!value) return null;
  if (value === "xenforo" || value === "phpbb" || value === "wordpress") return value;
  throw new BadRequestException("cmsFamily must be xenforo, phpbb, or wordpress");
}
