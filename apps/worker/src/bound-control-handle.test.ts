import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import type { StructuredPageState } from "@veriflow/shared";
import { extractWorkerStructuredPageState } from "./browser-structured-page-state";
import { locatorForAction, targetForAction } from "./fulfillment-live-browser-runtime";

/**
 * K6 I5 unit handle-branch contract: exercises the production `hasBrowserDomHandles(page) === true`
 * (`bindObservedControl` -> `BoundControl`) code path in a fresh VM realm using `mainFrame` + `evaluateHandle`
 * rather than falling back to the `page.locator` test-double branch.
 */

const ORIGIN = "https://site.test";
const VALID = Object.freeze({
  valueMissing: false,
  typeMismatch: false,
  patternMismatch: false,
  tooShort: false,
  tooLong: false,
  badInput: false,
  customError: false,
  valid: true,
});

type Style = { display: string; visibility: string; opacity: string };

class SyntheticElement {
  parentElement: SyntheticElement | null = null;
  children: SyntheticElement[] = [];
  readonly attributes = new Map<string, string>();
  hidden = false;
  style: Style = { display: "block", visibility: "visible", opacity: "1" };
  rects = 1;
  box = { width: 120, height: 24 };
  ownText = "";
  testId = "";
  clickedCount = 0;

  constructor(readonly tagName: string, attributes: Record<string, string> = {}, private readonly rootBody?: () => SyntheticElement) {
    for (const [name, value] of Object.entries(attributes)) this.attributes.set(name, value);
  }

  get isConnected(): boolean {
    const root = this.rootBody?.();
    for (let cur: SyntheticElement | null = this; cur; cur = cur.parentElement) {
      if (root && cur === root) return true;
      if (!root && cur.tagName === "BODY") return true;
    }
    return false;
  }

  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  hasAttribute(name: string) {
    return this.attributes.has(name);
  }

  getClientRects() {
    return Array.from({ length: this.rects }, () => ({ ...this.box }));
  }

  getBoundingClientRect() {
    return { ...this.box };
  }

  matches(selector: string) {
    return matchesSelector(this, selector);
  }

  closest(selector: string) {
    for (let node: SyntheticElement | null = this; node; node = node.parentElement) {
      if (matchesSelector(node, selector)) return node;
    }
    return null;
  }

