import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ConfigService } from "../../../api/node_modules/@nestjs/config";
import { PlatformFlagsService } from "../../../api/src/platform/platform-flags";
import { PlatformAnonymousEnrichmentService } from "../../../api/src/platform/platform-anonymous-enrichment.service";
import { PlatformSiteEvidencePackageService } from "../../../api/src/platform/platform-site-evidence-package.service";
import { PlatformAcceptedEvidenceMaterializerService } from "../../../api/src/platform/platform-accepted-evidence-manifest.service";
import { PlatformEvidenceAggregationService } from "../../../api/src/platform/platform-evidence-aggregation.service";
import { ExecutionPlanner } from "../../../api/src/platform/platform-placement-fulfillment-planning";
import { extractWorkerStructuredPageState, restateWorkerStructuredPageState } from "../../../worker/src/browser-structured-page-state";
import { toSafeAccessibleName, type StructuredPageState, computeStructuredPageStateHashes } from "../../../../packages/shared/dist/index.js";
import { acceptedEventId, contentHash, fulfillmentIdentity, initialState, requestedWork, parseWork, canonicalFact, settledEventId, stateEventId, toView } from "../../../api/src/platform/placement-fulfillment-durable-internal";
import { registrationPlanFromCurrentState } from "../../../api/src/platform/platform-fulfillment-registration-resource.service";
import { FulfillmentReducer } from "../../../api/src/platform/platform-placement-fulfillment-reducer";
import { assertSecretSafeEnvelope } from "../../../api/src/platform/platform-placement-fulfillment-envelope";
import { emailVerificationFactWithProofTx, PrismaPlacementFulfillmentRepository } from "../../../api/src/platform/platform-placement-fulfillment-durable";
import { classifyShortCodeOccurrences, loadShortCodeProofs, scanDatabaseShortCode } from "./leak-scan";
import { NATIVE_FACTS_BY_WORK, sourceRecordSnapshot, sourceRecords, sourceEventRecords } from "./fulfillment-reference-provenance";
import { nativeDigest, nativeEventProofs } from "./native-event-provenance";
import { retainedRegistrationPlan } from "./registration-plan-provenance";
import * as nativeProvenance from "./native-event-provenance";
import { parseVNextAdapterCandidateDraft } from "../../../api/src/platform/platform-vnext-adapter-candidate-contract";
import { planVNextCandidateSemanticReplay } from "../../../api/src/platform/platform-vnext-semantic-adapter";
import { compileAdapterResearchCandidate } from "../../../api/src/platform/platform-adapter-factory-batch";
import { createSiteEvidencePackage } from "../../../api/src/platform/platform-research-batch-evidence";
import { ownedMetadataProofs, metadataDigest, fixturePermissionData } from "./owned-metadata-provenance";
import { MAIL_WAIT_REASONS, MAIL_WAIT_RESULT_KINDS, MAIL_WAIT_STAGES } from "../../../api/src/worker/mail-wait-diagnostic";

// Fixed structural namespace sentinel: no OTP, fixture value, identifier or hash is selected/conditioned to contain
// a decimal code. The separate unchanged failed-database proof uses the original five-digit matrix value.
const SENTINEL = "fulfillment:";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
function specimen() {
  const run = { id: "reference-run", intentId: "reference-attempt", siteId: "reference-site", cohortId: "reference-conveyor", policyVersion: "reference-policy", sourceLane: "VNEXT", entityId: "reference-target" };
  const attempt = { id: run.intentId, platformRunId: run.id, siteId: run.siteId, conveyorId: run.cohortId, targetLinkId: run.entityId, domain: "reference.test" };
  const ref = fulfillmentIdentity(run.intentId);
  expect(ref === `fulfillment:${nativeDigest({ intentRef: run.intentId })}`).toBe(true);
  const intent = { ref: run.intentId, siteId: run.siteId, cohortId: run.cohortId, policyVersion: run.policyVersion, domain: "reference.test", canonicalOrigin: "https://reference.test", targetLink: { id: run.entityId } } as any;
  const header = { runId: run.id, writerId: "platform-placement-fulfillment-durable", sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion };
  const events: any[] = [];
  const add = (id: string, eventType: string, payload: any) => { const event = { ...header, id, eventType, payload, sequence: events.length + 1 }; events.push(event); return event; };
  let state = initialState(ref, run.intentId as never);
  const accepted = add(acceptedEventId(ref), "FULFILLMENT_ACCEPTED", { schemaVersion: "placement-fulfillment-durable/v1", intent, state });
  const body: any = { schemaVersion: "structured-page-state/v1", observationId: "reference-observation", capturedAt: "2026-10-27T12:00:00.000Z", site: { siteId: run.siteId, canonicalHost: "reference.test", location: { scheme: "https", origin: "https://reference.test", path: "/register", pathClass: "REGISTER", queryKeys: [] } }, stage: "REGISTERING", page: { kind: "REGISTRATION", frameworkHints: [], dialogs: [] }, session: { contextGeneration: 1, mode: "ANONYMOUS", credentialPath: "NONE", auth: "UNPROVEN", emailVerification: "NOT_REQUIRED" }, surfaces: [], controls: [], actions: [], blockers: [], progress: { businessCheckpoint: "REGISTRATION_PREFILL_READY", completedSemanticActions: [], failedTransitionIds: [], materialTransition: false, registrationSubmitOutcome: "NOT_ATTEMPTED", placementPersistence: "NOT_STARTED" }, evidence: [] };
  const pageState = { ...body, hashes: computeStructuredPageStateHashes(body, null) };
  const reducer = new FulfillmentReducer();
  function request(kind: any) { const work = requestedWork(state, intent, kind); add(work.ref, "FULFILLMENT_WORK_REQUESTED", { schemaVersion: "fulfillment-work/v1", work }); return work; }
  function settle(work: any, fact: any) { const reduced = reducer.reduce(state, fact); state = reduced.state; const event = add(settledEventId(work.ref), "FULFILLMENT_WORK_SETTLED", { schemaVersion: "fulfillment-work-settlement/v1", workRef: work.ref, generation: work.generation, inputHash: work.inputHash, outputHash: contentHash(fact), fact, view: toView(state) }); add(stateEventId(ref, state.version), "FULFILLMENT_STATE", { schemaVersion: "placement-fulfillment-state/v1", fulfillmentRef: ref, state }); return event; }
  const observe = request("OBSERVE_CURRENT_STATE");
  settle(observe, { kind: "OBSERVATION_COMPLETED", pageState, accountRoute: "FRESH_REGISTRATION", registrationPrefillReady: true, existingCredentialRef: null });
  const registration = request("REGISTER");
  const registrationPage = structuredClone(pageState); registrationPage.observationId = "reference-registration-observation"; { const {hashes,...body}=registrationPage;registrationPage.hashes=computeStructuredPageStateHashes(body,null); }
  add(`fulfillment_sps_${nativeDigest({workRef:registration.ref,observationId:registrationPage.observationId,executionStateHash:registrationPage.hashes.executionStateHash})}`,"STRUCTURED_PAGE_STATE",registrationPage);
  const credentialId = "reference-credential";
  const authStateRef = `fulfillment_auth_${sha(`${ref}|${run.siteId}|${credentialId}`).slice(0, 40)}`;
  const preparedRef = `planning_attempt_${nativeDigest({ workRef: registration.ref, semanticStateHash: pageState.hashes.semanticStateHash, planType: "REGISTRATION" })}`;
  const prepared = add(preparedRef, "FULFILLMENT_PLANNING_PREPARED", { schemaVersion: "fulfillment-planning-prepared/v1", planningAttemptRef: preparedRef, workRef: registration.ref, fulfillmentRef: ref, planType: "REGISTRATION", semanticStateHash: pageState.hashes.semanticStateHash, sourceState: pageState });
  const plan = add(`planning_plan_${nativeDigest(preparedRef)}`, "ADAPTER_RESEARCH_PLAN", { schemaVersion: "adapter-research-plan/v1", planningAttemptRef: preparedRef, workRef: registration.ref, fulfillmentRef: ref, sourceState: pageState, planned: { source: "DETERMINISTIC", metrics: {plannerCalls:0,schemaRepairs:0,inputTokens:0,outputTokens:0,costUsd:0}, plan: { schemaVersion: "typed-execution-plan/v1", planId: "opaque-reference-plan", generation: registration.generation, goal: "VERIFIED_PUBLIC", planType: "REGISTRATION", basedOn: { observationId: pageState.observationId, semanticStateHash: pageState.hashes.semanticStateHash, executionStateHash: pageState.hashes.executionStateHash }, nodes: [{ nodeId: "reference-stop", kind: "STOP", disposition: "UNSUPPORTED", evidenceRefs: [] }], edges: [], exits: [], limits: { maxNodes: 16, maxAiRepairs: 1, maxProviderRetries: 1 } } } });
  settle(registration, { kind: "REGISTRATION_COMPLETED", pageState, credentialRef: credentialId, authStateRef, mailboxLeaseRef: "reference-reservation", mutationIntentRef: "registration-mutation", verificationRequired: true });
  const verification = request("VERIFY_EMAIL");
  const verificationPage = structuredClone(pageState); verificationPage.observationId = "reference-verification-observation"; verificationPage.stage="VERIFYING_EMAIL"; verificationPage.session.mode="CREDENTIAL_BOUND"; verificationPage.session.credentialPath="FRESH"; { const {hashes,...body}=verificationPage;verificationPage.hashes=computeStructuredPageStateHashes(body,null); }
  add(`fulfillment_sps_${nativeDigest({workRef:verification.ref,observationId:verificationPage.observationId,executionStateHash:verificationPage.hashes.executionStateHash})}`,"STRUCTURED_PAGE_STATE",verificationPage);
  const mutation = (id: string, operation: string, budgetReservationId: string) => ({ id, runId: run.id, conveyorAttemptId: attempt.id, siteId: run.siteId, cohortId: run.cohortId, fulfillmentRef: ref, writerId: "platform-mutation-admission", sourceLane: "VNEXT", policyVersion: "autonomous-vnext", operation, logicalMutationOrdinal: 1, idempotencyKey: `mutation:${sha(`${ref}:${operation}:1`)}`, budgetReservationId, observationId: operation === "REGISTRATION_SUBMIT" ? registrationPage.observationId : verificationPage.observationId, currentEvidenceHash: operation === "REGISTRATION_SUBMIT" ? registrationPage.hashes.executionStateHash : verificationPage.hashes.executionStateHash, contextGeneration: 1, targetLinkId: null, targetRef: null });
  const mutations = [mutation("registration-mutation", "REGISTRATION_SUBMIT", "registration-budget"), mutation("verification-mutation", "EMAIL_VERIFICATION_SUBMIT", "verification-budget")];
  const budgets = mutations.map(m => ({ id: m.budgetReservationId, intentRef: ref, runId: run.id, cohortId: run.cohortId, mutationIntentId: m.id, budgetScopeRef: run.cohortId, operation: m.operation, provider: "browser", ordinal: 1, policyVersion: m.policyVersion, reservationKey: `mutation-budget:${sha(m.id)}`, status: "COMMITTED", writerId: "platform-budget-ledger", sourceLane: "VNEXT", usageReceipt: { costState: "FREE", basis: "safety_intent", kind: "NON_PROVIDER_MUTATION_AUTHORITY", tariffVersion: "non-provider-authority-v1", fact:m.operation==="REGISTRATION_SUBMIT"?"REGISTRATION_COMPLETED":"EMAIL_VERIFICATION_COMPLETED" } }));
  const credential = { id: credentialId, runId: run.id, siteId: run.siteId, cohortId: run.cohortId, policyVersion: run.policyVersion, intentId: ref, mutationIntentId: mutations[0]!.id, writerId: "platform-fulfillment-registration-resource", sourceLane: "VNEXT", status: "submitted" };
  const artifactId = "a".repeat(24);
  const issued = add(`verification_artifact_${nativeDigest({ workRef: verification.ref, artifactId })}`, "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED", { schemaVersion: "fulfillment-verification-artifact/v2", fulfillmentRef: ref, workRef: verification.ref, artifactId, kind: "OTP", reservationLifecycleId: "reference-reservation", siteId: run.siteId });
  const claimed = add(`verification_artifact_claim_${nativeDigest({ artifactId }, 64)}`, "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED", { schemaVersion: "fulfillment-verification-artifact-claim/v1", fulfillmentRef: ref, workRef: verification.ref, artifactId, runId: run.id, mutationIntentRef: mutations[1]!.id, kind: "OTP", shape: "OTP", reservationLifecycleId: "reference-reservation" });
  const consumed = add(`verification_artifact_consumed_${nativeDigest({ workRef: verification.ref, artifactId })}`, "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED", { schemaVersion: "fulfillment-verification-artifact-consumption/v1", fulfillmentRef: ref, workRef: verification.ref, artifactId });
  // Correct source-only unit calibration: the stored successful fact must survive the actual email proof
  // normalizer, not merely the reducer. Protected browser/fixture/OTP/bank source values are unchanged.
  const verifiedPage=structuredClone(verificationPage);verifiedPage.observationId="reference-verified-observation";verifiedPage.capturedAt=new Date(Date.parse(verificationPage.capturedAt)+1).toISOString();verifiedPage.site.location.path="/profile";verifiedPage.site.location.pathClass="PROFILE";verifiedPage.page.kind="PROFILE";verifiedPage.session.emailVerification="VERIFIED";verifiedPage.progress.businessCheckpoint="EMAIL_VERIFIED";
  {const{hashes,...body}=verifiedPage;verifiedPage.hashes=computeStructuredPageStateHashes(body,null);}
  settle(verification, {kind:"EMAIL_VERIFICATION_COMPLETED",pageState:verifiedPage,mutationIntentRef:mutations[1]!.id,artifactRef:artifactId});
  const rows: any = { candidates: [], observations: [], packages: [], qualifications: [], manifests: [], audits: [], conveyors: [], attempts: [attempt], mutations, budgets, credentialMetadata: [credential], nativeEvents: events, nativeRuns: [run] };
  return { run, attempt, ref, events, accepted, prepared, plan, issued, claimed, consumed, rows, verificationPage, verifiedPage };
}
function scanEvent(x: ReturnType<typeof specimen>, event: any, events = x.events) {
  const proof = nativeEventProofs(events.some(e=>e.id===event.id)?events.map(e=>e.id===event.id?event:e):[...events,event], [x.run], x.rows.mutations, x.rows.attempts, x.rows.credentialMetadata).get(event.id);
  return classifyShortCodeOccurrences(event.payload, SENTINEL, "", "root", "PlatformRunEvent.payload", proof);
}
function scalar(x: ReturnType<typeof specimen>, source: string, id: string, value: string) {
  const proof = ownedMetadataProofs(x.rows).get(`${source}|${id}`);
  return classifyShortCodeOccurrences(value, SENTINEL, "", "root", source, proof);
}
describe("source-bound generated fulfillment references", () => {
  it("classifies only the exact owning native identity leaves", () => {
    const x = specimen();
    for (const event of x.events.filter(e=>e.eventType!=="STRUCTURED_PAGE_STATE")) {
      const found = scanEvent(x, event);
      expect(found.leaks.length).toBe(0);
      expect(found.hashes.length > 0).toBe(true);
    }
  });
  it("classifies the three exact scalar carriers through native reciprocal ownership", () => {
    const x = specimen();
    for (const m of x.rows.mutations) expect(scalar(x, "PlacementMutationIntent.fulfillmentRef", m.id, m.fulfillmentRef).leaks.length).toBe(0);
    for (const b of x.rows.budgets) expect(scalar(x, "BudgetLedgerEntry.intentRef", b.id, b.intentRef).leaks.length).toBe(0);
    const c = x.rows.credentialMetadata[0]; expect(scalar(x, "SiteAccountCredential.intentId", c.id, c.intentId).leaks.length).toBe(0);
  });
  it("keeps every reference UNKNOWN without accepted ancestry or the actual owning attempt", () => {
    const x = specimen();
    const orphan = x.events.filter(e => e.id !== x.accepted.id);
    for (const event of orphan.filter(e=>e.eventType!=="STRUCTURED_PAGE_STATE")) expect(scanEvent(x, event, orphan).leaks.length > 0).toBe(true);
    for (const alter of [(a: any) => { a.id = "other-attempt"; }, (a: any) => { a.platformRunId = "other-run"; }, (a: any) => { a.siteId = "other-site"; }, (a: any) => { a.conveyorId = "other-cohort"; }]) {
      const y = specimen(); alter(y.rows.attempts[0]);
      expect(scanEvent(y, y.issued).leaks.length).toBe(1);
      expect(scalar(y, "PlacementMutationIntent.fulfillmentRef", y.rows.mutations[0].id, y.ref).leaks.length).toBe(1);
    }
  });
  it("keeps wrong input/run/event IDs and unknown sibling or dotted paths UNKNOWN", () => {
    const x = specimen();
    for (const event of [ { ...x.issued, runId: "other-run" }, { ...x.issued, id: "generic-event" }, { ...x.issued, eventType: "GENERIC", payload: { ...x.issued.payload } } ]) expect(scanEvent(x, event).leaks.length).toBe(1);
    const wrong = { ...x.issued, payload: { ...x.issued.payload, fulfillmentRef: `fulfillment:${"b".repeat(48)}` } };
    expect(scanEvent(x, wrong).leaks.length).toBe(1);
    const proof = nativeEventProofs(x.events, [x.run], x.rows.mutations, x.rows.attempts, x.rows.credentialMetadata).get(x.issued.id);
    for (const value of [{ fact: { fulfillmentRef: x.ref } }, { "fulfillmentRef.extra": x.ref }, { cookies: [{ value: x.ref }] }, JSON.stringify({ fulfillmentRef: x.ref })]) expect(classifyShortCodeOccurrences(value, SENTINEL, "", "root", "PlatformRunEvent.payload", proof).leaks.length).toBe(1);
  });
  it.each(["work", "site", "kind", "lifecycle", "mutation", "order"])("refuses a broken artifact identity chain: %s", field => {
    const x = specimen();
    if (field === "work") x.claimed.payload.workRef = "orphan-work";
    if (field === "site") x.issued.payload.siteId = "other-site";
    if (field === "kind") x.issued.payload.kind = "UNKNOWN";
    if (field === "lifecycle") x.claimed.payload.reservationLifecycleId = "other-reservation";
    if (field === "mutation") x.claimed.payload.mutationIntentRef = "orphan-mutation";
    if (field === "order") x.claimed.sequence = x.issued.sequence - 1;
    expect(scanEvent(x, x.claimed).leaks.length).toBe(1);
    expect(scanEvent(x, x.consumed).leaks.length).toBe(1);
  });
  it.each(["writer", "run", "site", "cohort", "operation", "policy", "idempotency", "observation", "evidence", "generation", "attempt", "target"])("refuses a generic or wrong-context mutation copy: %s", field => {
    const x = specimen(); const m = x.rows.mutations[0];
    if (field === "writer") m.writerId = "generic";
    if (field === "run") m.runId = "other-run";
    if (field === "site") m.siteId = "other-site";
    if (field === "cohort") m.cohortId = "other-cohort";
    if (field === "operation") m.operation = "GENERIC";
    if (field === "policy") m.policyVersion = "unproven";
    if (field === "idempotency") m.idempotencyKey = "opaque";
    if (field === "observation") m.observationId = "other-observation";
    if (field === "evidence") m.currentEvidenceHash = `sha256:${"b".repeat(64)}`;
    if (field === "generation") m.contextGeneration = 2;
    if (field === "attempt") m.conveyorAttemptId = "other-attempt";
    if (field === "target") m.targetLinkId = x.run.entityId;
    expect(scalar(x, "PlacementMutationIntent.fulfillmentRef", m.id, m.fulfillmentRef).leaks.length).toBe(1);
  });
  it.each(["reciprocal", "mutation", "reservation", "provider", "ordinal", "scope", "receipt", "policy"])("refuses a generic or wrong-context budget copy: %s", field => {
    const x = specimen(); const b = x.rows.budgets[0];
    if (field === "reciprocal") x.rows.mutations[0].budgetReservationId = "other-budget";
    if (field === "mutation") b.mutationIntentId = "orphan-mutation";
    if (field === "reservation") b.reservationKey = "opaque";
    if (field === "provider") b.provider = "generic";
    if (field === "ordinal") b.ordinal = 2;
    if (field === "scope") b.budgetScopeRef = "other-scope";
    if (field === "receipt") b.usageReceipt.basis = "generic";
    if (field === "policy") b.policyVersion = "unproven";
    expect(scalar(x, "BudgetLedgerEntry.intentRef", b.id, b.intentRef).leaks.length).toBe(1);
  });
  it.each(["writer", "site", "cohort", "policy", "mutation", "credential", "status"])("refuses a generic or wrong-context credential metadata copy: %s", field => {
    const x = specimen(); const c = x.rows.credentialMetadata[0];
    if (field === "writer") c.writerId = "generic";
    if (field === "site") c.siteId = "other-site";
    if (field === "cohort") c.cohortId = "other-cohort";
    if (field === "policy") c.policyVersion = "unproven";
    if (field === "mutation") c.mutationIntentId = "orphan-mutation";
    if (field === "credential") c.id = "other-credential";
    if (field === "status") c.status = "allocated";
    expect(scalar(x, "SiteAccountCredential.intentId", c.id, c.intentId).leaks.length).toBe(1);
  });
  it("does not exempt the same value in unrelated metadata, cookie, text or credential body", () => {
    const x = specimen(); const c = x.rows.credentialMetadata[0];
    const proof = ownedMetadataProofs(x.rows).get(`SiteAccountCredential.intentId|${c.id}`);
    for (const source of ["Cookie.value", "Unknown.intentId", "SiteAccountCredential.secretRef", "SiteAccountCredential.password", "SiteAccountCredential.intentId"]) {
      const value = source === "SiteAccountCredential.intentId" ? { nested: { intentId: x.ref } } : x.ref;
      expect(classifyShortCodeOccurrences(value, SENTINEL, "", "root", source, proof).leaks.length).toBe(1);
    }
  });
  it.each(["source", "metrics", "prepared", "state"])("refuses a planning copy outside the exact writer recipe: %s", field => {
    const x=specimen();
    if(field==="source") x.plan.payload.planned.source="REPLAY";
    if(field==="metrics") x.plan.payload.planned.metrics.schemaRepairs=2;
    if(field==="prepared") x.plan.payload.planningAttemptRef="orphan-prepared";
    if(field==="state") {x.plan.payload.sourceState=structuredClone(x.plan.payload.sourceState);x.plan.payload.sourceState.observationId="other-observation";const{hashes,...body}=x.plan.payload.sourceState;x.plan.payload.sourceState.hashes=computeStructuredPageStateHashes(body,null);}
    expect(scanEvent(x,x.plan).leaks.length).toBe(1);
  });
  it.each(["kind", "generation", "input", "policy"])("refuses a work identity outside its exact source descriptor: %s", field => {
    const x=specimen();const event=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED");event.payload.work=structuredClone(event.payload.work);const w=event.payload.work;
    if(field==="kind") w.kind=["OBSERVE_CURRENT_STATE"];
    if(field==="generation") w.generation++;
    if(field==="input") w.inputHash=`sha256:${"b".repeat(64)}`;
    if(field==="policy") w.policyVersion="other-policy";
    event.id=w.ref=`work_${nativeDigest({ref:x.ref,kind:w.kind,generation:w.generation})}`;
    expect(scanEvent(x,event).leaks.length).toBe(1);
  });
  it("uses the admitted page hash rather than equating it to the work descriptor hash",()=>{
    const x=specimen();const m=x.rows.mutations[0];const w=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="REGISTER").payload.work;
    expect(m.currentEvidenceHash!==w.inputHash).toBe(true);
    expect(scalar(x,"PlacementMutationIntent.fulfillmentRef",m.id,m.fulfillmentRef).leaks.length).toBe(0);
    m.currentEvidenceHash=w.inputHash;
    expect(scalar(x,"PlacementMutationIntent.fulfillmentRef",m.id,m.fulfillmentRef).leaks.length).toBe(1);
  });

  it("does not trust public owned-proof cells as authority for a different reference",()=>{
    const x=specimen();const source="PlacementMutationIntent.fulfillmentRef";const m=x.rows.mutations[0];const proof=ownedMetadataProofs(x.rows).get(`${source}|${m.id}`)!;
    expect(classifyShortCodeOccurrences(x.ref,SENTINEL,"","root",source,proof).leaks.length).toBe(0);
    const supplied=`fulfillment:${"b".repeat(48)}`;
    (proof.cells as Map<string,string>).set("root",supplied);
    expect(classifyShortCodeOccurrences(supplied,SENTINEL,"","root",source,proof).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(x.ref,SENTINEL,"","root",source,proof).leaks.length).toBe(0);
  });
  it("does not trust public owned-proof source redirection to cookie or unknown fields",()=>{
    const x=specimen();const source="PlacementMutationIntent.fulfillmentRef";const proof=ownedMetadataProofs(x.rows).get(`${source}|${x.rows.mutations[0].id}`)!;
    for(const target of ["Cookie.value","Unknown.intentRef"]) {
      Reflect.set(proof,"source",target);
      expect(classifyShortCodeOccurrences(x.ref,SENTINEL,"","root",target,proof).leaks.length).toBe(1);
    }
    expect(classifyShortCodeOccurrences(x.ref,SENTINEL,"","root",source,proof).leaks.length).toBe(0);
  });
  it("does not allow public catalog extension to create an unsupported native work kind",()=>{
    const x=specimen();
    try {
      Reflect.set(NATIVE_FACTS_BY_WORK,"CALLER_DEFINED",["OBSERVATION_COMPLETED"]);
      const work=requestedWork(x.accepted.payload.state,x.accepted.payload.intent,"CALLER_DEFINED" as never);
      const original=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED");const event={...original,id:work.ref,payload:{schemaVersion:"fulfillment-work/v1",work},sequence:x.accepted.sequence+1};
      expect(scanEvent(x,event,[x.accepted,event]).leaks.length).toBe(1);
    } finally {Reflect.deleteProperty(NATIVE_FACTS_BY_WORK,"CALLER_DEFINED");}
    const genuine=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED");expect(scanEvent(x,genuine).leaks.length).toBe(0);
  });
  it("does not allow mutation of a nested fact array to authorize a caller fact",()=>{
    const x=specimen();const facts=NATIVE_FACTS_BY_WORK.OBSERVE_CURRENT_STATE!;const length=facts.length;
    try {
      Reflect.set(facts,length,"CALLER_FACT");
      const original=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED");const changed=structuredClone(original);changed.payload.fact.kind="CALLER_FACT";changed.payload.outputHash=contentHash(changed.payload.fact);
      expect(scanEvent(x,changed).leaks.length).toBe(1);
    } finally {if(facts.length!==length)Reflect.set(facts,"length",length);}
    const genuine=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED");expect(scanEvent(x,genuine).leaks.length).toBe(0);
  });

  it.each(["CALLER_SUPPLIED_OTHER_FACT","MUTATION_DISPATCH_UNCERTAIN","missing"])("binds the committed receipt fact to its exact owning settlement: %s",fact=>{
    const x=specimen();const b=x.rows.budgets[0];
    expect(scalar(x,"BudgetLedgerEntry.intentRef",b.id,b.intentRef).leaks.length).toBe(0);
    if(fact==="missing")delete b.usageReceipt.fact;else b.usageReceipt.fact=fact;
    expect(scalar(x,"BudgetLedgerEntry.intentRef",b.id,b.intentRef).leaks.length).toBe(1);
  });
  it("preserves the frozen reserved backfill recipe without a fact",()=>{
    const x=specimen();const b=x.rows.budgets[0];b.status="RESERVED";
    b.usageReceipt={costState:"FREE",costCategory:"other",tariffVersion:"non-provider-authority-v1",basis:"autonomous_mutation_settlement_backfill"};
    expect(Object.hasOwn(b.usageReceipt,"fact")).toBe(false);
    expect(budgetKeyScan(x,b).leaks.length).toBe(0);
    expect(scalar(x,"BudgetLedgerEntry.intentRef",b.id,b.intentRef).leaks.length).toBe(0);
  });
  it("binds the released receipt to its native not-started fact and rejects other valid kinds",()=>{
    const x=specimen();const m=x.rows.mutations[0];const b=x.rows.budgets[0];
    const settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="REGISTRATION_COMPLETED");
    const previous=x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.payload.state.version===1);
    const next=x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence===settled.sequence+1);
    const fact={kind:"MUTATION_DISPATCH_NOT_STARTED",operation:"REGISTRATION_SUBMIT",pageState:settled.payload.fact.pageState,mutationIntentRef:m.id,disposition:"POLICY",next:"NONE",diagnosticRef:"reference-no-dispatch"} as const;
    const state=new FulfillmentReducer().reduce(previous.payload.state,fact).state;
    settled.payload={...settled.payload,fact,outputHash:contentHash(fact),view:toView(state)};next.payload.state=state;
    x.rows.nativeEvents=x.events.filter(e=>e.sequence<=next.sequence);
    b.status="RELEASED";b.usageReceipt={costState:"FREE",costCategory:"other",tariffVersion:"non-provider-authority-v1",basis:"not_dispatched",kind:"MUTATION_DISPATCH_PROVEN_ABSENT",fact:fact.kind};
    expect(budgetKeyScan(x,b).leaks.length).toBe(0);
    expect(scalar(x,"BudgetLedgerEntry.intentRef",b.id,b.intentRef).leaks.length).toBe(0);
    b.usageReceipt.fact="MUTATION_DISPATCH_UNCERTAIN";
    expect(budgetKeyScan(x,b).leaks.length).toBe(1);
    expect(scalar(x,"BudgetLedgerEntry.intentRef",b.id,b.intentRef).leaks.length).toBe(1);
  });

});

