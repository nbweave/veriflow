import { createReadStream } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename } from "node:path";
import { Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { defaultArtifactRoot, resolveSafeArtifactPath } from "../artifacts/artifact-paths";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class ErrorsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService
  ) {}

  list(projectId?: string) {
    return this.prisma.errorRecord.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      include: { project: true, site: true, job: true }
    });
  }

  async getArtifact(id: string, kind: "screenshot" | "trace" | "log") {
    const error = await this.prisma.errorRecord.findUnique({ where: { id } });
    if (!error) throw new NotFoundException("Error record not found");

    const storedPath = artifactPathForKind(error, kind);
    if (!storedPath) throw new NotFoundException("Artifact path is missing");

    const artifactRoot = this.config.get<string>("WORKER_ARTIFACTS_DIR", defaultArtifactRoot());
    const resolved = resolveSafeArtifactPath(storedPath, artifactRoot);
    if (!resolved.safe) {
      throw new NotFoundException("Artifact path is outside artifact root");
    }
    const filePath = resolved.filePath;

    try {
      await access(filePath);
    } catch {
      throw new NotFoundException("Artifact file not found");
    }
    const fileStat = await stat(filePath);
    if (!fileStat.isFile()) throw new NotFoundException("Artifact is not a file");

    return {
      fileName: basename(filePath),
      filePath,
      stream: createReadStream(filePath)
    };
  }
}

function artifactPathForKind(error: { screenshotPath: string | null; tracePath: string | null; logPath: string | null }, kind: "screenshot" | "trace" | "log") {
  if (kind === "screenshot") return error.screenshotPath;
  if (kind === "trace") return error.tracePath;
  return error.logPath;
}
