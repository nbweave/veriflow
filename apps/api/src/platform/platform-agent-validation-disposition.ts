import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { buildWriterProvenance } from "../common/m1-writer-ownership";
import { PrismaService } from "../prisma/prisma.service";
import { deriveAgentValidationFacts } from "./platform-dsl-runtime";
import type { AgentObservation, AgentSemanticRole, AgentValidationCode, AgentValidationFact } from "./platform-agent-workflow";

const dispositionReason = "INVALID_PROVENANCE_CONTROL_FORM_ASSOCIATION" as const;
const roles = new Set<AgentSemanticRole>(["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME", "PROFILE_ADDRESS", "DISPLAY_NAME", "WEBSITE", "UNKNOWN"]);
const codes = new Set<AgentValidationCode>(["EMAIL_ALREADY_REGISTERED", "REQUIRED", "INVALID_FORMAT", "ALREADY_TAKEN", "TOO_SHORT", "TOO_LONG", "SERVER_REJECTED_SATISFIED_CONTROL", "FORM_VALIDATION_UNASSIGNED"]);

export type AgentValidationFactTarget = { sourceRunId: string; sourceEventSequence: number; domain: string; formIdentity: string; role: AgentSemanticRole; code: AgentValidationCode; controlId?: string };
export type AgentValidationDispositionPayload = { target: AgentValidationFactTarget; reasonCode: typeof dispositionReason; sourceSha: string };

@Injectable()
export class PlatformAgentValidationDispositionService {
  constructor(private readonly prisma: PrismaService) {}

