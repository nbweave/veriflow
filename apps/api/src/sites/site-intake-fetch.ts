import { assertPublicCandidateUrl } from "./learning-candidate-preflight";
import { parseGenericRegistrationExplorerHeader } from "./generic-registration-discovery-explorer";
import type {
  BrowserSiteIntakeObservation,
  CandidatePageSnapshot,
  Discovery,
  FollowUpRequest,
  SiteIntakeAnalysisOptions,
  SiteRegistrationMap
} from "./site-intake-analysis-types";
import {
  parseAttributes,
  resolveUrl,
  stripTags
} from "./site-intake-html";
import {
  discoverFromHtml,
  findRegistrationEntryLinks,
  isCompleteRegistrationDiscovery,
  scoreRegistrationDiscovery
} from "./site-intake-discovery";

export async function resolveCandidateSnapshot(
  url: string,
  options: SiteIntakeAnalysisOptions
): Promise<CandidatePageSnapshot> {
  const primary = await resolvePreRegistrationSnapshot(await fetchCandidatePage(url, url, options), options);
  if (!primary.html) return primary;

  const primaryDiscovery = discoverFromHtml(primary.url, primary.html);
  const discoveredEntryLinks = findRegistrationEntryLinks(primary.url, primary.html);
  const shouldProbeRegistrationLinks = shouldProbeRegistrationEntryLinks(primary, primaryDiscovery, discoveredEntryLinks);
  if ((isCompleteRegistrationDiscovery(primaryDiscovery) && !shouldProbeRegistrationLinks) || discoveredEntryLinks.length === 0) {
    return {
      ...primary,
      discoveredEntryLinks
    };
  }

  let bestLinked: CandidatePageSnapshot | undefined;
  let bestLinkedScore = scoreRegistrationDiscovery(primaryDiscovery);
  for (const link of discoveredEntryLinks.slice(0, options.maxEntryLinksToFetch ?? 3)) {
    const linked = await resolvePreRegistrationSnapshot(await fetchCandidatePage(link.url, primary.entryUrl, options), options);
    if (!linked.html) continue;
    const linkedDiscovery = discoverFromHtml(linked.url, linked.html);
    const linkedScore = scoreRegistrationDiscovery(linkedDiscovery);
    if (linkedScore > bestLinkedScore) {
      bestLinked = linked;
      bestLinkedScore = linkedScore;
    }
    if (isCompleteRegistrationDiscovery(linkedDiscovery)) {
      return {
        ...linked,
        discoveredEntryLinks
      };
    }
  }

  return {
    ...(bestLinked ?? primary),
    discoveredEntryLinks
  };
}

async function resolvePreRegistrationSnapshot(
  snapshot: CandidatePageSnapshot,
  options: SiteIntakeAnalysisOptions
): Promise<CandidatePageSnapshot> {
  if (!snapshot.html) return snapshot;
  const discovery = discoverFromHtml(snapshot.url, snapshot.html);
  if (isCompleteRegistrationDiscovery(discovery)) return snapshot;

  if (options.followAgreementForms === false) return snapshot;
  const followUp = findAgreementFollowUpRequest(snapshot.url, snapshot.html);
  if (!followUp) return snapshot;
  if (followUp.waitBeforeMs && followUp.waitBeforeMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, followUp.waitBeforeMs));
  }

  const accepted = await fetchCandidatePage(followUp.url, snapshot.entryUrl, options, followUp.init);
  if (!accepted.html) return snapshot;

  const acceptedScore = scoreRegistrationDiscovery(discoverFromHtml(accepted.url, accepted.html));
  const snapshotScore = scoreRegistrationDiscovery(discovery);
  return acceptedScore > snapshotScore ? accepted : snapshot;
}

function shouldProbeRegistrationEntryLinks(
  snapshot: CandidatePageSnapshot,
  discovery: Discovery,
  links: SiteRegistrationMap["discoveredEntryLinks"]
) {
  if (!isLoginLocation(snapshot.url) && !isLoginLocation(discovery.form?.actionUrl ?? "")) return false;
  return links.some((link) => {
    const context = `${link.url} ${link.label ?? ""} ${link.evidence}`.toLowerCase();
    return /signup|sign-up|sign[_ -]?up|register|registration|create.?account|new.?account/.test(context);
  });
}

