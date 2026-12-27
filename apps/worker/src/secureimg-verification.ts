import { createHash, createHmac, randomBytes } from "node:crypto";
import type { ElementHandle, Page, Request, Route } from "playwright";
import { persistCaptchaAttemptEvidence } from "./captcha-attempt-evidence";
import { SECUREIMG_VERIFICATION_CONTRACT as contract, type CaptchaProvider, type CaptchaVerificationAuthorizationInput, type CaptchaVerificationAuthorizationResponse, type CaptchaVerificationOutcome } from "@veriflow/shared";

export type SecureImgVerificationAuthority = Readonly<{
  workRef: string; workerId: string; authorizationRef: string; artifactRef: string;
  authorize(input: CaptchaVerificationAuthorizationInput, timeoutMs: number): Promise<CaptchaVerificationAuthorizationResponse>;
  settle(verificationRef: string, outcome: CaptchaVerificationOutcome, timeoutMs: number): Promise<void>;
}>;
type FailureReason = "CAPTCHA_VERIFY_AUTHORITY_UNPROVEN" | "CAPTCHA_VERIFY_REQUEST_UNPROVEN" | "CAPTCHA_VERIFY_RESPONSE_INVALID"
  | "CAPTCHA_VERIFY_RESPONSE_REJECTED" | "CAPTCHA_VERIFY_DEADLINE_ELAPSED" | "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID" | "CAPTCHA_VERIFY_DISPATCH_AMBIGUOUS";
type Access = Readonly<{ ref: string; token: string }>;
type Tracking = { generation: number; digest: string | null; expectedDigest: string; ambiguous: boolean; access: Access };
const tracking = new WeakMap<Page, Tracking>();
const PROFILE_MAX_BYTES = 64 * 1024;

