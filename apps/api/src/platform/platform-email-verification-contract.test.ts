import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  computeStructuredPageStateHashes,
  EMAIL_VERIFICATION_SHAPES,
  mailboxMagicLinkVerificationIdentity,
  mailboxVerificationArtifactId,
  toSafeAccessibleName,
  type StructuredPageState,
} from "@veriflow/shared";
import {
  admittedEmailVerificationShapes,
  CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES,
  emailVerificationSubmitShape,
  type BindEmailVerificationTx,
  type EmailVerificationAdmissionContext,
  type EmailVerificationBindInput,
  type EmailVerificationRoute,
  type VerificationResourceContext,
} from "./platform-email-verification-contract";
import type { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { ProductionMailBroker, type ImapActivationBackend } from "./production-mail-broker";
import { FakeMailBroker, type MailBroker } from "./platform-mail-broker";
import { isActivationVerificationResourceContext } from "./platform-email-verification-contract";

// Synthetic fixture values only: no real host, mailbox or token.
const EXECUTION_OPERATION_HASH = "0123456789abcdef".repeat(4);
const RECIPIENT = "fixture-recipient@mail.test";
const LINK = "https://site.test/verify?token=fixture-token-alpha";
const CODE = "123456";

function brokerWith(result: { kind: "link"; url: string } | { kind: "otp"; otp: string }) {
  const backend: ImapActivationBackend = {
    reserve: vi.fn(async () => ({ id: "mailbox-fixture", recipient: RECIPIENT })),
    waitForVerification: vi.fn(async () => ({ ...result, recipient: RECIPIENT, receivedAt: new Date("2026-10-24T12:00:01Z") })),
    waitForMagicLink: vi.fn(async () => null),
    release: vi.fn(async () => undefined),
    recordHealth: vi.fn(async () => undefined),
    validateRedirect: vi.fn(async () => true),
  };
  return new ProductionMailBroker(backend, async () => ["site.test"]);
}

async function brokerArtifactId(result: { kind: "link"; url: string } | { kind: "otp"; otp: string }) {
  const broker = brokerWith(result);
  // The service passes the reservation's executionOperationHash as the broker's runId.
  await broker.restoreMailboxReservation({ reservationId: "reservation-fixture", runId: EXECUTION_OPERATION_HASH, siteId: "site-fixture", recipient: RECIPIENT, mailboxId: "mailbox-fixture", since: new Date("2026-10-24T12:00:00Z"), allowedHosts: ["site.test"] });
  const artifact = await broker.waitForVerification({ runId: EXECUTION_OPERATION_HASH, reservationId: "reservation-fixture", timeoutMs: 1_000 });
  if (artifact.kind === "timeout") throw new Error("unexpected timeout");
  return artifact.artifactId;
}

describe("shared mailbox verification artifact id", () => {
  it.each([
    ["a magic link", { kind: "link" as const, url: LINK }, LINK],
    ["a code", { kind: "otp" as const, otp: CODE }, CODE],
  ])("equals the id ProductionMailBroker issues for %s, and the independent recompute", async (_label, result, value) => {
    const issued = await brokerArtifactId(result);
    const recomputed = createHash("sha256").update(`${EXECUTION_OPERATION_HASH}|${value}`).digest("hex").slice(0, 24);
    expect(mailboxVerificationArtifactId(EXECUTION_OPERATION_HASH, value)).toBe(issued);
    expect(mailboxVerificationArtifactId(EXECUTION_OPERATION_HASH, value)).toBe(recomputed);
  });
});

describe("admitted e-mail verification shapes", () => {
  it("admits magic links and the bounded pre-fill OTP shape on the candidate route", () => {
    expect(CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES).toEqual(["MAGIC_LINK", "OTP"]);
  });

  it.each([
    ["CANDIDATE", undefined, []],
    ["CANDIDATE", [], []],
    ["CANDIDATE", ["OTP"], ["OTP"]],
    ["CANDIDATE", ["MAGIC_LINK"], ["MAGIC_LINK"]],
    ["CANDIDATE", ["MAGIC_LINK", "OTP"], ["MAGIC_LINK", "OTP"]],
    ["KNOWN", undefined, ["MAGIC_LINK", "OTP"]],
    ["KNOWN", ["OTP"], ["MAGIC_LINK", "OTP"]],
  ] as const)("%s route with declaration %j admits %j (D6)", (route, declared, expected) => {
    expect(admittedEmailVerificationShapes(route, declared)).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// emailVerificationSubmitShape. Synthetic states only; the magic-link action is built exactly as the worker's
// bindWorkerMagicLinkVerificationAction builds it, from the shared identity.
// ---------------------------------------------------------------------------------------------------------------

const ARTIFACT = "0123456789abcdef01234567";
const OTHER_ARTIFACT = "fedcba9876543210fedcba98";
const DOM_REF = `ev:${"e".repeat(64)}` as const;
const COMMIT_REF = `ev:${"c".repeat(64)}` as const;

type Body = Omit<StructuredPageState, "hashes">;
type Patch = (body: Body) => Body;

function state(body: Body): StructuredPageState {
  return { ...body, hashes: computeStructuredPageStateHashes(body, null) };
}

function baseBody(): Body {
  return {
    schemaVersion: "structured-page-state/v1", observationId: "observation-fixture", capturedAt: "2026-10-24T12:00:00.000Z",
    site: { siteId: "site-fixture", canonicalHost: "site.test", location: { scheme: "https", origin: "https://site.test", path: "/register/check-your-email", pathClass: "OTHER_SAME_ORIGIN", queryKeys: [] } },
    stage: "VERIFYING_EMAIL", page: { kind: "UNKNOWN", frameworkHints: [], dialogs: [] },
    session: { contextGeneration: 3, mode: "CREDENTIAL_BOUND", credentialPath: "FRESH", auth: "UNPROVEN", emailVerification: "LINK_AVAILABLE" },
    surfaces: [], controls: [], actions: [], blockers: [],
    progress: { businessCheckpoint: "EMAIL_VERIFICATION_REQUIRED", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "VERIFICATION", placementPersistence: "NOT_STARTED" },
    evidence: [{ ref: DOM_REF, class: "DOM", digest: `sha256:${"b".repeat(64)}` }],
  };
}

/** The worker's synthesized magic-link action for ARTIFACT (browser-structured-page-state.ts). */
function magicLinkBody(artifactId = ARTIFACT): Body {
  const identity = mailboxMagicLinkVerificationIdentity(artifactId);
  const body = baseBody();
  return {
    ...body,
    actions: [{
      actionId: identity.actionId, tool: "NAVIGATE", controlId: null, navigationRef: identity.evidenceRef,
      navigation: { semanticLabel: toSafeAccessibleName("Verify email")!, path: "/__veriflow_mailbox_verification__", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true },
      valueRef: null, semanticFamily: "mailbox-magic-link-verification", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [identity.evidenceRef],
    }],
    evidence: [...body.evidence, { ref: identity.evidenceRef, class: "HISTORICAL_HINT", digest: identity.evidenceDigest }],
  };
}

const MAGIC_ACTION_ID = mailboxMagicLinkVerificationIdentity(ARTIFACT).actionId;

function control(controlId: string, semanticRole: StructuredPageState["controls"][number]["semanticRole"], button: boolean, overrides: Partial<StructuredPageState["controls"][number]> = {}): StructuredPageState["controls"][number] {
  return {
    controlId, surfaceId: "verify-form", kind: button ? "BUTTON" : "INPUT", ariaRole: button ? "button" : "textbox", accessibleName: toSafeAccessibleName(controlId),
    ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: false }, semanticRole,
    labelHash: `sha256:${createHash("sha256").update(controlId).digest("hex")}`, required: !button, disabled: false,
    completion: button ? "UNKNOWN" : "PRESENT", capabilities: button ? ["CLICK"] : ["FILL"], validation: [], ...overrides,
  };
}

/** A completed code on the one verification form, with its typed submit (the worker's OTP page after the fill). */
function otpBody(): Body {
  const body = baseBody();
  return {
    ...body,
    session: { ...body.session, emailVerification: "CODE_AVAILABLE" },
    surfaces: [{ surfaceId: "verify-form", role: "VERIFICATION", formFingerprint: `sha256:${"f".repeat(64)}`, method: "POST", actionPath: "/verify-email", active: true, blockers: [], readiness: { required: 1, satisfied: 0, blocking: 1, commitAvailable: false }, commit: { kind: "NATIVE_FORM", method: "POST", sameOrigin: true, current: true, evidenceRefs: [COMMIT_REF] } }],
    controls: [control("code", "EMAIL_VERIFICATION_CODE", false, { completion: "EMPTY" }), control("verify", "UNKNOWN", true)],
    actions: [
      { actionId: "fill-code", tool: "FILL", controlId: "code", navigationRef: null, navigation: null, valueRef: "EMAIL_VERIFICATION_CODE", semanticFamily: "FILL:EMAIL_VERIFICATION_CODE", derivedIntent: "NON_MUTATING_CONTROL", evidenceRefs: [DOM_REF] },
      { actionId: "submit-code", tool: "CLICK", controlId: "verify", navigationRef: null, navigation: null, valueRef: null, semanticFamily: "COMMIT:VERIFICATION", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [DOM_REF, COMMIT_REF] },
    ],
    evidence: [...body.evidence, { ref: COMMIT_REF, class: "DOM", digest: `sha256:${"d".repeat(64)}` }],
  };
}

const withSession = (emailVerification: StructuredPageState["session"]["emailVerification"]): Patch => (body) => ({ ...body, session: { ...body.session, emailVerification } });
const mapActions = (fn: (action: StructuredPageState["actions"][number]) => StructuredPageState["actions"][number]): Patch => (body) => ({ ...body, actions: body.actions.map(fn) });
const mapEv = (patch: Partial<StructuredPageState["actions"][number]>): Patch => mapActions((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT" ? { ...action, ...patch } : action);
const mapControl = (controlId: string, patch: Partial<StructuredPageState["controls"][number]>): Patch => (body) => ({ ...body, controls: body.controls.map((item) => item.controlId === controlId ? { ...item, ...patch } : item) });
const mapSurface = (patch: Partial<StructuredPageState["surfaces"][number]>): Patch => (body) => ({ ...body, surfaces: body.surfaces.map((item) => ({ ...item, ...patch })) });
const addControl = (item: StructuredPageState["controls"][number]): Patch => (body) => ({ ...body, controls: [...body.controls, item] });
const secondEvAction: Patch = (body) => ({ ...body, actions: [...body.actions, { actionId: "other-verify", tool: "NAVIGATE", controlId: null, navigationRef: DOM_REF, navigation: { semanticLabel: toSafeAccessibleName("Verify")!, path: "/verify", pathClass: "OTHER_SAME_ORIGIN", sameOrigin: true }, valueRef: null, semanticFamily: "NAVIGATION:VERIFY", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", evidenceRefs: [DOM_REF] }] });
const stage = (value: StructuredPageState["stage"]): Patch => (body) => ({ ...body, stage: value });

type Row = readonly [label: string, base: () => Body, patch: Patch | null, selected: string, ref: string | null | undefined, candidate: "MAGIC_LINK" | "OTP" | null, known: "MAGIC_LINK" | "OTP" | null];

const ROWS: Row[] = [
  // The admitted shapes.
  ["the worker's magic link", magicLinkBody, null, MAGIC_ACTION_ID, ARTIFACT, "MAGIC_LINK", "MAGIC_LINK"],
  ["an empty code submit on the verification form", otpBody, null, "submit-code", ARTIFACT, "OTP", "OTP"],
  ["a code submit without an artifact ref (the binder requires the ref)", otpBody, null, "submit-code", undefined, "OTP", "OTP"],
  // Artifact binding of the magic link: both routes (new on KNOWN, old-route change A4/D7).
  ["a magic link presented with another artifact", magicLinkBody, null, MAGIC_ACTION_ID, OTHER_ARTIFACT, null, null],
  ["a magic link without an artifact ref", magicLinkBody, null, MAGIC_ACTION_ID, undefined, null, null],
  ["a magic link with a null artifact ref", magicLinkBody, null, MAGIC_ACTION_ID, null, null, null],
  ["a magic link with an upper-case artifact ref", magicLinkBody, null, MAGIC_ACTION_ID, ARTIFACT.toUpperCase(), null, null],
  ["a magic link with a short artifact ref", magicLinkBody, null, MAGIC_ACTION_ID, ARTIFACT.slice(1), null, null],
  ["a magic link whose navigationRef is not the artifact's", magicLinkBody, mapEv({ navigationRef: DOM_REF }), MAGIC_ACTION_ID, ARTIFACT, null, null],
  // Selection and stage: both routes.
  ["a selection that is not the verification action", magicLinkBody, null, "other-action", ARTIFACT, null, null],
  ["a magic link outside VERIFYING_EMAIL", magicLinkBody, stage("REGISTERING"), MAGIC_ACTION_ID, ARTIFACT, null, null],
  ["a code submit outside VERIFYING_EMAIL", otpBody, stage("LOGGING_IN"), "submit-code", ARTIFACT, null, null],
  ["a magic link once verified", magicLinkBody, withSession("VERIFIED"), MAGIC_ACTION_ID, ARTIFACT, null, null],
  ["a magic link when no verification is required", magicLinkBody, withSession("NOT_REQUIRED"), MAGIC_ACTION_ID, ARTIFACT, null, null],
  ["a code submit whose verification failed", otpBody, withSession("FAILED"), "submit-code", ARTIFACT, null, null],
  ["a verification action without evidence", magicLinkBody, mapEv({ evidenceRefs: [] }), MAGIC_ACTION_ID, ARTIFACT, null, null],
  ["a magic link without navigation", magicLinkBody, mapEv({ navigation: null }), MAGIC_ACTION_ID, ARTIFACT, null, null],
  ["a control-less CLICK", magicLinkBody, mapEv({ tool: "CLICK" }), MAGIC_ACTION_ID, ARTIFACT, null, null],
  ["a code submit on a disabled control", otpBody, mapControl("verify", { disabled: true }), "submit-code", ARTIFACT, null, null],
  ["a code submit on a control that cannot be clicked", otpBody, mapControl("verify", { capabilities: ["FILL"] }), "submit-code", ARTIFACT, null, null],
  ["a code submit on an inactive surface", otpBody, mapSurface({ active: false }), "submit-code", ARTIFACT, null, null],
  ["a code submit whose control does not exist", otpBody, mapEv({ controlId: "missing" }), "submit-code", ARTIFACT, null, null],
  // Candidate-only strictness (KNOWN keeps today's acceptance).
  ["a magic link while the session is only PENDING", magicLinkBody, withSession("PENDING"), MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a magic link announced as a code", magicLinkBody, withSession("CODE_AVAILABLE"), MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a magic link of another family", magicLinkBody, mapEv({ semanticFamily: "NAVIGATION:VERIFY" }), MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a magic link to a real path", magicLinkBody, mapActions((action) => action.navigation ? { ...action, navigation: { ...action.navigation, path: "/verify" } } : action), MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a magic link that carries a value", magicLinkBody, mapEv({ valueRef: "EMAIL" }), MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a magic link with an extra evidence ref", magicLinkBody, mapEv({ evidenceRefs: [mailboxMagicLinkVerificationIdentity(ARTIFACT).evidenceRef, DOM_REF] }), MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a magic link whose evidence digest is not the artifact's", magicLinkBody, (body) => ({ ...body, evidence: body.evidence.map((item) => item.class === "HISTORICAL_HINT" ? { ...item, digest: `sha256:${"0".repeat(64)}` } : item) }), MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a magic link next to a second verification action", magicLinkBody, secondEvAction, MAGIC_ACTION_ID, ARTIFACT, null, "MAGIC_LINK"],
  ["a code submit next to a second verification action", otpBody, secondEvAction, "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit while the session announces a link", otpBody, withSession("LINK_AVAILABLE"), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit on a non-verification surface", otpBody, mapSurface({ role: "UNKNOWN" }), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit on a surface with a blocking control", otpBody, mapSurface({ readiness: { required: 1, satisfied: 0, blocking: 1, commitAvailable: true } }), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit whose form has no commit", otpBody, mapSurface({ commit: { kind: "NONE" } }), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit after the code was already filled", otpBody, mapControl("code", { completion: "SATISFIED" }), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit with a second code field", otpBody, addControl(control("code-2", "EMAIL_VERIFICATION_CODE", false)), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit whose code field is on another form", otpBody, mapControl("code", { surfaceId: "other-form" }), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit with an empty required field", otpBody, addControl(control("name", "DISPLAY_NAME", false, { completion: "EMPTY" })), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit outside any surface", otpBody, mapControl("verify", { surfaceId: null }), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit with a non-CLICK tool", otpBody, mapEv({ tool: "CHECK" }), "submit-code", ARTIFACT, null, "OTP"],
  ["a code submit that carries a value", otpBody, mapEv({ valueRef: "EMAIL_VERIFICATION_CODE" }), "submit-code", ARTIFACT, null, "OTP"],
];

describe("emailVerificationSubmitShape", () => {
  it.each(ROWS)("%s: CANDIDATE %#", (_label, base, patch, selected, ref, candidate) => {
    const value = state(patch ? patch(base()) : base());
    expect(emailVerificationSubmitShape(value, selected, ref, "CANDIDATE")).toBe(candidate);
  });

  it.each(ROWS)("%s: KNOWN %#", (_label, base, patch, selected, ref, _candidate, known) => {
    const value = state(patch ? patch(base()) : base());
    expect(emailVerificationSubmitShape(value, selected, ref, "KNOWN")).toBe(known);
  });

  it("never admits a shape on CANDIDATE that KNOWN refuses (CANDIDATE is the stricter rule)", () => {
    for (const [label, base, patch, selected, ref, candidate, known] of ROWS) {
      if (candidate !== null) expect({ label, known }).toEqual({ label, known: candidate });
    }
  });

  it("is pure: it neither mutates the state nor depends on anything but its arguments", () => {
    const value = state(magicLinkBody());
    const before = JSON.stringify(value);
    const routes: EmailVerificationRoute[] = ["CANDIDATE", "KNOWN", "CANDIDATE"];
    expect(routes.map((route) => emailVerificationSubmitShape(value, MAGIC_ACTION_ID, ARTIFACT, route))).toEqual(["MAGIC_LINK", "MAGIC_LINK", "MAGIC_LINK"]);
    expect(JSON.stringify(value)).toBe(before);
  });
});

describe("cross-partition types", () => {
  it("declares every field verificationResourceContext returns today, plus the reservation and route fields", () => {
    type Current = Awaited<ReturnType<PrismaPlacementFulfillmentRepository["verificationResourceContext"]>>;
    type Added = "domain" | "reservationUsableUntil" | "route" | "admittedShapes";
    // Compile-time: today's return fits the declared base fields, and it has no field the contract does not declare.
    const fits = (value: Current): Omit<VerificationResourceContext, Added> => value;
    const undeclared: [Exclude<keyof Current, keyof VerificationResourceContext>] extends [never] ? true : false = true;
    const keys: Record<keyof VerificationResourceContext, true> = {
      runId: true, fulfillmentRef: true, executionOperationHash: true, brokerReservationId: true, reservationLifecycleId: true, siteId: true,
      mailboxId: true, recipient: true, since: true, allowedHosts: true, pageState: true,
      domain: true, reservationUsableUntil: true, route: true, admittedShapes: true,
    };
    expect(typeof fits).toBe("function");
    expect(undeclared).toBe(true);
    expect(Object.keys(keys)).toHaveLength(15);
  });

  it("fixes the binder input and the admission context field sets", () => {
    const bindKeys: Record<keyof EmailVerificationBindInput, true> = {
      runId: true, workRef: true, fulfillmentRef: true, siteId: true, mutationIntentRef: true, verificationArtifactRef: true,
      verificationValue: true, shape: true, route: true, canonicalOrigin: true, now: true,
    };
    const contextKeys: Record<keyof EmailVerificationAdmissionContext, true> = { mutationIntentRef: true, shape: true, route: true };
    const calls: EmailVerificationAdmissionContext[] = [];
    const binder: BindEmailVerificationTx = async (_tx, context) => { calls.push(context); };
    expect(Object.keys(bindKeys).sort()).toEqual(["canonicalOrigin", "fulfillmentRef", "mutationIntentRef", "now", "route", "runId", "shape", "siteId", "verificationArtifactRef", "verificationValue", "workRef"]);
    expect(Object.keys(contextKeys).sort()).toEqual(["mutationIntentRef", "route", "shape"]);
    return binder({} as never, { mutationIntentRef: "intent-fixture", shape: EMAIL_VERIFICATION_SHAPES[0], route: "CANDIDATE" }).then(() => {
      expect(calls).toEqual([{ mutationIntentRef: "intent-fixture", shape: "MAGIC_LINK", route: "CANDIDATE" }]);
    });
  });
});

describe("mail wait reservation binding (type-only, D2)", () => {
  it("lets every broker take the context reservation on the wait, and lets today's brokers ignore it", async () => {
    // Compile-time: the optional fields exist on the interface, and both brokers still implement it.
    const brokers: MailBroker[] = [new FakeMailBroker(() => "reservation-fixture"), brokerWith({ kind: "link", url: LINK })];
    const input: Parameters<MailBroker["waitForVerification"]>[0] = {
      runId: "run-fixture", reservationId: "reservation-fixture", timeoutMs: 1_000,
      reservationLifecycleId: "lifecycle-fixture", domain: "site.test", allowedHosts: ["site.test"],
      since: new Date("2026-10-24T12:00:00Z"), recipient: RECIPIENT, strictCandidateRules: true,
    };
    const fake = brokers[0] as FakeMailBroker;
    await fake.reserveMailbox({ runId: "run-fixture", siteId: "site-fixture" });
    await expect(fake.waitForVerification(input)).resolves.toEqual({ kind: "timeout" });
    expect(brokers).toHaveLength(2);
  });
});

// P8 fail-first: admission describes the observed empty native form, before any typing.
describe("bounded candidate OTP pre-fill contract", () => {
  const empty = () => ({ ...otpBody(), surfaces: otpBody().surfaces.map(s => ({ ...s, readiness: { required: 1, satisfied: 0, blocking: 1, commitAvailable: false } })), controls: otpBody().controls.map(c => c.semanticRole === "EMAIL_VERIFICATION_CODE" ? { ...c, completion: "EMPTY" as const } : c) });
  it("admits an actual empty required code without manufacturing readiness", () => {
    const input = state(empty());
    expect(emailVerificationSubmitShape(input, "submit-code", ARTIFACT, "CANDIDATE")).toBe("OTP");
    expect(input.surfaces[0]!.readiness).toEqual({ required: 1, satisfied: 0, blocking: 1, commitAvailable: false });
  });
  it.each([
    ["disabled code", mapControl("code", { disabled: true })],
    ["readonly code", mapControl("code", { ariaState: { checked: null, expanded: null, pressed: null, selected: null, invalid: null, readonly: true } })],
    ["unfillable code", mapControl("code", { capabilities: [] })],
    ["JS commit", mapSurface({ commit: { kind: "UNKNOWN" } })],
    ["another requirement", addControl(control("name", "DISPLAY_NAME", false, { completion: "EMPTY" }))],
    ["split inputs", addControl(control("code2", "EMAIL_VERIFICATION_CODE", false, { completion: "EMPTY" }))],
  ] as const)("refuses %s before typing", (_label, patch) => {
    expect(emailVerificationSubmitShape(state(patch(empty())), "submit-code", ARTIFACT, "CANDIDATE")).toBeNull();
  });
});

describe("Family 11 activation context guard (isActivationVerificationResourceContext)", () => {
  it("is true only for an activation that is a non-null object with a string authorizationId", () => {
    const base = {} as VerificationResourceContext;
    expect(isActivationVerificationResourceContext({ ...base, activation: { authorizationId: "a", domain: "d.test", mailWaitWorkRef: null } } as never)).toBe(true);
    for (const activation of [undefined, null, "a", 1, [], {}, { authorizationId: 1 }, { authorizationId: null }]) {
      expect(isActivationVerificationResourceContext({ ...base, activation } as never)).toBe(false);
    }
    expect(isActivationVerificationResourceContext(base)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Decision Q8 (read compatibility, served adapter rows): a KNOWN route narrowed by the stored adapter's served
// `emailVerification.proven` list admits exactly what the KNOWN admission's NOT_PROVEN check lets through.
// ---------------------------------------------------------------------------------------------------------------

describe("admittedEmailVerificationShapes on KNOWN with a stored served declaration (decision Q8)", () => {
  it.each([
    [[], []],
    [["MAGIC_LINK"], ["MAGIC_LINK"]],
    [["OTP"], ["OTP"]],
    [["MAGIC_LINK", "OTP"], ["MAGIC_LINK", "OTP"]],
    [["OTP", "MAGIC_LINK"], ["MAGIC_LINK", "OTP"]],
  ] as const)("KNOWN with proven %j admits %j, frozen, in canonical order", (proven, expected) => {
    const admitted = admittedEmailVerificationShapes("KNOWN", undefined, proven);
    expect(admitted).toEqual(expected);
    expect(Object.isFrozen(admitted)).toBe(true);
  });

  it("KNOWN without a stored declaration (undefined) is main's both shapes, the same list as the two-argument call (R1)", () => {
    expect(admittedEmailVerificationShapes("KNOWN", undefined, undefined)).toBe(EMAIL_VERIFICATION_SHAPES);
    expect(admittedEmailVerificationShapes("KNOWN", ["OTP"], undefined)).toBe(admittedEmailVerificationShapes("KNOWN", ["OTP"]));
  });

  it("the candidate route ignores a KNOWN proven list: still its declaration intersected with the admitted shapes", () => {
    expect(admittedEmailVerificationShapes("CANDIDATE", ["MAGIC_LINK"], [])).toEqual(["MAGIC_LINK"]);
    expect(admittedEmailVerificationShapes("CANDIDATE", undefined, ["MAGIC_LINK", "OTP"])).toEqual([]);
  });
});
