import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { syntheticLetters } from "./synthetic";
import type { Journey } from "./journey";

/**
 * Actors OUTSIDE the product for the J14 journey (security review r0 of wave 5, its user-content probe; LEAD DECISIONS
 * 14.3 item 1 and 14.4): another user of the same loopback site, and a forged mail to the run's reserved address. Both
 * stay on 127.0.0.1: plain HTTP to the journey's fixture port with `Host: <journey host>`, and one SMTP transaction to
 * the journey's own sink. Nothing is printed; failures carry fixed codes and status numbers only.
 */

/** Another user of the site publishes a profile: register, log in (the site allows login before verification), save
 * the bio and website, then read the public profile back. A separate user agent with its own cookie jar. */
export async function publishProfileAsAnotherUser(j: Pick<Journey, "host" | "fixturePort">, username: string, profile: Readonly<{ bio: string; website: string }>) {
  const jar = new Map<string, string>();
  const send = (method: "GET" | "POST", path: string, body?: URLSearchParams) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const payload = body ? body.toString() : "";
    const headers: Record<string, string> = { host: j.host, cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") };
    if (body) { headers["content-type"] = "application/x-www-form-urlencoded"; headers["content-length"] = String(Buffer.byteLength(payload)); }
    const outgoing = httpRequest({ host: "127.0.0.1", port: j.fixturePort, method, path, headers }, (response) => {
      for (const cookie of response.headers["set-cookie"] ?? []) {
        const [pair] = cookie.split(";");
        const at = pair!.indexOf("=");
        if (at <= 0) continue;
        const value = pair!.slice(at + 1);
        if (value) jar.set(pair!.slice(0, at), value); else jar.delete(pair!.slice(0, at));
      }
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text }));
    });
    outgoing.on("error", () => reject(new Error("TEST_SITE_ACTOR_REQUEST_FAILED")));
    outgoing.end(payload);
  });
  const csrf = (html: string) => {
    const value = /name="_csrf" value="([^"]+)"/u.exec(html)?.[1];
    if (!value) throw new Error("TEST_SITE_ACTOR_CSRF_MISSING");
    return value;
  };
  const expectStatus = (step: string, status: number, allowed: ReadonlyArray<number>) => {
    if (!allowed.includes(status)) throw new Error(`TEST_SITE_ACTOR_${step}_STATUS_${status}`);
  };
  const password = `Other-${syntheticLetters(6)}-9`; // secret-scan: allow=synthetic-actor-password
  const registerPage = await send("GET", "/register");
  const registered = await send("POST", "/register", new URLSearchParams({ _csrf: csrf(registerPage.text), username, email: `${username}@outside-user.test`, password, confirmPassword: password, terms: "on" }));
  expectStatus("REGISTER", registered.status, [302, 303]);
  const loginPage = await send("GET", "/login");
  const loggedIn = await send("POST", "/login", new URLSearchParams({ _csrf: csrf(loginPage.text), login: username, password }));
  expectStatus("LOGIN", loggedIn.status, [302, 303]);
  const profilePage = await send("GET", "/settings/profile");
  const saved = await send("POST", "/settings/profile", new URLSearchParams({ _csrf: csrf(profilePage.text), bio: profile.bio, website: profile.website }));
  expectStatus("PROFILE", saved.status, [302, 303]);
  const publicPage = await send("GET", `/u/${encodeURIComponent(username)}`);
  expectStatus("PUBLIC_PROFILE", publicPage.status, [200]);
}

/** One SMTP transaction to the journey's loopback sink: a mail the site never sent, to the run's reserved address. Each
 * command waits for the final line of the sink's previous reply. */
export async function deliverForgedMail(j: Pick<Journey, "sink" | "recipient">, mail: Readonly<{ from: string; subject: string; body: string }>) {
  const before = j.sink.messages().length;
  const message = [
    `From: Site <${mail.from}>`, `To: ${j.recipient}`, `Subject: ${mail.subject}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <forged-${syntheticLetters(10)}@outside-sender.test>`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "",
    ...mail.body.split("\n"),
  ].join("\r\n");
  const commands = ["EHLO outside-sender.test", `MAIL FROM:<${mail.from}>`, `RCPT TO:<${j.recipient}>`, "DATA", `${message}\r\n.`, "QUIT"];
  await new Promise<void>((resolve, reject) => {
    const socket = connect(j.sink.port, "127.0.0.1");
    let buffered = "";
    let next = 0;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      let at: number;
      while ((at = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, at).replace(/\r$/u, "");
        buffered = buffered.slice(at + 1);
        if (!/^\d{3} /u.test(line)) continue;
        if (!/^[23]/u.test(line)) { socket.destroy(); reject(new Error(`TEST_FORGED_MAIL_REFUSED_${line.slice(0, 3)}`)); return; }
        if (next < commands.length) socket.write(`${commands[next++]}\r\n`);
      }
    });
    socket.on("error", () => reject(new Error("TEST_FORGED_MAIL_CONNECTION_FAILED")));
    socket.on("close", () => resolve());
  });
  if (j.sink.messages().length !== before + 1) throw new Error("TEST_FORGED_MAIL_NOT_ACCEPTED");
}
