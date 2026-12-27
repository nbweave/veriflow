import { projectAccountRef } from "./project-account-capability";
import { BadRequestException } from "@nestjs/common";
import { ProjectPlacementPolicy, VNextAdapterCandidateDraftStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { reconcileProjectStatusTx, reconcileVnextProjectRunTx, resolveProjectStatusAfterWorkerError } from "./project-placement-status";
import { normalizeProjectJourneyDomain, ProjectsService } from "./projects.service";
import { forecastProjectRouteCost } from "../platform/platform-provider-cost";
import { readAccountProofAuthority } from "../platform/platform-account-proof-authority";

// Root2734: the pinned proof authority is replaced by a synthetic value (no file, no secret); every other export is real.
vi.mock("../platform/platform-account-proof-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../platform/platform-account-proof-authority")>()),
  readAccountProofAuthority: vi.fn(async () => { throw new Error("ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE"); }),
}));

describe("ProjectsService project run lifecycle", () => {
  function loginProofStartHarness(routeKind = "EXISTING_CREDENTIAL") {
    const project = schedulableProject(); const next = run({ id: "proof-run", status: "queued" });
    const tx = lifecycleTx(project, run({ status: "completed" }), vi.fn(async () => next));
    tx.projectRun.findUnique.mockResolvedValue(next);
    tx.projectRun.update.mockImplementation(async ({ data }: any) => ({ ...next, ...data }));
    const ready = { ...site("proof-site"), accountCredentials: [{ id: "proof-credential", status: "submitted", confirmedAt: null,
      firstSubmittedAt: new Date("2026-01-01"), sourceLane: "VNEXT", secretRef: "synthetic-proof-secret", emailAccountId: "proof-mailbox",
      emailAccount: { status: "available", secretRef: "synthetic-mail-secret" } }],
      loginEntrypointEvidence: [{ targetUrl: "https://proof-site.example/login", evidenceHash: "synthetic-login-evidence" }] };
    const unrelated = { ...site("unrelated-site"), accountCredentials: [], loginEntrypointEvidence: [] };
    const prisma = { ...schedulingPrisma(tx, project, next), site: { findMany: vi.fn(async () => [ready, unrelated]) } };
    const submitProject = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: any) => ({ id: "proof-conveyor", projectRunId: ownership.projectRunId, projectRunSlot: ownership.slot, status: "ADMISSION_PENDING" }));
    const service = serviceWith(prisma, {}, undefined, undefined, { submitProject });
    Object.assign(service, { adapterResolver: { resolveConveyorRoute: vi.fn(async () => ({ route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
      adapterEligibilityClass: "EXECUTABLE", adapterVersionId: "proof-version", accountRouteKind: routeKind,
      executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: false })) } });
    const originalEvaluate = (service as any).evaluateProjectSitePool.bind(service);
    const evaluation = vi.spyOn(service as any, "evaluateProjectSitePool");
    const canary = { authorityKind: "EXISTING_ACCOUNT_LOGIN_PROOF", domain: ready.domain, accountRef: projectAccountRef("proof-credential"), adapterVersionId: "proof-version", targetLinkId: "target-1" };
    return { service, canary, submitProject, evaluation, originalEvaluate, ready, unrelated };
  }
  it("start carries explicit proof scope/account/domain and defaults registration0 through actual scheduling", async () => {
    const h = loginProofStartHarness(); await h.service.start("project-1", "operator-1", { canary: h.canary } as never);
    expect(h.submitProject).toHaveBeenCalledWith(expect.objectContaining({ domains: [h.ready.domain], executionScope: "ACCOUNT_PROOF", maxRegistrationSubmissions: 0, maxCaptchaSolves: 0,
      existingAccounts: [expect.objectContaining({ credentialId: "proof-credential" })], routeFence: expect.objectContaining({ accountRouteKind: "EXISTING_CREDENTIAL" }) }), expect.any(String), "operator-1", expect.any(Object), expect.any(Object));
    expect(h.evaluation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ domain: h.ready.domain, loginProofAccountRef: h.canary.accountRef }));
    const firstEvaluation=await h.evaluation.mock.results[0]!.value;
    expect(firstEvaluation.accountCapabilities.get(h.unrelated.id)).toEqual({state:"fresh"});
  });
  it.each([
    ["accountRef scope", { authorityKind: "APPROVED_ADAPTER" }, "accountRef requires"],
    ["accountRef format", { accountRef: "credential-raw" }, "exact account-ref"],
    ["registration0", { maxRegistrationSubmissions: 1 }, "maxRegistrationSubmissions is fixed at 0"],
    ["CAPTCHA0", { maxCaptchaSolves: 1 }, "maxCaptchaSolves is fixed at 0"],
    ["placement0", { maxPlacementMutations: 1 }, "maxPlacementMutations"],
    ["capability", { accountRef: projectAccountRef("foreign-credential") }, "LOGIN_PROOF_ACCOUNT_NOT_BOUND"],
    ["domain namespace", { domain: "foreign.example" }, "CANARY_DOMAIN_NOT_ADMITTED"],
  ])("start refuses proof %s mismatch without scheduling", async (_name, change, reason) => {
    const h=loginProofStartHarness(); await expect(h.service.start("project-1", "operator-1", { canary: { ...h.canary, ...change } } as never)).rejects.toThrow(reason);
    expect(h.submitProject).not.toHaveBeenCalled();
  });
  describe("Root2734 optional login e-mail confirmation capability", () => {
    const authorityMock = vi.mocked(readAccountProofAuthority);
    const authorityExpiresAt = () => new Date(Date.now() + 2 * 3_600_000).toISOString();
    const capability = (over: Record<string, unknown> = {}) => ({ schema: "veriflow-login-email-confirmation-capability/v1", credentialRef: "proof-credential",
      siteHost: "proof-site.example", mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT", maxConfirmationSubmits: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), ...over });
    const bindAuthority = (over: Record<string, unknown> = {}) => authorityMock.mockResolvedValue({ domain: "proof-site.example", expiresAt: authorityExpiresAt(),
      destination: { credentialId: "proof-credential" }, purpose: "IDENTITY_DISCOVERY", ...over } as never);

    it("absent: the conveyor input carries no capability and the proof authority is not read", async () => {
      authorityMock.mockClear();
      const h = loginProofStartHarness();
      await h.service.start("project-1", "operator-1", { canary: h.canary } as never);
      expect(h.submitProject.mock.calls[0]![0]).not.toHaveProperty("loginEmailConfirmation");
      expect(authorityMock).not.toHaveBeenCalled();
    });

    it("valid: passed verbatim to the conveyor policy writer; the answer and audit omit the raw credential id", async () => {
      bindAuthority();
      const h = loginProofStartHarness();
      const cap = capability();
      const result: any = await h.service.start("project-1", "operator-1", { canary: { ...h.canary, loginEmailConfirmation: cap } } as never);
      expect(h.submitProject).toHaveBeenCalledTimes(1);
      expect(h.submitProject.mock.calls[0]![0]).toMatchObject({ executionScope: "ACCOUNT_PROOF", loginEmailConfirmation: cap,
        existingAccounts: [expect.objectContaining({ credentialId: "proof-credential" })] });
      expect(result.canary.loginEmailConfirmation).toEqual({ schema: cap.schema, siteHost: cap.siteHost, maxConfirmationSubmits: 1, expiresAt: cap.expiresAt });
      expect(JSON.stringify(result.canary)).not.toContain("proof-credential");
    });

    it.each([
      ["another credential", () => capability({ credentialRef: "other-credential" }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:CREDENTIAL_MISMATCH"],
      ["another host", () => capability({ siteHost: "other.example" }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:SITE_HOST_MISMATCH"],
      ["an expired capability", () => capability({ expiresAt: new Date(Date.now() - 1_000).toISOString() }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXPIRED"],
      ["a capability outliving the proof authority", () => capability({ expiresAt: new Date(Date.now() + 3 * 3_600_000).toISOString() }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:OUTLIVES_PROOF_AUTHORITY"],
      ["a proof authority of another credential", () => capability(), { destination: { credentialId: "other-credential" } }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:PROOF_AUTHORITY_UNBOUND"],
      ["a malformed object (extra key)", () => ({ ...capability(), extra: true }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED"],
      ["a malformed object (not an object)", () => "yes", {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED"],
    ])("refuses %s before anything is created", async (_label, cap, authority, reason) => {
      bindAuthority(authority);
      const h = loginProofStartHarness();
      const createRun = vi.spyOn(h.service as any, "createProjectRun");
      await expect(h.service.start("project-1", "operator-1", { canary: { ...h.canary, loginEmailConfirmation: cap() } } as never)).rejects.toThrow(reason);
      expect(createRun).not.toHaveBeenCalled();
      expect(h.submitProject).not.toHaveBeenCalled();
    });

    it("refuses when the proof authority cannot be read, and the field on a FULL_FLOW start with no bound confirmed account", async () => {
      authorityMock.mockRejectedValue(new Error("ACCOUNT_PROOF_TRUSTED_BINDING_UNAVAILABLE"));
      const h = loginProofStartHarness();
      await expect(h.service.start("project-1", "operator-1", { canary: { ...h.canary, loginEmailConfirmation: capability() } } as never))
        .rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:PROOF_AUTHORITY_UNBOUND");
      const { accountRef: _ref, ...approved } = h.canary;
      await expect(h.service.start("project-1", "operator-1", { canary: { ...approved, authorityKind: "APPROVED_ADAPTER", loginEmailConfirmation: capability() } } as never))
        // C1 (Root3498): FULL_FLOW now accepts the field, but only over the one bound confirmed account; this fixture's
        // credential is submitted, not confirmed, so the capability finds no account and nothing is scheduled.
        .rejects.toThrow("LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:ACCOUNT_NOT_BOUND");
      expect(h.submitProject).not.toHaveBeenCalled();
    });
  });

  describe("Root3498 C1: login e-mail confirmation capability on FULL_FLOW canaries", () => {
    const authorityMock = vi.mocked(readAccountProofAuthority);
    const CREDENTIAL = "full-flow-credential";
    const capability = (over: Record<string, unknown> = {}) => ({ schema: "veriflow-login-email-confirmation-capability/v1", credentialRef: CREDENTIAL,
      siteHost: "full-site.example", mailboxSource: "CREDENTIAL_BOUND_EMAIL_ACCOUNT", maxConfirmationSubmits: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), ...over });
    const route = (kind: string, candidate: boolean) => candidate
      ? { route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", adapterEligibilityClass: "PARTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT", candidateId: "candidate-full",
        candidateRef: "adapter-candidate-draft:candidate-full", candidateHash: `sha256:${"a".repeat(64)}`, accountRouteKind: kind, semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: false }
      : { route: "KNOWN", reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY", adapterEligibilityClass: "EXECUTABLE", adapterVersionId: "full-version", accountRouteKind: kind,
        executorKind: "BOUNDED_ADAPTIVE_AGENT", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: false };
    function harness(opts: { routeKind?: string; candidate?: boolean; confirmed?: boolean; evidence?: Record<string, unknown>; provisioned?: boolean; intents?: Array<Record<string, unknown>>; siblings?: Array<Record<string, unknown>> } = {}) {
      const candidate = opts.candidate ?? false;
      const project = schedulableProject(); const next = run({ id: "full-run", status: "queued" });
      const tx = lifecycleTx(project, run({ status: "completed" }), vi.fn(async () => next));
      tx.projectRun.findUnique.mockResolvedValue(next);
      tx.projectRun.update.mockImplementation(async ({ data }: any) => ({ ...next, ...data }));
      const base = site("full-site");
      const ready = { ...base, ...(candidate ? { status: "candidate", publicLinkClass: null } : {}),
        accountCredentials: opts.confirmed === false ? [] : [...(opts.siblings ?? []), { id: CREDENTIAL, status: "confirmed", confirmedAt: new Date("2026-01-01"),
          firstSubmittedAt: new Date("2026-01-01"), sourceLane: "VNEXT", secretRef: opts.provisioned ? "registration_provisioning_0123456789abcdef01234567" : "synthetic-secret",
          ...(opts.provisioned ? { registrationPlanHash: "plan", registrationBindingHash: "binding", registrationOwnerIdentity: "owner" } : {}), emailAccountId: "full-mailbox",
          emailAccount: { status: "available", secretRef: "synthetic-mail-secret" } }],
        loginEntrypointEvidence: [{ targetUrl: "https://full-site.example/login", evidenceHash: "synthetic-login-evidence", ...opts.evidence }] };
      // F1: a faithful read of unresolved placement writes (the where clause is evaluated against the rows and target rows).
      const targetUrls: Record<string, string> = { "target-1": "https://target.example/", "target-copy": "https://target.example/", "target-diff": "https://target.example/other" };
      const placementMutationIntent = { findFirst: vi.fn(async ({ where }: any) => (opts.intents ?? []).find((row) => row.operation === where.operation && row.siteId === where.siteId
        && where.status.in.includes(row.status) && (where.OR ?? [{ targetLinkId: where.targetLinkId }]).some((clause: any) => "targetLinkId" in clause ? row.targetLinkId === clause.targetLinkId
          : targetUrls[String(row.targetLinkId)] === clause.targetLink.url)) ?? null) };
      const prisma: any = { ...schedulingPrisma(tx, project, next), placementMutationIntent, site: { findMany: vi.fn(async () => [ready]) },
        vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => ({ id: "candidate-full", siteId: ready.id, status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE,
          site: { id: ready.id, domain: ready.domain, automationAllowed: true } })) } };
      const submitProject = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: any) => ({ id: "full-conveyor", projectRunId: ownership.projectRunId, projectRunSlot: ownership.slot, status: "ADMISSION_PENDING" }));
      const service = serviceWith(prisma, {}, undefined, undefined, { submitProject });
      Object.assign(service, { adapterResolver: { resolveConveyorRoute: vi.fn(async () => route(opts.routeKind ?? "EXISTING_CREDENTIAL", candidate)) } });
      const approved = { domain: ready.domain, adapterVersionId: "full-version", targetLinkId: "target-1", maxRegistrationSubmissions: 0 };
      const candidateStart = { siteId: ready.id, candidateId: "candidate-full", maxCaptchaSolves: 0 };
      return { service, submitProject, ready, approved, candidateStart, createRun: vi.spyOn(service as any, "createProjectRun") };
    }
    const intent = (over: Record<string, unknown> = {}) => ({ id: "intent-elsewhere", operation: "PLACEMENT_WRITE", siteId: "full-site", targetLinkId: "target-copy", status: "DISPATCHED", ...over });
    const refusedBeforeAnything = (h: ReturnType<typeof harness>) => { expect(h.createRun).not.toHaveBeenCalled(); expect(h.submitProject).not.toHaveBeenCalled(); };

    describe("approved adapter (APPROVED_ADAPTER) start", () => {
      it("absent: nothing changes, no capability reaches the conveyor and the proof authority is never read", async () => {
        authorityMock.mockClear();
        const h = harness();
        await h.service.start("project-1", "operator-1", { canary: h.approved } as never);
        expect(h.submitProject.mock.calls[0]![0]).toMatchObject({ executionScope: "FULL_FLOW", maxRegistrationSubmissions: 0 });
        expect(h.submitProject.mock.calls[0]![0]).not.toHaveProperty("loginEmailConfirmation");
        expect(authorityMock).not.toHaveBeenCalled();
      });
      it("valid: one capability on the one bound existing credential reaches the conveyor verbatim; the answer omits the raw credential id", async () => {
        authorityMock.mockClear();
        const h = harness(); const cap = capability();
        const result: any = await h.service.start("project-1", "operator-1", { canary: { ...h.approved, loginEmailConfirmation: cap } } as never);
        expect(h.submitProject).toHaveBeenCalledTimes(1);
        expect(h.submitProject.mock.calls[0]![0]).toMatchObject({ executionScope: "FULL_FLOW", allowedEffects: "LIVE", maxRegistrationSubmissions: 0, loginEmailConfirmation: cap,
          existingAccounts: [expect.objectContaining({ credentialId: CREDENTIAL })], routeFence: expect.objectContaining({ requiredRoute: "KNOWN", accountRouteKind: "EXISTING_CREDENTIAL" }) });
        expect(result.canary.loginEmailConfirmation).toEqual({ schema: cap.schema, siteHost: cap.siteHost, maxConfirmationSubmits: 1, expiresAt: cap.expiresAt });
        expect(JSON.stringify(result.canary)).not.toContain(CREDENTIAL);
        expect(authorityMock).not.toHaveBeenCalled(); // FULL_FLOW has no proof authority; the proof lane's read is untouched
      });
      it("an omitted registration ceiling defaults to 0 when the capability is present", async () => {
        const h = harness(); const { maxRegistrationSubmissions: _m, ...noCeiling } = h.approved;
        await h.service.start("project-1", "operator-1", { canary: { ...noCeiling, loginEmailConfirmation: capability() } } as never);
        expect(h.submitProject.mock.calls[0]![0]).toMatchObject({ maxRegistrationSubmissions: 0 });
      });
      it.each([
        ["another credential", () => capability({ credentialRef: "other-credential" }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:CREDENTIAL_MISMATCH"],
        ["another host", () => capability({ siteHost: "other.example" }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:SITE_HOST_MISMATCH"],
        ["an expired capability", () => capability({ expiresAt: new Date(Date.now() - 1_000).toISOString() }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXPIRED"],
        ["two allowed submits", () => capability({ maxConfirmationSubmits: 2 }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED"],
        ["a malformed object (extra key)", () => ({ ...capability(), extra: true }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED"],
        ["a malformed value (not an object)", () => "yes", {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED"],
        ["a registration ceiling of 1", () => capability(), { maxRegistrationSubmissions: 1 }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:REGISTRATION_ROUTE"],
        ["a registration route", () => capability(), { routeKind: "FRESH_REGISTRATION" }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXISTING_CREDENTIAL_ROUTE_REQUIRED"],
        ["an accountless route", () => capability(), { routeKind: "ACCOUNTLESS" }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXISTING_CREDENTIAL_ROUTE_REQUIRED"],
        ["no bound confirmed account", () => capability(), { confirmed: false }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:ACCOUNT_NOT_BOUND"],
      ])("refuses %s before anything is created", async (_label, cap, over: any, reason) => {
        const h = harness({ routeKind: over.routeKind, confirmed: over.confirmed });
        const canary = { ...h.approved, ...(over.maxRegistrationSubmissions === undefined ? {} : { maxRegistrationSubmissions: over.maxRegistrationSubmissions }), loginEmailConfirmation: cap() };
        await expect(h.service.start("project-1", "operator-1", { canary } as never)).rejects.toThrow(reason);
        refusedBeforeAnything(h);
      });
    });

    describe("candidate canary start (DTO path)", () => {
      it("absent: no capability reaches the conveyor", async () => {
        const h = harness({ candidate: true });
        await h.service.startCandidateCanary("project-1", "operator-1", h.candidateStart);
        expect(h.submitProject.mock.calls[0]![0]).toMatchObject({ executionScope: "FULL_FLOW", maxRegistrationSubmissions: 0 });
        expect(h.submitProject.mock.calls[0]![0]).not.toHaveProperty("loginEmailConfirmation");
      });
      it("valid: the DTO carries one capability for the one bound existing credential to the conveyor; the answer omits the raw credential id", async () => {
        authorityMock.mockClear();
        const h = harness({ candidate: true }); const cap = capability();
        const result: any = await h.service.startCandidateCanary("project-1", "operator-1", { ...h.candidateStart, loginEmailConfirmation: cap });
        expect(h.submitProject).toHaveBeenCalledTimes(1);
        expect(h.submitProject.mock.calls[0]![0]).toMatchObject({ executionScope: "FULL_FLOW", allowedEffects: "LIVE", maxRegistrationSubmissions: 0, loginEmailConfirmation: cap,
          existingAccounts: [expect.objectContaining({ credentialId: CREDENTIAL })], routeFence: expect.objectContaining({ requiredRoute: "UNKNOWN", candidateId: "candidate-full" }) });
        expect(result.canary).toMatchObject({ authorityKind: "CANDIDATE_DRAFT", loginEmailConfirmation: { schema: cap.schema, siteHost: cap.siteHost, maxConfirmationSubmits: 1, expiresAt: cap.expiresAt } });
        expect(JSON.stringify(result.canary)).not.toContain(CREDENTIAL);
        expect(authorityMock).not.toHaveBeenCalled();
      });
      it.each([
        ["another credential", () => capability({ credentialRef: "other-credential" }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:CREDENTIAL_MISMATCH"],
        ["another host", () => capability({ siteHost: "other.example" }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:SITE_HOST_MISMATCH"],
        ["an expired capability", () => capability({ expiresAt: new Date(Date.now() - 1_000).toISOString() }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXPIRED"],
        ["two allowed submits", () => capability({ maxConfirmationSubmits: 2 }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED"],
        ["a malformed object (extra key)", () => ({ ...capability(), extra: true }), {}, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:MALFORMED"],
        ["a registration route", () => capability(), { routeKind: "FRESH_REGISTRATION" }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:EXISTING_CREDENTIAL_ROUTE_REQUIRED"],
        ["no bound confirmed account", () => capability(), { confirmed: false }, "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID:ACCOUNT_NOT_BOUND"],
      ])("refuses %s before anything is created", async (_label, cap, over: any, reason) => {
        const h = harness({ candidate: true, routeKind: over.routeKind, confirmed: over.confirmed });
        await expect(h.service.startCandidateCanary("project-1", "operator-1", { ...h.candidateStart, loginEmailConfirmation: cap() })).rejects.toThrow(reason);
        refusedBeforeAnything(h);
      });
      it("still refuses an unknown DTO field", async () => {
        const h = harness({ candidate: true });
        await expect(h.service.startCandidateCanary("project-1", "operator-1", { ...h.candidateStart, loginEmailConfirmationX: capability() } as never)).rejects.toThrow("Unsupported candidate canary fields: loginEmailConfirmationX");
        refusedBeforeAnything(h);
      });
    });

    // Trace (read-only DB facts of the pilot site once the pilot credential is confirmed): the pilot credential plus two
    // `allocated` and one `invalid` sibling. Sibling credentials that are not confirmed never count for the account capability,
    // so the start is admitted; the claim's "exactly one cleanLoginPassed account" rule is per run (a fresh run has none yet).
    describe("pilot site shape: confirmed pilot credential beside allocated and invalid siblings", () => {
      const sibling = (over: Record<string, unknown>) => ({ id: "sibling", status: "allocated", confirmedAt: null, firstSubmittedAt: null, sourceLane: "VNEXT", secretRef: "sibling-secret",
        writerId: "platform-fulfillment-registration-resource", mutationIntentId: null, runId: "old-run", intentId: "old-intent", registrationPlanHash: "p", registrationBindingHash: "b",
        registrationOwnerIdentity: "o", registrationLeaseId: "lease", registrationReceiptId: "receipt", emailAccountId: "other-mailbox", emailAccount: { status: "reserved", secretRef: "other-secret" }, ...over });
      const invalid = sibling({ id: "invalid-1", status: "invalid" });
      it.each([
        ["VNEXT allocations that were never submitted", [sibling({ id: "alloc-1" }), sibling({ id: "alloc-2" }), invalid]],
        ["VNEXT allocations with a recorded first submit (unresolved registrations)", [sibling({ id: "alloc-1", firstSubmittedAt: new Date("2026-10-01"), mutationIntentId: "m1" }),
          sibling({ id: "alloc-2", firstSubmittedAt: new Date("2026-10-02"), mutationIntentId: "m2" }), invalid]],
        ["empty legacy allocations", [sibling({ id: "alloc-1", sourceLane: "LEGACY", runId: null, intentId: "", registrationPlanHash: null, registrationBindingHash: null, registrationOwnerIdentity: null,
          registrationLeaseId: null, registrationReceiptId: null }), invalid]],
      ])("admits the approved and the candidate start over %s", async (_label, siblings) => {
        for (const candidate of [false, true]) {
          const h = harness({ candidate, provisioned: true, siblings: (siblings as any[]).map((row) => row.intentId === "" ? { ...row, intentId: null } : row) });
          await (candidate ? h.service.startCandidateCanary("project-1", "operator-1", h.candidateStart) : h.service.start("project-1", "operator-1", { canary: h.approved } as never));
          expect(h.submitProject.mock.calls[0]![0]).toMatchObject({ existingAccounts: [expect.objectContaining({ credentialId: CREDENTIAL })], maxRegistrationSubmissions: 0 });
        }
      });
    });

    // F1: refuse a doomed run at canary admission (before any run or login), not only at the placement-write admission.
    describe("F1: unresolved placement write at canary admission", () => {
      const start = async (h: ReturnType<typeof harness>, candidate: boolean) => candidate
        ? h.service.startCandidateCanary("project-1", "operator-1", h.candidateStart) : h.service.start("project-1", "operator-1", { canary: h.approved } as never);
      describe.each([[false], [true]])("candidate=%s", (candidate) => {
        const prefix = candidate ? "CANDIDATE_CANARY_NOT_ADMITTED" : "CANARY_DOMAIN_NOT_ADMITTED";
        it.each([
          ["the same target row", "target-1", "PREPARED"],
          ["another target row with the same URL", "target-copy", "DISPATCHED"],
          ["another target row with the same URL", "target-copy", "RECONCILIATION_REQUIRED"],
        ])("refuses while another run holds an unresolved write on %s (%s) and creates nothing", async (_label, targetLinkId, status) => {
          const h = harness({ candidate, intents: [intent({ targetLinkId, status })] });
          await expect(start(h, candidate)).rejects.toThrow(`${prefix}:UNRESOLVED_PLACEMENT_WRITE_PRESENT`);
          refusedBeforeAnything(h);
        });
        it.each([
          ["a SETTLED write", intent({ status: "SETTLED" })],
          ["a CANCELLED write", intent({ status: "CANCELLED" })],
          ["an unresolved write on another site", intent({ siteId: "another-site" })],
          ["an unresolved write for another URL on this site", intent({ targetLinkId: "target-diff" })],
          ["another operation", intent({ operation: "LOGIN_SUBMIT" })],
        ])("admits over %s", async (_label, row) => {
          const h = harness({ candidate, intents: [row] });
          await expect(start(h, candidate)).resolves.toMatchObject({ conveyorsCreated: 1 });
          expect(h.submitProject).toHaveBeenCalledTimes(1);
        });
      });
      it("never reads it for an EXISTING_ACCOUNT_LOGIN_PROOF start (zero placements)", async () => {
        const h = loginProofStartHarness();
        const findFirst = vi.fn(async () => ({ id: "intent-elsewhere" }));
        (h.service as any).prisma.placementMutationIntent = { findFirst };
        await expect(h.service.start("project-1", "operator-1", { canary: h.canary } as never)).resolves.toMatchObject({ conveyorsCreated: 1 });
        expect(findFirst).not.toHaveBeenCalled();
      });
    });

    // C7: the identifier kind of the bound account comes from the site's own fresh login-form evidence.
    describe("login identifier from the site's login-form evidence (C7)", () => {
      const formEvidence = (role: string, over: Record<string, unknown> = {}) => ({ targetUrl: "https://full-site.example/welcome", evidenceHash: "synthetic-form-evidence", kind: "LOGIN_FORM_ENTRYPOINT",
        role, extractionVersion: "login-proof-observed-form/v1", observedAt: new Date(Date.now() - 3_600_000), ...over });
      const identifierOf = async (h: ReturnType<typeof harness>, candidate: boolean) => {
        if (candidate) await h.service.startCandidateCanary("project-1", "operator-1", h.candidateStart);
        else await h.service.start("project-1", "operator-1", { canary: h.approved } as never);
        return (h.submitProject.mock.calls[0]![0] as any).existingAccounts[0];
      };
      it.each([[false], [true]])("fresh USERNAME evidence on a registration-provisioned confirmed credential reaches the conveyor as USERNAME (candidate=%s)", async (candidate) => {
        const h = harness({ candidate, provisioned: true, evidence: formEvidence("login-form-identifier:USERNAME") });
        expect(await identifierOf(h, candidate)).toMatchObject({ credentialId: CREDENTIAL, loginIdentifierRef: "USERNAME", loginEntrypoint: "https://full-site.example/welcome" });
      });
      it.each([
        ["no form evidence (today's row)", { provisioned: true }],
        ["EMAIL-kind evidence", { provisioned: true, evidence: formEvidence("login-form-identifier:EMAIL") }],
      ])("%s keeps EMAIL, as before", async (_label, opts) => {
        const h = harness(opts as never);
        expect(await identifierOf(h, false)).toMatchObject({ credentialId: CREDENTIAL, loginIdentifierRef: "EMAIL" });
      });
      // F2: a USERNAME statement that cannot be used is refused before anything is created, never turned into EMAIL.
      it.each([
        ["expired USERNAME evidence", { provisioned: true, evidence: formEvidence("login-form-identifier:USERNAME", { observedAt: new Date(Date.now() - 25 * 3_600_000) }) }, "LOGIN_IDENTIFIER_EVIDENCE_STALE"],
        ["USERNAME evidence on a credential that is not registration-provisioned", { evidence: formEvidence("login-form-identifier:USERNAME") }, "LOGIN_IDENTIFIER_UNAVAILABLE"],
      ])("%s refuses the FULL_FLOW start with a typed 400 (%s) and creates nothing", async (_label, opts, reason) => {
        const approved = harness(opts as never);
        await expect(approved.service.start("project-1", "operator-1", { canary: approved.approved } as never)).rejects.toThrow(`CANARY_DOMAIN_NOT_ADMITTED:${reason}`);
        refusedBeforeAnything(approved);
        const candidate = harness({ ...opts, candidate: true } as never);
        await expect(candidate.service.startCandidateCanary("project-1", "operator-1", candidate.candidateStart)).rejects.toThrow(`CANDIDATE_CANARY_NOT_ADMITTED:${reason}`);
        refusedBeforeAnything(candidate);
      });
    });

    // Q3 (owner-delegated, ruled R1 exception in the stricter direction): EVERY canary admission caps the conveyor at ONE
    // attempt on the domain (served projects.service.ts: maxTotalAttemptsPerDomain: 1), so the automatic transient-retry
    // successor can never exist. The ordinary project branch is untouched: it passes no such key.
    describe("Q3: maxTotalAttemptsPerDomain 1 on every canary path, none on the ordinary path", () => {
      const submitted = (h: { submitProject: { mock: { calls: unknown[][] } } }) => h.submitProject.mock.calls[0]![0] as Record<string, unknown>;

      it("an APPROVED_ADAPTER (FULL_FLOW) canary start hands submitProject maxTotalAttemptsPerDomain 1", async () => {
        const h = harness();
        await h.service.start("project-1", "operator-1", { canary: h.approved } as never);
        expect(h.submitProject).toHaveBeenCalledTimes(1);
        expect(submitted(h)).toMatchObject({ executionScope: "FULL_FLOW", maxTotalAttemptsPerDomain: 1 });
      });

      it("an EXISTING_ACCOUNT_LOGIN_PROOF canary start hands submitProject maxTotalAttemptsPerDomain 1", async () => {
        const h = loginProofStartHarness();
        await h.service.start("project-1", "operator-1", { canary: h.canary } as never);
        expect(h.submitProject).toHaveBeenCalledTimes(1);
        expect(submitted(h)).toMatchObject({ executionScope: "ACCOUNT_PROOF", maxRegistrationSubmissions: 0, maxCaptchaSolves: 0, maxTotalAttemptsPerDomain: 1 });
      });

      it("a candidate canary on an existing-credential route (the other FULL_FLOW canary kind) hands submitProject maxTotalAttemptsPerDomain 1", async () => {
        const h = harness({ candidate: true });
        await h.service.startCandidateCanary("project-1", "operator-1", h.candidateStart);
        expect(h.submitProject).toHaveBeenCalledTimes(1);
        expect(submitted(h)).toMatchObject({ executionScope: "FULL_FLOW", maxTotalAttemptsPerDomain: 1 });
      });

      it("an ordinary project start (no canary) passes no maxTotalAttemptsPerDomain key at all", async () => {
        const h = harness();
        // The ordinary branch prices its own CAPTCHA allowance (maxCaptchaSolves 1), so the provider cost forecast needs a configured, prepaid provider.
        Object.assign(h.service, { config: { get: vi.fn((key: string) => ({
          VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_TYPED_API_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
          CAPTCHA_PROVIDER: "rucaptcha", RUCAPTCHA_API_KEY: "configured", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.01", VERIFLOW_BUILD_SHA: "d".repeat(40),
        })[key]) } });
        const result: any = await h.service.start("project-1", "operator-1");
        expect(result.rejected).toEqual([]);
        expect(result.conveyorsCreated).toBe(1);
        expect(h.submitProject).toHaveBeenCalledTimes(1);
        // Not `undefined`, not `null`, not `1`: the key is absent, so main's policy and intent hash are byte-identical.
        expect(submitted(h)).not.toHaveProperty("maxTotalAttemptsPerDomain");
        expect(submitted(h)).not.toEqual(expect.objectContaining({ maxTotalAttemptsPerDomain: expect.anything() }));
        expect(submitted(h)).toMatchObject({ executionScope: "FULL_FLOW", maxCaptchaSolves: 1 });
      });
    });
  });

  it("start independently refuses a selected pool entry whose use-time proof capability is no longer existing", async () => {
    const h=loginProofStartHarness();
    h.evaluation.mockImplementation(async (...args:any[])=>{const e=await h.originalEvaluate(...args);e.accountCapabilities.set(h.ready.id,{state:"fresh"});return e;});
    await expect(h.service.start("project-1","operator-1",{canary:h.canary} as never)).rejects.toThrow("LOGIN_PROOF_ACCOUNT_NOT_BOUND");
    expect(h.submitProject).not.toHaveBeenCalled();
  });
  it("start refuses a proof route that would register a fresh identity at its specific route fence", async () => {
    const h=loginProofStartHarness("FRESH_REGISTRATION");
    await expect(h.service.start("project-1", "operator-1", { canary: h.canary } as never)).rejects.toThrow("LOGIN_PROOF_EXISTING_CREDENTIAL_ROUTE_REQUIRED");
    expect(h.submitProject).not.toHaveBeenCalled();
  });

  it.each(["queued", "paused", "stopped"])("defers journey execution admission and respects a concurrent %s lifecycle state", async (status) => {
    const project = schedulableProject();
    const pendingRun = run({ status, executionAdmittedAt: null });
    const tx = lifecycleTx(project, pendingRun);
    const scheduleProjectRun = vi.fn();
    const advance = vi.fn(async () => ({ status: "RESEARCH_QUEUED" }));
    const service = serviceWith(schedulingPrisma(tx, project, pendingRun), {}, undefined, undefined, { scheduleProjectRun });
    Object.assign(service, { journeys: { advance } });

    await service["scheduleProjectRun"](project as never, pendingRun as never, "operator-1", "project.start", null, {
      siteId: "site-1", domain: "site-1.example", targetLinkId: project.targetLinks[0]!.id,
    });

    expect(tx.placementConveyor.updateMany).not.toHaveBeenCalled();
    expect(scheduleProjectRun).not.toHaveBeenCalled();
    if (status === "queued") {
      expect(tx.projectRun.update).toHaveBeenCalledWith({ where: { id: pendingRun.id }, data: { status: "queued" } });
      expect(advance).toHaveBeenCalledWith(expect.objectContaining({ runId: pendingRun.id, actorId: "operator-1" }));
    } else {
      expect(tx.projectRun.update).not.toHaveBeenCalled();
      expect(advance).not.toHaveBeenCalled();
    }
  });

  it("starts a bounded candidate canary through the canonical VNext conveyor", async () => {
    const project = schedulableProject();
    const queuedRun = run({ id: "run-candidate", status: "queued" });
    const tx = lifecycleTx(project, run({ status: "completed" }), vi.fn(async () => queuedRun));
    tx.projectRun.findUnique.mockResolvedValue(queuedRun);
    tx.projectRun.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...queuedRun, ...data }));
    const submitProject = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({
      id: "conveyor-candidate",
      projectRunId: ownership.projectRunId,
      projectRunSlot: ownership.slot,
      status: "ADMISSION_PENDING",
    }));
    const scheduleProjectRun = vi.fn(async () => 1);
    const readySite = { ...site("site-ready"), status: "candidate", publicLinkClass: null };
    const prisma = {
      ...schedulingPrisma(tx, project, queuedRun),
      site: { findMany: vi.fn(async () => [readySite]) },
      vNextAdapterCandidateDraft: {
        findUnique: vi.fn(async () => ({
          id: "candidate-ready",
          siteId: readySite.id,
          status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE,
          site: { id: readySite.id, domain: readySite.domain, automationAllowed: true },
        })),
      },
    };
    const service = serviceWith(prisma, {}, undefined, undefined, { submitProject, scheduleProjectRun });
    Object.assign(service, {
      adapterResolver: {
        resolveConveyorRoute: vi.fn(async () => ({
          route: "UNKNOWN",
          reasonCode: "VNEXT_CANDIDATE_READY",
          adapterEligibilityClass: "PARTIAL",
          executorKind: "BOUNDED_ADAPTIVE_AGENT",
          candidateId: "candidate-ready",
          candidateRef: "adapter-candidate-draft:candidate-ready",
          candidateHash: "sha256:candidate",
          accountRouteKind: "ACCOUNTLESS",
          semanticExecutorKind: "SEMANTIC_BROWSER",
          mailboxRequired: false,
        })),
      },
      config: {
        get: vi.fn((key: string) => ({
          VNEXT_BROWSER_EXECUTION_PREPAID: "true",
          VNEXT_TYPED_API_EXECUTION_PREPAID: "true",
          VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
          CAPTCHA_PROVIDER: "rucaptcha",
          RUCAPTCHA_API_KEY: "configured",
          VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.01",
          VERIFLOW_BUILD_SHA: "d".repeat(40),
        })[key]),
      },
    });

    const result = await service.startCandidateCanary(project.id, "operator-1", {
      siteId: readySite.id,
      candidateId: "candidate-ready",
      maxCaptchaSolves: 5,
    });

    expect(result).toMatchObject({ conveyorsCreated: 1, jobsCreated: 1, run: { id: queuedRun.id, status: "queued" } });
    expect(submitProject).toHaveBeenCalledWith(
      expect.objectContaining({
        domains: [readySite.domain],
        targetLinkId: "target-1",
        executionScope: "FULL_FLOW",
        allowedEffects: "LIVE",
        perDomainAiBudgetUsd: .26,
        globalAiBudgetUsd: .26,
        maxRegistrationSubmissions: 0,
        maxCaptchaSolves: 5,
        routeFence: {
          requiredRoute: "UNKNOWN",
          requiredReasonCode: "VNEXT_CANDIDATE_READY",
          candidateId: "candidate-ready",
          candidateRef: "adapter-candidate-draft:candidate-ready",
          candidateHash: "sha256:candidate",
          executorKind: "BOUNDED_ADAPTIVE_AGENT",
        },
      }),
      `project-run:${queuedRun.id}:slot:0`,
      "operator-1",
      { projectRunId: queuedRun.id, slot: 0 },
      expect.objectContaining({ status: "READY", safeMaximumUsd: .05 }),
    );
    expect(scheduleProjectRun).toHaveBeenCalledWith(queuedRun.id);
    expect(result.canary).toMatchObject({
      authorityKind: "CANDIDATE_DRAFT",
      siteId: readySite.id,
      candidateId: "candidate-ready",
      candidateHash: "sha256:candidate",
      maxPlacementMutations: 1,
      maxBusinessRetries: 0,
    });
  });

  it("pins the one-attempt bound: the ordinary candidate canary hands submitProject maxTotalAttemptsPerDomain 1 (served oracle)", async () => {
    const project = schedulableProject();
    const queuedRun = run({ id: "run-candidate", status: "queued" });
    const tx = lifecycleTx(project, run({ status: "completed" }), vi.fn(async () => queuedRun));
    tx.projectRun.findUnique.mockResolvedValue(queuedRun);
    tx.projectRun.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...queuedRun, ...data }));
    const submitProject = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({
      id: "conveyor-candidate",
      projectRunId: ownership.projectRunId,
      projectRunSlot: ownership.slot,
      status: "ADMISSION_PENDING",
    }));
    const scheduleProjectRun = vi.fn(async () => 1);
    const readySite = { ...site("site-ready"), status: "candidate", publicLinkClass: null };
    const prisma = {
      ...schedulingPrisma(tx, project, queuedRun),
      site: { findMany: vi.fn(async () => [readySite]) },
      vNextAdapterCandidateDraft: {
        findUnique: vi.fn(async () => ({
          id: "candidate-ready",
          siteId: readySite.id,
          status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE,
          site: { id: readySite.id, domain: readySite.domain, automationAllowed: true },
        })),
      },
    };
    const service = serviceWith(prisma, {}, undefined, undefined, { submitProject, scheduleProjectRun });
    Object.assign(service, {
      adapterResolver: {
        resolveConveyorRoute: vi.fn(async () => ({
          route: "UNKNOWN",
          reasonCode: "VNEXT_CANDIDATE_READY",
          adapterEligibilityClass: "PARTIAL",
          executorKind: "BOUNDED_ADAPTIVE_AGENT",
          candidateId: "candidate-ready",
          candidateRef: "adapter-candidate-draft:candidate-ready",
          candidateHash: "sha256:candidate",
          accountRouteKind: "ACCOUNTLESS",
          semanticExecutorKind: "SEMANTIC_BROWSER",
          mailboxRequired: false,
        })),
      },
      config: {
        get: vi.fn((key: string) => ({
          VNEXT_BROWSER_EXECUTION_PREPAID: "true",
          VNEXT_TYPED_API_EXECUTION_PREPAID: "true",
          VNEXT_MAILBOX_INVENTORY_PREPAID: "true",
          CAPTCHA_PROVIDER: "rucaptcha",
          RUCAPTCHA_API_KEY: "configured",
          VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.01",
          VERIFLOW_BUILD_SHA: "d".repeat(40),
        })[key]),
      },
    });

    const result = await service.startCandidateCanary(project.id, "operator-1", {
      siteId: readySite.id,
      candidateId: "candidate-ready",
      maxCaptchaSolves: 5,
    });

    expect(result).toMatchObject({ conveyorsCreated: 1, jobsCreated: 1, run: { id: queuedRun.id, status: "queued" } });
    // The one-attempt bound is carried BY ADMISSION, not by the build: the canary is authorised for ONE attempt on ONE
    // site, so the conveyor must be capped and the automatic transient-retry successor can never be created.
    expect(submitProject).toHaveBeenCalledTimes(1);
    expect(submitProject).toHaveBeenCalledWith(
      expect.objectContaining({ domains: [readySite.domain], maxRegistrationSubmissions: 0, maxTotalAttemptsPerDomain: 1, maxCaptchaSolves: 5 }),
      `project-run:${queuedRun.id}:slot:0`,
      "operator-1",
      { projectRunId: queuedRun.id, slot: 0 },
      expect.anything(),
    );
  });


  it("lets an exact candidate canary test a fresh route despite unresolved historical credentials", async () => {
    const { service, resolver, readySite } = staleCandidateCanaryService();

    // W2-F5: the independent fresh identity over an unresolved predecessor is explicitly authorized.
    await expect(service.startCandidateCanary("project-1", "operator-1", { siteId: readySite.id, candidateId: "candidate-stale", maxCaptchaSolves: 1, maxRegistrationSubmissions: 1 }))
      .resolves.toMatchObject({ conveyorsCreated: 1, jobsCreated: 1 });
    expect(resolver.resolveConveyorRoute).toHaveBeenCalledWith(expect.objectContaining({ existingAccountReady: false }));
  });

  it("refuses a candidate canary that omits its registration ceiling over unresolved historical credentials", async () => {
    const { service, submitProject } = staleCandidateCanaryService();

    const refusal = await service.startCandidateCanary("project-1", "operator-1", { siteId: "site-stale", candidateId: "candidate-stale", maxCaptchaSolves: 1 })
      .then(() => null, (error: Error) => error);
    expect(refusal).toBeInstanceOf(BadRequestException);
    expect(refusal?.message).toBe("CANDIDATE_CANARY_NOT_ADMITTED:ACCOUNT_PREDECESSOR_UNRESOLVED");
    expect(refusal?.message).not.toMatch(/credential-stale|secret-stale|mailbox-stale|mail-secret|mutation-stale/u);
    expect(submitProject).not.toHaveBeenCalled();
  });

  it("refuses a candidate canary whose explicit zero-registration intent meets a fresh-registration route", async () => {
    const { service, submitProject } = staleCandidateCanaryService();

    await expect(service.startCandidateCanary("project-1", "operator-1", { siteId: "site-stale", candidateId: "candidate-stale", maxCaptchaSolves: 1, maxRegistrationSubmissions: 0 }))
      .rejects.toThrow("CANDIDATE_CANARY_NOT_ADMITTED:REGISTRATION_AUTHORITY_CHANGED");
    expect(submitProject).not.toHaveBeenCalled();
  });

  it.each([2, -1, "1", null])("rejects candidate canary maxRegistrationSubmissions %s", async (value) => {
    const { service, submitProject } = staleCandidateCanaryService();

    await expect(service.startCandidateCanary("project-1", "operator-1", { siteId: "site-stale", candidateId: "candidate-stale", maxCaptchaSolves: 1, maxRegistrationSubmissions: value } as never))
      .rejects.toThrow("maxRegistrationSubmissions must be exactly 0 or 1");
    expect(submitProject).not.toHaveBeenCalled();
  });

  function staleCandidateCanaryService() {
    const project = schedulableProject();
    const queuedRun = run({ id: "run-candidate-stale", status: "queued" });
    const tx = lifecycleTx(project, run({ status: "completed" }), vi.fn(async () => queuedRun));
    tx.projectRun.findUnique.mockResolvedValue(queuedRun);
    tx.projectRun.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...queuedRun, ...data }));
    const submitProject = vi.fn(async (_input: unknown, _key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({
      id: "conveyor-candidate-stale", projectRunId: ownership.projectRunId, projectRunSlot: ownership.slot, status: "ADMISSION_PENDING",
    }));
    const scheduleProjectRun = vi.fn(async () => 1);
    const readySite = {
      ...site("site-stale"),
      status: "candidate",
      publicLinkClass: null,
      accountCredentials: [{
        id: "credential-stale", status: "submitted", confirmedAt: null, firstSubmittedAt: new Date("2026-07-20T00:00:00.000Z"), secretRef: "secret-stale", writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", mutationIntentId: "mutation-stale", runId: "old-run", intentId: "old-fulfillment", registrationPlanHash: "plan", registrationBindingHash: "binding", registrationOwnerIdentity: "owner", registrationLeaseId: "lease", registrationReceiptId: "receipt", emailAccountId: "mailbox-stale", emailAccount: { status: "active", secretRef: "mail-secret" },
      }],
    };
    const prisma = {
      ...schedulingPrisma(tx, project, queuedRun),
      site: { findMany: vi.fn(async () => [readySite]) },
      vNextAdapterCandidateDraft: { findUnique: vi.fn(async () => ({ id: "candidate-stale", siteId: readySite.id, status: VNextAdapterCandidateDraftStatus.CANARY_ELIGIBLE, site: { id: readySite.id, domain: readySite.domain, automationAllowed: true } })) },
    };
    const resolver = { resolveConveyorRoute: vi.fn(async (input) => ({ route: "UNKNOWN", reasonCode: "VNEXT_CANDIDATE_READY", adapterEligibilityClass: "PARTIAL", executorKind: "BOUNDED_ADAPTIVE_AGENT", candidateId: "candidate-stale", candidateRef: "adapter-candidate-draft:candidate-stale", candidateHash: "sha256:candidate", accountRouteKind: input.existingAccountReady ? "EXISTING_ACCOUNT" : "FRESH_REGISTRATION", semanticExecutorKind: "SEMANTIC_BROWSER", mailboxRequired: true })) };
    const service = serviceWith(prisma, {}, undefined, undefined, { submitProject, scheduleProjectRun });
    Object.assign(service, {
      adapterResolver: resolver,
      config: { get: vi.fn((key: string) => ({ VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true", CAPTCHA_PROVIDER: "rucaptcha", RUCAPTCHA_API_KEY: "configured", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: "0.01", VERIFLOW_BUILD_SHA: "d".repeat(40) })[key]) },
    });

    return { service, resolver, readySite, submitProject };
  }

  it("records a new journey domain for research without granting automation permission", async () => {
    const upsert = vi.fn(async () => ({ id: "site-research" }));
    const service = serviceWith({ site: { upsert } });
    const project = schedulableProject();
    await expect(service["assertJourneyDomainAdmitted"](project as never, "new.example"))
      .resolves.toMatchObject({ domain: "new.example", siteId: "site-research" });
    expect(upsert).toHaveBeenCalledWith({ where: { domain: "new.example" },
      create: { domain: "new.example", url: "https://new.example", automationAllowed: false },
      update: {}, select: { id: true },
    });
  });

  it("accepts one canonical journey domain and rejects URLs or paths", () => {
    expect(normalizeProjectJourneyDomain("WWW.Blog-Fixture-A.Example")).toBe("blog-fixture-a.example");
    expect(() => normalizeProjectJourneyDomain("https://blog-fixture-a.example/register")).toThrow("journeyDomain must be one bare domain");
    expect(() => normalizeProjectJourneyDomain("blog-fixture-a.example/register")).toThrow("journeyDomain must be one bare domain");
    expect(() => normalizeProjectJourneyDomain("not a domain")).toThrow("journeyDomain must be one valid domain");
  });

  it("does not mix an exact journey with the retired canary start contract", async () => {
    const service = serviceWith({});
    await expect(service.start("project-1", undefined, {
      ...canaryStart(),
      journeyDomain: "blog-fixture-a.example",
    })).rejects.toThrow("PROJECT_CANARY_AND_JOURNEY_DOMAIN_CONFLICT");
  });

  it("creates the next run after stop and keeps historical jobs detached from it", async () => {
    const project = schedulableProject({ status: "stopped", jobs: [{
      id: "old-job",
      projectRunId: "run-1",
      siteId: "site-1",
      status: "cancelled",
      placement: null,
      site: site("site-1")
    }] });
    const previousRun = run({ id: "run-1", sequence: 1, status: "stopped" });
    const nextRun = run({ id: "run-2", sequence: 2, status: "queued" });
    const createRun = vi.fn(async () => nextRun);
    const tx = lifecycleTx(project, previousRun, createRun);
    tx.projectRun.findUnique.mockResolvedValue(nextRun);
    tx.projectRun.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...nextRun, ...data }));
    const prisma = schedulingPrisma(tx, project, nextRun);
    const service = serviceWith(prisma);

    const result = await service.start(project.id, "user-1", canaryStart());

    expect(createRun).toHaveBeenCalledWith({
      data: expect.objectContaining({
        projectId: project.id,
        sequence: 2,
        status: "queued",
        startedById: "user-1"
      })
    });
    expect(tx.job.create).not.toHaveBeenCalled();
    expect(result.run).toMatchObject({ id: "run-2", status: "queued" });
    expect(tx.project.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "queued" })
    }));
  });

  it("does not create a replacement run when canonical quota evidence leaves readyNow at zero", async () => {
    const project = schedulableProject({ status: "manual_review", jobs: [] });
    const previousRun = run({ id: "run-1", sequence: 1, status: "manual_review" });
    const nextRun = run({ id: "run-2", sequence: 2, status: "queued" });
    const tx = lifecycleTx(project, previousRun, vi.fn(async () => nextRun));
    tx.projectRun.findUnique.mockResolvedValue(nextRun);
    tx.projectRun.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...nextRun, ...data }));
    const prisma = schedulingPrisma(tx, project, nextRun);
    const placementReads = {
      list: vi.fn(async () => [{
        id: "canonical:evidence-1",
        projectId: project.id,
        projectRunId: previousRun.id,
        siteId: "site-1",
        status: "succeeded",
        publicLinkClass: "strict_dofollow",
        publicLinkReason: "canonical_evidence:evidence-1",
        publicLinkVerifiedAt: new Date(),
        targetLink: project.targetLinks[0],
        site: site("site-1"),
      }]),
      acceptedCounts: vi.fn(async () => new Map([[project.id, 1]])),
    };
    const service = serviceWith(prisma, {}, undefined, placementReads);

    await expect(service.start(project.id, undefined, canaryStart()))
      .rejects.toThrow("CANARY_DOMAIN_NOT_ADMITTED:project_quota_already_reserved");
    expect(tx.projectRun.create).not.toHaveBeenCalled();
    expect(placementReads.list).toHaveBeenCalledWith(project.id);
  });

  it("starts forum_approval as a planning run and delegates only crowd planning", async () => {
    const project = schedulableProject({ status: "draft", placementWorkflow: "forum_approval" });
    const planningRun = run({ id: "run-forum", status: "planning", executionOwner: "crowd" });
    const createRun = vi.fn(async () => planningRun);
    const tx = lifecycleTx(project, run({ status: "completed" }), createRun);
    const prisma = schedulingPrisma(tx, project, planningRun);
    const planExistingProjectRun = vi.fn(async () => ({
      run: planningRun,
      jobsCreated: 0,
      plansCreated: 1,
      selected: [{ id: "crowd-plan-1" }],
      rejected: [],
      externalWriteCreated: false
    }));
    const service = serviceWith(prisma, {}, { planExistingProjectRun });

    const result = await service.start(project.id, "user-1");

    expect(createRun).toHaveBeenCalledWith({
      data: expect.objectContaining({ status: "planning", startedById: "user-1" })
    });
    expect(planExistingProjectRun).toHaveBeenCalledWith(project.id, planningRun.id, "user-1");
    expect(result).toMatchObject({ jobsCreated: 0, plansCreated: 1 });
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it("rejects start while paused and requires explicit resume", async () => {
    const project = schedulableProject({ status: "paused" });
    const tx = lifecycleTx(project, run({ status: "paused" }));
    const service = serviceWith(schedulingPrisma(tx, project, run({ status: "paused" })));

    await expect(service.start(project.id, undefined, canaryStart())).rejects.toThrow(BadRequestException);
    expect(tx.projectRun.create).not.toHaveBeenCalled();
  });

  it("rejects a replacement run while prior execution still owns mutation authority", async () => {
    const project = schedulableProject({ status: "manual_review" });
    const priorRun = run({ status: "manual_review" });
    const tx = lifecycleTx(project, priorRun);
    tx.placementConveyorAttempt.findFirst.mockResolvedValue({ id: "attempt-running" });
    const service = serviceWith(schedulingPrisma(tx, project, priorRun));

    await expect(service.start(project.id, undefined, canaryStart())).rejects.toThrow("PROJECT_EXECUTION_RECONCILIATION_PENDING");
    expect(tx.projectRun.create).not.toHaveBeenCalled();

    tx.placementConveyorAttempt.findFirst.mockResolvedValue(null);
    tx.placementMutationIntent.findFirst.mockResolvedValue({ id: "intent-quarantined" });
    await expect(service.start(project.id, undefined, canaryStart())).rejects.toThrow("PROJECT_EXECUTION_RECONCILIATION_PENDING");
    expect(tx.projectRun.create).not.toHaveBeenCalled();
  });

  it("does not let a late scheduler finalization overwrite a concurrently stopped run", async () => {
    const project = schedulableProject({ status: "draft" });
    const queuedRun = run({ status: "queued" });
    const stoppedRun = run({ status: "stopped", stoppedAt: new Date("2026-07-21T00:01:00.000Z") });
    const tx = lifecycleTx(project, queuedRun);
    tx.projectRun.findFirst.mockResolvedValue(null);
    tx.projectRun.create.mockResolvedValue(queuedRun);
    tx.projectRun.findUnique.mockResolvedValue(stoppedRun);
    const prisma = schedulingPrisma(tx, project, queuedRun);
    const service = serviceWith(prisma);

    const result = await service.start(project.id, undefined, canaryStart());

    expect(result.run).toMatchObject({ id: queuedRun.id, status: "stopped" });
    expect(tx.project.update).toHaveBeenCalledTimes(1);
    expect(tx.project.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "queued" })
    }));
  });

  it("baselines failed admitted scheduling before late terminal reconciliation", async () => {
    const project = schedulableProject({ status: "running" });
    const activeRun = run({ status: "running", executionOwner: "vnext" });
    const tx = lifecycleTx(project, activeRun);
    const service = serviceWith({
      $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
    });

    await (service as unknown as {
      failProjectRunScheduling: (run: typeof activeRun, userId: string | undefined, error: unknown) => Promise<void>;
    }).failProjectRunScheduling(activeRun, "operator-1", new Error("delivery failed"));

    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: activeRun.id },
      data: { status: "manual_review", executionReconciledAt: expect.any(Date) },
    });
  });

  it("pauses the current run without cancelling or modifying in-flight jobs", async () => {
    const project = schedulableProject({ status: "running" });
    const activeRun = run({ status: "running" });
    const tx = lifecycleTx(project, activeRun);
    tx.placementConveyor.findMany.mockResolvedValue([{ id: "conveyor-1", status: "RUNNING", _count: { attempts: 1 } }]);
    const prisma = { $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)) };
    const service = serviceWith(prisma);

    await service.pause(project.id, "user-1");

    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: activeRun.id },
      data: { status: "paused", pausedAt: expect.any(Date) }
    });
    expect(tx.job.findMany).not.toHaveBeenCalled();
    expect(tx.job.updateMany).not.toHaveBeenCalled();
    expect(tx.placementConveyor.update).toHaveBeenCalledWith({
      where: { id: "conveyor-1" },
      data: { status: "STOP_REQUESTED", stopRequestedAt: expect.any(Date) },
    });
  });

  it("pauses a forum planning run without creating or cancelling Jobs", async () => {
    const project = schedulableProject({ status: "planning", placementWorkflow: "forum_approval" });
    const activeRun = run({ status: "planning", executionOwner: "crowd" });
    const tx = lifecycleTx(project, activeRun);
    const service = serviceWith({ $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)) });

    await service.pause(project.id, "user-1");

    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: activeRun.id },
      data: { status: "paused", pausedAt: expect.any(Date) }
    });
    expect(tx.job.updateMany).not.toHaveBeenCalled();
  });

  it("resumes the same paused run and does not create a replacement run", async () => {
    const activeJob = {
      id: "job-1",
      projectRunId: "run-1",
      siteId: "site-1",
      status: "queued",
      placement: null,
      site: site("site-1")
    };
    const project = schedulableProject({ status: "paused", jobs: [activeJob] });
    const pausedRun = run({ status: "paused" });
    const resumedRun = run({ status: "queued" });
    const tx = lifecycleTx(project, pausedRun);
    tx.projectRun.update.mockResolvedValue(resumedRun);
    tx.projectRun.findUnique.mockResolvedValue(resumedRun);
    tx.placementConveyor.findMany.mockResolvedValue([{ id: "conveyor-1", policy: readyCostPolicy(), _count: { attempts: 1 } }]);
    const prisma = schedulingPrisma(tx, project, resumedRun);
    const service = serviceWith(prisma);

    const result = await service.resume(project.id, "user-1");

    expect(tx.projectRun.create).not.toHaveBeenCalled();
    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: pausedRun.id },
      data: { status: "queued", pausedAt: null }
    });
    expect(result.run).toMatchObject({ id: pausedRun.id, status: "queued" });
    expect(result.jobsCreated).toBe(0);
    expect(result.conveyorsCreated).toBe(0);
    expect(tx.placementConveyor.update).toHaveBeenCalledWith({
      where: { id: "conveyor-1" },
      data: { status: "RUNNING", stopRequestedAt: null, finishedAt: null },
    });
  });

  it("does not resume an older VNext conveyor without its immutable provider-cost quote", async () => {
    const project = schedulableProject({ status: "paused" });
    const pausedRun = run({ status: "paused" });
    const tx = lifecycleTx(project, pausedRun);
    tx.placementConveyor.findMany.mockResolvedValue([{ id: "conveyor-1", policy: {}, _count: { attempts: 1 } }]);
    const service = serviceWith(schedulingPrisma(tx, project, pausedRun));

    await expect(service.resume(project.id, "user-1")).rejects.toThrow("PROJECT_RESUME_COST_QUOTE_REQUIRED");
    expect(tx.placementConveyor.update).not.toHaveBeenCalled();
  });

  it("resumes a forum run back to awaiting_approval when a draft is waiting", async () => {
    const project = schedulableProject({ status: "paused", placementWorkflow: "forum_approval" });
    const pausedRun = run({ status: "paused", executionOwner: "crowd" });
    const awaitingRun = run({ status: "awaiting_approval", executionOwner: "crowd" });
    const tx = lifecycleTx(project, pausedRun);
    tx.crowdPlacementPlan.count.mockResolvedValue(1);
    tx.projectRun.update.mockResolvedValue(awaitingRun);
    const prisma = schedulingPrisma(tx, project, awaitingRun);
    const service = serviceWith(prisma);

    const result = await service.resume(project.id, "user-1");

    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: pausedRun.id },
      data: { status: "awaiting_approval", pausedAt: null }
    });
    expect(result).toMatchObject({ jobsCreated: 0, plansCreated: 1, run: { status: "awaiting_approval" } });
    expect(tx.job.create).not.toHaveBeenCalled();
  });

  it("resumes an admitted forum run through its existing VNext conveyors", async () => {
    const project = schedulableProject({ status: "paused", placementWorkflow: "forum_approval" });
    const pausedRun = run({ status: "paused", executionOwner: "vnext" });
    const resumedRun = run({ status: "queued", executionOwner: "vnext" });
    const tx = lifecycleTx(project, pausedRun);
    tx.projectRun.update.mockResolvedValue(resumedRun);
    tx.placementConveyor.findMany.mockResolvedValue([{ id: "conveyor-1", policy: readyCostPolicy(), _count: { attempts: 1 } }]);
    const scheduleProjectRun = vi.fn(async () => 1);
    const service = serviceWith(schedulingPrisma(tx, project, resumedRun), {}, undefined, undefined, { scheduleProjectRun });

    const result = await service.resume(project.id, "user-1");

    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: pausedRun.id },
      data: { status: "queued", pausedAt: null }
    });
    expect(scheduleProjectRun).toHaveBeenCalledWith(pausedRun.id);
    expect(result).toMatchObject({ jobsCreated: 1, conveyorsCreated: 0, run: { status: "queued", executionOwner: "vnext" } });
  });

  it("resumes an admitted forum run without a separate runtime-readiness gate", async () => {
    const project = schedulableProject({ status: "paused", placementWorkflow: "forum_approval" });
    const pausedRun = run({ status: "paused", executionOwner: "vnext" });
    const tx = lifecycleTx(project, pausedRun);
    const prisma = schedulingPrisma(tx, project, pausedRun);
    const service = serviceWith(prisma);

    await expect(service.resume(project.id, "user-1")).resolves.toMatchObject({
      run: { id: pausedRun.id, status: "queued" },
    });
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it("stops only current-run jobs, releases their leases and marks the run stopped", async () => {
    const project = schedulableProject({ status: "running" });
    const activeRun = run({ id: "run-2", sequence: 2, status: "running" });
    const tx = lifecycleTx(project, activeRun);
    tx.job.findMany.mockResolvedValue([
      { id: "current-queued", emailAccountId: "email-1" },
      { id: "current-running", emailAccountId: null }
    ]);
    tx.placementConveyor.findMany.mockResolvedValue([{ id: "conveyor-1", status: "RUNNING", _count: { attempts: 0 } }]);
    const releaseManyJobLeasesTx = vi.fn(async () => ({ count: 2 }));
    const prisma = { $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)) };
    const service = serviceWith(prisma, { releaseManyJobLeasesTx });

    await service.stop(project.id, "user-1");

    expect(tx.job.findMany).toHaveBeenCalledWith({
      where: {
        projectRunId: activeRun.id,
        status: { in: ["queued", "running", "retrying"] }
      },
      select: { id: true, emailAccountId: true }
    });
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["current-queued", "current-running"] } },
      data: {
        status: "cancelled",
        finalReason: "Project run stopped",
        finishedAt: expect.any(Date),
        writerId: "legacy-project-service",
        sourceLane: "INCUMBENT"
      }
    });
    expect(releaseManyJobLeasesTx).toHaveBeenCalledWith(
      tx,
      ["current-queued", "current-running"],
      "project_run_stopped"
    );
    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: activeRun.id },
      data: { status: "stopped", stoppedAt: expect.any(Date) }
    });
    expect(tx.placementConveyor.update).toHaveBeenCalledWith({
      where: { id: "conveyor-1" },
      data: { status: "STOPPED", stopRequestedAt: expect.any(Date) },
    });
  });

  it("stops the exact forum run and delegates approval/outbox cancellation", async () => {
    const project = schedulableProject({ status: "awaiting_approval", placementWorkflow: "forum_approval" });
    const activeRun = run({ id: "run-forum", status: "awaiting_approval", executionOwner: "crowd" });
    const tx = lifecycleTx(project, activeRun);
    const stopProjectRun = vi.fn(async () => ({ plans: 1, approvals: 1, outbox: 1 }));
    const service = serviceWith(
      { $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)) },
      {},
      { stopProjectRun }
    );

    await service.stop(project.id, "user-1");

    expect(stopProjectRun).toHaveBeenCalledWith(project.id, activeRun.id, "project_run_stopped");
    expect(tx.job.updateMany).not.toHaveBeenCalled();
  });

  it("returns runs, their decisions and run jobs from project details", async () => {
    const findUnique = vi.fn(async () => ({ id: "project-1", runs: [] }));
    const service = serviceWith({ project: { findUnique } });

    await service.get("project-1");

    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({
      include: expect.objectContaining({
        runs: expect.objectContaining({
          include: expect.objectContaining({
            selectionDecisions: expect.any(Object),
            jobs: expect.any(Object)
          })
        })
      })
    }));
  });

  it("returns journey domains with one batched site lookup", async () => {
    const sites = vi.fn(async () => [{ id: "site-1", domain: "research.example" }]);
    const service = serviceWith({
      project: { findUnique: vi.fn(async () => ({ id: "project-1", runs: [] })) },
      domainJourney: { findMany: vi.fn(async () => [
        { id: "journey-1", siteId: "site-1" },
        { id: "journey-2", siteId: "site-1" },
        { id: "journey-3", siteId: "deleted-site" },
      ]) },
      site: { findMany: sites },
    });

    const result = await service.get("project-1");
    expect(sites).toHaveBeenCalledTimes(1);
    expect(sites).toHaveBeenCalledWith({ where: { id: { in: ["site-1", "deleted-site"] } }, select: { id: true, domain: true } });
    expect(result.domainJourneys.map(({ domain }) => domain)).toEqual(["research.example", "research.example", null]);
  });

  it("shows VNext run success only when exact evidence satisfies project policy", async () => {
    const findUnique = vi.fn(async () => ({
      id: "project-1",
      placementPolicy: "strict_only",
      runs: [{
        id: "run-1",
        executionOwner: "vnext",
        placementConveyors: [{
          status: "COMPLETED",
          attempts: [{ inputIndex: 0, attemptNumber: 1, status: "TERMINAL", outcome: "VERIFIED_PUBLIC", verifiedPublic: true }],
        }],
        jobs: [{
          status: "succeeded",
          placement: {
            status: "succeeded",
            publicLinkClass: "public_nofollow",
            publicLinkReason: "canonical_evidence:evidence-1",
            publicLinkVerifiedAt: new Date(),
          },
        }],
      }],
    }));
    const service = serviceWith({ project: { findUnique } });

    const result = await service.get("project-1");

    expect(result.runs[0]?.execution).toMatchObject({ total: 1, succeeded: 0, blocked: 1, terminal: 1 });
  });

  it("shows canonical VNext success without a compatibility Job or Placement", async () => {
    const findUnique = vi.fn(async () => ({
      id: "project-1",
      placementPolicy: "strict_only",
      runs: [{
        id: "run-1",
        executionOwner: "vnext",
        placementConveyors: [{
          status: "COMPLETED",
          attempts: [{ inputIndex: 0, attemptNumber: 1, status: "TERMINAL", outcome: "VERIFIED_PUBLIC", verifiedPublic: true }],
        }],
        jobs: [],
      }],
    }));
    const canonical = {
      projectRunId: "run-1",
      status: "succeeded",
      publicLinkClass: "strict_dofollow",
      publicLinkReason: "canonical_evidence:evidence-1",
      publicLinkVerifiedAt: new Date(),
    };
    const service = serviceWith(
      { project: { findUnique } },
      {},
      undefined,
      { list: vi.fn(async () => [canonical]), acceptedCounts: vi.fn(async () => new Map()) },
    );

    const result = await service.get("project-1");

    expect(result.placements).toEqual([canonical]);
    expect(result.runs[0]?.execution).toMatchObject({ total: 1, succeeded: 1, blocked: 0, terminal: 1 });
  });

  it("reports only policy-accepted exact public placements in the project list", async () => {
    const strict = { ...schedulableProject({ id: "strict", placementPolicy: "strict_only" }), _count: { jobs: 1, errors: 0 } };
    const placementOnly = { ...schedulableProject({ id: "placement-only", placementPolicy: "allow_placement_only" }), _count: { jobs: 1, errors: 0 } };
    const service = serviceWith(
      { project: { findMany: vi.fn(async () => [strict, placementOnly]) } },
      {},
      undefined,
      { acceptedCounts: vi.fn(async () => new Map([["placement-only", 1]])) },
    );

    await expect(service.list()).resolves.toEqual([
      expect.objectContaining({ id: "strict", _count: { jobs: 1, errors: 0, placements: 0 } }),
      expect.objectContaining({ id: "placement-only", _count: { jobs: 1, errors: 0, placements: 1 } }),
    ]);
  });

  it("keeps pause and stop authoritative when an in-flight worker callback finishes", async () => {
    const pausedProjectUpdate = vi.fn();
    const pausedTx = {
      $executeRaw: vi.fn(async () => 1),
      project: {
        findUnique: vi.fn(async () => ({ status: "paused" })),
        update: pausedProjectUpdate
      }
    };
    await expect(reconcileProjectStatusTx(
      pausedTx as never,
      "project-1",
      1,
      ProjectPlacementPolicy.allow_placement_only
    )).resolves.toBe("paused");
    expect(pausedProjectUpdate).not.toHaveBeenCalled();

    const stoppedTx = {
      project: { findUnique: vi.fn(async () => ({ status: "stopped" })) },
      placement: { findMany: vi.fn() }
    };
    await expect(resolveProjectStatusAfterWorkerError(
      stoppedTx as never,
      "project-1",
      1,
      ProjectPlacementPolicy.allow_placement_only,
      "manual_review"
    )).resolves.toBe("stopped");
    expect(stoppedTx.placement.findMany).not.toHaveBeenCalled();
  });

  it("keeps forum planning authoritative when an old direct worker callback finishes", async () => {
    const projectUpdate = vi.fn();
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      project: {
        findUnique: vi.fn(async () => ({ status: "awaiting_approval" })),
        update: projectUpdate
      }
    };

    await expect(reconcileProjectStatusTx(
      tx as never,
      "project-1",
      1,
      ProjectPlacementPolicy.allow_placement_only
    )).resolves.toBe("awaiting_approval");
    expect(projectUpdate).not.toHaveBeenCalled();
  });

  it("completes the exact VNext run from accepted public evidence and stops surplus pending work", async () => {
    const projectUpdate = vi.fn(async () => ({}));
    const runUpdate = vi.fn(async () => ({}));
    const conveyorUpdate = vi.fn(async () => ({}));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({
          id: "run-1", projectId: "project-1", sequence: 1, status: "running", executionOwner: "vnext",
          project: { id: "project-1", status: "running", requiredLinks: 1, placementPolicy: "allow_placement_only" },
          placementConveyors: [{
            id: "conveyor-1", status: "RUNNING",
            attempts: [{ inputIndex: 0, attemptNumber: 1, status: "PENDING", outcome: null }],
          }],
        })),
        findFirst: vi.fn(async () => ({ id: "run-1" })),
        update: runUpdate,
      },
      placement: { findMany: vi.fn(async () => []) },
      placementEvidence: { findMany: vi.fn(async () => [{
        id: "evidence-1",
        placementConveyorAttempts: [{ conveyor: { targetLink: { projectId: "project-1" } } }],
      }]) },
      placementConveyor: { update: conveyorUpdate },
      project: { update: projectUpdate },
    };

    await expect(reconcileVnextProjectRunTx(tx as never, "run-1")).resolves.toBe("completed");
    expect(runUpdate).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: { status: "completed", completedAt: expect.any(Date), executionReconciledAt: expect.any(Date) },
    });
    expect(tx.placement.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ job: { projectRunId: "run-1" } }),
    }));
    expect(projectUpdate).toHaveBeenCalledWith({ where: { id: "project-1" }, data: { status: "completed" } });
    expect(conveyorUpdate).toHaveBeenCalledWith({
      where: { id: "conveyor-1" },
      data: { status: "STOPPED", stopRequestedAt: expect.any(Date) },
    });
  });

  it("does not complete the latest project run when all admitted sites still fall below project quota", async () => {
    const projectUpdate = vi.fn(async () => ({}));
    const runUpdate = vi.fn(async () => ({}));
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({
          id: "run-1", projectId: "project-1", sequence: 1, status: "running", executionOwner: "vnext",
          project: { id: "project-1", status: "running", requiredLinks: 10, placementPolicy: "strict_only" },
          placementConveyors: [{
            id: "conveyor-1", status: "COMPLETED",
            attempts: [{ inputIndex: 0, attemptNumber: 1, status: "TERMINAL", outcome: "VERIFIED_PUBLIC" }],
          }],
        })),
        findFirst: vi.fn(async () => ({ id: "run-1" })),
        update: runUpdate,
      },
      placement: { findMany: vi.fn(async () => []) },
      placementEvidence: { findMany: vi.fn(async () => [{
        id: "evidence-1",
        placementConveyorAttempts: [{ conveyor: { targetLink: { projectId: "project-1" } } }],
      }]) },
      placementConveyor: { update: vi.fn(async () => ({})) },
      project: { update: projectUpdate },
    };

    await expect(reconcileVnextProjectRunTx(tx as never, "run-1")).resolves.toBe("insufficient_sites");
    expect(runUpdate).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: { status: "insufficient_sites", executionReconciledAt: expect.any(Date) },
    });
    expect(projectUpdate).toHaveBeenCalledWith({ where: { id: "project-1" }, data: { status: "insufficient_sites" } });
  });
});

