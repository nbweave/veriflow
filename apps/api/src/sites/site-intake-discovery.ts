import type { GenericRegistrationExplorerFlow } from "./generic-registration-discovery-explorer";
import type {
  CandidatePageSnapshot,
  DiscoveredForm,
  Discovery,
  SiteRegistrationMap
} from "./site-intake-analysis-types";
import {
  extractTitle,
  findControlSelector,
  findOptionalRegistrationRadioSelector,
  findRequiredCheckboxSelectors,
  findSubmitSelector,
  findUnsupportedRequiredControlSelectors,
  hasAny,
  hasAuthWallSignal,
  hasBotChallengeSignal,
  hasCaptchaOrSecurityChallengeSignal,
  hasNoIndexDirective,
  hasPublicPostingUnavailableSignal,
  isCredentialRecoveryControl,
  parseAttributes,
  resolveUrl,
  stripTags
} from "./site-intake-html";
import {
  detectBuddyPressStandardRegistration,
  detectCommentsAExactTokenCaptchaRegistration,
  detectGenericExactTokenCaptchaRegistration,
  detectMybbStandardRegistrationAgreement,
  detectOssnStandardRegistration,
  detectWordpressStandardRegistration,
  detectWoWonderExtendedRegistration
} from "./site-intake-registration-contracts";

export function isCompleteRegistrationDiscovery(discovery: Discovery) {
  return Boolean(
    discovery.form?.extendedRegistration?.kind === "mybb_standard_image_captcha_v1" ||
    (discovery.form?.emailSelector && discovery.form.passwordSelector)
  );
}

export function scoreRegistrationDiscovery(discovery: Discovery) {
  const form = discovery.form;
  if (!form) return 0;
  let score = 1;
  if (form.emailSelector) score += 3;
  if (form.passwordSelector) score += 3;
  if (form.passwordConfirmationSelector) score += 1;
  if (form.usernameSelector) score += 1;
  if (form.submitSelector) score += 1;
  if (discovery.descriptionSelector || form.descriptionSelector) score += 1;
  if (discovery.linkSelector || form.linkSelector) score += 1;
  if (discovery.captchaDetected) score -= 3;
  return score;
}

export function discoverFromHtml(url: string, html: string): Discovery {
  const title = extractTitle(html);
  const forms = extractForms(url, html);
  const form = chooseRegistrationForm(forms, url) ?? (forms.length === 0 ? discoverPageLevelRegistrationForm(url, html, title) : undefined);
  const descriptionSelector = form?.descriptionSelector ?? findControlSelector(html, "description");
  const linkSelector = form?.linkSelector ?? findControlSelector(html, "link");
  const profileUrl = findProfileUrl(url, html);

  return {
    title,
    form,
    profileUrl,
    descriptionSelector,
    linkSelector,
    emailConfirmationLikely: hasAny(html, ["confirm your email", "verify your email", "email verification", "magic link", "activation link"]),
    captchaDetected: hasCaptchaOrSecurityChallengeSignal(html),
    botChallengeDetected: hasBotChallengeSignal(html, title),
    indexingBlockedDetected: hasNoIndexDirective(html),
    publicPostingUnavailableDetected: hasPublicPostingUnavailableSignal(html),
    authWallDetected: hasAuthWallSignal(html, title),
    unsupportedRequiredFieldDetected: Boolean(form?.unsupportedRequiredControlSelectors?.length)
  };
}

export function mergeBrowserExplorerDiscovery(snapshot: CandidatePageSnapshot, discovery: Discovery): Discovery {
  const bestFlow = snapshot.browserObservation?.registrationExplorer?.bestFlow;
  if (!bestFlow || !isUsableBrowserExplorerFlow(bestFlow)) return discovery;
  const currentScore = scoreRegistrationDiscovery(discovery);
  if (currentScore >= bestFlow.score && isCompleteRegistrationDiscovery(discovery)) return discovery;
  const explorerForm = browserExplorerFlowToDiscoveredForm(bestFlow);
  return {
    ...discovery,
    form: explorerForm,
    captchaDetected: discovery.captchaDetected || bestFlow.captchaDetected,
    unsupportedRequiredFieldDetected: discovery.unsupportedRequiredFieldDetected || bestFlow.unsupportedRequiredControlSelectors.length > 0
  };
}

