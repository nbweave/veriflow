import { createHash } from "node:crypto";
import { Parser } from "htmlparser2";
import { ACCOUNT_PROOF_HTML_DIAGNOSTIC_MAX_COUNT, ACCOUNT_PROOF_HTML_FIELD, ACCOUNT_PROOF_HTML_MAX_BYTES, accountProofHtmlFieldAccepts, diagnoseAccountProofHtmlField, type AccountProofHtmlFieldDiagnostic } from "./account-login-proof.js";

/**
 * Root2365 authenticated-identity-discovery/v1 (claude-veriflow-local). ONE admitted login whose only product is a set of
 * VALUE-FREE candidate descriptors for a later, separate, unchanged authenticated-subject-html-field/v1 proof. It never
 * decides authentication, never proves and never confirms. Everything here reads the browser-owned main-frame
 * HTTPResponse body of a GET (htmlparser2), never page JS, the DOM (so never the values our own credential fill left in
 * the page), cookies or echoed form text.
 * - Two separate in-process flags per input field: matchesProofSubject (= authority identity.email, the unchanged proof
 *   subject) and matchesLoginIdentifier (= authority identity.loginIdentifier, information only).
 * - A page is ELIGIBLE only if the unchanged HTML proof observer would accept (path, field) on this exact body: status 200,
 *   text/html UTF-8, no redirect, no query or fragment, the unchanged authority path grammar, no identity value in the path,
 *   not the credential-entry page, and exactly ONE subject-matching field, outside any form with a password input.
 * - Root2374: a password-like input OUTSIDE any form (an unowned credential widget, e.g. an echoed bare login widget) makes
 *   the whole page a credential surface: nothing on it is eligible (coverage cost: such pages are never candidates).
 * - Root2374: the caller's challenge inspection runs after EVERY discovery GET; a challenge stops at once (CHALLENGE_STOP),
 *   no further GET, and no page of a stopped discovery is reported eligible.
 * - No query or fragment is ever stripped into a path; such pages and identity-bearing paths are emitted with path null.
 * - Root2376 (disposition 3aba54d1): a path with ANY whole segment that is all decimal digits, a canonical UUID, hex of 16+
 *   characters, or 24+ [A-Za-z0-9_-] characters with at least one letter and one digit is reported only as
 *   pathLooksLikeIdentifier=true, path null, ineligible. Fixed lexical minimization, not universal identity detection;
 *   numeric/versioned settings paths and benign long mixed ids are accepted coverage cost.
 * - Root3470: value-free response-admission diagnostics (IdentityDiscoveryAdmission/Diagnostics) say which unchanged
 *   admission check failed and whether the bare-root fallback ran; they go only to an optional sink, never to the row,
 *   the fact or any decision.
 * - Root3386 (disposition e80aa02b): a query/fragment-bearing landing is still never re-requested. The ONLY exception is a
 *   canonical HTTPS, credential-free landing at exactly "/", which causes ONE separate GET of the bare origin root (the
 *   original suffix is never sent again: not in the URL, the observer arguments or a referer option). That response gets its
 *   own ordinary LANDING row; "/" itself is never an account path. Every other query/fragment landing stays refused with no GET.
 * - Root3498 M5 (architect-approved policy): the LANDING is never itself a candidate; it only supplies at most three links.
 *   When the LANDING response is a 200, unredirected, same-origin text/html (charset absent or UTF-8) response read before
 *   the deadline, but fails ONLY the body cap or the fatal UTF-8 decode, its anchors (only) are harvested from a non-fatal
 *   decode of at most IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES of the body. The LANDING row keeps its real admission
 *   result (htmlUtf8 false, no fields). Every LINK page rule (selection filters, admission, exactly-one-field eligibility,
 *   the challenge check after every GET) and the proof observer are unchanged.
 */
export const ACCOUNT_IDENTITY_DISCOVERY_SCHEMA = "authenticated-identity-discovery/v1";
export const ACCOUNT_IDENTITY_DISCOVERY_PURPOSE = "IDENTITY_DISCOVERY";
/** Identical to the API authority oracle path grammar (platform-account-proof-authority.ts); not relaxed here. */
export const ACCOUNT_PROOF_PATH = /^\/[a-zA-Z0-9/_-]{1,200}$/;
export const IDENTITY_DISCOVERY_MAX_LINKS = 3;
export const IDENTITY_DISCOVERY_MAX_FIELDS = 8;
export const IDENTITY_DISCOVERY_OUTCOMES = ["CANDIDATES", "NONE", "CHALLENGE_STOP", "LANDING_UNSUPPORTED"] as const;
export type IdentityDiscoveryOutcome = typeof IDENTITY_DISCOVERY_OUTCOMES[number];
export type IdentityDiscoveryField = Readonly<{
  fieldName: string | null; fieldNameAccepted: boolean; matchesProofSubject: boolean; matchesLoginIdentifier: boolean;
  inPasswordForm: boolean; proofObserverAccepts: boolean;
}>;
export type IdentityDiscoveryPage = Readonly<{
  role: "LANDING" | "LINK"; path: string | null; status: number | null; htmlUtf8: boolean; redirected: boolean;
  queryPresent: boolean; hashPresent: boolean; pathAcceptedByAuthority: boolean; pathContainsIdentityValue: boolean;
  credentialEntryPage: boolean; credentialWidgetPresent: boolean; pathLooksLikeIdentifier: boolean; fields: ReadonlyArray<IdentityDiscoveryField>; eligibleField: string | null;
}>;
type Identity = Readonly<{ subject: string; loginIdentifier: string }>;
type Anchor = Readonly<{ href: string; text: string }>;

/** Purpose-bound reference of ONE discovery under ONE admitted LOGIN_SUBMIT. A different prefix and domain from
 * accountLoginProofReference, so a discovery can never be presented as an account proof. */
export function identityDiscoveryReference(proof: any, mutationIntentRef: string) {
  if (proof?.schema !== ACCOUNT_IDENTITY_DISCOVERY_SCHEMA || proof?.purpose !== ACCOUNT_IDENTITY_DISCOVERY_PURPOSE
    || typeof proof.binding !== "string" || !proof.binding || typeof mutationIntentRef !== "string" || !mutationIntentRef) {
    throw new Error("ACCOUNT_IDENTITY_DISCOVERY_REFERENCE_INVALID");
  }
  return `account-identity-discovery:${createHash("sha256").update(JSON.stringify([ACCOUNT_IDENTITY_DISCOVERY_SCHEMA, proof.binding, mutationIntentRef])).digest("hex")}`;
}

/** Same inert containers as the HTML proof observer: their descendants are not live form fields or links. */
const INERT = new Set(["template", "noscript", "iframe", "noembed", "noframes", "plaintext", "xmp", "textarea", "title", "script", "style", "select", "svg", "math"]);
const TEXT_TYPES = new Set(["text", "email"]);

function lower(value: string) { return value.toLowerCase(); }
function containsIdentity(value: string, identity: Identity) {
  const v = lower(value); const subject = lower(identity.subject); const login = lower(identity.loginIdentifier);
  const local = subject.includes("@") ? subject.slice(0, subject.indexOf("@")) : "";
  return (subject && v.includes(subject)) || (login && v.includes(login)) || (local.length >= 3 && v.includes(local));
}

