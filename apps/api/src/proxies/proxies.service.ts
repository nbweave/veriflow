import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Socket } from "node:net";
import { AuditService } from "../common/audit.service";
import { isPlacementProxyAllowedUse, PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { redactSensitiveText } from "../common/redaction";
import { readSecret, secretRef, upsertSecret } from "../common/secret-store";
import { PrismaService } from "../prisma/prisma.service";
import { enforceImportRowLimit, requireTextUpload } from "../common/upload-policy";
import { ScalingService } from "../common/scaling.service";
import type { AssignProxyPoolDto, CreateProxyPoolDto, UpdateProxyPoolDto } from "./proxy-admin.dto";

const PROXY_ENDPOINT_PUBLIC_SELECT = {
  id: true,
  poolId: true,
  host: true,
  port: true,
  protocol: true,
  provider: true,
  type: true,
  country: true,
  status: true,
  allowedUse: true,
  usernameMasked: true,
  secretRef: true,
  errorCount: true,
  lastCheckedAt: true,
  sourceFile: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  pool: { select: { id: true, name: true, status: true, allowedUse: true, costModel: true } }
} as const;

const PROXY_POOL_PUBLIC_SELECT = {
  id: true,
  name: true,
  provider: true,
  type: true,
  status: true,
  allowedUse: true,
  errorCount: true,
  costModel: true,
  perUseCostUsd: true,
  perUseSafeMaximumUsd: true,
  createdAt: true,
  updatedAt: true,
  endpoints: { select: { status: true, allowedUse: true } }
} as const;

interface ParsedProxy {
  protocol: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

interface ProxySecret extends Record<string, unknown> {
  username?: string;
  password?: string;
}

interface ProxyCheckResult {
  id: string;
  status: "active" | "failed";
  detail: string;
  ip?: string;
  checkedAt: string;
}

@Injectable()
export class ProxiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly scaling: ScalingService
  ) {}

  async list() {
    const endpoints = await this.prisma.proxyEndpoint.findMany({
      orderBy: [{ status: "asc" }, { host: "asc" }, { port: "asc" }],
      select: PROXY_ENDPOINT_PUBLIC_SELECT
    });
    return endpoints.map(publicProxyEndpoint);
  }

  async listPools() {
    const pools = await this.prisma.proxyPool.findMany({
      orderBy: [{ status: "asc" }, { name: "asc" }, { id: "asc" }],
      select: PROXY_POOL_PUBLIC_SELECT
    });
    return pools.map(publicProxyPool);
  }

  async createPool(input: CreateProxyPoolDto, userId: string) {
    const tariff = proxyTariffData(input);
    const pool = await this.prisma.proxyPool.create({
      data: {
        name: input.name,
        provider: input.provider ?? null,
        type: input.type ?? null,
        status: input.status ?? "active",
        allowedUse: input.allowedUse ?? "placement",
        costModel: input.costModel ?? "provider_contract",
        ...tariff
      },
      select: PROXY_POOL_PUBLIC_SELECT
    });
    await this.audit.write({
      userId,
      action: "proxy_pools.create",
      entity: "proxy_pool",
      entityId: pool.id,
      metadata: proxyPoolAuditMetadata(pool)
    });
    return publicProxyPool(pool);
  }

  async updatePool(id: string, input: UpdateProxyPoolDto, userId: string) {
    if (!hasDefinedValue(input)) throw new BadRequestException("Provide at least one pool field");

    const pool = await this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.proxyPool.findUnique({ where: { id }, select: PROXY_POOL_PUBLIC_SELECT });
      if (!existing) throw new NotFoundException("Proxy pool not found");

      const nextStatus = input.status ?? existing.status;
      const nextAllowedUse = input.allowedUse ?? existing.allowedUse;
      const tariff = proxyTariffData(input, existing);
      const stopsPlacement = isActivePlacementPool(existing) &&
        (nextStatus !== "active" || !isPlacementAllowed(nextAllowedUse));
      const activePlacementEndpoints = existing.endpoints.filter(isActivePlacementEndpoint).length;
      if (stopsPlacement && activePlacementEndpoints > 0) {
        const alternatives = await transaction.proxyEndpoint.count({
          where: {
            ...PLACEMENT_PROXY_AVAILABILITY_WHERE,
            poolId: { not: id }
          }
        });
        if (alternatives === 0) {
          throw new ConflictException("The last working placement pool with active endpoints cannot be disabled");
        }
      }

      return transaction.proxyPool.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.provider !== undefined ? { provider: input.provider } : {}),
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.allowedUse !== undefined ? { allowedUse: input.allowedUse } : {}),
          ...(input.costModel !== undefined ? { costModel: input.costModel } : {}),
          ...tariff
        },
        select: PROXY_POOL_PUBLIC_SELECT
      });
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 30_000
    });

    await this.audit.write({
      userId,
      action: "proxy_pools.update",
      entity: "proxy_pool",
      entityId: pool.id,
      metadata: proxyPoolAuditMetadata(pool)
    });
    return publicProxyPool(pool);
  }

  async deletePool(id: string, userId: string) {
    await this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.proxyPool.findUnique({
        where: { id },
        select: { id: true, _count: { select: { endpoints: true } } }
      });
      if (!existing) throw new NotFoundException("Proxy pool not found");
      if (existing._count.endpoints > 0) throw new ConflictException("Reassign pool endpoints before deleting it");
      await transaction.proxyPool.delete({ where: { id } });
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 30_000
    });
    await this.audit.write({
      userId,
      action: "proxy_pools.delete",
      entity: "proxy_pool",
      entityId: id,
      metadata: {}
    });
    return { id, deleted: true };
  }

  async assignPool(endpointId: string, input: AssignProxyPoolDto, userId: string) {
    if (input.poolId === undefined) throw new BadRequestException("Provide poolId or null");
    const endpoint = await this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.proxyEndpoint.findUnique({ where: { id: endpointId }, select: { id: true } });
      if (!existing) throw new NotFoundException("Proxy endpoint not found");
      if (input.poolId !== null) {
        const pool = await transaction.proxyPool.findUnique({ where: { id: input.poolId }, select: { id: true } });
        if (!pool) throw new NotFoundException("Proxy pool not found");
      }
      return transaction.proxyEndpoint.update({
        where: { id: endpointId },
        data: { poolId: input.poolId },
        select: PROXY_ENDPOINT_PUBLIC_SELECT
      });
    });
    await this.audit.write({
      userId,
      action: "proxy_endpoints.assign_pool",
      entity: "proxy_endpoint",
      entityId: endpoint.id,
      metadata: { poolId: endpoint.poolId, placementAvailable: isPlacementProxyAvailable(endpoint) }
    });
    return publicProxyEndpoint(endpoint);
  }

  async importFile(file?: Express.Multer.File, userId?: string) {
    file = requireTextUpload(file, "Proxy file");

    const lines = file.buffer
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    enforceImportRowLimit(lines.length, "Proxy import");
    const pool = await this.ensureImportPool();

    const imported = [];
    const rejected: Array<{ line: number; reason: string }> = [];

    for (const [index, line] of lines.entries()) {
      const parsed = parseProxyLine(line);
      if (!parsed) {
        rejected.push({ line: index + 1, reason: "unsupported_format" });
        continue;
      }

      const ref =
        parsed.username || parsed.password ? secretRef("proxy", [parsed.protocol, parsed.host, parsed.port, parsed.username, parsed.password]) : undefined;
      if (ref) {
        await upsertSecret("proxies", ref, {
          protocol: parsed.protocol,
          host: parsed.host,
          port: parsed.port,
          username: parsed.username,
          password: parsed.password
        });
      }

      const proxy = await this.prisma.proxyEndpoint.upsert({
        where: { host_port_protocol: { host: parsed.host, port: parsed.port, protocol: parsed.protocol } },
        update: {
          poolId: pool.id,
          status: "candidate",
          allowedUse: "placement",
          usernameMasked: parsed.username ? mask(parsed.username) : undefined,
          secretRef: ref,
          sourceFile: file.originalname,
          notes: "Imported from legacy proxy file"
        },
        create: {
          poolId: pool.id,
          host: parsed.host,
          port: parsed.port,
          protocol: parsed.protocol,
          status: "candidate",
          allowedUse: "placement",
          usernameMasked: parsed.username ? mask(parsed.username) : undefined,
          secretRef: ref,
          sourceFile: file.originalname,
          notes: "Imported from legacy proxy file"
        }
      });
      imported.push(proxy);
    }

    await this.audit.write({
      userId,
      action: "proxies.import",
      entity: "proxy_endpoint",
      metadata: { imported: imported.length, rejected: rejected.length }
    });

    return { imported: imported.length, rejected };
  }

  private async ensureImportPool() {
    return this.prisma.proxyPool.upsert({
      where: { id: "pool_imported_production" },
      update: {},
      create: {
        id: "pool_imported_production",
        name: "Imported production proxies",
        provider: "import",
        type: "mixed",
        status: "active",
        allowedUse: "placement",
        costModel: "provider_contract"
      }
    });
  }

  async check(id: string, userId?: string): Promise<ProxyCheckResult> {
    const proxy = await this.prisma.proxyEndpoint.findUnique({ where: { id } });
    if (!proxy) throw new NotFoundException("Proxy endpoint not found");

    const secret = await readSecret<ProxySecret>("proxies", proxy.secretRef);
    const checkedAt = new Date();
    const result = await checkHttpProxy({
      host: proxy.host,
      port: proxy.port,
      username: secret?.username,
      password: secret?.password
    });

    const status = result.ok ? "active" : "failed";
    await this.prisma.proxyEndpoint.update({
      where: { id },
      data: {
        status,
        lastCheckedAt: checkedAt,
        errorCount: result.ok ? 0 : { increment: 1 },
        notes: result.ok ? `Last check ok. Exit IP ${result.ip ?? "unknown"}.` : `Last check failed: ${result.detail}`
      }
    });

    await this.audit.write({
      userId,
      action: "proxies.check",
      entity: "proxy_endpoint",
      entityId: id,
      metadata: { status, detail: result.detail }
    });

    return { id, status, detail: result.detail, ip: result.ip, checkedAt: checkedAt.toISOString() };
  }

  async checkAll(userId?: string) {
    const proxies = await this.prisma.proxyEndpoint.findMany({
      where: { status: { in: ["candidate", "active", "failed"] } },
      orderBy: [{ status: "asc" }, { errorCount: "asc" }, { updatedAt: "asc" }]
    });
    const concurrency = Math.min(10, Math.max(1, this.scaling.getPolicy().workerConcurrency));
    const results = await mapWithConcurrency(proxies, concurrency, (proxy) => this.check(proxy.id, userId));
    return {
      checked: results.length,
      active: results.filter((result) => result.status === "active").length,
      failed: results.filter((result) => result.status === "failed").length,
      results
    };
  }
}

