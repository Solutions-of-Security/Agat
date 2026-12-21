// Both the field names and the column expressions come from fixed SQL below.
// Verify text, not a coerced scalar. Keep malformed historical JSON out of
// casts even when a single page contains valid and invalid documents.
function matches(postgres: boolean, json: string, fields: Record<string, string>): string {
  const valid = postgres
    ? `pg_input_is_valid(${json}, 'jsonb') AND ${json} IS JSON OBJECT WITH UNIQUE KEYS`
    : `CASE WHEN json_valid(${json}) THEN json_type(${json}) = 'object' AND NOT EXISTS (
        SELECT 1 FROM json_each(${json}) field GROUP BY field.key HAVING COUNT(*) > 1
      ) ELSE FALSE END`;
  const checks = Object.entries(fields).map(([name, column]) => postgres
    ? `(${json}::jsonb -> '${name}') = to_jsonb(${column})`
    : `json_type(${json}, '$.${name}') = 'text' AND json_extract(${json}, '$.${name}') = ${column}`);
  return `CASE WHEN ${valid} THEN (${checks.join(" AND ")}) ELSE FALSE END`;
}

function ownership(postgres: boolean) {
  // Run, stage and source are independent foreign keys. A join result may
  // have no stage. An office export belongs to the stage of its source.
  const receipt = matches(postgres, "a.rendering_json", {
    sourceArtifactId: "src.id", sourceSha256: "src.sha256",
  });
  const files = `FROM artifacts a JOIN runs r ON r.id = a.run_id AND r.project_id = a.project_id
    AND (a.stage_id IS NULL OR EXISTS (
      SELECT 1 FROM stages s WHERE s.id = a.stage_id AND s.run_id = a.run_id
    ))
    AND ((a.source_artifact_id IS NULL AND a.kind <> 'business_report_export')
      OR (a.kind = 'business_report_export' AND EXISTS (
        SELECT 1 FROM artifacts src WHERE src.id = a.source_artifact_id AND src.project_id = a.project_id
          AND src.run_id = a.run_id AND src.stage_id = a.stage_id
          AND src.kind = 'process_artifact' AND src.source_artifact_id IS NULL AND ${receipt}
      )))`;

  // An append-only history cannot follow an artifact to another run. Check
  // the whole history before paging, including after retention removes bytes.
  const binding = matches(postgres, "history.binding_json", {
    artifactId: "a.id", sourceSha256: "a.sha256", runId: "a.run_id", stageId: "a.stage_id",
  });
  const reports = `${files} AND NOT EXISTS (
    SELECT 1 FROM business_report_decisions history WHERE history.artifact_id = a.id
      AND (history.project_id <> a.project_id OR history.run_id <> a.run_id
        OR history.artifact_sha256 <> a.sha256 OR (${binding}) IS NOT TRUE)
  )`;
  return { files, reports };
}

const sqlite = ownership(false);
const postgres = ownership(true);

export function artifactOwnership(driver: string) {
  return driver === "postgresql" ? postgres : sqlite;
}

// Match the layout written by artifactObjectKey before paging the expiry
// queue. S3 is available only with PostgreSQL. Bind bucket, normalized
// prefix and the installation's versioning requirement in this order.
export const S3_ARTIFACT_IDENTITY = `a.object_bucket = ?
  AND a.object_key = (? || '/objects/v1/' || r.residency_domain || '/' ||
    encode(sha256(convert_to(a.project_id, 'UTF8')), 'hex') || '/' || a.id || '/' || a.sha256)
  AND (? = 0 OR NULLIF(a.object_version_id, '') IS NOT NULL)`;
