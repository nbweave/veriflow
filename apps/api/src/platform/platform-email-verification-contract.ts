import type { Prisma } from "@prisma/client";
import {
  EMAIL_VERIFICATION_SHAPES,
  MAILBOX_MAGIC_LINK_NAVIGATION_PATH,
  MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY,
  mailboxMagicLinkVerificationIdentity,
  type EmailVerificationShape,
  type StructuredPageState,
} from "@veriflow/shared";
import type { FulfillmentRef } from "./platform-placement-fulfillment-contract";

/**
 * Cross-partition contract for e-mail verification (mission VERIFLOW-EMAIL-CONFIRMATION-20261024, design sections 4
 * and 9, LEAD DECISIONS D2, D6, D7). Pure values and types only: admission (P2A), the durable binder and resource
 * context (P2B) and the mail service (P3) build against this file, so the shape rule and the admitted-shape set exist
 * once.
 */

/** Which authority admits the run's actions: an approved vNext candidate (attempt route UNKNOWN with routeReason
 * VNEXT_CANDIDATE_READY) or a compiled KNOWN adapter. */
export type EmailVerificationRoute = "CANDIDATE" | "KNOWN";

/** The shapes the CANDIDATE route can admit at all, whatever a candidate declares. The bounded OTP slice admits only the observed empty native form before any typing. */
export const CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES = ["MAGIC_LINK", "OTP"] as const;

/**
 * The shapes a route can admit for this run (LEAD DECISIONS D6), in canonical order.
 * - CANDIDATE: the candidate's declaration intersected with CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES. No
 *   declaration (undefined) or an empty intersection gives [], and the mail wait then answers
 *   VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED before it polls.
 * - KNOWN: both shapes; a KNOWN adapter keeps adapter-identity authority (A4). `declared` is ignored.
 *   Read compatibility (decision Q8): `knownProven` is the stored adapter's served `emailVerification.proven` list, and
 *   only a contract that carries that declaration passes it. Then KNOWN admits only those shapes, in canonical order,
 *   exactly what the KNOWN admission's NOT_PROVEN check lets through, so the worker never holds a value admission must
 *   refuse. Without it (every row main compiled, or an unparsable contract) KNOWN is both shapes, as on main.
 */
export function admittedEmailVerificationShapes(route: EmailVerificationRoute, declared: ReadonlyArray<EmailVerificationShape> | undefined, knownProven?: ReadonlyArray<EmailVerificationShape>): ReadonlyArray<EmailVerificationShape> {
  if (route === "KNOWN") return knownProven === undefined ? EMAIL_VERIFICATION_SHAPES : Object.freeze(EMAIL_VERIFICATION_SHAPES.filter((shape) => knownProven.includes(shape)));
  const admitted: ReadonlyArray<string> = CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES;
  return Object.freeze(EMAIL_VERIFICATION_SHAPES.filter((shape) => admitted.includes(shape) && Boolean(declared?.includes(shape))));
}

const ARTIFACT_REF = /^[a-f0-9]{24}$/u;

/**
 * The product-fixed shape of the selected EMAIL_VERIFICATION_SUBMIT action, or null. Structure only: whether the
 * server issued the artifact, and whether the value matches it, is the binder's decision.
 *
 * CANDIDATE (strict, design section 4.2 "Shape"): the state is VERIFYING_EMAIL and holds exactly one verification
 * submit, the selected one, with no valueRef and at least one evidence ref.
 * - MAGIC_LINK: the worker's synthesized NAVIGATE: no control, navigation to MAILBOX_MAGIC_LINK_NAVIGATION_PATH,
 *   family MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY, session LINK_AVAILABLE, and actionId, navigationRef and the single
 *   evidence ref (with its digest) equal to mailboxMagicLinkVerificationIdentity(verificationArtifactRef).
 * - OTP: a CLICK on the one native POST VERIFICATION surface with an enabled fillable empty code control,
 *   with readiness reporting that code as the only outstanding requirement; session CODE_AVAILABLE. Structural only: the candidate route admits OTP only
 *   once CANDIDATE_ROUTE_ADMITTED_EMAIL_VERIFICATION_SHAPES contains it.
 *
 * KNOWN (today's acceptance, platform-mutation-admission.ts operationActionBinding, never stricter except for the
 * artifact binding): stage VERIFYING_EMAIL; exactly one action with the selected id, derived EMAIL_VERIFICATION_SUBMIT,
 * with evidence; session PENDING, CODE_AVAILABLE or LINK_AVAILABLE.
 * - A control-bound action (enabled, clickable control; its surface, if any, unique and active) is OTP.
 * - A control-less NAVIGATE with navigation is MAGIC_LINK only when it is bound to the artifact: actionId and
 *   navigationRef equal mailboxMagicLinkVerificationIdentity(verificationArtifactRef). This binding is new on KNOWN
 *   (old-route change for owner sign-off, A4/D7); the worker's own synthesized action always satisfies it.
 */
