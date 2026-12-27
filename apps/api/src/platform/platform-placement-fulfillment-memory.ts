import { parseCanonicalStructuredPageState } from "@veriflow/shared";
import { assertSecretSafeEnvelope, boundedRef, contentHash, deepFreeze, digest } from "./platform-placement-fulfillment-envelope";
import { FulfillmentReducer } from "./platform-placement-fulfillment-reducer";
import type {
  FulfillmentEvent,
  FulfillmentRef,
  FulfillmentView,
  FulfillmentWorkAdapter,
  FulfillmentWorkFact,
  InternalFulfillment,
  MaterializePlacementIntentInput,
  MaterializedPlacementIntent,
  OrdinaryWork,
  PlacementFulfillment,
  PlacementIntentRef,
  WorkKind,
  WorkRef,
} from "./platform-placement-fulfillment-contract";

type LegacyTerminalProjection = Readonly<{
  fulfillmentRef: FulfillmentRef;
  receiptId: string;
  resultKind: "VERIFIED_PUBLIC" | "READONLY_RESEARCH_COMPLETE" | "ACCOUNT_PROVEN" | "STOPPED";
  publicUrl: string | null;
  evidenceId: string | null;
  projectedFromEventRef: string;
}>;

class InMemoryFulfillmentStore {
  readonly intents = new Map<PlacementIntentRef, MaterializedPlacementIntent>();
  readonly intentKeys = new Map<string, PlacementIntentRef>();
  readonly fulfillments = new Map<FulfillmentRef, InternalFulfillment>();
  readonly fulfillmentByIntent = new Map<PlacementIntentRef, FulfillmentRef>();
  readonly workItems = new Map<WorkRef, OrdinaryWork>();
  readonly queue: Array<Readonly<{ workRef: WorkRef }>> = [];
  readonly events: FulfillmentEvent[] = [];
  readonly legacyProjections = new Map<FulfillmentRef, LegacyTerminalProjection>();
}

export class PlacementIntentIntake {
  constructor(private readonly store: InMemoryFulfillmentStore, private readonly now: () => Date = () => new Date()) {}

  async materialize(raw: MaterializePlacementIntentInput): Promise<PlacementIntentRef> {
    const input = validateIntent(raw);
    const immutableHash = digest(input);
    const existingRef = this.store.intentKeys.get(input.idempotencyKey);
    if (existingRef) {
      const existing = this.store.intents.get(existingRef)!;
      if (existing.immutableHash !== immutableHash) throw new Error("PLACEMENT_INTENT_IDEMPOTENCY_CONFLICT");
      return existingRef;
    }
    const ref = `placement-intent:${digest({ idempotencyKey: input.idempotencyKey })}` as PlacementIntentRef;
    const materialized = deepFreeze({ ...input, ref, createdAt: this.now().toISOString(), immutableHash });
    this.store.intents.set(ref, materialized);
    this.store.intentKeys.set(input.idempotencyKey, ref);
    return ref;
  }
}

class DurablePlacementFulfillment implements PlacementFulfillment {
  constructor(private readonly store: InMemoryFulfillmentStore) {}

