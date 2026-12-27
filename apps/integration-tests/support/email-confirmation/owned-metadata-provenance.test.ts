import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createSiteEvidencePackage } from "../../../api/src/platform/platform-research-batch-evidence";
import { classifyShortCodeOccurrences } from "./leak-scan";
import { fixturePermissionData, ownedMetadataProofs, type OwnedMetadataRows } from "./owned-metadata-provenance";
import { OWNED_HTTP_SANITIZATION_VERSIONS } from "./owned-metadata-provenance";
import { ANONYMOUS_ENRICHMENT_ACCEPTED_VERSIONS, ANONYMOUS_ENRICHMENT_VERSION } from "../../../api/src/platform/platform-anonymous-enrichment.service";
const empty = (): OwnedMetadataRows => ({ candidates: [], observations: [], packages: [], qualifications: [], manifests: [], audits: [], conveyors: [], attempts: [], mutations: [], budgets: [] });
describe("owned metadata requires recomputation and source relationships", () => {
    it("calibrates a real outer fact hash while retaining same-value unknown and inner controls", () => {
        const packaged = createSiteEvidencePackage({ domain: "proof.test", resultId: null, terminalStatus: "EVIDENCE_READY", facts: [{ kind: "REVIEW_UNKNOWN", url: "https://proof.test/register", value: { ordinary: true }, provenance: { mode: "http", sourceId: "proof-source", observedAt: "2026-10-27T12:00:00.000Z" } }], visitedUrls: ["https://proof.test/register"], redirects: [], counters: { httpRequests: 1, browserRequests: 0, browserContexts: 0 } });
        const rows = empty();
        rows.packages = [{ ...packaged, id: "proof-package" }];
        const proof = ownedMetadataProofs(rows).get("SiteEvidencePackage.facts|proof-package")!;
        const hash = packaged.facts[0]!.evidenceHash;
        // Conditioned oracle calibration from a fixed native generated hash; no OTP values are resampled.
        const code = /\d{4}/u.exec(hash)?.[0];
        expect(typeof code).toBe("string");
        expect(classifyShortCodeOccurrences(packaged.facts, code!, "", "root", "SiteEvidencePackage.facts", proof).hashes.length).toBe(1);
        for (const value of [
            [{ value: { evidenceHash: hash } }], [{ nested: { evidenceHash: hash } }], { cookies: [{ value: hash }] },
            { "0.evidenceHash": hash }, { "0": { evidenceHash: hash } }, { nested: { ["code-" + code]: "ordinary" } },
        ])
            expect(classifyShortCodeOccurrences(value, code!, "", "root", "SiteEvidencePackage.facts", proof).leaks.length).toBe(1);
        expect(classifyShortCodeOccurrences(packaged.facts, code!, "", "root", "SiteEvidencePackage.facts", { ...proof }).hashes.length).toBe(0);
    });
    it("does not issue proofs for opaque inputs and unlinked audit/fence copies", () => {
        const rows = empty();
        const leaf = "adapter-candidate-draft:" + "a".repeat(30) + "9357" + "b".repeat(30);
        rows.audits = [{ id: "audit", action: "vnext_adapter_candidate_approved_for_project_canary", entity: "VNextAdapterCandidateDraft", entityId: "unknown", metadata: { candidateRef: leaf, siteId: "unknown" } }];
        rows.conveyors = [{ id: "conveyor", policy: { routeFence: { candidateId: "unknown", candidateRef: leaf } } }];
        rows.attempts = [{ id: "attempt", conveyorId: "conveyor", siteId: "unknown", blockerDetail: { candidateId: "unknown", candidateRef: leaf } }];
        rows.budgets = [{ id: "budget", reservationKey: "mutation-budget:" + "a".repeat(30) + "9357" + "b".repeat(30) }];
        expect(ownedMetadataProofs(rows).size).toBe(0);
    });
});
describe("complete deterministic fixture permission constructor",()=>{
    it("owns the exact version/order/UTF-8 equation and complete create-data output",()=>{
        const siteId="reference-site",domain="reference.test";
        const permission={siteId,evidenceType:"synthetic",evidenceReference:"synthetic:reference.test",registrySource:"ec-loopback-fixture",registryRow:1,scope:["automation:execute","content:publish"]};
        const wire=JSON.stringify({schemaVersion:"email-confirmation-fixture-permission/v1",domain,permission});
        const expected=createHash("sha256").update(wire,"utf8").digest("hex");
        const generated=fixturePermissionData(siteId,domain);
        expect(generated).toEqual({...permission,registryDigest:expected});
        expect(Object.keys(generated)).toEqual(["siteId","evidenceType","evidenceReference","registrySource","registryRow","scope","registryDigest"]);
        expect(fixturePermissionData(siteId,domain).registryDigest===expected).toBe(true);
        expect(fixturePermissionData("foreign-site",domain).registryDigest===expected).toBe(false);
        expect(fixturePermissionData(siteId,"foreign.test").registryDigest===expected).toBe(false);
        expect(createHash("sha256").update(JSON.stringify({permission,domain,schemaVersion:"email-confirmation-fixture-permission/v1"})).digest("hex")===expected).toBe(false);
    });
    it("returns separate deeply frozen outputs without caller digest/body/callback inputs",()=>{
        const one=fixturePermissionData("reference-site","reference.test"),two=fixturePermissionData("reference-site","reference.test");
        expect(one===two).toBe(false);expect(one.scope===two.scope).toBe(false);expect(Object.isFrozen(one)).toBe(true);expect(Object.isFrozen(one.scope)).toBe(true);
        expect(()=>{(one as any).registryDigest="caller";}).toThrow();expect(()=>one.scope.push("caller")).toThrow();
        expect(()=>{(fixturePermissionData as any)("reference-site","reference.test",{registryDigest:"caller"});}).toThrow("FIXTURE_PERMISSION_INPUT_INVALID");
        expect(one.registryDigest===two.registryDigest).toBe(true);
    });
    it.each([[null,"reference.test"],[9357,"reference.test"],[{},"reference.test"],["","reference.test"],["site\u0000id","reference.test"],["site",null],["site",{}],["site","REFERENCE.test"],["site","https://reference.test"],["site","reference.test?caller=ordinary"],["site","reference.example"],["site","article-fixture-a.example"],["site","reference.test "],["site","-reference.test"]])("rejects nonprimitive/noncanonical fixture input %#",(id,domain)=>{
        expect(()=>fixturePermissionData(id as any,domain as any)).toThrow("FIXTURE_PERMISSION_INPUT_INVALID");
    });
});
describe("owned HTTP research sanitization versions", () => {
    // The real HTTP researcher now writes anonymous-enrichment-v4 rows (OTP loopback journeys read them back through
    // ownedMetadataProofs); the harness recomputes exactly the versions the product's package materializer accepts.
    it("accepts the active v4 and the older v2/v3 exactly as the product does, and never v5", () => {
        expect(ANONYMOUS_ENRICHMENT_VERSION).toBe("anonymous-enrichment-v4");
        expect([...OWNED_HTTP_SANITIZATION_VERSIONS]).toEqual([...ANONYMOUS_ENRICHMENT_ACCEPTED_VERSIONS]);
        expect(OWNED_HTTP_SANITIZATION_VERSIONS).toContain(ANONYMOUS_ENRICHMENT_VERSION);
        expect(OWNED_HTTP_SANITIZATION_VERSIONS).not.toContain("anonymous-enrichment-v5");
        expect(Object.isFrozen(OWNED_HTTP_SANITIZATION_VERSIONS)).toBe(true);
    });
});