export function emailVerificationSubmitShape(
  state: StructuredPageState,
  selectedActionId: string,
  verificationArtifactRef: string | null | undefined,
  route: EmailVerificationRoute,
): EmailVerificationShape | null {
  if (state.stage !== "VERIFYING_EMAIL") return null;
  return route === "CANDIDATE"
    ? candidateShape(state, selectedActionId, verificationArtifactRef)
    : knownShape(state, selectedActionId, verificationArtifactRef);
}

function candidateShape(state: StructuredPageState, selectedActionId: string, verificationArtifactRef: string | null | undefined): EmailVerificationShape | null {
  const submits = state.actions.filter((action) => action.derivedIntent === "EMAIL_VERIFICATION_SUBMIT");
  if (submits.length !== 1 || submits[0]!.actionId !== selectedActionId) return null;
  if (state.actions.filter((action) => action.actionId === selectedActionId).length !== 1) return null;
  const action = submits[0]!;
  if (action.valueRef !== null || action.evidenceRefs.length === 0) return null;
  if (action.tool === "NAVIGATE") {
    if (action.controlId !== null || !action.navigation || action.navigation.path !== MAILBOX_MAGIC_LINK_NAVIGATION_PATH
      || action.semanticFamily !== MAILBOX_MAGIC_LINK_SEMANTIC_FAMILY || state.session.emailVerification !== "LINK_AVAILABLE"
      || typeof verificationArtifactRef !== "string" || !ARTIFACT_REF.test(verificationArtifactRef)) return null;
    const identity = mailboxMagicLinkVerificationIdentity(verificationArtifactRef);
    const evidence = state.evidence.filter((item) => item.ref === identity.evidenceRef);
    return action.actionId === identity.actionId && action.navigationRef === identity.evidenceRef
      && action.evidenceRefs.length === 1 && action.evidenceRefs[0] === identity.evidenceRef
      && evidence.length === 1 && evidence[0]!.digest === identity.evidenceDigest ? "MAGIC_LINK" : null;
  }
  if (action.tool !== "CLICK" || !action.controlId || action.navigation !== null || state.session.emailVerification !== "CODE_AVAILABLE") return null;
  const controls = state.controls.filter((control) => control.controlId === action.controlId);
  if (controls.length !== 1 || !controls[0]!.surfaceId || controls[0]!.disabled || !controls[0]!.capabilities.includes("CLICK")) return null;
  const surfaceId = controls[0]!.surfaceId;
  const surfaces = state.surfaces.filter((surface) => surface.surfaceId === surfaceId);
  if (surfaces.length !== 1) return null;
  const surface = surfaces[0]!;
  if (!surface.active || surface.role !== "VERIFICATION" || surface.blockers.length !== 0
    || surface.commit.kind !== "NATIVE_FORM" || surface.method !== "POST" || surface.commit.method !== "POST"
    || !surface.commit.sameOrigin || !surface.commit.current || surface.commit.evidenceRefs.length === 0) return null;
  // The artifact authorizes the fill as well as the submit. Preserve the actual empty state and its one outstanding
  // required code; a completed control is too late for candidate admission. KNOWN remains below unchanged.
  const codeControls = state.controls.filter((control) => control.semanticRole === "EMAIL_VERIFICATION_CODE");
  if (codeControls.length !== 1) return null;
  const code = codeControls[0]!;
  if (code.surfaceId !== surfaceId || code.kind !== "INPUT" || code.disabled || code.ariaState.readonly
    || !code.capabilities.includes("FILL") || code.completion !== "EMPTY"
    || code.validation.some(item => item.blocking && item.code !== "REQUIRED")) return null;
  const required = state.controls.filter(control => control.surfaceId === surfaceId && control.required && !control.disabled && control.kind !== "BUTTON");
  if (required.some(control => control !== code && !["SATISFIED", "PRESENT", "CHECKED"].includes(control.completion))) return null;
  const outstanding = code.required ? 1 : 0;
  if (surface.readiness.required !== required.length || surface.readiness.satisfied !== required.length - outstanding
    || surface.readiness.blocking !== outstanding || surface.readiness.commitAvailable !== (outstanding === 0)) return null;
  if (state.controls.some(control => control.surfaceId === surfaceId && control !== code && control.validation.some(item => item.blocking))) return null;
  const fills = state.actions.filter(item => item.tool === "FILL" && item.valueRef === "EMAIL_VERIFICATION_CODE");
  if (fills.length !== 1 || fills[0]!.controlId !== code.controlId) return null;
  return "OTP";
}

