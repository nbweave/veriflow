import { afterEach, describe, expect, it } from "vitest";
import { PlatformDslRuntime, agentAllowedHosts, agentFormEvidenceIdentity, agentValidationResolution, type AgentValidationResolution } from "./platform-dsl-runtime";
import { deriveAgentAdmissibleActions } from "./platform-agent-workflow";
import { assessRegistrationPrefill, assessRegistrationSurface } from "./platform-registration-progress";
import { assessStructuredPlacement } from "./platform-structured-placement";
import { fixtureContract } from "./testing/deterministic-canary-contract";
import { startDeterministicCanaryFixture, type DeterministicCanaryFixture } from "./testing/deterministic-canary-fixture";

describe("agent typed tools on the canonical DSL Playwright runtime", { timeout: 15_000 }, () => {
  let fixture: DeterministicCanaryFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it.each([
    ["www.example.test", ["example.test", "www.example.test"]],
    ["example.test", ["example.test", "www.example.test"]]
  ])("allows only the canonical bare/www set for %s", (currentHost, expected) => {
    expect(agentAllowedHosts("example.test", currentHost)).toEqual(expected);
  });

  it.each(["evil.example.test", "other.test"])("rejects non-canonical host %s", (currentHost) => {
    expect(() => agentAllowedHosts("example.test", currentHost)).toThrow("Start host is outside the domain boundary");
  });

  it("observes semantic controls and registers without exposing secret values", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const runtime = new PlatformDslRuntime();
    const session = await runtime.openAgentSession({
      domain: url.hostname,
      startUrl: `${fixture.baseUrl}/register`,
      resolveValue: async (ref) => ({ EMAIL: "agent@fixture.invalid", LOGIN_IDENTIFIER: "agent@fixture.invalid", EMAIL_VERIFICATION_CODE: "483921", PASSWORD: "Fixture!Password123", PASSWORD_CONFIRMATION: "Fixture!Password123", USERNAME: "agent", PROFILE_ADDRESS: "agent", WEBSITE: "https://target.invalid", DISPLAY_NAME: "Agent" })[ref]
    });
    try {
      const before = await session.observe({ stage: "OBSERVING", previousAction: null, previousResult: null });
      const controls = [...before.forms.flatMap((form) => form.controls), ...before.actions];
      const email = controls.find((control) => control.label === "Email")!;
      const password = controls.find((control) => control.label === "Password")!;
      const submit = controls.find((control) => control.label === "Register")!;

      await session.execute({ tool: "FILL", controlId: email.id, valueRef: "EMAIL" });
      await session.execute({ tool: "FILL", controlId: password.id, valueRef: "PASSWORD" });
      const submitResult = await session.execute({ tool: "CLICK", controlId: submit.id });
      const after = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CLICK", controlId: submit.id }, previousResult: submitResult });

      expect(JSON.stringify(before)).not.toContain("agent@fixture.invalid");
      expect(JSON.stringify(before)).not.toContain("Fixture!Password123");
      expect(after.relevantText.some((text) => text.includes("Check your email"))).toBe(true);
      expect(submitResult).toMatchObject({ ok: true, registrationSubmitTransition: { submitCompleted: true, responseStatusClass: "2XX", redirectOccurred: false, finalPath: "/register" } });
      expect(JSON.stringify(submitResult)).not.toMatch(/cookie|agent@fixture\.invalid|Fixture!Password123/i);
      expect(fixture.diagnostics().registrations).toBe(1);
      expect(session.metrics()).toMatchObject({ browserContexts: 1, navigations: 2, registrationSubmissions: 1, captchaSolves: 0, mailboxWaits: 0 });
    } finally {
      await session.close();
    }
  });

  it("executes catalog-grounded SELECT_OPTION and radio CHECK before one POST", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({
      domain: url.hostname,
      startUrl: `${fixture.baseUrl}/registration-typed-controls`,
      resolveValue: async () => "typed@fixture.invalid"
    });
    try {
      const initial = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const controls = initial.forms[0]!.controls;
      const byRole = (role: string) => controls.find((control) => control.semanticRole === role)!;
      const byLabel = (label: string) => controls.find((control) => control.label === label)!;
      const catalog = deriveAgentAdmissibleActions(initial);

      expect(catalog).toContainEqual(expect.objectContaining({ tool: "SELECT_OPTION", controlId: byRole("COUNTRY").id }));
      expect(catalog).toContainEqual(expect.objectContaining({ tool: "CHECK", controlId: byLabel("Business Category").id }));
      await session.execute({ tool: "FILL", controlId: byRole("EMAIL").id, valueRef: "EMAIL" });
      await session.execute({ tool: "SELECT_OPTION", controlId: byRole("COUNTRY").id });
      await session.execute({ tool: "CHECK", controlId: byLabel("Business Category").id });
      await session.execute({ tool: "CHECK", controlId: byLabel("Accept terms").id });
      const ready = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CHECK", controlId: byLabel("Accept terms").id }, previousResult: { ok: true, code: "COMPLETED" } });
      expect(ready.forms[0]!.progress).toMatchObject({ requiredControls: 4, satisfiedRequiredControls: 4, formReadyForSubmit: true });

      const submitResult = await session.execute({ tool: "CLICK", controlId: ready.forms[0]!.controls.find((control) => control.type === "submit")!.id });
      expect(submitResult).toMatchObject({ ok: true, registrationSubmitTransition: { dispatch: "REQUEST_DISPATCHED", responseStatusClass: "2XX" } });
      expect(session.metrics().registrationSubmissions).toBe(1);
      expect(fixture.diagnostics().registrations).toBe(1);
    } finally { await session.close(); }
  });

  it("does not count a GET form submit as a registration submission", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({
      domain: url.hostname,
      startUrl: `${fixture.baseUrl}/search`,
      resolveValue: async () => "unused"
    });
    try {
      const observation = await session.observe({ stage: "OBSERVING", previousAction: null, previousResult: null });
      const submit = observation.actions.find((control) => control.label === "Go")!;

      await session.execute({ tool: "CLICK", controlId: submit.id });

      expect(session.metrics()).toMatchObject({ navigations: 2, registrationSubmissions: 0, loginAttempts: 0, placementWrites: 0 });
    } finally {
      await session.close();
    }
  });

  it("executes a generic accountless publishing form through runtime-compatible semantics", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl); const target = "https://target.invalid/";
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/generic-publishing`, resolveValue: async () => target });
    try {
      const initial = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const content = initial.forms[0]!.controls.find((control) => control.name === "text")!;
      expect(initial).toMatchObject({ pageType: "PROFILE", forms: [expect.objectContaining({ semanticRole: "PROFILE" })] });
      expect(content.semanticRole).toBe("WEBSITE");
      expect(initial.forms[0]!.controls.find((control) => control.name === "url")?.semanticRole).toBe("UNKNOWN");
      expect(deriveAgentAdmissibleActions(initial)).toContainEqual(expect.objectContaining({ tool: "FILL", controlId: content.id, valueRef: "WEBSITE" }));

      const fill = await session.execute({ tool: "FILL", controlId: content.id, valueRef: "WEBSITE" });
      const ready = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: content.id, valueRef: "WEBSITE" }, previousResult: fill });
      const commit = deriveAgentAdmissibleActions(ready).find((action) => action.tool === "CLICK");
      if (!commit || commit.tool !== "CLICK") throw new Error("generic publishing commit missing");
      expect(ready.forms[0]!.controls.find((control) => control.id === commit.controlId)).toMatchObject({ kind: "button", label: "Go", semanticRole: "UNKNOWN" });

      const result = await session.execute(commit);
      expect(result).toMatchObject({ ok: true, placementPersistence: { status: "PROVEN", exactTargetCount: 1, finalPath: "/generic-publishing/public" }, mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: true, placementCounterDelta: 1 } });
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: target });
    } finally { await session.close(); }
  });

  it("blocks typed mutations and native non-GET requests after authenticated read-only mode begins", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-add`, resolveValue: async () => "https://blocked.invalid" });
    try {
      const observed = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const group = assessStructuredPlacement(observed).group!;
      const mutatingButton = observed.forms.flatMap((form) => form.controls).find((control) => control.capabilities.click)!;
      await session.enterAuthenticatedReadOnlyMode?.();

      await expect(session.execute({ tool: "FILL", controlId: group.urlControl.id, valueRef: "WEBSITE" })).resolves.toMatchObject({ ok: false, code: "AUTHENTICATED_READONLY_MUTATION_BLOCKED", browserMutation: false });
      await expect(session.execute({ tool: "CLICK", controlId: mutatingButton.id })).resolves.toMatchObject({ ok: false, code: "AUTHENTICATED_READONLY_MUTATION_BLOCKED", browserMutation: false });
      await expect(session.execute({ tool: "NAVIGATE", url: `${fixture.baseUrl}/readonly-native-post` })).resolves.toMatchObject({ ok: true });
      await session.observe({ stage: "PLACING", previousAction: { tool: "NAVIGATE", url: `${fixture.baseUrl}/readonly-native-post` }, previousResult: { ok: true, code: "COMPLETED" } });

      expect(fixture.diagnostics().placementSubmissions).toBe(0);
      expect(fixture.diagnostics().structuredWebsite).toBeUndefined();
      expect(session.metrics()).toMatchObject({ registrationSubmissions: 0, placementWrites: 0 });
    } finally { await session.close(); }
  });

  it.each([
    ["/signup", "REGISTRATION"],
    ["/sign-up", "REGISTRATION"],
    ["/login", "LOGIN"]
  ] as const)("classifies %s as %s with registration precedence over password markup", async (path, pageType) => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}${path}`, resolveValue: async () => "unused" });
    try {
      const observed = await session.observe({ stage: "OBSERVING", previousAction: null, previousResult: null });
      expect(observed.pageType).toBe(pageType);
    } finally { await session.close(); }
  });

  it("selects only the login form on a mixed page and ignores a sibling signup CAPTCHA", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/mixed-auth`, resolveValue: async (ref) => ref === "PASSWORD" ? "wrong-password" : "missing@fixture.invalid" });
    try {
      const observed = await session.observe({ stage: "LOGGING_IN", previousAction: null, previousResult: null });
      const login = observed.forms.find((form) => form.semanticRole === "LOGIN")!;
      const signup = observed.forms.find((form) => form.semanticRole === "REGISTRATION")!;
      const catalog = deriveAgentAdmissibleActions(observed);

      expect(observed).toMatchObject({ pageType: "REGISTRATION", activeBusinessForm: { formId: login.id, semanticRole: "LOGIN", blockers: [], ignoredFormIds: [signup.id] }, pageBlockers: [], captcha: { state: "PRESENT", formIds: [signup.id], pageGlobal: false } });
      expect(JSON.stringify(catalog)).not.toMatch(new RegExp(signup.controls.map((control) => control.id).join("|")));
      expect(catalog).toEqual(expect.arrayContaining(login.controls.flatMap((control) => control.semanticRole === "EMAIL" ? [{ tool: "FILL", controlId: control.id, valueRef: "EMAIL", formId: login.id }] : control.semanticRole === "PASSWORD" ? [{ tool: "FILL", controlId: control.id, valueRef: "PASSWORD", formId: login.id }] : control.type === "submit" ? [{ tool: "CLICK", controlId: control.id, formId: login.id }] : [])));

      const byRole = (role: string) => login.controls.find((control) => control.semanticRole === role)!;
      await session.execute({ tool: "FILL", controlId: byRole("EMAIL").id, valueRef: "EMAIL" });
      await session.execute({ tool: "FILL", controlId: byRole("PASSWORD").id, valueRef: "PASSWORD" });
      const result = await session.execute({ tool: "CLICK", controlId: login.controls.find((control) => control.type === "submit")!.id });
      expect(result).toMatchObject({ ok: true, mutation: { mutationIntent: "LOGIN_SUBMIT", dispatched: true, loginCounterDelta: 1, registrationCounterDelta: 0, placementCounterDelta: 0 } });
      expect(session.metrics()).toMatchObject({ loginAttempts: 1, registrationSubmissions: 0 });
    } finally { await session.close(); }
  });

  it("captures only secret-safe causal session delta for one successful fresh login", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl); const runtime = new PlatformDslRuntime(); const contract = fixtureContract(url);
    const registration = await runtime.execute({ contract, flow: contract.flows.register!, values: { email: "auth-delta@fixture.invalid", password: "Fixture!Password123" }, stage: "registration" });
    await runtime.execute({ contract, flow: { actions: [{ type: "goto", url: registration.extracts.verificationUrl }, ...contract.flows.verifyEmail!.actions] }, values: {}, stage: "verification" });
    const session = await runtime.openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/login`, resolveValue: async (ref) => ref === "PASSWORD" ? "Fixture!Password123" : "auth-delta@fixture.invalid" });
    try {
      const before = await session.observe({ stage: "LOGGING_IN", previousAction: null, previousResult: null });
      const login = before.forms.find((form) => form.semanticRole === "LOGIN")!;
      await session.execute({ tool: "FILL", controlId: login.controls.find((control) => control.semanticRole === "EMAIL")!.id, valueRef: "EMAIL" });
      await session.execute({ tool: "FILL", controlId: login.controls.find((control) => control.semanticRole === "PASSWORD")!.id, valueRef: "PASSWORD" });
      const result = await session.execute({ tool: "CLICK", controlId: login.controls.find((control) => control.type === "submit")!.id });
      const after = await session.observe({ stage: "LOGGING_IN", previousAction: { tool: "CLICK", controlId: login.controls.find((control) => control.type === "submit")!.id }, previousResult: result });
      expect(result).toMatchObject({ mutation: { mutationIntent: "LOGIN_SUBMIT", dispatched: true }, loginSessionDelta: { freshContext: true, beforeCookieCount: 0, afterCookieCount: 1, sameHostCookieStateChanged: true, cookieNameSetChanged: true, previousPath: "/login", resultingPath: "/dashboard" } });
      expect(after.authEvidence).toContain("dashboard");
      expect(JSON.stringify(result)).not.toMatch(/auth_session|Fixture!Password123|auth-delta@fixture\.invalid/);
    } finally { await session.close(); }
  });

  it("selects registration on the same mixed page and keeps a login-form CAPTCHA scoped", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/mixed-auth?loginCaptcha=1`, resolveValue: async () => "unused" });
    try {
      const observed = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const login = observed.forms.find((form) => form.semanticRole === "LOGIN")!;
      const signup = observed.forms.find((form) => form.semanticRole === "REGISTRATION")!;
      expect(observed.activeBusinessForm).toMatchObject({ formId: signup.id, semanticRole: "REGISTRATION", blockers: ["CAPTCHA"], ignoredFormIds: [login.id] });
      expect(login.blockers).toEqual(["CAPTCHA"]);
      expect(deriveAgentAdmissibleActions(observed).every((action) => action.tool === "NAVIGATE" || action.formId === signup.id)).toBe(true);
    } finally { await session.close(); }
  });

  it("accounts one signup POST and converts server validation into secret-safe typed blockers", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { EMAIL: "existing@fixture.invalid", LOGIN_IDENTIFIER: "existing@fixture.invalid", EMAIL_VERIFICATION_CODE: "483921", PASSWORD: "Fixture!Password123", PASSWORD_CONFIRMATION: "Fixture!Password123", USERNAME: "fresh-profile", PROFILE_ADDRESS: "fresh-profile", WEBSITE: "https://target.invalid", DISPLAY_NAME: "Agent" };
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup`, evidenceRunId: "validation-run", resolveValue: async (ref) => values[ref] });
    try {
      const before = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const byLabel = (label: string) => before.forms[0]!.controls.find((control) => control.label === label)!;
      await session.execute({ tool: "FILL", controlId: byLabel("Email").id, valueRef: "EMAIL" });
      await session.execute({ tool: "FILL", controlId: byLabel("Password").id, valueRef: "PASSWORD" });
      await session.execute({ tool: "FILL", controlId: byLabel("Password confirmation").id, valueRef: "PASSWORD_CONFIRMATION" });
      await session.execute({ tool: "CHECK", controlId: byLabel("I agree to the terms").id });
      const result = await session.execute({ tool: "CLICK", controlId: byLabel("Create account").id });
      const rejected = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CLICK", controlId: byLabel("Create account").id }, previousResult: result });
      const email = rejected.forms[0]!.controls.find((control) => control.semanticRole === "EMAIL")!;
      const profile = rejected.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")!;

      expect(result).toMatchObject({ ok: true, code: "COMPLETED", registrationSubmitTransition: { submitCompleted: true, responseStatusClass: "4XX", redirectOccurred: false, finalPath: "/signup" } });
      expect(session.metrics()).toMatchObject({ registrationSubmissions: 1, loginAttempts: 0 });
      expect(email).toMatchObject({ required: true, requiredSource: "SERVER_VALIDATION", validation: { codes: ["EMAIL_ALREADY_REGISTERED"], blocking: true } });
      expect(profile).toMatchObject({ required: true, requiredSource: "SERVER_VALIDATION", validation: { codes: ["REQUIRED"], blocking: true } });
      expect(rejected.forms[0]!.progress).toMatchObject({ serverBlockingControls: 2, formReadyForSubmit: false });
      expect(rejected.validationErrors).toEqual(["EMAIL_ALREADY_REGISTERED", "REQUIRED"]);
      expect(JSON.stringify(rejected)).not.toMatch(/already been registered|required and must use a valid format|existing@fixture\.invalid/i);
    } finally { await session.close(); }
  });

  it("carries exact-form blockers into a fresh attempt and becomes ready only after PROFILE_ADDRESS is satisfied", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const oldValues = { EMAIL: "existing@fixture.invalid", LOGIN_IDENTIFIER: "existing@fixture.invalid", EMAIL_VERIFICATION_CODE: "483921", PASSWORD: "Fixture!Password123", PASSWORD_CONFIRMATION: "Fixture!Password123", USERNAME: "old-profile", PROFILE_ADDRESS: "old-profile", WEBSITE: "https://target.invalid", DISPLAY_NAME: "Agent" };
    const oldSession = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup`, evidenceRunId: "old-run", resolveValue: async (ref) => oldValues[ref] });
    let priorFacts;
    try {
      const before = await oldSession.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const byLabel = (label: string) => before.forms[0]!.controls.find((control) => control.label === label)!;
      for (const [label, valueRef] of [["Email", "EMAIL"], ["Password", "PASSWORD"], ["Password confirmation", "PASSWORD_CONFIRMATION"]] as const) await oldSession.execute({ tool: "FILL", controlId: byLabel(label).id, valueRef });
      await oldSession.execute({ tool: "CHECK", controlId: byLabel("I agree to the terms").id });
      const result = await oldSession.execute({ tool: "CLICK", controlId: byLabel("Create account").id });
      priorFacts = (await oldSession.observe({ stage: "REGISTERING", previousAction: { tool: "CLICK", controlId: byLabel("Create account").id }, previousResult: result })).validationFacts!;
    } finally { await oldSession.close(); }

    const knownValidationFacts = priorFacts.map((fact) => fact.code === "EMAIL_ALREADY_REGISTERED" ? { ...fact, active: false } : fact);
    const freshValues = { ...oldValues, EMAIL: "fresh@fixture.invalid", PROFILE_ADDRESS: "fresh-profile" };
    const drifted = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/sign-up`, evidenceRunId: "drift-run", knownValidationFacts, resolveValue: async (ref) => freshValues[ref] });
    try {
      const driftedObservation = await drifted.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      expect(driftedObservation.forms[0]!.progress.serverBlockingControls).toBe(0);
    } finally { await drifted.close(); }
    const fresh = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup`, evidenceRunId: "fresh-run", knownValidationFacts, resolveValue: async (ref) => freshValues[ref] });
    try {
      const initial = await fresh.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const byLabel = (label: string) => initial.forms[0]!.controls.find((control) => control.label === label)!;
      expect(byLabel("Profile Address")).toMatchObject({ semanticRole: "PROFILE_ADDRESS", requiredSource: "SERVER_VALIDATION", validation: { codes: ["REQUIRED"], blocking: true } });
      expect(initial.forms[0]!.progress).toMatchObject({ serverBlockingControls: 1, formReadyForSubmit: false });

      for (const [label, valueRef] of [["Email", "EMAIL"], ["Password", "PASSWORD"], ["Password confirmation", "PASSWORD_CONFIRMATION"], ["Profile Address", "PROFILE_ADDRESS"]] as const) await fresh.execute({ tool: "FILL", controlId: byLabel(label).id, valueRef });
      await fresh.execute({ tool: "CHECK", controlId: byLabel("I agree to the terms").id });
      const ready = await fresh.observe({ stage: "REGISTERING", previousAction: { tool: "FILL", controlId: byLabel("Profile Address").id, valueRef: "PROFILE_ADDRESS" }, previousResult: { ok: true, code: "COMPLETED" } });
      expect(ready.forms[0]!.progress).toMatchObject({ serverBlockingControls: 0, formReadyForSubmit: true });
      expect(ready.forms[0]!.controls.find((control) => control.semanticRole === "EMAIL")?.validation).toEqual({ codes: [], blocking: false });
      expect(ready.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")?.validation).toEqual({ codes: [], blocking: false });
      expect(ready.validationFacts).toEqual(expect.arrayContaining([expect.objectContaining({ role: "PROFILE_ADDRESS", code: "REQUIRED", active: false })]));
      await expect(fresh.execute({ tool: "CLICK", controlId: byLabel("Create account").id })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      expect(fresh.metrics()).toMatchObject({ registrationSubmissions: 1, loginAttempts: 0 });
    } finally { await fresh.close(); }
  });

  it("permits at most one exact-form correction submit after a server validation rejection", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { EMAIL: "retry@fixture.invalid", LOGIN_IDENTIFIER: "retry@fixture.invalid", EMAIL_VERIFICATION_CODE: "483921", PASSWORD: "Fixture!Password123", PASSWORD_CONFIRMATION: "Fixture!Password123", USERNAME: "retry-profile", PROFILE_ADDRESS: "retry-profile", WEBSITE: "https://target.invalid", DISPLAY_NAME: "Retry" };
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/registration-validation-retry`, evidenceRunId: "retry-run", resolveValue: async (ref) => values[ref] });
    try {
      const initial = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const fillReadyForm = async (observed: typeof initial) => {
        const byLabel = (label: string) => observed.forms[0]!.controls.find((control) => control.label === label)!;
        for (const [label, valueRef] of [["Email", "EMAIL"], ["Password", "PASSWORD"], ["Password confirmation", "PASSWORD_CONFIRMATION"], ["Profile Address", "PROFILE_ADDRESS"]] as const) await session.execute({ tool: "FILL", controlId: byLabel(label).id, valueRef });
        await session.execute({ tool: "CHECK", controlId: byLabel("I agree to the terms").id });
        return byLabel("Create account");
      };
      const firstSubmit = await fillReadyForm(initial);
      await session.execute({ tool: "CLICK", controlId: firstSubmit.id });
      const rejected = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CLICK", controlId: firstSubmit.id }, previousResult: { ok: true, code: "COMPLETED" } });
      expect(rejected.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")).toMatchObject({ validation: { codes: ["REQUIRED"], blocking: true }, completion: "EMPTY" });

      await fillReadyForm(rejected);
      const corrected = await session.observe({ stage: "REGISTERING", previousAction: { tool: "FILL", controlId: rejected.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")!.id, valueRef: "PROFILE_ADDRESS" }, previousResult: { ok: true, code: "COMPLETED" } });
      expect(corrected.forms[0]!.progress).toMatchObject({ serverBlockingControls: 0, formReadyForSubmit: true });
      const secondSubmit = corrected.forms[0]!.controls.find((control) => control.type === "submit")!;
      await expect(session.execute({ tool: "CLICK", controlId: secondSubmit.id })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      await expect(session.execute({ tool: "CLICK", controlId: secondSubmit.id })).resolves.toMatchObject({ ok: false });
      expect(session.metrics().registrationSubmissions).toBe(2);
      expect(fixture.diagnostics()).toMatchObject({ validationRetrySubmissions: 2, validationRetryFirstProfilePresent: true, registrations: 1 });
    } finally { await session.close(); }
  });

  it("reports a click with no observable browser effect as a failed tool result", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/static-button`, resolveValue: async () => "unused" });
    try {
      const observation = await session.observe({ stage: "OBSERVING", previousAction: null, previousResult: null });
      const button = observation.actions.find((control) => control.label === "No effect")!;

      const result = await session.execute({ tool: "CLICK", controlId: button.id });

      expect(result).toEqual({ ok: false, code: "NO_OBSERVABLE_CHANGE", detail: "click did not change navigation or page state" });
    } finally {
      await session.close();
    }
  });

  it("discovers and safely clicks a standalone registration CTA that opens a current dialog form", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/standalone-registration-dialog?utm_source=noise#top`, resolveValue: async () => "unused" });
    try {
      const before = await session.observe({ stage: "OBSERVING", previousAction: null, previousResult: null });
      const cta = before.actions.find((control) => control.label === "Create account")!;

      expect(cta).toMatchObject({ kind: "button", capabilities: { click: true } });
      expect(cta.formId).toBeUndefined();
      const result = await session.execute({ tool: "CLICK", controlId: cta.id });
      const after = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CLICK", controlId: cta.id }, previousResult: result });

      expect(result).toMatchObject({ ok: true, code: "COMPLETED" });
      expect(after).toMatchObject({ pageType: "REGISTRATION", dialogs: [expect.objectContaining({ label: expect.stringContaining("Create account") })] });
      expect(after.forms[0]).toMatchObject({ method: "POST", semanticRole: "REGISTRATION", progress: { requiredControls: 2, submitCandidateAvailable: true } });
      expect(session.metrics().registrationSubmissions).toBe(0);
    } finally { await session.close(); }
  });

  it("materializes a current SPA signup surface before dormant login markup can dominate", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup?spa=1`, resolveValue: async () => "unused" });
    try {
      const observed = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const registration = observed.forms.find((form) => form.semanticRole === "REGISTRATION")!;
      const login = observed.forms.find((form) => form.semanticRole === "LOGIN")!;

      expect(observed).toMatchObject({ pageType: "REGISTRATION", activeBusinessForm: { formId: registration.id, semanticRole: "REGISTRATION", ignoredFormIds: [login.id] }, dialogs: [expect.objectContaining({ label: expect.stringContaining("Create account") })] });
      expect(login.controls.every((control) => !control.capabilities.fill && !control.capabilities.click)).toBe(true);
      expect(assessRegistrationSurface(observed)).toMatchObject({ status: "REGISTRATION_SURFACE_READY", requiredRoles: ["EMAIL", "PASSWORD"] });
      expect(registration.controls).toEqual(expect.arrayContaining([expect.objectContaining({ type: "submit", capabilities: expect.objectContaining({ click: true }) })]));
      expect(deriveAgentAdmissibleActions(observed)).toEqual(expect.arrayContaining([
        expect.objectContaining({ tool: "FILL", valueRef: "EMAIL", formId: registration.id }),
        expect.objectContaining({ tool: "FILL", valueRef: "PASSWORD", formId: registration.id })
      ]));
    } finally { await session.close(); }
  });

  it("owns and dispatches one generic JS-bound SPA registration commit only after deterministic prefill", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { EMAIL: "spa@fixture.invalid", USERNAME: "spa-user", PASSWORD: "Fixture!Password123" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup?spa=js`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const before = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const form = before.forms.find((candidate) => candidate.semanticRole === "REGISTRATION")!;
      const contract = form.registrationCommit!;

      expect(contract).toMatchObject({ commitKind: "JS_BOUND_OWNED_ACCOUNT_ACTION", controlId: expect.any(String), sameOrigin: true, current: true, supported: true, postFillEvidence: "AWAITING_REQUIRED_FIELDS" });
      expect(assessRegistrationPrefill(before).status).toBe("REGISTRATION_PREFILL_READY");
      expect(assessRegistrationSurface(before)).toMatchObject({ status: "UNSUPPORTED", blockers: ["POST_FILL_REASSESSMENT_REQUIRED"] });
      expect(deriveAgentAdmissibleActions(before)).not.toContainEqual(expect.objectContaining({ tool: "CLICK", controlId: contract.controlId }));
      expect(form.controls.find((control) => control.label === "Preview")).not.toHaveProperty("registrationCommit");

      for (const ref of ["EMAIL", "USERNAME", "PASSWORD"] as const) {
        const current = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
        const field = current.forms[0]!.controls.find((control) => control.semanticRole === ref)!;
        await session.execute({ tool: "FILL", controlId: field.id, valueRef: ref });
      }
      const ready = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const readyContract = ready.forms[0]!.registrationCommit!;
      expect(readyContract.postFillEvidence).toBe("REQUIRED_FIELDS_SATISFIED");
      expect(assessRegistrationSurface(ready).status).toBe("REGISTRATION_SURFACE_READY");

      const result = await session.execute({ tool: "CLICK", controlId: readyContract.controlId });
      expect(result).toMatchObject({ ok: true, mutation: { mutationIntent: "REGISTRATION_SUBMIT", dispatched: true, registrationCounterDelta: 1 } });
      expect(session.metrics().registrationSubmissions).toBe(1);
      expect(fixture.diagnostics().registrations).toBe(1);
    } finally { await session.close(); }
  });

  it("bounds a signup surface that never materializes and exposes no false current login", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup?spa=never`, resolveValue: async () => "unused" });
    try {
      const observed = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });

      expect(observed.registrationMaterialization).toMatchObject({ status: "EXHAUSTED", changes: 0 });
      expect(observed.registrationMaterialization!.observations).toBeGreaterThan(1);
      expect(observed.registrationMaterialization!.durationMs).toBeLessThan(3_000);
      expect(observed.activeBusinessForm).toBeNull();
      expect(deriveAgentAdmissibleActions(observed)).toEqual([]);
      expect(assessRegistrationSurface(observed).status).toBe("NOT_CURRENT");
    } finally { await session.close(); }
  });

  it("counts one structured Add dispatch only after an observed mutating request", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid", DISPLAY_NAME: "Target" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-add`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const observation = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const controls = observation.forms[0]!.controls;
      const website = controls.find((control) => control.semanticRole === "WEBSITE")!;
      const title = controls.find((control) => control.semanticRole === "WEBSITE_TITLE")!;
      expect(assessStructuredPlacement(observation)).toMatchObject({ valid: true, group: { lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED" } });

      await session.execute({ tool: "FILL", controlId: website.id, valueRef: "WEBSITE" });
      const titleResult = await session.execute({ tool: "FILL", controlId: title.id, valueRef: "DISPLAY_NAME" });
      expect(session.metrics().placementWrites).toBe(0);
      const current = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: title.id, valueRef: "DISPLAY_NAME" }, previousResult: titleResult });
      const currentGroup = assessStructuredPlacement(current).group!;
      expect(currentGroup).toMatchObject({ lifecycle: "COMMIT_READY", commitContract: "GROUP_COMMIT", groupAction: { semanticRole: "WEBSITE_ADD" } });
      const result = await session.execute({ tool: "CLICK", controlId: currentGroup.groupAction!.id });

      expect(result).toMatchObject({ ok: true, placementCommitEvidence: { actionId: currentGroup.groupAction!.id, ownership: "PLACEMENT_GROUP_ACTION", commitPhase: "COMMIT", method: "POST", endpoint: "/structured-placement-add", dispatched: true, responseClass: "2XX", businessMutationDelta: 1 }, mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: true, placementCounterDelta: 1 } });
      expect(session.metrics()).toMatchObject({ placementWrites: 1 });
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: values.WEBSITE });
    } finally { await session.close(); }
  }, 15_000);

  it("rebinds a dynamic prepared row and newly owned Add using only fresh control IDs", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid/", DISPLAY_NAME: "Target Website" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-dynamic`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const initial = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const preparation = assessStructuredPlacement(initial).group!;
      const initialAdd = initial.forms[0]!.controls.find((control) => control.semanticRole === "WEBSITE_ADD")!;
      expect(preparation).toMatchObject({ pattern: "ADD_WEBSITE_ROW", lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED", controlIds: [preparation.urlControl.id, preparation.titleControl!.id] });
      expect(initialAdd.capabilities.click).toBe(false);

      const urlResult = await session.execute({ tool: "FILL", controlId: preparation.urlControl.id, valueRef: "WEBSITE" });
      expect(session.metrics().placementWrites).toBe(0);
      expect(fixture.diagnostics().placementSubmissions).toBe(0);

      const afterUrl = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: preparation.urlControl.id, valueRef: "WEBSITE" }, previousResult: urlResult });
      expect(afterUrl.placementPreparation).toMatchObject({ websiteFilled: true, titleFilled: false, lineage: { selection: "SELECTED_EMPTY_PREPARATION_ROW", selected: { ordinal: 2, urlCompletion: "EMPTY" }, rows: [{ urlCompletion: "PRESENT", valueFingerprint: expect.any(String) }, { urlCompletion: "PRESENT", valueFingerprint: expect.any(String) }, { urlCompletion: "EMPTY" }], lastAction: { valueRef: "WEBSITE", expectedTransition: "EMPTY_TO_SATISFIED", completed: true } } });
      expect(JSON.stringify(afterUrl.placementPreparation)).not.toContain(values.WEBSITE);
      const rebound = assessStructuredPlacement(afterUrl).group!;
      expect(rebound).toMatchObject({ lifecycle: "PREPARING", urlControl: { completion: "SATISFIED" }, titleControl: { completion: "EMPTY" }, continuity: { verdict: "PREPARED_GROUP_REBOUND", globalTargetMatches: 3, candidateCount: 1 } });
      expect(rebound.urlControl.id).not.toBe(preparation.urlControl.id);
      expect(rebound.titleControl!.id).not.toBe(preparation.titleControl!.id);
      await expect(session.execute({ tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: false, code: "CONTROL_NOT_OBSERVED" });

      const titleResult = await session.execute({ tool: "FILL", controlId: rebound.titleControl!.id, valueRef: "DISPLAY_NAME" });
      expect(session.metrics().placementWrites).toBe(0);

      const current = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: rebound.titleControl!.id, valueRef: "DISPLAY_NAME" }, previousResult: titleResult });
      const commit = assessStructuredPlacement(current).group!;
      expect(commit).toMatchObject({ lifecycle: "COMMIT_READY", commitContract: "GROUP_THEN_FORM_IF_REQUIRED", groupAction: { semanticRole: "WEBSITE_ADD" }, formAction: { semanticRole: "PROFILE_SAVE" }, continuity: { verdict: "PREPARED_GROUP_REBOUND", globalTargetMatches: 3, candidateCount: 1 } });
      expect(commit.urlControl.id).not.toBe(preparation.urlControl.id);
      expect(commit.groupAction!.id).not.toBe(initialAdd.id);
      expect(commit.actionOwnership).toContainEqual(expect.objectContaining({ control: expect.objectContaining({ id: commit.groupAction!.id }), ownership: "PLACEMENT_GROUP_ACTION", evidence: "SAME_STRUCTURED_CONTAINER" }));

      const result = await session.execute({ tool: "CLICK", controlId: commit.groupAction!.id });
      expect(result).toMatchObject({ ok: true, placementPersistence: { status: "PROVEN", exactTargetCount: 1 }, placementCommit: { verdict: "GROUP_REMOTE_COMMIT_DISPATCHED", groupActionOutcome: "GROUP_REMOTE_COMMIT_DISPATCHED", groupMutationDispatched: true }, placementCommitEvidence: { actionId: commit.groupAction!.id, ownership: "PLACEMENT_GROUP_ACTION", endpoint: "/structured-placement-dynamic", dispatched: true, businessMutationDelta: 1 } });
      expect(session.metrics().placementWrites).toBe(1);
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: values.WEBSITE, structuredTitle: values.DISPLAY_NAME });
    } finally { await session.close(); }
  }, 15_000);

  it("uses one declarative form-serialization commit without replaying the group action", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid/", DISPLAY_NAME: "Target" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-two-stage`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const initial = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const preparation = assessStructuredPlacement(initial).group!;
      expect(preparation).toMatchObject({ lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED" });
      await session.execute({ tool: "FILL", controlId: preparation.urlControl.id, valueRef: "WEBSITE" });
      const titleResult = await session.execute({ tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" });
      const prepared = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" }, previousResult: titleResult });
      const group = assessStructuredPlacement(prepared).group!;
      expect(group).toMatchObject({ lifecycle: "COMMIT_READY", commitContract: "FORM_COMMIT", groupAction: { semanticRole: "WEBSITE_ADD" }, formAction: { semanticRole: "PROFILE_SAVE" }, commitDiscovery: { deterministicPattern: "FORM_SERIALIZES_STRUCTURED_ROWS", urlSerializable: true, titleSerializable: true } });
      const result = await session.execute({ tool: "CLICK", controlId: group.commitControl!.id });
      expect(result).toMatchObject({ ok: true, placementPersistence: { status: "PROVEN", exactTargetCount: 1 }, mutation: { dispatched: true, placementCounterDelta: 1 } });
      expect(session.metrics().placementWrites).toBe(1);
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: values.WEBSITE });
    } finally { await session.close(); }
  }, 15_000);

  it("uses one declared dynamic serializer on a GET profile form and never exposes the failed Add", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid/", DISPLAY_NAME: "Target" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-dynamic-save`, placementCommitHistory: "GROUP_ACTION_NO_EFFECT", resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const initial = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const preparation = assessStructuredPlacement(initial).group!;
      await session.execute({ tool: "FILL", controlId: preparation.urlControl.id, valueRef: "WEBSITE" });
      const titleResult = await session.execute({ tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" });
      const current = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" }, previousResult: titleResult });
      const final = assessStructuredPlacement(current);

      expect(final).toMatchObject({ valid: true, group: { commitContract: "FORM_COMMIT", commitControl: { semanticRole: "PROFILE_SAVE", declarativeCommit: { method: "POST", actionPath: "/structured-placement-dynamic-save", evidence: "CURRENT_DYNAMIC_FORM_SERIALIZER" } }, commitDiscovery: { deterministicPattern: "DYNAMIC_FORM_SERIALIZER", excludedActionCandidates: [expect.any(String)] } } });
      expect(deriveAgentAdmissibleActions(current)).toEqual([{ tool: "CLICK", controlId: final.group!.commitControl!.id, formId: final.group!.formId }]);
      const result = await session.execute({ tool: "CLICK", controlId: final.group!.commitControl!.id });

      expect(result).toMatchObject({ ok: true, placementCommitEvidence: { ownership: "PLACEMENT_FORM_ACTION", method: "POST", endpoint: "/structured-placement-dynamic-save", dispatched: true, businessMutationDelta: 1 }, placementPersistence: { status: "PROVEN", exactTargetCount: 1 }, mutation: { dispatched: true, placementCounterDelta: 1 } });
      expect(session.metrics().placementWrites).toBe(1);
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: values.WEBSITE, structuredTitle: values.DISPLAY_NAME });
    } finally { await session.close(); }
  }, 15_000);

  it("proves a local group transition before one form commit", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid/", DISPLAY_NAME: "Target" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-local-transition`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const initial = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const preparation = assessStructuredPlacement(initial).group!;
      await session.execute({ tool: "FILL", controlId: preparation.urlControl.id, valueRef: "WEBSITE" });
      const titleResult = await session.execute({ tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" });
      const prepared = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" }, previousResult: titleResult });
      const group = assessStructuredPlacement(prepared).group!;

      const groupResult = await session.execute({ tool: "CLICK", controlId: group.groupAction!.id });

      expect(groupResult).toMatchObject({ ok: true, placementCommit: { verdict: "FORM_COMMIT_REQUIRED", groupActionOutcome: "GROUP_LOCAL_TRANSITION_PROVEN", groupMutationDispatched: false, beforeRowCount: 2, afterRowCount: 3, evidence: expect.arrayContaining(["PREPARED_GROUP_MATERIALIZED", "NEW_EMPTY_ADD_ROW", "CURRENT_UNIQUE_FORM_COMMIT"]) }, mutation: { dispatched: false, placementCounterDelta: 0 } });
      expect(session.metrics().placementWrites).toBe(0);

      const afterGroup = await session.observe({ stage: "PLACING", previousAction: { tool: "CLICK", controlId: group.groupAction!.id }, previousResult: groupResult });
      const final = assessStructuredPlacement(afterGroup).group!;
      expect(final).toMatchObject({ commitContract: "FORM_COMMIT", commitControl: { semanticRole: "PROFILE_SAVE", capabilities: { click: true } } });
      const result = await session.execute({ tool: "CLICK", controlId: final.commitControl!.id });
      expect(result).toMatchObject({ ok: true, placementPersistence: { status: "PROVEN" }, mutation: { dispatched: true, placementCounterDelta: 1 } });
      expect(session.metrics().placementWrites).toBe(1);
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: values.WEBSITE, structuredTitle: values.DISPLAY_NAME });
    } finally { await session.close(); }
  }, 20_000);

  it.each([
    ["local-no-effect", "PLACEMENT_GROUP_ACTION_NO_EFFECT"],
    ["local-ambiguous", "PLACEMENT_GROUP_TRANSITION_AMBIGUOUS"],
  ] as const)("fails closed for a %s group transition", async (path, code) => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid/", DISPLAY_NAME: "Target" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-${path}`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const initial = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const preparation = assessStructuredPlacement(initial).group!;
      await session.execute({ tool: "FILL", controlId: preparation.urlControl.id, valueRef: "WEBSITE" });
      const titleResult = await session.execute({ tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" });
      const prepared = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: preparation.titleControl!.id, valueRef: "DISPLAY_NAME" }, previousResult: titleResult });
      const group = assessStructuredPlacement(prepared).group!;

      const result = await session.execute({ tool: "CLICK", controlId: group.groupAction!.id });

      expect(result).toMatchObject({ ok: false, code, retrySameAction: false, mutation: { dispatched: false, placementCounterDelta: 0 } });
      expect(session.metrics().placementWrites).toBe(0);
      expect(fixture.diagnostics().placementSubmissions).toBe(0);
    } finally { await session.close(); }
  }, 20_000);

  it("discovers an ARIA profile Save after repeated website rows and proves the exact target after reload", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid/", DISPLAY_NAME: "Target Website" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-aria-save`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const observation = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const assessment = assessStructuredPlacement(observation);
      expect(assessment).toMatchObject({ valid: true, blocker: null, group: { pattern: "ADD_WEBSITE_ROW", lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED" } });
      expect(deriveAgentAdmissibleActions(observation).map((action) => action.tool === "NAVIGATE" ? action.url : action.controlId)).toEqual(assessment.group!.controlIds);

      await session.execute({ tool: "FILL", controlId: assessment.group!.urlControl.id, valueRef: "WEBSITE" });
      const titleResult = await session.execute({ tool: "FILL", controlId: assessment.group!.titleControl!.id, valueRef: "DISPLAY_NAME" });
      const current = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: assessment.group!.titleControl!.id, valueRef: "DISPLAY_NAME" }, previousResult: titleResult });
      const final = assessStructuredPlacement(current);
      expect(final).toMatchObject({ valid: true, group: { lifecycle: "COMMIT_READY", commitContract: "FORM_COMMIT", saveMechanism: "AJAX_CLICK", associationEvidence: "OWNING_FORM", saveControl: { semanticRole: "PROFILE_SAVE" } } });
      const result = await session.execute({ tool: "CLICK", controlId: final.group!.saveControl!.id });

      expect(result).toMatchObject({ ok: true, placementPersistence: { status: "PROVEN", evidence: "EXACT_TARGET_AFTER_RELOAD", exactTargetCount: 1, finalPath: "/structured-placement-public" }, mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: true, placementCounterDelta: 1 } });
      expect(session.metrics().placementWrites).toBe(1);
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: values.WEBSITE, structuredTitle: values.DISPLAY_NAME });
    } finally { await session.close(); }
  });

  it("supports one external form-associated save and rejects ambiguous or unrelated actions", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { WEBSITE: "https://target.invalid/" } as const;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-external-save`, resolveValue: async (ref) => values[ref as keyof typeof values] ?? "unused" });
    try {
      const accepted = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const assessment = assessStructuredPlacement(accepted);
      expect(assessment).toMatchObject({ valid: true, group: { lifecycle: "PREPARING" } });
      await session.execute({ tool: "FILL", controlId: assessment.group!.urlControl.id, valueRef: "WEBSITE" });
      const current = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: assessment.group!.urlControl.id, valueRef: "WEBSITE" }, previousResult: { ok: true, code: "COMPLETED" } });
      const final = assessStructuredPlacement(current);
      expect(final).toMatchObject({ valid: true, group: { lifecycle: "COMMIT_READY", saveMechanism: "AJAX_CLICK", associationEvidence: "FORM_ATTRIBUTE" } });
      await expect(session.execute({ tool: "CLICK", controlId: final.group!.saveControl!.id })).resolves.toMatchObject({ ok: true, placementPersistence: { status: "PROVEN", exactTargetCount: 1 } });
      expect(session.metrics().placementWrites).toBe(1);
    } finally { await session.close(); await fixture.close(); fixture = undefined; }

    fixture = await startDeterministicCanaryFixture();
    const ambiguous = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-external-ambiguous`, resolveValue: async () => "unused" });
    try {
      const initial = await ambiguous.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const group = assessStructuredPlacement(initial).group!;
      await ambiguous.execute({ tool: "FILL", controlId: group.urlControl.id, valueRef: "WEBSITE" });
      expect(assessStructuredPlacement(await ambiguous.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: group.urlControl.id, valueRef: "WEBSITE" }, previousResult: { ok: true, code: "COMPLETED" } }))).toMatchObject({ valid: false, blocker: "PLACEMENT_COMMIT_ACTION_AMBIGUOUS" });
    } finally { await ambiguous.close(); await fixture.close(); fixture = undefined; }

    fixture = await startDeterministicCanaryFixture();
    const unrelated = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-unrelated-add`, resolveValue: async () => "unused" });
    try {
      const initial = await unrelated.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const group = assessStructuredPlacement(initial).group!;
      await unrelated.execute({ tool: "FILL", controlId: group.urlControl.id, valueRef: "WEBSITE" });
      expect(assessStructuredPlacement(await unrelated.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: group.urlControl.id, valueRef: "WEBSITE" }, previousResult: { ok: true, code: "COMPLETED" } }))).toMatchObject({ valid: false, blocker: "PLACEMENT_COMMIT_ACTION_UNAVAILABLE" });
    } finally { await unrelated.close(); }
  }, 20_000);

  it("commits deterministic blur autosave once and proves persistence", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const target = "https://target.invalid/";
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-autosave`, resolveValue: async () => target });
    try {
      const observation = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const assessment = assessStructuredPlacement(observation);
      expect(assessment).toMatchObject({ valid: true, group: { lifecycle: "PREPARING", commitContract: "COMMIT_REASSESSMENT_REQUIRED" } });
      const result = await session.execute({ tool: "FILL", controlId: assessment.group!.urlControl.id, valueRef: "WEBSITE" });
      expect(result).toMatchObject({ ok: true, placementPersistence: { status: "PROVEN", exactTargetCount: 1 }, placementCommitEvidence: { ownership: "PLACEMENT_AUTOSAVE_ACTION", commitPhase: "COMMIT", endpoint: "/structured-placement-autosave", businessMutationDelta: 1 }, mutation: { dispatched: true, placementCounterDelta: 1 } });
      expect(session.metrics().placementWrites).toBe(1);
      expect(fixture.diagnostics()).toMatchObject({ placementSubmissions: 1, structuredWebsite: target });
    } finally { await session.close(); }
  }, 20_000);

  it.each([
    ["no-request", "PLACEMENT_MUTATION_NOT_DISPATCHED", 0],
    ["external", "PLACEMENT_MUTATION_NOT_DISPATCHED", 0],
    ["missing", "PLACEMENT_PERSISTENCE_UNPROVEN", 1],
    ["wrong", "PLACEMENT_TARGET_MISMATCH", 1],
    ["duplicate", "PLACEMENT_TARGET_MISMATCH", 1],
  ] as const)("fails closed for structured placement persistence mode %s", async (mode, code, expectedWrites) => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const target = "https://target.invalid/";
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/structured-placement-failure?mode=${mode}`, resolveValue: async () => target });
    try {
      const observation = await session.observe({ stage: "PLACING", previousAction: null, previousResult: null });
      const assessment = assessStructuredPlacement(observation);
      expect(assessment.valid).toBe(true);
      await session.execute({ tool: "FILL", controlId: assessment.group!.urlControl.id, valueRef: "WEBSITE" });
      const current = await session.observe({ stage: "PLACING", previousAction: { tool: "FILL", controlId: assessment.group!.urlControl.id, valueRef: "WEBSITE" }, previousResult: { ok: true, code: "COMPLETED" } });
      const final = assessStructuredPlacement(current);
      expect(final.valid).toBe(true);
      const result = await session.execute({ tool: "CLICK", controlId: final.group!.saveControl!.id });
      expect(result).toMatchObject({ ok: false, code, retrySameAction: false, mutation: { mutationIntent: "PLACEMENT_WRITE", dispatched: expectedWrites === 1, placementCounterDelta: expectedWrites } });
      expect(session.metrics().placementWrites).toBe(expectedWrites);
    } finally { await session.close(); }
  }, 15_000);

  it("makes an exact historical server-rejected PROFILE_ADDRESS non-blocking after a fresh satisfied control", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const formIdentity = agentFormEvidenceIdentity(url.hostname, `${fixture.baseUrl}/signup`, { method: "POST", actionPath: "/signup" });
    const knownValidationFacts = [{ domain: url.hostname, formIdentity, evidenceRunId: "historical-run", observedAt: "2026-08-10T00:00:00.000Z", role: "PROFILE_ADDRESS" as const, code: "SERVER_REJECTED_SATISFIED_CONTROL" as const, active: true, controlId: "historical-profile-control" }];
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup`, evidenceRunId: "fresh-run", knownValidationFacts, resolveValue: async () => "fresh-profile" });
    try {
      const initial = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const profile = initial.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")!;
      expect(profile.validation).toEqual({ codes: ["SERVER_REJECTED_SATISFIED_CONTROL"], blocking: true });

      await session.execute({ tool: "FILL", controlId: profile.id, valueRef: "PROFILE_ADDRESS" });
      const corrected = await session.observe({ stage: "REGISTERING", previousAction: { tool: "FILL", controlId: profile.id, valueRef: "PROFILE_ADDRESS" }, previousResult: { ok: true, code: "COMPLETED" } });

      expect(corrected.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")?.validation).toEqual({ codes: [], blocking: false });
      expect(corrected.validationFacts).toContainEqual(expect.objectContaining({ role: "PROFILE_ADDRESS", code: "SERVER_REJECTED_SATISFIED_CONTROL", active: false }));
    } finally { await session.close(); }
  });

  it("resolves a historical server-rejected PROFILE_ADDRESS without a control id only after this session completes the exact typed fill", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const formIdentity = agentFormEvidenceIdentity(url.hostname, `${fixture.baseUrl}/signup`, { method: "POST", actionPath: "/signup" });
    const knownValidationFacts = [{ domain: url.hostname, formIdentity, evidenceRunId: "historical-run", observedAt: "2026-08-10T00:00:00.000Z", role: "PROFILE_ADDRESS" as const, code: "SERVER_REJECTED_SATISFIED_CONTROL" as const, active: true }];
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/signup`, evidenceRunId: "fresh-run", knownValidationFacts, resolveValue: async () => "fresh-profile" });
    try {
      const initial = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const profile = initial.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")!;
      expect(initial.validationFacts).toContainEqual(expect.objectContaining({ role: "PROFILE_ADDRESS", code: "SERVER_REJECTED_SATISFIED_CONTROL", active: true }));

      await expect(session.execute({ tool: "FILL", controlId: profile.id, valueRef: "PROFILE_ADDRESS" })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      const corrected = await session.observe({ stage: "REGISTERING", previousAction: { tool: "FILL", controlId: profile.id, valueRef: "PROFILE_ADDRESS" }, previousResult: { ok: true, code: "COMPLETED" } });

      expect(corrected.forms[0]!.controls.find((control) => control.semanticRole === "PROFILE_ADDRESS")?.validation).toEqual({ codes: [], blocking: false });
      expect(corrected.validationFacts).toContainEqual(expect.objectContaining({ role: "PROFILE_ADDRESS", code: "SERVER_REJECTED_SATISFIED_CONTROL", active: false }));
    } finally { await session.close(); }
  });

  it("uses one production predicate for recoverable preflight and strong current-session resolution", () => {
    const formIdentity = "f812e38cf73972798d997e5a2c0f975c068f5625762ecc09154da20d3f0703a5";
    const fact = { domain: "social-fixture-a.example", formIdentity, evidenceRunId: "historical-run", observedAt: "2026-08-10T00:00:00.000Z", role: "PROFILE_ADDRESS" as const, code: "SERVER_REJECTED_SATISFIED_CONTROL" as const, active: true };
    const control = { id: "agent-10", kind: "input" as const, type: "text", label: "Profile Address", semanticRole: "PROFILE_ADDRESS" as const, capabilities: { fill: true, check: false, click: false, select: false }, completion: "SATISFIED" as const };

    expect(agentValidationResolution({ fact, domain: fact.domain, formIdentity, control })).toBe("RECOVERABLE_BY_FRESH_TYPED_FILL");
    expect(agentValidationResolution({ fact, domain: fact.domain, formIdentity, control, currentEvidenceRunId: "fresh-run", completedSemanticActions: [{ tool: "FILL", controlId: control.id, valueRef: "PROFILE_ADDRESS" }], facts: [fact] })).toBe("RESOLVED");
  });

  it.each([
    ["another canonical domain", { domain: "other.example", completedSemanticActions: [{ tool: "FILL" as const, controlId: "agent-10", valueRef: "PROFILE_ADDRESS" as const }] }, "ACTIVE"],
    ["another form", { formIdentity: "a".repeat(64), completedSemanticActions: [{ tool: "FILL" as const, controlId: "agent-10", valueRef: "PROFILE_ADDRESS" as const }] }, "ACTIVE"],
    ["another semantic role", { role: "USERNAME" as const, completedSemanticActions: [{ tool: "FILL" as const, controlId: "agent-10", valueRef: "PROFILE_ADDRESS" as const }] }, "ACTIVE"],
    ["failed or unknown fill result", { completedSemanticActions: [] }, "RECOVERABLE_BY_FRESH_TYPED_FILL"],
    ["completed fill without current satisfaction", { completion: "PRESENT" as const, completedSemanticActions: [{ tool: "FILL" as const, controlId: "agent-10", valueRef: "PROFILE_ADDRESS" as const }] }, "RECOVERABLE_BY_FRESH_TYPED_FILL"]
  ] as Array<[string, { domain?: string; formIdentity?: string; role?: "USERNAME"; completion?: "PRESENT"; completedSemanticActions: Array<{ tool: "FILL"; controlId: string; valueRef: "PROFILE_ADDRESS" }> }, AgentValidationResolution]>)("does not resolve a null-control historical blocker from %s", (_label, overrides, expected) => {
    const formIdentity = "f812e38cf73972798d997e5a2c0f975c068f5625762ecc09154da20d3f0703a5";
    const fact = { domain: "social-fixture-a.example", formIdentity, evidenceRunId: "historical-run", observedAt: "2026-08-10T00:00:00.000Z", role: "PROFILE_ADDRESS" as const, code: "SERVER_REJECTED_SATISFIED_CONTROL" as const, active: true };
    const control = { id: "agent-10", kind: "input" as const, type: "text", label: "Profile Address", semanticRole: overrides.role ?? "PROFILE_ADDRESS" as const, capabilities: { fill: true, check: false, click: false, select: false }, completion: overrides.completion ?? "SATISFIED" as const };
    expect(agentValidationResolution({ fact, domain: overrides.domain ?? fact.domain, formIdentity: overrides.formIdentity ?? formIdentity, control, currentEvidenceRunId: "fresh-run", completedSemanticActions: overrides.completedSemanticActions, facts: [fact] })).toBe(expected);
  });

  it("keeps the historical blocker non-resolved when new exact-role validation arrives after the fill", () => {
    const formIdentity = "f812e38cf73972798d997e5a2c0f975c068f5625762ecc09154da20d3f0703a5";
    const fact = { domain: "social-fixture-a.example", formIdentity, evidenceRunId: "historical-run", observedAt: "2026-08-10T00:00:00.000Z", role: "PROFILE_ADDRESS" as const, code: "SERVER_REJECTED_SATISFIED_CONTROL" as const, active: true };
    const conflict = { ...fact, evidenceRunId: "fresh-run", observedAt: "2026-08-11T00:00:00.000Z", code: "INVALID_FORMAT" as const };
    const control = { id: "agent-10", kind: "input" as const, type: "text", label: "Profile Address", semanticRole: "PROFILE_ADDRESS" as const, capabilities: { fill: true, check: false, click: false, select: false }, completion: "SATISFIED" as const };
    expect(agentValidationResolution({ fact, domain: fact.domain, formIdentity, control, currentEvidenceRunId: "fresh-run", completedSemanticActions: [{ tool: "FILL", controlId: control.id, valueRef: "PROFILE_ADDRESS" }], facts: [fact, conflict] })).not.toBe("RESOLVED");
  });

  it("preserves the existing non-null historical control behavior", () => {
    const formIdentity = "f812e38cf73972798d997e5a2c0f975c068f5625762ecc09154da20d3f0703a5";
    const fact = { domain: "social-fixture-a.example", formIdentity, evidenceRunId: "historical-run", observedAt: "2026-08-10T00:00:00.000Z", role: "PROFILE_ADDRESS" as const, code: "SERVER_REJECTED_SATISFIED_CONTROL" as const, active: true, controlId: "historical-profile" };
    const control = { id: "agent-10", kind: "input" as const, type: "text", label: "Profile Address", semanticRole: "PROFILE_ADDRESS" as const, capabilities: { fill: true, check: false, click: false, select: false }, completion: "SATISFIED" as const };
    expect(agentValidationResolution({ fact, domain: fact.domain, formIdentity, control })).toBe("RESOLVED");
    expect(agentValidationResolution({ fact, domain: fact.domain, formIdentity, control: { ...control, id: fact.controlId } })).toBe("ACTIVE");
  });

  it("uses semantic labels for obfuscated fields, checks consent, and reuses the password ref for confirmation", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const resolved: string[] = [];
    const values = { EMAIL: "agent-terms@fixture.invalid", LOGIN_IDENTIFIER: "agent-terms@fixture.invalid", EMAIL_VERIFICATION_CODE: "483921", PASSWORD: "Fixture!Password123", PASSWORD_CONFIRMATION: "Fixture!Password123", USERNAME: "agentterms", PROFILE_ADDRESS: "agentterms", WEBSITE: "https://target.invalid", DISPLAY_NAME: "Agent Terms" };
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/register-with-terms`, resolveValue: async (ref) => { resolved.push(ref); return values[ref]; } });
    try {
      const before = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const controls = before.forms.flatMap((form) => form.controls);
      const byLabel = (label: string) => controls.find((control) => control.label === label)!;
      expect(byLabel("Email Address").label).not.toContain("ObFuScAtEd");

      await session.execute({ tool: "FILL", controlId: byLabel("Name").id, valueRef: "DISPLAY_NAME" });
      await session.execute({ tool: "FILL", controlId: byLabel("Email Address").id, valueRef: "EMAIL" });
      await session.execute({ tool: "FILL", controlId: byLabel("Password").id, valueRef: "PASSWORD" });
      await session.execute({ tool: "FILL", controlId: byLabel("Password Again").id, valueRef: "PASSWORD_CONFIRMATION" });
      await session.execute({ tool: "FILL", controlId: byLabel("Profile Address").id, valueRef: "USERNAME" });
      await session.execute({ tool: "CHECK", controlId: byLabel("I agree to the terms").id });
      await session.execute({ tool: "CLICK", controlId: byLabel("Continue").id });

      expect(resolved).toEqual(["DISPLAY_NAME", "EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"]);
      expect(values.PASSWORD_CONFIRMATION).toBe(values.PASSWORD);
      expect(fixture.diagnostics().registrations).toBe(1);
      expect(session.metrics()).toMatchObject({ registrationSubmissions: 1 });
      expect(JSON.stringify(before)).not.toMatch(/agent-terms@fixture\.invalid|Fixture!Password123/);
    } finally { await session.close(); }
  });

  it("reports cumulative secret-safe current-DOM completion and form readiness", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const values = { EMAIL: "cumulative@fixture.invalid", LOGIN_IDENTIFIER: "cumulative@fixture.invalid", EMAIL_VERIFICATION_CODE: "483921", PASSWORD: "Cumulative!Password123", PASSWORD_CONFIRMATION: "Cumulative!Password123", USERNAME: "cumulative", PROFILE_ADDRESS: "cumulative", WEBSITE: "https://target.invalid", DISPLAY_NAME: "Private biography text" };
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/cumulative-state`, resolveValue: async (ref) => values[ref] });
    try {
      const before = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const initial = before.forms[0]!;
      const byLabel = (label: string) => initial.controls.find((control) => control.label === label)!;
      for (const label of ["Email Address", "Password", "Password Again", "Profile Address"]) expect(byLabel(label).completion).toBe("EMPTY");
      expect(byLabel("I agree to the terms").completion).toBe("UNCHECKED");
      expect(byLabel("Site default").completion).toBe("PRESENT");
      expect(before.completedSemanticActions).toEqual([]);
      expect(initial.controls.find((control) => control.type === "select")).toMatchObject({ completion: "SATISFIED", capabilities: { select: true } });
      expect(initial.progress).toEqual({ requiredControls: 5, satisfiedRequiredControls: 0, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: false });

      for (const [label, valueRef] of [["Email Address", "EMAIL"], ["Password", "PASSWORD"], ["Password Again", "PASSWORD_CONFIRMATION"], ["Profile Address", "USERNAME"]] as const) {
        await expect(session.execute({ tool: "FILL", controlId: byLabel(label).id, valueRef })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      }
      await expect(session.execute({ tool: "FILL", controlId: byLabel("Biography").id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      const filled = await session.observe({ stage: "REGISTERING", previousAction: { tool: "FILL", controlId: byLabel("Profile Address").id, valueRef: "USERNAME" }, previousResult: { ok: true, code: "COMPLETED" } });
      const filledControls = filled.forms[0]!.controls;
      for (const label of ["Email Address", "Password", "Password Again", "Profile Address"]) expect(filledControls.find((control) => control.label === label)?.completion).toBe("SATISFIED");
      expect(filledControls.find((control) => control.label === "Biography")?.completion).toBe("SATISFIED");
      expect(filled.completedSemanticActions).toEqual(expect.arrayContaining([
        { tool: "FILL", controlId: byLabel("Email Address").id, valueRef: "EMAIL" },
        { tool: "FILL", controlId: byLabel("Password").id, valueRef: "PASSWORD" },
        { tool: "FILL", controlId: byLabel("Password Again").id, valueRef: "PASSWORD_CONFIRMATION" },
        { tool: "FILL", controlId: byLabel("Profile Address").id, valueRef: "USERNAME" }
      ]));
      expect(filled.forms[0]!.progress).toMatchObject({ requiredControls: 5, satisfiedRequiredControls: 4, formReadyForSubmit: false });
      expect(JSON.stringify(filled)).not.toMatch(/cumulative@fixture\.invalid|Cumulative!Password123|Private biography text|site-default|"length"/);
      await expect(session.execute({ tool: "FILL", controlId: byLabel("Email Address").id, valueRef: "EMAIL" })).resolves.toEqual({ ok: false, code: "CONTROL_ALREADY_SATISFIED", detail: "control already has the intended semantic state", retrySameAction: false, browserMutation: false });

      await expect(session.execute({ tool: "CHECK", controlId: byLabel("I agree to the terms").id })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      const ready = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CHECK", controlId: byLabel("I agree to the terms").id }, previousResult: { ok: true, code: "COMPLETED" } });
      expect(ready.forms[0]!.controls.find((control) => control.label === "I agree to the terms")?.completion).toBe("CHECKED");
      expect(ready.forms[0]!.progress).toEqual({ requiredControls: 5, satisfiedRequiredControls: 5, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true });

      const clear = ready.actions.find((control) => control.label === "Clear email")!;
      await expect(session.execute({ tool: "CLICK", controlId: clear.id })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      const cleared = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CLICK", controlId: clear.id }, previousResult: { ok: true, code: "COMPLETED" } });
      const clearedEmail = cleared.forms[0]!.controls.find((control) => control.label === "Email Address")!;
      expect(clearedEmail.completion).toBe("EMPTY");
      expect(cleared.completedSemanticActions).not.toContainEqual(expect.objectContaining({ controlId: clearedEmail.id }));
      expect(cleared.forms[0]!.progress).toMatchObject({ satisfiedRequiredControls: 4, formReadyForSubmit: false });
      await expect(session.execute({ tool: "FILL", controlId: clearedEmail.id, valueRef: "EMAIL" })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
    } finally { await session.close(); }
  });

  it("keeps the bare and www host policy consistent across open, navigate, and observe", async () => {
    fixture = await startDeterministicCanaryFixture();
    const fixtureUrl = new URL(fixture.baseUrl);
    const wwwUrl = `http://www.localhost:${fixtureUrl.port}/register`;
    const bareUrl = `http://localhost:${fixtureUrl.port}/register`;
    const session = await new PlatformDslRuntime().openAgentSession({ domain: "localhost", startUrl: wwwUrl, resolveValue: async () => "unused" });
    try {
      const initial = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      expect(new URL(initial.currentUrl).hostname).toBe("www.localhost");

      await expect(session.execute({ tool: "NAVIGATE", url: bareUrl })).resolves.toMatchObject({ ok: true });
      const navigated = await session.observe({ stage: "REGISTERING", previousAction: { tool: "NAVIGATE", url: bareUrl }, previousResult: { ok: true, code: "COMPLETED" } });
      expect(new URL(navigated.currentUrl).hostname).toBe("localhost");
    } finally { await session.close(); }
  });

  it("publishes only runtime-actionable fill capabilities and returns typed execution failures", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/form-actionability`, resolveValue: async () => "value" });
    try {
      const observed = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const controls = observed.forms.flatMap((form) => form.controls);
      const byLabel = (label: string) => controls.find((control) => control.label === label)!;

      expect(byLabel("Normal").capabilities).toMatchObject({ fill: true, check: false, click: false, select: false });
      expect(byLabel("Rich text").capabilities.fill).toBe(true);
      for (const label of ["Hidden", "Disabled", "Readonly", "Unsupported"]) expect(byLabel(label).capabilities.fill).toBe(false);
      await expect(session.execute({ tool: "FILL", controlId: byLabel("Normal").id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      await expect(session.execute({ tool: "FILL", controlId: byLabel("Rich text").id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
      for (const label of ["Hidden", "Disabled", "Readonly", "Unsupported"]) {
        await expect(session.execute({ tool: "FILL", controlId: byLabel(label).id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: false, code: "CONTROL_NOT_ACTIONABLE", retrySameAction: false });
      }
    } finally { await session.close(); }
  }, 20_000);

  it("returns a typed timeout when actionability changes after precheck", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/post-precheck-timeout`, resolveValue: async () => { await new Promise((resolve) => setTimeout(resolve, 2_500)); return "value"; } });
    try {
      const observed = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const late = observed.forms[0]!.controls.find((control) => control.label === "Late timeout")!;
      expect(late.capabilities.fill).toBe(true);
      await expect(session.execute({ tool: "FILL", controlId: late.id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: false, code: "CONTROL_ACTIONABILITY_TIMEOUT", retrySameAction: false });
    } finally { await session.close(); }
  }, 15_000);

  it("does not reuse a semantic control id after the DOM element is replaced", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/form-actionability`, resolveValue: async () => "value" });
    try {
      const before = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const original = before.forms.flatMap((form) => form.controls).find((control) => control.label === "Replaceable")!;
      const replace = before.actions.find((control) => control.label === "Replace field")!;
      await session.execute({ tool: "CLICK", controlId: replace.id });

      await expect(session.execute({ tool: "FILL", controlId: original.id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: false, code: "CONTROL_STALE", retrySameAction: false });
      const after = await session.observe({ stage: "REGISTERING", previousAction: { tool: "CLICK", controlId: replace.id }, previousResult: { ok: true, code: "COMPLETED" } });
      const replacement = after.forms.flatMap((form) => form.controls).find((control) => control.label === "Replaceable")!;
      expect(replacement.id).not.toBe(original.id);
      await expect(session.execute({ tool: "FILL", controlId: replacement.id, valueRef: "DISPLAY_NAME" })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
    } finally { await session.close(); }
  });

  it("blocks required non-actionable controls but permits optional ones", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const runtime = new PlatformDslRuntime();
    const required = await runtime.openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/required-non-actionable`, resolveValue: async () => "value" });
    try {
      const observed = await required.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const submit = observed.actions.find((control) => control.label === "Submit required")!;
      expect(observed.forms[0]!.progress).toEqual({ requiredControls: 1, satisfiedRequiredControls: 0, blockingRequiredControls: 1, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: false });
      await expect(required.execute({ tool: "CLICK", controlId: submit.id })).resolves.toMatchObject({ ok: false, code: "REQUIRED_CONTROL_NOT_ACTIONABLE", retrySameAction: false });
    } finally { await required.close(); }

    const optional = await runtime.openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/optional-non-actionable`, resolveValue: async () => "value" });
    try {
      const observed = await optional.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const submit = observed.actions.find((control) => control.label === "Submit optional")!;
      expect(observed.forms[0]!.progress).toEqual({ requiredControls: 0, satisfiedRequiredControls: 0, blockingRequiredControls: 0, serverBlockingControls: 0, submitCandidateAvailable: true, formReadyForSubmit: true });
      await expect(optional.execute({ tool: "CLICK", controlId: submit.id })).resolves.toMatchObject({ ok: true, code: "COMPLETED" });
    } finally { await optional.close(); }
  });

  it("recognizes an ordinary button without an explicit type as an actionable form submit", async () => {
    fixture = await startDeterministicCanaryFixture();
    const url = new URL(fixture.baseUrl);
    const session = await new PlatformDslRuntime().openAgentSession({ domain: url.hostname, startUrl: `${fixture.baseUrl}/implicit-submit`, resolveValue: async () => "unused" });
    try {
      const observed = await session.observe({ stage: "REGISTERING", previousAction: null, previousResult: null });
      const control = observed.forms[0]!.controls.find((candidate) => candidate.label === "Create account")!;
      expect(control).toMatchObject({ type: "submit", capabilities: { click: true } });
      expect(observed.forms[0]!.progress).toMatchObject({ submitCandidateAvailable: true, formReadyForSubmit: true });
      await expect(session.execute({ tool: "CLICK", controlId: control.id })).resolves.toMatchObject({ ok: true, registrationSubmitTransition: { dispatch: "REQUEST_DISPATCHED" } });
      expect(fixture.diagnostics().registrations).toBe(1);
    } finally { await session.close(); }
  });
});
