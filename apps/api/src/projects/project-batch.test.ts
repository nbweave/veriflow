import { ProjectStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import type { ScalingPolicy } from "../common/scaling-policy";
import { DEFAULT_PROJECT_BATCH_STATUSES, normalizeProjectBatchStart } from "./project-batch";

const policy: ScalingPolicy = {
  targetProjects: 20,
  targetLinksPerProject: 500,
  targetWorkerConcurrency: 20,
  workerConcurrency: 2,
  queueAdmissionEnabled: true,
  maxWaitingJobs: 10_000,
  maxActiveJobs: 20,
  perDomainConcurrency: 1,
  perSiteConcurrency: 1,
  runtimeThrottleRetryDelayMs: 30_000,
  resourceLeaseTtlSeconds: 900,
  siteCooldownMinutes: 30,
  siteCooldownFailureThreshold: 2,
  projectBatchMaxProjects: 20,
  projectBatchWaveSize: 20
};

describe("project batch start normalization", () => {
  it("defaults to the 20-project target and 20-project wave", () => {
    expect(normalizeProjectBatchStart({}, policy)).toEqual({
      projectIds: [],
      statuses: DEFAULT_PROJECT_BATCH_STATUSES,
      limit: 20,
      waveSize: 20,
      dryRun: false,
      errors: []
    });
  });

  it("deduplicates project ids and accepts explicit statuses", () => {
    const normalized = normalizeProjectBatchStart(
      {
        projectIds: ["a", "b", "a", " "],
        statuses: [ProjectStatus.draft, ProjectStatus.insufficient_sites]
      },
      policy
    );

    expect(normalized.projectIds).toEqual(["a", "b"]);
    expect(normalized.statuses).toEqual([ProjectStatus.draft, ProjectStatus.insufficient_sites]);
  });

  it("caps limit and wave size by policy", () => {
    const normalized = normalizeProjectBatchStart({ limit: 700, waveSize: 50 }, policy);

    expect(normalized.limit).toBe(20);
    expect(normalized.waveSize).toBe(20);
    expect(normalized.errors).toEqual(["limit must be <= 20", "waveSize must be <= 20"]);
  });

  it("reports unsupported statuses", () => {
    const normalized = normalizeProjectBatchStart({ statuses: ["draft", "unknown"] }, policy);

    expect(normalized.statuses).toEqual([ProjectStatus.draft]);
    expect(normalized.errors).toEqual(["Project status cannot start a new run: unknown"]);
  });

  it("does not treat paused or active projects as new-run batch candidates", () => {
    const normalized = normalizeProjectBatchStart({ statuses: ["paused", "queued", "stopped"] }, policy);

    expect(normalized.statuses).toEqual([ProjectStatus.stopped]);
    expect(normalized.errors).toEqual([
      "Project status cannot start a new run: paused",
      "Project status cannot start a new run: queued"
    ]);
  });
});
