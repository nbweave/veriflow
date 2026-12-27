import { createHash } from "node:crypto";
import { computeStructuredPageStateHashes } from "../../../../packages/shared/dist/index.js";
import { describe, expect, it } from "vitest";
import { extractWorkerStructuredPageState, restateWorkerStructuredPageState } from "../../../worker/src/browser-structured-page-state";
import { classifyShortCodeOccurrences } from "./leak-scan";
import { nativeDigest, nativeEventProofs } from "./native-event-provenance";
import { acceptedEventId, canonicalFact, contentHash, initialState, requestedWork, settledEventId, stateEventId, toView, fulfillmentIdentity } from "../../../api/src/platform/placement-fulfillment-durable-internal";
import { FulfillmentReducer } from "../../../api/src/platform/platform-placement-fulfillment-reducer";
async function specimen() {
    const run = { id: "proof-run", intentId: "proof-intent", siteId: "proof-site", cohortId: "proof-cohort", policyVersion: "proof-policy" };
    const state = await extractWorkerStructuredPageState({ url: () => "https://proof.test/verify", evaluate: async () => ({ frameworkHints: [], dialogs: [], links: [], captchaPresent: false, looseControls: [], forms: [{ method: "post", action: "/verify", controls: [{ tag: "input", type: "text", role: "", autocomplete: "one-time-code", name: "code", label: "Verification code", required: true, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} }, { tag: "button", type: "submit", role: "", autocomplete: "", name: "", label: "Verify email", required: false, disabled: false, checked: null, readonly: false, hasValue: false, aria: {} }] }] }) } as never, { schemaVersion: "browser-execution-command/v1", executionRef: "proof-observation", operation: "OBSERVE_SAME_ORIGIN", siteId: run.siteId, runId: run.id, intentId: run.intentId, policyVersion: run.policyVersion, requestedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 60000).toISOString(), contextGeneration: 1, capability: { scope: "BROWSER_READONLY", conveyorAttemptId: run.intentId, leaseOwner: "proof-worker", leaseGeneration: 1 }, target: { canonicalOrigin: "https://proof.test", path: "/verify" } }, new Date().toISOString());
    const fulfillmentRef = `fulfillment:${nativeDigest({ intentRef: run.intentId })}`;
    const work = { ref: `work_${nativeDigest({ ref: fulfillmentRef, kind: "VERIFY_EMAIL", generation: 1 })}`, fulfillmentRef, kind: "VERIFY_EMAIL", generation: 1, inputHash: `sha256:${"a".repeat(64)}` };
    const header = { runId: run.id, writerId: "platform-placement-fulfillment-durable", sourceLane: "VNEXT", intentId: run.intentId, cohortId: run.cohortId, policyVersion: run.policyVersion };
    const request = { ...header, id: work.ref, eventType: "FULFILLMENT_WORK_REQUESTED", payload: { schemaVersion: "fulfillment-work/v1", work } };
    const event = { ...header, id: `fulfillment_sps_${nativeDigest({ workRef: work.ref, observationId: state.observationId, executionStateHash: state.hashes.executionStateHash })}`, eventType: "STRUCTURED_PAGE_STATE", payload: state };
    return { run, state, request, event };
}
describe("native producer context, not caller provenance", () => {
    it("accepts an actual extractor state only through its recomputed native work/event identity", async () => {
        const x = await specimen();
        const proof = nativeEventProofs([x.request, x.event], [x.run]).get(x.event.id);
        expect(Boolean(proof)).toBe(true);
        const code = "4829";
        expect(JSON.stringify(x.state).includes(code)).toBe(true);
        const scan = classifyShortCodeOccurrences(x.state, code, "", "root", "PlatformRunEvent.payload", proof);
        expect(scan.leaks.length).toBe(0);
        expect(scan.hashes.length > 0).toBe(true);
        expect(classifyShortCodeOccurrences(x.state, code, "", "root", "PlatformRunEvent.payload").leaks.length > 0).toBe(true);
        const sameValue = scan.hashes[0]!.split(".").slice(1).reduce((node: any, key) => node[key], x.state);
        const cookie = { cookies: [{ value: sameValue }] };
        expect(classifyShortCodeOccurrences(cookie, code, "", "root", "PlatformRunEvent.payload", proof).leaks.length).toBe(1);
    });
    it("rejects a generic event even with spoofed writer/event/schema and the same valid page", async () => {
        const x = await specimen();
        const generic = { ...x.event, id: "c000000000000000000000000" };
        expect(nativeEventProofs([x.request, generic], [x.run]).has(generic.id)).toBe(false);
        expect(nativeEventProofs([x.request, { ...x.event, runId: "other-run" }], [x.run]).has(x.event.id)).toBe(false);
    });
    it("does not trust a caller-created proof or nonnative event namespace lengths", async () => {
        const x = await specimen();
        const proof = nativeEventProofs([x.request, x.event], [x.run]).get(x.event.id)!;
        const forged = { ...proof };
        expect(classifyShortCodeOccurrences(x.state, "4829", "", "root", "PlatformRunEvent.payload", forged).hashes.length).toBe(0);
        for (const id of [
            `fulfillment_sps_${"a".repeat(30)}9357${"b".repeat(30)}`,
            `verification_artifact_claim_${"a".repeat(22)}9357${"b".repeat(22)}`,
            `fulfillment_auth_${"a".repeat(18)}9357${"b".repeat(18)}`,
        ])
            expect(classifyShortCodeOccurrences(id, "9357", "id", "root", "PlatformRunEvent.id").leaks.length).toBe(1);
    });
    it("does not accept bare canonical digests or control/action namespace cross-products", async () => {
        const x = await specimen();
        for (const change of [
            (state: any) => { state.controls[0].labelHash = state.controls[0].labelHash.slice(7); },
            (state: any) => { state.controls[0].controlId = `control-${"a".repeat(32)}`; },
            (state: any) => { state.actions[0].actionId = `action-${"a".repeat(24)}`; },
        ]) {
            const state = structuredClone(x.state);
            change(state);
            expect(nativeEventProofs([x.request, { ...x.event, payload: state }], [x.run]).has(x.event.id)).toBe(false);
        }
    });
    it.each(["label", "control", "surface", "form", "action", "evidence", "family"] as const)("recomputes or refuses native inner input category %s", async category => {
        const x = await specimen(); const state = structuredClone(x.state); const code = "9357";
        const hex = (size: number) => "a".repeat(size - code.length) + code;
        let path = "";
        if (category === "label") { state.controls[0]!.labelHash = `sha256:${hex(64)}`; path = "root.controls.0.labelHash"; }
        if (category === "control") { state.controls[0]!.controlId = `control-${hex(24)}`; path = "root.controls.0.controlId"; }
        if (category === "surface") { state.surfaces[0]!.surfaceId = `surface-${hex(24)}`; path = "root.surfaces.0.surfaceId"; }
        if (category === "form") { state.surfaces[0]!.formFingerprint = `sha256:${hex(64)}`; path = "root.surfaces.0.formFingerprint"; }
        if (category === "action") { state.actions[0]!.actionId = `action-${hex(32)}`; path = "root.actions.0.actionId"; }
        if (category === "evidence") { state.evidence[0]!.ref = `ev:${hex(64)}`; state.evidence[0]!.digest = `sha256:${hex(64)}`; path = "root.evidence.0.digest"; }
        if (category === "family") { state.hashes.familyFingerprint = `sha256:${hex(64)}`; path = "root.hashes.familyFingerprint"; }
        const {hashes,...body}=state;state.hashes=computeStructuredPageStateHashes(body,hashes.familyFingerprint);
        const event={...x.event,payload:state,id:`fulfillment_sps_${nativeDigest({workRef:x.request.payload.work.ref,observationId:state.observationId,executionStateHash:state.hashes.executionStateHash})}`};
        const proof=nativeEventProofs([x.request,event],[x.run]).get(event.id);
        expect(Boolean(proof)).toBe(true);
        const result=classifyShortCodeOccurrences(state,code,"","root","PlatformRunEvent.payload",proof);
        expect(result.leaks.includes(path)).toBe(true);expect(result.hashes.includes(path)).toBe(false);
    });
    it("does not let a claim own attached work, fact, state, page or receipt fields", async () => {
        const x=await specimen();const work=x.request.payload.work; const code="9357";
        const value=`sha256:${"a".repeat(60)}${code}`;
        const payload={schemaVersion:"fulfillment-work-claim/v1",workRef:work.ref,generation:work.generation,claimAttempt:1,
            work:{ref:`work_${"a".repeat(44)}${code}`},fact:{kind:"REGISTRATION_COMPLETED",credentialRef:"unrelated",authStateRef:`fulfillment_auth_${"a".repeat(36)}${code}`,pageState:{controls:[{labelHash:value}]}},state:{ref:work.fulfillmentRef,version:1,receiptId:`receipt:${"a".repeat(44)}${code}`},view:{receiptId:`receipt:${"a".repeat(44)}${code}`}};
        const claim={...x.event,id:`fulfillment_claim_${nativeDigest({workRef:work.ref,attempt:1})}`,eventType:"FULFILLMENT_WORK_CLAIMED",payload};
        const proof=nativeEventProofs([x.request,claim],[x.run]).get(claim.id);expect(Boolean(proof)).toBe(true);
        const found=classifyShortCodeOccurrences(payload,code,"","root","PlatformRunEvent.payload",proof);
        expect(found.leaks.length).toBe(5);expect(found.hashes.length).toBe(0);
    });

    it("binds work cells to their actual owning request or claim path", async () => {
        const x=await specimen();const work=x.request.payload.work;
        const code=/\d{4}/u.exec(work.ref)?.[0];expect(typeof code).toBe("string");
        const requestProof=nativeEventProofs([x.request],[x.run]).get(x.request.id);
        expect(classifyShortCodeOccurrences(x.request.payload,code!,"","root","PlatformRunEvent.payload",requestProof).hashes.includes("root.work.ref")).toBe(true);
        const payload={schemaVersion:"fulfillment-work-claim/v1",workRef:work.ref,generation:work.generation,claimAttempt:1,work:{ref:work.ref}};
        const claim={...x.event,id:`fulfillment_claim_${nativeDigest({workRef:work.ref,attempt:1})}`,eventType:"FULFILLMENT_WORK_CLAIMED",payload};
        const proof=nativeEventProofs([x.request,claim],[x.run]).get(claim.id);
        const found=classifyShortCodeOccurrences(payload,code!,"","root","PlatformRunEvent.payload",proof);
        expect(found.hashes.includes("root.workRef")).toBe(true);expect(found.leaks.includes("root.work.ref")).toBe(true);
        const changed={...claim,payload:{...payload,workRef:`work_${"a".repeat(44)}9357`}};
        const invalid=nativeEventProofs([x.request,changed],[x.run]).get(changed.id);
        expect(classifyShortCodeOccurrences(changed.payload,"9357","","root","PlatformRunEvent.payload",invalid).leaks.includes("root.workRef")).toBe(true);
    });
    it("refuses the original incomplete conditioned auth/receipt source while retaining its fixed9357 negatives", async () => {
        const x=await specimen();const work=x.request.payload.work;const code="9357";let credential="";let auth="";let version=0;let receipt="";
        // Explicit conditioned metadata-function calibration. The fixed needle and product fixture are not resampled.
        for(let i=0;i<100_000&&!auth;i++){const value="bound-credential-"+i;if(value.includes(code))continue;const ref="fulfillment_auth_"+createHash("sha256").update(`${work.fulfillmentRef}|${x.run.siteId}|${value}`).digest("hex").slice(0,40);if(ref.includes(code)){credential=value;auth=ref;}}
        for(let i=1;i<100_000&&!receipt;i++){const ref=`receipt:${nativeDigest({ref:work.fulfillmentRef,version:i})}`;if(ref.includes(code)){version=i;receipt=ref;}}
        expect(Boolean(auth&&receipt)).toBe(true);
        const fact={kind:"MUTATION_DISPATCH_UNCERTAIN",operation:"EMAIL_VERIFICATION_SUBMIT",pageState:x.state,credentialRef:credential,authStateRef:auth};
        const state={ref:work.fulfillmentRef,intentRef:x.run.intentId,version,receiptId:receipt,credentialRef:credential,authStateRef:auth,latestPageState:x.state};
        const settle={...x.event,sequence:2,id:`fulfillment_settled_${nativeDigest(work.ref)}`,eventType:"FULFILLMENT_WORK_SETTLED",payload:{schemaVersion:"fulfillment-work-settlement/v1",workRef:work.ref,generation:work.generation,inputHash:work.inputHash,outputHash:`sha256:${"a".repeat(64)}`,fact,view:{ref:work.fulfillmentRef,receiptId:receipt}}};
        const snapshot={...x.event,sequence:3,id:`fulfillment_state_${nativeDigest({ref:work.fulfillmentRef,version})}`,eventType:"FULFILLMENT_STATE",payload:{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:work.fulfillmentRef,state}};
        const scan=(event:any,other:any[]=[])=>{const proof=nativeEventProofs([x.request,event,...other],[x.run]).get(event.id);return classifyShortCodeOccurrences(event.payload,code,"","root","PlatformRunEvent.payload",proof)};
        const incomplete=scan(settle,[snapshot]);expect(incomplete.leaks.includes("root.fact.authStateRef")).toBe(true);expect(incomplete.hashes.includes("root.fact.authStateRef")).toBe(false);expect(incomplete.leaks.includes("root.view.receiptId")).toBe(true);expect(incomplete.hashes.includes("root.view.receiptId")).toBe(false);
        const incompleteState=scan(snapshot,[settle]);expect(incompleteState.leaks.includes("root.state.authStateRef")).toBe(true);expect(incompleteState.hashes.includes("root.state.authStateRef")).toBe(false);expect(incompleteState.leaks.includes("root.state.receiptId")).toBe(true);expect(incompleteState.hashes.includes("root.state.receiptId")).toBe(false);
        for(const kind of ["EMAIL_VERIFICATION_COMPLETED","UNKNOWN"]){const changed=structuredClone(settle);changed.payload.fact.kind=kind;const found=scan(changed,[snapshot]);expect(found.leaks.includes("root.fact.authStateRef")).toBe(true);expect(found.hashes.includes("root.fact.authStateRef")).toBe(false);}
        const wrongCredential=structuredClone(settle);wrongCredential.payload.fact.credentialRef="unrelated";expect(scan(wrongCredential,[snapshot]).leaks.includes("root.fact.authStateRef")).toBe(true);
        const wrongVersion=structuredClone(snapshot);wrongVersion.payload.state.version++;expect(scan(wrongVersion,[settle]).leaks.includes("root.state.receiptId")).toBe(true);
        const attached={...settle,payload:{...settle.payload,state}};expect(scan(attached,[snapshot]).leaks.includes("root.state.receiptId")).toBe(true);
        const wrongView={...settle,payload:{...settle.payload,view:{ref:"unrelated",receiptId:receipt}}};expect(scan(wrongView,[snapshot]).leaks.includes("root.view.receiptId")).toBe(true);
    });

    it("does not give diagnostic canonical maps authority over new paths", async () => {
        const x=await specimen();const proof=nativeEventProofs([x.request,x.event],[x.run]).get(x.event.id)!;
        (proof.canonical as Map<string,typeof x.state>).set("root.fact.pageState",x.state);
        const found=classifyShortCodeOccurrences({fact:{pageState:x.state}},"4829","","root","PlatformRunEvent.payload",proof);
        expect(found.leaks.length>0).toBe(true);expect(found.hashes.length).toBe(0);
    });

    it("refuses malformed and prototype-named work kinds without minting capabilities", async () => {
        const x=await specimen();
        for(const kind of ["__proto__","constructor",["VERIFY_EMAIL"],{toString:"caller text"}]) {
            const work={...x.request.payload.work,kind};
            work.ref=`work_${nativeDigest({ref:work.fulfillmentRef,kind,generation:work.generation})}`;
            const request={...x.request,id:work.ref,payload:{...x.request.payload,work}};
            let proofs:ReturnType<typeof nativeEventProofs>|undefined;
            expect(()=>{proofs=nativeEventProofs([request] as any,[x.run]);}).not.toThrow();
            expect(proofs!.has(request.id)).toBe(false);
        }
    });

});

