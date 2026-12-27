import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";

/**
 * Minimal SMTP delivery for the fixture's own verification message.
 *
 * This is deliberately the smallest thing that can hand one message to a local test mail service: no queue, no
 * retries, no attachments, no authentication, no TLS. It exists so the isolated rehearsal can prove the
 * product's mailbox POLL actually consumes a message, and it is reachable only when the fixture is started with
 * email verification switched on. It is not a mail subsystem and must not grow into one.
 */
export interface FixtureMailMessage {
  from: string;
  to: string;
  subject: string;
  body: string;
}

export interface FixtureSmtpTarget {
  host: string;
  port: number;
  timeoutMs?: number;
}

const CRLF = "\r\n";

/**
 * A multiline SMTP reply marks continuations with `250-` and the final line with `250 `. TCP does not deliver on
 * reply boundaries either, so "the buffer ends in a newline" does not mean the reply is complete: EHLO in
 * particular answers with several lines. An earlier version took the last line of whatever had arrived and
 * required it to be final, which aborts a perfectly good session the moment a read splits mid-reply -- and the
 * caller swallows the error, so it would have surfaced as a mailbox timeout blamed on the product's poller.
 *
 * So: a reply is complete only once a line of the form `\d\d\d ` (space, not hyphen) has arrived, and that line
 * is the one that decides.
 */
function finalReplyLine(buffer: string): string | null {
  // slice(0, -1) drops the trailing fragment, which split always produces and which is by definition not yet
  // terminated. Without it a read boundary landing immediately after three digits makes a bare "250" look like a
  // complete reply: the session then advances a step early, every later reply drives the wrong command, the body
  // is written before 354 arrives, and deliverFixtureMail RESOLVES having queued nothing. That is worse than the
  // continuation-line bug this function was written to fix, because it passes silently instead of failing.
  // A legal bare-code reply is still accepted: "250\r\n" leaves "250" as a terminated line.
  for (const line of buffer.split(/\r?\n/u).slice(0, -1)) {
    if (/^\d{3}(?: |$)/u.test(line)) return line;
  }
  return null;
}

function accepted(line: string) {
  return /^[23]\d\d(?: |$)/u.test(line);
}

export async function deliverFixtureMail(message: FixtureMailMessage, target: FixtureSmtpTarget): Promise<void> {
  const timeoutMs = target.timeoutMs ?? 5_000;
  // A header injected through the address or subject would let a fixture user forge envelope lines. These
  // values are fixture-generated, but rejecting the character costs nothing and keeps that true.
  for (const value of [message.from, message.to, message.subject]) {
    if (/[\r\n]/u.test(value)) throw new Error("FIXTURE_MAIL_HEADER_INVALID");
  }

  await new Promise<void>((resolve, reject) => {
    const socket = createConnection({ host: target.host, port: target.port });
    let buffer = "";
    let settled = false;
    const steps = [
      `EHLO fixture.example.test${CRLF}`,
      `MAIL FROM:<${message.from}>${CRLF}`,
      `RCPT TO:<${message.to}>${CRLF}`,
      `DATA${CRLF}`,
      [
        `From: ${message.from}`,
        `To: ${message.to}`,
        `Subject: ${message.subject}`,
        // A mailbox reader dates a message by this header; without it the product treats the message as stale.
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${randomBytes(12).toString("hex")}@${message.from.split("@").pop()}>`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        // A bare dot on its own line would terminate DATA early; dot-stuffing is the protocol's answer.
        message.body.split(/\r?\n/u).map((line) => (line.startsWith(".") ? `.${line}` : line)).join(CRLF),
        ".",
        ""
      ].join(CRLF),
      `QUIT${CRLF}`
    ];
    let step = -1;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      error ? reject(error) : resolve();
    };

    socket.setTimeout(timeoutMs, () => finish(new Error("FIXTURE_MAIL_TIMEOUT")));
    socket.on("error", (error) => finish(error instanceof Error ? error : new Error("FIXTURE_MAIL_SOCKET")));
    socket.on("close", () => finish(step >= steps.length - 1 ? undefined : new Error("FIXTURE_MAIL_CLOSED_EARLY")));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const final = finalReplyLine(buffer);
      if (final === null) return;
      buffer = "";
      if (!accepted(final)) return finish(new Error(`FIXTURE_MAIL_REJECTED:${final.trim().slice(0, 40)}`));
      step += 1;
      if (step >= steps.length) return finish();
      socket.write(steps[step]!);
      if (step === steps.length - 1) finish();
    });
  });
}
