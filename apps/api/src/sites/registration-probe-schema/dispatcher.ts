import { exactOssnRegistrationFamilyContract } from "../ossn-family-contract";
import { exactMybbExtendedRegistrationContract } from "../mybb-family-contract";
import { hasTypedWordpressRegistrationContract, isWordpressLoginRegistrationRoute } from "../wordpress-buddypress-family-contract";
import { isTypedDiscourseRegistrationContract } from "../discourse-family-contract";
import { isTypedNodebbRegistrationContract } from "../nodebb-family-contract";
import { isGenericCaptchaDeferredRegistrationContract, isGenericExactTokenCaptchaRegistrationContract } from "../generic-registration-contract-backfill";
import { buildCaptchaRegistrationFreshLoginResumeSchema, buildCaptchaRegistrationEmailResumeSchema } from "./captcha-resume";
import { buildPunbbForumAPunbbActivationProbeSchema } from "./punbb-forum";
import { buildCodeForumARegistrationProbeSchema } from "./code-forum";
import { buildDiscourseStandardRegistrationProbeSchema, hasRecordedDiscourseRegistrationAttempt } from "./discourse";
import { buildDiscuzRegistrationProbeSchema, buildDiscuzFreshLoginResumeSchema, exactDiscuzRegistrationContract } from "./discuz";
import { buildDleRegistrationProbeSchema, buildDleCheckpointFreshLoginResumeSchema, isDleRegistrationCheckpointFailure, buildDleFreshLoginResumeSchema } from "./dle";
import { buildSngineNetworkASngineRegistrationProbeSchema } from "./sngine-network";
import { isTypedElggRegistrationContract, buildElggStandardRegistrationProbeSchema, hasRecordedElggRegistrationAttempt } from "./elgg";
import { buildNewsPortalAEmailConfirmationResumeSchema, buildNewsPortalARegistrationProbeSchema } from "./news-portal";
import { nonRetryableStagesFrom } from "./forum-shared";
import { buildGenericFreshLoginResumeSchema } from "./generic-login";
import { buildGenericExactTokenCaptchaRegistrationProbeSchema } from "./generic-token";
import { exactHcaptchaRegistrationContract, hasExactHcaptchaRegistrationContract, hcaptchaSolveStep, hcaptchaExecutionMetadata } from "./hcaptcha";
import { buildCatalogPortalAActivationMappingProbeSchema } from "./catalog-portal";
import { buildSortableBoardSortableCaptchaRegistrationProbeSchema, buildSortableBoardActivationResumeSchema, buildSortableBoardActivationResendSchema } from "./sortable-board";
import { buildDevnetPortalADevNetRegistrationProbeSchema } from "./devnet-portal";
import { buildGalleryPortalAExactRegistrationProbeSchema } from "./gallery-portal";
import { buildMathForumAFreshLoginResumeSchema } from "./math-forum";
import { buildMybbStandardRegistrationProbeSchema } from "./mybb";
import { buildSocialPortalASocialEngineRegistrationProbeSchema } from "./social-portal";
import { buildNodebbStandardRegistrationProbeSchema, hasRecordedNodebbRegistrationAttempt } from "./nodebb";
import { buildOjs2RegistrationProbeSchema } from "./ojs2";
import { buildOssnStandardRegistrationProbeSchema } from "./ossn";
import { buildPhpBb2EmailFailureRecoverySchema, buildPhpBb2RegistrationProbeSchema, buildPhpBb3StandardRegistrationProbeSchema, buildPhpBb3ImageCaptchaRegistrationProbeSchema, isPhpBb3RegistrationRoute, isPhpBb2RegistrationMap } from "./phpbb";
import { record, array, stringValue, exactSelector, exactPasswordConfirmationSelector, isProbableLoginForm, exactFormTarget, exactSubmitControlSelector, type Step } from "./primitives";
import { CAPTCHA_OR_BOT_CHALLENGE_SELECTOR, UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR } from "./selectors";
import { buildSmfStandardRegistrationProbeSchema, isSmfRegistrationRoute } from "./smf";
import { buildWordpressRegistrationProbeSchema } from "./wordpress";
import { buildWoWonderExtendedRegistrationProbeSchema, isExactWoWonderStandardRegistrationContract } from "./wowonder";
import { buildNotesPortalARegistrationProbeSchema } from "./notes-portal";
import { buildXenForoStandardRegistrationProbeSchema, isLikelyXenForoRegistrationMap, isXenForoRegistrationRoute } from "./xenforo";

