import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditRequestContext } from "./audit-request-context";

@Injectable()
export class AuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: AuditRequestContext
  ) {}

  async write(input: {
    userId?: string;
    action: string;
    entity?: string;
    entityId?: string;
    metadata?: Record<string, unknown>;
  }) {
    await this.prisma.auditEvent.create({
      data: {
        userId: input.userId,
        action: input.action,
        entity: input.entity,
        entityId: input.entityId,
        metadata: (input.metadata ?? {}) as Prisma.InputJsonValue
      }
    });
    this.context.markWritten();
  }
}
