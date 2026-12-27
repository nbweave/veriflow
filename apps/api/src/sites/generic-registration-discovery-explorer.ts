export interface GenericRegistrationExplorerField {
  selector: string;
  kind: "email" | "password" | "password_confirmation" | "username";
  required: boolean;
  label?: string;
}

export interface GenericRegistrationExplorerFlow {
  id: string;
  pageUrl: string;
  depth: number;
  path: Array<{
    action: "start" | "navigate" | "click";
    url: string;
    label?: string;
    selector?: string;
  }>;
  formKind: "form" | "role_form" | "dialog" | "modal" | "wizard" | "page_controls";
  formSelector: string | null;
  formAction: string | null;
  formMethod?: string | null;
  confidence: number;
  score: number;
  evidence: string[];
  fields: {
    email?: GenericRegistrationExplorerField;
    password?: GenericRegistrationExplorerField;
    passwordConfirmation?: GenericRegistrationExplorerField;
    username?: GenericRegistrationExplorerField;
  };
  requiredCheckboxSelectors: string[];
  unsupportedRequiredControlSelectors: string[];
  submitSelector: string | null;
  captchaDetected: boolean;
  emailFirst: boolean;
  multiStep: boolean;
}

export interface GenericRegistrationExplorerNode {
  id: string;
  url: string;
  depth: number;
  title?: string;
  path: GenericRegistrationExplorerFlow["path"];
  actionCount: number;
  formCandidateCount: number;
  bestScore: number;
}

export interface GenericRegistrationExplorerObservation {
  version: 1;
  status: "completed";
  checkedAt: string;
  maxDepth: number;
  exploredNodes: number;
  candidates: GenericRegistrationExplorerFlow[];
  nodes: GenericRegistrationExplorerNode[];
  bestFlow?: GenericRegistrationExplorerFlow;
}

export interface GenericRegistrationExplorerResult {
  observation: GenericRegistrationExplorerObservation;
  selectedUrl?: string;
  selectedHtml?: string;
}

export type GenericRegistrationExplorerPage = {
  goto(url: string, options: Record<string, unknown>): Promise<{ status(): number } | null>;
  locator(selector: string): {
    count(): Promise<number>;
    nth(index: number): { click(options: Record<string, unknown>): Promise<void> };
  };
  waitForLoadState(state: string, options: Record<string, unknown>): Promise<void>;
  waitForTimeout(timeoutMs: number): Promise<void>;
  content(): Promise<string>;
  url(): string;
  evaluate<T>(callback: () => T): Promise<T>;
};

export interface GenericRegistrationExplorerOptions {
  timeoutMs: number;
  settleMs: number;
  nodeTimeoutMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  maxActionsPerNode?: number;
  startUrl?: string;
  skipStartUrlNode?: boolean;
  reuseStartPage?: boolean;
  stopAfterFirstExecutable?: boolean;
}

interface ExplorerQueueNode {
  url: string;
  depth: number;
  path: GenericRegistrationExplorerFlow["path"];
  clicks: Array<{ selector: string; label?: string }>;
}

export interface BrowserExplorerSnapshot {
  title?: string;
  actions: Array<{
    kind: "link" | "click";
    selector: string;
    label?: string;
    href?: string;
    score: number;
  }>;
  formCandidates: GenericRegistrationExplorerFlow[];
}

