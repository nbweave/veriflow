import { describe, expect, it } from "vitest";
import {
  importPlaywrightAgentAdapter,
  PLAYWRIGHT_AGENT_ADAPTER_FORMAT,
  validatePlaywrightAgentAdapter
} from "./playwright-agent-adapter";

function validDraft() {
  return {
    format: PLAYWRIGHT_AGENT_ADAPTER_FORMAT,
    source: "playwright_test_agent",
    siteUrl: "https://community.example.test/",
    steps: [
      { action: "goto", url: "https://community.example.test/login" },
      { action: "authenticateWithAssignedCredentials", timeoutMs: 15_000 },
      { action: "openAuthenticatedNavigation", text: "Edit profile", timeoutMs: 5_000 },
      { action: "fill", selector: "textarea[name='bio']", value: "{{description}}" },
      { action: "fill", selector: "input[name='website']", value: "{{targetUrl}}" },
      { action: "click", selector: "button[type='submit']" },
      { action: "saveCurrentUrl", saveAs: "placedUrl" },
      { action: "assertPageContains", value: "{{plainUrl}}" }
    ],
    publicVerification: {
      mode: "anonymous_clean_context",
      publicUrlTemplate: "{{siteUrl}}/members/{{uniqueUsername}}",
      expectedTargetTemplate: "{{targetUrl}}",
      expectedLinkClass: "strict_dofollow"
    }
  };
}

