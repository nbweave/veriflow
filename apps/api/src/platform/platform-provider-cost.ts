import { CAPTCHA_PROVIDER_API_KEY, isCaptchaProvider } from "@veriflow/shared";

export type ProjectProviderCostCategory = "ai" | "browser" | "proxy" | "captcha" | "mailbox";
export type ProjectProviderCostState = "FREE" | "KNOWN" | "UNKNOWN";

export type ProjectProviderCostQuote = Readonly<{
  category: ProjectProviderCostCategory;
  provider: string;
  sku: string;
  tariffVersion: string;
  basis: string;
  state: ProjectProviderCostState;
  minimumUsd: number;
  expectedUsd: number;
  safeMaximumUsd: number | null;
  blocker: string | null;
}>;

export type ProjectRouteCostForecast = Readonly<{
  status: "READY" | "BLOCKED";
  minimumUsd: number;
  expectedUsd: number;
  safeMaximumUsd: number | null;
  blockers: readonly string[];
  quotes: readonly ProjectProviderCostQuote[];
}>;

type ProjectRouteCostInput = Readonly<{
  executorKind: "SEMANTIC_BROWSER" | "TYPED_API";
  accountRouteKind: "ACCOUNTLESS" | "EXISTING_CREDENTIAL" | "FRESH_REGISTRATION";
  mailboxRequired: boolean | null;
  requiresProxy: boolean;
  proxyPools?: readonly ProxyCostPool[];
  maxCaptchaSolves: number;
  captchaProvider?: string | null;
}>;

type CostConfig = Readonly<{ get(key: string): unknown }>;
type ProxyCostPool = Readonly<{
  id: string;
  provider: string | null;
  costModel: string | null;
  perUseCostUsd?: unknown;
  perUseSafeMaximumUsd?: unknown;
  updatedAt: Date | string;
}>;

/**
 * A route-aware quote for incremental external execution cost. Existing
 * self-hosted browser and IMAP inventory are explicit prepaid resources; a
 * missing third-party tariff is never represented as zero.
 */
export function forecastProjectRouteCost(
  input: ProjectRouteCostInput,
  config?: CostConfig,
): ProjectRouteCostForecast {
  const quotes = Object.freeze([
    free("ai", "deterministic-replay", "approved-adapter-replay", "vnext-replay-v1", "ai_calls=0"),
    executionQuote(input, config),
    proxyQuote(input),
    captchaQuote(input, config),
    mailboxQuote(input, config),
  ] satisfies ProjectProviderCostQuote[]);
  const blockers = Object.freeze(quotes.flatMap((quote) => quote.blocker ? [quote.blocker] : []));
  const safe = quotes.map((quote) => quote.safeMaximumUsd);
  return Object.freeze({
    status: blockers.length ? "BLOCKED" : "READY",
    minimumUsd: money(quotes.reduce((sum, quote) => sum + quote.minimumUsd, 0)),
    expectedUsd: money(quotes.reduce((sum, quote) => sum + quote.expectedUsd, 0)),
    safeMaximumUsd: safe.some((value) => value === null)
      ? null
      : money((safe as number[]).reduce((sum, value) => sum + value, 0)),
    blockers,
    quotes,
  });
}

export function semanticRegistrationMailboxRequired(input: Readonly<{
  executor?: Readonly<{ kind: "SEMANTIC_BROWSER" | "TYPED_API" }>;
  routes: Readonly<{ REGISTRATION?: readonly Readonly<{ tool: string; valueRef: string | null }>[] }>;
}>) {
  if (input.executor?.kind === "TYPED_API") return false;
  const route = input.routes.REGISTRATION;
  if (!route?.length) return null;
  const hasUsername = route.some((action) => action.tool === "FILL" && ["USERNAME", "LOGIN_IDENTIFIER"].includes(String(action.valueRef)));
  const hasEmail = route.some((action) => action.tool === "FILL" && action.valueRef === "EMAIL");
  if (hasUsername && hasEmail) return null;
  if (hasUsername) return false;
  if (hasEmail) return true;
  return null;
}

