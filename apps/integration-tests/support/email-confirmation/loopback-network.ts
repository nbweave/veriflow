import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";

/**
 * Loopback network pieces for the e-mail confirmation journey. Everything binds 127.0.0.1 on an ephemeral port and is
 * owned by the test. Nothing here records a path, query or body: counters hold authorities ("host:port") and
 * pathnames only, so no verification token can reach a log line through them.
 */

export type Closable = Readonly<{ port: number; close(): Promise<void> }>;

function listen(server: NetServer | HttpServer | TlsServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: NetServer | HttpServer | TlsServer, sockets: Set<Socket>): Promise<void> {
  for (const socket of sockets) socket.destroy();
  (server as HttpServer).closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

function track(server: NetServer | HttpServer | TlsServer, sockets: Set<Socket>, event: "connection" | "secureConnection" = "connection") {
  server.on(event, (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  });
}

/** A TLS terminator: accepts TLS with the given certificate and pipes the clear stream to 127.0.0.1:upstreamPort. */
export async function startTlsTerminator(input: Readonly<{ key: string; cert: string; upstreamPort: number }>): Promise<Closable & { connections(): number }> {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createTlsServer({ key: input.key, cert: input.cert, ALPNProtocols: ["http/1.1"] }, (tlsSocket) => {
    connections += 1;
    const upstream = netConnect(input.upstreamPort, "127.0.0.1");
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => tlsSocket.destroy());
    tlsSocket.on("error", () => upstream.destroy());
    tlsSocket.pipe(upstream).pipe(tlsSocket);
  });
  track(server, sockets, "secureConnection");
  track(server, sockets);
  server.on("tlsClientError", () => undefined);
  const port = await listen(server);
  return Object.freeze({ port, connections: () => connections, close: () => closeServer(server, sockets) });
}

export type ConnectProxy = Closable & Readonly<{
  /** Accepted CONNECT tunnels per authority. */
  tunnels(authority: string): number;
  /** Refused CONNECT authorities and plain-HTTP proxy requests ("http://host:port"), in arrival order. */
  refused(): ReadonlyArray<string>;
}>;

/**
 * A test-owned forward proxy. It tunnels CONNECT only for the exact authorities in `routes` (to the mapped loopback
 * port) and refuses, and counts, every other CONNECT and every plain-HTTP proxy request. It is a stand-in for the
 * production safe egress proxy's transport role only; it does not implement that proxy's IP policy.
 */
export async function startConnectProxy(routes: ReadonlyMap<string, number>): Promise<ConnectProxy> {
  const sockets = new Set<Socket>();
  const tunnels = new Map<string, number>();
  const refused: string[] = [];
  const server = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
    let authority = "invalid";
    try { const url = new URL(request.url ?? ""); authority = `${url.protocol}//${url.host}`; } catch { /* counted as invalid */ }
    refused.push(authority);
    response.writeHead(403, { connection: "close" }).end();
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    const authority = String(request.url ?? "").toLowerCase();
    const port = routes.get(authority);
    client.on("error", () => undefined);
    if (port === undefined) {
      refused.push(authority);
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    tunnels.set(authority, (tunnels.get(authority) ?? 0) + 1);
    const upstream = netConnect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => client.destroy());
  });
  track(server, sockets);
  const port = await listen(server);
  return Object.freeze({
    port,
    tunnels: (authority: string) => tunnels.get(authority.toLowerCase()) ?? 0,
    refused: () => [...refused],
    close: () => closeServer(server, sockets),
  });
}

export type CountingServer = Closable & Readonly<{ hits(): number; pathnames(): ReadonlyArray<string> }>;

/** A plain HTTP origin that answers every request with a small page and counts it (pathname only). It stands for a
 * server that must never be reached: a cross-origin or downgrade redirect target. */
export async function startCountingServer(): Promise<CountingServer> {
  const sockets = new Set<Socket>();
  const pathnames: string[] = [];
  const server = createHttpServer((request, response) => {
    try { pathnames.push(new URL(request.url ?? "/", "http://counting.invalid").pathname); } catch { pathnames.push("invalid"); }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>Other</title><p>Other origin.</p>");
  });
  track(server, sockets);
  const port = await listen(server);
  return Object.freeze({ port, hits: () => pathnames.length, pathnames: () => [...pathnames], close: () => closeServer(server, sockets) });
}

/** Counts requests that reach an existing node:http server, by pathname, without touching its handler. */
export function countRequests(server: HttpServer) {
  const pathnames: string[] = [];
  const methods: string[] = [];
  server.prependListener("request", (request: IncomingMessage) => {
    try { pathnames.push(new URL(request.url ?? "/", "http://fixture.invalid").pathname); } catch { pathnames.push("invalid"); }
    methods.push(String(request.method ?? ""));
  });
  return Object.freeze({
    count: (pathname: string, method?: string) => pathnames.filter((item, index) => item === pathname && (!method || methods[index] === method)).length,
    all: () => pathnames.map((pathname, index) => `${methods[index]} ${pathname}`),
    /** A position to slice from: requests received after mark() was taken. */
    mark: () => pathnames.length,
    since: (mark: number) => pathnames.slice(mark).map((pathname, index) => `${methods[mark + index]} ${pathname}`),
  });
}

export async function listenLoopback(server: HttpServer): Promise<number> { return listen(server); }
export async function closeHttpServer(server: HttpServer): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}