function isLoginLocation(rawUrl: string) {
  try {
    const url = new URL(rawUrl);
    return /(?:^|\/)(?:login|log-in|signin|sign-in|auth)(?:\/|$)/i.test(url.pathname) ||
      /[?&](?:action|mode|do)=(?:login|signin|logging)(?:&|$)/i.test(url.search);
  } catch {
    return false;
  }
}

async function fetchCandidatePage(
  url: string,
  entryUrl: string,
  options: SiteIntakeAnalysisOptions,
  init?: RequestInit
): Promise<CandidatePageSnapshot> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
  try {
    let currentUrl = url;
    let currentInit = init;
    let response: Response | undefined;
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      if (!options.fetchImpl) await assertPublicCandidateUrl(currentUrl);
      response = await fetchImpl(currentUrl, {
        ...currentInit,
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "user-agent": "VeriFlow MVP4 site-intake analyzer/1.0",
          accept: "text/html,application/xhtml+xml",
          ...(currentInit?.headers ?? {})
        }
      });
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) break;
      if (redirectCount === 5) throw new Error("Too many candidate redirects");
      currentUrl = new URL(location, currentUrl).toString();
      currentInit = response.status === 307 || response.status === 308 ? currentInit : undefined;
    }
    if (!response) throw new Error("Candidate request did not return a response");
    const contentType = response.headers.get("content-type") ?? "";
    const text = contentType.includes("text/html") || contentType === "" ? await response.text() : "";
    return {
      source: text ? "html_fetch" : "url_fallback",
      url: response.url || currentUrl,
      entryUrl,
      status: response.status,
      html: text ? text.slice(0, 500_000) : undefined,
      browserVerifiedTermsSubmitToggle: options.trustedBrowserEvidence === true &&
        response.headers.get("x-veriflow-terms-submit-toggle") === "verified",
      browserObservation: options.trustedBrowserEvidence === true
        ? readBrowserObservation(response, response.url || currentUrl)
        : undefined,
      error: text ? undefined : `Unsupported content-type: ${contentType || "unknown"}`
    };
  } catch (error) {
    return {
      source: "url_fallback",
      url,
      entryUrl,
      error: error instanceof Error ? error.message : String(error)
    };
  } finally {
    clearTimeout(timeout);
  }
}

function readBrowserObservation(response: Response, finalUrl: string): BrowserSiteIntakeObservation | undefined {
  const screenshotPath = headerText(response.headers, "x-veriflow-browser-screenshot-path");
  const tracePath = headerText(response.headers, "x-veriflow-browser-trace-path");
  const title = decodedHeader(response.headers, "x-veriflow-browser-title");
  const errorMessage = decodedHeader(response.headers, "x-veriflow-browser-error");
  const registrationExplorer = parseGenericRegistrationExplorerHeader(response.headers.get("x-veriflow-registration-explorer"));
  if (!screenshotPath && !tracePath && !title && !errorMessage && !registrationExplorer) return undefined;
  return {
    status: errorMessage ? "failed" : "completed",
    checkedAt: new Date().toISOString(),
    finalUrl,
    ...(title ? { title } : {}),
    ...(response.status ? { httpStatus: response.status } : {}),
    ...(registrationExplorer ? { registrationExplorer } : {}),
    ...(errorMessage ? { error: { category: classifyBrowserObservationError(errorMessage), message: errorMessage } } : {}),
    ...(screenshotPath || tracePath
      ? {
          artifacts: {
            ...(screenshotPath ? { screenshotPath } : {}),
            ...(tracePath ? { tracePath } : {})
          }
        }
      : {})
  };
}

function headerText(headers: Headers, name: string) {
  const value = headers.get(name);
  return value && value.trim() ? value.trim().slice(0, 1000) : undefined;
}

function decodedHeader(headers: Headers, name: string) {
  const value = headerText(headers, name);
  if (!value) return undefined;
  try {
    return decodeURIComponent(value).slice(0, 1000);
  } catch {
    return value;
  }
}

function classifyBrowserObservationError(message: string) {
  const lower = message.toLowerCase();
  if (lower.includes("timeout")) return "timeout";
  if (lower.includes("blocked unsafe method")) return "unsafe_method_blocked";
  if (lower.includes("net::") || lower.includes("network")) return "network";
  return "browser_error";
}