function observationSpecimen() {
  const x=specimen();const work=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="REGISTER").payload.work;
  const sps=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===x.rows.mutations[0].observationId);
  const page=structuredClone(sps.payload);
  page.observationId="obs_"+sha(JSON.stringify({workRef:work.ref,contextGeneration:page.session.contextGeneration,url:new URL(page.site.location.origin+page.site.location.path).href,at:Date.parse(page.capturedAt)})).slice(0,40);
  const y={...x,work,sps};
  function snapshot(change:(page:any)=>void) {
    const page=structuredClone(y.sps.payload);change(page);const{hashes,...body}=page;page.hashes=computeStructuredPageStateHashes(body,hashes.familyFingerprint);
    y.sps.payload=page;y.sps.id=`fulfillment_sps_${nativeDigest({workRef:work.ref,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`;
    y.prepared.payload.sourceState=structuredClone(page);y.prepared.payload.semanticStateHash=page.hashes.semanticStateHash;
    y.prepared.id=y.prepared.payload.planningAttemptRef=`planning_attempt_${nativeDigest({workRef:work.ref,semanticStateHash:page.hashes.semanticStateHash,planType:"REGISTRATION"})}`;
    y.plan.payload.sourceState=structuredClone(page);y.plan.payload.planningAttemptRef=y.prepared.id;y.plan.id=`planning_plan_${nativeDigest(y.prepared.id)}`;
    y.plan.payload.planned.plan.basedOn={observationId:page.observationId,executionStateHash:page.hashes.executionStateHash,semanticStateHash:page.hashes.semanticStateHash};
    y.rows.mutations[0].observationId=page.observationId;y.rows.mutations[0].currentEvidenceHash=page.hashes.executionStateHash;y.rows.mutations[0].contextGeneration=page.session.contextGeneration;
  }
  snapshot(p=>{p.observationId=page.observationId;});return {...y,snapshot};
}
function observationScan(x:ReturnType<typeof observationSpecimen>,event:any,events=x.events) {
  const amended=events.some(e=>e.id===event.id)?events.map(e=>e.id===event.id?event:e):[...events,event];
  const proof=nativeEventProofs(amended,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata).get(event.id);
  return {proof,...classifyShortCodeOccurrences(event.payload,"obs_","","root","PlatformRunEvent.payload",proof)};
}
describe("single recorded-input observation identity witness",()=>{
  it("classifies exactly the generated SPS observation and three owned planning copies",()=>{
    const x=observationSpecimen();const found=[x.sps,x.prepared,x.plan].map(e=>observationScan(x,e));
    expect(found.map(r=>r.leaks.length)).toEqual([0,0,0]);expect(found.map(r=>r.hashes.length)).toEqual([1,1,2]);
  });
  it("does not depend on the run that issued the currently scanned code",()=>{
    const x=observationSpecimen();const events=x.events.filter(e=>!e.eventType.includes("VERIFICATION_ARTIFACT"));
    for(const e of [x.sps,x.prepared,x.plan])expect(observationScan(x,e,events).leaks.length).toBe(0);
  });
  it.each(["same-shaped", "clock", "generation", "url", "lost-query"])("keeps an unverified recorded candidate UNKNOWN: %s",field=>{
    const x=observationSpecimen();const originalHash=x.sps.payload.hashes.executionStateHash;
    x.snapshot(p=>{
      if(field==="same-shaped")p.observationId=`obs_${"b".repeat(40)}`;
      if(field==="clock")p.capturedAt=new Date(Date.parse(p.capturedAt)+1).toISOString();
      if(field==="generation")p.session.contextGeneration++;
      if(field==="url")p.site.location.path="/other-registration";
      if(field==="lost-query")p.site.location.queryKeys=["missing-value"];
    });
    if(field==="clock"||field==="same-shaped")expect(x.sps.payload.hashes.executionStateHash===originalHash).toBe(true);
    for(const e of [x.sps,x.prepared,x.plan])expect(observationScan(x,e).leaks.length>0).toBe(true);
  });
  it("rejects sorted-digest substitution for the exact runtime JSON insertion order",()=>{
    const x=observationSpecimen();const p=x.sps.payload;
    x.snapshot(p=>{p.observationId=`obs_${nativeDigest({workRef:x.work.ref,contextGeneration:p.session.contextGeneration,url:p.site.location.origin+p.site.location.path,at:Date.parse(p.capturedAt)},40)}`;});
    expect(observationScan(x,x.sps).leaks.length).toBe(1);
  });
  it("requires the actual source SPS and its own run/work/native event identity",()=>{
    for(const field of ["orphan","run","generic","work"]){const x=observationSpecimen();
      let events=x.events;
      if(field==="orphan")events=x.events.filter(e=>e.id!==x.sps.id);
      if(field==="run")x.sps.runId="other-run";
      if(field==="generic")x.sps.eventType="GENERIC_CALLER_EVENT";
      if(field==="work"){const other=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="OBSERVE_CURRENT_STATE").payload.work.ref;x.sps.id=`fulfillment_sps_${nativeDigest({workRef:other,observationId:x.sps.payload.observationId,executionStateHash:x.sps.payload.hashes.executionStateHash})}`;}
      for(const e of [x.prepared,x.plan])expect(observationScan(x,e,events).leaks.length>0).toBe(true);
    }
  });
  it("does not authorize a changed copied timestamp or observation by matching outer hashes",()=>{
    for(const field of ["capturedAt","observationId"]){const x=observationSpecimen();const before=x.prepared.payload.sourceState.hashes.executionStateHash;
      const page=structuredClone(x.prepared.payload.sourceState);if(field==="capturedAt")page.capturedAt=new Date(Date.parse(page.capturedAt)+1).toISOString();else page.observationId=`obs_${"c".repeat(40)}`;
      x.prepared.payload.sourceState=page;
      expect(page.hashes.executionStateHash===before).toBe(true);
      expect(observationScan(x,x.prepared).leaks.length>0).toBe(true);expect(observationScan(x,x.plan).leaks.length>0).toBe(true);
    }
  });
  it("binds the complete plan basedOn triple and never treats an opaque planId as an observation copy",()=>{
    const x=observationSpecimen();x.plan.payload.planned.plan.basedOn.observationId=`obs_${"d".repeat(40)}`;
    expect(observationScan(x,x.plan).leaks.length>0).toBe(true);
    const y=observationSpecimen();y.plan.payload.planned.plan.planId=y.sps.payload.observationId;
    const found=observationScan(y,y.plan);expect(found.leaks.includes("root.planned.plan.planId")).toBe(true);
  });
  it("keeps same-value cookie, body, dotted-key, scalar and public diagnostics outside the witness",()=>{
    const x=observationSpecimen();const found=observationScan(x,x.sps);expect(found.leaks.length).toBe(0);const value=x.sps.payload.observationId;
    for(const body of [{cookies:[{value}]},{nested:{observationId:value}},{"observationId.extra":value},JSON.stringify({observationId:value})])expect(classifyShortCodeOccurrences(body,"obs_","","root","PlatformRunEvent.payload",found.proof).leaks.length).toBe(1);
    (found.proof!.canonical as Map<string,any>).set("root.other",x.sps.payload);
    expect(classifyShortCodeOccurrences({other:{observationId:value}},"obs_","","root","PlatformRunEvent.payload",found.proof).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(value,"obs_","","root","Cookie.value",found.proof).leaks.length).toBe(1);
  });
  it.each(["executionStateHash","semanticStateHash"])("rejects a mismatched plan basedOn hash: %s",field=>{
    const x=observationSpecimen();x.plan.payload.planned.plan.basedOn[field]=`sha256:${"d".repeat(64)}`;
    expect(observationScan(x,x.plan).leaks.length>0).toBe(true);
  });

});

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


function registrationPlanSpecimen() {
  const x=specimen(); const owner=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="REGISTER")!;
  const p=registrationMailboxPrefillState(); p.site.siteId=x.run.siteId;p.site.canonicalHost=x.attempt.domain;p.site.location.origin=x.accepted.payload.intent.canonicalOrigin;
  const {hashes,...body}=p;p.hashes=computeStructuredPageStateHashes(body,null);
  const source={...owner,id:`fulfillment_sps_${nativeDigest({workRef:owner.id,observationId:p.observationId,executionStateHash:p.hashes.executionStateHash})}`,eventType:"STRUCTURED_PAGE_STATE",payload:p};
  x.events.splice(x.events.indexOf(owner)+1,0,source);x.events.forEach((e,i)=>e.sequence=i+1);
  const g=registrationPlanFromCurrentState(p,x.attempt.domain).planHash;
  const c=x.rows.credentialMetadata[0];Object.assign(c,{registrationPlanHash:g,emailAccountId:"plan-mailbox",registrationBindingHash:"plan-binding",registrationOwnerIdentity:"plan-owner",registrationLeaseId:"plan-lease",registrationReceiptId:"plan-allocation"});
  x.rows.mailboxLeases=[{id:c.registrationLeaseId,ownerIdentity:c.registrationOwnerIdentity,domain:x.attempt.domain,siteId:x.run.siteId,registrationPlanHash:g,emailAccountId:c.emailAccountId,sourceLane:"VNEXT",runId:x.run.id}];
  x.rows.mailboxAllocations=[{...x.rows.mailboxLeases[0],id:c.registrationReceiptId,leaseId:c.registrationLeaseId,schemaVersion:"registration-mailbox-allocation/v1"}];
  x.rows.mailReservations=[{id:"plan-reservation",schemaVersion:"registration-mail-reservation/v1",domain:x.attempt.domain,siteId:x.run.siteId,registrationPlanHash:g,emailAccountId:c.emailAccountId,mailboxBindingHash:c.registrationBindingHash,executionOperationHash:"plan-operation"}];
  x.rows.mailLifecycles=[{id:"reference-reservation",receiptId:"plan-reservation",executionOperationHash:"plan-operation"}];
  const cells=[["SiteAccountCredential.registrationPlanHash",c],["RegistrationMailboxLease.registrationPlanHash",x.rows.mailboxLeases[0]],["RegistrationMailboxAllocationReceipt.registrationPlanHash",x.rows.mailboxAllocations[0]],["RegistrationMailReservationReceipt.registrationPlanHash",x.rows.mailReservations[0]]] as const;
  return {...x,source,g,c,cells};
}
function planScalar(x:ReturnType<typeof registrationPlanSpecimen>,source:string,row:any) {
  const proof=ownedMetadataProofs(x.rows).get(`${source}|${row.id}`);
  // The tested full scalar is the structural sentinel, including fixed wrong-value controls. Every negative
  // therefore has a real matched value; no code, state or identifier is resampled.
  return classifyShortCodeOccurrences(row.registrationPlanHash,row.registrationPlanHash,"","root",source,proof);
}
describe("source-bound registration plan hashes",()=>{
  it("calibrates the portable declaration against the actual frozen generator",()=>{
    const x=registrationPlanSpecimen();expect(retainedRegistrationPlan(x.source.payload,x.attempt.domain)).toEqual(registrationPlanFromCurrentState(x.source.payload,x.attempt.domain));
  });
  it("classifies exactly the four native resource copies of a regenerated prefill plan",()=>{
    const x=registrationPlanSpecimen();for(const [source,row]of x.cells){const r=planScalar(x,source,row);expect(r.leaks.length).toBe(0);expect(r.hashes.length).toBe(1);}
  });
  it.each(["source","owner","lease","allocation","reservation","lifecycle","site","mailbox","binding"])("keeps missing or mismatched %s inputs UNKNOWN",which=>{
    const x=registrationPlanSpecimen();
    if(which==="source")x.rows.nativeEvents=x.events.filter(e=>e!==x.source);
    if(which==="owner")x.rows.nativeEvents=x.events.filter(e=>e!==x.accepted);
    if(which==="lease")x.rows.mailboxLeases[0].id="other";
    if(which==="allocation")x.rows.mailboxAllocations[0].leaseId="other";
    if(which==="reservation")x.rows.mailReservations[0].registrationPlanHash="a".repeat(64);
    if(which==="lifecycle")x.rows.mailLifecycles[0].receiptId="other";
    if(which==="site")x.rows.mailReservations[0].siteId="other";
    if(which==="mailbox")x.rows.mailboxLeases[0].emailAccountId="other";
    if(which==="binding")x.rows.mailReservations[0].mailboxBindingHash="other";
    for(const[source,row]of x.cells){const r=planScalar(x,source,row);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);}
  });
  it.each(["wrong-plan","wrong-input","wrong-run","wrong-event","wrong-work"])("keeps %s source context UNKNOWN",which=>{
    const x=registrationPlanSpecimen();
    if(which==="wrong-plan")for(const[,row]of x.cells)row.registrationPlanHash="f".repeat(64);
    if(which==="wrong-input"){x.source.payload.surfaces[0].actionPath="/other";const{hashes,...b}=x.source.payload;x.source.payload.hashes=computeStructuredPageStateHashes(b,null);}
    if(which==="wrong-run")x.source.runId="other";
    if(which==="wrong-event")x.source.eventType="CALLER_PAGE";
    if(which==="wrong-work")x.source.id=`fulfillment_sps_${nativeDigest({workRef:"other",observationId:x.source.payload.observationId,executionStateHash:x.source.payload.hashes.executionStateHash})}`;
    for(const[source,row]of x.cells){const r=planScalar(x,source,row);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);}
  });
  it("does not promote cookie, unknown key, public diagnostics or unlinked same-value rows",()=>{
    const x=registrationPlanSpecimen();const[source,row]=x.cells[0];const proof=ownedMetadataProofs(x.rows).get(`${source}|${row.id}`)!;expect(proof!==undefined).toBe(true);
    for(const[value,sourceName]of [[x.g,"Cookie.value"],[{registrationPlanHash:x.g},source],[{nested:{registrationPlanHash:x.g}},source],[{"root.registrationPlanHash":x.g},source]] as const)expect(classifyShortCodeOccurrences(value,x.g,"","root",sourceName,proof).hashes.length).toBe(0);
    x.rows.mailboxLeases.push({...x.rows.mailboxLeases[0],id:"orphan"});expect(ownedMetadataProofs(x.rows).has("RegistrationMailboxLease.registrationPlanHash|orphan")).toBe(false);
    (proof.cells as Map<string,string>).set("root",x.g+"unrelated");expect(classifyShortCodeOccurrences(x.g+"unrelated",x.g,"","root",source,proof).hashes.length).toBe(0);
  });
});

function descriptorScan(x:ReturnType<typeof specimen>,event:any) {
  const value=event.eventType==="FULFILLMENT_WORK_REQUESTED"?event.payload.work.inputHash:event.payload.inputHash;
  const proof=nativeEventProofs(x.rows.nativeEvents,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata).get(event.id);
  return classifyShortCodeOccurrences(event.payload,value,"","root","PlatformRunEvent.payload",proof);
}
function budgetKeyScan(x:ReturnType<typeof specimen>,b:any) {
  const source="BudgetLedgerEntry.reservationKey";const proof=ownedMetadataProofs(x.rows).get(`${source}|${b.id}`);
  return classifyShortCodeOccurrences(b.reservationKey,b.reservationKey,"","root",source,proof);
}
describe("exact native work descriptor and backfill key cells",()=>{
  it.each(["FULFILLMENT_WORK_REQUESTED","FULFILLMENT_WORK_SETTLED"])("classifies the exact verified %s descriptor cell",type=>{
    const x=specimen();const work=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="VERIFY_EMAIL");
    const e=type==="FULFILLMENT_WORK_REQUESTED"?work:x.events.find(e=>e.eventType===type&&e.payload.workRef===work.id);
    const r=descriptorScan(x,e);expect(r.leaks.length).toBe(0);expect(r.hashes.length).toBe(1);
  });
  it.each(["descriptor","input","owner","copy","event","parent"])("keeps wrong %s descriptor inputs/copies as actual findings",field=>{
    const x=specimen();const work=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="VERIFY_EMAIL");const settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.workRef===work.id);
    if(field==="descriptor"||field==="input")work.payload.work={...work.payload.work};
    if(field==="descriptor")work.payload.work.policyVersion="caller-policy";
    if(field==="input"){work.payload.work.inputHash=`sha256:${"f".repeat(64)}`;settled.payload.inputHash=work.payload.work.inputHash;}
    if(field==="owner")x.rows.attempts[0].platformRunId="other-run";
    if(field==="copy")settled.payload.workRef=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="REGISTER").id;
    if(field==="event")settled.eventType="CALLER_SETTLEMENT";
    if(field==="parent")x.rows.nativeEvents=x.events.filter(e=>e!==x.accepted);
    const r=descriptorScan(x,settled);expect(r.leaks.includes("root.inputHash")).toBe(true);expect(r.hashes.includes("root.inputHash")).toBe(false);
  });
  it("does not transfer descriptor authority to a sibling, cookie, cloned proof or foreign source",()=>{
    const x=specimen();const e=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="VERIFY_EMAIL");const value=e.payload.work.inputHash;
    const proof=nativeEventProofs(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata).get(e.id)!;
    for(const body of [{inputHash:value},{nested:{work:{inputHash:value}}},{"work.inputHash":value},{cookies:[{value}]}])expect(classifyShortCodeOccurrences(body,value,"","root","PlatformRunEvent.payload",proof).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(e.payload,value,"","root","PlatformRunEvent.payload",{...proof}).hashes.length).toBe(0);
    expect(classifyShortCodeOccurrences(value,value,"","root","Cookie.value",proof).leaks.length).toBe(1);
  });
  it("classifies only a native reciprocal backfill key",()=>{
    const x=specimen();const b=x.rows.budgets[0];const r=budgetKeyScan(x,b);expect(r.leaks.length).toBe(0);expect(r.hashes.length).toBe(1);
  });
  it.each(["caller","owner","key","receipt","fact","orphan"])("retains the %s budget key as a real finding",field=>{
    const x=specimen();const b=x.rows.budgets[0];
    if(field==="caller")b.writerId="caller-reserve";
    if(field==="owner")b.mutationIntentId=x.rows.mutations[1].id;
    if(field==="key")b.reservationKey="mutation-budget:"+"f".repeat(64);
    if(field==="receipt")b.usageReceipt.basis="caller";
    if(field==="fact")b.usageReceipt.fact="MUTATION_DISPATCH_UNCERTAIN";
    if(field==="orphan")x.rows.nativeEvents=x.events.filter(e=>e!==x.accepted);
    const r=budgetKeyScan(x,b);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);
  });
  it("keeps same-value budget text, cookie, foreign source and detached proof diagnostics UNKNOWN",()=>{
    const x=specimen();const b=x.rows.budgets[0];const source="BudgetLedgerEntry.reservationKey";const proof=ownedMetadataProofs(x.rows).get(`${source}|${b.id}`);
    for(const body of [{reservationKey:b.reservationKey},{nested:{reservationKey:b.reservationKey}},{"root.reservationKey":b.reservationKey},{cookies:[{value:b.reservationKey}]}])expect(classifyShortCodeOccurrences(body,b.reservationKey,"","root",source,proof).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(b.reservationKey,b.reservationKey,"","root","Cookie.value",proof).leaks.length).toBe(1);
  });
});

function optionalVerificationDescriptor(x:ReturnType<typeof specimen>,fence?:any,time?:any){
  const e=x.events.find(a=>a.eventType==="FULFILLMENT_WORK_REQUESTED"&&a.payload.work.kind==="VERIFY_EMAIL")!;
  const parent=x.events.filter(a=>a.eventType==="FULFILLMENT_STATE"&&a.sequence<e.sequence).at(-1)!;
  const work=requestedWork(parent.payload.state,x.accepted.payload.intent,"VERIFY_EMAIL",fence,time);
  e.payload={...e.payload,work};const settled=x.events.find(a=>a.eventType==="FULFILLMENT_WORK_SETTLED"&&a.payload.workRef===e.id)!;
  settled.payload={...settled.payload,inputHash:work.inputHash};return{e,settled,work};
}
describe("native descriptor optional fields match frozen parseWork",()=>{
  it.each(["both","time","fence","absent"])("retains legitimate %s optional inputs on both leaves",mode=>{
    const x=specimen();const{e,settled,work}=optionalVerificationDescriptor(x,mode==="both"||mode==="fence"?{noFollowup:true,requiredReleaseSha:"a".repeat(40)}:undefined,mode==="both"||mode==="time"?"2026-10-28T00:00:00.000Z":undefined);
    expect(parseWork(e.payload)).toBe(work);expect(descriptorScan(x,e)).toEqual({leaks:[],hashes:["root.work.inputHash"]});expect(descriptorScan(x,settled)).toEqual({leaks:[],hashes:["root.inputHash"]});
  });
  it("preserves finite Date.parse strings without imposing an extra ISO-only rule",()=>{
    const x=specimen();const{e,settled,work}=optionalVerificationDescriptor(x,undefined,"2026-10-28");expect(parseWork(e.payload)).toBe(work);expect(descriptorScan(x,e).leaks.length).toBe(0);expect(descriptorScan(x,settled).leaks.length).toBe(0);
  });
  it.each(["time-empty","time-null","time-false","time-zero","fence-null","fence-array","fence-uppercase","fence-short","fence-long","fence-release-number"])("retains a real finding for malformed optional boundary %s",change=>{
    const x=specimen();const original=optionalVerificationDescriptor(x);const parent=x.events.filter(a=>a.eventType==="FULFILLMENT_STATE"&&a.sequence<original.e.sequence).at(-1)!;
    const w:any={...original.work};
    const badTimes:Record<string,unknown>={"time-empty":"","time-null":null,"time-false":false,"time-zero":0};
    if(change.startsWith("time-"))w.notBefore=badTimes[change];
    else w.executionFence=change==="fence-null"?null:change==="fence-array"?[]:{noFollowup:true,requiredReleaseSha:change==="fence-uppercase"?"A".repeat(40):change==="fence-short"?"a".repeat(39):change==="fence-long"?"a".repeat(41):40};
    // Deliberate caller reconstruction uses the frozen truthy optional-field hash recipe; parseWork must still
    // refuse the malformed present value. No OTP/state/identifier is selected to make a hash contain a code.
    w.inputHash=contentHash({fulfillmentRef:x.ref,eventVersion:parent.payload.state.version,kind:w.kind,policyVersion:w.policyVersion,stateReceiptId:parent.payload.state.receiptId,...(w.notBefore?{notBefore:w.notBefore}:{}),...(w.executionFence?{executionFence:w.executionFence}:{})});
    original.e.payload={...original.e.payload,work:w};original.settled.payload={...original.settled.payload,inputHash:w.inputHash};expect(()=>parseWork(original.e.payload)).toThrow();
    expect(descriptorScan(x,original.e)).toEqual({leaks:["root.work.inputHash"],hashes:[]});expect(descriptorScan(x,original.settled)).toEqual({leaks:["root.inputHash"],hashes:[]});
  });
  it.each(["time-text","time-number","time-object","fence-false","fence-missing","fence-extra"])("rejects the independently reproduced malformed %s on both leaves",change=>{
    const x=specimen();const time:any=change==="time-text"?"not-a-native-time":change==="time-number"?1770000000000:change==="time-object"?{caller:"ordinary"}:undefined;
    const fence:any=change==="fence-false"?{noFollowup:false,requiredReleaseSha:"a".repeat(40)}:change==="fence-missing"?{noFollowup:true}:change==="fence-extra"?{noFollowup:true,requiredReleaseSha:"a".repeat(40),caller:"ordinary"}:undefined;
    const{e,settled}=optionalVerificationDescriptor(x,fence,time);expect(()=>parseWork(e.payload)).toThrow();
    expect.soft(descriptorScan(x,e)).toEqual({leaks:["root.work.inputHash"],hashes:[]});expect(descriptorScan(x,settled)).toEqual({leaks:["root.inputHash"],hashes:[]});
  });
});

async function phaseBSpecimen(){
 const x=specimen();const p=registrationMailboxPrefillState();p.site.siteId=x.run.siteId;p.site.canonicalHost=x.attempt.domain;p.site.location.origin=x.accepted.payload.intent.canonicalOrigin;p.progress.businessCheckpoint="REGISTRATION_READY" as any;
 p.surfaces[0].surfaceId=`surface-${nativeDigest({fingerprint:p.surfaces[0].formFingerprint,index:0},64).slice(-24)}`;
 p.surfaces[0].readiness={required:2,satisfied:2,blocking:0,commitAvailable:true};
 const ids=new Map<string,string>();p.controls.forEach((c,i)=>{const old=c.controlId;c.surfaceId=p.surfaces[0].surfaceId;c.labelHash=`sha256:${nativeDigest(c.accessibleName??"",64)}`;c.controlId=`control-${nativeDigest({formIndex:0,controlIndex:i,kind:c.kind,role:c.semanticRole,labelHash:c.labelHash,required:c.required},64).slice(-24)}`;ids.set(old,c.controlId);if(c.kind!=="BUTTON")c.completion="SATISFIED";});
 p.evidence[0].digest=`sha256:${p.evidence[0].ref.slice(3)}`;p.actions.forEach(a=>{a.controlId=ids.get(a.controlId!)!;const basis=a.tool==="FILL"?{controlId:a.controlId,tool:"FILL",valueRef:a.valueRef}:{controlId:a.controlId,tool:"CLICK",derivedIntent:a.derivedIntent};a.actionId=`action-${nativeDigest(basis,64).slice(-32)}`;});const{hashes,...pb}=p;p.hashes=computeStructuredPageStateHashes(pb,null);
 const packaged=createSiteEvidencePackage({domain:x.attempt.domain,resultId:null,terminalStatus:"EVIDENCE_READY",facts:[{kind:"REVIEW_SOURCE",url:p.site.location.origin+"/register",value:{ordinary:true},provenance:{mode:"http",sourceId:"phase-b-observation",observedAt:"2026-10-28T00:00:00.000Z"}}],visitedUrls:[p.site.location.origin+"/register"],redirects:[],counters:{httpRequests:1,browserRequests:0,browserContexts:0}});
 const pkg={...packaged,id:"phase-b-package",provenance:{}};const qb={schemaVersion:"evidence-qualification-v1",packageId:pkg.id,packageHash:pkg.packageHash,domain:x.attempt.domain,verdict:"ACCEPTED",reasonCode:"VALIDATED",extractorVersion:"phase-b",validatorRevision:"phase-b"};const q={...qb,id:"phase-b-qualification",qualificationHash:metadataDigest(qb)};
 const mb={schemaVersion:"accepted-evidence-manifest-v1",domain:x.attempt.domain,packages:[{packageId:pkg.id,packageHash:pkg.packageHash,qualificationId:q.id,qualificationHash:q.qualificationHash}]};const manifest={...mb,id:"phase-b-manifest",manifestHash:metadataDigest(mb)};
 const db:any={schemaVersion:"vnext-adapter-candidate-draft/v1",exactDomain:x.attempt.domain,state:"STATIC_VALIDATED",routability:"UNKNOWN",certification:"NOT_ELIGIBLE",planningMode:"STAGED",accountRoute:"ACCOUNT_REQUIRED",executor:{kind:"SEMANTIC_BROWSER"},source:{acceptedEvidenceManifestId:manifest.id,manifestHash:manifest.manifestHash,snapshotHash:metadataDigest({phase:"snapshot"}),aggregatePackageHash:metadataDigest({phase:"aggregate"}),packages:[{id:pkg.id,packageHash:pkg.packageHash}],promptVersion:"accepted-evidence-vnext-candidate-v13",attemptOrdinal:1},entrypoints:{register:p.site.location.origin+"/register"},routes:{REGISTRATION:p.actions.map(a=>({tool:a.tool,derivedIntent:a.derivedIntent,valueRef:a.valueRef,semanticFamily:a.semanticFamily,evidenceReferenceId:p.evidence[0].ref}))},unresolvedStages:["LOGIN","PLACEMENT","PUBLIC_VERIFICATION"],proof:{accountProven:false,placementPersisted:false,publicEvidenceId:null},repair:{used:0,max:1}};
 const candidateHash=`sha256:${metadataDigest(db)}`;const contract={...db,candidateHash,candidateRef:`adapter-candidate-draft:${metadataDigest({...db,candidateHash})}`};expect(parseVNextAdapterCandidateDraft(contract)!==null).toBe(true);
 const draft={id:"phase-b-draft",siteId:x.run.siteId,status:"CANARY_ELIGIBLE",candidateRef:contract.candidateRef,contract};const detail={routeReason:"VNEXT_CANDIDATE_READY",candidateId:draft.id,candidateRef:contract.candidateRef,candidateHash:contract.candidateHash};Object.assign(x.attempt,{route:"UNKNOWN",blockerDetail:{...detail}});x.rows.conveyors=[{id:x.attempt.conveyorId,targetLinkId:x.run.entityId,policy:{routeFence:{...detail}}}];
 const planned=structuredClone(planVNextCandidateSemanticReplay(contract as any,p,"REGISTRATION"));const regWork=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="REGISTER")!;
 const sps=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===x.rows.mutations[0].observationId)!;sps.payload=structuredClone(p);sps.id=`fulfillment_sps_${nativeDigest({workRef:regWork.id,observationId:p.observationId,executionStateHash:p.hashes.executionStateHash})}`;
 x.prepared.payload.sourceState=structuredClone(p);x.prepared.payload.semanticStateHash=p.hashes.semanticStateHash;x.prepared.id=x.prepared.payload.planningAttemptRef=`planning_attempt_${nativeDigest({workRef:regWork.id,semanticStateHash:p.hashes.semanticStateHash,planType:"REGISTRATION"})}`;
 x.plan.id=`planning_plan_${nativeDigest(x.prepared.id)}`;x.plan.payload.planningAttemptRef=x.prepared.id;x.plan.payload.sourceState=structuredClone(p);x.plan.payload.planned=planned;
 const m=x.rows.mutations[0];Object.assign(m,{observationId:p.observationId,currentEvidenceHash:p.hashes.executionStateHash,contextGeneration:p.session.contextGeneration});const a=p.actions.find(a=>a.derivedIntent==="REGISTRATION_SUBMIT")!;const control=p.controls.find(c=>c.controlId===a.controlId)!;m.subjectRef=`sps-action:${sha(JSON.stringify({observationId:p.observationId,executionStateHash:p.hashes.executionStateHash,actionId:a.actionId,controlId:a.controlId,surfaceId:control.surfaceId,derivedIntent:a.derivedIntent,evidenceRefs:[...a.evidenceRefs].sort()}))}`;
 const parent=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE").at(-1)!;const work=requestedWork(parent.payload.state,x.accepted.payload.intent,"RECONCILE");const fact={kind:"WORK_STOPPED",disposition:"UNSUPPORTED",next:"NONE",diagnosticRef:"phase-b-stop"} as const;const state=new FulfillmentReducer().reduce(parent.payload.state,fact).state;const header={runId:x.run.id,writerId:"platform-placement-fulfillment-durable",sourceLane:"VNEXT",intentId:x.run.intentId,cohortId:x.run.cohortId,policyVersion:x.run.policyVersion};const push=(id:string,eventType:string,payload:any)=>{const e={...header,id,eventType,payload,sequence:x.events.length+1};x.events.push(e);return e;};
 push(work.ref,"FULFILLMENT_WORK_REQUESTED",{schemaVersion:"fulfillment-work/v1",work});const terminal=push(settledEventId(work.ref),"FULFILLMENT_WORK_SETTLED",{schemaVersion:"fulfillment-work-settlement/v1",workRef:work.ref,generation:work.generation,inputHash:work.inputHash,outputHash:contentHash(fact),fact,view:toView(state)});push(stateEventId(x.ref,state.version),"FULFILLMENT_STATE",{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:x.ref,state});
 const compiled=await compileAdapterResearchCandidate({fulfillmentRef:x.ref,domain:x.attempt.domain,generatedAt:"2026-10-28T00:00:00.000Z",plans:[{planned:planned as any,sourceState:p,resultState:state.latestPageState!}],accountProven:["ACCOUNT_PROVEN","ACCOUNT_NOT_REQUIRED"].includes(state.accountState),placementPersisted:["PERSISTED","VERIFIED_PUBLIC"].includes(state.placementState),verifiedPublic:null,replayValidated:false,repairCount:0});
 const research=push(`adapter_research_${nativeDigest({ref:x.ref,version:state.version})}`,"ADAPTER_RESEARCH_CANDIDATE",structuredClone(compiled));
 // The real compiler freezes its plan. Deserialize that output as the API/Prisma JSON boundary does before
 // negative tests mutate stored metadata; no assertion or source predicate is changed.
 x.plan.payload.planned=structuredClone(x.plan.payload.planned);x.rows.packages=[pkg];x.rows.qualifications=[q];x.rows.manifests=[manifest];x.rows.candidates=[draft];x.rows.sites=[{id:x.run.siteId,domain:x.attempt.domain}];
 return{...x,page:p,pkg,q,manifest,draft,terminal,research};
}
function phaseBCells(x:Awaited<ReturnType<typeof phaseBSpecimen>>){return[
 {source:"PlacementMutationIntent.subjectRef",id:x.rows.mutations[0].id,path:"root",value:x.rows.mutations[0].subjectRef},
 {source:"SiteEvidencePackage.packageHash",id:x.pkg.id,path:"root",value:x.pkg.packageHash},
 {source:"EvidenceQualification.packageHash",id:x.q.id,path:"root",value:x.q.packageHash},
 {source:"AcceptedEvidenceManifest.packages",id:x.manifest.id,path:"root.0.packageHash",value:x.manifest.packages[0].packageHash},
 {source:"VNextAdapterCandidateDraft.contract",id:x.draft.id,path:"root.source.packages.0.packageHash",value:x.draft.contract.source.packages[0].packageHash},
 {source:"PlatformRunEvent.payload",id:x.plan.id,path:"root.planned.plan.planId",value:x.plan.payload.planned.plan.planId},
 {source:"PlatformRunEvent.payload",id:x.plan.id,path:"root.planned.plan.basedOn.executionStateHash",value:x.plan.payload.planned.plan.basedOn.executionStateHash},
 {source:"PlatformRunEvent.payload",id:x.plan.id,path:"root.planned.plan.nodes.0.preconditions.0.executionStateHash",value:x.plan.payload.planned.plan.nodes[0].preconditions[0].executionStateHash},
 {source:"PlatformRunEvent.payload",id:x.research.id,path:"root.route.0.plan.basedOn.executionStateHash",value:x.research.payload.route[0].plan.basedOn.executionStateHash},
 {source:"PlatformRunEvent.payload",id:x.research.id,path:"root.route.0.plan.nodes.0.preconditions.0.executionStateHash",value:x.research.payload.route[0].plan.nodes[0].preconditions[0].executionStateHash},
];}
async function phaseBScan(x:Awaited<ReturnType<typeof phaseBSpecimen>>,cell:ReturnType<typeof phaseBCells>[number]){
 const asyncFactory=(nativeProvenance as any).nativeEventProofsWithCandidateCells;
 // Before the new bounded async factory exists, use the exact749 synchronous API for fail-first evidence.
 const native=typeof asyncFactory==="function"?await asyncFactory(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors}):nativeEventProofs(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors} as any);
 const proof=cell.source==="PlatformRunEvent.payload"?native.get(cell.id):ownedMetadataProofs(x.rows).get(`${cell.source}|${cell.id}`);return classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof);
}
describe("finite PhaseB749 source carriers",()=>{
 it.each([0,1,2,3,4,5,6,7,8,9])("classifies only its actual source-backed leaf %#",async i=>{const x=await phaseBSpecimen();const r=await phaseBScan(x,phaseBCells(x)[i]);expect(r.leaks.length).toBe(0);expect(r.hashes.length).toBe(1);});
});