/** Value-free analysis of ONE server-returned HTML body. Anchors are returned for in-process link selection only. */
export function analyzeIdentityDiscoveryHtml(html: string, identity: Identity): { fields: IdentityDiscoveryField[]; eligibleField: string | null; credentialWidgetPresent: boolean; anchors: Anchor[]; proofFieldDiagnostics: AccountProofHtmlFieldDiagnostic[] } {
  const forms: Array<{ password: boolean }> = []; const firstById = new Map<string, number | null>(); let formAmbiguous = false; let hiddenMarkup = false; const inertIds = new Set<string>(); const formStack: number[] = []; const stack: string[] = []; let inert = 0; let unownedPassword = false;
  type Placement = { stackForm: number | null; formAttr: string | undefined };
  const inputs: Array<{ name: string; value: string } & Placement> = []; const passwordInputs: Placement[] = []; const anchors: Anchor[] = [];
  let anchor: { href: string; text: string } | null = null;
  const parser = new Parser({
    onopentag(name, attribs) {
      if (inert === 0) {
        // Root2374 r2 (review): the browser ignores a <form> opened inside an open form (htmlparser2 nests it): ambiguous.
        if (name === "form") { if (formStack.length) formAmbiguous = true; forms.push({ password: false }); formStack.push(forms.length - 1); }
        // Root2374 r2 (review): the HTML id lookup returns the FIRST element with an id; a non-form first match owns nothing.
        if (typeof attribs.id === "string" && !firstById.has(attribs.id)) firstById.set(attribs.id, name === "form" ? forms.length - 1 : null);
        if (name === "input") {
          const type = attribs.type === undefined ? undefined : attribs.type.toLowerCase();
          const placement: Placement = { stackForm: formStack.length ? formStack[formStack.length - 1]! : null, formAttr: typeof attribs.form === "string" ? attribs.form : undefined };
          // Root2374 F2 (+r2): type=password, a password-like name, or a password autocomplete hint. Its owning form (resolved
          // after the body, see below) becomes a password form; with no owning form the whole page is a credential surface.
          const passwordLike = type === "password" || (typeof attribs.name === "string" && /password|passwd/iu.test(attribs.name))
            || (typeof attribs.autocomplete === "string" && /(?:current|new)-password/iu.test(attribs.autocomplete));
          if (passwordLike) passwordInputs.push(placement);
          if ((type === undefined || TEXT_TYPES.has(type)) && typeof attribs.name === "string" && typeof attribs.value === "string") inputs.push({ name: attribs.name, value: attribs.value, ...placement });
        }
        if (name === "a" && typeof attribs.href === "string" && anchors.length < 200) anchor = { href: attribs.href, text: "" };
      } else if (typeof attribs.id === "string") inertIds.add(attribs.id);   // Root2386: an id inside an inert container is not resolved here
      stack.push(name); if (INERT.has(name)) inert++;
    },
    // Root2386: a CDATA section in HTML content is a bogus comment to the browser (it ends at the first '>', so the markup after it,
    // e.g. a first-id element or a bare password input, is real) while htmlparser2 hides everything through ']]>': hidden markup.
    oncomment(value) { if (value.startsWith("[CDATA[")) hiddenMarkup = true; },
    ontext(value) { if (anchor && anchor.text.length < 200) anchor.text += value; },
    onclosetag(name, isImplied) {
      if (name === "a" && anchor) { anchors.push({ href: anchor.href, text: anchor.text.trim().slice(0, 200) }); anchor = null; }
      // Root2374 r2 (review): only a tracked (non-inert) form closes the tracked form. An IMPLIED form close (a nested <form>, a
      // parent or end tag closing an open form) is where the browser's form pointer and this stack can disagree: ambiguous.
      if (name === "form" && inert === 0 && formStack.length) { formStack.pop(); if (isImplied) formAmbiguous = true; }
      const i = stack.lastIndexOf(name); if (i < 0) return;
      for (const closed of stack.splice(i)) if (INERT.has(closed)) inert--;
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true, xmlMode: false, recognizeSelfClosing: false });
  parser.write(html); parser.end();
  // Root2374 r2: HTML form association. A `form` attribute overrides the ancestor form (forward references count, the first
  // form with that id wins); a `form` attribute naming no form leaves the input form-less.
  const owner = (p: Placement) => (p.formAttr !== undefined ? firstById.get(p.formAttr) ?? null : p.stackForm);
  for (const p of passwordInputs) { const o = owner(p); if (o === null) unownedPassword = true; else forms[o]!.password = true; }
  // Root2386: a form attribute naming an id that also occurs inside an inert container cannot be resolved here (the browser's
  // first-id element may be that node, which owns nothing): ambiguous. Coverage cost: such a page with a password-like input.
  if ([...passwordInputs, ...inputs].some((p) => p.formAttr !== undefined && inertIds.has(p.formAttr))) formAmbiguous = true;
  // Root2374 r2 (review): with an ambiguous form structure, any password-like input is treated as an unowned credential widget.
  if (formAmbiguous && passwordInputs.length) unownedPassword = true;
  // Root2386 (parent 2389): hidden markup may itself be a credential widget the parser never saw: veto regardless of passwordInputs.
  if (hiddenMarkup) unownedPassword = true;
  const byName = new Map<string, { subject: boolean; login: boolean; password: boolean }>();
  for (const input of inputs) {
    const subject = input.value === identity.subject; const login = input.value === identity.loginIdentifier;
    if (!subject && !login) continue;
    const prior = byName.get(input.name) ?? { subject: false, login: false, password: false };
    byName.set(input.name, { subject: prior.subject || subject, login: prior.login || login, password: prior.password || (owner(input) !== null && forms[owner(input)!]!.password) });
  }
  const proofFieldDiagnostics: AccountProofHtmlFieldDiagnostic[] = [];
  const fields: IdentityDiscoveryField[] = [...byName.entries()].slice(0, IDENTITY_DISCOVERY_MAX_FIELDS).map(([name, m]) => {
    const accepted = ACCOUNT_PROOF_HTML_FIELD.test(name) && !containsIdentity(name, identity);
    if (accepted && m.subject) proofFieldDiagnostics.push(diagnoseAccountProofHtmlField(html, name, identity.subject));
    return Object.freeze({ fieldName: accepted ? name : null, fieldNameAccepted: accepted, matchesProofSubject: m.subject, matchesLoginIdentifier: m.login,
      inPasswordForm: m.password, proofObserverAccepts: accepted && m.subject && accountProofHtmlFieldAccepts(html, name, identity.subject) });
  });
  const subjectFields = fields.filter((field) => field.matchesProofSubject);
  const only = subjectFields.length === 1 && byName.size <= IDENTITY_DISCOVERY_MAX_FIELDS ? subjectFields[0]! : null;
  const eligibleField = !unownedPassword && only && only.proofObserverAccepts && only.fieldNameAccepted && !only.inPasswordForm ? only.fieldName : null;
  return { fields, eligibleField, credentialWidgetPresent: unownedPassword, anchors, proofFieldDiagnostics };
}

/** At most three actual same-origin landing links that look like account/settings/profile/edit pages. No guessed URL,
 * no query or fragment, no logout/destructive/credential link, no identity-bearing path, no current or entry page.
 * Whole-token path matches are taken before substring or label-only matches; each group stays in document order.
 * Anchor text never promotes a link. */
const ACCOUNT_LINK = /(?:account|settings?|profile|edit)/iu;
const DANGEROUS_LINK = /(?:log[-_ ]?out|sign[-_ ]?out|log[-_ ]?off|delete|remove|deactivat|disable|close|unsubscribe|destroy|revoke|reset|password|unlink)/iu;
const STRONG_LINK_TOKEN = new Set(["account", "accounts", "setting", "settings", "profile", "profiles", "edit"]);
function strongIdentityLink(pathname: string) {
  return decodeSafe(pathname).split("/").some((segment) => segment.split(/[-_.]+/u).some((token) => STRONG_LINK_TOKEN.has(lower(token))));
}
export function selectIdentityDiscoveryLinks(anchors: ReadonlyArray<Anchor>, pageUrl: string, origin: string, entryPath: string, identity: Identity) {
  const current = new URL(pageUrl).pathname; const strong: string[] = []; const weak: string[] = []; const seen = new Set<string>();
  for (const anchor of anchors) {
    if (anchor.href.includes("?") || anchor.href.includes("#")) continue;
    let url: URL; try { url = new URL(anchor.href, pageUrl); } catch { continue; }
    const signal = `${decodeSafe(url.pathname)} ${anchor.text}`;
    if (url.protocol !== "https:" || url.origin !== origin || url.search || url.hash || url.username || url.password
      || url.pathname === current || url.pathname === entryPath || !ACCOUNT_LINK.test(signal) || DANGEROUS_LINK.test(signal)
      || containsIdentity(decodeSafe(url.pathname), identity) || seen.has(url.href)) continue;
    seen.add(url.href);
    (strongIdentityLink(url.pathname) ? strong : weak).push(url.href);
  }
  return [...strong, ...weak].slice(0, IDENTITY_DISCOVERY_MAX_LINKS);
}
function decodeSafe(value: string) { try { return decodeURIComponent(value); } catch { return value; } }

/** Root2376 fixed predicate over whole (decoded) path segments; one match suppresses the path. */
export function pathLooksLikeIdentifier(path: string) {
  return path.split("/").filter(Boolean).map(decodeSafe).some((segment) => /^[0-9]+$/u.test(segment)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(segment)
    || /^[0-9a-f]{16,}$/iu.test(segment)
    || segment.length >= 24 && /^[A-Za-z0-9_-]+$/u.test(segment) && /[A-Za-z]/u.test(segment) && /[0-9]/u.test(segment));
}
function pathAccepted(path: string) {
  return ACCOUNT_PROOF_PATH.test(path) && !path.includes("//") && !path.split("/").some((part) => part === "." || part === "..");
}

/**
 * Root3470 value-free response-admission diagnostics. INTERNAL: never part of the typed page row or the fact, never an
 * input of any decision (proof, eligibility, links, outcome). Per discovery GET it records how far the unchanged admission
 * got and which of its checks failed, in the normative order C1 content type, C2 charset, C3 body above
 * ACCOUNT_PROOF_HTML_MAX_BYTES, C4 claim deadline reached at body read, C5 fatal UTF-8 decode. C1-C4 are pure predicates on
 * values the observer already holds (reported once the body was read). Closed classes, booleans and one byte count only:
 * never a header value, charset name, body byte, URL, query or identity.
 * Root3498 M7 (schema v2): utf8Valid is reported whenever the body was read, also when an earlier check failed. When C1-C4
 * pass it is exactly the normative C5 decode; otherwise it is a diagnostic-only fatal decode of the whole body, or of its
 * first IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES (streaming, so a sequence cut at that bound is not counted invalid),
 * named by utf8Scope. anchorsOnlyHarvest says whether the M5 LANDING anchors-only harvest was used.
 * Root3498 F-GET (schema v3): a discovery GET whose navigation throws (goto timeout, network or navigation error) is the
 * typed NAVIGATION_FAILED row, and one whose header/body read throws after the navigation is BODY_READ_FAILED, each with a
 * closed getFailureClass (TIMEOUT, NAVIGATION_ERROR, OTHER); linksSelected is how many links were selected from the landing
 * (null when no selection ran), so a link never requested (deadline) is visible as linksSelected > LINK rows.
 */
export const IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA_V6 = "identity-discovery-admission-diagnostics/v6";
export const IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA = "identity-discovery-admission-diagnostics/v7";
export const IDENTITY_DISCOVERY_GET_MAX_MS = Object.freeze({ LANDING: 15_000, LINK: 25_000 });
export const IDENTITY_DISCOVERY_GET_MIN_MS = 3_000;
export const IDENTITY_DISCOVERY_RESULT_RESERVE_MS = 8_000;
export const IDENTITY_DISCOVERY_DIAGNOSTIC_MAX_MS = 120_000;
export const IDENTITY_DISCOVERY_GET_FAILURE_CLASSES = ["TIMEOUT", "NAVIGATION_ERROR", "OTHER"] as const;
export type IdentityDiscoveryGetFailureClass = typeof IDENTITY_DISCOVERY_GET_FAILURE_CLASSES[number];
/** Root3498 M5/M7: the most body bytes ever decoded for the LANDING anchors-only harvest or the UTF-8 diagnostic. */
export const IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES = 2 * 1024 * 1024;
export const IDENTITY_DISCOVERY_UTF8_SCOPES = ["WHOLE_BODY", "FIRST_2_MIB"] as const;
export const IDENTITY_DISCOVERY_ADMISSION_RESULTS = ["ADMITTED", "CONTENT_TYPE", "CHARSET", "BODY_OVER_CAP", "DEADLINE_AT_BODY", "UTF8_INVALID",
  "NOT_REQUESTED_DEADLINE", "NO_RESPONSE", "DEADLINE_AFTER_RESPONSE", "SERVICE_WORKER", "OFF_ORIGIN", "OBSERVATION_FAILED",
  "NAVIGATION_FAILED", "BODY_READ_FAILED"] as const;
export const IDENTITY_DISCOVERY_CONTENT_TYPE_CLASSES = ["ABSENT", "TEXT_HTML", "XHTML", "OTHER"] as const;
export const IDENTITY_DISCOVERY_CHARSET_CLASSES = ["ABSENT", "UTF8", "OTHER"] as const;
/** How the LANDING GET target was chosen: the landing itself, the Root3386 bare-root fallback, or no GET at all. */
export const IDENTITY_DISCOVERY_LANDING_ROUTES = ["DIRECT", "BARE_ROOT_FALLBACK", "REFUSED_QUERY_OR_HASH", "OFF_ORIGIN", "UNPARSEABLE"] as const;
export type IdentityDiscoveryAdmission = Readonly<{
  role: "LANDING" | "LINK"; result: typeof IDENTITY_DISCOVERY_ADMISSION_RESULTS[number];
  contentTypeAccepted: boolean | null; contentTypeClass: typeof IDENTITY_DISCOVERY_CONTENT_TYPE_CLASSES[number] | null;
  charsetAccepted: boolean | null; charsetClass: typeof IDENTITY_DISCOVERY_CHARSET_CLASSES[number] | null;
  bodyBytes: number | null; bodyWithinCap: boolean | null; beforeDeadlineAtBody: boolean | null; utf8Valid: boolean | null;
  utf8Scope: typeof IDENTITY_DISCOVERY_UTF8_SCOPES[number] | null; anchorsOnlyHarvest: boolean;
  getFailureClass: IdentityDiscoveryGetFailureClass | null;
  timeoutMs: number | null; elapsedMs: number; responseCommitted: boolean;
  proofFieldDiagnostics: ReadonlyArray<AccountProofHtmlFieldDiagnostic> | null;
}>;
export type IdentityDiscoveryDiagnostics = Readonly<{
  schema: typeof IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA | typeof IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA_V6;
  remainingMsAtStart: number;
  landing: Readonly<{ route: typeof IDENTITY_DISCOVERY_LANDING_ROUTES[number]; queryPresent: boolean | null; hashPresent: boolean | null }>;
  pages: ReadonlyArray<IdentityDiscoveryAdmission>;
  linksSelected: number | null;
  outcome: IdentityDiscoveryOutcome | null;
}>;
const MAX_DIAGNOSTIC_BODY_BYTES = 2 ** 31 - 1;
function admissionOf(role: "LANDING" | "LINK", result: IdentityDiscoveryAdmission["result"], over: Partial<IdentityDiscoveryAdmission> = {}): IdentityDiscoveryAdmission {
  return Object.freeze({ role, result, contentTypeAccepted: null, contentTypeClass: null, charsetAccepted: null, charsetClass: null,
    bodyBytes: null, bodyWithinCap: null, beforeDeadlineAtBody: null, utf8Valid: null, utf8Scope: null, anchorsOnlyHarvest: false,
    getFailureClass: null, timeoutMs: null, elapsedMs: 0, responseCommitted: false, proofFieldDiagnostics: null, ...over });
}

/**
 * Root3498 F-GET: an error that means the page, its context or the browser is gone. It still propagates (unchanged): there is
 * no page left to observe or report on. Every other discovery GET error becomes a typed row.
 */
export function identityDiscoveryPageGone(error: unknown, page: any) {
  try { if (typeof page?.isClosed === "function" && page.isClosed() === true) return true; } catch { /* fall through to the text */ }
  const text = error instanceof Error ? `${error.name} ${error.message}` : "";
  return /Target page, context or browser has been closed|Target closed|Browser has been closed|Browser closed|page has been closed|context has been closed|Navigation failed because page was closed|frame (?:got|was) detached/iu.test(text);
}
/** Root3498 F-GET: closed failure class of a discovery GET error (the error text itself is never kept). */
export function identityDiscoveryGetFailureClass(error: unknown): IdentityDiscoveryGetFailureClass {
  if (!(error instanceof Error)) return "OTHER";
  if (error.name === "TimeoutError" || /\bTimeout \d+ms exceeded/u.test(error.message)) return "TIMEOUT";
  if (/net::ERR_[A-Z0-9_]+|NS_ERROR_[A-Z0-9_]+|navigation|interrupted/iu.test(error.message)) return "NAVIGATION_ERROR";
  return "OTHER";
}

/** Root3498 M7: diagnostic-only fatal UTF-8 check of a body prefix (never a decision input, never the normative C5). */
function utf8ValidPrefix(bytes: Uint8Array, truncated: boolean) {
  try { new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated }); return true; } catch { return false; }
}