function isUsableBrowserExplorerFlow(flow: GenericRegistrationExplorerFlow) {
  const haystack = [
    flow.pageUrl,
    flow.formAction,
    flow.formSelector,
    flow.evidence.join(" ")
  ].filter(Boolean).join(" ").toLowerCase();
  const registrationEvidence =
    /sign.?up|signup|register|registration|join|create.?account|create.?profile|new.?account/.test(haystack) ||
    (flow.requiredCheckboxSelectors.length > 0 && Boolean(flow.fields.passwordConfirmation?.selector)) ||
    (Boolean(flow.fields.username?.selector) && Boolean(flow.fields.passwordConfirmation?.selector));
  return Boolean(
    flow.pageUrl &&
    flow.fields.email?.selector &&
    flow.submitSelector &&
    (flow.fields.password?.selector || flow.multiStep || flow.emailFirst) &&
    registrationEvidence
  );
}

function browserExplorerFlowToDiscoveredForm(flow: GenericRegistrationExplorerFlow): DiscoveredForm {
  return {
    source: "browser_explorer",
    pageUrl: flow.pageUrl,
    actionUrl: flow.formAction ?? flow.pageUrl,
    evidence: [
      "generic_registration_explorer_v2",
      `form_kind=${flow.formKind}`,
      `confidence=${flow.confidence}`,
      ...browserExplorerFormEvidence(flow),
      ...flow.evidence
    ].slice(0, 8),
    emailSelector: flow.fields.email?.selector,
    passwordSelector: flow.fields.password?.selector,
    passwordConfirmationSelector: flow.fields.passwordConfirmation?.selector,
    usernameSelector: flow.fields.username?.selector,
    unsupportedRequiredControlSelectors: flow.unsupportedRequiredControlSelectors,
    requiredCheckboxSelectors: flow.requiredCheckboxSelectors,
    submitSelector: flow.submitSelector ?? undefined
  };
}

