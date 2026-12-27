import { describe, expect, it } from "vitest";
import { planPublicRegistrationContractDisposition } from "./public-registration-contract-disposition";

describe("public registration contract disposition", () => {
  it("retires only candidate outcomes that are final audit failures", () => {
    const result = planPublicRegistrationContractDisposition({
      failed: { reason: "no_exact_form", exactContractProved: false, persisted: 0, transient: false, finalFailure: true },
      browserRetry: { reason: "observer_error", exactContractProved: false, persisted: 0, transient: true, finalFailure: false },
      exact: { reason: null, exactContractProved: true, persisted: 1, transient: false, finalFailure: false }
    });

    expect(result.retirements).toEqual([{
      candidateId: "failed",
      reason: "Excluded from public-registration pool: exact GET-only contract audit found no_exact_form."
    }]);
    expect(result.retryable).toBe(1);
    expect(result.exactContracts).toBe(1);
  });

  it("uses a bounded generic reason when the audit supplied none", () => {
    const result = planPublicRegistrationContractDisposition({
      failed: { reason: null, exactContractProved: false, persisted: 0, transient: false, finalFailure: true }
    });

    expect(result.retirements[0]?.reason).toContain("no executable public-registration contract");
  });
});
