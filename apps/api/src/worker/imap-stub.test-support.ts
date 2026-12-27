import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";

/**
 * Test support only: a small scripted IMAP4rev1 server over TLS on 127.0.0.1, enough for the product's real
 * ImapFlow-based verification reader (findVerificationOnce) and its login confirmation. It is not an IMAP
 * implementation: every row of a test scripts what the server answers. Nothing here reaches a real host.
 *
 * TLS: a runtime CA and leaf certificates (IP SAN 127.0.0.1) are made with the local openssl binary in a mode-0700
 * temp directory that is removed before `stubTlsMaterial` returns. The product's reader passes no `ca`, so a test
 * trusts the runtime CA through `trustStubCa` (Node's default CA list plus this one CA, restored afterwards); TLS
 * verification itself stays on, which the wrong-CA row proves. No ignore flag, no SPKI pin.
 */
const run = promisify(execFile);

export type StubTlsMaterial = Readonly<{
  caPem: string;
  /** Signed by the trusted runtime CA, SAN IP:127.0.0.1. */
  trusted: Readonly<{ key: string; cert: string }>;
  /** Signed by another runtime CA nothing trusts, SAN IP:127.0.0.1. */
  wrongCa: Readonly<{ key: string; cert: string }>;
}>;

export async function stubTlsMaterial(): Promise<StubTlsMaterial> {
  const dir = await mkdtemp(join(tmpdir(), "imap-stub-tls-"));
  try {
    const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
    const ca = async (name: string) => {
      await run("openssl", ["req", "-x509", ...ec, "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.pem`), "-days", "1", "-subj", `/CN=${name}`,
        "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"], { timeout: 15_000 });
    };
    const leaf = async (name: string, issuer: string) => {
      await writeFile(join(dir, `${name}.ext`), "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n", { mode: 0o600 });
      await run("openssl", ["req", ...ec, "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.csr`), "-subj", "/CN=127.0.0.1"], { timeout: 15_000 });
      await run("openssl", ["x509", "-req", "-in", join(dir, `${name}.csr`), "-CA", join(dir, `${issuer}.pem`), "-CAkey", join(dir, `${issuer}.key`), "-CAcreateserial",
        "-out", join(dir, `${name}.pem`), "-days", "1", "-extfile", join(dir, `${name}.ext`)], { timeout: 15_000 });
      const [key, cert] = await Promise.all([readFile(join(dir, `${name}.key`), "utf8"), readFile(join(dir, `${name}.pem`), "utf8")]);
      return Object.freeze({ key, cert });
    };
    await ca("stub-ca");
    await ca("rogue-ca");
    const trusted = await leaf("trusted-leaf", "stub-ca");
    const wrongCa = await leaf("rogue-leaf", "rogue-ca");
    return Object.freeze({ caPem: await readFile(join(dir, "stub-ca.pem"), "utf8"), trusted, wrongCa });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Adds the runtime CA to Node's default CA list for this test process; the returned function restores it. */
export function trustStubCa(caPem: string): () => void {
  const previous = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...previous, caPem]);
  return () => tls.setDefaultCACertificates(previous);
}

export type ImapStubScript = {
  /** false: accept TLS and never greet (a hang before LOGIN). */
  greeting?: boolean;
  /** The one password the stub accepts. */
  password: string;
  /** LOGIN answers NO (with `loginResponseCode`) for the first `rejectLogins` attempts (Infinity: always). */
  rejectLogins?: number;
  /** LOGIN answers NO (with `loginResponseCode`) from this attempt on (1-based), after accepting the earlier ones. */
  rejectFromLogin?: number;
  /** Free text after the NO response code; the canary row puts a secret-like value here. */
  loginNoText?: string;
  /** The response code a rejected LOGIN carries (default AUTHENTICATIONFAILED); null: a plain NO with no code. */
  loginResponseCode?: string | null;
  /** Instead of answering LOGIN: "bye" sends an untagged BYE and closes; "close" closes the TLS socket silently. */
  loginDrop?: "bye" | "close";
  /** The first `hangLogins` LOGIN attempts get no answer at all (the socket stays open): a server that hangs at LOGIN. */
  hangLogins?: number;
  select?: "OK" | "NO";
  search?: "OK" | "NO" | "BAD";
  /** RFC 822 sources in INBOX, sequence numbers 1..n. */
  messages?: ReadonlyArray<string>;
};

export type ImapStub = Readonly<{
  port: number;
  /** Command names received, in order (no arguments: arguments can carry the synthetic password). */
  commands: () => string[];
  logins: () => number;
  close: () => Promise<void>;
}>;

export async function startImapStub(material: Readonly<{ key: string; cert: string }>, script: ImapStubScript): Promise<ImapStub> {
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  let logins = 0;
  const server = tls.createServer({ key: material.key, cert: material.cert }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    if (script.greeting === false) return;
    socket.write("* OK [CAPABILITY IMAP4rev1] stub ready\r\n");
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      let index: number;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        answer(socket, line);
      }
    });
  });
  server.on("tlsClientError", () => undefined);

  function answer(socket: Socket, line: string) {
    const match = /^(\S+) (?:(UID) )?([A-Za-z]+)(?: (.*))?$/u.exec(line);
    if (!match) return;
    const [, tag, uid, rawCommand, args = ""] = match;
    const command = rawCommand!.toUpperCase();
    commands.push(uid ? `UID ${command}` : command);
    const send = (text: string) => socket.write(text);
    switch (command) {
      case "CAPABILITY": return send(`* CAPABILITY IMAP4rev1\r\n${tag} OK done\r\n`);
      case "LOGIN": {
        logins += 1;
        if (script.loginDrop === "bye") { socket.end("* BYE Too many connections, try later\r\n"); return; }
        if (script.loginDrop === "close") { socket.end(); return; }
        if (logins <= (script.hangLogins ?? 0)) return;
        const code = script.loginResponseCode === undefined ? "[AUTHENTICATIONFAILED] " : script.loginResponseCode === null ? "" : `[${script.loginResponseCode}] `;
        const rejected = logins <= (script.rejectLogins ?? 0) || logins >= (script.rejectFromLogin ?? Infinity) || !args.includes(script.password);
        return send(rejected ? `${tag} NO ${code}${script.loginNoText ?? "Invalid credentials"}\r\n` : `${tag} OK [CAPABILITY IMAP4rev1] logged in\r\n`);
      }
      case "LIST": return send(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n${tag} OK done\r\n`);
      case "LSUB": return send(`* LSUB (\\HasNoChildren) "/" "INBOX"\r\n${tag} OK done\r\n`);
      case "SELECT": case "EXAMINE": {
        if (script.select === "NO") return send(`${tag} NO [NONEXISTENT] mailbox unavailable\r\n`);
        const count = script.messages?.length ?? 0;
        return send(`* ${count} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT ${count + 1}] ok\r\n* FLAGS (\\Seen)\r\n${tag} OK [READ-WRITE] done\r\n`);
      }
      case "SEARCH": {
        if (script.search === "NO" || script.search === "BAD") return send(`${tag} ${script.search} search refused\r\n`);
        const ids = (script.messages ?? []).map((_, position) => position + 1);
        return send(`* SEARCH${ids.length ? ` ${ids.join(" ")}` : ""}\r\n${tag} OK done\r\n`);
      }
      case "FETCH": {
        const sequence = Number(/^(\d+)/u.exec(args)?.[1]);
        const source = script.messages?.[sequence - 1];
        if (!source) return send(`${tag} OK done\r\n`);
        const bytes = Buffer.from(source, "utf8");
        socket.write(`* ${sequence} FETCH (UID ${sequence} BODY[] {${bytes.length}}\r\n`);
        socket.write(bytes);
        return send(`)\r\n${tag} OK done\r\n`);
      }
      case "LOGOUT": socket.write(`* BYE stub closing\r\n${tag} OK done\r\n`); socket.end(); return;
      default: return send(`${tag} OK done\r\n`);
    }
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.freeze({
    port: (server.address() as AddressInfo).port,
    commands: () => [...commands],
    logins: () => logins,
    close: () => closeServer(server, sockets),
  });
}

/** A port on 127.0.0.1 that was bound and released, so a connect to it is refused. */
export async function closedLoopbackPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function closeServer(server: Server, sockets: Set<Socket>) {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Runtime-random synthetic values for the non-disclosure rows. Never printed. */
export function canaries() {
  const hex = (bytes: number) => randomBytes(bytes).toString("hex");
  // The link token is mixed-case letters with single digits between them (the shape of an opaque token, so it carries
  // token evidence), never a run of digits: a random digit run inside a link is read by the product's legacy
  // classifier as a second (code) artifact, which would make a link row's outcome depend on the draw.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const token = [...randomBytes(30)].map((byte, index) => index % 3 === 1 ? String(byte % 10) : alphabet[byte % alphabet.length]).join("");
  return Object.freeze({
    password: `pw${hex(12)}`, // secret-scan: allow=synthetic-runtime-test-password
    localPart: `canary${hex(6)}`,
    linkToken: `vrf_${token}`,
    otp: String(100000 + (randomBytes(4).readUInt32BE(0) % 900000)),
    noText: `NOTE${hex(10)}`,
    secretRef: `secret-ref-${hex(10)}`,
  });
}

/** A synthetic RFC 822 message (CRLF line ends). */
export function rfc822(input: { from: string; to: string; subject: string; date: Date; messageId: string; body: string }) {
  return [
    `From: ${input.from}`, `To: ${input.to}`, `Subject: ${input.subject}`, `Date: ${input.date.toUTCString()}`, `Message-ID: ${input.messageId}`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", input.body, "",
  ].join("\r\n");
}
