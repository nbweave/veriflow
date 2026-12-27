import { BadRequestException, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { enrichmentHash, sanitizeReadonlyEnrichment, type ReadonlyEnrichment } from "./platform-ai-draft-quality";

@Injectable()
export class PlatformAiEnrichmentService {
  constructor(private readonly prisma: PrismaService) {}

  // Caller supplies an already anonymous, read-only observation. This service
  // intentionally has no Playwright, credentials, queue or account dependency.
  async attach(draftId: string, input: Partial<ReadonlyEnrichment>) {
    const draft = await this.prisma.adapterDraft.findUnique({ where: { id: draftId }, include: { site: { select: { domain: true } } } });
    if (!draft) throw new BadRequestException("draft_not_found");
    const enrichment = sanitizeReadonlyEnrichment(input, draft.site.domain);
    return this.prisma.adapterDraft.update({ where: { id: draftId }, data: { enrichment: enrichment as unknown as Prisma.InputJsonValue, enrichmentHash: enrichmentHash(enrichment) } });
  }
}
