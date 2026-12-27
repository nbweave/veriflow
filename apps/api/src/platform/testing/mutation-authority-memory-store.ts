import { vi, type Mock } from "vitest";

/**
 * In-memory stand-in for the Prisma tables that mutation admission and dispatch settlement read and write
 * (platform-mutation-admission.ts: PrismaMutationAdmission.admit, settleMutationDispatchTx,
 * settleMutationReconciliationTx). Test support only.
 *
 * Unlike the call-recording doubles in platform-mutation-admission.test.ts, which answer every query with the same
 * row, this store evaluates the query the code under test actually sends:
 * - where: scalar equality (Date by instant), null, `in`, `notIn`, `not`, `gt`/`gte`/`lt`/`lte`, `hasEvery`, `has`,
 *   JSON `path` + `equals`, nested to-one relation filters, compound unique keys, AND / OR / NOT;
 * - select / include over the declared to-one relations and adapter binding lists, orderBy and take;
 * - the schema's unique constraints on create and update (multiple NULLs allowed, as in PostgreSQL) and the column
 *   defaults the code relies on (schema.prisma);
 * - $transaction rolls every table back when its callback throws.
 *
 * It does not model concurrency, isolation levels or advisory locks: $executeRaw only records the lock key. Any
 * model, operation or operator not listed here throws, so a gap in the harness fails a test instead of passing it.
 *
 * Known fidelity limits (independent review, 2026-11-02): an unknown COLUMN name is not rejected (it reads as NULL, so
 * `{ typo: null }` matches every row); `not` / `notIn` / NOT include NULL-valued rows, unlike SQL `<>`; `create` does
 * not enforce NOT NULL, foreign keys or enums; `$transaction` hands the callback the same client. A refusal proven
 * here is therefore stronger evidence than an admission. None of these paths is used by the current cases.
 */

type Row = Record<string, unknown>;
/** A forward FK, or a reverse FK on the child (the binding list is the sole to-many projection). */
type Relation = Readonly<{ model: string; foreignKey: string; reverse?: boolean; many?: boolean }>;
type ModelSpec = Readonly<{
  unique: ReadonlyArray<ReadonlyArray<string>>;
  relations?: Readonly<Record<string, Relation>>;
  defaults?: () => Row;
}>;

const MODELS = {
  platformRunEvent: { unique: [["id"]] },
  project: { unique: [["id"]] },
  projectRun: { unique: [["id"]], relations: { project: { model: "project", foreignKey: "projectId" } } },
  targetLink: { unique: [["id"]] },
  placementConveyor: {
    unique: [["id"]],
    relations: {
      targetLink: { model: "targetLink", foreignKey: "targetLinkId" },
      projectRun: { model: "projectRun", foreignKey: "projectRunId" },
    },
  },
  adapter: { unique: [["id"]] },
  adapterPlatformBinding: { unique: [["id"], ["domain", "adapterId"]] },
  vNextAdapterApproval: { unique: [["id"], ["adapterVersionId"]] },
  adapterVersion: {
    unique: [["id"], ["adapterId", "version"]],
    relations: {
      adapter: { model: "adapter", foreignKey: "adapterId" },
      bindings: { model: "adapterPlatformBinding", foreignKey: "adapterVersionId", reverse: true, many: true },
      vnextApproval: { model: "vNextAdapterApproval", foreignKey: "adapterVersionId", reverse: true },
    },
  },
  placementConveyorAttempt: {
    unique: [["id"], ["platformRunId"]],
    relations: {
      conveyor: { model: "placementConveyor", foreignKey: "conveyorId" },
      adapterVersion: { model: "adapterVersion", foreignKey: "adapterVersionId" },
    },
  },
  site: { unique: [["id"]] },
  sitePermissionEvidence: { unique: [["id"]] },
  vNextAdapterCandidateDraft: { unique: [["id"]] },
  placementMutationIntent: {
    unique: [["id"], ["idempotencyKey"], ["runId", "mutationGeneration"], ["fulfillmentRef", "operation", "logicalMutationOrdinal"], ["executionGrantId"], ["budgetReservationId"]],
    relations: { targetLink: { model: "targetLink", foreignKey: "targetLinkId" } },
    // schema.prisma model PlacementMutationIntent
    defaults: () => ({
      platformAccountId: null, targetLinkId: null, operation: "PLACEMENT_WRITE", logicalMutationOrdinal: 1, observationId: null, currentEvidenceHash: null,
      executionGrantId: null, budgetReservationId: null, subjectRef: null, targetRef: null, contextGeneration: 1, cohortId: null,
      writerId: "legacy:PlacementMutationIntent", sourceLane: "LEGACY", policyVersion: null, dispatchReceiptRef: null, settlementReceiptRef: null,
      status: "PREPARED", dispatchedAt: null, reconciledAt: null, reconciliationCode: null,
    }),
  },
  budgetLedgerEntry: {
    unique: [["id"], ["reservationKey"], ["intentRef", "operation", "provider", "ordinal"]],
    // schema.prisma model BudgetLedgerEntry
    defaults: () => ({
      runId: null, cohortId: null, mutationIntentId: null, ordinal: 1, status: "RESERVED", committedUsd: 0, providerRequestId: null,
      inputTokens: 0, outputTokens: 0, usageReceipt: null, reservedAt: new Date(), committedAt: null, releasedAt: null,
      writerId: "legacy:BudgetLedgerEntry", sourceLane: "LEGACY",
    }),
  },
} as const satisfies Record<string, ModelSpec>;

