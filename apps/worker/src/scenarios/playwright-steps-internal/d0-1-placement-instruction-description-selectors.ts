import type { Page, Locator } from "playwright";
import { type PlaywrightLocatorInput, resolvePlaywrightLocator, describePlaywrightLocator } from "../semantic-locator";

export const PLACEMENT_INSTRUCTION_DESCRIPTION_SELECTORS = [
  "textarea[name*='body' i]",
  "textarea[name*='content' i]",
  "textarea[name*='article' i]",
  "textarea[name*='post' i]",
  "textarea[name*='message' i]",
  "textarea[id*='body' i]",
  "textarea[id*='content' i]",
  "textarea[id*='article' i]",
  "textarea[id*='post' i]",
  "textarea[id*='message' i]",
  "textarea[placeholder*='body' i]",
  "textarea[placeholder*='content' i]",
  "textarea[placeholder*='article' i]",
  "textarea[placeholder*='post' i]",
  "textarea[placeholder*='message' i]",
  "[contenteditable='true']",
  "[role='textbox'][contenteditable='true']"
].join(", ");


export const PROFILE_SAVE_SELECTORS = [
  "button[type='submit']",
  "input[type='submit']",
  "input[type='button'][value*='save' i]",
  "input[type='button'][value*='update' i]",
  "button[name*='save' i]",
  "button[id*='save' i]",
  "input[name*='save' i]",
  "input[id*='save' i]",
  "input[value*='Save' i]",
  "input[value*='Update' i]",
  "button:has-text('Save')",
  "button:has-text('Update')",
  "button:has-text('Save changes')",
  "button:has-text('Save Changes')",
  "button:has-text('Update profile')",
  "button:has-text('Update Profile')",
  "button:has-text('Save profile')",
  "button:has-text('Save Profile')",
  "button:has-text('Update account')",
  "button:has-text('Update Account')",
  "button:has-text('Apply')",
  "button:has-text('Done')",
  "button:has-text('Add listing')",
  "button:has-text('Add Listing')",
  "button:has-text('Add tool')",
  "button:has-text('Add Tool')",
  "button:has-text('Add site')",
  "button:has-text('Add Site')",
  "button:has-text('Create listing')",
  "button:has-text('Create Listing')",
  "button:has-text('Create blog')",
  "button:has-text('Create Blog')",
  "button:has-text('Create post')",
  "button:has-text('Create Post')",
  "button:has-text('Publish post')",
  "button:has-text('Publish Post')",
  "button:has-text('Save post')",
  "button:has-text('Save Post')",
  "button:has-text('Submit')",
  "button:has-text('Submit tool')",
  "button:has-text('Submit Tool')",
  "button:has-text('Submit site')",
  "button:has-text('Submit Site')",
  "button:has-text('Suggest')",
  "button:has-text('Publish')"
].join(", ");


export const PLACEMENT_INSTRUCTION_SUBMIT_SELECTORS = [
  "button:has-text('Publish')",
  "button:has-text('Post')",
  "button:has-text('Submit')",
  "button:has-text('Create')",
  "button:has-text('Send')",
  "input[type='submit'][value*='Publish' i]",
  "input[type='submit'][value*='Post' i]",
  "input[type='submit'][value*='Submit' i]",
  "input[type='submit'][value*='Create' i]",
  "input[type='submit'][value*='Send' i]"
].join(", ");


export function isHighIntentProfileEditUrl(url: string) {
  try {
    const parsed = new URL(url);
    const haystack = `${parsed.pathname} ${parsed.search}`.toLowerCase();
    return /edit|settings|preferences|account|dashboard|control|contact|signature|personal|details|wp-admin|usercp|ucp\.php|spacecp/.test(haystack);
  } catch {
    return false;
  }
}


