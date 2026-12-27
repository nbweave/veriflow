import { Module } from "@nestjs/common";
import { ArtifactRetentionService } from "./artifact-retention.service";

@Module({
  providers: [ArtifactRetentionService],
  exports: [ArtifactRetentionService]
})
export class ArtifactsModule {}