describe("Playwright Agent adapter import bridge", () => {
  it("accepts the attached-attribute action and rejects unsupported fields", () => {
    const accepted = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    accepted.steps.splice(1, 0, {
      action: "assertAttachedAttributeContains",
      selector: "input[name='csrf'][type='hidden']",
      attribute: "type",
      value: "hidden"
    });
    expect(validatePlaywrightAgentAdapter(accepted)).toEqual([]);

    const rejected = structuredClone(accepted);
    rejected.steps[1]!.secret = "unsupported";
    expect(validatePlaywrightAgentAdapter(rejected)).toContain("adapter.steps[1].secret is unsupported");
  });

  it("imports reviewed semantic and frame locators without executable Playwright source", () => {
    const draft = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    draft.steps[3].selector = { kind: "label", value: "Biography" };
    draft.steps[4].selector = {
      kind: "frame",
      frame: { kind: "css", value: "iframe.profile-editor" },
      target: { kind: "placeholder", value: "Website" }
    };
    draft.steps[5].selector = { kind: "role", role: "button", name: "Save profile", exact: true };

    const result = importPlaywrightAgentAdapter(draft);
    expect(result).toMatchObject({
      ok: true,
      adapter: {
        schema: {
          steps: expect.arrayContaining([
            { action: "fill", selector: { kind: "label", value: "Biography" }, value: "{{description}}" },
            {
              action: "fill",
              selector: {
                kind: "frame",
                frame: { kind: "css", value: "iframe.profile-editor" },
                target: { kind: "placeholder", value: "Website" }
              },
              value: "{{targetUrl}}"
            },
            { action: "click", selector: { kind: "role", role: "button", name: "Save profile", exact: true } }
          ])
        }
      }
    });
  });

  it("rejects malformed semantic locators before adapter promotion", () => {
    const draft = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    draft.steps[3].selector = { kind: "role", role: "made-up", name: "Biography", unexpected: true };
    const issues = validatePlaywrightAgentAdapter(draft);
    expect(issues).toContain("adapter.steps[3].selector.unexpected is unsupported");
    expect(issues).toContain("adapter.steps[3].selector.role must be a supported ARIA role");
  });

  it("allows credential templates only in semantic credential controls", () => {
    const accepted = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    accepted.steps.splice(3, 0,
      { action: "fill", selector: { kind: "label", value: "E-mail" }, value: "{{email}}" },
      { action: "fill", selector: { kind: "placeholder", value: "Password" }, value: "{{sitePassword}}" }
    );
    expect(validatePlaywrightAgentAdapter(accepted)).toEqual([]);

    const rejected = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    rejected.steps.splice(3, 0,
      { action: "fill", selector: { kind: "label", value: "Biography" }, value: "{{sitePassword}}" }
    );
    expect(validatePlaywrightAgentAdapter(rejected)).toContain(
      "adapter.steps[3].value cannot use credential template {{sitePassword}} for fill"
    );
  });

  it("classifies a framed credential locator from its target control, not the frame owner", () => {
    const draft = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    draft.steps[3].selector = {
      kind: "frame",
      frame: { kind: "css", value: "iframe#login" },
      target: { kind: "label", value: "Biography" }
    };

    expect(validatePlaywrightAgentAdapter(draft)).toEqual([]);
  });

  it("normalizes a reviewed JSON adapter into the existing playwright_steps DSL", () => {
    const result = importPlaywrightAgentAdapter(validDraft());

    expect(result).toEqual({
      ok: true,
      adapter: {
        format: PLAYWRIGHT_AGENT_ADAPTER_FORMAT,
        source: "playwright_test_agent",
        siteUrl: "https://community.example.test",
        schema: {
          kind: "playwright_steps",
          steps: expect.arrayContaining([
            { action: "goto", url: "{{siteUrl}}/login" },
            { action: "fill", selector: "input[name='website']", value: "{{targetUrl}}" },
            { action: "saveCurrentUrl", saveAs: "placedUrl" },
            { action: "assertPageContains", value: "{{plainUrl}}" }
          ]),
          success: { placedUrl: "{{siteUrl}}/members/{{uniqueUsername}}" }
        },
        publicVerification: {
          mode: "anonymous_clean_context",
          publicUrlTemplate: "{{siteUrl}}/members/{{uniqueUsername}}",
          expectedTargetTemplate: "{{targetUrl}}",
          expectedLinkClass: "strict_dofollow"
        }
      }
    });
  });

  it("rejects raw JavaScript, Codegen locator expressions and executable fields", () => {
    expect(validatePlaywrightAgentAdapter("await page.goto('https://community.example.test')")).toEqual([
      "adapter must be a JSON object; raw Playwright/JavaScript source is not accepted"
    ]);

    const draft = validDraft();
    draft.steps[2] = {
      action: "click",
      selector: "page.getByRole('button', { name: 'Publish' })",
      // @ts-expect-error intentional hostile input
      script: "document.cookie"
    };
    const issues = validatePlaywrightAgentAdapter(draft);
    expect(issues).toContain("adapter.steps[2].script is unsupported");
    expect(issues).toContain("adapter.steps[2].selector contains raw executable Playwright/JavaScript content");
    expect(issues).toContain("adapter.steps[2].script contains raw executable Playwright/JavaScript content");
  });

  it("rejects cookies, storage state, secret keys and password literals", () => {
    const draft = validDraft() as ReturnType<typeof validDraft> & Record<string, unknown>;
    draft.storageState = { cookies: [{ name: "sid", value: "private-session" }] };
    draft.steps.splice(3, 0, {
      action: "fill",
      selector: "input[type='password']",
      value: "hardcoded-password"
    });

    const issues = validatePlaywrightAgentAdapter(draft);
    expect(issues).toContain("adapter.storageState is unsupported");
    expect(issues).toContain("adapter.storageState is forbidden because credentials, cookies and storage state cannot be imported");
    expect(issues).toContain("adapter.storageState.cookies is forbidden because credentials, cookies and storage state cannot be imported");
    expect(issues).toContain("adapter.steps[3].value must use {{sitePassword}} for credential fields; password/token literals are forbidden");
  });

  it("imports only stable solveExtendedCaptcha intent and rejects live challenge fields", () => {
    const accepted = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    accepted.steps.splice(1, 0, {
      action: "solveExtendedCaptcha",
      kind: "geetest_v4",
      provider: "capmonster",
      fallbackEnabled: false,
      timeoutMs: 120_000,
      pollIntervalMs: 5_000,
      optional: true
    });
    expect(validatePlaywrightAgentAdapter(accepted)).toEqual([]);

    const rejected = validDraft() as unknown as { steps: Array<Record<string, unknown>> };
    rejected.steps.splice(1, 0, {
      action: "solveExtendedCaptcha",
      kind: "funcaptcha",
      provider: "capmonster",
      blob: "short-lived-arkose-blob",
      token: "short-lived-token"
    });
    const issues = validatePlaywrightAgentAdapter(rejected);
    expect(issues).toContain("adapter.steps[1].blob is unsupported");
    expect(issues).toContain("adapter.steps[1].token is unsupported");
  });

  it("accepts runtime credentials but not hardcoded account values", () => {
    const accepted = validDraft();
    accepted.steps.splice(3, 0,
      { action: "fill", selector: "input[type='email']", value: "{{email}}" },
      { action: "fill", selector: "input[type='password']", value: "{{sitePassword}}" }
    );
    expect(validatePlaywrightAgentAdapter(accepted)).toEqual([]);

    const rejected = validDraft();
    rejected.steps.splice(3, 0, { action: "fill", selector: "#email", value: "operator@example.org" });
    expect(validatePlaywrightAgentAdapter(rejected)).toContain(
      "adapter.steps[3].value must use {{email}} for e-mail fields; account literals are forbidden"
    );
  });

  it("allows credential templates only in confirmed credential controls", () => {
    const hostilePassword = validDraft();
    hostilePassword.steps[3] = { action: "fill", selector: "textarea[name='bio']", value: "{{sitePassword}}" };
    expect(validatePlaywrightAgentAdapter(hostilePassword)).toContain(
      "adapter.steps[3].value cannot use credential template {{sitePassword}} for fill"
    );

    const hostileEmail = validDraft();
    hostileEmail.steps[3] = { action: "fill", selector: "textarea[name='bio']", value: "{{email}}" };
    expect(validatePlaywrightAgentAdapter(hostileEmail)).toContain(
      "adapter.steps[3].value cannot use credential template {{email}} for fill"
    );

    const hostileLink = validDraft();
    hostileLink.steps[0] = { action: "goto", url: "{{siteUrl}}/redirect?next={{emailLink}}" };
    expect(validatePlaywrightAgentAdapter(hostileLink)).toContain(
      "adapter.steps[0].url cannot use credential template {{emailLink}} for goto"
    );

    const hostileAssertion = validDraft();
    hostileAssertion.steps[7] = { action: "assertPageContains", value: "{{sitePassword}}" };
    expect(validatePlaywrightAgentAdapter(hostileAssertion)).toContain(
      "adapter.steps[7].value cannot use credential template {{sitePassword}} for assertPageContains"
    );

    const hostileArray = validDraft();
    hostileArray.steps[2] = {
      action: "selectOptionIfVisible",
      selector: "select[name='category']",
      preferredValues: ["{{sitePassword}}"]
    } as never;
    expect(validatePlaywrightAgentAdapter(hostileArray)).toContain(
      "adapter.steps[2].preferredValues cannot use credential template {{sitePassword}} for selectOptionIfVisible"
    );
  });

  it("rejects cross-domain navigation and hardcoded target URLs", () => {
    const draft = validDraft();
    draft.steps[0] = { action: "goto", url: "https://evil.example/login" };
    draft.steps[4] = { action: "fill", selector: "input[name='website']", value: "https://customer-target.example/" };

    const issues = validatePlaywrightAgentAdapter(draft);
    expect(issues).toContain("adapter.steps[0].url crosses the adapter domain: evil.example");
    expect(issues).toContain("adapter.steps[4].value contains a hardcoded external/target URL; use a runtime target template");
  });

  it("rejects actions outside the deterministic worker allow-list", () => {
    const draft = validDraft();
    draft.steps[2] = { action: "evaluate", selector: "body", value: "document.cookie" };
    expect(validatePlaywrightAgentAdapter(draft)).toContain("adapter.steps[2].action is unsupported: evaluate");
  });

  it("requires an exact anonymous strict-dofollow public verification contract", () => {
    const { publicVerification: _publicVerification, ...missing } = validDraft();
    expect(validatePlaywrightAgentAdapter(missing)).toContain(
      "adapter.publicVerification is required and must be a JSON object"
    );

    const weak = validDraft();
    weak.publicVerification = {
      mode: "authenticated_session",
      publicUrlTemplate: "https://other.example/post/1",
      expectedTargetTemplate: "https://customer.example",
      expectedLinkClass: "nofollow"
    };
    const issues = validatePlaywrightAgentAdapter(weak);
    expect(issues).toContain("adapter.publicVerification.mode must be anonymous_clean_context");
    expect(issues).toContain("adapter.publicVerification.publicUrlTemplate crosses the adapter domain: other.example");
    expect(issues).toContain("adapter.publicVerification.expectedTargetTemplate must be {{targetUrl}} or {{plainUrl}}");
    expect(issues).toContain("adapter.publicVerification.expectedLinkClass must be strict_dofollow, public_nofollow or non_indexable");
  });

  it("rejects captured public URLs because redirects could leave the adapter domain", () => {
    const draft = validDraft();
    draft.publicVerification.publicUrlTemplate = "{{placedUrl}}";
    expect(validatePlaywrightAgentAdapter(draft)).toContain(
      "adapter.publicVerification.publicUrlTemplate must be an explicit site-local URL template; captured URLs can leave the adapter domain"
    );
  });

  it("rejects target and credential templates inside the public placement URL", () => {
    for (const unsafeTemplate of ["{{targetUrl}}", "{{email}}", "{{sitePassword}}", "{{description}}"] as const) {
      const draft = validDraft();
      draft.publicVerification.publicUrlTemplate = `{{siteUrl}}/profile?next=${unsafeTemplate}`;
      expect(validatePlaywrightAgentAdapter(draft)).toContain(
        `adapter.publicVerification.publicUrlTemplate cannot use runtime target, credential or content template: ${unsafeTemplate}`
      );
    }
  });

  it("rejects unknown runtime templates instead of silently resolving them to empty strings", () => {
    const draft = validDraft();
    draft.steps[3] = { action: "fill", selector: "textarea[name='bio']", value: "{{agentSecret}}" };
    expect(validatePlaywrightAgentAdapter(draft)).toContain(
      "adapter.steps[3].value uses unsupported runtime template: {{agentSecret}}"
    );
  });

  it("rejects redirect parameters that embed a foreign navigation target", () => {
    const draft = validDraft();
    draft.steps[0] = { action: "goto", url: "{{siteUrl}}/redirect?next=https://evil.example/account" };
    expect(validatePlaywrightAgentAdapter(draft)).toContain(
      "adapter.steps[0].url embeds a cross-domain navigation target: evil.example"
    );
  });

  it("requires HTTPS and bounds agent-produced input", () => {
    const http = validDraft();
    http.siteUrl = "http://community.example.test/";
    expect(validatePlaywrightAgentAdapter(http)).toContain("adapter.siteUrl must be a credential-free https origin");

    const oversized = validDraft();
    oversized.steps = Array.from({ length: 81 }, () => ({ action: "assertPageContains", value: "{{plainUrl}}" }));
    expect(validatePlaywrightAgentAdapter(oversized)).toContain("adapter.steps must contain at most 80 steps");
  });

  it.each([
    "https://localhost/",
    "https://api.localhost/",
    "https://127.0.0.1/",
    "https://10.20.30.40/",
    "https://172.16.10.2/",
    "https://192.168.1.10/",
    "https://100.64.10.2/",
    "https://169.254.169.254/",
    "https://224.0.0.1/",
    "https://[::]/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[fc00::1]/",
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://[ff02::1]/"
  ])("rejects syntactically private adapter origin %s", (siteUrl) => {
    const draft = validDraft();
    draft.siteUrl = siteUrl;
    expect(validatePlaywrightAgentAdapter(draft)).toContain(
      "adapter.siteUrl must not use localhost, loopback, private or link-local addressing"
    );
  });

  it("requires the target template in an approved write, not only an assertion", () => {
    const draft = validDraft();
    draft.steps[4] = { action: "fill", selector: "textarea[name='about']", value: "{{description}}" };
    expect(validatePlaywrightAgentAdapter(draft)).toContain(
      "adapter steps must write a runtime placement template through an approved placement action"
    );
  });

  it("rejects literal form content even when an opaque selector hides a credential field", () => {
    const draft = validDraft();
    draft.steps[3] = { action: "fill", selector: "#field-17", value: "Secret123!" };
    expect(validatePlaywrightAgentAdapter(draft)).toContain(
      "adapter.steps[3].value must be composed from runtime templates; literal form content is not importable"
    );
  });
});
