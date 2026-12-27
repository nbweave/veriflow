import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { mergeMap, type Observable } from "rxjs";
import type { AuthenticatedUser } from "./authenticated-request";
import { AuditRequestContext } from "./audit-request-context";
import { AuditService } from "./audit.service";

interface AuditedRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
  user?: AuthenticatedUser;
}

@Injectable()
export class MutationAuditInterceptor implements NestInterceptor {
  constructor(
    private readonly audit: AuditService,
    private readonly context: AuditRequestContext
  ) {}

  intercept(executionContext: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = executionContext.switchToHttp().getRequest<AuditedRequest>();
    return next.handle().pipe(mergeMap(async (result) => {
      await this.writeFallbackAudit(request, result);
      return result;
    }));
  }

  private async writeFallbackAudit(request: AuditedRequest, result: unknown) {
    const method = request.method?.toUpperCase();
    if (!isAuditableOperatorMutation(method, request.user) || this.context.wasWritten()) return;

    const path = (request.originalUrl ?? request.url ?? "unknown").split("?")[0];
    await this.audit.write({
      userId: request.user?.sub,
      action: `operator.${method!.toLowerCase()}`,
      entity: "http_request",
      entityId: readResultId(result),
      metadata: { method, path }
    });
  }
}

export function isAuditableOperatorMutation(method: string | undefined, user: AuthenticatedUser | undefined) {
  return Boolean(user?.sub && method && !["GET", "HEAD", "OPTIONS"].includes(method));
}

function readResultId(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const id = (result as { id?: unknown }).id;
  return typeof id === "string" ? id : undefined;
}
