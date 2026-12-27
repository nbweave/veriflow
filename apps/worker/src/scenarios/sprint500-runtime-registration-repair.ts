import type { Page } from "playwright";
import type {
  Sprint500RegistrationAdditionalField,
  Sprint500RegistrationCaptchaContract,
  Sprint500RegistrationCheckbox,
  Sprint500RegistrationField,
  Sprint500RegistrationMap,
  Sprint500RegistrationSubmit
} from "./sprint500-registration-executor";

interface RuntimeRegistrationSnapshot {
  version: 1;
  fields: {
    email: Sprint500RegistrationField | null;
    password: Sprint500RegistrationField | null;
    passwordConfirmation: Sprint500RegistrationField | null;
    username: Sprint500RegistrationField | null;
  };
  submit: Sprint500RegistrationSubmit | null;
  additionalFields: Sprint500RegistrationAdditionalField[];
  requiredCheckboxes: Sprint500RegistrationCheckbox[];
  captcha: Sprint500RegistrationCaptchaContract | null;
  captchaDetectedKind: string | null;
  unresolvedRequiredControls: string[];
}

export interface Sprint500RuntimeRegistrationRepair {
  map: Sprint500RegistrationMap;
  captchaDetectedKind: string | null;
  unresolvedRequiredControls: string[];
}

/**
 * Advances a strict identity-only first step used by SPA and hosted signup
 * flows. It only acts when the page itself has strong registration evidence,
 * contains no password field yet, and exposes a same-form Continue/Next
 * control. This avoids treating newsletter and contact forms as registration.
 */
export async function advanceSprint500RegistrationIdentityStep(
  page: Page,
  session: { email: string; username?: string },
  warnings: string[]
) {
  const contract = await page.evaluate(() => {
    const roots: Array<Document | ShadowRoot> = [document];
    for (let index = 0; index < roots.length; index += 1) {
      for (const element of Array.from(roots[index]!.querySelectorAll("*"))) {
        if (element.shadowRoot && !roots.includes(element.shadowRoot)) roots.push(element.shadowRoot);
      }
    }
    const deepQueryAll = (selector: string) => roots.flatMap((root) => {
      try {
        return Array.from(root.querySelectorAll(selector));
      } catch {
        return [];
      }
    });
    const visible = (element: Element | null) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const escape = (value: string) => globalThis.CSS?.escape
      ? globalThis.CSS.escape(value)
      : value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const selectorFor = (element: Element, scope: Element) => {
      const tag = element.tagName.toLowerCase();
      const id = element.id.trim();
      if (id) {
        const selector = `${tag}#${escape(id)}`;
        if (deepQueryAll(selector).length === 1) return selector;
      }
      const name = element.getAttribute("name")?.trim();
      if (name) {
        const selector = `${tag}[name='${escape(name)}']`;
        if (document.querySelectorAll(selector).length === 1) return selector;
        const scopeId = scope.id.trim();
        if (scopeId) {
          const scoped = `${scope.tagName.toLowerCase()}#${escape(scopeId)} ${selector}`;
          if (deepQueryAll(scoped).length === 1) return scoped;
        }
      }
      const segments: string[] = [];
      let current: Element | null = element;
      while (current && current !== scope) {
        const parent: Element | null = current.parentElement;
        if (!parent) return null;
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
        const position = siblings.indexOf(current) + 1;
        segments.unshift(siblings.length > 1
          ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
          : current.tagName.toLowerCase());
        current = parent;
      }
      const scopeId = scope.id.trim();
      if (scopeId) {
        const selector = `${scope.tagName.toLowerCase()}#${escape(scopeId)} > ${segments.join(" > ")}`;
        return deepQueryAll(selector).length === 1 ? selector : null;
      }
      current = scope;
      while (current && current !== document.body) {
        const parent: Element | null = current.parentElement;
        if (!parent) return null;
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
        const position = siblings.indexOf(current) + 1;
        segments.unshift(siblings.length > 1
          ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
          : current.tagName.toLowerCase());
        current = parent;
      }
      const selector = `body > ${segments.join(" > ")}`;
      return deepQueryAll(selector).length === 1 ? selector : null;
    };
    const signal = (element: Element) => [
      element.getAttribute("name"),
      element.id,
      element.getAttribute("placeholder"),
      element.getAttribute("autocomplete"),
      element.getAttribute("aria-label"),
      element instanceof HTMLInputElement && element.labels
        ? Array.from(element.labels).map((label) => label.textContent ?? "").join(" ")
        : null,
      element.textContent
    ].filter(Boolean).join(" ").toLowerCase();
    const registrationWords =
      /register|registration|sign.?up|create.?account|join|регистрац|создать.*аккаунт|inscri|cr[ée]er.*compte|registrier|konto.*erstell|registrarse|crear.*cuenta|cadastre|criar.*conta|注册|创建账户|新規登録/;
    const routeSignal = `${location.pathname} ${location.search} ${document.title}`.toLowerCase();
    const scopes = deepQueryAll("form, [role='form'], [role='dialog'], main")
      .filter(visible)
      .map((scope, index) => {
        const scopeSignal = `${signal(scope)} ${routeSignal}`;
        if (!registrationWords.test(scopeSignal)) return null;
        if (/newsletter|subscribe|contact|search|mailing.?list|unsubscribe/.test(scopeSignal)) return null;
        const passwords = Array.from(scope.querySelectorAll("input[type='password']")).filter(visible);
        if (passwords.length) return null;
        const identities = Array.from(scope.querySelectorAll<HTMLInputElement>(
          "input[type='email'], input[autocomplete='email'], input[autocomplete='username'], input[type='text'], input:not([type])"
        )).filter((element) => visible(element) &&
          /e-?mail|user.?name|login|account|почт|пользоват|correo|courriel|benutzer|usuario|utilisateur|邮箱|电子邮件|账号/.test(signal(element)));
        const submits = Array.from(scope.querySelectorAll<HTMLElement>(
          "button, input[type='submit'], input[type='button'], [role='button']"
        )).filter((element) => visible(element) &&
          /continue|next|proceed|start|sign.?up|register|create|join|далее|продолж|weiter|suivant|continuar|siguiente|继续|下一步/.test(signal(element)));
        const identity = identities.find((element) =>
          element.type === "email" || /e-?mail|почт|correo|courriel|邮箱|电子邮件/.test(signal(element))
        ) ?? identities[0];
        return identity && submits[0]
          ? { scope, identity, submit: submits[0], score: 100 - index }
          : null;
      })
      .filter((entry): entry is {
        scope: Element;
        identity: HTMLInputElement;
        submit: HTMLElement;
        score: number;
      } => Boolean(entry))
      .sort((left, right) => right.score - left.score)[0];
    if (!scopes) return null;
    const identitySelector = selectorFor(scopes.identity, scopes.scope);
    const submitSelector = selectorFor(scopes.submit, scopes.scope);
    const identitySignal = signal(scopes.identity);
    return identitySelector && submitSelector
      ? {
          identitySelector,
          submitSelector,
          identityKind: scopes.identity.type === "email" ||
            /e-?mail|почт|correo|courriel|邮箱|电子邮件/.test(identitySignal)
            ? "email"
            : "username"
        }
      : null;
  }).catch(() => null);
  if (!contract) return false;
  const identity = page.locator(contract.identitySelector).first();
  const submit = page.locator(contract.submitSelector).first();
  if (
    !(await identity.isVisible().catch(() => false)) ||
    !(await submit.isVisible().catch(() => false))
  ) return false;
  await identity.fill(contract.identityKind === "username"
    ? session.username ?? session.email
    : session.email);
  await identity.dispatchEvent("input").catch(() => undefined);
  await identity.dispatchEvent("change").catch(() => undefined);
  await submit.click({ timeout: 5_000, noWaitAfter: true });
  await page.waitForTimeout(1_000);
  warnings.push(`Advanced a dynamic registration identity step (${contract.identityKind}).`);
  return true;
}

