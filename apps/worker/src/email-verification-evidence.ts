import { constants as zlibConstants, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import type { Page } from "playwright";

/** The bounded page read. `logoutControl` and `loginForm` (wave 5b), `quotedText` (wave 5 repair round 1: the bounded
 * innerText of the visible quote-like containers, SEC-W5-R0-04), `anyLogoutControl` (repair round 3: M1's broad reading,
 * SEC-W5-R2-04) and `previewContext` (frozen page-level preview rule, LEAD DECISIONS 14.13) are
 * optional so that existing constructors keep type-checking; a missing value counts as false or empty. */
export type VerificationSignals = Readonly<{ text: string; codeControl: boolean; pendingMarker: boolean; verifiedMarker: boolean; challenge: boolean; logoutControl?: boolean; loginForm?: boolean; quotedText?: string; anyLogoutControl?: boolean; previewContext?: boolean }>;
export type VerificationClassification = Readonly<{ verified: boolean; rejected: boolean; pending: boolean }>;

const REJECTED_PATTERN = /(?:invalid|expired|incorrect|already used|not valid)\s+(?:(?:verification|activation|confirmation)\s+)?(?:link|token|code)|(?:link|token|code)\s+(?:is\s+|has\s+)?(?:invalid|expired|incorrect)|(?:ссылка|код|токен).{0,32}(?:недействител|ист[её]к|неверн)|(?:email|account).{0,20}(?:not verified|not activated|unverified)/iu;
const SUCCESS_PATTERN = /(?:e-?mail(?: address)?|account)\s+(?:(?:has been|is now|is|was|already)\s+)?(?:successfully\s+)?(?:verified|confirmed|activated)\b|(?:verification|activation|confirmation)\s+(?:was\s+)?(?:successful|complete)\b|(?:почта|адрес|аккаунт|уч[её]тная запись)\s+(?:(?:успешно|уже)\s+)?(?:подтвержд[её]н|активирован)/iu;

// A completion statement is a sentence that reports verification as done. A success phrase that the sentence makes
// conditional, future, instructional or negated ("activated once you click", "once you click, ... is activated",
// "will be verified", "please make sure ... is confirmed", "not yet confirmed") reports nothing, however much of the
// success wording it contains. Nor does a question or a statement about an earlier state ("Account already activated?
// Sign in"), which is what an invalid or used link typically lands on: this run's dispatch is not shown to have done
// anything. What a later clause says about the next step ("..., you can now log in", "... and your account is ready to
// use", "..., go to your profile") is not about the completion and does not refuse it.
//
// The cues are read relative to the success phrase, never across the whole sentence:
// - GOVERNING_CUE, in everything before the phrase and in the phrase itself (whose wording admits "already"/"уже"):
//   a condition, time or purpose clause in front of it, a modal, future or negation, an instruction, or an earlier
//   or pending state;
// - CLAUSE_CUE, in the rest of the phrase's own clause: a condition or time word, a negation, an earlier or pending
//   state, or a status answered "no" ("Email verified: not yet");
// - CONDITION_CUE, anywhere after the phrase in the sentence: a condition or time word, which can attach to the
//   phrase from a later clause ("..., but only after you click the link"). This one stays sentence-wide to fail
//   closed, at the cost of refusing a later clause such as "you can log in when you are ready".
// A question mark anywhere in the sentence still refuses it.
const GOVERNING_CUE = /\b(?:once|after|when|whenever|if|until|unless|before|as soon as|will|would|shall|to|please|make sure|ensure|must|need|needs|should|can|could|not|never|yet|already|pending|awaiting|required)\b|n['’]t\b|(?<!\p{L})(?:после|когда|если|как только|пока|чтобы|пожалуйста|убедитесь|нужно|необходимо|не|ещё|еще|уже|будет|будут|должн\p{L}*)(?!\p{L})/iu;
const CLAUSE_CUE = /\b(?:once|after|when|whenever|if|until|unless|before|as soon as|not|never|no|no longer|yet|already|pending|awaiting|required)\b|n['’]t\b|(?<!\p{L})(?:после|когда|если|как только|пока|не|нет|ещё|еще|уже)(?!\p{L})/iu;
const CONDITION_CUE = /\b(?:once|after|when|whenever|if|until|unless|before|as soon as)\b|(?<!\p{L})(?:после|когда|если|как только|пока)(?!\p{L})/iu;
// Where the success phrase's own clause ends: a comma, semicolon or sentence mark, a spaced dash, or a coordinating
// "and"/"but" ("и"/"но"). A colon does not end it, so a status line keeps its answer.
const CLAUSE_END = /[,;.!?]|\s[-–—]\s|\s(?:and|but|и|но)(?!\p{L})/iu;
const SUCCESS_PHRASES = new RegExp(SUCCESS_PATTERN.source, "giu");

function pageText(signals: Pick<VerificationSignals, "text">) {
  return (typeof signals.text === "string" ? signals.text : "").normalize("NFKC").slice(0, 12_000);
}

/** Whether one sentence holds a success phrase that no cue governs (see the cue sets above). */
function completionStatement(sentence: string) {
  if (sentence.includes("?")) return false;
  for (const match of sentence.matchAll(SUCCESS_PHRASES)) {
    const end = (match.index ?? 0) + match[0].length;
    const rest = sentence.slice(end);
    const clauseEnd = rest.search(CLAUSE_END);
    const clauseRest = clauseEnd === -1 ? rest : rest.slice(0, clauseEnd);
    if (!GOVERNING_CUE.test(sentence.slice(0, end)) && !CLAUSE_CUE.test(clauseRest) && !CONDITION_CUE.test(rest)) return true;
  }
  return false;
}

function successTextPresent(signals: Pick<VerificationSignals, "text">) {
  // innerText separates blocks with newlines: split on those first, so a heading or nav item is never
  // glued onto the sentence that reports the result.
  return pageText(signals).split(/\n+|(?<=[.!?])\s+/u)
    .map((sentence) => sentence.replace(/\s+/gu, " ").trim())
    .some(completionStatement);
}

/** Rejection text, also as rendered (default-ignorable code points removed, withoutIgnorable): "in&shy;valid" shows
 * "invalid". Never instead of the text as it is, so it only adds rejections. */
function rejectedTextPresent(signals: Pick<VerificationSignals, "text">) {
  const text = pageText(signals).replace(/\s+/gu, " ");
  return REJECTED_PATTERN.test(text) || REJECTED_PATTERN.test(withoutIgnorable(text));
}

/** A successful navigation is not proof that a one-time token was accepted. The synthetic
 * `data-email-verified` marker alone is not sufficient either: verified requires a completion statement, and any
 * rejection or pending signal still refuses it. */
export function classifyEmailVerification(signals: VerificationSignals): VerificationClassification {
  const rejected = rejectedTextPresent(signals);
  const success = successTextPresent(signals);
  const pending = Boolean(signals.codeControl || signals.pendingMarker || signals.challenge);
  return { verified: !rejected && !pending && success, rejected, pending };
}

/** Verified only as a before/after transition: no completion statement on the page observed before dispatch, one
 * on the page observed after, and no rejection or pending signal on that after page. A completion statement that
 * was already present before dispatch never counts as proof, and the synthetic marker alone never counts. This is
 * the worker's attestation of the effect; the server binds only its integrity (claim, intent, work, order). */
export function classifyEmailVerificationTransition(before: VerificationSignals, after: VerificationSignals): VerificationClassification {
  const afterClassified = classifyEmailVerification(after);
  return { verified: !successTextPresent(before) && afterClassified.verified, rejected: afterClassified.rejected, pending: afterClassified.pending };
}

/** Reads the bounded verification signals of the current page: visible text and a few markers, never a URL,
 * field value, cookie or storage entry. Booleans describe the surface (LEAD DECISIONS section 14 m6, contract d;
 * logoutControl as made strict by section 14.3 item 1a, SEC-W5-R0-02, with genuine visibility by 14.5 item 2,
 * SEC-W5-R1-02, and without links by 14.6a, E2E-W5-R2-01, SEC-W5-R2-02, FBPA-W5-R2-02):
 * - logoutControl (A1), one of, outside user content and genuinely visible:
 *   - a logout form: its action resolves to this page's origin, is not this page itself, and the last segment of its
 *     path is a logout word (logout, log-out, log_out, signout, sign-out, sign_out, выход); a button or submit input
 *     inside it is genuinely visible (the form itself when it has none);
 *   - a native button whose whole text is "log out", "logout", "sign out" or "выйти".
 *   A link never counts, wherever it sits (users can author links on most sites, but sanitizers do not let them author
 *   forms or buttons); neither does an element given only a role, nor an input button outside a logout form. Coverage
 *   cost, recorded: a site whose only logout control is a GET link (Rails UJS data-method links included) never shows an
 *   authenticated surface here, so its landings end uncertain.
 *   User content is article, blockquote, q, an article/comment role, itemprop text, articleBody, comment or
 *   description, an element whose class, id or test id names a comment or bio, or whose class names user content, ugc,
 *   markdown, a post body or post content or text, entry content, a signature, prose, an "about" section, or is
 *   "message". Genuinely visible: displayed and not hidden, a bounding rect larger than 1px each way that lies on the
 *   page (not left of or above it, not right of the viewport, not below the document), no clip or clip-path on it or an
 *   ancestor, no ancestor that clips it away (overflow other than visible), a cumulative opacity above 0.1 with no
 *   opacity(0) filter, and no closed <details> around it apart from that details' own summary (SEC-W5-R3-04, LEAD
 *   DECISIONS 14.9 item 4; M1's broad reading below keeps counting it);
 * - anyLogoutControl (M1 only, read on the "/" anchor before dispatch; SEC-W5-R2-04): the broad reading A1 had before
 *   repair round 2, so that tightening A1 never widens M1's escape: a rendered (displayed, not hidden) logout form, a
 *   button, [role=button] or input button whose whole text or value is a logout word, or a same-origin link with a
 *   logout path and no rel ugc, nofollow or external, each outside user content. Refusal-only: it can only make M1 stop;
 * - loginForm: a visible password input whose form (the whole document when it has none) has a visible submit that
 *   reads sign in, log in or войти, or a visible identifier field. A change-password form is not a login form.
 * - previewContext (LEAD DECISIONS 14.13): anywhere on the page, a visible heading (h1-h6, role=heading, summary,
 *   legend) naming a preview, template, sample, example, "what we send", пример, шаблон, образец or предпросмотр, or
 *   two distinct mail-header labels (From, To, Cc, Reply-To, Subject, Date; От, Кому, Копия, Тема), or a recognized
 *   Subject/Тема label alone (14.13b), or one recognized label plus an explicit mail-view heading (14.13c). Labels count as
 *   rendered line starts with a colon, or elements whose whole rendered text is a bare label (including dt, th, label
 *   and CSS ::after colons). Bare "Notification settings" and "Notifications" headings are not cues; one isolated
 *   'Date:' activity line does not count. No region, sibling, outline, rank or status-location inference remains.
 *   Coverage cost: an account page with a qualifying heading or mail-header group anywhere ends uncertain, even when
 *   its genuine status appears in another section. A recognized Subject/Тема header on an honest status page also
 *   stops uncertain; so does one with a recognized label and an explicit mail-view heading. Arbitrary prose containing
 *   "subject" does not count. The closed whole-heading mail-view vocabulary is messages/message/inbox/mailbox, mail
 *   message, email message(s), e-mail message(s), сообщения/сообщение/входящие/почтовый ящик/письмо/письма.
 *   Refusal cues and quote text traverse open shadow roots and slots, with one page-level label/cue set. Body text
 *   used for completion stays the existing light-DOM innerText. Root/body headings count too. Visibility is measured
 *   from rendered text ranges, so a visible descendant overrides a hidden container without counting hidden cue text.
 *   Every bound refuses: 50,000 text nodes, 50,000 elements, 200,000 discovered nodes, 1,000 header lines or label cells,
 *   2,000,000 rendered characters, 1,000,000 composed read steps or 16,000,000 characters across cached context reads.
 *   Default-ignorable code points (soft hyphen, zero-width characters, word joiner, bidi marks, variation selectors) are
 *   not rendered: each header line, label and heading is also read with them removed (14.13a; refusal-only).
 * - quotedText: the innerText of visible quote-like containers (blockquote, q, pre, code, samp; outermost only), bounded
 *   at 12,000 characters; exceeding that bound refuses, so a late identity is never silently truncated. Large unrelated
 *   visible quotations also cost coverage. An identity in a quote still refuses, as does the unchanged three-line window.
 *   Preview headings, labels and quotes use rendered descendant text and composed ancestors, including display:contents.
 *   A1's strict shown() is unchanged. Only the preview boolean and bounded quoted text leave the page; no URL, cookie,
 *   storage entry or field value is returned.
 * The callback stays self-contained (no outer helpers, no named inner functions) and returns only these values. */
export async function emailVerificationSignals(page: Page): Promise<VerificationSignals> {
  return page.evaluate(() => {
    const visible = (node: Element) => {
      const element = node as HTMLElement; const style = getComputedStyle(element);
      return !element.hidden && style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
    };
    // SEC-W5-R1-02: a counted logout control must be genuinely visible, not merely rendered. SEC-W5-R3-04 (LEAD DECISIONS
    // 14.9 item 4): not inside a closed <details>, apart from that details' own summary.
    const shown = (node: Element) => {
      if (!visible(node)) return false;
      for (let details = node.closest("details"); details !== null; details = details.parentElement?.closest("details") ?? null) {
        if ((details as HTMLDetailsElement).open) continue;
        const summary = Array.from(details.children).find((child) => child.tagName === "SUMMARY");
        if (!summary?.contains(node)) return false;
      }
      const rect = node.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return false;
      const root = document.documentElement;
      const pageLeft = rect.left + scrollX; const pageTop = rect.top + scrollY;
      const pageHeight = Math.max(root.scrollHeight, document.body?.scrollHeight ?? 0, innerHeight);
      if (pageLeft + rect.width <= 0 || pageTop + rect.height <= 0 || pageLeft >= Math.max(root.clientWidth, innerWidth) || pageTop >= pageHeight) return false;
      let opacity = 1;
      for (let current: Element | null = node; current !== null; current = current.parentElement) {
        const style = getComputedStyle(current);
        const own = Number.parseFloat(style.opacity);
        opacity *= Number.isFinite(own) ? own : 1;
        if (/opacity\(\s*0*(?:\.0*)?%?\s*\)/u.test(style.filter) || style.clipPath !== "none") return false;
        if ((style.position === "absolute" || style.position === "fixed") && style.clip !== "auto" && style.clip !== "") return false;
        if (current !== node && current !== root && current !== document.body && style.display !== "contents"
          && (style.overflowX !== "visible" || style.overflowY !== "visible")) {
          const box = current.getBoundingClientRect();
          if (Math.min(rect.right, box.right) - Math.max(rect.left, box.left) <= 1 || Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top) <= 1) return false;
        }
      }
      return opacity > 0.1;
    };
    const has = (selector: string) => Array.from(document.querySelectorAll(selector)).some(visible);
    const words = (node: Element) => (node instanceof HTMLInputElement ? node.value : (node as HTMLElement).innerText ?? node.textContent ?? "")
      .replace(/\s+/gu, " ").trim().toLowerCase();
    const logoutWords = ["log out", "logout", "sign out", "выйти"];
    const logoutSegments = ["logout", "log-out", "log_out", "signout", "sign-out", "sign_out", "выход"];
    const userContent = 'article, blockquote, q, [role="article"], [role="comment"], [itemprop="text"], [itemprop="articleBody"], [itemprop="comment"], [itemprop="description"], '
      + '[class*="comment" i], [id*="comment" i], [data-testid*="comment" i], [class*="bio" i], [id*="bio" i], [data-testid*="bio" i], '
      + '[class*="user-content" i], [class*="usercontent" i], [class*="ugc" i], [class*="markdown" i], '
      + '[class*="postbody" i], [class*="post-body" i], [class*="post-content" i], [class*="post-text" i], [class*="entry-content" i], '
      + '[class*="signature" i], [class*="prose" i], [class*="about" i], [class~="message" i]';
    const outsideUserContent = (node: Element) => node.closest(userContent) === null;
    const thisPage = location.href.split("#")[0];
    const logoutPath = (raw: string | null) => {
      if (raw === null || !raw.trim()) return false;
      let target: URL;
      try { target = new URL(raw, location.href); } catch { return false; }
      if (target.origin !== location.origin || target.href.split("#")[0] === thisPage) return false;
      const segments = target.pathname.split("/").filter((segment) => segment.length > 0);
      let last = segments.length > 0 ? segments[segments.length - 1]! : "";
      try { last = decodeURIComponent(last); } catch { /* an undecodable segment stays as it is */ }
      return logoutSegments.includes(last.toLowerCase());
    };
    const logoutForms = Array.from(document.querySelectorAll("form")).filter((form) => outsideUserContent(form) && logoutPath(form.getAttribute("action")));
    // A1 (LEAD DECISIONS 14.6a): logout forms and native logout buttons only; a link never counts.
    const logoutForm = logoutForms.some((form) => {
      const submits = Array.from(form.querySelectorAll('button, input[type="submit"]'));
      return submits.length > 0 ? submits.some(shown) : shown(form);
    });
    const logoutButton = Array.from(document.querySelectorAll("button"))
      .some((node) => outsideUserContent(node) && logoutWords.includes(words(node)) && shown(node));
    const logoutControl = logoutForm || logoutButton;
    // M1's broad reading (SEC-W5-R2-04): the pre-round-2 A1, for the "/" anchor only; refusal-only.
    const anyLogoutControl = logoutForms.some(visible)
      || Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]'))
        .some((node) => outsideUserContent(node) && logoutWords.includes(words(node)) && visible(node))
      || Array.from(document.querySelectorAll("a[href]")).some((link) => {
        if (!outsideUserContent(link) || !visible(link)) return false;
        const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u);
        if (rel.includes("ugc") || rel.includes("nofollow") || rel.includes("external")) return false;
        return logoutPath(link.getAttribute("href"));
      });
    const signInSubmit = /(?:^|[^\p{L}])(?:sign ?in|log ?in|войти)(?:$|[^\p{L}])/u;
    const identifierField = 'input[type="email"], input[autocomplete~="username" i], input[autocomplete~="email" i], input[name*="user" i], input[name*="login" i], input[name*="email" i], input[name*="identifier" i], input[id*="user" i], input[id*="login" i], input[id*="email" i]';
    const notIdentifier = ["password", "hidden", "submit", "button", "checkbox", "radio", "image", "reset", "file"];
    const loginForm = Array.from(document.querySelectorAll('input[type="password"]')).some((input) => {
      if (!visible(input)) return false;
      const scope: ParentNode = (input as HTMLInputElement).form ?? document;
      const submits = Array.from(scope.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"], input[type="image"]'));
      if (submits.some((node) => visible(node) && signInSubmit.test(words(node)))) return true;
      return Array.from(scope.querySelectorAll(identifierField)).some((field) => visible(field) && !notIdentifier.includes((field as HTMLInputElement).type));
    });
    // Frozen page-level refusal (14.13): a cue anywhere refuses every status line. This deliberately does not try to
    // infer which card, section, mail body or outline a heading or header group belongs to.
    const bodyText = document.body?.innerText ?? "";
    const quoteLike = "blockquote, q, pre, code, samp";
    const elements: Element[] = [];
    const renderedText = new Set<Node>();
    const renderedContainers = new Set<Element>();
    const styles = new Map<Element, CSSStyleDeclaration>();
    const styleOf = (element: Element) => {
      let style = styles.get(element);
      if (style === undefined) { style = getComputedStyle(element); styles.set(element, style); }
      return style;
    };
    const composedParent = (node: Node): Element | null => {
      const slot = (node as Element | Text).assignedSlot;
      if (slot) return slot;
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode();
      return root instanceof ShadowRoot ? root.host : null;
    };
    const composedChildren = (node: Node): NodeListOf<ChildNode> | Node[] => {
      if (node instanceof HTMLSlotElement) {
        const assigned = node.assignedNodes({ flatten: true });
        if (assigned.length > 0) return assigned;
      }
      return node instanceof Element && node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
    };
    // A container's visibility is not its descendants' visibility: CSS visibility may be overridden by a child.
    // Read actual rendered text ranges once, then mark their composed ancestors (including slots and open roots).
    // This also covers display:contents without changing A1's stricter shown(). Every traversal bound refuses.
    let bounded = false; let textNodes = 0; let discovered = 1; let characters = 0;
    const pending: Node[] = [document.documentElement];
    const range = document.createRange();
    while (pending.length > 0 && !bounded) {
      const node = pending.pop()!;
      if (node instanceof Element) {
        elements.push(node);
        if (elements.length > 50_000) { bounded = true; break; }
      } else if (node.nodeType === Node.TEXT_NODE) {
        textNodes += 1;
        if (textNodes > 50_000) { bounded = true; break; }
        const owner = (node as Text).assignedSlot ?? node.parentElement ?? composedParent(node);
        if (owner !== null && styleOf(owner).visibility === "visible") {
          range.selectNodeContents(node);
          if (Array.from(range.getClientRects()).some((rect) => rect.height > 0)) {
            renderedText.add(node);
            characters += (node.textContent ?? "").length;
            if (characters > 2_000_000) { bounded = true; break; }
            for (let parent = composedParent(node); parent !== null && !renderedContainers.has(parent); parent = composedParent(parent)) renderedContainers.add(parent);
          }
        }
      }
      const groups = [node.childNodes];
      if (node instanceof Element && node.shadowRoot) groups.push(node.shadowRoot.childNodes);
      for (const children of groups) for (let at = children.length - 1; at >= 0; at -= 1) {
        discovered += 1;
        if (discovered > 200_000) { bounded = true; break; }
        pending.push(children[at]!);
      }
    }
    const contextVisible = (element: Element) => renderedContainers.has(element);
    const textCache = new Map<Node, string>();
    let readSteps = 0; let readCharacters = 0;
    const textOf = (root: Node) => {
      const cached = textCache.get(root);
      if (cached !== undefined) return cached;
      let text = "";
      const pieces: Array<{ node: Node; end: boolean }> = [{ node: root, end: false }];
      while (pieces.length > 0 && !bounded) {
        const { node, end } = pieces.pop()!;
        readSteps += 1;
        if (readSteps > 1_000_000) { bounded = true; break; }
        if (end) { text += "\n"; continue; }
        if (node.nodeType === Node.TEXT_NODE) {
          if (!renderedText.has(node)) continue;
          const owner = (node as Text).assignedSlot ?? node.parentElement ?? composedParent(node);
          const own = node.textContent ?? "";
          const part = owner !== null && /^(?:pre|pre-wrap|pre-line|break-spaces)$/u.test(styleOf(owner).whiteSpace) ? own : own.replace(/\s+/gu, " ");
          text += part; readCharacters += part.length;
          if (readCharacters > 16_000_000 || text.length > 2_000_000) bounded = true;
          continue;
        }
        if (node instanceof Element) {
          // BR has no text descendant of its own but separates rendered header lines.
          if (node.tagName === "BR") { text += "\n"; continue; }
          if (!contextVisible(node)) continue;
          const display = styleOf(node).display;
          if (display !== "contents" && !display.startsWith("inline")) { text += "\n"; pieces.push({ node, end: true }); }
        }
        const children = composedChildren(node);
        for (let at = children.length - 1; at >= 0; at -= 1) pieces.push({ node: children[at]!, end: false });
      }
      textCache.set(root, text);
      return text;
    };
    const mailHeader = /^(from|to|cc|reply-to|subject|date|от|кому|копия|тема)\s*:/iu;
    const bareLabel = /^(from|to|cc|reply-to|subject|date|от|кому|копия|тема)\s*:?$/iu;
    // 14.13a: default-ignorable code points (soft hyphen, zero-width characters, word joiner, bidi marks, variation
    // selectors) are not rendered, so "Sub&shy;ject:" or "Email pre&#8203;view" shows an in-scope cue. Each label and
    // heading is also read with them removed, never instead of the text as it is, so this only adds refusals.
    const ignorable = /\p{Default_Ignorable_Code_Point}/gu;
    const labels = new Set<string>();
    const subjectLabel = (label: string) => /^(?:subject|тема)$/iu.test(label);
    let headerLines = 0;
    let previewContext = bounded || bodyText.length > 2_000_000;
    const renderedPage = previewContext ? "" : textOf(document.body ?? document.documentElement);
    previewContext ||= bounded;
    if (!previewContext) for (const line of renderedPage.split(/\r\n|\n|\r/u)) {
      const read = line.normalize("NFKC").trim();
      const label = mailHeader.exec(read)?.[1] ?? mailHeader.exec(read.replace(ignorable, "").trim())?.[1];
      if (label === undefined) continue;
      labels.add(label.toLowerCase());
      headerLines += 1;
      if (subjectLabel(label) || labels.size >= 2 || headerLines > 1_000) { previewContext = true; break; }
    }
    const previewHeading = /\b(?:previews?|templates?|samples?|examples?|what we send)\b|(?<!\p{L})(?:пример\p{L}*|шаблон\p{L}*|образ(?:ец|ц)\p{L}*|предпросмотр\p{L}*)(?!\p{L})/iu;
    // Actual supplemental rule 14.13c: whole normalized headings from this closed vocabulary, combined with one
    // recognized label anywhere. Neither a region nor a mail-related word in prose establishes the conjunction.
    const mailViewHeading = /^(?:messages?|inbox|mailbox|mail message|e-?mail messages?|сообщения|сообщение|входящие|почтовый ящик|письмо|письма)$/iu;
    let mailView = false;
    const headingSelector = 'h1, h2, h3, h4, h5, h6, [role="heading"], summary, legend';
    let labelCells = 0;
    // The collected list includes documentElement and body themselves, plus elements in all open roots.
    for (const node of elements) {
      if (previewContext || bounded) break;
      if (!contextVisible(node)) continue;
      const text = textOf(node).normalize("NFKC").trim();
      const plain = text.replace(ignorable, "").trim();
      if (node.matches(headingSelector)) {
        const heading = text.replace(/\s+/gu, " ");
        const plainHeading = plain.replace(/\s+/gu, " ");
        if (previewHeading.test(heading) || previewHeading.test(plainHeading)) { previewContext = true; break; }
        if (mailViewHeading.test(heading) || mailViewHeading.test(plainHeading)) mailView = true;
        if (mailView && labels.size > 0) { previewContext = true; break; }
      }
      // innerText does not include generated ::after punctuation. The whole-text bare-label rule also catches those
      // cells, split labels, and dt/th/label columns without a colon; hidden text is excluded by the rendered reading.
      const label = bareLabel.exec(text)?.[1] ?? bareLabel.exec(plain)?.[1];
      if (label === undefined) continue;
      labels.add(label.toLowerCase());
      labelCells += 1;
      if (subjectLabel(label) || labels.size >= 2 || mailView || labelCells > 1_000) previewContext = true;
    }
    const quoteParts: string[] = [];
    let quoteCharacters = 0;
    if (!bounded) for (const node of elements) {
      if (!node.matches(quoteLike) || !contextVisible(node)) continue;
      let nested = false;
      for (let parent = composedParent(node); parent !== null; parent = composedParent(parent)) if (parent.matches(quoteLike)) { nested = true; break; }
      if (nested) continue;
      const text = textOf(node).trim();
      quoteCharacters += text.length + (quoteParts.length > 0 ? 1 : 0);
      if (quoteCharacters > 12_000 || bounded) { bounded = true; break; }
      quoteParts.push(text);
    }
    const quotedText = quoteParts.join("\n");
    // A bound reached during marker or quote extraction also refuses, never clears a partially read surface.
    previewContext ||= bounded;
    return {
      text: bodyText.slice(0, 12_000),
      codeControl: has('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="verification_code" i]'),
      pendingMarker: has('[data-verification-required="true"]'),
      verifiedMarker: has('[data-email-verified="true"], [data-verification-complete="true"]'),
      challenge: has('iframe[src*="captcha" i], .g-recaptcha, .h-captcha, .cf-turnstile'),
      logoutControl,
      loginForm,
      quotedText,
      anyLogoutControl,
      previewContext,
    };
  });
}

export async function emailVerificationEffect(page: Page): Promise<VerificationClassification> {
  return classifyEmailVerification(await emailVerificationSignals(page));
}

// ---------------------------------------------------------------------------------------------------------------------
// The CANDIDATE route's completion rule (mission VERIFLOW-EMAIL-CONFIRMATION-CLOSURE-20261025, wave 5b; LEAD DECISIONS
// section 14 and 14.1; effect-observer design section 3.3 A1-A6 as amended).
//
// What it observes is an honest site's explicit status for this run's own e-mail address, on the page the one admitted
// GET already reached. It is not causation (a status set out of band reads the same, R5) and not real-site
// compatibility: the loopback fixture's status line was written for this grammar, so a green fixture journey shows
// that the observer works on that surface only. Generic success text is never enough on this route.
// ---------------------------------------------------------------------------------------------------------------------

/** The fixed diagnostics of a CANDIDATE non-completion (contract b). Nothing else ever becomes a reason: no page text,
 * identity, URL, link or cookie. Precedence: rejected, then preexisting_session, then account_status_unproven, then
 * effect_unproven. echo_unverifiable (A5 exceeded a bound, LEAD DECISIONS 14.3 item 2) and then session_unchanged (C1,
 * 14.3 item 1b) are reported only when every other rule would have completed (14.3 item 5), so a page that another
 * rule refuses keeps that rule's code. */
export const EMAIL_VERIFICATION_OBSERVER_REASONS = [
  "email_verification:rejected",
  "email_verification:preexisting_session",
  "email_verification:account_status_unproven",
  "email_verification:effect_unproven",
  "email_verification:echo_unverifiable",
  "email_verification:session_unchanged",
] as const;
export type EmailVerificationObserverReason = (typeof EMAIL_VERIFICATION_OBSERVER_REASONS)[number];

/** The run's own identity, from the non-secret claim fields only (`credential.email`, `credential.loginIdentifier`),
 * every URL the dispatch navigated (the issued link, each redirect hop and the final page URL) and C1's reading
 * (`sessionChanged`, from canonicalOriginCookiesChanged; anything but exactly true counts as unchanged). All of it stays
 * in memory; none of it is returned. */
export type AccountBoundVerificationBinding = Readonly<{ email: unknown; loginIdentifier: unknown; navigatedUrls: ReadonlyArray<unknown>; sessionChanged?: unknown }>;

/**
 * `matched` names the identity a complete status assertion on the after page was bound to, whether or not another rule
 * then refused it; under section 14.1 only EMAIL can be a completion subject, so LOGIN_IDENTIFIER is never reported.
 * `genericSuccess` says the after page carries a completion statement of some kind (the legacy wording, or a status
 * assertion about any address). `reason` is null exactly when `verified` is true.
 */
export type AccountBoundVerificationClassification = Readonly<{
  verified: boolean; rejected: boolean; pending: boolean;
  matched: "EMAIL" | "LOGIN_IDENTIFIER" | null;
  genericSuccess: boolean;
  reason: EmailVerificationObserverReason | null;
}>;

// Placeholders stand for a bound identity occurrence on a normalised line. They are private-use code points; a line
// that already contains one is never read as an identity or as a completion.
const EMAIL_MARK = "";
const LOGIN_MARK = "";
const MARKS = /[]/u;
const MAX_STATUS_LINE = 300;

// Section 14.1: the whole line (trimmed, one trailing "." or "!") must BE the assertion. An optional possessive, an
// e-mail subject, the bound e-mail, an optional auxiliary, then verified or confirmed; a bare e-mail subject needs the
// auxiliary. Spaces only (lines are whitespace-collapsed after the raw tab refusal). No "activated", no account or
// login-identifier subject, no prefix, qualifier or quotation.
const EN_SUBJECT = "(?:e-?mail(?: address)?)";
const EN_AUX = "(?:has been|is now|is|was)";
const EN_VERB = "(?:verified|confirmed)";
const RU_SUBJECT = "(?:почта|адрес(?: электронной почты)?)";
const RU_AUX = "(?:был|была|было)";
const RU_VERB = "(?:подтвержд[её]н[ао]?)";
const statusAssertion = (mark: string) => new RegExp(
  `^(?:(?:your )?${EN_SUBJECT} ${mark}(?: ${EN_AUX})? ${EN_VERB}`
  + `|${mark} ${EN_AUX} ${EN_VERB}`
  + `|(?:(?:ваш|ваша) )?${RU_SUBJECT} ${mark}(?: ${RU_AUX})? ${RU_VERB}`
  + `|${mark} ${RU_AUX} ${RU_VERB})[.!]?$`, "u");
const EMAIL_STATUS_ASSERTION = statusAssertion(EMAIL_MARK);
// Only for the diagnostic: the same shape about any address (another account's, for example).
const ANY_ADDRESS_MARK = "";
const ANY_ADDRESS_STATUS_ASSERTION = statusAssertion(ANY_ADDRESS_MARK);
const EMAIL_LIKE = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
// A4: a line that names the signed-in account must name a bound identity and no other address.
const SIGNED_IN_AS = /\b(?:signed|logged) in as\b|(?<!\p{L})вы вошли как(?!\p{L})/u;
// m3: a negated, pending or conditional status phrase.
const STATUS_WORD = /verif|confirm|activat|подтвер|актив/u;
const NEGATED_STATUS = /\b(?:unconfirmed|unverified|unactivated|not (?:yet )?(?:been )?(?:confirmed|verified|activated))\b|n['’]t (?:yet )?(?:been )?(?:confirmed|verified|activated)\b|(?<!\p{L})(?:не ?подтвержд|неподтвержд|не ?активирован|неактивирован|не ?верифицирован)/u;
const EMAIL_SUBJECT_WORD = /\be-?mail\b|(?<!\p{L})(?:почт\p{L}*|адрес электронной)/u;
// SEC-W5-R0-05 (LEAD DECISIONS 14.3 item 3): pending wording anywhere on a status line, and the account subject.
const PENDING_CUE = /\b(?:requires?|required|needed|needs|outstanding|awaiting|pending)\b|(?<!\p{L})(?:ожида\p{L}*|требу\p{L}*)(?!\p{L})/u;
const ACCOUNT_SUBJECT_WORD = /\baccount\b|(?<!\p{L})(?:аккаунт\p{L}*|уч[её]тн\p{L}* запис\p{L}*|профил\p{L}*)(?!\p{L})/u;
// SEC-W5-R0-04 (LEAD DECISIONS 14.3 item 3), SEC-W5-R1-04 (14.5 item 3) and SEC-W5-R2-03 (14.7 item 3): a status line's
// neighbours. A line within the three preceding non-empty ones introduces it as an example, a preview, a template or a
// quotation, or is a mail header line; the previous line is a prefix; the next line continues its clause or, across a
// full stop, is a bare qualifier, also in parentheses.
const CONTEXT_WINDOW = 3;
const EXAMPLE_CUE = /\b(?:examples?|samples?|previews?|templates?|illustrat\p{L}*|demo(?:nstration)?s?|for instance|will show|will look like|would look like|you(?:['’]ll| will) (?:see|receive|get)|what we send|here(?:['’]s| is) what|once you)\b|\be\.\s?g\.|(?<!\p{L})(?:пример\p{L}*|например|образ[ец]\p{L}*|образц\p{L}*|шаблон\p{L}*|предпросмотр\p{L}*|демо\p{L}*|увидите|получите)(?!\p{L})/u;
const MAIL_HEADER_LINE = /^(?:from|to|subject|date|reply-to|от|кому|тема) ?:/u;
const PREFIX_END = /[:,;]$/u;
const QUOTE_END = /["'“”„‟«»‘’‚‛‹›「」『』]$/u;
const QUOTE_START = /^["'“”„‟«»‘’‚‛‹›「」『』]/u;
// A clause of its own on a qualifier line: a comma, semicolon or colon, or a spaced dash.
const OWN_CLAUSE = /[,;:]|\s[-–—]\s/u;
const BARE_QUALIFIER_WORDS = 8;
// SEC-W5-R1-04: an instruction line opens with an imperative status verb ("Verify your email address to continue.",
// "Resend confirmation email"); a governing or condition cue then governs the whole line.
const INSTRUCTION_START = /^(?:please )?(?:verify|confirm|activate|validate|re-?send|request)(?![\p{L}\p{N}])|^(?:пожалуйста,? )?(?:подтвердите|подтвердить|активируйте|активировать|отправить|отправьте|запросить|запросите)(?!\p{L})/u;
// SEC-W5-R2-03: what an instruction line without the e-mail word is about ("Resend confirmation link", "Confirm your
// address to continue.").
const INSTRUCTION_SUBJECT = /\b(?:address|link|code|account|inbox)\b|(?<!\p{L})(?:адрес\p{L}*|ссылк\p{L}*|код\p{L}*|аккаунт\p{L}*|уч[её]тн\p{L}* запис\p{L}*)(?!\p{L})/u;
const CONTINUING_START = /^[,;:)\]}»”’"'›」』…–—-]/u;
const QUALIFIER_START = /^(?:as|for|by|with|without|until|unless|once|when|whenever|if|after|before|but|and|or|only|pending|provided|subject|except|because|since|while|though|although|via|member|как|для|при|после|если|когда|но|и|или|только|кроме|пока|до)(?![\p{L}\p{N}])/iu;
// 14.13a (P0 worker author): default-ignorable code points (soft hyphen, zero-width characters, word joiner, bidi marks,
// variation selectors) are not rendered. A line made only of them is a blank line (boundLines skips it), and the A3
// window, m3, A4, A2's rejection text and the quote rule also read the text with them removed, never instead of the text
// as it is, so they only add refusals. Completion matching is unchanged by this rule. (Independent review 2026-11-02:
// U+FEFF is an exception to "a status line containing one is no status assertion" because JavaScript treats it as
// whitespace; a status line with a leading/trailing/space-replacing U+FEFF completes exactly as before this change,
// on both the parent and this code. No new completion path.)
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
const IDENTITY_BEFORE = /[\p{L}\p{N}._%+@-]/u;
const IDENTITY_AFTER = /[\p{L}\p{N}_@-]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

type BoundIdentities = Readonly<{ email: string | null; loginIdentifier: string | null }>;
type BoundLine = Readonly<{ tabbed: boolean; long: boolean; poisoned: boolean; text: string; cased: string; hasEmail: boolean; hasLogin: boolean }>;

/** NFKC, trim, lowercase; null for a missing value, whitespace or a control character inside it, a placeholder, an
 * EMAIL without "@" or a LOGIN_IDENTIFIER shorter than 8 characters (a short, generic username never binds). */
function boundIdentity(kind: "EMAIL" | "LOGIN_IDENTIFIER", value: unknown) {
  if (typeof value !== "string") return null;
  const normalized = value.normalize("NFKC").trim().toLowerCase();
  if (!normalized || /[\s\p{Cc}\p{Cf}]/u.test(normalized) || MARKS.test(normalized) || normalized.includes(ANY_ADDRESS_MARK)) return null;
  if (kind === "EMAIL") return normalized.includes("@") ? normalized : null;
  return Array.from(normalized).length >= 8 ? normalized : null;
}

/** The text as rendered: default-ignorable code points removed, then trimmed. */
function withoutIgnorable(text: string) {
  return text.replace(DEFAULT_IGNORABLE, "").trim();
}

function codePointBefore(text: string, index: number) {
  if (index <= 0) return "";
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index);
  }
  return text.slice(index - 1, index);
}
function codePointFrom(text: string, index: number) {
  const point = text.codePointAt(index);
  return point === undefined ? "" : String.fromCodePoint(point);
}

