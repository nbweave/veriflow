import { describe, expect, it, vi } from "vitest";
import {
  createSessionOwner,
  getSessionOwner,
  parseSessionIdentity,
  SERVER_SESSION_SNAPSHOT,
} from "./session-generation";

describe("session-generation", () => {
  it("initial snapshot { generation: 0, identity: null }; snapshot reference stable across no-op calls", () => {
    const owner = createSessionOwner();
    const initial = owner.getSnapshot();
    expect(initial).toEqual({ generation: 0, identity: null });
    expect(Object.isFrozen(initial)).toBe(true);

    // Calling getSnapshot multiple times returns identical reference
    expect(owner.getSnapshot()).toBe(initial);

    // Stale confirm is a no-op: reference stays identical
    const confirmResult = owner.confirm({ sub: "user-1", jti: "jti-1" }, 999);
    expect(confirmResult).toBe(false);
    expect(owner.getSnapshot()).toBe(initial);

    // Stale retire is a no-op: reference stays identical
    const retireResult = owner.retire("logout", 999);
    expect(retireResult).toBe(false);
    expect(owner.getSnapshot()).toBe(initial);
  });

  it("confirm on null identity sets identity without bumping generation; same sub+jti is a no-op (no notify)", () => {
    const owner = createSessionOwner();
    const listener = vi.fn();
    owner.subscribe(listener);

    expect(owner.getSnapshot().identity).toBeNull();
    expect(owner.getSnapshot().generation).toBe(0);

    const res1 = owner.confirm({ sub: "user-1", jti: "token-1" }, 0);
    expect(res1).toBe(true);
    expect(owner.getSnapshot()).toEqual({
      generation: 0,
      identity: { sub: "user-1", jti: "token-1" },
    });
    expect(listener).toHaveBeenCalledTimes(1);

    // Calling confirm with the same sub and same jti
    const snapshotBefore = owner.getSnapshot();
    const res2 = owner.confirm({ sub: "user-1", jti: "token-1" }, 0);
    expect(res2).toBe(true);
    expect(owner.getSnapshot()).toBe(snapshotBefore);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("confirm with different jti (same sub) and with different sub: generation bumps exactly once, identity replaced, listeners notified", () => {
    const owner = createSessionOwner();
    const listener = vi.fn();
    owner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    expect(owner.getSnapshot()).toEqual({
      generation: 0,
      identity: { sub: "user-1", jti: "jti-1" },
    });

    owner.subscribe(listener);

    // Different jti, same sub:
    const resJti = owner.confirm({ sub: "user-1", jti: "jti-2" }, 0);
    expect(resJti).toBe(true);
    expect(owner.getSnapshot().generation).toBe(1);
    expect(owner.getSnapshot().identity).toEqual({ sub: "user-1", jti: "jti-2" });
    expect(listener).toHaveBeenCalled();

    listener.mockClear();

    // Different sub:
    const resSub = owner.confirm({ sub: "user-2", jti: "jti-3" }, 1);
    expect(resSub).toBe(true);
    expect(owner.getSnapshot().generation).toBe(2);
    expect(owner.getSnapshot().identity).toEqual({ sub: "user-2", jti: "jti-3" });
    expect(listener).toHaveBeenCalled();
  });

  it("confirm/retire with stale observedGeneration: return false, no change, no notify", () => {
    const owner = createSessionOwner();
    owner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    const currentSnapshot = owner.getSnapshot();

    const listener = vi.fn();
    owner.subscribe(listener);

    // confirm with stale generation (e.g. 5 vs 0)
    const confirmResult = owner.confirm({ sub: "user-2", jti: "jti-2" }, 5);
    expect(confirmResult).toBe(false);
    expect(owner.getSnapshot()).toBe(currentSnapshot);
    expect(listener).not.toHaveBeenCalled();

    // retire with stale generation (e.g. 5 vs 0)
    const retireResult = owner.retire("logout", 5);
    expect(retireResult).toBe(false);
    expect(owner.getSnapshot()).toBe(currentSnapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it("retire without observedGeneration always bumps and nulls identity, notifies synchronously before returning", () => {
    const owner = createSessionOwner();
    owner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    expect(owner.getSnapshot().identity).not.toBeNull();
    const genBefore = owner.getSnapshot().generation;

    let notifySeenInsideListener = false;
    const listener = vi.fn(() => {
      const snap = owner.getSnapshot();
      expect(snap.generation).toBe(genBefore + 1);
      expect(snap.identity).toBeNull();
      notifySeenInsideListener = true;
    });
    owner.subscribe(listener);

    const res = owner.retire("logout");
    expect(res).toBe(true);
    expect(notifySeenInsideListener).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(owner.getSnapshot().generation).toBe(genBefore + 1);
    expect(owner.getSnapshot().identity).toBeNull();

    // Calling retire again when identity is already null still bumps generation and notifies
    const genBefore2 = owner.getSnapshot().generation;
    const res2 = owner.retire("login");
    expect(res2).toBe(true);
    expect(owner.getSnapshot().generation).toBe(genBefore2 + 1);
    expect(owner.getSnapshot().identity).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("listener that throws does not stop other listeners; unsubscribe works; double unsubscribe safe", () => {
    const owner = createSessionOwner();
    const throwingListener = vi.fn(() => {
      throw new Error("listener failure");
    });
    const regularListener1 = vi.fn();
    const regularListener2 = vi.fn();

    const unsubThrowing = owner.subscribe(throwingListener);
    const unsubRegular1 = owner.subscribe(regularListener1);
    const unsubRegular2 = owner.subscribe(regularListener2);

    expect(() => {
      owner.retire("logout");
    }).not.toThrow();

    expect(throwingListener).toHaveBeenCalledTimes(1);
    expect(regularListener1).toHaveBeenCalledTimes(1);
    expect(regularListener2).toHaveBeenCalledTimes(1);

    // Unsubscribe works
    unsubRegular1();
    owner.retire("logout");
    expect(regularListener1).toHaveBeenCalledTimes(1);
    expect(regularListener2).toHaveBeenCalledTimes(2);

    // Double unsubscribe is safe
    expect(() => {
      unsubRegular1();
      unsubRegular1();
      unsubThrowing();
      unsubRegular2();
    }).not.toThrow();
  });

  it("parseSessionIdentity: real payload with jti → {sub,jti}; mock payload without jti → {sub, jti:null}; empty sub, non-object, array, null → null; returned object has only sub and jti keys", () => {
    // Real payload with jti
    const realPayload = {
      sub: "usr_12345",
      jti: "token_abc",
      email: "user@example.com",
      role: "admin",
      exp: 1726000000,
    };
    const realResult = parseSessionIdentity(realPayload);
    expect(realResult).toEqual({
      sub: "usr_12345",
      jti: "token_abc",
    });
    expect(Object.keys(realResult!).sort()).toEqual(["jti", "sub"]);

    // Mock payload without jti
    const mockPayload = {
      sub: "viewer-1",
      email: "viewer@example.com",
      role: "viewer",
    };
    const mockResult = parseSessionIdentity(mockPayload);
    expect(mockResult).toEqual({
      sub: "viewer-1",
      jti: null,
    });
    expect(Object.keys(mockResult!).sort()).toEqual(["jti", "sub"]);

    // Mock payload with explicit null jti
    const mockWithNullJti = { sub: "viewer-1", jti: null };
    expect(parseSessionIdentity(mockWithNullJti)).toEqual({ sub: "viewer-1", jti: null });

    // Empty sub
    expect(parseSessionIdentity({ sub: "", jti: "tok_123" })).toBeNull();
    expect(parseSessionIdentity({ sub: "   ", jti: "tok_123" })).toBeNull();
    expect(parseSessionIdentity({ jti: "tok_123" })).toBeNull();

    // Non-object
    expect(parseSessionIdentity("not-an-object")).toBeNull();
    expect(parseSessionIdentity(12345)).toBeNull();
    expect(parseSessionIdentity(true)).toBeNull();
    expect(parseSessionIdentity(undefined)).toBeNull();

    // Array
    expect(parseSessionIdentity([{ sub: "user-1" }])).toBeNull();

    // Null
    expect(parseSessionIdentity(null)).toBeNull();
  });

  it("getSessionOwner with window undefined (default Vitest node env) returns inert owner: getSnapshot() === SERVER_SESSION_SNAPSHOT before and after retire/confirm", () => {
    expect(typeof window).toBe("undefined");
    const owner = getSessionOwner();

    expect(owner.getSnapshot()).toBe(SERVER_SESSION_SNAPSHOT);
    expect(owner.getSnapshot()).toEqual({ generation: 0, identity: null });

    const retireRet = owner.retire("logout");
    expect(retireRet).toBe(false);
    expect(owner.getSnapshot()).toBe(SERVER_SESSION_SNAPSHOT);

    const confirmRet = owner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
    expect(confirmRet).toBe(false);
    expect(owner.getSnapshot()).toBe(SERVER_SESSION_SNAPSHOT);

    const listener = vi.fn();
    const unsub = owner.subscribe(listener);
    owner.retire("login");
    owner.confirm({ sub: "user-2", jti: "jti-2" }, 0);
    expect(listener).not.toHaveBeenCalled();
    expect(() => unsub()).not.toThrow();
    expect(owner.getSnapshot()).toBe(SERVER_SESSION_SNAPSHOT);
  });

  it("getSessionOwner in browser environment returns lazily created singleton", () => {
    vi.stubGlobal("window", {});
    try {
      const owner1 = getSessionOwner();
      const owner2 = getSessionOwner();
      expect(owner1).toBe(owner2);
      expect(owner1.getSnapshot()).toEqual({ generation: 0, identity: null });
      owner1.confirm({ sub: "browser-sub", jti: "browser-jti" }, 0);
      expect(owner2.getSnapshot().identity).toEqual({ sub: "browser-sub", jti: "browser-jti" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("pending logout (FIX F5)", () => {
    it("retire('logout') blocks subsequent confirm() from setting identity or bumping generation", () => {
      const owner = createSessionOwner();
      owner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
      expect(owner.getSnapshot().identity).toEqual({ sub: "user-1", jti: "jti-1" });

      const listener = vi.fn();
      owner.subscribe(listener);

      const retireResult = owner.retire("logout", 0);
      expect(retireResult).toBe(true);
      expect(owner.getSnapshot()).toEqual({ generation: 1, identity: null });
      expect(listener).toHaveBeenCalledTimes(1);

      listener.mockClear();

      // Same identity confirm attempt is blocked
      const confirmSame = owner.confirm({ sub: "user-1", jti: "jti-1" }, 1);
      expect(confirmSame).toBe(false);
      expect(owner.getSnapshot()).toEqual({ generation: 1, identity: null });
      expect(listener).not.toHaveBeenCalled();

      // Different identity confirm attempt is also blocked without bumping generation
      const confirmDiff = owner.confirm({ sub: "user-2", jti: "jti-2" }, 1);
      expect(confirmDiff).toBe(false);
      expect(owner.getSnapshot()).toEqual({ generation: 1, identity: null });
      expect(listener).not.toHaveBeenCalled();
    });

    it("deliberate new login via retire('login') clears pending logout and permits confirm()", () => {
      const owner = createSessionOwner();
      owner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
      owner.retire("logout");
      expect(owner.getSnapshot()).toEqual({ generation: 1, identity: null });

      // Blocked during pending logout
      expect(owner.confirm({ sub: "user-2", jti: "jti-2" }, 1)).toBe(false);

      // Deliberate login clears pending logout and bumps generation
      const loginResult = owner.retire("login", 1);
      expect(loginResult).toBe(true);
      expect(owner.getSnapshot()).toEqual({ generation: 2, identity: null });

      // Confirm now succeeds
      const confirmResult = owner.confirm({ sub: "user-2", jti: "jti-2" }, 2);
      expect(confirmResult).toBe(true);
      expect(owner.getSnapshot()).toEqual({
        generation: 2,
        identity: { sub: "user-2", jti: "jti-2" },
      });
    });

    it("stale or subsequent retire('auth-invalid') does not unblock confirm() until retire('login')", () => {
      const owner = createSessionOwner();
      owner.confirm({ sub: "user-1", jti: "jti-1" }, 0);
      owner.retire("logout", 0);
      expect(owner.getSnapshot().generation).toBe(1);

      // Stale auth-invalid (mismatched generation 0 vs 1) returns false, pending logout still active
      const staleAuthRetire = owner.retire("auth-invalid", 0);
      expect(staleAuthRetire).toBe(false);
      expect(owner.getSnapshot().generation).toBe(1);
      expect(owner.confirm({ sub: "user-1", jti: "jti-1" }, 1)).toBe(false);

      // Subsequent current auth-invalid (generation 1) bumps generation but does NOT clear pending logout
      const currentAuthRetire = owner.retire("auth-invalid", 1);
      expect(currentAuthRetire).toBe(true);
      expect(owner.getSnapshot().generation).toBe(2);
      expect(owner.confirm({ sub: "user-1", jti: "jti-1" }, 2)).toBe(false);

      // Unbounded auth-invalid bumps generation but does NOT clear pending logout
      const unboundedAuthRetire = owner.retire("auth-invalid");
      expect(unboundedAuthRetire).toBe(true);
      expect(owner.getSnapshot().generation).toBe(3);
      expect(owner.confirm({ sub: "user-1", jti: "jti-1" }, 3)).toBe(false);
      expect(owner.getSnapshot().identity).toBeNull();

      // Only deliberate login clears pending logout
      owner.retire("login", 3);
      expect(owner.getSnapshot().generation).toBe(4);
      const confirmAfterLogin = owner.confirm({ sub: "user-3", jti: "jti-3" }, 4);
      expect(confirmAfterLogin).toBe(true);
      expect(owner.getSnapshot()).toEqual({
        generation: 4,
        identity: { sub: "user-3", jti: "jti-3" },
      });
    });
  });
});
