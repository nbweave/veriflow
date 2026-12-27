import type { ControlKind } from "./site-intake-analysis-types";

export function findControlSelector(html: string, kind: ControlKind): string | undefined {
  const controls = extractControls(html);
  const scored = controls
    .map((control) => ({ control, score: scoreControl(control, kind) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  const best = scored[0]?.control;
  if (!best && kind === "passwordConfirmation") {
    const passwordControls = controls.filter((control) => isRegistrationPasswordControl(control));
    return passwordControls[1] ? selectorForControl(passwordControls[1]) : undefined;
  }
  return best ? selectorForControl(best) : undefined;
}

export function extractControls(html: string): Array<{ tag: string; attrs: Record<string, string>; context?: string }> {
  const controls: Array<{ tag: string; attrs: Record<string, string>; context?: string }> = [];
  const controlPattern = /<(input|textarea|select)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = controlPattern.exec(html))) {
    const attrs = parseAttributes(match[0]);
    controls.push({ tag: match[1].toLowerCase(), attrs, context: controlContext(html, match.index, match[0].length, attrs) });
  }
  return controls;
}

export function scoreControl(control: { tag: string; attrs: Record<string, string>; context?: string }, kind: ControlKind): number {
  const attrs = control.attrs;
  if (!isFillableControl(control.tag, attrs, kind)) return 0;
  const haystack = [attrs.type, attrs.name, attrs.id, attrs.placeholder, attrs["aria-label"], attrs.autocomplete, control.context].filter(Boolean).join(" ").toLowerCase();
  if (["email", "password", "passwordConfirmation", "username"].includes(kind) && isSecurityChallengeControl(control)) return 0;
  if (kind === "email") {
    if (isUrlLikeControl(attrs)) return 0;
    return attrs.type === "email" ? 10 : /e-?mail|mail|contact/.test(haystack) ? 7 : 0;
  }
  const confirmationSignal =
    /confirm|confirmation|repeat|retype|verify|again|password[_-]?2(?!\d)|confirm[_-]?password|password[_-]?confirm|confirm.?pass|pass.?confirm/.test(haystack);
  if (kind === "password") {
    if (confirmationSignal) return 0;
    return attrs.type === "password" ? 10 : /password|passwort|парол/.test(haystack) ? 7 : 0;
  }
  if (kind === "passwordConfirmation") return attrs.type === "password" && confirmationSignal ? 12 : 0;
  if (kind === "username") return /user.?name|login|nickname|pseudonym|pseudo|display.?name|tool.?name|product.?name|company.?name|\btitle\b|\bname\b|slug/.test(haystack) && attrs.type !== "hidden" ? 6 : 0;
  if (kind === "description") {
    if (isIdentityCredentialControl(attrs)) return 0;
    if (/tool.?name|product.?name|company.?name|\btitle\b/.test(haystack) && !/description|summary|brief|about/.test(haystack)) return 0;
    const semantic = /bio|about|description|profile|summary|website.?description|short.?description|long.?description|brief/.test(haystack);
    return semantic ? (control.tag === "textarea" ? 10 : 7) : 0;
  }
  if (kind === "link") {
    if (isMediaAssetControl(attrs)) return 0;
    if (attrs.type !== "url" && (isIdentityCredentialControl(attrs) || /contact/.test(haystack))) return 0;
    return attrs.type === "url" ? 10 : /url|website|link|homepage|site|https?:\/\/|example\.com/.test(haystack) ? 7 : 0;
  }
  return 0;
}

function isIdentityCredentialControl(attrs: Record<string, string>) {
  if (["email", "password"].includes((attrs.type ?? "").toLowerCase())) return true;
  const values = [attrs.name, attrs.id, attrs.placeholder, attrs["aria-label"], attrs.autocomplete]
    .filter(Boolean)
    .map((value) => value.toLowerCase());
  return values.some((value) =>
    /(?:^|[_\-\s])(user(?:name)?|login|e-?mail|password|pass|name|first(?:name)?|last(?:name)?|full(?:name)?|display(?:name)?|nick(?:name)?|screen(?:name)?)(?:$|[_\-\s])/.test(
      value
    )
  );
}

function isMediaAssetControl(attrs: Record<string, string>) {
  const value = [attrs.name, attrs.id, attrs.placeholder, attrs["aria-label"]]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return /(?:^|[_\-\s])(avatar|image|logo|photo|picture|thumbnail)(?:[_\-\s]*(?:url|uri|src))?(?:$|[_\-\s])/.test(value);
}

function isFillableControl(tag: string, attrs: Record<string, string>, kind: ControlKind): boolean {
  if (isHiddenControl(attrs) || attrs.disabled !== undefined || attrs.readonly !== undefined) return false;
  const haystack = [attrs.type, attrs.name, attrs.id, attrs.value, attrs.autocomplete].filter(Boolean).join(" ").toLowerCase();
  if (/token|csrf|nonce|honeypot/.test(haystack)) return false;
  if (["email", "password", "passwordConfirmation", "username"].includes(kind) && isCredentialRecoveryControl(haystack)) return false;
  if (tag === "select") return false;
  if (tag === "textarea") return kind === "description";
  if (tag !== "input") return false;

  const type = (attrs.type || "text").toLowerCase();
  return !["hidden", "submit", "button", "image", "reset", "checkbox", "radio", "file", "range", "color"].includes(type);
}

export function isCredentialRecoveryControl(input: string) {
  return /forgot|recover|reset|lost.?password|password.?reset|change.?password/.test(input);
}

function isRegistrationPasswordControl(control: { tag: string; attrs: Record<string, string>; context?: string }) {
  const attrs = control.attrs;
  if (!isFillableControl(control.tag, attrs, "password")) return false;
  return (attrs.type || "").toLowerCase() === "password";
}

function isUrlLikeControl(attrs: Record<string, string>) {
  const haystack = [attrs.type, attrs.name, attrs.id, attrs.placeholder, attrs["aria-label"], attrs.autocomplete].filter(Boolean).join(" ").toLowerCase();
  return attrs.type === "url" || /https?:\/\//.test(haystack) || /\b(url|website|homepage|link)\b/.test(haystack);
}

export function findSubmitSelector(html: string): string {
  const buttons = html.match(/<(button|input)\b[^>]*>/gi) ?? [];
  for (const buttonHtml of buttons) {
    const tag = buttonHtml.match(/^<(\w+)/)?.[1]?.toLowerCase() ?? "button";
    const attrs = parseAttributes(buttonHtml);
    const conditionallyEnabledRegistrationSubmit = isTermsEnabledRegistrationSubmit(html, tag, attrs);
    if (isNonSubmitControl(tag, attrs) && !conditionallyEnabledRegistrationSubmit) continue;
    const text = stripTags(buttonHtml).toLowerCase();
    const haystack = [attrs.type, attrs.name, attrs.id, attrs.value, text].filter(Boolean).join(" ").toLowerCase();
    if (isCredentialRecoveryControl(haystack)) continue;
    if (attrs.type === "submit" || /sign.?up|register|join|create|submit|save|publish|continue/.test(haystack)) {
      return selectorForControl({ tag, attrs });
    }
  }
  return "button[type='submit'], input[type='submit'], button";
}

function isTermsEnabledRegistrationSubmit(html: string, tag: string, attrs: Record<string, string>) {
  if (tag !== "button" || attrs.id !== "sign_submit" || (attrs.type ?? "submit").toLowerCase() !== "submit") return false;
  if (attrs.disabled === undefined) return false;
  if (!/<form\b[^>]*\bid=["']register["']/i.test(html)) return false;
  const linkedTermsCheckbox = (html.match(/<input\b[^>]*>/gi) ?? []).some((input) => {
    const inputAttrs = parseAttributes(input);
    const onchange = (inputAttrs.onchange ?? "").replace(/\s+/g, "");
    return inputAttrs.name === "accept_terms" &&
      (inputAttrs.type ?? "").toLowerCase() === "checkbox" &&
      /^activateButton\(this\);?$/.test(onchange);
  });
  return linkedTermsCheckbox;
}

export function findRequiredCheckboxSelectors(html: string): string[] {
  const selectors: string[] = [];
  const seen = new Set<string>();
  const inputPattern = /<input\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = inputPattern.exec(html))) {
    const attrs = parseAttributes(match[0]);
    if ((attrs.type ?? "").toLowerCase() !== "checkbox") continue;
    if (isHiddenControl(attrs) || attrs.disabled !== undefined) continue;

    const context = checkboxContext(html, match.index, match[0].length, attrs);
    if (!isRequiredRegistrationCheckbox(attrs, context)) continue;

    const selector = selectorForControl({ tag: "input", attrs });
    if (seen.has(selector)) continue;
    seen.add(selector);
    selectors.push(selector);
  }
  return selectors.slice(0, 3);
}

export function findOptionalRegistrationRadioSelector(html: string): string | undefined {
  for (const control of extractControls(html)) {
    const attrs = control.attrs;
    if (control.tag !== "input" || (attrs.type ?? "").toLowerCase() !== "radio") continue;
    if (isHiddenControl(attrs) || attrs.disabled !== undefined) continue;
    const haystack = [attrs.name, attrs.id, attrs.value, attrs["aria-label"], control.context].filter(Boolean).join(" ").toLowerCase();
    if (/gender|sex|male|female|man|woman/.test(haystack)) return selectorForControl(control);
  }
  return undefined;
}

export function findUnsupportedRequiredControlSelectors(html: string): string[] {
  const selectors: string[] = [];
  const seen = new Set<string>();
  for (const control of extractControls(html)) {
    if (!isUnsupportedRequiredControl(control)) continue;
    const selector = selectorForControl(control);
    if (seen.has(selector)) continue;
    seen.add(selector);
    selectors.push(selector);
  }
  return selectors.slice(0, 10);
}

function isUnsupportedRequiredControl(control: { tag: string; attrs: Record<string, string>; context?: string }) {
  const attrs = control.attrs;
  if (isHiddenControl(attrs) || attrs.disabled !== undefined) return false;
  if (isTokenCaptchaResponseControl(attrs)) return false;
  if (isSecurityChallengeControl(control)) return true;
  if (attrs.required === undefined && !/\*/.test(control.context ?? "")) return false;
  if (control.tag === "select") return true;
  if (control.tag !== "input") return false;
  const type = (attrs.type || "text").toLowerCase();
  return ["file", "radio", "range", "color", "date", "datetime-local", "time"].includes(type);
}

function isTokenCaptchaResponseControl(attrs: Record<string, string>) {
  const haystack = [attrs.name, attrs.id, attrs.class].filter(Boolean).join(" ").toLowerCase();
  return /\b(?:g-recaptcha-response|h-captcha-response|cf-turnstile-response|recaptcha_response_field)\b/.test(haystack) ||
    /\b(?:recaptcha|hcaptcha|turnstile)[_-]?(?:challenge|response)[_-]?field\b/.test(haystack);
}

function isSecurityChallengeControl(control: { tag: string; attrs: Record<string, string>; context?: string }) {
  const attrs = control.attrs;
  const haystack = [
    attrs.type,
    attrs.name,
    attrs.id,
    attrs.placeholder,
    attrs["aria-label"],
    attrs.autocomplete,
    attrs.class,
    control.context
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return /seccode|secanswer|captcha|security.?question|security.?answer|verification.?code|verify.?code|секретн.*(?:код|слов|вопрос)|кодовое.?слов|контрольн.*вопрос|ответ.*вопрос|проверочн.*(?:код|слов)|验证码|驗證碼|验证问答|驗證問答/.test(
    haystack
  );
}

function checkboxContext(html: string, index: number, length: number, attrs: Record<string, string>) {
  const before = html.slice(Math.max(0, index - 500), index);
  const after = html.slice(index + length, Math.min(html.length, index + length + 500));
  const labelByFor = attrs.id ? findLabelTextForId(html, attrs.id) : "";
  return [attrs.name, attrs.id, attrs.value, attrs.class, attrs["aria-label"], labelByFor, stripTags(before), stripTags(after)].filter(Boolean).join(" ").toLowerCase();
}

function findLabelTextForId(html: string, id: string) {
  const escaped = escapeRegExp(id);
  const pattern = new RegExp(`<label\\b[^>]*\\bfor=["']${escaped}["'][^>]*>([\\s\\S]*?)<\\/label>`, "i");
  return stripTags(pattern.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
}

function isRequiredRegistrationCheckbox(attrs: Record<string, string>, context: string) {
  const termsSignal = /agree|accept|terms|privacy|policy|conditions|rules|tos|gdpr|consent|agreement|обработк|соглас/.test(context);
  const marketingOnly = /newsletter|marketing|promo|promotion|offers?|updates?|subscribe|mailing|advertis/.test(context) && !termsSignal;
  if (marketingOnly) return false;
  if (attrs.required !== undefined) return true;
  return termsSignal;
}

function isNonSubmitControl(tag: string, attrs: Record<string, string>) {
  const haystack = [attrs.type, attrs.name, attrs.id, attrs.value, attrs.autocomplete].filter(Boolean).join(" ").toLowerCase();
  if (isHiddenControl(attrs) || attrs.disabled !== undefined) return true;
  if (/token|csrf|nonce|honeypot/.test(haystack)) return true;
  if (tag !== "input") return false;
  const type = (attrs.type || "text").toLowerCase();
  return !["submit", "button", "image"].includes(type);
}

function selectorForControl(control: { tag: string; attrs: Record<string, string> }): string {
  const attrs = control.attrs;
  if (attrs.name) return `${control.tag}[name='${escapeCssAttribute(attrs.name)}']`;
  if (attrs.id && !isVolatileControlId(attrs.id)) return `#${escapeCssIdentifier(attrs.id)}`;
  if (attrs["aria-label"]) return `${control.tag}[aria-label='${escapeCssAttribute(attrs["aria-label"])}']`;
  if (attrs.placeholder) return `${control.tag}[placeholder='${escapeCssAttribute(attrs.placeholder)}']`;
  if (attrs.autocomplete) return `${control.tag}[autocomplete='${escapeCssAttribute(attrs.autocomplete)}']`;
  if (attrs.type) return `${control.tag}[type='${escapeCssAttribute(attrs.type)}']`;
  return control.tag;
}

function controlContext(html: string, index: number, _length: number, attrs: Record<string, string>) {
  const before = html.slice(Math.max(0, index - 600), index);
  const labelByFor = attrs.id ? findLabelTextForId(html, attrs.id) : "";
  const labels = before.match(/<label\b[\s\S]*?<\/label>/gi) ?? [];
  const nearbyLabel = stripTags(labels[labels.length - 1] ?? "");
  return [labelByFor, nearbyLabel].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

export function isHiddenControl(attrs: Record<string, string>) {
  if (attrs.hidden !== undefined || attrs["aria-hidden"] === "true") return true;
  if ((attrs.type ?? "").toLowerCase() === "hidden") return true;
  return /display\s*:\s*none|visibility\s*:\s*hidden/.test(attrs.style ?? "");
}

function isVolatileControlId(id: string) {
  return (
    /^react-aria\d+-\d+$/i.test(id) ||
    /:r[a-z0-9]+:/i.test(id) ||
    /^(headlessui|radix|mui|chakra|mantine|ember)[\w:-]*\d{3,}$/i.test(id) ||
    /^id[-_:]?\d{5,}$/i.test(id)
  );
}

export function parseAttributes(tagHtml: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([:\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(tagHtml))) {
    const key = match[1].toLowerCase();
    if (key === tagHtml.match(/^<(\w+)/)?.[1]?.toLowerCase()) continue;
    attrs[key] = decodeHtml(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

export function extractTitle(html: string): string | undefined {
  const title = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return title ? decodeHtml(stripTags(title).trim()).slice(0, 200) : undefined;
}

export function stripTags(input: string): string {
  return input.replace(/<script\b[\s\S]*?<\/script>/gi, " ").replace(/<style\b[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
}

export function resolveUrl(baseUrl: string, input: string | undefined): string | undefined {
  if (!input) return undefined;
  try {
    return new URL(input, baseUrl).toString();
  } catch {
    return undefined;
  }
}

export function hasAny(input: string, needles: string[]): boolean {
  const text = input.toLowerCase();
  return needles.some((needle) => text.includes(needle));
}

export function hasCaptchaOrSecurityChallengeSignal(html: string): boolean {
  const haystack = `${html.slice(0, 160_000)} ${stripTags(html.slice(0, 160_000))}`.toLowerCase();
  return /recaptcha|hcaptcha|turnstile|captcha|human.?validation|token\.do\?token=|seccode|secanswer|security.?question|security.?answer|verification.?code|verify.?code|секретн.*(?:код|слов|вопрос)|кодовое.?слов|контрольн.*вопрос|ответ.*вопрос|проверочн.*(?:код|слов)|验证码|驗證碼|验证问答|驗證問答/.test(
    haystack
  );
}

export function hasBotChallengeSignal(html: string, title?: string): boolean {
  const haystack = `${title ?? ""} ${html.slice(0, 120_000)}`.toLowerCase();
  // Cloudflare injects /cdn-cgi/challenge-platform/scripts/jsd/main.js into
  // otherwise usable pages as a passive browser signal. Treat only an active
  // challenge iframe/marker or visible challenge wording as a blocker.
  if (/just a moment|checking your browser|performing security verification|verify you are human|security service to protect against malicious bots|enable javascript and cookies|cf-mitigated|cf_chl_|cloudflare ray id|ray id:|ddos-guard|browser verification/.test(haystack)) {
    return true;
  }
  const anubisStructure = /<script\b[^>]*\bid=["']anubis_(?:version|base_prefix)["']|\/\.within\.website\/x\/(?:cmd\/anubis\/static|xess\/)|cmd\/anubis\/static/.test(haystack);
  const anubisDenial = /\baccess denied\b|<title[^>]*>\s*oh noes!?\s*<\/title>|\btry again\b|reject\.webp|<meta\b[^>]*\bcontent=["'][^"']*\bnoindex\b[^"']*\bnofollow\b/.test(haystack);
  return anubisStructure && anubisDenial;
}

export function hasNoIndexDirective(html: string): boolean {
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  return metaTags.some((tag) => {
    const attrs = parseAttributes(tag);
    const name = (attrs.name ?? attrs.property ?? "").toLowerCase();
    const content = (attrs.content ?? "").toLowerCase();
    return /robots|googlebot|bingbot|yandex/.test(name) && /\bnoindex\b/.test(content);
  });
}

export function hasPublicPostingUnavailableSignal(html: string): boolean {
  const text = stripTags(html.slice(0, 160_000)).replace(/\s+/g, " ").toLowerCase();
  return /public pastebin operation.*halted|temporarily halted.*public pastebin|public posting.*disabled|new public posts are disabled|submissions are currently closed|new user registration is temporarily disabled|user registration is temporarily disabled|registration is temporarily disabled|registration is currently disabled|registration is currently closed|new registrations are disabled|new registrations are closed|signups are temporarily disabled|signups are currently disabled|signup is temporarily disabled|signup is currently disabled|account registration is disabled|account creation is disabled/.test(
    text
  );
}

export function hasAuthWallSignal(html: string, title?: string): boolean {
  const text = `${title ?? ""} ${stripTags(html.slice(0, 120_000)).replace(/\s+/g, " ")}`.toLowerCase();
  return (
    /\bnot logged in\b|authentication required|you must be logged in|please log in to continue|sign in to continue|login required/.test(text) ||
    /verify your (?:linkedin|google|github|facebook|microsoft|apple) account|(?:please )?(?:log in|login|sign in) via (?:linkedin|google|github|facebook|microsoft|apple)(?: to continue)?/.test(
      text
    )
  );
}

function decodeHtml(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function escapeCssIdentifier(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`);
}

function escapeCssAttribute(input: string): string {
  return input.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function escapeRegExp(input: string) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
