-- Retire the legacy and VNext one-shot execution-grant subsystem.
-- VNext writes its durable mutation intent directly; no human approval or
-- consumable grant remains in the execution path.
DROP TABLE IF EXISTS "RegistrationExecutionApprovalConsumption";
DROP TABLE IF EXISTS "RegistrationExecutionApproval";