export function buildDirectorySubmissionFallbackUrls(currentUrl: string) {
  try {
    const origin = new URL(currentUrl).origin;
    return [
      "/submit",
      "/submit/",
      "/submit-site",
      "/submit-site/",
      "/submit-tool",
      "/submit-tool/",
      "/submit-a-tool",
      "/submit-startup",
      "/submit-product",
      "/submit-resource",
      "/submit-blog",
      "/submit-blog/",
      "/submit-post",
      "/submit-post/",
      "/submit-article",
      "/submit-article/",
      "/add",
      "/add/",
      "/add-site",
      "/add-listing",
      "/add-tool",
      "/add-startup",
      "/add-product",
      "/add-resource",
      "/add-post",
      "/add-post/",
      "/add-article",
      "/add-article/",
      "/get-listed",
      "/list-your-tool",
      "/list-your-site",
      "/suggest",
      "/suggest-site",
      "/contribute",
      "/directory/submit",
      "/directory/add",
      "/listings/new",
      "/tools/new",
      "/products/new",
      "/resources/submit",
      "/startups/new",
      "/companies/new",
      "/create-blog",
      "/create-blog/",
      "/add-blog",
      "/add-blog/",
      "/guest-post",
      "/guest-post/",
      "/my-blog",
      "/my-blog/",
      "/my-blogs",
      "/my-blogs/",
      "/blog/create",
      "/blog/add",
      "/blog/new",
      "/blogs/create",
      "/blogs/add",
      "/blogs/new",
      "/post/create",
      "/post/add",
      "/post/new",
      "/posts/create",
      "/posts/add",
      "/posts/new",
      "/article/create",
      "/article/add",
      "/article/new",
      "/articles/create",
      "/articles/add",
      "/articles/new",
      "/new-post",
      "/new-post/",
      "/create-post",
      "/create-post/",
      "/write",
      "/write/",
      "/compose",
      "/compose/",
      "/publish",
      "/publish/"
    ].map((path) => new URL(path, origin).toString());
  } catch {
    return [];
  }
}


export function isDirectorySubmissionCandidateUrl(url: string) {
  try {
    const parsed = new URL(url);
    const haystack = `${parsed.pathname}${parsed.search}`.toLowerCase();
    return /submit|guest[/-]?post|(?:^|\/)add(?:\/|$|\?)|add[/-]?(site|listing|tool|startup|product|resource|project|app|blog|post|article)|create[/-]?(blog|post|article)|(?:blog|blogs|post|posts|article|articles)\/(?:create|add|new)|new[/-]?(blog|post|article)|my[/-]?(blog|blogs|posts|articles)|(?:^|\/)(?:write|compose|publish)(?:\/|$|\?)|get-listed|list-your|suggest|contribute|directory\/(?:submit|add)|listings\/new|tools\/new|products\/new|resources\/submit|startups\/new|companies\/new/.test(
      haystack
    );
  } catch {
    return false;
  }
}


export const CONTENT_SUBMISSION_FALLBACK_PATHS = [
  "/create-blog",
  "/create-blog/",
  "/add-blog",
  "/add-blog/",
  "/guest-post",
  "/guest-post/",
  "/submit-blog",
  "/submit-blog/",
  "/submit-post",
  "/submit-post/",
  "/submit-article",
  "/submit-article/",
  "/add-post",
  "/add-post/",
  "/add-article",
  "/add-article/",
  "/my-blog",
  "/my-blog/",
  "/my-blogs",
  "/my-blogs/",
  "/blog/create",
  "/blog/add",
  "/blog/new",
  "/blogs/create",
  "/blogs/add",
  "/blogs/new",
  "/post/create",
  "/post/add",
  "/post/new",
  "/posts/create",
  "/posts/add",
  "/posts/new",
  "/article/create",
  "/article/add",
  "/article/new",
  "/articles/create",
  "/articles/add",
  "/articles/new",
  "/new-post",
  "/new-post/",
  "/create-post",
  "/create-post/",
  "/write",
  "/write/",
  "/compose",
  "/compose/",
  "/publish",
  "/publish/"
];


export function isPublicContentExampleSegment(segment: string) {
  return /^(?:read|read-blog|blog|blogs|post|posts|article|articles|story|stories|news|forum|forums|topic|topics|thread|threads|listing|listings|product|products|resource|resources|discuss|discuss2|discussion|discussions|page|pages)$/.test(
    segment.toLowerCase()
  );
}


export function hasContentPublicQuery(parsed: URL) {
  const search = parsed.search.toLowerCase();
  return (
    /[?&](?:p|page|view|mode|action|type)=(?:forum_)?(?:post|topic|thread|article|blog|story|discussion|viewtopic|forum_post)\b/.test(search) ||
    (/[?&](?:post_id|topic_id|thread_id|article_id)=/.test(search) && /forum|post|topic|thread|article|discussion/.test(search))
  );
}


export function isQueryBasedContentSubmissionUrl(parsed: URL) {
  const search = parsed.search.toLowerCase();
  return /[?&](?:p|page|view|mode|action|type)=(?:forum_)?(?:post|topic|thread|article|blog|story|discussion|viewtopic|forum_post)\b/.test(search);
}


export function isStaticProfileSegment(segment: string) {
  return /^(profile|profiles|member|members|user|users|edit|settings|account|contact|privacy|activity|topics|posts|comments|photos|videos)$/.test(segment);
}


export function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}


export function stringArray(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}


