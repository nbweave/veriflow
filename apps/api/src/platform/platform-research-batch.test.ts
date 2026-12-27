import { describe, expect, it, vi } from "vitest";
import { SELF_DECLARED_DEPS_METADATA } from "@nestjs/common/constants";
import { PlatformTerminalReadonlyObservationArtifactService } from "./platform-terminal-readonly-observation-artifact.service";
import {
  PlatformResearchBatchService,
  RESEARCH_TERMINAL_STATUSES,
  boundedResearchBatchBudgets,
  browserEvidence,
  classifyHttpObservation,
  createSiteEvidencePackage,
  httpEvidence,
  isResearchEvidenceComplete,
  normalizeResearchDomain
} from "./platform-research-batch.service";

describe("ResearchBatch module contract", () => {
  it("declares the terminal artifact service as an explicit Nest dependency", () => {
    const dependencies = Reflect.getMetadata(SELF_DECLARED_DEPS_METADATA, PlatformResearchBatchService) as Array<{ index: number; param: unknown }>;

    expect(dependencies).toContainEqual({ index: 4, param: PlatformTerminalReadonlyObservationArtifactService });
  });

  it("uses fixed sequential limits for an operator-bounded batch", () => {
    expect(boundedResearchBatchBudgets(2)).toEqual({
      concurrency: 1,
      maxHttpRequests: 8,
      maxHttpRequestsPerDomain: 4,
      maxBrowserRequests: 2,
      maxBrowserRequestsPerDomain: 1,
      maxBrowserContexts: 2,
      maxBrowserContextsPerDomain: 1,
      leaseSeconds: 120
    });
    expect(() => boundedResearchBatchBudgets(0)).toThrow("research_batch_domain_count_invalid");
    expect(() => boundedResearchBatchBudgets(11)).toThrow("research_batch_domain_count_invalid");
  });

  it("exposes only the six approved terminal statuses", () => {
    expect(RESEARCH_TERMINAL_STATUSES).toEqual([
      "EVIDENCE_READY",
      "AUTHENTICATED_DISCOVERY_REQUIRED",
      "POLICY_REVIEW_REQUIRED",
      "HUMAN_GATE",
      "UNSUPPORTED_SITE",
      "TECHNICAL_BLOCKER"
    ]);
  });

  it("normalizes a domain without accepting paths, credentials, or ports", () => {
    expect(normalizeResearchDomain("Example.COM.")).toBe("example.com");
    expect(() => normalizeResearchDomain("https://example.com/login")).toThrow("research_domain_invalid");
    expect(() => normalizeResearchDomain("user@example.com")).toThrow("research_domain_invalid");
    expect(() => normalizeResearchDomain("example.com:443")).toThrow("research_domain_invalid");
  });

  it("builds a deterministic package whose every fact has URL, hash, and provenance", () => {
    const input = {
      domain: "fixture.example.test",
      resultId: "result-1",
      terminalStatus: "EVIDENCE_READY" as const,
      facts: [{
        kind: "PAGE_TITLE",
        url: "https://fixture.example.test/",
        value: { title: "Fixture" },
        provenance: { mode: "http" as const, sourceId: "http-1", observedAt: "2026-08-06T00:00:00.000Z" }
      }],
      visitedUrls: ["https://fixture.example.test/"],
      redirects: [],
      counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 }
    };

    const first = createSiteEvidencePackage(input);
    const second = createSiteEvidencePackage(input);

    expect(first.packageHash).toBe(second.packageHash);
    expect(first.facts[0]).toMatchObject({
      url: "https://fixture.example.test/",
      evidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      provenance: { mode: "http", sourceId: "http-1" }
    });
  });

  it("keeps apex-to-www redirects inside the same evidence boundary", () => {
    const value = createSiteEvidencePackage({
      domain: "example.test",
      resultId: "result-www",
      terminalStatus: "EVIDENCE_READY",
      facts: [{
        kind: "PAGE_TITLE",
        url: "https://www.example.test/",
        value: { title: "Fixture" },
        provenance: { mode: "http", sourceId: "http-www", observedAt: "2026-08-06T00:00:00.000Z" }
      }],
      visitedUrls: ["https://example.test/", "https://www.example.test/"],
      redirects: [{ from: "https://example.test/", to: "https://www.example.test/", status: 301 }],
      counters: { httpRequests: 2, browserRequests: 0, browserContexts: 0 }
    });

    expect(value.redirects).toEqual([{ from: "https://example.test/", to: "https://www.example.test/", status: 301 }]);
  });

  it("requires one coherent placement form and removes nested secret-shaped evidence", () => {
    const provenance = { mode: "http" as const, sourceId: "http-1", observedAt: "2026-08-06T00:00:00.000Z" };
    const base = [
      { kind: "PAGE_TITLE", url: "https://fixture.example.test/", value: { title: "Fixture" }, provenance },
      { kind: "ENTRYPOINT_CANDIDATE", url: "https://fixture.example.test/login", value: { type: "login", url: "https://fixture.example.test/login" }, provenance },
      { kind: "PLACEMENT_OR_PUBLIC_CANDIDATE", url: "https://fixture.example.test/directory", value: { type: "public", url: "https://fixture.example.test/directory" }, provenance }
    ];
    const login = { kind: "FORM", url: "https://fixture.example.test/login", value: { formIndex: 1, semanticType: "LOGIN", fields: [{ name: "username" }] }, provenance };
    const matching = { kind: "CONTROL", url: "https://fixture.example.test/login", value: { formIndex: 1, targetType: "field", cssHint: "[name=\"username\"]" }, provenance };
    const placement = { kind: "FORM", url: "https://fixture.example.test/submit", value: { formIndex: 2, semanticType: "PLACEMENT", fields: [{ name: "content" }] }, provenance };
    const placementControl = { kind: "CONTROL", url: "https://fixture.example.test/submit", value: { formIndex: 2, targetType: "field", cssHint: "[name=\"content\"]" }, provenance };
    const other = { kind: "CONTROL", url: "https://fixture.example.test/", value: { formIndex: 0, targetType: "field" }, provenance };

    expect(isResearchEvidenceComplete([...base, login, matching])).toBe(false);
    expect(isResearchEvidenceComplete([...base, login, matching, placement, placementControl])).toBe(true);
    expect(isResearchEvidenceComplete([...base, login, other])).toBe(false);
    expect(isResearchEvidenceComplete([...base, placement, placementControl, { ...placement, value: { ...placement.value, fields: [{ name: "other" }] } }])).toBe(false);

    const value = createSiteEvidencePackage({
      domain: "fixture.example.test",
      resultId: "result-redacted",
      terminalStatus: "EVIDENCE_READY",
      facts: [{
        ...login,
        url: "https://fixture.example.test/login?session=private#fragment",
        value: { ...login.value, action: "https://fixture.example.test/login?token=private", csrfToken: "private" }
      }],
      visitedUrls: ["https://fixture.example.test/login?session=private"],
      redirects: [],
      counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 }
    });
    expect(JSON.stringify(value)).not.toMatch(/private|token|session|fragment/i);
    expect(value.facts[0]?.url).toBe("https://fixture.example.test/login");
  });

  it("classifies a page-level 429 as a transient technical blocker", () => {
    expect(classifyHttpObservation({
      httpStatus: 200,
      pageSummaries: [{ status: 429 }],
      captchaMarkers: [],
      blockedReason: null,
      policyUncertain: false
    } as never)).toEqual({ status: "TECHNICAL_BLOCKER", code: "http_status_429" });
  });
});