function rehashPhaseBDraft(x:Awaited<ReturnType<typeof phaseBSpecimen>>){const{candidateHash,candidateRef,...body}=x.draft.contract;const hash=`sha256:${metadataDigest(body)}`;x.draft.contract={...body,candidateHash:hash,candidateRef:`adapter-candidate-draft:${metadataDigest({...body,candidateHash:hash})}`};x.draft.candidateRef=x.draft.contract.candidateRef;}
function recomputePhaseBSubject(x:Awaited<ReturnType<typeof phaseBSpecimen>>,change:(page:any)=>void){
 const m=x.rows.mutations[0],sps=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!;const page=structuredClone(sps.payload);change(page);const{hashes,...body}=page;page.hashes=computeStructuredPageStateHashes(body,null);sps.payload=page;sps.id=`fulfillment_sps_${nativeDigest({workRef:x.plan.payload.workRef,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`;m.currentEvidenceHash=page.hashes.executionStateHash;
 const a=page.actions.find((a:any)=>a.derivedIntent==="REGISTRATION_SUBMIT"),c=page.controls.find((c:any)=>c.controlId===a?.controlId);if(a)m.subjectRef=`sps-action:${sha(JSON.stringify({observationId:page.observationId,executionStateHash:page.hashes.executionStateHash,actionId:a.actionId,controlId:a.controlId,surfaceId:c?.surfaceId??null,derivedIntent:a.derivedIntent,evidenceRefs:[...a.evidenceRefs].sort()}))}`;
}
describe("finite PhaseB source boundaries and private async ownership",()=>{
 it.each(["facts","qualification","manifest","draft","site"])("rejects actual package-copy findings for wrong %s provenance",async field=>{
  const x=await phaseBSpecimen();const targets=field==="facts"?[1,2,3,4]:field==="qualification"?[2,3,4]:field==="manifest"?[3,4]:[4];
  if(field==="facts")(x.pkg.facts[0].value as any).ordinary=false;
  if(field==="qualification")x.q.verdict="REJECTED";
  if(field==="manifest")x.manifest.packages[0].qualificationId="foreign-qualification";
  if(field==="draft"){x.draft.contract.source.acceptedEvidenceManifestId="foreign-manifest";rehashPhaseBDraft(x);}
  if(field==="site")x.rows.sites[0].domain="foreign.test";
  for(const i of targets){const r=await phaseBScan(x,phaseBCells(x)[i]);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);}
 });
 it.each(["ambiguity","duplicate-id","stage","owner","source","subject","readiness"])("rejects native subjectRef with wrong %s while retaining an actual hit",async change=>{
  const x=await phaseBSpecimen();if(change==="ambiguity")recomputePhaseBSubject(x,p=>{const a=p.actions.find((a:any)=>a.derivedIntent==="REGISTRATION_SUBMIT");p.actions.push({...a,actionId:`action-${"d".repeat(32)}`,semanticFamily:"COMMIT:OTHER"});});
  if(change==="duplicate-id")recomputePhaseBSubject(x,p=>{const a=p.actions.find((a:any)=>a.derivedIntent==="REGISTRATION_SUBMIT");p.actions.push({...a,derivedIntent:"NON_MUTATING_CONTROL",semanticFamily:"ACTIVATE:OTHER"});});
  if(change==="stage")recomputePhaseBSubject(x,p=>{p.stage="LOGGING_IN";});
  if(change==="owner")x.rows.mutations[0].conveyorAttemptId="foreign";
  if(change==="source")x.rows.mutations[0].observationId="foreign";
  if(change==="subject")x.rows.mutations[0].subjectRef="sps-action:"+"f".repeat(64);
  if(change==="readiness")recomputePhaseBSubject(x,p=>{p.surfaces[0].readiness.blocking=1;});
  const r=await phaseBScan(x,phaseBCells(x)[0]);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);
 });
 it.each(["work","source","triple","kind","field"])("keeps unproven recorded execution hash %s as an actual finding",async change=>{
  const x=await phaseBSpecimen();let i=6;
  if(change==="work")x.plan.payload.workRef="foreign";
  if(change==="source")x.plan.payload.sourceState.capturedAt="2026-10-28T00:00:00.001Z";
  if(change==="triple")x.plan.payload.planned.plan.basedOn.semanticStateHash=`sha256:${"d".repeat(64)}`;
  if(change==="kind"){i=7;const p=x.plan.payload.planned.plan.nodes[0].preconditions[0];Object.assign(p,{kind:"CONTROL_ACTIONABLE",controlId:x.page.controls[2].controlId,capability:"CLICK"});}
  if(change==="field"){i=7;x.plan.payload.planned.plan.nodes[0].preconditions[0].executionStateHash=`sha256:${"f".repeat(64)}`;}
  const r=await phaseBScan(x,phaseBCells(x)[i]);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);
 });
 it.each(["adjacency","order","compiler","version","settlement"])("refuses candidate hash copies under wrong %s ownership",async change=>{
  const x=await phaseBSpecimen();
  if(change==="adjacency")x.events.splice(x.events.indexOf(x.research),0,{...x.research,id:"foreign-adjacent",eventType:"CALLER_EVENT",payload:{}});
  if(change==="order")x.events.splice(x.events.indexOf(x.plan),0,{...x.plan,id:"generic-first-plan",writerId:"platform-run",payload:structuredClone(x.plan.payload)});
  if(change==="adjacency"||change==="order")x.events.forEach((e,i)=>e.sequence=i+1);
  if(change==="version")x.research.id=`adapter_research_${nativeDigest({ref:x.ref,version:999})}`;
  if(change==="settlement")x.terminal.payload.workRef=x.plan.payload.workRef;
  if(change==="compiler"){x.research.payload.proof.accountProven=!x.research.payload.proof.accountProven;const{candidateRef,generatedAt,...body}=x.research.payload;x.research.payload.candidateRef=`adapter-research:${metadataDigest(body)}`;}
  for(const i of [8,9]){const r=await phaseBScan(x,phaseBCells(x)[i]);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);}
 });
 it.each(["missing","draft-id","draft-site","draft-content","fence-id","fence-ref","fence-hash","attempt","source-branch","whole-plan","rebound"])("does not promote a planId from %s context",async change=>{
  const x=await phaseBSpecimen();const fence=x.rows.conveyors[0].policy.routeFence;
  if(change==="missing")x.rows.candidates=[];
  if(change==="draft-id")x.draft.id="foreign";
  if(change==="draft-site")x.draft.siteId="foreign";
  if(change==="draft-content"){x.draft.contract.source.snapshotHash="e".repeat(64);rehashPhaseBDraft(x);}
  if(change==="fence-id")fence.candidateId="foreign";
  if(change==="fence-ref")fence.candidateRef="foreign";
  if(change==="fence-hash")fence.candidateHash=`sha256:${"f".repeat(64)}`;
  if(change==="attempt")x.attempt.blockerDetail.candidateRef="foreign";
  if(change==="source-branch")x.plan.payload.planned.source="AI";
  if(change==="whole-plan"){x.plan.payload.planned.plan.nodes[0].nodeId="caller-node";x.plan.payload.planned.plan.exits[0].from="caller-node";}
  if(change==="rebound"){const id="phase-b-rebound-observation";x.plan.payload.sourceState.observationId=id;x.prepared.payload.sourceState.observationId=id;x.plan.payload.planned.plan.basedOn.observationId=id;}
  const r=await phaseBScan(x,phaseBCells(x)[5]);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);
 });
 it("uses historical immutable content without granting current canary eligibility",async()=>{const x=await phaseBSpecimen();x.draft.status="REVOKED";expect((await phaseBScan(x,phaseBCells(x)[5])).hashes.length).toBe(1);});
 it("does not leak private leaf capabilities through any foreign path/source/container",async()=>{
  const x=await phaseBSpecimen();const f=(nativeProvenance as any).nativeEventProofsWithCandidateCells;const native=await f(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors});const owned=ownedMetadataProofs(x.rows);
  for(const c of phaseBCells(x)){const proof=c.source==="PlatformRunEvent.payload"?native.get(c.id):owned.get(`${c.source}|${c.id}`);for(const body of [{nested:{value:c.value}},{"root.source.packages.0.packageHash":c.value},{cookies:[{value:c.value}]},JSON.stringify({value:c.value})])expect(classifyShortCodeOccurrences(body,c.value,"","root",c.source,proof).leaks.length).toBe(1);expect(classifyShortCodeOccurrences(c.value,c.value,"",c.path,"Cookie.value",proof).hashes.length).toBe(0);expect(classifyShortCodeOccurrences(c.value,c.value,"",c.path,c.source,{...proof}).hashes.length).toBe(0);}
 });
 it("owns a private snapshot before await and detached diagnostics afterward",async()=>{
  const x=await phaseBSpecimen(),cells=phaseBCells(x),fn=(nativeProvenance as any).nativeEventProofsWithCandidateCells;const original=cells[8].value;const foreign=`sha256:${"d".repeat(64)}`;const pending=fn(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors});
  x.research.payload.route[0].plan.basedOn.executionStateHash=foreign;x.plan.payload.planned.plan.basedOn.executionStateHash=foreign;x.rows.conveyors[0].policy.routeFence.candidateId="foreign";
  const proofs=await pending,proof=proofs.get(x.research.id);expect(Boolean(proof)).toBe(true);expect(classifyShortCodeOccurrences(original,original,"",cells[8].path,cells[8].source,proof).hashes.length).toBe(1);expect(classifyShortCodeOccurrences(foreign,foreign,"",cells[8].path,cells[8].source,proof).leaks.length).toBe(1);
  proof.payload.route[0].plan.basedOn.executionStateHash=foreign;(proof.canonical as Map<string,any>).set("root",x.page);expect(classifyShortCodeOccurrences(foreign,foreign,"",cells[8].path,cells[8].source,proof).leaks.length).toBe(1);
 });
 it("accepts no caller precomputed context/map/compiler authority",async()=>{const x=await phaseBSpecimen();let called=false;const foreign={candidateOwners:new Map([[x.research.id,x]]),nativeProofs:new Map([[x.research.id,{cells:new Map()}]]),compiler:()=>{called=true;return x.research.payload;}};const f=(nativeProvenance as any).nativeEventProofsWithCandidateCells;const proof=await f([],[],[],[],[],foreign,foreign);expect(proof.size).toBe(0);expect(called).toBe(false);expect((await phaseBScan(x,phaseBCells(x)[8])).hashes.length).toBe(1);});
});

describe("source replay context reaches the actual SQL loader",()=>{
 it("retains the exact attempt route needed by the private replay witness",async()=>{
  const x=await phaseBSpecimen(),cell=phaseBCells(x)[5];expect((await phaseBScan(x,cell)).hashes.length).toBe(1);
  const tables:Record<string,any[]>={Site:x.rows.sites,SitePermissionEvidence:[],VNextAdapterCandidateDraft:x.rows.candidates,AnonymousSiteEnrichment:[],SiteEvidencePackage:x.rows.packages,EvidenceQualification:x.rows.qualifications,AcceptedEvidenceManifest:x.rows.manifests,AuditEvent:[],PlacementConveyor:x.rows.conveyors,PlacementMutationIntent:x.rows.mutations,BudgetLedgerEntry:x.rows.budgets,SiteAccountCredential:x.rows.credentialMetadata,RegistrationMailboxLease:[],RegistrationMailboxAllocationReceipt:[],RegistrationMailReservationReceipt:[],RegistrationMailReservationLifecycle:[],PlatformRunEvent:x.events,PlatformRun:[x.run]};
  const db={$queryRawUnsafe:async(sql:string)=>{const table=/FROM "([A-Za-z]+)"/u.exec(sql)?.[1];if(table==="PlacementConveyorAttempt")return x.rows.attempts.map((a:any)=>{const{route,...rest}=a;return /a\."route"/u.test(sql)?{...rest,route}:rest;});if(!table||!Object.hasOwn(tables,table))throw Error("TEST_UNEXPECTED_METADATA_READ");return tables[table];}};
  const{nativeProofs}=await loadShortCodeProofs(db as any);const r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,nativeProofs.get(cell.id));expect(r.leaks.length).toBe(0);expect(r.hashes.length).toBe(1);
 });
});

function phaseBStoredPackage(x:Awaited<ReturnType<typeof phaseBSpecimen>>){return{schemaVersion:x.pkg.schemaVersion,domain:x.pkg.domain,resultId:x.pkg.resultId,terminalStatus:x.pkg.terminalStatus,visitedUrls:x.pkg.visitedUrls,redirects:x.pkg.redirects,facts:x.pkg.facts,counters:x.pkg.counters};}
function phaseBRegeneratePackage(x:Awaited<ReturnType<typeof phaseBSpecimen>>){return createSiteEvidencePackage({domain:x.pkg.domain,resultId:x.pkg.resultId,terminalStatus:x.pkg.terminalStatus as "EVIDENCE_READY",facts:x.pkg.facts.map(({evidenceHash,...fact})=>fact),visitedUrls:x.pkg.visitedUrls,redirects:x.pkg.redirects,counters:x.pkg.counters});}
function phaseBRebindRawPackage(x:Awaited<ReturnType<typeof phaseBSpecimen>>,providedHash?:string){
 x.pkg.packageHash=providedHash??metadataDigest(phaseBStoredPackage(x));x.q.packageHash=x.pkg.packageHash;
 const{id,qualificationHash,...q}=x.q;x.q.qualificationHash=metadataDigest(q);
 Object.assign(x.manifest.packages[0],{packageHash:x.pkg.packageHash,qualificationHash:x.q.qualificationHash});const{id:manifestId,manifestHash,...manifest}=x.manifest;x.manifest.manifestHash=metadataDigest(manifest);
 x.draft.contract.source.packages[0].packageHash=x.pkg.packageHash;x.draft.contract.source.manifestHash=x.manifest.manifestHash;rehashPhaseBDraft(x);
}
describe("physical package witnesses require the actual frozen canonicalizer",()=>{
 it.each(["duplicate-visited","query-visited","fragment-fact","secret-field","query-value"])("rejects a rebound raw package digest for %s on all four carriers",async change=>{
  const x=await phaseBSpecimen();if(change==="duplicate-visited")x.pkg.visitedUrls.push(x.pkg.visitedUrls[0]);if(change==="query-visited")x.pkg.visitedUrls[0]+="?caller=ordinary";
  if(change==="fragment-fact")x.pkg.facts[0].url+="#caller";if(change==="secret-field")(x.pkg.facts[0].value as any).secretDebug="ordinary";if(change==="query-value")(x.pkg.facts[0].value as any).pageUrl=x.pkg.facts[0].url+"?caller=ordinary";
  const fact=x.pkg.facts[0];fact.evidenceHash=metadataDigest({kind:fact.kind,url:fact.url,value:fact.value,provenance:fact.provenance});phaseBRebindRawPackage(x);
  // The actual frozen producer, including its complete sanitizer, changes the supplied body. Rebasing every
  // copied hash does not turn that noncanonical body into generated source provenance.
  expect(phaseBRegeneratePackage(x).packageHash===x.pkg.packageHash).toBe(false);
  for(const i of [1,2,3,4]){const c=phaseBCells(x)[i];expect.soft(await phaseBScan(x,c)).toEqual({leaks:[c.path],hashes:[]});}
 });
});

describe("complete package canonical output, not only regenerated G",()=>{
 it.each(["duplicate-visited","query-visited","fragment-fact","secret-field","query-value"])("rejects sanitized G attached to raw noncanonical %s body on all four carriers",async change=>{
  const x=await phaseBSpecimen();if(change==="duplicate-visited")x.pkg.visitedUrls.push(x.pkg.visitedUrls[0]);if(change==="query-visited")x.pkg.visitedUrls[0]+="?caller=ordinary";
  if(change==="fragment-fact")x.pkg.facts[0].url+="#caller";if(change==="secret-field")(x.pkg.facts[0].value as any).secretDebug="ordinary";if(change==="query-value")(x.pkg.facts[0].value as any).pageUrl=x.pkg.facts[0].url+"?caller=ordinary";
  const fact=x.pkg.facts[0];fact.evidenceHash=metadataDigest({kind:fact.kind,url:fact.url,value:fact.value,provenance:fact.provenance});const regenerated=phaseBRegeneratePackage(x);phaseBRebindRawPackage(x,regenerated.packageHash);
  expect(phaseBRegeneratePackage(x).packageHash===x.pkg.packageHash).toBe(true);expect(JSON.stringify(regenerated)===JSON.stringify({...phaseBStoredPackage(x),packageHash:x.pkg.packageHash})).toBe(false);
  for(const i of [1,2,3,4]){const c=phaseBCells(x)[i];expect.soft(await phaseBScan(x,c)).toEqual({leaks:[c.path],hashes:[]});}
 });
 it("preserves canonical nullable-FK source and the producer's safe structural response path",async()=>{
  const x=await phaseBSpecimen();expect(x.pkg.resultId===null).toBe(true);expect(x.pkg.acquisitionRunId===undefined).toBe(true);
  (x.pkg.facts[0].value as any).responseSecretPath=["session","accessToken"];
  const regenerated=phaseBRegeneratePackage(x);Object.assign(x.pkg,regenerated);phaseBRebindRawPackage(x,regenerated.packageHash);
  expect(JSON.stringify(phaseBRegeneratePackage(x))===JSON.stringify({...phaseBStoredPackage(x),packageHash:x.pkg.packageHash})).toBe(true);
  for(const i of [1,2,3,4])expect((await phaseBScan(x,phaseBCells(x)[i])).hashes.length).toBe(1);
 });
});

describe("the same producer owns existing outer fact hashes",()=>{
 it("retains a canonical fact positive and refuses a raw secret-named-field hash",async()=>{
  const x=await phaseBSpecimen(),source="SiteEvidencePackage.facts";
  let proof=ownedMetadataProofs(x.rows).get(`${source}|${x.pkg.id}`),value=x.pkg.facts[0].evidenceHash;
  expect(classifyShortCodeOccurrences(x.pkg.facts,value,"","root",source,proof)).toEqual({leaks:[],hashes:["root.0.evidenceHash"]});
  (x.pkg.facts[0].value as any).secretDebug="ordinary";const f=x.pkg.facts[0];f.evidenceHash=metadataDigest({kind:f.kind,url:f.url,value:f.value,provenance:f.provenance});phaseBRebindRawPackage(x);value=f.evidenceHash;
  expect(phaseBRegeneratePackage(x).facts[0].evidenceHash===value).toBe(false);proof=ownedMetadataProofs(x.rows).get(`${source}|${x.pkg.id}`);
  expect(classifyShortCodeOccurrences(x.pkg.facts,value,"","root",source,proof)).toEqual({leaks:["root.0.evidenceHash"],hashes:[]});
 });
});

// Independent, explicit before-proof for the proposed future fixture producer. The complete actual factory must
// later calibrate against this version/order/UTF-8 equation; no missing export is used as a semantic failure.
function expectedFixturePermission(siteId: string, domain: string) {
 const permission={siteId,evidenceType:"synthetic",evidenceReference:`synthetic:${domain}`,registrySource:"ec-loopback-fixture",registryRow:1,scope:["automation:execute","content:publish"]};
 return {...permission,registryDigest:sha(JSON.stringify({schemaVersion:"email-confirmation-fixture-permission/v1",domain,permission}))};
}
function permissionSpecimen(){
 const x=specimen();x.rows.sites=[{id:x.run.siteId,domain:x.attempt.domain}];
 const permission={id:"fixture-permission",...expectedFixturePermission(x.run.siteId,x.attempt.domain),documentHash:null,validUntil:null,revokedAt:null,note:null,appliedByUserId:null,
  writerId:"legacy:SitePermissionEvidence",sourceLane:"LEGACY",intentId:null,runId:null,cohortId:null,policyVersion:null,mutationIntentId:null,ownershipChallengeId:null};
 x.rows.permissions=[permission];return{...x,permission};
}
function permissionScan(x:ReturnType<typeof permissionSpecimen>,...providedProof:any[]){
 const proof=providedProof.length?providedProof[0]:ownedMetadataProofs(x.rows).get(`SitePermissionEvidence.registryDigest|${x.permission.id}`);
 const value=x.permission.registryDigest;expect(value.length>0).toBe(true);
 return classifyShortCodeOccurrences(value,value,"registryDigest","root","SitePermissionEvidence.registryDigest",proof);
}
function permissionDatabase(x:ReturnType<typeof permissionSpecimen>,omitField?:string){
 const tables:Record<string,any[]>={Site:x.rows.sites,SitePermissionEvidence:x.rows.permissions,VNextAdapterCandidateDraft:[],AnonymousSiteEnrichment:[],SiteEvidencePackage:[],EvidenceQualification:[],AcceptedEvidenceManifest:[],AuditEvent:[],PlacementConveyor:[],PlacementConveyorAttempt:x.rows.attempts,PlacementMutationIntent:x.rows.mutations,BudgetLedgerEntry:x.rows.budgets,SiteAccountCredential:x.rows.credentialMetadata,RegistrationMailboxLease:[],RegistrationMailboxAllocationReceipt:[],RegistrationMailReservationReceipt:[],RegistrationMailReservationLifecycle:[],PlatformRunEvent:x.events,PlatformRun:[x.run]};
 return{$queryRawUnsafe:async(sql:string)=>{const table=/FROM "([A-Za-z]+)"/u.exec(sql)?.[1];if(!table||!Object.hasOwn(tables,table))throw Error("TEST_UNEXPECTED_METADATA_READ");
  if(table==="SitePermissionEvidence"){
   const columns=[...sql.slice(0,sql.indexOf(" FROM ")).matchAll(/"([A-Za-z]+)"/gu)].map(m=>m[1]);
   return x.rows.permissions.map((row:any)=>Object.fromEntries(columns.filter(k=>k!==omitField).map(k=>[k,row[k]])));
  }
  return tables[table];}};
}
describe("forward fixture permission source has one private leaf",()=>{
 it("classifies its complete recomputable fixture output in the exact native registration context",()=>{
  const x=permissionSpecimen();expect(fixturePermissionData(x.run.siteId,x.attempt.domain)).toEqual(expectedFixturePermission(x.run.siteId,x.attempt.domain));
  expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});
 });
 it("loads the exact permission source fields through the real read-only context factory",async()=>{
  const x=permissionSpecimen(),{ownedProofs}=await loadShortCodeProofs(permissionDatabase(x) as any);
  expect(permissionScan(x,ownedProofs.get(`SitePermissionEvidence.registryDigest|${x.permission.id}`))).toEqual({leaks:[],hashes:["root"]});
 });
 it("keeps UUID-family analogs and unrelated production-shaped digests UNKNOWN",()=>{
  for(const value of ["00000000-0000-4000-8000-000000009357",sha(`registry|reference.test`),sha(JSON.stringify({source:"ec-loopback-fixture",entries:[{domain:"reference.test",evidenceType:"synthetic",evidenceReference:"synthetic:reference.test",row:1}]}))]){
   const x=permissionSpecimen();x.permission.registryDigest=value;expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
  }
 });
 it.each(["siteId","evidenceType","evidenceReference","registrySource","registryRow","scope","registryDigest","documentHash","validUntil","revokedAt","note","appliedByUserId","writerId","sourceLane","intentId","runId","cohortId","policyVersion","mutationIntentId","ownershipChallengeId","unknown"])("refuses changed canonical/default permission field %s with an actual root hit",field=>{
  const x=permissionSpecimen(),row=x.permission as any;
  if(field==="scope")row.scope=[...row.scope].reverse();else if(field==="registryRow")row[field]=2;else if(field==="registryDigest")row[field]="f".repeat(64);else row[field]="foreign-caller";
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
 });
 it.each(["site","domain","duplicate-site","attempt","run","accepted","mutation","credential","generic"])("refuses missing/wrong native registration owner %s",field=>{
  const x=permissionSpecimen();
  if(field==="site")x.rows.sites=[];if(field==="domain")x.rows.sites[0].domain="foreign.test";if(field==="duplicate-site")x.rows.sites.push({...x.rows.sites[0]});
  if(field==="attempt")x.attempt.siteId="foreign-site";if(field==="run")x.run.siteId="foreign-site";if(field==="accepted")x.rows.nativeEvents=x.events.filter(e=>e.id!==x.accepted.id);
  if(field==="mutation")x.rows.mutations=x.rows.mutations.filter((m:any)=>m.operation!=="REGISTRATION_SUBMIT");if(field==="credential")x.rows.credentialMetadata=[];if(field==="generic")x.rows.nativeEvents=[];
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
 });
 it.each(["registryDigest","siteId","scope","note","writerId","sourceLane"])("requires the actual SQL projection field %s",async field=>{
  const x=permissionSpecimen(),{ownedProofs}=await loadShortCodeProofs(permissionDatabase(x,field) as any);
  expect(permissionScan(x,ownedProofs.get(`SitePermissionEvidence.registryDigest|${x.permission.id}`))).toEqual({leaks:["root"],hashes:[]});
 });
 it("refuses foreign copies even when source labels and the native context look valid",()=>{
  const x=permissionSpecimen(),other=fixturePermissionData("foreign-site","foreign.test");x.permission.registryDigest=other.registryDigest;
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
 });
 it("keeps every sibling/path/source/serialized or copied handle outside the private root capability",()=>{
  const x=permissionSpecimen(),value=x.permission.registryDigest,proof=ownedMetadataProofs(x.rows).get(`SitePermissionEvidence.registryDigest|${x.permission.id}`)!;
  expect(permissionScan(x,proof)).toEqual({leaks:[],hashes:["root"]});
  for(const [source,body] of [["Cookie.value",value],["SitePermissionEvidence.note",value],["Unknown.registryDigest",value],["SitePermissionEvidence.registryDigest",{nested:value}],["SitePermissionEvidence.registryDigest",{registryDigest:value}],["SitePermissionEvidence.registryDigest",{"root.registryDigest":value}],["SitePermissionEvidence.registryDigest",{"0":value}],["SitePermissionEvidence.registryDigest",JSON.stringify({registryDigest:value})],["SitePermissionEvidence.registryDigest",{[value]:"ordinary"}],["SitePermissionEvidence.registryDigest",{origins:[{localStorage:[{value}]}]}]] as const){
   const r=classifyShortCodeOccurrences(body,value,"","root",source,proof);expect(r.leaks.length).toBe(1);expect(r.hashes.length).toBe(0);expect(JSON.stringify(r).includes(value)).toBe(false);
  }
  for(const handle of [{...proof},{source:proof.source,cells:new Map(proof.cells)},JSON.parse(JSON.stringify(proof))])expect(permissionScan(x,handle)).toEqual({leaks:["root"],hashes:[]});
  const altered="f".repeat(64);(proof.cells as Map<string,string>).set("root",altered);(proof.cells as Map<string,string>).set("root.nested",value);
  expect(permissionScan(x,proof)).toEqual({leaks:[],hashes:["root"]});x.permission.registryDigest=altered;
  expect(permissionScan(x,proof)).toEqual({leaks:["root"],hashes:[]});
 });
 it("rejects unknown flat keys, descriptor accessors and noncanonical scope arrays",()=>{
  for(const change of [(r:any)=>{r["root.registryDigest"]=r.registryDigest;},(r:any)=>{r[Symbol("caller")]=true;},(r:any)=>{Object.defineProperty(r,"registrySource",{get:()=>"ec-loopback-fixture",enumerable:true});},(r:any)=>{r.scope.extra="caller";},(r:any)=>{r.scope[Symbol("caller")]=true;},(r:any)=>{Object.defineProperty(r.scope,"0",{get:()=>"automation:execute",enumerable:true});}]){
   const x=permissionSpecimen();change(x.permission);expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
  }
 });
 it("retains row identity in the scalar SQL read while refusing an actual UUID-family analog hit",async()=>{
  const x=permissionSpecimen(),code="9357";x.permission.registryDigest="00000000-0000-4000-8000-000000009357";expect(x.permission.registryDigest.includes(code)).toBe(true);
  let scalarRead=false;const metadata=permissionDatabase(x),db={$queryRawUnsafe:async(sql:string,...args:any[])=>{
   if(sql.includes("information_schema.columns"))return[{table_name:"SitePermissionEvidence",column_name:"registryDigest"}];
   if(sql.includes(" AS value FROM ")){scalarRead=true;expect(sql.startsWith('SELECT "id", "registryDigest" AS value FROM "SitePermissionEvidence"')).toBe(true);expect(args[0]===code).toBe(true);return[{id:x.permission.id,value:x.permission.registryDigest}];}
   return metadata.$queryRawUnsafe(sql);
  }};
  const found=await scanDatabaseShortCode(db as any,code);expect(scalarRead).toBe(true);expect(found.rawMatchingRows).toBe(1);expect(found.classifiedHashes.length).toBe(0);expect(found.findings).toEqual([{surface:"db:SitePermissionEvidence.registryDigest",needle:0}]);
 });
});

