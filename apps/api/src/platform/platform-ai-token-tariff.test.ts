import { ConfigService } from "@nestjs/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformAiAdapterFactory } from "./platform-ai-adapter-factory";
import { PlatformAgentStructuredOutputProvider } from "./platform-agent-runtime-adapters";
import { InMemoryBudgetLedger } from "./platform-budget-ledger";
import { MODEL_REQUEST_AUTHORIZATION_CEILING_USD, type PlatformModelRequest } from "./platform-model-port";
import {
  DEFAULT_PRODUCT_AI_MODEL,
  TERRA_CACHED_INPUT_USD_PER_1K,
  TERRA_CACHE_WRITE_USD_PER_1K,
  TERRA_INPUT_USD_PER_1K,
  TERRA_LONG_CONTEXT_INPUT_TOKENS,
  TERRA_OUTPUT_USD_PER_1K,
  ceilMicroUsd,
  reservationCostUsd,
  settlementCostUsd,
  tokenRates,
} from "./platform-ai-token-tariff";

afterEach(() => vi.unstubAllGlobals());

const SCHEMA = { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: { type: "string", enum: ["NEEDS_OPERATOR"] } } };

function request(overrides: Partial<PlatformModelRequest> = {}): PlatformModelRequest {
  return {
    context: { runId: "run-1", intentRef: "intent-1", operation: "AI_PLAN", ordinal: 1, policyVersion: "model-policy/v1", idempotencyKey: "run-1:AI_PLAN:1:0", budgetLimitUsd: 1, budgetScopeRef: "cohort-1", budgetScopeLimitUsd: 1.25, requestAuthorizationCeilingUsd: MODEL_REQUEST_AUTHORIZATION_CEILING_USD, schemaRepairAttempt: 0 },
    system: "system", input: "{}", schema: SCHEMA, schemaName: "decision", maxOutputTokens: 160,
    ...overrides,
  };
}
const diagnostics = { responseStatus: "completed", outputItemTypes: ["message"], refusal: false, outputTextLength: 25, topLevelKeys: ["kind"], jsonSyntacticallyComplete: true, finalContainer: "complete", missingRequiredFields: [], maxOutputTokensReached: false, classification: "UNKNOWN_STRUCTURED_FAILURE" };
function provider(transport: unknown, env: Record<string, string> = {}) {
  return new PlatformAgentStructuredOutputProvider(transport as never, new ConfigService({ AI_PROVIDER_ENABLED: "true", ...env }), { enabled: vi.fn(() => true) } as never, new InMemoryBudgetLedger() as never);
}
const cfg = (env: Record<string, string> = {}) => new ConfigService(env);
const requestBytes = (r: PlatformModelRequest) => Buffer.byteLength(r.system) + Buffer.byteLength(r.input) + Buffer.byteLength(JSON.stringify(r.schema)) + Buffer.byteLength(r.schemaName);

