import type { Page, Request, WebSocket as PlaywrightWebSocket } from "playwright";
import { trackSecureImgVerificationProfile } from "../secureimg-verification";
import { randomBytes } from "node:crypto";
import { trackedRecaptchaPages, trackedCaptchaPendingReadRequests, pageHasUntrackedCaptchaRealm, CAPTCHA_DEFERRED_RENDER_CALLBACK_LIMIT, CAPTCHA_DEFERRED_RENDER_DELAY_MAX_MS, trackedPageWebSockets, trackedRecaptchaPending, boundedVisualRealmTaintVersion, trackedCaptchaMainDocumentEpoch, boundedVisualRealmTainted, recaptchaTaskDefinitions, opaqueCustomGridBindings, recaptchaCdpSessions } from "./d0-0-fulfillment-captcha-contract-status";
import { trackRecaptchaTaskDefinitionsWithCdp, trackedCaptchaClickListenerKeys, taintBoundedVisualRealm, captchaWebSocketGuardStates } from "./d1-0-image-captcha-topology-reason";
import { captureTrackedFrameBinding, trackedRecaptchaContracts, clearBoundedVisualSurfaceProofs, clearCaptchaHydrationFormProof, releaseCaptchaPostSolveMutationGuards } from "./d2-0-fulfillment-captcha-hydration-authority";
import { captureFulfillmentCaptchaRequest } from "./d3-0-captcha-blocked-request-diagnostic";

/** Capture exact provider evidence from Playwright's worker-owned request
 * stream before navigation. Only a real child-frame document request nested
 * in one CAPTCHA marker and one form can become a tracked contract. */
