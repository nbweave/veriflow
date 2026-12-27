import { ConfigService } from "@nestjs/config";
import { describe, expect, it } from "vitest";
import { forecastProjectRouteCost, parseProjectRouteCostForecast, proxyPoolCostQuoteMatches, semanticRegistrationMailboxRequired } from "./platform-provider-cost";

const browserPrepaid = new ConfigService({ VNEXT_BROWSER_EXECUTION_PREPAID: "true" });
const proxyPool = (id: string, costModel: string, tariff: { perUseCostUsd?: number | null; perUseSafeMaximumUsd?: number | null } = {}) => ({
  id,
  provider: `provider-${id}`,
  costModel,
  perUseCostUsd: costModel === "free" ? 0 : null,
  perUseSafeMaximumUsd: costModel === "free" ? 0 : null,
  updatedAt: "2026-08-24T00:00:00.000Z",
  ...tariff,
});

describe("project route cost forecast", () => {
  it("requires RuCaptcha's own key and an explicit USD ceiling, without treating native balance as a tariff", () => {
    const input = { executorKind: "SEMANTIC_BROWSER" as const, accountRouteKind: "ACCOUNTLESS" as const,
      mailboxRequired: false, requiresProxy: false, maxCaptchaSolves: 1, captchaProvider: "rucaptcha" };
    const values = { VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: ".03" };
    expect(forecastProjectRouteCost(input, new ConfigService({ ...values, CAPGURU_API_KEY: "fixture" })).blockers).toEqual(["PROVIDER_COST_UNKNOWN_CAPTCHA"]);
    expect(forecastProjectRouteCost(input, new ConfigService({ ...values, RUCAPTCHA_API_KEY: "fixture" }))).toMatchObject({ status: "READY", safeMaximumUsd: .03 });
  });
  it("makes an accountless self-hosted route explicitly free instead of inferring zero from missing ledger rows", () => {
    expect(forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "ACCOUNTLESS",
      mailboxRequired: false,
      requiresProxy: false,
      maxCaptchaSolves: 0,
    }, browserPrepaid)).toMatchObject({ status: "READY", safeMaximumUsd: 0, blockers: [] });
  });

  it("fails closed when a required proxy has no priced tariff", () => {
    const forecast = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "EXISTING_CREDENTIAL",
      mailboxRequired: false,
      requiresProxy: true,
      proxyPools: [proxyPool("a", "provider_contract")],
      maxCaptchaSolves: 0,
    }, browserPrepaid);
    expect(forecast).toMatchObject({ status: "BLOCKED", safeMaximumUsd: null, blockers: ["PROVIDER_COST_UNKNOWN_PROXY_TARIFF"] });
    expect(forecast.quotes.find((quote) => quote.category === "proxy")).toMatchObject({ state: "UNKNOWN", provider: "proxy-pool:a" });
  });

  it("does not confuse an operator ceiling with a paid proxy tariff", () => {
    const forecast = forecastProjectRouteCost({
      executorKind: "TYPED_API",
      accountRouteKind: "FRESH_REGISTRATION",
      mailboxRequired: false,
      requiresProxy: true,
      proxyPools: [proxyPool("a", "per_request")],
      maxCaptchaSolves: 0,
    }, new ConfigService({ VNEXT_TYPED_API_EXECUTION_PREPAID: "true", VNEXT_PROXY_USE_SAFE_MAX_USD: ".07" }));
    expect(forecast).toMatchObject({ status: "BLOCKED", safeMaximumUsd: null, blockers: ["PROVIDER_COST_UNKNOWN_PROXY_TARIFF"] });
  });

  it("quotes a paid pool from its explicit per-use tariff", () => {
    const pool = proxyPool("paid", "per_request", { perUseCostUsd: 0.0125, perUseSafeMaximumUsd: 0.02 });
    const forecast = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "ACCOUNTLESS",
      mailboxRequired: false,
      requiresProxy: true,
      proxyPools: [pool],
      maxCaptchaSolves: 0,
    }, browserPrepaid);
    expect(forecast).toMatchObject({ status: "READY", minimumUsd: 0.0125, expectedUsd: 0.0125, safeMaximumUsd: 0.02, blockers: [] });
    const quote = forecast.quotes.find((candidate) => candidate.category === "proxy")!;
    expect(quote).toMatchObject({
      state: "KNOWN",
      basis: "explicit_pool_per_use_tariff",
      minimumUsd: 0.0125,
      expectedUsd: 0.0125,
      safeMaximumUsd: 0.02,
    });
    expect(proxyPoolCostQuoteMatches(quote, pool)).toBe(true);
    expect(proxyPoolCostQuoteMatches(quote, { ...pool, perUseCostUsd: 0.013 })).toBe(false);
  });

  it("does not infer that fresh mailbox inventory is free", () => {
    const forecast = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "FRESH_REGISTRATION",
      mailboxRequired: true,
      requiresProxy: false,
      maxCaptchaSolves: 0,
    }, browserPrepaid);
    expect(forecast).toMatchObject({ status: "BLOCKED", blockers: ["PROVIDER_COST_UNKNOWN_MAILBOX"] });
  });

  it("requires a provider and explicit ceiling before CAPTCHA can be budgeted", () => {
    const unknown = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "ACCOUNTLESS",
      mailboxRequired: false,
      requiresProxy: false,
      maxCaptchaSolves: 1,
      captchaProvider: "capmonster",
    }, browserPrepaid);
    expect(unknown.blockers).toEqual(["PROVIDER_COST_UNKNOWN_CAPTCHA"]);

    const unsupported = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "ACCOUNTLESS",
      mailboxRequired: false,
      requiresProxy: false,
      maxCaptchaSolves: 1,
      captchaProvider: "unknown-solver",
    }, new ConfigService({ VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: ".03" }));
    expect(unsupported.blockers).toEqual(["PROVIDER_COST_UNKNOWN_CAPTCHA"]);

    const priced = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "ACCOUNTLESS",
      mailboxRequired: false,
      requiresProxy: false,
      maxCaptchaSolves: 2,
      captchaProvider: "capmonster",
    }, new ConfigService({
      VNEXT_BROWSER_EXECUTION_PREPAID: "true",
      VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: ".03",
      CAPMONSTER_API_KEY: "configured",
    }));
    expect(priced).toMatchObject({ status: "READY", safeMaximumUsd: .06 });
  });

  it("fails closed when the selected CAPTCHA provider credential is missing", () => {
    const input = {
      executorKind: "SEMANTIC_BROWSER" as const,
      accountRouteKind: "ACCOUNTLESS" as const,
      mailboxRequired: false,
      requiresProxy: false,
      maxCaptchaSolves: 1,
    };
    const base = { VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD: ".03" };

    expect(forecastProjectRouteCost({ ...input, captchaProvider: "capmonster" }, new ConfigService({
      ...base,
      CAPGURU_API_KEY: "wrong-provider-only",
    })).blockers).toEqual(["PROVIDER_COST_UNKNOWN_CAPTCHA"]);
    expect(forecastProjectRouteCost({ ...input, captchaProvider: "capguru" }, new ConfigService({
      ...base,
      CAPMONSTER_API_KEY: "wrong-provider-only",
    })).blockers).toEqual(["PROVIDER_COST_UNKNOWN_CAPTCHA"]);
    expect(forecastProjectRouteCost({ ...input, captchaProvider: "capguru" }, new ConfigService({
      ...base,
      CAPGURU_API_KEY: "configured",
    }))).toMatchObject({ status: "READY", safeMaximumUsd: .03 });
  });

  it("does not treat a zero paid-provider ceiling as free", () => {
    const forecast = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "ACCOUNTLESS",
      mailboxRequired: false,
      requiresProxy: true,
      proxyPools: [proxyPool("a", "provider_contract")],
      maxCaptchaSolves: 0,
    }, new ConfigService({ VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_PROXY_USE_SAFE_MAX_USD: "0" }));
    expect(forecast.blockers).toContain("PROVIDER_COST_UNKNOWN_PROXY_TARIFF");
  });

  it("does not treat an operator execution ceiling as a provider tariff", () => {
    const input = { executorKind: "SEMANTIC_BROWSER" as const, accountRouteKind: "ACCOUNTLESS" as const, mailboxRequired: false, requiresProxy: false, maxCaptchaSolves: 0 };
    expect(forecastProjectRouteCost(input, new ConfigService({ VNEXT_BROWSER_EXECUTION_SAFE_MAX_USD: ".0000004" })))
      .toMatchObject({ status: "BLOCKED", blockers: ["PROVIDER_COST_UNKNOWN_BROWSER"] });
    expect(forecastProjectRouteCost(input, new ConfigService({ VNEXT_BROWSER_EXECUTION_SAFE_MAX_USD: ".04" })))
      .toMatchObject({ status: "BLOCKED", blockers: ["PROVIDER_COST_UNKNOWN_BROWSER"] });
  });

  it("binds the quote to the first eligible free pool and its exact revision", () => {
    const forecast = forecastProjectRouteCost({
      executorKind: "SEMANTIC_BROWSER",
      accountRouteKind: "ACCOUNTLESS",
      mailboxRequired: false,
      requiresProxy: true,
      proxyPools: [proxyPool("a", "free"), proxyPool("b", "free")],
      maxCaptchaSolves: 0,
    }, browserPrepaid);
    expect(forecast.quotes.find((quote) => quote.category === "proxy"))
      .toMatchObject({ state: "FREE", provider: "proxy-pool:a", tariffVersion: "proxy-pool-v2:1787529600000:free:0.000000:0.000000", safeMaximumUsd: 0 });
    const quote = forecast.quotes.find((candidate) => candidate.category === "proxy")!;
    expect(proxyPoolCostQuoteMatches(quote, proxyPool("a", "free"))).toBe(true);
    expect(proxyPoolCostQuoteMatches(quote, { ...proxyPool("a", "free"), updatedAt: "2026-08-24T00:00:01.000Z" })).toBe(false);
    expect(proxyPoolCostQuoteMatches(quote, proxyPool("b", "free"))).toBe(false);
  });

  it("requires an explicit prepaid declaration for execution infrastructure", () => {
    const input = { executorKind: "SEMANTIC_BROWSER" as const, accountRouteKind: "ACCOUNTLESS" as const, mailboxRequired: false, requiresProxy: false, maxCaptchaSolves: 0 };
    expect(forecastProjectRouteCost(input).blockers).toEqual(["PROVIDER_COST_UNKNOWN_BROWSER"]);
    expect(forecastProjectRouteCost(input, new ConfigService({ VNEXT_BROWSER_EXECUTION_SAFE_MAX_USD: ".04" })))
      .toMatchObject({ status: "BLOCKED", safeMaximumUsd: null });
  });

  it("derives mailbox use from the deterministic registration route", () => {
    expect(semanticRegistrationMailboxRequired({ executor: { kind: "TYPED_API" }, routes: {} })).toBe(false);
    expect(semanticRegistrationMailboxRequired({ routes: { REGISTRATION: [{ tool: "FILL", valueRef: "EMAIL" }] } })).toBe(true);
    expect(semanticRegistrationMailboxRequired({ routes: { REGISTRATION: [{ tool: "FILL", valueRef: "USERNAME" }] } })).toBe(false);
    expect(semanticRegistrationMailboxRequired({ routes: { REGISTRATION: [{ tool: "FILL", valueRef: "EMAIL" }, { tool: "FILL", valueRef: "USERNAME" }] } })).toBeNull();
    expect(semanticRegistrationMailboxRequired({ routes: {} })).toBeNull();
  });

  it("covers an ambiguous mixed identifier only with explicit prepaid mailbox inventory", () => {
    const input = { executorKind: "SEMANTIC_BROWSER" as const, accountRouteKind: "FRESH_REGISTRATION" as const, mailboxRequired: null, requiresProxy: false, maxCaptchaSolves: 0 };
    expect(forecastProjectRouteCost(input, browserPrepaid)).toMatchObject({ status: "BLOCKED", blockers: ["PROVIDER_COST_UNKNOWN_MAILBOX_REQUIREMENT"] });
    expect(forecastProjectRouteCost(input, new ConfigService({ VNEXT_BROWSER_EXECUTION_PREPAID: "true", VNEXT_MAILBOX_INVENTORY_PREPAID: "true" })))
      .toMatchObject({ status: "READY", safeMaximumUsd: 0, quotes: expect.arrayContaining([expect.objectContaining({ category: "mailbox", basis: "explicit_prepaid_inventory_if_required" })]) });
  });

  it("round-trips only a structurally consistent immutable forecast", () => {
    const forecast = forecastProjectRouteCost({ executorKind: "SEMANTIC_BROWSER", accountRouteKind: "ACCOUNTLESS", mailboxRequired: false, requiresProxy: false, maxCaptchaSolves: 0 }, browserPrepaid);
    expect(parseProjectRouteCostForecast(forecast)).toEqual(forecast);
    expect(parseProjectRouteCostForecast({ ...forecast, safeMaximumUsd: .01 })).toBeNull();
    const forgedKnown = {
      ...forecast,
      quotes: forecast.quotes.map((quote) => quote.category === "browser"
        ? { ...quote, state: "KNOWN", expectedUsd: 0, safeMaximumUsd: 0 }
        : quote),
    };
    expect(parseProjectRouteCostForecast(forgedKnown)).toBeNull();
    const inconsistentKnown = {
      ...forecast,
      expectedUsd: .02,
      safeMaximumUsd: .01,
      quotes: forecast.quotes.map((quote) => quote.category === "browser"
        ? { ...quote, state: "KNOWN", expectedUsd: .02, safeMaximumUsd: .01 }
        : quote),
    };
    expect(parseProjectRouteCostForecast(inconsistentKnown)).toBeNull();
  });
});
