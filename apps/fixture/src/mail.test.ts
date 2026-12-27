import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { deliverFixtureMail } from "./mail";

/**
 * This file exists because the reply parser has been wrong twice, in opposite directions, and both mistakes were
 * expensive in the same way: the caller records a delivery failure but the RUN dies minutes later as a mailbox
 * timeout, which points at the product's IMAP poller rather than at this file.
 *
 *   * first it flushed as soon as the buffer ended in a newline and required the last line to be final, so a
 *     multiline EHLO aborted the session whenever a read landed on a continuation line;
 *   * then the repair dropped the terminator check entirely, so a read boundary immediately after three digits
 *     made a bare "250" look like a complete reply -- the session advanced a step early and delivery RESOLVED
 *     having queued nothing.
 *
 * So the assertions here are on the COMMAND SEQUENCE the server observes, not on the promise alone. A
 * desynchronised client still resolves; it cannot still send the right commands in the right order.
 */
describe("fixture SMTP delivery", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    while (servers.length) await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  });

  /** Records every client command line, and lets the test script the server's replies byte by byte. */
  const start = (reply: (socket: Socket, line: string, seen: string[]) => void) => {
    const seen: string[] = [];
    return new Promise<{ port: number; seen: string[] }>((resolve) => {
      const server = createServer((socket) => {
        // deliverFixtureMail writes QUIT and destroys immediately, so the server's last write races a closed
        // peer. Without this the ECONNRESET is an unhandled exception in the worker rather than a test result.
        socket.on("error", () => undefined);
        socket.write("220 fixture ESMTP\r\n");
        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf8");
          for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
            const line = buffer.slice(0, index + 1);
            buffer = buffer.slice(index + 1);
            seen.push(line.replace(/\r?\n$/u, ""));
            reply(socket, line, seen);
          }
        });
      });
      servers.push(server);
      server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as { port: number }).port, seen }));
    });
  };

  const message = { from: "no-reply@fixture.test", to: "someone@mail.test", subject: "Confirm", body: "link" };
  // QUIT is deliberately not asserted: deliverFixtureMail writes it and destroys the socket in the same tick, so
  // whether the server sees it is a race. The message is already queued by then, so its arrival proves nothing
  // about delivery -- the envelope order and the terminating "." do.
  const commandsOf = (seen: string[]) => seen.filter((line) => /^(EHLO|MAIL FROM|RCPT TO|DATA)/iu.test(line)).map((line) => line.split(/[: ]/u)[0]!.toUpperCase());

  /**
   * The detector. Command ORDER is not enough: a client that is one reply ahead still sends EHLO, MAIL, RCPT,
   * DATA in that order -- it just pairs each reply with the wrong command. My first attempt at this file
   * asserted the order and therefore did not catch that defect at all.
   *
   * What does diverge is WHEN the body is written. A correct client sends it only after 354; a client running a
   * step early sends it on the previous reply. So 354 is delayed, and the server records whether the body
   * arrived before it granted permission.
   */
  const conversation = (writeEhlo: (socket: Socket) => void) => {
    let grantedData = false;
    return (socket: Socket, line: string, seen: string[]) => {
      if (/^EHLO/iu.test(line)) return writeEhlo(socket);
      if (/^MAIL FROM/iu.test(line)) return void socket.write("250 sender ok\r\n");
      if (/^RCPT TO/iu.test(line)) return void socket.write("250 recipient ok\r\n");
      if (/^DATA/iu.test(line)) { setTimeout(() => { grantedData = true; socket.write("354 go ahead\r\n"); }, 25); return; }
      if (/^QUIT/iu.test(line)) { socket.write("221 bye\r\n"); socket.end(); return; }
      if (!seen.includes("DATA")) return;
      if (!grantedData) seen.push("BODY_BEFORE_354");
      if (line.trim() === "." && grantedData) socket.write("250 queued\r\n");
    };
  };

  it("keeps the session in step when a multiline EHLO arrives in separate reads", async () => {
    const { port, seen } = await start(conversation((socket) => {
      socket.write("250-fixture greets you\r\n");
      setTimeout(() => socket.write("250-SIZE 10240000\r\n"), 5);
      setTimeout(() => socket.write("250 AUTH PLAIN LOGIN\r\n"), 10);
    }));

    await expect(deliverFixtureMail(message, { host: "127.0.0.1", port, timeoutMs: 4000 })).resolves.toBeUndefined();
    expect(commandsOf(seen)).toEqual(["EHLO", "MAIL", "RCPT", "DATA"]);
    expect(seen).toContain(".");
    // The assertion that actually distinguishes a synchronised client from one running a reply ahead.
    expect(seen).not.toContain("BODY_BEFORE_354");
  });

  it("sends nothing while a reply is still incomplete", async () => {
    // The boundary that made a bare "250" look complete. This does not depend on timer margins: a client that
    // has not been given a complete reply must send NOTHING, so anything arriving in the gap is proof of
    // desynchronisation on its own. A slow machine widens the gap, which makes the detection more reliable
    // rather than less -- the opposite of the 354 timer, which a stall could collapse.
    let ehloComplete = false;
    const { port, seen } = await start((socket, line, log) => {
      if (/^EHLO/iu.test(line)) {
        socket.write("250");
        setTimeout(() => { ehloComplete = true; socket.write("-SIZE 10240000\r\n250 AUTH PLAIN LOGIN\r\n"); }, 25);
        return;
      }
      if (!ehloComplete) log.push(`SENT_DURING_INCOMPLETE_REPLY:${line.trim().split(/[: ]/u)[0]}`);
      if (/^MAIL FROM/iu.test(line)) return void socket.write("250 sender ok\r\n");
      if (/^RCPT TO/iu.test(line)) return void socket.write("250 recipient ok\r\n");
      if (/^DATA/iu.test(line)) return void socket.write("354 go ahead\r\n");
      if (/^QUIT/iu.test(line)) { socket.write("221 bye\r\n"); socket.end(); return; }
      if (line.trim() === "." && log.includes("DATA")) socket.write("250 queued\r\n");
    });

    await expect(deliverFixtureMail(message, { host: "127.0.0.1", port, timeoutMs: 4000 })).resolves.toBeUndefined();
    expect(seen.filter((entry) => entry.startsWith("SENT_DURING_INCOMPLETE_REPLY"))).toEqual([]);
    expect(commandsOf(seen)).toEqual(["EHLO", "MAIL", "RCPT", "DATA"]);
    expect(seen).toContain(".");
  });

  it("reports a refusal rather than resolving", async () => {
    const { port } = await start((socket, line) => {
      if (/^EHLO/iu.test(line)) return void socket.write("250 fixture\r\n");
      if (/^MAIL FROM/iu.test(line)) return void socket.write("550 no thanks\r\n");
      socket.write("250 ok\r\n");
    });

    await expect(deliverFixtureMail(message, { host: "127.0.0.1", port, timeoutMs: 4000 }))
      .rejects.toThrow(/FIXTURE_MAIL_REJECTED/u);
  });

  it("stamps the message with a Date and a Message-ID header, as a real mailer does", async () => {
    // Without a Date header a mailbox reader has no message date, and the product's classifier treats an undated
    // message as stale; a site's mailer always sets both headers.
    const { port, seen } = await start(conversation((socket) => socket.write("250 fixture\r\n")));
    const before = Date.now();
    await expect(deliverFixtureMail(message, { host: "127.0.0.1", port, timeoutMs: 4000 })).resolves.toBeUndefined();
    const date = seen.find((line) => line.startsWith("Date: "));
    expect(date).toBeDefined();
    expect(Math.abs(Date.parse(date!.slice("Date: ".length)) - before)).toBeLessThan(5_000);
    expect(seen.find((line) => line.startsWith("Message-ID: "))).toMatch(/^Message-ID: <[a-z0-9]+@fixture\.test>$/u);
  });

  it("refuses a header-injecting address instead of writing extra envelope lines", async () => {
    const { port } = await start((socket) => socket.write("250 ok\r\n"));
    await expect(deliverFixtureMail({ ...message, to: "a@b.test\r\nRCPT TO:<victim@c.test>" }, { host: "127.0.0.1", port, timeoutMs: 4000 }))
      .rejects.toThrow("FIXTURE_MAIL_HEADER_INVALID");
  });
});
