import type { ScenarioPreflight } from "./scenarioPreflight";
import type { ProcessGraph } from "./types";
import { readReportTable, type ReportTable } from "./reportTable";

export interface ProcessPackInstallation {
  packId: string; version: number; manifestSha256: string; model: string; processId: string; processVersion: number;
  agentIds: Record<string, string>; knowledgeCollectionIds: string[]; installedAt: string;
}
export interface ProcessPackManifest {
  id: string; version: number; manifestSha256: string; name: string; description: string; execution: string;
  defaults: { model: string; embeddingModel: string };
  roles: Array<{ id: string; name: string; responsibility: string; systemPrompt: string }>;
  knowledge: { name: string; description: string; documents: Array<{ name: string; sourceUri: string; content: string }>; mode?: "project_collections" };
  tools: Array<{ id: string; name: string; requirement: string }>;
  policies: string[]; sample: { input: string; expected: string }; limitations: string;
  process: { graph: ProcessGraph };
  contractVersion?: "solution-pack.v1";
  schemas?: { input: Record<string, unknown>; output: Record<string, unknown> };
  profile?: { id: string; qualification: "unqualified"; runtime: "single"; runtimeProfile: "tool_loop_v1"; maxIterations: number };
  evaluation?: { gate: string; status: "required"; humanAcceptance: "required" };
}
export interface ProcessPackInput { version: number; manifestSha256: string; model: string; knowledgeCollectionIds?: string[]; usageRequestId?: string }
export interface ProcessPackActivation {
  version: number; manifestSha256: string; expectedActiveManifestSha256: string;
  expectedDefinitionSha256: string; expectedActiveRevision: string;
}
export interface ProcessPackChange { section: string; before: unknown; after: unknown }
export interface ProcessPackHistoryEntry { manifest: ProcessPackManifest; installation: ProcessPackInstallation }
export interface ProcessPackCatalog {
  usageEnabled?: boolean;
  packs: Array<ProcessPackManifest & { installation: ProcessPackInstallation | null }>;
  releases: Array<ProcessPackManifest & { installation: ProcessPackInstallation | null }>;
  activeInstallation: ProcessPackInstallation | null;
}
export interface ProcessPackPreview {
  installedDefinition?: { definitionSha256: string | null; issues: Array<{ code: string; role?: string }> };
  activeRevision?: string;
  example?: "requests-csv.v1";
  manifest: ProcessPackManifest; installation: ProcessPackInstallation | null; preflight: ScenarioPreflight;
  activeInstallation: ProcessPackInstallation | null; changes: ProcessPackChange[];
}

export function isDocumentReportVersion(version: number) {
  return version === 2 || version === 3 || version === 4;
}

export function reportPackRequest(question: string, period: string | ReportTable, requirements: string, sourceTerms = ""): { input: string; error: null } | { input: null; error: string } {
  if (!question.trim() || question.length > 8000) return { input: null, error: "Укажите вопрос для отчёта (до 8000 символов)." };
  if (typeof period === "string" && (!period.trim() || period.length > 160)) return { input: null, error: "Укажите период документов (до 160 символов)." };
  const items = [...new Set(requirements.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
  if (items.length > 20 || items.some(item => item.length > 8000)) return { input: null, error: "Укажите до 20 требований, каждое — до 8000 символов, с новой строки." };
  const requiredSourceTerms = [...new Set(sourceTerms.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
  if (requiredSourceTerms.length > 10 || requiredSourceTerms.some(term => Array.from(term).length > 120
    || !/[\p{L}\p{N}]/u.test(term) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(term))) {
    return { input: null, error: "Укажите до 10 меток, каждую с новой строки. В каждой нужна буква или цифра, длина до 120 символов." };
  }
  let input: string;
  if (typeof period === "string") {
    input = JSON.stringify({ schemaVersion: requiredSourceTerms.length ? "report-request.v2" : "report-request.v1",
      question: question.trim(), period: period.trim(), requirements: items,
      ...(requiredSourceTerms.length ? { requiredSourceTerms } : {}) });
  } else {
    if (requiredSourceTerms.length) return { input: null, error: "Для таблицы укажите группу в параметрах сравнения." };
    const { table, error } = readReportTable(period);
    if (!table) return { input: null, error };
    input = JSON.stringify({ schemaVersion: "report-request.v3", question: question.trim(), requirements: items, table });
  }
  if (new TextEncoder().encode(input).byteLength > 100_000) return { input: null, error: "Вопрос и требования превышают 100 000 байт. Сократите текст перед запуском." };
  return { input, error: null };
}
