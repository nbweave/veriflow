import { createHash } from "node:crypto";
import { types } from "node:util";
// Capture the actual read-only intrinsic. It establishes readability only, never source ownership.
const isProxy = types.isProxy;
import { parseCanonicalStructuredPageState, validateTypedExecutionPlan } from "../../../../packages/shared/dist/index.js";
import type { NativeEvent } from "./native-event-provenance.ts";

// Exact frozen source recipes, not an identifier-format allowlist. This test-only proof covers the thirteen
// observed fulfillment-reference carriers and the two exact native descriptor paths; arbitrary copies,
// credential bodies and all other paths stay UNKNOWN.
export const NATIVE_FACTS_BY_WORK: Readonly<Record<string, readonly string[]>> = Object.freeze({
  OBSERVE_CURRENT_STATE: Object.freeze(["OBSERVATION_COMPLETED", "READONLY_RESEARCH_COMPLETED", "WORK_STOPPED"]),
  CLEAN_LOGIN: Object.freeze(["CLEAN_LOGIN_COMPLETED", "EXISTING_ACCOUNT_REJECTED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"]),
  REGISTER: Object.freeze(["REGISTRATION_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"]),
  VERIFY_EMAIL: Object.freeze(["EMAIL_VERIFICATION_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"]),
  PLACE: Object.freeze(["PLACEMENT_COMPLETED", "MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED", "WORK_STOPPED"]),
  VERIFY_PUBLIC: Object.freeze(["PUBLIC_VERIFICATION_COMPLETED", "PUBLIC_VERIFICATION_TRANSIENT", "WORK_STOPPED"]),
  RECONCILE: Object.freeze(["RECONCILIATION_COMPLETED", "PUBLIC_VERIFICATION_COMPLETED", "WORK_STOPPED"]),
});
function stable(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`;
  return JSON.stringify(value);
}
const digest = (value: any, length = 48) => createHash("sha256").update(stable(value)).digest("hex").slice(0, length);
const contentHash = (value: any) => `sha256:${digest(value, 64)}`;
const textHash = (value: string) => createHash("sha256").update(value).digest("hex");
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const object = (value: any) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A detached own-data descriptor view. Reject opaque/revoked wrappers before ANY reflection. This is a
 * readability primitive, not a proof or ownership token; each consumer still validates complete native sources. */
export function sourceDataDescriptors(input: unknown, array = false): Record<string, PropertyDescriptor> | null {
  try {
    if (!input || typeof input !== "object" || isProxy(input)) return null;
    const prototype=Object.getPrototypeOf(input);
    if(array ? !Array.isArray(input)||prototype!==Array.prototype : Array.isArray(input)||prototype!==Object.prototype&&prototype!==null)return null;
    const descriptors:Record<string,PropertyDescriptor>=Object.getOwnPropertyDescriptors(input),keys=Reflect.ownKeys(input);
    if(keys.some(key=>typeof key!=="string")||Object.values(descriptors).some(d=>!Object.hasOwn(d,"value")))return null;
    if(array){
      if(keys.some(key=>key!=="length"&&(!/^(0|[1-9][0-9]*)$/u.test(String(key))||Number(key)>=descriptors.length!.value))
        ||keys.length!==descriptors.length!.value+1)return null;
    }else if(Object.values(descriptors).some(d=>!d.enumerable))return null;
    return descriptors;
  }catch{return null;}
}
/** Own-data snapshots reject callbacks, malformed values and opaque nested inputs. One unreadable source row
 * is isolated without hiding a separate readable sibling. No Proxy trap or field getter is invoked. */
export function sourceRecordSnapshot<T>(input: T): T | null {
  const active = new WeakSet<object>(), checked = new WeakSet<object>();
  const data = (value: any): boolean => {
    if(typeof value==="number")return Number.isFinite(value);
    if(value===null||["undefined","string","boolean"].includes(typeof value))return true;
    if(typeof value!=="object"||isProxy(value)||active.has(value))return false;
    if(checked.has(value))return true;
    if(Object.getPrototypeOf(value)===Date.prototype)
      return Reflect.ownKeys(value).length===0&&Number.isFinite(Date.prototype.getTime.call(value));
    const descriptors=sourceDataDescriptors(value,Array.isArray(value));if(!descriptors)return false;
    active.add(value);
    for(const descriptor of Object.values(descriptors))if(!data(descriptor.value))return false;
    active.delete(value);checked.add(value);return true;
  };
  try{return data(input)?structuredClone(input):null;}catch{return null;}
}
export function sourceRecords<T>(input: T[]): T[] {
  const descriptors=sourceDataDescriptors(input,true);if(!descriptors)return [];
  const values=Object.keys(descriptors).filter(key=>key!=="length").map(key=>descriptors[key]!.value as T);
  return values.flatMap(value=>{const copy=sourceRecordSnapshot(value);return copy===null?[]:[copy];});
}
function sourceOwnEnvelope(input:any):Record<string,PropertyDescriptor>|null{
  try{return input&&typeof input==="object"&&!isProxy(input)&&!Array.isArray(input)&&[Object.prototype,null].includes(Object.getPrototypeOf(input))?Object.getOwnPropertyDescriptors(input):null;}catch{return null;}
}
type EventRefusal = Readonly<{runId:string|null;sequence:number|null;kind:"PLAN"|"STATE"|"SPS"|"UNKNOWN";observationId?:string|null}>;
const eventRefusals=new WeakMap<object,readonly EventRefusal[]>();
/** Preserve negative original-event evidence across every recapture. A readable header grants nothing: an
 * unreadable relevant payload is a tombstone, while unknown header scope conservatively blocks affected owners. */
export function sourceEventRecords<T extends NativeEvent>(input:T[]):T[]{
  const descriptors=sourceDataDescriptors(input,true),output:T[]=[],negative:EventRefusal[]=[...(eventRefusals.get(input)??[])];
  if(!descriptors){eventRefusals.set(output,[{runId:null,sequence:null,kind:"UNKNOWN"}]);return output;}
  for(const key of Object.keys(descriptors).filter(k=>k!=="length")){
    const raw=descriptors[key]!.value,copy=sourceRecordSnapshot(raw);
    const header=sourceOwnEnvelope(raw);
    const primitive=(name:string)=>{const d=header?.[name];return d&&Object.hasOwn(d,"value")?d.value:undefined;};
    const run=primitive("runId"),sequence=primitive("sequence"),kind=primitive("eventType"),id=primitive("id");
    const runId=typeof run==="string"&&run?run:null,seq=Number.isSafeInteger(sequence)&&sequence>=1?sequence:null;
    const fullHeader=runId!==null&&seq!==null&&typeof id==="string"&&Boolean(id)&&typeof kind==="string";
    let observationId:string|null=null;
    if(kind==="STRUCTURED_PAGE_STATE"){
      const payloadHeader=sourceOwnEnvelope(primitive("payload")),observation=payloadHeader?.observationId;
      if(observation&&Object.hasOwn(observation,"value")&&typeof observation.value==="string"&&observation.value)observationId=observation.value;
    }
    if((copy===null||!fullHeader)&&(kind==="ADAPTER_RESEARCH_PLAN"||kind==="FULFILLMENT_STATE"||kind==="STRUCTURED_PAGE_STATE"||typeof kind!=="string"))negative.push({runId,sequence:seq,kind:kind==="ADAPTER_RESEARCH_PLAN"?"PLAN":kind==="FULFILLMENT_STATE"?"STATE":kind==="STRUCTURED_PAGE_STATE"?"SPS":"UNKNOWN",...kind==="STRUCTURED_PAGE_STATE"?{observationId}:{}});
    if(copy!==null&&copy&&typeof copy==="object"&&!Array.isArray(copy)){output.push(copy);continue;}
    if(fullHeader){
      const body:any={id,runId,eventType:kind,sequence:seq,payload:{schemaVersion:"unreadable-source/v1",...kind==="STRUCTURED_PAGE_STATE"&&observationId!==null?{observationId}:{}}};
      for(const field of ["writerId","sourceLane","intentId","cohortId","policyVersion"]){const value=primitive(field);if(typeof value==="string"||value===null)body[field]=value;}
      output.push(body as T);
    }
  }
  eventRefusals.set(output,Object.freeze(negative.map(v=>Object.freeze({...v}))));return output;
}
export function completeEventSource(events:NativeEvent[],runId:string,sequence:number,kind:"PLAN"|"STATE"|"SPS",observationId?:string){
  return !(eventRefusals.get(events)??[]).some(v=>(v.kind===kind||v.kind==="UNKNOWN")&&(v.runId===null||v.runId===runId)&&(v.sequence===null||v.sequence<sequence)
    &&(kind!=="SPS"||v.kind==="UNKNOWN"||v.observationId===null||v.observationId===observationId));
}
type Run = { id: string; intentId: string; siteId?: string | null; cohortId?: string | null; policyVersion?: string | null; sourceLane?: string | null; entityId?: string | null; adapterVersionId?: string | null };
type Binding = { run: Run; attempt: any; ref: string; accepted: NativeEvent; intent: any };
type Work = { event: NativeEvent; work: any; binding: Binding; parent: NativeEvent };
type Settlement = { event: NativeEvent; work: Work; stateEvent: NativeEvent };
export type FulfillmentReferenceContext = {
  eventCells: Map<string, ReadonlyMap<string, string>>;
  mutations: Map<string, { row: any; binding: Binding; settlement: Settlement }>;
  registrationCredentials: Map<string, { row: any; binding: Binding; mutationId: string }>;
  candidateOwners: Map<string, { event: NativeEvent; binding: Binding; settlement: Settlement; state: any; records: NativeEvent[] }>;
};
function buildReferenceContext(events: NativeEvent[], runs: Run[], attempts: any[], mutations: any[], credentials: any[]): FulfillmentReferenceContext {
  const result: FulfillmentReferenceContext = { eventCells: new Map(), mutations: new Map(), registrationCredentials: new Map(), candidateOwners: new Map() };
  const ordered = events.filter(e => text(e?.id) && text(e.runId) && Number.isSafeInteger(e.sequence) && e.sequence! >= 1).sort((a, b) => a.runId.localeCompare(b.runId) || a.sequence! - b.sequence!);
  const owned = (e: NativeEvent, r: Run) => e.runId === r.id && e.writerId === "platform-placement-fulfillment-durable" && e.sourceLane === "VNEXT" && e.intentId === r.intentId && e.cohortId === r.cohortId && e.policyVersion === r.policyVersion;
  const cells = new Map<string, Map<string, string>>();
  const putCell = (event: NativeEvent, path: string, value: string) => {
    let map = cells.get(event.id); if (!map) { map = new Map(); cells.set(event.id, map); } map.set(path, value);
  };
  const put = (event: NativeEvent, path: string, binding: Binding, actual: any) => {
    if (actual === binding.ref) putCell(event, path, binding.ref);
  };
  for (const run of runs) {
    if(Object.hasOwn(run,"adapterVersionId")&&run.adapterVersionId!==null&&typeof run.adapterVersionId!=="string")continue;
    if (![run.id, run.intentId, run.siteId, run.cohortId, run.policyVersion, run.entityId].every(text) || run.sourceLane !== "VNEXT") continue;
    const owners = attempts.filter(a => a && a.platformRunId === run.id && a.id === run.intentId && a.siteId === run.siteId && a.conveyorId === run.cohortId && a.targetLinkId === run.entityId && text(a.domain));
    if (owners.length !== 1) continue;
    const attempt = owners[0]; const ref = `fulfillment:${digest({ intentRef: run.intentId })}`;
    const native = ordered.filter(e => owned(e, run));
    const anchors = native.filter(e => {
      const v = e.payload; const s = v?.state; const i = v?.intent;
      return e.eventType === "FULFILLMENT_ACCEPTED" && e.id === `fulfillment_accepted_${digest(ref)}` && v?.schemaVersion === "placement-fulfillment-durable/v1"
        && i?.ref === run.intentId && i.siteId === run.siteId && i.cohortId === run.cohortId && i.targetLink?.id === run.entityId
        && i.domain === attempt.domain.trim().toLowerCase() && i.canonicalOrigin === `https://${i.domain}` && i.policyVersion === run.policyVersion
        && stable(s)===stable(initialSourceState(ref,run.intentId));
    });
    if (anchors.length !== 1) continue;
    const accepted = anchors[0]!; const binding: Binding = { run, attempt, ref, accepted, intent: accepted.payload.intent };
    const stateOwners = new Map<string, NativeEvent>([[accepted.id, accepted]]);
    const works = new Map<string, Work>(); const settlements = new Map<string, Settlement>();
    const latestState = (sequence:number) => {
      if(!completeEventSource(events,run.id,sequence,"STATE"))return undefined;
      // The real query selects the latest matching STATE, not the latest state this verifier happened to accept.
      const latest=ordered.filter(e=>e.runId===run.id&&e.eventType==="FULFILLMENT_STATE"&&e.payload?.fulfillmentRef===ref&&e.sequence!<sequence).sort((a,b)=>b.sequence!-a.sequence!)[0];
      return latest?stateOwners.get(latest.id)===latest?latest:undefined:accepted;
    };
    const validCredentialRow = (row: any) => row && text(row.id) && row.writerId === "platform-fulfillment-registration-resource" && row.sourceLane === "VNEXT"
      && row.runId === run.id && row.siteId === run.siteId && row.cohortId === run.cohortId && row.policyVersion === run.policyVersion && row.intentId === ref
      && ["submitted", "confirmed"].includes(row.status);
    const pageForMutation = (m: any, work: Work, before: number) => native.find(e => {
      if (e.sequence! <= work.event.sequence! || e.sequence! >= before || e.eventType !== "STRUCTURED_PAGE_STATE") return false;
      const p = e.payload;
      try {
        parseCanonicalStructuredPageState(p);
        return p.site.siteId === run.siteId && p.site.location.origin === binding.intent.canonicalOrigin && p.observationId === m.observationId
          && p.hashes.executionStateHash === m.currentEvidenceHash && p.session.contextGeneration === m.contextGeneration
          && e.id === `fulfillment_sps_${digest({ workRef: work.work.ref, observationId: p.observationId, executionStateHash: p.hashes.executionStateHash })}`;
      } catch { return false; }
    });
    const mutationFor = (m: any, work: Work, before: number) => {
      if (!m || !text(m.id) || !["REGISTRATION_SUBMIT", "EMAIL_VERIFICATION_SUBMIT"].includes(m.operation)) return false;
      const expectedKind = m.operation === "REGISTRATION_SUBMIT" ? "REGISTER" : "VERIFY_EMAIL";
      return work.work.kind === expectedKind && m.writerId === "platform-mutation-admission" && m.sourceLane === "VNEXT" && m.policyVersion === "autonomous-vnext"
        && m.runId === run.id && m.conveyorAttemptId === attempt.id && m.siteId === run.siteId && m.cohortId === run.cohortId && m.fulfillmentRef === ref
        && m.logicalMutationOrdinal === 1 && m.targetLinkId === null && m.targetRef === null
        && m.idempotencyKey === `mutation:${textHash(`${ref}:${m.operation}:1`)}` && Boolean(pageForMutation(m, work, before));
    };
    put(accepted, "root.state.ref", binding, accepted.payload.state.ref);
    for (const event of native) {
      if (event.sequence! <= accepted.sequence!) continue;
      const v = event.payload; if (!object(v)) continue;
      if (event.eventType === "FULFILLMENT_WORK_REQUESTED" && v.schemaVersion === "fulfillment-work/v1") {
        const w = v.work; const parent = latestState(event.sequence!); if (!object(w) || !parent) continue;
        const s = parent.payload.state;
        if (typeof w.kind !== "string" || !Object.hasOwn(NATIVE_FACTS_BY_WORK, w.kind) || !Number.isSafeInteger(w.generation) || w.generation !== s.version + 1
          || w.fulfillmentRef !== ref || w.policyVersion !== binding.intent.policyVersion || w.state !== "QUEUED" || w.deliveryAttempts !== 0
          || w.ref !== `work_${digest({ ref, kind: w.kind, generation: w.generation })}` || event.id !== w.ref) continue;
        // Match frozen parseWork optional-field validation before granting any descriptor/copy authority.
        if (w.notBefore !== undefined && (typeof w.notBefore !== "string" || !Number.isFinite(Date.parse(w.notBefore)))) continue;
        if (w.executionFence !== undefined) {
          const fence = object(w.executionFence) ? w.executionFence : {};
          if (Object.keys(fence).sort().join(",") !== "noFollowup,requiredReleaseSha" || fence.noFollowup !== true
            || typeof fence.requiredReleaseSha !== "string" || !/^[a-f0-9]{40}$/u.test(fence.requiredReleaseSha)) continue;
        }
        const input = { fulfillmentRef: ref, eventVersion: s.version, kind: w.kind, policyVersion: w.policyVersion, stateReceiptId: s.receiptId,
          ...(w.notBefore ? { notBefore: w.notBefore } : {}), ...(w.executionFence ? { executionFence: w.executionFence } : {}) };
        if (w.inputHash !== contentHash(input)) continue;
        works.set(w.ref, { event, work: w, binding, parent }); put(event, "root.work.fulfillmentRef", binding, w.fulfillmentRef);
        // This exact full descriptor equation was just verified against the owning native predecessor.
        putCell(event, "root.work.inputHash", w.inputHash);
      }
      const work = works.get(v.workRef);
      if (event.eventType !== "FULFILLMENT_WORK_SETTLED" || v.schemaVersion !== "fulfillment-work-settlement/v1" || !work
        || v.generation !== work.work.generation || v.inputHash !== work.work.inputHash || event.id !== `fulfillment_settled_${digest(work.work.ref)}`
        || !NATIVE_FACTS_BY_WORK[work.work.kind]!.includes(v.fact?.kind) || v.outputHash !== contentHash(v.fact)) continue;
      const canonical=canonicalSourceFact(v.fact,work.work.kind);
      if(!canonical||stable(canonical)!==stable(v.fact)||!completeEventSource(events,run.id,event.sequence!,"STATE")||latestState(event.sequence!)?.id!==work.parent.id)continue;
      if(v.recoveredDispatchFact!==undefined||native.some(e=>e.sequence!>work.event.sequence!&&e.sequence!<event.sequence!&&["FULFILLMENT_MUTATION_CRASH_RECOVERY","FULFILLMENT_SUBMITTED_LOGIN_MAIL_RECOVERY"].includes(e.eventType)))continue;
      if(canonical.kind==="EMAIL_VERIFICATION_COMPLETED"&&(!mutationFor(mutations.find(m=>m.id===canonical.mutationIntentRef),work,event.sequence!)||!completeEmailSource(canonical,work,binding,event.sequence!,events,native,mutations)))continue;
      const operation = ({ REGISTER: "REGISTRATION_SUBMIT", VERIFY_EMAIL: "EMAIL_VERIFICATION_SUBMIT", CLEAN_LOGIN: "LOGIN_SUBMIT", PLACE: "PLACEMENT_WRITE" } as Record<string, string>)[work.work.kind];
      if (["MUTATION_DISPATCH_UNCERTAIN", "MUTATION_DISPATCH_NOT_STARTED"].includes(v.fact.kind) && v.fact.operation !== operation) continue;
      const next = native.find(e => e.sequence === event.sequence! + 1 && e.eventType === "FULFILLMENT_STATE");
      const s = next?.payload?.state;
      if (!next || next.payload.schemaVersion !== "placement-fulfillment-state/v1" || next.payload.fulfillmentRef !== ref || s?.ref !== ref || s.intentRef !== run.intentId
        || s.version !== work.work.generation || next.id !== `fulfillment_state_${digest({ ref, version: s.version })}` || s.receiptId !== `receipt:${digest({ ref, version: s.version })}`) continue;
      let expectedState:any;
      try{expectedState=nextSourceState(work.parent.payload.state,canonical,work.work);}catch{continue;}
      if(!expectedState||stable(expectedState)!==stable(s))continue;
      const expectedView = s.result ? { state: "SETTLED", ref, receiptId: s.receiptId, spentUsd: s.spentUsd, result: s.result }
        : { state: "PROCESSING", ref, milestone: s.milestone, receiptId: s.receiptId, spentUsd: s.spentUsd };
      if (stable(expectedView) !== stable(v.view)) continue;
      if (s.credentialRef !== null && s.credentialRef !== undefined) {
        const credential = credentials.find(c => validCredentialRow(c) && c.id === s.credentialRef);
        const registration = v.fact.kind === "REGISTRATION_COMPLETED" ? v.fact : [...settlements.values()].find(t => t.event.payload.fact?.kind === "REGISTRATION_COMPLETED" && t.event.payload.fact.credentialRef === s.credentialRef)?.event.payload.fact;
        const registrationWork = v.fact.kind === "REGISTRATION_COMPLETED" ? work : [...settlements.values()].find(t => t.event.payload.fact === registration)?.work;
        const mutation = mutations.find(m => m.id === registration?.mutationIntentRef);
        if (!credential || !registration || !registrationWork || registration.credentialRef !== s.credentialRef || credential.mutationIntentId !== mutation?.id
          || !mutationFor(mutation, registrationWork, event.sequence! + 1)) continue;
      }
      const settlement: Settlement = { event, work, stateEvent: next }; settlements.set(work.work.ref, settlement); stateOwners.set(next.id, next);
      // Only this owning native settlement may copy the verified requested descriptor hash.
      putCell(event, "root.inputHash", work.work.inputHash);
      putCell(event, "root.outputHash", v.outputHash);
      put(event, "root.view.ref", binding, v.view.ref); put(next, "root.state.ref", binding, s.ref); put(next, "root.fulfillmentRef", binding, next.payload.fulfillmentRef);
      const mutation = mutations.find(m => m.id === v.fact.mutationIntentRef);
      if (mutationFor(mutation, work, event.sequence!)) result.mutations.set(mutation.id, { row: mutation, binding, settlement });
      if (v.fact.kind === "REGISTRATION_COMPLETED" && mutationFor(mutation, work, event.sequence!)) {
        const credential = credentials.find(c => validCredentialRow(c) && c.id === s.credentialRef && c.mutationIntentId === mutation.id);
        if (credential) result.registrationCredentials.set(credential.id, { row: credential, binding, mutationId: mutation.id });
      }
    }
    const prepared = new Map<string, { event: NativeEvent; work: Work; state: any }>();
    for (const event of native) {
      const v = event.payload; const work = works.get(v?.workRef); if (!work || event.sequence! <= work.event.sequence! || event.sequence! >= (settlements.get(work.work.ref)?.event.sequence ?? Number.MAX_SAFE_INTEGER)) continue;
      try {
        if (event.eventType === "FULFILLMENT_PLANNING_PREPARED" && v.schemaVersion === "fulfillment-planning-prepared/v1" && ["GOAL", "REGISTRATION", "LOGIN", "PLACEMENT", "REPAIR"].includes(v.planType)) {
          const page = parseCanonicalStructuredPageState(v.sourceState);
          if (page.site.siteId !== run.siteId || page.site.location.origin !== binding.intent.canonicalOrigin || v.semanticStateHash !== page.hashes.semanticStateHash || v.fulfillmentRef !== ref) continue;
          const bodies = [{ workRef: work.work.ref, semanticStateHash: v.semanticStateHash, planType: v.planType }, { workRef: work.work.ref, semanticStateHash: v.semanticStateHash, planType: v.planType, decisionContextHash: v.decisionContextHash }];
          if (!bodies.some(body => event.id === `planning_attempt_${digest(body)}` && v.planningAttemptRef === event.id)) continue;
          prepared.set(event.id, { event, work, state: page }); put(event, "root.fulfillmentRef", binding, v.fulfillmentRef);
        }
        if (event.eventType === "ADAPTER_RESEARCH_PLAN" && v.schemaVersion === "adapter-research-plan/v1") {
          const owner = prepared.get(v.planningAttemptRef); const page = parseCanonicalStructuredPageState(v.sourceState);
          if (!owner || owner.work.work.ref !== work.work.ref || owner.event.sequence! >= event.sequence! || event.id !== `planning_plan_${digest(owner.event.id)}`
            || stable(page) !== stable(owner.state) || !["AI", "DETERMINISTIC"].includes(v.planned?.source)) continue;
          const metrics = v.planned.metrics;
          if (!metrics || [metrics.plannerCalls,metrics.schemaRepairs,metrics.inputTokens,metrics.outputTokens,metrics.costUsd].some(n=>!Number.isFinite(n)||n<0)
            || [metrics.plannerCalls,metrics.schemaRepairs,metrics.inputTokens,metrics.outputTokens].some(n=>!Number.isSafeInteger(n)) || metrics.schemaRepairs>1) continue;
          validateTypedExecutionPlan(v.planned.plan, page); put(event, "root.fulfillmentRef", binding, v.fulfillmentRef);
        }
      } catch { /* Unsupported/unreconstructable inputs grant no reference cells. */ }
    }
    // A terminal candidate can only follow these two exact adjacent native owners. Its compiler consumes ALL
    // preceding recorded-plan rows in source order; an earlier generic row cannot be filtered away.
    for (const event of native) {
      const value = event.payload;
      if (event.eventType !== "ADAPTER_RESEARCH_CANDIDATE" || value?.schemaVersion !== "adapter-research-candidate/v1"||!completeEventSource(events,run.id,event.sequence!,"PLAN")) continue;
      const parent = native.find(e => e.sequence === event.sequence! - 1 && e.eventType === "FULFILLMENT_STATE");
      const owner = [...settlements.values()].find(s => s.event.sequence === event.sequence! - 2 && s.stateEvent.id === parent?.id);
      const state = parent?.payload.state;
      if (!owner || !state?.result || stateOwners.get(parent!.id) !== parent || state.version !== owner.work.work.generation
        || event.id !== `adapter_research_${digest({ref,version:state.version})}` || value.fulfillmentRef !== ref || value.domain !== binding.intent.domain) continue;
      const records = ordered.filter(e => e.runId === run.id && e.sequence! < event.sequence! && e.eventType === "ADAPTER_RESEARCH_PLAN");
      if (!records.length || records.some(e => !owned(e,run) || cells.get(e.id)?.get("root.fulfillmentRef") !== ref)) continue;
      result.candidateOwners.set(event.id,{event,binding,settlement:owner,state,records});
    }
    const issued = new Map<string, { event: NativeEvent; work: Work }>(); const claimed = new Map<string, { event: NativeEvent; issue: NativeEvent; work: Work }>();
    for (const event of native) {
      const v = event.payload; const work = works.get(v?.workRef); if (!work || work.work.kind !== "VERIFY_EMAIL" || event.sequence! <= work.event.sequence! || event.sequence! >= (settlements.get(work.work.ref)?.event.sequence ?? 0) || !/^[a-f0-9]{24}$/u.test(v?.artifactId)) continue;
      if (event.eventType === "FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED" && v.schemaVersion === "fulfillment-verification-artifact/v2" && v.kind === "OTP"
        && v.siteId === run.siteId && v.fulfillmentRef === ref && event.id === `verification_artifact_${digest({ workRef: work.work.ref, artifactId: v.artifactId })}`) {
        const parent = [...stateOwners.values()].filter(s => s.sequence! < event.sequence!).sort((a, b) => b.sequence! - a.sequence!)[0];
        const s = parent?.payload.state; const credential = result.registrationCredentials.get(s?.credentialRef);
        if (!credential || credential.binding.run.id !== run.id || s?.accountState !== "VERIFICATION_REQUIRED" || s.mailboxLeaseRef !== v.reservationLifecycleId || !text(v.reservationLifecycleId)) continue;
        issued.set(v.artifactId, { event, work }); put(event, "root.fulfillmentRef", binding, v.fulfillmentRef);
      }
      if (event.eventType === "FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED" && v.schemaVersion === "fulfillment-verification-artifact-claim/v1") {
        const owner = issued.get(v.artifactId); const mutation = result.mutations.get(v.mutationIntentRef);
        if (!owner || owner.work.work.ref !== work.work.ref || owner.event.sequence! >= event.sequence! || v.runId !== run.id || v.fulfillmentRef !== ref || v.kind !== "OTP" || v.shape !== "OTP"
          || v.reservationLifecycleId !== owner.event.payload.reservationLifecycleId || !mutation || mutation.binding.run.id !== run.id || mutation.row.operation !== "EMAIL_VERIFICATION_SUBMIT"
          || mutation.settlement.work.work.ref !== work.work.ref || event.id !== `verification_artifact_claim_${digest({ artifactId: v.artifactId }, 64)}`) continue;
        claimed.set(v.artifactId, { event, issue: owner.event, work }); put(event, "root.fulfillmentRef", binding, v.fulfillmentRef);
      }
      if (event.eventType === "FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED" && v.schemaVersion === "fulfillment-verification-artifact-consumption/v1") {
        const owner = claimed.get(v.artifactId);
        if (owner && owner.work.work.ref === work.work.ref && owner.event.sequence! < event.sequence! && event.id === `verification_artifact_consumed_${digest({ workRef: work.work.ref, artifactId: v.artifactId })}`) put(event, "root.fulfillmentRef", binding, v.fulfillmentRef);
      }
    }
  }
  result.eventCells = cells; return result;
}

