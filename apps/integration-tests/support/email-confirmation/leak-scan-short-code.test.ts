import { describe, expect, it } from "vitest";
import { classifyShortCodeOccurrences, scanDatabaseShortCode } from "./leak-scan";
import * as leakScan from "./leak-scan";
const CODE = "9357";
const HASH = `sha256:${"a".repeat(30)}${CODE}${"b".repeat(30)}`;
describe("three-group OTP transport same private predicates",()=>{
 it.each([4,5,6,7,8])("accepts valid ASCII length%i and retains its actual unknown value",async length=>{
  const code=CODE+"1".repeat(length-4);let queried=0,error:string|null=null,found:any;
  const db={$queryRawUnsafe:async(query:string)=>{queried++;return query.includes("information_schema.columns")?[{table_name:"Unknown",column_name:"text"}]:query.includes(" AS value ")?[{value:code}]:[];}};
  try{found=await scanDatabaseShortCode(db as never,code);}catch(e){error=e instanceof Error?e.message:"OTHER";expect(error==="SHORT_CODE_SCAN_SHAPE").toBe(true);}
  expect(error===null&&queried>0&&found?.findings.length===1&&found?.classifiedHashes.length===0).toBe(true);
 });
 it.each([CODE.slice(0,3),CODE+"1".repeat(5)," "+CODE,CODE+" ","+"+CODE,"\u0661\u0662\u0663\u0664"])("refuses invalid transport before any database read %#",async code=>{
  let calls=0;await expect(scanDatabaseShortCode({$queryRawUnsafe:async()=>{calls++;return[];}}as never,code)).rejects.toThrow("SHORT_CODE_SCAN_SHAPE");expect(calls).toBe(0);
 });
});
describe("three-group OTP exact suffix boundary",()=>{
 it.each(["\n","\r\n","\u2028","\u2029"])("refuses final line separator before database access %#",async suffix=>{
  let calls=0;const db={$queryRawUnsafe:async()=>{calls++;return[];}};
  await expect(scanDatabaseShortCode(db as never,CODE+suffix)).rejects.toThrow("SHORT_CODE_SCAN_SHAPE");expect(calls).toBe(0);
 });
});
describe("three-group numeric pure facts confer no source authority",()=>{
 it.each([["-1.000000","-1","-1","0".repeat(6)],["-0.100000","-0.1","-0.1","0".repeat(4)],["0.010000","0.01","0.01","0".repeat(4)]])("keeps exact signed/fractional native rendering math %#",(...args)=>{
  const facts=(leakScan as any).sqlNumericPaddingFacts(...args,12,6);expect(facts.exactRendering&&facts.canonicalNeedleAbsent&&facts.allMatchesInPadding).toBe(true);
 });
 it.each([4,5,6])("measures every overlapping padding span for fixed width%i",width=>{
  const facts=(leakScan as any).sqlNumericPaddingFacts("0.000000","0","0","0".repeat(width),12,6);
  expect(facts.exactRendering&&facts.canonicalNeedleAbsent&&facts.allMatchesInPadding&&facts.spans.length===7-width).toBe(true);
  const raw=classifyShortCodeOccurrences("0.000000","0".repeat(width),"","root","Cookie.value",facts);expect(raw.leaks.length===1&&raw.hashes.length===0).toBe(true);
 });
 it.each([
  ["10000.000000","10000","10000","0000",12,6],
  ["123456.000000","123456","123456","123456",12,6],
  ["0.000000","0","1","000000",12,6],
  ["0.000001","0","0","0000",12,6],
  ["NaN","NaN","NaN","0000",12,6],
  ["0.000000","0","0","0000",18,6],
  ["0.0000","0","0","0000",12,6],
  ["\"0.000000\"","0","0","0000",12,6],
  ["-0.000000","0","0","0000",12,6],
  ["0.000001","1e-6","1e-6","0000",12,6],
 ])("refuses nonexact/logical/mixed/lossy or unsupported scalar math %#",(...args)=>{
  const facts=(leakScan as any).sqlNumericPaddingFacts(...args);expect(!(facts.exactRendering&&facts.canonicalNeedleAbsent&&facts.allMatchesInPadding)).toBe(true);
 });
 it("does not coerce opaque primitive inputs into numeric evidence",()=>{
  let reads=0;const proxy=new Proxy({},{get(){reads++;throw Error("NUMERIC_GETTER_MUST_NOT_RUN");},getPrototypeOf(){reads++;throw Error("NUMERIC_GETTER_MUST_NOT_RUN");},ownKeys(){reads++;throw Error("NUMERIC_GETTER_MUST_NOT_RUN");}});
  const facts=(leakScan as any).sqlNumericPaddingFacts(proxy,"0","0","0".repeat(6),12,6);expect(!facts.exactRendering&&reads===0).toBe(true);
 });
});
describe("short-code leak scan distinguishes explicit generated hash fields", () => {
  it.each(["00000000-0000-4000-8000-000000009357",HASH.slice(7)])("retains arbitrary permission UUID/hash-family analogs without source proof %#",value=>{
    const r=classifyShortCodeOccurrences(value,CODE,"registryDigest","root","SitePermissionEvidence.registryDigest");
    expect(r).toEqual({leaks:["root"],hashes:[]});
    for(const source of ["Cookie.value","Unknown.registryDigest","SitePermissionEvidence.note"])expect(classifyShortCodeOccurrences(value,CODE,"","root",source).hashes.length).toBe(0);
  });
  it("retains canonical-looking hashes without a source proof, and catches code-capable fields", () => {
    const scan = classifyShortCodeOccurrences({ controls: [{ labelHash: HASH }], arbitrary: { hash: HASH }, accessibleName: HASH, path: `/status?code=${CODE}`, cookies: [{ name: "otp", value: CODE }, { name: "hash-looking-cookie", value: HASH }], nested: { text: CODE }, storage: [{ name: "otp", value: Buffer.from(CODE).toString() }] }, CODE, "", "root", "PlatformRunEvent.payload");
    expect(scan.hashes).toEqual([]);
    expect(scan.leaks).toEqual(["root.controls.0.labelHash", "root.arbitrary.hash", "root.accessibleName", "root.path", "root.cookies.0.value", "root.cookies.1.value", "root.nested.text", "root.storage.0.value"]);
  });
  it("does not classify a short or malformed hash as incidental", () => {
    expect(classifyShortCodeOccurrences({ labelHash: CODE, digest: `sha256:${CODE}` }, CODE).leaks).toHaveLength(2);
  });
  it("keeps planning references unknown without a producer proof", () => {
    const ref = `planning_attempt_${"a".repeat(22)}${CODE}${"b".repeat(22)}`;
    const found = classifyShortCodeOccurrences({ planningAttemptRef: ref, cookies: [{value:ref}], nested: { planningAttemptRef: ref } }, CODE, "", "root", "PlatformRunEvent.payload");
    expect(found.hashes).toEqual([]);
    expect(found.leaks).toEqual(["root.planningAttemptRef", "root.cookies.0.value", "root.nested.planningAttemptRef"]);
  });

  it("classifies the exact frozen SPS event ID only in PlatformRunEvent.id", () => {
    const id = `fulfillment_sps_${"a".repeat(22)}${CODE}${"b".repeat(22)}`;
    expect(classifyShortCodeOccurrences(id, CODE, "id", "root", "PlatformRunEvent.id").hashes).toEqual(["root"]);
    expect(classifyShortCodeOccurrences(id, CODE, "value", "root", "Cookie.value").leaks).toEqual(["root"]);
    expect(classifyShortCodeOccurrences(id, CODE, "", "root", "Unknown.id").leaks).toEqual(["root"]);
    expect(classifyShortCodeOccurrences(`arbitrary_${id}`, CODE, "id", "root", "PlatformRunEvent.id").leaks).toEqual(["root"]);
  });

  it("does not exempt a nested canonical-looking suffix", () => {
    const found = classifyShortCodeOccurrences({ nested: { fact: { pageState: { controls: [{ labelHash: HASH }] } } } }, CODE, "", "root", "PlatformRunEvent.payload");
    expect(found.hashes.length).toBe(0); expect(found.leaks.length).toBe(1);
  });
  it("does not interpret a dotted property name as canonical structure", () => {
    const found = classifyShortCodeOccurrences({ "fact.pageState": { controls: [{ labelHash: HASH }] } }, CODE, "", "root", "PlatformRunEvent.payload");
    expect(found.hashes.length).toBe(0); expect(found.leaks.length).toBe(1);
  });
  it("scans unknown property keys and never echoes the matched key", () => {
    const found = classifyShortCodeOccurrences({ nested: { [`key-${CODE}`]: "ordinary" } }, CODE);
    expect(found.leaks.length).toBe(1); expect(JSON.stringify(found).includes(CODE)).toBe(false);
  });
  it("does not parse an unknown JSON string into an exempt canonical object", () => {
    const found = classifyShortCodeOccurrences(JSON.stringify({ fact: { pageState: { controls: [{ labelHash: HASH }] } } }), CODE, "", "root", "PlatformRunEvent.payload");
    expect(found.hashes.length).toBe(0); expect(found.leaks.length).toBe(1);
  });
  it("treats unknown scalar and non-plain serialized matches as leaks", () => {
    expect(classifyShortCodeOccurrences(Number(CODE), CODE).leaks.length).toBe(1);
    class Unknown { toJSON() { return CODE; } }
    expect(classifyShortCodeOccurrences(new Unknown(), CODE).leaks.length).toBe(1);
  });

  it("does not exempt literal dotted canonical keys or numeric object keys", () => {
    for (const value of [{ "controls.0.labelHash": HASH }, {controls:{"0":{labelHash:HASH}}}]) {
      const found = classifyShortCodeOccurrences(value, CODE, "", "root", "PlatformRunEvent.payload");
      expect(found.hashes.length).toBe(0); expect(found.leaks.length).toBe(1);
    }
  });
  it("retains an SQL-proven raw match when its returned representation cannot be classified", async () => {
    const prisma = { $queryRawUnsafe: async (query:string) => query.includes("information_schema.columns") ? [{table_name:"Unknown",column_name:"text"}] : query.includes(" AS value ") ? [{value:{}}] : [] };
    expect((await scanDatabaseShortCode(prisma as never, CODE)).findings.length).toBe(1);
  });

  it.each([
    ["EvidenceQualification.qualificationHash", HASH.slice(7), HASH.slice(7)],
    ["AcceptedEvidenceManifest.packages", [{qualificationHash:HASH.slice(7)}], HASH.slice(7)],
    ["PlatformRunEvent.payload", {planned:{plan:{planId:`plan:${HASH.slice(7)}`}}}, `plan:${HASH.slice(7)}`],
    ["PlatformRunEvent.payload", {view:{receiptId:`receipt:${HASH.slice(7,55)}`}}, `receipt:${HASH.slice(7,55)}`],
    ["PlatformRunEvent.payload", {state:{receiptId:`receipt:${HASH.slice(7,55)}`}}, `receipt:${HASH.slice(7,55)}`],
  ] as const)("audited generated field without context pair %#", (source, value, leaf) => {
    expect(classifyShortCodeOccurrences(value, CODE, "", "root", source).hashes.length).toBe(0);
    expect(classifyShortCodeOccurrences({nested:value}, CODE, "", "root", source).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(value, CODE, "", "root", "Unknown.source").leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences({cookies:[{value:leaf}]}, CODE, "", "root", "PlatformRunEvent.payload").leaks.length).toBe(1);
  });

  it.each([
    ["VNextAdapterCandidateDraft.contract", {routes:{REGISTRATION:[{evidenceReferenceId:`evidence:${HASH.slice(7)}`}]}} , `evidence:${HASH.slice(7)}`],
    ["VNextAdapterCandidateDraft.validation", {usedEvidenceReferenceIds:[`evidence:${HASH.slice(7)}`]}, `evidence:${HASH.slice(7)}`],
    ["VNextAdapterCandidateDraft.contract", {candidateRef:`adapter-candidate-draft:${HASH.slice(7)}`}, `adapter-candidate-draft:${HASH.slice(7)}`],
  ] as const)("audited evidence/candidate reference without context pair %#", (source,value,leaf) => {
    expect(classifyShortCodeOccurrences(value,CODE,"","root",source).hashes.length).toBe(0);
    expect(classifyShortCodeOccurrences({nested:value},CODE,"","root",source).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(value,CODE,"","root","Unknown.source").leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences({cookies:[{value:leaf}]},CODE,"","root",source).leaks.length).toBe(1);
  });
  it("does not exempt another route or numeric object/literal dotted evidence-ref positions", () => {
    const leaf=`evidence:${HASH.slice(7)}`;
    for (const value of [{routes:{LOGIN:[{evidenceReferenceId:leaf}]}}, {routes:{REGISTRATION:{"0":{evidenceReferenceId:leaf}}}}, {"routes.REGISTRATION.0.evidenceReferenceId":leaf}]) {
      const found=classifyShortCodeOccurrences(value,CODE,"","root","VNextAdapterCandidateDraft.contract");
      expect(found.hashes.length).toBe(0); expect(found.leaks.length).toBe(1);
    }
  });

  it.each([
    ["VNextAdapterCandidateDraft.candidateRef", `adapter-candidate-draft:${HASH.slice(7)}`],
    ["AuditEvent.metadata", {candidateRef:`adapter-candidate-draft:${HASH.slice(7)}`}],
    ["PlacementConveyor.policy", {routeFence:{candidateRef:`adapter-candidate-draft:${HASH.slice(7)}`}}],
    ["PlacementConveyorAttempt.blockerDetail", {candidateRef:`adapter-candidate-draft:${HASH.slice(7)}`}],
  ] as const)("audited candidate reference copy without context pair %#", (source,value) => {
    expect(classifyShortCodeOccurrences(value,CODE,"","root",source).hashes.length).toBe(0);
    expect(classifyShortCodeOccurrences({nested:value},CODE,"","root",source).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(value,CODE,"","root","Unknown.source").leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences({cookies:[{value:`adapter-candidate-draft:${HASH.slice(7)}`}]},CODE,"","root",source).leaks.length).toBe(1);
  });

  it.each([
    ["PlatformRunEvent.id", `work_${HASH.slice(7,55)}`, `work_${HASH.slice(7,55)}`],
    ["PlatformRunEvent.payload", {work:{ref:`work_${HASH.slice(7,55)}`}}, `work_${HASH.slice(7,55)}`],
    ["PlatformRunEvent.payload", {workRef:`work_${HASH.slice(7,55)}`}, `work_${HASH.slice(7,55)}`],
    ["PlatformRunEvent.payload", {fact:{authStateRef:`fulfillment_auth_${HASH.slice(7,47)}`}}, `fulfillment_auth_${HASH.slice(7,47)}`],
    ["PlatformRunEvent.payload", {state:{authStateRef:`fulfillment_auth_${HASH.slice(7,47)}`}}, `fulfillment_auth_${HASH.slice(7,47)}`],
  ] as const)("audited work/auth reference pair %#", (source,value,leaf) => {
    expect(classifyShortCodeOccurrences(value,CODE,"","root",source).hashes.length).toBe(source === "PlatformRunEvent.id" ? 1 : 0);
    expect(classifyShortCodeOccurrences({nested:value},CODE,"","root",source).leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences(value,CODE,"","root","Unknown.source").leaks.length).toBe(1);
    expect(classifyShortCodeOccurrences({origins:[{localStorage:[{value:leaf}]}]},CODE,"","root",source).leaks.length).toBe(1);
  });

});

