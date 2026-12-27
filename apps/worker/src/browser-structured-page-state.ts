import { createHash } from "node:crypto";
import {
  computeStructuredPageStateHashes,
  MAILBOX_MAGIC_LINK_NAVIGATION_PATH,
  MAILBOX_MAGIC_LINK_RESULT_PATH,
  MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY,
  mailboxMagicLinkVerificationIdentity,
  parseCanonicalStructuredPageState,
  toSafeAccessibleName,
  type BrowserExecutionCommand,
  type EvidenceRef,
  type Hash,
  type NavigationPathClass,
  type StructuredPageState
} from "@veriflow/shared";
import {
  inspectFulfillmentCaptchaContractSnapshot,
  type FulfillmentCaptchaContractInspection,
  type FulfillmentCaptchaContractReason,
  type FulfillmentCaptchaKind,
} from "./captcha-challenge-executor";

type BrowserPage = Readonly<{
  url(): string;
  evaluate<T>(pageFunction: () => T): Promise<T>;
}>;

type RawControl = Readonly<{
  tag: string;
  type: string;
  role: string;
  autocomplete: string;
  name: string;
  label: string;
  required: boolean;
  disabled: boolean;
  checked: boolean | null;
  readonly: boolean;
  hasValue: boolean;
  clientStep?: boolean;
  /** A checkbox that is itself not visible and is operated through its one visible label (a styled checkbox). */
  labelOperated?: boolean;
  options?: Array<{ label: string; value: string }>;
  validity: Readonly<{
    valueMissing: boolean;
    typeMismatch: boolean;
    patternMismatch: boolean;
    tooShort: boolean;
    tooLong: boolean;
    badInput: boolean;
    customError: boolean;
    valid: boolean;
  }> | null;
  aria: Readonly<{ checked?: string | null; expanded?: string | null; pressed?: string | null; selected?: string | null; invalid?: string | null }>;
}>;

type RawPageState = Readonly<{
  frameworkHints: string[];
  dialogs: Array<{ role: string; label: string }>;
  forms: Array<{ method: string; action: string; controls: RawControl[] }>;
  looseControls: RawControl[];
  links: Array<{ href: string; label: string }>;
  captchaPresent: boolean;
  captchaExactMarker?: boolean;
  captchaExactMarkerVisible?: boolean;
  captchaProviderScript?: boolean;
  captchaVisibleGenericMarker?: boolean;
  captchaResponses?: Readonly<{ recaptcha: boolean; hcaptcha: boolean; turnstile: boolean }>;
  captchaDetection?: "SUPPORTED_CONTRACT" | "AMBIGUOUS_CONTRACT" | "INCOMPLETE_CONTRACT" | "VISIBLE_UNSUPPORTED";
  captchaDetectionReason?: FulfillmentCaptchaContractReason;
}>;

const MAX_SURFACES = 16;
const MAX_CONTROLS = 96;
const MAX_ACTIONS = 64;
const MAX_EVIDENCE = 256;

export class WorkerStructuredPageStateContractError extends Error {
  constructor(cause?: unknown) { super("WORKER_STRUCTURED_PAGE_STATE_CONTRACT_INVALID", { cause }); }
}

/** Extracts the canonical planner input without exporting values, cookies,
 * HTML, storage, response bodies, or credentials from the browser context. */