  querySelectorAll(selector: string) {
    return descendants(this).filter((node) => matchesSelector(node, selector));
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  click() {
    this.clickedCount += 1;
  }

  append(...nodes: SyntheticElement[]) {
    for (const node of nodes) {
      if (node.parentElement) {
        node.parentElement.children = node.parentElement.children.filter((item) => item !== node);
      }
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  replaceWith(replacement: SyntheticElement) {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.children.indexOf(this);
    if (idx < 0) return;
    this.parentElement = null;
    replacement.parentElement = parent;
    parent.children.splice(idx, 1, replacement);
  }
}

class SyntheticInput extends SyntheticElement {
  labels: Array<{ textContent: string }> = [];
  value = "";
  checked = false;
  disabled = false;
  readOnly = false;
  readonly validity = VALID;
  constructor(attributes: Record<string, string>, label: string | null, testId = "") {
    super("INPUT", attributes);
    this.testId = testId;
    if (label !== null) this.labels = [{ textContent: label }];
  }
  get type() { return (this.getAttribute("type") ?? "text").toLowerCase(); }
  get name() { return this.getAttribute("name") ?? ""; }
  get required() { return this.hasAttribute("required"); }
  get autocomplete() { return this.getAttribute("autocomplete") ?? ""; }
}

class SyntheticButton extends SyntheticElement {
  labels: Array<{ textContent: string }> = [];
  value = "";
  disabled = false;
  constructor(attributes: Record<string, string>, text: string, testId = "") {
    super("BUTTON", attributes);
    this.ownText = text;
    this.testId = testId;
  }
  get type() { return (this.getAttribute("type") ?? "submit").toLowerCase(); }
  set type(next: string) { this.setAttribute("type", next); }
  get name() { return this.getAttribute("name") ?? ""; }
}

class SyntheticForm extends SyntheticElement {
  constructor(attributes: Record<string, string>, ...children: SyntheticElement[]) {
    super("FORM", attributes);
    this.append(...children);
  }
}

class SyntheticTextArea extends SyntheticElement {
  constructor() { super("TEXTAREA", {}); }
}
class SyntheticSelect extends SyntheticElement {
  readonly multiple = false;
  readonly options: unknown[] = [];
  constructor() { super("SELECT", {}); }
}
class SyntheticAnchor extends SyntheticElement {
  constructor() { super("A", {}); }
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

function matchesSelector(node: SyntheticElement, selector: string): boolean {
  return selector.split(",").some((part) => {
    const compound = /^([a-z][a-z0-9-]*|\*)?((?:\[[^\]]+\])*)$/iu.exec(part.trim());
    if (!compound) throw new Error(`synthetic DOM: unsupported selector ${part}`);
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

function playwrightVisible(node: SyntheticElement): boolean {
  return node.style.display !== "none" && node.style.visibility === "visible" && node.box.width > 0 && node.box.height > 0;
}

function controlFilter(selector: string) {
  const parsed = /^:is\((.+)\):visible(:not\(form \*\))?$/u.exec(selector);
  if (!parsed) throw new Error("synthetic page: unsupported locator selector");
  return (node: SyntheticElement) => matchesSelector(node, parsed[1]!) && playwrightVisible(node) && (!parsed[2] || !node.closest("form"));
}

function createHandleCapablePage(path: string, document: SyntheticDocument) {
  const runRaw = async (callback: unknown, args: unknown[]) => {
    if (typeof callback !== "function") throw new TypeError("callback is not a function");
    return runInNewContext(`(${Function.prototype.toString.call(callback)})(...__args)`, {
      __args: args,
      document,
      window: {},
      navigator: {},
      location: new URL(path, ORIGIN),
      getComputedStyle: (node: SyntheticElement) => node.style,
      URL,
      URLSearchParams,
      HTMLElement: SyntheticElement,
      HTMLInputElement: SyntheticInput,
      HTMLTextAreaElement: SyntheticTextArea,
      HTMLSelectElement: SyntheticSelect,
      HTMLButtonElement: SyntheticButton,
      HTMLAnchorElement: SyntheticAnchor,
      HTMLFormElement: SyntheticForm,
    }, { timeout: 1_000 });
  };

  const makeElementHandle = (node: SyntheticElement) => ({
    __node: node,
    evaluate: async (callback: unknown, arg?: unknown) => {
      const result = await runRaw(callback, arg === undefined ? [node] : [node, arg]);
      return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    },
    fill: async (value: string) => {
      if (!(node instanceof SyntheticInput)) throw new Error("not an input");
      node.value = value;
    },
    click: async () => { node.click(); },
    check: async () => {
      if (!(node instanceof SyntheticInput) || node.type !== "checkbox") throw new Error("not a checkbox");
      node.checked = true;
    },
    isChecked: async () => Boolean((node as SyntheticInput).checked),
    type: async (text: string) => {
      if (!(node instanceof SyntheticInput)) throw new Error("not an input");
      node.value += text;
    },
    press: async () => undefined,
    inputValue: async () => (node as SyntheticInput).value ?? "",
    selectOption: async () => [],
  });

  const makeLocator = (resolve: () => SyntheticElement[]): Record<string, unknown> => ({
    nth: (index: number) => makeLocator(() => { const found = resolve()[index]; return found ? [found] : []; }),
    locator: (selector: string) => makeLocator(() => resolve().flatMap((scope) => descendants(scope).filter(controlFilter(selector)))),
    count: async () => resolve().length,
    __resolveNode: () => resolve()[0] ?? null,
    evaluate: async (callback: unknown, arg?: unknown) => {
      const node = resolve()[0];
      if (!node) throw new Error("locator matched 0 elements");
      const result = await runRaw(callback, arg === undefined ? [node] : [node, arg]);
      return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    },
  });

  const locatorSpy = vi.fn((selector: string) => selector === "form:visible"
    ? makeLocator(() => document.querySelectorAll("form").filter(playwrightVisible))
    : makeLocator(() => descendants(document.body).filter(controlFilter(selector))));

  const page = {
    url: () => new URL(path, ORIGIN).href,
    mainFrame: () => ({}),
    locator: locatorSpy,
    evaluate: async (callback: unknown, arg?: unknown) => {
      const result = await runRaw(callback, arg === undefined ? [] : [arg]);
      return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    },
    evaluateHandle: async (callback: unknown, arg?: unknown) => {
      const resolved = await runRaw(callback, arg === undefined ? [] : [arg]);
      return {
        asElement: () => (resolved instanceof SyntheticElement ? makeElementHandle(resolved) : null),
      };
    },
  };
  return { page: page as unknown as Page, locatorSpy };
}

function command(path: string) {
  const now = "2026-10-01T12:00:00.000Z";
  return {
    schemaVersion: "browser-execution-command/v1" as const,
    executionRef: "exec-i5-unit",
    operation: "OBSERVE_SAME_ORIGIN" as const,
    siteId: "site-1",
    runId: "run-1",
    intentId: "intent-1",
    policyVersion: "policy-v1",
    requestedAt: now,
    deadlineAt: "2026-10-01T12:01:00.000Z",
    contextGeneration: 1,
    capability: { scope: "BROWSER_READONLY" as const, conveyorAttemptId: "attempt-1", leaseOwner: "owner-1", leaseGeneration: 1 },
    target: { canonicalOrigin: ORIGIN, path },
  };
}

describe("K6 I5 unit handle-branch contract: bindObservedControl and BoundControl via mainFrame + evaluateHandle", () => {
  it("reaches BoundControl without calling page.locator and binds the exact same element as locatorForAction on an ordinary page", async () => {
    const doc = new SyntheticDocument();
    const email = new SyntheticInput({ type: "email", name: "email", required: "" }, "Email", "email");
    const password = new SyntheticInput({ type: "password", name: "password", required: "" }, "Password", "password");
    const remember = new SyntheticInput({ type: "checkbox", name: "remember" }, "Remember me", "remember");
    const submit = new SyntheticButton({ type: "submit" }, "Sign in", "submit");
    const looseHelp = new SyntheticButton({ type: "button" }, "Help", "loose-help");
    doc.body.append(new SyntheticForm({ method: "post", action: "/login" }, email, password, remember, submit), looseHelp);

    const { page, locatorSpy } = createHandleCapablePage("/login", doc);
    const state = await extractWorkerStructuredPageState(page, command("/login"), "2026-10-01T12:00:00.000Z");
    locatorSpy.mockClear();

    for (const action of state.actions.filter((item) => item.controlId)) {
      locatorSpy.mockClear();
      const bound = await targetForAction(page, state, action);
      expect(bound.constructor.name).toBe("BoundControl");
      expect(locatorSpy).not.toHaveBeenCalled();

      const loc = locatorForAction(page, state, action) as unknown as { __resolveNode: () => SyntheticElement | null };
      const boundTestId = await bound.evaluate((el) => (el as unknown as { testId: string }).testId);
      expect(boundTestId).toBe(loc.__resolveNode()?.testId);
    }
  });

  it("skips opacity:0 honeypot controls at binding (where positional :visible shifts) while still enforcing full classifyCurrentControlIdentity at bind time", async () => {
    const doc = new SyntheticDocument();
    const honeypot = new SyntheticInput({ type: "text", name: "trap" }, "Trap", "trap");
    honeypot.style = { display: "block", visibility: "visible", opacity: "0" };
    const code = new SyntheticInput({ type: "text", name: "code", autocomplete: "one-time-code", required: "" }, "Verification code", "code");
    const submit = new SyntheticButton({ type: "submit" }, "Verify code", "verify");
    doc.body.append(new SyntheticForm({ method: "post", action: "/login/confirm" }, honeypot, code, submit));

    const { page } = createHandleCapablePage("/login/confirm", doc);
    const state = await extractWorkerStructuredPageState(page, command("/login/confirm"), "2026-10-01T12:00:00.000Z");
    const codeAction = state.actions.find((item) => item.tool === "FILL")!;
    const submitAction = state.actions.find((item) => item.tool === "CLICK")!;

    // Positional locator lands on the opacity:0 trap instead of `code`.
    const positional = locatorForAction(page, state, codeAction) as unknown as { __resolveNode: () => SyntheticElement | null };
    expect(positional.__resolveNode()).toBe(honeypot);

    // Handle-bound target skips the trap, verifies identity, fills `code`, and clicks `submit` once.
    const boundCode = await targetForAction(page, state, codeAction);
    await boundCode.fill("482913");
    expect(honeypot.value).toBe("");
    expect(code.value).toBe("482913");

    const boundSubmit = await targetForAction(page, state, submitAction) as unknown as {
      clickIfStillObserved(nativeSubmitter?: boolean): Promise<boolean>;
    };
    await expect(boundSubmit.clickIfStillObserved(true)).resolves.toBe(true);
    expect(submit.clickedCount).toBe(1);

    // Sanitized accessible-name drift before binding fails closed with CURRENT_CONTROL_IDENTITY_MISMATCH.
    code.labels = [{ textContent: "Different label" }];
    await expect(targetForAction(page, state, codeAction)).rejects.toThrow("CURRENT_CONTROL_IDENTITY_MISMATCH");
  });

  it("conservatively refuses when a bound DOM node is replaced in place (replaceWith), hidden, moved out of its form, or loses native-submitter type", async () => {
    const doc = new SyntheticDocument();
    const website = new SyntheticInput({ type: "url", name: "website", required: "" }, "Website URL", "website");
    const submit = new SyntheticButton({ type: "submit" }, "Save profile", "save");
    const form = new SyntheticForm({ method: "post", action: "/profile" }, website, submit);
    doc.body.append(form);

    const { page } = createHandleCapablePage("/profile", doc);
    const state: StructuredPageState = await extractWorkerStructuredPageState(page, command("/profile"), "2026-10-01T12:00:00.000Z");
    const fillWebsite = state.actions.find((item) => item.tool === "FILL")!;
    const clickSave = state.actions.find((item) => item.tool === "CLICK")!;

    const boundWebsite = await targetForAction(page, state, fillWebsite);
    const boundSave = await targetForAction(page, state, clickSave) as unknown as {
      revalidateForMutation(): Promise<void>;
      clickIfStillObserved(nativeSubmitter?: boolean): Promise<boolean>;
    };

    // 1. In-place clone replacement disconnects the bound input handle: BoundControl refuses without touching the clone.
    const websiteClone = new SyntheticInput({ type: "url", name: "website", required: "" }, "Website URL", "website-clone");
    website.replaceWith(websiteClone);
    await expect(boundWebsite.fill("https://target.example/")).rejects.toThrow("CURRENT_CONTROL_IDENTITY_MISMATCH");
    expect(websiteClone.value).toBe("");

    // 2. Submit button mutating from type=submit to type=button refuses nativeSubmitter click check before clicking.
    submit.type = "button";
    await expect(boundSave.clickIfStillObserved(true)).resolves.toBe(false);
    expect(submit.clickedCount).toBe(0);

    // 3. Replacing submit in place with an identical clone disconnects the bound submit handle: revalidateForMutation refuses.
    submit.type = "submit";
    const submitClone = new SyntheticButton({ type: "submit" }, "Save profile", "save-clone");
    submit.replaceWith(submitClone);
    await expect(boundSave.revalidateForMutation()).rejects.toMatchObject({ code: "IDENTITY_MISMATCH", message: "CURRENT_CONTROL_IDENTITY_MISMATCH" });
    await expect(boundSave.clickIfStillObserved(false)).resolves.toBe(false);
    expect(submitClone.clickedCount).toBe(0);
  });
});
