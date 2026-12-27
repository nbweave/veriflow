import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createE2eDevTestMailbox,
  destroyE2eDevTestMailbox,
  E2E_DEV_MAILBOX_EMAIL,
  E2E_DEV_MAILBOX_NOTES,
  E2E_DEV_MAILBOX_PASSWORD,
  E2E_DEV_MAILBOX_SOURCE,
  E2eDevBootstrapError,
  type E2eDevMailboxPrisma,
  formatE2eDevMailboxBootstrapOutput
} from "./e2e-dev-mailbox-bootstrap";

type EmailStatus = "available" | "reserved" | "used" | "failed" | "disabled";
type EmailWhere = Partial<Omit<EmailRow, "secretRef">> & { secretRef?: string | null | { not: null } };

interface EmailRow {
  id: string;
  email: string;
  provider: string | null;
  status: EmailStatus;
  projectId: string | null;
  secretRef: string | null;
  sourceFile: string | null;
  notes: string | null;
}

let tempSecretsDir: string;
let previousSecretsDir: string | undefined;

beforeEach(async () => {
  previousSecretsDir = process.env.SECRETS_DIR;
  tempSecretsDir = await mkdtemp(join(tmpdir(), "veriflow-e2e-mailbox-"));
  process.env.SECRETS_DIR = tempSecretsDir;
});

afterEach(async () => {
  if (previousSecretsDir === undefined) delete process.env.SECRETS_DIR;
  else process.env.SECRETS_DIR = previousSecretsDir;
  await rm(tempSecretsDir, { recursive: true, force: true });
});

describe("E2E developer mailbox bootstrap", () => {
  it("create creates one mailbox", async () => {
    const harness = createEmailAccountHarness();

    const result = await createE2eDevTestMailbox(harness.prisma, devEnv());

    expect(result).toEqual({ status: "READY", created: true, availableWithSecretRef: 1 });
    expect(harness.rows).toHaveLength(1);
    expect(harness.rows[0]).toMatchObject({
      email: E2E_DEV_MAILBOX_EMAIL,
      provider: "local.test",
      status: "available",
      projectId: null,
      sourceFile: E2E_DEV_MAILBOX_SOURCE,
      notes: E2E_DEV_MAILBOX_NOTES
    });
    expect(harness.rows[0].secretRef).toMatch(/^email_[a-f0-9]{24}$/);
  });

  it("second create is idempotent", async () => {
    const harness = createEmailAccountHarness();
    await createE2eDevTestMailbox(harness.prisma, devEnv());
    harness.rows[0].status = "used";
    harness.rows[0].projectId = "project-1";

    const result = await createE2eDevTestMailbox(harness.prisma, devEnv());

    expect(result).toEqual({ status: "READY", created: false, availableWithSecretRef: 1 });
    expect(harness.rows).toHaveLength(1);
    expect(harness.rows[0]).toMatchObject({ status: "available", projectId: null });
  });

  it("destroy removes only fixture mailbox", async () => {
    const harness = createEmailAccountHarness([
      {
        id: "email-other",
        email: "operator@example.test",
        provider: "example.test",
        status: "available",
        projectId: null,
        secretRef: "email_other",
        sourceFile: "manual-import.txt",
        notes: "Imported from legacy email file"
      }
    ]);
    await createE2eDevTestMailbox(harness.prisma, devEnv());

    const result = await destroyE2eDevTestMailbox(harness.prisma, devEnv());

    expect(result).toEqual({ status: "DESTROYED", deleted: true, availableWithSecretRef: 0 });
    expect(harness.rows).toHaveLength(1);
    expect(harness.rows[0].email).toBe("operator@example.test");
  });

  it("destroy is idempotent", async () => {
    const harness = createEmailAccountHarness();

    const first = await destroyE2eDevTestMailbox(harness.prisma, devEnv());
    const second = await destroyE2eDevTestMailbox(harness.prisma, devEnv());

    expect(first).toEqual({ status: "DESTROYED", deleted: false, availableWithSecretRef: 0 });
    expect(second).toEqual({ status: "DESTROYED", deleted: false, availableWithSecretRef: 0 });
    expect(harness.rows).toHaveLength(0);
  });

  it("production mode is rejected without the explicit dev bootstrap flag", async () => {
    const harness = createEmailAccountHarness();

    await expect(createE2eDevTestMailbox(harness.prisma, { NODE_ENV: "production" })).rejects.toMatchObject({
      code: "dev_bootstrap_disabled"
    });
    await expect(destroyE2eDevTestMailbox(harness.prisma, { NODE_ENV: "production" })).rejects.toBeInstanceOf(E2eDevBootstrapError);
  });

  it("production mode is rejected even with the explicit dev bootstrap flag", async () => {
    const harness = createEmailAccountHarness();

    await expect(createE2eDevTestMailbox(harness.prisma, { NODE_ENV: "production", E2E_DEV_BOOTSTRAP: "true" })).rejects.toMatchObject({
      code: "dev_bootstrap_disabled"
    });
  });

  it("explicit dev bootstrap flag allows a non-production runtime", async () => {
    const harness = createEmailAccountHarness();

    const result = await createE2eDevTestMailbox(harness.prisma, { E2E_DEV_BOOTSTRAP: "true" });

    expect(result).toEqual({ status: "READY", created: true, availableWithSecretRef: 1 });
  });

  it("emails.json is updated", async () => {
    const harness = createEmailAccountHarness();

    await createE2eDevTestMailbox(harness.prisma, devEnv());

    const registry = JSON.parse(await readFile(join(tempSecretsDir, "emails.json"), "utf8")) as Record<string, unknown>;
    const refs = Object.keys(registry);
    expect(refs).toHaveLength(1);
    expect(registry[refs[0]]).toMatchObject({
      email: E2E_DEV_MAILBOX_EMAIL,
      password: E2E_DEV_MAILBOX_PASSWORD,
      provider: "local.test"
    });
  });

  it("destroy removes the fixture EmailAccount and its secret", async () => {
    const harness = createEmailAccountHarness();
    await createE2eDevTestMailbox(harness.prisma, devEnv());
    const secretRef = harness.rows[0].secretRef;

    await destroyE2eDevTestMailbox(harness.prisma, devEnv());

    expect(harness.rows).toHaveLength(0);
    const registry = JSON.parse(await readFile(join(tempSecretsDir, "emails.json"), "utf8")) as Record<string, unknown>;
    expect(registry).not.toHaveProperty(secretRef ?? "");
  });

  it("does not output secrets", async () => {
    const harness = createEmailAccountHarness();

    const result = await createE2eDevTestMailbox(harness.prisma, devEnv());
    const output = formatE2eDevMailboxBootstrapOutput(result);

    expect(output).toBe(JSON.stringify({ status: "READY", created: true, availableWithSecretRef: 1 }, null, 2));
    expect(output).not.toContain(E2E_DEV_MAILBOX_EMAIL);
    expect(output).not.toContain(E2E_DEV_MAILBOX_PASSWORD);
    expect(output).not.toContain(harness.rows[0].secretRef ?? "missing-secret-ref");
    expect(output).not.toContain("email_");
  });

  it("refuses to overwrite an existing non-fixture EmailAccount", async () => {
    const harness = createEmailAccountHarness([
      {
        id: "email-existing",
        email: E2E_DEV_MAILBOX_EMAIL,
        provider: "local.test",
        status: "available",
        projectId: null,
        secretRef: "email_existing",
        sourceFile: "manual-import.txt",
        notes: "Imported from legacy email file"
      }
    ]);

    await expect(createE2eDevTestMailbox(harness.prisma, devEnv())).rejects.toMatchObject({
      code: "mailbox_identity_conflict"
    });
    expect(harness.rows).toHaveLength(1);
    expect(harness.rows[0].sourceFile).toBe("manual-import.txt");
  });
});

