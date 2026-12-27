import { createHash } from "node:crypto";
import "reflect-metadata";
import { from, lastValueFrom } from "rxjs";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { RequestMethod } from "@nestjs/common";
import { ConflictException } from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { ConfigService } from "@nestjs/config";
import { UserRole, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { compileVNextTypedApiContract } from "@veriflow/shared";
import { AuditRequestContext } from "../common/audit-request-context";
import { MutationAuditInterceptor } from "../common/mutation-audit.interceptor";
import { ROLES_KEY } from "../common/roles.decorator";
import { ACCEPTED_EVIDENCE_MANIFEST_SCHEMA_VERSION, PlatformAcceptedEvidenceMaterializerService } from "./platform-accepted-evidence-manifest.service";
import { AI_ADAPTER_CANDIDATE_PROMPT_VERSION, AI_ADAPTER_CANDIDATE_SCHEMA, PlatformAiAdapterCandidateService, runtimeLabelHash, candidateCorrectionReasonCodes, candidateEvidenceCatalog, parseVNextAdapterCandidateDraft, type AiAdapterCandidateProposal } from "./platform-ai-adapter-candidate.service";
import { PlatformAiController } from "./platform-ai.controller";
import { completeVNextCandidateRoute } from "./platform-vnext-adapter-candidate-contract";
import { PlatformAgentStructuredOutputProvider } from "./platform-agent-runtime-adapters";
import { stableSerialize } from "./platform-domain";
import { PlatformEvidenceAggregationService } from "./platform-evidence-aggregation.service";
import { EVIDENCE_QUALIFICATION_SCHEMA_VERSION } from "./platform-evidence-qualification.service";
import { PlatformFlagsService } from "./platform-flags";
import { validateStrictModelRequestSchema, type PlatformModelPort } from "./platform-model-port";
import { CreateSubscriptionAgentAdapterCandidateDto } from "./platform-run.dto";
import { siteEvidencePackageCanonical, type SiteEvidenceFactInput, type SiteEvidencePackageInput, type SiteStateSnapshot } from "./platform-site-state-model";

const HASH_A = "a".repeat(64), HASH_B = "b".repeat(64), MANIFEST_ID = "manifest-1";

describe("PlatformAiAdapterCandidateService", () => {
  it("builds a static VNext semantic candidate from accepted immutable evidence through ModelPort", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const request = vi.mocked(harness.model.generate).mock.calls[0]![0];
    expect(request.context).toMatchObject({ operation: "AI_ADAPTER_CANDIDATE", ordinal: 1, schemaRepairAttempt: 0 });
    expect(request.context.intentRef).toBe(persistedCandidate(harness).idempotencyKey);
    expect(request.context.budgetScopeRef).toMatch(/^adapter-site-site-1-[a-f0-9]{16}$/u);
    expect(request.maxOutputTokens).toBe(280);
    expect(request.input).not.toContain("[name=\"email\"]");
    expect(request.input).not.toContain("ref-email");
    expect(validateStrictModelRequestSchema(request.schema)).toBeNull();
    expect(harness.projector.projectRequestCost(request)).toBeLessThanOrEqual(.26);

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.validation).toMatchObject({ valid: true, routable: false, usedEvidenceReferenceIds: ["ref-login", "ref-email", "ref-password", "ref-login-submit"] });
    expect(created.contract).toMatchObject({
      schemaVersion: "vnext-adapter-candidate-draft/v1", state: "STATIC_VALIDATED", routability: "UNKNOWN", certification: "NOT_ELIGIBLE", planningMode: "STAGED",
      source: { acceptedEvidenceManifestId: MANIFEST_ID, manifestHash: HASH_A, snapshotHash: HASH_B },
      proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
      routes: {
        LOGIN: expect.arrayContaining([expect.objectContaining({ tool: "CLICK", derivedIntent: "LOGIN_SUBMIT", semanticFamily: expect.stringMatching(/^CLICK:BUTTON:sha256:/u) })]),
      },
      unresolvedStages: ["PLACEMENT", "PUBLIC_VERIFICATION"],
    });
    expect(created.contract.routes).not.toHaveProperty("PLACEMENT");
    expect(parseVNextAdapterCandidateDraft(created.contract)).not.toBeNull();
    expect(result.id).toBe("candidate-created");
  });

  it("allows an authorized candidate site to produce only a non-routable adapter candidate", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    harness.prisma.site.findUnique.mockResolvedValueOnce({ id: "site-1", domain: "example.test", status: "candidate", automationAllowed: true });

    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    expect(result.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(persistedCandidate(harness).contract).toMatchObject({ routability: "UNKNOWN", certification: "NOT_ELIGIBLE" });
    expect(harness.prisma.adapterVersion.create).not.toHaveBeenCalled();
  });

  it("persists explicit operator approval before a project can bind canary authority", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    const candidate = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const reviewed = await harness.service.review(candidate.id, "approve", "Reviewed evidence-backed route", { sub: "operator-1", email: "operator@example.test", role: "operator" } as never);

    expect(reviewed.status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
    expect(harness.prisma.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "vnext_adapter_candidate_approved_for_project_canary", entityId: candidate.id }) }));
    expect(harness.prisma.adapterVersion.create).not.toHaveBeenCalled();
  });

  it("persists operator rejection without creating execution authority", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    const candidate = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const reviewed = await harness.service.review(candidate.id, "reject", "Route does not match the observed surface", { sub: "operator-1", email: "operator@example.test", role: "operator" } as never);

    expect(reviewed.status).toBe(VNextAdapterCandidateDraftStatus.REJECTED);
    expect(harness.prisma.auditEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "vnext_adapter_candidate_rejected" }) }));
  });

  it("still rejects non-researchable site statuses before model dispatch", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    harness.prisma.site.findUnique.mockResolvedValueOnce({ id: "site-1", domain: "example.test", status: "archived", automationAllowed: true });

    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).rejects.toThrow("ai_adapter_candidate_site_not_eligible");
    expect(harness.model.generate).not.toHaveBeenCalled();
  });

  it("persists an invalid UNKNOWN candidate when the model invents an evidence alias", async () => {
    const proposal = validProposal(); proposal.f[0]!.a[1]!.e = "e99";
    const harness = setup(acceptedSnapshot(), { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.INVALID);
    expect(created.validation).toMatchObject({ valid: false, errors: expect.arrayContaining(["unknown_action_evidence:LOGIN:1"]), routable: false });
    expect(created.contract).toMatchObject({ routability: "UNKNOWN", certification: "NOT_ELIGIBLE" });
  });

  it("allows attempt two only as a validation-bound correction of attempt one", async () => {
    const previous = {
      id: "candidate-invalid-1", siteId: "site-1", acceptedEvidenceManifestId: MANIFEST_ID, manifestHash: HASH_A, snapshotHash: HASH_B,
      attemptOrdinal: 1, idempotencyKey: "attempt-one", candidateRef: "adapter-candidate-draft:previous", status: VNextAdapterCandidateDraftStatus.INVALID,
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
      validation: { valid: false, errors: ["unknown_action_evidence:LOGIN:1"], routable: false },
    };
    const harness = setup(acceptedSnapshot(), { value: validProposal() }, previous);

    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A, attemptOrdinal: 2, correctionCandidateId: previous.id });

    const request = vi.mocked(harness.model.generate).mock.calls[0]![0];
    expect(JSON.parse(request.input).c).toEqual({ prior: previous.candidateRef, fix: ["unknown_action_evidence:LOGIN:1"] });
    expect(request.maxOutputTokens).toBe(512);
    expect(result.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(result.contract).toMatchObject({ repair: { used: 1, max: 1 } });
    expect(parseVNextAdapterCandidateDraft(result.contract)).not.toBeNull();
    expect(persistedCandidate(harness).validation).toMatchObject({ correctionSourceCandidateId: previous.id, correctionReasonCodes: ["unknown_action_evidence:LOGIN:1"] });
  });

  it("rejects an unbound second attempt before model dispatch", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A, attemptOrdinal: 2 })).rejects.toThrow("ai_adapter_candidate_input_invalid");
    expect(harness.model.generate).not.toHaveBeenCalled();
  });

  it("rejects correction of a non-retryable provider failure before model dispatch", async () => {
    const previous = {
      id: "candidate-provider-failure", siteId: "site-1", acceptedEvidenceManifestId: MANIFEST_ID, manifestHash: HASH_A, snapshotHash: HASH_B,
      attemptOrdinal: 1, idempotencyKey: "attempt-provider", candidateRef: "adapter-candidate-draft:provider", status: VNextAdapterCandidateDraftStatus.INVALID,
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
      validation: { valid: false, errors: ["AI_PROVIDER_AUTHENTICATION_FAILED"], providerFailure: { reasonCode: "AI_PROVIDER_AUTHENTICATION_FAILED", retryable: false }, retryAllowed: false },
    };
    const harness = setup(acceptedSnapshot(), { value: validProposal() }, previous);

    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A, attemptOrdinal: 2, correctionCandidateId: previous.id }))
      .rejects.toThrow("ai_adapter_candidate_correction_reason_missing");
    expect(harness.model.generate).not.toHaveBeenCalled();
  });

  it("fails closed into INVALID when provider output violates the schema", async () => {
    const harness = setup(acceptedSnapshot(), { value: { r: "ACCOUNT_REQUIRED", f: [null], m: [], q: 1 } as never });
    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).resolves.toBeDefined();
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.INVALID);
    expect(created.validation).toMatchObject({ valid: false, routable: false, errors: [expect.stringMatching(/^provider_output_/u)] });
    expect(created.contract).toMatchObject({ state: "DRAFT", routability: "UNKNOWN", routes: {} });
  });

  it("uses a uniquely proved login bootstrap when schema-valid model work is empty", async () => {
    const harness = setup(acceptedSnapshot(), { value: { r: "ACCOUNT_REQUIRED", f: [], m: ["LOGIN_EVIDENCE_MISSING", "PLACEMENT_EVIDENCE_MISSING", "PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: 0 } });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.validation).toMatchObject({ valid: true, routable: false, blockers: ["PUBLIC_VERIFICATION_PRE_CANARY_UNPROVEN"] });
    expect(created.contract).toMatchObject({ routes: { LOGIN: expect.any(Array) }, unresolvedStages: ["PLACEMENT", "PUBLIC_VERIFICATION"] });
    expect(created.missingInformation).not.toContain("LOGIN_EVIDENCE_MISSING");
    expect(harness.prisma.adapterVersion.create).not.toHaveBeenCalled();
  });

  it("permits one bounded correction for a schema-valid draft with missing routes", () => {
    expect(candidateCorrectionReasonCodes({ status: VNextAdapterCandidateDraftStatus.DRAFT, validation: { blockers: ["BOOTSTRAP_ROUTE_INCOMPLETE", "PUBLIC_VERIFICATION_PRE_CANARY_UNPROVEN"] } }))
      .toEqual(["BOOTSTRAP_ROUTE_INCOMPLETE"]);
  });

  it("rejects a mutation intent unless accepted evidence proves a form commit", async () => {
    const snapshot = acceptedSnapshot();
    snapshot.pages[0]!.forms[0]!.method = "GET";
    const harness = setup(snapshot, { value: validProposal() });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).validation).toMatchObject({ errors: expect.arrayContaining(["mutation_commit_not_evidenced:LOGIN:3"]) });
  });

  it("does not static-validate login or placement routes without evidenced entrypoints", async () => {
    const snapshot = acceptedSnapshot();
    snapshot.pages[0]!.pageFacts = snapshot.pages[0]!.pageFacts.filter((fact) => fact.evidenceReferenceId !== "ref-login");
    snapshot.evidenceReferences = snapshot.evidenceReferences.filter((reference) => reference.id !== "ref-login");
    const proposal = validProposal();
    proposal.f[0]!.a.shift();
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.INVALID);
    expect(created.validation).toMatchObject({ valid: false, errors: expect.arrayContaining(["fill_contract_invalid:LOGIN:0"]) });
    expect(created.contract).toMatchObject({ state: "DRAFT", entrypoints: {} });
  });

  it("rejects value references that do not match the observed control role", async () => {
    const proposal = validProposal();
    proposal.f[0]!.a[2]!.e = "e2";
    const harness = setup(acceptedSnapshot(), { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).validation).toMatchObject({ valid: false, errors: expect.arrayContaining(["fill_contract_invalid:LOGIN:2"]) });
  });

  it("rejects reuse of one observed control for multiple semantic actions", async () => {
    const proposal = validProposal();
    proposal.f[0]!.a.splice(2, 0, { t: "FILL", e: "e2", v: "EMAIL", i: "NON_MUTATING_CONTROL" });
    const harness = setup(acceptedSnapshot(), { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).validation).toMatchObject({ valid: false, errors: expect.arrayContaining(["evidence_control_reused:LOGIN:2"]) });
  });

  it("rejects a commit control borrowed from another flow's form", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const proposal = proposalForSnapshot(snapshot, true);
    const aliases = new Map(candidateEvidenceCatalog(snapshot).map((item) => [item.referenceId, item.alias]));
    proposal.f.find((flow) => flow.n === "REGISTRATION")!.a.at(-1)!.e = aliases.get("ref-login-submit")!;
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).validation).toMatchObject({ valid: false, errors: expect.arrayContaining(["control_form_flow_mismatch:REGISTRATION:3"]) });
  });

  it("maps canonical REGISTER form evidence to the REGISTRATION candidate flow", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const harness = setup(snapshot, { value: proposalForSnapshot(snapshot, true) });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).toMatchObject({ planningMode: "STAGED", unresolvedStages: ["LOGIN", "PLACEMENT", "PUBLIC_VERIFICATION"], routes: { REGISTRATION: expect.any(Array) }, entrypoints: { register: "https://example.test/register" } });
    expect(created.contract.routes).not.toHaveProperty("LOGIN");
    expect(created.contract.routes).not.toHaveProperty("PLACEMENT");
  });

  it("assembles one uniquely proved registration bootstrap when the model returns no route", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const harness = setup(snapshot, { value: { r: "ACCOUNT_REQUIRED", f: [], m: ["REGISTRATION_EVIDENCE_MISSING", "LOGIN_EVIDENCE_MISSING"], q: 0 } });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).toMatchObject({
      planningMode: "STAGED",
      entrypoints: { register: "https://example.test/register" },
      routes: { REGISTRATION: expect.arrayContaining([
        expect.objectContaining({ tool: "FILL", valueRef: "EMAIL" }),
        expect.objectContaining({ tool: "FILL", valueRef: "PASSWORD" }),
        expect.objectContaining({ tool: "CLICK", derivedIntent: "REGISTRATION_SUBMIT" }),
      ]) },
    });
    expect(created.missingInformation).not.toContain("REGISTRATION_EVIDENCE_MISSING");
  });

  it("uses login instead of repeating a previously submitted registration", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const proposed = proposalForSnapshot(snapshot, true);
    proposed.f = proposed.f.filter((flow) => flow.n === "REGISTRATION");
    const harness = setup(snapshot, { value: proposed });
    harness.prisma.site.findUnique.mockResolvedValueOnce({
      id: "site-1", domain: "example.test", status: "active", automationAllowed: true,
      accountCredentials: [{
        status: "allocated", confirmedAt: null, firstSubmittedAt: null, secretRef: "legacy-placeholder",
        sourceLane: "LEGACY", mutationIntentId: null, runId: null, intentId: null,
        registrationPlanHash: null, registrationAuthorityPlanHash: null, registrationBindingHash: null,
        registrationOwnerIdentity: null, registrationLeaseId: null, registrationReceiptId: null,
        emailAccount: { status: "available", secretRef: "legacy-mail-secret" },
      }, {
        status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-08-25T00:00:00.000Z"),
        secretRef: "opaque-site-secret", emailAccount: { status: "used", secretRef: "opaque-mail-secret" },
      }],
    });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).toMatchObject({ entrypoints: { login: "https://example.test/login" }, routes: { LOGIN: expect.any(Array) } });
    expect(created.contract.routes).not.toHaveProperty("REGISTRATION");
    const prompt = vi.mocked(harness.model.generate).mock.calls[0]![0].input;
    expect(prompt).toContain("LOGIN_RECOVERY_REQUIRED");
    expect(prompt).not.toContain("opaque-site-secret");
    expect(prompt).not.toContain("opaque-mail-secret");
  });

  it("publishes typed registration values and accepts a contextual registration commit", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const page = snapshot.pages.find((item) => item.url === "https://example.test/register")!;
    const form = page.forms[0]!;
    form.fields[0] = { name: "username", type: "email" };
    form.buttons = ["Register & Create"];
    const username = form.facts.find((item) => item.evidenceReferenceId === "ref-register-email")!;
    username.value = { formIndex: 2, targetType: "field", tag: "input", type: "email", name: "username", label: "Blog Name" };
    const submit = form.facts.find((item) => item.evidenceReferenceId === "ref-register-submit")!;
    submit.value = { formIndex: 2, targetType: "button", tag: "button", visibleText: "Register & Create" };

    const catalog = candidateEvidenceCatalog(snapshot);

    expect(catalog.find((item) => item.referenceId === "ref-register-email")?.summary).toMatchObject({ pv: "USERNAME" });
    expect(catalog.find((item) => item.referenceId === "ref-register-submit")?.summary).toMatchObject({ commit: "REGISTER" });

    const proposal = proposalForSnapshot(snapshot, true);
    proposal.f.find((flow) => flow.n === "REGISTRATION")!.a[1]!.v = "USERNAME";
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
  });

  it("does not turn a secondary registration button into a mutation commit", () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const form = snapshot.pages.find((item) => item.url === "https://example.test/register")!.forms[0]!;
    const submit = form.facts.find((item) => item.evidenceReferenceId === "ref-register-submit")!;
    submit.value = { formIndex: 2, targetType: "button", tag: "button", type: "button", visibleText: "Register & Create" };

    expect(candidateEvidenceCatalog(snapshot).find((item) => item.referenceId === "ref-register-submit")?.summary).not.toHaveProperty("commit");
  });

  it("does not treat a form-owned JavaScript handler as proof of mutation", () => {
    const snapshot = noisyThreeFormSnapshot();
    const placement = snapshot.pages.find((item) => item.url === "https://example.test/profile")!.forms[0]!;
    const save = placement.facts.find((item) => item.evidenceReferenceId === "ref-note-save")!;
    save.value = { ...save.value as Record<string, unknown>, type: "button", runtimeActivation: "DOM_HANDLER" };

    const evidence = candidateEvidenceCatalog(snapshot).find((item) => item.referenceId === "ref-note-save");
    expect(evidence?.summary.commit).toBeUndefined();
  });

  it("keeps an unbound JavaScript-looking placement button non-mutating", () => {
    const snapshot = noisyThreeFormSnapshot();
    const placement = snapshot.pages.find((item) => item.url === "https://example.test/profile")!.forms[0]!;
    const save = placement.facts.find((item) => item.evidenceReferenceId === "ref-note-save")!;
    save.value = { ...save.value as Record<string, unknown>, type: "button", runtimeActivation: "UNPROVEN" };

    const evidence = candidateEvidenceCatalog(snapshot).find((item) => item.referenceId === "ref-note-save");
    expect(evidence?.summary.commit).toBeUndefined();
  });

  it("accepts the exact contextual Create an Account registration commit", () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const form = snapshot.pages.find((item) => item.url === "https://example.test/register")!.forms[0]!;
    form.buttons = ["Create an Account"];
    const submit = form.facts.find((item) => item.evidenceReferenceId === "ref-register-submit")!;
    submit.value = { formIndex: 2, targetType: "button", tag: "button", visibleText: "Create an Account" };

    expect(candidateEvidenceCatalog(snapshot).find((item) => item.referenceId === "ref-register-submit")?.summary).toMatchObject({ commit: "REGISTER" });
  });

  it("keeps password type authoritative over a misleading lexical label", () => {
    const snapshot = acceptedSnapshot();
    const form = snapshot.pages.find((item) => item.url === "https://example.test/login")!.forms[0]!;
    const password = form.facts.find((item) => item.evidenceReferenceId === "ref-password")!;
    password.value = { formIndex: 0, targetType: "field", tag: "input", type: "password", name: "username", label: "Username" };

    expect(candidateEvidenceCatalog(snapshot).find((item) => item.referenceId === "ref-password")?.summary).toMatchObject({ pv: "PASSWORD" });
  });

  it("static-validates an accountless placement without fake registration or login routes", async () => {
    const proposal = validProposal();
    proposal.r = "ACCOUNTLESS";
    proposal.f = proposal.f.filter((flow) => flow.n === "PLACEMENT");
    const harness = setup(acceptedSnapshot(), { value: proposal });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).toMatchObject({
      accountRoute: "ACCOUNTLESS",
      entrypoints: { placement: "https://example.test/profile" },
      routes: { PLACEMENT: expect.any(Array) },
      unresolvedStages: ["PUBLIC_VERIFICATION"],
    });
    expect(created.contract.entrypoints).not.toHaveProperty("login");
    expect(created.contract.routes).not.toHaveProperty("LOGIN");
    expect(parseVNextAdapterCandidateDraft(created.contract)).not.toBeNull();
  });

  it("deterministically drops account flows when AI selects an accountless route", async () => {
    const proposal = validProposal();
    proposal.r = "ACCOUNTLESS";
    const harness = setup(acceptedSnapshot(), { value: proposal });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.validation).toMatchObject({ valid: true, errors: [] });
    expect(created.contract).toMatchObject({
      accountRoute: "ACCOUNTLESS",
      entrypoints: { placement: "https://example.test/profile" },
      routes: { PLACEMENT: expect.any(Array) },
      unresolvedStages: ["PUBLIC_VERIFICATION"],
    });
    expect(created.contract.entrypoints).not.toHaveProperty("login");
    expect(created.contract.routes).not.toHaveProperty("LOGIN");
  });

  it("uses a complete accountless placement route when AI selects an incomplete login bootstrap", async () => {
    const snapshot = accountlessPublishingSnapshotWithIncompleteLogin();
    const aliases = new Map(candidateEvidenceCatalog(snapshot).map((item) => [item.referenceId, item.alias]));
    const proposal: AiAdapterCandidateProposal = { r: "ACCOUNT_REQUIRED", f: [{ n: "LOGIN", a: [
      { t: "NAVIGATE", e: aliases.get("ref-request-login")!, v: null, i: "NAVIGATION" },
      { t: "FILL", e: aliases.get("ref-request-email")!, v: "EMAIL", i: "NON_MUTATING_CONTROL" },
      { t: "CLICK", e: aliases.get("ref-request-submit")!, v: null, i: "LOGIN_SUBMIT" },
    ] }], m: ["LOGIN_EVIDENCE_MISSING", "PLACEMENT_EVIDENCE_MISSING", "PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: .81 };
    const harness = setup(snapshot, { value: proposal });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).toMatchObject({
      accountRoute: "ACCOUNTLESS",
      entrypoints: { placement: "https://example.test/" },
      routes: { PLACEMENT: expect.arrayContaining([
        expect.objectContaining({ valueRef: "PLACEMENT_CONTENT" }),
        expect.objectContaining({ derivedIntent: "PLACEMENT_WRITE" }),
      ]) },
      unresolvedStages: ["PUBLIC_VERIFICATION"],
    });
    expect(created.contract.routes).not.toHaveProperty("LOGIN");
    expect(created.missingInformation).not.toContain("PLACEMENT_EVIDENCE_MISSING");
  });

  it("binds a placement value ref from evidence instead of the model's incompatible guess", async () => {
    const snapshot = accountlessPublishingSnapshot();
    const aliases = new Map(candidateEvidenceCatalog(snapshot).map((item) => [item.referenceId, item.alias]));
    const proposal: AiAdapterCandidateProposal = { r: "ACCOUNTLESS", f: [{ n: "PLACEMENT", a: [
      { t: "NAVIGATE", e: aliases.get("ref-publish-form")!, v: null, i: "NAVIGATION" },
      { t: "FILL", e: aliases.get("ref-publish-text")!, v: "WEBSITE", i: "NON_MUTATING_CONTROL" },
      { t: "CLICK", e: aliases.get("ref-publish-go")!, v: null, i: "PLACEMENT_WRITE" },
    ] }], m: ["PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: .92 };
    const harness = setup(snapshot, { value: proposal });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).toMatchObject({ accountRoute: "ACCOUNTLESS", entrypoints: { placement: "https://example.test/" }, routes: { PLACEMENT: [
      expect.objectContaining({ semanticFamily: "NAVIGATION:ROOT" }),
      expect.objectContaining({ semanticFamily: "FILL:PLACEMENT_CONTENT", valueRef: "PLACEMENT_CONTENT" }),
      expect.objectContaining({ semanticFamily: expect.stringMatching(/^CLICK:BUTTON:sha256:/u), derivedIntent: "PLACEMENT_WRITE" }),
    ] } });
    const prompt = JSON.parse(vi.mocked(harness.model.generate).mock.calls[0]![0].input);
    expect(prompt.x).toEqual(expect.arrayContaining([
      expect.objectContaining({ k: "FORM", s: expect.objectContaining({ semantic: "PLACEMENT" }) }),
      expect.objectContaining({ k: "CONTROL", s: expect.objectContaining({ pv: "PLACEMENT_CONTENT" }) }),
      expect.objectContaining({ k: "CONTROL", s: expect.objectContaining({ commit: "PLACEMENT" }) }),
    ]));
  });

  it("still rejects an internal URL or slug field mislabeled as the target website", async () => {
    const snapshot = accountlessPublishingSnapshot();
    const aliases = new Map(candidateEvidenceCatalog(snapshot).map((item) => [item.referenceId, item.alias]));
    const proposal: AiAdapterCandidateProposal = { r: "ACCOUNTLESS", f: [{ n: "PLACEMENT", a: [
      { t: "NAVIGATE", e: aliases.get("ref-publish-form")!, v: null, i: "NAVIGATION" },
      { t: "FILL", e: aliases.get("ref-publish-url")!, v: "WEBSITE", i: "NON_MUTATING_CONTROL" },
      { t: "CLICK", e: aliases.get("ref-publish-go")!, v: null, i: "PLACEMENT_WRITE" },
    ] }], m: [], q: .9 };
    const harness = setup(snapshot, { value: proposal });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    expect(persistedCandidate(harness)).toMatchObject({ status: VNextAdapterCandidateDraftStatus.INVALID, validation: { errors: ["fill_contract_invalid:PLACEMENT:1"] } });
  });

  it("binds one evidence-backed typed API capability without asking AI to invent endpoints", async () => {
    const harness = setup(acceptedTypedApiSnapshot(), { value: { r: "ACCOUNT_REQUIRED", f: [], m: ["PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: .9 } });

    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });

    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).toMatchObject({
      accountRoute: "ACCOUNT_REQUIRED",
      executor: { kind: "TYPED_API", evidenceReferenceId: "ref-typed-api" },
      unresolvedStages: ["PUBLIC_VERIFICATION"],
    });
    expect(created.contract.routes.REGISTRATION).toEqual(expect.arrayContaining([expect.objectContaining({ semanticFamily: "TYPED_API:REGISTRATION", derivedIntent: "REGISTRATION_SUBMIT" })]));
    expect(created.contract.routes.PLACEMENT).toEqual(expect.arrayContaining([expect.objectContaining({ semanticFamily: "TYPED_API:PLACEMENT", derivedIntent: "PLACEMENT_WRITE" })]));
    expect(parseVNextAdapterCandidateDraft(created.contract)).not.toBeNull();
  });

  it("records a retryable provider failure without changing site state or creating AdapterVersion", async () => {
    const harness = setup(acceptedSnapshot(), { value: null, failure: { reasonCode: "AI_PROVIDER_REQUEST_TIMEOUT", classification: "TRANSPORT_ERROR", retryable: true } });
    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(result.status).toBe(VNextAdapterCandidateDraftStatus.INVALID);
    expect(persistedCandidate(harness).validation).toMatchObject({ retryAllowed: true, routable: false });
    expect(harness.prisma.site.update).not.toHaveBeenCalled();
    expect(harness.prisma.adapterVersion.create).not.toHaveBeenCalled();
  });

  it("returns the exact idempotent candidate before a second paid request", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() }, { id: "candidate-existing" });
    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(result.id).toBe("candidate-existing");
    expect(harness.model.generate).not.toHaveBeenCalled();
  });

  it("returns the winning GENERATING reservation when concurrent requests race", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    const winner = { id: "candidate-in-flight", status: VNextAdapterCandidateDraftStatus.GENERATING, generationLeaseToken: "winner", generationLeaseExpiresAt: new Date(Date.now() + 60_000) };
    harness.prisma.vNextAdapterCandidateDraft.create.mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow.mockResolvedValueOnce(winner);
    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(result).toBe(winner);
    expect(harness.model.generate).not.toHaveBeenCalled();
    expect(harness.prisma.vNextAdapterCandidateDraft.updateMany).not.toHaveBeenCalled();
  });

  it("fails before ModelPort when accepted-manifest lineage does not match", async () => {
    const malformed = acceptedSnapshot(); malformed.source.aggregation!.acceptedEvidenceManifest!.manifestHash = "c".repeat(64);
    const harness = setup(malformed, { value: validProposal() });
    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).rejects.toThrow("ai_adapter_candidate_accepted_evidence_invalid");
    expect(harness.model.generate).not.toHaveBeenCalled();
  });

  it("does not require a separate permission evidence record for an autonomous candidate", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    harness.prisma.sitePermissionEvidence.findMany.mockResolvedValueOnce([{ id: "permission-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: new Date(), validUntil: null }] as any);
    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).resolves.toMatchObject({ status: VNextAdapterCandidateDraftStatus.STATIC_VALIDATED });
    expect(harness.model.generate).toHaveBeenCalledOnce();
  });

  it("reclaims an expired GENERATING lease and settles through the same idempotency key", async () => {
    const existing = { id: "candidate-stale", status: VNextAdapterCandidateDraftStatus.GENERATING, generationLeaseToken: "expired", generationLeaseExpiresAt: new Date(Date.now() - 60_000) };
    const harness = setup(acceptedSnapshot(), { value: validProposal() }, existing);
    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(result.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(harness.model.generate).toHaveBeenCalledOnce();
    expect(harness.prisma.vNextAdapterCandidateDraft.updateMany).toHaveBeenCalledTimes(2);
    expect(persistedCandidate(harness)).toMatchObject({ generationLeaseToken: null, generationLeaseExpiresAt: null });
  });

  it("terminalizes the owned reservation when cost preflight throws", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    harness.model.projectRequestCost = () => 99;
    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).rejects.toThrow("ai_adapter_candidate_request_exceeds_budget");
    expect(persistedCandidate(harness)).toMatchObject({ status: VNextAdapterCandidateDraftStatus.INVALID, generationLeaseToken: null, generationLeaseExpiresAt: null });
    expect(harness.model.generate).not.toHaveBeenCalled();
  });

  it("persists only a closed diagnostic code when ModelPort throws sensitive text", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    vi.mocked(harness.model.generate).mockRejectedValueOnce(new Error("password=do-not-persist token=secret"));
    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).rejects.toThrow("do-not-persist");
    expect(JSON.stringify(persistedCandidate(harness).validation)).toBe('{"valid":false,"errors":["generation_exception:UNEXPECTED_ERROR"],"blockers":[],"routable":false,"retryAllowed":true}');
    expect(candidateCorrectionReasonCodes(persistedCandidate(harness))).toEqual(["RETRYABLE_GENERATION_FAILURE"]);
  });

  it("keeps the largest admitted evidence catalog under the per-request ceiling", async () => {
    const harness = setup(maximumCatalogSnapshot(), { value: validProposal() });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const request = vi.mocked(harness.model.generate).mock.calls[0]![0];
    expect(JSON.parse(request.input).x).toHaveLength(16);
    expect(harness.projector.projectRequestCost(request)).toBeLessThanOrEqual(.26);
  });
});

