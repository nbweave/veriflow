import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PlatformAiAdapterFactory, AiProviderError } from "./platform-ai-adapter-factory";
import { PlatformFlagsService } from "./platform-flags";
import { DEFAULT_PRODUCT_AI_MODEL, reservationCostUsd, settlementCostUsd } from "./platform-ai-token-tariff";
import { PrismaBudgetLedger } from "./platform-budget-ledger";
import {
  assertModelRequestContext,
  assertModelRequestSecretSafe,
  assertModelResponseSecretSafe,
  modelReservationKey,
  validateStrictModelRequestSchema,
  validateModelOutputSchema,
  type AgentProviderAttemptDiagnostic,
  type AgentProviderFailure,
  type AgentProviderOutputClassification,
  type PlatformModelPort,
} from "./platform-model-port";

const MODEL_TRANSPORT_INPUT_TOKEN_OVERHEAD = 2_048;
const SETTLEMENT_NOTE = "uncached input settled at conservative max(input, cache-write) rate because the provider reports no cache-write breakdown; reported cached tokens at the cached rate";

@Injectable()
export class PlatformAgentStructuredOutputProvider implements PlatformModelPort {
  constructor(private readonly transport: PlatformAiAdapterFactory, private readonly config: ConfigService, private readonly flags: PlatformFlagsService, private readonly budgetLedger: PrismaBudgetLedger) {}

  preflight() { if (!this.flags.enabled("AI_PROVIDER_ENABLED")) throw new Error("AI_PROVIDER_DISABLED"); }

  projectRequestCost(input: Parameters<PlatformModelPort["generate"]>[0]) {
    const requestBytes = Buffer.byteLength(input.system)
      + Buffer.byteLength(input.input)
      + Buffer.byteLength(JSON.stringify(input.schema))
      + Buffer.byteLength(input.schemaName);
    // Tokenizer-independent upper bound: at most one input token per UTF-8
    // byte, plus a bounded allowance for the Responses/schema wrapper.
    return reservationCostUsd(requestBytes + MODEL_TRANSPORT_INPUT_TOKEN_OVERHEAD, input.maxOutputTokens, this.config);
  }

