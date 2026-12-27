import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { buildScalingPolicy, resolveQueueAdmission, type QueueAdmissionDecision, type ScalingPolicy } from "./scaling-policy";

@Injectable()
export class ScalingService {
  constructor(private readonly config: ConfigService) {}

  getPolicy(): ScalingPolicy {
    return buildScalingPolicy((key) => this.config.get<string>(key));
  }

  resolveQueueAdmission(input: { waitingJobs: number; activeJobs: number; plannedJobs: number }): QueueAdmissionDecision {
    return resolveQueueAdmission({
      policy: this.getPolicy(),
      waitingJobs: input.waitingJobs,
      activeJobs: input.activeJobs,
      plannedJobs: input.plannedJobs
    });
  }
}
