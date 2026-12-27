import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma, UserRole } from "@prisma/client";
import { hash } from "bcryptjs";
import { AuditService } from "../common/audit.service";
import { ScalingService } from "../common/scaling.service";
import { isTargetConcurrencyReady } from "../common/scaling-policy";
import { PrismaService } from "../prisma/prisma.service";
import type { CreateSettingsUserDto, UpdateSettingsUserDto } from "./settings-user.dto";

const USER_MANAGEMENT_SELECT = {
  id: true,
  email: true,
  role: true,
  isActive: true,
  totpEnabled: true,
  totpSecret: true,
  totpSecretRef: true,
  createdAt: true,
  updatedAt: true
} as const;

@Injectable()
export class SettingsService {
  constructor(
    private readonly config: ConfigService,
    private readonly scaling: ScalingService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService
  ) {}

  getRuntimeStatus() {
    const scalingPolicy = this.scaling.getPolicy();
    return {
      openai: { configured: Boolean(this.config.get<string>("OPENAI_API_KEY")) },
      ahrefs: { configured: Boolean(this.config.get<string>("AHREFS_API_KEY")) },
      serper: { configured: Boolean(this.config.get<string>("SERPER_API_KEY")) },
      diagnostics: {
        provider: this.config.get<string>("ERROR_DIAGNOSTICS_PROVIDER", "auto"),
        openaiModel: this.config.get<string>("OPENAI_ERROR_DIAGNOSTIC_MODEL", "gpt-4.1-mini"),
        schedulerEnabled: this.config.get<string>("SITE_CHECK_SCHEDULER_ENABLED", "true") !== "false",
        schedulerIntervalMs: Number(this.config.get<string>("SITE_CHECK_SCHEDULER_INTERVAL_MS", "3600000")),
        schedulerMaxAgeHours: Number(this.config.get<string>("SITE_CHECK_SCHEDULER_MAX_AGE_HOURS", "24"))
      },
      captcha: {
        capMonsterConfigured: Boolean(this.config.get<string>("CAPMONSTER_API_KEY")),
        capGuruConfigured: Boolean(this.config.get<string>("CAPGURU_API_KEY")),
        ruCaptchaConfigured: Boolean(this.config.get<string>("RUCAPTCHA_API_KEY")),
        ruCaptchaBaseUrl: safeEndpointReference(this.config.get<string>("RUCAPTCHA_API_BASE_URL", "https://api.rucaptcha.com")),
        capMonsterBaseUrl: safeEndpointReference(this.config.get<string>("CAPMONSTER_API_BASE_URL", "https://api.capmonster.cloud")),
        capGuruBaseUrl: safeEndpointReference(this.config.get<string>("CAPGURU_API_BASE_URL", "https://api2.cap.guru"))
      },
      openaiBaseUrl: safeEndpointReference(this.config.get<string>("OPENAI_API_BASE_URL", "https://api.openai.com/v1")),
      worker: {
        callbackTokenConfigured: Boolean(this.config.get<string>("WORKER_CALLBACK_TOKEN")),
        concurrency: Number(this.config.get<string>("WORKER_CONCURRENCY", "2"))
      },
      scaling: {
        ...scalingPolicy,
        targetConcurrencyReady: isTargetConcurrencyReady(scalingPolicy)
      },
      artifacts: {
        retentionEnabled: this.config.get<string>("ARTIFACT_RETENTION_ENABLED", "true") === "true",
        retentionRunOnStart: this.config.get<string>("ARTIFACT_RETENTION_RUN_ON_START", "true") === "true",
        retentionDays: Number(this.config.get<string>("ARTIFACT_RETENTION_DAYS", "14")),
        traceRetentionDays: Number(this.config.get<string>("ARTIFACT_TRACE_RETENTION_DAYS", this.config.get<string>("ARTIFACT_RETENTION_DAYS", "14"))),
        screenshotRetentionDays: Number(this.config.get<string>("ARTIFACT_SCREENSHOT_RETENTION_DAYS", this.config.get<string>("ARTIFACT_RETENTION_DAYS", "14"))),
        logRetentionDays: Number(this.config.get<string>("ARTIFACT_LOG_RETENTION_DAYS", this.config.get<string>("ARTIFACT_RETENTION_DAYS", "14"))),
        retentionIntervalMs: Number(this.config.get<string>("ARTIFACT_RETENTION_INTERVAL_MS", "86400000")),
        retentionBatchSize: Number(this.config.get<string>("ARTIFACT_RETENTION_BATCH_SIZE", "1000")),
        retentionDryRun: this.config.get<string>("ARTIFACT_RETENTION_DRY_RUN", "false") === "true",
        retentionSweepJobDirectories: this.config.get<string>("ARTIFACT_RETENTION_SWEEP_JOB_DIRS", "true") !== "false"
      },
      security: {
        secretsAreRuntimeOnly: true,
        adminTotpRequired: true,
        mutableRuntimePolicies: false,
        runtimePolicySource: "environment"
      }
    };
  }

