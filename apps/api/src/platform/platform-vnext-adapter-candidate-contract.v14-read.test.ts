import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { stableSerialize } from "./platform-domain";
import { PlatformAiAdapterCandidateService } from "./platform-ai-adapter-candidate.service";
import {
  AI_ADAPTER_CANDIDATE_PROMPT_VERSION,
  AI_ADAPTER_CANDIDATE_PROMPT_VERSIONS,
  AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION,
  parseVNextAdapterCandidateDraft,
} from "./platform-vnext-adapter-candidate-contract";

/**
 * Read compatibility (parity port, RULINGS.md section 4): `accepted-evidence-vnext-candidate-v14` is the prompt version
 * the served build stamped on the drafts it generated. The combined version reads those rows under exactly the draft
 * validation every other version gets; the active prompt version (generation, idempotency keys, repair lineage) stays
 * v13. A row that fails validation is not an error while reading or listing; it is refused, with the use site's own
 * code, when something tries to use it.
 */
const V12 = "accepted-evidence-vnext-candidate-v12";
const V13 = "accepted-evidence-vnext-candidate-v13";
const V14 = "accepted-evidence-vnext-candidate-v14";
const V15 = "accepted-evidence-vnext-candidate-v15";

describe("accepted-evidence-vnext-candidate-v14 is a READ version only", () => {
  it("keeps the active prompt version at v13 and appends v14 after it, the v1..v13 list unchanged", () => {
    expect(AI_ADAPTER_CANDIDATE_PROMPT_VERSION).toBe(V13);
    expect(AI_ADAPTER_CANDIDATE_SERVED_READ_PROMPT_VERSION).toBe(V14);
    expect(AI_ADAPTER_CANDIDATE_PROMPT_VERSIONS).toEqual([...Array.from({ length: 13 }, (_, index) => `accepted-evidence-vnext-candidate-v${index + 1}`), V14]);
    expect(AI_ADAPTER_CANDIDATE_PROMPT_VERSIONS).not.toContain(V15);
  });

  it("leaves a v13 draft byte- and hash-identical (same parse result as before the read version existed)", () => {
    const v13 = candidate({ promptVersion: V13 });
    // Computed with main (eca05529d7ab) code: this draft's hash does not depend on the accepted version list.
    expect(v13.candidateHash).toBe(V13_PLAIN_CANDIDATE_HASH);
    expect(parseVNextAdapterCandidateDraft(v13)).toEqual(v13);
  });

  it("accepts a valid v14 draft on read, with its stored hash and ref", () => {
    const v14 = candidate({ promptVersion: V14 });
    const parsed = parseVNextAdapterCandidateDraft(v14);
    expect(parsed).toEqual(v14);
    expect(parsed?.source.promptVersion).toBe(V14);
    expect(parsed?.candidateHash).toBe(v14.candidateHash);
    // The prompt version is inside the hash: a v14 row cannot be relabelled as the active version, or the reverse.
    expect(parseVNextAdapterCandidateDraft({ ...v14, source: { ...v14.source, promptVersion: V13 } })).toBeNull();
    expect(parseVNextAdapterCandidateDraft({ ...candidate({ promptVersion: V13 }), source: { ...v14.source } })).toBeNull();
  });

  it("validates a v14 draft carrying the served-shape e-mail-verification declaration, bound into its hash", () => {
    // The served build's draft declaration is `emailVerification: { shapes: [...] }` (sorted, unique, MAGIC_LINK|OTP),
    // only on an ACCOUNT_REQUIRED SEMANTIC_BROWSER draft whose registration fills EMAIL: the same rule main applies.
    for (const shapes of [["MAGIC_LINK"], ["OTP"], ["MAGIC_LINK", "OTP"]]) {
      const declaring = candidate({ promptVersion: V14, emailVerification: { shapes } });
      expect(parseVNextAdapterCandidateDraft(declaring)).toMatchObject({ source: { promptVersion: V14 }, emailVerification: { shapes } });
      expect(parseVNextAdapterCandidateDraft({ ...declaring, emailVerification: undefined })).toBeNull();
    }
    const staged = candidate({ promptVersion: V14, planningMode: "STAGED", entrypoints: { register: "https://site.test/register" }, routes: { REGISTRATION: baseRoutes().REGISTRATION },
      unresolvedStages: ["PLACEMENT", "PUBLIC_VERIFICATION"], emailVerification: { shapes: ["MAGIC_LINK"] } });
    expect(parseVNextAdapterCandidateDraft(staged)).toMatchObject({ planningMode: "STAGED", emailVerification: { shapes: ["MAGIC_LINK"] } });
  });

  it.each([
    ["an unsorted declaration", { emailVerification: { shapes: ["OTP", "MAGIC_LINK"] } }],
    ["an unknown shape", { emailVerification: { shapes: ["SMS"] } }],
    ["an empty declaration", { emailVerification: { shapes: [] } }],
    ["an extra declaration key", { emailVerification: { shapes: ["MAGIC_LINK"], proven: ["MAGIC_LINK"] } }],
    ["the adapter-shaped declaration on a draft", { emailVerification: { declared: ["MAGIC_LINK"], proven: ["MAGIC_LINK"] } }],
    ["a declaration on an ACCOUNTLESS draft", { state: "DRAFT", accountRoute: "ACCOUNTLESS", emailVerification: { shapes: ["MAGIC_LINK"] } }],
    ["a declaration without an EMAIL fill", { routes: { ...baseRoutes(), REGISTRATION: baseRoutes().REGISTRATION.map((action) => action.valueRef === "EMAIL" ? { ...action, valueRef: "USERNAME", semanticFamily: "FIELD:USERNAME" } : action) }, emailVerification: { shapes: ["MAGIC_LINK"] } }],
    ["a route action outside the candidate vocabulary", { routes: { ...baseRoutes(), REGISTRATION: [...baseRoutes().REGISTRATION, { tool: "CLICK", derivedIntent: "EMAIL_VERIFICATION_SUBMIT", valueRef: null, semanticFamily: "COMMIT:VERIFICATION", evidenceReferenceId: "ref-verify" }] } }],
  ])("refuses a malformed v14 draft: %s", (_label, overrides) => {
    expect(parseVNextAdapterCandidateDraft(candidate({ promptVersion: V14, ...overrides }))).toBeNull();
  });

  it("refuses a v14 draft whose stored hash or ref does not cover its body", () => {
    const v14 = candidate({ promptVersion: V14 });
    expect(parseVNextAdapterCandidateDraft({ ...v14, candidateHash: `sha256:${"0".repeat(64)}` })).toBeNull();
    expect(parseVNextAdapterCandidateDraft({ ...v14, candidateRef: "adapter-candidate-draft:tampered" })).toBeNull();
    expect(parseVNextAdapterCandidateDraft({ ...v14, entrypoints: { ...v14.entrypoints as object, login: "https://site.test/other" } })).toBeNull();
  });

  it("keeps v12 accepted and v15 refused exactly as main does", () => {
    // main (eca05529d7ab): v12 parses, v14 and v15 are refused; here only v14 changes.
    expect(parseVNextAdapterCandidateDraft(candidate({ promptVersion: V12 }))).not.toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ promptVersion: V15 }))).toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ promptVersion: V15, emailVerification: { shapes: ["MAGIC_LINK"] } }))).toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ promptVersion: "accepted-evidence-vnext-candidate-v14 " }))).toBeNull();
    expect(parseVNextAdapterCandidateDraft(candidate({ promptVersion: "ACCEPTED-EVIDENCE-VNEXT-CANDIDATE-V14" }))).toBeNull();
  });

  it("never throws while reading a mixed listing; each row parses or is null", () => {
    const rows: unknown[] = [
      candidate({ promptVersion: V12 }),
      candidate({ promptVersion: V13 }),
      candidate({ promptVersion: V14 }),
      candidate({ promptVersion: V14, emailVerification: { shapes: ["MAGIC_LINK", "OTP"] } }),
      candidate({ promptVersion: V14, emailVerification: { shapes: ["OTP", "MAGIC_LINK"] } }),
      candidate({ promptVersion: V14, emailVerification: null }),
      candidate({ promptVersion: V15 }),
      { ...candidate({ promptVersion: V14 }), source: null },
      { ...candidate({ promptVersion: V14 }), routes: { REGISTRATION: "not-a-route" } },
      { ...candidate({ promptVersion: V14 }), routes: { REGISTRATION: [null, 1, "x"] } },
      { ...candidate({ promptVersion: V14 }), emailVerification: { shapes: { length: 1 } } },
      { ...candidate({ promptVersion: V14 }), entrypoints: { register: 42 } },
      null, undefined, 0, "", "row", [], {}, { schemaVersion: "vnext-adapter-candidate-draft/v1" },
    ];
    const results = rows.map((row) => () => parseVNextAdapterCandidateDraft(row));
    for (const read of results) expect(read).not.toThrow();
    expect(results.map((read) => read() !== null)).toEqual([true, true, true, true, ...Array.from({ length: rows.length - 4 }, () => false)]);
  });
});

