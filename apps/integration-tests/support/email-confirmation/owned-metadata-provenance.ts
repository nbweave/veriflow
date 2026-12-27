import { createSiteEvidencePackage } from "../../../api/src/platform/platform-research-batch-evidence.ts";
import { createHash } from "node:crypto";
import { parseCanonicalStructuredPageState, EMAIL_VERIFICATION_SHAPES } from "../../../../packages/shared/dist/index.js";
import { retainedRegistrationPlan } from "./registration-plan-provenance.ts";
import { fulfillmentReferenceContext, sourceRecords, sourceEventRecords, sourceDataDescriptors } from "./fulfillment-reference-provenance.ts";
import { stableSerialize } from "../../../api/src/platform/platform-domain.ts";
import { nativeEventProofs, isNativeEventCell } from "./native-event-provenance.ts";
// Source-bound test witnesses: these are exact calculations/equalities, not a hash-shaped-text allowlist.
export type OwnedMetadataProof = Readonly<{
    source: string;
    cells: ReadonlyMap<string, string>;
}>;
const authority = new WeakMap<object, Readonly<{ source: string; cells: ReadonlyMap<string, string> }>>();
export function isOwnedMetadataProof(value: unknown): value is OwnedMetadataProof { return Boolean(value && typeof value === "object" && authority.has(value as object)); }
export function isOwnedMetadataCell(value: unknown, source: string, path: string, cell: string): boolean {
    if (!isOwnedMetadataProof(value)) return false;
    const proof = authority.get(value)!;
    return proof.source === source && proof.cells.get(path) === cell;
}
function sorted(value: any): any { if (Array.isArray(value))
    return value.map(sorted); if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])); return value; }
export const metadataDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(sorted(value))).digest("hex");
const object = (v: any) => Boolean(v && typeof v === "object" && !Array.isArray(v));
/** The AnonymousSiteEnrichment sanitization versions whose HTTP rows this harness recomputes (RULINGS.md section 4
 * "07": active v4; v2 and v3 stay accepted; v5 is rejected). Kept as its own literal list, not imported from the
 * product; owned-metadata-provenance.test.ts pins it against the product's accepted list. */
export const OWNED_HTTP_SANITIZATION_VERSIONS = Object.freeze(["anonymous-enrichment-v2", "anonymous-enrichment-v3", "anonymous-enrichment-v4"] as const);

/** Complete fixture-only permission producer. This intentionally replaces the future loopback seed's arbitrary
 * UUID, not a production registry recipe. All digest inputs survive in the exact permission/Site projection. */
