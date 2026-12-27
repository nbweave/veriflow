// SYNTHETIC mail server for the VeriFlow EMAIL_REQUIRED link harness. Not a product component.
//
// One process, Node built-ins only (node:net, node:tls, node:crypto, node:fs):
//   - SMTP (plaintext, meant for an internal network or loopback only): receives the fixture's verification mail.
//   - IMAPS (implicit TLS): serves those messages to the product's real IMAP reader (imapflow), with a leaf certificate
//     issued at runtime by a per-run synthetic CA (see pki.mjs).
//   - A metadata-only oracle (counts, never bodies, links, tokens, addresses or passwords).
//
// It implements only what the product's readers need (see README.md for the exact command list) and answers anything
// else with BAD/502. Every input is bounded: line length, literal size, message size, messages per mailbox, recipients,
// connections, commands per session, idle time and session lifetime.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ORACLE_SCHEMA = "veriflow-synthetic-mail-oracle/v1";
// Delivery scenarios (W1c negative controls). Each one alters ONLY the first accepted message and is counted in the
// oracle (scenarioApplied / scenarioMisses), so a run can prove its scenario really happened:
//   normal             store as received;
//   drop               accept at SMTP, store nothing;
//   wrong-recipient    store in the envelope recipient's mailbox, but with the To: header naming ANOTHER synthetic
//                      address (mail for someone else sitting in the polled mailbox);
//   backdate           store with the Date: header moved BACKDATE_MS before receipt (INTERNALDATE stays the receipt
//                      time, so IMAP SEARCH SINCE still returns it): mail that predates the registration submit;
//   duplicate-distinct store the message and a second copy whose verify link carries a different token that differs
//                      only in its digits (forgeDuplicateToken; deterministic) and a new Message-ID: two distinct
//                      same-site candidates whenever the original link is one.
export const SCENARIOS = Object.freeze(["normal", "drop", "wrong-recipient", "backdate", "duplicate-distinct"]);
export const BACKDATE_MS = 2 * 60 * 60 * 1000;
const CAPABILITY = "IMAP4rev1 AUTH=PLAIN";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DEFAULT_LIMITS = Object.freeze({
  maxConnections: 32,
  smtpLineBytes: 4096,
  smtpMessageBytes: 512 * 1024,
  smtpRecipients: 8,
  imapLineBytes: 8192,
  imapLiteralBytes: 64 * 1024,
  imapCommandsPerSession: 2000,
  authFailuresPerSession: 3,
  messagesPerMailbox: 200,
  idleTimeoutMs: 60_000,
  sessionMaxMs: 10 * 60_000,
});

/** sha256 hex of a lower-cased identity: the only form in which an address or user name appears in the oracle. */
export function oracleKey(value) {
  return createHash("sha256").update(String(value).trim().toLowerCase(), "utf8").digest("hex");
}

/**
 * Reads the synthetic users file. Refuses a file readable by group or others: it holds runtime-generated synthetic
 * mailbox passwords. Shape: { "mailboxes": [ { "address": "a@b.test", "username"?: "...", "password": "...",
 * "aliases"?: ["c@b.test"] } ] }. Passwords are hashed at load; the plaintext is not kept.
 */
export function loadUsersFile(path) {
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0) throw new Error(`MAIL_USERS_FILE_MODE: ${basename(path)} must not be group/other accessible`);
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return parsed?.mailboxes;
}

