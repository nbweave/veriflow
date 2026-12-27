import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import { Prisma, PrismaClient, VNextAdapterCandidateDraftStatus, type VNextAdapterCandidateDraft } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { candidateEvidenceCatalog, PlatformAiAdapterCandidateService, type AiAdapterCandidateProposal } from "./platform-ai-adapter-candidate.service";
import type { PlatformModelPort } from "./platform-model-port";
import type { SiteStateSnapshot } from "./platform-site-state-model";

/**
 * Real-PostgreSQL verification of Family 16 subscription-agent proposal ingestion (X4, decision table, both lenses).
 *
 * Identical-submission idempotency rests on the database: the unique idempotencyKey, the composite unique
 * (acceptedEvidenceManifestId, manifestHash, snapshotHash, promptVersion, attemptOrdinal), and a settlement that writes
 * its "created" audit row in the same transaction. The unit tests prove this with fakes only; here concurrent calls race
 * on real rows. Only the accepted-evidence materializer (a fixed synthetic snapshot) and the model port (a local stub; it
 * must never be called on the agent path) are not product code. No provider, network or credential is involved.
 *
 * Runs only when CANONICAL_CONSISTENCY_TEST_DATABASE_URL points at a disposable loopback database whose name contains
 * "test" (give it a fresh database of its own, e.g. through the PostgreSQL runner that clones one per file).
 */
const databaseUrl = process.env.CANONICAL_CONSISTENCY_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const AUDIT_ACTION = "vnext_adapter_candidate_agent_proposal_submitted";
const hex = () => randomBytes(32).toString("hex");

