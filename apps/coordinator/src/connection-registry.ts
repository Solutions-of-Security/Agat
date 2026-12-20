import { connectionChanges, eventCursor } from "./connection-audit.js";
import { isA2ATaskState } from "./a2a.js";
import type { CoordinatorConfig } from "./config.js";
import { mcpSettingsRevision, type AgatStore } from "./database.js";
import { allowedTextProfile } from "./openrouter-profile.js";
import { adapters, approvedEndpoint, type Provider } from "./model-providers.js";

const kinds = ["model", "a2a", "mcp"] as const;
type Kind = typeof kinds[number];
type Query = { kind?: Kind; after?: { kind: Kind; id: string } };
const pageSize = 30;
const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function kindOf(value: string) {
  return kinds.find(kind => kind === value);
}

export function connectionTarget(type: string, id: string) {
  const kind = kindOf(type);
  return kind && identifier.test(id) ? { kind, id } : null;
}

export function connectionQuery(params: URLSearchParams): Query | null {
  if ([...params.keys()].some(k => k !== "kind" && k !== "after")
    || params.getAll("kind").length > 1 || params.getAll("after").length > 1) return null;
  const kind = kindOf(params.get("kind") ?? "");
  if (params.has("kind") && !kind) return null;
  const after = params.get("after");
  if (after === null) return { kind };
  const [raw, id, extra] = after.split(".");
  const source = kindOf(raw ?? "");
  if (!source || !id || !identifier.test(id) || extra !== undefined || kind && source !== kind) return null;
  return { kind, after: { kind: source, id } };
}

// Each projection excludes encrypted values, credentials, URLs of remote
// agents, tool catalogs and error text. No discovery or model calls on read.
const projections = {
  model: "SELECT id, name, enabled, updated_at, revision, config_json FROM model_connections",
  a2a: "SELECT id, name, enabled, updated_at, skill_id FROM a2a_remotes",
  mcp: `SELECT id, project_id, name, enabled, updated_at, namespace, transport, endpoint, credential_id,
    trust_annotations, allow_insecure_http, default_policy, catalog_ttl_ms FROM mcp_servers`,
};

export function modelLabel(raw: unknown, channels: Channels, allowlist: string[]) {
  const archive: { archived?: true } = {};
  try {
    const c = JSON.parse(String(raw));
    if (c?.archive) archive.archived = true;
    if (typeof c?.provider === "string" && (Object.hasOwn(adapters, c.provider) || c.provider === "a2a")
      && typeof c.model === "string" && c.model.length <= 160 && !c.model.includes("://")
      && /^[a-z0-9._/@:+-]+$/i.test(c.model)) {
      const provider = c.provider as Provider | "a2a";
      const model = c.model as string;
      try {
        approvedEndpoint(provider === "a2a" ? "openai-compatible" : provider, c.endpoint, allowlist);
        const channelEnabled = allowedTextProfile(provider,c.endpoint,model)
          && (provider !== "a2a" || channels.a2aEnabled && channels.a2aOutboundEnabled);
        return { provider, model, channelEnabled, ...archive };
      } catch {
        return { provider, model, channelEnabled: false, ...archive };
      }
    }
  } catch { /* A damaged record can still be identified by id and revision. */ }
  return { provider: null, model: null, channelEnabled: false, ...archive };
}

export type Channels = Pick<CoordinatorConfig, "mcpEnabled" | "a2aEnabled" | "a2aOutboundEnabled">;

function readKind(store: AgatStore, project: string, channels: Channels, kind: Kind, after: string, limit: number) {
  const rows = store.db.prepare(projections[kind] + " WHERE project_id = ? AND id > ? ORDER BY id LIMIT ?")
    .all(project, after, limit);
  return rows.map(row => {
    const common = { id: String(row.id), name: String(row.name), enabled: Number(row.enabled) === 1,
      updatedAt: String(row.updated_at) };
    if (kind === "mcp") return { ...common, kind, namespace: String(row.namespace), transport: String(row.transport),
      settingsRevision: mcpSettingsRevision(row), channelEnabled: channels.mcpEnabled };
    if (kind === "a2a") return { ...common, kind, skillId: String(row.skill_id), channelEnabled: channels.a2aOutboundEnabled };
    const label = modelLabel(row.config_json, channels, store.modelConnections.allowlist);
    return { ...common, kind, ...label, enabled: common.enabled && !label.archived, revision: Number(row.revision), reference: "connection:" + common.id };
  });
}

// Stable keyset order across the three independent identifiers. An id is
// meaningful only together with its kind and the authenticated project.
export function connectionPage(store: AgatStore, project: string, channels: Channels, query: Query) {
  return store.connectionRead(() => listConnections(store, project, channels, query));
}

function listConnections(store: AgatStore, project: string, channels: Channels, query: Query) {
  const items: ReturnType<typeof readKind> = [];
  for (const kind of kinds) {
    if (query.kind && kind !== query.kind) continue;
    if (query.after && kinds.indexOf(kind) < kinds.indexOf(query.after.kind)) continue;
    const after = query.after?.kind === kind ? query.after.id : "";
    items.push(...readKind(store, project, channels, kind, after, pageSize + 1 - items.length));
    if (items.length > pageSize) break;
  }
  const last = items[pageSize - 1];
  const next = items.length > pageSize && last ? last.kind + "." + last.id : null;
  return { items: items.slice(0, pageSize), next };
}