/** Replaces every bounded occurrence of `identity` (literal index search, never a regex built from it) by `mark`. An
 * occurrence is not preceded by a letter, digit or one of `._%+@-`, and not followed by a letter, digit, `_`, `@`,
 * `-`, or a `.` that continues with a letter or digit; so `x<id>` and `<id>.evil` do not count, a sentence-final
 * period does. */
function markIdentity(line: string, identity: string | null, mark: string) {
  if (!identity) return { text: line, found: false };
  let text = ""; let from = 0; let found = false;
  for (let at = line.indexOf(identity); at !== -1; at = line.indexOf(identity, at + 1)) {
    if (at < from) continue;
    const end = at + identity.length;
    const before = codePointBefore(line, at);
    const after = codePointFrom(line, end);
    const continues = after === "." && LETTER_OR_DIGIT.test(codePointFrom(line, end + 1));
    if ((before && IDENTITY_BEFORE.test(before)) || (after && IDENTITY_AFTER.test(after)) || continues) continue;
    text += line.slice(from, at) + mark; from = end; found = true;
  }
  return { text: text + line.slice(from), found };
}

/** innerText lines. The raw line is checked for table separators before anything else (a tab-joined row is never a
 * completion, 14.1 item 2); then NFKC, whitespace collapsed, trimmed, lower case, and the bound identities marked. A
 * line that is blank as rendered (only whitespace and default-ignorable code points, 14.13a) is skipped. The rendered
 * refusal-only reading removes those code points before NFKC and identity marking, so split identities bind there too. */
