import { describe, expect, it, vi } from "vitest";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";

/**
 * Decision Q8 (read compatibility, served adapter rows): recordVerificationArtifactIssued refuses a shape its context does
 * not admit before its ISSUED transaction. An ordinary KNOWN context admits fewer than both shapes only under a stored
 * served declaration, and that refusal carries the served KNOWN name VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN; the
 * candidate route and an activation context keep their codes. The context read is the only transaction that answers
 * here (synthetic values; no database), so a second transaction would be the ISSUED write the refusal must prevent.
 */
function repositoryFor(context: Record<string, unknown>) {
  const transaction = vi.fn(async () => context);
  return { transaction, repository: new PrismaPlacementFulfillmentRepository({ $transaction: transaction } as never, {} as never, {} as never) };
}
const base = { runId: "run-1", fulfillmentRef: "fulfillment-1" };
const ACTIVATION = { authorizationId: "record-1", domain: "site.test", mailWaitWorkRef: null };

describe("recordVerificationArtifactIssued: the refusal for a shape the context does not admit (decision Q8)", () => {
  it.each([
    ["an ordinary KNOWN context that proved only the magic link, for a code", { route: "KNOWN", admittedShapes: ["MAGIC_LINK"] }, "OTP", "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN"],
    ["an ordinary KNOWN context that proved only the code, for a link", { route: "KNOWN", admittedShapes: ["OTP"] }, "URL", "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN"],
    ["an ordinary KNOWN context that proved nothing", { route: "KNOWN", admittedShapes: [] }, "URL", "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN"],
    ["a candidate that declared only the magic link, for a code", { route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"] }, "OTP", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED"],
    ["a candidate that declared nothing", { route: "CANDIDATE", admittedShapes: [] }, "URL", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED"],
    ["a KNOWN-route activation, for a code", { route: "KNOWN", admittedShapes: ["MAGIC_LINK"], activation: ACTIVATION }, "OTP", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED"],
    ["a candidate-route activation, for a code", { route: "CANDIDATE", admittedShapes: ["MAGIC_LINK"], activation: ACTIVATION }, "OTP", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED"],
  ] as const)("%s (context %j): an issue of kind %s is refused with %s and writes nothing", async (_label, context, kind, code) => {
    const { repository, transaction } = repositoryFor({ ...base, ...context });
    await expect(repository.recordVerificationArtifactIssued("work_1", "worker_one", "a".repeat(24), kind)).rejects.toMatchObject({ status: 409, message: code });
    // Only the context read ran: no ISSUED transaction.
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