/**
 * Some historical candidate scenarios were overwritten by the old combined
 * register-and-place runner.  The intake registrationMap remains the source
 * of truth, so a probe can be rebuilt from it only when it contains exact
 * credentials plus an exact form id or an observed stable submit-control id.
 */
export function buildRegistrationProbeSchemaFromAnalysis(input: unknown): Record<string, unknown> | null {
  const analysis = record(input);
  const registrationMap = record(analysis?.registrationMap);
  const genericExactRegistration = record(registrationMap?.genericExactRegistration);
  // Only the v2 exact, fresh, single-widget record can enter this dedicated
  // lane. Legacy v1 records deliberately remain data-only and cannot fall
  // through into the broad generic submitter below.
  if (isGenericExactTokenCaptchaRegistrationContract(genericExactRegistration)) {
    return buildGenericExactTokenCaptchaRegistrationProbeSchema(analysis, registrationMap, genericExactRegistration);
  }
  if (isGenericCaptchaDeferredRegistrationContract(genericExactRegistration)) return null;
  const fields = record(registrationMap?.fields);
  const email = exactSelector(fields?.email);
  const password = exactSelector(fields?.password);
  const registrationUrl = stringValue(registrationMap?.registrationUrl);
  if (!registrationUrl) return null;
  const previousRegistrationProbe = record(analysis?.registrationProbe);
  // An exact hCaptcha contract may enter an account-creating adapter only
  // while the centralized policy exposes a compatible provider. The sole
  // exception is OSSN's post-submit, email-confirmation-only resume, which
  // creates no provider job and does not submit another registration.
  if (hasExactHcaptchaRegistrationContract(registrationMap) && !hcaptchaExecutionMetadata()) {
    return buildOssnStandardRegistrationProbeSchema(
      analysis,
      registrationMap,
      registrationUrl,
      previousRegistrationProbe
    );
  }
  // A controlled re-registration is the final generic recovery step. Never
  // loop it: another failure requires a new site-specific adapter.
  if (
    previousRegistrationProbe?.status === "failed" &&
    previousRegistrationProbe.registrationAdapter === "generic_registration_recovery_v1"
  ) return null;
  const newsPortalAResumeSchema = buildNewsPortalAEmailConfirmationResumeSchema(
    registrationMap,
    registrationUrl,
    email,
    record(analysis?.registrationProbe)
  );
  if (newsPortalAResumeSchema) return newsPortalAResumeSchema;
  const newsPortalASchema = buildNewsPortalARegistrationProbeSchema(registrationMap, registrationUrl, email);
  if (newsPortalASchema) return newsPortalASchema;
  const devnetportalaSchema = buildDevnetPortalADevNetRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    previousRegistrationProbe
  );
  if (devnetportalaSchema) return devnetportalaSchema;
  if (previousRegistrationProbe?.registrationAdapter === "devnetportala_devnet_registration_v1") return null;
  const codeforumaSchema = buildCodeForumARegistrationProbeSchema(registrationMap, registrationUrl, fields, email, password);
  if (codeforumaSchema) return codeforumaSchema;
  const galleryportalaSchema = buildGalleryPortalAExactRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    previousRegistrationProbe
  );
  if (galleryportalaSchema) return galleryportalaSchema;
  if ([
    "galleryportala_exact_registration_v1",
    "galleryportala_exact_registration_selector_fix_v2",
    "galleryportala_email_confirmation_resume_v3",
    "galleryportala_exact_login_after_activation_v4"
  ].includes(String(previousRegistrationProbe?.registrationAdapter ?? ""))) return null;
  const catalogportalaSchema = buildCatalogPortalAActivationMappingProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    previousRegistrationProbe
  );
  if (catalogportalaSchema) return catalogportalaSchema;
  if ([
    "catalogportala_email_activation_mapping_v1",
    "catalogportala_account_setup_v2",
    "catalogportala_exact_login_resume_v3"
  ].includes(String(previousRegistrationProbe?.registrationAdapter ?? ""))) return null;
  const punbbforumaSchema = buildPunbbForumAPunbbActivationProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    exactSelector(fields?.username),
    previousRegistrationProbe
  );
  if (punbbforumaSchema) return punbbforumaSchema;
  if (String(previousRegistrationProbe?.registrationAdapter ?? "") === "punbbforuma_punbb_activation_mapping_v1") return null;
  const drAySchema = buildSngineNetworkASngineRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    previousRegistrationProbe
  );
  if (drAySchema) return drAySchema;
  if (["snginenetworka_sngine_registration_v1", "snginenetworka_sngine_neutral_name_fix_v2"].includes(String(previousRegistrationProbe?.registrationAdapter ?? ""))) return null;
  const notesPortalSchema = buildNotesPortalARegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    previousRegistrationProbe
  );
  if (notesPortalSchema) return notesPortalSchema;
  if (["notesportala_exact_registration_v1", "notesportala_cloudflare_turnstile_v2"].includes(String(previousRegistrationProbe?.registrationAdapter ?? ""))) return null;
  const socialPortalASchema = buildSocialPortalASocialEngineRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    previousRegistrationProbe
  );
  if (socialPortalASchema) return socialPortalASchema;
  if (["socialportala_socialengine_dynamic_email_v1", "socialportala_socialengine_optional_name_v2"].includes(String(previousRegistrationProbe?.registrationAdapter ?? ""))) return null;
  const forumLoginResumeSchema = buildMathForumAFreshLoginResumeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    previousRegistrationProbe
  );
  if (forumLoginResumeSchema) return forumLoginResumeSchema;
  if (["mathforuma_exact_login_resume_v1", "mathforuma_email_activation_resume_v2"].includes(String(previousRegistrationProbe?.registrationAdapter ?? ""))) return null;
  const ojs2Schema = buildOjs2RegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    previousRegistrationProbe
  );
  if (ojs2Schema) return ojs2Schema;
  if (["ojs2_hnpu_registration_v1", "ojs2_hnpu_login_resume_v2"].includes(String(previousRegistrationProbe?.registrationAdapter ?? ""))) return null;
  const discuzResumeSchema = buildDiscuzFreshLoginResumeSchema(
    registrationMap,
    registrationUrl,
    fields,
    email,
    password,
    previousRegistrationProbe
  );
  if (discuzResumeSchema) return discuzResumeSchema;
  if (previousRegistrationProbe?.registrationAdapter === "discuz_fresh_login_resume_v1") return null;
  const discuzSchema = buildDiscuzRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    fields,
    email,
    password,
    previousRegistrationProbe
  );
  if (discuzSchema) return discuzSchema;
  // Never create a second forum account after the exact Discuz adapter, or
  // after a generic login-only recovery already tried assigned credentials.
  if (
    ["discuz_image_captcha_v1", "generic_fresh_login_resume_v1"].includes(String(previousRegistrationProbe?.registrationAdapter ?? "")) &&
    exactDiscuzRegistrationContract(registrationMap, registrationUrl, fields, email, password)
  ) return null;
  const dleCheckpointResumeSchema = buildDleCheckpointFreshLoginResumeSchema(
    registrationMap,
    registrationUrl,
    fields,
    email,
    password,
    previousRegistrationProbe
  );
  if (dleCheckpointResumeSchema) return dleCheckpointResumeSchema;
  const dleResumeSchema = buildDleFreshLoginResumeSchema(
    registrationMap,
    registrationUrl,
    fields,
    email,
    password,
    record(analysis?.registrationProbe)
  );
  if (dleResumeSchema) return dleResumeSchema;
  if (isDleRegistrationCheckpointFailure(previousRegistrationProbe)) return null;
  // A DLE login-only recovery is one-shot. If it fails, never fall back to
  // the image-CAPTCHA registration adapter and create another account.
  if (previousRegistrationProbe?.registrationAdapter === "dle_fresh_login_resume_v1") return null;
  const dleSchema = buildDleRegistrationProbeSchema(registrationMap, registrationUrl, fields, email, password);
  if (dleSchema) return dleSchema;
  const phpBb2RecoverySchema = buildPhpBb2EmailFailureRecoverySchema(
    registrationMap,
    registrationUrl,
    fields,
    email,
    password,
    record(analysis?.registrationProbe),
    record(analysis?.phpBb2Recovery)
  );
  if (phpBb2RecoverySchema) return phpBb2RecoverySchema;
  const exactPhpBb2Contract = isPhpBb2RegistrationMap(
    registrationMap,
    registrationUrl,
    fields,
    email,
    password
  );
  // Account creation is one-shot for this legacy family. The exact broken-
  // mailer recovery above is login-only; every other prior probe must stop
  // here instead of falling through to phpBB2 or the generic submitter.
  if (exactPhpBb2Contract && previousRegistrationProbe) return null;
  const phpBb2Schema = buildPhpBb2RegistrationProbeSchema(registrationMap, registrationUrl, fields, email, password);
  if (phpBb2Schema) return phpBb2Schema;
  const sortableBoardActivationResendSchema = buildSortableBoardActivationResendSchema(
    analysis,
    registrationMap,
    previousRegistrationProbe
  );
  if (sortableBoardActivationResendSchema) return sortableBoardActivationResendSchema;
  const sortableBoardActivationResumeSchema = buildSortableBoardActivationResumeSchema(
    analysis,
    registrationMap,
    previousRegistrationProbe
  );
  if (sortableBoardActivationResumeSchema) return sortableBoardActivationResumeSchema;
  const sortableBoardSortableSchema = buildSortableBoardSortableCaptchaRegistrationProbeSchema(
    analysis,
    registrationMap,
    previousRegistrationProbe
  );
  if (sortableBoardSortableSchema) return sortableBoardSortableSchema;
  const phpBb3Route = isPhpBb3RegistrationRoute(registrationUrl);
  if (phpBb3Route) {
    const phpBb3ImageCaptchaSchema = buildPhpBb3ImageCaptchaRegistrationProbeSchema(
      analysis,
      registrationMap,
      registrationUrl,
      fields,
      email,
      password,
      previousRegistrationProbe
    );
    if (phpBb3ImageCaptchaSchema) return phpBb3ImageCaptchaSchema;
    return buildPhpBb3StandardRegistrationProbeSchema(
      analysis,
      registrationMap,
      registrationUrl,
      fields,
      email,
      password,
      previousRegistrationProbe
    );
  }
  const smfRoute = isSmfRegistrationRoute(registrationUrl);
  if (smfRoute) {
    return buildSmfStandardRegistrationProbeSchema(
      analysis,
      registrationMap,
      registrationUrl,
      fields,
      email,
      password,
      previousRegistrationProbe
    );
  }
  const xenForoRoute = isXenForoRegistrationRoute(registrationUrl);
  if (xenForoRoute) {
    const xenForoSchema = buildXenForoStandardRegistrationProbeSchema(
      analysis,
      registrationMap,
      registrationUrl,
      fields,
      email,
      password,
      previousRegistrationProbe
    );
    if (xenForoSchema) return xenForoSchema;
    if (isLikelyXenForoRegistrationMap(analysis, registrationMap, registrationUrl)) return null;
  }
  const mybbSchema = buildMybbStandardRegistrationProbeSchema(registrationMap, previousRegistrationProbe);
  if (mybbSchema) return mybbSchema;
  // Every exact MyBB contract begins with a non-account-creating agreement.
  // Once its registration submit has been attempted, never fall through to a
  // generic submitter and create a second forum account.
  if (exactMybbExtendedRegistrationContract(registrationMap) && previousRegistrationProbe) return null;
  const elggHasPriorRegistrationAttempt = hasRecordedElggRegistrationAttempt(analysis, previousRegistrationProbe);
  const elggSchema = buildElggStandardRegistrationProbeSchema(registrationMap, elggHasPriorRegistrationAttempt);
  if (elggSchema) return elggSchema;
  // Elgg registration is deliberately one-shot. Its CSRF values belong to the
  // exact page load, so a prior attempt must never fall back to generic form
  // guessing (or submit a second account registration).
  // A malformed typed Elgg contract is unsafe as well: generic handling would
  // revert to generated `#elgg-field-*` ids and could submit an unverified
  // form. Keep every explicit Elgg row manual until it has the exact contract.
  if (isTypedElggRegistrationContract(registrationMap)) return null;
  const discourseHasPriorRegistrationAttempt = hasRecordedDiscourseRegistrationAttempt(analysis, previousRegistrationProbe);
  const discourseSchema = buildDiscourseStandardRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    discourseHasPriorRegistrationAttempt
  );
  if (discourseSchema) return discourseSchema;
  // A typed Discourse record must never fall through to a generic form
  // submitter. The SPA endpoint is one-shot and a partial contract requires
  // fresh browser observation, not selector guessing.
  if (isTypedDiscourseRegistrationContract(registrationMap)) return null;
  const nodebbHasPriorRegistrationAttempt = hasRecordedNodebbRegistrationAttempt(analysis, previousRegistrationProbe);
  const nodebbSchema = buildNodebbStandardRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    nodebbHasPriorRegistrationAttempt
  );
  if (nodebbSchema) return nodebbSchema;
  // A partial NodeBB contract must never become a generic registration. The
  // exact local form is one-shot and needs a fresh GET-only backfill instead.
  if (isTypedNodebbRegistrationContract(registrationMap)) return null;
  const exactOssnContract = exactOssnRegistrationFamilyContract(registrationMap, registrationUrl);
  const ossnSchema = buildOssnStandardRegistrationProbeSchema(
    analysis,
    registrationMap,
    registrationUrl,
    previousRegistrationProbe
  );
  if (ossnSchema) return ossnSchema;
  const wordpressSchema = buildWordpressRegistrationProbeSchema(analysis, registrationMap, previousRegistrationProbe);
  if (wordpressSchema) return wordpressSchema;
  // A generic wp-login form can create an account. Never fall back to broad
  // selectors if current read-only intake did not produce this exact contract.
  if (hasTypedWordpressRegistrationContract(registrationMap) || isWordpressLoginRegistrationRoute(registrationUrl)) return null;
  const captchaEmailResumeSchema = buildCaptchaRegistrationEmailResumeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    record(analysis?.registrationProbe)
  );
  if (captchaEmailResumeSchema) return captchaEmailResumeSchema;
  const captchaFreshLoginResumeSchema = buildCaptchaRegistrationFreshLoginResumeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    record(analysis?.registrationProbe)
  );
  if (captchaFreshLoginResumeSchema) return captchaFreshLoginResumeSchema;
  const genericFreshLoginResumeSchema = buildGenericFreshLoginResumeSchema(
    registrationMap,
    registrationUrl,
    email,
    password,
    record(analysis?.registrationProbe)
  );
  if (genericFreshLoginResumeSchema) return genericFreshLoginResumeSchema;
  // Once any OSSN account-creation attempt has run, only a login-only resume
  // may follow. Never fall through to a second registration submission.
  if (exactOssnContract && previousRegistrationProbe) return null;
  // A typed hCaptcha adapter creates an account at most once. Do not let a
  // previously-attempted widget fall through to the generic submitter.
  if (hasExactHcaptchaRegistrationContract(registrationMap) && previousRegistrationProbe) return null;
  if (
    previousRegistrationProbe?.status === "failed" &&
    previousRegistrationProbe.registrationAdapter === "generic_fresh_login_resume_v1" &&
    !(
      previousRegistrationProbe.errorType === "auth" &&
      String(previousRegistrationProbe.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") &&
      /playwright_steps:3:/i.test(String(previousRegistrationProbe.stage ?? "")) &&
      [
        "Authenticated mapping credentials were rejected",
        "Authenticated mapping login was not confirmed"
      ].includes(String(previousRegistrationProbe.reason ?? ""))
    )
  ) return null;
  if (
    previousRegistrationProbe?.status === "failed" &&
    (
      String(previousRegistrationProbe.registrationAdapter ?? "").startsWith("captcha_registration_") ||
      previousRegistrationProbe.registrationAdapter === "wowonder_extended_registration_v1" ||
      previousRegistrationProbe.registrationAdapter === "wowonder_standard_registration_v1"
    )
  ) return null;
  const woWonderExtendedSchema = buildWoWonderExtendedRegistrationProbeSchema(
    registrationMap,
    registrationUrl,
    email,
    password
  );
  if (woWonderExtendedSchema) return woWonderExtendedSchema;
  const submit = record(registrationMap?.submit);
  const exactWoWonderStandard = isExactWoWonderStandardRegistrationContract(
    registrationMap,
    registrationUrl,
    fields,
    email,
    password
  );
  if (isProbableLoginForm(submit?.evidence, submit?.selector)) return null;
  const submitFormTarget = exactFormTarget(submit?.evidence, registrationUrl);
  const submitFormSelector = submitFormTarget?.selector ?? null;
  const probeEntryUrl = submitFormTarget?.entryUrl ?? registrationUrl;
  const submitControlSelector = exactSubmitControlSelector(submit?.selector);
  const formScopeSelector = submitFormSelector ?? (submitControlSelector ? `form:has(${submitControlSelector})` : null);
  const submitSelector = submitControlSelector ?? (submitFormSelector ? `${submitFormSelector} button[type='submit'], ${submitFormSelector} input[type='submit']` : null);
  if (!email || !password || !formScopeSelector || !submitSelector) return null;
  const hcaptcha = exactHcaptchaRegistrationContract(
    analysis,
    registrationMap,
    probeEntryUrl,
    formScopeSelector
  );
  // A recorded hCaptcha widget whose evidence is stale, cross-form or not
  // proxyless must not silently fall through to a normal registration.
  if (hasExactHcaptchaRegistrationContract(registrationMap) && !hcaptcha) return null;
  const hcaptchaExecution = hcaptcha ? hcaptchaExecutionMetadata() : null;
  // A typed widget is still not executable unless the centralized provider
  // policy has a proven token route. Keep the candidate in manual review and
  // do not compile credential-fill, solve, or submit steps.
  if (hcaptcha && !hcaptchaExecution) return null;
  const genericRegistrationRecovery =
    previousRegistrationProbe?.status === "failed" &&
    previousRegistrationProbe.registrationAdapter === "generic_fresh_login_resume_v1" &&
    previousRegistrationProbe.errorType === "auth" &&
    String(previousRegistrationProbe.stage ?? "").endsWith(":verifyFreshAuthenticatedSession") &&
    /playwright_steps:3:/i.test(String(previousRegistrationProbe.stage ?? "")) &&
    [
      "Authenticated mapping credentials were rejected",
      "Authenticated mapping login was not confirmed"
    ].includes(String(previousRegistrationProbe.reason ?? ""));

  const steps: Step[] = [
    { action: "goto", url: probeEntryUrl },
    {
      action: "manualReviewIfSelector",
      selector: hcaptcha ? UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: hcaptcha
        ? "Unsupported CAPTCHA or bot challenge detected during exact hCaptcha registration"
        : "CAPTCHA detected during registration-only probe",
      timeoutMs: 1000,
      errorType: "captcha"
    },
    { action: "waitForSelector", selector: "body", timeoutMs: 10000 },
    // Some bot walls render after navigation and do not expose a standard
    // CAPTCHA iframe. Check their visible wording before any form fill.
    {
      action: "manualReviewIfSelector",
      selector: hcaptcha ? UNSUPPORTED_CAPTCHA_OR_BOT_CHALLENGE_SELECTOR : CAPTCHA_OR_BOT_CHALLENGE_SELECTOR,
      message: hcaptcha
        ? "Unsupported CAPTCHA or bot challenge detected during exact hCaptcha registration"
        : "CAPTCHA or bot challenge detected during registration-only probe",
      timeoutMs: 2000,
      errorType: "captcha"
    },
    { action: "fill", selector: `${formScopeSelector} ${email}`, value: "{{email}}" },
    { action: "fill", selector: `${formScopeSelector} ${password}`, value: "{{sitePassword}}" }
  ];
  const confirmation = exactPasswordConfirmationSelector(fields?.passwordConfirmation);
  if (confirmation) steps.push({ action: "fillIfVisible", selector: `${formScopeSelector} ${confirmation}`, value: "{{sitePassword}}", timeoutMs: 2000 });
  const username = exactSelector(fields?.username);
  if (username) steps.push({ action: "fillIfVisible", selector: `${formScopeSelector} ${username}`, value: "{{uniqueUsername}}", timeoutMs: 2000 });
  if (username === "input[name='first_name']") {
    steps.push({
      action: "fillIfVisible",
      selector: `${formScopeSelector} input[name='last_name']`,
      value: "{{uniqueProfileName}}",
      timeoutMs: 2000
    });
  }
  steps.push({ action: "fillRequiredTextFields", selector: formScopeSelector, value: "{{uniqueProfileName}}", maxFields: 5, timeoutMs: 2000 });
  // Intake historically missed <select> fields. Restrict this to the exact
  // registration form and choose only the first enabled non-empty option.
  steps.push({
    action: "selectOptionIfVisible",
    selector: `${formScopeSelector} select`,
    preferredValues: ["female", "male", "other", "f", "m", "1", "2"],
    timeoutMs: 2000
  });
  for (const checkbox of array(registrationMap?.requiredCheckboxes).map(record).map((item) => stringValue(item?.selector)).filter(Boolean).slice(0, 5)) {
    steps.push({ action: "check", selector: checkbox!, checked: true });
  }
  if (hcaptcha && hcaptchaExecution) steps.push(hcaptchaSolveStep(hcaptcha, hcaptchaExecution.primaryProvider));
  const pointOfNoReturnIndex = steps.length;
  steps.push(
    // Native HTMLFormElement.submit() skips the site JavaScript handler. A
    // real click preserves client validation and works for same-URL submits.
    { action: "click", selector: submitSelector },
    { action: "waitForTimeout", timeoutMs: 3000 },
    { action: "registrationCheckpoint", registrationUrl: probeEntryUrl, timeoutMs: 45000, allowLoginAfterRegistration: true },
    { action: "verifyFreshAuthenticatedSession", timeoutMs: 30000 },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-authenticated" }
  );
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: genericRegistrationRecovery
      ? "generic_registration_recovery_v1"
      : exactWoWonderStandard
      ? "wowonder_standard_registration_v1"
      : hcaptcha
      ? "generic_exact_hcaptcha_registration_v2"
      : "generic_exact_registration_v1",
    registrationMapVersion: registrationMap?.version,
    ...(hcaptcha
      ? {
          captchaExecution: hcaptchaExecution
        }
      : {}),
    steps,
    retryPolicy: {
      retryableErrorTypes: ["timeout", "network", "rate_limited"],
      ...(hcaptcha ? { nonRetryableStages: nonRetryableStagesFrom(steps, pointOfNoReturnIndex) } : {}),
      nonRetryableErrorTypes: ["captcha", "auth", "validation", "manual_review"]
    },
    success: { profileUrl: "{{profileUrl}}" }
  };
}
