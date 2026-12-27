import { createHash } from "node:crypto";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { buildWriterProvenance, buildWriterStamp } from "../common/m1-writer-ownership";
import { readSiteAccountPassword, secretRef, writePlatformAuthState } from "../common/secret-store";
import { PlatformDslRuntime } from "./platform-dsl-runtime";
import { loginFlowActions, PlatformFailureCode, PlatformRunStatus, SiteContractSchema, stableSerialize, type LoginFlowDefinition, type SiteContract } from "./platform-domain";
import { PlatformFlagsService } from "./platform-flags";
import { PlatformRunService } from "./platform-run.service";

export interface ProductionCleanLoginInput { approvalId: string }
export interface ProductionCleanLoginPreflight { approvalId: string; releaseSha: string; siteId: string; domain: string; credentialId: string; adapterId: string; adapterVersionId: string; budgetMaxUsd: number; contract: SiteContract; loginFlow: LoginFlowDefinition; email: string; password: string }
export interface ProductionCleanLoginReadiness { domain: string; siteId: string; credentialId: string | null; adapterId: string | null; adapterVersionId: string | null; contractValid: boolean; accountConfirmed: boolean; policyApproved: boolean; mailboxReady: boolean; captchaStopMapped: boolean; dashboardAssertionDefined: boolean; maxUsd: number; executionReady: boolean; blockingReasons: string[]; proposedApproval: Record<string, unknown> | null }
export interface PlatformAuthStateStore { save(input: { siteId: string; credentialId: string; storageState: unknown }): Promise<string> }
const CLEAN_LOGIN_APPROVAL_WRITER = buildWriterStamp("production-clean-login-runner");
export class SecretStorePlatformAuthState implements PlatformAuthStateStore {
  async save(input: { siteId: string; credentialId: string; storageState: unknown }) { const ref = secretRef("platform_auth", [input.siteId, input.credentialId]); await writePlatformAuthState(ref, input, input.storageState); return ref; }
}

export function cleanLoginApprovalHash(input: { siteId: string; credentialId: string; adapterId: string; adapterVersionId: string; approvedByUserId: string; expiresAt: Date; policyReference: string; maxBudgetUsd: number; releaseSha: string; oneShot: boolean; envelopeId: string; envelopeVersion: number; envelopeHash: string; submitEvidenceHash: string; accountSecretReference: string }) {
  return createHash("sha256").update(stableSerialize({ version: 2, ...input, expiresAt: input.expiresAt.toISOString(), maxBudgetUsd: Number(input.maxBudgetUsd).toFixed(6), allowedStage: "clean_login" })).digest("hex");
}

@Injectable()
export class ProductionCleanLoginRunner {
  private readonly runtime = new PlatformDslRuntime();
  private readonly authState: PlatformAuthStateStore = new SecretStorePlatformAuthState();
  constructor(private readonly prisma: PrismaService, private readonly flags: PlatformFlagsService, private readonly runs: PlatformRunService, private readonly config: ConfigService) {}

