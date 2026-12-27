import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  attachMailWaitDiagnostic, classifiedMailWaitDiagnostic, classifyImapError, MAIL_WAIT_REASONS, MAIL_WAIT_RESULT_KINDS, MAIL_WAIT_STAGES, mailWaitDiagnostic, mailWaitDiagnosticOf,
  mailWaitHealthReason, refusalMailWaitDiagnostic, tagMailWaitStage, toMailWaitDiagnostic,
} from "./mail-wait-diagnostic";

const hex = (bytes: number) => randomBytes(bytes).toString("hex");

describe("mail-wait diagnostic allowlist", () => {
  it("keeps members and rebuilds a fresh frozen value without extra keys", () => {
    const input = { resultKind: "FAILED", stage: "SEARCH", reason: "COMMAND_REJECTED", evidence: { attempted: true, authenticated: true, mailboxRead: false, extra: 1 }, extra: "x" };
    const output = toMailWaitDiagnostic(input);
    expect(output).toEqual({ resultKind: "FAILED", stage: "SEARCH", reason: "COMMAND_REJECTED", evidence: { attempted: true, authenticated: true, mailboxRead: false } });
    expect(Object.isFrozen(output) && Object.isFrozen(output.evidence)).toBe(true);
    expect(output).not.toBe(input);
  });

  it("turns every non-member into UNKNOWN and every non-literal-true flag into false, never echoing its input", () => {
    const hostile = [
      `canary${hex(6)}@x.io`, `https://site.test/verify?token=${hex(16)}`, hex(32), "failed", " FAILED", "FAILED ", "NONE\n", "__proto__", "constructor", 42, null, {}, ["FAILED"],
    ];
    for (const value of hostile) {
      const output = toMailWaitDiagnostic({ resultKind: value, stage: value, reason: value, evidence: { attempted: value, authenticated: "true", mailboxRead: 1 } });
      expect(output).toEqual({ resultKind: "UNKNOWN", stage: "UNKNOWN", reason: "UNKNOWN", evidence: { attempted: false, authenticated: false, mailboxRead: false } });
      if (typeof value === "string" && value.length > 8) expect(JSON.stringify(output)).not.toContain(value);
    }
    for (const value of [undefined, null, "x", 7, [], [{ resultKind: "LINK" }]]) {
      expect(toMailWaitDiagnostic(value)).toEqual({ resultKind: "UNKNOWN", stage: "UNKNOWN", reason: "UNKNOWN", evidence: { attempted: false, authenticated: false, mailboxRead: false } });
    }
  });

  it("is closed: every set has UNKNOWN, no duplicates, and only upper-case identifiers", () => {
    for (const set of [MAIL_WAIT_RESULT_KINDS, MAIL_WAIT_STAGES, MAIL_WAIT_REASONS]) {
      expect(set).toContain("UNKNOWN");
      expect(new Set(set).size).toBe(set.length);
      for (const value of set) expect(value).toMatch(/^[A-Z][A-Z_]*$/u);
    }
  });

  it("composes the health reason only from members", () => {
    expect(mailWaitHealthReason(mailWaitDiagnostic("AMBIGUOUS", "CLASSIFY", "MULTIPLE_CANDIDATES"))).toBe("AMBIGUOUS:CLASSIFY:MULTIPLE_CANDIDATES");
    expect(mailWaitHealthReason({ resultKind: "x@y.z", stage: "AUTH", reason: "nope" } as never)).toBe("UNKNOWN:AUTH:UNKNOWN");
  });

  it("carries a diagnostic in a side table: the carrier's own shape and JSON are unchanged", () => {
    const result = { kind: "none", reason: "no related verification message" };
    attachMailWaitDiagnostic(result, mailWaitDiagnostic("NONE", "CLASSIFY", "NO_RELATED_MESSAGE"));
    expect(Object.keys(result)).toEqual(["kind", "reason"]);
    expect(JSON.stringify(result)).toBe('{"kind":"none","reason":"no related verification message"}');
    expect(mailWaitDiagnosticOf(result)).toMatchObject({ resultKind: "NONE", reason: "NO_RELATED_MESSAGE" });
    expect(mailWaitDiagnosticOf({ ...result })).toBeUndefined();
  });
});

