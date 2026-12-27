import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";

export type BudgetReservation = Readonly<{
  id: string;
  intentRef: string;
  runId?: string;
  cohortId?: string;
  mutationIntentId?: string;
  budgetScopeRef: string;
  operation: string;
  provider: string;
  ordinal: number;
  policyVersion: string;
  reservationKey: string;
  status: "RESERVED" | "COMMITTED" | "RELEASED";
  budgetLimitUsd: number;
  budgetScopeLimitUsd: number;
  reservedUsd: number;
  committedUsd: number;
  providerRequestId?: string;
  inputTokens: number;
  outputTokens: number;
  reservationDisposition: "CREATED" | "REPLAY";
  writerId: "platform-budget-ledger";
  sourceLane: "VNEXT";
  costState?: "FREE" | "KNOWN";
}>;

export type BudgetReserveInput = {
  intentRef: string;
  runId?: string;
  cohortId?: string;
  mutationIntentId?: string;
  budgetScopeRef: string;
  operation: string;
  provider: string;
  ordinal: number;
  policyVersion: string;
  reservationKey: string;
  projectedUsd: number;
  budgetLimitUsd: number;
  budgetScopeLimitUsd: number;
  requestCeilingUsd: number;
  costState?: "FREE" | "KNOWN";
};

export type BudgetCommitInput = {
  reservationKey: string;
  actualUsd: number;
  inputTokens: number;
  outputTokens: number;
  providerRequestId?: string;
  usageReceipt?: Record<string, unknown>;
};

export interface BudgetLedger {
  reserve(input: BudgetReserveInput): Promise<BudgetReservation>;
  commit(input: BudgetCommitInput): Promise<BudgetReservation>;
  release(input: { reservationKey: string; dispatchProvenAbsent: boolean }): Promise<BudgetReservation>;
}

@Injectable()
export class PrismaBudgetLedger implements BudgetLedger {
  constructor(private readonly prisma: PrismaService) {}

