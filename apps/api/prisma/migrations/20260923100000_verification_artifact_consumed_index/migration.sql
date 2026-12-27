-- Email-verification admission refuses an artifact whose consumption was
-- recorded before admission claims existed. That lookup is global by artifact
-- id, and PlatformRunEvent is otherwise indexed only by run, so without this it
-- is a sequential scan taken while admission holds its locks.
--
-- Only FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED rows are indexed, so it stays
-- tiny and costs nothing on every other event insert. The admission query spells
-- the event type as a literal so a generic plan can still prove this predicate.
-- Prisma cannot express an expression index; like the existing partial indexes
-- it lives only in migration SQL.
CREATE INDEX "PlatformRunEvent_verification_consumed_artifact_idx"
  ON "PlatformRunEvent" ((payload->>'artifactId'))
  WHERE "eventType" = 'FULFILLMENT_VERIFICATION_ARTIFACT_CONSUMED';
