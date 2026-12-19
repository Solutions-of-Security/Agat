import { createHash } from "node:crypto";
import { TABLE_MAX_CHARACTERS, TABLE_MAX_FILES, tableCellCandidates, tableReportEvidence, type TableComparison } from "./business-report-table.js";
import type { RankedKnowledgeCandidate } from "./knowledge-ranking.js";
import { KNOWLEDGE_CSV_MEDIA_TYPE, KNOWLEDGE_XLSX_MEDIA_TYPE } from "./knowledge-tables.js";
import type { KnowledgeSearchHit, TableCitationHint } from "./types.js";

interface Choice {
  ids: string[];
  score: number;
}

/** Nine cells imply only 512 possible coverage sets. Prefer fewer chunks,
 * then higher exact cosine totals. Stable chunk IDs resolve equal scores. */
export function chooseTableChunks(cells: readonly ReadonlySet<string>[],
  scores: ReadonlyMap<string, number>, topK: number): string[] | undefined {
  if (cells.length !== 9) return undefined;
  const masks = new Map<string, number>();
  cells.forEach((ids, index) => {
    for (const id of ids) masks.set(id, (masks.get(id) ?? 0) | (1 << index));
  });
  const strongest = new Map<number, string>();
  for (const id of [...masks.keys()].sort()) {
    const mask = masks.get(id)!;
    const existing = strongest.get(mask);
    if (!scores.has(id)) return undefined;
    if (!existing || scores.get(id)! > scores.get(existing)!) strongest.set(mask, id);
  }

  const full = (1 << cells.length) - 1;
  const best: (Choice | undefined)[] = new Array(full + 1);
  best[0] = { ids: [], score: 0 };
  for (const [mask, id] of strongest) {
    for (let covered = full - 1; covered >= 0; covered--) {
      const previous = best[covered];
      const next = covered | mask;
      if (!previous || next === covered || previous.ids.length >= topK) continue;
      const current = best[next];
      const size = previous.ids.length + 1;
      const score = previous.score + scores.get(id)!;
      if (!current || size < current.ids.length || (size === current.ids.length && score > current.score)) {
        best[next] = { ids: [...previous.ids, id], score };
      }
    }
  }
  return best[full]?.ids;
}

/** Only suggest markers from this response. Full inventory and citation
 * checks still run on the actual report, independently of the suggestion. */
export function tableCitationHint(table: TableComparison, hits: readonly KnowledgeSearchHit[]): TableCitationHint | undefined {
  const first = hits[0]?.provenance;
  if (!first?.extraction?.extractionRevision || hits.length < 2 || hits.length > 20
    || hits.some(({ marker, provenance: p }) => !/^K[1-9][0-9]{0,7}$/.test(marker)
      || p.projectId !== first.projectId || p.collectionId !== first.collectionId || p.documentId !== first.documentId
      || p.documentSha256 !== first.documentSha256 || p.originalSha256 !== first.originalSha256
      || p.extraction?.profile !== first.extraction?.profile
      || p.extraction?.extractionRevision !== first.extraction?.extractionRevision)) return undefined;
  const scores = new Map(hits.map(hit => [hit.marker, hit.score]));
  if (scores.size !== hits.length) return undefined;
  const evidence = tableReportEvidence(table, hits);
  if ("error" in evidence) return undefined;
  const calculation = chooseTableChunks(evidence.required.map(cell => cell.markers), scores, hits.length);
  if (!calculation || calculation.length < 2) return undefined;
  const values = calculation.filter(ref => evidence.values.some(cell => cell.markers.has(ref)));
  return { calculation, values };
}

/** Keep only metadata from the validated cursor, never vectors or originals.
 * Overlap also counts towards the memory bound. A partial scan cannot boost
 * a candidate. Regular cosine ranking still validates the entire cursor. */
export class TableCandidateSelection {
  private readonly documents = new Map<string, { id: string; content: string }[]>();
  private readonly candidates = new Map<string, RankedKnowledgeCandidate>();
  private remaining = TABLE_MAX_CHARACTERS;

  constructor(private readonly table: TableComparison) {}

  add(hit: RankedKnowledgeCandidate): void {
    const row = hit.candidate;
    if (this.remaining < 0 || !row.original_sha256 || (row.document_media_type !== KNOWLEDGE_XLSX_MEDIA_TYPE
        && !(this.table.sheet === "CSV" && row.document_media_type === KNOWLEDGE_CSV_MEDIA_TYPE))) return;
    const key = String(row.document_id);
    const chunks = this.documents.get(key) ?? [];
    if (typeof row.id !== "string" || typeof row.content !== "string" || this.candidates.has(row.id)
        || (chunks.length === 0 && this.documents.size >= TABLE_MAX_FILES) || row.content.length > this.remaining
        || createHash("sha256").update(row.content).digest("hex") !== row.content_sha256) {
      this.remaining = -1;
      this.documents.clear();
      this.candidates.clear();
      return;
    }
    this.remaining -= row.content.length;
    chunks.push({ id: row.id, content: row.content });
    this.documents.set(key, chunks);
    this.candidates.set(row.id, hit);
  }

  select(ranked: RankedKnowledgeCandidate[]): RankedKnowledgeCandidate[] {
    if (this.remaining < 0 || !this.documents.size) return ranked;
    const cells = tableCellCandidates(this.table, this.documents.values());
    if (!cells) return ranked;
    const scores = new Map([...this.candidates].map(([id, hit]) => [id, hit.score]));
    const ids = chooseTableChunks(cells, scores, ranked.length);
    if (!ids) return ranked;
    const needed = new Set(ids);
    const required = ids.map(id => ({ ...this.candidates.get(id)!, tableCell: true as const }));
    return [...required, ...ranked.filter(hit => !needed.has(String(hit.candidate.id)))].slice(0, ranked.length);
  }
}
