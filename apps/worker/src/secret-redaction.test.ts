import { describe, expect, it } from "vitest";
import type { WorkerJobPayload } from "./api-client";
import { redactWorkerSecrets, redactWorkerSecretValue } from "./secret-redaction";

describe("worker secret redaction", () => {
  it("removes mailbox, site-account, proxy and CMS passwords from errors and nested context", () => {
    const job = workerJob();
    const message = [
      job.email?.password,
      job.siteAccount?.password,
      job.proxy?.password,
      job.cms?.auth.applicationPassword
    ].join(" / ");

    expect(redactWorkerSecrets(message, job)).toBe("[redacted] / [redacted] / [redacted] / [redacted]");
    expect(redactWorkerSecretValue({ message, nested: [job.siteAccount?.password] }, job)).toEqual({
      message: "[redacted] / [redacted] / [redacted] / [redacted]",
      nested: ["[redacted]"]
    });
  });
});

function workerJob(): WorkerJobPayload {
  return {
    id: "job-1",
    executorType: "playwright",
    fallbackAction: "none",
    attempt: 1,
    maxAttempts: 3,
    timeoutSeconds: 180,
    project: { id: "project-1", number: "P-1", targetUrl: "https://target.example" },
    site: {
      id: "site-1",
      domain: "site.example",
      url: "https://site.example",
      supportsAnchor: true,
      supportsDescription: true
    },
    email: { id: "email-1", email: "user@example.test", password: "mailbox-secret" },
    siteAccount: { password: "site-account-secret" },
    proxy: { id: "proxy-1", protocol: "http", host: "proxy.example", port: 8080, password: "proxy-secret" },
    cms: {
      credentialId: "cms-1",
      version: 1,
      family: "wordpress",
      apiBaseUrl: "https://site.example/wp-json",
      auth: { kind: "wordpress_application_password", username: "owner", applicationPassword: "cms-secret" }
    }
  };
}