export async function trackFulfillmentCaptchaResources(page: Page) {
  if (trackedRecaptchaPages.has(page) || typeof page.on !== "function") return;
  trackedRecaptchaPages.add(page);
  await trackSecureImgVerificationProfile(page);
  await trackRecaptchaTaskDefinitionsWithCdp(page);
  const listenerAccess = Object.freeze({
    apiRef: `__veriflowCaptchaClickListeners_${randomBytes(16).toString("hex")}`,
    token: randomBytes(32).toString("hex"),
  });
  trackedCaptchaClickListenerKeys.set(page, listenerAccess);
  const pendingReadRequests = new Set<Request>();
  trackedCaptchaPendingReadRequests.set(page, pendingReadRequests);
  if (pageHasUntrackedCaptchaRealm(page)) {
    taintBoundedVisualRealm(page);
  }
  await page.addInitScript(({ listenerApiRef, listenerToken, deferredRenderCallbackLimit, deferredRenderDelayMaxMs }) => {
    const scope = window as typeof window & Record<string, unknown>;
    type TrackedClickRegistration = {
      id: number;
      wrapper: EventListener;
      once: boolean;
      signal?: AbortSignal;
      abortHandler?: EventListener;
    };
    const nativeReflectApply = Reflect.apply;
    const nativeObjectGetPrototypeOf = Object.getPrototypeOf;
    const nativeObjectDefineProperty = Object.defineProperty;
    const NativeMap = Map;
    const NativeSet = Set;
    const nativeWeakMapGet = WeakMap.prototype.get;
    const nativeWeakMapSet = WeakMap.prototype.set;
    const nativeWeakMapDelete = WeakMap.prototype.delete;
    const nativeMapGet = Map.prototype.get;
    const nativeMapSet = Map.prototype.set;
    const nativeMapDelete = Map.prototype.delete;
    const nativeMapForEach = Map.prototype.forEach;
    const nativeMapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")?.get;
    const nativeSetHas = Set.prototype.has;
    const nativeSetAdd = Set.prototype.add;
    const nativeSetDelete = Set.prototype.delete;
    const nativeSetClear = Set.prototype.clear;
    const nativeSetForEach = Set.prototype.forEach;
    const nativeSetSize = Object.getOwnPropertyDescriptor(Set.prototype, "size")?.get;
    const nativeArraySort = Array.prototype.sort;
    const nativeArrayPush = Array.prototype.push;
    const nativeArrayJoin = Array.prototype.join;
    const nativeNumberIsFinite = Number.isFinite;
    const NativePromise = Promise;
    const NativeMutationObserver = MutationObserver;
    const nativeMutationObserve = MutationObserver.prototype.observe;
    const nativeMutationDisconnect = MutationObserver.prototype.disconnect;
    const nativeFormElements = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements")?.get;
    const nativeHtmlCollectionLength = Object.getOwnPropertyDescriptor(HTMLCollection.prototype, "length")?.get;
    const nativeHtmlCollectionItem = HTMLCollection.prototype.item;
    const nativeInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.get;
    const nativeInputChecked = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked")?.get;
    const nativeTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.get;
    const nativeSelectValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.get;
    const nativeSelectIndex = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex")?.get;
    const nativeSelectOptions = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "options")?.get;
    const nativeOptionSelected = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, "selected")?.get;
    const nativeButtonValue = Object.getOwnPropertyDescriptor(HTMLButtonElement.prototype, "value")?.get;
    const nativeOnclick = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "onclick")?.get;
    const nativeDocumentOnclick = Object.getOwnPropertyDescriptor(Document.prototype, "onclick")?.get;
    const nativeWindowOnclick = Object.getOwnPropertyDescriptor(window, "onclick")?.get;
    const propertyClickIds = new WeakMap<object, number>();
    let nextPropertyClickId = 1;
    const nativePromiseThen = Promise.prototype.then;
    const nativeAbortSignalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
    const nativeNodeContains = Node.prototype.contains;
    const nativeNodeType = Object.getOwnPropertyDescriptor(Node.prototype, "nodeType")?.get;
    const nativeNodeIsConnected = Object.getOwnPropertyDescriptor(Node.prototype, "isConnected")?.get;
    const nativeElementBoundingRect = Element.prototype.getBoundingClientRect;
    const nativeDocumentElementFromPoint = Document.prototype.elementFromPoint;
    const nativeSvgBoundingBox = SVGGraphicsElement.prototype.getBBox;
    const nativeSvgScreenCtm = SVGGraphicsElement.prototype.getScreenCTM;
    const nativeSvgGeometryLength = SVGGeometryElement.prototype.getTotalLength;
    if (!nativeMapSize || !nativeSetSize || !nativeAbortSignalAborted || !nativeNodeType || !nativeNodeIsConnected
      || !nativeFormElements || !nativeHtmlCollectionLength || !nativeInputValue || !nativeInputChecked
      || !nativeTextareaValue || !nativeSelectValue || !nativeSelectIndex || !nativeSelectOptions
      || !nativeOptionSelected || !nativeButtonValue) {
      throw new Error("CAPTCHA_LISTENER_TRACKER_UNAVAILABLE");
    }
    const weakGet = <K extends object, V>(map: WeakMap<K, V>, key: K) =>
      nativeReflectApply(nativeWeakMapGet, map, [key]) as V | undefined;
    const weakSet = <K extends object, V>(map: WeakMap<K, V>, key: K, value: V) => {
      nativeReflectApply(nativeWeakMapSet, map, [key, value]);
    };
    const weakDelete = <K extends object, V>(map: WeakMap<K, V>, key: K) => {
      nativeReflectApply(nativeWeakMapDelete, map, [key]);
    };
    const mapGet = <K, V>(map: Map<K, V>, key: K) => nativeReflectApply(nativeMapGet, map, [key]) as V | undefined;
    const mapSet = <K, V>(map: Map<K, V>, key: K, value: V) => {
      nativeReflectApply(nativeMapSet, map, [key, value]);
    };
    const mapDelete = <K, V>(map: Map<K, V>, key: K) => {
      nativeReflectApply(nativeMapDelete, map, [key]);
    };
    const mapForEach = <K, V>(map: Map<K, V>, callback: (value: V, key: K) => void) => {
      nativeReflectApply(nativeMapForEach, map, [callback]);
    };
    const mapSize = <K, V>(map: Map<K, V>) => nativeReflectApply(nativeMapSize, map, []) as number;
    const setHas = <T>(set: Set<T>, value: T) => nativeReflectApply(nativeSetHas, set, [value]) as boolean;
    const setAdd = <T>(set: Set<T>, value: T) => {
      nativeReflectApply(nativeSetAdd, set, [value]);
    };
    const setDelete = <T>(set: Set<T>, value: T) => {
      return nativeReflectApply(nativeSetDelete, set, [value]) as boolean;
    };
    const setClear = <T>(set: Set<T>) => {
      nativeReflectApply(nativeSetClear, set, []);
    };
    const setForEach = <T>(set: Set<T>, callback: (value: T) => void) => {
      nativeReflectApply(nativeSetForEach, set, [callback]);
    };
    const setSize = <T>(set: Set<T>) => nativeReflectApply(nativeSetSize, set, []) as number;
    const signalAborted = (signal: AbortSignal) => nativeReflectApply(nativeAbortSignalAborted, signal, []) as boolean;
    const isNativeAbortSignal = (value: unknown): value is AbortSignal => {
      if (!value || typeof value !== "object") return false;
      try { signalAborted(value as AbortSignal); return true; } catch { return false; }
    };
    const isNativeElement = (value: unknown): value is Element => {
      if (!value || typeof value !== "object") return false;
      try { return nativeReflectApply(nativeNodeType, value, []) === 1; } catch { return false; }
    };
    const nodeIsConnected = (node: Node) => nativeReflectApply(nativeNodeIsConnected, node, []) as boolean;
    type SchedulerGate = {
      active: boolean;
      deferredSchedulingTarget: Element | null;
      deferredSchedulingCount: number;
      deferredSchedulingSealed: boolean;
      freshRegistrationChain: boolean;
      effect: "DEFERRED_JAVASCRIPT" | null;
      cancelDeferredScheduling(): void;
    };
    let schedulerGate: SchedulerGate | null = null;
    const clickListeners = new WeakMap<EventTarget, Map<EventListenerOrEventListenerObject, Map<boolean, TrackedClickRegistration>>>();
    const internalClickListeners = new WeakMap<EventTarget, Map<EventListenerOrEventListenerObject, Set<boolean>>>();
    let clickListenerRegistrationSequence = 0;
    const documentEpoch = crypto.randomUUID();
    const ambientTimeouts = new NativeSet<number>();
    const ambientIntervals = new NativeSet<number>();
    const ambientAnimationFrames = new NativeSet<number>();
    const ambientIdleCallbacks = new NativeSet<number>();
    let ambientMicrotasks = 0;
    let ambientPostedTasks = 0;
    let ambientMessageTasks = 0;
    let ambientAbortSignals = 0;
    let schedulerBaselineTainted = false;
    let extraRealmTainted = false;
    let sealedMutationObserver: MutationObserver | null = null;
    let sealedMutationObserved = false;
    let sealedMutationForm: HTMLFormElement | null = null;
    let sealedFormControlState: string | null = null;
    const formControlState = (form: EventTarget | null | undefined) => {
      if (!form) return null;
      try {
        const controls = nativeReflectApply(nativeFormElements, form, []) as HTMLFormControlsCollection;
        const length = nativeReflectApply(nativeHtmlCollectionLength, controls, []) as number;
        const state: string[] = [];
        for (let index = 0; index < length; index += 1) {
          const control = nativeReflectApply(nativeHtmlCollectionItem, controls, [index]) as Element | null;
          if (!control) return null;
          let value: unknown;
          let checked: unknown = null;
          try {
            value = nativeReflectApply(nativeInputValue, control, []);
            checked = nativeReflectApply(nativeInputChecked, control, []);
          } catch {
            try { value = nativeReflectApply(nativeTextareaValue, control, []); }
            catch {
              try {
                const selectedIndex = nativeReflectApply(nativeSelectIndex, control, []) as number;
                const selectedValue = nativeReflectApply(nativeSelectValue, control, []) as string;
                const options = nativeReflectApply(nativeSelectOptions, control, []) as HTMLOptionsCollection;
                const optionCount = nativeReflectApply(nativeHtmlCollectionLength, options, []) as number;
                let selectedOptions = "";
                for (let optionIndex = 0; optionIndex < optionCount; optionIndex += 1) {
                  const option = nativeReflectApply(nativeHtmlCollectionItem, options, [optionIndex]) as HTMLOptionElement | null;
                  if (!option) return null;
                  selectedOptions += nativeReflectApply(nativeOptionSelected, option, []) === true ? "1" : "0";
                }
                value = `${selectedIndex}\0${selectedValue}\0${selectedOptions}`;
              } catch {
                try { value = nativeReflectApply(nativeButtonValue, control, []); }
                catch { value = "UNSUPPORTED"; }
              }
            }
          }
          nativeReflectApply(nativeArrayPush, state, [`${index}\0${value as string | number}\0${checked as boolean | null}`]);
        }
        return nativeReflectApply(nativeArrayJoin, state, ["\u0001"]) as string;
      } catch { return null; }
    };
    const trackedListenerIds = (owner: EventTarget) => {
      const listeners = weakGet(clickListeners, owner);
      if (!listeners) return [];
      const ids: number[] = [];
      mapForEach(listeners, (registrations) => mapForEach(registrations, (registration) => {
        if (!registration.signal || !signalAborted(registration.signal)) ids[ids.length] = registration.once ? -registration.id : registration.id;
      }));
      nativeReflectApply(nativeArraySort, ids, [(left: number, right: number) =>
        (left < 0 ? -left : left) - (right < 0 ? -right : right)]);
      return ids;
    };
    const listenerTracker = (
      token: string,
      operation: "ids" | "property-click-id" | "epoch" | "mark-internal" | "element-exposed" | "elements-related" | "svg-geometry" | "scheduler-arm" | "scheduler-reveal-click" | "scheduler-seal" | "scheduler-status" | "scheduler-release" | "scheduler-reset" | "mutation-arm" | "mutation-status" | "mutation-release",
      target?: EventTarget,
      listener?: EventListenerOrEventListenerObject,
      capture = false,
      schedulerInput?: { mode?: "apply" | "reveal"; kind?: "event" | "bubble"; fresh?: boolean; boundControl?: Element },
      related?: Element,
    ) => {
      if (token !== listenerToken) return null;
      if (operation === "elements-related") {
        return !!target && isNativeElement(target) && isNativeElement(related)
          && (target === related
            || nativeReflectApply(nativeNodeContains, target, [related]) === true
            || nativeReflectApply(nativeNodeContains, related, [target]) === true);
      }
      if (operation === "element-exposed") {
        if (!target || !isNativeElement(target)) return false;
        try {
          const rect = nativeReflectApply(nativeElementBoundingRect, target, []) as DOMRect;
          const relatedRect = related && isNativeElement(related)
            ? nativeReflectApply(nativeElementBoundingRect, related, []) as DOMRect
            : null;
          const left = relatedRect ? Math.max(rect.left, relatedRect.left) : rect.left;
          const topEdge = relatedRect ? Math.max(rect.top, relatedRect.top) : rect.top;
          const right = relatedRect ? Math.min(rect.right, relatedRect.right) : rect.right;
          const bottom = relatedRect ? Math.min(rect.bottom, relatedRect.bottom) : rect.bottom;
          if (right <= left || bottom <= topEdge) return false;
          const top = nativeReflectApply(nativeDocumentElementFromPoint, document, [
            left + (right - left) / 2,
            topEdge + (bottom - topEdge) / 2,
          ]) as Element | null;
          return top !== null && (top === target
            || nativeReflectApply(nativeNodeContains, top, [target]) === true
            || nativeReflectApply(nativeNodeContains, target, [top]) === true);
        } catch { return false; }
      }
      if (operation === "svg-geometry") {
        if (!target) return null;
        try {
          const rect = nativeReflectApply(nativeElementBoundingRect, target, []) as DOMRect;
          const box = nativeReflectApply(nativeSvgBoundingBox, target, []) as DOMRect;
          const transform = nativeReflectApply(nativeSvgScreenCtm, target, []) as DOMMatrix | null;
          const length = nativeReflectApply(nativeSvgGeometryLength, target, []) as number;
          const values = [rect.x, rect.y, rect.width, rect.height, box.x, box.y, box.width, box.height, length,
            transform?.a, transform?.b, transform?.c, transform?.d];
          if (!transform || values.some((value) => typeof value !== "number" || !nativeNumberIsFinite(value))) return null;
          return {
            rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            box: { x: box.x, y: box.y, width: box.width, height: box.height },
            transform: { a: transform.a, b: transform.b, c: transform.c, d: transform.d },
            length,
          };
        } catch { return null; }
      }
      if (operation === "mutation-arm") {
        if (sealedMutationObserver) return false;
        const controlState = formControlState(target);
        if (controlState === null) return false;
        sealedMutationObserved = false;
        sealedMutationObserver = new NativeMutationObserver((records) => { if (records.length > 0) sealedMutationObserved = true; });
        sealedMutationForm = target as HTMLFormElement;
        sealedFormControlState = controlState;
        nativeReflectApply(nativeMutationObserve, sealedMutationObserver, [document, { subtree: true, childList: true, attributes: true, characterData: true }]);
        return true;
      }
      if (operation === "mutation-status") return sealedMutationObserver !== null
        && (sealedMutationObserved || formControlState(sealedMutationForm) !== sealedFormControlState);
      if (operation === "mutation-release") {
        const observed = sealedMutationObserved || formControlState(sealedMutationForm) !== sealedFormControlState;
        if (sealedMutationObserver) nativeReflectApply(nativeMutationDisconnect, sealedMutationObserver, []);
        sealedMutationObserver = null;
        sealedMutationObserved = false;
        sealedMutationForm = null;
        sealedFormControlState = null;
        return observed;
      }
      if (operation === "scheduler-arm") {
        const gate = schedulerGate;
        if (!gate || gate.active || !schedulerInput?.mode || schedulerBaselineTainted || extraRealmTainted
          || setSize(ambientTimeouts) > 0 || setSize(ambientIntervals) > 0
          || setSize(ambientAnimationFrames) > 0 || setSize(ambientIdleCallbacks) > 0
          || ambientMicrotasks > 0 || ambientPostedTasks > 0 || ambientMessageTasks > 0 || ambientAbortSignals > 0) return false;
        gate.cancelDeferredScheduling();
        gate.active = true;
        gate.deferredSchedulingTarget = null;
        gate.deferredSchedulingCount = 0;
        gate.deferredSchedulingSealed = schedulerInput.mode === "apply";
        gate.freshRegistrationChain = schedulerInput.mode === "apply" || schedulerInput.fresh === true;
        gate.effect = null;
        return true;
      }
      if (operation === "scheduler-reveal-click") {
        const gate = schedulerGate;
        if (!gate?.active || !schedulerInput?.kind) return false;
        const boundControl = schedulerInput.boundControl;
        const exact = schedulerInput.kind === "event" && isNativeElement(target) && isNativeElement(boundControl)
          && (target === boundControl || nativeReflectApply(nativeNodeContains, boundControl, [target]) === true);
        if (exact) {
          gate.deferredSchedulingTarget = boundControl;
        } else if (schedulerInput.kind === "event" && gate.freshRegistrationChain
          && gate.deferredSchedulingTarget && !gate.deferredSchedulingSealed) {
          gate.effect = "DEFERRED_JAVASCRIPT";
          gate.deferredSchedulingTarget = null;
          gate.deferredSchedulingSealed = true;
          gate.cancelDeferredScheduling();
        } else gate.deferredSchedulingTarget = null;
        return true;
      }
      if (operation === "scheduler-status") {
        const gate = schedulerGate;
        return gate ? { active: gate.active, effect: gate.effect } : null;
      }
      if (operation === "scheduler-seal") {
        const gate = schedulerGate;
        if (!gate?.active) return false;
        gate.cancelDeferredScheduling();
        gate.deferredSchedulingTarget = null;
        gate.deferredSchedulingSealed = true;
        return true;
      }
      if (operation === "scheduler-release" || operation === "scheduler-reset") {
        const gate = schedulerGate;
        if (!gate) return null;
        const valid = gate.active;
        const attempted = gate.effect === "DEFERRED_JAVASCRIPT";
        gate.cancelDeferredScheduling();
        gate.active = false;
        gate.deferredSchedulingTarget = null;
        gate.deferredSchedulingCount = 0;
        gate.deferredSchedulingSealed = false;
        gate.freshRegistrationChain = false;
        gate.effect = null;
        return { valid, attempted };
      }
      if (operation === "epoch") return documentEpoch;
      if (operation === "ids") return target ? trackedListenerIds(target) : null;
      if (operation === "property-click-id") {
        const getter = target === document ? nativeDocumentOnclick : target === window ? nativeWindowOnclick : nativeOnclick;
        if (!target || !getter) return null;
        try {
          const handler = nativeReflectApply(getter, target, []);
          if (handler === null) return 0;
          if (typeof handler !== "function") return null;
          const id = weakGet(propertyClickIds, handler) ?? nextPropertyClickId++;
          weakSet(propertyClickIds, handler, id);
          return id;
        } catch { return null; }
      }
      if (!target || !listener) return false;
      const listeners = weakGet(internalClickListeners, target) ?? new NativeMap<EventListenerOrEventListenerObject, Set<boolean>>();
      const captures = mapGet(listeners, listener) ?? new NativeSet<boolean>();
      setAdd(captures, !!capture);
      mapSet(listeners, listener, captures);
      weakSet(internalClickListeners, target, listeners);
      return true;
    };
    Object.defineProperty(scope, listenerApiRef, {
      configurable: false,
      enumerable: false,
      writable: false,
      value: listenerTracker,
    });
    const nativeAddEventListener = EventTarget.prototype.addEventListener;
    const nativeRemoveEventListener = EventTarget.prototype.removeEventListener;
    const captureValue = (options?: boolean | AddEventListenerOptions) => typeof options === "boolean"
      ? options : !!options?.capture;
    const isInternalClickListener = (target: EventTarget, listener: EventListenerOrEventListenerObject, capture: boolean) =>
      (() => {
        const listeners = weakGet(internalClickListeners, target);
        const captures = listeners ? mapGet(listeners, listener) : undefined;
        return captures ? setHas(captures, capture) : false;
      })();
    EventTarget.prototype.addEventListener = function (type, listener, options) {
      const capture = captureValue(options);
      if (type === "click" && listener && isInternalClickListener(this, listener, capture)) {
        return nativeReflectApply(nativeAddEventListener, this, [type, listener, options]);
      }
      if (type === "click" && (isNativeElement(this) || this === document || this === window) && listener) {
        const listeners = weakGet(clickListeners, this) ?? new NativeMap<EventListenerOrEventListenerObject, Map<boolean, TrackedClickRegistration>>();
        const registrations = mapGet(listeners, listener) ?? new NativeMap<boolean, TrackedClickRegistration>();
        const once = typeof options === "object" && !!options?.once;
        const passive = typeof options === "object" && !!options?.passive;
        const rawSignal = typeof options === "object" ? (options as AddEventListenerOptions & { signal?: unknown })?.signal : undefined;
        const signal = isNativeAbortSignal(rawSignal) ? rawSignal : undefined;
        const nativeOptions = typeof options === "boolean" ? options : options
          ? { capture, once, passive, ...(rawSignal !== undefined ? { signal: rawSignal as AbortSignal } : {}) }
          : undefined;
        const stale = mapGet(registrations, capture);
        if (stale?.signal && signalAborted(stale.signal)) {
          if (stale.abortHandler) {
            nativeReflectApply(nativeRemoveEventListener, stale.signal, ["abort", stale.abortHandler, false]);
          }
          mapDelete(registrations, capture);
          if (mapSize(registrations) === 0) mapDelete(listeners, listener);
          if (mapSize(listeners) === 0) weakDelete(clickListeners, this);
        }
        const existing = stale?.signal && signalAborted(stale.signal) ? undefined : stale;
        if (existing) return nativeReflectApply(nativeAddEventListener, this, [type, existing.wrapper, nativeOptions]);
        if (signal && signalAborted(signal)) return nativeReflectApply(nativeAddEventListener, this, [type, listener, nativeOptions]);
        const target = this;
        const cleanup = () => {
          const currentListeners = weakGet(clickListeners, target);
          const currentRegistrations = currentListeners ? mapGet(currentListeners, listener) : undefined;
          const current = currentRegistrations ? mapGet(currentRegistrations, capture) : undefined;
          if (!current || current.wrapper !== wrapper) return;
          if (currentRegistrations) mapDelete(currentRegistrations, capture);
          if (currentRegistrations && mapSize(currentRegistrations) === 0 && currentListeners) mapDelete(currentListeners, listener);
          if (currentListeners && mapSize(currentListeners) === 0) weakDelete(clickListeners, target);
          if (current.signal && current.abortHandler) {
            nativeReflectApply(nativeRemoveEventListener, current.signal, ["abort", current.abortHandler, false]);
          }
        };
        const wrapper: EventListener = function (this: EventTarget, event) {
          if (once) cleanup();
          if (typeof listener === "function") return nativeReflectApply(listener, this, [event]);
          return listener.handleEvent(event);
        };
        const registration: TrackedClickRegistration = {
          id: ++clickListenerRegistrationSequence,
          wrapper,
          once,
          ...(signal ? { signal } : {}),
        };
        if (signal) {
          registration.abortHandler = () => cleanup();
          nativeReflectApply(nativeAddEventListener, signal, ["abort", registration.abortHandler, { once: true }]);
        }
        mapSet(registrations, capture, registration);
        mapSet(listeners, listener, registrations);
        weakSet(clickListeners, this, listeners);
        try {
          return nativeReflectApply(nativeAddEventListener, this, [type, wrapper, nativeOptions]);
        } catch (error) {
          cleanup();
          throw error;
        }
      }
      return nativeReflectApply(nativeAddEventListener, this, [type, listener, options]);
    };
    EventTarget.prototype.removeEventListener = function (type, listener, options) {
      const capture = captureValue(options);
      if (type === "click" && listener && isInternalClickListener(this, listener, capture)) {
        return nativeReflectApply(nativeRemoveEventListener, this, [type, listener, options]);
      }
      if (type === "click" && (isNativeElement(this) || this === document || this === window) && listener) {
        const listeners = weakGet(clickListeners, this);
        const registrations = listeners ? mapGet(listeners, listener) : undefined;
        const registration = registrations ? mapGet(registrations, capture) : undefined;
        const result = nativeReflectApply(nativeRemoveEventListener, this, [type, registration?.wrapper ?? listener, capture]);
        if (registration?.signal && registration.abortHandler) {
          nativeReflectApply(nativeRemoveEventListener, registration.signal, ["abort", registration.abortHandler, false]);
        }
        if (registrations) mapDelete(registrations, capture);
        if (registrations && mapSize(registrations) === 0 && listeners) mapDelete(listeners, listener);
        if (listeners && mapSize(listeners) === 0) weakDelete(clickListeners, this);
        return result;
      }
      return nativeReflectApply(nativeRemoveEventListener, this, [type, listener, options]);
    };
    const nativeSetTimeout = window.setTimeout;
    const nativeSetInterval = window.setInterval;
    const nativeClearTimeout = window.clearTimeout;
    const nativeClearInterval = window.clearInterval;
    const nativeRequestAnimationFrame = typeof window.requestAnimationFrame === "function" ? window.requestAnimationFrame : null;
    const nativeCancelAnimationFrame = typeof window.cancelAnimationFrame === "function" ? window.cancelAnimationFrame : null;
    const nativeRequestIdleCallback = typeof window.requestIdleCallback === "function" ? window.requestIdleCallback : null;
    const nativeCancelIdleCallback = typeof window.cancelIdleCallback === "function" ? window.cancelIdleCallback : null;
    const nativeQueueMicrotask = typeof window.queueMicrotask === "function" ? window.queueMicrotask : null;
    type SchedulerApi = {
      postTask?: (callback: () => unknown, options?: unknown) => Promise<unknown>;
      yield?: () => Promise<unknown>;
    };
    const schedulerApi = (scope as typeof scope & { scheduler?: SchedulerApi }).scheduler;
    const schedulerPrototype = schedulerApi ? nativeReflectApply(nativeObjectGetPrototypeOf, Object, [schedulerApi]) as SchedulerApi | null : null;
    const nativeSchedulerPostTask = typeof schedulerApi?.postTask === "function" ? schedulerApi.postTask : null;
    const nativeSchedulerYield = typeof schedulerApi?.yield === "function" ? schedulerApi.yield : null;
    const NativeSharedWorker = typeof window.SharedWorker === "function" ? window.SharedWorker : null;
    const NativeMessageChannel = typeof window.MessageChannel === "function" ? window.MessageChannel : null;
    const NativeMessagePort = typeof window.MessagePort === "function" ? window.MessagePort : null;
    const nativeMessagePortPostMessage = NativeMessagePort?.prototype.postMessage ?? null;
    const nativeAbortSignalTimeout = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout : null;
    const deferredTimeouts = new NativeSet<number>();
    const deferredIntervals = new NativeSet<number>();
    const deferredAnimationFrames = new NativeSet<number>();
    const deferredIdleCallbacks = new NativeSet<number>();
    let activation = 0;
    const gate: SchedulerGate = {
      active: false,
      deferredSchedulingTarget: null as Element | null,
      deferredSchedulingCount: 0,
      deferredSchedulingSealed: false,
      freshRegistrationChain: false,
      effect: null as "DEFERRED_JAVASCRIPT" | null,
      cancelDeferredScheduling() {
        activation += 1;
        setForEach(deferredTimeouts, (handle) => nativeReflectApply(nativeClearTimeout, window, [handle]));
        setForEach(deferredIntervals, (handle) => nativeReflectApply(nativeClearInterval, window, [handle]));
        if (nativeCancelAnimationFrame) {
          setForEach(deferredAnimationFrames, (handle) => nativeReflectApply(nativeCancelAnimationFrame, window, [handle]));
        }
        if (nativeCancelIdleCallback) {
          setForEach(deferredIdleCallbacks, (handle) => nativeReflectApply(nativeCancelIdleCallback, window, [handle]));
        }
        setClear(deferredTimeouts);
        setClear(deferredIntervals);
        setClear(deferredAnimationFrames);
        setClear(deferredIdleCallbacks);
      },
    };
    schedulerGate = gate;
    const blocked = () => { gate.effect = "DEFERRED_JAVASCRIPT"; };
    const failClosedScheduling = () => {
      blocked();
      if (!gate.freshRegistrationChain) return;
      gate.deferredSchedulingTarget = null;
      gate.deferredSchedulingSealed = true;
      gate.cancelDeferredScheduling();
    };
    const allowBoundControlScheduling = () => {
      if (!gate.active) return true;
      if (!gate.deferredSchedulingTarget || gate.deferredSchedulingSealed
        || gate.freshRegistrationChain && !nodeIsConnected(gate.deferredSchedulingTarget)
        || gate.deferredSchedulingCount >= (gate.freshRegistrationChain ? deferredRenderCallbackLimit : 1)) {
        failClosedScheduling();
        return false;
      }
      gate.deferredSchedulingCount += 1;
      return true;
    };
    const runScheduled = (scheduledActivation: number, callback: () => void) => {
      if (!gate.active || activation !== scheduledActivation) return;
      if (gate.freshRegistrationChain && gate.deferredSchedulingTarget && !nodeIsConnected(gate.deferredSchedulingTarget)) {
        failClosedScheduling();
        return;
      }
      callback();
    };
    const validTimer = (handler: TimerHandler, timeout?: number) => typeof handler === "function"
      && (!gate.freshRegistrationChain || timeout === undefined || typeof timeout === "number" && nativeNumberIsFinite(timeout)
        && timeout >= 0 && timeout <= deferredRenderDelayMaxMs);
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: any[]) => {
      if (!gate.active) {
        if (typeof handler !== "function") {
          schedulerBaselineTainted = true;
          const nativeArgs: unknown[] = [handler, timeout];
          for (let index = 0; index < args.length; index += 1) nativeArgs[nativeArgs.length] = args[index];
          return nativeReflectApply(nativeSetTimeout, window, nativeArgs) as number;
        }
        let handle = 0;
        const callback = () => {
          setDelete(ambientTimeouts, handle);
          nativeReflectApply(handler, window, args);
        };
        const nativeArgs: unknown[] = [callback, timeout];
        for (let index = 0; index < args.length; index += 1) nativeArgs[nativeArgs.length] = args[index];
        handle = nativeReflectApply(nativeSetTimeout, window, nativeArgs) as number;
        setAdd(ambientTimeouts, handle);
        return handle;
      }
      if (!validTimer(handler, timeout)) { failClosedScheduling(); return 0; }
      if (!allowBoundControlScheduling()) return 0;
      const scheduledActivation = activation;
      let handle = 0;
      const callback = () => {
        setDelete(deferredTimeouts, handle);
        runScheduled(scheduledActivation, () => {
          if (typeof handler === "function") nativeReflectApply(handler, window, args);
          else failClosedScheduling();
        });
      };
      handle = nativeReflectApply(nativeSetTimeout, window, [callback, timeout]) as unknown as number;
      setAdd(deferredTimeouts, handle);
      return handle;
    }) as unknown as typeof window.setTimeout;
    window.setInterval = ((handler: TimerHandler, timeout?: number, ...args: any[]) => {
      if (!gate.active) {
        if (typeof handler !== "function") {
          schedulerBaselineTainted = true;
          const nativeArgs: unknown[] = [handler, timeout];
          for (let index = 0; index < args.length; index += 1) nativeArgs[nativeArgs.length] = args[index];
          return nativeReflectApply(nativeSetInterval, window, nativeArgs) as number;
        }
        const callback = () => nativeReflectApply(handler, window, args);
        const nativeArgs: unknown[] = [callback, timeout];
        const handle = nativeReflectApply(nativeSetInterval, window, nativeArgs) as number;
        setAdd(ambientIntervals, handle);
        return handle;
      }
      if (!validTimer(handler, timeout)) { failClosedScheduling(); return 0; }
      if (!allowBoundControlScheduling()) return 0;
      const scheduledActivation = activation;
      let handle = 0;
      const callback = () => {
        nativeReflectApply(nativeClearInterval, window, [handle]);
        setDelete(deferredIntervals, handle);
        runScheduled(scheduledActivation, () => {
          if (typeof handler === "function") nativeReflectApply(handler, window, args);
          else failClosedScheduling();
        });
      };
      handle = nativeReflectApply(nativeSetInterval, window, [callback, timeout]) as unknown as number;
      setAdd(deferredIntervals, handle);
      return handle;
    }) as unknown as typeof window.setInterval;
    window.clearTimeout = ((handle?: number) => {
      if (typeof handle === "number") {
        setDelete(ambientTimeouts, handle);
        setDelete(ambientIntervals, handle);
        setDelete(deferredTimeouts, handle);
        setDelete(deferredIntervals, handle);
      }
      nativeReflectApply(nativeClearTimeout, window, [handle]);
    }) as typeof window.clearTimeout;
    window.clearInterval = ((handle?: number) => {
      if (typeof handle === "number") {
        setDelete(ambientTimeouts, handle);
        setDelete(ambientIntervals, handle);
        setDelete(deferredTimeouts, handle);
        setDelete(deferredIntervals, handle);
      }
      nativeReflectApply(nativeClearInterval, window, [handle]);
    }) as typeof window.clearInterval;
    if (nativeRequestAnimationFrame) window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
      if (!gate.active) {
        if (typeof callback !== "function") {
          schedulerBaselineTainted = true;
          return nativeReflectApply(nativeRequestAnimationFrame, window, [callback]) as number;
        }
        let handle = 0;
        const tracked = (timestamp: number) => {
          setDelete(ambientAnimationFrames, handle);
          callback(timestamp);
        };
        handle = nativeReflectApply(nativeRequestAnimationFrame, window, [tracked]) as number;
        setAdd(ambientAnimationFrames, handle);
        return handle;
      }
      if (typeof callback !== "function") { failClosedScheduling(); return 0; }
      if (!allowBoundControlScheduling()) return 0;
      const scheduledActivation = activation;
      let handle = 0;
      const guarded = (timestamp: number) => {
        setDelete(deferredAnimationFrames, handle);
        runScheduled(scheduledActivation, () => callback(timestamp));
      };
      handle = nativeReflectApply(nativeRequestAnimationFrame, window, [guarded]) as number;
      setAdd(deferredAnimationFrames, handle);
      return handle;
    }) as typeof window.requestAnimationFrame;
    if (nativeCancelAnimationFrame) window.cancelAnimationFrame = ((handle: number) => {
      setDelete(ambientAnimationFrames, handle);
      setDelete(deferredAnimationFrames, handle);
      nativeReflectApply(nativeCancelAnimationFrame, window, [handle]);
    }) as typeof window.cancelAnimationFrame;
    if (nativeRequestIdleCallback) window.requestIdleCallback = ((callback: IdleRequestCallback, options?: IdleRequestOptions) => {
      if (gate.active) {
        failClosedScheduling();
        return 0;
      }
      if (typeof callback !== "function") {
        schedulerBaselineTainted = true;
        return nativeReflectApply(nativeRequestIdleCallback, window, [callback, options]) as number;
      }
      let handle = 0;
      const tracked = (deadline: IdleDeadline) => {
        setDelete(ambientIdleCallbacks, handle);
        callback(deadline);
      };
      handle = nativeReflectApply(nativeRequestIdleCallback, window, [tracked, options]) as number;
      setAdd(ambientIdleCallbacks, handle);
      return handle;
    }) as typeof window.requestIdleCallback;
    if (nativeCancelIdleCallback) window.cancelIdleCallback = ((handle: number) => {
      setDelete(ambientIdleCallbacks, handle);
      setDelete(deferredIdleCallbacks, handle);
      nativeReflectApply(nativeCancelIdleCallback, window, [handle]);
    }) as typeof window.cancelIdleCallback;
    const trackAmbientTask = (start: () => Promise<unknown>) => {
      ambientPostedTasks += 1;
      let task: Promise<unknown>;
      try { task = start(); } catch (error) {
        ambientPostedTasks -= 1;
        throw error;
      }
      const settled = () => { ambientPostedTasks = ambientPostedTasks > 0 ? ambientPostedTasks - 1 : 0; };
      nativeReflectApply(nativePromiseThen, task, [settled, settled]);
      return task;
    };
    if (schedulerApi && schedulerPrototype && nativeSchedulerPostTask) {
      const guardedPostTask = function (this: SchedulerApi, callback: () => unknown, options?: unknown) {
        if (gate.active) {
          failClosedScheduling();
          return new NativePromise<unknown>((resolve) => resolve(undefined));
        }
        if (typeof callback !== "function") schedulerBaselineTainted = true;
        return trackAmbientTask(() => nativeReflectApply(nativeSchedulerPostTask, this, [callback, options]) as Promise<unknown>);
      };
      try {
        nativeReflectApply(nativeObjectDefineProperty, Object, [schedulerPrototype, "postTask", {
          configurable: true,
          writable: true,
          value: guardedPostTask,
        }]);
      } catch { schedulerBaselineTainted = true; }
    }
    if (schedulerApi && schedulerPrototype && nativeSchedulerYield) {
      const guardedYield = function (this: SchedulerApi) {
        if (gate.active) {
          failClosedScheduling();
          return new NativePromise<unknown>((resolve) => resolve(undefined));
        }
        return trackAmbientTask(() => nativeReflectApply(nativeSchedulerYield, this, []) as Promise<unknown>);
      };
      try {
        nativeReflectApply(nativeObjectDefineProperty, Object, [schedulerPrototype, "yield", {
          configurable: true,
          writable: true,
          value: guardedYield,
        }]);
      } catch { schedulerBaselineTainted = true; }
    }
    if (nativeQueueMicrotask) window.queueMicrotask = ((callback: VoidFunction) => {
      if (!gate.active) {
        if (typeof callback !== "function") {
          schedulerBaselineTainted = true;
          nativeReflectApply(nativeQueueMicrotask, window, [callback]);
          return;
        }
        ambientMicrotasks += 1;
        nativeReflectApply(nativeQueueMicrotask, window, [() => {
          ambientMicrotasks -= 1;
          callback();
        }]);
        return;
      }
      if (typeof callback !== "function") { failClosedScheduling(); return; }
      if (!allowBoundControlScheduling()) return;
      const scheduledActivation = activation;
      nativeReflectApply(nativeQueueMicrotask, window, [() => {
        runScheduled(scheduledActivation, callback);
      }]);
    }) as typeof window.queueMicrotask;
    if (NativeMessageChannel && NativeMessagePort && nativeMessagePortPostMessage) {
      const messagePortPeers = new WeakMap<MessagePort, MessagePort>();
      const messagePortTickets = new WeakMap<MessagePort, Set<number>>();
      let messagePortTicketSequence = 0;
      const settleMessagePortTicket = (receiver: MessagePort, ticket?: number) => {
        const tickets = weakGet(messagePortTickets, receiver);
        if (!tickets) return;
        let selected = ticket;
        if (selected === undefined) setForEach(tickets, (candidate) => { selected ??= candidate; });
        if (selected === undefined || !setDelete(tickets, selected)) return;
        ambientMessageTasks = ambientMessageTasks > 0 ? ambientMessageTasks - 1 : 0;
      };
      NativeMessagePort.prototype.postMessage = function (this: MessagePort, message: unknown, transfer?: Transferable[]) {
        const sender = this as MessagePort;
        const receiver = messagePortPeers.get(sender);
        if (gate.active) {
          failClosedScheduling();
          throw new Error("VERIFLOW_BLOCKED_CAPTCHA_MESSAGE_CHANNEL");
        }
        const args = transfer === undefined ? [message] : [message, transfer];
        const posted = nativeReflectApply(nativeMessagePortPostMessage, sender, args);
        if (!receiver) schedulerBaselineTainted = true;
        else {
          const ticket = messagePortTicketSequence += 1;
          const tickets = weakGet(messagePortTickets, receiver) ?? new NativeSet<number>();
          weakSet(messagePortTickets, receiver, tickets);
          setAdd(tickets, ticket);
          ambientMessageTasks += 1;
          nativeReflectApply(nativeSetTimeout, window, [() => {
            const ticketsAtDeadline = weakGet(messagePortTickets, receiver);
            if (ticketsAtDeadline && setHas(ticketsAtDeadline, ticket)) schedulerBaselineTainted = true;
            settleMessagePortTicket(receiver, ticket);
          }, 1_000]);
        }
        return posted;
      } as typeof MessagePort.prototype.postMessage;
      const GuardedMessageChannel = function () {
        if (gate.active) {
          failClosedScheduling();
          throw new Error("VERIFLOW_BLOCKED_CAPTCHA_MESSAGE_CHANNEL");
        }
        const channel = new NativeMessageChannel();
        const trackPair = (sender: MessagePort, receiver: MessagePort) => {
          messagePortPeers.set(sender, receiver);
          nativeReflectApply(nativeAddEventListener, receiver, ["message", (event: MessageEvent) => {
            if (event.isTrusted !== true) return;
            nativeReflectApply(nativeSetTimeout, window, [() => settleMessagePortTicket(receiver), 0]);
          }, true]);
        };
        trackPair(channel.port1, channel.port2);
        trackPair(channel.port2, channel.port1);
        return channel;
      } as unknown as typeof MessageChannel;
      GuardedMessageChannel.prototype = NativeMessageChannel.prototype;
      nativeReflectApply(nativeObjectDefineProperty, Object, [GuardedMessageChannel.prototype, "constructor", {
        configurable: true,
        writable: true,
        value: GuardedMessageChannel,
      }]);
      window.MessageChannel = GuardedMessageChannel;
    }
    if (nativeAbortSignalTimeout) {
      const guardedAbortSignalTimeout = ((milliseconds: number) => {
        if (gate.active) {
          failClosedScheduling();
          throw new Error("VERIFLOW_BLOCKED_CAPTCHA_ABORT_TIMEOUT");
        }
        const signal = nativeReflectApply(nativeAbortSignalTimeout, AbortSignal, [milliseconds]) as AbortSignal;
        ambientAbortSignals += 1;
        const settleAbort = (event: Event) => {
          if (event.isTrusted !== true || !signalAborted(signal)) return;
          nativeReflectApply(nativeRemoveEventListener, signal, ["abort", settleAbort, false]);
          nativeReflectApply(nativeSetTimeout, window, [() => {
            ambientAbortSignals = ambientAbortSignals > 0 ? ambientAbortSignals - 1 : 0;
          }, 0]);
        };
        nativeReflectApply(nativeAddEventListener, signal, ["abort", settleAbort, false]);
        return signal;
      }) as typeof AbortSignal.timeout;
      nativeReflectApply(nativeObjectDefineProperty, Object, [AbortSignal, "timeout", {
        configurable: true,
        writable: true,
        value: guardedAbortSignalTimeout,
      }]);
    }
    if (NativeSharedWorker) {
      const GuardedSharedWorker = function (scriptURL: string | URL, options?: string | WorkerOptions) {
        extraRealmTainted = true;
        if (gate.active) {
          failClosedScheduling();
          throw new Error("VERIFLOW_BLOCKED_CAPTCHA_SHARED_WORKER");
        }
        return options === undefined
          ? new NativeSharedWorker(scriptURL)
          : new NativeSharedWorker(scriptURL, options);
      } as unknown as typeof SharedWorker;
      GuardedSharedWorker.prototype = NativeSharedWorker.prototype;
      nativeReflectApply(nativeObjectDefineProperty, Object, [GuardedSharedWorker.prototype, "constructor", {
        configurable: true,
        writable: true,
        value: GuardedSharedWorker,
      }]);
      window.SharedWorker = GuardedSharedWorker;
    }
  }, {
    listenerApiRef: listenerAccess.apiRef,
    listenerToken: listenerAccess.token,
    deferredRenderCallbackLimit: CAPTCHA_DEFERRED_RENDER_CALLBACK_LIMIT,
    deferredRenderDelayMaxMs: CAPTCHA_DEFERRED_RENDER_DELAY_MAX_MS,
  });
  const webSockets = new Set<PlaywrightWebSocket>();
  trackedPageWebSockets.set(page, webSockets);
  page.on("websocket", (socket) => {
    webSockets.add(socket);
    const guard = captchaWebSocketGuardStates.get(page);
    if ((guard?.refs ?? 0) > 0) guard!.effect = "WEBSOCKET";
    socket.once("close", () => webSockets.delete(socket));
  });
  page.on("worker", () => { taintBoundedVisualRealm(page); });
  const serviceWorkerHandler = () => { taintBoundedVisualRealm(page); };
  const captchaContext = typeof page.context === "function" ? page.context() : null;
  if (captchaContext && typeof captchaContext.on === "function") captchaContext.on("serviceworker", serviceWorkerHandler);
  page.on("frameattached", (frame) => {
    taintBoundedVisualRealm(page);
    void captureTrackedFrameBinding(frame);
  });
  page.on("request", (request) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method())) pendingReadRequests.add(request);
    const pending = captureFulfillmentCaptchaRequest(page, request);
    const all = trackedRecaptchaPending.get(page) ?? [];
    all.push(pending);
    trackedRecaptchaPending.set(page, all);
  });
  const readRequestSettled = (request: Request) => { pendingReadRequests.delete(request); };
  page.on("requestfinished", readRequestSettled);
  page.on("requestfailed", readRequestSettled);
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      const taintVersionAtCommit = boundedVisualRealmTaintVersion.get(page) ?? 0;
      void page.evaluate((listenerAccess) => {
        const tracker = (window as typeof window & Record<string, unknown>)[listenerAccess.apiRef];
        const epoch = typeof tracker === "function" ? tracker(listenerAccess.token, "epoch") : null;
        return typeof epoch === "string" ? epoch : null;
      }, listenerAccess).then((epoch) => {
        if (!epoch) { taintBoundedVisualRealm(page); return; }
        const previousEpoch = trackedCaptchaMainDocumentEpoch.get(page);
        if (previousEpoch !== epoch) {
          if ((boundedVisualRealmTaintVersion.get(page) ?? 0) === taintVersionAtCommit && !pageHasUntrackedCaptchaRealm(page)) {
            boundedVisualRealmTainted.delete(page);
          }
          trackedCaptchaMainDocumentEpoch.set(page, epoch);
        }
        if (pageHasUntrackedCaptchaRealm(page)) taintBoundedVisualRealm(page);
      }).catch(() => taintBoundedVisualRealm(page));
      trackedRecaptchaContracts.delete(page);
      trackedRecaptchaPending.delete(page);
      recaptchaTaskDefinitions.delete(page);
      clearBoundedVisualSurfaceProofs(page);
      clearCaptchaHydrationFormProof(page);
      const binding = opaqueCustomGridBindings.get(page);
      opaqueCustomGridBindings.delete(page);
      void binding?.control.dispose().catch(() => undefined);
    }
  });
  if (typeof page.once === "function") {
    page.once("close", () => {
      trackedRecaptchaContracts.delete(page);
      trackedRecaptchaPending.delete(page);
      trackedCaptchaClickListenerKeys.delete(page);
      trackedCaptchaPendingReadRequests.delete(page);
      trackedCaptchaMainDocumentEpoch.delete(page);
      boundedVisualRealmTaintVersion.delete(page);
      recaptchaTaskDefinitions.delete(page);
      const cdpSession = recaptchaCdpSessions.get(page);
      recaptchaCdpSessions.delete(page);
      void cdpSession?.detach().catch(() => undefined);
      clearBoundedVisualSurfaceProofs(page);
      clearCaptchaHydrationFormProof(page);
      void releaseCaptchaPostSolveMutationGuards(page);
      if (captchaContext && typeof captchaContext.off === "function") captchaContext.off("serviceworker", serviceWorkerHandler);
      const binding = opaqueCustomGridBindings.get(page);
      opaqueCustomGridBindings.delete(page);
      void binding?.control.dispose().catch(() => undefined);
    });
  }
}
