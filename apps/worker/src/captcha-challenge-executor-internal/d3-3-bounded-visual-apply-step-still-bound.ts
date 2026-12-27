import type { Page, Frame } from "playwright";
import { createHash } from "node:crypto";
import { trackedCaptchaClickListenerKeys, boundedCaptchaObservation, remainingCaptchaObservationMs, boundedVisualRealmSafe, captchaRequestMethodClass, captchaRequestResourceClass, forbiddenCaptchaHydrationHeaderKinds, isOfficialRecaptchaFallbackFrame, isOfficialRecaptchaProviderFrame } from "./d1-0-image-captcha-topology-reason";
import type { CapturedBoundedVisualCaptcha, CaptchaHydrationRequestShapeInput, CaptchaHydrationRequestProjection, CustomImageGrid, RecaptchaGrid } from "./d1-0-image-captcha-topology-reason";
import { BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR, BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR, BOUNDED_VISUAL_CAPTCHA_SELECTOR, opaqueCustomGridBindings, GENERIC_CAPTCHA_MARKER_SELECTOR, answerHash } from "./d0-0-fulfillment-captcha-contract-status";
import type { BoundedVisualApplyHandles, CaptchaRevealEffect, CaptchaHydrationRequestRejectionReason, CaptchaLocator, CaptchaFormSubmitGuardState } from "./d0-0-fulfillment-captcha-contract-status";
import { boundedVisualVerifySignature, boundedCaptchaDeadlineOperation, sameUnconsumedVisualPixels, captchaObservationWindowMs } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { CaptchaRevealEffectReceipt, CaptchaHydrationRequestAnalysis } from "./d2-0-fulfillment-captcha-hydration-authority";
import { findRecaptchaGridOnce, isOfficialRecaptchaAnchorFrame, isOfficialRecaptchaChallengeFrame } from "./d2-1-same-clip";

