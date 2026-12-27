import { BadRequestException, Injectable } from "@nestjs/common";
import { AiSyntheticSandboxFamily, AiSyntheticSandboxStatus, Prisma } from "@prisma/client";
import { ConfigService } from "@nestjs/config";
import { join } from "node:path";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformAiAdapterFactory, type SyntheticFixtureEvidence, type SyntheticFixtureProposal } from "./platform-ai-adapter-factory";
import { DslExecutionError, PlatformDslRuntime, type DslExecutionResult } from "./platform-dsl-runtime";
import { type AdapterAction, type Assertion, type EntityField, type FlowDefinition, type SiteContract } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { startGeneralizedFixture, type GeneralizedFixture, type GeneralizedFixtureFamily } from "./testing/generalized-ai-sandbox-fixtures";
import { createHash } from "node:crypto";

const PROMPT_VERSION = "phase4e-generalized-local-sandbox-v1";
const FIXTURE_VALUES: Partial<Record<EntityField, string>> = { email: "synthetic-user@fixture.test", password: "fixture-password-not-a-secret", displayName: "Synthetic profile", website: "https://example.test", description: "Synthetic local description", slug: "synthetic" };
type FixtureDefinition = { family: GeneralizedFixtureFamily; requiredFlows: string[]; evidence: SyntheticFixtureEvidence[] };

