import { createHash } from "node:crypto";
import type { Response } from "playwright";
import {
  computeStructuredPageStateHashes,
  inspectCurrentRegistrationCapability,
  registrationSubmitPending,
  type Hash,
  type StructuredPageState,
} from "@veriflow/shared";
import { parseWorkerStructuredPageState, restateWorkerStructuredPageState } from "./browser-structured-page-state";

type RegistrationCredentialValues = Readonly<{ loginIdentifier: string; email: string | null; password: string }>;

function registrationActionValue(action: StructuredPageState["actions"][number], credential: RegistrationCredentialValues) {
  if (action.valueRef === "EMAIL") return credential.email;
  if (["LOGIN_IDENTIFIER", "USERNAME", "DISPLAY_NAME"].includes(String(action.valueRef))) return credential.loginIdentifier;
  if (action.valueRef === "PASSWORD" || action.valueRef === "PASSWORD_CONFIRMATION") return credential.password;
  return null;
}

export function invalidCombinedLoginIdentifierRepairAvailable(state: StructuredPageState, credential: RegistrationCredentialValues) {
  const active = state.surfaces.find((surface) => surface.active && surface.role === "LOGIN");
  if (!active) return false;
  return state.controls.some((control) => {
    if (control.surfaceId !== active.surfaceId || !control.required || control.ariaState.invalid !== true) return false;
    const action = state.actions.find((candidate) => candidate.tool === "FILL" && candidate.controlId === control.controlId);
    return invalidCombinedLoginIdentifierControl(control, action, credential);
  });
}

function invalidCombinedLoginIdentifierControl(control: StructuredPageState["controls"][number], action: StructuredPageState["actions"][number] | undefined, credential: RegistrationCredentialValues) {
  return Boolean(credential.email && ["LOGIN_IDENTIFIER", "USERNAME"].includes(String(action?.valueRef))
    && /(?:\bemail\b.*\b(?:user\s*name|login)\b|\b(?:user\s*name|login)\b.*\bemail\b)/iu.test(control.accessibleName ?? ""));
}

function invalidNativeEmailIdentifierControl(control: StructuredPageState["controls"][number], action: StructuredPageState["actions"][number] | undefined, credential: RegistrationCredentialValues) {
  return Boolean(credential.email && ["LOGIN_IDENTIFIER", "USERNAME"].includes(String(action?.valueRef))
    && control.validation?.some((item) => item.blocking && item.code === "INVALID_FORMAT"));
}

export function expectedPublicAnchor(targetLink: {
  anchor: string | null;
  linkFormat: "plain_url" | "anchor_html" | "anchor_markdown" | "anchor_bbcode";
}) {
  if (targetLink.linkFormat === "plain_url") return null;
  const anchor = targetLink.anchor?.trim();
  if (!anchor) throw new Error("PUBLIC_TARGET_ANCHOR_MISSING");
  return anchor;
}

export function loginIdentifierValue(
  state: StructuredPageState,
  action: StructuredPageState["actions"][number],
  credential: Readonly<{ email: string | null; loginIdentifier: string }>,
) {
  if (credential.email && action.valueRef === "EMAIL") return credential.email;
  return credential.loginIdentifier;
}

function exactHintUrl(value: unknown, origin: string) { try { if (typeof value !== "string") return null; const url = new URL(value); return url.origin === origin && !url.username && !url.password ? url.href : null; } catch { return null; } }
export function placementStartUrl(input: { preferredEditUrl: string | null; entryPath: string; canonicalOrigin: string }) {
  return input.preferredEditUrl ?? new URL(input.entryPath, input.canonicalOrigin).href;
}
function registrationSurfaceReady(state: StructuredPageState) {
  return inspectCurrentRegistrationCapability(state).ready;
}
export function requiredCredentialValidationBlocked(state: StructuredPageState, role: "REGISTRATION" | "LOGIN") {
  const surface = state.surfaces.find((candidate) => candidate.active && candidate.role === role);
  return Boolean(surface && state.controls.some((control) => control.surfaceId === surface.surfaceId && credentialValidationBlocked(control)));
}
function credentialValidationBlocked(control: StructuredPageState["controls"][number]) {
  if (!control.required) return false;
  if (control.validation?.some((item) => item.blocking)) return true;
  return control.ariaState.invalid === true && !["PRESENT", "SATISFIED", "CHECKED"].includes(control.completion);
}
function registrationSurfaceDiscoverable(state: StructuredPageState) {
  const deferred = stateWithoutCaptchaBlockers(state);
  return deferred ? inspectCurrentRegistrationCapability(deferred).ready : false;
}
/** The registration surface's one native submit is present but disabled (typically until the fields are filled).
 * It hands over to REGISTER work, which binds resources and fills; the strict capability is still required before any
 * submit, after re-observation shows the submit enabled. */
