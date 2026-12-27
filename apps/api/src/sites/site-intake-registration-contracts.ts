import type { GenericExactTokenCaptchaRegistrationContract } from "./generic-registration-contract-backfill";
import type {
  BuddyPressStandardRegistrationContract,
  ControlKind,
  MybbStandardRegistrationContract,
  OssnStandardRegistrationContract,
  WordpressStandardRegistrationContract,
  WoWonderExtendedRegistrationContract
} from "./site-intake-analysis-types";
import {
  escapeRegExp,
  extractControls,
  findRequiredCheckboxSelectors,
  isHiddenControl,
  parseAttributes,
  resolveUrl,
  scoreControl
} from "./site-intake-html";

export function detectCommentsAExactTokenCaptchaRegistration(
  baseUrl: string,
  formHtml: string,
  formAttrs: Record<string, string>
): GenericExactTokenCaptchaRegistrationContract | undefined {
  const registrationUrl = canonicalCommentsASignupUrl(baseUrl);
  if (!registrationUrl || formAttrs.id !== "login-form") return undefined;
  const formSelector = "form#login-form";
  const actionUrl = resolveUrl(baseUrl, formAttrs.action) ?? registrationUrl;
  if (!sameOriginUrl(actionUrl, registrationUrl)) return undefined;
  const controls = extractControls(formHtml);
  const exactInput = (name: string, type?: string) => controls.filter((control) => {
    const controlType = (control.attrs.type ?? "text").toLowerCase();
    return control.tag === "input" &&
      control.attrs.name === name &&
      (type === undefined || controlType === type);
  }).length === 1;
  if (
    !exactInput("display_name") ||
    !exactInput("email") ||
    !exactInput("password", "password") ||
    !exactInput("age-declaration", "checkbox") ||
    !exactInput("tos", "checkbox") ||
    !exactInput("privacy-policy", "checkbox") ||
    !hasExactlyOneButton(formHtml, "signup-button")
  ) return undefined;

  const siteKey = exactSingleRecaptchaSiteKey(formHtml);
  if (!siteKey || !hasExactRecaptchaResponse(formHtml)) return undefined;
  const observedAt = new Date().toISOString();
  const requiredCheckboxSelectors = [
    "input[name='age-declaration']",
    "input[name='tos']",
    "input[name='privacy-policy']"
  ];
  return {
    version: 1,
    kind: "generic_exact_registration_token_captcha_v2",
    captcha: "required",
    registrationUrl,
    observedUrl: registrationUrl,
    observedAt,
    formSelector,
    formAction: canonicalUrl(actionUrl) ?? registrationUrl,
    emailSelector: "input[name='email']",
    passwordSelector: "input[name='password']",
    passwordConfirmationSelector: null,
    usernameSelector: "input[name='display_name']",
    requiredCheckboxSelectors,
    submitSelector: "#signup-button",
    publicSurfaceExampleUrl: "https://comments-fixture-a.example/by/veriflow/about/",
    tokenCaptcha: {
      version: 1,
      kind: "recaptcha_v2",
      siteKey,
      siteKeySelector: `${formSelector} .g-recaptcha[data-sitekey]`,
      responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`,
      observedAt,
      formHash: stableFormHash(formHtml)
    }
  };
}

export function detectGenericExactTokenCaptchaRegistration(
  baseUrl: string,
  formHtml: string,
  formAttrs: Record<string, string>
): GenericExactTokenCaptchaRegistrationContract | undefined {
  const registrationUrl = canonicalUrl(baseUrl);
  if (!registrationUrl) return undefined;
  const formSelector = exactGenericFormSelectorFromAttrs(formAttrs);
  if (!formSelector) return undefined;
  const actionUrl = resolveUrl(baseUrl, formAttrs.action) ?? registrationUrl;
  if (!sameOriginUrl(actionUrl, registrationUrl)) return undefined;

  const controls = extractControls(formHtml);
  const emailSelector = exactGenericControlSelector(controls, "email");
  const passwordSelector = exactGenericControlSelector(controls, "password");
  const passwordConfirmationSelector = exactGenericControlSelector(controls, "passwordConfirmation") ?? null;
  const usernameSelector = exactGenericControlSelector(controls, "username") ?? null;
  const submitSelector = exactGenericSubmitSelector(formHtml);
  const tokenCaptcha = exactGenericTokenCaptcha(formSelector, formHtml);
  if (!emailSelector || !passwordSelector || !submitSelector || !tokenCaptcha) return undefined;

  const requiredCheckboxSelectors = findRequiredCheckboxSelectors(formHtml)
    .filter((selector) => /^input\[name='[A-Za-z][A-Za-z0-9_-]{0,80}'\]$/.test(selector))
    .slice(0, 10);
  const observedAt = new Date().toISOString();
  return {
    version: 1,
    kind: "generic_exact_registration_token_captcha_v2",
    captcha: "required",
    registrationUrl,
    observedUrl: registrationUrl,
    observedAt,
    formSelector,
    formAction: canonicalUrl(actionUrl) ?? registrationUrl,
    emailSelector,
    passwordSelector,
    passwordConfirmationSelector,
    usernameSelector,
    ...(requiredCheckboxSelectors.length ? { requiredCheckboxSelectors } : {}),
    submitSelector,
    publicSurfaceExampleUrl: sameOriginPublicSurfaceFallback(registrationUrl),
    tokenCaptcha: {
      ...tokenCaptcha,
      observedAt
    }
  };
}

function exactGenericFormSelectorFromAttrs(attrs: Record<string, string>) {
  const id = stableSelectorIdentifier(attrs.id);
  if (id) return `form#${id}`;
  return undefined;
}

function exactGenericControlSelector(
  controls: Array<{ tag: string; attrs: Record<string, string>; context?: string }>,
  kind: ControlKind
) {
  const matches = controls
    .filter((control) => control.tag === "input" && scoreControl(control, kind) > 0)
    .map((control) => exactGenericInputSelectorForControl(control, controls))
    .filter((selector): selector is string => Boolean(selector));
  return matches.length === 1 ? matches[0] : undefined;
}

function exactGenericInputSelectorForControl(
  control: { tag: string; attrs: Record<string, string> },
  controls: Array<{ tag: string; attrs: Record<string, string> }>
) {
  const id = stableSelectorIdentifier(control.attrs.id);
  if (id) return `input#${id}`;
  const name = stableSelectorIdentifier(control.attrs.name);
  if (!name) return undefined;
  const sameName = controls.filter((entry) => entry.tag === "input" && entry.attrs.name === name);
  return sameName.length === 1 ? `input[name='${name}']` : undefined;
}

function exactGenericSubmitSelector(formHtml: string) {
  const controls = formHtml.match(/<(button|input)\b[^>]*>/gi) ?? [];
  const submitSelectors = controls
    .map((controlHtml) => {
      const tag = controlHtml.match(/^<(\w+)/)?.[1]?.toLowerCase() ?? "button";
      const attrs = parseAttributes(controlHtml);
      const type = (attrs.type ?? (tag === "button" ? "submit" : "text")).toLowerCase();
      if (!(tag === "button" || tag === "input") || type !== "submit") return null;
      const id = stableSelectorIdentifier(attrs.id);
      if (id) return `#${id}`;
      return tag === "button" ? "button[type='submit']" : "input[type='submit']";
    })
    .filter((selector): selector is string => Boolean(selector));
  const unique = [...new Set(submitSelectors)];
  return submitSelectors.length === 1 && unique.length === 1 ? unique[0] : undefined;
}

function exactGenericTokenCaptcha(formSelector: string, formHtml: string) {
  if (genericTokenCaptchaEvidenceCount(formHtml) !== 1) return undefined;
  const recaptcha = exactGenericSiteKeyWidget(formHtml, "g-recaptcha", "data-sitekey", "textarea", "g-recaptcha-response");
  if (recaptcha) {
    return {
      version: 1 as const,
      kind: /\/recaptcha\/enterprise\.js/i.test(formHtml) ? "recaptcha_v2_enterprise" as const : "recaptcha_v2" as const,
      siteKey: recaptcha.siteKey,
      siteKeySelector: `${formSelector} .g-recaptcha[data-sitekey]`,
      responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`,
      formHash: stableFormHash(formHtml),
      ...(/\/recaptcha\/enterprise\.js/i.test(formHtml) ? { enterprise: true as const } : {})
    };
  }
  const hcaptcha = exactGenericSiteKeyWidget(formHtml, "h-captcha", "data-sitekey", "textarea", "h-captcha-response");
  if (hcaptcha) {
    return {
      version: 1 as const,
      kind: "hcaptcha" as const,
      siteKey: hcaptcha.siteKey,
      siteKeySelector: `${formSelector} .h-captcha[data-sitekey]`,
      responseSelector: `${formSelector} textarea[name='h-captcha-response']`,
      formHash: stableFormHash(formHtml)
    };
  }
  const turnstile = exactGenericSiteKeyWidget(formHtml, "cf-turnstile", "data-sitekey", "input", "cf-turnstile-response");
  if (turnstile) {
    return {
      version: 1 as const,
      kind: "turnstile" as const,
      siteKey: turnstile.siteKey,
      siteKeySelector: `${formSelector} .cf-turnstile[data-sitekey]`,
      responseSelector: `${formSelector} input[name='cf-turnstile-response']`,
      formHash: stableFormHash(formHtml)
    };
  }
  const iframe = exactGenericIframeTokenCaptcha(formSelector, formHtml);
  if (iframe) return iframe;
  return undefined;
}

function genericTokenCaptchaEvidenceCount(formHtml: string) {
  let count = 0;
  for (const tag of formHtml.match(/<(?:div|span)\b[^>]*>/gi) ?? []) {
    const attrs = parseAttributes(tag);
    const classes = attrs.class?.split(/\s+/) ?? [];
    if (attrs["data-sitekey"] && (classes.includes("g-recaptcha") || classes.includes("h-captcha") || classes.includes("cf-turnstile"))) count += 1;
  }
  for (const tag of formHtml.match(/<iframe\b[^>]*>/gi) ?? []) {
    const src = parseAttributes(tag).src ?? "";
    if ((/recaptcha/i.test(src) && /anchor/i.test(src) && /[?&]k=/.test(src)) ||
      (/hcaptcha\.com/i.test(src) && /[?&]sitekey=/.test(src)) ||
      (/turnstile/i.test(src) && /[?&]sitekey=/.test(src))) count += 1;
  }
  return count;
}

function exactGenericSiteKeyWidget(
  formHtml: string,
  className: string,
  attribute: string,
  responseTag: "input" | "textarea",
  responseName: string
) {
  const widgets = (formHtml.match(/<(?:div|span)\b[^>]*>/gi) ?? []).filter((tag) => {
    const attrs = parseAttributes(tag);
    return attrs.class?.split(/\s+/).includes(className) && Boolean(attrs[attribute]?.trim());
  });
  const responses = formHtml.match(new RegExp(`<${responseTag}\\b[^>]*\\bname=(?:"${escapeRegExp(responseName)}"|'${escapeRegExp(responseName)}'|${escapeRegExp(responseName)})[^>]*>`, "gi")) ?? [];
  if (widgets.length !== 1 || responses.length !== 1) return null;
  const siteKey = parseAttributes(widgets[0]!)[attribute]?.trim();
  return siteKey && /^[A-Za-z0-9_-]{6,256}$/.test(siteKey) ? { siteKey } : null;
}

function exactGenericIframeTokenCaptcha(formSelector: string, formHtml: string) {
  const iframes = formHtml.match(/<iframe\b[^>]*>/gi) ?? [];
  const recaptcha = iframes
    .map((tag) => ({ tag, attrs: parseAttributes(tag) }))
    .filter(({ attrs }) => /recaptcha/i.test(attrs.src ?? "") && /anchor/i.test(attrs.src ?? ""));
  if (recaptcha.length === 1 && hasExactRecaptchaResponse(formHtml)) {
    const siteKey = queryParamFromHtmlUrl(recaptcha[0]!.attrs.src, "k");
    if (siteKey && /^[A-Za-z0-9_-]{6,256}$/.test(siteKey)) {
      const enterprise = /\/recaptcha\/enterprise\.js/i.test(formHtml);
      return {
        version: 1 as const,
        kind: enterprise ? "recaptcha_v2_enterprise" as const : "recaptcha_v2" as const,
        siteKey,
        siteKeySelector: `${formSelector} iframe[src*='recaptcha'][src*='anchor'][src*='k=']`,
        responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`,
        formHash: stableFormHash(formHtml),
        ...(enterprise ? { enterprise: true as const } : {})
      };
    }
  }
  return undefined;
}

function queryParamFromHtmlUrl(rawUrl: string | undefined, key: string) {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl, "https://captcha.local/").searchParams.get(key)?.trim() ?? null;
  } catch {
    return null;
  }
}

