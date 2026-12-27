-- Additive Phase 4D local-fixture diagnostic state only. It does not create
-- executable adapters or alter any production execution path.
ALTER TYPE "AdapterDraftSandboxStatus" ADD VALUE IF NOT EXISTS 'runtime_error';