export async function boundedVisualApplyStepStillBound(
  page: Page,
  captured: CapturedBoundedVisualCaptcha,
  handles: BoundedVisualApplyHandles,
  deadlineAt: number,
  point?: Readonly<{ x: number; y: number }>,
  targetIndex?: number,
  consumedTargetIndexes: ReadonlySet<number> = new Set(),
) {
  if (captured.mode === "surface") {
    const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
    const sameNodes = await boundedCaptchaObservation(page, () => Promise.all([
      captured.surface.evaluate((node, expected) => node === expected, handles.surface),
      (captured.mutationScope ?? captured.surface).evaluate((node, expected) => node === expected, handles.mutationScope),
      captured.instruction.evaluate((node, expected) => node === expected, handles.instruction),
      ...(captured.verify && handles.verify ? [captured.verify.evaluate((node, expected) => node === expected, handles.verify)] : []),
      ...captured.targets.map((target, index) => consumedTargetIndexes.has(index) ? Promise.resolve(true)
        : target.evaluate((node, expected) => node === expected, handles.targets[index]!)),
    ]), remainingCaptchaObservationMs(page, deadlineAt));
    if (sameNodes.some((same) => !same)) return false;
    if (captured.verify && (!handles.verify || !captured.verifyBox
      || await boundedVisualVerifySignature(page, captured.verify, deadlineAt) !== captured.verifySignature)) return false;
    if (consumedTargetIndexes.size > 0 && captured.targetBoxes.length > 0) {
      const currentImage = await boundedCaptchaDeadlineOperation(page, deadlineAt,
        (windowMs) => captured.surface.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(5_000, windowMs) }));
      if (!sameUnconsumedVisualPixels(captured.image, currentImage,
        captured.targetBoxes.filter((_box, index) => consumedTargetIndexes.has(index)))) return false;
    }
    return boundedCaptchaObservation(page, () => handles.surface.evaluate((node, input) => {
      const instruction = input.instruction;
      const form = node.closest("form");
      const semanticInstruction = instruction.matches(input.instructionSelector);
      if (!node.isConnected || !instruction.isConnected || !(form instanceof HTMLFormElement)
        || !input.mutationScope.isConnected || !input.mutationScope.contains(node) || input.mutationScope.closest("form") !== form
        || instruction.closest("form") !== form
        || !(node.contains(instruction) || semanticInstruction && instruction.matches(input.widgetSelector))) return false;
      const rendered = (element: Element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0
          && rect.width > 0 && rect.height > 0;
      };
      if (!rendered(node) || !rendered(instruction) || !input.mutationScope.matches(input.widgetSelector)) return false;
      const forms = Array.from(document.querySelectorAll("form"));
      const action = new URL(form.getAttribute("action") || location.href, location.href);
      if (forms.length !== input.formScope.formCount || forms.indexOf(form) !== input.formScope.formIndex
        || `${action.origin}${action.pathname}` !== input.formScope.actionTarget) return false;
      const rounded = (value: number) => Math.round(value * 100) / 100;
      const rect = node.getBoundingClientRect();
      if (rounded(rect.x) !== input.box.x || rounded(rect.y) !== input.box.y
        || rounded(rect.width) !== input.box.width || rounded(rect.height) !== input.box.height) return false;
      const directTask = (element: Element) => Array.from(element.childNodes)
        .filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => child.textContent ?? "")
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim();
      const task = (instruction instanceof HTMLElement ? instruction.innerText : instruction.textContent ?? "").replace(/\s+/gu, " ").trim();
      if (task !== input.sourceTask || task.length < 4 || task.length > 256 || /[\u0000]/u.test(task)) return false;
      if (!semanticInstruction) {
        const identityTokens = `${instruction.id} ${instruction.getAttribute("class") ?? ""}`
          .toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
        const bounded = (element: Element) => {
          const candidateRect = element.getBoundingClientRect();
          return rendered(element) && candidateRect.width >= 32 && candidateRect.height >= 32
            && candidateRect.width <= 2_048 && candidateRect.height <= 2_048;
        };
        const boundedWidgetParts = Array.from(node.querySelectorAll(input.widgetSelector)).filter((candidate) => candidate !== instruction
          && bounded(candidate) && directTask(candidate).length === 0);
        if (!identityTokens.some((token) => ["instruction", "task", "prompt", "question", "text", "label", "title"].includes(token))
          || !/\b(?:click|select|choose|mark|tap|pick|find|identify)\b/iu.test(task)
          || boundedWidgetParts.length < 2) return false;
      }
      if (input.verify) {
        const verify = input.verify;
        const verifyRect = verify.getBoundingClientRect();
        const expected = input.verifyBox;
        if (!expected || !verify.isConnected || !node.contains(verify) || verify.closest("form") !== form || !rendered(verify)
          || rounded(verifyRect.x - rect.x) !== expected.x || rounded(verifyRect.y - rect.y) !== expected.y
          || rounded(verifyRect.width) !== expected.width || rounded(verifyRect.height) !== expected.height) return false;
        const exposed = document.elementFromPoint(verifyRect.x + verifyRect.width / 2, verifyRect.y + verifyRect.height / 2);
        if (!exposed || !(verify === exposed || verify.contains(exposed))) return false;
      }
      if (!input.point) return true;
      if (input.answerBoxes.length > 0 && !input.answerBoxes.some((box) => input.point!.x >= box.x && input.point!.y >= box.y
        && input.point!.x < box.x + box.width && input.point!.y < box.y + box.height)) return false;
      const target = document.elementFromPoint(rect.left + input.point.x, rect.top + input.point.y);
      if (!target || !(target === node || node.contains(target))) return false;
      if (input.expectedTarget) {
        const tracker = input.listenerAccess
          ? (window as typeof window & Record<string, unknown>)[input.listenerAccess.apiRef] : undefined;
        if (typeof tracker !== "function" || !input.listenerAccess
          || tracker(input.listenerAccess.token, "element-exposed", input.expectedTarget, undefined, false, undefined, node) !== true
          || !(target === input.expectedTarget || input.expectedTarget.contains(target))) return false;
      }
      const interactive = target.closest("a,button,input,select,textarea,label,iframe,object,embed,[contenteditable='true'],[role='button'],[role='link'],[role='checkbox'],[role='radio'],[role='switch']");
      return !interactive || !node.contains(interactive);
    }, {
      instruction: handles.instruction,
      mutationScope: handles.mutationScope,
      verify: handles.verify,
      verifyBox: captured.verifyBox,
      widgetSelector: BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR,
      instructionSelector: BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR,
      formScope: captured.formScope,
      box: captured.box,
      sourceTask: captured.sourceTask,
      answerBoxes: captured.targetBoxes,
      expectedTarget: captured.grid && targetIndex !== undefined ? handles.targets[targetIndex]! : null,
      listenerAccess,
      point,
    }), remainingCaptchaObservationMs(page, deadlineAt));
  }
  if (!captured.verify || !handles.verify) return false;
  const verifyLocator = captured.verify;
  const verifyHandle = handles.verify;
  if (!boundedVisualRealmSafe(page)) return false;
  const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
  const sameNodes = await boundedCaptchaObservation(page, () => Promise.all([
    captured.surface.evaluate((node, expected) => node === expected, handles.surface),
    captured.instruction.evaluate((node, expected) => node === expected, handles.instruction),
    verifyLocator.evaluate((node, expected) => node === expected, verifyHandle),
    ...captured.targets.map((target, index) => target.evaluate((node, expected) => node === expected, handles.targets[index]!)),
    ...captured.targetOwners.map((owner, index) => owner
      ? owner.evaluate((node, expected) => node === expected, handles.targetOwners[index]!)
      : Promise.resolve(true)),
  ]), remainingCaptchaObservationMs(page, deadlineAt));
  if (sameNodes.some((same) => !same)) return false;
  const sameTargetBoxes = await boundedCaptchaObservation(page, () => Promise.all(handles.targets.map((target, index) => target.evaluate((node, input) => {
    const surface = input.surface;
    if (!node.isConnected || !surface.isConnected || !surface.contains(node)) return false;
    const surfaceRect = surface.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const rounded = (value: number) => Math.round(value * 100) / 100;
    return rounded(rect.left - surfaceRect.left) === input.box.x
      && rounded(rect.top - surfaceRect.top) === input.box.y
      && rounded(rect.width) === input.box.width
      && rounded(rect.height) === input.box.height;
  }, { surface: handles.surface, box: captured.targetBoxes[index]! }))), remainingCaptchaObservationMs(page, deadlineAt));
  if (sameTargetBoxes.some((same) => !same)) return false;
  return boundedCaptchaObservation(page, () => handles.surface.evaluate((node, input) => {
    const instruction = input.instruction;
    const verify = input.verify;
    const tracker = input.listenerAccess
      ? (window as typeof window & Record<string, unknown>)[input.listenerAccess.apiRef]
      : undefined;
    const ownerListenerIds = (owner: EventTarget) => {
      if (typeof tracker !== "function" || !input.listenerAccess) return [];
      const ids = tracker(input.listenerAccess.token, "ids", owner);
      return Array.isArray(ids) && ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id !== 0)
        ? ids as number[] : [];
    };
    const form = node.closest("form");
    if (!node.isConnected || !instruction.isConnected || !verify.isConnected || !(form instanceof HTMLFormElement)
      || instruction.closest("form") !== form || verify.closest("form") !== form) return false;
    const rendered = (element: Element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0
        && rect.width > 0 && rect.height > 0;
    };
    if (!rendered(node) || !rendered(instruction) || !rendered(verify)) return false;
    if (input.targetOwners.some((owner) => owner !== null
      && (!owner.isConnected || owner !== node && !node.contains(owner)))) return false;
    const documentElements = Array.from(document.querySelectorAll("*"));
    const currentListenerChain = (target: Element) => {
      const chain: Array<{ scope: number; ids: number[] }> = [];
      let current: Element | null = target;
      while (current) {
        const html = current as HTMLElement;
        if (typeof html.onclick === "function" || html.hasAttribute("onclick")) return null;
        const ids = ownerListenerIds(current);
        if (ids.length > 0) chain.push({ scope: documentElements.indexOf(current), ids });
        current = current.parentElement;
      }
      if (typeof document.onclick === "function" || typeof window.onclick === "function") return null;
      const documentIds = ownerListenerIds(document);
      if (documentIds.length > 0) chain.push({ scope: -1, ids: documentIds });
      const windowIds = ownerListenerIds(window);
      if (windowIds.length > 0) chain.push({ scope: -2, ids: windowIds });
      return chain;
    };
    const consumedChains = input.consumedTargetIndexes.map((index) => index === -1
      ? input.surfaceListenerChain : input.targetListenerChains[index] ?? []);
    const requiredListenerChain = (
      expected: ReadonlyArray<Readonly<{ scope: number; ids: ReadonlyArray<number> }>>,
      clicking: boolean,
    ) => {
      let consumedOnce = false;
      const required = expected.map((entry) => {
        const ownerConsumed = consumedChains.some((chain) => chain.some((candidate) => candidate.scope === entry.scope));
        if (clicking && ownerConsumed && entry.ids.some((id) => id < 0)) consumedOnce = true;
        const ids = ownerConsumed ? entry.ids.filter((id) => id > 0) : entry.ids;
        return ids.length > 0 ? { scope: entry.scope, ids } : null;
      }).filter((entry): entry is { scope: number; ids: number[] } => entry !== null);
      return consumedOnce ? null : required;
    };
    const sameListenerChain = (target: Element, expected: ReadonlyArray<Readonly<{ scope: number; ids: ReadonlyArray<number> }>>, clicking: boolean) => {
      const required = requiredListenerChain(expected, clicking);
      const current = currentListenerChain(target);
      return required !== null && current !== null && current.length === required.length
        && current.every((entry, chainIndex) => entry.scope === required[chainIndex]?.scope
          && entry.ids.length === required[chainIndex]?.ids.length
          && entry.ids.every((id, idIndex) => id === required[chainIndex]!.ids[idIndex]));
    };
    if (!sameListenerChain(node, input.surfaceListenerChain, Boolean(input.point))) return false;
    if (!sameListenerChain(verify, input.verifyListenerChain, false)) return false;
    for (const [index, target] of input.targets.entries()) {
      if (!target.isConnected || !node.contains(target)) return false;
      const expected = input.targetListenerChains[index] ?? [];
      if (!sameListenerChain(target, expected, Boolean(input.point) && input.targetIndex === index)) return false;
    }
    const widget = node.matches(input.surfaceSelector)
      ? node.parentElement?.closest(input.widgetSelector)
      : node.matches(input.widgetSelector) ? node : node.parentElement?.closest(input.widgetSelector);
    if (!widget || !(instruction.parentElement?.closest(input.widgetSelector) === widget || node === widget && widget.contains(instruction))
      || !(verify.parentElement?.closest(input.widgetSelector) === widget || node === widget && widget.contains(verify))) return false;
    const forms = Array.from(document.querySelectorAll("form"));
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    if (forms.length !== input.formScope.formCount || forms.indexOf(form) !== input.formScope.formIndex
      || `${action.origin}${action.pathname}` !== input.formScope.actionTarget) return false;
    const rounded = (value: number) => Math.round(value * 100) / 100;
    const rect = node.getBoundingClientRect();
    if (rounded(rect.x) !== input.box.x || rounded(rect.y) !== input.box.y
      || rounded(rect.width) !== input.box.width || rounded(rect.height) !== input.box.height) return false;
    const task = (instruction.textContent ?? "").replace(/\s+/gu, " ").trim();
    if (task !== input.sourceTask || task.length < 4 || task.length > 256 || /[\u0000]/u.test(task)
      || instruction.matches("label,[contenteditable='true']")
      || instruction.querySelector("input,textarea,select,[contenteditable='true']")) return false;
    const verifyLabel = verify instanceof HTMLInputElement ? verify.value : verify.textContent ?? "";
    if (!(verify instanceof HTMLButtonElement && verify.type === "button"
      || verify instanceof HTMLInputElement && verify.type === "button")
      || !/(?:verify|check|continue|confirm|validate|done)/iu.test(verifyLabel.trim())) return false;
    if (!input.point) return true;
    const target = document.elementFromPoint(rect.left + input.point.x, rect.top + input.point.y);
    if (!target || target === verify || verify.contains(target)) return false;
    if (!input.expectedTarget) return target === node || node.contains(target);
    return target === input.expectedTarget || input.expectedTarget.contains(target);
  }, {
    instruction: handles.instruction,
    verify: verifyHandle,
    targetOwners: handles.targetOwners,
    targetOwnerListenerIds: captured.targetOwnerListenerIds,
    targets: handles.targets,
    surfaceListenerChain: captured.surfaceListenerChain,
    verifyListenerChain: captured.verifyListenerChain,
    targetListenerChains: captured.targetListenerChains,
    consumedTargetIndexes: [...consumedTargetIndexes],
    targetIndex,
    listenerAccess,
    surfaceSelector: BOUNDED_VISUAL_CAPTCHA_SELECTOR,
    widgetSelector: BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR,
    formScope: captured.formScope,
    box: captured.box,
    sourceTask: captured.sourceTask,
    point,
    expectedTarget: targetIndex === undefined ? null : handles.targets[targetIndex]!,
  }), remainingCaptchaObservationMs(page, deadlineAt));
}


