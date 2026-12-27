import { BadRequestException, Body, Controller, Get, Param, Post, Query, UseGuards } from "@nestjs/common";
import { WorkerTokenGuard } from "./worker-token.guard";
import {
  Sprint500PlacementService,
  type Sprint500PlacementOpportunityCandidatesDto,
  type Sprint500PlacementOpportunityStateDto,
  type Sprint500PersistPlacementOpportunityResultDto,
  type Sprint500ReservePlacementProxiesDto
} from "./sprint500-placement.service";
import {
  Sprint500RegistrationService,
  type Sprint500EmailPreflightResultDto,
  type Sprint500RegistrationMapBackfillResultDto,
  type Sprint500RegistrationMapBackfillStateDto,
  type Sprint500ReserveProxiesDto
} from "./sprint500-registration.service";
import { PlatformConveyorService } from "../platform/platform-conveyor.service";
import { PlatformAdapterFactoryService } from "../platform/platform-adapter-factory.service";
import { SiteLaboratoryCandidateLifecycleService } from "../platform/site-laboratory-candidate-lifecycle.service";

@UseGuards(WorkerTokenGuard)
@Controller("worker")
export class WorkerController {
  constructor(
    private readonly sprint500Registration: Sprint500RegistrationService,
    private readonly sprint500Placement: Sprint500PlacementService,
    private readonly placementConveyors: PlatformConveyorService,
    private readonly adapterFactory: PlatformAdapterFactoryService,
    private readonly siteLaboratoryCandidates: SiteLaboratoryCandidateLifecycleService,
  ) {}

  @Post("sprint500/registration-map-backfill-candidates")
  sprint500RegistrationMapBackfillCandidatesByDomains(
    @Body() body: {
      limit: number;
      domains?: string[];
      includeTesting?: boolean;
      forceSelected?: boolean;
      retryTechnicalOnly?: boolean;
    }
  ) {
    return this.sprint500Registration.fetchRegistrationMapBackfillCandidates(body);
  }

  @Post("sprint500/registration-map-backfill-state")
  sprint500RegistrationMapBackfillState(@Body() body: Sprint500RegistrationMapBackfillStateDto) {
    return this.sprint500Registration.markRegistrationMapBackfillBatchState(body);
  }

  @Post("sprint500/registration-proxies/reserve")
  reserveSprint500RegistrationProxies(@Body() body: Sprint500ReserveProxiesDto) {
    if (body.purpose !== "scan_fallback") {
      throw new BadRequestException("SPRINT500_REGISTRATION_MUTATION_RETIRED");
    }
    return this.sprint500Registration.reserveActiveProxies(body);
  }

  @Post("sprint500/registration-map-backfill-results")
  sprint500RegistrationMapBackfillResult(@Body() body: Sprint500RegistrationMapBackfillResultDto) {
    return this.sprint500Registration.persistRegistrationMapBackfillResult(body);
  }

  @Get("sprint500/email-preflight-candidates")
  sprint500EmailPreflightCandidates(
    @Query("limit") limit: string,
    @Query("provider") provider?: string
  ) {
    return this.sprint500Registration.fetchEmailPreflightCandidates({ limit: Number(limit), provider });
  }

  @Post("sprint500/email-preflight-results")
  sprint500EmailPreflightResult(@Body() body: Sprint500EmailPreflightResultDto) {
    return this.sprint500Registration.persistEmailPreflightResult(body);
  }

  @Post("sprint500/placement-opportunity-candidates")
  sprint500PlacementOpportunityCandidates(@Body() body: Sprint500PlacementOpportunityCandidatesDto) {
    return this.sprint500Placement.fetchPlacementOpportunityCandidates(body);
  }

  @Post("sprint500/placement-opportunity-state")
  sprint500PlacementOpportunityState(@Body() body: Sprint500PlacementOpportunityStateDto) {
    return this.sprint500Placement.markPlacementOpportunityBatchState(body);
  }

  @Post("sprint500/placement-opportunity-results")
  sprint500PlacementOpportunityResult(@Body() body: Sprint500PersistPlacementOpportunityResultDto) {
    return this.sprint500Placement.persistPlacementOpportunityResult(body);
  }

  @Post("sprint500/placement-proxies/reserve")
  reserveSprint500PlacementProxies(@Body() body: Sprint500ReservePlacementProxiesDto) {
    if (body.purpose !== "placement_scan") {
      throw new BadRequestException("SPRINT500_PLACEMENT_MUTATION_RETIRED");
    }
    return this.sprint500Placement.reserveActiveProxies(body);
  }

  @Post("placement-conveyors/:id/process-next")
  processPlacementConveyor(@Param("id") id: string, @Body() body: { attemptId: string }) {
    return this.placementConveyors.processNext(id, body.attemptId);
  }

  @Post("adapter-factory/http-batches/:id/process")
  processAdapterFactoryHttpBatch(@Param("id") id: string) {
    return this.siteLaboratoryCandidates.processBatchFromWorker(id);
  }
}
