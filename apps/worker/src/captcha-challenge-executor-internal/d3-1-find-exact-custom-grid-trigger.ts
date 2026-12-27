import type { Page, ElementHandle } from "playwright";
import { captchaObservationWindowMs, boundedCaptchaFormSignature } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { CustomGridTriggerAssessment } from "./d2-0-fulfillment-captcha-hydration-authority";
import { boundedVisualRealmSafe, trackedCaptchaClickListenerKeys, boundedCaptchaObservation, captchaWebSocketGuardStates, remainingCaptchaObservationMs } from "./d1-0-image-captcha-topology-reason";
import { GENERIC_CAPTCHA_MARKER_SELECTOR, opaqueCustomGridBindings, customGridTriggerBindingHash, trackedRecaptchaPages, trackedPageWebSockets } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationFormScope, BoundedCaptchaFormInvariant, CaptchaLocator } from "./d0-0-fulfillment-captcha-contract-status";

export async function findExactCustomGridTrigger(
  page: Page,
  expectedBindingHash?: string,
  deadlineAt?: number,
  revealAuthorized = false,
): Promise<CustomGridTriggerAssessment> {
  if (!boundedVisualRealmSafe(page)) return { status: "REJECTED", reason: "CUSTOM_GRID_MARKER_HAS_IFRAME" };
  const triggerSelector = "input[type='checkbox'], [role='checkbox']";
  const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
  if (!listenerAccess && !revealAuthorized) return { status: "REJECTED", reason: "CUSTOM_GRID_TRIGGER_TRACKING_UNAVAILABLE" };
  const assessment = await boundedCaptchaObservation(page, () => page.evaluate(({ markerSelector, triggerSelector, listenerAccess, revealAuthorized }) => {
    const visible = (node: Element) => {
      const element = node as HTMLElement;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return !element.hidden && element.getAttribute("aria-hidden") !== "true"
        && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
        && rect.width > 0 && rect.height > 0;
    };
    const allMarkers = Array.from(document.querySelectorAll(markerSelector));
    const markers = allMarkers.filter((node) => visible(node) || revealAuthorized && !node.hasAttribute("hidden")
      && node.getAttribute("aria-hidden") !== "true" && node.closest("form") instanceof HTMLFormElement);
    const marker = markers.find((candidate) => markers.every((other) => candidate === other || candidate.contains(other)));
    if (!marker) return { reason: "CUSTOM_GRID_MARKER_AMBIGUOUS" as const };
    if (!(marker.closest("form") instanceof HTMLFormElement)) return { reason: "CUSTOM_GRID_MARKER_OUTSIDE_FORM" as const };
    if (marker.querySelector("iframe")) return { reason: "CUSTOM_GRID_MARKER_HAS_IFRAME" as const };
    const allTriggers = Array.from(document.querySelectorAll(triggerSelector));
    const triggers = allTriggers.filter((node) => visible(node) && marker.contains(node)
      && node.closest("form") === marker.closest("form")
      && !(node instanceof HTMLAnchorElement)
      && (!(node instanceof HTMLInputElement) || node.type === "checkbox"));
    const form = marker.closest("form")!;
    const forms = Array.from(document.querySelectorAll("form"));
    if (triggers.length === 1) return { match: {
      mode: "semantic",
      markerIndex: allMarkers.indexOf(marker),
      controlIndex: allTriggers.indexOf(triggers[0]!),
      formIndex: forms.indexOf(form),
      formCount: forms.length,
      markerCount: allMarkers.length,
      imageCount: 0,
      controlTag: triggers[0]!.tagName.toLowerCase(),
    } };
    if (triggers.length > 1) return { reason: "CUSTOM_GRID_MULTIPLE_SEMANTIC_CONTROLS" as const };

    // Prefer a dormant exact grid when one is already present. Otherwise the
    // explicit CAPTCHA marker is the control boundary when its visual trigger
    // is split across multiple proven, hit-tested pieces inside one form.
    // The marker is bound before authorization;
    // submit/navigation/popup guards still arm before it is clicked, and no
    // provider dispatch occurs until a complete image-grid contract appears.
    const images = Array.from(marker.querySelectorAll("img"));
    const descendants = Array.from(marker.querySelectorAll("*"));
    const tracker = listenerAccess
      ? (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef]
      : undefined;
    const trackedListenerIds = (target: EventTarget) => {
      if (typeof tracker !== "function" || !listenerAccess) return [];
      const ids = tracker(listenerAccess.token, "ids", target);
      return Array.isArray(ids) && ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id !== 0)
        ? ids as number[] : [];
    };
    const trackedClickListenerOwner = (node: Element) => {
      let current: Element | null = node;
      while (current) {
        if (trackedListenerIds(current).length > 0) return current;
        if (current === form) break;
        current = current.parentElement;
      }
      return null;
    };
    const opaqueNodes = [marker, ...descendants];
    const structuralCandidates = opaqueNodes.filter((node) => {
      if (!visible(node) || node.closest("form") !== form || node.matches("a, button, input, select, textarea, iframe, [role]")
        || node.querySelector("a, button, input, select, textarea, iframe, [role], img, canvas")) return false;
      const element = node as HTMLElement;
      const rect = element.getBoundingClientRect();
      return rect.width >= 8 && rect.height >= 8 && rect.width <= 96 && rect.height <= 96;
    });
    const neutralMarkerMatch = (visualGroup: Element[] = []) => {
      const provenVisualGroup = visualGroup.length > 1;
      const markerControls = Array.from(marker.querySelectorAll("a[href], button, input, select, textarea, iframe, [role='button'],[role='checkbox'],[role='radio'],[role='switch'],[role='link'],[role='option'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='tab'],[role='slider'],[role='spinbutton'],[role='combobox'],[role='textbox'],[role='searchbox'],[role='treeitem']"));
      if ((!revealAuthorized && !provenVisualGroup)
        || (!provenVisualGroup && markers.length !== 1)
        || (!provenVisualGroup && marker.querySelector("a, button, input, select, textarea, iframe, [role='button'],[role='checkbox'],[role='radio'],[role='switch'],[role='link'],[role='option'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='tab'],[role='slider'],[role='spinbutton'],[role='combobox'],[role='textbox'],[role='searchbox'],[role='treeitem'], img, canvas"))) return null;
      const externalSubmits = Array.from(form.querySelectorAll("button, input")).filter((node) => !marker.contains(node) && visible(node)
        && (node instanceof HTMLButtonElement ? node.type === "submit" : node instanceof HTMLInputElement && ["submit", "image"].includes(node.type)));
      if (!provenVisualGroup && externalSubmits.length !== 1) return null;
      const markerRect = marker.getBoundingClientRect();
      const visualGroupSignature = provenVisualGroup
        ? JSON.stringify(visualGroup.map((node) => {
            const rect = node.getBoundingClientRect();
            const listenerOwner = trackedClickListenerOwner(node);
            return [
              opaqueNodes.indexOf(node),
              node.tagName.toLowerCase(),
              Math.round(rect.left - markerRect.left),
              Math.round(rect.top - markerRect.top),
              Math.round(rect.width),
              Math.round(rect.height),
              listenerOwner ? opaqueNodes.indexOf(listenerOwner) : -1,
              listenerOwner ? trackedListenerIds(listenerOwner).join(",") : "",
            ];
          }))
        : "";
      const markerControlSignature = provenVisualGroup
        ? JSON.stringify(markerControls.map((node) => {
            const element = node as HTMLElement;
            const rect = element.getBoundingClientRect();
            return [descendants.indexOf(node), node.tagName.toLowerCase(), visible(node), element.hidden,
              element.getAttribute("role") ?? "", Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)];
          }))
        : "";
      const externalSubmitSignature = provenVisualGroup
        ? JSON.stringify(externalSubmits.map((node) => [
            Array.from(form.querySelectorAll("button, input")).indexOf(node),
            node.tagName.toLowerCase(),
            node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node.type : "",
            node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node.formAction : "",
            node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node.disabled : false,
            node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node.name : "",
            node instanceof HTMLButtonElement || node instanceof HTMLInputElement ? node.value : "",
          ]))
        : "";
      return { match: {
        mode: provenVisualGroup ? "visual_group" as const : "authorized_marker" as const,
        markerIndex: allMarkers.indexOf(marker),
        controlIndex: provenVisualGroup ? descendants.indexOf(visualGroup[0]!) : -1,
        formIndex: forms.indexOf(form),
        formCount: forms.length,
        markerCount: allMarkers.length,
        imageCount: 0,
        controlTag: provenVisualGroup ? visualGroup[0]!.tagName.toLowerCase() : marker.tagName.toLowerCase(),
        visualGroupSignature,
        markerControlSignature,
        externalSubmitSignature,
      } };
    };
    if (structuralCandidates.length === 0) return neutralMarkerMatch() ?? { reason: "CUSTOM_GRID_OPAQUE_CONTROL_MISSING" as const };
    const opaqueCandidates = structuralCandidates.filter((node) => {
      const element = node as HTMLElement;
      const style = getComputedStyle(element);
      return style.cursor === "pointer" || trackedClickListenerOwner(element);
    });
    if (opaqueCandidates.length === 0) return neutralMarkerMatch() ?? { reason: "CUSTOM_GRID_TRIGGER_INTERACTION_UNPROVEN" as const };
    const exactListenerOwners = opaqueCandidates.filter((candidate) => trackedClickListenerOwner(candidate) === candidate);
    const ownerScopedCandidates = exactListenerOwners.length === 1 ? exactListenerOwners : opaqueCandidates;
    const hitTestedCandidates = ownerScopedCandidates.filter((candidate) => {
      const rect = candidate.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit !== null && (hit === candidate || candidate.contains(hit));
    });
    const opaque = hitTestedCandidates.filter((candidate) => hitTestedCandidates.every((other) =>
      candidate === other || candidate.contains(other)));
    if (opaque.length !== 1) {
      const interactionProven = hitTestedCandidates.filter((candidate) =>
        trackedClickListenerOwner(candidate));
      if (interactionProven.length !== hitTestedCandidates.length) {
        return { reason: "CUSTOM_GRID_TRIGGER_INTERACTION_UNPROVEN" as const };
      }
      return hitTestedCandidates.length > 1
        ? neutralMarkerMatch(hitTestedCandidates) ?? { reason: "CUSTOM_GRID_MULTIPLE_OPAQUE_CONTROLS" as const }
        : { reason: "CUSTOM_GRID_MULTIPLE_OPAQUE_CONTROLS" as const };
    }
    const dormantGrid = [9, 12, 16].includes(images.length)
      && images.every((image) => Boolean(image.currentSrc || image.src))
      && images.every((image) => {
        const owner = image.closest("button, input, a, [role]");
        return owner instanceof HTMLButtonElement && owner.type === "button";
      });
    const prompt = (marker.textContent ?? "").replace(/\s+/gu, " ").trim();
    const verify = Array.from(marker.querySelectorAll("button[type='button'], input[type='button']"))
      .filter((control) => !control.querySelector("img, canvas"));
    const dormantContract = dormantGrid
      && /\b(?:select|choose|click|mark)\b/iu.test(prompt)
      && /\b(?:image|images|picture|pictures|photo|photos|tile|tiles)\b/iu.test(prompt)
      && verify.length === 1;
    const markerInteractive = Array.from(marker.querySelectorAll("a[href], button, input, select, textarea, iframe, [role]"));
    const externalSubmits = Array.from(form.querySelectorAll("button, input"))
      .filter((node) => !marker.contains(node) && visible(node)
        && (node instanceof HTMLButtonElement ? node.type === "submit" : node instanceof HTMLInputElement && ["submit", "image"].includes(node.type)));
    if (!dormantContract && markerInteractive.length !== 0) return { reason: "CUSTOM_GRID_MARKER_CONTROLS_AMBIGUOUS" as const };
    if (!dormantContract && externalSubmits.length !== 1) return { reason: "CUSTOM_GRID_FORM_SUBMIT_AMBIGUOUS" as const };
    return { match: {
      mode: dormantContract ? "dormant_grid" : "opaque_trigger",
      markerIndex: allMarkers.indexOf(marker),
      controlIndex: opaque[0] === marker ? -1 : descendants.indexOf(opaque[0]!),
      formIndex: forms.indexOf(form),
      formCount: forms.length,
      markerCount: allMarkers.length,
      imageCount: images.length,
      controlTag: opaque[0]!.tagName.toLowerCase(),
    } };
  }, { markerSelector: GENERIC_CAPTCHA_MARKER_SELECTOR, triggerSelector, listenerAccess, revealAuthorized }), captchaObservationWindowMs(page, deadlineAt));
  if (!boundedVisualRealmSafe(page)) return { status: "REJECTED", reason: "CUSTOM_GRID_MARKER_HAS_IFRAME" };
  if (!assessment) return { status: "REJECTED", reason: "CUSTOM_GRID_TRIGGER_BINDING_UNAVAILABLE" };
  if ("reason" in assessment && assessment.reason) return { status: "REJECTED", reason: assessment.reason };
  if (!("match" in assessment) || !assessment.match) {
    return { status: "REJECTED", reason: "CUSTOM_GRID_TRIGGER_BINDING_UNAVAILABLE" };
  }
  const match = assessment.match;
  const marker = page.locator(GENERIC_CAPTCHA_MARKER_SELECTOR).nth(match.markerIndex);
  const control = match.mode === "semantic"
    ? page.locator(triggerSelector).nth(match.controlIndex)
    : match.controlIndex === -1 ? marker : marker.locator("*").nth(match.controlIndex);
  if (match.mode !== "semantic") {
    const current = await boundedCaptchaObservation(page, () => control.elementHandle(), captchaObservationWindowMs(page, deadlineAt));
    if (!current) return { status: "REJECTED", reason: "CUSTOM_GRID_TRIGGER_BINDING_UNAVAILABLE" };
    if (expectedBindingHash) {
      const binding = opaqueCustomGridBindings.get(page);
      const sameNode = binding?.bindingHash === expectedBindingHash
        && customGridTriggerBindingHash(page.url(), match) === expectedBindingHash
        && await boundedCaptchaObservation(page, () => binding.control.evaluate((node, candidate) => node === candidate, current), captchaObservationWindowMs(page, deadlineAt));
      await boundedCaptchaObservation(page, () => current.dispose(), captchaObservationWindowMs(page, deadlineAt));
      if (!sameNode || !binding) return { status: "REJECTED", reason: "CUSTOM_GRID_TRIGGER_BINDING_MISMATCH" };
      return { status: "MATCH", trigger: Object.freeze({ marker, control: binding.control, bindingHash: binding.bindingHash, bindingRequired: true, pointerClick: binding.pointerClick }) };
    }
    const previous = opaqueCustomGridBindings.get(page);
    // The binding is a stable topology identity, while same-node proof remains
    // page-local in opaqueCustomGridBindings. Stability lets a prior blocked
    // probe authorize the same topology in a fresh context without turning the
    // hash itself into an execution capability.
    const bindingHash = customGridTriggerBindingHash(page.url(), match);
    opaqueCustomGridBindings.set(page, Object.freeze({
      bindingHash,
      control: current,
      pointerClick: match.mode === "visual_group",
      markerIndex: match.markerIndex,
      formIndex: match.formIndex,
      formCount: match.formCount,
    }));
    if (previous) await boundedCaptchaObservation(page, () => previous.control.dispose(), captchaObservationWindowMs(page, deadlineAt));
    return { status: "MATCH", trigger: Object.freeze({ marker, control: current, bindingHash, bindingRequired: true, pointerClick: match.mode === "visual_group" }) };
  }
  return { status: "MATCH", trigger: Object.freeze({
      marker,
      control,
      bindingHash: customGridTriggerBindingHash(page.url(), match),
      bindingRequired: false,
      pointerClick: false,
    }) };
}