export type MemoryModelName = keyof typeof MODELS;
type ModelName = MemoryModelName;
type Query = Readonly<{
  where?: Row;
  select?: Row;
  include?: Row;
  orderBy?: Row | Row[];
  take?: number;
  data?: Row;
}>;
type Operation = "findUnique" | "findFirst" | "findMany" | "create" | "update" | "updateMany";
type ModelClient = Record<Operation, Mock<(query: Query) => Promise<any>>>;
export type MemoryClient = Record<ModelName, ModelClient> & {
  $executeRaw: Mock<(sql: { values?: unknown[] }) => Promise<number>>;
  $transaction: Mock<(callback: (tx: MemoryClient) => Promise<unknown>, options?: unknown) => Promise<unknown>>;
};

export class MemoryStoreError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

export function createMutationAuthorityMemoryStore() {
  let tables = emptyTables();
  let sequence = 0;
  const locks: unknown[] = [];

  const spec = (model: ModelName): ModelSpec => MODELS[model];
  const relationOf = (model: ModelName, key: string): Relation | undefined => (spec(model).relations as Record<string, Relation> | undefined)?.[key];
  const resolve = (relation: Relation, row: Row): Row | null => {
    if (relation.many) throw new MemoryStoreError("memory store: list relation filters are unsupported");
    if (relation.reverse) return tables[relation.model as ModelName].find((candidate) => candidate[relation.foreignKey] === row.id) ?? null;
    const key = row[relation.foreignKey];
    if (key === null || key === undefined) return null;
    return tables[relation.model as ModelName].find((candidate) => candidate.id === key) ?? null;
  };

  function compoundUnique(model: ModelName, key: string, condition: unknown): ReadonlyArray<string> | undefined {
    if (!plainObject(condition)) return undefined;
    return spec(model).unique.find((fields) => fields.length > 1 && fields.join("_") === key);
  }

  function matches(model: ModelName, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    for (const [key, condition] of Object.entries(where)) {
      if (condition === undefined) continue;
      if (key === "AND") {
        if (!(Array.isArray(condition) ? condition : [condition]).every((item) => matches(model, row, item as Row))) return false;
        continue;
      }
      if (key === "OR") {
        if (!Array.isArray(condition) || !condition.some((item) => matches(model, row, item as Row))) return false;
        continue;
      }
      if (key === "NOT") {
        if ((Array.isArray(condition) ? condition : [condition]).some((item) => matches(model, row, item as Row))) return false;
        continue;
      }
      const relation = relationOf(model, key);
      if (relation) {
        const related = resolve(relation, row);
        if (condition === null) {
          if (related !== null) return false;
          continue;
        }
        if (!plainObject(condition)) throw new MemoryStoreError(`memory store: unsupported relation filter ${model}.${key}`);
        const nested = "is" in condition ? condition.is as Row | null : condition;
        if (nested === null ? related !== null : !related || !matches(relation.model as ModelName, related, nested)) return false;
        continue;
      }
      const compound = compoundUnique(model, key, condition);
      if (compound) {
        if (!compound.every((field) => valueMatches(row[field], (condition as Row)[field]))) return false;
        continue;
      }
      if (!valueMatches(row[key], condition)) return false;
    }
    return true;
  }

  /** Checks a where clause's shape once, independent of the rows, so an unsupported filter fails even on an empty table. */
  function validateWhere(model: ModelName, where: Row | undefined) {
    for (const [key, condition] of Object.entries(where ?? {})) {
      if (condition === undefined) continue;
      if (key === "AND" || key === "OR" || key === "NOT") {
        if (key === "OR" && !Array.isArray(condition)) throw new MemoryStoreError("memory store: OR takes an array");
        for (const item of Array.isArray(condition) ? condition : [condition]) validateWhere(model, item as Row);
        continue;
      }
      const relation = relationOf(model, key);
      if (relation) {
        if (relation.many) throw new MemoryStoreError(`memory store: unsupported list relation filter ${model}.${key}`);
        if (condition === null) continue;
        if (!plainObject(condition)) throw new MemoryStoreError(`memory store: unsupported relation filter ${model}.${key}`);
        const nested = "is" in condition ? condition.is as Row | null : condition;
        if (nested !== null) validateWhere(relation.model as ModelName, nested);
        continue;
      }
      if (compoundUnique(model, key, condition)) continue;
      validateFilter(condition);
    }
  }

  function assertUniqueWhere(model: ModelName, where: Row | undefined) {
    const keys = Object.entries(where ?? {}).filter(([, value]) => value !== undefined).map(([key]) => key);
    const unique = spec(model).unique.some((fields) => fields.length === 1 ? keys.includes(fields[0]!) : keys.includes(fields.join("_")));
    if (!unique) throw new MemoryStoreError(`memory store: ${model}.findUnique/update needs a unique key, got ${keys.join(",") || "none"}`);
  }

  function projectRelation(relation: Relation, row: Row, choice: unknown): unknown {
    const nested = choice === true ? {} : choice as Row;
    for (const key of Object.keys(nested)) if (key !== "select" && key !== "include") {
      throw new MemoryStoreError(`memory store: unsupported relation projection ${key}`);
    }
    const projectRow = (related: Row) => project(relation.model as ModelName, related, nested.select as Row | undefined, nested.include as Row | undefined);
    if (relation.many) return tables[relation.model as ModelName]
      .filter((candidate) => candidate[relation.foreignKey] === row.id).map(projectRow);
    const related = resolve(relation, row);
    return related ? projectRow(related) : null;
  }

  function project(model: ModelName, row: Row, select?: Row, include?: Row): Row {
    if (select) {
      const out: Row = {};
      for (const [key, choice] of Object.entries(select)) {
        if (!choice) continue;
        const relation = relationOf(model, key);
        if (relation) {
          out[key] = projectRelation(relation, row, choice);
        } else if (choice === true) {
          out[key] = key in row ? clone(row[key]) : null;
        } else {
          throw new MemoryStoreError(`memory store: ${model}.${key} is not a declared relation`);
        }
      }
      return out;
    }
    const out = clone(row) as Row;
    for (const [key, choice] of Object.entries(include ?? {})) {
      if (!choice) continue;
      const relation = relationOf(model, key);
      if (!relation) throw new MemoryStoreError(`memory store: ${model}.${key} is not a declared relation`);
      out[key] = projectRelation(relation, row, choice);
    }
    return out;
  }

  function assertUniqueConstraints(model: ModelName, row: Row, self?: Row) {
    for (const fields of spec(model).unique) {
      if (fields.some((field) => row[field] === null || row[field] === undefined)) continue;
      const clash = tables[model].find((other) => other !== self && fields.every((field) => sameValue(other[field], row[field])));
      if (clash) throw new MemoryStoreError(`memory store: unique constraint failed on ${model}(${fields.join(", ")})`, "P2002");
    }
  }

  function applyData(row: Row, data: Row): Row {
    const next: Row = { ...row };
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (plainObject(value) && ("increment" in value || "decrement" in value || "set" in value)) {
        if ("set" in value) next[key] = clone(value.set);
        else next[key] = Number(row[key] ?? 0) + Number("increment" in value ? value.increment : -Number(value.decrement));
        continue;
      }
      next[key] = clone(value);
    }
    next.updatedAt = new Date();
    return next;
  }

  function sorted(rows: Row[], orderBy: Row | Row[] | undefined) {
    const orders = orderBy === undefined ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
    return [...rows].sort((left, right) => {
      for (const order of orders) {
        for (const [key, direction] of Object.entries(order)) {
          if (direction !== "asc" && direction !== "desc") throw new MemoryStoreError(`memory store: unsupported orderBy ${key}`);
          const compared = compare(left[key], right[key]);
          if (compared) return direction === "asc" ? compared : -compared;
        }
      }
      return 0;
    });
  }

  function filterRows(model: ModelName, where: Row | undefined) {
    validateWhere(model, where);
    return tables[model].filter((row) => matches(model, row, where));
  }

  function operations(model: ModelName): Record<Operation, (query: Query) => Promise<any>> {
    return {
      async findUnique(query) {
        assertUniqueWhere(model, query.where);
        const found = filterRows(model, query.where);
        if (found.length > 1) throw new MemoryStoreError(`memory store: ${model}.findUnique matched ${found.length} rows`);
        return found[0] ? project(model, found[0], query.select, query.include) : null;
      },
      async findFirst(query) {
        const found = sorted(filterRows(model, query.where), query.orderBy);
        return found[0] ? project(model, found[0], query.select, query.include) : null;
      },
      async findMany(query) {
        const found = sorted(filterRows(model, query.where), query.orderBy);
        return found.slice(0, query.take ?? found.length).map((row) => project(model, row, query.select, query.include));
      },
      async create(query) {
        const row = insert(model, query.data ?? {});
        return project(model, row, query.select, query.include);
      },
      async update(query) {
        assertUniqueWhere(model, query.where);
        const found = filterRows(model, query.where);
        if (found.length !== 1) throw new MemoryStoreError(`memory store: ${model}.update found ${found.length} rows`, "P2025");
        const current = found[0]!;
        const next = applyData(current, query.data ?? {});
        assertUniqueConstraints(model, next, current);
        tables[model] = tables[model].map((row) => row === current ? next : row);
        return project(model, next, query.select, query.include);
      },
      async updateMany(query) {
        const found = filterRows(model, query.where);
        for (const current of found) {
          const next = applyData(current, query.data ?? {});
          assertUniqueConstraints(model, next, current);
          tables[model] = tables[model].map((row) => row === current ? next : row);
        }
        return { count: found.length };
      },
    };
  }

  function insert(model: ModelName, data: Row): Row {
    const now = new Date();
    const row: Row = { ...(spec(model).defaults?.() ?? {}), createdAt: now, updatedAt: now, ...clone(data) as Row };
    if (row.id === undefined || row.id === null) row.id = `${model}-${++sequence}`;
    assertUniqueConstraints(model, row);
    tables[model] = [...tables[model], row];
    return row;
  }

  const client = {} as MemoryClient;
  for (const model of Object.keys(MODELS) as ModelName[]) {
    const implementations = operations(model);
    client[model] = Object.fromEntries((Object.keys(implementations) as Operation[])
      .map((operation) => [operation, vi.fn(implementations[operation])])) as ModelClient;
  }
  client.$executeRaw = vi.fn(async (sql: { values?: unknown[] }) => {
    locks.push(sql?.values?.[0]);
    return 1;
  });
  client.$transaction = vi.fn(async (callback: (tx: MemoryClient) => Promise<unknown>, _options?: unknown) => {
    if (typeof callback !== "function") throw new MemoryStoreError("memory store: only interactive transactions are supported");
    const snapshot = cloneTables(tables);
    try {
      return await callback(client);
    } catch (error) {
      tables = snapshot;
      throw error;
    }
  });

  return {
    /** The Prisma-shaped client and transaction client (the same object, as an interactive transaction hands it). */
    client,
    /** Advisory-lock keys taken through $executeRaw, in order. */
    locks,
    /** Seeds a row with the model's defaults and unique constraints, without recording a client call. */
    seed(model: ModelName, data: Row) { return clone(insert(model, data)) as Row; },
    /** Changes a seeded row in place, without recording a client call. */
    patch(model: ModelName, id: string, data: Row) {
      const current = tables[model].find((row) => row.id === id);
      if (!current) throw new MemoryStoreError(`memory store: no ${model} ${id} to patch`);
      const next = applyData(current, data);
      assertUniqueConstraints(model, next, current);
      tables[model] = tables[model].map((row) => row === current ? next : row);
    },
    /** A copy of every row of a model, in insertion order. */
    rows(model: ModelName) { return tables[model].map((row) => clone(row) as Row); },
    /** A copy of one row by id, or undefined. */
    row(model: ModelName, id: string) {
      const found = tables[model].find((row) => row.id === id);
      return found ? clone(found) as Row : undefined;
    },
  };
}

