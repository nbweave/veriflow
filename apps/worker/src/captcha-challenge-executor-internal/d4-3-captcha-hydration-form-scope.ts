import type { Page, ElementHandle, Request } from "playwright";
import { hasCompleteCaptchaInstructionTarget } from "@veriflow/shared";
import { GENERIC_CAPTCHA_MARKER_SELECTOR, BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationFormScope, CaptchaLocator, CaptchaHydrationSessionCookiePolicy } from "./d0-0-fulfillment-captcha-contract-status";
import { boundedCaptchaObservation, captchaHydrationFormProofs, remainingCaptchaObservationMs, CUSTOM_IMAGE_GRID_REJECTION_PRIORITY, exactVisualGrid, recaptchaClickProofs } from "./d1-0-image-captcha-topology-reason";
import type { CustomImageGrid } from "./d1-0-image-captcha-topology-reason";
import { captchaObservationWindowMs, clearCaptchaHydrationFormProof, requestShapeInput, FulfillmentCaptchaBrokerError } from "./d2-0-fulfillment-captcha-hydration-authority";
import type { CustomImageGridRejectionReason } from "./d2-0-fulfillment-captcha-hydration-authority";
import { captureBoundedCaptchaFormInvariant, boundedCaptchaFormInvariantStillBound } from "./d3-1-find-exact-custom-grid-trigger";
import { classifyCaptchaHydrationRequestShape, recaptchaFrameTopology, recaptchaResponseFingerprint } from "./d3-3-bounded-visual-apply-step-still-bound";
import type { CustomImageGridAssessment } from "./d3-0-captcha-blocked-request-diagnostic";
import { sameClip } from "./d2-1-same-clip";

export async function captchaHydrationFormScope(page: Page, control: ElementHandle<Element>, deadlineAt?: number): Promise<CaptchaHydrationFormScope | null> {
  const scope = await boundedCaptchaObservation(page, () => control.evaluate((node, markerSelector) => {
    const form = node.closest("form");
    const marker = node.closest(markerSelector);
    if (!(form instanceof HTMLFormElement) || !marker || marker.closest("form") !== form) return null;
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    const forms = Array.from(document.querySelectorAll("form"));
    return { actionTarget: `${action.origin}${action.pathname}`, formIndex: forms.indexOf(form), formCount: forms.length };
  }, GENERIC_CAPTCHA_MARKER_SELECTOR), captchaObservationWindowMs(page, deadlineAt));
  if (!scope || deadlineAt === undefined) return scope;
  const markerJsHandle = await boundedCaptchaObservation(
    page,
    () => control.evaluateHandle((node, markerSelector) => {
      const form = node.closest("form");
      if (!(form instanceof HTMLFormElement)) return null;
      const boundaries = Array.from(form.querySelectorAll(markerSelector)).filter((candidate) => candidate.contains(node));
      return boundaries.find((candidate) => !boundaries.some((other) => other !== candidate && other.contains(candidate))) ?? null;
    }, `${GENERIC_CAPTCHA_MARKER_SELECTOR},${BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR}`),
    captchaObservationWindowMs(page, deadlineAt),
  );
  const surface = markerJsHandle.asElement() as ElementHandle<Element> | null;
  if (!surface) {
    await markerJsHandle.dispose().catch(() => undefined);
    return null;
  }
  const invariant = await captureBoundedCaptchaFormInvariant(page, scope, surface, deadlineAt);
  if (!invariant) {
    await surface.dispose().catch(() => undefined);
    return null;
  }
  clearCaptchaHydrationFormProof(page);
  captchaHydrationFormProofs.set(page, Object.freeze({ invariant, surface }));
  return scope;
}


export async function captchaHydrationControlStillBound(page: Page, control: ElementHandle<Element>, scope: CaptchaHydrationFormScope, deadlineAt?: number) {
  const locallyBound = await boundedCaptchaObservation(page, () => control.evaluate((node, input) => {
    const form = node.closest("form");
    const marker = node.closest(input.markerSelector);
    if (!node.isConnected || !(form instanceof HTMLFormElement) || !marker || marker.closest("form") !== form) return false;
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    const forms = Array.from(document.querySelectorAll("form"));
    if (`${action.origin}${action.pathname}` !== input.actionTarget
      || forms.length !== input.formCount || forms.indexOf(form) !== input.formIndex) return false;
    return Array.from(form.elements).every((element) => {
      const captchaOwned = marker.contains(element);
      if (element instanceof HTMLInputElement) {
        if (["submit", "button", "reset", "file", "image"].includes(element.type)) return true;
        if (["checkbox", "radio"].includes(element.type)) return captchaOwned || element.checked === element.defaultChecked;
        if (captchaOwned && element.type === "hidden" && /(?:captcha|challenge)/iu.test(`${element.name} ${element.id}`)) return true;
        return element.value === element.defaultValue;
      }
      if (element instanceof HTMLTextAreaElement) return captchaOwned || element.value === element.defaultValue;
      if (element instanceof HTMLSelectElement) {
        if (captchaOwned) return true;
        const options = Array.from(element.options);
        if (element.multiple) return options.every((option) => option.selected === option.defaultSelected);
        const explicitDefault = options.findIndex((option) => option.defaultSelected);
        return element.selectedIndex === (explicitDefault >= 0 ? explicitDefault : options.length > 0 ? 0 : -1);
      }
      return true;
    });
  }, { markerSelector: GENERIC_CAPTCHA_MARKER_SELECTOR, ...scope }), captchaObservationWindowMs(page, deadlineAt));
  if (!locallyBound || deadlineAt === undefined) return false;
  const proof = captchaHydrationFormProofs.get(page);
  return Boolean(proof && await boundedCaptchaFormInvariantStillBound(page, scope, proof.invariant, proof.surface, deadlineAt));
}


