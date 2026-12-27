import { describe, expect, it } from "vitest";
import {
  MODEL_REQUEST_AUTHORIZATION_CEILING_USD,
  assertModelRequestContext,
  assertModelResponseSecretSafe,
  assertModelRequestSecretSafe,
  modelReservationKey,
  validateStrictModelRequestSchema
} from "./platform-model-port";

const context = () => ({
  runId: "run-1",
  intentRef: "intent-1",
  operation: "AI_PLAN" as const,
  ordinal: 1,
  policyVersion: "model-policy/v1",
  idempotencyKey: "run-1:AI_PLAN:1:0",
  budgetLimitUsd: 0.75,
  budgetScopeRef: "cohort-1",
  budgetScopeLimitUsd: 1.25,
  requestAuthorizationCeilingUsd: MODEL_REQUEST_AUTHORIZATION_CEILING_USD,
  schemaRepairAttempt: 0 as const
});

describe("PlatformModelPort contract", () => {
  it("accepts a fully bound, bounded request context", () => {
    expect(assertModelRequestContext(context())).toEqual(context());
    expect(assertModelRequestContext({ ...context(), maxPhysicalProviderAttempts: 1 })).toMatchObject({ maxPhysicalProviderAttempts: 1 });
  });

  it("rejects missing authority and any per-request ceiling above 0.26 USD", () => {
    expect(() => assertModelRequestContext({ ...context(), intentRef: "" })).toThrow("MODEL_REQUEST_CONTEXT_INVALID");
    expect(() => assertModelRequestContext({ ...context(), requestAuthorizationCeilingUsd: 0.260001 })).toThrow("MODEL_REQUEST_AUTHORIZATION_CEILING_EXCEEDED");
    expect(() => assertModelRequestContext({ ...context(), schemaRepairAttempt: 2 as never })).toThrow("MODEL_REQUEST_CONTEXT_INVALID");
    expect(() => assertModelRequestContext({ ...context(), maxPhysicalProviderAttempts: 3 as never })).toThrow("MODEL_REQUEST_CONTEXT_INVALID");
  });

  it("admits the review-only adapter candidate operation through the same canonical authority", () => {
    expect(assertModelRequestContext({ ...context(), operation: "AI_ADAPTER_CANDIDATE" })).toMatchObject({ operation: "AI_ADAPTER_CANDIDATE" });
  });

  it("keeps the intent and shared cohort caps independent", () => {
    expect(() => assertModelRequestContext({
      ...context(),
      budgetLimitUsd: 1.15,
      budgetScopeLimitUsd: 0.26
    })).not.toThrow();
  });

  it("derives stable, bounded reservation keys for the exact logical request and physical attempt", () => {
    expect(modelReservationKey(context(), 0)).toBe(modelReservationKey(context(), 0));
    expect(modelReservationKey(context(), 0)).not.toBe(modelReservationKey(context(), 1));
    expect(modelReservationKey(context(), 0)).toMatch(/^model:[a-f0-9]{48}$/u);
  });

  it("fails closed when a prompt contains a raw credential-shaped value", () => {
    expect(() => assertModelRequestSecretSafe({ system: "safe", input: '{"password":"actual-secret-value"}', schema: {}, schemaName: "decision" })).toThrow("MODEL_REQUEST_SECRET_DETECTED");
    expect(() => assertModelRequestSecretSafe({ system: "safe", input: '{"valueRef":"PASSWORD"}', schema: { properties: { password: { type: "string" } } }, schemaName: "decision_v1" })).not.toThrow();
  });

  it("bounds and secret-scans the outbound schema name", () => {
    expect(() => assertModelRequestSecretSafe({ system: "safe", input: "safe", schema: {}, schemaName: "not a provider name" })).toThrow("MODEL_REQUEST_SCHEMA_NAME_INVALID");
    expect(() => assertModelRequestSecretSafe({ system: "safe", input: "safe", schema: {}, schemaName: `d${"x".repeat(64)}` })).toThrow("MODEL_REQUEST_SCHEMA_NAME_INVALID");
    expect(() => assertModelRequestSecretSafe({ system: "safe", input: "safe", schema: {}, schemaName: "sk-abcdefghijklmnop" })).toThrow("MODEL_REQUEST_SECRET_DETECTED");
  });

  it("fails closed when a provider response contains a credential-shaped value", () => {
    expect(() => assertModelResponseSecretSafe('{"password":"model-generated-secret"}')).toThrow("MODEL_RESPONSE_SECRET_DETECTED");
    expect(() => assertModelResponseSecretSafe('{"valueRef":"PASSWORD","kind":"SAFE_TO_REGISTER"}')).not.toThrow();
  });

  it("accepts only the strict root-object schema subset before provider dispatch", () => {
    expect(validateStrictModelRequestSchema({
      type: "object",
      additionalProperties: false,
      required: ["kind"],
      properties: { kind: { type: "string", enum: ["ACTIONS"] } },
    })).toBeNull();
    expect(validateStrictModelRequestSchema({ oneOf: [{ type: "object" }, { type: "object" }] })).toEqual({
      code: "ROOT_OBJECT_REQUIRED",
      path: "$",
    });
    expect(validateStrictModelRequestSchema({
      type: "object",
      additionalProperties: false,
      required: [],
      properties: { kind: { type: "string" } },
    })).toEqual({ code: "OBJECT_PROPERTIES_MUST_BE_REQUIRED", path: "$/kind" });
  });
});
