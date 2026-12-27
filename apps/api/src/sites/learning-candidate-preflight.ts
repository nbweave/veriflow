import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { SiteIntakeAnalysis } from "./site-intake-analysis";

export type LearningPreflightStatus = "viable" | "cooldown" | "terminal_blocked" | "auth_wall" | "individual_scenario_required";

export interface LearningCandidatePreflight {
  version: 1;
  strategyVersion?: 2;
  entryUrlsTried?: string[];
  status: LearningPreflightStatus;
  score: number;
  checkedAt: string;
  fetchedUrl?: string;
  httpStatus?: number;
  reason: string;
  signals: string[];
}

export function classifyLearningPreflight(analysis: SiteIntakeAnalysis, checkedAt = new Date()): LearningCandidatePreflight {
  const { capabilities } = analysis;
  const signals: string[] = [];
  let score = 0;

  if (analysis.source !== "html_fetch" || !analysis.httpStatus) {
    return result("terminal_blocked", 0, analysis.reason || "Site did not return HTML", signals, analysis, checkedAt);
  }
  if ([404, 410, 451].includes(analysis.httpStatus)) {
    return result("terminal_blocked", 0, `HTTP ${analysis.httpStatus}`, signals, analysis, checkedAt);
  }
  if ([429, 503].includes(analysis.httpStatus) || capabilities.botChallengeDetected) {
    return result("cooldown", 5, capabilities.botChallengeDetected ? "Bot challenge detected" : `HTTP ${analysis.httpStatus}`, signals, analysis, checkedAt);
  }
  if (capabilities.captchaDetected) {
    signals.push("captcha");
    return result("terminal_blocked", 0, "CAPTCHA deferred by deterministic non-CAPTCHA policy", signals, analysis, checkedAt);
  }
  if (capabilities.publicPostingUnavailableDetected) {
    return result("terminal_blocked", 0, "Public posting is unavailable", signals, analysis, checkedAt);
  }
  if (
    capabilities.unsupportedRequiredFieldDetected &&
    !["wowonder_extended_v1", "ossn_standard_v1"].includes(analysis.registrationMap.extendedRegistration?.kind ?? "")
  ) {
    return result("terminal_blocked", 10, "Unsupported required field detected", signals, analysis, checkedAt);
  }
  if (capabilities.authWallDetected && !capabilities.registrationFormDetected) {
    return result("auth_wall", 15, "Login wall without registration path", signals, analysis, checkedAt);
  }
  // A generic homepage, a stale redirected URL or an empty browser page does
  // not become an "individual scenario".  That backlog is reserved for a
  // real current registration/direct-submission form whose one or two exact
  // selectors still need to be learned.  Otherwise the operator cannot tell
  // a repairable flow from an obsolete source row.
  if (!capabilities.registrationFormDetected && analysis.registrationMap.mode !== "direct_submission") {
    return result("terminal_blocked", 0, "No current registration or direct-submission form", signals, analysis, checkedAt);
  }
  // Newsletter widgets frequently expose an email input and a submit control,
  // which made the generic HTML detector treat them as account registration.
  // Keep those false positives out of the expensive individual-scenario queue.
  if (analysis.registrationMap.mode === "registration" && isNewsletterSubscriptionForm(analysis)) {
    signals.push("newsletter_subscription");
    return result("terminal_blocked", 0, "Newsletter subscription is not account registration", signals, analysis, checkedAt);
  }

  const unresolvedFields = unresolvedScenarioFields(analysis);
  if (unresolvedFields.length > 0) {
    return result(
      "individual_scenario_required",
      25,
      `Individual scenario required: detected selectors are missing for ${unresolvedFields.join(", ")}`,
      signals,
      analysis,
      checkedAt
    );
  }

  if (analysis.httpStatus >= 200 && analysis.httpStatus < 400) {
    score += 35;
    signals.push("reachable_html");
  }
  if (capabilities.registrationFormDetected) {
    score += 35;
    signals.push("registration_form");
  }
  if (analysis.registrationMap.mode === "direct_submission") {
    score += 35;
    signals.push("direct_submission");
  }
  if (capabilities.profileUrlDetected) {
    score += 10;
    signals.push("profile_url");
  }
  if (capabilities.descriptionFieldDetected) {
    score += 10;
    signals.push("description_field");
  }
  if (capabilities.linkFieldDetected) {
    score += 15;
    signals.push("link_field");
  }
  if (capabilities.emailConfirmationLikely) signals.push("email_confirmation");
  if (score < 60) {
    return result("terminal_blocked", score, "No actionable registration or placement path", signals, analysis, checkedAt);
  }
  return result("viable", Math.min(100, score), "Actionable public placement path detected", signals, analysis, checkedAt);
}