export async function captchaHydrationGridStillBound(page: Page, marker: CaptchaLocator, scope: CaptchaHydrationFormScope, deadlineAt: number) {
  const locallyBound = await boundedCaptchaObservation(page, () => marker.evaluate((node, input) => {
    const form = node.closest("form");
    const forms = Array.from(document.querySelectorAll("form"));
    if (!node.isConnected || !(form instanceof HTMLFormElement)
      || forms.length !== input.formCount || forms.indexOf(form) !== input.formIndex) return false;
    const action = new URL(form.getAttribute("action") || location.href, location.href);
    if (`${action.origin}${action.pathname}` !== input.actionTarget) return false;
    return Array.from(form.elements).every((element) => {
      const captchaOwned = node.contains(element);
      if (element instanceof HTMLInputElement) {
        if (["submit", "button", "reset", "file", "image"].includes(element.type)) return true;
        if (["checkbox", "radio"].includes(element.type)) return captchaOwned || element.checked === element.defaultChecked;
        if (captchaOwned && element.type === "hidden" && /(?:captcha|challenge)/iu.test(`${element.name} ${element.id}`)) return true;
        return element.value === element.defaultValue;
      }
      if (element instanceof HTMLTextAreaElement) return captchaOwned || element.value === element.defaultValue;
      if (element instanceof HTMLSelectElement) {
        if (captchaOwned) return true;
        const options = Array.from(element.options);
        if (element.multiple) return options.every((option) => option.selected === option.defaultSelected);
        const explicitDefault = options.findIndex((option) => option.defaultSelected);
        return element.selectedIndex === (explicitDefault >= 0 ? explicitDefault : options.length > 0 ? 0 : -1);
      }
      return true;
    });
  }, scope), remainingCaptchaObservationMs(page, deadlineAt));
  if (!locallyBound) return false;
  const proof = captchaHydrationFormProofs.get(page);
  return Boolean(proof && await boundedCaptchaFormInvariantStillBound(page, scope, proof.invariant, proof.surface, deadlineAt));
}


export function captchaHydrationRequestAnalysis(page: Page, request: Request, bindingHash?: string, formActionTarget?: string | null, sessionCookiePolicy?: CaptchaHydrationSessionCookiePolicy) {
  return classifyCaptchaHydrationRequestShape(requestShapeInput(page, request, bindingHash, formActionTarget, sessionCookiePolicy));
}


