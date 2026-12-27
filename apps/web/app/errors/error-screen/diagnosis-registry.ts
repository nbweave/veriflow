import type { SessionOwner } from "../../../lib/session-generation";
import { getSessionOwner } from "../../../lib/session-generation";

export type DiagnosisOutcome = { status: "success" } | { status: "error"; message: string };

export interface DiagnosisTicket {
  readonly errorId: string;
  readonly generation: number;
  isCurrent(): boolean;
  settle(outcome: DiagnosisOutcome): void;
}

export interface DiagnosisEvent {
  generation: number;
  errorId: string;
  outcome: DiagnosisOutcome;
}

export interface DiagnosisRegistry {
  begin(errorId: string): DiagnosisTicket | undefined;
  // undefined if session identity is null OR errorId already pending in the CURRENT generation.
  getPending(): ReadonlySet<string>; // current generation only; stable reference until change
  subscribe(listener: () => void): () => void; // pending-set changes (incl. generation retire)
  onOutcome(listener: (event: DiagnosisEvent) => void): () => void;
}

const EMPTY_PENDING: ReadonlySet<string> = Object.freeze(new Set<string>());

export function createDiagnosisRegistry(session: SessionOwner): DiagnosisRegistry {
  let currentGeneration = session.getSnapshot().generation;
  const generationEntries = new Map<number, Map<string, object>>();
  let pendingSet: ReadonlySet<string> = EMPTY_PENDING;

  const pendingListeners = new Set<() => void>();
  const outcomeListeners = new Set<(event: DiagnosisEvent) => void>();

  function notifyPending(): void {
    const listeners = Array.from(pendingListeners);
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Listener exceptions must not prevent other listeners from running.
      }
    }
  }

  function notifyOutcome(event: DiagnosisEvent): void {
    const listeners = Array.from(outcomeListeners);
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Listener exceptions must not prevent other listeners from running.
      }
    }
  }

  session.subscribe(() => {
    const snapshot = session.getSnapshot();
    if (snapshot.generation !== currentGeneration) {
      currentGeneration = snapshot.generation;
      const currentMap = generationEntries.get(currentGeneration);
      pendingSet = currentMap && currentMap.size > 0 ? new Set(currentMap.keys()) : EMPTY_PENDING;
      notifyPending();
    }
  });

  const registry: DiagnosisRegistry = {
    begin(errorId: string): DiagnosisTicket | undefined {
      const snapshot = session.getSnapshot();
      if (snapshot.identity === null) {
        return undefined;
      }
      const gen = snapshot.generation;
      let map = generationEntries.get(gen);
      if (!map) {
        map = new Map<string, object>();
        generationEntries.set(gen, map);
      }
      if (map.has(errorId)) {
        return undefined;
      }
      const token = {};
      map.set(errorId, token);
      pendingSet = new Set(map.keys());
      notifyPending();

      let settled = false;
      const ticket: DiagnosisTicket = {
        errorId,
        generation: gen,
        isCurrent(): boolean {
          return (
            !settled &&
            session.getSnapshot().generation === gen &&
            generationEntries.get(gen)?.get(errorId) === token
          );
        },
        settle(outcome: DiagnosisOutcome): void {
          if (settled) {
            return;
          }
          settled = true;
          const genMap = generationEntries.get(gen);
          if (genMap?.get(errorId) === token) {
            genMap.delete(errorId);
          }
          if (session.getSnapshot().generation === gen) {
            pendingSet = genMap && genMap.size > 0 ? new Set(genMap.keys()) : EMPTY_PENDING;
            notifyPending();
            notifyOutcome({
              generation: gen,
              errorId,
              outcome,
            });
          }
        },
      };

      return ticket;
    },

    getPending(): ReadonlySet<string> {
      return pendingSet;
    },

    subscribe(listener: () => void): () => void {
      pendingListeners.add(listener);
      return () => {
        pendingListeners.delete(listener);
      };
    },

    onOutcome(listener: (event: DiagnosisEvent) => void): () => void {
      outcomeListeners.add(listener);
      return () => {
        outcomeListeners.delete(listener);
      };
    },
  };

  return registry;
}

const inertServerRegistry: DiagnosisRegistry = Object.freeze({
  begin(_errorId: string): DiagnosisTicket | undefined {
    return undefined;
  },
  getPending(): ReadonlySet<string> {
    return EMPTY_PENDING;
  },
  subscribe(_listener: () => void): () => void {
    return () => {};
  },
  onOutcome(_listener: (event: DiagnosisEvent) => void): () => void {
    return () => {};
  },
});

let browserRegistrySingleton: DiagnosisRegistry | null = null;

export function getDiagnosisRegistry(): DiagnosisRegistry {
  if (typeof window === "undefined") {
    return inertServerRegistry;
  }
  if (!browserRegistrySingleton) {
    browserRegistrySingleton = createDiagnosisRegistry(getSessionOwner());
  }
  return browserRegistrySingleton;
}
