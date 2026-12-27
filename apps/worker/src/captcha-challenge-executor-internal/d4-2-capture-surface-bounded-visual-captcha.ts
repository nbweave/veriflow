import type { Page, ElementHandle } from "playwright";
import { type CaptchaChallengeArtifact, type CaptchaBoundedVisualRejectionDetails, type CaptchaVisualDiagnosticCounts, createCaptchaBoundedVisualRejectionDetails as boundedVisualRejectionDetails, hasCompleteCaptchaInstructionTarget } from "@veriflow/shared";
import { BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR, BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR, VISUAL_REFERENCE_CAPTCHA_INSTRUCTION, TARGETLESS_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION, pngDimensions, captchaArtifactHash, sameCaptchaArtifact, timedOutCaptchaPages } from "./d0-0-fulfillment-captcha-contract-status";
import type { CaptchaHydrationFormScope, CaptureVisualRejection, BoundedVisualSurfaceProof } from "./d0-0-fulfillment-captcha-contract-status";
import { boundedVisualRealmSafe, trackedCaptchaClickListenerKeys, boundedCaptchaObservation, remainingCaptchaObservationMs, BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_CANDIDATE_SELECTOR, boundedVisualCaptchaTask, boundedVisualSurfaceProofs } from "./d1-0-image-captcha-topology-reason";
import type { CapturedBoundedVisualCaptcha } from "./d1-0-image-captcha-topology-reason";
import { acquireBoundedCaptchaHandles, boundedCaptchaDeadlineOperation, pngRegionHasVisualSignal, captchaHydrationFormState, FulfillmentCaptchaBrokerError, boundedVisualVerifySignature } from "./d2-0-fulfillment-captcha-hydration-authority";
import { CaptchaVisualBindingLostError } from "./d3-0-captcha-blocked-request-diagnostic";

