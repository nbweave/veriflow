import { NotFoundException } from "@nestjs/common";
import { Prisma, ProjectStatus } from "@prisma/client";
import { lockProjectLifecycle, lockProjectNumberCreation } from "../projects/project-lifecycle-lock";
import { SPRINT500_SYSTEM_PROJECT_NUMBER } from "../projects/project-number";

export const SPRINT500_PROJECT_NUMBER = SPRINT500_SYSTEM_PROJECT_NUMBER;
export const SPRINT500_TARGET_URL = "https://example.test/brand/";

export interface Sprint500ProjectRef {
  id: string;
  targetUrl: string;
  status: ProjectStatus;
}

export async function ensureSprint500ProjectTx(tx: Prisma.TransactionClient): Promise<Sprint500ProjectRef> {
  await lockProjectNumberCreation(tx, SPRINT500_PROJECT_NUMBER);
  const existing = await tx.project.findUnique({
    where: { number: SPRINT500_PROJECT_NUMBER },
    select: { id: true }
  });
  if (!existing) {
    const created = await tx.project.create({
      data: {
        number: SPRINT500_PROJECT_NUMBER,
        targetUrl: SPRINT500_TARGET_URL,
        requiredLinks: 500,
        status: ProjectStatus.running,
        notes: "System project for retired Sprint500 compatibility operations."
      },
      select: { id: true, targetUrl: true, status: true }
    });
    await lockProjectLifecycle(tx, created.id);
    return created;
  }

  await lockProjectLifecycle(tx, existing.id);
  const current = await tx.project.findUnique({
    where: { id: existing.id },
    select: { id: true, targetUrl: true, status: true }
  });
  if (!current) throw new NotFoundException("Sprint500 project not found after lifecycle lock");
  return current;
}
