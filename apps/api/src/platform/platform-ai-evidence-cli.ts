import type { Type } from "@nestjs/common";
import { PlatformAiAdapterFactory, type EvidenceRedraftPreflight } from "./platform-ai-adapter-factory";
import type { PlatformFlagsService } from "./platform-flags";
import { formatCliError } from "./platform-anonymous-enrichment-cli";

type CliApp = { get<T = unknown>(token: unknown): T; close(): Promise<void> };
type CliIo = { stdout(message: string): void; stderr(message: string): void };
type CliDependencies = {
  createApplicationContext(): Promise<CliApp>;
  services: { factory: Type<PlatformAiAdapterFactory>; flags: Type<PlatformFlagsService> };
  io?: CliIo;
  moduleName?: string;
  compiledEntrypoint?: string;
};

const APPROVED_DOMAINS = ["pad-fixture-a.example", "notepad-fixture-a.example"] as const;
const EXPECTED_EVIDENCE: Record<string, number> = { "pad-fixture-a.example": 16, "notepad-fixture-a.example": 49 };
const defaultIo: CliIo = { stdout: (message) => process.stdout.write(`${message}\n`), stderr: (message) => process.stderr.write(`${message}\n`) };

/**
 * Two deliberately separate modes.  Preflight is DB/configuration only; the
 * only path that can call the provider is the explicit --execute-ai branch.
 */
export async function runEvidenceRedraftCli(args: string[], dependencies: CliDependencies): Promise<number> {
  const io = dependencies.io ?? defaultIo;
  const diagnostic = args.includes("--diagnostic");
  const executeAi = args.includes("--execute-ai");
  const preflight = !executeAi;
  let app: CliApp | undefined;
  try {
    if (executeAi && args.includes("--preflight")) throw new CliUsageError("--preflight and --execute-ai cannot be combined");
    const domains = parseDomains(args, preflight, args.includes("--single-site"));
    app = await dependencies.createApplicationContext();
    const factory = app.get<PlatformAiAdapterFactory>(dependencies.services.factory);
    const flags = app.get<PlatformFlagsService>(dependencies.services.flags);
    const result = await factory.preflightEvidenceRedraft(domains, EXPECTED_EVIDENCE);
    if (diagnostic) io.stdout(safeJson(diagnosticOutput({ result, flags: flags.all(), moduleName: dependencies.moduleName, compiledEntrypoint: dependencies.compiledEntrypoint, preflight })));
    if (preflight) {
      io.stdout(safeJson({ mode: "preflight", providerCalls: 0, externalHttpRequests: 0, browserContexts: 0, queueJobs: 0, planned: result.sites.map(publicSite) }));
      return result.ready ? 0 : 1;
    }
    if (!result.ready) throw new CliUsageError("preflight_not_ready");
    const outcomes = [];
    for (const site of result.sites) {
      try {
        const draft = await factory.createEvidenceBackedDraft(site.siteId);
        outcomes.push({ domain: site.domain, draftId: draft.id, status: draft.status, providerRequestId: draft.providerRequestId, providerDurationMs: draft.providerDurationMs, inputTokens: draft.inputTokens, outputTokens: draft.outputTokens, estimatedCostUsd: decimal(draft.estimatedCostUsd), evidenceCoverage: draft.evidenceCoverage, finalConfidence: draft.finalConfidence, actionCount: actionCount(draft.proposedDsl), qualityMetrics: draft.qualityMetrics, sandboxEligible: Boolean((draft.qualityMetrics as { sandboxEligible?: boolean } | null)?.sandboxEligible) });
      } catch (error) {
        outcomes.push({ domain: site.domain, failure: providerFailure(error) });
      }
    }
    io.stdout(safeJson({ mode: "execute-ai", outcomes }));
    return outcomes.some((outcome) => "failure" in outcome) ? 1 : 0;
  } catch (error) {
    const failure = providerFailure(error);
    io.stderr(safeJson({ command: "platform:ai-evidence-pilot", error: app ? failure : { ...failure, category: "CLI_BOOTSTRAP_ERROR" } }));
    return 1;
  } finally {
    if (app) {
      try { await app.close(); } catch (closeError) { io.stderr(safeJson({ command: "platform:ai-evidence-pilot", closeError: providerFailure(closeError) })); }
    }
  }
}