export async function runGenericRegistrationExplorer(
  page: GenericRegistrationExplorerPage,
  options: GenericRegistrationExplorerOptions
): Promise<GenericRegistrationExplorerResult> {
  const maxDepth = options.maxDepth ?? 3;
  const maxNodes = options.maxNodes ?? 24;
  const maxActionsPerNode = options.maxActionsPerNode ?? 8;
  const startUrl = options.startUrl ?? page.url();
  const queue: ExplorerQueueNode[] = buildInitialExplorerQueue(startUrl, options.skipStartUrlNode === true);
  const visited = new Set<string>();
  const candidates: GenericRegistrationExplorerFlow[] = [];
  const nodes: GenericRegistrationExplorerNode[] = [];
  let selectedHtml: string | undefined;
  let selectedUrl: string | undefined;

  while (queue.length > 0 && nodes.length < maxNodes) {
    const node = queue.shift()!;
    const stateKey = `${node.url}|${node.clicks.map((click) => click.selector).join(">")}`;
    if (visited.has(stateKey)) continue;
    visited.add(stateKey);

    const ready = await realizeExplorerNode(page, node, options);
    if (!ready) continue;
    await waitForExplorerPageIdle(page, options);
    const snapshot = await page.evaluate<BrowserExplorerSnapshot>(inspectGenericRegistrationExplorerDocumentInBrowser).catch(() => ({
      title: undefined,
      actions: [],
      formCandidates: []
    }));
    const currentUrl = page.url();
    const nodeCandidates = snapshot.formCandidates
      .map((candidate, index) => ({
        ...candidate,
        id: `${nodes.length + 1}:${index + 1}`,
        pageUrl: currentUrl,
        depth: node.depth,
        path: node.path
      }))
      .sort((left, right) => right.score - left.score);
    candidates.push(...nodeCandidates);
    const best = nodeCandidates[0];
    let stopAfterNode = false;
    if (!selectedHtml && best && isExecutableRegistrationCandidate(best)) {
      selectedHtml = await page.content().catch(() => undefined);
      selectedUrl = currentUrl;
      stopAfterNode = options.stopAfterFirstExecutable === true;
    }
    nodes.push({
      id: String(nodes.length + 1),
      url: currentUrl,
      depth: node.depth,
      title: snapshot.title,
      path: node.path,
      actionCount: snapshot.actions.length,
      formCandidateCount: nodeCandidates.length,
      bestScore: best?.score ?? 0
    });

    if (stopAfterNode) break;
    if (node.depth >= maxDepth) continue;
    const observedNodes: ExplorerQueueNode[] = [];
    for (const action of snapshot.actions
      .sort((left, right) => right.score - left.score)
      .slice(0, maxActionsPerNode)) {
      if (action.kind === "link" && action.href && isSamePublicExplorerOrigin(startUrl, action.href)) {
        const target = normalizeExplorerUrl(action.href);
        if (!target) continue;
        observedNodes.push({
          url: target,
          depth: node.depth + 1,
          clicks: [],
          path: [...node.path, { action: "navigate", url: target, label: action.label }]
        });
      } else if (action.kind === "click" && action.selector) {
        observedNodes.push({
          url: node.url,
          depth: node.depth + 1,
          clicks: [...node.clicks, { selector: action.selector, label: action.label }],
          path: [...node.path, { action: "click", url: currentUrl, selector: action.selector, label: action.label }]
        });
      }
    }
    // Live, same-origin controls are stronger evidence than speculative
    // /register and /signup seeds. Explore them first so a tight read-only
    // deadline is spent on observed routes rather than guesses.
    queue.unshift(...observedNodes);
  }

  const sortedCandidates = candidates
    .sort((left, right) =>
      registrationCandidateRank(right) - registrationCandidateRank(left) ||
      right.score - left.score ||
      concretePostFormTieBreakRank(right) - concretePostFormTieBreakRank(left) ||
      right.confidence - left.confidence
    )
    .slice(0, 8);
  const bestFlow = sortedCandidates.find(isExecutableRegistrationCandidate) ?? sortedCandidates[0];
  if (!selectedHtml && bestFlow && isExecutableRegistrationCandidate(bestFlow)) {
    selectedUrl = bestFlow.pageUrl;
  }

  return {
    observation: {
      version: 1,
      status: "completed",
      checkedAt: new Date().toISOString(),
      maxDepth,
      exploredNodes: nodes.length,
      candidates: sortedCandidates,
      nodes: nodes.slice(0, 24),
      ...(bestFlow ? { bestFlow } : {})
    },
    selectedUrl,
    selectedHtml
  };
}