describe("permission source primitives are own data, not getter results",()=>{
 it("retains genuine complete constructor output with native registration ownership",()=>{
  const x=permissionSpecimen(),actual=fixturePermissionData(x.run.siteId,x.attempt.domain);
  expect(x.permission.registryDigest===actual.registryDigest).toBe(true);expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});
 });
 it.each(["scope","site"])("refuses plain wrong %s own data",kind=>{
  const x=permissionSpecimen();if(kind==="scope")x.permission.scope=["caller:wrong","caller:other"];else x.rows.sites=[{id:"foreign-site",domain:"foreign.test"}];
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
 });
 it("does not promote scope Proxy get-trap strings over its wrong own data",()=>{
  const x=permissionSpecimen(),actual=fixturePermissionData(x.run.siteId,x.attempt.domain);let reads=0;
  const scope=new Proxy(["caller:wrong","caller:other"],{get(target,key,receiver){if(key==="0"||key==="1"){reads++;return actual.scope[Number(key)];}return Reflect.get(target,key,receiver);}});
  expect(Array.isArray(scope)).toBe(true);expect(Object.getPrototypeOf(scope)).toBe(Array.prototype);expect(Reflect.ownKeys(scope)).toEqual(["0","1","length"]);
  expect(Object.getOwnPropertyDescriptor(scope,"0")!.value).toBe("caller:wrong");expect(Object.getOwnPropertyDescriptor(scope,"1")!.value).toBe("caller:other");
  expect(scope[0]===actual.scope[0]&&scope[1]===actual.scope[1]).toBe(true);reads=0;x.permission.scope=scope;
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});expect(reads).toBe(0);
 });
 it("does not promote Site Proxy get-trap identity/domain over its foreign own data",()=>{
  const x=permissionSpecimen();let reads=0;
  const site=new Proxy({id:"foreign-site",domain:"foreign.test"},{get(target,key,receiver){if(key==="id"){reads++;return x.run.siteId;}if(key==="domain"){reads++;return x.attempt.domain;}return Reflect.get(target,key,receiver);}});
  expect(Object.getOwnPropertyDescriptor(site,"id")!.value).toBe("foreign-site");expect(Object.getOwnPropertyDescriptor(site,"domain")!.value).toBe("foreign.test");
  expect(site.id===x.run.siteId&&site.domain===x.attempt.domain).toBe(true);reads=0;x.rows.sites=[site];
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});expect(reads).toBe(0);
 });
 it("does not cross-bind a Site domain accessor between constructor and native owner",()=>{
  const x=permissionSpecimen(),foreign=fixturePermissionData(x.run.siteId,"foreign.test");Object.assign(x.permission,foreign);let reads=0;
  const site={id:x.run.siteId,get domain(){reads++;return reads===1?"foreign.test":x.attempt.domain;}};
  x.rows.sites=[site];expect(Object.hasOwn(Object.getOwnPropertyDescriptor(site,"domain")!,"get")).toBe(true);
  expect(x.permission.registryDigest===fixturePermissionData(x.run.siteId,x.attempt.domain).registryDigest).toBe(false);
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});expect(reads).toBe(0);
 });
 it.each(["site","scope","row"])("rejects opaque %s Proxies even with otherwise genuine own data",kind=>{
  const x=permissionSpecimen();if(kind==="site")x.rows.sites=[new Proxy(x.rows.sites[0],{})];
  if(kind==="scope")x.permission.scope=new Proxy(x.permission.scope,{});if(kind==="row")x.rows.permissions=[new Proxy(x.permission,{})];
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
 });
 it("rejects a scope hole beyond the two actual constructor cells",()=>{
  const x=permissionSpecimen();x.permission.scope.length=3;expect(Reflect.ownKeys(x.permission.scope)).toEqual(["0","1","length"]);
  expect(permissionScan(x)).toEqual({leaks:["root"],hashes:[]});
 });
});

// Real source constructors over hermetic in-memory repositories/fetch. No provider, HTTP, browser or database I/O.
async function actualWholeSourceRecords() {
 const domain="reference.test",site={id:"reference-site",domain,url:`https://${domain}`,status:"candidate",automationAllowed:true,requiresCaptcha:false,requiresProxy:false,disabledUntil:null,notes:null};
 const html='<html><title>Fixture</title><form method="post" action="/register"><label>Email<input type="email" name="email" required></label><label>Password<input type="password" name="password" required></label><button type="submit">Register</button></form><p>After you sign up, we will email you a verification code to confirm your email address.</p></html>';
 let observation:any=null,pkg:any=null;const calls={fetch:0,permission:0,package:0};
 const db:any={site:{findUnique:async()=>site},anonymousSiteEnrichment:{create:async({data}:any)=>observation={id:"whole-http-source",...data,observedAt:new Date(data.observedAt),blockedReason:data.blockedReason??null},findUnique:async()=>observation},sitePermissionEvidence:{findUnique:async()=>{calls.permission++;throw Error("TEST_PERMISSION_BRANCH_FORBIDDEN");}},siteEvidencePackage:{findUnique:async()=>null,create:async({data}:any)=>{calls.package++;return pkg={id:"whole-package",...data,createdAt:new Date()};},findMany:async()=>[pkg]},$transaction:async(fn:any)=>fn(db)};
 vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-28T00:00:00.000Z"));
 try {
  const config=new ConfigService({AI_PROVIDER_ENABLED:"true",AI_EVIDENCE_ACQUISITION_ENABLED:"true"});
  const source=PlatformAnonymousEnrichmentService.createForTest(db,new PlatformFlagsService(config),config,(async(input:any)=>{calls.fetch++;const u=new URL(input.url);if(u.hostname!==domain)throw Error("TEST_NETWORK_FORBIDDEN");return{url:u.href,status:200,headers:{"content-type":u.pathname==="/robots.txt"?"text/plain":"text/html"},body:u.pathname==="/robots.txt"?"User-agent: *\nAllow: /":html,redirects:0,redirectChain:[]};}) as never);
  await source.enrich(site.id);expect(observation.blockedReason===null).toBe(true);
  await new PlatformSiteEvidencePackageService(db).materializeHttp({siteId:site.id,source:{id:observation.id,expectedContentHash:observation.contentHash}});
 } finally {vi.useRealTimers();}
 expect(calls.fetch>0&&calls.permission===0&&calls.package===1).toBe(true);
 const qb={schemaVersion:"evidence-qualification-v1",packageId:pkg.id,packageHash:pkg.packageHash,domain,verdict:"ACCEPTED",reasonCode:"VALIDATED",extractorVersion:"selected-site-evidence-package-v1",validatorRevision:"whole-source-control"},q={...qb,id:"whole-qualification",qualificationHash:metadataDigest(qb)};
 const mb={schemaVersion:"accepted-evidence-manifest-v1",domain,packages:[{packageId:pkg.id,packageHash:pkg.packageHash,qualificationId:q.id,qualificationHash:q.qualificationHash}]},manifest={...mb,id:"whole-manifest",manifestHash:metadataDigest(mb)};
 db.acceptedEvidenceManifest={findUnique:async()=>manifest};db.evidenceQualification={findMany:async()=>[q]};
 const snapshot=await new PlatformAcceptedEvidenceMaterializerService(db,new PlatformEvidenceAggregationService(db)).materialize({manifestId:manifest.id,expectedManifestHash:manifest.manifestHash});
 const{httpCostUsd,...projectedObservation}=observation;
 // Timers supply the recorded value, while pg returns native Date instances. Detach after restoring timers
 // so this SQL-shaped source uses native Date own data rather than the fake-clock constructor prototype.
 const databaseObservation=structuredClone(projectedObservation),databasePackage=structuredClone(pkg);
 expect(Object.getPrototypeOf(databaseObservation.observedAt)===Date.prototype&&Object.getPrototypeOf(databasePackage.createdAt)===Date.prototype).toBe(true);
 return{site,observation:databaseObservation,pkg:databasePackage,q,manifest,snapshot,calls};
}
async function actual16Specimen() {
 const x=await phaseBSpecimen(),whole=await actualWholeSourceRecords();x.rows.observations=[whole.observation];x.rows.packages=[whole.pkg];x.rows.qualifications=[whole.q];x.rows.manifests=[whole.manifest];x.rows.sites=[{id:x.run.siteId,domain:x.attempt.domain}];
 Object.assign(x.draft,{acceptedEvidenceManifestId:whole.manifest.id,manifestHash:whole.manifest.manifestHash,snapshotHash:whole.snapshot.snapshotHash});Object.assign(x.draft.contract.source,{acceptedEvidenceManifestId:whole.manifest.id,manifestHash:whole.manifest.manifestHash,snapshotHash:whole.snapshot.snapshotHash,aggregatePackageHash:whole.snapshot.source.packageHash,packages:whole.snapshot.source.aggregation!.packages});
 rehashPhaseBDraft(x);const detail={routeReason:"VNEXT_CANDIDATE_READY",candidateId:x.draft.id,candidateRef:x.draft.candidateRef,candidateHash:x.draft.contract.candidateHash};x.attempt.blockerDetail={...detail};x.rows.conveyors[0].policy.routeFence={...detail};
 const registration=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="REGISTER")!,page=structuredClone(x.page),at=Date.parse(page.capturedAt);page.observationId=`obs_${sha(JSON.stringify({workRef:registration.id,contextGeneration:page.session.contextGeneration,url:page.site.location.origin+page.site.location.path,at})).slice(0,40)}`;
 x.prepared.payload.sourceState=structuredClone(page);x.plan.payload.sourceState=structuredClone(page);x.plan.payload.planned=structuredClone(planVNextCandidateSemanticReplay(x.draft.contract as any,page,"REGISTRATION"));
 const admitted=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===x.rows.mutations[0].observationId)!;admitted.payload=structuredClone(page);admitted.id=`fulfillment_sps_${nativeDigest({workRef:registration.id,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`;Object.assign(x.rows.mutations[0],{observationId:page.observationId,currentEvidenceHash:page.hashes.executionStateHash});
 const action=page.actions.find(a=>a.derivedIntent==="REGISTRATION_SUBMIT")!,control=page.controls.find(c=>c.controlId===action.controlId)!;x.rows.mutations[0].subjectRef=`sps-action:${sha(JSON.stringify({observationId:page.observationId,executionStateHash:page.hashes.executionStateHash,actionId:action.actionId,controlId:action.controlId,surfaceId:control.surfaceId,derivedIntent:action.derivedIntent,evidenceRefs:[...action.evidenceRefs].sort()}))}`;
 x.events.splice(x.events.indexOf(admitted),1);x.events.splice(x.events.indexOf(x.plan)+1,0,admitted);
 const prefill=registrationMailboxPrefillState();prefill.site.siteId=x.run.siteId;prefill.site.canonicalHost=x.attempt.domain;prefill.site.location.origin=x.accepted.payload.intent.canonicalOrigin;{const{hashes,...body}=prefill;prefill.hashes=computeStructuredPageStateHashes(body,null);}
 const source={...registration,id:`fulfillment_sps_${nativeDigest({workRef:registration.id,observationId:prefill.observationId,executionStateHash:prefill.hashes.executionStateHash})}`,eventType:"STRUCTURED_PAGE_STATE",payload:prefill};x.events.splice(x.events.indexOf(x.prepared),0,source);
 const plan=registrationPlanFromCurrentState(prefill,x.attempt.domain),suffix="00000000-0000-4000-8000-000000000001",hex=(tag:string)=>sha(tag+"|"+suffix),c=x.rows.credentialMetadata[0];Object.assign(c,{registrationPlanHash:plan.planHash,emailAccountId:"whole-mailbox",registrationBindingHash:hex("mailbox-binding"),registrationOwnerIdentity:`fulfillment_owner_${hex("owner").slice(0,24)}`,registrationLeaseId:"whole-lease",registrationReceiptId:"whole-allocation"});
 const expiry=new Date("2026-10-28T00:40:00.000Z"),lease={id:c.registrationLeaseId,ownerIdentity:c.registrationOwnerIdentity,domain:x.attempt.domain,siteId:x.run.siteId,registrationPlanHash:plan.planHash,emailAccountId:c.emailAccountId,expiresAt:expiry,sourceLane:"VNEXT",runId:x.run.id},allocation={...lease,id:c.registrationReceiptId,leaseId:lease.id,schemaVersion:"registration-mailbox-allocation/v1",selectionPolicyRevision:"synthetic",selectionRank:0,allocationHash:hex("allocation")},receipt={id:"whole-reservation",schemaVersion:"registration-mail-reservation/v1",domain:x.attempt.domain,siteId:x.run.siteId,registrationPlanHash:plan.planHash,emailAccountId:c.emailAccountId,mailboxBindingHash:c.registrationBindingHash,manifestHash:hex("m"),authorityHash:hex("a"),snapshotHash:hex("s"),executionOperationHash:hex("execution-operation"),purposeRevision:`vnext-registration:${x.run.id}`,policyRevision:"registration-mail-reservation-v1",freshnessAfter:new Date("2026-10-27T23:59:59.000Z"),allowedHosts:[x.attempt.domain],allowedHostsHash:sha("hosts|"+x.attempt.domain),expiresAt:expiry,reservationHash:hex("reservation")},life={id:"reference-reservation",receiptId:receipt.id,executionOperationHash:receipt.executionOperationHash,status:"ACTIVE",brokerReservationId:"broker-"+suffix,expiresAt:expiry,consumedAt:null,cancelledAt:null};
 x.rows.mailboxLeases=[lease];x.rows.mailboxAllocations=[allocation];x.rows.mailReservations=[receipt];x.rows.mailLifecycles=[life];
 for(const m of x.rows.mutations){const fact=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact?.mutationIntentRef===m.id)!.payload.fact;Object.assign(m,{status:"SETTLED",dispatchReceiptRef:`dispatch:${sha(m.id)}`,settlementReceiptRef:`settlement:${sha(m.id+":"+fact.kind)}`,reconciliationCode:fact.kind,dispatchedAt:new Date("2026-10-28T00:00:00.000Z")});}
 x.events.forEach((e,i)=>e.sequence=i+1);const terminalState=x.events.find(e=>e.runId===x.run.id&&e.sequence===x.research.sequence-1)!.payload.state;const compiled=await compileAdapterResearchCandidate({fulfillmentRef:x.ref,domain:x.attempt.domain,generatedAt:x.research.payload.generatedAt,plans:[{planned:x.plan.payload.planned,sourceState:page,resultState:terminalState.latestPageState}],accountProven:false,placementPersisted:false,verifiedPublic:null,replayValidated:false,repairCount:0});x.research.payload=structuredClone(compiled);
 return{...x,whole,source,c,lease,allocation,receipt,life,page};
}
function actual16Cells(x:Awaited<ReturnType<typeof actual16Specimen>>){const verified=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!;return[
 {source:"RegistrationMailReservationReceipt.reservationHash",id:x.receipt.id,path:"root",value:x.receipt.reservationHash},
 {source:"RegistrationMailReservationReceipt.mailboxBindingHash",id:x.receipt.id,path:"root",value:x.receipt.mailboxBindingHash},
 {source:"SiteAccountCredential.registrationBindingHash",id:x.c.id,path:"root",value:x.c.registrationBindingHash},
 {source:"VNextAdapterCandidateDraft.snapshotHash",id:x.draft.id,path:"root",value:x.draft.snapshotHash},
 {source:"VNextAdapterCandidateDraft.contract",id:x.draft.id,path:"root.source.snapshotHash",value:x.draft.contract.source.snapshotHash},
 {source:"PlacementMutationIntent.observationId",id:x.rows.mutations[0].id,path:"root",value:x.rows.mutations[0].observationId},
 {source:"PlatformRunEvent.payload",id:x.prepared.id,path:"root.sourceState.observationId",value:x.prepared.payload.sourceState.observationId},
 {source:"PlatformRunEvent.payload",id:x.plan.id,path:"root.sourceState.observationId",value:x.plan.payload.sourceState.observationId},
 {source:"PlatformRunEvent.payload",id:x.plan.id,path:"root.planned.plan.basedOn.observationId",value:x.plan.payload.planned.plan.basedOn.observationId},
 {source:"PlatformRunEvent.payload",id:verified.id,path:"root.outputHash",value:verified.payload.outputHash},
 {source:"AnonymousSiteEnrichment.contentHash",id:x.whole.observation.id,path:"root",value:x.whole.observation.contentHash},
 {source:"SiteEvidencePackage.facts",id:x.whole.pkg.id,path:`root.${x.whole.pkg.facts.findIndex((f:any)=>f.kind==="AUTONOMOUS_RESEARCH")}.value.observerContentHash`,value:x.whole.observation.contentHash},
 {source:"SiteEvidencePackage.provenance",id:x.whole.pkg.id,path:"root.acquisition.observerContentHash",value:x.whole.observation.contentHash},
 {source:"PlatformRunEvent.payload",id:x.research.id,path:"root.route.0.plan.planId",value:x.plan.payload.planned.plan.planId},
 {source:"PlacementMutationIntent.subjectRef",id:x.rows.mutations[0].id,path:"root",value:x.rows.mutations[0].subjectRef},
 {source:"PlacementMutationIntent.settlementReceiptRef",id:x.rows.mutations[0].id,path:"root",value:x.rows.mutations[0].settlementReceiptRef},
];}
async function actual16Scan(x:Awaited<ReturnType<typeof actual16Specimen>>,cell:ReturnType<typeof actual16Cells>[number]){const proofs=cell.source==="PlatformRunEvent.payload"?await nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors}):ownedMetadataProofs(x.rows);const proof=proofs.get(cell.source==="PlatformRunEvent.payload"?cell.id:cell.source+"|"+cell.id);return classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof as any);}
describe("actual16 whole-source public-entrypoint positives",()=>{
 it.each([0,1,2,3,4,5,6,7,8,9,10,11,12,13,15])("classifies complete constructor and native source edge %#",async i=>{const x=await actual16Specimen(),cell=actual16Cells(x)[i],found=await actual16Scan(x,cell);expect(found.leaks.length).toBe(0);expect(found.hashes.length).toBe(1);});
 it("preserves the already-owned REG subject without expanding operation branches",async()=>{const x=await actual16Specimen();const found=await actual16Scan(x,actual16Cells(x)[14]);expect(found.leaks.length).toBe(0);expect(found.hashes.length).toBe(1);});
});

async function appendActualConfirmation(x:Awaited<ReturnType<typeof actual16Specimen>>) {
 const terminalRequest=x.terminal.payload.workRef,cut=x.events.findIndex(e=>e.id===terminalRequest);x.events.splice(cut);
 let state=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE").at(-1)!.payload.state;const reducer=new FulfillmentReducer(),header={runId:x.run.id,writerId:"platform-placement-fulfillment-durable",sourceLane:"VNEXT",intentId:x.run.intentId,cohortId:x.run.cohortId,policyVersion:x.run.policyVersion};
 const push=(id:string,eventType:string,payload:any)=>{const e={...header,id,eventType,payload,sequence:x.events.length+1};x.events.push(e);return e;};
 const loginWork=requestedWork(state,x.accepted.payload.intent,"CLEAN_LOGIN");push(loginWork.ref,"FULFILLMENT_WORK_REQUESTED",{schemaVersion:"fulfillment-work/v1",work:loginWork});
 async function loginSnapshot(path:string,verified:boolean){const time="2026-10-28T00:00:00.000Z",url=x.page.site.location.origin+path,gen=3,executionRef=`obs_${sha(JSON.stringify({workRef:loginWork.ref,contextGeneration:gen,url,at:Date.parse(time)})).slice(0,40)}`;const raw=await extractWorkerStructuredPageState({url:()=>url,evaluate:async()=>({frameworkHints:[],dialogs:[],links:[],captchaPresent:false,looseControls:[],forms:verified?[]:[{method:"post",action:"/login",controls:[{tag:"input",type:"email",role:"",autocomplete:"email",name:"email",label:"Email",required:true,disabled:false,checked:null,readonly:false,hasValue:true,aria:{}},{tag:"input",type:"password",role:"",autocomplete:"current-password",name:"password",label:"Password",required:true,disabled:false,checked:null,readonly:false,hasValue:true,aria:{}},{tag:"button",type:"submit",role:"",autocomplete:"",name:"",label:"Log in",required:false,disabled:false,checked:null,readonly:false,hasValue:false,aria:{}}]}]})} as never,{schemaVersion:"browser-execution-command/v1",executionRef,operation:"OBSERVE_SAME_ORIGIN",siteId:x.run.siteId,runId:x.run.id,intentId:x.run.intentId,policyVersion:x.run.policyVersion,requestedAt:time,deadlineAt:"2026-10-28T00:01:00.000Z",contextGeneration:gen,capability:{scope:"BROWSER_READONLY",conveyorAttemptId:x.attempt.id,leaseOwner:"source-worker",leaseGeneration:1},target:{canonicalOrigin:x.page.site.location.origin,path}} as never,time);return restateWorkerStructuredPageState(raw,{stage:"LOGGING_IN",session:{mode:"CREDENTIAL_BOUND",credentialPath:"FRESH",auth:verified?"CLEAN_LOGIN_VERIFIED":"UNPROVEN",emailVerification:"VERIFIED"}});}
 const loginPage=await loginSnapshot("/login",false),planned=await new ExecutionPlanner().plan({state:loginPage,planType:"LOGIN",modelContext:null}),preparedId=`planning_attempt_${nativeDigest({workRef:loginWork.ref,semanticStateHash:loginPage.hashes.semanticStateHash,planType:"LOGIN"})}`;
 push(preparedId,"FULFILLMENT_PLANNING_PREPARED",{schemaVersion:"fulfillment-planning-prepared/v1",planningAttemptRef:preparedId,workRef:loginWork.ref,fulfillmentRef:x.ref,planType:"LOGIN",semanticStateHash:loginPage.hashes.semanticStateHash,sourceState:loginPage});const loginPlan=push(`planning_plan_${nativeDigest(preparedId)}`,"ADAPTER_RESEARCH_PLAN",{schemaVersion:"adapter-research-plan/v1",planningAttemptRef:preparedId,workRef:loginWork.ref,fulfillmentRef:x.ref,sourceState:loginPage,planned});
 push(`fulfillment_sps_${nativeDigest({workRef:loginWork.ref,observationId:loginPage.observationId,executionStateHash:loginPage.hashes.executionStateHash})}`,"STRUCTURED_PAGE_STATE",loginPage);
 const selected=loginPage.actions.filter(a=>a.derivedIntent==="LOGIN_SUBMIT");expect(selected.length).toBe(1);const action=selected[0],control=loginPage.controls.find(c=>c.controlId===action.controlId)!;
 const loginMutation={...x.rows.mutations[0],id:"source-login-mutation",operation:"LOGIN_SUBMIT",idempotencyKey:`mutation:${sha(`${x.ref}:LOGIN_SUBMIT:1`)}`,budgetReservationId:"source-login-budget",observationId:loginPage.observationId,currentEvidenceHash:loginPage.hashes.executionStateHash,contextGeneration:loginPage.session.contextGeneration,subjectRef:`sps-action:${sha(JSON.stringify({observationId:loginPage.observationId,executionStateHash:loginPage.hashes.executionStateHash,actionId:action.actionId,controlId:action.controlId,surfaceId:control.surfaceId,derivedIntent:action.derivedIntent,evidenceRefs:[...action.evidenceRefs].sort()}))}`,reconciliationCode:"CLEAN_LOGIN_COMPLETED",dispatchReceiptRef:`dispatch:${sha("source-login-mutation")}`,settlementReceiptRef:`settlement:${sha("source-login-mutation:CLEAN_LOGIN_COMPLETED")}`};x.rows.mutations.push(loginMutation);x.rows.budgets.push({...x.rows.budgets[0],id:loginMutation.budgetReservationId,mutationIntentId:loginMutation.id,operation:"LOGIN_SUBMIT",reservationKey:`mutation-budget:${sha(loginMutation.id)}`,usageReceipt:{...x.rows.budgets[0].usageReceipt,fact:"CLEAN_LOGIN_COMPLETED"}});
 const verified=await loginSnapshot("/profile",true),authStateRef=`fulfillment_auth_${sha(`${x.ref}|${x.run.siteId}|${x.c.id}`).slice(0,40)}`,fact={kind:"CLEAN_LOGIN_COMPLETED",pageState:verified,credentialRef:x.c.id,authStateRef,freshContextGeneration:verified.session.contextGeneration,mutationIntentRef:loginMutation.id} as const;state=reducer.reduce(state,fact).state;const login=push(settledEventId(loginWork.ref),"FULFILLMENT_WORK_SETTLED",{schemaVersion:"fulfillment-work-settlement/v1",workRef:loginWork.ref,generation:loginWork.generation,inputHash:loginWork.inputHash,outputHash:contentHash(fact),fact,view:toView(state)});push(stateEventId(x.ref,state.version),"FULFILLMENT_STATE",{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:x.ref,state});
 Object.assign(x.c,{status:"confirmed",writerId:"platform-placement-fulfillment-durable",mutationIntentId:loginMutation.id,confirmedAt:new Date("2026-10-28T00:00:00.000Z"),lastAttemptAt:new Date("2026-10-28T00:00:00.000Z")});
 const stopWork=requestedWork(state,x.accepted.payload.intent,"PLACE"),stop={kind:"WORK_STOPPED",disposition:"UNSUPPORTED",next:"NONE",diagnosticRef:"source-placement-stop"} as const;push(stopWork.ref,"FULFILLMENT_WORK_REQUESTED",{schemaVersion:"fulfillment-work/v1",work:stopWork});state=reducer.reduce(state,stop).state;push(settledEventId(stopWork.ref),"FULFILLMENT_WORK_SETTLED",{schemaVersion:"fulfillment-work-settlement/v1",workRef:stopWork.ref,generation:stopWork.generation,inputHash:stopWork.inputHash,outputHash:contentHash(stop),fact:stop,view:toView(state)});push(stateEventId(x.ref,state.version),"FULFILLMENT_STATE",{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:x.ref,state});
 const compiled=await compileAdapterResearchCandidate({fulfillmentRef:x.ref,domain:x.attempt.domain,generatedAt:x.research.payload.generatedAt,plans:[{planned:x.plan.payload.planned,sourceState:x.page,resultState:loginPage},{planned:loginPlan.payload.planned,sourceState:loginPage,resultState:state.latestPageState!}],accountProven:true,placementPersisted:false,verifiedPublic:null,replayValidated:false,repairCount:0});const research=push(`adapter_research_${nativeDigest({ref:x.ref,version:state.version})}`,"ADAPTER_RESEARCH_CANDIDATE",structuredClone(compiled));x.research=research as any;
 return{...x,login,loginMutation,loginWork,loginPage};
}
describe("historical REG source survives exact later native confirmation",()=>{
 it("retains native REG subject and resource identities after the exact later credential projection",async()=>{const x=await appendActualConfirmation(await actual16Specimen());for(const i of [0,1,2,5,14,15]){const cell=actual16Cells(x)[i],r=await actual16Scan(x,cell);expect.soft(r.leaks.length).toBe(0);expect.soft(r.hashes.length).toBe(1);}});
});

