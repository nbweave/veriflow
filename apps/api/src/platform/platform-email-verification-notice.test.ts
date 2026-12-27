import { describe, expect, it } from "vitest";
import {
  EMAIL_VERIFICATION_NOTICE_AMBIGUOUS_DIAGNOSTIC,
  EMAIL_VERIFICATION_NOTICE_FACT_KIND,
  EMAIL_VERIFICATION_NOTICE_MAX_SENTENCE_LENGTH,
  EMAIL_VERIFICATION_NOTICE_RULES,
  closedEmailVerificationNoticeShapes,
  emailVerificationNoticeBlocksFromHtml,
  emailVerificationNoticeSentenceShapes,
  emailVerificationNoticeShapes,
  emailVerificationNoticeShapesByRules,
  emailVerificationNoticeShapesFromHtml,
} from "./platform-email-verification-notice";

const body = (html: string, head = "") => emailVerificationNoticeShapesFromHtml(`<!doctype html><html><head>${head}</head><body>${html}</body></html>`);

describe("e-mail verification notice classifier (one sentence)", () => {
  it.each([
    ["We will send a verification link to your email", ["MAGIC_LINK"]],
    ["Please confirm your email with the code we send you", ["OTP"]],
    ["Мы отправим ссылку для подтверждения на вашу почту", ["MAGIC_LINK"]],
    ["Введите код для подтверждения почты", ["OTP"]],
    ["Confirm your email using the link or code we send", ["MAGIC_LINK", "OTP"]],
    ["We sent a verification code to your e-mail", ["OTP"]],
    ["Check your emails for the confirmation links", ["MAGIC_LINK"]],
    ["Мы отправим код подтверждения на электронную почту", ["OTP"]],
    ["After you sign up, we will email you a confirmation link to activate your account", ["MAGIC_LINK"]],
    // The loopback fixture's own pre-registration notices (apps/fixture link and code modes, P7).
    ["After you sign up, we will email you a verification code to confirm your email address", ["OTP"]],
  ])("reads %s as %j", (sentence, shapes) => {
    expect(emailVerificationNoticeSentenceShapes(sentence)).toEqual(shapes);
  });

  it.each([
    "Confirm password",
    "Enter promo code", "Referral code applies here", "Invite code required", "Postal code needed",
    "Verify you are human",
    "Please confirm your email address",
    "Sign in with LinkedIn to confirm your email",
    "Your email is linked and confirmed",
    "Scan the barcode to confirm your email",
    "Подтвердите почту, согласно кодексу",
    "Email us a link to your portfolio",
    "Activate the code editor",
  ])("reads whole words of all three kinds only, so %s is no notice", (sentence) => {
    expect(emailVerificationNoticeSentenceShapes(sentence)).toEqual([]);
  });
});

describe("e-mail verification notice sentences", () => {
  it("splits on sentence punctuation, collapses whitespace and reads only sentences of 1 to 160 characters", () => {
    const prefix = "Verify your email with a link ";
    const exact = `${prefix}${"x".repeat(EMAIL_VERIFICATION_NOTICE_MAX_SENTENCE_LENGTH - prefix.length)}`;
    expect(exact).toHaveLength(160);
    expect(emailVerificationNoticeShapes([`  Welcome!  Verify your email\n   with a link.  ?  `])).toEqual(["MAGIC_LINK"]);
    expect(emailVerificationNoticeShapes([`Welcome. ${exact}. Done`])).toEqual(["MAGIC_LINK"]);
    expect(emailVerificationNoticeShapes([`Welcome. ${exact}y. Done`])).toEqual([]);
    expect(emailVerificationNoticeShapes(["Verify your email! With a link?", "Enter the code. Confirm your email"])).toEqual([]);
  });

  it("never joins two blocks into one sentence", () => {
    expect(emailVerificationNoticeShapes(["Email", "Confirm", "Link"])).toEqual([]);
    expect(emailVerificationNoticeShapes(["We will email you a confirmation link"])).toEqual(["MAGIC_LINK"]);
  });

  it("returns the sorted union of the closed shapes over all sentences", () => {
    expect(emailVerificationNoticeShapes(["Enter the code we send to confirm your email.", "Or confirm your email with the link."])).toEqual(["MAGIC_LINK", "OTP"]);
  });
});

/**
 * The browser observer ships emailVerificationNoticeShapesByRules into the rendered page (JSHandle.evaluate) with the
 * rules as data, so the page returns only shapes (P9R0-F3). The function must therefore read nothing but its arguments.
 */