export async function assessExactCustomImageGridOnce(
  page: Page,
  boundMarker?: CaptchaLocator,
  boundMarkerHandle?: ElementHandle<Element>,
): Promise<CustomImageGridAssessment> {
  if (boundMarker) {
    if (!boundMarkerHandle
      || !await boundMarker.evaluateAll((nodes, expected) => expected.isConnected
        && nodes.length === 1 && nodes[0] === expected, boundMarkerHandle).catch(() => false)) {
      return Object.freeze({ status: "REJECTED" as const, reason: "CUSTOM_IMAGE_GRID_UNPROVEN" as const });
    }
  }
  const markers = boundMarker ?? page.locator(GENERIC_CAPTCHA_MARKER_SELECTOR);
  const candidates: CustomImageGrid[] = [];
  let visibleMarkerSeen = false;
  let rejection: CustomImageGridRejectionReason | null = null;
  const reject = (reason: CustomImageGridRejectionReason) => {
    if (rejection === null || CUSTOM_IMAGE_GRID_REJECTION_PRIORITY.indexOf(reason) > CUSTOM_IMAGE_GRID_REJECTION_PRIORITY.indexOf(rejection)) {
      rejection = reason;
    }
  };
  for (let markerIndex = 0; markerIndex < (boundMarker ? 1 : await markers.count()); markerIndex += 1) {
    const marker = boundMarker ?? markers.nth(markerIndex);
    if (!await marker.isVisible()) continue;
    // Hydration can remove the marker after isVisible; never auto-wait for a replacement.
    const markerAssessment = await marker.evaluateAll((nodes, input) => {
      const node = nodes[0];
      if (!node?.isConnected) return "CUSTOM_GRID_NO_VISIBLE_MARKER" as const;
      if (nodes.length !== 1 || (input.bound && node !== input.expected)) return "CUSTOM_IMAGE_GRID_UNPROVEN" as const;
      const visible = (element: Element) => {
        const html = element as HTMLElement;
        const style = getComputedStyle(html);
        const rect = html.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      };
      if (!visible(node)) return "CUSTOM_GRID_NO_VISIBLE_MARKER" as const;
      const related = (input.bound ? [node, ...Array.from(node.querySelectorAll(input.selector))] : Array.from(document.querySelectorAll(input.selector))).filter(visible)
        .every((other) => other === node || other.contains(node) || node.contains(other));
      const descriptor = `${node.id} ${node.className} ${node.getAttribute("role") ?? ""}`.toLowerCase();
      if (!related) return "CUSTOM_GRID_MARKER_NOT_EXCLUSIVE" as const;
      if (!(node.closest("form") instanceof HTMLFormElement)) return "CUSTOM_GRID_MARKER_OUTSIDE_FORM" as const;
      if (node.getAttribute("aria-busy") === "true"
        || /(?:^|[ _-])(?:load(?:er|ing)?|spinner|pending)(?:$|[ _-])/u.test(descriptor)) return "CUSTOM_GRID_MARKER_BUSY" as const;
      if (node.querySelector("iframe")) return "CUSTOM_GRID_MARKER_HAS_IFRAME" as const;
      return true as const;
    }, { selector: GENERIC_CAPTCHA_MARKER_SELECTOR, bound: Boolean(boundMarker), expected: boundMarkerHandle ?? null });
    if (markerAssessment === "CUSTOM_GRID_NO_VISIBLE_MARKER") continue;
    visibleMarkerSeen = true;
    if (markerAssessment !== true) {
      reject(markerAssessment);
      continue;
    }
    const anchors = marker.locator("a[href]");
    let visibleAnchor = false;
    for (let index = 0; index < await anchors.count(); index += 1) {
      if (await anchors.nth(index).isVisible()) { visibleAnchor = true; break; }
    }
    if (visibleAnchor) {
      reject("CUSTOM_GRID_VISIBLE_ANCHOR");
      continue;
    }
    const imageSet = marker.locator("img, canvas");
    const images: CaptchaLocator[] = [];
    for (let imageIndex = 0; imageIndex < await imageSet.count(); imageIndex += 1) {
      const image = imageSet.nth(imageIndex);
      if (await image.isVisible()) images.push(image);
    }
    if (images.length < 4 || images.length > 36) {
      reject("CUSTOM_GRID_IMAGE_COUNT");
      continue;
    }
    const boxes = await Promise.all(images.map((image) => image.boundingBox()));
    if (boxes.some((box) => !box || box.width < 8 || box.height < 8)) {
      reject("CUSTOM_GRID_IMAGE_BOUNDS");
      continue;
    }
    const exactBoxes = boxes as Array<{ x: number; y: number; width: number; height: number }>;
    const visualGrid = exactVisualGrid(exactBoxes);
    if (!visualGrid) {
      reject("CUSTOM_GRID_GEOMETRY");
      continue;
    }
    const visualImages = visualGrid.order.map((index) => images[index]!);
    const unsafe = await Promise.all(visualImages.map((image) => image.evaluate((node) => {
      const owner = node.closest("a, button, input, [role='button']");
      if (!owner) return false;
      if (owner instanceof HTMLAnchorElement) return true;
      if (owner instanceof HTMLButtonElement) return owner.type === "submit";
      if (owner instanceof HTMLInputElement) return owner.type !== "button";
      return true;
    })));
    if (unsafe.some(Boolean)) {
      reject("CUSTOM_GRID_TILE_OWNER");
      continue;
    }
    const prompt = await marker.innerText().catch(() => "");
    const task = prompt.split(/\r?\n/u).map((line) => line.replace(/\s+/gu, " ").trim())
      .find((line) => line.length >= 4 && line.length <= 256 && /\b(?:select|choose|click|mark)\b/iu.test(line)
        && /\b(?:image|images|picture|pictures|photo|photos|tile|tiles)\b/iu.test(line));
    if (!task || /[\u0000]/u.test(task) || !hasCompleteCaptchaInstructionTarget(task)) {
      reject("CUSTOM_GRID_TASK_TEXT");
      continue;
    }
    const controls = marker.locator("button, input[type='button'], input[type='submit'], [role='button']");
    const verifyControls: CaptchaLocator[] = [];
    for (let index = 0; index < await controls.count(); index += 1) {
      const control = controls.nth(index);
      if (!await control.isVisible() || await control.locator("img, canvas").count() > 0) continue;
      const isUnsafe = await control.evaluate((node) => node instanceof HTMLButtonElement
        ? node.type !== "button" : node instanceof HTMLInputElement ? node.type !== "button" : true);
      if (isUnsafe) continue;
      verifyControls.push(control);
    }
    if (verifyControls.length > 1) {
      reject("CUSTOM_GRID_VERIFY_AMBIGUOUS");
      continue;
    }
    const left = Math.min(...exactBoxes.map((box) => box.x));
    const top = Math.min(...exactBoxes.map((box) => box.y));
    const right = Math.max(...exactBoxes.map((box) => box.x + box.width));
    const bottom = Math.max(...exactBoxes.map((box) => box.y + box.height));
    candidates.push(Object.freeze({
      marker,
      images: visualImages,
      verify: verifyControls[0] ?? null,
      size: `${visualGrid.columns}x${visualGrid.rows}`,
      cells: visualGrid.order.map((index) => Object.freeze({
        x: exactBoxes[index]!.x - left,
        y: exactBoxes[index]!.y - top,
        width: exactBoxes[index]!.width,
        height: exactBoxes[index]!.height,
      })),
      task,
      clip: Object.freeze({ x: left, y: top, width: right - left, height: bottom - top }),
    }));
  }
  if (!visibleMarkerSeen) {
    const openShadowPresent = boundMarker
      ? await boundMarker.evaluateAll((nodes) => nodes.some((node) => node.shadowRoot !== null
        || Array.from(node.querySelectorAll("*")).some((descendant) => descendant.shadowRoot !== null))).catch(() => false)
      : await page.evaluate(() => Array.from(document.querySelectorAll("*")).some((node) => node.shadowRoot !== null));
    return Object.freeze({ status: "REJECTED" as const, reason: openShadowPresent ? "CUSTOM_GRID_OPEN_SHADOW_PRESENT" as const : "CUSTOM_GRID_NO_VISIBLE_MARKER" as const });
  }
  if (candidates.length === 0) return Object.freeze({ status: "REJECTED" as const, reason: rejection ?? "CUSTOM_IMAGE_GRID_UNPROVEN" });
  const distinct = candidates.filter((candidate, index) => candidates.findIndex((other) => sameClip(candidate.clip, other.clip)) === index);
  if (distinct.length !== 1) return Object.freeze({ status: "REJECTED" as const, reason: "CUSTOM_GRID_MULTIPLE_CANDIDATES" as const });
  const grid = candidates.filter((candidate) => sameClip(candidate.clip, distinct[0]!.clip)).at(-1);
  return grid
    ? Object.freeze({ status: "MATCH" as const, grid })
    : Object.freeze({ status: "REJECTED" as const, reason: "CUSTOM_IMAGE_GRID_UNPROVEN" as const });
}