// Auth-state history oracle: exactly one leaf (an own finite-number cookie `expires` in storageState.cookies) is left
// out. Fixed inputs only; IN_WINDOW is a Chromium-shaped epoch-seconds expiry inside 1793570000..1793579999.
describe("auth-state history scan leaves out only a numeric cookie expiry", () => {
  const IN_WINDOW = 1793574366.25;
  const OUT_OF_WINDOW = 1793491200.5;
  const cookie = (extra: Record<string, unknown> = {}) => ({ name: "fixture_session", value: "opaque", domain: "otp.test", path: "/", expires: IN_WINDOW, httpOnly: true, secure: true, sameSite: "Lax", ...extra });
  const entry = (cookies: unknown[], origins: unknown[] = []) => ({ fulfillmentRef: "f-1", siteId: "s-1", credentialRef: "c-1", contextGeneration: 1, storageState: { cookies, origins } });
  const scan = (history: unknown[]) => leakScan.scanText("auth-state-store", leakScan.authStateHistoryScanText(history), [CODE]);

  it("keeps the generic stored-code finding for a Proxy list intercepting map", () => {
    let mapReads = 0;
    const cookies = new Proxy([cookie({ value: CODE, expires: OUT_OF_WINDOW })], { get(target, key, receiver) {
      if (key === "map") { mapReads += 1; return () => []; }
      return Reflect.get(target, key, receiver);
    } });
    const history = [entry(cookies)];
    expect(leakScan.scanText("auth-state-store", JSON.stringify(history), [CODE])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(scan(history)).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(mapReads).toBe(0);
  });

  it("does not execute an own cookie-list map override that hides a real stored code", () => {
    const cookies = [cookie({ value: CODE })];
    let overrideCalls = 0;
    Object.defineProperty(cookies, "map", { value: () => { overrideCalls += 1; return []; } });
    const history = [entry(cookies)];
    expect(leakScan.scanText("auth-state-store", JSON.stringify(history), [CODE])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(scan(history)).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(overrideCalls).toBe(0);
  });

  it("no longer reports an in-window numeric expiry that the raw serialization does report", () => {
    const history = [entry([cookie(), cookie({ name: "fixture_csrf" })])];
    expect(leakScan.scanText("auth-state-store", JSON.stringify(history), [CODE])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(scan(history)).toEqual([]);
  });

  it("keeps an out-of-window numeric expiry and a session cookie (-1) clean either way", () => {
    expect(scan([entry([cookie({ expires: OUT_OF_WINDOW }), cookie({ expires: -1 })])])).toEqual([]);
  });

  it.each([
    ["cookie value", entry([cookie({ value: `x${CODE}y` })])],
    ["cookie name", entry([cookie({ name: `otp_${CODE}` })])],
    ["cookie domain", entry([cookie({ domain: `${CODE}.otp.test` })])],
    ["cookie path", entry([cookie({ path: `/${CODE}` })])],
    ["string expires", entry([cookie({ expires: String(IN_WINDOW) })])],
    ["object expires", entry([cookie({ expires: { at: IN_WINDOW } })])],
    ["same number under another cookie key", entry([cookie({ size: IN_WINDOW })])],
    ["unknown cookie field", entry([cookie({ partitionKey: `k${CODE}` })])],
    ["localStorage value", entry([cookie({ expires: OUT_OF_WINDOW })], [{ origin: "https://otp.test", localStorage: [{ name: "n", value: CODE }] }])],
    ["history field outside storageState", { ...entry([cookie({ expires: OUT_OF_WINDOW })]), credentialRef: `c-${CODE}` }],
  ])("still reports the code in the %s", (_label, item) => {
    expect(scan([item])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
  });

  it("serializes a non-plain history entry, storage state or cookie whole (stricter)", () => {
    class CookieRecord { constructor(readonly name: string, readonly expires: number) {} }
    const getterCookie = Object.defineProperty({ name: "g" }, "expires", { enumerable: true, get: () => IN_WINDOW });
    expect(scan([entry([new CookieRecord("c", IN_WINDOW)])])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(scan([entry([getterCookie])])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(scan([{ ...entry([]), storageState: { cookies: { 0: cookie() }, origins: [] } }])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
    expect(scan([{ toJSON: () => entry([cookie()]) }])).toEqual([{ surface: "auth-state-store", needle: 0 }]);
  });
});
