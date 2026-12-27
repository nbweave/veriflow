import { createHash } from "node:crypto";

export const VNEXT_TYPED_API_SCHEMA_VERSION = "vnext-typed-api/v1" as const;
export const VNEXT_TYPED_API_VALUE_REFS = ["ACCOUNT_SLUG", "DISPLAY_NAME", "API_CREDENTIAL", "PLACEMENT_TITLE", "PLACEMENT_DOCUMENT_JSON"] as const;

export type VNextTypedApiValueRef = typeof VNEXT_TYPED_API_VALUE_REFS[number];
export type VNextTypedApiField = Readonly<{
  name: string;
  source: Readonly<{ kind: "VALUE_REF"; valueRef: VNextTypedApiValueRef } | { kind: "LITERAL"; value: "false" | "0" | "50" }>;
}>;
export type VNextTypedApiOperation = Readonly<{
  operationId: string;
  method: "POST";
  path: string;
  encoding: "FORM_URLENCODED";
  fields: readonly VNextTypedApiField[];
}>;
export type VNextTypedApiContract = Readonly<{
  schemaVersion: typeof VNEXT_TYPED_API_SCHEMA_VERSION;
  exactDomain: string;
  apiOrigin: string;
  capabilityEvidenceRef: string;
  operations: Readonly<{
    registration: VNextTypedApiOperation & Readonly<{ responseSecretPath: readonly string[] }>;
    accountProof: VNextTypedApiOperation & Readonly<{ responseProofPath: readonly string[] }>;
    placement: VNextTypedApiOperation & Readonly<{ responsePublicUrlPath: readonly string[] }>;
    placementReconcile: VNextTypedApiOperation & Readonly<{
      responseCollectionPath: readonly string[];
      matchField: string;
      matchValueRef: "PLACEMENT_TITLE";
      publicUrlField: string;
    }>;
  }>;
  contractHash: string;
}>;

export function vnextTypedApiSecretRef(input: Readonly<{ fulfillmentRef: string; siteId: string; contractHash: string }>) {
  if (!opaque(input.fulfillmentRef) || !opaque(input.siteId) || !hash(input.contractHash)) throw new Error("VNEXT_TYPED_API_SECRET_BINDING_INVALID");
  return `fulfillment_auth_${createHash("sha256").update(`typed-api|${input.fulfillmentRef}|${input.siteId}|${input.contractHash}`).digest("hex").slice(0, 40)}`;
}

export function compileVNextTypedApiContract(input: Omit<VNextTypedApiContract, "schemaVersion" | "contractHash">): VNextTypedApiContract {
  const body = { schemaVersion: VNEXT_TYPED_API_SCHEMA_VERSION, ...input };
  const contract = { ...body, contractHash: `sha256:${digest(body)}` };
  const parsed = parseVNextTypedApiContract(contract);
  if (!parsed) throw new Error("VNEXT_TYPED_API_CONTRACT_INVALID");
  return parsed;
}

export function parseVNextTypedApiContract(input: unknown): VNextTypedApiContract | null {
  if (!record(input) || input.schemaVersion !== VNEXT_TYPED_API_SCHEMA_VERSION || !domain(input.exactDomain)
    || !evidenceRef(input.capabilityEvidenceRef) || !record(input.operations) || !hash(input.contractHash)) return null;
  const apiOrigin = exactApiOrigin(input.apiOrigin, input.exactDomain);
  if (!apiOrigin) return null;
  const registration = operation(input.operations.registration, "registration", ["ACCOUNT_SLUG", "DISPLAY_NAME"]);
  const accountProof = operation(input.operations.accountProof, "account-proof", ["API_CREDENTIAL"]);
  const placement = operation(input.operations.placement, "placement", ["API_CREDENTIAL", "PLACEMENT_TITLE", "PLACEMENT_DOCUMENT_JSON"]);
  const placementReconcile = operation(input.operations.placementReconcile, "placement-reconcile", ["API_CREDENTIAL"]);
  if (!registration || !accountProof || !placement || !placementReconcile) return null;
  const registrationInput = input.operations.registration as Record<string, unknown>;
  const proofInput = input.operations.accountProof as Record<string, unknown>;
  const placementInput = input.operations.placement as Record<string, unknown>;
  const reconcileInput = input.operations.placementReconcile as Record<string, unknown>;
  const responseSecretPath = responsePath(registrationInput.responseSecretPath);
  const responseProofPath = responsePath(proofInput.responseProofPath);
  const responsePublicUrlPath = responsePath(placementInput.responsePublicUrlPath);
  const responseCollectionPath = responsePath(reconcileInput.responseCollectionPath);
  if (!responseSecretPath || !responseProofPath || !responsePublicUrlPath || !responseCollectionPath
    || !fieldName(reconcileInput.matchField) || reconcileInput.matchValueRef !== "PLACEMENT_TITLE" || !fieldName(reconcileInput.publicUrlField)) return null;
  const body = {
    schemaVersion: VNEXT_TYPED_API_SCHEMA_VERSION,
    exactDomain: input.exactDomain,
    apiOrigin,
    capabilityEvidenceRef: input.capabilityEvidenceRef,
    operations: {
      registration: { ...registration, responseSecretPath },
      accountProof: { ...accountProof, responseProofPath },
      placement: { ...placement, responsePublicUrlPath },
      placementReconcile: { ...placementReconcile, responseCollectionPath, matchField: reconcileInput.matchField, matchValueRef: "PLACEMENT_TITLE" as const, publicUrlField: reconcileInput.publicUrlField },
    },
  };
  return input.contractHash === `sha256:${digest(body)}` ? Object.freeze({ ...body, contractHash: input.contractHash }) : null;
}

