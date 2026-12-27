import { describe, expect, it } from "vitest";
import { InMemoryBudgetLedger } from "./platform-budget-ledger";

const request = (overrides: Partial<Parameters<InMemoryBudgetLedger["reserve"]>[0]> = {}) => ({
  intentRef: "intent-1",
  budgetScopeRef: "cohort-1",
  operation: "AI_PLAN",
  provider: "openai",
  ordinal: 1,
  policyVersion: "budget/v1",
  reservationKey: "reservation-1",
  projectedUsd: 0.2,
  budgetLimitUsd: 0.3,
  budgetScopeLimitUsd: 1.25,
  requestCeilingUsd: 0.26,
  ...overrides
});

describe("BudgetLedger contract", () => {
  it("accepts zero only for an explicitly FREE provider quote", async () => {
    const ledger = new InMemoryBudgetLedger();
    await expect(ledger.reserve(request({ projectedUsd: 0 }))).rejects.toThrow("BUDGET_RESERVATION_INVALID");
    const reservation = await ledger.reserve(request({ projectedUsd: 0, costState: "FREE" }));
    await expect(ledger.commit({ reservationKey: reservation.reservationKey, actualUsd: .01, inputTokens: 0, outputTokens: 0 }))
      .rejects.toThrow("BUDGET_FREE_COMMIT_CONFLICT");
    await expect(ledger.commit({ reservationKey: reservation.reservationKey, actualUsd: 0, inputTokens: 0, outputTokens: 0, usageReceipt: { costState: "KNOWN" } }))
      .rejects.toThrow("BUDGET_COST_STATE_CONFLICT");
    await expect(ledger.commit({ reservationKey: reservation.reservationKey, actualUsd: 0, inputTokens: 0, outputTokens: 0, usageReceipt: { costCategory: "browser", state: "FREE" } }))
      .resolves.toMatchObject({ status: "COMMITTED", reservedUsd: 0, committedUsd: 0 });
  });

  it("is idempotent and rejects concurrent aggregate overspend", async () => {
    const ledger = new InMemoryBudgetLedger();
    const first = await ledger.reserve(request());
    expect(first.reservationDisposition).toBe("CREATED");
    await expect(ledger.reserve(request())).resolves.toMatchObject({ ...first, reservationDisposition: "REPLAY" });
    await expect(ledger.reserve(request({ ordinal: 2, reservationKey: "reservation-2", projectedUsd: 0.11 }))).rejects.toThrow("BUDGET_EXHAUSTED");
  });

  it("admits a free mutation authority after provider spend consumes the exact cap", async () => {
    const ledger = new InMemoryBudgetLedger();
    const provider = await ledger.reserve(request({ projectedUsd: .26, budgetLimitUsd: .26, budgetScopeLimitUsd: .26 }));
    await ledger.commit({ reservationKey: provider.reservationKey, actualUsd: .26, inputTokens: 0, outputTokens: 0 });
    await expect(ledger.reserve(request({
      operation: "PLACEMENT_WRITE",
      provider: "browser-worker",
      reservationKey: "mutation-authority",
      projectedUsd: 0,
      costState: "FREE",
      budgetLimitUsd: .26,
      budgetScopeLimitUsd: .26,
    }))).resolves.toMatchObject({ status: "RESERVED", reservedUsd: 0, costState: "FREE" });
  });

  it("does not let zero-cost scope entries define paid provider budget policy", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request({
      operation: "REGISTRATION_SUBMIT",
      provider: "browser",
      reservationKey: "registration-authority",
      projectedUsd: 0,
      costState: "FREE",
      budgetLimitUsd: 0.000001,
      budgetScopeLimitUsd: 0.000001,
      policyVersion: "autonomous-vnext",
    }));

    await expect(ledger.reserve(request({
      intentRef: "intent-captcha",
      operation: "CAPTCHA_SOLVE",
      provider: "rucaptcha",
      reservationKey: "captcha-authority",
      projectedUsd: 0.01,
      budgetLimitUsd: 0.26,
      budgetScopeLimitUsd: 0.26,
      policyVersion: "placement-conveyor-policy-v1",
    }))).resolves.toMatchObject({
      status: "RESERVED",
      operation: "CAPTCHA_SOLVE",
      provider: "rucaptcha",
      reservedUsd: 0.01,
    });
  });

  it("reconciles the existing logical ordinal when a replay presents a different derived key", async () => {
    const ledger = new InMemoryBudgetLedger();
    const first = await ledger.reserve(request());
    await ledger.commit({ reservationKey: first.reservationKey, actualUsd: 0.17, inputTokens: 100, outputTokens: 10 });

    await expect(ledger.reserve(request({ reservationKey: "reobserved-derived-key" }))).resolves.toMatchObject({
      reservationKey: "reservation-1", ordinal: 1, status: "COMMITTED", reservationDisposition: "REPLAY",
    });
  });

  it("enforces the request-level authorization ceiling", async () => {
    const ledger = new InMemoryBudgetLedger();
    await expect(ledger.reserve(request({ projectedUsd: 0.261, budgetLimitUsd: 1 }))).rejects.toThrow("REQUEST_COST_EXCEEDS_AUTHORIZATION_CEILING");
  });

  it("atomically enforces one aggregate cohort envelope across intents", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request({ intentRef: "intent-1", reservationKey: "cohort-a", projectedUsd: 0.2, budgetScopeLimitUsd: 0.3 }));
    await expect(ledger.reserve(request({ intentRef: "intent-2", reservationKey: "cohort-b", projectedUsd: 0.11, budgetScopeLimitUsd: 0.3 }))).rejects.toThrow("COHORT_BUDGET_EXHAUSTED");
  });

  it("allows a deep intent envelope above a stricter shared cohort cap", async () => {
    const ledger = new InMemoryBudgetLedger();
    await expect(ledger.reserve(request({
      projectedUsd: 0.2,
      budgetLimitUsd: 1.15,
      budgetScopeLimitUsd: 0.26,
      requestCeilingUsd: 0.26
    }))).resolves.toMatchObject({ status: "RESERVED", reservedUsd: 0.2 });
  });

  it("binds one intent budget across independently supplied cohort scopes", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request({ reservationKey: "scope-a", budgetScopeRef: "cohort-a", projectedUsd: 0.2, budgetLimitUsd: 0.3 }));
    await expect(ledger.reserve(request({ reservationKey: "scope-b", budgetScopeRef: "cohort-b", ordinal: 2, projectedUsd: 0.11, budgetLimitUsd: 0.3 })))
      .rejects.toThrow("BUDGET_SCOPE_BINDING_CONFLICT");
  });

  it("does not let later reservations raise an intent or cohort cap", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request({ reservationKey: "fixed", projectedUsd: 0.1, budgetLimitUsd: 0.2, budgetScopeLimitUsd: 0.3 }));

    await expect(ledger.reserve(request({
      reservationKey: "raised-intent",
      ordinal: 2,
      projectedUsd: 0.11,
      budgetLimitUsd: 0.3,
      budgetScopeLimitUsd: 0.3,
    }))).rejects.toThrow("BUDGET_POLICY_CONFLICT");

    await expect(ledger.reserve(request({
      intentRef: "intent-2",
      reservationKey: "raised-cohort",
      projectedUsd: 0.11,
      budgetLimitUsd: 0.2,
      budgetScopeLimitUsd: 0.4,
    }))).rejects.toThrow("BUDGET_POLICY_CONFLICT");
  });

  it("allows successive operations to bind their own mutation intents under one intent budget", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request({ operation: "REGISTRATION_SUBMIT", mutationIntentId: "mutation-registration", projectedUsd: .01 }));
    await expect(ledger.reserve(request({
      operation: "LOGIN_SUBMIT", ordinal: 1, reservationKey: "login-reservation", mutationIntentId: "mutation-login", projectedUsd: .01,
    }))).resolves.toMatchObject({ status: "RESERVED", mutationIntentId: "mutation-login" });
  });

  it("commits actual billable failed usage and never silently resets spend", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request());
    await expect(ledger.commit({ reservationKey: "reservation-1", actualUsd: 0.17, inputTokens: 1000, outputTokens: 10, providerRequestId: "req-1", usageReceipt: { outcome: "provider_error", billable: true } })).resolves.toMatchObject({ status: "COMMITTED", committedUsd: 0.17 });
    await expect(ledger.reserve(request({ ordinal: 2, reservationKey: "reservation-2", projectedUsd: 0.14 }))).rejects.toThrow("BUDGET_EXHAUSTED");
  });

  it("accounts actual billable usage above projection when the intent budget still covers it", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request({ projectedUsd: 0.12, budgetLimitUsd: 0.26 }));
    await expect(ledger.commit({ reservationKey: "reservation-1", actualUsd: 0.14, inputTokens: 4_000, outputTokens: 100, providerRequestId: "req-billable" }))
      .resolves.toMatchObject({ status: "COMMITTED", reservedUsd: 0.14, committedUsd: 0.14 });
  });

  it("records an already-billable overrun and stops every later reservation", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request({ projectedUsd: 0.12, budgetLimitUsd: 0.2, budgetScopeLimitUsd: 0.2 }));

    await expect(ledger.commit({
      reservationKey: "reservation-1",
      actualUsd: 0.23,
      inputTokens: 6_000,
      outputTokens: 120,
      providerRequestId: "req-overrun"
    })).resolves.toMatchObject({ status: "COMMITTED", reservedUsd: 0.23, committedUsd: 0.23 });

    await expect(ledger.reserve(request({
      intentRef: "intent-2",
      ordinal: 2,
      reservationKey: "reservation-2",
      projectedUsd: 0.01,
      budgetLimitUsd: 0.2,
      budgetScopeLimitUsd: 0.2
    }))).rejects.toThrow("COHORT_BUDGET_EXHAUSTED");
  });

  it("releases only when provider/effect dispatch is proven absent", async () => {
    const ledger = new InMemoryBudgetLedger();
    await ledger.reserve(request());
    await expect(ledger.release({ reservationKey: "reservation-1", dispatchProvenAbsent: false })).rejects.toThrow("BUDGET_RELEASE_REQUIRES_NO_DISPATCH_PROOF");
    await expect(ledger.release({ reservationKey: "reservation-1", dispatchProvenAbsent: true })).resolves.toMatchObject({ status: "RELEASED" });
    await expect(ledger.reserve(request({ ordinal: 2, reservationKey: "reservation-2", projectedUsd: 0.3, budgetLimitUsd: 0.3, requestCeilingUsd: 0.3 }))).resolves.toMatchObject({ status: "RESERVED" });
  });
});