function normalizeMailboxes(input) {
  if (!Array.isArray(input) || input.length === 0 || input.length > 64) throw new Error("MAIL_USERS_INVALID: 1..64 mailboxes required");
  const byAddress = new Map();
  const byUsername = new Map();
  const list = [];
  for (const entry of input) {
    const address = String(entry?.address ?? "").trim().toLowerCase();
    const username = String(entry?.username ?? address).trim().toLowerCase();
    const password = entry?.password;
    if (!/^[^\s@<>()",;]{1,64}@[a-z0-9.-]{1,190}$/u.test(address)) throw new Error("MAIL_USERS_INVALID: address");
    if (typeof password !== "string" || password.length < 12 || password.length > 256) throw new Error("MAIL_USERS_INVALID: password must be 12..256 characters");
    const mailbox = {
      address,
      username,
      passwordDigest: createHash("sha256").update(password, "utf8").digest(),
      uidValidity: 1 + Math.floor(Date.now() / 1000) % 1_000_000,
      uidNext: 1,
      messages: [],
    };
    for (const name of [address, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].map((value) => String(value).trim().toLowerCase())) {
      if (!/^[^\s@<>()",;]{1,64}@[a-z0-9.-]{1,190}$/u.test(name) || byAddress.has(name)) throw new Error("MAIL_USERS_INVALID: duplicate or invalid alias");
      byAddress.set(name, mailbox);
    }
    if (byUsername.has(username)) throw new Error("MAIL_USERS_INVALID: duplicate username");
    byUsername.set(username, mailbox);
    list.push(mailbox);
  }
  return { byAddress, byUsername, list };
}

function emptyOracle(scenario) {
  return {
    schema: ORACLE_SCHEMA,
    synthetic: true,
    scenario,
    startedAt: new Date().toISOString(),
    updatedAt: null,
    connectionsRefused: 0,
    scenarioApplied: 0,
    scenarioMisses: 0,
    smtp: { connections: 0, messagesAccepted: 0, messagesDropped: 0, recipientsRejected: 0, sizeRejected: 0, mailboxFull: 0, protocolErrors: 0, lineTooLong: 0, deliveriesPerRecipient: {} },
    imap: { connections: 0, tlsFailures: 0, protocolErrors: 0, lineTooLong: 0, literalTooLarge: 0, loginsFailedUnknownUser: 0, perUser: {} },
    mailboxes: {},
  };
}

function imapUserCounts(oracle, username) {
  const key = oracleKey(username);
  oracle.imap.perUser[key] ??= { sessions: 0, loginOk: 0, loginFailed: 0, list: 0, selects: 0, searches: 0, fetchCommands: 0, messagesFetched: 0, logouts: 0 };
  return oracle.imap.perUser[key];
}

/**
 * Starts the synthetic SMTP and IMAPS listeners. `tls` is { key, cert } as PEM strings. `mailboxes` is the parsed users
 * array (see loadUsersFile). Returns the bound ports, an `oracle()` snapshot and `close()`.
 */
export async function startSyntheticMailServer(options) {
  const scenario = options.scenario ?? "normal";
  if (!SCENARIOS.includes(scenario)) throw new Error(`MAIL_SCENARIO must be one of ${SCENARIOS.join(", ")}`);
  if (!options.tls?.key || !options.tls?.cert) throw new Error("MAIL_TLS_REQUIRED: implicit-TLS IMAP needs a key and certificate");
  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
  const host = options.host ?? "127.0.0.1";
  const accounts = normalizeMailboxes(options.mailboxes);
  const oracle = emptyOracle(scenario);
  for (const mailbox of accounts.list) oracle.mailboxes[oracleKey(mailbox.address)] = { messages: 0 };
  const sockets = new Set();
  let oracleTimer = null;
  const oracleFile = options.oracleFile ?? null;

  const writeOracle = () => {
    oracleTimer = null;
    if (!oracleFile) return;
    oracle.updatedAt = new Date().toISOString();
    const temporary = join(dirname(oracleFile), `.${basename(oracleFile)}.${process.pid}.tmp`);
    writeFileSync(temporary, `${JSON.stringify(oracle, null, 2)}\n`, { mode: 0o644 });
    renameSync(temporary, oracleFile);
  };
  const touch = () => {
    if (oracleFile && !oracleTimer) oracleTimer = setTimeout(writeOracle, 25);
  };
  writeOracle();

  const admit = (socket) => {
    if (sockets.size >= limits.maxConnections) {
      oracle.connectionsRefused += 1;
      touch();
      socket.destroy();
      return false;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.setTimeout(limits.idleTimeoutMs, () => socket.destroy());
    const lifetime = setTimeout(() => socket.destroy(), limits.sessionMaxMs);
    lifetime.unref();
    socket.on("close", () => clearTimeout(lifetime));
    return true;
  };

  const deliver = (rcpts, raw) => {
    if (scenario === "drop") {
      oracle.smtp.messagesDropped += 1;
      return;
    }
    const internalDate = new Date();
    let stored = [raw];
    if (scenario !== "normal" && oracle.smtp.messagesAccepted === 0) {
      const altered = applyScenario(scenario, raw, internalDate);
      if (altered) { stored = altered; oracle.scenarioApplied += 1; } else oracle.scenarioMisses += 1;
    }
    const seen = new Set();
    for (const rcpt of rcpts) {
      const mailbox = accounts.byAddress.get(rcpt);
      if (!mailbox || seen.has(mailbox)) continue;
      seen.add(mailbox);
      for (const copy of stored) {
        mailbox.messages.push({ uid: mailbox.uidNext, raw: copy, internalDate, flags: new Set() });
        mailbox.uidNext += 1;
      }
      oracle.mailboxes[oracleKey(mailbox.address)].messages = mailbox.messages.length;
    }
    for (const rcpt of rcpts) {
      const key = oracleKey(rcpt);
      oracle.smtp.deliveriesPerRecipient[key] = (oracle.smtp.deliveriesPerRecipient[key] ?? 0) + 1;
    }
    oracle.smtp.messagesAccepted += 1;
  };

  const smtpServer = createTcpServer((socket) => {
    if (!admit(socket)) return;
    oracle.smtp.connections += 1;
    touch();
    smtpSession(socket, { accounts, limits, oracle, touch, deliver });
  });

  const imapServer = createTlsServer({ key: options.tls.key, cert: options.tls.cert, minVersion: "TLSv1.2", handshakeTimeout: 10_000 }, (socket) => {
    if (!admit(socket)) return;
    oracle.imap.connections += 1;
    touch();
    imapSession(socket, { accounts, limits, oracle, touch });
  });
  imapServer.on("tlsClientError", (_error, socket) => {
    oracle.imap.tlsFailures += 1;
    touch();
    socket.destroy();
  });

  const listen = (server, port) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
  const smtpPort = await listen(smtpServer, options.smtpPort ?? 0);
  const imapPort = await listen(imapServer, options.imapPort ?? 0);

  return Object.freeze({
    smtpPort,
    imapPort,
    oracle: () => JSON.parse(JSON.stringify(oracle)),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await Promise.all([smtpServer, imapServer].map((server) => new Promise((resolve) => server.close(() => resolve()))));
      if (oracleTimer) clearTimeout(oracleTimer);
      writeOracle();
    },
  });
}

/**
 * The duplicate-distinct scenario's second token: the original with every digit 1-9 moved to the next one (9 to 1);
 * letters, "0", "_", "-", ".", "~" and percent escapes (%2F) stay. Deterministic, never the original when it holds a
 * digit 1-9 outside an escape (null otherwise: the scenario then counts a miss instead of storing an identical copy).
 * Why only digits (W1-FLAKE): the product decides whether a link is a candidate from the token's content, and nearly all
 * of what it reads there is letters: its token-evidence rule (isCandidateRouteSecretValue: lower-case runs, word
 * dominance, word pieces, the letters a, A and I) and the route keywords it reads over the whole path and query, token
 * included (a token holding "reset", "forgot" or "recover" makes the link a password-reset one). A permutation of the
 * digits keeps every letter, the length, the character-count distribution (so the Shannon entropy), the digit positions
 * and runs, and pure-hex status, so the product answers the same for both tokens: a credible original always yields a
 * credible, distinct second candidate. (The numeric value of an all-alphanumeric run changes, but no run that clears
 * the rule's length and entropy floors reads as a timestamp; see README.md.) The former fresh random redraw was refused
 * as token evidence about 2-3% of the time, so the copy was no candidate and the product issued the other link.
 */
export function forgeDuplicateToken(token) {
  const forged = String(token).replace(/%[0-9A-Fa-f]{2}|[1-9]/gu, (part) => part.length === 1 ? String((Number(part) % 9) + 1) : part);
  return forged === token ? null : forged;
}

/** Returns the stored copies for a scenario's first message, or null when the message lacks what the scenario alters
 * (then it is stored unchanged and counted as a miss, so the run's oracle shows the scenario did not happen). Header
 * edits touch only the header block. Nothing about the message is logged. Exported for the unit check of the
 * duplicate-distinct copy (mail-server.conformance.test.ts); the server is its only other caller. */
export function applyScenario(scenario, raw, receivedAt) {
  const text = raw.toString("latin1");
  const split = text.indexOf("\r\n\r\n");
  if (split < 0) return null;
  const head = text.slice(0, split);
  const body = text.slice(split);
  const replaceHeader = (name, value) => {
    const pattern = new RegExp(`^${name}:[^\\r\\n]*(?:\\r\\n[ \\t][^\\r\\n]*)*`, "imu");
    return pattern.test(head) ? head.replace(pattern, `${name}: ${value}`) : null;
  };
  if (scenario === "wrong-recipient") {
    const next = replaceHeader("To", `other-${randomBytes(5).toString("hex")}@mail.veriflow.test`);
    return next ? [Buffer.from(next + body, "latin1")] : null;
  }
  if (scenario === "backdate") {
    const next = replaceHeader("Date", new Date(receivedAt.getTime() - BACKDATE_MS).toUTCString());
    return next ? [Buffer.from(next + body, "latin1")] : null;
  }
  if (scenario === "duplicate-distinct") {
    const match = /([?&]token=)([A-Za-z0-9_%.~-]{8,})/u.exec(body);
    const head2 = replaceHeader("Message-ID", `<${randomBytes(12).toString("hex")}@duplicate.mail.veriflow.test>`);
    if (!match || !head2) return null;
    const token = forgeDuplicateToken(match[2]);
    if (token === null) return null;
    return [raw, Buffer.from(head2 + body.split(match[0]).join(`${match[1]}${token}`), "latin1")];
  }
  return null;
}

/** Splits a byte stream into lines bounded by `maxBytes`; calls onOverflow once and stops when a line is too long. */
function lineReader(socket, maxBytes, onLine, onOverflow) {
  let buffer = Buffer.alloc(0);
  let stopped = false;
  const api = {
    stop() { stopped = true; },
    /** Takes exactly `count` raw bytes before line splitting resumes (IMAP literals). */
    takeBytes: null,
  };
  let pendingBytes = null;
  socket.on("data", (chunk) => {
    if (stopped) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (!stopped) {
      if (pendingBytes) {
        if (buffer.length < pendingBytes.count) break;
        const bytes = buffer.subarray(0, pendingBytes.count);
        buffer = buffer.subarray(pendingBytes.count);
        const done = pendingBytes.done;
        pendingBytes = null;
        done(Buffer.from(bytes));
        continue;
      }
      const index = buffer.indexOf(0x0a);
      if (index < 0) {
        if (buffer.length > maxBytes) { stopped = true; onOverflow(); }
        break;
      }
      if (index > maxBytes) { stopped = true; onOverflow(); break; }
      const line = buffer.subarray(0, index).toString("latin1").replace(/\r$/u, "");
      buffer = buffer.subarray(index + 1);
      onLine(line);
    }
  });
  api.takeBytes = (count, done) => { pendingBytes = { count, done }; };
  return api;
}

function smtpSession(socket, { accounts, limits, oracle, touch, deliver }) {
  const write = (line) => { if (!socket.destroyed) socket.write(`${line}\r\n`); };
  let mailFrom = null;
  let rcpts = [];
  let inData = false;
  let dataLines = [];
  let dataBytes = 0;
  let oversize = false;
  let commands = 0;
  const reset = () => { mailFrom = null; rcpts = []; inData = false; dataLines = []; dataBytes = 0; oversize = false; };
  write("220 mail.veriflow.test ESMTP synthetic test mail server");
  lineReader(socket, limits.smtpLineBytes, (line) => {
    if (inData) {
      if (line === ".") {
        inData = false;
        if (oversize) {
          oracle.smtp.sizeRejected += 1;
          write("552 5.3.4 message size exceeds the synthetic limit");
        } else if (rcpts.some((rcpt) => (accounts.byAddress.get(rcpt)?.messages.length ?? 0) >= limits.messagesPerMailbox)) {
          oracle.smtp.mailboxFull += 1;
          write("452 4.2.2 mailbox full");
        } else {
          deliver(rcpts, Buffer.from(`${dataLines.join("\r\n")}\r\n`, "latin1"));
          write("250 2.0.0 queued");
        }
        touch();
        mailFrom = null; rcpts = []; dataLines = []; dataBytes = 0; oversize = false;
        return;
      }
      // RFC 5321 4.5.2: a leading dot was added by the client; remove it.
      const unstuffed = line.startsWith(".") ? line.slice(1) : line;
      dataBytes += unstuffed.length + 2;
      if (dataBytes > limits.smtpMessageBytes) { oversize = true; dataLines = []; return; }
      if (!oversize) dataLines.push(unstuffed);
      return;
    }
    commands += 1;
    if (commands > 200) { write("421 4.7.0 too many commands"); socket.end(); return; }
    const verb = line.split(" ", 1)[0].toUpperCase();
    if (verb === "EHLO") { reset(); write("250-mail.veriflow.test"); write(`250-SIZE ${limits.smtpMessageBytes}`); write("250 8BITMIME"); return; }
    if (verb === "HELO") { reset(); write("250 mail.veriflow.test"); return; }
    if (verb === "NOOP") { write("250 2.0.0 ok"); return; }
    if (verb === "RSET") { reset(); write("250 2.0.0 ok"); return; }
    if (verb === "QUIT") { write("221 2.0.0 bye"); socket.end(); return; }
    if (verb === "MAIL") {
      const match = /^MAIL FROM:\s*<([^<>\s]*)>(?:\s+.*)?$/iu.exec(line);
      if (!match) { oracle.smtp.protocolErrors += 1; touch(); write("501 5.5.4 syntax: MAIL FROM:<address>"); return; }
      if (mailFrom !== null) { write("503 5.5.1 nested MAIL command"); return; }
      mailFrom = match[1].toLowerCase();
      write("250 2.1.0 ok");
      return;
    }
    if (verb === "RCPT") {
      const match = /^RCPT TO:\s*<([^<>\s]+)>(?:\s+.*)?$/iu.exec(line);
      if (mailFrom === null) { write("503 5.5.1 MAIL first"); return; }
      if (!match) { oracle.smtp.protocolErrors += 1; touch(); write("501 5.5.4 syntax: RCPT TO:<address>"); return; }
      const rcpt = match[1].toLowerCase();
      if (!accounts.byAddress.has(rcpt)) { oracle.smtp.recipientsRejected += 1; touch(); write("550 5.1.1 no such synthetic mailbox"); return; }
      if (rcpts.length >= limits.smtpRecipients) { write("452 4.5.3 too many recipients"); return; }
      if (!rcpts.includes(rcpt)) rcpts.push(rcpt);
      write("250 2.1.5 ok");
      return;
    }
    if (verb === "DATA") {
      if (mailFrom === null || rcpts.length === 0) { write("503 5.5.1 need MAIL and RCPT first"); return; }
      inData = true; dataLines = []; dataBytes = 0; oversize = false;
      write("354 end data with <CR><LF>.<CR><LF>");
      return;
    }
    oracle.smtp.protocolErrors += 1;
    touch();
    write("502 5.5.2 command not implemented");
  }, () => {
    oracle.smtp.lineTooLong += 1;
    touch();
    write("500 5.5.6 line too long");
    socket.end();
  });
}

// ---------------------------------------------------------------- IMAP

/** Tokenizes IMAP arguments: atoms (with a bracketed section kept whole), quoted strings, literals, parenthesized lists. */
function parseArguments(text, literals) {
  let index = 0;
  const parseList = (closing) => {
    const items = [];
    for (;;) {
      while (text[index] === " ") index += 1;
      if (index >= text.length) {
        if (closing) throw new Error("unterminated list");
        return items;
      }
      const char = text[index];
      if (char === ")") {
        if (!closing) throw new Error("unexpected )");
        index += 1;
        return items;
      }
      if (char === "(") { index += 1; items.push({ type: "list", items: parseList(true) }); continue; }
      if (char === "\"") {
        index += 1;
        let value = "";
        for (;;) {
          if (index >= text.length) throw new Error("unterminated string");
          const next = text[index];
          if (next === "\\") { value += text[index + 1] ?? ""; index += 2; continue; }
          if (next === "\"") { index += 1; break; }
          value += next;
          index += 1;
        }
        items.push({ type: "string", value });
        continue;
      }
      if (char === "\u0000") {
        const end = text.indexOf("\u0000", index + 1);
        const literal = literals[Number(text.slice(index + 2, end))];
        if (end < 0 || literal === undefined) throw new Error("bad literal reference");
        index = end + 1;
        items.push({ type: "string", value: literal.toString("utf8") });
        continue;
      }
      let value = "";
      let depth = 0;
      while (index < text.length) {
        const next = text[index];
        if (depth === 0 && (next === " " || next === ")" || next === "(")) break;
        if (next === "[") depth += 1;
        if (next === "]") depth = Math.max(0, depth - 1);
        value += next;
        index += 1;
      }
      if (!value) throw new Error("empty atom");
      items.push({ type: "atom", value });
    }
  };
  return parseList(false);
}

function quoteOrLiteral(value) {
  if (value === null || value === undefined) return "NIL";
  const text = String(value);
  if (/^[\x20-\x7e]*$/u.test(text) && text.length <= 1000) return `"${text.replace(/["\\]/gu, (char) => `\\${char}`)}"`;
  const bytes = Buffer.from(text, "utf8");
  return `{${bytes.length}}\r\n${bytes.toString("latin1")}`;
}

function parseSequenceSet(text, max) {
  if (!/^[0-9*:,]+$/u.test(text)) throw new Error("bad sequence set");
  const members = new Set();
  for (const part of text.split(",")) {
    const [startText, endText] = part.split(":");
    const start = startText === "*" ? max : Number(startText);
    const end = endText === undefined ? start : endText === "*" ? max : Number(endText);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < 0) throw new Error("bad sequence set");
    const low = Math.min(start, end);
    const high = Math.max(start, end);
    if (high - low > 100_000) throw new Error("sequence set too large");
    for (let value = Math.max(1, low); value <= high; value += 1) members.add(value);
  }
  return members;
}

function parseSearchDate(text) {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/u.exec(text);
  if (!match) throw new Error("bad date");
  const month = MONTHS.findIndex((name) => name.toLowerCase() === match[2].toLowerCase());
  if (month < 0) throw new Error("bad date");
  return Date.UTC(Number(match[3]), month, Number(match[1]));
}

function utcDay(date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function internalDateText(date) {
  const day = String(date.getUTCDate()).padStart(2, " ");
  const time = date.toISOString().slice(11, 19);
  return `"${day}-${MONTHS[date.getUTCMonth()]}-${date.getUTCFullYear()} ${time} +0000"`;
}

function splitMessage(raw) {
  const text = raw.toString("latin1");
  const separator = text.indexOf("\r\n\r\n");
  const headerText = separator >= 0 ? text.slice(0, separator + 2) : text;
  return { headerBytes: Buffer.from(separator >= 0 ? text.slice(0, separator + 4) : `${text}\r\n`, "latin1"), headers: parseHeaders(headerText) };
}

function parseHeaders(headerText) {
  const headers = new Map();
  const unfolded = headerText.replace(/\r\n[ \t]+/gu, " ");
  for (const line of unfolded.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!headers.has(name)) headers.set(name, line.slice(colon + 1).trim());
  }
  return headers;
}

function splitAddressList(value) {
  const parts = [];
  let current = "";
  let quoted = false;
  let angle = 0;
  for (const char of value) {
    if (char === "\"") quoted = !quoted;
    else if (!quoted && char === "<") angle += 1;
    else if (!quoted && char === ">") angle = Math.max(0, angle - 1);
    if (char === "," && !quoted && angle === 0) { parts.push(current); current = ""; continue; }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function envelopeAddresses(value) {
  if (!value) return "NIL";
  const entries = splitAddressList(value).slice(0, 32).map((entry) => {
    const bracket = /^(.*)<([^<>]*)>\s*$/u.exec(entry);
    const name = bracket ? bracket[1].trim().replace(/^"(.*)"$/u, "$1") : "";
    const address = (bracket ? bracket[2] : entry).trim();
    const at = address.lastIndexOf("@");
    const mailbox = at > 0 ? address.slice(0, at) : address;
    const hostPart = at > 0 ? address.slice(at + 1) : null;
    return `(${name ? quoteOrLiteral(name) : "NIL"} NIL ${quoteOrLiteral(mailbox)} ${hostPart === null ? "NIL" : quoteOrLiteral(hostPart)})`;
  });
  return entries.length ? `(${entries.join("")})` : "NIL";
}

function envelope(message) {
  const { headers } = splitMessage(message.raw);
  const get = (name) => headers.get(name) ?? null;
  const from = envelopeAddresses(get("from"));
  return `(${[
    quoteOrLiteral(get("date")),
    quoteOrLiteral(get("subject")),
    from,
    get("sender") ? envelopeAddresses(get("sender")) : from,
    get("reply-to") ? envelopeAddresses(get("reply-to")) : from,
    envelopeAddresses(get("to")),
    envelopeAddresses(get("cc")),
    envelopeAddresses(get("bcc")),
    quoteOrLiteral(get("in-reply-to")),
    quoteOrLiteral(get("message-id")),
  ].join(" ")})`;
}

const FETCH_MACROS = { ALL: ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE"], FAST: ["FLAGS", "INTERNALDATE", "RFC822.SIZE"] };
const FETCH_ITEMS = new Set(["UID", "FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY[]", "BODY.PEEK[]", "RFC822", "RFC822.HEADER", "BODY[HEADER]", "BODY.PEEK[HEADER]"]);

function fetchItems(token) {
  const raw = token.type === "list" ? token.items : [token];
  const items = [];
  for (const item of raw) {
    if (item.type !== "atom") throw new Error("bad fetch item");
    const name = item.value.toUpperCase();
    if (FETCH_MACROS[name] && token.type !== "list") { items.push(...FETCH_MACROS[name]); continue; }
    if (!FETCH_ITEMS.has(name)) throw new Error(`unsupported fetch item ${name.slice(0, 32)}`);
    items.push(name);
  }
  if (!items.length) throw new Error("empty fetch");
  return items;
}

function imapSession(socket, { accounts, limits, oracle, touch }) {
  let state = "notauth";
  let mailbox = null;
  let user = null;
  let readOnly = false;
  let reportedExists = 0;
  let commands = 0;
  let authFailures = 0;
  let pending = { text: "", literals: [], bytes: 0 };
  let sasl = null;
  const write = (data) => { if (!socket.destroyed) socket.write(data); };
  const line = (text) => write(`${text}\r\n`);
  const protocolError = () => { oracle.imap.protocolErrors += 1; touch(); };
  const counts = () => imapUserCounts(oracle, user.username);

  const authenticate = (tag, username, password, command) => {
    const candidate = accounts.byUsername.get(String(username).trim().toLowerCase());
    const digest = createHash("sha256").update(String(password), "utf8").digest();
    const ok = Boolean(candidate) && timingSafeEqual(digest, candidate.passwordDigest);
    if (!ok) {
      authFailures += 1;
      if (candidate) imapUserCounts(oracle, candidate.username).loginFailed += 1;
      else oracle.imap.loginsFailedUnknownUser += 1;
      touch();
      line(`${tag} NO [AUTHENTICATIONFAILED] ${command} failed`);
      if (authFailures >= limits.authFailuresPerSession) { line("* BYE too many authentication failures"); socket.end(); }
      return;
    }
    user = candidate;
    state = "auth";
    const userCounts = counts();
    userCounts.loginOk += 1;
    userCounts.sessions += 1;
    touch();
    line(`${tag} OK [CAPABILITY ${CAPABILITY}] ${command} completed`);
  };

  const select = (tag, command, args) => {
    const name = args[0]?.value;
    if (args.length !== 1 || typeof name !== "string") return line(`${tag} BAD ${command} expects one mailbox name`);
    if (name.toUpperCase() !== "INBOX") { state = "auth"; mailbox = null; return line(`${tag} NO [NONEXISTENT] mailbox does not exist`); }
    mailbox = user;
    state = "selected";
    readOnly = command === "EXAMINE";
    reportedExists = mailbox.messages.length;
    counts().selects += 1;
    touch();
    line("* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)");
    line(`* OK [PERMANENTFLAGS (${readOnly ? "" : "\\Seen"})] limited`);
    line(`* ${mailbox.messages.length} EXISTS`);
    line("* 0 RECENT");
    line(`* OK [UIDVALIDITY ${mailbox.uidValidity}] UIDs valid`);
    line(`* OK [UIDNEXT ${mailbox.uidNext}] predicted next UID`);
    line(`${tag} OK [${readOnly ? "READ-ONLY" : "READ-WRITE"}] ${command} completed`);
  };

  const search = (tag, uidMode, args) => {
    const messages = mailbox.messages;
    let index = 0;
    if (args[0]?.type === "atom" && args[0].value.toUpperCase() === "CHARSET") {
      const charset = String(args[1]?.value ?? "").toUpperCase();
      if (!["US-ASCII", "UTF-8"].includes(charset)) return line(`${tag} NO [BADCHARSET (US-ASCII UTF-8)] unsupported charset`);
      index = 2;
    }
    const predicates = [];
    while (index < args.length) {
      const token = args[index];
      const key = token.type === "atom" ? token.value.toUpperCase() : "";
      index += 1;
      if (key === "ALL") continue;
      if (["SINCE", "BEFORE", "ON"].includes(key)) {
        const day = parseSearchDate(String(args[index]?.value ?? ""));
        index += 1;
        predicates.push((message) => key === "SINCE" ? utcDay(message.internalDate) >= day : key === "BEFORE" ? utcDay(message.internalDate) < day : utcDay(message.internalDate) === day);
        continue;
      }
      if (key === "UID") {
        const set = parseSequenceSet(String(args[index]?.value ?? ""), mailbox.uidNext - 1);
        index += 1;
        predicates.push((message) => set.has(message.uid));
        continue;
      }
      if (/^[0-9*:,]+$/u.test(key)) {
        const set = parseSequenceSet(key, messages.length);
        predicates.push((message) => set.has(messages.indexOf(message) + 1));
        continue;
      }
      protocolError();
      return line(`${tag} BAD [CANNOT] unsupported search key`);
    }
    const hits = messages.filter((message) => predicates.every((predicate) => predicate(message))).map((message) => uidMode ? message.uid : messages.indexOf(message) + 1);
    counts().searches += 1;
    touch();
    line(`* SEARCH${hits.length ? ` ${hits.join(" ")}` : ""}`);
    line(`${tag} OK ${uidMode ? "UID SEARCH" : "SEARCH"} completed`);
  };

  const fetch = (tag, uidMode, args) => {
    if (args.length !== 2 || args[0].type !== "atom") return line(`${tag} BAD FETCH expects a sequence set and items`);
    const messages = mailbox.messages;
    const set = parseSequenceSet(args[0].value, uidMode ? mailbox.uidNext - 1 : messages.length);
    const items = fetchItems(args[1]);
    if (uidMode && !items.includes("UID")) items.unshift("UID");
    const chunks = [];
    let fetched = 0;
    messages.forEach((message, position) => {
      const sequence = position + 1;
      if (!set.has(uidMode ? message.uid : sequence)) return;
      const parts = [];
      let setsSeen = false;
      for (const item of items) {
        if (item === "UID") parts.push(`UID ${message.uid}`);
        else if (item === "FLAGS") parts.push(`FLAGS (${[...message.flags].join(" ")})`);
        else if (item === "INTERNALDATE") parts.push(`INTERNALDATE ${internalDateText(message.internalDate)}`);
        else if (item === "RFC822.SIZE") parts.push(`RFC822.SIZE ${message.raw.length}`);
        else if (item === "ENVELOPE") parts.push(`ENVELOPE ${envelope(message)}`);
        else {
          const headerOnly = item.includes("HEADER");
          const bytes = headerOnly ? splitMessage(message.raw).headerBytes : message.raw;
          const key = item === "RFC822" ? "RFC822" : item === "RFC822.HEADER" ? "RFC822.HEADER" : headerOnly ? "BODY[HEADER]" : "BODY[]";
          if (!readOnly && !item.includes("PEEK") && item !== "RFC822.HEADER" && !message.flags.has("\\Seen")) { message.flags.add("\\Seen"); setsSeen = true; }
          parts.push({ key, bytes });
        }
      }
      if (setsSeen && !items.includes("FLAGS")) parts.push(`FLAGS (${[...message.flags].join(" ")})`);
      let head = `* ${sequence} FETCH (`;
      const pieces = [];
      parts.forEach((part, partIndex) => {
        const separator = partIndex === 0 ? "" : " ";
        if (typeof part === "string") { head += `${separator}${part}`; return; }
        head += `${separator}${part.key} {${part.bytes.length}}\r\n`;
        pieces.push(Buffer.from(head, "latin1"), part.bytes);
        head = "";
      });
      pieces.push(Buffer.from(`${head})\r\n`, "latin1"));
      chunks.push(Buffer.concat(pieces));
      fetched += 1;
    });
    const userCounts = counts();
    userCounts.fetchCommands += 1;
    userCounts.messagesFetched += fetched;
    touch();
    for (const chunk of chunks) write(chunk);
    line(`${tag} OK ${uidMode ? "UID FETCH" : "FETCH"} completed`);
  };

  const list = (tag, command, args) => {
    if (args.length < 2) return line(`${tag} BAD ${command} expects reference and pattern`);
    const pattern = String(args[1].value ?? "");
    counts().list += 1;
    touch();
    if (command === "LIST" && pattern === "") line("* LIST (\\Noselect) \"/\" \"\"");
    else if (["*", "%"].includes(pattern) || pattern.toUpperCase() === "INBOX") line(`* ${command} (${command === "LIST" ? "\\HasNoChildren" : ""}) "/" INBOX`);
    line(`${tag} OK ${command} completed`);
  };

  const dispatch = (text, literals) => {
    commands += 1;
    if (commands > limits.imapCommandsPerSession) { line("* BYE too many commands"); socket.end(); return; }
    const head = /^([A-Za-z0-9.+_-]{1,64}) (UID (?:SEARCH|FETCH)|[A-Za-z]+)(?: (.*))?$/iu.exec(text);
    if (!head) { protocolError(); line("* BAD malformed command"); return; }
    const tag = head[1];
    let command = head[2].toUpperCase();
    let uidMode = false;
    if (command.startsWith("UID ")) { uidMode = true; command = command.slice(4); }
    let args;
    try {
      args = parseArguments(head[3] ?? "", literals);
    } catch {
      protocolError();
      line(`${tag} BAD malformed arguments`);
      return;
    }
    try {
      if (command === "CAPABILITY") { line(`* CAPABILITY ${CAPABILITY}`); line(`${tag} OK CAPABILITY completed`); return; }
      if (command === "NOOP" || command === "CHECK") {
        if (state === "selected" && mailbox.messages.length !== reportedExists) { reportedExists = mailbox.messages.length; line(`* ${reportedExists} EXISTS`); }
        line(`${tag} OK ${command} completed`);
        return;
      }
      if (command === "LOGOUT") {
        if (user) { counts().logouts += 1; touch(); }
        line("* BYE synthetic IMAP server logging out");
        line(`${tag} OK LOGOUT completed`);
        state = "logout";
        socket.end();
        return;
      }
      if (state === "notauth") {
        if (command === "LOGIN") {
          if (args.length !== 2 || args.some((arg) => arg.type === "list")) { protocolError(); line(`${tag} BAD LOGIN expects user name and password`); return; }
          authenticate(tag, args[0].value, args[1].value, "LOGIN");
          return;
        }
        if (command === "AUTHENTICATE") {
          if (String(args[0]?.value ?? "").toUpperCase() !== "PLAIN") { line(`${tag} NO [CANNOT] only AUTHENTICATE PLAIN is supported`); return; }
          if (args[1]) { saslPlain(tag, String(args[1].value)); return; }
          sasl = { tag };
          line("+ ");
          return;
        }
        protocolError();
        line(`${tag} BAD command not valid before authentication`);
        return;
      }
      if (command === "LOGIN" || command === "AUTHENTICATE") { line(`${tag} BAD already authenticated`); return; }
      if (command === "LIST" || command === "LSUB") { list(tag, command, args); return; }
      if (command === "SELECT" || command === "EXAMINE") { select(tag, command, args); return; }
      if (command === "CLOSE" || command === "UNSELECT") {
        if (state !== "selected") { line(`${tag} BAD no mailbox selected`); return; }
        state = "auth"; mailbox = null;
        line(`${tag} OK ${command} completed`);
        return;
      }
      if (command === "SEARCH" || command === "FETCH") {
        if (state !== "selected") { protocolError(); line(`${tag} BAD no mailbox selected`); return; }
        if (command === "SEARCH") search(tag, uidMode, args); else fetch(tag, uidMode, args);
        return;
      }
      protocolError();
      line(`${tag} BAD unsupported command`);
    } catch {
      protocolError();
      line(`${tag} BAD invalid arguments`);
    }
  };

  const saslPlain = (tag, encoded) => {
    if (encoded === "*") { line(`${tag} BAD AUTHENTICATE cancelled`); return; }
    const decoded = Buffer.from(encoded, "base64").toString("utf8").split("\u0000");
    if (decoded.length !== 3 || (decoded[0] && decoded[0] !== decoded[1])) { authenticate(tag, "", "", "AUTHENTICATE"); return; }
    authenticate(tag, decoded[1], decoded[2], "AUTHENTICATE");
  };

  line(`* OK [CAPABILITY ${CAPABILITY}] synthetic IMAP server ready`);
  const reader = lineReader(socket, limits.imapLineBytes, (text) => {
    if (sasl) {
      const { tag } = sasl;
      sasl = null;
      saslPlain(tag, text.trim());
      return;
    }
    pending.bytes += text.length;
    if (pending.bytes > limits.imapLineBytes + limits.imapLiteralBytes) { oracle.imap.lineTooLong += 1; touch(); line("* BYE command too long"); socket.end(); reader.stop(); return; }
    const literal = /\{(\d{1,9})(\+)?\}$/u.exec(text);
    if (literal) {
      const size = Number(literal[1]);
      if (size > limits.imapLiteralBytes) { oracle.imap.literalTooLarge += 1; touch(); line("* BYE literal too large"); socket.end(); reader.stop(); return; }
      pending.text += text.slice(0, literal.index);
      if (!literal[2]) line("+ ready for literal data");
      reader.takeBytes(size, (bytes) => {
        pending.bytes += bytes.length;
        pending.text += `\u0000L${pending.literals.length}\u0000`;
        pending.literals.push(bytes);
      });
      return;
    }
    const complete = pending.text + text;
    const literals = pending.literals;
    pending = { text: "", literals: [], bytes: 0 };
    dispatch(complete, literals);
  }, () => {
    oracle.imap.lineTooLong += 1;
    touch();
    line("* BYE line too long");
    socket.end();
  });
}

// ---------------------------------------------------------------- CLI

async function main() {
  const env = process.env;
  const read = (name) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const keyPath = read("MAIL_TLS_KEY_FILE");
  const keyMode = statSync(keyPath).mode & 0o777;
  if ((keyMode & 0o077) !== 0) throw new Error("MAIL_TLS_KEY_FILE must not be group/other accessible");
  const server = await startSyntheticMailServer({
    host: env.MAIL_BIND_HOST?.trim() || "127.0.0.1",
    smtpPort: Number(env.MAIL_SMTP_PORT ?? 2525),
    imapPort: Number(env.MAIL_IMAP_PORT ?? 993),
    tls: { key: readFileSync(keyPath, "utf8"), cert: readFileSync(read("MAIL_TLS_CERT_FILE"), "utf8") },
    mailboxes: loadUsersFile(read("MAIL_USERS_FILE")),
    oracleFile: env.MAIL_ORACLE_FILE?.trim() || null,
    scenario: env.MAIL_SCENARIO?.trim() || "normal",
  });
  // Ports and scenario only: nothing about mailboxes, credentials or messages is ever printed.
  process.stdout.write(`${JSON.stringify({ ready: true, synthetic: true, smtpPort: server.smtpPort, imapPort: server.imapPort, scenario: env.MAIL_SCENARIO?.trim() || "normal" })}\n`);
  const stop = () => { server.close().finally(() => process.exit(0)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`MAIL_SERVER_START_FAILED ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}\n`);
    process.exit(1);
  });
}
