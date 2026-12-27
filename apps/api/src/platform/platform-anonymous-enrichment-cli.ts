import type { Type } from "@nestjs/common";
import type { PlatformAnonymousEnrichmentService } from "./platform-anonymous-enrichment.service";
import type { PlatformFlagsService } from "./platform-flags";

type CliApp = { get<T = unknown>(token: unknown): T; close(): Promise<void> };
type CliIo = { stdout(message: string): void; stderr(message: string): void };
type CliDependencies = {
  createApplicationContext(): Promise<CliApp>;
  services: { enrichment: Type<PlatformAnonymousEnrichmentService>; flags: Type<PlatformFlagsService> };
  io?: CliIo;
  env?: Record<string, string | undefined>;
  moduleName?: string;
};

const defaultIo: CliIo = { stdout: (message) => process.stdout.write(`${message}\n`), stderr: (message) => process.stderr.write(`${message}\n`) };

/**
 * Safe CLI boundary for anonymous enrichment.  Selection is always DB-only;
 * HTTP is opt-in and cannot be reached by --dry-run (or by default).
 */
export async function runAnonymousEnrichmentPilotCli(args: string[], dependencies: CliDependencies): Promise<number> {
  const io = dependencies.io ?? defaultIo;
  const env = dependencies.env ?? process.env;
  const diagnostic = args.includes("--diagnostic");
  const executeHttp = args.includes("--execute-http");
  const dryRun = !executeHttp;
  let app: CliApp | undefined;
  try {
    if (executeHttp && args.includes("--dry-run")) throw new CliUsageError("--dry-run and --execute-http cannot be combined");
    app = await dependencies.createApplicationContext();
    const enrichment = app.get<PlatformAnonymousEnrichmentService>(dependencies.services.enrichment);
    const flags = app.get<PlatformFlagsService>(dependencies.services.flags);
    const limit = parseLimit(env.AI_ENRICHMENT_PILOT_LIMIT);
    const diagnosticState = diagnostic
      ? await enrichment.diagnostic(limit, env.AI_ENRICHMENT_INTAKE_BATCH_ID ?? "pc_batch_20260803")
      : undefined;
    const plan = diagnosticState ?? await enrichment.planPilot(limit);
    const selected = plan.selected;
    if (diagnostic) {
      io.stdout(safeJson({
        diagnostic: true,
        loadedModule: dependencies.moduleName ?? "AppModule",
        dryRun,
        effectiveFeatureFlags: flags.all(),
        database: { connected: diagnosticState!.databaseConnected, anonymousSiteEnrichmentTableAvailable: diagnosticState!.anonymousSiteEnrichmentTableAvailable },
        intakeBatch: diagnosticState!.intakeBatch,
        selector: { counts: diagnosticState!.counts, rejected: diagnosticState!.rejected },
        limits: configuredLimits(env, limit),
        plannedDomains: selected.map((site) => site.domain),
        plannedDomainsCount: selected.length
      }));
    }
    if (dryRun) {
      io.stdout(safeJson({ dryRun: true, selected: selected.map(publicCandidate), rejected: plan.rejected, counts: plan.counts }));
      return 0;
    }
    const requested = (env.AI_ENRICHMENT_SITE_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    const sites = requested.length ? selected.filter((site) => requested.includes(site.id)) : selected;
    const results = [];
    for (const site of sites) {
      try { results.push(await enrichment.enrich(site.id)); }
      catch (error) { results.push({ siteId: site.id, mode: "http", httpStatus: null, evidenceCount: 0, blockedReason: "unknown_error", policyUncertain: true, error: formatCliError(error) }); }
    }
    io.stdout(safeJson({ dryRun: false, total: results.length, results: results.map((result) => ({ siteId: result.siteId, mode: result.mode, status: result.httpStatus, evidenceCount: result.evidenceCount, blockedReason: result.blockedReason, policyUncertain: result.policyUncertain })) }));
    return 0;
  } catch (error) {
    io.stderr(safeJson({ command: "platform:anonymous-enrichment-pilot", error: formatCliError(error) }));
    return 1;
  } finally {
    if (app) {
      try { await app.close(); } catch (closeError) { io.stderr(safeJson({ command: "platform:anonymous-enrichment-pilot", closeError: formatCliError(closeError) })); }
    }
  }
}

export function formatCliError(error: unknown) {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof value.code === "string" ? value.code : undefined;
  const meta = value.meta && typeof value.meta === "object" ? redact(value.meta) : undefined;
  const validation = extractValidation(error);
  return {
    name: typeof value.name === "string" ? value.name : "UnknownError",
    message: redactText(message),
    ...(code ? { code } : {}),
    ...(meta ? { meta } : {}),
    ...(validation.length ? { validation } : {}),
    stack: sanitizeStack(error instanceof Error ? error.stack : undefined)
  };
}

function extractValidation(error: unknown) {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const raw = Array.isArray(value.issues) ? value.issues : Array.isArray(value.errors) ? value.errors : [];
  return raw.slice(0, 20).map((issue) => {
    const item = issue && typeof issue === "object" ? issue as Record<string, unknown> : {};
    return { path: Array.isArray(item.path) ? item.path.join(".") : String(item.path ?? ""), message: redactText(String(item.message ?? "invalid")) };
  });
}

function sanitizeStack(stack?: string) { return stack ? redactText(stack).split("\n").slice(0, 12).join("\n") : undefined; }
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) =>
      /secret|token|password|credential|cookie|authorization|database.?url|api.?key/i.test(key)
        ? [key, "[REDACTED]"]
        : [key, redact(item)]
    )
  );
  return typeof value === "string" ? redactText(value) : value;
}
function redactText(value: string) {
  return value
    .replace(/(?:postgres(?:ql)?:\/\/|mysql:\/\/|redis:\/\/)[^\s"']+/gi, "[REDACTED_CONNECTION_URL]")
    .replace(/\b(?:sk|rk|AIza)[-_A-Za-z0-9]{12,}\b/g, "[REDACTED_SECRET]")
    .replace(/\b(token|password|authorization|cookie|api[_-]?key|database[_-]?url)\s*[=:]\s*[^\s,;]+/gi, (_match, key: string) => `${key}=[REDACTED]`);
}
function safeJson(value: unknown) { return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item && typeof item === "object" && "toFixed" in item && typeof (item as { toFixed?: unknown }).toFixed === "function" ? (item as { toFixed: () => string }).toFixed() : item, 2); }
function parseLimit(value?: string) { const parsed = Number(value ?? 10); return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 10) : 10; }
function configuredLimits(env: Record<string, string | undefined>, pilotSites: number) {
  return {
    pilotSites,
    maxSites: 10,
    pageTimeoutMs: positiveInteger(env.AI_ENRICHMENT_PAGE_TIMEOUT_MS, 8_000),
    maxPagesPerSite: positiveInteger(env.AI_ENRICHMENT_MAX_PAGES_PER_SITE, 4),
    maxBrowserSecondsPerSite: positiveInteger(env.AI_ENRICHMENT_MAX_BROWSER_SECONDS_PER_SITE, 30),
    maxAiCallsPerSite: 0
  };
}
function positiveInteger(value: string | undefined, fallback: number) { const parsed = Number(value ?? fallback); return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback; }
function publicCandidate(site: { id: string; domain: string; url: string; priority: number; policy: unknown }) { return { id: site.id, domain: site.domain, url: site.url, priority: site.priority, policy: site.policy }; }
class CliUsageError extends Error { constructor(message: string) { super(message); this.name = "CliUsageError"; } }
