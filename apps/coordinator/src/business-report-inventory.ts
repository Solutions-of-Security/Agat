import { TABLE_MAX_CHARACTERS, TABLE_MAX_FILES, type TableDocument } from "./business-report-table.js";
import type { KnowledgeExtractionProvenance } from "./knowledge-extraction.js";
import { KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE } from "./knowledge-tables.js";
import type { DatabaseValue, SyncDatabase } from "./sync-database.js";

// Bound synchronous work in the validation transaction. Exceeding either
// bound rejects the result instead of checking just a prefix of the scope.
export function* tableDocuments(db: SyncDatabase, projectId: string, ids: string[], sheet: string,
  provenance: (row: Record<string, DatabaseValue>) => KnowledgeExtractionProvenance): Generator<TableDocument | null> {
  if (!ids.length) { yield null; return; }
  const placeholders = ids.map(() => "?").join(",");
  // SHARE allows concurrent checks but conflicts with the upload's NO KEY UPDATE.
  // Lock all selected collections, including those with no retrieval hits.
  const scoped = db.prepare(`SELECT id FROM knowledge_collections WHERE project_id = ?
    AND id IN (${placeholders}) ORDER BY id ${db.dialect === "postgresql" ? "FOR SHARE" : ""}`).all(projectId, ...ids);
  if (scoped.length !== ids.length) { yield null; return; }
  const types = [KNOWLEDGE_XLSX_MEDIA_TYPE];
  if (sheet === "CSV") types.push(KNOWLEDGE_CSV_MEDIA_TYPE);
  const files = db.prepare(`SELECT d.id, d.collection_id FROM knowledge_documents d
    JOIN knowledge_collections c ON c.id = d.collection_id
    WHERE c.project_id = ? AND d.collection_id IN (${placeholders})
      AND (d.original_sha256 IS NOT NULL OR d.original_base64 IS NOT NULL) AND d.media_type IN (${types.map(() => "?").join(",")})
    ORDER BY d.id LIMIT ${TABLE_MAX_FILES + 1} ${db.dialect === "postgresql" ? "FOR SHARE OF d" : ""}`).all(projectId, ...ids, ...types);
  if (files.length > TABLE_MAX_FILES) { yield null; return; }

  // Read at most one extracted file at a time. Never load original bytes.
  const read = db.prepare(`SELECT d.id, d.media_type, d.content, d.content_sha256, d.original_sha256,
      d.extraction_revision, d.extraction_report_json, d.extraction_review_json, d.extraction_state
    FROM knowledge_documents d JOIN knowledge_collections c ON c.id = d.collection_id
    WHERE c.project_id = ? AND d.collection_id = ? AND d.id = ? AND d.status = 'ready'
      AND d.original_base64 IS NOT NULL AND d.original_base64 <> ''
      AND d.extraction_state IN ('scope_recorded', 'accepted_text')`);
  let remaining = TABLE_MAX_CHARACTERS;
  for (const file of files) {
    const collectionId = String(file.collection_id), documentId = String(file.id);
    const row = read.get(projectId, collectionId, documentId) as Record<string, DatabaseValue> | undefined;
    if (!row || typeof row.content !== "string" || !row.content.length || row.content.length > remaining
      || typeof row.original_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.original_sha256)) {
      yield null;
      return;
    }
    remaining -= row.content.length;
    let extraction: KnowledgeExtractionProvenance;
    try {
      extraction = provenance(row);
      if (JSON.parse(String(row.extraction_report_json)).textCharacters !== row.content.length) { yield null; return; }
    } catch { yield null; return; }
    if (extraction.profile !== (row.media_type === KNOWLEDGE_CSV_MEDIA_TYPE ? "csv-values.v1" : "xlsx-values.v1")) {
      yield null;
      return;
    }
    yield { projectId, collectionId, documentId, extraction, originalSha256: String(row.original_sha256),
      documentSha256: String(row.content_sha256), content: row.content };
  }
}
