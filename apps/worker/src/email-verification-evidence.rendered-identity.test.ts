import { describe, expect, it } from "vitest";
import { classifyAccountBoundEmailVerification, type VerificationSignals } from "./email-verification-evidence";

const EMAIL = "fbpa-member-7q2k@mail-fixture.test";
const LOGIN = "fbpa-login-7q2k";
const STATUS = `Email address ${EMAIL} confirmed.`;
const BEFORE: VerificationSignals = { text: "Site\nLog in\nRegister", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: false, loginForm: false, anyLogoutControl: false, previewContext: false, quotedText: "" };
const BINDING = { email: EMAIL, loginIdentifier: LOGIN, navigatedUrls: ["https://site.test/verify?token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq", "https://site.test/account"], sessionChanged: true };
const read = (text: string, extra: Partial<VerificationSignals> = {}) => classifyAccountBoundEmailVerification(BEFORE, { text, codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: true, loginForm: false, anyLogoutControl: true, previewContext: false, quotedText: "", ...extra }, BINDING);
const refused = { verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" };

describe("m3: rendered bound identity is marked after default-ignorable removal", () => {
  it("genuine raw whole status remains positive", () => {
    expect(read(STATUS)).toMatchObject({ verified: true, matched: "EMAIL", reason: null });
  });
  it("raw bound-email negation refuses", () => {
    expect(read(`${STATUS}\n${EMAIL} is not confirmed.`)).toMatchObject(refused);
  });
  it("raw bound-login negation refuses", () => {
    expect(read(`${STATUS}\n${LOGIN} is not confirmed.`)).toMatchObject(refused);
  });
  it("a zero-width split in the contradictory email still refuses", () => {
    const splitEmail = EMAIL.replace("@", "\u200b@");
    expect(read(`${STATUS}\n${splitEmail} is not confirmed.`)).toMatchObject(refused);
  });
  it("a word-joiner split in the contradictory login still refuses", () => {
    const splitLogin = LOGIN.replace("login", "lo\u2060gin");
    expect(read(`${STATUS}\n${splitLogin} is not confirmed.`)).toMatchObject(refused);
  });
  it("the existing quote rule already re-binds a split quoted email", () => {
    expect(read(STATUS, { quotedText: EMAIL.replace("@", "\u200b@") })).toMatchObject(refused);
  });
  it("stripping must never manufacture a positive status identity", () => {
    expect(read(`Email address ${EMAIL.replace("@", "\u200b@")} confirmed.`)).toMatchObject({ verified: false, matched: null });
  });
});

describe("m3: rendered identity normalization order", () => {
  const EMAIL = "fbpa-memb\u00e9r-7q2k@mail-fixture.test";
  const STATUS = `Email address ${EMAIL} confirmed.`;
  const BEFORE: VerificationSignals = { text: "Site\nLog in\nRegister", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: false, loginForm: false, anyLogoutControl: false, previewContext: false, quotedText: "" };
  const binding = { email: EMAIL, loginIdentifier: "fbpa-login-7q2k", navigatedUrls: ["https://site.test/verify?token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq", "https://site.test/account"], sessionChanged: true };
  const read = (text: string) => classifyAccountBoundEmailVerification(BEFORE, { text, codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: true, loginForm: false, anyLogoutControl: true, previewContext: false, quotedText: "" }, binding);
  const refused = { verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" };
  it("genuine canonical Unicode bound status stays positive", () => {
    expect(read(STATUS)).toMatchObject({ verified: true, matched: "EMAIL", reason: null });
  });
  it("raw canonically equivalent decomposed identity negation refuses", () => {
    const decomposed = EMAIL.replace("\u00e9", "e\u0301");
    expect(read(`${STATUS}\n${decomposed} is not confirmed.`)).toMatchObject(refused);
  });
  it("removing a default-ignorable between canonical parts must re-normalize the refusal identity", () => {
    const split = EMAIL.replace("\u00e9", "e\u200b\u0301");
    expect(read(`${STATUS}\n${split} is not confirmed.`)).toMatchObject(refused);
  });
});

describe("quoted identity uses the same rendered canonical normalization", () => {
  const EMAIL = "fbpa-memb\u00e9r-7q2k@mail-fixture.test";
  const STATUS = `Email address ${EMAIL} confirmed.`;
  const BEFORE: VerificationSignals = { text: "Site\nLog in\nRegister", codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: false, loginForm: false, anyLogoutControl: false, previewContext: false, quotedText: "" };
  const binding = { email: EMAIL, loginIdentifier: "fbpa-login-7q2k", navigatedUrls: ["https://site.test/verify?token=Qm9wN2xYc1RrZ0h4V2pVbEVmQ3ZaNEtq", "https://site.test/account"], sessionChanged: true };
  const readQuote = (quotedText: string) => classifyAccountBoundEmailVerification(BEFORE, { text: STATUS, codeControl: false, pendingMarker: false, verifiedMarker: false, challenge: false, logoutControl: true, loginForm: false, anyLogoutControl: true, previewContext: false, quotedText }, binding);
  const refused = { verified: false, matched: "EMAIL", reason: "email_verification:account_status_unproven" };
  it("a raw canonically equivalent decomposed quoted identity refuses", () => {
    expect(readQuote(EMAIL.replace("\u00e9", "e\u0301"))).toMatchObject(refused);
  });
  it("a default-ignorable splitting canonical parts cannot hide a quoted bound identity", () => {
    expect(readQuote(EMAIL.replace("\u00e9", "e\u200b\u0301"))).toMatchObject(refused);
  });
});