  async ensure(intentRef: PlacementIntentRef): Promise<FulfillmentRef> {
    const intent = this.store.intents.get(intentRef);
    if (!intent) throw new Error("PLACEMENT_INTENT_NOT_FOUND");
    const existing = this.store.fulfillmentByIntent.get(intentRef);
    if (existing) return existing;

    const ref = `fulfillment:${digest({ intentRef })}` as FulfillmentRef;
    const receiptId = `receipt:${digest({ ref, version: 0 })}`;
    const initial = deepFreeze({
      ref,
      intentRef,
      version: 0,
      milestone: "ACCEPTED",
      receiptId,
      spentUsd: 0,
      result: null,
      accountRoute: null,
      latestPageState: null,
      accountState: "NONE",
      placementState: "NONE",
      credentialRef: null,
      authStateRef: null,
      mailboxLeaseRef: null,
      verificationMailMissing: false,
      pendingReconciliation: null,
      candidatePublicUrl: null,
      traceCandidateRef: null,
    } satisfies InternalFulfillment);
    this.store.fulfillments.set(ref, initial);
    this.store.fulfillmentByIntent.set(intentRef, ref);
    this.store.events.push(deepFreeze({
      ref: `fulfillment-event:${digest({ ref, sequence: 0 })}`,
      fulfillmentRef: ref,
      sequence: 0,
      kind: "FULFILLMENT_ACCEPTED",
      inputHash: contentHash({ intentRef, immutableIntentHash: intent.immutableHash, policyVersion: intent.policyVersion }),
      outputHash: contentHash(initial),
      payload: { intentRef, immutableIntentHash: intent.immutableHash, policyVersion: intent.policyVersion },
    }));
    const workRef = workIdentity(ref, "OBSERVE_CURRENT_STATE", 1);
    this.store.workItems.set(workRef, deepFreeze({
      ref: workRef,
      fulfillmentRef: ref,
      kind: "OBSERVE_CURRENT_STATE",
      generation: 1,
      policyVersion: intent.policyVersion,
      inputHash: workInputHash(initial, "OBSERVE_CURRENT_STATE", intent.policyVersion),
      state: "QUEUED",
      deliveryAttempts: 0,
    }));
    this.store.queue.push(deepFreeze({ workRef }));
    return ref;
  }

  async inspect(ref: FulfillmentRef): Promise<FulfillmentView> {
    const value = this.store.fulfillments.get(ref);
    if (!value) throw new Error("FULFILLMENT_NOT_FOUND");
    return value.result
      ? deepFreeze({ state: "SETTLED", ref, receiptId: value.receiptId, spentUsd: value.spentUsd, result: value.result })
      : deepFreeze({ state: "PROCESSING", ref, milestone: value.milestone, receiptId: value.receiptId, spentUsd: value.spentUsd });
  }
}

export class StructuredPageObserver {
  accept(input: unknown) { return parseCanonicalStructuredPageState(input); }
}

export class WorkCoordinator {
  constructor(
    private readonly store: InMemoryFulfillmentStore,
    private readonly adapter: FulfillmentWorkAdapter,
    private readonly reducer = new FulfillmentReducer(),
    private readonly observer = new StructuredPageObserver(),
  ) {}

