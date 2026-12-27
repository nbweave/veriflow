import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import type { BrowserContextOptions } from "playwright";
import {
  isControlledPrivateFixtureResolution,
  isPublicAddress,
  type ControlledPrivateHosts,
  type HostResolver,
  type ResolvedAddress
} from "./browser-network-policy";
import { canonicalFixturePinDecision } from "./canonical-controlled-fixture";

const CONNECT_TIMEOUT_MS = 15_000;
type UpstreamProxy = NonNullable<BrowserContextOptions["proxy"]>;

export interface SafeEgressProxy {
  server: string;
  close(): Promise<void>;
}

export async function startSafeEgressProxy(
  upstream?: UpstreamProxy,
  resolveHost: HostResolver = resolveAll,
  controlledPrivateHosts: ControlledPrivateHosts = new Set(),
  pinnedFixture?: { hostname: string; ipv4: string }
): Promise<SafeEgressProxy> {
  if (upstream && controlledPrivateHosts.size) {
    throw new Error("Controlled private browser fixtures cannot be used through an upstream proxy");
  }
  const sockets = new Set<Socket>();
  const trackSocket = <T extends Socket>(socket: T) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const server = createServer((request, response) => {
    void forwardHttp(request, response, upstream, resolveHost, trackSocket).catch(() => failHttp(response, 502));
  });
  server.on("connect", (request, client, head) => {
    void forwardConnect(request, client, head, upstream, resolveHost, controlledPrivateHosts, trackSocket, pinnedFixture).catch(() => failConnect(client, 502));
  });
  server.on("connection", trackSocket);
  // Plain ws:// upgrades are denied. Secure wss:// traffic uses CONNECT and is
  // pinned by forwardConnect; no browser traffic can bypass this proxy.
  server.on("upgrade", (_request, socket) => socket.destroy());
  server.on("clientError", (_error, socket) => failConnect(socket, 400));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Safe egress proxy did not bind a TCP port");
  let closing: Promise<void> | null = null;
  return {
    server: `http://127.0.0.1:${address.port}`,
    close: () => {
      if (!closing) {
        closing = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections?.();
      }
      return closing;
    }
  };
}

async function forwardConnect(
  request: IncomingMessage,
  client: Duplex,
  head: Buffer,
  upstream: UpstreamProxy | undefined,
  resolveHost: HostResolver,
  controlledPrivateHosts: ControlledPrivateHosts,
  trackSocket: <T extends Socket>(socket: T) => T,
  pinnedFixture?: { hostname: string; ipv4: string }
) {
  const authority = parseSafeConnectAuthority(request.url ?? "");
  const target = await resolvePublic(authority.hostname, resolveHost, controlledPrivateHosts, pinnedFixture);
  const controller = new AbortController();
  const onClientClose = () => controller.abort();
  client.once("close", onClientClose);
  const remote = upstream
    ? await connectThroughUpstream(upstream, target.address, authority.port, resolveHost, trackSocket, controller.signal)
    : await connectSocket(target.address, authority.port, trackSocket, controller.signal);
  client.off("close", onClientClose);
  if (client.destroyed) {
    remote.destroy();
    return;
  }
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length) remote.write(head);
  client.pipe(remote);
  remote.pipe(client);
  bindSocketLifetime(client, remote);
}

async function forwardHttp(
  incoming: IncomingMessage,
  response: ServerResponse,
  upstream: UpstreamProxy | undefined,
  resolveHost: HostResolver,
  trackSocket: <T extends Socket>(socket: T) => T
) {
  const url = new URL(incoming.url ?? "");
  if (url.protocol !== "http:" || url.port && url.port !== "80") throw new Error("Unsafe plain HTTP proxy target");
  // Controlled private fixtures are HTTPS-only. Plain HTTP always keeps the
  // production public-destination policy, even for an allowlisted .test host.
  const target = await resolvePublic(url.hostname, resolveHost);
  const upstreamUrl = upstream ? normalizeProxyUrl(upstream.server) : null;
  if (upstreamUrl?.protocol === "https:") throw new Error("HTTPS upstream proxy is not supported for plain HTTP browser traffic");
  const upstreamTarget = upstreamUrl ? await resolveSafeUpstreamProxyTarget(upstreamUrl.toString(), resolveHost) : null;
  const headers = { ...incoming.headers, host: url.host } as Record<string, string | string[] | undefined>;
  if (upstream && upstreamUrl?.protocol === "http:") headers["proxy-authorization"] = proxyAuthorization(upstream);
  else delete headers["proxy-authorization"];
  const socks = upstream && upstreamUrl && ["socks4:", "socks5:"].includes(upstreamUrl.protocol)
    ? await connectThroughUpstream(upstream, target.address, 80, resolveHost, trackSocket, new AbortController().signal)
    : null;
  const outgoing = httpRequest({
    host: upstreamTarget?.address ?? target.address,
    port: socks ? 80 : Number(upstreamUrl?.port || (upstreamUrl ? 80 : 80)),
    method: incoming.method,
    path: upstreamUrl?.protocol === "http:" ? pinnedAbsoluteUrl(url, target.address) : `${url.pathname}${url.search}`,
    headers,
    timeout: CONNECT_TIMEOUT_MS,
    ...(socks ? { createConnection: () => socks } : {})
  }, (remoteResponse) => {
    response.writeHead(remoteResponse.statusCode ?? 502, remoteResponse.statusMessage, remoteResponse.headers);
    remoteResponse.pipe(response);
  });
  outgoing.on("timeout", () => outgoing.destroy(new Error("Safe egress HTTP timeout")));
  outgoing.on("error", () => failHttp(response, 502));
  outgoing.on("socket", trackSocket);
  incoming.pipe(outgoing);
}

