import { describe, expect, it, vi } from "vitest";
import { runAnonymousEnrichmentPilotCli, formatCliError } from "./platform-anonymous-enrichment-cli";
import { PlatformAnonymousEnrichmentService } from "./platform-anonymous-enrichment.service";
import { PlatformFlagsService } from "./platform-flags";

const basePlan = {
  selected: [{ id: "site-1", domain: "safe.example", url: "https://safe.example", notes: null, automationAllowed: false, priority: 1, policy: { blocked: false, uncertain: true, playwrightAllowed: false, reason: undefined } }],
  rejected: [{ id: "site-bad", domain: "bad domain", reason: "invalid_domain" }],
  counts: { candidates: 2, captchaExcluded: 0, queryEligible: 2, inspected: 2, selected: 1, rejected: 1 }
};

function harness(options: { bootstrapError?: Error; planError?: Error } = {}) {
  const stdout: string[] = []; const stderr: string[] = [];
  const enrich = vi.fn();
  const service = {
    planPilot: vi.fn(async () => { if (options.planError) throw options.planError; return basePlan; }),
    diagnostic: vi.fn(async () => ({ ...basePlan, databaseConnected: true, anonymousSiteEnrichmentTableAvailable: true, intakeBatch: { id: "pc_batch_20260803", exists: true } })),
    enrich
  };
  const flags = { all: vi.fn(() => ({ AI_READONLY_ENRICHMENT: true, AI_ADAPTER_GENERATION: false })) };
  const close = vi.fn(async () => undefined);
  return {
    stdout, stderr, service, enrich, close,
    dependencies: {
      createApplicationContext: vi.fn(async () => { if (options.bootstrapError) throw options.bootstrapError; return { get: (token: unknown) => token === PlatformAnonymousEnrichmentService ? service : flags, close }; }),
      services: { enrichment: PlatformAnonymousEnrichmentService, flags: PlatformFlagsService },
      io: { stdout: (message: string) => stdout.push(message), stderr: (message: string) => stderr.push(message) },
      env: { AI_ENRICHMENT_PILOT_LIMIT: "10" }
    }
  };
}

describe("anonymous enrichment CLI", () => {
  it("is DB-only by default and reports invalid candidates without crashing the batch", async () => {
    const test = harness(); test.service.diagnostic.mockResolvedValueOnce({ ...basePlan, selected: [{ ...basePlan.selected[0], notes: "token=must-not-appear" }], databaseConnected: true, anonymousSiteEnrichmentTableAvailable: true, intakeBatch: { id: "batch", exists: true } } as never); const fetchSpy = vi.fn(); vi.stubGlobal("fetch", fetchSpy);
    await expect(runAnonymousEnrichmentPilotCli(["--dry-run", "--diagnostic"], test.dependencies as never)).resolves.toBe(0);
    expect(test.service.enrich).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(test.stdout.join("\n")).toContain("invalid_domain");
    expect(test.stdout.join("\n")).not.toContain("must-not-appear");
    expect(test.close).toHaveBeenCalledOnce();
  });

  it("makes HTTP execution explicit and rejects contradictory modes", async () => {
    const test = harness();
    await expect(runAnonymousEnrichmentPilotCli(["--dry-run", "--execute-http"], test.dependencies as never)).resolves.toBe(1);
    expect(test.service.enrich).not.toHaveBeenCalled();
    expect(test.stderr.join("\n")).toContain("CliUsageError");
  });

  it("keeps bootstrap failure visible in sanitized stderr", async () => {
    const test = harness({ bootstrapError: Object.assign(new Error("DATABASE_URL=postgres://user:password@host/db unavailable"), { code: "P1001" }) });
    await expect(runAnonymousEnrichmentPilotCli(["--dry-run"], test.dependencies as never)).resolves.toBe(1);
    expect(test.stderr.join("\n")).toContain("P1001");
    expect(test.stderr.join("\n")).not.toContain("postgres://user:password");
  });

  it("preserves Prisma code and validation paths without sensitive values", () => {
    const prisma = formatCliError(Object.assign(new Error("table missing"), { name: "PrismaClientKnownRequestError", code: "P2021", meta: { table: "AnonymousSiteEnrichment", databaseUrl: "postgres://secret" } }));
    const validation = formatCliError(Object.assign(new Error("invalid configuration"), { issues: [{ path: ["AI_READONLY_ENRICHMENT"], message: "must be true or false" }] }));
    expect(prisma.code).toBe("P2021");
    expect(JSON.stringify(prisma)).not.toContain("postgres://secret");
    expect(validation.validation).toEqual([{ path: "AI_READONLY_ENRICHMENT", message: "must be true or false" }]);
  });

  it("serializes BigInt and Decimal-like output safely", async () => {
    const test = harness();
    test.service.diagnostic.mockResolvedValueOnce({ ...basePlan, databaseConnected: true, anonymousSiteEnrichmentTableAvailable: true, intakeBatch: { id: "batch", exists: true }, counts: { ...basePlan.counts, candidates: BigInt(2) } } as never);
    await expect(runAnonymousEnrichmentPilotCli(["--dry-run", "--diagnostic"], test.dependencies as never)).resolves.toBe(0);
    expect(test.stdout.join("\n")).toContain('"2"');
  });

  it("always closes the application context after a command error", async () => {
    const test = harness({ planError: Object.assign(new Error("candidate validation failed"), { issues: [{ path: ["domain"], message: "invalid" }] }) });
    await expect(runAnonymousEnrichmentPilotCli(["--dry-run"], test.dependencies as never)).resolves.toBe(1);
    expect(test.close).toHaveBeenCalledOnce();
    expect(test.stderr.join("\n")).toContain('"domain"');
  });
});