  async drainOne(): Promise<boolean> {
    const envelope = this.store.queue.shift();
    if (!envelope) return false;
    const work = this.store.workItems.get(envelope.workRef);
    if (!work || work.state === "SETTLED") return true;
    if (work.state !== "QUEUED") throw new Error("WORK_ALREADY_CLAIMED");
    if (work.deliveryAttempts >= 2) throw new Error("WORK_DELIVERY_RECOVERY_EXHAUSTED");
    const claimed = deepFreeze({ ...work, state: "CLAIMED" as const, deliveryAttempts: work.deliveryAttempts + 1 });
    this.store.workItems.set(work.ref, claimed);
    const current = this.store.fulfillments.get(work.fulfillmentRef);
    if (!current) throw new Error("FULFILLMENT_NOT_FOUND");
    if (current.result) {
      this.store.workItems.set(work.ref, deepFreeze({ ...claimed, state: "SETTLED" as const }));
      return true;
    }
    const intent = this.store.intents.get(current.intentRef);
    if (!intent) throw new Error("PLACEMENT_INTENT_NOT_FOUND");
    const rawFact = await this.adapter.execute({
      work: claimed,
      intent,
      current: {
        milestone: current.milestone,
        version: current.version,
        accountRoute: current.accountRoute,
        accountState: current.accountState,
        placementState: current.placementState,
        latestPageState: current.latestPageState,
        credentialRef: current.credentialRef,
        authStateRef: current.authStateRef,
        mailboxLeaseRef: current.mailboxLeaseRef,
        verificationMailMissing: current.verificationMailMissing ?? false,
        pendingReconciliation: current.pendingReconciliation,
        candidatePublicUrl: current.candidatePublicUrl,
      },
    });
    assertSecretSafeEnvelope(rawFact, "WORK_FACT_SECRET_DETECTED");
    const fact = canonicalizeWorkFact(rawFact, this.observer);
    assertWorkFactMatchesKind(work.kind, fact);
    const reduced = this.reducer.reduce(current, fact);
    this.store.fulfillments.set(current.ref, reduced.state);
    this.store.workItems.set(work.ref, deepFreeze({ ...claimed, state: "SETTLED" as const }));
    const event = deepFreeze({
      ref: `fulfillment-event:${digest({ ref: current.ref, sequence: reduced.state.version, kind: fact.kind })}`,
      fulfillmentRef: current.ref,
      sequence: reduced.state.version,
      kind: fact.kind,
      inputHash: work.inputHash,
      outputHash: contentHash(fact),
      payload: fact,
    } satisfies FulfillmentEvent);
    this.store.events.push(event);
    if (reduced.state.result && !this.store.legacyProjections.has(current.ref)) {
      const verified = reduced.state.result.kind === "VERIFIED_PUBLIC" ? reduced.state.result : null;
      this.store.legacyProjections.set(current.ref, deepFreeze({
        fulfillmentRef: current.ref,
        receiptId: reduced.state.receiptId,
        resultKind: reduced.state.result.kind,
        publicUrl: verified?.publicUrl ?? null,
        evidenceId: verified?.evidenceId ?? null,
        projectedFromEventRef: event.ref,
      }));
    }
    if (reduced.next) this.publish(reduced.state, intent, reduced.next);
    return true;
  }

  async drain(limit = 32): Promise<number> {
    let completed = 0;
    while (completed < limit && await this.drainOne()) completed += 1;
    if (this.store.queue.length) throw new Error("WORK_DRAIN_LIMIT_EXCEEDED");
    return completed;
  }

  recoverClaims(): number {
    let recovered = 0;
    for (const [ref, work] of this.store.workItems) {
      if (work.state !== "CLAIMED") continue;
      if (work.deliveryAttempts >= 2) throw new Error("WORK_DELIVERY_RECOVERY_EXHAUSTED");
      this.store.workItems.set(ref, deepFreeze({ ...work, state: "QUEUED" as const }));
      if (!this.store.queue.some((item) => item.workRef === ref)) this.store.queue.push(deepFreeze({ workRef: ref }));
      recovered += 1;
    }
    return recovered;
  }

  redeliver(ref: WorkRef) {
    if (!this.store.workItems.has(ref)) throw new Error("WORK_NOT_FOUND");
    this.store.queue.push(deepFreeze({ workRef: ref }));
  }

  private publish(current: InternalFulfillment, intent: MaterializedPlacementIntent, kind: WorkKind) {
    const generation = current.version + 1;
    const ref = workIdentity(current.ref, kind, generation);
    if (this.store.workItems.has(ref)) return;
    this.store.workItems.set(ref, deepFreeze({
      ref,
      fulfillmentRef: current.ref,
      kind,
      generation,
      policyVersion: intent.policyVersion,
      inputHash: workInputHash(current, kind, intent.policyVersion),
      state: "QUEUED" as const,
      deliveryAttempts: 0,
    }));
    this.store.queue.push(deepFreeze({ workRef: ref }));
  }
}

function canonicalizeWorkFact(fact: FulfillmentWorkFact, observer: StructuredPageObserver): FulfillmentWorkFact {
  if ("pageState" in fact) {
    return deepFreeze({ ...fact, pageState: observer.accept(fact.pageState) } as FulfillmentWorkFact);
  }
  return deepFreeze(fact);
}