function knownShape(state: StructuredPageState, selectedActionId: string, verificationArtifactRef: string | null | undefined): EmailVerificationShape | null {
  const matches = state.actions.filter((action) => action.actionId === selectedActionId);
  if (matches.length !== 1) return null;
  const action = matches[0]!;
  if (action.derivedIntent !== "EMAIL_VERIFICATION_SUBMIT" || action.evidenceRefs.length === 0) return null;
  if (!["PENDING", "CODE_AVAILABLE", "LINK_AVAILABLE"].includes(state.session.emailVerification)) return null;
  if (action.controlId) {
    const controls = state.controls.filter((control) => control.controlId === action.controlId);
    if (controls.length !== 1 || controls[0]!.disabled || !controls[0]!.capabilities.includes("CLICK")) return null;
    const surfaceId = controls[0]!.surfaceId;
    if (surfaceId) {
      const surfaces = state.surfaces.filter((surface) => surface.surfaceId === surfaceId);
      if (surfaces.length !== 1 || !surfaces[0]!.active) return null;
    }
    return "OTP";
  }
  if (action.tool !== "NAVIGATE" || !action.navigation) return null;
  if (typeof verificationArtifactRef !== "string" || !ARTIFACT_REF.test(verificationArtifactRef)) return null;
  const identity = mailboxMagicLinkVerificationIdentity(verificationArtifactRef);
  return action.actionId === identity.actionId && action.navigationRef === identity.evidenceRef ? "MAGIC_LINK" : null;
}

/**
 * What PrismaPlacementFulfillmentRepository.verificationResourceContext(workRef, workerId) returns: the fulfillment's
 * own mailbox reservation, read server-side, never from the worker. The first eleven fields are its return at base
 * 6bc1b50 (platform-placement-fulfillment-durable.ts:3628); P2B adds the rest.
 *
 * The context exists only for a RUNNING VERIFY_EMAIL claim of a fulfillment in VERIFICATION_REQUIRED whose reservation
 * is the usable one. Two refusals are distinct (LEAD DECISIONS D2, D6, D14; lane 96250e3):
 * - EMAIL_VERIFICATION_RESERVATION_ENDED: the reservation is owned and correctly bound (receipt, broker reservation,
 *   execution hash, same site as the page) but has simply run out: expired (outside the bounded submitted-login
 *   recovery window), cancelled or consumed, or `reservationUsableUntil` is at most 5 s away (the production backend
 *   refuses waits under 5 s). Nothing can arrive through it any more, so the run stops on the same attempt with the
 *   ENDED cleanup (lease released, reservation cancelled, credential kept, EmailAccount.status unchanged, no
 *   successor), never a retry into it. Only a mail wait distinguishes ENDED; admission keeps the single INVALID.
 * - EMAIL_VERIFICATION_RESERVATION_INVALID: a binding failure: no such lifecycle or receipt, another site, no broker
 *   reservation or execution hash, or (D2) the poll's reservation is not this context's usable lifecycle. A final
 *   stop with no cleanup.
 */
