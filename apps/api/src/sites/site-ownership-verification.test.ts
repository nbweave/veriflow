import { describe, expect, it, vi } from "vitest";
import {
  hashOwnershipValue,
  ownershipProofPayload,
  verifyOwnershipProof
} from "./site-ownership-verification";

const challenge = {
  id: "challenge-12345678",
  hostAscii: "www.authorized-domain.com",
  expectedValueHash: ""
};
const payload = ownershipProofPayload({
  id: challenge.id,
  scope: ["content:publish", "automation:execute"],
  publicNonce: "nonce-1234567890"
});

describe("site ownership proof verification", () => {
  it("joins DNS TXT chunks and accepts only the exact bound payload", async () => {
    const split = Math.floor(payload.length / 2);
    const result = await verifyOwnershipProof({
      ...challenge,
      expectedValueHash: hashOwnershipValue(payload)
    }, {
      resolveTxtRecords: vi.fn().mockResolvedValue([[payload.slice(0, split), payload.slice(split)]])
    });

    expect(result).toMatchObject({ verified: true, method: "dns_txt", reason: "dns_txt_verified" });
  });

  it("falls back to the exact HTTPS well-known proof without redirects", async () => {
    const fetchHttpsText = vi.fn().mockResolvedValue({ status: 200, body: `${payload}\n` });
    const result = await verifyOwnershipProof({
      ...challenge,
      expectedValueHash: hashOwnershipValue(payload)
    }, {
      resolveTxtRecords: vi.fn().mockRejectedValue(Object.assign(new Error("not found"), { code: "ENODATA" })),
      fetchHttpsText
    });

    expect(fetchHttpsText).toHaveBeenCalledWith(new URL(
      `https://${challenge.hostAscii}/.well-known/veriflow-site-verification/${challenge.id}.txt`
    ));
    expect(result).toMatchObject({ verified: true, method: "http_well_known" });
  });

  it("fails closed when neither observation matches", async () => {
    const result = await verifyOwnershipProof({
      ...challenge,
      expectedValueHash: hashOwnershipValue(payload)
    }, {
      resolveTxtRecords: vi.fn().mockResolvedValue([["wrong"]]),
      fetchHttpsText: vi.fn().mockResolvedValue({ status: 302, body: payload })
    });

    expect(result).toMatchObject({ verified: false });
    expect(result.reason).toContain("http_status_302");
  });

  it("rejects conflicting owner TXT values even when one value matches", async () => {
    const result = await verifyOwnershipProof({
      ...challenge,
      expectedValueHash: hashOwnershipValue(payload)
    }, {
      resolveTxtRecords: vi.fn().mockResolvedValue([[payload], ["veriflow-owner=conflict"]]),
      fetchHttpsText: vi.fn().mockResolvedValue({ status: 404, body: "" })
    });

    expect(result.verified).toBe(false);
    expect(result.reason).toContain("dns_txt_conflicting_values");
  });
});