describe("classifier outcomes map exactly", () => {
  it.each([
    [{ kind: "none", reason: "no related verification message" }, "NONE", "NO_RELATED_MESSAGE"],
    [{ kind: "unsupported", reason: "related message has no supported link or code" }, "UNSUPPORTED", "RELATED_UNUSABLE"],
    [{ kind: "ambiguous", reason: "multiple verification artifacts in one message" }, "AMBIGUOUS", "MULTIPLE_ARTIFACTS"],
    [{ kind: "ambiguous", reason: "equally fresh verification messages conflict" }, "AMBIGUOUS", "CONFLICTING_FRESH"],
    [{ kind: "ambiguous", reason: "more than one verification candidate" }, "AMBIGUOUS", "MULTIPLE_CANDIDATES"],
    [{ kind: "unsafe_message", reason: "verification message contains no safe same-site artifact" }, "UNSAFE_MESSAGE", "UNSAFE_ARTIFACT"],
    [{ kind: "recipient_mismatch", reason: "verification message recipient does not match current credential" }, "RECIPIENT_MISMATCH", "RECIPIENT_MISMATCH"],
    [{ kind: "stale_message", reason: "verification message predates current submit" }, "STALE_MESSAGE", "STALE_MESSAGE"],
    [{ kind: "link", url: "https://site.test/x" }, "LINK", "UNKNOWN"],
    [{ kind: "code", code: "123456" }, "CODE", "UNKNOWN"],
    [{ kind: "none", reason: "some future reason bob@x.io" }, "NONE", "UNKNOWN"],
    [{ kind: "brand_new_kind", reason: "x" }, "UNKNOWN", "UNKNOWN"],
  ])("%j is %s/%s", (result, resultKind, reason) => {
    expect(classifiedMailWaitDiagnostic(result as never, { attempted: true, authenticated: true, mailboxRead: true })).toEqual({ resultKind, stage: "CLASSIFY", reason, evidence: { attempted: true, authenticated: true, mailboxRead: true } });
  });
});

