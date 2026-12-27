-- K9 corrective migration (2026-11-13):
-- Resolves historical July 2026 application drift of 20260723090000_crowd_placement_shadow_mode
-- on public."CrowdPlacementPlan", where 2-column unique index "CrowdPlacementPlan_projectRunId_siteId_key"
-- on ("projectRunId", "siteId") was created instead of the repository's 3-column unique index
-- "CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key" on ("projectRunId", "targetLinkId", "siteId").
-- Verifies exact pg_catalog index definitions before and after creating the 3-column index and before
-- dropping the 2-column index inside one transaction; on a repository-built database it is a verified no-op.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $k9$
DECLARE
  v_plan_table_oid oid;
  v_rel_oid oid;
  v_rel_kind "char";
  v_table_name text;
  v_am_name text;
  v_is_unique boolean;
  v_is_primary boolean;
  v_is_valid boolean;
  v_is_ready boolean;
  v_natts integer;
  v_nkeyatts integer;
  v_key_cols text[];
  v_has_pred boolean;
  v_has_expr boolean;
  v_has_con_or_dep boolean;
  v_index_def text;
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
  PERFORM pg_catalog.set_config('statement_timeout', '30s', true);

  SELECT c.oid
  INTO v_plan_table_oid
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'CrowdPlacementPlan'
    AND c.relkind = 'r';

  IF v_plan_table_oid IS NULL THEN
    RAISE EXCEPTION 'K9_CROWD_PLACEMENT_PLAN_TABLE_MISSING';
  END IF;

  -- (a) Check pg_catalog for "CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key" in public.
  v_rel_oid := NULL;
  v_rel_kind := NULL;
  SELECT ic.oid, ic.relkind
  INTO v_rel_oid, v_rel_kind
  FROM pg_catalog.pg_class ic
  JOIN pg_catalog.pg_namespace n ON n.oid = ic.relnamespace
  WHERE n.nspname = 'public'
    AND ic.relname = 'CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key';

  IF v_rel_oid IS NOT NULL THEN
    IF v_rel_kind <> 'i' THEN
      RAISE EXCEPTION 'K9_TARGET_RELATION_NOT_INDEX';
    END IF;

    v_table_name := NULL;
    v_am_name := NULL;
    v_is_unique := NULL;
    v_is_primary := NULL;
    v_is_valid := NULL;
    v_is_ready := NULL;
    v_natts := NULL;
    v_nkeyatts := NULL;
    v_key_cols := NULL;
    v_has_pred := NULL;
    v_has_expr := NULL;
    v_has_con_or_dep := NULL;
    v_index_def := NULL;

    SELECT
      tc.relname,
      am.amname,
      ix.indisunique,
      ix.indisprimary,
      ix.indisvalid,
      ix.indisready,
      ix.indnatts::int,
      ix.indnkeyatts::int,
      COALESCE(
        (
          SELECT pg_catalog.array_agg(COALESCE(a.attname, '') ORDER BY k.ord)
          FROM pg_catalog.unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
          LEFT JOIN pg_catalog.pg_attribute a
            ON a.attrelid = tc.oid AND a.attnum = k.attnum AND a.attnum > 0 AND NOT a.attisdropped
          WHERE k.ord <= ix.indnkeyatts
        ),
        ARRAY[]::text[]
      ),
      (ix.indpred IS NOT NULL),
      (ix.indexprs IS NOT NULL),
      (
        EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = ic.oid)
        OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dep
          WHERE dep.refclassid = 'pg_catalog.pg_class'::regclass
            AND dep.refobjid = ic.oid
        )
        OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dep
          WHERE dep.classid = 'pg_catalog.pg_class'::regclass
            AND dep.objid = ic.oid
            AND dep.deptype = 'i'
        )
      ),
      pg_catalog.pg_get_indexdef(ix.indexrelid)
    INTO
      v_table_name,
      v_am_name,
      v_is_unique,
      v_is_primary,
      v_is_valid,
      v_is_ready,
      v_natts,
      v_nkeyatts,
      v_key_cols,
      v_has_pred,
      v_has_expr,
      v_has_con_or_dep,
      v_index_def
    FROM pg_catalog.pg_index ix
    JOIN pg_catalog.pg_class ic ON ic.oid = ix.indexrelid
    JOIN pg_catalog.pg_class tc ON tc.oid = ix.indrelid
    JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
    JOIN pg_catalog.pg_am am ON am.oid = ic.relam
    WHERE ix.indexrelid = v_rel_oid
      AND tn.nspname = 'public'
      AND tc.relkind = 'r';

    IF NOT FOUND
      OR v_table_name IS DISTINCT FROM 'CrowdPlacementPlan'
      OR v_am_name IS DISTINCT FROM 'btree'
      OR v_is_unique IS DISTINCT FROM true
      OR v_is_primary IS DISTINCT FROM false
      OR v_is_valid IS DISTINCT FROM true
      OR v_is_ready IS DISTINCT FROM true
      OR v_natts IS DISTINCT FROM 3
      OR v_nkeyatts IS DISTINCT FROM 3
      OR v_key_cols IS DISTINCT FROM ARRAY['projectRunId', 'targetLinkId', 'siteId']::text[]
      OR v_has_pred IS DISTINCT FROM false
      OR v_has_expr IS DISTINCT FROM false
      OR v_has_con_or_dep IS DISTINCT FROM false
      OR v_index_def IS DISTINCT FROM 'CREATE UNIQUE INDEX "CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key" ON public."CrowdPlacementPlan" USING btree ("projectRunId", "targetLinkId", "siteId")'
    THEN
      RAISE EXCEPTION 'K9_EXISTING_TARGET_INDEX_DEFINITION_MISMATCH';
    END IF;
  ELSE
    CREATE UNIQUE INDEX "CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key"
      ON public."CrowdPlacementPlan"("projectRunId", "targetLinkId", "siteId");
  END IF;

  -- (b) Re-query pg_catalog and verify "CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key" again.
  v_rel_oid := NULL;
  v_rel_kind := NULL;
  SELECT ic.oid, ic.relkind
  INTO v_rel_oid, v_rel_kind
  FROM pg_catalog.pg_class ic
  JOIN pg_catalog.pg_namespace n ON n.oid = ic.relnamespace
  WHERE n.nspname = 'public'
    AND ic.relname = 'CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key';

  IF v_rel_oid IS NULL OR v_rel_kind IS DISTINCT FROM 'i' THEN
    RAISE EXCEPTION 'K9_POST_CREATE_TARGET_INDEX_VERIFICATION_FAILED';
  END IF;

  v_table_name := NULL;
  v_am_name := NULL;
  v_is_unique := NULL;
  v_is_primary := NULL;
  v_is_valid := NULL;
  v_is_ready := NULL;
  v_natts := NULL;
  v_nkeyatts := NULL;
  v_key_cols := NULL;
  v_has_pred := NULL;
  v_has_expr := NULL;
  v_has_con_or_dep := NULL;
  v_index_def := NULL;

  SELECT
    tc.relname,
    am.amname,
    ix.indisunique,
    ix.indisprimary,
    ix.indisvalid,
    ix.indisready,
    ix.indnatts::int,
    ix.indnkeyatts::int,
    COALESCE(
      (
        SELECT pg_catalog.array_agg(COALESCE(a.attname, '') ORDER BY k.ord)
        FROM pg_catalog.unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
        LEFT JOIN pg_catalog.pg_attribute a
          ON a.attrelid = tc.oid AND a.attnum = k.attnum AND a.attnum > 0 AND NOT a.attisdropped
        WHERE k.ord <= ix.indnkeyatts
      ),
      ARRAY[]::text[]
    ),
    (ix.indpred IS NOT NULL),
    (ix.indexprs IS NOT NULL),
    (
      EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = ic.oid)
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend dep
        WHERE dep.refclassid = 'pg_catalog.pg_class'::regclass
          AND dep.refobjid = ic.oid
      )
      OR EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend dep
        WHERE dep.classid = 'pg_catalog.pg_class'::regclass
          AND dep.objid = ic.oid
          AND dep.deptype = 'i'
      )
    ),
    pg_catalog.pg_get_indexdef(ix.indexrelid)
  INTO
    v_table_name,
    v_am_name,
    v_is_unique,
    v_is_primary,
    v_is_valid,
    v_is_ready,
    v_natts,
    v_nkeyatts,
    v_key_cols,
    v_has_pred,
    v_has_expr,
    v_has_con_or_dep,
    v_index_def
  FROM pg_catalog.pg_index ix
  JOIN pg_catalog.pg_class ic ON ic.oid = ix.indexrelid
  JOIN pg_catalog.pg_class tc ON tc.oid = ix.indrelid
  JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
  JOIN pg_catalog.pg_am am ON am.oid = ic.relam
  WHERE ix.indexrelid = v_rel_oid
    AND tn.nspname = 'public'
    AND tc.relkind = 'r';

  IF NOT FOUND
    OR v_table_name IS DISTINCT FROM 'CrowdPlacementPlan'
    OR v_am_name IS DISTINCT FROM 'btree'
    OR v_is_unique IS DISTINCT FROM true
    OR v_is_primary IS DISTINCT FROM false
    OR v_is_valid IS DISTINCT FROM true
    OR v_is_ready IS DISTINCT FROM true
    OR v_natts IS DISTINCT FROM 3
    OR v_nkeyatts IS DISTINCT FROM 3
    OR v_key_cols IS DISTINCT FROM ARRAY['projectRunId', 'targetLinkId', 'siteId']::text[]
    OR v_has_pred IS DISTINCT FROM false
    OR v_has_expr IS DISTINCT FROM false
    OR v_has_con_or_dep IS DISTINCT FROM false
    OR v_index_def IS DISTINCT FROM 'CREATE UNIQUE INDEX "CrowdPlacementPlan_projectRunId_targetLinkId_siteId_key" ON public."CrowdPlacementPlan" USING btree ("projectRunId", "targetLinkId", "siteId")'
  THEN
    RAISE EXCEPTION 'K9_POST_CREATE_TARGET_INDEX_VERIFICATION_FAILED';
  END IF;

  -- (c) Only then, check pg_catalog for "CrowdPlacementPlan_projectRunId_siteId_key" in public.
  v_rel_oid := NULL;
  v_rel_kind := NULL;
  SELECT ic.oid, ic.relkind
  INTO v_rel_oid, v_rel_kind
  FROM pg_catalog.pg_class ic
  JOIN pg_catalog.pg_namespace n ON n.oid = ic.relnamespace
  WHERE n.nspname = 'public'
    AND ic.relname = 'CrowdPlacementPlan_projectRunId_siteId_key';

  IF v_rel_oid IS NOT NULL THEN
    IF v_rel_kind <> 'i' THEN
      RAISE EXCEPTION 'K9_EXTRA_RELATION_NOT_INDEX';
    END IF;

    v_table_name := NULL;
    v_am_name := NULL;
    v_is_unique := NULL;
    v_is_primary := NULL;
    v_is_valid := NULL;
    v_is_ready := NULL;
    v_natts := NULL;
    v_nkeyatts := NULL;
    v_key_cols := NULL;
    v_has_pred := NULL;
    v_has_expr := NULL;
    v_has_con_or_dep := NULL;
    v_index_def := NULL;

    SELECT
      tc.relname,
      am.amname,
      ix.indisunique,
      ix.indisprimary,
      ix.indisvalid,
      ix.indisready,
      ix.indnatts::int,
      ix.indnkeyatts::int,
      COALESCE(
        (
          SELECT pg_catalog.array_agg(COALESCE(a.attname, '') ORDER BY k.ord)
          FROM pg_catalog.unnest(ix.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
          LEFT JOIN pg_catalog.pg_attribute a
            ON a.attrelid = tc.oid AND a.attnum = k.attnum AND a.attnum > 0 AND NOT a.attisdropped
          WHERE k.ord <= ix.indnkeyatts
        ),
        ARRAY[]::text[]
      ),
      (ix.indpred IS NOT NULL),
      (ix.indexprs IS NOT NULL),
      (
        EXISTS (SELECT 1 FROM pg_catalog.pg_constraint con WHERE con.conindid = ic.oid)
        OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dep
          WHERE dep.refclassid = 'pg_catalog.pg_class'::regclass
            AND dep.refobjid = ic.oid
        )
        OR EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dep
          WHERE dep.classid = 'pg_catalog.pg_class'::regclass
            AND dep.objid = ic.oid
            AND dep.deptype = 'i'
        )
      ),
      pg_catalog.pg_get_indexdef(ix.indexrelid)
    INTO
      v_table_name,
      v_am_name,
      v_is_unique,
      v_is_primary,
      v_is_valid,
      v_is_ready,
      v_natts,
      v_nkeyatts,
      v_key_cols,
      v_has_pred,
      v_has_expr,
      v_has_con_or_dep,
      v_index_def
    FROM pg_catalog.pg_index ix
    JOIN pg_catalog.pg_class ic ON ic.oid = ix.indexrelid
    JOIN pg_catalog.pg_class tc ON tc.oid = ix.indrelid
    JOIN pg_catalog.pg_namespace tn ON tn.oid = tc.relnamespace
    JOIN pg_catalog.pg_am am ON am.oid = ic.relam
    WHERE ix.indexrelid = v_rel_oid
      AND tn.nspname = 'public'
      AND tc.relkind = 'r';

    IF NOT FOUND
      OR v_table_name IS DISTINCT FROM 'CrowdPlacementPlan'
      OR v_am_name IS DISTINCT FROM 'btree'
      OR v_is_unique IS DISTINCT FROM true
      OR v_is_primary IS DISTINCT FROM false
      OR v_is_valid IS DISTINCT FROM true
      OR v_is_ready IS DISTINCT FROM true
      OR v_natts IS DISTINCT FROM 2
      OR v_nkeyatts IS DISTINCT FROM 2
      OR v_key_cols IS DISTINCT FROM ARRAY['projectRunId', 'siteId']::text[]
      OR v_has_pred IS DISTINCT FROM false
      OR v_has_expr IS DISTINCT FROM false
      OR v_has_con_or_dep IS DISTINCT FROM false
      OR v_index_def IS DISTINCT FROM 'CREATE UNIQUE INDEX "CrowdPlacementPlan_projectRunId_siteId_key" ON public."CrowdPlacementPlan" USING btree ("projectRunId", "siteId")'
    THEN
      RAISE EXCEPTION 'K9_EXTRA_INDEX_DEFINITION_MISMATCH';
    END IF;

    DROP INDEX public."CrowdPlacementPlan_projectRunId_siteId_key";
  END IF;
END
$k9$ LANGUAGE plpgsql;
