import { describe, expect, it } from "vitest";
import { classifyErrorType, classifyScenarioFailure } from "./retry-policy";

describe("scenario retry policy", () => {
  it("classifies timeout and network errors as retryable by default", () => {
    expect(classifyScenarioFailure(new Error("TimeoutError: locator timed out"), "playwright_steps:2:click")).toEqual({
      errorType: "timeout",
      retryable: true
    });
    expect(classifyScenarioFailure(new Error("net::ERR_CONNECTION_RESET"), "playwright_steps:1:goto")).toEqual({
      errorType: "network",
      retryable: true
    });
  });

  it("keeps selector validation errors non-retryable unless policy allows them", () => {
    expect(classifyScenarioFailure(new Error("selector #publish not found"), "playwright_steps:4:click")).toEqual({
      errorType: "validation",
      retryable: false
    });
    expect(
      classifyScenarioFailure(new Error("selector #publish not found"), "playwright_steps:4:click", {
        retryableStages: ["playwright_steps:4:*"]
      })
    ).toEqual({
      errorType: "validation",
      retryable: true
    });
  });

  it("lets non-retryable policy override default retryable types", () => {
    expect(
      classifyScenarioFailure(new Error("TimeoutError: captcha widget timed out"), "playwright_steps:5:waitForSelector", {
        nonRetryableErrorTypes: ["captcha", "timeout"]
      })
    ).toEqual({
      errorType: "captcha",
      retryable: false
    });
  });

  it("maps common error messages to stable error types", () => {
    expect(classifyErrorType(new Error("HTTP 429 Too Many Requests"))).toBe("rate_limited");
    expect(classifyErrorType(new Error("HTTP 403 Forbidden"))).toBe("auth");
    expect(classifyErrorType(new Error("Unexpected DOM state"))).toBe("scenario_runtime");
  });

  it("honors typed step errors unless policy overrides them", () => {
    const error = { errorType: "manual_review", retryable: false };

    expect(classifyScenarioFailure(error, "playwright_steps:3:manualReview")).toEqual({
      errorType: "manual_review",
      retryable: false
    });
    expect(
      classifyScenarioFailure(error, "playwright_steps:3:manualReview", {
        retryableErrorTypes: ["manual_review"]
      })
    ).toEqual({
      errorType: "manual_review",
      retryable: true
    });
  });
});