describe("one classifier for Node and the rendered page", () => {
  const rebuilt = new Function(`return (${emailVerificationNoticeShapesByRules.toString()});`)() as typeof emailVerificationNoticeShapesByRules;
  const rules = JSON.parse(JSON.stringify(EMAIL_VERIFICATION_NOTICE_RULES)) as typeof EMAIL_VERIFICATION_NOTICE_RULES;

  it.each([
    [["After you sign up, we will email you a confirmation link to activate your account."], ["MAGIC_LINK"]],
    [["Мы отправим код подтверждения на электронную почту."], ["OTP"]],
    [["We will email you a confirmation link.", "You can also confirm your email with the code we send."], ["MAGIC_LINK", "OTP"]],
    [["Email", "Confirm", "Link"], []],
    [["Sign in with LinkedIn to confirm your email"], []],
    [{ text: "not blocks" }, []],
  ])("classifies %j the same from its own source text, with the rules as plain data", (blocks, shapes) => {
    expect(rebuilt(blocks, rules)).toEqual(shapes);
    expect(emailVerificationNoticeShapesByRules(blocks, EMAIL_VERIFICATION_NOTICE_RULES)).toEqual(shapes);
    if (Array.isArray(blocks)) expect(emailVerificationNoticeShapes(blocks)).toEqual(shapes);
  });

  it("keeps the rules frozen", () => {
    expect(Object.isFrozen(EMAIL_VERIFICATION_NOTICE_RULES)).toBe(true);
  });
});