/** ONE GET of an actual URL in the current page, under withPage's existing navigation/request guards and the claim deadline.
 * Root3470: also returns the value-free admission facts of this GET (decisions unchanged; see IdentityDiscoveryAdmission). */
export async function observeIdentityDiscoveryPage(page: any, url: string, ctx: Readonly<{ origin: string; identity: Identity; entryPath: string; deadline: number; role: "LANDING" | "LINK" }>): Promise<{ page: IdentityDiscoveryPage; anchors: Anchor[]; admission: IdentityDiscoveryAdmission; anchorsOnly: boolean }> {
  const empty = (over: Partial<IdentityDiscoveryPage>): IdentityDiscoveryPage => Object.freeze({ role: ctx.role, path: null, status: null, htmlUtf8: false, redirected: false,
    queryPresent: false, hashPresent: false, pathAcceptedByAuthority: false, pathContainsIdentityValue: false, credentialEntryPage: false, credentialWidgetPresent: false, pathLooksLikeIdentifier: false, fields: [], eligibleField: null, ...over });
  const startedAt = Date.now();
  const remaining = ctx.deadline - startedAt;
  if (remaining < IDENTITY_DISCOVERY_GET_MIN_MS) return { page: empty({}), anchors: [], admission: admissionOf(ctx.role, "NOT_REQUESTED_DEADLINE"), anchorsOnly: false };
  const timeoutMs = Math.min(IDENTITY_DISCOVERY_GET_MAX_MS[ctx.role], Math.trunc(remaining));
  let responseCommitted = false;
  const onResponse = (res: any) => {
    try {
      const req = typeof res?.request === "function" ? res.request() : null;
      if (req && typeof req.isNavigationRequest === "function" && req.isNavigationRequest() !== true) return;
      if (typeof page?.mainFrame === "function" && typeof res?.frame === "function" && res.frame() !== page.mainFrame()) return;
      responseCommitted = true;
    } catch { /* swallowed */ }
  };
  try { if (typeof page?.on === "function") page.on("response", onResponse); } catch { /* swallowed */ }
  const admit = (result: IdentityDiscoveryAdmission["result"], over: Partial<IdentityDiscoveryAdmission> = {}) =>
    admissionOf(ctx.role, result, { timeoutMs, elapsedMs: Math.max(0, Math.min(IDENTITY_DISCOVERY_DIAGNOSTIC_MAX_MS, Math.trunc(Date.now() - startedAt))), responseCommitted, ...over });
  // Root3498 F-GET: a navigation that throws is a typed row (the caller runs no challenge check for it: no page was loaded);
  // a header/body read that throws after the navigation is a typed row whose page IS checked. A gone page/context propagates.
  const failed = (result: "NAVIGATION_FAILED" | "BODY_READ_FAILED", error: unknown) => {
    if (identityDiscoveryPageGone(error, page)) throw error;
    return { page: empty({}), anchors: [], admission: admit(result, { getFailureClass: identityDiscoveryGetFailureClass(error) }), anchorsOnly: false };
  };
  let response: any; let gotoError: unknown; let gotoFailed = false;
  try { response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs }); }
  catch (error) { gotoError = error; gotoFailed = true; }
  finally {
    try {
      if (typeof page?.off === "function") page.off("response", onResponse);
      else if (typeof page?.removeListener === "function") page.removeListener("response", onResponse);
    } catch { /* swallowed */ }
  }
  if (gotoFailed) return failed("NAVIGATION_FAILED", gotoError);
  if (response) responseCommitted = true;
  // The same short-circuit order as before (no response, then the deadline, then a service-worker response), now named.
  const unusable = !response ? "NO_RESPONSE" : Date.now() >= ctx.deadline ? "DEADLINE_AFTER_RESPONSE" : response.fromServiceWorker() ? "SERVICE_WORKER" : null;
  if (unusable !== null) return { page: empty({}), anchors: [], admission: admit(unusable), anchorsOnly: false };
  const finalUrl = new URL(page.url());
  const redirected = response.url() !== url || response.request().url() !== url || page.url() !== url || response.request().redirectedFrom() !== null;
  if (finalUrl.origin !== ctx.origin) return { page: empty({ redirected: true, status: response.status() }), anchors: [], admission: admit("OFF_ORIGIN"), anchorsOnly: false };
  const queryPresent = finalUrl.search !== "" || url.includes("?"); const hashPresent = finalUrl.hash !== "" || url.includes("#");
  const containsValue = containsIdentity(decodeSafe(finalUrl.pathname), ctx.identity);
  const accepted = pathAccepted(finalUrl.pathname);
  const status = response.status();
  // Root3498 F-GET: a header/body read that throws after the navigation is a typed row; the page itself is then checked.
  let headers: Record<string, string>; let body: any;
  try { headers = await response.allHeaders(); body = await response.body(); }
  catch (error) { return failed("BODY_READ_FAILED", error); }
  const type = headers["content-type"] ?? "";
  const charset = /;\s*charset\s*=\s*"?([^";\s]+)/iu.exec(type)?.[1];
  // The unchanged admission, with each predicate evaluated once and kept for the diagnostics (C1-C4 are pure on held values).
  const contentTypeAccepted = /^text\/html(?:\s*;|$)/iu.test(type);
  const charsetAccepted = !charset || /^utf-?8$/iu.test(charset);
  const htmlType = contentTypeAccepted && charsetAccepted;
  const bodyWithinCap = body.length <= ACCOUNT_PROOF_HTML_MAX_BYTES;
  const beforeDeadlineAtBody = Date.now() < ctx.deadline;
  let text: string | null = null; let normativeUtf8: boolean | null = null;
  if (htmlType && bodyWithinCap && beforeDeadlineAtBody) {
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(body); normativeUtf8 = true; } catch { text = null; normativeUtf8 = false; }
  }
  // Root3498 M5/M7: at most IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES of the body are ever decoded beyond the normative path.
  const truncated = body.length > IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES;
  const boundedBody: Uint8Array = truncated ? body.subarray(0, IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES) : body;
  const utf8Valid = normativeUtf8 !== null ? normativeUtf8 : utf8ValidPrefix(boundedBody, truncated);   // diagnostics only
  // M5: LANDING only, and only when C1, C2 and C4 held and C3 or C5 alone failed, on a 200 unredirected response.
  const anchorsOnlyHarvest = ctx.role === "LANDING" && text === null && htmlType && beforeDeadlineAtBody && (!bodyWithinCap || normativeUtf8 === false)
    && status === 200 && !redirected;
  const typeText = String(type);   // diagnostics only (the normative regexes above are unchanged)
  const media = typeText.split(";")[0]!.trim().toLowerCase();
  const analysis = text === null ? { fields: [], eligibleField: null, credentialWidgetPresent: false, anchors: [], proofFieldDiagnostics: [] as AccountProofHtmlFieldDiagnostic[] } : analyzeIdentityDiscoveryHtml(text, ctx.identity);
  const admission = admit(
    !contentTypeAccepted ? "CONTENT_TYPE" : !charsetAccepted ? "CHARSET" : !bodyWithinCap ? "BODY_OVER_CAP" : !beforeDeadlineAtBody ? "DEADLINE_AT_BODY" : normativeUtf8 === false ? "UTF8_INVALID" : "ADMITTED",
    { contentTypeAccepted, contentTypeClass: typeText.trim() === "" ? "ABSENT" : media === "text/html" ? "TEXT_HTML" : media === "application/xhtml+xml" ? "XHTML" : "OTHER",
      charsetAccepted, charsetClass: charset === undefined ? "ABSENT" : /^utf-?8$/iu.test(charset) ? "UTF8" : "OTHER",
      bodyBytes: Math.min(body.length, MAX_DIAGNOSTIC_BODY_BYTES), bodyWithinCap, beforeDeadlineAtBody, utf8Valid,
      utf8Scope: truncated ? "FIRST_2_MIB" : "WHOLE_BODY", anchorsOnlyHarvest,
      proofFieldDiagnostics: text === null ? null : Object.freeze(analysis.proofFieldDiagnostics.map((d) => Object.freeze({ ...d }))) });
  // M5: anchors only, through the same analyzer (same inert-container and anchor-count rules); its fields are discarded here
  // and the row below is built from the normative `analysis`, so nothing of this decode reaches the row or any eligibility.
  const anchors = anchorsOnlyHarvest ? analyzeIdentityDiscoveryHtml(new TextDecoder("utf-8").decode(boundedBody), ctx.identity).anchors : analysis.anchors;
  const credentialEntryPage = finalUrl.pathname === ctx.entryPath;
  const looksLikeIdentifier = pathLooksLikeIdentifier(finalUrl.pathname);
  const emitPath = !queryPresent && !hashPresent && accepted && !containsValue && !looksLikeIdentifier;
  const eligible = status === 200 && text !== null && !redirected && emitPath && !credentialEntryPage && !analysis.credentialWidgetPresent && analysis.eligibleField !== null;
  return {
    page: Object.freeze({ role: ctx.role, path: emitPath ? finalUrl.pathname : null, status, htmlUtf8: text !== null, redirected, queryPresent, hashPresent,
      pathAcceptedByAuthority: accepted, pathContainsIdentityValue: containsValue, credentialEntryPage, credentialWidgetPresent: analysis.credentialWidgetPresent, pathLooksLikeIdentifier: looksLikeIdentifier, fields: analysis.fields,
      eligibleField: eligible ? analysis.eligibleField : null }),
    anchors,
    admission,
    anchorsOnly: anchorsOnlyHarvest,
  };
}