export async function extractWorkerStructuredPageState(
  browserPage: BrowserPage,
  command: BrowserExecutionCommand,
  capturedAt: string
): Promise<StructuredPageState> {
  const currentUrl = safeCurrentUrl(browserPage.url(), command.target.canonicalOrigin);
  const raw = await browserPage.evaluate<RawPageState>(() => {
    const boundedText = (value: string | null | undefined) => [...(value ?? "").replace(/\s+/gu, " ").trim()].slice(0, 256).join("");
    const visible = (node: Element) => {
      const element = node as HTMLElement;
      const style = getComputedStyle(element);
      return !element.hidden && element.getAttribute("aria-hidden") !== "true" && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && element.getClientRects().length > 0;
    };
    const control = (node: Element): RawControl => {
      const element = node as HTMLElement & {
        type?: string;
        name?: string;
        autocomplete?: string;
        required?: boolean;
        disabled?: boolean;
        checked?: boolean;
        readOnly?: boolean;
        labels?: NodeListOf<HTMLLabelElement>;
      };
      const label = [element.getAttribute("aria-label"), element.labels?.[0]?.textContent, element.getAttribute("placeholder"), element.getAttribute("title"), element.name, element.textContent]
        .find((value) => typeof value === "string" && value.trim()) ?? "";
      const nativeValidity = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement
        ? node.validity
        : null;
      return {
        clientStep: element.tagName.toLowerCase() === "button" && String(element.getAttribute("type")).toLowerCase() === "button" && /^(?:next|continue|далее|продолжить)(?:\s|$)/iu.test(String(label).trim()),
        options: node instanceof HTMLSelectElement ? Array.from(node.options).filter((option) => !option.disabled && !option.parentElement?.matches("optgroup[disabled]") && option.value && option.value.length <= 256).slice(0, 32).map((option) => ({ label: boundedText(option.label), value: option.value })) : undefined,
        tag: element.tagName.toLowerCase(),
        type: String(element.type ?? element.getAttribute("type") ?? "").toLowerCase(),
        role: String(element.getAttribute("role") ?? "").toLowerCase(),
        autocomplete: String(element.autocomplete ?? element.getAttribute("autocomplete") ?? "").toLowerCase(),
        name: boundedText(element.name ?? element.getAttribute("name")),
        label: boundedText(label),
        required: Boolean(element.required || element.getAttribute("aria-required") === "true"),
        disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
        checked: typeof element.checked === "boolean" ? element.checked : null,
        readonly: Boolean(element.readOnly || element.getAttribute("aria-readonly") === "true"),
        hasValue: typeof (element as HTMLInputElement).value === "string" && (element as HTMLInputElement).value.length > 0,
        validity: nativeValidity ? {
          valueMissing: nativeValidity.valueMissing,
          typeMismatch: nativeValidity.typeMismatch,
          patternMismatch: nativeValidity.patternMismatch,
          tooShort: nativeValidity.tooShort,
          tooLong: nativeValidity.tooLong,
          badInput: nativeValidity.badInput,
          customError: nativeValidity.customError,
          valid: nativeValidity.valid,
        } : null,
        aria: {
          checked: element.getAttribute("aria-checked"),
          expanded: element.getAttribute("aria-expanded"),
          pressed: element.getAttribute("aria-pressed"),
          selected: element.getAttribute("aria-selected"),
          invalid: element.getAttribute("aria-invalid")
        }
      };
    };
    const selector = "input, textarea, select, button, a[href], [role=button], [role=checkbox], [role=combobox]";
    // A styled checkbox: the input itself is not visible, and it is operated through exactly one visible label of its
    // own, in the same form, that has a plain-text point (not a link, not another control) a pointer can click. Kept
    // in step with labelOperatedCheckbox in fulfillment-live-browser-runtime.ts, which acts on it.
    const LABEL_INTERACTIVE = "a, area, button, input, select, textarea, summary, [role=link], [role=button], [role=checkbox], [role=switch], [role=menuitem], [role=tab], [onclick], [contenteditable]";
    const plainTextPoint = (label: Element) => {
      const walker = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const owner = node.parentElement?.closest(LABEL_INTERACTIVE);
        if (!node.textContent?.trim() || owner && label.contains(owner)) continue;
        const range = document.createRange(); range.selectNodeContents(node);
        for (const rect of Array.from(range.getClientRects())) {
          if (rect.width < 4 || rect.height < 4) continue;
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };   // observation stays passive: no hit test, no scroll
        }
      }
      return null;
    };
    const blocked = (node: Element) => Boolean(node.closest("[inert], [aria-disabled='true'], fieldset[disabled]"));
    // Not plain text: anything inside a label that is itself interactive (a link or a link-like element, a control).
    const labelOperated = (node: Element, form: Element) => {
      const input = node as HTMLInputElement;
      if (input.type !== "checkbox" || input.disabled || visible(input) || blocked(input)) return false;
      const labels = Array.from(input.labels ?? []);
      const label = labels[0];
      // Exactly one label of its own, in this form, visible and not disabled, holding no other control, with plain text.
      return labels.length === 1 && !!label && form.contains(label) && visible(label) && !blocked(label) && !label.closest(LABEL_INTERACTIVE)
        && Array.from(label.querySelectorAll("input, select, textarea, button, [role=button], [role=checkbox], [role=switch]")).every((inner) => inner === input)
        && plainTextPoint(label) !== null;
    };
    const forms = Array.from(document.querySelectorAll("form")).filter(visible).slice(0, 16).map((form) => {
      const shown = Array.from(form.querySelectorAll(selector)).filter(visible).slice(0, 96).map(control);
      // Appended after every visible control, so the visible controls keep their indices (and ids).
      const styled = Array.from(form.querySelectorAll("input[type=checkbox]")).filter((node) => labelOperated(node, form)).slice(0, 4)
        .map((node) => ({ ...control(node), labelOperated: true }));
      return {
        method: String(form.getAttribute("method") ?? "get").toLowerCase(),
        action: String(form.getAttribute("action") ?? location.pathname),
        controls: [...shown, ...styled].slice(0, 96)
      };
    });
    const looseControls = Array.from(document.querySelectorAll(selector)).filter((node) => !node.closest("form") && visible(node)).slice(0, 96).map(control);
    const links = Array.from(document.querySelectorAll("a[href]")).filter(visible).slice(0, 128).map((node) => ({
      href: String((node as HTMLAnchorElement).href ?? ""),
      label: boundedText(node.getAttribute("aria-label") ?? node.textContent ?? node.getAttribute("title"))
    }));
    const dialogs = Array.from(document.querySelectorAll("dialog, [role=dialog], [role=alertdialog]")).filter(visible).slice(0, 8).map((node) => ({
      role: node.getAttribute("role") ?? (node.tagName.toLowerCase() === "dialog" ? "dialog" : "dialog"),
      label: boundedText(node.getAttribute("aria-label") ?? node.getAttribute("title"))
    }));
    // Arbitrary metadata is not returned: framework hints require a later
    // typed detector and must never become a plaintext escape hatch.
    const frameworkHints: string[] = [];
    const hasResponse = (selector: string) => Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector))
      .some((element) => element.value.trim().length > 0);
    const captchaResponses = {
      recaptcha: hasResponse('textarea[name="g-recaptcha-response"], input[name="g-recaptcha-response"]'),
      hcaptcha: hasResponse('textarea[name="h-captcha-response"], input[name="h-captcha-response"]'),
      turnstile: hasResponse('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'),
    };
    // Deliberately broader than the broker detector: semantic classification
    // stays in the broker, while this only avoids a second DOM pass on pages
    // that cannot contain any supported or incomplete challenge topology.
    const captchaInspectionNeeded = Boolean(document.querySelector([
      "[data-sitekey]",
      "[data-site-key]",
      "[class*='captcha' i]",
      "[id*='captcha' i]",
      "iframe",
      "textarea[name='g-recaptcha-response']",
      "input[name='g-recaptcha-response']",
      "textarea[name='h-captcha-response']",
      "input[name='h-captcha-response']",
      "textarea[name='cf-turnstile-response']",
      "input[name='cf-turnstile-response']",
      "script[src*='recaptcha' i]",
      "script[src*='hcaptcha' i]",
      "script[src*='challenges.cloudflare.com' i]",
    ].join(", "))) || Array.from(document.querySelectorAll("form")).filter(visible).some((form) => {
      if (Array.from(form.querySelectorAll("img, canvas")).some(visible)) return true;
      return Array.from(form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")).some((node) => {
        const type = node instanceof HTMLInputElement ? (node.type || "text").toLowerCase() : "textarea";
        const oneTimeCode = (node.getAttribute("autocomplete") || "").toLowerCase() === "one-time-code";
        return !oneTimeCode && visible(node) && !node.disabled && !node.readOnly
          && ["text", "tel", "number", "textarea"].includes(type);
      });
    });
    return { frameworkHints, dialogs, forms, looseControls, links, captchaPresent: captchaInspectionNeeded, captchaResponses };
  });

  const captchaContract: FulfillmentCaptchaContractInspection = raw.captchaPresent
    ? await inspectFulfillmentCaptchaContractSnapshot(browserPage as Parameters<typeof inspectFulfillmentCaptchaContractSnapshot>[0])
    : { status: "CONTRACT_INVALID", reason: "NO_CHALLENGE", blocking: false };
  const captchaSolved = captchaContract.status === "SUPPORTED"
    && captchaContract.kind !== undefined
    && hasMatchingCaptchaResponse(captchaContract.kind, raw.captchaResponses);
  const captchaDetection = captchaSolved ? undefined
    : !captchaContract.blocking ? undefined
      : captchaContract.status === "SUPPORTED" ? "SUPPORTED_CONTRACT"
      : captchaContract.status === "CONTRACT_AMBIGUOUS" ? "AMBIGUOUS_CONTRACT"
        : captchaContract.status === "CONTRACT_INCOMPLETE" ? "INCOMPLETE_CONTRACT"
          : "VISIBLE_UNSUPPORTED";
  const normalizedRaw: RawPageState = {
    ...raw,
    captchaPresent: captchaDetection !== undefined,
    ...(captchaDetection ? { captchaDetection } : {}),
    ...(captchaDetection ? { captchaDetectionReason: captchaContract.reason } : {}),
  };

  const evidence = createEvidenceCatalog();
  const surfaceDrafts = normalizedRaw.forms.slice(0, MAX_SURFACES).map((form, index) => canonicalSurface(form, index, currentUrl, normalizedRaw.captchaPresent, evidence.add));
  const activeIndex = Math.max(0, surfaceDrafts.findIndex((surface) => surface.role !== "UNKNOWN"));
  const surfaces: StructuredPageState["surfaces"] = surfaceDrafts.map((surface, index) => ({ ...surface, active: index === activeIndex }));
  const controls: StructuredPageState["controls"] = [];
  const rawByControl = new Map<string, RawControl>();
  // Every visible control first (the forms', then the loose ones); the styled (label-operated) checkboxes come last
  // (below), so one never displaces a visible control.
  const formControls = (styled: boolean) => {
    for (const [formIndex, form] of normalizedRaw.forms.slice(0, MAX_SURFACES).entries()) {
      const surface = surfaces[formIndex];
      if (!surface) continue;
      for (const [controlIndex, value] of form.controls.entries()) {
        if (Boolean(value.labelOperated) !== styled) continue;
        if (controls.length >= MAX_CONTROLS) break;
        const control = canonicalControl(value, surface.surfaceId, formIndex, controlIndex, evidence.add);
        controls.push(control);
        rawByControl.set(control.controlId, value);
      }
    }
  };
  formControls(false);
  for (const [index, value] of normalizedRaw.looseControls.entries()) {
    if (controls.length >= MAX_CONTROLS) break;
    controls.push(canonicalControl(value, null, -1, index, evidence.add));
  }
  // Everything visible is derived first, exactly as before styled checkboxes were observed: its actions (a styled
  // checkbox counts in no other control's commit or validity), the navigation actions, the blockers, and all their
  // evidence. Only then the styled checkboxes, while the control and action caps still have room; one whose CHECK does
  // not fit under the action cap is not observed at all.
  const visibleActions = [...canonicalControlActions(controls, surfaces, evidence.add, rawByControl), ...canonicalNavigationActions(normalizedRaw.links, currentUrl, evidence.add)].slice(0, MAX_ACTIONS);
  const blockers = canonicalBlockers(normalizedRaw, surfaces, controls, evidence.add, visibleActions);
  const visibleCount = controls.length;
  formControls(true);
  const styledActions = canonicalControlActions(controls.slice(visibleCount), surfaces, evidence.add, rawByControl);
  const room = Math.max(0, MAX_ACTIONS - visibleActions.length);
  const actions = [...visibleActions, ...styledActions.slice(0, room)];
  const cut = new Set(styledActions.slice(room).map((action) => action.controlId));
  for (let index = controls.length - 1; index >= visibleCount; index -= 1) if (cut.has(controls[index]!.controlId)) controls.splice(index, 1);
  const pageKind = derivePageKind(surfaces, currentUrl.pathname);
  const page = {
    kind: pageKind,
    frameworkHints: [],
    dialogs: normalizedRaw.dialogs.slice(0, 8).map((dialog, index) => {
      const accessibleName = toSafeAccessibleName(dialog.label);
      const labelHash = digest(accessibleName ?? "");
      return {
        id: `dialog-${digest({ index, role: dialog.role, labelHash }).slice(-24)}`,
        kind: dialog.role === "alertdialog" ? "MODAL" as const : "DIALOG" as const,
        ariaRole: dialog.role === "alertdialog" ? "alertdialog" as const : "dialog" as const,
        accessibleName,
        labelHash
      };
    })
  };
  const site = {
    siteId: command.siteId,
    canonicalHost: canonicalHost(currentUrl.hostname),
    location: {
      scheme: "https" as const,
      origin: currentUrl.origin,
      path: normalizedPath(currentUrl.pathname),
      pathClass: pathClass(currentUrl.pathname, pageKind),
      queryKeys: [...new Set([...currentUrl.searchParams.keys()].map((key) => [...key.normalize("NFKC").trim().toLowerCase()].slice(0, 96).join("")).filter(Boolean))].sort().slice(0, 16)
    }
  };
  const session = {
    contextGeneration: command.contextGeneration,
    mode: "ANONYMOUS" as const,
    credentialPath: "NONE" as const,
    auth: "UNPROVEN" as const,
    emailVerification: "NOT_REQUIRED" as const
  };
  const progress = {
    businessCheckpoint: "OBSERVING",
    completedSemanticActions: [],
    failedTransitionIds: [],
    materialTransition: false,
    registrationSubmitOutcome: "NOT_ATTEMPTED" as const,
    placementPersistence: "NOT_STARTED" as const
  };
  const body = {
    schemaVersion: "structured-page-state/v1" as const,
    observationId: command.executionRef,
    capturedAt: new Date(capturedAt).toISOString(),
    site,
    stage: "OBSERVING" as const,
    page,
    session,
    surfaces,
    controls,
    actions,
    blockers,
    progress,
    evidence: evidence.items
  };
  const meaningful = surfaces.filter((surface) => surface.role !== "UNKNOWN");
  const familyFingerprint = meaningful.length
    ? digest({ frameworkHints: page.frameworkHints, surfaces: meaningful.map((surface) => ({ role: surface.role, method: surface.method, blockers: surface.blockers, commit: surface.commit.kind })), semanticRoles: controls.filter((control) => !control.capabilities?.includes("CHECK_VIA_LABEL")).map((control) => control.semanticRole).filter((role) => role !== "UNKNOWN").sort() })
    : null;
  return parseWorkerStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, familyFingerprint) });
}

