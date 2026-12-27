import { describe, expect, it } from "vitest";
import {
  parseBrowserExecutionCommand,
  parseBrowserExecutionReceipt
} from "./browser-execution";
import { computeStructuredPageStateHashes, type StructuredPageState } from "./structured-page-state";

const command = {
  schemaVersion: "browser-execution-command/v1",
  executionRef: "exec-123",
  operation: "OBSERVE_SAME_ORIGIN",
  siteId: "site-1",
  runId: "run-1",
  intentId: "intent-1",
  policyVersion: "policy-v1",
  requestedAt: "2026-08-17T10:00:00.000Z",
  deadlineAt: "2026-08-17T10:01:00.000Z",
  contextGeneration: 1,
  capability: {
    scope: "BROWSER_READONLY",
    conveyorAttemptId: "attempt-1",
    leaseOwner: "coordinator-1",
    leaseGeneration: 3
  },
  target: { canonicalOrigin: "https://example.test", path: "/register" }
} as const;

describe("browser execution wire contract", () => {
  it("accepts a bounded secret-free whole observation command", () => {
    expect(parseBrowserExecutionCommand(command)).toEqual(command);
  });

  it.each([
    [{ ...command, target: { canonicalOrigin: "https://user:password@example.test", path: "/" } }, "credentials"],
    [{ ...command, target: { canonicalOrigin: "http://example.test", path: "/" } }, "https"],
    [{ ...command, target: { canonicalOrigin: "https://example.test:443", path: "/" } }, "canonical origin"],
    [{ ...command, target: { canonicalOrigin: "https://example.test/", path: "/" } }, "canonical origin"],
    [{ ...command, target: { canonicalOrigin: "https://example.test", path: "/?token=secret" } }, "query"],
    [{ ...command, target: { canonicalOrigin: "https://example.test", path: "//outside.test/register" } }, "path"],
    [{ ...command, target: { canonicalOrigin: "https://example.test", path: "/\\outside.test/register" } }, "path"],
    [{ ...command, capability: { ...command.capability, leaseGeneration: 0 } }, "generation"],
    [{ ...command, deadlineAt: "2026-08-17T09:59:00.000Z" }, "deadline"]
  ])("rejects unsafe command input: %s", (input, message) => {
    expect(() => parseBrowserExecutionCommand(input)).toThrow(message);
  });

  it("accepts only an allowlisted structural receipt", () => {
    const receipt = {
      schemaVersion: "browser-execution-receipt/v1",
      executionRef: "exec-123",
      status: "SUCCEEDED",
      startedAt: "2026-08-17T10:00:01.000Z",
      finishedAt: "2026-08-17T10:00:02.000Z",
      contextGeneration: 1,
      browserSeconds: 1,
      httpStatus: 200,
      pageState: structuredPageState()
    } as const;

    expect(parseBrowserExecutionReceipt(receipt)).toEqual(receipt);
    expect(() => parseBrowserExecutionReceipt({ ...receipt, cookies: [{ name: "session", value: "secret" }] }))
      .toThrow("unknown field");
    expect(() => parseBrowserExecutionReceipt({
      ...receipt,
      pageState: { ...receipt.pageState, controls: [{ ...receipt.pageState.controls[0], value: "plaintext-secret" }] }
    })).toThrow("unknown field");
  });

  it("preserves the hard robots policy outcome in a typed receipt", () => {
    const receipt = {
      schemaVersion: "browser-execution-receipt/v1",
      executionRef: "exec-123",
      status: "FAILED",
      startedAt: "2026-08-17T10:00:01.000Z",
      finishedAt: "2026-08-17T10:00:01.000Z",
      contextGeneration: 1,
      browserSeconds: 0,
      failureCode: "ROBOTS_BLOCKED"
    } as const;

    expect(parseBrowserExecutionReceipt(receipt)).toEqual(receipt);
  });

});

function structuredPageState() {
  const hash = `sha256:${"a".repeat(64)}` as const;
  const evidenceRef = `ev:${"b".repeat(64)}` as const;
  const body = {
    schemaVersion: "structured-page-state/v1",
    observationId: "exec-123",
    capturedAt: "2026-08-17T10:00:02.000Z",
    site: {
      siteId: "site-1",
      canonicalHost: "example.test",
      location: { scheme: "https", origin: "https://example.test", path: "/register", pathClass: "REGISTER", queryKeys: [] }
    },
    stage: "OBSERVING",
    page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] },
    session: {
      contextGeneration: 1,
      mode: "ANONYMOUS",
      credentialPath: "NONE",
      auth: "UNPROVEN",
      emailVerification: "NOT_REQUIRED"
    },
    surfaces: [{
      surfaceId: "surface-1",
      role: "REGISTRATION",
      formFingerprint: hash,
      method: "POST",
      actionPath: "/register",
      active: true,
      blockers: [],
      readiness: { required: 2, satisfied: 0, blocking: 2, commitAvailable: true },
      commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [evidenceRef] }
    }],
    controls: [{
      controlId: "control-email",
      surfaceId: "surface-1",
      kind: "INPUT",
      ariaRole: "textbox",
      accessibleName: "Email",
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "EMAIL",
      labelHash: hash,
      required: true,
      disabled: false,
      completion: "EMPTY",
      capabilities: ["FILL"],
      validation: []
    }],
    actions: [],
    blockers: [],
    progress: {
      businessCheckpoint: "OBSERVING",
      completedSemanticActions: [],
      failedTransitionIds: [],
      materialTransition: false,
      registrationSubmitOutcome: "NOT_ATTEMPTED",
      placementPersistence: "NOT_STARTED"
    },
    evidence: [{ ref: evidenceRef, class: "DOM", digest: hash }]
  } as const;
  return { ...body, hashes: computeStructuredPageStateHashes(body as unknown as Omit<StructuredPageState, "hashes">, hash) };
}
