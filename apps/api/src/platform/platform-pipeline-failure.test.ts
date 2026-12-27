import { describe, expect, it } from "vitest";
import { projectPipelineFailure } from "./platform-pipeline-failure";

describe("pipeline failure projection", () => {
  it("separates reconciliation uncertainty from route learning", () => {
    expect(projectPipelineFailure("reconciliation:login_submit:effect_absent", "INTERNAL_ERROR")).toEqual({
      schemaVersion: "pipeline-failure/v1",
      category: "MUTATION_RECONCILIATION",
      reasonCode: "reconciliation:login_submit:effect_absent",
      continuation: "OPERATOR_REQUIRED",
    });
  });

  it("classifies captcha compatibility and transient runtime failures", () => {
    expect(projectPipelineFailure("captcha-provider-unsupported", "UNSUPPORTED")).toMatchObject({ category: "CAPTCHA", continuation: "LEARN_NEW_ROUTE" });
    expect(projectPipelineFailure("browser-navigation-timeout", "INTERNAL_ERROR")).toMatchObject({ category: "RUNTIME", continuation: "RETRY_AUTOMATICALLY" });
  });

  it("has no failure for a successful attempt", () => {
    expect(projectPipelineFailure(null, "VERIFIED_PUBLIC")).toBeNull();
  });
});