/** Where one observed control sits under the extractor's rules: the index of its form among the visible forms (null
 * for a loose control) and its index among that form's visible controls (or among the visible loose controls). */
export type CurrentControlPosition = Readonly<{ surfaceIndex: number | null; controlIndex: number }>;

/** The raw page read of {@link readCurrentControlIdentity}: extractor visibility, extractor position, and the tag,
 * type, role and bounded label the extractor would record for the node. It carries no value and no URL. */
export type CurrentControlIdentityRead = Readonly<{ visible: boolean; positioned: boolean; tag: string; type: string; role: string; label: string }>;

/**
 * Page-realm read of the element that a positional control locator resolved to. Playwright serializes this function,
 * so it closes over nothing: no import, no module constant, no outer helper. The selector, the visible() predicate,
 * tag/type/role and the bounded label recipe are copied verbatim from the extractWorkerStructuredPageState callback.
 * `positioned` recomputes the observed position with the extractor's own visibility filter, so a Playwright
 * `:visible` nth that the extractor would have counted differently (another form, an earlier or later control) is
 * reported. It is a verification read only and never selects another element. There are no inner named function
 * bindings, so a keepNames transform has no helper reference to inject into the serialized source.
 */
export function readCurrentControlIdentity(node: Element, position: CurrentControlPosition): CurrentControlIdentityRead {
  const selector = "input, textarea, select, button, a[href], [role=button], [role=checkbox], [role=combobox]";
  const shown = new Set(Array.from(document.querySelectorAll(`form, ${selector}`)).filter((candidate) => {
    const element = candidate as HTMLElement;
    const style = getComputedStyle(element);
    return !element.hidden && element.getAttribute("aria-hidden") !== "true" && style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" && element.getClientRects().length > 0;
  }));
  const form = position.surfaceIndex === null ? null : Array.from(document.querySelectorAll("form")).filter((candidate) => shown.has(candidate))[position.surfaceIndex] ?? null;
  const peers = position.surfaceIndex === null
    ? Array.from(document.querySelectorAll(selector)).filter((candidate) => !candidate.closest("form") && shown.has(candidate))
    : form ? Array.from(form.querySelectorAll(selector)).filter((candidate) => shown.has(candidate)) : [];
  const element = node as HTMLElement & { type?: string; name?: string; labels?: NodeListOf<HTMLLabelElement> };
  const label = [element.getAttribute("aria-label"), element.labels?.[0]?.textContent, element.getAttribute("placeholder"), element.getAttribute("title"), element.name, element.textContent]
    .find((value) => typeof value === "string" && value.trim()) ?? "";
  return {
    visible: shown.has(node),
    positioned: (position.surfaceIndex === null || form !== null) && node.closest("form") === form && peers.indexOf(node) === position.controlIndex,
    tag: element.tagName.toLowerCase(),
    type: String(element.type ?? element.getAttribute("type") ?? "").toLowerCase(),
    role: String(element.getAttribute("role") ?? "").toLowerCase(),
    label: [...(label ?? "").replace(/\s+/gu, " ").trim()].slice(0, 256).join(""),
  };
}

/** MATCH: the read establishes the observed control. MISMATCH: a well-formed read whose visibility, position, kind or
 * name disagrees with it. UNREADABLE: the read is not a well-formed record, so it establishes nothing either way. */
export type CurrentControlIdentityVerdict = "MATCH" | "MISMATCH" | "UNREADABLE";

/**
 * Node-side comparison of a {@link readCurrentControlIdentity} read with the current snapshot control. A well-formed
 * read has boolean visible/positioned, string tag/type/role and a label of at most 256 code points (the extractor's
 * label bound); anything else is UNREADABLE. A well-formed read matches only an extractor-visible element at the
 * observed position whose kind (the extractor's controlKind) and sanitized accessible name (toSafeAccessibleName) equal
 * the control's; otherwise it is a MISMATCH. A null name matches only null. semanticRole, labelHash and any template
 * label are not compared.
 */
