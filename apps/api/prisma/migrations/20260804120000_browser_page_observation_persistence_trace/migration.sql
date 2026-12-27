-- Phase 7C: additive runtime-finalization metadata for immutable page evidence.
ALTER TABLE "BrowserPageObservation"
  ADD COLUMN "persistenceMs" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "traceDisposition" TEXT NOT NULL DEFAULT 'context_trace_pending';