/**
 * Revalidates a persisted registration contract against the live DOM. The
 * persisted selectors remain the safety boundary, while this repair replaces
 * only selectors that now point to a hidden/wrong control and discovers
 * standard required controls inside the same registration form.
 */
export async function repairSprint500RuntimeRegistrationMap(
  page: Page,
  map: Sprint500RegistrationMap,
  warnings: string[]
): Promise<Sprint500RuntimeRegistrationRepair> {
  let snapshot: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    snapshot = await page.evaluate(runtimeRegistrationSnapshot, map).catch(() => null);
    if (
      isRuntimeSnapshot(snapshot) &&
      !snapshot.unresolvedRequiredControls.includes("registration_form_not_found")
    ) {
      break;
    }
    if (attempt < 4) await page.waitForTimeout(750);
  }
  if (!isRuntimeSnapshot(snapshot)) {
    return {
      map,
      captchaDetectedKind: null,
      unresolvedRequiredControls: ["runtime_registration_snapshot_unavailable"]
    };
  }

  const fields = {
    email: snapshot.fields.email ?? map.fields.email,
    password: snapshot.fields.password ?? map.fields.password,
    ...(snapshot.fields.username ? { username: snapshot.fields.username } : {}),
    ...(snapshot.fields.passwordConfirmation
      ? { passwordConfirmation: snapshot.fields.passwordConfirmation }
      : {})
  };
  reportSelectorRepair("email", map.fields.email, fields.email, warnings);
  reportSelectorRepair("password", map.fields.password, fields.password, warnings);
  reportSelectorRepair("username", map.fields.username, fields.username, warnings);
  reportSelectorRepair(
    "passwordConfirmation",
    map.fields.passwordConfirmation,
    fields.passwordConfirmation,
    warnings
  );
  reportSelectorRepair("submit", map.submit, snapshot.submit ?? map.submit, warnings);

  const repairedMap: Sprint500RegistrationMap = {
    ...map,
    fields,
    submit: snapshot.submit ?? map.submit,
    additionalFields: snapshot.additionalFields,
    requiredCheckboxes: snapshot.requiredCheckboxes
  };
  if (snapshot.captcha) repairedMap.captcha = snapshot.captcha;
  else if (snapshot.captchaDetectedKind) delete repairedMap.captcha;

  return {
    map: repairedMap,
    captchaDetectedKind: snapshot.captchaDetectedKind,
    unresolvedRequiredControls: snapshot.unresolvedRequiredControls
  };
}

/**
 * Opens a fresh, same-site registration link when a persisted map currently
 * lands on a login or marketing surface. OAuth buttons and external links are
 * intentionally excluded.
 */
