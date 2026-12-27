import type { PlaywrightLocatorInput } from "../semantic-locator";
import type { CaptchaProvider, TokenCaptchaKind } from "../../captcha-client";
import type { ExtendedCaptchaKind } from "../captcha-detection";
import type { RegistrationOutcomeEvidence } from "../registration-outcome-analyzer";
import type { PostRegistrationAuthEvidence } from "../post-registration-auth-analyzer";
import type { Page } from "playwright";
import { safeUrl, injectCaptchaToken, isLikelyPrivatePlacementUrl, captureHtmlFragment, hasRegistrationClosedSignal } from "./d0-0-authenticated-mapping-captcha-selector";
import type { ExactObservedAuthenticatedLoginContract, PlacementRecipe, RegistrationProbeEvidence, ProfileDiscoveryBlocker } from "./d0-0-authenticated-mapping-captcha-selector";
import { PlaywrightStepError } from "./d0-2-fill-directory-submission-fields-by-semantic-dom";
import { normalizePathname, readRecord, stringArray, uniqueStrings, isQueryBasedContentSubmissionUrl, stripWww } from "./d0-1-placement-instruction-description-selectors";

export type PlaywrightScenarioStep =
  | { action: "goto"; url: string }
  | { action: "gotoIfSelectorMissing"; url: string; selector: PlaywrightLocatorInput; timeoutMs?: number }
  | { action: "fill"; selector: PlaywrightLocatorInput; value: string }
  | { action: "fillIfVisible"; selector: PlaywrightLocatorInput; value: string; timeoutMs?: number }
  | { action: "fillIfEmpty"; selector: PlaywrightLocatorInput; value: string; timeoutMs?: number }
  | { action: "fillRequiredTextFields"; selector: PlaywrightLocatorInput; value: string; maxFields?: number; timeoutMs?: number }
  | { action: "fillOssnRegistrationBirthdate"; value: "01/01/1990" }
  | { action: "completeMybbRegistrationAgreement"; timeoutMs?: number }
  | { action: "answerMybbSimpleSecurityQuestion"; timeoutMs?: number }
  | { action: "setContent"; selector: PlaywrightLocatorInput; value: string }
  | { action: "setHtml"; selector: PlaywrightLocatorInput; value: string }
  | { action: "click"; selector: PlaywrightLocatorInput; singleAttempt?: boolean }
  | { action: "submitForm"; selector: PlaywrightLocatorInput; timeoutMs?: number }
  | { action: "clickIfVisible"; selector: PlaywrightLocatorInput; timeoutMs?: number }
  | { action: "press"; selector: PlaywrightLocatorInput; key: string }
  | { action: "check"; selector: PlaywrightLocatorInput; checked?: boolean }
  | { action: "checkIfVisible"; selector: PlaywrightLocatorInput; checked?: boolean; timeoutMs?: number }
  | { action: "selectOption"; selector: PlaywrightLocatorInput; value: string; label?: never }
  | { action: "selectOption"; selector: PlaywrightLocatorInput; label: string; value?: never }
  | { action: "selectOptionIfVisible"; selector: PlaywrightLocatorInput; preferredValues?: string[]; timeoutMs?: number }
  | { action: "waitForSelector"; selector: PlaywrightLocatorInput; timeoutMs?: number }
  | { action: "waitForURL"; value: string; timeoutMs?: number }
  | { action: "waitForTimeout"; timeoutMs: number }
  | { action: "screenshot"; name?: string }
  | { action: "assertUrlContains"; value: string }
  | { action: "assertTextContains"; selector: PlaywrightLocatorInput; value: string }
  | { action: "assertPageContains"; value: string }
  | { action: "assertAttributeContains"; selector: PlaywrightLocatorInput; attribute: string; value: string }
  | { action: "assertAttachedAttributeContains"; selector: PlaywrightLocatorInput; attribute: string; value: string }
  | { action: "assertFieldValueContains"; selector: PlaywrightLocatorInput; value: string; surfaceType?: string }
  | { action: "manualReview"; message: string; errorType?: string }
  | { action: "manualReviewIfSelector"; selector: PlaywrightLocatorInput; message: string; timeoutMs?: number; errorType?: string }
  | {
      action: "registrationCheckpoint";
      registrationUrl?: string;
      timeoutMs?: number;
      allowLoginAfterRegistration?: boolean;
      allowRegistrationRepair?: boolean;
    }
  | {
      action: "verifyFreshAuthenticatedSession";
      timeoutMs?: number;
      startUrl?: string;
      allowLoginCaptcha?: boolean;
      captchaProvider?: CaptchaProvider;
      /** Enables only the exact observed-login path; no generic fallback. */
      authenticatedLoginContract?: ExactObservedAuthenticatedLoginContract;
    }
  | { action: "capturePostRegistrationEvidence"; maxFields?: number }
  | {
      action: "authenticateWithAssignedCredentials";
      timeoutMs?: number;
      loginUrl?: string;
      allowLoginCaptcha?: boolean;
      captchaProvider?: CaptchaProvider;
    }
  | { action: "verifyAuthenticatedMappingSession"; timeoutMs?: number; allowContentCaptcha?: boolean }
  | { action: "openAuthenticatedNavigation"; text: string; timeoutMs?: number }
  | { action: "discoverAuthenticatedProfileEditor"; maxPages?: number; timeoutMs?: number }
  | { action: "openCareerPortalAOwnedCompany"; timeoutMs?: number }
  | { action: "openDleProfileEdit"; timeoutMs?: number }
  | { action: "acceptDleRegistrationRulesIfPresent"; timeoutMs?: number }
  | { action: "submitDleRegistration"; timeoutMs?: number }
  | { action: "submitDleProfile"; timeoutMs?: number }
  | { action: "openPhpBb2PublicProfileByUsername"; settingsUrl: string; timeoutMs?: number }
  | { action: "submitWoWonderFeedPost"; submitLabel?: "Share" | "Post"; timeoutMs?: number }
  | { action: "fillTinyMceEditor"; frameSelector: string; value: string; timeoutMs?: number }
  | { action: "uploadNeutralReadBlogThumbnail"; selector: string; timeoutMs?: number }
  | { action: "uploadNeutralRegistrationImage"; selector: string; role: "avatar" | "cover"; timeoutMs?: number }
  | { action: "verifyPreciseRegistrationGeolocation"; timeoutMs?: number }
  | { action: "fillMappedReadBlogTags"; timeoutMs?: number }
  | {
      action: "solveTurnstile";
      siteKey?: string;
      siteKeySelector?: string;
      responseSelector?: string;
      provider?: CaptchaProvider;
      fallbackEnabled?: boolean;
      timeoutMs?: number;
      pollIntervalMs?: number;
      optional?: boolean;
    }
  | {
      action: "solveCaptcha";
      kind?: TokenCaptchaKind;
      siteKey?: string;
      siteKeySelector?: string;
      responseSelector?: string;
      isInvisible?: boolean;
      recaptchaDataSValue?: string;
      provider?: CaptchaProvider;
      fallbackEnabled?: boolean;
      timeoutMs?: number;
      pollIntervalMs?: number;
      optional?: boolean;
    }
  | {
      action: "solveImageCaptcha";
      imageSelector: string;
      responseSelector: string;
      provider?: CaptchaProvider;
      timeoutMs?: number;
      pollIntervalMs?: number;
      optional?: boolean;
    }
  | {
      action: "solveExtendedCaptcha";
      kind: ExtendedCaptchaKind;
      provider?: CaptchaProvider;
      fallbackEnabled?: boolean;
      timeoutMs?: number;
      pollIntervalMs?: number;
      optional?: boolean;
    }
  | {
      action: "waitForEmailLink";
      urlContains: string;
      fromContains?: string;
      subjectContains?: string;
      timeoutMs?: number;
      pollIntervalMs?: number;
      lookbackMs?: number;
      saveAs?: "emailLink" | "profileUrl" | "placedUrl";
      open?: boolean;
    }
  | {
      action: "fillEmailVerificationCode";
      selector: string;
      fromContains?: string;
      subjectContains?: string;
      timeoutMs?: number;
      pollIntervalMs?: number;
      lookbackMs?: number;
    }
  | {
      action: "openEmailLinkIfAvailable";
      urlContains: string;
      fromContains?: string;
      subjectContains?: string;
      timeoutMs?: number;
      pollIntervalMs?: number;
      lookbackMs?: number;
      saveAs?: "emailLink" | "profileUrl" | "placedUrl";
      open?: boolean;
    }
  | {
      action: "completeWoWonderEmailActivation";
      activationPath: string;
      fromContains?: string;
      subjectContains?: string;
      timeoutMs?: number;
      pollIntervalMs?: number;
    }
  | {
      action: "completeWoWonderPasswordRecovery";
      fromContains?: string;
      subjectContains?: string;
      captchaProvider?: CaptchaProvider;
      timeoutMs?: number;
      pollIntervalMs?: number;
    }
  | { action: "saveCurrentUrl"; saveAs: "profileUrl" | "placedUrl" }
  | { action: "extractAttribute"; selector: PlaywrightLocatorInput; attribute: string; saveAs: "profileUrl" | "placedUrl" }
  | { action: "discoverAndFillProfilePlacement"; descriptionValue?: string; linkValue?: string; timeoutMs?: number; exampleProfileUrls?: string[] }
  | {
      action: "followPlacementInstructions";
      recipe?: PlacementRecipe;
      titleValue?: string;
      descriptionValue?: string;
      linkValue?: string;
      timeoutMs?: number;
      publicUrlExamples?: string[];
      fallbackToProfileDiscovery?: boolean;
      strictRecipeSelectors?: boolean;
    };


