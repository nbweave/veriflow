import { describe, expect, it } from "vitest";
import { PORTAL_FIXTURE_A_DOMAIN, portalfixtureaCleanLoginContract, validatedPortalFixtureACleanLoginContract } from "./portal-clean-login-contract";

describe("PortalFixtureA Phase 3D static clean-login contract", () => {
  it("is a validated exact, login-only contract with bounded CAPTCHA stop mapping", () => {
    const contract = validatedPortalFixtureACleanLoginContract();
    expect(contract.domain).toBe(PORTAL_FIXTURE_A_DOMAIN);
    expect(contract.adapterType).toBe("exact");
    expect(contract.capabilities).toEqual(["login"]);
    expect(contract.loginFlow?.captchaStopSelectors).toHaveLength(1);
    expect(contract.loginFlow?.timeoutMs).toBeLessThanOrEqual(60_000);
  });
  it("does not contain execution outside the reviewed static login subset", () => {
    expect(portalfixtureaCleanLoginContract.flows).toEqual({});
    expect(JSON.stringify(portalfixtureaCleanLoginContract)).not.toMatch(/evaluate|rawJavaScript|shell|script|command/i);
  });
});