async function connectThroughUpstream(
  upstream: UpstreamProxy,
  targetIp: string,
  targetPort: number,
  resolveHost: HostResolver,
  trackSocket: <T extends Socket>(socket: T) => T,
  signal: AbortSignal
) {
  const url = normalizeProxyUrl(upstream.server);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : ["socks4:", "socks5:"].includes(url.protocol) ? 1080 : 80));
  const proxyTarget = await resolveSafeUpstreamProxyTarget(url.toString(), resolveHost);
  if (url.protocol === "socks4:" || url.protocol === "socks5:") {
    const socket = await connectSocket(proxyTarget.address, port, trackSocket, signal);
    try {
      await negotiatePinnedSocksConnection(socket, url.protocol === "socks4:" ? "socks4" : "socks5", targetIp, targetPort, upstream, signal);
      return socket;
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
  const socket = url.protocol === "https:"
    ? await connectTlsSocket(proxyTarget.address, port, url.hostname, trackSocket, signal)
    : await connectSocket(proxyTarget.address, port, trackSocket, signal);
  const authorization = proxyAuthorization(upstream);
  socket.write([
    `CONNECT ${formatAuthority(targetIp, targetPort)} HTTP/1.1`,
    `Host: ${formatAuthority(targetIp, targetPort)}`,
    ...(authorization ? [`Proxy-Authorization: ${authorization}`] : []),
    "Connection: keep-alive",
    "",
    ""
  ].join("\r\n"));
  const response = await readProxyConnectResponse(socket, signal);
  if (!/^HTTP\/1\.[01] 2\d\d\b/.test(response)) {
    socket.destroy();
    throw new Error("Upstream proxy rejected pinned CONNECT");
  }
  return socket;
}

async function resolvePublic(
  hostnameValue: string,
  resolveHost: HostResolver,
  controlledPrivateHosts: ControlledPrivateHosts = new Set(),
  pinnedFixture?: { hostname: string; ipv4: string }
): Promise<ResolvedAddress> {
  const hostname = hostnameValue.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const addresses = await resolveHost(hostname).catch(() => []);
  const pinDecision = canonicalFixturePinDecision(hostname, addresses, pinnedFixture);
  if (pinDecision === "pin") return { address: pinnedFixture!.ipv4, family: 4 };
  const controlledFixture = pinDecision === "unrelated"
    && isControlledPrivateFixtureResolution(hostname, addresses, controlledPrivateHosts);
  if (pinDecision === "deny" || !addresses.length || (!controlledFixture && !addresses.every((entry) => isPublicAddress(entry.address)))) {
    throw new Error("Safe egress rejected a non-public or unresolved destination");
  }
  return addresses[0]!;
}

export function parseSafeConnectAuthority(value: string) {
  const authority = parseAuthority(value, 443);
  if (authority.port !== 443) throw new Error("Safe browser proxy only permits HTTPS CONNECT on port 443");
  return authority;
}

export function resolveSafeProxyTarget(
  hostname: string,
  resolveHost: HostResolver,
  controlledPrivateHosts: ControlledPrivateHosts = new Set(),
  pinnedFixture?: { hostname: string; ipv4: string }
) {
  return resolvePublic(hostname, resolveHost, controlledPrivateHosts, pinnedFixture);
}

export function resolveSafeUpstreamProxyTarget(server: string, resolveHost: HostResolver) {
  return resolvePublic(normalizeProxyUrl(server).hostname, resolveHost);
}

async function resolveAll(hostname: string): Promise<ResolvedAddress[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

function parseAuthority(value: string, fallbackPort: number) {
  const url = new URL(`http://${value}`);
  return { hostname: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || fallbackPort) };
}

function normalizeProxyUrl(value: string) {
  const url = new URL(value.includes("://") ? value : `http://${value}`);
  if (!["http:", "https:", "socks4:", "socks5:"].includes(url.protocol)) throw new Error("Unsupported upstream proxy protocol");
  return url;
}

export function encodePinnedSocksConnectRequest(
  protocol: "socks4" | "socks5",
  targetIp: string,
  targetPort: number,
  username = ""
) {
  if (!Number.isSafeInteger(targetPort) || targetPort < 1 || targetPort > 65_535) throw new Error("SOCKS target port is invalid");
  const port = Buffer.from([targetPort >> 8, targetPort & 0xff]);
  const family = isIP(targetIp);
  if (!family) throw new Error("SOCKS target must be an already pinned IP address");
  if (protocol === "socks4") {
    if (family !== 4) throw new Error("SOCKS4 only supports a pinned IPv4 target");
    const user = boundedSocksCredential(username, "username", 255);
    return Buffer.concat([Buffer.from([4, 1]), port, ipBytes(targetIp), user, Buffer.from([0])]);
  }
  return Buffer.concat([Buffer.from([5, 1, 0, family === 4 ? 1 : 4]), ipBytes(targetIp), port]);
}

export async function negotiatePinnedSocksConnection(
  socket: Socket,
  protocol: "socks4" | "socks5",
  targetIp: string,
  targetPort: number,
  upstream: Pick<UpstreamProxy, "username" | "password"> = {},
  signal: AbortSignal = new AbortController().signal
) {
  const reader = new SocketReader(socket, signal);
  if (protocol === "socks4") {
    if (upstream.password && !upstream.username) throw new Error("SOCKS4 password cannot be represented without a username");
    socket.write(encodePinnedSocksConnectRequest("socks4", targetIp, targetPort, upstream.username ?? ""));
    const reply = await reader.read(8);
    if (reply[0] !== 0 || reply[1] !== 0x5a) throw new Error("SOCKS4 upstream rejected pinned CONNECT");
    return;
  }

  const hasCredentials = Boolean(upstream.username || upstream.password);
  socket.write(Buffer.from(hasCredentials ? [5, 2, 0, 2] : [5, 1, 0]));
  const selection = await reader.read(2);
  if (selection[0] !== 5 || selection[1] === 0xff) throw new Error("SOCKS5 upstream has no acceptable authentication method");
  if (selection[1] === 2) {
    if (!hasCredentials) throw new Error("SOCKS5 upstream requires unavailable credentials");
    const username = boundedSocksCredential(upstream.username ?? "", "username", 255);
    const password = boundedSocksCredential(upstream.password ?? "", "password", 255);
    socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([password.length]), password]));
    const auth = await reader.read(2);
    if (auth[0] !== 1 || auth[1] !== 0) throw new Error("SOCKS5 upstream rejected authentication");
  } else if (selection[1] !== 0) {
    throw new Error("SOCKS5 upstream selected an unsupported authentication method");
  }
  socket.write(encodePinnedSocksConnectRequest("socks5", targetIp, targetPort));
  const header = await reader.read(4);
  if (header[0] !== 5 || header[1] !== 0 || header[2] !== 0) throw new Error("SOCKS5 upstream rejected pinned CONNECT");
  if (header[3] === 1) await reader.read(4 + 2);
  else if (header[3] === 4) await reader.read(16 + 2);
  else if (header[3] === 3) {
    const length = (await reader.read(1))[0]!;
    await reader.read(length + 2);
  } else throw new Error("SOCKS5 upstream returned an invalid address type");
}

