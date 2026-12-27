import { lookup } from "node:dns/promises";
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import { parseVNextTypedApiContract, type VNextTypedApiContract, type VNextTypedApiOperation, type VNextTypedApiValueRef } from "@veriflow/shared";
import { isPublicAddress, type HostResolver, type ResolvedAddress } from "./browser-network-policy";

export type FulfillmentTypedApiTransport = Readonly<{
  available: boolean;
  execute(input: Readonly<{
    contract: VNextTypedApiContract;
    operation: VNextTypedApiOperation;
    values: Readonly<Record<VNextTypedApiValueRef, string>>;
  }>): Promise<Readonly<Record<string, unknown>>>;
}>;

export type FulfillmentTypedApiTransportDisposition = "TRANSIENT" | "UNSUPPORTED" | "POLICY";
export type FulfillmentTypedApiDispatchState = "NOT_DISPATCHED" | "MAY_HAVE_DISPATCHED";

/** Carries only a bounded diagnostic and the mutation safety boundary. The
 * runtime may cancel an admitted intent only when transport proves that no
 * application request could have reached the provider. */
export class FulfillmentTypedApiTransportError extends Error {
  constructor(
    readonly code: string,
    readonly dispatchState: FulfillmentTypedApiDispatchState,
    readonly disposition: FulfillmentTypedApiTransportDisposition,
  ) {
    super(code);
    this.name = "FulfillmentTypedApiTransportError";
  }
}

/** Production stays fail-closed until a separately authorized egress adapter
 * is connected. Tests and owned fixtures inject an in-memory transport. */
export class DisabledFulfillmentTypedApiTransport implements FulfillmentTypedApiTransport {
  readonly available = false;
  async execute(): Promise<Readonly<Record<string, unknown>>> {
    throw new Error("VNEXT_TYPED_API_EGRESS_NOT_AUTHORIZED");
  }
}

type TypedApiHttpResponse = Readonly<{
  status: number;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  body: string;
}>;

type TypedApiHttpTransport = (input: Readonly<{
  url: URL;
  address: ResolvedAddress;
  headers: Readonly<Record<string, string>>;
  body: string;
  timeoutMs: number;
  maxResponseBytes: number;
}>) => Promise<TypedApiHttpResponse>;

export type HttpsFulfillmentTypedApiTransportDependencies = Readonly<{
  resolveHost?: HostResolver;
  dispatch?: TypedApiHttpTransport;
  timeoutMs?: number;
}>;

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_FIELD_VALUE_BYTES = 65_536;

/** Exact-contract HTTPS transport. It pins one already validated public DNS
 * address, follows no redirects, accepts only bounded JSON and never exposes
 * provider credentials outside the form body assembled from typed refs. */
export class HttpsFulfillmentTypedApiTransport implements FulfillmentTypedApiTransport {
  readonly available = true;
  private readonly resolveHost: HostResolver;
  private readonly dispatch: TypedApiHttpTransport;
  private readonly timeoutMs: number;

  constructor(dependencies: HttpsFulfillmentTypedApiTransportDependencies = {}) {
    this.resolveHost = dependencies.resolveHost ?? resolveAll;
    this.dispatch = dependencies.dispatch ?? dispatchPinnedJson;
    this.timeoutMs = boundedTimeout(dependencies.timeoutMs);
  }