export function registrationSubmitPendingDiscoverable(state: StructuredPageState) {
  const deferred = stateWithoutCaptchaBlockers(state);
  return deferred ? registrationSubmitPending(deferred) : false;
}
function placementSurfaceReady(state: StructuredPageState) {
  return state.surfaces.some((surface) => surface.active && surface.role === "PLACEMENT"
    && surface.commit.kind !== "NONE" && surface.commit.kind !== "UNKNOWN" && !surface.blockers.length)
    && state.actions.some((action) => action.tool === "FILL" && ["WEBSITE", "PLACEMENT_CONTENT"].includes(String(action.valueRef)))
    && state.actions.some((action) => action.derivedIntent === "PLACEMENT_WRITE");
}
function placementSurfaceCandidate(state: StructuredPageState) {
  return state.surfaces.some((surface) => surface.active && surface.role === "PLACEMENT" && !surface.blockers.length)
    && state.actions.some((action) => action.tool === "FILL" && ["WEBSITE", "PLACEMENT_CONTENT"].includes(String(action.valueRef)));
}
function safeJsPlacementLabel(label: StructuredPageState["controls"][number]["accessibleName"]) {
  return Boolean(label && !/(?:delete|remove|purchase|pay|checkout|unsubscribe|logout|log\s*out)/iu.test(label)
    && /(?:save|publish|post|create|update|apply|submit)/iu.test(label));
}

export function renderPlacementContent(target: { url: string; anchor?: string | null; description?: string | null; renderedContent?: string | null; linkFormat: string }) {
  if (target.renderedContent?.trim()) return target.renderedContent.trim();
  const description = target.description?.trim();
  const anchor = target.anchor?.trim() || target.url;
  const link = target.linkFormat === "anchor_html" ? `<a href="${escapeHtml(target.url)}">${escapeHtml(anchor)}</a>`
    : target.linkFormat === "anchor_markdown" ? `[${anchor.replace(/[\\[\]]/gu, "\\$&")}](${target.url})`
      : target.linkFormat === "anchor_bbcode" ? `[url=${target.url.replace(/\]/gu, "%5D")}]${anchor.replace(/\]/gu, "&#93;")}[/url]`
        : target.url;
  return [description, link].filter(Boolean).join("\n\n");
}

function placementDisplayName(target: { url: string; anchor?: string | null; description?: string | null; title?: string | null }) {
  if (target.title?.trim()) return target.title.trim();
  if (target.anchor?.trim()) return target.anchor.trim();
  if (target.description?.trim()) return target.description.trim().split(/\r?\n/u)[0]!.slice(0, 160);
  return new URL(target.url).hostname;
}