export function wrapCaptchaRevealEffect(effect: CaptchaRevealEffect | null): CaptchaRevealEffectReceipt | null {
  return effect ? Object.freeze({ effect }) : null;
}


/** Classifies a CAPTCHA hydration request without retaining URL, header or
 * field values. The exact request shape is still bound by an HMAC proof and
 * the one-shot authority; this projection exists so a blocked request has a
 * useful, safe explanation instead of collapsing to `null`. */
export function classifyCaptchaHydrationRequestShape(input: CaptchaHydrationRequestShapeInput): CaptchaHydrationRequestAnalysis {
  const method = captchaRequestMethodClass(input.method);
  const resource = captchaRequestResourceClass(input.resourceType);
  const bodyBytes = input.body?.byteLength ?? 0;
  const bodySize = bodyBytes === 0 ? "none" : bodyBytes <= 1_024 ? "small" : bodyBytes <= 16_384 ? "medium" : "large";
  const target = input.requestOrigin && input.requestPath ? `${input.requestOrigin}${input.requestPath}` : "invalid";
  const targetHash = createHash("sha256").update(target).digest("hex");
  const headerKeys = Object.keys(input.headers).map((key) => key.toLowerCase()).sort();
  const sessionCookie = headerKeys.includes("cookie")
    && input.sessionCookiePolicy?.kind === "fresh-registration"
    && input.sessionCookiePolicy.emptyContextProven ? "fresh-registration" as const : undefined;
  const forbiddenHeaderKinds = forbiddenCaptchaHydrationHeaderKinds(headerKeys, input.sessionCookiePolicy);
  const headerForbidden = forbiddenHeaderKinds.length > 0;
  const requestedWithInvalid = input.headers["x-requested-with"] !== undefined
    && input.headers["x-requested-with"].toLowerCase() !== "xmlhttprequest";
  const rawContentType = (input.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
  const contentType: CaptchaHydrationRequestProjection["contentType"] = rawContentType === "application/x-www-form-urlencoded"
    ? "form" : rawContentType === "application/json" ? "json" : rawContentType === "text/plain" || rawContentType === "" ? "plain" : "unsupported";
  let queryKeys = [...input.queryKeys].sort();
  let bodyKeys: string[] = [];
  let bodyShape = "";
  let bodyShapeInvalid = false;
  try {
    if (contentType === "form") {
      const params = new URLSearchParams((input.body ?? Buffer.alloc(0)).toString("utf8"));
      bodyKeys = [...params.keys()].sort();
      bodyShapeInvalid = !bodyKeys.length || [...params.values()].some((value) => value.length > 512);
      bodyShape = `form:${bodyKeys.join(",")}`;
    } else if (contentType === "json") {
      const parsed = JSON.parse((input.body ?? Buffer.alloc(0)).toString("utf8"));
      bodyKeys = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).sort() : [];
      bodyShapeInvalid = !parsed || typeof parsed !== "object" || Array.isArray(parsed)
        || Object.values(parsed as Record<string, unknown>).some((value) => value !== null && !["string", "number", "boolean"].includes(typeof value));
      bodyShape = `json:${bodyKeys.join(",")}`;
    } else if (contentType === "plain") {
      bodyShape = `plain-sha256:${createHash("sha256").update(input.body ?? Buffer.alloc(0)).digest("hex")}`;
    } else bodyShapeInvalid = true;
  } catch { bodyShapeInvalid = true; }
  const keys = [...queryKeys, ...bodyKeys];
  const sensitiveField = keys.some((key) => /^(?:e-?mail|user(?:name)?|login|pass(?:word)?|password_confirmation|phone|mailbox|cookie|authorization|secret|credential)$/iu.test(key));
  const fieldClass: CaptchaHydrationRequestProjection["fieldClass"] = sensitiveField ? "credential-like"
    : keys.length && keys.every((key) => /^(?:captcha|challenge|site(?:key|_key)?|page(?:url|_url)?|action|nonce|token|response|id|key)$/iu.test(key)) ? "captcha" : "unknown";
  const formAction = input.formActionTarget == null || !input.requestOrigin || !input.requestPath ? "unknown"
    : `${input.requestOrigin}${input.requestPath}` === input.formActionTarget ? "same" : "different";
  const projectionBase: Omit<CaptchaHydrationRequestProjection, "rejection"> = {
    schemaVersion: "captcha-hydration-request/v1", method, resource, navigation: input.navigation,
    origin: input.pageOrigin && input.requestOrigin ? input.pageOrigin === input.requestOrigin ? "same" : "cross" : "invalid",
    frame: input.frame, bodySize, contentType, headerClass: headerForbidden ? "forbidden" : "safe", headerCount: headerKeys.length,
    ...(headerForbidden ? { forbiddenHeaderKinds } : {}),
    ...(sessionCookie && !headerForbidden ? { sessionCookie } : {}),
    queryKeyCount: queryKeys.length, bodyKeyCount: bodyKeys.length, fieldClass, targetHash,
    binding: /^sha256:[a-f0-9]{64}$/u.test(input.bindingHash ?? "") ? "valid" : "invalid", formAction,
  };
  const rejection: CaptchaHydrationRequestRejectionReason | null = input.navigation ? "NAVIGATION_REQUEST"
    : method !== "post" ? "METHOD_NOT_POST" : !["xhr", "fetch"].includes(resource) ? "RESOURCE_NOT_XHR"
      : projectionBase.binding === "invalid" ? "BINDING_INVALID" : bodySize === "none" ? "BODY_MISSING"
        : bodyBytes > 1_024 ? "BODY_TOO_LARGE" : !input.requestUrl || !input.requestOrigin || !input.requestPath ? "URL_INVALID"
          : projectionBase.origin !== "same" ? "CROSS_ORIGIN" : input.frame !== "main" ? "MAIN_FRAME_MISMATCH"
            : formAction === "same" ? "FORM_ACTION_COLLISION" : headerForbidden ? "FORBIDDEN_HEADER"
              : requestedWithInvalid ? "X_REQUESTED_WITH_INVALID" : contentType === "unsupported" ? "CONTENT_TYPE_UNSUPPORTED"
                : bodyShapeInvalid ? "BODY_SHAPE_INVALID" : sensitiveField ? "SENSITIVE_FIELD" : null;
  const projection = Object.freeze({ ...projectionBase, rejection });
  if (rejection) return Object.freeze({ projection, structure: null, rejection });
  const proofTarget = `${input.requestOrigin}${input.requestPath}`;
  const structure = ["captcha-hydration/v1", input.method.toUpperCase(), proofTarget, input.resourceType, input.bindingHash!, rawContentType || "text/plain", `headers:${headerKeys.join(",")}`, ...(sessionCookie ? [`session-cookie:${sessionCookie}`] : []), `query:${queryKeys.join(",")}`, bodyShape].join("\0");
  return Object.freeze({ projection, structure, rejection: null });
}


