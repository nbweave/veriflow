import { createHash } from "node:crypto";

export const MODEL_REQUEST_AUTHORIZATION_CEILING_USD = 0.26;
export const PLATFORM_MODEL_PORT = Symbol("PLATFORM_MODEL_PORT");

export type PlatformModelOperation = "AI_PLAN" | "AI_PLACEMENT_COMMIT_CLASSIFICATION" | "AI_ADAPTER_CANDIDATE";

export type PlatformModelRequestContext = Readonly<{
  runId: string;
  intentRef: string;
  operation: PlatformModelOperation;
  ordinal: number;
  policyVersion: string;
  idempotencyKey: string;
  budgetLimitUsd: number;
  budgetScopeRef: string;
  budgetScopeLimitUsd: number;
  requestAuthorizationCeilingUsd: number;
  schemaRepairAttempt: 0 | 1;
  maxPhysicalProviderAttempts?: 1 | 2;
}>;

export type AgentProviderOutputClassification = "VALID_JSON" | "OUTPUT_INCOMPLETE" | "OUTPUT_REFUSAL" | "OUTPUT_EMPTY" | "OUTPUT_JSON_INVALID" | "OUTPUT_SCHEMA_INVALID" | "OUTPUT_EXTRACTION_FAILURE" | "PROVIDER_ERROR" | "TRANSPORT_ERROR";
export type AgentProviderAttemptDiagnostic = { requestId: string | null; model: string; durationMs: number; inputTokens: number; outputTokens: number; costUsd: number; responseStatus: string; classification: AgentProviderOutputClassification; retry: number; retryable: boolean; httpStatus?: number; incompleteReason?: string; refusal?: boolean; outputTextLength?: number; maxOutputTokensReached?: boolean; transportCategory?: string; providerErrorType?: string; providerErrorCode?: string; providerErrorParam?: string; requestShapeHash?: string; schemaHash?: string };
export type AgentProviderFailure = { reasonCode: string; classification: Exclude<AgentProviderOutputClassification, "VALID_JSON">; retryable: boolean };

export type PlatformModelRequest = {
  context: PlatformModelRequestContext;
  system: string;
  input: string;
  schema: Record<string, unknown>;
  schemaName: string;
  maxOutputTokens: number;
  timeoutMs?: number;
  maxCostUsd?: number;
};

export type PlatformModelResult = {
  value: unknown;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
  requestId?: string;
  retries?: number;
  schemaRepairs?: number;
  transientRetries?: number;
  providerAttempts?: AgentProviderAttemptDiagnostic[];
  failure?: AgentProviderFailure;
};

/** The one canonical paid-model seam. Its implementation owns authorization,
 * durable budget accounting, strict transport and bounded retry/repair. */
export interface PlatformModelPort {
  preflight?(): Promise<void> | void;
  projectRequestCost?(input: PlatformModelRequest): number;
  generate(input: PlatformModelRequest): Promise<PlatformModelResult>;
}

export function assertModelRequestContext(context: PlatformModelRequestContext) {
  if (![context.runId, context.intentRef, context.policyVersion, context.idempotencyKey, context.budgetScopeRef].every(safeRef)
    || !["AI_PLAN", "AI_PLACEMENT_COMMIT_CLASSIFICATION", "AI_ADAPTER_CANDIDATE"].includes(context.operation)
    || !Number.isSafeInteger(context.ordinal) || context.ordinal < 1
    || !Number.isFinite(context.budgetLimitUsd) || context.budgetLimitUsd <= 0
    || !Number.isFinite(context.budgetScopeLimitUsd) || context.budgetScopeLimitUsd <= 0
    || !Number.isFinite(context.requestAuthorizationCeilingUsd) || context.requestAuthorizationCeilingUsd <= 0
    || ![0, 1].includes(context.schemaRepairAttempt)
    || (context.maxPhysicalProviderAttempts !== undefined && context.maxPhysicalProviderAttempts !== 1 && context.maxPhysicalProviderAttempts !== 2)) throw new Error("MODEL_REQUEST_CONTEXT_INVALID");
  if (context.requestAuthorizationCeilingUsd > MODEL_REQUEST_AUTHORIZATION_CEILING_USD) throw new Error("MODEL_REQUEST_AUTHORIZATION_CEILING_EXCEEDED");
  return context;
}

export function modelReservationKey(context: PlatformModelRequestContext, physicalAttempt: 0 | 1) {
  assertModelRequestContext(context);
  const digest = createHash("sha256").update(JSON.stringify({
    runId: context.runId,
    intentRef: context.intentRef,
    operation: context.operation,
    ordinal: context.ordinal,
    policyVersion: context.policyVersion,
    idempotencyKey: context.idempotencyKey,
    budgetScopeRef: context.budgetScopeRef,
    schemaRepairAttempt: context.schemaRepairAttempt,
    physicalAttempt
  })).digest("hex").slice(0, 48);
  return `model:${digest}`;
}