function operation(input: unknown, expectedId: string, requiredRefs: readonly VNextTypedApiValueRef[]): VNextTypedApiOperation | null {
  if (!record(input) || input.operationId !== expectedId || input.method !== "POST" || !path(input.path) || input.encoding !== "FORM_URLENCODED" || !Array.isArray(input.fields) || !input.fields.length || input.fields.length > 12) return null;
  const fields: VNextTypedApiField[] = [];
  for (const item of input.fields) {
    if (!record(item) || !fieldName(item.name) || !record(item.source)) return null;
    if (item.source.kind === "VALUE_REF" && VNEXT_TYPED_API_VALUE_REFS.includes(item.source.valueRef as VNextTypedApiValueRef)) fields.push({ name: item.name, source: { kind: "VALUE_REF", valueRef: item.source.valueRef as VNextTypedApiValueRef } });
    else if (item.source.kind === "LITERAL" && ["false", "0", "50"].includes(String(item.source.value))) fields.push({ name: item.name, source: { kind: "LITERAL", value: item.source.value as "false" | "0" | "50" } });
    else return null;
  }
  if (fields.length !== input.fields.length || new Set(fields.map((field) => field.name)).size !== fields.length) return null;
  const refs = fields.flatMap((field) => field.source.kind === "VALUE_REF" ? [field.source.valueRef] : []);
  if (requiredRefs.some((ref) => refs.filter((value) => value === ref).length !== 1)) return null;
  if (expectedId === "registration" && refs.includes("API_CREDENTIAL") || expectedId !== "registration" && refs.includes("ACCOUNT_SLUG")) return null;
  return Object.freeze({ operationId: expectedId, method: "POST", path: input.path as string, encoding: "FORM_URLENCODED", fields });
}

function exactApiOrigin(input: unknown, exactDomain: string) {
  if (typeof input !== "string") return null;
  try {
    const url = new URL(input);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && !url.username && !url.password && !url.port && url.pathname === "/" && !url.search && !url.hash
      && (host === exactDomain || host.endsWith(`.${exactDomain}`)) && url.origin === input ? url.origin : null;
  } catch { return null; }
}

function responsePath(input: unknown): readonly string[] | null {
  if (!Array.isArray(input) || !input.length || input.length > 6 || input.some((item) => !fieldName(item) || ["__proto__", "prototype", "constructor"].includes(item))) return null;
  return Object.freeze([...input]) as readonly string[];
}
function record(value: unknown): value is Record<string, any> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function domain(value: unknown): value is string { return typeof value === "string" && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(value); }
function evidenceRef(value: unknown): value is string { return typeof value === "string" && /^ev:[a-f0-9]{64}$/u.test(value); }
function fieldName(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(value); }
function path(value: unknown): value is string { return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\") && !value.includes("?") && !value.includes("#") && !value.split("/").includes("..") && value.length <= 256; }
function hash(value: unknown): value is string { return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value); }
function opaque(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value); }
function digest(value: unknown) { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  return JSON.stringify(value);
}