function boundLines(signals: Pick<VerificationSignals, "text">, identities: BoundIdentities, rendered = false): BoundLine[] {
  const raw = typeof signals.text === "string" ? signals.text.slice(0, 12_000) : "";
  const lines: BoundLine[] = [];
  for (const rawLine of raw.split(/\r\n|\n|\r/u)) {
    const sourceLine = rendered ? withoutIgnorable(rawLine) : rawLine;
    const cased = sourceLine.normalize("NFKC").replace(/\s+/gu, " ").trim();
    const normalized = cased.toLowerCase();
    if (!withoutIgnorable(normalized)) continue;
    const poisoned = MARKS.test(normalized) || normalized.includes(ANY_ADDRESS_MARK);
    const email = poisoned ? { text: normalized, found: false } : markIdentity(normalized, identities.email, EMAIL_MARK);
    const login = poisoned ? { text: email.text, found: false } : markIdentity(email.text, identities.loginIdentifier, LOGIN_MARK);
    lines.push({ tabbed: /[\t\v\f]/u.test(rawLine), long: rawLine.length > MAX_STATUS_LINE, poisoned, text: login.text, cased, hasEmail: email.found, hasLogin: login.found });
  }
  return lines;
}

/** A3 as amended by 14.1: the line is, as a whole, the bound e-mail's status assertion. */
function emailStatusAssertion(line: BoundLine) {
  return !line.tabbed && !line.long && !line.poisoned && line.hasEmail && EMAIL_STATUS_ASSERTION.test(line.text);
}