export function assertModelRequestSecretSafe(input: Pick<PlatformModelRequest, "system" | "input" | "schema" | "schemaName">) {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(input.schemaName)) {
    throw new Error("MODEL_REQUEST_SCHEMA_NAME_INVALID");
  }
  const value = `${input.system}\n${input.input}\n${JSON.stringify(input.schema)}\n${input.schemaName}`;
  const rawSecret = /(?:\bsk-[A-Za-z0-9_-]{12,}\b|authorization\s*[:=]\s*bearer\s+[A-Za-z0-9._~+/-]{8,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:cookie|session(?:id)?|csrf(?:_token)?|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{12,}|["']password["']\s*:\s*["'](?!PASSWORD["'])[^"]{4,}["'])/iu;
  if (rawSecret.test(value)) throw new Error("MODEL_REQUEST_SECRET_DETECTED");
}

export function assertModelResponseSecretSafe(value: string) {
  if (typeof value !== "string" || Buffer.byteLength(value) > 1_048_576) {
    throw new Error("MODEL_RESPONSE_SECRET_DETECTED");
  }
  const rawSecret = /(?:\bsk-[A-Za-z0-9_-]{12,}\b|authorization\s*[:=]\s*bearer\s+[A-Za-z0-9._~+/-]{8,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:cookie|session(?:id)?|csrf(?:_token)?|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/-]{12,}|["']password["']\s*:\s*["'](?!PASSWORD["'])[^"']{4,}["'])/iu;
  if (rawSecret.test(value)) throw new Error("MODEL_RESPONSE_SECRET_DETECTED");
}

export type ModelSchemaValidationError = Readonly<{ code: string; path: string }>;

/** Provider-facing Structured Outputs accepts a deliberately smaller schema
 * language than our local output validator. Reject incompatible contracts
 * before reserving budget or dispatching a paid request. */
export function validateStrictModelRequestSchema(schema: Record<string, unknown>): ModelSchemaValidationError | null {
  if (schema.type !== "object" || schema.oneOf || schema.anyOf || schema.allOf) return { code: "ROOT_OBJECT_REQUIRED", path: "$" };
  let visited = 0;
  const visit = (raw: unknown, path: string, depth: number): ModelSchemaValidationError | null => {
    if (depth > 32 || visited++ > 2_048) return { code: "SCHEMA_COMPLEXITY_LIMIT", path };
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { code: "SCHEMA_NODE_INVALID", path };
    const node = raw as Record<string, unknown>;
    if (node.oneOf || node.allOf || node.not) return { code: "SCHEMA_KEYWORD_UNSUPPORTED", path };
    if (Array.isArray(node.anyOf)) {
      for (const [index, branch] of node.anyOf.entries()) {
        const error = visit(branch, `${path}/anyOf/${index}`, depth + 1);
        if (error) return error;
      }
    }
    const types = typeof node.type === "string" ? [node.type] : Array.isArray(node.type) ? node.type : [];
    if (types.includes("object")) {
      if (node.additionalProperties !== false) return { code: "OBJECT_MUST_BE_CLOSED", path };
      if (!node.properties || typeof node.properties !== "object" || Array.isArray(node.properties)) return { code: "OBJECT_PROPERTIES_REQUIRED", path };
      const properties = node.properties as Record<string, unknown>;
      const required = Array.isArray(node.required) ? node.required : [];
      for (const key of Object.keys(properties)) if (!required.includes(key)) return { code: "OBJECT_PROPERTIES_MUST_BE_REQUIRED", path: `${path}/${escapePointer(key)}` };
      if (required.some((key) => typeof key !== "string" || !(key in properties))) return { code: "REQUIRED_PROPERTY_INVALID", path };
      for (const [key, child] of Object.entries(properties)) {
        const error = visit(child, `${path}/${escapePointer(key)}`, depth + 1);
        if (error) return error;
      }
    }
    if (node.items) {
      const error = visit(node.items, `${path}/items`, depth + 1);
      if (error) return error;
    }
    return null;
  };
  return visit(schema, "$", 0);
}

/** Bounded local validation is the final authority even when the provider
 * claims strict structured output. It covers the JSON Schema subset used by
 * canonical planning contracts and never executes schema-supplied code. */
export function validateModelOutputSchema(value: unknown, schema: Record<string, unknown>): ModelSchemaValidationError | null {
  let visited = 0;
  const validate = (candidate: unknown, rawSchema: unknown, path: string, depth: number): ModelSchemaValidationError | null => {
    if (depth > 32 || visited++ > 2_048) return { code: "SCHEMA_COMPLEXITY_LIMIT", path };
    if (!rawSchema || typeof rawSchema !== "object" || Array.isArray(rawSchema)) return { code: "SCHEMA_NODE_INVALID", path };
    const node = rawSchema as Record<string, unknown>;

    if (Array.isArray(node.allOf)) {
      for (const branch of node.allOf) {
        const error = validate(candidate, branch, path, depth + 1);
        if (error) return error;
      }
    }
    if (Array.isArray(node.anyOf) && !node.anyOf.some((branch) => !validate(candidate, branch, path, depth + 1))) {
      return { code: "ANY_OF_MISMATCH", path };
    }
    if (Array.isArray(node.oneOf) && node.oneOf.filter((branch) => !validate(candidate, branch, path, depth + 1)).length !== 1) {
      return { code: "ONE_OF_MISMATCH", path };
    }
    if ("const" in node && !jsonEqual(candidate, node.const)) return { code: "CONST_MISMATCH", path };
    if (Array.isArray(node.enum) && !node.enum.some((allowed) => jsonEqual(candidate, allowed))) return { code: "ENUM_MISMATCH", path };

    const types = typeof node.type === "string" ? [node.type] : Array.isArray(node.type) ? node.type : [];
    if (types.length && !types.some((type) => jsonTypeMatches(candidate, type))) return { code: "TYPE_MISMATCH", path };

    if (typeof candidate === "string") {
      if (Number.isSafeInteger(node.minLength) && [...candidate].length < Number(node.minLength)) return { code: "MIN_LENGTH", path };
      if (Number.isSafeInteger(node.maxLength) && [...candidate].length > Number(node.maxLength)) return { code: "MAX_LENGTH", path };
      if (typeof node.pattern === "string") {
        try { if (!new RegExp(node.pattern, "u").test(candidate)) return { code: "PATTERN_MISMATCH", path }; }
        catch { return { code: "SCHEMA_PATTERN_INVALID", path }; }
      }
    }
    if (typeof candidate === "number") {
      if (typeof node.minimum === "number" && candidate < node.minimum) return { code: "MINIMUM", path };
      if (typeof node.maximum === "number" && candidate > node.maximum) return { code: "MAXIMUM", path };
    }
    if (Array.isArray(candidate)) {
      if (Number.isSafeInteger(node.minItems) && candidate.length < Number(node.minItems)) return { code: "MIN_ITEMS", path };
      if (Number.isSafeInteger(node.maxItems) && candidate.length > Number(node.maxItems)) return { code: "MAX_ITEMS", path };
      if (node.items) {
        for (const [index, item] of candidate.entries()) {
          const error = validate(item, node.items, `${path}/${index}`, depth + 1);
          if (error) return error;
        }
      }
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const object = candidate as Record<string, unknown>;
      const properties = node.properties && typeof node.properties === "object" && !Array.isArray(node.properties)
        ? node.properties as Record<string, unknown>
        : {};
      if (Array.isArray(node.required)) {
        for (const key of node.required) {
          if (typeof key !== "string" || !(key in object)) return { code: "REQUIRED_PROPERTY_MISSING", path: `${path}/${String(key)}` };
        }
      }
      for (const [key, child] of Object.entries(object)) {
        if (key in properties) {
          const error = validate(child, properties[key], `${path}/${escapePointer(key)}`, depth + 1);
          if (error) return error;
        } else if (node.additionalProperties === false) {
          return { code: "ADDITIONAL_PROPERTY", path: `${path}/${escapePointer(key)}` };
        } else if (node.additionalProperties && typeof node.additionalProperties === "object") {
          const error = validate(child, node.additionalProperties, `${path}/${escapePointer(key)}`, depth + 1);
          if (error) return error;
        }
      }
    }
    return null;
  };
  return validate(value, schema, "$", 0);
}

function jsonTypeMatches(value: unknown, type: unknown) {
  return type === "null" ? value === null
    : type === "array" ? Array.isArray(value)
      : type === "object" ? Boolean(value && typeof value === "object" && !Array.isArray(value))
        : type === "integer" ? Number.isSafeInteger(value)
          : type === "number" ? typeof value === "number" && Number.isFinite(value)
            : type === "string" ? typeof value === "string"
              : type === "boolean" ? typeof value === "boolean"
                : false;
}
function jsonEqual(left: unknown, right: unknown) { return JSON.stringify(left) === JSON.stringify(right); }
function escapePointer(value: string) { return value.replace(/~/gu, "~0").replace(/\//gu, "~1"); }

function safeRef(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value);
}