export type VerificationResourceContext = Readonly<{
  runId: string;
  fulfillmentRef: FulfillmentRef;
  /** Salt of the artifact id (mailboxVerificationArtifactId) and the broker's runId for this reservation. */
  executionOperationHash: string;
  brokerReservationId: string;
  /** RegistrationMailReservationLifecycle.id: the one reservation the wait polls through (D2), never "the mailbox's
   * newest ACTIVE lifecycle". */
  reservationLifecycleId: string;
  siteId: string;
  /** EmailAccount.id of the reserved mailbox. */
  mailboxId: string;
  /** The reserved recipient, trimmed and lower-cased; mail to any other address is not this reservation's. */
  recipient: string;
  /** Receipt freshnessAfter: mail dated earlier is stale. */
  since: Date;
  /** Receipt allowedHosts: the only hosts a link may point to. */
  allowedHosts: string[];
  /** The fulfillment's latest page state. */
  pageState: StructuredPageState;
  /** The site domain the reservation was made for (the receipt's site); the poll classifies relatedness and
   * same-site links with this domain (D2). */
  domain: string;
  /** The instant the reservation stops being usable: its expiresAt, or the bounded recovery's authorization expiry.
   * A wait is capped at the time left; at or past it the answer is RESERVATION_ENDED. */
  reservationUsableUntil: Date;
  route: EmailVerificationRoute;
  /** admittedEmailVerificationShapes(route, declared, knownProven): empty means the wait answers
   * VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED before polling; an artifact of a kind not listed is answered
   * VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED with no ISSUED event and no value (D6). On the KNOWN route
   * (narrowed only by a stored served declaration, decision Q8) both refusals are VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN. */
  admittedShapes: ReadonlyArray<EmailVerificationShape>;
}>;

/** Family 11 (ACTIVATION_ONLY) only: a verification resource context that reads through the owner's
 * AccountActivationAuthorization. VerificationResourceContext itself stays exactly main's field set; an ordinary context
 * never carries `activation`. */
export type ActivationVerificationResourceContext = VerificationResourceContext & Readonly<{
  activation: Readonly<{ authorizationId: string; domain: string; mailWaitWorkRef: string | null }>;
}>;

/** True only for a context whose `activation` is a non-null object with a string authorizationId. */
export function isActivationVerificationResourceContext(context: VerificationResourceContext): context is ActivationVerificationResourceContext {
  const activation = (context as { activation?: unknown } | null | undefined)?.activation;
  return typeof activation === "object" && activation !== null && typeof (activation as { authorizationId?: unknown }).authorizationId === "string";
}

/** What admission alone knows when it calls the binder: inside its transaction, after the PREPARED intent row exists. */
export type EmailVerificationAdmissionContext = Readonly<{
  /** The intent just created in this transaction; the CLAIMED event names it. */
  mutationIntentRef: string;
  /** emailVerificationSubmitShape of the admitted state, already checked against the route's admitted shapes. */
  shape: EmailVerificationShape;
  /** The route admission's own fence resolved from the attempt read in this transaction. */
  route: EmailVerificationRoute;
}>;

/**
 * The admission option (PrismaMutationAdmission.admit(input, { bindEmailVerificationTx })). Admission calls it for
 * EMAIL_VERIFICATION_SUBMIT only, inside the admission transaction after the intent row exists, so any refusal (a
 * ConflictException with a code from EMAIL_VERIFICATION_TERMINAL_CODES) rolls the intent back with it. Without this
 * option, or without the artifact ref, admission refuses EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED on every route.
 * The authority builds it from its validated request (EmailVerificationBindInput minus the admission context), so the
 * transient value never passes through admission.
 */
export type BindEmailVerificationTx = (tx: Prisma.TransactionClient, context: EmailVerificationAdmissionContext) => Promise<void>;

/**
 * Full input of the binder P2B implements (bindEmailVerificationArtifactTx; design section 4.2 steps 1-10):
 * the authority's validated request plus EmailVerificationAdmissionContext.
 */
export type EmailVerificationBindInput = Readonly<{
  runId: string;
  workRef: string;
  fulfillmentRef: string;
  /** PlatformRun.siteId: ISSUED v2 siteId, the credential and the receipt must all name it (steps 2, 5). */
  siteId: string;
  mutationIntentRef: string;
  /** 24 lowercase hex, the ISSUED artifactId (steps 1, 2, 9, 10). */
  verificationArtifactRef: string;
  /** The transient link or code, 1..4096 chars. Compared through mailboxVerificationArtifactId with the
   * reservation's executionOperationHash (step 6) and, for a link, against canonicalOrigin and the receipt's
   * allowedHosts (step 7); never stored, logged or echoed. */
  verificationValue: string;
  shape: EmailVerificationShape;
  /** CANDIDATE adds the lineage check (step 8): this run's own settled REGISTRATION_SUBMIT. */
  route: EmailVerificationRoute;
  /** The accepted intent's canonical origin (`https://<domain>`); a magic link must stay on it exactly (step 7). */
  canonicalOrigin: string;
  /** Trusted server clock for the reservation usability rule (step 4). */
  now: Date;
}>;
