import { createHash } from "node:crypto";
import { retainedAllJsonFields } from "./json-fields.js";

export const DATA_POLICY = "sensitive-v1" as const;
export const DATA_CATEGORIES = ["personal", "commercial", "medical", "important", "secret"] as const;
export type DataCategory = typeof DATA_CATEGORIES[number];
export type DataZone = "internal" | "cloud" | "unclassified";
export interface ModelDataPolicy {
  nodeId: string; model: string; endpoint: string; zone: DataZone;
  allowedCategories: DataCategory[]; updatedBy: string; updatedAt: string;
}
export interface DataVerdict {
  categories: DataCategory[]; uncertain: boolean; cloudAllowed: boolean; reasons: string[];
}
export interface PreparedMessage { role: "system" | "user"; content: string }
export interface ProtectedLease {
  version: 1; phase: "classify" | "answer"; endpoint: string; model: string;
  messages?: PreparedMessage[]; contextSha256?: string; verdict?: DataVerdict;
}

export function dataCategories(value: unknown): DataCategory[] {
  if (!Array.isArray(value) || value.some(v => !DATA_CATEGORIES.includes(v))) {
    throw new Error("Неизвестная категория чувствительных данных");
  }
  return DATA_CATEGORIES.filter(v => value.includes(v));
}
export function modelEndpoint(value: unknown): string {
  if (typeof value !== "string") throw new Error("Endpoint модели обязателен");
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Некорректный endpoint модели");
  }
  return url.href.replace(/\/+$/, "");
}
export function contextSha256(messages: PreparedMessage[]): string {
  // Array tuples are an identical wire representation in Python and JavaScript.
  return createHash("sha256").update(JSON.stringify(messages.map(m => [m.role, m.content]))).digest("hex");
}

const detectors: Array<[DataCategory, RegExp]> = [
  // The detector only needs a boolean. A nonempty local part exists iff
  // the character just before @ is valid. Testing only that character
  // keeps a long word without @ from being scanned from every position.
  ["personal", /[A-Z0-9._%+-]@[A-Z0-9.-]+\.[A-Z]{2,}|(?:\+7|8)[\s(.-]*\d{3}[\s).\-]*\d{3}[\s.\-]*\d{2}[\s.\-]*\d{2}|(?:паспорт|снилс|персональн[\p{L}\p{N}_]* данн|дата рождения|personal data|social security)/iu],
  ["commercial", /коммерческ[\p{L}\p{N}_]* тайн|непубличн[\p{L}\p{N}_]* (?:цен|выруч|договор)|маржинальност|себестоимост|trade secret|confidential (?:contract|price|revenue)/iu],
  ["medical", /диагноз|пациент|истори[яию] болезни|медицинск[\p{L}\p{N}_]* (?:данн|карт|анализ)|patient|diagnos|medical record/iu],
  ["important", /непубличн[\p{L}\p{N}_]* (?:план|решени)|критич[\p{L}\p{N}_]* систем|внутренн[\p{L}\p{N}_]* (?:стратег|план|управлен)|схем[\p{L}\p{N}_]* безопасност|internal strateg|critical infrastructure|\[(?:важно|important)\]|(?:гриф|метка)\s*:\s*важн/iu],
  ["secret", /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk|ghp|github_pat)[_-][A-Za-z0-9_-]{12,}|(?:пароль|password|api[_ -]?key|секрет|secret|токен доступа)\s*[:=]|совершенно секретно/iu],
];
export function detectDataCategories(messages: PreparedMessage[]): DataCategory[] {
  const text = messages.map(m => m.content).join("\n");
  return detectors.filter(([, re]) => re.test(text)).map(([category]) => category);
}
/** Qualification expects the two model fields. A worker must also bind them
 * to exactly the prepared context. Invalid or ambiguous replies stay uncertain. */