suite("Family 16 agent-proposal submissions race on PostgreSQL (X4)", { timeout: 30_000 }, () => {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  beforeAll(async () => {
    await prisma.$connect();
    const [{ current_database: name }] = await prisma.$queryRawUnsafe<{ current_database: string }[]>("select current_database()");
    if (!/test/u.test(name)) throw new Error(`refusing to run against database ${name}; expected a disposable database whose name contains "test"`);
    const host = new URL(databaseUrl!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing to run against non-loopback host ${host}`);
  });
  afterAll(async () => prisma.$disconnect());

  /** A synthetic accepted-evidence snapshot (login and placement forms) for one fresh domain and manifest. */
  function snapshotFor(domain: string, manifestId: string, manifestHash: string): SiteStateSnapshot {
    const provenance = { mode: "browser" as const, sourceId: "observation-1", observedAt: "2026-08-22T00:00:00.000Z" };
    const lineage = (facts: any[]) => ({ packageHash: "e".repeat(64), factCount: facts.length, factHashes: facts.map((item) => item.evidenceHash), sourceEvidenceHashes: [], evidenceReferenceIds: facts.map((item) => item.evidenceReferenceId), sourceIds: facts.length ? ["observation-1"] : [], provenance: facts.length ? [facts[0].provenance] : [] });
    const unknown = () => ({ state: "unknown" as const, value: null, lineage: lineage([]) });
    const endpoint = (value: "unknown" | "candidate" = "unknown", urls: string[] | null = null) => ({ state: value, value: urls, rejections: [], lineage: lineage([]) });
    const fact = (id: string, kind: string, url: string, value: Record<string, unknown>) => ({ kind, url, formIndex: typeof value.formIndex === "number" ? value.formIndex : null, state: ["ENTRYPOINT_CANDIDATE", "PLACEMENT_OR_PUBLIC_CANDIDATE"].includes(kind) ? "candidate" as const : "observed" as const, value, evidenceHash: createHash("sha256").update(`${domain}:${id}`).digest("hex"), sourceEvidenceHash: null, evidenceReferenceId: id, provenance });
    const login = `https://${domain}/login`, placement = `https://${domain}/profile`;
    const facts = [
      fact("ref-login", "ENTRYPOINT_CANDIDATE", login, { type: "login", url: login }),
      fact("ref-email", "CONTROL", login, { formIndex: 0, targetType: "field", tag: "input", type: "email", name: "email", label: "Email", cssHint: "[name=\"email\"]" }),
      fact("ref-password", "CONTROL", login, { formIndex: 0, targetType: "field", tag: "input", type: "password", name: "password", label: "Password", cssHint: "[name=\"password\"]" }),
      fact("ref-login-submit", "CONTROL", login, { formIndex: 0, targetType: "button", tag: "button", type: "submit", visibleText: "Sign in" }),
      fact("ref-placement", "PLACEMENT_OR_PUBLIC_CANDIDATE", placement, { type: "placement", url: placement }),
      fact("ref-website", "CONTROL", placement, { formIndex: 1, targetType: "field", tag: "input", type: "url", name: "website", label: "Website", cssHint: "[name=\"website\"]" }),
      fact("ref-placement-submit", "CONTROL", placement, { formIndex: 1, targetType: "button", tag: "button", type: "submit", visibleText: "Save" }),
    ];
    const loginFacts = facts.slice(1, 4), placementFacts = facts.slice(5, 7);
    return {
      schemaVersion: "site-state-snapshot-v1",
      source: { packageId: null, resultId: null, domain, packageSchemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", packageHash: "e".repeat(64), packageHashVerified: true, createdAt: null, aggregation: { schemaVersion: "site-evidence-aggregation-v1", packages: [{ id: "package-1", packageHash: "f".repeat(64) }], acceptedEvidenceManifest: { id: manifestId, manifestHash } } },
      pages: [
        { url: login, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [facts[0]!], forms: [{ formIndex: 0, state: "confirmed", semanticType: "LOGIN", method: "POST", action: login, fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }], buttons: ["Sign in"], facts: loginFacts, lineage: lineage(loginFacts) }] },
        { url: placement, state: "observed", visited: true, httpStatus: { state: "observed", value: 200 }, pageFacts: [facts[4]!], forms: [{ formIndex: 1, state: "confirmed", semanticType: "PLACEMENT", method: "POST", action: placement, fields: [{ name: "website", type: "url" }], buttons: ["Save"], facts: placementFacts, lineage: lineage(placementFacts) }] },
      ],
      states: { login: { state: "confirmed", value: { url: login, formIndex: 0, method: "POST", action: login, usernameField: "email", passwordField: "password", submitField: "submit" }, lineage: lineage(loginFacts) }, framework: unknown(), registration: endpoint(), placement: endpoint("candidate", [placement]), publicPage: endpoint(), publicationOutcome: unknown(), moderationOutcome: unknown() },
      evidenceReferences: facts.map((item, ordinal) => ({ id: item.evidenceReferenceId, ordinal, packageHash: "f".repeat(64), factHash: item.evidenceHash, sourceEvidenceHash: null, kind: item.kind, url: item.url, formIndex: item.formIndex, provenance })),
      evidenceGaps: [], lineage: lineage(facts), snapshotHash: hex(),
    } as unknown as SiteStateSnapshot;
  }
  function proposalFor(snapshot: SiteStateSnapshot, q = .9): AiAdapterCandidateProposal {
    const aliases = new Map(candidateEvidenceCatalog(snapshot).map((item) => [item.referenceId, item.alias]));
    type Action = AiAdapterCandidateProposal["f"][number]["a"][number];
    const action = (t: Action["t"], id: string, v: Action["v"], i: Action["i"]) => ({ t, e: aliases.get(id)!, v, i });
    return { r: "ACCOUNT_REQUIRED", f: [
      { n: "LOGIN", a: [action("NAVIGATE", "ref-login", null, "NAVIGATION"), action("FILL", "ref-email", "EMAIL", "NON_MUTATING_CONTROL"), action("FILL", "ref-password", "PASSWORD", "NON_MUTATING_CONTROL"), action("CLICK", "ref-login-submit", null, "LOGIN_SUBMIT")] },
      { n: "PLACEMENT", a: [action("NAVIGATE", "ref-placement", null, "NAVIGATION"), action("FILL", "ref-website", "WEBSITE", "NON_MUTATING_CONTROL"), action("CLICK", "ref-placement-submit", null, "PLACEMENT_WRITE")] },
    ], m: ["PUBLIC_VERIFICATION_EVIDENCE_MISSING"], q };
  }

  /** One fresh site, operator and accepted-evidence manifest; services are built over `client` (the real client, or a
   * proxy of it that intercepts one seam). */
  async function fixture() {
    const s = randomUUID().slice(0, 12);
    const domain = `${s}.agent-proposal.example.test`;
    const manifestId = `manifest-${s}`, manifestHash = hex();
    const snapshot = snapshotFor(domain, manifestId, manifestHash);
    const site = await prisma.site.create({ data: { url: `https://${domain}`, domain, status: "active", automationAllowed: true } });
    const user = await prisma.user.create({ data: { email: `agent-proposal-${s}@example.test`, passwordHash: `fixture:${s}`, role: "operator" } });
    const operator = { sub: user.id, email: user.email, role: "operator" } as never;
    const materialize = vi.fn(async () => snapshot);
    const generate = vi.fn(async () => ({ value: proposalFor(snapshot), model: "fixture-model", inputTokens: 100, outputTokens: 50, costUsd: .008, durationMs: 12 }));
    const model: PlatformModelPort = { generate } as never;
    const flags = { enabled: vi.fn(() => true), assertPipelineEnabled: vi.fn() };
    const service = (client: PrismaClient = prisma) => new PlatformAiAdapterCandidateService(client as never, flags as never, { materialize } as never, model);
    const input = (proposal: unknown, sessionRef = `agent-session:${s}:seq-1`, agent = "codex") => ({ manifestId, expectedManifestHash: manifestHash, proposal: proposal as never, authoredBy: { agent, sessionRef } });
    const rows = () => prisma.vNextAdapterCandidateDraft.findMany({ where: { acceptedEvidenceManifestId: manifestId } });
    const audits = async () => (await prisma.auditEvent.findMany({ where: { userId: user.id }, orderBy: { createdAt: "asc" } }));
    const outcomes = async () => (await audits()).filter((event) => event.action === AUDIT_ACTION).map((event) => (event.metadata as Record<string, unknown>).outcome as string).sort();
    return { s, domain, manifestId, manifestHash, snapshot, site, user, operator, generate, service, input, rows, audits, outcomes };
  }
  const provenanceOf = (row: Pick<VNextAdapterCandidateDraft, "validation">) => (row.validation as { provenance?: Record<string, unknown> } | null)?.provenance;
  const settle = <T,>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

  /** A proxy of the real client whose interactive $transaction (the settlement of a supplied proposal) is intercepted. */
  function withTransaction(intercept: (original: PrismaClient["$transaction"], args: unknown[]) => Promise<unknown>): PrismaClient {
    const original = prisma.$transaction.bind(prisma) as PrismaClient["$transaction"];
    return new Proxy(prisma, {
      get(target, prop) {
        if (prop === "$transaction") return (...args: unknown[]) => intercept(original, args);
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  it("N=5 concurrent IDENTICAL submissions: one row, one id for every response, the creator's provenance, 1 created + 4 existing audits, no model call", async () => {
    const f = await fixture();
    const proposal = proposalFor(f.snapshot);
    const service = f.service();
    const sessionRefs = Array.from({ length: 5 }, (_unused, index) => `agent-session:${f.s}:seq-${index + 1}`);
    const results = await Promise.all(sessionRefs.map((sessionRef) => settle(service.createFromSubscriptionProposal(f.input(proposal, sessionRef), f.operator))));
    expect(results.map((result) => result.ok)).toEqual([true, true, true, true, true]);
    const responses = results.map((result) => (result as { value: VNextAdapterCandidateDraft }).value);
    const rows = await f.rows();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(new Set(responses.map((response) => response.id))).toEqual(new Set([row!.id]));
    expect(row!.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(row!.generationLeaseToken).toBeNull();
    // A response is the settled row, or (for a duplicate that arrived while the creator was still generating) the
    // in-flight GENERATING placeholder of that same row; never another row and never another provenance.
    for (const response of responses) {
      if (response.status === VNextAdapterCandidateDraftStatus.GENERATING) expect(provenanceOf(response)).toBeUndefined();
      else expect(response).toMatchObject({ id: row!.id, status: row!.status, candidateRef: row!.candidateRef, idempotencyKey: row!.idempotencyKey });
    }
    expect(f.generate).not.toHaveBeenCalled();
    // Exactly one submission per audit row, and the "created" one names the row's own provenance (creator unchanged).
    expect(await f.outcomes()).toEqual(["created", "existing", "existing", "existing", "existing"]);
    const all = await f.audits();
    expect(all).toHaveLength(5);
    expect(all.every((event) => event.action === AUDIT_ACTION && event.entityId === row!.id)).toBe(true);
    const created = all.find((event) => (event.metadata as Record<string, unknown>).outcome === "created")!.metadata as Record<string, any>;
    const provenance = provenanceOf(row!)!;
    expect(provenance).toMatchObject({ kind: "SUBSCRIPTION_AGENT", agent: "codex", sessionRef: created.authoredBy.sessionRef, proposalHash: created.proposalHash, submissionRef: created.submissionRef, ingestedBy: { userId: f.user.id, role: "operator" } });
    expect(new Set(all.map((event) => (event.metadata as Record<string, unknown>).submissionRef)).size).toBe(5);
    expect(new Set(all.map((event) => (event.metadata as Record<string, any>).authoredBy.sessionRef))).toEqual(new Set(sessionRefs));
  });

  it("pinned: an identical duplicate that arrives while the creator holds a live GENERATING lease returns that in-flight row (GENERATING, no provenance) and is audited as existing", async () => {
    const f = await fixture();
    const proposal = proposalFor(f.snapshot);
    let entered!: () => void; const settling = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const creatorClient = withTransaction(async (original, args) => { entered(); await gate; return (original as (...a: unknown[]) => Promise<unknown>)(...args); });
    const creator = settle(f.service(creatorClient).createFromSubscriptionProposal(f.input(proposal, `agent-session:${f.s}:creator`), f.operator));
    await settling;   // the creator has reserved the row (GENERATING, live lease) and is about to settle it
    const duplicate = await f.service().createFromSubscriptionProposal(f.input(proposal, `agent-session:${f.s}:duplicate`, "reviewer-agent"), f.operator);
    release();
    const created = await creator;
    expect(created.ok).toBe(true);
    const row = (created as { value: VNextAdapterCandidateDraft }).value;
    expect(duplicate.id).toBe(row.id);
    expect(duplicate.status).toBe(VNextAdapterCandidateDraftStatus.GENERATING);
    expect(duplicate.generationLeaseExpiresAt!.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(provenanceOf(duplicate)).toBeUndefined();
    expect(row.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(provenanceOf(row)).toMatchObject({ agent: "codex", sessionRef: `agent-session:${f.s}:creator` });
    expect(await f.rows()).toHaveLength(1);
    const all = await f.audits();
    expect(all.map((event) => [(event.metadata as Record<string, any>).outcome, (event.metadata as Record<string, any>).authoredBy.agent]).sort())
      .toEqual([["created", "codex"], ["existing", "reviewer-agent"]]);
    // Both audit rows name the one row (the duplicate's names the in-flight placeholder it returned).
    expect(all.every((event) => event.entityId === row.id)).toBe(true);
  });

  it("two DIFFERENT proposals for the same evidence and attempt, concurrently: one row; the other gets 409 attempt_already_used and one refused_conflict audit", async () => {
    const f = await fixture();
    const service = f.service();
    const results = await Promise.all([proposalFor(f.snapshot, .9), proposalFor(f.snapshot, .5)]
      .map((proposal, index) => settle(service.createFromSubscriptionProposal(f.input(proposal, `agent-session:${f.s}:different-${index}`), f.operator))));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const refused = results.filter((result) => !result.ok) as Array<{ ok: false; error: unknown }>;
    expect(refused).toHaveLength(1);
    expect(refused[0]!.error).toBeInstanceOf(ConflictException);
    expect((refused[0]!.error as ConflictException).message).toBe("ai_adapter_candidate_attempt_already_used");
    const rows = await f.rows();
    expect(rows).toHaveLength(1);
    const winner = (results.find((result) => result.ok) as { value: VNextAdapterCandidateDraft }).value;
    expect(rows[0]!.id).toBe(winner.id);
    expect(rows[0]!.status).toBe(VNextAdapterCandidateDraftStatus.STATIC_VALIDATED);
    expect(await f.outcomes()).toEqual(["created", "refused_conflict"]);
    const conflict = (await f.audits()).find((event) => (event.metadata as Record<string, unknown>).outcome === "refused_conflict")!;
    expect(conflict.entityId).toBeNull();
    expect((conflict.metadata as Record<string, unknown>).proposalHash).not.toBe(provenanceOf(rows[0]!)!.proposalHash);
    expect(f.generate).not.toHaveBeenCalled();
  });

  it("a paid create() racing an agent proposal for the same evidence and attempt: one row; the other call gets 409 attempt_already_used", async () => {
    const f = await fixture();
    const service = f.service();
    const [paid, agent] = await Promise.all([
      settle(service.create({ manifestId: f.manifestId, expectedManifestHash: f.manifestHash })),
      settle(service.createFromSubscriptionProposal(f.input(proposalFor(f.snapshot, .7), `agent-session:${f.s}:agent`), f.operator)),
    ]);
    expect([paid.ok, agent.ok].filter(Boolean)).toHaveLength(1);
    const loser = (paid.ok ? agent : paid) as { ok: false; error: unknown };
    expect(loser.error).toBeInstanceOf(ConflictException);
    expect((loser.error as ConflictException).message).toBe("ai_adapter_candidate_attempt_already_used");
    const rows = await f.rows();
    expect(rows).toHaveLength(1);
    if (paid.ok) {
      // The paid candidate won: it carries no agent provenance; the refused agent submission is audited.
      expect(rows[0]!.id).toBe(paid.value.id);
      expect(provenanceOf(rows[0]!)).toBeUndefined();
      expect(await f.outcomes()).toEqual(["refused_conflict"]);
    } else {
      expect(rows[0]!.id).toBe((agent as { value: VNextAdapterCandidateDraft }).value.id);
      expect(provenanceOf(rows[0]!)).toMatchObject({ kind: "SUBSCRIPTION_AGENT", sessionRef: `agent-session:${f.s}:agent` });
      expect(await f.outcomes()).toEqual(["created"]);
    }
  });

  // The service comment (until the integrator's documentation ruling of 2026-11-12) and the panel's parity spec said a
  // failed "created" audit leaves the reservation INVALID. On this code it does not: generate() returns
  // settleGeneration(...) without awaiting it inside its try, so the rejection bypasses terminalizeGenerationException
  // and the row keeps its GENERATING lease until GENERATION_LEASE_MS expires (main's paid path behaves the same; the
  // ruling kept the behaviour and corrected the comment). What the database guarantees, and what this case asserts
  // first, is the atomicity: no settled row without its "created" audit. The rest pins the current recovery.
  it("the created audit commits with the settlement: its insert failing rolls the settlement back (no settled row, no created audit); PINNED: the reservation stays GENERATING under its live lease, and after the lease expires an identical resubmission re-owns and settles it", async () => {
    const f = await fixture();
    const proposal = proposalFor(f.snapshot);
    const failingAudit = withTransaction((original, args) => {
      const [callback, ...rest] = args as [(tx: Prisma.TransactionClient) => Promise<unknown>, ...unknown[]];
      return (original as (...a: unknown[]) => Promise<unknown>)(async (tx: Prisma.TransactionClient) => callback(new Proxy(tx, {
        get(target, prop) {
          if (prop === "auditEvent") return { create: async () => { throw new Error("audit store unavailable"); } };
          return Reflect.get(target, prop, target);
        },
      })), ...rest);
    });
    const result = await settle(f.service(failingAudit).createFromSubscriptionProposal(f.input(proposal, `agent-session:${f.s}:first`), f.operator));
    expect(result.ok).toBe(false);
    expect(String((result as { error: unknown }).error)).toContain("audit store unavailable");
    let rows = await f.rows();
    expect(rows).toHaveLength(1);
    // Rolled back: the settlement (status, model, contract, provenance, cleared lease) did not commit.
    expect(rows[0]!).toMatchObject({ status: VNextAdapterCandidateDraftStatus.GENERATING, model: "PENDING" });
    expect(rows[0]!.validation).toMatchObject({ valid: false, blockers: ["MODEL_GENERATION_IN_PROGRESS"] });
    expect(provenanceOf(rows[0]!)).toBeUndefined();
    expect(rows[0]!.generationLeaseToken).not.toBeNull();
    expect(rows[0]!.generationLeaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(await f.outcomes()).toEqual([]);

    // While that lease is live, an identical resubmission gets the GENERATING placeholder (audited as existing).
    const during = await f.service().createFromSubscriptionProposal(f.input(proposal, `agent-session:${f.s}:during`), f.operator);
    expect(during).toMatchObject({ id: rows[0]!.id, status: VNextAdapterCandidateDraftStatus.GENERATING });
    expect(await f.outcomes()).toEqual(["existing"]);

    // Once the lease has expired (moved into the past here), an identical resubmission re-owns the reservation
    // (claimStaleGeneration) and settles it with its own provenance and its "created" audit.
    await prisma.vNextAdapterCandidateDraft.update({ where: { id: rows[0]!.id }, data: { generationLeaseExpiresAt: new Date(Date.now() - 1_000) } });
    const after = await f.service().createFromSubscriptionProposal(f.input(proposal, `agent-session:${f.s}:after`), f.operator);
    rows = await f.rows();
    expect(rows).toHaveLength(1);
    expect(after.id).toBe(rows[0]!.id);
    expect(rows[0]!).toMatchObject({ status: VNextAdapterCandidateDraftStatus.STATIC_VALIDATED, generationLeaseToken: null, generationLeaseExpiresAt: null });
    expect(provenanceOf(rows[0]!)).toMatchObject({ kind: "SUBSCRIPTION_AGENT", sessionRef: `agent-session:${f.s}:after` });
    expect(await f.outcomes()).toEqual(["created", "existing"]);
    expect(f.generate).not.toHaveBeenCalled();
  });
});