describe("IMAP errors are classified from typed fields first", () => {
  const commandFailed = (fields: Record<string, unknown>) => Object.assign(new Error("Command failed"), fields);
  it.each([
    ["ImapFlow LOGIN NO", commandFailed({ authenticationFailed: true, responseStatus: "NO", serverResponseCode: "AUTHENTICATIONFAILED", responseText: `Invalid ${hex(8)}` }), "AUTH", { stage: "AUTH", reason: "AUTH_REJECTED" }],
    ["ImapFlow LOGIN NO, plain (no response code)", commandFailed({ authenticationFailed: true, responseStatus: "NO" }), "AUTH", { stage: "AUTH", reason: "AUTH_REJECTED" }],
    ["ImapFlow LOGIN NO [AUTHORIZATIONFAILED]", commandFailed({ authenticationFailed: true, responseStatus: "NO", serverResponseCode: "AUTHORIZATIONFAILED" }), "AUTH", { stage: "AUTH", reason: "AUTH_REJECTED" }],
    ["ImapFlow LOGIN NO [EXPIRED]", commandFailed({ authenticationFailed: true, responseStatus: "NO", serverResponseCode: "EXPIRED" }), "AUTH", { stage: "AUTH", reason: "AUTH_REJECTED" }],
    ["W3-fix: ImapFlow LOGIN NO [UNAVAILABLE] (temporary)", commandFailed({ authenticationFailed: true, responseStatus: "NO", serverResponseCode: "UNAVAILABLE" }), "AUTH", { stage: "AUTH", reason: "COMMAND_REJECTED" }],
    ["W3-fix: ImapFlow LOGIN NO [LIMIT]", commandFailed({ authenticationFailed: true, responseStatus: "NO", serverResponseCode: "LIMIT" }), "AUTH", { stage: "AUTH", reason: "COMMAND_REJECTED" }],
    ["W3-fix: ImapFlow LOGIN BAD (a protocol error, not a credential verdict)", commandFailed({ authenticationFailed: true, responseStatus: "BAD" }), "AUTH", { stage: "AUTH", reason: "COMMAND_REJECTED" }],
    ["W3-fix: LOGIN cut by a connection close (authenticationFailed, no server status)", Object.assign(new Error("Connection not available"), { authenticationFailed: true, code: "NoConnection" }), "AUTH", { stage: "CONNECT", reason: "NETWORK_FAILED" }],
    ["W3-fix: ImapFlow 'Unexpected close' on a TLS socket (ClosedAfterConnectTLS) is a close, not a TLS failure", Object.assign(new Error("Unexpected close"), { code: "ClosedAfterConnectTLS" }), "AUTH", { stage: "CONNECT", reason: "NETWORK_FAILED" }],
    ["SELECT NO", tagMailWaitStage(commandFailed({ responseStatus: "NO", responseText: "no such mailbox" }), "SELECT"), "UNKNOWN", { stage: "SELECT", reason: "COMMAND_REJECTED" }],
    ["FETCH BAD", tagMailWaitStage(commandFailed({ responseStatus: "BAD" }), "FETCH"), "UNKNOWN", { stage: "FETCH", reason: "COMMAND_REJECTED" }],
    ["NAMESPACE NO after login", tagMailWaitStage(commandFailed({ responseStatus: "NO" }), "SESSION"), "UNKNOWN", { stage: "SESSION", reason: "COMMAND_REJECTED" }],
    ["self-signed chain", Object.assign(new Error("self-signed certificate in certificate chain"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }), "CONNECT", { stage: "CONNECT", reason: "TLS_FAILED" }],
    ["unknown issuer (no TLS words in the message)", Object.assign(new Error("unable to get local issuer certificate"), { code: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" }), "CONNECT", { stage: "CONNECT", reason: "TLS_FAILED" }],
    ["hostname mismatch", Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "CONNECT", { stage: "CONNECT", reason: "TLS_FAILED" }],
    ["refused", Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }), "CONNECT", { stage: "CONNECT", reason: "NETWORK_FAILED" }],
    ["connection closed during SEARCH", tagMailWaitStage(Object.assign(new Error("Connection not available"), { code: "NoConnection" }), "SEARCH"), "UNKNOWN", { stage: "SEARCH", reason: "NETWORK_FAILED" }],
    ["greeting timeout", Object.assign(new Error("Failed to receive greeting"), { code: "GREETING_TIMEOUT" }), "CONNECT", { stage: "CONNECT", reason: "NETWORK_TIMEOUT" }],
    ["30 s cap on connect before any greeting (F3)", tagMailWaitStage(new Error("imap_command_timeout:LOGIN"), "CONNECT"), "UNKNOWN", { stage: "CONNECT", reason: "COMMAND_TIMEOUT" }],
    ["30 s cap on connect after the greeting", tagMailWaitStage(new Error("imap_command_timeout:LOGIN"), "AUTH"), "UNKNOWN", { stage: "AUTH", reason: "COMMAND_TIMEOUT" }],
    ["30 s cap on SELECT, untagged", new Error("imap_command_timeout:SELECT"), "UNKNOWN", { stage: "SELECT", reason: "COMMAND_TIMEOUT" }],
    ["deadline cut on SEARCH", tagMailWaitStage(new Error("imap_poll_deadline_reached:UID_SEARCH"), "SEARCH"), "UNKNOWN", { stage: "SEARCH", reason: "DEADLINE_REACHED" }],
    ["F2 SEARCH refused", tagMailWaitStage(new Error("imap_command_failed:UID_SEARCH"), "SEARCH"), "UNKNOWN", { stage: "SEARCH", reason: "COMMAND_REJECTED" }],
    ["parser failure", tagMailWaitStage(new Error(`bad MIME near ${hex(8)}`), "PARSE"), "UNKNOWN", { stage: "PARSE", reason: "PARSE_FAILED" }],
    ["legacy message-only auth failure", new Error("imap_command_failed:LOGIN:AUTHENTICATIONFAILED"), "UNKNOWN", { stage: "AUTH", reason: "AUTH_REJECTED" }],
    ["an unknown error", new Error(`something odd for bob@x.io ${hex(8)}`), "UNKNOWN", { stage: "UNKNOWN", reason: "UNKNOWN" }],
    ["a thrown string", "boom", "UNKNOWN", { stage: "UNKNOWN", reason: "UNKNOWN" }],
  ])("%s", (_label, error, fallback, expected) => {
    expect(classifyImapError(error, fallback as never)).toEqual(expected);
  });
});

describe("thrown refusals", () => {
  it("use the diagnostic attached at the source first, then the exact-code table, else FAILED/UNKNOWN/UNKNOWN", () => {
    const own = attachMailWaitDiagnostic(new Error("production_imap_ambiguous"), mailWaitDiagnostic("AMBIGUOUS", "CLASSIFY", "CONFLICTING_FRESH", { attempted: true, authenticated: true, mailboxRead: true }));
    expect(refusalMailWaitDiagnostic(own)).toMatchObject({ resultKind: "AMBIGUOUS", reason: "CONFLICTING_FRESH", evidence: { mailboxRead: true } });
    expect(refusalMailWaitDiagnostic(new Error("production_imap_ambiguous"))).toMatchObject({ resultKind: "AMBIGUOUS", stage: "CLASSIFY", reason: "UNKNOWN" });
    expect(refusalMailWaitDiagnostic(new Error("production_imap_ambiguous "))).toMatchObject({ resultKind: "FAILED", stage: "UNKNOWN", reason: "UNKNOWN" });
    expect(refusalMailWaitDiagnostic("production_imap_ambiguous")).toMatchObject({ resultKind: "FAILED", stage: "UNKNOWN", reason: "UNKNOWN" });
  });
});