/** The generator declares e-mail verification only from an accepted notice fact on the page of the registration it
 * will actually run, and only for an error-free, complete, account-required browser registration that fills EMAIL. */
describe("e-mail verification declaration from research notices", () => {
  const REGISTER = "https://example.test/register";
  const empty = { r: "ACCOUNT_REQUIRED", f: [], m: ["REGISTRATION_EVIDENCE_MISSING"], q: 0 } satisfies AiAdapterCandidateProposal;

  it("declares MAGIC_LINK for the deterministic registration bootstrap and keeps it through the real parser", async () => {
    const harness = setup(withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]), { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expect(parseVNextAdapterCandidateDraft(created.contract)?.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expect(created.validation).toMatchObject({ valid: true, errors: [], emailVerificationEvidenceReferenceIds: ["ref-notice-MAGIC_LINK"] });
    expect(created.validation).not.toHaveProperty("emailVerificationDiagnostics");
    expect(created.contract.candidateHash).not.toBe(NOTICE_FREE_GOLDEN.registrationBootstrap.candidateHash);
    // The key is a function of the accepted evidence and the unchanged prompt version only (this harness pins the
    // snapshot hash, so the key equals the notice-free one; on real evidence the snapshot hash itself moves).
    expect(created.idempotencyKey).toBe(NOTICE_FREE_GOLDEN.registrationBootstrap.idempotencyKey);
    expectPromptWithoutNotice(harness);
  });

  it("declares MAGIC_LINK for a model-proposed registration on the same evidence", async () => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const harness = setup(snapshot, { value: proposalForSnapshot(snapshot, true) });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).contract.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expectPromptWithoutNotice(harness);
  });

  it("declares on the deterministic fallback that replaces an incomplete model route", async () => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const proposal = proposalForSnapshot(snapshot, true);
    proposal.f = [{ n: "REGISTRATION", a: proposal.f.find((flow) => flow.n === "REGISTRATION")!.a.slice(0, 2) }];
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract.routes.REGISTRATION).toEqual(expect.arrayContaining([expect.objectContaining({ derivedIntent: "REGISTRATION_SUBMIT" })]));
    expect(created.contract.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
  });

  it("declares on a bounded attempt-two correction", async () => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const previous = {
      id: "candidate-invalid-1", siteId: "site-1", acceptedEvidenceManifestId: MANIFEST_ID, manifestHash: HASH_A, snapshotHash: HASH_B,
      attemptOrdinal: 1, idempotencyKey: "attempt-one", candidateRef: "adapter-candidate-draft:previous", status: VNextAdapterCandidateDraftStatus.INVALID,
      promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION, validation: { valid: false, errors: ["unknown_action_evidence:REGISTRATION:1"], routable: false },
    };
    const harness = setup(snapshot, { value: proposalForSnapshot(snapshot, true) }, previous);
    const result = await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A, attemptOrdinal: 2, correctionCandidateId: previous.id });
    expect(result.contract).toMatchObject({ repair: { used: 1, max: 1 }, emailVerification: { shapes: ["MAGIC_LINK"] } });
    expect(parseVNextAdapterCandidateDraft(result.contract)).not.toBeNull();
  });

  it("declares OTP when the registration page announces a code; whether the route admits it is the core's decision", async () => {
    const harness = setup(withNotice(acceptedSnapshotWithRegistration(), ["OTP"]), { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).contract.emailVerification).toEqual({ shapes: ["OTP"] });
  });

  it("declares nothing for a registration page without a notice", async () => {
    const harness = setup(acceptedSnapshotWithRegistration(), { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.contract).not.toHaveProperty("emailVerification");
    expect(created.validation).not.toHaveProperty("emailVerificationDiagnostics");
    expect(created.validation).not.toHaveProperty("emailVerificationEvidenceReferenceIds");
  });

  it("declares nothing and records a diagnostic when the page announces both a link and a code", async () => {
    const harness = setup(withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK", "OTP"]), { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(created.contract).not.toHaveProperty("emailVerification");
    expect(created.contract.candidateHash).toBe(await withoutNoticeHash(acceptedSnapshotWithRegistration(), empty));
    expect(created.validation).toMatchObject({ valid: true, errors: [], emailVerificationDiagnostics: ["email_verification_notice_ambiguous"] });
    expect(created.validation).not.toHaveProperty("emailVerificationEvidenceReferenceIds");
  });

  it.each([
    ["the home page", "https://example.test/"],
    ["the login page", "https://example.test/login"],
    ["the www. variant of the registration page", "https://www.example.test/register"],
    ["a sibling help page", "https://example.test/register-help"],
  ])("ignores a notice that sits only on %s", async (_where, url) => {
    const harness = setup(withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"], url), { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).contract).not.toHaveProperty("emailVerification");
  });

  it("ignores a notice fact whose shape is outside the closed set", async () => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const fact = snapshot.pages.find((page) => page.url === REGISTER)!.pageFacts.find((item) => item.kind === "EMAIL_VERIFICATION_NOTICE")!;
    fact.value = { shape: "SMS" };
    const harness = setup(snapshot, { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).contract).not.toHaveProperty("emailVerification");
  });

  it("never declares for an accountless placement", async () => {
    const snapshot = withNotice(acceptedSnapshot(), ["MAGIC_LINK"], "https://example.test/profile");
    const proposal = validProposal(); proposal.r = "ACCOUNTLESS"; proposal.f = proposal.f.filter((flow) => flow.n === "PLACEMENT");
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).contract).toMatchObject({ accountRoute: "ACCOUNTLESS", state: "STATIC_VALIDATED" });
    expect(persistedCandidate(harness).contract).not.toHaveProperty("emailVerification");
  });

  it("never declares for a login-recovery route", async () => {
    const snapshot = withNotice(withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]), ["MAGIC_LINK"], "https://example.test/login");
    const harness = setup(snapshot, { value: proposalForSnapshot(snapshot, true) });
    harness.prisma.site.findUnique.mockResolvedValueOnce({
      id: "site-1", domain: "example.test", status: "active", automationAllowed: true,
      accountCredentials: [{ status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-08-25T00:00:00.000Z"), secretRef: "opaque-site-secret", emailAccount: { status: "used", secretRef: "opaque-mail-secret" } }],
    });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).contract.routes).toHaveProperty("LOGIN");
    expect(persistedCandidate(harness).contract).not.toHaveProperty("emailVerification");
  });

  it("never declares for a typed API candidate", async () => {
    const snapshot = withNotice(acceptedTypedApiSnapshot(), ["MAGIC_LINK"], "https://example.test/login");
    const harness = setup(snapshot, { value: { r: "ACCOUNT_REQUIRED", f: [], m: [], q: .9 } });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).contract).toMatchObject({ executor: { kind: "TYPED_API" } });
    expect(persistedCandidate(harness).contract).not.toHaveProperty("emailVerification");
  });

  it("never declares for a registration that fills no EMAIL", async () => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const form = snapshot.pages.find((page) => page.url === REGISTER)!.forms[0]!;
    form.fields[0] = { name: "username", type: "text" };
    form.facts.find((item) => item.evidenceReferenceId === "ref-register-email")!.value = { formIndex: 2, targetType: "field", tag: "input", type: "text", name: "username", label: "Username" };
    const harness = setup(snapshot, { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.contract.routes.REGISTRATION).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "FILL", valueRef: "USERNAME" })]));
    expect(created.contract).not.toHaveProperty("emailVerification");
  });

  it("never declares for an incomplete DRAFT registration", async () => {
    const full = acceptedSnapshotWithRegistration();
    full.pages = full.pages.filter((page) => page.url === REGISTER);
    full.evidenceReferences = full.evidenceReferences.filter((reference) => reference.url === REGISTER);
    const snapshot = withNotice(full, ["MAGIC_LINK"]);
    const proposal = proposalForSnapshot(snapshot, true);
    proposal.f = [{ n: "REGISTRATION", a: proposal.f.find((flow) => flow.n === "REGISTRATION")!.a.slice(0, 2) }];
    const page = snapshot.pages.find((item) => item.url === REGISTER)!;
    page.forms[0]!.facts = page.forms[0]!.facts.filter((item) => item.evidenceReferenceId !== "ref-register-submit");
    snapshot.evidenceReferences = snapshot.evidenceReferences.filter((item) => item.id !== "ref-register-submit");
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).status).toBe(VNextAdapterCandidateDraftStatus.DRAFT);
    expect(persistedCandidate(harness).contract).not.toHaveProperty("emailVerification");
  });

  it("never declares on an INVALID draft", async () => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const proposal = proposalForSnapshot(snapshot, true);
    proposal.f.find((flow) => flow.n === "REGISTRATION")!.a.push({ t: "FILL", e: "e99", v: "EMAIL", i: "NON_MUTATING_CONTROL" });
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(harness).status).toBe(VNextAdapterCandidateDraftStatus.INVALID);
    expect(persistedCandidate(harness).contract).not.toHaveProperty("emailVerification");
  });

  it.each([
    ["an extra top-level declaration", (proposal: any) => ({ ...proposal, emailVerification: { shapes: ["MAGIC_LINK"] } }), "provider_output_ADDITIONAL_PROPERTY:$/emailVerification"],
    ["a verification submit action", (proposal: any) => { proposal.f[0].a.push({ t: "NAVIGATE", e: proposal.f[0].a[0].e, v: null, i: "EMAIL_VERIFICATION_SUBMIT" }); return proposal; }, "provider_output_ENUM_MISMATCH:$/f/0/a/4/i"],
    ["a declaration inside an action", (proposal: any) => { proposal.f[0].a[0].emailVerification = ["MAGIC_LINK"]; return proposal; }, "provider_output_ADDITIONAL_PROPERTY:$/f/0/a/0/emailVerification"],
  ])("refuses a model output that tries to declare through %s", async (_shape, mutate, error) => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const proposal = proposalForSnapshot(snapshot, true);
    proposal.f = proposal.f.filter((flow) => flow.n === "REGISTRATION");
    const harness = setup(snapshot, { value: mutate(proposal) });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const created = persistedCandidate(harness);
    expect(created.status).toBe(VNextAdapterCandidateDraftStatus.INVALID);
    expect(created.validation.errors).toContain(error);
    expect(created.contract).not.toHaveProperty("emailVerification");
  });

  it("gives the same valid model output a declaration only where the evidence carries a notice", async () => {
    const withEvidence = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const proposal = proposalForSnapshot(withEvidence, true);
    const declared = setup(withEvidence, { value: structuredClone(proposal) });
    await declared.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const plain = setup(acceptedSnapshotWithRegistration(), { value: structuredClone(proposal) });
    await plain.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(persistedCandidate(declared).contract.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expect(persistedCandidate(plain).contract).not.toHaveProperty("emailVerification");
    const { emailVerification: _declaration, candidateHash: _a, candidateRef: _b, ...declaredBody } = persistedCandidate(declared).contract;
    const { candidateHash: _c, candidateRef: _d, ...plainBody } = persistedCandidate(plain).contract;
    expect(declaredBody).toEqual(plainBody);
  });

  it("keeps notice facts out of the catalog and the prompt", () => {
    const catalog = candidateEvidenceCatalog(withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK", "OTP"]));
    expect(catalog.some((item) => item.kind === "EMAIL_VERIFICATION_NOTICE")).toBe(false);
    expect(catalog.map((item) => item.referenceId)).toEqual(candidateEvidenceCatalog(acceptedSnapshotWithRegistration()).map((item) => item.referenceId));
  });

  it("fails closed when a stored declaration is tampered with", async () => {
    const harness = setup(withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]), { value: empty });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const contract = structuredClone(persistedCandidate(harness).contract);
    expect(parseVNextAdapterCandidateDraft(contract)).not.toBeNull();
    contract.emailVerification.shapes = ["OTP"];
    expect(parseVNextAdapterCandidateDraft(contract)).toBeNull();
    const { emailVerification: _removed, ...stripped } = structuredClone(persistedCandidate(harness).contract);
    expect(parseVNextAdapterCandidateDraft(stripped)).toBeNull();
  });

  function expectPromptWithoutNotice(harness: ReturnType<typeof setup>) {
    const request = vi.mocked(harness.model.generate).mock.calls[0]![0];
    const prompt = `${request.system}\n${request.input}`;
    expect(prompt).not.toContain("EMAIL_VERIFICATION_NOTICE");
    expect(prompt).not.toContain("MAGIC_LINK");
    expect(prompt).not.toMatch(/\bOTP\b/u);
    expect(prompt).not.toContain("ref-notice");
    expect(sha256(request.input)).toBe(NOTICE_FREE_GOLDEN.registrationBootstrap.inputDigest);
  }

  async function withoutNoticeHash(snapshot: SiteStateSnapshot, proposal: AiAdapterCandidateProposal) {
    const harness = setup(snapshot, { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    return persistedCandidate(harness).contract.candidateHash;
  }
});