export function isPlacementProxyAvailable(endpoint: {
  status: string;
  allowedUse: string | null;
  pool: { status: string; allowedUse: string | null } | null;
}) {
  return isActivePlacementEndpoint(endpoint) && Boolean(endpoint.pool && isActivePlacementPool(endpoint.pool));
}

function publicProxyEndpoint(endpoint: {
  id: string;
  poolId: string | null;
  host: string;
  port: number;
  protocol: string;
  provider: string | null;
  type: string | null;
  country: string | null;
  status: string;
  allowedUse: string | null;
  usernameMasked: string | null;
  secretRef: string | null;
  errorCount: number;
  lastCheckedAt: Date | null;
  sourceFile: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
  pool: { id: string; name: string; status: string; allowedUse: string | null; costModel: string | null } | null;
}) {
  const { secretRef, notes, pool, ...safe } = endpoint;
  return {
    ...safe,
    notes: notes ? safeReference(notes, 500) : null,
    credentialsConfigured: Boolean(secretRef),
    placementAvailable: isPlacementProxyAvailable(endpoint),
    pool: pool ? {
      ...pool,
      name: safeReference(pool.name, 120)
    } : null
  };
}

function publicProxyPool(pool: {
  id: string;
  name: string;
  provider: string | null;
  type: string | null;
  status: string;
  allowedUse: string | null;
  errorCount: number;
  costModel: string | null;
  perUseCostUsd: Prisma.Decimal | null;
  perUseSafeMaximumUsd: Prisma.Decimal | null;
  createdAt: Date;
  updatedAt: Date;
  endpoints: Array<{ status: string; allowedUse: string | null }>;
}) {
  const activeEndpoints = pool.endpoints.filter((endpoint) => endpoint.status === "active").length;
  const placementAvailableEndpoints = isActivePlacementPool(pool)
    ? pool.endpoints.filter(isActivePlacementEndpoint).length
    : 0;
  return {
    id: pool.id,
    name: safeReference(pool.name, 120),
    provider: pool.provider ? safeReference(pool.provider, 120) : null,
    type: pool.type ? safeReference(pool.type, 64) : null,
    status: pool.status,
    allowedUse: pool.allowedUse,
    errorCount: pool.errorCount,
    costModel: pool.costModel,
    perUseCostUsd: decimalNumber(pool.perUseCostUsd),
    perUseSafeMaximumUsd: decimalNumber(pool.perUseSafeMaximumUsd),
    endpointCount: pool.endpoints.length,
    activeEndpointCount: activeEndpoints,
    placementAvailableEndpointCount: placementAvailableEndpoints,
    createdAt: pool.createdAt,
    updatedAt: pool.updatedAt
  };
}

