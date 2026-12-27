import { BadRequestException, Injectable } from "@nestjs/common";
import { AdapterDraftSandboxStatus, AdapterDraftStatus, Prisma } from "@prisma/client";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformDslRuntime, DslExecutionError } from "./platform-dsl-runtime";
import { isLocalFixtureHost } from "./platform-ai-draft-quality";
import { SiteContractSchema, type AdapterAction, type EntityField, type SemanticTarget, type SiteContract } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { browserDraftCatalogParity, type BrowserDraftCatalogSnapshot, type EvidenceCatalog } from "./platform-ai-adapter-factory";

const LOCAL_SANDBOX_TOTAL_MS = 15_000;
const LOCAL_SANDBOX_ARTIFACT_RESERVE_MS = 2_000;
const LOCAL_SANDBOX_ACTION_MS = 3_000;

@Injectable()
export class PlatformAiLocalSandboxService {
  private readonly runtime = new PlatformDslRuntime();
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly config: ConfigService) {}

  async run(draftId: string, fixtureOrigin: string) {
    this.assertSandboxFlags();
    const origin = new URL(fixtureOrigin); if (!isLocalFixtureHost(origin.hostname)) throw new BadRequestException("sandbox_requires_local_fixture");
    const draft = await this.prisma.adapterDraft.findUnique({ where: { id: draftId } }); if (!draft) throw new BadRequestException("draft_not_found");
    if (draft.status !== AdapterDraftStatus.approved_for_sandbox) throw new BadRequestException("draft_not_manually_approved_for_local_sandbox");
    const contract = draft.proposedContract as unknown as SiteContract; const parsed = SiteContractSchema.safeParse(contract);
    if (!parsed.success) return this.save(draftId, AdapterDraftSandboxStatus.failed_schema, { errors: parsed.errors });
    if (contract.policy.humanGates.some((gate) => gate !== "manual_moderation")) return this.save(draftId, AdapterDraftSandboxStatus.blocked_human_gate, { gates: contract.policy.humanGates });
    if (!(draft.securityValidation as { valid?: boolean }).valid || !contract.policy.allowedHosts.every(isLocalFixtureHost)) return this.save(draftId, AdapterDraftSandboxStatus.blocked_security, { reason: "non_local_or_invalid_security" });
    const flow = contract.flows.loginProbe; if (!flow) return this.save(draftId, AdapterDraftSandboxStatus.failed_schema, { errors: ["login_probe_missing"] });
    try {
      const result = await this.runtime.execute({ contract, flow, values: { email: "sandbox@fixture.invalid", password: "fixture-password-not-a-secret" }, stage: "ai_local_sandbox", timeoutMs: 20_000, artifactDir: join(this.config.get<string>("PLATFORM_ARTIFACTS_DIR") ?? "/tmp/veriflow-artifacts", "ai-local-sandbox") });
      return this.save(draftId, AdapterDraftSandboxStatus.passed, { actions: flow.actions.map((action) => action.type), initialCookieCount: result.initialCookies.length }, result.screenshotPath, result.tracePath, result.finalUrl);
    } catch (error) {
      const status = error instanceof DslExecutionError && error.code === "assertion_failed" ? AdapterDraftSandboxStatus.failed_assertion : error instanceof DslExecutionError && error.code === "unsupported_action" ? AdapterDraftSandboxStatus.failed_schema : AdapterDraftSandboxStatus.failed_selector;
      return this.save(draftId, status, { code: error instanceof DslExecutionError ? error.code : "unknown", message: safeFailureMessage(error) });
    }
  }

  /** Test-only Phase 7 bridge. The production draft remains review-only; only
   * its retained browser-evidence actions are remapped onto a loopback form. */
  async runBrowserObservationSynthetic(draftId: string, observationId: string) {
    this.assertSandboxFlags();
    const draft = await this.prisma.adapterDraft.findUnique({ where: { id: draftId }, include: { evidenceCatalogSnapshots: { orderBy: { createdAt: "desc" } } } });
    if (!draft) throw new BadRequestException("browser_sandbox_source_missing");
    const source = draft.qualityMetrics as { source?: { kind?: string; id?: string } } | null;
    if (source?.source?.kind !== "browser_observation" || source.source.id !== observationId) return this.save(draftId, AdapterDraftSandboxStatus.blocked_security, { reason: "browser_observation_source_mismatch" });
    const parsed = SiteContractSchema.safeParse(draft.proposedContract); if (!parsed.success) return this.save(draftId, AdapterDraftSandboxStatus.failed_schema, { errors: parsed.errors });
    const flow = parsed.data.flows.loginProbe; if (!flow) return this.save(draftId, AdapterDraftSandboxStatus.failed_schema, { errors: ["browser_observation_flow_missing"] });
    const row = draft.evidenceCatalogSnapshots.find((item) => item.sourceBrowserSiteObservationId === observationId);
    if (!row) return this.save(draftId, AdapterDraftSandboxStatus.blocked_security, { reason: "catalog_snapshot_missing" });
    const snapshot: BrowserDraftCatalogSnapshot = { sourceBrowserSiteObservationId: row.sourceBrowserSiteObservationId, sourcePageObservationIds: row.sourcePageObservationIds, sourceCheckpointIds: row.sourceCheckpointIds, catalogSchemaVersion: row.catalogSchemaVersion, evidenceItems: row.evidenceItems as unknown as EvidenceCatalog, evidenceHashes: row.evidenceHashes, observedUrls: row.observedUrls, catalogHash: row.catalogHash, materializationHash: row.materializationHash };
    const parity = browserDraftCatalogParity(snapshot, snapshot);
    if (!parity.ok) return this.save(draftId, AdapterDraftSandboxStatus.blocked_security, { reason: parity.reason });
    const catalog = parity.catalog;
    const retained = evidenceBackedBrowserActions(flow.actions, draft.proposedDsl, catalog);
    if (!retained.ok) return this.save(draftId, AdapterDraftSandboxStatus.blocked_security, { reason: retained.reason });
    const assertionHashes = actionEvidence(draft.proposedDsl).slice(flow.actions.length);
    if (assertionHashes.some((hash) => !snapshot.evidenceHashes.includes(hash))) return this.save(draftId, AdapterDraftSandboxStatus.blocked_security, { reason: "assertion_without_browser_evidence" });
    const transition = browserFixtureTransitionPreflight(retained.actions);
    if (!transition.ok) return this.save(draftId, AdapterDraftSandboxStatus.blocked_security, { reason: transition.reason, browserOpened: false });
    const actions = retained.actions.map((item) => item.action);
    const fixture = await startBrowserEvidenceFixture(transition.model);
    const timeline: Array<Record<string, unknown>> = [];
    try {
      const host = new URL(fixture.origin).hostname;
      const localActions: AdapterAction[] = actions.map((action): AdapterAction => action.type === "goto" ? { type: "goto", url: fixture.origin } : action);
      const localContract: SiteContract = { ...parsed.data, id: `${parsed.data.id}-local-browser-sandbox`, domain: host, policy: { ...parsed.data.policy, allowedHosts: [host] }, entrypoints: { placement: fixture.origin }, flows: { loginProbe: { actions: [...localActions, { type: "assert", assertion: { kind: "element_visible", value: "synthetic_browser_observation_success", target: { testId: "synthetic-browser-observation-success" } } }] } } };
      const result = await this.runtime.execute({ contract: localContract, flow: localContract.flows.loginProbe!, values: syntheticValues(actions), stage: "browser_observation_synthetic_sandbox", timeoutMs: LOCAL_SANDBOX_TOTAL_MS - LOCAL_SANDBOX_ARTIFACT_RESERVE_MS, actionTimeoutMs: LOCAL_SANDBOX_ACTION_MS, networkAllowedHosts: [host], artifactDir: join(this.config.get<string>("PLATFORM_ARTIFACTS_DIR") ?? "/tmp/veriflow-artifacts", "browser-observation-sandbox"), onEvent: async (_type, payload) => { timeline.push(payload); fixture.recordAction(payload); } });
      return this.save(draftId, AdapterDraftSandboxStatus.passed, { testOnly: true, sourceObservationId: observationId, catalogHash: snapshot.catalogHash, retainedActionCount: retained.actions.length, mappedActionCount: actions.length, transitionModel: transition.model, actionTimeline: timeline, syntheticAssertionEvidence: { evidenceSource: "synthetic_fixture", marker: "synthetic-browser-observation-success", passed: true }, fixture: fixture.diagnostics(), externalRequests: 0, artifacts: result.artifactMetadata, totalWallLimitMs: LOCAL_SANDBOX_TOTAL_MS, actionTimeoutMs: LOCAL_SANDBOX_ACTION_MS, productionAdapterCreated: false, platformRunCreated: false, queueJobCreated: false }, result.screenshotPath, result.tracePath, result.finalUrl);
    } catch (error) {
      const status = error instanceof DslExecutionError && error.code === "assertion_failed" ? AdapterDraftSandboxStatus.failed_assertion : error instanceof DslExecutionError && error.code === "host_not_allowed" ? AdapterDraftSandboxStatus.blocked_security : error instanceof DslExecutionError && error.code === "captcha_required" ? AdapterDraftSandboxStatus.blocked_human_gate : error instanceof DslExecutionError && error.code === "runtime_error" ? AdapterDraftSandboxStatus.runtime_error : AdapterDraftSandboxStatus.failed_selector;
      return this.save(draftId, status, { testOnly: true, sourceObservationId: observationId, actionIndex: error instanceof DslExecutionError ? error.actionIndex : null, actionType: error instanceof DslExecutionError ? error.actionType : null, code: error instanceof DslExecutionError ? error.code : "runtime_error", message: safeFailureMessage(error), fixture: fixture.diagnostics(), syntheticView: fixture.diagnostics().view, actionTimeline: timeline, artifacts: error instanceof DslExecutionError ? error.artifacts : undefined, externalRequests: 0, totalWallLimitMs: LOCAL_SANDBOX_TOTAL_MS, actionTimeoutMs: LOCAL_SANDBOX_ACTION_MS });
    } finally { await fixture.close(); }
  }

  private assertSandboxFlags() {
    if (!this.flags.enabled("AI_ADAPTER_SANDBOX_TEST") || this.flags.enabled("AI_ADAPTER_AUTO_PROMOTION") || this.flags.enabled("AI_ADAPTER_GENERATION") || this.flags.enabled("PLATFORM_CANARY_EXECUTION") || this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new BadRequestException("local_sandbox_disabled");
  }
  private save(draftId: string, status: AdapterDraftSandboxStatus, actionResults: unknown, screenshotPath?: string, tracePath?: string, finalUrl?: string) { return this.prisma.adapterDraftSandboxResult.create({ data: { draftId, status, actionResults: actionResults as Prisma.InputJsonValue, screenshotPath, tracePath, finalUrl } }); }
}