export function readFreshLearningPreflight(analysis: unknown, now = new Date(), maxAgeMs?: number) {
  if (!analysis || typeof analysis !== "object" || Array.isArray(analysis)) return null;
  const value = (analysis as Record<string, unknown>).learningPreflight;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const probe = value as Partial<LearningCandidatePreflight>;
  const checkedAt = typeof probe.checkedAt === "string" ? new Date(probe.checkedAt) : null;
  if (!(["viable", "cooldown", "terminal_blocked", "auth_wall", "individual_scenario_required"] as string[]).includes(probe.status ?? "")) return null;
  const effectiveMaxAge = maxAgeMs ?? preflightTtlMs(probe.status as LearningPreflightStatus);
  if (!checkedAt || Number.isNaN(checkedAt.getTime()) || now.getTime() - checkedAt.getTime() > effectiveMaxAge) return null;
  return probe as LearningCandidatePreflight;
}

function preflightTtlMs(status: LearningPreflightStatus) {
  if (status === "terminal_blocked") return 30 * 24 * 60 * 60 * 1000;
  if (status === "auth_wall" || status === "individual_scenario_required") return 7 * 24 * 60 * 60 * 1000;
  if (status === "cooldown") return 60 * 60 * 1000;
  return 24 * 60 * 60 * 1000;
}

function unresolvedScenarioFields(analysis: SiteIntakeAnalysis) {
  const fields = analysis.registrationMap.fields;
  const unresolved = new Set<string>();
  if (analysis.registrationMap.mode === "registration") {
    if (!fields.email || fields.email.source !== "detected") unresolved.add("email");
    if (!fields.password || fields.password.source !== "detected") unresolved.add("password");
  }
  if (!analysis.capabilities.descriptionFieldDetected || fields.description?.source === "fallback") unresolved.add("description");
  if (!analysis.capabilities.linkFieldDetected || fields.link?.source === "fallback") unresolved.add("link");
  return [...unresolved];
}

function isNewsletterSubscriptionForm(analysis: SiteIntakeAnalysis) {
  const submit = analysis.registrationMap.submit;
  const selector = submit?.selector ?? "";
  const evidence = (submit?.evidence ?? []).join(" ");
  const detectedPassword = analysis.registrationMap.fields.password?.source === "detected";
  const detectedUsername = analysis.registrationMap.fields.username?.source === "detected";
  const dedicatedMailingControl = /(?:name|id)[^\]]*(?:newsletter|subscribe)|#(?:newsletter|subscribe)/i.test(selector);
  const dedicatedMailingForm = /form (?:id|name|action)=[^ ]*(?:newsletter|subscribe|mailchimp|list-manage|mailerlite|createsend)/i.test(evidence);
  const externalMailingProvider = /(?:mailchimp|list-manage|mailerlite|createsend)/i.test(evidence);
  const mailingCopy = /(?:newsletter|subscribe|subscription|mailing[\s_-]*list)/i.test(`${selector} ${evidence}`);
  return externalMailingProvider || (!detectedPassword && (dedicatedMailingForm || dedicatedMailingControl || (!detectedUsername && mailingCopy)));
}

export async function assertPublicCandidateUrl(value: string) {
  return (await resolvePublicCandidateUrl(value)).url;
}

export async function assertPublicStandardHttpsUrl(value: string) {
  const resolved = await resolvePublicCandidateUrl(value);
  if (
    resolved.url.protocol !== "https:" ||
    resolved.url.username ||
    resolved.url.password ||
    resolved.url.port
  ) {
    throw new Error("Only credential-free standard-port HTTPS public URLs are allowed");
  }
  return resolved.url;
}

export async function resolvePublicCandidateUrl(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("Only HTTP(S) candidate URLs are allowed");
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("Private candidate hostname is not allowed");
  }
  const addresses = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
    throw new Error("Candidate hostname resolves to a private or reserved address");
  }
  return { url, addresses };
}

export function isPrivateAddress(address: string): boolean {
  const mappedIpv4 = ipv4FromMappedIpv6(address);
  if (mappedIpv4) return isPrivateAddress(mappedIpv4);
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (isIP(address) === 6) {
    const normalized = canonicalIpv6(address);
    if (!normalized) return true;
    if (
      normalized === "::" ||
      normalized === "::1" ||
      normalized.startsWith("fc") ||
      normalized.startsWith("fd") ||
      /^fe[89ab]/.test(normalized) ||
      normalized.startsWith("ff")
    ) return true;
    return false;
  }
  return true;
}

export function ipv4FromMappedIpv6(address: string) {
  if (isIP(address) !== 6) return null;
  const normalized = canonicalIpv6(address);
  if (!normalized) return null;
  const hexadecimal = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hexadecimal) return null;
  const high = Number.parseInt(hexadecimal[1], 16);
  const low = Number.parseInt(hexadecimal[2], 16);
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
}

function canonicalIpv6(address: string) {
  try {
    return new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }
}

function result(
  status: LearningPreflightStatus,
  score: number,
  reason: string,
  signals: string[],
  analysis: SiteIntakeAnalysis,
  checkedAt: Date
): LearningCandidatePreflight {
  return {
    version: 1,
    status,
    score,
    checkedAt: checkedAt.toISOString(),
    fetchedUrl: analysis.fetchedUrl,
    httpStatus: analysis.httpStatus,
    reason,
    signals
  };
}
