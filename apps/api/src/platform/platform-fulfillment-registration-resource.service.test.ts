import { describe, expect, it, vi } from "vitest";
import { computeStructuredPageStateHashes, toSafeAccessibleName, type StructuredPageState } from "@veriflow/shared";
import { fulfillmentRegistrationMailOperationId, PlatformFulfillmentRegistrationResourceService, registrationMailboxRequirementCovered, registrationPlanFromCurrentState } from "./platform-fulfillment-registration-resource.service";

describe("fulfillment registration resource lineage", () => {
  it("derives the mail reservation operation as the required deterministic hash", () => {
    const input = {
      fulfillmentRef: "fulfillment_opaque_ref",
      runId: "run-1",
      domain: "fixture.example",
      registrationPlanHash: "a".repeat(64),
    };

    const first = fulfillmentRegistrationMailOperationId(input);

    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(fulfillmentRegistrationMailOperationId(input)).toBe(first);
    expect(fulfillmentRegistrationMailOperationId({ ...input, runId: "run-2" })).not.toBe(first);
  });

  it("allows an ambiguous semantic identifier only when prepaid inventory covers either current form", () => {
    const prepaid = { category: "mailbox", provider: "veriflow-imap", sku: "mailbox-if-required", tariffVersion: "mailbox-prepaid-v1", basis: "explicit_prepaid_inventory_if_required", state: "FREE", minimumUsd: 0, expectedUsd: 0, safeMaximumUsd: 0, blocker: null } as const;
    expect(registrationMailboxRequirementCovered(false, null, prepaid)).toBe(true);
    const requiredPrepaid = { ...prepaid, sku: "mailbox-reservation", basis: "explicit_prepaid_inventory" } as const;
    expect(registrationMailboxRequirementCovered(true, null, prepaid)).toBe(true);
    expect(registrationMailboxRequirementCovered(false, null, requiredPrepaid)).toBe(true);
    expect(registrationMailboxRequirementCovered(true, null, requiredPrepaid)).toBe(true);
    expect(registrationMailboxRequirementCovered(true, false, prepaid)).toBe(false);
    expect(registrationMailboxRequirementCovered(false, false, null)).toBe(true);
  });

  it.each([
    ["candidate fresh registration", "c".repeat(64), true],
    ["known route", null, true],
  ])("persists the exact authority-plan lineage for %s while keeping the current browser plan", async (_route, authorityPlanHash, currentClaim) => {
    const state = registrationMailboxPrefillState();
    const runtimePlan = registrationPlanFromCurrentState(state, "fixture.example");
    const upsert = vi.fn(async (args: any) => ({
      id: "credential-1",
      ...args.create,
      confirmedAt: null,
      firstSubmittedAt: null,
    }));
    const prisma = {
      siteAccountCredential: { upsert, updateMany: vi.fn(async () => ({ count: 1 })) },
      emailAccount: { findUnique: vi.fn(async () => ({ id: "mailbox-1", email: "owner@fixture.example", secretRef: "secret://mailbox-1" })) },
      registrationMailboxLease: { findUnique: vi.fn(async () => ({
        ownerIdentity: "registration-owner-1",
        registrationPlanHash: runtimePlan.planHash,
        emailAccountId: "mailbox-1",
        receipt: { id: "receipt-1" },
      })) },
    } as any;
    const fulfillments = {
      registrationResourceContext: vi.fn(async () => ({
        state,
        domain: "fixture.example",
        fulfillmentRef: "fulfillment-1",
        runId: "run-1",
        cohortId: "cohort-1",
        policyVersion: "policy-1",
        currentStateRef: "state-1",
        replayContract: null,
        candidateReplayContract: currentClaim ? { routes: {} } : null,
        candidateRegistrationPlanHash: authorityPlanHash,
        providerCostForecast: { quotes: [prepaidMailboxQuote()] },
      })),
    } as any;
    const prepare = vi.fn(async () => ({
        allocation: { mailboxId: "mailbox-1", leaseId: "lease-1", receiptId: "receipt-1" },
        binding: { bindingHash: "binding-1" },
      }));
    const preparation = { prepare, prepareForCurrentClaim: prepare } as any;
    const reserve = vi.fn(async () => ({ reservation: { reservationId: "reservation-1" } }));
    const mail = { reserve, reserveForCurrentClaim: reserve } as any;
    const service = new PlatformFulfillmentRegistrationResourceService(prisma, fulfillments, preparation, mail);

    await expect(service.bind({ workRef: "work-1", workerId: "worker-1", pageState: state })).resolves.toMatchObject({
      credential: { credentialId: "credential-1", emailAccountId: "mailbox-1" },
      registrationPlanHash: runtimePlan.planHash,
    });

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({
        registrationPlanHash: runtimePlan.planHash,
        registrationAuthorityPlanHash: authorityPlanHash,
      }),
    }));
    expect(currentClaim ? preparation.prepareForCurrentClaim : preparation.prepare).toHaveBeenCalledOnce();
    expect(currentClaim ? mail.reserveForCurrentClaim : mail.reserve).toHaveBeenCalledOnce();
  });

  // Canary 2026-09-27: the register page's one submit is disabled until the fields are filled. Binding must work on
  // that pending state: the plan names the disabled control, and the credential and mailbox lease are bound to that
  // exact plan hash. Nothing here submits; the submit still needs its own re-observation and admission.
  it("binds a credential and a mailbox lease on a pending-submit registration state", async () => {
    const state = pendingSubmitPrefillState();
    const runtimePlan = registrationPlanFromCurrentState(state, "fixture.example");
    expect(runtimePlan.registrationSurface.submit.name).toBe("submit-control");
    expect(runtimePlan.mutationBoundary).toMatchObject({ maxRegistrationSubmissions: 1, retries: 0, separateApprovalRequired: true });
    const upsert = vi.fn(async (args: any) => ({ id: "credential-1", ...args.create, confirmedAt: null, firstSubmittedAt: null }));
    const prisma = {
      siteAccountCredential: { upsert, updateMany: vi.fn(async () => ({ count: 1 })) },
      emailAccount: { findUnique: vi.fn(async () => ({ id: "mailbox-1", email: "owner@fixture.example", secretRef: "secret://mailbox-1" })) },
      registrationMailboxLease: { findUnique: vi.fn(async () => ({ ownerIdentity: "registration-owner-1", registrationPlanHash: runtimePlan.planHash, emailAccountId: "mailbox-1", receipt: { id: "receipt-1" } })) },
    } as any;
    const fulfillments = {
      registrationResourceContext: vi.fn(async () => ({
        state, domain: "fixture.example", fulfillmentRef: "fulfillment-1", runId: "run-1", cohortId: "cohort-1",
        policyVersion: "policy-1", currentStateRef: "state-1", replayContract: null, candidateReplayContract: { routes: {} },
        candidateRegistrationPlanHash: "c".repeat(64), providerCostForecast: { quotes: [prepaidMailboxQuote()] },
      })),
    } as any;
    const prepare = vi.fn(async (input: any) => {
      expect(input.expectedRegistrationPlanHash).toBe(runtimePlan.planHash);
      return { allocation: { mailboxId: "mailbox-1", leaseId: "lease-1", receiptId: "receipt-1" }, binding: { bindingHash: "binding-1" } };
    });
    const reserve = vi.fn(async () => ({ reservation: { reservationId: "reservation-1" } }));
    // Only the current-claim paths may be used: the unscoped ones fail the test if called.
    const unscoped = vi.fn(async () => { throw new Error("UNSCOPED_RESOURCE_PATH_USED"); });
    const service = new PlatformFulfillmentRegistrationResourceService(prisma, fulfillments, { prepare: unscoped, prepareForCurrentClaim: prepare } as any, { reserve: unscoped, reserveForCurrentClaim: reserve } as any);

    await expect(service.bind({ workRef: "work-1", workerId: "worker-1", pageState: state })).resolves.toMatchObject({
      credential: { credentialId: "credential-1", emailAccountId: "mailbox-1", leaseId: "lease-1", receiptId: "receipt-1" },
      mailboxLeaseRef: "lease-1",
      mailReservationRef: "reservation-1",
      registrationPlanHash: runtimePlan.planHash,
    });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ registrationPlanHash: runtimePlan.planHash }) }));
    expect(prepare).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledOnce();
    expect(unscoped).not.toHaveBeenCalled();
  });

  it("maps an empty fresh mailbox pool to a deterministic registration resource conflict", async () => {
    const state = registrationMailboxPrefillState();
    const runtimePlan = registrationPlanFromCurrentState(state, "fixture.example");
    const prisma = {
      siteAccountCredential: { upsert: vi.fn(), updateMany: vi.fn() },
      emailAccount: { findUnique: vi.fn() },
      registrationMailboxLease: { findUnique: vi.fn() },
    } as any;
    const fulfillments = {
      registrationResourceContext: vi.fn(async () => ({
        state, domain: "fixture.example", fulfillmentRef: "fulfillment-1", runId: "run-1", cohortId: "cohort-1",
        policyVersion: "policy-1", currentStateRef: "state-1", replayContract: null, candidateReplayContract: { routes: {} },
        candidateRegistrationPlanHash: "c".repeat(64), providerCostForecast: { quotes: [prepaidMailboxQuote()] },
      })),
    } as any;
    const preparation = {
      prepare: vi.fn(),
      prepareForCurrentClaim: vi.fn(async (input: any) => {
        expect(input.expectedRegistrationPlanHash).toBe(runtimePlan.planHash);
        throw new Error("registration_resource_allocation_no_claimable_mailbox");
      }),
    } as any;
    const mail = { reserve: vi.fn(), reserveForCurrentClaim: vi.fn() } as any;
    const service = new PlatformFulfillmentRegistrationResourceService(prisma, fulfillments, preparation, mail);

    await expect(service.bind({ workRef: "work-1", workerId: "worker-1", pageState: state }))
      .rejects.toThrow("REGISTRATION_RESOURCE_NO_CLAIMABLE_MAILBOX");
    expect(mail.reserveForCurrentClaim).not.toHaveBeenCalled();
    expect(prisma.siteAccountCredential.upsert).not.toHaveBeenCalled();
  });

});