function stableSelectorIdentifier(input: string | undefined) {
  return input && /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
}

function sameOriginPublicSurfaceFallback(registrationUrl: string) {
  const url = new URL(registrationUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function canonicalCommentsASignupUrl(input: string): string | null {
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "comments-fixture-a.example") return null;
    if (!/^\/profile\/signup\/?$/i.test(url.pathname) || url.username || url.password || url.hash) return null;
    url.pathname = "/profile/signup/";
    url.search = "";
    return url.toString();
  } catch {
    return null;
  }
}

function canonicalUrl(input: string): string | null {
  try {
    const url = new URL(input);
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function sameOriginUrl(input: string, expected: string) {
  try {
    const url = new URL(input);
    const base = new URL(expected);
    return url.origin === base.origin && !url.hash;
  } catch {
    return false;
  }
}

function hasExactlyOneButton(html: string, id: string) {
  const controls = html.match(/<(button|input)\b[^>]*>/gi) ?? [];
  return controls.filter((controlHtml) => {
    const attrs = parseAttributes(controlHtml);
    const tag = controlHtml.match(/^<(\w+)/)?.[1]?.toLowerCase() ?? "";
    const type = (attrs.type ?? (tag === "button" ? "submit" : "text")).toLowerCase();
    return attrs.id === id && ["button", "submit"].includes(type);
  }).length === 1;
}

function exactSingleRecaptchaSiteKey(formHtml: string) {
  const widgets = (formHtml.match(/<(?:div|span)\b[^>]*>/gi) ?? []).filter((tag) => {
    const attrs = parseAttributes(tag);
    return attrs.class?.split(/\s+/).includes("g-recaptcha") && Boolean(attrs["data-sitekey"]?.trim());
  });
  if (widgets.length !== 1) return null;
  const siteKey = parseAttributes(widgets[0]!)["data-sitekey"]?.trim();
  return siteKey && /^[A-Za-z0-9_-]{6,256}$/.test(siteKey) ? siteKey : null;
}

function hasExactRecaptchaResponse(formHtml: string) {
  const responses = formHtml.match(/<textarea\b[^>]*\bname=(?:"g-recaptcha-response"|'g-recaptcha-response'|g-recaptcha-response)[^>]*>/gi) ?? [];
  return responses.length === 1;
}

function stableFormHash(input: string) {
  let high = 0x811c9dc5;
  let low = 0x01000193;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    high ^= code;
    high = Math.imul(high, 0x01000193) >>> 0;
    low ^= (code + index) & 0xff;
    low = Math.imul(low, 0x811c9dc5) >>> 0;
  }
  return `${high.toString(16).padStart(8, "0")}${low.toString(16).padStart(8, "0")}`.slice(0, 16);
}

/**
 * The stock MyBB agreement is safe to identify during GET-only intake. Its
 * acceptance is deliberately deferred to the registration probe, which
 * validates the returned registration form before credential fill. A bare
 * `member.php` page is not enough: the observed URL must already include the
 * explicit `action=register` route.
 */
export function detectWordpressStandardRegistration(
  baseUrl: string,
  formHtml: string,
  formAttrs: Record<string, string>
): WordpressStandardRegistrationContract | undefined {
  if (formAttrs.id !== "registerform" || formAttrs.name !== "registerform" || (formAttrs.method ?? "get").toLowerCase() !== "post") return undefined;
  const actionUrl = resolveUrl(baseUrl, formAttrs.action);
  if (!actionUrl) return undefined;
  let registration: URL;
  try {
    registration = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (
    registration.protocol !== "https:" || registration.username || registration.password || registration.hash ||
    !/\/wp-login\.php$/i.test(registration.pathname) ||
    [...registration.searchParams.entries()].length !== 1 ||
    registration.searchParams.get("action")?.toLowerCase() !== "register" ||
    actionUrl !== registration.toString()
  ) return undefined;
  const controls = extractControls(formHtml);
  const exact = (name: string, type: string, id: string) => controls.filter((control) =>
    control.tag === "input" && control.attrs.name === name && control.attrs.id === id &&
    (control.attrs.type ?? "text").toLowerCase() === type
  ).length === 1;
  if (!exact("user_login", "text", "user_login") || !exact("user_email", "email", "user_email") || !exact("wp-submit", "submit", "wp-submit")) return undefined;
  const exactHcaptcha = hasAtMostOneExactHcaptchaResponseControl(formHtml, controls) && hasOneExactHcaptchaWidget(formHtml);
  if (hasCaptchaWidgetMarkup(formHtml) && !exactHcaptcha) return undefined;
  if (controls.some((control) => {
    if (isHiddenControl(control.attrs)) return false;
    const name = control.attrs.name ?? "";
    const type = (control.attrs.type ?? (control.tag === "input" ? "text" : control.tag)).toLowerCase();
    if (exactHcaptcha && isExactHcaptchaResponseControl(control)) return false;
    return !((name === "user_login" && type === "text") || (name === "user_email" && type === "email") || (name === "wp-submit" && type === "submit"));
  })) return undefined;
  const login = new URL(registration.toString());
  login.search = "";
  return {
    kind: "wordpress_standard_password_reset_v1",
    registrationUrl: registration.toString(),
    loginUrl: login.toString(),
    passwordResetUrlContains: `${login.toString()}?action=rp`,
    formSelector: "form#registerform[name='registerform']",
    usernameSelector: "input#user_login[name='user_login']",
    emailSelector: "input#user_email[name='user_email']",
    submitSelector: "input#wp-submit[name='wp-submit'][type='submit']",
    resetFormSelector: "form#resetpassform",
    resetPasswordSelector: "input#pass1[name='pass1']",
    resetPasswordConfirmationSelector: "input#pass2[name='pass2']",
    resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']",
    publicSurfaceContract: "cohort:author_profile"
  };
}

export function detectBuddyPressStandardRegistration(
  baseUrl: string,
  formHtml: string,
  formAttrs: Record<string, string>
): BuddyPressStandardRegistrationContract | undefined {
  if (formAttrs.id !== "signup_form" || formAttrs.name !== "signup_form" || (formAttrs.method ?? "get").toLowerCase() !== "post") return undefined;
  let registration: URL;
  try {
    registration = new URL(baseUrl);
  } catch {
    return undefined;
  }
  if (registration.protocol !== "https:" || registration.username || registration.password || registration.hash || !/\/(?:register|signup)\/?$/i.test(registration.pathname)) return undefined;
  const actionUrl = formAttrs.action === undefined || formAttrs.action === "" ? registration.toString() : resolveUrl(baseUrl, formAttrs.action);
  if (actionUrl !== registration.toString()) return undefined;
  const controls = extractControls(formHtml);
  const exact = (name: string, type: string, id: string) => controls.filter((control) =>
    control.tag === "input" && control.attrs.name === name && control.attrs.id === id &&
    (control.attrs.type ?? "text").toLowerCase() === type
  ).length === 1;
  if (
    !exact("signup_username", "text", "signup_username") ||
    !exact("signup_email", "email", "signup_email") ||
    !exact("signup_password", "password", "signup_password") ||
    !exact("signup_password_confirm", "password", "signup_password_confirm") ||
    !exact("signup_submit", "submit", "signup_submit")
  ) return undefined;
  const exactHcaptcha = hasAtMostOneExactHcaptchaResponseControl(formHtml, controls) && hasOneExactHcaptchaWidget(formHtml);
  if (hasCaptchaWidgetMarkup(formHtml) && !exactHcaptcha) return undefined;
  const allowedNames = new Set(["signup_username", "signup_email", "signup_password", "signup_password_confirm", "signup_submit", "signup_with_blog"]);
  if (controls.some((control) =>
    !isHiddenControl(control.attrs) &&
    !allowedNames.has(control.attrs.name ?? "") &&
    !(exactHcaptcha && isExactHcaptchaResponseControl(control))
  )) return undefined;
  const login = new URL("wp-login.php", registration);
  return {
    kind: "wordpress_buddypress_standard_v1",
    registrationUrl: registration.toString(),
    loginUrl: login.toString(),
    formSelector: "form#signup_form[name='signup_form']",
    usernameSelector: "input#signup_username[name='signup_username']",
    emailSelector: "input#signup_email[name='signup_email']",
    passwordSelector: "input#signup_password[name='signup_password']",
    passwordConfirmationSelector: "input#signup_password_confirm[name='signup_password_confirm']",
    submitSelector: "input#signup_submit[name='signup_submit'][type='submit']",
    publicSurfaceContract: "surface_seed:community_member"
  };
}

export function detectMybbStandardRegistrationAgreement(
  baseUrl: string,
  formHtml: string,
  formAttrs: Record<string, string>
): MybbStandardRegistrationContract | undefined {
  if ((formAttrs.method ?? "get").toLowerCase() !== "post") return undefined;
  const actionUrl = resolveUrl(baseUrl, formAttrs.action);
  if (!actionUrl) return undefined;
  let registration: URL;
  let action: URL;
  try {
    registration = new URL(baseUrl);
    action = new URL(actionUrl);
  } catch {
    return undefined;
  }
  if (
    registration.protocol !== "https:" ||
    registration.username ||
    registration.password ||
    registration.hash ||
    registration.pathname.toLowerCase().endsWith("/member.php") === false ||
    registration.searchParams.get("action")?.toLowerCase() !== "register" ||
    action.origin !== registration.origin ||
    action.username ||
    action.password ||
    action.hash ||
    action.search ||
    action.pathname !== registration.pathname
  ) return undefined;

  const controls = extractControls(formHtml);
  const exact = (name: string, type: string, value?: string) => controls.filter((control) =>
    control.tag === "input" &&
    control.attrs.name === name &&
    (control.attrs.type ?? "text").toLowerCase() === type &&
    (value === undefined || control.attrs.value === value)
  ).length === 1;
  if (!exact("action", "hidden", "register") || !exact("agree", "submit")) return undefined;

  // A required unknown control turns the agreement into a site-specific flow;
  // do not issue a reusable family contract for it.
  const supportedRequired = new Set(["action", "agree", "not_agree", "form_token", "creation_time", "my_post_key"]);
  if (controls.some((control) => control.attrs.required !== undefined && !supportedRequired.has(control.attrs.name ?? ""))) return undefined;

  return {
    kind: "mybb_standard_image_captcha_v1",
    registrationUrl: registration.toString(),
    agreementActionUrl: action.toString(),
    agreementRequired: true,
    registrationFormSelector: "form[action='member.php']:has(input[name='action'][value='do_register'])",
    agreementFormSelector: "form[action='member.php']:has(input[name='action'][value='register'])",
    agreementSubmitSelector: "input[name='agree'][type='submit']",
    usernameSelector: "input[name='username']",
    emailSelector: "input[name='email']",
    emailConfirmationSelector: "input[name='email2']",
    passwordSelector: "input[name='password']",
    passwordConfirmationSelector: "input[name='password2']",
    captchaImageSelector: "img[src*='captcha.php?action=regimage']",
    captchaResponseSelector: "input[name='imagestring']",
    submitSelector: "input[name='regsubmit'][type='submit']"
  };
}

export function detectOssnStandardRegistration(
  baseUrl: string,
  formHtml: string,
  formAttrs: Record<string, string>
): OssnStandardRegistrationContract | undefined {
  if (formAttrs.id !== "ossn-home-signup" || (formAttrs.method ?? "get").toLowerCase() !== "post") return undefined;
  const actionUrlRaw = resolveUrl(baseUrl, formAttrs.action);
  if (!actionUrlRaw) return undefined;
  try {
    const base = new URL(baseUrl);
    const action = new URL(actionUrlRaw);
    const actionPath = `/${action.pathname.split("/").filter(Boolean).join("/")}`.toLowerCase();
    if (
      action.origin !== base.origin ||
      action.username ||
      action.password ||
      action.search ||
      action.hash ||
      !actionPath.endsWith("/action/user/register")
    ) return undefined;
  } catch {
    return undefined;
  }

  const controls = extractControls(formHtml);
  const exactInput = (name: string, type: string | string[], extra?: (attrs: Record<string, string>) => boolean) => {
    const types = Array.isArray(type) ? type : [type];
    const matches = controls.filter((control) =>
      control.tag === "input" &&
      control.attrs.name === name &&
      types.includes((control.attrs.type || "text").toLowerCase()) &&
      (!extra || extra(control.attrs))
    );
    return matches.length === 1;
  };
  const exactSubmit = controls.filter((control) =>
    control.tag === "input" &&
    control.attrs.id === "ossn-submit-button" &&
    (control.attrs.type ?? "submit").toLowerCase() === "submit"
  );
  const hasGdprTerms = exactInput("gdpr_agree", "checkbox");
  const matches = [
    exactInput("firstname", "text"),
    exactInput("lastname", "text"),
    exactInput("email", ["text", "email"]),
    exactInput("email_re", ["text", "email"]),
    exactInput("username", "text"),
    exactInput("password", "password"),
    exactInput("birthdate", "text", (attrs) => attrs.readonly !== undefined),
    exactInput("gender", "radio", (attrs) => attrs.value === "male"),
    exactInput("gender", "radio", (attrs) => attrs.value === "female"),
    exactSubmit.length === 1
  ];
  if (matches.some((value) => !value)) return undefined;

  const knownNames = new Set([
    "ossn_ts", "ossn_token", "firstname", "lastname", "email", "email_re",
    "username", "password", "birthdate", "gender", "gdpr_agree"
  ]);
  const hasUnknownVisibleControl = controls.some((control) => {
    const type = (control.attrs.type || (control.tag === "input" ? "text" : control.tag)).toLowerCase();
    if (type === "hidden") return false;
    if (control.tag === "input" && type === "submit" && control.attrs.id === "ossn-submit-button") return false;
    return !knownNames.has(control.attrs.name ?? "");
  });
  if (hasUnknownVisibleControl) return undefined;

  return {
    kind: "ossn_standard_v1",
    registrationActionUrl: actionUrlRaw,
    formSelector: "form#ossn-home-signup",
    firstNameSelector: "input[name='firstname']",
    lastNameSelector: "input[name='lastname']",
    emailSelector: "input[name='email']",
    emailConfirmationSelector: "input[name='email_re']",
    usernameSelector: "input[name='username']",
    passwordSelector: "input[name='password']",
    birthdateSelector: "input[name='birthdate']",
    genderSelector: "input[name='gender']",
    ...(hasGdprTerms ? { gdprTermsSelector: "input[name='gdpr_agree']" as const } : {}),
    submitSelector: "#ossn-submit-button"
  };
}

export function detectWoWonderExtendedRegistration(
  formHtml: string,
  formAttrs: Record<string, string>
): WoWonderExtendedRegistrationContract | undefined {
  if (formAttrs.id !== "register") return undefined;
  const controls = extractControls(formHtml);
  const exact = (tag: string, name: string, type?: string, id?: string) => {
    const matches = controls.filter((control) =>
      control.tag === tag &&
      control.attrs.name === name &&
      (type === undefined || (control.attrs.type || "text").toLowerCase() === type) &&
      (id === undefined || control.attrs.id === id)
    );
    return matches.length === 1;
  };
  const submitButtons = (formHtml.match(/<button\b[^>]*>/gi) ?? [])
    .map(parseAttributes)
    .filter((attrs) => attrs.id === "sign_submit" && (attrs.type ?? "submit").toLowerCase() === "submit");
  const locationButtons = (formHtml.match(/<button\b[^>]*>/gi) ?? [])
    .map(parseAttributes)
    .filter((attrs) => attrs.id === "vev-register-location-btn" && (attrs.type ?? "submit").toLowerCase() === "button");
  const locationStatuses = (formHtml.match(/<span\b[^>]*>/gi) ?? [])
    .map(parseAttributes)
    .filter((attrs) => attrs.id === "vev-register-location-status");
  const matches = [
    exact("input", "username", "text", "username"),
    exact("input", "email", "email", "email"),
    exact("input", "first_name", "text", "first_name"),
    exact("input", "last_name", "text", "last_name"),
    exact("input", "password", "password", "password"),
    exact("input", "confirm_password", "password", "confirm_password"),
    exact("input", "birthday", "date", "birthday"),
    exact("select", "relationship", undefined, "relationship"),
    exact("textarea", "about", undefined, "about"),
    exact("input", "school", "text", "school"),
    exact("input", "working", "text", "working"),
    exact("select", "gender", undefined, "gender"),
    exact("input", "avatar", "file", "register_avatar"),
    exact("input", "cover", "file", "register_cover"),
    exact("input", "accept_terms", "checkbox", "accept_terms"),
    exact("input", "register_lat", "hidden", "register_lat"),
    exact("input", "register_lng", "hidden", "register_lng"),
    exact("input", "register_accuracy", "hidden", "register_accuracy"),
    exact("input", "register_location_source", "hidden", "register_location_source"),
    locationButtons.length === 1,
    locationStatuses.length === 1,
    submitButtons.length === 1
  ];
  if (matches.some((value) => !value)) return undefined;
  return {
    kind: "wowonder_extended_v1",
    formSelector: "form#register",
    usernameSelector: "#username",
    emailSelector: "#email",
    firstNameSelector: "#first_name",
    lastNameSelector: "#last_name",
    passwordSelector: "#password",
    passwordConfirmationSelector: "#confirm_password",
    birthdaySelector: "#birthday",
    relationshipSelector: "#relationship",
    aboutSelector: "#about",
    schoolSelector: "#school",
    workingSelector: "#working",
    genderSelector: "#gender",
    avatarSelector: "#register_avatar",
    coverSelector: "#register_cover",
    termsSelector: "#accept_terms",
    locationButtonSelector: "#vev-register-location-btn",
    locationStatusSelector: "#vev-register-location-status",
    latitudeSelector: "#register_lat",
    longitudeSelector: "#register_lng",
    accuracySelector: "#register_accuracy",
    locationSourceSelector: "#register_location_source",
    submitSelector: "#sign_submit"
  };
}

/**
 * Static intake may see the hCaptcha widget but not the response textarea
 * (the latter is often injected by its script).  Permit that one exact shape
 * so the GET-only browser observer can later prove the full contract.  Do not
 * accept a second widget, a different CAPTCHA family, or arbitrary controls.
 */
function hasOneExactHcaptchaWidget(formHtml: string) {
  const widgets = formHtml.match(/<(?:div|span)\b[^>]*\bclass=(?:"[^"]*\bh-captcha\b[^"]*"|'[^']*\bh-captcha\b[^']*')[^>]*\bdata-sitekey=(?:"[A-Za-z0-9_-]{6,256}"|'[A-Za-z0-9_-]{6,256}'|[A-Za-z0-9_-]{6,256})[^>]*>/gi) ?? [];
  return widgets.length === 1;
}

function hasCaptchaWidgetMarkup(formHtml: string) {
  return /\b(?:h-captcha|g-recaptcha|cf-turnstile|recaptcha|turnstile)\b/i.test(formHtml);
}

function hasAtMostOneExactHcaptchaResponseControl(
  _formHtml: string,
  controls: Array<{ tag: string; attrs: Record<string, string>; context?: string }>
) {
  return controls.filter(isExactHcaptchaResponseControl).length <= 1;
}

function isExactHcaptchaResponseControl(control: { tag: string; attrs: Record<string, string> }) {
  return control.tag === "textarea" && control.attrs.name === "h-captcha-response";
}