describe("e-mail verification notices in recorded HTML (HTTP research)", () => {
  it("finds a notice in visible body copy, with inline markup, entities and source line breaks", () => {
    expect(body("<p>After you sign up, we will <strong>email</strong> you a <a href=\"/help\">confirmation link</a> to activate your account.</p>")).toEqual(["MAGIC_LINK"]);
    expect(body("<p>We&#39;ll&nbsp;email you a confirmation&nbsp;link.</p>")).toEqual(["MAGIC_LINK"]);
    expect(body("<p>We will email you\n      a confirmation link.</p>")).toEqual(["MAGIC_LINK"]);
    expect(body("<div>Мы отправим код подтверждения на&nbsp;электронную почту.</div>")).toEqual(["OTP"]);
  });

  it("reports both shapes when the page announces a link and a code", () => {
    expect(body("<p>We will email you a confirmation link.</p><p>You can also confirm your email with the code we send.</p>")).toEqual(["MAGIC_LINK", "OTP"]);
  });

  it.each([
    ["head", "<p>Welcome.</p>", "<title>Verify your email with a link</title><meta name=\"description\" content=\"Verify your email with a link\">"],
    ["title without head", "<title>Verify your email with a link</title><p>Welcome.</p>", ""],
    ["comment", "<!-- We will email you a confirmation link. --><p>Welcome.</p>", ""],
    ["script", "<script>const text = 'We will email you a confirmation link.';</script><p>Welcome.</p>", ""],
    ["style", "<style>/* We will email you a confirmation link. */</style><p>Welcome.</p>", ""],
    ["noscript", "<noscript>We will email you a confirmation link.</noscript><p>Welcome.</p>", ""],
    ["template", "<template><p>We will email you a confirmation link.</p></template><p>Welcome.</p>", ""],
    ["svg", "<svg viewBox=\"0 0 10 10\"><text>We will email you a confirmation link</text></svg><p>Welcome.</p>", ""],
    ["label", "<form><label>Verify your email with a link before continuing.</label></form>", ""],
    ["button", "<button>Verify your email with a link</button>", ""],
    ["select and option", "<select><option>Confirm your email with a link</option><option>Confirm your email with a code</option></select>", ""],
    ["textarea", "<textarea>We will email you a confirmation link.</textarea>", ""],
    ["input attributes", "<input value=\"We will email you a confirmation link\" placeholder=\"Confirm your email link\" aria-label=\"Verify your email link\">", ""],
    ["list items", "<ul><li>Email</li><li>Confirm</li><li>Link</li></ul>", ""],
    ["table cells", "<table><tr><td>Email</td><td>Verify the link</td></tr></table>", ""],
    ["a line break", "<p>We will email you<br>a confirmation link.</p>", ""],
    ["a sentence over 160 characters", `<p>Verify your email with a link after the following unrelated padding text ${"filler word ".repeat(12)}is appended.</p>`, ""],
  ])("ignores notice wording that appears only in %s", (_where, html, head) => {
    expect(body(html, head)).toEqual([]);
  });

  it("turns block tags into separate blocks and drops every excluded element", () => {
    expect(emailVerificationNoticeBlocksFromHtml("<html><head><title>T</title></head><body><h1>Create</h1><p>One <b>two</b></p><label>Hidden</label><div>Three</div></body></html>"))
      .toEqual(["Create", "One two", "Three"]);
  });

  it("matches element names exactly, so a custom element that starts like an excluded one hides nothing", () => {
    expect(body("<button-group><span>x</span></button-group><p>We will email you a confirmation link.</p><button>Go</button>")).toEqual(["MAGIC_LINK"]);
    expect(body("<labels-row>Welcome</labels-row><p>We will email you a confirmation link.</p><label>Email</label>")).toEqual(["MAGIC_LINK"]);
    expect(body("<p-note>We will email you</p-note> a confirmation link.")).toEqual(["MAGIC_LINK"]);
  });

  it("keeps page text that contains any character, including a private-use one, inside its own block", () => {
    expect(emailVerificationNoticeBlocksFromHtml("<p>We will email you a confirmation \uE000 link.</p>")).toEqual(["We will email you a confirmation \uE000 link."]);
    expect(body("<p>We will email you a confirmation \uE000 link.</p>")).toEqual(["MAGIC_LINK"]);
  });

  it("drops the rest of the document inside an unclosed excluded element, as a browser renders it", () => {
    expect(body("<p>Welcome.</p><script>const s = 1; <p>We will email you a confirmation link.</p>")).toEqual([]);
    expect(body("<p>Welcome.</p><textarea>Note <p>We will email you a confirmation link.</p>")).toEqual([]);
    expect(body("<label>Email <p>We will email you a confirmation link.</p>")).toEqual([]);
    expect(body("<p>We will email you a confirmation link.</p><svg><text>unclosed")).toEqual(["MAGIC_LINK"]);
  });

  it("treats an unclosed head, whose end tag is optional, as a boundary only", () => {
    expect(emailVerificationNoticeShapesFromHtml("<!doctype html><html><head><title>Create account</title><meta charset=\"utf-8\"><body><p>We will email you a confirmation link.</p></body></html>")).toEqual(["MAGIC_LINK"]);
  });

  it("never reads attribute values as text, even when they contain '>'", () => {
    expect(body("<p data-copy=\"x>We will email you a confirmation link.\">Welcome.</p>")).toEqual([]);
    expect(body("<p title='a > b'>We will email you a confirmation link.</p>")).toEqual(["MAGIC_LINK"]);
  });

  it("reads empty comments and declarations as markup, and keeps the text after them", () => {
    expect(body("<!--><p>We will email you a confirmation link.</p>")).toEqual(["MAGIC_LINK"]);
    expect(body("<!---><p>We will email you a confirmation link.</p>")).toEqual(["MAGIC_LINK"]);
    expect(body("<![CDATA[x]]><?php x ?><p>We will email you a confirmation link.</p>")).toEqual(["MAGIC_LINK"]);
  });

  it("keeps a self-closing svg empty, so the text after it still counts", () => {
    expect(body("<svg viewBox=\"0 0 1 1\"/><p>We will email you a confirmation link.</p><svg><text>Icon</text></svg>")).toEqual(["MAGIC_LINK"]);
  });

  it("treats elements with an ARIA form-control role as control wording, like the native controls (P9R0-F4)", () => {
    expect(body("<div role=\"button\" tabindex=\"0\">Verify your email with a link</div>")).toEqual([]);
    expect(body("<span role=\"checkbox\" aria-checked=\"false\">Confirm your email with a link</span>")).toEqual([]);
    expect(body("<div role=BUTTON>Verify your email with a link</div>")).toEqual([]);
    expect(body("<div role=\"presentation switch\">Verify your email with a link</div>")).toEqual([]);
    expect(body("<div role=\"button\"><div>Go</div>Verify your email with a link</div><p>Welcome.</p>")).toEqual([]);
    expect(body("<div role=\"button\">Go<p>We will email you a confirmation link.</p>")).toEqual([]);
    expect(body("<div role=\"note\">We will email you a confirmation link.</div>")).toEqual(["MAGIC_LINK"]);
    expect(body("<div role=\"note\" role=\"button\">We will email you a confirmation link.</div>")).toEqual(["MAGIC_LINK"]);
    expect(body("<div data-role=\"button\" title=\"role=button\">We will email you a confirmation link.</div>")).toEqual(["MAGIC_LINK"]);
  });

  it("reads an unterminated tag as running to the end of the document, like a browser", () => {
    expect(body("<p>We will email you a confirmation link.</p><div class=\"x")).toEqual(["MAGIC_LINK"]);
    expect(body("<div class=\"x\" <p>We will email you a confirmation link.</p>")).toEqual(["MAGIC_LINK"]);
    expect(emailVerificationNoticeBlocksFromHtml("<p>Kept</p><p title=\"unterminated We will email you a confirmation link.")).toEqual(["Kept"]);
  });

  it("keeps a '<' that opens no tag as text", () => {
    expect(emailVerificationNoticeBlocksFromHtml("<p>1 < 2 and 3 <= 4</p>")).toEqual(["1 < 2 and 3 <= 4"]);
  });
});