function browserExplorerFormEvidence(flow: GenericRegistrationExplorerFlow) {
  const evidence: string[] = [];
  if (flow.formKind === "form") {
    const idMatch = flow.formSelector?.match(/^form#([A-Za-z][A-Za-z0-9_-]{0,80})$/);
    if (idMatch) evidence.push(`form id=${idMatch[1]}`);
    const nameMatch = flow.formSelector?.match(/^form\[name=['"]([A-Za-z][A-Za-z0-9_-]{0,80})['"]\]$/);
    if (nameMatch) evidence.push(`form name=${nameMatch[1]}`);
    if (flow.formMethod) evidence.push(`form method=${flow.formMethod}`);
    if (flow.formAction) evidence.push(`form action=${flow.formAction}`);
  }
  return evidence;
}

function discoverPageLevelRegistrationForm(url: string, html: string, title?: string): DiscoveredForm | undefined {
  const pageText = stripTags(html.slice(0, 80_000)).replace(/\s+/g, " ").slice(0, 6000);
  const context = `${url} ${title ?? ""} ${pageText}`.toLowerCase();
  const registrationContext = /signup|sign-up|sign[_ -]?up|register|registration|join|create.?account|new.?account|start.?free|free.?account|trial/.test(context);
  const loginOnlyContext = /login|log.?in|signin|sign[_ -]?in/.test(context) && !registrationContext;
  if (!registrationContext || loginOnlyContext) return undefined;

  const emailSelector = findControlSelector(html, "email");
  const passwordSelector = findControlSelector(html, "password");
  const usernameSelector = findControlSelector(html, "username");
  if (!passwordSelector || (!emailSelector && !usernameSelector)) return undefined;

  return {
    source: "page_level",
    pageUrl: url,
    actionUrl: url,
    evidence: ["page-level registration controls outside a form", ...(title ? [`page title=${title}`] : [])],
    emailSelector,
    passwordSelector,
    passwordConfirmationSelector: findControlSelector(html, "passwordConfirmation"),
    usernameSelector,
    descriptionSelector: findControlSelector(html, "description"),
    linkSelector: findControlSelector(html, "link"),
    unsupportedRequiredControlSelectors: findUnsupportedRequiredControlSelectors(html),
    requiredCheckboxSelectors: findRequiredCheckboxSelectors(html),
    optionalRadioSelector: findOptionalRegistrationRadioSelector(html),
    submitSelector: findSubmitSelector(html)
  };
}

export function discoverFromUrl(url: string): Discovery {
  const parsed = new URL(url);
  const path = parsed.pathname.toLowerCase();
  const registrationLikely = /signup|sign-up|register|registration|join|user|account/.test(path);
  const profileLikely = /profile|user|account|member|settings/.test(path);
  return {
    form: registrationLikely
      ? {
          source: "url_fallback",
          pageUrl: url,
          actionUrl: url,
          evidence: ["registration-like URL path"],
          emailSelector: "input[type='email'], input[name*='email' i]",
          passwordSelector: "input[type='password'], input[name*='password' i]",
          submitSelector: "button[type='submit'], input[type='submit']"
        }
      : undefined,
    profileUrl: profileLikely ? url : undefined,
    emailConfirmationLikely: false,
    captchaDetected: false,
    botChallengeDetected: false,
    indexingBlockedDetected: false,
    publicPostingUnavailableDetected: false,
    authWallDetected: false,
    unsupportedRequiredFieldDetected: false
  };
}

export function findRegistrationEntryLinks(baseUrl: string, html: string): SiteRegistrationMap["discoveredEntryLinks"] {
  const entries: Array<SiteRegistrationMap["discoveredEntryLinks"][number] & { score: number }> = [];
  const seen = new Set<string>();
  const links = html.match(/<a\b[\s\S]*?<\/a>/gi) ?? [];
  for (const linkHtml of links) {
    const openTag = linkHtml.match(/<a\b[^>]*>/i)?.[0] ?? "";
    const attrs = parseAttributes(openTag);
    if (!attrs.href) continue;
    const url = resolveUrl(baseUrl, attrs.href);
    if (!url || seen.has(url)) continue;
    const label = stripTags(linkHtml).replace(/\s+/g, " ").trim().slice(0, 120);
    const haystack = `${attrs.href} ${attrs.id ?? ""} ${attrs.class ?? ""} ${attrs["aria-label"] ?? ""} ${label}`.toLowerCase();
    const score = scoreRegistrationEntryLink(haystack);
    if (score <= 0) continue;
    seen.add(url);
    entries.push({
      url,
      label: label || undefined,
      evidence: label ? `link text=${label}` : `href=${attrs.href}`,
      score
    });
  }
  return entries
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .map(({ score: _score, ...entry }) => entry);
}

function scoreRegistrationEntryLink(haystack: string) {
  let score = 0;
  if (/(^|[/.?=&_-])(signup|sign-up|register|registration)([/.?=&_-]|$)/.test(haystack)) score += 16;
  if (/signup|sign-up|sign[_ -]?up|create.?account|new.?account|user\/register|account\/register|account\/signup/.test(haystack)) score += 12;
  if (/register|registration/.test(haystack)) score += 8;
  if (/\bjoin\b/.test(haystack)) score += 5;
  if (/start.?free|free.?account|trial/.test(haystack)) score += 3;
  if (/pricing|plans|careers|jobs|events?|conference|webinar|newsletter|article|blog|resources|affiliates|purchase|gift|community-activity|pro|premium|upgrade/.test(haystack)) score -= 6;
  if (/login|log.?in|signin|sign[_ -]?in|oauth|authorize/.test(haystack) && !/signup|sign-up|sign[_ -]?up|register|registration/.test(haystack)) {
    score -= 8;
  }
  return score;
}

function extractForms(baseUrl: string, html: string): DiscoveredForm[] {
  const matches = html.match(/<form\b[\s\S]*?<\/form>/gi) ?? [];
  return matches.map((formHtml) => {
    const formOpen = formHtml.match(/<form\b[^>]*>/i)?.[0] ?? "";
    const attrs = parseAttributes(formOpen);
    const genericExactRegistration =
      detectCommentsAExactTokenCaptchaRegistration(baseUrl, formHtml, attrs) ??
      detectGenericExactTokenCaptchaRegistration(baseUrl, formHtml, attrs);
    const extendedRegistration = detectWoWonderExtendedRegistration(formHtml, attrs)
      ?? detectOssnStandardRegistration(baseUrl, formHtml, attrs)
      ?? detectMybbStandardRegistrationAgreement(baseUrl, formHtml, attrs)
      ?? detectWordpressStandardRegistration(baseUrl, formHtml, attrs)
      ?? detectBuddyPressStandardRegistration(baseUrl, formHtml, attrs);
    return {
      source: "form" as const,
      pageUrl: baseUrl,
      actionUrl: resolveUrl(baseUrl, attrs.action),
      evidence: [
        ...formEvidence(formHtml, attrs),
        ...(extendedRegistration?.kind === "mybb_standard_image_captcha_v1"
          ? ["input action=register", "mybb agreement form observed"]
          : extendedRegistration?.kind === "wordpress_standard_password_reset_v1"
            ? ["wordpress exact registration form observed"]
            : extendedRegistration?.kind === "wordpress_buddypress_standard_v1"
              ? ["buddypress exact registration form observed"]
              : genericExactRegistration?.kind === "generic_exact_registration_token_captcha_v2"
                ? ["generic exact token CAPTCHA registration form observed", `captcha kind=${genericExactRegistration.tokenCaptcha.kind}`]
              : [])
      ],
      emailSelector: genericExactRegistration?.emailSelector ?? findControlSelector(formHtml, "email"),
      passwordSelector: genericExactRegistration?.passwordSelector ?? findControlSelector(formHtml, "password"),
      passwordConfirmationSelector: findControlSelector(formHtml, "passwordConfirmation"),
      usernameSelector: genericExactRegistration?.usernameSelector ?? findControlSelector(formHtml, "username"),
      descriptionSelector: findControlSelector(formHtml, "description"),
      linkSelector: findControlSelector(formHtml, "link"),
      unsupportedRequiredControlSelectors: findUnsupportedRequiredControlSelectors(formHtml),
      requiredCheckboxSelectors: genericExactRegistration?.requiredCheckboxSelectors ?? findRequiredCheckboxSelectors(formHtml),
      optionalRadioSelector: findOptionalRegistrationRadioSelector(formHtml),
      submitSelector: extendedRegistration?.kind === "mybb_standard_image_captcha_v1"
        ? extendedRegistration.agreementSubmitSelector
        : genericExactRegistration?.submitSelector ?? extendedRegistration?.submitSelector ?? findSubmitSelector(formHtml),
      genericExactRegistration,
      extendedRegistration
    };
  });
}

function chooseRegistrationForm(forms: DiscoveredForm[], currentUrl: string): DiscoveredForm | undefined {
  const scored = forms
    .map((form) => ({ form, ...scoreCandidateForm(form, currentUrl) }))
    .sort((a, b) => b.score - a.score);
  return scored[0]?.score ? { ...scored[0].form, mode: scored[0].mode } : undefined;
}

function scoreCandidateForm(form: DiscoveredForm, currentUrl: string): { score: number; mode: "registration" | "direct_submission" } {
  if (form.extendedRegistration?.kind === "mybb_standard_image_captcha_v1") {
    return { score: 8, mode: "registration" };
  }
  const actionUrl = urlRoutingContext(form.actionUrl);
  const currentUrlContext = urlRoutingContext(currentUrl);
  const formContext = [form.actionUrl, ...form.evidence].filter(Boolean).join(" ");
  const actionRegistrationContext = /signup|sign-up|sign[_-]?up|register|registration|join|create.?account|new.?account|user\/register|account\/register|subscribe|trial/i.test(actionUrl);
  const actionLoginContext = /login|log.?in|signin|sign[_-]?in|sign.?in/.test(actionUrl);
  const registrationContext =
    actionRegistrationContext ||
    /signup|sign-up|register|registration|join|create.?account|new.?account|user\/register|account\/register|subscribe|trial/i.test(currentUrlContext) ||
    /signup|sign-up|sign.?up|register|registration|join|create.?account|new.?account|start.?free|free.?account|trial/i.test(formContext);
  const loginOnlyContext = /login|log.?in|signin|sign.?in/.test(formContext.toLowerCase()) && !registrationContext;
  const credentialSignal = Boolean(form.emailSelector || form.passwordSelector || form.usernameSelector);
  const submitPageContext = /submit|add.?listing|add.?tool|add.?resource|get.?listed|list.?your|submit.?tool|submit.?site|directory/i.test(
    `${actionUrl} ${currentUrlContext}`
  );
  const submitTextContext = /submit (your )?(tool|site|startup|product|resource)|add (a )?(tool|listing|resource|startup|product)|get listed|list your/i.test(
    formContext
  );
  const directSubmissionContext = submitPageContext || submitTextContext;
  // A direct-submission contract is useful only when the same form contains
  // both placement fields and an explicit submit control. Treating a single
  // URL-like field as sufficient produced false positives such as imageURL.
  const submissionSignal = Boolean(form.descriptionSelector && form.linkSelector && form.submitSelector);

  let registrationScore = 0;
  if (!(actionLoginContext && !actionRegistrationContext) && !loginOnlyContext && registrationContext && credentialSignal) {
    if (form.emailSelector) registrationScore += 3;
    if (form.passwordSelector) registrationScore += 3;
    if (form.usernameSelector) registrationScore += 1;
    if (registrationContext) registrationScore += 2;
    if (form.submitSelector && (registrationScore > 0 || registrationContext)) registrationScore += 1;
  }

  let submissionScore = 0;
  if (directSubmissionContext && submissionSignal) {
    submissionScore += 3;
    if (form.emailSelector) submissionScore += 2;
    if (form.descriptionSelector) submissionScore += 3;
    if (form.linkSelector) submissionScore += 3;
    if (form.submitSelector) submissionScore += 1;
  }

  return submissionScore > registrationScore
    ? { score: submissionScore, mode: "direct_submission" }
    : { score: registrationScore, mode: "registration" };
}

function urlRoutingContext(rawUrl: string | undefined) {
  if (!rawUrl) return "";
  try {
    const url = new URL(rawUrl);
    return `${url.pathname}${url.search}`.toLowerCase();
  } catch {
    return rawUrl.toLowerCase();
  }
}

function formEvidence(formHtml: string, attrs: Record<string, string>): string[] {
  const evidence = [];
  const text = stripTags(formHtml).slice(0, 300).trim();
  if (attrs.id) evidence.push(`form id=${attrs.id}`);
  if (attrs.name) evidence.push(`form name=${attrs.name}`);
  evidence.push(`form method=${(attrs.method ?? "get").trim().toLowerCase()}`);
  if (attrs.action) evidence.push(`form action=${attrs.action}`);
  if (text) evidence.push(text.replace(/\s+/g, " "));
  return evidence.slice(0, 5);
}

function findProfileUrl(baseUrl: string, html: string): string | undefined {
  const links = html.match(/<a\b[^>]*>/gi) ?? [];
  for (const linkHtml of links) {
    const attrs = parseAttributes(linkHtml);
    if (!attrs.href) continue;
    const text = stripTags(linkHtml).toLowerCase();
    const haystack = `${attrs.href} ${attrs.id ?? ""} ${attrs.class ?? ""} ${text}`.toLowerCase();
    const url = resolveUrl(baseUrl, attrs.href);
    if (url && isProfileCandidateUrl(baseUrl, url, haystack)) {
      return url;
    }
  }
  return undefined;
}

function isProfileCandidateUrl(baseUrl: string, candidateUrl: string, haystack: string) {
  // Some legacy platforms expose an internal-looking `logmein` route that immediately
  // hands the session to a different provider (for example WordPress.com). It is an
  // authentication gateway, not an editable on-platform profile page.
  if (/support|contact|help|privacy|terms|login|logmein|signin|oauth|authorize|logout|account_type=/.test(haystack)) return false;
  if (isCredentialRecoveryControl(haystack)) return false;
  if (!/profile|account|settings|dashboard|user|bio|edit/.test(haystack)) return false;
  try {
    const base = new URL(baseUrl);
    const candidate = new URL(candidateUrl);
    return candidate.hostname === base.hostname;
  } catch {
    return false;
  }
}
