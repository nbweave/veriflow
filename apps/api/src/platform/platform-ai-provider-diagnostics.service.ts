import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { lookup } from "node:dns/promises";
import { readFile, readdir } from "node:fs/promises";
import net from "node:net";
import tls from "node:tls";
import { PlatformAiAdapterFactory, type ProviderTimeoutPhase } from "./platform-ai-adapter-factory";

type Phase = { status: "ok" | "error"; durationMs: number; family?: "IPv4" | "IPv6"; category?: ProviderTimeoutPhase | "NETWORK_ERROR" | "UNKNOWN_ERROR"; detail?: string };

/** Read-only provider latency diagnosis. It has no Prisma writes, queues or browser dependencies. */
@Injectable()
export class PlatformAiProviderDiagnosticsService {
  constructor(private readonly config: ConfigService, private readonly factory: PlatformAiAdapterFactory) {}

  async run(options: { phaseRunner?: typeof networkPhases } = {}) {
    const endpoint = endpointConfig(this.config.get<string>("OPENAI_API_BASE_URL") ?? "https://api.openai.com/v1");
    const phaseTimeoutMs = positive(this.config.get<string>("AI_PROVIDER_NETWORK_PHASE_TIMEOUT_MS"), 5_000);
    const [network, payloads, runtime] = await Promise.all([
      (options.phaseRunner ?? networkPhases)(endpoint.hostname, endpoint.port, phaseTimeoutMs),
      Promise.all([this.factory.evidencePayloadDiagnostics("pad-fixture-a.example"), this.factory.evidencePayloadDiagnostics("notepad-fixture-a.example")]),
      runtimeDiagnostics(this.config, endpoint)
    ]);
    return {
      endpoint: { host: endpoint.hostname, port: endpoint.port, protocol: endpoint.protocol },
      network,
      runtime,
      payloadPreflight: payloads,
      providerGeneration: { status: "not_performed", reason: "diagnostics_are_generation_free", costUsd: 0 },
      safety: { providerCalls: 0, evidenceRedraftCalls: 0, adapterDraftWrites: 0, httpEnrichmentCalls: 0, browserContexts: 0, queueJobs: 0, retries: 0 }
    };
  }
}

async function networkPhases(host: string, port: number, timeoutMs: number) {
  const dnsStarted = performance.now();
  try {
    const resolved = await lookup(host, { all: true, verbatim: true });
    const dns: Phase = { status: "ok", durationMs: elapsed(dnsStarted), detail: `ipv4=${resolved.filter((row) => row.family === 4).length},ipv6=${resolved.filter((row) => row.family === 6).length}` };
    const tcp = await connectPhase(host, port, timeoutMs); const tlsPhase = tcp.status === "ok" ? await tlsConnectPhase(host, port, timeoutMs) : { status: "error", durationMs: 0, category: "CONNECT_TIMEOUT" as const, detail: "skipped_after_tcp_failure" };
    return { dns, tcp, tls: tlsPhase };
  } catch (error) { return { dns: { status: "error", durationMs: elapsed(dnsStarted), category: timeoutCategory(error, "DNS_TIMEOUT"), detail: errorCode(error) }, tcp: { status: "error", durationMs: 0, category: "CONNECT_TIMEOUT", detail: "skipped_after_dns_failure" }, tls: { status: "error", durationMs: 0, category: "TLS_TIMEOUT", detail: "skipped_after_dns_failure" } }; }
}

function connectPhase(host: string, port: number, timeoutMs: number): Promise<Phase> { return new Promise((resolve) => { const started = performance.now(); const socket = net.connect({ host, port }); const finish = (result: Phase) => { socket.destroy(); resolve(result); }; socket.setTimeout(timeoutMs); socket.once("connect", () => finish({ status: "ok", durationMs: elapsed(started), family: socket.remoteFamily === "IPv6" ? "IPv6" : "IPv4" })); socket.once("timeout", () => finish({ status: "error", durationMs: elapsed(started), category: "CONNECT_TIMEOUT", detail: "socket_timeout" })); socket.once("error", (error) => finish({ status: "error", durationMs: elapsed(started), category: timeoutCategory(error, "CONNECT_TIMEOUT"), detail: errorCode(error) })); }); }
function tlsConnectPhase(host: string, port: number, timeoutMs: number): Promise<Phase> { return new Promise((resolve) => { const started = performance.now(); const socket = tls.connect({ host, port, servername: host, rejectUnauthorized: true }); const finish = (result: Phase) => { socket.destroy(); resolve(result); }; socket.setTimeout(timeoutMs); socket.once("secureConnect", () => finish({ status: "ok", durationMs: elapsed(started), family: socket.remoteFamily === "IPv6" ? "IPv6" : "IPv4", detail: socket.authorized ? "certificate_valid" : "certificate_rejected" })); socket.once("timeout", () => finish({ status: "error", durationMs: elapsed(started), category: "TLS_TIMEOUT", detail: "socket_timeout" })); socket.once("error", (error) => finish({ status: "error", durationMs: elapsed(started), category: timeoutCategory(error, "TLS_TIMEOUT"), detail: errorCode(error) })); }); }

async function runtimeDiagnostics(config: ConfigService, endpoint: { hostname: string }) {
  const interfaces = await Promise.all((await readdir("/sys/class/net").catch(() => [])).map(async (name) => ({ name, mtu: Number((await readFile(`/sys/class/net/${name}/mtu`, "utf8").catch(() => "0")).trim()) || undefined })));
  const proxy = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].map((name) => ({ name, present: Boolean(config.get<string>(name)?.trim()) }));
  const healthProbeTimeoutMs = positive(config.get<string>("AI_PROVIDER_TIMEOUT_MS"), 12_000);
  const draftProviderTimeoutMs = Math.min(positive(config.get<string>("AI_DRAFT_PROVIDER_TIMEOUT_MS"), healthProbeTimeoutMs), 60_000);
  return { node: process.version, networkNamespace: "api_container", endpointHost: endpoint.hostname, proxy, mtu: interfaces, healthProbeTimeoutMs, draftProviderTimeoutMs, cliTimeout: "none", reverseProxyTimeout: "not_in_outbound_path", processWatchdog: "not_configured" };
}

function endpointConfig(value: string) { const url = new URL(value); return { hostname: url.hostname, port: Number(url.port || (url.protocol === "https:" ? 443 : 80)), protocol: url.protocol }; }
function positive(value: string | undefined, fallback: number) { const parsed = Number(value); return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback; }
function elapsed(started: number) { return Math.round(performance.now() - started); }
function timeoutCategory(error: unknown, fallback: ProviderTimeoutPhase) { const code = errorCode(error); return /ETIMEDOUT|ETIMEOUT/i.test(code) ? fallback : "NETWORK_ERROR"; }
function errorCode(error: unknown) { const value = error && typeof error === "object" ? error as { code?: unknown; name?: unknown } : {}; return String(value.code ?? value.name ?? "unknown").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64); }