function isActivePlacementPool(pool: { status: string; allowedUse: string | null }) {
  return pool.status === "active" && isPlacementAllowed(pool.allowedUse);
}

function isActivePlacementEndpoint(endpoint: { status: string; allowedUse: string | null }) {
  return endpoint.status === "active" && isPlacementAllowed(endpoint.allowedUse);
}

function isPlacementAllowed(allowedUse: string | null | undefined) {
  return isPlacementProxyAllowedUse(allowedUse);
}

function safeReference(value: string, maxLength: number) {
  return redactSensitiveText(value).replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim().slice(0, maxLength);
}

function hasDefinedValue(input: object) {
  return Object.values(input).some((value) => value !== undefined);
}

function proxyTariffData(
  input: Pick<CreateProxyPoolDto & UpdateProxyPoolDto, "costModel" | "perUseCostUsd" | "perUseSafeMaximumUsd">,
  existing?: { costModel: string | null; perUseCostUsd: Prisma.Decimal | null; perUseSafeMaximumUsd: Prisma.Decimal | null },
) {
  const costModel = input.costModel ?? existing?.costModel ?? "provider_contract";
  if (costModel === "free") return { perUseCostUsd: new Prisma.Decimal(0), perUseSafeMaximumUsd: new Prisma.Decimal(0) };
  const changedModel = input.costModel !== undefined && input.costModel !== existing?.costModel;
  const perUseCostUsd = input.perUseCostUsd !== undefined
    ? input.perUseCostUsd
    : changedModel ? null : decimalNumber(existing?.perUseCostUsd ?? null);
  const perUseSafeMaximumUsd = input.perUseSafeMaximumUsd !== undefined
    ? input.perUseSafeMaximumUsd
    : changedModel ? null : decimalNumber(existing?.perUseSafeMaximumUsd ?? null);
  if (perUseCostUsd === null && perUseSafeMaximumUsd === null) return { perUseCostUsd: null, perUseSafeMaximumUsd: null };
  if (!validPaidTariff(perUseCostUsd, perUseSafeMaximumUsd)) {
    throw new BadRequestException("Paid proxy tariff requires per-use cost and safe maximum between 0 and 100 USD");
  }
  return {
    perUseCostUsd: new Prisma.Decimal(perUseCostUsd),
    perUseSafeMaximumUsd: new Prisma.Decimal(perUseSafeMaximumUsd!),
  };
}