function assertWorkFactMatchesKind(work: WorkKind, fact: FulfillmentWorkFact) {
  if (fact.kind === "WORK_STOPPED") return;
  if (fact.kind === "MUTATION_DISPATCH_UNCERTAIN" || fact.kind === "MUTATION_DISPATCH_NOT_STARTED") {
    const owner: Readonly<Record<typeof fact.operation, WorkKind>> = {
      REGISTRATION_SUBMIT: "REGISTER",
      EMAIL_VERIFICATION_SUBMIT: "VERIFY_EMAIL",
      LOGIN_SUBMIT: "CLEAN_LOGIN",
      PLACEMENT_WRITE: "PLACE",
    };
    if (owner[fact.operation] !== work) throw new Error("WORK_FACT_KIND_INVALID");
    return;
  }
  const allowed: Readonly<Record<WorkKind, readonly FulfillmentWorkFact["kind"][]>> = {
    OBSERVE_CURRENT_STATE: ["OBSERVATION_COMPLETED", "READONLY_RESEARCH_COMPLETED"],
    CLEAN_LOGIN: ["CLEAN_LOGIN_COMPLETED", "EXISTING_ACCOUNT_REJECTED"],
    REGISTER: ["REGISTRATION_COMPLETED"],
    VERIFY_EMAIL: ["EMAIL_VERIFICATION_COMPLETED"],
    PLACE: ["PLACEMENT_COMPLETED"],
    VERIFY_PUBLIC: ["PUBLIC_VERIFICATION_COMPLETED", "PUBLIC_VERIFICATION_TRANSIENT"],
    RECONCILE: ["RECONCILIATION_COMPLETED", "PUBLIC_VERIFICATION_COMPLETED"],
  };
  if (!allowed[work].includes(fact.kind)) throw new Error("WORK_FACT_KIND_INVALID");
}

export function createInMemoryPlacementFulfillmentRuntime(options: { now?: () => Date; workAdapter?: FulfillmentWorkAdapter } = {}) {
  const store = new InMemoryFulfillmentStore();
  const workAdapter = options.workAdapter ?? {
    execute: async () => { throw new Error("FULFILLMENT_WORK_ADAPTER_NOT_CONFIGURED"); },
  } satisfies FulfillmentWorkAdapter;
  return {
    intake: new PlacementIntentIntake(store, options.now),
    fulfillment: new DurablePlacementFulfillment(store) as PlacementFulfillment,
    worker: new WorkCoordinator(store, workAdapter),
    pendingQueuePayloads: () => store.queue.map((item) => ({ ...item })),
    snapshot: () => ({
      intents: [...store.intents.values()],
      fulfillments: [...store.fulfillments.values()],
      workItems: [...store.workItems.values()],
      events: [...store.events],
      legacyProjections: [...store.legacyProjections.values()],
    }),
  };
}