/** Root3386: the bare origin root for an HTTPS, credential-free landing at exactly "/"; null for every other landing. The
 * caller has already required the canonical origin and a query or fragment. Built from the origin alone, so no part of the
 * original suffix (or userinfo) can reach it. */
function bareRootFallback(landing: URL): string | null {
  if (landing.protocol !== "https:" || landing.username !== "" || landing.password !== "" || landing.pathname !== "/") return null;
  return `${landing.origin}/`;
}

/** The whole bounded discovery after the ONE login submit: the landing page plus at most three of its actual links.
 * Root3470: an optional ctx.diagnostics sink receives the value-free IdentityDiscoveryDiagnostics once (also when a discovery
 * GET or read throws; not for the two argument checks above it); a sink error or rejected promise is swallowed, and nothing
 * in the result or any decision depends on it. */
export async function observeIdentityDiscovery(page: any, proof: any, ctx: Readonly<{ entryPath: string; deadline: number; challenge: (page: any) => Promise<boolean>; diagnostics?: (facts: IdentityDiscoveryDiagnostics) => void }>): Promise<{ outcome: IdentityDiscoveryOutcome; pages: IdentityDiscoveryPage[] }> {
  if (typeof ctx.challenge !== "function") throw new Error("ACCOUNT_IDENTITY_DISCOVERY_CHALLENGE_CHECK_REQUIRED");
  const stopped = (pages: IdentityDiscoveryPage[]) => ({ outcome: "CHALLENGE_STOP" as const,
    pages: pages.map((p) => (p.eligibleField === null ? p : Object.freeze({ ...p, eligibleField: null }))) });
  const identity = { subject: proof.subject, loginIdentifier: proof.loginIdentifier };
  if (typeof identity.subject !== "string" || !identity.subject || typeof identity.loginIdentifier !== "string" || !identity.loginIdentifier
    || typeof proof.origin !== "string") throw new Error("ACCOUNT_IDENTITY_DISCOVERY_SCOPE_INVALID");
  const remainingMsAtStart = Math.max(0, Math.min(IDENTITY_DISCOVERY_DIAGNOSTIC_MAX_MS, Math.trunc(ctx.deadline - Date.now())));
  const facts: { route: IdentityDiscoveryDiagnostics["landing"]["route"]; queryPresent: boolean | null; hashPresent: boolean | null; pages: IdentityDiscoveryAdmission[]; linksSelected: number | null; outcome: IdentityDiscoveryOutcome | null } =
    { route: "UNPARSEABLE", queryPresent: null, hashPresent: null, pages: [], linksSelected: null, outcome: null };
  // Root3498 F-GET: the challenge check runs after every GET exactly as before, except after a NAVIGATION_FAILED or NOT_REQUESTED_DEADLINE one (no page
  // was loaded by it); the next GET (if any) is still made and checked, so no link is skipped because another failed.
  const checked = async (observed: { admission: IdentityDiscoveryAdmission }) => observed.admission.result !== "NAVIGATION_FAILED" && observed.admission.result !== "NOT_REQUESTED_DEADLINE" && await ctx.challenge(page);
  const done = <T extends { outcome: IdentityDiscoveryOutcome }>(result: T): T => { facts.outcome = result.outcome; return result; };
  const observe = async (url: string, role: "LANDING" | "LINK") => {
    const slot = facts.pages.push(admissionOf(role, "OBSERVATION_FAILED")) - 1;   // replaced unless the GET/read throws
    const observed = await observeIdentityDiscoveryPage(page, url, { origin: proof.origin, identity, entryPath: ctx.entryPath, deadline: ctx.deadline, role });
    facts.pages[slot] = observed.admission;
    return observed;
  };
  try {
    let landing: URL;
    try { landing = new URL(page.url()); } catch { return done({ outcome: "LANDING_UNSUPPORTED", pages: [] }); }
    facts.queryPresent = landing.search !== ""; facts.hashPresent = landing.hash !== "";
    if (landing.origin !== proof.origin) { facts.route = "OFF_ORIGIN"; return done({ outcome: "LANDING_UNSUPPORTED", pages: [] }); }
    let target = landing.href; facts.route = "DIRECT";
    if (landing.search || landing.hash) {
      const root = bareRootFallback(landing);
      // No re-GET of a query/fragment-bearing post-login URL (it may carry a one-time token); recorded value-free.
      if (root === null) {
        facts.route = "REFUSED_QUERY_OR_HASH";
        return done({ outcome: "LANDING_UNSUPPORTED", pages: [Object.freeze({ role: "LANDING", path: null, status: null, htmlUtf8: false, redirected: false,
          queryPresent: landing.search !== "", hashPresent: landing.hash !== "", pathAcceptedByAuthority: pathAccepted(landing.pathname),
          pathContainsIdentityValue: containsIdentity(decodeSafe(landing.pathname), identity), credentialEntryPage: landing.pathname === ctx.entryPath, credentialWidgetPresent: false, pathLooksLikeIdentifier: pathLooksLikeIdentifier(landing.pathname), fields: [], eligibleField: null })] });
      }
      // Root3386: the bare root instead. No marker of the query page is kept here: the LANDING row below is the new response's own.
      target = root; facts.route = "BARE_ROOT_FALLBACK";
    }
    const first = await observe(target, "LANDING");
    const pages: IdentityDiscoveryPage[] = [first.page];
    if (await checked(first)) return done(stopped(pages));   // F1: after the landing GET
    // Root3498 M5: an admitted landing, or an anchors-only harvested one (LANDING only; see observeIdentityDiscoveryPage).
    const links = (first.page.htmlUtf8 || first.anchorsOnly) && !first.page.redirected ? selectIdentityDiscoveryLinks(first.anchors, target, proof.origin, ctx.entryPath, identity) : [];
    facts.linksSelected = links.length;
    for (const link of links) {
      if (Date.now() >= ctx.deadline) break;   // unchanged; visible as linksSelected > LINK rows
      const observed = await observe(link, "LINK");
      pages.push(observed.page);
      if (await checked(observed)) return done(stopped(pages));   // F1: after EVERY linked GET; no further GET
    }
    return done({ outcome: pages.some((p) => p.eligibleField !== null) ? "CANDIDATES" : "NONE", pages });
  } finally {
    if (typeof ctx.diagnostics === "function") {
      try {
        const pending: unknown = ctx.diagnostics(Object.freeze({ schema: IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA,
          remainingMsAtStart,
          landing: Object.freeze({ route: facts.route, queryPresent: facts.queryPresent, hashPresent: facts.hashPresent }),
          pages: Object.freeze([...facts.pages]), linksSelected: facts.linksSelected, outcome: facts.outcome }));
        if (pending && typeof (pending as { then?: unknown }).then === "function") (pending as Promise<unknown>).then(undefined, () => undefined);
      } catch { /* diagnostics never affect the discovery */ }
    }
  }
}

