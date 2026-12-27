import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { PlatformVNextAdapterRegistryService } from "./platform-vnext-adapter-registry.service";

const actor = { sub: "user-1", email: "operator@example.test", role: "operator" as const };

describe("PlatformVNextAdapterRegistryService", () => {
  it("requires a bounded non-empty reason before opening a transaction", async () => {
    const harness = registryHarness();
    await expect(harness.service.approve("version-1", "  ", actor)).rejects.toThrow("VNEXT_ADAPTER_REASON_INVALID");
    await expect(harness.service.approve("version-1", "x".repeat(1001), actor)).rejects.toThrow("VNEXT_ADAPTER_REASON_INVALID");
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("keeps registry mutations behind the VNext pipeline flag", async () => {
    const harness = registryHarness({ pipelineEnabled: false });
    expect(() => harness.service.approve("version-1", "Evidence reviewed", actor)).toThrow("NEW_PLATFORM_PIPELINE is disabled");
    expect(harness.prisma.$transaction).not.toHaveBeenCalled();
  });

  it("does not grandfather an existing production binding without approval", async () => {
    const harness = registryHarness({ adapterStatus: "production", withBinding: true });
    await expect(harness.service.list()).resolves.toEqual([
      expect.objectContaining({ adapterVersionId: "version-1", adapterStatus: "production", state: "PENDING_REVIEW", hasBinding: true, approval: null }),
    ]);
  });

  it("exposes the source run, candidate trace, and public evidence for review", async () => {
    const harness = registryHarness();
    await expect(harness.service.inspect("version-1")).resolves.toMatchObject({
      sourceRunId: "run-1",
      candidateTrace: { id: "candidate-event-1", payload: { candidateRef: "candidate:one", canonicalTrace: [{ sequence: 0 }] } },
      evidence: [expect.objectContaining({ id: "evidence:one", verificationStatus: "verified" })],
    });
  });

  it("approves once under a serializable domain lock and writes one audit event", async () => {
    const harness = registryHarness();
    const first = await harness.service.approve("version-1", "Evidence reviewed", actor);
    const second = await harness.service.approve("version-1", "Evidence reviewed again", actor);

    expect(first).toMatchObject({ state: "APPROVED", domain: "example.test", adapterStatus: "canary", hasBinding: true, approval: { reason: "Evidence reviewed", approvedBy: { id: "user-1" } } });
    expect(second).toMatchObject({ state: "APPROVED", approval: { id: first.approval!.id } });
    expect(harness.locks).toHaveLength(2);
    expect(harness.audits).toEqual([expect.objectContaining({ userId: "user-1", action: "vnext_adapter_approved", entityId: "version-1" })]);
    expect(harness.auditContext.markWritten).toHaveBeenCalledTimes(2);
    expect(harness.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "Serializable" }));
  });

  it("revokes an active approval idempotently and preserves actor audit", async () => {
    const harness = registryHarness();
    await harness.service.approve("version-1", "Evidence reviewed", actor);
    const revoked = await harness.service.revoke("version-1", "Contract is no longer safe", actor);
    const repeated = await harness.service.revoke("version-1", "Duplicate request", actor);

    expect(revoked).toMatchObject({ state: "REVOKED", adapterStatus: "quarantined", approval: { revocationReason: "Contract is no longer safe", revokedBy: { id: "user-1" } } });
    expect(repeated).toMatchObject({ state: "REVOKED", approval: { revocationReason: "Contract is no longer safe" } });
    expect(harness.audits.map((event) => event.action)).toEqual(["vnext_adapter_approved", "vnext_adapter_revoked"]);
  });

  it("rejects an unapproved candidate idempotently and audits the reason", async () => {
    const harness = registryHarness();
    const rejected = await harness.service.reject("version-1", "Evidence is insufficient", actor);
    await harness.service.reject("version-1", "Duplicate request", actor);

    expect(rejected).toMatchObject({ state: "REJECTED", adapterStatus: "quarantined", approval: null });
    expect(harness.audits).toEqual([expect.objectContaining({ action: "vnext_adapter_rejected", metadata: expect.objectContaining({ reason: "Evidence is insufficient" }) })]);
  });

  it("rejects an inactive or role-mismatched actor", async () => {
    const harness = registryHarness({ actor: { id: "user-1", email: actor.email, role: "viewer", isActive: true } });
    await expect(harness.service.approve("version-1", "Evidence reviewed", actor)).rejects.toThrow("VNEXT_ADAPTER_OPERATOR_INVALID");
    expect(harness.audits).toHaveLength(0);
    expect(harness.auditContext.markWritten).not.toHaveBeenCalled();
  });

  it("does not approve a semantic contract without its verified public evidence", async () => {
    const harness = registryHarness();
    harness.row.evidence = [];
    await expect(harness.service.approve("version-1", "Evidence reviewed", actor)).rejects.toThrow("VNEXT_ADAPTER_VERIFIED_EVIDENCE_REQUIRED");
    expect(harness.audits).toHaveLength(0);
  });
});