export async function retainedCustomGridBindingHash(
  page: Page,
  grid: CustomImageGrid,
  deadlineAt?: number,
): Promise<`sha256:${string}` | undefined> {
  const binding = opaqueCustomGridBindings.get(page);
  if (!binding) return undefined;
  const stillBound = await boundedCaptchaObservation(page, () => grid.marker.evaluate((marker, input) => {
    const control = input.control;
    const form = marker.closest("form");
    const forms = Array.from(document.querySelectorAll("form"));
    const markers = Array.from(document.querySelectorAll(input.markerSelector));
    return marker.isConnected && control.isConnected
      && form instanceof HTMLFormElement && control.closest("form") === form
      && (marker === control || marker.contains(control))
      && forms.length === input.formCount && forms.indexOf(form) === input.formIndex
      && markers.indexOf(marker) === input.markerIndex;
  }, {
    control: binding.control,
    markerSelector: GENERIC_CAPTCHA_MARKER_SELECTOR,
    markerIndex: binding.markerIndex,
    formIndex: binding.formIndex,
    formCount: binding.formCount,
  }), captchaObservationWindowMs(page, deadlineAt));
  if (stillBound) return binding.bindingHash;
  if (opaqueCustomGridBindings.get(page) === binding) opaqueCustomGridBindings.delete(page);
  await binding.control.dispose().catch(() => undefined);
  return undefined;
}