/** Adds one accepted EMAIL_VERIFICATION_NOTICE page fact per shape on `url` (the registration page by default). */
function withNotice(snapshot: SiteStateSnapshot, shapes: string[], url = "https://example.test/register") {
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  let page = snapshot.pages.find((item) => item.url === url);
  if (!page) { page = { url, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [], forms: [] }; snapshot.pages.push(page); }
  for (const shape of shapes) {
    const id = url === "https://example.test/register" ? `ref-notice-${shape}` : `ref-notice-${shape}-${snapshot.evidenceReferences.length}`;
    const fact = { kind: "EMAIL_VERIFICATION_NOTICE", url, formIndex: null, state: "observed" as const, value: { shape }, evidenceHash: id.padEnd(64, "5").slice(0, 64), sourceEvidenceHash: null, evidenceReferenceId: id, provenance };
    page.pageFacts.push(fact);
    snapshot.evidenceReferences.push({ id, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: fact.evidenceHash, sourceEvidenceHash: null, kind: fact.kind, url, formIndex: null, provenance });
  }
  return snapshot;
}

/** Golden output of the generator for evidence that carries no e-mail verification notice, captured on the interface
 * base b151980 before any P9 product change. A notice-free snapshot must keep producing these exact bytes: the same
 * draft hash and ref (so stored v1-v13 drafts are reproduced and the resolver's view does not move), the same
 * idempotency key (no prompt-version bump) and the same model request (the prompt never changes). */
