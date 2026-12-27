import { Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { mkdir, unlink } from "node:fs/promises";
import { relative, resolve, sep, join } from "node:path";
import { PlacementReadService } from "../placements/placement-read.service";
import { PrismaService } from "../prisma/prisma.service";
import { isInternalHarnessSite } from "../sites/internal-sites";
import { isExactPlacementAcceptedForPolicy } from "../sites/site-public-evidence";
import { buildProjectReportWorkbook } from "./report-workbook";
import { reserveReportPath } from "./report-file";

@Injectable()
export class ReportsService {
  private readonly reportsDir: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly placementReads: PlacementReadService,
    config: ConfigService
  ) {
    this.reportsDir = config.get<string>("REPORTS_DIR", join(process.cwd(), "../../reports"));
  }

  list(includeSmoke = false) {
    return this.prisma.report.findMany({
      where: buildReportWhere(includeSmoke),
      orderBy: { createdAt: "desc" },
      include: { project: true, user: { select: { id: true, email: true } } }
    });
  }

  async createProjectReport(projectId: string, userId?: string) {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      include: {
        errors: { include: { site: true } },
      }
    });
    if (!project) throw new NotFoundException("Project not found");

    const [placementRows, canonicalErrors] = await Promise.all([
      this.placementReads.list(projectId),
      this.placementReads.canonicalFailures(projectId),
    ]);

    await mkdir(this.reportsDir, { recursive: true });
    const safeNumber = project.number.replace(/[^a-zA-Z0-9_-]+/g, "_");
    const reportStem = `project-${safeNumber}-${Date.now()}`;
    const placements = placementRows.filter((placement) =>
      !isInternalHarnessSite(placement.site)
      && isExactPlacementAcceptedForPolicy(project.placementPolicy, placement),
    );
    const errors = [
      ...project.errors.filter((error) => !error.site || !isInternalHarnessSite(error.site)),
      ...canonicalErrors.filter((error) => !error.site || !isInternalHarnessSite(error.site)),
    ].sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());

    const { workbook, summary } = buildProjectReportWorkbook({
      number: project.number,
      targetUrl: project.targetUrl,
      requiredLinks: project.requiredLinks,
      placements: placements.map((placement) => ({
        ...placement,
        targetUrl: placement.targetLink?.url ?? project.targetUrl,
        anchor: placement.anchor ?? placement.targetLink?.anchor
      })),
      errors
    });
    const filePath = await reserveReportPath(this.reportsDir, reportStem);
    try {
      await workbook.xlsx.writeFile(filePath);
    } catch (error) {
      await unlink(filePath).catch(() => {});
      throw error;
    }

    return this.prisma.report.create({
      data: {
        projectId,
        createdBy: userId,
        format: "xlsx",
        filePath,
        summary: summary as unknown as Prisma.InputJsonValue
      }
    });
  }

  async getDownload(id: string) {
    const report = await this.prisma.report.findUnique({ where: { id } });
    if (!report) throw new NotFoundException("Report not found");
    return { ...report, filePath: assertReportPathInsideDir(report.filePath, this.reportsDir) };
  }
}

export function assertReportPathInsideDir(filePath: string, reportsDir: string) {
  const resolvedDir = resolve(reportsDir);
  const resolvedFile = resolve(filePath);
  const relation = relative(resolvedDir, resolvedFile);
  if (relation.startsWith("..") || relation === ".." || relation.includes(`..${sep}`) || resolve(relation) === relation) {
    throw new NotFoundException("Report file not found");
  }
  return resolvedFile;
}

export function buildReportWhere(includeSmoke = false): Prisma.ReportWhereInput {
  if (includeSmoke) return {};
  return {
    NOT: {
      project: {
        jobs: {
          some: {
            selectionReason: {
              startsWith: "scenario_smoke:"
            }
          }
        }
      }
    }
  };
}
