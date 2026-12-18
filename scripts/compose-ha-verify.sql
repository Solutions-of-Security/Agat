-- Run with psql -X -qAt -v ON_ERROR_STOP=1 as the database administrator.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;

DO $$
BEGIN
  IF current_database() <> 'agat' OR pg_is_in_recovery() OR NOT EXISTS (
    SELECT 1 FROM (SELECT version, contract_id, admission_status
      FROM public.agat_schema_migrations ORDER BY version DESC LIMIT 1) m
    WHERE admission_status = 'passed' AND (version, contract_id) IN
      ((41, 'agat-project-names-v41'), (42, 'agat-mcp-lease-v42'), (43, 'agat-stage-checkpoint-v43'), (44, 'agat-process-intent-v44'), (45, 'agat-memory-history-v45'))
  ) THEN
    RAISE EXCEPTION 'Expected admitted Agat schema 41, 42, 43, 44 or 45 on the primary';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.artifacts a
    WHERE a.storage_state IS DISTINCT FROM 'deleted' AND (
      a.storage_backend IS DISTINCT FROM 'postgresql' OR a.storage_state IS DISTINCT FROM 'ready'
      OR a.content_blob IS NULL OR octet_length(a.content_blob) IS DISTINCT FROM a.size_bytes
      OR encode(sha256(a.content_blob), 'hex') IS DISTINCT FROM a.sha256)
  ) THEN
    RAISE EXCEPTION 'Live artifacts must have complete PostgreSQL content';
  END IF;
END $$;

SELECT json_build_object(
  'schema', (SELECT max(version) FROM public.agat_schema_migrations),
  'artifacts', count(*), 'bytes', coalesce(sum(size_bytes), 0),
  'inventorySha256', encode(sha256(convert_to(coalesce(string_agg(
    json_build_array(id, run_id, size_bytes, sha256)::text, E'\n' ORDER BY id COLLATE "C"
  ), ''), 'UTF8')), 'hex')
)
FROM public.artifacts
WHERE storage_state = 'ready';
COMMIT;
