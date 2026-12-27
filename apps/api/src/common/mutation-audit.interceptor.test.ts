import { lastValueFrom, of } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { AuditRequestContext } from "./audit-request-context";
import { isAuditableOperatorMutation, MutationAuditInterceptor } from "./mutation-audit.interceptor";

describe("operator mutation audit", () => {
  it("audits authenticated mutating requests but not reads or anonymous callbacks", () => {
    const user = { sub: "user-1", role: "operator", email: "operator@example.com" } as never;
    expect(isAuditableOperatorMutation("POST", user)).toBe(true);
    expect(isAuditableOperatorMutation("PATCH", user)).toBe(true);
    expect(isAuditableOperatorMutation("GET", user)).toBe(false);
    expect(isAuditableOperatorMutation("POST", undefined)).toBe(false);
  });

  it("tracks whether a specific request already wrote a detailed audit event", async () => {
    const context = new AuditRequestContext();
    await new Promise<void>((resolve) => {
      context.run(() => {
        expect(context.wasWritten()).toBe(false);
        context.markWritten();
        expect(context.wasWritten()).toBe(true);
        resolve();
      });
    });
    expect(context.wasWritten()).toBe(false);
  });

  it("writes a safe fallback event after a successful operator mutation", async () => {
    const audit = { write: vi.fn(async () => undefined) };
    const context = { wasWritten: vi.fn(() => false) };
    const interceptor = new MutationAuditInterceptor(audit as never, context as never);
    const request = {
      method: "PATCH",
      originalUrl: "/api/sites/site-1?view=full",
      user: { sub: "user-1", role: "operator", email: "operator@example.com" }
    };
    const execution = { switchToHttp: () => ({ getRequest: () => request }) };

    await expect(lastValueFrom(interceptor.intercept(execution as never, { handle: () => of({ id: "site-1" }) }))).resolves.toEqual({ id: "site-1" });
    expect(audit.write).toHaveBeenCalledWith({
      userId: "user-1",
      action: "operator.patch",
      entity: "http_request",
      entityId: "site-1",
      metadata: { method: "PATCH", path: "/api/sites/site-1" }
    });
  });

  it("does not duplicate a detailed audit event already written by the service", async () => {
    const audit = { write: vi.fn(async () => undefined) };
    const interceptor = new MutationAuditInterceptor(audit as never, { wasWritten: () => true } as never);
    const execution = {
      switchToHttp: () => ({ getRequest: () => ({ method: "POST", originalUrl: "/api/projects", user: { sub: "user-1" } }) })
    };
    await lastValueFrom(interceptor.intercept(execution as never, { handle: () => of({ id: "project-1" }) }));
    expect(audit.write).not.toHaveBeenCalled();
  });
});