describe("gpt-6.1-terra product model and token tariff", () => {
  it("defaults to the Terra model id and lets AI_REASONER_MODEL then AI_ADAPTER_MODEL override it", async () => {
    expect(DEFAULT_PRODUCT_AI_MODEL).toBe("gpt-6.1-terra");
    const seen: string[] = [];
    const transport = { requestStructuredOutput: vi.fn(async (input: { model: string }) => { seen.push(input.model); return { text: '{"kind":"NEEDS_OPERATOR"}', inputTokens: 10, outputTokens: 5, totalDurationMs: 1, requestId: "r", httpStatus: 200, responseDiagnostics: diagnostics }; }) };
    await provider(transport).generate(request());
    await provider(transport, { AI_ADAPTER_MODEL: "adapter-model" }).generate(request());
    await provider(transport, { AI_ADAPTER_MODEL: "adapter-model", AI_REASONER_MODEL: "reasoner-model" }).generate(request());
    expect(seen).toEqual(["gpt-6.1-terra", "adapter-model", "reasoner-model"]);
  });

  it("sends the Terra model with effort none, strict json_schema and store:false through the real Responses transport", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers({ "x-request-id": "req-1" }), json: async () => ({ output_text: '{"kind":"NEEDS_OPERATOR"}', status: "completed", usage: { input_tokens: 1000, output_tokens: 100 } }) }));
    vi.stubGlobal("fetch", fetchMock);
    const config = new ConfigService({ OPENAI_API_KEY: "synthetic-test-key", AI_PROVIDER_ENABLED: "true" });
    const flags = { enabled: vi.fn(() => true) };
    const transport = new PlatformAiAdapterFactory({} as never, config, flags as never);
    const result = await new PlatformAgentStructuredOutputProvider(transport, config, flags as never, new InMemoryBudgetLedger() as never).generate(request({ maxOutputTokens: 160 }));
    const body = JSON.parse(String((fetchMock.mock.calls as unknown as Array<[unknown, RequestInit]>)[0]?.[1]?.body));
    expect(body).toMatchObject({ model: "gpt-6.1-terra", store: false, reasoning: { effort: "none" }, max_output_tokens: 160, text: { format: { type: "json_schema", strict: true, name: "decision" } } });
    expect(body).not.toHaveProperty("tools");
    // 1000 uncached input at 0.00125 + 100 output at 0.005 per 1K tokens.
    expect(result).toMatchObject({ model: "gpt-6.1-terra", value: { kind: "NEEDS_OPERATOR" }, inputTokens: 1000, outputTokens: 100, costUsd: 0.00175 });
  });

  it("exposes reported cached input tokens from the Responses usage block and settles them at the cached rate", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ output_text: "{}", usage: { input_tokens: 10_000, output_tokens: 1_000, input_tokens_details: { cached_tokens: 4_000 } } }) })));
    const transport = new PlatformAiAdapterFactory({} as never, new ConfigService({ OPENAI_API_KEY: "synthetic-test-key" }), { enabled: vi.fn(() => true) } as never);
    const response = await transport.requestStructuredOutput({ model: "gpt-6.1-terra", input: "{}", system: "s", schemaName: "decision", schema: SCHEMA, maxOutputTokens: 16 });
    expect(response).toMatchObject({ inputTokens: 10_000, outputTokens: 1_000, cachedInputTokens: 4_000 });
    expect(settlementCostUsd(response, cfg())).toBe(0.0127);
  });

  it("uses Terra rates per 1K tokens by default and the documented environment names override them", () => {
    expect(tokenRates(cfg())).toEqual({ input: 0.001, output: 0.005, cachedInput: 0.00005, cacheWrite: 0.00125, uncachedInput: 0.00125 });
    expect([TERRA_INPUT_USD_PER_1K, TERRA_OUTPUT_USD_PER_1K, TERRA_CACHED_INPUT_USD_PER_1K, TERRA_CACHE_WRITE_USD_PER_1K]).toEqual([0.001, 0.005, 0.00005, 0.00125]);
    const overridden = tokenRates(cfg({ AI_ADAPTER_INPUT_USD_PER_1K: "0.01", AI_ADAPTER_OUTPUT_USD_PER_1K: "0.02", AI_ADAPTER_CACHED_INPUT_USD_PER_1K: "0.002", AI_ADAPTER_CACHE_WRITE_USD_PER_1K: "0.003" }));
    expect(overridden).toEqual({ input: 0.01, output: 0.02, cachedInput: 0.002, cacheWrite: 0.003, uncachedInput: 0.01 });
    // A blank or invalid value falls back to the default instead of silently becoming a zero rate.
    expect(tokenRates(cfg({ AI_ADAPTER_INPUT_USD_PER_1K: " ", AI_ADAPTER_OUTPUT_USD_PER_1K: "abc" }))).toMatchObject({ input: 0.001, output: 0.005 });
    expect(tokenRates(cfg({ AI_ADAPTER_OUTPUT_USD_PER_1K: "0" })).output).toBe(0);
  });

  it("settles known token counts in USD at Terra rates", () => {
    // 1,000,000 input tokens / 1,000,000 output tokens are the published per-million prices.
    expect(settlementCostUsd({ inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 1_000_000 }, cfg())).toBe(0.05);
    expect(settlementCostUsd({ inputTokens: 0, outputTokens: 1_000_000 }, cfg())).toBe(5);
    // Without a cache-write breakdown uncached input is priced at the dearer cache-write rate, 1.25 per million.
    expect(settlementCostUsd({ inputTokens: 1_000_000, outputTokens: 0 }, cfg())).toBe(1.25);
    expect(settlementCostUsd({ inputTokens: 10_000, outputTokens: 1_000 }, cfg())).toBe(0.0175);
    expect(settlementCostUsd({ inputTokens: 10_000, outputTokens: 1_000, cachedInputTokens: 4_000 }, cfg())).toBe(0.0127);
    // Reported cached tokens can never exceed the input count.
    expect(settlementCostUsd({ inputTokens: 1_000, outputTokens: 0, cachedInputTokens: 9_999 }, cfg())).toBe(0.00005);
  });

  it("never reserves below the worst applicable standard short-context charge for the same tokens", () => {
    const req = request({ system: "s".repeat(900), input: "i".repeat(2100), maxOutputTokens: 280 });
    const inputTokenBound = requestBytes(req) + 2_048;
    const worst = Math.max(inputTokenBound * 1.00, inputTokenBound * 1.25) / 1_000_000 + (280 * 5) / 1_000_000;
    const reserved = provider({}).projectRequestCost(req);
    expect(reserved).toBeGreaterThanOrEqual(worst);
    expect(reserved - worst).toBeLessThan(0.000001);
    // Plain-input pricing alone would under-reserve.
    expect(reserved).toBeGreaterThan((inputTokenBound * 1.00) / 1_000_000 + (280 * 5) / 1_000_000);
    // Rounding is upward, never down.
    expect(reservationCostUsd(1, 1, cfg())).toBeGreaterThanOrEqual((1 * 1.25 + 1 * 5) / 1_000_000);
    // Settlement for the same tokens with no cache evidence never exceeds that reservation.
    expect(settlementCostUsd({ inputTokens: inputTokenBound, outputTokens: 280 }, cfg())).toBeLessThanOrEqual(reserved);
  });

  it("refuses at the same boundary: a request is dispatched at exactly its projection and refused one micro-dollar below", async () => {
    const transport = { requestStructuredOutput: vi.fn(async () => ({ text: '{"kind":"NEEDS_OPERATOR"}', inputTokens: 10, outputTokens: 5, totalDurationMs: 1, requestId: "r", httpStatus: 200, responseDiagnostics: diagnostics })) };
    const p = provider(transport);
    const projected = p.projectRequestCost(request());
    await expect(p.generate(request({ maxCostUsd: projected }))).resolves.toMatchObject({ value: { kind: "NEEDS_OPERATOR" } });
    expect(transport.requestStructuredOutput).toHaveBeenCalledOnce();
    transport.requestStructuredOutput.mockClear();
    await expect(provider(transport).generate(request({ maxCostUsd: Number((projected - 0.000001).toFixed(6)) }))).resolves.toMatchObject({ value: null, failure: { reasonCode: "REQUEST_COST_EXCEEDS_REMAINING_BUDGET", retryable: false } });
    expect(transport.requestStructuredOutput).not.toHaveBeenCalled();
  });

  it("keeps the per-request authorization ceiling at 0.26 USD and still rejects a larger authorization", async () => {
    expect(MODEL_REQUEST_AUTHORIZATION_CEILING_USD).toBe(0.26);
    const transport = { requestStructuredOutput: vi.fn() };
    const raised = request();
    await expect(provider(transport).generate({ ...raised, context: { ...raised.context, requestAuthorizationCeilingUsd: 0.260001 } })).rejects.toThrow("MODEL_REQUEST_AUTHORIZATION_CEILING_EXCEEDED");
    expect(transport.requestStructuredOutput).not.toHaveBeenCalled();
  });

  it("cannot reach the unmodelled >272K long-context tier: such a request projects above the 0.26 USD ceiling and is refused before dispatch", async () => {
    const transport = { requestStructuredOutput: vi.fn() };
    // Input tokens are bounded above by UTF-8 bytes. Even a request with exactly 272,000 bytes (plus the fixed overhead) projects above the ceiling.
    const big = request({ input: "x".repeat(TERRA_LONG_CONTEXT_INPUT_TOKENS), maxOutputTokens: 1 });
    expect(provider(transport).projectRequestCost(big)).toBeGreaterThan(MODEL_REQUEST_AUTHORIZATION_CEILING_USD);
    expect(TERRA_LONG_CONTEXT_INPUT_TOKENS * TERRA_CACHE_WRITE_USD_PER_1K / 1_000).toBeGreaterThan(MODEL_REQUEST_AUTHORIZATION_CEILING_USD);
    await expect(provider(transport).generate(big)).resolves.toMatchObject({ value: null, failure: { reasonCode: "REQUEST_COST_EXCEEDS_REMAINING_BUDGET" } });
    expect(transport.requestStructuredOutput).not.toHaveBeenCalled();
  });
  it("rounds strictly upward to a micro-dollar while ignoring only floating-point noise", () => {
    // Exact multiples stay put even when the double product is slightly above (0.00175 * 1e6 = 1750.0000000000002).
    expect(ceilMicroUsd(0.00175)).toBe(0.00175);
    expect(ceilMicroUsd(0.000001)).toBe(0.000001);
    expect(ceilMicroUsd(0)).toBe(0);
    // A real fraction of a micro-dollar, however small above the noise floor, rounds up.
    expect(ceilMicroUsd(0.0000010000001)).toBe(0.000002);
    expect(ceilMicroUsd(0.0000010001)).toBe(0.000002);
    expect(ceilMicroUsd(0.000001999999)).toBe(0.000002);
    expect(ceilMicroUsd(0.0000000001)).toBe(0.000001);
    expect(ceilMicroUsd(1e-15)).toBe(0); // 1e-9 micro-dollars: at the float-noise floor
    expect(ceilMicroUsd(0)).toBe(0);
    expect(ceilMicroUsd(1750.0000000000002 / 1_000_000)).toBe(0.00175);
    // Through settlement: 1000 output tokens at a configured rate of 1.0000001 micro-dollars per 1K tokens x 1000 / 1000.
    expect(settlementCostUsd({ inputTokens: 0, outputTokens: 1_000 }, cfg({ AI_ADAPTER_OUTPUT_USD_PER_1K: "0.0000010000001" }))).toBe(0.000002);
    expect(settlementCostUsd({ inputTokens: 0, outputTokens: 1_000 }, cfg({ AI_ADAPTER_OUTPUT_USD_PER_1K: "0.000001" }))).toBe(0.000001);
    // Larger amounts keep the same property (relative tolerance only).
    expect(ceilMicroUsd(12.345678)).toBe(12.345678);
    expect(ceilMicroUsd(12.3456781)).toBe(12.345679);
  });

  it("stamps the usage receipt with tariff v2 and the conservative-settlement note", async () => {
    const ledger = new InMemoryBudgetLedger();
    const commit = vi.spyOn(ledger, "commit");
    const transport = { requestStructuredOutput: vi.fn(async () => ({ text: '{"kind":"NEEDS_OPERATOR"}', inputTokens: 1000, outputTokens: 10, cachedInputTokens: 400, totalDurationMs: 1, requestId: "r", httpStatus: 200, responseDiagnostics: diagnostics })) };
    const p = new PlatformAgentStructuredOutputProvider(transport as never, new ConfigService({ AI_PROVIDER_ENABLED: "true" }), { enabled: vi.fn(() => true) } as never, ledger as never);
    await p.generate(request());
    const receipt = commit.mock.calls[0]?.[0].usageReceipt as Record<string, unknown>;
    expect(receipt).toMatchObject({ tariffVersion: "configured-token-rate-v2", units: { inputTokens: 1000, outputTokens: 10, cachedInputTokens: 400 } });
    expect(String(receipt.settlementNote)).toContain("conservative max(input, cache-write)");
    expect(String(receipt.settlementNote)).toContain("no cache-write breakdown");
  });
});
