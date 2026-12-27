import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformFlagsService } from "./platform-flags";
import { PlatformRunsController } from "./platform-runs.controller";
import { PlatformRunService } from "./platform-run.service";
import { IntakeFingerprintShadowService } from "./intake-fingerprint-shadow";
import { AdapterResolverService } from "./platform-resolver";
import { ProductionCleanLoginRunner } from "./production-clean-login-runner";
import { PlatformAiAdapterFactory } from "./platform-ai-adapter-factory";
import { PlatformAiController } from "./platform-ai.controller";
import { PlatformAiDraftReviewService } from "./platform-ai-draft-review.service";
import { PlatformAiEnrichmentService } from "./platform-ai-enrichment.service";
import { PlatformAiLocalSandboxService } from "./platform-ai-local-sandbox.service";
import { PlatformAnonymousEnrichmentService } from "./platform-anonymous-enrichment.service";
import { PlatformAiProviderDiagnosticsService } from "./platform-ai-provider-diagnostics.service";
import { HarnessSyntheticSyntheticSandboxService } from "./harness-synthetic-sandbox.service";
import { PlatformAiGeneralizedSandboxService } from "./platform-ai-generalized-sandbox.service";
import { PlatformAdapterFactoryService } from "./platform-adapter-factory.service";
import { SiteLaboratoryCandidateLifecycleService } from "./site-laboratory-candidate-lifecycle.service";
import { PlatformAdapterFactoryController } from "./platform-adapter-factory.controller";
import { PlatformAnonymousBrowserObservationService } from "./platform-anonymous-browser-observation.service";
import { PlatformProductionReadinessService } from "./platform-production-readiness.service";
import { PlatformFirstLiveCandidateService } from "./platform-first-live-candidate.service";
import { PlatformContractCompletionService } from "./platform-contract-completion.service";
import { PlatformAuthenticatedReadonlyDiscoveryService } from "./platform-authenticated-readonly-discovery.service";
import { PlatformAuthenticatedReadonlyDiscoveryRuntimeService } from "./platform-authenticated-readonly-discovery-runtime.service";
import { PlatformAnonymousLoginFormObservationService } from "./platform-anonymous-login-form-observation.service";
import { PlatformAnonymousLoginFormObservationExecutor } from "./platform-anonymous-login-form-observation-executor.service";
import { PlatformDiscoveryFactoryService } from "./platform-discovery-factory.service";
import { PlatformDiscoveryFactoryPilotService } from "./platform-discovery-factory-pilot.service";
import { PlatformLoginEvidenceExpansionService } from "./platform-login-evidence-expansion.service";
import { PlatformLoginMutationReviewService } from "./platform-login-mutation-review.service";
import { PlatformResearchBatchService } from "./platform-research-batch.service";
import { PlatformAcceptedEvidenceManifestService, PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { PlatformEvidenceQualificationService } from "./platform-evidence-qualification.service";
import { PlatformSiteEvidencePackageService } from "./platform-site-evidence-package.service";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import { PlatformTerminalReadonlyObservationArtifactService } from "./platform-terminal-readonly-observation-artifact.service";
import { PlatformAgentStructuredOutputProvider } from "./platform-agent-runtime-adapters";
import { PlatformAiAdapterCandidateService } from "./platform-ai-adapter-candidate.service";
import { PlatformAgentValidationDispositionService } from "./platform-agent-validation-disposition";
import { PlatformConveyorController } from "./platform-conveyor.controller";
import { PlatformConveyorRepository, PlatformConveyorService } from "./platform-conveyor.service";
import { DomainJourneyService } from "./platform-domain-journey.service";
import { QueueService } from "../common/queue.service";
import { WorkerRuntimeReadinessService } from "../common/worker-runtime-readiness.service";
import { PlatformSiteIntelligence } from "./platform-site-intelligence";
import { PlatformTerminalEvidenceAuthorityMaterializer } from "./platform-terminal-evidence-authority-materializer.service";
import { PlatformAuthorityAwareStateMaterializer } from "./platform-authority-aware-state-materializer.service";
import { PlatformAccountCredentialBindingService } from "./platform-account-credential-binding.service";
import { PlatformRegistrationBoundaryPlanner } from "./platform-registration-boundary-planner.service";
import { PlatformRegistrationAccountMailboxBindingService } from "./platform-registration-account-mailbox-binding.service";
import { PlatformRegistrationMailboxAllocationService } from "./platform-registration-mailbox-allocation.service";
import { PlatformRegistrationResourceAllocatorService } from "./platform-registration-resource-allocator.service";
import { PlatformMailboxHealthService } from "./platform-mailbox-health.service";
import { PlatformRegistrationMailboxLeaseRecoveryService } from "./platform-registration-mailbox-lease-recovery.service";
import { PlatformRegistrationFieldValueProvisioningService } from "./platform-registration-field-value-provisioning.service";
import { PlatformRegistrationPreSubmitPreparationService } from "./platform-registration-pre-submit-preparation.service";
import { PlatformRegistrationCaptchaCapabilityBindingService } from "./platform-registration-captcha-capability-binding.service";
import { PlatformRegistrationReadinessOrchestratorService } from "./platform-registration-readiness-orchestrator.service";
import { PlatformRegistrationCaptchaSolverReadinessService } from "./platform-registration-captcha-solver-readiness.service";
import { PlatformRegistrationMailReservationService, PRODUCTION_REGISTRATION_MAIL_BROKER } from "./platform-registration-mail-reservation.service";
import { PlatformRegistrationBrowserRuntimeService } from "./platform-registration-browser-runtime.service";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";
import { ProductionMailBroker } from "./production-mail-broker";
import { PrismaBudgetLedger } from "./platform-budget-ledger";
import { PrismaMutationAdmission } from "./platform-mutation-admission";
import { PLATFORM_MODEL_PORT } from "./platform-model-port";
import { PlatformFulfillmentMutationAuthority, PlatformFulfillmentPublicVerificationAuthority, PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { PlatformPlacementFulfillmentRecoveryService } from "./platform-placement-fulfillment-recovery.service";
import { PlatformFulfillmentPlanningService } from "./platform-fulfillment-planning.service";
import { PlatformFulfillmentRegistrationResourceService } from "./platform-fulfillment-registration-resource.service";
import { PlatformFulfillmentEmailVerificationService } from "./platform-fulfillment-email-verification.service";
import { PlatformVNextAdapterRegistryController } from "./platform-vnext-adapter-registry.controller";
import { PlatformVNextAdapterRegistryService } from "./platform-vnext-adapter-registry.service";
import { PlatformTypedApiCapabilityService } from "./platform-typed-api-capability.service";
import { SiteLaboratoryController } from "./site-laboratory.controller";
import { SiteLaboratoryService } from "./site-laboratory.service";

const registrationExports = [
  PlatformTerminalEvidenceAuthorityMaterializer,
  PlatformAuthorityAwareStateMaterializer,
  PlatformAccountCredentialBindingService,
  PlatformRegistrationBoundaryPlanner,
  PlatformRegistrationAccountMailboxBindingService,
  PlatformRegistrationMailboxAllocationService,
  PlatformRegistrationResourceAllocatorService,
  PlatformRegistrationMailboxLeaseRecoveryService,
  PlatformRegistrationFieldValueProvisioningService,
  PlatformRegistrationPreSubmitPreparationService,
  PlatformRegistrationCaptchaCapabilityBindingService,
  PlatformRegistrationReadinessOrchestratorService,
  PlatformRegistrationCaptchaSolverReadinessService,
  PlatformRegistrationBrowserRuntimeService,
  ProductionImapActivationBackend,
  PlatformRegistrationMailReservationService
];

const registrationProviders = [
  PlatformMailboxHealthService,
  ...registrationExports,
  {
    provide: PRODUCTION_REGISTRATION_MAIL_BROKER,
    useFactory: (backend: ProductionImapActivationBackend, prisma: PrismaService) => new ProductionMailBroker(backend, async (siteId) => {
      const site = await prisma.site.findUnique({ where: { id: siteId }, select: { domain: true } });
      return site ? [site.domain.toLowerCase()] : [];
    }),
    inject: [ProductionImapActivationBackend, PrismaService]
  }
];

const platformProviders = [
  PlatformFlagsService,
  PlatformRunService,
  IntakeFingerprintShadowService,
  AdapterResolverService,
  ProductionCleanLoginRunner,
  PlatformAiAdapterFactory,
  PlatformEvidenceAggregationService,
  PlatformEvidenceQualificationService,
  PlatformSiteEvidencePackageService,
  PlatformAcceptedEvidenceManifestService,
  PlatformAcceptedEvidenceMaterializerService,
  PlatformTerminalReadonlyObservationArtifactService,
  PlatformAiDraftReviewService,
  PlatformAiEnrichmentService,
  PlatformAiLocalSandboxService,
  PlatformAnonymousEnrichmentService,
  PlatformSiteIntelligence,
  PlatformAiProviderDiagnosticsService,
  HarnessSyntheticSyntheticSandboxService,
  PlatformAiGeneralizedSandboxService,
  PlatformAnonymousBrowserObservationService,
  PlatformProductionReadinessService,
  PlatformFirstLiveCandidateService,
  PlatformContractCompletionService,
  PlatformAuthenticatedReadonlyDiscoveryService,
  PlatformAuthenticatedReadonlyDiscoveryRuntimeService,
  PlatformAnonymousLoginFormObservationService,
  PlatformAnonymousLoginFormObservationExecutor,
  PlatformLoginMutationReviewService,
  PlatformDiscoveryFactoryService,
  PlatformDiscoveryFactoryPilotService,
  PlatformLoginEvidenceExpansionService,
  PlatformAdapterFactoryService,
  PlatformResearchBatchService,
  PlatformAgentValidationDispositionService,
  PlatformAgentStructuredOutputProvider,
  PlatformAiAdapterCandidateService,
  PlatformTypedApiCapabilityService,
  PlatformConveyorRepository,
  DomainJourneyService,
  PrismaBudgetLedger,
  PrismaMutationAdmission,
  PrismaPlacementFulfillmentRepository,
  PlatformFulfillmentMutationAuthority,
  PlatformFulfillmentPublicVerificationAuthority,
  PlatformPlacementFulfillmentRecoveryService,
  PlatformFulfillmentPlanningService,
  PlatformFulfillmentRegistrationResourceService,
  PlatformFulfillmentEmailVerificationService,
  PlatformVNextAdapterRegistryService,
  SiteLaboratoryCandidateLifecycleService,
  SiteLaboratoryService,
  ...registrationProviders,
  {
    provide: PLATFORM_MODEL_PORT,
    useExisting: PlatformAgentStructuredOutputProvider
  },
  {
    provide: PlatformConveyorService,
    useFactory: (repository: PlatformConveyorRepository, runs: PlatformRunService, queue: QueueService, flags: PlatformFlagsService, resolver: AdapterResolverService, fulfillments: PrismaPlacementFulfillmentRepository, workerRuntime: WorkerRuntimeReadinessService, config: ConfigService) => new PlatformConveyorService(repository, runs, queue, flags, resolver, fulfillments, workerRuntime, config),
    inject: [PlatformConveyorRepository, PlatformRunService, QueueService, PlatformFlagsService, AdapterResolverService, PrismaPlacementFulfillmentRepository, WorkerRuntimeReadinessService, ConfigService]
  }
];

@Module({
  controllers: [PlatformRunsController, PlatformAiController, PlatformAdapterFactoryController, PlatformConveyorController, PlatformVNextAdapterRegistryController, SiteLaboratoryController],
  providers: [...platformProviders],
  exports: [
    PlatformFlagsService,
    PlatformRunService,
    IntakeFingerprintShadowService,
    AdapterResolverService,
    ProductionCleanLoginRunner,
    PlatformAiAdapterFactory,
    PlatformEvidenceAggregationService,
    PlatformEvidenceQualificationService,
    PlatformSiteEvidencePackageService,
    PlatformAcceptedEvidenceManifestService,
    PlatformAcceptedEvidenceMaterializerService,
    PlatformTerminalReadonlyObservationArtifactService,
    PlatformAiDraftReviewService,
    PlatformAiEnrichmentService,
    PlatformAiLocalSandboxService,
    PlatformAnonymousEnrichmentService,
    PlatformSiteIntelligence,
    PlatformAiProviderDiagnosticsService,
    HarnessSyntheticSyntheticSandboxService,
    PlatformAiGeneralizedSandboxService,
    PlatformAnonymousBrowserObservationService,
    PlatformFirstLiveCandidateService,
    PlatformContractCompletionService,
    PlatformAuthenticatedReadonlyDiscoveryService,
    PlatformAnonymousLoginFormObservationService,
    PlatformAnonymousLoginFormObservationExecutor,
    PlatformLoginMutationReviewService,
    PlatformDiscoveryFactoryService,
    PlatformDiscoveryFactoryPilotService,
    PlatformLoginEvidenceExpansionService,
    PlatformAdapterFactoryService,
    PlatformResearchBatchService,
    PlatformAgentValidationDispositionService,
    PlatformAiAdapterCandidateService,
    PlatformTypedApiCapabilityService,
    PlatformConveyorService,
    DomainJourneyService,
    PrismaBudgetLedger,
    PrismaMutationAdmission,
    PrismaPlacementFulfillmentRepository,
    PlatformFulfillmentMutationAuthority,
    PlatformFulfillmentPublicVerificationAuthority,
    PlatformPlacementFulfillmentRecoveryService,
    PlatformFulfillmentPlanningService,
    PlatformFulfillmentRegistrationResourceService,
    PlatformFulfillmentEmailVerificationService,
    PlatformVNextAdapterRegistryService,
    SiteLaboratoryCandidateLifecycleService,
    PLATFORM_MODEL_PORT,
    ...registrationExports
  ]
})
export class PlatformModule {}
