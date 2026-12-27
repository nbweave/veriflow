import type { InteractionFingerprint, SiteContract } from "../platform-domain";

export function fixtureFingerprint(): InteractionFingerprint {
  return {
    registrationKind: "email_password",
    placementKind: "user_profile",
    publicationKind: "instant",
    detectedPaths: { register: "/register", login: "/login", dashboard: "/dashboard" },
    formSignature: ["email", "password"],
    authMarkers: ["password"],
    frameworkHints: ["deterministic_fixture"],
    networkHints: [],
  };
}

export function fixtureContract(base: URL): SiteContract {
  const root = base.toString().replace(/\/$/, "");
  const register = { actions: [{ type: "goto" as const, url: `${root}/register` }, { type: "fill" as const, target: { label: "Email" }, valueFrom: "email" as const }, { type: "fill" as const, target: { label: "Password" }, valueFrom: "password" as const }, { type: "click" as const, target: { role: "button", name: "Register" } }, { type: "waitFor" as const, assertion: { kind: "visible_text" as const, value: "Check your email" } }, { type: "extract" as const, target: { testId: "verification-url" }, saveAs: "verificationUrl" }] };
  const login = { actions: [{ type: "goto" as const, url: `${root}/login` }, { type: "fill" as const, target: { label: "Email" }, valueFrom: "email" as const }, { type: "fill" as const, target: { label: "Password" }, valueFrom: "password" as const }, { type: "click" as const, target: { role: "button", name: "Login" } }, { type: "waitFor" as const, assertion: { kind: "url_matches" as const, value: "/dashboard$" } }, { type: "assert" as const, assertion: { kind: "visible_text" as const, value: "Dashboard" } }] };
  const placement = { actions: [{ type: "goto" as const, url: `${root}/profile/edit` }, { type: "fill" as const, target: { label: "Display name" }, valueFrom: "displayName" as const }, { type: "fill" as const, target: { label: "Website" }, valueFrom: "website" as const }, { type: "fill" as const, target: { label: "Description" }, valueFrom: "description" as const }, { type: "fill" as const, target: { label: "Slug" }, valueFrom: "slug" as const }, { type: "click" as const, target: { role: "button", name: "Submit profile" } }, { type: "waitFor" as const, assertion: { kind: "visible_text" as const, value: "Candidate public URL" } }, { type: "extract" as const, target: { testId: "candidate-public-url" }, saveAs: "candidatePublicUrl" }] };
  const publicVerification = { actions: [{ type: "assert" as const, assertion: { kind: "element_visible" as const, value: "public profile", target: { testId: "public-profile" } } }] };

  return {
    id: "deterministic-local-fixture-v1",
    domain: base.hostname,
    version: 1,
    adapterType: "exact",
    policy: { automationAllowed: true, allowedHosts: [base.hostname], humanGates: [] },
    capabilities: ["register", "verify_email", "login", "edit_profile", "submit_listing", "verify_public_page"],
    entrypoints: { register: `${root}/register`, login: `${root}/login`, dashboard: `${root}/dashboard`, placement: `${root}/profile/edit` },
    auth: { kind: "password" },
    flows: {
      register,
      verifyEmail: { actions: [{ type: "assert", assertion: { kind: "visible_text", value: "Email verified" } }] },
      loginProbe: login,
      placement,
      publicVerification,
    },
    successAssertions: {
      registration: [{ kind: "visible_text", value: "Check your email" }],
      login: [{ kind: "visible_text", value: "Dashboard" }],
      placement: [{ kind: "visible_text", value: "Candidate public URL" }],
      publicPage: [{ kind: "element_visible", value: "public profile", target: { testId: "public-profile" } }],
    },
    fingerprint: fixtureFingerprint(),
    confidence: 1,
  };
}
