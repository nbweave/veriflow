import { mockCandidateBatches, mockDiscoveryCandidates, mockDiscoveryExclusions, mockDiscoveryRuns, mockProjects, mockScenarioResponse } from "./data";
import type { MockDiscoveryExclusion, MockProject } from "./data";

export function mockMutation(pathname: string, options: RequestInit): unknown {
  if (pathname === "/auth/login") return { accessToken: "mock-visual-token" };
  if (pathname === "/discovery/runs" && options.method?.toUpperCase() === "POST") {
    const input = readMockJsonBody(options);
    const timestamp = new Date().toISOString();
    const topics = Array.isArray(input.topics) ? input.topics.filter((item): item is string => typeof item === "string") : ["Discovery draft"];
    const sources = Array.isArray(input.sources) ? input.sources.filter((item): item is string => typeof item === "string") : ["manual"];
    const run = {
      id: `discovery-run-${mockDiscoveryRuns.length + 1}`,
      name: typeof input.name === "string" && input.name ? input.name : topics.join(", "),
      status: input.startImmediately === true ? "queued" : "draft",
      topics,
      language: typeof input.language === "string" ? input.language : "en",
      region: typeof input.region === "string" ? input.region : null,
      targetUrl: typeof input.targetUrl === "string" ? input.targetUrl : "https://example.com/",
      anchor: typeof input.anchor === "string" ? input.anchor : null,
      projectId: typeof input.projectId === "string" ? input.projectId : null,
      project: typeof input.projectId === "string" ? mockProjects.find((project) => project.id === input.projectId) ?? null : null,
      sources,
      generatedQueries: topics,
      limits: input.limits && typeof input.limits === "object" ? input.limits : { ahrefsLimit: 0 },
      capabilities: {
        canStart: input.startImmediately !== true,
        canRepeat: false,
        canCancel: input.startImmediately === true,
        retryableCount: 0,
        ahrefsEligibleCount: 0,
        exportableCount: 0
      },
      queue: input.startImmediately === true ? { enqueued: true, action: "run" } : null,
      createdAt: timestamp,
      stats: { totalCandidates: 0, byStatus: {}, byReason: {}, bySource: {}, sources: [], ahrefs: null },
      _count: { candidates: 0 }
    };
    mockDiscoveryRuns.unshift(run as unknown as typeof mockDiscoveryRuns[number]);
    return structuredClone(run);
  }
  const discoveryRunActionMatch = pathname.match(/^\/discovery\/runs\/([^/]+)\/(start|repeat|cancel|retry-failed|ahrefs)$/);
  if (discoveryRunActionMatch) {
    const [, runId, action] = discoveryRunActionMatch;
    const current = mockDiscoveryRuns.find((run) => run.id === runId);
    if (!current) throw new Error("Discovery run not found");
    if (action === "repeat") {
      const repeated = {
        ...structuredClone(current),
        id: `discovery-run-${mockDiscoveryRuns.length + 1}`,
        name: `${current.name} · повтор`,
        status: "queued",
        createdAt: new Date().toISOString(),
        capabilities: { canStart: false, canRepeat: false, canCancel: true, retryableCount: 0, ahrefsEligibleCount: 0, exportableCount: 0 },
        queue: { enqueued: true, action: "run" },
        stats: { totalCandidates: 0, byStatus: {}, byReason: {}, bySource: {}, sources: [], ahrefs: null },
        _count: { candidates: 0 }
      };
      mockDiscoveryRuns.unshift(repeated as unknown as typeof mockDiscoveryRuns[number]);
      return structuredClone(repeated);
    }
    current.status = action === "cancel" ? "cancelled" : "queued";
    current.capabilities = action === "cancel"
      ? { canStart: false, canRepeat: true, canCancel: false, retryableCount: 0, ahrefsEligibleCount: 0, exportableCount: Number(current._count?.candidates ?? 0) }
      : { ...(current.capabilities ?? {}), canStart: false, canRepeat: false, canCancel: true };
    return structuredClone(current);
  }
  const discoveryCandidateActionMatch = pathname.match(/^\/discovery\/candidates\/([^/]+)\/(accept|recheck|reject|exclude)$/);
  if (discoveryCandidateActionMatch) {
    const [, candidateId, action] = discoveryCandidateActionMatch;
    const candidate = mockDiscoveryCandidates.find((item) => item.id === candidateId);
    if (!candidate) throw new Error("Discovery candidate not found");
    const input = readMockJsonBody(options);
    const routeGateRejected = action === "accept" && candidate.id === "discovery-candidate-2";
    candidate.status = routeGateRejected ? "technical_rejected" : action === "accept" ? "intake_created" : action === "recheck" ? "technical_passed" : action === "exclude" ? "excluded" : "rejected";
    candidate.stage = routeGateRejected ? "public_registration_intake_route_gate" : action === "accept" ? "intake" : action === "recheck" ? "recheck" : action === "exclude" ? "exclusion" : "manual_review";
    candidate.rejectionReason = routeGateRejected ? "no_registration_or_reply_form" : action === "accept" || action === "recheck" ? null : typeof input.reason === "string" ? input.reason : "manual_reject";
    if (action === "exclude") {
      const timestamp = new Date().toISOString();
      mockDiscoveryExclusions.unshift({
        id: `discovery-exclusion-${mockDiscoveryExclusions.length + 1}`,
        scope: input.scope === "project" ? "project" : "global",
        projectId: typeof input.projectId === "string" ? input.projectId : null,
        domain: input.urlOnly === true ? null : candidate.domain,
        url: input.urlOnly === true ? candidate.normalizedUrl : null,
        reason: candidate.rejectionReason ?? "policy_restricted",
        expiresAt: typeof input.expiresAt === "string" ? input.expiresAt : null,
        createdAt: timestamp,
        updatedAt: timestamp,
        user: { id: "operator-1", email: "operator@example.com" },
        sourceCandidate: null
      });
    }
    return structuredClone(candidate);
  }
  if (pathname === "/discovery/exclusions" && options.method?.toUpperCase() === "POST") {
    const input = readMockJsonBody(options);
    const timestamp = new Date().toISOString();
    const exclusion: MockDiscoveryExclusion = {
      id: `discovery-exclusion-${mockDiscoveryExclusions.length + 1}`,
      scope: input.scope === "project" ? "project" : "global",
      projectId: typeof input.projectId === "string" ? input.projectId : null,
      domain: typeof input.domain === "string" ? input.domain : null,
      url: typeof input.url === "string" ? input.url : null,
      reason: typeof input.reason === "string" ? input.reason : "mock exclusion",
      expiresAt: typeof input.expiresAt === "string" ? input.expiresAt : null,
      createdAt: timestamp,
      updatedAt: timestamp,
      user: { id: "operator-1", email: "operator@example.com" },
      sourceCandidate: null
    };
    mockDiscoveryExclusions.unshift(exclusion);
    return structuredClone(exclusion);
  }
  const exclusionMatch = pathname.match(/^\/discovery\/exclusions\/([^/]+)$/);
  if (exclusionMatch) {
    const index = mockDiscoveryExclusions.findIndex((item) => item.id === exclusionMatch[1]);
    if (index < 0) throw new Error("Discovery exclusion not found");
    if (options.method?.toUpperCase() === "DELETE") {
      mockDiscoveryExclusions.splice(index, 1);
      return { deleted: true };
    }
    if (options.method?.toUpperCase() === "PATCH") {
      const input = readMockJsonBody(options);
      const current = mockDiscoveryExclusions[index];
      const updated = {
        ...current,
        reason: typeof input.reason === "string" ? input.reason : current.reason,
        expiresAt: input.expiresAt === null || typeof input.expiresAt === "string" ? input.expiresAt : current.expiresAt,
        updatedAt: new Date().toISOString()
      };
      mockDiscoveryExclusions[index] = updated;
      return structuredClone(updated);
    }
  }
  const projectDraftMatch = pathname.match(/^\/projects\/([^/]+)$/);
  if (projectDraftMatch && options.method?.toUpperCase() === "PATCH") {
    const project = mockProjects.find((item) => item.id === projectDraftMatch[1]);
    if (!project) throw new Error("Project not found");
    if (project.status !== "draft" || project.runs.length > 0) throw new Error("PROJECT_DEFINITION_IMMUTABLE_AFTER_PREPARATION");
    const input = readMockJsonBody(options);
    if (input.expectedUpdatedAt !== project.updatedAt) throw new Error("PROJECT_DRAFT_STALE");
    const targetLinks = Array.isArray(input.targetLinks) ? input.targetLinks as Array<Record<string, unknown>> : [];
    if (!targetLinks.length) throw new Error("Project must have at least one target link");
    project.number = String(input.number);
    project.targetUrl = String(input.targetUrl);
    project.requiredLinks = Number(input.requiredLinks);
    project.maxBudgetUsd = Number(input.maxBudgetUsd);
    project.placementPolicy = input.placementPolicy === "strict_only" ? "strict_only" : "allow_placement_only";
    project.placementWorkflow = input.placementWorkflow === "forum_approval" ? "forum_approval" : "direct";
    project.priority = Number(input.priority ?? 0);
    project.notes = typeof input.notes === "string" ? input.notes : null;
    project.targetLinks = targetLinks.map((targetLink, index) => ({
      id: `${project.id}-target-${index + 1}`,
      url: String(targetLink.url),
      anchor: typeof targetLink.anchor === "string" ? targetLink.anchor : null,
      description: typeof targetLink.description === "string" ? targetLink.description : null,
      linkFormat: ["anchor_html", "anchor_markdown", "anchor_bbcode"].includes(String(targetLink.linkFormat))
        ? String(targetLink.linkFormat) as MockProject["targetLinks"][number]["linkFormat"]
        : "plain_url",
    }));
    project.stopLists = (Array.isArray(input.stopList) ? input.stopList : []).map((value, index) => ({ id: `${project.id}-stop-${index + 1}`, value: String(value) }));
    project.updatedAt = new Date().toISOString();
    return structuredClone(project);
  }
  const projectLifecycleMatch = pathname.match(/^\/projects\/([^/]+)\/(start|pause|resume|stop)$/);
  if (projectLifecycleMatch) {
    if (projectLifecycleMatch[2] === "start") {
      const input = readMockJsonBody(options);
      const canary = input.canary && typeof input.canary === "object" ? input.canary as Record<string, unknown> : null;
      if (canary?.domain !== "ready.example" || canary.adapterVersionId !== "adapter-version-ready-1" || canary.targetLinkId !== "target-link-ready-1") {
        throw new Error("Explicit exact canary envelope is required");
      }
    }
    return mutateMockProjectLifecycle(projectLifecycleMatch[1], projectLifecycleMatch[2]);
  }
  if (pathname === "/projects/batch/start") {
    return {
      dryRun: false,
      limit: 500,
      waveSize: 20,
      candidateCount: mockProjects.length,
      selectedCount: 2,
      remainingCandidateCount: 7,
      started: [{ projectId: "project-1", number: mockProjects[0].number, jobsCreated: 20, rejected: 0 }],
      skipped: [{ projectId: "project-2", number: mockProjects[1].number, reason: "Недостаточно активных сайтов", jobsCreated: 0, rejected: 3 }],
      failed: []
    };
  }
  if (/^\/projects\/[^/]+\/reports$/.test(pathname)) return { id: "report-mock", format: "xlsx", projectId: "project-1" };
  if (pathname === "/projects/import-brief") return { project: { number: "MOCK-IMPORT-2026-LONG-PROJECT-NUMBER" }, rows: 18, requiredLinks: 40, stopList: 6 };
  if (pathname === "/sites/import") return { imported: 3 };
  if (pathname === "/sites/bulk-update") return { updated: 2 };
  if (pathname === "/sites/candidates") return { candidates: mockCandidateBatches[0].candidates, summary: { candidate: 2, manual_review: 1 } };
  if (/^\/sites\/candidates\/[^/]+\/tests$/.test(pathname)) return { queued: 10 };
  if (/^\/sites\/candidates\/[^/]+\/promote$/.test(pathname)) return { promoted: true };
  if (pathname === "/sites/scenario-smokes/batch") return { selected: 2, queued: [{ id: "job-smoke-1" }], failed: [], skippedCount: 1 };
  if (pathname === "/sites/scenario-smokes/promote-passed") return { selected: 2, promoted: [{ id: "scenario-1" }], failed: [], skippedCount: 0 };
  if (/^\/sites\/[^/]+\/scenarios\/[^/]+\/smoke$/.test(pathname)) return { queued: true };
  if (/^\/sites\/[^/]+\/scenarios\/[^/]+\/promote$/.test(pathname)) return { promoted: true };
  if (/^\/site-checks\/[^/]+\/repair\/(approve|reject)$/.test(pathname)) return { reviewed: true };
  if (pathname === "/jobs/recover-stale") return { runningJobs: 4, recovered: [{ jobId: "job-1" }] };
  if (/^\/jobs\/[^/]+\/retry$/.test(pathname)) return { queued: true };
  if (pathname === "/proxies/import") return { imported: 2, rejected: [] };
  if (pathname === "/proxies/check-all") return { checked: 3, active: 2, failed: 1 };
  if (/^\/proxies\/[^/]+\/check$/.test(pathname)) return { status: "active", detail: "HTTP 200 from target", ip: "203.0.113.10" };
  if (pathname === "/emails/import") return { imported: 2, rejected: [] };
  if (/^\/site-checks\/errors\/[^/]+\/diagnose$/.test(pathname)) return { updated: true };
  if (/^\/sites\/[^/]+$/.test(pathname)) return { updated: true };
  if (/^\/sites\/[^/]+\/scenarios$/.test(pathname)) return mockScenarioResponse;

  return { ok: true };
}

