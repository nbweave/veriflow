import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { describe, expect, it } from "vitest";
import { PlatformResearchBatchService } from "./platform-research-batch.service";
import { PlatformAnonymousBrowserObservationService, zeroCounters } from "./platform-anonymous-browser-observation.service";
import { PlatformAnonymousEnrichmentService, type ResearchHttpFetch } from "./platform-anonymous-enrichment.service";

const databaseUrl = process.env.RESEARCH_BATCH_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("ResearchBatch on PostgreSQL", () => {
  it("runs ten independent fixture domains, resumes a stale claim, and never repeats completed acquisition", async () => {
    const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    const suffix = randomUUID().slice(0, 8);
    const scenarios = ["ready", "browser", "robots", "human", "timeout", "perbudget", "auth", "unsupported", "readytwo", "readythree"];
    try {
      const sites = await Promise.all(scenarios.map((scenario, ordinal) => prisma.site.create({ data: {
        domain: `${scenario}-${suffix}.example.test`, url: `https://${scenario}-${suffix}.example.test/`,
        status: "candidate", automationAllowed: true, requiresCaptcha: false, priority: 100 - ordinal
      } })));
      const http = new FixtureHttpAcquirer(prisma);
      const browser = new FixtureBrowserAcquirer(prisma);
      const service = new PlatformResearchBatchService(prisma as never, researchFlags() as never, http as never, browser as never);
      const created = await service.create({ siteIds: sites.map((site) => site.id) });
      const same = await service.create({ siteIds: sites.map((site) => site.id) });
      expect(same.id).toBe(created.id);
      expect(created.results).toHaveLength(10);

      await prisma.site.update({ where: { id: sites[3]!.id }, data: { requiresCaptcha: true } });
      await prisma.researchBatchDomainResult.update({
        where: { batchId_ordinal: { batchId: created.id, ordinal: 0 } },
        data: { workStatus: "RUNNING", leaseOwner: "dead-process", leaseExpiresAt: new Date(Date.now() - 1_000) }
      });

      const completed = await service.run(created.id, "fixture-worker");
      const byDomain = Object.fromEntries(completed.results.map((result) => [result.domain.split("-")[0], result]));
      expect(byDomain.ready?.terminalStatus).toBe("EVIDENCE_READY");
      expect(byDomain.browser?.terminalStatus).toBe("EVIDENCE_READY");
      expect(byDomain.robots?.terminalStatus).toBe("UNSUPPORTED_SITE");
      expect(byDomain.human?.terminalStatus).toBe("UNSUPPORTED_SITE");
      expect(byDomain.timeout?.terminalStatus).toBe("TECHNICAL_BLOCKER");
      expect(byDomain.perbudget?.terminalStatus).toBe("TECHNICAL_BLOCKER");
      expect(byDomain.auth?.terminalStatus).toBe("AUTHENTICATED_DISCOVERY_REQUIRED");
      expect(byDomain.unsupported?.terminalStatus).toBe("TECHNICAL_BLOCKER");
      expect(byDomain.readytwo?.terminalStatus).toBe("EVIDENCE_READY");
      expect(byDomain.readythree?.terminalStatus).toBe("EVIDENCE_READY");
      const terminalArtifacts = await prisma.terminalReadonlyObservationArtifact.findMany({ where: { researchBatchId: created.id } });
      expect(terminalArtifacts).toHaveLength(6);
      expect(new Set(terminalArtifacts.map((item) => item.researchBatchDomainResultId)).size).toBe(6);
      expect(completed.status).toBe("COMPLETED");
      expect(http.maxActive).toBeLessThanOrEqual(2);
      expect(browser.calls).toEqual(expect.arrayContaining([
        expect.stringContaining("browser-"),
        expect.stringContaining("robots-"),
        expect.stringContaining("human-"),
        expect.stringContaining("auth-"),
      ]));
      expect(browser.calls).not.toEqual(expect.arrayContaining([expect.stringContaining("unsupported-")]));
      expect(browser.securityCounters.every((counter) => counter.fillCalls === 0 && counter.typeCalls === 0 && counter.clickCalls === 0 && counter.submitCalls === 0 && counter.stateChangingRequests === 0 && counter.nonReadRequests === 0 && counter.secretStoreReads === 0 && counter.accountReads === 0)).toBe(true);

      const calls = { http: http.calls.length, browser: browser.calls.length };
      await service.run(created.id, "idempotent-rerun");
      expect({ http: http.calls.length, browser: browser.calls.length }).toEqual(calls);

      const evidence = completed.results.find((result) => result.evidencePackage)?.evidencePackage;
      expect(evidence).toBeTruthy();
      const facts = evidence!.facts as Array<{ url?: string; evidenceHash?: string; provenance?: { sourceId?: string } }>;
      expect(facts.length).toBeGreaterThan(0);
      expect(facts.every((fact) => Boolean(fact.url && /^[a-f0-9]{64}$/u.test(fact.evidenceHash ?? "") && fact.provenance?.sourceId))).toBe(true);
      await expect(prisma.siteEvidencePackage.update({ where: { id: evidence!.id }, data: { domain: "changed.example.test" } })).rejects.toThrow("SiteEvidencePackage is immutable");
    } finally {
      await prisma.$disconnect();
    }
  }, 60_000);

  it("terminates only unreserved domains when the batch HTTP budget is exhausted", async () => {
    const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    const suffix = randomUUID().slice(0, 8);
    try {
      const sites = await Promise.all(Array.from({ length: 10 }, (_, ordinal) => prisma.site.create({ data: {
        domain: `budget-${ordinal}-${suffix}.example.test`, url: `https://budget-${ordinal}-${suffix}.example.test/`,
        status: "candidate", automationAllowed: true, priority: 100 - ordinal
      } })));
      const http = new FixtureHttpAcquirer(prisma);
      const browser = new FixtureBrowserAcquirer(prisma);
      const service = new PlatformResearchBatchService(prisma as never, researchFlags() as never, http as never, browser as never);
      const batch = await service.create({ siteIds: sites.map((site) => site.id), budgets: { concurrency: 1, maxHttpRequests: 6, maxBrowserContexts: 0, maxBrowserRequests: 0 } });
      const completed = await service.run(batch.id);
      expect(completed.results.filter((result) => result.blockerCode === "batch_http_budget_exhausted")).toHaveLength(9);
      expect(http.calls).toHaveLength(1);
      expect(completed.status).toBe("COMPLETED");
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("stops without claiming new domains and resumes only by an explicit call", async () => {
    const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    const suffix = randomUUID().slice(0, 8);
    try {
      const sites = await Promise.all(Array.from({ length: 10 }, (_, ordinal) => prisma.site.create({ data: {
        domain: `stop-${ordinal}-${suffix}.example.test`, url: `https://stop-${ordinal}-${suffix}.example.test/`,
        status: "candidate", automationAllowed: true, priority: 100 - ordinal
      } })));
      const http = new FixtureHttpAcquirer(prisma);
      const browser = new FixtureBrowserAcquirer(prisma);
      const service = new PlatformResearchBatchService(prisma as never, researchFlags() as never, http as never, browser as never);
      const batch = await service.create({ siteIds: sites.map((site) => site.id) });
      expect((await service.stop(batch.id)).status).toBe("STOPPED");
      await expect(service.run(batch.id)).rejects.toThrow("research_batch_stopped");
      expect(http.calls).toHaveLength(0);
      expect((await service.resume(batch.id)).status).toBe("COMPLETED");
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("completes a real local ten-domain fixture pilot with GET/HEAD only", async () => {
    const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    const fixture = await startResearchFixture();
    const artifacts = await mkdtemp(join(tmpdir(), "veriflow-research-pilot-"));
    const suffix = randomUUID().slice(0, 8);
    const scenarios = ["readya", "browser", "robots", "human", "timeout", "auth", "unsupported", "readyb", "readyc", "readyd"];
    try {
      const sites = await Promise.all(scenarios.map((scenario, ordinal) => prisma.site.create({ data: {
        domain: `${scenario}-${suffix}.localhost`, url: `https://${scenario}-${suffix}.localhost/`,
        status: "candidate", automationAllowed: true, priority: 200 - ordinal
      } })));
      const flags = researchFlags(false);
      const config = new ConfigService({ AI_ENRICHMENT_PAGE_TIMEOUT_MS: "250", PLATFORM_ARTIFACTS_DIR: artifacts });
      const http = PlatformAnonymousEnrichmentService.createForTest(prisma as never, flags as never, config, localResearchFetch(fixture.port));
      const browser = new PlatformAnonymousBrowserObservationService(prisma as never, flags as never, config);
      const service = new PlatformResearchBatchService(prisma as never, flags as never, http, browser);
      const batch = await service.create({ siteIds: sites.map((site) => site.id), budgets: { concurrency: 2, maxBrowserRequests: 0, maxBrowserContexts: 0 } });
      const completed = await service.run(batch.id, "local-fixture-pilot");

      expect(completed.status).toBe("COMPLETED");
      expect(completed.results).toHaveLength(10);
      expect(completed.results.every((result) => result.workStatus === "TERMINAL" && result.terminalStatus)).toBe(true);
      expect(completed.results.find((result) => result.domain.startsWith("browser-"))?.blockerCode).toBe("browser_fallback_disabled");
      expect(completed.results.find((result) => result.domain.startsWith("robots-"))?.terminalStatus).toBe("TECHNICAL_BLOCKER");
      expect(completed.results.find((result) => result.domain.startsWith("human-"))?.terminalStatus).toBe("TECHNICAL_BLOCKER");
      expect(completed.results.find((result) => result.domain.startsWith("timeout-"))?.terminalStatus).toBe("TECHNICAL_BLOCKER");
      expect(completed.results.find((result) => result.domain.startsWith("auth-"))?.blockerCode).toBe("browser_fallback_disabled");
      expect(completed.results.find((result) => result.domain.startsWith("unsupported-"))?.blockerCode).toBe("browser_fallback_disabled");
      expect(completed.results.every((result) => result.browserRequestsUsed === 0 && result.browserContextsUsed === 0)).toBe(true);
      expect(fixture.requests.length).toBeGreaterThan(0);
      expect(fixture.requests.every((request) => ["GET", "HEAD"].includes(request.method))).toBe(true);
      expect(fixture.requests.every((request) => !request.authorization && !request.cookie && request.contentLength === 0)).toBe(true);
      expect(await prisma.adapter.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.adapterVersion.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.adapterDraft.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.job.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.platformRun.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.productionCleanLoginApproval.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.productionFullFlowApproval.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.platformDiscoveryApproval.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.anonymousLoginFormObservationApproval.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.siteAccountCredential.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
      expect(await prisma.placementAttempt.count({ where: { createdAt: { gte: batch.createdAt } } })).toBe(0);
    } finally {
      await fixture.close();
      await rm(artifacts, { recursive: true, force: true });
      await prisma.$disconnect();
    }
  }, 60_000);
});

class FixtureHttpAcquirer {
  calls: string[] = [];
  active = 0;
  maxActive = 0;
  constructor(private readonly prisma: PrismaClient) {}

  async enrich(siteId: string, options: { maxRequests?: number }) {
    const site = await this.prisma.site.findUniqueOrThrow({ where: { id: siteId } });
    this.calls.push(site.domain);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const scenario = site.domain.split("-")[0]!;
    const sourceUrl = site.url;
    const observedAt = new Date();
    const ready = scenario.startsWith("ready") || scenario === "budget" || scenario === "stop";
    const blockedReason = scenario === "robots" ? "robots_blocked" : scenario === "timeout" ? "timeout" : scenario === "perbudget" ? "request_limit" : null;
    const entrypoints = ready ? { login: `${sourceUrl}login`, placement: `${sourceUrl}submit`, public: `${sourceUrl}directory` } : ["browser", "auth"].includes(scenario) ? { login: `${sourceUrl}login` } : {};
    const pageSummaries = ready ? [{
      url: sourceUrl, finalUrl: sourceUrl, status: 200, title: "Fixture research page", semanticPageType: "HOME_OR_OTHER",
      forms: [{ pageUrl: sourceUrl, formIndex: 0, semanticType: "PLACEMENT", action: `${sourceUrl}submit`, method: "post", fields: [{ name: "content", type: "text" }] }],
      controls: [{ pageUrl: sourceUrl, formIndex: 0, targetType: "field", label: "Content" }], labels: ["Content"], buttons: ["Publish"],
      links: [{ pageUrl: sourceUrl, href: `${sourceUrl}directory`, text: "Public directory" }], frameworkHints: ["fixture-http"]
    }] : [{ url: sourceUrl, finalUrl: sourceUrl, status: 200, title: "Fixture research page", semanticPageType: "LOGIN", forms: [], controls: [], labels: [], buttons: [], links: [], frameworkHints: [] }];
    const row = await this.prisma.anonymousSiteEnrichment.create({ data: {
      siteId, sourceUrl, finalUrl: sourceUrl, mode: "http", httpStatus: 200,
      visitedUrls: [`${sourceUrl}robots.txt`, sourceUrl], redirects: [], pageSummaries,
      redirectHosts: [], title: "Fixture research page", frameworkHints: ready ? ["fixture-http"] : [],
      observedEntrypoints: entrypoints, observedTargets: [], forms: ready ? pageSummaries[0]!.forms : [],
      buttons: ready ? ["Continue"] : [], labels: ready ? ["Login"] : [], roles: [], placeholders: [],
      captchaMarkers: [], successMarkers: [], placementSurfaces: [], policyUncertain: false,
      blockedReason, sanitizationVersion: "fixture-http-v1", contentHash: `http-${randomUUID()}`,
      evidenceCount: ready ? 5 : 0, requestCount: scenario === "perbudget" ? (options.maxRequests ?? 6) : 2,
      pagesAttempted: 1, pagesSucceeded: 1, durationMs: 5, observedAt
    } });
    this.active -= 1;
    return row;
  }
}

class FixtureBrowserAcquirer {
  calls: string[] = [];
  securityCounters: ReturnType<typeof zeroCounters>[] = [];
  constructor(private readonly prisma: PrismaClient) {}

  async observe(input: { siteId: string; batchId?: string }) {
    const site = await this.prisma.site.findUniqueOrThrow({ where: { id: input.siteId } });
    this.calls.push(site.domain);
    const scenario = site.domain.split("-")[0]!;
    const ready = scenario === "browser";
    const auth = scenario === "auth";
    const sourceUrl = site.url;
    const counters = { ...zeroCounters(), browserContextsCreated: 1, getRequests: 1 };
    this.securityCounters.push(counters);
    const parent = await this.prisma.browserSiteObservation.create({ data: {
      siteId: site.id, batchId: input.batchId, sourceUrl, finalUrl: sourceUrl, title: "Rendered fixture page",
      frameworkHints: ["fixture-browser"], observedEntrypoints: ready ? { login: [`${sourceUrl}login`], placement: [`${sourceUrl}submit`], public: [`${sourceUrl}directory`] } : auth ? { login: [`${sourceUrl}login`] } : {},
      semanticTargets: ready ? [{ kind: "input", name: "login" }] : [], forms: ready ? [{ action: `${sourceUrl}login`, method: "post" }] : [],
      inputs: ready ? [{ name: "login", type: "text" }] : [], buttons: ready ? ["Continue"] : [], labels: ready ? ["Login"] : [],
      placeholders: [], captchaMarkers: [], botWallMarkers: [], assertionMarkers: [], evidence: [], hydrationDetected: true,
      contentHash: `browser-${randomUUID()}`, sanitizationVersion: "fixture-browser-v1", browserSeconds: 1,
      pageObservations: { create: [{
        approvedUrl: sourceUrl, finalUrl: sourceUrl, sequence: 0, status: "completed", httpStatus: 200,
        startedAt: new Date(), completedAt: new Date(), forms: ready ? [{ action: `${sourceUrl}login`, method: "post" }] : [],
        semanticTargets: ready ? [{ kind: "input", name: "login" }] : [], typedEvidence: [], evidenceHash: `page-${randomUUID()}`,
        pageContentHash: `content-${randomUUID()}`, sanitizationVersion: "fixture-browser-page-v1"
      }] }
    } });
    return { ...parent, counters, pagesAttempted: 1, pagesSucceeded: 1, useful: ready || auth, aiEligible: false, billableDurationMs: 1_000, cleanupDurationMs: 1 };
  }
}

function researchFlags(browser = true) {
  return {
    enabled(name: string) {
      return ["AI_FACTORY_RESEARCH_BATCH", "AI_READONLY_ENRICHMENT", ...(browser ? ["ANONYMOUS_BROWSER_OBSERVATION"] : [])].includes(name);
    }
  };
}

function localResearchFetch(port: number): ResearchHttpFetch {
  return async (input) => {
    const approved = new URL(input.url);
    const timeout = AbortSignal.timeout(input.timeoutMs ?? 8_000);
    const response = await fetch(`http://127.0.0.1:${port}${approved.pathname}${approved.search}`, {
      method: "GET",
      redirect: "manual",
      headers: { ...input.headers, "x-fixture-host": approved.host },
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    return {
      status: response.status,
      headers,
      body: await response.text(),
      url: input.url,
      redirects: 0,
      redirectChain: []
    };
  };
}

async function startResearchFixture() {
  const requests: Array<{ method: string; path: string; authorization?: string; cookie?: string; contentLength: number }> = [];
  const server = createServer((request, response) => {
    const host = String(request.headers["x-fixture-host"] ?? request.headers.host ?? "");
    const scenario = host.split("-")[0]!;
    const path = new URL(request.url ?? "/", `http://${host}`).pathname;
    requests.push({ method: request.method ?? "", path, authorization: request.headers.authorization, cookie: request.headers.cookie, contentLength: Number(request.headers["content-length"] ?? 0) });
    if (scenario === "timeout" && path !== "/robots.txt") return;
    if (path === "/robots.txt") {
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.end(scenario === "robots" ? "User-agent: *\nDisallow: /" : "User-agent: *\nAllow: /");
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    const origin = `http://${host}`;
    if (scenario === "human") {
      response.end("<html><title>Human gate</title><body>hCaptcha verify you are human</body></html>");
      return;
    }
    if (scenario === "browser") {
      response.end(`<html><title>Rendered fixture</title><body><div id="app"></div><script>document.getElementById("app").innerHTML='<a href="${origin}/login">Login</a><a href="${origin}/submit">Submit listing</a><a href="${origin}/directory">Public directory</a><form action="${origin}/login" method="post"><label>Username<input name="username"></label><button>Continue</button></form>';</script></body></html>`);
      return;
    }
    if (scenario === "unsupported") {
      response.end("<html><title>Unsupported fixture</title><body>Static information only</body></html>");
      return;
    }
    if (scenario === "auth" || path === "/login") {
      response.end(`<html><title>Login fixture</title><body><a href="${origin}/login">Login</a><form action="${origin}/login" method="post"><label>Username<input name="username"></label><button>Sign in</button></form></body></html>`);
      return;
    }
    response.end(`<html><title>Ready fixture</title><body><a href="${origin}/login">Login</a><a href="${origin}/submit">Submit listing</a><a href="${origin}/directory">Public directory</a><form action="${origin}/login" method="post"><label>Username<input name="username"></label><button>Continue</button></form></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture_address_unavailable");
  return {
    port: address.port,
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); })
  };
}