function escapeHtml(value: string) {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}
function normalizedRuntimePath(value: string) {
  const normalized = value.replace(/\/{2,}/gu, "/").replace(/\/$/u, "");
  return normalized || "/";
}
function runtimeStateDigest(value: unknown): Hash {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}
function runtimeFamilyFingerprint(state: Omit<StructuredPageState, "hashes">): Hash | null {
  const meaningful = state.surfaces.filter((surface) => surface.role !== "UNKNOWN");
  return meaningful.length ? runtimeStateDigest({
    frameworkHints: state.page.frameworkHints,
    surfaces: meaningful.map((surface) => ({ role: surface.role, method: surface.method, blockers: surface.blockers, commit: surface.commit.kind })),
    semanticRoles: state.controls.filter((control) => !control.capabilities?.includes("CHECK_VIA_LABEL")).map((control) => control.semanticRole).filter((role) => role !== "UNKNOWN").sort(),
  }) : null;
}
function loginSurfaceReady(state: StructuredPageState) {
  return state.surfaces.some((surface) => surface.active && surface.role === "LOGIN"
    && surface.commit.kind !== "NONE" && surface.commit.kind !== "UNKNOWN" && !surface.blockers.length);
}
function loginSurfaceDiscoverable(state: StructuredPageState) {
  const deferred = stateWithoutCaptchaBlockers(state);
  return Boolean(deferred && loginSurfaceReady(deferred));
}
export function loginSubmitEffectAbsent(state: StructuredPageState) {
  return loginSurfaceReady(state) || loginSurfaceDiscoverable(state);
}
function captchaOnlyChallenge(state: StructuredPageState) {
  return state.blockers.length > 0 && state.blockers.every((blocker) => blocker.code === "CAPTCHA")
    && state.surfaces.every((surface) => surface.blockers.every((blocker) => blocker === "CAPTCHA"));
}
function stateWithoutCaptchaBlockers(state: StructuredPageState) {
  if (state.blockers.some((blocker) => blocker.code !== "CAPTCHA")
    || state.surfaces.some((surface) => surface.active && ["LOGIN", "REGISTRATION"].includes(surface.role) && surface.blockers.some((blocker) => blocker !== "CAPTCHA"))) return null;
  const { hashes, ...body } = state;
  const deferred = {
    ...body,
    blockers: body.blockers.filter((blocker) => blocker.code !== "CAPTCHA"),
    surfaces: body.surfaces.map((surface) => ({ ...surface, blockers: surface.blockers.filter((blocker) => blocker !== "CAPTCHA") })),
  };
  return parseWorkerStructuredPageState({ ...deferred, hashes: computeStructuredPageStateHashes(deferred, hashes.familyFingerprint) });
}
export function discoverPublishedContentUrl(before: StructuredPageState, after: StructuredPageState, currentUrl: string, origin: string) {
  const current = exactHintUrl(currentUrl, origin);
  const isPost = (path: string) => /\/(?:posts?|articles?|stories?|topics?|entries|p)\/[^/]+/iu.test(path)
    && !/\/(?:new|create|edit|draft|settings)(?:\/|$)/iu.test(path);
  if (current && new URL(current).pathname !== before.site.location.path && !new URL(current).search
    && isPost(new URL(current).pathname) && !after.surfaces.some((surface) => surface.active && surface.role === "PLACEMENT")) return current;
  const priorPaths = new Set(before.actions.flatMap((action) => action.navigation ? [action.navigation.path] : []));
  const candidates = [...new Set(after.actions.flatMap((action) => {
    const navigation = action.navigation;
    if (!navigation?.sameOrigin || priorPaths.has(navigation.path) || navigation.path === before.site.location.path) return [];
    if (!/^(?:view|open|read|see)\s+(?:the\s+|your\s+|published\s+)*(?:post|article|story|publication)|^(?:посмотреть|открыть|читать)\s+(?:публикацию|статью|запись)/iu.test(navigation.semanticLabel)) return [];
    const value = exactHintUrl(`${origin}${navigation.path}`, origin);
    return value ? [value] : [];
  }))];
  return candidates.length === 1 ? candidates[0]! : null;
}

