import { createHash } from "node:crypto";
import { Parser } from "htmlparser2";

/** The original JSON oracle schema (its derivations stay byte-identical; JSON proofs carry no `schema` key). */
export const ACCOUNT_PROOF_JSON_SCHEMA = "authenticated-subject-json/v1";
/** Root2258: operator-trusted server-rendered HTML identity field, selected only by the pinned authority. */
export const ACCOUNT_PROOF_HTML_SCHEMA = "authenticated-subject-html-field/v1";
/** Fixed field-name grammar, identical to the API authority validator; compared by equality, never used as a selector. */
export const ACCOUNT_PROOF_HTML_FIELD = /^[A-Za-z][A-Za-z0-9_.\[\]-]{0,63}$/;

/** Browser-owned main-frame HTTPResponse, under withPage's navigation/preflight
 * and request policy guards. Never page JS fetch, DOM, cookies or echoed form
 * text. serviceWorkers are blocked by the owned BrowserPool context. The narrow
 * approved resource must use uncompressed bounded Content-Length JSON; chunked,
 * redirected, service-worker, public200 and ambiguous responses are unsupported. */
export async function observeAccountProofResource(page: any, proof: any, authenticated: boolean, deadline: number) {
  if (!proof || Date.now() >= deadline) return false;
  // Root2258: only the HTML schema is dispatched; any other explicit schema is refused; no schema = the unchanged JSON path.
  if (proof.schema !== undefined) return proof.schema === ACCOUNT_PROOF_HTML_SCHEMA ? observeAccountProofHtmlField(page, proof, authenticated, deadline) : false;
  try {
    const url = `${proof.origin}${proof.path}`;
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.max(1, Math.min(3000, deadline - Date.now())) });
    if (!response || Date.now() >= deadline || response.url() !== url || page.url() !== url
      || response.request().redirectedFrom() !== null || response.fromServiceWorker()
      || response.status() !== (authenticated ? 200 : 401)) return false;
    const headers = await response.allHeaders();
    if (!/^application\/json(?:\s*;|$)/i.test(headers['content-type'] ?? '')
      || !hasBareNoStore(headers['cache-control'] ?? '')
      || headers['transfer-encoding'] || headers['content-encoding'] && headers['content-encoding'] !== 'identity'
      || !/^[1-9][0-9]{0,3}$/.test(headers['content-length'] ?? '') || Number(headers['content-length']) > 4096) return false;
    const body = await response.body();
    if (body.length !== Number(headers['content-length']) || body.length > 4096 || Date.now() >= deadline) return false;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    // This is a closed two-scalar contract, not arbitrary JSON. Check exactly
    // two string-keyed members before JSON.parse can erase duplicate keys.
    // Tokenization respects JSON escapes (including escaped key spellings),
    // then JSON.parse supplies the actual decoded string/boolean semantics.
    if (!TWO_SCALAR_MEMBERS.test(text)) return false;
    const value = JSON.parse(text);
    return value && Object.keys(value).sort().join(',') === 'authenticated,subject'
      && value.authenticated === authenticated && value.subject === (authenticated ? proof.subject : null);
  } catch { return false; }
}
export function accountLoginProofReference(proof: any, mutationIntentRef: string) {
  // Root2365: an identity-discovery scope is never an account proof (see account-identity-discovery).
  if (proof?.schema === "authenticated-identity-discovery/v1" || proof?.purpose !== undefined) throw new Error("ACCOUNT_IDENTITY_DISCOVERY_IS_NOT_PROOF");
  const domain = proof?.schema === ACCOUNT_PROOF_HTML_SCHEMA ? ACCOUNT_PROOF_HTML_SCHEMA : ACCOUNT_PROOF_JSON_SCHEMA;   // JSON bytes unchanged
  return `account-proof:${createHash('sha256').update(JSON.stringify([domain, proof.binding, mutationIntentRef])).digest('hex')}`;
}

/** Decoded-body bound for the HTML schema. It is applied AFTER Playwright has buffered the body, so it bounds parsing,
 * not transport bytes. */
