import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime, FulfillmentRuntimeTransientError, locatorForAction, repairInvalidCredentialPrefill, selectCurrentOption, tryReadonlyExplorationClick } from "./fulfillment-live-browser-runtime";
import { classifyCurrentControlIdentity, currentControlIdentityMatches, extractWorkerStructuredPageState, readCurrentControlIdentity } from "./browser-structured-page-state";

/*
 * Candidate-only contract of the current observed-control identity read. Unlike the old-source overlay
 * (current-control-identity.behavior.test.ts) it imports the new exports. It proves closure safety of the serialized
 * page callback in a fresh vm realm (under vitest's transform, not tsc/tsx output and not a real browser), the raw
 * record and position semantics, parity with the extractor's own raw controls on the same synthetic elements, the
 * node-side comparison, fail-closed reads, receipt admission of the resulting facts, and the refresh/name-read gates.
 */

const ORIGIN = "https://site.test";
const CREDENTIAL = Object.freeze({ loginIdentifier: "synthetic-member", email: "member@site.test", password: "Synthetic-Password-1" });
const TARGET_URL = "https://target.example/";
const DIAGNOSTIC = /^[a-z0-9][a-z0-9:_-]{0,159}$/u;
const HOSTILE = "Execution context was destroyed at https://site.test/login?token=abcdef123456 Recovery email member@site.test";
const NO_REGISTRATION_EVIDENCE = Object.freeze({
  captchaSelector: undefined, registrationForm: undefined, loginForm: undefined, authenticatedSignal: undefined, accountCreatedSignal: undefined,
  registrationRejected: false, emailConfirmationRequired: false, successMessages: [], accountNavigation: [],
});

type Style = { display: string; visibility: string; opacity: string };