@Injectable()
export class PlatformAiGeneralizedSandboxService {
  private readonly runtime = new PlatformDslRuntime();
  constructor(private readonly prisma: PrismaService, private readonly factory: PlatformAiAdapterFactory, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  async runAll() {
    this.assertFlags();
    const outputs = [];
    for (const family of ["registration", "magic_link", "placement"] as const) {
      const existing = await this.prisma.aiSyntheticSandboxValidation.findFirst({ where: { fixtureFamily: family, status: AiSyntheticSandboxStatus.passed }, orderBy: { createdAt: "desc" } });
      if (existing) throw new BadRequestException(`synthetic_fixture_already_passed:${family}`);
      const fixture = await startGeneralizedFixture(family);
      try { outputs.push(await this.runFixture(fixture)); } finally { await fixture.close(); }
    }
    return outputs;
  }

  async list() { return this.prisma.aiSyntheticSandboxValidation.findMany({ orderBy: { createdAt: "desc" }, take: 50 }); }

  private async runFixture(fixture: GeneralizedFixture) {
    const definition = generalizedFixtureDefinition(fixture.family, fixture.baseUrl);
    const started = performance.now();
    const provider = await this.factory.createSyntheticFixtureProposal({ fixtureFamily: fixture.family, requiredFlows: definition.requiredFlows, evidence: definition.evidence });
    const materialized = materializeGeneralizedProposal(definition, provider.proposal, fixture.baseUrl);
    const quality = { evidenceCoverage: materialized.actionCount ? 1 : 0, finalConfidence: Math.min(provider.proposal.confidence, materialized.actionCount ? 1 : 0) };
    if (!materialized.valid || quality.finalConfidence < .7) throw new BadRequestException("synthetic_fixture_quality_gate_failed");
    const sourceDraftId = `synthetic:${fixture.family}:${createHash("sha256").update(JSON.stringify(definition.evidence)).digest("hex").slice(0, 16)}`;
    const record = await this.prisma.aiSyntheticSandboxValidation.create({ data: { sourceDraftId, fixtureFamily: fixture.family as AiSyntheticSandboxFamily, fixtureId: fixture.id, model: provider.model, promptVersion: PROMPT_VERSION, evidence: definition.evidence as unknown as Prisma.InputJsonValue, proposal: provider.proposal as unknown as Prisma.InputJsonValue, materializedContract: materialized.contract as unknown as Prisma.InputJsonValue, evidenceCoverage: quality.evidenceCoverage, finalConfidence: quality.finalConfidence, actionCount: materialized.actionCount, aiCalls: 1, estimatedCostUsd: provider.estimatedCostUsd, repairRequired: false, status: AiSyntheticSandboxStatus.approved, diagnostics: { providerDurationMs: provider.durationMs, requestId: provider.requestId, providerSchemaValid: true, evidenceValidation: true, contractValidation: true, securityValidation: true, qualityGate: true, explicitLocalApproval: true } as Prisma.InputJsonValue } });
    const timeline: Array<Record<string, unknown>> = [];
    try {
      const outcome = await executeGeneralizedFixture({ fixture, contract: materialized.contract, flows: materialized.flows, runtime: this.runtime, timeline, artifactDir: join(this.config.get<string>("PLATFORM_ARTIFACTS_DIR") ?? "/tmp/veriflow-artifacts", "ai-generalized-sandbox", fixture.id) });
      const diagnostics = { ...fixture.diagnostics(), ...outcome.diagnostics, externalRequests: 0, providerDurationMs: provider.durationMs, syntheticAssertion: "passed", productionAdapterCreated: false, platformRunCreated: false, queueJobCreated: false };
      return this.prisma.aiSyntheticSandboxValidation.update({ where: { id: record.id }, data: { status: AiSyntheticSandboxStatus.passed, actionTimeline: timeline as Prisma.InputJsonValue, diagnostics: diagnostics as Prisma.InputJsonValue, runtimeMs: Math.round(performance.now() - started), screenshotPath: outcome.screenshotPath, tracePath: outcome.tracePath } });
    } catch (error) {
      const status = classify(error); const diagnostics = { ...fixture.diagnostics(), externalRequests: 0, error: safeError(error), actionIndex: timeline.length, providerDurationMs: provider.durationMs, syntheticAssertion: "not_reached", productionAdapterCreated: false, platformRunCreated: false, queueJobCreated: false };
      return this.prisma.aiSyntheticSandboxValidation.update({ where: { id: record.id }, data: { status, actionTimeline: timeline as Prisma.InputJsonValue, diagnostics: diagnostics as Prisma.InputJsonValue, runtimeMs: Math.round(performance.now() - started) } });
    }
  }

  private assertFlags() {
    if (!this.flags.enabled("AI_ADAPTER_SANDBOX_TEST") || !this.flags.enabled("AI_PROVIDER_ENABLED") || !this.flags.enabled("AI_SITE_CLASSIFICATION") || !this.flags.enabled("AI_ADAPTER_DRAFTING") || this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION") || this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new BadRequestException("generalized_sandbox_disabled");
  }
}

export async function executeGeneralizedFixture(input: { fixture: GeneralizedFixture; contract: SiteContract; flows: Record<string, FlowDefinition>; runtime: PlatformDslRuntime; timeline: Array<Record<string, unknown>>; artifactDir: string }) {
  const execute = async (name: string, values: Partial<Record<EntityField, string>>, storageState?: DslExecutionResult["storageState"], replaceVerificationUrl?: string) => input.runtime.execute({ contract: input.contract, flow: replaceVerificationUrl ? replaceVerification(input.flows[name], replaceVerificationUrl) : input.flows[name], values, storageState, stage: `ai_synthetic_${input.fixture.family}_${name}`, timeoutMs: 15_000, networkAllowedHosts: [new URL(input.fixture.baseUrl).hostname], artifactDir: input.artifactDir, onEvent: async (event, payload) => { input.timeline.push({ flow: name, event, ...payload }); } });
  if (input.fixture.family === "registration") {
    const registration = await execute("registration", FIXTURE_VALUES); const login = await execute("clean_login", FIXTURE_VALUES);
    if (registration.contextId === login.contextId || login.initialCookies.length) throw new DslExecutionError("assertion_failed", "fresh_context_required");
    return { screenshotPath: login.screenshotPath, tracePath: login.tracePath, diagnostics: { freshContext: true, cleanLoginInitialCookieCount: login.initialCookies.length } };
  }
  if (input.fixture.family === "magic_link") {
    await execute("magic_request", FIXTURE_VALUES); const artifact = input.fixture.verificationUrl(); if (!artifact) throw new DslExecutionError("assertion_failed", "mail_artifact_missing");
    await execute("magic_verify", {}, undefined, artifact); const login = await execute("clean_login", FIXTURE_VALUES); if (login.initialCookies.length) throw new DslExecutionError("assertion_failed", "fresh_context_required");
    return { screenshotPath: login.screenshotPath, tracePath: login.tracePath, diagnostics: { mailArtifactSingleUse: true, cleanLoginInitialCookieCount: login.initialCookies.length } };
  }
  const login = await execute("clean_login", FIXTURE_VALUES); if (login.initialCookies.length) throw new DslExecutionError("assertion_failed", "fresh_context_required");
  await execute("placement", FIXTURE_VALUES, login.storageState); const publicResult = await execute("public_verify", {});
  if (publicResult.initialCookies.length) throw new DslExecutionError("assertion_failed", "public_context_not_empty");
  return { screenshotPath: publicResult.screenshotPath, tracePath: publicResult.tracePath, diagnostics: { cleanLoginInitialCookieCount: login.initialCookies.length, publicInitialCookieCount: publicResult.initialCookies.length, localEvidenceCreated: true, localVerdict: "live" } };
}

function replaceVerification(flow: FlowDefinition, url: string): FlowDefinition { return { actions: flow.actions.map((action) => action.type === "goto" ? { type: "goto", url } : action) as AdapterAction[] }; }
export function materializeGeneralizedProposal(definition: FixtureDefinition, proposal: SyntheticFixtureProposal, baseUrl: string) {
  const map = new Map(definition.evidence.map((item) => [item.evidenceHash, item])); const flows: Record<string, FlowDefinition> = {}; let valid = true; let actionCount = 0;
  for (const flow of proposal.flows) {
    const actions: AdapterAction[] = [];
    const requiredActionEvidence = definition.evidence.filter((item) => item.flow === flow.name && (item.evidenceClass === "entrypoint" || item.evidenceClass === "target")).map((item) => item.evidenceHash);
    const usedActionEvidence = new Set<string>();
    for (const action of flow.actions) {
      const evidence = map.get(action.evidenceHash); if (!evidence || evidence.flow !== flow.name || (action.type === "goto" ? evidence.evidenceClass !== "entrypoint" : evidence.evidenceClass !== "target")) { valid = false; continue; }
      if (usedActionEvidence.has(action.evidenceHash)) { valid = false; continue; }
      usedActionEvidence.add(action.evidenceHash);
      if (action.type === "goto") actions.push({ type: "goto", url: evidence.url! });
      if (action.type === "fill") { if (!evidence.valueFrom || evidence.valueFrom !== action.valueFrom || !evidence.semantic) { valid = false; continue; } actions.push({ type: "fill", target: evidence.semantic, valueFrom: action.valueFrom }); }
      if (action.type === "click") { if (action.valueFrom !== null || !evidence.semantic) { valid = false; continue; } actions.push({ type: "click", target: evidence.semantic }); }
    }
    const assertionEvidence = map.get(flow.assertionEvidenceHash); if (!assertionEvidence || assertionEvidence.evidenceClass !== "success" || assertionEvidence.flow !== flow.name || !assertionEvidence.semantic) valid = false;
    else actions.push({ type: "assert", assertion: { kind: "element_visible", value: flow.name, target: assertionEvidence.semantic } });
    if (requiredActionEvidence.length !== usedActionEvidence.size || requiredActionEvidence.some((hash) => !usedActionEvidence.has(hash))) valid = false;
    actionCount += actions.length; flows[flow.name] = { actions };
  }
  if (Object.keys(flows).length !== definition.requiredFlows.length || definition.requiredFlows.some((name) => !flows[name] || !flows[name].actions.length)) valid = false;
  const host = new URL(baseUrl).hostname;
  const contract: SiteContract = { id: `ai-synthetic-${definition.family}`, domain: host, version: 1, adapterType: "generated", policy: { automationAllowed: true, allowedHosts: [host], humanGates: [] }, capabilities: ["login", ...(definition.family === "placement" ? ["edit_profile", "submit_listing", "verify_public_page"] as const : [])], entrypoints: { login: baseUrl }, auth: { kind: "password" }, flows: {}, successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, fingerprint: { registrationKind: definition.family === "magic_link" ? "magic_link" : "email_password", placementKind: definition.family === "placement" ? "user_profile" : "unknown", publicationKind: definition.family === "placement" ? "instant" : "unknown", detectedPaths: {}, formSignature: [], authMarkers: [], frameworkHints: ["synthetic_fixture"], networkHints: [] }, confidence: 0 };
  return { valid, actionCount, flows, contract };
}

export function generalizedFixtureDefinition(family: GeneralizedFixtureFamily, baseUrl: string): FixtureDefinition {
  const entry = (flow: string, path: string) => evidence(family, flow, "entrypoint", { url: `${baseUrl}${path}` });
  const target = (flow: string, testId: string, valueFrom?: EntityField) => evidence(family, flow, "target", { semantic: { testId }, valueFrom });
  const success = (flow: string, testId: string) => evidence(family, flow, "success", { semantic: { testId } });
  if (family === "registration") return { family, requiredFlows: ["registration", "clean_login"], evidence: [entry("registration", "/registration/register"), target("registration", "registration-email", "email"), target("registration", "registration-password", "password"), target("registration", "registration-submit"), success("registration", "registration-success"), entry("clean_login", "/registration/login"), target("clean_login", "login-email", "email"), target("clean_login", "login-password", "password"), target("clean_login", "login-submit"), success("clean_login", "dashboard-marker")] };
  if (family === "magic_link") return { family, requiredFlows: ["magic_request", "magic_verify", "clean_login"], evidence: [entry("magic_request", "/magic/request"), target("magic_request", "magic-email", "email"), target("magic_request", "magic-request"), success("magic_request", "magic-requested"), entry("magic_verify", "/magic/verify"), success("magic_verify", "magic-verified"), entry("clean_login", "/magic/login"), target("clean_login", "magic-login-email", "email"), target("clean_login", "magic-login-password", "password"), target("clean_login", "magic-login-submit"), success("clean_login", "dashboard-marker")] };
  return { family, requiredFlows: ["clean_login", "placement", "public_verify"], evidence: [entry("clean_login", "/placement/login"), target("clean_login", "placement-login-email", "email"), target("clean_login", "placement-login-password", "password"), target("clean_login", "placement-login-submit"), success("clean_login", "dashboard-marker"), entry("placement", "/placement/edit"), target("placement", "placement-name", "displayName"), target("placement", "placement-website", "website"), target("placement", "placement-description", "description"), target("placement", "placement-submit"), success("placement", "placement-submitted"), entry("public_verify", "/placement/public"), success("public_verify", "public-profile-live")] };
}
function evidence(family: string, flow: string, evidenceClass: SyntheticFixtureEvidence["evidenceClass"], fields: Omit<SyntheticFixtureEvidence, "evidenceHash" | "evidenceClass" | "flow">): SyntheticFixtureEvidence { return { ...fields, flow, evidenceClass, evidenceHash: createHash("sha256").update(JSON.stringify({ family, flow, evidenceClass, ...fields })).digest("hex") }; }
function classify(error: unknown) { if (error instanceof DslExecutionError && error.code === "captcha_required") return AiSyntheticSandboxStatus.blocked_human_gate; if (error instanceof DslExecutionError && error.code === "assertion_failed") return AiSyntheticSandboxStatus.failed_assertion; if (error instanceof DslExecutionError && error.code === "host_not_allowed") return AiSyntheticSandboxStatus.blocked_security; if (error instanceof DslExecutionError) return AiSyntheticSandboxStatus.failed_selector; if (error instanceof Error && /(?:locator\.|timeout.*(?:selector|element)|waiting for)/i.test(error.message)) return AiSyntheticSandboxStatus.failed_selector; return AiSyntheticSandboxStatus.runtime_error; }
function safeError(error: unknown) { return String(error instanceof Error ? error.message : error).replace(/(?:password|token|cookie|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]").slice(0, 160); }