export interface PlaywrightStepState {
  profileUrl?: string;
  placedUrl?: string;
  emailLink?: string;
  registrationUrl?: string;
  registrationCheckpointUrl?: string;
  registrationCompleted?: boolean;
  authenticatedSession?: boolean;
  freshLoginVerificationPending?: boolean;
  assignedUsername?: string;
  description?: string;
  profileName?: string;
  profileSlug?: string;
  placementTitle?: string;
  registrationEvidence?: RegistrationProbeEvidence;
  registrationOutcome?: RegistrationOutcomeEvidence;
  postRegistrationAuth?: PostRegistrationAuthEvidence;
  captchaSolvedAt?: number;
  /** Provider/browser application only; subsequent steps prove acceptance. */
  captchaApplicationAt?: number;
  placementPersistenceStatus?: "not_attempted" | "save_failed" | "persisted" | "persisted_private_or_not_rendered";
  publicVisibilityStatus?: "not_checked" | "verified_public" | "not_publicly_rendered" | "verification_failed" | "unknown";
  publicLinkClass?: "strict_dofollow" | "public_nofollow" | "non_indexable" | null;
  placementPersistenceEvidence?: Record<string, unknown>;
}


export async function discoverCaptchaChallenge(
  page: Page,
  requestedKind?: TokenCaptchaKind,
  selector?: string
): Promise<{
  kind: TokenCaptchaKind;
  siteKey: string;
  action?: string;
  isEnterprise?: boolean;
  isInvisible?: boolean;
  recaptchaDataSValue?: string;
  apiDomain?: "google.com" | "recaptcha.net";
} | null> {
  const observation = await page.evaluate(
    ({ customSelector, requested }) => {
      type BrowserCaptchaKind = "turnstile" | "recaptcha_v2" | "recaptcha_v2_enterprise" | "recaptcha_v3" | "hcaptcha";
      type BrowserCaptchaChallenge = {
        kind: BrowserCaptchaKind;
        siteKey: string;
        action?: string;
        isEnterprise?: boolean;
        isInvisible?: boolean;
        recaptchaDataSValue?: string;
        apiDomain?: "google.com" | "recaptcha.net";
      };
      type BrowserCaptchaObservation = BrowserCaptchaChallenge | { error: "ambiguous" | "incomplete" } | null;
      const candidates: BrowserCaptchaChallenge[] = [];
      const evidenceKinds = new Set<BrowserCaptchaKind>();
      let customSelectorIncomplete = false;
      let metadataConflict = false;
      const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>("script[src]"));

      const v3Challenges = findV3Challenges();
      for (const challenge of v3Challenges) addCandidate(challenge);

      const hasEnterpriseScript = scripts.some((script) => providerScriptKind(script.src || script.getAttribute("src") || "") === "recaptcha_v2_enterprise");
      const providerSignals = new Set<BrowserCaptchaKind>();
      for (const script of scripts) {
        const src = script.src || script.getAttribute("src") || "";
        const providerKind = providerScriptKind(src);
        if (providerKind === "recaptcha_v2" || providerKind === "recaptcha_v2_enterprise") {
          let render = "";
          try { render = new URL(src, window.location.href).searchParams.get("render") ?? ""; } catch { render = ""; }
          if (!render || render === "explicit") providerSignals.add(providerKind);
        }
        if (providerKind === "hcaptcha" || providerKind === "turnstile") providerSignals.add(providerKind);
      }
      if (document.querySelector("textarea[name='g-recaptcha-response'], input[name='g-recaptcha-response']")) {
        providerSignals.add(v3Challenges.length > 0 ? "recaptcha_v3" : hasEnterpriseScript ? "recaptcha_v2_enterprise" : "recaptcha_v2");
      }
      if (document.querySelector("textarea[name='h-captcha-response'], input[name='h-captcha-response']")) providerSignals.add("hcaptcha");
      if (document.querySelector("textarea[name='cf-turnstile-response'], input[name='cf-turnstile-response']")) providerSignals.add("turnstile");
      for (const signal of providerSignals) evidenceKinds.add(signal);
      const kindSelectors: Array<{ kind: BrowserCaptchaKind; selector: string }> = [
        { kind: "turnstile", selector: ".cf-turnstile[data-sitekey], [data-sitekey][class*='turnstile' i]" },
        ...(hasEnterpriseScript ? [{ kind: "recaptcha_v2_enterprise" as const, selector: ".g-recaptcha[data-sitekey], iframe[src*='/recaptcha/enterprise/']" }] : []),
        ...(!hasEnterpriseScript ? [{ kind: "recaptcha_v2" as const, selector: ".g-recaptcha[data-sitekey], [data-sitekey][class*='g-recaptcha' i]" }] : []),
        { kind: "recaptcha_v2", selector: "iframe[src*='google.com/recaptcha/']:not([src*='/enterprise/']), iframe[src*='recaptcha.net/recaptcha/']:not([src*='/enterprise/'])" },
        { kind: "hcaptcha", selector: ".h-captcha[data-sitekey], [data-sitekey][class*='h-captcha' i], iframe[src*='hcaptcha.com']" }
      ];

      if (customSelector) {
        let matches: Element[] = [];
        try {
          matches = Array.from(document.querySelectorAll(customSelector));
        } catch {
          return { error: "incomplete" } satisfies BrowserCaptchaObservation;
        }
        if (matches.length !== 1) return { error: matches.length > 1 ? "ambiguous" : "incomplete" } satisfies BrowserCaptchaObservation;
        const kind = inferKind(matches[0]!, requested);
        const siteKey = readSiteKey(matches[0]!);
        if (!kind || !siteKey) customSelectorIncomplete = true;
        else addCandidate(challengeFromElement(kind, siteKey, matches[0]!));
      }

      for (const item of kindSelectors) {
        let elements: Element[] = [];
        try {
          elements = Array.from(document.querySelectorAll(item.selector));
        } catch {
          return { error: "incomplete" } satisfies BrowserCaptchaObservation;
        }
        for (const element of elements) {
          const siteKey = readSiteKey(element);
          const kind = item.kind.startsWith("recaptcha_") && v3Challenges.some((challenge) => challenge.siteKey === siteKey)
            ? "recaptcha_v3" : item.kind;
          evidenceKinds.add(kind);
          if (siteKey) addCandidate(challengeFromElement(kind, siteKey, element));
        }
      }
      if (providerSignals.size === 1) {
        const inferredKind = [...providerSignals][0]!;
        const genericWidgets = Array.from(document.querySelectorAll([
          "[data-sitekey][class*='captcha' i]",
          "[data-site-key][class*='captcha' i]",
          "[data-sitekey][id*='captcha' i]",
          "[data-site-key][id*='captcha' i]",
        ].join(", ")));
        for (const element of genericWidgets) {
          const siteKey = readSiteKey(element);
          if (siteKey) addCandidate(challengeFromElement(inferredKind, siteKey, element));
        }
      }
      for (const iframe of Array.from(document.querySelectorAll<HTMLIFrameElement>("iframe[src]"))) {
        if (!isTurnstileIframe(iframe)) continue;
        evidenceKinds.add("turnstile");
        const siteKey = readSiteKey(iframe);
        if (siteKey) addCandidate({ kind: "turnstile", siteKey });
      }

      for (const challenge of findInlineChallenges(document.documentElement.outerHTML)) addCandidate(challenge);

      const uniqueByIdentity = new Map<string, BrowserCaptchaChallenge>();
      for (const candidate of candidates) {
        const key = `${candidate.kind}\u0000${candidate.siteKey}\u0000${candidate.isEnterprise === true ? "1" : "0"}`;
        const existing = uniqueByIdentity.get(key);
        if (!existing) {
          uniqueByIdentity.set(key, candidate);
          continue;
        }
        if (["action", "apiDomain", "recaptchaDataSValue"].some((field) => {
          const key = field as "action" | "apiDomain" | "recaptchaDataSValue";
          return existing[key] !== undefined && candidate[key] !== undefined && existing[key] !== candidate[key];
        })) {
          metadataConflict = true;
          continue;
        }
        uniqueByIdentity.set(key, {
          ...existing,
          ...(existing.action || candidate.action ? { action: existing.action ?? candidate.action } : {}),
          ...(existing.apiDomain || candidate.apiDomain ? { apiDomain: existing.apiDomain ?? candidate.apiDomain } : {}),
          ...(existing.isInvisible === true || candidate.isInvisible === true ? { isInvisible: true } : {}),
          ...(existing.recaptchaDataSValue || candidate.recaptchaDataSValue
            ? { recaptchaDataSValue: existing.recaptchaDataSValue ?? candidate.recaptchaDataSValue }
            : {})
        });
      }
      const unique = Array.from(uniqueByIdentity.values());
      if (customSelectorIncomplete || metadataConflict || evidenceKinds.size > 1 || unique.length > 1) {
        return { error: "ambiguous" } satisfies BrowserCaptchaObservation;
      }
      if (unique.length === 0) return evidenceKinds.size > 0
        ? { error: "incomplete" } satisfies BrowserCaptchaObservation
        : null;
      const challenge = unique[0]!;
      if (requested && challenge.kind !== requested) return { error: "ambiguous" } satisfies BrowserCaptchaObservation;
      return challenge;

      function addCandidate(challenge: BrowserCaptchaChallenge) {
        const v3 = challenge.kind.startsWith("recaptcha_") && v3Challenges.find((value) => value.siteKey === challenge.siteKey);
        if (v3) challenge = { ...v3, ...challenge, kind: "recaptcha_v3", ...(v3.isEnterprise ? { isEnterprise: true } : {}) };
        evidenceKinds.add(challenge.kind);
        if (challenge.kind.startsWith("recaptcha_")) {
          const domains = new Set(scripts.filter((script) => {
            const kind = providerScriptKind(script.src);
            return kind === "recaptcha_v2" || kind === "recaptcha_v2_enterprise";
          }).map((script) => recaptchaApiDomain(script.src)).filter((domain) => domain !== undefined));
          if (challenge.apiDomain) domains.add(challenge.apiDomain);
          if (domains.size > 1) metadataConflict = true;
          else if (domains.size === 1) challenge = { ...challenge, apiDomain: [...domains][0] };
        }
        if (/^[A-Za-z0-9_.:-]{6,8192}$/.test(challenge.siteKey)) candidates.push(challenge);
      }

      function challengeFromElement(
        kind: BrowserCaptchaKind,
        siteKey: string,
        element: Element
      ): BrowserCaptchaChallenge {
        const action = element.getAttribute("data-action")?.trim();
        if (kind !== "recaptcha_v2" && kind !== "recaptcha_v2_enterprise") return { kind, siteKey, ...(action ? { action } : {}) };
        const metadata = readRecaptchaMetadata(element);
        const apiDomain = recaptchaApiDomain(element.getAttribute("src") ?? "");
        return {
          kind,
          siteKey,
          ...(apiDomain ? { apiDomain } : {}),
          ...(metadata.isInvisible ? { isInvisible: true } : {}),
          ...(metadata.recaptchaDataSValue ? { recaptchaDataSValue: metadata.recaptchaDataSValue } : {})
        };
      }

      function findV3Challenges(): BrowserCaptchaChallenge[] {
        const found: BrowserCaptchaChallenge[] = [];
        const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>("script[src*='recaptcha']"));
        for (const script of scripts) {
          const src = script.src || script.getAttribute("src") || "";
          const providerKind = providerScriptKind(src);
          if (providerKind !== "recaptcha_v2" && providerKind !== "recaptcha_v2_enterprise") continue;
          let render = "";
          try {
            render = new URL(src, window.location.href).searchParams.get("render") ?? "";
          } catch {
            continue;
          }
          if (!render || render === "explicit") continue;
          const html = document.documentElement.outerHTML;
          const executions = [...html.matchAll(/grecaptcha(?:\.enterprise)?\.execute\(\s*["']([^"']+)["'][\s\S]{0,300}?action\s*:\s*["']([^"']+)["']/gi)]
            .filter((match) => match[1] === render);
          const actions = new Set(executions.map((match) => match[2]!));
          for (const element of Array.from(document.querySelectorAll("[data-sitekey][data-action]"))) {
            if (element.getAttribute("data-sitekey") === render && element.getAttribute("data-action")?.trim()) actions.add(element.getAttribute("data-action")!.trim());
          }
          if (actions.size > 1) metadataConflict = true;
          const isEnterprise = providerKind === "recaptcha_v2_enterprise" || /grecaptcha\.enterprise\.execute/i.test(html);
          found.push({
            kind: "recaptcha_v3",
            siteKey: render,
            ...(actions.size === 1 ? { action: [...actions][0] } : {}),
            ...(isEnterprise ? { isEnterprise: true } : {})
          });
        }
        return found;
      }

      function providerScriptKind(src: string): "recaptcha_v2" | "recaptcha_v2_enterprise" | "hcaptcha" | "turnstile" | null {
        let url: URL;
        try { url = new URL(src, window.location.href); } catch { return null; }
        if (url.protocol !== "https:") return null;
        const hostname = url.hostname.toLowerCase();
        const pathname = url.pathname.toLowerCase();
        if (recaptchaApiDomain(src) && pathname === "/recaptcha/api.js") return "recaptcha_v2";
        if (recaptchaApiDomain(src) && pathname === "/recaptcha/enterprise.js") return "recaptcha_v2_enterprise";
        if ((hostname === "hcaptcha.com" || hostname.endsWith(".hcaptcha.com")) && pathname === "/1/api.js") return "hcaptcha";
        if (hostname === "challenges.cloudflare.com" && /^\/turnstile\/v\d+\/api\.js$/u.test(pathname)) return "turnstile";
        return null;
      }

      function recaptchaApiDomain(src: string): "google.com" | "recaptcha.net" | undefined {
        try {
          const url = new URL(src, window.location.href);
          if (url.protocol !== "https:" || !url.pathname.startsWith("/recaptcha/")) return undefined;
          if (url.hostname === "www.google.com") return "google.com";
          if (["recaptcha.net", "www.recaptcha.net"].includes(url.hostname)) return "recaptcha.net";
        } catch { /* No provider domain can be established. */ }
        return undefined;
      }

      function readSiteKey(element: Element): string | null {
        const direct = element.getAttribute("data-sitekey") || element.getAttribute("data-site-key");
        if (direct) return direct;

        const src = element.getAttribute("src");
        if (src) {
          try {
            const url = new URL(src, window.location.href);
            return url.searchParams.get("sitekey") || url.searchParams.get("k");
          } catch {
            return null;
          }
        }
        return null;
      }

      function readRecaptchaMetadata(element: Element) {
        const wrapper = element.closest("[data-sitekey], .g-recaptcha");
        const directSize = element.getAttribute("data-size") || wrapper?.getAttribute("data-size");
        const directDataS = element.getAttribute("data-s") || wrapper?.getAttribute("data-s");
        let iframeSize: string | null = null;
        let iframeDataS: string | null = null;
        const src = element.getAttribute("src");
        if (src) {
          try {
            const url = new URL(src, window.location.href);
            iframeSize = url.searchParams.get("size");
            iframeDataS = url.searchParams.get("data-s") || url.searchParams.get("s");
          } catch {
            // Attribute metadata remains authoritative when an iframe URL is malformed.
          }
        }
        const recaptchaDataSValue = (directDataS || iframeDataS || "").trim();
        return {
          isInvisible: (directSize || iframeSize || "").trim().toLowerCase() === "invisible",
          ...(recaptchaDataSValue ? { recaptchaDataSValue } : {})
        };
      }

      function inferKind(element: Element, fallback?: BrowserCaptchaKind): BrowserCaptchaKind | null {
        if (fallback) return fallback;
        if (isTurnstileIframe(element)) return "turnstile";
        const src = element.getAttribute("src") ?? "";
        const haystack = `${element.className ?? ""} ${element.id ?? ""} ${src} ${element.outerHTML.slice(0, 500)}`.toLowerCase();
        if (/hcaptcha|h-captcha/.test(haystack)) return "hcaptcha";
        if (/recaptcha\/enterprise|enterprise\.js|grecaptcha\.enterprise/.test(haystack)) return "recaptcha_v2_enterprise";
        if (/recaptcha|g-recaptcha|google\.com\/recaptcha|recaptcha\.net\/recaptcha/.test(haystack)) return "recaptcha_v2";
        if (/turnstile|cf-turnstile/.test(haystack)) return "turnstile";
        return null;
      }

      function isTurnstileIframe(element: Element) {
        if (!(element instanceof HTMLIFrameElement)) return false;
        try {
          const url = new URL(element.getAttribute("src") ?? "", window.location.href);
          if (url.hostname.toLowerCase() !== "challenges.cloudflare.com") return false;
          return url.pathname.split("/").some((segment) => segment.toLowerCase() === "turnstile");
        } catch {
          return false;
        }
      }

      function findInlineChallenges(html: string): BrowserCaptchaChallenge[] {
        const checks: Array<{ kind: BrowserCaptchaKind; patterns: RegExp[] }> = [
          {
            kind: "turnstile",
            patterns: [/turnstile\.render[\s\S]{0,400}?sitekey["']?\s*[:=]\s*["']([^"']+)["']/i, /cf-turnstile[\s\S]{0,400}?data-sitekey=["']([^"']+)["']/i]
          },
          {
            kind: "recaptcha_v2_enterprise",
            patterns: [/grecaptcha\.enterprise\.render[\s\S]{0,400}?sitekey["']?\s*[:=]\s*["']([^"']+)["']/i, /recaptcha\/enterprise[\s\S]{0,400}?[?&]k=([^&"']+)/i]
          },
          {
            kind: "recaptcha_v2",
            patterns: hasEnterpriseScript
              ? []
              : [/grecaptcha\.render[\s\S]{0,400}?sitekey["']?\s*[:=]\s*["']([^"']+)["']/i, /g-recaptcha[\s\S]{0,400}?data-sitekey=["']([^"']+)["']/i]
          },
          {
            kind: "hcaptcha",
            patterns: [/hcaptcha\.render[\s\S]{0,400}?sitekey["']?\s*[:=]\s*["']([^"']+)["']/i, /h-captcha[\s\S]{0,400}?data-sitekey=["']([^"']+)["']/i]
          }
        ];

        const found: BrowserCaptchaChallenge[] = [];
        // Only literal options belonging to the same render call are usable.
        // Dynamic options need runtime instrumentation, never a page-wide action guess.
        for (const match of html.matchAll(/turnstile\.render\(\s*[^,]{1,256},\s*\{([^}]{1,2000})\}/g)) {
          const siteKey = match[1]!.match(/(?:^|[,\s])(?:["']?sitekey["']?)\s*:\s*["']([^"']+)["']/)?.[1];
          const action = match[1]!.match(/(?:^|[,\s])(?:["']?action["']?)\s*:\s*["']([^"']+)["']/)?.[1];
          if (siteKey && action) found.push({ kind: "turnstile", siteKey, action });
        }
        for (const check of checks) {
          for (const pattern of check.patterns) {
            const global = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
            for (const match of html.matchAll(global)) {
              if (match[1]) found.push({ kind: check.kind, siteKey: match[1] });
            }
          }
        }
        return found;
      }
    },
    { customSelector: selector, requested: requestedKind }
  );
  if (observation && "error" in observation) {
    throw new PlaywrightStepError(
      observation.error === "ambiguous"
        ? "Legacy CAPTCHA challenge is mixed or ambiguous"
        : "Legacy CAPTCHA selector or metadata is incomplete",
      "captcha",
      false,
      {
        manualReviewCode: observation.error === "ambiguous" ? "legacy_captcha_ambiguous" : "legacy_captcha_incomplete",
        captchaKind: requestedKind ?? "unknown"
      }
    );
  }
  return observation;
}


export function isReadBlogPlacementRecipe(recipe: PlacementRecipe, publicUrlExamples: string[]) {
  if (recipe.fingerprint?.startsWith("read_blog_family:")) return true;
  if (recipe.publicPathHints?.some((hint) => normalizePathname(hint).toLowerCase() === "/read-blog")) return true;
  return publicUrlExamples.some((example) => {
    const parsed = safeUrl(example);
    return Boolean(parsed?.pathname.split("/").filter(Boolean).some((segment) => segment.toLowerCase() === "read-blog"));
  });
}


export function normalizePlacementRecipe(input: unknown): PlacementRecipe {
  const record = readRecord(input);
  if (!record) return {};
  const fieldSelectors = readRecord(record.fieldSelectors);
  return {
    version: record.version === 2 ? 2 : undefined,
    placementType: typeof record.placementType === "string" ? record.placementType : undefined,
    fingerprint: typeof record.fingerprint === "string" ? record.fingerprint : undefined,
    source: typeof record.source === "string" ? record.source : undefined,
    confidence: typeof record.confidence === "number" ? record.confidence : undefined,
    registrationUrls: stringArray(record.registrationUrls),
    loginUrls: stringArray(record.loginUrls),
    editUrls: stringArray(record.editUrls),
    contentSubmitUrls: stringArray(record.contentSubmitUrls),
    submitUrls: stringArray(record.submitUrls),
    submitPaths: stringArray(record.submitPaths),
    publicUrlExamples: stringArray(record.publicUrlExamples),
    avoidUrls: stringArray(record.avoidUrls),
    avoidPaths: stringArray(record.avoidPaths),
    titleSelectors: uniqueStrings([...stringArray(record.titleSelectors), ...stringArray(fieldSelectors?.title)]),
    descriptionSelectors: uniqueStrings([
      ...stringArray(record.descriptionSelectors),
      ...stringArray(fieldSelectors?.bio),
      ...stringArray(fieldSelectors?.content)
    ]),
    linkSelectors: uniqueStrings([...stringArray(record.linkSelectors), ...stringArray(fieldSelectors?.website)]),
    submitSelectors: stringArray(record.submitSelectors),
    publicPathHints: stringArray(record.publicPathHints),
    publicUrlPattern: typeof record.publicUrlPattern === "string" ? record.publicUrlPattern : undefined,
    domainAliases: stringArray(record.domainAliases),
    requiresEmail: typeof record.requiresEmail === "boolean" ? record.requiresEmail : undefined,
    captchaKinds: stringArray(record.captchaKinds),
    avoidSelectors: stringArray(record.avoidSelectors),
    fieldSelectors: fieldSelectors
      ? {
          title: stringArray(fieldSelectors.title),
          bio: stringArray(fieldSelectors.bio),
          website: stringArray(fieldSelectors.website),
          content: stringArray(fieldSelectors.content)
        }
      : undefined
  };
}


export function contentSubmissionUrlRank(rawUrl: string, publicUrlExamples: string[]) {
  const parsed = safeUrl(rawUrl);
  if (!parsed) return 99;
  const path = normalizePathname(parsed.pathname).toLowerCase();
  const haystack = `${path}${parsed.search}`.toLowerCase();
  const rootPublicExamples = publicUrlExamples.some((example) => {
    const exampleUrl = safeUrl(example);
    return Boolean(exampleUrl && exampleUrl.hostname === parsed.hostname && exampleUrl.pathname.split("/").filter(Boolean).length <= 1);
  });

  if (isQueryBasedContentSubmissionUrl(parsed)) return 0;
  if (/(?:^|\/)(?:write|write-for-us|compose)(?:\/|$|\?)/.test(haystack)) return 1;
  if (/guest[/-]?post|submit[/-]?(blog|post|article)/.test(haystack)) return 1;
  if (rootPublicExamples && /(?:^|\/)(?:blog|blogs|article|articles|post|posts)(?:\/|$|\?)/.test(haystack)) return 2;
  if (/add[/-]?(blog|article)|create[/-]?(blog|article)|new[/-]?(blog|article)|(?:blog|blogs|article|articles)\/(?:create|add|new)/.test(haystack)) return 3;
  if (/add[/-]?post|create[/-]?post|new[/-]?post|(?:post|posts)\/(?:create|add|new)/.test(haystack)) return 6;
  return 5;
}


export function buildSelectorList(...selectorGroups: Array<string[] | string | undefined>) {
  return uniqueStrings(
    selectorGroups.flatMap((group) => {
      if (!group) return [];
      if (Array.isArray(group)) return group;
      return group.split(",").map((selector) => selector.trim()).filter(Boolean);
    })
  ).join(", ");
}


export function matchesInstructionExplicitSubmitUrl(rawUrl: string, recipe: PlacementRecipe) {
  const parsed = safeUrl(rawUrl);
  if (!parsed) return false;
  const normalizedPath = normalizePathname(parsed.pathname).toLowerCase();
  return [...(recipe.submitUrls ?? []), ...(recipe.submitPaths ?? [])].some((entry) => {
    const entryUrl = safeUrl(entry);
    if (entryUrl) return stripWww(entryUrl.hostname) === stripWww(parsed.hostname) && normalizePathname(entryUrl.pathname).toLowerCase() === normalizedPath;
    return normalizePathname(entry.split("?")[0] ?? entry).toLowerCase() === normalizedPath;
  });
}


export function matchesInstructionAvoidList(rawUrl: string, recipe: PlacementRecipe) {
  const parsed = safeUrl(rawUrl);
  if (!parsed) return true;
  const normalized = parsed.toString().toLowerCase();
  const normalizedPath = normalizePathname(parsed.pathname).toLowerCase();
  if ((recipe.avoidUrls ?? []).some((avoidUrl) => normalized.includes(avoidUrl.toLowerCase()))) return true;
  return (recipe.avoidPaths ?? []).some((avoidPath) => normalizedPath.startsWith(normalizePathname(avoidPath).toLowerCase()));
}


export async function injectTurnstileToken(page: Page, responseSelector: string | undefined, token: string) {
  await injectCaptchaToken(page, "turnstile", responseSelector, token);
}


export function isLikelyPublicPlacementUrl(url: string) {
  return !isLikelyPrivatePlacementUrl(url);
}


export async function detectProfileDiscoveryBlocker(page: Page): Promise<ProfileDiscoveryBlocker | null> {
  const htmlFragment = await captureHtmlFragment(page);
  if (!htmlFragment) return null;

  if (hasRegistrationClosedSignal(htmlFragment)) {
    return {
      manualReviewCode: "registration_closed",
      manualReviewReason: "MVP4 runtime discovery reached a page where new registration or public posting is disabled",
      url: page.url(),
      htmlFragment
    };
  }

  const hasLoginForm =
    /<form\b[^>]*(?:id|name)=["']?[^"'\s>]*login/i.test(htmlFragment) ||
    /action=["'][^"']*member\.php\?mod=logging/i.test(htmlFragment) ||
    (/<input\b[^>]*name=["']username["']/i.test(htmlFragment) && /<input\b[^>]*name=["']password["']/i.test(htmlFragment));
  if (!hasLoginForm) return null;

  const hasCaptcha = /seccodeverify|captcha|recaptcha|hcaptcha|turnstile/i.test(htmlFragment);
  return {
    manualReviewCode: hasCaptcha ? "profile_auth_captcha" : "profile_auth_required",
    manualReviewReason: hasCaptcha
      ? "MVP4 runtime discovery reached a profile/auth page that requires login with CAPTCHA before profile editing"
      : "MVP4 runtime discovery reached a profile/auth page that requires login before profile editing",
    url: page.url(),
    htmlFragment
  };
}


export function chooseProfileDiscoveryBlocker(current: ProfileDiscoveryBlocker | null, next: ProfileDiscoveryBlocker | null) {
  if (!next) return current;
  if (!current) return next;
  if (current.manualReviewCode === "registration_closed") return current;
  if (next.manualReviewCode === "registration_closed") return next;
  if (current.manualReviewCode === "profile_auth_required" && next.manualReviewCode === "profile_auth_captcha") return next;
  return current;
}