export const ACCOUNT_PROOF_HTML_MAX_BYTES = 1024 * 1024;
export const ACCOUNT_PROOF_HTML_GET_MAX_MS = 25_000;
export const ACCOUNT_PROOF_HTML_GET_MIN_MS = 3_000;
export const ACCOUNT_PROOF_AUTHENTICATED_RESERVE_MS = 10_000;
export const ACCOUNT_PROOF_HTML_DIAGNOSTIC_MAX_COUNT = 64;
export type AccountProofHtmlFieldDiagnostic = Readonly<{
  accepted: boolean;
  elementCount: number;
  matchingLiveInputCount: number;
  inertElementCount: number;
  nonInputCount: number;
  unsupportedTypeCount: number;
  attributeCountInvalidCount: number;
  duplicateNameAttribute: boolean;
  commentInDivergentContainer: boolean;
  plaintextOrFrameset: boolean;
  bangCommentEnd: boolean;
  rawNameHitCount: number;
  rawNameOutsideField: boolean | null;
  scriptDoubleEscape: boolean;
  fieldInBrowserRawText: boolean | null;
  otherNamedValueCount: number;
  otherNamedSubjectValueCount: number;
  rawNameHitsOutsideElements: number;
  rawNameHitsInBrowserRawText: number;
}>;
/** Containers whose descendants a browser does not render as live form fields, or which htmlparser2 does not treat as
 * raw text the way a browser does. A selected-name field inside one makes the observation ambiguous (refused). */
const INERT_CONTAINERS = new Set(['template', 'noscript', 'iframe', 'noembed', 'noframes', 'plaintext', 'xmp', 'textarea', 'title',
  'script', 'style', 'select', 'svg', 'math']);
const TEXT_INPUT_TYPES = new Set(['text', 'email']);
const COMMENT_DIVERGENT = new Set(['noscript', 'iframe', 'noembed', 'noframes']);

/** Root2258 authenticated-subject-html-field/v1. Operator-trusted page-identity semantics, NOT a cryptographic proof:
 * the browser-owned main-frame HTTPResponse of the fixed same-origin `origin + path` (no query; no subject in the URL)
 * is parsed as HTML (htmlparser2; never page JS, DOM or cookies).
 * - anonymous: a same-origin response (redirects allowed only within the origin), status 200-499, UTF-8, bounded, whose
 *   raw and entity-decoded text/attribute/comment content does not contain the subject at all;
 *   (also its %40, \u0040, \x40 and &#64;/&#x40; spellings);
 * - authenticated: exactly that URL (request, response and page) with no redirect, status 200, text/html, UTF-8, bounded,
 *   and the shared field decision: the scan is not ambiguous; exactly one named element is an <input> of type text/email
 *   (or no type) with one value attribute equal to the subject; every other element named `field` is a live <input> of
 *   that same type with at most one type attribute and a first value that is absent or empty; at most four elements are
 *   named `field`.
 * htmlparser2 is not an HTML5 tree builder. The divergences that are GUARDED (refused) are: <plaintext>, the `--!>`
 * comment end, a <script> whose raw text holds `<!--` followed by `<script` (double-escaped script data), a comment inside
 * noscript/iframe/noembed/noframes, and any named element that starts inside a browser raw-text region (script, style, xmp,
 * textarea, title, noscript, iframe, noembed, noframes up to their first end tag), and <frameset>. The raw `name`
 * attributes (any spelling, entity-decoded) that decode to `field` are exactly the named-element count, and each lies
 * inside a distinct parsed named element. Other divergences are not claimed covered.
 * Residuals: a site that echoes a submitted identifier into that field, or serves the subject to another session, defeats
 * it; the anonymous baseline and the fixed path only mitigate this. Absence is textual (other encodings are not decoded). */
