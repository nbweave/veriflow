import { Injectable } from "@nestjs/common";
import { Prisma, ResourceLeaseKind, ResourceLeaseStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { buildWriterStamp } from "./m1-writer-ownership";
import { ScalingService } from "./scaling.service";

const RESOURCE_LEASE_WRITER = buildWriterStamp("resource-lease-service");

export interface JobLeaseInput {
  projectId: string;
  jobId: string;
  siteId: string;
  proxyEndpointId?: string | null;
  emailAccountId?: string | null;
  reason?: string;
  includeSite?: boolean;
  includeProxy?: boolean;
  includeEmail?: boolean;
}

export interface JobLeaseResource {
  kind: ResourceLeaseKind;
  resourceId: string;
  siteId?: string;
  proxyEndpointId?: string;
  emailAccountId?: string;
}

export class ResourceLeaseUnavailableError extends Error {
  constructor(readonly resource: JobLeaseResource) {
    super(`Resource ${resource.kind}:${resource.resourceId} already has an active lease`);
  }
}

type LeaseTransaction = Pick<Prisma.TransactionClient, "resourceLease">;

@Injectable()
export class ResourceLeaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scaling: ScalingService
  ) {}

  buildJobLeaseResources(input: Pick<JobLeaseInput, "siteId" | "proxyEndpointId" | "emailAccountId">): JobLeaseResource[] {
    return buildJobLeaseResources(input);
  }

  async getActiveResourceIds(kind: ResourceLeaseKind) {
    await this.expireStaleLeases();
    const leases = await this.prisma.resourceLease.findMany({
      where: { kind, status: ResourceLeaseStatus.active },
      select: { resourceId: true }
    });
    return new Set(leases.map((lease) => lease.resourceId));
  }

  async acquireJobLeasesTx(tx: LeaseTransaction, input: JobLeaseInput) {
    const resources = buildJobLeaseResources(input);
    if (!resources.length) return [];

    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.scaling.getPolicy().resourceLeaseTtlSeconds * 1000);
    const leases = [];

    for (const resource of resources) {
      await expireStaleResourceLease(tx, resource, now);
      const existing = await tx.resourceLease.findFirst({
        where: {
          kind: resource.kind,
          resourceId: resource.resourceId,
          status: ResourceLeaseStatus.active
        },
        select: { id: true, jobId: true }
      });

      if (existing?.jobId === input.jobId) {
        leases.push(existing);
        continue;
      }
      if (existing) throw new ResourceLeaseUnavailableError(resource);

      try {
        leases.push(
          await tx.resourceLease.create({
            data: {
              kind: resource.kind,
              resourceId: resource.resourceId,
              projectId: input.projectId,
              jobId: input.jobId,
              siteId: resource.siteId,
              proxyEndpointId: resource.proxyEndpointId,
              emailAccountId: resource.emailAccountId,
              reason: input.reason ?? "job_start",
              expiresAt,
              ...RESOURCE_LEASE_WRITER,
            },
            select: { id: true, jobId: true }
          })
        );
      } catch (error) {
        if (isUniqueConstraintError(error)) throw new ResourceLeaseUnavailableError(resource);
        throw error;
      }
    }

    return leases;
  }

  async releaseJobLeasesTx(tx: LeaseTransaction, jobId: string, reason: string) {
    return tx.resourceLease.updateMany({
      where: { jobId, status: ResourceLeaseStatus.active },
      data: {
        status: ResourceLeaseStatus.released,
        releasedAt: new Date(),
        reason,
        ...RESOURCE_LEASE_WRITER,
      }
    });
  }

  async releaseManyJobLeasesTx(tx: LeaseTransaction, jobIds: string[], reason: string) {
    if (!jobIds.length) return { count: 0 };
    return tx.resourceLease.updateMany({
      where: { jobId: { in: jobIds }, status: ResourceLeaseStatus.active },
      data: {
        status: ResourceLeaseStatus.released,
        releasedAt: new Date(),
        reason,
        ...RESOURCE_LEASE_WRITER,
      }
    });
  }

  async expireStaleLeases(now = new Date()) {
    return this.prisma.resourceLease.updateMany({
      where: {
        status: ResourceLeaseStatus.active,
        expiresAt: { lte: now }
      },
      data: {
        status: ResourceLeaseStatus.expired,
        releasedAt: now,
        reason: "lease_ttl_expired",
        ...RESOURCE_LEASE_WRITER,
      }
    });
  }
}

export function buildJobLeaseResources(
  input: Pick<JobLeaseInput, "siteId" | "proxyEndpointId" | "emailAccountId" | "includeSite" | "includeProxy" | "includeEmail">
): JobLeaseResource[] {
  const resources: JobLeaseResource[] = [];

  if (input.includeSite !== false) {
    resources.push({
      kind: ResourceLeaseKind.site,
      resourceId: input.siteId,
      siteId: input.siteId
    });
  }

  if (input.includeProxy !== false && input.proxyEndpointId) {
    resources.push({
      kind: ResourceLeaseKind.proxy,
      resourceId: input.proxyEndpointId,
      proxyEndpointId: input.proxyEndpointId
    });
  }

  if (input.includeEmail !== false && input.emailAccountId) {
    resources.push({
      kind: ResourceLeaseKind.email,
      resourceId: input.emailAccountId,
      emailAccountId: input.emailAccountId
    });
  }

  return resources;
}

async function expireStaleResourceLease(tx: LeaseTransaction, resource: JobLeaseResource, now: Date) {
  await tx.resourceLease.updateMany({
    where: {
      kind: resource.kind,
      resourceId: resource.resourceId,
      status: ResourceLeaseStatus.active,
      expiresAt: { lte: now }
    },
    data: {
      status: ResourceLeaseStatus.expired,
      releasedAt: now,
      reason: "lease_ttl_expired",
      ...RESOURCE_LEASE_WRITER,
    }
  });
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}
