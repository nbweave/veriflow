// Page-local GET lifecycle. This never retries, starts a timer or performs a mutation.
export interface ReadTicket {
  signal: AbortSignal;
  current: () => boolean;
  finish: () => void;
}

export function createReadSlot() {
  let active = true;
  let pending: { key: string; controller: AbortController } | null = null;

  function invalidate() {
    const previous = pending;
    pending = null;
    previous?.controller.abort();
  }

  return {
    activate() { active = true; },
    dispose() { active = false; invalidate(); },
    invalidate,
    isActive() { return active; },
    isPending() { return pending !== null; },
    begin(key: string, coalesce = false): ReadTicket | null {
      if (!active || (coalesce && pending?.key === key)) return null;
      invalidate();
      const request = { key, controller: new AbortController() };
      pending = request;
      return {
        signal: request.controller.signal,
        current: () => active && pending === request,
        finish: () => { if (pending === request) pending = null; }
      };
    }
  };
}

export type ReadSlot = ReturnType<typeof createReadSlot>;

export async function runLatestRead<T>(
  slot: ReadSlot,
  key: string,
  read: (signal: AbortSignal) => Promise<T>,
  handlers: { start?: () => void; success: (value: T) => void; error: (error: unknown) => void },
  coalesce = false
): Promise<void> {
  const ticket = slot.begin(key, coalesce);
  if (!ticket) return;
  try {
    handlers.start?.();
    let value: T;
    try {
      value = await read(ticket.signal);
    } catch (error) {
      if (ticket.current()) handlers.error(error);
      return;
    }
    // Also guard transports/fixtures which do not observe AbortSignal.
    if (ticket.current()) handlers.success(value);
  } finally {
    ticket.finish();
  }
}

// Missing list responses are not evidence of a genuinely empty collection.
export function requireListResponse<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error("Сервер вернул ответ без списка данных. Повторите загрузку.");
  return value as T[];
}
