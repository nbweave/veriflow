import { Injectable } from "@nestjs/common";
import { PlacementReadService } from "./placement-read.service";

@Injectable()
export class PlacementsService {
  constructor(private readonly reads: PlacementReadService) {}

  list(projectId?: string, includeSmoke = false) {
    void includeSmoke;
    return this.reads.list(projectId);
  }

  parity(projectId?: string) { return this.reads.parity(projectId); }
}
