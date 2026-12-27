import { describe, expect, it } from "vitest";
import { classifyHttpError } from "./platform-anonymous-enrichment.service";

describe("research transport diagnostics", () => {
  it.each([
    ["UND_ERR_CONNECT_TIMEOUT", "timeout"], ["ECONNREFUSED", "connection_error"],
    ["ECONNRESET", "connection_error"], ["CERT_HAS_EXPIRED", "tls_error"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls_error"], ["ENOTFOUND", "dns_error"],
  ])("retains nested %s", (code, expected) => {
    expect(classifyHttpError(new Error("fetch failed", { cause: new Error("transport", { cause: { code } }) }))).toBe(expected);
  });
  it("keeps an explicit security rejection separate from transport recovery", () => {
    expect(classifyHttpError(new Error("discovery_dns_not_public"))).toBe("blocked_security");
  });
});
