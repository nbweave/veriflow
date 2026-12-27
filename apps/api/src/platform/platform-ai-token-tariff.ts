import type { ConfigService } from "@nestjs/config";

/**
 * Product AI provider model and token tariff.
 *
 * Default model: gpt-6.1-terra (Responses API, strict structured output, and
 * reasoning effort "none" are supported). Environment overrides keep their
 * previous precedence at each call site.
 *
 * Rates are USD per 1,000 tokens (the unit of the AI_ADAPTER_*_USD_PER_1K
 * variables). Defaults are the published standard short-context Terra prices
 * (USD per million tokens, converted): input 1.00, output 5.00, cached input
 * 0.05, cache write (30 min) 1.25. The 12 h cache-write price (2.50) applies
 * only when extended prompt-cache retention is requested; the product request
 * body never sets a retention option, so it is not a reachable charge here.
 *
 * Reservation and settlement:
 * - The provider response exposes no cache-write breakdown. Every uncached
 *   input token is therefore priced at max(input rate, cache-write rate), so a
 *   reservation can never be lower than the dearest standard short-context
 *   charge for the same tokens. Cached input tokens are discounted only when
 *   the response reports them (usage.input_tokens_details.cached_tokens).
 * - Money is rounded strictly UP to a micro-dollar (see ceilMicroUsd), never down.
 *
 * Long-context tier (> 272K input tokens: input/cache x2, output x1.5) is not
 * modelled. It is unreachable: the reservation bounds input tokens by UTF-8
 * request bytes, and a request above 272K input tokens projects at or above
 * 272,000 x 0.00125 / 1000 = 0.34 USD, which exceeds the 0.26 USD per-request
 * authorization ceiling (MODEL_REQUEST_AUTHORIZATION_CEILING_USD), so it is
 * refused before dispatch. This holds for the default rates.
 */
export const DEFAULT_PRODUCT_AI_MODEL = "gpt-6.1-terra";
export const TERRA_INPUT_USD_PER_1K = 0.001;
export const TERRA_OUTPUT_USD_PER_1K = 0.005;
export const TERRA_CACHED_INPUT_USD_PER_1K = 0.00005;
export const TERRA_CACHE_WRITE_USD_PER_1K = 0.00125;
export const TERRA_LONG_CONTEXT_INPUT_TOKENS = 272_000;

function rate(config: ConfigService, key: string, fallback: number): number {
  const raw = config.get<string>(key);
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function tokenRates(config: ConfigService) {
  const input = rate(config, "AI_ADAPTER_INPUT_USD_PER_1K", TERRA_INPUT_USD_PER_1K);
  const cacheWrite = rate(config, "AI_ADAPTER_CACHE_WRITE_USD_PER_1K", TERRA_CACHE_WRITE_USD_PER_1K);
  return {
    input,
    output: rate(config, "AI_ADAPTER_OUTPUT_USD_PER_1K", TERRA_OUTPUT_USD_PER_1K),
    cachedInput: rate(config, "AI_ADAPTER_CACHED_INPUT_USD_PER_1K", TERRA_CACHED_INPUT_USD_PER_1K),
    cacheWrite,
    /** Worst standard short-context price for an input token that is not reported as cached. */
    uncachedInput: Math.max(input, cacheWrite),
  };
}

/**
 * Round a USD amount strictly UP to a whole micro-dollar. The only slack is a
 * tolerance for binary floating-point noise, so an exact value such as
 * 0.00175 (1750.0000000000002 as a double) is not pushed up a micro-dollar.
 * Costs stay below ~1e7 micro-dollars, where one double ulp is below 2e-9, so
 * the tolerance max(1e-9, 1e-12 x value) covers the product/sum error while
 * staying far below the smallest real fraction a configured rate can add.
 */
export function ceilMicroUsd(value: number): number {
  const micro = value * 1_000_000;
  return (Math.ceil(micro - Math.max(1e-9, Math.abs(micro) * 1e-12)) || 0) / 1_000_000; // || 0 normalises -0
}

/** Pre-call reservation: every input token at the worst uncached rate. */
export function reservationCostUsd(inputTokenUpperBound: number, maxOutputTokens: number, config: ConfigService): number {
  const rates = tokenRates(config);
  return ceilMicroUsd((inputTokenUpperBound / 1_000) * rates.uncachedInput + (maxOutputTokens / 1_000) * rates.output);
}

/** Post-call settlement from the actual usage the provider reported. */
export function settlementCostUsd(usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }, config: ConfigService): number {
  const rates = tokenRates(config);
  const cached = Math.min(Math.max(0, usage.cachedInputTokens ?? 0), Math.max(0, usage.inputTokens));
  const uncached = Math.max(0, usage.inputTokens) - cached;
  return ceilMicroUsd((cached / 1_000) * rates.cachedInput + (uncached / 1_000) * rates.uncachedInput + (usage.outputTokens / 1_000) * rates.output);
}
