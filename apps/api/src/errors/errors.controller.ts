import { BadRequestException, Controller, Get, Param, Query, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { RolesGuard } from "../common/roles.guard";
import { ErrorsService } from "./errors.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("errors")
export class ErrorsController {
  constructor(private readonly errors: ErrorsService) {}

  @Get()
  list(@Query("projectId") projectId?: string) {
    return this.errors.list(projectId);
  }

  @Get(":id/artifacts/:kind")
  async artifact(@Param("id") id: string, @Param("kind") kind: string, @Res() response: Response) {
    if (!isArtifactKind(kind)) throw new BadRequestException("Unsupported artifact kind");

    const artifact = await this.errors.getArtifact(id, kind);
    response.setHeader("content-disposition", `inline; filename="${artifact.fileName}"`);
    response.setHeader("content-type", contentTypeForArtifact(kind, artifact.fileName));
    artifact.stream.pipe(response);
  }
}

type ArtifactKind = "screenshot" | "trace" | "log";

function isArtifactKind(kind: string): kind is ArtifactKind {
  return kind === "screenshot" || kind === "trace" || kind === "log";
}

function contentTypeForArtifact(kind: ArtifactKind, fileName: string) {
  if (kind === "screenshot" && fileName.endsWith(".png")) return "image/png";
  if (kind === "trace") return "application/zip";
  if (kind === "log") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}
