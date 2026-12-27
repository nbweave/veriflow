import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  computeStructuredPageStateHashes,
  MAILBOX_MAGIC_LINK_NAVIGATION_PATH,
  MAILBOX_MAGIC_LINK_RESULT_PATH,
  MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY,
  mailboxMagicLinkVerificationIdentity,
  parseCanonicalStructuredPageState,
  parseStructuredPageState,
  toSafeAccessibleName,
} from "./structured-page-state";

describe("canonical StructuredPageState wire schema", () => {
  it("redacts and bounds accessible names deterministically", () => {
    expect(toSafeAccessibleName("Account jane@example.test token: abcdef1234567890"))
      .toBe("Account [email] [secret]");
    expect([...toSafeAccessibleName("x".repeat(200))!]).toHaveLength(96);
  });

  it("keeps a bounded accessible name canonical when truncation lands on whitespace", () => {
    const first = toSafeAccessibleName(`${"a".repeat(95)} 123456789`);

    expect(first).toBe("a".repeat(95));
    expect(toSafeAccessibleName(first)).toBe(first);
  });

  it("rejects nested payload escape hatches and unbounded collections", () => {
    const state = minimalState();
    expect(parseStructuredPageState(state)).toEqual(state);
    expect(() => parseStructuredPageState({
      ...state,
      controls: [{ ...state.controls[0], cookies: [{ name: "session", value: "secret" }] }]
    })).toThrow("unknown field");
    expect(() => parseStructuredPageState({
      ...state,
      controls: Array.from({ length: 97 }, () => state.controls[0])
    })).toThrow("controls");
    expect(() => parseStructuredPageState({
      ...state,
      controls: [{ ...state.controls[0], accessibleName: "jane@example.test" }]
    })).toThrow("accessibleName");
  });

  it("recomputes one normative semantic/execution hash projection", () => {
    const initial = minimalState();
    const { hashes: _ignored, ...body } = initial;
    const state = { ...body, hashes: computeStructuredPageStateHashes(body as unknown as Parameters<typeof computeStructuredPageStateHashes>[0], null) };
    expect(parseCanonicalStructuredPageState(state)).toEqual(state);
    expect(() => parseCanonicalStructuredPageState({ ...state, stage: "REGISTERING" })).toThrow("not canonical");
  });

  it("requires one canonical exact observed https origin bound to the canonical host", () => {
    const state = minimalState();
    expect(parseStructuredPageState({
      ...state,
      site: { ...state.site, location: { ...state.site.location, origin: "https://www.example.test" } }
    }).site.location.origin).toBe("https://www.example.test");
    for (const origin of [
      "http://example.test",
      "https://user:pass@example.test",
      "https://example.test:8443",
      "https://example.test:443",
      "https://outside.test",
      "https://example.test/path",
      "https://example.test?query=1",
    ]) {
      expect(() => parseStructuredPageState({
        ...state,
        site: { ...state.site, location: { ...state.site.location, origin } }
      })).toThrow("site.location.origin is invalid");
    }
  });

  it("accepts CHECK_VIA_LABEL on canonical checkbox controls and rejects unknown capabilities", () => {
    const state = minimalState();
    const withLabelCheck = {
      ...state,
      controls: [{
        ...state.controls[0],
        kind: "CHECKBOX" as const,
        ariaRole: "checkbox" as const,
        completion: "UNCHECKED" as const,
        capabilities: ["CHECK_VIA_LABEL"] as const,
      }],
    };
    expect(parseStructuredPageState(withLabelCheck).controls[0]!.capabilities).toEqual(["CHECK_VIA_LABEL"]);
    expect(() => parseStructuredPageState({
      ...state,
      controls: [{ ...state.controls[0], capabilities: ["CHECK_VIA_MAGIC"] }]
    })).toThrow("capabilities");
  });
});

describe("shared mailbox magic-link identity", () => {
  // Synthetic artifact id; the expected values are the worker's output at base 6bc1b50
  // (apps/worker/src/browser-structured-page-state.test.ts pins the same numbers).
  const ARTIFACT_ID = "0123456789abcdef01234567";

  it("keeps the base literals for the family and the two placeholder paths", () => {
    expect(MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY).toBe("mailbox-magic-link-verification");
    expect(MAILBOX_MAGIC_LINK_NAVIGATION_PATH).toBe("/__veriflow_mailbox_verification__");
    expect(MAILBOX_MAGIC_LINK_RESULT_PATH).toBe("/__veriflow_mailbox_verification_result__");
  });

  it("derives the base identity from the artifact id alone", () => {
    const identity = mailboxMagicLinkVerificationIdentity(ARTIFACT_ID);
    const recomputed = createHash("sha256").update(JSON.stringify({ artifactId: ARTIFACT_ID, kind: "MAILBOX_VERIFICATION_ARTIFACT", pathClass: "OPAQUE_SAME_ORIGIN_MAGIC_LINK" })).digest("hex");
    expect(identity).toEqual({
      evidenceDigest: "sha256:b1e44e6fbf207c55c1dfc348142646236dbf14cc885d9c0132e0e3b45949d800",
      evidenceRef: "ev:b1e44e6fbf207c55c1dfc348142646236dbf14cc885d9c0132e0e3b45949d800",
      actionId: "magic-link-885d9c0132e0e3b45949d800",
    });
    expect(identity.evidenceDigest).toBe(`sha256:${recomputed}`);
    expect(Object.isFrozen(identity)).toBe(true);
    expect(mailboxMagicLinkVerificationIdentity("fedcba9876543210fedcba98").actionId).not.toBe(identity.actionId);
  });
});

function minimalState() {
  const hash = `sha256:${"a".repeat(64)}` as const;
  return {
    schemaVersion: "structured-page-state/v1",
    observationId: "exec-123",
    capturedAt: "2026-08-17T10:00:02.000Z",
    site: { siteId: "site-1", canonicalHost: "example.test", location: { scheme: "https", origin: "https://example.test", path: "/", pathClass: "ROOT", queryKeys: [] } },
    stage: "OBSERVING",
    page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" },
    surfaces: [],
    controls: [{
      controlId: "control-1",
      surfaceId: null,
      kind: "LINK",
      ariaRole: "link",
      accessibleName: "Register",
      ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false },
      semanticRole: "UNKNOWN",
      labelHash: hash,
      required: false,
      disabled: false,
      completion: "UNKNOWN",
      capabilities: ["CLICK"],
      validation: []
    }],
    actions: [], blockers: [],
    progress: { businessCheckpoint: "OBSERVING", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" },
    evidence: [], hashes: { executionStateHash: hash, semanticStateHash: hash, familyFingerprint: null }
  } as const;
}
