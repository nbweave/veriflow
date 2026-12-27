import { constants, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkPathReadable,
  checkWorkerHeartbeatFile,
  collectEmailReadinessCounts,
  fixtureReadinessEnabled,
  formatEmailReadinessOutput,
  parseEnvText,
  resolveFixtureHealthUrl,
  resolveEmailReadinessStatus,
  resolveReadinessProbeTargets,
  resolveReadinessStatus,
  runReadinessProbe,
  validateFixtureReadinessEnv,
  validateRuntimeEnvTopology,
  validateSafeE2eExampleFlags,
  validateWorkerComposeEnvironment
} from "./site-centric-e2e-readiness";

describe("site-centric E2E readiness", () => {
  it("validates host env uses localhost addresses instead of Docker DNS", () => {
    const env = parseEnvText(readFileSync(join(process.cwd(), ".env.host.example"), "utf8"));

    expect(validateRuntimeEnvTopology(env, "host")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "DATABASE_URL", ok: true, detail: "host=127.0.0.1" }),
        expect.objectContaining({ name: "REDIS_URL", ok: true, detail: "host=127.0.0.1" }),
        expect.objectContaining({ name: "API_BASE_URL", ok: true, detail: "host=127.0.0.1" })
      ])
    );
  });

  it("validates Docker env uses compose service hostnames", () => {
    const env = parseEnvText(readFileSync(join(process.cwd(), ".env.docker.example"), "utf8"));

    expect(validateRuntimeEnvTopology(env, "docker")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "DATABASE_URL", ok: true, detail: "host=postgres" }),
        expect.objectContaining({ name: "REDIS_URL", ok: true, detail: "host=redis" }),
        expect.objectContaining({ name: "API_BASE_URL", ok: true, detail: "host=api" })
      ])
    );
  });

  it("uses container-local probe targets for docker runtime readiness", () => {
    expect(resolveReadinessProbeTargets({
      API_BASE_URL: "http://api:4000/api",
      E2E_FIXTURE_PUBLIC_ORIGIN: "https://fixture.example.com",
      WORKER_ARTIFACTS_DIR: "/app/artifacts",
      SECRETS_DIR: "/app/storage/secrets",
      WORKER_HEARTBEAT_FILE: "/app/artifacts/worker-heartbeat.json"
    }, "docker")).toEqual({
      apiBaseUrl: "http://localhost:4000/api",
      fixtureInternalOrigin: "http://fixture:3310",
      fixturePublicOrigin: "https://fixture.example.com",
      artifactsDir: "/app/artifacts",
      secretsDir: "/app/storage/secrets",
      workerHeartbeatFile: "/app/artifacts/worker-heartbeat.json"
    });
  });

  it("keeps host fixture liveness on loopback while public placement uses HTTPS", () => {
    expect(resolveReadinessProbeTargets({
      API_BASE_URL: "http://127.0.0.1:4000/api",
      FIXTURE_PORT: "4310",
      E2E_FIXTURE_PUBLIC_ORIGIN: "https://fixture.example.com"
    }, "host")).toMatchObject({
      fixtureInternalOrigin: "http://127.0.0.1:4310",
      fixturePublicOrigin: "https://fixture.example.com"
    });
  });

  it("collects inventory and actual runtime-ready email counts without writes", async () => {
    const create = vi.fn(() => {
      throw new Error("write path must not be called");
    });
    const update = vi.fn(() => {
      throw new Error("write path must not be called");
    });
    const count = vi.fn(async (args?: unknown) => {
      const where = (args as { where?: { status?: string; secretRef?: unknown } } | undefined)?.where;
      if (where?.status === "available" && where.secretRef) return 2;
      if (where?.status === "available") return 2;
      if (where?.status === "reserved") return 3;
      if (where?.status === "used") return 4;
      if (where?.status === "failed") return 5;
      if (where?.status === "disabled") return 6;
      return 0;
    });

    const findMany = vi.fn(async () => [
      { email: "ready@outlook.com", provider: null, secretRef: "ready-secret" },
      { email: "unsupported@unsupported.example", provider: "unsupported.example", secretRef: "unsupported-secret" }
    ]);
    const readEmailSecret = vi.fn(async (ref: string) => ref === "ready-secret" ? { password: "mailbox-password" } : null);

    const counts = await collectEmailReadinessCounts({
      emailAccount: { count, findMany, create, update } as never
    }, { readEmailSecret });

    expect(counts).toEqual({
      available: 2,
      reserved: 3,
      used: 4,
      failed: 5,
      disabled: 6,
      availableWithSecretRef: 2,
      runtimeReadyAvailable: 1,
      runtimeReadinessScanned: 2,
      runtimeReadinessScanLimit: 2000,
      runtimeReadinessScanTruncated: false
    });
    expect(count).toHaveBeenCalledTimes(6);
    expect(findMany).toHaveBeenCalledWith({
      where: { status: "available", secretRef: { not: null } },
      select: { email: true, provider: true, secretRef: true },
      orderBy: { id: "asc" },
      take: 2001
    });
    expect(readEmailSecret).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("bounds email secret reads by scan limit and concurrency", async () => {
    let active = 0;
    let maxActive = 0;
    const rows = Array.from({ length: 4 }, (_, index) => ({
      email: `ready-${index}@outlook.com`,
      provider: "outlook.com",
      secretRef: `secret-${index}`
    }));
    const readEmailSecret = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active -= 1;
      return { password: "mailbox-password" };
    });

    const counts = await collectEmailReadinessCounts({
      emailAccount: {
        count: vi.fn(async (args?: unknown) => {
          const where = (args as { where?: { status?: string; secretRef?: unknown } } | undefined)?.where;
          return where?.status === "available" && where.secretRef ? 4 : 0;
        }),
        findMany: vi.fn(async () => rows)
      }
    }, { scanLimit: 3, concurrency: 2, readEmailSecret });

    expect(counts).toMatchObject({
      availableWithSecretRef: 4,
      runtimeReadyAvailable: 3,
      runtimeReadinessScanned: 3,
      runtimeReadinessScanLimit: 3,
      runtimeReadinessScanTruncated: true
    });
    expect(readEmailSecret).toHaveBeenCalledTimes(3);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it("formats email readiness without account addresses or secretRef values", () => {
    const output = formatEmailReadinessOutput({
      available: 1,
      reserved: 0,
      used: 0,
      failed: 0,
      disabled: 0,
      availableWithSecretRef: 2,
      runtimeReadyAvailable: 1,
      runtimeReadinessScanned: 2,
      runtimeReadinessScanLimit: 2000,
      runtimeReadinessScanTruncated: false
    });

    expect(output).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    expect(output).not.toContain("email_");
  });

  it("marks missing secret store directory as not ready", async () => {
    const check = await checkPathReadable("secret store directory", "storage/secrets", {
      access: vi.fn(async () => {
        throw new Error("ENOENT");
      })
    });

    expect(check).toEqual({ name: "secret store directory", ok: false, detail: "ENOENT" });
  });

  it("does not mark secretRef-only inventory as ready without a runtime-ready account", () => {
    expect(resolveEmailReadinessStatus({ runtimeReadyAvailable: 0 })).toBe("NOT_READY");
    expect(resolveEmailReadinessStatus({ runtimeReadyAvailable: 1 })).toBe("READY");
  });

  it("marks unavailable Redis readiness probe as not ready and sanitizes credentials", async () => {
    const check = await runReadinessProbe("redis / BullMQ placement queue", async () => {
      throw new Error("connect ECONNREFUSED redis://user:secret@127.0.0.1:6379");
    });

    expect(check.ok).toBe(false);
    expect(check.detail).toContain("ECONNREFUSED");
    expect(check.detail).not.toContain("secret");
  });

  it("marks missing worker heartbeat as not ready", async () => {
    const check = await checkWorkerHeartbeatFile("/tmp/veriflow-worker-heartbeat.json", {
      maxAgeMs: 45_000,
      fs: {
        readFile: vi.fn(async () => {
          throw new Error("ENOENT");
        })
      }
    });

    expect(check).toEqual({ name: "worker heartbeat", ok: false, detail: "ENOENT" });
  });

  it("requires schema-v2 runtime progress and rejects a stalled fulfillment", async () => {
    const snapshot = {
      schemaVersion: 2,
      service: "veriflow-worker",
      pid: 42,
      ready: true,
      startedAt: "2026-08-21T11:00:00.000Z",
      lastHeartbeatAt: "2026-08-21T12:00:00.000Z",
      runtime: { browserExecutionEnabled: true, fulfillmentConsumerRunning: true },
      processing: { hungCallbacks: 0, stalledFulfillments: 1 },
    };
    const check = await checkWorkerHeartbeatFile("/app/artifacts/worker-heartbeat.json", {
      now: new Date("2026-08-21T12:00:10.000Z"),
      maxAgeMs: 45_000,
      fs: { readFile: vi.fn(async () => JSON.stringify(snapshot)) },
    });

    expect(check).toEqual({ name: "worker heartbeat", ok: false, detail: "Worker fulfillment is stalled" });
  });

  it("resolves READY when all prerequisites pass", () => {
    expect(resolveReadinessStatus([{ name: "database", ok: true, detail: "ok" }])).toBe("READY");
  });

  it("validates safe E2E flags in the example overlay", () => {
    const env = parseEnvText(readFileSync(join(process.cwd(), ".env.e2e.example"), "utf8"));

    expect(validateSafeE2eExampleFlags(env).every((check) => check.ok)).toBe(true);
  });

  it("validates worker compose env contains required safe keys", () => {
    const composeText = readFileSync(join(process.cwd(), "docker-compose.yml"), "utf8");

    expect(validateWorkerComposeEnvironment(composeText)).toEqual({
      name: "worker compose env whitelist",
      ok: true,
      detail: "required safe keys are present"
    });
  });

  it("adds fixture readiness checks only when fixture mode is enabled", () => {
    const env = {
      E2E_FIXTURE_ENABLED: "true",
      E2E_FIXTURE_PUBLIC_ORIGIN: "https://fixture.example.com",
      FIXTURE_ADMIN_TOKEN: "local-fixture-admin-token",
      FIXTURE_SESSION_SECRET: "local-fixture-session-secret",
      URL_TO_ACTIVE_CAPTCHA_ENABLED: "true"
    };

    expect(fixtureReadinessEnabled(env)).toBe(true);
    expect(validateFixtureReadinessEnv(env).every((check) => check.ok)).toBe(true);
    expect(resolveFixtureHealthUrl(env.E2E_FIXTURE_PUBLIC_ORIGIN)).toBe("https://fixture.example.com/health");
  });

  it("rejects fixture placeholder secrets in readiness checks", () => {
    const checks = validateFixtureReadinessEnv({
      E2E_FIXTURE_PUBLIC_ORIGIN: "https://fixture.example.com",
      FIXTURE_ADMIN_TOKEN: "replace-with-local-fixture-admin-token",
      FIXTURE_SESSION_SECRET: "replace-with-local-fixture-session-secret-min-32-chars"
    });

    expect(checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "fixture admin token", ok: false }),
      expect.objectContaining({ name: "fixture session secret", ok: false })
    ]));
  });

  it("does not treat internal fixture liveness origins as public placement readiness", () => {
    const checks = validateFixtureReadinessEnv({
      E2E_FIXTURE_PUBLIC_ORIGIN: "http://fixture:3310",
      FIXTURE_ADMIN_TOKEN: "local-fixture-admin-token",
      FIXTURE_SESSION_SECRET: "local-fixture-session-secret-that-is-long-enough"
    });
    expect(checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "fixture public origin", ok: false })
    ]));
  });

  it("marks accessible paths as ready without writing a probe file", async () => {
    const accessMock = vi.fn(async (_path: string, mode?: number) => {
      expect(mode).toBe(constants.R_OK);
    });

    const check = await checkPathReadable("secret store directory", "storage/secrets", { access: accessMock });

    expect(check.ok).toBe(true);
    expect(accessMock).toHaveBeenCalledOnce();
  });
});
