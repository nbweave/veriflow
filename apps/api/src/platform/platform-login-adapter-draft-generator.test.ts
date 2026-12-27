import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { generateLoginAdapterDraft } from "./platform-login-adapter-draft-generator";
import { siteStateSnapshotCanonical, type SiteStateSnapshot } from "./platform-site-state-model";
import { buildSyntheticDirectorySnapshot } from "./testing/synthetic-site-state-fixture";

describe("generateLoginAdapterDraft", () => {
  it("creates an immutable login-only draft that needs more evidence", () => {
    const snapshot = buildSyntheticDirectorySnapshot();
    const draft = generateLoginAdapterDraft(snapshot);

    expect(draft).toMatchObject({
      schemaVersion: "adapter-draft-v1",
      scope: "LOGIN",
      status: "NEEDS_MORE_EVIDENCE",
      sandboxEligible: false,
      generator: {
        version: "login-adapter-draft-generator-v1",
        aiCalled: false
      },
      source: {
        domain: "directory-fixture-a.example",
        siteStateSnapshotHash: snapshot.snapshotHash,
        siteEvidencePackageHash: snapshot.source.packageHash
      },
      loginFlow: {
        entrypoint: "https://directory-fixture-a.example/login",
        formIndex: 1,
        method: "POST",
        action: "https://directory-fixture-a.example/login",
        bindings: {
          username: { fieldName: "user", valueFrom: "username" },
          password: { fieldName: "pass", valueFrom: "password" },
          submit: { fieldName: "login" }
        },
        assertions: []
      },
      assumptions: []
    });
    expect(draft.missingEvidence.map((gap) => gap.code)).toEqual([
      "HTTP_RESPONSE_STATUS",
      "LOGIN_OUTCOME_ASSERTIONS"
    ]);
    expect(Object.isFrozen(draft)).toBe(true);
    expect(Object.isFrozen(draft.loginFlow)).toBe(true);
  });

  it("retains only canonical login evidence and never materializes guessed DSL", () => {
    const draft = generateLoginAdapterDraft(buildSyntheticDirectorySnapshot());

    expect(draft.evidenceReferences).toHaveLength(5);
    expect(draft.evidenceReferences.map((reference) => reference.id)).toEqual(
      [...draft.evidenceReferences.map((reference) => reference.id)].sort()
    );
    expect(draft.loginFlow?.bindings.username.evidenceReferenceIds).toHaveLength(1);
    expect(draft.loginFlow?.bindings.password.evidenceReferenceIds).toHaveLength(1);
    expect(draft.loginFlow?.bindings.submit.evidenceReferenceIds).toHaveLength(2);
    expect(JSON.stringify(draft)).not.toMatch(/selector|cssFallback|placement|registration|publicPage|proposedDsl/u);
  });

  it("is deterministic for the synthetic reference snapshot", () => {
    const first = generateLoginAdapterDraft(buildSyntheticDirectorySnapshot());
    const second = generateLoginAdapterDraft(buildSyntheticDirectorySnapshot());

    expect(first).toEqual(second);
    expect(first.draftHash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("accepts deterministic aggregate provenance and preserves its exact package set in draft lineage", () => {
    const snapshot = aggregateSnapshot();
    const first = generateLoginAdapterDraft(snapshot);
    const second = generateLoginAdapterDraft(snapshot);

    expect(first).toEqual(second);
    expect(first.source.aggregation).toEqual(snapshot.source.aggregation);
    expect(first.source.aggregation?.packages.map((item) => item.packageHash)).toEqual([
      snapshot.source.aggregation!.packages[0]!.packageHash,
      "f6caa7ef0d00b3ae4e3b2b9e5e03185bbd9c9a507609ad7f60e2adb59003456c"
    ]);
    expect(Object.isFrozen(first.source.aggregation)).toBe(true);
    expect(Object.isFrozen(first.source.aggregation?.packages)).toBe(true);

    const aggregateWrappedEvidence = aggregateSnapshot();
    for (const reference of aggregateWrappedEvidence.evidenceReferences) reference.packageHash = aggregateWrappedEvidence.source.packageHash;
    rehash(aggregateWrappedEvidence);
    expect(generateLoginAdapterDraft(aggregateWrappedEvidence).source.aggregation).toEqual(snapshot.source.aggregation);
  });

  it("preserves every valid aggregate login-control reference without choosing a winner", () => {
    const snapshot = aggregateSnapshot();
    const loginForm = snapshot.pages.find((page) => page.url === "https://directory-fixture-a.example/login")!.forms.find((form) => form.formIndex === 1)!;
    for (const fieldName of ["user", "pass"]) {
      const fact = loginForm.facts.find((item) => item.kind === "CONTROL" && (item.value as { cssHint?: string }).cssHint === `[name="${fieldName}"]`)!;
      const originalReference = snapshot.evidenceReferences.find((reference) => reference.id === fact.evidenceReferenceId)!;
      const evidenceReferenceId = `${fact.evidenceReferenceId}:runner`;
      loginForm.facts.push({ ...structuredClone(fact), evidenceReferenceId });
      snapshot.evidenceReferences.push({ ...structuredClone(originalReference), id: evidenceReferenceId, packageHash: snapshot.source.aggregation!.packages[1]!.packageHash });
      snapshot.states.login.lineage.evidenceReferenceIds.push(evidenceReferenceId);
    }
    rehash(snapshot);

    const draft = generateLoginAdapterDraft(snapshot);

    expect(draft.loginFlow?.bindings.username.evidenceReferenceIds).toHaveLength(2);
    expect(draft.loginFlow?.bindings.password.evidenceReferenceIds).toHaveLength(2);
    expect(draft.loginFlow?.bindings.username.evidenceReferenceIds).toEqual([...draft.loginFlow!.bindings.username.evidenceReferenceIds].sort());
    expect(draft.loginFlow?.bindings.password.evidenceReferenceIds).toEqual([...draft.loginFlow!.bindings.password.evidenceReferenceIds].sort());
  });

  it("keeps legacy and manifest-authoritative Draft identities explicit and deterministic", () => {
    const legacy = aggregateSnapshot();
    const authority = aggregateSnapshot(); authority.source.aggregation!.acceptedEvidenceManifest = { id: "manifest-a", manifestHash: "a".repeat(64) }; rehash(authority);
    const sameAuthority = structuredClone(authority);
    const otherAuthority = structuredClone(authority); otherAuthority.source.aggregation!.acceptedEvidenceManifest = { id: "manifest-b", manifestHash: "b".repeat(64) }; rehash(otherAuthority);
    const legacyDraft = generateLoginAdapterDraft(legacy), first = generateLoginAdapterDraft(authority), second = generateLoginAdapterDraft(sameAuthority), other = generateLoginAdapterDraft(otherAuthority);
    expect(authority.snapshotHash).toBe(legacy.snapshotHash);
    expect(first).toEqual(second); expect(first.draftHash).not.toBe(legacyDraft.draftHash); expect(other.draftHash).not.toBe(first.draftHash);
    expect(first.source.aggregation?.acceptedEvidenceManifest).toEqual(authority.source.aggregation?.acceptedEvidenceManifest);
  });

  it("fails closed for malformed aggregate provenance and mismatched evidence", () => {
    const unsupported = aggregateSnapshot();
    unsupported.source.aggregation!.schemaVersion = "unknown" as never;
    rehash(unsupported);
    expect(() => generateLoginAdapterDraft(unsupported)).toThrowError("adapter_draft_aggregate_provenance_invalid");

    const duplicate = aggregateSnapshot();
    duplicate.source.aggregation!.packages[1]!.id = duplicate.source.aggregation!.packages[0]!.id;
    rehash(duplicate);
    expect(() => generateLoginAdapterDraft(duplicate)).toThrowError("adapter_draft_aggregate_provenance_invalid");

    const unsorted = aggregateSnapshot();
    unsorted.source.aggregation!.packages.reverse();
    rehash(unsorted);
    expect(() => generateLoginAdapterDraft(unsorted)).toThrowError("adapter_draft_aggregate_provenance_invalid");

    const fakeResult = aggregateSnapshot();
    fakeResult.source.resultId = "fabricated-result";
    rehash(fakeResult);
    expect(() => generateLoginAdapterDraft(fakeResult)).toThrowError("adapter_draft_aggregate_provenance_invalid");

    const wrongDomain = aggregateSnapshot();
    wrongDomain.source.domain = "invalid domain";
    rehash(wrongDomain);
    expect(() => generateLoginAdapterDraft(wrongDomain)).toThrowError("adapter_draft_aggregate_provenance_invalid");

    const mismatchedEvidence = aggregateSnapshot();
    const evidenceId = mismatchedEvidence.states.login.lineage.evidenceReferenceIds[0];
    mismatchedEvidence.evidenceReferences.find((reference) => reference.id === evidenceId)!.packageHash = "b6caa7ef0d00b3ae4e3b2b9e5e03185bbd9c9a507609ad7f60e2adb59003456c";
    rehash(mismatchedEvidence);
    expect(() => generateLoginAdapterDraft(mismatchedEvidence)).toThrowError("adapter_draft_evidence_package_mismatch");

    const invalidHash = aggregateSnapshot();
    invalidHash.snapshotHash = "invalid";
    expect(() => generateLoginAdapterDraft(invalidHash)).toThrowError("adapter_draft_snapshot_hash_mismatch");

    const malformedManifest = aggregateSnapshot();
    malformedManifest.source.aggregation!.acceptedEvidenceManifest = { id: "manifest", manifestHash: "invalid" };
    rehash(malformedManifest);
    expect(() => generateLoginAdapterDraft(malformedManifest)).toThrowError("adapter_draft_aggregate_provenance_invalid");
  });

  it("fails closed when the immutable snapshot or its evidence bindings are changed", () => {
    const tampered = buildSyntheticDirectorySnapshot();
    tampered.states.login.value!.usernameField = "invented";
    expect(() => generateLoginAdapterDraft(tampered)).toThrowError("adapter_draft_snapshot_hash_mismatch");

    const missingReference = buildSyntheticDirectorySnapshot();
    missingReference.states.login.lineage.evidenceReferenceIds[0] = "evidence:missing";
    const { snapshotHash: _ignored, ...canonical } = missingReference;
    missingReference.snapshotHash = sha256(canonical);
    expect(() => generateLoginAdapterDraft(missingReference)).toThrowError("adapter_draft_evidence_reference_missing");
  });

  it("does not call network, AI, sandbox, promotion, or execution interfaces", () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error("network_not_allowed")));
    vi.stubGlobal("fetch", fetchSpy);

    const draft = generateLoginAdapterDraft(buildSyntheticDirectorySnapshot());

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(draft.generator.aiCalled).toBe(false);
    expect(draft).not.toHaveProperty("sandbox");
    expect(draft).not.toHaveProperty("promotion");
    expect(draft).not.toHaveProperty("executor");
    expect(draft).not.toHaveProperty("persistence");
    vi.unstubAllGlobals();
  });
});

function sha256(value: unknown) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

function aggregateSnapshot(): SiteStateSnapshot {
  const snapshot = buildSyntheticDirectorySnapshot();
  const basePackageHash = snapshot.source.packageHash;
  snapshot.source = {
    ...snapshot.source,
    packageId: null,
    resultId: null,
    packageHash: "a6caa7ef0d00b3ae4e3b2b9e5e03185bbd9c9a507609ad7f60e2adb59003456c",
    aggregation: {
      schemaVersion: "site-evidence-aggregation-v1",
      packages: [
        { id: "research", packageHash: basePackageHash },
        { id: "runner", packageHash: "f6caa7ef0d00b3ae4e3b2b9e5e03185bbd9c9a507609ad7f60e2adb59003456c" }
      ]
    }
  };
  rehash(snapshot);
  return snapshot;
}

function rehash(snapshot: SiteStateSnapshot) {
  snapshot.snapshotHash = sha256(siteStateSnapshotCanonical(snapshot));
}
