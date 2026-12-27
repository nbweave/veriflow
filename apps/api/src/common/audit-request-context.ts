import { Injectable } from "@nestjs/common";
import { AsyncLocalStorage } from "node:async_hooks";

interface AuditRequestState {
  written: boolean;
}

@Injectable()
export class AuditRequestContext {
  private readonly storage = new AsyncLocalStorage<AuditRequestState>();

  run(next: () => void) {
    this.storage.run({ written: false }, next);
  }

  markWritten() {
    const state = this.storage.getStore();
    if (state) state.written = true;
  }

  wasWritten() {
    return this.storage.getStore()?.written ?? false;
  }
}
