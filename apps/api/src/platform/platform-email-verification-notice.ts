import { EMAIL_VERIFICATION_SHAPES, type EmailVerificationShape } from "@veriflow/shared";

/**
 * Pre-registration e-mail verification notices (mission VERIFLOW-EMAIL-CONFIRMATION-20261024, P9). Pure: no I/O, no
 * state. Both research paths reduce page text to the closed shape set here, so the HTTP researcher (recorded HTML) and
 * the browser observer (rendered, visible body text) can never classify differently.
 *
 * The result is evidence, not authority: it says only that the page announces a link or a code in a short body
 * sentence. Nothing here stores, returns or logs page text; callers keep only the shape set.
 */

/** Research fact kind for one announced shape on one page: value `{ shape }`. Non-actionable for the generator. */
export const EMAIL_VERIFICATION_NOTICE_FACT_KIND = "EMAIL_VERIFICATION_NOTICE" as const;
/** Generator diagnostic when the registration page announces both a link and a code. */
export const EMAIL_VERIFICATION_NOTICE_AMBIGUOUS_DIAGNOSTIC = "email_verification_notice_ambiguous" as const;
/** A notice must sit in one short sentence; longer runs of text are not read. */
export const EMAIL_VERIFICATION_NOTICE_MAX_SENTENCE_LENGTH = 160;

// Whole words only (6a4f130): "LinkedIn", "linked", "barcode" or "кодекс" is no notice. JS \b is ASCII-only, so the
// Russian alternatives are bounded by explicit letter lookarounds under the u flag.
const NOTICE_EMAIL_NOUN = /\be-?mails?\b|(?<!\p{L})(?:электронн\p{L}*\s+)?почт(?:а|у|ы|ой|е)(?!\p{L})/iu;
const NOTICE_VERIFY_VERB = /\b(?:verif(?:y|ies|ied|ying|ication)|confirm(?:s|ed|ing|ation)?|activat(?:e|es|ed|ing|ion))\b|(?<!\p{L})(?:подтвер\p{L}*|активир\p{L}*|активац\p{L}*)/iu;
const NOTICE_LINK_WORD = /\blinks?\b|(?<!\p{L})ссылк(?:а|у|и|ой|е)(?!\p{L})/iu;
const NOTICE_CODE_WORD = /\bcodes?\b|(?<!\p{L})код(?:а|у|ом|ы|е)?(?!\p{L})/iu;

/** The classifier's rules as plain data, so one classifier function runs unchanged in Node (HTTP research) and inside
 * the rendered page (browser research, which then returns only the shapes; P9R0-F3). */
export type EmailVerificationNoticeRules = {
  readonly sentenceEnd: string; readonly whitespace: string; readonly wordFlags: string;
  readonly emailNoun: string; readonly verifyVerb: string; readonly linkWord: string; readonly codeWord: string;
  readonly maxSentenceLength: number;
};
export const EMAIL_VERIFICATION_NOTICE_RULES: EmailVerificationNoticeRules = Object.freeze({
  sentenceEnd: "[.!?]+", whitespace: "\\s+", wordFlags: "iu",
  emailNoun: NOTICE_EMAIL_NOUN.source, verifyVerb: NOTICE_VERIFY_VERB.source, linkWord: NOTICE_LINK_WORD.source, codeWord: NOTICE_CODE_WORD.source,
  maxSentenceLength: EMAIL_VERIFICATION_NOTICE_MAX_SENTENCE_LENGTH,
});

/**
 * Text blocks -> the shapes their sentences announce, in canonical order. A block is one rendered text run between
 * block boundaries and is never joined to the next. Within a block, sentences end at ".", "!" or "?"; whitespace
 * (including source line breaks) collapses to one space; only sentences of 1..160 characters are read. A sentence
 * announces a shape when it names e-mail, a verify/confirm/activate action, and a link (MAGIC_LINK) and/or a code (OTP).
 *
 * Self-contained on purpose: it reads nothing but its two arguments and JavaScript built-ins, so Playwright can ship
 * this very function into the page (JSHandle.evaluate) and the two research paths cannot classify differently.
 */