export function parseProjectRouteCostForecast(input: unknown): ProjectRouteCostForecast | null {
  if (!record(input) || !["READY", "BLOCKED"].includes(String(input.status)) || !moneyValue(input.minimumUsd) || !moneyValue(input.expectedUsd)
    || !(input.safeMaximumUsd === null || moneyValue(input.safeMaximumUsd)) || !Array.isArray(input.blockers) || !Array.isArray(input.quotes)) return null;
  const quotes = input.quotes.map(parseQuote);
  if (quotes.some((quote) => !quote)) return null;
  const typed = quotes as ProjectProviderCostQuote[];
  const categories = ["ai", "browser", "proxy", "captcha", "mailbox"] as const;
  if (typed.length !== categories.length || categories.some((category) => typed.filter((quote) => quote.category === category).length !== 1)) return null;
  const blockers = typed.flatMap((quote) => quote.blocker ? [quote.blocker] : []);
  const safe = typed.map((quote) => quote.safeMaximumUsd);
  const safeMaximumUsd = safe.some((value) => value === null) ? null : money((safe as number[]).reduce((sum, value) => sum + value, 0));
  if (input.status !== (blockers.length ? "BLOCKED" : "READY")
    || JSON.stringify(input.blockers) !== JSON.stringify(blockers)
    || input.minimumUsd !== money(typed.reduce((sum, quote) => sum + quote.minimumUsd, 0))
    || input.expectedUsd !== money(typed.reduce((sum, quote) => sum + quote.expectedUsd, 0))
    || input.safeMaximumUsd !== safeMaximumUsd) return null;
  return Object.freeze({ status: input.status as ProjectRouteCostForecast["status"], minimumUsd: input.minimumUsd, expectedUsd: input.expectedUsd, safeMaximumUsd, blockers: Object.freeze(blockers), quotes: Object.freeze(typed) });
}

function executionQuote(input: ProjectRouteCostInput, config?: CostConfig): ProjectProviderCostQuote {
  const typedApi = input.executorKind === "TYPED_API";
  const provider = typedApi ? "typed-api-executor" : "veriflow-worker";
  const sku = typedApi ? "typed-api-transport" : "browser-execution";
  const prepaidKey = typedApi ? "VNEXT_TYPED_API_EXECUTION_PREPAID" : "VNEXT_BROWSER_EXECUTION_PREPAID";
  if (configuredTrue(config, prepaidKey)) return free("browser", provider, sku, `${sku}-prepaid-v1`, "explicit_prepaid_infrastructure");
  return unknown("browser", provider, sku, `${sku}-v1`, "per_route", typedApi ? "PROVIDER_COST_UNKNOWN_TYPED_API" : "PROVIDER_COST_UNKNOWN_BROWSER");
}

function proxyQuote(input: ProjectRouteCostInput): ProjectProviderCostQuote {
  if (!input.requiresProxy) return free("proxy", "proxy-pool", "proxy-not-required", "proxy-pool-v1", "not_used");
  const pool = input.proxyPools?.[0];
  if (!pool) return unknown("proxy", "proxy-pool", "placement-proxy", "proxy-pool-v1", "per_route", "PROVIDER_COST_UNKNOWN_PROXY");
  const identity = proxyPoolCostIdentity(pool);
  if (!identity) return unknown("proxy", "proxy-pool", "placement-proxy", "proxy-pool-v1", "per_route", "PROVIDER_COST_UNKNOWN_PROXY_LINEAGE");
  const tariff = proxyPoolTariff(pool);
  if (tariff?.state === "FREE") return free("proxy", identity.provider, "placement-proxy", identity.tariffVersion, "explicit_free_pool");
  if (tariff?.state === "KNOWN") return knownRange(
    "proxy",
    identity.provider,
    "placement-proxy",
    identity.tariffVersion,
    "explicit_pool_per_use_tariff",
    tariff.expectedUsd,
    tariff.expectedUsd,
    tariff.safeMaximumUsd,
  );
  return unknown("proxy", identity.provider, "placement-proxy", identity.tariffVersion, "per_route", "PROVIDER_COST_UNKNOWN_PROXY_TARIFF");
}

export function proxyPoolCostIdentity(pool: Pick<ProxyCostPool, "id" | "costModel" | "perUseCostUsd" | "perUseSafeMaximumUsd" | "updatedAt">) {
  const updatedAt = pool.updatedAt instanceof Date ? pool.updatedAt : new Date(pool.updatedAt);
  const cost = proxyTariffIdentityValue(pool.perUseCostUsd);
  const safeMaximum = proxyTariffIdentityValue(pool.perUseSafeMaximumUsd);
  if (!boundedText(pool.id) || Number.isNaN(updatedAt.getTime()) || cost === null || safeMaximum === null) return null;
  const provider = `proxy-pool:${pool.id}`;
  const tariffVersion = `proxy-pool-v2:${updatedAt.getTime()}:${pool.costModel ?? "unknown"}:${cost}:${safeMaximum}`;
  return boundedText(provider) && boundedText(tariffVersion) ? Object.freeze({ provider, tariffVersion }) : null;
}

