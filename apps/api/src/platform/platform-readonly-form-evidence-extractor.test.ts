import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import { classifyFormSemantic, extractReadonlyFormEvidence, READONLY_CAPTCHA_STRUCTURAL_EVIDENCE_EXTRACTOR_VERSION, READONLY_FORM_EVIDENCE_EXTRACTOR_VERSION, type FormSemanticSignals } from "./platform-readonly-form-evidence-extractor";
import { deriveSiteState, type SiteEvidencePackageInput } from "./platform-site-state-model";

const domain = "directory-fixture-a.example";
const registrationUrl = "https://directory-fixture-a.example/user/register";
const placementUrl = "https://directory-fixture-a.example/submit";
const registrationHtml = `<form id="register" method="post" action="/user/register"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required placeholder="Email"><textarea name="bio" required></textarea><select name="category"><option>One</option></select><button type="submit">Register</button></form>`;
const placementHtml = `<form id="listing" method="post" action="https://directory-fixture-a.example/submit"><label for="title">Title</label><input id="title" name="title" required><textarea name="description"></textarea><button type="submit">Submit listing</button></form>`;

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
function extract(html: string, finalUrl = registrationUrl, contentType = "text/html") { return extractReadonlyFormEvidence({ domain, requestedUrl: finalUrl, finalUrl, contentType, html, contentHash: digest(html), sourceIdentity: "source-identity" }); }
function evidence(kind: string, url: string, value: unknown) { const provenance = { mode: "http" as const, sourceId: "source-identity", observedAt: "2026-08-07T00:00:00.000Z" }; const raw = { kind, url, value, provenance }; return { ...raw, evidenceHash: digest(raw) }; }
function snapshotFor(url: string, type: "register" | "placement", html: string) {
  const facts = [evidence("ENTRYPOINT_CANDIDATE", url, { type, url }), ...extract(html, url).map((fact) => evidence(fact.kind, fact.url, fact.value))];
  const canonical = { schemaVersion: "site-evidence-package-v1", domain, resultId: "result", terminalStatus: "EVIDENCE_READY", visitedUrls: [url], redirects: [], facts, counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 } };
  return deriveSiteState({ ...canonical, packageHash: digest(canonical) } as SiteEvidencePackageInput);
}