/** Golden packages for research evidence that carries no e-mail verification notice, captured on the interface base
 * b151980 before any P9 product change: a stored v2 HTTP row and a stored v6/v5 browser row must keep packaging into
 * exactly these bytes. */
describe("notice-free research evidence stays byte-identical", () => {
  it("packages a stored v2 HTTP observation into the same facts and package hash", () => {
    const value = createSiteEvidencePackage({ domain: "golden.example.test", resultId: null, terminalStatus: "EVIDENCE_READY", ...httpEvidence(goldenV2HttpObservation()) });
    expectResearchGolden("httpV2", { packageHash: value.packageHash, kinds: value.facts.map((fact) => fact.kind) });
  });

  it("packages a stored v6 browser observation with v5 pages into the same facts and package hash", () => {
    const value = createSiteEvidencePackage({ domain: "golden.example.test", resultId: null, terminalStatus: "EVIDENCE_READY", ...browserEvidence(goldenOldBrowserObservation()) });
    expectResearchGolden("browserV6", { packageHash: value.packageHash, kinds: value.facts.map((fact) => fact.kind) });
  });
});

describe("e-mail verification notice facts from HTTP research", () => {
  const register = "https://golden.example.test/register";
  const withNotices = (notices: unknown, url = register) => {
    const observation = goldenV2HttpObservation();
    observation.pageSummaries = observation.pageSummaries.map((page) => page.url === register ? { ...page, url, finalUrl: url, emailVerificationNotices: notices } : { ...page, emailVerificationNotices: [] }) as never;
    return observation;
  };
  const noticeFacts = (facts: Array<{ kind: string; url: string; value: unknown }>) => facts.filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map(({ url, value }) => ({ url, value }));

  it("emits one EMAIL_VERIFICATION_NOTICE fact per announced shape on the page that announced it", () => {
    const evidence = httpEvidence(withNotices(["MAGIC_LINK", "OTP"]));
    expect(noticeFacts(evidence.facts)).toEqual([{ url: register, value: { shape: "MAGIC_LINK" } }, { url: register, value: { shape: "OTP" } }]);
    const value = createSiteEvidencePackage({ domain: "golden.example.test", resultId: null, terminalStatus: "EVIDENCE_READY", ...evidence });
    expect(noticeFacts(value.facts)).toEqual([{ url: register, value: { shape: "MAGIC_LINK" } }, { url: register, value: { shape: "OTP" } }]);
    expect(value.facts.filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").every((fact) => /^[a-f0-9]{64}$/u.test(fact.evidenceHash) && fact.provenance.mode === "http")).toBe(true);
  });

  it("keeps only closed-set shapes, once each", () => {
    expect(noticeFacts(httpEvidence(withNotices(["OTP", "SMS", "OTP", 3, { shape: "MAGIC_LINK" }])).facts)).toEqual([{ url: register, value: { shape: "OTP" } }]);
    expect(noticeFacts(httpEvidence(withNotices("MAGIC_LINK")).facts)).toEqual([]);
  });

  it("packages a v3 row whose pages announce nothing exactly like the stored v2 row", () => {
    const value = createSiteEvidencePackage({ domain: "golden.example.test", resultId: null, terminalStatus: "EVIDENCE_READY", ...httpEvidence(withNotices([])) });
    expect(value.packageHash).toBe(RESEARCH_GOLDEN.httpV2.packageHash);
  });

  it("keeps a notice on the URL it was observed on, and refuses a page of another host", () => {
    const www = "https://www.golden.example.test/register";
    expect(noticeFacts(createSiteEvidencePackage({ domain: "golden.example.test", resultId: null, terminalStatus: "EVIDENCE_READY", ...httpEvidence(withNotices(["MAGIC_LINK"], www)) }).facts)).toEqual([{ url: www, value: { shape: "MAGIC_LINK" } }]);
    expect(() => createSiteEvidencePackage({ domain: "golden.example.test", resultId: null, terminalStatus: "EVIDENCE_READY", ...httpEvidence(withNotices(["MAGIC_LINK"], "https://other.example.test/register")) })).toThrow("research_evidence_url_out_of_scope");
  });
});

describe("e-mail verification notice facts from browser observation", () => {
  const register = "https://golden.example.test/register";
  const withTypedNotices = (values: unknown[]) => {
    const observation = goldenOldBrowserObservation();
    observation.pageObservations[0]!.typedEvidence = [...observation.pageObservations[0]!.typedEvidence, ...values.map((value, ordinal) => ({ type: "EMAIL_VERIFICATION_NOTICE", value, evidenceHash: String(ordinal).repeat(64) }))] as never;
    return observation;
  };
  const kinds = (facts: Array<{ kind: string; value: unknown }>) => facts.map((fact) => fact.kind);

  it("turns the page's typed notice items into EMAIL_VERIFICATION_NOTICE facts on its URL, never into TYPED_EVIDENCE", () => {
    const evidence = browserEvidence(withTypedNotices(["MAGIC_LINK"]));
    expect(evidence.facts.filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map(({ url, value, provenance }) => ({ url, value, mode: provenance.mode }))).toEqual([{ url: register, value: { shape: "MAGIC_LINK" }, mode: "browser" }]);
    expect(evidence.facts.some((fact) => fact.kind === "TYPED_EVIDENCE" && (fact.value as { type?: string }).type === "EMAIL_VERIFICATION_NOTICE")).toBe(false);
    expect(kinds(evidence.facts).filter((kind) => kind !== "EMAIL_VERIFICATION_NOTICE")).toEqual(RESEARCH_GOLDEN.browserV6.kinds);
    const value = createSiteEvidencePackage({ domain: "golden.example.test", resultId: null, terminalStatus: "EVIDENCE_READY", ...evidence });
    expect(value.facts.filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map((fact) => fact.value)).toEqual([{ shape: "MAGIC_LINK" }]);
  });

  it("keeps only closed-set shapes, once each, in canonical order", () => {
    const evidence = browserEvidence(withTypedNotices(["OTP", "SMS", "MAGIC_LINK", "OTP", { shape: "OTP" }]));
    expect(evidence.facts.filter((fact) => fact.kind === "EMAIL_VERIFICATION_NOTICE").map((fact) => fact.value)).toEqual([{ shape: "MAGIC_LINK" }, { shape: "OTP" }]);
  });
});

const RESEARCH_GOLDEN: Record<"httpV2" | "browserV6", { packageHash: string; kinds: string[] }> = {
  httpV2: {
    packageHash: "62e9ab8b7c2ece7b3a55d8c7449348cf188a6b2ff4944274fb46a75c25128c45",
    kinds: ["HTTP_STATUS", "PAGE_TITLE", "SEMANTIC_PAGE_TYPE", "CONTROL", "LINK", "HTTP_STATUS", "PAGE_TITLE", "SEMANTIC_PAGE_TYPE", "FORM", "CONTROL", "CONTROL", "CONTROL", "LABEL", "LABEL", "BUTTON", "ENTRYPOINT_CANDIDATE", "ENTRYPOINT_CANDIDATE", "PLACEMENT_OR_PUBLIC_CANDIDATE"],
  },
  browserV6: {
    packageHash: "ac3cf190d1f0bc3d9bd6dae19a4f5f526803cceaebf1e1385ba00f1dd77a46f2",
    kinds: ["PAGE_TITLE", "HTTP_STATUS", "FORM", "CONTROL", "CONTROL", "CONTROL", "TYPED_EVIDENCE", "TYPED_EVIDENCE", "TYPED_EVIDENCE", "TYPED_EVIDENCE", "BUTTON", "LABEL", "ENTRYPOINT_CANDIDATE"],
  },
};
function expectResearchGolden(name: keyof typeof RESEARCH_GOLDEN, actual: { packageHash: string; kinds: string[] }) { expect(actual).toEqual(RESEARCH_GOLDEN[name]); }

/** A v2 HTTP enrichment row as stored before P9: home page plus a registration page, no notice field. */
function goldenV2HttpObservation() {
  const home = "https://golden.example.test/", register = "https://golden.example.test/register";
  return {
    id: "http-golden", sourceUrl: home, finalUrl: home, observedAt: new Date("2026-10-01T00:00:00.000Z"), httpStatus: 200, blockedReason: null, policyUncertain: false, requestCount: 3,
    visitedUrls: ["https://golden.example.test/robots.txt", home, register], redirects: [], captchaMarkers: [],
    observedEntrypoints: { register, profile: "https://golden.example.test/profile" },
    pageSummaries: [
      { url: home, finalUrl: home, status: 200, title: "Golden", semanticPageType: "HOME_OR_OTHER", forms: [], controls: [{ pageUrl: home, targetType: "link", role: "link", visibleText: "Sign up", observationMode: "http", observedAt: "2026-10-01T00:00:00.000Z", evidenceHash: "1".repeat(64) }], labels: [], buttons: [], links: [{ pageUrl: home, href: register, text: "Sign up" }], frameworkHints: [] },
      { url: register, finalUrl: register, status: 200, title: "Create account", semanticPageType: "REGISTER", forms: [{ pageUrl: register, formIndex: 0, action: register, method: "post", semanticType: "REGISTER", fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }], labels: ["Email", "Password"], buttons: ["Create account"], buttonTargets: [{ text: "Create account", type: "submit" }] }],
        controls: [
          { pageUrl: register, formIndex: 0, targetType: "field", tag: "input", type: "email", name: "email", label: "Email", cssHint: "[name=\"email\"]", observationMode: "http", observedAt: "2026-10-01T00:00:00.000Z", evidenceHash: "2".repeat(64) },
          { pageUrl: register, formIndex: 0, targetType: "field", tag: "input", type: "password", name: "password", label: "Password", cssHint: "[name=\"password\"]", observationMode: "http", observedAt: "2026-10-01T00:00:00.000Z", evidenceHash: "3".repeat(64) },
          { pageUrl: register, formIndex: 0, targetType: "button", role: "button", tag: "button", type: "submit", visibleText: "Create account", observationMode: "http", observedAt: "2026-10-01T00:00:00.000Z", evidenceHash: "4".repeat(64) },
        ], labels: ["Email", "Password"], buttons: ["Create account"], links: [], frameworkHints: [] },
    ],
  };
}