function serviceWith(
  prisma: Record<string, unknown>,
  resourceLeases: Record<string, unknown> = {},
  crowdPlacement?: Record<string, unknown>,
  placementReads: Record<string, unknown> = {
    list: vi.fn(async () => []),
    acceptedCounts: vi.fn(async () => new Map<string, number>()),
  },
  conveyorOverrides: Record<string, unknown> = {},
) {
  if (!prisma.domainJourney) prisma.domainJourney = { findMany: vi.fn(async () => []) };
  return new ProjectsService(
    prisma as never,
    { write: vi.fn(async () => undefined) } as never,
    {} as never,
    {
      getActiveResourceIds: vi.fn(async () => new Set<string>()),
      acquireJobLeasesTx: vi.fn(async () => []),
      releaseManyJobLeasesTx: vi.fn(async () => ({ count: 0 })),
      ...resourceLeases
    } as never,
    crowdPlacement as never,
    {
      submitProject: vi.fn(async (_input: unknown, key: string, _actor: unknown, ownership: { projectRunId: string; slot: number }) => ({
        id: `conveyor-${ownership.slot}`,
        projectRunId: ownership.projectRunId,
        projectRunSlot: ownership.slot,
        status: "ADMISSION_PENDING",
      })),
      scheduleProjectRun: vi.fn(async () => 0),
      ...conveyorOverrides,
    } as never,
    placementReads as never,
    {
      resolveConveyorRoute: vi.fn(async () => ({
        route: "KNOWN",
        reasonCode: "VNEXT_SEMANTIC_ADAPTER_READY",
        adapterEligibilityClass: "EXECUTABLE",
        adapterVersionId: "adapter-version-ready",
        accountRouteKind: "FRESH_REGISTRATION",
        executorKind: "BOUNDED_ADAPTIVE_AGENT",
        semanticExecutorKind: "SEMANTIC_BROWSER",
        mailboxRequired: false,
      })),
    } as never,
    { get: vi.fn((key: string) => ["VNEXT_BROWSER_EXECUTION_PREPAID", "VNEXT_TYPED_API_EXECUTION_PREPAID", "VNEXT_MAILBOX_INVENTORY_PREPAID"].includes(key) ? "true" : key === "VERIFLOW_BUILD_SHA" ? "d".repeat(40) : undefined) } as never,
  );
}