export function emailVerificationNoticeShapesByRules(blocks: unknown, rules: EmailVerificationNoticeRules): EmailVerificationShape[] {
  const sentenceEnd = new RegExp(rules.sentenceEnd, "u");
  const whitespace = new RegExp(rules.whitespace, "gu");
  const emailNoun = new RegExp(rules.emailNoun, rules.wordFlags);
  const verifyVerb = new RegExp(rules.verifyVerb, rules.wordFlags);
  const linkWord = new RegExp(rules.linkWord, rules.wordFlags);
  const codeWord = new RegExp(rules.codeWord, rules.wordFlags);
  let link = false;
  let code = false;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    for (const part of String(block).split(sentenceEnd)) {
      const sentence = part.replace(whitespace, " ").trim();
      if (!sentence || sentence.length > rules.maxSentenceLength || !emailNoun.test(sentence) || !verifyVerb.test(sentence)) continue;
      link ||= linkWord.test(sentence);
      code ||= codeWord.test(sentence);
    }
  }
  const shapes: EmailVerificationShape[] = [];
  if (link) shapes.push("MAGIC_LINK");
  if (code) shapes.push("OTP");
  return shapes;
}

/** The closed shape set announced by any sentence of the blocks, in canonical order. */
export function emailVerificationNoticeShapes(blocks: readonly string[]): EmailVerificationShape[] {
  return closedEmailVerificationNoticeShapes(emailVerificationNoticeShapesByRules(blocks, EMAIL_VERIFICATION_NOTICE_RULES));
}

/** The shapes one sentence announces (canonical order). */
export function emailVerificationNoticeSentenceShapes(sentence: string): EmailVerificationShape[] {
  return emailVerificationNoticeShapes([sentence]);
}

/** Only closed-set shapes, unique, in canonical order; anything else (unknown strings, non-arrays) is dropped. */
export function closedEmailVerificationNoticeShapes(values: unknown): EmailVerificationShape[] {
  if (!Array.isArray(values)) return [];
  return EMAIL_VERIFICATION_SHAPES.filter((shape) => values.includes(shape));
}

// Elements removed with their content (A1), each a block boundary: never visible body copy, or form-control wording.
// An element with an ARIA form-control role is removed the same way (EMAIL_VERIFICATION_NOTICE_CONTROL_ROLES).
const EXCLUDED_ELEMENTS = new Set(["head", "title", "script", "style", "noscript", "template", "svg", "math", "iframe", "object", "label", "button", "select", "datalist", "option", "optgroup", "textarea", "input"]);
// Raw-text elements: their content is never markup, so only their own end tag closes them.
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "title", "textarea", "noscript", "iframe"]);
// End tag optional: an unclosed one is only a boundary (a head without </head> is valid HTML).
const OPTIONAL_END_ELEMENTS = new Set(["head", "option", "optgroup"]);
const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
// Foreign elements, the only ones a self-closing start tag (<svg/>) leaves empty.
const FOREIGN_ELEMENTS = new Set(["svg", "math"]);
// Opening and closing tags of these elements end a block, so words of two blocks never form one sentence.
const BLOCK_ELEMENTS = new Set(["p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "br", "hr", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "caption", "section", "article", "header", "footer", "nav", "aside", "main", "form", "fieldset", "legend", "dl", "dt", "dd", "blockquote", "pre", "address", "figure", "figcaption", "details", "summary", "dialog", "body", "html"]);
const NAMED_ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", quot: "\"", apos: "'", lt: "<", gt: ">", laquo: "«", raquo: "»", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…" };
const TAG_NAME = /[A-Za-z][^\t\n\f\r />]*/y;
const ATTRIBUTE = /[\t\n\f\r /]*([^\t\n\f\r />][^\t\n\f\r />=]*)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]*)))?/y;