type UsageQuery = { kind: Kind; id: string; section: "assignments" | "history" | "changes"; after?: string };

export function connectionUsageQuery(type: string, id: string, params: URLSearchParams): UsageQuery | null {
  const kind = connectionTarget(type,id)?.kind;
  const section = params.get("section");
  const after = params.get("after") ?? undefined;
  if (!kind || section !== "assignments" && section !== "history" && section !== "changes"
    || [...params.keys()].some(k => k !== "section" && k !== "after")
    || params.getAll("section").length !== 1 || params.getAll("after").length > 1) return null;
  // Built-in agents can have short textual ids.
  const cursor = section === "assignments" && kind === "model" ? /^[a-zA-Z0-9_-]{1,128}$/ : identifier;
  if (after !== undefined && !(section==="changes" && kind!=="model" ? eventCursor(after) : cursor.test(after))) return null;
  return { kind, id, section, after };
}

function page<T extends { id: string }>(rows: T[]) {
  return { items: rows.slice(0, pageSize), next: rows.length > pageSize ? rows[pageSize - 1]!.id : null };
}

function assignments(store: AgatStore, project: string, { kind, id, after = "" }: UsageQuery) {
  if (kind === "model") {
    // Match the effective agent configuration without initializing the prompt registry on read.
    const rows = store.db.prepare(`SELECT a.id, a.name FROM agents a
      LEFT JOIN prompt_registry p ON p.project_id = ? AND p.agent_id = a.id
      WHERE (a.is_builtin = 1 OR a.project_id = ?) AND a.id NOT IN ('__agat_system__', '__agat_eval_judge__')
        AND (CASE WHEN p.id IS NOT NULL THEN p.active_model ELSE a.model END) = ?
        AND a.id > ? ORDER BY a.id LIMIT ?`).all(project, project, "connection:" + id, after, pageSize + 1);
    return page(rows.map(row => ({ kind: "agent" as const, id: String(row.id), name: String(row.name) })));
  }
  const matches: { kind: "model"; id: string; name: string; revision: number; enabled: boolean }[] = [];
  if (kind === "a2a") {
    for (const binding of store.modelConnections.remoteBindings(project, id, after)) {
      matches.push({ kind: "model", ...binding });
      if (matches.length > pageSize) break;
    }
  }
  // MCP tools are available by project policy, with no direct binding to an agent.
  return page(matches);
}

const sources = {
  model: { table: "model_connections", calls: "model_calls", field: "connection_id" },
  mcp: { table: "mcp_servers", calls: "mcp_tool_calls", field: "server_id" },
  a2a: { table: "a2a_remotes", calls: "a2a_outbound_tasks", field: "remote_id" },
};

export function connectionUsage(store: AgatStore, project: string, query: UsageQuery) {
  return store.connectionRead(() => readUsage(store, project, query));
}

// Both columns are non-null. Seek the same tuple used by the index, even
// when many calls share a creation timestamp.
export function connectionHistorySql(kind: Kind, continuation: boolean) {
  const { calls, field } = sources[kind];
  const details = kind === "a2a" ? "c.state AS status" : "c.status, r.id AS run_id" + (kind === "model" ? ", c.revision" : "");
  const join = kind === "a2a" ? "" : "LEFT JOIN runs r ON r.id = c.run_id AND r.project_id = c.project_id";
  const filter = continuation ? " AND (c.created_at, c.id) < (?, ?)" : "";
  return `SELECT c.id, c.created_at, ${details} FROM ${calls} c ${join}
    WHERE c.project_id = ? AND c.${field} = ?${filter} ORDER BY c.created_at DESC, c.id DESC LIMIT ?`;
}

function readUsage(store: AgatStore, project: string, query: UsageQuery) {
  const { kind, id, section, after } = query;
  const { table, calls, field } = sources[kind];
  const exists = store.db.prepare(`SELECT id FROM ${table} WHERE project_id = ? AND id = ?`).get(project, id);
  if (section==="changes") {
    // A removed registration can still have a configuration trail in this project.
    const changes = connectionChanges(store,project,kind,id,pageSize+1,after);
    if (changes==="invalid-cursor") {
      if (exists) return changes;
      const prior = connectionChanges(store,project,kind,id,1);
      return Array.isArray(prior) && prior.length ? changes : null;
    }
    if (!exists && !changes.length && !after) return null;
    return page<typeof changes[number]>(changes);
  }
  if (!exists) return null;
  if (section === "assignments") return assignments(store, project, query);

  const args = [project, id];
  const where = `c.project_id = ? AND c.${field} = ?`;
  if (after) {
    const cursor = store.db.prepare(`SELECT c.created_at FROM ${calls} c WHERE ${where} AND c.id = ?`).get(...args, after);
    if (!cursor) return "invalid-cursor";
    args.push(String(cursor.created_at), after);
  }
  const rows = store.db.prepare(connectionHistorySql(kind, !!after)).all(...args, pageSize + 1);
  return page(rows.map(row => {
    const status = String(row.status);
    const common = { id: String(row.id), createdAt: String(row.created_at) };
    if (kind === "a2a") return { ...common, kind, status: isA2ATaskState(status) || status === "AGAT_OUTCOME_UNKNOWN" || status === "AGAT_NOT_SENT"
      ? status : "TASK_STATE_UNSPECIFIED" };
    return { ...common, kind, status, runId: row.run_id == null ? null : String(row.run_id),
      ...(kind === "model" && { revision: Number(row.revision) }) };
  }));
}
