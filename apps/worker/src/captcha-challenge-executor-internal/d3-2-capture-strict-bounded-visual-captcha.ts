import type { Page } from "playwright";
import { type CaptchaChallengeArtifact, type CaptchaBoundedVisualRejectionDetails, createCaptchaBoundedVisualRejectionDetails as boundedVisualRejectionDetails, type CaptchaVisualDiagnosticCounts } from "@veriflow/shared";
import { opaqueCustomGridBindings, BOUNDED_VISUAL_CAPTCHA_SELECTOR, BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR, BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR, captchaArtifactHash, boundedVisualListenerProofs, pngDimensions, sameCaptchaArtifact } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationFormScope } from "./d0-0-fulfillment-captcha-contract-status";
import { boundedVisualRealmSafe, trackedCaptchaClickListenerKeys, boundedCaptchaObservation, remainingCaptchaObservationMs, boundedVisualCaptchaTask } from "./d1-0-image-captcha-topology-reason";
import type { CapturedBoundedVisualCaptcha } from "./d1-0-image-captcha-topology-reason";
import { FulfillmentCaptchaBrokerError, boundedCaptchaDeadlineOperation } from "./d2-0-fulfillment-captcha-hydration-authority";

export async function captureStrictBoundedVisualCaptcha(
  page: Page,
  deadlineAt: number,
  scope?: CaptchaHydrationFormScope,
  expectedArtifact?: CaptchaChallengeArtifact,
  diagnostics?: CaptchaBoundedVisualRejectionDetails[],
): Promise<CapturedBoundedVisualCaptcha | null> {
  if (expectedArtifact && expectedArtifact.artifactKind !== "visual_click_coordinates") return null;
  if (!boundedVisualRealmSafe(page)) {
    diagnostics?.push(boundedVisualRejectionDetails("strict", "REALM_UNSAFE", false));
    return null;
  }
  const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
  const sharedOwner = opaqueCustomGridBindings.get(page)?.control ?? null;
  const forms = scope
    ? [page.locator("form").nth(scope.formIndex)]
    : await boundedCaptchaObservation(page, () => page.locator("form").all(), remainingCaptchaObservationMs(page, deadlineAt));
  const matches: CapturedBoundedVisualCaptcha[] = [];
  for (const form of forms) {
    const surfaces = await boundedCaptchaObservation(
      page,
      () => form.locator(`${BOUNDED_VISUAL_CAPTCHA_SELECTOR},${BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR}`).all(),
      remainingCaptchaObservationMs(page, deadlineAt),
    );
    for (const surface of surfaces) {
      const binding = await boundedCaptchaObservation(page, () => surface.evaluate((node, input) => {
        const forms = Array.from(document.querySelectorAll("form"));
        const rejected = (
          rejection: CaptchaBoundedVisualRejectionDetails["rejection"],
          counts: CaptchaVisualDiagnosticCounts = {},
        ) => ({ kind: "rejected" as const, rejection, counts: { formCount: forms.length, ...counts } });
        const form = node.closest("form");
        if (!(form instanceof HTMLFormElement)) return rejected("FORM_SCOPE_INVALID");
        const rendered = (element: Element) => {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0
            && rect.width > 0 && rect.height > 0;
        };
        const boundedSurface = (element: Element) => {
          const rect = element.getBoundingClientRect();
          return rendered(element) && rect.width >= 32 && rect.height >= 32 && rect.width <= 2_048 && rect.height <= 2_048;
        };
        const explicitCandidates = Array.from(form.querySelectorAll(input.surfaceSelector)).filter(boundedSurface);
        const rawWidgets = Array.from(form.querySelectorAll(input.widgetSelector));
        const allWidgets = rawWidgets.filter(boundedSurface);
        const outermostWidgets = allWidgets.filter((candidate) => !allWidgets.some((other) => other !== candidate && other.contains(candidate)));
        const baseCounts = {
          rawWidgetCount: rawWidgets.length,
          boundedWidgetCount: allWidgets.length,
          outermostWidgetCount: outermostWidgets.length,
          boundedSurfaceCount: explicitCandidates.length,
        };
        if (!boundedSurface(node)) return rejected("LISTENER_OR_SURFACE_AMBIGUITY", baseCounts);
        const tracker = input.listenerAccess
          ? (window as typeof window & Record<string, unknown>)[input.listenerAccess.apiRef]
          : undefined;
        const trackedListenerIds = (owner: EventTarget) => {
          if (typeof tracker !== "function" || !input.listenerAccess) return [];
          const ids = tracker(input.listenerAccess.token, "ids", owner);
          return Array.isArray(ids) && ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id !== 0)
            ? ids as number[] : [];
        };
        const visualTargets = (candidate: Element) => {
          const descendants = Array.from(candidate.querySelectorAll("*"));
          const semanticControlSelector = "a,button,input,select,textarea,iframe,label,[contenteditable='true'],[role='button'],[role='checkbox'],[role='radio'],[role='switch'],[role='link'],[role='option'],[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='tab'],[role='slider'],[role='spinbutton'],[role='combobox'],[role='textbox'],[role='searchbox'],[role='treeitem']";
          const excludedTargetSelector = `${semanticControlSelector},${input.instructionSelector}`;
          const explicitChoiceSelector = "[data-choice],[data-captcha-choice],[data-captcha-option],[data-captcha-target]";
          const ownerListenerIds = (owner: Element) => trackedListenerIds(owner);
          const raw = descendants.map((element) => {
            if (!rendered(element) || element.matches("a,button,input,select,textarea,iframe,[contenteditable='true']")
              || element.closest(excludedTargetSelector)
              || element.querySelector(excludedTargetSelector)) return null;
            const rect = element.getBoundingClientRect();
            if (rect.width < 8 || rect.height < 8 || rect.width > 1_024 || rect.height > 1_024) return null;
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            if (!hit || !(hit === element || element.contains(hit))) return null;
            const parent = element.parentElement;
            const ownListenerIds = ownerListenerIds(element);
            const ownTrackedListener = ownListenerIds.length > 0;
            let delegatedListenerOwner: Element | null = null;
            let current = parent;
            while (current && candidate.contains(current)) {
              if (ownerListenerIds(current).length > 0) {
                delegatedListenerOwner = current;
                break;
              }
              if (current === candidate) break;
              current = current.parentElement;
            }
            const explicitChoice = element.matches(explicitChoiceSelector);
            const pointerBoundary = getComputedStyle(element).cursor === "pointer"
              && (!parent || getComputedStyle(parent).cursor !== "pointer");
            const visualLabel = (element.textContent ?? "").replace(/\s+/gu, " ").trim();
            const delegatedOpaqueChoice = delegatedListenerOwner !== null
              && rect.width <= 96 && rect.height <= 96
              && visualLabel.length <= 8
              && !element.parentElement?.closest(explicitChoiceSelector);
            const admitted = ownTrackedListener || explicitChoice || pointerBoundary || delegatedOpaqueChoice;
            const directEvidence = ownTrackedListener || explicitChoice || pointerBoundary;
            return admitted ? {
              element,
              owner: ownTrackedListener ? element : delegatedOpaqueChoice ? delegatedListenerOwner : null,
              ownerListenerIds: ownTrackedListener ? ownListenerIds
                : delegatedOpaqueChoice && delegatedListenerOwner ? ownerListenerIds(delegatedListenerOwner) : [],
              directEvidence,
            } : null;
          }).filter((target): target is { element: Element; owner: Element | null; ownerListenerIds: number[]; directEvidence: boolean } => target !== null);
          const delegatedOwners = new Set(raw.flatMap((target) => target.owner && target.owner !== target.element ? [target.owner] : []));
          const delegatedChoices = new Map<Element, typeof raw>();
          for (const owner of delegatedOwners) {
            const owned = raw.filter((target) => target.owner === owner && target.element !== owner);
            delegatedChoices.set(owner, owned.filter((target) => !owned.some((other) => other !== target && other.element.contains(target.element))));
          }
          const displacedOwners = new Set(raw.filter((target) => target.owner === target.element).flatMap((selfTarget) => {
            const directDescendants = raw.filter((target) => target !== selfTarget && target.directEvidence
              && selfTarget.element.contains(target.element));
            const independent = directDescendants.filter((target) => !directDescendants.some((other) => other !== target
              && target.element.contains(other.element)));
            return independent.length >= 2 ? [selfTarget.element] : [];
          }));
          const normalized = raw.filter((target) => {
            if (target.owner === target.element) {
              const choices = delegatedChoices.get(target.owner);
              return !displacedOwners.has(target.owner)
                && !((target.owner === candidate || target.owner === input.sharedOwner) && choices && choices.length >= 2);
            }
            if (target.owner) {
              const selfTarget = raw.find((candidate) => candidate.owner === target.owner && candidate.element === target.owner);
              if (selfTarget && !displacedOwners.has(target.owner)
                && target.owner !== candidate && target.owner !== input.sharedOwner) return false;
              return delegatedChoices.get(target.owner)?.includes(target) === true;
            }
            return true;
          });
          return normalized.filter((target) => !normalized.some((other) => other !== target
            && target.owner === null && target.element.contains(other.element)));
        };
        const legacyVisualTargets = (candidate: Element) => {
          const descendants = Array.from(candidate.querySelectorAll("*"));
          const raw = descendants.filter((element) => {
            if (!rendered(element) || element.matches("a,button,input,select,textarea,iframe,[contenteditable='true']")
              || element.querySelector("a,button,input,select,textarea,iframe,[contenteditable='true']")) return false;
            const rect = element.getBoundingClientRect();
            if (rect.width < 8 || rect.height < 8 || rect.width > 1_024 || rect.height > 1_024) return false;
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            if (!hit || !(hit === element || element.contains(hit))) return false;
            const parent = element.parentElement;
            const ownTrackedListener = trackedListenerIds(element).length > 0;
            const explicitChoice = element.matches("[data-choice],[data-captcha-choice],[data-captcha-option],[data-captcha-target]");
            const pointerBoundary = getComputedStyle(element).cursor === "pointer"
              && (!parent || getComputedStyle(parent).cursor !== "pointer");
            return ownTrackedListener || explicitChoice || pointerBoundary;
          });
          return raw.filter((element) => !raw.some((other) => other !== element && element.contains(other)));
        };
        const fallbackCandidates = outermostWidgets.filter((candidate) => visualTargets(candidate).length >= 2);
        const fallbackSurface = explicitCandidates.length === 0;
        const candidates = fallbackSurface ? fallbackCandidates : explicitCandidates;
        const nodeTargets = fallbackSurface ? visualTargets(node) : [];
        if (!candidates.includes(node)) return rejected(
          outermostWidgets.length !== 1 ? "WIDGET_CARDINALITY"
            : fallbackSurface && nodeTargets.length < 2 ? "VISUAL_TARGET_CARDINALITY"
              : "LISTENER_OR_SURFACE_AMBIGUITY",
          { ...baseCounts, visualTargetCount: nodeTargets.length },
        );
        const widget = fallbackSurface && node.matches(input.widgetSelector)
          ? node
          : node.parentElement?.closest(input.widgetSelector);
        if (!widget || widget.closest("form") !== form) return rejected("WIDGET_CARDINALITY", baseCounts);
        const controls = Array.from(widget.querySelectorAll("button[type='button'],input[type='button']")).filter((element) => {
          if (!rendered(element)) return false;
          const label = element instanceof HTMLInputElement ? element.value : element.textContent ?? "";
          return /(?:verify|check|continue|confirm|validate|done)/iu.test(label.trim());
        });
        const allInstructions = Array.from(form.querySelectorAll(input.instructionSelector));
        const instructions = allInstructions.map((element) => ({
          element,
          task: (element.textContent ?? "").replace(/\s+/gu, " ").trim(),
        })).filter(({ element, task }) => {
          if (!rendered(element) || !(element.closest(input.widgetSelector) === widget || node === widget && widget.contains(element))
            || element.matches("label,[contenteditable='true']")
            || element.querySelector("input,textarea,select,[contenteditable='true']")
            || task.length < 4 || task.length > 256 || /[\u0000]/u.test(task)) return false;
          return element.hasAttribute("data-captcha-instruction")
            || /\b(?:click|select|choose|mark|tap)\b/iu.test(task)
            || fallbackSurface;
        });
        const action = new URL(form.getAttribute("action") || location.href, location.href);
        const rect = node.getBoundingClientRect();
        const rounded = (value: number) => Math.round(value * 100) / 100;
        const widgets = rawWidgets;
        const targets = fallbackSurface ? visualTargets(node) : [];
        const legacyTargets = fallbackSurface ? legacyVisualTargets(node) : [];
        const embeddedFrames = Array.from(widget.querySelectorAll("iframe,object,embed"));
        const embeddedControls = Array.from(widget.querySelectorAll("input,select,textarea,button"));
        const descendants = Array.from(node.querySelectorAll("*"));
        const documentElements = Array.from(document.querySelectorAll("*"));
        const listenerChain = (element: Element) => {
          const chain: Array<{ scope: number; ids: number[] }> = [];
          let current: Element | null = element;
          while (current) {
            const html = current as HTMLElement;
            if (typeof html.onclick === "function" || html.hasAttribute("onclick")) return null;
            const ids = trackedListenerIds(current);
            if (ids.length > 0) chain.push({ scope: documentElements.indexOf(current), ids });
            current = current.parentElement;
          }
          if (typeof document.onclick === "function" || typeof window.onclick === "function") return null;
          const documentIds = trackedListenerIds(document);
          if (documentIds.length > 0) chain.push({ scope: -1, ids: documentIds });
          const windowIds = trackedListenerIds(window);
          if (windowIds.length > 0) chain.push({ scope: -2, ids: windowIds });
          return chain;
        };
        const targetListenerChains = targets.map((target) => listenerChain(target.element));
        const surfaceListenerChain = listenerChain(node);
        const verifyListenerChain = controls.length === 1 ? listenerChain(controls[0]!) : null;
        const exactCounts = {
          ...baseCounts,
          visualTargetCount: targets.length,
          instructionCount: instructions.length,
          verifyCount: controls.length,
          embeddedFrameCount: embeddedFrames.length,
          embeddedClipAount: embeddedControls.length,
        };
        if (controls.length !== 1) return rejected("VERIFY_CARDINALITY", exactCounts);
        if (instructions.length !== 1) return rejected("INSTRUCTION_CARDINALITY", exactCounts);
        if (!surfaceListenerChain || surfaceListenerChain.length === 0
          || !verifyListenerChain || verifyListenerChain.length === 0
          || targetListenerChains.some((chain) => !chain || chain.length === 0)) {
          return rejected("LISTENER_OR_SURFACE_AMBIGUITY", exactCounts);
        }
        return {
          kind: "accepted" as const,
          listenerDocumentEpoch: typeof tracker === "function" && input.listenerAccess
            ? String(tracker(input.listenerAccess.token, "epoch") ?? "") : "",
          surfaceListenerChain,
          verifyListenerChain,
          formIndex: forms.indexOf(form),
          formCount: forms.length,
          actionTarget: `${action.origin}${action.pathname}`,
          widgetIndex: widgets.indexOf(widget),
          widgetCount: widgets.length,
          ...(fallbackSurface ? {
            surfaceMode: "widget" as const,
            visualTargetCount: targets.length,
            visualTargetIndexes: targets.map((target) => descendants.indexOf(target.element)),
            visualTargetOwnerIndexes: targets.map((target) => target.owner === null
              ? -1 : target.owner === node ? -2 : descendants.indexOf(target.owner)),
            visualTargetOwnerListenerIds: targets.map((target) => target.ownerListenerIds),
            visualTargetListenerChains: targetListenerChains,
            legacyVisualTargetCount: legacyTargets.length,
            legacyVisualTargetIndexes: legacyTargets.map((target) => descendants.indexOf(target)),
            legacyVisualTargetBoxes: legacyTargets.map((target) => {
              const targetRect = target.getBoundingClientRect();
              return {
                x: rounded(targetRect.left - rect.left),
                y: rounded(targetRect.top - rect.top),
                width: rounded(targetRect.width),
                height: rounded(targetRect.height),
              };
            }),
            visualTargetBoxes: targets.map((target) => {
              const targetRect = target.element.getBoundingClientRect();
              return {
                x: rounded(targetRect.left - rect.left),
                y: rounded(targetRect.top - rect.top),
                width: rounded(targetRect.width),
                height: rounded(targetRect.height),
              };
            }),
          } : {}),
          candidateIndex: candidates.indexOf(node),
          candidateCount: candidates.length,
          verifyIndex: controls.length === 1
            ? Array.from(form.querySelectorAll("button[type='button'],input[type='button']")).indexOf(controls[0]!)
            : -1,
          verifyCount: controls.length,
          instructionIndex: instructions.length === 1 ? allInstructions.indexOf(instructions[0]!.element) : -1,
          instructionCount: instructions.length,
          instructionTag: instructions.length === 1 ? instructions[0]!.element.tagName.toLowerCase() : "",
          task: instructions.length === 1 ? instructions[0]!.task : "",
          tag: node.tagName.toLowerCase(),
          box: { x: rounded(rect.x), y: rounded(rect.y), width: rounded(rect.width), height: rounded(rect.height) },
        };
      }, {
        surfaceSelector: BOUNDED_VISUAL_CAPTCHA_SELECTOR,
        widgetSelector: BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR,
        instructionSelector: BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR,
        listenerAccess,
        sharedOwner,
      }), remainingCaptchaObservationMs(page, deadlineAt));
      if (!binding) continue;
      if (binding.kind === "rejected") {
        diagnostics?.push(boundedVisualRejectionDetails("strict", binding.rejection, true, binding.counts));
        continue;
      }
      if (binding.candidateCount !== 1 || binding.candidateIndex !== 0) {
        diagnostics?.push(boundedVisualRejectionDetails("strict", "LISTENER_OR_SURFACE_AMBIGUITY", true, {
          formCount: binding.formCount,
          rawWidgetCount: binding.widgetCount,
          boundedSurfaceCount: binding.candidateCount,
          visualTargetCount: binding.visualTargetCount ?? 0,
          instructionCount: binding.instructionCount,
          verifyCount: binding.verifyCount,
        }));
        continue;
      }
      if (binding.verifyCount !== 1 || binding.verifyIndex < 0) {
        diagnostics?.push(boundedVisualRejectionDetails("strict", "VERIFY_CARDINALITY", true, {
          formCount: binding.formCount, rawWidgetCount: binding.widgetCount, verifyCount: binding.verifyCount,
        }));
        continue;
      }
      if (binding.instructionCount !== 1 || binding.instructionIndex < 0) {
        diagnostics?.push(boundedVisualRejectionDetails("strict", "INSTRUCTION_CARDINALITY", true, {
          formCount: binding.formCount, rawWidgetCount: binding.widgetCount, instructionCount: binding.instructionCount,
        }));
        continue;
      }
      if (scope && (binding.formIndex !== scope.formIndex || binding.formCount !== scope.formCount || binding.actionTarget !== scope.actionTarget)) {
        diagnostics?.push(boundedVisualRejectionDetails("strict", "FORM_SCOPE_INVALID", true, {
          formCount: binding.formCount, rawWidgetCount: binding.widgetCount,
        }));
        continue;
      }
      const task = boundedVisualCaptchaTask(binding.task, false);
      if (!task) {
        throw new FulfillmentCaptchaBrokerError("UNSUPPORTED", "NOT_DISPATCHED", undefined, "CAPTCHA_INSTRUCTION_INCOMPLETE");
      }
      const taskTextHash = captchaArtifactHash(task);
      const sourceTaskTextHash = task === binding.task ? undefined : captchaArtifactHash(binding.task);
      const {
        kind: _bindingKind,
        listenerDocumentEpoch,
        surfaceListenerChain,
        verifyListenerChain,
        visualTargetOwnerListenerIds = [],
        visualTargetListenerChains = [],
        visualTargetOwnerIndexes,
        legacyVisualTargetCount,
        legacyVisualTargetIndexes,
        legacyVisualTargetBoxes,
        ...durableBinding
      } = binding;
      const legacyBindingHash = captchaArtifactHash(JSON.stringify({
        ...durableBinding,
        ...(durableBinding.surfaceMode === "widget" ? {
          visualTargetCount: legacyVisualTargetCount,
          visualTargetIndexes: legacyVisualTargetIndexes,
          visualTargetBoxes: legacyVisualTargetBoxes,
        } : {}),
        task: taskTextHash,
        ...(sourceTaskTextHash ? { sourceTask: sourceTaskTextHash } : {}),
      }));
      const listenerTopology = visualTargetListenerChains.map((chain) => chain!.map((entry) => entry.scope));
      const currentBindingHash = captchaArtifactHash(JSON.stringify({
        ...durableBinding,
        ...(visualTargetOwnerIndexes ? { visualTargetOwnerIndexes } : {}),
        surfaceListenerTopology: surfaceListenerChain.map((entry) => entry.scope),
        verifyListenerTopology: verifyListenerChain.map((entry) => entry.scope),
        ...(listenerTopology.length > 0 ? { visualTargetListenerTopology: listenerTopology } : {}),
        task: taskTextHash,
        ...(sourceTaskTextHash ? { sourceTask: sourceTaskTextHash } : {}),
      }));
      const legacyTopologyEquivalent = durableBinding.surfaceMode !== "widget"
        || JSON.stringify({
          count: legacyVisualTargetCount,
          indexes: legacyVisualTargetIndexes,
          boxes: legacyVisualTargetBoxes,
        }) === JSON.stringify({
          count: durableBinding.visualTargetCount,
          indexes: durableBinding.visualTargetIndexes,
          boxes: durableBinding.visualTargetBoxes,
        });
      const legacyReplay = expectedArtifact?.bindingHash === legacyBindingHash && legacyTopologyEquivalent;
      const bindingHash = legacyReplay ? legacyBindingHash : currentBindingHash;
      if (expectedArtifact?.bindingHash && expectedArtifact.bindingHash !== bindingHash) continue;
      const listenerSignature = JSON.stringify({ surfaceListenerChain, verifyListenerChain, visualTargetListenerChains });
      const pageProofs = boundedVisualListenerProofs.get(page) ?? new Map();
      const priorListenerProof = pageProofs.get(bindingHash);
      if (priorListenerProof?.documentEpoch === listenerDocumentEpoch
        && priorListenerProof.signature !== listenerSignature) continue;
      pageProofs.set(bindingHash, Object.freeze({ documentEpoch: listenerDocumentEpoch, signature: listenerSignature }));
      boundedVisualListenerProofs.set(page, pageProofs);
      const image = await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => surface.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      const dimensions = pngDimensions(image);
      if (!dimensions) continue;
      const artifact: CaptchaChallengeArtifact = Object.freeze({
        schemaVersion: "captcha-challenge-artifact/v1",
        artifactKind: "visual_click_coordinates",
        bindingHash,
        snapshot: Object.freeze({
          schemaVersion: "captcha-challenge-snapshot/v1",
          challengeHash: captchaArtifactHash(image, bindingHash),
          realm: "main",
          render: "coordinates",
          imageCount: 1,
          width: dimensions.width,
          height: dimensions.height,
          taskTextHash,
        }),
      });
      if (expectedArtifact && !sameCaptchaArtifact(expectedArtifact, artifact)) continue;
      const instruction = form.locator(BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR).nth(binding.instructionIndex);
      const verify = form.locator("button[type='button'],input[type='button']").nth(binding.verifyIndex);
      const targets = binding.surfaceMode === "widget"
        ? (binding.visualTargetIndexes ?? []).map((index) => surface.locator("*").nth(index))
        : [];
      const targetOwners = binding.surfaceMode === "widget"
        ? (binding.visualTargetOwnerIndexes ?? []).map((index) => index === -1
          ? null : index === -2 ? surface : surface.locator("*").nth(index))
        : [];
      const targetOwnerListenerIds = binding.surfaceMode === "widget"
        ? visualTargetOwnerListenerIds.map((ids) => Object.freeze([...ids]))
        : [];
      const targetListenerChains = binding.surfaceMode === "widget"
        ? visualTargetListenerChains.map((chain) => Object.freeze(chain!.map((entry) => Object.freeze({
          scope: entry.scope,
          ids: Object.freeze([...entry.ids]),
        }))))
        : [];
      const freezeListenerChain = (chain: ReadonlyArray<{ scope: number; ids: number[] }>) => Object.freeze(chain.map((entry) => Object.freeze({
        scope: entry.scope,
        ids: Object.freeze([...entry.ids]),
      })));
      matches.push(Object.freeze({
        mode: "strict" as const,
        artifact,
        surface,
        instruction,
        verify,
        image,
        box: binding.box,
        formScope: Object.freeze({
          actionTarget: binding.actionTarget,
          formIndex: binding.formIndex,
          formCount: binding.formCount,
        }),
        task,
        sourceTask: binding.task,
        targets,
        targetOwners,
        targetOwnerListenerIds,
        surfaceListenerChain: freezeListenerChain(surfaceListenerChain),
        verifyListenerChain: freezeListenerChain(verifyListenerChain),
        targetListenerChains,
        targetBoxes: binding.surfaceMode === "widget" ? (binding.visualTargetBoxes ?? []).map((box) => Object.freeze(box)) : [],
      }));
    }
  }
  if (boundedVisualRealmSafe(page) && matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    diagnostics?.push(boundedVisualRejectionDetails("strict", "LISTENER_OR_SURFACE_AMBIGUITY", true, {
      boundedSurfaceCount: matches.length,
    }));
  }
  return null;
}