function devEnv() {
  return { NODE_ENV: "development" };
}

function createEmailAccountHarness(initialRows: EmailRow[] = []) {
  const rows = initialRows.map((row) => ({ ...row }));
  let nextId = rows.length + 1;

  const findUnique = vi.fn(async (args: { where: { email: string } }) => rows.find((row) => row.email === args.where.email) ?? null);
  const upsert = vi.fn(async (args: { where: { email: string }; update: Partial<EmailRow>; create: Omit<EmailRow, "id" | "projectId"> }) => {
    const existing = rows.find((row) => row.email === args.where.email);
    if (existing) {
      Object.assign(existing, withoutUndefined(args.update));
      return existing;
    }
    const created: EmailRow = { id: `email-${nextId++}`, projectId: null, ...args.create };
    rows.push(created);
    return created;
  });
  const count = vi.fn(async (args?: { where?: EmailWhere }) => rows.filter((row) => matchesWhere(row, args?.where)).length);
  const deleteMock = vi.fn(async (args: { where: { id: string } }) => {
    const index = rows.findIndex((row) => row.id === args.where.id);
    if (index < 0) throw new Error("EmailAccount not found");
    const [deleted] = rows.splice(index, 1);
    return deleted;
  });

  return {
    rows,
    prisma: {
      emailAccount: {
        findUnique,
        upsert,
        count,
        delete: deleteMock
      }
    } as unknown as E2eDevMailboxPrisma
  };
}

function withoutUndefined<T extends Record<string, unknown>>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<EmailRow>;
}

function matchesWhere(row: EmailRow, where?: EmailWhere) {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (key === "secretRef" && isNotNullFilter(expected)) {
      if (row.secretRef === null) return false;
      continue;
    }
    if (row[key as keyof EmailRow] !== expected) return false;
  }
  return true;
}

function isNotNullFilter(value: unknown): value is { not: null } {
  return Boolean(value && typeof value === "object" && "not" in value && value.not === null);
}