  async reserve(input: BudgetReserveInput) {
    return this.prisma.$transaction((tx) => this.reserveTx(tx, input), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async reserveTx(tx: Prisma.TransactionClient, input: BudgetReserveInput) {
    const value = validateReserve(input);
    for (const lockKey of budgetLockKeys(value.intentRef, value.budgetScopeRef)) {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
    }
    const existing = await tx.budgetLedgerEntry.findUnique({ where: { reservationKey: value.reservationKey } });
    if (existing) {
      const replay = row(existing, "REPLAY");
      if (!sameReservation(replay, value)) throw new Error("BUDGET_RESERVATION_KEY_CONFLICT");
      return replay;
    }
    const existingOrdinal = await tx.budgetLedgerEntry.findFirst({ where: {
      intentRef: value.intentRef, operation: value.operation, provider: value.provider, ordinal: value.ordinal,
    } });
    if (existingOrdinal) {
      const replay = row(existingOrdinal, "REPLAY");
      if (!sameReservation(replay, value)) throw new Error("BUDGET_RESERVATION_ORDINAL_CONFLICT");
      return replay;
    }
    const intentEntries = await tx.budgetLedgerEntry.findMany({
      where: { intentRef: value.intentRef, status: { in: ["RESERVED", "COMMITTED"] } },
      select: {
        status: true, reservedUsd: true, committedUsd: true, budgetLimitUsd: true,
        budgetScopeRef: true, policyVersion: true, runId: true, cohortId: true,
      }
    });
    const scopeEntries = await tx.budgetLedgerEntry.findMany({
      where: { budgetScopeRef: value.budgetScopeRef, status: { in: ["RESERVED", "COMMITTED"] } },
      select: { status: true, reservedUsd: true, committedUsd: true, budgetScopeLimitUsd: true, policyVersion: true, cohortId: true }
    });
    assertIntentBudgetPolicy(intentEntries, value);
    assertScopeBudgetPolicy(scopeEntries, value);
    if (money(allocated(intentEntries) + value.projectedUsd) > value.budgetLimitUsd) throw new Error("BUDGET_EXHAUSTED");
    if (money(allocated(scopeEntries) + value.projectedUsd) > value.budgetScopeLimitUsd) throw new Error("COHORT_BUDGET_EXHAUSTED");
    return row(await tx.budgetLedgerEntry.create({ data: {
      intentRef: value.intentRef,
      runId: value.runId,
      cohortId: value.cohortId,
      mutationIntentId: value.mutationIntentId,
      budgetScopeRef: value.budgetScopeRef,
      operation: value.operation,
      provider: value.provider,
      ordinal: value.ordinal,
      policyVersion: value.policyVersion,
      reservationKey: value.reservationKey,
      budgetLimitUsd: new Prisma.Decimal(value.budgetLimitUsd),
      budgetScopeLimitUsd: new Prisma.Decimal(value.budgetScopeLimitUsd),
      reservedUsd: new Prisma.Decimal(value.projectedUsd),
      usageReceipt: { costState: value.costState },
      writerId: "platform-budget-ledger",
      sourceLane: "VNEXT"
    } }), "CREATED");
  }

  async commit(input: BudgetCommitInput) {
    return this.prisma.$transaction((tx) => this.commitTx(tx, input), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async commitTx(tx: Prisma.TransactionClient, input: BudgetCommitInput) {
    const value = validateCommit(input);
    const initial = await tx.budgetLedgerEntry.findUnique({ where: { reservationKey: value.reservationKey }, select: { intentRef: true, budgetScopeRef: true } });
    if (!initial) throw new Error("BUDGET_RESERVATION_NOT_FOUND");
    for (const lockKey of budgetLockKeys(initial.intentRef, initial.budgetScopeRef)) {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
    }
    const current = await tx.budgetLedgerEntry.findUnique({ where: { reservationKey: value.reservationKey } });
    if (!current) throw new Error("BUDGET_RESERVATION_NOT_FOUND");
    const previous = row(current);
    if (previous.status === "COMMITTED") {
      if (previous.committedUsd !== value.actualUsd || previous.inputTokens !== value.inputTokens || previous.outputTokens !== value.outputTokens) throw new Error("BUDGET_COMMIT_CONFLICT");
      return previous;
    }
    if (previous.status !== "RESERVED") throw new Error("BUDGET_RESERVATION_NOT_ACTIVE");
    if (previous.costState === "FREE" && value.actualUsd !== 0) throw new Error("BUDGET_FREE_COMMIT_CONFLICT");
    value.usageReceipt = mergeCostStateReceipt(current.usageReceipt, value.usageReceipt, previous.costState ?? "KNOWN");
    if (value.actualUsd > previous.reservedUsd) {
        const intentOthers = await tx.budgetLedgerEntry.findMany({
          where: { intentRef: previous.intentRef, id: { not: previous.id }, status: { in: ["RESERVED", "COMMITTED"] } },
          select: { status: true, reservedUsd: true, committedUsd: true },
        });
        const scopeOthers = await tx.budgetLedgerEntry.findMany({
          where: { budgetScopeRef: previous.budgetScopeRef, id: { not: previous.id }, status: { in: ["RESERVED", "COMMITTED"] } },
          select: { status: true, reservedUsd: true, committedUsd: true },
        });
        // A dispatched provider call is already billable. Its receipt remains
        // authoritative even when an estimate was low; the overrun is stored
        // and all later reservations are stopped by the now-exhausted scope.
        const intentOverrunUsd = Math.max(0, money(allocated(intentOthers) + value.actualUsd - previous.budgetLimitUsd));
        const scopeOverrunUsd = Math.max(0, money(allocated(scopeOthers) + value.actualUsd - previous.budgetScopeLimitUsd));
        value.usageReceipt = { ...(value.usageReceipt ?? {}), ...(intentOverrunUsd || scopeOverrunUsd ? { budgetOverrun: { intentOverrunUsd, scopeOverrunUsd } } : {}) };
    }
    const updated = await tx.budgetLedgerEntry.updateMany({ where: { id: previous.id, status: "RESERVED" }, data: {
        status: "COMMITTED",
        reservedUsd: new Prisma.Decimal(Math.max(previous.reservedUsd, value.actualUsd)),
        committedUsd: new Prisma.Decimal(value.actualUsd),
        inputTokens: value.inputTokens,
        outputTokens: value.outputTokens,
        providerRequestId: value.providerRequestId,
        usageReceipt: value.usageReceipt as Prisma.InputJsonValue | undefined,
        committedAt: new Date(),
        writerId: "platform-budget-ledger",
        sourceLane: "VNEXT"
    } });
    if (updated.count !== 1) throw new Error("BUDGET_COMMIT_CONFLICT");
    return row(await tx.budgetLedgerEntry.findUniqueOrThrow({ where: { id: previous.id } }), "REPLAY");
  }

  async release(input: { reservationKey: string; dispatchProvenAbsent: boolean }) {
    return this.prisma.$transaction((tx) => this.releaseTx(tx, input), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  async releaseTx(tx: Prisma.TransactionClient, input: { reservationKey: string; dispatchProvenAbsent: boolean }) {
    if (!input.dispatchProvenAbsent) throw new Error("BUDGET_RELEASE_REQUIRES_NO_DISPATCH_PROOF");
    if (!safeRef(input.reservationKey)) throw new Error("BUDGET_RESERVATION_KEY_INVALID");
    const initial = await tx.budgetLedgerEntry.findUnique({ where: { reservationKey: input.reservationKey }, select: { intentRef: true, budgetScopeRef: true } });
    if (!initial) throw new Error("BUDGET_RESERVATION_NOT_FOUND");
    for (const lockKey of budgetLockKeys(initial.intentRef, initial.budgetScopeRef)) {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
    }
    const current = await tx.budgetLedgerEntry.findUnique({ where: { reservationKey: input.reservationKey } });
    if (!current) throw new Error("BUDGET_RESERVATION_NOT_FOUND");
    const previous = row(current);
    if (previous.status === "RELEASED") return previous;
    if (previous.status !== "RESERVED") throw new Error("BUDGET_RESERVATION_NOT_RELEASABLE");
    const updated = await tx.budgetLedgerEntry.updateMany({ where: { id: previous.id, status: "RESERVED" }, data: { status: "RELEASED", releasedAt: new Date(), writerId: "platform-budget-ledger", sourceLane: "VNEXT" } });
    if (updated.count !== 1) throw new Error("BUDGET_RELEASE_CONFLICT");
    return row(await tx.budgetLedgerEntry.findUniqueOrThrow({ where: { id: previous.id } }), "REPLAY");
  }
}

export class InMemoryBudgetLedger implements BudgetLedger {
  private readonly entries = new Map<string, BudgetReservation>();

  async reserve(input: BudgetReserveInput) {
    const value = validateReserve(input);
    const existing = this.entries.get(value.reservationKey);
    if (existing) {
      if (!sameReservation(existing, value)) throw new Error("BUDGET_RESERVATION_KEY_CONFLICT");
      return freeze({ ...existing, reservationDisposition: "REPLAY" as const });
    }
    const existingOrdinal = [...this.entries.values()].find((entry) => entry.intentRef === value.intentRef
      && entry.operation === value.operation && entry.provider === value.provider && entry.ordinal === value.ordinal);
    if (existingOrdinal) {
      if (!sameReservation(existingOrdinal, value)) throw new Error("BUDGET_RESERVATION_ORDINAL_CONFLICT");
      return freeze({ ...existingOrdinal, reservationDisposition: "REPLAY" as const });
    }
    const intentAllocated = allocated([...this.entries.values()].filter((entry) => entry.intentRef === value.intentRef && entry.status !== "RELEASED"));
    const scopeAllocated = allocated([...this.entries.values()].filter((entry) => entry.budgetScopeRef === value.budgetScopeRef && entry.status !== "RELEASED"));
    assertIntentBudgetPolicy([...this.entries.values()].filter((entry) => entry.intentRef === value.intentRef && entry.status !== "RELEASED"), value);
    assertScopeBudgetPolicy([...this.entries.values()].filter((entry) => entry.budgetScopeRef === value.budgetScopeRef && entry.status !== "RELEASED"), value);
    if (money(intentAllocated + value.projectedUsd) > value.budgetLimitUsd) throw new Error("BUDGET_EXHAUSTED");
    if (money(scopeAllocated + value.projectedUsd) > value.budgetScopeLimitUsd) throw new Error("COHORT_BUDGET_EXHAUSTED");
    const reservation = freeze({ id: value.reservationKey, ...value, status: "RESERVED" as const, budgetLimitUsd: value.budgetLimitUsd, budgetScopeLimitUsd: value.budgetScopeLimitUsd, reservedUsd: value.projectedUsd, committedUsd: 0, inputTokens: 0, outputTokens: 0, reservationDisposition: "CREATED" as const, writerId: "platform-budget-ledger" as const, sourceLane: "VNEXT" as const });
    this.entries.set(value.reservationKey, reservation);
    return reservation;
  }

  async commit(input: BudgetCommitInput) {
    const value = validateCommit(input);
    const current = this.entries.get(value.reservationKey);
    if (!current) throw new Error("BUDGET_RESERVATION_NOT_FOUND");
    if (current.status === "COMMITTED") {
      if (current.committedUsd !== value.actualUsd || current.inputTokens !== value.inputTokens || current.outputTokens !== value.outputTokens) throw new Error("BUDGET_COMMIT_CONFLICT");
      return current;
    }
    if (current.status !== "RESERVED") throw new Error("BUDGET_RESERVATION_NOT_ACTIVE");
    if (current.costState === "FREE" && value.actualUsd !== 0) throw new Error("BUDGET_FREE_COMMIT_CONFLICT");
    mergeCostStateReceipt({ costState: current.costState ?? "KNOWN" }, value.usageReceipt, current.costState ?? "KNOWN");
    if (value.actualUsd > current.reservedUsd) {
      const intentAllocated = allocated([...this.entries.values()].filter((entry) => entry.id !== current.id && entry.intentRef === current.intentRef && entry.status !== "RELEASED"));
      const scopeAllocated = allocated([...this.entries.values()].filter((entry) => entry.id !== current.id && entry.budgetScopeRef === current.budgetScopeRef && entry.status !== "RELEASED"));
      // See the PostgreSQL adapter: actual billable usage is never dropped.
      // The committed overrun makes every later reservation fail closed.
      void intentAllocated;
      void scopeAllocated;
    }
    const committed = freeze({ ...current, status: "COMMITTED" as const, reservedUsd: Math.max(current.reservedUsd, value.actualUsd), committedUsd: value.actualUsd, inputTokens: value.inputTokens, outputTokens: value.outputTokens, reservationDisposition: "REPLAY" as const, ...(value.providerRequestId ? { providerRequestId: value.providerRequestId } : {}) });
    this.entries.set(value.reservationKey, committed);
    return committed;
  }

  async release(input: { reservationKey: string; dispatchProvenAbsent: boolean }) {
    if (!input.dispatchProvenAbsent) throw new Error("BUDGET_RELEASE_REQUIRES_NO_DISPATCH_PROOF");
    const current = this.entries.get(input.reservationKey);
    if (!current) throw new Error("BUDGET_RESERVATION_NOT_FOUND");
    if (current.status === "RELEASED") return current;
    if (current.status !== "RESERVED") throw new Error("BUDGET_RESERVATION_NOT_RELEASABLE");
    const released = freeze({ ...current, status: "RELEASED" as const, reservationDisposition: "REPLAY" as const });
    this.entries.set(input.reservationKey, released);
    return released;
  }
}

function validateReserve(input: BudgetReserveInput) {
  if (![input.intentRef, input.budgetScopeRef, input.operation, input.provider, input.policyVersion, input.reservationKey].every(safeRef) || !Number.isSafeInteger(input.ordinal) || input.ordinal < 1) throw new Error("BUDGET_RESERVATION_INVALID");
  if ([input.runId, input.cohortId, input.mutationIntentId].some((value) => value !== undefined && !safeRef(value))) throw new Error("BUDGET_RESERVATION_INVALID");
  const projectedUsd = money(input.projectedUsd), budgetLimitUsd = money(input.budgetLimitUsd), budgetScopeLimitUsd = money(input.budgetScopeLimitUsd), requestCeilingUsd = money(input.requestCeilingUsd);
  const costState = input.costState ?? "KNOWN";
  // Intent and cohort are independent caps. A deep-attempt envelope may be
  // larger than the shared cohort envelope; reserve() still checks both.
  if (!(["FREE", "KNOWN"] as const).includes(costState)
    || (costState === "FREE" ? projectedUsd !== 0 : projectedUsd <= 0)
    || budgetLimitUsd <= 0 || budgetScopeLimitUsd <= 0 || requestCeilingUsd <= 0) throw new Error("BUDGET_RESERVATION_INVALID");
  if (projectedUsd > requestCeilingUsd) throw new Error("REQUEST_COST_EXCEEDS_AUTHORIZATION_CEILING");
  return { ...input, projectedUsd, budgetLimitUsd, budgetScopeLimitUsd, requestCeilingUsd, costState };
}

function validateCommit(input: BudgetCommitInput) {
  if (!safeRef(input.reservationKey) || !finiteMoney(input.actualUsd) || !Number.isSafeInteger(input.inputTokens) || input.inputTokens < 0 || !Number.isSafeInteger(input.outputTokens) || input.outputTokens < 0 || input.providerRequestId && !safeRef(input.providerRequestId)) throw new Error("BUDGET_COMMIT_INVALID");
  return { ...input, actualUsd: money(input.actualUsd) };
}

function mergeCostStateReceipt(existing: unknown, supplied: unknown, costState: "FREE" | "KNOWN") {
  const suppliedReceipt = receipt(supplied);
  if (suppliedReceipt.costState !== undefined && suppliedReceipt.costState !== costState) throw new Error("BUDGET_COST_STATE_CONFLICT");
  return { ...receipt(existing), ...suppliedReceipt, costState };
}

function sameReservation(existing: BudgetReservation, input: ReturnType<typeof validateReserve>) {
  return existing.intentRef === input.intentRef && existing.runId === input.runId && existing.cohortId === input.cohortId && existing.mutationIntentId === input.mutationIntentId && existing.budgetScopeRef === input.budgetScopeRef && existing.operation === input.operation && existing.provider === input.provider && existing.ordinal === input.ordinal && existing.policyVersion === input.policyVersion && existing.reservedUsd === input.projectedUsd && existing.budgetLimitUsd === input.budgetLimitUsd && existing.budgetScopeLimitUsd === input.budgetScopeLimitUsd && (existing.costState ?? "KNOWN") === input.costState;
}

function row(value: { id: string; intentRef: string; runId: string | null; cohortId: string | null; mutationIntentId: string | null; budgetScopeRef: string; operation: string; provider: string; ordinal: number; policyVersion: string; reservationKey: string; status: string; budgetLimitUsd: unknown; budgetScopeLimitUsd: unknown; reservedUsd: unknown; committedUsd: unknown; providerRequestId: string | null; inputTokens: number; outputTokens: number; usageReceipt?: unknown; writerId: string; sourceLane: string }, reservationDisposition: BudgetReservation["reservationDisposition"] = "REPLAY"): BudgetReservation {
  if (!["RESERVED", "COMMITTED", "RELEASED"].includes(value.status)) throw new Error("BUDGET_LEDGER_STATE_INVALID");
  if (value.writerId !== "platform-budget-ledger" || value.sourceLane !== "VNEXT") throw new Error("BUDGET_LEDGER_PROVENANCE_INVALID");
  const costState = receipt(value.usageReceipt).costState === "FREE" ? "FREE" : "KNOWN";
  return freeze({ id: value.id, intentRef: value.intentRef, ...(value.runId ? { runId: value.runId } : {}), ...(value.cohortId ? { cohortId: value.cohortId } : {}), ...(value.mutationIntentId ? { mutationIntentId: value.mutationIntentId } : {}), budgetScopeRef: value.budgetScopeRef, operation: value.operation, provider: value.provider, ordinal: value.ordinal, policyVersion: value.policyVersion, reservationKey: value.reservationKey, status: value.status as BudgetReservation["status"], budgetLimitUsd: Number(value.budgetLimitUsd), budgetScopeLimitUsd: Number(value.budgetScopeLimitUsd), reservedUsd: Number(value.reservedUsd), committedUsd: Number(value.committedUsd), ...(value.providerRequestId ? { providerRequestId: value.providerRequestId } : {}), inputTokens: value.inputTokens, outputTokens: value.outputTokens, reservationDisposition, writerId: "platform-budget-ledger", sourceLane: "VNEXT", costState });
}

function receipt(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

function allocated(entries: Array<{ status: string; reservedUsd: unknown; committedUsd: unknown }>) {
  return entries.reduce((sum, entry) => sum + (entry.status === "COMMITTED" ? Number(entry.committedUsd) : Number(entry.reservedUsd)), 0);
}

function assertIntentBudgetPolicy(
  entries: Array<{
    budgetLimitUsd: unknown; budgetScopeRef: string; policyVersion: string;
    runId?: string | null; cohortId?: string | null;
  }>,
  value: ReturnType<typeof validateReserve>,
) {
  if (entries.some((entry) => Number(entry.budgetLimitUsd) !== value.budgetLimitUsd
    || entry.policyVersion !== value.policyVersion
    || (entry.runId ?? undefined) !== value.runId
    || (entry.cohortId ?? undefined) !== value.cohortId)) {
    throw new Error("BUDGET_POLICY_CONFLICT");
  }
  if (entries.some((entry) => entry.budgetScopeRef !== value.budgetScopeRef)) {
    throw new Error("BUDGET_SCOPE_BINDING_CONFLICT");
  }
}

function assertScopeBudgetPolicy(
  entries: Array<{ status: string; reservedUsd: unknown; committedUsd: unknown; budgetScopeLimitUsd: unknown; policyVersion: string; cohortId?: string | null }>,
  value: ReturnType<typeof validateReserve>,
) {
  const budgetBearingEntries = entries.filter((entry) => money(allocated([entry])) > 0);
  if (budgetBearingEntries.some((entry) => Number(entry.budgetScopeLimitUsd) !== value.budgetScopeLimitUsd
    || entry.policyVersion !== value.policyVersion
    || (entry.cohortId ?? undefined) !== value.cohortId)) {
    throw new Error("BUDGET_POLICY_CONFLICT");
  }
}

function budgetLockKeys(intentRef: string, budgetScopeRef: string) {
  return [...new Set([`budget-intent:${intentRef}`, `budget-scope:${budgetScopeRef}`])].sort();
}

function safeRef(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value); }
function finiteMoney(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function money(value: number) { if (!finiteMoney(value)) throw new Error("BUDGET_AMOUNT_INVALID"); return Number(value.toFixed(6)); }
function freeze<T extends object>(value: T): Readonly<T> { return Object.freeze(value); }