export function classifyCurrentControlIdentity(read: unknown, control: Pick<StructuredPageState["controls"][number], "kind" | "accessibleName">): CurrentControlIdentityVerdict {
  if (!read || typeof read !== "object" || Array.isArray(read)) return "UNREADABLE";
  const { visible, positioned, tag, type, role, label } = read as Record<string, unknown>;
  if (typeof visible !== "boolean" || typeof positioned !== "boolean") return "UNREADABLE";
  if (typeof tag !== "string" || typeof type !== "string" || typeof role !== "string" || typeof label !== "string" || [...label].length > 256) return "UNREADABLE";
  if (!visible || !positioned) return "MISMATCH";
  return controlKind({ tag, type, role }) === control.kind && toSafeAccessibleName(label) === control.accessibleName ? "MATCH" : "MISMATCH";
}

/** Whether a {@link readCurrentControlIdentity} read establishes the current snapshot control: only a MATCH of
 * {@link classifyCurrentControlIdentity}. A mismatching or unreadable read is not a match. */
export function currentControlIdentityMatches(read: unknown, control: Pick<StructuredPageState["controls"][number], "kind" | "accessibleName">) {
  return classifyCurrentControlIdentity(read, control) === "MATCH";
}

function hasMatchingCaptchaResponse(
  kind: FulfillmentCaptchaKind,
  responses: RawPageState["captchaResponses"],
): boolean {
  if (!responses) return false;
  if (kind === "image_to_text") return false;
  if (kind === "hcaptcha") return responses.hcaptcha;
  if (kind === "turnstile") return responses.turnstile;
  return responses.recaptcha;
}

/** Applies worker-proven runtime facts without weakening the canonical hash
 * contract. Callers may only set the bounded state-machine fields below. */
export function restateWorkerStructuredPageState(
  input: StructuredPageState,
  patch: Readonly<{
    stage?: StructuredPageState["stage"];
    session?: Partial<StructuredPageState["session"]>;
    progress?: Partial<StructuredPageState["progress"]>;
  }>
) {
  const current = parseWorkerStructuredPageState(input);
  const { hashes: _hashes, ...withoutHashes } = current;
  const body = {
    ...withoutHashes,
    ...(patch.stage ? { stage: patch.stage } : {}),
    session: { ...current.session, ...patch.session },
    progress: { ...current.progress, ...patch.progress }
  };
  return parseWorkerStructuredPageState({ ...body, hashes: computeStructuredPageStateHashes(body, current.hashes.familyFingerprint) });
}

/** Binds one mailbox-issued, same-origin magic link to the canonical mutation
 * contract without persisting the token-bearing URL itself. */
export function bindWorkerMagicLinkVerificationAction(
  input: StructuredPageState,
  artifactId: string,
  verificationUrl: string,
) {
  const current = parseWorkerStructuredPageState(input);
  const url = new URL(verificationUrl);
  if (url.origin !== current.site.location.origin) throw new WorkerStructuredPageStateContractError();
  const { evidenceDigest, evidenceRef, actionId } = mailboxMagicLinkVerificationIdentity(artifactId);
  const { hashes: _hashes, ...withoutHashes } = current;
  const body = {
    ...withoutHashes,
    stage: "VERIFYING_EMAIL" as const,
    session: { ...current.session, emailVerification: "LINK_AVAILABLE" as const },
    actions: [
      ...current.actions.filter((action) => action.derivedIntent !== "EMAIL_VERIFICATION_SUBMIT"),
      {
        actionId,
        tool: "NAVIGATE" as const,
        controlId: null,
        navigationRef: evidenceRef,
        navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: MAILBOX_MAGIC_LINK_NAVIGATION_PATH, pathClass: "OTHER_SAME_ORIGIN" as const, sameOrigin: true as const },
        valueRef: null,
        semanticFamily: MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY,
        derivedIntent: "EMAIL_VERIFICATION_SUBMIT" as const,
        evidenceRefs: [evidenceRef],
      },
    ],
    evidence: [
      ...current.evidence.filter((item) => item.ref !== evidenceRef),
      { ref: evidenceRef, class: "HISTORICAL_HINT" as const, digest: evidenceDigest },
    ],
  };
  return parseWorkerStructuredPageState({
    ...body,
    hashes: computeStructuredPageStateHashes(body, current.hashes.familyFingerprint),
  });
}

/** Removes a token-bearing browser location before a magic-link observation is
 * persisted. The mailbox artifact remains the only durable navigation proof. */
export function redactWorkerMagicLinkLocation(input: StructuredPageState) {
  const current = parseWorkerStructuredPageState(input);
  const { hashes: _hashes, ...withoutHashes } = current;
  const body = {
    ...withoutHashes,
    site: {
      ...current.site,
      location: {
        ...current.site.location,
        path: MAILBOX_MAGIC_LINK_RESULT_PATH,
        pathClass: "OTHER_SAME_ORIGIN" as const,
        queryKeys: [],
      },
    },
    surfaces: current.surfaces.map((surface) => ({
      ...surface,
      actionPath: MAILBOX_MAGIC_LINK_RESULT_PATH,
    })),
    actions: current.actions.map((action) => action.navigation ? ({
      ...action,
      navigation: {
        ...action.navigation,
        path: MAILBOX_MAGIC_LINK_RESULT_PATH,
        pathClass: "OTHER_SAME_ORIGIN" as const,
      },
    }) : action),
  };
  return parseWorkerStructuredPageState({
    ...body,
    hashes: computeStructuredPageStateHashes(body, current.hashes.familyFingerprint),
  });
}

export function parseWorkerStructuredPageState(input: unknown) {
  try { return parseCanonicalStructuredPageState(input); }
  catch (error) { throw new WorkerStructuredPageStateContractError(error); }
}