/** Observe bytes already loaded by the page; no fetch and no source execution. */
export async function trackSecureImgVerificationProfile(page: Page, expectedScriptHash: string = contract.scriptHash) {
  if (tracking.has(page)) return;
  const access = { ref: `__veriflowSecureImg_${randomBytes(16).toString("hex")}`, token: randomBytes(32).toString("hex") };
  const state: Tracking = { generation: 0, digest: null, expectedDigest: expectedScriptHash, ambiguous: false, access };
  tracking.set(page, state);
  await page.addInitScript(({ access }) => {
    const apply = Reflect.apply;
    const define = Object.defineProperty;
    const descriptor = Object.getOwnPropertyDescriptor;
    const getAttribute = Element.prototype.getAttribute;
    const contains = Node.prototype.contains;
    const connected = descriptor(Node.prototype, "isConnected")!.get!;
    const styleGetter = descriptor(HTMLElement.prototype, "style")!.get!;
    const setProperty = CSSStyleDeclaration.prototype.setProperty;
    const nativeComputedStyle = window.getComputedStyle;
    const nativeRect = Element.prototype.getBoundingClientRect;
    const scope = window as unknown as Record<string, any>;
    let saved: any = null;
    let accepted: any = null;
    const attached = (node: Element) => apply(connected, node, []) === true;
    const attr = (node: Element, name: string) => apply(getAttribute, node, [name]);
    const style = (node: Element, name: string, value: string) => apply(setProperty, apply(styleGetter, node, []), [name, value]);
    const identity = (node: Element) => ["id", "class", "role", "data-sitekey", "data-site-key", "data-captcha", "aria-label", "src", "type"].map((name) => attr(node, name)).join("\u0000");
    const dormantPlaceholderNodes = (node: Element): Element[] | null => {
      if (!attached(node) || node.tagName !== "DIV") return null;
      const children = Array.from(node.children);
      const nodes = node.id === "captcha_window" && children.length === 0 ? [node]
        : node.id === "captcha_div" && children.length === 1 && children[0]!.tagName === "DIV"
          && children[0]!.id === "captcha_window" && children[0]!.children.length === 0 ? [node, children[0]!] : null;
      return nodes?.every((item) => {
        const rect = apply(nativeRect, item, []);
        return !(item.textContent ?? "").trim() && (rect.width === 0 || rect.height === 0)
          && !item.matches("[role],[tabindex],[onclick],[data-sitekey],[data-site-key],[data-captcha],[aria-label],.g-recaptcha,.h-captcha,.cf-turnstile");
      }) ? nodes : null;
    };
    const nativeSuccess = (value: any) => attached(value.checkbox) && attached(value.surface) && attached(value.widget)
      && attr(value.checkbox, "succesfuly") === "true" && value.surface.closest("form") === value.form
      && value.checkbox.closest("form") === value.form && apply(contains, value.widget, [value.surface]) === true;
    const cleared = (value: any) => nativeSuccess(value) && nativeComputedStyle(value.surface).display === "none"
      && nativeComputedStyle(value.checkbox).visibility === "hidden"
      && new URL(value.form.getAttribute("action") || location.href, location.href).href === value.formAction
      && identity(value.widget) === value.widgetIdentity
      && Array.from(value.widget.querySelectorAll("*")).every((node, index) => node === value.widgetNodes[index])
      && value.widget.querySelectorAll("*").length === value.widgetNodes.length
      && value.widgetNodes.every((node: Element, index: number) => identity(node) === value.identities[index]);
    const restore = () => {
      if (!saved) return true;
      const intact = saved.jquery.fn.fadeOut === saved.fade && window.setTimeout === saved.timer;
      if (saved.jquery.fn.fadeOut === saved.fade) define(saved.jquery.fn, "fadeOut", saved.fadeDescriptor);
      if (window.setTimeout === saved.timer) window.setTimeout = saved.previousTimer;
      saved = null;
      return intact;
    };
    define(scope, access.ref, { configurable: false, enumerable: false, writable: false, value: (token: string, operation: string, input?: any) => {
      if (token !== access.token) return null;
      if (operation === "restore") { accepted = null; return restore(); }
      if (operation === "accepted") return accepted !== null && cleared(accepted);
      if (operation === "diagnose") return {
        acceptedProofPresent: accepted !== null,
        nativeSuccess: accepted !== null && nativeSuccess(accepted),
        surfaceHidden: accepted !== null && nativeComputedStyle(accepted.surface).display === "none",
        checkboxHidden: accepted !== null && nativeComputedStyle(accepted.checkbox).visibility === "hidden",
        formActionIntact: accepted !== null && new URL(accepted.form.getAttribute("action") || location.href, location.href).href === accepted.formAction,
        widgetIdentityIntact: accepted !== null && identity(accepted.widget) === accepted.widgetIdentity,
        widgetNodesIntact: accepted !== null && accepted.widget.querySelectorAll("*").length === accepted.widgetNodes.length
          && Array.from(accepted.widget.querySelectorAll("*")).every((node, index) => node === accepted.widgetNodes[index]),
        widgetIdentitiesIntact: accepted !== null && accepted.widgetNodes.every((node: Element, index: number) => identity(node) === accepted.identities[index]),
      };
      if (operation === "covered") return accepted !== null && cleared(accepted) && input instanceof Element
        && (input === accepted.widget || apply(contains, accepted.widget, [input]) === true
          || accepted.wrappers.some((proof: any) => input === proof.node && attached(proof.node)
            && proof.node.parentElement === proof.parent && identity(proof.node) === proof.identity
            && proof.node.querySelectorAll("*").length === proof.nodes.length
            && Array.from(proof.node.querySelectorAll("*")).every((node, index) => node === proof.nodes[index]
              && identity(node as Element) === proof.identities[index]))
          || accepted.placeholders.some((proof: any) => input === proof.node && proof.node.parentElement === proof.parent
            && dormantPlaceholderNodes(proof.node)?.every((node, index) => node === proof.nodes[index]
              && identity(node) === proof.identities[index])));
      if (operation === "status") return saved !== null && !saved.failed && saved.fadeCount === 1 && saved.timerCount === 21
        && saved.jquery.fn.fadeOut === saved.fade && window.setTimeout === saved.timer && cleared(saved);
      if (operation === "commit") {
        if (!saved || saved.failed || saved.fadeCount !== 1 || saved.timerCount !== 21 || !cleared(saved)) return false;
        const value = saved; if (!restore()) return false; accepted = value; return true;
      }
      if (operation !== "prepare" || saved || accepted) return null;
      const { surface, verify, targets, indexes } = input;
      if (!(surface instanceof HTMLElement) || !(verify instanceof HTMLElement) || !attached(surface) || !attached(verify)
        || surface.id !== "imgs-window" || verify.id !== "captcha_verify_button" || !surface.contains(verify)
        || document.querySelectorAll("#imgs-window").length !== 1 || document.querySelectorAll("#captcha_verify_button").length !== 1) return null;
      const form = surface.closest("form"); const widget = surface.closest("#captcha_window");
      const checkboxes = document.querySelectorAll(".captcha_checkbox"); const sprites = document.querySelectorAll("#captcha_checkbox_successfully");
      if (!(form instanceof HTMLFormElement) || !(widget instanceof HTMLElement) || checkboxes.length !== 1 || sprites.length !== 1
        || !widget.contains(checkboxes[0]!) || !widget.contains(sprites[0]!) || checkboxes[0]!.closest("form") !== form
        || attr(checkboxes[0]!, "succesfuly") !== null || verify.matches("button,input,a,[onclick]") || targets.length !== 9) return null;
      const cells = Array.from(surface.querySelectorAll("#captcha_table td"));
      if (cells.length !== 9 || cells.some((cell, index) => {
        const divs = cell.querySelectorAll("div");
        return divs.length !== 1 || divs[0] !== targets[index] || divs[0]!.id !== `captcha${index + 1}`
          || divs[0]!.classList.contains("td_selected") !== indexes.includes(index);
      })) return null;
      const jquery = scope.jQuery;
      const fadeDescriptor = jquery?.fn ? descriptor(jquery.fn, "fadeOut") : null;
      if (typeof jquery !== "function" || !fadeDescriptor || typeof fadeDescriptor.value !== "function" || !fadeDescriptor.configurable) return null;
      // Some forms wrap the native widget in a CAPTCHA-labelled layout element.
      // Resolve only that original wrapper, never its unrelated children or a new challenge.
      const wrappers: any[] = [];
      for (let node = widget.parentElement, depth = 0; node && form.contains(node) && depth < 16; node = node.parentElement, depth++) {
        if (!node.matches("[class*='captcha' i], [id*='captcha' i]")) continue;
        const nodes = Array.from(node.querySelectorAll("*"));
        if (nodes.length <= 256) wrappers.push({ node, parent: node.parentElement, identity: identity(node), nodes, identities: nodes.map(identity) });
      }
      // A SecureImg page may contain an empty duplicate slot in another form. Bind only
      // its original, unrendered DIV shape; activation/replacement stays blocking.
      const placeholders = Array.from(document.querySelectorAll("#captcha_div, #captcha_window")).slice(0, 16)
        .filter((node) => !widget.contains(node) && !node.contains(widget)).flatMap((node) => {
          const nodes = dormantPlaceholderNodes(node);
          return nodes ? [{ node, parent: node.parentElement, nodes, identities: nodes.map(identity) }] : [];
        });
      const value: any = { surface, checkbox: checkboxes[0], widget, sprite: sprites[0], form, jquery, fadeDescriptor, previousTimer: window.setTimeout, fadeCount: 0, timerCount: 0, failed: false, wrappers, placeholders,
        formAction: new URL(form.getAttribute("action") || location.href, location.href).href, widgetNodes: Array.from(widget.querySelectorAll("*")),
        widgetIdentity: identity(widget), identities: Array.from(widget.querySelectorAll("*")).map(identity) };
      value.fade = function (this: any, ...args: unknown[]) {
        if (saved !== value || value.fadeCount !== 0 || this?.length !== 1 || this[0] !== surface || args.length !== 1 || args[0] !== "fast" || !nativeSuccess(value)) {
          value.failed = true; return this;
        }
        value.fadeCount++; style(surface, "display", "none"); return this;
      };
      value.timer = ((handler: TimerHandler, timeout?: number, ...args: any[]) => {
        const offset = value.timerCount * 30;
        const expected = `  $('#captcha_checkbox_successfully').css('background-position', '0 -'+(${offset})+'px')  `;
        if (saved === value && value.fadeCount === 1 && value.timerCount < 21 && handler === expected && timeout === offset
          && args.length === 0 && nativeSuccess(value) && attached(value.sprite) && value.widget.contains(value.sprite)) {
          value.timerCount++; style(value.sprite, "background-position", `0 -${offset}px`); return 0;
        }
        value.failed = true;
        return 0;
      }) as typeof window.setTimeout;
      saved = value;
      define(jquery.fn, "fadeOut", { ...fadeDescriptor, value: value.fade }); window.setTimeout = value.timer;
      return { selected: indexes.map((index: number) => String(index + 1)).join(""), origin: location.origin,
        formAction: new URL(form.getAttribute("action") || location.href, location.href).href };
    } });
  }, { access });
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) { state.generation++; state.digest = null; state.ambiguous = false; } });
  page.on("response", (response) => {
    const generation = state.generation;
    try {
      const request = response.request(); const target = new URL(response.url()); const origin = new URL(page.url());
      if (target.pathname !== contract.scriptPath || target.protocol !== "https:" || target.search || target.hash || target.username || target.password
        || !(target.hostname === origin.hostname || target.hostname.endsWith(`.${origin.hostname}`))
        || request.method() !== "GET" || request.resourceType() !== "script" || request.frame() !== page.mainFrame()
        || request.redirectedFrom() || response.status() !== 200) return;
      const headers = response.headers();
      if (!/^(?:application|text)\/(?:x-)?(?:javascript|ecmascript)(?:;|$)/iu.test(headers["content-type"] ?? "")
        || Number(headers["content-length"]) > PROFILE_MAX_BYTES) { state.ambiguous = true; return; }
      void response.body().then((body) => {
        if (state.generation !== generation || page.isClosed()) return;
        const digest = body.length > 0 && body.length <= PROFILE_MAX_BYTES ? `sha256:${createHash("sha256").update(body).digest("hex")}` : null;
        if (digest !== expectedScriptHash || state.digest && state.digest !== digest) state.ambiguous = true;
        else state.digest = digest;
      }).catch(() => { if (state.generation === generation) state.ambiguous = true; });
    } catch { /* A missing profile cannot grant verification authority. */ }
  });
  if (typeof page.once === "function") page.once("close", () => tracking.delete(page));
}