export async function screenshotCustomImageGrid(page: Page, grid: CustomImageGrid, deadlineAt: number) {
  return boundedCaptchaDeadlineOperation(
    page,
    deadlineAt,
    (windowMs) => page.screenshot({ type: "png", scale: "css", clip: grid.clip, caret: "initial", timeout: Math.min(5_000, windowMs) }),
  );
}


export async function armCaptchaFormSubmitGuard(page: Page, marker: CaptchaLocator, deadlineAt?: number) {
  return boundedCaptchaObservation(page, () => marker.evaluate((node) => {
    const form = node.closest("form");
    if (!form) return false;
    const holder = window as typeof window & { __veriflowCaptchaGuard?: CaptchaFormSubmitGuardState };
    if (holder.__veriflowCaptchaGuard) return holder.__veriflowCaptchaGuard.form === form;
    const state = { attempted: false, submit: form.submit, requestSubmit: form.requestSubmit };
    const prevent = (event: Event) => { state.attempted = true; event.preventDefault(); event.stopImmediatePropagation(); };
    form.addEventListener("submit", prevent, true);
    Object.defineProperty(form, "submit", { configurable: true, value: () => { state.attempted = true; } });
    Object.defineProperty(form, "requestSubmit", { configurable: true, value: () => { state.attempted = true; } });
    holder.__veriflowCaptchaGuard = { form, state, prevent };
    return true;
  }), captchaObservationWindowMs(page, deadlineAt));
}