describe("a v14 draft at its use sites", () => {
  it("approves a valid STATIC_VALIDATED v14 draft for the project canary", async () => {
    const { service, updates } = reviewHarness(candidate({ promptVersion: V14, emailVerification: { shapes: ["MAGIC_LINK"] } }));
    await expect(service.review("draft-v14", "approve", "served row review", operator)).resolves.toMatchObject({ status: "CANARY_ELIGIBLE" });
    expect(updates).toEqual([{ where: { id: "draft-v14", status: "STATIC_VALIDATED" }, data: { status: "CANARY_ELIGIBLE" } }]);
  });

  it("refuses a malformed v14 draft with ai_adapter_candidate_review_not_allowed and changes nothing", async () => {
    const { service, updates } = reviewHarness(candidate({ promptVersion: V14, emailVerification: { shapes: ["OTP", "MAGIC_LINK"] } }));
    await expect(service.review("draft-v14", "approve", "served row review", operator)).rejects.toThrow("ai_adapter_candidate_review_not_allowed");
    expect(updates).toEqual([]);
  });

  it("refuses a v15 draft with the same code", async () => {
    const { service, updates } = reviewHarness(candidate({ promptVersion: V15 }));
    await expect(service.review("draft-v14", "approve", "served row review", operator)).rejects.toThrow("ai_adapter_candidate_review_not_allowed");
    expect(updates).toEqual([]);
  });
});

