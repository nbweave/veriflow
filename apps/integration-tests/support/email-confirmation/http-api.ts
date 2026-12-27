import { HttpException, Module, ValidationPipe, type ArgumentsHost, type INestApplication } from "../../../api/node_modules/@nestjs/common";
import { BaseExceptionFilter, HttpAdapterHost, NestFactory } from "../../../api/node_modules/@nestjs/core";
import type { NestExpressApplication } from "../../../api/node_modules/@nestjs/platform-express";
import { ConfigService } from "../../../api/node_modules/@nestjs/config";
import { PlatformPlacementFulfillmentWorkerController } from "../../../api/src/platform/platform-placement-fulfillment-worker.controller";
import { PlatformFulfillmentMutationAuthority, PlatformFulfillmentPublicVerificationAuthority, PrismaPlacementFulfillmentRepository } from "../../../api/src/platform/platform-placement-fulfillment-durable";
import { PlatformFulfillmentPlanningService } from "../../../api/src/platform/platform-fulfillment-planning.service";
import { PlatformFulfillmentRegistrationResourceService } from "../../../api/src/platform/platform-fulfillment-registration-resource.service";
import { PlatformFulfillmentEmailVerificationService } from "../../../api/src/platform/platform-fulfillment-email-verification.service";

/** What the API refused, as the server saw it: the route operation, the HTTP status and the exception message (fixed
 * product codes; no request body is ever recorded). Kept in memory for assertions and for the leak scan. */
export type ApiRefusal = Readonly<{ operation: string; status: number; message: string }>;

export type WorkerApi = Readonly<{
  baseUrl: string;
  callbackToken: string;
  refusals(): ReadonlyArray<ApiRefusal>;
  /** Every request the controller received: operation and status only. */
  calls(): ReadonlyArray<Readonly<{ operation: string; status: number }>>;
  close(): Promise<void>;
}>;

/**
 * Hosts the REAL PlatformPlacementFulfillmentWorkerController in a real Nest application on 127.0.0.1, with the
 * production request pipeline that matters for the worker callbacks (apps/api/src/main.ts): JSON body parser with the
 * 2 MB limit, global prefix "api", and the global ValidationPipe({ transform, whitelist, forbidNonWhitelisted })
 * (LEAD DECISIONS D12). WorkerTokenGuard is the real guard, fed a synthetic token through ConfigService, and the
 * worker's real PlacementFulfillmentApiRepository signs its requests with the same synthetic token. Errors are
 * serialised by Nest's own BaseExceptionFilter (HttpException -> status + message, anything else -> 500).
 * Not reproduced: CORS, trust proxy, the audit interceptor and request context, and the rest of AppModule.
 */
export async function startWorkerApi(providers: Readonly<{
  fulfillment: PrismaPlacementFulfillmentRepository;
  authority: PlatformFulfillmentMutationAuthority;
  planning: PlatformFulfillmentPlanningService;
  registrationResources: Pick<PlatformFulfillmentRegistrationResourceService, "bind" | "markSubmitted">;
  emailVerification: Pick<PlatformFulfillmentEmailVerificationService, "wait" | "consume">;
  callbackToken: string;
}>): Promise<WorkerApi> {
  class EmailConfirmationWorkerApiModule {}
  Module({
    controllers: [PlatformPlacementFulfillmentWorkerController],
    providers: [
      { provide: ConfigService, useValue: new ConfigService({ WORKER_CALLBACK_TOKEN: providers.callbackToken }) },
      { provide: PrismaPlacementFulfillmentRepository, useValue: providers.fulfillment },
      { provide: PlatformFulfillmentMutationAuthority, useValue: providers.authority },
      { provide: PlatformFulfillmentPublicVerificationAuthority, useValue: {} },
      { provide: PlatformFulfillmentPlanningService, useValue: providers.planning },
      { provide: PlatformFulfillmentRegistrationResourceService, useValue: providers.registrationResources },
      { provide: PlatformFulfillmentEmailVerificationService, useValue: providers.emailVerification },
    ],
  })(EmailConfirmationWorkerApiModule);

  const refusals: ApiRefusal[] = [];
  const calls: Array<{ operation: string; status: number }> = [];
  const app = await NestFactory.create<NestExpressApplication>(EmailConfirmationWorkerApiModule, { bodyParser: false, logger: false, abortOnError: false });
  app.useBodyParser("json", { limit: "2mb" });
  app.useBodyParser("urlencoded", { extended: true, limit: "2mb" });
  const express = app.getHttpAdapter().getInstance();
  express.disable("x-powered-by");
  app.use((request: { originalUrl?: string }, response: { statusCode: number; on(event: "finish", listener: () => void): void }, next: () => void) => {
    const operation = String(request.originalUrl ?? "").split("?")[0]!.split("/").at(-1) ?? "";
    response.on("finish", () => calls.push({ operation, status: response.statusCode }));
    next();
  });
  app.setGlobalPrefix("api");
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
  class RecordingExceptionFilter extends BaseExceptionFilter {
    override catch(exception: unknown, host: ArgumentsHost) {
      const request = host.switchToHttp().getRequest<{ originalUrl?: string }>();
      const operation = String(request.originalUrl ?? "").split("?")[0]!.split("/").at(-1) ?? "";
      const status = exception instanceof HttpException ? exception.getStatus() : 500;
      const message = exception instanceof Error ? exception.message : "non-error";
      refusals.push(Object.freeze({ operation, status, message: message.slice(0, 200) }));
      super.catch(exception, host);
    }
  }
  app.useGlobalFilters(new RecordingExceptionFilter(app.get(HttpAdapterHost).httpAdapter));
  await app.listen(0, "127.0.0.1");
  const address = app.getHttpServer().address() as { port: number };
  return Object.freeze({
    baseUrl: `http://127.0.0.1:${address.port}/api`,
    callbackToken: providers.callbackToken,
    refusals: () => [...refusals],
    calls: () => [...calls],
    close: async () => { await (app as INestApplication).close(); },
  });
}