async function actualUncertainVerificationSpecimen(){
 const x=await actual16Specimen(),work=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="VERIFY_EMAIL")!,settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.workRef===work.id)!,next=x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence===settled.sequence+1)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!.payload.state;
 const capturedAt="2026-10-28T00:00:00.000Z",url=x.page.site.location.origin+"/verify-email",generation=3,observationId=`obs_${sha(JSON.stringify({workRef:work.id,contextGeneration:generation,url,at:Date.parse(capturedAt)})).slice(0,40)}`;
 const raw=await extractWorkerStructuredPageState({url:()=>url,evaluate:async()=>({frameworkHints:[],dialogs:[],links:[],captchaPresent:false,looseControls:[],forms:[{method:"post",action:"/verify-email",controls:[{tag:"input",type:"text",role:"",autocomplete:"one-time-code",name:"code",label:"Verification code",required:true,disabled:false,checked:null,readonly:false,hasValue:false,aria:{}},{tag:"button",type:"submit",role:"",autocomplete:"",name:"",label:"Verify email",required:false,disabled:false,checked:null,readonly:false,hasValue:false,aria:{}}]}]})} as never,{schemaVersion:"browser-execution-command/v1",executionRef:observationId,operation:"OBSERVE_SAME_ORIGIN",siteId:x.run.siteId,runId:x.run.id,intentId:x.run.intentId,policyVersion:x.run.policyVersion,requestedAt:capturedAt,deadlineAt:"2026-10-28T00:01:00.000Z",contextGeneration:generation,capability:{scope:"BROWSER_READONLY",conveyorAttemptId:x.attempt.id,leaseOwner:"source-worker",leaseGeneration:1},target:{canonicalOrigin:x.page.site.location.origin,path:"/verify-email"}} as never,capturedAt);
 const page=restateWorkerStructuredPageState(raw,{stage:"VERIFYING_EMAIL",session:{mode:"CREDENTIAL_BOUND",credentialPath:"FRESH",auth:"UNPROVEN",emailVerification:"CODE_AVAILABLE"},progress:{businessCheckpoint:"EMAIL_VERIFICATION_REQUIRED"}});
 const code=page.controls.filter(c=>c.semanticRole==="EMAIL_VERIFICATION_CODE");expect(code.length===1&&code[0].completion==="EMPTY").toBe(true);expect(page.surfaces[0].readiness.required===1&&page.surfaces[0].readiness.satisfied===0&&page.surfaces[0].readiness.blocking===1&&!page.surfaces[0].readiness.commitAvailable).toBe(true);
 const sps=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===x.rows.mutations[1].observationId)!;sps.payload=page;sps.id=`fulfillment_sps_${nativeDigest({workRef:work.id,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`;
 Object.assign(x.rows.mutations[1],{observationId:page.observationId,currentEvidenceHash:page.hashes.executionStateHash,contextGeneration:generation,status:"RECONCILIATION_REQUIRED",settlementReceiptRef:null,reconciliationCode:"MUTATION_DISPATCH_UNCERTAIN"});x.rows.budgets[1].usageReceipt.fact="MUTATION_DISPATCH_UNCERTAIN";
 const fact={kind:"MUTATION_DISPATCH_UNCERTAIN",operation:"EMAIL_VERIFICATION_SUBMIT",pageState:page,mutationIntentRef:x.rows.mutations[1].id,credentialRef:x.c.id,mailboxLeaseRef:x.life.id,publicUrl:null,authStateRef:`fulfillment_auth_${sha(`${x.ref}|${x.run.siteId}|${x.c.id}`).slice(0,40)}`,diagnosticRef:"email_verification:otp_result_unsafe"} as const,state=new FulfillmentReducer().reduce(prior,fact).state;Object.assign(settled.payload,{fact,outputHash:contentHash(fact),view:toView(state)});next.payload.state=state;x.events.splice(x.events.indexOf(next)+1);
 return{...x,settled,page};
}
describe("actual VERIFY_EMAIL uncertain output constructor",()=>{
 it("derives only the own full uncertain fact hash with genuine empty-code readiness",async()=>{const x=await actualUncertainVerificationSpecimen(),cell={source:"PlatformRunEvent.payload",id:x.settled.id,path:"root.outputHash",value:x.settled.payload.outputHash},r=await actual16Scan(x,cell);expect(r.leaks.length).toBe(0);expect(r.hashes.length).toBe(1);});
});
function provedExtraCells(x:Awaited<ReturnType<typeof actual16Specimen>>){const i=x.whole.pkg.facts.findIndex((f:any)=>f.kind==="AUTONOMOUS_RESEARCH"),a=x.whole.pkg.provenance.acquisition;return[
 ...["manifestHash","authorityHash","snapshotHash","executionOperationHash","allowedHostsHash"].map(k=>({source:`RegistrationMailReservationReceipt.${k}`,id:x.receipt.id,path:"root",value:(x.receipt as any)[k]})),
 {source:"RegistrationMailReservationLifecycle.executionOperationHash",id:x.life.id,path:"root",value:x.life.executionOperationHash},
 {source:"RegistrationMailboxAllocationReceipt.allocationHash",id:x.allocation.id,path:"root",value:x.allocation.allocationHash},
 {source:"SiteAccountCredential.registrationOwnerIdentity",id:x.c.id,path:"root",value:x.c.registrationOwnerIdentity},
 {source:"RegistrationMailboxLease.ownerIdentity",id:x.lease.id,path:"root",value:x.lease.ownerIdentity},
 {source:"RegistrationMailboxAllocationReceipt.ownerIdentity",id:x.allocation.id,path:"root",value:x.allocation.ownerIdentity},
 {source:"SiteEvidencePackage.facts",id:x.whole.pkg.id,path:`root.${i}.value.sourceSnapshotHash`,value:a.contentHash},
 {source:"SiteEvidencePackage.provenance",id:x.whole.pkg.id,path:"root.acquisition.contentHash",value:a.contentHash},
 {source:"SiteEvidencePackage.facts",id:x.whole.pkg.id,path:`root.${i}.value.sourceIdentity`,value:a.sourceIdentity},
 {source:"SiteEvidencePackage.provenance",id:x.whole.pkg.id,path:"root.acquisition.sourceIdentity",value:a.sourceIdentity},
 {source:"VNextAdapterCandidateDraft.contract",id:x.draft.id,path:"root.source.aggregatePackageHash",value:x.draft.contract.source.aggregatePackageHash},
];}
describe("separate approved fifteen direct constructor outputs",()=>{
 it.each(Array.from({length:15},(_,i)=>i))("owns exact already-proved extra edge %#",async i=>{const x=await actual16Specimen(),r=await actual16Scan(x,provedExtraCells(x)[i]);expect(r.leaks.length).toBe(0);expect(r.hashes.length).toBe(1);});
});

const approvedSourceEdges=(x:Awaited<ReturnType<typeof actual16Specimen>>)=>[...actual16Cells(x),...provedExtraCells(x)];
async function actualSourceProof(x:Awaited<ReturnType<typeof actual16Specimen>>,cell:ReturnType<typeof actual16Cells>[number]){
 const map=cell.source==="PlatformRunEvent.payload"?await nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors}):ownedMetadataProofs(x.rows);
 return map.get(cell.source==="PlatformRunEvent.payload"?cell.id:cell.source+"|"+cell.id);
}
describe("actual31 private source and edge boundaries",()=>{
 it.each(Array.from({length:31},(_,i)=>i))("keeps edge %# private, exact-source and exact-path",async i=>{
  const x=await actual16Specimen(),cell=approvedSourceEdges(x)[i],proof=await actualSourceProof(x,cell),r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof as any);
  expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
  for(const [source,path,body] of [["Cookie.value",cell.path,cell.value],[cell.source,cell.path+".unknown",cell.value],[cell.source,"root",{unknown:cell.value}],[cell.source,"root",{[cell.path]:cell.value}],[cell.source,"root",{[cell.value]:"ordinary"}],[cell.source,"root",JSON.stringify({value:cell.value})],[cell.source,"root",{origins:[{localStorage:[{value:cell.value}]}]}]] as const){
   const found=classifyShortCodeOccurrences(body,cell.value,"",path,source,proof as any);expect(found.leaks.length>0&&found.hashes.length===0).toBe(true);expect(JSON.stringify(found).includes(cell.value)).toBe(false);
  }
  for(const foreign of [{...proof},JSON.parse(JSON.stringify(proof)),{source:cell.source,cells:new Map([[cell.path,cell.value]])}]){const found=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,foreign as any);expect(found.leaks.length===1&&found.hashes.length===0).toBe(true);}
  const diagnostics=(proof as any)?.cells;if(diagnostics instanceof Map){diagnostics.set(cell.path,"f".repeat(64));diagnostics.set(cell.path+".unknown",cell.value);}
  const retained=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof as any);expect(retained.leaks.length===0&&retained.hashes.length===1).toBe(true);
 });
 it.each(Array.from({length:31},(_,i)=>i))("refuses edge %# with foreign actual native owner",async i=>{
  const x=await actual16Specimen(),cell=approvedSourceEdges(x)[i];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  x.rows.attempts[0].platformRunId="foreign-source-run";const found=await actual16Scan(x,cell);expect(found.leaks.length===1&&found.hashes.length===0).toBe(true);
 });
 it.each([0,1,2,16,17,18,19,20,21,22,23,24,25])("binds nonce output edge %# to every complete fixture resource field",async i=>{
  for(const change of [(x:any)=>{x.life.brokerReservationId="broker-00000000-0000-4000-8000-000000000002";},(x:any)=>{x.allocation.selectionRank=1;},(x:any)=>{x.receipt.allowedHosts=["foreign.test"];},(x:any)=>{x.receipt.freshnessAfter=new Date(x.receipt.freshnessAfter.getTime()+1);},(x:any)=>{x.rows.mailboxLeases.push({...x.lease,id:"foreign-lease"});x.c.registrationLeaseId="foreign-lease";x.allocation.leaseId=x.lease.id;},(x:any)=>{x.claimed.payload.reservationLifecycleId="foreign-lifecycle";}]){
   const x=await actual16Specimen(),cell=approvedSourceEdges(x)[i];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);change(x);const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
  }
 });
 it.each(["manifestHash","authorityHash","snapshotHash","executionOperationHash","reservationHash","mailboxBindingHash"])("rejects wrong nonce tag/width in %s without changing other inputs",async field=>{
  const x=await actual16Specimen(),source=`RegistrationMailReservationReceipt.${field}`,cell=approvedSourceEdges(x).find(c=>c.source===source)!;expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  const wrong=sha("wrong-tag|00000000-0000-4000-8000-000000000001");(x.receipt as any)[field]=wrong;const r=await actual16Scan(x,{...cell,value:wrong});expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
  (x.receipt as any)[field]=cell.value.slice(0,-1);const short=await actual16Scan(x,{...cell,value:(x.receipt as any)[field]});expect(short.leaks.length===1&&short.hashes.length===0).toBe(true);
 });
 it.each([3,4,26,27,28,29,30])("requires complete selected qualification and policy source for edge %#",async i=>{
  for(const field of ["qualification","manifest","policy","draft","package"]){const x=await actual16Specimen(),cell=approvedSourceEdges(x)[i];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
   if(field==="qualification")x.whole.q.verdict="REJECTED";if(field==="manifest")x.whole.manifest.packages[0].qualificationId="foreign-qualification";if(field==="policy")x.rows.conveyors[0].policy.routeFence.candidateHash="sha256:"+"a".repeat(64);if(field==="draft")x.draft.acceptedEvidenceManifestId="foreign-manifest";if(field==="package")x.whole.pkg.counters.httpRequests++;
   const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
  }
 });
 it.each([10,11,12,26,27,28,29])("rejects malformed/non-finite HTTP source input at edge %#",async i=>{
  for(const value of [NaN,Infinity,-Infinity]){const x=await actual16Specimen(),cell=approvedSourceEdges(x)[i];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);x.whole.observation.requestCount=value;const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it("uses no-options aggregate policy true while retaining the source decision false",async()=>{
  const x=await actual16Specimen();expect(x.whole.observation.policyUncertain).toBe(false);const cell=actual16Cells(x)[10];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  x.whole.observation.policyUncertain=true;const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it.each(["missing","wrong-mutation","wrong-fact","wrong-auth","wrong-writer","wrong-page","wrong-order"])("does not invent historical REG projection from %s later confirmation",async kind=>{
  const x=await appendActualConfirmation(await actual16Specimen()),cell=actual16Cells(x)[0];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  if(kind==="missing")x.events.splice(x.events.indexOf(x.login),1);if(kind==="wrong-mutation")x.c.mutationIntentId="foreign-login-mutation";if(kind==="wrong-fact")x.login.payload.fact.kind="EXISTING_ACCOUNT_REJECTED";if(kind==="wrong-auth")x.login.payload.fact.authStateRef="fulfillment_auth_"+"a".repeat(40);if(kind==="wrong-writer")x.login.writerId="generic";if(kind==="wrong-page")x.loginMutation.subjectRef="sps-action:"+"b".repeat(64);if(kind==="wrong-order")x.login.sequence=x.prepared.sequence-1;
  const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it.each(["operation","work","fact","next-state","view","digest"])("binds the actual VERIFY_EMAIL uncertain output to %s",async kind=>{
  const x=await actualUncertainVerificationSpecimen(),cell={source:"PlatformRunEvent.payload",id:x.settled.id,path:"root.outputHash",value:x.settled.payload.outputHash};expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  if(kind==="operation")x.settled.payload.fact.operation="LOGIN_SUBMIT";if(kind==="work")x.settled.payload.workRef="foreign-work";if(kind==="fact")x.settled.payload.fact.kind="CLEAN_LOGIN_COMPLETED";if(kind==="next-state")x.events.at(-1)!.payload.state={...x.events.at(-1)!.payload.state,receiptId:"receipt:"+"c".repeat(48)};if(kind==="view")x.settled.payload.view={...x.settled.payload.view,ref:"fulfillment:"+"d".repeat(48)};if(kind==="digest")x.settled.payload.outputHash="sha256:"+"e".repeat(64);
  const r=await actual16Scan(x,kind==="digest"?{...cell,value:x.settled.payload.outputHash}:cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

async function rebindActualWholePackage(x:Awaited<ReturnType<typeof actual16Specimen>>){
 const pkg=x.whole.pkg,physical=createSiteEvidencePackage({domain:pkg.domain,resultId:pkg.resultId,terminalStatus:pkg.terminalStatus,visitedUrls:pkg.visitedUrls,redirects:pkg.redirects,counters:pkg.counters,facts:pkg.facts.map(({evidenceHash,...fact}:any)=>fact)});Object.assign(pkg,physical);
 x.whole.q.packageHash=pkg.packageHash;const{id,qualificationHash,...qb}=x.whole.q;x.whole.q.qualificationHash=metadataDigest(qb);
 Object.assign(x.whole.manifest.packages[0],{packageHash:pkg.packageHash,qualificationHash:x.whole.q.qualificationHash});x.whole.manifest.manifestHash=metadataDigest({schemaVersion:x.whole.manifest.schemaVersion,domain:x.whole.manifest.domain,packages:x.whole.manifest.packages});
 const db:any={acceptedEvidenceManifest:{findUnique:async()=>x.whole.manifest},evidenceQualification:{findMany:async()=>[x.whole.q]},siteEvidencePackage:{findMany:async()=>[pkg]}};
 const snapshot=await new PlatformAcceptedEvidenceMaterializerService(db,new PlatformEvidenceAggregationService(db)).materialize({manifestId:x.whole.manifest.id,expectedManifestHash:x.whole.manifest.manifestHash});
 Object.assign(x.draft,{manifestHash:x.whole.manifest.manifestHash,snapshotHash:snapshot.snapshotHash});Object.assign(x.draft.contract.source,{manifestHash:x.whole.manifest.manifestHash,snapshotHash:snapshot.snapshotHash,aggregatePackageHash:snapshot.source.packageHash,packages:snapshot.source.aggregation!.packages});rehashPhaseBDraft(x);Object.assign(x.attempt.blockerDetail,{candidateRef:x.draft.candidateRef,candidateHash:x.draft.contract.candidateHash});Object.assign(x.rows.conveyors[0].policy.routeFence,{candidateRef:x.draft.candidateRef,candidateHash:x.draft.contract.candidateHash});
 return snapshot;
}
describe("complete HTTP and snapshot reference calibration",()=>{
 it.each([10,11,12,26,27,28,29])("refuses a canonically rebound but wrong whole HTTP output at edge %#",async i=>{
  for(const field of ["fact","order","counter","authority","provenance"]){const x=await actual16Specimen(),cell=approvedSourceEdges(x)[i];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
   if(field==="fact")x.whole.pkg.facts.find((f:any)=>f.kind==="PAGE_TITLE").value.title="Other canonical title";
   if(field==="order")x.whole.pkg.facts.reverse();if(field==="counter")x.whole.pkg.counters.httpRequests++;
   if(field==="authority")x.whole.pkg.facts.find((f:any)=>f.kind==="AUTONOMOUS_RESEARCH").value.materializerVersion="caller:materializer";
   if(field==="provenance")x.whole.pkg.provenance.acquisition.caller="unknown";
   await rebindActualWholePackage(x);const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
  }
 });
 it.each([10,11,12,26,27,28,29])("requires all original HTTP source fields/order at edge %#",async i=>{
  for(const field of ["observedAt","page-summary","duplicate-source","branch","domain"]){const x=await actual16Specimen(),cell=approvedSourceEdges(x)[i];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
   if(field==="observedAt")x.whole.observation.observedAt=new Date(x.whole.observation.observedAt.getTime()+1);if(field==="page-summary")x.whole.observation.pageSummaries[0].title="Different source title";if(field==="duplicate-source")x.rows.observations.push(structuredClone(x.whole.observation));if(field==="branch")x.whole.observation.mode="browser";if(field==="domain")x.whole.observation.sourceUrl="https://foreign.test/";
   const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
  }
 });
 it("calibrates the full accepted snapshot across multiple package/page/form/rejection and lineage branches",async()=>{
  const x=await actual16Specimen(),provenance={mode:"http" as const,sourceId:"snapshot-second-source",observedAt:"2026-10-28T00:00:00.000Z"},url="https://reference.test/reference-login",rejected="https://reference.test/removed";
  const physical=createSiteEvidencePackage({domain:x.attempt.domain,resultId:null,terminalStatus:"EVIDENCE_READY",visitedUrls:[url,rejected],redirects:[{from:"https://reference.test/old",to:url,status:302}],counters:{httpRequests:2,browserRequests:0,browserContexts:0},facts:[
   {kind:"HTTP_STATUS",url,value:{status:200},provenance},{kind:"HTTP_STATUS",url:rejected,value:{status:404},provenance},{kind:"FRAMEWORK_HINT",url,value:{hint:"fixture-framework"},provenance},
   {kind:"ENTRYPOINT_CANDIDATE",url,value:{type:"login",url},provenance},{kind:"PLACEMENT_OR_PUBLIC_CANDIDATE",url:rejected,value:{type:"public",url:rejected},provenance},
   {kind:"FORM",url,value:{formIndex:0,semanticType:"LOGIN",method:"POST",action:"/login",fields:[{name:"email",type:"email"},{name:"password",type:"password"},{name:"submit",type:"submit"}],buttons:["Log in"]},provenance},
   ...["email","password"].map(name=>({kind:"CONTROL",url,value:{formIndex:0,cssHint:`[name="${name}"]`},provenance})),{kind:"CONTROL",url,value:{formIndex:0,targetType:"button",visibleText:"Log in"},provenance}]});
  const pkg={id:"second-snapshot-package",...physical,provenance:{sourceIds:[provenance.sourceId]}},qb={...x.whole.q,packageId:pkg.id,packageHash:pkg.packageHash};delete(qb as any).id;delete(qb as any).qualificationHash;const q={...qb,id:"second-snapshot-qualification",qualificationHash:metadataDigest(qb)};
  x.rows.packages.push(pkg);x.rows.qualifications.push(q);x.whole.manifest.packages.push({packageId:pkg.id,packageHash:pkg.packageHash,qualificationId:q.id,qualificationHash:q.qualificationHash});x.whole.manifest.packages.sort((a:any,b:any)=>(a.packageHash+"\0"+a.packageId).localeCompare(b.packageHash+"\0"+b.packageId));x.whole.manifest.manifestHash=metadataDigest({schemaVersion:x.whole.manifest.schemaVersion,domain:x.attempt.domain,packages:x.whole.manifest.packages});
  const db:any={acceptedEvidenceManifest:{findUnique:async()=>x.whole.manifest},evidenceQualification:{findMany:async()=>x.rows.qualifications},siteEvidencePackage:{findMany:async()=>x.rows.packages}},snapshot=await new PlatformAcceptedEvidenceMaterializerService(db,new PlatformEvidenceAggregationService(db)).materialize({manifestId:x.whole.manifest.id,expectedManifestHash:x.whole.manifest.manifestHash});
  expect(snapshot.states.login.state==="confirmed").toBe(true);expect(snapshot.states.publicPage.state==="rejected").toBe(true);expect(snapshot.states.framework.state==="observed"&&snapshot.source.aggregation!.packages.length===2).toBe(true);
  Object.assign(x.draft,{manifestHash:x.whole.manifest.manifestHash,snapshotHash:snapshot.snapshotHash});Object.assign(x.draft.contract.source,{manifestHash:x.whole.manifest.manifestHash,snapshotHash:snapshot.snapshotHash,aggregatePackageHash:snapshot.source.packageHash,packages:snapshot.source.aggregation!.packages});rehashPhaseBDraft(x);Object.assign(x.attempt.blockerDetail,{candidateRef:x.draft.candidateRef,candidateHash:x.draft.contract.candidateHash});Object.assign(x.rows.conveyors[0].policy.routeFence,{candidateRef:x.draft.candidateRef,candidateHash:x.draft.contract.candidateHash});
  for(const i of [3,4,30]){const r=await actual16Scan(x,approvedSourceEdges(x)[i]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);}
 });
 it.each([5,6,7,8])("does not cross-grant observation alias edge %# from identical outer hashes",async i=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[i];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  const sps=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===x.page.observationId)!;const original=structuredClone(sps.payload);sps.payload.capturedAt=new Date(Date.parse(original.capturedAt)+1).toISOString();
  expect(sps.payload.hashes.executionStateHash===original.hashes.executionStateHash&&sps.payload.hashes.semanticStateHash===original.hashes.semanticStateHash).toBe(true);
  const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it.each(["opaque-id","first-plan","terminal-owner","whole-compiler"])("keeps the late generated plan copy private across %s boundary",async field=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[13];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  if(field==="opaque-id"){x.plan.payload.planned=structuredClone(x.plan.payload.planned);x.plan.payload.planned.plan.planId="plan:"+"a".repeat(64);x.research.payload.route[0].plan.planId=x.plan.payload.planned.plan.planId;}
  if(field==="first-plan"){const at=x.plan.sequence;for(const e of x.events)if(e.sequence>=at)e.sequence++;x.events.push({...x.plan,id:"generic-first-plan",sequence:at,writerId:"generic"});}
  if(field==="terminal-owner")x.research.sequence+=1;if(field==="whole-compiler")x.research.payload.route[0].unresolvedStages=["CALLER_STAGE"];
  const r=await actual16Scan(x,field==="opaque-id"?{...cell,value:x.research.payload.route[0].plan.planId}:cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

describe("historical deterministic output is separate from source eligibility",()=>{
 it.each(["past","future"])("retains the output witness while the actual materializer refuses %s eligibility",async direction=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[10];let writes=0,permissions=0;
  const db:any={site:{findUnique:async()=>x.whole.site},anonymousSiteEnrichment:{findUnique:async()=>x.whole.observation},sitePermissionEvidence:{findUnique:async()=>{permissions++;throw Error("TEST_PERMISSION_FORBIDDEN");}},siteEvidencePackage:{findUnique:async()=>null,create:async()=>{writes++;throw Error("TEST_WRITE_FORBIDDEN");}},$transaction:async(fn:any)=>fn(db)};
  vi.useFakeTimers();vi.setSystemTime(new Date(x.whole.observation.observedAt.getTime()+(direction==="past"?2*24*60*60_000:-1)));
  try{await expect(new PlatformSiteEvidencePackageService(db).materializeHttp({siteId:x.whole.site.id,source:{id:x.whole.observation.id,expectedContentHash:x.whole.observation.contentHash}})).rejects.toThrow("selected_site_evidence_source_stale");}finally{vi.useRealTimers();}
  expect(writes===0&&permissions===0).toBe(true);const r=await actual16Scan(x,cell);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
});

describe("retained R7 unreadable-neighbor source isolation",()=>{
 it("does not let one unreadable Site hide a separate genuine plain source",()=>{
  const x=permissionSpecimen(),site=x.rows.sites[0];let reads=0;
  x.rows.sites=[{id:"unreadable-site",get domain(){reads++;throw Error("SHOULD_NOT_INVOKE");}},site];
  expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});expect(reads).toBe(0);
 });
 it("retains genuine constructor data in null-prototype Site and permission records",()=>{
  const x=permissionSpecimen();x.rows.sites=[Object.assign(Object.create(null),x.rows.sites[0])];x.rows.permissions=[Object.assign(Object.create(null),x.permission)];
  expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});
 });
});

function actualSourceDatabase(x:Awaited<ReturnType<typeof actual16Specimen>>,omit?:{table:string;field:string}){
 const tables:Record<string,any[]>={Site:x.rows.sites,SitePermissionEvidence:[],VNextAdapterCandidateDraft:x.rows.candidates,AnonymousSiteEnrichment:x.rows.observations,SiteEvidencePackage:x.rows.packages,EvidenceQualification:x.rows.qualifications,AcceptedEvidenceManifest:x.rows.manifests,AuditEvent:[],PlacementConveyor:x.rows.conveyors,PlacementConveyorAttempt:x.rows.attempts,PlacementMutationIntent:x.rows.mutations,BudgetLedgerEntry:x.rows.budgets,SiteAccountCredential:x.rows.credentialMetadata,RegistrationMailboxLease:x.rows.mailboxLeases,RegistrationMailboxAllocationReceipt:x.rows.mailboxAllocations,RegistrationMailReservationReceipt:x.rows.mailReservations,RegistrationMailReservationLifecycle:x.rows.mailLifecycles,PlatformRunEvent:x.events,PlatformRun:[x.run]};
 return{$queryRawUnsafe:async(sql:string)=>{
  expect(/secretRef|recipientHash|emailAddress|mailboxSecret/u.test(sql)).toBe(false);const match=/FROM "([A-Za-z]+)"/u.exec(sql),table=match?.[1];if(!table||!Object.hasOwn(tables,table))throw Error("TEST_UNEXPECTED_SOURCE_READ");
  const projection=sql.slice(0,match!.index),keys=projection.includes("SELECT *")?null:[...projection.matchAll(/"([A-Za-z]+)"/gu)].map(m=>m[1]);
  return tables[table].map(input=>{const row=keys?Object.fromEntries([...new Set(keys)].filter(k=>Object.hasOwn(input,k)).map(k=>[k,input[k]])):{...input};if(table==="PlacementConveyorAttempt")row.targetLinkId=input.targetLinkId;if(omit?.table===table)delete row[omit.field];return row;});
 }};
}
describe("complete source metadata reaches the actual SQL loader",()=>{
 it("classifies all31 source leaves using only fields selected by the actual loader",async()=>{
  const x=await appendActualConfirmation(await actual16Specimen()),{ownedProofs,nativeProofs}=await loadShortCodeProofs(actualSourceDatabase(x) as any);
  for(const cell of approvedSourceEdges(x)){const proof=cell.source==="PlatformRunEvent.payload"?nativeProofs.get(cell.id):ownedProofs.get(cell.source+"|"+cell.id),r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof as any);expect.soft(r.leaks.length===0&&r.hashes.length===1).toBe(true);}
 });
 it.each([{table:"RegistrationMailReservationLifecycle",field:"brokerReservationId",edge:0},{table:"RegistrationMailReservationReceipt",field:"freshnessAfter",edge:1},{table:"RegistrationMailboxAllocationReceipt",field:"allocationHash",edge:22},{table:"RegistrationMailboxLease",field:"expiresAt",edge:24},{table:"AnonymousSiteEnrichment",field:"forms",edge:10},{table:"AnonymousSiteEnrichment",field:"pageSummaries",edge:11},{table:"AnonymousSiteEnrichment",field:"observedAt",edge:12},{table:"VNextAdapterCandidateDraft",field:"acceptedEvidenceManifestId",edge:3},{table:"VNextAdapterCandidateDraft",field:"snapshotHash",edge:4},{table:"PlacementMutationIntent",field:"settlementReceiptRef",edge:15}])("refuses the exact matched edge when $table.$field is absent",async item=>{
  const x=await actual16Specimen(),cell=approvedSourceEdges(x)[item.edge];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);const {ownedProofs}=await loadShortCodeProofs(actualSourceDatabase(x,item) as any),r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,ownedProofs.get(cell.source+"|"+cell.id));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

function countedSourceProxy<T extends object>(value:T,counter:{reads:number},hostile=false):T{
 const trap=(result:any)=>{counter.reads++;if(hostile)throw Error("SOURCE_TRAP_MUST_NOT_RUN");return result;};
 return new Proxy(value,{get:(t,k,r)=>trap(Reflect.get(t,k,r)),getPrototypeOf:t=>trap(Reflect.getPrototypeOf(t)),ownKeys:t=>trap(Reflect.ownKeys(t)),getOwnPropertyDescriptor:(t,k)=>trap(Reflect.getOwnPropertyDescriptor(t,k))});
}
describe("source capture rejects opaque values before reflection",()=>{
 it("retains the genuine plain owner positive beside an unreadable child",()=>{
  const x=permissionSpecimen(),site=x.rows.sites[0];let reads=0;x.rows.sites=[{id:"unreadable-site",get domain(){reads++;throw Error("SHOULD_NOT_INVOKE");}},site];expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});expect(reads).toBe(0);
 });
 it.each(["rows","mixed-sites"])("does not mint the genuine leaf from an opaque %s container",kind=>{
  const x=permissionSpecimen();expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});const counter={reads:0};
  if(kind==="rows")x.rows=countedSourceProxy(x.rows,counter);else{x.rows.sites=[{id:"unreadable-site",get domain(){throw Error("SHOULD_NOT_INVOKE");}},x.rows.sites[0]];x.rows.sites=countedSourceProxy(x.rows.sites,counter);}
  const r=permissionScan(x);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);expect(counter.reads).toBe(0);
 });
 it.each(["record","nested","array","replay-context"])("refuses opaque %s without invoking reflection traps",async kind=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[kind==="replay-context"?13:10];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);const counter={reads:0};let proof:any;
  if(kind==="record")x.rows.observations=[countedSourceProxy(x.whole.observation,counter)];if(kind==="nested")x.whole.observation.observedEntrypoints=countedSourceProxy(x.whole.observation.observedEntrypoints,counter);if(kind==="array")x.rows.observations=countedSourceProxy(x.rows.observations,counter);
  if(kind==="replay-context"){const ctx=countedSourceProxy({candidates:x.rows.candidates,conveyors:x.rows.conveyors},counter),map=await nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,ctx);proof=map.get(cell.id);}else proof=ownedMetadataProofs(x.rows).get(cell.source+"|"+cell.id);
  const r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);expect(counter.reads).toBe(0);
 });
});

describe("intrinsic capture full malformed input matrix",()=>{
 it("isolates an opaque Site child and retains the genuine plain sibling without any trap",()=>{
  const x=permissionSpecimen(),counter={reads:0};x.rows.sites=[countedSourceProxy({id:"foreign-site",domain:"foreign.test"},counter,true),x.rows.sites[0]];
  expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});expect(counter.reads).toBe(0);
 });
 it.each(["rows","scope","sites","nested-observation","native-events","replay-context","replay-array"])("refuses hostile opaque %s with zero traps",async kind=>{
  const counter={reads:0};if(["rows","scope","sites"].includes(kind)){const x=permissionSpecimen();expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});if(kind==="rows")x.rows=countedSourceProxy(x.rows,counter,true);if(kind==="scope")x.permission.scope=countedSourceProxy(x.permission.scope,counter,true);if(kind==="sites")x.rows.sites=countedSourceProxy(x.rows.sites,counter,true);const r=permissionScan(x);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
  else{const x=await actual16Specimen(),cell=actual16Cells(x)[kind.startsWith("replay")?13:kind==="native-events"?9:10];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);let proof:any;if(kind==="nested-observation"){x.whole.observation.pageSummaries[0]=countedSourceProxy(x.whole.observation.pageSummaries[0],counter,true);proof=ownedMetadataProofs(x.rows).get(cell.source+"|"+cell.id);}else{const ctx=kind==="replay-context"?countedSourceProxy({candidates:x.rows.candidates,conveyors:x.rows.conveyors},counter,true):{candidates:kind==="replay-array"?countedSourceProxy(x.rows.candidates,counter,true):x.rows.candidates,conveyors:x.rows.conveyors},events=kind==="native-events"?countedSourceProxy(x.events,counter,true):x.events,map=await nativeProvenance.nativeEventProofsWithCandidateCells(events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,ctx);proof=map.get(cell.id);}const r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
  expect(counter.reads).toBe(0);
 });
 it.each(["rows","scope","record","replay-array","replay-context"])("refuses revoked %s without a thrown harness error",async kind=>{
  const x=await actual16Specimen(),p=permissionSpecimen();let value:any;if(kind==="rows")value=p.rows;if(kind==="scope")value=p.permission.scope;if(kind==="record")value=x.whole.observation;if(kind==="replay-array")value=x.rows.candidates;if(kind==="replay-context")value={candidates:x.rows.candidates,conveyors:x.rows.conveyors};const revoked=Proxy.revocable(value,{});revoked.revoke();
  if(kind==="rows"||kind==="scope"){if(kind==="rows")p.rows=revoked.proxy;else p.permission.scope=revoked.proxy;const r=permissionScan(p);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
  else{const cell=actual16Cells(x)[kind.startsWith("replay")?13:10];let proof:any;if(kind==="record"){x.rows.observations=[revoked.proxy];proof=ownedMetadataProofs(x.rows).get(cell.source+"|"+cell.id);}else{const map=await nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,kind==="replay-context"?revoked.proxy:{candidates:revoked.proxy,conveyors:x.rows.conveyors});proof=map.get(cell.id);}const r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it.each(["nan","infinity","sparse","accessor","symbol","cycle","function"])("refuses malformed nested %s before source traversal",async kind=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[10];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);let reads=0;
  if(kind==="nan")x.whole.observation.requestCount=NaN;if(kind==="infinity")x.whole.observation.requestCount=Infinity;
  if(kind==="sparse"){const a=[];a.length=2;a[1]="caller";x.whole.observation.caller=a;}
  if(kind==="accessor")Object.defineProperty(x.whole.observation,"caller",{enumerable:true,get(){reads++;throw Error("GETTER_MUST_NOT_RUN");}});
  if(kind==="symbol")x.whole.observation[Symbol("caller")]=true;if(kind==="cycle")x.whole.observation.caller=x.whole.observation;if(kind==="function")x.whole.observation.caller=()=>{reads++;throw Error("FUNCTION_MUST_NOT_RUN");};
  const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);expect(reads).toBe(0);
 });
 it("retains plain/null own data and native Dates but gives the capture helper no authority",()=>{
  const source=Object.assign(Object.create(null),{at:new Date("2026-10-28T00:00:00.000Z"),body:[0,1.25,"ordinary",null]}),snapshot=sourceRecordSnapshot(source);expect(snapshot!==null&&snapshot!==source&&snapshot.at instanceof Date&&snapshot.at.getTime()===source.at.getTime()).toBe(true);
  const code="9357",value="00000000-0000-4000-8000-000000009357",r=classifyShortCodeOccurrences(value,code,"","root","SitePermissionEvidence.registryDigest",snapshot as any);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
  let reads=0;const bad={get field(){reads++;throw Error("MUST_NOT_RUN");}},rows=sourceRecords([bad,source]);expect(rows.length===1&&reads===0).toBe(true);
 });
});

