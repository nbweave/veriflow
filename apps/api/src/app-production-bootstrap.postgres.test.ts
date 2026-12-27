import "reflect-metadata";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import type { INestApplicationContext } from "@nestjs/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "./app.module";
import { QueueService } from "./common/queue.service";
import { PrismaService } from "./prisma/prisma.service";
import { PrismaBudgetLedger } from "./platform/platform-budget-ledger";
import { PlatformFlagsService } from "./platform/platform-flags";
import { PrismaMutationAdmission } from "./platform/platform-mutation-admission";
import {
  PlatformFulfillmentPublicVerificationAuthority,
  PrismaPlacementFulfillmentRepository,
} from "./platform/platform-placement-fulfillment-durable";

const databaseUrl = process.env.PRODUCTION_BOOTSTRAP_TEST_DATABASE_URL;
const redisUrl = process.env.PRODUCTION_BOOTSTRAP_TEST_REDIS_URL;

describe("canonical production provider runtime tokens", () => {
  it.each([
    [PrismaBudgetLedger, [PrismaService]],
    [PrismaMutationAdmission, [PrismaService, ConfigService, PlatformFlagsService]],
    [PrismaPlacementFulfillmentRepository, [PrismaService, QueueService]],
    [PlatformFulfillmentPublicVerificationAuthority, [PrismaService]],
  ] as const)("emits injectable runtime tokens for %s", (provider, expected) => {
    const actual = Reflect.getMetadata("design:paramtypes", provider) as unknown[] | undefined;
    expect(actual?.slice(0, expected.length)).toEqual(expected);
    expect(actual?.slice(0, expected.length)).not.toContain(Function);
    expect(actual?.slice(0, expected.length)).not.toContain(Object);
  });
});

const describeProductionBootstrap = databaseUrl && redisUrl ? describe : describe.skip;

describeProductionBootstrap("production AppModule bootstrap", () => {
  let app: INestApplicationContext | undefined;
  const originalEnvironment = new Map<string, string | undefined>();
  const environment = {
    DATABASE_URL: databaseUrl!,
    REDIS_URL: redisUrl!,
    NODE_ENV: "production",
    API_PORT: "0",
    JWT_SECRET: `bootstrap-test-${"x".repeat(64)}`,
    AI_PROVIDER_ENABLED: "false",
    BROWSER_EXECUTION_ENABLED: "false",
    REGISTRATION_MUTATION_ENABLED: "false",
    PLACEMENT_MUTATION_ENABLED: "false",
    LEGACY_EXECUTOR_ENABLED: "false",
    VNEXT_SHADOW_ENABLED: "false",
    VNEXT_LIVE_COHORT_ENABLED: "false",
    NEW_PLATFORM_PIPELINE: "false",
    NEW_ADAPTER_RESOLVER: "false",
    NEW_PLATFORM_UI: "false",
    PLATFORM_CANARY_EXECUTION: "false",
    PLATFORM_PRODUCTION_CANARY: "false",
    AUTHENTICATED_READONLY_DISCOVERY: "false",
    AI_EVIDENCE_ACQUISITION_ENABLED: "false",
    AI_ADAPTER_AUTO_PROMOTION: "false",
    CMS_PROBE_SCHEDULER_RUN_ON_START: "false",
    SITE_CHECK_SCHEDULER_RUN_ON_START: "false",
  } as const;

  beforeAll(async () => {
    for (const [name, value] of Object.entries(environment)) {
      originalEnvironment.set(name, process.env[name]);
      process.env[name] = value;
    }
    app = await NestFactory.createApplicationContext(AppModule, {
      abortOnError: false,
      logger: false,
    });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    for (const [name, value] of originalEnvironment) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("resolves the canonical budget ledger through the real PrismaService token", () => {
    const ledger = app?.get(PrismaBudgetLedger);
    const prisma = app?.get(PrismaService);
    expect(ledger).toBeDefined();
    expect(prisma).toBeDefined();
    expect(Reflect.get(ledger!, "prisma")).toBe(prisma);
  });

  it("resolves the remaining canonical VNext persistence providers", () => {
    expect(app?.get(PrismaMutationAdmission)).toBeInstanceOf(PrismaMutationAdmission);
    expect(app?.get(PrismaPlacementFulfillmentRepository)).toBeInstanceOf(PrismaPlacementFulfillmentRepository);
    expect(app?.get(PlatformFulfillmentPublicVerificationAuthority)).toBeInstanceOf(PlatformFulfillmentPublicVerificationAuthority);
  });

  it("round-trips the canonical opaque fulfillment envelope through real Redis", async () => {
    const queues = new QueueService({ get: () => redisUrl } as never, {} as never);
    try {
      const workRef = "bootstrap_goal_v1_work";
      const job = await queues.addFulfillmentWorkJob(workRef);
      expect(job.name).toBe("placement-fulfillment");
      expect(job.data).toEqual({ workRef });
      expect(Object.keys(job.data)).toEqual(["workRef"]);
      await job.remove();
    } finally {
      await queues.onModuleDestroy();
    }
  });
});