export function proxyPoolCostQuoteMatches(
  quote: ProjectProviderCostQuote,
  pool: Pick<ProxyCostPool, "id" | "costModel" | "perUseCostUsd" | "perUseSafeMaximumUsd" | "updatedAt">,
) {
  const identity = proxyPoolCostIdentity(pool);
  const tariff = proxyPoolTariff(pool);
  if (!identity || !tariff || quote.category !== "proxy" || quote.provider !== identity.provider || quote.tariffVersion !== identity.tariffVersion) return false;
  if (tariff.state === "FREE") return quote.state === "FREE" && quote.basis === "explicit_free_pool"
    && quote.minimumUsd === 0 && quote.expectedUsd === 0 && quote.safeMaximumUsd === 0;
  return quote.state === "KNOWN" && quote.basis === "explicit_pool_per_use_tariff"
    && quote.minimumUsd === tariff.expectedUsd && quote.expectedUsd === tariff.expectedUsd
    && quote.safeMaximumUsd === tariff.safeMaximumUsd;
}

function captchaQuote(input: ProjectRouteCostInput, config?: CostConfig): ProjectProviderCostQuote {
  if (input.maxCaptchaSolves === 0) return free("captcha", "captcha-solver", "captcha-not-authorized", "captcha-policy-v1", "not_used");
  if (!Number.isSafeInteger(input.maxCaptchaSolves) || input.maxCaptchaSolves < 0
    || !isCaptchaProvider(input.captchaProvider)) {
    return unknown("captcha", input.captchaProvider ?? "captcha-solver", "captcha-solve", "captcha-provider-v1", "per_solve", "PROVIDER_COST_UNKNOWN_CAPTCHA");
  }
  const providerCredential = CAPTCHA_PROVIDER_API_KEY[input.captchaProvider];
  if (!configuredNonEmpty(config, providerCredential)) {
    return unknown("captcha", input.captchaProvider, "captcha-solve", "captcha-provider-v1", "per_solve", "PROVIDER_COST_UNKNOWN_CAPTCHA");
  }
  const perSolve = configuredPositiveMoney(config, "VNEXT_CAPTCHA_SOLVE_SAFE_MAX_USD");
  if (perSolve === null) return unknown("captcha", input.captchaProvider, "captcha-solve", "captcha-provider-v1", "per_solve", "PROVIDER_COST_UNKNOWN_CAPTCHA");
  return known("captcha", input.captchaProvider, "captcha-solve", "operator-captcha-ceiling-v1", "per_solve", money(perSolve * input.maxCaptchaSolves));
}

function mailboxQuote(input: ProjectRouteCostInput, config?: CostConfig): ProjectProviderCostQuote {
  if (input.accountRouteKind !== "FRESH_REGISTRATION") return free("mailbox", "veriflow-imap", "mailbox-not-used", "mailbox-inventory-v1", "not_used");
  if (input.mailboxRequired === false) return free("mailbox", "veriflow-imap", "mailbox-not-required", "mailbox-inventory-v1", "not_used");
  if (input.mailboxRequired !== true) return configuredTrue(config, "VNEXT_MAILBOX_INVENTORY_PREPAID")
    ? free("mailbox", "veriflow-imap", "mailbox-if-required", "mailbox-prepaid-v1", "explicit_prepaid_inventory_if_required")
    : unknown("mailbox", "veriflow-imap", "mailbox-reservation", "mailbox-inventory-v1", "per_reservation", "PROVIDER_COST_UNKNOWN_MAILBOX_REQUIREMENT");
  if (configuredTrue(config, "VNEXT_MAILBOX_INVENTORY_PREPAID")) return free("mailbox", "veriflow-imap", "mailbox-reservation", "mailbox-prepaid-v1", "explicit_prepaid_inventory");
  return unknown("mailbox", "veriflow-imap", "mailbox-reservation", "mailbox-inventory-v1", "per_reservation", "PROVIDER_COST_UNKNOWN_MAILBOX");
}

function free(category: ProjectProviderCostCategory, provider: string, sku: string, tariffVersion: string, basis: string): ProjectProviderCostQuote {
  return Object.freeze({ category, provider, sku, tariffVersion, basis, state: "FREE", minimumUsd: 0, expectedUsd: 0, safeMaximumUsd: 0, blocker: null });
}

