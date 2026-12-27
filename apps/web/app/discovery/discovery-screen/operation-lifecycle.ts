// UI single-flight ownership only. Disposing never cancels or replays a server mutation.
export function createOperationSlot() {
  let active = true;
  let pending: object | null = null;
  return {
    activate() { active = true; },
    dispose() { active = false; pending = null; },
    isActive() { return active; },
    isPending() { return pending !== null; },
    begin() {
      if (!active || pending) return null;
      const operation = {};
      pending = operation;
      return {
        current: () => active && pending === operation,
        finish: () => { if (pending === operation) pending = null; }
      };
    }
  };
}
