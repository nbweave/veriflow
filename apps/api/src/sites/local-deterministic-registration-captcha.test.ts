import { describe, expect, it } from "vitest";
import {
  hasExactRegistrationCaptchaSolver,
  isExactLocalDeterministicRegistrationCaptcha
} from "./local-deterministic-registration-captcha";

const registrationUrl = "https://board-fixture-a.example/boardforum/ucp.php?mode=register";
const submitSelector = "form#register input[name='submit'][type='submit']";

describe("exact local deterministic registration CAPTCHA", () => {
  it("accepts only the current route-bound SortableBoard compiler contract", () => {
    expect(isExactLocalDeterministicRegistrationCaptcha(exactSchema())).toBe(true);
    expect(hasExactRegistrationCaptchaSolver(exactSchema())).toBe(true);
  });

  it("continues to recognize an ordinary typed provider solver without a local marker", () => {
    expect(hasExactRegistrationCaptchaSolver({ steps: [{ action: "solveCaptcha", provider: "capmonster" }] })).toBe(true);
  });

  it.each([
    ["wrong adapter", () => ({ ...exactSchema(), registrationAdapter: "phpbb3_standard_v1" })],
    ["historical non-probe scenario", () => ({ ...exactSchema(), probeOnly: false })],
    ["missing terms", () => withSteps((steps) => steps.filter((step) => step.action !== "acceptSortableBoardRegistrationTerms"))],
    ["missing local solve", () => withSteps((steps) => steps.filter((step) => step.action !== "solveSortableBoardSortableCaptcha"))],
    ["mixed generic solver", () => withSteps((steps) => [...steps, { action: "solveCaptcha", provider: "capmonster" }])],
    ["paid provider marker", () => withSteps((steps) => steps.map((step) => step.action === "solveSortableBoardSortableCaptcha" ? { ...step, captchaProvider: "capguru" } : step))],
    ["login CAPTCHA lane", () => withSteps((steps) => steps.map((step) => step.action === "verifyFreshAuthenticatedSession" ? { ...step, allowLoginCaptcha: true } : step))],
    ["wrong-host full-action historical route", () => withSteps((steps) => steps.map((step) => step.action === "goto" ? { ...step, url: "https://attacker.example/boardforum/ucp.php?mode=register" } : step))],
    ["wrong-host checkpoint", () => withSteps((steps) => steps.map((step) => step.action === "registrationCheckpoint" ? { ...step, registrationUrl: "https://attacker.example/boardforum/ucp.php?mode=register" } : step))],
    ["session-bearing registration route", () => withSteps((steps) => steps.map((step) => step.action === "goto" ? { ...step, url: `${registrationUrl}&sid=stale` } : step))],
    ["extra registration query", () => withSteps((steps) => steps.map((step) => step.action === "goto" ? { ...step, url: `${registrationUrl}&from=history` } : step))],
    ["non-default port", () => withSteps((steps) => steps.map((step) => step.action === "goto" ? { ...step, url: "https://board-fixture-a.example:444/boardforum/ucp.php?mode=register" } : step))],
    ["URL userinfo", () => withSteps((steps) => steps.map((step) => step.action === "goto" ? { ...step, url: "https://user@board-fixture-a.example/boardforum/ucp.php?mode=register" } : step))],
    ["URL fragment", () => withSteps((steps) => steps.map((step) => step.action === "goto" ? { ...step, url: `${registrationUrl}#history` } : step))],
    ["duplicate navigation", () => withSteps((steps) => [...steps.slice(0, 1), { action: "goto", url: registrationUrl }, ...steps.slice(1)])],
    ["alternate navigation action", () => withSteps((steps) => [...steps, { action: "gotoIfSelectorMissing", url: registrationUrl }])],
    ["extra click", () => withSteps((steps) => [...steps.slice(0, 9), { action: "click", selector: "a[href='/elsewhere']" }, ...steps.slice(9)])],
    ["extra fill", () => withSteps((steps) => [...steps.slice(0, 9), { action: "fill", selector: "input[name='website']", value: "{{targetUrl}}" }, ...steps.slice(9)])],
    ["wrong credential selector", () => withSteps((steps) => steps.map((step) => step.selector === "form#register input[name='email']" ? { ...step, selector: "input[name='email']" } : step))],
    ["wrong credential order", () => withSteps((steps) => {
      const copy = [...steps];
      [copy[5], copy[6]] = [copy[6]!, copy[5]!];
      return copy;
    })],
    ["solve after first credential fill", () => withSteps((steps) => {
      const copy = [...steps];
      [copy[4], copy[5]] = [copy[5]!, copy[4]!];
      return copy;
    })],
    ["activation navigation after checkpoint", () => withSteps((steps) => {
      const copy = [...steps];
      [copy[11], copy[12]] = [copy[12]!, copy[11]!];
      return copy;
    })]
  ])("rejects %s", (_label, makeSchema) => {
    const schema = makeSchema();
    expect(isExactLocalDeterministicRegistrationCaptcha(schema)).toBe(false);
    expect(hasExactRegistrationCaptchaSolver(schema)).toBe(false);
  });
});

function exactSchema() {
  return {
    kind: "playwright_steps",
    probeOnly: true,
    registrationAdapter: "phpbb3_sortable_board_sortable_captcha_v1",
    steps: exactSteps()
  };
}

function withSteps(change: (steps: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) {
  return { ...exactSchema(), steps: change(exactSteps()) };
}

function exactSteps(): Array<Record<string, unknown>> {
  return [
    { action: "goto", url: registrationUrl },
    { action: "acceptSortableBoardRegistrationTerms", timeoutMs: 30_000 },
    { action: "waitForSelector", selector: "form#register", timeoutMs: 30_000 },
    { action: "manualReviewIfSelector", selector: "#phpbb_captcha", errorType: "captcha" },
    { action: "solveSortableBoardSortableCaptcha" },
    { action: "fill", selector: "form#register input[name='username']", value: "{{uniqueUsername}}" },
    { action: "fill", selector: "form#register input[name='email']", value: "{{email}}" },
    { action: "fill", selector: "form#register input[name='new_password']", value: "{{sitePassword}}" },
    { action: "fill", selector: "form#register input[name='password_confirm']", value: "{{sitePassword}}" },
    { action: "click", selector: submitSelector, singleAttempt: true },
    { action: "waitForTimeout", timeoutMs: 3_000 },
    {
      action: "waitForEmailLink",
      urlContains: "board-fixture-a.example/boardforum/ucp.php?mode=activate",
      open: true
    },
    {
      action: "registrationCheckpoint",
      registrationUrl,
      allowLoginAfterRegistration: true,
      allowRegistrationRepair: false
    },
    { action: "verifyFreshAuthenticatedSession" },
    { action: "saveCurrentUrl", saveAs: "profileUrl" },
    { action: "capturePostRegistrationEvidence", maxFields: 40 },
    { action: "screenshot", name: "registration-probe-sortable_board-sortable-captcha" }
  ];
}
