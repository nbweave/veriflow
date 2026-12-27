import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { deriveSiteState, type SiteEvidencePackageInput } from "./platform-site-state-model";
import { buildSyntheticDirectoryEvidencePackage, SYNTHETIC_SITE_PROVENANCE } from "./testing/synthetic-site-state-fixture";

function digest(value: unknown) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex");
}

function withFact(input: SiteEvidencePackageInput, fact: Omit<SiteEvidencePackageInput["facts"][number], "evidenceHash">) {
  const facts = [...input.facts, { ...fact, evidenceHash: digest(fact) }];
  const canonical = {
    schemaVersion: input.schemaVersion,
    domain: input.domain,
    resultId: input.resultId,
    terminalStatus: input.terminalStatus,
    visitedUrls: input.visitedUrls,
    redirects: input.redirects,
    facts,
    counters: input.counters
  };
  return { ...input, facts, packageHash: digest(canonical) };
}

describe("deriveSiteState", () => {
  it("derives a deterministic immutable snapshot from the synthetic directory evidence package", () => {
    const input = buildSyntheticDirectoryEvidencePackage();
    const first = deriveSiteState(input);
    const second = deriveSiteState(input);

    expect(first).toEqual(second);
    expect(first.schemaVersion).toBe("site-state-snapshot-v1");
    expect(first.snapshotHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.source).toMatchObject({
      packageId: "pkg-synthetic-directory-1",
      resultId: "res-synthetic-directory-1",
      domain: "directory-fixture-a.example",
      packageHash: input.packageHash,
      packageHashVerified: true,
      terminalStatus: "EVIDENCE_READY"
    });
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.pages)).toBe(true);
  });

  it("does not mutate or freeze the source package while freezing the snapshot", () => {
    const input = buildSyntheticDirectoryEvidencePackage();
    const sourceValue = input.facts[0]!.value as Record<string, unknown>;

    deriveSiteState(input);

    expect(Object.isFrozen(input)).toBe(false);
    expect(Object.isFrozen(sourceValue)).toBe(false);
    sourceValue.title = "caller-owned";
    expect(sourceValue.title).toBe("caller-owned");
  });

  it("groups facts by URL and every form-scoped fact by formIndex", () => {
    const snapshot = deriveSiteState(buildSyntheticDirectoryEvidencePackage());
    const loginPage = snapshot.pages.find((page) => page.url === "https://directory-fixture-a.example/login");

    expect(loginPage).toBeDefined();
    expect(loginPage?.forms.map((form) => [form.formIndex, form.state, form.facts.length])).toEqual([
      [0, "confirmed", 3],
      [1, "confirmed", 5]
    ]);
    expect(loginPage?.forms[1]).toMatchObject({
      formIndex: 1,
      semanticType: "LOGIN",
      method: "POST",
      action: "https://directory-fixture-a.example/login"
    });
    expect(loginPage?.forms[1]?.facts.map((fact) => fact.kind)).toEqual([
      "FORM",
      "CONTROL",
      "CONTROL",
      "CONTROL",
      "CONTROL"
    ]);
    expect(loginPage?.pageFacts.every((fact) => fact.formIndex === null)).toBe(true);
  });

  it("separates confirmed, observed, candidate, and unknown states without guessing", () => {
    const snapshot = deriveSiteState(buildSyntheticDirectoryEvidencePackage());

    expect(snapshot.states.login.state).toBe("confirmed");
    expect(snapshot.states.login.value).toEqual({
      url: "https://directory-fixture-a.example/login",
      formIndex: 1,
      method: "POST",
      action: "https://directory-fixture-a.example/login",
      usernameField: "user",
      passwordField: "pass",
      submitField: "login"
    });
    expect(snapshot.states.framework.state).toBe("observed");
    expect(snapshot.states.framework.value).toEqual(["PHP Link Directory 5.3"]);
    expect(snapshot.states.registration.state).toBe("candidate");
    expect(snapshot.states.registration.value).toEqual(["https://directory-fixture-a.example/user/register"]);
    expect(snapshot.states.registration.rejections).toEqual([]);
    expect(snapshot.states.placement.state).toBe("candidate");
    expect(snapshot.states.placement.value).toEqual(["https://directory-fixture-a.example/submit"]);
    expect(snapshot.states.publicPage.state).toBe("candidate");
    expect(snapshot.states.publicPage.value).toEqual(["https://directory-fixture-a.example/"]);
    expect(snapshot.states.publicationOutcome).toMatchObject({ state: "unknown", value: null });
    expect(snapshot.states.moderationOutcome).toMatchObject({ state: "unknown", value: null });

    const registerPage = snapshot.pages.find((page) => page.url === "https://directory-fixture-a.example/register");
    expect(registerPage?.httpStatus).toEqual({ state: "unknown", value: null });
  });

  it("rejects only an exact candidate with direct negative evidence, never from URL semantics", () => {
    const input = withFact(buildSyntheticDirectoryEvidencePackage(), {
      kind: "HTTP_STATUS",
      url: "https://directory-fixture-a.example/user/register",
      value: { status: 410 },
      provenance: {
        mode: "http",
        sourceId: "fixture-negative-evidence",
        observedAt: "2026-08-06T12:00:00.000Z"
      }
    });
    const snapshot = deriveSiteState(input);

    expect(snapshot.states.registration).toMatchObject({
      state: "rejected",
      value: null,
      rejections: [{
        url: "https://directory-fixture-a.example/user/register",
        code: "http_status_410"
      }]
    });
    expect(snapshot.states.placement.state).toBe("candidate");
    expect(snapshot.pages.find((page) => page.url === "https://directory-fixture-a.example/user/register")).toMatchObject({
      state: "rejected",
      httpStatus: { state: "observed", value: 410 }
    });

    const rejectedLogin = deriveSiteState(withFact(buildSyntheticDirectoryEvidencePackage(), {
      kind: "HTTP_STATUS",
      url: "https://directory-fixture-a.example/login",
      value: { status: 404 },
      provenance: {
        mode: "http",
        sourceId: "fixture-negative-evidence",
        observedAt: "2026-08-06T12:00:00.000Z"
      }
    }));
    expect(rejectedLogin.states.login).toMatchObject({ state: "rejected", value: null });
  });

  it("computes exact evidence gaps for the first adapter-design boundary", () => {
    const snapshot = deriveSiteState(buildSyntheticDirectoryEvidencePackage());

    expect(snapshot.evidenceGaps.map((gap) => gap.code)).toEqual([
      "HTTP_RESPONSE_STATUS",
      "LOGIN_OUTCOME_ASSERTIONS",
      "REGISTRATION_FORM",
      "AUTHENTICATED_PLACEMENT_SURFACE",
      "PLACEMENT_FORM",
      "PLACEMENT_OUTCOME_MARKERS",
      "CANDIDATE_PUBLIC_URL_EXTRACTION",
      "PUBLIC_VERIFICATION_ASSERTIONS"
    ]);
  });

  it("preserves package, fact, source-evidence, and provenance lineage", () => {
    const input = buildSyntheticDirectoryEvidencePackage();
    const snapshot = deriveSiteState(input);
    const login = snapshot.states.login;
    const loginFormFact = input.facts.find((fact) => fact.kind === "FORM" && (fact.value as { formIndex?: number }).formIndex === 1)!;

    expect(snapshot.lineage).toMatchObject({
      packageHash: input.packageHash,
      factCount: input.facts.length,
      sourceIds: [SYNTHETIC_SITE_PROVENANCE.sourceId]
    });
    expect(snapshot.lineage.factHashes).toHaveLength(input.facts.length);
    expect(login.lineage.factHashes).toContain(loginFormFact.evidenceHash);
    expect(login.lineage.sourceEvidenceHashes).toHaveLength(5);
    expect(login.lineage.provenance).toEqual([SYNTHETIC_SITE_PROVENANCE]);
  });

  it("stores one canonical evidence reference per fact and binds lineage to those references", () => {
    const input = buildSyntheticDirectoryEvidencePackage();
    const snapshot = deriveSiteState(input);
    const login = snapshot.states.login;
    const loginFormFact = input.facts.find((fact) => fact.kind === "FORM" && (fact.value as { formIndex?: number }).formIndex === 1)!;

    expect(snapshot.evidenceReferences).toHaveLength(input.facts.length);
    expect(new Set(snapshot.evidenceReferences.map((reference) => reference.id)).size).toBe(input.facts.length);
    expect(snapshot.evidenceReferences.every((reference) =>
      reference.packageHash === snapshot.source.packageHash && reference.id.startsWith("evidence:"))).toBe(true);
    expect(login.lineage.evidenceReferenceIds).toHaveLength(5);
    expect(login.lineage.evidenceReferenceIds.every((id) =>
      snapshot.evidenceReferences.some((reference) => reference.id === id))).toBe(true);
    expect(snapshot.evidenceReferences.find((reference) =>
      reference.factHash === loginFormFact.evidenceHash)).toMatchObject({
      kind: "FORM",
      url: "https://directory-fixture-a.example/login",
      formIndex: 1,
      provenance: SYNTHETIC_SITE_PROVENANCE
    });
  });

  it("fails closed when the package payload no longer matches its immutable hash", () => {
    const input = buildSyntheticDirectoryEvidencePackage();
    input.facts[0]!.value = { title: "tampered" };

    expect(() => deriveSiteState(input)).toThrowError("site_state_package_hash_mismatch");
  });

  it("does not invoke fetch while deriving state", () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error("network_not_allowed")));
    vi.stubGlobal("fetch", fetchSpy);

    deriveSiteState(buildSyntheticDirectoryEvidencePackage());

    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