export async function armCaptchaWebSocketGuard(page: Page, deadlineAt?: number) {
  if (!trackedRecaptchaPages.has(page) || (trackedPageWebSockets.get(page)?.size ?? 0) > 0) return null;
  let state = captchaWebSocketGuardStates.get(page);
  if (!state) {
    state = { refs: 0, effect: null };
    captchaWebSocketGuardStates.set(page, state);
    await boundedCaptchaObservation(page, () => page.routeWebSocket("**/*", async (socket) => {
      const current = captchaWebSocketGuardStates.get(page);
      if (current && current.refs > 0) {
        current.effect = "WEBSOCKET";
        await socket.close({ code: 1008, reason: "captcha-sandbox" }).catch(() => undefined);
        return;
      }
      socket.connectToServer();
    }), captchaObservationWindowMs(page, deadlineAt));
  }
  if (state.effect || (trackedPageWebSockets.get(page)?.size ?? 0) > 0) return null;
  if (state.refs === 0) state.effect = null;
  state.refs += 1;
  let released = false;
  return Object.freeze({
    effect: () => state!.effect,
    release: () => {
      if (!released) {
        released = true;
        state!.refs = Math.max(0, state!.refs - 1);
      }
      return state!.effect;
    },
  });
}


export async function captureBoundedCaptchaFormInvariant(
  page: Page,
  scope: CaptchaHydrationFormScope,
  surface: ElementHandle<Element>,
  deadlineAt: number,
): Promise<BoundedCaptchaFormInvariant | null> {
  const form = page.locator("form").nth(scope.formIndex);
  const formHandle = await boundedCaptchaObservation(page, () => form.elementHandle(), remainingCaptchaObservationMs(page, deadlineAt));
  if (!formHandle) return null;
  const controlLocators = await boundedCaptchaObservation(
    page,
    () => page.locator("input,select,textarea,button").all(),
    remainingCaptchaObservationMs(page, deadlineAt),
  );
  const controls: ElementHandle<Element>[] = [];
  for (const locator of controlLocators) {
    const belongsToInvariant = await boundedCaptchaObservation(
      page,
      () => locator.evaluate((node, input) => "form" in node && (node as HTMLInputElement).form === input.form
        && !(input.surface.isConnected && input.surface.contains(node)), { form: formHandle, surface }),
      remainingCaptchaObservationMs(page, deadlineAt),
    );
    if (!belongsToInvariant) continue;
    const handle = await boundedCaptchaObservation(page, () => locator.elementHandle(), remainingCaptchaObservationMs(page, deadlineAt));
    if (!handle) {
      await Promise.all([formHandle.dispose(), ...controls.map((control) => control.dispose())]).catch(() => undefined);
      return null;
    }
    controls.push(handle);
  }
  const signature = await boundedCaptchaFormSignature(form, surface, deadlineAt, page);
  if (!signature) {
    await Promise.all([formHandle.dispose(), ...controls.map((control) => control.dispose())]).catch(() => undefined);
    return null;
  }
  return Object.freeze({ form: formHandle, controls: Object.freeze(controls), signature });
}