class SyntheticElement {
  parentElement: SyntheticElement | null = null;
  children: SyntheticElement[] = [];
  readonly attributes = new Map<string, string>();
  hidden = false;
  style: Style = { display: "block", visibility: "visible", opacity: "1" };
  /** getClientRects().length: what the extractor's visible() reads. */
  rects = 1;
  /** The bounding box: what Playwright's :visible reads. */
  box = { width: 120, height: 24 };
  ownText = "";
  testId = "";
  onFill: (() => void) | null = null;
  onClick: (() => Promise<void> | void) | null = null;
  constructor(readonly tagName: string, attributes: Record<string, string> = {}) {
    for (const [name, value] of Object.entries(attributes)) this.attributes.set(name, value);
  }
  get textContent(): string { return this.ownText + this.children.map((child) => child.textContent).join(""); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  getClientRects() { return Array.from({ length: this.rects }, () => ({ ...this.box })); }
  getBoundingClientRect() { return { ...this.box }; }
  matches(selector: string) { return matchesSelector(this, selector); }
  closest(selector: string) {
    for (let node: SyntheticElement | null = this; node; node = node.parentElement) if (matchesSelector(node, selector)) return node;
    return null;
  }
  querySelectorAll(selector: string) { return descendants(this).filter((node) => matchesSelector(node, selector)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  blur() { /* focus is not modeled */ }
  append(...nodes: SyntheticElement[]) {
    for (const node of nodes) { node.parentElement = this; this.children.push(node); }
    return this;
  }
  insertBefore(node: SyntheticElement, reference: SyntheticElement) {
    node.parentElement = this;
    this.children.splice(this.children.indexOf(reference), 0, node);
    return node;
  }
}

const VALID = Object.freeze({ valueMissing: false, typeMismatch: false, patternMismatch: false, tooShort: false, tooLong: false, badInput: false, customError: false, valid: true });

class SyntheticFormControl extends SyntheticElement {
  labels: Array<{ textContent: string }> = [];
  value = "";
  disabled = false;
  readOnly = false;
  readonly validity = VALID;
  get name() { return this.getAttribute("name") ?? ""; }
  get required() { return this.hasAttribute("required"); }
  get autocomplete() { return this.getAttribute("autocomplete") ?? ""; }
}
class SyntheticInput extends SyntheticFormControl {
  checked = false;
  constructor(attributes: Record<string, string>) { super("INPUT", attributes); }
  get type() { return (this.getAttribute("type") ?? "text").toLowerCase(); }
}
class SyntheticTextArea extends SyntheticFormControl {
  constructor(attributes: Record<string, string>) { super("TEXTAREA", attributes); }
  get type() { return "textarea"; }
}
class SyntheticSelect extends SyntheticFormControl {
  readonly multiple = false;
  readonly options: Array<{ label: string; value: string; disabled: boolean; parentElement: SyntheticElement }>;
  constructor(attributes: Record<string, string>, options: Array<[string, string]>) {
    super("SELECT", attributes);
    this.options = options.map(([label, value]) => ({ label, value, disabled: false, parentElement: this }));
  }
  get type() { return "select-one"; }
  override get textContent() { return this.options.map((option) => option.label).join(""); }
}
class SyntheticButton extends SyntheticElement {
  labels: Array<{ textContent: string }> = [];
  value = "";
  disabled = false;
  onclick: (() => void) | null = null;
  constructor(attributes: Record<string, string>, text: string) { super("BUTTON", attributes); this.ownText = text; }
  get type() { return (this.getAttribute("type") ?? "submit").toLowerCase(); }
  get name() { return this.getAttribute("name") ?? ""; }
}
class SyntheticAnchor extends SyntheticElement {
  constructor(attributes: Record<string, string>, text: string) { super("A", attributes); this.ownText = text; }
  get href() { return new URL(this.getAttribute("href") ?? "", ORIGIN).href; }
  get type() { return this.getAttribute("type") ?? ""; }
  get name() { return this.getAttribute("name") ?? ""; }
}
class SyntheticForm extends SyntheticElement {
  constructor(attributes: Record<string, string>, ...children: SyntheticElement[]) { super("FORM", attributes); this.append(...children); }
}
class SyntheticDocument {
  readonly body = new SyntheticElement("BODY");
  readonly activeElement = null;
  querySelectorAll(selector: string) { return this.body.querySelectorAll(selector); }
  querySelector(selector: string) { return this.body.querySelector(selector); }
}

function descendants(root: SyntheticElement): SyntheticElement[] {
  return root.children.flatMap((child) => [child, ...descendants(child)]);
}

/** Comma lists of `tag[attr][attr=value][attr*='value' i]` compounds only; anything else throws so an unmodeled
 * selector cannot silently match nothing. */
function matchesSelector(node: SyntheticElement, selector: string): boolean {
  return selector.split(",").some((part) => {
    const compound = /^([a-z][a-z0-9-]*|\*)?((?:\[[^\]]+\])*)$/iu.exec(part.trim());
    if (!compound) throw new Error("synthetic DOM: unsupported selector");
    if (compound[1] && compound[1] !== "*" && node.tagName.toLowerCase() !== compound[1].toLowerCase()) return false;
    for (const attribute of (compound[2] ?? "").matchAll(/\[\s*([a-z0-9_-]+)\s*(?:([*^$]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*(i)?)?\s*\]/giu)) {
      const actual = node.getAttribute(attribute[1]!);
      if (actual === null) return false;
      if (!attribute[2]) continue;
      const fold = (value: string) => attribute[6] ? value.toLowerCase() : value;
      const have = fold(actual);
      const want = fold(attribute[3] ?? attribute[4] ?? attribute[5] ?? "");
      if (attribute[2] === "=" ? have !== want : attribute[2] === "*=" ? !have.includes(want) : attribute[2] === "^=" ? !have.startsWith(want) : !have.endsWith(want)) return false;
    }
    return true;
  });
}

/** Playwright `:visible`: a non-empty bounding box and visibility:visible. Opacity and aria-hidden do not matter, and
 * a display:contents element is visible when one of its children is. */
function playwrightVisible(node: SyntheticElement): boolean {
  if (node.style.display === "contents") return node.children.some(playwrightVisible);
  return node.style.display !== "none" && node.style.visibility === "visible" && node.box.width > 0 && node.box.height > 0;
}

function controlFilter(selector: string) {
  const parsed = /^:is\((.+)\):visible(:not\(form \*\))?$/u.exec(selector);
  if (!parsed) throw new Error("synthetic page: unsupported locator selector");
  return (node: SyntheticElement) => matchesSelector(node, parsed[1]!) && playwrightVisible(node) && (!parsed[2] || !node.closest("form"));
}

function fillable(node: SyntheticElement): node is SyntheticInput | SyntheticTextArea {
  return node instanceof SyntheticTextArea || node instanceof SyntheticInput && !["checkbox", "radio", "submit", "button", "image", "reset", "file", "hidden"].includes(node.type);
}

function checkable(node: SyntheticElement): node is SyntheticInput {
  return node instanceof SyntheticInput && ["checkbox", "radio"].includes(node.type);
}

function symbolic(value: string) {
  return value === CREDENTIAL.password ? "<password>" : value === CREDENTIAL.email ? "<email>" : value === CREDENTIAL.loginIdentifier ? "<identifier>" : value === TARGET_URL ? "<target>" : value;
}

/** Fresh realm with only the synthetic DOM: the same isolation Playwright gives a serialized callback. */
async function runInSyntheticRealm(callback: unknown, args: unknown[], document: SyntheticDocument, path = "/") {
  if (typeof callback !== "function") throw new TypeError("synthetic page: callback is not a function");
  const value: unknown = await runInNewContext(`(${Function.prototype.toString.call(callback)})(...__args)`, {
    __args: args, document, window: {}, navigator: {}, location: new URL(path, ORIGIN), getComputedStyle: (node: SyntheticElement) => node.style, URL, URLSearchParams,
    HTMLElement: SyntheticElement, HTMLInputElement: SyntheticInput, HTMLTextAreaElement: SyntheticTextArea, HTMLSelectElement: SyntheticSelect,
    HTMLButtonElement: SyntheticButton, HTMLAnchorElement: SyntheticAnchor, HTMLFormElement: SyntheticForm,
  }, { timeout: 1_000 });
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

type IdentityReadOverride = (node: SyntheticElement, proceed: () => Promise<unknown>) => unknown;

function syntheticPage(path: string, options: { identityRead?: IdentityReadOverride } = {}) {
  const document = new SyntheticDocument();
  const window: Record<string, unknown> = {};
  const recorded: Array<{ node: SyntheticElement; action: string; value?: string }> = [];
  const reads: Array<{ node: SyntheticElement; source: string }> = [];
  const routes: Array<(route: unknown) => Promise<void>> = [];
  const raws: unknown[] = [];
  const location = () => new URL(path, ORIGIN);
  const run = async (callback: unknown, args: unknown[]) => {
    if (typeof callback !== "function") throw new TypeError("synthetic page: callback is not a function");
    const value: unknown = await runInNewContext(`(${Function.prototype.toString.call(callback)})(...__args)`, {
      __args: args, document, window, navigator: {}, location: location(), getComputedStyle: (node: SyntheticElement) => node.style, URL, URLSearchParams,
      HTMLElement: SyntheticElement, HTMLInputElement: SyntheticInput, HTMLTextAreaElement: SyntheticTextArea, HTMLSelectElement: SyntheticSelect,
      HTMLButtonElement: SyntheticButton, HTMLAnchorElement: SyntheticAnchor, HTMLFormElement: SyntheticForm,
    }, { timeout: 1_000 });
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  };
  const strictOne = (nodes: SyntheticElement[]) => {
    if (nodes.length !== 1) throw new Error("synthetic strict mode: not exactly one element");
    return nodes[0]!;
  };
  const record = (node: SyntheticElement, action: string, value?: string) => { recorded.push(value === undefined ? { node, action } : { node, action, value }); };
  const makeLocator = (resolve: () => SyntheticElement[]): Record<string, unknown> => ({
    nth: (index: number) => makeLocator(() => { const node = resolve()[index]; return node ? [node] : []; }),
    locator: (selector: string) => makeLocator(() => resolve().flatMap((scope) => descendants(scope).filter(controlFilter(selector)))),
    count: async () => resolve().length,
    evaluate: async (callback: unknown, arg?: unknown) => {
      const node = strictOne(resolve());
      const source = typeof callback === "function" ? Function.prototype.toString.call(callback) : "";
      reads.push({ node, source });
      if (options.identityRead && source.includes("readCurrentControlIdentity")) return options.identityRead(node, () => run(callback, [node, arg]));
      return run(callback, [node, arg]);
    },
    fill: async (value: string) => {
      const node = strictOne(resolve());
      if (!fillable(node)) throw new Error("synthetic: element is not fillable");
      node.value = value; record(node, "fill", value); node.onFill?.();
    },
    pressSequentially: async (value: string) => {
      const node = strictOne(resolve());
      if (!fillable(node)) throw new Error("synthetic: element is not fillable");
      node.value += value; record(node, "pressSequentially", value);
    },
    press: async (key: string) => { record(strictOne(resolve()), "press", key); },
    click: async () => { const node = strictOne(resolve()); record(node, "click"); await node.onClick?.(); },
    isChecked: async () => {
      const node = strictOne(resolve());
      if (!checkable(node)) throw new Error("synthetic: element is not a checkbox");
      return node.checked;
    },
    check: async () => {
      const node = strictOne(resolve());
      if (!checkable(node)) throw new Error("synthetic: element is not a checkbox");
      node.checked = true; record(node, "check");
    },
    selectOption: async (value: string) => {
      const node = strictOne(resolve());
      if (!(node instanceof SyntheticSelect)) throw new Error("synthetic: element is not a select");
      node.value = value; record(node, "selectOption", value);
      return [value];
    },
    inputValue: async () => {
      const node = strictOne(resolve());
      if (!(node instanceof SyntheticFormControl)) throw new Error("synthetic: element has no value");
      return node.value;
    },
  });
  return {
    document,
    window,
    reads,
    routes,
    raws,
    url: () => location().href,
    locator: (selector: string) => selector === "form:visible"
      ? makeLocator(() => document.querySelectorAll("form").filter(playwrightVisible))
      : makeLocator(() => descendants(document.body).filter(controlFilter(selector))),
    evaluate: async (callback: unknown, arg?: unknown) => {
      const source = typeof callback === "function" ? Function.prototype.toString.call(callback) : "";
      // Post-submit registration evidence reads page text and class selectors this DOM does not model. It runs only
      // after a commit click and reports nothing.
      if (source.includes("accountCreatedSignal")) return NO_REGISTRATION_EVIDENCE;
      const value = await run(callback, arg === undefined ? [] : [arg]);
      if (source.includes("frameworkHints")) raws.push(value);
      return value;
    },
    waitForTimeout: async () => undefined,
    waitForLoadState: async () => undefined,
    context: () => ({ cookies: async () => [] }),
    route: async (_pattern: string, handler: (route: unknown) => Promise<void>) => { routes.push(handler); },
    unroute: async (_pattern: string, handler: (route: unknown) => Promise<void>) => { routes.splice(routes.indexOf(handler), 1); },
    on: (node: SyntheticElement) => recorded.filter((entry) => entry.node === node).map((entry) => entry.value === undefined ? entry.action : `${entry.action}(${symbolic(entry.value)})`),
    log: () => recorded.map((entry) => `${entry.node.testId || entry.node.tagName.toLowerCase()}:${entry.value === undefined ? entry.action : `${entry.action}(${symbolic(entry.value)})`}`),
    clicks: () => recorded.filter((entry) => entry.action === "click").map((entry) => entry.node.testId || entry.node.tagName.toLowerCase()),
  };
}
type SyntheticPage = ReturnType<typeof syntheticPage>;

function tagged<T extends SyntheticElement>(node: T, testId: string) { node.testId = testId; return node; }
function input(attributes: Record<string, string>, label: string | null, testId = "") {
  const node = tagged(new SyntheticInput(attributes), testId);
  if (label !== null) node.labels = [{ textContent: label }];
  return node;
}
function button(attributes: Record<string, string>, text: string, testId = "") { return tagged(new SyntheticButton(attributes, text), testId); }

function loginSite(options: { identityRead?: IdentityReadOverride } = {}) {
  const page = syntheticPage("/login", options);
  const email = input({ type: "email", name: "email", autocomplete: "username", required: "" }, "Email", "email");
  const password = input({ type: "password", name: "password", autocomplete: "current-password", required: "" }, "Password", "password");
  const submit = button({ type: "submit" }, "Log in", "submit");
  const form = tagged(new SyntheticForm({ method: "post", action: "/login" }, email, password, submit), "form");
  page.document.body.append(form);
  return { page, form, email, password, submit };
}

function registrationForm(options: { invalid?: boolean; country?: boolean } = {}) {
  const invalid: Record<string, string> = options.invalid ? { "aria-invalid": "true" } : {};
  const email = input({ type: "email", name: "email", autocomplete: "email", required: "", ...invalid }, "Email", "email");
  const password = input({ type: "password", name: "password", autocomplete: "new-password", required: "", ...invalid }, "Password", "password");
  const confirm = input({ type: "password", name: "password_confirmation", autocomplete: "new-password", required: "" }, "Confirm password", "confirm");
  const terms = input({ type: "checkbox", name: "terms", required: "" }, "I agree to the terms", "terms");
  const country = tagged(new SyntheticSelect({ name: "country" }, [["Choose", ""], ["United States", "us"], ["Other", "other"]]), "country");
  country.labels = [{ textContent: "Country" }];
  const submit = button({ type: "submit" }, "Create account", "submit");
  const fields = options.invalid ? [email, password] : options.country ? [email, password, country] : [email, password, confirm, terms];
  const form = tagged(new SyntheticForm({ method: "post", action: "/signup" }, ...fields, submit), "form");
  return { form, email, password, confirm, terms, country, submit };
}

function observationCommand(path: string) {
  return {
    schemaVersion: "browser-execution-command/v1" as const, executionRef: "identity-observation", operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1", runId: "run-1", intentId: "attempt-1", policyVersion: "policy-v1",
    requestedAt: "2026-10-15T00:00:00.000Z", deadlineAt: "2026-10-15T00:01:00.000Z", contextGeneration: 2,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: ORIGIN, path },
  };
}

async function observe(page: SyntheticPage, path: string) {
  return extractWorkerStructuredPageState(page as never, observationCommand(path), "2026-10-15T00:00:01.000Z");
}

function claimFor(kind: "CLEAN_LOGIN" | "REGISTER" | "PLACE", entryPath: string, current: Record<string, unknown> = {}) {
  return {
    claim: {
      workRef: "work_identity", fulfillmentRef: "fulfillment:identity", runId: "run-1", kind, generation: 1,
      claimAttempt: 1, claimExpiresAt: new Date(Date.now() + 60_000).toISOString(), allowedEffects: "LIVE",
    },
    intent: { siteId: "site-1", ref: "attempt-1", policyVersion: "policy-v1", canonicalOrigin: ORIGIN },
    execution: {
      conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1, entryPath, accountRouteKind: null, existingCredentialRef: "credential-1",
      targetLink: { id: "target-1", url: TARGET_URL, anchor: null, linkFormat: "plain_url" },
      credential: {
        kind: "EXISTING_ACCOUNT", siteId: "site-1", credentialId: "credential-1", emailAccountId: "mail-1",
        email: CREDENTIAL.email, credentialSecretRef: "site-account-ref", emailSecretRef: "mail-ref",
      },
    },
    current,
  };
}

function runtimeFor(page: SyntheticPage) {
  const repository = {
    preparePlan: vi.fn(async () => ({})),
    plan: vi.fn(async (_workRef: string, input: { pageState: StructuredPageState }) => ({
      plan: { nodes: input.pageState.actions.filter((action) => action.controlId).map((action) => ({ kind: "BROWSER_ACTION", actionId: action.actionId })) },
    })),
    admit: vi.fn(async () => ({ mutationIntentRef: "mutation-identity-1" })),
    bindRegistrationResources: vi.fn(async () => ({
      credential: { kind: "REGISTRATION_PROVISIONING", siteId: "site-1", credentialId: "credential-1" },
      mailReservationRef: null,
    })),
    markRegistrationSubmitted: vi.fn(async () => ({})),
    recordSemanticTransition: vi.fn(async () => ({ recorded: true })),
  };
  const authStates = { save: vi.fn(async () => "fulfillment_auth_synthetic"), load: vi.fn(async () => null), remove: vi.fn() };
  const runtime = new FulfillmentLiveBrowserRuntime({} as never, repository as never, undefined, vi.fn(async () => CREDENTIAL) as never, authStates as never);
  const context = { storageState: vi.fn(async () => ({ cookies: [], origins: [] })) };
  vi.spyOn(runtime as any, "withPage").mockImplementation((async (...args: any[]) => args[3](page, context)) as never);
  vi.spyOn(runtime as any, "goto").mockResolvedValue({ status: () => 200 });
  return { runtime, repository };
}

async function registrationSite(options: { identityRead?: IdentityReadOverride; country?: boolean } = {}) {
  const page = syntheticPage("/signup", options);
  const controls = registrationForm({ country: options.country });
  page.document.body.append(controls.form);
  const observed = await observe(page, "/signup");
  const { hashes: _hashes, ...body } = observed;
  const durableBody = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" } };
  const latestPageState = { ...durableBody, hashes: computeStructuredPageStateHashes(durableBody as never, observed.hashes.familyFingerprint) };
  const { runtime, repository } = runtimeFor(page);
  return { page, ...controls, runtime, repository, claim: claimFor("REGISTER", "/signup", { latestPageState }) };
}

/** An owned-JS placement form: one URL field and one JavaScript Save button whose click posts once, same origin. */
function placementSite(options: { identityRead?: IdentityReadOverride } = {}) {
  const page = syntheticPage("/new-post", options);
  const website = input({ type: "url", name: "website" }, "Website", "website");
  const save = button({ type: "button" }, "Save", "save");
  save.onclick = () => undefined;
  save.onClick = async () => {
    for (const handler of [...page.routes]) {
      await handler({
        request: () => ({ method: () => "POST", url: () => `${ORIGIN}/api/notes`, postDataBuffer: () => null }),
        abort: async () => undefined,
      });
    }
  };
  const form = tagged(new SyntheticForm({ method: "post", action: "/new-post" }, website, save), "form");
  page.document.body.append(form);
  return { page, form, website, save };
}

async function settle<T>(promise: Promise<T>): Promise<{ value: T } | { error: string }> {
  try { return { value: await promise }; } catch (error) { return { error: error instanceof Error ? error.message : "non-error rejection" }; }
}

/** Any fragment of the synthetic raw browser error text; none may reach an outcome, a diagnostic or an error cause. */
const PRIVATE = /execution context|destroyed|abcdef123456|token=|recovery email|member@site/iu;

type DescribedError = { name: string; message: string; transient: boolean; cause: DescribedError | string | null };
function describeError(error: unknown, depth = 0): DescribedError | string {
  if (!(error instanceof Error)) return "non-error rejection";
  const cause = (error as Error & { cause?: unknown }).cause;
  return {
    name: error.name, message: error.message, transient: error instanceof FulfillmentRuntimeTransientError,
    cause: cause === undefined ? null : depth < 3 ? describeError(cause, depth + 1) : "cause chain too deep",
  };
}

/** Like settle, but a rejection keeps its class, message and whole cause chain. */
async function capture<T>(promise: Promise<T>): Promise<{ value: T } | { error: DescribedError | string }> {
  try { return { value: await promise }; } catch (error) { return { error: describeError(error) }; }
}

/** The established transient class for a pre-admission read failure, carrying only the fixed unreadable token. */
function unreadableTransient(prefix: string): DescribedError {
  return {
    name: "FulfillmentRuntimeTransientError", message: `${prefix}:current_control_identity_unreadable`, transient: true,
    cause: { name: "Error", message: "CURRENT_CONTROL_IDENTITY_UNREADABLE", transient: false, cause: null },
  };
}

async function receiptAdmission(): Promise<{ canonicalFact: (raw: unknown, workKind: string) => { kind: string; diagnosticRef?: string } }> {
  // Static import would compile the API module outside the worker rootDir.
  const specifier: string = "../../api/src/platform/placement-fulfillment-durable-internal";
  return import(specifier);
}

/** A snapshot control's compared fields; the name is cast to the branded type the extractor would have produced. */
function observedAs(kind: StructuredPageState["controls"][number]["kind"], accessibleName: string | null) {
  return { kind, accessibleName: accessibleName as StructuredPageState["controls"][number]["accessibleName"] };
}

/** Reads one node through the exported identity callback in a fresh realm, as Playwright would. */
async function readIdentity(document: SyntheticDocument, node: SyntheticElement, position: { surfaceIndex: number | null; controlIndex: number }) {
  return runInSyntheticRealm(readCurrentControlIdentity, [node, position], document);
}

describe("current observed-control identity read: closure safety", () => {
  it("K1 the serialized identity read carries no module binding, bundler helper or inner named function", () => {
    const source = Function.prototype.toString.call(readCurrentControlIdentity);

    expect(source.startsWith("function readCurrentControlIdentity(")).toBe(true);
    for (const token of ["__vi_import", "__vite_ssr", "__name", "require(", "import(", "exports", "_1."]) expect(source).not.toContain(token);
    expect(source).not.toMatch(/\b(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|\w+\s*=>|function\b)/u);
  });

  it("K2 the serialized identity read runs in a fresh realm with only the synthetic DOM and returns raw extractor fields", async () => {
    const document = new SyntheticDocument();
    const email = input({ type: "email", name: "email" }, "  Email \n address ");
    document.body.append(new SyntheticForm({}, email, button({ type: "submit" }, "Log in")));

    await expect(readIdentity(document, email, { surfaceIndex: 0, controlIndex: 0 })).resolves.toEqual({
      visible: true, positioned: true, tag: "input", type: "email", role: "", label: "Email address",
    });
  });

  it("K3 a callback that captures a module constant or an import fails in the same fresh realm instead of resolving through the closure", async () => {
    const document = new SyntheticDocument();
    const node = input({ type: "email" }, "Email");
    document.body.append(node);
    const capturesConstant = (element: SyntheticElement) => `${ORIGIN}${element.tagName}`;
    const capturesImport = (element: SyntheticElement) => toSafeAccessibleName(element.textContent);

    // In Node both resolve through the closure, which is exactly what a direct-call mock would hide.
    expect(capturesConstant(node)).toBe(`${ORIGIN}INPUT`);
    expect(capturesImport(node)).toBeNull();
    await expect(runInSyntheticRealm(capturesConstant, [node], document)).rejects.toThrow(/is not defined/u);
    await expect(runInSyntheticRealm(capturesImport, [node], document)).rejects.toThrow(/is not defined/u);
  });
});

describe("current observed-control identity read: raw record and position", () => {
  const concealments: Array<[string, (node: SyntheticElement) => void]> = [
    ["hidden attribute", (node) => { node.hidden = true; }],
    ["aria-hidden=true", (node) => { node.attributes.set("aria-hidden", "true"); }],
    ["opacity 0", (node) => { node.style = { ...node.style, opacity: "0" }; }],
    ["display none", (node) => { node.style = { ...node.style, display: "none" }; }],
    ["visibility hidden", (node) => { node.style = { ...node.style, visibility: "hidden" }; }],
    ["no client rects", (node) => { node.rects = 0; }],
  ];

  it.each(concealments)("K4 a target with %s is not extractor-visible and never matches", async (_name, conceal) => {
    const document = new SyntheticDocument();
    const target = input({ type: "email", name: "email" }, "Email");
    conceal(target);
    document.body.append(new SyntheticForm({}, target));

    const read = await readIdentity(document, target, { surfaceIndex: 0, controlIndex: 0 });

    expect(read).toMatchObject({ visible: false, positioned: false, tag: "input", type: "email", label: "Email" });
    expect(currentControlIdentityMatches(read, observedAs("INPUT", "Email"))).toBe(false);
  });

  it("K4 a zero-area box with a client rect stays extractor-visible, as in the extractor", async () => {
    const document = new SyntheticDocument();
    const target = input({ type: "email" }, "Email");
    target.box = { width: 0, height: 0 };
    document.body.append(new SyntheticForm({}, target));

    await expect(readIdentity(document, target, { surfaceIndex: 0, controlIndex: 0 })).resolves.toMatchObject({ visible: true, positioned: true });
  });

  it("K5 position is recomputed with the extractor's own visibility filter and never matches another form or index", async () => {
    const document = new SyntheticDocument();
    const hiddenForm = new SyntheticForm({}, input({ type: "email" }, "Email"));
    hiddenForm.style = { ...hiddenForm.style, opacity: "0" };
    const skipped = input({ type: "email" }, "Skipped");
    skipped.attributes.set("aria-hidden", "true");
    const first = input({ type: "email" }, "First");
    const second = input({ type: "password" }, "Second");
    const other = input({ type: "email" }, "Other form");
    const loose = button({ type: "button" }, "Open menu");
    document.body.append(hiddenForm, new SyntheticForm({}, skipped, first, second), new SyntheticForm({}, other), loose);

    expect(await readIdentity(document, first, { surfaceIndex: 0, controlIndex: 0 })).toMatchObject({ positioned: true });
    expect(await readIdentity(document, second, { surfaceIndex: 0, controlIndex: 1 })).toMatchObject({ positioned: true });
    expect(await readIdentity(document, other, { surfaceIndex: 1, controlIndex: 0 })).toMatchObject({ positioned: true });
    expect(await readIdentity(document, loose, { surfaceIndex: null, controlIndex: 0 })).toMatchObject({ positioned: true });
    expect(await readIdentity(document, second, { surfaceIndex: 0, controlIndex: 0 })).toMatchObject({ positioned: false });
    expect(await readIdentity(document, other, { surfaceIndex: 0, controlIndex: 0 })).toMatchObject({ positioned: false });
    expect(await readIdentity(document, first, { surfaceIndex: 2, controlIndex: 0 })).toMatchObject({ positioned: false });
    expect(await readIdentity(document, first, { surfaceIndex: null, controlIndex: 0 })).toMatchObject({ positioned: false });
    expect(await readIdentity(document, loose, { surfaceIndex: 0, controlIndex: 0 })).toMatchObject({ positioned: false });
    // A control of a form the extractor skips (opacity 0 on the form) is itself visible but not at any observed position.
    expect(await readIdentity(document, hiddenForm.children[0]!, { surfaceIndex: 0, controlIndex: 0 })).toMatchObject({ visible: true, positioned: false });
  });

  it("K5 a control of a script-nested form is positioned only in its own form, not at its ordinal among the enclosing form's controls", async () => {
    const document = new SyntheticDocument();
    const name = input({ type: "text" }, "Name");
    const nested = input({ type: "email" }, "Email");
    const submit = button({ type: "submit" }, "Log in");
    // The HTML parser never nests forms but a script can; the extractor's form.querySelectorAll then counts the nested
    // control among the enclosing form's controls too (the submit after it sits at index 2).
    document.body.append(new SyntheticForm({}, name, new SyntheticForm({}, nested), submit));

    expect(await readIdentity(document, submit, { surfaceIndex: 0, controlIndex: 2 })).toMatchObject({ positioned: true });
    expect(await readIdentity(document, nested, { surfaceIndex: 1, controlIndex: 0 })).toMatchObject({ visible: true, positioned: true });
    const enclosing = await readIdentity(document, nested, { surfaceIndex: 0, controlIndex: 1 });
    expect(enclosing).toMatchObject({ visible: true, positioned: false, tag: "input", type: "email", label: "Email" });
    expect(currentControlIdentityMatches(enclosing, observedAs("INPUT", "Email"))).toBe(false);
  });

  /** Three loose "Open menu" buttons; the first is opacity 0, which the extractor skips and Playwright :visible counts. */
  async function looseTogglesBehindHiddenPeer() {
    const page = syntheticPage("/");
    const decoy = button({ type: "button" }, "Open menu", "decoy");
    decoy.style = { ...decoy.style, opacity: "0" };
    const first = button({ type: "button" }, "Open menu", "first");
    const second = button({ type: "button" }, "Open menu", "second");
    page.document.body.append(decoy, first, second);
    const state = await observe(page, "/");
    const target = state.controls[1]!;
    const action = state.actions.find((candidate) => candidate.tool === "CLICK" && candidate.derivedIntent === "NON_MUTATING_CONTROL" && candidate.controlId === target.controlId)!;
    return { page, decoy, first, second, state, target, action };
  }

  it("K5 a loose control is positioned only among the extractor-visible loose controls, so a Playwright nth shifted by an extractor-hidden loose peer does not match", async () => {
    const { page, decoy, first, second, state, target, action } = await looseTogglesBehindHiddenPeer();
    expect(state.controls.map((control) => [control.surfaceId ?? null, control.kind, control.accessibleName])).toEqual([[null, "BUTTON", "Open menu"], [null, "BUTTON", "Open menu"]]);

    // The real positional locator of the observed second toggle resolves, as Playwright would, to `first`.
    const locator = locatorForAction(page as never, state, action) as unknown as { evaluate(callback: unknown, arg: unknown): Promise<unknown> };
    const shifted = await locator.evaluate(readCurrentControlIdentity, { surfaceIndex: null, controlIndex: 1 });
    expect(page.reads).toHaveLength(1);
    expect(page.reads[0]!.node).toBe(first);
    expect(shifted).toEqual({ visible: true, positioned: false, tag: "button", type: "button", role: "", label: "Open menu" });
    expect(currentControlIdentityMatches(shifted, target)).toBe(false);
    // The observed node itself still matches at that index, and the decoy is never extractor-visible.
    const own = await readIdentity(page.document, second, { surfaceIndex: null, controlIndex: 1 });
    expect(own).toMatchObject({ visible: true, positioned: true });
    expect(currentControlIdentityMatches(own, target)).toBe(true);
    expect(await readIdentity(page.document, decoy, { surfaceIndex: null, controlIndex: 0 })).toMatchObject({ visible: false, positioned: false });
  });

  it("K5 exploration end to end: the same-named loose toggle that an extractor-hidden loose peer shifts onto the observed index is not clicked", async () => {
    const { page, decoy, state, action } = await looseTogglesBehindHiddenPeer();

    await expect(tryReadonlyExplorationClick(page as never, state, action)).resolves.toBe(false);
    expect(page.clicks()).toEqual([]);

    // Positive control on the same observed state: without the hidden peer, nth(1) is the observed toggle again.
    page.document.body.children.splice(page.document.body.children.indexOf(decoy), 1);
    await expect(tryReadonlyExplorationClick(page as never, state, action)).resolves.toBe(true);
    expect(page.clicks()).toEqual(["second"]);
  });
});

describe("current observed-control identity read: parity with the extractor", () => {
  it("K6 the identity read reproduces the extractor's raw tag, type, role and bounded label, and its kind and name derivation", async () => {
    const page = syntheticPage("/signup");
    const longLabel = `Display ${"x".repeat(300)}`;
    const roleCheckbox = tagged(new SyntheticElement("DIV", { role: "checkbox", "aria-label": "Remember me" }), "role-checkbox");
    const roleCombobox = tagged(new SyntheticElement("DIV", { role: "combobox", title: "Topic" }), "role-combobox");
    const country = tagged(new SyntheticSelect({ name: "country" }, [["Choose", ""], ["Other", "other"]]), "select");
    const controls = [
      input({ type: "email", name: "email", "aria-label": "Primary email" }, "Ignored label", "aria-label-wins"),
      input({ type: "password", name: "password" }, "  Pass\t word  ", "label-collapsed"),
      input({ type: "url", name: "homepage", placeholder: "Homepage" }, null, "placeholder"),
      input({ type: "search", name: "query", title: "Search site" }, null, "title"),
      input({ type: "EMAIL", name: "backup_email" }, null, "name-only"),
      input({ type: "url", name: "long" }, longLabel, "long"),
      input({ type: "email", name: "contact" }, "Contact member@site.test", "redacted"),
      input({ type: "checkbox", name: "terms" }, "I agree", "checkbox"),
      roleCheckbox, roleCombobox, country,
      tagged(new SyntheticAnchor({ href: "/help" }, "Help"), "link"),
      button({ type: "submit" }, "Create account", "submit"),
    ];
    const hidden = input({ type: "email", name: "trap" }, "Trap");
    hidden.style = { ...hidden.style, opacity: "0" };
    page.document.body.append(new SyntheticForm({ method: "post", action: "/signup" }, hidden, ...controls), button({ type: "button" }, "Open menu", "loose"));

    const state = await observe(page, "/signup");
    const raw = page.raws[0] as { forms: Array<{ controls: Array<Record<string, unknown>> }>; looseControls: Array<Record<string, unknown>> };
    const rawControls = [...raw.forms.flatMap((form) => form.controls), ...raw.looseControls];
    const nodes = [...controls, page.document.body.children[1]!];

    expect(state.controls).toHaveLength(nodes.length);
    expect(rawControls).toHaveLength(nodes.length);
    const surfaceOf = (control: StructuredPageState["controls"][number]) => control.surfaceId ? state.surfaces.findIndex((surface) => surface.surfaceId === control.surfaceId) : null;
    const reads = [];
    for (const [index, control] of state.controls.entries()) {
      const surfaceIndex = surfaceOf(control);
      const controlIndex = state.controls.filter((candidate) => candidate.surfaceId === control.surfaceId).indexOf(control);
      const read = await readIdentity(page.document, nodes[index]!, { surfaceIndex, controlIndex });
      reads.push(read);
      const extracted = rawControls[index]!;
      expect({ tag: read.tag, type: read.type, role: read.role, label: read.label }).toEqual({ tag: extracted.tag, type: extracted.type, role: extracted.role, label: extracted.label });
      expect(read).toMatchObject({ visible: true, positioned: true });
      expect(currentControlIdentityMatches(read, control)).toBe(true);
    }
    expect(reads.find((_read, index) => nodes[index] === controls[5])?.label).toHaveLength(256);
    expect(state.controls[6]!.accessibleName).toBe("Contact [email]");
    expect(state.controls.map((control) => control.kind)).toEqual(["INPUT", "INPUT", "INPUT", "INPUT", "INPUT", "INPUT", "INPUT", "CHECKBOX", "CHECKBOX", "SELECT", "SELECT", "LINK", "BUTTON", "BUTTON"]);
    // Every read matches only its own control, unless kind and sanitized name coincide.
    for (const [index, read] of reads.entries()) {
      for (const [other, control] of state.controls.entries()) {
        if (other === index) continue;
        const same = control.kind === state.controls[index]!.kind && control.accessibleName === state.controls[index]!.accessibleName;
        expect(currentControlIdentityMatches(read, control)).toBe(same);
      }
    }
  });
});

describe("current observed-control identity: node-side comparison", () => {
  const read = { visible: true, positioned: true, tag: "input", type: "email", role: "", label: "Email" };

  it.each([
    ["null", null],
    ["an array", [read]],
    ["a string", "Email"],
    ["an empty object", {}],
    ["a missing label", { ...read, label: undefined }],
    ["a non-boolean visible", { ...read, visible: "true" }],
    ["an unpositioned read", { ...read, positioned: false }],
    ["an invisible read", { ...read, visible: false }],
    ["a numeric label", { ...read, label: 7 }],
    ["a non-string tag", { ...read, tag: null }],
  ])("K7 %s is a mismatch", (_name, value) => {
    expect(currentControlIdentityMatches(value, observedAs("INPUT", "Email"))).toBe(false);
  });

  it("K7 an over-long label is a mismatch", () => {
    // toSafeAccessibleName truncates to 96 code points, so the names are equal and only the 256-code-point read bound
    // (the extractor's label bound) can refuse the 257-code-point label; 256 code points still match.
    const control = observedAs("INPUT", "x".repeat(96));
    expect(toSafeAccessibleName("x".repeat(257))).toBe("x".repeat(96));
    expect(currentControlIdentityMatches({ ...read, label: "x".repeat(256) }, control)).toBe(true);
    expect(currentControlIdentityMatches({ ...read, label: "x".repeat(257) }, control)).toBe(false);
  });

  it("K7 kind and sanitized accessible name must both match; null matches only null", () => {
    expect(currentControlIdentityMatches(read, observedAs("INPUT", "Email"))).toBe(true);
    expect(currentControlIdentityMatches(read, observedAs("BUTTON", "Email"))).toBe(false);
    expect(currentControlIdentityMatches({ ...read, type: "checkbox" }, observedAs("INPUT", "Email"))).toBe(false);
    expect(currentControlIdentityMatches(read, observedAs("INPUT", "Email address"))).toBe(false);
    expect(currentControlIdentityMatches({ ...read, label: "" }, observedAs("INPUT", null))).toBe(true);
    expect(currentControlIdentityMatches({ ...read, label: "   " }, observedAs("INPUT", null))).toBe(true);
    expect(currentControlIdentityMatches({ ...read, label: "" }, observedAs("INPUT", "Email"))).toBe(false);
    expect(currentControlIdentityMatches(read, observedAs("INPUT", null))).toBe(false);
  });

  it("K7 disclosed limitation: distinct labels that sanitize to the same name are not distinguished", () => {
    const name = toSafeAccessibleName("Contact first@site.test");
    expect(name).toBe("Contact [email]");
    expect(currentControlIdentityMatches({ ...read, label: "Contact second@site.test" }, { kind: "INPUT", accessibleName: name })).toBe(true);
  });

  it("K7 classification: a malformed read is UNREADABLE, while a well-formed read that disagrees is an observed MISMATCH", () => {
    const control = observedAs("INPUT", "Email");
    for (const malformed of [null, undefined, [read], "Email", {}, { ...read, label: undefined }, { ...read, visible: "true" }, { ...read, positioned: 1 },
      { ...read, label: 7 }, { ...read, tag: null }, { ...read, type: undefined }, { ...read, role: false }, { ...read, label: "x".repeat(257) }]) {
      expect(classifyCurrentControlIdentity(malformed, control)).toBe("UNREADABLE");
    }
    for (const disagreeing of [{ ...read, visible: false }, { ...read, positioned: false }, { ...read, type: "checkbox" }, { ...read, label: "Recovery email" }, { ...read, label: "" }]) {
      expect(classifyCurrentControlIdentity(disagreeing, control)).toBe("MISMATCH");
    }
    expect(classifyCurrentControlIdentity(read, control)).toBe("MATCH");
    expect(classifyCurrentControlIdentity({ ...read, label: "x".repeat(256) }, observedAs("INPUT", "x".repeat(96)))).toBe("MATCH");
  });
});

describe("current observed-control identity: fail-closed reads", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("K8 an exploration locator without evaluate is refused before the click (the identity read does not reuse the expected-URL tolerance)", async () => {
    const page = syntheticPage("/");
    page.document.body.append(button({ type: "button" }, "Open menu", "menu"));
    const state = await observe(page, "/");
    const action = state.actions.find((candidate) => candidate.tool === "CLICK" && candidate.derivedIntent === "NON_MUTATING_CONTROL")!;
    const locator = { count: vi.fn(async () => 1), click: vi.fn(async () => undefined) };
    const fake = { url: () => `${ORIGIN}/`, locator: vi.fn(() => ({ nth: vi.fn(() => locator) })) };

    await expect(tryReadonlyExplorationClick(fake as never, state, action)).resolves.toBe(false);
    expect(locator.click).not.toHaveBeenCalled();
  });

  it("K8 a throwing identity read refuses a select with only the fixed unreadable token", async () => {
    const page = syntheticPage("/signup", { identityRead: () => { throw new Error(HOSTILE); } });
    const controls = registrationForm({ country: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");
    const action = state.actions.find((candidate) => candidate.tool === "SELECT_OPTION")!;

    await expect(selectCurrentOption(page as never, state, action)).rejects.toThrow(/^CURRENT_CONTROL_IDENTITY_UNREADABLE$/u);
    expect(page.log()).toEqual([]);
  });

  it("K8 a malformed identity record refuses the whole repair before any keystroke with the fixed unreadable token", async () => {
    const page = syntheticPage("/signup", { identityRead: () => ({ ok: true, expectedUrl: `${ORIGIN}/signup`, expectedMethod: "POST" }) });
    const controls = registrationForm({ invalid: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");

    await expect(repairInvalidCredentialPrefill(page as never, state, CREDENTIAL, "REGISTRATION")).rejects.toThrow(/^CURRENT_CONTROL_IDENTITY_UNREADABLE$/u);
    expect(page.log()).toEqual([]);
  });

  it("K9 a throwing identity read leaves a clean login on the transient path with only the fixed token and no fill", async () => {
    const site = loginSite({ identityRead: () => { throw new Error(HOSTILE); } });
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await capture(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(outcome).toEqual({ error: unreadableTransient("CLEAN_LOGIN_RUNTIME") });
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).not.toMatch(PRIVATE);
  });

  it("K10 a throwing identity read at the registration submit is a definite not-dispatched refusal, not an uncertain dispatch", async () => {
    let failSubmitRead = false;
    const site = await registrationSite({ identityRead: (_node, proceed) => {
      if (failSubmitRead) throw new Error(HOSTILE);
      return proceed();
    } });
    site.repository.admit.mockImplementationOnce(async () => { failSubmitRead = true; return { mutationIntentRef: "mutation-identity-1" }; });

    const outcome = await settle(site.runtime.execute(site.claim, "worker-1"));

    expect(site.page.clicks()).toEqual([]);
    expect(site.repository.markRegistrationSubmitted).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: expect.objectContaining({
      kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT", disposition: "TRANSIENT", next: "RETRY_LATER",
      diagnosticRef: "browser_mutation:registration_submit:not_dispatched:identity_unreadable",
    }) });
    expect(JSON.stringify(outcome)).not.toMatch(/destroyed|token=|recovery|member@|synthetic-password/iu);
  });
});

describe("current observed-control identity: receipt admission", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("K11 the refusal facts are admitted by the existing receipt validator unchanged", async () => {
    const { canonicalFact } = await receiptAdmission();

    const login = loginSite();
    login.email.onFill = () => { login.form.insertBefore(input({ type: "email", name: "recovery" }, "Recovery email"), login.password); };
    const loginStop = await runtimeFor(login.page).runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1") as { kind: string; diagnosticRef?: string };

    const submit = loginSite();
    const { runtime: submitRuntime, repository: submitRepository } = runtimeFor(submit.page);
    submitRepository.admit.mockImplementationOnce(async () => {
      submit.form.insertBefore(button({ type: "button" }, "Forgot password"), submit.submit);
      return { mutationIntentRef: "mutation-identity-1" };
    });
    const loginUncertain = await submitRuntime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1") as { kind: string; diagnosticRef?: string };

    const registration = await registrationSite();
    registration.repository.admit.mockImplementationOnce(async () => {
      registration.form.insertBefore(button({ type: "button" }, "Delete account"), registration.submit);
      return { mutationIntentRef: "mutation-identity-1" };
    });
    const notStarted = await registration.runtime.execute(registration.claim, "worker-1") as { kind: string; diagnosticRef?: string };

    expect([loginStop.kind, loginUncertain.kind, notStarted.kind]).toEqual(["WORK_STOPPED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED"]);
    expect(loginUncertain.diagnosticRef).toBe("login_submit:no_watch:stage:submit:error:unknown:evidence:unobserved:nav:u");
    for (const [fact, workKind] of [[loginStop, "CLEAN_LOGIN"], [loginUncertain, "CLEAN_LOGIN"], [notStarted, "REGISTER"]] as const) {
      expect(fact.diagnosticRef).toMatch(DIAGNOSTIC);
      const admitted = canonicalFact(fact, workKind);
      expect(admitted.kind).toBe(fact.kind);
      expect(admitted.diagnosticRef).toBe(fact.diagnosticRef);
    }
  });
});

describe("current observed-control identity: refresh, name-read and relabel gates", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function placementRun(onCommitFill?: (site: ReturnType<typeof placementSite>) => void) {
    const site = placementSite();
    let fills = 0;
    site.website.onFill = () => { fills += 1; if (fills === 2) onCommitFill?.(site); };
    const { runtime, repository } = runtimeFor(site.page);
    const loaded = claimFor("PLACE", "/new-post", { accountRoute: "ACCOUNTLESS", accountState: "ACCOUNT_NOT_REQUIRED" });
    return { site, repository, outcome: settle(runtime.execute(loaded, "worker-1")) };
  }

  it("K12 owned-JS placement: matching fields pass the refresh read and the proven save button is committed once", async () => {
    const { site, repository, outcome } = placementRun();

    const result = await outcome;

    expect(site.page.log()).toEqual(["website:fill(<target>)", "save:click", "website:fill(<target>)", "save:click"]);
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(result).toEqual({ value: expect.objectContaining({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "PLACEMENT_WRITE" }) });
  });

  it("K12 owned-JS placement: a field shifted between the commit fill and the refresh is refused with the permanent token", async () => {
    const { site, repository, outcome } = placementRun((placement) => {
      placement.form.insertBefore(input({ type: "url", name: "backup" }, "Backup website", "backup"), placement.website);
    });

    const result = await outcome;

    expect(result).toEqual({ value: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "placement_runtime:current_control_identity_mismatch" } });
    expect(repository.admit).not.toHaveBeenCalled();
    expect(site.page.clicks()).toEqual(["save"]);
  });

  it("K12 owned-JS placement: a field that is gone at the refresh is refused as not unique before any value read", async () => {
    const { site, repository, outcome } = placementRun((placement) => { placement.form.style = { ...placement.form.style, display: "none" }; });

    const result = await outcome;

    expect(result).toEqual({ value: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "placement_runtime:current_control_not_unique" } });
    expect(repository.admit).not.toHaveBeenCalled();
    expect(site.page.reads.filter((read) => read.source.includes("\"value\" in element"))).toEqual([]);
  });

  it("K13 login: shifted controls contribute no reply-correlation name; the re-observed submit is still clicked once", async () => {
    const site = loginSite();
    const banner = input({ type: "email", name: "newsletter" }, "Newsletter email", "newsletter");
    site.password.onFill = () => { site.form.insertBefore(banner, site.email); };
    const { runtime } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    // Both bound positions now resolve to other controls, so no name is read from either of them.
    expect(site.page.reads.filter((read) => read.source.includes(".name ??"))).toEqual([]);
    // The post-fill observation re-maps the commit, so the observed submit (not a shifted node) is clicked once.
    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "submit:click"]);
    expect(outcome).toEqual({ value: expect.objectContaining({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT" }) });
  });

  it("K14 disclosed false refusal: a commit relabeled after observation is refused although it is the same element", async () => {
    const site = await registrationSite();
    site.repository.admit.mockImplementationOnce(async () => {
      site.submit.ownText = "Create account now";
      return { mutationIntentRef: "mutation-identity-1" };
    });

    const outcome = await settle(site.runtime.execute(site.claim, "worker-1"));

    expect(site.page.clicks()).toEqual([]);
    expect(outcome).toEqual({ value: expect.objectContaining({
      kind: "MUTATION_DISPATCH_NOT_STARTED", diagnosticRef: "browser_mutation:registration_submit:not_dispatched:identity_mismatch",
    }) });
  });

  it("K15 owned-JS rehearsal: a save button gone after the rehearsal fill is refused through count() with no identity read of its locator", async () => {
    const site = placementSite();
    const state = await observe(site.page, "/new-post");
    // The rehearsal fill removes the save button, so its positional locator resolves to no element.
    site.website.onFill = () => { site.form.children.splice(site.form.children.indexOf(site.save), 1); };
    // Every locator evaluate is logged with what its locator resolves to at that moment, including a call that would find
    // no element (the synthetic strict mode throws there before page.reads records anything).
    type FakeLocator = { nth(index: number): FakeLocator; locator(selector: string): FakeLocator; count(): Promise<number>; evaluate(callback: unknown, arg?: unknown): Promise<unknown> };
    const evaluations: Array<{ identity: boolean; resolved: number }> = [];
    const instrument = (locator: FakeLocator): FakeLocator => ({
      ...locator,
      nth: (index) => instrument(locator.nth(index)),
      locator: (selector) => instrument(locator.locator(selector)),
      evaluate: async (callback, arg) => {
        evaluations.push({ identity: typeof callback === "function" && Function.prototype.toString.call(callback).includes("readCurrentControlIdentity"), resolved: await locator.count() });
        return locator.evaluate(callback, arg);
      },
    });
    const pageLocator = site.page.locator;
    site.page.locator = (selector: string) => instrument(pageLocator(selector) as unknown as FakeLocator) as unknown as Record<string, unknown>;
    const { runtime } = runtimeFor(site.page);
    const session = { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" } as const;

    const outcome = await settle((runtime as any).proveCurrentOwnedJsPlacementCommit(site.page, claimFor("PLACE", "/new-post"), 3, state, session));

    expect(outcome).toEqual({ value: null });
    expect(site.page.clicks()).toEqual([]);
    expect(site.page.log()).toEqual(["website:fill(<target>)"]);
    // Save: the identity read and the onclick check before the route; website: the rehearsal fill's identity read. No
    // evaluate follows the fill, so the missing save button was refused by count() alone.
    expect(evaluations).toEqual([{ identity: true, resolved: 1 }, { identity: false, resolved: 1 }, { identity: true, resolved: 1 }]);
    // The refusal happens inside the rehearsal; its finally still removes the blocking route and the probe.
    expect(site.page.routes).toEqual([]);
    expect(site.page.window.__veriflowMutationProbe).toBeUndefined();
  });
});

/*
 * P1: an identity read that cannot be completed (it throws, evaluate is unavailable, or it returns no well-formed record)
 * establishes neither identity nor a mismatch. Before admission it keeps the transient class a failing browser read or
 * action already had (runtimeStopped -> FulfillmentRuntimeTransientError), with only the fixed unreadable token; after
 * admission each flow keeps its existing not-dispatched or uncertain handling. Nothing is acted on in either case, and an
 * observed mismatch at the same point stays permanent.
 */
describe("current observed-control identity: unreadable reads keep the established lifecycle", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  const identitySource = (read: { source: string }) => read.source.includes("readCurrentControlIdentity");
  const unreadableReads: Array<[string, IdentityReadOverride]> = [
    ["a read destroyed by a navigation", () => { throw new Error(HOSTILE); }],
    ["an unavailable evaluate", () => { throw new TypeError(`locator.evaluate is not a function: ${HOSTILE}`); }],
    ["a malformed record", () => ({ ok: true, detail: HOSTILE })],
    ["a record with a non-boolean visibility", async (_node, proceed) => ({ ...await proceed() as object, visible: "true" })],
  ];

  it.each(unreadableReads)("U1 clean login: %s before the first fill is transient with the fixed token, and nothing is filled or admitted", async (_name, identityRead) => {
    const site = loginSite({ identityRead });
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await capture(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(outcome).toEqual({ error: unreadableTransient("CLEAN_LOGIN_RUNTIME") });
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).not.toMatch(PRIVATE);
  });

  it("U1 clean login: a well-formed read that disagrees at the same point is still the permanent mismatch stop", async () => {
    const site = loginSite({ identityRead: async (_node, proceed) => ({ ...await proceed() as object, label: "Recovery email" }) });
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await capture(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(outcome).toEqual({ value: { kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: "clean_login_runtime:current_control_identity_mismatch" } });
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
  });

  it("U2 clean login: once the temporary read failure is gone, the next attempt fills and submits exactly once", async () => {
    let failing = true;
    const site = loginSite({ identityRead: (_node, proceed) => { if (failing) throw new Error(HOSTILE); return proceed(); } });
    const { runtime, repository } = runtimeFor(site.page);

    const first = await capture(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));
    expect(first).toEqual({ error: unreadableTransient("CLEAN_LOGIN_RUNTIME") });
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();

    failing = false;
    const second = await capture(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));
    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "submit:click"]);
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(second).toEqual({ value: expect.objectContaining({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT" }) });
  });

  it.each([
    ["fill", false, (form: ReturnType<typeof registrationForm>) => form.email, [] as string[]],
    ["select", true, (form: ReturnType<typeof registrationForm>) => form.country, ["email:fill(<email>)", "password:fill(<password>)"]],
    ["check", false, (form: ReturnType<typeof registrationForm>) => form.terms, ["email:fill(<email>)", "password:fill(<password>)", "confirm:fill(<password>)"]],
  ])("U3 registration %s: an unreadable target before admission is transient with the fixed token and is not acted on", async (_tool, country, pick, before) => {
    let target: SyntheticElement | null = null;
    const site = await registrationSite({ country, identityRead: (node, proceed) => { if (node === target) throw new Error(HOSTILE); return proceed(); } });
    target = pick(site);
    // The synthetic planner selects every current action; keep one option of the select so the step is not ambiguous.
    site.repository.plan.mockImplementation(async (_workRef: string, input: { pageState: StructuredPageState }) => {
      const selected = new Set<string>();
      const actions = input.pageState.actions.filter((action) => action.controlId && (action.tool !== "SELECT_OPTION" || !selected.has(action.controlId) && Boolean(selected.add(action.controlId))));
      return { plan: { nodes: actions.map((action) => ({ kind: "BROWSER_ACTION", actionId: action.actionId })) } };
    });

    const outcome = await capture(site.runtime.execute(site.claim, "worker-1"));

    expect(outcome).toEqual({ error: unreadableTransient("REGISTRATION_RUNTIME") });
    expect(site.page.reads.some((read) => read.node === target && identitySource(read))).toBe(true);
    expect(site.page.on(target!)).toEqual([]);
    expect(site.page.log()).toEqual(before);
    expect(site.page.clicks()).toEqual([]);
    expect(site.repository.admit).not.toHaveBeenCalled();
    expect(site.repository.markRegistrationSubmitted).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).not.toMatch(PRIVATE);
  });

  it("U4 repair: an identity read that fails after a repair's clearing fill throws the fixed token before the credential is typed", async () => {
    let cleared = false;
    const page = syntheticPage("/signup", { identityRead: (_node, proceed) => { if (cleared) throw new Error(HOSTILE); return proceed(); } });
    const controls = registrationForm({ invalid: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");
    controls.email.onFill = () => { cleared = true; };

    const outcome = await capture(repairInvalidCredentialPrefill(page as never, state, CREDENTIAL, "REGISTRATION"));

    expect(outcome).toEqual({ error: { name: "Error", message: "CURRENT_CONTROL_IDENTITY_UNREADABLE", transient: false, cause: null } });
    // Only the first repair's clear ran; nothing was typed and no Tab was pressed.
    expect(page.log()).toEqual(["email:fill()"]);
  });

  it("U4 repair: an identity read that fails at the second repair's pre-clear check (after the first repair's Tab) throws the fixed token before that field is cleared", async () => {
    let page: SyntheticPage;
    let controls: ReturnType<typeof registrationForm>;
    page = syntheticPage("/signup", {
      identityRead: (node, proceed) => {
        if (node === controls.password && page.log().includes("email:press(Tab)")) throw new Error(HOSTILE);
        return proceed();
      },
    });
    controls = registrationForm({ invalid: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");

    const outcome = await capture(repairInvalidCredentialPrefill(page as never, state, CREDENTIAL, "REGISTRATION"));

    expect(outcome).toEqual({ error: { name: "Error", message: "CURRENT_CONTROL_IDENTITY_UNREADABLE", transient: false, cause: null } });
    // The pre-loop checks passed for both fields and the first repair completed; the password was never cleared or typed.
    expect(page.log()).toEqual(["email:fill()", "email:pressSequentially(<email>)", "email:press(Tab)"]);
    expect(page.on(controls.password)).toEqual([]);
    expect(page.reads.filter((read) => read.node === controls.password && read.source.includes("readCurrentControlIdentity"))).toHaveLength(2);
    expect(JSON.stringify(outcome)).not.toMatch(PRIVATE);
  });

  it("U5 owned-JS pre-check: an unreadable save button throws the fixed token before the blocking route, probe or rehearsal fill", async () => {
    let failing = false;
    const site = placementSite({ identityRead: (node, proceed) => { if (failing && node === site.save) throw new Error(HOSTILE); return proceed(); } });
    const state = await observe(site.page, "/new-post");
    failing = true;
    const { runtime } = runtimeFor(site.page);
    const session = { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" } as const;

    const outcome = await capture((runtime as any).proveCurrentOwnedJsPlacementCommit(site.page, claimFor("PLACE", "/new-post"), 3, state, session));

    expect(outcome).toEqual({ error: { name: "Error", message: "CURRENT_CONTROL_IDENTITY_UNREADABLE", transient: false, cause: null } });
    expect(site.page.log()).toEqual([]);
    expect(site.page.routes).toEqual([]);
    expect(site.page.window.__veriflowMutationProbe).toBeUndefined();
  });

  it("U5 owned-JS pre-check through placement: the unreadable save button is transient with the fixed token and nothing is admitted", async () => {
    const site = placementSite({ identityRead: (node, proceed) => { if (node === site.save) throw new Error(HOSTILE); return proceed(); } });
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await capture(runtime.execute(claimFor("PLACE", "/new-post", { accountRoute: "ACCOUNTLESS", accountState: "ACCOUNT_NOT_REQUIRED" }), "worker-1"));

    expect(outcome).toEqual({ error: unreadableTransient("PLACEMENT_RUNTIME") });
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).not.toMatch(PRIVATE);
  });

  it("U6 owned-JS pre-click recheck: a save button unreadable after the rehearsal fill is not clicked, and the finally still restores", async () => {
    let filled = false;
    const site = placementSite({ identityRead: (node, proceed) => { if (filled && node === site.save) throw new Error(HOSTILE); return proceed(); } });
    const state = await observe(site.page, "/new-post");
    site.website.onFill = () => { filled = true; };
    const { runtime } = runtimeFor(site.page);
    const session = { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" } as const;

    const outcome = await capture((runtime as any).proveCurrentOwnedJsPlacementCommit(site.page, claimFor("PLACE", "/new-post"), 3, state, session));

    expect(outcome).toEqual({ error: { name: "Error", message: "CURRENT_CONTROL_IDENTITY_UNREADABLE", transient: false, cause: null } });
    expect(site.page.log()).toEqual(["website:fill(<target>)"]);
    expect(site.page.clicks()).toEqual([]);
    expect(site.page.routes).toEqual([]);
    expect(site.page.window.__veriflowMutationProbe).toBeUndefined();
  });

  it("U7 owned-JS refresh: a field unreadable between the commit fill and the refresh is transient with the fixed token and nothing is admitted", async () => {
    let failWebsite = false;
    let fills = 0;
    const site = placementSite({ identityRead: (node, proceed) => { if (failWebsite && node === site.website) throw new Error(HOSTILE); return proceed(); } });
    site.website.onFill = () => { fills += 1; if (fills === 2) failWebsite = true; };
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await capture(runtime.execute(claimFor("PLACE", "/new-post", { accountRoute: "ACCOUNTLESS", accountState: "ACCOUNT_NOT_REQUIRED" }), "worker-1"));

    expect(outcome).toEqual({ error: unreadableTransient("PLACEMENT_RUNTIME") });
    // The blocked rehearsal and the commit fill ran as before; the value read and the commit click did not.
    expect(site.page.log()).toEqual(["website:fill(<target>)", "save:click", "website:fill(<target>)"]);
    expect(site.page.reads.filter((read) => read.source.includes("\"value\" in element"))).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).not.toMatch(PRIVATE);
  });

  it("U8 after admission an unreadable commit is never clicked: login and placement stay uncertain, registration is not started, and every fact is admitted", async () => {
    const { canonicalFact } = await receiptAdmission();

    let loginAdmitted = false;
    const login = loginSite({ identityRead: (node, proceed) => { if (loginAdmitted && node === login.submit) throw new Error(HOSTILE); return proceed(); } });
    const { runtime: loginRuntime, repository: loginRepository } = runtimeFor(login.page);
    loginRepository.admit.mockImplementationOnce(async () => { loginAdmitted = true; return { mutationIntentRef: "mutation-identity-1" }; });
    const loginFact = await loginRuntime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1") as { kind: string; diagnosticRef?: string };
    expect(login.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)"]);
    expect(loginRepository.admit).toHaveBeenCalledOnce();

    let registrationAdmitted = false;
    let registrationSubmit: SyntheticElement | null = null;
    const registration = await registrationSite({ identityRead: (node, proceed) => { if (registrationAdmitted && node === registrationSubmit) throw new Error(HOSTILE); return proceed(); } });
    registrationSubmit = registration.submit;
    registration.repository.admit.mockImplementationOnce(async () => { registrationAdmitted = true; return { mutationIntentRef: "mutation-identity-1" }; });
    const registrationFact = await registration.runtime.execute(registration.claim, "worker-1") as { kind: string; diagnosticRef?: string };
    expect(registration.page.clicks()).toEqual([]);
    expect(registration.repository.admit).toHaveBeenCalledOnce();
    expect(registration.repository.markRegistrationSubmitted).not.toHaveBeenCalled();

    let placementAdmitted = false;
    const placement = placementSite({ identityRead: (node, proceed) => { if (placementAdmitted && node === placement.save) throw new Error(HOSTILE); return proceed(); } });
    const { runtime: placementRuntime, repository: placementRepository } = runtimeFor(placement.page);
    placementRepository.admit.mockImplementationOnce(async () => { placementAdmitted = true; return { mutationIntentRef: "mutation-identity-1" }; });
    const placementFact = await placementRuntime.execute(claimFor("PLACE", "/new-post", { accountRoute: "ACCOUNTLESS", accountState: "ACCOUNT_NOT_REQUIRED" }), "worker-1") as { kind: string; diagnosticRef?: string };
    // Only the blocked rehearsal click before admission; no commit click after it.
    expect(placement.page.clicks()).toEqual(["save"]);
    expect(placementRepository.admit).toHaveBeenCalledOnce();

    expect(login.page.clicks()).toEqual([]);
    expect([loginFact.kind, registrationFact.kind, placementFact.kind]).toEqual(["MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "MUTATION_DISPATCH_UNCERTAIN"]);
    expect(loginFact.diagnosticRef).toBe("login_submit:no_watch:stage:submit:error:unknown:evidence:unobserved:nav:u");
    expect(registrationFact).toEqual(expect.objectContaining({
      operation: "REGISTRATION_SUBMIT", disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "browser_mutation:registration_submit:not_dispatched:identity_unreadable",
    }));
    for (const [fact, workKind] of [[loginFact, "CLEAN_LOGIN"], [registrationFact, "REGISTER"], [placementFact, "PLACE"]] as const) {
      if (fact.diagnosticRef !== undefined) expect(fact.diagnosticRef).toMatch(DIAGNOSTIC);
      const admitted = canonicalFact(fact, workKind);
      expect(admitted.kind).toBe(fact.kind);
      expect(admitted.diagnosticRef).toBe(fact.diagnosticRef);
      expect(JSON.stringify(fact)).not.toMatch(PRIVATE);
    }
  });

  it("U9 exploration and login name binding treat an unreadable target as a refusal: no click, and no name is bound", async () => {
    const page = syntheticPage("/", { identityRead: () => { throw new Error(HOSTILE); } });
    page.document.body.append(button({ type: "button" }, "Open menu", "menu"));
    const state = await observe(page, "/");
    const action = state.actions.find((candidate) => candidate.tool === "CLICK" && candidate.derivedIntent === "NON_MUTATING_CONTROL")!;
    await expect(tryReadonlyExplorationClick(page as never, state, action)).resolves.toBe(false);
    expect(page.clicks()).toEqual([]);

    // The two fill reads succeed; the two name-binding reads after them fail; the submit read succeeds again.
    let identityReads = 0;
    const login = loginSite({ identityRead: (_node, proceed) => { identityReads += 1; if (identityReads === 3 || identityReads === 4) throw new Error(HOSTILE); return proceed(); } });
    const { runtime, repository } = runtimeFor(login.page);
    const outcome = await capture(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));
    expect(login.page.reads.filter((read) => read.source.includes(".name ??"))).toEqual([]);
    expect(login.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "submit:click"]);
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ value: expect.objectContaining({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT" }) });
    expect(JSON.stringify(outcome)).not.toMatch(PRIVATE);
  });
});