function validPaidTariff(cost: number | null, safeMaximum: number | null): cost is number {
  return typeof cost === "number" && typeof safeMaximum === "number"
    && Number.isFinite(cost) && Number.isFinite(safeMaximum)
    && cost > 0 && cost <= safeMaximum && safeMaximum <= 100
    && cost === Number(cost.toFixed(6)) && safeMaximum === Number(safeMaximum.toFixed(6));
}

function decimalNumber(value: Prisma.Decimal | null) {
  return value === null ? null : Number(value);
}

function proxyPoolAuditMetadata(pool: {
  status: string;
  allowedUse: string | null;
  costModel: string | null;
  perUseCostUsd: Prisma.Decimal | null;
  perUseSafeMaximumUsd: Prisma.Decimal | null;
}) {
  return {
    status: pool.status,
    allowedUse: pool.allowedUse,
    costModel: pool.costModel,
    perUseCostUsd: decimalNumber(pool.perUseCostUsd),
    perUseSafeMaximumUsd: decimalNumber(pool.perUseSafeMaximumUsd),
  };
}

export async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, Math.min(values.length || 1, Math.floor(concurrency) || 1));
  const results = new Array<R>(values.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < values.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await operation(values[index], index);
    }
  }));
  return results;
}

export async function checkHttpProxy(input: {
  host: string;
  port: number;
  username?: string;
  password?: string;
  targetHost?: string;
  targetPort?: number;
  timeoutMs?: number;
}): Promise<{ ok: boolean; detail: string; ip?: string }> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let buffer = "";
    let settled = false;
    const targetHost = input.targetHost ?? "api.ipify.org";
    const targetPort = input.targetPort ?? 443;
    const finish = (result: { ok: boolean; detail: string; ip?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    };
    const timeout = setTimeout(() => {
      finish({ ok: false, detail: "timeout" });
    }, input.timeoutMs ?? 8_000);

    socket.once("error", (error) => {
      finish({ ok: false, detail: error.message });
    });

    socket.connect(input.port, input.host, () => {
      socket.write(buildHttpProxyConnectRequest({
        targetHost,
        targetPort,
        username: input.username,
        password: input.password
      }));
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const result = parseHttpProxyConnectResponse(buffer);
      if (result) finish(result);
    });

    socket.once("close", () => {
      finish({ ok: false, detail: "no_http_response" });
    });
  });
}