/** A later native confirmation overwrites only mutable credential projection fields. Recover the REG source
 * view privately, then require the ordinary complete native graph to validate that exact later work as well. */
export function fulfillmentReferenceContext(rawEvents: NativeEvent[], rawRuns: Run[], rawAttempts: any[], rawMutations: any[], rawCredentials: any[]): FulfillmentReferenceContext {
  const events=sourceEventRecords(rawEvents),runs=sourceRecords(rawRuns),attempts=sourceRecords(rawAttempts),mutations=sourceRecords(rawMutations),credentials=sourceRecords(rawCredentials);
  const baseline=buildReferenceContext(events,runs,attempts,mutations,credentials),candidates:Array<{current:any;historical:any;registration:NativeEvent;confirmation:NativeEvent}>=[];
  for(const current of credentials){
    if(current.status!=="confirmed"||current.writerId!=="platform-placement-fulfillment-durable"||current.sourceLane!=="VNEXT")continue;
    const run=runs.find(r=>r.id===current.runId);if(!run||run.siteId!==current.siteId||run.cohortId!==current.cohortId||run.policyVersion!==current.policyVersion)continue;
    const ref=`fulfillment:${digest({intentRef:run.intentId})}`;if(current.intentId!==ref)continue;
    const owned=(e:NativeEvent)=>e.runId===run.id&&e.writerId==="platform-placement-fulfillment-durable"&&e.sourceLane==="VNEXT"&&e.intentId===run.intentId&&e.cohortId===run.cohortId&&e.policyVersion===run.policyVersion;
    const registrations=events.filter(e=>owned(e)&&e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload?.fact?.kind==="REGISTRATION_COMPLETED"&&e.payload.fact.credentialRef===current.id);
    const confirmations=events.filter(e=>owned(e)&&e.eventType==="FULFILLMENT_WORK_SETTLED"&&e.payload?.fact?.kind==="CLEAN_LOGIN_COMPLETED"&&e.payload.fact.credentialRef===current.id&&e.payload.fact.mutationIntentRef===current.mutationIntentId);
    if(registrations.length!==1||confirmations.length!==1)continue;
    const registration=registrations[0]!,confirmation=confirmations[0]!;if(confirmation.sequence!<=registration.sequence!)continue;
    const registrationMutation=mutations.find(m=>m.id===registration.payload.fact.mutationIntentRef),loginMutation=mutations.find(m=>m.id===confirmation.payload.fact.mutationIntentRef);
    const exactMutation=(m:any,e:NativeEvent,operation:string)=>{
      const workEvent=events.find(w=>w.id===e.payload.workRef&&owned(w)&&w.eventType==="FULFILLMENT_WORK_REQUESTED"),work=workEvent?.payload?.work;
      if(!m||!work||work.kind!==(operation==="REGISTRATION_SUBMIT"?"REGISTER":"CLEAN_LOGIN")||m.runId!==run.id||m.siteId!==run.siteId||m.cohortId!==run.cohortId||m.fulfillmentRef!==ref
        ||m.writerId!=="platform-mutation-admission"||m.sourceLane!=="VNEXT"||m.policyVersion!=="autonomous-vnext"||m.operation!==operation||m.logicalMutationOrdinal!==1
        ||m.idempotencyKey!==`mutation:${textHash(`${ref}:${operation}:1`)}`||m.targetLinkId!==null||m.targetRef!==null||m.status!=="SETTLED"
        ||!(m.dispatchedAt instanceof Date)||!Number.isFinite(m.dispatchedAt.getTime())||m.dispatchReceiptRef!==`dispatch:${textHash(m.id)}`||m.settlementReceiptRef!==`settlement:${textHash(`${m.id}:${e.payload.fact.kind}`)}`||m.reconciliationCode!==e.payload.fact.kind)return false;
      const owners=attempts.filter(a=>a.id===m.conveyorAttemptId&&a.platformRunId===run.id&&a.id===run.intentId&&a.conveyorId===run.cohortId&&a.siteId===run.siteId&&a.targetLinkId===run.entityId);if(owners.length!==1)return false;
      const pages=events.filter(p=>owned(p)&&p.eventType==="STRUCTURED_PAGE_STATE"&&p.sequence!>workEvent!.sequence!&&p.sequence!<e.sequence!
        &&p.id===`fulfillment_sps_${digest({workRef:work.ref,observationId:m.observationId,executionStateHash:m.currentEvidenceHash})}`&&p.payload?.observationId===m.observationId&&p.payload?.hashes?.executionStateHash===m.currentEvidenceHash&&p.payload?.session?.contextGeneration===m.contextGeneration);
      if(pages.length!==1)return false;
      try{const page=parseCanonicalStructuredPageState(pages[0]!.payload),actions=page.actions.filter(a=>a.derivedIntent===operation);if(actions.length!==1||page.stage!==(operation==="REGISTRATION_SUBMIT"?"REGISTERING":"LOGGING_IN")||page.site.siteId!==run.siteId||page.site.location.origin!==`https://${owners[0].domain}`)return false;
        const action=actions[0]!,controls=page.controls.filter(c=>c.controlId===action.controlId);if(action.tool!=="CLICK"||!action.evidenceRefs.length||!action.evidenceRefs.every(r=>page.evidence.some(v=>v.ref===r))||controls.length!==1)return false;
        const control=controls[0]!,surfaces=page.surfaces.filter(s=>s.surfaceId===control.surfaceId);if(control.disabled||!control.capabilities.includes("CLICK")||surfaces.length!==1)return false;
        const surface=surfaces[0]!;if(!surface.active||surface.role!==(operation==="REGISTRATION_SUBMIT"?"REGISTRATION":"LOGIN")||surface.readiness.blocking!==0||!surface.readiness.commitAvailable||["NONE","UNKNOWN"].includes(surface.commit.kind))return false;
        return m.subjectRef===`sps-action:${textHash(JSON.stringify({observationId:page.observationId,executionStateHash:page.hashes.executionStateHash,actionId:action.actionId,controlId:action.controlId,surfaceId:control.surfaceId,derivedIntent:action.derivedIntent,evidenceRefs:[...action.evidenceRefs].sort()}))}`;
      }catch{return false;}
    };
    if(!exactMutation(registrationMutation,registration,"REGISTRATION_SUBMIT")||!exactMutation(loginMutation,confirmation,"LOGIN_SUBMIT")||confirmation.payload.fact.pageState?.session?.auth!=="CLEAN_LOGIN_VERIFIED")continue;
    const following=events.find(e=>owned(e)&&e.sequence===confirmation.sequence!+1&&e.eventType==="FULFILLMENT_STATE");
    const expectedAuth=`fulfillment_auth_${textHash(`${ref}|${run.siteId}|${current.id}`).slice(0,40)}`;
    if(!following||following.payload?.state?.credentialRef!==current.id||following.payload.state.authStateRef!==expectedAuth||confirmation.payload.fact.authStateRef!==expectedAuth)continue;
    candidates.push({current,historical:{...current,status:"submitted",writerId:"platform-fulfillment-registration-resource",mutationIntentId:registrationMutation.id},registration,confirmation});
  }
  // One exact fresh credential history per run; no convenient selection among competing confirmations.
  const unique=candidates.filter(c=>candidates.filter(other=>other.current.runId===c.current.runId).length===1);if(!unique.length)return baseline;
  const proposed=new Map(unique.map(c=>[c.current.id,c.historical])),trial=buildReferenceContext(events,runs,attempts,mutations,credentials.map(c=>proposed.get(c.id)??c));
  const valid=unique.filter(c=>trial.registrationCredentials.get(c.current.id)?.mutationId===c.registration.payload.fact.mutationIntentRef
    &&trial.eventCells.get(c.registration.id)?.get("root.inputHash")===c.registration.payload.inputHash
    &&trial.eventCells.get(c.confirmation.id)?.get("root.inputHash")===c.confirmation.payload.inputHash);
  if(!valid.length)return baseline;const checked=new Map(valid.map(c=>[c.current.id,c.historical]));
  return buildReferenceContext(events,runs,attempts,mutations,credentials.map(c=>checked.get(c.id)??c));
}

