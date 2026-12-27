import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { observeSprint500RegistrationMap } from "./sprint500-registration-map-backfill";

describe("Sprint 500 deep registration scan in a real Chromium page", () => {
  let server: Server;
  let origin: string;
  const observedMethods: string[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      observedMethods.push(request.method ?? "");
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/") {
        response.end("<html><body><a href='/konto'>Registrieren</a></body></html>");
        return;
      }
      if (request.url === "/konto") {
        response.end(`
          <html>
            <body>
              <form>
                <input type="email" required>
                <input type="password" required>
                <label><input type="checkbox" required> Terms</label>
                <button type="submit">Create account</button>
              </form>
            </body>
          </html>
        `);
        return;
      }
      if (request.url === "/custom-required") {
        response.end(`
          <html>
            <body>
              <form id="register">
                <input type="email" name="email" required>
                <input type="password" name="password" required>
                <label for="country">Country</label>
                <select id="country" name="country" required>
                  <option value="">Choose</option>
                  <option value="US">United States</option>
                </select>
                <button type="submit">Create account</button>
              </form>
            </body>
          </html>
        `);
        return;
      }
      if (request.url === "/standard-fields") {
        response.end(`
          <html>
            <body>
              <form id="signup">
                <input type="text" name="first_name" required>
                <input type="text" name="last_name" required>
                <input type="email" name="email" required>
                <input type="email" name="email_verify" required>
                <input type="password" name="password" required>
                <input type="password" name="password_confirmation" required>
                <input type="text" name="bday_yyyy" aria-label="Birth year" required>
                <div class="h-captcha" data-sitekey="hcaptcha-site-key"></div>
                <textarea name="h-captcha-response"></textarea>
                <button type="submit">Create account</button>
              </form>
            </body>
          </html>
        `);
        return;
      }
      if (request.url === "/footer-subscribe") {
        response.end(`
          <html>
            <body>
              <form id="register">
                <input type="email" name="email" required>
                <input type="password" name="password" required>
                <button type="submit">Register</button>
              </form>
              <footer>Subscribe to our newsletter. Manage billing preferences.</footer>
            </body>
          </html>
        `);
        return;
      }
      if (request.url === "/modal") {
        response.end(`
          <html>
            <body>
              <button id="open" onclick="document.querySelector('#modal-form').hidden=false">Sign up</button>
              <form id="modal-form" hidden>
                <input type="email" name="email" required>
                <input type="password" name="password" required>
                <button type="submit">Create account</button>
              </form>
            </body>
          </html>
        `);
        return;
      }
      response.statusCode = 404;
      response.end("<html><body>Not found</body></html>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  it("follows a localized registration link, creates structural selectors, and never submits the form", async () => {
    const result = await observeSprint500RegistrationMap(
      {
        id: "candidate-browser-1",
        siteId: "site-browser-1",
        domain: "127.0.0.1",
        url: `${origin}/`,
        registrationUrl: `${origin}/`
      },
      null,
      {
        headless: true,
        navigationTimeoutMs: 5_000,
        settleMs: 0,
        maxRoutes: 8,
        requestPolicy: async () => null
      }
    );

    expect(result).toMatchObject({
      status: "detected",
      admissionStatus: "ready_no_captcha",
      currentUrl: `${origin}/konto`
    });
    if (result.status !== "detected") throw new Error(`unexpected scan result: ${result.status}`);
    expect(result.registrationMap.fields.email?.selector).toContain("input");
    expect(result.registrationMap.fields.password?.selector).toContain("input");
    expect(result.registrationMap.submit.selector).toContain("button");
    expect(result.registrationMap.requiredCheckboxes).toHaveLength(1);
    expect(result.attemptedUrls).toEqual([`${origin}/`, `${origin}/konto`]);
    expect(observedMethods.length).toBeGreaterThan(0);
    expect(new Set(observedMethods)).toEqual(new Set(["GET"]));
  }, 20_000);

  it("turns a standard required select into an executable additional field", async () => {
    const result = await observeSprint500RegistrationMap(
      {
        id: "candidate-browser-custom-required",
        siteId: "site-browser-custom-required",
        domain: "127.0.0.1",
        url: `${origin}/custom-required`,
        registrationUrl: `${origin}/custom-required`
      },
      null,
      {
        headless: true,
        navigationTimeoutMs: 5_000,
        settleMs: 0,
        maxRoutes: 1,
        requestPolicy: async () => null
      }
    );

    expect(result).toMatchObject({
      status: "detected",
      admissionStatus: "ready_no_captcha",
      observation: {
        unsupportedRequiredClipAount: 0,
        additionalFields: [
          {
            name: "country",
            kind: "country",
            inputMode: "select",
            value: "US"
          }
        ]
      },
      registrationMap: {
        additionalFields: [
          {
            name: "country",
            inputMode: "select",
            value: "US"
          }
        ]
      }
    });
  }, 20_000);

  it("supports common identity confirmations and emits an exact hCaptcha contract", async () => {
    const result = await observeSprint500RegistrationMap(
      {
        id: "candidate-browser-standard-fields",
        siteId: "site-browser-standard-fields",
        domain: "127.0.0.1",
        url: `${origin}/standard-fields`,
        registrationUrl: `${origin}/standard-fields`
      },
      null,
      {
        headless: true,
        navigationTimeoutMs: 5_000,
        settleMs: 0,
        maxRoutes: 1,
        requestPolicy: async () => null
      }
    );

    expect(result).toMatchObject({
      status: "detected",
      admissionStatus: "ready_with_captcha",
      registrationMap: {
        fields: {
          email: { source: "detected" },
          password: { source: "detected" },
          passwordConfirmation: { source: "detected" }
        },
        captcha: {
          kind: "hcaptcha",
          siteKey: "hcaptcha-site-key",
          responseSelector: "textarea[name='h-captcha-response']"
        },
        additionalFields: expect.arrayContaining([
          expect.objectContaining({ name: "first_name", value: "Alex" }),
          expect.objectContaining({ name: "last_name", value: "Morgan" }),
          expect.objectContaining({ name: "email_verify", valueSource: "session_email" }),
          expect.objectContaining({ name: "bday_yyyy", kind: "birth_year", value: "1990" })
        ])
      }
    });
  }, 20_000);

  it("does not mistake footer subscription text for a registration paywall", async () => {
    const result = await observeSprint500RegistrationMap(
      {
        id: "candidate-browser-footer-subscribe",
        siteId: "site-browser-footer-subscribe",
        domain: "127.0.0.1",
        url: `${origin}/footer-subscribe`,
        registrationUrl: `${origin}/footer-subscribe`
      },
      null,
      {
        headless: true,
        navigationTimeoutMs: 5_000,
        settleMs: 0,
        maxRoutes: 1,
        requestPolicy: async () => null
      }
    );

    expect(result).toMatchObject({ status: "detected", admissionStatus: "ready_no_captcha" });
  }, 20_000);

  it("opens a safe sign-up modal before declaring that no form exists", async () => {
    const result = await observeSprint500RegistrationMap(
      {
        id: "candidate-browser-modal",
        siteId: "site-browser-modal",
        domain: "127.0.0.1",
        url: `${origin}/modal`,
        registrationUrl: `${origin}/modal`
      },
      null,
      {
        headless: true,
        navigationTimeoutMs: 5_000,
        settleMs: 300,
        maxRoutes: 1,
        requestPolicy: async () => null
      }
    );

    expect(result).toMatchObject({ status: "detected", admissionStatus: "ready_no_captcha" });
  }, 20_000);

  it("blocks private network candidates before Chromium sends a request", async () => {
    const requestsBeforeScan = observedMethods.length;
    const result = await observeSprint500RegistrationMap(
      {
        id: "candidate-private-1",
        siteId: "site-private-1",
        domain: "127.0.0.1",
        url: `${origin}/`,
        registrationUrl: `${origin}/`
      },
      null,
      {
        headless: true,
        navigationTimeoutMs: 5_000,
        settleMs: 0,
        maxRoutes: 2
      }
    );

    expect(result).toMatchObject({
      status: "deferred",
      reason: "browser_request_ip_not_public",
      failureKind: "site",
      retryable: false
    });
    expect(observedMethods).toHaveLength(requestsBeforeScan);
  }, 20_000);
});
