import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, type StructuredPageState } from "@veriflow/shared";
import { FulfillmentLiveBrowserRuntime, locatorForAction, repairInvalidCredentialPrefill, selectCurrentOption, tryReadonlyExplorationClick } from "./fulfillment-live-browser-runtime";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";

/*
 * Old-source overlay for the current observed-control identity safeguard. It imports only symbols that already exist
 * at 6c8140865dac40cd843da83d49bafa8e267c9fbc and drives the real runtime action code (execute(), the exported repair,
 * select and exploration helpers, and the existing private owned-JS rehearsal) against a synthetic page.
 *
 * On the unchanged base every N* case fails on its first assertion, because a shifted element received a fill, click,
 * check or option. P*, L1 and C1 pass on both. The synthetic page is not a browser. Playwright `:visible` is modeled
 * on its own (a non-empty box and visibility:visible; opacity and aria-hidden are ignored; display:contents follows its
 * children), next to the extractor's visible() inputs on the same elements. Every locator callback, and every page
 * callback except one, is serialized and run in a fresh vm realm with only the synthetic DOM in scope, so a callback
 * that closed over a Node import fails here instead of being resolved by the mock. The one exception is the post-submit
 * registration-evidence page callback (genericRegistrationCompletionEvidence, recognized by `accountCreatedSignal` in
 * its source): it is never run and page.evaluate answers it with the canned NO_REGISTRATION_EVIDENCE value, because it
 * reads page text and class selectors this DOM does not model. In this file it is reached only after a registration
 * commit click, so it decides no N* case. No real browser timing is claimed.
 */

const ORIGIN = "https://site.test";
const CONTROL_SET = "input, textarea, select, button, a[href], [role=button], [role=checkbox], [role=combobox]";
const CREDENTIAL = Object.freeze({ loginIdentifier: "synthetic-member", email: "member@site.test", password: "Synthetic-Password-1" });
const TARGET_URL = "https://target.example/";
const DIAGNOSTIC = /^[a-z0-9][a-z0-9:_-]{0,159}$/u;
const IDENTITY_STOP = (stage: string) => ({ kind: "WORK_STOPPED", disposition: "UNSUPPORTED", next: "NEW_INTENT", diagnosticRef: `${stage}:current_control_identity_mismatch` });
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

function syntheticPage(path: string) {
  const document = new SyntheticDocument();
  const window: Record<string, unknown> = {};
  const recorded: Array<{ node: SyntheticElement; action: string; value?: string }> = [];
  const reads: Array<{ node: SyntheticElement; source: string }> = [];
  const routes: Array<(route: unknown) => Promise<void>> = [];
  const pendingAfterObservation: Array<() => void> = [];
  const location = () => new URL(path, ORIGIN);
  /** Playwright-like: the callback is serialized and runs in a fresh realm; its result comes back as JSON. */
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
      reads.push({ node, source: typeof callback === "function" ? Function.prototype.toString.call(callback) : "" });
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
      if (source.includes("frameworkHints")) for (const hook of pendingAfterObservation.splice(0)) hook();
      return value;
    },
    waitForTimeout: async () => undefined,
    waitForLoadState: async () => undefined,
    context: () => ({ cookies: async () => [] }),
    route: async (_pattern: string, handler: (route: unknown) => Promise<void>) => { routes.push(handler); },
    unroute: async (_pattern: string, handler: (route: unknown) => Promise<void>) => { routes.splice(routes.indexOf(handler), 1); },
    afterNextObservation: (hook: () => void) => { pendingAfterObservation.push(hook); },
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

function loginControls(prefix = "", unlabeledPassword = false) {
  const email = input({ type: "email", name: "email", autocomplete: "username", required: "" }, "Email", `${prefix}email`);
  // Unlabeled: no aria-label, label, placeholder, title, name or text, so the observed accessible name is null.
  const password = unlabeledPassword ? input({ type: "password" }, null, `${prefix}password`)
    : input({ type: "password", name: "password", autocomplete: "current-password", required: "" }, "Password", `${prefix}password`);
  const submit = button({ type: "submit" }, "Log in", `${prefix}submit`);
  const form = tagged(new SyntheticForm({ method: "post", action: "/login" }, email, password, submit), `${prefix}form`);
  return { form, email, password, submit };
}

function loginSite(options: { unlabeledPassword?: boolean } = {}) {
  const page = syntheticPage("/login");
  const controls = loginControls("", options.unlabeledPassword);
  page.document.body.append(controls.form);
  return { page, ...controls };
}

