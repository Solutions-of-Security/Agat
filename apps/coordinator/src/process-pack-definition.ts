import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { internalReportGraph, type ProcessPackHistoryEntry } from "./process-packs.js";
import { parseStrictJsonText } from "./strict-json.js";
import { recoveryLink, type ScenarioBlocker, type ScenarioPreflight } from "./scenario-preflight.js";
import type { SyncDatabase } from "./sync-database.js";
import type { ProcessGraph } from "./types.js";

type DefinitionIssue =
  | { code: "process" | "graph" }
  | { code: "collections"; collectionId: string }
  | { code: "agent" | "role" | "prompt" | "model" | "runtime"; role: string };

export interface ProcessPackDefinition {
  definitionSha256: string | null;
  issues: DefinitionIssue[];
}

function matches(raw: unknown, expected: unknown) {
  if (typeof raw !== "string") return false;
  try { return isDeepStrictEqual(parseStrictJsonText(raw), expected); }
  catch { return false; }
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

// The caller supplies a validated catalog entry. Read live resources in one
// statement without initializing missing prompts or reading document content.
// The identity covers the installed definition. Corpus revisions and live
// execution conditions belong to the separate scenario preflight.
export function inspectProcessPackDefinition(db: SyncDatabase, project: string, entry: ProcessPackHistoryEntry): ProcessPackDefinition {
  return readPackResources(db, project, entry).inspection;
}

// Only inspection is public. The other fields contain the verified input to
// scenario evaluation so that it never has to reread or repair the registry.
export function readPackResources(db: SyncDatabase, project: string, { manifest, installation }: ProcessPackHistoryEntry):
  { inspection: ProcessPackDefinition; graph: ProcessGraph; agents: Record<string, string | number>[] }
  | { inspection: ProcessPackDefinition; graph: null } {
  const { agentIds, processId, processVersion, knowledgeCollectionIds, model, installedAt } = installation;
  const ids = manifest.roles.map(role => agentIds[role.id]!);
  // At most twenty validated IDs. Keep their visibility and all other
  // definition checks in the same statement, even if one source disappears.
  const visibility = knowledgeCollectionIds.map((_, index) =>
    `CASE WHEN EXISTS (SELECT 1 FROM knowledge_collections c WHERE c.project_id = p.project_id AND c.id = ?)
      THEN 1 ELSE 0 END AS source_${index}`);
  const rows = db.prepare(`
    SELECT v.graph_json, v.published_at,
      ${visibility.join(", ")},
      a.id, a.name, a.role, a.runtime, a.runtime_config_json,
      pr.id AS prompt_id, CAST(pr.active_version AS TEXT) AS prompt_version, pr.active_model,
      pv.content, pv.content_sha256
    FROM processes p
    JOIN process_versions v ON v.process_id = p.id AND v.version = ?
    LEFT JOIN agents a ON a.project_id = p.project_id AND a.is_builtin = 0 AND a.id IN (${ids.map(() => "?").join(",")})
    LEFT JOIN prompt_registry pr ON pr.project_id = p.project_id AND pr.agent_id = a.id
    LEFT JOIN prompt_versions pv ON pv.prompt_id = pr.id AND pv.version = pr.active_version
    WHERE p.project_id = ? AND p.id = ? AND p.published_version >= v.version
  `).all(...knowledgeCollectionIds, processVersion, ...ids, project, processId);
  const first = rows[0];
  if (!first || !first.published_at || processVersion !== 1) {
    return { graph: null, inspection: { definitionSha256: null, issues: [{ code: "process" }] } };
  }

  const issues: DefinitionIssue[] = [];
  if (!matches(first.graph_json, internalReportGraph(agentIds, knowledgeCollectionIds, manifest.version))) issues.push({ code: "graph" });
  knowledgeCollectionIds.forEach((collectionId, index) => {
    if (Number(first[`source_${index}`]) !== 1) issues.push({ code: "collections", collectionId });
  });
  const expectedRuntime = { profile: manifest.profile?.runtimeProfile ?? "tool_loop_v1", maxIterations: manifest.profile?.maxIterations ?? 3 };
  const roles = manifest.roles.map(spec => {
    const role = spec.id;
    const agent = rows.find(row => row.id === agentIds[role]);
    if (!agent) {
      issues.push({ code: "agent", role });
      return null;
    }
    if (agent.name !== `${manifest.name} · ${spec.name}` || agent.role !== spec.responsibility) issues.push({ code: "role", role });
    if (typeof agent.prompt_id !== "string" || !agent.prompt_id || agent.prompt_version !== "1"
      || agent.content !== spec.systemPrompt || agent.content_sha256 !== sha(spec.systemPrompt)) issues.push({ code: "prompt", role });
    if (agent.active_model !== model || model.startsWith("connection:")) issues.push({ code: "model", role });
    if (agent.runtime !== (manifest.profile?.runtime ?? "single") || !matches(agent.runtime_config_json, expectedRuntime)) {
      issues.push({ code: "runtime", role });
    }
    return [role, agent.id, agent.prompt_id, agent.prompt_version];
  });
  if (issues.length) return { graph: null, inspection: { definitionSha256: null, issues } };
  const definitionSha256 = sha(JSON.stringify(["pack.definition.v1", project, manifest.id, manifest.version,
    manifest.manifestSha256, installedAt, processId, processVersion, first.published_at, model, roles, knowledgeCollectionIds]));
  const agents = rows.map(row => ({
    id: String(row.id), name: String(row.name), role: String(row.role), model: String(row.active_model),
    runtime: String(row.runtime), runtime_config_json: String(row.runtime_config_json), system_prompt: String(row.content),
    registry_prompt_id: String(row.prompt_id), registry_prompt_version: Number(row.prompt_version),
  }));
  return { inspection: { definitionSha256, issues }, agents, graph: JSON.parse(String(first.graph_json)) as ProcessGraph };
}

const messages = {
  process: "Закреплённая публикация процесса недоступна.",
  graph: "Схема закреплённого процесса расходится с установленной версией.",
  agent: "Агент недоступен в проекте.",
  role: "Изменилось имя или назначение агента.",
  prompt: "Инструкция агента недоступна или отличается от исходной.",
  model: "Модель агента недоступна или отличается от установленной.",
  runtime: "Изменились исполнитель или лимит итераций.",
};

// Never follow an unverified graph, fall back to a draft, or let ordinary
// scenario discovery create a replacement for a missing registry entry.
export function blockedPackDefinition({ manifest, installation }: ProcessPackHistoryEntry,
  issues: DefinitionIssue[]): ScenarioPreflight {
  const { processId, processVersion: version, manifestSha256 } = installation;
  const blockers = issues.map((issue): ScenarioBlocker => {
    if (issue.code === "collections") return {
      code: `knowledge_missing:${issue.collectionId}`, category: "knowledge", blocks: "queue",
      message: `Обязательная коллекция ${issue.collectionId} недоступна. Восстановите её или выберите замену в новой версии процесса. Установленный пакет сохранит прежнюю привязку.`,
      recovery: { label: "Проверить обязательные коллекции процесса",
        href: recoveryLink("processes", { processId, tab: "readiness", field: "requiredKnowledge" }) },
    };
    const role = "role" in issue ? manifest.roles.find(r => r.id === issue.role) : undefined;
    const category = issue.code === "process" ? "version"
      : issue.code === "graph" ? "graph" : issue.code === "model" ? "model" : "team";
    const recovery = role && issue.code !== "agent"
      ? { label: "Проверить агента", href: recoveryLink("agents", { agentId: installation.agentIds[role.id]! }) }
      : issue.code === "agent"
      ? { label: "Открыть список агентов", href: recoveryLink("agents", {}) }
      : issue.code === "graph"
      ? { label: "Проверить версии процесса", href: recoveryLink("processes", { processId, tab: "versions" }) }
      : { label: "Перейти в раздел «Процессы»", href: recoveryLink("processes", {}) };
    return { code: `pack_${issue.code}${role ? ":" + role.id : ""}`, category, blocks: "queue",
      message: (role ? `«${role.name}». ` : "") + messages[issue.code], recovery };
  });
  const missing = issues.some(issue => issue.code === "process");
  return { checkedAt: new Date().toISOString(), processId, version: missing ? null : version, saved: !missing,
    queueable: false, runnableNow: false, scenarioVerified: false, verification: null,
    fingerprint: sha(JSON.stringify(["pack.blocked.v1", manifestSha256, processId, version, issues])), blockers, notices: [] };
}

// Call only inside the project-locked activation/submission transaction.
// SQLite already holds BEGIN IMMEDIATE. On PostgreSQL another writer may
// have locked an agent or a collection before asking for the project row.
// Do not wait in reverse order. Check all resources again after taking locks.
export function holdPackDefinition(db: SyncDatabase, project: string, entry: ProcessPackHistoryEntry,
  expected?: string): boolean {
  const { installation } = entry;
  if (db.dialect === "postgresql") {
    const { processId, processVersion } = installation;
    const ids = Object.values(installation.agentIds);
    const pinned = db.prepare(`SELECT v.version FROM processes p JOIN process_versions v ON v.process_id = p.id
      WHERE p.project_id = ? AND p.id = ? AND v.version = ?
      FOR SHARE OF p, v SKIP LOCKED`).get(project, processId, processVersion);
    if (!pinned) return false;
    const agents = db.prepare(`SELECT a.id FROM agents a
      JOIN prompt_registry pr ON pr.project_id = a.project_id AND pr.agent_id = a.id
      JOIN prompt_versions pv ON pv.prompt_id = pr.id AND pv.version = pr.active_version
      WHERE a.project_id = ? AND a.id IN (${ids.map(() => "?").join(",")})
      ORDER BY a.id FOR SHARE OF a, pr, pv SKIP LOCKED`).all(project, ...ids);
    if (agents.length !== ids.length) return false;
    // The caller also holds collection and indexing locks before accepting
    // a switch (holdProcessKnowledge) or a report start (preflightProcessWrite).
  }
  const { definitionSha256 } = inspectProcessPackDefinition(db, project, entry);
  return definitionSha256 !== null && (expected === undefined || expected === definitionSha256);
}
