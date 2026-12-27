import { describe, expect, it, vi } from "vitest";
import { materializeAgentValidationFacts, type AgentValidationFact } from "./platform-agent-workflow";
import { PlatformAgentValidationDispositionService, validationFactFromDispositionEvent } from "./platform-agent-validation-disposition";

describe("PlatformAgentValidationDispositionService", () => {
  it("appends an audited invalid-provenance disposition without rewriting the source observation", async () => {
    const badFact: AgentValidationFact = { domain: "social-fixture-a.example", formIdentity: "56aaaa030bfc92e1001e2ca7354e3e5a28a950ffe5911f5765e09a61e12d87e3", evidenceRunId: "cmsnga8a90001nmletmhfny82", observedAt: "2026-08-10T10:00:00.000Z", role: "UNKNOWN", code: "REQUIRED", active: true, controlId: "agent-262" };
    const source = { id: "event-source", runId: badFact.evidenceRunId, sequence: 19, eventType: "OBSERVATION", payload: observationWith(badFact), createdAt: new Date(badFact.observedAt) };
    const original = structuredClone(source);
    const run = { id: source.runId, version: 19, status: "FAILED" };
    const createdAt = new Date("2026-08-11T00:00:00.000Z");
    const create = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "event-disposition", createdAt, ...data }));
    const tx = {
      platformRun: { findUnique: vi.fn(async () => run), updateMany: vi.fn(async () => ({ count: 1 })) },
      platformRunEvent: { findUnique: vi.fn(async () => source), findMany: vi.fn(async () => []), create }
    };
    const prisma = { $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) };

    const event = await new PlatformAgentValidationDispositionService(prisma as never).appendInvalidProvenanceDisposition({
      sourceRunId: source.runId,
      sourceEventSequence: source.sequence,
      target: { domain: badFact.domain, formIdentity: badFact.formIdentity, role: badFact.role, code: badFact.code, controlId: badFact.controlId },
      sourceSha: "a".repeat(40)
    });

    expect(source).toEqual(original);
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ runId: source.runId, sequence: 20, eventType: "VALIDATION_FACT_DISPOSITION", stage: "validation_provenance", payload: expect.objectContaining({ reasonCode: "INVALID_PROVENANCE_CONTROL_FORM_ASSOCIATION", sourceSha: "a".repeat(40), target: expect.objectContaining({ sourceRunId: source.runId, sourceEventSequence: 19, controlId: "agent-262" }) }) }) });
    const disposition = validationFactFromDispositionEvent(event.payload, event.createdAt);
    expect(materializeAgentValidationFacts([badFact, disposition!])).toEqual([expect.objectContaining({ active: false, resolution: "INVALID_PROVENANCE" })]);

    const unrelated = { ...badFact, evidenceRunId: "other-run", observedAt: "2026-08-10T12:00:00.000Z", controlId: "other-control" };
    expect(materializeAgentValidationFacts([badFact, unrelated, disposition!])).toEqual([unrelated]);
  });

  it("accepts an audited disposition for the exact event-39 orphan without inventing a control", async () => {
    const badFact: AgentValidationFact = { domain: "social-fixture-a.example", formIdentity: "214d8689da99f85972464ef974c4ea891eac4926959125125d8d049dae3e3ed8", evidenceRunId: "cmsoc1v8a0001p5kr36rsknkb", observedAt: "2026-08-11T07:23:17.937Z", role: "UNKNOWN", code: "REQUIRED", active: true };
    const source = { id: "event-39", runId: badFact.evidenceRunId, sequence: 39, eventType: "OBSERVATION", payload: observationWith(badFact), createdAt: new Date(badFact.observedAt) };
    const createdAt = new Date("2026-08-11T12:00:00.000Z");
    const tx = {
      platformRun: { findUnique: vi.fn(async () => ({ id: source.runId, version: 39, status: "FAILED" })), updateMany: vi.fn(async () => ({ count: 1 })) },
      platformRunEvent: { findUnique: vi.fn(async () => source), findMany: vi.fn(async () => []), create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "event-40", createdAt, ...data })) }
    };
    const prisma = { $transaction: vi.fn(async (task: (client: typeof tx) => unknown) => task(tx)) };

    const event = await new PlatformAgentValidationDispositionService(prisma as never).appendInvalidProvenanceDisposition({
      sourceRunId: source.runId,
      sourceEventSequence: source.sequence,
      target: { domain: badFact.domain, formIdentity: badFact.formIdentity, role: badFact.role, code: badFact.code },
      sourceSha: "b".repeat(40)
    });

    const payload = event.payload as unknown as { target: Record<string, unknown> };
    expect(payload).toMatchObject({ target: expect.objectContaining({ sourceEventSequence: 39, formIdentity: badFact.formIdentity, role: "UNKNOWN", code: "REQUIRED" }) });
    expect(payload.target).not.toHaveProperty("controlId");
    expect(materializeAgentValidationFacts([badFact, validationFactFromDispositionEvent(payload, event.createdAt)!])).toEqual([expect.objectContaining({ active: false, resolution: "INVALID_PROVENANCE" })]);
  });
});

function observationWith(fact: AgentValidationFact) {
  return { domain: fact.domain, currentUrl: `https://${fact.domain}/signup`, businessStage: "REGISTERING", pageType: "REGISTRATION", forms: [], actions: [], completedSemanticActions: [], validationFacts: [fact], links: [], validationErrors: [fact.code], authEvidence: [], captcha: { state: "ABSENT", evidence: [] }, relevantText: [], previousAction: null, previousResult: null };
}