export function requireExactRecaptchaTopology(page: Page) {
  const topology = recaptchaFrameTopology(page);
  if (topology.ambiguous) {
    throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "MULTIPLE_CHALLENGES");
  }
  if (!topology.anchor && !topology.challenge) {
    throw new FulfillmentCaptchaBrokerError("CONTRACT_INVALID", "NOT_DISPATCHED", undefined, "PROVIDER_IFRAME_MISSING_CONTRACT");
  }
  return topology as typeof topology & Readonly<{ ambiguous: false }>;
}


export async function waitForRecaptchaResponse(page: Page, deadlineAt: number) {
  const stopAt = Math.min(deadlineAt, Date.now() + 5_000);
  while (Date.now() < stopAt) {
    const fingerprint = await recaptchaResponseFingerprint(page, deadlineAt);
    if (fingerprint.fieldCount === 1 && fingerprint.filledCount === 1) return fingerprint.responseHash;
    if (fingerprint.filledCount > 1) return null;
    const waitMs = Math.min(100, stopAt - Date.now());
    if (waitMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
  }
  if (Date.now() >= deadlineAt) remainingCaptchaObservationMs(page, deadlineAt);
  return null;
}


export async function hasCurrentRecaptchaClickProof(page: Page) {
  const proof = recaptchaClickProofs.get(page);
  if (!proof || proof.pageUrl !== page.url()) return false;
  try {
    const current = await recaptchaResponseFingerprint(page);
    if (current.fieldCount === 1 && current.filledCount === 1 && current.responseHash === proof.responseHash) return true;
  } catch {
    // A detached or navigated document invalidates worker-local proof.
  }
  recaptchaClickProofs.delete(page);
  return false;
}