function canonicalSurface(
  observedForm: RawPageState["forms"][number],
  index: number,
  currentUrl: URL,
  captchaPresent: boolean,
  addEvidence: (evidenceClass: StructuredPageState["evidence"][number]["class"], basis: unknown) => EvidenceRef | null
): Omit<StructuredPageState["surfaces"][number], "active"> {
  // A styled (label-operated) checkbox is a control of the form, not part of what the form IS: role, blockers, readiness,
  // commit, fingerprint and surface id are derived from the visible controls alone, exactly as before it was observed.
  const form = { ...observedForm, controls: observedForm.controls.filter((control) => !control.labelOperated) };
  const method = mutationMethod(form.method, true);
  const actionPath = sameOriginPath(form.action, currentUrl);
  const roles = form.controls.map(semanticRole);
  const role = surfaceRole(roles, currentUrl.pathname, form);
  const phone = form.controls.some((control) => control.required && !control.disabled && isPhoneControl(control));
  const payment = form.controls.some((control) => control.required && !control.disabled && isPaymentControl(control));
  const explicitMfa = form.controls.some((control) => !control.disabled
    && /\btotp\b|\b2fa\b|two[ -]?factor|authenticator|security[ -]?key|аутентификатор|двухфактор/iu.test(`${control.name} ${control.label}`));
  const mfa = explicitMfa || roles.includes("EMAIL_VERIFICATION_CODE") && role !== "REGISTRATION" && role !== "VERIFICATION";
  const blockers = [...new Set([
    ...(captchaPresent ? ["CAPTCHA" as const] : []),
    ...(mfa ? ["MFA" as const] : []),
    ...(phone ? ["PHONE" as const] : []),
    ...(payment ? ["PAYMENT" as const] : [])
  ])];
  const fingerprint = digest({ role, method, actionPath, controls: form.controls.map((control) => ({ tag: control.tag, type: normalizedType(control.type), semanticRole: semanticRole(control), required: control.required, disabled: control.disabled })) });
  const surfaceId = `surface-${digest({ fingerprint, index }).slice(-24)}`;
  const requiredControls = form.controls.filter((control) => control.required && !control.disabled && !["button", "submit"].includes(control.type));
  const required = requiredControls.length;
  const satisfied = requiredControls.filter((control) => control.checked === true || control.hasValue).length;
  const invalid = requiredControls.filter((control) =>
    control.validity?.valid === false || control.aria.invalid === "true" && control.validity?.valid !== true).length;
  const isNativeSubmit = (control: RawControl) => control.type === "submit" || control.tag === "button" && control.type !== "button";
  const submitCount = form.controls.filter((control) => !control.disabled && isNativeSubmit(control)).length;
  let commit: StructuredPageState["surfaces"][number]["commit"] = { kind: method === "UNKNOWN" || method === "GET" ? "NONE" : "UNKNOWN" };
  // A registration form whose ONLY native submit is present but disabled (typically until the required fields are
  // filled) still has a known commit MECHANISM: a native same-origin POST. The commit is recorded so the registration
  // lifecycle can bind resources and fill; the disabled control still gets no action, so nothing can click it, and
  // commitAvailable stays false until an enabled submit is observed. Every other shape keeps its previous commit.
  // Only when that disabled submit is the form's ONLY button-like control; a pending submit beside any other button is
  // not recognised, and fails closed. Same rule the extractor uses to make a BUTTON control, so this count matches the
  // capability's BUTTON count.
  const buttonLike = form.controls.filter((control) => controlKind(control) === "BUTTON");
  const pendingSubmit = role === "REGISTRATION" && submitCount === 0
    && buttonLike.length === 1 && buttonLike[0]!.disabled && isNativeSubmit(buttonLike[0]!);
  if (["POST", "PUT", "PATCH"].includes(method) && actionPath && (submitCount === 1 || pendingSubmit)) {
    const evidenceRef = addEvidence("DOM", pendingSubmit
      ? { source: "CURRENT_NATIVE_FORM_COMMIT_PENDING_SUBMIT", surfaceId, method, actionPath, submitCount, pendingSubmitCount: 1 }
      : { source: "CURRENT_NATIVE_FORM_COMMIT", surfaceId, method, actionPath, submitCount });
    commit = { kind: "NATIVE_FORM", method: method as "POST" | "PUT" | "PATCH", sameOrigin: true, current: true, evidenceRefs: evidenceRef ? [evidenceRef] : [] };
  }
  if (role === "REGISTRATION" && submitCount === 0 && form.controls.filter((control) => control.clientStep && !control.disabled).length === 1) commit = { kind: "NONE" };
  return {
    surfaceId,
    role,
    formFingerprint: fingerprint,
    method,
    actionPath: actionPath ?? "/",
    blockers,
    readiness: { required, satisfied, blocking: Math.max(required - satisfied, invalid), commitAvailable: commit.kind !== "NONE" && commit.kind !== "UNKNOWN" && !pendingSubmit && required === satisfied && invalid === 0 },
    commit
  };
}

function canonicalControl(
  raw: RawControl,
  surfaceId: string | null,
  formIndex: number,
  controlIndex: number,
  addEvidence: (evidenceClass: StructuredPageState["evidence"][number]["class"], basis: unknown) => EvidenceRef | null,
): StructuredPageState["controls"][number] {
  // A styled checkbox has no semantic role: it is operated only by a route step naming its label, and it must not count
  // as a role anywhere else (a "Don't ask for a verification code" box is not a verification-code control).
  const role = raw.labelOperated ? "UNKNOWN" : semanticRole(raw);
  const accessibleName = toSafeAccessibleName(raw.label);
  const kind = controlKind(raw);
  const labelHash = digest(accessibleName ?? "");
  const controlId = `control-${digest({ formIndex, controlIndex, kind, role, labelHash, required: raw.required }).slice(-24)}`;
  const checkbox = kind === "CHECKBOX";
  const validation = nativeValidation(raw, controlId, addEvidence);
  return {
    controlId,
    surfaceId,
    kind,
    ariaRole: ariaRole(raw, kind),
    accessibleName,
    ariaState: {
      checked: booleanAria(raw.aria.checked, raw.checked),
      expanded: booleanAria(raw.aria.expanded),
      pressed: booleanAria(raw.aria.pressed),
      selected: booleanAria(raw.aria.selected),
      invalid: booleanAria(raw.aria.invalid),
      readonly: raw.readonly
    },
    semanticRole: role,
    labelHash,
    required: raw.required,
    disabled: raw.disabled,
    completion: checkbox ? raw.checked ? "CHECKED" : "UNCHECKED" : kind === "INPUT" || kind === "SELECT" ? raw.hasValue ? "SATISFIED" : "EMPTY" : "UNKNOWN",
    capabilities: raw.disabled ? [] : kind === "CHECKBOX" ? [raw.labelOperated ? "CHECK_VIA_LABEL" : "CHECK"] : kind === "SELECT" ? ["SELECT"] : kind === "INPUT" ? ["FILL"] : ["CLICK"],
    validation
  };
}

function nativeValidation(
  raw: RawControl,
  controlId: string,
  addEvidence: (evidenceClass: StructuredPageState["evidence"][number]["class"], basis: unknown) => EvidenceRef | null,
): StructuredPageState["controls"][number]["validation"] {
  const validity = raw.validity;
  if (!validity) return [];
  if (validity.valid) {
    if (raw.aria.invalid !== "true") return [];
    const evidenceRef = addEvidence("DOM", { source: "CURRENT_ARIA_NATIVE_VALIDITY_DISAGREEMENT", controlId, code: "FORM_VALIDATION_UNASSIGNED" });
    return evidenceRef ? [{ code: "FORM_VALIDATION_UNASSIGNED", blocking: false, evidenceRef }] : [];
  }
  const codes: StructuredPageState["controls"][number]["validation"][number]["code"][] = [];
  if (validity.valueMissing) codes.push("REQUIRED");
  if (validity.typeMismatch || validity.patternMismatch) codes.push("INVALID_FORMAT");
  if (validity.tooShort) codes.push("TOO_SHORT");
  if (validity.tooLong) codes.push("TOO_LONG");
  if (!codes.length || validity.badInput || validity.customError) codes.push("FORM_VALIDATION_UNASSIGNED");
  return [...new Set(codes)].flatMap((code) => {
    const evidenceRef = addEvidence("DOM", { source: "CURRENT_NATIVE_CONTROL_VALIDITY", controlId, code });
    return evidenceRef ? [{ code, blocking: true, evidenceRef }] : [];
  });
}