describe("resource outputs retain their actual uncertain-verification context",()=>{
 it("uses the exact issued/claimed/consumed artifact graph while lifecycle remains active",async()=>{
  const x=await actualUncertainVerificationSpecimen();expect(x.life.status==="ACTIVE"&&x.rows.mutations[1].status==="RECONCILIATION_REQUIRED").toBe(true);
  const edges=[...provedExtraCells(x).slice(0,10),
   {source:"RegistrationMailReservationReceipt.reservationHash",id:x.receipt.id,path:"root",value:x.receipt.reservationHash},
   {source:"RegistrationMailReservationReceipt.mailboxBindingHash",id:x.receipt.id,path:"root",value:x.receipt.mailboxBindingHash},
   {source:"SiteAccountCredential.registrationBindingHash",id:x.c.id,path:"root",value:x.c.registrationBindingHash}];
  for(const cell of edges){const r=await actual16Scan(x,cell);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);}
 });
});

describe("capture and late-plan boundary final cases",()=>{
 it.each(["metadata","replay"])("rejects %s root accessors without invoking them",async kind=>{
  let reads=0;if(kind==="metadata"){const x=permissionSpecimen();Object.defineProperty(x.rows,"sites",{enumerable:true,get(){reads++;throw Error("ROOT_GETTER_MUST_NOT_RUN");}});const r=permissionScan(x);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
  else{const x=await actual16Specimen(),cell=actual16Cells(x)[13],ctx:any={conveyors:x.rows.conveyors};Object.defineProperty(ctx,"candidates",{enumerable:true,get(){reads++;throw Error("ROOT_GETTER_MUST_NOT_RUN");}});const map=await nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,ctx),r=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,map.get(cell.id));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
  expect(reads).toBe(0);
 });
 it("refuses an invalid native Date without serializing it as a null preimage",async()=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[10];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);x.whole.observation.observedAt=new Date(NaN);const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("keeps the exact generated late plan id private before await and after diagnostics mutate",async()=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[13],foreign="plan:"+"e".repeat(64),pending=nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors});
  x.research.payload.route[0].plan.planId=foreign;x.plan.payload.planned=structuredClone(x.plan.payload.planned);x.plan.payload.planned.plan.planId=foreign;x.rows.conveyors[0].policy.routeFence.candidateId="foreign";
  const map=await pending,proof=map.get(cell.id)!,original=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof);expect(original.leaks.length===0&&original.hashes.length===1).toBe(true);
  proof.payload.route[0].plan.planId=foreign;const changed=classifyShortCodeOccurrences(foreign,foreign,"",cell.path,cell.source,proof);expect(changed.leaks.length===1&&changed.hashes.length===0).toBe(true);
 });
});