export function buildHttpProxyConnectRequest(input: {
  targetHost: string;
  targetPort: number;
  username?: string;
  password?: string;
}) {
  const auth =
    input.username || input.password
      ? `Proxy-Authorization: Basic ${Buffer.from(`${input.username ?? ""}:${input.password ?? ""}`).toString("base64")}`
      : null;
  return [
    `CONNECT ${input.targetHost}:${input.targetPort} HTTP/1.1`,
    `Host: ${input.targetHost}:${input.targetPort}`,
    "User-Agent: VeriFlowProxyCheck/1.0",
    "Proxy-Connection: Keep-Alive",
    "Connection: keep-alive",
    auth,
    "",
    ""
  ]
    .filter((line): line is string => line !== null)
    .join("\r\n");
}

export function parseHttpProxyConnectResponse(buffer: string): { ok: boolean; detail: string } | null {
  if (buffer.length > 64 * 1024) return { ok: false, detail: "proxy_response_headers_too_large" };
  if (!buffer.includes("\r\n\r\n")) return null;
  const statusMatch = buffer.match(/^HTTP\/\d(?:\.\d)?\s+(\d+)/);
  const status = statusMatch ? Number(statusMatch[1]) : 0;
  return status >= 200 && status < 300
    ? { ok: true, detail: "connect_ok" }
    : { ok: false, detail: status ? `HTTP ${status}` : "no_http_response" };
}

function parseProxyLine(input: string): ParsedProxy | null {
  const normalized = input.replace(/\s+/g, "");
  try {
    const url = normalized.includes("://") ? new URL(normalized) : undefined;
    if (url) {
      const port = Number(url.port);
      if (!url.hostname || !port) return null;
      return {
        protocol: url.protocol.replace(":", "") || "http",
        host: url.hostname,
        port,
        username: decodeURIComponent(url.username || ""),
        password: decodeURIComponent(url.password || "")
      };
    }
  } catch {
    return null;
  }

  const atParts = normalized.split("@");
  if (atParts.length === 2) {
    const [credentials, address] = atParts;
    const [username, password] = credentials.split(":");
    const [host, rawPort] = address.split(":");
    const port = Number(rawPort);
    if (host && port) return { protocol: "http", host, port, username, password };
  }

  const parts = normalized.split(":");
  if (parts.length === 4) {
    const [host, rawPort, username, password] = parts;
    const port = Number(rawPort);
    if (host && port) return { protocol: "http", host, port, username, password };
  }
  if (parts.length === 2) {
    const [host, rawPort] = parts;
    const port = Number(rawPort);
    if (host && port) return { protocol: "http", host, port };
  }
  return null;
}

function mask(value: string) {
  if (value.length <= 2) return "**";
  return `${value.slice(0, 2)}***${value.slice(-1)}`;
}
