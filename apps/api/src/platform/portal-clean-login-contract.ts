import { SiteContractSchema, type InteractionFingerprint, type SiteContract } from "./platform-domain";

/**
 * Reviewed from the public, unauthenticated Drupal login surface on 2026-08-03.
 * This is deliberately login-only: it cannot register, place content or discover
 * controls dynamically.
 */
export const PORTAL_FIXTURE_A_DOMAIN = "portal-fixture-a.example";
export const PORTAL_FIXTURE_A_CONTRACT_VERSION = 1;
export const PORTAL_FIXTURE_A_ADAPTER_FAMILY_ID = "phase3d-exact:portal-fixture-a.example";

export const portalfixtureaFingerprint: InteractionFingerprint = {
  registrationKind: "email_password",
  placementKind: "unknown",
  publicationKind: "unknown",
  detectedPaths: { login: "/user", dashboard: "/user" },
  formSignature: ["name", "pass", "op"],
  authMarkers: ["drupal", "user-login"],
  frameworkHints: ["drupal"],
  networkHints: []
};

export const portalfixtureaCleanLoginContract: SiteContract = {
  id: "portalfixturea-static-clean-login-v1",
  domain: PORTAL_FIXTURE_A_DOMAIN,
  version: PORTAL_FIXTURE_A_CONTRACT_VERSION,
  adapterType: "exact",
  familyId: PORTAL_FIXTURE_A_ADAPTER_FAMILY_ID,
  policy: { automationAllowed: true, allowedHosts: ["portal-fixture-a.example", "portal-fixture-a.example"], humanGates: [] },
  capabilities: ["login"],
  entrypoints: { login: "https://portal-fixture-a.example/user", dashboard: "https://portal-fixture-a.example/user" },
  auth: { kind: "password" },
  loginFlow: {
    loginUrl: "https://portal-fixture-a.example/user",
    emailTarget: { cssFallback: "#edit-name" },
    passwordTarget: { cssFallback: "#edit-pass" },
    submitTarget: { cssFallback: "#edit-submit" },
    successAssertions: [
      { kind: "element_visible", value: "logout control", target: { cssFallback: 'a[href="/user/logout"]' } },
      { kind: "element_absent", value: "login form", target: { cssFallback: "#user-login" } }
    ],
    failureSelectors: [{ cssFallback: ".messages.error" }, { cssFallback: "#user-login .error" }],
    captchaStopSelectors: [{ cssFallback: "iframe[src*='captcha'], .g-recaptcha, .h-captcha, .cf-turnstile" }],
    allowedHosts: ["portal-fixture-a.example", "portal-fixture-a.example"],
    timeoutMs: 20_000
  },
  flows: {},
  successAssertions: {
    registration: [],
    login: [
      { kind: "element_visible", value: "logout control", target: { cssFallback: 'a[href="/user/logout"]' } },
      { kind: "element_absent", value: "login form", target: { cssFallback: "#user-login" } }
    ],
    placement: [],
    publicPage: []
  },
  fingerprint: portalfixtureaFingerprint,
  confidence: 1
};

export function validatedPortalFixtureACleanLoginContract() {
  const parsed = SiteContractSchema.safeParse(portalfixtureaCleanLoginContract);
  if (!parsed.success) throw new Error(`portalfixturea_static_login_contract_invalid:${parsed.errors.join(",")}`);
  return parsed.data;
}
