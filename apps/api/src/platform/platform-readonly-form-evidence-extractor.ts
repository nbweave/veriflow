import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";

// v5 preserves native button submit semantics while generic submit controls remain neutral.
// v6 decodes character references in visible text, so a label reads as the browser shows it ("&amp;" is "&").
export const READONLY_FORM_EVIDENCE_EXTRACTOR_VERSION = "readonly-form-evidence-extractor-v6" as const;

export type ReadonlyFormEvidenceExtractorInput = {
  domain: string;
  requestedUrl: string;
  finalUrl: string;
  contentType: string | null;
  html: string;
  contentHash: string;
  sourceIdentity: string;
  /** Public, bounded metadata observed by the existing anonymous browser runner. */
  runtimeCaptchaResources?: Array<{ host: string; path: string; resourceType: "script" | "iframe" | "image" }>;
};

export type ReadonlyFormStructuralFact = { kind: "FORM" | "CONTROL"; url: string; value: Record<string, unknown> };
export type FormSemanticType = "LOGIN" | "REGISTER" | "PLACEMENT" | "OTHER";
export type FormSemanticSignals = { actionPath: string; formId?: string; formName?: string; fields: Array<{ name?: string; id?: string; label?: string; placeholder?: string; type?: string }>; buttons: string[] };
export const READONLY_CAPTCHA_STRUCTURAL_EVIDENCE_EXTRACTOR_VERSION = "readonly-captcha-structural-evidence-v1" as const;
export const READONLY_CAPTCHA_RUNTIME_EVIDENCE_EXTRACTOR_VERSION = "readonly-captcha-runtime-evidence-v1" as const;

/** Bounded static projection of an already-fetched HTML response; it never follows or submits a form. */
export function extractReadonlyFormEvidence(input: ReadonlyFormEvidenceExtractorInput): ReadonlyFormStructuralFact[] {
  if (!isHtml(input.contentType) || !input.html || Buffer.byteLength(input.html) > 1_000_000 || !sameDomainHttpUrl(input.finalUrl, input.domain)) return [];
  const html = input.html.replace(/<!--([\s\S]*?)-->/gu, "").replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "").replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, "");
  try {
    const captcha = captchaSignals(input.html, input);
    return [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form\s*>/giu)].slice(0, 24).flatMap((match, formIndex) => formFacts(match[1]!, match[2]!, formIndex, input, captcha));
  } catch { return []; }
}

function formFacts(rawAttributes: string, body: string, formIndex: number, input: ReadonlyFormEvidenceExtractorInput, captcha: Record<string, unknown> | undefined): ReadonlyFormStructuralFact[] {
  const attributes = attrs(rawAttributes); const action = safeAction(attributes.get("action"), input.finalUrl, input.domain);
  const method = (attributes.get("method") ?? "get").toUpperCase();
  if (!action || !["GET", "POST"].includes(method)) return [];
  const controls = controlsFor(body, formIndex, captcha);
  const fields = unique(controls.filter((control) => control.tag !== "button").map((control) => compact({ name: control.name, id: control.id, type: control.type, autocomplete: control.autocomplete, placeholder: control.placeholder, label: control.label })));
  const buttons = unique(controls.filter((control) => control.targetType === "button").flatMap((control) => control.visibleText ? [control.visibleText] : []));
  const semanticType = classifyFormSemantic({ actionPath: new URL(action).pathname, formId: attributes.get("id"), formName: attributes.get("name"), fields: fields as FormSemanticSignals["fields"], buttons: buttons as string[] });
  const provenance = { version: READONLY_FORM_EVIDENCE_EXTRACTOR_VERSION, sourceIdentity: input.sourceIdentity, requestedUrl: input.requestedUrl, finalUrl: input.finalUrl, contentHash: input.contentHash };
  const form = compact({ formIndex, method, action, id: safeIdentifier(attributes.get("id")), name: safeIdentifier(attributes.get("name")), semanticType, fields, labels: unique(controls.flatMap((control) => control.label ? [control.label] : [])), buttons, extractor: { ...provenance, factIdentity: digest({ kind: "FORM", formIndex, method, action, semanticType, fields, buttons, provenance }) } });
  return [{ kind: "FORM", url: input.finalUrl, value: form }, ...controls.map((control) => ({ kind: "CONTROL" as const, url: input.finalUrl, value: compact({ ...control, extractor: { ...provenance, factIdentity: digest({ kind: "CONTROL", formIndex, control, provenance }) } }) }))];
}

