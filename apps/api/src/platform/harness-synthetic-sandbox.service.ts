import { BadRequestException, Injectable } from "@nestjs/common";
import { AdapterDraftSandboxStatus, Prisma } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { join } from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { evidenceCatalog, enrichmentFromAnonymousEvidence } from "./platform-ai-adapter-factory";
import { enrichmentHash, sanitizeReadonlyEnrichment } from "./platform-ai-draft-quality";
import { DslExecutionError, PlatformDslRuntime } from "./platform-dsl-runtime";
import { type AdapterAction, type SemanticTarget, type SiteContract } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import type { HarnessSyntheticSyntheticFixtureVariant } from "./testing/harness-synthetic-fixture";

export const HARNESS_SYNTHETIC_REPAIR_PREVIEW_DRAFT_ID = "cmsderau70001qu5kwp9cfhez";
const FIXTURE_ID = "harnessSynthetic-structure-local-v1";
type StoredDsl = { actions?: AdapterAction[]; actionEvidence?: unknown };
export type SyntheticSandboxViolation = "sandbox_flags_invalid" | "sandbox_requires_local_fixture" | "source_draft_not_allowed" | "source_evidence_missing" | "source_evidence_changed" | "unknown_evidence_hash" | "unsupported_repaired_action";
export class HarnessSyntheticSyntheticSandboxError extends Error { constructor(readonly code: SyntheticSandboxViolation, message = code) { super(message); this.name = "HarnessSyntheticSyntheticSandboxError"; } }
export type HarnessSyntheticSyntheticCandidate = {
  sourceDraftId: string;
  sourceEnrichmentId: string;
  syntheticFixtureId: string;
  expectedResult: "synthetic_dashboard_visible";
  testOnlyStatus: "candidate";
  mappedActions: Array<{ sourceEvidenceHash: string; sourceAction: AdapterAction["type"]; syntheticTarget: SemanticTarget | { url: string } }>;
  contract: SiteContract;
};

/**
 * This service is deliberately not exposed through a controller. It accepts
 * exactly the immutable forensic draft and maps it to a localhost-only test
 * fixture. It cannot create adapters, bindings, runs or queue jobs.
 */
@Injectable()
export class HarnessSyntheticSyntheticSandboxService {
  private readonly runtime = new PlatformDslRuntime();
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  async run(fixtureOrigin: string, variant: HarnessSyntheticSyntheticFixtureVariant = "success") {
    this.assertFlags();
    const origin = localOrigin(fixtureOrigin);
    const draft = await this.prisma.adapterDraft.findUnique({ where: { id: HARNESS_SYNTHETIC_REPAIR_PREVIEW_DRAFT_ID }, include: { site: { select: { id: true, domain: true } } } });
    if (!draft || draft.site.domain !== "pad-fixture-a.example") throw new HarnessSyntheticSyntheticSandboxError("source_draft_not_allowed");
    const enrichment = await this.prisma.anonymousSiteEnrichment.findFirst({ where: { siteId: draft.siteId, blockedReason: null }, orderBy: { observedAt: "desc" } });
    if (!enrichment) return this.save(draft.id, AdapterDraftSandboxStatus.blocked_security, { testOnly: true, sourceDraftId: draft.id, reason: "source_evidence_missing" });
    try {
      // AdapterDraft v4 stored the hash of its normalized sanitized evidence,
      // while AnonymousSiteEnrichment has an independent content hash. Compare
      // only values in the same hash domain; comparing them cross-domain made
      // a valid immutable draft look changed and fail before browser startup.
      const sanitized = sanitizeReadonlyEnrichment(enrichmentFromAnonymousEvidence(enrichment, draft.site.domain), draft.site.domain);
      if (draft.enrichmentHash && draft.enrichmentHash !== enrichmentHash(sanitized)) return this.save(draft.id, AdapterDraftSandboxStatus.blocked_security, { testOnly: true, sourceDraftId: draft.id, sourceEnrichmentId: enrichment.id, reason: "source_evidence_changed" });
      const catalog = evidenceCatalog(sanitized, enrichment.observedEntrypoints, draft.site.domain);
      const candidate = buildHarnessSyntheticSyntheticCandidate({ sourceDraftId: draft.id, sourceEnrichmentId: enrichment.id, fixtureOrigin: origin.toString(), dsl: draft.proposedDsl as StoredDsl, entrypointEvidenceHashes: catalog.entrypoints.map((item) => item.evidenceHash), targetEvidenceHashes: catalog.targets.map((item) => item.evidenceHash), variant });
      const timeline: Array<Record<string, unknown>> = [];
      const result = await this.runtime.execute({ contract: candidate.contract, flow: candidate.contract.flows.loginProbe!, values: { email: "synthetic-user@fixture.test", password: "fixture-password-not-a-secret" }, stage: "harnessSynthetic_synthetic_local_only", timeoutMs: sandboxTimeout(this.config), stopSelectors: [{ testId: "synthetic-captcha-stop" }], failureSelectors: [{ testId: "synthetic-login-failed" }], artifactDir: join(this.config.get<string>("PLATFORM_ARTIFACTS_DIR") ?? "/tmp/veriflow-artifacts", "ai-local-sandbox", FIXTURE_ID), networkAllowedHosts: [origin.hostname], onEvent: async (eventType, payload) => { timeline.push({ eventType, ...payload }); } });
      return this.save(draft.id, AdapterDraftSandboxStatus.passed, { ...candidateRecord(candidate), variant, actionTimeline: timeline, initialCookieCount: result.initialCookies.length, syntheticAssertionEvidence: { evidenceSource: "synthetic_fixture", assertion: "synthetic_dashboard_marker", result: "passed" }, productionReadiness: false, productionSuccessAssertionObserved: false, noProductionAdapterCreated: true, noQueueJobCreated: true }, result.screenshotPath, result.tracePath, result.finalUrl);
    } catch (error) {
      const status = classify(error);
      return this.save(draft.id, status, { testOnly: true, sourceDraftId: draft.id, syntheticFixtureId: FIXTURE_ID, variant, error: safe(error), syntheticAssertionEvidence: { evidenceSource: "synthetic_fixture", result: "not_reached" }, productionReadiness: false, noProductionAdapterCreated: true, noQueueJobCreated: true });
    }
  }