export function parseGenericRegistrationExplorerHeader(input: string | null): GenericRegistrationExplorerObservation | undefined {
  if (!input?.trim()) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(input)) as GenericRegistrationExplorerObservation;
    return parsed?.version === 1 && parsed.status === "completed" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function serializeGenericRegistrationExplorerHeader(input: GenericRegistrationExplorerObservation): string {
  return encodeURIComponent(JSON.stringify({
    ...input,
    candidates: input.candidates.slice(0, 8),
    nodes: input.nodes.slice(0, 24)
  }));
}

function buildInitialExplorerQueue(startUrl: string, skipStartUrlNode = false): ExplorerQueueNode[] {
  const queue: ExplorerQueueNode[] = skipStartUrlNode ? [] : [{
    url: startUrl,
    depth: 0,
    clicks: [],
    path: [{ action: "start", url: startUrl }]
  }];
  const seen = new Set(queue.map((node) => normalizeExplorerUrl(node.url) ?? node.url));
  seen.add(normalizeExplorerUrl(startUrl) ?? startUrl);
  for (const url of sameOriginRegistrationSeedUrls(startUrl)) {
    const normalized = normalizeExplorerUrl(url);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    queue.push({
      url: normalized,
      depth: 0,
      clicks: [],
      path: [{ action: "start", url: normalized }]
    });
  }
  return queue;
}

function sameOriginRegistrationSeedUrls(startUrl: string) {
  try {
    const start = new URL(startUrl);
    if (!["http:", "https:"].includes(start.protocol) || start.username || start.password) return [];
    const base = start.origin;
    return [
      "/register",
      "/signup",
      "/sign-up",
      "/join",
      "/create-account",
      "/",
      "/login"
    ].map((path) => new URL(path, base).toString());
  } catch {
    return [];
  }
}

function isExecutableRegistrationCandidate(candidate: GenericRegistrationExplorerFlow) {
  return Boolean(
    candidate.fields.email?.selector &&
    candidate.fields.password?.selector &&
    candidate.submitSelector &&
    hasRegistrationIdentityEvidence(candidate)
  );
}

function registrationCandidateRank(candidate: GenericRegistrationExplorerFlow) {
  return (isExecutableRegistrationCandidate(candidate) ? 1_000 : 0) + (hasRegistrationIdentityEvidence(candidate) ? 100 : 0);
}

function concretePostFormTieBreakRank(candidate: GenericRegistrationExplorerFlow) {
  // Containers around a real form can expose the same controls and therefore
  // receive the same score. Only then prefer literal same-origin POST evidence
  // so a weaker login form can never outrank a stronger signup flow.
  if (
    candidate.formKind !== "form" ||
    typeof candidate.formAction !== "string" ||
    candidate.formAction !== candidate.formAction.trim() ||
    typeof candidate.formMethod !== "string" ||
    !/^post$/i.test(candidate.formMethod)
  ) return 0;
  try {
    const page = new URL(candidate.pageUrl);
    const action = new URL(candidate.formAction, page);
    return [page.protocol, action.protocol].every((protocol) => protocol === "http:" || protocol === "https:") &&
      !action.username && !action.password && action.origin === page.origin
      ? 1
      : 0;
  } catch {
    return 0;
  }
}

function hasRegistrationIdentityEvidence(candidate: GenericRegistrationExplorerFlow) {
  const haystack = [
    candidate.pageUrl,
    candidate.formAction,
    candidate.formSelector,
    candidate.evidence.join(" ")
  ].filter(Boolean).join(" ").toLowerCase();
  if (/sign.?up|signup|register|registration|join|create.?account|create.?profile|new.?account/.test(haystack)) return true;
  if (candidate.requiredCheckboxSelectors.length > 0 && candidate.fields.passwordConfirmation?.selector) return true;
  if (candidate.fields.username?.selector && candidate.fields.passwordConfirmation?.selector) return true;
  return false;
}