function prepaidMailboxQuote() {
  return {
    category: "mailbox" as const,
    provider: "veriflow-imap",
    sku: "mailbox-if-required",
    tariffVersion: "mailbox-prepaid-v1",
    basis: "explicit_prepaid_inventory_if_required",
    state: "FREE" as const,
    minimumUsd: 0,
    expectedUsd: 0,
    safeMaximumUsd: 0,
    blocker: null,
  };
}

function registrationMailboxPrefillState(): StructuredPageState {
  const evidenceRef = `ev:${"e".repeat(64)}` as const;
  const digest = `sha256:${"a".repeat(64)}` as const;
  const surfaceId = "registration-form";
  const body: Omit<StructuredPageState, "hashes"> = {
    schemaVersion: "structured-page-state/v1",
    observationId: "registration-mailbox-prefill",
    capturedAt: "2026-08-26T00:00:00.000Z",
    site: { siteId: "site-1", canonicalHost: "fixture.example", location: { scheme: "https", origin: "https://fixture.example", path: "/register", pathClass: "REGISTER", queryKeys: [] } },
    stage: "REGISTERING",
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [{
      surfaceId,
      role: "REGISTRATION",
      formFingerprint: `sha256:${"b".repeat(64)}`,
      method: "POST",
      actionPath: "/register",
      active: true,
      blockers: [],
      readiness: { required: 2, satisfied: 0, blocking: 2, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] },
    }],
    controls: [
      registrationControl("email-control", "EMAIL", "Email", surfaceId, digest),
      registrationControl("password-control", "PASSWORD", "Password", surfaceId, digest),
      { ...registrationControl("submit-control", "UNKNOWN", "Register", surfaceId, digest), kind: "BUTTON", required: false, capabilities: ["CLICK"] },
    ],
    actions: [
      registrationFillAction("fill-email", "email-control", "EMAIL", evidenceRef),
      registrationFillAction("fill-password", "password-control", "PASSWORD", evidenceRef),
      { actionId: "submit-registration", tool: "CLICK", controlId: "submit-control", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:REGISTRATION", derivedIntent: "REGISTRATION_SUBMIT", evidenceRefs: [evidenceRef] },
    ],
    blockers: [],
    progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: true, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: evidenceRef, class: "DOM", digest }],
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function pendingSubmitPrefillState(): StructuredPageState {
  const { hashes: _hashes, ...full } = registrationMailboxPrefillState();
  const body = {
    ...full,
    surfaces: full.surfaces.map((surface) => ({ ...surface, readiness: { ...surface.readiness, commitAvailable: false } })),
    controls: full.controls.map((control) => control.controlId === "submit-control" ? { ...control, disabled: true, capabilities: [] } : control),
    actions: full.actions.filter((action) => action.derivedIntent !== "REGISTRATION_SUBMIT"),
  };
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function registrationControl(controlId: string, semanticRole: StructuredPageState["controls"][number]["semanticRole"], label: string, surfaceId: string, labelHash: `sha256:${string}`) {
  return {
    controlId,
    surfaceId,
    kind: "INPUT" as const,
    ariaRole: "textbox" as const,
    accessibleName: toSafeAccessibleName(label),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
    semanticRole,
    labelHash,
    required: true,
    disabled: false,
    completion: "EMPTY" as const,
    capabilities: ["FILL" as const],
    validation: [],
  };
}

function registrationFillAction(actionId: string, controlId: string, valueRef: "EMAIL" | "PASSWORD", evidenceRef: `ev:${string}`) {
  return {
    actionId,
    tool: "FILL" as const,
    controlId,
    navigationRef: null,
    navigation: null,
    valueRef,
    semanticFamily: `FILL:${valueRef}`,
    derivedIntent: "NON_MUTATING_CONTROL" as const,
    evidenceRefs: [evidenceRef],
  };
}