/** ARIA roles of form controls. Wording inside an element with one of them is control wording, like a native
 * control's, on both research paths: the browser walk skips [role~=<role> i] subtrees (P9R0-F4). */
export const EMAIL_VERIFICATION_NOTICE_CONTROL_ROLES = Object.freeze(["button", "checkbox", "radio", "switch", "option", "listbox", "combobox", "textbox", "searchbox", "slider", "spinbutton"] as const);
const CONTROL_ROLES: ReadonlySet<string> = new Set(EMAIL_VERIFICATION_NOTICE_CONTROL_ROLES);

type Markup = { kind: "comment"; end: number } | { kind: "start" | "end"; name: string; attributes: string; selfClosing: boolean; end: number };

/** Recorded HTML (HTTP research) -> visible-body text blocks, in one forward pass that is linear in the page size: the
 * reader runs on every fetched page, synchronously on the API event loop, and research pages are arbitrary third-party
 * HTML (P9R0-F1). Comments and declarations, the excluded elements and the elements with an ARIA form-control role
 * with their content, and every input tag, become block boundaries; block tags become block boundaries; other tags become a space; entities are decoded; attribute
 * values are never text. Unterminated markup and an unclosed excluded element run to the end of the document, as a
 * browser parses them (only an unclosed head, option or optgroup, whose end tag is optional, is a mere boundary).
 * Residual, by design of a static reader: CSS- or attribute-hidden body text still counts here (the browser path
 * excludes it). */
export function emailVerificationNoticeBlocksFromHtml(html: string): string[] {
  const source = String(html);
  const blocks: string[] = [];
  let text = "";
  const boundary = () => { const block = text && text.replace(/\s+/gu, " ").trim(); if (block) blocks.push(block); text = ""; };
  const unclosed = new Set<string>();
  let at = 0;
  while (at < source.length) {
    const open = source.indexOf("<", at);
    if (open !== at) text += decodeEntities(open < 0 ? source.slice(at) : source.slice(at, open));
    if (open < 0) break;
    const markup = readMarkup(source, open);
    if (!markup) { text += "<"; at = open + 1; continue; }
    if (markup.end < 0) break;
    at = markup.end;
    if (markup.kind === "comment") { boundary(); continue; }
    if (markup.kind === "start" && (EXCLUDED_ELEMENTS.has(markup.name) || hasControlRole(markup.attributes))) {
      boundary();
      if (VOID_ELEMENTS.has(markup.name) || (markup.selfClosing && FOREIGN_ELEMENTS.has(markup.name))) continue;
      const end = unclosed.has(markup.name) ? -1 : elementEnd(source, markup.name, at);
      if (end >= 0) { at = end; continue; }
      if (!OPTIONAL_END_ELEMENTS.has(markup.name)) break;
      unclosed.add(markup.name);
      continue;
    }
    if (BLOCK_ELEMENTS.has(markup.name)) boundary(); else text += " ";
  }
  boundary();
  return blocks;
}

/** The markup that starts at `source[open]` ("<"): a comment or declaration (<!--…-->, <!…>, <?…>, a bogus </…>), or
 * a start or end tag with an exact, lower-cased name. null when the "<" opens no markup (it is text); end -1 when the
 * markup is not terminated. */
function readMarkup(source: string, open: number): Markup | null {
  const next = source.charAt(open + 1);
  if (next === "!") {
    if (!source.startsWith("<!--", open)) return { kind: "comment", end: indexAfter(source, ">", open + 2) };
    if (source.startsWith("<!-->", open)) return { kind: "comment", end: open + 5 };
    if (source.startsWith("<!--->", open)) return { kind: "comment", end: open + 6 };
    return { kind: "comment", end: indexAfter(source, "-->", open + 4) };
  }
  if (next === "?") return { kind: "comment", end: indexAfter(source, ">", open + 2) };
  const closing = next === "/";
  TAG_NAME.lastIndex = open + (closing ? 2 : 1);
  const name = TAG_NAME.exec(source)?.[0];
  if (!name) {
    if (!closing) return null;
    return { kind: "comment", end: source.charAt(open + 2) === ">" ? open + 3 : indexAfter(source, ">", open + 2) };
  }
  const nameEnd = TAG_NAME.lastIndex;
  const end = tagEnd(source, nameEnd);
  return { kind: closing ? "end" : "start", name: name.toLowerCase(), attributes: end < 0 ? "" : source.slice(nameEnd, end - 1), selfClosing: end > 1 && source.charAt(end - 2) === "/", end };
}