/** A v6 browser observation with one v5 page as stored before P9: a registration page, no notice item. */
function goldenOldBrowserObservation() {
  const register = "https://golden.example.test/register";
  return {
    id: "browser-golden", sourceUrl: "https://golden.example.test", finalUrl: register, observedAt: new Date("2026-10-01T00:00:00.000Z"), title: "Create account", pageStatus: 200,
    requestCount: 2, browserContexts: 1, frameworkHints: [], observedEntrypoints: { register: [register] }, semanticTargets: [], forms: [], inputs: [], buttons: ["Create account"], labels: ["Email"],
    captchaMarkers: [], botWallMarkers: [], blockedReason: null,
    pageObservations: [{
      approvedUrl: register, finalUrl: null, httpStatus: 200,
      forms: [{ formIndex: 0, action: "/register", method: "post", fields: [{ tag: "input", type: "email", name: "email", id: "", placeholder: "", label: "Email", autocomplete: "email", required: true, cssHint: "[name=\"email\"]", formIndex: 0 }, { tag: "input", type: "password", name: "password", id: "", placeholder: "", label: "Password", autocomplete: "new-password", required: true, cssHint: "[name=\"password\"]", formIndex: 0 }], buttons: ["Create account"] }],
      semanticTargets: [
        { kind: "input", targetType: "field", tag: "input", type: "email", name: "email", id: "", placeholder: "", label: "Email", autocomplete: "email", required: true, cssHint: "[name=\"email\"]", formIndex: 0 },
        { kind: "input", targetType: "field", tag: "input", type: "password", name: "password", id: "", placeholder: "", label: "Password", autocomplete: "new-password", required: true, cssHint: "[name=\"password\"]", formIndex: 0 },
        { kind: "button", targetType: "button", tag: "button", type: "submit", formIndex: 0, visibleText: "Create account", runtimeActivation: "NATIVE_SUBMIT" },
      ],
      typedEvidence: [{ type: "ENTRYPOINT", value: register, evidenceHash: "5".repeat(64) }, { type: "FORM_TARGET", value: "{}", evidenceHash: "6".repeat(64) }, { type: "ACTION_TARGET", value: "{}", evidenceHash: "7".repeat(64) }, { type: "LABEL", value: "Email", evidenceHash: "8".repeat(64) }],
    }],
  };
}