async function regenerateActualHttpWithRetainedSource(x:Awaited<ReturnType<typeof actual16Specimen>>){
 let output:any=null,writes=0;const db:any={site:{findUnique:async()=>x.whole.site},anonymousSiteEnrichment:{findUnique:async()=>x.whole.observation},siteEvidencePackage:{findUnique:async()=>null,create:async({data}:any)=>{writes++;return output={id:x.whole.pkg.id,...data,createdAt:new Date()};}},$transaction:async(fn:any)=>fn(db)};
 vi.useFakeTimers();vi.setSystemTime(new Date("2026-10-28T00:00:00.000Z"));
 try{await new PlatformSiteEvidencePackageService(db).materializeHttp({siteId:x.whole.site.id,source:{id:x.whole.observation.id,expectedContentHash:x.whole.observation.contentHash}});}finally{vi.useRealTimers();}
 expect(writes===1&&output!==null).toBe(true);Object.assign(x.whole.pkg,structuredClone(output));await rebindActualWholePackage(x);
}
describe("retained HTTP guards require stored Boolean and SQL Int data",()=>{
 it.each([10,11,12,26,27,28,29])("keeps every exact-false source edge positive %#",async i=>{const x=await actual16Specimen();expect(x.whole.observation.policyUncertain===false).toBe(true);const r=await actual16Scan(x,approvedSourceEdges(x)[i]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);});
 it.each(["missing","undefined","null","zero","empty","false-string","true"])("refuses malformed retained policy %s without a changed output/preimage",async kind=>{
  const x=await actual16Specimen(),edges=[10,11,12,26,27,28,29].map(i=>approvedSourceEdges(x)[i]);for(const cell of edges)expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  if(kind==="missing")delete x.whole.observation.policyUncertain;else x.whole.observation.policyUncertain=({undefined:undefined,null:null,zero:0,empty:"","false-string":"false",true:true} as any)[kind];
  for(const cell of edges){const r=await actual16Scan(x,cell);expect.soft(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 // Actual service calibration over deliberately impossible SQL Int mocks. The frozen service's JS comparisons
 // coerce these values, so every output is regenerated/rebound before the assurance predicate must reject it.
 it.each(["request-string","request-boolean","request-fraction","request-overflow","attempted-missing","attempted-fraction","attempted-overflow","succeeded-missing","succeeded-string","succeeded-boolean"])("refuses source count shape %s despite complete actual output rebinding",async kind=>{
  const x=await actual16Specimen();expect((await actual16Scan(x,actual16Cells(x)[10])).hashes.length).toBe(1);
  if(kind==="request-string")x.whole.observation.requestCount="2";if(kind==="request-boolean")x.whole.observation.requestCount=true;if(kind==="request-fraction")x.whole.observation.requestCount=1.5;if(kind==="request-overflow")x.whole.observation.requestCount=2147483648;
  if(kind==="attempted-missing")delete x.whole.observation.pagesAttempted;if(kind==="attempted-fraction")x.whole.observation.pagesAttempted+=0.5;if(kind==="attempted-overflow")x.whole.observation.pagesAttempted=2147483648;
  if(kind==="succeeded-missing")delete x.whole.observation.pagesSucceeded;if(kind==="succeeded-string")x.whole.observation.pagesSucceeded="1";if(kind==="succeeded-boolean")x.whole.observation.pagesSucceeded=true;
  await regenerateActualHttpWithRetainedSource(x);
  for(const i of [10,11,12,26,27,28,29]){const cell=approvedSourceEdges(x)[i],r=await actual16Scan(x,cell);expect.soft(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
});

describe("dense sources cannot promote non-index numeric aliases",()=>{
 it("retains the actual H from a dense Site array with a genuine sibling",()=>{const x=permissionSpecimen();x.rows.sites=[{id:"foreign-site",domain:"foreign.test"},x.rows.sites[0]];expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});});
 it("retains the actual H from the original dense native event source",()=>{const x=permissionSpecimen();expect(Object.keys(x.rows.nativeEvents).length===x.rows.nativeEvents.length).toBe(true);expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});});
 it.each(["4294967295","9007199254740992"])("does not fill Site index1 with non-index property %s",key=>{
  const x=permissionSpecimen(),site=x.rows.sites[0];expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});const sites:any[]=[{id:"foreign-site",domain:"foreign.test"}];sites.length=2;Object.defineProperty(sites,key,{value:site,enumerable:true,configurable:true,writable:true});
  expect(sites.length===2&&!Object.hasOwn(sites,"1")&&Reflect.ownKeys(sites).length===3&&Object.hasOwn(sites,key)).toBe(true);x.rows.sites=sites;
  const r=permissionScan(x);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("does not fill a native event hole from property4294967295",()=>{
  const x=permissionSpecimen();expect(permissionScan(x)).toEqual({leaks:[],hashes:["root"]});const events=[...x.events],first=events[0];delete events[0];Object.defineProperty(events,"4294967295",{value:first,enumerable:true,configurable:true,writable:true});
  expect(!Object.hasOwn(events,"0")&&Reflect.ownKeys(events).length===events.length+1).toBe(true);x.rows.nativeEvents=events;
  const r=permissionScan(x);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

function exactUncertainProducer(x:Awaited<ReturnType<typeof actualUncertainVerificationSpecimen>>){
 const work=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.id===x.settled.payload.workRef)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!.payload.state,next=x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence===x.settled.sequence+1)!;
 return{work,prior,next,canonical:canonicalFact(x.settled.payload.fact,"VERIFY_EMAIL")};
}
const uncertainOutputCell=(x:Awaited<ReturnType<typeof actualUncertainVerificationSpecimen>>)=>({source:"PlatformRunEvent.payload",id:x.settled.id,path:"root.outputHash",value:x.settled.payload.outputHash});
describe("r8 canonical settlement owns every downstream capability",()=>{
 it("calibrates the genuine canonical uncertain fact and full actual reducer state/view",async()=>{
  const x=await actualUncertainVerificationSpecimen(),p=exactUncertainProducer(x);expect(contentHash(p.canonical)===x.settled.payload.outputHash).toBe(true);const actual=new FulfillmentReducer().reduce(p.prior,p.canonical);expect(nativeDigest(actual.state)===nativeDigest(p.next.payload.state)&&nativeDigest(toView(actual.state))===nativeDigest(x.settled.payload.view)).toBe(true);
  const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
 it.each(["diagnostic","auth","page"])("does not grant the recomputed hash of actual-canonicalizer-rejected %s",async kind=>{
  const x=await actualUncertainVerificationSpecimen();expect((await actual16Scan(x,uncertainOutputCell(x))).hashes.length).toBe(1);const fact={...x.settled.payload.fact};if(kind==="diagnostic")fact.diagnosticRef=7;if(kind==="auth")fact.authStateRef="caller";if(kind==="page")fact.pageState={};expect(()=>canonicalFact(fact,"VERIFY_EMAIL")).toThrow();x.settled.payload.fact=fact;x.settled.payload.outputHash=contentHash(fact);
  const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("does not replace the exact reducer latest-page output with a canonical page of different capturedAt",async()=>{
  const x=await actualUncertainVerificationSpecimen(),p=exactUncertainProducer(x),page=structuredClone(x.settled.payload.fact.pageState);page.capturedAt=new Date(Date.parse(page.capturedAt)+1).toISOString();const fact={...x.settled.payload.fact,pageState:page},canonical=canonicalFact(fact,"VERIFY_EMAIL");expect(nativeDigest(new FulfillmentReducer().reduce(p.prior,canonical).state)!==nativeDigest(p.next.payload.state)).toBe(true);x.settled.payload.fact=fact;x.settled.payload.outputHash=contentHash(fact);
  const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it.each(["accountState","pendingReconciliation","spentUsd","mailboxLeaseRef"])("refuses a next-state %s forgery with matching id/receipt/version/recomputed view",async field=>{
  const x=await actualUncertainVerificationSpecimen(),p=exactUncertainProducer(x),expected=new FulfillmentReducer().reduce(p.prior,p.canonical).state,next={...p.next.payload.state};if(field==="accountState")next.accountState="VERIFIED";if(field==="pendingReconciliation")next.pendingReconciliation=null;if(field==="spentUsd")next.spentUsd+=1;if(field==="mailboxLeaseRef")next.mailboxLeaseRef="foreign-mailbox";expect(nativeDigest(next)!==nativeDigest(expected)).toBe(true);p.next.payload.state=next;x.settled.payload.view=toView(next);
  const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("does not recover historical registration ownership through a rejected later confirmation",async()=>{
  const x=await appendActualConfirmation(await actual16Specimen()),cells=[0,1,2,14,15].map(i=>actual16Cells(x)[i]);for(const cell of cells)expect((await actual16Scan(x,cell)).hashes.length).toBe(1);
  x.login.payload.fact={...x.login.payload.fact,pageState:{session:{auth:"CLEAN_LOGIN_VERIFIED"}}};expect(()=>canonicalFact(x.login.payload.fact,"CLEAN_LOGIN")).toThrow();x.login.payload.outputHash=contentHash(x.login.payload.fact);
  for(const cell of cells){const r=await actual16Scan(x,cell);expect.soft(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it("does not turn a forged accepted state into native registration ancestry",async()=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[0];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);x.accepted.payload.state={...x.accepted.payload.state,milestone:"OBSERVED"};const first=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED")!;expect(()=>new FulfillmentReducer().reduce(x.accepted.payload.state,canonicalFact(first.payload.fact,"OBSERVE_CURRENT_STATE"))).toThrow("FULFILLMENT_FACT_OUT_OF_ORDER");
  const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});
function insertUnreadableSourceRecord(x:Awaited<ReturnType<typeof actual16Specimen>>,kind:string){
 const extra={...structuredClone(x.plan),id:"r8-prior-source-plan",writerId:"platform-run",payload:structuredClone(x.plan.payload)};let reads=0;
 if(kind==="function")extra.payload.unreadable=()=>{reads++;throw Error("CALLBACK_MUST_NOT_RUN");};if(kind==="accessor")Object.defineProperty(extra.payload,"unreadable",{enumerable:true,get(){reads++;throw Error("GETTER_MUST_NOT_RUN");}});
 if(kind==="payload-getter")Object.defineProperty(extra,"payload",{enumerable:true,get(){reads++;throw Error("PAYLOAD_GETTER_MUST_NOT_RUN");}});
 if(kind==="unknown-header")Object.defineProperty(extra,"eventType",{enumerable:true,get(){reads++;throw Error("HEADER_GETTER_MUST_NOT_RUN");}});
 if(kind==="unrelated"){extra.eventType="UNRELATED_CALLER_EVENT";extra.payload.unreadable=()=>{reads++;throw Error("CALLBACK_MUST_NOT_RUN");};}
 x.events.splice(x.events.indexOf(x.plan),0,extra);x.events.forEach((e,i)=>e.sequence=i+1);return{reads:()=>reads};
}
describe("r8 FIRST ALL plans retains unreadable relevant source evidence",()=>{
 it("retains the genuine complete actual producer and whole compiler positive",async()=>{const x=await actual16Specimen(),r=await actual16Scan(x,actual16Cells(x)[13]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);});
 it.each(["plain","function","accessor","payload-getter","unknown-header"])("does not improve candidate authority after a prior source becomes %s",async kind=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[13];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);const bad=insertUnreadableSourceRecord(x,kind),r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);expect(bad.reads()).toBe(0);
 });
 it("keeps an unrelated unreadable non-plan sibling isolated without callbacks",async()=>{const x=await actual16Specimen(),bad=insertUnreadableSourceRecord(x,"unrelated"),r=await actual16Scan(x,actual16Cells(x)[13]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);expect(bad.reads()).toBe(0);});
});

async function actualEmailProofNormalization(x:ReturnType<typeof specimen>,fact:any){
 const work=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="VERIFY_EMAIL")!,m=x.rows.mutations.find((v:any)=>v.id===fact.mutationIntentRef)!,admitted=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!;let consumed=0;
 const tx:any={platformRunEvent:{findUnique:async({where}:any)=>{const e=x.events.find(v=>v.id===where.id);if(!e)throw Error("TEST_NORMALIZER_EVENT_MISSING");return e;},findFirst:async({where,orderBy}:any)=>{expect(where.runId===x.run.id&&where.eventType==="STRUCTURED_PAGE_STATE"&&where.payload.equals===admitted.payload.observationId&&orderBy.sequence==="desc").toBe(true);const settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.workRef===work.id)!;return x.events.filter(e=>e.runId===where.runId&&e.eventType===where.eventType&&e.sequence<settled.sequence&&e.payload?.observationId===where.payload.equals).sort((a,b)=>b.sequence-a.sequence)[0]??null;}},placementMutationIntent:{findUnique:async({where}:any)=>{expect(where.id===m.id).toBe(true);return{...m,status:"DISPATCHED"};}},registrationMailReservationLifecycle:{updateMany:async({where,data}:any)=>{expect(where.id===x.issued.payload.reservationLifecycleId&&where.status==="ACTIVE"&&where.consumedAt===null&&where.cancelledAt===null&&data.status==="CONSUMED").toBe(true);consumed++;return{count:1};}}};
 const normalized=await emailVerificationFactWithProofTx(tx,{runId:x.run.id,workRef:work.id,fulfillmentRef:x.ref,fact,now:new Date("2026-10-28T00:00:00.000Z")});return{normalized,consumed,work};
}
describe("r8 corrected successful email normalizer premise",()=>{
 it("calibrates corrected source fact through actual normalizer and full reducer state/view",async()=>{
  const x=await actual16Specimen(),settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!,p=await actualEmailProofNormalization(x,canonicalFact(settled.payload.fact,"VERIFY_EMAIL"));expect(p.normalized===settled.payload.fact||nativeDigest(p.normalized)===nativeDigest(settled.payload.fact)).toBe(true);expect(p.consumed).toBe(1);
  const prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<p.work.sequence).at(-1)!.payload.state,next=x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence===settled.sequence+1)!,actual=new FulfillmentReducer().reduce(prior,p.normalized).state;expect(nativeDigest(actual)===nativeDigest(next.payload.state)&&nativeDigest(toView(actual))===nativeDigest(settled.payload.view)).toBe(true);
  for(const i of [0,13]){const r=await actual16Scan(x,actual16Cells(x)[i]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);}
 });
 it("refuses the old incomplete post-proof form that actual normalization downgrades",async()=>{
  const x=await actual16Specimen(),settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!,page=structuredClone(settled.payload.fact.pageState);page.session.emailVerification="NOT_REQUIRED";page.progress.businessCheckpoint="REGISTRATION_PREFILL_READY";{const{hashes,...body}=page;page.hashes=computeStructuredPageStateHashes(body,null);}const fact={...settled.payload.fact,pageState:page};expect(()=>canonicalFact(fact,"VERIFY_EMAIL")).not.toThrow();const p=await actualEmailProofNormalization(x,fact);expect(p.normalized.kind==="MUTATION_DISPATCH_UNCERTAIN"&&p.consumed===0).toBe(true);
  const prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<p.work.sequence).at(-1)!.payload.state,next=x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence===settled.sequence+1)!,state=new FulfillmentReducer().reduce(prior,fact as any).state;settled.payload={...settled.payload,fact,outputHash:contentHash(fact),view:toView(state)};next.payload.state=state;x.events.splice(x.events.indexOf(next)+1);
  const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:settled.id,path:"root.outputHash",value:settled.payload.outputHash});expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

describe("r8 full native ownership requires positive source ordinals",()=>{
 it("keeps full-source positive ordinal ancestry and standalone SPS metadata scopes separate",async()=>{const x=await actual16Specimen();expect(x.events.every(e=>Number.isSafeInteger(e.sequence)&&e.sequence>=1)).toBe(true);const r=await actual16Scan(x,actual16Cells(x)[0]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);});
 it.each([-1,0])("does not derive a full registration resource from accepted sequence%d",async sequence=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[0];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);x.accepted.sequence=sequence;const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

describe("r8 source equations preserve canonical fields and declared limits",()=>{
 it("preserves non-normalized extra fact data accepted by actual canonicalFact",async()=>{
  const x=await actualUncertainVerificationSpecimen(),fact={...x.settled.payload.fact,ordinaryExtra:{retained:"ordinary"}},actual=canonicalFact(fact,"VERIFY_EMAIL");expect(actual.pageState===fact.pageState&&Object.hasOwn(actual,"ordinaryExtra")).toBe(true);x.settled.payload.fact=fact;x.settled.payload.outputHash=contentHash(actual);const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
 it("permits a changed canonical fact only with its exact actual reducer next-state/view",async()=>{
  const x=await actualUncertainVerificationSpecimen(),p=exactUncertainProducer(x),page=structuredClone(x.settled.payload.fact.pageState);page.capturedAt=new Date(Date.parse(page.capturedAt)+1).toISOString();const fact=canonicalFact({...x.settled.payload.fact,pageState:page},"VERIFY_EMAIL"),next=new FulfillmentReducer().reduce(p.prior,fact).state;x.settled.payload.fact=fact;x.settled.payload.outputHash=contentHash(fact);x.settled.payload.view=toView(next);p.next.payload.state=next;const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
 it.each(["automaticRecovery","recoveryAttempts"])("does not add absent initial %s keys to a claimed source",async field=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[0];expect(Object.hasOwn(initialState(x.ref,x.run.intentId as never),field)).toBe(false);expect((await actual16Scan(x,cell)).hashes.length).toBe(1);x.accepted.payload.state={...x.accepted.payload.state,[field]:{}};const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("preserves inherited mailbox state during the actual later clean-login confirmation",async()=>{
  const x=await appendActualConfirmation(await actual16Specimen()),cell=actual16Cells(x)[0],next=x.events.find(e=>e.sequence===x.login.sequence+1)!,work=x.events.find(e=>e.id===x.login.payload.workRef)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!.payload.state,actual=new FulfillmentReducer().reduce(prior,canonicalFact(x.login.payload.fact,"CLEAN_LOGIN")).state;expect(actual.mailboxLeaseRef===prior.mailboxLeaseRef&&actual.spentUsd===prior.spentUsd&&actual.pendingReconciliation===prior.pendingReconciliation).toBe(true);expect((await actual16Scan(x,cell)).hashes.length).toBe(1);next.payload.state={...next.payload.state,mailboxLeaseRef:null};x.login.payload.view=toView(next.payload.state);const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("refuses a raw secret-bearing fact before hash ownership, as actual receipt fencing does",async()=>{
  const x=await actualUncertainVerificationSpecimen(),fact={...x.settled.payload.fact,secretValue:"structural-unit-secret"};expect(()=>assertSecretSafeEnvelope({fact},"FIXED_SOURCE_SECRET")).toThrow("FIXED_SOURCE_SECRET");x.settled.payload.fact=fact;x.settled.payload.outputHash=contentHash(fact);const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("keeps normalized email refusal's exact absence/null fields and recomputed pending page",async()=>{
  const x=await actual16Specimen(),settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!,raw={...settled.payload.fact,artifactRef:"invalid"},result=await actualEmailProofNormalization(x,raw),fact=result.normalized;expect(fact.kind==="MUTATION_DISPATCH_UNCERTAIN"&&!Object.hasOwn(fact,"authStateRef")&&fact.credentialRef===null&&fact.mailboxLeaseRef===null&&fact.publicUrl===null&&fact.pageState.session.emailVerification==="PENDING"&&fact.pageState.progress.businessCheckpoint==="EMAIL_VERIFICATION_REQUIRED"&&result.consumed===0).toBe(true);expect(()=>canonicalFact(fact,"VERIFY_EMAIL")).not.toThrow();
  const prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<result.work.sequence).at(-1)!.payload.state,next=x.events.find(e=>e.sequence===settled.sequence+1)!,state=new FulfillmentReducer().reduce(prior,fact).state;settled.payload={...settled.payload,fact,outputHash:contentHash(fact),view:toView(state)};next.payload.state=state;x.events.splice(x.events.indexOf(next)+1);const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:settled.id,path:"root.outputHash",value:settled.payload.outputHash});expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
 it("leaves transient retry/recovery-fence branches UNKNOWN despite a canonical pure-reducer result",async()=>{
  const x=await actual16Specimen(),settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!,work=x.events.find(e=>e.id===settled.payload.workRef)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!.payload.state,fact=canonicalFact({kind:"WORK_STOPPED",disposition:"TRANSIENT",next:"RETRY_LATER",diagnosticRef:"email-verification-mail-timeout:verification_mailbox_timeout:related_message_has_no_supported_link_or_code"},"VERIFY_EMAIL"),reduced=new FulfillmentReducer().reduce(prior,fact),next=x.events.find(e=>e.sequence===settled.sequence+1)!;expect(reduced.next==="VERIFY_EMAIL").toBe(true);settled.payload={...settled.payload,fact,outputHash:contentHash(fact),view:toView(reduced.state)};next.payload.state=reduced.state;x.events.splice(x.events.indexOf(next)+1);const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:settled.id,path:"root.outputHash",value:settled.payload.outputHash});expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it.each(["FULFILLMENT_MUTATION_CRASH_RECOVERY","FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY"])("does not infer the hidden %s reduction-state patch",async eventType=>{
  const x=await actualUncertainVerificationSpecimen(),cell=uncertainOutputCell(x);expect((await actual16Scan(x,cell)).hashes.length).toBe(1);const extra={...x.settled,id:"r8-hidden-recovery",eventType,payload:{workRef:x.settled.payload.workRef}},index=x.events.indexOf(x.settled);x.events.splice(index,0,extra);x.events.forEach((e,i)=>e.sequence=i+1);const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});
describe("r8 refusal census survives each actual consumer recapture",()=>{
 it.each(["function","accessor","payload-getter","unknown-header"])("keeps prior %s refusal after two readable-array recaptures and async snapshot",async kind=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[13];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);const bad=insertUnreadableSourceRecord(x,kind),once=sourceEventRecords(x.events),twice=sourceEventRecords(once);x.events=twice;x.rows.nativeEvents=twice;const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);expect(bad.reads()).toBe(0);
 });
 it("keeps an unrelated unreadable non-plan positive after the same recaptures",async()=>{const x=await actual16Specimen(),bad=insertUnreadableSourceRecord(x,"unrelated"),twice=sourceEventRecords(sourceEventRecords(x.events));x.events=twice;x.rows.nativeEvents=twice;const r=await actual16Scan(x,actual16Cells(x)[13]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);expect(bad.reads()).toBe(0);});
 it("does not substitute an earlier accepted native state for a later same-ref unowned state",async()=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[0];expect((await actual16Scan(x,cell)).hashes.length).toBe(1);const register=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_REQUESTED"&&e.payload.work.kind==="REGISTER")!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<register.sequence).at(-1)!,shadow={...structuredClone(prior),id:"r8-unowned-latest-state",writerId:"caller"};x.events.splice(x.events.indexOf(register),0,shadow);x.events.forEach((e,i)=>e.sequence=i+1);const r=await actual16Scan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("does not globally poison an earlier candidate with a later unreadable header",async()=>{
  const x=await actual16Specimen(),cell=actual16Cells(x)[13];let reads=0;const extra:any={...x.research,id:"r8-later-unknown-header",sequence:x.research.sequence+1};Object.defineProperty(extra,"eventType",{enumerable:true,get(){reads++;throw Error("LATER_GETTER_MUST_NOT_RUN");}});x.events.push(extra);const r=await actual16Scan(x,cell);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);expect(reads).toBe(0);
 });
});

async function captureActualPreReducerStop(x:Awaited<ReturnType<typeof actualUncertainVerificationSpecimen>>,fact:any){
 const work=x.events.find(e=>e.id===x.settled.payload.workRef)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!,now=new Date("2026-10-28T00:00:00.000Z"),workerId="source-worker",claim={id:"source-work-claim",sequence:work.sequence+1,payload:{schemaVersion:"fulfillment-work-claim/v1",workRef:work.id,workerId,generation:work.payload.work.generation,claimAttempt:1,claimedAt:now.toISOString(),claimExpiresAt:new Date(now.getTime()+60_000).toISOString(),leaseOwner:workerId,leaseGeneration:1}},attempt={...x.attempt,status:"RUNNING",startedAt:new Date(now.getTime()-1000),leaseOwner:workerId,leaseGeneration:1,leaseExpiresAt:new Date(now.getTime()+60_000),registrationSubmits:0,placementWrites:0,conveyor:{status:"RUNNING"},adapterVersion:null};let captured:any=null,mutationReads=0;
 const tx:any={$executeRaw:async()=>1,platformRunEvent:{findUnique:async({where}:any)=>{if(where.id===settledEventId(work.id as never))return null;if(where.id===work.id)return work;if(where.id===x.accepted.id)return x.accepted;throw Error("TEST_UNEXPECTED_CAPTURE_ROW");},findMany:async({where}:any)=>where.eventType==="FULFILLMENT_WORK_CLAIMED"?[claim]:[],findFirst:async({where}:any)=>{if(where.eventType!=="FULFILLMENT_STATE")throw Error("TEST_UNEXPECTED_CAPTURE_EVENT");return prior;}},platformRun:{findUnique:async()=>x.run},placementConveyorAttempt:{findUnique:async()=>attempt,updateMany:async()=>({count:1})},placementMutationIntent:{findFirst:async({where}:any)=>{expect(where.runId===x.run.id).toBe(true);mutationReads++;return x.rows.mutations[0];}}};
 const repository:any=Object.create(PrismaPlacementFulfillmentRepository.prototype);repository.prisma={$transaction:async(fn:any)=>fn(tx)};repository.now=()=>now;repository.emailVerificationWork=async()=>false;repository.reducer={reduce:(_state:any,effective:any)=>{captured=effective;throw Error("TEST_CAPTURE_EFFECTIVE_FACT");}};
 await expect(repository.settle(work.id,workerId,{schemaVersion:"fulfillment-worker-receipt/v1",workRef:work.id,generation:work.payload.work.generation,startedAt:now.toISOString(),finishedAt:now.toISOString(),fact})).rejects.toThrow("TEST_CAPTURE_EFFECTIVE_FACT");expect(captured!==null).toBe(true);return{captured,mutationReads,prior,work};
}
describe("r8 final STOP source excludes history-sensitive resource rewrite",()=>{
 it("actual producer preserves a nonretry ordinary STOP and helper owns its exact state equation",async()=>{
  const x=await actualUncertainVerificationSpecimen(),fact=canonicalFact({kind:"WORK_STOPPED",disposition:"UNSUPPORTED",next:"NEW_INTENT",diagnosticRef:"email-verification-form-unsupported",pageState:x.page},"VERIFY_EMAIL"),p=await captureActualPreReducerStop(x,fact);expect(nativeDigest(p.captured)===nativeDigest(fact)&&p.mutationReads===0).toBe(true);const next=x.events.find(e=>e.sequence===x.settled.sequence+1)!,state=new FulfillmentReducer().reduce(p.prior.payload.state,p.captured).state;expect(nativeDigest(state.latestPageState)===nativeDigest(p.prior.payload.state.latestPageState)).toBe(true);x.settled.payload={...x.settled.payload,fact,outputHash:contentHash(fact),view:toView(state)};next.payload.state=state;const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
 it("does not own raw resource-sensitive STOP whose actual producer rewrites from retained prior mutation history",async()=>{
  const x=await actualUncertainVerificationSpecimen(),fact=canonicalFact({kind:"WORK_STOPPED",disposition:"UNSUPPORTED",next:"NEW_INTENT",diagnosticRef:"registration-resource-no-claimable-mailbox"},"VERIFY_EMAIL"),p=await captureActualPreReducerStop(x,fact);expect(p.mutationReads===1&&p.captured.kind==="WORK_STOPPED"&&p.captured.disposition==="INDETERMINATE"&&p.captured.next==="OPERATOR"&&p.captured.diagnosticRef==="resource-retry-conflicts-with-mutation-history"&&nativeDigest(p.captured)!==nativeDigest(fact)).toBe(true);
  const next=x.events.find(e=>e.sequence===x.settled.sequence+1)!,rawState=new FulfillmentReducer().reduce(p.prior.payload.state,fact).state;x.settled.payload={...x.settled.payload,fact,outputHash:contentHash(fact),view:toView(rawState)};next.payload.state=rawState;const r=await actual16Scan(x,uncertainOutputCell(x));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

describe("r8 required plain verification STOP and complete canonical projection",()=>{
 it("owns the required VERIFY_EMAIL unsupported/new-intent plain STOP through actual normalizer/reducer/compiler",async()=>{
  const x=await actualUncertainVerificationSpecimen(),fact=canonicalFact({kind:"WORK_STOPPED",disposition:"UNSUPPORTED",next:"NEW_INTENT",diagnosticRef:"email-verification-form-unsupported",pageState:x.page},"VERIFY_EMAIL"),p=await captureActualPreReducerStop(x,fact),next=x.events.find(e=>e.sequence===x.settled.sequence+1)!,state=new FulfillmentReducer().reduce(p.prior.payload.state,p.captured,{stage:"VERIFY_EMAIL",noUnresolvedStageMutation:false,emailVerificationRoute:"CANDIDATE"}).state;
  expect(p.captured.kind==="WORK_STOPPED"&&p.captured.disposition==="UNSUPPORTED"&&p.captured.next==="NEW_INTENT").toBe(true);x.settled.payload={...x.settled.payload,fact:p.captured,outputHash:contentHash(p.captured),view:toView(state)};next.payload.state=state;
  const compiled=await compileAdapterResearchCandidate({fulfillmentRef:x.ref,domain:x.attempt.domain,generatedAt:x.research.payload.generatedAt,plans:[{planned:x.plan.payload.planned,sourceState:x.plan.payload.sourceState,resultState:p.captured.pageState}],accountProven:false,placementPersisted:false,verifiedPublic:null,replayValidated:false,repairCount:0}),event={...x.settled,id:`adapter_research_${nativeDigest({ref:x.ref,version:state.version})}`,eventType:"ADAPTER_RESEARCH_CANDIDATE",payload:structuredClone(compiled),sequence:next.sequence+1};x.events.push(event);x.research=event as any;
  const cell={source:"PlatformRunEvent.payload",id:event.id,path:"root.route.0.plan.planId",value:x.plan.payload.planned.plan.planId},r=await actual16Scan(x,cell);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
 it.each(["canonical","extra","invalid"])("matches actual CAPTCHA fact projection and stored body: %s",async kind=>{
  const x=await actual16Specimen(),work=x.events.find(e=>e.id===x.terminal.payload.workRef)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!.payload.state,next=x.events.find(e=>e.sequence===x.terminal.sequence+1)!,projection:any={schemaVersion:"captcha-hydration-request/v1",method:"post",resource:"xhr",navigation:false,origin:"same",frame:"main",bodySize:"small",contentType:"json",headerClass:"safe",headerCount:0,sessionCookie:"fresh-registration",queryKeyCount:0,bodyKeyCount:1,fieldClass:"captcha",targetHash:"a".repeat(64),binding:"valid",formAction:"different",rejection:null};if(kind==="extra")projection.unprojected="caller";if(kind==="invalid")projection.headerCount=1.5;
  const raw:any={kind:"WORK_STOPPED",disposition:"UNSUPPORTED",next:"NONE",diagnosticRef:"r8-captcha-stop",captchaHydration:projection};let fact:any=raw;if(kind==="invalid")expect(()=>canonicalFact(raw,work.payload.work.kind)).toThrow("CAPTCHA_DIAGNOSTIC_PROJECTION_INVALID");else{const actual=canonicalFact(raw,work.payload.work.kind);expect((contentHash(actual)===contentHash(raw))===(kind==="canonical")).toBe(true);if(kind==="canonical")fact=actual;}
  const state=new FulfillmentReducer().reduce(prior,fact).state;x.terminal.payload={...x.terminal.payload,fact,outputHash:contentHash(fact),view:toView(state)};next.payload.state=state;x.events.splice(x.events.indexOf(next)+1);const cell={source:"PlatformRunEvent.payload",id:x.terminal.id,path:"root.outputHash",value:x.terminal.payload.outputHash},r=await actual16Scan(x,cell);expect(kind==="canonical"?r.leaks.length===0&&r.hashes.length===1:r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

function latestEmailSourceSpecimen(x:Awaited<ReturnType<typeof actual16Specimen>>,kind:string){
 const settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!,work=x.events.find(e=>e.id===settled.payload.workRef)!,m=x.rows.mutations.find((v:any)=>v.id===settled.payload.fact.mutationIntentRef)!,admitted=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!,shadow={...structuredClone(admitted),id:"r8-latest-admitted-shadow",writerId:kind==="native-mismatch"?"platform-placement-fulfillment-durable":"caller",payload:structuredClone(admitted.payload)};let reads=0;
 if(kind==="readable"||kind==="native-mismatch"){shadow.payload.session.credentialPath="NONE";const{hashes,...body}=shadow.payload;shadow.payload.hashes=computeStructuredPageStateHashes(body,null);if(kind==="native-mismatch")shadow.id=`fulfillment_sps_${nativeDigest({workRef:work.id,observationId:m.observationId,executionStateHash:shadow.payload.hashes.executionStateHash})}`;}
 if(kind==="function"||kind==="unrelated-observation")shadow.payload.unreadable=()=>{reads++;throw Error("LATEST_FUNCTION_MUST_NOT_RUN");};
 if(kind==="accessor")Object.defineProperty(shadow.payload,"unreadable",{enumerable:true,get(){reads++;throw Error("LATEST_GETTER_MUST_NOT_RUN");}});
 if(kind==="unknown-observation")Object.defineProperty(shadow.payload,"observationId",{enumerable:true,get(){reads++;throw Error("OBSERVATION_GETTER_MUST_NOT_RUN");}});
 if(kind==="payload-getter")Object.defineProperty(shadow,"payload",{enumerable:true,get(){reads++;throw Error("LATEST_PAYLOAD_GETTER_MUST_NOT_RUN");}});
 if(kind==="unrelated-observation")shadow.payload.observationId="r8-unrelated-observation";
 x.events.splice(x.events.indexOf(settled),0,shadow);x.events.forEach((e,i)=>e.sequence=i+1);return{settled,work,m,shadow,reads:()=>reads};
}
describe("r8 email proof selects latest same-run observation source",()=>{
 it("calibrates actual latest-query semantics without an inserted shadow",async()=>{const x=await actual16Specimen(),s=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!,p=await actualEmailProofNormalization(x,canonicalFact(s.payload.fact,"VERIFY_EMAIL"));expect(p.consumed===1&&nativeDigest(p.normalized)===nativeDigest(s.payload.fact)).toBe(true);const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:s.id,path:"root.outputHash",value:s.payload.outputHash});expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);});
 it.each(["readable","native-mismatch"])("does not search past actual latest %s SPS for an older hash-matched source",async kind=>{
  const x=await actual16Specimen(),p=latestEmailSourceSpecimen(x,kind),normalized=await actualEmailProofNormalization(x,canonicalFact(p.settled.payload.fact,"VERIFY_EMAIL"));expect(normalized.normalized.kind==="MUTATION_DISPATCH_UNCERTAIN"&&normalized.consumed===0).toBe(true);const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:p.settled.id,path:"root.outputHash",value:p.settled.payload.outputHash});expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it.each(["function","accessor","unknown-observation","payload-getter"])("does not improve an unreadable relevant %s SPS after recapture",async kind=>{
  const x=await actual16Specimen(),p=latestEmailSourceSpecimen(x,kind),events=sourceEventRecords(sourceEventRecords(x.events));x.events=events;x.rows.nativeEvents=events;const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:p.settled.id,path:"root.outputHash",value:p.settled.payload.outputHash});expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);expect(p.reads()).toBe(0);
 });
 it("keeps a known unrelated unreadable observation isolated through the same snapshots",async()=>{const x=await actual16Specimen(),p=latestEmailSourceSpecimen(x,"unrelated-observation"),events=sourceEventRecords(sourceEventRecords(x.events));x.events=events;x.rows.nativeEvents=events;const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:p.settled.id,path:"root.outputHash",value:p.settled.payload.outputHash});expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);expect(p.reads()).toBe(0);});
});

describe("r8 latest selector conservative witness cost is explicit",()=>{
 it.each(["foreign-identical","owned-different-hash"])("normalizer may accept %s latest state while metadata witness remains unsupported",async kind=>{
  const x=await actual16Specimen(),settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!,work=x.events.find(e=>e.id===settled.payload.workRef)!,m=x.rows.mutations.find((v:any)=>v.id===settled.payload.fact.mutationIntentRef)!,admitted=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!,shadow={...structuredClone(admitted),id:"r8-foreign-identical-latest",writerId:kind==="foreign-identical"?"caller":"platform-placement-fulfillment-durable",payload:structuredClone(admitted.payload)};
  if(kind==="owned-different-hash"){shadow.payload.progress.completedSemanticActions.push("r8-retained-structural-change");const{hashes,...body}=shadow.payload;shadow.payload.hashes=computeStructuredPageStateHashes(body,null);shadow.id=`fulfillment_sps_${nativeDigest({workRef:work.id,observationId:m.observationId,executionStateHash:shadow.payload.hashes.executionStateHash})}`;expect(shadow.payload.hashes.executionStateHash!==m.currentEvidenceHash).toBe(true);}else expect(nativeDigest(shadow.payload)===nativeDigest(admitted.payload)).toBe(true);
  x.events.splice(x.events.indexOf(settled),0,shadow);x.events.forEach((e,i)=>e.sequence=i+1);const actual=await actualEmailProofNormalization(x,canonicalFact(settled.payload.fact,"VERIFY_EMAIL"));expect(actual.consumed===1&&nativeDigest(actual.normalized)===nativeDigest(settled.payload.fact)).toBe(true);
  const r=await actual16Scan(x,{source:"PlatformRunEvent.payload",id:settled.id,path:"root.outputHash",value:settled.payload.outputHash});expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});

/** Component calibration uses the real canonicalizer/normalizer/reducer. It never replays a past CAS,
 * scheduling clock or mailbox operation, and no fixture/site/OTP value is chosen from a digest. */
async function unchangedOrdinaryVerificationFact(fact:any,workKind:"VERIFY_EMAIL"|"RECONCILE") {
 const canonical=canonicalFact(fact,workKind);let reads=0;
 const tx:any=new Proxy({}, {get(){reads++;throw Error("ORDINARY_FACT_MUST_NOT_QUERY");}});
 const normalized=await emailVerificationFactWithProofTx(tx,{runId:"ordinary-unit-run",workRef:"ordinary-unit-work",fulfillmentRef:"ordinary-unit-ref",fact:canonical,now:new Date("2026-10-28T00:00:00.000Z")});
 expect(reads===0&&nativeDigest(normalized)===nativeDigest(canonical)).toBe(true);
 return normalized;
}
function differentCanonicalVerificationPage(page:StructuredPageState){
 const next=structuredClone(page);next.observationId="ordinary-different-fact-observation";next.capturedAt=new Date(Date.parse(page.capturedAt)+1).toISOString();
 const{hashes,...body}=next;next.hashes=computeStructuredPageStateHashes(body,null);return next;
}
async function ordinaryLabelSpecimen(kind:"reconcile"|"wait",withPage=true){
 const x=await actualUncertainVerificationSpecimen();
 // The inherited minimal REG fact has an empty page. Give this new calibration the retained real
 // registration page and derive BOTH affected states, so no-page copy tests inspect actual label leaves.
 const registered=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="REGISTRATION_COMPLETED")!,register=x.events.find(e=>e.id===registered.payload.workRef)!,registerPrior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<register.sequence).at(-1)!.payload.state;
 const registeredFact=canonicalFact({...registered.payload.fact,pageState:x.page},"REGISTER"),registeredState=new FulfillmentReducer().reduce(registerPrior,registeredFact).state;
 registered.payload.fact=registeredFact;registered.payload.outputHash=contentHash(registeredFact);registered.payload.view=toView(registeredState);x.events.find(e=>e.sequence===registered.sequence+1)!.payload.state=registeredState;
 const uncertainState=new FulfillmentReducer().reduce(registeredState,canonicalFact(x.settled.payload.fact,"VERIFY_EMAIL")).state;x.settled.payload.view=toView(uncertainState);x.events.find(e=>e.sequence===x.settled.sequence+1)!.payload.state=uncertainState;
 const verification=x.events.find(e=>e.id===x.settled.payload.workRef)!;
 const predecessor=kind==="reconcile"?x.events.find(e=>e.sequence===x.settled.sequence+1)!:x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<verification.sequence).at(-1)!;
 const prior=predecessor.payload.state,page=differentCanonicalVerificationPage(x.page);
 const fact=await unchangedOrdinaryVerificationFact(kind==="reconcile"
  ?{kind:"RECONCILIATION_COMPLETED",operation:"EMAIL_VERIFICATION_SUBMIT",outcome:"INDETERMINATE",pageState:page,publicUrl:null}
  :{kind:"WORK_STOPPED",disposition:"TRANSIENT",next:"RETRY_LATER",diagnosticRef:"email-verification-mail-timeout:verification_mailbox_timeout:no_related_verification_message",...withPage?{pageState:page}:{}},kind==="reconcile"?"RECONCILE":"VERIFY_EMAIL");
 const work=kind==="reconcile"?requestedWork(prior,x.accepted.payload.intent,"RECONCILE"):verification.payload.work;
 const fence={stage:"VERIFY_EMAIL" as const,noUnresolvedStageMutation:false,emailVerificationRoute:"CANDIDATE" as const};
 const reduced=new FulfillmentReducer().reduce(prior,fact,kind==="wait"?fence:undefined);
 let settled:any,next:any,request:any;
 if(kind==="reconcile"){
  const push=(id:string,eventType:string,payload:any)=>{const e={...verification,id,eventType,payload,sequence:x.events.length+1};x.events.push(e);return e;};
  request=push(work.ref,"FULFILLMENT_WORK_REQUESTED",{schemaVersion:"fulfillment-work/v1",work});
  settled=push(settledEventId(work.ref),"FULFILLMENT_WORK_SETTLED",{schemaVersion:"fulfillment-work-settlement/v1",workRef:work.ref,generation:work.generation,inputHash:work.inputHash,outputHash:contentHash(fact),fact,view:toView(reduced.state)});
  next=push(stateEventId(x.ref,reduced.state.version),"FULFILLMENT_STATE",{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:x.ref,state:reduced.state});
 }else{
  request=verification;settled=x.settled;next=x.events.find(e=>e.sequence===settled.sequence+1)!;
  Object.assign(settled.payload,{fact,outputHash:contentHash(fact),view:toView(reduced.state)});next.payload.state=reduced.state;
 }
 if(kind==="reconcile")expect(reduced.next===null&&reduced.state.pendingReconciliation===null&&nativeDigest(reduced.state.latestPageState)===nativeDigest(prior.latestPageState)&&nativeDigest(prior.latestPageState)!==nativeDigest(page)).toBe(true);
 else expect(reduced.next==="VERIFY_EMAIL"&&reduced.state.automaticRecovery?.attempts===1&&reduced.state.automaticRecovery.decision==="WAIT"&&reduced.state.recoveryAttempts?.VERIFY_EMAIL===1&&nativeDigest(reduced.state.latestPageState)===nativeDigest(withPage?page:prior.latestPageState)).toBe(true);
 return{...x,ordinary:{kind,request,settled,next,predecessor,prior,fact,page,work,fence}};
}
function ordinaryLabelCells(x:Awaited<ReturnType<typeof ordinaryLabelSpecimen>>){
 const o=x.ordinary,cells=[{source:"PlatformRunEvent.payload",id:o.next.id,path:"root.state.latestPageState.controls.1.labelHash",value:o.next.payload.state.latestPageState.controls[1].labelHash}];
 if(o.fact.pageState)cells.unshift({source:"PlatformRunEvent.payload",id:o.settled.id,path:"root.fact.pageState.controls.1.labelHash",value:o.fact.pageState.controls[1].labelHash});
 return cells;
}
async function ordinaryLabelAssertions(x:Awaited<ReturnType<typeof ordinaryLabelSpecimen>>,expected:boolean){
 for(const cell of ordinaryLabelCells(x)){const result=await actual16Scan(x,cell);expect.soft(result.leaks.length===(expected?0:1)&&result.hashes.length===(expected?1:0)).toBe(true);}
}
function rebindOrdinaryLabelResult(x:Awaited<ReturnType<typeof ordinaryLabelSpecimen>>,fact=x.ordinary.fact,prior=x.ordinary.prior){
 const o=x.ordinary,work=requestedWork(prior,x.accepted.payload.intent,o.kind==="reconcile"?"RECONCILE":"VERIFY_EMAIL");
 o.predecessor.payload.state=prior;o.prior=prior;o.request.payload.work=work;o.work=work;
 const reduced=new FulfillmentReducer().reduce(prior,fact,o.kind==="wait"?o.fence:undefined);o.fact=fact;
 Object.assign(o.settled.payload,{generation:work.generation,inputHash:work.inputHash,fact,outputHash:contentHash(fact),view:toView(reduced.state)});o.next.payload.state=reduced.state;
 return reduced;
}
describe("r8 diagnosed ordinary labelHash source equations",()=>{
 it.each(["reconcile","wait"] as const)("owns both exact legacy label paths for actual normalized %s output",async kind=>{
  const x=await ordinaryLabelSpecimen(kind);await ordinaryLabelAssertions(x,true);
 });
 it("keeps a no-page missing-mail wait on the exact prior latest page",async()=>{const x=await ordinaryLabelSpecimen("wait",false);await ordinaryLabelAssertions(x,true);});
 it.each(["reconcile","wait"] as const)("refuses %s state carrying the opposite page-copy equation",async kind=>{
  const x=await ordinaryLabelSpecimen(kind),o=x.ordinary;expect(nativeDigest(o.prior.latestPageState)!==nativeDigest(o.page)).toBe(true);
  o.next.payload.state={...o.next.payload.state,latestPageState:kind==="reconcile"?o.page:o.prior.latestPageState};o.settled.payload.view=toView(o.next.payload.state);await ordinaryLabelAssertions(x,false);
 });
 it.each(["pending","outcome","outcome-absent","operation","work"])("refuses unsupported email reconciliation %s context",async field=>{
  const x=await ordinaryLabelSpecimen("reconcile"),o=x.ordinary;
  if(field==="pending"){o.predecessor.payload.state={...o.prior,pendingReconciliation:null};expect(()=>new FulfillmentReducer().reduce(o.predecessor.payload.state,o.fact)).toThrow("RECONCILIATION_SCOPE_MISMATCH");}
  if(field==="outcome"){const raw={...o.fact,outcome:"EFFECT_EXISTS"};const actual=await emailVerificationFactWithProofTx({} as never,{runId:x.run.id,workRef:o.work.ref,fulfillmentRef:x.ref,fact:raw,now:new Date("2026-10-28T00:00:00.000Z")});expect(actual.outcome==="INDETERMINATE"&&nativeDigest(actual)!==nativeDigest(raw)).toBe(true);rebindOrdinaryLabelResult(x,raw);}
  if(field==="outcome-absent")rebindOrdinaryLabelResult(x,{...o.fact,outcome:"EFFECT_ABSENT"});
  if(field==="operation")rebindOrdinaryLabelResult(x,{...o.fact,operation:"LOGIN_SUBMIT",outcome:"INDETERMINATE"},{...o.prior,pendingReconciliation:"LOGIN_SUBMIT"});
  if(field==="work"){o.request.payload.work={...o.work,kind:"VERIFY_EMAIL"};expect(()=>canonicalFact(o.fact,"VERIFY_EMAIL")).toThrow();}
  await ordinaryLabelAssertions(x,false);
 });
 it.each(["resources","pending","diagnostic","counter-negative","counter-fractional","counter-string","counter-six"])("refuses unsupported missing-mail %s context",async field=>{
  const x=await ordinaryLabelSpecimen("wait"),o=x.ordinary;
  if(field==="resources")rebindOrdinaryLabelResult(x,o.fact,{...o.prior,authStateRef:null});
  if(field==="pending")rebindOrdinaryLabelResult(x,o.fact,{...o.prior,pendingReconciliation:"EMAIL_VERIFICATION_SUBMIT"});
  if(field==="diagnostic")rebindOrdinaryLabelResult(x,{...o.fact,diagnosticRef:o.fact.diagnosticRef+":near-miss"});
  if(field.startsWith("counter")){const count=field==="counter-negative"?-1:field==="counter-fractional"?0.5:field==="counter-string"?"0":6;rebindOrdinaryLabelResult(x,o.fact,{...o.prior,recoveryAttempts:{VERIFY_EMAIL:count}});}
  await ordinaryLabelAssertions(x,false);
 });
 it.each(["spentUsd","automaticRecovery","result","priorKey"])("retains whole-state ownership against a %s forgery",async field=>{
  const x=await ordinaryLabelSpecimen("wait"),o=x.ordinary;const forged={...o.next.payload.state};if(field==="spentUsd")forged.spentUsd++;if(field==="automaticRecovery")forged.automaticRecovery={...forged.automaticRecovery,attempts:2};if(field==="result")forged.result={kind:"STOPPED",disposition:"UNSUPPORTED",next:"NONE",diagnosticRef:"caller"};if(field==="priorKey")forged.callerKey="not-source";o.next.payload.state=forged;o.settled.payload.view=toView(forged);await ordinaryLabelAssertions(x,false);
 });
 it("calibrates map-zero versus automatic-six precedence without fabricating native counter history",async()=>{
  const x=await ordinaryLabelSpecimen("wait"),o=x.ordinary,prior={...o.prior,recoveryAttempts:{VERIFY_EMAIL:0,RECONCILE:3},automaticRecovery:{stage:"VERIFY_EMAIL",attempts:6,diagnosticRef:"previous",decision:"WAIT"}},reduced=new FulfillmentReducer().reduce(prior,o.fact,o.fence);
  expect(reduced.next==="VERIFY_EMAIL"&&reduced.state.automaticRecovery?.attempts===1&&reduced.state.recoveryAttempts?.VERIFY_EMAIL===1&&reduced.state.recoveryAttempts.RECONCILE===3).toBe(true);
 });
 it("does not turn public/private copies, unknown paths or cookie text into label authority",async()=>{
  const x=await ordinaryLabelSpecimen("wait"),cell=ordinaryLabelCells(x)[0],proof=(await nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors})).get(cell.id);
  const genuine=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof);expect(genuine.leaks.length===0&&genuine.hashes.length===1).toBe(true);
  for(const [source,path]of[[cell.source,"root.caller.labelHash"],["Cookie.value","root"],[cell.source,cell.path]]){const copied=source===cell.source&&path===cell.path?structuredClone(proof):proof;const result=classifyShortCodeOccurrences(cell.value,cell.value,"",path,source,copied);expect(result.leaks.length===1&&result.hashes.length===0).toBe(true);}
 });
 it("owns exactly six genuine wait transitions and keeps the exhausted probe unsupported",async()=>{
  const x=await ordinaryLabelSpecimen("wait");
  const append=()=>{const o=x.ordinary,prior=o.next.payload.state,work=requestedWork(prior,x.accepted.payload.intent,"VERIFY_EMAIL"),reduced=new FulfillmentReducer().reduce(prior,o.fact,o.fence),push=(id:string,eventType:string,payload:any)=>{const e={...o.request,id,eventType,payload,sequence:x.events.length+1};x.events.push(e);return e;},predecessor=o.next;
   const request=push(work.ref,"FULFILLMENT_WORK_REQUESTED",{schemaVersion:"fulfillment-work/v1",work}),settled=push(settledEventId(work.ref),"FULFILLMENT_WORK_SETTLED",{schemaVersion:"fulfillment-work-settlement/v1",workRef:work.ref,generation:work.generation,inputHash:work.inputHash,outputHash:contentHash(o.fact),fact:o.fact,view:toView(reduced.state)}),next=push(stateEventId(x.ref,reduced.state.version),"FULFILLMENT_STATE",{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:x.ref,state:reduced.state});Object.assign(o,{prior,work,request,settled,next,predecessor});return reduced;};
  for(let attempts=1;attempts<=6;attempts++){expect(x.ordinary.next.payload.state.automaticRecovery.attempts===attempts).toBe(true);await ordinaryLabelAssertions(x,true);if(attempts<6)append();}
  const exhausted=append();expect(exhausted.next==="CLEAN_LOGIN"&&exhausted.state.verificationMailMissing===true&&exhausted.state.recoveryAttempts?.VERIFY_EMAIL===6).toBe(true);await ordinaryLabelAssertions(x,false);
 });
 it.each(["absent","null","known"])("SQL loader keeps missing-mail route independence with %s immutable lineage metadata",async kind=>{
  const x=await ordinaryLabelSpecimen("wait");if(kind!=="absent")Object.assign(x.run,{adapterVersionId:kind==="null"?null:"unit-known-adapter"});const db=actualSourceDatabase(x);let routeSelected=false;
  const{nativeProofs}=await loadShortCodeProofs({$queryRawUnsafe:async(sql:string)=>{if(sql.includes('FROM "PlatformRun"')){routeSelected=sql.includes('"adapterVersionId"');}return db.$queryRawUnsafe(sql);}} as any);expect(routeSelected).toBe(true);
  for(const cell of ordinaryLabelCells(x)){const found=classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,nativeProofs.get(cell.id));expect(found.leaks.length===0&&found.hashes.length===1).toBe(true);}
 });
 it.each([false,0,{},undefined])("refuses explicitly malformed immutable lineage metadata %#",async adapterVersionId=>{
  const x=await ordinaryLabelSpecimen("wait");Object.assign(x.run,{adapterVersionId});await ordinaryLabelAssertions(x,false);
 });
});

// These are the nine typed copy forms found by saved381. The unchanged real replay specimen has three nodes;
// its sole MATERIAL node is index2, while the retained native specimen used index5. No hash/code is sampled.
type NineSourceSpecimen = Awaited<ReturnType<typeof actual16Specimen>>;
function nineSemanticCells(x:NineSourceSpecimen){
 const nodes=x.plan.payload.planned.plan.nodes,material=nodes.map((n:any,i:number)=>n.kind==="BROWSER_ACTION"&&n.postcondition.kind==="MATERIAL_SEMANTIC_CHANGE"?i:-1).filter((i:number)=>i>=0);
 expect(material.length===1).toBe(true);const i=material[0],value=x.page.hashes.semanticStateHash;
 return[
  {source:"PlatformRunEvent.payload",id:x.prepared.id,path:"root.semanticStateHash",value},
  {source:"PlatformRunEvent.payload",id:x.plan.id,path:"root.planned.plan.basedOn.semanticStateHash",value},
  {source:"PlatformRunEvent.payload",id:x.plan.id,path:"root.planned.plan.nodes.0.preconditions.0.semanticStateHash",value},
  {source:"PlatformRunEvent.payload",id:x.plan.id,path:`root.planned.plan.nodes.${i}.postcondition.previousSemanticStateHash`,value},
  {source:"PlatformRunEvent.payload",id:x.research.id,path:"root.route.0.sourceSemanticStateHash",value},
  {source:"PlatformRunEvent.payload",id:x.research.id,path:"root.route.0.plan.basedOn.semanticStateHash",value},
  {source:"PlatformRunEvent.payload",id:x.research.id,path:"root.route.0.plan.nodes.0.preconditions.0.semanticStateHash",value},
  {source:"PlatformRunEvent.payload",id:x.research.id,path:`root.route.0.plan.nodes.${i}.postcondition.previousSemanticStateHash`,value},
 ];
}
function nineScalarCell(x:NineSourceSpecimen,operation="EMAIL_VERIFICATION_SUBMIT"){
 const m=x.rows.mutations.find((m:any)=>m.operation===operation)!;expect(typeof m.currentEvidenceHash==="string"&&m.currentEvidenceHash.length>0).toBe(true);
 return{source:"PlacementMutationIntent.currentEvidenceHash",id:m.id,path:"root",value:m.currentEvidenceHash as string};
}
async function nineSourceProofs(x:NineSourceSpecimen){return{
 native:await nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors}),
 owned:ownedMetadataProofs(x.rows),
};}
function nineClassify(cell:{source:string;id:string;path:string;value:string},proof:any){
 return classifyShortCodeOccurrences(cell.value,cell.value,"",cell.path,cell.source,proof);
}
async function nineCopyScan(x:NineSourceSpecimen,cell:ReturnType<typeof nineSemanticCells>[number]){
 const proofs=await nineSourceProofs(x);return nineClassify(cell,cell.source==="PlatformRunEvent.payload"?proofs.native.get(cell.id):proofs.owned.get(cell.source+"|"+cell.id));
}
async function recompileNineCandidate(x:NineSourceSpecimen){
 const state=x.events.find(e=>e.sequence===x.research.sequence-1)!.payload.state;
 x.research.payload=structuredClone(await compileAdapterResearchCandidate({fulfillmentRef:x.ref,domain:x.attempt.domain,generatedAt:x.research.payload.generatedAt,
  plans:[{planned:x.plan.payload.planned,sourceState:x.plan.payload.sourceState,resultState:state.latestPageState}],
  accountProven:["ACCOUNT_PROVEN","ACCOUNT_NOT_REQUIRED"].includes(state.accountState),placementPersisted:["PERSISTED","VERIFIED_PUBLIC"].includes(state.placementState),verifiedPublic:null,replayValidated:false,repairCount:0}));
}
describe("nine typed-copy genuine source calibration",()=>{
 it.each(["REGISTRATION_SUBMIT","EMAIL_VERIFICATION_SUBMIT"])("W1b owns only the already producer-validated mutation idempotency cell for %s",async operation=>{
  const x=await actualUncertainVerificationSpecimen(),m=x.rows.mutations.find((row:any)=>row.operation===operation)!;
  // The existing complete mutation owner already checks this exact production
  // writer equation. Full-value needle calibrates the cell capability; no OTP
  // input/code or fixture is sampled or changed by this unit test.
  expect(m.idempotencyKey===`mutation:${sha(`${x.ref}:${operation}:1`)}`).toBe(true);
  const source="PlacementMutationIntent.idempotencyKey",proof=ownedMetadataProofs(x.rows).get(source+"|"+m.id);
  const result=classifyShortCodeOccurrences(m.idempotencyKey,m.idempotencyKey,"","root",source,proof);
  expect(result.leaks.length===0&&result.hashes.length===1).toBe(true);
  for(const [otherSource,path,otherProof]of[["Cookie.value","root",proof],[source,"root.unknown",proof],[source,"root",proof?{...proof}:undefined]] as const){
   const denied=classifyShortCodeOccurrences(m.idempotencyKey,m.idempotencyKey,"",path,otherSource,otherProof);
   expect(denied.leaks.length===1&&denied.hashes.length===0).toBe(true);
  }
 });
 it.each(["writer","site","key","work"])("W1b retains a real mutation idempotency finding after losing %s provenance",async field=>{
  const x=await actualUncertainVerificationSpecimen(),m=x.rows.mutations[1],value=m.idempotencyKey,source="PlacementMutationIntent.idempotencyKey";
  if(field==="writer")m.writerId="caller";
  if(field==="site")m.siteId="foreign-site";
  if(field==="key")m.idempotencyKey="mutation:caller-selected-9357";
  if(field==="work")x.rows.nativeEvents=x.events=x.events.filter(e=>e.eventType!=="FULFILLMENT_WORK_REQUESTED"||e.payload.work.kind!=="VERIFY_EMAIL");
  const actual=field==="key"?m.idempotencyKey:value,proof=ownedMetadataProofs(x.rows).get(source+"|"+m.id);
  const denied=classifyShortCodeOccurrences(actual,actual,"","root",source,proof);
  expect(denied.leaks.length===1&&denied.hashes.length===0).toBe(true);
 });
 it("retains original-source, deterministic replay and whole FIRST compiler private positives",async()=>{
  const x=await actual16Specimen(),proofs=await nineSourceProofs(x),source=x.page.hashes.semanticStateHash;
  expect(x.prepared.payload.semanticStateHash===source&&x.plan.payload.planned.plan.basedOn.semanticStateHash===source&&x.research.payload.route[0].sourceSemanticStateHash===source).toBe(true);
  expect(nativeProvenance.isNativeEventCell(proofs.native.get(x.prepared.id),"root.sourceState.hashes.semanticStateHash",source)).toBe(true);
  expect(nativeProvenance.isNativeEventCell(proofs.native.get(x.plan.id),"root.planned.plan.planId",x.plan.payload.planned.plan.planId)).toBe(true);
  expect(nativeProvenance.isNativeEventCell(proofs.native.get(x.research.id),"root.route.0.plan.planId",x.plan.payload.planned.plan.planId)).toBe(true);
 });
 it("retains the uncertain EMAIL full mutation owner and native execution-preimage positive",async()=>{
  const x=await actualUncertainVerificationSpecimen(),m=x.rows.mutations[1],sps=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!,proofs=await nineSourceProofs(x);
  expect(m.operation==="EMAIL_VERIFICATION_SUBMIT"&&m.status==="RECONCILIATION_REQUIRED").toBe(true);
  expect(nativeProvenance.isNativeEventCell(proofs.native.get(sps.id),"root.hashes.executionStateHash",m.currentEvidenceHash)).toBe(true);
  const r=classifyShortCodeOccurrences(m.fulfillmentRef,m.fulfillmentRef,"","root","PlacementMutationIntent.fulfillmentRef",proofs.owned.get("PlacementMutationIntent.fulfillmentRef|"+m.id));expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
});
describe("nine typed-copy positive full-value carriers",()=>{
 it.each([0,1,2,3,4,5,6,7])("owns only exact semantic copy form %#",async i=>{
  const x=await actual16Specimen(),cell=nineSemanticCells(x)[i],r=await nineCopyScan(x,cell);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
 it.each(["REGISTRATION_SUBMIT","EMAIL_VERIFICATION_SUBMIT"])("owns the exact admitted execution scalar for %s",async operation=>{
  const x=await actualUncertainVerificationSpecimen(),r=await nineCopyScan(x,nineScalarCell(x,operation));expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
});
describe("nine typed-copy semantic source losses",()=>{
 it.each(["owner","preimage","prepared-hash"])("refuses actual semantic hits after losing %s",async kind=>{
  const x=await actual16Specimen(),cells=nineSemanticCells(x);for(const c of cells)expect((await nineCopyScan(x,c)).hashes.length===1).toBe(true);
  if(kind==="owner")x.attempt.platformRunId="foreign-nine-copy-run";
  if(kind==="preimage")x.prepared.payload.sourceState.controls[0].accessibleName="Caller supplied different preimage";
  if(kind==="prepared-hash"){x.prepared.payload.semanticStateHash=`sha256:${sha("foreign-prepared-source")}`;cells[0].value=x.prepared.payload.semanticStateHash;}
  for(const c of cells){const r=await nineCopyScan(x,c);expect.soft(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it.each(["triple","precondition-kind","postcondition-kind","postcondition-value"])("refuses invalid typed source fields: %s",async kind=>{
  const x=await actual16Specimen(),cells=nineSemanticCells(x);x.plan.payload.planned=structuredClone(x.plan.payload.planned);const p=x.plan.payload.planned.plan,material=p.nodes.find((n:any)=>n.kind==="BROWSER_ACTION"&&n.postcondition.kind==="MATERIAL_SEMANTIC_CHANGE") as any;
  for(const c of cells.slice(1))expect((await nineCopyScan(x,c)).hashes.length===1).toBe(true);
  if(kind==="triple"){p.basedOn.semanticStateHash=`sha256:${sha("foreign-source-triple")}`;cells[1].value=p.basedOn.semanticStateHash;}
  if(kind==="precondition-kind")p.nodes[0].preconditions[0].kind="BLOCKER_ABSENT";
  if(kind==="postcondition-kind")material.postcondition.kind="PAGE_KIND";
  if(kind==="postcondition-value"){material.postcondition.previousSemanticStateHash=`sha256:${sha("foreign-material-preimage")}`;cells[3].value=material.postcondition.previousSemanticStateHash;}
  for(const c of cells.slice(1)){const r=await nineCopyScan(x,c);expect.soft(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it.each(["opaque-plan","model","fence","missing-context"])("does not promote MATERIAL copies without exact deterministic replay: %s",async kind=>{
  const x=await actual16Specimen(),cells=nineSemanticCells(x);for(const i of [3,7])expect((await nineCopyScan(x,cells[i])).hashes.length===1).toBe(true);
  x.plan.payload.planned=structuredClone(x.plan.payload.planned);
  if(kind==="opaque-plan")x.plan.payload.planned.plan.planId="plan:"+"e".repeat(64);
  if(kind==="model")x.plan.payload.planned.source="AI";
  if(kind==="fence")x.rows.conveyors[0].policy.routeFence.candidateId="foreign-nine-copy-candidate";
  if(kind==="missing-context")x.rows.candidates=[];
  await recompileNineCandidate(x);const proof=await nineSourceProofs(x);
  expect(nativeProvenance.isNativeEventCell(proof.native.get(x.plan.id),"root.planned.plan.basedOn.executionStateHash",x.page.hashes.executionStateHash)).toBe(true);
  expect(Boolean(proof.native.get(x.research.id))).toBe(true);
  for(const i of [3,7]){const r=nineClassify(cells[i],proof.native.get(cells[i].id));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it.each(["first-plan","unreadable-first-plan","terminal","compiler"])("keeps all FIRST candidate semantic copies closed across %s",async kind=>{
  const x=await actual16Specimen(),cells=nineSemanticCells(x).slice(4);for(const c of cells)expect((await nineCopyScan(x,c)).hashes.length===1).toBe(true);
  if(kind.endsWith("first-plan")){const at=x.plan.sequence;for(const e of x.events)if(e.sequence>=at)e.sequence++;const earlier={...structuredClone(x.plan),id:"nine-copy-earlier-foreign-plan",sequence:at,writerId:"caller"};if(kind==="unreadable-first-plan")earlier.payload.caller=()=>"unreadable";x.events.push(earlier);}
  if(kind==="terminal")x.research.sequence++;
  if(kind==="compiler")x.research.payload.route[0].staticValidation="CALLER";
  for(const c of cells){const r=await nineCopyScan(x,c);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
});
describe("nine typed-copy admitted scalar source losses",()=>{
 it.each(["owner","observation","context","hash","writer","site","origin","event-id","duplicate","operation","missing"])("keeps the scalar UNKNOWN for %s",async kind=>{
  const x=await actualUncertainVerificationSpecimen(),cell=nineScalarCell(x),m=x.rows.mutations[1],sps=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!;
  expect((await nineCopyScan(x,cell)).hashes.length===1).toBe(true);
  sps.payload=structuredClone(sps.payload);
  if(kind==="owner")m.conveyorAttemptId="foreign-nine-copy-owner";if(kind==="observation")m.observationId="foreign-nine-copy-observation";
  if(kind==="context")m.contextGeneration++;if(kind==="hash"){m.currentEvidenceHash=`sha256:${sha("foreign-admitted-preimage")}`;cell.value=m.currentEvidenceHash;}
  if(kind==="writer")sps.writerId="caller";if(kind==="site")sps.payload.site.siteId="foreign-nine-copy-site";if(kind==="origin")sps.payload.site.location.origin="https://foreign.test";
  if(kind==="event-id")sps.id="caller-nine-copy-sps";if(kind==="duplicate")x.events.push(structuredClone(sps));if(kind==="operation")m.operation="LOGIN_SUBMIT";if(kind==="missing")delete m.currentEvidenceHash;
  const r=await nineCopyScan(x,cell);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("uses the actual loader projection without adding scalar authority on missing input",async()=>{
  const x=await actualUncertainVerificationSpecimen(),cell=nineScalarCell(x),db=actualSourceDatabase(x);let selected=false;
  const{ownedProofs}=await loadShortCodeProofs({$queryRawUnsafe:async(sql:string)=>{const rows=await db.$queryRawUnsafe(sql);if(sql.includes('FROM "PlacementMutationIntent"')){selected=sql.includes('"currentEvidenceHash"');return rows.map((r:any)=>{const copy={...r};delete copy.currentEvidenceHash;return copy;});}return rows;}} as any);
  expect(selected).toBe(true);const r=nineClassify(cell,ownedProofs.get(cell.source+"|"+cell.id));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});
describe("nine typed-copy private boundary controls",()=>{
 it("never transfers a real full value to keys, cookies, unknown paths or copied handles",async()=>{
  const x=await actualUncertainVerificationSpecimen(),semantic=await actual16Specimen();
  for(const [owner,cells]of [[x,[nineScalarCell(x)]],[semantic,nineSemanticCells(semantic)]] as const){const maps=await nineSourceProofs(owner);for(const c of cells){const proof:any=c.source==="PlatformRunEvent.payload"?maps.native.get(c.id):maps.owned.get(c.source+"|"+c.id);expect(nineClassify(c,proof).hashes.length===1).toBe(true);
   for(const[source,body,path]of [["Cookie.value",c.value,"root"],[c.source,{nested:c.value},"root"],[c.source,{[c.path]:c.value},"root"],[c.source,{"0":c.value},"root"],[c.source,{[c.value]:"ordinary"},"root"],["Unknown.payload",c.value,c.path]] as const){const r=classifyShortCodeOccurrences(body,c.value,"",path,source,proof);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);expect(JSON.stringify(r).includes(c.value)).toBe(false);}
   for(const copied of [{...proof},JSON.parse(JSON.stringify(proof))]){const r=nineClassify(c,copied);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
  }}
 });
 it("owns candidate semantic cells before await and ignores later diagnostic mutations",async()=>{
  const x=await actual16Specimen(),cells=nineSemanticCells(x).slice(4),foreign=`sha256:${sha("foreign-pending-semantic")}`;
  const pending=nativeProvenance.nativeEventProofsWithCandidateCells(x.events,[x.run],x.rows.mutations,x.rows.attempts,x.rows.credentialMetadata,{candidates:x.rows.candidates,conveyors:x.rows.conveyors});
  x.research.payload.route[0].sourceSemanticStateHash=foreign;x.rows.conveyors[0].policy.routeFence.candidateId="foreign-pending-candidate";
  const maps=await pending,proof:any=maps.get(x.research.id);for(const c of cells){expect(nineClassify(c,proof).hashes.length===1).toBe(true);expect(nineClassify({...c,value:foreign},proof).leaks.length===1).toBe(true);}
  proof.payload.route[0].sourceSemanticStateHash=foreign;expect(nineClassify({...cells[0],value:foreign},proof).leaks.length===1).toBe(true);
 });
 it("does not mint scalar authority by mutating its public diagnostic Map",async()=>{
  const x=await actualUncertainVerificationSpecimen(),c=nineScalarCell(x),proof:any=(await nineSourceProofs(x)).owned.get(c.source+"|"+c.id),foreign=`sha256:${sha("foreign-diagnostic-scalar")}`;
  expect(nineClassify(c,proof).hashes.length===1).toBe(true);proof.cells.set("root",foreign);proof.cells.set("root.nested",c.value);
  expect(nineClassify(c,proof).hashes.length===1).toBe(true);expect(nineClassify({...c,value:foreign},proof).leaks.length===1).toBe(true);
 });
 it("rejects opaque scalar and relevant planning sources without running traps",async()=>{
  for(const kind of ["mutation","planning"]){const x=await actualUncertainVerificationSpecimen(),plain=await actual16Specimen();let reads=0;
   const target=kind==="mutation"?x.rows.mutations[1]:plain.plan.payload;const proxy=new Proxy(target,{get(){reads++;throw Error("NINE_COPY_TRAP_MUST_NOT_RUN");},getPrototypeOf(){reads++;throw Error("NINE_COPY_TRAP_MUST_NOT_RUN");},ownKeys(){reads++;throw Error("NINE_COPY_TRAP_MUST_NOT_RUN");},getOwnPropertyDescriptor(){reads++;throw Error("NINE_COPY_TRAP_MUST_NOT_RUN");}});
   if(kind==="mutation"){const c=nineScalarCell(x);x.rows.mutations[1]=proxy;const r=await nineCopyScan(x,c);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}else{const cells=nineSemanticCells(plain).slice(4);plain.plan.payload=proxy;for(const c of cells){const r=await nineCopyScan(plain,c);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}}
   expect(reads).toBe(0);
  }
 });
});

async function verificationObservationSpecimen(differentFact=false){
 const x=await actualUncertainVerificationSpecimen(),verification=x.events.find(e=>e.id===x.settled.payload.workRef)!,predecessor=x.events.find(e=>e.sequence===x.settled.sequence+1)!,prior=predecessor.payload.state;
 const page=differentFact?differentCanonicalVerificationPage(x.page):structuredClone(prior.latestPageState),fact=await unchangedOrdinaryVerificationFact({kind:"RECONCILIATION_COMPLETED",operation:"EMAIL_VERIFICATION_SUBMIT",outcome:"INDETERMINATE",pageState:page,publicUrl:null},"RECONCILE");
 const work=requestedWork(prior,x.accepted.payload.intent,"RECONCILE"),reduced=new FulfillmentReducer().reduce(prior,fact),push=(id:string,eventType:string,payload:any)=>{const e={...verification,id,eventType,payload,sequence:x.events.length+1};x.events.push(e);return e;};
 const request=push(work.ref,"FULFILLMENT_WORK_REQUESTED",{schemaVersion:"fulfillment-work/v1",work}),settled=push(settledEventId(work.ref),"FULFILLMENT_WORK_SETTLED",{schemaVersion:"fulfillment-work-settlement/v1",workRef:work.ref,generation:work.generation,inputHash:work.inputHash,outputHash:contentHash(fact),fact,view:toView(reduced.state)}),next=push(stateEventId(x.ref,reduced.state.version),"FULFILLMENT_STATE",{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:x.ref,state:reduced.state});
 return{...x,ordinary:{kind:"reconcile" as const,request,settled,next,predecessor,prior,fact,page,work,fence:{stage:"VERIFY_EMAIL" as const,noUnresolvedStageMutation:false,emailVerificationRoute:"CANDIDATE" as const}}};
}
function verificationObservationCells(x:Awaited<ReturnType<typeof verificationObservationSpecimen>>){
 const m=x.rows.mutations[1],source=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!,uncertainState=x.events.find(e=>e.sequence===x.settled.sequence+1)!;
 return[
  {source:"PlatformRunEvent.payload",id:source.id,path:"root.observationId",value:source.payload.observationId},
  {source:"PlacementMutationIntent.observationId",id:m.id,path:"root",value:m.observationId},
  {source:"PlatformRunEvent.payload",id:x.settled.id,path:"root.fact.pageState.observationId",value:x.settled.payload.fact.pageState.observationId},
  {source:"PlatformRunEvent.payload",id:uncertainState.id,path:"root.state.latestPageState.observationId",value:uncertainState.payload.state.latestPageState.observationId},
  {source:"PlatformRunEvent.payload",id:x.ordinary.settled.id,path:"root.fact.pageState.observationId",value:x.ordinary.settled.payload.fact.pageState.observationId},
  {source:"PlatformRunEvent.payload",id:x.ordinary.next.id,path:"root.state.latestPageState.observationId",value:x.ordinary.next.payload.state.latestPageState.observationId},
 ];
}
async function verificationObservationCalibration(x:Awaited<ReturnType<typeof verificationObservationSpecimen>>){
 const m=x.rows.mutations[1],s=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!,proofs=await nineSourceProofs(x);
 expect(s.payload.stage==="VERIFYING_EMAIL"&&s.payload.page.kind==="UNKNOWN"&&m.operation==="EMAIL_VERIFICATION_SUBMIT").toBe(true);
 expect(nativeProvenance.isNativeEventCell(proofs.native.get(s.id),"root.hashes.executionStateHash",m.currentEvidenceHash)).toBe(true);
 expect(nativeProvenance.isNativeEventCell(proofs.native.get(x.settled.id),"root.outputHash",x.settled.payload.outputHash)).toBe(true);
 expect(nativeProvenance.isNativeEventCell(proofs.native.get(x.ordinary.settled.id),"root.outputHash",x.ordinary.settled.payload.outputHash)).toBe(true);
 const p=s.payload,expected=`obs_${sha(JSON.stringify({workRef:x.settled.payload.workRef,contextGeneration:p.session.contextGeneration,url:p.site.location.origin+p.site.location.path,at:Date.parse(p.capturedAt)})).slice(0,40)}`;
 expect(p.observationId===expected).toBe(true);
}
async function rebindVerificationObservationPage(x:Awaited<ReturnType<typeof verificationObservationSpecimen>>,kind:string){
 const m=x.rows.mutations[1],source=x.events.find(e=>e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload.observationId===m.observationId)!,page=structuredClone(source.payload);
 if(kind==="time")page.capturedAt=new Date(Date.parse(page.capturedAt)+1).toISOString();if(kind==="url")page.site.location.path+="/other";
 if(kind==="generation")page.session.contextGeneration++;if(kind==="stage")page.stage="REGISTERING";
 const{hashes,...body}=page;page.hashes=computeStructuredPageStateHashes(body,null);source.payload=page;source.id=`fulfillment_sps_${nativeDigest({workRef:x.settled.payload.workRef,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`;
 Object.assign(m,{currentEvidenceHash:page.hashes.executionStateHash,contextGeneration:page.session.contextGeneration});
 const work=x.events.find(e=>e.id===x.settled.payload.workRef)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!.payload.state;
 const fact=await unchangedOrdinaryVerificationFact({...x.settled.payload.fact,pageState:page},"VERIFY_EMAIL"),state=new FulfillmentReducer().reduce(prior,fact).state;
 x.settled.payload={...x.settled.payload,fact,outputHash:contentHash(fact),view:toView(state)};x.events.find(e=>e.sequence===x.settled.sequence+1)!.payload.state=state;
 const reconciliation=await unchangedOrdinaryVerificationFact({...x.ordinary.fact,pageState:page},"RECONCILE");rebindOrdinaryLabelResult(x,reconciliation,state);x.page=page;return source;
}
describe("three-group VERIFY current genuine calibration",()=>{
 it("has the retained exact one-candidate recipe and complete uncertain/reconciliation producer equations",async()=>{await verificationObservationCalibration(await verificationObservationSpecimen());});
});
describe("three-group VERIFY desired private copy forms",()=>{
 it.each([0,1,2,3,4,5])("owns exactly the full-value source copy %#",async i=>{
  const x=await verificationObservationSpecimen();await verificationObservationCalibration(x);const r=await nineCopyScan(x,verificationObservationCells(x)[i]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);
 });
});
describe("three-group VERIFY deterministic copy boundaries",()=>{
 it.each(["time","url","generation","stage"])("does not search another seed after a canonical owned %s source mismatch",async kind=>{
  const x=await verificationObservationSpecimen();await verificationObservationCalibration(x);const source=await rebindVerificationObservationPage(x,kind),m=x.rows.mutations[1],maps=await nineSourceProofs(x);
  expect(nativeProvenance.isNativeEventCell(maps.native.get(source.id),"root.hashes.executionStateHash",m.currentEvidenceHash)).toBe(true);
  const owner=classifyShortCodeOccurrences(m.fulfillmentRef,m.fulfillmentRef,"","root","PlacementMutationIntent.fulfillmentRef",maps.owned.get("PlacementMutationIntent.fulfillmentRef|"+m.id));expect(owner.hashes.length===1).toBe(true);
  for(const c of verificationObservationCells(x)){const r=nineClassify(c,c.source==="PlatformRunEvent.payload"?maps.native.get(c.id):maps.owned.get(c.source+"|"+c.id));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it("refuses the old label fixture's preloaded prior-page observation instead of treating it as a fresh admitted source",async()=>{
  const x=await ordinaryLabelSpecimen("reconcile"),cells=verificationObservationCells(x as any),work=x.events.find(e=>e.id===x.settled.payload.workRef)!,prior=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<work.sequence).at(-1)!.payload.state;
  expect(prior.latestPageState.observationId===cells[0].value).toBe(true);for(const c of cells){const r=await nineCopyScan(x,c);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
 });
 it("preserves the original prior-state capability while refusing a differing reconciliation fact page",async()=>{
  const x=await verificationObservationSpecimen(true),cells=verificationObservationCells(x);await verificationObservationCalibration(x);
  expect(cells[4].value!==cells[5].value).toBe(true);for(const i of [0,1,2,3,5]){const r=await nineCopyScan(x,cells[i]);expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);}
  const r=await nineCopyScan(x,cells[4]);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
 it("does not cross-grant a same-ID restated fact while the real reducer preserves the original private prior page",async()=>{
  const x=await verificationObservationSpecimen(),page=structuredClone(x.ordinary.prior.latestPageState);page.capturedAt=new Date(Date.parse(page.capturedAt)+1).toISOString();
  const fact=await unchangedOrdinaryVerificationFact({...x.ordinary.fact,pageState:page},"RECONCILE");rebindOrdinaryLabelResult(x,fact);const cells=verificationObservationCells(x);
  expect(cells[4].value===cells[5].value&&nativeDigest(fact.pageState)!==nativeDigest(x.ordinary.next.payload.state.latestPageState)).toBe(true);
  expect((await nineCopyScan(x,cells[4])).leaks.length===1).toBe(true);expect((await nineCopyScan(x,cells[5])).hashes.length===1).toBe(true);
 });
 it.each(["owner","work","duplicate-source","intervening-state","conflicting-sps","unreadable-sps","unknown-observation-sps"])("refuses private VERIFY copies with %s",async kind=>{
  const x=await verificationObservationSpecimen(),cells=verificationObservationCells(x),s=x.events.find(e=>e.id===cells[0].id)!;
  for(const c of cells)expect((await nineCopyScan(x,c)).hashes.length===1).toBe(true);
  if(kind==="owner")x.attempt.platformRunId="foreign-verification-owner";
  if(kind==="work"){const request=x.events.find(e=>e.id===x.settled.payload.workRef)!;request.payload.work={...request.payload.work,kind:"CLEAN_LOGIN"};}
  if(kind==="duplicate-source")x.events.push(structuredClone(s));
  let reads=0;
  if(kind==="intervening-state"){const at=x.settled.sequence;for(const e of x.events)if(e.sequence>=at)e.sequence++;x.events.push({...structuredClone(x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<s.sequence)!),id:"foreign-intervening-state",sequence:at});}
  if(kind.endsWith("sps")){const at=s.sequence+1;for(const e of x.events)if(e.sequence>=at)e.sequence++;const bad={...s,id:"foreign-unreadable-sps",sequence:at,payload:structuredClone(s.payload)};if(kind==="unreadable-sps")bad.payload.caller=()=>"unreadable";else if(kind==="conflicting-sps"){bad.writerId="caller";bad.payload.capturedAt=new Date(Date.parse(bad.payload.capturedAt)+1).toISOString();}else Object.defineProperty(bad.payload,"observationId",{enumerable:true,get(){reads++;throw Error("OBSERVATION_GETTER_MUST_NOT_RUN");}});x.events.push(bad);x.events=sourceEventRecords(sourceEventRecords(x.events));x.rows.nativeEvents=x.events;}
  for(const c of cells){const r=await nineCopyScan(x,c);expect.soft(r.leaks.length===1&&r.hashes.length===0).toBe(true);}expect(reads).toBe(0);
 });
 it("does not transfer any real observation capability to cookies, unknown keys or cloned handles",async()=>{
  const x=await verificationObservationSpecimen(),maps=await nineSourceProofs(x);for(const c of verificationObservationCells(x)){const proof:any=c.source==="PlatformRunEvent.payload"?maps.native.get(c.id):maps.owned.get(c.source+"|"+c.id);expect(nineClassify(c,proof).hashes.length===1).toBe(true);
   for(const [source,body]of [["Cookie.value",c.value],[c.source,{[c.value]:"ordinary"}],[c.source,{nested:c.value}]]as const){const r=classifyShortCodeOccurrences(body,c.value,"","root",source,proof);expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);}
   for(const p of [{...proof},JSON.parse(JSON.stringify(proof))])expect(nineClassify(c,p).leaks.length===1).toBe(true);
  }
 });
});

// W3-fix: the reference mirrors the product's canonicalFact rule for the additive mail-wait diagnostic. A VERIFY_EMAIL
// stop keeps it only in its allowlist-rebuilt form; on any other fact the product drops it. A stored fact the product
// could not have produced (a non-canonical diagnostic, or one on another fact) is not a native settlement.
describe("W3 mail-wait diagnostic in the stored settlement fact",()=>{
  const diagnostic={resultKind:"FAILED",stage:"SEARCH",reason:"COMMAND_REJECTED",evidence:{attempted:true,authenticated:true,mailboxRead:false}};
  function storeVerifyStop(x:ReturnType<typeof specimen>,raw:any){
    const settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="EMAIL_VERIFICATION_COMPLETED")!;
    const previous=x.events.filter(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence<settled.sequence).at(-1)!;
    const next=x.events.find(e=>e.eventType==="FULFILLMENT_STATE"&&e.sequence===settled.sequence+1)!;
    const state=new FulfillmentReducer().reduce(previous.payload.state,canonicalFact(raw,"VERIFY_EMAIL")).state;
    settled.payload={...settled.payload,fact:raw,outputHash:contentHash(raw),view:toView(state)};next.payload.state=state;
    return settled;
  }
  const stop=(extra:any={})=>({kind:"WORK_STOPPED",disposition:"UNSUPPORTED",next:"NONE",diagnosticRef:"email-verification-mail-timeout:imap_auth_failed",...extra});

  it("accepts the canonical stop fact the product stores, with and without the diagnostic",()=>{
    for(const raw of [stop(),stop({mailDiagnostic:diagnostic})]){
      const x=specimen();const stored=canonicalFact(raw,"VERIFY_EMAIL");expect(stored).toEqual(raw);
      expect(scanEvent(x,storeVerifyStop(x,structuredClone(stored))).leaks.length).toBe(0);
    }
  });
  it("accepts every allowlist member the product keeps (the reference's closed sets cover the product's)",()=>{
    const rows=[...MAIL_WAIT_RESULT_KINDS.map(resultKind=>({...diagnostic,resultKind})),...MAIL_WAIT_STAGES.map(stage=>({...diagnostic,stage})),...MAIL_WAIT_REASONS.map(reason=>({...diagnostic,reason}))];
    for(const mailDiagnostic of rows){
      const x=specimen();const stored=canonicalFact(stop({mailDiagnostic}),"VERIFY_EMAIL");expect((stored as any).mailDiagnostic).toEqual(mailDiagnostic);
      expect(scanEvent(x,storeVerifyStop(x,structuredClone(stored))).leaks.length).toBe(0);
    }
  });
  it.each([
    ["an unknown member",stop({mailDiagnostic:{...diagnostic,reason:"SOMETHING_ELSE"}})],
    ["an extra key",stop({mailDiagnostic:{...diagnostic,note:"x"}})],
    ["a non-literal evidence flag",stop({mailDiagnostic:{...diagnostic,evidence:{...diagnostic.evidence,attempted:"yes"}}})],
  ])("refuses a stored VERIFY_EMAIL stop whose diagnostic is not canonical: %s",(_label,raw)=>{
    const x=specimen();expect(canonicalFact(raw,"VERIFY_EMAIL")).not.toEqual(raw);
    expect(scanEvent(x,storeVerifyStop(x,raw)).leaks.length).toBeGreaterThan(0);
  });
  it("refuses a stored non-stop fact that carries a diagnostic the product would have dropped",()=>{
    const x=specimen();const settled=x.events.find(e=>e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload.fact.kind==="OBSERVATION_COMPLETED")!;
    expect(scanEvent(x,settled).leaks.length).toBe(0);
    const raw={...settled.payload.fact,mailDiagnostic:diagnostic};expect(Object.hasOwn(canonicalFact(raw,"OBSERVE_CURRENT_STATE"),"mailDiagnostic")).toBe(false);
    const changed=structuredClone(settled);changed.payload.fact=raw;changed.payload.outputHash=contentHash(raw);
    expect(scanEvent(x,changed).leaks.length).toBeGreaterThan(0);
  });
});