export function uniqueStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))];
}


export function stripWww(input: string) {
  return input.toLowerCase().replace(/^www\./, "");
}


export function normalizeProfileSlug(input: string | undefined) {
  return input
    ?.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}


export function compactProfileSlug(input: string | undefined) {
  return input
    ?.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}


export function normalizePathname(pathname: string) {
  return `/${pathname.split("/").filter(Boolean).join("/")}`;
}


export function inferProfileBasePath(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length < 2) return null;

  const tail = segments[segments.length - 1]?.toLowerCase();
  const collectionTail = new Set(["topics", "comments", "replies", "activity", "photos", "videos", "followers", "following", "media", "posts"]);
  const baseSegments = collectionTail.has(tail) ? segments.slice(0, -1) : segments;

  const forumUsersIndex = baseSegments.findIndex((segment, index) => segment === "forums" && baseSegments[index + 1] === "users");
  if (forumUsersIndex >= 0 && baseSegments.length >= forumUsersIndex + 3) {
    return `/${baseSegments.slice(0, forumUsersIndex + 3).join("/")}`;
  }

  const userIndex = baseSegments.findIndex((segment) => ["users", "user", "members", "member"].includes(segment));
  if (userIndex >= 0 && baseSegments.length >= userIndex + 2) {
    return `/${baseSegments.slice(0, userIndex + 2).join("/")}`;
  }

  return null;
}


export function isWordPressPath(pathname: string, search: string) {
  return /wp-login\.php|wp-admin|wp-register\.php|\/register\/?$/.test(pathname) || search.includes("action=register");
}


export function isPhpBbPath(pathname: string, search: string) {
  return /\/ucp\.php$|\/memberlist\.php$|\/viewtopic\.php$|\/posting\.php$/.test(pathname) || search.includes("mode=register") || search.includes("i=ucp_");
}


export function isMyBbPath(pathname: string, search: string) {
  return /\/member\.php$|\/usercp\.php$/.test(pathname) && /action=(?:register|profile|editsig|options)/.test(search);
}


export function isVBulletinPath(pathname: string, search: string) {
  return /\/(?:register|member|profile|usercp)\.php$/.test(pathname) && (search.includes("do=") || search.includes("action=profile") || search.includes("u="));
}


export function isSmfPath(pathname: string, search: string) {
  return /\/index\.php$/.test(pathname) && search.includes("action=profile");
}


export function isClassicPhpProfilePath(pathname: string, search: string) {
  return /\/profile\.php$/.test(pathname) && /mode=(?:viewprofile|register|editprofile|profile_info|signature)/.test(search);
}


export function isAspNetProfilePath(pathname: string, search: string) {
  return /\/(?:profile|member|user|account)\.(?:aspx|asp)$/.test(pathname) && (/[?&](?:id|u|user|user_id|member_id)=/.test(search) || /[?&](?:mode|action|do)=(?:profile|viewprofile|edit|editprofile)/.test(search));
}


export function isCgiForumProfilePath(pathname: string) {
  return /\/cgi-bin\/forums\/.*(?:viewprofile|profile)\.cgi$/.test(pathname);
}


export function isXenForoPath(pathname: string, search: string) {
  return /\/register\/?$|\/login\/?$|\/account\/?|\/members\/|\/forums\//.test(pathname) || search.includes("register");
}


export function isDiscoursePath(pathname: string, search: string) {
  return /\/u\/|\/users\/|\/signup\/?$|\/session\/sso/.test(pathname) || search.includes("discourse");
}


export function appBasePrefixes(pathname: string) {
  const segments = pathname.split("/").filter(Boolean);
  const prefixes = new Set<string>();
  const firstSegment = segments[0]?.toLowerCase();
  if (!firstSegment) return [];

  if (["forum", "forums", "community", "board", "boards", "members", "blog"].includes(firstSegment)) {
    prefixes.add(`/${segments[0]}`);
  }

  const markerIndex = segments.findIndex((segment) =>
    /^(wp-login\.php|wp-admin|ucp\.php|memberlist\.php|member\.php|profile\.php|usercp\.php|home\.php|index\.php|register|login)$/.test(
      segment.toLowerCase()
    )
  );
  if (markerIndex > 0) prefixes.add(`/${segments.slice(0, markerIndex).join("/")}`);

  return [...prefixes].slice(0, 3);
}


export function shouldPrefixAppPath(prefix: string, path: string) {
  const prefixSegments = prefix.split("/").filter(Boolean);
  const pathSegments = path.split("?")[0]?.split("/").filter(Boolean) ?? [];
  const prefixLastSegment = prefixSegments[prefixSegments.length - 1]?.toLowerCase();
  const pathFirstSegment = pathSegments[0]?.toLowerCase();
  if (!prefixLastSegment || !pathFirstSegment) return false;
  return prefixLastSegment !== pathFirstSegment;
}


