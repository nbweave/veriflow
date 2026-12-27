import { Global, Module } from "@nestjs/common";
import { AuditService } from "./audit.service";
import { AuditRequestContext } from "./audit-request-context";
import { MutationAuditInterceptor } from "./mutation-audit.interceptor";
import { QueueService } from "./queue.service";
import { ResourceLeaseService } from "./resource-lease.service";
import { RuntimeThrottleService } from "./runtime-throttle.service";
import { ScalingService } from "./scaling.service";
import { WorkerRuntimeReadinessService } from "./worker-runtime-readiness.service";

@Global()
@Module({
  providers: [AuditRequestContext, AuditService, MutationAuditInterceptor, ScalingService, ResourceLeaseService, RuntimeThrottleService, QueueService, WorkerRuntimeReadinessService],
  exports: [AuditRequestContext, AuditService, MutationAuditInterceptor, ScalingService, ResourceLeaseService, RuntimeThrottleService, QueueService, WorkerRuntimeReadinessService]
})
export class CommonModule {}