function canonicalControlActions(
  controls: StructuredPageState["controls"],
  surfaces: StructuredPageState["surfaces"],
  addEvidence: (evidenceClass: StructuredPageState["evidence"][number]["class"], basis: unknown) => EvidenceRef | null,
  rawByControl = new Map<string, RawControl>(),
): StructuredPageState["actions"] {
  const actions: StructuredPageState["actions"] = [];
  for (const control of controls) {
    if (actions.length >= MAX_ACTIONS) break;
    if (control.disabled || control.ariaState.readonly) continue;
    const surface = control.surfaceId ? surfaces.find((candidate) => candidate.surfaceId === control.surfaceId && candidate.active) : null;
    if (!surface) {
      if (control.kind === "BUTTON" && control.capabilities.includes("CLICK") && safeLooseActivation(control.accessibleName)) {
        const evidenceRef = addEvidence("DOM", { source: "CURRENT_LOOSE_ACTIVATION", controlId: control.controlId, labelHash: control.labelHash });
        if (evidenceRef) actions.push({ actionId: `action-${digest({ controlId: control.controlId, tool: "CLICK", intent: "READONLY_ACTIVATION" }).slice(-32)}`, tool: "CLICK", controlId: control.controlId, navigationRef: null, navigation: null, valueRef: null, semanticFamily: `ACTIVATE:${control.labelHash}`, derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] });
      }
      continue;
    }
    const evidenceRef = addEvidence("DOM", { source: "CURRENT_CONTROL_ACTION", controlId: control.controlId, surfaceId: surface.surfaceId, role: control.semanticRole, capabilities: control.capabilities });
    if (!evidenceRef) continue;
    const valueRef = valueReference(control.semanticRole);
    const rawControl = rawByControl.get(control.controlId);
    if (control.kind === "SELECT" && control.completion !== "SATISFIED") {
      for (const option of rawControl?.options ?? []) {
        const label = toSafeAccessibleName(option.label);
        if (!label || actions.length >= MAX_ACTIONS - 8) continue;
        const valueHash = digest(option.value);
        actions.push({ actionId: `action-${digest({ controlId: control.controlId, tool: "SELECT_OPTION", valueHash }).slice(-32)}`, tool: "SELECT_OPTION", controlId: control.controlId, navigationRef: null, navigation: null, valueRef: null,
          selection: { label, valueHash }, semanticFamily: `SELECT:${control.semanticRole}:${valueHash.slice(-16)}`, derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] });
      }
    }
    if (rawControl?.clientStep && surface.role === "REGISTRATION") {
      actions.push({ actionId: `action-${digest({ controlId: control.controlId, step: true }).slice(-32)}`, tool: "CLICK", controlId: control.controlId, navigationRef: null, navigation: null, valueRef: null,
        semanticFamily: "REGISTRATION_CLIENT_STEP", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] });
    }
    if (valueRef && control.capabilities.includes("FILL")) actions.push({ actionId: `action-${digest({ controlId: control.controlId, tool: "FILL", valueRef }).slice(-32)}`, tool: "FILL", controlId: control.controlId, navigationRef: null, navigation: null, valueRef, semanticFamily: `FILL:${control.semanticRole}:${control.labelHash}`, derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] });
    else if (checkable(control) && control.completion !== "CHECKED") actions.push({ actionId: `action-${digest({ controlId: control.controlId, tool: "CHECK" }).slice(-32)}`, tool: "CHECK", controlId: control.controlId, navigationRef: null, navigation: null, valueRef: null, semanticFamily: `${control.capabilities.includes("CHECK_VIA_LABEL") ? "CHECK_VIA_LABEL" : "CHECK"}:${control.required ? "REQUIRED" : "OPTIONAL"}:${control.labelHash}`, derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [evidenceRef] });
    const requiredInvalid = controls.some((candidate) => candidate.surfaceId === surface.surfaceId
      && candidate.required && candidate.completion !== "EMPTY"
      && !isUnfulfilledFillableCheckbox(candidate)
      && (candidate.validation.some((item) => item.blocking)
        || candidate.ariaState.invalid === true && !ariaNativeValidityReconciled(candidate)));
    // A registration form whose commit is its native submit is committed only by a control that submits it: a button or
    // input whose type is submit (a <button> without a type reports "submit"). A plain type=button (a password toggle, a
    // social sign-in), a type=reset or a role=button element cannot, so it is never offered as the registration submit;
    // counting such a control made one real submit look non-unique. This only removes actions.
    const nativeRegistrationNonSubmit = surface.role === "REGISTRATION" && surface.commit.kind === "NATIVE_FORM"
      && !(rawControl && submitsFormNatively(rawControl));
    if (control.kind === "BUTTON" && !rawControl?.clientStep && control.capabilities.includes("CLICK") && !requiredInvalid && isOwnedCommit(surface.commit)
      && !nativeRegistrationNonSubmit) {
      const derivedIntent = surface.role === "REGISTRATION" ? "REGISTRATION_SUBMIT" : surface.role === "LOGIN" ? "LOGIN_SUBMIT" : surface.role === "VERIFICATION" ? "EMAIL_VERIFICATION_SUBMIT" : surface.role === "PLACEMENT" ? "PLACEMENT_WRITE" : "UNKNOWN_MUTATION";
      const commitEvidenceRefs = surface.commit.evidenceRefs;
      actions.push({ actionId: `action-${digest({ controlId: control.controlId, tool: "CLICK", derivedIntent }).slice(-32)}`, tool: "CLICK", controlId: control.controlId, navigationRef: null, navigation: null, valueRef: null, semanticFamily: `COMMIT:${surface.role}`, derivedIntent, evidenceRefs: [evidenceRef, ...commitEvidenceRefs] });
    }
  }
  return actions;
}

function isUnfulfilledFillableCheckbox(control: StructuredPageState["controls"][number]) {
  if (control.kind !== "CHECKBOX" || control.completion !== "UNCHECKED" || !checkable(control)) {
    return false;
  }
  if (control.ariaState.invalid === true && !ariaNativeValidityReconciled(control)) {
    return false;
  }
  const blocking = control.validation.filter((item) => item.blocking);
  return blocking.every((item) => item.code === "REQUIRED");
}

function ariaNativeValidityReconciled(control: StructuredPageState["controls"][number]) {
  return control.validation.some((item) => item.code === "FORM_VALIDATION_UNASSIGNED" && item.blocking === false);
}

function safeLooseActivation(label: StructuredPageState["controls"][number]["accessibleName"]) {
  if (!label || /(?:delete|remove|purchase|pay|checkout|submit|save|publish|send|post|unsubscribe|logout|log\s*out)/iu.test(label)) return false;
  return /(?:menu|account|profile|settings|sign\s?up|register|create\s+(?:an?\s+)?account|join|log\s?in|sign\s?in|continue|next|open)/iu.test(label);
}

/** A checkbox the worker can check: directly, or through its one visible label (CHECK_VIA_LABEL). */
export function checkable(control: StructuredPageState["controls"][number]) {
  return control.capabilities.includes("CHECK") || control.capabilities.includes("CHECK_VIA_LABEL");
}

function submitsFormNatively(control: RawControl) {
  return (control.tag === "button" || control.tag === "input") && control.type === "submit";
}

function isOwnedCommit(commit: StructuredPageState["surfaces"][number]["commit"]): commit is Extract<StructuredPageState["surfaces"][number]["commit"], { evidenceRefs: EvidenceRef[] }> {
  return commit.kind !== "NONE" && commit.kind !== "UNKNOWN";
}

function valueReference(role: StructuredPageState["controls"][number]["semanticRole"]): StructuredPageState["actions"][number]["valueRef"] {
  if (role === "EMAIL") return "EMAIL";
  if (role === "LOGIN_IDENTIFIER") return "LOGIN_IDENTIFIER";
  if (role === "USERNAME") return "USERNAME";
  if (role === "PASSWORD") return "PASSWORD";
  if (role === "PASSWORD_CONFIRMATION") return "PASSWORD_CONFIRMATION";
  if (role === "WEBSITE") return "WEBSITE";
  if (role === "WEBSITE_TITLE") return "WEBSITE_TITLE";
  if (role === "DISPLAY_NAME") return "DISPLAY_NAME";
  if (role === "PLACEMENT_CONTENT") return "PLACEMENT_CONTENT";
  if (role === "EMAIL_VERIFICATION_CODE") return "EMAIL_VERIFICATION_CODE";
  return null;
}

