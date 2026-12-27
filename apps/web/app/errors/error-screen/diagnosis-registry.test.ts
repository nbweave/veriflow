import { describe, expect, it, vi } from "vitest";
import { createSessionOwner } from "../../../lib/session-generation";
import {
  createDiagnosisRegistry,
  getDiagnosisRegistry,
} from "./diagnosis-registry";

describe("DiagnosisRegistry", () => {
  it("begin refused while identity null; allowed after confirm", () => {
    const session = createSessionOwner();
    const registry = createDiagnosisRegistry(session);

    expect(session.getSnapshot().identity).toBeNull();
    const ticketBefore = registry.begin("err-1");
    expect(ticketBefore).toBeUndefined();
    expect(registry.getPending().size).toBe(0);

    session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    expect(session.getSnapshot().identity).not.toBeNull();

    const ticketAfter = registry.begin("err-1");
    expect(ticketAfter).toBeDefined();
    expect(ticketAfter?.errorId).toBe("err-1");
    expect(ticketAfter?.generation).toBe(0);
    expect(ticketAfter?.isCurrent()).toBe(true);
    expect(registry.getPending().has("err-1")).toBe(true);
  });

  it("same id refused while pending in current generation; different id allowed; synchronous double begin → one ticket", () => {
    const session = createSessionOwner();
    session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    const registry = createDiagnosisRegistry(session);

    const ticket1 = registry.begin("err-1");
    const ticket1b = registry.begin("err-1"); // synchronous double begin
    expect(ticket1).toBeDefined();
    expect(ticket1b).toBeUndefined();

    const ticket2 = registry.begin("err-2");
    expect(ticket2).toBeDefined();

    const pending = registry.getPending();
    expect(pending.size).toBe(2);
    expect(pending.has("err-1")).toBe(true);
    expect(pending.has("err-2")).toBe(true);
  });

  it("registry survives observer unsubscribe/resubscribe (remount): pending set still contains id; outcome delivered to the NEW listener only", () => {
    const session = createSessionOwner();
    session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    const registry = createDiagnosisRegistry(session);

    const oldPendingListener = vi.fn();
    const oldOutcomeListener = vi.fn();
    const unsubPending1 = registry.subscribe(oldPendingListener);
    const unsubOutcome1 = registry.onOutcome(oldOutcomeListener);

    const ticket = registry.begin("err-1")!;
    expect(ticket).toBeDefined();
    expect(oldPendingListener).toHaveBeenCalledTimes(1);

    // Simulate unmount: unsubscribe observer 1
    unsubPending1();
    unsubOutcome1();

    // Pending set still contains id after unmount
    expect(registry.getPending().has("err-1")).toBe(true);

    // Simulate remount: observer 2 subscribes
    const newPendingListener = vi.fn();
    const newOutcomeListener = vi.fn();
    const unsubPending2 = registry.subscribe(newPendingListener);
    const unsubOutcome2 = registry.onOutcome(newOutcomeListener);

    expect(registry.getPending().has("err-1")).toBe(true);

    // Settle the pending ticket
    ticket.settle({ status: "success" });

    // Outcome delivered to new listener only
    expect(oldOutcomeListener).not.toHaveBeenCalled();
    expect(newOutcomeListener).toHaveBeenCalledTimes(1);
    expect(newOutcomeListener).toHaveBeenCalledWith({
      generation: 0,
      errorId: "err-1",
      outcome: { status: "success" },
    });

    // Pending listener 2 notified of removal
    expect(oldPendingListener).toHaveBeenCalledTimes(1); // from begin only
    expect(newPendingListener).toHaveBeenCalledTimes(1);
    expect(registry.getPending().has("err-1")).toBe(false);

    unsubPending2();
    unsubOutcome2();
  });

  it("settle removes only own entry; stale ticket settle after a re-begin (simulate via retire) cannot remove newer entry", () => {
    const session = createSessionOwner();
    session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    const registry = createDiagnosisRegistry(session);

    const t0 = registry.begin("err-1")!;
    expect(t0).toBeDefined();

    // Retire for logout, then deliberate new login to confirm new user
    session.retire("logout");
    session.retire("login");
    const gen = session.getSnapshot().generation;
    session.confirm({ sub: "user-2", jti: "jti-2" }, gen);

    // New ticket for same id in new gen
    const t1 = registry.begin("err-1")!;
    expect(t1).toBeDefined();
    expect(t1.generation).toBe(gen);
    expect(t1.isCurrent()).toBe(true);
    expect(t0.isCurrent()).toBe(false);

    const outcomeListener = vi.fn();
    registry.onOutcome(outcomeListener);

    // Settle stale ticket t0
    t0.settle({ status: "error", message: "stale" });

    // Must not remove t1 or emit outcome
    expect(outcomeListener).not.toHaveBeenCalled();
    expect(t1.isCurrent()).toBe(true);
    expect(registry.getPending().has("err-1")).toBe(true);

    // Settle t1
    t1.settle({ status: "success" });
    expect(outcomeListener).toHaveBeenCalledTimes(1);
    expect(outcomeListener).toHaveBeenCalledWith({
      generation: gen,
      errorId: "err-1",
      outcome: { status: "success" },
    });
    expect(t1.isCurrent()).toBe(false);
    expect(registry.getPending().has("err-1")).toBe(false);

    // Repeated settle on t1 does nothing
    t1.settle({ status: "error", message: "double" });
    expect(outcomeListener).toHaveBeenCalledTimes(1);
  });

  it.each(["logout", "login", "identity-changed"] as const)(
    "retire(%s): pending view empty, subscribers notified, old ticket isCurrent false, old settle emits nothing and cannot unlock/lock new generation; new begin for same id allowed",
    (reason) => {
      const session = createSessionOwner();
      session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
      const registry = createDiagnosisRegistry(session);

      const pendingListener = vi.fn();
      const outcomeListener = vi.fn();
      registry.subscribe(pendingListener);
      registry.onOutcome(outcomeListener);

      const oldTicket = registry.begin("err-1")!;
      expect(oldTicket.isCurrent()).toBe(true);
      expect(registry.getPending().has("err-1")).toBe(true);
      expect(pendingListener).toHaveBeenCalledTimes(1);

      // Retire
      session.retire(reason);

      // Pending view empty, subscribers notified
      expect(registry.getPending().size).toBe(0);
      expect(pendingListener).toHaveBeenCalledTimes(2);

      // Old ticket isCurrent false
      expect(oldTicket.isCurrent()).toBe(false);

      // Old settle emits nothing and cannot unlock/lock new generation
      oldTicket.settle({ status: "success" });
      expect(outcomeListener).not.toHaveBeenCalled();
      expect(registry.getPending().size).toBe(0);

      // Confirm identity in new generation (retire for logout requires deliberate new login before confirm)
      if (reason === "logout") {
        session.retire("login");
      }
      session.confirm({ sub: "user-new", jti: "jti-new" }, session.getSnapshot().generation);

      // New begin for same id allowed
      const newTicket = registry.begin("err-1");
      expect(newTicket).toBeDefined();
      expect(newTicket?.isCurrent()).toBe(true);
      expect(newTicket?.generation).toBe(session.getSnapshot().generation);
      expect(registry.getPending().has("err-1")).toBe(true);
    }
  );

  it("no outcome listener → event dropped; later subscriber receives nothing", () => {
    const session = createSessionOwner();
    session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    const registry = createDiagnosisRegistry(session);

    const ticket = registry.begin("err-1")!;
    ticket.settle({ status: "success" });

    const outcomeListener = vi.fn();
    registry.onOutcome(outcomeListener);

    expect(outcomeListener).not.toHaveBeenCalled();
  });

  it("no timers created; ticket exposes no AbortSignal", () => {
    vi.useFakeTimers();
    try {
      const session = createSessionOwner();
      session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
      const registry = createDiagnosisRegistry(session);

      const ticket = registry.begin("err-1")!;
      expect(vi.getTimerCount()).toBe(0);
      expect("signal" in ticket).toBe(false);
      expect((ticket as unknown as Record<string, unknown>).signal).toBeUndefined();

      ticket.settle({ status: "success" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("getPending() reference is stable until change", () => {
    const session = createSessionOwner();
    session.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    const registry = createDiagnosisRegistry(session);

    const initialPending = registry.getPending();
    expect(registry.getPending()).toBe(initialPending);

    const ticket = registry.begin("err-1")!;
    const afterBegin = registry.getPending();
    expect(afterBegin).not.toBe(initialPending);
    expect(registry.getPending()).toBe(afterBegin);

    ticket.settle({ status: "success" });
    const afterSettle = registry.getPending();
    expect(afterSettle).not.toBe(afterBegin);
    expect(registry.getPending()).toBe(afterSettle);
  });

  it("getDiagnosisRegistry returns inert registry on server (window undefined)", () => {
    expect(typeof window).toBe("undefined");
    const serverRegistry = getDiagnosisRegistry();
    expect(serverRegistry.begin("err-1")).toBeUndefined();
    expect(serverRegistry.getPending().size).toBe(0);

    const unsubSub = serverRegistry.subscribe(() => {});
    expect(() => unsubSub()).not.toThrow();

    const unsubOut = serverRegistry.onOutcome(() => {});
    expect(() => unsubOut()).not.toThrow();
  });

  it("getDiagnosisRegistry in browser environment returns lazily created singleton", () => {
    vi.stubGlobal("window", {});
    try {
      const reg1 = getDiagnosisRegistry();
      const reg2 = getDiagnosisRegistry();
      expect(reg1).toBe(reg2);
      expect(reg1.getPending().size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
