import { Prisma } from "@prisma/client";

export async function lockProjectLifecycle(tx: Prisma.TransactionClient, projectId: string) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-status:${projectId}`}))`);
}

export async function lockProjectNumberCreation(tx: Prisma.TransactionClient, projectNumber: string) {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`project-number:${projectNumber}`}))`);
}