function emptyTables(): Record<ModelName, Row[]> {
  return Object.fromEntries(Object.keys(MODELS).map((model) => [model, []])) as unknown as Record<ModelName, Row[]>;
}

function cloneTables(tables: Record<ModelName, Row[]>): Record<ModelName, Row[]> {
  return Object.fromEntries(Object.entries(tables).map(([model, rows]) => [model, rows.map((row) => clone(row) as Row)])) as Record<ModelName, Row[]>;
}

function plainObject(value: unknown): value is Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function clone(value: unknown): unknown {
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(clone);
  if (plainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
  return value;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left instanceof Date || right instanceof Date) return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  return left === right;
}

function compare(left: unknown, right: unknown): number {
  const value = (item: unknown) => item instanceof Date ? item.getTime() : item;
  const a = value(left);
  const b = value(right);
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  return (a as number | string) < (b as number | string) ? -1 : 1;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left instanceof Date || right instanceof Date) return sameValue(left, right);
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
  }
  if (plainObject(left) && plainObject(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every((key) => deepEqual(left[key], right[key]));
  }
  return left === right;
}

const OPERATORS = new Set(["equals", "not", "in", "notIn", "lt", "lte", "gt", "gte", "hasEvery", "has", "path"]);

/** Throws for a column filter this store does not model. */
function validateFilter(condition: unknown) {
  if (condition === null || condition === undefined || condition instanceof Date || typeof condition !== "object") return;
  if (Array.isArray(condition)) throw new MemoryStoreError("memory store: a bare array is not a Prisma filter");
  const filter = condition as Row;
  const unknown = Object.keys(filter).filter((key) => !OPERATORS.has(key));
  if (unknown.length) throw new MemoryStoreError(`memory store: unsupported filter operator(s) ${unknown.join(",")}`);
  if ("path" in filter && (!Array.isArray(filter.path) || !("equals" in filter))) throw new MemoryStoreError("memory store: a JSON path filter needs path and equals");
  for (const operator of ["in", "notIn", "hasEvery"]) {
    if (filter[operator] !== undefined && !Array.isArray(filter[operator])) throw new MemoryStoreError(`memory store: ${operator} takes an array`);
  }
  if (plainObject(filter.not)) validateFilter(filter.not);
}