export function providerFailure(error: unknown) {
  const formatted = formatCliError(error);
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const category = typeof value.category === "string" ? value.category : "UNKNOWN_ERROR";
  const status = typeof value.status === "number" ? value.status : undefined;
  const requestId = typeof value.requestId === "string" ? value.requestId.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 128) : undefined;
  return { category, ...formatted, ...(status ? { status } : {}), ...(requestId ? { requestId } : {}) };
}

function diagnosticOutput(input: { result: EvidenceRedraftPreflight; flags: Record<string, boolean>; moduleName?: string; compiledEntrypoint?: string; preflight: boolean }) {
  return {
    diagnostic: true,
    mode: input.preflight ? "preflight" : "execute-ai",
    compiledEntrypoint: input.compiledEntrypoint ? input.compiledEntrypoint.replace(/^.*\/dist\//, "dist/") : "compiled",
    loadedModule: input.moduleName ?? "AppModule",
    effectiveFeatureFlags: input.flags,
    providerReadiness: input.result.providerReadiness,
    modelIds: input.result.models,
    currentAdapterDraftCount: input.result.currentAdapterDraftCount,
    projectedCalls: input.result.projectedCalls,
    projectedMaximumCostUsd: input.result.projectedMaximumCostUsd,
    sites: input.result.sites.map((site) => ({ ...publicSite(site), enrichmentId: site.enrichmentId, contentHash: abbreviate(site.contentHash), plannedDraftRevisionKey: abbreviate(site.idempotencyKey) }))
  };
}

function parseDomains(args: string[], preflight: boolean, singleSiteExecution: boolean) {
  const domains: string[] = [];
  for (let index = 0; index < args.length; index += 1) if (args[index] === "--site") {
    const domain = args[index + 1]?.toLowerCase();
    if (!domain) throw new CliUsageError("--site requires a domain");
    domains.push(domain); index += 1;
  }
  const expected = [...APPROVED_DOMAINS];
  // A single-site preflight is intentionally DB/configuration-only.  It lets
  // an operator validate one candidate after a provider repair without
  // granting the execution mode permission to process a partial batch.
  if (preflight && domains.length === 1 && APPROVED_DOMAINS.includes(domains[0] as typeof APPROVED_DOMAINS[number])) return domains;
  if (singleSiteExecution && domains.length === 1 && domains[0] === "pad-fixture-a.example") return domains;
  if (domains.length !== expected.length || new Set(domains).size !== expected.length || expected.some((domain) => !domains.includes(domain))) throw new CliUsageError("exactly --site pad-fixture-a.example --site notepad-fixture-a.example is required");
  return expected;
}

function publicSite(site: EvidenceRedraftPreflight["sites"][number]) { return { domain: site.domain, siteId: site.siteId, enrichmentId: site.enrichmentId, evidenceCount: site.evidenceCount, contentHash: abbreviate(site.contentHash), ready: site.ready, blockers: site.blockers, idempotencyExists: site.idempotencyExists }; }
function abbreviate(value: string) { return value.length > 16 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value; }
function actionCount(value: unknown) { return value && typeof value === "object" && Array.isArray((value as { actions?: unknown[] }).actions) ? (value as { actions: unknown[] }).actions.length : 0; }
function decimal(value: unknown) { return value && typeof value === "object" && "toFixed" in value && typeof (value as { toFixed?: unknown }).toFixed === "function" ? (value as { toFixed: () => string }).toFixed() : value; }
function safeJson(value: unknown) { return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : decimal(item), 2); }
class CliUsageError extends Error { constructor(message: string) { super(message); this.name = "CliUsageError"; } }