describe("extractReadonlyFormEvidence", () => {
  it.each<[string, FormSemanticSignals, string]>([
    ["register path with confirmation", signals("/register", ["username", "password", "confirm_password"], ["Register"]), "REGISTER"],
    ["signup email confirmation", signals("/signup", ["email", "password", "passwordConfirm"]), "REGISTER"],
    ["create account with LOGIN field", signals("/create-account", ["LOGIN", "password", "PASSWORDC"]), "REGISTER"],
    ["register button with generic action", signals("/join", ["email", "password", "password2"], ["Create account"]), "REGISTER"],
    ["production-equivalent registration", signals("/user/register", ["LOGIN", "PASSWORD", "PASSWORDC", "EMAIL", "CAPTCHA"], ["Register"]), "REGISTER"],
    ["registration with CAPTCHA", signals("/register", ["username", "password", "password_confirmation", "captcha"]), "REGISTER"],
    ["registration without CAPTCHA", signals("/register", ["username", "password", "password_confirmation"]), "REGISTER"],
    ["registration with LOGIN field", signals("/signup", ["LOGIN", "password", "PASSWORDC"]), "REGISTER"],
    ["conventional login", signals("/login", ["username", "password"], ["Login"]), "LOGIN"],
    ["signin email login", signals("/signin", ["email", "password"], ["Sign in"]), "LOGIN"],
    ["generic action login button", signals("/session", ["username", "password"], ["Login"]), "LOGIN"],
    ["login fields without registration constellation", signals("/session", ["login", "password"]), "LOGIN"],
    ["submit placement", signals("/submit", ["title"], ["Continue"]), "PLACEMENT"],
    ["publish placement", signals("/new", ["title"], ["Publish"]), "PLACEMENT"],
    ["add listing placement", signals("/add-listing", ["title", "description"]), "PLACEMENT"],
    ["public publishing form", signals("/", ["text", "metadata", "edit_code", "url"], ["Go"], ["textarea", "text", "text", "text"]), "PLACEMENT"],
    ["note editor", signals("/", ["notetitle", "notecontent"], ["Save"], ["text", "textarea"]), "PLACEMENT"],
    ["generic submit input is neutral", signals("/search", [], [], ["submit"]), "OTHER"],
    ["search", signals("/search", ["q"]), "OTHER"],
    ["newsletter", signals("/newsletter", ["email"]), "OTHER"],
    ["contact", signals("/contact", ["email", "message"]), "OTHER"],
    ["password reset", signals("/password/reset", ["password", "password_confirmation"]), "OTHER"],
    ["generic GET", signals("/filter", ["q"]), "OTHER"],
    ["generic POST", signals("/form", ["value"]), "OTHER"],
    ["register action beats LOGIN field", signals("/register", ["LOGIN", "password"]), "REGISTER"],
    ["contradictory login action and registration button", signals("/login", ["password", "PASSWORDC"], ["Register"]), "OTHER"],
    ["placement action with unrelated search button", signals("/submit", ["q"], ["Search"]), "PLACEMENT"],
    ["mixed strong intents", signals("/register", ["password"], ["Login"]), "OTHER"]
  ])("classifies %s deterministically", (_name, semanticSignals, expected) => {
    expect(classifyFormSemantic(semanticSignals)).toBe(expected);
  });

  it("extracts deterministic REGISTER structure, controls, labels, required fields, textarea, select, and button", () => {
    const facts = extract(registrationHtml); const form = facts.find((fact) => fact.kind === "FORM")!;
    expect(form.value).toMatchObject({ formIndex: 0, method: "POST", action: registrationUrl, semanticType: "REGISTER", id: "register", fields: expect.arrayContaining([expect.objectContaining({ name: "email", type: "email" }), expect.objectContaining({ name: "bio", type: "textarea" }), expect.objectContaining({ name: "category", type: "select" })]), buttons: ["Register"] });
    expect(facts.filter((fact) => fact.kind === "CONTROL").map((fact) => fact.value)).toEqual(expect.arrayContaining([expect.objectContaining({ name: "email", label: "Email", required: true, cssHint: '[name="email"]' }), expect.objectContaining({ name: "bio", tag: "textarea" }), expect.objectContaining({ name: "category", tag: "select" }), expect.objectContaining({ targetType: "button", type: "submit", visibleText: "Register" })]));
    expect(form.value.extractor).toMatchObject({ version: READONLY_FORM_EVIDENCE_EXTRACTOR_VERSION, sourceIdentity: "source-identity", contentHash: digest(registrationHtml), factIdentity: expect.any(String) });
  });

  it.each([
    ["implicit submit", `<form method="post" action="/user/register"><button>Register</button></form>`, "submit"],
    ["explicit submit", `<form method="post" action="/user/register"><button type="submit">Register</button></form>`, "submit"],
    ["secondary button", `<form method="post" action="/user/register"><button type="button">Register</button></form>`, "button"],
  ])("preserves %s button semantics", (_name, html, expectedType) => {
    const button = extract(html).find((fact) => fact.kind === "CONTROL")!;
    expect(button.value).toMatchObject({ targetType: "button", tag: "button", type: expectedType, visibleText: "Register" });
  });

  it("v6: visible text reads as the browser shows it: character references are decoded; an unknown or invalid one is kept", () => {
    const html = `<form method="post" action="/register"><input type="checkbox" id="t" name="t"><label for="t">Terms of Use &amp; Privacy&nbsp;Policy &#169; &#x2014; &quot;ok&quot; &AMP; &Amp; &bogus; &#0; &#xD800;</label><button type="submit">Let&#39;s Go !</button></form>`;
    const facts = extractReadonlyFormEvidence({ domain, requestedUrl: registrationUrl, finalUrl: registrationUrl, contentType: "text/html", html, contentHash: "sha256:x", sourceIdentity: "source-identity" });
    const checkbox = facts.find((fact) => fact.kind === "CONTROL" && fact.value.id === "t")!;
    expect(checkbox.value.label).toBe("Terms of Use & Privacy Policy \u00a9 \u2014 \"ok\" & &Amp; &bogus; &#0; &#xD800;");
    expect(facts.find((fact) => fact.kind === "CONTROL" && fact.value.tag === "button")!.value.visibleText).toBe("Let's Go !");
    expect(READONLY_FORM_EVIDENCE_EXTRACTOR_VERSION).toBe("readonly-form-evidence-extractor-v6");
  });

  it("extracts deterministic PLACEMENT structure and represents POST only as evidence", () => {
    const facts = extract(placementHtml, placementUrl); const form = facts.find((fact) => fact.kind === "FORM")!;
    expect(form.value).toMatchObject({ method: "POST", action: placementUrl, semanticType: "PLACEMENT" });
    expect(facts.filter((fact) => fact.kind === "CONTROL")).toHaveLength(3);
    expect(form.value.extractor).not.toHaveProperty("executed");
  });

  it("recognizes a generic public publishing form without treating an unrelated login link as account evidence", () => {
    const html = `<a href="/login">Log in</a><form method="post" action="/"><textarea name="text"></textarea><input name="metadata"><input name="edit_code"><input name="url"><button>Go</button></form>`;
    const form = extract(html, "https://directory-fixture-a.example/").find((fact) => fact.kind === "FORM")!;
    expect(form.value).toMatchObject({ semanticType: "PLACEMENT", method: "POST", action: "https://directory-fixture-a.example/", buttons: ["Go"] });
  });

  it("supports GET, relative, same-domain absolute, and missing actions without following them", () => {
    expect(extract(`<form method="get" action="/user/register"><input name="email"><button>Sign up</button></form>`)[0]!.value).toMatchObject({ method: "GET", action: registrationUrl });
    expect(extract(`<form action="https://directory-fixture-a.example/user/register"><input name="email"><button>Register</button></form>`)[0]!.value).toMatchObject({ action: registrationUrl });
    expect(extract(`<form><input name="email"><button>Register</button></form>`)[0]!.value).toMatchObject({ action: registrationUrl });
  });

  it("fails safely for external or script actions, malformed HTML, empty bodies, and non-HTML content", () => {
    expect(extract(`<form action="https://outside.example/register"><input name="email"></form>`)).toEqual([]);
    expect(extract(`<form action="javascript:alert(1)"><input name="email"></form>`)).toEqual([]);
    expect(extract(`<form><input name="email">`)).toEqual([]); expect(extract("")).toEqual([]); expect(extract(registrationHtml, registrationUrl, "text/plain")).toEqual([]);
  });

  it("orders multiple forms and controls deterministically, deduplicates equivalent facts, and does not guess ambiguous semantics", () => {
    const html = `<form action="/submit"><input name="title"><button>Submit</button></form><form action="/user/register"><input name="email"><input name="email"><button>Register</button></form>`;
    const first = extract(html, placementUrl); const second = extract(html, placementUrl);
    expect(first).toEqual(second); expect(first.filter((fact) => fact.kind === "FORM").map((fact) => fact.value.formIndex)).toEqual([0, 1]); expect(first.filter((fact) => fact.kind === "CONTROL").filter((fact) => fact.value.name === "email")).toHaveLength(1);
    expect(extract(`<form><input name="field"><button>Continue</button></form>`, "https://directory-fixture-a.example/unknown")[0]!.value).toMatchObject({ semanticType: "OTHER" });
    expect(extract(`<form action="/search/basic"><input name="search"><input type="submit" value="GO"></form>`, placementUrl)[0]!.value).toMatchObject({ semanticType: "OTHER" });
  });

  it("closes only the State form gap supported by valid extracted evidence", () => {
    const registration = snapshotFor(registrationUrl, "register", registrationHtml); const placement = snapshotFor(placementUrl, "placement", placementHtml);
    expect(registration.pages[0]!.forms[0]).toMatchObject({ state: "confirmed", semanticType: "REGISTER" }); expect(registration.evidenceGaps.some((gap) => gap.code === "REGISTRATION_FORM")).toBe(false); expect(registration.evidenceGaps.some((gap) => gap.code === "PLACEMENT_FORM")).toBe(true);
    expect(placement.pages[0]!.forms[0]).toMatchObject({ state: "confirmed", semanticType: "PLACEMENT" }); expect(placement.evidenceGaps.some((gap) => gap.code === "PLACEMENT_FORM")).toBe(false); expect(placement.evidenceGaps.some((gap) => gap.code === "REGISTRATION_FORM")).toBe(true);
  });

  it("remains visible through immutable aggregation without HTTP, browser, AI, credential, mutation, or executor capability", async () => {
    const source = snapshotFor(registrationUrl, "register", registrationHtml); const packageHash = source.source.packageHash;
    const facts = [evidence("ENTRYPOINT_CANDIDATE", registrationUrl, { type: "register", url: registrationUrl }), ...extract(registrationHtml).map((fact) => evidence(fact.kind, fact.url, fact.value))];
    const row: any = { id: "package", domain, schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", resultId: "result", visitedUrls: [registrationUrl], redirects: [], facts, counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 }, packageHash, provenance: { sourceIds: ["source-identity"] } };
    const prisma = { siteEvidencePackage: { findMany: vi.fn(async () => [row]) } }; const aggregated = await new PlatformEvidenceAggregationService(prisma as never).materialize({ domain, packageIds: ["package"] });
    expect(aggregated.pages[0]!.forms[0]).toMatchObject({ state: "confirmed", semanticType: "REGISTER" }); expect(prisma.siteEvidencePackage.findMany).toHaveBeenCalledOnce();
  });

  it("replays the exact production form shapes: registration closes while the button-only placement form remains observed", () => {
    const registration = snapshotFor(registrationUrl, "register", `<form id="submit_form" name="profile_form" method="post" action="/user/register"><input name="LOGIN"><input id="PASSWORD" name="PASSWORD" type="password"><input id="PASSWORDC" name="PASSWORDC" type="password"><select name="LANGUAGE"></select><input name="EMAIL"><input name="ANONYMOUS" type="checkbox"><input id="CAPTCHA" name="CAPTCHA"><input name="send" type="submit" value="Register"></form>`);
    const placement = snapshotFor(placementUrl, "placement", `<form id="submitForm" name="submitForm" method="post" action="/submit"><input id="ok" type="button" value="Go To Step Two"></form>`);
    expect(registration.pages[0]!.forms[0]).toMatchObject({ semanticType: "REGISTER", state: "confirmed" }); expect(registration.evidenceGaps.some((gap) => gap.code === "REGISTRATION_FORM")).toBe(false);
    expect(placement.pages[0]!.forms[0]).toMatchObject({ semanticType: "PLACEMENT", state: "observed" }); expect(placement.evidenceGaps.some((gap) => gap.code === "PLACEMENT_FORM")).toBe(true);
  });

  it.each([
    ["reCAPTCHA v2", `<script src="https://www.google.com/recaptcha/api.js"></script><div class="g-recaptcha" data-sitekey="site-key-123456"></div>`, "recaptcha_v2"],
    ["reCAPTCHA v3", `<script src="https://www.google.com/recaptcha/api.js?render=site-key-123456"></script><div data-sitekey="site-key-123456"></div>`, "recaptcha_v3"],
    ["hCaptcha", `<script src="https://js.hcaptcha.com/1/api.js"></script><input type="hidden" name="h-captcha-response">`, "hcaptcha"],
    ["Turnstile", `<iframe src="https://challenges.cloudflare.com/turnstile/v0/api.js"></iframe><input type="hidden" name="cf-turnstile-response">`, "turnstile"],
    ["image CAPTCHA", `<img id="captcha_image" src="/captcha.png">`, "image_captcha"],
    ["custom CAPTCHA", `<div data-captcha-type="custom_captcha"></div>`, "custom_captcha"]
  ])("binds %s structural signals only to the CAPTCHA control", (_name, marker, provider) => {
    const html = `${marker}<form method="post" action="/user/register"><input name="email"><input name="captcha"><button type="submit">Register</button></form>`;
    const controls = extract(html).filter((fact) => fact.kind === "CONTROL"); const captcha = controls.find((fact) => fact.value.name === "captcha")!;
    expect(captcha.value.captchaEvidence).toMatchObject({ provider, extractor: { version: READONLY_CAPTCHA_STRUCTURAL_EVIDENCE_EXTRACTOR_VERSION, sourceIdentity: "source-identity" } }); expect(controls.find((fact) => fact.value.name === "email")?.value).not.toHaveProperty("captchaEvidence");
  });

  it("records only same-domain CAPTCHA image metadata with the answer control", () => {
    const html = `<form method="post" action="/user/register"><img id="captcha_image" src="/captcha/code.png" width="120" height="40" alt="Verification code"><input name="captcha"><button type="submit">Register</button></form>`;
    const captcha = extract(html).find((fact) => fact.kind === "CONTROL" && fact.value.name === "captcha")!;
    expect(captcha.value.captchaEvidence).toMatchObject({ provider: "image_captcha", challengeImages: [{ host: "directory-fixture-a.example", path: "/captcha/code.png", width: 120, height: 40 }] });
  });
});

function signals(actionPath: string, names: string[] = [], buttons: string[] = [], types: string[] = []): FormSemanticSignals {
  return { actionPath, fields: names.map((name, index) => ({ name, type: types[index] ?? (/(?:password|PASSWORD)/u.test(name) ? "password" : "text") })), buttons };
}