function discoverPublicUrl(state: StructuredPageState, origin: string, historicalHint: unknown) {
  const current = state.page.kind === "PUBLIC_PROFILE" ? exactHintUrl(`${origin}${state.site.location.path}`, origin) : null;
  if (current) return current;
  const candidates = state.actions
    .filter((action) => action.derivedIntent === "NAVIGATION" && action.navigation?.sameOrigin && action.navigation.pathClass === "PUBLIC_PROFILE")
    .map((action) => exactHintUrl(`${origin}${action.navigation!.path}`, origin))
    .filter((value): value is string => Boolean(value));
  if (candidates.length === 1) return candidates[0]!;
  return exactHintUrl(historicalHint, origin);
}
function registrationObservation(state: StructuredPageState) {
  return {
    kind: "OBSERVATION_COMPLETED",
    pageState: restateWorkerStructuredPageState(state, { stage: "REGISTERING", progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY" } }),
    accountRoute: "FRESH_REGISTRATION",
    registrationPrefillReady: true,
    existingCredentialRef: null,
  };
}
export function classifyRegistrationPostSubmit(input: { verificationRequired: boolean; mailboxAvailable: boolean; accountCreated: boolean; registrationRejected?: boolean; silentMailboxVerificationCandidate?: boolean }) {
  if (input.verificationRequired) return input.mailboxAvailable ? "VERIFICATION" as const : "UNCERTAIN" as const;
  if (input.accountCreated) return "ACCOUNT" as const;
  if (input.registrationRejected) return "REJECTED" as const;
  return input.silentMailboxVerificationCandidate && input.mailboxAvailable ? "VERIFICATION" as const : "UNCERTAIN" as const;
}

/** Reduces a bounded JSON/plain-text/HTML response to a non-sensitive signal. Raw
 * response content is never returned or persisted. */
export async function classifyRegistrationMutationResponse(response: Pick<Response, "status" | "headers" | "text">) {
  const status = response.status();
  if (status >= 400 && status <= 499) return "REJECTED";
  if (status < 200 || status >= 300) return "UNKNOWN";
  let headers: Record<string, string> = {};
  try { headers = response.headers(); } catch { /* Missing headers keep the response unknown. */ }
  const contentType = String(headers["content-type"] ?? "").toLowerCase();
  const contentLength = Number(headers["content-length"] ?? "0");
  if (!/(?:application\/json|text\/plain|text\/html|application\/xhtml\+xml)/u.test(contentType) || contentLength > 65_536) return "UNKNOWN";
  const body = (await response.text().catch(() => "")).slice(0, 65_536).toLowerCase();
  if (!body) return "UNKNOWN";
  const responseText = /text\/html|application\/xhtml\+xml/u.test(contentType) ? visibleRegistrationResponseText(body) : body;
  if (/check (?:your )?e-?mail|verify (?:your )?e-?mail|confirmation (?:link|email)|activation (?:link|email)|email (?:verification|activation)|verification email|activation email/u.test(responseText)) return "VERIFICATION_REQUIRED";
  if (/"(?:success|ok)"\s*:\s*true|"status"\s*:\s*"success"|registration (?:successful|complete)|account (?:created|registered)/u.test(responseText)) return "ACCEPTED";
  if (/"(?:success|ok|status)"\s*:\s*false|"status"\s*:\s*"(?:error|failed|rejected)"|"errors?"\s*:\s*(?:\{\s*"|\[\s*[{])|registration (?:failed|rejected)|already (?:exists|registered|taken)|not available|unavailable|invalid (?:email|username|captcha)|(?:email|username).{0,40}(?:invalid|taken|required)/u.test(responseText)) return "REJECTED";
  if (/(?:blog\s*name).{0,60}(?:invalid|taken|required|not available|unavailable|already in use)|(?:invalid|taken|required|not available|unavailable|already in use).{0,60}(?:blog\s*name)/u.test(responseText)) return "REJECTED";
  return "UNKNOWN";
}
export function visibleRegistrationResponseText(html: string) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<[^>]+>/gu, " ")
    .replace(/&(?:nbsp|#160);/giu, " ")
    .replace(/&(?:amp|#38);/giu, "&")
    .replace(/&(?:lt|#60);/giu, "<")
    .replace(/&(?:gt|#62);/giu, ">")
    .replace(/&(?:quot|#34);/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

export {
  captchaOnlyChallenge,
  credentialValidationBlocked,
  discoverPublicUrl,
  exactHintUrl,
  invalidCombinedLoginIdentifierControl,
  invalidNativeEmailIdentifierControl,
  loginSurfaceDiscoverable,
  loginSurfaceReady,
  normalizedRuntimePath,
  placementDisplayName,
  placementSurfaceCandidate,
  placementSurfaceReady,
  registrationActionValue,
  registrationObservation,
  registrationSurfaceDiscoverable,
  registrationSurfaceReady,
  runtimeFamilyFingerprint,
  runtimeStateDigest,
  safeJsPlacementLabel,
};

export type { RegistrationCredentialValues };