  private assertFlags() {
    if (!this.flags.enabled("AI_ADAPTER_SANDBOX_TEST") || this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION") || this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new HarnessSyntheticSyntheticSandboxError("sandbox_flags_invalid");
  }
  private save(draftId: string, status: AdapterDraftSandboxStatus, actionResults: unknown, screenshotPath?: string, tracePath?: string, finalUrl?: string) {
    return this.prisma.adapterDraftSandboxResult.create({ data: { draftId, status, actionResults: actionResults as Prisma.InputJsonValue, screenshotPath, tracePath, finalUrl } });
  }
}

export function buildHarnessSyntheticSyntheticCandidate(input: { sourceDraftId: string; sourceEnrichmentId: string; fixtureOrigin: string; dsl: StoredDsl; entrypointEvidenceHashes: string[]; targetEvidenceHashes: string[]; variant?: HarnessSyntheticSyntheticFixtureVariant }): HarnessSyntheticSyntheticCandidate {
  const origin = localOrigin(input.fixtureOrigin);
  const actions = Array.isArray(input.dsl.actions) ? input.dsl.actions : [];
  const evidence = Array.isArray(input.dsl.actionEvidence) ? input.dsl.actionEvidence.filter((item): item is string => typeof item === "string") : [];
  if (actions.length !== 4 || evidence.length < 4) throw new HarnessSyntheticSyntheticSandboxError("unsupported_repaired_action");
  const expected: AdapterAction["type"][] = ["goto", "fill", "fill", "click"];
  if (actions.some((action, index) => action.type !== expected[index])) throw new HarnessSyntheticSyntheticSandboxError("unsupported_repaired_action");
  const targets: SemanticTarget[] = [{ label: "Account email", testId: "synthetic-email" }, { label: "Account password", testId: "synthetic-password" }, { role: "button", name: "Continue locally", testId: "synthetic-submit" }];
  const mappedActions: HarnessSyntheticSyntheticCandidate["mappedActions"] = actions.map((action, index) => {
    const sourceEvidenceHash = evidence[index];
    const valid = index === 0 ? input.entrypointEvidenceHashes.includes(sourceEvidenceHash) : input.targetEvidenceHashes.includes(sourceEvidenceHash);
    if (!valid) throw new HarnessSyntheticSyntheticSandboxError("unknown_evidence_hash");
    return { sourceEvidenceHash, sourceAction: action.type, syntheticTarget: index === 0 ? { url: `${origin.origin}/synthetic/harnessSynthetic/login${input.variant && input.variant !== "success" ? `?variant=${input.variant}` : ""}` } : targets[index - 1] };
  });
  const flowActions: AdapterAction[] = mappedActions.map((mapping, index) => index === 0
    ? { type: "goto", url: (mapping.syntheticTarget as { url: string }).url }
    : actions[index].type === "fill" ? { type: "fill", target: mapping.syntheticTarget as SemanticTarget, valueFrom: index === 1 ? "email" : "password" }
      : { type: "click", target: mapping.syntheticTarget as SemanticTarget });
  // The fifth action is synthetic-only test evidence, not an observed pad-fixture-a.example
  // assertion and not part of the four repaired evidence-backed actions.
  flowActions.push({ type: "assert", assertion: { kind: "element_visible", value: "synthetic_dashboard_marker", target: { testId: "synthetic-dashboard-marker" } } });
  const host = origin.hostname.toLowerCase();
  const contract: SiteContract = { id: `synthetic-${FIXTURE_ID}`, domain: host, version: 1, adapterType: "generated", policy: { automationAllowed: true, allowedHosts: [host], humanGates: [] }, capabilities: ["login"], entrypoints: { login: `${origin.origin}/synthetic/harnessSynthetic/login` }, auth: { kind: "password" }, flows: { loginProbe: { actions: flowActions } }, successAssertions: { registration: [], login: [{ kind: "element_visible", value: "synthetic_dashboard_marker", target: { testId: "synthetic-dashboard-marker" } }], placement: [], publicPage: [] }, fingerprint: { registrationKind: "unknown", placementKind: "unknown", publicationKind: "unknown", detectedPaths: { login: "/synthetic/harnessSynthetic/login", dashboard: "/synthetic/harnessSynthetic/dashboard" }, formSignature: ["account email", "account password"], authMarkers: [], frameworkHints: ["synthetic_fixture"], networkHints: [] }, confidence: 0 };
  return { sourceDraftId: input.sourceDraftId, sourceEnrichmentId: input.sourceEnrichmentId, syntheticFixtureId: FIXTURE_ID, expectedResult: "synthetic_dashboard_visible", testOnlyStatus: "candidate", mappedActions, contract };
}

function localOrigin(value: string) { try { const url = new URL(value); if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "::1"].includes(url.hostname.toLowerCase())) throw new Error(); return url; } catch { throw new HarnessSyntheticSyntheticSandboxError("sandbox_requires_local_fixture"); } }
function candidateRecord(candidate: HarnessSyntheticSyntheticCandidate) { return { testOnly: true, sourceDraftId: candidate.sourceDraftId, sourceEnrichmentId: candidate.sourceEnrichmentId, syntheticFixtureId: candidate.syntheticFixtureId, expectedResult: candidate.expectedResult, testOnlyStatus: candidate.testOnlyStatus, mappedActionCount: candidate.mappedActions.length, mappedActions: candidate.mappedActions, allowedHosts: candidate.contract.policy.allowedHosts }; }
function classify(error: unknown) {
  if (error instanceof HarnessSyntheticSyntheticSandboxError) return AdapterDraftSandboxStatus.blocked_security;
  if (error instanceof DslExecutionError && error.code === "captcha_required") return AdapterDraftSandboxStatus.blocked_human_gate;
  if (error instanceof DslExecutionError && error.code === "assertion_failed") return AdapterDraftSandboxStatus.failed_assertion;
  if (error instanceof DslExecutionError && error.code === "host_not_allowed") return AdapterDraftSandboxStatus.blocked_security;
  if (error instanceof DslExecutionError && error.code === "unsupported_action") return AdapterDraftSandboxStatus.blocked_security;
  return AdapterDraftSandboxStatus.failed_selector;
}
function safe(error: unknown) { return String(error instanceof Error ? error.message : error).replace(/(?:password|token|cookie|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]").slice(0, 160); }
function sandboxTimeout(config: ConfigService) { const value = Number(config.get<string>("AI_SYNTHETIC_SANDBOX_TIMEOUT_MS", "15000")); return Number.isFinite(value) ? Math.max(500, Math.min(value, 15_000)) : 15_000; }