function registryHarness(options: {
  adapterStatus?: "candidate" | "canary" | "production";
  withBinding?: boolean;
  actor?: { id: string; email: string; role: "admin" | "operator" | "viewer"; isActive: boolean };
  pipelineEnabled?: boolean;
} = {}) {
  const user = options.actor ?? { id: "user-1", email: actor.email, role: "operator" as const, isActive: true };
  const adapter = { id: "adapter-1", type: "exact", status: options.adapterStatus ?? "candidate", sourceLane: "VNEXT" };
  const bindings: any[] = options.withBinding ? [{ id: "binding-1", domain: "example.test", adapterId: adapter.id, adapterVersionId: "version-1", confidence: 1 }] : [];
  const row: any = {
    id: "version-1", adapterId: adapter.id, version: 1, contract: validContract("example.test"), fingerprint: {}, sourceLane: "VNEXT", runId: "run-1",
    createdAt: new Date("2026-08-19T08:00:00.000Z"), adapter, bindings,
    evidence: [{ id: "evidence:one", adapterVersionId: "version-1", runId: "run-1", sourceLane: "VNEXT", verificationStatus: "verified" }],
    vnextApproval: null,
  };
  const audits: any[] = [];
  const locks: unknown[] = [];
  const tx: any = {
    adapterVersion: {
      findFirst: vi.fn(async () => row),
      findUniqueOrThrow: vi.fn(async () => row),
    },
    vNextAdapterApproval: {
      findFirst: vi.fn(async ({ where }: any) => row.vnextApproval?.domain === where.domain && !row.vnextApproval.revokedAt ? row.vnextApproval : null),
      create: vi.fn(async ({ data }: any) => {
        row.vnextApproval = { id: "approval-1", ...data, approvedAt: new Date("2026-08-19T08:01:00.000Z"), revokedByUserId: null, revokedAt: null, revocationReason: null, approvedBy: user, revokedBy: null };
        return row.vnextApproval;
      }),
      updateMany: vi.fn(async ({ data }: any) => {
        if (!row.vnextApproval || row.vnextApproval.revokedAt) return { count: 0 };
        Object.assign(row.vnextApproval, data, { revokedBy: user });
        return { count: 1 };
      }),
    },
    adapterPlatformBinding: {
      upsert: vi.fn(async ({ create, update }: any) => {
        const binding = bindings.find((item) => item.domain === create.domain && item.adapterId === create.adapterId);
        if (binding) Object.assign(binding, update); else bindings.push({ id: "binding-1", ...create });
      }),
    },
    adapter: { update: vi.fn(async ({ data }: any) => Object.assign(adapter, data)) },
    auditEvent: {
      findFirst: vi.fn(async ({ where }: any) => audits.find((event) => event.action === where.action && event.entityId === where.entityId) ?? null),
      create: vi.fn(async ({ data }: any) => { const event = { id: `audit-${audits.length + 1}`, ...data }; audits.push(event); return event; }),
    },
    user: { findUnique: vi.fn(async () => user) },
    platformRunEvent: { findFirst: vi.fn(async () => ({ id: "candidate-event-1", sequence: 10, payload: { candidateRef: "candidate:one", canonicalTrace: [{ sequence: 0 }] }, createdAt: new Date() })) },
    $executeRaw: vi.fn(async (query: unknown) => { locks.push(query); return 1; }),
  };
  const prisma: any = {
    adapterVersion: { findMany: vi.fn(async () => [row]), findFirst: vi.fn(async () => row) },
    platformRunEvent: { findFirst: vi.fn(async () => ({ id: "candidate-event-1", sequence: 10, payload: { candidateRef: "candidate:one", canonicalTrace: [{ sequence: 0 }] }, createdAt: new Date() })) },
    $transaction: vi.fn(async (operation: (client: any) => unknown) => operation(tx)),
  };
  const auditContext = { markWritten: vi.fn() };
  const flags = { assertPipelineEnabled: vi.fn(() => { if (options.pipelineEnabled === false) throw new Error("NEW_PLATFORM_PIPELINE is disabled"); }) };
  return { service: new PlatformVNextAdapterRegistryService(prisma, auditContext as never, flags as never), prisma, tx, audits, locks, row, auditContext };
}

function validContract(domain: string) {
  const body = {
    schemaVersion: "vnext-semantic-adapter/v1" as const,
    exactDomain: domain,
    candidateRef: "candidate:one",
    publicEvidenceId: "evidence:one",
    entrypoints: { login: `https://${domain}/login`, placement: `https://${domain}/profile` },
    routes: {
      LOGIN: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "LOGIN_IDENTIFIER", semanticFamily: "login-identifier" },
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "PASSWORD", semanticFamily: "login-password" },
        { tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", valueRef: null, semanticFamily: "login-submit" },
      ],
      PLACEMENT: [
        { tool: "FILL", derivedIntent: "NON_MUTATING_CONTROL", valueRef: "WEBSITE", semanticFamily: "placement-website" },
        { tool: "CLICK", derivedIntent: "PLACEMENT_WRITE", valueRef: null, semanticFamily: "placement-submit" },
      ],
    },
  };
  return { ...body, contractHash: `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}` };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
