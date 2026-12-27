import { parseCanonicalStructuredPageState, type StructuredPageState } from "./structured-page-state.js";

export type BrowserExecutionCommand = Readonly<{
  schemaVersion: "browser-execution-command/v1";
  executionRef: string;
  operation: "OBSERVE_SAME_ORIGIN";
  siteId: string;
  runId: string;
  intentId: string;
  policyVersion: string;
  requestedAt: string;
  deadlineAt: string;
  contextGeneration: number;
  capability: Readonly<{
    scope: "BROWSER_READONLY";
    conveyorAttemptId: string;
    leaseOwner: string;
    leaseGeneration: number;
  }>;
  target: Readonly<{
    canonicalOrigin: string;
    path: string;
  }>;
}>;

export type BrowserExecutionSuccessReceipt = Readonly<{
  schemaVersion: "browser-execution-receipt/v1";
  executionRef: string;
  status: "SUCCEEDED";
  startedAt: string;
  finishedAt: string;
  contextGeneration: number;
  browserSeconds: number;
  httpStatus: number | null;
  pageState: StructuredPageState;
}>;

export type BrowserExecutionFailureReceipt = Readonly<{
  schemaVersion: "browser-execution-receipt/v1";
  executionRef: string;
  status: "ABORTED" | "FAILED";
  startedAt: string;
  finishedAt: string;
  contextGeneration: number;
  browserSeconds: number;
  failureCode:
    | "ABORTED"
    | "DEADLINE_EXCEEDED"
    | "NAVIGATION_FAILED"
    | "POLICY_REJECTED"
    | "ROBOTS_BLOCKED"
    | "BROWSER_UNAVAILABLE";
}>;

export type BrowserExecutionReceipt = BrowserExecutionSuccessReceipt | BrowserExecutionFailureReceipt;

export interface BrowserExecutionPort {
  execute(command: BrowserExecutionCommand, signal?: AbortSignal): Promise<BrowserExecutionReceipt>;
}

export function parseBrowserExecutionCommand(input: unknown): BrowserExecutionCommand {
  const value = record(input, "browser execution command");
  exactKeys(value, [
    "schemaVersion", "executionRef", "operation", "siteId", "runId", "intentId", "policyVersion",
    "requestedAt", "deadlineAt", "contextGeneration", "capability", "target"
  ]);
  literal(value.schemaVersion, "browser-execution-command/v1", "schemaVersion");
  literal(value.operation, "OBSERVE_SAME_ORIGIN", "operation");
  opaqueIdentifier(value.executionRef, "executionRef");
  for (const key of ["siteId", "runId", "intentId", "policyVersion"] as const) nonEmpty(value[key], key);
  const requestedAt = instant(value.requestedAt, "requestedAt");
  const deadlineAt = instant(value.deadlineAt, "deadlineAt");
  if (deadlineAt <= requestedAt || deadlineAt - requestedAt > 60 * 60 * 1_000) {
    throw new Error("browser execution deadline must be after requestedAt and within one hour");
  }
  positiveInteger(value.contextGeneration, "contextGeneration");

  const capability = record(value.capability, "capability");
  exactKeys(capability, ["scope", "conveyorAttemptId", "leaseOwner", "leaseGeneration"]);
  literal(capability.scope, "BROWSER_READONLY", "capability.scope");
  nonEmpty(capability.conveyorAttemptId, "capability.conveyorAttemptId");
  nonEmpty(capability.leaseOwner, "capability.leaseOwner");
  positiveInteger(capability.leaseGeneration, "capability.leaseGeneration");

  const target = record(value.target, "target");
  exactKeys(target, ["canonicalOrigin", "path"]);
  const origin = new URL(nonEmpty(target.canonicalOrigin, "target.canonicalOrigin"));
  if (origin.protocol !== "https:") throw new Error("target canonicalOrigin must use https");
  if (origin.username || origin.password) throw new Error("target canonicalOrigin must not contain credentials");
  if (
    origin.port ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    origin.origin !== target.canonicalOrigin
  ) throw new Error("target canonicalOrigin must be one canonical origin without an explicit port");
  const path = nonEmpty(target.path, "target.path");
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || path.includes("?") || path.includes("#")) {
    throw new Error("target path must be an absolute path without query or fragment");
  }
  return input as BrowserExecutionCommand;
}