function findAgreementFollowUpRequest(baseUrl: string, html: string): FollowUpRequest | undefined {
  const forms = html.match(/<form\b[\s\S]*?<\/form>/gi) ?? [];
  for (const formHtml of forms) {
    const formOpen = formHtml.match(/<form\b[^>]*>/i)?.[0] ?? "";
    const attrs = parseAttributes(formOpen);
    const haystack = `${attrs.id ?? ""} ${attrs.name ?? ""} ${attrs.action ?? ""} ${stripTags(formHtml)}`.toLowerCase();
    if (!isAgreementForm(haystack, formHtml)) continue;

    const actionUrl = resolveUrl(baseUrl, attrs.action) ?? baseUrl;
    const params = new URLSearchParams();
    for (const inputHtml of formHtml.match(/<input\b[^>]*>/gi) ?? []) {
      const inputAttrs = parseAttributes(inputHtml);
      const name = inputAttrs.name;
      if (!name || isNegativeAgreementControl(inputAttrs)) continue;
      if (shouldSubmitAgreementControl(inputAttrs)) {
        params.set(name, inputAttrs.value || "1");
      } else if ((inputAttrs.type ?? "").toLowerCase() === "hidden") {
        params.set(name, inputAttrs.value ?? "");
      }
    }

    if (![...params.keys()].some((key) => /agree|accept|terms?|rules?/i.test(key))) continue;

    const method = (attrs.method ?? "get").toUpperCase();
    if (method === "POST") {
      return {
        url: actionUrl,
        waitBeforeMs: phpBbAgreementMinimumAgeWaitMs(formHtml),
        init: {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: params
        }
      };
    }

    const target = new URL(actionUrl);
    for (const [key, value] of params.entries()) target.searchParams.set(key, value);
    return { url: target.toString() };
  }
  return undefined;
}

const PHPBB_AGREEMENT_MINIMUM_AGE_MS = 6_500;

/**
 * phpBB rejects an agreement submitted too quickly and renders the agreement
 * again.  Wait only for the exact tokenized phpBB agreement shape, bounded so
 * arbitrary pages cannot stall intake analysis for an untrusted duration.
 */
function phpBbAgreementMinimumAgeWaitMs(formHtml: string): number | undefined {
  const inputs = (formHtml.match(/<input\b[^>]*>/gi) ?? []).map(parseAttributes);
  const creationTime = inputs.find((attrs) => attrs.name?.toLowerCase() === "creation_time")?.value;
  const formToken = inputs.find((attrs) => attrs.name?.toLowerCase() === "form_token")?.value;
  const agreedSubmit = inputs.some((attrs) =>
    attrs.name?.toLowerCase() === "agreed" && !isNegativeAgreementControl(attrs)
  );
  if (!creationTime || !formToken || !agreedSubmit || !/^\d{9,12}$/.test(creationTime)) return undefined;

  const createdAtMs = Number(creationTime) * 1_000;
  if (!Number.isFinite(createdAtMs)) return undefined;
  return Math.min(PHPBB_AGREEMENT_MINIMUM_AGE_MS, Math.max(0, createdAtMs + PHPBB_AGREEMENT_MINIMUM_AGE_MS - Date.now()));
}

function isAgreementForm(haystack: string, formHtml: string) {
  const agreementContext = /terms|conditions|rules|agreement|privacy|policy|agree|accept|legally bound|registration/i.test(haystack);
  const positiveSubmit = (formHtml.match(/<(input|button)\b[\s\S]*?(?:>|<\/button>)/gi) ?? []).some((controlHtml) => {
    const attrs = parseAttributes(controlHtml.match(/<\w+\b[^>]*>/i)?.[0] ?? controlHtml);
    if (isNegativeAgreementControl(attrs)) return false;
    const text = `${attrs.name ?? ""} ${attrs.id ?? ""} ${attrs.value ?? ""} ${stripTags(controlHtml)}`;
    return /agree|accept|continue|register|terms|rules/i.test(text);
  });
  return agreementContext && positiveSubmit;
}

function shouldSubmitAgreementControl(attrs: Record<string, string>) {
  const type = (attrs.type ?? "submit").toLowerCase();
  if (!["submit", "button", "hidden"].includes(type)) return false;
  const haystack = `${attrs.name ?? ""} ${attrs.id ?? ""} ${attrs.value ?? ""}`.toLowerCase();
  return /agree|accept|terms?|rules?|continue|register/.test(haystack);
}

function isNegativeAgreementControl(attrs: Record<string, string>) {
  const haystack = `${attrs.name ?? ""} ${attrs.id ?? ""} ${attrs.value ?? ""}`.toLowerCase();
  return /not[_-]?agree|do not agree|decline|cancel|reject/.test(haystack);
}