function readMockJsonBody(options: RequestInit): Record<string, unknown> {
  if (typeof options.body !== "string") return {};
  try {
    const parsed = JSON.parse(options.body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function mutateMockProjectLifecycle(projectId: string, action: string) {
  const project = mockProjects.find((item) => item.id === projectId);
  if (!project) throw new Error("Project not found");
  const timestamp = new Date(Date.now() + project.runs.length * 1_000).toISOString();

  if (action === "start") {
    if (!["draft", "stopped", "completed", "manual_review", "insufficient_sites"].includes(project.status)) {
      throw new Error(`Project cannot start from ${project.status}`);
    }
    const sequence = (project.runs[0]?.sequence ?? 0) + 1;
    const runId = `${project.id}-run-${sequence}`;
    const selectedSiteId = `site-selected-${sequence}`;
    const rejectedSiteId = `site-rejected-${sequence}`;
    project.runs.unshift({
      id: runId,
      sequence,
      status: "running",
      startedAt: timestamp,
      pausedAt: null,
      stoppedAt: null,
      completedAt: null,
      startedBy: { id: "operator-1", email: "operator@example.com" },
      selectionDecisions: [
        {
          id: `${runId}-selected`,
          outcome: "selected",
          reason: "eligible",
          createdAt: timestamp,
          site: { id: selectedSiteId, domain: `selected-${sequence}.example`, url: `https://selected-${sequence}.example/` }
        },
        {
          id: `${runId}-rejected`,
          outcome: "rejected",
          reason: "stop_list",
          createdAt: timestamp,
          site: { id: rejectedSiteId, domain: `rejected-${sequence}.example`, url: `https://rejected-${sequence}.example/` }
        }
      ],
      jobs: [{
        id: `${runId}-job-1`,
        siteId: selectedSiteId,
        status: "running",
        queuedAt: timestamp,
        startedAt: timestamp,
        finishedAt: null
      }]
    });
    project.status = "running";
    project._count.jobs += 1;
  } else {
    const run = project.runs[0];
    if (!run) throw new Error("Project has no run");
    if (action === "pause") {
      project.status = "paused";
      run.status = "paused";
      run.pausedAt = timestamp;
    } else if (action === "resume") {
      project.status = "running";
      run.status = "running";
      run.pausedAt = null;
    } else if (action === "stop") {
      project.status = "stopped";
      run.status = "stopped";
      run.stoppedAt = timestamp;
      for (const job of run.jobs) {
        if (["queued", "running", "retrying"].includes(job.status)) {
          job.status = "cancelled";
          job.finishedAt = timestamp;
        }
      }
    }
  }
  return structuredClone(project);
}
