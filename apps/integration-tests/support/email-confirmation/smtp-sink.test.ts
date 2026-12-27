import { afterEach, describe, expect, it } from "vitest";
import { deliverFixtureMail } from "../../../fixture/src/mail";
import { startSmtpSink, type SmtpSink } from "./smtp-sink";

describe("loopback SMTP sink for the e-mail confirmation journey", () => {
  const sinks: SmtpSink[] = [];
  afterEach(async () => { while (sinks.length) await sinks.pop()!.close(); });

  it("accepts the fixture's real SMTP conversation and keeps the message bytes, envelope and dot-unstuffing intact", async () => {
    const sink = await startSmtpSink();
    sinks.push(sink);
    const body = "Confirm your address:\n\nhttps://site-sink.test/verify?token=synthetic-token\n.leading dot line\nThis link expires shortly.";
    await deliverFixtureMail({ from: "no-reply@site-sink.test", to: "Member@Mailbox-Sink.test", subject: "Confirm your fixture account", body }, { host: "127.0.0.1", port: sink.port, timeoutMs: 4_000 });
    await expect.poll(() => sink.messages().length).toBe(1);
    const [message] = sink.messages();
    expect(message!.mailFrom).toBe("no-reply@site-sink.test");
    expect(message!.rcptTo).toEqual(["member@mailbox-sink.test"]);
    const raw = message!.raw.toString("utf8");
    expect(raw).toMatch(/^From: no-reply@site-sink\.test\r\nTo: Member@Mailbox-Sink\.test\r\nSubject: Confirm your fixture account\r\nDate: /u);
    expect(raw).toContain("\r\n.leading dot line\r\n");
    expect(raw).toContain("https://site-sink.test/verify?token=synthetic-token");
  });

  it("keeps separate messages apart", async () => {
    const sink = await startSmtpSink();
    sinks.push(sink);
    for (const to of ["one@mailbox-sink.test", "two@mailbox-sink.test"]) {
      await deliverFixtureMail({ from: "no-reply@site-sink.test", to, subject: "Confirm", body: `for ${to}` }, { host: "127.0.0.1", port: sink.port, timeoutMs: 4_000 });
    }
    await expect.poll(() => sink.messages().length).toBe(2);
    expect(sink.messages().map((message) => message.rcptTo[0])).toEqual(["one@mailbox-sink.test", "two@mailbox-sink.test"]);
  });
});
