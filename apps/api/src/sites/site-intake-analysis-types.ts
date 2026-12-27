import type { GenericObservedRegistrationContract } from "./generic-registration-contract-backfill";
import type { GenericRegistrationExplorerObservation } from "./generic-registration-discovery-explorer";

export interface SiteIntakeAnalysisResult {
  analysis: SiteIntakeAnalysis;
  draftSchema: SiteIntakeDraftSchema;
}

export interface SiteIntakeAnalysis {
  version: number;
  analyzer: string;
  confidence: "high" | "medium" | "low";
  source: "html_fetch" | "url_fallback";
  fetchedUrl?: string;
  httpStatus?: number;
  pageTitle?: string;
  /** Engine observed from the same fetched HTML; never inferred from a URL. */
  engine?: string;
  registrationMap: SiteRegistrationMap;
  stages: Array<{
    stage: "registration" | "email_confirmation" | "profile" | "description_field" | "link_field";
    status: string;
    selectors: string[];
    url?: string;
    evidence?: string[];
  }>;
  capabilities: {
    registrationFormDetected: boolean;
    emailConfirmationLikely: boolean;
    profileUrlDetected: boolean;
    descriptionFieldDetected: boolean;
    linkFieldDetected: boolean;
    captchaDetected: boolean;
    botChallengeDetected: boolean;
    indexingBlockedDetected: boolean;
    publicPostingUnavailableDetected: boolean;
    authWallDetected: boolean;
    unsupportedRequiredFieldDetected: boolean;
  };
  manualReviewRequired: boolean;
  reason: string;
  staticAnalysis?: Record<string, unknown>;
  browserAnalysis?: BrowserSiteIntakeObservation;
}

export interface SiteRegistrationMap {
  version: number;
  mode: "registration" | "direct_submission";
  entryUrl: string;
  registrationUrl: string;
  source: "html_fetch" | "url_fallback";
  confidence: "high" | "medium" | "low";
  discoveredEntryLinks: Array<{
    url: string;
    label?: string;
    evidence: string;
  }>;
  fields: {
    email?: SiteRegistrationMapField;
    password?: SiteRegistrationMapField;
    passwordConfirmation?: SiteRegistrationMapField;
    username?: SiteRegistrationMapField;
    description?: SiteRegistrationMapField;
    link?: SiteRegistrationMapField;
  };
  requiredCheckboxes?: Array<{
    selector: string;
    evidence: string[];
  }>;
  submit?: {
    selector: string;
    evidence: string[];
  };
  /**
   * Present only after the dedicated read-only browser observer saw one
   * hCaptcha widget and response field inside this exact registration form.
   */
  hcaptcha?: ExactHcaptchaRegistrationContract;
  genericExactRegistration?: GenericObservedRegistrationContract;
  extendedRegistration?: ExtendedRegistrationContract;
  postRegistration: {
    emailConfirmation: {
      status: "likely_required" | "possible" | "not_detected";
      instruction: string;
    };
    profile: {
      status: "profile_url_detected" | "needs_discovery_after_registration";
      url?: string;
      instruction: string;
    };
    placement: {
      strategy?: "detected_selectors" | "runtime_discovery";
      descriptionSelector: string;
      linkSelector: string;
      publishSelector: string;
      successCheck: string;
    };
  };
  blockers: Array<{
    type: "captcha" | "missing_registration_form" | "missing_email" | "missing_password" | "missing_description" | "missing_link";
    severity: "warning" | "manual_review";
    message: string;
  }>;
  instructions: Array<{
    step: number;
    action: string;
    target?: string;
    value?: string;
    note?: string;
  }>;
  verification: {
    requiredPassedTests: number;
    smokeRequired: true;
    promotionGate: string;
  };
}

export interface WoWonderExtendedRegistrationContract {
  kind: "wowonder_extended_v1";
  formSelector: "form#register";
  usernameSelector: "#username";
  emailSelector: "#email";
  firstNameSelector: "#first_name";
  lastNameSelector: "#last_name";
  passwordSelector: "#password";
  passwordConfirmationSelector: "#confirm_password";
  birthdaySelector: "#birthday";
  relationshipSelector: "#relationship";
  aboutSelector: "#about";
  schoolSelector: "#school";
  workingSelector: "#working";
  genderSelector: "#gender";
  avatarSelector: "#register_avatar";
  coverSelector: "#register_cover";
  termsSelector: "#accept_terms";
  locationButtonSelector: "#vev-register-location-btn";
  locationStatusSelector: "#vev-register-location-status";
  latitudeSelector: "#register_lat";
  longitudeSelector: "#register_lng";
  accuracySelector: "#register_accuracy";
  locationSourceSelector: "#register_location_source";
  submitSelector: "#sign_submit";
}

