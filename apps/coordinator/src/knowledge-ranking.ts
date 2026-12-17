import { cosineSimilarity, normalizeEmbeddingVector, normalizeKnowledgeSearchMaxCandidates } from "./knowledge.js";
import type { TableComparison } from "./business-report-table.js";
import { TableCandidateSelection } from "./knowledge-table-ranking.js";

export interface KnowledgeRankingOptions {
  vector: number[];
  topK: number;
  maxCandidates?: number;
  table?: TableComparison;
}

export interface RankedKnowledgeCandidate {
  candidate: Record<string, unknown>;
  score: number;
  tableCell?: true;
}

/** Same float64 scorer for SQLite and the PostgreSQL I/O worker. */
export class KnowledgeCandidateRanker {
  private readonly ranked: RankedKnowledgeCandidate[] = [];
  private readonly table?: TableCandidateSelection;
  private readonly vector: number[];
  private readonly topK: number;
  private readonly maxCandidates: number;
  private count = 0;

  constructor(options: KnowledgeRankingOptions) {
    this.maxCandidates = normalizeKnowledgeSearchMaxCandidates(options.maxCandidates);
    this.vector = normalizeEmbeddingVector(options.vector);
    if (!Number.isInteger(options.topK) || options.topK < 1 || options.topK > 20) {
      throw new Error("Retrieval topK должен быть целым числом от 1 до 20");
    }
    this.topK = options.topK;
    if (options.table) this.table = new TableCandidateSelection(options.table);
  }

  get results(): RankedKnowledgeCandidate[] {
    return this.table?.select(this.ranked) ?? this.ranked;
  }

  add(candidate: Record<string, unknown>): void {
    if (++this.count > this.maxCandidates) {
      throw Object.assign(new Error(`Лимит локального retrieval — ${this.maxCandidates} готовых фрагментов на query; сузьте набор коллекций или измените операторский бюджет поиска`),
        { code: "AGAT_RETRIEVAL_CANDIDATES" });
    }
    let storedVector: number[];
    try {
      storedVector = normalizeEmbeddingVector(typeof candidate.embedding_json === "string"
        ? JSON.parse(candidate.embedding_json) : null);
    } catch {
      throw new Error("Индекс embeddings содержит повреждённый вектор");
    }
    if (storedVector.length !== Number(candidate.embedding_dimensions)) {
      throw new Error("Индекс embeddings содержит неверную размерность вектора");
    }
    const score = cosineSimilarity(this.vector, storedVector);
    if (score === null || !Number.isFinite(score)) {
      throw new Error("Индекс embeddings не позволяет вычислить сходство запроса");
    }
    // Validate even candidates outside topK. Equal scores retain cursor order.
    const outside = this.ranked.length === this.topK && score <= this.ranked[this.ranked.length - 1]!.score;
    if (!this.table && outside) return;
    const { embedding_json: _embedding, ...metadata } = candidate;
    const hit = { candidate: metadata, score };
    this.table?.add(hit);
    if (outside) return;
    const before = this.ranked.findIndex(current => current.score < score);
    this.ranked.splice(before < 0 ? this.ranked.length : before, 0, hit);
    if (this.ranked.length > this.topK) this.ranked.pop();
  }
}

export function rankKnowledgeCandidates(
  candidates: Iterable<Record<string, unknown>>, options: KnowledgeRankingOptions,
): RankedKnowledgeCandidate[] {
  const ranker = new KnowledgeCandidateRanker(options);
  for (const candidate of candidates) ranker.add(candidate);
  return ranker.results;
}