function registrationControls(options: { invalid?: boolean; country?: boolean } = {}) {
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

/** The real extractor, run against the synthetic DOM through the page's serialized evaluate. */
async function observe(page: SyntheticPage, path: string) {
  return extractWorkerStructuredPageState(page as never, observationCommand(path), "2026-10-15T00:00:01.000Z");
}

function claimFor(kind: "CLEAN_LOGIN" | "REGISTER", entryPath: string, latestPageState?: StructuredPageState) {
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
    current: latestPageState ? { latestPageState } : {},
  };
}

/** The runtime with only its browser-context opening and navigation replaced. observe(), planning, CAPTCHA screening,
 * fills, checks and clicks run the real code against the synthetic page. */
function runtimeFor(page: SyntheticPage) {
  const repository = {
    preparePlan: vi.fn(async () => ({})),
    // Every current control action is offered; the runtime's own filters pick fills, checks and the one commit.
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

async function registrationSite() {
  const page = syntheticPage("/signup");
  const controls = registrationControls();
  page.document.body.append(controls.form);
  const observed = await observe(page, "/signup");
  const { hashes: _hashes, ...body } = observed;
  const durableBody = { ...body, progress: { ...observed.progress, businessCheckpoint: "REGISTRATION_PREFILL_READY" } };
  const latestPageState = { ...durableBody, hashes: computeStructuredPageStateHashes(durableBody as never, observed.hashes.familyFingerprint) } as StructuredPageState;
  const { runtime, repository } = runtimeFor(page);
  return { page, ...controls, runtime, repository, claim: claimFor("REGISTER", "/signup", latestPageState) };
}

async function settle<T>(promise: Promise<T>): Promise<{ value: T } | { error: string }> {
  try { return { value: await promise }; } catch (error) { return { error: error instanceof Error ? error.message : "non-error rejection" }; }
}

function expectNoPrivateValue(outcome: unknown) {
  const text = JSON.stringify(outcome);
  for (const secret of [CREDENTIAL.password, CREDENTIAL.email, CREDENTIAL.loginIdentifier, TARGET_URL]) expect(text).not.toContain(secret);
  const diagnosticRef = (outcome as { value?: { diagnosticRef?: unknown } }).value?.diagnosticRef;
  if (diagnosticRef !== undefined) expect(diagnosticRef).toMatch(DIAGNOSTIC);
}

describe("current observed-control identity: old-source overlay", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("N1 login: an input inserted before the password after the identifier fill does not receive the password", async () => {
    const site = loginSite();
    const recovery = input({ type: "email", name: "recovery_email" }, "Recovery email", "recovery");
    site.email.onFill = () => { site.form.insertBefore(recovery, site.password); };
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.on(recovery)).toEqual([]);
    expect(site.page.on(site.password)).toEqual([]);
    expect(site.page.on(site.email)).toEqual(["fill(<email>)"]);
    expect(site.page.clicks()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: IDENTITY_STOP("clean_login_runtime") });
    expectNoPrivateValue(outcome);
  });

  it("N2 registration: an input inserted during the fill loop does not receive a later credential", async () => {
    const site = await registrationSite();
    const website = input({ type: "url", name: "website" }, "Website", "website");
    site.email.onFill = () => { site.form.insertBefore(website, site.password); };

    const outcome = await settle(site.runtime.execute(site.claim, "worker-1"));

    expect(site.page.on(website)).toEqual([]);
    expect(site.page.on(site.password)).toEqual([]);
    expect(site.page.on(site.terms)).toEqual([]);
    expect(site.page.on(site.email)).toEqual(["fill(<email>)"]);
    expect(site.page.clicks()).toEqual([]);
    expect(site.repository.admit).not.toHaveBeenCalled();
    expect(site.repository.markRegistrationSubmitted).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: IDENTITY_STOP("registration_runtime") });
    expectNoPrivateValue(outcome);
  });

  it("N2 registration: a button inserted before the commit is not clicked as the registration submit", async () => {
    const site = await registrationSite();
    const remove = button({ type: "button", name: "delete" }, "Delete account", "delete");
    site.repository.admit.mockImplementationOnce(async () => {
      site.form.insertBefore(remove, site.submit);
      return { mutationIntentRef: "mutation-identity-1" };
    });

    const outcome = await settle(site.runtime.execute(site.claim, "worker-1"));

    expect(site.page.on(remove)).toEqual([]);
    expect(site.page.clicks()).toEqual([]);
    expect(site.repository.markRegistrationSubmitted).not.toHaveBeenCalled();
    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "confirm:fill(<password>)", "terms:check"]);
    expect(site.repository.admit).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ value: expect.objectContaining({
      kind: "MUTATION_DISPATCH_NOT_STARTED", operation: "REGISTRATION_SUBMIT", mutationIntentRef: "mutation-identity-1",
      disposition: "TRANSIENT", next: "RETRY_LATER", diagnosticRef: "browser_mutation:registration_submit:not_dispatched:identity_mismatch",
    }) });
    expectNoPrivateValue(outcome);
  });

  it.each([
    ["opacity:0", (node: SyntheticElement) => { node.style = { ...node.style, opacity: "0" }; }],
    ["aria-hidden", (node: SyntheticElement) => { node.attributes.set("aria-hidden", "true"); }],
    ["hidden-attribute (shown by CSS)", (node: SyntheticElement) => { node.hidden = true; }],
  ] as const)("N3 login: an earlier %s control that Playwright counts and the extractor skips receives no credential", async (_name, conceal) => {
    const site = loginSite();
    // Same kind and same accessible name as the identifier: only the extractor visibility differs.
    const decoy = input({ type: "email", name: "contact" }, "Email", "decoy");
    conceal(decoy);
    site.form.insertBefore(decoy, site.email);
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.on(decoy)).toEqual([]);
    expect(site.page.on(site.email)).toEqual([]);
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: IDENTITY_STOP("clean_login_runtime") });
    expectNoPrivateValue(outcome);
  });

  it("N3 login: an earlier display:contents control without client rects is not clicked as the login submit", async () => {
    const site = loginSite();
    const toggle = tagged(new SyntheticElement("DIV", { role: "button" }), "toggle");
    toggle.style = { ...toggle.style, display: "contents" };
    toggle.rects = 0;
    toggle.box = { width: 0, height: 0 };
    const caption = new SyntheticElement("SPAN");
    caption.ownText = "Show password";
    toggle.append(caption);
    site.form.insertBefore(toggle, site.submit);
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.on(toggle)).toEqual([]);
    expect(site.page.clicks()).toEqual([]);
    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)"]);
    // Refused after admission: reported as an uncertain login submit (no click happened), like CONTROL_NOT_UNIQUE.
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ value: expect.objectContaining({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", mutationIntentRef: "mutation-identity-1" }) });
    expectNoPrivateValue(outcome);
  });

  it("N3 login: an earlier zero-area control that the extractor counts and Playwright skips does not move the identifier onto the password", async () => {
    const site = loginSite();
    const trap = input({ type: "url", name: "homepage" }, "Homepage", "trap");
    trap.box = { width: 0, height: 0 };
    site.form.insertBefore(trap, site.email);
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.on(site.password)).toEqual([]);
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: IDENTITY_STOP("clean_login_runtime") });
    expectNoPrivateValue(outcome);
  });

  it("N4 registration: a same-named link inserted before the commit is not clicked (changed kind)", async () => {
    const site = await registrationSite();
    const lookalike = tagged(new SyntheticAnchor({ href: "/signup/help" }, "Create account"), "lookalike");
    site.repository.admit.mockImplementationOnce(async () => {
      site.form.insertBefore(lookalike, site.submit);
      return { mutationIntentRef: "mutation-identity-1" };
    });

    const outcome = await settle(site.runtime.execute(site.claim, "worker-1"));

    expect(site.page.on(lookalike)).toEqual([]);
    expect(site.page.clicks()).toEqual([]);
    expect(site.repository.markRegistrationSubmitted).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: expect.objectContaining({
      kind: "MUTATION_DISPATCH_NOT_STARTED", diagnosticRef: "browser_mutation:registration_submit:not_dispatched:identity_mismatch",
    }) });
    expectNoPrivateValue(outcome);
  });

  it("N5 registration: a differently named checkbox inserted before the consent box is not checked", async () => {
    const site = await registrationSite();
    const marketing = input({ type: "checkbox", name: "marketing" }, "Send me marketing messages", "marketing");
    site.confirm.onFill = () => { site.form.insertBefore(marketing, site.terms); };

    const outcome = await settle(site.runtime.execute(site.claim, "worker-1"));

    expect(site.page.on(marketing)).toEqual([]);
    expect(site.page.on(site.terms)).toEqual([]);
    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "confirm:fill(<password>)"]);
    expect(site.repository.admit).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: IDENTITY_STOP("registration_runtime") });
    expectNoPrivateValue(outcome);
  });

  it("N5 select: a differently named select inserted before the observed select does not receive the option", async () => {
    const page = syntheticPage("/signup");
    const controls = registrationControls({ country: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");
    const action = state.actions.find((candidate) => candidate.tool === "SELECT_OPTION" && candidate.selection?.label === "Other")!;
    const language = tagged(new SyntheticSelect({ name: "language" }, [["Choose", ""], ["Other", "other"]]), "language");
    language.labels = [{ textContent: "Language" }];
    controls.form.insertBefore(language, controls.country);

    const outcome = await settle(selectCurrentOption(page as never, state, action));

    expect(page.on(language)).toEqual([]);
    expect(page.on(controls.country)).toEqual([]);
    expect(outcome).toEqual({ error: "CURRENT_CONTROL_IDENTITY_MISMATCH" });
  });

  it("N6 login: a form inserted before the login form after observation does not receive the identifier (no cross-form fallback)", async () => {
    const site = loginSite();
    const promoCode = input({ type: "search", name: "promo" }, "Promo code", "promo");
    const promoForm = new SyntheticForm({ method: "post", action: "/promo" }, promoCode, button({ type: "submit" }, "Apply", "apply"));
    site.page.afterNextObservation(() => { site.page.document.body.insertBefore(promoForm, site.form); });
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.on(promoCode)).toEqual([]);
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: IDENTITY_STOP("clean_login_runtime") });
    expectNoPrivateValue(outcome);
  });

  it("N6 login: an opacity:0 form with same-named fields before the login form is not used (form-level visibility divergence)", async () => {
    const site = loginSite();
    const decoy = loginControls("decoy-");
    decoy.form.style = { ...decoy.form.style, opacity: "0" };
    site.page.document.body.insertBefore(decoy.form, site.form);
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.on(decoy.email)).toEqual([]);
    expect(site.page.on(decoy.password)).toEqual([]);
    expect(site.page.on(decoy.submit)).toEqual([]);
    expect(site.page.log()).toEqual([]);
    expect(repository.admit).not.toHaveBeenCalled();
    expect(outcome).toEqual({ value: IDENTITY_STOP("clean_login_runtime") });
    expectNoPrivateValue(outcome);
  });

  it("N7 repair: an input inserted before an invalid credential field does not receive the repaired value", async () => {
    const page = syntheticPage("/signup");
    const controls = registrationControls({ invalid: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");
    const website = input({ type: "url", name: "website" }, "Website", "website");
    controls.form.insertBefore(website, controls.password);

    const outcome = await settle(repairInvalidCredentialPrefill(page as never, state, CREDENTIAL, "REGISTRATION"));

    expect(page.on(website)).toEqual([]);
    expect(page.log()).toEqual([]);
    expect(outcome).toEqual({ value: false });
  });

  it("N7 repair: an input inserted by an earlier repair's own keystrokes does not receive a later credential", async () => {
    const page = syntheticPage("/signup");
    const controls = registrationControls({ invalid: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");
    const website = input({ type: "url", name: "website" }, "Website", "website");
    // The first repair's clearing fill makes the page insert a field before the second target, after the all-or-nothing
    // check of both targets has already passed.
    controls.email.onFill = () => { if (!website.parentElement) controls.form.insertBefore(website, controls.password); };

    const outcome = await settle(repairInvalidCredentialPrefill(page as never, state, CREDENTIAL, "REGISTRATION"));

    expect(page.on(website)).toEqual([]);
    expect(page.on(controls.password)).toEqual([]);
    // The first, still observed field is fully repaired; both callers stop or observe again on false.
    expect(page.log()).toEqual(["email:fill()", "email:pressSequentially(<email>)", "email:press(Tab)"]);
    expect(outcome).toEqual({ value: false });
  });

  it("N7 repair: an input inserted by a repair's own clearing fill does not receive that repair's credential", async () => {
    const page = syntheticPage("/signup");
    const controls = registrationControls({ invalid: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");
    const recovery = input({ type: "email", name: "recovery_email" }, "Recovery email", "recovery");
    // Clearing the observed field makes the page insert a field before it, so its positional locator now resolves to
    // the inserted field between the clear and the typed credential.
    controls.email.onFill = () => { if (!recovery.parentElement) controls.form.insertBefore(recovery, controls.email); };

    const outcome = await settle(repairInvalidCredentialPrefill(page as never, state, CREDENTIAL, "REGISTRATION"));

    expect(page.on(recovery)).toEqual([]);
    expect(page.on(controls.password)).toEqual([]);
    // Only the clear of the observed field happened; no credential was typed anywhere.
    expect(page.log()).toEqual(["email:fill()"]);
    expect(outcome).toEqual({ value: false });
  });

  it("N8 exploration: a loose button inserted before the observed menu toggle is not clicked", async () => {
    const page = syntheticPage("/");
    const menu = button({ type: "button" }, "Open menu", "menu");
    page.document.body.append(menu);
    const state = await observe(page, "/");
    const action = state.actions.find((candidate) => candidate.tool === "CLICK" && candidate.derivedIntent === "NON_MUTATING_CONTROL")!;
    const danger = button({ type: "button" }, "Delete account", "danger");
    page.document.body.insertBefore(danger, menu);

    const outcome = await settle(tryReadonlyExplorationClick(page as never, state, action));

    expect(page.on(danger)).toEqual([]);
    expect(page.clicks()).toEqual([]);
    expect(outcome).toEqual({ value: false });
  });

  it("N9 owned-JS placement: a button inserted before the observed save button is not clicked in the blocked rehearsal", async () => {
    const site = placementSite();
    const state = await observe(site.page, "/new-post");
    const discard = button({ type: "button" }, "Delete draft", "discard");
    discard.onclick = () => undefined;
    site.form.insertBefore(discard, site.save);
    const { runtime } = runtimeFor(site.page);

    const outcome = await settle((runtime as any).proveCurrentOwnedJsPlacementCommit(site.page, claimFor("CLEAN_LOGIN", "/new-post"), 3, state, PLACEMENT_SESSION));

    expect(site.page.on(discard)).toEqual([]);
    expect(site.page.log()).toEqual([]);
    expect(site.page.routes).toEqual([]);
    expect(outcome).toEqual({ value: null });
  });

  it("N9 owned-JS placement: a button inserted by the rehearsal fill is not clicked (second check right before the click)", async () => {
    const site = placementSite();
    const state = await observe(site.page, "/new-post");
    const discard = button({ type: "button" }, "Delete draft", "discard");
    discard.onclick = () => undefined;
    site.website.onFill = () => { site.form.insertBefore(discard, site.save); };
    const { runtime } = runtimeFor(site.page);

    const outcome = await settle((runtime as any).proveCurrentOwnedJsPlacementCommit(site.page, claimFor("CLEAN_LOGIN", "/new-post"), 3, state, PLACEMENT_SESSION));

    expect(site.page.on(discard)).toEqual([]);
    expect(site.page.clicks()).toEqual([]);
    expect(site.page.log()).toEqual(["website:fill(<target>)"]);
    // The refusal happens inside the rehearsal; its finally still removes the blocking route and the probe.
    expect(site.page.routes).toEqual([]);
    expect(site.page.window.__veriflowMutationProbe).toBeUndefined();
    expect(outcome).toEqual({ value: null });
  });

  it("P1 login: matching current controls are filled once and the observed submit is clicked once", async () => {
    const site = loginSite();
    const { runtime, repository } = runtimeFor(site.page);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "submit:click"]);
    expect(repository.admit).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ value: expect.objectContaining({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT", mutationIntentRef: "mutation-identity-1" }) });
    expectNoPrivateValue(outcome);
  });

  it("P2 registration: matching current controls are filled, checked and submitted exactly once", async () => {
    const site = await registrationSite();

    const outcome = await settle(site.runtime.execute(site.claim, "worker-1"));

    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "confirm:fill(<password>)", "terms:check", "submit:click"]);
    expect(site.repository.admit).toHaveBeenCalledOnce();
    expect(site.repository.markRegistrationSubmitted).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ value: expect.objectContaining({ mutationIntentRef: "mutation-identity-1" }) });
    expect(["REGISTRATION_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN"]).toContain((outcome as { value: { kind: string } }).value.kind);
    expectNoPrivateValue(outcome);
  });

  it("P3 select: a matching current select receives the bound option once", async () => {
    const page = syntheticPage("/signup");
    const controls = registrationControls({ country: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");
    const action = state.actions.find((candidate) => candidate.tool === "SELECT_OPTION" && candidate.selection?.label === "Other")!;

    const outcome = await settle(selectCurrentOption(page as never, state, action));

    expect(outcome).toEqual({ value: undefined });
    expect(page.log()).toEqual(["country:selectOption(other)"]);
  });

  it("P4 repair: matching invalid credential fields are repaired once each", async () => {
    const page = syntheticPage("/signup");
    const controls = registrationControls({ invalid: true });
    page.document.body.append(controls.form);
    const state = await observe(page, "/signup");

    const outcome = await settle(repairInvalidCredentialPrefill(page as never, state, CREDENTIAL, "REGISTRATION"));

    expect(outcome).toEqual({ value: true });
    expect(page.log()).toEqual([
      "email:fill()", "email:pressSequentially(<email>)", "email:press(Tab)",
      "password:fill()", "password:pressSequentially(<password>)", "password:press(Tab)",
    ]);
  });

  it("P5 exploration: a matching loose menu toggle is clicked once", async () => {
    const page = syntheticPage("/");
    const menu = button({ type: "button" }, "Open menu", "menu");
    page.document.body.append(menu);
    const state = await observe(page, "/");
    const action = state.actions.find((candidate) => candidate.tool === "CLICK" && candidate.derivedIntent === "NON_MUTATING_CONTROL")!;

    const outcome = await settle(tryReadonlyExplorationClick(page as never, state, action));

    expect(outcome).toEqual({ value: true });
    expect(page.clicks()).toEqual(["menu"]);
  });

  it("P6 login: an unlabeled control whose accessible name is null still matches a null snapshot name", async () => {
    const site = loginSite({ unlabeledPassword: true });
    const { runtime } = runtimeFor(site.page);
    const state = await observe(site.page, "/login");
    expect(state.controls.map((control) => control.accessibleName)).toEqual(["Email", null, "Log in"]);

    const outcome = await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    expect(site.page.log()).toEqual(["email:fill(<email>)", "password:fill(<password>)", "submit:click"]);
    expect(outcome).toEqual({ value: expect.objectContaining({ kind: "MUTATION_DISPATCH_UNCERTAIN", operation: "LOGIN_SUBMIT" }) });
  });

  it("P7 owned-JS placement: the matching save button is rehearsed once behind the blocked route", async () => {
    const site = placementSite();
    const state = await observe(site.page, "/new-post");
    const { runtime } = runtimeFor(site.page);

    const outcome = await settle((runtime as any).proveCurrentOwnedJsPlacementCommit(site.page, claimFor("CLEAN_LOGIN", "/new-post"), 3, state, PLACEMENT_SESSION));

    expect(site.page.log()).toEqual(["website:fill(<target>)", "save:click"]);
    expect(site.page.routes).toEqual([]);
    expect((outcome as { value: StructuredPageState }).value.surfaces[0]!.commit).toMatchObject({ kind: "OWNED_JS_ACTION", method: "POST" });
  });

  it("L1 disclosed limitation: a same-kind same-name control inserted before the target is not distinguished", async () => {
    const site = loginSite();
    const twin = input({ type: "password", name: "password" }, "Password", "twin");
    site.email.onFill = () => { site.form.insertBefore(twin, site.password); };
    const { runtime } = runtimeFor(site.page);

    await settle(runtime.execute(claimFor("CLEAN_LOGIN", "/login"), "worker-1"));

    // Pinned, not solved: kind and sanitized name are equal, so the shifted twin still receives the password.
    expect(site.page.on(twin)).toEqual(["fill(<password>)"]);
    expect(site.page.on(site.password)).toEqual([]);
  });

  it("C1 locatorForAction stays a synchronous positional facade that reads nothing from the page", async () => {
    const site = loginSite();
    const state = await observe(site.page, "/login");
    const readsBefore = site.page.reads.length;
    const action = state.actions.find((candidate) => candidate.tool === "FILL" && candidate.valueRef === "PASSWORD")!;

    const locator = locatorForAction(site.page as never, state, action) as unknown as { then?: unknown; count(): Promise<number> };

    expect(locator).not.toBeInstanceOf(Promise);
    expect(locator.then).toBeUndefined();
    expect(site.page.reads.length).toBe(readsBefore);
    await expect(locator.count()).resolves.toBe(1);
    expect(site.page.reads.length).toBe(readsBefore);
  });
});

const PLACEMENT_SESSION = { mode: "AUTHENTICATED_READONLY", credentialPath: "EXISTING_ACCOUNT", auth: "CLEAN_LOGIN_VERIFIED" } as const;

function placementSite() {
  const page = syntheticPage("/new-post");
  const website = input({ type: "url", name: "website" }, "Website", "website");
  const save = button({ type: "button" }, "Save", "save");
  save.onclick = () => undefined;
  // The page's own JavaScript write: one same-origin POST that the rehearsal route observes and blocks.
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