export function joinUrlPath(prefix: string, path: string) {
  const normalizedPrefix = `/${prefix.split("/").filter(Boolean).join("/")}`;
  const normalizedPath = `/${path.split("/").filter(Boolean).join("/")}`;
  const suffix = path.includes("?") ? `?${path.split("?").slice(1).join("?")}` : "";
  const cleanPath = normalizedPath.split("?")[0];
  return `${normalizedPrefix}${cleanPath === "/" ? "" : cleanPath}${suffix}`;
}


export function addPathCandidate(candidates: Set<string>, baseUrl: URL, path: string) {
  const url = new URL(path, baseUrl.origin);
  candidates.add(url.toString());
}


export async function firstVisibleLocator(page: Page, selector: PlaywrightLocatorInput, timeoutMs: number) {
  if (typeof selector !== "string") {
    const locator = resolvePlaywrightLocator(page, selector);
    return locator.waitFor({ state: "visible", timeout: timeoutMs }).then(() => locator, () => null);
  }
  const deadlineAt = Date.now() + timeoutMs;
  const maxAttempts = Math.max(1, Math.ceil(timeoutMs / 25));
  let attempts = 0;
  while (Date.now() < deadlineAt && attempts < maxAttempts) {
    attempts += 1;
    const candidates = page.locator(selector);
    const count = await candidates.count().catch(() => 0);
    for (let index = 0; index < Math.min(count, 25); index += 1) {
      const candidate = candidates.nth(index);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
    await page.waitForTimeout(Math.min(150, Math.max(25, deadlineAt - Date.now())));
  }
  return null;
}


export async function revealEmailRegistrationForm(page: Page, timeoutMs: number) {
  const controls = page.locator("button, a, [role='button'], input[type='button'], input[type='submit']");
  const count = await controls.count().catch(() => 0);
  for (let index = 0; index < Math.min(count, 80); index += 1) {
    const control = controls.nth(index);
    if (!(await control.isVisible().catch(() => false))) continue;
    const label = (await control.evaluate((element) =>
      `${element.textContent ?? ""} ${element.getAttribute("value") ?? ""} ${element.getAttribute("aria-label") ?? ""}`
        .replace(/\s+/g, " ")
        .trim()
    ).catch(() => "")).toLowerCase();
    if (!/(?:sign\s*up|register|create\s+(?:an?\s+)?account|join)/i.test(label) || !/(?:e-?mail)/i.test(label)) continue;
    await control.click({ timeout: Math.max(250, timeoutMs) });
    await page.waitForTimeout(Math.min(750, Math.max(100, timeoutMs)));
    return true;
  }
  return false;
}


export function isPasswordConfirmationSelector(selector: string) {
  return /confirm|confirmation|repeat|retype|again|passconf|password2|password[_-]?2|password.?confirm|confirm.?password/i.test(selector);
}


export const FILLABLE_TEXT_INPUT_FILTER =
  ":not([type='hidden']):not([type='submit']):not([type='button']):not([type='image']):not([type='reset']):not([type='checkbox']):not([type='radio']):not([type='file']):not([readonly]):not([disabled])";


export const COMMON_OVERLAY_DISMISS_SELECTORS = [
  "#onetrust-accept-btn-handler",
  "#truste-consent-button",
  ".onetrust-close-btn-handler",
  // Google Funding Choices uses this explicit consent action while its
  // `.fc-dialog-overlay` blocks every underlying login control.
  "button.fc-cta-consent",
  ".cc-btn.cc-dismiss",
  ".cc-btn:has-text('Got It')",
  ".cookieconsent button:has-text('Got It')",
  ".cookieconsent button:has-text('Accept')",
  ".cookie-consent button:has-text('Accept')",
  "[class*='consent' i] button:has-text('Accept')",
  "[class*='consent' i] button:has-text('Accept All')",
  "[class*='cookie' i] button:has-text('Accept')",
  "[class*='cookie' i] button:has-text('Got it')",
  "button:has-text('Accept Cookies')",
  "button:has-text('Accept cookies')",
  "button:has-text('Accept all')",
  "button:has-text('Accept All')",
  "button:has-text('Allow all')",
  "button:has-text('Allow All')",
  "button:has-text('I agree')",
  "button:has-text('I Agree')",
  "button:has-text('I accept')",
  "button:has-text('I Accept')",
  "button:has-text('Got it')",
  "button:has-text('Got It')",
  "button[aria-label*='close' i]",
  "[role='dialog'] button[aria-label*='close' i]"
];


export const COMMON_OVERLAY_DISMISS_TEXTS = [
  "Accept All",
  "Accept all",
  "Accept Cookies",
  "Accept cookies",
  "I Agree",
  "I agree",
  "I Accept",
  "I accept",
  "Allow All",
  "Allow all",
  "Got It",
  "Got it",
  "Agree",
  "Accept"
];


export const SUBMIT_CLICK_FALLBACK_SELECTOR = [
  "button[type='submit']",
  "input[type='submit']",
  "input[type='button'][value*='submit' i]",
  "input[type='button'][value*='subscribe' i]",
  "input[type='button'][value*='sign up' i]",
  "input[type='button'][value*='register' i]",
  "input[type='button'][value*='create' i]",
  "button:has-text('Submit')",
  "button:has-text('Subscribe')",
  "button:has-text('Sign up')",
  "button:has-text('Sign Up')",
  "button:has-text('Register')",
  "button:has-text('Create account')",
  "button:has-text('Create Account')",
  "button:has-text('Continue')",
  "button:has-text('Join')",
  "[role='button']:has-text('Submit')",
  "[role='button']:has-text('Subscribe')",
  "[role='button']:has-text('Sign up')",
  "[role='button']:has-text('Register')",
  "[role='button']:has-text('Continue')"
].join(", ");


export const SUBMIT_CLICK_FALLBACK_TEXTS = [
  "Submit",
  "Subscribe",
  "Register",
  "Sign up",
  "Sign Up",
  "Create account",
  "Create Account",
  "Continue",
  "Join",
  "Join for free",
  "Join For Free"
];


export const SIGNUP_CLICK_FALLBACK_TEXTS = [
  "Sign up",
  "Sign Up",
  "Register",
  "Join",
  "Join for free",
  "Join For Free",
  "Create account",
  "Create Account"
];


export async function isDisabledControl(locator: Locator) {
  return locator
    .evaluate((element) => {
      const disabled =
        (element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLSelectElement) && element.disabled;
      return disabled || element.getAttribute("aria-disabled") === "true";
    })
    .catch(() => false);
}


export async function isFillableControl(locator: Locator) {
  const evaluate = (locator as { evaluate?: Locator["evaluate"] }).evaluate;
  if (!evaluate) return true;
  return evaluate
    .call(locator, (element) => {
      if (element.getAttribute("aria-disabled") === "true") return false;
      if (element instanceof HTMLInputElement) {
        const type = element.type.toLowerCase();
        if (["hidden", "submit", "button", "image", "reset", "checkbox", "radio", "file"].includes(type)) return false;
        return !element.disabled && !element.readOnly;
      }
      if (element instanceof HTMLTextAreaElement) return !element.disabled && !element.readOnly;
      if (element instanceof HTMLElement && element.isContentEditable) return true;
      return false;
    })
    .catch(() => true);
}


export async function clickEnabledElementByDom(locator: Locator) {
  await locator.evaluate((element) => {
    const disabled =
      (element instanceof HTMLButtonElement || element instanceof HTMLInputElement || element instanceof HTMLSelectElement) && element.disabled;
    if (disabled || element.getAttribute("aria-disabled") === "true") {
      throw new Error("Target is disabled");
    }
    if (!(element instanceof HTMLElement)) {
      throw new Error("Target is not an HTMLElement");
    }
    element.click();
  });
}


export async function firstAttachedCheckableLocator(page: Page, selector: PlaywrightLocatorInput, timeoutMs: number) {
  const candidates = resolvePlaywrightLocator(page, selector);
  if (typeof selector !== "string") {
    await candidates.waitFor({ state: "attached", timeout: timeoutMs });
    const checkable = await candidates.evaluate(
      (element) => element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type.toLowerCase())
    ).catch(() => false);
    if (checkable) return candidates;
    throw new Error(`No checkable control found for ${describePlaywrightLocator(selector)}`);
  }
  const first = candidates.first();
  await first.waitFor({ state: "attached", timeout: timeoutMs });

  const count = await candidates.count().catch(() => 1);
  for (let index = 0; index < Math.min(count, 25); index += 1) {
    const candidate = candidates.nth(index);
    const evaluate = (candidate as { evaluate?: Locator["evaluate"] }).evaluate;
    const isCheckable = evaluate
      ? await evaluate
          .call(candidate, (element) => element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type.toLowerCase()))
          .catch(() => false)
      : false;
    if (isCheckable) return candidate;
  }

  return first;
}