export async function openFreshSprint500RegistrationSurface(
  page: Page,
  warnings: string[],
  map?: Sprint500RegistrationMap
) {
  const hasLiveRegistrationForm = async () => {
    if (!map) return true;
    const snapshot = await page.evaluate(runtimeRegistrationSnapshot, map).catch(() => null);
    if (
      isRuntimeSnapshot(snapshot) &&
      !snapshot.unresolvedRequiredControls.includes("registration_form_not_found")
    ) return true;
    return page.evaluate(() => {
      const visible = (element: Element) => {
        if (!(element instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" &&
          Number(style.opacity || "1") > 0 && rect.width > 0 && rect.height > 0;
      };
      const pageSignal = `${location.pathname} ${location.search} ${document.title} ${document.body?.innerText.slice(0, 8_000) ?? ""}`.toLowerCase();
      if (
        !/register|registration|sign.?up|create.?account|join|регистрац|inscri|registrier|registrarse|cadastre|注册|新規登録/.test(pageSignal) ||
        /newsletter|mailing.?list|unsubscribe/.test(pageSignal)
      ) return false;
      const identity = Array.from(document.querySelectorAll(
        "input[type='email'], input[autocomplete='email'], input[autocomplete='username']"
      )).some(visible);
      const next = Array.from(document.querySelectorAll(
        "button, input[type='submit'], input[type='button'], [role='button']"
      )).some((element) => visible(element) &&
        /continue|next|proceed|start|sign.?up|register|create|join|далее|продолж|weiter|suivant|continuar|siguiente|继续|下一步/i.test(
          `${element.textContent ?? ""} ${element.getAttribute("value") ?? ""} ${element.getAttribute("aria-label") ?? ""}`
        ));
      return identity && next;
    }).catch(() => false);
  };
  const findTargets = () => page.evaluate(() => {
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    const targetDomain = location.hostname.toLowerCase().replace(/^www\./, "");
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(
      "a[href], [data-href], [data-url], [data-action], form[action]"
    ))
      .filter(visible)
      .map((element, index) => {
        const rawTarget = element instanceof HTMLAnchorElement
          ? element.href
          : element instanceof HTMLFormElement
            ? element.action
            : element.getAttribute("data-href") ??
              element.getAttribute("data-url") ??
              element.getAttribute("data-action");
        if (!rawTarget) return null;
        let url: URL;
        try {
          url = new URL(rawTarget, location.href);
        } catch {
          return null;
        }
        const host = url.hostname.toLowerCase().replace(/^www\./, "");
        const text = [
          element.textContent,
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          element.getAttribute("name"),
          element.id,
          url.pathname,
          url.search,
          url.hash
        ].filter(Boolean).join(" ").toLowerCase();
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        if (!(host === targetDomain || host.endsWith(`.${targetDomain}`) || targetDomain.endsWith(`.${host}`))) return null;
        if (/google|facebook|apple|github|twitter|linkedin|oauth|sso/.test(text)) return null;
        let score = 0;
        if (
          /register|registration|sign.?up|create.?account|join now|continue with (?:e-?mail|username)|use (?:e-?mail|username)|регистрац|создать.*аккаунт|inscri|cr[ée]er.*compte|registrier|konto.*erstell|registrarse|crear.*cuenta|cadastre|criar.*conta|注册|创建账户|新規登録/.test(text)
        ) score += 100;
        if (/get started|start free|free account|join/.test(text)) score += 40;
        if (/register|registration|sign.?up|signup|create-account|join|user\/new|users\/sign_up/.test(url.pathname.toLowerCase())) score += 40;
        if (/login|sign.?in|forgot|reset|pricing|subscribe|unsubscribe/.test(text)) score -= 100;
        return score > 0 ? { url: url.href, score, index } : null;
      })
      .filter((candidate): candidate is { url: string; score: number; index: number } => Boolean(candidate))
      .sort((left, right) => right.score - left.score || left.index - right.index)
      .filter((candidate, index, all) => all.findIndex((item) => item.url === candidate.url) === index)
      .slice(0, 8);
    return candidates.map((candidate) => candidate.url);
  }).catch(() => []);

  const openTargets = async () => {
    const targets = await findTargets();
    for (const target of Array.isArray(targets) ? targets : []) {
      if (typeof target !== "string" || !/^https?:\/\//i.test(target) || target === page.url()) continue;
      const response = await page.goto(target, { waitUntil: "domcontentloaded" }).catch(() => null);
      if (response && response.status() >= 400) continue;
      await page.waitForTimeout(500);
      if (!(await hasLiveRegistrationForm())) continue;
      warnings.push(`Fresh same-site registration surface opened: ${new URL(target).pathname}`);
      return true;
    }
    return false;
  };

  const clickRegistrationButton = async () => {
    const button = page.getByRole("button", {
      name: /register|registration|sign.?up|create (?:an )?account|join now|get started|start free|continue with (?:e-?mail|username)|use (?:e-?mail|username)|регистрац|создать.*аккаунт|inscri|cr[ée]er.*compte|registrier|konto.*erstell|registrarse|crear.*cuenta|cadastre|criar.*conta|注册|创建账户|新規登録/i
    }).first();
    if (!(await button.isVisible().catch(() => false))) return false;
    const clicked = await button.click({ timeout: 5_000, noWaitAfter: true }).then(() => true, () => false);
    if (!clicked) return false;
    await page.waitForTimeout(1_000);
    if (!(await hasLiveRegistrationForm())) return false;
    warnings.push("Fresh registration surface opened through a same-page registration control.");
    return true;
  };
  if (await clickRegistrationButton()) return true;
  if (await openTargets()) return true;

  let origin: string | null = null;
  try {
    origin = new URL(page.url()).origin;
  } catch {
    origin = null;
  }
  if (!origin) return false;

  if (new URL(page.url()).pathname !== "/") {
    await page.goto(origin, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    if (await clickRegistrationButton()) return true;
    if (await openTargets()) return true;
  }

  if (!map) return false;
  for (const path of [
    "/register",
    "/registration",
    "/signup",
    "/sign-up",
    "/join",
    "/account/register",
    "/account/signup",
    "/users/sign_up",
    "/user/register",
    "/user/new",
    "/auth/register"
  ]) {
    const target = new URL(path, origin).href;
    await page.goto(target, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    if (await hasLiveRegistrationForm()) {
      warnings.push(`Fresh registration surface recovered through standard route: ${path}`);
      return true;
    }
  }
  return false;
}

export async function liveRegistrationValidityIssues(page: Page, submitSelector: string) {
  const issues = await page.evaluate((selector) => {
    let submit: Element | null = null;
    try {
      submit = document.querySelector(selector);
    } catch {
      return ["submit_selector_invalid"];
    }
    const scope = submit?.closest("form, [role='form'], [role='dialog'], main, section") ?? submit?.parentElement;
    if (!(scope instanceof HTMLElement)) return [];
    return Array.from(scope.querySelectorAll("input, textarea, select"))
      .filter((control) => {
        const element = control as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        if (element.disabled) return false;
        if (element instanceof HTMLInputElement && ["hidden", "submit", "button", "image"].includes(element.type.toLowerCase())) {
          return false;
        }
        const identity = `${element.name} ${element.id} ${element.getAttribute("aria-label") ?? ""}`.toLowerCase();
        if (/captcha|recaptcha|hcaptcha|turnstile|cf-turnstile/.test(identity)) return false;
        return !element.checkValidity();
      })
      .slice(0, 12)
      .map((control) => {
        const element = control as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        const identity = element.name || element.id || element.getAttribute("aria-label") || element.tagName.toLowerCase();
        return `${identity}:${element.validationMessage || "invalid"}`.replace(/\s+/g, " ").slice(0, 240);
      });
  }, submitSelector).catch(() => []);
  return Array.isArray(issues) ? issues.map(String) : [];
}

export async function liveRegistrationFeedbackMessages(page: Page, submitSelector: string) {
  const messages = await page.evaluate((selector) => {
    let submit: Element | null = null;
    try {
      submit = document.querySelector(selector);
    } catch {
      return [];
    }
    const scope = submit?.closest("form, [role='form'], [role='dialog'], main, section") ?? submit?.parentElement;
    if (!(scope instanceof HTMLElement)) return [];
    const selectors = [
      "[role='alert']",
      "[aria-live='assertive']",
      "[aria-live='polite']",
      ".error",
      ".errors",
      ".alert-danger",
      ".invalid-feedback",
      ".field-error",
      ".form-error",
      ".validation-error",
      "[class*='error-message']"
    ];
    const visible = (element: Element) => {
      if (!(element instanceof HTMLElement)) return false;
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity || "1") > 0 &&
        rect.width > 0 &&
        rect.height > 0;
    };
    return Array.from(scope.querySelectorAll(selectors.join(",")))
      .filter(visible)
      .map((element) => (element.textContent ?? "").replace(/\s+/g, " ").trim())
      .filter((message) => message.length >= 2 && message.length <= 500)
      .filter((message) =>
        /error|invalid|required|must|already (?:exists|registered|taken)|failed|failure|wrong|incorrect|mismatch|not match|not available|too (?:short|long|weak)|please (?:enter|choose|select|provide|accept)|ошиб|невер|обязател|уже (?:существ|зарегистр)|не совпад|недоступ|erreur|invalide|obligatoire|existe d[ée]j[àa]|fehler|ung[üu]ltig|erforderlich|bereits vorhanden|error|inv[áa]lid|required|obligatorio|ya existe|erro|inv[áa]lid|obrigat[oó]ri|j[áa] existe|错误|无效|必填|已存在/i.test(message)
      )
      .filter((message, index, all) => all.indexOf(message) === index)
      .slice(0, 8);
  }, submitSelector).catch(() => []);
  return Array.isArray(messages) ? messages.map(String) : [];
}

function reportSelectorRepair(
  name: string,
  stored: { selector: string } | undefined,
  live: { selector: string } | undefined,
  warnings: string[]
) {
  if (!stored || !live || stored.selector === live.selector) return;
  warnings.push(`Live registration control repaired: ${name} ${stored.selector} -> ${live.selector}`);
}

function isRuntimeSnapshot(input: unknown): input is RuntimeRegistrationSnapshot {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const value = input as Partial<RuntimeRegistrationSnapshot>;
  return value.version === 1 &&
    Boolean(value.fields) &&
    Array.isArray(value.additionalFields) &&
    Array.isArray(value.requiredCheckboxes) &&
    Array.isArray(value.unresolvedRequiredControls);
}

function runtimeRegistrationSnapshot(storedMap: Sprint500RegistrationMap): RuntimeRegistrationSnapshot {
  const deepRoots: Array<Document | ShadowRoot> = [document];
  for (let index = 0; index < deepRoots.length; index += 1) {
    for (const element of Array.from(deepRoots[index]!.querySelectorAll("*"))) {
      if (element.shadowRoot && !deepRoots.includes(element.shadowRoot)) {
        deepRoots.push(element.shadowRoot);
      }
    }
  }
  const deepQueryAll = (selector: string) => deepRoots.flatMap((root) => {
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {
      return [];
    }
  });
  const visible = (element: Element | null) => {
    if (!(element instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" &&
      style.visibility !== "hidden" &&
      Number(style.opacity || "1") > 0 &&
      rect.width > 0 &&
      rect.height > 0;
  };
  const stable = (input: string | null) => {
    const value = input?.trim() ?? "";
    if (!value || value.length > 100 || /^\d+$/.test(value) || /^[a-f0-9]{20,}$/i.test(value)) return null;
    return value;
  };
  const escape = (value: string) => globalThis.CSS?.escape
    ? globalThis.CSS.escape(value)
    : value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const scopeSelector = (scope: Element) => {
    const tag = scope.tagName.toLowerCase();
    const id = stable(scope.id);
    if (id && deepQueryAll(`${tag}#${escape(id)}`).length === 1) return `${tag}#${escape(id)}`;
    const name = stable(scope.getAttribute("name"));
    if (name && deepQueryAll(`${tag}[name='${escape(name)}']`).length === 1) {
      return `${tag}[name='${escape(name)}']`;
    }
    const role = stable(scope.getAttribute("role"));
    if (role && deepQueryAll(`${tag}[role='${escape(role)}']`).length === 1) {
      return `${tag}[role='${escape(role)}']`;
    }
    return null;
  };
  const selectorFor = (element: Element, scope: Element) => {
    const tag = element.tagName.toLowerCase();
    const id = stable(element.id);
    if (id && deepQueryAll(`${tag}#${escape(id)}`).length === 1) return `${tag}#${escape(id)}`;
    const name = stable(element.getAttribute("name"));
    if (name) {
      const selector = `${tag}[name='${escape(name)}']`;
      const scoped = scope.querySelectorAll(selector);
      if (scoped.length === 1) {
        const prefix = scopeSelector(scope);
        if (prefix) return `${prefix} ${selector}`;
        if (deepQueryAll(selector).length === 1) return selector;
      }
    }
    const segments: string[] = [];
    let current: Element | null = element;
    while (current && current !== scope) {
      const parent: Element | null = current.parentElement;
      if (!parent) return null;
      const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
      const position = siblings.indexOf(current) + 1;
      segments.unshift(siblings.length > 1
        ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
        : current.tagName.toLowerCase());
      current = parent;
    }
    const prefix = scopeSelector(scope);
    if (!prefix) {
      current = scope;
      while (current && current !== document.body) {
        const parent: Element | null = current.parentElement;
        if (!parent) return null;
        const siblings = Array.from(parent.children).filter((item) => item.tagName === current!.tagName);
        const position = siblings.indexOf(current) + 1;
        segments.unshift(siblings.length > 1
          ? `${current.tagName.toLowerCase()}:nth-of-type(${position})`
          : current.tagName.toLowerCase());
        current = parent;
      }
    }
    const selector = `${prefix ? `${prefix} > ` : "body > "}${segments.join(" > ")}`;
    try {
      return selector && deepQueryAll(selector).length === 1 ? selector : null;
    } catch {
      return null;
    }
  };
  const identity = (element: Element) => {
    const input = element as HTMLInputElement;
    const label = input.labels
      ? Array.from(input.labels).map((item) => item.textContent || "").join(" ")
      : "";
    return [
      element.getAttribute("name"),
      element.id,
      element.getAttribute("placeholder"),
      element.getAttribute("autocomplete"),
      element.getAttribute("aria-label"),
      label
    ].filter(Boolean).join(" ").toLowerCase();
  };
  const textInput = (element: Element) => element instanceof HTMLInputElement &&
    !["hidden", "checkbox", "radio", "submit", "button", "image", "file"].includes(element.type.toLowerCase());
  const submitControl = (element: Element) =>
    element instanceof HTMLButtonElement ||
    (element instanceof HTMLInputElement && ["submit", "button", "image"].includes(element.type.toLowerCase())) ||
    element.getAttribute("role") === "button";
  const roleMatches = (element: Element, role: "email" | "password" | "username" | "passwordConfirmation" | "submit") => {
    if (!visible(element)) return false;
    const signal = identity(element);
    if (role === "submit") return submitControl(element) && !/login|sign.?in|search/.test(`${signal} ${element.textContent ?? ""}`.toLowerCase());
    if (!textInput(element)) return false;
    const input = element as HTMLInputElement;
    if (role === "password") return input.type.toLowerCase() === "password" && !/confirm|repeat|again|verify|pass2|pwd2/.test(signal);
    if (role === "passwordConfirmation") return input.type.toLowerCase() === "password" && /confirm|repeat|again|verify|pass2|pwd2/.test(signal);
    if (role === "email") {
      // Broken markup is common in older and SPA registration forms:
      // - a real type=email may use autocomplete=username;
      // - name=user[email] may coexist with a stale id=login-username.
      // Strong email evidence must win over those misleading username hints.
      return (input.type.toLowerCase() === "email" || input.autocomplete === "email" || /e-?mail/.test(signal)) &&
        !/confirm|repeat|again|verify/.test(signal);
    }
    return input.type.toLowerCase() !== "email" &&
      !/first.?name|last.?name|full.?name|company|e-?mail/.test(signal) &&
      (/user.?name|nickname|handle/.test(signal) || input.autocomplete === "username");
  };
  const storedControl = (
    selector: string | undefined,
    role: "email" | "password" | "username" | "passwordConfirmation" | "submit",
    scope: Element
  ) => {
    if (!selector) return null;
    try {
      return deepQueryAll(selector)
        .find((element) => scope.contains(element) && roleMatches(element, role)) ?? null;
    } catch {
      return null;
    }
  };
  const scoreScope = (scope: Element) => {
    if (!visible(scope)) return -100;
    const formAction = scope instanceof HTMLFormElement ? scope.action : "";
    const signal = `${scope.id} ${scope.getAttribute("name") ?? ""} ${formAction} ${scope.textContent ?? ""}`.toLowerCase();
    const passwords = Array.from(scope.querySelectorAll("input[type='password']")).filter(visible).length;
    const emails = Array.from(scope.querySelectorAll(
      "input[type='email'], input[name*='mail' i], input[id*='mail' i], input[autocomplete='email']"
    )).filter(visible).length;
    const submits = Array.from(scope.querySelectorAll(
      "button, input[type='submit'], input[type='button'], input[type='image'], [role='button']"
    ))
      .filter((element) => visible(element) && /register|sign.?up|create|join|continue|registr|регистрац|inscri|cr[ée]er|konto.*erstell|registrarse|cadastre|注册|新規登録/i.test(
        `${identity(element)} ${element.textContent ?? ""}`
      )).length;
    const registrationSignal =
      /register|registration|sign.?up|create.?account|join|registr|регистрац|inscri|cr[ée]er.*compte|konto.*erstell|registrarse|crear.*cuenta|cadastre|criar.*conta|注册|新規登録/.test(signal);
    const registrationRoute = /register|registration|sign.?up|signup|create-account|join/i.test(location.pathname);
    const loginSurface = /login|sign.?in/.test(`${scope.id} ${scope.getAttribute("name") ?? ""} ${formAction}`.toLowerCase());
    const persistedControlsLive = Boolean(
      storedControl(storedMap.fields.email?.selector, "email", scope) &&
      storedControl(storedMap.fields.password?.selector, "password", scope) &&
      storedControl(storedMap.submit?.selector, "submit", scope)
    );
    if (persistedControlsLive) {
      return 1_000 + (scope instanceof HTMLFormElement ? 2 : 0);
    }
    if (loginSurface && !submits && !registrationRoute) return -100;
    if (!passwords || (!registrationSignal && !registrationRoute)) return -100;
    return (registrationSignal ? 12 : 0) +
      (registrationRoute ? 8 : 0) +
      (passwords ? 6 : 0) +
      (emails ? 5 : 0) +
      (submits ? 5 : 0) +
      (scope instanceof HTMLFormElement ? 2 : 0) -
      (/forgot|reset.?password/.test(signal) ? 12 : 0) -
      (/login|sign.?in/.test(signal) && !registrationSignal ? 10 : 0);
  };
  const nativeForms = deepQueryAll("form").filter((element): element is HTMLFormElement =>
    element instanceof HTMLFormElement
  );
  const virtualScopes = deepQueryAll(
    "[role='form'], [role='dialog'], main, section, article, div"
  ).filter((candidate) => {
    if (!visible(candidate) || nativeForms.some((form) => form === candidate)) return false;
    const inputs = Array.from(candidate.querySelectorAll("input")).filter(visible);
    return inputs.some((input) => input instanceof HTMLInputElement && input.type.toLowerCase() === "password") &&
      inputs.some((input) => roleMatches(input, "email"));
  });
  const scope = [...nativeForms, ...virtualScopes]
    .map((candidate, index) => ({
      candidate,
      index,
      score: scoreScope(candidate),
      controls: candidate.querySelectorAll("input, textarea, select, button").length
    }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || left.controls - right.controls || left.index - right.index)[0]?.candidate ?? null;
  if (!scope) {
    return {
      version: 1,
      fields: { email: null, password: null, passwordConfirmation: null, username: null },
      submit: null,
      additionalFields: [],
      requiredCheckboxes: [],
      captcha: null,
      captchaDetectedKind: null,
      unresolvedRequiredControls: ["registration_form_not_found"]
    };
  }

  const inputs = Array.from(scope.querySelectorAll("input")).filter(visible);
  const pick = (role: "email" | "password" | "username" | "passwordConfirmation") => {
    const stored = storedControl(storedMap.fields[role]?.selector, role, scope);
    if (stored) return stored as HTMLInputElement;
    if (role === "email") {
      return inputs
        .map((input, index) => {
          if (!roleMatches(input, role)) return null;
          const inputSignal = identity(input);
          let score = input.type.toLowerCase() === "email" ? 20 : 0;
          if (/e-?mail/.test(inputSignal)) score += 40;
          if (/blog.?name|site.?name|account.?name/.test(inputSignal)) score -= 35;
          if (/user.?name/.test(inputSignal) && !/e-?mail/.test(inputSignal)) score -= 20;
          return { input, index, score };
        })
        .filter((entry): entry is { input: HTMLInputElement; index: number; score: number } => Boolean(entry))
        .sort((left, right) => right.score - left.score || left.index - right.index)[0]?.input ?? null;
    }
    return inputs.find((input) => roleMatches(input, role)) ?? null;
  };
  const email = pick("email");
  const passwordConfirmation = pick("passwordConfirmation");
  const password = pick("password");
  const username = pick("username");
  const storedSubmit = storedControl(storedMap.submit?.selector, "submit", scope);
  const submits = Array.from(scope.querySelectorAll(
    "button, input, [role='button']"
  )).filter((element) => roleMatches(element, "submit"));
  const submit = storedSubmit ?? submits.find((element) =>
    /register|sign.?up|create|join|continue|registr|регистрац|inscri|cr[ée]er|konto.*erstell|registrarse|cadastre|注册|新規登録/.test(`${identity(element)} ${element.textContent ?? ""}`.toLowerCase())
  ) ?? submits[0] ?? null;

  const detectedField = (element: Element | null, kind: string, optional = false): Sprint500RegistrationField | null => {
    if (!element) return null;
    const selector = selectorFor(element, scope);
    return selector ? { selector, kind, source: "detected", ...(optional ? { optional: true } : {}) } : null;
  };
  const detectedEmail = detectedField(email, "email");
  const detectedPassword = detectedField(password, "password");
  const detectedPasswordConfirmation = detectedField(passwordConfirmation, "password_confirmation", true);
  const detectedUsername = detectedField(username, "username", true);
  const detectedSubmitSelector = submit ? selectorFor(submit, scope) : null;
  const additionalFields: Sprint500RegistrationAdditionalField[] = [];
  const requiredCheckboxes: Sprint500RegistrationCheckbox[] = [];
  const unresolvedRequiredControls: string[] = [];
  if (!email) unresolvedRequiredControls.push("registration_email_not_found");
  else if (!detectedEmail) unresolvedRequiredControls.push("registration_email_selector_unavailable");
  if (!password) unresolvedRequiredControls.push("registration_password_not_found");
  else if (!detectedPassword) unresolvedRequiredControls.push("registration_password_selector_unavailable");
  if (!submit) unresolvedRequiredControls.push("registration_submit_not_found");
  else if (!detectedSubmitSelector) unresolvedRequiredControls.push("registration_submit_selector_unavailable");
  const accepted = new Set<Element>([email, password, passwordConfirmation, username, submit].filter(Boolean) as Element[]);
  const required = Array.from(scope.querySelectorAll(
    "input[required], textarea[required], select[required], [aria-required='true']"
  )).filter((control) => visible(control) && !accepted.has(control));
  const requiredSet = new Set(required);
  const consentCheckboxes = Array.from(scope.querySelectorAll("input[type='checkbox']")).filter((control) => {
    const signal = identity(control);
    const labelVisible = Array.from((control as HTMLInputElement).labels ?? []).some(visible);
    return (visible(control) || labelVisible) && (
      (control as HTMLInputElement).required ||
      control.getAttribute("aria-required") === "true" ||
      /terms|agreement|consent|privacy|policy|age|adult|accept/.test(signal)
    );
  });
  for (const checkbox of consentCheckboxes) {
    const selector = selectorFor(checkbox, scope);
    if (selector) {
      requiredCheckboxes.push({ selector, source: "detected", evidence: ["live runtime required consent"] });
      accepted.add(checkbox);
    }
  }
  const controlsToHandle = [...new Set(required)];

  const add = (
    element: Element,
    kind: string,
    inputMode: "fill" | "select" | "check",
    value?: string,
    valueSource?: "literal" | "session_email" | "session_username" | "session_password"
  ) => {
    const selector = selectorFor(element, scope);
    if (!selector) return false;
    const constrainedValue = value ? valueForLiveConstraints(element, value) : value;
    if (value && constrainedValue === null) return false;
    additionalFields.push({
      selector,
      name: element.getAttribute("name") || element.id || kind,
      kind,
      source: "detected",
      inputMode,
      ...(constrainedValue ? { value: constrainedValue } : {}),
      ...(valueSource ? { valueSource } : {})
    });
    accepted.add(element);
    return true;
  };
  const handledRadio = new Set<string>();
  let genericRequiredTextIndex = 0;
  for (const control of controlsToHandle) {
    if (accepted.has(control)) continue;
    const signal = identity(control);
    if (/captcha|recaptcha|hcaptcha|turnstile|security.?code/.test(signal)) continue;
    if (control instanceof HTMLInputElement) {
      const type = control.type.toLowerCase();
      if (type === "checkbox") continue;
      if (type === "radio") {
        const group = control.name || control.id;
        if (handledRadio.has(group)) continue;
        handledRadio.add(group);
        if (control.value && add(control, "radio", "check", control.value, "literal")) continue;
      }
      if (type === "email" && /confirm|repeat|verify|again/.test(signal)) {
        if (add(control, "email_confirmation", "fill", undefined, "session_email")) continue;
      }
      if (type === "email" && /user.?name|blog.?name|account.?name|site.?name/.test(signal)) {
        if (add(control, "email_like_username", "fill", undefined, "session_email")) continue;
      }
      if (type === "email") {
        if (add(control, "additional_email", "fill", undefined, "session_email")) continue;
      }
      if (type === "password" && /confirm|repeat|verify|again|pass2|pwd2/.test(signal)) {
        if (add(control, "password_confirmation", "fill", undefined, "session_password")) continue;
      }
      if (type === "password") {
        if (add(control, "additional_password", "fill", undefined, "session_password")) continue;
      }
      if (/first.?name|given.?name/.test(signal)) {
        if (add(control, "first_name", "fill", "Alex", "literal")) continue;
      }
      if (/last.?name|family.?name|surname/.test(signal)) {
        if (add(control, "last_name", "fill", "Morgan", "literal")) continue;
      }
      if (/full.?name|display.?name|(?:^|\s)name(?:$|\s)/.test(signal)) {
        if (add(control, "full_name", "fill", "Alex Morgan", "literal")) continue;
      }
      if (/company|organization|organisation/.test(signal)) {
        if (add(control, "organization", "fill", "Independent", "literal")) continue;
      }
      if (type === "url" || /website|web.?site|homepage|profile.?url|site.?url/.test(signal)) {
        if (add(control, "website", "fill", "https://example.test/brand/", "literal")) continue;
      }
      if (/zip|postal|postcode/.test(signal)) {
        if (add(control, "postal_code", "fill", "10001", "literal")) continue;
      }
      if (/city|town/.test(signal)) {
        if (add(control, "city", "fill", "New York", "literal")) continue;
      }
      if (type === "tel" || /phone|mobile|telephone/.test(signal)) {
        if (requiredSet.has(control)) {
          unresolvedRequiredControls.push("phone_required");
        }
        continue;
      }
      if (/security.{0,20}answer|secret.{0,20}answer|answer.{0,20}question/.test(signal)) {
        if (add(control, "security_answer", "fill", "Example", "literal")) continue;
      }
      if (/birth.?month|dob.?month|month.?of.?birth|(?:^|\s)month(?:$|\s)/.test(signal)) {
        if (add(control, "birth_month", "fill", "01", "literal")) continue;
      }
      if (/birth.?day|dob.?day|day.?of.?birth|(?:^|\s)day(?:$|\s)/.test(signal)) {
        if (add(control, "birth_day", "fill", "01", "literal")) continue;
      }
      if (/birth.?year|dob.?year|year.?of.?birth|(?:^|\s)year(?:$|\s)/.test(signal)) {
        if (add(control, "birth_year", "fill", "1990", "literal")) continue;
      }
      if (type === "date" || /birth|birthday|bday|dob/.test(signal)) {
        if (add(control, "birthdate", "fill", "1990-01-01", "literal")) continue;
      }
      if (/user.?name|nickname|handle/.test(signal)) {
        if (add(control, "username", "fill", undefined, "session_username")) continue;
      }
      if (
        ["text", "search", ""].includes(type) &&
        !/captcha|security|question|answer|invite|referral|coupon|tax|license|identity|passport|verification|otp|code/.test(signal)
      ) {
        const generic = genericRequiredTextIndex === 0
          ? { kind: "first_name", value: "Alex" }
          : genericRequiredTextIndex === 1
            ? { kind: "last_name", value: "Morgan" }
            : { kind: "profile_text", value: "Independent user" };
        genericRequiredTextIndex += 1;
        if (add(control, generic.kind, "fill", generic.value, "literal")) continue;
      }
    }
    if (control instanceof HTMLSelectElement) {
      const options = Array.from(control.options).filter((option) => !option.disabled && option.value.trim());
      const selected = options.find((option) => /prefer not|rather not|other/i.test(option.text))
        ?? options.find((option) => /united states|usa/i.test(option.text))
        ?? options[0];
      if (selected && add(control, /country/.test(signal) ? "country" : "select", "select", selected.value, "literal")) {
        continue;
      }
    }
    if (control instanceof HTMLTextAreaElement && /about|bio|reason|description|profile|introduction|comment/.test(signal)) {
      if (add(control, "profile_text", "fill", "Creating an account to use the service.", "literal")) continue;
    }
    if (requiredSet.has(control)) {
      unresolvedRequiredControls.push(
        `${control.tagName.toLowerCase()}:${control.getAttribute("type") ?? ""}:${control.getAttribute("name") ?? control.id ?? ""}`
      );
    }
  }

  const captchaRoot = scope.querySelector(
    ".h-captcha[data-sitekey], .g-recaptcha[data-sitekey], .cf-turnstile[data-sitekey], [data-hcaptcha-widget-id][data-sitekey], iframe[src*='hcaptcha.com'], iframe[src*='recaptcha'], iframe[src*='turnstile']"
  ) ? scope : document;
  const captchaNodes = Array.from(captchaRoot.querySelectorAll(
    ".h-captcha[data-sitekey], .g-recaptcha[data-sitekey], .cf-turnstile[data-sitekey], [data-hcaptcha-widget-id][data-sitekey]"
  ));
  const distinctCaptchaNodes = captchaNodes.filter((node, index, all) => {
    const signature = [
      node.getAttribute("data-sitekey"),
      /h-captcha|hcaptcha/.test(String(node.className).toLowerCase())
        ? "hcaptcha"
        : /turnstile/.test(String(node.className).toLowerCase())
          ? "turnstile"
          : "recaptcha_v2"
    ].join(":");
    return all.findIndex((candidate) => [
      candidate.getAttribute("data-sitekey"),
      /h-captcha|hcaptcha/.test(String(candidate.className).toLowerCase())
        ? "hcaptcha"
        : /turnstile/.test(String(candidate.className).toLowerCase())
          ? "turnstile"
          : "recaptcha_v2"
    ].join(":") === signature) === index;
  });
  const captchaNode = distinctCaptchaNodes.length === 1 ? distinctCaptchaNodes[0] : null;
  if (distinctCaptchaNodes.length > 1) unresolvedRequiredControls.push("captcha_multiple_widgets");
  const allCapturedContracts = ((window as typeof window & {
    __veriflowCaptchaContracts?: Array<{
      kind?: string;
      siteKey?: string;
      action?: string;
      responseSelector?: string;
      scopeSelector?: string;
    }>;
  }).__veriflowCaptchaContracts ?? []).filter((entry) =>
    Boolean(entry?.kind && entry.siteKey && entry.responseSelector)
  );
  const capturedContracts = allCapturedContracts.filter((entry) => {
    if (!entry.scopeSelector) return allCapturedContracts.length === 1;
    const capturedScope = deepQueryAll(entry.scopeSelector)[0] ?? null;
    return Boolean(
      capturedScope &&
      (capturedScope === scope || scope.contains(capturedScope) || capturedScope.contains(scope))
    );
  });
  const capturedContract = capturedContracts.length === 1 ? capturedContracts[0] : null;
  if (capturedContracts.length > 1) unresolvedRequiredControls.push("captcha_multiple_widgets");
  const captchaSignal = `${captchaNode?.className ?? ""} ${captchaNode?.getAttribute("data-hcaptcha-widget-id") ?? ""}`.toLowerCase();
  const humanVerificationSignal = `${scope.textContent ?? ""} ${document.body?.innerText.slice(0, 12_000) ?? ""}`.toLowerCase();
  const customInteractiveCaptcha = /verify (?:that )?you(?:'re| are) human|human verification|drag (?:the )?(?:circle|slider|puzzle)|slide (?:to )?(?:verify|complete)|провер(?:ьте|ка).{0,40}(?:человек|робот)|перетащите.{0,40}(?:круг|ползунок)|验证.{0,20}(?:人类|真人)|拖动.{0,20}(?:滑块|圆)/.test(
    humanVerificationSignal
  );
  const liveCaptchaDetectedKind = captchaNode
    ? /h-captcha|hcaptcha/.test(captchaSignal)
      ? "hcaptcha"
      : /turnstile/.test(captchaSignal)
        ? "turnstile"
        : "recaptcha_v2"
    : captchaRoot.querySelector("iframe[src*='hcaptcha.com'], textarea[name='h-captcha-response']")
      ? "hcaptcha"
      : captchaRoot.querySelector("iframe[src*='recaptcha'], textarea[name='g-recaptcha-response']")
        ? "recaptcha_v2"
      : captchaRoot.querySelector("iframe[src*='turnstile'], input[name='cf-turnstile-response']")
          ? "turnstile"
          : capturedContract?.kind ?? (customInteractiveCaptcha ? "unknown_captcha" : null);
  const storedCaptchaKind = String(storedMap.captcha?.kind ?? "").trim().toLowerCase().replace(/[-\s]+/g, "_");
  const captchaDetectedKind = liveCaptchaDetectedKind === "recaptcha_v2" &&
    ["recaptcha_v2_enterprise", "recaptcha_v3"].includes(storedCaptchaKind)
    ? storedCaptchaKind
    : liveCaptchaDetectedKind;
  const captchaFrame = captchaRoot.querySelector("iframe[src*='hcaptcha.com'], iframe[src*='recaptcha'], iframe[src*='turnstile']");
  let frameSiteKey: string | null = null;
  try {
    const frameUrl = captchaFrame?.getAttribute("src") ? new URL(captchaFrame.getAttribute("src")!, location.href) : null;
    frameSiteKey = frameUrl?.searchParams.get("sitekey") ?? frameUrl?.searchParams.get("k") ?? null;
  } catch {
    frameSiteKey = null;
  }
  const siteKey = captchaNode?.getAttribute("data-sitekey")?.trim() || frameSiteKey || capturedContract?.siteKey;
  const response = captchaDetectedKind === "hcaptcha"
    ? captchaRoot.querySelector("textarea[name='h-captcha-response']")
    : captchaDetectedKind === "turnstile"
      ? captchaRoot.querySelector("input[name='cf-turnstile-response']")
      : captchaDetectedKind
        ? captchaRoot.querySelector("textarea[name='g-recaptcha-response']")
        : null;
  const responseScope = response?.closest("form, [role='form'], [role='dialog'], main, section") ?? document.body;
  const responseSelector = response
    ? selectorFor(response, responseScope)
    : capturedContract?.responseSelector ?? null;
  const captcha = captchaDetectedKind && siteKey && responseSelector
    ? {
        kind: captchaDetectedKind,
        siteKey,
        responseSelector,
        ...(capturedContract?.scopeSelector ? { scopeSelector: capturedContract.scopeSelector } : {}),
        source: "detected",
        ...(capturedContract?.action ? { action: capturedContract.action } : {}),
        ...(storedMap.captcha?.isEnterprise === true ? { isEnterprise: true } : {})
      }
    : null;

  return {
    version: 1,
    fields: {
      email: detectedEmail,
      password: detectedPassword,
      passwordConfirmation: detectedPasswordConfirmation,
      username: detectedUsername
    },
    submit: detectedSubmitSelector
      ? { selector: detectedSubmitSelector, source: "detected", evidence: ["live runtime registration form"] }
      : null,
    additionalFields,
    requiredCheckboxes,
    captcha,
    captchaDetectedKind,
    unresolvedRequiredControls
  };

  function valueForLiveConstraints(element: Element, fallback: string) {
    if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) return fallback;
    let value = fallback;
    if (element instanceof HTMLInputElement && ["number", "range"].includes(element.type.toLowerCase())) {
      const numericFallback = Number(fallback);
      const min = element.min === "" ? null : Number(element.min);
      const max = element.max === "" ? null : Number(element.max);
      let numeric = Number.isFinite(numericFallback) ? numericFallback : Number.isFinite(min) ? min! : 1;
      if (Number.isFinite(min)) numeric = Math.max(numeric, min!);
      if (Number.isFinite(max)) numeric = Math.min(numeric, max!);
      value = String(numeric);
    }
    if (element instanceof HTMLInputElement && element.type.toLowerCase() === "date") {
      if (element.min && value < element.min) value = element.min;
      if (element.max && value > element.max) value = element.max;
    }
    if (element.maxLength > 0) value = value.slice(0, element.maxLength);
    if (element.minLength > 0 && value.length < element.minLength) {
      value = `${value}${"a".repeat(element.minLength - value.length)}`;
    }
    const pattern = element.getAttribute("pattern");
    if (!pattern) return value;
    let expression: RegExp;
    try {
      expression = new RegExp(`^(?:${pattern})$`);
    } catch {
      return null;
    }
    if (expression.test(value)) return value;
    const candidates = ["AlexMorgan", "veriflowuser", "10001", "19900101", "NewYork"];
    return candidates.find((candidate) => {
      const bounded = element.maxLength > 0 ? candidate.slice(0, element.maxLength) : candidate;
      return bounded.length >= Math.max(0, element.minLength) && expression.test(bounded);
    }) ?? null;
  }
}