function lifecycleTx(
  project: ReturnType<typeof schedulableProject>,
  currentRun: ReturnType<typeof run>,
  createRun = vi.fn(async () => run())
) {
  return {
    placementPool: { findFirst: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 0 })) },
    $executeRaw: vi.fn(async () => 1),
    project: {
      findUnique: vi.fn(async () => project),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...project, ...data })),
      updateMany: vi.fn(async () => ({ count: 1 }))
    },
    projectRun: {
      findFirst: vi.fn(async (): Promise<ReturnType<typeof run> | null> => currentRun),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => currentRun),
      create: createRun,
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...currentRun, ...data }))
    },
    projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 0 })) },
    placementConveyor: {
      findMany: vi.fn(async (): Promise<Array<{ id: string; status?: string; policy?: unknown; _count: { attempts: number } }>> => []),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    placementConveyorAttempt: {
      findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
      findMany: vi.fn(async () => []),
    },
    placementMutationIntent: { findFirst: vi.fn(async (): Promise<{ id: string } | null> => null) },
    budgetLedgerEntry: { findMany: vi.fn(async () => []) },
    vNextCandidateCanaryAuthority: { findMany: vi.fn(async () => []) },
    crowdPlacementPlan: { count: vi.fn(async () => 0) },
    job: {
      create: vi.fn(),
      findMany: vi.fn(async (): Promise<Array<{ id: string; emailAccountId: string | null }>> => []),
      updateMany: vi.fn(async () => ({ count: 0 }))
    },
    emailAccount: {
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 0 }))
    }
  };
}

