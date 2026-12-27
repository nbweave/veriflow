import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";

export const DISCOVERY_TYPES = [
  "LOGIN_FORM",
  "LOGIN_MUTATION",
  "PLACEMENT_SURFACE",
  "PUBLIC_VERIFICATION",
  "PROFILE_SURFACE",
  "API_SURFACE"
] as const;

export type DiscoveryType = typeof DISCOVERY_TYPES[number];

type ContractShape = {
  loginFlow?: { loginUrl?: string };
  placementFlow?: unknown;
  publicVerificationFlow?: unknown;
  entrypoints?: { login?: string };
  capabilities?: string[];
};

type Coverage = Record<DiscoveryType, number>;

/**
 * Phase 11's scheduler is deliberately a read-only projection. It turns the
 * existing site, adapter, and observation records into an operator queue; it
 * has no browser, AI, queue, account, mailbox, proxy, or secret dependency.
 */
@Injectable()
export class PlatformDiscoveryFactoryService {
  constructor(private readonly prisma: PrismaService) {}

  async dashboard(limit = 50) {
    const sites = await this.prisma.site.findMany({
      where: { status: { not: "archived" } },
      orderBy: { domain: "asc" },
      select: {
        id: true,
        domain: true,
        status: true,
        browserObservations: { select: { id: true }, take: 1 },
        anonymousEnrichments: { select: { id: true }, take: 1 },
        adapterDrafts: { select: { estimatedCostUsd: true }, take: 10 },
        platformAccounts: { select: { cleanLoginPassed: true }, take: 1 }
      }
    });
    const bindings = await this.prisma.adapterPlatformBinding.findMany({
      where: {
        domain: { in: sites.map((site) => site.domain) },
        adapter: { type: "exact", status: { in: ["canary", "production"] } }
      },
      orderBy: { confidence: "desc" },
      select: { domain: true, confidence: true, adapterVersion: { select: { id: true, contract: true } } }
    });
    const bindingByDomain = new Map<string, (typeof bindings)[number]>();
    for (const binding of bindings) {
      if (!bindingByDomain.has(binding.domain)) bindingByDomain.set(binding.domain, binding);
    }

    const items = sites.map((site) => this.item(site, bindingByDomain.get(site.domain)));
    const queue = [...items].sort((left, right) => right.priority - left.priority || left.domain.localeCompare(right.domain));
    const pageSize = Math.min(Math.max(Number.isFinite(limit) ? limit : 50, 1), 200);

    return {
      status: "DB_ONLY_DISCOVERY_FACTORY",
      candidates: items.length,
      coverageAverages: coverageAverages(items),
      stageCounts: countBy(items, (item) => item.pipelineStage),
      discoveryTypeCounts: countBy(items.filter((item) => item.recommendedDiscovery), (item) => item.recommendedDiscovery!),
      queue: queue.slice(0, pageSize),
      nearestExcluded: items.filter((item) => item.status === "broken" || item.status === "inactive").slice(0, 10),
      scheduler: {
        policy: "highest_contract_closure_per_estimated_cost",
        browserStartRequiresSeparateApproval: true,
        next: queue[0] ?? null
      },
      sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, queueJobs: 0, writes: 0 }
    };
  }

  private item(
    site: {
      id: string;
      domain: string;
      status: string;
      browserObservations: { id: string }[];
      anonymousEnrichments: { id: string }[];
      adapterDrafts: { estimatedCostUsd: unknown }[];
      platformAccounts: { cleanLoginPassed: boolean }[];
    },
    binding?: { confidence: number; adapterVersion: { id: string; contract: unknown } | null }
  ) {
    const contract = asContract(binding?.adapterVersion?.contract);
    const hasLogin = Boolean(contract?.loginFlow?.loginUrl || contract?.entrypoints?.login);
    const observed = site.browserObservations.length > 0 || site.anonymousEnrichments.length > 0;
    const cleanLogin = site.platformAccounts.some((account) => account.cleanLoginPassed);
    const priorDiscoveryCostUsd = site.adapterDrafts.reduce((total, draft) => total + decimal(draft.estimatedCostUsd), 0);
    const coverage: Coverage = {
      LOGIN_FORM: hasLogin ? 70 : observed ? 30 : 0,
      LOGIN_MUTATION: hasLogin && cleanLogin ? 100 : 0,
      PLACEMENT_SURFACE: contract?.placementFlow ? 70 : 0,
      PUBLIC_VERIFICATION: contract?.publicVerificationFlow ? 70 : 0,
      PROFILE_SURFACE: contract?.capabilities?.includes("edit_profile") ? 60 : 0,
      API_SURFACE: 0
    };
    const missingEvidence = DISCOVERY_TYPES.filter((type) => coverage[type] < 100);
    const recommendedDiscovery = [...missingEvidence].sort((left, right) => discoveryValue(right, coverage[right]) - discoveryValue(left, coverage[left]))[0] ?? null;
    const pipelineStage = pipelineStageFor(coverage);
    const priority = missingEvidence.reduce((total, type) => total + discoveryValue(type, coverage[type]), 0) - Math.round(priorDiscoveryCostUsd * 100);

    return {
      siteId: site.id,
      domain: site.domain,
      status: site.status,
      exactAdapter: binding ? { versionId: binding.adapterVersion?.id ?? null, confidence: binding.confidence } : null,
      pipelineStage,
      coverage,
      missingEvidence,
      recommendedDiscovery,
      estimatedCostUsd: estimatedCost(recommendedDiscovery),
      priorDiscoveryCostUsd: Number(priorDiscoveryCostUsd.toFixed(6)),
      priority,
      browserStartRequiresSeparateApproval: true
    };
  }
}

function asContract(value: unknown): ContractShape | null {
  return value && typeof value === "object" ? value as ContractShape : null;
}

function decimal(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function discoveryValue(type: DiscoveryType, coverage: number) {
  const weight: Record<DiscoveryType, number> = {
    LOGIN_FORM: 6,
    LOGIN_MUTATION: 5,
    PLACEMENT_SURFACE: 4,
    PUBLIC_VERIFICATION: 3,
    PROFILE_SURFACE: 2,
    API_SURFACE: 1
  };
  return (100 - coverage) * weight[type];
}

function estimatedCost(type: DiscoveryType | null) {
  if (!type) return 0;
  return type === "LOGIN_FORM" || type === "LOGIN_MUTATION" ? 0.003 : 0.005;
}

function pipelineStageFor(coverage: Coverage) {
  if (coverage.LOGIN_FORM < 100 || coverage.LOGIN_MUTATION < 100) return "LOGIN_DISCOVERY";
  if (coverage.PLACEMENT_SURFACE < 100 || coverage.PROFILE_SURFACE < 100) return "PLACEMENT_DISCOVERY";
  if (coverage.PUBLIC_VERIFICATION < 100) return "PUBLIC_DISCOVERY";
  return "AI_COMPLETION";
}

function coverageAverages(items: Array<{ coverage: Coverage }>) {
  return Object.fromEntries(DISCOVERY_TYPES.map((type) => [
    type,
    Math.round(items.reduce((total, item) => total + item.coverage[type], 0) / Math.max(items.length, 1))
  ]));
}

function countBy<T>(items: T[], select: (item: T) => string) {
  return items.reduce<Record<string, number>>((counts, item) => {
    const key = select(item);
    counts[key] = (counts[key] ?? 0) + 1;
    return counts;
  }, {});
}