async function observeAccountProofHtmlField(page: any, proof: any, authenticated: boolean, deadline: number) {
  if (typeof proof.field !== 'string' || !ACCOUNT_PROOF_HTML_FIELD.test(proof.field)
    || typeof proof.subject !== 'string' || !proof.subject || typeof proof.origin !== 'string' || typeof proof.path !== 'string') return false;
  try {
    const url = `${proof.origin}${proof.path}`;
    const remaining = deadline - Date.now();
    if (remaining < ACCOUNT_PROOF_HTML_GET_MIN_MS) return false;
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(ACCOUNT_PROOF_HTML_GET_MAX_MS, Math.trunc(remaining)) });
    if (!response || Date.now() >= deadline || response.fromServiceWorker()) return false;
    if (authenticated) {
      if (response.url() !== url || response.request().url() !== url || page.url() !== url || response.request().redirectedFrom() !== null
        || response.status() !== 200) return false;
    } else {
      const status = response.status();
      if (status < 200 || status > 499 || page.url() !== response.url() || !sameOriginChain(response, url, proof.origin)) return false;
    }
    const headers = await response.allHeaders();
    const type = headers['content-type'] ?? '';
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(type)?.[1];
    if (charset && !/^utf-?8$/i.test(charset)) return false;
    if (authenticated && !/^text\/html(?:\s*;|$)/i.test(type)) return false;
    const body = await response.body();
    if (body.length > ACCOUNT_PROOF_HTML_MAX_BYTES || Date.now() >= deadline) return false;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    const scan = scanHtml(text, proof.field);
    if (!authenticated) {
      // Absence is checked against the raw text, every decoded attribute/comment value, and the CONCATENATED decoded document
      // text (htmlparser2 emits text around entities in pieces; identity split across elements also counts as present).
      const spellings = ['@', '%40', '\\u0040', '\\x40', '&#64;', '&#x40;'].map(at => proof.subject.toLowerCase().split('@').join(at));
      return ![text, scan.text, ...scan.decoded].some(value => { const v = value.toLowerCase(); return spellings.some(s => v.includes(s)); });
    }
    return authenticatedFieldDecision(text, proof.field, proof.subject, scan);
  } catch { return false; }
}

/** The authenticated field decision of observeAccountProofHtmlField, on an already obtained body, so identity discovery
 * can only call a page eligible when this exact observer would accept (path, field) on it. */
export function accountProofHtmlFieldAccepts(html: string, field: string, subject: string) {
  if (!ACCOUNT_PROOF_HTML_FIELD.test(field) || typeof subject !== 'string' || !subject) return false;
  return authenticatedFieldDecision(html, field, subject, scanHtml(html, field));
}

/** Value-free branch diagnostic of the existing accountProofHtmlFieldAccepts predicate on the same (html, field, subject). */
export function diagnoseAccountProofHtmlField(html: string, field: string, subject: string): AccountProofHtmlFieldDiagnostic {
  const validArgs = ACCOUNT_PROOF_HTML_FIELD.test(field) && typeof subject === 'string' && subject.length > 0;
  const cap = (n: number) => Math.min(n, ACCOUNT_PROOF_HTML_DIAGNOSTIC_MAX_COUNT);
  const scan = scanHtml(html, field, validArgs ? subject : undefined);
  const plaintextOrFrameset = /<(?:plaintext|frameset)(?=[\s>\/])/i.test(html);
  const bangCommentEnd = html.includes('--!>');
  const hits = [...html.matchAll(NAME_ATTRIBUTE)].filter(m => decodedAttributeValue(m[1]!) === field).map(m => m.index!);
  const rawNameOutsideField = nameHitsAreNotBijective(hits, scan.fields);
  let scriptDoubleEscape = false;
  let fieldInBrowserRawText = false;
  const rawTextRegions: Array<{ from: number; to: number }> = [];
  BROWSER_RAW_TEXT.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = BROWSER_RAW_TEXT.exec(html));) {
    const tag = m[1]!.toLowerCase(); const from = m.index + m[0].length;
    const close = new RegExp(`</${tag}(?=[\\s>\\/])`, 'i').exec(html.slice(from));
    const to = close ? from + close.index : html.length;
    if (tag === 'script') { const body = html.slice(from, to); const c = body.indexOf('<!--'); if (c >= 0 && /<script(?=[\s>\/])/i.test(body.slice(c))) scriptDoubleEscape = true; }
    if (scan.fields.some((named) => named.start >= from && named.start < to)) fieldInBrowserRawText = true;
    rawTextRegions.push({ from, to });
    BROWSER_RAW_TEXT.lastIndex = Math.max(BROWSER_RAW_TEXT.lastIndex, to);   // raw text holds no tags (browser semantics)
  }
  // Exclude the one live subject input only when it is the sole live match. Zero or two-plus live matches exclude nothing.
  const excludeLiveMatch = scan.matchingLiveInputCount === 1;
  let liveMatchExcluded = false;
  const otherNamed = scan.fields.filter((named) => {
    if (typeof named.value !== 'string' || named.value.length === 0) return false;
    if (excludeLiveMatch && named.liveMatch && !liveMatchExcluded) { liveMatchExcluded = true; return false; }
    return true;
  });
  const outsideNameHits = hits.filter((index) => !scan.fields.some((named) => index >= named.start && index <= named.end));
  const accepted = validArgs && authenticatedFieldDecision(html, field, subject, scan);
  return Object.freeze({
    accepted,
    elementCount: cap(scan.elementCount),
    matchingLiveInputCount: cap(scan.matchingLiveInputCount),
    inertElementCount: cap(scan.inertElementCount),
    nonInputCount: cap(scan.nonInputCount),
    unsupportedTypeCount: cap(scan.unsupportedTypeCount),
    attributeCountInvalidCount: cap(scan.attributeCountInvalidCount),
    duplicateNameAttribute: scan.duplicateNameAttribute,
    commentInDivergentContainer: scan.commentInDivergentContainer,
    plaintextOrFrameset,
    bangCommentEnd,
    rawNameHitCount: cap(hits.length),
    rawNameOutsideField,
    scriptDoubleEscape,
    fieldInBrowserRawText,
    otherNamedValueCount: cap(otherNamed.length),
    otherNamedSubjectValueCount: cap(otherNamed.filter((named) => named.value === subject).length),
    rawNameHitsOutsideElements: cap(outsideNameHits.length),
    rawNameHitsInBrowserRawText: cap(outsideNameHits.filter((index) => rawTextRegions.some((region) => index >= region.from && index < region.to)).length),
  });
}

