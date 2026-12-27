import { createHash } from "node:crypto";
import { stableSerialize } from "./platform-domain";

export const LOGIN_FORM_NETWORK_POLICY_VERSION = "login-form-network-policy-v2";
export const LOGIN_FORM_EXTRACTOR_VERSION = "anonymous-login-form-extractor-v2";

export type LoginFormRequestClass = "main_frame" | "child_frame_document" | "passive_subresource" | "active_subresource" | "mutation";
export type LoginFormNetworkDecision = { allow: boolean; class: LoginFormRequestClass; reason?: string; degradesStatic?: boolean; blocksRun?: boolean };

export function loginFormNetworkPolicyHash() {
  return createHash("sha256").update(stableSerialize({ version: LOGIN_FORM_NETWORK_POLICY_VERSION, sameHostOnly: true, methods: ["GET", "HEAD"], passive: ["image", "font", "media", "stylesheet", "other"], active: ["script", "worker", "websocket", "eventsource"] })).digest("hex");
}

/** Pure classification: all blocked requests are stopped before network I/O. */
export function classifyLoginFormRequest(input: { method: string; url: string; allowedHost: string; resourceType: string; isNavigation: boolean; isMainFrame: boolean }) : LoginFormNetworkDecision {
  const method = input.method.toUpperCase();
  if (!["GET", "HEAD"].includes(method)) return { allow: false, class: "mutation", reason: "mutation_method", blocksRun: true };
  let sameHost = false;
  try { sameHost = new URL(input.url).hostname.toLowerCase() === input.allowedHost.toLowerCase(); } catch { return { allow: false, class: "main_frame", reason: "invalid_url", blocksRun: true }; }
  if (sameHost) return { allow: true, class: input.isNavigation && input.isMainFrame ? "main_frame" : "passive_subresource" };
  if (input.isNavigation && input.isMainFrame) return { allow: false, class: "main_frame", reason: "external_main_frame_navigation", blocksRun: true };
  if (input.isNavigation) return { allow: false, class: "child_frame_document", reason: "external_child_frame_document" };
  if (["script", "worker", "websocket", "eventsource"].includes(input.resourceType)) return { allow: false, class: "active_subresource", reason: "external_active_subresource", degradesStatic: true };
  return { allow: false, class: "passive_subresource", reason: "external_passive_subresource" };
}

export function loginFormEvidenceUseful(kinds: string[]) {
  return kinds.includes("LOGIN_FORM_METHOD") || (kinds.includes("LOGIN_FIELD_USERNAME") && kinds.includes("LOGIN_FIELD_PASSWORD")) || kinds.includes("LOGIN_SUBMIT_TARGET") || kinds.includes("LOGIN_FORM_ACTION") || kinds.includes("CAPTCHA_MARKER") || kinds.includes("MFA_MARKER");
}

/** Accepts host names only: cookie values can never enter persistence. */
export function summarizeAnonymousCookies(domains: string[], allowedHost: string) {
  const sameHostCookiesCreated = domains.filter((domain) => domain.replace(/^\./, "").toLowerCase() === allowedHost.toLowerCase()).length;
  return { finalCookieCount: domains.length, sameHostCookiesCreated, externalCookieAttempts: domains.length - sameHostCookiesCreated, storageStatePersisted: false as const };
}
