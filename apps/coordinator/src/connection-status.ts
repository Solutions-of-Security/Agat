import { projectPolicy } from "./project-transfer-policy.js";
import { matchesDraft } from "./a2a-agent.js";
import { checkStoredA2AUrl } from "./a2a-transport.js";
import { A2A_PROTOCOL_VERSION, hasA2AInputMode } from "./a2a.js";
import { parseStrictJsonText } from "./strict-json.js";
import { type Channels, modelLabel } from "./connection-registry.js";
import { mcpSettingsRevision, type AgatStore } from "./database.js";
import { normalizeMcpServerInput } from "./mcp.js";
import { readMcpCatalog } from "./mcp-catalog.js";
import { allowedTextProfile } from "./openrouter-profile.js";
import { isLocal } from "./model-providers.js";
import type { SandboxSnapshot } from "./sandbox.js";
import type { A2ARemoteAuthMode, McpSandboxSummary } from "./types.js";

type StatusChannels = Channels & {a2aAllowLoopbackOutbound?:boolean};
type Target = { kind:"model"|"mcp"|"a2a"; id:string };
type Sandbox = Pick<SandboxSnapshot,"enabled"|"available"|"networkPolicyEnforced"> | null;
type Row = Record<string,unknown>;

function timestamp(value: unknown) {
  return typeof value==="string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value
    ? value : null;
}
function modes(value: unknown): string[] {
  try {
    const data = JSON.parse(String(value));
    return Array.isArray(data) && data.every(item=>typeof item==="string") ? data : [];
  } catch { return []; }
}

// Do not open encrypted authorization material (including token exchange
// settings) to inspect a registration or to compare it to a model binding.
function registration(store: AgatStore, project: string, id: string) {
  const row = store.db.prepare(`SELECT project_id,enabled,agent_card_url,interface_url,card_sha256,protocol_version,
    skill_id,tenant,input_modes_json,output_modes_json,allow_file_artifacts,auth_mode,updated_at
    FROM a2a_remotes WHERE project_id=? AND id=?`).get(project,id);
  if (!row) return null;
  const auth = row.auth_mode;
  if (auth!=="bearer" && auth!=="none" && auth!=="oauth2_token_exchange") return {updatedAt:String(row.updated_at),peer:null};
  const peer = {
    projectId:String(row.project_id), enabled:Number(row.enabled)===1,
    agentCardUrl:String(row.agent_card_url), interfaceUrl:String(row.interface_url),
    protocolVersion:String(row.protocol_version), cardSha256:String(row.card_sha256),
    skillId:String(row.skill_id), tenant:typeof row.tenant==="string" && row.tenant ? row.tenant : null,
    inputModes:modes(row.input_modes_json), outputModes:modes(row.output_modes_json),
    allowFileArtifacts:Number(row.allow_file_artifacts)===1, authMode:auth as A2ARemoteAuthMode,
  };
  return {updatedAt:String(row.updated_at),peer};
}

type Peer = NonNullable<NonNullable<ReturnType<typeof registration>>["peer"]>;
function agentStatus(peer: Peer | null, outbound: boolean, allowLoopback: boolean, oidc = false) {
  if (!peer) return "invalid-settings";
  if (!peer.enabled) return "disabled";
  if (!outbound) return "channel-disabled";
  if (peer.protocolVersion!==A2A_PROTOCOL_VERSION || !peer.skillId || !/^[a-f0-9]{64}$/.test(peer.cardSha256)
    || !peer.inputModes.length || !peer.outputModes.length) return "invalid-settings";
  if (peer.authMode==="oauth2_token_exchange" && !oidc) return "oidc-required";
  if (!hasA2AInputMode(peer.inputModes,peer.allowFileArtifacts)) return "input-unavailable";
  try {
    checkStoredA2AUrl(peer.agentCardUrl,allowLoopback);
    checkStoredA2AUrl(peer.interfaceUrl,allowLoopback);
  } catch { return "endpoint-blocked"; }
  return "configured";
}

function modelStatus(store: AgatStore, project: string, row: Row, channels: Channels) {
  const label = modelLabel(row.config_json,channels,store.modelConnections.allowlist);
  if (label.archived) return "archived";
  if (Number(row.enabled)!==1) return "disabled";
  if (!label.provider) return "invalid-settings";
  const config = JSON.parse(String(row.config_json));
  if (typeof config.endpoint!=="string" || !URL.canParse(config.endpoint) || !label.model
      || !allowedTextProfile(label.provider,config.endpoint,label.model)) return "invalid-settings";
  const loopback = store.modelConnections.draftLoopbackPolicy;
  if (label.provider==="a2a" && (!channels.a2aEnabled || !channels.a2aOutboundEnabled ||
      loopback===undefined)) return "channel-disabled";
  if (!label.channelEnabled) return "endpoint-blocked";
  if ((label.provider==="a2a" || !isLocal(config.endpoint)) && !store.modelConnections.transferPolicy(project).enabled)
    return "project-denied";
  if (label.provider==="a2a") {
    const peer = registration(store,project,config.model)?.peer;
    if (!peer || !matchesDraft(peer,project,config)) return "binding-unavailable";
    return agentStatus(peer,true,loopback===true);
  }
  const local = isLocal(config.endpoint);
  try { checkStoredA2AUrl(config.endpoint,local); }
  catch { return "endpoint-blocked"; }
  if (!local && !Number(row.has_key)) return "key-missing";
  return "configured";
}