export async function releaseCaptchaFormSubmitGuard(page: Page, deadlineAt?: number) {
  return boundedCaptchaObservation(page, () => page.evaluate(() => {
    const holder = window as typeof window & { __veriflowCaptchaGuard?: CaptchaFormSubmitGuardState };
    const guard = holder.__veriflowCaptchaGuard;
    if (!guard) return true;
    guard.form.removeEventListener("submit", guard.prevent, true);
    Object.defineProperty(guard.form, "submit", { configurable: true, value: guard.state.submit });
    Object.defineProperty(guard.form, "requestSubmit", { configurable: true, value: guard.state.requestSubmit });
    delete holder.__veriflowCaptchaGuard;
    return guard.state.attempted;
  }), captchaObservationWindowMs(page, deadlineAt));
}


export async function captchaFormSubmitAttempted(page: Page, deadlineAt?: number) {
  return boundedCaptchaObservation(page, () => page.evaluate(() => Boolean((window as typeof window & {
    __veriflowCaptchaGuard?: { state?: { attempted?: boolean } };
  }).__veriflowCaptchaGuard?.state?.attempted)), captchaObservationWindowMs(page, deadlineAt));
}


export async function findRecaptchaGrid(scope: Frame, deadlineAt?: number): Promise<RecaptchaGrid | null> {
  return boundedCaptchaObservation(scope.page(), () => findRecaptchaGridOnce(scope), captchaObservationWindowMs(scope.page(), deadlineAt));
}


