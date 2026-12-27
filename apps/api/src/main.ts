import "reflect-metadata";
import { ValidationPipe } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { AppModule } from "./app.module";
import { AuditRequestContext } from "./common/audit-request-context";
import { MutationAuditInterceptor } from "./common/mutation-audit.interceptor";

async function bootstrap() {
  // The permission-evidence registry can legitimately contain thousands of
  // compact rows. Nest/Express defaults to 100 KiB, which made the advertised
  // 5,000-row atomic intake unreachable. Keep the limit explicit and bounded
  // instead of accepting arbitrarily large request bodies.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bodyParser: false });
  app.useBodyParser("json", { limit: "2mb" });
  app.useBodyParser("urlencoded", { extended: true, limit: "2mb" });
  const config = app.get(ConfigService);
  const port = config.get<number>("API_PORT", 4000);
  const express = app.getHttpAdapter().getInstance();
  express.disable("x-powered-by");
  express.set("trust proxy", 1);
  const auditContext = app.get(AuditRequestContext);
  app.use((_request: unknown, _response: unknown, next: () => void) => auditContext.run(next));
  app.useGlobalInterceptors(app.get(MutationAuditInterceptor));

  const allowedOrigins = readAllowedOrigins(config);

  app.enableCors({
    origin: [...allowedOrigins],
    credentials: true
  });
  app.setGlobalPrefix("api");
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true
    })
  );

  await app.listen(port, "0.0.0.0");
}

bootstrap();

function readAllowedOrigins(config: ConfigService) {
  const configured = config.get<string>("CORS_ALLOWED_ORIGINS", "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const publicUrl = config.get<string>("PUBLIC_APP_URL", "").trim();
  return new Set([...configured, publicUrl].filter(Boolean));
}
