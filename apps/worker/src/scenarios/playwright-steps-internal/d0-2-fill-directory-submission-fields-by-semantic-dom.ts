import type { Page } from "playwright";
import type { PlaywrightLocatorInput } from "../semantic-locator";

export async function fillDirectorySubmissionFieldsBySemanticDom(
  page: Page,
  input: { titleValue: string; descriptionValue: string; plainUrl: string; linkHtml: string }
): Promise<{ titleFilled: boolean; descriptionFilled: boolean; linkFilled: boolean }> {
  const evaluate = (page as {
    evaluate?: (
      callback: (input: { titleValue: string; descriptionValue: string; plainUrl: string; linkHtml: string }) => {
        titleFilled: boolean;
        descriptionFilled: boolean;
        linkFilled: boolean;
      },
      input: { titleValue: string; descriptionValue: string; plainUrl: string; linkHtml: string }
    ) => Promise<{ titleFilled: boolean; descriptionFilled: boolean; linkFilled: boolean }>;
  }).evaluate;
  if (!evaluate) return { titleFilled: false, descriptionFilled: false, linkFilled: false };

  return evaluate
    .call(
      page,
      ({ titleValue, descriptionValue, plainUrl, linkHtml }) => {
        const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
        const visible = (element: Element) => {
          if (!(element instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
        };
        const disabled = (element: Element) =>
          (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) &&
          (element.disabled || (element instanceof HTMLInputElement && element.readOnly) || (element instanceof HTMLTextAreaElement && element.readOnly));
        const labelText = (element: Element) => {
          const pieces = [
            element.getAttribute("name"),
            element.getAttribute("id"),
            element.getAttribute("placeholder"),
            element.getAttribute("aria-label"),
            element.getAttribute("title"),
            element.getAttribute("data-testid"),
            element.getAttribute("data-test"),
            element.getAttribute("data-field"),
            element.getAttribute("data-name"),
            element.getAttribute("data-label"),
            element.getAttribute("class")
          ];

          for (const attributeName of ["aria-labelledby", "aria-describedby"]) {
            const refs = (element.getAttribute(attributeName) ?? "").split(/\s+/).filter(Boolean);
            for (const ref of refs) {
              const referenced = document.getElementById(ref);
              if (referenced) pieces.push(referenced.textContent ?? "");
            }
          }

          const id = element.getAttribute("id");
          if (id) {
            pieces.push(...Array.from(document.querySelectorAll(`label[for="${CSS.escape(id)}"]`)).map((label) => label.textContent ?? ""));
          }
          const closestLabel = element.closest("label");
          if (closestLabel) pieces.push(closestLabel.textContent ?? "");
          const previous = element.previousElementSibling;
          if (previous && previous.textContent && previous.textContent.length < 160) pieces.push(previous.textContent);
          const fieldContainer = element.closest(".field, .form-group, .form-row, .control, .input, .input-group, .field-wrapper, .form-field, li, p, div");
          if (fieldContainer) {
            pieces.push(
              ...Array.from(
                fieldContainer.querySelectorAll("label,.label,.form-label,.control-label,.hint,.description,.help,.form-help,.field-label,.field-title")
              ).map((item) => item.textContent ?? "")
            );
            if (fieldContainer.textContent && fieldContainer.textContent.length < 280) pieces.push(fieldContainer.textContent);
          }
          return normalize(pieces.filter(Boolean).join(" "));
        };
        const isSearchElement = (element: Element) => {
          if (/\b(search|searchtext|srchtext|query|find)\b/.test(labelText(element))) return true;
          const form = element.closest("form");
          if (!form) return false;
          const signature = normalize(
            [form.getAttribute("action"), form.getAttribute("name"), form.getAttribute("id"), form.getAttribute("class"), form.getAttribute("role")]
              .filter(Boolean)
              .join(" ")
          );
          return /\b(search|site-search|search-form|find)\b/.test(signature);
        };
        const editableElements = Array.from(document.querySelectorAll("input, textarea, [contenteditable='true']")).filter((element) => {
          if (!visible(element) || disabled(element) || isSearchElement(element)) return false;
          if (element instanceof HTMLInputElement) {
            const type = element.type.toLowerCase();
            if (["hidden", "submit", "button", "checkbox", "radio", "password", "email", "file", "image", "reset"].includes(type)) return false;
          }
          return true;
        });
        const setValue = (element: Element, textValue: string, htmlValue?: string) => {
          if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
            element.value = textValue;
            element.dispatchEvent(new Event("input", { bubbles: true }));
            element.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }
          if (element instanceof HTMLElement && element.isContentEditable) {
            element.innerHTML = htmlValue ?? textValue;
            element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertHTML", data: htmlValue ?? textValue }));
            element.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }
          return false;
        };
        const bestByScore = (scorer: (element: Element) => number, excluded: Set<Element> = new Set()) =>
          editableElements
            .filter((element) => !excluded.has(element))
            .map((element) => ({ element, score: scorer(element) }))
            .filter((item) => item.score > 0)
            .sort((left, right) => right.score - left.score)[0]?.element ?? null;
        const scoreLink = (element: Element) => {
          const text = labelText(element);
          let score = 0;
          if (element instanceof HTMLInputElement && element.type.toLowerCase() === "url") score += 100;
          if (/\b(website|web site|url|uri|link|site url|homepage|home page|product url|tool url|startup url|project url|resource url)\b/.test(text)) score += 85;
          if (/\b(email|password|username|login|title|name|description|summary)\b/.test(text)) score -= 90;
          return score;
        };
        const scoreTitle = (element: Element) => {
          const text = labelText(element);
          let score = 0;
          if (element instanceof HTMLInputElement) score += 20;
          if (/\b(title|name|product|tool|startup|project|listing|resource|app|company|site name)\b/.test(text)) score += 90;
          if (/\b(website|url|uri|link|email|password|username|login|description|summary|about)\b/.test(text)) score -= 90;
          return score;
        };
        const scoreDescription = (element: Element) => {
          const text = labelText(element);
          let score = 0;
          if (element instanceof HTMLTextAreaElement) score += 45;
          if (element instanceof HTMLElement && element.isContentEditable) score += 35;
          if (/\b(description|summary|about|details|overview|pitch|tagline|what is it|short intro|introduction)\b/.test(text)) score += 90;
          if (/\b(website|url|uri|link|email|password|username|login)\b/.test(text)) score -= 90;
          return score;
        };

        const used = new Set<Element>();
        const linkElement = bestByScore(scoreLink, used);
        const linkFilled = Boolean(linkElement && setValue(linkElement, plainUrl));
        if (linkElement) used.add(linkElement);

        const titleElement = bestByScore(scoreTitle, used);
        const titleFilled = Boolean(titleElement && setValue(titleElement, titleValue));
        if (titleElement) used.add(titleElement);

        const descriptionElement = bestByScore(scoreDescription, used);
        const descriptionFilled = Boolean(
          descriptionElement &&
            setValue(
              descriptionElement,
              linkFilled ? descriptionValue : `${descriptionValue}\n\n${plainUrl}`.trim(),
              linkFilled ? descriptionValue : `${descriptionValue}<br>${linkHtml}`.trim()
            )
        );

        return { titleFilled, descriptionFilled, linkFilled };
      },
      input
    )
    .catch(() => ({ titleFilled: false, descriptionFilled: false, linkFilled: false }));
}


export async function fillProfileFieldsBySemanticDom(
  page: Page,
  input: { descriptionValue: string; plainUrl: string; linkHtml: string }
): Promise<{ descriptionFilled: boolean; linkFilled: boolean; lowConfidenceFallback: boolean }> {
  const evaluate = (page as {
    evaluate?: (
      callback: (input: { descriptionValue: string; plainUrl: string; linkHtml: string }) => {
        descriptionFilled: boolean;
        linkFilled: boolean;
        lowConfidenceFallback: boolean;
      },
      input: { descriptionValue: string; plainUrl: string; linkHtml: string }
    ) => Promise<{ descriptionFilled: boolean; linkFilled: boolean; lowConfidenceFallback: boolean }>;
  }).evaluate;
  if (!evaluate) return { descriptionFilled: false, linkFilled: false, lowConfidenceFallback: false };

  return evaluate
    .call(
      page,
      ({ descriptionValue, plainUrl, linkHtml }) => {
        const normalize = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
        const visible = (element: Element) => {
          if (!(element instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
        };
        const disabled = (element: Element) =>
          (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) &&
          (element.disabled || (element instanceof HTMLInputElement && element.readOnly) || (element instanceof HTMLTextAreaElement && element.readOnly));
        const labelText = (element: Element) => {
          const pieces = [
            element.getAttribute("name"),
            element.getAttribute("id"),
            element.getAttribute("placeholder"),
            element.getAttribute("aria-label"),
            element.getAttribute("aria-description"),
            element.getAttribute("title"),
            element.getAttribute("autocomplete"),
            element.getAttribute("data-testid"),
            element.getAttribute("data-test"),
            element.getAttribute("data-field"),
            element.getAttribute("data-name"),
            element.getAttribute("data-label"),
            element.getAttribute("data-placeholder"),
            element.getAttribute("class")
          ];

          for (const attributeName of ["aria-labelledby", "aria-describedby"]) {
            const refs = (element.getAttribute(attributeName) ?? "").split(/\s+/).filter(Boolean);
            for (const ref of refs) {
              const referenced = document.getElementById(ref);
              if (referenced) pieces.push(referenced.textContent ?? "");
            }
          }

          const id = element.getAttribute("id");
          if (id) {
            pieces.push(...Array.from(document.querySelectorAll(`label[for="${CSS.escape(id)}"]`)).map((label) => label.textContent ?? ""));
          }
          const closestLabel = element.closest("label");
          if (closestLabel) pieces.push(closestLabel.textContent ?? "");
          const previous = element.previousElementSibling;
          if (previous && previous.textContent && previous.textContent.length < 160) pieces.push(previous.textContent);
          const fieldContainer = element.closest(
            ".field, .form-group, .form-row, .control, .input, .input-group, .field-wrapper, .form-field, .profile-field, .settings-field, .account-field, li, p, div"
          );
          if (fieldContainer) {
            pieces.push(
              ...Array.from(
                fieldContainer.querySelectorAll(
                  "label,.label,.form-label,.control-label,.hint,.description,.help,.form-help,.field-label,.field-title,.setting-label,.setting-title"
                )
              ).map((item) => item.textContent ?? "")
            );
            if (fieldContainer.textContent && fieldContainer.textContent.length < 280) pieces.push(fieldContainer.textContent);
          }
          return normalize(pieces.filter(Boolean).join(" "));
        };
        const isSearchElement = (element: Element) => {
          if (/\b(search|searchtext|srchtext|query|find)\b/.test(labelText(element))) return true;
          const form = element.closest("form");
          if (!form) return false;
          const signature = normalize(
            [form.getAttribute("action"), form.getAttribute("name"), form.getAttribute("id"), form.getAttribute("class"), form.getAttribute("role")]
              .filter(Boolean)
              .join(" ")
          );
          return /\b(search|site-search|search-form|find)\b/.test(signature);
        };
        const editableElements = Array.from(
          document.querySelectorAll("input, textarea, [contenteditable='true']")
        ).filter((element) => {
          if (!visible(element) || disabled(element) || isSearchElement(element)) return false;
          if (element instanceof HTMLInputElement) {
            const type = element.type.toLowerCase();
            if (["hidden", "submit", "button", "checkbox", "radio", "password", "email", "file", "image", "reset"].includes(type)) return false;
          }
          return true;
        });
        const setValue = (element: Element, textValue: string, htmlValue?: string) => {
          if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
            element.value = textValue;
            element.dispatchEvent(new Event("input", { bubbles: true }));
            element.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }
          if (element instanceof HTMLElement && element.isContentEditable) {
            element.innerHTML = htmlValue ?? textValue;
            element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertHTML", data: htmlValue ?? textValue }));
            element.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }
          return false;
        };
        const scoreLink = (element: Element) => {
          const text = labelText(element);
          let score = 0;
          if (element instanceof HTMLInputElement && element.type.toLowerCase() === "url") score += 100;
          if (/\b(web\s*site|website|web site|webpage|web page|homepage|home page|url|uri|link|blog|site url|profile url|external url|external link)\b/.test(text)) score += 80;
          if (/\b(personal site|personal website|portfolio|portfolio url|company website|public website|my website|your website)\b/.test(text)) score += 75;
          if (/custom_fields.*(website|homepage|url|link|blog|portfolio)|homepage_url|website_url|external_url/.test(text)) score += 60;
          if (/\b(twitter|facebook|instagram|linkedin|github|youtube|social)\b/.test(text)) score += 10;
          if (/\b(email|password|username|login|name|first name|last name|display name)\b/.test(text)) score -= 100;
          return score;
        };
        const scoreDescription = (element: Element) => {
          const text = labelText(element);
          let score = 0;
          if (element instanceof HTMLTextAreaElement) score += 35;
          if (element instanceof HTMLElement && element.isContentEditable) score += 30;
          if (
            /\b(bio|biography|about|about me|about you|about yourself|description|summary|intro|introduction|profile|signature|personal text|headline|occupation|interests?|story|details)\b/.test(
              text
            )
          ) {
            score += 85;
          }
          if (/custom_fields.*(about|bio|signature|description|profile|occupation|interest|story)|user_sig|about_me|bio_html/.test(text)) score += 70;
          if (/\b(tell us|tell people|short bio|profile text|public profile|member description)\b/.test(text)) score += 65;
          if (/\b(website|homepage|url|uri|link|email|password|username|login|first name|last name|display name)\b/.test(text)) score -= 85;
          return score;
        };
        const bestByScore = (scorer: (element: Element) => number) =>
          editableElements
            .map((element) => ({ element, score: scorer(element) }))
            .filter((item) => item.score > 0)
            .sort((left, right) => right.score - left.score)[0]?.element ?? null;

        const linkElement = bestByScore(scoreLink);
        const linkFilled = Boolean(linkElement && setValue(linkElement, plainUrl));
        const scoredDescriptionElement = bestByScore((element) => (element === linkElement ? -1000 : scoreDescription(element)));
        const fallbackDescriptionElement = scoredDescriptionElement ? null : fallbackProfileDescriptionElement(editableElements, linkElement);
        const descriptionElement = scoredDescriptionElement ?? fallbackDescriptionElement;
        const lowConfidenceFallback = Boolean(fallbackDescriptionElement);
        const descriptionFilled = Boolean(
          descriptionElement &&
            setValue(
              descriptionElement,
              linkFilled ? descriptionValue : `${descriptionValue}\n\n${plainUrl}`.trim(),
              linkFilled ? descriptionValue : `${descriptionValue}<br>${linkHtml}`.trim()
            )
        );

        return { descriptionFilled, linkFilled, lowConfidenceFallback };

        function fallbackProfileDescriptionElement(elements: Element[], excluded: Element | null) {
          if (!isProfileEditorContext()) return null;
          const textAreas = elements.filter((element) => element !== excluded && element instanceof HTMLTextAreaElement);
          if (textAreas.length === 1) return textAreas[0];

          const editableBlocks = elements.filter((element) => element !== excluded && element instanceof HTMLElement && element.isContentEditable);
          if (editableBlocks.length === 1) return editableBlocks[0];

          const longTextInputs = elements.filter((element) => {
            if (element === excluded || !(element instanceof HTMLInputElement)) return false;
            const signature = labelText(element);
            const maxLength = Number(element.getAttribute("maxlength") ?? "0");
            if (maxLength > 0 && maxLength < 80) return false;
            if (/\b(email|password|username|login|first name|last name|display name|phone|city|country|zip|postal)\b/.test(signature)) return false;
            return true;
          });
          return longTextInputs.length === 1 ? longTextInputs[0] : null;
        }

        function isProfileEditorContext() {
          const urlText = normalize(window.location.href);
          if (/\b(profile|settings|account|edit|preferences|user|member|dashboard|about)\b/.test(urlText)) return true;
          const headingText = normalize(Array.from(document.querySelectorAll("h1,h2,h3,legend")).map((element) => element.textContent ?? "").join(" "));
          return /\b(profile|settings|account|edit profile|public profile|about you|personal details)\b/.test(headingText);
        }
      },
      input
    )
    .catch(() => ({ descriptionFilled: false, linkFilled: false, lowConfidenceFallback: false }));
}


export async function fillProfileLocator(locator: ReturnType<Page["locator"]>, textValue: string, htmlValue?: string) {
  const mode = await locator.evaluate((element) => {
    const tag = element.tagName.toLowerCase();
    const inputType = element instanceof HTMLInputElement ? element.type.toLowerCase() : "";
    const contentEditable = element instanceof HTMLElement && element.isContentEditable;
    return { tag, inputType, contentEditable };
  });
  if (mode.contentEditable) {
    await locator.evaluate((element, value) => {
      element.innerHTML = value;
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertHTML", data: value }));
    }, htmlValue ?? textValue);
    return;
  }
  await locator.fill(textValue);
}


export function exactObservedLoginUrl(input: unknown) {
  if (typeof input !== "string" || !input.trim()) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}


export function exactObservedStableId(input: unknown) {
  return typeof input === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
}


export function exactObservedFormSelector(input: unknown) {
  if (typeof input !== "string") return null;
  const match = /^form#([A-Za-z][A-Za-z0-9_-]{0,80})$/.exec(input);
  return match ? { selector: input, id: match[1] } : null;
}


export function exactObservedSubmitSelector(input: unknown, formId: string | null) {
  if (typeof input !== "string" || !formId) return null;
  if (/^#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input)) return input;
  return input === `form#${formId} button[type='submit']` || input === `form#${formId} input[type='submit']`
    ? input
    : null;
}


export type ExactObservedLoginDocumentStatus = "ok" | "captcha" | "mismatch";


export function isExpectedWoWonderUnusualLoginText(bodyText: string) {
  return /(?:protect|confirm|verify)\s+your\s+account/i.test(bodyText) && /confirmation\s+code/i.test(bodyText);
}


export function isKnownAuthenticatedProfileEditUrl(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return url.pathname.toLowerCase().endsWith("/profile.php") && url.searchParams.get("mode")?.toLowerCase() === "editprofile";
  } catch {
    return false;
  }
}


export function stripVolatileSessionParameters(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:sid|session_?id|phpsessid)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}


export type SafeLoginNavigationCandidate = {
  index: number;
  visible: boolean;
  href: string;
  text: string;
};


export async function hasAuthenticatedProfilePlacementField(page: Page) {
  return page.locator("input, textarea, [contenteditable='true']").evaluateAll((elements) => {
    const cssValue = (value: string) => {
      const escaper = (globalThis as { CSS?: { escape?: (input: string) => string } }).CSS?.escape;
      return escaper ? escaper(value) : value.replace(/[\\"']/g, "\\$&");
    };
    return elements.some((element) => {
      if (element instanceof HTMLInputElement && ["hidden", "password", "submit", "button", "reset", "checkbox", "radio"].includes(element.type)) return false;
      if (element.hasAttribute("disabled") || element.hasAttribute("readonly")) return false;
      const id = element.getAttribute("id") ?? "";
      const label = id ? document.querySelector(`label[for='${cssValue(id)}']`)?.textContent ?? "" : "";
      const signal = [
        element.getAttribute("name"),
        id,
        element.getAttribute("aria-label"),
        element.getAttribute("placeholder"),
        label
      ].filter(Boolean).join(" ").toLowerCase();
      return /website|homepage|web[-_ ]?site|url|bio|biography|description|about|signature|info|profile/.test(signal);
    });
  });
}


export function stripNavigationHash(input: string) {
  try {
    const url = new URL(input);
    url.hash = "";
    return url.toString();
  } catch {
    return input;
  }
}


export function decodeURIComponentSafe(input: string) {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}


export function isExactCareerPortalAOwnerPageContract(currentUrl: string, expectedUrl: string, bodyText: string) {
  let exactSecureOwnerUrl = false;
  try {
    const expected = new URL(expectedUrl);
    const current = new URL(currentUrl);
    const ownerPath = expected.pathname.match(/^\/company\/([a-z0-9_-]+)$/i);
    exactSecureOwnerUrl = Boolean(ownerPath) &&
      expected.protocol === "https:" &&
      expected.hostname === "career-fixture-a.example" &&
      expected.port === "" &&
      expected.search === "" &&
      expected.hash === "" &&
      current.protocol === "https:" &&
      current.hostname === "career-fixture-a.example" &&
      current.port === "" &&
      current.pathname === `/secure/company/${ownerPath?.[1]}` &&
      current.search === "" &&
      current.hash === "";
  } catch {
    return false;
  }
  const normalized = bodyText.replace(/\s+/g, " ").trim().toLowerCase();
  return exactSecureOwnerUrl &&
    normalized.includes("company address:") &&
    normalized.includes("view profile as others see it") &&
    normalized.includes("are you looking for a save button? there isn't one");
}


export function selectExactCareerPortalAAccountToggleIndex(
  candidates: Array<{ index: number; visible: boolean; text: string }>,
  assignedUsername: string
) {
  const username = assignedUsername.replace(/\s+/g, " ").trim().toLowerCase();
  const escapedUsername = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const usernameToken = new RegExp(`(^|[^a-z0-9])${escapedUsername}(?=$|[^a-z0-9])`, "i");
  const matches = candidates.filter((candidate) =>
    candidate.visible && usernameToken.test(candidate.text.replace(/\s+/g, " ").trim().toLowerCase())
  );
  return username && matches.length === 1 ? matches[0].index : null;
}


export function selectExactCareerPortalAOwnedCompanyUrl(currentUrl: string, domain: string, hrefs: string[]) {
  try {
    const current = new URL(currentUrl);
    const exactHost = (url: URL) => url.hostname.replace(/^www\./i, "").toLowerCase() === "career-fixture-a.example";
    if (
      domain.replace(/^www\./i, "").toLowerCase() !== "career-fixture-a.example" ||
      current.protocol !== "https:" ||
      !exactHost(current) ||
      (current.port || "443") !== "443" ||
      current.username ||
      current.password ||
      current.pathname.replace(/\/+$/, "") !== "/secure/activities" ||
      current.search ||
      current.hash
    ) return null;
    const reservedSlugs = new Set([
      "admin", "billing", "checkout", "create", "delete", "edit", "logoff", "logout", "new", "password",
      "payment", "register", "remove", "security", "settings", "unsubscribe"
    ]);
    const matches = new Set(hrefs.flatMap((href) => {
      try {
        const url = new URL(href, current);
        const segments = url.pathname.split("/").filter(Boolean);
        if (
          url.protocol !== "https:" ||
          !exactHost(url) ||
          (url.port || "443") !== "443" ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          segments.length !== 2 ||
          segments[0].toLowerCase() !== "company" ||
          !/^[a-z0-9][a-z0-9-]*$/i.test(segments[1]) ||
          segments[1].toLowerCase() === "careerportala" ||
          reservedSlugs.has(segments[1].toLowerCase())
        ) return [];
        return [url.toString()];
      } catch {
        return [];
      }
    }));
    return matches.size === 1 ? [...matches][0] : null;
  } catch {
    return null;
  }
}


export function decodeBasicHtmlEntities(value: string) {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}


export class PlaywrightStepError extends Error {
  constructor(
    message: string,
    readonly errorType: string,
    readonly retryable: boolean,
    readonly context: Record<string, unknown> = {}
  ) {
    super(message);
  }
}


export function sanitizeArtifactName(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 80);
}


export function waitForSelectorState(selector: PlaywrightLocatorInput): "attached" | "visible" {
  const css = typeof selector === "string"
    ? selector.trim()
    : selector.kind === "css"
    ? selector.value.trim()
    : "";
  if (css.toLowerCase() === "body") return "attached";
  // These are the complete exact NodeBB runtime marker allow-list produced by
  // the API contract builder. They are deliberately non-rendered <script>
  // nodes, so visible can never succeed. Every other selector keeps the
  // original visible semantics, including unrelated simple script nodes.
  if (new Set([
    "script#ajaxify-data[type='application/json']",
    "script[src*='/assets/src/client/register.js']",
    "script[src*='/client/register.js']",
    "script[src*='/assets/nodebb.min.js']"
  ]).has(css)) return "attached";
  return "visible";
}


export function resolveStepTimeout(remainingMs: number | undefined, requestedMs: number): number {
  const minimumMs = 250;
  if (remainingMs === undefined) return Math.max(minimumMs, requestedMs);
  return Math.max(minimumMs, Math.min(requestedMs, remainingMs));
}


export function escapeHtmlAttribute(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}


export function escapeHtmlText(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}


export function escapeMarkdownLinkLabel(input: string): string {
  return input.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
}


export function escapeMarkdownLinkUrl(input: string): string {
  return input.replace(/\)/g, "%29").replace(/\s/g, "%20");
}


export function classifyEmailFailureStatus(message: string): "available" | "failed" {
  if (/auth|login|credential|password|command failed|imap command|mailbox unavailable/i.test(message)) return "failed";
  return "available";
}


export function buildJobIdSuffix(jobId: string) {
  return jobId.replace(/[^a-zA-Z0-9]+/g, "").slice(-8).toLowerCase() || "job";
}
