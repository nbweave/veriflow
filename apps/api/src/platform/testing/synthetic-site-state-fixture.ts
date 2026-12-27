import { createHash } from "node:crypto";
import { stableSerialize } from "../platform-domain";
import {
  deriveSiteState,
  siteEvidencePackageCanonical,
  type SiteEvidenceFactInput,
  type SiteEvidencePackageInput,
  type SiteStateSnapshot
} from "../platform-site-state-model";

function digest(value: unknown): string {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

function makeFact(fact: Omit<SiteEvidenceFactInput, "evidenceHash">): SiteEvidenceFactInput {
  return {
    ...fact,
    evidenceHash: digest(fact)
  };
}

export const SYNTHETIC_SITE_PROVENANCE = {
  mode: "http" as const,
  sourceId: "synthetic-http-source-1",
  observedAt: "2026-08-06T11:41:20.061Z"
};

export function buildSyntheticDirectoryEvidencePackage(): SiteEvidencePackageInput {
  const domain = "directory-fixture-a.example";
  const baseUrl = `https://${domain}`;
  const loginUrl = `${baseUrl}/login`;
  const provenance = { ...SYNTHETIC_SITE_PROVENANCE };

  const facts: SiteEvidenceFactInput[] = [
    makeFact({
      kind: "PAGE_TITLE",
      url: `${baseUrl}/`,
      value: { title: "Synthetic Directory Home" },
      provenance
    }),
    makeFact({
      kind: "FRAMEWORK_HINT",
      url: `${baseUrl}/`,
      value: { hint: "PHP Link Directory 5.3" },
      provenance
    }),
    makeFact({
      kind: "ENTRYPOINT_CANDIDATE",
      url: `${baseUrl}/`,
      value: { type: "register", url: `${baseUrl}/user/register` },
      provenance
    }),
    makeFact({
      kind: "ENTRYPOINT_CANDIDATE",
      url: `${baseUrl}/`,
      value: { type: "placement", url: `${baseUrl}/submit` },
      provenance
    }),
    makeFact({
      kind: "PLACEMENT_OR_PUBLIC_CANDIDATE",
      url: `${baseUrl}/`,
      value: { type: "public", url: `${baseUrl}/` },
      provenance
    }),
    // Form 0: search form on /login (3 facts: FORM + 2 CONTROLS)
    makeFact({
      kind: "FORM",
      url: loginUrl,
      value: {
        formIndex: 0,
        semanticType: "SEARCH",
        method: "GET",
        action: `${baseUrl}/search`,
        fields: [
          { name: "q", type: "text" },
          { name: "go", type: "submit" }
        ],
        buttons: ["Search"],
        evidenceHash: digest({ form: 0, url: loginUrl })
      },
      provenance
    }),
    makeFact({
      kind: "CONTROL",
      url: loginUrl,
      value: {
        formIndex: 0,
        targetType: "input",
        cssHint: '[name="q"]',
        evidenceHash: digest({ form: 0, control: "q" })
      },
      provenance
    }),
    makeFact({
      kind: "CONTROL",
      url: loginUrl,
      value: {
        formIndex: 0,
        targetType: "button",
        cssHint: '[name="go"]',
        visibleText: "Search",
        evidenceHash: digest({ form: 0, control: "go" })
      },
      provenance
    }),
    // Form 1: login form on /login (5 facts: FORM + 4 CONTROLS, with 2 submit matches for submit binding)
    makeFact({
      kind: "FORM",
      url: loginUrl,
      value: {
        formIndex: 1,
        semanticType: "LOGIN",
        method: "POST",
        action: loginUrl,
        fields: [
          { name: "user", type: "text" },
          { name: "pass", type: "password" },
          { name: "login", type: "submit" }
        ],
        buttons: ["Log in"],
        evidenceHash: digest({ form: 1, url: loginUrl })
      },
      provenance
    }),
    makeFact({
      kind: "CONTROL",
      url: loginUrl,
      value: {
        formIndex: 1,
        targetType: "input",
        cssHint: '[name="user"]',
        evidenceHash: digest({ form: 1, control: "user" })
      },
      provenance
    }),
    makeFact({
      kind: "CONTROL",
      url: loginUrl,
      value: {
        formIndex: 1,
        targetType: "input",
        cssHint: '[name="pass"]',
        evidenceHash: digest({ form: 1, control: "pass" })
      },
      provenance
    }),
    makeFact({
      kind: "CONTROL",
      url: loginUrl,
      value: {
        formIndex: 1,
        targetType: "input",
        cssHint: '[name="login"]',
        evidenceHash: digest({ form: 1, control: "login-input" })
      },
      provenance
    }),
    makeFact({
      kind: "CONTROL",
      url: loginUrl,
      value: {
        formIndex: 1,
        targetType: "button",
        visibleText: "Log in",
        evidenceHash: digest({ form: 1, control: "login-button" })
      },
      provenance
    })
  ];

  const base: Omit<SiteEvidencePackageInput, "packageHash"> = {
    id: "pkg-synthetic-directory-1",
    resultId: "res-synthetic-directory-1",
    domain,
    schemaVersion: "site-evidence-package-v1",
    terminalStatus: "EVIDENCE_READY",
    visitedUrls: [`${baseUrl}/`, loginUrl, `${baseUrl}/register`],
    redirects: [],
    facts,
    counters: { httpRequests: 3, browserRequests: 0, browserContexts: 0 },
    createdAt: "2026-08-06T11:41:21.000Z"
  };

  const packageHash = digest(siteEvidencePackageCanonical({ ...base, packageHash: "" }));
  return { ...base, packageHash };
}

export function buildSyntheticDirectorySnapshot(): SiteStateSnapshot {
  return structuredClone(deriveSiteState(buildSyntheticDirectoryEvidencePackage()));
}