function validateIntent(input: MaterializePlacementIntentInput): MaterializePlacementIntentInput {
  assertSecretSafeEnvelope(input, "PLACEMENT_INTENT_SECRET_DETECTED");
  for (const [name, value] of Object.entries({
    idempotencyKey: input.idempotencyKey,
    siteId: input.siteId,
    candidateId: input.candidateId,
    domain: input.domain,
    executionGrantId: input.executionGrantId,
    policyVersion: input.policyVersion,
    createdByRef: input.createdByRef,
  })) boundedRef(value, name);
  if (input.cohortId !== null) boundedRef(input.cohortId, "cohortId");
  if (!/^[a-f0-9]{40}$/u.test(input.releaseSha)) throw new Error("PLACEMENT_INTENT_RELEASE_INVALID");
  const domain = input.domain.trim().toLowerCase().replace(/\.$/u, "");
  let origin: URL;
  let target: URL;
  try { origin = new URL(input.canonicalOrigin); target = new URL(input.targetLink.url); }
  catch { throw new Error("PLACEMENT_INTENT_URL_INVALID"); }
  if (origin.protocol !== "https:" || origin.origin !== input.canonicalOrigin || origin.pathname !== "/" || origin.search || origin.hash
    || origin.username || origin.password || origin.port || origin.hostname !== domain) throw new Error("PLACEMENT_INTENT_ORIGIN_INVALID");
  if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) throw new Error("PLACEMENT_INTENT_TARGET_INVALID");
  boundedRef(input.targetLink.id, "targetLink.id");
  if (!["plain_url", "anchor_html", "anchor_markdown", "anchor_bbcode"].includes(input.targetLink.linkFormat)) throw new Error("PLACEMENT_INTENT_LINK_FORMAT_INVALID");
  const normalizedAnchor = input.targetLink.anchor?.trim() || null;
  const normalizedDescription = input.targetLink.description?.trim() || null;
  const normalizedTitle = input.targetLink.title?.trim() || null;
  const normalizedRenderedContent = input.targetLink.renderedContent?.trim() || null;
  if (normalizedAnchor && normalizedAnchor.length > 256) throw new Error("PLACEMENT_INTENT_ANCHOR_INVALID");
  if (normalizedDescription && (normalizedDescription.length > 8_000 || normalizedDescription.includes("\0"))) throw new Error("PLACEMENT_INTENT_DESCRIPTION_INVALID");
  if (normalizedTitle && (normalizedTitle.length > 256 || normalizedTitle.includes("\0"))) throw new Error("PLACEMENT_INTENT_TITLE_INVALID");
  if (normalizedRenderedContent && (normalizedRenderedContent.length > 16_000 || normalizedRenderedContent.includes("\0") || !normalizedRenderedContent.includes(input.targetLink.url))) throw new Error("PLACEMENT_INTENT_RENDERED_CONTENT_INVALID");
  if (input.placementApproval) {
    if (![input.placementApproval.snapshotHash, input.placementApproval.contentHash].every((value) => /^[a-f0-9]{64}$/u.test(value))
      || !input.placementApproval.approvalRef.trim() || input.placementApproval.approvalRef.length > 256
      || !sameDomainHttps(input.placementApproval.contextUrl, domain)) throw new Error("PLACEMENT_INTENT_APPROVAL_INVALID");
    if (!normalizedRenderedContent) throw new Error("PLACEMENT_INTENT_APPROVAL_CONTENT_REQUIRED");
  }
  if (input.targetLink.linkFormat !== "plain_url" && !normalizedAnchor) throw new Error("PLACEMENT_INTENT_ANCHOR_REQUIRED");
  for (const [name, value, max] of [
    ["budget.intentUsd", input.budget.intentUsd, 100],
    ["budget.cohortUsd", input.budget.cohortUsd, 1_000],
    ["budget.modelRequestUsd", input.budget.modelRequestUsd, 0.26],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0 || value > max) throw new Error(`${name.toUpperCase().replace(/\./gu, "_")}_INVALID`);
  }
  return deepFreeze({
    ...input,
    domain,
    targetLink: { ...input.targetLink, anchor: normalizedAnchor, description: normalizedDescription, title: normalizedTitle, renderedContent: normalizedRenderedContent },
    ...(input.placementApproval ? { placementApproval: { ...input.placementApproval, approvalRef: input.placementApproval.approvalRef.trim() } } : {}),
  });
}

function sameDomainHttps(value: string, domain: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash
      && url.hostname.toLowerCase().replace(/\.$/u, "") === domain;
  } catch { return false; }
}

function workIdentity(ref: FulfillmentRef, kind: WorkKind, generation: number): WorkRef {
  return `work:${digest({ ref, kind, generation })}` as WorkRef;
}

function workInputHash(current: InternalFulfillment, kind: WorkKind, policyVersion: string) {
  return contentHash({ fulfillmentRef: current.ref, eventVersion: current.version, kind, policyVersion, stateReceiptId: current.receiptId });
}