/** Whether a start tag's role attribute holds an ARIA form-control role among its tokens, compared case-insensitively
 * like the browser's [role~=button i]. As in HTML, the first role attribute is the one that counts. */
function hasControlRole(attributes: string): boolean {
  if (!/role/iu.test(attributes)) return false;
  ATTRIBUTE.lastIndex = 0;
  for (let found = ATTRIBUTE.exec(attributes); found; found = ATTRIBUTE.exec(attributes)) {
    if (found[1]!.toLowerCase() !== "role") continue;
    return (found[2] ?? found[3] ?? found[4] ?? "").toLowerCase().split(/[\t\n\f\r ]+/u).some((token) => CONTROL_ROLES.has(token));
  }
  return false;
}

/** The index just after the tag's closing ">", or -1. A quoted attribute value may contain ">"; it is skipped whole. */
function tagEnd(source: string, from: number): number {
  for (let at = from; at < source.length; at += 1) {
    const char = source.charAt(at);
    if (char === ">") return at + 1;
    if (char !== "=") continue;
    let value = at + 1;
    while (value < source.length && " \t\n\f\r".includes(source.charAt(value))) value += 1;
    const quote = source.charAt(value);
    if (quote === "\"" || quote === "'") {
      const close = source.indexOf(quote, value + 1);
      if (close < 0) return -1;
      at = close;
    } else at = value - 1;
  }
  return -1;
}

/** The index just after the end tag that closes the element whose start tag ends at `from`, or -1 when it is never
 * closed. A raw-text or optional-end element ends at its first end tag; any other element counts nested elements of
 * the same name (skipping raw-text content), so the scan is one forward pass either way. */
function elementEnd(source: string, name: string, from: number): number {
  if (RAW_TEXT_ELEMENTS.has(name) || OPTIONAL_END_ELEMENTS.has(name)) {
    const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "giu");
    close.lastIndex = from;
    const found = close.exec(source);
    return found ? tagEnd(source, found.index + 2 + name.length) : -1;
  }
  let depth = 1;
  let at = from;
  while (at < source.length) {
    const open = source.indexOf("<", at);
    if (open < 0) return -1;
    const markup = readMarkup(source, open);
    if (!markup) { at = open + 1; continue; }
    if (markup.end < 0) return -1;
    at = markup.end;
    if (markup.kind === "comment") continue;
    if (markup.name !== name) {
      if (markup.kind === "start" && RAW_TEXT_ELEMENTS.has(markup.name)) { at = elementEnd(source, markup.name, at); if (at < 0) return -1; }
      continue;
    }
    if (markup.kind === "end") { depth -= 1; if (depth === 0) return at; }
    else if (!(markup.selfClosing && FOREIGN_ELEMENTS.has(name))) depth += 1;
  }
  return -1;
}

function indexAfter(source: string, token: string, from: number): number {
  const found = source.indexOf(token, from);
  return found < 0 ? -1 : found + token.length;
}

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/giu, (entity, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
    const code = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : undefined;
    if (code !== undefined) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    return NAMED_ENTITIES[name!.toLowerCase()] ?? entity;
  });
}

/** Recorded HTML -> the closed shape set its visible body copy announces. */
export function emailVerificationNoticeShapesFromHtml(html: string): EmailVerificationShape[] {
  return emailVerificationNoticeShapes(emailVerificationNoticeBlocksFromHtml(html));
}