  async execute(input: Readonly<{
    contract: VNextTypedApiContract;
    operation: VNextTypedApiOperation;
    values: Readonly<Record<VNextTypedApiValueRef, string>>;
  }>): Promise<Readonly<Record<string, unknown>>> {
    const contract = parseVNextTypedApiContract(input.contract);
    if (!contract) throw transportError("VNEXT_TYPED_API_CONTRACT_INVALID", "NOT_DISPATCHED", "UNSUPPORTED");
    const operation = contractOperation(contract, input.operation.operationId);
    if (!operation || canonicalJson(operation) !== canonicalJson(input.operation)) throw transportError("VNEXT_TYPED_API_OPERATION_INVALID", "NOT_DISPATCHED", "UNSUPPORTED");
    const url = new URL(operation.path, contract.apiOrigin);
    if (url.origin !== contract.apiOrigin || url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) {
      throw transportError("VNEXT_TYPED_API_TARGET_INVALID", "NOT_DISPATCHED", "POLICY");
    }
    const body = new URLSearchParams();
    for (const field of operation.fields) {
      const value = field.source.kind === "LITERAL" ? field.source.value : input.values[field.source.valueRef];
      if (typeof value !== "string" || Buffer.byteLength(value) > MAX_FIELD_VALUE_BYTES) throw transportError("VNEXT_TYPED_API_FIELD_INVALID", "NOT_DISPATCHED", "UNSUPPORTED");
      body.set(field.name, value);
    }
    let addresses: ResolvedAddress[];
    try { addresses = await this.resolveHost(url.hostname); }
    catch { throw transportError("VNEXT_TYPED_API_DNS_LOOKUP_FAILED", "NOT_DISPATCHED", "TRANSIENT"); }
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) throw transportError("VNEXT_TYPED_API_DNS_NOT_PUBLIC", "NOT_DISPATCHED", "POLICY");
    let response: TypedApiHttpResponse;
    try {
      response = await this.dispatch({
        url,
        address: addresses[0]!,
        timeoutMs: this.timeoutMs,
        maxResponseBytes: MAX_RESPONSE_BYTES,
        headers: {
          accept: "application/json",
          "accept-encoding": "identity",
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(Buffer.byteLength(body.toString())),
          "user-agent": "VeriFlowVNext/1.0",
        },
        body: body.toString(),
      });
    } catch (error) {
      if (error instanceof FulfillmentTypedApiTransportError) throw error;
      throw transportError("VNEXT_TYPED_API_DISPATCH_FAILED", "MAY_HAVE_DISPATCHED", "TRANSIENT");
    }
    if (response.status < 200 || response.status >= 300 || header(response.headers, "location")) throw transportError("VNEXT_TYPED_API_HTTP_REJECTED", "MAY_HAVE_DISPATCHED", "UNSUPPORTED");
    const contentType = header(response.headers, "content-type")?.toLowerCase() ?? "";
    const contentEncoding = header(response.headers, "content-encoding")?.toLowerCase() ?? "identity";
    if (!contentType.startsWith("application/json") || contentEncoding !== "identity" || Buffer.byteLength(response.body) > MAX_RESPONSE_BYTES) {
      throw transportError("VNEXT_TYPED_API_RESPONSE_INVALID", "MAY_HAVE_DISPATCHED", "UNSUPPORTED");
    }
    let value: unknown;
    try { value = JSON.parse(response.body); }
    catch { throw transportError("VNEXT_TYPED_API_RESPONSE_INVALID", "MAY_HAVE_DISPATCHED", "UNSUPPORTED"); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw transportError("VNEXT_TYPED_API_RESPONSE_INVALID", "MAY_HAVE_DISPATCHED", "UNSUPPORTED");
    return value as Readonly<Record<string, unknown>>;
  }
}

function contractOperation(contract: VNextTypedApiContract, operationId: string) {
  return Object.values(contract.operations).find((operation) => operation.operationId === operationId) ?? null;
}

async function resolveAll(hostname: string): Promise<ResolvedAddress[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

function dispatchPinnedJson(input: Parameters<TypedApiHttpTransport>[0]): Promise<TypedApiHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let applicationDispatchPossible = false;
    let response: IncomingMessage | undefined;
    const options: RequestOptions = {
      method: "POST",
      headers: input.headers,
      lookup: (_hostname, lookupOptions, callback) => {
        if (typeof lookupOptions === "object" && lookupOptions.all) callback(null, [{ address: input.address.address, family: input.address.family }]);
        else callback(null, input.address.address, input.address.family);
      },
    };
    const request = httpsRequest(input.url, options, (incoming) => {
      response = incoming;
      const chunks: Buffer[] = [];
      let size = 0;
      incoming.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += value.length;
        if (size > input.maxResponseBytes) fail(new Error("VNEXT_TYPED_API_RESPONSE_TOO_LARGE"));
        else chunks.push(value);
      });
      incoming.once("end", () => {
        if (settled) return;
        settled = true;
        clearTimeout(absoluteTimeout);
        resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks, size).toString("utf8") });
      });
      incoming.once("aborted", () => fail(new Error("VNEXT_TYPED_API_RESPONSE_ABORTED")));
      incoming.once("error", fail);
    });
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(absoluteTimeout);
      response?.destroy();
      request.destroy();
      reject(error instanceof FulfillmentTypedApiTransportError
        ? error
        : transportError(stableNetworkCode(error), applicationDispatchPossible ? "MAY_HAVE_DISPATCHED" : "NOT_DISPATCHED", "TRANSIENT"));
    };
    request.once("socket", (socket) => {
      const tls = socket as TLSSocket;
      if (!tls.connecting && tls.encrypted) applicationDispatchPossible = true;
      else tls.once("secureConnect", () => { applicationDispatchPossible = true; });
    });
    request.setTimeout(input.timeoutMs, () => fail(new Error("VNEXT_TYPED_API_TIMEOUT")));
    request.once("error", fail);
    const absoluteTimeout = setTimeout(() => fail(new Error("VNEXT_TYPED_API_TIMEOUT")), input.timeoutMs);
    request.end(input.body);
  });
}

function transportError(code: string, dispatchState: FulfillmentTypedApiDispatchState, disposition: FulfillmentTypedApiTransportDisposition) {
  return new FulfillmentTypedApiTransportError(code.slice(0, 120), dispatchState, disposition);
}

function stableNetworkCode(error: Error) {
  return /^VNEXT_TYPED_API_[A-Z0-9_]+$/u.test(error.message) ? error.message : "VNEXT_TYPED_API_NETWORK_FAILED";
}

function boundedTimeout(value: number | undefined) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value < 1_000 || value > DEFAULT_TIMEOUT_MS) throw new Error("VNEXT_TYPED_API_TIMEOUT_INVALID");
  return value;
}

function header(headers: TypedApiHttpResponse["headers"], name: string) {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  return JSON.stringify(value);
}