function schedulingPrisma(
  tx: ReturnType<typeof lifecycleTx>,
  project: ReturnType<typeof schedulableProject>,
  projectRun: ReturnType<typeof run>
) {
  return {
    $transaction: vi.fn(async (callback: (client: unknown) => Promise<unknown>) => callback(tx)),
    project: {
      findUnique: vi.fn(async () => project),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...project, ...data })),
    },
    projectRun: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => projectRun.executionOwner === "vnext" && projectRun.status === "paused" ? projectRun : null),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...projectRun, ...data }))
    },
    projectRunSelectionDecision: { createMany: vi.fn(async () => ({ count: 0 })) },
    placementConveyor: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    placementConveyorAttempt: { findMany: vi.fn(async () => []) },
    budgetLedgerEntry: { findMany: vi.fn(async () => []) },
    vNextCandidateCanaryAuthority: { findMany: vi.fn(async () => []) },
    // F1: the canary-admission read of unresolved placement writes (none by default).
    placementMutationIntent: { findFirst: vi.fn(async () => null) },
    site: { findMany: vi.fn(async () => [site("site-ready")]) },
    proxyEndpoint: { findMany: vi.fn(async () => []) },
    emailAccount: { findMany: vi.fn(async () => []) },
    crowdPlacementPlan: { count: vi.fn(async () => 1) }
  };
}