  async generate(input: Parameters<PlatformModelPort["generate"]>[0]) {
    assertModelRequestContext(input.context);
    assertModelRequestSecretSafe(input);
    const model = this.config.get<string>("AI_REASONER_MODEL")?.trim() || this.config.get<string>("AI_ADAPTER_MODEL")?.trim() || DEFAULT_PRODUCT_AI_MODEL;
    const schemaError = validateStrictModelRequestSchema(input.schema);
    if (schemaError) return failedProviderResult(model, 0, 0, 0, 0, 0, 0, 0, [], { reasonCode: `MODEL_REQUEST_SCHEMA_${schemaError.code}`, classification: "PROVIDER_ERROR", retryable: false });
    this.preflight();
    const { context, maxCostUsd, ...providerInput } = input;
    const providerAttempts: AgentProviderAttemptDiagnostic[] = [];
    let inputTokens = 0; let outputTokens = 0; let durationMs = 0; let costUsd = 0; let schemaRepairs = 0; let transientRetries = 0; let schemaRepairCode: string | null = null;
    // A workflow-level correction already consumes the sole structural repair
    // for this decision boundary. It receives exactly one physical attempt;
    // the provider must not hide a second repair/retry underneath it.
    const maxPhysicalAttempts = context.schemaRepairAttempt === 1 ? 1 : context.maxPhysicalProviderAttempts ?? 2;
    for (let attempt = 0; attempt < maxPhysicalAttempts; attempt += 1) {
      const repair = attempt === 1 && schemaRepairs === 1;
      const requestInput = repair ? { ...providerInput, system: `${providerInput.system}\n\nCORRECTION INSTRUCTION: Reformat the answer as strict JSON matching the unchanged schema. Validation error: ${JSON.stringify({ code: schemaRepairCode, repairAttempt: 1 })}. Do not add facts or take any action.` } : providerInput;
      const projectedUsd = this.projectRequestCost({ ...input, ...requestInput });
      const logicalRequestCeilingUsd = Math.min(context.requestAuthorizationCeilingUsd, maxCostUsd ?? Number.POSITIVE_INFINITY);
      const remainingMaxCostUsd = Math.max(0, money(logicalRequestCeilingUsd - costUsd));
      if (projectedUsd > remainingMaxCostUsd) return failedProviderResult(model, inputTokens, outputTokens, costUsd, durationMs, Math.max(0, providerAttempts.length - 1), schemaRepairs, transientRetries, providerAttempts, { reasonCode: "REQUEST_COST_EXCEEDS_REMAINING_BUDGET", classification: "PROVIDER_ERROR", retryable: false });
      const reservationKey = modelReservationKey(context, attempt as 0 | 1);
      let reservation;
      try {
        reservation = await this.budgetLedger.reserve({ intentRef: context.intentRef, runId: context.runId, ...(context.budgetScopeRef !== context.intentRef ? { cohortId: context.budgetScopeRef } : {}), budgetScopeRef: context.budgetScopeRef, operation: context.operation, provider: "openai.responses", ordinal: (context.ordinal - 1) * 2 + context.schemaRepairAttempt + attempt + 1, policyVersion: context.policyVersion, reservationKey, projectedUsd, budgetLimitUsd: context.budgetLimitUsd, budgetScopeLimitUsd: context.budgetScopeLimitUsd, requestCeilingUsd: remainingMaxCostUsd });
      } catch (error) {
        if (!isBudgetDenial(error)) throw error;
        return failedProviderResult(model, inputTokens, outputTokens, costUsd, durationMs, Math.max(0, providerAttempts.length - 1), schemaRepairs, transientRetries, providerAttempts, { reasonCode: "REQUEST_COST_EXCEEDS_REMAINING_BUDGET", classification: "PROVIDER_ERROR", retryable: false });
      }
      if (reservation.reservationDisposition !== "CREATED") return failedProviderResult(model, inputTokens, outputTokens, costUsd, durationMs, Math.max(0, providerAttempts.length - 1), schemaRepairs, transientRetries, providerAttempts, { reasonCode: "MODEL_REQUEST_REPLAY_REQUIRES_RECONCILIATION", classification: "PROVIDER_ERROR", retryable: false });
      try {
        const response = await this.transport.requestStructuredOutput({ ...requestInput, model, timeoutMs: Math.min(input.timeoutMs ?? 60_000, Number(this.config.get<string>("AI_PROVIDER_TIMEOUT_MS") ?? 45_000), 60_000) });
        const actualUsd = settlementCostUsd(response, this.config);
        try {
          assertModelResponseSecretSafe(response.text);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "MODEL_RESPONSE_SECRET_DETECTED") throw error;
          await this.budgetLedger.commit({ reservationKey, actualUsd, inputTokens: response.inputTokens, outputTokens: response.outputTokens, providerRequestId: safeProviderId(response.requestId) ?? undefined, usageReceipt: aiUsageReceipt(model, response.inputTokens, response.outputTokens, { outcome: "response_secret_rejected", billable: true }, response.cachedInputTokens) });
          inputTokens += response.inputTokens; outputTokens += response.outputTokens; durationMs += response.totalDurationMs; costUsd = money(costUsd + actualUsd);
          providerAttempts.push(providerAttempt(model, attempt, response, "PROVIDER_ERROR", false, this.config));
          return failedProviderResult(model, inputTokens, outputTokens, costUsd, durationMs, attempt, schemaRepairs, transientRetries, providerAttempts, { reasonCode: "AI_RESPONSE_SECRET_DETECTED", classification: "PROVIDER_ERROR", retryable: false });
        }
        const output = classifyAgentProviderOutput(response, input.schema);
        await this.budgetLedger.commit({ reservationKey, actualUsd, inputTokens: response.inputTokens, outputTokens: response.outputTokens, providerRequestId: safeProviderId(response.requestId) ?? undefined, usageReceipt: aiUsageReceipt(model, response.inputTokens, response.outputTokens, { outcome: output.classification, billable: true, schemaRepair: repair }, response.cachedInputTokens) });
        inputTokens += response.inputTokens; outputTokens += response.outputTokens; durationMs += response.totalDurationMs; costUsd = money(costUsd + actualUsd);
        providerAttempts.push(providerAttempt(model, attempt, response, output.classification, output.retryable, this.config));
        if (output.classification === "VALID_JSON") return { value: output.value, model, inputTokens, outputTokens, costUsd, durationMs, requestId: safeProviderId(response.requestId) ?? undefined, retries: attempt, schemaRepairs, transientRetries, providerAttempts };
        if (!output.retryable || attempt + 1 >= maxPhysicalAttempts) return failedProviderResult(model, inputTokens, outputTokens, costUsd, durationMs, attempt, schemaRepairs, transientRetries, providerAttempts, outputFailure(output.classification));
        schemaRepairs = 1;
        schemaRepairCode = output.validationError ? JSON.stringify(output.validationError) : output.classification;
      } catch (error) {
        if (!(error instanceof AiProviderError)) throw error;
        const retryable = transient(error);
        const dispatched = Boolean(error.clientRequestId);
        if (dispatched) {
          await this.budgetLedger.commit({ reservationKey, actualUsd: projectedUsd, inputTokens: 0, outputTokens: 0, providerRequestId: safeProviderId(error.requestId) ?? undefined, usageReceipt: aiUsageReceipt(model, 0, 0, { outcome: "provider_error", category: error.category, billable: "unknown_conservative_projection", ...(error.status ? { httpStatus: error.status } : {}), ...(error.providerErrorType ? { providerErrorType: error.providerErrorType } : {}), ...(error.providerErrorCode ? { providerErrorCode: error.providerErrorCode } : {}), ...(error.providerErrorParam ? { providerErrorParam: error.providerErrorParam } : {}), ...(error.requestShapeHash ? { requestShapeHash: error.requestShapeHash } : {}), ...(error.schemaHash ? { schemaHash: error.schemaHash } : {}) }) });
          costUsd = money(costUsd + projectedUsd);
        } else {
          await this.budgetLedger.release({ reservationKey, dispatchProvenAbsent: true });
        }
        providerAttempts.push({ requestId: safeProviderId(error.requestId), model, durationMs: 0, inputTokens: 0, outputTokens: 0, costUsd: dispatched ? projectedUsd : 0, responseStatus: error.category, classification: "TRANSPORT_ERROR", retry: attempt, retryable, ...(error.status ? { httpStatus: error.status } : {}), transportCategory: error.category, ...(error.providerErrorType ? { providerErrorType: error.providerErrorType } : {}), ...(error.providerErrorCode ? { providerErrorCode: error.providerErrorCode } : {}), ...(error.providerErrorParam ? { providerErrorParam: error.providerErrorParam } : {}), ...(error.requestShapeHash ? { requestShapeHash: error.requestShapeHash } : {}), ...(error.schemaHash ? { schemaHash: error.schemaHash } : {}) });
        if (retryable && attempt + 1 < maxPhysicalAttempts) { transientRetries = 1; continue; }
        return failedProviderResult(model, inputTokens, outputTokens, costUsd, durationMs, attempt, schemaRepairs, transientRetries, providerAttempts, { reasonCode: `AI_PROVIDER_${error.category}`, classification: "TRANSPORT_ERROR", retryable });
      }
    }
    throw new Error("AI_PROVIDER_RETRY_STATE_INVALID");
  }
}
function aiUsageReceipt(model: string, inputTokens: number, outputTokens: number, detail: Record<string, unknown>, cachedInputTokens = 0) {
  return { costCategory: "ai", provider: "openai.responses", sku: model, tariffVersion: "configured-token-rate-v2", settlementNote: SETTLEMENT_NOTE, basis: "tokens", units: { inputTokens, outputTokens, ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}) }, transport: "responses/store:false", ...detail };
}
function transient(error: unknown) { return error instanceof AiProviderError && ["RATE_LIMITED", "REQUEST_TIMEOUT", "PROVIDER_ABORTED", "PROVIDER_SERVER_ERROR"].includes(error.category) || error instanceof AiProviderError && error.category === "UNKNOWN_ERROR" && error.status === undefined; }
function classifyAgentProviderOutput(
  response: Awaited<ReturnType<PlatformAiAdapterFactory["requestStructuredOutput"]>>,
  schema: Record<string, unknown>,
): { classification: Exclude<AgentProviderOutputClassification, "TRANSPORT_ERROR">; retryable: boolean; value?: unknown; validationError?: { code: string; path: string } } {
  const diagnostics = response.responseDiagnostics;
  if (diagnostics.refusal) return { classification: "OUTPUT_REFUSAL", retryable: false };
  if (diagnostics.incompleteReason || diagnostics.maxOutputTokensReached || diagnostics.responseStatus === "incomplete") return { classification: "OUTPUT_INCOMPLETE", retryable: true };
  if (diagnostics.errorCode || diagnostics.responseStatus === "failed") return { classification: "PROVIDER_ERROR", retryable: false };
  if (!response.text) return { classification: diagnostics.outputItemTypes.length ? "OUTPUT_EXTRACTION_FAILURE" : "OUTPUT_EMPTY", retryable: true };
  try {
    const value = JSON.parse(response.text) as unknown;
    const validationError = validateModelOutputSchema(value, schema);
    return validationError
      ? { classification: "OUTPUT_SCHEMA_INVALID", retryable: true, validationError }
      : { classification: "VALID_JSON", retryable: false, value };
  }
  catch { return { classification: "OUTPUT_JSON_INVALID", retryable: true }; }
}
function providerAttempt(model: string, retry: number, response: Awaited<ReturnType<PlatformAiAdapterFactory["requestStructuredOutput"]>>, classification: AgentProviderOutputClassification, retryable: boolean, config: ConfigService): AgentProviderAttemptDiagnostic {
  const diagnostics = response.responseDiagnostics;
  return { requestId: safeProviderId(response.requestId), model, durationMs: response.totalDurationMs, inputTokens: response.inputTokens, outputTokens: response.outputTokens, costUsd: settlementCostUsd(response, config), responseStatus: diagnostics.responseStatus, classification, retry, retryable, httpStatus: response.httpStatus, ...(diagnostics.incompleteReason ? { incompleteReason: diagnostics.incompleteReason } : {}), refusal: diagnostics.refusal, outputTextLength: diagnostics.outputTextLength, maxOutputTokensReached: diagnostics.maxOutputTokensReached };
}
function outputFailure(classification: Exclude<AgentProviderOutputClassification, "VALID_JSON" | "TRANSPORT_ERROR">): AgentProviderFailure {
  const reasonCode = ({ OUTPUT_INCOMPLETE: "AI_OUTPUT_INCOMPLETE", OUTPUT_REFUSAL: "AI_OUTPUT_REFUSAL", OUTPUT_EMPTY: "AI_OUTPUT_EMPTY", OUTPUT_JSON_INVALID: "AI_OUTPUT_JSON_INVALID", OUTPUT_SCHEMA_INVALID: "AI_OUTPUT_SCHEMA_INVALID", OUTPUT_EXTRACTION_FAILURE: "AI_OUTPUT_EXTRACTION_FAILURE", PROVIDER_ERROR: "AI_PROVIDER_RESPONSE_ERROR" } as const)[classification];
  return { reasonCode, classification, retryable: !["OUTPUT_REFUSAL", "PROVIDER_ERROR"].includes(classification) };
}
function failedProviderResult(model: string, inputTokens: number, outputTokens: number, costUsd: number, durationMs: number, retries: number, schemaRepairs: number, transientRetries: number, providerAttempts: AgentProviderAttemptDiagnostic[], failure: AgentProviderFailure) { return { value: null, model, inputTokens, outputTokens, costUsd, durationMs, requestId: providerAttempts.at(-1)?.requestId ?? undefined, retries, schemaRepairs, transientRetries, providerAttempts, failure }; }
function safeProviderId(value: string | undefined) { return value?.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 128) || null; }
function isBudgetDenial(error: unknown) { return error instanceof Error && ["BUDGET_EXHAUSTED", "COHORT_BUDGET_EXHAUSTED", "REQUEST_COST_EXCEEDS_AUTHORIZATION_CEILING", "BUDGET_RESERVATION_KEY_CONFLICT", "BUDGET_POLICY_CONFLICT", "BUDGET_SCOPE_BINDING_CONFLICT"].includes(error.message); }
function money(value: number) { return Number(value.toFixed(6)); }
