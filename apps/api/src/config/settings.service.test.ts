import { BadRequestException, ConflictException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { safeEndpointReference, SettingsService } from "./settings.service";

const SCALING_POLICY = {
  workerConcurrency: 2,
  maxProjectConcurrency: 2,
  maxSiteConcurrency: 1,
  maxDomainConcurrency: 1,
  maxProxyConcurrency: 1
};

describe("SettingsService", () => {
  it("reports integration availability without exposing commands, filesystem paths, or endpoint credentials", () => {
    const canaries: Record<string, string> = {
      WORKER_ARTIFACTS_DIR: "/private/CANARY-ARTIFACT-PATH",
      OPENAI_API_BASE_URL: "https://canary-user:CANARY-URL-PASSWORD@api.example.com/v1?api_key=CANARY-QUERY-KEY",
      CAPMONSTER_API_BASE_URL: "https://cap-user:CANARY-CAP-PASSWORD@cap.example.com/api"
    };
    const result = createService({
      config: { get: (name: string, fallback?: string) => canaries[name] ?? fallback }
    }).getRuntimeStatus();
    const serialized = JSON.stringify(result);

    expect(result.worker).not.toHaveProperty("legacyExecutorCommand");
    expect(result.worker).not.toHaveProperty("artifactsDir");
    expect(result.openaiBaseUrl).toBe("https://api.example.com/v1");
    expect(result.captcha.capMonsterBaseUrl).toBe("https://cap.example.com/api");
    for (const canary of Object.values(canaries)) expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain("CANARY-");
  });

  it("lists only allowlisted user fields and TOTP status", async () => {
    const prismaUser = {
      id: "user-1",
      email: "admin@example.com",
      passwordHash: "CANARY_PASSWORD_HASH",
      role: UserRole.admin,
      isActive: true,
      totpEnabled: true,
      totpSecret: "CANARY_LEGACY_TOTP_SEED",
      totpSecretRef: "CANARY_TOTP_SECRET_REF",
      createdAt: new Date("2026-07-21T00:00:00.000Z"),
      updatedAt: new Date("2026-07-21T01:00:00.000Z")
    };
    const findMany = vi.fn(async (_args: unknown) => [prismaUser]);
    const service = createService({ prisma: { user: { findMany } } });

    const users = await service.listUsers();
    const serialized = JSON.stringify(users);
    expect(users).toEqual([{
      id: "user-1",
      email: "admin@example.com",
      role: UserRole.admin,
      isActive: true,
      totpEnabled: true,
      totpConfigured: true,
      createdAt: prismaUser.createdAt,
      updatedAt: prismaUser.updatedAt
    }]);
    expect(serialized).not.toContain("CANARY_PASSWORD_HASH");
    expect(serialized).not.toContain("CANARY_LEGACY_TOTP_SEED");
    expect(serialized).not.toContain("CANARY_TOTP_SECRET_REF");
    const query = findMany.mock.calls[0]?.[0] as { select: Record<string, unknown> };
    expect(query.select).not.toHaveProperty("passwordHash");
  });

  it("creates a user from a supplied password without echoing or auditing it", async () => {
    const password = "CANARY-SUPPLIED-PASSWORD";
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "user-2",
      email: data.email as string,
      role: data.role as UserRole,
      isActive: true,
      totpEnabled: false,
      totpSecret: null,
      totpSecretRef: null,
      createdAt: new Date(),
      updatedAt: new Date()
    }));
    const audit = { write: vi.fn(async () => undefined) };
    const service = createService({ prisma: { user: { create } }, audit });

    const result = await service.createUser({ email: "viewer@example.com", password, role: UserRole.viewer }, "admin-1");
    const persistedHash = create.mock.calls[0][0].data.passwordHash as string;
    expect(persistedHash).not.toBe(password);
    expect(create.mock.calls[0][0].data).toMatchObject({ totpSecret: null, totpSecretRef: null, totpEnabled: false });
    expect(JSON.stringify(result)).not.toContain(password);
    expect(JSON.stringify(audit.write.mock.calls)).not.toContain(password);
    expect(audit.write).toHaveBeenCalledWith({
      userId: "admin-1",
      action: "settings.user.create",
      entity: "user",
      entityId: "user-2",
      metadata: { role: UserRole.viewer, isActive: true }
    });
  });

  it("does not create an admin without protected TOTP provisioning", async () => {
    await expect(createService().createUser({
      email: "admin2@example.com",
      password: "long-enough-password",
      role: UserRole.admin
    }, "admin-1")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("prevents deactivation or demotion of the last active admin in a serializable transaction", async () => {
    const update = vi.fn();
    const transactionClient = {
      user: {
        findUnique: vi.fn(async () => settingsUser({ role: UserRole.admin, isActive: true, totpEnabled: true, totpSecretRef: "totp_ref" })),
        count: vi.fn(async () => 1),
        update
      }
    };
    const transaction = vi.fn(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient));
    const service = createService({ prisma: { $transaction: transaction } });

    await expect(service.updateUser("user-1", { isActive: false }, "admin-1")).rejects.toBeInstanceOf(ConflictException);
    expect(update).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "Serializable" }));
  });

  it("does not promote a user to admin until TOTP is both configured and enabled", async () => {
    const transactionClient = {
      user: {
        findUnique: vi.fn(async () => settingsUser({ role: UserRole.operator, totpEnabled: false, totpSecret: null, totpSecretRef: null })),
        count: vi.fn(),
        update: vi.fn()
      }
    };
    const service = createService({
      prisma: { $transaction: vi.fn(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient)) }
    });

    await expect(service.updateUser("user-1", { role: UserRole.admin }, "admin-1")).rejects.toBeInstanceOf(BadRequestException);
    expect(transactionClient.user.update).not.toHaveBeenCalled();
  });

  it("updates only role/activity and keeps TOTP seed out of response and audit metadata", async () => {
    const seedRef = "CANARY_TOTP_SECRET_REF";
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => settingsUser({
      role: data.role as UserRole,
      isActive: true,
      totpEnabled: true,
      totpSecret: null,
      totpSecretRef: seedRef
    }));
    const transactionClient = {
      user: {
        findUnique: vi.fn(async () => settingsUser({ role: UserRole.operator, totpEnabled: true, totpSecret: null, totpSecretRef: seedRef })),
        count: vi.fn(),
        update
      }
    };
    const audit = { write: vi.fn(async () => undefined) };
    const service = createService({
      prisma: { $transaction: vi.fn(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient)) },
      audit
    });

    const result = await service.updateUser("user-1", { role: UserRole.admin }, "admin-1");

    expect(update.mock.calls[0][0].data).toEqual({ role: UserRole.admin });
    expect(result).toMatchObject({ role: UserRole.admin, totpConfigured: true, totpEnabled: true });
    expect(JSON.stringify([result, audit.write.mock.calls])).not.toContain(seedRef);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({
      userId: "admin-1",
      action: "settings.user.update",
      entityId: "user-1",
      metadata: { role: UserRole.admin, isActive: true }
    }));
  });
});

function createService(overrides: { config?: unknown; prisma?: unknown; audit?: unknown } = {}) {
  const config = overrides.config ?? { get: (_name: string, fallback?: string) => fallback };
  const scaling = { getPolicy: () => SCALING_POLICY };
  const prisma = overrides.prisma ?? { user: {} };
  const audit = overrides.audit ?? { write: vi.fn(async () => undefined) };
  return new SettingsService(config as never, scaling as never, prisma as never, audit as never);
}

function settingsUser(overrides: Partial<ReturnType<typeof settingsUserBase>> = {}) {
  return { ...settingsUserBase(), ...overrides };
}

function settingsUserBase() {
  return {
    id: "user-1",
    email: "operator@example.com",
    role: UserRole.operator as UserRole,
    isActive: true,
    totpEnabled: false,
    totpSecret: null as string | null,
    totpSecretRef: null as string | null,
    createdAt: new Date(),
    updatedAt: new Date()
  };
}

describe("safeEndpointReference", () => {
  it("strips credentials, query strings, and fragments", () => {
    expect(safeEndpointReference("https://user:password@example.com/v1?token=secret#fragment")).toBe("https://example.com/v1");
  });
});
