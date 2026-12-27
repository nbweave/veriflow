import { describe, expect, it, vi } from "vitest";
import { siteRegistrationAttemptGateFailureTx } from "./registration-attempt-ledger";

describe("durable Site registration-attempt ledger", () => {
  it("allows a Site with no prior registration job", async () => {
    const tx = { job: { findFirst: vi.fn().mockResolvedValue(null) } };
    await expect(siteRegistrationAttemptGateFailureTx(tx as never, {
      siteId: "site-1",
      candidate: { id: "candidate-1", analysis: {} },
      retryRequested: false
    })).resolves.toBeNull();
  });

  it("allows only the same failed candidate to retry its referenced latest job", async () => {
    const tx = {
      job: {
        findFirst: vi.fn().mockResolvedValue({
          id: "job-1",
          status: "dead_letter",
          selectionReason: "scenario_smoke:scenario-1;registration_probe:candidate-1"
        })
      }
    };
    const analysis = {
      registrationProbe: { status: "failed", jobId: "job-1" },
      sitePreparation: { registration: { status: "registration_failed", jobId: "job-1" } }
    };

    await expect(siteRegistrationAttemptGateFailureTx(tx as never, {
      siteId: "site-1",
      candidate: { id: "candidate-1", analysis },
      retryRequested: true
    })).resolves.toBeNull();
  });

  it.each(["succeeded", "queued", "running", "retrying", "cancelled"])(
    "never trusts stale failed analysis while the durable job is %s",
    async (status) => {
      const tx = {
        job: {
          findFirst: vi.fn().mockResolvedValue({
            id: "job-1",
            status,
            selectionReason: "scenario_smoke:scenario-1;registration_probe:candidate-1",
            createdAt: new Date("2026-07-22T16:00:00.000Z")
          })
        }
      };
      await expect(siteRegistrationAttemptGateFailureTx(tx as never, {
        siteId: "site-1",
        candidate: {
          id: "candidate-1",
          analysis: { registrationProbe: { status: "failed", jobId: "job-1" } }
        },
        retryRequested: true
      })).resolves.toContain("durable registration attempt");
    }
  );

  it("treats a legacy mislabeled probeOnly smoke as a durable Site attempt", async () => {
    const ordinaryScenarios = Array.from({ length: 50 }, (_, index) => ({
      id: `ordinary-scenario-${index}`,
      schema: { kind: "playwright_steps" }
    }));
    const tx = {
      job: {
        findFirst: vi.fn().mockResolvedValue({
          id: "legacy-job",
          status: "dead_letter",
          selectionReason: "scenario_smoke:legacy-probe-scenario",
          createdAt: new Date("2026-07-22T15:00:00.000Z")
        })
      },
      siteScenario: {
        findMany: vi.fn().mockResolvedValue([
          ...ordinaryScenarios,
          {
            id: "legacy-probe-scenario",
            schema: { kind: "playwright_steps", probeOnly: true }
          }
        ])
      }
    };

    await expect(siteRegistrationAttemptGateFailureTx(tx as never, {
      siteId: "site-1",
      candidate: { id: "fresh-candidate", analysis: {} },
      retryRequested: false
    })).resolves.toContain("durable registration attempt");
    expect(tx.job.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([
          { selectionReason: { contains: "scenario_smoke:legacy-probe-scenario" } }
        ])
      })
    }));
    expect(tx.job.findFirst.mock.calls[0]?.[0]).not.toHaveProperty("take");
  });

  it.each([
    ["ordinary confirmation", false, "candidate-1", "job-1"],
    ["a replacement candidate", true, "candidate-2", "job-1"],
    ["a forged or stale job reference", true, "candidate-1", "job-other"],
    ["a reset candidate analysis", true, "candidate-1", null]
  ])("blocks %s after a durable Site attempt", async (_label, retryRequested, candidateId, referencedJobId) => {
    const tx = {
      job: {
        findFirst: vi.fn().mockResolvedValue({
          id: "job-1",
          status: "dead_letter",
          selectionReason: "scenario_smoke:scenario-1;registration_probe:candidate-1"
        })
      }
    };
    const analysis = referencedJobId
      ? { registrationProbe: { status: "failed", jobId: referencedJobId } }
      : {};

    await expect(siteRegistrationAttemptGateFailureTx(tx as never, {
      siteId: "site-1",
      candidate: { id: candidateId, analysis },
      retryRequested
    })).resolves.toContain("durable registration attempt");
  });
});
