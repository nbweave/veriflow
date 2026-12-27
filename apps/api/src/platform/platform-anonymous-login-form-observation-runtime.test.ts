import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardAnonymousLoginFormBudget, guardAnonymousLoginFormInteraction, guardAnonymousLoginFormRequest, persistAnonymousLoginFormArtifacts } from "./platform-anonymous-login-form-observation-runtime";

describe("anonymous login-form observation runtime boundary", () => {
  it("allows only same-host GET/HEAD and blocks every mutation before a request", () => {
    expect(guardAnonymousLoginFormRequest({ method: "GET", url: "https://portal-fixture-a.example/user", allowedHost: "portal-fixture-a.example" })).toEqual({ allowed: true });
    expect(guardAnonymousLoginFormRequest({ method: "HEAD", url: "https://portal-fixture-a.example/user", allowedHost: "portal-fixture-a.example" })).toEqual({ allowed: true });
    expect(guardAnonymousLoginFormRequest({ method: "POST", url: "https://portal-fixture-a.example/user", allowedHost: "portal-fixture-a.example" })).toEqual({ allowed: false, reason: "mutation_method" });
    expect(guardAnonymousLoginFormRequest({ method: "GET", url: "https://external.test/user", allowedHost: "portal-fixture-a.example" })).toEqual({ allowed: false, reason: "external_host" });
    expect(guardAnonymousLoginFormInteraction()).toEqual({ allowed: false, reason: "interaction_forbidden" });
  });

  it("enforces the fixed time and cost ceilings", () => {
    expect(guardAnonymousLoginFormBudget({ elapsedMs: 30_000, spentUsd: 0.003 })).toEqual({ allowed: true });
    expect(guardAnonymousLoginFormBudget({ elapsedMs: 30_001, spentUsd: 0 })).toEqual({ allowed: false, reason: "time_budget_exceeded" });
    expect(guardAnonymousLoginFormBudget({ elapsedMs: 0, spentUsd: 0.0031 })).toEqual({ allowed: false, reason: "cost_budget_exceeded" });
  });

  it("persists both required fixture artifacts and rejects partial artifacts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "anonymous-login-form-artifacts-"));
    const result = await persistAnonymousLoginFormArtifacts({ directory, runId: "fixture-1", screenshot: Buffer.from("screenshot"), trace: Buffer.from("trace") });
    expect(await readFile(result.screenshotPath, "utf8")).toBe("screenshot");
    expect(await readFile(result.tracePath, "utf8")).toBe("trace");
    expect(result.screenshotSha256).toMatch(/^[a-f0-9]{64}$/);
    await expect(persistAnonymousLoginFormArtifacts({ directory, runId: "fixture-2", screenshot: Buffer.alloc(0), trace: Buffer.from("trace") })).rejects.toThrow("anonymous_login_form_artifact_invalid");
  });
});
