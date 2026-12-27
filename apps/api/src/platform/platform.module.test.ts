import { MODULE_METADATA } from "@nestjs/common/constants";
import { describe, expect, it } from "vitest";
import { PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import { PlatformModule } from "./platform.module";
import { AppModule } from "../app.module";
import { PlatformTerminalEvidenceAuthorityMaterializer } from "./platform-terminal-evidence-authority-materializer.service";
import { PlatformAuthorityAwareStateMaterializer } from "./platform-authority-aware-state-materializer.service";
import { PlatformAccountCredentialBindingService } from "./platform-account-credential-binding.service";
import { PlatformRegistrationBoundaryPlanner } from "./platform-registration-boundary-planner.service";
import { PlatformRunService } from "./platform-run.service";
import { PlatformRegistrationResourceAllocatorService } from "./platform-registration-resource-allocator.service";
import { PlatformAgentStructuredOutputProvider } from "./platform-agent-runtime-adapters";
import { PLATFORM_MODEL_PORT } from "./platform-model-port";
import { PrismaBudgetLedger } from "./platform-budget-ledger";
import { WorkerModule } from "../worker/worker.module";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { PlatformPlacementFulfillmentWorkerController } from "./platform-placement-fulfillment-worker.controller";
import { PlatformSiteEvidencePackageService } from "./platform-site-evidence-package.service";
import { PlatformCanaryService } from "./platform-canary.service";

describe("PlatformModule qualification dependencies", () => {
  it("registers the aggregation dependency required by accepted-evidence materialization", () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PlatformModule) as unknown[];
    expect(providers).toContain(PlatformAcceptedEvidenceMaterializerService);
    expect(providers).toContain(PlatformEvidenceAggregationService);
    expect(providers).toContain(PlatformSiteEvidencePackageService);
  });

  it("owns all platform providers in PlatformModule instead of the root module", () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PlatformModule) as unknown[];
    const rootProviders = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) as unknown[];
    expect(providers).toContain(PlatformTerminalEvidenceAuthorityMaterializer);
    expect(providers).toContain(PlatformAuthorityAwareStateMaterializer);
    expect(providers).toContain(PlatformAccountCredentialBindingService);
    expect(providers).toContain(PlatformRegistrationBoundaryPlanner);
    expect(providers).toContain(PlatformRegistrationResourceAllocatorService);
    expect(rootProviders).toEqual([]);
  });

  it("registers every critical singleton class token exactly once", () => {
    const providers = [
      ...(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) as unknown[]),
      ...(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PlatformModule) as unknown[])
    ];
    for (const token of [PlatformRunService, PlatformTerminalEvidenceAuthorityMaterializer, PlatformRegistrationResourceAllocatorService, PlatformAgentStructuredOutputProvider, PrismaBudgetLedger, PrismaPlacementFulfillmentRepository]) {
      expect(providers.filter((provider) => provider === token || typeof provider === "object" && provider !== null && "provide" in provider && provider.provide === token)).toHaveLength(1);
    }
  });

  it("aliases one ModelPort implementation without a parallel API browser outbox", () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PlatformModule) as Array<any>;
    expect(providers).toContainEqual({ provide: PLATFORM_MODEL_PORT, useExisting: PlatformAgentStructuredOutputProvider });
    expect(providers.filter((provider) => provider?.provide === PLATFORM_MODEL_PORT)).toHaveLength(1);
    expect(providers).toContain(PrismaPlacementFulfillmentRepository);
  });

  it("exposes only the canonical worker-token guarded fulfillment controller through WorkerModule", () => {
    const platformControllers = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, PlatformModule) as unknown[];
    const workerControllers = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, WorkerModule) as unknown[];
    expect(platformControllers).not.toContain(PlatformPlacementFulfillmentWorkerController);
    expect(workerControllers).toContain(PlatformPlacementFulfillmentWorkerController);
  });

  it("does not bootstrap or export the retired fixture canary runtime", () => {
    const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PlatformModule) as unknown[];
    const exports = Reflect.getMetadata(MODULE_METADATA.EXPORTS, PlatformModule) as unknown[];
    expect(providers).not.toContain(PlatformCanaryService);
    expect(exports).not.toContain(PlatformCanaryService);
  });
});