export interface OssnStandardRegistrationContract {
  kind: "ossn_standard_v1";
  registrationActionUrl: string;
  formSelector: "form#ossn-home-signup";
  firstNameSelector: "input[name='firstname']";
  lastNameSelector: "input[name='lastname']";
  emailSelector: "input[name='email']";
  emailConfirmationSelector: "input[name='email_re']";
  usernameSelector: "input[name='username']";
  passwordSelector: "input[name='password']";
  birthdateSelector: "input[name='birthdate']";
  genderSelector: "input[name='gender']";
  gdprTermsSelector?: "input[name='gdpr_agree']";
  submitSelector: "#ossn-submit-button";
}

export interface MybbStandardRegistrationContract {
  kind: "mybb_standard_image_captcha_v1";
  /** Observed URL, never synthesized from a bare member.php path. */
  registrationUrl: string;
  agreementActionUrl: string;
  agreementRequired: true;
  registrationFormSelector: "form[action='member.php']:has(input[name='action'][value='do_register'])";
  agreementFormSelector: "form[action='member.php']:has(input[name='action'][value='register'])";
  agreementSubmitSelector: "input[name='agree'][type='submit']";
  usernameSelector: "input[name='username']";
  emailSelector: "input[name='email']";
  emailConfirmationSelector: "input[name='email2']";
  passwordSelector: "input[name='password']";
  passwordConfirmationSelector: "input[name='password2']";
  captchaImageSelector: "img[src*='captcha.php?action=regimage']";
  captchaResponseSelector: "input[name='imagestring']";
  submitSelector: "input[name='regsubmit'][type='submit']";
}

/**
 * A Discourse SPA contract comes only from a browser observer. Static HTML
 * intake cannot prove its rendered signup controls or its anonymous profile
 * surface, so it deliberately never manufactures this value.
 */
export interface DiscourseStandardRegistrationContract {
  kind: "discourse_standard_signup_v1";
  signupApiUrl: string;
  profilePreferencesUrl: string;
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
  formSelector: "form#new-account";
  emailSelector: "input#new-account-email";
  usernameSelector: "input#new-account-username";
  passwordSelector: "input#new-account-password";
  submitSelector: "button#create-account";
}

/**
 * A stock NodeBB local-account form observed in an anonymous browser GET.
 * The contract is intentionally restricted to the root `/register` route
 * used by the audited Aceinna installation. Custom fields, invite-only
 * forms, CAPTCHA variants and sub-path installations require a separate
 * observation/adapter instead of selector guessing.
 */
export interface NodebbStandardRegistrationContract {
  kind: "nodebb_standard_registration_v1";
  engineMarkerSet: "modern_ajaxify" | "legacy_runtime";
  registrationUrl: string;
  registrationActionUrl: string;
  formSelector: "form[component='register/local']";
  emailSelector: "#email";
  usernameSelector: "#username";
  passwordSelector: "#password";
  passwordConfirmationSelector: "#password-confirm";
  submitSelector: "#register";
  observationEvidence: {
    observationId: string;
    observationHash: string;
    analyzerVersion: "historical-added-registration-contract-audit-v1" | "discovery-run-registration-contract-audit-v1";
  };
}

export type ObservedNodebbStandardRegistrationContract = Omit<NodebbStandardRegistrationContract, "observationEvidence">;

export interface WordpressStandardRegistrationContract {
  kind: "wordpress_standard_password_reset_v1";
  registrationUrl: string;
  loginUrl: string;
  passwordResetUrlContains: string;
  formSelector: "form#registerform[name='registerform']";
  usernameSelector: "input#user_login[name='user_login']";
  emailSelector: "input#user_email[name='user_email']";
  submitSelector: "input#wp-submit[name='wp-submit'][type='submit']";
  resetFormSelector: "form#resetpassform";
  resetPasswordSelector: "input#pass1[name='pass1']";
  resetPasswordConfirmationSelector: "input#pass2[name='pass2']";
  resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']";
  publicSurfaceContract: "cohort:author_profile";
}

export interface BuddyPressStandardRegistrationContract {
  kind: "wordpress_buddypress_standard_v1";
  registrationUrl: string;
  loginUrl: string;
  formSelector: "form#signup_form[name='signup_form']";
  usernameSelector: "input#signup_username[name='signup_username']";
  emailSelector: "input#signup_email[name='signup_email']";
  passwordSelector: "input#signup_password[name='signup_password']";
  passwordConfirmationSelector: "input#signup_password_confirm[name='signup_password_confirm']";
  submitSelector: "input#signup_submit[name='signup_submit'][type='submit']";
  publicSurfaceContract: "surface_seed:community_member";
}

/**
 * A stock Elgg registration form observed anonymously in a fresh browser
 * document. The CSRF controls are selectors only: their values are never
 * copied into intake data and must be supplied by a later, fresh page load.
 */
