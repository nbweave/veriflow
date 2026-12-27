import { readSecret } from "../common/secret-store";
import type { PrismaService } from "../prisma/prisma.service";
import {
  createBrowserSiteIntakeAnalyzer,
  type BrowserSiteIntakeAnalyzer,
  type BrowserSiteIntakeAnalyzerOptions
} from "./browser-site-intake-analysis";
import {
  assertPublicReadOnlyProxyEndpoint,
  normalizeReadOnlyProxySecret,
  proxyAllowsReadOnlyPreflight,
  toBrowserProxyConfiguration,
  type ReadOnlyPreflightProxyMode
} from "./read-only-preflight-proxy";

export interface LearningPreflightRuntimeConfig {
  useBrowser: boolean;
  concurrency: number;
  timeoutMs: number;
  settleMs: number;
  maxEntryLinksToFetch: number;
  maxEntryUrls: number;
  maxHtmlBytes: number;
  revealSignupModals: boolean;
  proxyMode: ReadOnlyPreflightProxyMode;
  proxyPoolSize: number;
  proxyAttempts: number;
  proxyMaxAgeHours: number;
  allowUnscopedProxies: boolean;
}

export interface LearningPreflightProxyRecord {
  id: string;
  protocol: string;
  host: string;
  port: number;
  status: string;
  allowedUse: string | null;
  usernameMasked: string | null;
  secretRef: string | null;
  errorCount: number;
  lastCheckedAt: Date | null;
}

export interface LazyLearningPreflightProxyAnalyzer {
  get(): Promise<BrowserSiteIntakeAnalyzer>;
  close(): Promise<void>;
  initialized(): boolean;
}

export interface LearningPreflightProxyPool {
  analyzers: LazyLearningPreflightProxyAnalyzer[];
  recordsRead: number;
  rejected: number;
}

interface LearningPreflightProxyDependencies {
  assertPublicEndpoint(host: string): Promise<void>;
  readProxySecret(ref: string): Promise<Record<string, unknown> | null>;
  createAnalyzer(options: BrowserSiteIntakeAnalyzerOptions): Promise<BrowserSiteIntakeAnalyzer>;
}

const DEFAULT_PROXY_DEPENDENCIES: LearningPreflightProxyDependencies = {
  assertPublicEndpoint: assertPublicReadOnlyProxyEndpoint,
  readProxySecret: (ref) => readSecret<Record<string, unknown>>("proxies", ref),
  createAnalyzer: createBrowserSiteIntakeAnalyzer
};

export function readLearningPreflightRuntimeConfig(env: NodeJS.ProcessEnv = process.env): LearningPreflightRuntimeConfig {
  const useBrowser = env.BROWSER_EXECUTION_ENABLED === "true";
  const requestedProxyMode = env.LEARNING_PREFLIGHT_PROXY_MODE?.trim().toLowerCase();
  const proxyMode: ReadOnlyPreflightProxyMode = !useBrowser || requestedProxyMode === "off"
    ? "off"
    : requestedProxyMode === undefined || requestedProxyMode === "" || requestedProxyMode === "challenge_fallback"
      ? "challenge_fallback"
      : "off";
  return {
    useBrowser,
    concurrency: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_CONCURRENCY, 6, 1, 6),
    timeoutMs: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_TIMEOUT_MS, 8_000, 1_000, 30_000),
    settleMs: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_SETTLE_MS, 750, 0, 2_000),
    maxEntryLinksToFetch: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_MAX_ENTRY_LINKS, 1, 0, 2),
    maxEntryUrls: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_MAX_ENTRY_URLS, 4, 1, 4),
    maxHtmlBytes: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_MAX_HTML_BYTES, 2_000_000, 100_000, 3_000_000),
    revealSignupModals: false,
    proxyMode,
    proxyPoolSize: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_PROXY_POOL_SIZE, 2, 1, 4),
    proxyAttempts: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_PROXY_ATTEMPTS, 1, 1, 2),
    proxyMaxAgeHours: readBoundedPreflightInteger(env.LEARNING_PREFLIGHT_PROXY_MAX_AGE_HOURS, 72, 1, 720),
    allowUnscopedProxies: false
  };
}

