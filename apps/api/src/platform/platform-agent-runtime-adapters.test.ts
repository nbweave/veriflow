import { ConfigService } from "@nestjs/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiProviderError } from "./platform-ai-adapter-factory";
import { PlatformAgentStructuredOutputProvider } from "./platform-agent-runtime-adapters";
import { InMemoryBudgetLedger } from "./platform-budget-ledger";
import type { PlatformModelRequest } from "./platform-model-port";

afterEach(() => vi.unstubAllEnvs());

function structuredResponse(text: string, overrides: Record<string, unknown> = {}, diagnosticOverrides: Record<string, unknown> = {}) {
  return { text, inputTokens: 10, outputTokens: 5, totalDurationMs: 7, requestId: "request-1", httpStatus: 200, ...overrides, responseDiagnostics: { responseStatus: "completed", outputItemTypes: text ? ["message"] : [], refusal: false, outputTextLength: text.length, topLevelKeys: [], jsonSyntacticallyComplete: Boolean(text), finalContainer: text ? "complete" : "unknown", missingRequiredFields: [], maxOutputTokensReached: false, classification: "UNKNOWN_STRUCTURED_FAILURE", ...diagnosticOverrides } };
}

function modelRequest(overrides: Partial<PlatformModelRequest> = {}): PlatformModelRequest {
  return {
    context: { runId: "run-1", intentRef: "intent-1", operation: "AI_PLAN", ordinal: 1, policyVersion: "model-policy/v1", idempotencyKey: "run-1:AI_PLAN:1:0", budgetLimitUsd: 1, budgetScopeRef: "cohort-1", budgetScopeLimitUsd: 1.25, requestAuthorizationCeilingUsd: .26, schemaRepairAttempt: 0 },
    system: "system",
    input: "{}",
    schema: { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: { type: "string", enum: ["NEEDS_OPERATOR"] } } },
    schemaName: "decision",
    maxOutputTokens: 32,
    ...overrides,
  };
}

function modelProvider(transport: unknown, config: Record<string, string> = {}) {
  return new PlatformAgentStructuredOutputProvider(transport as never, new ConfigService({ AI_PROVIDER_ENABLED: "true", ...config }), { enabled: vi.fn(() => true) } as never, new InMemoryBudgetLedger() as never);
}

