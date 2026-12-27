import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expectVerifyEmailOutputClean } from "./journey-oracles";
import type { Journey, StageResult } from "./journey";

/**
 * Coverage honesty of the e-mail confirmation journeys (LEAD DECISIONS section 14 m6, 14.1 item 4 and 14.4 E2E-W5-R0-01,
 * E2E-W5-R0-02). Database-free: it reads the two journey files as text.
 *
 * Every journey case that passes on EMAIL_VERIFICATION_COMPLETED passes only because the fixture's account status line
 * ("Email address <address> confirmed.") was written for the observer's grammar, so each such case must:
 * - say so (the OBSERVER-SHAPED SURFACE label), and mark its journey with observerShaped(j), which puts
 *   observerShaped:true on its [timing] and [journey-state] evidence lines;
 * - scan the VERIFY_EMAIL stage output for the bound e-mail and login identifier as well as every mailed value
 *   (expectVerifyEmailOutputClean);
 * - assert that the real verification-artifact answer carried route CANDIDATE, so the strict rule is selected by the
 *   server's signal and not only by the absent-route default (R9).
 * Both file headers carry the label too. The case list is pinned, so a parser that finds nothing cannot pass.
 */

const LOOPBACK = "email-confirmation-loopback.browser.test.ts";
const PRODUCER = "email-confirmation-producer-loopback.browser.test.ts";
const source = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

type Case = Readonly<{ title: string; body: string }>;

/** The test cases of a journey file: from each case's opening line (indent 2) to its closing `}, <timeout>);` or `});`. */
function casesOf(text: string): Case[] {
  const lines = text.split("\n");
  const out: Case[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!/^ {2}(?:it|itProduct|itBaseline|\(baselineMode \? it\.skip : it\))\b/u.test(line)) continue;
    const title = /\("((?:[^"\\]|\\.)*)", (?:async )?\(/u.exec(line)?.[1];
    if (!title) throw new Error(`TEST_CASE_TITLE_UNREADABLE:${index + 1}`);
    let end = index + 1;
    while (end < lines.length && !/^ {2}\}(?:, [\d_]+)?\);$/u.test(lines[end]!)) end += 1;
    if (end >= lines.length) throw new Error(`TEST_CASE_END_NOT_FOUND:${index + 1}`);
    out.push(Object.freeze({ title, body: lines.slice(index, end + 1).join("\n") }));
    index = end;
  }
  return out;
}

/** A case whose pass rests on a completion: a positive (not negated) EMAIL_VERIFICATION_COMPLETED expectation. */
const completes = (item: Case) => /(?<!\.not)\.toBe\("EMAIL_VERIFICATION_COMPLETED"\)/u.test(item.body);
const header = (text: string) => /\/\*\*[\s\S]*?\*\//u.exec(text.slice(text.indexOf("\n/**")))?.[0] ?? "";

describe("three-group OTP journey dispatch uses the product-valid range",()=>{
 it("routes every valid ASCII OTP length through the private scanner while retaining invalid raw transport",()=>{
  const body=readFileSync(join(__dirname,"journey.ts"),"utf8"),matches=[...body.matchAll(/const short = values\.filter\(value => (\/[^\n]+\/u)\.test\(value\)\)/gu)];expect(matches.length).toBe(1);
  const literal=matches[0]![1]!,end=literal.lastIndexOf("/"),shape=new RegExp(literal.slice(1,end),literal.slice(end+1));
  for(const n of [4,5,6,7,8])expect(shape.test("1".repeat(n))).toBe(true);for(const v of ["111","111111111","1a11","\u0661\u0662\u0663\u0664","1111\n","1111\r\n","1111\u2028","1111\u2029"])expect(shape.test(v)).toBe(false);
  expect(body.includes("short.map(value => scanDatabaseShortCode(prisma, value))")&&body.includes("values.filter(value => !short.includes(value))")).toBe(true);
 });
});