export function fixturePermissionData(siteId: string, domain: string) {
    if (arguments.length !== 2 || typeof siteId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/u.test(siteId)
        || typeof domain !== "string" || domain.length > 253
        || !/^(?:[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+test$/u.test(domain))
        throw new Error("FIXTURE_PERMISSION_INPUT_INVALID");
    const scope = ["automation:execute", "content:publish"];
    Object.freeze(scope);
    const permission = Object.freeze({ siteId, evidenceType: "synthetic", evidenceReference: `synthetic:${domain}`,
        registrySource: "ec-loopback-fixture", registryRow: 1, scope });
    const canonical = { schemaVersion: "email-confirmation-fixture-permission/v1", domain, permission };
    return Object.freeze({ ...permission, registryDigest: createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex") });
}
const fixturePermissionDefaults = Object.freeze({ documentHash: null, validUntil: null, revokedAt: null, note: null,
    appliedByUserId: null, writerId: "legacy:SitePermissionEvidence", sourceLane: "LEGACY", intentId: null,
    runId: null, cohortId: null, policyVersion: null, mutationIntentId: null, ownershipChallengeId: null });

export type OwnedMetadataRows = {
    candidates: any[];
    sites?: any[];
    observations: any[];
    packages: any[];
    qualifications: any[];
    manifests: any[];
    audits: any[];
    conveyors: any[];
    attempts: any[];
    mutations: any[];
    budgets: any[];
    nativeEvents?: any[];
    nativeRuns?: any[];
    credentialMetadata?: any[];
    mailboxLeases?: any[];
    mailboxAllocations?: any[];
    mailReservations?: any[];
    mailLifecycles?: any[];
    permissions?: any[];
};
export function ownedMetadataProofs(rows: OwnedMetadataRows): Map<string, OwnedMetadataProof> {
    // Capture each own-data record before any predicate. Unreadable sources grant nothing; one bad record does
    // not prevent independently readable sources from receiving their exact private leaf capabilities.
    const supplied = sourceDataDescriptors(rows) ?? {};
    const take = (key: keyof OwnedMetadataRows) => sourceRecords<any>(Object.hasOwn(supplied[key] ?? {}, "value") ? supplied[key]!.value ?? [] : []);
    rows = { candidates:take("candidates"), sites:take("sites"), observations:take("observations"), packages:take("packages"), qualifications:take("qualifications"), manifests:take("manifests"), audits:take("audits"), conveyors:take("conveyors"), attempts:take("attempts"), mutations:take("mutations"), budgets:take("budgets"), nativeEvents:sourceEventRecords(Object.hasOwn(supplied.nativeEvents??{},"value")?supplied.nativeEvents!.value??[]:[]), nativeRuns:take("nativeRuns"), credentialMetadata:take("credentialMetadata"), mailboxLeases:take("mailboxLeases"), mailboxAllocations:take("mailboxAllocations"), mailReservations:take("mailReservations"), mailLifecycles:take("mailLifecycles"), permissions:take("permissions") };
    const result = new Map<string, OwnedMetadataProof>();
    const pending = new Map<string, { source: string; cells: Map<string, string> }>();
    const add = (source: string, id: string, path: string, value: unknown) => {
        if (typeof value !== "string") return;
        const key = source + "|" + id;
        let proof = pending.get(key);
        if (!proof) { proof = { source, cells: new Map() }; pending.set(key, proof); }
        proof.cells.set(path, value);
    };
    const observations = new Map(rows.observations.map(row => [row.id, row]));
    const targetValid = (target: any) => {
        if (!object(target) || target.observationMode !== "http" || typeof target.evidenceHash !== "string")
            return false;
        const body: any = { pageUrl: target.pageUrl, targetType: target.targetType, observationMode: "http", observedAt: target.observedAt };
        const keys = target.targetType === "field" ? ["formIndex", "tag", "type", "name", "id", "label", "placeholder", "cssHint"] : target.targetType === "button" ? ["formIndex", "role", "tag", "type", "visibleText"] : target.targetType === "link" ? ["role", "visibleText"] : [];
        if (!keys.length)
            return false;
        for (const key of keys)
            body[key] = target[key];
        return /^[a-f0-9]{64}$/u.test(target.evidenceHash) && createHash("sha256").update(JSON.stringify(body)).digest("hex") === target.evidenceHash;
    };
    for (const row of rows.observations) {
        for (const [i, target] of (Array.isArray(row.observedTargets) ? row.observedTargets : []).entries())
            if (targetValid(target))
                add("AnonymousSiteEnrichment.observedTargets", row.id, `root.${i}.evidenceHash`, target.evidenceHash);
        for (const [i, page] of (Array.isArray(row.pageSummaries) ? row.pageSummaries : []).entries())
            for (const [j, target] of (Array.isArray(page.controls) ? page.controls : []).entries())
                if (targetValid(target))
                    add("AnonymousSiteEnrichment.pageSummaries", row.id, `root.${i}.controls.${j}.evidenceHash`, target.evidenceHash);
    }
    const packageById = new Map(rows.packages.map(row => [row.id, row]));
    const generatedPackages = new Map<string, any>();
    for (const row of rows.packages) {
        if (row.schemaVersion !== "site-evidence-package-v1" || !Array.isArray(row.facts))
            continue;
        const canonicalPackage = { schemaVersion: row.schemaVersion, domain: row.domain, resultId: row.resultId,
            terminalStatus: row.terminalStatus, visitedUrls: row.visitedUrls, redirects: row.redirects, facts: row.facts, counters: row.counters };
        let generated: ReturnType<typeof createSiteEvidencePackage> | null = null;
        try {
            if (row.terminalStatus === "EVIDENCE_READY" && Array.isArray(row.visitedUrls) && Array.isArray(row.redirects) && object(row.counters))
                generated = createSiteEvidencePackage({domain:row.domain,resultId:row.resultId,terminalStatus:row.terminalStatus,
                    visitedUrls:row.visitedUrls,redirects:row.redirects,counters:row.counters,
                    facts:row.facts.map(({evidenceHash,...fact}:any)=>fact)});
        } catch { /* Invalid producer input grants no generated-package or generated-fact witness. */ }
        // The full frozen producer normalizes URLs/domain, deduplicates visited URLs and sanitizes values before
        // hashing. A regenerated G paired with a different raw body is not canonical producer output either.
        if (generated && JSON.stringify(sorted(generated)) === JSON.stringify(sorted({...canonicalPackage,packageHash:row.packageHash}))) {
            generatedPackages.set(row.id, row); add("SiteEvidencePackage.packageHash", row.id, "root", row.packageHash);
        }
        for (const [i, fact] of row.facts.entries()) {
            if (!object(fact))
                continue;
            const body = { kind: fact.kind, url: fact.url, value: fact.value, provenance: fact.provenance };
            if (!generated?.facts[i] || JSON.stringify(sorted(fact)) !== JSON.stringify(sorted(generated.facts[i])) || metadataDigest(body) !== fact.evidenceHash)
                continue;
            add("SiteEvidencePackage.facts", row.id, `root.${i}.evidenceHash`, fact.evidenceHash);
            // Inner value.evidenceHash is untrusted unless it is the exact native observed target of this fact/site.
            const observation = observations.get(fact.provenance?.sourceId);
            const target = (Array.isArray(observation?.observedTargets) ? observation.observedTargets : []).find((candidate: any) => targetValid(candidate) && candidate.evidenceHash === fact.value?.evidenceHash && candidate.pageUrl === fact.url && candidate.formIndex === fact.value?.formIndex);
            if (observation && (() => { try {
                return new URL(observation.sourceUrl).hostname === row.domain;
            }
            catch {
                return false;
            } })() && fact.provenance?.mode === "http" && target)
                add("SiteEvidencePackage.facts", row.id, `root.${i}.value.evidenceHash`, target.evidenceHash);
        }
    }
    const validQualifications = new Map<string, any>();
    for (const row of rows.qualifications) {
        const body = { schemaVersion: "evidence-qualification-v1", packageId: row.packageId, packageHash: row.packageHash, domain: row.domain, verdict: row.verdict, reasonCode: row.reasonCode,
            ...(row.reasonDetail ? { reasonDetail: row.reasonDetail } : {}), extractorVersion: row.extractorVersion, validatorRevision: row.validatorRevision,
            ...(row.sourceContentHash ? { sourceContentHash: row.sourceContentHash } : {}), ...(row.sourceIdentity ? { sourceIdentity: row.sourceIdentity } : {}),
            ...(row.supersedingPackageId ? { supersedingPackageId: row.supersedingPackageId, supersedingPackageHash: row.supersedingPackageHash } : {}),
            ...(row.runId ? { runId: row.runId } : {}), ...(row.stepRunId ? { stepRunId: row.stepRunId } : {}), ...(row.decisionProvenance ? { decisionProvenance: row.decisionProvenance } : {}) };
        if (metadataDigest(body) === row.qualificationHash) {
            validQualifications.set(row.id, row);
            add("EvidenceQualification.qualificationHash", row.id, "root", row.qualificationHash);
            const pkg = generatedPackages.get(row.packageId);
            if (row.verdict === "ACCEPTED" && pkg?.packageHash === row.packageHash && pkg.domain === row.domain)
                add("EvidenceQualification.packageHash", row.id, "root", pkg.packageHash);
        }
    }
    for (const row of rows.manifests) {
        if (row.schemaVersion !== "accepted-evidence-manifest-v1" || !Array.isArray(row.packages))
            continue;
        if (metadataDigest({ schemaVersion: row.schemaVersion, domain: row.domain, packages: row.packages }) !== row.manifestHash)
            continue;
        for (const [i, entry] of row.packages.entries()) {
            const qualification = validQualifications.get(entry.qualificationId);
            const pkg = packageById.get(entry.packageId);
            if (qualification?.verdict === "ACCEPTED" && qualification.domain === row.domain && qualification.packageId === entry.packageId && qualification.packageHash === entry.packageHash && qualification.qualificationHash === entry.qualificationHash && pkg?.packageHash === entry.packageHash)
                { add("AcceptedEvidenceManifest.packages", row.id, `root.${i}.qualificationHash`, entry.qualificationHash);
                  if (generatedPackages.get(entry.packageId)?.packageHash === entry.packageHash)
                      add("AcceptedEvidenceManifest.packages", row.id, `root.${i}.packageHash`, entry.packageHash); }
        }
    }
    const validCandidates = new Map<string, any>();
    for (const row of rows.candidates) {
        const input = row.contract;
        if (!object(input) || input.schemaVersion !== "vnext-adapter-candidate-draft/v1" || !Array.isArray(input.source?.packages) || !object(input.routes))
            continue;
        const { candidateHash, candidateRef, ...body } = input;
        const hash = `sha256:${metadataDigest(body)}`;
        const ref = `adapter-candidate-draft:${metadataDigest({ ...body, candidateHash: hash })}`;
        if (candidateHash !== hash || candidateRef !== ref || row.candidateRef !== ref)
            continue;
        validCandidates.set(row.id, row);
        const manifest = rows.manifests.find(m => m.id === input.source.acceptedEvidenceManifestId && m.schemaVersion === "accepted-evidence-manifest-v1"
            && m.domain === input.exactDomain && m.manifestHash === input.source.manifestHash && Array.isArray(m.packages)
            && metadataDigest({schemaVersion:m.schemaVersion,domain:m.domain,packages:m.packages}) === m.manifestHash);
        for (const [i, entry] of input.source.packages.entries()) {
            const pkg = generatedPackages.get(entry?.id);
            if (pkg?.packageHash !== entry?.packageHash || pkg.domain !== input.exactDomain || !manifest
                || !(rows.sites ?? []).some(site => site.id === row.siteId && site.domain === input.exactDomain)) continue;
            const member = manifest.packages.find((v: any) => v.packageId === pkg.id && v.packageHash === pkg.packageHash);
            const qualification = validQualifications.get(member?.qualificationId);
            if (qualification?.verdict === "ACCEPTED" && qualification.packageId === pkg.id && qualification.packageHash === pkg.packageHash
                && qualification.domain === input.exactDomain && qualification.qualificationHash === member.qualificationHash)
                add("VNextAdapterCandidateDraft.contract", row.id, `root.source.packages.${i}.packageHash`, pkg.packageHash);
        }
        add("VNextAdapterCandidateDraft.candidateRef", row.id, "root", ref);
        add("VNextAdapterCandidateDraft.contract", row.id, "root.candidateRef", ref);
        // Reconstruct exact generated evidence IDs from the selected, hash-matched package facts in the source snapshot.
        const packages = input.source.packages.map((entry: any) => { const pkg = packageById.get(entry?.id); return pkg?.packageHash === entry?.packageHash && pkg.domain === input.exactDomain && Array.isArray(pkg.facts) ? pkg : null; });
        if (!packages.length || packages.some((pkg: any) => pkg === null))
            continue;
        const all = packages.sort((a: any, b: any) => a.packageHash.localeCompare(b.packageHash)).flatMap((pkg: any) => pkg.facts.map((fact: any) => ({ ...fact, sourcePackageHash: pkg.packageHash })));
        const unique = new Map<string, any>();
        for (const fact of all)
            unique.set(JSON.stringify(sorted({ kind: fact.kind, url: fact.url, value: fact.value, evidenceHash: fact.evidenceHash, provenance: fact.provenance, sourcePackageHash: fact.sourcePackageHash })), fact);
        const facts = [...unique.values()].sort((a, b) => JSON.stringify(sorted(a)).localeCompare(JSON.stringify(sorted(b))));
        const refs = new Set(facts.map((fact, ordinal) => `evidence:${metadataDigest({ ordinal, packageHash: fact.sourcePackageHash, factHash: fact.evidenceHash, sourceEvidenceHash: typeof fact.value?.evidenceHash === "string" ? fact.value.evidenceHash : null, kind: fact.kind, url: fact.url, formIndex: Number.isInteger(fact.value?.formIndex) && fact.value.formIndex >= 0 ? fact.value.formIndex : null, provenance: fact.provenance })}`));
        for (const [i, action] of (Array.isArray(input.routes.REGISTRATION) ? input.routes.REGISTRATION : []).entries())
            if (refs.has(action?.evidenceReferenceId))
                add("VNextAdapterCandidateDraft.contract", row.id, `root.routes.REGISTRATION.${i}.evidenceReferenceId`, action.evidenceReferenceId);
        for (const [i, ref] of (Array.isArray(row.validation?.usedEvidenceReferenceIds) ? row.validation.usedEvidenceReferenceIds : []).entries())
            if (refs.has(ref))
                add("VNextAdapterCandidateDraft.validation", row.id, `root.usedEvidenceReferenceIds.${i}`, ref);
    }
    for (const row of rows.audits) {
        if (row.action !== "vnext_adapter_candidate_approved_for_project_canary" || row.entity !== "VNextAdapterCandidateDraft")
            continue;
        const candidate = validCandidates.get(row.entityId);
        if (candidate && row.metadata?.candidateRef === candidate.candidateRef && row.metadata?.siteId === candidate.siteId)
            add("AuditEvent.metadata", row.id, "root.candidateRef", candidate.candidateRef);
    }
    for (const row of rows.conveyors) {
        const fence = row.policy?.routeFence;
        const candidate = validCandidates.get(fence?.candidateId);
        if (candidate && candidate.candidateRef === fence.candidateRef && fence.candidateHash === candidate.contract.candidateHash && rows.attempts.some(attempt => attempt.conveyorId === row.id && attempt.siteId === candidate.siteId && attempt.domain === candidate.contract.exactDomain))
            add("PlacementConveyor.policy", row.id, "root.routeFence.candidateRef", candidate.candidateRef);
    }
    for (const row of rows.attempts) {
        const fence = row.blockerDetail;
        const candidate = validCandidates.get(fence?.candidateId);
        if (candidate && candidate.candidateRef === fence.candidateRef && candidate.siteId === row.siteId && candidate.contract.exactDomain === row.domain)
            add("PlacementConveyorAttempt.blockerDetail", row.id, "root.candidateRef", candidate.candidateRef);
    }
    for (const row of rows.mutations)
        if (row.dispatchReceiptRef === `dispatch:${createHash("sha256").update(row.id).digest("hex")}`)
            add("PlacementMutationIntent.dispatchReceiptRef", row.id, "root", row.dispatchReceiptRef);
    const references = fulfillmentReferenceContext(rows.nativeEvents ?? [], rows.nativeRuns ?? [], rows.attempts, rows.mutations, rows.credentialMetadata ?? []);
    const nativeProofs = nativeEventProofs(rows.nativeEvents ?? [], rows.nativeRuns ?? [], rows.mutations, rows.attempts, rows.credentialMetadata ?? [], {candidates:rows.candidates,conveyors:rows.conveyors});
    const equal = (a:unknown,b:unknown) => stableSerialize(a) === stableSerialize(b);
    // Reconstruct the entire selected accepted aggregation and site-state snapshot. A canonical candidate hash
    // or an equal opaque input is not a source witness: the immutable native owner and exact policy fence must
    // select this draft, manifest and all accepted physical package/qualification identities.
    for (const candidate of validCandidates.values()) {
        const contract=candidate.contract, source=contract.source;
        const owners=[...references.registrationCredentials.values()].filter(owner=>{
            const detail=owner.binding.attempt.blockerDetail;
            const conveyor=rows.conveyors.filter(c=>c.id===owner.binding.attempt.conveyorId);
            const fence=conveyor.length===1?conveyor[0].policy?.routeFence:null;
            return owner.binding.run.siteId===candidate.siteId && owner.binding.intent.domain===contract.exactDomain
                && detail?.candidateId===candidate.id && detail.candidateRef===candidate.candidateRef && detail.candidateHash===contract.candidateHash
                && fence?.candidateId===candidate.id && fence.candidateRef===candidate.candidateRef && fence.candidateHash===contract.candidateHash;
        });
        if(owners.length!==1 || (rows.sites??[]).filter(site=>site.id===candidate.siteId&&site.domain===contract.exactDomain).length!==1)continue;
        const manifests=rows.manifests.filter(m=>m.id===source.acceptedEvidenceManifestId);
        if(manifests.length!==1)continue;const manifest=manifests[0];
        if(candidate.acceptedEvidenceManifestId!==manifest.id||candidate.manifestHash!==manifest.manifestHash
            ||manifest.domain!==contract.exactDomain||manifest.schemaVersion!=="accepted-evidence-manifest-v1"||source.manifestHash!==manifest.manifestHash
            ||!Array.isArray(manifest.packages)||!manifest.packages.length)continue;
        const entries=manifest.packages, selected:any[]=[];
        if(["packageId","packageHash","qualificationId","qualificationHash"].some(key=>new Set(entries.map((e:any)=>e[key])).size!==entries.length)
            ||metadataDigest({schemaVersion:manifest.schemaVersion,domain:manifest.domain,packages:entries})!==manifest.manifestHash)continue;
        const ordered=[...entries].sort((a:any,b:any)=>(a.packageHash+"\0"+a.packageId).localeCompare(b.packageHash+"\0"+b.packageId));
        if(!equal(entries,ordered))continue;
        for(const entry of entries){
            const packages=rows.packages.filter(p=>p.id===entry.packageId),qualifications=rows.qualifications.filter(q=>q.id===entry.qualificationId);
            if(packages.length!==1||qualifications.length!==1)break;
            const pkg=generatedPackages.get(packages[0].id),q=validQualifications.get(qualifications[0].id);
            if(!pkg||!q||q.verdict!=="ACCEPTED"||q.domain!==manifest.domain||q.packageId!==pkg.id||q.packageHash!==pkg.packageHash
                ||q.qualificationHash!==entry.qualificationHash||pkg.packageHash!==entry.packageHash||pkg.domain!==manifest.domain)break;
            selected.push(pkg);
        }
        if(selected.length!==entries.length)continue;
        try {
            const {aggregate,snapshot}=completeSource.aggregateSnapshot(manifest.domain,selected,{id:manifest.id,manifestHash:manifest.manifestHash});
            if(candidate.snapshotHash!==snapshot.snapshotHash||source.snapshotHash!==snapshot.snapshotHash
                ||source.aggregatePackageHash!==aggregate.packageHash||!equal(source.packages,snapshot.source.aggregation.packages))continue;
            add("VNextAdapterCandidateDraft.snapshotHash",candidate.id,"root",snapshot.snapshotHash);
            add("VNextAdapterCandidateDraft.contract",candidate.id,"root.source.snapshotHash",snapshot.snapshotHash);
            add("VNextAdapterCandidateDraft.contract",candidate.id,"root.source.aggregatePackageHash",aggregate.packageHash);
            for(const pkg of selected){
                // This exact autonomous HTTP branch has one retained observation. No arbitrary source-id/hash
                // search, permission branch, timestamp recovery, private transaction-now or current eligibility.
                if(!Array.isArray(pkg.provenance?.sourceIds)||pkg.provenance.sourceIds.length!==1)continue;
                const sources=rows.observations.filter(o=>o.id===pkg.provenance.sourceIds[0]);if(sources.length!==1)continue;
                const observation=sources[0];
                if(!(observation.observedAt instanceof Date)||!Number.isFinite(observation.observedAt.getTime())||observation.siteId!==candidate.siteId
                    ||observation.blockedReason!==null||new URL(observation.sourceUrl).hostname!==contract.exactDomain)continue;
                const aggregateInput=completeSource.reconstructHttpAggregate(observation);
                if(createHash("sha256").update(JSON.stringify(aggregateInput)).digest("hex")!==observation.contentHash)continue;
                const output=completeSource.autonomousHttp({id:candidate.siteId,domain:contract.exactDomain},observation);
                if(!equal(output.physical,{...completeSource.packageCanonical(pkg),packageHash:pkg.packageHash})||!equal(output.provenance,pkg.provenance))continue;
                const indexes=output.physical.facts.flatMap((f:any,i:number)=>f.kind==="AUTONOMOUS_RESEARCH"?[i]:[]);if(indexes.length!==1)continue;const i=indexes[0];
                add("AnonymousSiteEnrichment.contentHash",observation.id,"root",observation.contentHash);
                for(const [key,value] of [["observerContentHash",observation.contentHash],["sourceSnapshotHash",output.sourceSnapshotHash],["sourceIdentity",output.sourceIdentity]] as const)
                    add("SiteEvidencePackage.facts",pkg.id,`root.${i}.value.${key}`,value);
                for(const [key,value] of [["observerContentHash",observation.contentHash],["contentHash",output.sourceSnapshotHash],["sourceIdentity",output.sourceIdentity]] as const)
                    add("SiteEvidencePackage.provenance",pkg.id,`root.acquisition.${key}`,value);
            }
        }catch{ /* Missing, noncanonical or unreconstructable complete source output remains UNKNOWN. */ }
    }
    const permissionSites = (rows.sites ?? []).flatMap(input => {
        try {
            if (!object(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return [];
            const keys = Reflect.ownKeys(input), descriptors = Object.getOwnPropertyDescriptors(input);
            if (keys.length !== 2 || !keys.includes("id") || !keys.includes("domain")
                || !Object.hasOwn(descriptors.id ?? {}, "value") || typeof descriptors.id.value !== "string"
                || !Object.hasOwn(descriptors.domain ?? {}, "value") || typeof descriptors.domain.value !== "string") return [];
            // Check cloneability only after excluding field accessors. Native structuredClone rejects a Proxy
            // without trusting its get traps. Authority uses these captured own primitives, never later reads.
            structuredClone(input);
            return [Object.freeze({ id: descriptors.id.value as string, domain: descriptors.domain.value as string })];
        } catch { return []; }
    });
    for (const input of rows.permissions ?? []) {
        try {
            // Exact flat SQL projection only. Unknown keys/accessors/symbols cannot borrow this producer or row key.
            if (!object(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) continue;
            const descriptors = Object.getOwnPropertyDescriptors(input);
            if (Reflect.ownKeys(input).length !== Object.keys(descriptors).length
                || Object.values(descriptors).some(d => !Object.hasOwn(d, "value"))) continue;
            const row = Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
            if (typeof row.id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/u.test(row.id)) continue;
            const sites = permissionSites.filter(site => site.id === row.siteId);
            if (sites.length !== 1) continue;
            let expected: ReturnType<typeof fixturePermissionData>;
            try { expected = fixturePermissionData(sites[0].id, sites[0].domain); } catch { continue; }
            const keys = ["id", ...Object.keys(expected), ...Object.keys(fixturePermissionDefaults)];
            if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) continue;
            const scope = row.scope;
            const scopeKeys = Array.isArray(scope) ? Reflect.ownKeys(scope) : [];
            const scopeDescriptors: Record<string, PropertyDescriptor> = Array.isArray(scope) ? Object.getOwnPropertyDescriptors(scope) : {};
            if (!Array.isArray(scope) || Object.getPrototypeOf(scope) !== Array.prototype
                || scopeKeys.length !== 3 || scopeKeys.some((key, index) => key !== ["0", "1", "length"][index])
                || !["0", "1", "length"].every(key => Object.hasOwn(scopeDescriptors[key] ?? {}, "value"))
                || scopeDescriptors.length.value !== 2
                || scopeDescriptors["0"].value !== expected.scope[0] || scopeDescriptors["1"].value !== expected.scope[1]) continue;
            if (Object.entries(expected).some(([key, value]) => key !== "scope" && row[key] !== value)
                || Object.entries(fixturePermissionDefaults).some(([key, value]) => row[key] !== value)) continue;
            // All remaining fields are now verified primitive/default data and scope has exactly two own string
            // cells. This rejects opaque row/scope Proxies without invoking a plain field/index accessor.
            structuredClone(input);
            const owners = [...references.mutations.values()].filter(owner => owner.row.operation === "REGISTRATION_SUBMIT"
                && owner.binding.run.siteId === row.siteId && owner.binding.intent.domain === sites[0].domain);
            if (owners.length !== 1) continue;
            add("SitePermissionEvidence.registryDigest", row.id, "root", expected.registryDigest);
        } catch { /* Unreadable/opaque permission data grants no leaf capability. */ }
    }
    for (const { row, binding, settlement } of references.mutations.values()) {
        add("PlacementMutationIntent.fulfillmentRef", row.id, "root", binding.ref);
        // mutationFor already verified the production writer's exact execution
        // key equation and owning run/work/page lineage; expose only this cell.
        add("PlacementMutationIntent.idempotencyKey", row.id, "root", row.idempotencyKey);
        // The admitted execution hash is a copy of this one complete native page, not a generic hash-shaped
        // scalar. The existing full REG/EMAIL mutation owner and private canonical page cell are both required.
        const admittedPages = (rows.nativeEvents ?? []).filter(e => e.runId === binding.run.id && e.eventType === "STRUCTURED_PAGE_STATE"
            && e.writerId === "platform-placement-fulfillment-durable" && e.sourceLane === "VNEXT" && e.intentId === binding.run.intentId
            && e.cohortId === binding.run.cohortId && e.policyVersion === binding.run.policyVersion
            && e.sequence > settlement.work.event.sequence! && e.sequence < settlement.event.sequence!
            && e.payload?.observationId === row.observationId && e.payload?.hashes?.executionStateHash === row.currentEvidenceHash
            && e.payload?.session?.contextGeneration === row.contextGeneration);
        if (admittedPages.length === 1) try {
            const event = admittedPages[0]!, page = parseCanonicalStructuredPageState(event.payload);
            if (page.site.siteId === binding.run.siteId && page.site.location.origin === binding.intent.canonicalOrigin
                && event.id === `fulfillment_sps_${metadataDigest({workRef:settlement.work.work.ref,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash}).slice(0,48)}`
                && isNativeEventCell(nativeProofs.get(event.id),"root.hashes.executionStateHash",page.hashes.executionStateHash))
                add("PlacementMutationIntent.currentEvidenceHash",row.id,"root",page.hashes.executionStateHash);
            if(row.operation==="EMAIL_VERIFICATION_SUBMIT"
                &&isNativeEventCell(nativeProofs.get(event.id),"root.observationId",page.observationId))
                add("PlacementMutationIntent.observationId",row.id,"root",page.observationId);
        } catch { /* Missing/ambiguous canonical source grants no scalar capability. */ }
        // Only the exact admitted registration page and its uniquely selected typed submit; never try actions
        // until a subject hash happens to match. Other operations remain UNKNOWN here.
        if (row.operation !== "REGISTRATION_SUBMIT") continue;
        const pages = (rows.nativeEvents ?? []).filter(e => e.runId === binding.run.id && e.eventType === "STRUCTURED_PAGE_STATE"
            && e.writerId === "platform-placement-fulfillment-durable" && e.sourceLane === "VNEXT" && e.intentId === binding.run.intentId
            && e.cohortId === binding.run.cohortId && e.policyVersion === binding.run.policyVersion
            && e.sequence > settlement.work.event.sequence! && e.sequence < settlement.event.sequence!
            && e.payload?.observationId === row.observationId && e.payload?.hashes?.executionStateHash === row.currentEvidenceHash
            && e.payload?.session?.contextGeneration === row.contextGeneration);
        if (pages.length !== 1) continue;
        try {
            const page = parseCanonicalStructuredPageState(pages[0].payload);
            const actions = page.actions.filter(a => a.tool === "CLICK" && a.derivedIntent === row.operation);
            if (actions.length !== 1) continue; const action = actions[0]!;
            const controls = page.controls.filter(c => c.controlId === action.controlId); if (controls.length !== 1) continue;
            const control = controls[0]!; const surfaces = page.surfaces.filter(s => s.surfaceId === control.surfaceId);
            if (surfaces.length !== 1) continue; const surface = surfaces[0]!;
            if (page.stage !== "REGISTERING" || page.site.siteId !== binding.run.siteId || page.site.location.origin !== binding.intent.canonicalOrigin
                || page.actions.filter(a => a.actionId === action.actionId).length !== 1
                || page.blockers.some(b => ["CAPTCHA","MFA","PHONE","PAYMENT","POLICY","UNSAFE_HOST"].includes(b.code))
                || surface.role !== "REGISTRATION" || !surface.active || surface.readiness.blocking !== 0 || !surface.readiness.commitAvailable
                || ["NONE","UNKNOWN"].includes(surface.commit.kind) || control.disabled || !control.capabilities.includes("CLICK")
                || !action.evidenceRefs.length || !action.evidenceRefs.every(ref => page.evidence.some(e => e.ref === ref))) continue;
            const expected = `sps-action:${createHash("sha256").update(JSON.stringify({observationId:page.observationId,executionStateHash:page.hashes.executionStateHash,
                actionId:action.actionId,controlId:action.controlId,surfaceId:control.surfaceId,derivedIntent:action.derivedIntent,evidenceRefs:[...action.evidenceRefs].sort()})).digest("hex")}`;
            if (row.subjectRef === expected) {
                add("PlacementMutationIntent.subjectRef", row.id, "root", expected);
                if(isNativeEventCell(nativeProofs.get(pages[0].id),"root.observationId",page.observationId))
                    add("PlacementMutationIntent.observationId",row.id,"root",page.observationId);
                const kind=settlement.event.payload.fact.kind;
                if(kind==="REGISTRATION_COMPLETED" && row.status==="SETTLED" && row.reconciliationCode===kind
                    && row.dispatchedAt instanceof Date && Number.isFinite(row.dispatchedAt.getTime())
                    && row.dispatchReceiptRef===`dispatch:${createHash("sha256").update(row.id).digest("hex")}`
                    && row.settlementReceiptRef===`settlement:${createHash("sha256").update(row.id+":"+kind).digest("hex")}`)
                    add("PlacementMutationIntent.settlementReceiptRef",row.id,"root",row.settlementReceiptRef);
            }
        } catch { /* Missing or unrepresented native source grants no scalar capability. */ }
    }
    for (const row of rows.budgets) {
        const owner = references.mutations.get(row.mutationIntentId); if (!owner) continue;
        const m = owner.row; const r = owner.binding.run; const receipt = row.usageReceipt;
        const backfill = row.status === "RESERVED" && receipt?.basis === "autonomous_mutation_settlement_backfill";
        const factKind = owner.settlement.event.payload.fact.kind;
        const committed = row.status === "COMMITTED" && factKind !== "MUTATION_DISPATCH_NOT_STARTED"
            && receipt?.basis === "safety_intent" && receipt.kind === "NON_PROVIDER_MUTATION_AUTHORITY" && receipt.fact === factKind;
        const released = row.status === "RELEASED" && factKind === "MUTATION_DISPATCH_NOT_STARTED"
            && receipt?.basis === "not_dispatched" && receipt.kind === "MUTATION_DISPATCH_PROVEN_ABSENT" && receipt.fact === factKind;
        if (row.writerId !== "platform-budget-ledger" || row.sourceLane !== "VNEXT" || row.intentRef !== owner.binding.ref || row.runId !== m.runId || row.cohortId !== m.cohortId
            || row.id !== m.budgetReservationId || row.operation !== m.operation || row.ordinal !== m.logicalMutationOrdinal || row.provider !== "browser"
            || row.policyVersion !== m.policyVersion || row.budgetScopeRef !== (m.cohortId ?? r.id)
            || row.reservationKey !== `mutation-budget:${createHash("sha256").update(m.id).digest("hex")}`
            || receipt?.costState !== "FREE" || receipt.tariffVersion !== "non-provider-authority-v1" || !(backfill || committed || released)) continue;
        add("BudgetLedgerEntry.intentRef", row.id, "root", owner.binding.ref);
        // Same complete native backfill/receipt predicates and exact mutation-id digest; generic reserve inputs
        // receive no reservationKey capability merely from their prefix or another row's equality.
        add("BudgetLedgerEntry.reservationKey", row.id, "root", row.reservationKey);
    }
    for (const { row, binding } of references.registrationCredentials.values()) add("SiteAccountCredential.intentId", row.id, "root", binding.ref);
    // Only a retained native resource-bind page can regenerate this declaration. Receipt/allocation inputs alone
    // are caller-controlled. Their unrelated canonical hashes (synthetic in this fixture) grant no authority.
    for (const { row: c, binding, mutationId } of references.registrationCredentials.values()) {
        const owner=references.mutations.get(mutationId);if(!owner||owner.settlement.work.work.kind!=="REGISTER")continue;
        const fact=owner.settlement.event.payload.fact;const work=owner.settlement.work;
        if(typeof c.registrationPlanHash!=="string"||!/^[a-f0-9]{64}$/u.test(c.registrationPlanHash)
            || ![c.emailAccountId,c.registrationBindingHash,c.registrationOwnerIdentity,c.registrationLeaseId,c.registrationReceiptId,fact.mailboxLeaseRef].every(v=>typeof v==="string"&&v.length>0))continue;
        const nativeSource=(rows.nativeEvents??[]).some(e=>{
            if(e.runId!==binding.run.id||e.eventType!=="STRUCTURED_PAGE_STATE"||e.writerId!=="platform-placement-fulfillment-durable"
                ||e.sourceLane!=="VNEXT"||e.intentId!==binding.run.intentId||e.cohortId!==binding.run.cohortId||e.policyVersion!==binding.run.policyVersion
                ||!Number.isSafeInteger(e.sequence)||e.sequence<=work.event.sequence!||e.sequence>=owner.settlement.event.sequence!) return false;
            try {
                const page=parseCanonicalStructuredPageState(e.payload);
                if(page.site.siteId!==binding.run.siteId||page.site.location.origin!==binding.intent.canonicalOrigin||page.stage!=="REGISTERING"||page.page.kind!=="REGISTRATION"
                    ||e.id!==`fulfillment_sps_${metadataDigest({workRef:work.work.ref,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash}).slice(0,48)}`)return false;
                const plan=retainedRegistrationPlan(page,binding.intent.domain);
                return plan.mailboxRequirement.status==="MAILBOX_REQUIRED"&&plan.planHash===c.registrationPlanHash;
            }catch{return false;}
        });
        if(!nativeSource)continue;
        const lease=(rows.mailboxLeases??[]).find(r=>r.id===c.registrationLeaseId);
        const allocation=(rows.mailboxAllocations??[]).find(r=>r.id===c.registrationReceiptId);
        const lifecycle=(rows.mailLifecycles??[]).find(r=>r.id===fact.mailboxLeaseRef);
        const reservation=(rows.mailReservations??[]).find(r=>r.id===lifecycle?.receiptId);
        const sameResource=(r:any)=>r&&r.domain===binding.intent.domain&&r.siteId===binding.run.siteId&&r.emailAccountId===c.emailAccountId&&r.registrationPlanHash===c.registrationPlanHash;
        if(!sameResource(lease)||!sameResource(allocation)||!sameResource(reservation)
            ||lease.runId!==binding.run.id||allocation.runId!==binding.run.id||lease.sourceLane!=="VNEXT"||allocation.sourceLane!=="VNEXT"
            ||lease.ownerIdentity!==c.registrationOwnerIdentity||allocation.ownerIdentity!==c.registrationOwnerIdentity
            ||allocation.schemaVersion!=="registration-mailbox-allocation/v1"||allocation.leaseId!==lease.id
            ||reservation.schemaVersion!=="registration-mail-reservation/v1"||reservation.mailboxBindingHash!==c.registrationBindingHash
            ||typeof lifecycle.executionOperationHash!=="string"||!lifecycle.executionOperationHash||lifecycle.executionOperationHash!==reservation.executionOperationHash)continue;
        for(const[source,row]of [["SiteAccountCredential.registrationPlanHash",c],["RegistrationMailboxLease.registrationPlanHash",lease],["RegistrationMailboxAllocationReceipt.registrationPlanHash",allocation],["RegistrationMailReservationReceipt.registrationPlanHash",reservation]] as const)add(source,row.id,"root",c.registrationPlanHash);
        // The finite fixture nonce family is witnessed only by the complete reciprocal resource output and
        // immutable REG/OTP lineage. The broker id retains the actual original nonce; no secretRef is read.
        const prepared=(rows.nativeEvents??[]).filter(e=>e.runId===binding.run.id&&e.eventType==="FULFILLMENT_PLANNING_PREPARED"
            &&e.payload?.workRef===work.work.ref&&references.eventCells.get(e.id)?.get("root.fulfillmentRef")===binding.ref).sort((a,b)=>a.sequence!-b.sequence!);
        if(!prepared.length)continue;
        const sources=(rows.nativeEvents??[]).filter(e=>e.runId===binding.run.id&&e.eventType==="STRUCTURED_PAGE_STATE"
            &&e.sequence!>work.event.sequence!&&e.sequence!<prepared[0].sequence!&&e.payload?.progress?.businessCheckpoint==="REGISTRATION_PREFILL_READY"
            &&e.writerId==="platform-placement-fulfillment-durable"&&e.sourceLane==="VNEXT"&&e.intentId===binding.run.intentId
            &&e.cohortId===binding.run.cohortId&&e.policyVersion===binding.run.policyVersion);
        if(sources.length!==1)continue;
        try{
            const page=parseCanonicalStructuredPageState(sources[0].payload);
            if(sources[0].id!==`fulfillment_sps_${metadataDigest({workRef:work.work.ref,observationId:page.observationId,executionStateHash:page.hashes.executionStateHash}).slice(0,48)}`
                ||page.site.siteId!==binding.run.siteId||page.site.location.origin!==binding.intent.canonicalOrigin
                ||retainedRegistrationPlan(page,binding.intent.domain).planHash!==c.registrationPlanHash)continue;
        }catch{continue;}
        const ownIssues=(rows.nativeEvents??[]).filter(e=>e.runId===binding.run.id&&e.eventType==="FULFILLMENT_VERIFICATION_ARTIFACT_ISSUED"
            &&e.payload?.reservationLifecycleId===lifecycle.id&&references.eventCells.get(e.id)?.get("root.fulfillmentRef")===binding.ref);
        if(ownIssues.length!==1)continue;
        const issue=ownIssues[0], claims=(rows.nativeEvents??[]).filter(e=>e.runId===binding.run.id&&e.eventType==="FULFILLMENT_VERIFICATION_ARTIFACT_CLAIMED"
            &&e.payload?.artifactId===issue.payload.artifactId&&e.payload.reservationLifecycleId===lifecycle.id&&references.eventCells.get(e.id)?.get("root.fulfillmentRef")===binding.ref);
        const consumed=(rows.nativeEvents??[]).filter(e=>e.runId===binding.run.id&&e.eventType==="FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED"
            &&e.payload?.artifactId===issue.payload.artifactId&&references.eventCells.get(e.id)?.get("root.fulfillmentRef")===binding.ref);
        if(claims.length!==1||consumed.length!==1)continue;
        if(typeof lifecycle.brokerReservationId!=="string"||!/^broker-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(lifecycle.brokerReservationId))continue;
        const suffix=lifecycle.brokerReservationId.slice(7),hex=(tag:string)=>createHash("sha256").update(tag+"|"+suffix).digest("hex"),ownerIdentity=`fulfillment_owner_${hex("owner").slice(0,24)}`;
        if(c.registrationOwnerIdentity!==ownerIdentity||lease.ownerIdentity!==ownerIdentity||allocation.ownerIdentity!==ownerIdentity
            ||reservation.mailboxBindingHash!==hex("mailbox-binding")||c.registrationBindingHash!==hex("mailbox-binding")
            ||allocation.selectionPolicyRevision!=="synthetic"||allocation.selectionRank!==0||allocation.allocationHash!==hex("allocation")
            ||reservation.manifestHash!==hex("m")||reservation.authorityHash!==hex("a")||reservation.snapshotHash!==hex("s")
            ||reservation.executionOperationHash!==hex("execution-operation")||lifecycle.executionOperationHash!==hex("execution-operation")
            ||reservation.reservationHash!==hex("reservation")||reservation.purposeRevision!==`vnext-registration:${binding.run.id}`
            ||reservation.policyRevision!=="registration-mail-reservation-v1"||!equal(reservation.allowedHosts,[binding.intent.domain])
            ||reservation.allowedHostsHash!==createHash("sha256").update("hosts|"+binding.intent.domain).digest("hex")
            ||![lease.expiresAt,reservation.expiresAt,lifecycle.expiresAt,reservation.freshnessAfter].every(d=>d instanceof Date&&Number.isFinite(d.getTime()))
            ||lease.expiresAt.getTime()!==reservation.expiresAt.getTime()||lifecycle.expiresAt.getTime()!==reservation.expiresAt.getTime()
            ||reservation.expiresAt.getTime()-reservation.freshnessAfter.getTime()!==40*60_000+1_000)continue;
        for(const[source,row,key]of [
            ["RegistrationMailReservationReceipt.reservationHash",reservation,"reservationHash"],["RegistrationMailReservationReceipt.mailboxBindingHash",reservation,"mailboxBindingHash"],
            ["SiteAccountCredential.registrationBindingHash",c,"registrationBindingHash"],["RegistrationMailReservationReceipt.manifestHash",reservation,"manifestHash"],
            ["RegistrationMailReservationReceipt.authorityHash",reservation,"authorityHash"],["RegistrationMailReservationReceipt.snapshotHash",reservation,"snapshotHash"],
            ["RegistrationMailReservationReceipt.executionOperationHash",reservation,"executionOperationHash"],["RegistrationMailReservationLifecycle.executionOperationHash",lifecycle,"executionOperationHash"],
            ["RegistrationMailboxAllocationReceipt.allocationHash",allocation,"allocationHash"],["SiteAccountCredential.registrationOwnerIdentity",c,"registrationOwnerIdentity"],
            ["RegistrationMailboxLease.ownerIdentity",lease,"ownerIdentity"],["RegistrationMailboxAllocationReceipt.ownerIdentity",allocation,"ownerIdentity"],
            ["RegistrationMailReservationReceipt.allowedHostsHash",reservation,"allowedHostsHash"]] as const)add(source,row.id,"root",row[key]);

    }
    for (const [key, verified] of pending) {
        // The visible map is a detached diagnostic snapshot. Only this private copy grants a source/path/value.
        const proof = Object.freeze({ source: verified.source, cells: new Map(verified.cells) });
        authority.set(proof, Object.freeze({ source: verified.source, cells: new Map(verified.cells) }));
        result.set(key, proof);
    }
    return result;
}

/** Closed source-equivalent constructors, calibrated against the actual services in hermetic tests. These
 * reconstruct deterministic outputs only; no historical private transaction clock or current eligibility is
 * asserted. The package sanitizer is the actual frozen pure producer, not a copied sanitizer. */
function completeSourceConstructors() {
    const sha256 = (value: string) => createHash("sha256").update(value).digest("hex"), closedShapes: readonly string[] = EMAIL_VERIFICATION_SHAPES;
    const digest = (v: any) => sha256(stableSerialize(v)), rec = (v: any) => Boolean(v && typeof v === 'object' && !Array.isArray(v)), str = (v: any) => typeof v === 'string' && Boolean(v), jsonArray = (v: any) => Array.isArray(v) ? v : [], objects = (v: any) => jsonArray(v).filter(rec), strings = (v: any) => jsonArray(v).filter((x: any) => typeof x === 'string'), obj = (v: any) => rec(v) ? v : {}, string = (v: any) => typeof v === 'string' ? v : '';
    function httpEvidence(observation: any): any {
        const facts: any[] = [], add = (kind: any, url: any, value: any) => facts.push({ kind, url, value, provenance: { mode: 'http', sourceId: observation.id, observedAt: observation.observedAt.toISOString() } });
        for (const page of objects(observation.pageSummaries)) {
            const url = string(page.finalUrl) || string(page.url) || observation.sourceUrl;
            if (typeof page.status === 'number')
                add('HTTP_STATUS', url, { status: page.status });
            if (page.title)
                add('PAGE_TITLE', url, { title: page.title });
            if (page.semanticPageType)
                add('SEMANTIC_PAGE_TYPE', url, { type: page.semanticPageType });
            for (const form of objects(page.forms))
                add('FORM', url, form);
            for (const control of objects(page.controls))
                add('CONTROL', url, control);
            for (const label of strings(page.labels))
                add('LABEL', url, { text: label });
            for (const button of strings(page.buttons))
                add('BUTTON', url, { text: button });
            for (const link of objects(page.links))
                add('LINK', url, link);
            for (const hint of strings(page.frameworkHints))
                add('FRAMEWORK_HINT', url, { hint });
            for (const shape of Array.isArray(page.emailVerificationNotices) ? closedShapes.filter((s: any) => page.emailVerificationNotices.includes(s)) : [])
                add('EMAIL_VERIFICATION_NOTICE', url, { shape });
        }
        if (!facts.some((f: any) => f.kind === 'HTTP_STATUS') && observation.httpStatus !== null)
            add('HTTP_STATUS', observation.finalUrl ?? observation.sourceUrl, { status: observation.httpStatus });
        for (const [type, raw] of Object.entries(obj(observation.observedEntrypoints))) {
            if (typeof raw !== 'string')
                continue;
            add('ENTRYPOINT_CANDIDATE', raw, { type, url: raw });
            if (['profile', 'placement', 'public'].includes(type))
                add('PLACEMENT_OR_PUBLIC_CANDIDATE', raw, { type, url: raw });
        }
        return { facts, visitedUrls: strings(observation.visitedUrls), redirects: objects(observation.redirects).flatMap((i: any) => typeof i.from === 'string' && typeof i.to === 'string' && typeof i.status === 'number' ? [{ from: i.from, to: i.to, status: i.status }] : []), counters: { httpRequests: observation.requestCount, browserRequests: 0, browserContexts: 0 } };
    }
    function mergeEvidence(a: any, b: any): any {
        return { facts: [...new Map([...a.facts, ...b.facts].map((f: any) => [digest(f), f])).values()], visitedUrls: [...new Set([...a.visitedUrls, ...b.visitedUrls])], redirects: [...a.redirects, ...b.redirects], counters: { httpRequests: a.counters.httpRequests + b.counters.httpRequests, browserRequests: a.counters.browserRequests + b.counters.browserRequests, browserContexts: a.counters.browserContexts + b.counters.browserContexts } };
    }
    // These retained columns are Boolean and PostgreSQL Int, not hash inputs or coercible caller hints.
    const positiveSqlCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2147483647;
    function autonomousHttp(site: any, loaded: any): any {
        if (!site || loaded.siteId !== site.id || loaded.mode !== 'http' || !(OWNED_HTTP_SANITIZATION_VERSIONS as readonly unknown[]).includes(loaded.sanitizationVersion)
            || loaded.policyUncertain !== false || !positiveSqlCount(loaded.requestCount) || !positiveSqlCount(loaded.pagesAttempted)
            || !positiveSqlCount(loaded.pagesSucceeded) || loaded.pagesSucceeded > loaded.pagesAttempted)
            throw Error('HTTP_NON_TEMPORAL_SOURCE_INVALID');
        const snapshot = { kind: 'http', id: loaded.id, siteId: loaded.siteId, sourceUrl: loaded.sourceUrl, finalUrl: loaded.finalUrl, observedAt: loaded.observedAt.toISOString(), sanitizationVersion: loaded.sanitizationVersion, observerContentHash: loaded.contentHash, mode: loaded.mode, httpStatus: loaded.httpStatus, visitedUrls: loaded.visitedUrls, redirects: loaded.redirects, pageSummaries: loaded.pageSummaries, observedEntrypoints: loaded.observedEntrypoints, requestCount: loaded.requestCount, pagesAttempted: loaded.pagesAttempted, pagesSucceeded: loaded.pagesSucceeded };
        const sourceSnapshotHash = digest(snapshot), sourceIdentity = digest({ kind: 'http', sourceId: loaded.id, sourceSnapshotHash, researchAuthority: 'autonomous' }), materializerVersion = 'selected-site-evidence-package-v1';
        const authority = { facts: [{ kind: 'AUTONOMOUS_RESEARCH', url: `https://${site.domain}/`, value: { sourceKind: 'http', sourceIdentity, sourceSnapshotHash, observerContentHash: loaded.contentHash, materializerVersion, sanitizationVersion: loaded.sanitizationVersion }, provenance: { mode: 'http', sourceId: loaded.id, observedAt: loaded.observedAt.toISOString() } }], visitedUrls: [], redirects: [], counters: { httpRequests: 0, browserRequests: 0, browserContexts: 0 } }, evidence = mergeEvidence(httpEvidence(loaded), authority);
        const successful = evidence.facts.some((f: any) => f.kind === 'HTTP_STATUS' && typeof f.value?.status === 'number' && f.value.status >= 200 && f.value.status < 400), useful = evidence.facts.some((f: any) => !['HTTP_STATUS', 'POLICY_PERMISSION'].includes(f.kind));
        if (!successful || !useful)
            throw Error('HTTP_SOURCE_INSUFFICIENT');
        const physical = createSiteEvidencePackage({ domain: site.domain, resultId: null, terminalStatus: 'EVIDENCE_READY', ...evidence }), provenance = { sourceIds: [loaded.id], acquisition: { materializerVersion, sourceKind: 'http', sourceIdentity, contentHash: sourceSnapshotHash, observerContentHash: loaded.contentHash, researchAuthority: 'autonomous' } };
        return { physical, provenance, sourceSnapshotHash, sourceIdentity, sourceSnapshot: snapshot };
    }
    const CANDIDATE_FACT_KINDS = new Set(['ENTRYPOINT_CANDIDATE', 'PLACEMENT_OR_PUBLIC_CANDIDATE']);
    function packageCanonical(input: any): any {
        return { schemaVersion: input.schemaVersion, domain: input.domain, resultId: input.resultId, terminalStatus: input.terminalStatus, visitedUrls: input.visitedUrls, redirects: input.redirects, facts: input.facts, counters: input.counters, ...(input.aggregation ? { aggregation: { schemaVersion: input.aggregation.schemaVersion, packages: input.aggregation.packages } } : {}) };
    }
    function snapshotCanonical(snapshot: any): any {
        const { snapshotHash, source, ...rest } = snapshot, aggregation = source.aggregation && { schemaVersion: source.aggregation.schemaVersion, packages: source.aggregation.packages };
        return { ...rest, source: { ...source, ...(aggregation ? { aggregation } : {}) } };
    }
    const uniqueSorted = (values: any[]): any[] => [...new Set(values)].sort((a: any, b: any) => a.localeCompare(b));
    function uniqueStable(values: any): any {
        const seen = new Set();
        return values.filter((v: any) => {
            const key = stableSerialize(v);
            if (seen.has(key))
                return false;
            seen.add(key);
            return true;
        }).sort((a: any, b: any) => stableSerialize(a).localeCompare(stableSerialize(b)));
    }
    function lineageFor(packageHash: any, facts: any): any {
        const provenance = uniqueStable(facts.map((f: any) => f.provenance));
        return { packageHash, factCount: facts.length, factHashes: facts.map((f: any) => f.evidenceHash).sort((a: any, b: any) => a.localeCompare(b)), sourceEvidenceHashes: uniqueSorted(facts.flatMap((f: any) => f.sourceEvidenceHash ? [f.sourceEvidenceHash] : [])), evidenceReferenceIds: facts.map((f: any) => f.evidenceReferenceId).sort((a: any, b: any) => a.localeCompare(b)), sourceIds: uniqueSorted(provenance.map((p: any) => p.sourceId)), provenance };
    }
    const emptyLineage = (packageHash: any) => ({ packageHash, factCount: 0, factHashes: [], sourceEvidenceHashes: [], evidenceReferenceIds: [], sourceIds: [], provenance: [] });
    const stateValue = (state: any, value: any, lineage: any) => ({ state, value, lineage });
    function toStateFact(fact: any, packageHash: any, ordinal: any): any {
        const value = rec(fact.value) ? fact.value : undefined, sourcePackageHash = fact.sourcePackageHash ?? packageHash, formIndex = value && Number.isInteger(value.formIndex) && Number(value.formIndex) >= 0 ? Number(value.formIndex) : null, sourceEvidenceHash = value && str(value.evidenceHash) ? value.evidenceHash : null, evidenceReferenceId = 'evidence:' + digest({ ordinal, packageHash: sourcePackageHash, factHash: fact.evidenceHash, sourceEvidenceHash, kind: fact.kind, url: fact.url, formIndex, provenance: fact.provenance });
        return { kind: fact.kind, url: fact.url, formIndex, state: CANDIDATE_FACT_KINDS.has(fact.kind) ? 'candidate' : 'observed', value: structuredClone(fact.value), evidenceHash: fact.evidenceHash, sourceEvidenceHash, evidenceReferenceId, provenance: { ...fact.provenance } };
    }
    function formControlsConfirm(fields: any, buttons: any, controls: any): any {
        if (!fields.length || !controls.length)
            return false;
        return fields.every((field: any) => {
            const nameMatch = field.name && controls.some((c: any) => rec(c.value) && str(c.value.cssHint) && c.value.cssHint === `[name="${field.name}"]`), submitMatch = field.type?.toLowerCase() === 'submit' && controls.some((c: any) => rec(c.value) && c.value.targetType === 'button' && str(c.value.visibleText) && buttons.includes(c.value.visibleText));
            return Boolean(nameMatch || submitMatch);
        });
    }
    function deriveForm(packageHash: any, formIndex: any, facts: any): any {
        const ff = facts.find((f: any) => f.kind === 'FORM'), v = ff && rec(ff.value) ? ff.value : {}, fields = Array.isArray(v.fields) ? v.fields.filter(rec).map((f: any) => ({ ...str(f.name) ? { name: f.name } : {}, ...str(f.type) ? { type: f.type } : {} })) : [], buttons = Array.isArray(v.buttons) ? v.buttons.filter(str) : [];
        return { formIndex, state: ff && formControlsConfirm(fields, buttons, facts.filter((f: any) => f.kind === 'CONTROL')) ? 'confirmed' : 'observed', semanticType: str(v.semanticType) ? v.semanticType.toUpperCase() : null, method: str(v.method) ? v.method.toUpperCase() : null, action: str(v.action) ? v.action : null, fields, buttons, facts, lineage: lineageFor(packageHash, facts) };
    }
    const rejected = (v: any) => v === 404 || v === 410;
    function groupPages(input: any, facts: any): any {
        const urls = uniqueSorted([...input.visitedUrls, ...facts.map((f: any) => f.url)]), visited = new Set(input.visitedUrls);
        return urls.map((url: any) => {
            const uf = facts.filter((f: any) => f.url === url), indexes = [...new Set<any>(uf.flatMap((f: any) => f.formIndex === null ? [] : [f.formIndex]))].sort((a: any, b: any) => a - b), status = uf.find((f: any) => f.kind === 'HTTP_STATUS' && rec(f.value) && typeof f.value.status === 'number');
            return { url, state: status && rec(status.value) && rejected(status.value.status) ? 'rejected' : visited.has(url) || uf.some((f: any) => f.state === 'observed') ? 'observed' : 'candidate', visited: visited.has(url), httpStatus: status && rec(status.value) && typeof status.value.status === 'number' ? { state: 'observed', value: status.value.status } : { state: 'unknown', value: null }, pageFacts: uf.filter((f: any) => f.formIndex === null), forms: indexes.map((i: any) => deriveForm(input.packageHash, i, uf.filter((f: any) => f.formIndex === i))) };
        });
    }
    function deriveLogin(packageHash: any, pages: any): any {
        const rejectedFacts = pages.flatMap((p: any) => p.state === 'rejected' ? [...p.forms.filter((f: any) => f.semanticType === 'LOGIN').flatMap((f: any) => f.facts), ...p.pageFacts.filter((f: any) => f.kind === 'HTTP_STATUS')] : []), candidates = pages.flatMap((page: any) => page.forms.flatMap((form: any) => {
            const username = form.fields.find((f: any) => ['text', 'email'].includes(f.type?.toLowerCase() ?? '') && f.name), password = form.fields.find((f: any) => f.type?.toLowerCase() === 'password' && f.name), submit = form.fields.find((f: any) => f.type?.toLowerCase() === 'submit' && f.name);
            return page.state !== 'rejected' && form.state === 'confirmed' && form.semanticType === 'LOGIN' && form.method === 'POST' && form.action && username?.name && password?.name && submit?.name ? [{ page, form, username: username.name, password: password.name, submit: submit.name }] : [];
        }));
        if (!candidates.length && rejectedFacts.length)
            return { state: 'rejected', value: null, lineage: lineageFor(packageHash, rejectedFacts) };
        if (candidates.length !== 1)
            return { state: 'unknown', value: null, lineage: emptyLineage(packageHash) };
        const x = candidates[0];
        return stateValue('confirmed', { url: x.page.url, formIndex: x.form.formIndex, method: x.form.method, action: x.form.action, usernameField: x.username, passwordField: x.password, submitField: x.submit }, x.form.lineage);
    }
    const candidateOfType = (f: any, t: any) => CANDIDATE_FACT_KINDS.has(f.kind) && rec(f.value) && f.value.type === t;
    function endpoint(packageHash: any, facts: any, pages: any, type: any): any {
        const candidates = uniqueSorted(facts.flatMap((f: any) => candidateOfType(f, type) && str(f.value.url) ? [f.value.url] : [])), rejections = candidates.flatMap((url: any) => {
            const p = pages.find((x: any) => x.url === url);
            if (!p || p.httpStatus.state !== 'observed' || !rejected(p.httpStatus.value))
                return [];
            return [{ url, code: `http_status_${p.httpStatus.value}`, evidenceReferenceIds: p.pageFacts.filter((f: any) => f.kind === 'HTTP_STATUS').map((f: any) => f.evidenceReferenceId).sort((a: any, b: any) => a.localeCompare(b)) }];
        }), rejectedUrls = new Set(rejections.map((r: any) => r.url)), accepted = candidates.filter((u: any) => !rejectedUrls.has(u)), relevant = facts.filter((f: any) => candidateOfType(f, type) || rejectedUrls.has(f.url) && f.kind === 'HTTP_STATUS');
        return { state: accepted.length ? 'candidate' : rejections.length ? 'rejected' : 'unknown', value: accepted.length ? accepted : null, rejections, lineage: lineageFor(packageHash, relevant) };
    }
    function gaps(input: any, pages: any): any {
        const kinds = new Set(input.facts.map((f: any) => f.kind)), hasForm = (s: any) => pages.some((p: any) => p.forms.some((f: any) => f.state === 'confirmed' && f.semanticType === s)), defs = [
            [kinds.has('HTTP_STATUS'), 'HTTP_RESPONSE_STATUS', 'adapter_draft', 'No response status fact is present for the visited URLs.'],
            [kinds.has('LOGIN_OUTCOME_ASSERTION'), 'LOGIN_OUTCOME_ASSERTIONS', 'sandbox', 'No evidence-backed login success or failure assertion is present.'],
            [hasForm('REGISTER'), 'REGISTRATION_FORM', 'adapter_draft', 'No confirmed registration form is present.'],
            [kinds.has('AUTHENTICATED_PLACEMENT_SURFACE'), 'AUTHENTICATED_PLACEMENT_SURFACE', 'adapter_draft', 'No authenticated placement surface has been observed.'],
            [hasForm('PLACEMENT'), 'PLACEMENT_FORM', 'adapter_draft', 'No confirmed placement form is present.'],
            [kinds.has('PLACEMENT_OUTCOME_MARKER'), 'PLACEMENT_OUTCOME_MARKERS', 'sandbox', 'No placement success or moderation marker is present.'],
            [kinds.has('CANDIDATE_PUBLIC_URL_EXTRACTION'), 'CANDIDATE_PUBLIC_URL_EXTRACTION', 'executor_handoff', 'No evidence-backed public URL extraction rule is present.'],
            [kinds.has('PUBLIC_VERIFICATION_ASSERTION'), 'PUBLIC_VERIFICATION_ASSERTIONS', 'executor_handoff', 'No independent public verification assertion is present.']
        ];
        return defs.flatMap(([present, code, requiredFor, description]: any) => present ? [] : [{ code, state: 'unknown', requiredFor, description }]);
    }
    function assertPackage(input: any) {
        if (!input || input.schemaVersion !== 'site-evidence-package-v1' || input.terminalStatus !== 'EVIDENCE_READY' || !str(input.domain) || (input.resultId !== null && !str(input.resultId)) || !str(input.packageHash) || !Array.isArray(input.visitedUrls) || !Array.isArray(input.redirects) || !Array.isArray(input.facts))
            throw Error('SNAPSHOT_PACKAGE_INVALID');
        if (input.facts.some((f: any) => !str(f.kind) || !str(f.url) || !str(f.evidenceHash) || !f.provenance || !str(f.provenance.mode) || !str(f.provenance.sourceId) || !str(f.provenance.observedAt)))
            throw Error('SNAPSHOT_PACKAGE_INVALID');
        if (input.aggregation && (input.aggregation.schemaVersion !== 'site-evidence-aggregation-v1' || !input.aggregation.packages.length || input.aggregation.packages.some((i: any) => !str(i.id) || !str(i.packageHash))))
            throw Error('SNAPSHOT_PACKAGE_INVALID');
    }
    function deepFreeze(v: any): any {
        if (v && typeof v === 'object' && !Object.isFrozen(v)) {
            Object.freeze(v);
            for (const c of Object.values(v))
                deepFreeze(c);
        }
        return v;
    }
    function deriveSiteState(input: any): any {
        assertPackage(input);
        if (digest(packageCanonical(input)) !== input.packageHash)
            throw Error('SNAPSHOT_PACKAGE_HASH_MISMATCH');
        const facts = input.facts.map((f: any, i: any) => toStateFact(f, input.packageHash, i)), pages = groupPages(input, facts), lineage = lineageFor(input.packageHash, facts), login = deriveLogin(input.packageHash, pages), frameworks = uniqueSorted(input.facts.flatMap((f: any) => f.kind === 'FRAMEWORK_HINT' && rec(f.value) && str(f.value.hint) ? [f.value.hint] : []));
        const canonical = { schemaVersion: 'site-state-snapshot-v1', source: { packageId: input.id ?? null, resultId: input.resultId, domain: input.domain, packageSchemaVersion: input.schemaVersion, terminalStatus: input.terminalStatus, packageHash: input.packageHash, packageHashVerified: true, createdAt: input.createdAt ?? null, ...input.aggregation ? { aggregation: input.aggregation } : {} }, pages, states: { login, framework: stateValue(frameworks.length ? 'observed' : 'unknown', frameworks.length ? frameworks : null, lineageFor(input.packageHash, facts.filter((f: any) => f.kind === 'FRAMEWORK_HINT'))), registration: endpoint(input.packageHash, facts, pages, 'register'), placement: endpoint(input.packageHash, facts, pages, 'placement'), publicPage: endpoint(input.packageHash, facts, pages, 'public'), publicationOutcome: stateValue('unknown', null, emptyLineage(input.packageHash)), moderationOutcome: stateValue('unknown', null, emptyLineage(input.packageHash)) }, evidenceReferences: facts.map((f: any, ordinal: any) => ({ id: f.evidenceReferenceId, ordinal, packageHash: input.packageHash, factHash: f.evidenceHash, sourceEvidenceHash: f.sourceEvidenceHash, kind: f.kind, url: f.url, formIndex: f.formIndex, provenance: { ...f.provenance } })), evidenceGaps: gaps(input, pages), lineage };
        return deepFreeze({ ...canonical, snapshotHash: digest(snapshotCanonical(canonical)) });
    }
    function aggregateSnapshot(domain: any, rows: any, manifest: any): any {
        if (!domain || !rows.length || new Set(rows.map((r: any) => r.id)).size !== rows.length)
            throw Error('AGGREGATE_INPUT_INVALID');
        const packages = rows.map((row: any) => {
            if (row.schemaVersion !== 'site-evidence-package-v1' || row.terminalStatus !== 'EVIDENCE_READY' || !Array.isArray(row.visitedUrls) || !Array.isArray(row.redirects) || !Array.isArray(row.facts) || !row.counters || !row.provenance || !Array.isArray(row.provenance.sourceIds))
                throw Error('AGGREGATE_PACKAGE_MALFORMED');
            return { id: row.id, resultId: row.resultId, domain: row.domain, schemaVersion: row.schemaVersion, terminalStatus: row.terminalStatus, visitedUrls: structuredClone(row.visitedUrls), redirects: structuredClone(row.redirects), facts: structuredClone(row.facts), counters: structuredClone(row.counters), packageHash: row.packageHash, provenance: { sourceIds: [...row.provenance.sourceIds] } };
        }).sort((a: any, b: any) => a.packageHash.localeCompare(b.packageHash));
        if (packages.some((p: any) => p.domain !== domain))
            throw Error('AGGREGATE_DOMAIN_MISMATCH');
        for (const p of packages)
            if (digest(packageCanonical(p)) !== p.packageHash)
                throw Error('AGGREGATE_PACKAGE_HASH_MISMATCH');
        const status = new Map();
        for (const f of packages.flatMap((p: any) => p.facts))
            if (f.kind === 'HTTP_STATUS') {
                const key = f.kind + ':' + f.url, value = stableSerialize(f.value);
                if (status.has(key) && status.get(key) !== value)
                    throw Error('AGGREGATE_STATUS_CONFLICT');
                status.set(key, value);
            }
        const seen = new Set(), facts = packages.flatMap((p: any) => p.facts.map((f: any) => ({ ...f, sourcePackageHash: p.packageHash }))).filter((f: any) => {
            const key = stableSerialize({ kind: f.kind, url: f.url, value: f.value, evidenceHash: f.evidenceHash, provenance: f.provenance, sourcePackageHash: f.sourcePackageHash });
            if (seen.has(key))
                return false;
            seen.add(key);
            return true;
        }).sort((a: any, b: any) => stableSerialize(a).localeCompare(stableSerialize(b)));
        if (manifest && (!manifest.id || !/^[a-f0-9]{64}$/.test(manifest.manifestHash)))
            throw Error('AGGREGATE_MANIFEST_INVALID');
        const aggregate: any = { id: undefined, resultId: null, domain, schemaVersion: 'site-evidence-package-v1', terminalStatus: 'EVIDENCE_READY', visitedUrls: uniqueSorted(packages.flatMap((p: any) => p.visitedUrls)), redirects: packages.flatMap((p: any) => p.redirects).sort((a: any, b: any) => stableSerialize(a).localeCompare(stableSerialize(b))), facts, counters: packages.reduce((s: any, p: any) => ({ httpRequests: s.httpRequests + p.counters.httpRequests, browserRequests: s.browserRequests + p.counters.browserRequests, browserContexts: s.browserContexts + p.counters.browserContexts }), { httpRequests: 0, browserRequests: 0, browserContexts: 0 }), packageHash: '', aggregation: { schemaVersion: 'site-evidence-aggregation-v1', packages: packages.map((p: any) => ({ id: p.id, packageHash: p.packageHash })), ...manifest ? { acceptedEvidenceManifest: { ...manifest } } : {} } };
        aggregate.packageHash = digest(packageCanonical(aggregate));
        return { aggregate, snapshot: deriveSiteState(aggregate) };
    }
    function ordered(v: any, keys: any): any {
        if (!rec(v) || Object.keys(v).some((k: any) => !keys.includes(k)))
            throw Error('AGGREGATE_UNKNOWN_SOURCE_KEYS');
        return Object.fromEntries(keys.filter((k: any) => Object.hasOwn(v, k)).map((k: any) => [k, v[k]]));
    }
    function reconstructHttpAggregate(o: any): any {
        const target = (t: any) => {
            const extra = t.targetType === 'field' ? ['formIndex', 'tag', 'type', 'name', 'id', 'label', 'placeholder', 'cssHint'] : t.targetType === 'button' ? ['formIndex', 'role', 'tag', 'type', 'visibleText'] : t.targetType === 'link' ? ['role', 'visibleText'] : null;
            if (!extra)
                throw Error('AGGREGATE_TARGET_KIND');
            const result = ordered(t, ['pageUrl', 'targetType', 'observationMode', 'observedAt', ...extra, 'evidenceHash']), { evidenceHash, ...base } = result;
            if (result.observationMode !== 'http' || sha256(JSON.stringify(base)) !== evidenceHash)
                throw Error('AGGREGATE_TARGET_HASH');
            return result;
        };
        const form = (f: any) => {
            const result = ordered(f, ['pageUrl', 'formIndex', 'action', 'method', 'semanticType', 'fields', 'labels', 'buttons', 'buttonTargets']);
            result.fields = f.fields.map((v: any) => ordered(v, ['name', 'id', 'type', 'autocomplete', 'ariaLabel', 'placeholder', 'label']));
            result.buttonTargets = f.buttonTargets.map((v: any) => ordered(v, ['text', 'type']));
            return result;
        };
        return { entrypoints: ordered(o.observedEntrypoints, ['register', 'login', 'profile', 'placement', 'public']), targets: o.observedTargets.map(target), forms: o.forms.map(form), buttons: o.buttons, labels: o.labels, roles: o.roles, placeholders: o.placeholders, captchaMarkers: o.captchaMarkers, frameworkHints: o.frameworkHints, placementSurfaces: o.placementSurfaces.map((v: any) => ordered(v, ['pageUrl', 'href', 'text'])), policyUncertain: true, observedAt: o.observedAt.toISOString() };
    }
    return { autonomousHttp, aggregateSnapshot, reconstructHttpAggregate, packageCanonical };
}
const completeSource = completeSourceConstructors();
