import { parseVNextAdapterCandidateDraft } from "../../../api/src/platform/platform-vnext-adapter-candidate-contract.ts";
import { planVNextCandidateSemanticReplay } from "../../../api/src/platform/platform-vnext-semantic-adapter.ts";
import { compileAdapterResearchCandidate } from "../../../api/src/platform/platform-adapter-factory-batch.ts";
import { createHash } from "node:crypto";
import { fulfillmentReferenceContext, sourceRecordSnapshot, sourceRecords, sourceEventRecords, sourceDataDescriptors, completeEventSource, NATIVE_FACTS_BY_WORK as factsByWork } from "./fulfillment-reference-provenance.ts";
import { parseCanonicalStructuredPageState, validateTypedExecutionPlan, type StructuredPageState } from "../../../../packages/shared/dist/index.js";
// Test-only verification of the frozen durable event identities. A caller-selected eventType/provenance stamp is
// insufficient: appendEvent cannot supply these IDs, and every accepted identity is checked against its run/work.
export type NativeEvent = {
    id: string;
    runId: string;
    eventType: string;
    payload: any;
    writerId?: string | null;
    sourceLane?: string | null;
    intentId?: string | null;
    cohortId?: string | null;
    policyVersion?: string | null;
    sequence?: number;
};
type Run = {
    id: string;
    intentId: string;
    siteId?: string | null;
    cohortId?: string | null;
    policyVersion?: string | null;
    entityId?: string | null;
};
type Work = {
    ref: string;
    fulfillmentRef: string;
    kind: string;
    generation: number;
    inputHash: string;
    runId: string;
};
export type NativeEventProof = Readonly<{
    rowId: string;
    payload: any;
    canonical: ReadonlyMap<string, StructuredPageState>;
    workRef: string | null;
    fulfillmentRef: string;
    siteId: string | null;
    credentialRef: string | null;
}>;
const issued = new WeakSet<object>();
const capabilities = new WeakMap<object, ReadonlyMap<string, string>>();
export function isNativeEventCell(proof: unknown, path: string, value: string): boolean {
    return isNativeEventProof(proof) && capabilities.get(proof)?.get(path) === value;
}
function stable(value: any): string { if (Array.isArray(value))
    return `[${value.map(stable).join(",")}]`; if (value && typeof value === "object")
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`; return JSON.stringify(value); }
export const nativeDigest = (value: unknown, length = 48) => createHash("sha256").update(stable(value)).digest("hex").slice(0, length);
const scalar = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
function canonical(value: unknown, siteId: string | null): StructuredPageState | null {
    try {
        const state = parseCanonicalStructuredPageState(value);
        if (siteId !== null && state.site.siteId !== siteId)
            return null;
        if (state.controls.some(control => !/^control-[a-f0-9]{24}$/u.test(control.controlId)
            || control.surfaceId !== null && !/^surface-[a-f0-9]{24}$/u.test(control.surfaceId)
            || !/^sha256:[a-f0-9]{64}$/u.test(control.labelHash)))
            return null;
        if (state.surfaces.some(surface => !/^surface-[a-f0-9]{24}$/u.test(surface.surfaceId) || !/^sha256:[a-f0-9]{64}$/u.test(surface.formFingerprint)))
            return null;
        if (state.actions.some(action => !/^action-[a-f0-9]{32}$/u.test(action.actionId)))
            return null;
        if (state.evidence.some(item => !/^ev:[a-f0-9]{64}$/u.test(item.ref) || item.digest !== `sha256:${item.ref.slice(3)}`))
            return null;
        return state;
    }
    catch {
        return null;
    }
}
export function isNativeEventProof(value: unknown): value is NativeEventProof { return scalar(value) && issued.has(value as object); }
// Native inner input fields are not proven by canonical outer hashes. Recompute only formulas whose source
// inputs survive in the typed state. Form fingerprints and evidence/navigation digests remain UNKNOWN.
function pageCells(state: StructuredPageState, prefix: string, cells: Map<string, string>) {
    const put = (path: string, actual: unknown, expected: string) => { if (actual === expected) cells.set(prefix + path, expected); };
    const digest = (value: unknown) => `sha256:${nativeDigest(value, 64)}`;
    const surfaceIds = state.surfaces.map((surface, index) => `surface-${nativeDigest({ fingerprint: surface.formFingerprint, index }, 64).slice(-24)}`);
    state.surfaces.forEach((surface, index) => put(`.surfaces.${index}.surfaceId`, surface.surfaceId, surfaceIds[index]!));
    const controlIds = new Set<string>();
    const positions = new Map<string | null, number>();
    state.controls.forEach((control, index) => {
        const position = positions.get(control.surfaceId) ?? 0; positions.set(control.surfaceId, position + 1);
        const formIndex = control.surfaceId === null ? -1 : state.surfaces.findIndex(surface => surface.surfaceId === control.surfaceId);
        const labelHash = digest(control.accessibleName ?? "");
        put(`.controls.${index}.labelHash`, control.labelHash, labelHash);
        if (control.surfaceId !== null && formIndex >= 0) put(`.controls.${index}.surfaceId`, control.surfaceId, surfaceIds[formIndex]!);
        if (control.surfaceId === null || formIndex >= 0) {
            const id = `control-${nativeDigest({ formIndex, controlIndex: position, kind: control.kind, role: control.semanticRole, labelHash, required: control.required }, 64).slice(-24)}`;
            put(`.controls.${index}.controlId`, control.controlId, id);
            if (control.controlId === id) controlIds.add(id);
        }
    });
    state.actions.forEach((action, index) => {
        if (!action.controlId || !controlIds.has(action.controlId)) return;
        cells.set(`${prefix}.actions.${index}.controlId`, action.controlId);
        let basis: unknown = null;
        if (action.tool === "FILL" && action.valueRef) basis = { controlId: action.controlId, tool: "FILL", valueRef: action.valueRef };
        if (action.tool === "CHECK") basis = { controlId: action.controlId, tool: "CHECK" };
        if (action.tool === "SELECT_OPTION" && action.selection) basis = { controlId: action.controlId, tool: "SELECT_OPTION", valueHash: action.selection.valueHash };
        if (action.tool === "CLICK" && action.semanticFamily === "REGISTRATION_CLIENT_STEP" && action.derivedIntent === "NON_MUTATING_CONTROL") basis = { controlId: action.controlId, step: true };
        if (action.tool === "CLICK" && action.semanticFamily.startsWith("ACTIVATE:") && action.derivedIntent === "NON_MUTATING_CONTROL") basis = { controlId: action.controlId, tool: "CLICK", intent: "READONLY_ACTIVATION" };
        if (action.tool === "CLICK" && ["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT", "LOGIN_SUBMIT", "PLACEMENT_WRITE", "UNKNOWN_MUTATION"].includes(action.derivedIntent)) basis = { controlId: action.controlId, tool: "CLICK", derivedIntent: action.derivedIntent };
        if (basis) put(`.actions.${index}.actionId`, action.actionId, `action-${nativeDigest(basis, 64).slice(-32)}`);
    });
    // parseCanonicalStructuredPageState recomputes these two outer digests from the full typed body.
    cells.set(`${prefix}.hashes.semanticStateHash`, state.hashes.semanticStateHash);
    cells.set(`${prefix}.hashes.executionStateHash`, state.hashes.executionStateHash);
    const meaningful = state.surfaces.filter(surface => surface.role !== "UNKNOWN");
    if (meaningful.length) put(".hashes.familyFingerprint", state.hashes.familyFingerprint, digest({ frameworkHints: state.page.frameworkHints, surfaces: meaningful.map(surface => ({ role: surface.role, method: surface.method, blockers: surface.blockers, commit: surface.commit.kind })), semanticRoles: state.controls.map(control => control.semanticRole).filter(role => role !== "UNKNOWN").sort() }));
}
const pageFacts = new Set(["READONLY_RESEARCH_COMPLETED", "OBSERVATION_COMPLETED", "EXISTING_ACCOUNT_REJECTED", "REGISTRATION_COMPLETED", "EMAIL_VERIFICATION_COMPLETED", "CLEAN_LOGIN_COMPLETED", "PLACEMENT_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "RECONCILIATION_COMPLETED", "WORK_STOPPED"]);
const authFacts = new Set(["REGISTRATION_COMPLETED", "CLEAN_LOGIN_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN"]);
export type NativeReplayContext = { candidates?: any[]; conveyors?: any[] };
function replaySourceRows(input: NativeReplayContext, key: keyof NativeReplayContext): any[] {
    const descriptors=sourceDataDescriptors(input);if(!descriptors||Object.keys(descriptors).some(k=>k!=="candidates"&&k!=="conveyors"))return [];
    return sourceRecords(descriptors[key]?.value ?? []);
}
export function nativeEventProofs(events: NativeEvent[], runs: Run[], mutations: any[] = [], attempts: any[] = [], credentialMetadata: any[] = [], replayContext: NativeReplayContext = {}): Map<string, NativeEventProof> {
    events = sourceEventRecords(events); runs = sourceRecords(runs); mutations = sourceRecords(mutations); attempts = sourceRecords(attempts); credentialMetadata = sourceRecords(credentialMetadata);
    replayContext = { candidates: replaySourceRows(replayContext, "candidates"), conveyors: replaySourceRows(replayContext, "conveyors") };
    const result = new Map<string, NativeEventProof>();
    const runById = new Map(runs.map(run => [run.id, run]));
    const works = new Map<string, Work>();
    const owned = (event: NativeEvent, run: Run) => event.writerId === "platform-placement-fulfillment-durable" && event.sourceLane === "VNEXT" && event.intentId === run.intentId && event.cohortId === run.cohortId && event.policyVersion === run.policyVersion;
    for (const event of events) {
        const run = runById.get(event.runId); const value = event.payload; const work = value?.work;
        if (!run || !owned(event, run) || event.eventType !== "FULFILLMENT_WORK_REQUESTED" || value?.schemaVersion !== "fulfillment-work/v1" || !scalar(work)) continue;
        const ref = `fulfillment:${nativeDigest({ intentRef: run.intentId })}`;
        if (work.fulfillmentRef !== ref || !Number.isSafeInteger(work.generation) || work.generation < 1
            || typeof work.kind !== "string" || !Object.hasOwn(factsByWork, work.kind)) continue;
        const expected = `work_${nativeDigest({ ref, kind: work.kind, generation: work.generation })}`;
        if (event.id === expected && work.ref === expected && /^sha256:[a-f0-9]{64}$/u.test(work.inputHash)) works.set(expected, { ...work, runId: run.id });
    }
    const references = fulfillmentReferenceContext(events, runs, attempts, mutations, credentialMetadata);
    const states = new Map<string, { event: NativeEvent; state: any }>();
    for (const event of events) {
        const run = runById.get(event.runId); const value = event.payload; if (!run || !owned(event, run)) continue;
        const ref = `fulfillment:${nativeDigest({ intentRef: run.intentId })}`; const state = value?.state;
        const stateEvent = event.eventType === "FULFILLMENT_STATE" && value?.schemaVersion === "placement-fulfillment-state/v1" && value.fulfillmentRef === ref;
        const accepted = event.eventType === "FULFILLMENT_ACCEPTED" && value?.schemaVersion === "placement-fulfillment-durable/v1" && value.intent?.ref === run.intentId && state?.version === 0;
        if ((!stateEvent && !accepted) || references.eventCells.get(event.id)?.get("root.state.ref")!==ref || state?.ref !== ref || state.intentRef !== run.intentId || !Number.isSafeInteger(state.version) || state.version < 0) continue;
        const expected = accepted ? `fulfillment_accepted_${nativeDigest(ref)}` : `fulfillment_state_${nativeDigest({ ref, version: state.version })}`;
        if (event.id === expected && state.receiptId === `receipt:${nativeDigest({ref,version:state.version})}`) states.set(event.id, { event, state });
    }
    const settledWork = (event: NativeEvent, run: Run): Work | null => {
        const value = event.payload; const work = works.get(value?.workRef);
        if(references.eventCells.get(event.id)?.get("root.inputHash")!==value?.inputHash||references.eventCells.get(event.id)?.get("root.outputHash")!==value?.outputHash)return null;
        if (!owned(event, run) || event.eventType !== "FULFILLMENT_WORK_SETTLED" || value?.schemaVersion !== "fulfillment-work-settlement/v1" || work?.runId !== run.id || value.generation !== work.generation || value.inputHash !== work.inputHash || !/^sha256:[a-f0-9]{64}$/u.test(value.outputHash) || value.view?.ref !== work.fulfillmentRef || event.id !== `fulfillment_settled_${nativeDigest(work.ref)}` || !factsByWork[work.kind]?.includes(value.fact?.kind)) return null;
        const operation = { REGISTER: "REGISTRATION_SUBMIT", VERIFY_EMAIL: "EMAIL_VERIFICATION_SUBMIT", CLEAN_LOGIN: "LOGIN_SUBMIT", PLACE: "PLACEMENT_WRITE" }[work.kind];
        if (["MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED"].includes(value.fact.kind) && value.fact.operation !== operation) return null;
        return work;
    };
    const followingState = (event: NativeEvent) => [...states.values()].find(item => item.event.runId === event.runId && Number.isSafeInteger(event.sequence) && item.event.sequence === event.sequence! + 1);
    const prepared = new Map<string, { runId: string; workRef: string; executionStateHash: string; event: NativeEvent; state: StructuredPageState }>();
    for (const event of events) {
        const run = runById.get(event.runId); const value = event.payload; const work = works.get(value?.workRef);
        if (!run || !owned(event, run) || !work || work.runId !== run.id || event.eventType !== "FULFILLMENT_PLANNING_PREPARED" || value?.schemaVersion !== "fulfillment-planning-prepared/v1") continue;
        const state = canonical(value.sourceState, run.siteId ?? null); if (!state || value.semanticStateHash !== state.hashes.semanticStateHash) continue;
        for (const body of [{ workRef: work.ref, semanticStateHash: state.hashes.semanticStateHash, planType: value.planType }, { workRef: work.ref, semanticStateHash: state.hashes.semanticStateHash, planType: value.planType, decisionContextHash: value.decisionContextHash }]) {
            const ref = `planning_attempt_${nativeDigest(body)}`; if (event.id === ref && value.planningAttemptRef === ref) prepared.set(ref, { runId: run.id, workRef: work.ref, executionStateHash: state.hashes.executionStateHash, event, state });
        }
    }
    // A single surviving candidate, not a clock/URL search or an opaque-ID format exception. The runtime reads
    // Date.now before a later capturedAt Date call, so a mismatch deliberately remains UNKNOWN.
    const observations = new Map<string, { event: NativeEvent; work: Work; page: StructuredPageState }>();
    const observationKey = (runId: string, workRef: string, observationId: string) => `${runId}|${workRef}|${observationId}`;
    for (const event of events) {
        const run = runById.get(event.runId);
        if (!run || !owned(event,run) || event.eventType !== "STRUCTURED_PAGE_STATE" || !Number.isSafeInteger(event.sequence)) continue;
        const page = canonical(event.payload,run.siteId??null);
        if (!page || page.stage !== "REGISTERING" || page.page.kind !== "REGISTRATION" || page.site.location.queryKeys.length !== 0
            || !Number.isSafeInteger(page.session.contextGeneration) || page.session.contextGeneration <= 0) continue;
        const at = Date.parse(page.capturedAt); if (!Number.isFinite(at)) continue;
        let url: URL;
        try { url = new URL(page.site.location.origin+page.site.location.path); } catch { continue; }
        if (url.protocol !== "https:" || url.origin !== page.site.location.origin || url.pathname !== page.site.location.path
            || url.search || url.hash || url.username || url.password) continue;
        for (const work of works.values()) {
            if (work.runId !== run.id || work.kind !== "REGISTER" || references.eventCells.get(work.ref)?.get("root.work.fulfillmentRef") !== work.fulfillmentRef) continue;
            const request = events.find(e=>e.id===work.ref&&e.runId===run.id&&e.eventType==="FULFILLMENT_WORK_REQUESTED");
            const accepted = events.find(e=>e.runId===run.id&&references.eventCells.get(e.id)?.get("root.state.ref")===work.fulfillmentRef&&e.eventType==="FULFILLMENT_ACCEPTED");
            const settled = events.find(e=>e.runId===run.id&&settledWork(e,run)?.ref===work.ref);
            if (!request || !accepted || page.site.location.origin !== accepted.payload.intent.canonicalOrigin || !Number.isSafeInteger(request.sequence)
                || request.sequence! >= event.sequence! || settled && event.sequence! >= settled.sequence!) continue;
            if (event.id !== `fulfillment_sps_${nativeDigest({workRef:work.ref,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`) continue;
            // Property order is the frozen runtime JSON.stringify recipe, not sorted nativeDigest.
            const expected = `obs_${createHash("sha256").update(JSON.stringify({workRef:work.ref,contextGeneration:page.session.contextGeneration,url:url.href,at})).digest("hex").slice(0,40)}`;
            if (page.observationId === expected) observations.set(observationKey(run.id,work.ref,expected),{event,work,page});
        }
    }
    // This is a retained final-output/preimage witness, not a receipt of the runtime's clock syscall or a
    // universal fresh creator. Keep it separate from REGISTER planning aliases: only six VERIFY copies use it.
    const verificationObservations = new Map<string, { event: NativeEvent; work: Work; page: StructuredPageState }>();
    const verificationSourceEvents = new Map<string, { event: NativeEvent; work: Work; page: StructuredPageState }>();
    for (const owner of references.mutations.values()) {
        const m=owner.row,run=runById.get(owner.binding.run.id),work=works.get(owner.settlement.work.work.ref);
        if (!run || m.operation!=="EMAIL_VERIFICATION_SUBMIT" || work?.kind!=="VERIFY_EMAIL" || work.runId!==run.id
            || references.eventCells.get(work.ref)?.get("root.work.fulfillmentRef")!==work.fulfillmentRef
            || owner.settlement.work.parent.payload.state.latestPageState?.observationId===m.observationId
            || !completeEventSource(events,run.id,owner.settlement.event.sequence!,"SPS",m.observationId)) continue;
        const source=events.filter(e=>e.runId===run.id&&e.eventType==="STRUCTURED_PAGE_STATE"&&e.payload?.observationId===m.observationId
            &&e.sequence!<owner.settlement.event.sequence!);
        if(source.length!==1)continue;const event=source[0]!,page=canonical(event.payload,run.siteId??null);
        if(!owned(event,run)||event.sequence!<=owner.settlement.work.event.sequence!||!page||page.stage!=="VERIFYING_EMAIL"||page.page.kind!=="UNKNOWN"
            ||page.site.location.origin!==owner.binding.intent.canonicalOrigin||page.site.location.queryKeys.length!==0
            ||page.hashes.executionStateHash!==m.currentEvidenceHash||page.session.contextGeneration!==m.contextGeneration
            ||!Number.isSafeInteger(page.session.contextGeneration)||page.session.contextGeneration<=0
            ||event.id!==`fulfillment_sps_${nativeDigest({workRef:work.ref,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`)continue;
        const at=Date.parse(page.capturedAt);let url:URL;try{url=new URL(page.site.location.origin+page.site.location.path);}catch{continue;}
        if(!Number.isFinite(at)||url.protocol!=="https:"||url.origin!==page.site.location.origin||url.pathname!==page.site.location.path||url.search||url.hash||url.username||url.password)continue;
        const expected=`obs_${createHash("sha256").update(JSON.stringify({workRef:work.ref,contextGeneration:page.session.contextGeneration,url:url.href,at})).digest("hex").slice(0,40)}`;
        if(page.observationId!==expected)continue;const witness={event,work,page};verificationObservations.set(m.id,witness);verificationSourceEvents.set(event.id,witness);
    }
    const priorObservation=(work:Work,run:Run):StructuredPageState|null=>{
        const request=events.find(e=>e.id===work.ref&&e.runId===run.id&&e.eventType==="FULFILLMENT_WORK_REQUESTED");
        if(!request||references.eventCells.get(work.ref)?.get("root.work.fulfillmentRef")!==work.fulfillmentRef
            ||!completeEventSource(events,run.id,request.sequence!,"STATE"))return null;
        // Select ALL matching STATE records first, then require that exact predecessor's private proof. Never
        // filter out an unreadable/foreign latest row or search for a page whose value happens to match.
        const prior=events.filter(e=>e.runId===run.id&&e.eventType==="FULFILLMENT_STATE"&&e.payload?.fulfillmentRef===work.fulfillmentRef&&e.sequence!<request.sequence!)
            .sort((a,b)=>b.sequence!-a.sequence!)[0];
        const state=prior&&states.get(prior.id),proof=prior&&result.get(prior.id),page=state?canonical(state.state.latestPageState,run.siteId??null):null;
        return page&&capabilities.get(proof!)?.get("root.state.latestPageState.observationId")===page.observationId?page:null;
    };
    const preparedObservations = new Map<string, { event: NativeEvent; work: Work; page: StructuredPageState }>();
    for (const event of [...events].sort((a,b)=>(a.sequence??0)-(b.sequence??0))) {
        const run = runById.get(event.runId); const value = event.payload; if (!run || !owned(event, run) || !scalar(value)) continue;
        const ref = `fulfillment:${nativeDigest({ intentRef: run.intentId })}`; const work = works.get(value.workRef ?? value.work?.ref);
        let valid = false; const pages = new Map<string, StructuredPageState>(); const cells = new Map<string, string>();
        const addPage = (path: string, raw: unknown) => { const page = canonical(raw, run.siteId ?? null); if (page) { pages.set(path, page); pageCells(page, path, cells); } return page; };
        const putWork = (path: string) => { if (work?.runId === run.id && value.workRef === work.ref) cells.set(path, work.ref); };
        const putAuth = (path: string, actual: unknown, credential: unknown) => { if (typeof credential !== "string" || !credential || !run.siteId) return; const expected = `fulfillment_auth_${createHash("sha256").update(`${ref}|${run.siteId}|${credential}`).digest("hex").slice(0,40)}`; if (actual === expected) cells.set(path, expected); };
        if (event.eventType === "FULFILLMENT_WORK_REQUESTED" && works.has(event.id)) { valid = true; cells.set("root.work.ref", event.id); }
        const stateOwner = states.get(event.id);
        if (stateOwner) {
            valid = true; const state = stateOwner.state;
            cells.set("root.state.receiptId", state.receiptId); addPage("root.state.latestPageState", state.latestPageState);
            const factOwner = events.find(item => item.runId === run.id && item.sequence === event.sequence! - 1 && settledWork(item, run) && authFacts.has(item.payload.fact.kind) && item.payload.fact.credentialRef === state.credentialRef && item.payload.fact.authStateRef === state.authStateRef);
            const priorCopy = [...states.values()].some(item => item.event.runId === run.id && item.event.sequence! < event.sequence! && item.state.credentialRef === state.credentialRef && item.state.authStateRef === state.authStateRef);
            if (factOwner || priorCopy) putAuth("root.state.authStateRef", state.authStateRef, state.credentialRef);
            const settled=events.find(e=>e.runId===run.id&&e.sequence===event.sequence!-1&&settledWork(e,run));
            const settledOwner=settled&&settledWork(settled,run),fact=settled?.payload.fact,page=canonical(state.latestPageState,run.siteId??null);
            if(settledOwner&&page&&fact?.kind==="MUTATION_DISPATCH_UNCERTAIN"&&fact.operation==="EMAIL_VERIFICATION_SUBMIT"
                &&capabilities.get(result.get(settled!.id)!)?.get("root.fact.pageState.observationId")===page.observationId
                &&stable(page)===stable(fact.pageState))cells.set("root.state.latestPageState.observationId",page.observationId);
            if(settledOwner?.kind==="RECONCILE"&&page&&fact?.kind==="RECONCILIATION_COMPLETED"&&fact.operation==="EMAIL_VERIFICATION_SUBMIT"&&fact.outcome==="INDETERMINATE"){
                const prior=priorObservation(settledOwner,run);
                if(prior&&stable(page)===stable(prior))cells.set("root.state.latestPageState.observationId",prior.observationId);
            }
        }
        if (work?.runId === run.id) {
            if (event.eventType === "FULFILLMENT_WORK_CLAIMED" && value.schemaVersion === "fulfillment-work-claim/v1" && value.generation === work.generation) valid = event.id === `fulfillment_claim_${nativeDigest({ workRef: work.ref, attempt: value.claimAttempt })}`;
            if (event.eventType === "FULFILLMENT_WORK_CLAIM_RENEWED" && value.schemaVersion === "fulfillment-work-claim/v1" && value.generation === work.generation) {
                for (const [attemptRef, owner] of prepared) if (owner.runId === run.id && owner.workRef === work.ref) for (const checkpoint of ["PREPARED", "PLAN", "STOP", "PUBLIC_VERIFICATION", "CAPTCHA", "REGISTRATION_RESOURCE"]) valid ||= event.id === `fulfillment_claim_renewal_${nativeDigest({workRef:work.ref,planningAttemptRef:attemptRef,checkpoint,claimAttempt:value.claimAttempt,leaseGeneration:value.leaseGeneration??0})}`;
                if (work.kind === "REGISTER") valid ||= event.id === `fulfillment_claim_renewal_${nativeDigest({workRef:work.ref,planningAttemptRef:`registration-resources:${work.ref}:${value.claimAttempt}:${value.leaseGeneration??0}`,checkpoint:"REGISTRATION_RESOURCE",claimAttempt:value.claimAttempt,leaseGeneration:value.leaseGeneration??0})}`;
            }
            if (["FULFILLMENT_WORK_CLAIMED", "FULFILLMENT_WORK_CLAIM_RENEWED"].includes(event.eventType) && valid) putWork("root.workRef");
            if (settledWork(event, run)) {
                valid = true; putWork("root.workRef"); const fact = value.fact; const nextState = followingState(event)?.state;
                if (pageFacts.has(fact.kind)) addPage("root.fact.pageState", fact.pageState);
                if (nextState && value.view.receiptId === nextState.receiptId) cells.set("root.view.receiptId", nextState.receiptId);
                if (nextState && authFacts.has(fact.kind) && fact.credentialRef === nextState.credentialRef && fact.authStateRef === nextState.authStateRef) putAuth("root.fact.authStateRef", fact.authStateRef, nextState.credentialRef);
                if(work.kind==="VERIFY_EMAIL"&&fact.kind==="MUTATION_DISPATCH_UNCERTAIN"&&fact.operation==="EMAIL_VERIFICATION_SUBMIT"){
                    const source=verificationObservations.get(fact.mutationIntentRef);
                    if(source?.work.ref===work.ref&&stable(fact.pageState)===stable(source.page))cells.set("root.fact.pageState.observationId",source.page.observationId);
                }
                if(work.kind==="RECONCILE"&&fact.kind==="RECONCILIATION_COMPLETED"&&fact.operation==="EMAIL_VERIFICATION_SUBMIT"&&fact.outcome==="INDETERMINATE"){
                    const prior=priorObservation(work,run);
                    if(prior&&stable(fact.pageState)===stable(prior))cells.set("root.fact.pageState.observationId",prior.observationId);
                }
            }
            if (event.eventType === "FULFILLMENT_PLANNING_PREPARED" && prepared.has(event.id)) {
                valid = true; putWork("root.workRef"); const page=addPage("root.sourceState", value.sourceState);
                if (page && references.eventCells.get(event.id)?.get("root.fulfillmentRef") === ref)
                    cells.set("root.semanticStateHash", page.hashes.semanticStateHash);
                const source=page?observations.get(observationKey(run.id,work.ref,page.observationId)):undefined;
                if (source && references.eventCells.get(event.id)?.get("root.fulfillmentRef")===ref
                    && stable(page)===stable(source.page)) { cells.set("root.sourceState.observationId",source.page.observationId); preparedObservations.set(event.id,source); }
            }
            if (event.eventType === "ADAPTER_RESEARCH_PLAN" && value.schemaVersion === "adapter-research-plan/v1" && prepared.get(value.planningAttemptRef)?.workRef === work.ref) {
                const page=canonical(value.sourceState,run.siteId??null); valid = event.id === `planning_plan_${nativeDigest(value.planningAttemptRef)}` && page?.hashes.executionStateHash === prepared.get(value.planningAttemptRef)?.executionStateHash;
                if (valid) {
                    putWork("root.workRef"); addPage("root.sourceState", value.sourceState);
                    const original = prepared.get(value.planningAttemptRef)!;
                    const sourceOwned = Boolean(page && original.event.sequence! < event.sequence!
                        && stable(page) === stable(original.state) && references.eventCells.get(event.id)?.get("root.fulfillmentRef") === ref);
                    if (sourceOwned && page) {
                        try {
                            const typed = validateTypedExecutionPlan(value.planned.plan,page);
                            cells.set("root.planned.plan.basedOn.executionStateHash",page.hashes.executionStateHash);
                            cells.set("root.planned.plan.basedOn.semanticStateHash",page.hashes.semanticStateHash);
                            const first = typed.nodes[0]; const precondition = first && "preconditions" in first ? first.preconditions[0] : null;
                            if (first?.kind === "BROWSER_ACTION" && precondition?.kind === "SOURCE_STATE_MATCH"
                                && precondition.executionStateHash === page.hashes.executionStateHash && precondition.semanticStateHash === page.hashes.semanticStateHash) {
                                cells.set("root.planned.plan.nodes.0.preconditions.0.executionStateHash",page.hashes.executionStateHash);
                                cells.set("root.planned.plan.nodes.0.preconditions.0.semanticStateHash",page.hashes.semanticStateHash);
                            }
                            // Reconstruct only this particular server-side registration replay. Current canary
                            // eligibility is not historical hash provenance, and no model/opaque plan receives it.
                            if (work.kind === "REGISTER" && typed.planType === "REGISTRATION" && value.planned.source === "DETERMINISTIC") {
                                const owners = attempts.filter(a => a.platformRunId === run.id && a.id === run.intentId && a.siteId === run.siteId && a.conveyorId === run.cohortId);
                                if (owners.length === 1) {
                                    const attempt = owners[0], detail = attempt.blockerDetail;
                                    const conveyors = (replayContext.conveyors ?? []).filter(c => c.id === attempt.conveyorId && c.targetLinkId === run.entityId);
                                    const fence = conveyors.length === 1 ? conveyors[0].policy?.routeFence : null;
                                    const drafts = (replayContext.candidates ?? []).filter(c => c.id === detail?.candidateId);
                                    const draft = drafts.length === 1 ? drafts[0] : null;
                                    const contract = draft ? parseVNextAdapterCandidateDraft(draft.contract) : null;
                                    if (attempt.route === "UNKNOWN" && detail?.routeReason === "VNEXT_CANDIDATE_READY" && contract
                                        && draft.siteId === run.siteId && contract.exactDomain === attempt.domain && contract.exactDomain === page.site.canonicalHost
                                        && draft.candidateRef === detail.candidateRef && contract.candidateRef === detail.candidateRef && contract.candidateHash === detail.candidateHash
                                        && fence?.candidateId === draft.id && fence.candidateRef === contract.candidateRef && fence.candidateHash === contract.candidateHash) {
                                        const generated = planVNextCandidateSemanticReplay({exactDomain:contract.exactDomain,candidateRef:contract.candidateRef,candidateHash:contract.candidateHash,
                                            planningMode:contract.planningMode,accountRoute:contract.accountRoute,executor:contract.executor,entrypoints:contract.entrypoints,routes:contract.routes},original.state,"REGISTRATION");
                                        if (stable(generated.plan) === stable(typed) && stable(generated.metrics) === stable(value.planned.metrics)) {
                                            cells.set("root.planned.plan.planId",generated.plan.planId);
                                            // This postcondition comes from the exact replay constructor, never
                                            // from an arbitrary model plan or a matching typed field alone.
                                            generated.plan.nodes.forEach((node,index) => {
                                                if (node.kind === "BROWSER_ACTION" && node.postcondition.kind === "MATERIAL_SEMANTIC_CHANGE"
                                                    && node.postcondition.previousSemanticStateHash === page.hashes.semanticStateHash)
                                                    cells.set(`root.planned.plan.nodes.${index}.postcondition.previousSemanticStateHash`,page.hashes.semanticStateHash);
                                            });
                                        }
                                    }
                                }
                            }
                        } catch { /* One exact producer/input mismatch remains UNKNOWN; no alternate source search. */ }
                    }
                    const source=preparedObservations.get(value.planningAttemptRef); const based=value.planned?.plan?.basedOn;
                    if (source && source.work.ref===work.ref && references.eventCells.get(event.id)?.get("root.fulfillmentRef")===ref
                        && stable(page)===stable(source.page) && based?.observationId===source.page.observationId
                        && based.executionStateHash===source.page.hashes.executionStateHash && based.semanticStateHash===source.page.hashes.semanticStateHash) {
                        cells.set("root.sourceState.observationId",source.page.observationId); cells.set("root.planned.plan.basedOn.observationId",source.page.observationId);
                    }
                }
            }
        }
        if (event.eventType === "STRUCTURED_PAGE_STATE") {
            const page = addPage("root", value);
            const verification=verificationSourceEvents.get(event.id);
            if(page&&verification&&stable(page)===stable(verification.page))cells.set("root.observationId",verification.page.observationId);
            if (page) for (const candidate of works.values()) if (candidate.runId === run.id) {
                valid ||= event.id === `fulfillment_sps_${nativeDigest({workRef:candidate.ref,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash})}`;
                const source=observations.get(observationKey(run.id,candidate.ref,page.observationId));
                if (source?.event.id===event.id && stable(page)===stable(source.page)) cells.set("root.observationId",source.page.observationId);
            }
        }
        if (valid) { const proof = Object.freeze({rowId:event.id,payload:value,canonical:pages,workRef:work?.ref??null,fulfillmentRef:ref,siteId:run.siteId??null,credentialRef:null}); issued.add(proof); capabilities.set(proof,cells); result.set(event.id,proof); }
    }

    for (const [rowId, cells] of references.eventCells) {
        let proof = result.get(rowId);
        if (!proof) {
            const event = events.find(item => item.id === rowId)!;
            const run = runById.get(event.runId)!;
            proof = Object.freeze({ rowId, payload: event.payload, canonical: new Map<string, StructuredPageState>(), workRef: null,
                fulfillmentRef: `fulfillment:${nativeDigest({intentRef:run.intentId})}`, siteId: run.siteId ?? null, credentialRef: null });
            issued.add(proof); result.set(rowId, proof);
        }
        const merged = new Map(capabilities.get(proof));
        for (const [path, value] of cells) merged.set(path, value);
        capabilities.set(proof, merged);
    }
    return result;
}

/** The async compiler owns this complete snapshot before its first await. No caller map, proof, precomputed
 * context or compiler callback is accepted. Visible diagnostics never grant additional leaf authority. */
export async function nativeEventProofsWithCandidateCells(events: NativeEvent[], runs: Run[], mutations: any[] = [], attempts: any[] = [], credentialMetadata: any[] = [], replayContext: NativeReplayContext = {}): Promise<Map<string,NativeEventProof>> {
    let snapshot: {events:NativeEvent[];runs:Run[];mutations:any[];attempts:any[];credentialMetadata:any[];replayContext:NativeReplayContext};
    try { const capturedEvents=sourceEventRecords(events),rest=sourceRecordSnapshot({runs:sourceRecords(runs),mutations:sourceRecords(mutations),attempts:sourceRecords(attempts),credentialMetadata:sourceRecords(credentialMetadata),replayContext:{candidates:replaySourceRows(replayContext,"candidates"),conveyors:replaySourceRows(replayContext,"conveyors")}}); if(!rest)return new Map(); snapshot={events:capturedEvents,...rest}; }
    catch { return new Map(); }
    const proofs = nativeEventProofs(snapshot.events,snapshot.runs,snapshot.mutations,snapshot.attempts,snapshot.credentialMetadata,snapshot.replayContext);
    const references = fulfillmentReferenceContext(snapshot.events,snapshot.runs,snapshot.attempts,snapshot.mutations,snapshot.credentialMetadata);
    for (const owner of references.candidateOwners.values()) {
        const value = owner.event.payload, fact = owner.settlement.event.payload.fact, state = owner.state;
        const first = owner.records[0]!; const source = first.payload.sourceState;
        const sourceCells = capabilities.get(proofs.get(first.id)!);
        if (!sourceCells || sourceCells.get("root.planned.plan.basedOn.executionStateHash") !== source.hashes.executionStateHash
            || sourceCells.get("root.planned.plan.nodes.0.preconditions.0.executionStateHash") !== source.hashes.executionStateHash) continue;
        const generatedPlanId = sourceCells.get("root.planned.plan.planId") === first.payload.planned.plan.planId ? first.payload.planned.plan.planId as string : null;
        try {
            const finalState = "pageState" in fact ? parseCanonicalStructuredPageState(fact.pageState) : state.latestPageState;
            const expected = await compileAdapterResearchCandidate({fulfillmentRef:owner.binding.ref,domain:owner.binding.intent.domain,generatedAt:value.generatedAt,
                plans:owner.records.map((record,index)=>({planned:record.payload.planned,sourceState:record.payload.sourceState,
                    ...((owner.records[index+1]?.payload.sourceState??(index===owner.records.length-1?finalState:null))
                        ?{resultState:owner.records[index+1]?.payload.sourceState??finalState!}:{})})),
                accountProven:["ACCOUNT_PROVEN","ACCOUNT_NOT_REQUIRED"].includes(state.accountState),placementPersisted:["PERSISTED","VERIFIED_PUBLIC"].includes(state.placementState),
                verifiedPublic:fact.kind==="PUBLIC_VERIFICATION_COMPLETED"?fact.verificationEvidence:null,
                replayValidated:fact.kind==="PUBLIC_VERIFICATION_COMPLETED"&&fact.adapter?.state==="CERTIFIED_EXACT",
                repairCount:owner.records.some(record=>record.payload.planned.metrics.schemaRepairs>0)?1:0});
            if (stable(expected) !== stable(value)) continue;
            const executionHash = source.hashes.executionStateHash;
            const proof = Object.freeze({rowId:owner.event.id,payload:value,canonical:new Map<string,StructuredPageState>(),workRef:null,
                fulfillmentRef:owner.binding.ref,siteId:owner.binding.run.siteId??null,credentialRef:null});
            const cells = new Map<string,string>(capabilities.get(proofs.get(owner.event.id)!));
            cells.set("root.route.0.plan.basedOn.executionStateHash",executionHash); cells.set("root.route.0.plan.nodes.0.preconditions.0.executionStateHash",executionHash);
            const semanticHash = source.hashes.semanticStateHash;
            if (sourceCells.get("root.planned.plan.basedOn.semanticStateHash") === semanticHash
                && sourceCells.get("root.planned.plan.nodes.0.preconditions.0.semanticStateHash") === semanticHash) {
                cells.set("root.route.0.sourceSemanticStateHash",semanticHash);
                cells.set("root.route.0.plan.basedOn.semanticStateHash",semanticHash);
                cells.set("root.route.0.plan.nodes.0.preconditions.0.semanticStateHash",semanticHash);
                first.payload.planned.plan.nodes.forEach((node:any,index:number) => {
                    if (node.kind === "BROWSER_ACTION" && node.postcondition.kind === "MATERIAL_SEMANTIC_CHANGE"
                        && sourceCells.get(`root.planned.plan.nodes.${index}.postcondition.previousSemanticStateHash`) === semanticHash)
                        cells.set(`root.route.0.plan.nodes.${index}.postcondition.previousSemanticStateHash`,semanticHash);
                });
            }
            if (generatedPlanId !== null) cells.set("root.route.0.plan.planId", generatedPlanId);
            issued.add(proof);capabilities.set(proof,cells);proofs.set(owner.event.id,proof);
        } catch { /* Unsupported compiler/source branch receives no candidate leaf capabilities. */ }
    }
    return proofs;
}