function mcpStatus(store: AgatStore, row: Row, channels: Channels, sandbox: Sandbox, now: string) {
  if (Number(row.enabled)!==1) return "disabled";
  if (!channels.mcpEnabled) return "channel-disabled";
  // Do not include the global reason or count calls in other projects.
  const policy = store.getSetting("mcp_emergency_deny");
  try {
    // Legacy reasons could be cut after a single UTF-16 surrogate. Accept
    // their exact serialized form, but never silently use the last of two keys.
    if (!policy) return "policy-unknown";
    const state: unknown = JSON.parse(policy);
    if (JSON.stringify(state)!==policy) parseStrictJsonText(policy);
    if (!state || typeof state!=="object" || !("enabled" in state) || typeof state.enabled!=="boolean") return "policy-unknown";
    if (state.enabled) return "emergency-deny";
  } catch { return "policy-unknown"; }
  if (row.transport==="http") {
    const permission = store.mcpHttpPermission(String(row.project_id));
    if (!permission) return "policy-unknown";
    if (!permission.enabled) return "mcp-http-denied";
    try {
      normalizeMcpServerInput({name:String(row.name),namespace:String(row.namespace),
        endpoint:String(row.endpoint),allowInsecureHttp:Number(row.allow_insecure_http)===1});
    } catch { return "invalid-settings"; }
  } else {
    if (row.transport!=="container" && row.transport!=="wasi") return "invalid-settings";
    if (!sandbox?.enabled || !sandbox.available ||
      (row.transport==="container" && !sandbox.networkPolicyEnforced)) return "sandbox-unavailable";
  }
  if (Number(row.sync_failed)) return "catalog-failed";
  let profile: McpSandboxSummary | undefined;
  if (row.transport!=="http") {
    try { profile = JSON.parse(String(row.sandbox_summary_json)); } catch { return "invalid-settings"; }
  }
  const catalog = readMcpCatalog(row.catalog_json,row.transport,profile);
  if (catalog.issue) return "catalog-invalid";
  if (row.transport==="http") {
    if (!timestamp(row.last_sync_at)) return "catalog-pending";
    const expiry = timestamp(row.catalog_expires_at);
    if (!expiry || expiry<=now) return "catalog-expired";
  }
  return catalog.tools.length ? "configured" : "catalog-empty";
}

// A snapshot of local settings only. No DNS, discovery, provider calls,
// credential decryption, or authorization to dispatch an action.
export function connectionStatus(store: AgatStore, project: string, channels: StatusChannels, target: Target, sandbox: Sandbox, oidc = false) {
  return store.connectionRead(()=>{
    const {kind,id} = target;
    const checkedAt = new Date().toISOString();
    const common = {id,kind,scope:"local" as const,checkedAt};
    if (kind==="model") {
      const row = store.db.prepare(`SELECT revision,updated_at,enabled,config_json,
        CASE WHEN secret_blob<>'' THEN 1 ELSE 0 END AS has_key
        FROM model_connections WHERE project_id=? AND id=?`).get(project,id);
      if (!row) return null;
      return {...common,revision:Number(row.revision),updatedAt:String(row.updated_at),
        code:modelStatus(store,project,row,channels)};
    }
    if (kind==="a2a") {
      const agent = registration(store,project,id);
      if (!agent) return null;
      const {peer,updatedAt} = agent;
      const code = peer?.enabled && channels.a2aOutboundEnabled && !projectPolicy(store,project,"agent").enabled
        ? "direct-denied" : agentStatus(peer,channels.a2aOutboundEnabled,channels.a2aAllowLoopbackOutbound===true,oidc);
      return {...common,revision:updatedAt,updatedAt,code};
    }
    const row = store.db.prepare(`SELECT id,project_id,name,enabled,updated_at,namespace,transport,endpoint,credential_id,
      trust_annotations,allow_insecure_http,default_policy,catalog_ttl_ms,catalog_json,sandbox_summary_json,
      last_sync_at,catalog_expires_at,CASE WHEN last_error IS NULL THEN 0 ELSE 1 END AS sync_failed
      FROM mcp_servers WHERE project_id=? AND id=?`).get(project,id);
    if (!row) return null;
    return {...common,revision:mcpSettingsRevision(row),updatedAt:String(row.updated_at),
      lastSyncAt:timestamp(row.last_sync_at),catalogExpiresAt:timestamp(row.catalog_expires_at),
      code:mcpStatus(store,row,channels,sandbox,checkedAt)};
  });
}