/** One column against one Prisma filter value. A column the row does not carry reads as NULL, as PostgreSQL would. */
function valueMatches(raw: unknown, condition: unknown): boolean {
  const value = raw === undefined ? null : raw;
  if (condition === null) return value === null;
  if (condition instanceof Date || typeof condition !== "object") return sameValue(value, condition);
  validateFilter(condition);
  const filter = condition as Row;
  if ("path" in filter) {
    let cursor: unknown = value;
    for (const segment of filter.path as string[]) cursor = plainObject(cursor) ? cursor[segment] : undefined;
    return deepEqual(cursor, filter.equals);
  }
  for (const [operator, operand] of Object.entries(filter)) {
    if (operand === undefined) continue;
    switch (operator) {
      case "equals": if (!(operand === null ? value === null : deepEqual(value, operand))) return false; break;
      case "not": if (plainObject(operand) ? valueMatches(value, operand) : operand === null ? value === null : sameValue(value, operand)) return false; break;
      case "in": if (!(operand as unknown[]).some((item) => sameValue(value, item))) return false; break;
      case "notIn": if ((operand as unknown[]).some((item) => sameValue(value, item))) return false; break;
      case "lt": if (value === null || compare(value, operand) >= 0) return false; break;
      case "lte": if (value === null || compare(value, operand) > 0) return false; break;
      case "gt": if (value === null || compare(value, operand) <= 0) return false; break;
      case "gte": if (value === null || compare(value, operand) < 0) return false; break;
      case "hasEvery": if (!Array.isArray(value) || !(operand as unknown[]).every((item) => value.includes(item))) return false; break;
      case "has": if (!Array.isArray(value) || !value.includes(operand)) return false; break;
      default: throw new MemoryStoreError(`memory store: unsupported filter operator ${operator}`);
    }
  }
  return true;
}