function schedulableProject(overrides: Record<string, unknown> = {}) {
  return {
    id: "project-1",
    number: "PROJECT-1",
    targetUrl: "https://target.example/",
    requiredLinks: 1,
    maxBudgetUsd: .26,
    placementPolicy: "allow_placement_only",
    placementWorkflow: "direct",
    priority: 0,
    status: "draft",
    notes: null,
    createdAt: new Date("2026-07-21T00:00:00.000Z"),
    updatedAt: new Date("2026-07-21T00:00:00.000Z"),
    startedAt: null,
    stoppedAt: null,
    targetLinks: [{ id: "target-1", projectId: "project-1", url: "https://target.example/", anchor: null, description: null, linkFormat: "plain_url", createdAt: new Date("2026-07-21T00:00:00.000Z") }],
    stopLists: [],
    jobs: [],
    ...overrides
  };
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: "run-1",
    projectId: "project-1",
    sequence: 1,
    status: "queued",
    executionOwner: "vnext",
    executionAdmittedAt: new Date("2026-07-21T00:00:00.000Z"),
    budgetMaxUsd: .26,
    startedById: null,
    startedAt: new Date("2026-07-21T00:00:00.000Z"),
    pausedAt: null,
    stoppedAt: null,
    completedAt: null,
    createdAt: new Date("2026-07-21T00:00:00.000Z"),
    updatedAt: new Date("2026-07-21T00:00:00.000Z"),
    ...overrides
  };
}