export async function captureSurfaceBoundedVisualCaptcha(
  page: Page,
  deadlineAt: number,
  scope?: CaptchaHydrationFormScope,
  expectedArtifact?: CaptchaChallengeArtifact,
  diagnostics?: CaptchaBoundedVisualRejectionDetails[],
  captureRejection?: CaptureVisualRejection,
): Promise<CapturedBoundedVisualCaptcha | null> {
  if (expectedArtifact && !["visual_click_coordinates", "image_grid_click"].includes(expectedArtifact.artifactKind)) return null;
  const realmSafe = boundedVisualRealmSafe(page);
  const listenerAccess = trackedCaptchaClickListenerKeys.get(page);
  if (!listenerAccess) return null;
  const forms = scope
    ? [page.locator("form").nth(scope.formIndex)]
    : await boundedCaptchaObservation(page, () => page.locator("form").all(), remainingCaptchaObservationMs(page, deadlineAt));
  const matches: CapturedBoundedVisualCaptcha[] = [];
  for (const form of forms) {
    const readBinding = () => boundedCaptchaObservation(page, () => form.evaluate((formNode, input) => {
      const forms = Array.from(document.querySelectorAll("form"));
      const rejected = (
        rejection: CaptchaBoundedVisualRejectionDetails["rejection"],
        counts: CaptchaVisualDiagnosticCounts = {},
      ) => ({ kind: "rejected" as const, rejection, counts: { formCount: forms.length, ...counts } });
      if (!(formNode instanceof HTMLFormElement)) return rejected("FORM_SCOPE_INVALID");
      const rendered = (element: Element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0
          && rect.width > 0 && rect.height > 0;
      };
      const bounded = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return rendered(element) && rect.width >= 32 && rect.height >= 32 && rect.width <= 2_048 && rect.height <= 2_048;
      };
      const rawWidgets = Array.from(formNode.querySelectorAll(input.widgetSelector));
      const allWidgets = rawWidgets.filter((candidate) => !candidate.matches(input.instructionSelector) && bounded(candidate));
      const widgets = allWidgets.filter((candidate) => !allWidgets.some((other) => other !== candidate && other.contains(candidate)));
      const baseCounts = {
        rawWidgetCount: rawWidgets.length,
        boundedWidgetCount: allWidgets.length,
        outermostWidgetCount: widgets.length,
        boundedSurfaceCount: widgets.length,
      };
      if (widgets.length !== 1) return rejected("WIDGET_CARDINALITY", baseCounts);
      const authorityWidget = widgets[0]!;
      let widget = authorityWidget;
      const embeddedFrames = Array.from(widget.querySelectorAll("iframe,object,embed"));
      if (embeddedFrames.length > 0) return rejected("EMBEDDED_REALM", {
        ...baseCounts, embeddedFrameCount: embeddedFrames.length,
      });
      const visibleText = (element: Element) => (element instanceof HTMLInputElement ? element.value
        : element instanceof HTMLElement ? element.innerText : element.textContent ?? "").replace(/\s+/gu, " ").trim();
      const verifyCandidates = Array.from(widget.querySelectorAll("*")).filter((element) => rendered(element)
        && /^(?:verify|check|confirm)(?:\s+captcha)?$/iu.test(visibleText(element))
        && (element instanceof HTMLButtonElement && element.type === "button"
          || element instanceof HTMLInputElement && element.type === "button"
          || element instanceof HTMLElement && element.matches("div,span,[role='button']")
            && !element.closest("a,button,input,select,textarea,label,[contenteditable='true']")));
      const visibleVerify = verifyCandidates.filter((candidate) => !verifyCandidates.some((other) => other !== candidate && candidate.contains(other)));
      if (visibleVerify.length > 1) return rejected("VERIFY_CARDINALITY", { ...baseCounts, verifyCount: visibleVerify.length });
      const embeddedControls = Array.from(widget.querySelectorAll("input,select,textarea,button"));
      if (embeddedControls.some((element) => {
        if (visibleVerify.includes(element)) return false;
        const identity = `${element.getAttribute("name") ?? ""} ${element.id} ${element.textContent ?? ""}`;
        if (element instanceof HTMLInputElement && element.type === "hidden"
          && /(?:captcha|challenge)/iu.test(identity)) return false;
        return !(!rendered(element)
          && (element instanceof HTMLButtonElement && element.type === "button"
            || element instanceof HTMLInputElement && element.type === "button")
          && /(?:captcha|challenge|verify)/iu.test(identity));
      })) return rejected("CONTROL_TOPOLOGY", { ...baseCounts, embeddedClipAount: embeddedControls.length });
      const directTask = (element: Element) => Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? "")
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim();
      const boundedWidgetParts = rawWidgets.filter((candidate) => candidate !== widget
        && widget.contains(candidate) && bounded(candidate) && directTask(candidate).length === 0);
      const semanticInstructions = Array.from(formNode.querySelectorAll(input.instructionSelector));
      const allInstructions = Array.from(formNode.querySelectorAll(input.instructionCandidateSelector));
      const instructions = allInstructions.map((element) => ({
        element,
        semantic: element.matches(input.instructionSelector),
        task: visibleText(element),
      })).filter(({ element, semantic, task }) => {
        const identityTokens = `${element.id} ${element.getAttribute("class") ?? ""}`
          .toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean);
        const related = semantic
          ? widget.contains(element) || element.matches(input.widgetSelector)
          : element !== widget && widget.contains(element)
            && identityTokens.some((token) => ["instruction", "task", "prompt", "question", "text", "label", "title"].includes(token))
            && /\b(?:click|select|choose|mark|tap|pick|find|identify)\b/iu.test(task)
            && boundedWidgetParts.length >= 2;
        return rendered(element) && related
          && !element.matches("label,[contenteditable='true']")
          && !element.querySelector("input,textarea,select,[contenteditable='true']")
          && task.length >= 4 && task.length <= 256 && !/[\u0000]/u.test(task);
      });
      if (instructions.length !== 1) return rejected("INSTRUCTION_CARDINALITY", {
        ...baseCounts, instructionCount: instructions.length, embeddedClipAount: embeddedControls.length,
      });
      const action = new URL(formNode.getAttribute("action") || location.href, location.href);
      const rounded = (value: number) => Math.round(value * 100) / 100;
      const instruction = instructions[0]!;
      const allowedInlineVectorTags = new Set(["g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "title", "desc"]);
      const inlineVectorMarkupSafe = (element: SVGSVGElement) => {
        const descendants = Array.from(element.querySelectorAll("*"));
        return element.localName === "svg" && descendants.every((candidate) => allowedInlineVectorTags.has(candidate.localName)
          && Array.from(candidate.attributes).every((attribute) => !/^on/iu.test(attribute.name)
            && !/^(?:href|src|xlink:href)$/iu.test(attribute.name)
            && !/url\s*\(/iu.test(attribute.value)))
          && Array.from(element.attributes).every((attribute) => !/^on/iu.test(attribute.name)
            && !/^(?:href|src|xlink:href)$/iu.test(attribute.name)
            && !/url\s*\(/iu.test(attribute.value));
      };
      const visualCandidates = Array.from(widget.querySelectorAll("*")).filter((element) => {
        const inlineVector = element instanceof SVGSVGElement;
        const elementStyle = getComputedStyle(element);
        const backgroundRaster = /^url\((?:"[^"]+"|'[^']+'|[^()]+)\)$/u.test(elementStyle.backgroundImage);
        if (!rendered(element)
          || (!inlineVector && (element.textContent ?? "").replace(/\s+/gu, " ").trim().length > 2)) return false;
        for (let current: Element | null = element; current && widget.contains(current); current = current.parentElement) {
          const style = getComputedStyle(current);
          const roles = (current.getAttribute("role") ?? "").toLowerCase().split(/\s+/u);
          if (current.getAttribute("aria-hidden")?.toLowerCase() === "true"
            || roles.includes("presentation") || roles.includes("none")
            || style.display === "none" || style.visibility === "hidden" || style.contentVisibility === "hidden"
            || Number(style.opacity || "1") <= 0) return false;
        }
        if (!(element instanceof HTMLImageElement || element instanceof HTMLCanvasElement || inlineVector || backgroundRaster)) return false;
        if (element instanceof HTMLImageElement
          && (!element.complete || element.naturalWidth <= 0 || element.naturalHeight <= 0 || element.currentSrc.length === 0)) return false;
        if (inlineVector) {
          const descendants = Array.from(element.querySelectorAll("*"));
          if (element.ownerSVGElement !== null || !inlineVectorMarkupSafe(element)) return false;
          const paintedParts = descendants.filter((candidate) => candidate instanceof SVGGraphicsElement
            && !["svg", "g"].includes(candidate.localName)).filter((candidate) => {
            const tracker = (window as typeof window & Record<string, unknown>)[input.listenerAccess.apiRef] as ((
              token: string,
              operation: "svg-geometry",
              target: EventTarget,
            ) => null | {
              rect: { x: number; y: number; width: number; height: number };
              box: { x: number; y: number; width: number; height: number };
              transform: { a: number; b: number; c: number; d: number };
              length: number;
            }) | undefined;
            const nativeGeometry = typeof tracker === "function"
              ? tracker(input.listenerAccess.token, "svg-geometry", candidate)
              : null;
            if (!nativeGeometry) return false;
            const style = getComputedStyle(candidate);
            const candidateRect = nativeGeometry.rect;
            const vectorRect = element.getBoundingClientRect();
            const paintAlpha = (paint: string) => {
              if (paint === "none" || paint === "transparent" || /url\s*\(/iu.test(paint)) return 0;
              const probe = document.createElement("canvas");
              probe.width = 1;
              probe.height = 1;
              const context = probe.getContext("2d", { willReadFrequently: true });
              if (!context) return 0;
              context.clearRect(0, 0, 1, 1);
              context.fillStyle = "rgba(0, 0, 0, 0)";
              context.fillStyle = paint;
              context.fillRect(0, 0, 1, 1);
              return context.getImageData(0, 0, 1, 1).data[3]! / 255;
            };
            const strokeWidth = Number.parseFloat(style.strokeWidth);
            const screenTransform = nativeGeometry.transform;
            const minimumScreenScale = (() => {
              if (!screenTransform) return 0;
              const trace = screenTransform.a ** 2 + screenTransform.b ** 2 + screenTransform.c ** 2 + screenTransform.d ** 2;
              const determinant = screenTransform.a * screenTransform.d - screenTransform.b * screenTransform.c;
              return Math.sqrt(Math.max(0, (trace - Math.sqrt(Math.max(0, trace ** 2 - 4 * determinant ** 2))) / 2));
            })();
            const screenStrokeWidth = strokeWidth
              * (style.vectorEffect === "non-scaling-stroke" ? 1 : minimumScreenScale);
            const screenGeometryLength = nativeGeometry.length * minimumScreenScale;
            const strokeAlpha = paintAlpha(style.stroke) * Number(style.strokeOpacity || "1");
            const strokePainted = strokeAlpha > 0 && screenStrokeWidth >= .75
              && screenGeometryLength >= 2 && style.strokeDasharray === "none";
            const fullyInsideVector = candidateRect.x >= vectorRect.left && candidateRect.y >= vectorRect.top
              && candidateRect.x + candidateRect.width <= vectorRect.right
              && candidateRect.y + candidateRect.height <= vectorRect.bottom
              && candidateRect.width >= 2 && candidateRect.height >= 2;
            const paintedAncestorsVisible = (() => {
              let cumulativeAlpha = strokeAlpha;
              for (let current: Element | null = candidate; current; current = current.parentElement) {
                const currentStyle = getComputedStyle(current);
                cumulativeAlpha *= Number(currentStyle.opacity || "1");
                if (currentStyle.display === "none" || currentStyle.visibility === "hidden" || currentStyle.visibility === "collapse"
                  || currentStyle.contentVisibility === "hidden" || currentStyle.clipPath !== "none"
                  || currentStyle.maskImage !== "none" || currentStyle.filter !== "none"
                  || currentStyle.animationName !== "none"
                  || currentStyle.transitionDuration.split(",").some((duration) => Number.parseFloat(duration) > 0)) return false;
                if (current === document.documentElement) break;
              }
              return cumulativeAlpha >= .8;
            })();
            if (!strokePainted || !fullyInsideVector || !paintedAncestorsVisible) return false;
            return nativeGeometry.box.width > 0 && nativeGeometry.box.height > 0;
          });
          if (paintedParts.length === 0) return false;
        } else if (element instanceof HTMLImageElement || element instanceof HTMLCanvasElement) {
          const raster = document.createElement("canvas");
          raster.width = 16;
          raster.height = 16;
          try {
            const context = raster.getContext("2d", { willReadFrequently: true });
            if (!context) return false;
            context.drawImage(element, 0, 0, raster.width, raster.height);
            const pixels = context.getImageData(0, 0, raster.width, raster.height).data;
            if (!pixels.some((channel, index) => index % 4 === 3 && channel > 0)) return false;
          } catch {
            return false;
          }
        }
        const rect = element.getBoundingClientRect();
        if (rect.width < 12 || rect.height < 12 || rect.width > 1_024 || rect.height > 1_024) return false;
        return true;
      });
      const containsBox = (outer: DOMRect, inner: DOMRect) => inner.left >= outer.left && inner.top >= outer.top
        && inner.right <= outer.right && inner.bottom <= outer.bottom;
      const sameSize = (left: DOMRect, right: DOMRect) => Math.abs(left.width - right.width) <= Math.max(2, right.width * .05)
        && Math.abs(left.height - right.height) <= Math.max(2, right.height * .05);
      const visualSizeClusters = visualCandidates.map((seed) => visualCandidates.filter((candidate) =>
        sameSize(candidate.getBoundingClientRect(), seed.getBoundingClientRect())))
        .sort((left, right) => {
          const a = left[0]!.getBoundingClientRect();
          const b = right[0]!.getBoundingClientRect();
          return b.width * b.height - a.width * a.height;
        });
      const primaryVisualCluster = visualSizeClusters.find((cluster) => [3, 9, 16].includes(cluster.length)) ?? [];
      // The reveal marker may be a small checkbox whose absolutely positioned popup overflows it.
      // Bind one existing render container, never an arbitrary union that could include form fields.
      if (primaryVisualCluster.length > 0) {
        const renderSurfaces = Array.from(authorityWidget.querySelectorAll("*")).filter((candidate) => bounded(candidate)
          && candidate.contains(instruction.element)
          && visibleVerify.every((verify) => candidate.contains(verify) && containsBox(candidate.getBoundingClientRect(), verify.getBoundingClientRect()))
          && containsBox(candidate.getBoundingClientRect(), instruction.element.getBoundingClientRect())
          && primaryVisualCluster.every((visual) => candidate.contains(visual)
            && containsBox(candidate.getBoundingClientRect(), visual.getBoundingClientRect())));
        const innermost = renderSurfaces.filter((candidate) => !renderSurfaces.some((other) =>
          other !== candidate && candidate.contains(other)));
        if (innermost.length === 1) widget = innermost[0]!;
      }
      const rect = widget.getBoundingClientRect();
      const widgetRect = rect;
      // Largest refers to the area of one candidate, not the cardinality of its size group.
      const largestVisualCluster = visualSizeClusters[0] ?? [];
      const diagnosticCluster = primaryVisualCluster.length ? primaryVisualCluster : largestVisualCluster;
      const markedClusterAncestors = diagnosticCluster.length === 0 ? [] : allWidgets.filter((candidate) => candidate !== authorityWidget
        && authorityWidget.contains(candidate) && diagnosticCluster.every((visual) => candidate.contains(visual)));
      const completeContainers = diagnosticCluster.length === 0 ? [] : Array.from(authorityWidget.querySelectorAll("*"))
        .filter((candidate) => bounded(candidate) && candidate.contains(instruction.element)
          && containsBox(candidate.getBoundingClientRect(), instruction.element.getBoundingClientRect())
          && diagnosticCluster.every((visual) => candidate.contains(visual)
            && containsBox(candidate.getBoundingClientRect(), visual.getBoundingClientRect())));
      let clusterOwner = diagnosticCluster[0]?.parentElement ?? null;
      while (clusterOwner && !diagnosticCluster.every((visual) => clusterOwner!.contains(visual))) clusterOwner = clusterOwner.parentElement;
      const instructionParts = [instruction.element, ...Array.from(instruction.element.querySelectorAll("*"))].filter(rendered);
      const topologyCounts = {
        ...baseCounts,
        visualSurfaceWidthPx: Math.round(rect.width), visualSurfaceHeightPx: Math.round(rect.height),
        visualLargestClusterCount: largestVisualCluster.length,
        visualPrimaryClusterCount: primaryVisualCluster.length,
        visualLargestClusterWidthPx: Math.round(largestVisualCluster[0]?.getBoundingClientRect().width ?? 0),
        visualLargestClusterHeightPx: Math.round(largestVisualCluster[0]?.getBoundingClientRect().height ?? 0),
        visualMarkedCompleteContainerCount: completeContainers.filter((candidate) => candidate.matches(input.widgetSelector)).length,
        visualUnmarkedCompleteContainerCount: completeContainers.filter((candidate) => !candidate.matches(input.widgetSelector)).length,
        visualMarkedCommonAncestorCount: markedClusterAncestors.length,
        visualMarkedInstructionOutsideCount: markedClusterAncestors.filter((candidate) =>
          diagnosticCluster.every((visual) => containsBox(candidate.getBoundingClientRect(), visual.getBoundingClientRect()))
          && (!candidate.contains(instruction.element) || !containsBox(candidate.getBoundingClientRect(), instruction.element.getBoundingClientRect()))).length,
        visualMarkedGeometryRejectedCount: markedClusterAncestors.filter((candidate) => candidate.contains(instruction.element)
          && (!containsBox(candidate.getBoundingClientRect(), instruction.element.getBoundingClientRect())
            || !diagnosticCluster.every((visual) => containsBox(candidate.getBoundingClientRect(), visual.getBoundingClientRect())))).length,
        visualClusterOwnerContainsInstruction: clusterOwner?.contains(instruction.element) ? 1 : 0,
        visualInstructionSvgCount: instructionParts.filter((element) => element instanceof SVGSVGElement).length,
        visualInstructionGraphicCount: instructionParts.filter((element) => element.matches("img,canvas,svg")
          || getComputedStyle(element).backgroundImage !== "none").length,
        visualInstructionPseudoCount: instructionParts.reduce((count, element) => count + ["::before", "::after"].filter((pseudo) => {
          const style = getComputedStyle(element, pseudo);
          return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity || "1") > 0
            && (!["none", "normal", '\"\"', "''"].includes(style.content) || style.backgroundImage !== "none");
        }).length, 0),
        visualLargestClusterInViewportCount: largestVisualCluster.filter((visual) => {
          const box = visual.getBoundingClientRect();
          return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
        }).length,
      };
      const fullyBoundedVisualCandidates = visualCandidates.filter((element) => {
        const candidate = element.getBoundingClientRect();
        return widget.contains(element) && candidate.left >= widgetRect.left && candidate.top >= widgetRect.top
          && candidate.right <= widgetRect.right && candidate.bottom <= widgetRect.bottom;
      });
      const partiallyVisibleVisualCandidates = visualCandidates.filter((element) => {
        const candidate = element.getBoundingClientRect();
        if (!widget.contains(element) || fullyBoundedVisualCandidates.includes(element)) return false;
        const overlapWidth = Math.max(0, Math.min(candidate.right, widgetRect.right) - Math.max(candidate.left, widgetRect.left));
        const overlapHeight = Math.max(0, Math.min(candidate.bottom, widgetRect.bottom) - Math.max(candidate.top, widgetRect.top));
        return overlapWidth >= 12 && overlapHeight >= 12
          && overlapWidth * overlapHeight >= candidate.width * candidate.height * .25;
      });
      const visualRegions = [...fullyBoundedVisualCandidates, ...partiallyVisibleVisualCandidates];
      const leafVisualRegions = visualRegions.filter((candidate) => !visualRegions.some((other) => other !== candidate && candidate.contains(other)));
      const regionBoxes = leafVisualRegions.map((element) => {
        const candidate = element.getBoundingClientRect();
        return {
          element,
          kind: element instanceof SVGSVGElement ? "svg" as const
            : element instanceof HTMLImageElement ? "img" as const
              : element instanceof HTMLCanvasElement ? "canvas" as const : "background" as const,
          x: candidate.x,
          y: candidate.y,
          width: candidate.width,
          height: candidate.height,
          area: candidate.width * candidate.height,
        };
      });
      const regionsAreDisjoint = regionBoxes.every((candidate, index) => regionBoxes.slice(index + 1).every((other) =>
        candidate.x + candidate.width <= other.x || other.x + other.width <= candidate.x
        || candidate.y + candidate.height <= other.y || other.y + other.height <= candidate.y));
      const regionsAreExposed = regionBoxes.every((candidate) => {
        if (candidate.x < rect.left || candidate.y < rect.top
          || candidate.x + candidate.width > rect.right || candidate.y + candidate.height > rect.bottom) return false;
        const tracker = (window as typeof window & Record<string, unknown>)[input.listenerAccess.apiRef] as ((
          token: string,
          operation: "element-exposed",
          target: EventTarget,
          listener?: undefined,
          capture?: false,
          schedulerInput?: undefined,
          related?: Element,
        ) => boolean | null) | undefined;
        return typeof tracker === "function"
          && tracker(input.listenerAccess.token, "element-exposed", candidate.element, undefined, false, undefined, widget) === true;
      });
      const widgetHasNoPaintingPseudo = [authorityWidget, ...Array.from(authorityWidget.querySelectorAll("*"))].every((current) => {
        for (const pseudo of ["::before", "::after"] as const) {
          const style = getComputedStyle(current, pseudo);
          const content = style.content;
          const paintsBorder = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
            .some((width) => Number.parseFloat(width) > 0);
          const paintsOutline = Number.parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== "none";
          const paints = content !== "none" && style.display !== "none" && style.visibility !== "hidden"
            && Number(style.opacity || "1") > 0
            && (style.backgroundImage !== "none"
              || (style.backgroundColor !== "transparent" && style.backgroundColor !== "rgba(0, 0, 0, 0)")
              || style.boxShadow !== "none" || paintsBorder || paintsOutline || (content !== '""' && content !== "''"));
          if (paints) return false;
        }
        return true;
      });
      const regionsAreUncovered = regionBoxes.every((candidate) => !Array.from(authorityWidget.querySelectorAll("*")).some((other) => {
        const tracker = (window as typeof window & Record<string, unknown>)[input.listenerAccess.apiRef] as ((
          token: string,
          operation: "elements-related",
          target: EventTarget,
          listener: undefined,
          capture: false,
          schedulerInput: undefined,
          related: Element,
        ) => boolean | null) | undefined;
        const relationship = typeof tracker === "function"
          ? tracker(input.listenerAccess.token, "elements-related", candidate.element, undefined, false, undefined, other)
          : null;
        if (relationship === true) return false;
        if (relationship !== false) return true;
        const style = getComputedStyle(other);
        if (!rendered(other) || style.pointerEvents !== "none" || style.display === "none"
          || style.visibility === "hidden" || Number(style.opacity || "1") <= 0) return false;
        const backgroundIsOpaque = style.backgroundImage !== "none"
          || (style.backgroundColor !== "transparent" && style.backgroundColor !== "rgba(0, 0, 0, 0)");
        const paintsBorder = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
          .some((width) => Number.parseFloat(width) > 0);
        const paintsOutline = Number.parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== "none";
        const paintsContent = backgroundIsOpaque || style.boxShadow !== "none"
          || paintsBorder || paintsOutline || (other.textContent ?? "").trim().length > 0
          || other.matches("img,canvas,svg,video,iframe,object,embed");
        if (!paintsContent) return false;
        const otherRect = other.getBoundingClientRect();
        const overlapLeft = Math.max(candidate.x, otherRect.left);
        const overlapTop = Math.max(candidate.y, otherRect.top);
        const overlapRight = Math.min(candidate.x + candidate.width, otherRect.right);
        const overlapBottom = Math.min(candidate.y + candidate.height, otherRect.bottom);
        return overlapRight - overlapLeft > 1 && overlapBottom - overlapTop > 1;
      }));
      const choiceCluster = regionBoxes.map((seed) => regionBoxes.filter((candidate) =>
        Math.abs(candidate.width - seed.width) <= Math.max(2, seed.width * .05)
        && Math.abs(candidate.height - seed.height) <= Math.max(2, seed.height * .05)))
        .filter((cluster) => {
          if (cluster.length === 3) return true;
          if (![9, 16].includes(cluster.length)) return false;
          const side = Math.sqrt(cluster.length);
          const columns = new Set(cluster.map((box) => Math.round(box.x)));
          const rows = new Set(cluster.map((box) => Math.round(box.y)));
          const cells = new Set(cluster.map((box) => `${Math.round(box.x)}:${Math.round(box.y)}`));
          return columns.size === side && rows.size === side && cells.size === cluster.length;
        })
        .sort((left, right) => right[0]!.area - left[0]!.area || right.length - left.length)[0] ?? [];
      const choiceSet = new Set(choiceCluster.map((entry) => entry.element));
      const minimumChoiceX = Math.min(...choiceCluster.map((entry) => entry.x));
      const minimumChoiceY = Math.min(...choiceCluster.map((entry) => entry.y));
      const belongsToInstructionHeader = (candidate: typeof regionBoxes[number]) => {
        if (instruction.element.contains(candidate.element)) return true;
        // Some widgets put the visual reference beside the instruction, not inside its text node.
        // Require their own complete header within the selected popup, never an arbitrary root image.
        for (let header = instruction.element.parentElement; header && header !== widget; header = header.parentElement) {
          if (!widget.contains(header)) break;
          if (!header.contains(candidate.element)) continue;
          const headerRect = header.getBoundingClientRect();
          return rendered(header) && containsBox(widgetRect, headerRect)
            && containsBox(headerRect, instruction.element.getBoundingClientRect())
            && containsBox(headerRect, candidate.element.getBoundingClientRect())
            && (headerRect.bottom <= minimumChoiceY || headerRect.right <= minimumChoiceX)
            && regionBoxes.filter((region) => header!.contains(region.element)).length === 1;
        }
        return false;
      };
      const referenceCandidates = choiceCluster.length === 0 ? [] : regionBoxes.filter((candidate) => !choiceSet.has(candidate.element)
        && (choiceCluster.length === 3 && regionBoxes.length === 4 || belongsToInstructionHeader(candidate))
        && candidate.area <= Math.min(...choiceCluster.map((entry) => entry.area)) * .65
        && (candidate.x + candidate.width <= minimumChoiceX || candidate.y + candidate.height <= minimumChoiceY));
      const animationAffectsWidget = document.getAnimations().some((animation) => {
        const target = animation.effect instanceof KeyframeEffect ? animation.effect.target : null;
        return target instanceof Element && (target === authorityWidget || target.contains(authorityWidget) || authorityWidget.contains(target));
      });
      const relativeBox = (box: { x: number; y: number; width: number; height: number }) => ({
        x: rounded(box.x - rect.x), y: rounded(box.y - rect.y), width: rounded(box.width), height: rounded(box.height),
      });
      const orderedChoiceCluster = [...choiceCluster].sort((left, right) => left.y - right.y || left.x - right.x);
      const choicesProven = choiceCluster.length > 0 && regionsAreDisjoint && regionsAreExposed
        && widgetHasNoPaintingPseudo && regionsAreUncovered && !animationAffectsWidget;
      const choiceProof = choicesProven ? {
        choices: orderedChoiceCluster.map(relativeBox),
        choiceIndices: orderedChoiceCluster.map((choice) => Array.from(widget.querySelectorAll("*")).indexOf(choice.element)),
      } : null;
      const visualProofFailure: CaptchaBoundedVisualRejectionDetails["visualProofFailure"] | null =
        choiceCluster.length === 0 ? "CHOICE_GEOMETRY"
          : referenceCandidates.length !== 1 ? "REFERENCE_CARDINALITY"
            : !regionsAreDisjoint ? "REGIONS_OVERLAP"
              : !regionsAreExposed ? "REGIONS_NOT_EXPOSED"
                : !widgetHasNoPaintingPseudo ? "PAINTING_PSEUDO_ELEMENT"
                  : !regionsAreUncovered ? "REGIONS_COVERED"
                    : animationAffectsWidget ? "ANIMATION_ACTIVE" : null;
      const visualReferenceProof = visualProofFailure === null
        ? {
            reference: relativeBox(referenceCandidates[0]!),
            referenceKind: referenceCandidates[0]!.kind,
            referenceIndex: Array.from(widget.querySelectorAll("*")).indexOf(referenceCandidates[0]!.element),
            choices: orderedChoiceCluster.map(relativeBox),
            choiceIndices: orderedChoiceCluster.map((choice) => Array.from(widget.querySelectorAll("*")).indexOf(choice.element)),
          }
        : null;
      return {
        kind: "accepted" as const,
        formIndex: forms.indexOf(formNode),
        formCount: forms.length,
        actionTarget: `${action.origin}${action.pathname}`,
        widgetIndex: rawWidgets.indexOf(widget),
        authorityWidgetIndex: rawWidgets.indexOf(authorityWidget),
        surfaceDescendantIndex: widget === authorityWidget ? -1 : Array.from(authorityWidget.querySelectorAll("*")).indexOf(widget),
        surfaceNeedsScroll: rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight,
        surfaceFitsViewport: rect.width <= innerWidth && rect.height <= innerHeight,
        widgetCount: rawWidgets.length,
        instructionMode: instruction.semantic ? "semantic" as const : "direct" as const,
        recoveredCaption: !instruction.semantic && instruction.task !== directTask(instruction.element),
        instructionIndex: instruction.semantic
          ? semanticInstructions.indexOf(instruction.element)
          : allInstructions.indexOf(instruction.element),
        instructionLocatorIndex: allInstructions.indexOf(instruction.element),
        instructionCount: instructions.length,
        visualTargetCount: leafVisualRegions.length,
        visualRasterCandidateCount: visualCandidates.filter((element) => !(element instanceof SVGSVGElement)).length,
        visualVectorCandidateCount: visualCandidates.filter((element) => element instanceof SVGSVGElement).length,
        visualFullyBoundedCount: fullyBoundedVisualCandidates.length,
        visualPartiallyVisibleCount: partiallyVisibleVisualCandidates.length,
        visualChoiceCount: choiceCluster.length,
        visualReferenceCount: referenceCandidates.length,
        visualMinWidthPx: regionBoxes.length ? Math.round(Math.min(...regionBoxes.map((box) => box.width))) : 0,
        visualMaxWidthPx: regionBoxes.length ? Math.round(Math.max(...regionBoxes.map((box) => box.width))) : 0,
        visualMinHeightPx: regionBoxes.length ? Math.round(Math.min(...regionBoxes.map((box) => box.height))) : 0,
        visualMaxHeightPx: regionBoxes.length ? Math.round(Math.max(...regionBoxes.map((box) => box.height))) : 0,
        visualProofFailure,
        topologyCounts,
        task: instruction.task,
        visualReferenceProof,
        choiceProof,
        verifyIndex: visibleVerify.length === 1 ? Array.from(widget.querySelectorAll("*")).indexOf(visibleVerify[0]!) : -1,
        verifyLabel: visibleVerify.length === 1 ? visibleText(visibleVerify[0]!) : null,
        verifyBox: visibleVerify.length === 1 ? relativeBox(visibleVerify[0]!.getBoundingClientRect()) : null,
        tag: widget.tagName.toLowerCase(),
        box: { x: rounded(rect.x), y: rounded(rect.y), width: rounded(rect.width), height: rounded(rect.height) },
      };
    }, {
      widgetSelector: BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR,
      instructionSelector: BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR,
      instructionCandidateSelector: BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_CANDIDATE_SELECTOR,
      listenerAccess,
    }), remainingCaptchaObservationMs(page, deadlineAt));
    const observedBinding = await readBinding();
    if (!observedBinding) continue;
    if (observedBinding.kind === "rejected") {
      diagnostics?.push(boundedVisualRejectionDetails("surface", observedBinding.rejection, realmSafe, observedBinding.counts));
      continue;
    }
    let binding = observedBinding;
    if (binding.formIndex < 0 || binding.authorityWidgetIndex < 0 || binding.widgetIndex < 0 && binding.surfaceDescendantIndex < 0
      || binding.instructionIndex < 0 || binding.instructionLocatorIndex < 0) {
      diagnostics?.push(boundedVisualRejectionDetails("surface", "FORM_SCOPE_INVALID", realmSafe, {
        formCount: binding.formCount, rawWidgetCount: binding.widgetCount,
      }));
      continue;
    }
    if (scope && (binding.formIndex !== scope.formIndex || binding.formCount !== scope.formCount || binding.actionTarget !== scope.actionTarget)) {
      diagnostics?.push(boundedVisualRejectionDetails("surface", "FORM_SCOPE_INVALID", realmSafe, {
        formCount: binding.formCount, rawWidgetCount: binding.widgetCount,
      }));
      continue;
    }
    const locateSurface = (value: { authorityWidgetIndex: number; surfaceDescendantIndex: number }) => {
      const root = form.locator(BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR).nth(value.authorityWidgetIndex);
      return value.surfaceDescendantIndex < 0 ? root : root.locator("*").nth(value.surfaceDescendantIndex);
    };
    const handlesStillBound = (surfaceHandle: ElementHandle<Element>, rootHandle: ElementHandle<Element>) =>
      boundedCaptchaObservation(page, () => surfaceHandle.evaluate((surface, input) => {
        const forms = Array.from(document.querySelectorAll("form"));
        const root = forms[input.formIndex]?.querySelectorAll(input.widgetSelector)[input.rootIndex];
        const currentSurface = input.surfaceIndex < 0 ? root : root?.querySelectorAll("*")[input.surfaceIndex];
        return forms.length === input.formCount && surface.isConnected && root === input.root
          && root.contains(surface) && currentSurface === surface;
      }, {
        root: rootHandle, formIndex: binding.formIndex, formCount: binding.formCount,
        rootIndex: binding.authorityWidgetIndex, surfaceIndex: binding.surfaceDescendantIndex,
        widgetSelector: BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR,
      }), remainingCaptchaObservationMs(page, deadlineAt));
    let scrollHandles: Array<ElementHandle<Element> | null> = [];
    let scrollProofRetained = false;
    try {
      if (binding.surfaceNeedsScroll) {
        if (!binding.surfaceFitsViewport) continue;
        const root = form.locator(BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR).nth(binding.authorityWidgetIndex);
        const [surfaceHandle, rootHandle] = scrollHandles = await acquireBoundedCaptchaHandles(page, [locateSurface(binding), root], deadlineAt);
        if (!surfaceHandle || !rootHandle) throw new CaptchaVisualBindingLostError();
        await boundedCaptchaDeadlineOperation(page, deadlineAt,
          (windowMs) => surfaceHandle.scrollIntoViewIfNeeded({ timeout: Math.min(5_000, windowMs) }));
        const refreshed = await readBinding();
        if (!refreshed || refreshed.kind !== "accepted" || refreshed.surfaceNeedsScroll
          || refreshed.authorityWidgetIndex < 0 || refreshed.formIndex !== binding.formIndex
          || refreshed.formCount !== binding.formCount || refreshed.actionTarget !== binding.actionTarget) {
          throw new CaptchaVisualBindingLostError();
        }
        const sameNodes = await boundedCaptchaObservation(page, () => Promise.all([
          locateSurface(refreshed).evaluate((node, expected) => node === expected, surfaceHandle),
          form.locator(BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR).nth(refreshed.authorityWidgetIndex)
            .evaluate((node, expected) => node === expected.root && node.contains(expected.surface), { root: rootHandle, surface: surfaceHandle }),
        ]), remainingCaptchaObservationMs(page, deadlineAt));
        if (sameNodes.some((same) => !same)) throw new CaptchaVisualBindingLostError();
        binding = refreshed;
      }
      const surface = locateSurface(binding);
      let image: Buffer | undefined;
      let visualReferenceProven = false;
      let visualProofFailure: CaptchaBoundedVisualRejectionDetails["visualProofFailure"] | null = binding.visualProofFailure;
      if (binding.visualReferenceProof !== null && binding.visualReferenceProof.referenceIndex >= 0) {
        const [nativeSurfaceBox, nativeReferenceBox, nativeChoiceBoxes] = await Promise.all([
          surface.boundingBox(),
          surface.locator("*").nth(binding.visualReferenceProof.referenceIndex).boundingBox(),
          Promise.all(binding.visualReferenceProof.choiceIndices.map((index) => surface.locator("*").nth(index).boundingBox())),
        ]);
        const nativeReference = nativeSurfaceBox && nativeReferenceBox ? {
          x: nativeReferenceBox.x - nativeSurfaceBox.x,
          y: nativeReferenceBox.y - nativeSurfaceBox.y,
          width: nativeReferenceBox.width,
          height: nativeReferenceBox.height,
        } : null;
        const domReference = binding.visualReferenceProof.reference;
        const boxesMatch = (
          nativeBox: Readonly<{ x: number; y: number; width: number; height: number }> | null,
          domBox: Readonly<{ x: number; y: number; width: number; height: number }>,
        ) => nativeBox !== null
          && Math.abs(nativeBox.x - domBox.x) <= .5 && Math.abs(nativeBox.y - domBox.y) <= .5
          && Math.abs(nativeBox.width - domBox.width) <= .5 && Math.abs(nativeBox.height - domBox.height) <= .5;
        const nativeChoices = nativeSurfaceBox ? nativeChoiceBoxes.map((box) => box ? ({
          x: box.x - nativeSurfaceBox.x,
          y: box.y - nativeSurfaceBox.y,
          width: box.width,
          height: box.height,
        }) : null) : [];
        const nativeGeometryBound = boxesMatch(nativeSurfaceBox, binding.box) && boxesMatch(nativeReference, domReference)
          && nativeChoices.length === binding.visualReferenceProof.choices.length
          && nativeChoices.every((box, index) => boxesMatch(box, binding.visualReferenceProof!.choices[index]!));
        image = await boundedCaptchaDeadlineOperation(
          page,
          deadlineAt,
          (windowMs) => surface.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(5_000, windowMs) }),
        );
        visualReferenceProven = nativeGeometryBound && pngRegionHasVisualSignal(
          image,
          nativeReference!,
          binding.visualReferenceProof.referenceKind === "img" || binding.visualReferenceProof.referenceKind === "background",
        );
        if (!visualReferenceProven) visualProofFailure = nativeGeometryBound ? "REFERENCE_PIXELS_EMPTY" : "NATIVE_GEOMETRY_MISMATCH";
      }
      const task = boundedVisualCaptchaTask(binding.task, visualReferenceProven);
      if (!task) {
        const normalizedTask = binding.task.normalize("NFKC").replace(/\s+/gu, " ").trim();
        const relationalInstruction = VISUAL_REFERENCE_CAPTCHA_INSTRUCTION.test(normalizedTask)
          || TARGETLESS_VISUAL_REFERENCE_CAPTCHA_INSTRUCTION.test(normalizedTask);
        const diagnostic = scope
          ? boundedVisualRejectionDetails(
              "surface",
              relationalInstruction
                ? binding.visualTargetCount === 4 || binding.visualChoiceCount >= 9 ? "VISUAL_REFERENCE_UNPROVEN" : "VISUAL_TARGET_CARDINALITY"
                : "INSTRUCTION_TARGET_UNRESOLVED",
              realmSafe,
              {
                ...binding.topologyCounts,
                formCount: binding.formCount,
                rawWidgetCount: binding.widgetCount,
                boundedSurfaceCount: 1,
                visualTargetCount: binding.visualTargetCount,
                visualRasterCandidateCount: binding.visualRasterCandidateCount,
                visualVectorCandidateCount: binding.visualVectorCandidateCount,
                visualFullyBoundedCount: binding.visualFullyBoundedCount,
                visualPartiallyVisibleCount: binding.visualPartiallyVisibleCount,
                visualChoiceCount: binding.visualChoiceCount,
                visualReferenceCount: binding.visualReferenceCount,
                visualMinWidthPx: binding.visualMinWidthPx,
                visualMaxWidthPx: binding.visualMaxWidthPx,
                visualMinHeightPx: binding.visualMinHeightPx,
                visualMaxHeightPx: binding.visualMaxHeightPx,
                instructionCount: binding.instructionCount,
              },
              visualProofFailure ?? undefined,
            )
          : undefined;
        if (diagnostic) diagnostics?.push(diagnostic);
        if (captureRejection && diagnostic && scope && !binding.surfaceNeedsScroll
          && [3, 9, 16].includes(binding.visualChoiceCount)) {
          await captureRejection(async () => {
            if (!boundedVisualRealmSafe(page) || await captchaHydrationFormState(page, scope, deadlineAt) !== "BOUND_EMPTY") return;
            const handles = scrollHandles.length > 0 ? scrollHandles : await acquireBoundedCaptchaHandles(page,
              [surface, form.locator(BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR).nth(binding.authorityWidgetIndex)], deadlineAt);
            const [handle, rootHandle] = handles;
            try {
              if (!handle || !rootHandle || !await handlesStillBound(handle, rootHandle)) return;
              const before = await readBinding();
              if (JSON.stringify(before) !== JSON.stringify(binding)) return;
              const screenshot = await boundedCaptchaDeadlineOperation(page, deadlineAt,
                (windowMs) => handle.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(1_000, windowMs) }));
              const after = await readBinding();
              if (JSON.stringify(after) !== JSON.stringify(binding) || !boundedVisualRealmSafe(page)
                || await captchaHydrationFormState(page, scope, deadlineAt) !== "BOUND_EMPTY") return;
              const sameSurface = await handlesStillBound(handle, rootHandle);
              const dimensions = pngDimensions(screenshot);
              if (!sameSurface || !dimensions || Math.abs(dimensions.width - binding.box.width) > 1
                || Math.abs(dimensions.height - binding.box.height) > 1) return;
              return {
                image: screenshot, ...dimensions, diagnostic,
                bindingHash: captchaArtifactHash(JSON.stringify(binding)),
                taskTextHash: captchaArtifactHash(binding.task),
              };
            } finally {
              if (handles !== scrollHandles) await Promise.all(handles.map((handle) => handle?.dispose().catch(() => undefined)));
            }
          });
        }
        throw new FulfillmentCaptchaBrokerError(
          "UNSUPPORTED",
          "NOT_DISPATCHED",
          undefined,
          "CAPTCHA_INSTRUCTION_INCOMPLETE",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          diagnostic,
        );
      }
      const textualGrid = hasCompleteCaptchaInstructionTarget(binding.task)
        && (binding.recoveredCaption || binding.visualChoiceCount >= 9
          || /\b(?:images|pictures|photos|photographs|tiles|objects|options|items)\b/iu.test(binding.task));
      // Textual grids and visual-reference puzzles have different provider contracts.
      // A complete caption alone must never enable unrestricted surface coordinates.
      if (textualGrid && (!binding.choiceProof || ![9, 16].includes(binding.visualChoiceCount)
        || binding.verifyIndex < 0 || !binding.verifyBox)) {
        diagnostics?.push(boundedVisualRejectionDetails("surface", binding.verifyIndex < 0 ? "VERIFY_CARDINALITY" : "VISUAL_TARGET_CARDINALITY", realmSafe, {
          ...binding.topologyCounts, visualChoiceCount: binding.visualChoiceCount, verifyCount: binding.verifyIndex < 0 ? 0 : 1,
        }));
        continue;
      }
      if (!textualGrid && binding.verifyIndex >= 0) continue;
      const choices = textualGrid ? binding.choiceProof : binding.visualReferenceProof;
      const verify = textualGrid ? surface.locator("*").nth(binding.verifyIndex) : null;
      const verifySignature = verify ? await boundedVisualVerifySignature(page, verify, deadlineAt) : undefined;
      if (verify && !verifySignature) continue;
      let grid: CapturedBoundedVisualCaptcha["grid"];
      if (textualGrid && choices) {
        image ??= await boundedCaptchaDeadlineOperation(page, deadlineAt,
          (windowMs) => surface.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(5_000, windowMs) }));
        const nativeBoxes = await Promise.all(choices.choiceIndices.map((index) => surface.locator("*").nth(index).boundingBox()));
        if (nativeBoxes.some((box, index) => !box
          || Math.abs(box.x - binding.box.x - choices.choices[index]!.x) > .5
          || Math.abs(box.y - binding.box.y - choices.choices[index]!.y) > .5
          || Math.abs(box.width - choices.choices[index]!.width) > .5
          || Math.abs(box.height - choices.choices[index]!.height) > .5)) continue;
        const boxes = nativeBoxes as Array<NonNullable<typeof nativeBoxes[number]>>;
        const x = Math.min(...boxes.map((box) => box.x));
        const y = Math.min(...boxes.map((box) => box.y));
        const width = Math.max(...boxes.map((box) => box.x + box.width)) - x;
        const height = Math.max(...boxes.map((box) => box.y + box.height)) - y;
        const side = Math.sqrt(boxes.length);
        // Provider cell indices refer to equal row/column partitions of this exact crop.
        const regularGrid = boxes.every((box, index) => {
          const column = index % side;
          const row = Math.floor(index / side);
          const cellWidth = width / side;
          const cellHeight = height / side;
          return box.width >= cellWidth * .9 && box.height >= cellHeight * .9
            && Math.abs(box.x + box.width / 2 - (x + (column + .5) * cellWidth)) <= Math.max(2, cellWidth * .05)
            && Math.abs(box.y + box.height / 2 - (y + (row + .5) * cellHeight)) <= Math.max(2, cellHeight * .05);
        });
        if (!regularGrid) {
          diagnostics?.push(boundedVisualRejectionDetails("surface", "VISUAL_TARGET_CARDINALITY", realmSafe,
            { ...binding.topologyCounts, visualChoiceCount: binding.visualChoiceCount }, "CHOICE_GEOMETRY"));
          continue;
        }
        const gridImage = await boundedCaptchaDeadlineOperation(page, deadlineAt,
          (windowMs) => page.screenshot({ type: "png", scale: "css", caret: "initial", clip: { x, y, width, height }, timeout: Math.min(5_000, windowMs) }));
        const afterGridImage = await boundedCaptchaDeadlineOperation(page, deadlineAt,
          (windowMs) => surface.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(5_000, windowMs) }));
        if (!image.equals(afterGridImage)) continue;
        grid = Object.freeze({ size: binding.visualChoiceCount === 9 ? "3x3" : "4x4", image: gridImage });
        if (JSON.stringify(await readBinding()) !== JSON.stringify(binding)) continue;
      }
      const taskTextHash = captchaArtifactHash(task);
      const sourceTaskTextHash = task === binding.task ? undefined : captchaArtifactHash(binding.task);
      const bindingHash = captchaArtifactHash(JSON.stringify({
        mode: "surface",
        formIndex: binding.formIndex,
        formCount: binding.formCount,
        actionTarget: binding.actionTarget,
        widgetIndex: binding.widgetIndex,
        ...(binding.widgetIndex < 0 ? { surfaceDescendantIndex: binding.surfaceDescendantIndex } : {}),
        ...(binding.authorityWidgetIndex === binding.widgetIndex ? {} : { authorityWidgetIndex: binding.authorityWidgetIndex }),
        widgetCount: binding.widgetCount,
        instructionIndex: binding.instructionIndex,
        instructionCount: binding.instructionCount,
        tag: binding.tag,
        box: binding.box,
        task: taskTextHash,
        ...(grid ? { grid: grid.size, choiceProof: binding.choiceProof, verifyIndex: binding.verifyIndex,
          verifyBox: binding.verifyBox, verifySignature } : {}),
        ...(sourceTaskTextHash ? { sourceTask: sourceTaskTextHash, visualReferenceProof: binding.visualReferenceProof } : {}),
        ...(binding.instructionMode === "direct" ? { instructionMode: "direct" } : {}),
      }));
      if (expectedArtifact?.bindingHash && expectedArtifact.bindingHash !== bindingHash) continue;
      const mutationScope = form.locator(BOUNDED_VISUAL_CAPTCHA_WIDGET_SELECTOR).nth(binding.authorityWidgetIndex);
      const pageProofs = boundedVisualSurfaceProofs.get(page) ?? new Map<string, BoundedVisualSurfaceProof>();
      const priorProof = pageProofs.get(bindingHash);
      if (priorProof) {
        const sameNodes = await boundedCaptchaObservation(page, () => Promise.all([
          surface.evaluate((node, expected) => node === expected, priorProof.surface),
          mutationScope.evaluate((node, expected) => node === expected, priorProof.mutationScope),
        ]), remainingCaptchaObservationMs(page, deadlineAt)).catch(() => [false]);
        if (sameNodes.some((same) => !same)) continue;
      } else {
        const [surfaceHandle, mutationScopeHandle] = scrollHandles.length > 0
          ? scrollHandles
          : await acquireBoundedCaptchaHandles(page, [surface, mutationScope], deadlineAt);
        if (!surfaceHandle || !mutationScopeHandle) {
          await Promise.all([surfaceHandle, mutationScopeHandle].map((handle) => handle?.dispose().catch(() => undefined)));
          continue;
        }
        pageProofs.set(bindingHash, { surface: surfaceHandle, mutationScope: mutationScopeHandle });
        boundedVisualSurfaceProofs.set(page, pageProofs);
        scrollProofRetained = scrollHandles.length > 0;
      }
      image ??= await boundedCaptchaDeadlineOperation(
        page,
        deadlineAt,
        (windowMs) => surface.screenshot({ type: "png", scale: "css", caret: "initial", timeout: Math.min(5_000, windowMs) }),
      );
      const dimensions = pngDimensions(image);
      if (!dimensions) continue;
      const artifact: CaptchaChallengeArtifact = Object.freeze({
        schemaVersion: "captcha-challenge-artifact/v1",
        artifactKind: grid ? "image_grid_click" : "visual_click_coordinates",
        bindingHash,
        snapshot: Object.freeze({
          schemaVersion: "captcha-challenge-snapshot/v1",
          challengeHash: grid ? captchaArtifactHash(image, grid.image, bindingHash) : captchaArtifactHash(image, bindingHash),
          realm: "main",
          ...(grid ? { render: "grid" as const, imageCount: choices!.choices.length,
            rows: grid.size === "3x3" ? 3 : 4, columns: grid.size === "3x3" ? 3 : 4 }
            : { render: "coordinates" as const, imageCount: 1, width: dimensions.width, height: dimensions.height }),
          taskTextHash,
        }),
      });
      if (expectedArtifact && !sameCaptchaArtifact(expectedArtifact, artifact)) continue;
      matches.push(Object.freeze({
        mode: "surface" as const,
        artifact,
        surface,
        ...(binding.authorityWidgetIndex === binding.widgetIndex ? {} : {
          mutationScope,
        }),
        instruction: binding.instructionMode === "semantic"
          ? form.locator(BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_SELECTOR).nth(binding.instructionIndex)
          : form.locator(BOUNDED_VISUAL_CAPTCHA_INSTRUCTION_CANDIDATE_SELECTOR).nth(binding.instructionLocatorIndex),
        verify,
        ...(grid ? { grid, verifyBox: binding.verifyBox!, verifySignature: verifySignature! } : {}),
        image,
        box: binding.box,
        formScope: Object.freeze({
          actionTarget: binding.actionTarget,
          formIndex: binding.formIndex,
          formCount: binding.formCount,
        }),
        task,
        sourceTask: binding.task,
        targets: choices?.choiceIndices.map((index) => surface.locator("*").nth(index)) ?? [],
        targetOwners: [],
        targetOwnerListenerIds: [],
        surfaceListenerChain: [],
        verifyListenerChain: [],
        targetListenerChains: [],
        targetBoxes: choices?.choices ?? [],
      }));
    } finally {
      try {
        const [surfaceHandle, rootHandle] = scrollHandles;
        if (surfaceHandle && rootHandle && !timedOutCaptchaPages.has(page)) {
          // Native scroll events can run during screenshot capture, after the first recheck.
          const stillBound = await handlesStillBound(surfaceHandle, rootHandle);
          if (!stillBound) throw new CaptchaVisualBindingLostError();
        }
      } finally {
        if (!scrollProofRetained) await Promise.all(scrollHandles.map((handle) => handle?.dispose().catch(() => undefined)));
      }
    }
  }
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    diagnostics?.push(boundedVisualRejectionDetails("surface", "LISTENER_OR_SURFACE_AMBIGUITY", realmSafe, {
      boundedSurfaceCount: matches.length,
    }));
  }
  return null;
}
