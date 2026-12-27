import { describe, expect, it } from "vitest";
import { redactSensitiveText, redactSensitiveValue, sanitizeReportText } from "./redaction";

const CANARIES = {
  token: "CANARY_BEARER_TOKEN_987654321",
  password: "CANARY_PASSWORD_987654321",
  email: "canary.person+report@example.com",
  proxyPassword: "CANARY_PROXY_PASSWORD_987654321",
  apiKey: "sk-proj-CANARYAPIKEY987654321"
};

describe("sensitive data redaction", () => {
  it("redacts credentials, tokens, API keys, email addresses, proxy auth and stack frames", () => {
    const input = [
      `Authorization: Bearer ${CANARIES.token}`,
      `password=${CANARIES.password}`,
      `email=${CANARIES.email}`,
      `proxy=http://proxy-user:${CANARIES.proxyPassword}@proxy.example:8080`,
      `api_key=${CANARIES.apiKey}`,
      "Error: request failed",
      "    at publish (/app/src/publish.ts:42:7)",
      "    at async main (/Users/operator/veriflow/main.ts:9:3)"
    ].join("\n");

    const redacted = redactSensitiveText(input);
    for (const canary of Object.values(CANARIES)) expect(redacted).not.toContain(canary);
    expect(redacted).toContain("[REDACTED_EMAIL]");
    expect(redacted).toContain("[REDACTED_STACK_TRACE]");
    expect(redacted).not.toContain("/app/src/publish.ts");
  });

  it("recursively redacts sensitive object keys and text values", () => {
    const redacted = redactSensitiveValue({
      email: CANARIES.email,
      credentials: { password: CANARIES.password, apiKey: CANARIES.apiKey },
      diagnostic: `contact ${CANARIES.email}`,
      proxy: { host: "proxy.example", password: CANARIES.proxyPassword }
    });
    const serialized = JSON.stringify(redacted);

    for (const canary of Object.values(CANARIES)) expect(serialized).not.toContain(canary);
    expect(serialized).toContain("[REDACTED]");
  });

  it("preserves non-secret acceptance fields containing the word passed", () => {
    expect(redactSensitiveValue({
      passed: 11,
      bypassed: false,
      coreLivePathPassed: true,
      password: CANARIES.password,
      passwordHash: CANARIES.password,
      passcode: CANARIES.password
    })).toEqual({
      passed: 11,
      bypassed: false,
      coreLivePathPassed: true,
      password: "[REDACTED]",
      passwordHash: "[REDACTED]",
      passcode: "[REDACTED]"
    });
  });

  it("bounds report text after redaction", () => {
    const output = sanitizeReportText(`password=${CANARIES.password} ${"x".repeat(1_000)}`, 80);
    expect(output).not.toContain(CANARIES.password);
    expect(output.length).toBe(80);
  });

  it("neutralizes spreadsheet formula prefixes", () => {
    expect(sanitizeReportText("=HYPERLINK(\"https://attacker.example\")")).toBe("'=HYPERLINK(\"https://attacker.example\")");
  });
});