export function readBoundedPreflightInteger(raw: string | undefined, fallback: number, min: number, max: number) {
  const parsed = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export function isEligibleLearningPreflightProxy(
  record: Pick<LearningPreflightProxyRecord, "status" | "allowedUse" | "lastCheckedAt">,
  freshAfter: Date
) {
  return record.status === "active" &&
    record.lastCheckedAt instanceof Date &&
    record.lastCheckedAt.getTime() >= freshAfter.getTime() &&
    proxyAllowsReadOnlyPreflight(record.allowedUse, false);
}

export async function createLearningPreflightProxyPool(
  repository: Pick<PrismaService, "proxyEndpoint">,
  config: LearningPreflightRuntimeConfig,
  dependencies: LearningPreflightProxyDependencies = DEFAULT_PROXY_DEPENDENCIES,
  now = new Date()
): Promise<LearningPreflightProxyPool> {
  if (!config.useBrowser || config.proxyMode === "off") return { analyzers: [], recordsRead: 0, rejected: 0 };
  const freshAfter = new Date(now.getTime() - config.proxyMaxAgeHours * 60 * 60 * 1_000);
  const records: LearningPreflightProxyRecord[] = await repository.proxyEndpoint.findMany({
    where: {
      status: "active",
      lastCheckedAt: { gte: freshAfter }
    },
    orderBy: [{ errorCount: "asc" }, { lastCheckedAt: "desc" }, { id: "asc" }],
    select: {
      id: true,
      protocol: true,
      host: true,
      port: true,
      status: true,
      allowedUse: true,
      usernameMasked: true,
      secretRef: true,
      errorCount: true,
      lastCheckedAt: true
    },
    take: Math.max(config.proxyPoolSize * 4, config.proxyPoolSize)
  });
  const analyzers: LazyLearningPreflightProxyAnalyzer[] = [];
  let rejected = 0;

  for (const record of records) {
    if (analyzers.length >= config.proxyPoolSize) break;
    if (!isEligibleLearningPreflightProxy(record, freshAfter)) {
      rejected += 1;
      continue;
    }
    try {
      await dependencies.assertPublicEndpoint(record.host);
    } catch {
      rejected += 1;
      continue;
    }
    let storedSecret: Record<string, unknown> | null = null;
    try {
      storedSecret = record.secretRef ? await dependencies.readProxySecret(record.secretRef) : null;
    } catch {
      rejected += 1;
      continue;
    }
    const secret = normalizeReadOnlyProxySecret(storedSecret);
    if ((record.secretRef || record.usernameMasked) && !secret) {
      rejected += 1;
      continue;
    }
    const proxy = toBrowserProxyConfiguration({
      protocol: record.protocol,
      host: record.host,
      port: record.port,
      username: secret?.username,
      password: secret?.password
    });
    if (!proxy) {
      rejected += 1;
      continue;
    }
    analyzers.push(createLazyLearningPreflightProxyAnalyzer(proxy, config, dependencies.createAnalyzer));
  }
  return { analyzers, recordsRead: records.length, rejected };
}

function createLazyLearningPreflightProxyAnalyzer(
  proxy: NonNullable<ReturnType<typeof toBrowserProxyConfiguration>>,
  config: LearningPreflightRuntimeConfig,
  createAnalyzer: LearningPreflightProxyDependencies["createAnalyzer"]
): LazyLearningPreflightProxyAnalyzer {
  let analyzerPromise: Promise<BrowserSiteIntakeAnalyzer> | undefined;
  return {
    get() {
      analyzerPromise ??= createAnalyzer({
        timeoutMs: config.timeoutMs,
        settleMs: config.settleMs,
        maxEntryLinksToFetch: config.maxEntryLinksToFetch,
        followAgreementForms: false,
        revealSignupModals: config.revealSignupModals,
        strictGetOnly: true,
        maxHtmlBytes: config.maxHtmlBytes,
        proxy
      });
      return analyzerPromise;
    },
    async close() {
      if (!analyzerPromise) return;
      const analyzer = await analyzerPromise.catch(() => null);
      await analyzer?.close();
    },
    initialized() {
      return Boolean(analyzerPromise);
    }
  };
}