describe("observer-shaped labelling and the bound-identity output scan of every completing journey (E2E-W5-R0-01, E2E-W5-R0-02)", () => {
  const files = [LOOPBACK, PRODUCER].map((file) => ({ file, text: source(file) }));

  it("finds exactly the completing cases (positive control for the case parser)", () => {
    const completing = files.map(({ file, text }) => [file, casesOf(text).filter(completes).map((item) => item.title.slice(0, 40))]);
    expect(completing).toEqual([
      [LOOPBACK, [
        "GREEN: REGISTER by the real worker, then",
        "[boundary] CLEAN_LOGIN after the link en",
        "GREEN to the placement-readiness boundar",
        "[route] the real verification-artifact a",
        "J3d honest-login-param: a real link carr",
      ]],
      [PRODUCER, ["GREEN [%s research]: the real producer d"]],
    ]);
    // The negative journeys are found as cases too (none of them completes).
    expect(casesOf(files[0]!.text).length).toBeGreaterThan(30);
  });

  it.each([LOOPBACK, PRODUCER])("%s: every completing case is labelled an OBSERVER-SHAPED SURFACE and marks its journey observer-shaped", (file) => {
    const completing = casesOf(source(file)).filter(completes);
    expect(completing.filter((item) => !item.body.includes("OBSERVER-SHAPED SURFACE")).map((item) => item.title)).toEqual([]);
    expect(completing.filter((item) => !/\bobserverShaped\(j\)/u.test(item.body)).map((item) => item.title)).toEqual([]);
  });

  it.each([LOOPBACK, PRODUCER])("%s: no decoy or negative case is marked observer-shaped (only the completing cases; [route] completes and is one of them, E2E-W5-R1-02)", (file) => {
    const marked = casesOf(source(file)).filter((item) => !completes(item) && /\bobserverShaped\(j\)/u.test(item.body)).map((item) => item.title.slice(0, 40));
    expect(marked).toEqual([]);
  });

  it.each([LOOPBACK, PRODUCER])("%s: every completing case scans the VERIFY_EMAIL output for the bound e-mail and login identifier", (file) => {
    const completing = casesOf(source(file)).filter(completes);
    expect(completing.filter((item) => !/\bexpectVerifyEmailOutputClean\(j, /u.test(item.body)).map((item) => item.title)).toEqual([]);
  });

  it.each([LOOPBACK, PRODUCER])("%s: every completing case asserts that the real verification-artifact answer carried route CANDIDATE", (file) => {
    const completing = casesOf(source(file)).filter(completes);
    const routeAssertion = 'expect(j.verificationAnswers).toEqual([{ kind: "URL", route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }])';
    expect(completing.filter((item) => !item.body.includes(routeAssertion)).map((item) => item.title)).toEqual([]);
  });

  it.each([LOOPBACK, PRODUCER])("%s: the file header says that GREEN is an observer-shaped surface", (file) => {
    expect(header(source(file))).toContain("OBSERVER-SHAPED");
  });
});

describe("expectVerifyEmailOutputClean finds the bound identity and every mailed value in the VERIFY_EMAIL output (positive controls)", () => {
  const recipient = "member-synthetic@mailbox-synthetic.test";
  const loginIdentifier = "member-synthetic-login";
  const token = "synthetic-mailed-link-value-0001";
  const journey = { recipient, needles: () => [token] } as unknown as Journey;
  const stage = (consoleOutput: string, credential: Record<string, unknown> = { email: recipient, loginIdentifier }) =>
    ({ kind: "VERIFY_EMAIL", consoleOutput, loaded: { execution: { credential } } }) as unknown as StageResult;

  it("passes on clean output", () => {
    expect(() => expectVerifyEmailOutputClean(journey, [stage("worker: stage done, fixed codes only")])).not.toThrow();
  });

  it.each([["the bound e-mail", recipient], ["the bound login identifier", loginIdentifier], ["a mailed token", token]])("fails when the output holds %s", (_label, value) => {
    expect(() => expectVerifyEmailOutputClean(journey, [stage(`worker: ${value}`)])).toThrow();
  });

  it("fails when the claim's login identifier is unknown to the scan, so the scan can never silently skip it", () => {
    expect(() => expectVerifyEmailOutputClean(journey, [stage("clean", { email: recipient })])).toThrow();
  });

  it("scans only VERIFY_EMAIL stages", () => {
    const other = { ...stage(`worker: ${recipient}`), kind: "CLEAN_LOGIN" } as StageResult;
    expect(() => expectVerifyEmailOutputClean(journey, [other])).not.toThrow();
  });
});