async function realizeExplorerNode(
  page: GenericRegistrationExplorerPage,
  node: ExplorerQueueNode,
  options: GenericRegistrationExplorerOptions
) {
  try {
    const normalizedNodeUrl = normalizeExplorerUrl(node.url);
    const normalizedStartUrl = normalizeExplorerUrl(options.startUrl ?? node.url);
    const normalizedCurrentUrl = normalizeExplorerUrl(page.url());
    const reuseCurrentStartPage = options.reuseStartPage === true &&
      node.clicks.length === 0 &&
      normalizedNodeUrl === normalizedStartUrl &&
      normalizedCurrentUrl === normalizedStartUrl;
    if (!reuseCurrentStartPage) {
      await page.goto(node.url, { waitUntil: "domcontentloaded", timeout: Math.min(options.nodeTimeoutMs ?? options.timeoutMs, 8_000) });
    }
    await waitForExplorerPageIdle(page, options);
    for (const click of node.clicks) {
      const locator = page.locator(click.selector);
      if (await locator.count().catch(() => 0) < 1) return false;
      await locator.nth(0).click({ timeout: Math.min(options.timeoutMs, 2_000), noWaitAfter: false }).catch(() => undefined);
      await waitForExplorerPageIdle(page, options);
    }
    return true;
  } catch {
    return false;
  }
}

async function waitForExplorerPageIdle(page: GenericRegistrationExplorerPage, options: GenericRegistrationExplorerOptions) {
  await Promise.race([
    page.waitForLoadState("networkidle", { timeout: Math.min(options.timeoutMs, 2_500) }).catch(() => undefined),
    page.waitForTimeout(Math.min(Math.max(options.settleMs, 350), 2_500))
  ]);
  await page.waitForTimeout(Math.min(Math.max(options.settleMs, 250), 1_250)).catch(() => undefined);
}

function isSamePublicExplorerOrigin(startUrl: string, candidateUrl: string) {
  try {
    const start = new URL(startUrl);
    const candidate = new URL(candidateUrl);
    return candidate.origin === start.origin && ["http:", "https:"].includes(candidate.protocol) && !candidate.username && !candidate.password;
  } catch {
    return false;
  }
}