describe("notice-free generator output stays byte-identical", () => {
  it("keeps the deterministic registration bootstrap draft, its key and its prompt bytes", async () => {
    const harness = setup(acceptedSnapshotWithRegistration(), { value: { r: "ACCOUNT_REQUIRED", f: [], m: ["REGISTRATION_EVIDENCE_MISSING"], q: 0 } });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(goldenOf(harness)).toEqual(NOTICE_FREE_GOLDEN.registrationBootstrap);
  });

  it("keeps a model-proposed registration draft", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const harness = setup(snapshot, { value: proposalForSnapshot(snapshot, true) });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(goldenOf(harness)).toEqual(NOTICE_FREE_GOLDEN.registrationProposal);
  });

  it("keeps the login-recovery draft", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const proposed = proposalForSnapshot(snapshot, true);
    proposed.f = proposed.f.filter((flow) => flow.n === "REGISTRATION");
    const harness = setup(snapshot, { value: proposed });
    harness.prisma.site.findUnique.mockResolvedValueOnce({
      id: "site-1", domain: "example.test", status: "active", automationAllowed: true,
      accountCredentials: [{ status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-08-25T00:00:00.000Z"), secretRef: "opaque-site-secret", emailAccount: { status: "used", secretRef: "opaque-mail-secret" } }],
    });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(goldenOf(harness)).toEqual(NOTICE_FREE_GOLDEN.loginRecovery);
  });

  it("keeps the accountless placement draft", async () => {
    const proposal = validProposal();
    proposal.r = "ACCOUNTLESS";
    proposal.f = proposal.f.filter((flow) => flow.n === "PLACEMENT");
    const harness = setup(acceptedSnapshot(), { value: proposal });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(goldenOf(harness)).toEqual(NOTICE_FREE_GOLDEN.accountless);
  });

  it("keeps the typed API draft", async () => {
    const harness = setup(acceptedTypedApiSnapshot(), { value: { r: "ACCOUNT_REQUIRED", f: [], m: ["PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: .9 } });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(goldenOf(harness)).toEqual(NOTICE_FREE_GOLDEN.typedApi);
  });

  it("keeps the closed provider output schema and the prompt version", () => {
    expect(sha256(stableSerialize(AI_ADAPTER_CANDIDATE_SCHEMA))).toBe(NOTICE_FREE_GOLDEN.schemaDigest);
    expect(AI_ADAPTER_CANDIDATE_PROMPT_VERSION).toBe("accepted-evidence-vnext-candidate-v13");
  });
});

const NOTICE_FREE_VALIDATION_KEYS = ["blockers", "errors", "evidenceItemCount", "providerRetries", "routable", "schemaRepairs", "transientRetries", "usedEvidenceReferenceIds", "valid"];
const NOTICE_FREE_GOLDEN = {
  registrationBootstrap: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", candidateRef: "adapter-candidate-draft:2f80becc53a6e95b08a22ccedf5ce220154879dd6be55032b43f58a99fc1c890", idempotencyKey: "candidate:743ac45d8fa56d9519b69b198fb1ca1a294f3dd0294f4562ac0a0b26a3b509d3", inputDigest: "8a33ad76a3bd4f05965ebf6632faeaecc9817e08a5a35adaa553573bd750492f", validationKeys: NOTICE_FREE_VALIDATION_KEYS },
  registrationProposal: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", candidateRef: "adapter-candidate-draft:2f80becc53a6e95b08a22ccedf5ce220154879dd6be55032b43f58a99fc1c890", idempotencyKey: "candidate:743ac45d8fa56d9519b69b198fb1ca1a294f3dd0294f4562ac0a0b26a3b509d3", inputDigest: "8a33ad76a3bd4f05965ebf6632faeaecc9817e08a5a35adaa553573bd750492f", validationKeys: NOTICE_FREE_VALIDATION_KEYS },
  loginRecovery: { status: "STATIC_VALIDATED", candidateHash: "sha256:c901b53de955aca16d770fef2072fa74d11ad3c096f4d9cd72b051d0792b531d", candidateRef: "adapter-candidate-draft:5c2382e66d742b3380a8d33340e9fea8b8e9afc09b1fb9b8840cdcbbab69aba8", idempotencyKey: "candidate:3b05b35ffa8f885ae1a5f7cad35e6b7bbe29907efa9f54e5caf1497cd9b5248b", inputDigest: "460e1a97afbf56a69babf9f8212f19c9f22fef1be415dbb5a228e2800dc706a1", validationKeys: NOTICE_FREE_VALIDATION_KEYS },
  accountless: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", candidateRef: "adapter-candidate-draft:5a7bba82a8d9b4517fdb9be13500eded283f3f186a3f889c2211345ad1204570", idempotencyKey: "candidate:743ac45d8fa56d9519b69b198fb1ca1a294f3dd0294f4562ac0a0b26a3b509d3", inputDigest: "675fa116590f83ec38ef18455a678f1ca9fe562772027e7008ba286271dad7d1", validationKeys: NOTICE_FREE_VALIDATION_KEYS },
  typedApi: { status: "STATIC_VALIDATED", candidateHash: "sha256:827a1a9075e36a29508f726cdcab6e29f5ecf46ac692378f95e7a5507f306ee4", candidateRef: "adapter-candidate-draft:1c3739c3dcbbd6d0b8191c4179f72194a2257677a00f5dc71514def47b45facb", idempotencyKey: "candidate:743ac45d8fa56d9519b69b198fb1ca1a294f3dd0294f4562ac0a0b26a3b509d3", inputDigest: "4c89f24e924fb341212c42f9e9083721b3a4849d7e6aa01580b98554ab3a79ab", validationKeys: NOTICE_FREE_VALIDATION_KEYS },
  schemaDigest: "d4d41a35bd0a91fc55ee1fd72f25d2944ff201ad9eb9190cc9b626d5baa2c917",
};

function goldenOf(harness: ReturnType<typeof setup>) {
  const created = persistedCandidate(harness);
  const request = vi.mocked(harness.model.generate).mock.calls[0]![0];
  return {
    status: created.status, candidateHash: created.contract.candidateHash, candidateRef: created.contract.candidateRef,
    idempotencyKey: created.idempotencyKey, inputDigest: sha256(request.input), validationKeys: Object.keys(created.validation).sort(),
  };
}
function sha256(value: string) { return createHash("sha256").update(value).digest("hex"); }

describe("VNext adapter candidate contract", () => {
  it("uses a closed provider schema and opaque evidence aliases", () => {
    expect(validateStrictModelRequestSchema(AI_ADAPTER_CANDIDATE_SCHEMA)).toBeNull();
    expect(candidateEvidenceCatalog(acceptedSnapshot()).map((item) => item.alias)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
  });

  it("keeps complete login, registration, and content-placement form bundles ahead of unrelated controls", () => {
    const catalog = candidateEvidenceCatalog(noisyThreeFormSnapshot());
    expect(catalog).toHaveLength(16);
    expect(catalog.map((item) => item.referenceId)).toEqual(expect.arrayContaining([
      "ref-login", "ref-email", "ref-password", "ref-login-submit",
      "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit",
      "ref-placement", "ref-note-content", "ref-note-save",
    ]));
    expect(catalog.find((item) => item.referenceId === "ref-note-content")?.summary).toMatchObject({ pv: "PLACEMENT_CONTENT" });
    expect(catalog.find((item) => item.referenceId === "ref-note-save")?.summary).toMatchObject({ commit: "PLACEMENT" });
  });

  it("rejects a contract whose semantic route was changed after hashing", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const contract = structuredClone(persistedCandidate(harness).contract);
    contract.routes.LOGIN[0].semanticFamily = "NAVIGATION:TAMPERED";
    expect(parseVNextAdapterCandidateDraft(contract)).toBeNull();
  });

  it("requires exactly one login identifier so static readiness matches the worker contract", () => {
    const action = (valueRef: "EMAIL" | "USERNAME" | "PASSWORD", intent: "NON_MUTATING_CONTROL" | "LOGIN_SUBMIT" = "NON_MUTATING_CONTROL") => ({
      tool: valueRef === "PASSWORD" ? "FILL" as const : "FILL" as const,
      derivedIntent: intent,
      valueRef,
      semanticFamily: `FIELD:${valueRef}`,
      evidenceReferenceId: `ref-${valueRef.toLowerCase()}`,
    });
    const route = [action("EMAIL"), action("USERNAME"), action("PASSWORD"), { tool: "CLICK" as const, derivedIntent: "LOGIN_SUBMIT" as const, valueRef: null, semanticFamily: "COMMIT:LOGIN", evidenceReferenceId: "ref-submit" }];
    expect(completeVNextCandidateRoute("LOGIN", route)).toBe(false);
    const registration = route.map((item) => item.derivedIntent === "LOGIN_SUBMIT" ? { ...item, derivedIntent: "REGISTRATION_SUBMIT" as const } : item);
    expect(completeVNextCandidateRoute("REGISTRATION", registration)).toBe(true);
  });
});

describe("PlatformAiAdapterCandidateService.createFromSubscriptionProposal (operator-supplied subscription-agent proposal)", () => {
  const AUTHOR = { agent: "codex", sessionRef: "agent-session:fixture-20260923:seq-300" };
  const OPERATOR = { sub: "operator-1", email: "operator@example.test", role: "operator" } as never;
  const input = (proposal: unknown) => ({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A, proposal: proposal as never, authoredBy: AUTHOR });
  const shape = (row: any) => ({ status: row.status, contract: { ...row.contract }, errors: row.validation.errors, blockers: row.validation.blockers, used: row.validation.usedEvidenceReferenceIds, missing: row.missingInformation });

  it("materializes exactly like the same proposal returned by the model, with no model call, zero cost and SUBSCRIPTION_AGENT provenance", async () => {
    const paid = setup(acceptedSnapshot(), { value: validProposal() });
    await paid.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    const agent = setup(acceptedSnapshot(), { value: null });
    await agent.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    expect(agent.model.generate).not.toHaveBeenCalled();
    expect(shape(agent.stored())).toEqual(shape(paid.stored()));
    const proposalHash = `sha256:${createHash("sha256").update(stableSerialize(validProposal())).digest("hex")}`;
    expect(agent.stored()).toMatchObject({ model: "subscription-agent:codex", inputTokens: 0, outputTokens: 0, providerRequestId: `proposal:${proposalHash}`, promptVersion: AI_ADAPTER_CANDIDATE_PROMPT_VERSION });
    expect(Number(agent.stored().estimatedCostUsd)).toBe(0);
    expect(agent.stored().validation.provenance).toEqual({ kind: "SUBSCRIPTION_AGENT", agent: "codex", sessionRef: AUTHOR.sessionRef, proposalHash, ingestedBy: { userId: "operator-1", role: "operator" }, submissionRef: expect.any(String) });
    expect(agent.stored().idempotencyKey).not.toBe(paid.stored().idempotencyKey);
    expect(agent.stored().status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
  });

  it("an invalid proposal (schema) and an out-of-catalog evidence alias are refused exactly as model output is", async () => {
    const badSchema = { r: "NOT_A_ROUTE", f: [], m: [], q: 2 };
    const invented = { ...validProposal(), f: [{ n: "LOGIN" as const, a: [{ t: "NAVIGATE" as const, e: "e99", v: null, i: "NAVIGATION" as const }] }] };
    for (const proposal of [badSchema, invented]) {
      const paid = setup(acceptedSnapshot(), { value: proposal });
      await paid.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
      const agent = setup(acceptedSnapshot(), { value: null });
      await agent.service.createFromSubscriptionProposal(input(proposal), OPERATOR);
      expect(agent.stored().status).toBe(VNextAdapterCandidateDraftStatus.INVALID);
      expect(shape(agent.stored())).toEqual(shape(paid.stored()));
    }
  });

  it("the same request is idempotent; a CHANGED proposal for the same evidence and attempt is refused, never overwriting the first", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    const first = await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    const again = await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    expect(again.id).toBe(first.id);
    expect(harness.prisma.vNextAdapterCandidateDraft.create).toHaveBeenCalledTimes(1);
    const before = JSON.stringify(harness.stored());
    // The database's composite unique (manifest, snapshot, prompt version, attempt) refuses a second row.
    harness.prisma.vNextAdapterCandidateDraft.create.mockImplementationOnce(async () => { throw Object.assign(new Error("unique"), { code: "P2002" }); });
    harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow.mockImplementationOnce(async () => { throw Object.assign(new Error("not found"), { code: "P2025" }); });
    const changed = { ...validProposal(), q: .5 };
    await expect(harness.service.createFromSubscriptionProposal(input(changed), OPERATOR)).rejects.toThrow("ai_adapter_candidate_attempt_already_used");
    expect(JSON.stringify(harness.stored())).toBe(before);
  });

  it("does not require the paid provider flag: with the REAL flags service and AI_PROVIDER_ENABLED=false, the paid create is refused and the proposal is ingested", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    // The real service, not a by-name mock: the candidate pipeline flags are aliases of AI_PROVIDER_ENABLED.
    (harness.service as unknown as { flags: PlatformFlagsService }).flags = new PlatformFlagsService(new ConfigService({ AI_PROVIDER_ENABLED: "false" }));
    await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).rejects.toThrow("ai_adapter_candidate_disabled");
    await expect(harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR)).resolves.toMatchObject({ status: VNextAdapterCandidateDraftStatus.STATIC_VALIDATED });
    expect(harness.model.generate).not.toHaveBeenCalled();
  });

  it("refuses a malformed author, a provider-attempt option, and a non-object proposal before anything is read", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    await expect(harness.service.createFromSubscriptionProposal({ ...input(validProposal()), authoredBy: { agent: "bad agent!", sessionRef: "x" } }, OPERATOR)).rejects.toThrow("ai_adapter_candidate_agent_proposal_invalid");
    await expect(harness.service.createFromSubscriptionProposal({ ...input(validProposal()), maxPhysicalProviderAttempts: 2 }, OPERATOR)).rejects.toThrow("ai_adapter_candidate_agent_proposal_invalid");
    await expect(harness.service.createFromSubscriptionProposal(input([1, 2]), OPERATOR)).rejects.toThrow("ai_adapter_candidate_agent_proposal_invalid");
    expect(harness.prisma.vNextAdapterCandidateDraft.create).not.toHaveBeenCalled();
  });

  it("D-b: the authenticated operator is recorded as ingestedBy (not the caller's authoredBy), and the submission is audited without the proposal", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    const row = await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    expect(harness.stored().validation.provenance).toMatchObject({ kind: "SUBSCRIPTION_AGENT", agent: "codex", ingestedBy: { userId: "operator-1", role: "operator" }, submissionRef: expect.any(String) });
    const audit = harness.prisma.auditEvent.create.mock.calls.map((call: any) => call[0].data).filter((data: any) => data.action === "vnext_adapter_candidate_agent_proposal_submitted");
    expect(audit).toEqual([expect.objectContaining({ userId: "operator-1", entity: "VNextAdapterCandidateDraft", entityId: row.id, metadata: expect.objectContaining({ outcome: "created", authoredBy: AUTHOR, proposalHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) }) })]);
    expect(JSON.stringify(audit)).not.toContain('"r":"ACCOUNT_REQUIRED"');
  });

  it("D-c: an identical submission under ANOTHER author returns the original row, whose provenance is unchanged; both submissions are audited", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    const first = await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    const provenance = JSON.stringify(harness.stored().validation.provenance);
    const other = { agent: "reviewer-agent", sessionRef: "agent-session:fixture-20260923:seq-301" };
    const again = await harness.service.createFromSubscriptionProposal({ ...input(validProposal()), authoredBy: other }, OPERATOR);
    expect(again.id).toBe(first.id);
    expect(JSON.stringify(harness.stored().validation.provenance)).toBe(provenance);
    const outcomes = harness.prisma.auditEvent.create.mock.calls.map((call: any) => call[0].data).filter((data: any) => data.action === "vnext_adapter_candidate_agent_proposal_submitted").map((data: any) => [data.metadata.outcome, data.metadata.authoredBy.agent]);
    expect(outcomes).toEqual([["created", "codex"], ["existing", "reviewer-agent"]]);
  });

  it("one audit event per submission: through the global mutation-audit interceptor, a successful submission writes only its domain row, never an extra operator.post fallback", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    const context = new AuditRequestContext();
    (harness.service as unknown as { auditContext: AuditRequestContext }).auditContext = context;
    const fallbackWrites: Array<Record<string, unknown>> = [];
    const interceptor = new MutationAuditInterceptor({ write: vi.fn(async (data: Record<string, unknown>) => { fallbackWrites.push(data); }) } as never, context);
    const post = (authoredBy = AUTHOR) => new Promise<unknown>((resolve, reject) => {
      const request = { method: "POST", originalUrl: "/api/platform/adapter-factory/candidates/from-accepted-evidence/agent-proposal", user: OPERATOR };
      context.run(() => {
        lastValueFrom(interceptor.intercept({ switchToHttp: () => ({ getRequest: () => request }) } as never, { handle: () => from(harness.service.createFromSubscriptionProposal({ ...input(validProposal()), authoredBy }, OPERATOR)) })).then(resolve, reject);
      });
    });
    const domainRows = () => harness.prisma.auditEvent.create.mock.calls.map((call: any) => call[0].data).filter((data: any) => data.action === "vnext_adapter_candidate_agent_proposal_submitted");

    await post();
    expect(domainRows().map((data: any) => data.metadata.outcome)).toEqual(["created"]);
    expect(fallbackWrites).toEqual([]);

    // The identical resubmission (the "existing" outcome) is also one row and no fallback.
    await post({ agent: "reviewer-agent", sessionRef: "agent-session:fixture-20260923:seq-301" });
    expect(domainRows().map((data: any) => data.metadata.outcome)).toEqual(["created", "existing"]);
    expect(fallbackWrites).toEqual([]);
  });

  it("D-b: a caller who is not an active operator (or whose role does not match) is refused before anything is read or written", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    harness.prisma.user.findUnique.mockResolvedValueOnce({ id: "operator-1", role: "operator", isActive: false });
    await expect(harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR)).rejects.toThrow("ai_adapter_candidate_ingest_operator_invalid");
    harness.prisma.user.findUnique.mockResolvedValueOnce({ id: "viewer-1", role: "viewer", isActive: true });
    await expect(harness.service.createFromSubscriptionProposal(input(validProposal()), { sub: "viewer-1", role: "viewer" } as never)).rejects.toThrow("ai_adapter_candidate_ingest_operator_invalid");
    expect(harness.prisma.vNextAdapterCandidateDraft.create).not.toHaveBeenCalled();
    expect(harness.prisma.auditEvent.create).not.toHaveBeenCalled();
  });

  it("the created audit event commits in the SAME transaction as the settled row; if it fails, the submission fails (no silently unaudited row)", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    // A distinct transaction client: every write inside the transaction is recorded on it.
    const txCalls: string[] = [];
    harness.prisma.$transaction.mockImplementation(async (callback: (client: unknown) => Promise<unknown>) => callback({
      vNextAdapterCandidateDraft: {
        updateMany: async (args: unknown) => { txCalls.push("settle"); return harness.prisma.vNextAdapterCandidateDraft.updateMany(args); },
        findUniqueOrThrow: async (args: unknown) => harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow(args),
      },
      auditEvent: { create: async (args: unknown) => { txCalls.push("audit"); return harness.prisma.auditEvent.create(args); } },
    }));
    await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    expect(txCalls).toEqual(["settle", "audit"]);
    await expect(setupFailing()).rejects.toThrow("audit store unavailable");
    async function setupFailing() {
      const fresh = setup(acceptedSnapshot(), { value: null });
      fresh.prisma.auditEvent.create.mockRejectedValueOnce(new Error("audit store unavailable"));
      return fresh.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    }
  });

  it("lost lease: when the settlement does not apply (another owner settled), no \"created\" event is written; the submission is audited as existing", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    const updateMany = harness.prisma.vNextAdapterCandidateDraft.updateMany;
    updateMany.mockImplementationOnce(async () => ({ count: 0 }));
    await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    const outcomes = harness.prisma.auditEvent.create.mock.calls.map((call: any) => call[0].data.metadata.outcome);
    expect(outcomes).toEqual(["existing"]);
  });

  it("a refused conflict whose audit write fails still answers 409, never a 500", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    harness.prisma.vNextAdapterCandidateDraft.create.mockImplementationOnce(async () => { throw Object.assign(new Error("unique"), { code: "P2002" }); });
    harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow.mockImplementationOnce(async () => { throw Object.assign(new Error("not found"), { code: "P2025" }); });
    harness.prisma.auditEvent.create.mockRejectedValueOnce(new Error("audit store unavailable"));
    await expect(harness.service.createFromSubscriptionProposal(input({ ...validProposal(), q: .4 }), OPERATOR)).rejects.toThrow("ai_adapter_candidate_attempt_already_used");
  });

  it("D-c: a refused conflicting submission is audited too (outcome refused_conflict)", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    harness.prisma.vNextAdapterCandidateDraft.create.mockImplementationOnce(async () => { throw Object.assign(new Error("unique"), { code: "P2002" }); });
    harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow.mockImplementationOnce(async () => { throw Object.assign(new Error("not found"), { code: "P2025" }); });
    await expect(harness.service.createFromSubscriptionProposal(input({ ...validProposal(), q: .4 }), OPERATOR)).rejects.toThrow("ai_adapter_candidate_attempt_already_used");
    const outcomes = harness.prisma.auditEvent.create.mock.calls.map((call: any) => call[0].data.metadata.outcome);
    expect(outcomes).toEqual(["created", "refused_conflict"]);
  });

  it("explicit operator approval is still required for CANARY_ELIGIBLE", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    const candidate = await harness.service.createFromSubscriptionProposal(input(validProposal()), OPERATOR);
    expect(candidate.status).not.toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
    const reviewed = await harness.service.review(candidate.id, "approve", "Reviewed the agent-authored route", { sub: "operator-1", email: "operator@example.test", role: "operator" } as never);
    expect(reviewed.status).toBe(VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE);
  });

  it("the route and DTO bind POST candidates/from-accepted-evidence/agent-proposal as operator-only", async () => {
    const handler = (PlatformAiController.prototype as any).agentProposalCandidate;
    const roles = (method: string) => Reflect.getMetadata(ROLES_KEY, (PlatformAiController.prototype as any)[method]);
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("candidates/from-accepted-evidence/agent-proposal");
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(roles("agentProposalCandidate")).toEqual([UserRole.admin, UserRole.operator]);
    expect(roles("agentProposalCandidate")).toEqual(roles("candidate"));
    const validDto = plainToInstance(CreateSubscriptionAgentAdapterCandidateDto, input(validProposal()));
    expect(validateSync(validDto)).toEqual([]);
    const invalidDto = plainToInstance(CreateSubscriptionAgentAdapterCandidateDto, { ...input(validProposal()), authoredBy: { agent: "bad agent!", sessionRef: "" } });
    expect(validateSync(invalidDto).length).toBeGreaterThan(0);
    const controller = new PlatformAiController({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, { createFromSubscriptionProposal: vi.fn(async () => ({ id: "delegated" })) } as never, {} as never);
    await expect(controller.agentProposalCandidate(validDto, OPERATOR)).resolves.toEqual({ id: "delegated" });
  });

  it("styled terms-checkbox shape: a registration proposal that CHECKs the terms checkbox materializes CHECK:CHECKBOX:<runtime label hash>, the family the replay bridge resolves", async () => {
    const snapshot = acceptedSnapshotWithRegistration();
    const label = "By creating your account, you agree to our Terms of Use & Privacy Policy";
    const url = "https://example.test/register", provenance = snapshot.evidenceReferences[0]!.provenance;
    const terms = { kind: "CONTROL", url, formIndex: 2, state: "observed" as const, value: { formIndex: 2, targetType: "field", tag: "input", type: "checkbox", name: "accept_terms", id: "accept_terms", label }, evidenceHash: "7".repeat(64), sourceEvidenceHash: null, evidenceReferenceId: "ref-register-terms", provenance };
    const form = snapshot.pages.at(-1)!.forms[0]!;
    form.facts.push(terms as never);
    snapshot.evidenceReferences.push({ id: terms.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: terms.evidenceHash, sourceEvidenceHash: null, kind: "CONTROL", url, formIndex: 2, provenance });
    const aliases = new Map(candidateEvidenceCatalog(snapshot).map((item) => [item.referenceId, item.alias]));
    const base = proposalForSnapshot(snapshot, true);
    const registration = base.f.find((flow) => flow.n === "REGISTRATION")!;
    const submitIndex = registration.a.findIndex((action) => action.i === "REGISTRATION_SUBMIT");
    registration.a.splice(submitIndex, 0, { t: "CHECK", e: aliases.get("ref-register-terms")!, v: null, i: "NON_MUTATING_CONTROL" });
    const harness = setup(snapshot, { value: null });
    await harness.service.createFromSubscriptionProposal({ ...input(base) }, OPERATOR);
    const route = harness.stored().contract.routes.REGISTRATION as Array<{ tool: string; semanticFamily: string }>;
    expect(harness.stored().validation.errors).toEqual([]);
    expect(route.find((step) => step.tool === "CHECK")?.semanticFamily).toBe(`CHECK:CHECKBOX:${runtimeLabelHash(label)}`);
  });

  it("preserves eca0552 emailVerification declaration and evidenceReferenceIds on notice-bearing evidence while keeping paid budget/tariff guards intact on create()", async () => {
    const snapshot = withNotice(acceptedSnapshotWithRegistration(), ["MAGIC_LINK"]);
    const agent = setup(snapshot, { value: null });
    await agent.service.createFromSubscriptionProposal(input(proposalForSnapshot(snapshot, true)), OPERATOR);
    expect(agent.stored().contract.emailVerification).toEqual({ shapes: ["MAGIC_LINK"] });
    expect(agent.stored().validation).toMatchObject({
      emailVerificationEvidenceReferenceIds: ["ref-notice-MAGIC_LINK"],
      provenance: expect.objectContaining({ kind: "SUBSCRIPTION_AGENT" }),
    });
    const paidOverBudget = setup(snapshot, { value: proposalForSnapshot(snapshot, true) });
    paidOverBudget.model.projectRequestCost = () => 99;
    await expect(paidOverBudget.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).rejects.toThrow("ai_adapter_candidate_request_exceeds_budget");
  });
});