/** For the diagnostic only: a status assertion about any address (tabs collapsed), so another account's status line
 * reads as a completion statement that is not this account's. */
function anyAddressStatusAssertion(line: BoundLine) {
  const text = line.text.replaceAll(EMAIL_MARK, ANY_ADDRESS_MARK).replace(EMAIL_LIKE, ANY_ADDRESS_MARK);
  return ANY_ADDRESS_STATUS_ASSERTION.test(text);
}

/**
 * SEC-W5-R0-04, SEC-W5-R1-04 and SEC-W5-R2-03 (14.1 item 1 across rendered lines): the status line at `index` is not,
 * as a whole, the assertion when
 * - the previous non-empty line ends with ":", "," or ";" (a label or prefix such as "Example receipt:" or "Thanks,");
 * - any of the three preceding non-empty lines starts or ends with a quotation mark, reads as an example, preview or
 *   template (example, sample, preview, template, illustration, demo, for instance, e.g., "will show", "will look like",
 *   "you'll see", "you will receive", "what we send", "here is what", "once you", пример, например, образец, шаблон,
 *   предпросмотр, демо, увидите, получите), or is a mail header line (From:, To:, Subject:, Date:, Reply-To:, От:,
 *   Кому:, Тема:);
 * - the next line continues its clause: it starts with a continuing mark (",", ";", ":", a closing bracket or quotation
 *   mark, an ellipsis or a dash) or with a lowercase qualifier word (as, for, by, with, until, only, member, для, при and
 *   the like); or it is a bare qualifier in any case, even after a full stop: a qualifier word, no clause of its own (no
 *   comma, semicolon, colon or spaced dash) and at most eight words ("As a seller (KYC level 1)."), or a parenthesis
 *   that opens with a lowercase letter or a qualifier word ("(as a seller)", "(for your trial account)"); or, when the
 *   status line has no full stop of its own, it starts with any lowercase letter or "(". Any other capitalised or code
 *   line after a full stop starts something new ("(Change e-mail address)").
 * The caller also applies it to the lines with default-ignorable code points removed (14.13a).
 */