/** Root3470 closed validator of IdentityDiscoveryDiagnostics (the worker checks it before keeping it in a private bundle). */
export function validateIdentityDiscoveryDiagnostics(value: unknown): boolean {
  const keysOf = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort().join(",") : null);
  const nullableBool = (v: unknown) => v === null || typeof v === "boolean";
  if (keysOf(value) !== "landing,linksSelected,outcome,pages,remainingMsAtStart,schema") return false;
  const d = value as IdentityDiscoveryDiagnostics;
  if ((d.schema !== IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA && d.schema !== IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA_V6) || !(d.outcome === null || IDENTITY_DISCOVERY_OUTCOMES.includes(d.outcome))
    || !Number.isSafeInteger(d.remainingMsAtStart) || d.remainingMsAtStart < 0 || d.remainingMsAtStart > IDENTITY_DISCOVERY_DIAGNOSTIC_MAX_MS) return false;
  if (keysOf(d.landing) !== "hashPresent,queryPresent,route" || !IDENTITY_DISCOVERY_LANDING_ROUTES.includes(d.landing.route)
    || !nullableBool(d.landing.queryPresent) || !nullableBool(d.landing.hashPresent)) return false;
  if (!Array.isArray(d.pages) || d.pages.length > 1 + IDENTITY_DISCOVERY_MAX_LINKS) return false;
  // Route consistency (what the producer can emit): no GET without a parsed canonical landing; the query/hash flags exist once parsed.
  const { route, queryPresent, hashPresent } = d.landing;
  if (route === "UNPARSEABLE" ? queryPresent !== null || hashPresent !== null : typeof queryPresent !== "boolean" || typeof hashPresent !== "boolean") return false;
  if (["UNPARSEABLE", "OFF_ORIGIN", "REFUSED_QUERY_OR_HASH"].includes(route) && (d.pages.length !== 0 || !(d.outcome === null || d.outcome === "LANDING_UNSUPPORTED"))) return false;
  if (route === "DIRECT" && (queryPresent || hashPresent)) return false;
  if ((route === "BARE_ROOT_FALLBACK" || route === "REFUSED_QUERY_OR_HASH") && !queryPresent && !hashPresent) return false;
  if (d.outcome === "CANDIDATES" && !d.pages.some((p) => p?.result === "ADMITTED")) return false;
  // Root3498 F-GET: links selected from the landing (null when no selection ran: no landing GET, a landing stop or a throw).
  if (d.linksSelected === null ? d.pages.length > 1
    : !Number.isSafeInteger(d.linksSelected) || d.linksSelected < 0 || d.linksSelected > IDENTITY_DISCOVERY_MAX_LINKS || d.pages.length < 1 || d.pages.length - 1 > d.linksSelected) return false;
  for (const [index, p] of d.pages.entries()) {
    if (keysOf(p) !== "anchorsOnlyHarvest,beforeDeadlineAtBody,bodyBytes,bodyWithinCap,charsetAccepted,charsetClass,contentTypeAccepted,contentTypeClass,elapsedMs,getFailureClass,proofFieldDiagnostics,responseCommitted,result,role,timeoutMs,utf8Scope,utf8Valid"
      || p.role !== (index === 0 ? "LANDING" : "LINK") || !IDENTITY_DISCOVERY_ADMISSION_RESULTS.includes(p.result) || typeof p.anchorsOnlyHarvest !== "boolean") return false;
    if (!Number.isSafeInteger(p.elapsedMs) || p.elapsedMs < 0 || p.elapsedMs > IDENTITY_DISCOVERY_DIAGNOSTIC_MAX_MS || typeof p.responseCommitted !== "boolean") return false;
    const unstarted = p.result === "NOT_REQUESTED_DEADLINE" || p.result === "OBSERVATION_FAILED";
    if (unstarted ? p.timeoutMs !== null || p.responseCommitted !== false
      : !Number.isSafeInteger(p.timeoutMs) || (p.timeoutMs as number) < IDENTITY_DISCOVERY_GET_MIN_MS || (p.timeoutMs as number) > IDENTITY_DISCOVERY_GET_MAX_MS[p.role as "LANDING" | "LINK"]) return false;
    if (!unstarted && p.result !== "NAVIGATION_FAILED" && p.result !== "NO_RESPONSE" && p.responseCommitted !== true) return false;
    // Root3498 F-GET: a failure class exactly on the two typed GET-failure results.
    if (p.result === "NAVIGATION_FAILED" || p.result === "BODY_READ_FAILED" ? !IDENTITY_DISCOVERY_GET_FAILURE_CLASSES.includes(p.getFailureClass as never) : p.getFailureClass !== null) return false;
    if (p.result !== "ADMITTED" && p.proofFieldDiagnostics !== null) return false;
    const checks = [p.contentTypeAccepted, p.charsetAccepted, p.bodyWithinCap, p.beforeDeadlineAtBody];
    const bodyRead = ["ADMITTED", "CONTENT_TYPE", "CHARSET", "BODY_OVER_CAP", "DEADLINE_AT_BODY", "UTF8_INVALID"].includes(p.result);
    if (!bodyRead) {
      if (![...checks, p.utf8Valid, p.utf8Scope, p.contentTypeClass, p.charsetClass, p.bodyBytes].every((v) => v === null) || p.anchorsOnlyHarvest) return false;
      continue;
    }
    if (!checks.every((v) => typeof v === "boolean") || !IDENTITY_DISCOVERY_CONTENT_TYPE_CLASSES.includes(p.contentTypeClass as never)
      || !IDENTITY_DISCOVERY_CHARSET_CLASSES.includes(p.charsetClass as never) || !Number.isSafeInteger(p.bodyBytes) || (p.bodyBytes as number) < 0
      || (p.bodyBytes as number) > MAX_DIAGNOSTIC_BODY_BYTES || p.bodyWithinCap !== ((p.bodyBytes as number) <= ACCOUNT_PROOF_HTML_MAX_BYTES)
      || p.charsetAccepted !== (p.charsetClass !== "OTHER") || (p.contentTypeAccepted && p.contentTypeClass !== "TEXT_HTML")) return false;
    // Root3498 M7: the UTF-8 fact exists whenever the body was read; its scope follows the byte count.
    if (typeof p.utf8Valid !== "boolean" || p.utf8Scope !== ((p.bodyBytes as number) <= IDENTITY_DISCOVERY_LANDING_ANCHOR_MAX_BYTES ? "WHOLE_BODY" : "FIRST_2_MIB")) return false;
    const expected = !p.contentTypeAccepted ? "CONTENT_TYPE" : !p.charsetAccepted ? "CHARSET" : !p.bodyWithinCap ? "BODY_OVER_CAP"
      : !p.beforeDeadlineAtBody ? "DEADLINE_AT_BODY" : p.utf8Valid === false ? "UTF8_INVALID" : "ADMITTED";
    if (p.result !== expected) return false;
    // Root3498 M5: only the LANDING, only after C3 or C5 alone failed (C1, C2 and C4 held).
    if (p.anchorsOnlyHarvest && (index !== 0 || !(p.result === "BODY_OVER_CAP" || p.result === "UTF8_INVALID")
      || !p.contentTypeAccepted || !p.charsetAccepted || !p.beforeDeadlineAtBody)) return false;
    if (p.result === "ADMITTED") {
      if (!Array.isArray(p.proofFieldDiagnostics) || p.proofFieldDiagnostics.length > IDENTITY_DISCOVERY_MAX_FIELDS) return false;
      for (const fd of p.proofFieldDiagnostics) {
        if (keysOf(fd) !== "accepted,attributeCountInvalidCount,bangCommentEnd,commentInDivergentContainer,duplicateNameAttribute,elementCount,fieldInBrowserRawText,inertElementCount,matchingLiveInputCount,nonInputCount,otherNamedSubjectValueCount,otherNamedValueCount,plaintextOrFrameset,rawNameHitCount,rawNameHitsInBrowserRawText,rawNameHitsOutsideElements,rawNameOutsideField,scriptDoubleEscape,unsupportedTypeCount") return false;
        const counts = [fd.elementCount, fd.matchingLiveInputCount, fd.inertElementCount, fd.nonInputCount, fd.unsupportedTypeCount, fd.attributeCountInvalidCount, fd.rawNameHitCount, fd.otherNamedValueCount, fd.otherNamedSubjectValueCount, fd.rawNameHitsOutsideElements, fd.rawNameHitsInBrowserRawText];
        if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= ACCOUNT_PROOF_HTML_DIAGNOSTIC_MAX_COUNT)) return false;
        if (fd.rawNameHitsInBrowserRawText > fd.rawNameHitsOutsideElements) return false;
        if (fd.elementCount < 1 || [fd.matchingLiveInputCount, fd.inertElementCount, fd.nonInputCount, fd.unsupportedTypeCount, fd.attributeCountInvalidCount].some((n) => n > fd.elementCount)) return false;
        if (![fd.accepted, fd.duplicateNameAttribute, fd.commentInDivergentContainer, fd.plaintextOrFrameset, fd.bangCommentEnd, fd.scriptDoubleEscape].every((v) => typeof v === "boolean")) return false;
        const v6 = d.schema === IDENTITY_DISCOVERY_DIAGNOSTICS_SCHEMA_V6;
        if (v6) {
          if (fd.elementCount === 1
            ? typeof fd.rawNameOutsideField !== "boolean" || typeof fd.fieldInBrowserRawText !== "boolean" || (fd.rawNameHitCount !== 1 && fd.rawNameOutsideField !== true)
            : fd.rawNameOutsideField !== null || fd.fieldInBrowserRawText !== null) return false;
        } else if (typeof fd.rawNameOutsideField !== "boolean" || typeof fd.fieldInBrowserRawText !== "boolean"
          || ((fd.rawNameHitCount !== fd.elementCount || fd.rawNameHitsOutsideElements > 0) && fd.rawNameOutsideField !== true)) return false;
        const clean = fd.inertElementCount === 0 && fd.nonInputCount === 0 && fd.unsupportedTypeCount === 0
          && !fd.duplicateNameAttribute && !fd.commentInDivergentContainer
          && !fd.plaintextOrFrameset && !fd.bangCommentEnd && !fd.scriptDoubleEscape && fd.fieldInBrowserRawText === false;
        const expectedAccepted = v6
          ? fd.elementCount === 1 && fd.matchingLiveInputCount === 1 && fd.attributeCountInvalidCount === 0 && clean
            && fd.rawNameHitCount === 1 && fd.rawNameOutsideField === false
          : fd.elementCount >= 1 && fd.elementCount <= 4 && fd.matchingLiveInputCount === 1 && clean
            && fd.otherNamedValueCount === 0 && fd.otherNamedSubjectValueCount === 0
            && fd.rawNameHitCount === fd.elementCount && fd.rawNameHitsOutsideElements === 0 && fd.rawNameHitsInBrowserRawText === 0
            && fd.rawNameOutsideField === false;
        if (fd.accepted !== expectedAccepted) return false;
      }
    }
  }
  return true;
}