describe("ResearchBatch deterministic candidate selector", () => {
  it("returns ten unique pilot-quality candidates in deterministic order", async () => {
    const bad = [
      candidate("api.prx.org", "https://api.prx.org/", 500, "API surface"),
      candidate("machine.example", "https://machine.example/", 495, "API_SURFACE machine API endpoint"),
      candidate("sandbox-fixture-b.example", "https://sandbox-fixture-b.example/", 490, "Blog"),
      candidate("gitbook.io", "https://gitbook.io/", 480, "Docs"),
      candidate("photo-fixture-a.example", "https://photo-fixture-a.example/user/top/3344869", 470),
      candidate("bookmarks-fixture-a.example", "https://bookmarks-fixture-a.example/", 460, "Docs")
    ];
    const good = [
      candidate("directory.example", "https://directory.example/", 110, "Business directory"),
      candidate("community.independent.example", "https://community.independent.example/", 109, "Community forum"),
      candidate("baby.example", "https://baby.example/", 108),
      candidate("journal.example", "https://journal.example/", 107, "Blog journal"),
      candidate("listings.example", "https://listings.example/", 106, "Directory listing"),
      candidate("writers.example", "https://writers.example/", 105, "Blog"),
      candidate("notes.example", "https://notes.example/", 104, "Paste pad"),
      candidate("tools.example", "https://tools.example/", 103),
      candidate("tenant.gitbook.io", "https://tenant.gitbook.io/", 102, "Docs tenant"),
      candidate("neutral-user.example", "https://neutral-user.example/user", 101),
      candidate("extra.example", "https://extra.example/", 1)
    ];
    const service = selectorService([...bad, ...good]);

    const first = await service.selectCandidates(10);
    const second = await service.selectCandidates(10);
    const domains = first.selected.map((item) => item.domain);

    expect(second.selected).toEqual(first.selected);
    expect(first.selected).toHaveLength(10);
    expect(new Set(first.selected.map((item) => item.siteId)).size).toBe(10);
    expect(new Set(domains).size).toBe(10);
    expect(domains).toContain("api.prx.org");
    expect(domains).toContain("machine.example");
    expect(domains).toContain("community.independent.example");
  });

  it("does not let an active operator-review approval exclude a candidate", async () => {
    const sites = Array.from({ length: 11 }, (_, index) => candidate(`approval-${index}.example`, `https://approval-${index}.example/`, 100 - index));
    const now = Date.now();
    const service = selectorService(sites, [
      reviewApproval(sites[0]!.id, "APPROVED_NOT_STARTED", null, new Date(now + 60_000)),
      reviewApproval(sites[1]!.id, "APPROVED_NOT_STARTED", null, new Date(now - 60_000)),
      reviewApproval(sites[2]!.id, "CONSUMED", new Date(now - 1_000), new Date(now + 60_000))
    ]);

    const selected = (await service.selectCandidates(10)).selected.map((item) => item.siteId);

    expect(selected).toContain(sites[0]!.id);
    expect(selected).toContain(sites[1]!.id);
    expect(selected).toContain(sites[2]!.id);
  });

  it("fails closed when ten pilot-quality candidates are unavailable", async () => {
    const service = selectorService(Array.from({ length: 9 }, (_, index) => candidate(`insufficient-${index}.example`, `https://insufficient-${index}.example/`, 9 - index)));

    await expect(service.selectCandidates(10)).rejects.toThrow("INSUFFICIENT_PILOT_CANDIDATES");
  });
});

function candidate(domain: string, url: string, priority: number, notes: string | null = null) {
  return {
    id: `site-${domain}`,
    domain,
    url,
    status: "candidate",
    notes,
    priority,
    automationAllowed: true,
    requiresCaptcha: false,
    disabledUntil: null,
    executorType: "playwright",
    jobs: [],
    productionCleanLoginApprovals: [],
    productionFullFlowApprovals: [],
    discoveryPlans: [],
    anonymousLoginFormObservationPlans: [],
    scenarios: [],
    humanGateProvenance: [],
    platformRuns: [],
    researchBatchResults: []
  };
}

function reviewApproval(siteId: string, status: string, consumedAt: Date | null, expiresAt: Date) {
  return { status, consumedAt, expiresAt, observationRun: { plan: { siteId } } };
}

function selectorService(sites: ReturnType<typeof candidate>[], reviews: ReturnType<typeof reviewApproval>[] = []) {
  const prisma = {
    site: { findMany: vi.fn(async () => sites) },
    adapterPlatformBinding: { findMany: vi.fn(async () => []) },
    loginMutationReviewApproval: { findMany: vi.fn(async () => reviews) }
  };
  return new PlatformResearchBatchService(prisma as never, {} as never, {} as never, {} as never);
}