function known(category: ProjectProviderCostCategory, provider: string, sku: string, tariffVersion: string, basis: string, maximumUsd: number): ProjectProviderCostQuote {
  return Object.freeze({ category, provider, sku, tariffVersion, basis, state: "KNOWN", minimumUsd: 0, expectedUsd: maximumUsd, safeMaximumUsd: maximumUsd, blocker: null });
}

function knownRange(category: ProjectProviderCostCategory, provider: string, sku: string, tariffVersion: string, basis: string, minimumUsd: number, expectedUsd: number, safeMaximumUsd: number): ProjectProviderCostQuote {
  return Object.freeze({ category, provider, sku, tariffVersion, basis, state: "KNOWN", minimumUsd, expectedUsd, safeMaximumUsd, blocker: null });
}

function unknown(category: ProjectProviderCostCategory, provider: string, sku: string, tariffVersion: string, basis: string, blocker: string): ProjectProviderCostQuote {
  return Object.freeze({ category, provider, sku, tariffVersion, basis, state: "UNKNOWN", minimumUsd: 0, expectedUsd: 0, safeMaximumUsd: null, blocker });
}

function configuredPositiveMoney(config: CostConfig | undefined, key: string) {
  const configured = config?.get(key);
  const raw = typeof configured === "string" ? configured.trim() : "";
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  const rounded = money(value);
  return rounded > 0 && rounded <= 100 ? rounded : null;
}

function configuredTrue(config: CostConfig | undefined, key: string) { return String(config?.get(key) ?? "").trim().toLowerCase() === "true"; }

function configuredNonEmpty(config: CostConfig | undefined, key: string) {
  return typeof config?.get(key) === "string" && String(config.get(key)).trim().length > 0;
}

function proxyPoolTariff(pool: Pick<ProxyCostPool, "costModel" | "perUseCostUsd" | "perUseSafeMaximumUsd">) {
  const expectedUsd = proxyTariffMoney(pool.perUseCostUsd);
  const safeMaximumUsd = proxyTariffMoney(pool.perUseSafeMaximumUsd);
  if (pool.costModel === "free") return expectedUsd === 0 && safeMaximumUsd === 0
    ? Object.freeze({ state: "FREE" as const, expectedUsd: 0, safeMaximumUsd: 0 })
    : null;
  return expectedUsd !== null && expectedUsd > 0 && safeMaximumUsd !== null && expectedUsd <= safeMaximumUsd
    ? Object.freeze({ state: "KNOWN" as const, expectedUsd, safeMaximumUsd })
    : null;
}

function proxyTariffMoney(value: unknown) {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100 || parsed !== money(parsed)) return null;
  return parsed;
}

function proxyTariffIdentityValue(value: unknown) {
  if (value === null || value === undefined) return "none";
  const parsed = proxyTariffMoney(value);
  return parsed === null ? null : parsed.toFixed(6);
}

function parseQuote(input: unknown): ProjectProviderCostQuote | null {
  if (!record(input) || !["ai", "browser", "proxy", "captcha", "mailbox"].includes(String(input.category)) || !["FREE", "KNOWN", "UNKNOWN"].includes(String(input.state))
    || !boundedText(input.provider) || !boundedText(input.sku) || !boundedText(input.tariffVersion) || !boundedText(input.basis)
    || !moneyValue(input.minimumUsd) || !moneyValue(input.expectedUsd) || !(input.safeMaximumUsd === null || moneyValue(input.safeMaximumUsd))
    || !(input.blocker === null || boundedText(input.blocker))) return null;
  if (input.state === "UNKNOWN" ? input.safeMaximumUsd !== null || input.blocker === null : input.safeMaximumUsd === null || input.blocker !== null) return null;
  if (input.state === "FREE" && (input.minimumUsd !== 0 || input.expectedUsd !== 0 || input.safeMaximumUsd !== 0)) return null;
  if (input.state === "UNKNOWN" && (input.minimumUsd !== 0 || input.expectedUsd !== 0)) return null;
  if (input.state === "KNOWN" && (input.safeMaximumUsd === 0 || input.minimumUsd > input.expectedUsd || input.expectedUsd > input.safeMaximumUsd)) return null;
  return Object.freeze(input as ProjectProviderCostQuote);
}

function record(value: unknown): value is Record<string, any> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function boundedText(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 160; }
function moneyValue(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 && value === money(value); }

function money(value: number) {
  return Number(value.toFixed(6));
}