/** Closed shape check for the API (the worker is not trusted to have emitted only value-free bounded data). */
const PAGE_KEYS = "credentialEntryPage,credentialWidgetPresent,eligibleField,fields,hashPresent,htmlUtf8,path,pathAcceptedByAuthority,pathContainsIdentityValue,pathLooksLikeIdentifier,queryPresent,redirected,role,status";
const FIELD_KEYS = "fieldName,fieldNameAccepted,inPasswordForm,matchesLoginIdentifier,matchesProofSubject,proofObserverAccepts";
const CHALLENGE_DIAGNOSTIC_KEYS = "blockerCodes,inspection,stopPredicate";
const CHALLENGE_INSPECTION_KEYS = "expectedCodeWording,sameSiteUnusualRoute,uniqueVisibleFillableCodeInput,visibleEnabledConfirmControl";
const CHALLENGE_BLOCKER_CODES = ["CAPTCHA", "MFA", "PHONE", "PAYMENT", "POLICY", "UNSAFE_HOST", "UNSUPPORTED_CONTROL"];

// A diagnostic can accompany only a post-GET stop. It never influences the outcome.
// Its closed shape is also used at the untrusted worker and task-reporting boundaries.
function validateChallengeDiagnostic(outcome: unknown, pages: unknown[], value: unknown): boolean {
  if (outcome !== "CHALLENGE_STOP" || pages.length === 0 || !value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== CHALLENGE_DIAGNOSTIC_KEYS) return false;
  const d = value as { stopPredicate: unknown; blockerCodes: unknown; inspection: unknown };
  if (!["BLOCKERS", "VERIFICATION_SELECTOR", "VERIFICATION_PATH"].includes(d.stopPredicate as string)
    || !Array.isArray(d.blockerCodes) || d.blockerCodes.length > CHALLENGE_BLOCKER_CODES.length
    || !d.blockerCodes.every((code, i, codes) => typeof code === "string" && CHALLENGE_BLOCKER_CODES.includes(code)
      && (i === 0 || codes[i - 1] < code))
    || (d.stopPredicate === "BLOCKERS" ? d.blockerCodes.length === 0 : d.blockerCodes.length !== 0)) return false;
  if (d.inspection === null) return true;
  if (!d.inspection || typeof d.inspection !== "object" || Array.isArray(d.inspection)
    || Object.keys(d.inspection).sort().join(",") !== CHALLENGE_INSPECTION_KEYS) return false;
  const inspection = d.inspection as Record<string, unknown>;
  return Object.values(inspection).every((v) => typeof v === "boolean");
}

