import { createServer, type AddressInfo, type Socket } from "node:net";

export type SinkMessage = Readonly<{ mailFrom: string; rcptTo: ReadonlyArray<string>; raw: Buffer; receivedAt: Date }>;

export type SmtpSink = Readonly<{
  port: number;
  /** Every message accepted so far, raw RFC 822 bytes exactly as the client sent them (dot-unstuffed). */
  messages(): ReadonlyArray<SinkMessage>;
  close(): Promise<void>;
}>;

/**
 * A loopback SMTP sink on node:net: EHLO/HELO, MAIL, RCPT, DATA, RSET, NOOP, QUIT, no TLS and no AUTH. It stores the
 * raw message bytes in memory and never prints them. It stands in for a mail server only as the fixture's
 * deliverFixtureMail target; the API reads these bytes through the test ImapActivationBackend.
 */
export async function startSmtpSink(): Promise<SmtpSink> {
  const messages: SinkMessage[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    let inData = false;
    let dataLines: Buffer[] = [];
    let mailFrom = "";
    let rcptTo: string[] = [];
    const reply = (line: string) => { if (!socket.destroyed) socket.write(`${line}\r\n`); };
    reply("220 sink.test ESMTP test sink");
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      let index: number;
      while ((index = buffer.indexOf(0x0a)) >= 0) {
        const lineBytes = buffer.subarray(0, index);
        buffer = buffer.subarray(index + 1);
        const line = lineBytes.toString("latin1").replace(/\r$/u, "");
        if (inData) {
          if (line === ".") {
            inData = false;
            messages.push(Object.freeze({ mailFrom, rcptTo: Object.freeze([...rcptTo]), raw: Buffer.from(dataLines.map((part) => part.toString("latin1")).join("\r\n"), "latin1"), receivedAt: new Date() }));
            dataLines = []; mailFrom = ""; rcptTo = [];
            reply("250 2.0.0 queued");
            continue;
          }
          const raw = Buffer.from(line, "latin1");
          dataLines.push(line.startsWith("..") ? raw.subarray(1) : raw);
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO") { reply("250-sink.test"); reply("250 8BITMIME"); }
        else if (verb === "HELO") reply("250 sink.test");
        else if (verb === "MAIL") { mailFrom = addressOf(line); reply("250 2.1.0 ok"); }
        else if (verb === "RCPT") { rcptTo.push(addressOf(line)); reply("250 2.1.5 ok"); }
        else if (verb === "DATA") { inData = true; dataLines = []; reply("354 end with <CRLF>.<CRLF>"); }
        else if (verb === "RSET") { mailFrom = ""; rcptTo = []; reply("250 2.0.0 ok"); }
        else if (verb === "NOOP") reply("250 2.0.0 ok");
        else if (verb === "QUIT") { reply("221 2.0.0 bye"); socket.end(); }
        else reply("502 5.5.2 command not implemented");
      }
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
  return Object.freeze({
    port,
    messages: () => [...messages],
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
}

function addressOf(line: string) {
  return (line.match(/<([^>]*)>/u)?.[1] ?? "").trim().toLowerCase();
}
