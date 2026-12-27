import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SiteContract } from "./platform-domain";
import { DslExecutionError, PlatformDslRuntime } from "./platform-dsl-runtime";
import { startDeterministicCanaryFixture, type DeterministicCanaryFixture } from "./testing/deterministic-canary-fixture";

describe("PlatformDslRuntime failure artifacts", () => {
  let fixture: DeterministicCanaryFixture | undefined;
  let artifactDir: string | undefined;
  afterEach(async () => { await fixture?.close(); if (artifactDir) await rm(artifactDir, { recursive: true, force: true }); });

  it("persists screenshot and trace with the exact failed action index", async () => {
    fixture = await startDeterministicCanaryFixture(); artifactDir = await mkdtemp(join(tmpdir(), "phase8d-runtime-"));
    const host = new URL(fixture.baseUrl).hostname;
    const contract: SiteContract = { id: "runtime-artifact-contract", domain: host, version: 1, adapterType: "manual", policy: { automationAllowed: null, allowedHosts: [host], humanGates: [] }, capabilities: ["login"], entrypoints: { login: `${fixture.baseUrl}/login` }, auth: { kind: "password" }, flows: { loginProbe: { actions: [{ type: "goto", url: `${fixture.baseUrl}/login` }, { type: "fill", target: { placeholder: "Not present" }, valueFrom: "email" }] } }, successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, fingerprint: { registrationKind: "unknown", placementKind: "unknown", publicationKind: "unknown", detectedPaths: {}, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }, confidence: .9 };
    const error = await new PlatformDslRuntime().execute({ contract, flow: contract.flows.loginProbe!, values: { email: "synthetic@fixture.invalid" }, actionTimeoutMs: 500, timeoutMs: 3_000, artifactDir, networkAllowedHosts: [host], stage: "phase8d-artifact-test" }).then(() => null, (value) => value);
    expect(error).toBeInstanceOf(DslExecutionError);
    const failure = error as DslExecutionError;
    expect(failure).toMatchObject({ code: "runtime_error", actionIndex: 1, actionType: "fill" });
    expect(failure.artifacts?.screenshot.disposition).toBe("saved"); expect(failure.artifacts?.trace.disposition).toBe("saved");
    expect(existsSync(failure.artifacts?.screenshot.path ?? "")).toBe(true); expect(existsSync(failure.artifacts?.trace.path ?? "")).toBe(true);
  }, 30_000);
});