function sameOriginChain(response: any, url: string, origin: string) {
  let request = response.request(); let first = request;
  for (let i = 0; request && i < 20; i++) {
    if (new URL(request.url()).origin !== origin) return false;
    first = request; request = request.redirectedFrom();
  }
  return !request && first.url() === url && new URL(response.url()).origin === origin;
}

const BROWSER_RAW_TEXT = /<(script|style|xmp|textarea|title|noscript|iframe|noembed|noframes)(?=[\s>\/])[^>]*>/gi;
const NAME_ATTRIBUTE = /(?<=^|[\s"'\/])name\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;   // lookbehind: consumes no delimiter

/** Decode one raw attribute value exactly as htmlparser2 decodes attributes (entities included). */
function decodedAttributeValue(raw: string) {
  let value: string | undefined;
  const parser = new Parser({ onattribute(_name, decoded) { if (value === undefined) value = decoded; } }, { decodeEntities: true, xmlMode: false });
  parser.write(`<i a=${raw}>`); parser.end();
  return value;
}

const ACCOUNT_PROOF_NAMED_ELEMENT_MAX = 4;
type NamedField = { ok: boolean; value: string | undefined; start: number; end: number; liveMatch: boolean; tag: string; inert: boolean; type: string | undefined; types: number };

/** D11 authenticated field decision shared by the proof observer, discovery eligibility, and the v7 diagnostic. */
function authenticatedFieldDecision(html: string, field: string, subject: string, scan: { ambiguous: boolean; fields: NamedField[] }) {
  if (scan.ambiguous || scan.fields.length < 1 || scan.fields.length > ACCOUNT_PROOF_NAMED_ELEMENT_MAX) return false;
  const subjects = scan.fields.filter((named) => named.ok && named.value === subject);
  if (subjects.length !== 1) return false;
  const subjectElement = subjects[0]!;
  for (const named of scan.fields) {
    if (named === subjectElement) continue;
    const typeOk = named.type === undefined || TEXT_INPUT_TYPES.has(named.type);
    if (named.tag !== "input" || named.inert || named.types > 1 || !typeOk || (named.value !== undefined && named.value !== "")) return false;
  }
  return !rawNamedSetRefuses(html, field, scan.fields);
}

function nameHitsAreNotBijective(hits: number[], fields: ReadonlyArray<{ start: number; end: number }>) {
  if (hits.length !== fields.length) return true;
  const used = new Set<number>();
  for (const hit of hits) {
    const index = fields.findIndex((named, i) => !used.has(i) && hit >= named.start && hit <= named.end);
    if (index < 0) return true;
    used.add(index);
  }
  return false;
}

/** Raw-document guards over every parsed element named `field`. True = refuse. */
function rawNamedSetRefuses(html: string, field: string, fields: ReadonlyArray<{ start: number; end: number }>) {
  if (/<(?:plaintext|frameset)(?=[\s>\/])/i.test(html) || html.includes('--!>')) return true;
  const hits = [...html.matchAll(NAME_ATTRIBUTE)].filter(m => decodedAttributeValue(m[1]!) === field).map(m => m.index!);
  if (nameHitsAreNotBijective(hits, fields)) return true;
  BROWSER_RAW_TEXT.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = BROWSER_RAW_TEXT.exec(html));) {
    const tag = m[1]!.toLowerCase(); const from = m.index + m[0].length;
    const close = new RegExp(`</${tag}(?=[\\s>\\/])`, 'i').exec(html.slice(from));
    const to = close ? from + close.index : html.length;
    if (tag === 'script') { const body = html.slice(from, to); const c = body.indexOf('<!--'); if (c >= 0 && /<script(?=[\s>\/])/i.test(body.slice(c))) return true; }
    if (fields.some((named) => named.start >= from && named.start < to)) return true;
    BROWSER_RAW_TEXT.lastIndex = Math.max(BROWSER_RAW_TEXT.lastIndex, to);
  }
  return false;
}