async function completeRegistrationSource(){
 const run={id:"complete-source-run",intentId:"complete-source-attempt",siteId:"complete-source-site",cohortId:"complete-source-conveyor",policyVersion:"complete-source-policy",sourceLane:"VNEXT",entityId:"complete-source-target"},attempt={id:run.intentId,platformRunId:run.id,siteId:run.siteId,conveyorId:run.cohortId,targetLinkId:run.entityId,domain:"complete-source.test"},ref=fulfillmentIdentity(run.intentId),intent={ref:run.intentId,siteId:run.siteId,cohortId:run.cohortId,policyVersion:run.policyVersion,domain:attempt.domain,canonicalOrigin:"https://complete-source.test",targetLink:{id:run.entityId}} as any;
 const header={runId:run.id,writerId:"platform-placement-fulfillment-durable",sourceLane:"VNEXT",intentId:run.intentId,cohortId:run.cohortId,policyVersion:run.policyVersion},events:any[]=[],push=(id:string,eventType:string,payload:any)=>{const e={...header,id,eventType,payload,sequence:events.length+1};events.push(e);return e;},reducer=new FulfillmentReducer();let state=initialState(ref,run.intentId as never);
 push(acceptedEventId(ref),"FULFILLMENT_ACCEPTED",{schemaVersion:"placement-fulfillment-durable/v1",intent,state});
 async function page(executionRef:string,path:string,filled:boolean,profile=false){
  const at="2026-10-28T00:00:00.000Z",url=intent.canonicalOrigin+path,raw=await extractWorkerStructuredPageState({url:()=>url,evaluate:async()=>({frameworkHints:[],dialogs:[],links:[],captchaPresent:false,looseControls:[],forms:profile?[]:[{method:"post",action:"/register",controls:[{tag:"input",type:"email",role:"",autocomplete:"email",name:"email",label:"Email",required:true,disabled:false,checked:null,readonly:false,hasValue:filled,aria:{}},{tag:"input",type:"password",role:"",autocomplete:"new-password",name:"password",label:"Password",required:true,disabled:false,checked:null,readonly:false,hasValue:filled,aria:{}},{tag:"button",type:"submit",role:"",autocomplete:"",name:"submit",label:"Register",required:false,disabled:false,checked:null,readonly:false,hasValue:false,aria:{}}]}]})} as never,{schemaVersion:"browser-execution-command/v1",executionRef,operation:"OBSERVE_SAME_ORIGIN",siteId:run.siteId,runId:run.id,intentId:run.intentId,policyVersion:run.policyVersion,requestedAt:at,deadlineAt:"2026-10-28T00:01:00.000Z",contextGeneration:1,capability:{scope:"BROWSER_READONLY",conveyorAttemptId:attempt.id,leaseOwner:"source-worker",leaseGeneration:1},target:{canonicalOrigin:intent.canonicalOrigin,path}} as never,at);
  return restateWorkerStructuredPageState(raw,{stage:"REGISTERING",progress:{businessCheckpoint:profile?"REGISTRATION_COMPLETED":filled?"REGISTRATION_READY":"REGISTRATION_PREFILL_READY"}});
 }
 const initialPage=await page("complete-source-prefill","/register",false),request=(kind:any)=>{const work=requestedWork(state,intent,kind);push(work.ref,"FULFILLMENT_WORK_REQUESTED",{schemaVersion:"fulfillment-work/v1",work});return work;};
 const settle=(work:any,raw:any)=>{const fact=canonicalFact(raw,work.kind),next=reducer.reduce(state,fact).state;state=next;const event=push(settledEventId(work.ref),"FULFILLMENT_WORK_SETTLED",{schemaVersion:"fulfillment-work-settlement/v1",workRef:work.ref,generation:work.generation,inputHash:work.inputHash,outputHash:contentHash(fact),fact,view:toView(state)}),snapshot=push(stateEventId(ref,state.version),"FULFILLMENT_STATE",{schemaVersion:"placement-fulfillment-state/v1",fulfillmentRef:ref,state});return{event,snapshot};};
 settle(request("OBSERVE_CURRENT_STATE"),{kind:"OBSERVATION_COMPLETED",pageState:initialPage,accountRoute:"FRESH_REGISTRATION",registrationPrefillReady:true,existingCredentialRef:null});const work=request("REGISTER"),admitted=await page("complete-source-admitted","/register",true),post=await page("complete-source-post","/profile",true,true);
 push(`fulfillment_sps_${nativeDigest({workRef:work.ref,observationId:admitted.observationId,executionStateHash:admitted.hashes.executionStateHash})}`,"STRUCTURED_PAGE_STATE",admitted);
 const mutationId="complete-source-mutation",credentialId="complete-source-credential",authStateRef="fulfillment_auth_"+createHash("sha256").update(`${ref}|${run.siteId}|${credentialId}`).digest("hex").slice(0,40),operation="REGISTRATION_SUBMIT",action=admitted.actions.find(a=>a.derivedIntent===operation)!,control=admitted.controls.find(c=>c.controlId===action.controlId)!;
 const mutation={id:mutationId,runId:run.id,conveyorAttemptId:attempt.id,siteId:run.siteId,cohortId:run.cohortId,fulfillmentRef:ref,writerId:"platform-mutation-admission",sourceLane:"VNEXT",policyVersion:"autonomous-vnext",operation,logicalMutationOrdinal:1,idempotencyKey:`mutation:${createHash("sha256").update(`${ref}:${operation}:1`).digest("hex")}`,budgetReservationId:"complete-source-budget",observationId:admitted.observationId,currentEvidenceHash:admitted.hashes.executionStateHash,contextGeneration:admitted.session.contextGeneration,targetLinkId:null,targetRef:null,subjectRef:`sps-action:${createHash("sha256").update(JSON.stringify({observationId:admitted.observationId,executionStateHash:admitted.hashes.executionStateHash,actionId:action.actionId,controlId:action.controlId,surfaceId:control.surfaceId,derivedIntent:action.derivedIntent,evidenceRefs:[...action.evidenceRefs].sort()})).digest("hex")}`};
 const credential={id:credentialId,runId:run.id,siteId:run.siteId,cohortId:run.cohortId,policyVersion:run.policyVersion,intentId:ref,mutationIntentId:mutationId,writerId:"platform-fulfillment-registration-resource",sourceLane:"VNEXT",status:"submitted"},prior=state,{event,snapshot}=settle(work,{kind:"REGISTRATION_COMPLETED",pageState:post,credentialRef:credentialId,authStateRef,mailboxLeaseRef:"complete-source-reservation",mutationIntentRef:mutationId,verificationRequired:false});
 expect(state.version===work.generation&&contentHash(canonicalFact(event.payload.fact,"REGISTER"))===event.payload.outputHash).toBe(true);expect(new FulfillmentReducer().reduce(prior,event.payload.fact).state).toEqual(snapshot.payload.state);
 return{run,attempt,events,work,event,snapshot,mutation,credential,authStateRef};
}
describe("complete canonical producer owns native auth and receipt capabilities",()=>{
 it("derives actual REG auth and receipt values from complete accepted/reducer ancestry",async()=>{
  const x=await completeRegistrationSource(),proofs=nativeEventProofs(x.events,[x.run],[x.mutation],[x.attempt],[x.credential]);
  for(const [event,path,value] of [[x.event,"root.fact.authStateRef",x.authStateRef],[x.event,"root.view.receiptId",x.snapshot.payload.state.receiptId],[x.snapshot,"root.state.authStateRef",x.authStateRef],[x.snapshot,"root.state.receiptId",x.snapshot.payload.state.receiptId]] as const){expect(value.length>0).toBe(true);const r=classifyShortCodeOccurrences(value,value,"",path,"PlatformRunEvent.payload",proofs.get(event.id));expect(r.leaks.length===0&&r.hashes.length===1).toBe(true);}
 });
 it.each(["fact","credential","version","view","path"])("refuses the actual source's wrong %s boundary",async kind=>{
  const x=await completeRegistrationSource(),value=x.authStateRef;let path="root.fact.authStateRef",event=x.event;
  if(kind==="fact"){x.event.payload.fact={...x.event.payload.fact,kind:"EMAIL_VERIFICATION_COMPLETED"};x.event.payload.outputHash=contentHash(x.event.payload.fact);}
  if(kind==="credential"){x.event.payload.fact={...x.event.payload.fact,credentialRef:"foreign"};x.event.payload.outputHash=contentHash(x.event.payload.fact);}
  if(kind==="version")x.snapshot.payload.state={...x.snapshot.payload.state,version:x.snapshot.payload.state.version+1};if(kind==="view")x.event.payload.view={...x.event.payload.view,ref:"foreign"};if(kind==="path"){x.event.payload.attached={authStateRef:value};path="root.attached.authStateRef";}
  const proofs=nativeEventProofs(x.events,[x.run],[x.mutation],[x.attempt],[x.credential]),r=classifyShortCodeOccurrences(value,value,"",path,"PlatformRunEvent.payload",proofs.get(event.id));expect(r.leaks.length===1&&r.hashes.length===0).toBe(true);
 });
});