export function parseBrowserExecutionReceipt(input: unknown): BrowserExecutionReceipt {
  const value = record(input, "browser execution receipt");
  const status = value.status;
  if (status === "SUCCEEDED") return parseSuccessReceipt(value, input);
  if (status === "ABORTED" || status === "FAILED") return parseFailureReceipt(value, input);
  throw new Error("browser execution receipt status is invalid");
}

function parseSuccessReceipt(value: Record<string, unknown>, original: unknown): BrowserExecutionSuccessReceipt {
  exactKeys(value, [
    "schemaVersion", "executionRef", "status", "startedAt", "finishedAt", "contextGeneration",
    "browserSeconds", "httpStatus", "pageState"
  ]);
  commonReceipt(value);
  if (value.httpStatus !== null) nonNegativeInteger(value.httpStatus, "httpStatus");
  const pageState = parseCanonicalStructuredPageState(value.pageState);
  if (pageState.observationId !== value.executionRef) throw new Error("pageState observationId mismatch");
  if (pageState.session.contextGeneration !== value.contextGeneration) throw new Error("pageState contextGeneration mismatch");
  return original as BrowserExecutionSuccessReceipt;
}

function parseFailureReceipt(value: Record<string, unknown>, original: unknown): BrowserExecutionFailureReceipt {
  exactKeys(value, [
    "schemaVersion", "executionRef", "status", "startedAt", "finishedAt", "contextGeneration",
    "browserSeconds", "failureCode"
  ]);
  commonReceipt(value);
  if (!["ABORTED", "DEADLINE_EXCEEDED", "NAVIGATION_FAILED", "POLICY_REJECTED", "ROBOTS_BLOCKED", "BROWSER_UNAVAILABLE"].includes(String(value.failureCode))) {
    throw new Error("failureCode is invalid");
  }
  return original as BrowserExecutionFailureReceipt;
}

function commonReceipt(value: Record<string, unknown>) {
  literal(value.schemaVersion, "browser-execution-receipt/v1", "schemaVersion");
  nonEmpty(value.executionRef, "executionRef");
  const startedAt = instant(value.startedAt, "startedAt");
  const finishedAt = instant(value.finishedAt, "finishedAt");
  if (finishedAt < startedAt) throw new Error("finishedAt must not precede startedAt");
  positiveInteger(value.contextGeneration, "contextGeneration");
  nonNegativeInteger(value.browserSeconds, "browserSeconds");
}

function record(input: unknown, name: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(`${name} must be an object`);
  return input as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  const allowedKeys = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unknown) throw new Error(`unknown field: ${unknown}`);
  const missing = allowed.find((key) => !(key in value));
  if (missing) throw new Error(`missing field: ${missing}`);
}

function nonEmpty(input: unknown, name: string): string {
  if (typeof input !== "string" || !input.trim() || input.length > 512) throw new Error(`${name} must be a non-empty bounded string`);
  return input;
}

function opaqueIdentifier(input: unknown, name: string): string {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(input)) throw new Error(`${name} must be a bounded opaque identifier`);
  return input;
}

function literal(input: unknown, expected: string, name: string) {
  if (input !== expected) throw new Error(`${name} must equal ${expected}`);
}

function instant(input: unknown, name: string) {
  const value = nonEmpty(input, name);
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== value) throw new Error(`${name} must be an ISO instant`);
  return millis;
}

function positiveInteger(input: unknown, name: string) {
  if (!Number.isSafeInteger(input) || Number(input) < 1) throw new Error(`${name} must be a positive generation/integer`);
}

function nonNegativeInteger(input: unknown, name: string) {
  if (!Number.isSafeInteger(input) || Number(input) < 0) throw new Error(`${name} must be a non-negative integer`);
}
