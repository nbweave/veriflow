import { ConfigService } from "@nestjs/config";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WorkerRuntimeReadinessService, type WorkerRuntimeHeartbeatSnapshot } from "./worker-runtime-readiness.service";

// Falsifier for the production incident of 2026-09-20: the API-only deployment pinned the api's VERIFLOW_BUILD_SHA to
// the candidate while the worker kept the previous build. This exercises the REAL readHeartbeat, not a mock, so the
// whole chain including validateWorkerRuntimeHeartbeat runs, and uses the exact pair of values now on the host.
// NOTE ON SCOPE: these cases set the three mutation flags true in their own ConfigService, so blockers: [] here means
// "no build-mismatch blocker", NOT "the host would be ready". The host's flag window is CLOSED, so after the worker
// pin /api/health/ready will still report ready=false with API_BROWSER_EXECUTION_DISABLED,
// API_REGISTRATION_MUTATION_DISABLED and API_PLACEMENT_MUTATION_DISABLED. Opening that window is a separate decision.
const API_BUILD = "0fecc3965fa28a8c7b71fe1758ffdf6d4a25e927";     // deployed api
const WORKER_BUILD = "17d9b83e3940ecb5439dd99902e567d10ce0b33d";  // unchanged worker

function snapshot(commit: string): WorkerRuntimeHeartbeatSnapshot {
  return {
    schemaVersion: 2,
    service: "veriflow-worker",
    pid: 42,
    ready: true,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    lastHeartbeatAt: new Date().toISOString(),   // fresh, so staleness cannot be the reason it fails
    build: { commit, builtAt: "2026-09-07T14:10:12.000Z" },
    runtime: {
      browserExecutionEnabled: true,
      registrationMutationEnabled: true,
      placementMutationEnabled: true,
      fulfillmentConsumerRunning: true,
    },
    processing: { activeWorkRef: null, activeStartedAt: null, activeAgeMs: null, hungCallbacks: 0, stalledFulfillments: 0 },
  } as WorkerRuntimeHeartbeatSnapshot;
}

async function serviceWith(commit: string, apiBuild: string) {
  const dir = await mkdtemp(join(tmpdir(), "wrr-"));
  const file = join(dir, "worker-heartbeat.json");
  await writeFile(file, JSON.stringify(snapshot(commit)), "utf8");
  return new WorkerRuntimeReadinessService(new ConfigService({
    VERIFLOW_BUILD_SHA: apiBuild,
    WORKER_HEARTBEAT_FILE: file,
    BROWSER_EXECUTION_ENABLED: "true",
    REGISTRATION_MUTATION_ENABLED: "true",
    PLACEMENT_MUTATION_ENABLED: "true",
  }));
}

describe("worker build mismatch after an API-only deployment", () => {
  it("is READY when both builds agree AND the flags are open, which the host's flags are not", async () => {
    const service = await serviceWith(WORKER_BUILD, WORKER_BUILD);
    await expect(service.inspect()).resolves.toMatchObject({ ready: true, blockers: [] });
  });

  it("is NOT READY on the exact post-deployment pair, with every flag enabled and the heartbeat fresh", async () => {
    const service = await serviceWith(WORKER_BUILD, API_BUILD);
    const runtime = await service.inspect();
    expect(runtime.ready).toBe(false);
    expect(runtime.blockers).toContain("WORKER_BUILD_MISMATCH");
    // The three API flags are on and the heartbeat is seconds old: the build pair is the ONLY reason it refuses.
    expect(runtime.apiBrowserExecutionEnabled).toBe(true);
    expect(runtime.apiRegistrationMutationEnabled).toBe(true);
    expect(runtime.apiPlacementMutationEnabled).toBe(true);
    expect(runtime.blockers).toEqual(["WORKER_BUILD_MISMATCH"]);
  });


  it("clears WORKER_BUILD_MISMATCH when the worker is rebuilt at the SAME candidate revision", async () => {
    const service = await serviceWith(API_BUILD, API_BUILD);
    await expect(service.inspect()).resolves.toMatchObject({ ready: true, blockers: [] });
  });
  it("stays NOT READY no matter how the flag window is set, so opening the flags cannot rescue it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wrr-"));
    const file = join(dir, "worker-heartbeat.json");
    await writeFile(file, JSON.stringify(snapshot(WORKER_BUILD)), "utf8");
    const service = new WorkerRuntimeReadinessService(new ConfigService({
      VERIFLOW_BUILD_SHA: API_BUILD,
      WORKER_HEARTBEAT_FILE: file,
      BROWSER_EXECUTION_ENABLED: "true",
      REGISTRATION_MUTATION_ENABLED: "true",
      PLACEMENT_MUTATION_ENABLED: "true",
    }));
    await expect(service.inspect()).resolves.toMatchObject({ ready: false });
  });

  // The check is pure equality on the api's own VERIFLOW_BUILD_SHA versus the worker heartbeat's build.commit.
  // Asserted as a property rather than against a literal, because the candidate SHA changes whenever this file does.
  const PAIRS: Array<[string, string, string, boolean]> = [
    ["a matching pair of any revision", "a".repeat(40), "a".repeat(40), true],
    ["a second matching pair", "b".repeat(40), "b".repeat(40), true],
    ["a mixed pair", "a".repeat(40), "b".repeat(40), false],
    ["the pair deployed on the host today", API_BUILD, WORKER_BUILD, false],
  ];
  for (const [name, apiBuild, workerBuild, expectReady] of PAIRS) {
    it(`${name}: ready=${expectReady}`, async () => {
      const service = await serviceWith(workerBuild, apiBuild);
      const runtime = await service.inspect();
      expect(runtime.ready).toBe(expectReady);
      expect(runtime.blockers.includes("WORKER_BUILD_MISMATCH")).toBe(!expectReady);
    });
  }

  it("a pair built from THIS candidate matches, whatever its SHA turns out to be", async () => {
    // VERIFLOW_BUILD_SHA is baked into both images by their Dockerfiles, so inside the image this is the real value.
    const sha = process.env.VERIFLOW_BUILD_SHA?.trim() || "c".repeat(40);
    const service = await serviceWith(sha, sha);
    await expect(service.inspect()).resolves.toMatchObject({ ready: true, blockers: [] });
  });
});