  async listUsers() {
    const users = await this.prisma.user.findMany({
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: USER_MANAGEMENT_SELECT
    });
    return users.map(publicSettingsUser);
  }

  async createUser(input: CreateSettingsUserDto, actorUserId: string) {
    const role = input.role ?? UserRole.operator;
    if (role === UserRole.admin) {
      throw new BadRequestException("Admin users require protected TOTP provisioning before role assignment");
    }

    let user;
    try {
      user = await this.prisma.user.create({
        data: {
          email: input.email.toLowerCase().trim(),
          passwordHash: await hash(input.password, 12),
          role,
          isActive: true,
          totpEnabled: false,
          totpSecret: null,
          totpSecretRef: null
        },
        select: USER_MANAGEMENT_SELECT
      });
    } catch (error) {
      if (isUniqueConstraint(error)) throw new ConflictException("A user with this email already exists");
      throw error;
    }

    await this.audit.write({
      userId: actorUserId,
      action: "settings.user.create",
      entity: "user",
      entityId: user.id,
      metadata: { role: user.role, isActive: user.isActive }
    });
    return publicSettingsUser(user);
  }

  async updateUser(id: string, input: UpdateSettingsUserDto, actorUserId: string) {
    if (input.role === undefined && input.isActive === undefined) {
      throw new BadRequestException("Provide role or isActive");
    }

    const user = await this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.user.findUnique({ where: { id }, select: USER_MANAGEMENT_SELECT });
      if (!existing) throw new NotFoundException("User not found");

      const nextRole = input.role ?? existing.role;
      const nextIsActive = input.isActive ?? existing.isActive;
      if (nextRole === UserRole.admin && (!existing.totpEnabled || (!existing.totpSecretRef && !existing.totpSecret))) {
        throw new BadRequestException("Admin role requires configured and enabled TOTP");
      }
      if (existing.role === UserRole.admin && existing.isActive && (nextRole !== UserRole.admin || !nextIsActive)) {
        const activeAdmins = await transaction.user.count({ where: { role: UserRole.admin, isActive: true } });
        if (activeAdmins <= 1) throw new ConflictException("The last active admin cannot be deactivated or demoted");
      }

      return transaction.user.update({
        where: { id },
        data: {
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {})
        },
        select: USER_MANAGEMENT_SELECT
      });
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 30_000
    });

    await this.audit.write({
      userId: actorUserId,
      action: "settings.user.update",
      entity: "user",
      entityId: user.id,
      metadata: { role: user.role, isActive: user.isActive }
    });
    return publicSettingsUser(user);
  }
}

function publicSettingsUser(user: {
  id: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  totpEnabled: boolean;
  totpSecret: string | null;
  totpSecretRef: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    isActive: user.isActive,
    totpEnabled: user.totpEnabled,
    totpConfigured: Boolean(user.totpSecretRef || user.totpSecret),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt
  };
}

export function safeEndpointReference(input: string | undefined) {
  if (!input?.trim()) return "not configured";
  try {
    const url = new URL(input);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "custom endpoint configured";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return "custom endpoint configured";
  }
}

function isUniqueConstraint(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" ||
    Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}