function controlsFor(body: string, formIndex: number, captcha: Record<string, unknown> | undefined) {
  const labels = labelMap(body);
  return dedupeControls([...body.matchAll(/<input\b([^>]*)>|<textarea\b([^>]*)>([\s\S]*?)<\/textarea\s*>|<select\b([^>]*)>([\s\S]*?)<\/select\s*>|<button\b([^>]*)>([\s\S]*?)<\/button\s*>/giu)].slice(0, 64).flatMap((match, controlIndex) => {
    const tag = match[1] !== undefined ? "input" : match[2] !== undefined ? "textarea" : match[4] !== undefined ? "select" : "button";
    const raw = match[1] ?? match[2] ?? match[4] ?? match[6] ?? ""; const attributes = attrs(raw);
    const type = tag === "input"
      ? (attributes.get("type") ?? "text").toLowerCase()
      : tag === "button"
        ? (attributes.get("type") ?? "submit").toLowerCase()
        : tag;
    if (attributes.has("disabled") || attributes.has("readonly") || (tag === "input" && type === "hidden")) return [];
    const id = safeIdentifier(attributes.get("id")); const name = safeIdentifier(attributes.get("name"));
    const targetType = tag === "button" || ["submit", "button", "image"].includes(type) ? "button" : "field";
    const visibleText = tag === "button" ? safeText(match[7] ?? "") : targetType === "button" ? safeText(attributes.get("value") ?? "") : undefined;
    const label = labels.get(id ?? "") ?? nestedLabel(body, raw, id, name);
    const captchaEvidence = captcha && /captcha|recaptcha|hcaptcha|turnstile/iu.test(`${name ?? ""} ${id ?? ""} ${label ?? ""} ${attributes.get("placeholder") ?? ""}`) ? captcha : undefined;
    return [compact({ formIndex, controlIndex, targetType, tag, type, name, id, autocomplete: safeText(attributes.get("autocomplete") ?? ""), placeholder: safeText(attributes.get("placeholder") ?? ""), label, required: attributes.has("required"), valuePresent: Boolean(attributes.get("value")), cssHint: name ? `[name="${name}"]` : id ? `#${id}` : undefined, visibleText, ...(captchaEvidence ? { captchaEvidence } : {}) })];
  }));
}

