-- Canonical VNext results are owned by PlacementAttempt/PlacementEvidence.
-- Historical Job/Placement projections remain readable, but no new row or
-- update may make the retired compatibility graph authoritative again.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM "Job"
     WHERE "sourceLane" = 'VNEXT'
       AND "status"::text IN ('queued', 'running', 'retrying')
  ) THEN
    RAISE EXCEPTION 'ACTIVE_VNEXT_LEGACY_JOB_PREEXISTS'
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

CREATE FUNCTION "guard_retired_vnext_legacy_projection"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW."sourceLane" = 'VNEXT' THEN
    RAISE EXCEPTION 'VNEXT_LEGACY_PROJECTION_RETIRED'
      USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'UPDATE' AND (OLD."sourceLane" = 'VNEXT' OR NEW."sourceLane" = 'VNEXT') THEN
    RAISE EXCEPTION 'VNEXT_LEGACY_PROJECTION_RETIRED'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Job_guard_vnext_projection_retired"
  BEFORE INSERT OR UPDATE ON "Job"
  FOR EACH ROW EXECUTE FUNCTION "guard_retired_vnext_legacy_projection"();

CREATE TRIGGER "Placement_guard_vnext_projection_retired"
  BEFORE INSERT OR UPDATE ON "Placement"
  FOR EACH ROW EXECUTE FUNCTION "guard_retired_vnext_legacy_projection"();