/**
 * HTTP research parses each fetched page synchronously on the API event loop, so the notice reader must stay linear in
 * the page size (P9R0-F1). Each page is the HTTP research byte cap (250 KB) of one hostile repeated unit; the old
 * regex reader took seconds to minutes on these.
 */
describe("e-mail verification notices in recorded HTML: cost on hostile pages", () => {
  const CAP = 250_000;
  const fill = (unit: string, tail = "") => `<!doctype html><html><head><title>Create account</title></head><body>${unit.repeat(Math.ceil(CAP / unit.length))}`.slice(0, CAP - tail.length) + tail;
  const MIXED = "<label><button><select><option><textarea><svg><math><head><title><script><style><noscript><template><iframe><object><datalist><optgroup>";
  it.each([
    ["unclosed label", "<label>"], ["unclosed svg", "<svg>"], ["unclosed button", "<button>"], ["unclosed head", "<head>"],
    ["unterminated <p ", "<p "], ["unterminated <input ", "<input "], ["unterminated closing tag", "</p "], ["unclosed comment", "<!--"],
    ["unterminated bogus comment", "<!x"], ["unterminated processing instruction", "<?x"], ["mixed unclosed excluded elements", MIXED],
    ["closed labels", "<label>Email</label>"], ["entities", "&amp;&#169;&#x1F600;&unknown;"], ["one long block", "word "],
    ["role attributes", "<div role=\"note\" data-a='1' class=x>y</div>"], ["closed ARIA buttons", "<span role=\"button\">Go</span>"],
  ])("reads a 250 KB page of %s within 200 ms", (_name, unit) => {
    const html = fill(unit);
    expect(html).toHaveLength(CAP);
    emailVerificationNoticeShapesFromHtml(html);
    const started = performance.now();
    emailVerificationNoticeShapesFromHtml(html);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("finds a notice after 250 KB of closed labels, and reads one after unclosed labels as label wording, both within 200 ms", () => {
    const notice = "<p>We will email you a confirmation link.</p>";
    const page = (unit: string) => `<!doctype html><html><body>${unit.repeat(Math.floor((CAP - 40 - notice.length) / unit.length))}${notice}`;
    for (const [unit, shapes] of [["<label>Email</label>", ["MAGIC_LINK"]], ["<label>", []]] as const) {
      const html = page(unit);
      expect(html.length).toBeGreaterThan(CAP - 60);
      const started = performance.now();
      expect(emailVerificationNoticeShapesFromHtml(html)).toEqual(shapes);
      expect(performance.now() - started).toBeLessThan(200);
    }
  });
});

describe("closed e-mail verification notice shapes", () => {
  it("keeps only closed-set values, unique, in canonical order", () => {
    expect(closedEmailVerificationNoticeShapes(["OTP", "MAGIC_LINK", "OTP", "SMS", 1, null])).toEqual(["MAGIC_LINK", "OTP"]);
    expect(closedEmailVerificationNoticeShapes("MAGIC_LINK")).toEqual([]);
    expect(closedEmailVerificationNoticeShapes(undefined)).toEqual([]);
  });

  it("names the fact kind and the ambiguity diagnostic once", () => {
    expect(EMAIL_VERIFICATION_NOTICE_FACT_KIND).toBe("EMAIL_VERIFICATION_NOTICE");
    expect(EMAIL_VERIFICATION_NOTICE_AMBIGUOUS_DIAGNOSTIC).toBe("email_verification_notice_ambiguous");
  });
});