function statusContextRefuses(lines: ReadonlyArray<BoundLine>, index: number) {
  const previous = lines[index - 1];
  if (previous && PREFIX_END.test(previous.text)) return true;
  for (let back = 1; back <= CONTEXT_WINDOW && index - back >= 0; back += 1) {
    const line = lines[index - back]!;
    if (QUOTE_START.test(line.text) || QUOTE_END.test(line.text) || EXAMPLE_CUE.test(line.text) || MAIL_HEADER_LINE.test(line.text)) return true;
  }
  const next = lines[index + 1];
  if (!next) return false;
  const lowercase = /^\p{Ll}/u.test(next.cased);
  if (CONTINUING_START.test(next.cased) || (lowercase && QUALIFIER_START.test(next.cased))) return true;
  if (QUALIFIER_START.test(next.cased) && !OWN_CLAUSE.test(next.cased) && next.cased.split(" ").length <= BARE_QUALIFIER_WORDS) return true;
  if (next.cased.startsWith("(") && (/^\p{Ll}/u.test(next.cased.slice(1)) || QUALIFIER_START.test(next.cased.slice(1)))) return true;
  return !/[.!]$/u.test(lines[index]!.text) && (lowercase || next.cased.startsWith("(") || QUALIFIER_START.test(next.cased));
}

/** SEC-W5-R0-04: the bound e-mail occurs inside a visible quote-like container (blockquote, q, pre, code, samp), in a
 * quoted line as it is or as rendered (14.13a). */
function quotesBoundEmail(signals: Pick<VerificationSignals, "quotedText">, email: string | null) {
  if (!email || typeof signals.quotedText !== "string") return false;
  return signals.quotedText.slice(0, 12_000).split(/\r\n|\n|\r/u).some((line) => {
    const normalized = line.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
    const rendered = withoutIgnorable(line).normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
    return markIdentity(normalized, email, EMAIL_MARK).found || markIdentity(rendered, email, EMAIL_MARK).found;
  });
}

/** A4: a "signed in as" line that names no bound identity, or another address beside one. */
function namesAnotherAccount(line: BoundLine) {
  if (!SIGNED_IN_AS.test(line.text)) return false;
  return !(line.hasEmail || line.hasLogin) || new RegExp(EMAIL_LIKE.source, "u").test(line.text);
}

/**
 * m3: a negated, pending or conditional status phrase
 * - about a bound identity (EMAIL or LOGIN_IDENTIFIER): any negation, question, governing, clause or pending cue on the
 *   line;
 * - of an e-mail subject, with or without the identity (SEC-W5-R0-05): a negation, a question or pending wording
 *   anywhere, a governing cue before or in its status word, a clause cue in the rest of that clause, or a condition
 *   cue after it (the legacy reading's cue sets, so "..., you can now log in" stays a completion); and an instruction
 *   line (SEC-W5-R1-04), one that opens with an imperative status verb ("Verify your email address to continue.",
 *   "Resend confirmation email", "Подтвердите адрес электронной почты"), whose governing and condition cues govern the
 *   whole line;
 * - an instruction line without the e-mail word whose subject is an address, a link, a code, an account or an inbox
 *   (SEC-W5-R2-03: "Resend confirmation link", "Confirm your address to continue.");
 * - of an account subject (SEC-W5-R0-05): a negation or pending wording ("Your account is not yet confirmed.").
 */
function contradictsStatus(line: BoundLine) {
  const identity = line.hasEmail || line.hasLogin;
  const status = STATUS_WORD.exec(line.text);
  if (identity && status
    && (NEGATED_STATUS.test(line.text) || line.text.includes("?") || GOVERNING_CUE.test(line.text) || CLAUSE_CUE.test(line.text) || PENDING_CUE.test(line.text))) return true;
  if (EMAIL_SUBJECT_WORD.test(line.text)) {
    if (NEGATED_STATUS.test(line.text)) return true;
    if (status) {
      const end = status.index + status[0].length;
      const rest = line.text.slice(end);
      const clauseEnd = rest.search(CLAUSE_END);
      const clauseRest = clauseEnd === -1 ? rest : rest.slice(0, clauseEnd);
      if (line.text.includes("?") || PENDING_CUE.test(line.text) || GOVERNING_CUE.test(line.text.slice(0, end)) || CLAUSE_CUE.test(clauseRest) || CONDITION_CUE.test(rest)) return true;
      if (INSTRUCTION_START.test(line.text)) return true;
    }
  }
  if (status !== null && INSTRUCTION_START.test(line.text) && INSTRUCTION_SUBJECT.test(line.text)) return true;
  return status !== null && ACCOUNT_SUBJECT_WORD.test(line.text) && (NEGATED_STATUS.test(line.text) || PENDING_CUE.test(line.text));
}

/** A1: an authenticated surface is a visible logout control with no visible login form. Necessary only, never
 * sufficient; a missing page read counts as false. */
function authenticatedSurface(signals: VerificationSignals) {
  return signals.logoutControl === true && signals.loginForm !== true;
}

/** M1's reading of the "/" anchor (SEC-W5-R2-04): A1's strict control or the broad one (anyLogoutControl), with no
 * visible login form. Broader than A1 on purpose: it only refuses. */
function preauthenticatedAnchor(signals: VerificationSignals) {
  return (signals.logoutControl === true || signals.anyLogoutControl === true) && signals.loginForm !== true;
}