/** Extracts only static public CAPTCHA structure; no script runs, DOM actions, or URL fetches occur. */
function captchaSignals(rawHtml: string, input: ReadonlyFormEvidenceExtractorInput) {
  const scriptHosts = hosts(rawHtml, /<script\b([^>]*)>/giu, "src"), iframeHosts = hosts(rawHtml, /<iframe\b([^>]*)>/giu, "src");
  const runtimeResources = unique((input.runtimeCaptchaResources ?? []).filter((resource) => /^[a-z0-9.-]{1,253}$/iu.test(resource.host) && /^\/[A-Za-z0-9._~!$&'()*+,;=:@/%-]{0,512}$/u.test(resource.path) && ["script", "iframe", "image"].includes(resource.resourceType)).map((resource) => ({ host: resource.host.toLowerCase(), path: resource.path, resourceType: resource.resourceType }))).slice(0, 24);
  const siteKeys = unique([...rawHtml.matchAll(/\bdata-sitekey\s*=\s*(?:"([A-Za-z0-9_-]{6,240})"|'([A-Za-z0-9_-]{6,240})'|([A-Za-z0-9_-]{6,240}))/giu)].map((match) => match[1] ?? match[2] ?? match[3] ?? "").filter(Boolean));
  const responseFields = unique([...rawHtml.matchAll(/<input\b([^>]*)>/giu)].flatMap((match) => { const name = attrs(match[1]!).get("name")?.toLowerCase(); return name && ["g-recaptcha-response", "h-captcha-response", "cf-turnstile-response"].includes(name) ? [name] : []; }));
  const text = `${scriptHosts.join(" ")} ${iframeHosts.join(" ")} ${runtimeResources.map((resource) => `${resource.host}${resource.path}`).join(" ")} ${responseFields.join(" ")} ${rawHtml.match(/(?:g-recaptcha|h-captcha|cf-turnstile)/giu)?.join(" ") ?? ""}`.toLowerCase();
  const challengeImages = images(rawHtml, input.finalUrl, input.domain);
  const provider = text.includes("hcaptcha") || text.includes("h-captcha-response") ? "hcaptcha" : text.includes("challenges.cloudflare.com") || text.includes("cf-turnstile") || text.includes("turnstile-response") ? "turnstile" : /recaptcha/iu.test(rawHtml) && (/\brender=/u.test(rawHtml) ? true : Boolean(siteKeys.length && /g-recaptcha|g-recaptcha-response/iu.test(rawHtml))) ? /\brender=/u.test(rawHtml) ? "recaptcha_v3" : "recaptcha_v2" : challengeImages.length ? "image_captcha" : /data-captcha-type\s*=\s*["']custom_captcha/iu.test(rawHtml) ? "custom_captcha" : undefined;
  const signals = compact({ ...(provider ? { provider } : {}), ...(siteKeys.length ? { siteKeys } : {}), ...(scriptHosts.length ? { scriptHosts } : {}), ...(iframeHosts.length ? { iframeHosts } : {}), ...(runtimeResources.length ? { runtimeResources } : {}), ...(challengeImages.length ? { challengeImages } : {}), ...(responseFields.length ? { responseFields } : {}) });
  if (!Object.keys(signals).length) return undefined;
  const provenance = { version: runtimeResources.length ? READONLY_CAPTCHA_RUNTIME_EVIDENCE_EXTRACTOR_VERSION : READONLY_CAPTCHA_STRUCTURAL_EVIDENCE_EXTRACTOR_VERSION, sourceIdentity: input.sourceIdentity, requestedUrl: input.requestedUrl, finalUrl: input.finalUrl, contentHash: input.contentHash };
  return { ...signals, extractor: { ...provenance, signalIdentity: digest({ signals, provenance }) } };
}

function hosts(html: string, tags: RegExp, attribute: string) { return unique([...html.matchAll(tags)].flatMap((match) => { const value = attrs(match[1]!).get(attribute); try { return value ? [new URL(value, "https://invalid.local").hostname.toLowerCase()].filter((host) => host !== "invalid.local") : []; } catch { return []; } })); }
function images(html: string, finalUrl: string, domain: string) { return unique([...html.matchAll(/<img\b([^>]*)>/giu)].flatMap((match) => { const attributes = attrs(match[1]!); const hint = `${attributes.get("id") ?? ""} ${attributes.get("name") ?? ""} ${attributes.get("class") ?? ""} ${attributes.get("alt") ?? ""} ${attributes.get("src") ?? ""}`; const src = attributes.get("src"); try { const url = src ? new URL(src, finalUrl) : null; if (!url || !sameDomainHttpUrl(url.toString(), domain) || !/captcha|challenge|verify|code/iu.test(hint)) return []; return [compact({ host: url.hostname.toLowerCase(), path: url.pathname.slice(0, 512) || "/", ...(positiveInt(attributes.get("width")) ? { width: positiveInt(attributes.get("width")) } : {}), ...(positiveInt(attributes.get("height")) ? { height: positiveInt(attributes.get("height")) } : {}), ...(safeText(attributes.get("alt") ?? "") ? { alt: safeText(attributes.get("alt") ?? "") } : {}) })]; } catch { return []; } })); }

function labelMap(body: string) { return new Map([...body.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label\s*>/giu)].flatMap((match) => { const id = safeIdentifier(attrs(match[1]!).get("for")); const value = safeText(match[2]!); return id && value ? [[id, value] as const] : []; })); }
function nestedLabel(body: string, raw: string, id?: string, name?: string) { const match = [...body.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label\s*>/giu)].find((item) => item[1]!.includes(raw) || Boolean(id && item[1]!.includes(id)) || Boolean(name && item[1]!.includes(name))); return safeText(match?.[1] ?? ""); }
function attrs(raw: string) { const result = new Map<string, string>(); for (const match of raw.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu)) result.set(match[1]!.toLowerCase(), (match[2] ?? match[3] ?? match[4] ?? "").trim()); return result; }
function safeAction(raw: string | undefined, finalUrl: string, domain: string) { try { const action = new URL(raw || finalUrl, finalUrl); if (!sameDomainHttpUrl(action.toString(), domain)) return undefined; action.search = ""; action.hash = ""; return action.toString(); } catch { return undefined; } }
/** Pure bounded semantic decision: explicit intents outrank generic account-field names. */
export function classifyFormSemantic(signals: FormSemanticSignals): FormSemanticType {
  const action = normalized(signals.actionPath), form = normalized(`${signals.formId ?? ""} ${signals.formName ?? ""}`), buttons = normalized(signals.buttons.join(" "));
  const fieldValues = signals.fields.map((field) => normalized(`${field.name ?? ""} ${field.id ?? ""} ${field.label ?? ""} ${field.placeholder ?? ""}`));
  const password = signals.fields.some((field) => field.type?.toLowerCase() === "password" || /password/iu.test(`${field.name ?? ""} ${field.id ?? ""}`));
  const passwordConfirmation = fieldValues.some((value) => /(?:password(?:confirmation|confirm|repeat|again|2|c)|confirmpassword)/iu.test(value));
  const accountField = fieldValues.some((value) => /(?:login|username|user|email|account)/iu.test(value));
  const recovery = /(?:reset|recover|forgot)/iu.test(`${action} ${form} ${buttons}`);
  const register = !recovery && (intent(action, form, buttons, /(?:register|signup|createaccount)/iu) || passwordConfirmation && accountField);
  const login = intent(action, form, buttons, /(?:login|signin)/iu);
  // Bare `submit` in a form id/name is generic plumbing, not placement intent.
  const publicationForm = signals.fields.some(isPlacementContentField)
    && signals.fields.some(isPublicationCompanionField)
    && /(?:publish|submit|post|create|save|continue|go)/iu.test(buttons);
  const placement = /(?:submit|publish|addlisting|createlisting)/iu.test(action)
    || /(?:publish|addlisting|createlisting|listing)/iu.test(form)
    || /(?:publish|submitlisting|addlisting|createlisting)/iu.test(buttons)
    || publicationForm;
  const active = [register && "REGISTER", login && "LOGIN", placement && "PLACEMENT"].filter(Boolean) as FormSemanticType[];
  if (new Set(active).size > 1) return "OTHER";
  if (register) return "REGISTER";
  if (placement) return "PLACEMENT";
  return login || password && accountField ? "LOGIN" : "OTHER";
}
export function isPlacementContentField(field: FormSemanticSignals["fields"][number]) {
  return [field.name, field.id, field.label, field.placeholder].some((value) => /^(?:text|content|body|markdown|description|bio|about|article|(?:note|post|article|page)?content|contenteditable)$/u.test(normalized(value ?? "")));
}
function isPublicationCompanionField(field: FormSemanticSignals["fields"][number]) {
  return [field.name, field.id, field.label, field.placeholder].some((value) => /^(?:(?:note|post|article|page)?title|slug|url|customurl|permalink|metadata|editcode|website|link|name)$/u.test(normalized(value ?? "")));
}
function intent(action: string, form: string, buttons: string, pattern: RegExp) { return pattern.test(action) || pattern.test(form) || pattern.test(buttons); }
function normalized(value: string) { return value.toLowerCase().replace(/[^a-z0-9]+/gu, ""); }
function sameDomainHttpUrl(value: string, domain: string) { try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.hostname.toLowerCase() === domain.toLowerCase(); } catch { return false; } }
function isHtml(value: string | null) { return Boolean(value && /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/iu.test(value)); }
function safeIdentifier(value: string | undefined) { return value && /^[A-Za-z0-9_.:[\]-]{1,120}$/u.test(value) ? value : undefined; }
function positiveInt(value: string | undefined) { const parsed = Number(value); return Number.isInteger(parsed) && parsed > 0 && parsed <= 4096 ? parsed : undefined; }
// Case-sensitive, as in HTML ("&AMP;" is a reference, "&Amp;" is not).
const NAMED_CHARACTER_REFERENCES: Record<string, string> = { amp: "&", AMP: "&", lt: "<", LT: "<", gt: ">", GT: ">", quot: "\"", QUOT: "\"", apos: "'", nbsp: " " };
// Shared with the anonymous HTTP enrichment lane (parsePage), whose labels feed the same candidate label hashes.
export function decodeCharacterReferences(value: string) {
  return value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,6}));/giu, (reference, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED_CHARACTER_REFERENCES[name] ?? reference;
    const code = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : reference;
  });
}
function safeText(value: string) { const text = decodeCharacterReferences(value.replace(/<[^>]+>/gu, " ")).replace(/\s+/gu, " ").trim().slice(0, 240); return text && !/(?:token|cookie|authorization|csrf|secret)\s*[:=]/iu.test(text) && !/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/iu.test(text) ? text : undefined; }
function compact(value: Record<string, unknown>) { return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)); }
function dedupeControls(values: Array<Record<string, unknown>>) { const seen = new Set<string>(); return values.filter((value) => { const { controlIndex: _controlIndex, ...identity } = value; const key = stableSerialize(identity); if (seen.has(key)) return false; seen.add(key); return true; }); }
function unique<T>(values: T[]) { return [...new Map(values.map((value) => [stableSerialize(value), value])).values()]; }
function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