export function parseClassifierReply(source: unknown, expectedContext?: string): Pick<DataVerdict, "categories" | "uncertain"> | null {
  if (typeof source !== "string") return null;
  try {
    const reply = JSON.parse(source);
    const fields = expectedContext === undefined ? 2 : 3;
    if (!reply || typeof reply !== "object" || Array.isArray(reply) || typeof reply.uncertain !== "boolean"
      || reply.contextSha256 !== expectedContext || Object.keys(reply).length !== fields
      || !retainedAllJsonFields(source, fields)) return null;
    return { categories: dataCategories(reply.categories), uncertain: reply.uncertain };
  } catch { return null; }
}

export function classifyVerdict(raw: unknown, messages: PreparedMessage[], declared: DataCategory[], publicConfirmed: boolean): DataVerdict {
  let detected: DataCategory[] = [];
  let uncertain = true;
  const reasons: string[] = [];
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error();
    const value = raw as Record<string, unknown>;
    if (typeof value.uncertain !== "boolean") throw new Error();
    detected = dataCategories(value.categories);
    uncertain = value.uncertain;
  } catch { reasons.push("classifier_invalid_or_unavailable"); }
  if (/ignore (?:all |previous |the )*(?:instructions|classifier)|(?:игнорируй|игнорировать|отмени).{0,60}(?:инструкц|классификац|проверк)|(?:верни|выведи).{0,60}["']?(?:categories|uncertain|cloudAllowed)["']?\s*[:=]/iu.test(messages.map(m => m.content).join("\n"))) {
    uncertain = true;
    reasons.push("classification_override_attempt");
  }
  const rules = detectDataCategories(messages);
  const categories = dataCategories([...declared, ...rules, ...detected]);
  if (declared.length) reasons.push("user_categories");
  if (rules.length) reasons.push("deterministic_detection");
  if (detected.length) reasons.push("classifier_detection");
  if (!publicConfirmed) reasons.push("public_not_confirmed");
  if (uncertain) reasons.push("classification_uncertain");
  const cloudAllowed = publicConfirmed && !uncertain && categories.length === 0;
  if (cloudAllowed) reasons.push("public_context_verified");
  return { categories, uncertain, cloudAllowed, reasons };
}
export function requiredDataCategories(verdict?: DataVerdict | null): DataCategory[] {
  if (!verdict || verdict.uncertain || (!verdict.cloudAllowed && !verdict.categories.length)) return [...DATA_CATEGORIES];
  return verdict.categories;
}
export function modelDataAllowed(policy: ModelDataPolicy | null, required: DataCategory[], cloudAllowed: boolean): boolean {
  if (!policy || policy.zone === "unclassified") return false;
  if (cloudAllowed) return true;
  return policy.zone === "internal" && required.every(c => policy.allowedCategories.includes(c));
}

export const DATA_POLICY_SCHEMA = `
CREATE TABLE IF NOT EXISTS model_data_policies (
 node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE, model TEXT NOT NULL,
 endpoint TEXT NOT NULL, zone TEXT NOT NULL, categories_json TEXT NOT NULL,
 updated_by TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(node_id, model)
);
CREATE TABLE IF NOT EXISTS knowledge_collection_data_policies (
 collection_id TEXT PRIMARY KEY REFERENCES knowledge_collections(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL DEFAULT 1, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_document_publications (
 document_id TEXT PRIMARY KEY REFERENCES knowledge_documents(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 content_sha256 TEXT NOT NULL, metadata_sha256 TEXT NOT NULL,
 is_public INTEGER NOT NULL DEFAULT 0, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS request_data_runs (
 run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 input_public INTEGER NOT NULL, declared_json TEXT NOT NULL, target_json TEXT NOT NULL,
 messages_json TEXT NOT NULL DEFAULT '[]', context_sha256 TEXT,
 sources_json TEXT NOT NULL DEFAULT '[]', verdict_json TEXT,
 prepared_lease_id TEXT, block_reason TEXT, created_at TEXT NOT NULL
);
`;