// A5, the echo guard (LEAD DECISIONS 14 m2, 14.3 item 2, 14.5 item 1 and 14.6 item 1; SEC-W5-R0-01, SEC-W5-R1-01,
// SEC-W5-R2-01, FBPA-W5-R2-01). Its bounds are fixed and small; exceeding one refuses (echo_unverifiable), it never skips
// what it could not check. Its encodings are 14.6 item 1's list (see classifyAccountBoundEmailVerification); others are R3b.
const ECHO_MAX_URLS = 64;
const ECHO_MAX_URL_LENGTH = 16_384;
const ECHO_MAX_DECODING_ROUNDS = 4;
const ECHO_MAX_BINARY_DEPTH = 2;
const ECHO_MAX_VIEWS = 2_048;
const ECHO_MAX_VIEW_CHARACTERS = 2_000_000;
const ECHO_MAX_INFLATED_BYTES = 65_536;
// Every inflation the search attempts (each stream start of each decoding, SEC-W5-R3-01, and each second-layer test,
// SEC-W5-R4-03), across all views.
const ECHO_MAX_INFLATIONS = 8_192;
// The zlib or gzip header positions after byte 0 of one inflated output that the second-layer test tries (SEC-W5-R4-03,
// LEAD DECISIONS 14.11 item 3); an output with more of them refuses.
const ECHO_MAX_INNER_HEADERS = 64;
// The sync-flush markers (00 00 ff ff, the empty stored block a Z_SYNC_FLUSH ends with) of one second layer's deflate body
// that the second-layer test inflates up to (FBPA-W5-R5-02, LEAD DECISIONS 14.13 item 2); a body with more refuses.
const SYNC_FLUSH_MARKER = Buffer.from([0x00, 0x00, 0xff, 0xff]);
const ECHO_MAX_SYNC_FLUSH_MARKERS = 4;
const ECHO_MIN_RUN = 8;
// Characters of the base64 and base64url alphabets that also separate a value from what precedes it: a path ("/"), a
// prefix ("state_", "confirmed-") or a "+" (SEC-W5-R3-01).
const RUN_SEPARATORS = "+/-_";
const BASE64_RUN = /[A-Za-z0-9+/_-]{8,}/gu;
const HEX_RUN = /[0-9A-Fa-f]{8,}/gu;
const BASE64_VALUES = new Map(Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", (char, index) => [char, index] as const).concat([["-", 62], ["_", 63]]));
// A character that is not text: an invalid UTF-8 sequence (U+FFFD after decoding) or a control character.
const NOT_TEXT = /[�\p{Cc}]/u;

type EchoReading = "ECHOED" | "CLEAR" | "UNVERIFIABLE";
type EchoView = Readonly<{ text: string; depth: number }>;
/** A byte offset where a compressed stream may start, and whether raw deflate (which has no header) is tried there. */
type StreamStart = Readonly<{ at: number; raw: boolean }>;
/** One binary decoding of a run and the byte offsets inside it where a compressed stream may start (streamStarts). */
type RunDecoding = Readonly<{ bytes: Buffer; starts: ReadonlyArray<StreamStart> }>;

/** Every valid %XX run decoded as UTF-8 (an invalid sequence becomes U+FFFD); a stray or malformed "%" stays as it is,
 * so it cannot stop the decoding of the rest. "+" is left alone. */
function percentDecoded(value: string) {
  return value.replace(/(?:%[0-9a-f]{2})+/giu, (run) => Buffer.from(run.replace(/%/gu, ""), "hex").toString("utf8"));
}

const JSON_SHORT_ESCAPES: Readonly<Record<string, string>> = { "\"": "\"", "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
/** One round of JSON string escapes undone (LEAD DECISIONS 14.6 item 1, the JSON-unescape view): \uXXXX (so
 * System.Text.Json's "\u002B" for "+" and an escaped "@"), and \/ (PHP json_encode), \" \\ \b \f \n \r \t. A malformed
 * escape stays as it is. */
function jsonUnescaped(value: string) {
  return value.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/gu, (_escape, code: string | undefined, short: string | undefined) =>
    code !== undefined ? String.fromCharCode(Number.parseInt(code, 16)) : JSON_SHORT_ESCAPES[short ?? ""] ?? "");
}

/** A run of base64 or base64url characters decoded from its first character, whatever its padding or alphabet mix. */
function base64RunBytes(run: string) {
  const bytes: number[] = [];
  let buffer = 0; let bits = 0;
  for (const char of run) {
    buffer = (buffer << 6) | (BASE64_VALUES.get(char) ?? 0); bits += 6;
    if (bits >= 8) { bits -= 8; bytes.push((buffer >> bits) & 0xff); buffer &= (1 << bits) - 1; }
  }
  return Buffer.from(bytes);
}

/**
 * Every binary decoding of the base64/base64url and hex runs in `text`: each base64 run at all four character offsets
 * and each hex run at both. That aligns the bytes of every value in a run, whatever glued prefix or separator precedes
 * it (".", ":", "~", "|", ",", "--", "=" or "&" split the runs), so text is found as a substring. A compressed stream
 * must also be inflated from its first byte, which a glued prefix moves past byte 0 (SEC-W5-R3-01: '/', '-' and '_' are
 * base64url characters, so "/account/confirmed/<v>", "state_<v>" or "confirmed-<v>" is one run), so each decoding
 * carries its stream starts (streamStarts): byte 0, the byte right after each separator character of the run ("+", "/",
 * "-", "_") that this decoding's alignment puts on a byte boundary (LEAD DECISIONS 14.9 item 1 re-decodes after each
 * "/"; inflating at the aligned byte is the same stream, and its text is already in this decoding), and every zlib or
 * gzip header inside it.
 */
function runDecodings(text: string): RunDecoding[] {
  const decodings: RunDecoding[] = [];
  for (const run of text.match(BASE64_RUN) ?? []) {
    for (let offset = 0; offset < 4 && run.length - offset >= ECHO_MIN_RUN; offset += 1) {
      const separated: number[] = [];
      for (let at = offset; at < run.length; at += 1) {
        // The value behind a separator starts at character at + 1, which is on a byte boundary of this decoding when
        // (at + 1 - offset) is a multiple of four characters (three bytes).
        if (RUN_SEPARATORS.includes(run[at]!) && (at + 1 - offset) % 4 === 0 && run.length - at - 1 >= ECHO_MIN_RUN) separated.push(((at + 1 - offset) / 4) * 3);
      }
      const bytes = base64RunBytes(run.slice(offset));
      decodings.push({ bytes, starts: streamStarts(bytes, separated) });
    }
  }
  for (const run of text.match(HEX_RUN) ?? []) {
    for (let offset = 0; offset < 2; offset += 1) {
      const bytes = Buffer.from(run.slice(offset, offset + Math.floor((run.length - offset) / 2) * 2), "hex");
      decodings.push({ bytes, starts: streamStarts(bytes, []) });
    }
  }
  return decodings;
}

/** A zlib stream header (RFC 1950) at byte `at`: deflate method, a window of at most 32 KiB, and a valid check value. */
function zlibHeader(bytes: Buffer, at = 0) {
  return bytes.length - at >= 2 && (bytes[at]! & 0x0f) === 8 && bytes[at]! >> 4 <= 7 && ((bytes[at]! << 8) | bytes[at + 1]!) % 31 === 0;
}
/** A gzip member header (RFC 1952) at byte `at`: the magic bytes and the deflate method. */
function gzipHeader(bytes: Buffer, at = 0) {
  return bytes.length - at >= 3 && bytes[at] === 0x1f && bytes[at + 1] === 0x8b && bytes[at + 2] === 8;
}
/** A zlib or gzip header at byte `at` of bytes long enough to carry anything: a header, at least one block and a
 * trailer. */
function compressedStream(bytes: Buffer, at = 0) {
  return bytes.length - at >= 8 && (gzipHeader(bytes, at) || zlibHeader(bytes, at));
}

/** Where a compressed stream may start in a decoding (SEC-W5-R3-01, LEAD DECISIONS 14.9 item 1): byte 0 and the given
 * separator starts, each inflated as any decoding is (gzip or zlib by its header, else raw deflate), and every later byte
 * where a zlib or gzip header begins (compressedStream), inflated only as that stream, so a value glued behind letters
 * is inflated too. A raw deflate stream has no header: glued behind letters with no separator it is not found (residual
 * R3b, LEAD DECISIONS 14.10 item 2). */
function streamStarts(bytes: Buffer, separated: ReadonlyArray<number>): StreamStart[] {
  const starts = new Map<number, boolean>([[0, true]]);
  for (const start of separated) if (start > 0 && start < bytes.length) starts.set(start, true);
  for (let at = 1; at + 8 <= bytes.length; at += 1) if (!starts.has(at) && compressedStream(bytes, at)) starts.set(at, false);
  return [...starts].sort(([left], [right]) => left - right).map(([at, raw]) => ({ at, raw }));
}

/**
 * The bounded inflation of one binary decoding (FBPA-W5-R1-01, LEAD DECISIONS 14.5 item 1): gzip when it starts with a
 * gzip header, zlib when it starts with a zlib header, otherwise (and after a failed header attempt) raw deflate, which
 * has no header, unless `raw` is false (a header-scan start, 14.9 item 1). At most 64 KiB of output; a truncated stream yields what it decoded (sync flush). "BOUNDED" when the
 * output passes the cap (the search refuses), null when nothing inflates (a failed decoding is no decoding).
 */
function inflated(bytes: Buffer, raw = true): Buffer | "BOUNDED" | null {
  if (bytes.length < 2) return null;
  const options = { maxOutputLength: ECHO_MAX_INFLATED_BYTES, finishFlush: zlibConstants.Z_SYNC_FLUSH };
  const attempts: Array<() => Buffer> = [];
  if (gzipHeader(bytes)) attempts.push(() => gunzipSync(bytes, options));
  if (zlibHeader(bytes)) attempts.push(() => inflateSync(bytes, options));
  if (raw) attempts.push(() => inflateRawSync(bytes, options));
  for (const attempt of attempts) {
    try {
      const output = attempt();
      if (output.length > 0) return output;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ERR_BUFFER_TOO_LARGE") return "BOUNDED";
    }
  }
  return null;
}

/** The deflate body of a zlib stream (after its 2-byte header and a preset-dictionary id) or a gzip member (after its
 * header and its optional extra field, name, comment and header CRC); null when the header runs past the bytes. */
function deflateBody(stream: Buffer) {
  if (!gzipHeader(stream)) return stream.subarray((stream[1]! & 0x20) !== 0 ? 6 : 2);
  const flags = stream[3] ?? 0;
  let at = 10;
  if ((flags & 0x04) !== 0) at += 2 + ((stream[at] ?? 0) | ((stream[at + 1] ?? 0) << 8));
  for (const flag of [0x08, 0x10]) {
    if ((flags & flag) === 0) continue;
    const end = stream.indexOf(0, at);
    if (end === -1) return null;
    at = end + 1;
  }
  if ((flags & 0x02) !== 0) at += 2;
  return at < stream.length ? stream.subarray(at) : null;
}

/**
 * FBPA-W5-R2-01, FBPA-W5-R3-01 and SEC-W5-R4-03 (LEAD DECISIONS 14.6 item 1, 14.8 item 1, 14.11 item 3): whether an
 * inflated output is itself a second compression layer, which spends the one-layer inflate budget. It is when a zlib or
 * gzip stream that inflates leniently (secondLayerAt) starts at its byte 0, or at any later zlib or gzip header position
 * inside it: a versioned or length-prefixed token glues the inner stream behind a short prefix ("v1:", a type byte, a
 * length). At most 64 header positions after byte 0 are tried; an output with more refuses rather than skipping the rest
 * (stricter than 14.11 item 3, which bounds the count). Each test spends the search's inflation budget (`spend` false:
 * the budget is spent, which refuses too). A random-byte decoding whose output merely holds a header has a body that does
 * not decode, so random tokens stay clear (the GREEN pin in the tests).
 */
function secondLayer(output: Buffer, spend: () => boolean) {
  if (secondLayerAt(output, spend)) return true;
  let tried = 0;
  for (let at = 1; at + 8 <= output.length; at += 1) {
    if (!compressedStream(output, at)) continue;
    tried += 1;
    if (tried > ECHO_MAX_INNER_HEADERS || secondLayerAt(output.subarray(at), spend)) return true;
  }
  return false;
}

/**
 * Whether `stream` starts with a zlib or gzip header and a lenient inflate (the first layer's options: Z_SYNC_FLUSH and
 * the output cap) decodes it without error into non-empty output, or passes the cap; its check value is not required, so
 * a truncated or sync-flushed inner stream counts (FBPA-W5-R3-01). SEC-W5-R3-03 (refusal-only, beyond 14.8 item 1): so
 * does a stream whose deflate body (deflateBody) decodes the same way as raw deflate, which a wrong check value or other
 * data after a final block does not stop. FBPA-W5-R5-02 (LEAD DECISIONS 14.13 item 2): when both fail, so does a stream
 * whose deflate body decodes the same way up to one of its first four sync-flush markers (00 00 ff ff, where a sync-flushed
 * stream with no final block ends before the data a token puts after it); a body with a fifth marker counts too, rather
 * than skipping it. Every attempt spends the search's inflation budget; an attempt past it counts as decoding (it
 * refuses).
 */
function secondLayerAt(stream: Buffer, spend: () => boolean) {
  if (!compressedStream(stream)) return false;
  const options = { maxOutputLength: ECHO_MAX_INFLATED_BYTES, finishFlush: zlibConstants.Z_SYNC_FLUSH };
  const decodes = (inflate: () => Buffer) => {
    if (!spend()) return true;
    try {
      return inflate().length > 0;
    } catch (error) {
      return (error as { code?: unknown } | null)?.code === "ERR_BUFFER_TOO_LARGE";
    }
  };
  if (decodes(() => (gzipHeader(stream) ? gunzipSync : inflateSync)(stream, options))) return true;
  const body = deflateBody(stream);
  if (body === null) return false;
  if (decodes(() => inflateRawSync(body, options))) return true;
  // FBPA-W5-R5-02 (LEAD DECISIONS 14.13 item 2): a sync-flushed stream has no final block, so data after it (a MAC, an
  // expiry, padding) breaks both inflates above; its body up to one of its sync-flush markers still decodes.
  let markers = 0;
  for (let at = body.indexOf(SYNC_FLUSH_MARKER); at !== -1; at = body.indexOf(SYNC_FLUSH_MARKER, at + 1)) {
    markers += 1;
    if (markers > ECHO_MAX_SYNC_FLUSH_MARKERS) return true;
    if (decodes(() => inflateRawSync(body.subarray(0, at + SYNC_FLUSH_MARKER.length), options))) return true;
  }
  return false;
}

/** The longest stretch of text characters (no invalid UTF-8, no control character) in a decoding. */
function textStretch(bytes: Buffer) {
  let longest = 0; let current = 0;
  for (const char of bytes.toString("utf8")) {
    current = NOT_TEXT.test(char) ? 0 : current + char.length;
    if (current > longest) longest = current;
  }
  return longest;
}

/**
 * At the binary-depth bound (SEC-W5-R1-01, LEAD DECISIONS 14.5 item 1, 14.6 item 1): whether a run that is not decoded
 * further could still carry the identity. It could when one of its decodings holds a stretch of text at least `minimum`
 * characters long (the shorter of the identity's local part and domain), starts with a zlib or gzip header, or inflates,
 * from any of its stream starts (SEC-W5-R3-01), into such a stretch, past the inflation cap, or into another zlib or
 * gzip stream (FBPA-W5-R2-01). `inflate` is the search's budgeted inflation (null past the budget, which itself refuses).
 * A random-byte token decodes to none of these, so it stays clear.
 */
function mayCarryIdentity(decoding: RunDecoding, minimum: number, inflate: (bytes: Buffer, raw: boolean) => Buffer | "BOUNDED" | null, spend: () => boolean) {
  if (compressedStream(decoding.bytes)) return true;
  if (textStretch(decoding.bytes) >= minimum) return true;
  return decoding.starts.some((start) => {
    const output = inflate(decoding.bytes.subarray(start.at), start.raw);
    return output === "BOUNDED" || (output !== null && (textStretch(output) >= minimum || secondLayer(output, spend)));
  });
}

/** The part of a navigated URL that the link or a redirect can carry: everything after its own origin. Every navigated
 * URL is on the canonical origin (the guard refuses any other, and any credentials), so the origin echoes nothing; an
 * unparsable value, or one whose text does not start with its origin, is kept whole. */
function urlRest(value: string) {
  try {
    const origin = new URL(value).origin;
    if (origin !== "null" && value.startsWith(origin)) return value.slice(origin.length);
  } catch { /* not a URL: kept whole */ }
  return value;
}

/**
 * The bounded views of the navigated URLs the echo search reads. Each URL's rest, raw, and every text reached from it by
 * up to four decoding rounds, each round a lenient percent-decoding or a JSON-unescape (14.6 item 1); a text that a
 * fifth round would still change is beyond the bound. Each such text also has a same-depth sibling with all whitespace
 * removed (SEC-W5-R2-01, LEAD DECISIONS 14.7 item 1: a line-wrapped base64 value, Ruby encode64, Python encodebytes,
 * Java MIME or PHP chunk_split, joins back into one run, also when its line breaks were percent-encoded or
 * JSON-escaped). For every view up to two binary layers
 * deep: every binary decoding of its base64 and hex runs (runDecodings) as UTF-8 text, plus the bounded inflation of
 * each one that inflates from one of its stream starts (zlib, gzip or raw deflate; FBPA-W5-R1-01, SEC-W5-R3-01; one
 * layer). Nothing is split or capped before the whole URL is read. Every bound refuses (`bounded`), none clears
 * (SEC-W5-R1-01): too many or too long URLs, a fifth decoding round, the view budget, the inflation budget, an
 * inflation past its cap, an inflated output that is itself a zlib or gzip stream, at its byte 0 or behind a prefix
 * (a second layer, FBPA-W5-R2-01, FBPA-W5-R3-01, SEC-W5-R4-03), and, at the binary-depth bound, a run that could still
 * carry the identity (mayCarryIdentity, given the shortest identity part `minimum`).
 */
function echoViews(navigatedUrls: ReadonlyArray<unknown>, minimum: number): Readonly<{ views: EchoView[]; bounded: boolean }> {
  const urls = navigatedUrls.filter((url): url is string => typeof url === "string" && url.length > 0);
  let bounded = navigatedUrls.length > ECHO_MAX_URLS;
  const queue: EchoView[] = urls.slice(0, ECHO_MAX_URLS).map((url) => ({ text: url, depth: 0 }));
  const views: EchoView[] = [];
  const seen = new Set<string>();
  const expanded = new Set<string>();
  let characters = 0;
  let inflations = 0;
  const spend = () => {
    inflations += 1;
    if (inflations > ECHO_MAX_INFLATIONS) { bounded = true; return false; }
    return true;
  };
  const inflate = (bytes: Buffer, raw: boolean) => (spend() ? inflated(bytes, raw) : null);
  while (queue.length > 0) {
    const item = queue.shift()!;
    let start = item.depth === 0 ? urlRest(item.text) : item.text;
    // A decoded view is never longer than its source, and an inflated one is capped, so only a URL is cut here.
    if (item.depth === 0 && start.length > ECHO_MAX_URL_LENGTH) { bounded = true; start = start.slice(0, ECHO_MAX_URL_LENGTH); }
    const texts: Array<readonly [text: string, rounds: number]> = [[start, 0]];
    while (texts.length > 0) {
      const [text, rounds] = texts.shift()!;
      if (expanded.has(text)) continue;
      expanded.add(text);
      const joined = text.replace(/\s+/gu, "");
      for (const current of joined === text ? [text] : [text, joined]) {
        if (seen.has(current)) continue;
        seen.add(current);
        characters += current.length;
        if (views.length >= ECHO_MAX_VIEWS || characters > ECHO_MAX_VIEW_CHARACTERS) return { views, bounded: true };
        views.push({ text: current, depth: item.depth });
        if (item.depth < ECHO_MAX_BINARY_DEPTH) {
          for (const decoding of runDecodings(current)) {
            queue.push({ text: decoding.bytes.toString("utf8"), depth: item.depth + 1 });
            for (const start of decoding.starts) {
              const output = inflate(decoding.bytes.subarray(start.at), start.raw);
              if (output === "BOUNDED") bounded = true;
              else if (output) {
                // One inflate layer is the budget (FBPA-W5-R2-01, LEAD DECISIONS 14.6 item 1): an output that is itself
                // a zlib or gzip stream, also behind a prefix (SEC-W5-R4-03), is a second layer, which is never searched
                // and never cleared. Its bytes are read before the lossy text view below is made of them.
                if (secondLayer(output, spend)) bounded = true;
                queue.push({ text: output.toString("utf8"), depth: item.depth + 1 });
              }
            }
          }
          if (queue.length + views.length > ECHO_MAX_VIEWS) return { views, bounded: true };
        } else if (!bounded && runDecodings(current).some((decoding) => mayCarryIdentity(decoding, minimum, inflate, spend))) {
          bounded = true;
        }
      }
      for (const next of [percentDecoded(text), text.includes("\\") ? jsonUnescaped(text) : text]) {
        if (next === text) continue;
        if (rounds + 1 > ECHO_MAX_DECODING_ROUNDS) { bounded = true; continue; }
        texts.push([next, rounds + 1]);
      }
    }
  }
  return { views, bounded };
}

/** A needle's UTF-8 bytes as they appear inside an encoding: hex in lower and upper case, and base64 and base64url at
 * each of the three byte alignments, keeping only the characters its own bytes determine (the edges trimmed). */
function encodedForms(value: string) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length < 3) return [];
  const forms = new Set([bytes.toString("hex"), bytes.toString("hex").toUpperCase()]);
  for (let shift = 0; shift < 3; shift += 1) {
    const encoded = Buffer.concat([Buffer.alloc(shift), bytes]).toString("base64");
    const core = encoded.slice(Math.ceil((8 * shift) / 6), Math.floor((8 * (shift + bytes.length)) / 6));
    if (core.length >= 4) { forms.add(core); forms.add(core.replace(/\+/gu, "-").replace(/\//gu, "_")); }
  }
  return [...forms];
}

/**
 * A5 (m2, 14.3 item 2, 14.5 item 1, 14.6 item 1): whether the matched e-mail identity is echoed by the navigated URLs:
 * the whole address, or both its local part and its domain (split over parameters or hops), found literally (NFKC,
 * case-insensitive) in any view, or as an encoded substring (encodedForms; the identity in its claimed, lower and upper
 * case) of any view, so the address one encoding past the last decoded layer is found too. ECHOED wins over a bound;
 * UNVERIFIABLE when nothing was found but a bound was exceeded. Only the matched identity is searched, so an honest
 * login=<username> parameter (J3d) is no echo.
 */
function identityEcho(identity: string, claimed: unknown, navigatedUrls: ReadonlyArray<unknown>): EchoReading {
  const at = identity.lastIndexOf("@");
  const local = identity.slice(0, at);
  const domain = identity.slice(at + 1);
  const { views, bounded } = echoViews(navigatedUrls, Math.max(1, Math.min(local.length, domain.length)));
  const spellings = new Set([identity, identity.toUpperCase(), typeof claimed === "string" ? claimed.normalize("NFKC").trim() : identity]);
  const formsOf = (part: (spelling: string) => string) => [...new Set([...spellings].flatMap((spelling) => encodedForms(part(spelling))))];
  const identityForms = formsOf((spelling) => spelling);
  const localForms = formsOf((spelling) => spelling.slice(0, spelling.lastIndexOf("@")));
  const domainForms = formsOf((spelling) => spelling.slice(spelling.lastIndexOf("@") + 1));
  const found = (needle: string, forms: ReadonlyArray<string>) => needle.length > 0 && views.some((view) => view.text.normalize("NFKC").toLowerCase().includes(needle)
    || forms.some((form) => view.text.includes(form)));
  if (found(identity, identityForms) || (found(local, localForms) && found(domain, domainForms))) return "ECHOED";
  return bounded ? "UNVERIFIABLE" : "CLEAR";
}

type StorageCookie = Readonly<{ key: string; value: string }>;

/** The cookies of a storageState that apply to `host`: a host-only cookie of exactly that host, or a domain cookie
 * (leading dot) of that host or a parent of it. Keyed by name, domain and path; null when the state is malformed. */
function hostCookies(state: unknown, host: string): StorageCookie[] | null {
  const cookies = state !== null && typeof state === "object" ? (state as { cookies?: unknown }).cookies : undefined;
  if (!Array.isArray(cookies)) return null;
  const applying: StorageCookie[] = [];
  for (const cookie of cookies) {
    if (cookie === null || typeof cookie !== "object") continue;
    const { name, value, domain, path } = cookie as { name?: unknown; value?: unknown; domain?: unknown; path?: unknown };
    if (typeof name !== "string" || typeof value !== "string" || typeof domain !== "string") continue;
    const lowered = domain.trim().toLowerCase();
    const bare = lowered.replace(/^\./u, "");
    if (!bare) continue;
    const applies = lowered.startsWith(".") ? host === bare || host.endsWith(`.${bare}`) : host === bare;
    if (applies) applying.push({ key: `${name}\u0000${bare}\u0000${typeof path === "string" ? path : "/"}`, value });
  }
  return applying;
}

/**
 * C1 (LEAD DECISIONS 14.3 item 1b; SEC-W5-R0-02 (b), SEC-W5-R0-03): whether the canonical origin's cookie set changed
 * between the storageState the worker captured before admission and the one after the landing: a cookie that is new
 * (by name, domain and path) or whose value changed. A removed cookie or a changed expiry is not a change; another
 * origin's cookie never counts; a malformed state or origin reads as unchanged. Compared in memory only; the result is
 * one boolean, and no cookie name, value or domain is ever returned, logged or persisted. Refusal-only: a change is
 * necessary for a CANDIDATE completion and never sufficient (a cookie or a session is not a verification). It refuses
 * only a landing that changes no cookie: a pending-registration template that sets any cookie is residual R4, and on a
 * site that changes a cookie on every GET it does not discriminate (LEAD DECISIONS 14.5 items 4 and 5).
 */
export function canonicalOriginCookiesChanged(before: unknown, after: unknown, canonicalOrigin: unknown): boolean {
  if (typeof canonicalOrigin !== "string") return false;
  let host: string;
  try { host = new URL(canonicalOrigin).hostname.toLowerCase(); } catch { return false; }
  if (!host) return false;
  const previous = hostCookies(before, host);
  const current = hostCookies(after, host);
  if (!previous || !current) return false;
  const earlier = new Map(previous.map((cookie) => [cookie.key, cookie.value] as const));
  return current.some((cookie) => earlier.get(cookie.key) !== cookie.value);
}

/**
 * The CANDIDATE route's completion rule. Verified only when all of these hold:
 * - M1: the fresh "/" anchor read before dispatch showed no logout control, strict or broad (anyLogoutControl, a
 *   logout link included; SEC-W5-R2-04), beside no login form (a deliberate, conservative coverage restriction, section
 *   14.1 item 3; it is not a claim that a session disproves a status); any server-side session or pending-registration
 *   state that "/" does not reveal escapes it, which C1 narrows only for a landing that changes no cookie;
 * - A1: the after page is an authenticated surface (a strict, genuinely visible logout form or native logout button
 *   outside user content, never a link, LEAD DECISIONS 14.6a; see emailVerificationSignals; and no visible login form);
 * - A2: no rejection text, code control, pending marker or challenge on it (the legacy reads; markers only refuse);
 * - A3: one whole line is the bound e-mail's status assertion (section 14.1), never a tab-joined row, never introduced
 *   as an example, preview, template or quotation, or preceded by a mail header line, within the three lines above, nor
 *   as a prefix by the line above, never continued or qualified by the line below (each neighbour also read as rendered,
 *   without default-ignorable code points, and a line of only those is blank; 14.13a), the bound e-mail is in no visible
 *   quote-like container, and no page-level preview cue is present (14.13/14.13b/14.13c): any qualifying preview/template/
 *   sample/example heading, any two distinct recognized mail-header labels, a recognized Subject/Тема label alone,
 *   or one recognized header plus an explicit mail-view heading (14.13c).
 *   Notification/Notifications alone and one Date label without a mail-view heading are not page-level cues. Display:contents headings, labels
 *   and quotes use the nearest rendered ancestor's visibility. Coverage cost: an honest account page that includes
 *   these cues anywhere also stops uncertain. Other non-status presentations without a frozen cue remain residual R4d;
 *   an additional wrapper or layout around an in-scope cue remains an implementation failure (14.13a).
 * - A4: no "signed in as" line names another account;
 * - A5: the matched identity is not echoed by any navigated URL (identityEcho) in the encodings LEAD DECISIONS 14.6 item 1
 *   names: raw text and percent-encoding, JSON string escapes, base64, base64url and hex (line-wrapped or not) up to two
 *   binary layers deep, JSON and JWT payloads included, and one layer of zlib, gzip or raw deflate, also glued behind a
 *   path or a prefix (SEC-W5-R3-01; streamStarts). Other encodings are residual R3b (14.6 item 1, 14.7 items 1 and 5),
 *   not searched: UTF-16, base32, brotli, zstd, ROT13, reversal, encryption, custom encodings and headerless raw
 *   deflate nested in other layers, and (14.10 item 2) a raw-deflate value glued behind letters or digits with no
 *   separator (it has no header to find). A URL set too long, too many, too deeply encoded, compressed twice (a
 *   header-bearing output that inflates leniently, FBPA-W5-R3-01, also from a header behind a prefix inside that output,
 *   SEC-W5-R4-03; complete, truncated and sync-flushed streams including trailing MAC/expiry/padding, 14.13 item 2),
 *   too large inflated to check, or more stream starts or sync-flush attempts than the inflation budget, refuses
 *   (echo_unverifiable, after every rule above and before C1; SEC-W5-R1-01, FBPA-W5-R2-01);
 * - A6: no such assertion was already on the before page;
 * - m3: no line holds a negated, pending or conditional status phrase about a bound identity, an e-mail subject or an
 *   account subject, nor an e-mail-subject instruction ("Verify your email address to continue.") (contradictsStatus);
 *   m3, A4, A2's rejection text and the quote rule also read the text as rendered, without default-ignorable code points
 *   (refusal-only, 14.13a);
 * - C1: the dispatch changed the canonical origin's cookies (binding.sessionChanged is exactly true). Refusal-only and
 *   never sufficient; reported as session_unchanged only when every rule above would have completed.
 */
export function classifyAccountBoundEmailVerification(before: VerificationSignals, after: VerificationSignals, binding: AccountBoundVerificationBinding): AccountBoundVerificationClassification {
  const identities: BoundIdentities = { email: boundIdentity("EMAIL", binding?.email), loginIdentifier: boundIdentity("LOGIN_IDENTIFIER", binding?.loginIdentifier) };
  const legacy = classifyEmailVerification(after);
  const afterLines = boundLines(after, identities);
  const renderedAfterLines = boundLines(after, identities, true);
  const matched = afterLines.some(emailStatusAssertion) ? "EMAIL" as const : null;
  const genericSuccess = successTextPresent(after) || afterLines.some(anyAddressStatusAssertion);
  const preexistingSession = preauthenticatedAnchor(before);
  const echo: EchoReading = matched === "EMAIL" && identities.email !== null
    ? identityEcho(identities.email, binding?.email, Array.isArray(binding?.navigatedUrls) ? binding.navigatedUrls : [])
    : "CLEAR";
  const refused = preexistingSession
    || !authenticatedSurface(after)
    || legacy.rejected || legacy.pending
    || afterLines.some((line, index) => emailStatusAssertion(line) && (statusContextRefuses(afterLines, index) || statusContextRefuses(renderedAfterLines, index)))
    || quotesBoundEmail(after, identities.email)
    || after.previewContext === true
    || afterLines.some(namesAnotherAccount) || renderedAfterLines.some(namesAnotherAccount)
    || afterLines.some(contradictsStatus) || renderedAfterLines.some(contradictsStatus)
    || echo === "ECHOED"
    || boundLines(before, identities).some(emailStatusAssertion);
  // The last refusals before a completion (LEAD DECISIONS 14.3 item 5), in this order: an echo search that exceeded a
  // bound, then C1. Each names the outcome only when every other rule would have completed, so existing codes stay.
  const echoUnverifiable = matched !== null && !refused && echo === "UNVERIFIABLE";
  const sessionUnchanged = matched !== null && !refused && !echoUnverifiable && binding?.sessionChanged !== true;
  const verified = matched !== null && !refused && !echoUnverifiable && !sessionUnchanged;
  const reason: EmailVerificationObserverReason | null = verified ? null
    : legacy.rejected ? "email_verification:rejected"
      : preexistingSession ? "email_verification:preexisting_session"
        : echoUnverifiable ? "email_verification:echo_unverifiable"
          : sessionUnchanged ? "email_verification:session_unchanged"
            : genericSuccess || matched ? "email_verification:account_status_unproven"
              : "email_verification:effect_unproven";
  return { verified, rejected: legacy.rejected, pending: legacy.pending, matched, genericSuccess, reason };
}