function site(id: string) {
  const domain = `${id}.example`;
  const verifiedAt = new Date("2026-07-20T00:00:00.000Z");
  const sourceJobId = `source-${id}`;
  return {
    id,
    domain,
    url: `https://${domain}/`,
    status: "active",
    notes: null,
    supportsAnchor: true,
    supportsDescription: true,
    requiresEmail: false,
    requiresProxy: false,
    automationAllowed: true,
    permissionSource: "written-permission: lifecycle fixture",
    permissionEvidence: [{ id: `permission-${id}` }],
    accountCredentials: [],
    loginEntrypointEvidence: [],
    humanGateProvenance: [],
    anonymousEnrichments: [],
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified public lifecycle fixture",
    publicLinkVerifiedAt: verifiedAt,
    publicLinkSourceJobId: sourceJobId,
    executorType: "playwright",
    priority: 100,
    disabledUntil: null,
    placements: [],
    scenarios: [{ id: `scenario-${id}`, status: "active", lastSmokeStatus: "succeeded", lastSmokeJobId: sourceJobId, lastSmokeAt: verifiedAt }],
    publicLinkSourceJob: {
      id: sourceJobId,
      siteId: id,
      status: "succeeded",
      selectionReason: `active_scenario:scenario-${id}`,
      placement: {
        jobId: sourceJobId,
        siteId: id,
        placedUrl: `https://${domain}/profile/test`,
        status: "succeeded",
        publicLinkClass: "strict_dofollow",
        publicLinkReason: "verified public lifecycle fixture",
        publicLinkVerifiedAt: verifiedAt,
      },
    },
  };
}

function canaryStart() {
  return { canary: { domain: "site-ready.example", adapterVersionId: "adapter-version-ready", targetLinkId: "target-1" } };
}

function runtimeReady() {
  return {
    apiBrowserExecutionEnabled: true,
    apiRegistrationMutationEnabled: true,
    apiPlacementMutationEnabled: true,
    workerBrowserExecutionEnabled: true,
    workerRegistrationMutationEnabled: true,
    workerPlacementMutationEnabled: true,
    workerFulfillmentConsumerRunning: true,
    workerHeartbeatReady: true,
    ready: true,
    blockers: [],
  };
}

function readyCostPolicy() {
  return {
    perDomainAiBudgetUsd: .26,
    globalAiBudgetUsd: .26,
    providerCostForecast: forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "FRESH_REGISTRATION",
      mailboxRequired: false,
      requiresProxy: false,
      maxCaptchaSolves: 0,
    }, { get: (key: string) => key === "VNEXT_BROWSER_EXECUTION_PREPAID" ? "true" : undefined }),
  };
}