/** sha256 candidate hash of `candidate({ promptVersion: v13 })`, computed with main (eca05529d7ab) code. */
const V13_PLAIN_CANDIDATE_HASH = "sha256:05ec45667e139365c3bc32926d25be619eeb797d8739613a71aac937100249ac";

const operator = { sub: "operator-1", role: "operator", email: "operator@example.test" } as never;

function reviewHarness(contract: Record<string, unknown>) {
  const updates: unknown[] = [];
  let row: Record<string, unknown> = { id: "draft-v14", siteId: "site-1", status: "STATIC_VALIDATED", candidateRef: contract.candidateRef, manifestHash: "a".repeat(64), contract };
  const tx = {
    $executeRaw: async () => 1,
    user: { findUnique: async () => ({ id: "operator-1", role: "operator", isActive: true }) },
    vNextAdapterCandidateDraft: {
      findUnique: async () => row,
      updateMany: async (args: { where: unknown; data: Record<string, unknown> }) => { updates.push(args); row = { ...row, ...args.data }; return { count: 1 }; },
      findUniqueOrThrow: async () => row,
    },
    adapterFactoryCandidate: { upsert: async () => ({}) },
    auditEvent: { create: async () => ({}) },
  };
  const prisma = { $transaction: async (work: (client: typeof tx) => Promise<unknown>) => work(tx) };
  const flags = { assertPipelineEnabled: () => undefined };
  return { service: new PlatformAiAdapterCandidateService(prisma as never, flags as never, {} as never, {} as never), updates };
}

type Action = { tool: string; derivedIntent: string; valueRef: string | null; semanticFamily: string; evidenceReferenceId: string };

function baseRoutes() {
  const action = (tool: string, derivedIntent: string, valueRef: string | null, semanticFamily: string, evidenceReferenceId: string): Action => ({ tool, derivedIntent, valueRef, semanticFamily, evidenceReferenceId });
  return {
    REGISTRATION: [
      action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:REGISTRATION", "ref-register"),
      action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-register-email"),
      action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-register-password"),
      action("CLICK", "REGISTRATION_SUBMIT", null, "COMMIT:REGISTRATION", "ref-register-submit"),
    ],
    LOGIN: [
      action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:LOGIN", "ref-login"),
      action("FILL", "NON_MUTATING_CONTROL", "EMAIL", "FIELD:EMAIL", "ref-login-email"),
      action("FILL", "NON_MUTATING_CONTROL", "PASSWORD", "FIELD:PASSWORD", "ref-login-password"),
      action("CLICK", "LOGIN_SUBMIT", null, "COMMIT:LOGIN", "ref-login-submit"),
    ],
    PLACEMENT: [
      action("NAVIGATE", "NAVIGATION", null, "NAVIGATION:PLACEMENT", "ref-placement"),
      action("FILL", "NON_MUTATING_CONTROL", "WEBSITE", "FIELD:WEBSITE", "ref-website"),
      action("CLICK", "PLACEMENT_WRITE", null, "COMMIT:PLACEMENT", "ref-placement-submit"),
    ],
  };
}

/** A complete fresh-registration candidate under `promptVersion`, re-hashed after any override. */
function candidate(input: Record<string, unknown> & { promptVersion: string }) {
  const { promptVersion, ...overrides } = input;
  const body: Record<string, unknown> = {
    schemaVersion: "vnext-adapter-candidate-draft/v1",
    exactDomain: "site.test",
    state: "STATIC_VALIDATED",
    routability: "UNKNOWN",
    certification: "NOT_ELIGIBLE",
    accountRoute: "ACCOUNT_REQUIRED",
    executor: { kind: "SEMANTIC_BROWSER" },
    source: {
      acceptedEvidenceManifestId: "manifest-served",
      manifestHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      aggregatePackageHash: "c".repeat(64),
      packages: [{ id: "package-served", packageHash: "d".repeat(64) }],
      promptVersion,
      attemptOrdinal: 1,
    },
    entrypoints: { register: "https://site.test/register", login: "https://site.test/login", placement: "https://site.test/profile" },
    routes: baseRoutes(),
    unresolvedStages: ["PUBLIC_VERIFICATION"],
    proof: { accountProven: false, placementPersisted: false, publicEvidenceId: null },
    repair: { used: 0, max: 1 },
    ...overrides,
  };
  const candidateHash = `sha256:${digest(body)}`;
  const candidateRef = `adapter-candidate-draft:${digest({ ...body, candidateHash })}`;
  return { ...body, candidateRef, candidateHash } as Record<string, unknown> & { candidateHash: string; candidateRef: string; source: Record<string, unknown> };
}

function digest(value: unknown) { return createHash("sha256").update(stableSerialize(value)).digest("hex"); }