  async preflight(input: ProductionCleanLoginInput): Promise<ProductionCleanLoginPreflight> {
    const approval = await this.prisma.productionCleanLoginApproval.findUnique({ where: { id: input.approvalId }, include: { site: true, siteAccountCredential: { include: { emailAccount: true } }, adapter: true, adapterVersion: true, loginMutationEnvelope: true } });
    if (!approval || approval.revokedAt || approval.expiresAt <= new Date() || approval.allowedStage !== "clean_login") throw new Error("production_clean_login_approval_invalid");
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "";
    if (!/^[0-9a-f]{40}$/u.test(releaseSha) || approval.releaseSha !== releaseSha) throw new Error("production_clean_login_release_mismatch");
    if (!approval.oneShot || approval.status !== "APPROVED_NOT_STARTED" || approval.consumedAt) throw new Error("production_clean_login_approval_unavailable");
    const envelope = approval.loginMutationEnvelope;
    if (!envelope || envelope.status !== "REVIEWED" || envelope.allowedMethod !== "POST" || !envelope.allowedPath || envelope.maxPostCount !== 1 || !envelope.allowedBeforeAssertionOnly || envelope.adapterVersionId !== approval.adapterVersionId || approval.loginMutationEnvelopeVersion !== envelope.envelopeVersion || approval.loginMutationEnvelopeHash !== envelope.envelopeHash || !approval.loginMutationSubmitEvidenceHash || approval.loginMutationSubmitEvidenceHash !== envelope.expectedSubmitEvidenceHash || !approval.accountSecretReference || approval.accountSecretReference !== approval.siteAccountCredential.secretRef) throw new Error("production_clean_login_approval_binding_invalid");
    const hash = cleanLoginApprovalHash({ siteId: approval.siteId, credentialId: approval.siteAccountCredentialId, adapterId: approval.adapterId, adapterVersionId: approval.adapterVersionId, approvedByUserId: approval.approvedByUserId, expiresAt: approval.expiresAt, policyReference: approval.policyReference, maxBudgetUsd: Number(approval.maxBudgetUsd), releaseSha, oneShot: true, envelopeId: envelope.id, envelopeVersion: envelope.envelopeVersion, envelopeHash: envelope.envelopeHash, submitEvidenceHash: envelope.expectedSubmitEvidenceHash!, accountSecretReference: approval.accountSecretReference });
    if (hash !== approval.approvalHash) throw new Error("production_clean_login_approval_hash_mismatch");
    if (Number(approval.maxBudgetUsd) <= 0 || Number(approval.maxBudgetUsd) > 1) throw new Error("production_clean_login_budget_invalid");
    if (!approval.site.automationAllowed || (approval.site.disabledUntil && approval.site.disabledUntil > new Date())) throw new Error("production_clean_login_policy_not_ready");
    if (approval.siteAccountCredential.status !== "confirmed" || !approval.siteAccountCredential.confirmedAt || !approval.siteAccountCredential.emailAccount || !approval.siteAccountCredential.emailAccountId || approval.siteAccountCredential.emailAccount.status === "disabled") throw new Error("production_clean_login_account_not_confirmed");
    if (!["canary", "production"].includes(approval.adapter.status) || approval.adapter.type !== "exact") throw new Error("production_clean_login_adapter_not_exact");
    const binding = await this.prisma.adapterPlatformBinding.findFirst({ where: { domain: approval.site.domain, adapterId: approval.adapterId, adapterVersionId: approval.adapterVersionId } });
    if (!binding) throw new Error("production_clean_login_exact_binding_missing");
    const evidence = await this.prisma.sitePermissionEvidence.findFirst({ where: { siteId: approval.siteId, evidenceReference: approval.policyReference, revokedAt: null, scope: { has: "automation:execute" }, OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] } });
    if (!evidence) throw new Error("production_clean_login_policy_approval_missing");
    const parsed = SiteContractSchema.safeParse(approval.adapterVersion.contract); if (!parsed.success || !parsed.data.loginFlow) throw new Error("production_clean_login_contract_missing_static_login_flow");
    if (parsed.data.domain !== approval.site.domain || parsed.data.policy.automationAllowed !== true || parsed.data.policy.humanGates.length) throw new Error("production_clean_login_contract_not_safe");
    const password = await readSiteAccountPassword(approval.siteAccountCredential.secretRef, { siteId: approval.siteId, emailAccountId: approval.siteAccountCredential.emailAccountId });
    return { approvalId: approval.id, releaseSha, siteId: approval.siteId, domain: approval.site.domain, credentialId: approval.siteAccountCredentialId, adapterId: approval.adapterId, adapterVersionId: approval.adapterVersionId, budgetMaxUsd: Number(approval.maxBudgetUsd), contract: parsed.data, loginFlow: parsed.data.loginFlow, email: approval.siteAccountCredential.emailAccount.email, password };
  }

  /** Read-only gate inspection. It intentionally never opens a browser, reads a
   * secret, creates a run, or creates an approval record. */
  async readiness(siteId: string): Promise<ProductionCleanLoginReadiness> {
    const site = await this.prisma.site.findUnique({ where: { id: siteId }, include: { accountCredentials: { include: { emailAccount: true } } } });
    if (!site) throw new Error("production_clean_login_site_not_found");
    const credential = site.accountCredentials.find((item) => item.status === "confirmed" && Boolean(item.confirmedAt) && item.emailAccount?.status !== "disabled" && Boolean(item.secretRef) && Boolean(item.emailAccount?.secretRef));
    const binding = await this.prisma.adapterPlatformBinding.findFirst({ where: { domain: site.domain, adapter: { type: "exact", status: { in: ["canary", "production"] } } }, include: { adapter: true, adapterVersion: true, siteContract: true }, orderBy: { confidence: "desc" } });
    const rawContract = binding?.adapterVersion?.contract ?? binding?.siteContract?.contract;
    const adapterVersion = binding?.adapterVersion;
    const parsed = SiteContractSchema.safeParse(rawContract);
    const loginFlow = parsed.success ? parsed.data.loginFlow : undefined;
    const releaseSha = this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim() ?? "";
    const approval = credential && adapterVersion && /^[0-9a-f]{40}$/u.test(releaseSha) ? await this.prisma.productionCleanLoginApproval.findFirst({ where: { siteId, siteAccountCredentialId: credential.id, adapterId: binding!.adapterId, adapterVersionId: adapterVersion.id, allowedStage: "clean_login", releaseSha, oneShot: true, status: "APPROVED_NOT_STARTED", consumedAt: null, revokedAt: null, expiresAt: { gt: new Date() }, loginMutationEnvelopeId: { not: null }, loginMutationSubmitEvidenceHash: { not: null }, accountSecretReference: credential.secretRef }, include: { loginMutationEnvelope: true }, orderBy: { approvedAt: "desc" } }) : null;
    const approvalReady = Boolean(approval?.loginMutationEnvelope?.status === "REVIEWED" && approval.loginMutationEnvelope.adapterVersionId === adapterVersion?.id && approval.loginMutationEnvelopeVersion === approval.loginMutationEnvelope.envelopeVersion && approval.loginMutationEnvelopeHash === approval.loginMutationEnvelope.envelopeHash && approval.loginMutationSubmitEvidenceHash === approval.loginMutationEnvelope.expectedSubmitEvidenceHash);
    const policyApproved = Boolean(approvalReady && approval && await this.prisma.sitePermissionEvidence.findFirst({ where: { siteId, evidenceReference: approval.policyReference, revokedAt: null, scope: { has: "automation:execute" }, OR: [{ validUntil: null }, { validUntil: { gt: new Date() } }] } }));
    const contractValid = Boolean(parsed.success && loginFlow && parsed.data.domain === site.domain && parsed.data.adapterType === "exact" && parsed.data.policy.automationAllowed === true && parsed.data.policy.humanGates.length === 0);
    const dashboardAssertionDefined = Boolean(loginFlow?.successAssertions.some((item) => item.kind === "element_visible" || item.kind === "url_matches"));
    const captchaStopMapped = Boolean(loginFlow?.captchaStopSelectors.length);
    const mailboxReady = Boolean(credential);
    const accountConfirmed = Boolean(credential);
    const blockingReasons = [
      !site.automationAllowed && "site_automation_policy_disabled",
      site.requiresCaptcha && "site_marked_captcha_required",
      !accountConfirmed && "confirmed_credential_or_secret_reference_missing",
      !mailboxReady && "mailbox_not_ready",
      !binding && "reviewed_exact_binding_missing",
      !contractValid && "static_login_contract_invalid_or_missing",
      !captchaStopMapped && "captcha_stop_mapping_missing",
      !dashboardAssertionDefined && "dashboard_assertion_missing",
      !policyApproved && "current_operator_clean_login_approval_missing"
    ].filter(Boolean) as string[];
    return {
      domain: site.domain, siteId, credentialId: credential?.id ?? null, adapterId: binding?.adapterId ?? null, adapterVersionId: binding?.adapterVersionId ?? null,
      contractValid, accountConfirmed, policyApproved, mailboxReady, captchaStopMapped, dashboardAssertionDefined, maxUsd: 1,
      executionReady: blockingReasons.length === 0,
      blockingReasons,
      proposedApproval: credential && binding?.adapterVersion ? { siteId, credentialId: credential.id, adapterId: binding.adapterId, adapterVersionId: binding.adapterVersion.id, allowedStage: "clean_login", releaseSha, oneShot: true, reviewedEnvelope: "required", submitEvidenceHash: "required", accountSecretReference: "bound_to_current_credential", maxBudgetUsd: 1, policyReference: null, expiresAt: "operator_to_set", approvalHash: "computed_only_after_operator_and_policy_reference" } : null
    };
  }

  async execute(input: ProductionCleanLoginInput) {
    this.assertExecutionEnabled();
    const ready = await this.preflight(input);
    this.assertAllowlisted(ready.siteId);
    const claimed = await this.prisma.productionCleanLoginApproval.updateMany({ where: { id: ready.approvalId, oneShot: true, status: "APPROVED_NOT_STARTED", consumedAt: null, releaseSha: ready.releaseSha, expiresAt: { gt: new Date() } }, data: { status: "RUNNING", consumedAt: new Date(), ...CLEAN_LOGIN_APPROVAL_WRITER } });
    if (claimed.count !== 1) throw new Error("production_clean_login_approval_already_consumed");
    const run = await this.runs.createRun({ idempotencyKey: `production-clean-login:${input.approvalId}`, siteId: ready.siteId, budgetMaxUsd: ready.budgetMaxUsd });
    let current = run;
    try {
      current = await this.runs.transition({ id: current.id, expectedVersion: current.version, to: PlatformRunStatus.ANALYZING, stage: "production_preflight" });
      current = await this.runs.transition({ id: current.id, expectedVersion: current.version, to: PlatformRunStatus.ELIGIBLE, stage: "production_preflight" });
      current = await this.runs.transition({ id: current.id, expectedVersion: current.version, to: PlatformRunStatus.EXACT_ADAPTER_FOUND, stage: "production_preflight", payload: { adapterId: ready.adapterId } });
      current = await this.runs.bindAdapter({ id: current.id, expectedVersion: current.version, adapterId: ready.adapterId, adapterVersionId: ready.adapterVersionId, stage: "production_preflight" });
      current = await this.runs.transition({ id: current.id, expectedVersion: current.version, to: PlatformRunStatus.ADAPTER_READY, stage: "production_preflight" });
      current = await this.runs.transition({ id: current.id, expectedVersion: current.version, to: PlatformRunStatus.REGISTERED, stage: "account_reuse", existingAccountReady: true, payload: { credentialId: ready.credentialId } });
      current = await this.runs.transition({ id: current.id, expectedVersion: current.version, to: PlatformRunStatus.CLEAN_LOGIN_RUNNING, stage: "clean_login" });
      const started = Date.now(); const result = await this.runtime.execute({ contract: ready.contract, flow: loginFlowActions(ready.loginFlow), values: { email: ready.email, password: ready.password }, stage: "clean_login", timeoutMs: ready.loginFlow.timeoutMs, stopSelectors: ready.loginFlow.captchaStopSelectors, failureSelectors: ready.loginFlow.failureSelectors, isTerminal: async () => false, onEvent: async (eventType, payload) => { await this.runs.appendEvent({ id: current.id, expectedVersion: current.version, stage: "clean_login", eventType, payload }); current = await this.runs.getRun(current.id) ?? current; } });
      if (result.initialCookies.length) throw new Error("production_clean_login_context_not_fresh");
      const authRef = await this.authState.save({ siteId: ready.siteId, credentialId: ready.credentialId, storageState: result.storageState });
      await this.prisma.platformAccount.create({ data: { siteId: ready.siteId, siteAccountCredentialId: ready.credentialId, externalAccountId: ready.email, secretRef: authRef, cleanLoginPassed: true, cleanLoginCheckedAt: new Date(), ...buildCleanLoginProvenance(current) } });
      current = await this.runs.recordCost({ id: current.id, expectedVersion: current.version, browserSeconds: Math.max(1, Math.ceil((Date.now() - started) / 1000)) });
      const completed = await this.runs.transition({ id: current.id, expectedVersion: current.version, to: PlatformRunStatus.CLEAN_LOGIN_OK, stage: "clean_login", separateCleanLoginRun: true, payload: { freshContext: true, initialCookieCount: 0 } });
      await this.prisma.productionCleanLoginApproval.update({ where: { id: ready.approvalId }, data: { status: "COMPLETED", ...CLEAN_LOGIN_APPROVAL_WRITER } });
      return completed;
    } catch (error) {
      const latest = await this.runs.getRun(current.id); if (latest && !["FAILED", "HUMAN_REQUIRED", "QUARANTINED", "LIVE"].includes(latest.status)) await this.runs.recordFailure({ id: latest.id, expectedVersion: latest.version, code: failureCode(error), message: safe(error), stage: "clean_login" });
      await this.prisma.productionCleanLoginApproval.update({ where: { id: ready.approvalId }, data: { status: "FAILED", ...CLEAN_LOGIN_APPROVAL_WRITER } });
      throw error;
    }
  }
  private assertExecutionEnabled() { if (!this.flags.enabled("NEW_PLATFORM_PIPELINE") || !this.flags.enabled("NEW_ADAPTER_RESOLVER") || !this.flags.enabled("PLATFORM_CANARY_EXECUTION") || !this.flags.enabled("PLATFORM_PRODUCTION_CANARY")) throw new Error("production_clean_login_execution_disabled"); }
  private assertAllowlisted(siteId: string) { const allowed = (this.config.get<string>("PLATFORM_PRODUCTION_CANARY_SITE_IDS", "") ?? "").split(",").map((value) => value.trim()).filter(Boolean); if (allowed.length !== 1 || allowed[0] !== siteId) throw new Error("production_clean_login_site_not_allowlisted"); }
}
function buildCleanLoginProvenance(run: { id: string; idempotencyKey: string; intentId: string | null; cohortId: string | null; policyVersion: string | null; mutationIntentId: string | null }) {
  return { ...buildWriterProvenance("production-clean-login-runner", { intentId: run.intentId ?? run.idempotencyKey, runId: run.id, cohortId: run.cohortId, policyVersion: run.policyVersion ?? "production-clean-login/v1", mutationIntentId: run.mutationIntentId }), runId: run.id };
}
function failureCode(error: unknown) { const message = String(error); if (message.includes("captcha")) return PlatformFailureCode.CAPTCHA_REQUIRED; if (message.includes("login")) return PlatformFailureCode.LOGIN_FAILED; return PlatformFailureCode.UNKNOWN; }
function safe(error: unknown) { return (error instanceof Error ? error.message : "production_clean_login_failed").replace(/[A-Za-z0-9_-]{12,}/g, "[REDACTED]").slice(0, 240); }