function scanHtml(html: string, field: string, subject?: string) {
  const stack: string[] = []; let inert = 0;
  let elementCount = 0; let matchingLiveInputCount = 0; let inertElementCount = 0;
  let nonInputCount = 0; let unsupportedTypeCount = 0; let attributeCountInvalidCount = 0;
  let duplicateNameAttribute = false; let commentInDivergentContainer = false;
  const fields: NamedField[] = []; const decoded: string[] = []; let text = '';
  let names: string[] = []; let values = 0; let types = 0;
  const parser = new Parser({
    onopentagname() { names = []; values = 0; types = 0; },
    onattribute(name, value) {
      decoded.push(value);
      if (name === 'name') names.push(value); else if (name === 'value') values++; else if (name === 'type') types++;
    },
    onopentag(name, attribs) {
      // Browsers keep the FIRST duplicate attribute (as htmlparser2 does); any duplicate `name` touching the field is ambiguous.
      if (names.includes(field) && names.length > 1) duplicateNameAttribute = true;
      if (attribs.name === field) {
        elementCount++;
        const type = attribs.type?.toLowerCase();
        if (inert > 0) inertElementCount++;
        if (name !== 'input') nonInputCount++;
        else {
          if (type !== undefined && !TEXT_INPUT_TYPES.has(type)) unsupportedTypeCount++;
          if (values !== 1 || types > 1) attributeCountInvalidCount++;
        }
        const ok = name === 'input' && values === 1 && types <= 1 && (type === undefined || TEXT_INPUT_TYPES.has(type));
        const liveMatch = inert === 0 && ok && subject !== undefined && attribs.value === subject;
        if (liveMatch) matchingLiveInputCount++;
        fields.push({ ok, value: attribs.value, start: parser.startIndex, end: parser.endIndex, liveMatch, tag: name, inert: inert > 0, type, types });
      }
      stack.push(name); if (INERT_CONTAINERS.has(name)) inert++;
    },
    onclosetag(name) {
      const i = stack.lastIndexOf(name);
      if (i < 0) return;
      for (const closed of stack.splice(i)) if (INERT_CONTAINERS.has(closed)) inert--;
    },
    ontext(value) { text += value; },
    oncomment(value) {
      decoded.push(value);
      if (stack.some(open => COMMENT_DIVERGENT.has(open))) commentInDivergentContainer = true;   // browsers treat these contents as raw text
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true, xmlMode: false, recognizeSelfClosing: false });
  parser.write(html); parser.end();
  const ambiguous = inertElementCount > 0 || duplicateNameAttribute || commentInDivergentContainer;
  return {
    ambiguous, fields, decoded, text,
    elementCount, matchingLiveInputCount, inertElementCount, nonInputCount,
    unsupportedTypeCount, attributeCountInvalidCount, duplicateNameAttribute, commentInDivergentContainer,
  };
}

const JSON_STRING_TOKEN = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.source;
const JSON_SCALAR_TOKEN = `(?:${JSON_STRING_TOKEN}|true|false|null)`;
const TWO_SCALAR_MEMBERS = new RegExp(`^\\s*\\{\\s*${JSON_STRING_TOKEN}\\s*:\\s*${JSON_SCALAR_TOKEN}\\s*,\\s*${JSON_STRING_TOKEN}\\s*:\\s*${JSON_SCALAR_TOKEN}\\s*\\}\\s*$`, "u");

/** Deliberately narrow resource protocol: case-insensitive bare no-store in a
 * comma-delimited directive list, with only HTTP OWS around it. Quoted/escaped
 * values anywhere are unsupported, even alongside a genuine no-store flag, so
 * a comma inside a quoted private value cannot manufacture a directive. */
function hasBareNoStore(value: string): boolean {
  return !/["\\]/.test(value) && value.split(",").some(directive => /^[ \t]*no-store[ \t]*$/i.test(directive));
}