export async function boundedCaptchaFormInvariantStillBound(
  page: Page,
  scope: CaptchaHydrationFormScope,
  invariant: BoundedCaptchaFormInvariant,
  surface: ElementHandle<Element>,
  deadlineAt: number,
) {
  const form = page.locator("form").nth(scope.formIndex);
  const sameForm = await boundedCaptchaObservation(
    page,
    () => form.evaluate((node, expected) => node === expected, invariant.form),
    remainingCaptchaObservationMs(page, deadlineAt),
  ).catch(() => false);
  if (!sameForm || await boundedCaptchaFormSignature(form, surface, deadlineAt, page) !== invariant.signature) return false;
  const controlLocators = await boundedCaptchaObservation(
    page,
    () => page.locator("input,select,textarea,button").all(),
    remainingCaptchaObservationMs(page, deadlineAt),
  );
  const nonCaptchaControls: CaptchaLocator[] = [];
  for (const locator of controlLocators) {
    const belongsToInvariant = await boundedCaptchaObservation(
      page,
      () => locator.evaluate((node, input) => "form" in node && (node as HTMLInputElement).form === input.form
        && !(input.surface.isConnected && input.surface.contains(node)), { form: invariant.form, surface }),
      remainingCaptchaObservationMs(page, deadlineAt),
    );
    if (belongsToInvariant) nonCaptchaControls.push(locator);
  }
  if (nonCaptchaControls.length !== invariant.controls.length) return false;
  const sameControls = await boundedCaptchaObservation(page, () => Promise.all(nonCaptchaControls.map((locator, index) =>
    locator.evaluate((node, expected) => node === expected, invariant.controls[index]!))), remainingCaptchaObservationMs(page, deadlineAt));
  return sameControls.every(Boolean);
}
