import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  liveRegistrationFeedbackMessages,
  liveRegistrationValidityIssues,
  repairSprint500RuntimeRegistrationMap
} from "./sprint500-runtime-registration-repair";
import type { Sprint500RegistrationMap } from "./sprint500-registration-executor";

describe("Sprint500 runtime registration repair", () => {
  it("replaces stale selectors and stale dynamic controls with the live snapshot", async () => {
    const evaluate = vi.fn(async () => ({
      version: 1,
      fields: {
        email: { selector: "#live-email", source: "detected", kind: "email" },
        password: { selector: "#live-password", source: "detected", kind: "password" },
        passwordConfirmation: { selector: "#confirm-password", source: "detected", optional: true },
        username: { selector: "#live-username", source: "detected", optional: true }
      },
      submit: { selector: "#live-submit", source: "detected" },
      additionalFields: [
        {
          name: "country",
          kind: "select",
          selector: "#country",
          source: "detected",
          value: "US",
          valueSource: "literal",
          inputMode: "select"
        }
      ],
      requiredCheckboxes: [{ selector: "#terms", source: "detected" }],
      captcha: null,
      captchaDetectedKind: null,
      unresolvedRequiredControls: []
    }));
    const warnings: string[] = [];
    const stored = registrationMap();
    stored.additionalFields = [{
      name: "legacy_field",
      selector: "#stale-dynamic-field",
      source: "detected",
      inputMode: "fill",
      value: "stale"
    }];
    stored.requiredCheckboxes = [{
      selector: "#stale-checkbox",
      source: "detected"
    }];
    const repaired = await repairSprint500RuntimeRegistrationMap(
      { evaluate } as unknown as Page,
      stored,
      warnings
    );

    expect(repaired.map).toMatchObject({
      fields: {
        email: { selector: "#live-email" },
        password: { selector: "#live-password" },
        username: { selector: "#live-username" },
        passwordConfirmation: { selector: "#confirm-password" }
      },
      submit: { selector: "#live-submit" },
      additionalFields: [{ selector: "#country", inputMode: "select" }],
      requiredCheckboxes: [{ selector: "#terms" }]
    });
    expect(repaired.map.additionalFields).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ selector: "#stale-dynamic-field" })
    ]));
    expect(repaired.map.requiredCheckboxes).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ selector: "#stale-checkbox" })
    ]));
    expect(warnings).toEqual(expect.arrayContaining([
      expect.stringContaining("email #stored-email -> #live-email"),
      expect.stringContaining("submit #stored-submit -> #live-submit")
    ]));
  });

  it("returns live browser validation and feedback messages", async () => {
    const evaluate = vi.fn()
      .mockResolvedValueOnce(["country:Please select an item"])
      .mockResolvedValueOnce(["Username already exists"]);
    const page = { evaluate } as unknown as Page;

    await expect(liveRegistrationValidityIssues(page, "#submit")).resolves.toEqual([
      "country:Please select an item"
    ]);
    await expect(liveRegistrationFeedbackMessages(page, "#submit")).resolves.toEqual([
      "Username already exists"
    ]);
  });

  it("waits for a late SPA form before declaring that registration is absent", async () => {
    const missing = {
      version: 1,
      fields: { email: null, password: null, passwordConfirmation: null, username: null },
      submit: null,
      additionalFields: [],
      requiredCheckboxes: [],
      captcha: null,
      captchaDetectedKind: null,
      unresolvedRequiredControls: ["registration_form_not_found"]
    };
    const live = {
      ...missing,
      fields: {
        email: { selector: "#late-email", source: "detected", kind: "email" },
        password: { selector: "#late-password", source: "detected", kind: "password" },
        passwordConfirmation: null,
        username: null
      },
      submit: { selector: "#late-submit", source: "detected" },
      unresolvedRequiredControls: []
    };
    const evaluate = vi.fn()
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(live);
    const waitForTimeout = vi.fn(async () => undefined);

    const result = await repairSprint500RuntimeRegistrationMap(
      { evaluate, waitForTimeout } as unknown as Page,
      registrationMap(),
      []
    );

    expect(waitForTimeout).toHaveBeenCalledTimes(2);
    expect(result.map.fields.email?.selector).toBe("#late-email");
    expect(result.unresolvedRequiredControls).toEqual([]);
  });

  it("drops stale optional controls and replaces an outdated CAPTCHA contract with live data", async () => {
    const evaluate = vi.fn(async () => ({
      version: 1,
      fields: {
        email: { selector: "#email", source: "detected", kind: "email" },
        password: { selector: "#password", source: "detected", kind: "password" },
        passwordConfirmation: null,
        username: null
      },
      submit: { selector: "#submit", source: "detected" },
      additionalFields: [],
      requiredCheckboxes: [],
      captcha: {
        kind: "hcaptcha",
        siteKey: "live-site-key",
        responseSelector: "textarea[name='h-captcha-response']",
        source: "detected"
      },
      captchaDetectedKind: "hcaptcha",
      unresolvedRequiredControls: []
    }));
    const stored = registrationMap();
    stored.fields.username = { selector: "#stale-checkbox", source: "detected", optional: true };
    stored.captcha = {
      kind: "hcaptcha",
      siteKey: "stale-site-key",
      responseSelector: "textarea[name='h-captcha-response']"
    };

    const result = await repairSprint500RuntimeRegistrationMap(
      { evaluate } as unknown as Page,
      stored,
      []
    );

    expect(result.map.fields.username).toBeUndefined();
    expect(result.map.captcha).toMatchObject({
      kind: "hcaptcha",
      siteKey: "live-site-key"
    });
  });
});

function registrationMap(): Sprint500RegistrationMap {
  return {
    version: 1,
    mode: "registration",
    registrationUrl: "https://site.example/register",
    fields: {
      email: { selector: "#stored-email", source: "detected" },
      password: { selector: "#stored-password", source: "detected" }
    },
    submit: { selector: "#stored-submit", source: "detected" },
    blockers: []
  };
}