export function hasSecureImgVerificationProfile(page: Page) {
  const state = tracking.get(page);
  return !!state && state.digest === state.expectedDigest && !state.ambiguous;
}
export function secureImgProofAccess(page: Page): Access | undefined { return hasSecureImgVerificationProfile(page) ? tracking.get(page)?.access : undefined; }

export function secureImgCommitment(key: string, domain: "answer" | "request", scope: unknown, value: unknown): `hmac-sha256:${string}` {
  if (key.length < 16) throw new Error("SECUREIMG_KEY_INVALID");
  return `hmac-sha256:${createHmac("sha256", key).update(JSON.stringify([contract.contractId, domain, scope, value])).digest("hex")}`;
}

export async function prepareSecureImgVerification(page: Page, input: Readonly<{
  deadlineAt: number; key: string; authority: SecureImgVerificationAuthority; provider: CaptchaProvider; taskId: string;
  bindingHash: `sha256:${string}`; challengeHash: `sha256:${string}`; freshSession: boolean;
  artifactsDir?: string;
  canDispatch(): boolean;
  surface: ElementHandle<Element>; verify: ElementHandle<Element>; targets: ElementHandle<Element>[]; indexes: number[];
}>) {
  const verifyDeadlineAt = Math.min(input.deadlineAt - 500, Date.now() + 8_000);
  const state = tracking.get(page); const generation = state?.generation;
  if (!state || !hasSecureImgVerificationProfile(page) || !input.freshSession || input.key.length < 16
    || !input.indexes.length || input.indexes.length > 9 || new Set(input.indexes).size !== input.indexes.length
    || input.indexes.some((index) => !Number.isInteger(index) || index < 0 || index > 8)) return null;
  const indexes = [...input.indexes].sort((left, right) => left - right);
  const plan = await page.evaluate(({ access, ...nodes }) => {
    const api = (window as unknown as Record<string, any>)[access.ref];
    return typeof api === "function" ? api(access.token, "prepare", nodes) : null;
  }, { access: state.access, surface: input.surface, verify: input.verify, targets: input.targets, indexes });
  if (!plan || typeof plan.origin !== "string" || plan.selected !== indexes.map((index) => index + 1).join("")) return null;
  const expectedUrl = new URL(contract.requestPath, plan.origin).href;
  if (!expectedUrl.startsWith("https:") || expectedUrl === plan.formAction) { await restore(); return null; }
  const body = new URLSearchParams({ valid_captchas: plan.selected, btn_verify: "abc" }).toString();
  const scope = { workRef: input.authority.workRef, workerId: input.authority.workerId, authorizationRef: input.authority.authorizationRef,
    artifactRef: input.authority.artifactRef, bindingHash: input.bindingHash, challengeHash: input.challengeHash, provider: input.provider, taskId: input.taskId };
  let consumed = false; let active = true; let verificationRef: string | undefined; let responseAccepted = false;
  let settled = false; let committed = false; let pending: Promise<void> | undefined; let settlement: Promise<void> | undefined; let failure = false;
  let reason: FailureReason | undefined;
  const alive = () => active && !page.isClosed() && Date.now() < verifyDeadlineAt
    && tracking.get(page)?.generation === generation && hasSecureImgVerificationProfile(page);
  const timeout = (maximum = 8_000) => Math.max(1, Math.min(maximum, verifyDeadlineAt - Date.now()));
  async function restore() {
    return page.evaluate((access) => {
      const api = (window as unknown as Record<string, any>)[access.ref]; return typeof api === "function" && api(access.token, "restore") === true;
    }, state!.access).catch(() => false);
  }
  async function settle(outcome: CaptchaVerificationOutcome) {
    if (!verificationRef) return;
    settlement ??= input.authority.settle(verificationRef, outcome, Math.max(1, input.deadlineAt - Date.now())).then(async () => {
      settled = true;
      await persistCaptchaAttemptEvidence(input.artifactsDir, input, { stage: "outcome", outcome }, input.deadlineAt);
    });
    await settlement;
  }
  return {
    failureReason: (): FailureReason => reason ?? "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID",
    async route(route: Route) {
      const request = route.request();
      if (!alive() || !input.canDispatch() || consumed || !secureImgRequestMatches(page, request, expectedUrl, body, input.freshSession)) {
        if (request.method() === "POST") reason ??= Date.now() >= verifyDeadlineAt ? "CAPTCHA_VERIFY_DEADLINE_ELAPSED" : "CAPTCHA_VERIFY_REQUEST_UNPROVEN";
        return false;
      }
      consumed = true;
      const work = (async () => {
        let response: Awaited<ReturnType<Route["fetch"]>> | undefined;
        let phase: "authority" | "dispatch" | "response" = "authority";
        try {
          const authorization = await input.authority.authorize({ schemaVersion: "captcha-verification-authorize/v1", workerId: input.authority.workerId,
            authorizationRef: input.authority.authorizationRef, artifactRef: input.authority.artifactRef, contractId: contract.contractId,
            captchaBindingHash: input.bindingHash, challengeHash: input.challengeHash, provider: input.provider, taskId: input.taskId,
            answerDigest: secureImgCommitment(input.key, "answer", scope, indexes),
            requestDigest: secureImgCommitment(input.key, "request", scope, { method: request.method(), url: request.url(), headers: request.headers(), body }),
          }, timeout());
          if (!authorization.authorized || authorization.dispatch !== "CREATED") throw new Error("SECUREIMG_REPLAY");
          verificationRef = authorization.verificationRef;
          if (!alive() || !input.canDispatch() || Date.parse(authorization.expiresAt) <= Date.now()) throw new Error("SECUREIMG_EXPIRED");
          phase = "dispatch";
          response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: Math.min(timeout(), Date.parse(authorization.expiresAt) - Date.now()) });
          phase = "response";
          if (Number(response.headers()["content-length"]) > 16_384) throw new Error("SECUREIMG_RESPONSE_INVALID");
          const data = await response.body();
          await persistCaptchaAttemptEvidence(input.artifactsDir, input, { stage: "verification", status: response.status(),
            contentType: response.headers()["content-type"] ?? "", body: data, bindingHash: input.bindingHash, challengeHash: input.challengeHash }, verifyDeadlineAt);
          if (response.status() !== 200 || !alive() || !input.canDispatch() || Date.parse(authorization.expiresAt) <= Date.now() || data.length > 16_384 || !data.length
            || !/^(?:application\/json|text\/(?:plain|html))(?:;|$)/iu.test(response.headers()["content-type"] ?? "")) throw new Error("SECUREIMG_RESPONSE_INVALID");
          const value = JSON.parse(data.toString("utf8"));
          if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.successfully !== "boolean") throw new Error("SECUREIMG_RESPONSE_INVALID");
          if (value.successfully === false) { reason = "CAPTCHA_VERIFY_RESPONSE_REJECTED"; await route.abort("blockedbyclient").catch(() => undefined); failure = true; await settle("REJECTED"); return; }
          responseAccepted = true;
          await route.fulfill({ response, body: data });
        } catch {
          failure = true;
          reason ??= Date.now() >= verifyDeadlineAt ? "CAPTCHA_VERIFY_DEADLINE_ELAPSED"
            : phase === "authority" ? "CAPTCHA_VERIFY_AUTHORITY_UNPROVEN" : phase === "response" ? "CAPTCHA_VERIFY_RESPONSE_INVALID" : "CAPTCHA_VERIFY_DISPATCH_AMBIGUOUS";
          await route.abort("blockedbyclient").catch(() => undefined);
          await settle("DISPATCH_AMBIGUOUS").catch(() => undefined);
        } finally { await response?.dispose().catch(() => undefined); }
      })();
      pending = beforeDeadline(work, verifyDeadlineAt).catch(async () => {
        active = false; failure = true;
        reason ??= "CAPTCHA_VERIFY_DEADLINE_ELAPSED";
        await route.abort("blockedbyclient").catch(() => undefined);
        await beforeDeadline(settle("DISPATCH_AMBIGUOUS"), input.deadlineAt).catch(() => undefined);
      });
      await pending;
      return true;
    },
    async proven() {
      if (pending) await pending;
      if (!alive() || !consumed || failure || !responseAccepted) { reason ??= Date.now() >= verifyDeadlineAt ? "CAPTCHA_VERIFY_DEADLINE_ELAPSED" : "CAPTCHA_VERIFY_REQUEST_UNPROVEN"; return false; }
      const valid = await page.evaluate((access) => {
        const api = (window as unknown as Record<string, any>)[access.ref]; return typeof api === "function" && api(access.token, "status") === true;
      }, state.access);
      if (!valid) reason ??= "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID";
      return valid;
    },
    async accept() {
      if (!await this.proven()) return false;
      try { await settle("ACCEPTED"); }
      catch { reason ??= "CAPTCHA_VERIFY_DISPATCH_AMBIGUOUS"; return false; }
      committed = await page.evaluate((access) => {
        const api = (window as unknown as Record<string, any>)[access.ref]; return typeof api === "function" && api(access.token, "commit") === true;
      }, state.access);
      if (!committed) reason ??= "CAPTCHA_VERIFY_LOCAL_PROOF_INVALID";
      active = false; return committed;
    },
    async close() {
      active = false;
      if (pending) await beforeDeadline(pending, input.deadlineAt).catch(() => undefined);
      if (!settled) await beforeDeadline(settle("DISPATCH_AMBIGUOUS"), input.deadlineAt).catch(() => undefined);
      if (!committed) await restore();
    },
  };
}