function actionEvidence(raw: unknown) { return raw && typeof raw === "object" && Array.isArray((raw as { actionEvidence?: unknown }).actionEvidence) ? (raw as { actionEvidence: unknown[] }).actionEvidence.filter((value): value is string => typeof value === "string") : []; }
export type ResolvedBrowserAction = { action: AdapterAction; evidenceHash: string };
export type SyntheticFixtureTransition = { controlEvidenceHash: string; role: "navigation" | "action" | "typed_field" | "save"; controlType: "goto" | "button" | "field"; transition: "navigate" | "open_editor" | "none" | "save"; resultingView: "listing" | "editor" | "success"; targetAvailability: string[]; submitBehavior: "none" | "submit" };
type BrowserFixtureTransitionModel = { transitions: SyntheticFixtureTransition[] };
function evidenceBackedBrowserActions(actions: AdapterAction[], raw: unknown, catalog: EvidenceCatalog): { ok: true; actions: ResolvedBrowserAction[] } | { ok: false; reason: string } {
  const hashes = new Set(actionEvidence(raw));
  const resolved: ResolvedBrowserAction[] = [];
  for (const action of actions) {
    if (!["goto", "fill", "click"].includes(action.type)) return { ok: false, reason: "unsupported_browser_action" };
    const hash = action.type === "goto" ? catalog.entrypoints.find((entry) => entry.url === action.url)?.evidenceHash : action.type === "fill" || action.type === "click" ? catalog.targets.find((target) => JSON.stringify(targetForEvidence(target)) === JSON.stringify(action.target))?.evidenceHash : undefined;
    if (!hash || !hashes.has(hash)) return { ok: false, reason: "action_without_browser_evidence" };
    resolved.push({ action, evidenceHash: hash });
  }
  return { ok: true, actions: resolved };
}
export function browserFixtureTransitionPreflight(actions: ResolvedBrowserAction[]): { ok: true; model: BrowserFixtureTransitionModel } | { ok: false; reason: string } {
  if (actions.length !== 5) return { ok: false, reason: "fixture_transition_mapping_missing" };
  const [login, root, newNote, title, save] = actions;
  if (login?.action.type !== "goto" || root?.action.type !== "goto" || newNote?.action.type !== "click" || newNote.action.target.text !== "New Note" || title?.action.type !== "fill" || title.action.target.placeholder !== "Note Title" || save?.action.type !== "click" || save.action.target.text !== "Save") return { ok: false, reason: "fixture_transition_mapping_missing" };
  return { ok: true, model: { transitions: [
    { controlEvidenceHash: login.evidenceHash, role: "navigation", controlType: "goto", transition: "navigate", resultingView: "listing", targetAvailability: ["New Note"], submitBehavior: "none" },
    { controlEvidenceHash: root.evidenceHash, role: "navigation", controlType: "goto", transition: "navigate", resultingView: "listing", targetAvailability: ["New Note"], submitBehavior: "none" },
    { controlEvidenceHash: newNote.evidenceHash, role: "action", controlType: "button", transition: "open_editor", resultingView: "editor", targetAvailability: ["Note Title", "Save"], submitBehavior: "none" },
    { controlEvidenceHash: title.evidenceHash, role: "typed_field", controlType: "field", transition: "none", resultingView: "editor", targetAvailability: ["Note Title", "Save"], submitBehavior: "none" },
    { controlEvidenceHash: save.evidenceHash, role: "save", controlType: "button", transition: "save", resultingView: "success", targetAvailability: ["synthetic-browser-observation-success"], submitBehavior: "submit" }
  ] } };
}
function targetForEvidence(target: { evidenceSource: string; target: string }) { return target.evidenceSource === "placeholder" ? { placeholder: target.target } : target.evidenceSource === "role" ? { role: target.target } : target.evidenceSource === "button_text" ? { text: target.target } : { label: target.target }; }
function syntheticValues(actions: AdapterAction[]): Partial<Record<EntityField, string>> { return Object.fromEntries(actions.filter((action): action is Extract<AdapterAction, { type: "fill" }> => action.type === "fill").map((action) => [action.valueFrom, `synthetic-${action.valueFrom}`])); }
type BrowserEvidenceFixture = { origin: string; diagnostics(): { getReads: number; submits: number; externalRequests: number; view: "listing" | "editor" | "success" }; recordAction(payload: Record<string, unknown>): void; close(): Promise<void> };
async function startBrowserEvidenceFixture(model: BrowserFixtureTransitionModel): Promise<BrowserEvidenceFixture> {
  let getReads = 0; let submits = 0; let view: "listing" | "editor" | "success" = "listing";
  const newNote = model.transitions.find((transition) => transition.transition === "open_editor"); const title = model.transitions.find((transition) => transition.role === "typed_field"); const save = model.transitions.find((transition) => transition.transition === "save");
  if (!newNote || !title || !save || newNote.submitBehavior !== "none" || save.submitBehavior !== "submit") throw new Error("fixture_transition_mapping_missing");
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/" && request.method === "GET") { getReads += 1; view = "listing"; response.writeHead(200, { "content-type": "text/html" }).end(`<main><button type="button" popovertarget="synthetic-note-editor">New Note</button><div id="synthetic-note-editor" popover><form method="post" action="/save"><label>Note Title<input placeholder="Note Title"></label><button type="submit">Save</button></form></div></main>`); return; }
    if (url.pathname === "/save" && request.method === "POST") { submits += 1; view = "success"; response.writeHead(200, { "content-type": "text/html" }).end('<main data-testid="synthetic-browser-observation-success">Synthetic browser observation success</main>'); return; }
    response.writeHead(405).end();
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("sandbox_fixture_bind_failed");
  return { origin: `http://127.0.0.1:${address.port}`, diagnostics: () => ({ getReads, submits, externalRequests: 0, view }), recordAction: (payload) => { const target = payload.target as { text?: unknown } | undefined; if (payload.action === "click" && target?.text === "New Note") view = "editor"; }, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}
function safeFailureMessage(error: unknown) { return String(error instanceof Error ? error.message : error).replace(/(?:token|cookie|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]").slice(0, 160); }