function normalizeExplorerUrl(input: string) {
  try {
    const url = new URL(input);
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

const GENERIC_REGISTRATION_EXPLORER_INSPECTOR_SOURCE = String.raw`
function() {
  const baseUrl = location.href;
  const stable = (value) => /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(value || "") ? value : null;
  const esc = (value) => {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(value);
    return String(value).replace(/["\\]/g, "\\$&");
  };
  const visible = (element) => {
    if (!(element instanceof Element)) return false;
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
  };
  const textOf = (element) => ((element.getAttribute("aria-label") || element.getAttribute("title") || element.textContent || element.getAttribute("value") || "") + "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  const allElements = () => {
    const out = [];
    const walk = (root) => {
      for (const element of Array.from(root.querySelectorAll("*"))) {
        out.push(element);
        if (element.shadowRoot) walk(element.shadowRoot);
      }
    };
    walk(document);
    return out;
  };
  const elements = allElements();
  const selectorFor = (element) => {
    const id = stable(element.id);
    if (id) return "#" + esc(id);
    const name = stable(element.getAttribute("name"));
    const tag = element.tagName.toLowerCase();
    if (name && document.querySelectorAll(tag + "[name='" + esc(name) + "']").length === 1) return tag + "[name='" + esc(name) + "']";
    const role = stable(element.getAttribute("role"));
    if (role) {
      const label = stable((element.getAttribute("aria-label") || "").replace(/\s+/g, "-"));
      if (label) return tag + "[role=\"" + esc(role) + "\"][aria-label=\"" + esc(element.getAttribute("aria-label")) + "\"]";
    }
    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.body && parts.length < 5) {
      const currentTag = current.tagName.toLowerCase();
      const currentId = stable(current.id);
      if (currentId) {
        parts.unshift(currentTag + "#" + esc(currentId));
        break;
      }
      const parent = current.parentElement;
      if (!parent) break;
      const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
      const index = siblings.indexOf(current) + 1;
      parts.unshift(currentTag + ":nth-of-type(" + Math.max(index, 1) + ")");
      current = parent;
    }
    return parts.length ? parts.join(" > ") : tag;
  };
  const attrContext = (element) => [
    element.getAttribute("type"),
    element.getAttribute("name"),
    element.id,
    element.getAttribute("placeholder"),
    element.getAttribute("aria-label"),
    element.getAttribute("autocomplete"),
    element.getAttribute("class"),
    textOf(element),
    labelFor(element)
  ].filter(Boolean).join(" ").toLowerCase();
  const labelFor = (element) => {
    const id = element.id;
    if (id) {
      const label = document.querySelector("label[for='" + esc(id) + "']");
      if (label) return textOf(label);
    }
    const closest = element.closest("label");
    return closest ? textOf(closest) : "";
  };
  const isHidden = (element) => {
    if (element instanceof HTMLInputElement && element.type.toLowerCase() === "hidden") return true;
    return element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true" || !visible(element);
  };
  const isFillable = (element) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) return false;
    if (isHidden(element) || element.hasAttribute("disabled") || element.hasAttribute("readonly")) return false;
    if (element instanceof HTMLInputElement) {
      const type = (element.getAttribute("type") || "text").toLowerCase();
      return !["submit", "button", "image", "reset", "hidden", "file", "range", "color"].includes(type);
    }
    return true;
  };
  const fieldScore = (element, kind) => {
    if (!isFillable(element)) return 0;
    const context = attrContext(element);
    const type = element instanceof HTMLInputElement ? (element.getAttribute("type") || "text").toLowerCase() : element.tagName.toLowerCase();
    if (/csrf|token|nonce|honeypot|captcha|recaptcha|turnstile/.test(context)) return 0;
    if (kind === "email") return type === "email" ? 20 : /e-?mail|mail/.test(context) && !/website|url|homepage/.test(context) ? 12 : 0;
    if (kind === "password") return type === "password" && !/confirm|repeat|again|verify/.test(context) ? 20 : 0;
    if (kind === "password_confirmation") return type === "password" && /confirm|repeat|again|verify|password.?2|password_confirm/.test(context) ? 20 : 0;
    if (kind === "username") return /user.?name|display.?name|screen.?name|login|handle|nickname|\bname\b/.test(context) && type !== "password" && type !== "email" ? 10 : 0;
    return 0;
  };
  const bestField = (controls, kind, except) => {
    const ranked = controls
      .filter((control) => !except.has(control))
      .map((control) => ({ control, score: fieldScore(control, kind) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
    const best = ranked[0]?.control;
    return best ? {
      selector: selectorFor(best),
      kind,
      required: best.hasAttribute("required") || best.getAttribute("aria-required") === "true",
      label: labelFor(best) || undefined
    } : undefined;
  };
  const isConsentCheckbox = (element) => {
    if (!(element instanceof HTMLInputElement) || (element.getAttribute("type") || "").toLowerCase() !== "checkbox") return false;
    const context = attrContext(element);
    if (/newsletter|marketing|promo|updates/.test(context) && !/terms|privacy|policy|agree|consent|tos/.test(context)) return false;
    return element.hasAttribute("required") || /terms|privacy|policy|agree|consent|tos|rules/.test(context);
  };
  const submitScore = (element) => {
    if (!(element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element.getAttribute("role") === "button")) return 0;
    if (isHidden(element) || element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true") return 0;
    const type = element instanceof HTMLButtonElement ? (element.getAttribute("type") || "submit").toLowerCase() :
      element instanceof HTMLInputElement ? (element.getAttribute("type") || "text").toLowerCase() : "button";
    if (element instanceof HTMLInputElement && !["submit", "button", "image"].includes(type)) return 0;
    if (["reset", "image"].includes(type)) return 0;
    const context = attrContext(element);
    if (/forgot|reset|recover|delete|remove|cancel/.test(context)) return 0;
    let score = ["submit", "button"].includes(type) || element.getAttribute("role") === "button" ? 4 : 0;
    if (/sign.?up|signup|register|registration|join|create.?account/.test(context)) score += 12;
    if (/continue|next|get.?started|finish/.test(context)) score += 6;
    if (/login|sign.?in|log.?in/.test(context) && !/sign.?up|register|create/.test(context)) score -= 8;
    return score;
  };
  const containerKind = (element) => {
    if (element.tagName.toLowerCase() === "form") return "form";
    const role = (element.getAttribute("role") || "").toLowerCase();
    const cls = (element.getAttribute("class") || "").toLowerCase();
    if (role === "form") return "role_form";
    if (element.tagName.toLowerCase() === "dialog" || role === "dialog") return "dialog";
    if (/modal|popup|overlay/.test(cls)) return "modal";
    if (/wizard|stepper|signup|register|create-account/.test(cls)) return "wizard";
    return "page_controls";
  };
  const isCandidateContainer = (element) => {
    const kind = containerKind(element);
    if (kind !== "page_controls") return element.querySelectorAll("input, textarea, select, button, [role='button']").length > 0;
    return false;
  };
  const containers = elements.filter(isCandidateContainer);
  if (!containers.length) containers.push(document.body);
  const formCandidates = containers.map((container, index) => {
    const controls = Array.from(container.querySelectorAll("input, textarea, select"));
    const used = new Set();
    const firstBySelector = (selector) => {
      try { return container.querySelector(selector); } catch { return null; }
    };
    const email = bestField(controls, "email", used);
    if (email) used.add(firstBySelector(email.selector));
    const password = bestField(controls, "password", used);
    if (password) used.add(firstBySelector(password.selector));
    const passwordConfirmation = bestField(controls, "password_confirmation", used);
    if (passwordConfirmation) used.add(firstBySelector(passwordConfirmation.selector));
    const username = bestField(controls, "username", used);
    const submitRanked = Array.from(container.querySelectorAll("button, input, [role='button']"))
      .map((control) => ({ control, score: submitScore(control) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score);
    const submit = submitRanked[0]?.control;
    const requiredCheckboxSelectors = Array.from(container.querySelectorAll("input[type='checkbox']"))
      .filter(isConsentCheckbox)
      .map(selectorFor)
      .slice(0, 5);
    const acceptedSelectors = new Set([email, password, passwordConfirmation, username].filter(Boolean).map((field) => field.selector));
    for (const selector of requiredCheckboxSelectors) acceptedSelectors.add(selector);
    const unsupportedRequiredControlSelectors = controls
      .filter((control) => (control.hasAttribute("required") || control.getAttribute("aria-required") === "true") && !acceptedSelectors.has(selectorFor(control)))
      .filter((control) => !isHidden(control) && !/csrf|token|nonce|captcha|recaptcha|turnstile/.test(attrContext(control)))
      .map(selectorFor)
      .slice(0, 10);
    const context = [
      location.pathname,
      location.search,
      container.id,
      container.getAttribute("name"),
      container.getAttribute("class"),
      container.getAttribute("aria-label"),
      textOf(container)
    ].filter(Boolean).join(" ").toLowerCase();
    const registrationContext = /sign.?up|signup|register|registration|join|create.?account|new.?account|get.?started/.test(context);
    const loginOnly = /login|sign.?in|log.?in/.test(context) && !registrationContext;
    const hasNext = submitRanked.some((item) => /continue|next|get.?started|finish/.test(attrContext(item.control)));
    const emailFirst = Boolean((email || username) && !password && hasNext);
    let score = 0;
    if (registrationContext) score += 18;
    if (email) score += 20;
    if (password) score += 20;
    if (username) score += 8;
    if (passwordConfirmation) score += 4;
    if (submit) score += 8;
    if (requiredCheckboxSelectors.length) score += 2;
    if (emailFirst) score += 8;
    if (loginOnly) score -= 18;
    if (unsupportedRequiredControlSelectors.length) score -= 15;
    const captchaDetected = Boolean(container.querySelector(".g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey], textarea[name='g-recaptcha-response'], textarea[name='h-captcha-response'], input[name='cf-turnstile-response'], iframe[src*='captcha' i]"));
    if (captchaDetected) score -= 4;
    const formAction = container.tagName.toLowerCase() === "form" ? new URL(container.getAttribute("action") || location.href, location.href).toString() : null;
    const formMethod = container.tagName.toLowerCase() === "form" ? (container.getAttribute("method") ?? "get").trim().toLowerCase() : null;
    const confidence = Math.max(0, Math.min(100, score + (registrationContext ? 20 : 0)));
    return {
      id: String(index + 1),
      pageUrl: location.href,
      depth: 0,
      path: [],
      formKind: containerKind(container),
      formSelector: container === document.body ? null : selectorFor(container),
      formAction,
      formMethod,
      confidence,
      score,
      evidence: [
        containerKind(container),
        registrationContext ? "registration_context" : "",
        emailFirst ? "email_first_or_username_first" : "",
        captchaDetected ? "captcha_detected" : "",
        textOf(container)
      ].filter(Boolean).slice(0, 6),
      fields: {
        ...(email ? { email } : {}),
        ...(password ? { password } : {}),
        ...(passwordConfirmation ? { passwordConfirmation } : {}),
        ...(username ? { username } : {})
      },
      requiredCheckboxSelectors,
      unsupportedRequiredControlSelectors,
      submitSelector: submit ? selectorFor(submit) : null,
      captchaDetected,
      emailFirst,
      multiStep: emailFirst
    };
  }).filter((candidate) => candidate.score > 0).sort((a, b) => b.score - a.score).slice(0, 8);
  const actionElements = elements.filter((element) => {
    if (!visible(element) || element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true") return false;
    const tag = element.tagName.toLowerCase();
    return tag === "a" || tag === "button" || element.getAttribute("role") === "button" || (element instanceof HTMLInputElement && ["button", "submit"].includes((element.getAttribute("type") || "").toLowerCase()));
  });
  const registrationActionScore = (element) => {
    const label = textOf(element);
    const href = element instanceof HTMLAnchorElement ? element.href : element.getAttribute("href") || "";
    const context = [label, href, element.id, element.getAttribute("class"), element.getAttribute("aria-label")].filter(Boolean).join(" ").toLowerCase();
    let score = 0;
    if (/sign.?up|signup|register|registration|create.?account|create.?profile|new.?account/.test(context)) score += 28;
    if (/\bjoin\b|get.?started/.test(context)) score += 18;
    if (/login|log.?in|sign.?in/.test(context)) score += 10;
    if (/continue|next/.test(context)) score += /sign.?up|register|join|account/.test(document.body.textContent || "") ? 10 : 2;
    if (/newsletter|pricing|plans|career|job|event|webinar|download|oauth|google|facebook|apple/.test(context)) score -= 12;
    if (/logout|delete|remove|cancel|forgot|reset|recover/.test(context)) score -= 20;
    return score;
  };
  const hrefFor = (element) => {
    try {
      const raw = element instanceof HTMLAnchorElement ? element.getAttribute("href") || "" : element.getAttribute("href");
      return raw ? new URL(raw, baseUrl).toString() : "";
    } catch {
      return "";
    }
  };
  const actions = actionElements.map((element) => {
    const href = hrefFor(element);
    const tag = element.tagName.toLowerCase();
    const type = element instanceof HTMLButtonElement || element instanceof HTMLInputElement ? (element.getAttribute("type") || (tag === "button" ? "submit" : "text")).toLowerCase() : "";
    const insideForm = Boolean(element.closest("form"));
    const safeClick = tag !== "a" && !href && !insideForm && !["submit", "reset", "image"].includes(type);
    return {
      kind: href ? "link" : "click",
      selector: selectorFor(element),
      label: textOf(element) || undefined,
      href: href || undefined,
      score: registrationActionScore(element),
      safeClick
    };
  }).filter((action) => action.score > 0 && (action.kind === "link" || action.safeClick))
    .sort((a, b) => b.score - a.score)
    .slice(0, 16)
    .map(({ safeClick, ...action }) => action);
  return {
    title: document.title || undefined,
    actions,
    formCandidates
  };
}
`;

export const inspectGenericRegistrationExplorerDocumentInBrowser = new Function(
  `return (${GENERIC_REGISTRATION_EXPLORER_INSPECTOR_SOURCE});`
)() as () => BrowserExplorerSnapshot;