export interface ElggStandardRegistrationContract {
  kind: "elgg_standard_registration_v1";
  registrationUrl: string;
  registrationActionUrl: string;
  publicProfileExampleUrl: string;
  formSelector: "form.elgg-form-register";
  csrfTokenSelector: "input[name='__elgg_token']";
  csrfTimestampSelector: "input[name='__elgg_ts']";
  nameSelector: "input[name='name']";
  emailSelector: "input[name='email']";
  usernameSelector: "input[name='username']";
  passwordSelector: "input[name='password']";
  passwordConfirmationSelector: "input[name='password2']";
  submitSelector: "input[type='submit']";
}

export type ExtendedRegistrationContract =
  | WoWonderExtendedRegistrationContract
  | OssnStandardRegistrationContract
  | MybbStandardRegistrationContract
  | DiscourseStandardRegistrationContract
  | NodebbStandardRegistrationContract
  | WordpressStandardRegistrationContract
  | BuddyPressStandardRegistrationContract
  | ElggStandardRegistrationContract;

/**
 * A browser-observed hCaptcha contract for one exact account-registration
 * form. It is intentionally narrower than a generic CAPTCHA signal: the
 * later registration adapter also requires fresh preflight evidence.
 */
export interface ExactHcaptchaRegistrationContract {
  contractVersion: "exact_registration_v1";
  kind: "hcaptcha";
  formSelector: string;
  siteKey: string;
  siteKeySelector: string;
  responseSelector: string;
  observedUrl: string;
  observedAt: string;
  /** hCaptcha tokens must be solved and consumed in a proxyless browser context. */
  browserProxyMode: "proxyless_required";
}

export interface SiteRegistrationMapField {
  selector: string;
  kind: "email" | "password" | "password_confirmation" | "username" | "description" | "link";
  required: boolean;
  source: "detected" | "fallback";
}

export interface SiteIntakeDraftSchema {
  kind: "playwright_steps";
  mvp4Draft: true;
  analysisVersion: number;
  analysisSource: "html_fetch" | "url_fallback";
  registrationMapVersion: number;
  registrationMap: SiteRegistrationMap;
  retryPolicy: {
    retryableErrorTypes: string[];
    nonRetryableErrorTypes: string[];
  };
  steps: Array<Record<string, unknown>>;
  success: {
    placedUrl: string;
  };
}

export interface CandidatePageSnapshot {
  source: "html_fetch" | "url_fallback";
  url: string;
  entryUrl: string;
  status?: number;
  html?: string;
  error?: string;
  browserVerifiedTermsSubmitToggle?: boolean;
  browserObservation?: BrowserSiteIntakeObservation;
  discoveredEntryLinks?: SiteRegistrationMap["discoveredEntryLinks"];
}

export interface BrowserSiteIntakeObservation {
  status: "completed" | "failed";
  checkedAt: string;
  finalUrl: string;
  title?: string;
  httpStatus?: number;
  registrationExplorer?: GenericRegistrationExplorerObservation;
  error?: {
    category: string;
    message: string;
  };
  artifacts?: {
    screenshotPath?: string;
    tracePath?: string;
  };
}

export interface FollowUpRequest {
  url: string;
  init?: RequestInit;
  waitBeforeMs?: number;
}

export interface DiscoveredForm {
  source?: "form" | "page_level" | "url_fallback" | "browser_explorer";
  mode?: "registration" | "direct_submission";
  pageUrl?: string;
  actionUrl?: string;
  evidence: string[];
  emailSelector?: string;
  passwordSelector?: string;
  passwordConfirmationSelector?: string;
  usernameSelector?: string;
  descriptionSelector?: string;
  linkSelector?: string;
  unsupportedRequiredControlSelectors?: string[];
  requiredCheckboxSelectors?: string[];
  optionalRadioSelector?: string;
  submitSelector?: string;
  genericExactRegistration?: GenericObservedRegistrationContract;
  extendedRegistration?: ExtendedRegistrationContract;
}

export interface Discovery {
  title?: string;
  form?: DiscoveredForm;
  profileUrl?: string;
  descriptionSelector?: string;
  linkSelector?: string;
  emailConfirmationLikely: boolean;
  captchaDetected: boolean;
  botChallengeDetected: boolean;
  indexingBlockedDetected: boolean;
  publicPostingUnavailableDetected: boolean;
  authWallDetected: boolean;
  unsupportedRequiredFieldDetected: boolean;
}

export interface SiteIntakeAnalysisOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  maxEntryLinksToFetch?: number;
  /** Keep diagnostics strictly GET/HEAD-only when external state must not change. */
  followAgreementForms?: boolean;
  /** Trust only evidence headers produced by the guarded in-process browser fetch. */
  trustedBrowserEvidence?: boolean;
}

export type ControlKind = "email" | "password" | "passwordConfirmation" | "username" | "description" | "link";