function canonicalNavigationActions(
  links: RawPageState["links"],
  currentUrl: URL,
  addEvidence: (evidenceClass: StructuredPageState["evidence"][number]["class"], basis: unknown) => EvidenceRef | null
): StructuredPageState["actions"] {
  const actions: StructuredPageState["actions"] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (actions.length >= MAX_ACTIONS) break;
    let target: URL;
    try { target = new URL(link.href, currentUrl); } catch { continue; }
    if (target.protocol !== "https:" || target.username || target.password || target.origin !== currentUrl.origin) continue;
    const semanticLabel = toSafeAccessibleName(link.label);
    if (!semanticLabel) continue;
    const normalized = normalizedPath(target.pathname);
    const key = `${normalized}\0${semanticLabel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const navigation = { semanticLabel, path: normalized, pathClass: pathClass(normalized), sameOrigin: true as const };
    const evidenceRef = addEvidence("DOM", { source: "CURRENT_NAVIGATION_ACTION", path: normalized, pathClass: navigation.pathClass, labelHash: digest(semanticLabel) });
    if (!evidenceRef) break;
    actions.push({
      actionId: `action-${digest({ key, evidenceRef }).slice(-32)}`,
      tool: "NAVIGATE",
      controlId: null,
      navigationRef: evidenceRef,
      navigation,
      valueRef: null,
      semanticFamily: `NAVIGATION:${navigation.pathClass}`,
      derivedIntent: "NAVIGATION",
      evidenceRefs: [evidenceRef]
    });
  }
  return actions;
}

function canonicalBlockers(
  raw: RawPageState,
  surfaces: StructuredPageState["surfaces"],
  controls: StructuredPageState["controls"],
  addEvidence: (evidenceClass: StructuredPageState["evidence"][number]["class"], basis: unknown) => EvidenceRef | null,
  actions: StructuredPageState["actions"],
): StructuredPageState["blockers"] {
  const candidates: Array<{ code: StructuredPageState["blockers"][number]["code"]; scope: StructuredPageState["blockers"][number]["scope"]; basis: unknown }> = [];
  if (raw.captchaPresent) candidates.push({ code: "CAPTCHA", scope: "PAGE", basis: {
    source: "CURRENT_PAGE_CAPTCHA",
    detection: raw.captchaDetection ?? "VISIBLE_UNSUPPORTED",
    reason: raw.captchaDetectionReason ?? "NO_CHALLENGE",
  } });
  for (const surface of surfaces) for (const code of surface.blockers) candidates.push({ code, scope: "SURFACE", basis: { source: "CURRENT_SURFACE_BLOCKER", role: surface.role, code } });
  for (const control of controls) if (control.required && !requiredControlSupported(control, actions)) candidates.push({ code: "UNSUPPORTED_CONTROL", scope: "CONTROL", basis: { source: "CURRENT_REQUIRED_CONTROL_UNSUPPORTED", labelHash: control.labelHash, semanticRole: control.semanticRole } });
  return candidates.slice(0, 32).flatMap((candidate) => {
    const evidenceRef = addEvidence("DOM", candidate.basis);
    return evidenceRef ? [{ code: candidate.code, scope: candidate.scope, evidenceRefs: [evidenceRef] }] : [];
  });
}

function requiredControlSupported(control: StructuredPageState["controls"][number], actions: StructuredPageState["actions"]) {
  if (control.disabled) return true;
  if (["PRESENT", "SATISFIED", "CHECKED"].includes(control.completion)) return true;
  if (control.kind === "CHECKBOX") return checkable(control);
  if (control.kind === "SELECT") return actions.some((action) => action.controlId === control.controlId && action.tool === "SELECT_OPTION" && action.selection);
  return Boolean(valueReference(control.semanticRole) && control.capabilities.includes("FILL"));
}

function surfaceRole(
  roles: StructuredPageState["controls"][number]["semanticRole"][],
  pathname: string,
  form: RawPageState["forms"][number],
): StructuredPageState["surfaces"][number]["role"] {
  const hasPassword = roles.includes("PASSWORD") || roles.includes("PASSWORD_CONFIRMATION");
  const hasIdentifier = roles.includes("EMAIL") || roles.includes("USERNAME") || roles.includes("LOGIN_IDENTIFIER");
  if (roles.includes("EMAIL_VERIFICATION_CODE") && !hasPassword) return "VERIFICATION";
  if ((hasPassword || hasIdentifier) && /\/(?:register|registration|sign-?up|join|create-account)(?:\/|$)/iu.test(pathname)) return "REGISTRATION";
  if (hasPassword && hasIdentifier && roles.includes("PASSWORD_CONFIRMATION")) return "REGISTRATION";
  if (hasPassword && hasIdentifier) return "LOGIN";
  if (roles.includes("WEBSITE") || placementContentSurface(roles, pathname, form)) return "PLACEMENT";
  if (/\/(?:profile|account|settings?)(?:\/|$)/iu.test(pathname)) return "PROFILE";
  return "UNKNOWN";
}

function placementContentSurface(
  roles: StructuredPageState["controls"][number]["semanticRole"][],
  pathname: string,
  form: RawPageState["forms"][number],
) {
  if (!roles.includes("PLACEMENT_CONTENT")) return false;
  const actionPath = (() => { try { return new URL(form.action, "https://surface.invalid").pathname; } catch { return ""; } })();
  const routeEvidence = /\/(?:new|create|edit|publish|posts?|articles?|stories?|topics?|repl(?:y|ies)|profile|account|settings)(?:\/|$)/iu.test(`${pathname} ${actionPath}`);
  const commitEvidence = form.controls.some((control) => (control.tag === "button" || control.type === "submit")
    && /\bpublish\b|\bpost\b|\bsave\b|\bupdate\b|\bcreate\b|\brepl(?:y|ies)\b/iu.test(`${control.name} ${control.label}`));
  return routeEvidence || commitEvidence;
}

function semanticRole(control: RawControl): StructuredPageState["controls"][number]["semanticRole"] {
  const basis = `${control.type} ${control.autocomplete} ${control.name} ${control.label}`.normalize("NFKC").toLowerCase();
  const label = control.label.normalize("NFKC").toLowerCase();
  if (/one-time-code|verification|\botp\b|two.factor|2fa/u.test(basis)) return "EMAIL_VERIFICATION_CODE";
  if (emailedConfirmationCodeControl(control)) return "EMAIL_VERIFICATION_CODE";
  if (/display.name|full.name|nickname/u.test(label)) return "DISPLAY_NAME";
  if (/\b(?:user(?:\s*name)?|blog|site|account|profile)\s*(?:name|id|handle)\b|\b(?:handle|slug|subdomain)\b/u.test(label)) return "USERNAME";
  if (control.type === "email" || /\bemail\b/u.test(basis)) return "EMAIL";
  if ((control.type === "password" || /new-password/u.test(control.autocomplete)) && /confirm|repeat|again|confirmation|\bpassword[_-]?2\b/u.test(basis)) return "PASSWORD_CONFIRMATION";
  if (control.type === "password" || /current-password|new-password/u.test(control.autocomplete)) return "PASSWORD";
  if (/\buser(?:name)?\b|login.identifier/u.test(basis)) return "USERNAME";
  if (control.tag === "input" && /\btitle\b|\bsubject\b|заголовок|название публикации/iu.test(`${control.name} ${label}`)) return "WEBSITE_TITLE";
  if (control.type === "url" || /\bwebsite\b|homepage|profile.url/u.test(basis)) return "WEBSITE";
  if (/display.name|full.name|nickname/u.test(basis)) return "DISPLAY_NAME";
  if (control.tag === "textarea" || /\bdescription\b|\bbio(?:graphy)?\b|\babout\b|\bcontent\b|\bbody\b|\bpost\b/u.test(basis)) return "PLACEMENT_CONTENT";
  if (/\bcountry\b/u.test(basis)) return "COUNTRY";
  if (/\bcategory\b/u.test(basis)) return "CATEGORY";
  if (control.type === "text" && /\blogin\b|identifier/u.test(basis)) return "LOGIN_IDENTIFIER";
  return "UNKNOWN";
}

/** Emailed confirmation/login code wording, read from the control's name and label only. A bare "code" never matches. */
const EMAILED_CODE_WORDING = /\b(?:confirmation|confirm|security|log ?in|sign ?in|access|e ?mail|emailed)\s+code\b|\bcode\b.{0,40}\b(?:sent|emailed|mailed)\b.{0,40}\be ?mail\b|\bcode\s+from\s+(?:your\s+|the\s+)?e ?mail\b|код(?:\s+для)?\s+(?:подтверждения|входа)|код\s+из\s+(?:письма|почты|e ?mail)/u;
/** Code families that are never an emailed confirmation code; checked against type, autocomplete, name and label. */
const NON_EMAIL_CODE_WORDING = /promo|coupon|discount|voucher|gift|referr|refer ?a\b|invit|\bzip\b|postal|post ?code|country|\barea\s+code|\bdial|\bcard\b|\bcvv|\bcvc|\bcsc\b|\bcc |captcha|\bsms\b|phone|mobile|\btel\b|промо|купон|скидк|подар|реферал|приглаш|индекс|карт|капч|смс|телефон/u;

function emailedConfirmationCodeControl(control: RawControl) {
  // Root2692 integration: an e-mail address or password box is never a code box, whatever its label says about codes.
  if (control.type === "email" || control.type === "password") return false;
  const words = (value: string) => value.normalize("NFKC").replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().replace(/[_\-.:[\]]+/gu, " ").replace(/\s+/gu, " ");
  if (!EMAILED_CODE_WORDING.test(words(`${control.name} ${control.label}`))) return false;
  return !NON_EMAIL_CODE_WORDING.test(words(`${control.type} ${control.autocomplete} ${control.name} ${control.label}`));
}

function isPhoneControl(control: RawControl) {
  return control.type === "tel" || /\btel\b|phone|mobile/u.test(`${control.autocomplete} ${control.name}`);
}

function isPaymentControl(control: RawControl) {
  return /^cc-/u.test(control.autocomplete) || /credit.card|card.number|payment/u.test(`${control.name} ${control.label}`.toLowerCase());
}

function controlKind(raw: Pick<RawControl, "tag" | "type" | "role">): StructuredPageState["controls"][number]["kind"] {
  if (raw.type === "checkbox" || raw.role === "checkbox") return "CHECKBOX";
  if (raw.tag === "select" || raw.role === "combobox") return "SELECT";
  if (raw.tag === "button" || raw.role === "button" || ["submit", "button"].includes(raw.type)) return "BUTTON";
  if (raw.tag === "a") return "LINK";
  return "INPUT";
}

function ariaRole(raw: RawControl, kind: StructuredPageState["controls"][number]["kind"]): StructuredPageState["controls"][number]["ariaRole"] {
  if (["textbox", "button", "link", "combobox", "checkbox", "radio", "option", "menuitem", "tab", "generic"].includes(raw.role)) return raw.role as StructuredPageState["controls"][number]["ariaRole"];
  if (kind === "CHECKBOX") return "checkbox";
  if (kind === "SELECT") return "combobox";
  if (kind === "BUTTON") return "button";
  if (kind === "LINK") return "link";
  return raw.type === "radio" ? "radio" : "textbox";
}

function derivePageKind(surfaces: StructuredPageState["surfaces"], pathname: string): StructuredPageState["page"]["kind"] {
  if (surfaces.some((surface) => surface.role === "REGISTRATION")) return "REGISTRATION";
  if (surfaces.some((surface) => surface.role === "LOGIN")) return "LOGIN";
  if (surfaces.some((surface) => surface.role === "PROFILE" || surface.role === "PLACEMENT")) return "PROFILE";
  if (/\/(?:members?|users?|u)\//iu.test(pathname)) return "PUBLIC_PROFILE";
  return "UNKNOWN";
}

function safeCurrentUrl(value: string, expectedOrigin: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("BROWSER_STRUCTURED_STATE_INVALID_URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.origin !== expectedOrigin) throw new Error("BROWSER_STRUCTURED_STATE_UNSAFE_URL");
  return url;
}

function sameOriginPath(value: string, currentUrl: URL): string | null {
  try {
    const target = new URL(value, currentUrl);
    return target.protocol === "https:" && !target.username && !target.password && target.origin === currentUrl.origin ? normalizedPath(target.pathname) : null;
  } catch { return null; }
}

function normalizedPath(value: string) {
  const normalized = value.replace(/\/{2,}/gu, "/").replace(/\/(?:index\.(?:php|html?))$/iu, "/").replace(/\/$/u, "");
  return normalized || "/";
}

function pathClass(value: string, pageKind: StructuredPageState["page"]["kind"] = "UNKNOWN"): NavigationPathClass {
  const path = normalizedPath(value).toLowerCase();
  if (path === "/") return "ROOT";
  if (pageKind === "PUBLIC_PROFILE") return "PUBLIC_PROFILE";
  if (/\/(?:register|registration|sign-?up|join|create-account)(?:\/|$)/u.test(path)) return "REGISTER";
  if (/\/(?:login|log-in|sign-?in)(?:\/|$)/u.test(path)) return "LOGIN";
  if (/\/(?:settings?|preferences?)(?:\/|$)/u.test(path)) return "SETTINGS";
  if (/\/(?:profile|account|members?|users?|u)(?:\/|$)/u.test(path)) return pageKind === "PROFILE" ? "PROFILE" : "PUBLIC_PROFILE";
  return pageKind === "PROFILE" ? "PROFILE" : "OTHER_SAME_ORIGIN";
}

function mutationMethod(value: string, allowGet: true): StructuredPageState["surfaces"][number]["method"];
function mutationMethod(value: string, allowGet: boolean) {
  const method = value.toUpperCase();
  return ["POST", "PUT", "PATCH", ...(allowGet ? ["GET"] : [])].includes(method) ? method as "GET" | "POST" | "PUT" | "PATCH" : "UNKNOWN";
}

function normalizedType(input: string) {
  return ["email", "password", "url", "text", "search", "textarea", "checkbox", "radio", "submit", "button", "tel"].includes(input) ? input : input ? "other" : "unknown";
}

function canonicalHost(input: string) {
  return input.trim().toLowerCase().replace(/\.$/u, "").replace(/^www\./u, "");
}

function booleanAria(value: string | null | undefined, fallback: boolean | null = null) {
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

function createEvidenceCatalog() {
  const items: StructuredPageState["evidence"] = [];
  const seen = new Set<EvidenceRef>();
  const add = (evidenceClass: StructuredPageState["evidence"][number]["class"], basis: unknown): EvidenceRef | null => {
    const evidenceDigest = digest({ evidenceClass, basis });
    const ref = `ev:${evidenceDigest.slice("sha256:".length)}` as EvidenceRef;
    if (seen.has(ref)) return ref;
    if (items.length >= MAX_EVIDENCE) return null;
    seen.add(ref);
    items.push({ ref, class: evidenceClass, digest: evidenceDigest });
    return ref;
  };
  return { items, add };
}

function digest(input: unknown): Hash {
  return `sha256:${createHash("sha256").update(stableSerialize(input)).digest("hex")}`;
}

function stableSerialize(input: unknown): string {
  return JSON.stringify(canonicalValue(input));
}

function canonicalValue(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(canonicalValue);
  if (!input || typeof input !== "object") return input;
  return Object.fromEntries(Object.entries(input as Record<string, unknown>)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => [key, canonicalValue(value)]));
}