class SocketReader {
  private buffered = Buffer.alloc(0);

  constructor(private readonly socket: Socket, private readonly signal: AbortSignal) {}

  read(size: number): Promise<Buffer> {
    if (this.buffered.length >= size) return Promise.resolve(this.take(size));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("SOCKS upstream response timeout")), CONNECT_TIMEOUT_MS);
      const onData = (chunk: Buffer) => {
        this.buffered = Buffer.concat([this.buffered, chunk]);
        if (this.buffered.length > 16_384) finish(new Error("SOCKS upstream response too large"));
        else if (this.buffered.length >= size) finish();
      };
      const onError = (error: Error) => finish(error);
      const onClose = () => finish(new Error("SOCKS upstream closed during handshake"));
      const onAbort = () => finish(new Error("SOCKS upstream handshake aborted"));
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.socket.off("data", onData);
        this.socket.off("error", onError);
        this.socket.off("close", onClose);
        this.signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else {
          this.socket.pause();
          resolve(this.take(size));
        }
      };
      this.socket.on("data", onData);
      this.socket.once("error", onError);
      this.socket.once("close", onClose);
      this.signal.addEventListener("abort", onAbort, { once: true });
      if (this.signal.aborted) onAbort();
      else this.socket.resume();
    });
  }

  private take(size: number) {
    const value = this.buffered.subarray(0, size);
    this.buffered = this.buffered.subarray(size);
    return value;
  }
}

