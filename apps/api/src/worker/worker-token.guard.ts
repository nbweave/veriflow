import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request } from "express";

@Injectable()
export class WorkerTokenGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const expected = this.config.get<string>("WORKER_CALLBACK_TOKEN");
    const actual = request.headers["x-worker-token"];
    if (!expected || actual !== expected) {
      throw new UnauthorizedException("Invalid worker token");
    }
    return true;
  }
}