describe("PlatformAgentStructuredOutputProvider", () => {
  it("projects the complete request conservatively before provider execution", () => {
    const provider = modelProvider({}, { AI_ADAPTER_INPUT_USD_PER_1K: "0.03", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.1" });
    const projected = provider.projectRequestCost(modelRequest({ system: "s".repeat(900), input: "i".repeat(2100), schema: { type: "object", properties: { decision: { type: "string" } } }, maxOutputTokens: 448 }));

    expect(projected).toBeGreaterThan(.18);
    expect(projected).toBeLessThan(.26);
  });

  it("uses UTF-8 bytes plus bounded transport overhead as the input-token upper bound", () => {
    const provider = modelProvider({}, { AI_ADAPTER_INPUT_USD_PER_1K: "0.001", AI_ADAPTER_OUTPUT_USD_PER_1K: "0" });
    const request = modelRequest({ system: "😀".repeat(100), input: "x", schema: {}, maxOutputTokens: 1 });

    expect(provider.projectRequestCost(request)).toBeGreaterThanOrEqual(.0014);
  });

  it("rejects an unsupported strict schema before reservation or provider dispatch", async () => {
    const ledger = new InMemoryBudgetLedger();
    const reserve = vi.spyOn(ledger, "reserve");
    const requestStructuredOutput = vi.fn();
    const provider = new PlatformAgentStructuredOutputProvider(
      { requestStructuredOutput } as never,
      new ConfigService({ AI_PROVIDER_ENABLED: "true" }),
      { enabled: vi.fn(() => true) } as never,
      ledger as never,
    );

    await expect(provider.generate(modelRequest({ schema: { oneOf: [{ type: "object" }, { type: "object" }] } }))).resolves.toMatchObject({
      failure: { reasonCode: "MODEL_REQUEST_SCHEMA_ROOT_OBJECT_REQUIRED", retryable: false },
    });
    expect(reserve).not.toHaveBeenCalled();
    expect(requestStructuredOutput).not.toHaveBeenCalled();
  });

  it("uses the existing Responses transport and retries one transient failure", async () => {
    const requestStructuredOutput = vi.fn()
      .mockRejectedValueOnce(new AiProviderError("RATE_LIMITED", "provider_http_429", 429))
      .mockResolvedValueOnce({ text: JSON.stringify({ kind: "NEEDS_OPERATOR" }), inputTokens: 100, outputTokens: 20, totalDurationMs: 50, requestId: "request-1", httpStatus: 200, responseDiagnostics: { responseStatus: "completed", outputItemTypes: ["message"], refusal: false, outputTextLength: 25, topLevelKeys: ["kind"], jsonSyntacticallyComplete: true, finalContainer: "complete", missingRequiredFields: [], maxOutputTokensReached: false, classification: "UNKNOWN_STRUCTURED_FAILURE" } });
    const provider = modelProvider({ requestStructuredOutput }, { AI_REASONER_MODEL: "agent-model", AI_ADAPTER_INPUT_USD_PER_1K: "0.01", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.02" });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledTimes(2);
    expect(requestStructuredOutput).toHaveBeenLastCalledWith(expect.objectContaining({ model: "agent-model", schemaName: "decision" }));
    expect(result).toMatchObject({ value: { kind: "NEEDS_OPERATOR" }, model: "agent-model", inputTokens: 100, outputTokens: 20, costUsd: 0.0014, requestId: "request-1", retries: 1 });
    expect(result.providerAttempts).toEqual([expect.objectContaining({ classification: "TRANSPORT_ERROR", retry: 0, retryable: true }), expect.objectContaining({ classification: "VALID_JSON", retry: 1, retryable: false })]);
  });

  it("honors an authority-bound single physical provider attempt", async () => {
    const requestStructuredOutput = vi.fn()
      .mockRejectedValueOnce(new AiProviderError("RATE_LIMITED", "provider_http_429", 429))
      .mockResolvedValueOnce(structuredResponse('{"kind":"NEEDS_OPERATOR"}'));
    const provider = modelProvider({ requestStructuredOutput });
    const base = modelRequest();

    const result = await provider.generate(modelRequest({ context: { ...base.context, maxPhysicalProviderAttempts: 1 } }));

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ value: null, retries: 0, failure: { reasonCode: "AI_PROVIDER_RATE_LIMITED", retryable: true } });
  });

  it("uses the one existing retry for invalid JSON and returns safe accounting when it remains invalid", async () => {
    const requestStructuredOutput = vi.fn(async (_input: { system: string }) => ({
      text: "not-json",
      inputTokens: 10,
      outputTokens: 5,
      totalDurationMs: 7,
      requestId: `request-${requestStructuredOutput.mock.calls.length}`,
      httpStatus: 200,
      responseDiagnostics: { responseStatus: "completed", outputItemTypes: ["message"], refusal: false, outputTextLength: 8, topLevelKeys: [], jsonSyntacticallyComplete: false, finalContainer: "complete", missingRequiredFields: [], maxOutputTokensReached: false, classification: "SCHEMA_MISMATCH" }
    }));
    const provider = modelProvider({ requestStructuredOutput }, { AI_ADAPTER_INPUT_USD_PER_1K: "0.01", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.02" });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledTimes(2);
    expect(requestStructuredOutput.mock.calls[1]?.[0].system).toContain('{"code":"OUTPUT_JSON_INVALID","repairAttempt":1}');
    expect(result).toMatchObject({ value: null, model: "gpt-6.1-terra", inputTokens: 20, outputTokens: 10, costUsd: 0.0004, retries: 1, failure: { reasonCode: "AI_OUTPUT_JSON_INVALID", classification: "OUTPUT_JSON_INVALID", retryable: true } });
    expect(result.providerAttempts).toEqual([
      expect.objectContaining({ requestId: "request-1", retry: 0, inputTokens: 10, outputTokens: 5, responseStatus: "completed", classification: "OUTPUT_JSON_INVALID", retryable: true }),
      expect.objectContaining({ requestId: "request-2", retry: 1, inputTokens: 10, outputTokens: 5, responseStatus: "completed", classification: "OUTPUT_JSON_INVALID", retryable: true })
    ]);
  });

  it("locally validates valid JSON against the strict schema and uses only one repair", async () => {
    const requestStructuredOutput = vi.fn()
      .mockResolvedValueOnce(structuredResponse("{}"))
      .mockResolvedValueOnce(structuredResponse('{"kind":"NEEDS_OPERATOR"}', { requestId: "request-2" }));
    const provider = modelProvider({ requestStructuredOutput });
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", enum: ["NEEDS_OPERATOR"] } },
    };

    const result = await provider.generate(modelRequest({ schema }));

    expect(requestStructuredOutput).toHaveBeenCalledTimes(2);
    expect(requestStructuredOutput.mock.calls[1]?.[0].system).toContain("REQUIRED_PROPERTY_MISSING");
    expect(result).toMatchObject({
      value: { kind: "NEEDS_OPERATOR" },
      schemaRepairs: 1,
      providerAttempts: [
        { classification: "OUTPUT_SCHEMA_INVALID", retry: 0, retryable: true },
        { classification: "VALID_JSON", retry: 1, retryable: false },
      ],
    });
  });

  it("never nests another provider repair under the workflow correction", async () => {
    const requestStructuredOutput = vi.fn(async () => structuredResponse("not-json"));
    const provider = modelProvider({ requestStructuredOutput });
    const base = modelRequest();

    const result = await provider.generate(modelRequest({ context: {
      ...base.context,
      ordinal: 2,
      idempotencyKey: "run-1:AI_PLAN:2:1",
      schemaRepairAttempt: 1
    } }));

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      value: null,
      retries: 0,
      schemaRepairs: 0,
      failure: { reasonCode: "AI_OUTPUT_JSON_INVALID" }
    });
  });

  it("does not dispatch a provider retry that would cross the request cost envelope", async () => {
    const requestStructuredOutput = vi.fn(async () => structuredResponse("not-json"));
    const provider = modelProvider({ requestStructuredOutput }, { AI_ADAPTER_INPUT_USD_PER_1K: "0.01", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.02" });
    const firstRequest = modelRequest();

    const result = await provider.generate(modelRequest({ maxCostUsd: provider.projectRequestCost(firstRequest) }));

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ failure: { reasonCode: "REQUEST_COST_EXCEEDS_REMAINING_BUDGET", retryable: false }, inputTokens: 10, outputTokens: 5 });
  });

  it("shares the logical request ceiling across billable physical attempts", async () => {
    const requestStructuredOutput = vi.fn()
      .mockRejectedValue(new AiProviderError("RATE_LIMITED", "provider_http_429", 429, undefined, undefined, "client-request-1"));
    const provider = modelProvider(
      { requestStructuredOutput },
      { AI_ADAPTER_INPUT_USD_PER_1K: "0.01", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.02" },
    );
    const request = modelRequest({ system: "s".repeat(20_000) });
    const projected = provider.projectRequestCost(request);

    const result = await provider.generate(request);

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      costUsd: projected,
      failure: { reasonCode: "REQUEST_COST_EXCEEDS_REMAINING_BUDGET", retryable: false },
    });
  });

  it("accepts valid strict JSON without retry", async () => {
    const requestStructuredOutput = vi.fn(async () => structuredResponse('{"kind":"NEEDS_OPERATOR"}'));
    const provider = modelProvider({ requestStructuredOutput });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ value: { kind: "NEEDS_OPERATOR" }, retries: 0, providerAttempts: [{ classification: "VALID_JSON", retry: 0, retryable: false }] });
  });

  it("durably reserves and commits every dispatched Responses call and safe-stops an idempotent replay", async () => {
    const requestStructuredOutput = vi.fn(async () => structuredResponse('{"kind":"NEEDS_OPERATOR"}'));
    const ledger = new InMemoryBudgetLedger();
    const reserve = vi.spyOn(ledger, "reserve");
    const commit = vi.spyOn(ledger, "commit");
    const provider = new PlatformAgentStructuredOutputProvider({ requestStructuredOutput } as never, new ConfigService({ AI_PROVIDER_ENABLED: "true" }), { enabled: vi.fn(() => true) } as never, ledger as never);

    await expect(provider.generate(modelRequest())).resolves.toMatchObject({ value: { kind: "NEEDS_OPERATOR" } });
    await expect(provider.generate(modelRequest())).resolves.toMatchObject({ failure: { reasonCode: "MODEL_REQUEST_REPLAY_REQUIRES_RECONCILIATION" } });

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(reserve).toHaveBeenCalledWith(expect.objectContaining({ intentRef: "intent-1", budgetScopeRef: "cohort-1", budgetLimitUsd: 1, budgetScopeLimitUsd: 1.25, requestCeilingUsd: .26, policyVersion: "model-policy/v1" }));
    expect(commit).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 10, outputTokens: 5, usageReceipt: expect.objectContaining({ transport: "responses/store:false" }) }));
  });

  it("rejects raw secrets before budget reservation or provider dispatch", async () => {
    const reserve = vi.fn(); const requestStructuredOutput = vi.fn();
    const provider = new PlatformAgentStructuredOutputProvider({ requestStructuredOutput } as never, new ConfigService({ AI_PROVIDER_ENABLED: "true" }), { enabled: vi.fn(() => true) } as never, { reserve } as never);

    await expect(provider.generate(modelRequest({ input: '{"password":"actual-secret-value"}' }))).rejects.toThrow("MODEL_REQUEST_SECRET_DETECTED");
    expect(reserve).not.toHaveBeenCalled();
    expect(requestStructuredOutput).not.toHaveBeenCalled();
  });

  it("accounts but never returns a provider response containing a raw secret", async () => {
    const ledger = new InMemoryBudgetLedger();
    const commit = vi.spyOn(ledger, "commit");
    const requestStructuredOutput = vi.fn(async () => structuredResponse('{"password":"model-generated-secret"}'));
    const provider = new PlatformAgentStructuredOutputProvider(
      { requestStructuredOutput } as never,
      new ConfigService({ AI_PROVIDER_ENABLED: "true" }),
      { enabled: vi.fn(() => true) } as never,
      ledger as never
    );

    await expect(provider.generate(modelRequest())).resolves.toMatchObject({
      value: null,
      failure: {
        reasonCode: "AI_RESPONSE_SECRET_DETECTED",
        classification: "PROVIDER_ERROR",
        retryable: false
      }
    });
    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 10,
      outputTokens: 5,
      usageReceipt: expect.objectContaining({ outcome: "response_secret_rejected", billable: true })
    }));
    expect(JSON.stringify(commit.mock.calls)).not.toContain("model-generated-secret");
  });

  it("releases a reservation only for a proven pre-dispatch provider failure", async () => {
    const ledger = new InMemoryBudgetLedger(); const release = vi.spyOn(ledger, "release"); const commit = vi.spyOn(ledger, "commit");
    const requestStructuredOutput = vi.fn(async () => { throw new AiProviderError("AUTH_FAILED", "key_missing"); });
    const provider = new PlatformAgentStructuredOutputProvider({ requestStructuredOutput } as never, new ConfigService({ AI_PROVIDER_ENABLED: "true" }), { enabled: vi.fn(() => true) } as never, ledger as never);

    await expect(provider.generate(modelRequest())).resolves.toMatchObject({ failure: { reasonCode: "AI_PROVIDER_AUTH_FAILED" } });
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ dispatchProvenAbsent: true }));
    expect(commit).not.toHaveBeenCalled();
  });

  it("conservatively commits projected cost when a dispatched transient response has unknown usage", async () => {
    const ledger = new InMemoryBudgetLedger(); const commit = vi.spyOn(ledger, "commit");
    const requestStructuredOutput = vi.fn()
      .mockRejectedValueOnce(new AiProviderError("RATE_LIMITED", "provider_http_429", 429, "req-429", undefined, "client-1"))
      .mockResolvedValueOnce(structuredResponse('{"kind":"NEEDS_OPERATOR"}', { requestId: "req-ok" }));
    const provider = new PlatformAgentStructuredOutputProvider({ requestStructuredOutput } as never, new ConfigService({ AI_PROVIDER_ENABLED: "true" }), { enabled: vi.fn(() => true) } as never, ledger as never);

    await expect(provider.generate(modelRequest())).resolves.toMatchObject({ transientRetries: 1, schemaRepairs: 0, value: { kind: "NEEDS_OPERATOR" } });
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls[0]?.[0]).toMatchObject({ providerRequestId: "req-429", usageReceipt: expect.objectContaining({ billable: "unknown_conservative_projection" }) });
  });

  it("classifies incomplete output and spends at most the one existing retry", async () => {
    const requestStructuredOutput = vi.fn()
      .mockResolvedValueOnce(structuredResponse('{"kind":', { outputTokens: 32 }, { responseStatus: "incomplete", incompleteReason: "max_output_tokens", maxOutputTokensReached: true, classification: "OUTPUT_TRUNCATED", jsonSyntacticallyComplete: false }))
      .mockResolvedValueOnce(structuredResponse('{"kind":"NEEDS_OPERATOR"}', { requestId: "request-2" }));
    const provider = modelProvider({ requestStructuredOutput });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ value: { kind: "NEEDS_OPERATOR" }, retries: 1, providerAttempts: [{ classification: "OUTPUT_INCOMPLETE", incompleteReason: "max_output_tokens", retry: 0, retryable: true }, { classification: "VALID_JSON", retry: 1 }] });
  });

  it.each([
    ["empty output", structuredResponse(""), "OUTPUT_EMPTY", "AI_OUTPUT_EMPTY"],
    ["extraction anomaly", structuredResponse("", {}, { outputItemTypes: ["message"], classification: "RESPONSE_PARSE_BUG" }), "OUTPUT_EXTRACTION_FAILURE", "AI_OUTPUT_EXTRACTION_FAILURE"]
  ] as const)("classifies %s and caps its retry at one", async (_name, response, classification, reasonCode) => {
    const requestStructuredOutput = vi.fn(async () => response);
    const provider = modelProvider({ requestStructuredOutput });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ value: null, retries: 1, failure: { reasonCode, classification, retryable: true }, providerAttempts: [{ classification, retry: 0, retryable: true }, { classification, retry: 1, retryable: true }] });
  });

  it("classifies refusal and never retries it blindly", async () => {
    const requestStructuredOutput = vi.fn(async () => structuredResponse("", {}, { outputItemTypes: ["message"], refusal: true, classification: "MODEL_REFUSAL" }));
    const provider = modelProvider({ requestStructuredOutput });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ value: null, retries: 0, failure: { reasonCode: "AI_OUTPUT_REFUSAL", classification: "OUTPUT_REFUSAL", retryable: false }, providerAttempts: [{ classification: "OUTPUT_REFUSAL", retryable: false, refusal: true }] });
  });

  it("keeps a failed provider envelope distinct and non-retryable", async () => {
    const requestStructuredOutput = vi.fn(async () => structuredResponse("", {}, { responseStatus: "failed", errorCode: "invalid_json_schema", classification: "RESPONSE_PARSE_BUG" }));
    const provider = modelProvider({ requestStructuredOutput });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ value: null, retries: 0, failure: { reasonCode: "AI_PROVIDER_RESPONSE_ERROR", classification: "PROVIDER_ERROR", retryable: false }, providerAttempts: [{ classification: "PROVIDER_ERROR", responseStatus: "failed", retryable: false }] });
  });

  it("classifies a non-transient transport failure without retry", async () => {
    const requestStructuredOutput = vi.fn(async () => { throw new AiProviderError("AUTH_FAILED", "provider_http_401", 401, "request-auth"); });
    const provider = modelProvider({ requestStructuredOutput });

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ value: null, retries: 0, failure: { reasonCode: "AI_PROVIDER_AUTH_FAILED", classification: "TRANSPORT_ERROR", retryable: false }, providerAttempts: [{ requestId: "request-auth", classification: "TRANSPORT_ERROR", transportCategory: "AUTH_FAILED", retryable: false }] });
  });

  it("durably records allowlisted request-rejection diagnostics without retry", async () => {
    const ledger = new InMemoryBudgetLedger();
    const commit = vi.spyOn(ledger, "commit");
    const requestStructuredOutput = vi.fn(async () => {
      throw new AiProviderError("REQUEST_INVALID", "provider_http_400", 400, "request-invalid", undefined, "client-request", {
        providerErrorType: "invalid_request_error",
        providerErrorCode: "invalid_json_schema",
        providerErrorParam: "text.format.schema",
        requestShapeHash: "a".repeat(64),
        schemaHash: "b".repeat(64),
      });
    });
    const provider = new PlatformAgentStructuredOutputProvider(
      { requestStructuredOutput } as never,
      new ConfigService({ AI_PROVIDER_ENABLED: "true" }),
      { enabled: vi.fn(() => true) } as never,
      ledger as never,
    );

    const result = await provider.generate(modelRequest());

    expect(requestStructuredOutput).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      failure: { reasonCode: "AI_PROVIDER_REQUEST_INVALID", retryable: false },
      providerAttempts: [expect.objectContaining({
        httpStatus: 400,
        providerErrorType: "invalid_request_error",
        providerErrorCode: "invalid_json_schema",
        providerErrorParam: "text.format.schema",
        requestShapeHash: "a".repeat(64),
        schemaHash: "b".repeat(64),
      })],
    });
    expect(commit).toHaveBeenCalledWith(expect.objectContaining({
      usageReceipt: expect.objectContaining({
        httpStatus: 400,
        providerErrorCode: "invalid_json_schema",
        providerErrorParam: "text.format.schema",
      }),
    }));
  });
});