export function validateIdentityDiscoveryObservation(outcome: unknown, pages: unknown, diagnostic?: unknown): boolean {
  // Two arguments keep the prior public contract. A present third argument, including undefined, must validate.
  const hasDiagnostic = arguments.length >= 3;
  if (!IDENTITY_DISCOVERY_OUTCOMES.includes(outcome as IdentityDiscoveryOutcome) || !Array.isArray(pages) || pages.length > 1 + IDENTITY_DISCOVERY_MAX_LINKS) return false;
  const bool = (v: unknown) => typeof v === "boolean";
  for (const [index, page] of pages.entries()) {
    if (!page || typeof page !== "object" || Array.isArray(page) || Object.keys(page).sort().join(",") !== PAGE_KEYS) return false;
    const p = page as IdentityDiscoveryPage;
    if (p.role !== (index === 0 ? "LANDING" : "LINK") || !(p.status === null || Number.isInteger(p.status) && p.status >= 100 && p.status <= 599)
      || !(p.path === null || typeof p.path === "string" && pathAccepted(p.path))
      || ![p.htmlUtf8, p.redirected, p.queryPresent, p.hashPresent, p.pathAcceptedByAuthority, p.pathContainsIdentityValue, p.credentialEntryPage, p.credentialWidgetPresent, p.pathLooksLikeIdentifier].every(bool)
      || (p.path !== null && (p.queryPresent || p.hashPresent || p.pathContainsIdentityValue || p.pathLooksLikeIdentifier || pathLooksLikeIdentifier(p.path)))
      || !Array.isArray(p.fields) || p.fields.length > IDENTITY_DISCOVERY_MAX_FIELDS) return false;
    for (const field of p.fields) {
      if (!field || typeof field !== "object" || Object.keys(field).sort().join(",") !== FIELD_KEYS) return false;
      if (![field.fieldNameAccepted, field.matchesProofSubject, field.matchesLoginIdentifier, field.inPasswordForm, field.proofObserverAccepts].every(bool)
        || !(field.fieldName === null ? !field.fieldNameAccepted : typeof field.fieldName === "string" && field.fieldNameAccepted && ACCOUNT_PROOF_HTML_FIELD.test(field.fieldName))
        || (!field.matchesProofSubject && !field.matchesLoginIdentifier) || (field.proofObserverAccepts && !field.matchesProofSubject)) return false;
    }
    if (p.eligibleField !== null) {
      const subjectFields = p.fields.filter((field) => field.matchesProofSubject);
      if (typeof p.eligibleField !== "string" || p.path === null || p.status !== 200 || !p.htmlUtf8 || p.redirected || p.credentialEntryPage || p.credentialWidgetPresent
        || subjectFields.length !== 1 || subjectFields[0]!.fieldName !== p.eligibleField || !subjectFields[0]!.proofObserverAccepts || subjectFields[0]!.inPasswordForm) return false;
    }
  }
  const candidates = (pages as IdentityDiscoveryPage[]).some((page) => page.eligibleField !== null);
  return (outcome === "CANDIDATES" ? candidates : !candidates)
    && (!hasDiagnostic || validateChallengeDiagnostic(outcome, pages, diagnostic));
}