export function recaptchaFrameTopology(page: Page) {
  const frames = typeof page.frames === "function" ? page.frames() : [];
  const anchors = frames.filter(isOfficialRecaptchaAnchorFrame);
  const challenges = frames.filter(isOfficialRecaptchaChallengeFrame);
  const fallbacks = frames.filter(isOfficialRecaptchaFallbackFrame);
  const unsupportedProviders = frames.filter((frame) => isOfficialRecaptchaProviderFrame(frame)
    && !isOfficialRecaptchaAnchorFrame(frame)
    && !isOfficialRecaptchaChallengeFrame(frame)
    && !isOfficialRecaptchaFallbackFrame(frame));
  return Object.freeze({
    anchor: anchors.length === 1 ? anchors[0]! : null,
    challenge: challenges.length === 1 ? challenges[0]! : null,
    fallback: fallbacks.length === 1 ? fallbacks[0]! : null,
    unsupportedProvider: unsupportedProviders.length === 1 ? unsupportedProviders[0]! : null,
    ambiguous: anchors.length > 1 || challenges.length > 1 || fallbacks.length > 1 || unsupportedProviders.length > 1
      || fallbacks.length > 0 && anchors.length + challenges.length + unsupportedProviders.length > 0
      || unsupportedProviders.length > 0 && anchors.length + challenges.length > 0,
  });
}


export async function recaptchaResponseFingerprint(page: Page, deadlineAt?: number) {
  const values = await boundedCaptchaObservation(page, () => page.evaluate(() => Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "textarea[name='g-recaptcha-response'], input[name='g-recaptcha-response']",
  )).map((field) => field.value.trim())), captchaObservationWindowMs(page, deadlineAt));
  const filled = values.filter((value) => value.length > 0);
  return Object.freeze({
    fieldCount: values.length,
    filledCount: filled.length,
    responseHash: filled.length === 1 ? answerHash(filled[0]!) : null,
  });
}