async function beforeDeadline<T>(work: Promise<T>, deadlineAt: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("SECUREIMG_DEADLINE")), Math.max(0, deadlineAt - Date.now())); })]); }
  finally { if (timer) clearTimeout(timer); }
}

export function secureImgRequestMatches(page: Page, request: Request, expectedUrl: string, expectedBody: string, freshSession: boolean) {
  try {
    const headers = request.headers();
    const allowedHeaders = new Set(["accept", "accept-encoding", "accept-language", "cache-control", "connection", "content-length", "content-type", "cookie", "host", "origin", "pragma", "priority", "referer", "sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform", "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "user-agent", "x-requested-with"]);
    return request.method() === "POST" && request.resourceType() === "xhr" && !request.isNavigationRequest() && !request.redirectedFrom()
      && request.frame() === page.mainFrame() && request.url() === expectedUrl && request.postDataBuffer()?.toString("utf8") === expectedBody
      && /^(?:application\/x-www-form-urlencoded)(?:;\s*charset=UTF-8)?$/iu.test(headers["content-type"] ?? "")
      && !headers.authorization && !headers["proxy-authorization"] && (!headers.cookie || freshSession)
      && Object.keys(headers).every((name) => allowedHeaders.has(name))
      && (!headers["x-requested-with"] || headers["x-requested-with"] === "XMLHttpRequest");
  } catch { return false; }
}
