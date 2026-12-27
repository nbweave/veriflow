export interface SessionIdentity {
  sub: string;
  jti: string | null;
}

export interface SessionSnapshot {
  readonly generation: number;
  readonly identity: SessionIdentity | null;
}

export type SessionRetireReason = "logout" | "login" | "auth-invalid" | "identity-changed";

export interface SessionOwner {
  getSnapshot(): SessionSnapshot;
  subscribe(listener: () => void): () => void;
  retire(reason: SessionRetireReason, observedGeneration?: number): boolean;
  confirm(identity: SessionIdentity, observedGeneration: number): boolean;
}

export const SERVER_SESSION_SNAPSHOT: SessionSnapshot = Object.freeze({
  generation: 0,
  identity: null,
});

export function parseSessionIdentity(payload: unknown): SessionIdentity | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.sub !== "string" || record.sub.trim().length === 0) {
    return null;
  }
  const jti = typeof record.jti === "string" && Boolean(record.jti) ? record.jti : null;
  return {
    sub: record.sub,
    jti,
  };
}

export function createSessionOwner(): SessionOwner {
  let snapshot: SessionSnapshot = SERVER_SESSION_SNAPSHOT;
  let pendingLogout = false;
  const listeners = new Set<() => void>();

  function notify(): void {
    const listenersCopy = Array.from(listeners);
    for (const listener of listenersCopy) {
      try {
        listener();
      } catch {
        // Listener exceptions must not prevent other listeners from running.
      }
    }
  }

  const owner: SessionOwner = {
    getSnapshot(): SessionSnapshot {
      return snapshot;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    retire(reason: SessionRetireReason, observedGeneration?: number): boolean {
      if (observedGeneration !== undefined && observedGeneration !== snapshot.generation) {
        return false;
      }
      snapshot = Object.freeze({
        generation: snapshot.generation + 1,
        identity: null,
      });
      if (reason === "logout") {
        pendingLogout = true;
      } else if (reason === "login") {
        pendingLogout = false;
      }
      notify();
      return true;
    },

    confirm(identity: SessionIdentity, observedGeneration: number): boolean {
      if (observedGeneration !== snapshot.generation) {
        return false;
      }
      if (pendingLogout) {
        return false;
      }
      if (snapshot.identity === null) {
        snapshot = Object.freeze({
          generation: snapshot.generation,
          identity: Object.freeze({
            sub: identity.sub,
            jti: identity.jti,
          }),
        });
        notify();
        return true;
      }
      if (snapshot.identity.sub === identity.sub && snapshot.identity.jti === identity.jti) {
        return true;
      }
      owner.retire("identity-changed");
      snapshot = Object.freeze({
        generation: snapshot.generation,
        identity: Object.freeze({
          sub: identity.sub,
          jti: identity.jti,
        }),
      });
      notify();
      return true;
    },
  };

  return owner;
}

const inertServerOwner: SessionOwner = Object.freeze({
  getSnapshot(): SessionSnapshot {
    return SERVER_SESSION_SNAPSHOT;
  },
  subscribe(_listener: () => void): () => void {
    return () => {};
  },
  retire(_reason: SessionRetireReason, _observedGeneration?: number): boolean {
    return false;
  },
  confirm(_identity: SessionIdentity, _observedGeneration: number): boolean {
    return false;
  },
});

let browserOwnerSingleton: SessionOwner | null = null;

export function getSessionOwner(): SessionOwner {
  if (typeof window === "undefined") {
    return inertServerOwner;
  }
  if (!browserOwnerSingleton) {
    browserOwnerSingleton = createSessionOwner();
  }
  return browserOwnerSingleton;
}