function initialSourceState(ref:string,intentRef:string){
  return{ref,intentRef,version:0,milestone:"ACCEPTED",receiptId:`receipt:${digest({ref,version:0})}`,spentUsd:0,result:null,accountRoute:null,latestPageState:null,accountState:"NONE",placementState:"NONE",credentialRef:null,authStateRef:null,mailboxLeaseRef:null,verificationMailMissing:false,pendingReconciliation:null,candidatePublicUrl:null,traceCandidateRef:null};
}
/** Exact final fact canonicalization. Unknown CAPTCHA fields are normalized by the same closed projection;
 * a raw body that differs from that projection could not be the fact whose hash the producer stored. */
function canonicalSourceFact(raw:any,workKind:string):any|null{
  try{
    if(!object(raw)||!Object.hasOwn(NATIVE_FACTS_BY_WORK,workKind)||!NATIVE_FACTS_BY_WORK[workKind]!.includes(raw.kind))return null;
    let fact=raw;
    const captchaHydration=raw.kind==="WORK_STOPPED"&&"captchaHydration"in raw?canonicalCaptchaProjection(raw.captchaHydration):undefined;
    if(raw.kind==="WORK_STOPPED"&&"captchaHydration"in raw&&!captchaHydration)return null;
    const pageState="pageState"in raw?parseCanonicalStructuredPageState(raw.pageState):undefined;
    if(captchaHydration||pageState)fact={...raw,...captchaHydration?{captchaHydration}:{},...pageState?{pageState}:{}};
    // W3 mail-wait diagnostic: kept only on a VERIFY_EMAIL stop, rebuilt from the closed sets; dropped on every other fact.
    if("mailDiagnostic"in fact){const{mailDiagnostic,...rest}=fact;fact=fact.kind==="WORK_STOPPED"&&workKind==="VERIFY_EMAIL"&&mailDiagnostic!==undefined?{...rest,mailDiagnostic:canonicalMailDiagnostic(mailDiagnostic)}:rest;}
    if(["REGISTRATION_COMPLETED","CLEAN_LOGIN_COMPLETED"].includes(fact.kind)&&!/^fulfillment_auth_[A-Za-z0-9_-]{8,160}$/u.test(fact.authStateRef))return null;
    if(fact.kind==="MUTATION_DISPATCH_UNCERTAIN"&&fact.authStateRef!==undefined&&fact.authStateRef!==null&&!/^fulfillment_auth_[A-Za-z0-9_-]{8,160}$/u.test(fact.authStateRef))return null;
    if(fact.kind==="MUTATION_DISPATCH_UNCERTAIN"&&fact.diagnosticRef!==undefined&&(typeof fact.diagnosticRef!=="string"||!/^[a-z0-9][a-z0-9:_-]{0,159}$/u.test(fact.diagnosticRef)))return null;
    if(fact.kind==="MUTATION_DISPATCH_NOT_STARTED"&&(!["REGISTRATION_SUBMIT","EMAIL_VERIFICATION_SUBMIT","LOGIN_SUBMIT","PLACEMENT_WRITE"].includes(fact.operation)
      ||!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/u.test(fact.mutationIntentRef)||!["POLICY","UNSUPPORTED","TRANSIENT"].includes(fact.disposition)
      ||!["NONE","NEW_INTENT","RETRY_LATER"].includes(fact.next)||typeof fact.diagnosticRef!=="string"||!/^[a-z0-9][a-z0-9:_-]{0,159}$/u.test(fact.diagnosticRef)))return null;
    // The worker receipt secret fence precedes canonicalFact. These values cannot survive as a stored fact.
    const secret=/(?:\bsk-[A-Za-z0-9_-]{12,}\b|authorization\s*[:=]\s*bearer\s+[A-Za-z0-9._~+/-]{8,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:[?&](?:token|access_?token|auth_?token|api_?key|session(?:id)?|csrf(?:_token)?|password)=)[^&#\s]{4,}|(?:password|cookie|storageState|secretValue)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{8,}|["'](?:password|cookie|storageState|secretValue)["']\s*:\s*["'][^"']{4,}["'])/iu;
    const secretField=(v:any):boolean=>Array.isArray(v)?v.some(secretField):object(v)?Object.entries(v).some(([key,value])=>(["password","cookie","cookies","storagestate","secretvalue","token","accesstoken","authtoken","apikey","authorization"].includes(key.replace(/[^A-Za-z]/gu,"").toLowerCase())&&value!==null&&value!=="")||secretField(value)):false;
    return secret.test(stable(fact))||secretField(fact)?null:fact;
  }catch{return null;}
}
/** Independent copy of the closed mail-wait diagnostic sets (apps/api/src/worker/mail-wait-diagnostic.ts); a non-member
 * is UNKNOWN, an evidence flag is true only for a literal true, and no other key survives. */
const MAIL_RESULT_KINDS=["LINK","CODE","NONE","STALE_MESSAGE","RECIPIENT_MISMATCH","UNSAFE_MESSAGE","AMBIGUOUS","UNSUPPORTED","FAILED","UNKNOWN"];
const MAIL_STAGES=["PREFLIGHT","CONNECT","AUTH","SESSION","SELECT","SEARCH","FETCH","PARSE","CLASSIFY","BIND","UNKNOWN"];
const MAIL_REASONS=["NO_RELATED_MESSAGE","RELATED_UNUSABLE","MULTIPLE_ARTIFACTS","CONFLICTING_FRESH","MULTIPLE_CANDIDATES","UNSAFE_ARTIFACT","RECIPIENT_MISMATCH","STALE_MESSAGE",
  "TLS_FAILED","NETWORK_FAILED","NETWORK_TIMEOUT","AUTH_REJECTED","COMMAND_REJECTED","COMMAND_TIMEOUT","DEADLINE_REACHED","PARSE_FAILED","REQUEST_INVALID","SECRET_UNAVAILABLE","BINDING_INVALID","ARTIFACT_REJECTED","UNKNOWN"];
function canonicalMailDiagnostic(value:any):any{
  const record=object(value)?value:{},evidence=object(record.evidence)?record.evidence:{},member=(set:string[],v:any)=>typeof v==="string"&&set.includes(v)?v:"UNKNOWN";
  return{resultKind:member(MAIL_RESULT_KINDS,record.resultKind),stage:member(MAIL_STAGES,record.stage),reason:member(MAIL_REASONS,record.reason),
    evidence:{attempted:evidence.attempted===true,authenticated:evidence.authenticated===true,mailboxRead:evidence.mailboxRead===true}};
}
function canonicalCaptchaProjection(value:any):any{
  if(!object(value))throw Error("SOURCE_CAPTCHA_INVALID");
  const member=(field:string,allowed:readonly string[])=>{if(!allowed.includes(value[field]))throw Error("SOURCE_CAPTCHA_INVALID");return value[field];};
  const integer=(field:string)=>{const v=value[field];if(typeof v!=="number"||!Number.isSafeInteger(v)||v<0||v>100_000)throw Error("SOURCE_CAPTCHA_INVALID");return v;};
  if(value.schemaVersion!=="captcha-hydration-request/v1"||typeof value.navigation!=="boolean"||typeof value.targetHash!=="string"||!/^[a-f0-9]{64}$/u.test(value.targetHash))throw Error("SOURCE_CAPTCHA_INVALID");
  const headerClass=member("headerClass",["safe","forbidden"]),sessionCookie=value.sessionCookie===undefined?undefined:member("sessionCookie",["fresh-registration"]),kinds=value.forbiddenHeaderKinds,order=["standard","csrf","auth","cookie","custom"];
  if(kinds!==undefined){const positions=Array.isArray(kinds)?kinds.map((v:any)=>order.indexOf(v)):[];if(headerClass!=="forbidden"||!Array.isArray(kinds)||kinds.length<1||kinds.length>order.length||positions.some((v:number)=>v<0)||positions.some((v:number,i:number)=>i>0&&v<=positions[i-1]!))throw Error("SOURCE_CAPTCHA_INVALID");}
  if(sessionCookie&&headerClass!=="safe")throw Error("SOURCE_CAPTCHA_INVALID");
  return{schemaVersion:"captcha-hydration-request/v1",method:member("method",["post","put","patch","delete","other"]),resource:member("resource",["document","stylesheet","image","media","font","script","texttrack","xhr","fetch","eventsource","websocket","manifest","other"]),navigation:value.navigation,
    origin:member("origin",["same","cross","invalid"]),frame:member("frame",["main","other","unknown"]),bodySize:member("bodySize",["none","small","medium","large"]),contentType:member("contentType",["form","json","plain","unsupported"]),headerClass,headerCount:integer("headerCount"),...kinds!==undefined?{forbiddenHeaderKinds:[...kinds]}:{},...sessionCookie?{sessionCookie}:{},queryKeyCount:integer("queryKeyCount"),bodyKeyCount:integer("bodyKeyCount"),fieldClass:member("fieldClass",["captcha","credential-like","unknown"]),targetHash:value.targetHash,binding:member("binding",["valid","invalid"]),formAction:member("formAction",["same","different","unknown"]),rejection:value.rejection===null?null:member("rejection",["METHOD_NOT_POST","RESOURCE_NOT_XHR","NAVIGATION_REQUEST","BINDING_INVALID","BODY_MISSING","BODY_TOO_LARGE","URL_INVALID","CROSS_ORIGIN","MAIN_FRAME_MISMATCH","FORM_ACTION_COLLISION","FORBIDDEN_HEADER","X_REQUESTED_WITH_INVALID","CONTENT_TYPE_UNSUPPORTED","BODY_SHAPE_INVALID","SENSITIVE_FIELD","AUTHORITY_MISSING","FORM_NOT_EMPTY","ALREADY_DISPATCHED","SCOPE_MISSING"])};
}
/** Supported final-phase reducer equations. These two diagnosed ordinary EMAIL branches use the final persisted
 * canonical fact. Other reconciliation, crash/submitted-login recovery, retry fences and exhausted mail probes
 * remain UNKNOWN rather than being guessed from a later state or a missing projection. */
function nextSourceState(current:any,fact:any,work:any):any|null{
  if(current.result||fact.kind==="PUBLIC_VERIFICATION_TRANSIENT")return null;
  const advance=(changes:any)=>{const version=current.version+1;return{...current,...changes,version,receiptId:`receipt:${digest({ref:current.ref,version})}`};};
  const access=()=>current.milestone==="ACCOUNT_PROVEN"&&current.accountState==="ACCOUNT_PROVEN"||current.milestone==="ACCOUNT_NOT_REQUIRED"&&current.accountRoute==="ACCOUNTLESS"&&current.accountState==="ACCOUNT_NOT_REQUIRED";
  if(fact.kind==="RECONCILIATION_COMPLETED"){
    if(work.kind!=="RECONCILE"||fact.operation!=="EMAIL_VERIFICATION_SUBMIT"||fact.outcome!=="INDETERMINATE"||current.pendingReconciliation!==fact.operation)return null;
    // The actual ordinary INDETERMINATE branch keeps the PRIOR page, even when the fact supplies another page.
    return advance({pendingReconciliation:null,result:{kind:"STOPPED",disposition:"INDETERMINATE",next:"NEW_INTENT",diagnosticRef:"reconciliation:email_verification_submit:indeterminate"}});
  }
  if(fact.kind==="WORK_STOPPED"){
    if(fact.diagnosticRef==="registration-resource-no-claimable-mailbox")return null;
    if(fact.disposition==="TRANSIENT"&&fact.next==="RETRY_LATER"){
      // This missing-mail rule is route-independent and grants no mutation-free retry fence. In particular an
      // omitted adapterVersionId is never treated as proof of a CANDIDATE route for related-mail branches.
      if(work.kind!=="VERIFY_EMAIL"||current.pendingReconciliation||current.milestone!=="OBSERVED"||current.accountRoute!=="FRESH_REGISTRATION"
        ||current.accountState!=="VERIFICATION_REQUIRED"||!current.credentialRef||!current.authStateRef||!current.mailboxLeaseRef||current.verificationMailMissing
        ||typeof fact.diagnosticRef!=="string"||!/^email-verification-mail-timeout:(?:verification_mailbox_timeout:)?no_related_verification_message$/u.test(fact.diagnosticRef))return null;
      const attempts=current.recoveryAttempts?.VERIFY_EMAIL??(current.automaticRecovery?.stage==="VERIFY_EMAIL"?current.automaticRecovery.attempts:0);
      if(!Number.isSafeInteger(attempts)||attempts<0||attempts>=6)return null;
      return advance({automaticRecovery:{stage:"VERIFY_EMAIL",attempts:attempts+1,diagnosticRef:fact.diagnosticRef,decision:"WAIT"},
        recoveryAttempts:{...current.recoveryAttempts,VERIFY_EMAIL:attempts+1},latestPageState:fact.pageState??current.latestPageState});
    }
    return advance({result:{kind:"STOPPED",disposition:fact.disposition,next:fact.next,diagnosticRef:fact.diagnosticRef}});
  }
  if(fact.kind==="READONLY_RESEARCH_COMPLETED")return current.milestone!=="ACCEPTED"?null:advance({milestone:"OBSERVED",latestPageState:fact.pageState,result:{kind:"READONLY_RESEARCH_COMPLETE",observationId:fact.pageState.observationId,executionStateHash:fact.pageState.hashes.executionStateHash}});
  if(fact.kind==="OBSERVATION_COMPLETED"){
    if(current.milestone!=="ACCEPTED")return null;
    if(fact.accountRoute==="ACCOUNTLESS")return fact.existingCredentialRef||fact.registrationPrefillReady?null:advance({milestone:"ACCOUNT_NOT_REQUIRED",accountRoute:"ACCOUNTLESS",accountState:"ACCOUNT_NOT_REQUIRED",placementState:"DISCOVERED",latestPageState:fact.pageState});
    if(fact.accountRoute==="FRESH_REGISTRATION"&&!fact.registrationPrefillReady)return advance({latestPageState:fact.pageState,result:{kind:"STOPPED",disposition:"UNSUPPORTED",next:"NEW_INTENT",diagnosticRef:"registration-surface-not-ready-after-exploration"}});
    if(fact.accountRoute==="EXISTING_ACCOUNT"&&!fact.existingCredentialRef)return null;
    return advance({milestone:"OBSERVED",accountRoute:fact.accountRoute,accountState:fact.accountRoute==="EXISTING_ACCOUNT"?"EXISTING_SELECTED":"NONE",latestPageState:fact.pageState});
  }
  if(fact.kind==="EXISTING_ACCOUNT_REJECTED")return current.milestone!=="OBSERVED"||current.accountRoute!=="EXISTING_ACCOUNT"?null:advance({accountRoute:"FRESH_REGISTRATION",accountState:"NONE",latestPageState:fact.pageState});
  if(fact.kind==="REGISTRATION_COMPLETED")return current.milestone!=="OBSERVED"||current.accountRoute!=="FRESH_REGISTRATION"?null:advance({accountState:fact.verificationRequired?"VERIFICATION_REQUIRED":"REGISTERED",latestPageState:fact.pageState,credentialRef:fact.credentialRef,authStateRef:fact.authStateRef,mailboxLeaseRef:fact.mailboxLeaseRef,verificationMailMissing:false});
  if(fact.kind==="EMAIL_VERIFICATION_COMPLETED")return current.accountState!=="VERIFICATION_REQUIRED"?null:advance({accountState:"VERIFIED",latestPageState:fact.pageState});
  if(fact.kind==="CLEAN_LOGIN_COMPLETED")return(!current.credentialRef&&current.accountRoute!=="EXISTING_ACCOUNT")||fact.pageState.session.auth!=="CLEAN_LOGIN_VERIFIED"||fact.freshContextGeneration<=(current.latestPageState?.session.contextGeneration??0)?null:advance({milestone:"ACCOUNT_PROVEN",accountState:"ACCOUNT_PROVEN",placementState:"DISCOVERED",credentialRef:fact.credentialRef,authStateRef:fact.authStateRef,latestPageState:fact.pageState});
  if(fact.kind==="MUTATION_DISPATCH_NOT_STARTED")return fact.operation==="REGISTRATION_SUBMIT"&&(current.milestone!=="OBSERVED"||current.accountRoute!=="FRESH_REGISTRATION")||fact.operation==="PLACEMENT_WRITE"&&!access()?null:advance({latestPageState:fact.pageState,result:{kind:"STOPPED",disposition:fact.disposition,next:fact.next,diagnosticRef:fact.diagnosticRef}});
  if(fact.kind==="MUTATION_DISPATCH_UNCERTAIN"){
    if(current.pendingReconciliation)return null;
    if(fact.operation==="REGISTRATION_SUBMIT")return current.milestone!=="OBSERVED"||current.accountRoute!=="FRESH_REGISTRATION"||!fact.credentialRef?null:advance({accountState:"FRESH_LEASED",latestPageState:fact.pageState,credentialRef:fact.credentialRef,authStateRef:fact.authStateRef??null,mailboxLeaseRef:fact.mailboxLeaseRef,pendingReconciliation:fact.operation});
    if(fact.operation==="EMAIL_VERIFICATION_SUBMIT")return current.accountState!=="VERIFICATION_REQUIRED"?null:advance({latestPageState:fact.pageState,pendingReconciliation:fact.operation});
    if(fact.operation==="LOGIN_SUBMIT")return current.milestone!=="OBSERVED"||!current.accountRoute?null:advance({latestPageState:fact.pageState,credentialRef:fact.credentialRef??current.credentialRef,authStateRef:fact.authStateRef??current.authStateRef,pendingReconciliation:fact.operation});
    return !access()?null:advance({milestone:"PLACEMENT_DISPATCHED",placementState:"INTENT_PREPARED",latestPageState:fact.pageState,candidatePublicUrl:fact.publicUrl,pendingReconciliation:fact.operation});
  }
  if(fact.kind==="PLACEMENT_COMPLETED")return !access()?null:advance({milestone:"PLACEMENT_DISPATCHED",placementState:fact.dispatch==="CONFIRMED"?fact.persistence==="PROVEN"?"PERSISTED":"DISPATCHED":"INTENT_PREPARED",latestPageState:fact.pageState,candidatePublicUrl:fact.publicUrl,pendingReconciliation:fact.dispatch==="UNCERTAIN"||fact.persistence==="UNCERTAIN"?"PLACEMENT_WRITE":null});
  if(fact.kind==="PUBLIC_VERIFICATION_COMPLETED")return current.placementState!=="PERSISTED"||!current.candidatePublicUrl||current.candidatePublicUrl!==fact.publicUrl||current.pendingReconciliation&&current.pendingReconciliation!=="PUBLIC_VERIFICATION"?null:advance({milestone:"VERIFIED_PUBLIC",placementState:"VERIFIED_PUBLIC",pendingReconciliation:null,traceCandidateRef:fact.traceCandidateRef,result:{kind:"VERIFIED_PUBLIC",publicUrl:fact.publicUrl,evidenceId:fact.evidenceId,adapter:fact.adapter}});
  return null;
}
function completeEmailSource(fact:any,work:Work,binding:Binding,before:number,events:NativeEvent[],native:NativeEvent[],mutations:any[]){
  const artifact=fact.artifactRef,m=mutations.find(v=>v.id===fact.mutationIntentRef),page=fact.pageState;
  if(!m||!completeEventSource(events,binding.run.id,before,"SPS",m.observationId))return false;
  // Match the actual historical findFirst selector first. Never search past an unsupported selected row for
  // an older hash match. Own header/primitive locators establish refusal or irrelevance, never source authority.
  const selected=events.filter(e=>e.runId===binding.run.id&&e.eventType==="STRUCTURED_PAGE_STATE"&&Number.isSafeInteger(e.sequence)&&e.sequence!>=1&&e.sequence!<before&&e.payload?.observationId===m.observationId).sort((a,b)=>b.sequence!-a.sequence!)[0];
  if(!selected||!native.includes(selected)||selected.sequence!<=work.event.sequence!)return false;
  let admitted:any;try{admitted=parseCanonicalStructuredPageState(selected.payload);}catch{return false;}
  if(admitted.hashes.executionStateHash!==m.currentEvidenceHash||admitted.session.contextGeneration!==m.contextGeneration
    ||selected.id!==`fulfillment_sps_${digest({workRef:work.work.ref,observationId:m.observationId,executionStateHash:m.currentEvidenceHash})}`)return false;
  if(typeof artifact!=="string"||!/^[a-f0-9]{24}$/u.test(artifact)||!m||m.operation!=="EMAIL_VERIFICATION_SUBMIT"||m.runId!==binding.run.id||m.fulfillmentRef!==binding.ref||!admitted
    ||page.observationId===admitted.observationId||page.site.siteId!==admitted.site.siteId||page.site.canonicalHost!==admitted.site.canonicalHost||page.session.contextGeneration!==admitted.session.contextGeneration||page.session.credentialPath!==admitted.session.credentialPath
    ||Date.parse(page.capturedAt)<=Date.parse(admitted.capturedAt)||page.session.emailVerification!=="VERIFIED"||page.progress.businessCheckpoint!=="EMAIL_VERIFIED")return false;
  const prior=native.filter(e=>e.sequence!>work.event.sequence!&&e.sequence!<before),issue=prior.filter(e=>e.eventType==="FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED"&&e.id===`verification_artifact_${digest({workRef:work.work.ref,artifactId:artifact})}`),claims=prior.filter(e=>e.eventType==="FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED"&&e.id===`verification_artifact_claim_${digest({artifactId:artifact},64)}`),consumed=prior.filter(e=>e.eventType==="FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"&&e.id===`verification_artifact_consumed_${digest({workRef:work.work.ref,artifactId:artifact})}`);
  if(issue.length!==1||claims.length!==1||consumed.length!==1)return false;const i=issue[0]!,c=claims[0]!,d=consumed[0]!,iv=i.payload,cv=c.payload,dv=d.payload;
  return i.sequence!<c.sequence!&&c.sequence!<d.sequence!&&iv.schemaVersion==="fulfillment-verification-artifact/v2"&&iv.workRef===work.work.ref&&iv.fulfillmentRef===binding.ref&&iv.artifactId===artifact&&iv.siteId===binding.run.siteId&&["OTP","URL"].includes(iv.kind)
    &&cv.schemaVersion==="fulfillment-verification-artifact-claim/v1"&&cv.runId===binding.run.id&&cv.fulfillmentRef===binding.ref&&cv.workRef===work.work.ref&&cv.mutationIntentRef===fact.mutationIntentRef&&cv.artifactId===artifact&&typeof cv.reservationLifecycleId==="string"&&cv.reservationLifecycleId===iv.reservationLifecycleId
    &&dv.schemaVersion==="fulfillment-verification-artifact-consumption/v1"&&dv.workRef===work.work.ref&&dv.fulfillmentRef===binding.ref&&dv.artifactId===artifact;
}
