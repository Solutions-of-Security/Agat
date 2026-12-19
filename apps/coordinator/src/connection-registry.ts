import type { CoordinatorConfig } from "./config.js";
import { mcpSettingsRevision, type AgatStore } from "./database.js";
import { adapters, approvedEndpoint, type Provider } from "./model-providers.js";

const kinds = ["model", "a2a", "mcp"] as const;
type Kind = typeof kinds[number];
type Query = { kind?: Kind; after?: { kind: Kind; id: string } };
const pageSize = 30;

function kindOf(value: string) {
  return kinds.find(kind => kind === value);
}

export function connectionQuery(params: URLSearchParams): Query | null {
  if ([...params.keys()].some(k => k !== "kind" && k !== "after")
    || params.getAll("kind").length > 1 || params.getAll("after").length > 1) return null;
  const kind = kindOf(params.get("kind") ?? "");
  if (params.has("kind") && !kind) return null;
  const after = params.get("after");
  if (after === null) return { kind };
  const match = /^([a-z0-9]+)\.([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/.exec(after);
  const source = match && kindOf(match[1]!);
  if (!match || !source || kind && source !== kind) return null;
  return { kind, after: { kind: source, id: match[2]! } };
}

// Each projection excludes encrypted values, credentials, URLs of remote
// agents, tool catalogs and error text. No discovery or model calls on read.
const projections = {
  model: "SELECT id, name, enabled, updated_at, revision, config_json FROM model_connections",
  a2a: "SELECT id, name, enabled, updated_at, skill_id FROM a2a_remotes",
  mcp: `SELECT id, project_id, name, enabled, updated_at, namespace, transport, endpoint, credential_id,
    trust_annotations, allow_insecure_http, default_policy, catalog_ttl_ms FROM mcp_servers`,
};

function modelLabel(raw: unknown, channels: Channels, allowlist: string[]) {
  try {
    const c = JSON.parse(String(raw));
    if (typeof c?.provider === "string" && (Object.hasOwn(adapters, c.provider) || c.provider === "a2a")
      && typeof c.model === "string" && c.model.length <= 160 && !c.model.includes("://")
      && /^[a-z0-9._/@:+-]+$/i.test(c.model)) {
      const provider = c.provider as Provider | "a2a";
      const model = c.model as string;
      try {
        approvedEndpoint(provider === "a2a" ? "openai-compatible" : provider, c.endpoint, allowlist);
        const channelEnabled = provider !== "a2a" || channels.a2aEnabled && channels.a2aOutboundEnabled;
        return { provider, model, channelEnabled };
      } catch {
        return { provider, model, channelEnabled: false };
      }
    }
  } catch { /* A damaged record can still be identified by id and revision. */ }
  return { provider: null, model: null, channelEnabled: false };
}

type Channels = Pick<CoordinatorConfig, "mcpEnabled" | "a2aEnabled" | "a2aOutboundEnabled">;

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
    return { ...common, kind, ...label, revision: Number(row.revision), reference: "connection:" + common.id };
  });
}

// Stable keyset order across the three independent identifiers. An id is
// meaningful only together with its kind and the authenticated project.
export function connectionPage(store: AgatStore, project: string, channels: Channels, query: Query) {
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