function boundedSocksCredential(input: string, name: string, max: number) {
  const value = Buffer.from(input, "utf8");
  if (value.length > max || value.includes(0)) throw new Error(`SOCKS ${name} is invalid`);
  return value;
}

function ipBytes(input: string): Buffer {
  if (isIP(input) === 4) return Buffer.from(input.split(".").map(Number));
  if (isIP(input) !== 6) throw new Error("SOCKS target must be an already pinned IP address");
  const normalized = input.toLowerCase();
  const halves = normalized.split("::");
  if (halves.length > 2) throw new Error("SOCKS target IPv6 address is invalid");
  const parseGroups = (part: string): number[] => part ? part.split(":").flatMap((group) => {
    if (group.includes(".")) {
      const bytes = group.split(".").map(Number);
      return [(bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!];
    }
    return [Number.parseInt(group, 16)];
  }) : [];
  const head = parseGroups(halves[0]!);
  const tail = parseGroups(halves[1] ?? "");
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || halves.length === 1 && missing !== 0) throw new Error("SOCKS target IPv6 address is invalid");
  const groups = [...head, ...Array.from({ length: missing }, () => 0), ...tail];
  const bytes = Buffer.alloc(16);
  groups.forEach((group, index) => bytes.writeUInt16BE(group, index * 2));
  return bytes;
}

function proxyAuthorization(proxy: UpstreamProxy) {
  if (!proxy.username && !proxy.password) return "";
  return `Basic ${Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")}`;
}

function pinnedAbsoluteUrl(url: URL, address: string) {
  const host = address.includes(":") ? `[${address}]` : address;
  return `http://${host}${url.pathname}${url.search}`;
}

function formatAuthority(host: string, port: number) {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function connectSocket(
  host: string,
  port: number,
  trackSocket: <T extends Socket>(socket: T) => T,
  signal?: AbortSignal
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Safe egress connection aborted"));
    const socket = trackSocket(netConnect({ host, port }));
    const timer = setTimeout(() => socket.destroy(new Error("Safe egress connection timeout")), CONNECT_TIMEOUT_MS);
    const onAbort = () => socket.destroy(new Error("Safe egress connection aborted"));
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => { cleanup(); resolve(socket); });
    socket.once("error", (error) => { cleanup(); reject(error); });
  });
}

function connectTlsSocket(
  host: string,
  port: number,
  servername: string,
  trackSocket: <T extends Socket>(socket: T) => T,
  signal?: AbortSignal
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Safe egress TLS aborted"));
    const socket = trackSocket(tlsConnect({ host, port, servername }));
    const timer = setTimeout(() => socket.destroy(new Error("Safe egress TLS timeout")), CONNECT_TIMEOUT_MS);
    const onAbort = () => socket.destroy(new Error("Safe egress TLS aborted"));
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("secureConnect", () => { cleanup(); resolve(socket); });
    socket.once("error", (error) => { cleanup(); reject(error); });
  });
}

function readProxyConnectResponse(socket: Socket, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("Upstream proxy response aborted"));
    let value = "";
    const timer = setTimeout(() => finish(new Error("Upstream proxy response timeout")), CONNECT_TIMEOUT_MS);
    const onData = (chunk: Buffer) => {
      value += chunk.toString("latin1");
      if (value.length > 16_384) return finish(new Error("Upstream proxy response too large"));
      if (value.includes("\r\n\r\n")) finish();
    };
    const onError = (error: Error) => finish(error);
    const onAbort = () => finish(new Error("Upstream proxy response aborted"));
    const finish = (error?: Error) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error); else resolve(value);
    };
    socket.on("data", onData);
    socket.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function bindSocketLifetime(left: Duplex, right: Duplex) {
  left.once("error", () => right.destroy());
  right.once("error", () => left.destroy());
  left.once("close", () => right.destroy());
  right.once("close", () => left.destroy());
}

function failConnect(socket: Duplex, status: number) {
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Safe Egress Rejected\r\nConnection: close\r\n\r\n`);
}

function failHttp(response: ServerResponse, status: number) {
  if (!response.headersSent) response.writeHead(status, { connection: "close" });
  if (!response.writableEnded) response.end("Safe egress rejected request");
}