  async appendInvalidProvenanceDisposition(input: { sourceRunId: string; sourceEventSequence: number; target: Omit<AgentValidationFactTarget, "sourceRunId" | "sourceEventSequence">; sourceSha: string }) {
    const payload = parseDispositionPayload({ target: { ...input.target, sourceRunId: input.sourceRunId, sourceEventSequence: input.sourceEventSequence }, reasonCode: dispositionReason, sourceSha: input.sourceSha });
    if (!payload) throw new ConflictException("Validation disposition input is invalid");
    return this.prisma.$transaction(async (tx) => {
      const source = await tx.platformRunEvent.findUnique({ where: { runId_sequence: { runId: payload.target.sourceRunId, sequence: payload.target.sourceEventSequence } } });
      if (!source || source.eventType !== "OBSERVATION") throw new NotFoundException("Validation source observation not found");
      const target = validationFactsFromObservationEvent(source.payload, source.runId, source.createdAt).find((fact) => exactTarget(fact, payload.target));
      if (!target?.active) throw new ConflictException("Active validation source fact not found");
      const existing = (await tx.platformRunEvent.findMany({ where: { runId: source.runId, eventType: "VALIDATION_FACT_DISPOSITION" }, orderBy: { sequence: "desc" }, take: 64 })).find((event) => sameTarget(parseDispositionPayload(event.payload)?.target, payload.target));
      if (existing) return existing;
      const run = await tx.platformRun.findUnique({ where: { id: source.runId } });
      if (!run) throw new NotFoundException("Platform run not found");
      const { runId: _runId, ...provenance } = buildWriterProvenance("platform-agent-validation-disposition", { intentId: run.intentId ?? run.idempotencyKey, runId: run.id, cohortId: run.cohortId, policyVersion: run.policyVersion ?? "validation-disposition/v1", mutationIntentId: run.mutationIntentId });
      const updated = await tx.platformRun.updateMany({ where: { id: run.id, version: run.version }, data: { version: { increment: 1 }, ...provenance } });
      if (updated.count !== 1) throw new ConflictException("Validation disposition conflicted");
      return tx.platformRunEvent.create({ data: { runId: run.id, sequence: run.version + 1, toStatus: run.status, stage: "validation_provenance", eventType: "VALIDATION_FACT_DISPOSITION", payload: payload as unknown as Prisma.InputJsonValue, ...provenance } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }
}

export function validationFactsFromObservationEvent(payload: unknown, runId: string, createdAt: Date): AgentValidationFact[] {
  const observation = asObservation(payload);
  if (!observation) return [];
  const persisted = persistedValidationFacts(observation.validationFacts);
  return persisted.length || !observation.validationErrors.length ? persisted : deriveAgentValidationFacts({ domain: observation.domain, currentUrl: observation.currentUrl, forms: observation.forms, validationErrors: observation.validationErrors, evidenceRunId: runId, observedAt: createdAt.toISOString() });
}

export function validationFactFromDispositionEvent(payload: unknown, createdAt: Date): AgentValidationFact | null {
  const disposition = parseDispositionPayload(payload);
  if (!disposition) return null;
  const { target } = disposition;
  return { domain: target.domain, formIdentity: target.formIdentity, evidenceRunId: target.sourceRunId, observedAt: createdAt.toISOString(), role: target.role, code: target.code, active: false, resolution: "INVALID_PROVENANCE", ...(target.controlId ? { controlId: target.controlId } : {}) };
}

function parseDispositionPayload(value: unknown): AgentValidationDispositionPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>; const target = candidate.target;
  if (!target || typeof target !== "object" || Array.isArray(target) || candidate.reasonCode !== dispositionReason || typeof candidate.sourceSha !== "string" || !/^[a-f0-9]{40}$/u.test(candidate.sourceSha)) return null;
  const item = target as Record<string, unknown>;
  if (typeof item.sourceRunId !== "string" || !item.sourceRunId || !Number.isSafeInteger(item.sourceEventSequence) || Number(item.sourceEventSequence) < 0 || typeof item.domain !== "string" || !item.domain || typeof item.formIdentity !== "string" || !/^[a-f0-9]{64}$/u.test(item.formIdentity) || typeof item.role !== "string" || !roles.has(item.role as AgentSemanticRole) || typeof item.code !== "string" || !codes.has(item.code as AgentValidationCode) || item.controlId !== undefined && (typeof item.controlId !== "string" || !item.controlId)) return null;
  return candidate as unknown as AgentValidationDispositionPayload;
}

function asObservation(value: unknown): AgentObservation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<AgentObservation>;
  return typeof candidate.domain === "string" && typeof candidate.currentUrl === "string" && Array.isArray(candidate.forms) && Array.isArray(candidate.validationErrors) ? candidate as AgentObservation : null;
}

function persistedValidationFacts(value: unknown): AgentValidationFact[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const fact = item as Record<string, unknown>;
    if (typeof fact.domain !== "string" || typeof fact.formIdentity !== "string" || !/^[a-f0-9]{64}$/u.test(fact.formIdentity) || typeof fact.evidenceRunId !== "string" || typeof fact.observedAt !== "string" || Number.isNaN(Date.parse(fact.observedAt)) || typeof fact.role !== "string" || !roles.has(fact.role as AgentSemanticRole) || typeof fact.code !== "string" || !codes.has(fact.code as AgentValidationCode) || typeof fact.active !== "boolean" || fact.controlId !== undefined && typeof fact.controlId !== "string" || fact.resolution !== undefined && !["EXPLICITLY_RESOLVED", "CREDENTIAL_REPLACED", "INVALID_PROVENANCE"].includes(String(fact.resolution))) return [];
    return [fact as AgentValidationFact];
  }).slice(0, 16);
}

function exactTarget(fact: AgentValidationFact, target: AgentValidationFactTarget) { return canonical(fact.domain) === canonical(target.domain) && fact.formIdentity === target.formIdentity && fact.role === target.role && fact.code === target.code && fact.controlId === target.controlId; }
function sameTarget(left: AgentValidationFactTarget | undefined, right: AgentValidationFactTarget) { return Boolean(left && left.sourceRunId === right.sourceRunId && left.sourceEventSequence === right.sourceEventSequence && canonical(left.domain) === canonical(right.domain) && left.formIdentity === right.formIdentity && left.role === right.role && left.code === right.code && left.controlId === right.controlId); }
function canonical(value: string) { return value.trim().toLowerCase().replace(/^www\./u, ""); }