describe("registration checkboxes in the evidence catalog", () => {
  const TERMS_FAMILY = "CHECK:CHECKBOX:sha256:bd922184aa92c9447c8db89fecf87cdd4d7521c7903f4efcaded5e7c455db0a9";
  const describeItem = (item: { kind: string; fact: { value: unknown } }) => { const value = item.fact.value as Record<string, unknown>; return `${item.kind}:${String(value.name ?? value.visibleText ?? value.semanticType ?? value.type)}`; };

  it("synthetic crowded export (174 facts / 58 controls / 6 forms): the terms checkbox stays beside the registration form's fields and commit within 16 items; other forms' checkboxes do not", async () => {
    const { exported, snapshot } = await syntheticCrowdedManifestSnapshot();
    const facts = exported.packages[0]!.facts as Array<{ kind: string }>;
    expect([facts.length, facts.filter((fact) => fact.kind === "CONTROL").length, facts.filter((fact) => fact.kind === "FORM").length]).toEqual([174, 58, 6]);
    const catalog = candidateEvidenceCatalog(snapshot);
    expect(catalog).toHaveLength(16);
    const registrationForm = catalog.filter((item) => item.url === "https://fixture.example/register" && item.fact.formIndex === 0).map(describeItem);
    expect(registrationForm.sort()).toEqual(["CONTROL:Let's Go !", "CONTROL:accept_terms", "CONTROL:confirm_password", "CONTROL:email", "CONTROL:password", "CONTROL:username", "FORM:REGISTER"]);
    const checkboxes = catalog.filter((item) => String((item.fact.value as Record<string, unknown>).type).toLowerCase() === "checkbox");
    expect(checkboxes.map(describeItem)).toEqual(["CONTROL:accept_terms"]);
    expect(`CHECK:CHECKBOX:${runtimeLabelHash(String((checkboxes[0]!.fact.value as Record<string, unknown>).label))}`).toBe(TERMS_FAMILY);
    expect(candidateEvidenceCatalog(snapshot).map((item) => [item.alias, item.referenceId])).toEqual(catalog.map((item) => [item.alias, item.referenceId]));
  });

  it("synthetic crowded export, ingest against the same snapshot: a proposal citing the terms checkbox materializes STATIC_VALIDATED with the CHECK:CHECKBOX step", async () => {
    const { exported, snapshot } = await syntheticCrowdedManifestSnapshot();
    const catalog = candidateEvidenceCatalog(snapshot);
    const alias = (label: string) => catalog.find((item) => item.url === "https://fixture.example/register" && item.fact.formIndex === 0 && describeItem(item) === label)!.alias;
    const proposal: AiAdapterCandidateProposal = { r: "ACCOUNT_REQUIRED", f: [{ n: "REGISTRATION", a: [
      { t: "NAVIGATE", e: alias("FORM:REGISTER"), v: null, i: "NAVIGATION" },
      { t: "FILL", e: alias("CONTROL:username"), v: "USERNAME", i: "NON_MUTATING_CONTROL" },
      { t: "FILL", e: alias("CONTROL:email"), v: "EMAIL", i: "NON_MUTATING_CONTROL" },
      { t: "FILL", e: alias("CONTROL:password"), v: "PASSWORD", i: "NON_MUTATING_CONTROL" },
      { t: "FILL", e: alias("CONTROL:confirm_password"), v: "PASSWORD_CONFIRMATION", i: "NON_MUTATING_CONTROL" },
      { t: "CHECK", e: alias("CONTROL:accept_terms"), v: null, i: "NON_MUTATING_CONTROL" },
      { t: "CLICK", e: alias("CONTROL:Let's Go !"), v: null, i: "REGISTRATION_SUBMIT" },
    ] }], m: ["PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: .8 };
    const harness = setup(snapshot, { value: null });
    harness.prisma.site.findUnique.mockResolvedValue({ id: "site-1", domain: "fixture.example", status: "candidate", automationAllowed: true, accountCredentials: [] });
    await harness.service.createFromSubscriptionProposal({ manifestId: exported.manifest.id, expectedManifestHash: exported.manifest.manifestHash, proposal, authoredBy: { agent: "claude", sessionRef: "test:synthetic-export" } }, { sub: "operator-1", email: "operator@example.test", role: "operator" } as never);
    expect(harness.model.generate).not.toHaveBeenCalled();
    expect(harness.stored().validation.errors).toEqual([]);
    expect(harness.stored().status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    const route = harness.stored().contract.routes.REGISTRATION as Array<{ tool: string; valueRef: string | null; semanticFamily: string }>;
    expect(route.map((step) => step.tool === "FILL" ? `FILL:${step.valueRef}` : step.tool === "CHECK" ? step.semanticFamily : step.tool)).toEqual(["NAVIGATE", "FILL:USERNAME", "FILL:EMAIL", "FILL:PASSWORD", "FILL:PASSWORD_CONFIRMATION", TERMS_FAMILY, "CLICK"]);
  });

  it("keeps every checkbox of the registration form when its bundle fits exactly, and 40 unrelated controls (20 of them checkboxes of another form on the same page) never displace it", () => {
    const catalog = candidateEvidenceCatalog(registrationWithCheckboxes(5, 20));
    expect(catalog).toHaveLength(16);
    expect(catalog.map((item) => item.referenceId)).toEqual(expect.arrayContaining([
      "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit", ...[0, 1, 2, 3, 4].map((index) => `ref-register-box-${index}`),
      "ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit",
    ]));
    expect(catalog.some((item) => item.referenceId.startsWith("ref-noise-"))).toBe(false);
  });

  it("refuses explicitly when the registration form's complete bundle cannot fit, instead of dropping a checkbox", () => {
    expect(() => candidateEvidenceCatalog(registrationWithCheckboxes(6, 0))).toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
    expect(() => candidateEvidenceCatalog(registrationWithCheckboxes(12, 20))).toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
  });

  it("is deterministic: the same snapshot gives the same aliases, and reversing the unrelated evidence leaves the selection unchanged", () => {
    const snapshot = registrationWithCheckboxes(5, 20);
    const first = candidateEvidenceCatalog(snapshot).map((item) => [item.alias, item.referenceId]);
    expect(candidateEvidenceCatalog(snapshot).map((item) => [item.alias, item.referenceId])).toEqual(first);
    const reversed = registrationWithCheckboxes(5, 20);
    const noise = reversed.evidenceReferences.filter((item) => item.id.startsWith("ref-noise-")).reverse();
    reversed.evidenceReferences = [...noise, ...reversed.evidenceReferences.filter((item) => !item.id.startsWith("ref-noise-"))];
    expect(candidateEvidenceCatalog(reversed).map((item) => [item.alias, item.referenceId])).toEqual(first);
  });

  it("does not refuse a typed API candidate, which never uses the browser registration route", () => {
    const catalog = candidateEvidenceCatalog(acceptedTypedApiFromSnapshot(registrationWithCheckboxes(12, 0)));
    expect(catalog).toHaveLength(16);
    expect(catalog.map((item) => item.referenceId)).toContain("ref-typed-api");
  });

  it("synthetic crowded export: the engine never completes a registration route that owns a checkbox; the draft stays incomplete, correctable, and a correction citing the box validates", async () => {
    const { exported, snapshot } = await syntheticCrowdedManifestSnapshot();
    const catalog = candidateEvidenceCatalog(snapshot);
    const alias = (label: string) => catalog.find((item) => item.url === "https://fixture.example/register" && item.fact.formIndex === 0 && describeItem(item) === label)!.alias;
    const registration: AiAdapterCandidateProposal["f"][number] = { n: "REGISTRATION", a: [
      { t: "NAVIGATE", e: alias("FORM:REGISTER"), v: null, i: "NAVIGATION" },
      { t: "FILL", e: alias("CONTROL:username"), v: "USERNAME", i: "NON_MUTATING_CONTROL" },
      { t: "FILL", e: alias("CONTROL:email"), v: "EMAIL", i: "NON_MUTATING_CONTROL" },
      { t: "FILL", e: alias("CONTROL:password"), v: "PASSWORD", i: "NON_MUTATING_CONTROL" },
      { t: "FILL", e: alias("CONTROL:confirm_password"), v: "PASSWORD_CONFIRMATION", i: "NON_MUTATING_CONTROL" },
      { t: "CHECK", e: alias("CONTROL:accept_terms"), v: null, i: "NON_MUTATING_CONTROL" },
      { t: "CLICK", e: alias("CONTROL:Let's Go !"), v: null, i: "REGISTRATION_SUBMIT" },
    ] };
    const operator = { sub: "operator-1", email: "operator@example.test", role: "operator" } as never;
    const site = { id: "site-1", domain: "fixture.example", status: "candidate", automationAllowed: true, accountCredentials: [] };
    for (const proposal of [
      { r: "ACCOUNTLESS" as const, f: [registration], m: ["PLACEMENT_EVIDENCE_MISSING" as const], q: .7 },
      { r: "ACCOUNT_REQUIRED" as const, f: [], m: [], q: 0 },
    ]) {
      const harness = setup(snapshot, { value: null });
      harness.prisma.site.findUnique.mockResolvedValue(site);
      await harness.service.createFromSubscriptionProposal({ manifestId: exported.manifest.id, expectedManifestHash: exported.manifest.manifestHash, proposal, authoredBy: { agent: "claude", sessionRef: "test:author" } }, operator);
      const draft = harness.stored();
      expect(draft.status).toBe(VNextAdapterCandidateDraftStatus.DRAFT);
      expect(draft.validation.blockers).toContain("BOOTSTRAP_ROUTE_INCOMPLETE");
      expect(draft.contract.routes).toEqual({});
      expect(candidateCorrectionReasonCodes(draft)).toEqual(["BOOTSTRAP_ROUTE_INCOMPLETE"]);
    }
    const harness = setup(snapshot, { value: null });
    harness.prisma.site.findUnique.mockResolvedValue(site);
    await harness.service.createFromSubscriptionProposal({ manifestId: exported.manifest.id, expectedManifestHash: exported.manifest.manifestHash, proposal: { r: "ACCOUNTLESS", f: [registration], m: [], q: .7 }, authoredBy: { agent: "claude", sessionRef: "test:author-1" } }, operator);
    const first = harness.stored();
    await harness.service.createFromSubscriptionProposal({ manifestId: exported.manifest.id, expectedManifestHash: exported.manifest.manifestHash, attemptOrdinal: 2, correctionCandidateId: first.id, proposal: { r: "ACCOUNT_REQUIRED", f: [registration], m: [], q: .8 }, authoredBy: { agent: "claude", sessionRef: "test:author-2" } }, operator);
    const corrected = harness.stored();
    expect(corrected.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(corrected.validation).toMatchObject({ correctionSourceCandidateId: first.id, correctionReasonCodes: ["BOOTSTRAP_ROUTE_INCOMPLETE"] });
    expect((corrected.contract.routes.REGISTRATION as Array<{ semanticFamily: string }>).map((step) => step.semanticFamily)).toContain(TERMS_FAMILY);
  });

  it("without a registration checkbox the engine still assembles the proved registration bootstrap; with one, it abstains and assembles no login in its place; an accountless placement bootstrap is unaffected", async () => {
    const generated = async (snapshot: SiteStateSnapshot, value: AiAdapterCandidateProposal) => {
      const harness = setup(snapshot, { value });
      await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
      return harness.stored();
    };
    const empty = (r: "ACCOUNT_REQUIRED" | "ACCOUNTLESS"): AiAdapterCandidateProposal => ({ r, f: [], m: [], q: 0 });
    const plain = await generated(registrationWithCheckboxes(0, 0), empty("ACCOUNT_REQUIRED"));
    expect(plain.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(Object.keys(plain.contract.routes)).toEqual(["REGISTRATION"]);
    const boxed = await generated(registrationWithCheckboxes(1, 0), empty("ACCOUNT_REQUIRED"));
    expect(boxed.status).toBe(VNextAdapterCandidateDraftStatus.DRAFT);
    expect(boxed.contract.routes).toEqual({});
    for (const snapshot of [registrationWithCheckboxes(0, 0), registrationWithCheckboxes(1, 0)]) {
      const accountless = await generated(snapshot, empty("ACCOUNTLESS"));
      expect(accountless.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
      expect(accountless.contract.accountRoute).toBe("ACCOUNTLESS");
      expect(Object.keys(accountless.contract.routes)).toEqual(["PLACEMENT"]);
    }
  });

  it("the engine also abstains when its registration form's checkbox is observed but absent from the catalog (it could never be cited)", async () => {
    const snapshot = registrationWithCheckboxes(0, 0);
    const form = snapshot.pages.find((item) => item.url === "https://example.test/register")!.forms[0]!;
    form.facts.push({ kind: "CONTROL", url: "https://example.test/register", formIndex: 2, state: "observed", value: { formIndex: 2, targetType: "field", tag: "input", type: "checkbox", name: "accept_terms", label: "I accept the terms" }, evidenceHash: "9".repeat(64), sourceEvidenceHash: null, evidenceReferenceId: "ref-unreferenced-box", provenance: snapshot.evidenceReferences[0]!.provenance } as never);
    expect(candidateEvidenceCatalog(snapshot).some((item) => item.referenceId === "ref-unreferenced-box")).toBe(false);
    const harness = setup(snapshot, { value: { r: "ACCOUNT_REQUIRED", f: [], m: [], q: 0 } });
    await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    expect(harness.stored().status).toBe(VNextAdapterCandidateDraftStatus.DRAFT);
    expect(harness.stored().contract.routes).toEqual({});
  });

  it("the checkbox rule is the bundle's: a radio in the selected registration form, a checkbox of another REGISTER-typed form, or a login form's remember-me box on an earlier page neither joins the bundle, nor refuses, nor stops the proved registration bootstrap", async () => {
    for (const snapshot of [registrationWithExtraControl("radio", 2), registrationWithExtraControl("checkbox", 8), registrationWithLoginRememberBox()]) {
      const catalog = candidateEvidenceCatalog(snapshot);
      expect(catalog.some((item) => item.referenceId === "ref-extra-control")).toBe(true);
      const harness = setup(snapshot, { value: { r: "ACCOUNT_REQUIRED", f: [], m: [], q: 0 } });
      await harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
      expect(harness.stored().status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
      expect((harness.stored().contract.routes.REGISTRATION as Array<{ tool: string }>).some((step) => step.tool === "CHECK")).toBe(false);
    }
  });

  it("the paid path and the subscription ingest refuse before any reservation, model call or row when the bundle cannot fit", async () => {
    const paid = setup(registrationWithCheckboxes(6, 0), { value: validProposal() });
    await expect(paid.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A })).rejects.toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
    const agent = setup(registrationWithCheckboxes(6, 0), { value: null });
    await expect(agent.service.createFromSubscriptionProposal({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A, proposal: validProposal(), authoredBy: { agent: "claude", sessionRef: "test:over-budget" } }, { sub: "operator-1", email: "operator@example.test", role: "operator" } as never)).rejects.toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
    for (const harness of [paid, agent]) {
      expect(harness.model.generate).not.toHaveBeenCalled();
      expect(harness.prisma.vNextAdapterCandidateDraft.create).not.toHaveBeenCalled();
      expect(harness.stored()).toBeNull();
    }
  });
});

function setup(snapshot: SiteStateSnapshot, modelResult: Partial<Awaited<ReturnType<PlatformModelPort["generate"]>>>, existing: any = null) {
  let stored = existing;
  const vNextAdapterCandidateDraft = {
    findUnique: vi.fn(async ({ where }: any) => {
      if (!stored) return null;
      if (where.id) return stored.id === where.id ? stored : null;
      if (where.idempotencyKey && stored.idempotencyKey) return stored.idempotencyKey === where.idempotencyKey ? stored : null;
      return stored;
    }),
    findUniqueOrThrow: vi.fn(async () => stored),
    findMany: vi.fn(),
    create: vi.fn(async ({ data }: any) => (stored = { id: "candidate-created", ...data, createdAt: new Date(), updatedAt: new Date() })),
    updateMany: vi.fn(async ({ where, data }: any) => {
      if (!stored || where.id && where.id !== stored.id || where.generationLeaseToken && where.generationLeaseToken !== stored.generationLeaseToken) return { count: 0 };
      stored = { ...stored, ...data, updatedAt: new Date() };
      return { count: 1 };
    }),
  };
  const prisma: any = {
    site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "example.test", status: "active", automationAllowed: true })), update: vi.fn() },
    sitePermissionEvidence: { findMany: vi.fn(async () => [{ id: "permission-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null }]) },
    vNextAdapterCandidateDraft,
    adapterFactoryCandidate: { upsert: vi.fn() },
    adapterVersion: { create: vi.fn() },
    user: { findUnique: vi.fn(async () => ({ id: "operator-1", role: "operator", isActive: true })) },
    auditEvent: { create: vi.fn(async ({ data }: any) => data) },
    $executeRaw: vi.fn(async () => 1),
  };
  prisma.$transaction = vi.fn(async (callback: (client: typeof prisma) => Promise<unknown>) => callback(prisma));
  const config = new ConfigService({ AI_ADAPTER_INPUT_USD_PER_1K: ".03", AI_ADAPTER_OUTPUT_USD_PER_1K: ".1", VERIFLOW_BUILD_SHA: "a".repeat(40) });
  const projector = new PlatformAgentStructuredOutputProvider({} as never, config, { enabled: vi.fn(() => true) } as never, {} as never);
  const model: PlatformModelPort = { projectRequestCost: (request) => projector.projectRequestCost(request), generate: vi.fn(async () => ({ value: null, model: "test-model", inputTokens: 100, outputTokens: 50, costUsd: .008, durationMs: 12, ...modelResult })) };
  const accepted = { materialize: vi.fn(async () => snapshot) };
  const flags = { enabled: vi.fn(() => true), assertPipelineEnabled: vi.fn() };
  return { service: new PlatformAiAdapterCandidateService(prisma as never, flags as never, accepted as never, model), prisma, model, projector, stored: () => stored };
}

function persistedCandidate(harness: ReturnType<typeof setup>) { return harness.stored(); }

function validProposal(): AiAdapterCandidateProposal {
  return { r: "ACCOUNT_REQUIRED", f: [
    { n: "LOGIN", a: [{ t: "NAVIGATE", e: "e1", v: null, i: "NAVIGATION" }, { t: "FILL", e: "e2", v: "EMAIL", i: "NON_MUTATING_CONTROL" }, { t: "FILL", e: "e3", v: "PASSWORD", i: "NON_MUTATING_CONTROL" }, { t: "CLICK", e: "e4", v: null, i: "LOGIN_SUBMIT" }] },
    { n: "PLACEMENT", a: [{ t: "NAVIGATE", e: "e5", v: null, i: "NAVIGATION" }, { t: "FILL", e: "e6", v: "WEBSITE", i: "NON_MUTATING_CONTROL" }, { t: "CLICK", e: "e7", v: null, i: "PLACEMENT_WRITE" }] },
  ], m: ["PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: .91 };
}

function proposalForSnapshot(snapshot: SiteStateSnapshot, registration = false): AiAdapterCandidateProposal {
  const aliases = new Map(candidateEvidenceCatalog(snapshot).map((item) => [item.referenceId, item.alias]));
  const action = (t: AiAdapterCandidateProposal["f"][number]["a"][number]["t"], id: string, v: AiAdapterCandidateProposal["f"][number]["a"][number]["v"], i: AiAdapterCandidateProposal["f"][number]["a"][number]["i"]) => ({ t, e: aliases.get(id)!, v, i });
  return { r: "ACCOUNT_REQUIRED", f: [
    ...(registration ? [{ n: "REGISTRATION" as const, a: [action("NAVIGATE", "ref-register", null, "NAVIGATION"), action("FILL", "ref-register-email", "EMAIL", "NON_MUTATING_CONTROL"), action("FILL", "ref-register-password", "PASSWORD", "NON_MUTATING_CONTROL"), action("CLICK", "ref-register-submit", null, "REGISTRATION_SUBMIT")] }] : []),
    { n: "LOGIN", a: [action("NAVIGATE", "ref-login", null, "NAVIGATION"), action("FILL", "ref-email", "EMAIL", "NON_MUTATING_CONTROL"), action("FILL", "ref-password", "PASSWORD", "NON_MUTATING_CONTROL"), action("CLICK", "ref-login-submit", null, "LOGIN_SUBMIT")] },
    { n: "PLACEMENT", a: [action("NAVIGATE", "ref-placement", null, "NAVIGATION"), action("FILL", "ref-website", "WEBSITE", "NON_MUTATING_CONTROL"), action("CLICK", "ref-placement-submit", null, "PLACEMENT_WRITE")] },
  ], m: ["PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q: .9 };
}

function acceptedSnapshot(): SiteStateSnapshot {
  const provenance = { mode: "browser" as const, sourceId: "observation-1", observedAt: "2026-08-22T00:00:00.000Z" };
  const fact = (id: string, kind: string, url: string, value: Record<string, unknown>) => ({ kind, url, formIndex: typeof value.formIndex === "number" ? value.formIndex : null, state: ["ENTRYPOINT_CANDIDATE", "PLACEMENT_OR_PUBLIC_CANDIDATE"].includes(kind) ? "candidate" as const : "observed" as const, value, evidenceHash: id.padEnd(64, "0").slice(0, 64), sourceEvidenceHash: null, evidenceReferenceId: id, provenance });
  const login = "https://example.test/login", placement = "https://example.test/profile";
  const facts = [
    fact("ref-login", "ENTRYPOINT_CANDIDATE", login, { type: "login", url: login }),
    fact("ref-email", "CONTROL", login, { formIndex: 0, targetType: "field", tag: "input", type: "email", name: "email", label: "Email", cssHint: "[name=\"email\"]" }),
    fact("ref-password", "CONTROL", login, { formIndex: 0, targetType: "field", tag: "input", type: "password", name: "password", label: "Password", cssHint: "[name=\"password\"]" }),
    fact("ref-login-submit", "CONTROL", login, { formIndex: 0, targetType: "button", tag: "button", type: "submit", visibleText: "Sign in" }),
    fact("ref-placement", "PLACEMENT_OR_PUBLIC_CANDIDATE", placement, { type: "placement", url: placement }),
    fact("ref-website", "CONTROL", placement, { formIndex: 1, targetType: "field", tag: "input", type: "url", name: "website", label: "Website", cssHint: "[name=\"website\"]" }),
    fact("ref-placement-submit", "CONTROL", placement, { formIndex: 1, targetType: "button", tag: "button", type: "submit", visibleText: "Save" }),
    fact("ref-policy", "POLICY_PERMISSION", login, { permissionEvidenceId: "permission-1" }),
  ];
  const loginFacts = facts.slice(1, 4), placementFacts = facts.slice(5, 7);
  return {
    schemaVersion: "site-state-snapshot-v1",
    source: { packageId: null, resultId: null, domain: "example.test", packageSchemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", packageHash: "e".repeat(64), packageHashVerified: true, createdAt: null, aggregation: { schemaVersion: "site-evidence-aggregation-v1", packages: [{ id: "package-1", packageHash: "f".repeat(64) }], acceptedEvidenceManifest: { id: MANIFEST_ID, manifestHash: HASH_A } } },
    pages: [
      { url: login, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [facts[0]!, facts[7]!], forms: [{ formIndex: 0, state: "confirmed", semanticType: "LOGIN", method: "POST", action: login, fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }], buttons: ["Sign in"], facts: loginFacts, lineage: lineage(loginFacts) }] },
      { url: placement, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [facts[4]!], forms: [{ formIndex: 1, state: "confirmed", semanticType: "PLACEMENT", method: "POST", action: placement, fields: [{ name: "website", type: "url" }], buttons: ["Save"], facts: placementFacts, lineage: lineage(placementFacts) }] },
    ],
    states: { login: { state: "confirmed", value: { url: login, formIndex: 0, method: "POST", action: login, usernameField: "email", passwordField: "password", submitField: "submit" }, lineage: lineage(loginFacts) }, framework: state(), registration: endpoint(), placement: endpoint("candidate", [placement]), publicPage: endpoint(), publicationOutcome: state(), moderationOutcome: state() },
    evidenceReferences: facts.map((item, ordinal) => ({ id: item.evidenceReferenceId, ordinal, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: item.formIndex, provenance })),
    evidenceGaps: [], lineage: lineage(facts), snapshotHash: HASH_B,
  };
}

function acceptedSnapshotWithRegistration() {
  const snapshot = acceptedSnapshot(), url = "https://example.test/register", provenance = snapshot.evidenceReferences[0]!.provenance;
  const fact = (id: string, kind: string, value: Record<string, unknown>) => ({ kind, url, formIndex: kind === "CONTROL" ? 2 : null, state: kind === "ENTRYPOINT_CANDIDATE" ? "candidate" as const : "observed" as const, value, evidenceHash: id.padEnd(64, "1").slice(0, 64), sourceEvidenceHash: null, evidenceReferenceId: id, provenance });
  const facts = [
    fact("ref-register", "ENTRYPOINT_CANDIDATE", { type: "registration", url }),
    fact("ref-register-email", "CONTROL", { formIndex: 2, targetType: "field", tag: "input", type: "email", name: "email", label: "Email" }),
    fact("ref-register-password", "CONTROL", { formIndex: 2, targetType: "field", tag: "input", type: "password", name: "password", label: "Password" }),
    fact("ref-register-submit", "CONTROL", { formIndex: 2, targetType: "button", tag: "button", type: "submit", visibleText: "Register" }),
  ];
  snapshot.pages.push({ url, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [facts[0]!], forms: [{ formIndex: 2, state: "confirmed", semanticType: "REGISTER", method: "POST", action: url, fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }], buttons: ["Register"], facts: facts.slice(1), lineage: lineage(facts.slice(1)) }] });
  for (const item of facts) snapshot.evidenceReferences.push({ id: item.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: item.formIndex, provenance });
  return snapshot;
}

function accountlessPublishingSnapshot() {
  const snapshot = acceptedSnapshot();
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const url = "https://example.test/";
  const fact = (id: string, kind: string, value: Record<string, unknown>) => ({ kind, url, formIndex: typeof value.formIndex === "number" ? value.formIndex : null, state: "observed" as const, value, evidenceHash: id.padEnd(64, "2").slice(0, 64), sourceEvidenceHash: null, evidenceReferenceId: id, provenance });
  const facts = [
    fact("ref-publish-form", "FORM", { formIndex: 0, method: "POST", action: url, semanticType: "OTHER", fields: [{ name: "text", type: "textarea" }, { name: "metadata", type: "text" }, { name: "edit_code", type: "text" }, { name: "url", type: "text" }], buttons: ["Go"] }),
    fact("ref-publish-text", "CONTROL", { formIndex: 0, targetType: "field", cssHint: '[name="text"]' }),
    fact("ref-publish-url", "CONTROL", { formIndex: 0, targetType: "field", cssHint: '[name="url"]' }),
    fact("ref-publish-go", "CONTROL", { formIndex: 0, targetType: "button", visibleText: "Go" }),
    fact("ref-policy-publish", "POLICY_PERMISSION", { permissionEvidenceId: "permission-1" }),
  ];
  const formFacts = facts.slice(0, 4);
  snapshot.pages = [{ url, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [facts[4]!], forms: [{ formIndex: 0, state: "observed", semanticType: "OTHER", method: "POST", action: url, fields: [{ name: "text", type: "textarea" }, { name: "metadata", type: "text" }, { name: "edit_code", type: "text" }, { name: "url", type: "text" }], buttons: ["Go"], facts: formFacts, lineage: lineage(formFacts) }] }];
  snapshot.evidenceReferences = facts.map((item, ordinal) => ({ id: item.evidenceReferenceId, ordinal, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: item.formIndex, provenance }));
  snapshot.lineage = lineage(facts);
  return snapshot;
}

function accountlessPublishingSnapshotWithIncompleteLogin() {
  const snapshot = accountlessPublishingSnapshot();
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const url = "https://example.test/request-login";
  const fact = (id: string, kind: string, value: Record<string, unknown>) => ({ kind, url, formIndex: kind === "CONTROL" ? 1 : null, state: kind === "ENTRYPOINT_CANDIDATE" ? "candidate" as const : "observed" as const, value, evidenceHash: id.padEnd(64, "4").slice(0, 64), sourceEvidenceHash: null, evidenceReferenceId: id, provenance });
  const facts = [
    fact("ref-request-login", "ENTRYPOINT_CANDIDATE", { type: "login", url }),
    fact("ref-request-email", "CONTROL", { formIndex: 1, targetType: "field", tag: "input", type: "email", name: "email", label: "Email" }),
    fact("ref-request-submit", "CONTROL", { formIndex: 1, targetType: "button", tag: "button", type: "submit", visibleText: "Send login link" }),
  ];
  snapshot.pages.push({ url, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [facts[0]!], forms: [{ formIndex: 1, state: "confirmed", semanticType: "LOGIN", method: "POST", action: url, fields: [{ name: "email", type: "email" }], buttons: ["Send login link"], facts: facts.slice(1), lineage: lineage(facts.slice(1)) }] });
  for (const item of facts) snapshot.evidenceReferences.push({ id: item.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: item.formIndex, provenance });
  return snapshot;
}

function noisyThreeFormSnapshot() {
  const snapshot = acceptedSnapshotWithRegistration();
  const placementPage = snapshot.pages.find((page) => page.url === "https://example.test/profile")!;
  const placementForm = placementPage.forms[0]!;
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const placementFact = (id: string, value: Record<string, unknown>) => ({ kind: "CONTROL", url: placementPage.url, formIndex: 1, state: "observed" as const, value: { formIndex: 1, ...value }, evidenceHash: id.padEnd(64, "3").slice(0, 64), sourceEvidenceHash: null, evidenceReferenceId: id, provenance });
  const noteFacts = [
    placementFact("ref-note-title", { targetType: "field", tag: "input", type: "text", name: "notetitle" }),
    placementFact("ref-note-content", { targetType: "field", tag: "textarea", type: "textarea", name: "notecontent" }),
    placementFact("ref-note-save", { targetType: "button", tag: "button", type: "submit", visibleText: "Save" }),
  ];
  placementForm.semanticType = "OTHER";
  placementForm.fields = [{ name: "notetitle", type: "text" }, { name: "notecontent", type: "textarea" }];
  placementForm.buttons = ["Save"];
  placementForm.facts = noteFacts;
  snapshot.evidenceReferences = snapshot.evidenceReferences.filter((item) => !["ref-website", "ref-placement-submit"].includes(item.id));
  for (let index = 0; index < 20; index += 1) {
    const id = `ref-decoy-${index}`;
    const decoy = placementFact(id, { formIndex: 99, targetType: "field", tag: "input", type: "text", name: `unrelated_${index}` });
    placementPage.pageFacts.push(decoy);
    snapshot.evidenceReferences.unshift({ id, ordinal: index, packageHash: "f".repeat(64), factHash: decoy.evidenceHash, sourceEvidenceHash: null, kind: decoy.kind, url: decoy.url, formIndex: decoy.formIndex, provenance });
  }
  for (const item of noteFacts) snapshot.evidenceReferences.push({ id: item.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: item.formIndex, provenance });
  return snapshot;
}

function acceptedTypedApiSnapshot() {
  const snapshot = acceptedSnapshot();
  const evidenceHash = "c".repeat(64);
  const contract = compileVNextTypedApiContract({
    exactDomain: "example.test", apiOrigin: "https://api.example.test", capabilityEvidenceRef: `ev:${evidenceHash}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/createAccount", encoding: "FORM_URLENCODED", fields: [typedField("short_name", "ACCOUNT_SLUG"), typedField("author_name", "DISPLAY_NAME")], responseSecretPath: ["result", "access_token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/getAccountInfo", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL")], responseProofPath: ["result", "short_name"] },
      placement: { operationId: "placement", method: "POST", path: "/createPage", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL"), typedField("title", "PLACEMENT_TITLE"), typedField("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/getPageList", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL"), typedLiteral("offset", "0"), typedLiteral("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const fact = { kind: "TYPED_API_CAPABILITY", url: "https://example.test/api", formIndex: null, state: "observed" as const, value: { contract }, evidenceHash: "d".repeat(64), sourceEvidenceHash: evidenceHash, evidenceReferenceId: "ref-typed-api", provenance };
  snapshot.pages[0]!.pageFacts.push(fact);
  snapshot.evidenceReferences.push({ id: fact.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: evidenceHash, sourceEvidenceHash: null, kind: fact.kind, url: fact.url, formIndex: null, provenance });
  return snapshot;
}

function maximumCatalogSnapshot() { const snapshot = acceptedSnapshot(); const page = snapshot.pages[1]!; for (let index = 0; index < 12; index += 1) { const id = `ref-extra-${index}`, value = { formIndex: 1, targetType: "field", tag: "input", type: "text", name: `field-${index}-${"x".repeat(24)}`, label: `Label-${index}-${"y".repeat(24)}` }; const item: any = { kind: "CONTROL", url: page.url, formIndex: 1, state: "observed", value, evidenceHash: `${index}`.padStart(64, "0"), sourceEvidenceHash: null, evidenceReferenceId: id, provenance: page.pageFacts[0]!.provenance }; page.pageFacts.push(item); snapshot.evidenceReferences.push({ id, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: 1, provenance: item.provenance }); } return snapshot; }
function lineage(facts: any[]) { return { packageHash: "e".repeat(64), factCount: facts.length, factHashes: facts.map((item) => item.evidenceHash), sourceEvidenceHashes: [], evidenceReferenceIds: facts.map((item) => item.evidenceReferenceId), sourceIds: facts.length ? ["observation-1"] : [], provenance: facts.length ? [facts[0].provenance] : [] }; }
function state() { return { state: "unknown" as const, value: null, lineage: lineage([]) }; }
function endpoint(value: "unknown" | "candidate" = "unknown", urls: string[] | null = null) { return { state: value, value: urls, rejections: [], lineage: lineage([]) }; }
function typedField(name: string, valueRef: "ACCOUNT_SLUG" | "DISPLAY_NAME" | "API_CREDENTIAL" | "PLACEMENT_TITLE" | "PLACEMENT_DOCUMENT_JSON") { return { name, source: { kind: "VALUE_REF" as const, valueRef } }; }
function typedLiteral(name: string, value: "0" | "50") { return { name, source: { kind: "LITERAL" as const, value } }; }

function acceptedTypedApiFromSnapshot(snapshot: SiteStateSnapshot) {
  const evidenceHash = "c".repeat(64);
  const contract = compileVNextTypedApiContract({
    exactDomain: "example.test", apiOrigin: "https://api.example.test", capabilityEvidenceRef: `ev:${evidenceHash}`,
    operations: {
      registration: { operationId: "registration", method: "POST", path: "/createAccount", encoding: "FORM_URLENCODED", fields: [typedField("short_name", "ACCOUNT_SLUG"), typedField("author_name", "DISPLAY_NAME")], responseSecretPath: ["result", "access_token"] },
      accountProof: { operationId: "account-proof", method: "POST", path: "/getAccountInfo", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL")], responseProofPath: ["result", "short_name"] },
      placement: { operationId: "placement", method: "POST", path: "/createPage", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL"), typedField("title", "PLACEMENT_TITLE"), typedField("content", "PLACEMENT_DOCUMENT_JSON")], responsePublicUrlPath: ["result", "url"] },
      placementReconcile: { operationId: "placement-reconcile", method: "POST", path: "/getPageList", encoding: "FORM_URLENCODED", fields: [typedField("access_token", "API_CREDENTIAL"), typedLiteral("offset", "0"), typedLiteral("limit", "50")], responseCollectionPath: ["result", "pages"], matchField: "title", matchValueRef: "PLACEMENT_TITLE", publicUrlField: "url" },
    },
  });
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const fact = { kind: "TYPED_API_CAPABILITY", url: "https://example.test/api", formIndex: null, state: "observed" as const, value: { contract }, evidenceHash: "d".repeat(64), sourceEvidenceHash: evidenceHash, evidenceReferenceId: "ref-typed-api", provenance };
  snapshot.pages[0]!.pageFacts.push(fact);
  snapshot.evidenceReferences.push({ id: fact.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: evidenceHash, sourceEvidenceHash: null, kind: fact.kind, url: fact.url, formIndex: null, provenance });
  return snapshot;
}

/** Synthetic crowded 6-form / 58-control / 174-fact manifest export on fixture.example materialized through the
 * product's own PlatformAcceptedEvidenceMaterializerService + PlatformEvidenceAggregationService without external site data. */
async function syntheticCrowdedManifestSnapshot() {
  const domain = "fixture.example";
  const provenance = { mode: "browser" as const, sourceId: "synthetic-obs-1", observedAt: "2026-09-29T00:00:00.000Z" };
  const welcomeUrl = `https://${domain}/welcome`;
  const registerUrl = `https://${domain}/register`;
  const tiersUrl = `https://${domain}/tiers`;
  const searchUrl = `https://${domain}/search`;
  const facts: SiteEvidenceFactInput[] = [];
  const pushFact = (kind: string, url: string, value: Record<string, unknown>, seed: string) => {
    facts.push({ kind, url, value, evidenceHash: sha256(`synthetic:${seed}`), provenance });
  };

  for (const url of [welcomeUrl, registerUrl, tiersUrl, searchUrl]) {
    pushFact("HTTP_STATUS", url, { status: 200 }, `status:${url}`);
  }
  pushFact("AUTONOMOUS_RESEARCH", `https://${domain}/`, { sourceKind: "browser", materializerVersion: "selected-site-evidence-package-v1" }, "autonomous-research");

  // Form 1 (/welcome, formIndex 0, LOGIN, 4 controls incl. remember_device checkbox)
  pushFact("FORM", welcomeUrl, { formIndex: 0, semanticType: "LOGIN", method: "POST", action: welcomeUrl, fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }, { name: "remember_device", type: "checkbox" }], buttons: ["Sign In"] }, "form:welcome:0");
  pushFact("CONTROL", welcomeUrl, { formIndex: 0, targetType: "field", tag: "input", type: "email", name: "email", label: "Email" }, "ctrl:welcome:email");
  pushFact("CONTROL", welcomeUrl, { formIndex: 0, targetType: "field", tag: "input", type: "password", name: "password", label: "Password" }, "ctrl:welcome:password");
  pushFact("CONTROL", welcomeUrl, { formIndex: 0, targetType: "field", tag: "input", type: "checkbox", name: "remember_device", label: "Remember this device" }, "ctrl:welcome:remember");
  pushFact("CONTROL", welcomeUrl, { formIndex: 0, targetType: "button", tag: "button", type: "submit", visibleText: "Sign In" }, "ctrl:welcome:submit");

  // Form 2 (/register, formIndex 0, REGISTER, 6 controls incl. accept_terms checkbox)
  pushFact("FORM", registerUrl, { formIndex: 0, semanticType: "REGISTER", method: "POST", action: registerUrl, fields: [{ name: "username", type: "text" }, { name: "email", type: "email" }, { name: "password", type: "password" }, { name: "confirm_password", type: "password" }, { name: "accept_terms", type: "checkbox" }], buttons: ["Let's Go !"] }, "form:register:0");
  pushFact("CONTROL", registerUrl, { formIndex: 0, targetType: "field", tag: "input", type: "text", name: "username", label: "Username" }, "ctrl:register:username");
  pushFact("CONTROL", registerUrl, { formIndex: 0, targetType: "field", tag: "input", type: "email", name: "email", label: "Email" }, "ctrl:register:email");
  pushFact("CONTROL", registerUrl, { formIndex: 0, targetType: "field", tag: "input", type: "password", name: "password", label: "Password" }, "ctrl:register:password");
  pushFact("CONTROL", registerUrl, { formIndex: 0, targetType: "field", tag: "input", type: "password", name: "confirm_password", label: "Confirm Password" }, "ctrl:register:confirm_password");
  pushFact("CONTROL", registerUrl, { formIndex: 0, targetType: "field", tag: "input", type: "checkbox", name: "accept_terms", id: "accept_terms", label: "By creating your account, you agree to our Terms of Use & Privacy Policy" }, "ctrl:register:accept_terms");
  pushFact("CONTROL", registerUrl, { formIndex: 0, targetType: "button", tag: "button", type: "submit", visibleText: "Let's Go !" }, "ctrl:register:submit");

  // Forms 3, 4, 5 (/tiers, formIndex 0..2, OTHER, 12 controls each = 36 controls incl. benefits[] checkboxes)
  for (let formIndex = 0; formIndex < 3; formIndex += 1) {
    const fields = [
      ...Array.from({ length: 6 }, (_, i) => ({ name: "benefits[]", type: "checkbox" })),
      ...Array.from({ length: 5 }, (_, i) => ({ name: `tier_${formIndex}_note_${i}`, type: "text" })),
    ];
    pushFact("FORM", tiersUrl, { formIndex, semanticType: "OTHER", method: "POST", action: tiersUrl, fields, buttons: [`Choose Tier ${formIndex}`] }, `form:tiers:${formIndex}`);
    for (let i = 0; i < 6; i += 1) {
      pushFact("CONTROL", tiersUrl, { formIndex, targetType: "field", tag: "input", type: "checkbox", name: "benefits[]", label: `Tier ${formIndex} Benefit ${i}` }, `ctrl:tiers:${formIndex}:box:${i}`);
    }
    for (let i = 0; i < 5; i += 1) {
      pushFact("CONTROL", tiersUrl, { formIndex, targetType: "field", tag: "input", type: "text", name: `tier_${formIndex}_note_${i}`, label: `Tier ${formIndex} Note ${i}` }, `ctrl:tiers:${formIndex}:text:${i}`);
    }
    pushFact("CONTROL", tiersUrl, { formIndex, targetType: "button", tag: "button", type: "submit", visibleText: `Choose Tier ${formIndex}` }, `ctrl:tiers:${formIndex}:submit`);
  }

  // Form 6 (/search, formIndex 0, OTHER, 12 controls)
  const searchFields = Array.from({ length: 11 }, (_, i) => ({ name: `filter_${i}`, type: "text" }));
  pushFact("FORM", searchUrl, { formIndex: 0, semanticType: "OTHER", method: "POST", action: searchUrl, fields: searchFields, buttons: ["Apply Filters"] }, "form:search:0");
  for (let i = 0; i < 11; i += 1) {
    pushFact("CONTROL", searchUrl, { formIndex: 0, targetType: "field", tag: "input", type: "text", name: `filter_${i}`, label: `Filter ${i}` }, `ctrl:search:filter:${i}`);
  }
  pushFact("CONTROL", searchUrl, { formIndex: 0, targetType: "button", tag: "button", type: "submit", visibleText: "Apply Filters" }, "ctrl:search:submit");

  // 55 ENTRYPOINT_CANDIDATE + 50 PLACEMENT_OR_PUBLIC_CANDIDATE -> 174 total facts
  for (let i = 0; i < 55; i += 1) {
    const url = `https://${domain}/nav-${i}`;
    pushFact("ENTRYPOINT_CANDIDATE", url, { type: "navigation", url }, `entrypoint:${i}`);
  }
  for (let i = 0; i < 50; i += 1) {
    const url = `https://${domain}/members/item-${i}`;
    pushFact("PLACEMENT_OR_PUBLIC_CANDIDATE", url, { type: "public", url }, `public:${i}`);
  }

  const packageInput: SiteEvidencePackageInput = {
    id: "pkg-synthetic-1",
    resultId: null,
    domain,
    schemaVersion: "site-evidence-package-v1",
    terminalStatus: "EVIDENCE_READY",
    visitedUrls: [registerUrl, searchUrl, tiersUrl, welcomeUrl],
    redirects: [],
    facts,
    counters: { httpRequests: 0, browserRequests: 4, browserContexts: 1 },
    packageHash: "",
    provenance: { sourceIds: ["synthetic-obs-1"] },
  };
  packageInput.packageHash = sha256(stableSerialize(siteEvidencePackageCanonical(packageInput)));

  const qualificationCanonical = {
    schemaVersion: EVIDENCE_QUALIFICATION_SCHEMA_VERSION,
    packageId: packageInput.id!,
    packageHash: packageInput.packageHash,
    domain,
    verdict: "ACCEPTED" as const,
    reasonCode: "VALIDATED" as const,
    extractorVersion: "extractor-v6",
    validatorRevision: "validator-v1",
  };
  const qualification = {
    id: "qual-synthetic-1",
    ...qualificationCanonical,
    qualificationHash: sha256(stableSerialize(qualificationCanonical)),
  };

  const manifestEntries = [{
    packageId: packageInput.id!,
    packageHash: packageInput.packageHash,
    qualificationId: qualification.id,
    qualificationHash: qualification.qualificationHash,
  }];
  const manifestCanonical = {
    schemaVersion: ACCEPTED_EVIDENCE_MANIFEST_SCHEMA_VERSION,
    domain,
    packages: manifestEntries,
  };
  const manifest = {
    id: "manifest-synthetic-1",
    ...manifestCanonical,
    manifestHash: sha256(stableSerialize(manifestCanonical)),
  };

  const exported = { manifest, qualifications: [qualification], packages: [packageInput] };
  const byIds = <T extends { id?: string }>(rows: T[]) => async ({ where }: { where: { id: { in: string[] } } }) =>
    rows.filter((row) => row.id && where.id.in.includes(row.id)).map((row) => structuredClone(row));
  const db = {
    acceptedEvidenceManifest: {
      findUnique: async ({ where }: { where: { id?: string; manifestHash?: string } }) =>
        (where.id ? exported.manifest.id === where.id : exported.manifest.manifestHash === where.manifestHash)
          ? structuredClone(exported.manifest)
          : null,
    },
    evidenceQualification: { findMany: byIds(exported.qualifications) },
    siteEvidencePackage: { findMany: byIds(exported.packages) },
  };
  const snapshot = await new PlatformAcceptedEvidenceMaterializerService(db as never, new PlatformEvidenceAggregationService(db as never))
    .materialize({ manifestId: exported.manifest.id, expectedManifestHash: exported.manifest.manifestHash });
  return { exported, snapshot };
}

/** A registration form with `count` checkboxes of its own and, on the same page, another form carrying `noise`
 * checkboxes and `noise` text fields, listed first in evidence order so that order alone would let them fill the
 * ceiling. The login (4) and placement (3) bundles plus the registration core (4) leave room for exactly 5 boxes. */
function registrationWithCheckboxes(count: number, noise: number) {
  const snapshot = acceptedSnapshotWithRegistration();
  const page = snapshot.pages.find((item) => item.url === "https://example.test/register")!;
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const control = (id: string, formIndex: number, value: Record<string, unknown>) => ({ kind: "CONTROL", url: page.url, formIndex, state: "observed" as const, value: { formIndex, targetType: "field", tag: "input", ...value } as Record<string, unknown>, evidenceHash: createHash("sha256").update(id).digest("hex"), sourceEvidenceHash: null, evidenceReferenceId: id, provenance });
  const reference = (item: ReturnType<typeof control>, ordinal: number) => ({ id: item.evidenceReferenceId, ordinal, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: item.formIndex, provenance });
  const noiseFacts = Array.from({ length: noise }, (_, index) => [control(`ref-noise-box-${index}`, 7, { type: "checkbox", name: `benefits_${index}` }), control(`ref-noise-field-${index}`, 7, { type: "text", name: `tier_${index}` })]).flat();
  if (noiseFacts.length) page.forms.push({ formIndex: 7, state: "confirmed", semanticType: "OTHER", method: "POST", action: "https://example.test/tiers", fields: noiseFacts.map((item) => ({ name: String(item.value.name), type: String(item.value.type) })), buttons: [], facts: noiseFacts, lineage: lineage(noiseFacts) } as never);
  const boxes = Array.from({ length: count }, (_, index) => control(`ref-register-box-${index}`, 2, { type: "checkbox", name: `consent_${index}`, label: `Consent statement ${index}` }));
  const form = page.forms[0]!;
  form.facts.push(...boxes as never[]);
  form.fields.push(...boxes.map((item) => ({ name: String(item.value.name), type: "checkbox" })));
  snapshot.evidenceReferences = [...noiseFacts.map((item, ordinal) => reference(item, ordinal)), ...snapshot.evidenceReferences, ...boxes.map((item, index) => reference(item, noiseFacts.length + snapshot.evidenceReferences.length + index))];
  return snapshot;
}

/** The plain registration snapshot plus a "remember me" checkbox in the login form, on a page before the registration
 * page: it belongs to another form and must not count. */
function registrationWithLoginRememberBox() {
  const snapshot = registrationWithCheckboxes(0, 0);
  const page = snapshot.pages.find((item) => item.url === "https://example.test/login")!;
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const fact = { kind: "CONTROL", url: page.url, formIndex: 0, state: "observed" as const, value: { formIndex: 0, targetType: "field", tag: "input", type: "checkbox", name: "remember_device", label: "Remember this device" }, evidenceHash: createHash("sha256").update("ref-extra-control").digest("hex"), sourceEvidenceHash: null, evidenceReferenceId: "ref-extra-control", provenance };
  page.forms[0]!.facts.push(fact as never);
  snapshot.evidenceReferences.push({ id: fact.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: fact.evidenceHash, sourceEvidenceHash: null, kind: fact.kind, url: fact.url, formIndex: 0, provenance });
  return snapshot;
}

/** The plain registration snapshot plus one extra control on the registration page: a radio in the registration form
 * (formIndex 2) or a checkbox in a second REGISTER-typed form without fields to fill (formIndex 8). */
function registrationWithExtraControl(type: "radio" | "checkbox", formIndex: 2 | 8) {
  const snapshot = registrationWithCheckboxes(0, 0);
  const page = snapshot.pages.find((item) => item.url === "https://example.test/register")!;
  const provenance = snapshot.evidenceReferences[0]!.provenance;
  const fact = { kind: "CONTROL", url: page.url, formIndex, state: "observed" as const, value: { formIndex, targetType: "field", tag: "input", type, name: type === "radio" ? "gender" : "newsletter", label: type === "radio" ? "Female" : "Send me the newsletter" }, evidenceHash: createHash("sha256").update("ref-extra-control").digest("hex"), sourceEvidenceHash: null, evidenceReferenceId: "ref-extra-control", provenance };
  if (formIndex === 2) page.forms[0]!.facts.push(fact as never);
  else page.forms.push({ formIndex: 8, state: "confirmed", semanticType: "REGISTER", method: "POST", action: page.url, fields: [{ name: "newsletter", type: "checkbox" }], buttons: [], facts: [fact], lineage: lineage([fact]) } as never);
  snapshot.evidenceReferences.push({ id: fact.evidenceReferenceId, ordinal: snapshot.evidenceReferences.length, packageHash: "f".repeat(64), factHash: fact.evidenceHash, sourceEvidenceHash: null, kind: fact.kind, url: fact.url, formIndex, provenance });
  return snapshot;
}

// Integrator decision Q1 (2026-11-12): the registration-checkbox catalog guard is a ruled R1 exception. These pins were
// computed by running main's own candidateEvidenceCatalog and main's PlatformAiAdapterCandidateService.create() (the
// module at main eca0552, this same harness and these same fixtures) on every fixture whose selected registration form
// owns no checkbox: the catalog (alias order and reference ids), the paid prompt sent to the model and the paid
// candidate are byte-identical to main's. Only snapshots whose registration form owns a checkbox can differ.
const MAIN_PINS: Record<string, { catalog: string[] } & Record<"ACCOUNT_REQUIRED" | "ACCOUNTLESS", { status: string; candidateHash: string; routes: string[]; prompt: string }>> = {
  "acceptedSnapshot": {
    catalog: ["ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:c901b53de955aca16d770fef2072fa74d11ad3c096f4d9cd72b051d0792b531d", routes: ["LOGIN"], prompt: "675fa116590f83ec38ef18455a678f1ca9fe562772027e7008ba286271dad7d1" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", routes: ["PLACEMENT"], prompt: "675fa116590f83ec38ef18455a678f1ca9fe562772027e7008ba286271dad7d1" },
  },
  "acceptedSnapshotWithRegistration": {
    catalog: ["ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit", "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", routes: ["REGISTRATION"], prompt: "8a33ad76a3bd4f05965ebf6632faeaecc9817e08a5a35adaa553573bd750492f" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", routes: ["PLACEMENT"], prompt: "8a33ad76a3bd4f05965ebf6632faeaecc9817e08a5a35adaa553573bd750492f" },
  },
  "registrationWithCheckboxes(0,0)": {
    catalog: ["ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit", "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", routes: ["REGISTRATION"], prompt: "8a33ad76a3bd4f05965ebf6632faeaecc9817e08a5a35adaa553573bd750492f" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", routes: ["PLACEMENT"], prompt: "8a33ad76a3bd4f05965ebf6632faeaecc9817e08a5a35adaa553573bd750492f" },
  },
  "registrationWithCheckboxes(0,20)": {
    catalog: ["ref-noise-box-0", "ref-noise-field-0", "ref-noise-box-1", "ref-noise-field-1", "ref-noise-box-2", "ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit", "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", routes: ["REGISTRATION"], prompt: "fb783e3d06b360f4e05e83aba985dd97915feff332e4f1fbd394ec8fd127d926" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", routes: ["PLACEMENT"], prompt: "fb783e3d06b360f4e05e83aba985dd97915feff332e4f1fbd394ec8fd127d926" },
  },
  "registrationWithExtraControl(radio,2)": {
    catalog: ["ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit", "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit", "ref-extra-control"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", routes: ["REGISTRATION"], prompt: "05c4383d48efb7ac76d6333b17440f95c24c9b1d3b018557184b4aad64998eca" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", routes: ["PLACEMENT"], prompt: "05c4383d48efb7ac76d6333b17440f95c24c9b1d3b018557184b4aad64998eca" },
  },
  "registrationWithExtraControl(checkbox,8)": {
    catalog: ["ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit", "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit", "ref-extra-control"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", routes: ["REGISTRATION"], prompt: "bbb0e0c8c56c37edb3dc8633bdabc6457e55fa4fb38ac5ba8840083730bfd6bd" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", routes: ["PLACEMENT"], prompt: "bbb0e0c8c56c37edb3dc8633bdabc6457e55fa4fb38ac5ba8840083730bfd6bd" },
  },
  "registrationWithLoginRememberBox": {
    catalog: ["ref-login", "ref-email", "ref-password", "ref-login-submit", "ref-placement", "ref-website", "ref-placement-submit", "ref-register", "ref-register-email", "ref-register-password", "ref-register-submit", "ref-extra-control"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:65bc306fd397be9a9d79c0551a86e9c9fa5346f0a1d155393e38ddacb9503048", routes: ["REGISTRATION"], prompt: "16886089dc9735d88aa38e47a752147fca2272c4b0e13489911313285325f5f3" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:58d02d4eb4ef01634ed2a9df78d36219ab488d5280b9d3bee25c60755dd34d3b", routes: ["PLACEMENT"], prompt: "16886089dc9735d88aa38e47a752147fca2272c4b0e13489911313285325f5f3" },
  },
  "crowdedWithoutTerms": {
    catalog: ["evidence:979253fe1c8c8cc56fbe3de8a39d4f64c1b5539dac3b8fff109afab506f73310", "evidence:ca89c6074aeb258303db32e13d337ede3c2a887feea37f4e941454d57c545b8f", "evidence:388490cb5c55a912856158a06f55ff93394f7b3b204dbbca1122ba1e73e70158", "evidence:4b40d2ead7472096e9a39cbd3836cdf50f22c9fa2e297fee7f4b67ac2eec0b3d", "evidence:3636b692325c5e41c4e59503b7f2bb1bc32c707118af83fdf855dffc3b8e6606", "evidence:6833ead222bb1962b612dc79c9c6445d0e75deb9a70dcdb94d85509b9b424213", "evidence:e57220596f7ee359b874738d4cc5c7f44785f7a40a066eaebf3841b0461bd043", "evidence:acaab3bbbdcbdbeb9f0a380c4692e98b2981e9114517d3bed038f30aff0abe6a", "evidence:f737fda13c17a019b3d65e362beb4d43e86923732d38eb42cdcf06b832a07467", "evidence:15452a32657a22e410d16d7687dab0da0affc933dc9d475c2e854a97e2040ef2", "evidence:10c0fb6203d17c73b8c5211beed2f419d780f934c6a5e1a2e91b1666bd5b8d41", "evidence:66639345c13f1338f3a2bee3fca6ff6dc0cbc80aeb0ffe1c39333d7a4994eac8", "evidence:6d6b9a2e275e7cb34bc687c9ea5f49d5578e3a6f4064c7ecd4755ee0fb48afb7", "evidence:4d93c38fec16dda7c3760499955e24a1eda4a5e5a9899fa3671378dfdf9c821f", "evidence:99b07fcb32b4626aba284228586edd3d99ceac850ed6e11aabf3d52e1fb07567", "evidence:c1588fd2664ae8473c3c349d14614e1e35a38759a0412ee279b76f471f2f094b"],
    ACCOUNT_REQUIRED: { status: "STATIC_VALIDATED", candidateHash: "sha256:e386c4ff463a4fab8543abad581941d8fbfa4ea54bfa96cd519696d03c211b6c", routes: ["REGISTRATION"], prompt: "e27c6b7255c01c543d2ae0b2b28d6a07ccc9039c3e6b844a0e77b4c6a3df96ca" },
    ACCOUNTLESS: { status: "STATIC_VALIDATED", candidateHash: "sha256:e386c4ff463a4fab8543abad581941d8fbfa4ea54bfa96cd519696d03c211b6c", routes: ["REGISTRATION"], prompt: "e27c6b7255c01c543d2ae0b2b28d6a07ccc9039c3e6b844a0e77b4c6a3df96ca" },
  },
};

function withoutCrowdedTermsBox(snapshot: SiteStateSnapshot): SiteStateSnapshot {
  const copy = structuredClone(snapshot);
  const isTerms = (fact: { kind: string; value: unknown }) => fact.kind === "CONTROL" && (fact.value as Record<string, unknown>).name === "accept_terms";
  const removed = new Set<string>();
  for (const page of copy.pages) for (const form of page.forms) form.facts = form.facts.filter((fact) => { if (isTerms(fact)) { removed.add(fact.evidenceReferenceId); return false; } return true; });
  copy.evidenceReferences = copy.evidenceReferences.filter((reference) => !removed.has(reference.id));
  if (removed.size !== 1) throw new Error("expected exactly one accept_terms control");
  return copy;
}

describe("registration-checkbox catalog guard: R1 delta against main (Q1)", () => {
  const fixtures = async (): Promise<Array<[string, SiteStateSnapshot, { manifestId: string; hash: string; site?: Record<string, unknown> }]>> => {
    const { exported, snapshot: crowded } = await syntheticCrowdedManifestSnapshot();
    return [
      ["acceptedSnapshot", acceptedSnapshot(), { manifestId: MANIFEST_ID, hash: HASH_A }],
      ["acceptedSnapshotWithRegistration", acceptedSnapshotWithRegistration(), { manifestId: MANIFEST_ID, hash: HASH_A }],
      ["registrationWithCheckboxes(0,0)", registrationWithCheckboxes(0, 0), { manifestId: MANIFEST_ID, hash: HASH_A }],
      ["registrationWithCheckboxes(0,20)", registrationWithCheckboxes(0, 20), { manifestId: MANIFEST_ID, hash: HASH_A }],
      ["registrationWithExtraControl(radio,2)", registrationWithExtraControl("radio", 2), { manifestId: MANIFEST_ID, hash: HASH_A }],
      ["registrationWithExtraControl(checkbox,8)", registrationWithExtraControl("checkbox", 8), { manifestId: MANIFEST_ID, hash: HASH_A }],
      ["registrationWithLoginRememberBox", registrationWithLoginRememberBox(), { manifestId: MANIFEST_ID, hash: HASH_A }],
      ["crowdedWithoutTerms", withoutCrowdedTermsBox(crowded), { manifestId: exported.manifest.id, hash: exported.manifest.manifestHash, site: { id: "site-1", domain: "fixture.example", status: "candidate", automationAllowed: true, accountCredentials: [] } }],
    ];
  };

  it("without a registration-form checkbox the catalog equals main's, alias for alias", async () => {
    const all = await fixtures();
    expect(all.map(([name]) => name)).toEqual(Object.keys(MAIN_PINS));
    for (const [name, snapshot] of all) {
      const catalog = candidateEvidenceCatalog(snapshot).map((item) => [item.alias, item.referenceId]);
      expect(catalog, name).toEqual(MAIN_PINS[name]!.catalog.map((referenceId, index) => [`e${index + 1}`, referenceId]));
    }
  });

  it("without a registration-form checkbox the paid prompt and the paid candidate equal main's", async () => {
    for (const [name, snapshot, binding] of await fixtures()) {
      for (const r of ["ACCOUNT_REQUIRED", "ACCOUNTLESS"] as const) {
        const harness = setup(snapshot, { value: { r, f: [], m: [], q: 0 } });
        if (binding.site) harness.prisma.site.findUnique.mockResolvedValue(binding.site);
        await harness.service.create({ manifestId: binding.manifestId, expectedManifestHash: binding.hash });
        const prompt = createHash("sha256").update(String(vi.mocked(harness.model.generate).mock.calls[0]![0].input)).digest("hex");
        const row = harness.stored();
        expect({ status: row.status, candidateHash: row.contract.candidateHash, routes: Object.keys(row.contract.routes), prompt }, `${name} ${r}`).toEqual(MAIN_PINS[name]![r]);
      }
    }
  });

  it("scope: the refusal fires if and only if the registration form's checkboxes exceed the room the three route bundles leave; zero checkboxes never refuse", () => {
    const room = 16 - candidateEvidenceCatalog(registrationWithCheckboxes(0, 0)).length;
    expect(room).toBe(5);
    for (const noise of [0, 20]) {
      for (let count = 0; count <= 12; count += 1) {
        const snapshot = registrationWithCheckboxes(count, noise);
        if (count > room) {
          expect(() => candidateEvidenceCatalog(snapshot), `${count} boxes, ${noise} noise`).toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
        } else {
          const referenceIds = candidateEvidenceCatalog(snapshot).map((item) => item.referenceId);
          for (let index = 0; index < count; index += 1) expect(referenceIds, `${count} boxes, ${noise} noise`).toContain(`ref-register-box-${index}`);
        }
      }
    }
  });

  it("I2 full-bundle boundary (6 + 6 + 5 capped at 16, room === 0) and empty-sibling-bundle boundary (room === 12): zero checkboxes never refuse; one checkbox at room === 0 refuses before reservation even for ACCOUNTLESS authoring", async () => {
    const makeFullBundlesSnapshot = (checkboxCount: number): SiteStateSnapshot => {
      const snapshot = registrationWithCheckboxes(checkboxCount, 0);
      const provenance = snapshot.evidenceReferences[0]!.provenance;
      const addControl = (pageUrl: string, formIndex: number, id: string, value: Record<string, unknown>) => {
        const page = snapshot.pages.find((item) => item.url === pageUrl)!;
        const form = page.forms.find((item) => item.formIndex === formIndex)!;
        const fact = {
          kind: "CONTROL" as const,
          url: pageUrl,
          formIndex,
          state: "observed" as const,
          value: { formIndex, targetType: "field", tag: "input", ...value },
          evidenceHash: createHash("sha256").update(id).digest("hex"),
          sourceEvidenceHash: null,
          evidenceReferenceId: id,
          provenance,
        };
        form.facts.push(fact as never);
        form.fields.push({ name: String(value.name), type: String(value.type) } as never);
        snapshot.evidenceReferences.push({
          id,
          ordinal: snapshot.evidenceReferences.length,
          packageHash: "f".repeat(64),
          factHash: fact.evidenceHash,
          sourceEvidenceHash: null,
          kind: "CONTROL",
          url: pageUrl,
          formIndex,
          provenance,
        });
      };
      // Expand LOGIN (4 -> 6: +username +confirm_password), REGISTER (4 -> 6: +username +confirm_password), PLACEMENT (3 -> 5: +bio +display_name).
      addControl("https://example.test/login", 0, "ref-login-username", { type: "text", name: "username", label: "Username" });
      addControl("https://example.test/login", 0, "ref-login-confirm", { type: "password", name: "confirm_password", label: "Confirm Password" });
      addControl("https://example.test/register", 2, "ref-register-username", { type: "text", name: "username", label: "Username" });
      addControl("https://example.test/register", 2, "ref-register-confirm", { type: "password", name: "confirm_password", label: "Confirm Password" });
      addControl("https://example.test/profile", 1, "ref-placement-content", { type: "text", name: "bio", label: "About / Bio" });
      addControl("https://example.test/profile", 1, "ref-placement-display", { type: "text", name: "display_name", label: "Display Name" });
      return snapshot;
    };

    // Full bundles with 0 registration checkboxes: fills all 16 catalog slots (room === 0) and succeeds without refusal.
    const zeroBoxFull = makeFullBundlesSnapshot(0);
    const fullCatalog = candidateEvidenceCatalog(zeroBoxFull);
    expect(fullCatalog).toHaveLength(16);

    // Full bundles with 1 registration checkbox (room === 0): refuses pre-reservation with 400 before any DB write or paid model call, including ACCOUNTLESS.
    const oneBoxFull = makeFullBundlesSnapshot(1);
    expect(() => candidateEvidenceCatalog(oneBoxFull)).toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
    for (const r of ["ACCOUNT_REQUIRED", "ACCOUNTLESS"] as const) {
      const harness = setup(oneBoxFull, { value: { r, f: [], m: [], q: 0 } });
      await expect(harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A }))
        .rejects.toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
      expect(harness.prisma.vNextAdapterCandidateDraft.create).not.toHaveBeenCalled();
      expect(harness.model.generate).not.toHaveBeenCalled();
    }
    const accountlessAgent = setup(oneBoxFull, { value: null });
    await expect(accountlessAgent.service.createFromSubscriptionProposal({
      manifestId: MANIFEST_ID,
      expectedManifestHash: HASH_A,
      proposal: { ...validProposal(), r: "ACCOUNTLESS", f: [], m: [] },
      authoredBy: { agent: "claude", sessionRef: "test:i2-full-bundle-accountless" },
    }, { sub: "operator-1", email: "operator@example.test", role: "operator" } as never))
      .rejects.toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
    expect(accountlessAgent.prisma.vNextAdapterCandidateDraft.create).not.toHaveBeenCalled();

    // Empty LOGIN and PLACEMENT bundles (REGISTER core = 4 -> room === 12): 12 checkboxes fit (preceding round-robin FORM/CONTROL items, N3), 13 refuse.
    const registerOnly = (checkboxCount: number): SiteStateSnapshot => {
      const snapshot = registrationWithCheckboxes(checkboxCount, 4);
      snapshot.pages = snapshot.pages.filter((page) => page.url === "https://example.test/register");
      snapshot.evidenceReferences = snapshot.evidenceReferences.filter((ref) => ref.url === "https://example.test/register");
      return snapshot;
    };
    const twelveCatalog = candidateEvidenceCatalog(registerOnly(12));
    expect(twelveCatalog).toHaveLength(16);
    for (let index = 0; index < 12; index += 1) {
      expect(twelveCatalog.map((item) => item.referenceId)).toContain(`ref-register-box-${index}`);
    }
    expect(twelveCatalog.some((item) => item.referenceId.startsWith("ref-noise-"))).toBe(false);
    expect(() => candidateEvidenceCatalog(registerOnly(13))).toThrow("ai_adapter_candidate_registration_bundle_exceeds_catalog");
  });
});

// Integrator decision Q18 (2026-11-12): after a unique conflict, only a definite "no row under this key" is the 409
// ai_adapter_candidate_attempt_already_used; every other lookup failure propagates unchanged (as main), and the
// subscription path never audits it as a refused conflict.
describe("reservation conflict lookup (Q18)", () => {
  const OPERATOR = { sub: "operator-1", email: "operator@example.test", role: "operator" } as never;
  const agentInput = (proposal: AiAdapterCandidateProposal) => ({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A, proposal, authoredBy: { agent: "claude", sessionRef: "test:q18" } });
  const unique = () => Object.assign(new Error("unique"), { code: "P2002" });
  const notFound = () => Object.assign(new Error("No record was found for a query."), { code: "P2025" });

  it("paid path: a transient lookup failure after the unique conflict propagates as itself, never as a 409", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    const transient = new Error("connection reset");
    harness.prisma.vNextAdapterCandidateDraft.create.mockRejectedValueOnce(unique());
    harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow.mockRejectedValueOnce(transient);
    const outcome = harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    await expect(outcome).rejects.toBe(transient);
    expect(harness.model.generate).not.toHaveBeenCalled();
    expect(harness.prisma.vNextAdapterCandidateDraft.updateMany).not.toHaveBeenCalled();
  });

  it("paid path: a unique conflict whose key has no row (another candidate holds the evidence and attempt) is the 409", async () => {
    const harness = setup(acceptedSnapshot(), { value: validProposal() });
    harness.prisma.vNextAdapterCandidateDraft.create.mockRejectedValueOnce(unique());
    harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow.mockRejectedValueOnce(notFound());
    const outcome = harness.service.create({ manifestId: MANIFEST_ID, expectedManifestHash: HASH_A });
    await expect(outcome).rejects.toBeInstanceOf(ConflictException);
    await expect(outcome).rejects.toThrow("ai_adapter_candidate_attempt_already_used");
    expect(harness.model.generate).not.toHaveBeenCalled();
    expect(harness.stored()).toBeNull();
  });

  it("subscription path: a transient lookup failure propagates and is not audited as refused_conflict", async () => {
    const harness = setup(acceptedSnapshot(), { value: null });
    await harness.service.createFromSubscriptionProposal(agentInput(validProposal()), OPERATOR);
    const before = JSON.stringify(harness.stored());
    const transient = new Error("connection reset");
    harness.prisma.vNextAdapterCandidateDraft.create.mockRejectedValueOnce(unique());
    harness.prisma.vNextAdapterCandidateDraft.findUniqueOrThrow.mockRejectedValueOnce(transient);
    await expect(harness.service.createFromSubscriptionProposal(agentInput({ ...validProposal(), q: .4 }), OPERATOR)).rejects.toBe(transient);
    const outcomes = harness.prisma.auditEvent.create.mock.calls.map((call: any) => call[0].data.metadata.outcome);
    expect(outcomes).toEqual(["created"]);
    expect(JSON.stringify(harness.stored())).toBe(before);
    expect(harness.model.generate).not.toHaveBeenCalled();
  });
});
